/**
 * Shared dispatch guard for role/instance read-only boundaries.
 *
 * One pure evaluator runs before resource reservation and worker dispatch in all three entry points
 * (executor ticket runs, collaboration task dispatch, workflow node dispatch). It reads the instance's frozen
 * effectiveBrief plus the structured task constraints and free-text instructions, and returns a deterministic
 * classification: allowed / rejected / pending_human / needs_review. No model calls are made; anything that cannot
 * be classified deterministically stays waiting for a human.
 */
import { createHash } from 'node:crypto'
import { canonicalJson } from './workflow-store.js'

export const GUARD_CODES = Object.freeze({
  readonlyWrite: 'role_guard_readonly_write',
  reviewRequired: 'role_guard_review_required',
  snapshotStale: 'role_guard_stale',
  inputChanged: 'role_guard_stale',
  decisionInvalid: 'role_guard_decision_invalid',
  requestConflict: 'role_guard_request_conflict',
  reassignInvalid: 'role_guard_target_invalid',
  targetUnknown: 'role_guard_target_invalid',
  decisionRequired: 'role_guard_decision_required',
})

export const GUARD_ERROR_I18N = Object.freeze({
  role_guard_readonly_write: 'role-guard-readonly-write',
  role_guard_prompt_conflict: 'role-guard-prompt-conflict',
  role_guard_review_required: 'role-guard-review-required',
  role_guard_stale: 'role-guard-snapshot-stale',
  role_guard_decision_invalid: 'role-guard-decision-invalid',
  role_guard_request_conflict: 'role-guard-request-conflict',
  role_guard_target_invalid: 'role-guard-reassign-invalid',
  role_guard_decision_required: 'role-guard-decision-required',
})

const ROLE_FIELDS = ['workType', 'responsibilities', 'norms', 'delivery', 'dataScope', 'prompt', 'summary']
const sha256 = text => createHash('sha256').update(String(text ?? '')).digest('hex')
const clip = (text, max = 160) => {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}
const textOf = value => (typeof value === 'string' ? value : '')

function point(field, kind, excerpt, extra = {}) {
  return { field, kind, code: kind, excerpt: extra.excerpt ?? clip(excerpt), ...extra }
}

export function normalizeBrief(brief) {
  if (!brief || typeof brief !== 'object' || Array.isArray(brief)) return null
  const out = {}
  for (const key of ROLE_FIELDS) out[key] = textOf(brief[key])
  out.name = textOf(brief.name)
  out.backend = textOf(brief.backend)
  out.model = textOf(brief.model)
  out.readOnly = brief.readOnly === true || brief.readonly === true || brief.permissions?.readOnly === true
  out.mode = textOf(brief.mode)
  const meaningful = out.readOnly || ['name', 'workType', 'responsibilities', 'norms', 'delivery', 'dataScope', 'prompt', 'summary']
    .some(key => Boolean(out[key]))
  return meaningful ? out : null
}

function constraintsOf(input) {
  const raw = [input.constraints, input.requiredOutputs, input.requiredArtifacts]
    .flatMap(value => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]))
    .map(value => (typeof value === 'string' ? value.trim() : value && typeof value === 'object' ? JSON.stringify(value) : ''))
    .filter(Boolean)
  return [...new Set(raw)]
}

function normalizeRevisions(value) {
  return (Array.isArray(value) ? value : []).slice(-10)
    .map(item => (typeof item === 'string' ? item.trim() : textOf(item?.text).trim()))
    .filter(Boolean)
}

function normalizeAnswers(value) {
  return (Array.isArray(value) ? value : []).slice(-10)
    .map(item => {
      const questionRaw = item?.question
      const question = typeof questionRaw === 'string'
        ? questionRaw
        : textOf(questionRaw?.question) || textOf(questionRaw)
      const answer = textOf(item?.answer).trim()
      return { question, answer }
    })
    .filter(item => item.question || item.answer)
}

function taskCoreOf(input = /** @type {any} */ ({})) {
  const source = /** @type {any} */ (input && typeof input === 'object' ? input : {})
  return {
    title: textOf(source.title),
    body: textOf(source.body),
    prompt: textOf(source.prompt),
    description: textOf(source.description),
    note: textOf(source.note),
    summary: textOf(source.summary),
    deliverable: textOf(source.deliverable) || '',
    constraints: constraintsOf(source),
    revisions: normalizeRevisions(source.revisions),
    answers: normalizeAnswers(source.answers),
    workflowBrief: textOf(source.workflowBrief),
    ...(source.workflowContextDigest ? { workflowContextDigest: source.workflowContextDigest } : {}),
  }
}

// Only the controller binds a generated brief. Never infer provenance from its wording or a
// workflow-looking title. Keep the full text in the decision digest, even when it is background.
export function workflowContextDigest(ticket, brief) {
  const w = ticket.workflow
  return sha256(canonicalJson([ticket.id, ticket.goalId, w.key, w.nodeId, w.inputDigest, w.deliverable, ticket.title, ticket.body, brief]))
}

export function hasWorkflowContext(ticket) {
  const brief = ticket?.workflowBrief
  const w = ticket?.workflow
  return Boolean(w?.key && w.nodeId && ticket.goalId && brief && brief === w.brief
    && ticket.roleGuard?.status === 'allowed'
    && ticket.roleGuard.workflowContextDigest === workflowContextDigest(ticket, brief))
}

/** Canonical guard input fields for a persisted ticket (shared by executor, engine and workflow transfer). */
export function ticketGuardInputsFromTicket(ticket = /** @type {any} */ ({}), { deliverable, constraints, promptExtra } = /** @type {any} */ ({})) {
  const t = ticket && typeof ticket === 'object' ? ticket : {}
  const trusted = hasWorkflowContext(t)
  const scaffoldFields = t.roleGuard?.workflowContextDigest && !trusted ? []
    : Array.isArray(t.scaffoldFields) ? t.scaffoldFields.filter(field => field === 'title' || field === 'body')
      : t.workflow?.nodeId ? ['title', 'body'] : []
  const prompt = [t.prompt, t.temporaryPrompt, t.instructions, promptExtra !== undefined ? promptExtra : t.extraContext]
    .filter(part => typeof part === 'string' && part).join('\n')
  return {
    title: textOf(t.title),
    body: textOf(t.body),
    prompt,
    description: textOf(t.description),
    note: textOf(t.note),
    summary: textOf(t.summary),
    deliverable: textOf(deliverable ?? t.deliverable ?? 'change') || '',
    constraints: constraints ?? constraintsOf(t),
    revisions: normalizeRevisions(t.revisions),
    answers: normalizeAnswers(t.answers),
    workflowBrief: textOf(t.workflowBrief ?? t.workflow?.brief ?? ''),
    structured: Boolean(t.workflow?.nodeId || t.collaboration),
    ...(trusted ? { workflowContextDigest: t.roleGuard.workflowContextDigest } : {}),
    ...(scaffoldFields.length ? { scaffoldFields } : {}),
  }
}

export function buildGuardSnapshot(input = {}) {
  const brief = normalizeBrief(input.brief)
  const constraints = constraintsOf(input)
  const deliverable = textOf(input.deliverable) || ''
  const taskCore = taskCoreOf({ ...input, deliverable, constraints })
  const inputDigest = sha256(canonicalJson(taskCore))
  const briefDigest = brief ? sha256(canonicalJson(brief)) : ''
  const snapshotDigest = sha256(canonicalJson({ inputDigest, briefDigest, deliverable, structured: input.structured === true, ...(input.fixedRole ? { fixedRole: input.fixedRole, managedRole:input.managedRole===true } : {}) }))
  return {
    roleId: textOf(input.roleId) || '',
    roleVersion: input.roleVersion === undefined || input.roleVersion === null ? null : input.roleVersion,
    roleDigest: textOf(input.roleDigest) || '',
    instanceId: textOf(input.instanceId) || '',
    roleName: brief?.name || textOf(input.roleName) || '',
    inputDigest,
    briefDigest,
    snapshotDigest,
    deliverable,
    constraintsDigest: sha256(canonicalJson(constraints)),
  }
}

export function guardInputHash(input = {}) {
  return buildGuardSnapshot(input).inputDigest
}

/** Digest of the materialized ticket the executor will actually run (all task/prompt fields + deliverable + constraints). */
export function ticketContentDigest(input = /** @type {any} */ ({})) {
  return sha256(canonicalJson(taskCoreOf(input)))
}

/** @returns {any} */
function guardResult(status, reasonCode, snapshot, extra = {}) {
  return {
    status,
    allowed: status === 'allowed',
    reasonCode: reasonCode ?? null,
    reviewRequired: status === 'needs_review',
    conflictPoints: extra.conflictPoints ?? [],
    basis: extra.basis ?? {},
    snapshot,
    ...(extra.decision ? { decision: extra.decision } : {}),
    ...(extra.ignoredConflictPoints ? { ignoredConflictPoints: extra.ignoredConflictPoints } : {}),
  }
}

// Permissions are the intersection of explicit assignment, task and role.
export function evaluateRoleGuard(input=/** @type {any} */({})) {
  const snapshot=buildGuardSnapshot(input)
  const brief=normalizeBrief(input.brief)
  const bound=Boolean(input.roleId || input.instanceId || input.bound || input.managedRole || input.roleVersion!=null)
  const deliverable=input.deliverable??'report'
  const write=deliverable==='change'
  const taskRole=input.fixedRole
  const writable=brief ? isWritableRoleBrief(brief) : !bound
  const basis={role:{roleClass:writable?'write':'readonly'},task:{deliverable,structuredWrite:write}}
  if (bound && !brief) return guardResult('needs_review',GUARD_CODES.reviewRequired,snapshot,
    {basis,conflictPoints:[point('role','missing-brief','缺少有效岗位说明')]})
  if (!['change','report'].includes(deliverable) || (write && (!writable || (taskRole && taskRole!=='implement'))) ||
     (taskRole==='specialist' && !['investigation','review'].includes(brief?.workType)) ||
     (input.managedRole && brief?.workType==='coordination'))
    return guardResult('rejected',GUARD_CODES.readonlyWrite,snapshot,{basis,conflictPoints:[point('deliverable','capability',deliverable)]})
  return guardResult('allowed',null,snapshot,{basis})
}

export function guardMessage(result, values = {}) {
  const role = values.role ?? result?.snapshot?.roleName ?? result?.snapshot?.roleId ?? ''
  const version = values.version ?? result?.snapshot?.roleVersion ?? ''
  const points = (result?.conflictPoints ?? []).map(item => `${item.field}: ${item.excerpt ?? ''}`).join('；')
  if (result?.reasonCode === GUARD_CODES.readonlyWrite) {
    return `只读岗位不能承接写任务：${role}（v${version}）限定只读，当前交付要求改动代码或产生变更。`
  }
  return '说明与岗位约束的关系无法确定，需人工审阅后再派发。'
}

/** Structured error for API routes / callers that need a throwable rejection. */
export function guardError(result) {
  const message = guardMessage(result)
  const code = result?.reasonCode ?? GUARD_CODES.reviewRequired
  const i18nCode = GUARD_ERROR_I18N[code] ?? 'role-guard-review-required'
  const values = {
    role: String(result?.snapshot?.roleName || result?.snapshot?.roleId || ''),
    version: String(result?.snapshot?.roleVersion ?? ''),
    points: (result?.conflictPoints ?? []).map(item => `${item.field}: ${item.excerpt ?? ''}`).join('；'),
  }
  return Object.assign(new Error(message), {
    httpStatus: 409,
    code,
    i18n: { code: i18nCode, values },
    dispatchGuard: result,
  })
}

/** Build a structured 409 error for guard decision failures (stale snapshot, invalid decision, etc.). */
export function guardActionError(code, message, values = {}) {
  const i18nCode = GUARD_ERROR_I18N[code] ?? 'role-guard-decision-invalid'
  return Object.assign(new Error(message), {
    httpStatus: 409,
    code,
    i18n: { code: i18nCode, values },
  })
}

export function isGuardBlocked(result) {
  return Boolean(result && result.status && result.status !== 'allowed')
}

/** Whether a role brief is writable (used to validate reassignment targets). */
export function isWritableRoleBrief(brief) {
  const normalized = normalizeBrief(brief)
  if (!normalized) return false
  return !normalized.readOnly && !/^read[-_]?only$/i.test(normalized.mode) && ['development','dev','implementation','change'].includes(normalized.workType)
}

/** Normalize a role detail record into a guard brief plus version/digest reference. */
export function briefFromRoleDetail(detail) {
  if (!detail || typeof detail !== 'object') return null
  const content = detail.current?.content && typeof detail.current.content === 'object'
    ? detail.current.content
    : detail.content && typeof detail.content === 'object'
      ? detail.content
      : Array.isArray(detail.versions)
        ? detail.versions.find(item => Number(item?.version) === Number(detail.currentVersion ?? detail.current?.version))?.content ?? detail.versions.at(-1)?.content
        : null
  if (!content || typeof content !== 'object') return null
  return {
    brief: content,
    roleId: detail.id ?? detail.roleId ?? '',
    roleVersion: detail.currentVersion ?? detail.current?.version ?? detail.version ?? null,
    roleDigest: detail.current?.digest ?? detail.digest ?? '',
  }
}

/** Normalize an instance record into guard identity + frozen brief. */
export function guardAuthorityFromInstance(instance, roleDetail) {
  if (!instance || typeof instance !== 'object') return null
  const effective = instance.effectiveBrief && typeof instance.effectiveBrief === 'object' ? instance.effectiveBrief : null
  if (!effective) return {
    brief: null,
    roleId: instance.roleId ?? '',
    roleVersion: instance.roleVersion ?? null,
    roleDigest: instance.roleDigest ?? '',
    instanceId: instance.id ?? '',
    roleName: instance.role?.name ?? '',
  }
  return {
    brief: effective,
    roleId: instance.roleId ?? roleDetail?.id ?? '',
    roleVersion: instance.roleVersion ?? roleDetail?.currentVersion ?? null,
    roleDigest: instance.roleDigest ?? roleDetail?.digest ?? '',
    instanceId: instance.id ?? '',
    roleName: effective.name ?? instance.role?.name ?? roleDetail?.name ?? '',
  }
}


/** Local UAT may include CUX writes. Only a single explicit read-only grant permits report classification. */
export function workflowGuardDeliverable(taskRole, deliverable, permissions) {
  if (taskRole !== 'local-uat' || deliverable === 'change') return deliverable
  const actions = permissions?.allowedActions
  return permissions?.enabled === true && Array.isArray(actions) && actions.length === 1
    && actions[0] === 'read-only-verification' ? 'report' : 'change'
}
