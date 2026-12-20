/**
 * 受控跨后端执行桥（UC-CROSS-BACKEND-BRIDGE）。
 *
 * 统一任务包结构、跨后端证据来源绑定、工具缺失/无约束策略、取消/未知退出占位与换后端接手。
 * 只输出声明与校验结果；执行仍由 worker/worker-cli 完成，存储复用 durable 台账、Concurrency 锁、
 * CoordinationStore 与 HandoffPackageStore，不另建第二套业务存储。
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { serial } from '../util.js'
import * as durable from './durable.js'
import { canonicalJson } from './workflow-store.js'
import { withPoolLock } from './concurrency.js'
import { verifyHandoffPackage } from './handoff-package.js'

export const BRIDGE_SCHEMA_VERSION = 1
export const BRIDGE_FILE_NAME = 'cross-backend-bridge.json'

const PERMISSION_KEYS = Object.freeze(['allowTools', 'denyTools', 'writeRoots', 'network'])
const NETWORK_RANK = Object.freeze({ none: 0, restricted: 1, full: 2 })
const ENFORCEMENTS = Object.freeze(['enforced', 'unconstrained'])
const TARGET_FIELDS = Object.freeze(['goalId', 'collaborationId', 'planId', 'planRevision', 'contractRevision', 'target'])
const SENDER_FIELDS = Object.freeze(['instanceId', 'backend', 'botId', 'runId', 'roleId', 'roleVersion'])
const REQUIRED_FIELDS = Object.freeze([
  'schemaVersion', 'packageId', 'goalId', 'planId', 'planRevision', 'taskId', 'taskVersion',
  'instructionsEffective', 'permissions', 'toolConstraints', 'budget', 'evidenceRefs', 'sender', 'target', 'digest',
])
const BACKEND_ALIASES = Object.freeze({ codex: 'codex', claude: 'claude', 'claude-code': 'claude', cli: 'cli' })

/** Backends whose tool list and permission restrictions can actually be enforced by the host. */
const BACKEND_CAPABILITIES = Object.freeze({
  dsh: Object.freeze({
    backend: 'dsh', canEnforceToolList: true,
    availableTools: Object.freeze(['read', 'write', 'edit', 'apply_patch', 'bash', 'grep', 'glob', 'todo_write', 'web_search', 'web_fetch']),
  }),
  codex: Object.freeze({ backend: 'codex', canEnforceToolList: false, availableTools: null }),
  claude: Object.freeze({ backend: 'claude', canEnforceToolList: false, availableTools: null }),
  cli: Object.freeze({ backend: 'cli', canEnforceToolList: false, availableTools: null }),
})

/** @param {number} status @param {string} message @param {{code?: string, values?: any}} [i18n] */
export function bridgeError(status, message, i18n) {
  const error = /** @type {any} */ (new Error(message))
  error.httpStatus = status
  error.status = status
  if (i18n?.code) error.i18n = i18n
  return error
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0
const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const sha256 = text => createHash('sha256').update(text).digest('hex')
const arrayOfStrings = value => Array.isArray(value) && value.every(item => typeof item === 'string')
const nonNegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0

export function normalizeBackend(value) {
  const key = String(value ?? '').trim().toLowerCase()
  return BACKEND_ALIASES[key] ?? key
}

/** @param {any} backend @param {{availableTools?: any}} [options] */
export function backendCapabilities(backend, { availableTools } = {}) {
  const key = normalizeBackend(backend)
  const base = BACKEND_CAPABILITIES[key] ?? { backend: key || 'unknown', canEnforceToolList: false, availableTools: null }
  return { ...base, availableTools: Array.isArray(availableTools) ? [...availableTools] : base.availableTools }
}

export function taskPackageDigest(pkg) {
  const body = clone(pkg ?? {})
  delete body.digest
  return sha256(canonicalJson(body))
}

function fieldErrors(pkg) {
  const errors = []
  const push = (field, code, detail) => errors.push({ field, code, ...(detail ? { detail } : {}) })
  if (!isObject(pkg)) { push('package', 'not-object'); return errors }
  if (pkg.schemaVersion !== BRIDGE_SCHEMA_VERSION) push('schemaVersion', 'unknown-schema', `schemaVersion 必须为 ${BRIDGE_SCHEMA_VERSION}`)
  for (const field of REQUIRED_FIELDS) {
    if (field === 'digest' || field === 'schemaVersion') continue
    if (pkg[field] === undefined || pkg[field] === null) push(field, 'missing-field')
  }
  for (const field of ['packageId', 'goalId', 'planId', 'taskId', 'instructionsEffective']) {
    if (pkg[field] !== undefined && pkg[field] !== null && !nonEmpty(pkg[field])) push(field, 'invalid-field')
  }
  for (const field of ['planRevision', 'taskVersion']) {
    if (pkg[field] !== undefined && pkg[field] !== null && !(Number.isInteger(pkg[field]) && pkg[field] >= 0)) push(field, 'invalid-field')
  }
  if (pkg.permissions !== undefined && pkg.permissions !== null) {
    if (!isObject(pkg.permissions)) push('permissions', 'invalid-field')
    else {
      for (const key of Object.keys(pkg.permissions)) {
        if (!PERMISSION_KEYS.includes(key)) push(`permissions.${key}`, 'unknown-permission-key')
      }
      for (const key of ['allowTools', 'denyTools', 'writeRoots']) {
        if (!arrayOfStrings(pkg.permissions[key])) push(`permissions.${key}`, 'invalid-field')
      }
      if (!(typeof pkg.permissions.network === 'string' && Object.hasOwn(NETWORK_RANK, pkg.permissions.network))) {
        push('permissions.network', 'invalid-field')
      }
      const overlap = arrayOfStrings(pkg.permissions.allowTools) && arrayOfStrings(pkg.permissions.denyTools)
        ? pkg.permissions.allowTools.filter(tool => pkg.permissions.denyTools.includes(tool)) : []
      if (overlap.length) push('permissions', 'allow-deny-overlap', overlap.join(','))
    }
  }
  if (pkg.toolConstraints !== undefined && pkg.toolConstraints !== null) {
    if (!isObject(pkg.toolConstraints)) push('toolConstraints', 'invalid-field')
    else {
      if (!arrayOfStrings(pkg.toolConstraints.requiredTools)) push('toolConstraints.requiredTools', 'invalid-field')
      if (!ENFORCEMENTS.includes(pkg.toolConstraints.enforcement)) push('toolConstraints.enforcement', 'invalid-field')
    }
  }
  if (pkg.budget !== undefined && pkg.budget !== null) {
    if (!isObject(pkg.budget)) push('budget', 'invalid-field')
    else {
      for (const key of ['limitTokens', 'usedTokens', 'reservedTokens']) {
        if (!nonNegative(pkg.budget[key])) push(`budget.${key}`, 'invalid-field')
      }
      if (!nonEmpty(pkg.budget.reservationId)) push('budget.reservationId', 'invalid-field')
      if (nonNegative(pkg.budget.usedTokens) && nonNegative(pkg.budget.limitTokens) && pkg.budget.usedTokens > pkg.budget.limitTokens) {
        push('budget.usedTokens', 'exceeds-limit')
      }
    }
  }
  if (pkg.evidenceRefs !== undefined && pkg.evidenceRefs !== null && !arrayOfStrings(pkg.evidenceRefs)) push('evidenceRefs', 'invalid-field')
  if (pkg.sender !== undefined && pkg.sender !== null) {
    if (!isObject(pkg.sender)) push('sender', 'invalid-field')
    else {
      for (const key of SENDER_FIELDS) {
        const value = pkg.sender[key]
        const valid = key === 'roleVersion' ? Number.isInteger(value) && value >= 0 : nonEmpty(value)
        if (!valid) push(`sender.${key}`, value === undefined ? 'missing-field' : 'invalid-field')
      }
    }
  }
  if (pkg.target !== undefined && pkg.target !== null) {
    if (!isObject(pkg.target)) push('target', 'invalid-field')
    else {
      for (const key of TARGET_FIELDS) {
        const value = pkg.target[key]
        const valid = key === 'planRevision' || key === 'contractRevision'
          ? Number.isInteger(value) && value >= 0 : nonEmpty(value)
        if (!valid) push(`target.${key}`, value === undefined ? 'missing-field' : 'invalid-field')
      }
    }
  }
  if (pkg.digest !== undefined && pkg.digest !== null) {
    if (!nonEmpty(pkg.digest)) push('digest', 'invalid-field')
    else if (pkg.digest !== taskPackageDigest(pkg)) push('digest', 'digest-mismatch')
  }
  return errors
}

export function validateTaskPackage(pkg) {
  const errors = fieldErrors(pkg)
  return { ok: errors.length === 0, errors }
}

/** 构建并校验任务包（canonical SHA-256 摘要）。任何缺字段/未知权限键/冲突一律默认拒绝。 */
export function buildTaskPackage(input = {}) {
  if (!isObject(input)) throw bridgeError(400, '任务包必须为对象', { code: 'bridge.invalid-package', values: { field: 'package' } })
  const body = clone(input)
  delete body.digest
  const seedErrors = fieldErrors({ ...body, schemaVersion: body.schemaVersion ?? BRIDGE_SCHEMA_VERSION, digest: '0'.repeat(64) })
    .filter(error => error.code !== 'digest-mismatch')
  if (seedErrors.length) {
    const first = seedErrors[0]
    throw bridgeError(400, `任务包校验失败：${first.field} (${first.code})`,
      { code: first.code === 'unknown-permission-key' ? 'bridge.invalid-package' : 'bridge.invalid-package',
        values: { field: first.field } })
  }
  const built = { ...body, schemaVersion: BRIDGE_SCHEMA_VERSION }
  built.digest = taskPackageDigest(built)
  const verdict = validateTaskPackage(built)
  if (!verdict.ok) {
    const first = verdict.errors[0]
    throw bridgeError(400, `任务包校验失败：${first.field} (${first.code})`,
      { code: 'bridge.invalid-package', values: { field: first.field } })
  }
  return built
}

/** requested 必须为 parent 的子集：allowTools ⊆、denyTools ⊇、writeRoots ⊆、network ≤。 */
export function permissionSubset(requested, parent) {
  const req = requested ?? {}
  const base = parent ?? {}
  const allowParent = new Set(base.allowTools ?? [])
  for (const tool of req.allowTools ?? []) {
    if (!allowParent.has(tool)) return { ok: false, field: 'allowTools', expected: base.allowTools ?? [], actual: req.allowTools ?? [], detail: tool }
  }
  const denyParent = new Set(base.denyTools ?? [])
  for (const tool of denyParent) {
    if (!(req.denyTools ?? []).includes(tool)) return { ok: false, field: 'denyTools', expected: [...denyParent], actual: req.denyTools ?? [], detail: tool }
  }
  for (const root of req.writeRoots ?? []) {
    const allowed = (base.writeRoots ?? []).some(parentRoot => {
      const normalized = String(parentRoot).replace(/\/+$/, '')
      const candidate = String(root).replace(/\/+$/, '')
      if (!candidate || candidate.startsWith('..')) return false
      return candidate === normalized || candidate.startsWith(`${normalized}/`)
    })
    if (!allowed) return { ok: false, field: 'writeRoots', expected: base.writeRoots ?? [], actual: req.writeRoots ?? [], detail: root }
  }
  const parentRank = NETWORK_RANK[base.network]
  const requestRank = NETWORK_RANK[req.network]
  if (parentRank === undefined || requestRank === undefined || requestRank > parentRank) {
    return { ok: false, field: 'network', expected: base.network, actual: req.network }
  }
  return { ok: true }
}

/** 归一化权限声明；缺省或非法字段收敛到最小权限，绝不放大。 */
export function normalizeBridgePermissions(permissions) {
  const source = isObject(permissions) ? permissions : {}
  const allowTools = arrayOfStrings(source.allowTools) ? [...new Set(source.allowTools.filter(nonEmpty))] : []
  const denyTools = arrayOfStrings(source.denyTools) ? [...new Set(source.denyTools.filter(nonEmpty))].filter(tool => !allowTools.includes(tool)) : []
  const writeRoots = arrayOfStrings(source.writeRoots)
    ? [...new Set(source.writeRoots.filter(root => nonEmpty(root) && !String(root).split('/').includes('..')))] : []
  const network = typeof source.network === 'string' && Object.hasOwn(NETWORK_RANK, source.network) ? source.network : 'none'
  return { allowTools, denyTools, writeRoots, network }
}

/**
 * 为持久交接包生成权威 bridge 上下文（默认最小权限、承接原预留或合成零 token 预留）。
 * @param {{permissions?: any, budget?: any, runId?: any, packageId?: any}} [options]
 */
export function defaultHandoffBridge(options = {}) {
  const { permissions, budget, runId, packageId } = options
  const parentPermissions = normalizeBridgePermissions(permissions)
  const allReservations = Array.isArray(budget?.reservations) ? clone(budget.reservations.filter(isObject)) : []
  const activeReservations = allReservations.filter(item => nonEmpty(item.id) && ['reserved', 'unknown'].includes(item.state))
  let reservation = activeReservations[0] ?? null
  let reservations = allReservations
  if (!reservation) {
    const stable = nonEmpty(packageId) ? String(packageId) : (nonEmpty(runId) ? String(runId) : 'pending')
    const id = `handoff-reservation:${stable}`
    reservation = { id, state: 'reserved', tokens: 0, requestId: id, ...(nonEmpty(runId) ? { runId: String(runId) } : {}) }
  }
  const tokens = Number(reservation.tokens)
  const requestedTokens = Number.isFinite(tokens) && tokens >= 0 ? tokens : 0
  const reservedTokens = reservations.reduce((sum, item) => {
    const value = Number(item?.tokens)
    return sum + (Number.isFinite(value) && value >= 0 ? value : 0)
  }, 0)
  const usedRaw = Number(budget?.counts?.tokens)
  const usedTokens = Number.isFinite(usedRaw) && usedRaw >= 0 ? usedRaw : 0
  const limitRaw = Number(budget?.limits?.tokens)
  const limitTokens = Number.isFinite(limitRaw) && limitRaw >= 0 ? limitRaw : usedTokens + reservedTokens + requestedTokens
  const stableRunId = nonEmpty(runId) ? String(runId) : (nonEmpty(packageId) ? `handoff:${packageId}` : 'handoff:pending')
  const bridge = {
    permissions: clone(parentPermissions),
    parentPermissions: clone(parentPermissions),
    budget: { limitTokens, usedTokens, reservedTokens, requestedTokens },
    reservation: clone(reservation),
    runId: stableRunId,
  }
  return { permissions: clone(parentPermissions), bridge, reservations }
}

/** 工具策略判定：只返回 allow | tool_missing | downgrade_required | constraint_unenforced，不静默放大权限。 */
/** @param {any} pkg @param {any} capabilities @param {{availableTools?: any}} [options] */
export function checkToolPolicy(pkg, capabilities, { availableTools } = {}) {
  const caps = capabilities ?? {}
  const constraints = pkg?.toolConstraints ?? {}
  const requiredTools = Array.isArray(constraints.requiredTools) ? constraints.requiredTools : []
  const permissions = pkg?.permissions ?? {}
  const restrictTools = (permissions.allowTools?.length ?? 0) > 0 || (permissions.denyTools?.length ?? 0) > 0
  if (constraints.enforcement === 'unconstrained') {
    return { ok: true, decision: 'constraint_unenforced', missingTools: [], tools: requiredTools, backend: caps.backend ?? 'unknown' }
  }
  if (caps.canEnforceToolList !== true) {
    return {
      ok: false, decision: 'downgrade_required', missingTools: [], tools: requiredTools,
      backend: caps.backend ?? 'unknown',
      detail: restrictTools ? 'permissions' : 'toolConstraints',
    }
  }
  const available = Array.isArray(availableTools) ? availableTools : caps.availableTools
  if (Array.isArray(available)) {
    const availableSet = new Set(available)
    const missing = requiredTools.filter(tool => !availableSet.has(tool))
    if (missing.length) {
      return { ok: false, decision: 'tool_missing', missingTools: missing, tools: requiredTools, backend: caps.backend ?? 'unknown' }
    }
    const denied = (permissions.allowTools ?? []).filter(tool => !availableSet.has(tool))
    if (denied.length) {
      return { ok: false, decision: 'tool_missing', missingTools: denied, tools: permissions.allowTools ?? [], backend: caps.backend ?? 'unknown' }
    }
  }
  return { ok: true, decision: 'allow', missingTools: [], tools: requiredTools, backend: caps.backend ?? 'unknown' }
}

/** 前置工具拒单：缺失抛 tool_missing，无强制能力且未声明 unconstrained 抛 downgrade-confirm。 */
export function assertToolPolicy(pkg, capabilities, options = {}) {
  const verdict = checkToolPolicy(pkg, capabilities, options)
  if (verdict.ok) return verdict
  if (verdict.decision === 'tool_missing') {
    const tool = verdict.missingTools[0] ?? ''
    throw bridgeError(409, `后端 ${verdict.backend} 缺少任务所需工具：${verdict.missingTools.join(', ')}`,
      { code: 'bridge.tool.missing', values: { tool, tools: verdict.missingTools.join(', '), backend: verdict.backend } })
  }
  throw bridgeError(409, `后端 ${verdict.backend} 无法强制工具/权限约束，需要显式降级确认并生成新计划修订`,
    { code: 'bridge.tool.downgrade-confirm', values: { tools: verdict.tools.join(', '), backend: verdict.backend, detail: verdict.detail } })
}

/** 发送身份与来源必须等于服务端权威实例/运行记录，不信任 payload 自报。 */
/** @param {{sender?: any, backend?: any, authoritative?: any}} arg */
export function verifyOriginBinding({ sender, backend, authoritative }) {
  if (!isObject(authoritative) || !nonEmpty(authoritative.instanceId) || !nonEmpty(authoritative.runId)
    || !nonEmpty(authoritative.backend) || !nonEmpty(authoritative.roleId)
    || !(Number.isInteger(authoritative.roleVersion) && authoritative.roleVersion >= 0)) {
    throw bridgeError(403, '缺少服务端权威运行记录，无法核验来源', { code: 'bridge.refused.forged-origin', values: { field: 'authoritative', expected: '', actual: '' } })
  }
  if (!isObject(sender)) {
    throw bridgeError(403, '缺少发送身份', { code: 'bridge.refused.forged-origin', values: { field: 'sender', expected: '', actual: '' } })
  }
  const expectedBackend = normalizeBackend(authoritative.backend)
  if (backend !== undefined && normalizeBackend(backend) !== expectedBackend) {
    throw bridgeError(403, `来源后端与权威记录不符：${backend} != ${authoritative.backend}`,
      { code: 'bridge.refused.forged-origin', values: { field: 'backend', expected: authoritative.backend, actual: backend } })
  }
  for (const field of SENDER_FIELDS) {
    const expected = field === 'backend' ? authoritative.backend : authoritative[field]
    if (expected === undefined || expected === null || expected === '') continue
    const actual = field === 'backend' ? sender.backend : sender[field]
    const same = field === 'backend'
      ? normalizeBackend(actual) === normalizeBackend(expected)
      : (typeof expected === 'number' ? Number(actual) === expected : String(actual ?? '') === String(expected))
    if (!same) {
      throw bridgeError(403, `发送身份 ${field} 与权威记录不符：${actual} != ${expected}`,
        { code: 'bridge.refused.forged-origin', values: { field, expected, actual } })
    }
  }
  return sender
}

/** Validate every client-declared identity/source field against the server authority and return bound origin. */
/** @param {{authority?: any, input?: any, pkg?: any, planRevision?: any}} [arg] */
export function bindMessageOrigin({ authority, input = {}, pkg = null, planRevision = null } = {}) {
  if (!isObject(authority) || !nonEmpty(authority.instanceId) || !nonEmpty(authority.runId) || !nonEmpty(authority.backend)) {
    throw bridgeError(403, '缺少服务端权威运行记录，无法核验来源', { code: 'bridge.refused.forged-origin', values: { field: 'authoritative', expected: '', actual: '' } })
  }
  const expectedBackend = normalizeBackend(authority.backend)
  const checkField = (field, actual, expected, source) => {
    if (actual === undefined || actual === null || actual === '') return
    const same = field === 'backend'
      ? normalizeBackend(actual) === normalizeBackend(expected)
      : (typeof expected === 'number' ? Number(actual) === expected : String(actual) === String(expected))
    if (!same) {
      throw bridgeError(403, `${source}.${field} 与服务端权威记录不符：${actual} != ${expected}`,
        { code: 'bridge.refused.forged-origin', values: { field: `${source}.${field}`, expected, actual } })
    }
  }
  for (const key of ['fromInstanceId', 'instanceId']) checkField('instanceId', input[key], authority.instanceId, key)
  checkField('runId', input.runId, authority.runId, 'runId')
  checkField('backend', input.backend, authority.backend, 'backend')
  if (input.origin !== undefined && input.origin !== null) {
    if (!isObject(input.origin)) throw bridgeError(403, 'origin 必须为对象', { code: 'bridge.refused.forged-origin', values: { field: 'origin', expected: '', actual: String(input.origin) } })
    checkField('instanceId', input.origin.instanceId, authority.instanceId, 'origin')
    checkField('runId', input.origin.runId, authority.runId, 'origin')
    checkField('backend', input.origin.backend, authority.backend, 'origin')
    for (const key of ['roleId', 'roleVersion', 'botId']) {
      if (authority[key] !== undefined && authority[key] !== null && authority[key] !== '') checkField(key, input.origin[key], authority[key], 'origin')
    }
  }
  if (input.sender !== undefined && input.sender !== null) {
    if (!isObject(input.sender)) throw bridgeError(403, 'sender 必须为对象', { code: 'bridge.refused.forged-origin', values: { field: 'sender', expected: '', actual: String(input.sender) } })
    if (pkg) verifyOriginBinding({ sender: input.sender, backend: input.sender.backend, authoritative: { ...authority, ...({}) } })
    else for (const key of ['instanceId', 'runId', 'backend', 'roleId', 'roleVersion', 'botId']) {
      if (authority[key] !== undefined && authority[key] !== null && authority[key] !== '') checkField(key, input.sender[key], authority[key], 'sender')
    }
  }
  if (pkg) {
    if (input.fromInstanceId !== undefined && input.fromInstanceId !== null && String(input.fromInstanceId) !== String(pkg.sender.instanceId)) {
      throw bridgeError(403, 'fromInstanceId 与任务包 sender 不符', { code: 'bridge.refused.forged-origin', values: { field: 'fromInstanceId', expected: pkg.sender.instanceId, actual: String(input.fromInstanceId) } })
    }
    if (input.runId !== undefined && input.runId !== null && nonEmpty(input.runId) && String(input.runId) !== String(pkg.sender.runId)) {
      throw bridgeError(403, 'runId 与任务包 sender 不符', { code: 'bridge.refused.forged-origin', values: { field: 'runId', expected: pkg.sender.runId, actual: String(input.runId) } })
    }
  }
  const origin = {
    backend: authority.backend, runId: authority.runId, instanceId: authority.instanceId,
    roleId: authority.roleId ?? '', roleVersion: authority.roleVersion ?? 0,
  }
  const senderVersion = {
    instanceId: authority.instanceId, backend: authority.backend, botId: authority.botId ?? '',
    runId: authority.runId, roleId: authority.roleId ?? '', roleVersion: authority.roleVersion ?? 0,
    planRevision: pkg ? pkg.planRevision : (Number.isInteger(planRevision) ? planRevision : null),
  }
  return { origin, senderVersion, expectedBackend }
}

/**
 * 跨后端证据交换：在 CoordinationStore 单次 additive/atomic 写入中校验来源、目标与版本并落账。
 * 拒绝：伪造/不一致 403、跨目标 403、版本过期 409、同幂等键异载荷 409、同载荷复用。
 */
/** @param {{store?: any, collabId?: any, actor?: any, current?: any, authoritative?: any, input?: any}} arg */
export async function exchangeEvidence({ store, collabId, actor, current = {}, authoritative, input = {} }) {
  if (!store || typeof store.addMessage !== 'function') throw bridgeError(500, '缺少协同存储')
  if (!nonEmpty(collabId)) throw bridgeError(400, '缺少协同编号', { code: 'bridge.invalid-package', values: { field: 'collaborationId' } })
  const pkg = input.taskPackage ?? null
  if (!pkg) throw bridgeError(409, '跨后端证据交换必须携带任务包', { code: 'bridge.invalid-package', values: { field: 'taskPackage' } })
  const verdict = validateTaskPackage(pkg)
  if (!verdict.ok) {
    const first = verdict.errors[0]
    throw bridgeError(409, `任务包校验失败：${first.field} (${first.code})`,
      { code: 'bridge.invalid-package', values: { field: first.field } })
  }
  const authority = authoritative ?? (typeof store.bridgeAuthority === 'function' ? await store.bridgeAuthority(collabId) : null)
  if (!authority) throw bridgeError(403, '缺少服务端权威运行记录，无法核验来源', { code: 'bridge.refused.forged-origin', values: { field: 'authoritative', expected: '', actual: '' } })
  const sender = verifyOriginBinding({ sender: pkg.sender, backend: pkg.sender.backend, authoritative: authority })
  if (input.fromInstanceId && String(input.fromInstanceId) !== String(authority.instanceId)) {
    throw bridgeError(403, '发送实例与权威记录不符', { code: 'bridge.refused.forged-origin', values: { field: 'fromInstanceId', expected: String(authority.instanceId ?? ''), actual: String(input.fromInstanceId ?? '') } })
  }
  const collab = store.collaborationView(collabId)
  if (!collab) throw bridgeError(404, `协同不存在：${collabId}`, { code: 'bridge.refused.cross-goal', values: { field: 'collaborationId', expected: '', actual: collabId } })
  const collabGoal = collab.goalId ?? ''
  if (!nonEmpty(collabGoal)) throw bridgeError(409, '协同缺少目标，无法校验跨目标', { code: 'bridge.refused.cross-goal', values: { field: 'goalId', expected: '', actual: '' } })
  const currentPlanId = current.planId !== undefined ? current.planId : (collab?.currentPlanId ?? '')
  const currentRevision = current.planRevision !== undefined ? Number(current.planRevision) : Number(collab?.currentPlanRevision ?? 0)
  if (current.goalId && current.goalId !== collabGoal) {
    throw bridgeError(403, '交换目标与当前协同目标不符', { code: 'bridge.refused.cross-goal', values: { field: 'goalId', expected: collabGoal, actual: current.goalId } })
  }
  if (current.collaborationId && current.collaborationId !== collabId) {
    throw bridgeError(403, '交换协同与当前协同不符', { code: 'bridge.refused.cross-goal', values: { field: 'collaborationId', expected: collabId, actual: current.collaborationId } })
  }
  if (input.goalId && input.goalId !== collabGoal) {
    throw bridgeError(403, '消息目标与当前协同目标不符', { code: 'bridge.refused.cross-goal', values: { field: 'goalId', expected: collabGoal, actual: input.goalId } })
  }
  if (input.collaborationId && input.collaborationId !== collabId) {
    throw bridgeError(403, '消息协同与当前协同不符', { code: 'bridge.refused.cross-goal', values: { field: 'collaborationId', expected: collabId, actual: input.collaborationId } })
  }
  if (pkg.goalId !== collabGoal || pkg.target.goalId !== collabGoal || pkg.target.collaborationId !== collabId) {
    throw bridgeError(403, `任务包目标/协同不符：goal=${pkg.goalId}/${pkg.target.goalId} target=${pkg.target.collaborationId}，当前 goal=${collabGoal} collab=${collabId}`,
      { code: 'bridge.refused.cross-goal', values: { field: pkg.target.collaborationId !== collabId ? 'target.collaborationId' : 'goalId', expected: pkg.target.collaborationId !== collabId ? collabId : collabGoal, actual: pkg.target.collaborationId !== collabId ? pkg.target.collaborationId : pkg.goalId } })
  }
  if (pkg.planId !== pkg.target.planId || pkg.planRevision !== pkg.target.planRevision) {
    throw bridgeError(409, `任务包计划/修订不一致：plan=${pkg.planId}@${pkg.planRevision} target=${pkg.target.planId}@${pkg.target.planRevision}`,
      { code: 'bridge.refused.stale-version', values: { field: pkg.planId !== pkg.target.planId ? 'planId' : 'planRevision', expected: pkg.target.planId, actual: pkg.planId } })
  }
  if (nonEmpty(currentPlanId) && pkg.planId !== currentPlanId) {
    throw bridgeError(409, `任务包计划 ${pkg.planId} 不是当前计划 ${currentPlanId}`,
      { code: 'bridge.refused.stale-version', values: { field: 'planId', expected: currentPlanId, actual: pkg.planId } })
  }
  if (Number.isFinite(currentRevision) && currentRevision > 0 && pkg.planRevision !== currentRevision) {
    throw bridgeError(409, `任务包计划修订 ${pkg.planRevision} 已过期，当前修订 ${currentRevision}`,
      { code: 'bridge.refused.stale-version', values: { field: 'planRevision', expected: currentRevision, actual: pkg.planRevision } })
  }
  const bound = bindMessageOrigin({ authority, input, pkg, planRevision: pkg.planRevision })
  const origin = bound.origin
  const senderVersion = { ...sender, ...bound.senderVersion, planRevision: pkg.planRevision }
  const packageRef = {
    packageId: pkg.packageId, digest: pkg.digest, planRevision: pkg.planRevision, taskId: pkg.taskId,
    taskVersion: pkg.taskVersion, goalId: pkg.goalId, backend: pkg.sender.backend,
  }
  const message = await store.addMessage(collabId, {
    kind: textOr(input.kind, 'note'),
    body: textOr(input.body, ''),
    taskId: input.taskId ?? '',
    toInstanceId: input.toInstanceId ?? '',
    clientId: input.clientId ?? '',
    evidenceRefs: input.evidenceRefs ?? pkg?.evidenceRefs ?? [],
    ...(input.claims ? { claims: input.claims } : {}),
    ...(input.expectedAction ? { expectedAction: input.expectedAction } : {}),
    fromInstanceId: authority.instanceId,
    origin,
    senderVersion,
    packageRef,
    bridgePlanRevision: pkg ? pkg.planRevision : (Number.isFinite(currentRevision) ? currentRevision : null),
  }, { actor })
  return message
}

function textOr(value, fallback) {
  return typeof value === 'string' && value.trim() ? value : fallback
}

/** 接手纯校验：交接包存在/摘要/新鲜度由调用方 verify 后传入，这里核对目标、权限子集、余额与原预留。 */
/** @param {{package?: any, digest?: any, toInstanceId?: any, goalId?: any, collaborationId?: any, permissions?: any, parentPermissions?: any, budget?: any, reservation?: any, ownershipEpoch?: any, toOwnershipEpoch?: any}} [arg] */
export function checkHandoffAcceptance({ package: pkg, digest, toInstanceId, goalId, collaborationId, permissions, parentPermissions, budget = {}, reservation, ownershipEpoch, toOwnershipEpoch } = {}) {
  const pkgObj = pkg
  if (!isObject(pkgObj)) throw bridgeError(409, '交接包不存在', { code: 'handoff.missing-field', values: { field: 'package', errors: ['package'] } })
  verifyHandoffPackage(pkgObj)
  if (!nonEmpty(digest) || digest !== pkgObj.digest) {
    throw bridgeError(409, `交接包摘要不符：${String(digest ?? '')} != ${pkgObj.digest}`,
      { code: 'handoff.digest-mismatch', values: { field: 'digest' } })
  }
  if (!nonEmpty(toInstanceId) || toInstanceId !== pkgObj.toInstanceId) {
    throw bridgeError(409, `接手实例 ${toInstanceId} 不是交接包目标 ${pkgObj.toInstanceId}`,
      { code: 'handoff.instance-mismatch', values: { expected: pkgObj.toInstanceId, actual: toInstanceId ?? '' } })
  }
  if (goalId && pkgObj.goalId && goalId !== pkgObj.goalId) {
    throw bridgeError(409, `交接包目标 ${pkgObj.goalId} 与 ${goalId} 不符`,
      { code: 'bridge.refused.cross-goal', values: { field: 'goalId', expected: pkgObj.goalId, actual: goalId } })
  }
  if (collaborationId && pkgObj.collaborationId && collaborationId !== pkgObj.collaborationId) {
    throw bridgeError(409, `交接包协同 ${pkgObj.collaborationId} 与 ${collaborationId} 不符`,
      { code: 'bridge.refused.cross-goal', values: { field: 'collaborationId', expected: pkgObj.collaborationId, actual: collaborationId } })
  }
  if (ownershipEpoch !== undefined) {
    const expectedEpoch = pkgObj.toOwnershipEpoch ?? toOwnershipEpoch
    if (expectedEpoch !== undefined && Number(ownershipEpoch) !== Number(expectedEpoch)) {
      throw bridgeError(409, `交接包所有权纪元已过期：${expectedEpoch} != ${ownershipEpoch}`,
        { code: 'bridge.refused.stale-version', values: { field: 'toOwnershipEpoch', expected: Number(ownershipEpoch), actual: Number(expectedEpoch) } })
    }
  }
  const parent = parentPermissions ?? pkgObj.context?.permissions
  if (!isObject(permissions)) {
    throw bridgeError(403, '接手缺少权限声明，默认拒绝', { code: 'bridge.handoff.permission-exceeded', values: { field: 'permissions', expected: '', actual: '' } })
  }
  if (!isObject(parent)) throw bridgeError(403, '交接包没有可核对的父级权限', { code: 'bridge.handoff.permission-exceeded', values: { field: 'parentPermissions', expected: '', actual: '' } })
  const subset = permissionSubset(permissions, parent)
  if (!subset.ok) {
    throw bridgeError(403, `接手权限超出原交接包：${subset.field}`,
      { code: 'bridge.handoff.permission-exceeded', values: { field: subset.field, expected: subset.expected, actual: subset.actual } })
  }
  const limitTokens = Number(budget.limitTokens)
  const usedTokens = Number(budget.usedTokens)
  const reservedTokens = Number(budget.reservedTokens)
  const requestedTokens = Number(budget.requestedTokens)
  if (![limitTokens, usedTokens, reservedTokens, requestedTokens].every(Number.isFinite) || requestedTokens < 0) {
    throw bridgeError(409, '接手预算字段缺失或非法', { code: 'bridge.handoff.budget-insufficient', values: { limit: limitTokens, used: usedTokens, reserved: reservedTokens, remaining: null, requested: requestedTokens } })
  }
  const remaining = limitTokens - usedTokens - reservedTokens
  if (requestedTokens > remaining) {
    throw bridgeError(409, `接手预算余额不足：余额 ${remaining}（${limitTokens}-${usedTokens}-${reservedTokens}），需要 ${requestedTokens}`,
      { code: 'bridge.handoff.budget-insufficient', values: { limit: limitTokens, used: usedTokens, reserved: reservedTokens, remaining, requested: requestedTokens } })
  }
  const reservations = Array.isArray(pkgObj.budget?.reservations) ? pkgObj.budget.reservations : []
  const wanted = reservation ?? reservations[0]
  if (!isObject(wanted) || !nonEmpty(wanted.id)) {
    throw bridgeError(409, '接手必须承接原预留，不能新建预留',
      { code: 'bridge.handoff.reservation-mismatch', values: { field: 'reservation', expected: '', actual: '' } })
  }
  const existing = reservations.find(entry => entry?.id === wanted.id)
  if (!existing && reservations.length === 0 && nonEmpty(wanted.id) && String(wanted.id).startsWith('handoff-reservation:')) {
    return {
      remaining, reservation: clone(wanted),
      reservationId: String(wanted.id), reservationState: String(wanted.state ?? 'reserved'),
    }
  }
  if (!existing || (wanted.state && existing.state !== wanted.state)) {
    throw bridgeError(409, `原预留 ${wanted.id} 状态不匹配：${wanted.state ?? ''} != ${existing?.state ?? 'missing'}`,
      { code: 'bridge.handoff.reservation-mismatch', values: { field: 'reservation', expected: existing?.state ?? null, actual: wanted.state ?? '' } })
  }
  return {
    remaining, reservation: clone(existing),
    reservationId: String(wanted.id), reservationState: existing.state,
  }
}

const emptyLedger = () => ({
  schemaVersion: BRIDGE_SCHEMA_VERSION,
  revision: 0,
  packages: {}, attempts: {}, reconciles: {}, finishes: {}, grants: {}, receipts: {}, charges: {},
})

export class CrossBackendBridge {
  /** @param {{stateDir?: any, fs?: {writeFileDurable?: Function, renameDurable?: Function}, clock?: () => Date}} [input] */
  constructor({ stateDir, fs = {}, clock = () => new Date() } = {}) {
    if (typeof stateDir !== 'string' || !stateDir.trim()) throw new Error('CrossBackendBridge requires a stateDir')
    this.stateDir = stateDir
    this.file = join(stateDir, BRIDGE_FILE_NAME)
    this.fs = {
      writeFileDurable: fs.writeFileDurable ?? durable.writeFileDurable,
      renameDurable: fs.renameDurable ?? durable.renameDurable,
    }
    this.clock = clock
    this.ledger = emptyLedger()
    this.loaded = false
    this.corrupt = null
    this.queue = serial()
  }

  async load() {
    if (this.loaded) return { count: Object.keys(this.ledger.packages).length }
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      if (!isObject(parsed) || parsed.schemaVersion !== BRIDGE_SCHEMA_VERSION) {
        this.corrupt = bridgeError(409, `跨后端桥台账 schemaVersion 不受支持：${parsed?.schemaVersion}`,
          { code: 'bridge.ledger-corrupt', values: { field: 'schemaVersion' } })
        this.loaded = true
        return { count: 0, corrupt: true }
      }
      const base = emptyLedger()
      this.ledger = {
        ...base, ...parsed,
        packages: isObject(parsed.packages) ? parsed.packages : {},
        attempts: isObject(parsed.attempts) ? parsed.attempts : {},
        reconciles: isObject(parsed.reconciles) ? parsed.reconciles : {},
        finishes: isObject(parsed.finishes) ? parsed.finishes : {},
        grants: isObject(parsed.grants) ? parsed.grants : {},
        receipts: isObject(parsed.receipts) ? parsed.receipts : {},
        charges: isObject(parsed.charges) ? parsed.charges : {},
      }
    } catch (error) {
      if (error?.code === 'ENOENT') this.ledger = emptyLedger()
      else {
        this.corrupt = bridgeError(409, `跨后端桥台账不可读：${error?.message ?? error}`,
          { code: 'bridge.ledger-corrupt', values: { field: 'file' } })
      }
    }
    this.loaded = true
    return { count: Object.keys(this.ledger.packages).length }
  }

  async _ensureLoaded() {
    if (!this.loaded) await this.load()
    if (this.corrupt) throw this.corrupt
  }

  _requireAttempt(attemptId) {
    const attempt = this.ledger.attempts[String(attemptId ?? '')]
    if (!attempt) throw bridgeError(404, `未知尝试：${attemptId}`, { code: 'bridge.attempt-unknown', values: { attemptId: String(attemptId ?? '') } })
    return attempt
  }

  async _commit(mutate) {
    return this.queue(async () => {
      await this._ensureLoaded()
      const next = clone(this.ledger)
      const result = await mutate(next)
      next.revision = Number(next.revision ?? 0) + 1
      await this._persist(next)
      this.ledger = next
      return result
    })
  }

  async _persist(ledger) {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    const tmp = join(this.stateDir, `.${BRIDGE_FILE_NAME}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`)
    try {
      await this.fs.writeFileDurable(tmp, `${JSON.stringify(ledger, undefined, 2)}\n`, { mode: 0o600 })
      await this.fs.renameDurable(tmp, this.file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }

  getAttempt(attemptId) {
    return this.ledger.attempts[String(attemptId ?? '')] ? clone(this.ledger.attempts[String(attemptId ?? '')]) : null
  }

  getCharge(key) {
    return this.ledger.charges[String(key ?? '')] ? clone(this.ledger.charges[String(key ?? '')]) : null
  }

  getReceipt(packageId, instanceId) {
    const key = `${packageId}|${instanceId}`
    return this.ledger.receipts[key] ? clone(this.ledger.receipts[key]) : null
  }

  getTaskPackage(packageId) {
    const pkg = this.ledger.packages[String(packageId ?? '')]
    return pkg ? clone(pkg) : null
  }

  list() {
    return {
      packages: Object.values(this.ledger.packages).map(clone),
      attempts: Object.values(this.ledger.attempts).map(clone),
      grants: Object.values(this.ledger.grants).map(clone),
      receipts: Object.values(this.ledger.receipts).map(clone),
    }
  }

  async createTaskPackage(input) {
    const pkg = buildTaskPackage(input)
    return this._commit(ledger => {
      const existing = ledger.packages[pkg.packageId]
      if (existing) {
        if (existing.digest === pkg.digest) return { ...clone(existing), duplicate: true }
        throw bridgeError(409, `任务包 ${pkg.packageId} 已存在不同内容`, { code: 'bridge.package-conflict', values: { packageId: pkg.packageId } })
      }
      ledger.packages[pkg.packageId] = pkg
      return pkg
    })
  }

  /** @param {{attemptId?: any, requestKey?: any, packageId?: any, taskPackage?: any, goalId?: any, reservationId?: any, runId?: any, backend?: any}} [arg] */
  async recordAttempt({ attemptId, requestKey, packageId, taskPackage, goalId = '', reservationId = '', runId = '', backend = '' } = {}) {
    if (!nonEmpty(attemptId) || !nonEmpty(requestKey)) {
      throw bridgeError(400, '尝试缺少 attemptId/requestKey', { code: 'bridge.invalid-package', values: { field: 'attemptId' } })
    }
    let suppliedPackage = null
    if (taskPackage !== undefined && taskPackage !== null) {
      const verdict = validateTaskPackage(taskPackage)
      if (!verdict.ok) {
        const first = verdict.errors[0]
        throw bridgeError(409, `任务包校验失败：${first.field} (${first.code})`, { code: 'bridge.invalid-package', values: { field: first.field } })
      }
      suppliedPackage = taskPackage
      if (!nonEmpty(packageId)) packageId = taskPackage.packageId
      else if (packageId !== taskPackage.packageId) throw bridgeError(409, '尝试 packageId 与任务包不符', { code: 'bridge.invalid-package', values: { field: 'packageId' } })
    }
    return withPoolLock(() => this._commit(ledger => {
      if (ledger.attempts[attemptId]) {
        throw bridgeError(409, `尝试 ${attemptId} 已存在，不能重复预留或重放`, { code: 'bridge.attempt-replayed', values: { attemptId, requestKey: String(requestKey ?? '') } })
      }
      const sameKey = Object.values(ledger.attempts).find(entry => entry.requestKey === requestKey)
      if (sameKey) {
        if (sameKey.state === 'unknown') {
          throw bridgeError(409, `requestKey ${requestKey} 的尝试 ${sameKey.attemptId} 退出未知，仍在占用资源池，等待核对且不自动重放`,
            { code: 'bridge.exit.unknown-holding', values: { attemptId: sameKey.attemptId, requestKey } })
        }
        throw bridgeError(409, `requestKey ${requestKey} 已用于尝试 ${sameKey.attemptId}，不能重放`, { code: 'bridge.attempt-replayed', values: { attemptId: sameKey.attemptId, requestKey } })
      }
      const storedPackage = packageId ? ledger.packages[packageId] : null
      if (packageId && !storedPackage) {
        throw bridgeError(409, `任务包 ${packageId} 不存在`, { code: 'bridge.invalid-package', values: { field: 'packageId' } })
      }
      const pkg = suppliedPackage ?? storedPackage ?? null
      if (suppliedPackage && storedPackage && suppliedPackage.digest !== storedPackage.digest) {
        throw bridgeError(409, `任务包 ${packageId} 内容与台账不符`, { code: 'bridge.invalid-package', values: { field: 'digest' } })
      }
      if (pkg) {
        const grants = Object.values(ledger.grants).filter(grant => grant.packageId === pkg.packageId && grant.planId === pkg.planId)
        const latest = grants.reduce((max, grant) => Math.max(max, Number(grant.planRevision ?? 0)), pkg.planRevision)
        if (latest > pkg.planRevision) {
          throw bridgeError(409, `任务包 ${pkg.packageId} 修订 ${pkg.planRevision} 已过期，当前修订 ${latest}`,
            { code: 'bridge.refused.stale-version', values: { field: 'planRevision', expected: latest, actual: pkg.planRevision } })
        }
      }
      const at = this.clock().toISOString()
      const attempt = {
        attemptId, requestKey, packageId: packageId ?? '', goalId: String(goalId || pkg?.goalId || ''),
        packageDigest: pkg?.digest ?? '', packageRevision: pkg?.planRevision ?? null,
        reservationId, runId, backend: normalizeBackend(backend || pkg?.sender?.backend || ''),
        state: 'reserved', revision: 1, at, updatedAt: at,
      }
      ledger.attempts[attemptId] = attempt
      return clone(attempt)
    }))
  }

  async assertDispatchable({ attemptId = '', requestKey = '' } = {}) {
    await this._ensureLoaded()
    const attempts = Object.values(this.ledger.attempts)
    const byId = attemptId ? this.ledger.attempts[String(attemptId)] : null
    if (attemptId && byId) {
      if (byId.state === 'unknown') {
        throw bridgeError(409, `尝试 ${attemptId} 退出未知，仍在占用资源池：等待核对、不自动重放`,
          { code: 'bridge.exit.unknown-holding', values: { attemptId, requestKey: String(byId.requestKey ?? requestKey ?? '') } })
      }
      if (byId.state === 'released' || byId.state === 'consumed') {
        throw bridgeError(409, `尝试 ${attemptId} 已结清（${byId.state}），不能重放`, { code: 'bridge.attempt-replayed', values: { attemptId, requestKey: String(requestKey ?? byId.requestKey ?? '') } })
      }
    }
    if (requestKey) {
      const sameKey = attempts.find(entry => entry.requestKey === requestKey && entry.attemptId !== attemptId)
      if (sameKey) {
        if (sameKey.state === 'unknown') {
          throw bridgeError(409, `requestKey ${requestKey} 的尝试 ${sameKey.attemptId} 退出未知，仍在占用资源池：等待核对、不自动重放`,
            { code: 'bridge.exit.unknown-holding', values: { attemptId: sameKey.attemptId, requestKey } })
        }
        if (sameKey.state === 'reserved' || sameKey.state === 'released' || sameKey.state === 'consumed') {
          throw bridgeError(409, `requestKey ${requestKey} 已用于尝试 ${sameKey.attemptId}，不能重放`, { code: 'bridge.attempt-replayed', values: { attemptId: sameKey.attemptId, requestKey } })
        }
      }
    }
    return { ok: true }
  }

  /** 取消后未确认退出或宿主异常退出：进入 unknown，保留占用，等待显式核对。 */
  async markUnknownExit({ attemptId = '', requestKey = '', detail = '' } = {}) {
    return this._commit(ledger => {
      const attempt = attemptId ? ledger.attempts[attemptId] : Object.values(ledger.attempts).find(entry => entry.requestKey === requestKey)
      if (!attempt) throw bridgeError(404, `未知尝试：${attemptId || requestKey}`, { code: 'bridge.attempt-unknown', values: { attemptId: attemptId || requestKey } })
      if (attempt.state === 'released' || attempt.state === 'consumed') {
        throw bridgeError(409, `尝试 ${attempt.attemptId} 已结清（${attempt.state}），不能再标为未知退出`,
          { code: 'bridge.reconcile-conflict', values: { attemptId: attempt.attemptId, requestId: '', state: attempt.state } })
      }
      const at = this.clock().toISOString()
      attempt.state = 'unknown'
      attempt.unknownAt = attempt.unknownAt ?? at
      attempt.revision = Number(attempt.revision ?? 1) + 1
      attempt.updatedAt = at
      if (detail) attempt.unknownDetail = String(detail).slice(0, 500)
      return clone(attempt)
    })
  }

  /** Host 重启恢复：任何仍为 reserved 的尝试转为 unknown，不自动重放。 */
  async recoverReservedOnRestart() {
    return this._commit(ledger => {
      const at = this.clock().toISOString()
      const recovered = []
      for (const attempt of Object.values(ledger.attempts)) {
        if (attempt.state !== 'reserved') continue
        attempt.state = 'unknown'
        attempt.unknownAt = attempt.unknownAt ?? at
        attempt.revision = Number(attempt.revision ?? 1) + 1
        attempt.updatedAt = at
        attempt.unknownDetail = 'host-restart'
        recovered.push(attempt.attemptId)
      }
      return { recovered }
    })
  }

  /** Successful confirmed worker turn settles its reserved bridge attempt; unknown exits must use reconcile. */
  /** @param {{attemptId?: any, requestKey?: any, requestId?: any, outcome?: any, reason?: any, actor?: any, expectedRevision?: any, settle?: any}} [arg] */
  async finishAttempt({ attemptId = '', requestKey = '', requestId = '', outcome = 'consumed', reason = '', actor, expectedRevision, settle } = {}) {
    if (!nonEmpty(requestId)) throw bridgeError(400, '结清缺少 requestId', { code: 'bridge.invalid-package', values: { field: 'requestId' } })
    if (outcome !== 'consumed' && outcome !== 'released') {
      throw bridgeError(400, `未知结清结果：${outcome}`, { code: 'bridge.invalid-package', values: { field: 'outcome' } })
    }
    if (!nonEmpty(reason)) throw bridgeError(400, '结清必须说明原因', { code: 'bridge.invalid-package', values: { field: 'reason' } })
    return withPoolLock(() => this._commit(async ledger => {
      const prior = ledger.finishes?.[requestId]
      if (prior) {
        if (prior.attemptId !== String(attemptId ?? '') || prior.outcome !== outcome || prior.reason !== reason) {
          throw bridgeError(409, `结清请求 ${requestId} 已用于不同内容`, { code: 'bridge.reconcile-conflict', values: { attemptId: String(attemptId ?? ''), requestId, state: '' } })
        }
        return { duplicate: true, attempt: clone(ledger.attempts[prior.attemptId]), finish: clone(prior) }
      }
      const attempt = attemptId ? ledger.attempts[attemptId] : Object.values(ledger.attempts).find(entry => entry.requestKey === requestKey)
      if (!attempt) throw bridgeError(404, `未知尝试：${attemptId || requestKey}`, { code: 'bridge.attempt-unknown', values: { attemptId: attemptId || requestKey } })
      if (attempt.state === 'unknown') {
        throw bridgeError(409, `尝试 ${attempt.attemptId} 退出未知，必须显式核对，不能自动结清或重放`,
          { code: 'bridge.exit.unknown-holding', values: { attemptId: attempt.attemptId, requestKey: String(attempt.requestKey ?? requestKey ?? '') } })
      }
      if (attempt.state !== 'reserved') {
        throw bridgeError(409, `尝试 ${attempt.attemptId} 已结清（${attempt.state}），不能重放`,
          { code: 'bridge.attempt-replayed', values: { attemptId: attempt.attemptId, requestKey: String(attempt.requestKey ?? requestKey ?? '') } })
      }
      if (expectedRevision !== undefined && Number(expectedRevision) !== Number(attempt.revision)) {
        throw bridgeError(409, `尝试 ${attempt.attemptId} 修订已变化：${attempt.revision} != ${expectedRevision}`,
          { code: 'bridge.reconcile-version-mismatch', values: { attemptId: attempt.attemptId, expected: expectedRevision, actual: attempt.revision } })
      }
      if (typeof settle === 'function') await settle(clone(attempt), outcome)
      const at = this.clock().toISOString()
      attempt.state = outcome
      attempt.revision = Number(attempt.revision ?? 1) + 1
      attempt.updatedAt = at
      attempt.finishedAt = at
      attempt.finishReason = reason
      if (isObject(actor) && (nonEmpty(actor.id) || nonEmpty(actor.kind))) attempt.finishedBy = { kind: actor.kind ?? '', id: actor.id ?? '' }
      const record = { requestId, attemptId: attempt.attemptId, outcome, reason, actor: isObject(actor) ? { kind: actor.kind ?? '', id: actor.id ?? '' } : null, at }
      ledger.finishes[requestId] = record
      return { duplicate: false, attempt: clone(attempt), finish: clone(record) }
    }))
  }

  /** @param {{attemptId?: any, requestId?: any, outcome?: any, reason?: any, actor?: any, expectedRevision?: any, settle?: any}} [arg] */
  async reconcile({ attemptId, requestId, outcome, reason, actor, expectedRevision, settle } = {}) {
    if (!nonEmpty(requestId)) throw bridgeError(400, '核对缺少 requestId', { code: 'bridge.invalid-package', values: { field: 'requestId' } })
    if (outcome !== 'consumed' && outcome !== 'released') {
      throw bridgeError(400, `未知核对结果：${outcome}`, { code: 'bridge.invalid-package', values: { field: 'outcome' } })
    }
    if (!nonEmpty(reason)) throw bridgeError(400, '核对必须说明原因', { code: 'bridge.invalid-package', values: { field: 'reason' } })
    if (!isObject(actor) || (!nonEmpty(actor.id) && !nonEmpty(actor.kind))) {
      throw bridgeError(403, '核对需要显式操作者身份', { code: 'bridge.refused.forged-origin', values: { field: 'actor', expected: 'actor', actual: '' } })
    }
    return withPoolLock(() => this._commit(async ledger => {
      const prior = ledger.reconciles[requestId]
      if (prior) {
        if (prior.attemptId !== String(attemptId ?? '') || prior.outcome !== outcome || prior.reason !== reason) {
          throw bridgeError(409, `核对请求 ${requestId} 已用于不同内容`, { code: 'bridge.reconcile-conflict', values: { attemptId: '', requestId, state: '' } })
        }
        return { duplicate: true, attempt: clone(ledger.attempts[prior.attemptId]), reconcile: clone(prior) }
      }
      const attempt = attemptId ? ledger.attempts[attemptId] : null
      if (!attempt) throw bridgeError(404, `未知尝试：${attemptId}`, { code: 'bridge.attempt-unknown', values: { attemptId: String(attemptId ?? '') } })
      if (attempt.state !== 'unknown') {
        throw bridgeError(409, `尝试 ${attempt.attemptId} 当前状态为 ${attempt.state}，只有 unknown 才能核对结清`,
          { code: 'bridge.reconcile-conflict', values: { attemptId: attempt.attemptId, requestId: String(requestId ?? ''), state: attempt.state } })
      }
      if (expectedRevision !== undefined && Number(expectedRevision) !== Number(attempt.revision)) {
        throw bridgeError(409, `尝试 ${attempt.attemptId} 修订已变化：${attempt.revision} != ${expectedRevision}`,
          { code: 'bridge.reconcile-version-mismatch', values: { attemptId: attempt.attemptId, expected: expectedRevision, actual: attempt.revision } })
      }
      if (typeof settle === 'function') await settle(clone(attempt), outcome)
      const at = this.clock().toISOString()
      attempt.state = outcome
      attempt.revision = Number(attempt.revision ?? 1) + 1
      attempt.updatedAt = at
      attempt.reconciledAt = at
      attempt.reconciledBy = { kind: actor.kind ?? '', id: actor.id ?? '' }
      attempt.reconcileReason = reason
      const record = { requestId, attemptId: attempt.attemptId, outcome, reason, actor: { kind: actor.kind ?? '', id: actor.id ?? '' }, at }
      ledger.reconciles[requestId] = record
      return { duplicate: false, attempt: clone(attempt), reconcile: clone(record) }
    }))
  }

  /** 记录显式工具降级授权（绑定新计划修订），旧包修订随即过期不得再派。 */
  /** @param {{packageId?: any, planId?: any, planRevision?: any, oldRevision?: any, backend?: any, allowedTools?: any, grantedBy?: any, reason?: any, confirmedBy?: any, decision?: any}} [arg] */
  async recordGrant({ packageId, planId, planRevision, oldRevision, backend, allowedTools = [], grantedBy, reason = '', confirmedBy = '', decision = '' } = {}) {
    if (!nonEmpty(packageId) || !nonEmpty(planId) || !Number.isInteger(planRevision) || !nonEmpty(reason)) {
      throw bridgeError(400, '降级授权缺少 packageId/planId/planRevision/reason', { code: 'bridge.invalid-package', values: { field: 'grant' } })
    }
    return this._commit(ledger => {
      const key = `${packageId}|${planId}|${planRevision}`
      const existing = ledger.grants[key]
      if (existing) {
        if (existing.backend === normalizeBackend(backend) && JSON.stringify(existing.allowedTools) === JSON.stringify([...allowedTools].sort())) {
          return { ...clone(existing), duplicate: true }
        }
        throw bridgeError(409, `降级授权 ${key} 已存在不同内容`, { code: 'bridge.tool.downgrade-conflict', values: { key } })
      }
      const grant = {
        key, packageId, planId, planRevision, backend: normalizeBackend(backend),
        allowedTools: [...allowedTools].sort(), enforcement: 'unconstrained',
        ...(Number.isInteger(oldRevision) ? { oldRevision } : {}),
        ...(decision ? { decision } : {}),
        grantedBy: grantedBy ?? null, confirmedBy: confirmedBy ?? '', reason, at: this.clock().toISOString(),
      }
      ledger.grants[key] = grant
      return clone(grant)
    })
  }

  getGrant(key, planId, planRevision) {
    const lookup = planId !== undefined ? `${key}|${planId}|${planRevision}` : String(key ?? '')
    return this.ledger.grants[lookup] ? clone(this.ledger.grants[lookup]) : null
  }

  /** 换后端接手：校验持久交接包、权限子集、余额与原预留；回执与计费按 reservationId|runId 幂等。 */
  /** @param {any} [input] */
  async acceptHandoff(input = {}) {
    const { handoffStore, packageId, digest, toInstanceId, goalId, collaborationId, permissions,
      parentPermissions, budget, reservation, runId, ownershipEpoch, toOwnershipEpoch, actor } = input
    const pkg = input.package ?? (handoffStore && typeof handoffStore.get === 'function' ? handoffStore.get(packageId) : null)
    if (!pkg) throw bridgeError(409, `交接包 ${packageId ?? ''} 不存在`, { code: 'handoff.missing-field', values: { field: 'packageId', errors: ['packageId'] } })
    const verdict = checkHandoffAcceptance({
      package: pkg, digest, toInstanceId, goalId, collaborationId, permissions,
      parentPermissions, budget, reservation, ownershipEpoch, toOwnershipEpoch,
    })
    if (!nonEmpty(runId)) throw bridgeError(400, '接手缺少 runId', { code: 'bridge.invalid-package', values: { field: 'runId' } })
    const chargeKey = `${verdict.reservationId}|${runId}`
    const receiptKey = `${pkg.packageId}|${toInstanceId}`
    return withPoolLock(() => this._commit(ledger => {
      const existingReceipt = ledger.receipts[receiptKey]
      if (existingReceipt && existingReceipt.digest !== pkg.digest) {
        throw bridgeError(409, `交接包 ${pkg.packageId} 已被 ${toInstanceId} 以不同摘要加载`,
          { code: 'bridge.handoff.duplicate', values: { packageId: pkg.packageId, instanceId: toInstanceId, key: String(pkg.packageId ?? '') } })
      }
      if (existingReceipt && (existingReceipt.runId !== runId || existingReceipt.reservationId !== verdict.reservationId)) {
        throw bridgeError(409, `交接包 ${pkg.packageId} 已以不同 runId/预留承接，禁止重复计费`,
          { code: 'bridge.handoff.duplicate', values: { packageId: pkg.packageId, instanceId: toInstanceId, key: String(existingReceipt.runId ?? '') } })
      }
      for (const [key, charge] of Object.entries(ledger.charges ?? {})) {
        if (!isObject(charge)) continue
        if (charge.reservationId === verdict.reservationId && charge.runId !== runId) {
          throw bridgeError(409, `预留 ${verdict.reservationId} 已由运行 ${charge.runId} 计费，禁止用新 runId 重复计费`,
            { code: 'bridge.handoff.duplicate', values: { packageId: pkg.packageId, instanceId: toInstanceId, key } })
        }
        if (charge.runId === runId && charge.reservationId !== verdict.reservationId) {
          throw bridgeError(409, `运行 ${runId} 已绑定预留 ${charge.reservationId}，不能改绑 ${verdict.reservationId}`,
            { code: 'bridge.handoff.duplicate', values: { packageId: pkg.packageId, instanceId: toInstanceId, key } })
        }
      }
      const existingCharge = ledger.charges[chargeKey]
      const tokens = Number(budget.requestedTokens)
      if (existingCharge) {
        const sameCharge = existingCharge.packageId === pkg.packageId && existingCharge.toInstanceId === toInstanceId
          && Number(existingCharge.tokens) === tokens
        if (!sameCharge) {
          throw bridgeError(409, `计费键 ${chargeKey} 已存在不同内容的计费记录`,
            { code: 'bridge.handoff.duplicate', values: { packageId: pkg.packageId, instanceId: toInstanceId, key: chargeKey } })
        }
      }
      const at = this.clock().toISOString()
      let receipt = existingReceipt
      if (!receipt) {
        receipt = {
          packageId: pkg.packageId, instanceId: toInstanceId, digest: pkg.digest,
          reservationId: verdict.reservationId, reservationState: verdict.reservationState, runId,
          remaining: verdict.remaining, acceptedBy: actor ?? null, at,
        }
        ledger.receipts[receiptKey] = receipt
      }
      let charge = existingCharge
      if (!charge) {
        charge = {
          key: chargeKey, reservationId: verdict.reservationId, runId, packageId: pkg.packageId,
          toInstanceId, tokens, at,
        }
        ledger.charges[chargeKey] = charge
      }
      return {
        duplicate: Boolean(existingReceipt),
        receipt: { packageId: pkg.packageId, instanceId: toInstanceId, digest: pkg.digest, duplicate: Boolean(existingReceipt) },
        charge: { ...clone(charge), duplicate: Boolean(existingCharge) },
        remaining: verdict.remaining,
      }
    }))
  }

  /** 回滚尚未随协调者切换提交的接手回执与计费（同包/同实例/同 runId 才删除，幂等）。 */
  /** @param {{ packageId?: any, toInstanceId?: any, runId?: any, digest?: any }} [input] */
  async rollbackHandoff({ packageId, toInstanceId, runId, digest } = {}) {
    if (!nonEmpty(packageId) || !nonEmpty(toInstanceId)) return { removedReceipt: false, removedCharge: false }
    const receiptKey = `${packageId}|${toInstanceId}`
    return withPoolLock(() => this._commit(ledger => {
      const receipt = ledger.receipts?.[receiptKey]
      if (!isObject(receipt)) return { removedReceipt: false, removedCharge: false }
      if (digest && receipt.digest !== digest) return { removedReceipt: false, removedCharge: false }
      if (runId && receipt.runId !== runId) return { removedReceipt: false, removedCharge: false }
      delete ledger.receipts[receiptKey]
      let removedCharge = false
      const chargeKey = `${receipt.reservationId}|${receipt.runId}`
      const charge = ledger.charges?.[chargeKey]
      if (isObject(charge) && charge.packageId === packageId && charge.toInstanceId === toInstanceId) {
        delete ledger.charges[chargeKey]
        removedCharge = true
      }
      return { removedReceipt: true, removedCharge }
    }))
  }
}
