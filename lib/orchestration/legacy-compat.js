/**
 * A0-A legacy domain compatibility layer. The migrated snapshot under `legacy/state/` stays immutable evidence:
 * read-only projections, legacy-bot role snapshots and deterministic legacy ticket actions live in kernel SQLite.
 * No legacy source file is written and no past instance is synthesised.
 */
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { commandFailure } from './request.js'
import { LEGACY_MANIFEST, LEGACY_RUNTIME_DIR, verifyLegacyMigration } from './legacy.js'
import { canonicalJson } from '../live/workflow-store.js'
import { INSTANCE_STATUSES, ROLE_SOURCES, ROLE_STATUSES, TASK_STATUSES, builtinRoles, normalizeRoleContent } from '../live/roles.js'

export const LEGACY_COMPAT_SCHEMA = 'kernel-legacy-compat.v1'
export const LEGACY_TICKET_ACTION = 'legacy-ticket'
export const LEGACY_TICKET_ACTION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,79}$/

const IN_FLIGHT_TICKETS = new Set(['preparing', 'running', 'working', 'awaiting-answer'])
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = value => (typeof value === 'string' ? value.trim() : '')
const sha256 = value => createHash('sha256').update(value).digest('hex')
const digestOf = value => `sha256:${sha256(value)}`

/** Projection-only views keep primitive fields; no nested legacy object is echoed without a shape. */
const stringField = (value, max = 300) => (typeof value === 'string' && value ? value.slice(0, max) : undefined)
const finiteField = value => (Number.isFinite(value) ? Number(value) : undefined)

function normalizeWorkflowRef(ref) {
  if (!isObject(ref)) return undefined
  const template = stringField(ref.template, 80)
  if (!template) return undefined
  return {
    template,
    ...(finiteField(ref.templateVersion) !== undefined ? { templateVersion: finiteField(ref.templateVersion) } : {}),
    ...(finiteField(ref.contractRevision) !== undefined ? { contractRevision: finiteField(ref.contractRevision) } : {}),
  }
}

function projectGoal(goal) {
  const out = { id: String(goal.id ?? ''), state: String(goal.state ?? '') }
  for (const key of ['objective', 'repo', 'env', 'mode', 'phase', 'chatId']) {
    const value = stringField(goal[key])
    if (value !== undefined) out[key] = value
  }
  for (const key of ['round']) {
    const value = finiteField(goal[key])
    if (value !== undefined) out[key] = value
  }
  if (goal.stopped === true) out.stopped = true
  const ref = normalizeWorkflowRef(goal.workflowRef)
  if (ref) out.workflowRef = ref
  for (const key of ['createdAt', 'updatedAt']) {
    const value = stringField(goal[key], 40)
    if (value !== undefined) out[key] = value
  }
  return out
}

function projectTicket(ticket) {
  const out = { id: String(ticket.id ?? ''), status: String(ticket.status ?? '') }
  for (const key of ['title', 'goalId', 'repoId']) {
    const value = stringField(ticket[key])
    if (value !== undefined) out[key] = value
  }
  const workflow = isObject(ticket.workflow) ? ticket.workflow : undefined
  const workflowKey = workflow ? stringField(workflow.key, 120) : undefined
  const workflowNodeId = workflow ? stringField(workflow.nodeId, 80) : undefined
  if (workflowKey) out.workflowKey = workflowKey
  if (workflowNodeId) out.workflowNodeId = workflowNodeId
  for (const key of ['createdAt', 'updatedAt']) {
    const value = stringField(ticket[key], 40)
    if (value !== undefined) out[key] = value
  }
  return out
}

function projectWorkflow(goalId, state) {
  const nodes = Array.isArray(state.nodes) ? state.nodes.filter(isObject) : []
  return {
    goalId,
    status: String(state.status ?? ''),
    ...(isObject(state.template) ? {
      template: {
        id: String(state.template.id ?? ''),
        version: finiteField(state.template.version) ?? null,
        digest: String(state.template.digest ?? ''),
      },
    } : {}),
    nodes: nodes.map(node => ({
      id: String(node.id ?? ''),
      status: String(node.status ?? ''),
      ...(typeof node.taskRole === 'string' && node.taskRole ? { taskRole: node.taskRole } : {}),
      dependsOn: Array.isArray(node.dependsOn) ? node.dependsOn.map(String) : [],
    })),
  }
}

function projectBot(bot) {
  const out = { id: String(bot.id ?? ''), name: String(bot.name ?? bot.id ?? '') }
  for (const key of ['description', 'whenToUse', 'backend', 'deliverable']) {
    const value = stringField(bot[key])
    if (value !== undefined) out[key] = value
  }
  return out
}

function migrationRow(store) {
  return store.transaction(q => q.get(`SELECT migration_id, source_root, snapshot_digest, state, migrated_at,
    rolled_back_at, rollback_reason FROM kernel_migrations ORDER BY migrated_at LIMIT 1`))
}

async function readJsonFile(root, rel, errorCode = 'KERNEL_MIGRATION_CORRUPT') {
  const path = join(root, ...rel.split('/'))
  let text
  try { text = await readFile(path, 'utf8') }
  catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw commandFailure(errorCode, `旧状态文件不可读：${rel}`, 503)
  }
  try { return JSON.parse(text) }
  catch { throw commandFailure(errorCode, `旧状态文件不可解析：${rel}`, 503) }
}

/**
 * Load the migrated state. The immutable snapshot is always verified first; when the kernel compatibility runtime has
 * seeded its working copy (`legacy/runtime/state`), that copy is the source unless `source: 'snapshot'` is requested.
 * Requires a completed migration unless the caller only reads a rolled-back directory for inspection.
 * @param {{ store?: any, allowRolledBack?: boolean, source?: 'auto'|'snapshot'|'runtime' }} [options]
 */
export async function readLegacyMigratedState(options = {}) {
  const { store, allowRolledBack = false, source = 'auto' } = options
  if (!store || typeof store.transaction !== 'function') {
    throw commandFailure('KERNEL_OPTIONS_INVALID', '缺少已打开的内核存储', 422)
  }
  if (store.metadata().mode !== 'independent') {
    throw commandFailure('KERNEL_MODE_MISMATCH', '仅独立模式内核支持旧领域兼容操作', 422)
  }
  const row = migrationRow(store)
  if (!row) throw commandFailure('KERNEL_LEGACY_NOT_MIGRATED', '尚未迁移旧状态：先完成 migrate-legacy 再使用兼容入口', 409)
  if (row.state !== 'completed' && row.state !== 'rolled_back') {
    throw commandFailure('KERNEL_MIGRATION_CORRUPT', '迁移状态不可核对', 503)
  }
  if (row.state === 'rolled_back' && !allowRolledBack) {
    throw commandFailure('KERNEL_MIGRATION_ROLLED_BACK', '旧状态迁移已回滚：兼容入口只读核对，不再推进旧领域', 409)
  }
  const verified = await verifyLegacyMigration({ store })
  if (!verified.ok || verified.present !== true) {
    throw commandFailure('KERNEL_MIGRATION_CORRUPT', '迁移快照核对失败', 503)
  }
  const manifestText = await readFile(join(store.root, ...LEGACY_MANIFEST.split('/')), 'utf8').catch(() => {
    throw commandFailure('KERNEL_MIGRATION_CORRUPT', '迁移清单缺失或不可读', 503)
  })
  let manifest
  try { manifest = JSON.parse(manifestText) }
  catch { throw commandFailure('KERNEL_MIGRATION_CORRUPT', '迁移清单不是有效 JSON', 503) }
  let stateRoot = join(store.root, 'legacy', 'state')
  let resolvedSource = 'snapshot'
  if (source !== 'snapshot') {
    const runtimeRoot = join(store.root, ...LEGACY_RUNTIME_DIR.split('/'), 'state')
    const info = await lstat(runtimeRoot).catch(error => { if (error?.code === 'ENOENT') return undefined; throw error })
    if (info) {
      const own = typeof process.getuid !== 'function' || info.uid === process.getuid()
      if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) || !own) {
        throw commandFailure('KERNEL_FILE_UNSAFE', '旧领域运行副本须为当前用户私有的普通目录', 503)
      }
      stateRoot = runtimeRoot
      resolvedSource = 'runtime'
    } else if (source === 'runtime') {
      throw commandFailure('KERNEL_LEGACY_RUNTIME_MISSING', '旧领域运行副本尚未初始化', 409)
    }
  }
  const fileError = resolvedSource === 'runtime' ? 'KERNEL_LEGACY_RUNTIME_CORRUPT' : 'KERNEL_MIGRATION_CORRUPT'
  const read = rel => readJsonFile(stateRoot, rel, fileError)
  const [live, liveState, goals, coordination, roles, botsDoc] = await Promise.all([
    read('live.json'), read('live-state.json'), read('goals.json'), read('coordination.json'), read('roles.json'),
    read('worker-bots.json'),
  ])
  const workflows = {}
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : []
  for (const entry of entries) {
    if (!isObject(entry) || typeof entry.path !== 'string') continue
    const match = /^workflow\/([^/]+)\/state\.json$/.exec(entry.path)
    if (!match) continue
    const state = await read(entry.path)
    if (isObject(state)) workflows[match[1]] = state
  }
  return {
    manifest,
    verified,
    source: resolvedSource,
    migration: {
      migrationId: row.migration_id, snapshotDigest: row.snapshot_digest, state: row.state,
      sourceRoot: row.source_root, migratedAt: row.migrated_at,
      ...(row.rolled_back_at ? { rolledBackAt: row.rolled_back_at } : {}),
      ...(row.rollback_reason ? { rollbackReason: row.rollback_reason } : {}),
    },
    live: isObject(live) ? live : undefined,
    liveState: isObject(liveState) ? liveState : undefined,
    goals: isObject(goals) && Array.isArray(goals.goals) ? goals.goals.filter(isObject) : [],
    coordination: isObject(coordination) ? coordination : undefined,
    roles: isObject(roles) ? roles : undefined,
    rolesDocument: roles,
    bots: isObject(botsDoc) && Array.isArray(botsDoc.bots) ? botsDoc.bots.filter(isObject) : [],
    workflows,
  }
}

function ticketMap(liveState) {
  return isObject(liveState?.tickets) ? liveState.tickets : {}
}

/** Read-only domain projection over the migrated snapshot plus kernel compat tables. */
export async function legacyStateView({ store }) {
  const state = await readLegacyMigratedState({ store, allowRolledBack: true })
  const tickets = Object.values(ticketMap(state.liveState)).filter(isObject).map(projectTicket)
    .sort((left, right) => left.id.localeCompare(right.id))
  const goals = state.goals.map(projectGoal).sort((left, right) => left.id.localeCompare(right.id))
  const workflows = Object.keys(state.workflows).sort().map(goalId => projectWorkflow(goalId, state.workflows[goalId]))
  const bots = state.bots.map(projectBot).filter(bot => bot.id).sort((left, right) => left.id.localeCompare(right.id))
  const snapshotRoles = Array.isArray(state.roles?.roles) ? state.roles.roles.filter(isObject) : []
  const snapshotInstances = Array.isArray(state.roles?.instances) ? state.roles.instances.filter(isObject) : []
  const projection = legacyRolesView({ store })
  const mappedRoles = projection.legacyBotRoles
  const actions = legacyActionsView({ store }).actions
  const repoIds = Array.isArray(state.live?.repos)
    ? state.live.repos.filter(isObject).map(repo => String(repo.id ?? repo.name ?? '')).filter(Boolean).sort() : []
  const chats = Array.isArray(state.live?.octo?.watchChatIds) ? state.live.octo.watchChatIds.map(String).sort() : []
  return {
    schema: LEGACY_COMPAT_SCHEMA,
    source: state.source,
    migration: state.migration,
    goals,
    tickets,
    workflows,
    bots,
    snapshotRoles: snapshotRoles.map(role => ({
      id: String(role.id ?? ''), name: String(role.name ?? role.id ?? ''), ...(typeof role.source === 'string' ? { source: role.source } : {}),
    })),
    snapshotInstances: snapshotInstances.map(instance => ({ id: String(instance.id ?? ''), roleId: String(instance.roleId ?? '') })),
    mappedRoles,
    roles: projection.roles,
    instances: projection.instances,
    legacyBotRoles: projection.legacyBotRoles,
    legacyRoles: projection.legacyRoles,
    legacyInstances: projection.legacyInstances,
    actions,
    affected: { repos: repoIds, chats },
    counts: {
      goals: goals.length,
      openGoals: goals.filter(goal => goal.state !== 'done').length,
      tickets: tickets.length,
      inFlightTickets: tickets.filter(ticket => IN_FLIGHT_TICKETS.has(ticket.status)).length,
      workflows: workflows.length,
      bots: bots.length,
      snapshotRoles: snapshotRoles.length,
      snapshotInstances: snapshotInstances.length,
      mappedRoles: mappedRoles.length,
      roles: projection.roles.length,
      instances: projection.instances.length,
      legacyBotRoles: projection.counts.legacyBotRoles,
      legacyRoles: projection.counts.legacyRoles,
      legacyInstances: projection.counts.legacyInstances,
      actions: actions.length,
    },
  }
}

function legacyBotContent(bot) {
  const botId = textOf(bot.id)
  return {
    name: bot.name || botId,
    summary: bot.description ?? '',
    workType: bot.deliverable === 'change' ? 'development' : 'other',
    responsibilities: bot.whenToUse ?? '',
    skills: Array.isArray(bot.skills?.prefer) ? bot.skills.prefer : [],
    prompt: typeof bot.prompt?.role === 'string' ? bot.prompt.role : typeof bot.prompt === 'string' ? bot.prompt : '',
    delivery: bot.deliverable === 'change' ? '交付代码改动与可核对结果。'
      : bot.deliverable === 'report' ? '交付报告与结论。' : '交付可核对结果。',
    backend: bot.backend ?? '',
    ...(bot.model !== undefined ? { model: bot.model } : {}),
  }
}

/** Deterministic kernel role id for one legacy bot, independent of migration order. */
export function legacyRoleIdOf(legacyBotId) {
  return `R-legacy-${sha256(canonicalJson({ legacyBotId: String(legacyBotId) })).slice(0, 10)}`
}

function parseStoredRole(row) {
  let content
  try { content = JSON.parse(row.content_json) }
  catch { throw commandFailure('KERNEL_LEGACY_ROLE_CORRUPT', '旧 Bot 岗位快照不可解析', 503) }
  if (digestOf(canonicalJson(content)) !== row.content_digest) {
    throw commandFailure('KERNEL_LEGACY_ROLE_CORRUPT', '旧 Bot 岗位快照摘要不一致', 503)
  }
  return {
    roleId: row.role_id, legacyBotId: row.legacy_bot_id, name: row.name, source: 'legacy-bot',
    content, contentDigest: row.content_digest, sourceDigest: row.source_digest, importedAt: row.imported_at,
  }
}

/**
 * Map legacy worker bots into immutable `legacy-bot` role snapshots without creating any instance. Repeating the
 * mapping is idempotent; a stored snapshot that diverges from the migrated bot definition is a conflict.
 */
export async function mapLegacyBotsToRoleSnapshots({ store }) {
  const state = await readLegacyMigratedState({ store })
  const pending = []
  const problems = []
  const seenBotIds = new Set()
  for (const bot of state.bots) {
    const legacyBotId = textOf(bot.id)
    if (!legacyBotId) { problems.push({ botId: '', errors: ['旧 Bot 缺少 id'] }); continue }
    if (seenBotIds.has(legacyBotId)) { problems.push({ botId: legacyBotId, errors: ['旧 Bot id 重复'] }); continue }
    seenBotIds.add(legacyBotId)
    const normalized = normalizeRoleContent(legacyBotContent(bot))
    if (normalized.errors.length) { problems.push({ botId: legacyBotId, errors: normalized.errors }); continue }
    const content = normalized.content
    const contentJson = canonicalJson(content)
    pending.push({
      roleId: legacyRoleIdOf(legacyBotId), legacyBotId, name: content.name, content,
      contentJson, contentDigest: digestOf(contentJson),
      warnings: { dropped: normalized.dropped, truncated: normalized.truncated },
    })
  }
  if (problems.length) {
    throw Object.assign(commandFailure('KERNEL_LEGACY_ROLE_INVALID',
      `旧 Bot 定义不合法，未写入岗位快照：${problems.length} 项`, 422), { problems })
  }
  const at = new Date().toISOString()
  const sourceDigest = state.migration.snapshotDigest
  const result = store.transaction(q => {
    const byBot = new Map(q.all('SELECT * FROM kernel_legacy_roles ORDER BY legacy_bot_id').map(row => [row.legacy_bot_id, row]))
    const byRole = new Map([...byBot.values()].map(row => [row.role_id, row]))
    let created = 0
    for (const item of pending) {
      const existing = byBot.get(item.legacyBotId)
      if (existing) {
        if (existing.role_id !== item.roleId || existing.content_digest !== item.contentDigest) {
          throw commandFailure('KERNEL_LEGACY_ROLE_CONFLICT',
            `旧 Bot ${item.legacyBotId} 的岗位快照与既有映射不一致：不能静默改写`, 409)
        }
        continue
      }
      if (byRole.has(item.roleId)) {
        throw commandFailure('KERNEL_LEGACY_ROLE_CONFLICT', `角色标识 ${item.roleId} 已存在不同映射`, 409)
      }
      if (q.get('SELECT role_id FROM kernel_legacy_role_defs WHERE role_id = ?', item.roleId)) {
        throw commandFailure('KERNEL_LEGACY_ROLE_CONFLICT', `角色标识 ${item.roleId} 与旧 roles.json 岗位定义冲突`, 409)
      }
      q.run(`INSERT INTO kernel_legacy_roles (role_id, legacy_bot_id, name, content_digest, content_json,
        source_digest, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      item.roleId, item.legacyBotId, item.name, item.contentDigest, item.contentJson, sourceDigest, at)
      created += 1
    }
    return {
      ok: true, created, existing: pending.length - created, total: pending.length,
      warnings: pending.filter(item => item.warnings.dropped.length || item.warnings.truncated.length)
        .map(item => ({ legacyBotId: item.legacyBotId, ...item.warnings })),
      roles: q.all('SELECT * FROM kernel_legacy_roles ORDER BY legacy_bot_id').map(parseStoredRole),
      instances: [],
    }
  })
  return result
}

const ROLE_SOURCE_SET = new Set(ROLE_SOURCES)
const ROLE_STATUS_SET = new Set(ROLE_STATUSES)
const INSTANCE_STATUS_SET = new Set(INSTANCE_STATUSES)
const TASK_STATUS_SET = new Set(TASK_STATUSES)

function roleDisplayName(role) {
  const versions = Array.isArray(role?.versions) ? role.versions : []
  const current = versions.find(version => isObject(version) && version.version === role?.currentVersion)
  const content = isObject(current?.content) ? current.content : isObject(role?.draft?.content) ? role.draft.content : undefined
  return textOf(content?.name) || textOf(role?.name) || textOf(role?.legacyName)
}

function scopeFieldOf(value) {
  return typeof value === 'string' && value.trim() ? value : null
}

function validateLegacyRoleRecord(role, roleIds, problems) {
  if (!isObject(role)) {
    problems.push({ kind: 'role', id: '', errors: ['岗位定义必须是对象'] })
    return undefined
  }
  const errors = []
  const id = typeof role.id === 'string' ? role.id : ''
  if (!id.trim()) errors.push('岗位缺少非空 id')
  else if (roleIds.has(id)) errors.push(`岗位 id 重复：${id}`)
  else roleIds.add(id)
  if (typeof role.source !== 'string' || !ROLE_SOURCE_SET.has(role.source)) errors.push('岗位来源不合法')
  const statusOk = typeof role.status === 'string' && ROLE_STATUS_SET.has(role.status)
  if (!statusOk) errors.push('岗位状态不合法')
  const versionList = role.versions
  const checkedVersions = new Map()
  if (!Array.isArray(versionList)) errors.push('岗位缺少版本列表 versions')
  else {
    for (const entry of versionList) {
      if (!isObject(entry)) { errors.push('岗位版本必须是对象'); continue }
      if (!Number.isSafeInteger(entry.version) || entry.version < 1) { errors.push('岗位版本号必须是正整数'); continue }
      if (checkedVersions.has(entry.version)) { errors.push(`岗位版本重复：v${entry.version}`); continue }
      if (!isObject(entry.content)) { errors.push(`岗位版本 v${entry.version} 缺少内容对象`); continue }
      if (typeof entry.digest !== 'string' || entry.digest !== sha256(canonicalJson(entry.content))) {
        errors.push(`岗位版本 v${entry.version} 摘要与内容不一致`)
      }
      if (entry.createdAt !== undefined && typeof entry.createdAt !== 'string') errors.push('岗位版本 createdAt 必须是字符串')
      if (entry.note !== undefined && typeof entry.note !== 'string') errors.push('岗位版本 note 必须是字符串')
      if (!textOf(entry.content.name)) errors.push(`岗位版本 v${entry.version} 缺少名称`)
      checkedVersions.set(entry.version, entry)
    }
  }
  const currentVersion = role.currentVersion
  if (!Number.isSafeInteger(currentVersion) || currentVersion < 0) errors.push('岗位 currentVersion 必须是非负整数')
  else if (statusOk && role.status === 'draft') {
    if (currentVersion > 0 && !checkedVersions.has(currentVersion)) errors.push(`岗位草案 currentVersion 缺少对应版本：v${currentVersion}`)
  } else if (currentVersion < 1 || !checkedVersions.has(currentVersion)) {
    errors.push(`岗位 currentVersion 缺少对应版本：v${currentVersion}`)
  }
  if (role.draft !== undefined) {
    if (!isObject(role.draft)) errors.push('岗位草案 draft 必须是对象')
    else {
      if (!Number.isSafeInteger(role.draft.baseVersion) || role.draft.baseVersion < 0) errors.push('岗位草案 baseVersion 必须是非负整数')
      if (!isObject(role.draft.content) || !textOf(role.draft.content.name)) errors.push('岗位草案缺少有效内容')
      if (role.draft.updatedAt !== undefined && typeof role.draft.updatedAt !== 'string') errors.push('岗位草案 updatedAt 必须是字符串')
      if (role.draft.note !== undefined && typeof role.draft.note !== 'string') errors.push('岗位草案 note 必须是字符串')
    }
  }
  if (statusOk && role.status === 'draft' && !isObject(role.draft)) errors.push('草案岗位缺少 draft 内容')
  if (role.legacyBotId !== undefined && role.legacyBotId !== null
    && (typeof role.legacyBotId !== 'string' || !role.legacyBotId.trim())) errors.push('岗位 legacyBotId 必须是非空字符串')
  if (role.copiedFrom !== undefined && role.copiedFrom !== null && typeof role.copiedFrom !== 'string') errors.push('岗位 copiedFrom 必须是字符串')
  if (role.audit !== undefined) {
    if (!Array.isArray(role.audit)) errors.push('岗位 audit 必须是数组')
    else for (const item of role.audit) {
      if (!isObject(item) || typeof item.kind !== 'string' || typeof item.at !== 'string') errors.push('岗位 audit 条目结构不合法')
    }
  }
  if (role.name !== undefined && role.name !== null && typeof role.name !== 'string') errors.push('岗位 name 必须是字符串')
  const name = roleDisplayName(role)
  if (!name) errors.push('岗位名称不能为空')
  if (errors.length) { problems.push({ kind: 'role', id, errors }); return undefined }
  const rawJson = canonicalJson(role)
  return {
    roleId: id, name, source: role.source, status: role.status,
    legacyBotId: typeof role.legacyBotId === 'string' ? role.legacyBotId : null,
    currentVersion, rawJson, contentDigest: digestOf(rawJson),
  }
}

function validateLegacyInstanceRecord(instance, instanceIds, roleDefs, problems) {
  if (!isObject(instance)) {
    problems.push({ kind: 'instance', id: '', errors: ['实例必须是对象'] })
    return undefined
  }
  const errors = []
  const id = typeof instance.id === 'string' ? instance.id : ''
  if (!id.trim()) errors.push('实例缺少非空 id')
  else if (instanceIds.has(id)) errors.push(`实例 id 重复：${id}`)
  else instanceIds.add(id)
  const roleId = typeof instance.roleId === 'string' ? instance.roleId : ''
  if (!roleId.trim()) errors.push('实例缺少 roleId')
  if (!Number.isSafeInteger(instance.roleVersion) || instance.roleVersion < 1) errors.push('实例 roleVersion 必须是正整数')
  if (typeof instance.status !== 'string' || !INSTANCE_STATUS_SET.has(instance.status)) errors.push('实例状态不合法')
  const scope = instance.scope
  const goalId = isObject(scope) ? scopeFieldOf(scope.goalId) : null
  const collaborationId = isObject(scope) ? scopeFieldOf(scope.collaborationId) : null
  if (!isObject(scope)) errors.push('实例缺少作用域 scope')
  else {
    if (scope.goalId !== undefined && typeof scope.goalId !== 'string') errors.push('实例 scope.goalId 必须是字符串')
    if (scope.collaborationId !== undefined && typeof scope.collaborationId !== 'string') errors.push('实例 scope.collaborationId 必须是字符串')
    if (!goalId && !collaborationId) errors.push('实例 scope 须指明目标或协同')
  }
  let roleEntry = roleDefs.get(roleId)
  let versionList = Array.isArray(roleEntry?.versions) ? roleEntry.versions : []
  if (!roleEntry) {
    const builtin = builtinRoles().find(role => role.id === roleId)
    if (builtin) { roleEntry = builtin; versionList = builtin.versions }
  }
  let versionEntry
  if (!roleEntry) errors.push(`实例引用的岗位不存在：${roleId}`)
  else {
    versionEntry = versionList.find(version => isObject(version) && version.version === instance.roleVersion)
    if (!versionEntry) errors.push(`实例引用的岗位版本不存在：${roleId}@v${String(instance.roleVersion)}`)
  }
  const brief = instance.effectiveBrief
  if (!isObject(brief)) errors.push('实例缺少冻结说明 effectiveBrief')
  else {
    if (brief.roleId === undefined || brief.roleId !== instance.roleId) errors.push('实例 effectiveBrief.roleId 与 roleId 不一致')
    if (brief.roleVersion === undefined || brief.roleVersion !== instance.roleVersion) errors.push('实例 effectiveBrief.roleVersion 与 roleVersion 不一致')
    if (brief.instanceId !== undefined && brief.instanceId !== instance.id) errors.push('实例 effectiveBrief.instanceId 与实例 id 不一致')
    if (brief.scope !== undefined && !isObject(brief.scope)) errors.push('实例 effectiveBrief.scope 必须是对象')
    if (brief.roleDigest !== undefined
      && (typeof brief.roleDigest !== 'string' || !versionEntry || brief.roleDigest !== versionEntry.digest)) {
      errors.push('实例 effectiveBrief.roleDigest 与岗位版本摘要不一致')
    }
  }
  if (instance.tasks !== undefined) {
    if (!Array.isArray(instance.tasks)) errors.push('实例 tasks 必须是数组')
    else {
      const taskIds = new Set()
      for (const task of instance.tasks) {
        if (!isObject(task)) { errors.push('实例任务必须是对象'); continue }
        const taskId = textOf(task.id)
        if (!taskId) errors.push('实例任务缺少 id')
        else if (taskIds.has(taskId)) errors.push(`实例任务 id 重复：${taskId}`)
        else taskIds.add(taskId)
        if (typeof task.title !== 'string' || !task.title.trim()) errors.push('实例任务缺少标题')
        if (typeof task.status !== 'string' || !TASK_STATUS_SET.has(task.status)) errors.push('实例任务状态不合法')
        if (task.ticketId !== undefined && (typeof task.ticketId !== 'string' || !task.ticketId.trim())) errors.push('实例任务 ticketId 必须是非空字符串')
        if (task.evidenceRefs !== undefined
          && (!Array.isArray(task.evidenceRefs) || task.evidenceRefs.some(ref => typeof ref !== 'string'))) errors.push('实例任务 evidenceRefs 必须是字符串数组')
        for (const key of ['previousInstanceId', 'handedOffTo']) {
          if (task[key] !== undefined && (typeof task[key] !== 'string' || !task[key].trim())) errors.push(`实例任务 ${key} 必须是非空字符串`)
        }
        if (task.waitingReason !== undefined && typeof task.waitingReason !== 'string') errors.push('实例任务 waitingReason 必须是字符串')
      }
    }
  }
  if (instance.runs !== undefined) {
    if (!Array.isArray(instance.runs)) errors.push('实例 runs 必须是数组')
    else {
      const runIds = new Set()
      for (const run of instance.runs) {
        if (!isObject(run)) { errors.push('实例 Run 必须是对象'); continue }
        const runId = textOf(run.id)
        if (!runId) errors.push('实例 Run 缺少 id')
        else if (runIds.has(runId)) errors.push(`实例 Run id 重复：${runId}`)
        else runIds.add(runId)
        if (run.status !== undefined && typeof run.status !== 'string') errors.push('实例 Run status 必须是字符串')
        for (const key of ['startedAt', 'endedAt']) {
          if (run[key] !== undefined && typeof run[key] !== 'string') errors.push(`实例 Run ${key} 必须是字符串`)
        }
      }
    }
  }
  if (instance.events !== undefined) {
    if (!Array.isArray(instance.events)) errors.push('实例 events 必须是数组')
    else for (const event of instance.events) {
      if (!isObject(event)) { errors.push('实例事件必须是对象'); continue }
      for (const key of ['at', 'kind', 'text']) {
        if (event[key] !== undefined && typeof event[key] !== 'string') errors.push(`实例事件 ${key} 必须是字符串`)
      }
    }
  }
  for (const key of ['handoffFrom', 'replacedBy']) {
    if (instance[key] !== undefined && (typeof instance[key] !== 'string' || !instance[key].trim())) errors.push(`实例 ${key} 必须是非空字符串`)
  }
  for (const key of ['exitedAt', 'exitReason']) {
    if (instance[key] !== undefined && typeof instance[key] !== 'string') errors.push(`实例 ${key} 必须是字符串`)
  }
  if (instance.handoff !== undefined && !isObject(instance.handoff)) errors.push('实例 handoff 必须是对象')
  if (instance.name !== undefined && typeof instance.name !== 'string') errors.push('实例 name 必须是字符串')
  if (errors.length) { problems.push({ kind: 'instance', id, errors }); return undefined }
  const rawJson = canonicalJson(instance)
  return {
    instanceId: id, roleId, roleVersion: instance.roleVersion,
    scopeGoalId: goalId, scopeCollaborationId: collaborationId,
    status: instance.status, effectiveBriefJson: canonicalJson(brief),
    rawJson, contentDigest: digestOf(rawJson),
  }
}

function validateLegacyRolesDocument(doc) {
  const problems = []
  if (!isObject(doc) || doc.schemaVersion !== 1 || !Array.isArray(doc.roles) || !Array.isArray(doc.instances)) {
    return {
      problems: [{ kind: 'document', id: 'roles.json', errors: ['roles.json schema 不受支持：须为 schemaVersion=1 且含 roles/instances 数组'] }],
      items: { roles: [], instances: [] },
    }
  }
  const roleIds = new Set()
  const roleDefs = new Map()
  const roleItems = []
  for (const role of doc.roles) {
    if (isObject(role) && typeof role.id === 'string' && role.id.trim() && !roleDefs.has(role.id)) roleDefs.set(role.id, role)
    const item = validateLegacyRoleRecord(role, roleIds, problems)
    if (item) roleItems.push(item)
  }
  const instanceIds = new Set()
  const instanceItems = []
  for (const instance of doc.instances) {
    const item = validateLegacyInstanceRecord(instance, instanceIds, roleDefs, problems)
    if (item) instanceItems.push(item)
  }
  return { problems, items: { roles: roleItems, instances: instanceItems } }
}

function parseStoredRoleDef(row) {
  let raw
  try { raw = JSON.parse(row.raw_json) }
  catch { throw commandFailure('KERNEL_LEGACY_ROLES_CORRUPT', '旧岗位定义快照不可解析', 503) }
  if (!isObject(raw) || digestOf(canonicalJson(raw)) !== row.content_digest) {
    throw commandFailure('KERNEL_LEGACY_ROLES_CORRUPT', '旧岗位定义快照摘要不一致', 503)
  }
  if (raw.id !== row.role_id || roleDisplayName(raw) !== row.name || raw.source !== row.source
    || raw.status !== row.status || (typeof raw.legacyBotId === 'string' ? raw.legacyBotId : null) !== row.legacy_bot_id
    || raw.currentVersion !== row.current_version) {
    throw commandFailure('KERNEL_LEGACY_ROLES_CORRUPT', '旧岗位定义列与快照不一致', 503)
  }
  return {
    ...raw,
    roleId: row.role_id,
    roleSource: raw.source,
    source: 'legacy-roles',
    contentDigest: row.content_digest,
    sourceDigest: row.source_digest,
    importedAt: row.imported_at,
  }
}

function parseStoredLegacyInstance(row) {
  let raw
  try { raw = JSON.parse(row.raw_json) }
  catch { throw commandFailure('KERNEL_LEGACY_ROLES_CORRUPT', '旧实例快照不可解析', 503) }
  if (!isObject(raw) || digestOf(canonicalJson(raw)) !== row.content_digest) {
    throw commandFailure('KERNEL_LEGACY_ROLES_CORRUPT', '旧实例快照摘要不一致', 503)
  }
  if (raw.id !== row.instance_id || raw.roleId !== row.role_id || raw.roleVersion !== row.role_version
    || raw.status !== row.status
    || scopeFieldOf(raw.scope?.goalId) !== (row.scope_goal_id ?? null)
    || scopeFieldOf(raw.scope?.collaborationId) !== (row.scope_collaboration_id ?? null)
    || !isObject(raw.effectiveBrief) || canonicalJson(raw.effectiveBrief) !== row.effective_brief_json) {
    throw commandFailure('KERNEL_LEGACY_ROLES_CORRUPT', '旧实例列与快照不一致', 503)
  }
  return {
    ...raw,
    instanceId: row.instance_id,
    source: 'legacy-roles',
    contentDigest: row.content_digest,
    sourceDigest: row.source_digest,
    importedAt: row.imported_at,
  }
}

/**
 * Merge the immutable migrated `legacy/state/roles.json` snapshot into kernel-owned legacy role definition and
 * instance tables. Validation happens before the write transaction; the whole batch is rejected on conflict so no
 * partial rows or synthesised versions/instances are written. Replaying the same snapshot is idempotent.
 */
export async function mergeLegacyRoles({ store }) {
  const state = await readLegacyMigratedState({ store, source: 'snapshot' })
  const doc = state.rolesDocument
  let items = { roles: [], instances: [] }
  if (doc !== undefined) {
    const validated = validateLegacyRolesDocument(doc)
    if (validated.problems.length) {
      throw Object.assign(commandFailure('KERNEL_LEGACY_ROLES_INVALID',
        `旧 roles.json 定义不合法，未写入兼容表：${validated.problems.length} 项`, 422), { problems: validated.problems })
    }
    items = validated.items
  }
  const at = new Date().toISOString()
  const sourceDigest = state.migration.snapshotDigest
  return store.transaction(q => {
    const legacyBotIds = new Set(q.all('SELECT role_id FROM kernel_legacy_roles ORDER BY legacy_bot_id').map(row => row.role_id))
    const existingRoleRows = new Map(q.all('SELECT * FROM kernel_legacy_role_defs ORDER BY role_id').map(row => [row.role_id, row]))
    const existingInstanceRows = new Map(q.all('SELECT * FROM kernel_legacy_instances ORDER BY instance_id').map(row => [row.instance_id, row]))
    const conflicts = []
    let existingRoles = 0
    let existingInstances = 0
    const roleInserts = []
    const instanceInserts = []
    for (const item of items.roles) {
      if (legacyBotIds.has(item.roleId)) {
        conflicts.push({ kind: 'role', id: item.roleId, reason: '与 legacy-bot 岗位快照 ID 冲突' })
        continue
      }
      const existing = existingRoleRows.get(item.roleId)
      if (existing) {
        if (parseStoredRoleDef(existing).contentDigest !== item.contentDigest) {
          conflicts.push({ kind: 'role', id: item.roleId, reason: '同 ID 岗位定义内容不同' })
        } else existingRoles += 1
        continue
      }
      roleInserts.push(item)
    }
    for (const item of items.instances) {
      const existing = existingInstanceRows.get(item.instanceId)
      if (existing) {
        if (parseStoredLegacyInstance(existing).contentDigest !== item.contentDigest) {
          conflicts.push({ kind: 'instance', id: item.instanceId, reason: '同 ID 实例内容不同' })
        } else existingInstances += 1
        continue
      }
      instanceInserts.push(item)
    }
    if (conflicts.length) {
      throw Object.assign(commandFailure('KERNEL_LEGACY_ROLES_CONFLICT',
        `旧 roles.json 与既有兼容事实冲突：${conflicts.length} 项`, 409), { conflicts })
    }
    for (const item of roleInserts) {
      q.run(`INSERT INTO kernel_legacy_role_defs (role_id, name, source, status, legacy_bot_id, current_version,
        content_digest, raw_json, source_digest, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      item.roleId, item.name, item.source, item.status, item.legacyBotId, item.currentVersion,
      item.contentDigest, item.rawJson, sourceDigest, at)
    }
    for (const item of instanceInserts) {
      q.run(`INSERT INTO kernel_legacy_instances (instance_id, role_id, role_version, scope_goal_id,
        scope_collaboration_id, status, effective_brief_json, content_digest, raw_json, source_digest, imported_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      item.instanceId, item.roleId, item.roleVersion, item.scopeGoalId, item.scopeCollaborationId,
      item.status, item.effectiveBriefJson, item.contentDigest, item.rawJson, sourceDigest, at)
    }
    const legacyRoleDefs = q.all('SELECT * FROM kernel_legacy_role_defs ORDER BY role_id').map(parseStoredRoleDef)
    const legacyInstances = q.all('SELECT * FROM kernel_legacy_instances ORDER BY instance_id').map(parseStoredLegacyInstance)
    const legacyBotRoles = q.all('SELECT * FROM kernel_legacy_roles ORDER BY legacy_bot_id').map(parseStoredRole)
    const roles = [...legacyBotRoles, ...legacyRoleDefs]
    const createdRoles = roleInserts.length
    const createdInstances = instanceInserts.length
    return {
      ok: true,
      created: createdRoles + createdInstances,
      existing: existingRoles + existingInstances,
      total: items.roles.length + items.instances.length,
      createdRoles, createdInstances, existingRoles, existingInstances,
      sourceDigest, importedAt: at,
      roles, instances: legacyInstances,
      legacyBotRoles, legacyRoles: legacyRoleDefs, legacyInstances,
      counts: {
        roles: roles.length,
        instances: legacyInstances.length,
        legacyBotRoles: legacyBotRoles.length,
        legacyRoles: legacyRoleDefs.length,
        legacyInstances: legacyInstances.length,
      },
    }
  })
}

/** Kernel-owned legacy role snapshots (legacy-bot + legacy-roles) and legacy instances. Read-only, digest-verified. */
export function legacyRolesView({ store }) {
  const rows = store.transaction(q => ({
    legacyBot: q.all('SELECT * FROM kernel_legacy_roles ORDER BY legacy_bot_id'),
    roleDefs: q.all('SELECT * FROM kernel_legacy_role_defs ORDER BY role_id'),
    instances: q.all('SELECT * FROM kernel_legacy_instances ORDER BY instance_id'),
  }))
  const legacyBotRoles = rows.legacyBot.map(parseStoredRole)
  const legacyRoles = rows.roleDefs.map(parseStoredRoleDef)
  const legacyInstances = rows.instances.map(parseStoredLegacyInstance)
  const roles = [...legacyBotRoles, ...legacyRoles]
  return {
    roles, instances: legacyInstances,
    legacyBotRoles, legacyRoles, legacyInstances,
    counts: {
      roles: roles.length,
      instances: legacyInstances.length,
      legacyBotRoles: legacyBotRoles.length,
      legacyRoles: legacyRoles.length,
      legacyInstances: legacyInstances.length,
    },
  }
}

/** Validate and normalize the ticket input shared by the deterministic ticket id and the action ledger. */
export function normalizeLegacyTicketInput(input) {
  const fail = message => { throw commandFailure('KERNEL_LEGACY_ACTION_INVALID', message, 400) }
  if (!isObject(input)) fail('旧工单输入必须是 JSON 对象')
  const allowed = new Set(['title', 'body', 'repoId', 'goalId', 'channelId', 'deliverable'])
  for (const key of Object.keys(input)) if (!allowed.has(key)) fail(`旧工单输入含未知字段：${key}`)
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (!title) fail('旧工单标题不能为空')
  if (title.length > 160) fail('旧工单标题过长（最多 160 个字符）')
  const body = input.body === undefined ? '' : input.body
  if (typeof body !== 'string') fail('旧工单正文必须是字符串')
  if (body.length > 8000) fail('旧工单正文过长（最多 8000 个字符）')
  const optional = (key, max) => {
    const raw = input[key]
    if (raw === undefined || raw === null) return ''
    if (typeof raw !== 'string') fail(`${key} 必须是字符串`)
    const value = raw.trim()
    if (value.length > max) fail(`${key} 过长（最多 ${max} 个字符）`)
    return value
  }
  const deliverable = input.deliverable === undefined ? 'change' : input.deliverable
  if (deliverable !== 'change' && deliverable !== 'report') fail('deliverable 只能是 change 或 report')
  return {
    title, body, repoId: optional('repoId', 64), goalId: optional('goalId', 64),
    channelId: optional('channelId', 64), deliverable,
  }
}

/** Deterministic identity for one legacy ticket action: same action id and input always resolve to one ticket id. */
export function legacyTicketIdentity(actionId, input) {
  const id = typeof actionId === 'string' ? actionId.trim() : ''
  if (!LEGACY_TICKET_ACTION_PATTERN.test(id)) {
    throw commandFailure('KERNEL_LEGACY_ACTION_INVALID', '动作 ID 须为 2–80 位字母、数字或 ._:-', 400)
  }
  const normalized = normalizeLegacyTicketInput(input)
  const request = { actionId: id, kind: LEGACY_TICKET_ACTION, input: normalized }
  const requestJson = canonicalJson(request)
  return {
    actionId: id,
    requestJson,
    requestDigest: digestOf(requestJson),
    ticketId: `tkt_${sha256(canonicalJson({ schema: LEGACY_COMPAT_SCHEMA, ...request })).slice(0, 16)}`,
    input: normalized,
  }
}

export function legacyTicketIdOf(actionId, input) {
  return legacyTicketIdentity(actionId, input).ticketId
}

function parseJsonColumn(text) {
  if (typeof text !== 'string' || !text) return null
  try { return JSON.parse(text) } catch { return null }
}

function actionView(row) {
  return {
    actionId: row.action_id,
    kind: row.action_kind,
    ticketId: row.ticket_id,
    requestDigest: row.request_digest,
    state: row.state,
    request: parseJsonColumn(row.request_json),
    result: parseJsonColumn(row.result_json),
    ownerEpoch: row.owner_epoch,
    createdAt: row.created_at,
    settledAt: row.settled_at ?? null,
  }
}

/** Kernel legacy action rows, oldest first. */
export function legacyActionsView({ store }) {
  const rows = store.transaction(q => q.all('SELECT * FROM kernel_legacy_actions ORDER BY created_at, action_id'))
  return { actions: rows.map(actionView), counts: { planned: rows.filter(r => r.state === 'planned').length,
    completed: rows.filter(r => r.state === 'completed').length, unknown: rows.filter(r => r.state === 'unknown').length } }
}

function snapshotTicketFor(legacyState, actionId, ticketId) {
  const tickets = Object.values(ticketMap(legacyState.liveState)).filter(isObject)
  const byId = tickets.find(ticket => String(ticket.id ?? '') === ticketId)
  if (byId) return byId
  return tickets.find(ticket => isObject(ticket.workflow) && ticket.workflow.key === actionId)
}

function sanitizeOutcome(result) {
  const out = {}
  if (isObject(result)) {
    if (typeof result.runId === 'string' && result.runId.trim()) out.runId = result.runId.trim().slice(0, 80)
    if (isObject(result.ticket)) out.ticket = projectTicket(result.ticket)
    if (typeof result.error === 'string' && result.error.trim()) out.error = result.error.trim().slice(0, 200)
  }
  return out
}

/**
 * Plan or reconcile one deterministic legacy ticket action, then (when an executor is supplied) execute it once.
 * The planned row commits before any external effect; replay with the same action id and input returns the existing
 * row without dispatching again. A ticket already present in the migrated snapshot is adopted instead of created.
 * @param {{ store?: any, actionId?: string, input?: any, execute?: Function }} [options]
 */
export async function dispatchLegacyTicket(options = {}) {
  const { store, actionId, input, execute } = options
  const identity = legacyTicketIdentity(actionId, input)
  const legacyState = await readLegacyMigratedState({ store })
  const now = new Date().toISOString()
  const ownerEpoch = store.metadata().ownerEpoch
  const planned = store.transaction(q => {
    const existing = q.get('SELECT * FROM kernel_legacy_actions WHERE action_id = ?', identity.actionId)
    if (existing) {
      // An adopted snapshot ticket keeps its own id, so identity is the request digest; the deterministic id is
      // checked on creation below and the row's stored ticket id is returned as-is.
      if (existing.request_digest !== identity.requestDigest) {
        throw commandFailure('KERNEL_LEGACY_ACTION_CONFLICT', '同一动作 ID 不能对应不同的旧工单输入', 409)
      }
      return { existing: true, action: actionView(existing) }
    }
    const adopter = snapshotTicketFor(legacyState, identity.actionId, identity.ticketId)
    if (adopter) {
      const ticket = projectTicket(adopter)
      const result = { reconciled: true, snapshot: true, ticketId: ticket.id, ticket }
      q.run(`INSERT INTO kernel_legacy_actions (action_id, action_kind, ticket_id, request_digest, request_json, state,
        result_json, owner_epoch, created_at, settled_at) VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?)`,
      identity.actionId, LEGACY_TICKET_ACTION, ticket.id, identity.requestDigest, identity.requestJson,
      JSON.stringify(result), ownerEpoch, now, now)
      return { existing: false, adopted: true, ticket, action: actionView(q.get(
        'SELECT * FROM kernel_legacy_actions WHERE action_id = ?', identity.actionId)) }
    }
    const claimant = q.get('SELECT action_id FROM kernel_legacy_actions WHERE ticket_id = ?', identity.ticketId)
    if (claimant) {
      throw commandFailure('KERNEL_LEGACY_ACTION_CONFLICT', '确定性工单 ID 已被另一动作占用', 409)
    }
    q.run(`INSERT INTO kernel_legacy_actions (action_id, action_kind, ticket_id, request_digest, request_json, state,
      owner_epoch, created_at) VALUES (?, ?, ?, ?, ?, 'planned', ?, ?)`,
    identity.actionId, LEGACY_TICKET_ACTION, identity.ticketId, identity.requestDigest, identity.requestJson, ownerEpoch, now)
    return { existing: false, adopted: false, action: actionView(q.get(
      'SELECT * FROM kernel_legacy_actions WHERE action_id = ?', identity.actionId)) }
  })
  if (planned.existing || planned.adopted || typeof execute !== 'function') {
    return {
      ok: true, ticketId: planned.action.ticketId, existing: planned.existing === true,
      adopted: planned.adopted === true, dispatched: false, action: planned.action,
      ...(planned.ticket ? { ticket: planned.ticket } : {}),
    }
  }
  let outcome
  try {
    const raw = await execute({ actionId: identity.actionId, ticketId: identity.ticketId, input: identity.input,
      requestJson: identity.requestJson })
    const confirmed = isObject(raw) && (raw.confirmed === true || raw.state === 'completed')
    outcome = { confirmed, ...sanitizeOutcome(raw) }
    if (confirmed && isObject(raw?.ticket)) outcome.ticket = { ...projectTicket(raw.ticket), id: identity.ticketId }
  } catch (error) {
    outcome = { confirmed: false, error: String(error?.code ?? error?.message ?? error).slice(0, 200) }
  }
  const state = outcome.confirmed ? 'completed' : 'unknown'
  const settledAt = new Date().toISOString()
  const resultJson = JSON.stringify({ ...outcome, ticketId: identity.ticketId })
  const final = store.transaction(q => {
    const updated = q.run(`UPDATE kernel_legacy_actions SET state = ?, result_json = ?, settled_at = ?
      WHERE action_id = ? AND ticket_id = ? AND state = 'planned'`,
    state, resultJson, settledAt, identity.actionId, identity.ticketId)
    if (Number(updated.changes) !== 1) {
      throw commandFailure('KERNEL_LEGACY_ACTION_CORRUPT', '旧工单动作预留行不存在或已结算', 503)
    }
    return actionView(q.get('SELECT * FROM kernel_legacy_actions WHERE action_id = ?', identity.actionId))
  })
  return {
    ok: state === 'completed', ticketId: identity.ticketId, existing: false, adopted: false, dispatched: true,
    action: final, ...(outcome.ticket ? { ticket: outcome.ticket } : {}),
  }
}

/**
 * Recovery check after a controller change: match planned/unknown actions against the migrated snapshot by
 * deterministic ticket id or workflow action key. Unresolved actions stay unknown and are never re-dispatched.
 * @param {{ store?: any }} [options]
 */
export async function reconcileLegacyActions(options = {}) {
  const { store } = options
  const legacyState = await readLegacyMigratedState({ store })
  const now = new Date().toISOString()
  const ownerEpoch = store.metadata().ownerEpoch
  return store.transaction(q => {
    const rows = q.all('SELECT * FROM kernel_legacy_actions ORDER BY created_at, action_id')
    const reconciled = []
    const unresolved = []
    for (const row of rows) {
      if (row.state !== 'planned' && row.state !== 'unknown') continue
      const matched = snapshotTicketFor(legacyState, row.action_id, row.ticket_id)
      if (matched) {
        const ticket = projectTicket(matched)
        const previous = parseJsonColumn(row.result_json) ?? {}
        const result = { ...previous, reconciled: true, snapshot: true, ticketId: ticket.id, ticket }
        q.run(`UPDATE kernel_legacy_actions SET state = 'completed', result_json = ?, settled_at = ?
          WHERE action_id = ? AND state = ?`, JSON.stringify(result), now, row.action_id, row.state)
        reconciled.push({ actionId: row.action_id, ticketId: ticket.id, state: 'completed', ticket })
        continue
      }
      const state = row.state === 'planned' && row.owner_epoch !== ownerEpoch ? 'unknown' : row.state
      if (state !== row.state) {
        q.run(`UPDATE kernel_legacy_actions SET state = 'unknown', settled_at = ? WHERE action_id = ?`,
          now, row.action_id)
      }
      unresolved.push({ actionId: row.action_id, ticketId: row.ticket_id, state })
    }
    return { ok: unresolved.length === 0, checked: rows.length, reconciled, unresolved }
  })
}
