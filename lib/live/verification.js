import { incomplete } from './business-uat.js'
import { inheritedResult } from './acceptance-recovery.js'
/**
 * Per-AC verification (design N03, M1): validate one verification record against the goal contract, import a batch
 * atomically, and evaluate ACs from records only.
 *
 * Two rules drive the whole module. A verdict is only ever produced by a record bound to the current contract
 * revision, the current spec digest and the current target — a Ticket's acceptance is not an input (AC-001). And a
 * pass without target/observed/evidence refs is refused at import and reported as `missing-evidence` at evaluation,
 * so an incomplete proof can never satisfy an AC (AC-003/AC-010).
 */
import { createHash } from 'node:crypto'
import { recordId } from './state.js'
import { WorkflowStoreError, canonicalJson } from './workflow-store.js'
import { scenarioKindOf } from './specs.js'
import { deploymentBindingOf } from './deployment.js'
import { METHOD_PROFILE } from '../method/sa-method.v1.js'

export const VERIFICATION_RESULTS = ['passed', 'failed', 'not-run', 'blocked']
export const VERIFIER_KINDS = ['program', 'judge', 'human']
export const AC_STATES = ['passed', 'failed', 'blocked', 'not-run', 'conflict', 'unverified']
export const VALIDITY = ['current', 'stale', 'unbound', 'missing-evidence']

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = value => (typeof value === 'string' ? value.trim() : '')
const AC_KINDS = ['E', 'H', 'INV']
const kindOf = value => {
  const kind = text(value).toUpperCase()
  return AC_KINDS.includes(kind) ? kind : ''
}

const CANDIDATE_BINDING_FIELDS = ['id', 'commit', 'tree', 'digest', 'baseSha']

/** The frozen candidate identity carried by production verification records. */
export function candidateBindingOf(value) {
  if (!isObject(value)) return null
  const binding = {}
  for (const field of CANDIDATE_BINDING_FIELDS) {
    const fieldValue = text(value[field])
    if (!fieldValue) return null
    binding[field] = fieldValue
  }
  return binding
}

export function sameCandidateBinding(left, right) {
  const a = candidateBindingOf(left)
  const b = candidateBindingOf(right)
  return Boolean(a && b && canonicalJson(a) === canonicalJson(b))
}

/** Authoritative source of a verification record, derived only from the ticket ledger. */
export function ticketSourceOf(options) {
  const { ticketId, goalId } = options || {}
  const id = text(ticketId)
  const goal = text(goalId)
  if (!id || !goal) return null
  return { kind: 'ticket', id, ticketId: id, goalId: goal }
}

function sourceOf(value) {
  if (!isObject(value)) return null
  const source = ticketSourceOf(value)
  if (!source || text(value.kind) !== 'ticket' || text(value.id) !== text(value.ticketId)) return null
  return source
}

/** `bound` records carry candidate+ticketId+source; legacy records omit all three; anything partial is invalid. */
export function verificationBindingState(record) {
  if (!isObject(record)) return 'invalid'
  const present = ['candidate', 'ticketId', 'source'].some(key => record[key] !== undefined && record[key] !== null)
  if (!present) return 'legacy-unbound'
  const candidate = candidateBindingOf(record.candidate)
  const ticketId = text(record.ticketId)
  const source = sourceOf(record.source)
  if (!candidate || !ticketId || !source || source.id !== ticketId || text(record.target) !== candidate.commit) return 'invalid'
  return 'bound'
}

/**
 * Derive the authoritative candidate/ticket binding for a production verification writer. Candidate identity comes
 * from the frozen object; the ticket id and goal come only from the ticket ledger, never from caller-provided source.
 */
export function resolveVerificationBinding(options) {
  const { candidate, tickets, ticketId, goalId, nodeId, expectedTarget } = options || {}
  const binding = candidateBindingOf(candidate)
  if (!binding) return { ok: false, reason: '冻结候选身份不完整（id/commit/tree/digest/baseSha）' }
  const expected = text(expectedTarget)
  if (!expected || binding.commit !== expected) {
    return { ok: false, reason: `冻结候选提交 ${binding.commit} 与契约目标 ${expected || '（空）'} 不一致` }
  }
  const id = text(ticketId)
  const goal = text(goalId)
  if (!id || !goal) return { ok: false, reason: '缺少权威工单或目标身份' }
  const ticket = isObject(tickets) ? tickets[id] : undefined
  if (!isObject(ticket)) return { ok: false, reason: `权威工单台账缺少工单 ${id}` }
  if (text(ticket.id) !== id) return { ok: false, reason: `工单台账身份不一致：${id}` }
  const ticketGoal = text(ticket.goalId)
  const workflowGoal = text(ticket.workflow?.goalId)
  if (ticketGoal !== goal || (workflowGoal && workflowGoal !== goal)) {
    return { ok: false, reason: `工单 ${id} 不属于目标 ${goal}` }
  }
  const ticketNode = text(ticket.workflow?.nodeId)
  const wantedNode = text(nodeId)
  if (!ticketNode || !wantedNode || ticketNode !== wantedNode) {
    return { ok: false, reason: `工单 ${id} 的实施节点 ${ticketNode || '（空）'} 与当前节点 ${wantedNode || '（空）'} 不一致` }
  }
  return { ok: true, candidate: binding, ticketId: id, source: ticketSourceOf({ ticketId: id, goalId: goal }), ticket }
}
const effectiveKindOf = (entry, acId) => kindOf(entry?.kind) || scenarioKindOf(acId) || ''
const isTestOrAssertionRef = ref => {
  const value = text(ref)
  if (!value) return false
  return /^(?:test|case):[^\s]+$/.test(value)
    || /^(?:[A-Za-z0-9_.@-]+\/)*[A-Za-z0-9_.@-]+\.(?:test|spec)\.[A-Za-z0-9]+(?::\d+|#[^\s]+)?$/.test(value)
}
const isGateArtifactRef = ref => /^(?:artifacts\/)?(?:gate|full)-[A-Za-z0-9._-]+-[0-9a-f]{8}-[0-9a-f]{64}\.log$/.test(text(ref))
const isLocatableTraceRef = ref => {
  const value = text(ref)
  if (!value || value.length > 500) return false
  if (value === 'builtin:trace') return true
  if (/^method:trace(?:#[A-Za-z0-9_.:-]+|@[A-Za-z0-9_.:-]+)?$/.test(value)) return true
  if (/^(?:[A-Za-z0-9_.@-]+\/)*[A-Za-z0-9_.@-]+\.[A-Za-z0-9]+:\d+$/.test(value)) return true
  if (/^(?:gate|full-verify):[^\s]+$/.test(value)) return true
  return isTestOrAssertionRef(value)
}
const hasEvidenceIdentity = input => /^[0-9a-f]{64}$/.test(text(input?.evidenceSha256))
  && Number.isFinite(Number(input?.evidenceBytes)) && Number(input.evidenceBytes) > 0
const IMPORT_016_CHECKS = [
  'business:menu', 'business:upload', 'business:precheck', 'business:revise', 'business:cancel',
  'audit:cross-user-readonly', 'admin:config-version', 'unauthorized:direct-api',
  'business:cux-state', 'business:no-ebs-push',
]
const traceCovers = (trace, acId) => {
  const wanted = acId.toUpperCase()
  const coversRow = row => {
    if (!isObject(row)) return false
    const rowId = text(row.id ?? row.acId ?? row.scenarioId).toUpperCase()
    return rowId === wanted && (row.covered === true || row.passed === true || row.hit === true || row.state === 'covered')
  }
  if (!trace) return false
  if (Array.isArray(trace)) return trace.some(coversRow)
  if (!isObject(trace)) return false
  for (const key of ['coverage', 'results', 'hits', 'scenarios']) {
    if (Array.isArray(trace[key]) && trace[key].some(coversRow)) return true
  }
  if (Array.isArray(trace.covered) && trace.covered.some(id => text(id).toUpperCase() === wanted)) return true
  return trace[wanted] === true || trace[acId] === true
}

/** Deployment identity fields frozen into a verification record so a UAT pass stays bound to one occurrence. */
export function deploymentBindingFields(binding) {
  if (!isObject(binding)) return {}
  return {
    deploymentKey: text(binding.key),
    deploymentCommit: text(binding.commit),
    deploymentEnvironment: text(binding.environment),
    ...(text(binding.deploymentId) ? { deploymentId: text(binding.deploymentId) } : {}),
    ...(text(binding.pipelineId) ? { deploymentPipelineId: text(binding.pipelineId) } : {}),
    ...(text(binding.jobId) ? { deploymentJobId: text(binding.jobId) } : {}),
    ...(text(binding.completedAt) ? { deploymentCompletedAt: text(binding.completedAt) } : {}),
  }
}

/** Only a server-owned, ready service occurrence can back a local UAT pass. */
export function localRunBindingOf(value) {
  if (!isObject(value) || value.trusted !== true || value.ready !== true) return null
  const fields = ['candidateCommit', 'candidateTree', 'instanceId', 'environment', 'acDigest']
  if (fields.some(field => !text(value[field]))) return null
  if (!Number.isSafeInteger(Number(value.pid)) || Number(value.pid) < 1) return null
  if (!Number.isSafeInteger(Number(value.port)) || Number(value.port) < 1 || Number(value.port) > 65535) return null
  return Object.fromEntries([...fields, 'pid', 'port'].map(field => [field, field === 'pid' || field === 'port' ? Number(value[field]) : text(value[field])]))
}

export const localRunKey = value => {
  const binding = localRunBindingOf(value)
  return binding ? createHash('sha256').update(canonicalJson(binding)).digest('hex') : ''
}

/** One AC's text digest: an edit to any cell makes earlier records stale instead of silently still valid. */
export function acDigest(ac = {}) {
  const line = [ac.id, ac.title, ac.scenario, ac.action, ac.expected].map(value => text(value)).join('|')
  return createHash('sha256').update(line).digest('hex')
}

/**
 * The frozen contract one goal is verified against. `acs` come from `parseAcTable`, so `evidence` is one of
 * 单测/契约/UAT/人工; 人工 ACs can only be settled by a human record.
 * Method fields are frozen with the contract so a change to the effective method (or spec risk) marks earlier
 * verification results stale instead of silently keeping them valid. `kind` is derived from the AC id suffix and never
 * enters `acDigest`, so legacy AC ids keep their exact digest.
 * @param {{revision?: number, specDigest?: string, methodProfile?: string, methodDigest?: string, risk?: string, acs?: object[], goalLocal?: boolean}} [input]
 */
export function buildContract({ revision, specDigest, methodProfile, methodDigest, risk, acs = [], goalLocal = false } = {}) {
  const entries = (Array.isArray(acs) ? acs : []).filter(isObject).map(ac => {
    const id = text(ac.id).toUpperCase()
    // 标题只用于展示；判定只依赖 digest 与 evidence，所以留标题不会让旧记录意外过期。
    // Method §7.6：契约显式声明的合法 kind 优先，旧契约按 AC id 后缀派生。
    const kind = kindOf(ac.kind) || scenarioKindOf(id)
    return {
      id, title: text(ac.title), digest: acDigest({ ...ac, id }), evidence: text(ac.evidence) || '人工',
      ...(kind ? { kind } : {}),
      ...(goalLocal ? {
        ...(text(ac.scenario) ? { scenario: text(ac.scenario) } : {}),
        ...(text(ac.action) ? { action: text(ac.action) } : {}),
        ...(text(ac.expected) ? { expected: text(ac.expected) } : {}),
      } : {}),
    }
  })
  const profile = text(methodProfile)
  const riskLevel = ['L', 'M', 'H'].includes(text(risk).toUpperCase()) ? text(risk).toUpperCase() : 'L'
  return {
    revision: Number.isFinite(revision) && Number(revision) > 0 ? Math.floor(revision) : 1,
    specDigest: text(specDigest),
    methodProfile: profile || METHOD_PROFILE,
    methodDigest: text(methodDigest),
    risk: riskLevel,
    ...(goalLocal ? { goalLocal: true } : {}),
    acs: entries,
  }
}

const targetOf = value => (typeof value === 'string' ? value.trim() : canonicalJson(value ?? null))

/**
 * Validate one record against a contract. Field errors are returned, never thrown, so a batch can reject every bad
 * entry in one answer and none of them is imported (AC-003).
 * @returns {{ ok: boolean, errors: {field: string, message: string}[] }}
 */
export function validateVerification(input, contract, options = {}) {
  /** @type {{field: string, message: string}[]} */
  const errors = []
  const reject = (field, message) => errors.push({ field, message })
  if (!isObject(input)) {
    reject('record', '验证记录必须是对象')
    return { ok: false, errors }
  }
  const acs = Array.isArray(contract?.acs) ? contract.acs : []
  const acId = text(input.acId).toUpperCase()
  const entry = acs.find(ac => ac?.id === acId)
  if (!entry) {
    // A record for an AC outside this goal's range is not a pass for anything (AC-002): refuse it and name the AC.
    reject('acId', `AC 不在本目标契约范围内：${acId || '（空）'}`)
    return { ok: false, errors }
  }
  if (text(input.acDigest) !== entry.digest) reject('acDigest', 'AC 摘要与当前契约不一致（规格可能已变更）')
  if (Number(input.contractRevision) !== Number(contract?.revision ?? 1)) reject('contractRevision', '契约版本与当前目标不一致')
  if (text(contract?.specDigest) && text(input.specDigest) !== text(contract.specDigest)) {
    reject('specDigest', '规格摘要与当前契约不一致')
  }
  if (!targetOf(input.target)) reject('target', '通过记录必须写明目标版本（候选/提交/部署标识）')
  // F1/AC-003：记录自带的目标版本必须就是契约确认的那个；旧记录不能被重新导入成新候选的通过。
  else if (text(contract?.target) && targetOf(input.target) !== text(contract.target)) {
    reject('target', `目标版本与当前契约不一致（记录 ${targetOf(input.target)} ≠ 契约 ${text(contract.target)}）`)
  }
  const bindingState = verificationBindingState(input)
  if (bindingState !== 'legacy-unbound' || options?.requireBinding === true) {
    const candidate = candidateBindingOf(input.candidate)
    if (!candidate) reject('candidate', '验证记录必须绑定冻结候选身份（id/commit/tree/digest/baseSha）')
    const ticketId = text(input.ticketId)
    if (!ticketId) reject('ticketId', '验证记录必须绑定权威工单 id')
    const source = sourceOf(input.source)
    if (!source) reject('source', '验证记录必须绑定权威工单来源（kind=ticket、id=ticketId、goalId）')
    else if (ticketId && (source.id !== ticketId || source.ticketId !== ticketId)) {
      reject('source', '验证记录来源与工单 id 不一致')
    }
    if (candidate && targetOf(input.target) !== candidate.commit) {
      reject('target', '验证记录目标必须等于冻结候选提交')
    }
  }
  if (!text(input.environment)) reject('environment', '必须写明验证环境')
  // AC-SDLC-007/010：记录必须绑定契约声明的那个环境；别的环境里的通过不能充当这个环境的证据。
  else if (text(contract?.environment) && text(input.environment) !== text(contract.environment)) {
    reject('environment', `验证环境 ${text(input.environment)} 与契约环境 ${text(contract.environment)} 不一致`)
  }
  // 场景类型只由契约与服务端后缀推导决定，不接受记录自报。
  const effectiveKind = effectiveKindOf(entry, acId)
  const claimedKind = kindOf(input.kind)
  if (text(input.kind) && !claimedKind) reject('kind', '场景类型只能是 E / H / INV')
  else if (claimedKind && !effectiveKind) reject('kind', `契约未声明 ${acId} 的场景类型，不接受记录自报 kind`)
  else if (claimedKind && claimedKind !== effectiveKind) reject('kind', `场景类型 ${claimedKind} 与契约 ${effectiveKind} 不一致`)
  const verifier = isObject(input.verifier) ? input.verifier : {}
  if (!VERIFIER_KINDS.includes(verifier.kind) || !text(verifier.id)) {
    reject('verifier', `验证者必须写明类型（${VERIFIER_KINDS.join('/')}）与身份`)
  } else if (entry.evidence === '人工' && verifier.kind !== 'human') {
    reject('verifier', '人工 AC 只接受人工验证记录')
  }
  if (!text(input.method)) reject('method', '必须写明验证方法')
  if (!text(input.observed)) reject('observed', '必须写明观察结果')
  const result = text(input.result)
  if (!VERIFICATION_RESULTS.includes(result)) reject('result', `结果只能是 ${VERIFICATION_RESULTS.join(' / ')}`)
  const evidenceRefs = Array.isArray(input.evidenceRefs) ? input.evidenceRefs.filter(ref => text(ref)) : []
  if (result === 'passed' && !evidenceRefs.length) reject('evidenceRefs', '通过记录必须带证据引用')
  if (contract.businessChecksRequired && result==='passed' && acId!=='AC-IMPORT-016') {
    const missing=incomplete(entry,input)
    if (missing.length) reject('checks','缺少实际检查证据：'+missing.join(', '))
    if (entry.evidence!=='UAT' && !/^test:[^\s#]+#[^\s#]+$/.test(text(input.traceRef)))
      reject('traceRef','业务验收单测缺少测试定位')
  }
  const hasTraceRef = input.traceRef !== undefined && input.traceRef !== null
  const traceRef = text(input.traceRef)
  if (hasTraceRef && !isLocatableTraceRef(traceRef)) reject('traceRef', 'traceRef 必须是非空可定位引用（≤500 字符）')
  if (result === 'passed' && evidenceRefs.length && ['单测', '契约'].includes(text(entry.evidence))) {
    const locatable = evidenceRefs.some(ref => isTestOrAssertionRef(ref) || isGateArtifactRef(ref) || isLocatableTraceRef(ref))
      || hasEvidenceIdentity(input)
      || (hasTraceRef && isLocatableTraceRef(traceRef))
      || traceCovers(options?.trace, acId)
    if (!locatable) {
      reject('evidenceRefs', '单测/契约通过记录必须包含可定位测试/断言引用、闸门 acResults 工件或 trace 命中，不能只有说明文字')
    }
  }
  if (result === 'passed' && text(entry.evidence) === 'UAT') {
    const localRun = localRunBindingOf(options?.localRun)
    const localMatch = localRun && localRun.candidateCommit === text(input.target)
      && localRun.candidateTree === text(input.candidate?.tree)
      && localRun.environment === text(input.environment)
      && localRun.acDigest === entry.digest
      && text(input.localRunKey) === localRunKey(options?.localRun)
    if (localMatch && input.deployment) reject('deployment', '本地运行与部署绑定不能混用')
    if (input.localRunKey && !localMatch) reject('localRunKey', '本地运行绑定无效或已失效')
    if (localMatch && (!text(input.operations) || !text(input.observed) || !evidenceRefs.length)) {
      reject('operations', '本地 UAT 必须逐 AC 记录脱敏操作、观察与证据')
    }
    if (localMatch && acId === 'AC-IMPORT-016') {
      const checks = Array.isArray(input.checks) ? input.checks : []
      if (IMPORT_016_CHECKS.some(key => !checks.some(row => `${text(row?.role)}:${text(row?.action)}` === key
        && row?.result === 'passed' && text(row?.observed)
        && Array.isArray(row?.evidenceRefs) && row.evidenceRefs.some(ref => text(ref))))) {
        reject('checks', 'AC-IMPORT-016 缺少角色、操作、CUX 回查或禁止 EBS 推送的逐项实际证据')
      }
    }
    const hasInputDeployment = input.deployment !== undefined && input.deployment !== null
    const inputBinding = hasInputDeployment ? deploymentBindingOf(input.deployment) : null
    const optionBinding = deploymentBindingOf(options?.deployment)
    const binding = inputBinding ?? (hasInputDeployment ? null : optionBinding)
    if (inputBinding && optionBinding && inputBinding.key !== optionBinding.key) {
      reject('deploymentKey', '验证记录自带的部署身份与提供的部署证据不一致')
    }
    if (!binding && !localMatch) {
      reject('deployment', 'UAT 通过记录必须绑定真实部署/环境身份（commit、environment 与部署批次）')
    } else if (binding) {
      const expectedEnvironment = text(contract?.environment) || text(input.environment)
      const expectedTarget = text(contract?.target) || text(input.target)
      if (expectedEnvironment && binding.environment !== expectedEnvironment) {
        reject('environment', `部署环境 ${binding.environment} 与契约环境 ${expectedEnvironment} 不一致`)
      }
      if (expectedTarget && binding.commit !== expectedTarget) {
        reject('deployment', `部署提交 ${binding.commit} 与契约目标 ${expectedTarget} 不一致`)
      }
      if (text(input.deploymentKey) && text(input.deploymentKey) !== binding.key) {
        reject('deploymentKey', '验证记录的部署批次与环境/提交身份不一致')
      }
    }
  }
  return { ok: errors.length === 0, errors }
}

/** Server-owned fields (id, time, attempt) are added at import; the contract fields are copied as given. */
function normalizeVerification(input, { attempt, now, contract, deployment, localRun }) {
  const acId = text(input.acId).toUpperCase()
  const acs = Array.isArray(contract?.acs) ? contract.acs : []
  const entry = acs.find(ac => ac?.id === acId)
  const kind = effectiveKindOf(entry, acId)
  const traceRef = text(input.traceRef)
  const rawDeployment = input.deployment !== undefined ? input.deployment : deployment
  const binding = entry?.evidence === 'UAT' ? deploymentBindingOf(rawDeployment) : null
  const candidate = candidateBindingOf(input.candidate)
  const source = sourceOf(input.source)
  return {
    acId,
    // 记录顶层 kind 是台账类型（verification），场景类型单独存 acKind 以免覆盖。
    ...(kind ? { acKind: kind } : {}),
    ...(traceRef ? { traceRef } : {}),
    ...(binding ? deploymentBindingFields(binding) : {}),
    ...(entry?.evidence !== 'UAT' && Array.isArray(input.checks) && input.checks.length ?
      { operations:text(input.operations).slice(0,4000), checks:input.checks.slice(0,30).map(c=>({
        action:text(c?.action),result:text(c?.result),observed:text(c?.observed).slice(0,1000),
        evidenceRefs:(Array.isArray(c?.evidenceRefs)?c.evidenceRefs:[]).map(ref=>text(ref)).filter(Boolean).slice(0,10)})) } : {}),
    ...(entry?.evidence === 'UAT' && localRunBindingOf(localRun) && text(input.localRunKey)
      ? { localRunKey: text(input.localRunKey), localRun: localRunBindingOf(localRun), operations: text(input.operations).slice(0, 4000),
        ...(Array.isArray(input.checks) ? { checks: input.checks.slice(0, 30).map(row => ({ role: text(row?.role), action: text(row?.action),
          result: text(row?.result), observed: text(row?.observed).slice(0, 1000),
          evidenceRefs: (Array.isArray(row?.evidenceRefs) ? row.evidenceRefs : []).map(ref => text(ref)).filter(Boolean).slice(0, 10) })) } : {}) } : {}),
    acDigest: text(input.acDigest),
    contractRevision: Number(input.contractRevision),
    specDigest: text(input.specDigest),
    target: targetOf(input.target),
    environment: text(input.environment),
    verifier: { kind: text(input.verifier?.kind), id: text(input.verifier?.id) },
    method: text(input.method),
    observed: text(input.observed).slice(0, 4000),
    evidenceRefs: (Array.isArray(input.evidenceRefs) ? input.evidenceRefs : []).map(ref => text(ref)).filter(Boolean),
    // AC-SDLC-010：记录可以钉住工件摘要与字节数；求值时据此判断证据有没有被替换/截断。
    ...(text(input.evidenceSha256) ? { evidenceSha256: text(input.evidenceSha256).toLowerCase() } : {}),
    ...(Number.isFinite(Number(input.evidenceBytes)) && Number(input.evidenceBytes) > 0 ? { evidenceBytes: Number(input.evidenceBytes) } : {}),
    result: text(input.result),
    at: now(),
    attempt,
    ...(candidate ? { candidate } : {}),
    ...(text(input.ticketId) ? { ticketId: text(input.ticketId) } : {}),
    ...(source ? { source } : {}),
    ...(text(input.actor) ? { actor: text(input.actor) } : {}),
  }
}

/**
 * Import a batch of verification records into a workflow ledger. Every entry is validated before anything is written,
 * so one bad entry rejects the whole import and the ledger keeps its previous records (AC-003).
 * @param {import('./workflow-store.js').WorkflowStore} store
 * @param {{ inputs?: object[], contract?: object, attempt?: string, requestId?: string, now?: () => string, deployment?: object, trace?: object, localRun?: object }} [options]
 */
export async function importVerifications(store, { inputs = [], contract, attempt, requestId, now = () => new Date().toISOString(), deployment, trace, localRun } = {}) {
  const list = Array.isArray(inputs) ? inputs : []
  if (!list.length) return { ok: false, errors: [{ field: 'inputs', message: '没有可导入的验证记录' }], created: 0 }
  const errors = []
  const prepared = []
  // 幂等（M12）：带 requestId 的重放必须落到完全相同的记录内容，所以 attempt 由 requestId 派生而不是随机。
  const attemptId = text(attempt) || (text(requestId) ? `req-${text(requestId).slice(0, 48)}` : recordId('try'))
  list.forEach((input, index) => {
    const run = typeof localRun === 'function' ? localRun(input) : localRun
    const report = validateVerification(input, contract, { deployment, trace, localRun: run })
    for (const error of report.errors) errors.push({ index, ...error })
    if (report.ok) prepared.push(normalizeVerification(input, { attempt: attemptId, now, contract, deployment, localRun: run }))
  })
  if (errors.length) return { ok: false, errors, created: 0 }
  const records = []
  let created = 0
  // 持久化记录多带 id/kind，比较时一并抹掉；at 是导入时刻，不属于「内容」。
  const comparable = record => canonicalJson({ ...record, id: '', kind: '', at: '' })
  const entries = []
  for (const [index, record] of prepared.entries()) {
    // 幂等（M12）：同一 requestId 重放同一批记录落到同一 id；记录内容一致就复用，不再写第二条事实。
    const id = text(requestId)
      ? `req-${createHash('sha256').update(`${requestId}:${index}`).digest('hex').slice(0, 32)}`
      : recordId('ver')
    const existing = text(requestId) ? await store.getRecord(id) : null
    if (existing && (existing.kind !== 'verification' || comparable(existing) !== comparable(record))) {
      throw new WorkflowStoreError(409, `requestId ${requestId} 已经用在不同的验证内容上`)
    }
    entries.push({ id, record, existing })
  }
  // Check every replay conflict before even repairing an earlier row's index.
  for (const { id, record, existing } of entries) {
    let appended
    try { appended = await store.appendRecord(existing ?? { id, kind: 'verification', ...record }) }
    catch (error) {
      if (!text(requestId) || error?.status !== 409) throw error
      // A concurrent identical request may have committed its original timestamp since the preflight read.
      const concurrent = await store.getRecord(id)
      if (!concurrent || concurrent.kind !== 'verification' || comparable(concurrent) !== comparable(record)) throw error
      appended = await store.appendRecord(concurrent)
    }
    if (appended.created) created += 1
    records.push(appended.record)
  }
  return { ok: true, records, created }
}

/**
 * Validate one exception (M06): an accepted risk is a separate record that preserves the failure, its reason, the
 * version, the scope and the operator — and a hard rule (`nonWaivable`) can never be waived by any person (AC-008/009).
 * @returns {{ ok: boolean, errors: {field: string, message: string}[] }}
 */
export function validateException(input, contract, { nonWaivable = [] } = {}) {
  /** @type {{field: string, message: string}[]} */
  const errors = []
  const reject = (field, message) => errors.push({ field, message })
  if (!isObject(input)) {
    reject('record', '例外记录必须是对象')
    return { ok: false, errors }
  }
  const acs = Array.isArray(contract?.acs) ? contract.acs : []
  const acId = text(input.acId).toUpperCase()
  if (!acs.some(entry => String(entry.id).toUpperCase() === acId)) reject('acId', 'AC 不在本目标契约范围内')
  const rules = new Set((Array.isArray(nonWaivable) ? nonWaivable : []).map(id => text(id).toUpperCase()).filter(Boolean))
  if (rules.has(acId)) reject('rule', `${acId} 是不可豁免的硬规则（repo.workflow.nonWaivable）：不能由人放行`)
  if (!text(input.reason)) reject('reason', '接受风险必须写明理由')
  if (!text(input.actor?.id)) reject('actor', '缺少操作者身份')
  return { ok: !errors.length, errors }
}

function attemptOf(record) {
  return text(record?.attempt)
}

/** Newest attempt wins: an older pass must not mask the latest failure of the same AC. */
function latestAttempt(records) {
  const groups = new Map()
  for (const record of records) {
    const key = attemptOf(record)
    const group = groups.get(key)
    if (group) group.push(record)
    else groups.set(key, [record])
  }
  let best
  for (const group of groups.values()) {
    const at = group.reduce((latest, record) => (String(record.at ?? '') > latest ? String(record.at ?? '') : latest), '')
    if (!best || at > best.at) best = { at, group }
  }
  return best ? best.group : []
}

function verdictOf(group, acId) {
  const results = new Set(group.map(record => text(record.result)))
  if (results.has('passed') && results.has('failed')) {
    return { acId, state: 'conflict', validity: 'current', reason: '同一验证尝试里同一 AC 同时出现通过与失败',
      reasonI18n: { code: 'verification.conflict' } }
  }
  if (results.has('failed')) return { acId, state: 'failed', validity: 'current', reason: '最近一次验证尝试为不通过',
    reasonI18n: { code: 'verification.failed' } }
  if (results.has('blocked')) return { acId, state: 'blocked', validity: 'current', reason: '最近一次验证尝试被阻塞',
    reasonI18n: { code: 'verification.blocked' } }
  if (results.has('not-run')) return { acId, state: 'not-run', validity: 'current', reason: '最近一次验证尝试未执行',
    reasonI18n: { code: 'verification.not-run' } }
  if (results.has('passed')) return { acId, state: 'passed', validity: 'current', reason: '' }
  return { acId, state: 'unverified', validity: 'unbound', reason: '最近一次验证尝试没有结论',
    reasonI18n: { code: 'verification.no-verdict' } }
}

/**
 * Why a record cannot count for this AC anymore; `''` means it is bound to the current contract and target. Returns the
 * sentence plus its localizable twin so the client can render the same fact in the reader's language.
 * @returns {{code: string, text: string, values?: object}|''}
 */
function staleReasonOf(record, { revision, specDigest, target, digest, environment }) {
  if (Number(record.contractRevision) !== Number(revision)) return { code: 'verification.stale-revision', text: '契约版本已变，需要重验' }
  if (specDigest && text(record.specDigest) !== specDigest) return { code: 'verification.stale-spec', text: '规格摘要已变，需要重验' }
  if (digest && text(record.acDigest) !== digest) return { code: 'verification.stale-ac-text', text: 'AC 文本已变，需要重验' }
  if (target && text(record.target) !== target) return { code: 'verification.stale-target', text: '目标版本已变，需要重验' }
  // 环境也是被测身份的一部分（AC-SDLC-007）：uat 里的通过不能替 prod 作证。
  if (environment && text(record.environment) !== environment) {
    return { code: 'verification.stale-environment',
      text: `验证环境已变（${text(record.environment) || '未记录'} ≠ ${environment}），需要重验`,
      values: { recorded: text(record.environment) || '未记录', current: environment } }
  }
  return ''
}

/**
 * Evaluate every AC of the contract from verification records. Unrecorded ACs stay `unverified` (AC-002); a passed
 * record without evidence refs is downgraded to `missing-evidence` (AC-010); records for old contracts/targets are
 * reported as `stale` so a recount is demanded instead of inherited (AC-004). `evidenceAvailable(ref)` lets the caller
 * confirm the referenced artefacts still exist; an unreadable ref downgrades a pass to `missing-evidence` (AC-010).
 * @param {{ contract?: object, records?: object[], exceptions?: object[], target?: string|object,
 *   evidenceAvailable?: (ref: string, record?: any) => boolean,
 *   evidenceInspect?: (ref: string, record?: any) => {ok?: boolean, reasonCode?: string}, localRun?: object }} [options]
 */
export function evaluateAcs({ contract, records = [], exceptions = [], target, evidenceAvailable, evidenceInspect, localRun } = {}) {
  const recordEvidenceRefs = record => [
    ...(Array.isArray(record.evidenceRefs) ? record.evidenceRefs : []),
    ...(Array.isArray(record.checks) ? record.checks.flatMap(check =>
      Array.isArray(check?.evidenceRefs) ? check.evidenceRefs : []) : []),
  ]
  const acs = Array.isArray(contract?.acs) ? contract.acs : []
  const revision = Number(contract?.revision ?? 1)
  const specDigest = text(contract?.specDigest)
  const environment = text(contract?.environment)
  const targetKey = target === undefined ? '' : targetOf(target)
  const known = new Set(acs.map(entry => String(entry.id).toUpperCase()))
  const all = (Array.isArray(records) ? records : []).filter(isObject)
  const accepted = (Array.isArray(exceptions) ? exceptions : []).filter(isObject)
  const results = acs.map(entry => {
    const id = String(entry.id).toUpperCase()
    const mine = all.filter(record => text(record.acId).toUpperCase() === id)
    /** @type {object[]} */
    const fresh = []
    /** @type {{code: string, text: string, values?: Record<string, unknown>} | null} */
    let stale = null
    for (const record of mine) {
      const reason = staleReasonOf(record, { revision, specDigest, target: targetKey, digest: entry.digest, environment })
      if (reason) { stale ||= reason; continue }
      if (text(record.localRunKey)) {
        const run = typeof localRun === 'function' ? localRun(record) : localRun
        const current = localRunBindingOf(run)
        if (!current || current.acDigest !== entry.digest || current.candidateCommit !== text(record.target)
          || current.environment !== text(record.environment) || localRunKey(run) !== text(record.localRunKey)) {
          stale ||= { code: 'verification.stale-local-run', text: '本地服务实例或候选已变化，需要重验' }
          continue
        }
      }
      // 人工 AC 只接受人的记录 (§5.2): a program record must not stand in for a person's judgement.
      if (entry.evidence === '人工' && record.verifier?.kind !== 'human') {
        stale ||= { code: 'verification.manual-needs-human', text: '人工 AC 需要人工验证记录' }
        continue
      }
      fresh.push(record)
    }
    if (!fresh.length) {
      if (targetKey === contract.target && !mine.some(r=>r.contractRevision===revision)) {
        const inherited=inheritedResult(contract,entry,all,evidenceInspect,evidenceAvailable)
        if (inherited) return inherited
      }
      return {
        acId: id,
        state: 'unverified',
        validity: stale ? 'stale' : 'unbound',
        reason: stale ? stale.text : '没有验证记录',
        reasonI18n: stale ? { code: stale.code, values: stale.values } : { code: 'verification.no-record' },
        evidenceRefs: [],
      }
    }
    const attempt = latestAttempt(fresh)
    const verdict = { ...verdictOf(attempt, id), attempt: attemptOf(attempt[0]), failureDigest: '', reviewRunId: undefined }
    if (verdict.state === 'failed') {
      verdict.failureDigest = createHash('sha256')
        .update(canonicalJson(attempt.map(record => canonicalJson(record)).sort())).digest('hex')
    }
    const gateAttempt = /^gate-(run_[a-z0-9]+)-/i.exec(text(attempt[0]?.attempt))
    if (gateAttempt && attempt.every(record => record.verifier?.kind === 'program'
      && text(record.method).startsWith('gate:') && text(record.attempt) === text(attempt[0].attempt))) {
      verdict.reviewRunId = gateAttempt[1]
    }
    // The verdict belongs to this attempt. Older attempts remain in the ledger, but their missing artifacts cannot
    // invalidate a later complete result or be presented as evidence for it.
    const evidenceRefs = [...new Set(attempt.flatMap(recordEvidenceRefs))]
    const exception = verdict.state === 'failed'
      ? accepted.find(record => text(record.acId).toUpperCase() === id
        && text(record.failureDigest) && text(record.failureDigest) === verdict.failureDigest
        && !staleReasonOf(record, { revision, specDigest, target: targetKey, digest: entry.digest, environment }))
      : undefined
    if (exception) {
      // 例外不改写结果（AC-008）：失败仍在，附上风险接受者与理由，目标整体只能是「带例外验收」。
      return { ...verdict, excepted: true, exception: { actor: text(exception.actor?.id), reason: text(exception.reason), at: text(exception.at) },
        evidenceRefs }
    }
    if (verdict.state === 'passed') {
      const missing = attempt.filter(record => text(record.result) === 'passed'
        && !(Array.isArray(record.evidenceRefs) && record.evidenceRefs.some(ref => text(ref))))
      // ponytail: "insufficient" is a missing ref today; a ref that exists but was truncated by EVIDENCE_LIMITS
      // (evidence.js patchBytes) is not detected here — add a per-ref readability probe when a real case appears.
      if (missing.length) {
        return { acId: id, state: 'unverified', validity: 'missing-evidence',
          reason: `通过记录缺少证据引用（${missing.length} 条），证据不足`, evidenceRefs,
          reasonI18n: { code: 'verification.missing-evidence', values: { count: missing.length } },
          reviewRunId: verdict.reviewRunId }
      }
      if (typeof evidenceAvailable === 'function') {
        const failedRefs = attempt.flatMap(record => recordEvidenceRefs(record)
          .filter(ref => !evidenceAvailable(ref, record)).map(ref => ({ ref, record })))
        const unreadable = failedRefs.map(item => item.ref)
        if (unreadable.length) {
          const evidenceProblems = failedRefs.map(({ ref, record }) => {
            let reasonCode = 'evidence.missing'
            if (typeof evidenceInspect === 'function') {
              try {
                const inspected = evidenceInspect(ref, record)
                if (inspected && inspected.ok === false && inspected.reasonCode) reasonCode = String(inspected.reasonCode)
              } catch { /* default reason code */ }
            }
            return { ref, reasonCode }
          })
          // AC-SDLC-010：引用写着但工件读不到、被删、被清空或摘要对不上，证据就不存在，不能算通过。
          return { acId: id, state: 'unverified', validity: 'missing-evidence',
            reason: `证据不可读：${unreadable.slice(0, 3).join(', ')}${unreadable.length > 3 ? ' 等' : ''}`, evidenceRefs,
            reasonI18n: { code: 'verification.unreadable-evidence',
              values: { refs: unreadable.slice(0, 3).join(', ') + (unreadable.length > 3 ? ' 等' : '') } },
            reviewRunId: verdict.reviewRunId, evidenceProblems }
        }
      }
    }
    return { ...verdict, evidenceRefs }
  })
  const ignored = all.filter(record => !known.has(text(record.acId).toUpperCase())).length
  const has = state => results.some(result => result.state === state)
  const settled = results.every(result => result.state === 'passed' || result.excepted === true)
  const outcome = !results.length ? 'incomplete'
    : has('conflict') ? 'conflict'
      : results.some(result => result.state === 'failed' && result.excepted !== true) ? 'failed'
        : has('blocked') || has('not-run') ? 'blocked'
          : !settled ? 'incomplete'
            : results.some(result => result.excepted === true) ? 'accepted-with-exceptions' : 'passed'
  return { results, outcome, ignored }
}

/** The panel's existing vocabulary (`goal.acResults`): pending is everything that is not a settled pass or fail. */
export function toGoalAcResults(evaluation) {
  /** @type {Record<string, 'passed'|'failed'|'pending'>} */
  const results = {}
  for (const result of evaluation?.results ?? []) {
    results[result.acId] = result.state === 'passed' ? 'passed' : result.state === 'failed' ? 'failed' : 'pending'
  }
  return results
}
