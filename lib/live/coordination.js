/**
 * 协同与专职协调者台账：协同单元、计划/团队修订、成员建议、协调事件与结论包。
 *
 * 产品设计 §3.3/§4.2/§5.3/§6：协调者固定为独立 Agent 实例，负责提出计划、组织任务与依赖、处理事件和提交结论；
 * 不承接同协同的调查/实验/实施/独立复核。计划初始必须被采纳；普通只读调整可在明确授权后自动采用；
 * 新岗位/改派/收口等受保护变化等待人工采纳。本文件只做状态与校验，跨岗位/实例的写入由 Engine 调用 RoleStore 完成。
 */
import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { canCancelRequiredTask, goalAccessStatus } from './goal-access.js'
import { PLAN_ACTIONS, planStableCode, planReplyCodeOf, planInputHash, planReceiptText } from './plan-reply.js'
import { serial } from '../util.js'
import { renameDurable, writeFileDurable } from './durable.js'
import { StaleDecisionArchive, invalidationFacts, mergeInvalidations, staleReasonText, staleDigest, versionOfPlan } from './stale-decision.js'
import { normalizeClaims, evaluateConsensus, deriveClaims, inspectBinding } from './evidence-claims.js'
import { guardDecision, currentDecisionContext } from './decision-request.js'
import { verifyHandoffPackage } from './handoff-package.js'

export const COORDINATION_FILE_NAME = 'coordination.json'
export const COORDINATION_FILE_VERSION = 1
const MESSAGE_PREVIEW_CHARS = 1200
const MESSAGE_PAGE_DEFAULT_CHARS = 4000
const MESSAGE_PAGE_MAX_CHARS = 4000
const MESSAGE_PAGE_MAX_BYTES = 16 * 1024
const MESSAGE_BACKFILL_LIMIT = 50
const MESSAGE_BACKFILL_MAX_BYTES = 64 * 1024
export const COLLABORATION_STATUSES = Object.freeze(['preparing', 'active', 'paused', 'closed'])
export const PLAN_STATUSES = Object.freeze(['proposed', 'adopted', 'rejected', 'revision-requested', 'superseded'])
export const PLAN_CHANGE_CLASSES = Object.freeze(['initial', 'ordinary', 'protected'])
export const PLAN_TASK_STATUSES = Object.freeze(['planned', 'waiting', 'ready', 'active', 'succeeded', 'failed', 'stopped', 'obsolete'])
export const AUTO_ADOPT_CATEGORIES = Object.freeze(['ordinary', 'initial'])
export const SUGGESTION_KINDS = Object.freeze(['reinforce', 'exit', 'replace'])
export const MESSAGE_KINDS = Object.freeze(['observation', 'question', 'answer', 'conflict', 'note'])
export const WAIT_ACTIONS = Object.freeze(['cancel_wait', 'reassign', 'break_dependency', 'terminate'])
export const WAIT_OUTBOX_STATUSES = Object.freeze(['pending', 'done', 'failed', 'unknown'])
export const SUGGESTION_STATUSES = Object.freeze(['open', 'accepted', 'rejected'])
export const EVENT_STATUSES = Object.freeze(['pending', 'delivered', 'done'])
export const LIMITS = Object.freeze({
  title: 160,
  objective: 2000,
  summary: 4000,
  rationale: 4000,
  taskTitle: 200,
  taskDescription: 4000,
  output: 200,
  outputs: 20,
  tasks: 40,
  note: 2000,
  reason: 1000,
  message: 4000,
  evidenceRefs: 30,
})

/** 普通只读计划调整的默认观察阈值（轮）与提示惰性超时时间。 */
export const DEFAULT_OBSERVATION_THRESHOLD = 3
export const OBSERVATION_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000
export function normalizeObservationThreshold(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 1 ? Math.min(50, Math.floor(n)) : DEFAULT_OBSERVATION_THRESHOLD
}

/** 观察提示状态机与确定性计划差异：只提示，不授权、不改计划状态。 */
export function countObservationRound(observation, { goalId, plan, threshold, at }) {
  const planId = textOf(plan?.id)
  if (!planId || plan?.changeClass !== 'ordinary') return { observation: isObject(observation) ? observation : null, created: false }
  const existing = isObject(observation) && observation.goalId === goalId && observation.changeClass === 'ordinary' ? observation : null
  const base = existing ?? {
    goalId, changeClass: 'ordinary', count: 0,
    threshold: normalizeObservationThreshold(threshold),
    countedPlanIds: [], prompt: null, updatedAt: at,
  }
  const counted = Array.isArray(base.countedPlanIds) ? base.countedPlanIds : []
  const next = {
    ...base,
    threshold: threshold === undefined || threshold === null ? normalizeObservationThreshold(base.threshold) : normalizeObservationThreshold(threshold),
    countedPlanIds: counted,
    updatedAt: at,
  }
  if (counted.includes(planId)) return { observation: next, created: false }
  next.count = Math.max(0, Number(base.count) || 0) + 1
  next.countedPlanIds = [...counted, planId]
  return { observation: next, created: true }
}

function taskSummary(task) { return { id: textOf(task?.id), title: textOf(task?.title) } }
function normalizeEvidenceRefs(value) {
  const list = Array.isArray(value) ? value : (typeof value === 'string' && value.trim() ? [value] : [])
  return list.map(item => clip(textOf(item), 500)).filter(Boolean).slice(0, LIMITS.evidenceRefs)
}
function computeMissingRanges(seqs, fromSeq, toSeq) {
  const have = new Set((seqs ?? []).map(Number).filter(Number.isInteger))
  const missing = []
  let start = null
  for (let seq = fromSeq; seq <= toSeq; seq += 1) {
    if (have.has(seq)) {
      if (start !== null) { missing.push([start, seq - 1]); start = null }
    } else if (start === null) start = seq
  }
  if (start !== null) missing.push([start, toSeq])
  return missing
}
const RECEIPT_STAGES = ['delivered', 'read', 'replied', 'resolved']
function normalizeReceipt(receipt, fallbackInstanceId = '') {
  const raw = isObject(receipt) ? receipt : {}
  const status = ['delivered', 'read', 'replied', 'resolved'].includes(raw.status) ? raw.status : 'pending'
  return {
    instanceId: textOf(raw.instanceId) || fallbackInstanceId,
    status,
    deliveryStatus: ['delivered', 'failed', 'pending'].includes(raw.deliveryStatus) ? raw.deliveryStatus : 'pending',
    deliveryAttempts: Math.max(0, Number(raw.deliveryAttempts) || 0),
    deliveredAt: raw.deliveredAt ?? null,
    readAt: raw.readAt ?? null,
    repliedAt: raw.repliedAt ?? null,
    resolvedAt: raw.resolvedAt ?? null,
    lastDeliveryError: raw.lastDeliveryError ?? null,
    retryable: raw.retryable === true,
  }
}
function advanceReceipt(receipt, stage, at) {
  const target = RECEIPT_STAGES.indexOf(stage)
  if (target < 0) return false
  let changed = false
  const stamp = `${stage}At`
  if (!receipt[stamp]) { receipt[stamp] = at; changed = true }
  const current = RECEIPT_STAGES.indexOf(receipt.status)
  if (target > current) { receipt.status = stage; changed = true }
  return changed
}
function messageFingerprint(input = {}) {
  return JSON.stringify([
    textOf(input.fromInstanceId), textOf(input.toInstanceId), textOf(input.kind) || 'note',
    textOf(input.body), textOf(input.taskId), textOf(input.replyTo),
    textOf(input.expectedAction), normalizeEvidenceRefs(input.evidenceRefs),
    textOf(input.actionResult ?? input.expectedActionResult), input.resolved === true, textOf(input.clientId),
    JSON.stringify(Array.isArray(input.claims) ? input.claims : []),
    JSON.stringify(input.origin ?? null), JSON.stringify(input.senderVersion ?? null),
    JSON.stringify(input.packageRef ?? null), input.bridgePlanRevision ?? null,
  ])
}

/** Slice a stored message body without splitting surrogate pairs or exceeding the page byte cap. */
function sliceMessagePage(body, offset, maxChars) {
  const start = Math.max(0, Math.min(body.length, offset))
  if (start >= body.length || maxChars <= 0) return ''
  let end = Math.min(body.length, start + Math.max(1, maxChars))
  if (end < body.length) {
    const unit = body.charCodeAt(end - 1)
    if (unit >= 0xD800 && unit <= 0xDBFF) end -= 1
  }
  // A one-unit budget must still advance by a whole code point instead of returning an empty page.
  if (end <= start) {
    const head = body.charCodeAt(start)
    end = Math.min(body.length, start + (head >= 0xD800 && head <= 0xDBFF ? 2 : 1))
  }
  let text = body.slice(start, end)
  if (Buffer.byteLength(text, 'utf8') > MESSAGE_PAGE_MAX_BYTES) {
    let low = 1
    let high = text.length
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      let fit = mid
      const unit = text.charCodeAt(fit - 1)
      if (unit >= 0xD800 && unit <= 0xDBFF) fit -= 1
      if (fit > 0 && Buffer.byteLength(text.slice(0, fit), 'utf8') <= MESSAGE_PAGE_MAX_BYTES) low = fit
      else high = mid - 1
    }
    text = text.slice(0, low)
    if (!text) {
      const head = body.charCodeAt(start)
      text = body.slice(start, Math.min(body.length, start + (head >= 0xD800 && head <= 0xDBFF ? 2 : 1)))
    }
  }
  return text
}

function cursorInsideSurrogatePair(body, offset) {
  if (offset <= 0 || offset >= body.length) return false
  const low = body.charCodeAt(offset)
  const high = body.charCodeAt(offset - 1)
  return low >= 0xDC00 && low <= 0xDFFF && high >= 0xD800 && high <= 0xDBFF
}

function messageBodyIntegrity(body, meta) {
  if (typeof body !== 'string' || !isObject(meta) || meta.version !== 1 || meta.complete !== true) return null
  const bytes = Buffer.byteLength(body, 'utf8')
  const sha256 = createHash('sha256').update(body).digest('hex')
  if (Number(meta.chars) !== body.length || Number(meta.bytes) !== bytes || String(meta.sha256 ?? '') !== sha256) return null
  return { chars: body.length, bytes, sha256 }
}

function encodeMessageCursor(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeMessageCursor(cursor) {
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'))
    return isObject(parsed) ? parsed : null
  } catch { return null }
}

/** Bounded list projection of one stored message: never carries the full original body. */
function storedMessageView(stateDir, item) {
  const derived = Array.isArray(item.claims) ? deriveClaims(item.claims, stateDir) : null
  const rawBody = typeof item.body === 'string' ? item.body : ''
  const integrity = messageBodyIntegrity(rawBody, item.bodyMeta)
  const bodyStatus = integrity ? 'complete' : 'legacy-unverified'
  const origin = isObject(item.origin) && textOf(item.origin.instanceId) && textOf(item.origin.runId) && textOf(item.origin.backend)
    ? item.origin : null
  const originalAvailable = Boolean(integrity)
  const preview = sliceMessagePage(rawBody, 0, MESSAGE_PREVIEW_CHARS)
  const truncated = originalAvailable ? preview.length < rawBody.length : true
  const { body, bodyMeta, ...rest } = item
  return {
    ...rest,
    ...(origin ? { origin } : {}),
    originStatus: origin ? 'verified' : 'legacy-origin-unverified',
    legacyOriginUnverified: !origin,
    ...(derived ? {
      claims: derived,
      evidenceBindings: Array.isArray(item.evidenceBindings)
        ? item.evidenceBindings.map(binding => {
          const inspected = inspectBinding(stateDir, binding)
          return { ...binding, state: inspected.state, reasonCode: inspected.reasonCode }
        })
        : item.evidenceBindings,
    } : {}),
    bodyPreview: preview,
    truncated,
    bodyStatus,
    originalAvailable,
    bodyRef: textOf(item.bodyRef) || `message:${item.collaborationId}:${item.id}`,
    bytes: integrity ? integrity.bytes : Buffer.byteLength(rawBody, 'utf8'),
    sha256: integrity ? integrity.sha256 : null,
  }
}
function taskChanged(oldTask, newTask) {
  if (!oldTask || !newTask) return false
  return (oldTask.title ?? '') !== (newTask.title ?? '')
    || (oldTask.description ?? '') !== (newTask.description ?? '')
    || (oldTask.roleId ?? '') !== (newTask.roleId ?? '')
    || (oldTask.roleVersion ?? null) !== (newTask.roleVersion ?? null)
    || (oldTask.assigneeInstanceId ?? null) !== (newTask.assigneeInstanceId ?? null)
    || (oldTask.priority ?? 0) !== (newTask.priority ?? 0)
    || (oldTask.nodeId ?? '') !== (newTask.nodeId ?? '')
    || (oldTask.taskRole ?? '') !== (newTask.taskRole ?? '')
    || Boolean(oldTask.required) !== Boolean(newTask.required)
    || JSON.stringify(oldTask.requiredOutputs ?? []) !== JSON.stringify(newTask.requiredOutputs ?? [])
    || JSON.stringify(oldTask.dependsOn ?? []) !== JSON.stringify(newTask.dependsOn ?? [])
}

/** 当前已采纳计划 → 建议计划的确定性差异；只按稳定 task id 与显式字段比较。 */
export function diffPlans(previous, proposed) {
  const previousTasks = Array.isArray(previous?.tasks) ? previous.tasks : []
  const proposedTasks = Array.isArray(proposed?.tasks) ? proposed.tasks : []
  const previousById = new Map(previousTasks.map(task => [task?.id, task]))
  const proposedById = new Map(proposedTasks.map(task => [task?.id, task]))
  const addedTasks = proposedTasks.filter(task => task?.id && !previousById.has(task.id)).map(taskSummary)
  const removedTasks = previousTasks.filter(task => task?.id && !proposedById.has(task.id)).map(taskSummary)
  const affectedTasks = proposedTasks
    .filter(task => task?.id && previousById.has(task.id) && taskChanged(previousById.get(task.id), task))
    .map(taskSummary)
  const dependencyChanges = []
  for (const task of proposedTasks) {
    const oldTask = previousById.get(task?.id)
    if (!oldTask) continue
    const oldDeps = new Set(Array.isArray(oldTask.dependsOn) ? oldTask.dependsOn : [])
    const newDeps = new Set(Array.isArray(task.dependsOn) ? task.dependsOn : [])
    const added = [...newDeps].filter(id => !oldDeps.has(id))
    const removed = [...oldDeps].filter(id => !newDeps.has(id))
    if (added.length || removed.length) dependencyChanges.push({ taskId: task.id, title: textOf(task.title), added, removed })
  }
  const scope = {
    changeClass: { from: previous?.changeClass ?? null, to: proposed?.changeClass ?? null },
    titleChanged: (previous?.title ?? '') !== (proposed?.title ?? ''),
    summaryChanged: (previous?.summary ?? '') !== (proposed?.summary ?? ''),
    rationaleChanged: (previous?.rationale ?? '') !== (proposed?.rationale ?? ''),
    title: textOf(proposed?.title), summary: textOf(proposed?.summary), rationale: textOf(proposed?.rationale),
  }
  return { addedTasks, removedTasks, affectedTasks, dependencyChanges, scope }
}

export function planImpact(previous, proposed, diff = diffPlans(previous, proposed)) {
  const proposedTasks = Array.isArray(proposed?.tasks) ? proposed.tasks : []
  const waitingTasks = proposedTasks.filter(task => Array.isArray(task?.dependsOn) && task.dependsOn.length > 0).map(taskSummary)
  return {
    affectedTasks: diff.affectedTasks,
    addedTasks: diff.addedTasks,
    waitingTasks,
    removedTasks: diff.removedTasks,
    counts: {
      added: diff.addedTasks.length, removed: diff.removedTasks.length,
      affected: diff.affectedTasks.length, waiting: waitingTasks.length,
    },
  }
}

/** 只读观察视图：缺字段按空值回退；到期提示惰性判为 timedOut，但绝不改计划或授权。 */
export function observationView(observation, options = {}) {
  if (!isObject(observation)) return null
  const { threshold, previous = null, proposed = null } = options
  const nowValue = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now())
  const nowMs = Number.isNaN(nowValue.getTime()) ? Date.now() : nowValue.getTime()
  const limit = normalizeObservationThreshold(threshold ?? observation.threshold)
  const count = Math.max(0, Number(observation.count) || 0)
  const rawPrompt = isObject(observation.prompt) ? observation.prompt : null
  let prompt = null
  let status = count >= limit ? 'prompted' : 'observing'
  if (rawPrompt) {
    const created = Date.parse(rawPrompt.createdAt ?? '')
    let effective = rawPrompt.closedAt ? 'closed' : String(rawPrompt.status ?? 'prompted')
    let timedOutAt = rawPrompt.timedOutAt ?? null
    if (!rawPrompt.closedAt && effective === 'prompted' && Number.isFinite(created) && nowMs - created >= OBSERVATION_TIMEOUT_MS) {
      effective = 'timedOut'
      timedOutAt = timedOutAt ?? new Date(created + OBSERVATION_TIMEOUT_MS).toISOString()
    }
    if (!['prompted', 'read', 'ignored', 'timedOut', 'closed'].includes(effective)) effective = 'prompted'
    prompt = { ...rawPrompt, status: effective, active: !rawPrompt.closedAt, ...(timedOutAt ? { timedOutAt } : {}) }
    status = effective
  }
  const diff = proposed ? diffPlans(previous, proposed) : null
  const impact = proposed ? planImpact(previous, proposed, diff) : null
  return {
    goalId: observation.goalId ?? null,
    changeClass: observation.changeClass ?? 'ordinary',
    count, threshold: limit, status, prompt,
    planId: proposed?.id ?? rawPrompt?.planId ?? null,
    diff, impact,
    updatedAt: observation.updatedAt ?? null,
  }
}

export function coordinationError(status, message, i18n) {
  const error = /** @type {any} */ (new Error(message))
  error.httpStatus = status
  if (i18n?.code) error.i18n = i18n
  return error
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = value => (typeof value === 'string' ? value.trim() : '')
const clip = (value, max) => String(value ?? '').slice(0, max)
/** @param {any} value @param {number} [max] */
const listOf = (value, max = LIMITS.outputs) => (Array.isArray(value) ? value : [])
  .map(item => textOf(typeof item === 'string' ? item : item?.id ?? item?.text ?? '')).filter(Boolean).slice(0, max)

function emptyState() {
  return {
    schemaVersion: COORDINATION_FILE_VERSION,
    nextCollaboration: 1,
    nextPlan: 1,
    nextTask: 1,
    nextEvent: 1,
    nextSuggestion: 1,
    nextWakeup: 1,
    nextConclusion: 1,
    nextMessage: 1,
    nextWaitDecision: 1,
    nextPlanDecision: 1,
    nextPlanReceipt: 1,
    nextPlanAudit: 1,
    collaborations: [],
    plans: [],
    events: [],
    suggestions: [],
    wakeups: [],
    conclusions: [],
    messages: [],
    observations: [],
    waitDecisions: [],
    waitOutbox: [],
    planDecisions: [],
    planReceipts: [],
    planReplyAudit: [],
    invalidations: [],
  }
}

function nextId(prefix, n) { return `${prefix}-${String(n).padStart(6, '0')}` }
function safeInt(value, fallback = 1) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}
function nextFromIds(ids, prefix) {
  let max = 0
  for (const id of ids) {
    const match = new RegExp(`^${prefix}-(\\d{6,})$`).exec(String(id ?? ''))
    if (match && Number.isSafeInteger(Number(match[1]))) max = Math.max(max, Number(match[1]))
  }
  return max + 1
}

function normalizePolicy(raw) {
  const source = isObject(raw) ? raw : {}
  const autoAdopt = Array.isArray(source.autoAdopt)
    ? [...new Set(source.autoAdopt.map(value => String(value)).filter(value => AUTO_ADOPT_CATEGORIES.includes(value)))]
    : []
  return {
    autoAdopt,
    autoWake: source.autoWake === true,
    autoRun: source.autoRun === true,
    autoDispatch: source.autoDispatch === true,
    autoAcceptConclusion: source.autoAcceptConclusion === true,
    autoStart: source.autoStart === true,
  }
}

/**
 * 目标 autonomy 与仓库协同配置取更严格交集：只收紧不放宽。
 * autonomy === true 或 autonomy.enabled === true 视为请求全部策略（若带逐项布尔则以逐项为准）。
 */
export function effectiveCoordinationPolicy(goalAutonomy, repoCoordination) {
  const raw = isObject(repoCoordination) ? repoCoordination : {}
  const repoPolicy = normalizePolicy(isObject(raw.policy) ? raw.policy : raw)
  const requested = goalAutonomy === true || (isObject(goalAutonomy) && goalAutonomy.enabled === true)
  const autonomy = isObject(goalAutonomy) ? goalAutonomy : {}
  const granted = key => {
    if (!requested) return false
    if (typeof autonomy[key] === 'boolean') return autonomy[key]
    return true
  }
  const adoptRequest = !requested ? []
    : Array.isArray(autonomy.autoAdopt)
      ? [...new Set(autonomy.autoAdopt.map(value => String(value)).filter(value => AUTO_ADOPT_CATEGORIES.includes(value)))]
      : [...AUTO_ADOPT_CATEGORIES]
  return {
    autoAdopt: repoPolicy.autoAdopt.filter(value => adoptRequest.includes(value)),
    autoWake: repoPolicy.autoWake && granted('autoWake'),
    autoRun: repoPolicy.autoRun && granted('autoRun'),
    autoDispatch: repoPolicy.autoDispatch && granted('autoDispatch'),
    autoAcceptConclusion: repoPolicy.autoAcceptConclusion && granted('autoAcceptConclusion'),
    autoStart: repoPolicy.autoStart && granted('autoStart'),
  }
}

export function checkCoordinationBudget(budget = {}, { reserved = false } = {}) {
  const entries = budget.reservations ?? []
  if (entries.some(entry => entry.state === 'unknown')) {
    throw coordinationError(409, '原运行退出未知，须先核对', { code: 'coordination.run-unknown' })
  }
  for (const [limit, usage, code] of [
    ['maxRuns', 'usedRuns', 'coordination.budget-exhausted'],
  ]) {
    const max = Number(budget[limit]), used = Number(budget[usage] ?? 0)
    if (Number.isFinite(max) && (reserved && limit === 'maxRuns' ? used > max : used >= max)) {
      throw coordinationError(409, '协同预算已用尽', { code, values: { used: String(used), max: String(max) } })
    }
  }
}

export const DEFAULT_NO_PROGRESS_LIMIT = 3

function normalizeBudget(raw) {
  const source = isObject(raw) ? raw : {}
  const budget = {}
  for (const key of ['maxRuns', 'maxTasks']) {
    if (Number.isFinite(Number(source[key])) && Number(source[key]) >= 0) budget[key] = Math.floor(Number(source[key]))
  }
  for (const key of ['maxConcurrent', 'maxNoProgress']) {
    if (Number.isFinite(Number(source[key])) && Number(source[key]) >= 1) budget[key] = Math.min(20, Math.floor(Number(source[key])))
  }
  return budget
}

export function noProgressLimitOf(collab) {
  const configured = Number(collab?.budget?.maxNoProgress)
  return Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : DEFAULT_NO_PROGRESS_LIMIT
}

export function progressSummaryOf(collab) {
  const progress = isObject(collab?.progress) ? collab.progress : {}
  return {
    epoch: Math.max(0, Number(progress.epoch) || 0),
    staleRuns: Math.max(0, Number(progress.staleRuns) || 0),
    limit: noProgressLimitOf(collab),
    lastProgressAt: progress.lastProgressAt ?? null,
    lastProgress: progress.lastProgress ?? null,
    parkedAt: progress.parkedAt ?? null,
  }
}

export function mandatoryTask(task) {
  return Boolean(task?.required || task?.nodeId || task?.taskRole || task?.requiredOutputs?.length)
}

export function checkRequiredRevision(previous, next) {
  for (const task of previous?.tasks ?? []) {
    if (!mandatoryTask(task)) continue
    const replacement = next.tasks.find(item => item.id === task.id)
    if (!replacement || (task.nodeId && replacement.nodeId !== task.nodeId)
      || (task.taskRole && replacement.taskRole !== task.taskRole)
      || task.requiredOutputs?.some(output => !replacement.requiredOutputs?.includes(output))) {
      throw coordinationError(409, '修订不能移除必需任务或产物', { code: 'coordination.required-removal' })
    }
  }
}

export function coordinationDependencySatisfied(task) {
  return task?.status === 'succeeded' || (['stopped', 'obsolete'].includes(task?.status)
    && Boolean(textOf(task.cancellationReason) && textOf(task.cancellationImpact))
    && (!mandatoryTask(task) || (!task.nodeId && !task.taskRole && task.cancellationApproval?.taskId === task.id
      && Boolean(task.cancellationApproval.peerId))))
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isObject(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  return JSON.stringify(value === undefined ? null : value)
}

function waitHash(value) {
  return createHash('sha1').update(canonicalJson(value)).digest('hex')
}

const WAIT_TERMINAL_TASK = new Set(['succeeded', 'failed', 'stopped', 'obsolete'])

/**
 * 从持久事实确定性推导运行中互等环：计划依赖等待（未完成 blocker 的 dependsOn）与未解决回应等待（定向 question/conflict 消息）。
 * 只读取已采纳计划与未撤销消息，不解析自由文本、不推断外部等待。
 */
export function computeWaitCycles(state, collab) {
  const plan = (state.plans ?? []).find(item => item.collaborationId === collab.id && item.id === collab.currentPlanId) ?? null
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : []
  const taskById = new Map(tasks.map(task => [task.id, task]))
  const edges = []
  for (const task of tasks) {
    if (WAIT_TERMINAL_TASK.has(task.status)) continue
    for (const depId of Array.isArray(task.dependsOn) ? task.dependsOn : []) {
      const blocker = taskById.get(depId)
      if (!blocker || coordinationDependencySatisfied(blocker)) continue
      const from = task.instanceId || `task:${task.id}`
      const to = blocker.instanceId || `task:${blocker.id}`
      if (from === to) continue
      edges.push({
        from, to, reason: 'dependency',
        fromInstanceId: task.instanceId || null, toInstanceId: blocker.instanceId || null,
        fromInstanceName: task.instanceName || null, toInstanceName: blocker.instanceName || null,
        fromTaskId: task.id, toTaskId: blocker.id,
        taskId: task.id, blockerTaskId: blocker.id,
        taskTitle: task.title ?? task.id, blockerTitle: blocker.title ?? blocker.id,
        ticketId: task.ticketId || null, blockerTicketId: blocker.ticketId || null,
        fromTicketId: task.ticketId || null, toTicketId: blocker.ticketId || null,
        messageId: null,
        fromRef: {
          key: from, instanceId: task.instanceId || null, instanceName: task.instanceName || null,
          taskId: task.id, taskTitle: task.title ?? task.id, ticketId: task.ticketId || null,
        },
        toRef: {
          key: to, instanceId: blocker.instanceId || null, instanceName: blocker.instanceName || null,
          taskId: blocker.id, taskTitle: blocker.title ?? blocker.id, ticketId: blocker.ticketId || null,
        },
      })
    }
  }
  for (const message of state.messages ?? []) {
    if (message.collaborationId !== collab.id) continue
    if (message.status !== 'open' || !['question', 'conflict'].includes(message.kind)) continue
    if (!message.fromInstanceId || !message.toInstanceId || message.fromInstanceId === message.toInstanceId) continue
    if (message.withdrawnAt || message.withdrawReason) continue
    const task = message.taskId ? taskById.get(message.taskId) : null
    edges.push({
      from: message.fromInstanceId, to: message.toInstanceId, reason: 'response',
      fromInstanceId: message.fromInstanceId, toInstanceId: message.toInstanceId,
      fromInstanceName: task?.instanceName || null, toInstanceName: null,
      fromTaskId: message.taskId || null, toTaskId: null,
      taskId: message.taskId || null, blockerTaskId: null,
      taskTitle: task?.title ?? message.taskId ?? null, blockerTitle: null,
      ticketId: task?.ticketId || null, blockerTicketId: null,
      fromTicketId: task?.ticketId || null, toTicketId: null,
      messageId: message.id, messageKind: message.kind,
      messageBody: String(message.body ?? '').slice(0, 240), messageAt: message.at ?? null,
      fromRef: {
        key: message.fromInstanceId, instanceId: message.fromInstanceId, instanceName: task?.instanceName || null,
        taskId: message.taskId || null, taskTitle: task?.title ?? message.taskId ?? null, ticketId: task?.ticketId || null,
        messageId: message.id, messageKind: message.kind, messageAt: message.at ?? null,
      },
      toRef: {
        key: message.toInstanceId, instanceId: message.toInstanceId, instanceName: null,
        taskId: null, taskTitle: null, ticketId: null, messageId: message.id, messageKind: message.kind,
      },
    })
  }
  if (!edges.length) return []
  const adjacency = new Map()
  for (const edge of edges) {
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, [])
    adjacency.get(edge.from).push(edge)
  }
  for (const list of adjacency.values()) {
    list.sort((a, b) => `${a.reason}:${a.taskId ?? ''}:${a.blockerTaskId ?? ''}:${a.messageId ?? ''}`
      .localeCompare(`${b.reason}:${b.taskId ?? ''}:${b.blockerTaskId ?? ''}:${b.messageId ?? ''}`))
  }
  const nodeKeys = [...new Set(edges.flatMap(edge => [edge.from, edge.to]))].sort()
  const seen = new Set()
  const cycles = []
  const visit = (start, node, pathNodes, pathEdges, visited) => {
    if (cycles.length >= 50) return
    for (const edge of adjacency.get(node) ?? []) {
      const next = edge.to
      if (next === start) {
        const cycleNodes = pathNodes
        const rotation = cycleNodes.map((_, index) => [...cycleNodes.slice(index), ...cycleNodes.slice(0, index)].join('|'))
        const canonical = rotation.reduce((min, value) => value < min ? value : min)
        if (seen.has(canonical)) continue
        seen.add(canonical)
        const cycleEdges = [...pathEdges, edge]
        const refs = { tasks: new Set(), instances: new Set(), tickets: new Set(), messageIds: new Set() }
        for (const item of cycleEdges) {
          if (item.taskId) refs.tasks.add(item.taskId)
          if (item.blockerTaskId) refs.tasks.add(item.blockerTaskId)
          if (item.fromInstanceId) refs.instances.add(item.fromInstanceId)
          if (item.toInstanceId) refs.instances.add(item.toInstanceId)
          if (item.ticketId) refs.tickets.add(item.ticketId)
          if (item.blockerTicketId) refs.tickets.add(item.blockerTicketId)
          if (item.messageId) refs.messageIds.add(item.messageId)
        }
        const snapshotHash = waitHash({
          nodes: cycleNodes,
          edges: cycleEdges.map(item => ({ from: item.from, to: item.to, reason: item.reason,
            taskId: item.taskId ?? null, blockerTaskId: item.blockerTaskId ?? null, messageId: item.messageId ?? null })),
        })
        const nodes = cycleNodes.map(key => {
          const instanceTask = tasks.find(task => task.instanceId === key)
          const keyTask = key.startsWith('task:') ? taskById.get(key.slice(5)) : null
          const nodeTask = instanceTask ?? keyTask ?? null
          return {
            id: key,
            kind: keyTask ? 'task' : 'instance',
            instanceId: key.startsWith('task:') ? null : key,
            taskId: key.startsWith('task:') ? key.slice(5) : (instanceTask?.id ?? null),
            name: instanceTask?.instanceName || (key.startsWith('task:') ? instanceTask?.title ?? key : key),
            instanceName: instanceTask?.instanceName ?? null,
            taskTitle: nodeTask?.title ?? null,
            ticketId: nodeTask?.ticketId ?? null,
            status: nodeTask?.status ?? null,
          }
        })
        const reasons = [...new Set(cycleEdges.map(item => item.reason))].sort()
        const allowedActions = []
        const disabledReasons = {}
        const hasResponse = cycleEdges.some(item => item.reason === 'response')
        const hasDependency = cycleEdges.some(item => item.reason === 'dependency')
        const cycleTasks = [...refs.tasks].map(id => taskById.get(id)).filter(Boolean)
        if (hasResponse) allowedActions.push('cancel_wait')
        else disabledReasons.cancel_wait = 'coordination.wait.action-not-applicable'
        if (hasDependency) allowedActions.push('break_dependency')
        else disabledReasons.break_dependency = 'coordination.wait.action-not-applicable'
        const assignees = cycleTasks.filter(task => task.instanceId)
        const dependencyLocked = planDependencyCycle(tasks) !== null
        const reassignable = !dependencyLocked && assignees.some(task =>
          !['active', 'held', 'succeeded', 'failed', 'stopped', 'obsolete'].includes(task.status)
          && !task.ticketId && !mandatoryTask(task))
        if (reassignable) allowedActions.push('reassign')
        else if (!assignees.length) disabledReasons.reassign = 'coordination.wait.no-assignee'
        else if (assignees.some(task => mandatoryTask(task)
          && !['active', 'held', 'succeeded', 'failed', 'stopped', 'obsolete'].includes(task.status)
          && !task.ticketId)) disabledReasons.reassign = 'coordination.wait.required-task'
        else if (dependencyLocked) disabledReasons.reassign = 'coordination.wait.dependency-cycle-requires-break'
        else disabledReasons.reassign = 'coordination.wait.task-inflight'
        if (cycleTasks.length) allowedActions.push('terminate')
        else disabledReasons.terminate = 'coordination.wait.action-not-applicable'
        cycles.push({
          id: `WC-${snapshotHash.slice(0, 12)}`,
          snapshotHash,
          nodes, edges: cycleEdges, reasons,
          tasks: [...refs.tasks].sort(), instances: [...refs.instances].sort(),
          tickets: [...refs.tickets].sort(), messageIds: [...refs.messageIds].sort(),
          links: {
            tasks: [...refs.tasks].sort(), instances: [...refs.instances].sort(),
            tickets: [...refs.tickets].sort(), messageIds: [...refs.messageIds].sort(),
          },
          allowedActions, disabledReasons,
          detectedAt: new Date().toISOString(),
        })
        continue
      }
      if (visited.has(next)) continue
      visited.add(next)
      visit(start, next, [...pathNodes, next], [...pathEdges, edge], visited)
      visited.delete(next)
    }
  }
  for (const start of nodeKeys) {
    if (!adjacency.has(start)) continue
    visit(start, start, [start], [], new Set([start]))
  }
  return cycles.sort((a, b) => a.id.localeCompare(b.id))
}

export function normalizeDeliverables(raw) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw coordinationError(400, '交付条目无效：deliverables 必须是数组',
      { code: 'coordination.deliverable-invalid', values: { detail: 'deliverables 必须是数组' } })
  }
  const list = []
  for (const item of raw) {
    if (!isObject(item)) {
      throw coordinationError(400, '交付条目无效：条目必须为对象',
        { code: 'coordination.deliverable-invalid', values: { detail: '条目必须为对象' } })
    }
    const output = clip(textOf(item.output), 200)
    const evidenceRef = clip(textOf(item.evidenceRef), 400)
    const taskId = clip(textOf(item.taskId), 100)
    if (!taskId) {
      throw coordinationError(400, '交付条目无效：缺少 taskId',
        { code: 'coordination.deliverable-invalid', values: { detail: '缺少 taskId' } })
    }
    if (!output || !evidenceRef) {
      throw coordinationError(400, '交付条目无效：缺少 output 或 evidenceRef',
        { code: 'coordination.deliverable-invalid', values: { detail: '缺少 output 或 evidenceRef' } })
    }
    list.push({ taskId, output, evidenceRef })
    if (list.length >= 60) break
  }
  return list
}

async function evidenceProblem(stateDir, task, evidenceRef) {
  const value = textOf(evidenceRef)
  if (value.startsWith('ticket:')) {
    const ticketId = value.slice('ticket:'.length)
    if (!ticketId || ticketId !== textOf(task.ticketId)) return `证据 ${value} 不属于任务 ${task.id}`
    return ''
  }
  const owned = (Array.isArray(task.evidenceRefs) ? task.evidenceRefs : [])
    .some(entry => textOf(entry) === value)
  if (!owned) return `证据 ${value} 未记录在任务 ${task.id} 名下`
  let raw = value.startsWith('artifact:') ? value.slice('artifact:'.length) : value
  raw = raw.replace(/^artifacts\//, '')
  if (!raw || isAbsolute(raw) || raw.split(/[\\/]/).includes('..')) return `证据路径不合法：${value}`
  const root = resolve(stateDir, 'artifacts')
  const rootReal = await realpath(root).catch(() => '')
  if (!rootReal) return `证据原件不存在：${value}`
  const full = resolve(root, raw)
  const rel = relative(root, full)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return `证据路径不合法：${value}`
  const fullReal = await realpath(full).catch(() => '')
  if (!fullReal || !(fullReal === rootReal || fullReal.startsWith(rootReal + sep))) return `证据原件不存在：${value}`
  const info = await lstat(fullReal).catch(() => undefined)
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size <= 0) return `证据原件不可读或为空：${value}`
  return ''
}

async function deliverableProblem(plan, deliverables, evidenceRefs, stateDir) {
  const refs = new Set((Array.isArray(evidenceRefs) ? evidenceRefs : []).map(value => textOf(value)).filter(Boolean))
  const tasks = new Map((plan?.tasks ?? []).map(task => [task.id, task]))
  const usedBy = new Map()
  for (const item of Array.isArray(deliverables) ? deliverables : []) {
    const taskId = textOf(item?.taskId)
    const task = tasks.get(taskId)
    if (!task) return `未知任务 ${taskId || '（空）'}`
    const output = textOf(item?.output)
    if (!(task.requiredOutputs ?? []).some(entry => textOf(entry) === output)) {
      return `任务 ${task.id} 不要求产物：${output || '（空）'}`
    }
    const evidenceRef = textOf(item?.evidenceRef)
    if (!refs.has(evidenceRef)) return `证据引用不在 evidenceRefs 中：${evidenceRef || '（空）'}`
    const prior = usedBy.get(evidenceRef)
    if (prior && prior !== task.id) return `证据 ${evidenceRef} 已归属任务 ${prior}，不能跨任务复用`
    const problem = await evidenceProblem(stateDir, task, evidenceRef)
    if (problem) return problem
    usedBy.set(evidenceRef, task.id)
  }
  return ''
}

/** Required outputs a conclusion still lacks for succeeded tasks; documented cancellations substitute for them. */
export function requiredOutputsMissing(plan, deliverables = []) {
  const list = Array.isArray(deliverables) ? deliverables : []
  const missing = []
  for (const task of plan?.tasks ?? []) {
    if (['stopped', 'obsolete'].includes(task.status)) continue
    for (const output of task.requiredOutputs ?? []) {
      const wanted = textOf(output)
      if (!wanted) continue
      const found = list.some(item => textOf(item?.taskId) === task.id && textOf(item?.output) === wanted
        && textOf(item?.evidenceRef))
      if (!found) missing.push({ task: task.id, output: wanted })
    }
  }
  return missing
}

/** Fields the parent workflow node needs before it can consume the conclusion package. */
export function parentHandoffMissing(parent, document) {
  const role = textOf(parent?.taskRole)
  const nonEmpty = key => Array.isArray(document?.[key])
    ? document[key].some(item => textOf(item))
    : Boolean(textOf(document?.[key]))
  const fields = role === 'investigate' ? ['problems', 'options', 'evidenceRefs']
    : role === 'design-solution' ? ['acIds', 'risks', 'steps', 'verification', 'evidenceRefs'] : []
  return fields.filter(key => !nonEmpty(key))
}

// Check the full ledger inside the same atomic write as the decision, never the bounded UI projection.
async function closureFacts(state, collab, conclusion = null, draft = null, stateDir = '') {
  const plan = state.plans.find(item => item.id === collab.currentPlanId && item.collaborationId === collab.id)
  if (!plan || plan.status !== 'adopted') {
    throw coordinationError(409, '没有当前采纳的计划', { code: 'coordination.no-adopted-plan' })
  }
  const stale = () => coordinationError(409, '结论版本已失效，请核对当前计划后重新提交', { code: 'coordination.conclusion-stale' })
  if (plan.revision !== collab.currentPlanRevision) throw stale()
  if (conclusion && (conclusion.planId !== plan.id || conclusion.planRevision !== plan.revision
    || conclusion.id !== collab.lastConclusionId)) throw stale()
  if (collab.budget?.reservations?.some(entry => ['reserved', 'unknown'].includes(entry.state))) {
    throw coordinationError(409, '成员运行尚未核对退出', { code: 'coordination.run-held' })
  }
  const open = plan.tasks.filter(task => !['succeeded', 'stopped', 'obsolete'].includes(task.status))
  if (open.length) {
    const tasks = open.map(task => task.id).join(', ')
    throw coordinationError(409, '计划仍有未收尾任务：' + tasks, { code: 'coordination.conclusion-tasks-open', values: { tasks } })
  }
  const blocker = state.messages.find(item => item.collaborationId === collab.id
    && ['question', 'conflict'].includes(item.kind) && item.status !== 'resolved')
  if (blocker) throw coordinationError(409, '存在未解决的问题或冲突：' + blocker.id,
    { code: 'coordination.conclusion-blocked', values: { message: blocker.id } })
  const cancellations = plan.tasks.filter(task => task.status !== 'succeeded').map(task => {
    const reason = textOf(task.cancellationReason), impact = textOf(task.cancellationImpact)
    if (!coordinationDependencySatisfied(task)) throw coordinationError(409, '请补充任务取消理由和影响：' + task.id,
      { code: 'coordination.conclusion-cancellation', values: { task: task.id } })
    return { taskId: task.id, reason, impact, ...(task.cancellationApproval ? { approval: task.cancellationApproval } : {}) }
  })
  if (conclusion && JSON.stringify(conclusion.cancellations ?? []) !== JSON.stringify(cancellations)) throw stale()
  const document = conclusion ?? draft
  if (document) {
    const deliverables = Array.isArray(document.deliverables) ? document.deliverables : []
    const evidenceRefs = Array.isArray(document.evidenceRefs) ? document.evidenceRefs : []
    const invalid = await deliverableProblem(plan, deliverables, evidenceRefs, stateDir)
    if (invalid) throw coordinationError(400, `交付条目无效：${invalid}`,
      { code: 'coordination.deliverable-invalid', values: { detail: invalid } })
    const missingOutputs = requiredOutputsMissing(plan, deliverables)
    if (missingOutputs.length) {
      const outputs = missingOutputs.map(item => item.output).join(', ')
      throw coordinationError(409, `任务 ${missingOutputs[0].task} 缺少必需产物：${outputs}`,
        { code: 'coordination.conclusion-outputs-missing', values: { task: missingOutputs[0].task, outputs } })
    }
    const missingFields = parentHandoffMissing(collab.parent, document)
    if (missingFields.length) {
      const fields = missingFields.join(', ')
      throw coordinationError(409, `结论包缺少父节点交接字段：${fields}`,
        { code: 'coordination.conclusion-handoff-missing', values: { fields } })
    }
  }
  return { plan, cancellations }
}

function cycleOf(tasks) {
  const byKey = new Map(tasks.map(task => [task.key, task]))
  const visiting = new Set()
  const visited = new Set()
  const walk = key => {
    if (visiting.has(key)) return [key]
    if (visited.has(key)) return null
    visiting.add(key)
    const task = byKey.get(key)
    for (const dep of task?.dependsOnKeys ?? []) {
      if (!byKey.has(dep)) continue
      const found = walk(dep)
      if (found) return [key, ...found]
    }
    visiting.delete(key)
    visited.add(key)
    return null
  }
  for (const task of tasks) {
    const found = walk(task.key)
    if (found) return found
  }
  return null
}

/** 当前计划依赖图中的环：改派保留依赖边，存在环时新计划无法通过计划校验，只能打破依赖或终止。 */
function planDependencyCycle(tasks) {
  const byId = new Map((tasks ?? []).map(task => [task.id, task]))
  const visiting = new Set()
  const visited = new Set()
  const walk = id => {
    if (visiting.has(id)) return [id]
    if (visited.has(id)) return null
    visiting.add(id)
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dep)) continue
      const found = walk(dep)
      if (found) return [id, ...found]
    }
    visiting.delete(id)
    visited.add(id)
    return null
  }
  for (const task of tasks ?? []) {
    const found = walk(task.id)
    if (found) return found
  }
  return null
}

export class CoordinationStore {
  /** @param {{stateDir: string, log?: any, clock?: () => Date, targetOfGoal?: ((goalId: string) => string) | null, evaluateEvidence?: ((input: any, options?: {projectionOnly?: boolean}) => any) | null}} input */
  constructor({ stateDir, log = () => {}, clock = () => new Date(), targetOfGoal = null, evaluateEvidence = null }) {
    this.stateDir = stateDir
    this.file = join(stateDir, COORDINATION_FILE_NAME)
    this.log = log
    this.clock = typeof clock === 'function' ? clock : () => new Date()
    this.targetOfGoal = typeof targetOfGoal === 'function' ? targetOfGoal : () => ''
    this.evaluateEvidence = typeof evaluateEvidence === 'function' ? evaluateEvidence : null
    this.staleArchive = new StaleDecisionArchive({ stateDir })
    this.state = null
    this.loaded = false
    this.readProblem = undefined
    this.queue = serial()
    this._freshLedgers = null
    this._ledgerGeneration = 0
    this._ledgersClosed = false
    /** @type {any} */
    this.handoffPackages = null
  }

  now() {
    const value = typeof this.clock === 'function' ? this.clock() : new Date()
    const date = value instanceof Date ? value : new Date(value)
    return Number.isNaN(date.getTime()) ? new Date() : date
  }

  /** 当前契约/候选 target（由绑定工作流的宿主注入；goalId 不是 target）。 */
  _currentTargetOf(collab) {
    if (!collab?.goalId) return ''
    try {
      const value = this.targetOfGoal(collab.goalId)
      return value === undefined || value === null ? '' : String(value).trim()
    } catch { return '' }
  }

  ensureLoaded() {
    if (!this.state) throw new Error('coordination store is not loaded')
  }

  async load() {
    if (this.loaded) return this.state
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'))
      if (!isObject(parsed) || parsed.schemaVersion !== COORDINATION_FILE_VERSION
        || !Array.isArray(parsed.collaborations) || !Array.isArray(parsed.plans)) {
        throw new Error('coordination.json schema 不受支持')
      }
      this.state = { ...emptyState(), ...parsed }
      for (const key of ['collaborations', 'plans', 'events', 'suggestions', 'wakeups', 'conclusions', 'messages', 'observations']) {
        if (!Array.isArray(this.state[key])) this.state[key] = []
      }
      for (const key of ['waitDecisions', 'waitOutbox']) {
        if (parsed[key] !== undefined && !Array.isArray(parsed[key])) {
          throw new Error(`coordination.json ${key} 字段损坏`)
        }
      }
      const decisionIds = new Set()
      for (const decision of this.state.waitDecisions ?? []) {
        if (!isObject(decision) || !textOf(decision.id) || !textOf(decision.action)
          || !textOf(decision.collaborationId) || !textOf(decision.requestId) || !textOf(decision.reason)
          || !isObject(decision.operator) || !textOf(decision.operator.id)
          || !isObject(decision.cycleSnapshot)) {
          throw new Error('coordination.json waitDecisions 条目损坏')
        }
        if (decisionIds.has(decision.id)) throw new Error('coordination.json waitDecisions id 重复')
        decisionIds.add(decision.id)
      }
      const outboxKeys = new Set()
      for (const step of this.state.waitOutbox ?? []) {
        if (!isObject(step) || !textOf(step.key) || !textOf(step.decisionId) || !textOf(step.collaborationId)
          || !WAIT_OUTBOX_STATUSES.includes(step.status)) {
          throw new Error('coordination.json waitOutbox 条目损坏')
        }
        if (outboxKeys.has(step.key)) throw new Error('coordination.json waitOutbox key 重复')
        outboxKeys.add(step.key)
        if (!decisionIds.has(step.decisionId)) throw new Error('coordination.json waitOutbox 引用了不存在的决定')
      }
      this.state.waitDecisions = this.state.waitDecisions ?? []
      this.state.waitOutbox = this.state.waitOutbox ?? []
      if (!Array.isArray(this.state.invalidations)) this.state.invalidations = []
      this.state.nextCollaboration = Math.max(safeInt(parsed.nextCollaboration),
        nextFromIds(this.state.collaborations.map(item => item.id), 'C'))
      this.state.nextPlan = Math.max(safeInt(parsed.nextPlan), nextFromIds(this.state.plans.map(item => item.id), 'P'))
      this.state.nextTask = Math.max(safeInt(parsed.nextTask),
        nextFromIds(this.state.plans.flatMap(plan => (plan.tasks ?? []).map(task => task.id)), 'PT'))
      this.state.nextEvent = Math.max(safeInt(parsed.nextEvent), nextFromIds(this.state.events.map(item => item.id), 'EV'))
      this.state.nextSuggestion = Math.max(safeInt(parsed.nextSuggestion),
        nextFromIds(this.state.suggestions.map(item => item.id), 'SG'))
      this.state.nextWakeup = Math.max(safeInt(parsed.nextWakeup), nextFromIds(this.state.wakeups.map(item => item.id), 'WK'))
      this.state.nextConclusion = Math.max(safeInt(parsed.nextConclusion),
        nextFromIds(this.state.conclusions.map(item => item.id), 'CN'))
      this.state.nextMessage = Math.max(safeInt(parsed.nextMessage), nextFromIds(this.state.messages.map(item => item.id), 'M'))
      this.state.nextWaitDecision = Math.max(safeInt(parsed.nextWaitDecision),
        nextFromIds(this.state.waitDecisions.map(item => item.id), 'WD'))
      for (const key of ['planDecisions', 'planReceipts', 'planReplyAudit']) {
        if (!Array.isArray(this.state[key])) this.state[key] = []
      }
      this.state.nextPlanDecision = Math.max(safeInt(parsed.nextPlanDecision),
        nextFromIds(this.state.planDecisions.map(item => item.id), 'PD'))
      this.state.nextPlanReceipt = Math.max(safeInt(parsed.nextPlanReceipt),
        nextFromIds(this.state.planReceipts.map(item => item.id), 'PR'))
      this.state.nextPlanAudit = Math.max(safeInt(parsed.nextPlanAudit),
        nextFromIds(this.state.planReplyAudit.map(item => item.id), 'PA'))
      this.readProblem = undefined
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.state = emptyState()
        this.readProblem = undefined
      } else {
        this.state = emptyState()
        this.readProblem = `协同台账不可读：${error instanceof Error ? error.message : String(error)}`
      }
    }
    this.loaded = true
    return this.state
  }

  async save() {
    this.ensureLoaded()
    const tmp = join(this.stateDir, `.coordination-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`)
    try {
      await writeFileDurable(tmp, `${JSON.stringify(this.state, undefined, 2)}\n`, { mode: 0o600 })
      await renameDurable(tmp, this.file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }

  async atomic(mutate) {
    this.ensureLoaded()
    if (this.readProblem) throw coordinationError(503, `协同台账损坏：${this.readProblem}`, { code: 'coordination.store-corrupt' })
    return this.queue(async () => {
      if (this.readProblem) throw coordinationError(503, `协同台账损坏：${this.readProblem}`, { code: 'coordination.store-corrupt' })
      const before = JSON.stringify(this.state)
      try {
        const result = await mutate(this.state)
        await this.save()
        this._ledgerGeneration += 1
        this._freshLedgers = null
        return result
      } catch (error) {
        this.state = JSON.parse(before)
        this._ledgerGeneration += 1
        this._freshLedgers = null
        throw error
      }
    })
  }

  _requireCollaboration(state, id) {
    const collab = state.collaborations.find(item => item.id === id)
    if (!collab) throw coordinationError(404, `未知协同：${id}`, { code: 'coordination.collaboration-unknown', values: { id: String(id ?? '') } })
    return collab
  }

  _planOf(state, collabId, planId) {
    const plan = state.plans.find(item => item.id === planId && item.collaborationId === collabId)
    if (!plan) throw coordinationError(404, `未知计划：${planId}`, { code: 'coordination.plan-unknown', values: { id: String(planId ?? '') } })
    return plan
  }

  _event(state, collabId, kind, payload = {}, extra = {}) {
    const at = new Date().toISOString()
    const mergeKey = textOf(extra.mergeKey)
    if (mergeKey) {
      const existing = state.events.find(event => event.collaborationId === collabId && event.status === 'pending'
        && event.kind === kind && event.mergeKey === mergeKey)
      if (existing) {
        existing.occurrences = Number(existing.occurrences ?? 1) + 1
        existing.payloads = [...(existing.payloads ?? [existing.payload]), payload].slice(-12)
        existing.updatedAt = at
        return existing
      }
    }
    const id = nextId('EV', state.nextEvent)
    state.nextEvent += 1
    const event = {
      id, collaborationId: collabId, kind, payload, payloads: [payload], mergeKey: mergeKey || undefined,
      status: extra.pending === true ? 'pending' : 'done', occurrences: 1, source: extra.source ?? null,
      createdAt: at, updatedAt: at,
    }
    state.events.push(event)
    return event
  }

    _closeObservationPrompt(state, collab, planId, reason, at) {
    const observation = (state.observations ?? []).find(item => item.goalId === collab.goalId && item.changeClass === 'ordinary')
    const prompt = observation?.prompt
    if (!prompt) return
    if (planId && prompt.planId !== planId) return
    if (prompt.closedAt) return
    prompt.closedAt = at
    prompt.closedReason = reason
    observation.updatedAt = at
  }

  async updateObservationPrompt(collabId, promptId, action, { actor = null } = {}) {
    this.ensureLoaded()
    if (action !== 'read' && action !== 'ignore') {
      throw coordinationError(400, `未知观察提示动作：${action}`, { code: 'coordination.observation-action-invalid', values: { action: String(action ?? '') } })
    }
    const nowDate = this.now()
    const at = nowDate.toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      const observation = (state.observations ?? []).find(item => item.goalId === collab.goalId && item.changeClass === 'ordinary')
      const prompt = observation?.prompt
      if (!prompt || prompt.id !== promptId) {
        throw coordinationError(404, `未知观察提示：${promptId}`, { code: 'coordination.observation-unknown', values: { id: String(promptId ?? '') } })
      }
      if (prompt.closedAt) {
        throw coordinationError(409, '观察提示已失效', { code: 'coordination.observation-closed', values: { id: prompt.id } })
      }
      const created = Date.parse(prompt.createdAt ?? '')
      if (prompt.status === 'prompted' && Number.isFinite(created) && nowDate.getTime() - created >= OBSERVATION_TIMEOUT_MS) {
        prompt.status = 'timedOut'
        prompt.timedOutAt = new Date(created + OBSERVATION_TIMEOUT_MS).toISOString()
        observation.updatedAt = at
      }
      const target = action === 'read' ? 'read' : 'ignored'
      if (prompt.status !== target) {
        prompt.status = target
        if (action === 'read') prompt.readAt = at
        else prompt.ignoredAt = at
        observation.updatedAt = at
      }
      return observation
    })
  }

  _settlePendingEvents(state, collabId, at) {
    for (const event of state.events) {
      if (event.collaborationId === collabId && event.status === 'pending') {
        event.status = 'done'
        event.updatedAt = at
      }
    }
  }

  /** Only an adopted plan change, a finished task or a resolved blocker resets the no-progress window. */
  _bumpProgress(state, collab, kind, at) {
    const progress = collab.progress = isObject(collab.progress) ? collab.progress : {}
    progress.epoch = Math.max(0, Number(progress.epoch) || 0) + 1
    progress.staleRuns = 0
    progress.lastProgressAt = at
    progress.lastProgress = kind
    progress.updatedAt = at
    delete progress.parkedAt
    return progress
  }

  _visible(state, collab) {
    const rawMessages = state.messages.filter(item => item.collaborationId === collab.id)
      .filter((item, index, rows) => index >= rows.length - 200 || item.status === 'open')
    const seen = new Set()
    const messages = []
    for (const item of rawMessages.slice().sort((a, b) => Number(a.seq) - Number(b.seq))) {
      if (seen.has(item.seq)) continue
      seen.add(item.seq)
      const receipts = Array.isArray(item.receipts)
        ? item.receipts.map(receipt => normalizeReceipt(receipt, item.toInstanceId))
        : (item.toInstanceId ? [normalizeReceipt({ instanceId: item.toInstanceId }, item.toInstanceId)] : [])
      messages.push({ ...item, receipts })
    }
    const seqs = messages.map(item => Number(item.seq)).filter(Number.isInteger)
    const messageGaps = seqs.length ? computeMissingRanges(seqs, Math.min(...seqs), Math.max(...seqs)) : []
    const currentPlan = state.plans.find(plan => plan.collaborationId === collab.id && plan.id === collab.currentPlanId)
      ?? state.plans.find(plan => plan.id === collab.currentPlanId) ?? null
    const currentTarget = this._currentTargetOf(collab)
    const projectConclusion = item => {
      const derived = deriveClaims(item.claims, this.stateDir)
      const stored = isObject(item.evaluation) ? item.evaluation : null
      const storedLedger = stored ? { outcome: stored.ledger?.outcome ?? 'unverified', acs: stored.acs ?? [],
        ...(stored.ledger?.reason ? { reason: stored.ledger.reason } : {}),
        ...(stored.ledger?.goalId ? { goalId: stored.ledger.goalId } : stored.goalId ? { goalId: stored.goalId } : {}),
        ...(stored.ledger?.planId ? { planId: stored.ledger.planId } : {}),
        ...(stored.ledger?.planRevision !== undefined ? { planRevision: stored.ledger.planRevision } : {}),
        ...(stored.ledger?.target ? { target: stored.ledger.target } : {}) } : null
      const currentPlanId = currentPlan?.id ?? item.planId
      const currentRevision = currentPlan ? Number(currentPlan.revision) : item.planRevision
      const expected = { goalId: collab.goalId, planId: currentPlanId, planRevision: currentRevision, target: currentTarget }
      let freshLedger = this._ledgersClosed
        ? { ...expected, outcome: 'blocked', reason: 'engine-disposed', acs: [] }
        : this._freshLedgers?.get(collab.id) ?? null
      if (!freshLedger && typeof this.evaluateEvidence === 'function') {
        try {
          const candidate = this.evaluateEvidence({ ...expected, collaborationId: collab.id }, { projectionOnly: true })
          if (candidate && typeof candidate.then === 'function') {
            // 兼容未实现同步投影选项的外部求值器，禁止悬空拒绝。
            void Promise.resolve(candidate).catch(error => this.log('warn', String(error)))
          } else freshLedger = isObject(candidate) ? candidate : null
        } catch (error) {
          freshLedger = { outcome: 'blocked', reason: error instanceof Error ? error.message : String(error), acs: [], ...expected }
        }
      }
      const ledger = freshLedger ?? storedLedger
      const evaluation = evaluateConsensus({ claims: derived, stateDir: this.stateDir, ledger,
        goalId: collab.goalId, planId: currentPlanId, planRevision: currentRevision, target: currentTarget })
      return {
        ...item,
        ...(Array.isArray(item.claims) ? { claims: derived } : {}),
        ...(evaluation ? { evaluation } : {}),
      }
    }
    const projectMessage = item => storedMessageView(this.stateDir, item)
    return {
      ...collab,
      plans: state.plans.filter(plan => plan.collaborationId === collab.id).sort((a, b) => a.revision - b.revision),
      events: state.events.filter(event => event.collaborationId === collab.id).slice(-100),
      suggestions: state.suggestions.filter(item => item.collaborationId === collab.id),
      wakeups: state.wakeups.filter(item => item.collaborationId === collab.id).slice(-50),
      target: currentTarget,
      conclusions: state.conclusions.filter(item => item.collaborationId === collab.id).slice(-20).map(projectConclusion),
      messages: messages.map(projectMessage),
      messageGaps,
      waitCycles: collab.status === 'closed' ? [] : computeWaitCycles(state, collab),
      waitDecisions: (state.waitDecisions ?? []).filter(item => item.collaborationId === collab.id).slice(-20),
      waitOutbox: (state.waitOutbox ?? []).filter(item => item.collaborationId === collab.id).slice(-60),
      planDecisions: (state.planDecisions ?? []).filter(item => item.collaborationId === collab.id),
      planReceipts: (state.planReceipts ?? []).filter(item => item.collaborationId === collab.id),
      planReplyAudit: (state.planReplyAudit ?? []).filter(item => item.collaborationId === collab.id).slice(-200),
      invalidations: (state.invalidations ?? []).filter(item => item.collaborationId === collab.id || item.goalId === collab.goalId),
      observation: (state.observations ?? []).find(item => item.goalId === collab.goalId && item.changeClass === 'ordinary') ?? null,
    }
  }

  allState() { this.ensureLoaded(); return this.state }
  get planReplyAudit() { this.ensureLoaded(); return this.state.planReplyAudit }
  collaborations() { this.ensureLoaded(); this._requireReadable(); return this.state.collaborations.slice() }
  _requireReadable() {
    if (this.readProblem) throw coordinationError(503, `协同台账损坏：${this.readProblem}`, { code: 'coordination.store-corrupt' })
  }
  collaborationView(id) {
    this.ensureLoaded()
    this._requireReadable()
    const state = this.state
    return this._visible(state, this._requireCollaboration(state, id))
  }
  listViews(goalId) {
    this.ensureLoaded()
    const list = this.state.collaborations
      .filter(item => !goalId || item.goalId === goalId)
      .map(item => this._visible(this.state, item))
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    return list
  }
  closeLedgers() {
    this._ledgersClosed = true
    this._ledgerGeneration++
    this._freshLedgers = null
  }

  /** Re-evaluate every collaboration's conclusion consensus against the independent verification ledger. */
  async refreshLedgers(goalId = '') {
    if (this._ledgersClosed) return
    this.ensureLoaded()
    this._requireReadable()
    const generation = this._ledgerGeneration
    const list = this.state.collaborations.filter(item => !goalId || item.goalId === goalId)
    const map = new Map()
    for (const collab of list) {
      if (generation !== this._ledgerGeneration) return
      const currentPlan = this.state.plans.find(plan => plan.collaborationId === collab.id && plan.id === collab.currentPlanId)
        ?? this.state.plans.find(plan => plan.id === collab.currentPlanId) ?? null
      const target = this._currentTargetOf(collab)
      const expected = { goalId: collab.goalId, planId: textOf(currentPlan?.id), planRevision: Number(currentPlan?.revision ?? 0), target }
      let ledger
      if (typeof this.evaluateEvidence !== 'function') {
        ledger = { outcome: 'unverified', reason: 'evaluation-unavailable', acs: [], ...expected }
      } else {
        try {
          const raw = await this.evaluateEvidence({ ...expected, collaborationId: collab.id })
          ledger = isObject(raw) ? raw : { outcome: 'unverified', reason: 'evaluation-invalid', acs: [], ...expected }
        } catch (error) {
          ledger = { outcome: 'blocked', reason: error instanceof Error ? error.message : String(error), acs: [], ...expected }
        }
      }
      map.set(collab.id, ledger)
    }
    if (generation === this._ledgerGeneration) this._freshLedgers = map
    return map
  }
  activeForGoal(goalId) {
    this.ensureLoaded()
    return this.state.collaborations.find(item => item.goalId === goalId
      && ['preparing', 'active', 'paused'].includes(item.status)) ?? null
  }

  async createCollaboration(input = {}, { actor = null } = {}) {
    this.ensureLoaded()
    const goalId = textOf(input.goalId)
    if (!goalId) throw coordinationError(400, '协同必须归属一个目标', { code: 'coordination.goal-required' })
    const title = clip(textOf(input.title) || textOf(input.objective) || goalId, LIMITS.title)
    const objective = clip(textOf(input.objective), LIMITS.objective)
    const at = new Date().toISOString()
    return this.atomic(state => {
      if (state.collaborations.some(item => item.goalId === goalId && ['preparing', 'active', 'paused'].includes(item.status))) {
        throw coordinationError(409, `目标 ${goalId} 已有进行中的协同：同一目标同时只能有一个活跃协同`,
          { code: 'coordination.goal-busy', values: { goal: goalId } })
      }
      const id = nextId('C', state.nextCollaboration)
      state.nextCollaboration += 1
      const parentNodeId = clip(textOf(input.parent?.nodeId ?? input.parentNodeId), 200)
      const parentTaskRole = clip(textOf(input.parent?.taskRole ?? input.parentTaskRole), 100)
      const collaboration = {
        id, goalId, title, objective,
        ...(parentNodeId ? { parent: { nodeId: parentNodeId, ...(input.parent?.helpKey ? {helpKey:input.parent.helpKey} : {}), ...(parentTaskRole ? { taskRole: parentTaskRole } : {}) } } : {}),
        status: 'preparing',
        coordinatorInstanceId: null,
        coordinatorUnavailable: false,
        coordinatorNote: '',
        policy: normalizePolicy(input.policy),
        budget: normalizeBudget(input.budget),
        currentPlanId: '',
        currentPlanRevision: 0,
        createdAt: at,
        updatedAt: at,
        createdBy: actor ?? null,
      }
      state.collaborations.push(collaboration)
      this._event(state, id, 'collaboration.created', { goalId, title }, { source: actor?.id ?? 'local-operator' })
      return collaboration
    })
  }

  async attachCoordinator(collabId, instanceId, { actor = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      collab.coordinatorInstanceId = String(instanceId)
      collab.coordinatorUnavailable = false
      collab.updatedAt = at
      this._event(state, collabId, 'coordinator.assigned', { instanceId: String(instanceId) }, { source: actor?.id ?? 'local-operator' })
      return collab
    })
  }

  async setCoordinatorUnavailable(collabId, { unavailable = true, reason = '', actor = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
      collab.coordinatorUnavailable = unavailable === true
      collab.coordinatorNote = clip(textOf(reason), LIMITS.reason)
      collab.updatedAt = at
      this._event(state, collabId, unavailable ? 'coordinator.unavailable' : 'coordinator.available',
        { reason: collab.coordinatorNote }, { source: actor?.id ?? 'local-operator' })
      return collab
    })
  }

  async replaceCoordinator(collabId, instanceId, { handoff = null, reason = '', actor = null, requestKey = null, requestDigest = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      const ref = handoff?.packageRef
      if (ref) {
        if (!ref.packageId || !ref.digest) {
          throw coordinationError(400, '协调者交接包引用不完整', { code: 'handoff.missing-field',
            values: { field: !ref.packageId ? 'packageId' : 'digest', errors: [!ref.packageId ? 'packageId' : 'digest'] } })
        }
        if (this.handoffPackages) {
          const pkg = this.handoffPackages.get(ref.packageId)
          if (!pkg) throw coordinationError(409, `交接包不存在：${ref.packageId}`, { code: 'handoff.not-found', values: { packageId: ref.packageId } })
          verifyHandoffPackage(pkg)
          if (pkg.digest !== ref.digest) throw coordinationError(409, '交接包摘要不符', { code: 'handoff.digest-mismatch', values: { field: 'digest' } })
          if (String(pkg.toInstanceId) !== String(instanceId)) {
            throw coordinationError(409, '交接包不属于继任协调者', { code: 'handoff.identity-mismatch',
              values: { field: 'toInstanceId', expected: pkg.toInstanceId, actual: String(instanceId) } })
          }
          if (pkg.collaborationId && String(pkg.collaborationId) !== String(collabId)) {
            throw coordinationError(409, '交接包绑定到其他协同', { code: 'handoff.identity-mismatch',
              values: { field: 'collaborationId', expected: pkg.collaborationId, actual: String(collabId) } })
          }
        }
      }
      const previous = collab.coordinatorInstanceId
      collab.coordinatorInstanceId = String(instanceId)
      collab.coordinatorUnavailable = false
      collab.coordinatorNote = ''
      collab.coordinatorHandoff = handoff ?? collab.coordinatorHandoff ?? null
      if (requestKey) {
        collab.replaceRequestKey = String(requestKey)
        collab.replaceRequestDigest = requestDigest ?? null
      }
      collab.updatedAt = at
      this._event(state, collabId, 'coordinator.replaced', { previous, instanceId: String(instanceId),
        reason: clip(textOf(reason), LIMITS.reason) }, { source: actor?.id ?? 'local-operator' })
      return collab
    })
  }

  /** @param {any} [options] */
  async setPolicy(collabId, options = {}) {
    const { autoAdopt, autoWake, autoRun, autoDispatch, autoAcceptConclusion, autoStart, actor = null } = options ?? {}
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
      if (autoAdopt !== undefined) {
        const list = Array.isArray(autoAdopt) ? autoAdopt.map(value => String(value)) : []
        const unknown = list.find(value => !AUTO_ADOPT_CATEGORIES.includes(value))
        if (unknown) throw coordinationError(400, `不支持自动采用类别：${unknown}`, { code: 'coordination.policy-invalid', values: { value: unknown } })
      }
      collab.policy = normalizePolicy({ ...collab.policy,
        ...(autoAdopt !== undefined ? { autoAdopt } : {}),
        ...(autoWake !== undefined ? { autoWake } : {}),
        ...(autoRun !== undefined ? { autoRun } : {}),
        ...(autoDispatch !== undefined ? { autoDispatch } : {}),
        ...(autoAcceptConclusion !== undefined ? { autoAcceptConclusion } : {}),
        ...(autoStart !== undefined ? { autoStart } : {}) })
      collab.updatedAt = at
      this._event(state, collabId, 'policy.updated', { policy: collab.policy }, { source: actor?.id ?? 'local-operator' })
      return collab
    })
  }

  /** @param {any} [options] */
  async setStatus(collabId, options = {}) {
    const { status, note = '', actor = null } = options ?? {}
    this.ensureLoaded()
    if (!['preparing', 'active', 'paused', 'closed'].includes(status)) {
      throw coordinationError(400, `未知协同状态：${status}`, { code: 'coordination.status-invalid', values: { status: String(status ?? '') } })
    }
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.status === 'closed' && status !== 'closed') {
        throw coordinationError(409, '协同已关闭，不能重新打开', { code: 'coordination.closed' })
      }
      if (status === 'closed' && collab.status !== 'closed' && collab.currentPlanId) {
        throw coordinationError(409, '已有计划的协同须通过结论包关闭', { code: 'coordination.conclusion-required' })
      }
      collab.status = status
      collab.updatedAt = at
      if (status === 'active' && collab.pausedBy === 'no-progress') {
        // An explicit resume re-arms the streak; only a deliberate operator action clears a no-progress park.
        delete collab.pausedBy
        if (isObject(collab.progress)) {
          collab.progress.staleRuns = 0
          delete collab.progress.parkedAt
          collab.progress.updatedAt = at
        }
        this._event(state, collabId, 'collaboration.no-progress-reset', { reason: clip(textOf(note), LIMITS.reason) },
          { source: actor?.id ?? 'local-operator' })
      } else if (status === 'active') {
        delete collab.pausedBy
      }
      if (status === 'closed') {
        collab.closedAt = at
        this._settlePendingEvents(state, collabId, at)
        this._closeObservationPrompt(state, collab, null, 'collaboration-closed', at)
      }
      this._event(state, collabId, `collaboration.${status}`, { note: clip(textOf(note), LIMITS.note) },
        { source: actor?.id ?? 'local-operator' })
      return collab
    })
  }

  /**
   * D-07: close a collaboration as part of deleting its goal. Unlike {@link setStatus} this does not require a
   * conclusion: unfinished tasks are stopped with the cancellation reason recorded, pending events settled, and the
   * collaboration closed. Idempotent for an already-closed collaboration.
   * @param {string} collabId @param {{reason?: string, actor?: any, mirrorPlan?: string}} [options]
   */
  async closeForGoal(collabId, { reason = '目标已删除', actor = null, mirrorPlan = '' } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.status === 'closed') return { ...collab, stoppedTasks: [] }
      const cleanReason = clip(String(reason ?? '').trim() || '目标已删除', LIMITS.note)
      const plan = state.plans.find(item => item.id === collab.currentPlanId)
      if (mirrorPlan && (!plan || plan.id!==mirrorPlan || collab.parent || collab.status!=='active'
        || plan.tasks.some(t=>t.status!=='succeeded') || state.messages.some(m=>m.collaborationId===collabId && m.status==='open' && ['question','conflict'].includes(m.kind)))) throw Error('协同发生变化')
      const stoppedTasks = []
      for (const task of (plan?.tasks ?? [])) {
        if (['succeeded', 'stopped', 'obsolete'].includes(String(task.status ?? ''))) continue
        task.status = 'stopped'
        task.cancellationReason = cleanReason
        task.cancellationImpact = '目标已删除，级联停止任务'
        task.updatedAt = at
        stoppedTasks.push(task.id)
        this._event(state, collabId, 'task.updated', { taskId: task.id, status: 'stopped' },
          { source: actor?.id ?? 'local-operator', mergeKey: `task:${task.id}` })
      }
      collab.status = 'closed'
      collab.closedAt = at
      collab.updatedAt = at
      collab.closeReason = cleanReason
      this._settlePendingEvents(state, collabId, at)
      this._closeObservationPrompt(state, collab, null, 'collaboration-closed', at)
      this._event(state, collabId, 'collaboration.closed', { note: cleanReason },
        { source: actor?.id ?? 'local-operator' })
      return { ...collab, stoppedTasks }
    })
  }

  /** @param {{actor?: any, auto?: boolean}} [options] */
  async beginAdoption(collabId, planId, options = {}) {
    this.ensureLoaded()
    const { actor = null, auto = false } = options ?? {}
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
      const plan = this._planOf(state, collabId, planId)
      if (plan.status !== 'proposed') {
        throw coordinationError(409, `计划当前为 ${plan.status}，不能开始采纳`, { code: 'coordination.plan-not-proposed', values: { status: plan.status } })
      }
      if (collab.adoption?.planId && collab.adoption.planId !== planId) {
        throw coordinationError(409, `计划 ${collab.adoption.planId} 正在采纳中：先完成或拒绝该计划`,
          { code: 'coordination.adoption-in-progress', values: { plan: collab.adoption.planId } })
      }
      collab.adoption = { planId, startedAt: at, auto: auto === true, actor: actor?.id ?? null }
      collab.updatedAt = at
      return collab
    })
  }

  /** @param {{reason?: string, actor?: any}} [options] */
  async clearAdoption(collabId, options = {}) {
    this.ensureLoaded()
    const { reason = '', actor = null } = options ?? {}
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.adoption) {
        delete collab.adoption
        collab.updatedAt = at
        this._event(state, collabId, 'plan.adoption-cleared', { reason: clip(textOf(reason), LIMITS.reason) },
          { source: actor?.id ?? 'local-operator' })
      }
      return collab
    })
  }

  // Persist run identity and instance occupancy before calling any backend.
  async reserveRun(collabId, id, kind, instanceId = '', options = {}) {
    if (!textOf(id)) throw coordinationError(400, '缺少运行身份', { code: 'coordination.run-invalid' })
    const attemptId = textOf(options?.attemptId)
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (!['active', 'preparing'].includes(collab.status)) throw coordinationError(409, '协同不可运行', { code: 'coordination.execution-unavailable' })
      const budget = collab.budget ??= {}
      const entries = budget.reservations ??= []
      if (entries.some(item => item.id === id)) throw coordinationError(409, '重复的运行预留', { code: 'coordination.run-duplicate' })
      checkCoordinationBudget(budget)
      const active = entries.filter(item => item.state === 'reserved')
      if (instanceId && active.some(item => item.instanceId === instanceId)) {
        throw coordinationError(409, '已有在飞运行占用实例', { code: 'coordination.run-held' })
      }
      const entry = { id, kind, instanceId, state: 'reserved', at: new Date().toISOString(),
        ...(attemptId ? { attemptId } : {}) }
      entries.push(entry)
      budget.usedRuns = (budget.usedRuns ?? 0) + 1
      return entry
    })
  }

  /**
   * A Host reload cannot prove whether a reserved run started. Keep every reservation occupied as `unknown` instead of
   * releasing it; the operator reconciles or waives it explicitly. Idempotent: already-unknown entries are untouched.
   * @param {{ reason?: string, actor?: any }} [options]
   */
  async reconcileReservedRuns({ reason = 'host-restarted', actor = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const reconciled = []
      for (const collab of state.collaborations) {
        const entries = Array.isArray(collab.budget?.reservations) ? collab.budget.reservations : []
        for (const entry of entries) {
          if (!entry || entry.state !== 'reserved') continue
          Object.assign(entry, { state: 'unknown', usageReported: false, settledAt: at, reconciledAt: at,
            reconcileReason: clip(textOf(reason), LIMITS.reason) })
          this._event(state, collab.id, 'coordination.run-reconciled', {
            reservationId: entry.id, kind: entry.kind ?? null, instanceId: entry.instanceId ?? null,
            reason: clip(textOf(reason), LIMITS.reason), outcome: 'unknown',
          }, { source: actor?.id ?? 'system' })
          collab.updatedAt = at
          reconciled.push({ collaborationId: collab.id, goalId: collab.goalId, id: entry.id,
            instanceId: entry.instanceId ?? null, attemptId: entry.attemptId ?? null })
        }
      }
      return reconciled
    })
  }

  progressEpoch(collabId) {
    this.ensureLoaded()
    const collab = this._requireCollaboration(this.state, collabId)
    return Math.max(0, Number(collab.progress?.epoch) || 0)
  }

  progressOf(collabId) {
    this.ensureLoaded()
    return progressSummaryOf(this._requireCollaboration(this.state, collabId))
  }

  /**
   * Account for one finished execution window. If the ledger recorded real progress since `beforeEpoch`, the streak is
   * reset; otherwise it grows and parks the collaboration when it reaches the configured threshold.
   * @param {string} collabId
   * @param {{ runId?: string, kind?: string, beforeEpoch?: number, limit?: number }} [input]
   */
  async noteRunOutcome(collabId, { runId = '', kind = '', beforeEpoch = 0, limit = undefined } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (!['active', 'preparing'].includes(collab.status)) {
        return { skipped: collab.status, progressed: false, staleRuns: Number(collab.progress?.staleRuns) || 0, parked: false }
      }
      const progress = collab.progress = isObject(collab.progress) ? collab.progress : {}
      const currentEpoch = Math.max(0, Number(progress.epoch) || 0)
      if (currentEpoch > Math.max(0, Number(beforeEpoch) || 0)) {
        progress.staleRuns = 0
        progress.updatedAt = at
        return { progressed: true, staleRuns: 0, parked: false, epoch: currentEpoch }
      }
      const staleRuns = Math.max(0, Number(progress.staleRuns) || 0) + 1
      const threshold = Number.isFinite(Number(limit)) && Number(limit) >= 1
        ? Math.floor(Number(limit)) : noProgressLimitOf(collab)
      progress.staleRuns = staleRuns
      progress.lastRunAt = at
      progress.lastRun = { runId: clip(textOf(runId), 200), kind: clip(textOf(kind), 100) }
      progress.updatedAt = at
      let parked = false
      if (staleRuns >= threshold) {
        parked = true
        collab.status = 'paused'
        collab.pausedBy = 'no-progress'
        progress.parkedAt = at
        collab.updatedAt = at
        this._event(state, collabId, 'collaboration.no-progress', {
          count: staleRuns, limit: threshold, runId: clip(textOf(runId), 200), kind: clip(textOf(kind), 100),
        }, { source: 'no-progress', mergeKey: `no-progress:${collabId}:${progress.epoch ?? 0}` })
      }
      return { progressed: false, staleRuns, limit: threshold, parked, epoch: currentEpoch }
    })
  }

  async settleRun(collabId, id, outcome, tokens = undefined) {
    return this.atomic(state => {
      const budget = this._requireCollaboration(state, collabId).budget
      const entry = budget.reservations?.find(item => item.id === id)
      const amount = Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : null
      const invalid = () => coordinationError(409, '运行结算冲突', { code: 'coordination.run-invalid' })
      if (!entry || !['consumed', 'unknown', 'released'].includes(outcome)) throw invalid()
      if (entry.state !== 'reserved') {
        if (entry.state === outcome && entry.tokens === amount) return entry
        throw invalid()
      }
      if (outcome === 'released') {
        if (amount !== null) throw invalid()
        budget.usedRuns -= 1
      } else if (amount !== null) budget.usedTokens = (budget.usedTokens ?? 0) + amount
      Object.assign(entry, { state: outcome, tokens: amount, settledAt: new Date().toISOString() })
      return entry
    })
  }

  async recordBudgetUsage(collabId, { tokens = 0, runs = 0, actor = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      const budget = isObject(collab.budget) ? collab.budget : {}
      const usedTokens = Math.max(0, Number(budget.usedTokens) || 0) + Math.max(0, Math.floor(Number(tokens) || 0))
      const usedRuns = Math.max(0, Number(budget.usedRuns) || 0) + Math.max(0, Math.floor(Number(runs) || 0))
      collab.budget = { ...budget, usedTokens, usedRuns }
      collab.updatedAt = at
      return collab
    })
  }

  async proposePlan(collabId, input = {}, { actor = null, observationThreshold = undefined, skipObservation = false } = {}) {
    this.ensureLoaded()
    const tasksInput = Array.isArray(input.tasks) ? input.tasks : []
    if (!tasksInput.length) throw coordinationError(400, '计划至少要有一个任务', { code: 'coordination.plan-empty' })
    if (tasksInput.length > LIMITS.tasks) {
      throw coordinationError(400, `计划任务过多（最多 ${LIMITS.tasks} 个）`, { code: 'coordination.plan-too-many', values: { max: LIMITS.tasks } })
    }
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.status === 'closed') throw coordinationError(409, '协同已关闭，不能提出计划', { code: 'coordination.closed' })
      if (collab.status === 'paused') throw coordinationError(409, '协同已暂停：恢复后才能提出新计划', { code: 'coordination.paused' })
      if (collab.adoption?.planId) {
        throw coordinationError(409, `计划 ${collab.adoption.planId} 正在采纳中：先完成或拒绝该计划`,
          { code: 'coordination.adoption-in-progress', values: { plan: collab.adoption.planId } })
      }
      if (collab.coordinatorUnavailable && input.bypassUnavailable !== true) {
        throw coordinationError(409, '协调者当前不可用：需要协调判断的新安排先等待替换或恢复协调者', { code: 'coordination.coordinator-unavailable' })
      }
      const keys = new Set()
      const normalized = tasksInput.map((task, index) => {
        const key = textOf(task?.key) || `t${index + 1}`
        if (keys.has(key)) throw coordinationError(400, `任务 key 重复：${key}`, { code: 'coordination.task-key-duplicate', values: { key } })
        keys.add(key)
        const title = textOf(task?.title)
        if (!title) throw coordinationError(400, `第 ${index + 1} 个任务缺少标题`, { code: 'coordination.task-title-required', values: { index: String(index + 1) } })
        return {
          key,
          ...(textOf(task?.id) ? { existingId: textOf(task.id) } : {}),
          title: clip(title, LIMITS.taskTitle),
          description: clip(textOf(task?.description), LIMITS.taskDescription),
          roleId: textOf(task?.roleId) || textOf(task?.proposedInstance?.roleId),
          roleVersion: task?.roleVersion === undefined || task?.roleVersion === null || task?.roleVersion === '' ? null : Number(task.roleVersion),
          assigneeInstanceId: textOf(task?.assigneeInstanceId) || null,
          proposedInstance: isObject(task?.proposedInstance) ? task.proposedInstance : null,
          dependsOnKeys: Array.isArray(task?.dependsOn) ? [...new Set(task.dependsOn.map(dep => textOf(dep)).filter(Boolean))] : [],
          required: task?.required === true, requiredOutputs: listOf(task?.requiredOutputs),
          kind: textOf(task?.kind) || 'task',
          inputVersion: clip(textOf(task?.inputVersion), 200),
          priority: Number.isFinite(Number(task?.priority)) ? Number(task.priority) : 0,
          nodeId: clip(textOf(task?.nodeId), 200),
          taskRole: clip(textOf(task?.taskRole), 100),
          status: 'planned',
        }
      })
      const existingIdToKey = new Map(normalized.filter(task => task.existingId).map(task => [task.existingId, task.key]))
      for (const task of normalized) {
        task.dependsOnKeys = task.dependsOnKeys.map(dep => existingIdToKey.get(dep) ?? dep)
        for (const dep of task.dependsOnKeys) {
          if (dep === task.key) throw coordinationError(400, `任务 ${task.key} 不能依赖自身`, { code: 'coordination.task-self-dependency', values: { task: task.key } })
          if (!keys.has(dep)) throw coordinationError(400, `任务 ${task.key} 依赖不存在的任务 ${dep}`,
            { code: 'coordination.task-dependency-missing', values: { task: task.key, dep } })
        }
      }
      const cycle = cycleOf(normalized)
      if (cycle) throw coordinationError(400, `计划依赖成环：${cycle.join(' → ')}`, { code: 'coordination.plan-cycle', values: { cycle: cycle.join(' -> ') } })
      const previous = collab.currentPlanId ? state.plans.find(plan => plan.id === collab.currentPlanId) : null
      const maxRevision = state.plans.filter(plan => plan.collaborationId === collabId)
        .reduce((max, plan) => Math.max(max, Number(plan.revision ?? 1)), 0)
      const revision = maxRevision + 1
      const id = nextId('P', state.nextPlan)
      state.nextPlan += 1
      const previousById = new Map((previous?.tasks ?? []).map(task => [task.id, task]))
      const tasks = normalized.map(task => {
        const existing = task.existingId ? previousById.get(task.existingId) : null
        const taskId = existing ? existing.id : nextId('PT', state.nextTask)
        if (!existing) state.nextTask += 1
        // dependency ids are resolved after every task has an id (second pass below)
        return {
          id: taskId, key: task.key, title: task.title, description: task.description,
          roleId: task.roleId, roleVersion: task.roleVersion, assigneeInstanceId: task.assigneeInstanceId,
          ...(task.proposedInstance ? { proposedInstance: task.proposedInstance } : {}),
          dependsOn: [], dependsOnKeys: task.dependsOnKeys,
          required: task.required || mandatoryTask(existing),
          requiredOutputs: [...new Set([...(existing?.requiredOutputs ?? []), ...task.requiredOutputs])],
          kind: task.kind, inputVersion: task.inputVersion, priority: task.priority,
          nodeId: task.nodeId || existing?.nodeId || '',
          taskRole: task.taskRole || existing?.taskRole || '',
          status: existing ? existing.status : 'planned',
          cancellationReason: existing?.cancellationReason, cancellationImpact: existing?.cancellationImpact,
          ...(existing?.instanceId ? { instanceId: existing.instanceId } : {}),
          ...(existing?.instanceTaskId ? { instanceTaskId: existing.instanceTaskId } : {}),
          ...(existing?.instanceName ? { instanceName: existing.instanceName } : {}),
          ...(existing?.ticketId ? { ticketId: existing.ticketId } : {}),
          ...(Array.isArray(existing?.evidenceRefs) && existing.evidenceRefs.length ? { evidenceRefs: [...existing.evidenceRefs] } : {}),
        }
      })
      // resolve dependency ids now that every task has its id
      const keyToId = new Map()
      for (const task of tasks) keyToId.set(task.key, task.id)
      for (const task of tasks) {
        task.dependsOn = task.dependsOnKeys.map(key => keyToId.get(key)).filter(Boolean)
        delete task.key
      }
      const newRoles = Array.isArray(input.newRoles) ? input.newRoles.map(entry => ({
        key: textOf(entry?.key), roleId: textOf(entry?.roleId), version: entry?.version ?? null,
        content: entry?.content ?? null, reason: clip(textOf(entry?.reason), LIMITS.reason),
        reused: entry?.reused === true,
        ...(isObject(entry?.provenance) ? { provenance: entry.provenance } : {}),
        ...(isObject(entry?.billing) ? { billing: entry.billing } : {}),
      })).filter(entry => entry.roleId || entry.content) : []
      const changeClass = PLAN_CHANGE_CLASSES.includes(input.changeClass) ? input.changeClass : (previous ? 'protected' : 'initial')
      const proposalRequestId = clip(textOf(input.requestId), 200)
      let proposalDigest = null
      if (proposalRequestId) {
        proposalDigest = waitHash({
          collaborationId: collabId,
          title: clip(textOf(input.title) || collab.title, LIMITS.title),
          summary: clip(textOf(input.summary), LIMITS.summary),
          rationale: clip(textOf(input.rationale), LIMITS.rationale),
          changeClass,
          tasks: normalized,
          newRoles: newRoles.map(entry => ({ key: entry.key, roleId: entry.roleId, version: entry.version,
            content: entry.content, reason: entry.reason })),
        })
        const replayed = state.plans.find(item => item.collaborationId === collabId
          && item.proposalRequestId === proposalRequestId)
        if (replayed) {
          if (replayed.proposalDigest !== proposalDigest) {
            throw coordinationError(409, `请求 ${proposalRequestId} 已用于不同内容的提案：拒绝重复使用同一请求身份`,
              { code: 'coordination.request-conflict' })
          }
          return replayed
        }
      }
      for (const superseded of state.plans.filter(item => item.collaborationId === collabId && (item.status === 'proposed' || item.status === 'revision-requested'))) {
        superseded.status = 'superseded'
        superseded.supersededAt = at
        this._closeObservationPrompt(state, collab, superseded.id, 'superseded', at)
      }
      const plan = {
        id, collaborationId: collabId, revision, baseRevision: Number(previous?.revision ?? 0),
        status: 'proposed', changeClass,
        title: clip(textOf(input.title) || collab.title, LIMITS.title),
        summary: clip(textOf(input.summary), LIMITS.summary),
        rationale: clip(textOf(input.rationale), LIMITS.rationale),
        tasks, newRoles,
        ...(proposalRequestId ? { proposalRequestId, proposalDigest } : {}),
        ...(previous ? { basePlanId: previous.id } : {}),
        ...(textOf(input.waitDecisionId) ? { waitDecisionId: textOf(input.waitDecisionId) } : {}),
        createdAt: at, createdBy: actor ?? null,
        replyCode: planStableCode({ collaborationId: collabId, planId: id, revision }),
      }
      state.plans.push(plan)
      this._event(state, collabId, 'plan.proposed', { planId: plan.id, revision, changeClass }, { source: actor?.id ?? 'coordinator' })
      if (!skipObservation && changeClass === 'ordinary') {
        const observationAt = this.now().toISOString()
        const existing = state.observations.find(item => item.goalId === collab.goalId && item.changeClass === 'ordinary') ?? null
        const { observation: counted, created } = countObservationRound(existing, {
          goalId: collab.goalId, plan, threshold: observationThreshold, at: observationAt,
        })
        let record = existing
        if (existing) {
          if (created) Object.assign(existing, counted)
          else if (existing.threshold !== counted.threshold) { existing.threshold = counted.threshold; existing.updatedAt = observationAt }
        } else if (counted) {
          state.observations.push(counted)
          record = counted
        }
        if (record && created && record.count >= record.threshold && !record.prompt) {
          const prompt = {
            id: `OP-${plan.id}`, planId: plan.id, collaborationId: collabId, goalId: collab.goalId,
            changeClass: 'ordinary', count: record.count, threshold: record.threshold,
            status: 'prompted', createdAt: observationAt,
          }
          record.prompt = prompt
          record.updatedAt = observationAt
          this._event(state, collabId, 'plan.observation', {
            promptId: prompt.id, planId: plan.id, goalId: collab.goalId,
            changeClass: 'ordinary', count: record.count, threshold: record.threshold,
          }, { source: actor?.id ?? 'coordinator' })
        }
      }
      collab.updatedAt = at
      return plan
    })
  }

  /** @param {any} request */
  _normalizePlanRequest(request) {
    const raw = isObject(request) ? request : {}
    const actionRaw = textOf(raw.action)
    const action = actionRaw === 'plan.adopt' ? 'adopt' : actionRaw === 'plan.reject' ? 'reject'
      : actionRaw === 'plan.revise' ? 'revise' : actionRaw
    const planId = textOf(raw.planId)
    const revisionRaw = raw.revision
    const revision = revisionRaw === undefined || revisionRaw === null || revisionRaw === '' ? null : Number(revisionRaw)
    const reason = clip(textOf(raw.reason), LIMITS.reason ?? LIMITS.note)
    const requestId = textOf(raw.requestId)
    const messageKey = textOf(raw.messageKey)
    const actorRaw = isObject(raw.actor) ? raw.actor : {}
    const actor = {
      kind: textOf(actorRaw.kind) || 'unknown',
      id: textOf(actorRaw.id) || textOf(raw.actorId),
      source: textOf(actorRaw.source) || textOf(raw.source) || 'panel',
    }
    const normalized = {
      collaborationId: textOf(raw.collaborationId),
      planId, revision, action, reason, requestId, messageKey,
      messageId: textOf(raw.messageId), channelId: textOf(raw.channelId), channelType: raw.channelType ?? null,
      replyCode: textOf(raw.replyCode).toUpperCase(),
      source: textOf(raw.source) || 'panel', actor,
      target: textOf(raw.target ?? raw.expectedTarget),
      mappings: isObject(raw.mappings) ? raw.mappings : {},
      auto: raw.auto === true, note: clip(textOf(raw.note), LIMITS.note),
    }
    normalized.inputHash = planInputHash({
      collaborationId: normalized.collaborationId, planId, revision, action, reason,
    })
    if (!requestId) return { request: normalized, failure: { ok: false, outcome: 'rejected', code: 'coordination.request-id-required', reasonCode: 'request-id-required', status: 400, message: '请求身份缺失' } }
    if (!PLAN_ACTIONS.includes(action)) return { request: normalized, failure: { ok: false, outcome: 'rejected', code: 'coordination.plan-action-invalid', reasonCode: 'action-invalid', status: 400, message: '计划决定动作无效' } }
    if (!actor.id) return { request: normalized, failure: { ok: false, outcome: 'rejected', code: 'coordination.actor-required', reasonCode: 'actor-required', status: 400, message: '决定者身份缺失' } }
    if (normalized.source === 'octo' && revision === null) {
      return { request: normalized, failure: { ok: false, outcome: 'rejected', code: 'coordination.plan-revision-required', reasonCode: 'revision-required', status: 400, message: '群回复必须携带修订号' } }
    }
    if (!planId) return { request: normalized, failure: { ok: false, outcome: 'rejected', code: 'coordination.plan-unknown', values: { id: '' }, reasonCode: 'plan-unknown', status: 404, message: '未知计划：' } }
    if (revision !== null && (!Number.isInteger(revision) || revision < 1 || normalized.replyCode && !/^PL-[A-Z0-9]{4}$/.test(normalized.replyCode))) {
      return { request: normalized, failure: { ok: false, outcome: 'rejected', code: 'coordination.plan-stale-revision', reasonCode: 'stale-revision', status: 409, message: '计划修订无效' } }
    }
    if (action === 'revise' && !reason) return { request: normalized, failure: { ok: false, outcome: 'rejected', code: 'coordination.plan-reason-required', reasonCode: 'reason-required', status: 400, message: '要求修改需填写理由' } }
    return { request: normalized, failure: null }
  }

  /** @param {any} state @param {any} collabId @param {any} request */
  _evaluatePlanRequest(state, collabId, request) {
    const { request: req, failure } = this._normalizePlanRequest(request)
    req.collaborationId = textOf(collabId) || req.collaborationId
    req.inputHash = planInputHash({ collaborationId: req.collaborationId, planId: req.planId, revision: req.revision, action: req.action, reason: req.reason })
    if (failure) return { request: req, outcome: failure }
    const existingByRequest = state.planDecisions.find(item => item.collaborationId === req.collaborationId && item.requestId === req.requestId)
    const existing = existingByRequest ?? (req.messageKey
      ? state.planDecisions.find(item => item.messageKey === req.messageKey) : undefined)
    if (existing) {
      if (existing.inputHash !== req.inputHash) {
        return { request: req, outcome: { ok: false, outcome: 'conflict', code: 'coordination.request-conflict', reasonCode: 'request-conflict', status: 409, message: '请求身份已用于其他计划决定', decision: existing } }
      }
      return {
        request: req, outcome: { ok: true, outcome: 'replayed' },
        existing, receipt: (state.planReceipts ?? []).find(item => item.id === existing.receiptId) ?? null,
        plan: state.plans.find(item => item.id === existing.planId) ?? null,
      }
    }
    const collab = state.collaborations.find(item => item.id === req.collaborationId)
    if (!collab) return { request: req, outcome: { ok: false, outcome: 'rejected', code: 'coordination.collaboration-unknown', reasonCode: 'collaboration-unknown', status: 404, message: `未知协同：${req.collaborationId}`, values: { id: req.collaborationId } } }
    if (collab.status === 'closed') return { request: req, outcome: { ok: false, outcome: 'rejected', code: 'coordination.closed', reasonCode: 'collaboration-closed', status: 409, message: '协同已关闭' } }
    if (req.target && req.target !== this._currentTargetOf(collab)) {
      return { request: req, outcome: { ok: false, outcome: 'rejected', code: 'coordination.plan-stale-target', reasonCode: 'contract-changed', status: 409, message: '计划决定携带的目标版本已失效' } }
    }
    const plan = state.plans.find(item => item.id === req.planId && item.collaborationId === req.collaborationId)
    if (!plan) return { request: req, outcome: { ok: false, outcome: 'rejected', code: 'coordination.plan-unknown', reasonCode: 'plan-unknown', status: 404, message: `未知计划：${req.planId}`, values: { id: req.planId } } }
    if (req.revision !== null && req.revision !== Number(plan.revision)) {
      return { request: req, outcome: { ok: false, outcome: 'rejected', code: 'coordination.plan-stale-revision', reasonCode: 'stale-revision', status: 409, message: '该计划修订已失效' } }
    }
    if (req.replyCode && req.replyCode !== planReplyCodeOf(plan)) {
      return { request: req, outcome: { ok: false, outcome: 'rejected', code: 'coordination.plan-stale-code', reasonCode: 'stale-code', status: 409, message: '该计划稳定码已失效' } }
    }
    if (plan.status === 'superseded') {
      return { request: req, outcome: { ok: false, outcome: 'conflict', code: 'coordination.plan-stale', reasonCode: 'plan-superseded', status: 409, message: '该计划修订已被替代', plan } }
    }
    if (plan.status !== 'proposed') {
      const latest = state.planDecisions.filter(item => item.collaborationId === collab.id && item.planId === plan.id).at(-1) ?? null
      return { request: req, outcome: { ok: false, outcome: 'conflict', code: 'coordination.plan-already-decided', reasonCode: 'plan-already-decided', status: 409, message: '该计划修订已处理', decision: latest, plan } }
    }
    return { request: req, outcome: { ok: true, outcome: 'ready' }, collab, plan }
  }

  _recordPlanAudit(state, req, outcome, extra = {}) {
    const at = this.now().toISOString()
    const entry = {
      id: nextId('PA', state.nextPlanAudit), at,
      collaborationId: req.collaborationId || null, planId: req.planId || null,
      revision: req.revision ?? null, action: req.action || null,
      actor: req.actor ?? null, source: req.source || 'panel',
      requestId: req.requestId || null, messageKey: req.messageKey || null,
      channelId: req.channelId || null, messageId: req.messageId || null,
      outcome: outcome.outcome, reasonCode: outcome.reasonCode ?? null,
      decisionId: extra.decisionId ?? outcome.decision?.id ?? null,
    }
    state.planReplyAudit.push(entry)
    if (state.planReplyAudit.length > 500) state.planReplyAudit.splice(0, state.planReplyAudit.length - 500)
    return entry
  }

  /** @param {any} collabId @param {any} [request] */
  async decidePlan(collabId, request = {}) {
    this.ensureLoaded()
    const result = await this.atomic(state => {
      const at = this.now().toISOString()
      const evaluated = this._evaluatePlanRequest(state, collabId, request)
      const req = evaluated.request
      let outcome = evaluated.outcome
      if (!outcome.ok) {
        this._recordPlanAudit(state, req, outcome)
        return { ...outcome, requestId: req.requestId }
      }
      if (outcome.outcome === 'replayed') {
        this._recordPlanAudit(state, req, { ...outcome, outcome: 'replayed' }, { decisionId: evaluated.existing.id })
        return { ok: true, outcome: 'replayed', decision: evaluated.existing, receipt: evaluated.receipt, plan: evaluated.plan }
      }
      const { collab, plan } = evaluated
      if (req.action === 'adopt') {
        const previous = collab.currentPlanId ? state.plans.find(item => item.id === collab.currentPlanId) : null
        checkRequiredRevision(previous, plan)
        if (previous) {
          const from = { planId: previous.id, planRevision: Number(previous.revision ?? 0) }
          const to = { planId: plan.id, planRevision: Number(plan.revision ?? 0) }
          const inputs = new Map()
          for (const task of previous.tasks ?? []) {
            inputs.set(`task:${task.id}`, { inputKind: 'task-reference', inputId: task.id, taskId: task.id,
              ...(task.instanceId ? { instanceId: task.instanceId } : {}),
              ...(task.ticketId ? { ticketId: task.ticketId } : {}) })
          }
          inputs.set('response', { inputKind: 'response', inputId: previous.id })
          const facts = invalidationFacts({ scope: 'coordination', goalId: collab.goalId, collaborationId: collab.id,
            from, to, reasonCode: 'plan-superseded', reason: staleReasonText('plan-superseded'), at, inputs: [...inputs.values()] })
          state.invalidations = mergeInvalidations(state.invalidations, facts)
          for (const fact of facts) {
            this._event(state, collab.id, 'input.invalidated', {
              invalidationId: fact.id, dedupeKey: fact.dedupeKey, inputKind: fact.inputKind, inputId: fact.inputId,
              taskId: fact.taskId ?? null, instanceId: fact.instanceId ?? null, ticketId: fact.ticketId ?? null,
              from, to, reasonCode: fact.reasonCode, reason: fact.reason,
            }, { source: req.actor.id, mergeKey: `invalidation:${fact.dedupeKey}` })
          }
          previous.status = 'superseded'
          previous.supersededAt = at
          previous.supersededBy = plan.id
        }
        for (const task of plan.tasks) {
          const mapping = req.mappings[task.id]
          if (mapping) {
            if (mapping.instanceId) task.instanceId = mapping.instanceId
            if (mapping.instanceTaskId) task.instanceTaskId = mapping.instanceTaskId
            if (mapping.instanceName) task.instanceName = mapping.instanceName
            if (mapping.status) task.status = mapping.status
            if (mapping.ticketId !== undefined) {
              if (mapping.ticketId) task.ticketId = mapping.ticketId
              else delete task.ticketId
            }
          } else if (task.id && previous) {
            const old = (previous.tasks ?? []).find(row => row.id === task.id)
            if (old?.instanceId) task.instanceId = old.instanceId
            if (old?.instanceTaskId) task.instanceTaskId = old.instanceTaskId
            if (old?.instanceName) task.instanceName = old.instanceName
            if (old?.status) task.status = old.status
            if (old?.ticketId) task.ticketId = old.ticketId
            if (Array.isArray(old?.evidenceRefs) && old.evidenceRefs.length && !Array.isArray(task.evidenceRefs)) {
              task.evidenceRefs = [...old.evidenceRefs]
            }
          }
        }
        plan.status = 'adopted'
        plan.adoptedAt = at
        plan.adoptedBy = req.actor
        plan.autoAdopted = req.auto === true
        plan.adoptionNote = req.note
        collab.currentPlanId = plan.id
        collab.currentPlanRevision = Number(plan.revision)
        if (collab.status === 'preparing') collab.status = 'active'
        delete collab.adoption
        this._event(state, collab.id, 'plan.adopted', { planId: plan.id, revision: plan.revision, auto: req.auto === true },
          { source: req.actor.id ?? (req.auto ? 'auto-policy' : 'local-operator') })
        this._closeObservationPrompt(state, collab, plan.id, 'adopted', at)
        this._bumpProgress(state, collab, 'plan-adopted', at)
      } else if (req.action === 'revise') {
        plan.status = 'revision-requested'
        plan.revisionRequestedAt = at
        plan.revisionRequestedBy = req.actor
        plan.revisionReason = req.reason
        if (collab.adoption?.planId === plan.id) delete collab.adoption
        this._event(state, collab.id, 'plan.revision-requested', { planId: plan.id, revision: plan.revision, reason: req.reason },
          { source: req.actor.id })
        this._closeObservationPrompt(state, collab, plan.id, 'revision-requested', at)
      } else {
        plan.status = 'rejected'
        plan.rejectedAt = at
        plan.rejectedBy = req.actor
        plan.rejectionReason = req.reason
        if (collab.adoption?.planId === plan.id) delete collab.adoption
        this._event(state, collab.id, 'plan.rejected', { planId: plan.id, reason: req.reason },
          { source: req.actor.id })
        this._closeObservationPrompt(state, collab, plan.id, 'rejected', at)
      }
      const decision = {
        id: nextId('PD', state.nextPlanDecision), collaborationId: collab.id, planId: plan.id,
        revision: plan.revision, replyCode: planReplyCodeOf(plan), action: req.action, reason: req.reason,
        actor: req.actor, source: req.source, requestId: req.requestId, messageKey: req.messageKey || null,
        channelId: req.channelId || null, channelType: req.channelType ?? null, messageId: req.messageId || null,
        inputHash: req.inputHash, at, receiptId: nextId('PR', state.nextPlanReceipt),
      }
      state.nextPlanDecision += 1
      const receipt = {
        id: decision.receiptId, decisionId: decision.id, collaborationId: collab.id, planId: plan.id,
        revision: plan.revision, replyCode: decision.replyCode, action: req.action,
        channelId: req.channelId || null, channelType: req.channelType ?? null,
        text: planReceiptText(req.action, plan), status: 'pending', attempts: 0, createdAt: at, updatedAt: at,
      }
      state.nextPlanReceipt += 1
      state.planDecisions.push(decision)
      state.planReceipts.push(receipt)
      collab.updatedAt = at
      outcome = { ok: true, outcome: 'applied' }
      this._recordPlanAudit(state, req, outcome, { decisionId: decision.id })
      return { ok: true, outcome: 'applied', decision, receipt, plan }
    })
    if (!result?.ok) {
      const { request: req } = this._normalizePlanRequest(request)
      req.collaborationId = textOf(collabId) || req.collaborationId
      const state = this.state
      const collab = state?.collaborations?.find(item => item.id === req.collaborationId)
      const currentPlan = state?.plans?.find(item => item.id === collab?.currentPlanId) ?? null
      const staleCodes = new Set(['coordination.plan-stale-revision', 'coordination.plan-stale-code',
        'coordination.plan-stale', 'coordination.plan-already-decided', 'coordination.plan-stale-target'])
      if (collab && req.requestId && staleCodes.has(result.code)) {
        const currentTarget = this._currentTargetOf(collab)
        const targetMismatch = Boolean(req.target) && req.target !== currentTarget
        const reasonCode = targetMismatch ? 'contract-changed' : 'plan-superseded'
        const version = {
          ...(req.planId ? { planId: req.planId } : {}),
          ...(req.revision !== null ? { planRevision: req.revision } : (result.plan ? { planRevision: result.plan.revision } : {})),
          ...((request?.target ?? request?.expectedTarget) ? { target: String(request?.target ?? request?.expectedTarget) } : {}),
        }
        const appended = await this.staleArchive.append({
          scope: 'coordination', goalId: collab.goalId ?? '', target: req.target || currentTarget,
          version, currentVersion: versionOfPlan(currentPlan, currentTarget),
          inputKind: 'plan-decision', requestId: req.requestId, messageId: req.messageId,
          payload: { action: req.action, reason: req.reason, planId: req.planId, revision: req.revision, actor: req.actor },
          reasonCode,
          reason: staleReasonText(reasonCode),
          source: req.source || 'panel', arrivedAt: new Date().toISOString(),
        })
        if (appended.conflict) {
          result.reasonCode = 'stale-archive-conflict'
          result.archiveConflict = true
        }
      }
    }
    return result
  }

  /** @param {any} collabId @param {any} [request] @returns {Promise<any>} */
  async preflightPlanDecision(collabId, request = {}) {
    this.ensureLoaded()
    const evaluated = this._evaluatePlanRequest(this.state, collabId, request)
    if (!evaluated.outcome.ok) return { ...evaluated.outcome, requestId: evaluated.request.requestId, request: evaluated.request }
    if (evaluated.outcome.outcome === 'replayed') {
      return { ok: true, outcome: 'replayed', decision: evaluated.existing, receipt: evaluated.receipt, plan: evaluated.plan, request: evaluated.request }
    }
    return { ok: true, outcome: 'ready', plan: evaluated.plan, collab: evaluated.collab, request: evaluated.request }
  }

  /** @param {any} outcome */
  _planDecisionError(outcome) {
    const error = coordinationError(outcome.status ?? 409, outcome.message ?? '计划决定未生效',
      { code: outcome.code ?? 'coordination.plan-not-proposed', ...(outcome.values ? { values: outcome.values } : {}) })
    if (outcome.decision) error.planDecision = this._publicPlanDecision(outcome.decision)
    if (outcome.plan) error.plan = { id: outcome.plan.id, status: outcome.plan.status, revision: outcome.plan.revision }
    return error
  }

  /** @param {any} decision */
  _publicPlanDecision(decision) {
    if (!isObject(decision)) return null
    return {
      id: decision.id, collaborationId: decision.collaborationId, planId: decision.planId,
      revision: decision.revision, action: decision.action, reason: decision.reason ?? '',
      actor: decision.actor ?? null, source: decision.source ?? '', at: decision.at ?? '',
      requestId: decision.requestId ?? '', receiptId: decision.receiptId ?? '',
    }
  }

  /** @param {any} collabId @param {any} planId @param {any} [rawOptions] */
  async adoptPlan(collabId, planId, rawOptions = {}) {
    const { mappings = {}, auto = false, actor = null, note = '', requestId, source = 'panel',
      messageKey, messageId, channelId, channelType, revision, replyCode, target, expectedTarget } = /** @type {any} */ (rawOptions)
    this.ensureLoaded()
    const plan = this.state.plans.find(item => item.id === planId && item.collaborationId === collabId)
    if (!requestId && actor === null && plan?.status === 'adopted') {
      const collab = this.state.collaborations.find(item => item.id === collabId)
      if (collab?.currentPlanId === plan.id) return plan
    }
    const key = String(requestId || `legacy-adopt:${collabId}:${planId}`)
    const collab = this.state.collaborations.find(item => item.id === collabId)
    const payload = {
      planId, action: 'adopt', requestId: key,
      source, actor: actor ?? { kind: 'local-operator', id: 'local-operator', source: 'panel' },
      mappings, auto, note, messageKey, messageId, channelId, channelType, revision,
      replyCode, target: target ?? expectedTarget, expectedTarget,
      ...(revision === undefined ? { revision: plan?.revision ?? null } : {}),
      ...(/** @type {any} */ (rawOptions).goalId !== undefined ? { goalId: /** @type {any} */ (rawOptions).goalId } : {}),
    }
    const context = currentDecisionContext()
    const contextKey = context?.requestKey ?? context?.identity?.requestKey
    if (context && contextKey === key && context.action === 'plan.adopt') {
      const outcome = await this.decidePlan(collabId, payload)
      if (outcome.ok) return outcome.plan
      throw this._planDecisionError(outcome)
    }
    const outcome = await guardDecision({
      stateDir: this.stateDir, goalId: collab?.goalId ?? '', action: 'plan.adopt', requestKey: key, payload,
      archive: this.staleArchive, scope: 'coordination', source: payload.source, messageId: payload.messageId,
      conflictCode: 'coordination.request-conflict',
      trustedIdentityFields: ['actor', 'source', 'messageId', 'messageKey', 'channelId', 'channelType', 'actorId'],
      apply: async () => {
        const applied = await this.decidePlan(collabId, payload)
        if (applied.ok) return applied
        throw Object.assign(this._planDecisionError(applied), { decisionNotApplied: true })
      },
      reconcile: existing => this._reconcilePlanDecision(collabId, existing, payload),
    })
    if (outcome.ok) return outcome.plan
    throw this._planDecisionError(outcome)
  }

  /** @param {any} collabId @param {any} planId @param {any} [rawOptions] */
  async rejectPlan(collabId, planId, rawOptions = {}) {
    const { reason = '', actor = null, requestId, source = 'panel',
      messageKey, messageId, channelId, channelType, revision, replyCode, target, expectedTarget } = /** @type {any} */ (rawOptions)
    this.ensureLoaded()
    const key = String(requestId || `legacy-reject:${collabId}:${planId}`)
    const plan = this.state.plans.find(item => item.id === planId && item.collaborationId === collabId)
    const collab = this.state.collaborations.find(item => item.id === collabId)
    const payload = {
      planId, action: 'reject', reason, requestId: key,
      source, actor: actor ?? { kind: 'local-operator', id: 'local-operator', source: 'panel' },
      messageKey, messageId, channelId, channelType, revision, replyCode,
      target: target ?? expectedTarget, expectedTarget,
      ...(revision === undefined ? { revision: plan?.revision ?? null } : {}),
      ...(/** @type {any} */ (rawOptions).goalId !== undefined ? { goalId: /** @type {any} */ (rawOptions).goalId } : {}),
    }
    const context = currentDecisionContext()
    const contextKey = context?.requestKey ?? context?.identity?.requestKey
    if (context && contextKey === key && context.action === 'plan.reject') {
      const outcome = await this.decidePlan(collabId, payload)
      if (outcome.ok) return outcome.plan
      throw this._planDecisionError(outcome)
    }
    const outcome = await guardDecision({
      stateDir: this.stateDir, goalId: collab?.goalId ?? '', action: 'plan.reject', requestKey: key, payload,
      archive: this.staleArchive, scope: 'coordination', source: payload.source, messageId: payload.messageId,
      conflictCode: 'coordination.request-conflict',
      trustedIdentityFields: ['actor', 'source', 'messageId', 'messageKey', 'channelId', 'channelType', 'actorId'],
      apply: async () => {
        const applied = await this.decidePlan(collabId, payload)
        if (applied.ok) return applied
        throw Object.assign(this._planDecisionError(applied), { decisionNotApplied: true })
      },
      reconcile: existing => this._reconcilePlanDecision(collabId, existing, payload),
    })
    if (outcome.ok) return outcome.plan
    throw this._planDecisionError(outcome)
  }

  /** Pending guarded plan decision: reconcile against the authoritative coordination ledger before retrying. */
  _reconcilePlanDecision(collabId, existing, fallback = {}) {
    const key = String(existing?.request?.requestId ?? fallback?.requestId ?? '').trim()
    const view = this.collaborationView(collabId)
    const decision = [...(view.planDecisions ?? [])].reverse()
      .find(item => item.collaborationId === collabId && item.requestId === key)
    if (!decision) return { status: 'absent' }
    const receipt = (view.planReceipts ?? []).find(item => item.id === decision.receiptId) ?? null
    const plan = (view.plans ?? []).find(item => item.id === decision.planId) ?? null
    return {
      status: 'committed',
      result: {
        ok: true, outcome: 'replayed', decision: this._publicPlanDecision(decision), receipt, plan,
      },
    }
  }

  async auditPlanReply(entry = {}) {
    this.ensureLoaded()
    const record = await this.atomic(state => {
      const at = this.now().toISOString()
      const record = {
        id: nextId('PA', state.nextPlanAudit), at,
        collaborationId: textOf(entry.collaborationId) || null,
        planId: textOf(entry.planId) || null,
        revision: entry.revision ?? null,
        action: textOf(entry.action) || null,
        actor: isObject(entry.actor) ? entry.actor : null,
        source: textOf(entry.source) || 'octo',
        requestId: textOf(entry.requestId) || null,
        messageKey: textOf(entry.messageKey) || null,
        channelId: textOf(entry.channelId) || null,
        messageId: textOf(entry.messageId) || null,
        outcome: textOf(entry.outcome) || 'rejected',
        reasonCode: textOf(entry.reasonCode) || null,
        decisionId: textOf(entry.decisionId) || null,
      }
      state.nextPlanAudit += 1
      state.planReplyAudit.push(record)
      if (state.planReplyAudit.length > 500) state.planReplyAudit.splice(0, state.planReplyAudit.length - 500)
      return record
    })
    const staleReasonCodes = new Set(['stale-revision', 'stale-code', 'plan-superseded', 'plan-already-decided', 'stale-archive-conflict'])
    if (record.outcome !== 'applied' && (staleReasonCodes.has(record.reasonCode) || record.outcome === 'rejected')) {
      const collab = this.state?.collaborations?.find(item => item.id === record.collaborationId)
      const planNow = this.state?.plans?.find(item => item.id === collab?.currentPlanId) ?? null
      const currentTarget = this._currentTargetOf(collab)
      const requestedTarget = textOf(entry.target)
      const version = {
        ...(record.planId ? { planId: record.planId } : {}),
        ...(record.revision !== null && record.revision !== undefined ? { planRevision: Number(record.revision) } : {}),
        ...(requestedTarget ? { target: requestedTarget } : {}),
      }
      await this.staleArchive.append({
        scope: 'coordination', goalId: collab?.goalId ?? '', target: requestedTarget || currentTarget,
        version, currentVersion: versionOfPlan(planNow, currentTarget), inputKind: 'plan-reply',
        requestId: record.requestId ?? '', messageId: record.messageId ?? record.messageKey ?? '',
        payload: { action: record.action, actor: record.actor, planId: record.planId, revision: record.revision, outcome: record.outcome, reasonCode: record.reasonCode },
        reasonCode: record.reasonCode ?? 'stale-revision', reason: staleReasonText(record.reasonCode ?? 'stale-revision'),
        source: record.source ?? 'octo', arrivedAt: record.at,
      }).catch(() => {})
    }
    return record
  }

  async markPlanReceipt(collabId, receiptId, { status = 'unknown', error = '' } = {}) {
    this.ensureLoaded()
    return this.atomic(state => {
      const receipt = state.planReceipts.find(item => item.collaborationId === collabId && item.id === receiptId)
      if (!receipt) return null
      const at = this.now().toISOString()
      receipt.status = ['pending', 'sent', 'failed', 'unknown'].includes(status) ? status : 'unknown'
      receipt.attempts = Number(receipt.attempts ?? 0) + 1
      receipt.lastAttemptAt = at
      receipt.updatedAt = at
      if (status === 'sent') receipt.deliveredAt = at
      if (error) receipt.lastError = clip(String(error), 300)
      else delete receipt.lastError
      return receipt
    })
  }

  planDecisionsOf(collabId) {
    this.ensureLoaded()
    return (this.state.planDecisions ?? []).filter(item => item.collaborationId === collabId).map(item => this._publicPlanDecision(item))
  }

  async updateTask(collabId, taskId, patch = {}, { actor = null, peer = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
      const plan = state.plans.find(item => item.id === collab.currentPlanId)
      if (!plan) throw coordinationError(409, '协同还没有已采纳计划', { code: 'coordination.no-adopted-plan' })
      if (patch.planId && patch.planId !== plan.id) throw coordinationError(409, '计划版本已失效', { code: 'coordination.conclusion-stale' })
      const task = (plan.tasks ?? []).find(item => item.id === taskId)
      if (!task) throw coordinationError(404, `计划中没有任务：${taskId}`, { code: 'coordination.task-unknown', values: { id: String(taskId ?? '') } })
      for (const key of ['nodeId', 'taskRole']) {
        if (task[key] && patch[key] !== undefined && textOf(patch[key]) !== task[key]) {
          throw coordinationError(409, '不能覆盖工作流任务绑定', { code: 'coordination.hard-task' })
        }
      }
      const cancelling = ['stopped', 'obsolete'].includes(String(patch.status ?? task.status))
      const reportOnly = actor?.kind === 'system' && patch.cancellationReason === undefined && patch.cancellationImpact === undefined
      const approval = cancelling && mandatoryTask(task) && !reportOnly
      if (approval) {
        if (task.nodeId || task.taskRole || patch.nodeId || patch.taskRole) throw coordinationError(409, '工作流节点不可通过取消任务豁免', { code: 'coordination.hard-task' })
        if (patch.planId !== plan.id || !textOf(patch.cancellationReason) || !textOf(patch.cancellationImpact)) {
          throw coordinationError(409, '取消必需任务须绑定当前计划并注明理由和影响', { code: 'coordination.cancel-incomplete' })
        }
        if (!canCancelRequiredTask(this.stateDir, peer, collab.goalId)) {
          throw coordinationError(403, '缺少该目标的必需任务取消授权', { code: 'coordination.cancel-forbidden' })
        }
        const held = task.instanceId && collab.budget?.reservations?.some(entry =>
          entry.instanceId === task.instanceId && ['reserved', 'unknown'].includes(entry.state))
        if (held || task.status === 'active') {
          throw coordinationError(409, '先停止并核对原运行', { code: 'coordination.cancel-inflight' })
        }
      }
      const previousStatus = task.status
      if (patch.status !== undefined) {
        const status = String(patch.status)
        if (!PLAN_TASK_STATUSES.includes(status)) {
          throw coordinationError(400, `任务状态不合法：${status}`, { code: 'coordination.task-status-invalid', values: { status } })
        }
        if (task.status !== status) {
          delete task.cancellationApproval
          delete task.cancellationReason
          delete task.cancellationImpact
        }
        task.status = status
      }
      if (task.status === 'succeeded' && previousStatus !== 'succeeded') {
        this._bumpProgress(state, collab, 'task-succeeded', at)
      }
      if (['stopped', 'obsolete'].includes(task.status)) {
        for (const key of ['cancellationReason', 'cancellationImpact']) {
          if (patch[key] !== undefined) task[key] = clip(textOf(patch[key]), LIMITS.note)
        }
      }
      if (approval) {
        task.cancellationApproval = { peerId: peer.id, goalId: collab.goalId, taskId, planId: plan.id, at }
        this._event(state, collabId, 'task.cancellation-approved', {
          ...task.cancellationApproval, reason: task.cancellationReason, impact: task.cancellationImpact,
        }, { source: peer.id, pending: false })
      }
      if (patch.waitingReason !== undefined) task.waitingReason = clip(textOf(patch.waitingReason), 500)
      if (patch.note !== undefined) task.note = clip(textOf(patch.note), LIMITS.note)
      if (patch.dispatchGuard !== undefined) task.dispatchGuard = patch.dispatchGuard
      if (patch.roleGuardLog !== undefined) task.roleGuardLog = Array.isArray(patch.roleGuardLog) ? patch.roleGuardLog.slice(-20) : []
      if (patch.roleGuardDecisions !== undefined) task.roleGuardDecisions = Array.isArray(patch.roleGuardDecisions) ? patch.roleGuardDecisions.slice(-50) : []
      if (patch.roleGuardRevision !== undefined) task.roleGuardRevision = Number(patch.roleGuardRevision) || 0
      if (patch.ticketId !== undefined) {
        const ticketId = textOf(patch.ticketId)
        if (ticketId) task.ticketId = ticketId
        else delete task.ticketId
      }
      if (patch.evidenceRefs !== undefined) {
        if (!Array.isArray(patch.evidenceRefs)) {
          throw coordinationError(400, '任务证据引用不合法', { code: 'coordination.evidence-invalid' })
        }
        const refs = patch.evidenceRefs.map(ref => clip(textOf(ref), 400)).filter(Boolean)
        task.evidenceRefs = [...new Set([...(task.evidenceRefs ?? []), ...refs])].slice(0, 60)
      }
      for (const key of ['nodeId', 'taskRole', 'instanceId', 'instanceTaskId', 'instanceName']) {
        if (patch[key] === undefined) continue
        const value = clip(textOf(patch[key]), key === 'instanceId' || key === 'instanceTaskId' ? 100 : 200)
        if (value) task[key] = value
        else delete task[key]
      }
      task.updatedAt = at
      collab.updatedAt = at
      this._event(state, collabId, 'task.updated', { taskId: task.id, status: task.status },
        { source: actor?.id ?? 'local-operator', mergeKey: `task:${task.id}` })
      return task
    })
  }

  /**
   * Bidirectional lookup across the adopted plans: task ↔ node ↔ ticket ↔ instance links.
   * Any filter narrows the result; an empty filter lists every linked (and unlinked) task of current plans.
   */
  taskLinks(filter = {}) {
    this.ensureLoaded()
    const { ticketId, nodeId, taskId, roleId, instanceId, collaborationId } = filter ?? {}
    const out = []
    for (const collab of this.state?.collaborations ?? []) {
      if (collaborationId && collab.id !== collaborationId) continue
      const plan = (this.state.plans ?? []).find(item => item.collaborationId === collab.id && item.id === collab.currentPlanId)
      if (!plan) continue
      for (const task of plan.tasks ?? []) {
        if (ticketId && task.ticketId !== ticketId) continue
        if (nodeId && task.nodeId !== nodeId) continue
        if (taskId && task.id !== taskId) continue
        if (roleId && task.roleId !== roleId) continue
        if (instanceId && task.instanceId !== instanceId) continue
        out.push({
          collaborationId: collab.id, goalId: collab.goalId, planId: plan.id, taskId: task.id,
          nodeId: task.nodeId || null, taskRole: task.taskRole || null, roleId: task.roleId ?? null,
          instanceId: task.instanceId ?? null, instanceTaskId: task.instanceTaskId ?? null,
          ticketId: task.ticketId ?? null, status: task.status,
        })
      }
    }
    return out
  }

  /** @param {any} [input] */
  async recordEvent(collabId, input = {}) {
    const { kind, payload = {}, source = null, mergeKey = '', pending = true } = input ?? {}
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      const event = this._event(state, collabId, textOf(kind) || 'note', payload, { source, mergeKey, pending: pending !== false })
      collab.updatedAt = at
      return event
    })
  }

  async wake(collabId, { reason = '', actor = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
      if (collab.status === 'paused') throw coordinationError(409, '协同已暂停：恢复后才能唤醒协调者', { code: 'coordination.paused' })
      if (collab.coordinatorUnavailable) {
        throw coordinationError(409, '协调者不可用：先替换/恢复协调者，不能唤醒', { code: 'coordination.coordinator-unavailable' })
      }
      const waitCycles = computeWaitCycles(state, collab)
      if (waitCycles.length) {
        throw coordinationError(409, `存在未解除的等待链（${waitCycles.length} 条）：先解除互等再唤醒协调者`, {
          code: 'coordination.wait-cycle-blocked', values: { count: String(waitCycles.length) },
        })
      }
      const pending = state.events.filter(event => event.collaborationId === collabId && event.status === 'pending')
      if (!pending.length) throw coordinationError(409, '协调者没有待处理事件：空闲时不空转唤醒', { code: 'coordination.no-pending-events' })
      checkCoordinationBudget(collab.budget)
      if (state.wakeups.some(item => item.collaborationId === collabId && item.status === 'running')) {
        throw coordinationError(409, '协调者仍在运行', { code: 'coordination.coordinator-busy' })
      }
      const prior = state.wakeups.filter(item => item.collaborationId === collabId).length
      const maxRuns = Number(collab.budget?.maxRuns)
      if (Number.isFinite(maxRuns) && prior >= maxRuns) {
        throw coordinationError(409, `协调者启动预算用尽（${prior}/${maxRuns}）：停止新唤醒`, { code: 'coordination.budget-exhausted',
          values: { used: String(prior), max: String(maxRuns) } })
      }
      const id = nextId('WK', state.nextWakeup)
      state.nextWakeup += 1
      for (const event of pending) {
        event.status = 'delivered'
        event.wakeupId = id
        event.updatedAt = at
      }
      const wakeup = {
        id, collaborationId: collabId, at, reason: clip(textOf(reason), LIMITS.reason),
        eventIds: pending.map(event => event.id), occurrenceCount: pending.reduce((sum, event) => sum + Number(event.occurrences ?? 1), 0),
        status: 'running', createdBy: actor ?? null,
      }
      state.wakeups.push(wakeup)
      collab.lastWokeAt = at
      collab.updatedAt = at
      this._event(state, collabId, 'coordinator.woke', { wakeupId: id, events: wakeup.eventIds, reason: wakeup.reason },
        { source: actor?.id ?? 'local-operator' })
      return wakeup
    })
  }

  async attachWakeupTask(collabId, wakeupId, instanceTaskId) {
    this.ensureLoaded()
    return this.atomic(state => {
      const wakeup = state.wakeups.find(item => item.collaborationId === collabId && item.id === wakeupId)
      if (!wakeup) throw coordinationError(404, `未知唤醒：${wakeupId}`, { code: 'coordination.wakeup-unknown', values: { id: String(wakeupId ?? '') } })
      wakeup.instanceTaskId = String(instanceTaskId)
      return wakeup
    })
  }

  async finishWakeup(collabId, wakeupId, { note = '', actor = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const wakeup = state.wakeups.find(item => item.collaborationId === collabId && item.id === wakeupId)
      if (!wakeup) throw coordinationError(404, `未知唤醒：${wakeupId}`, { code: 'coordination.wakeup-unknown', values: { id: String(wakeupId ?? '') } })
      wakeup.status = 'done'
      wakeup.finishedAt = at
      wakeup.note = clip(textOf(note), LIMITS.note)
      wakeup.finishedBy = actor ?? null
      for (const event of state.events.filter(item => item.wakeupId === wakeupId)) event.status = 'done'
      const collab = this._requireCollaboration(state, collabId)
      collab.updatedAt = at
      this._event(state, collabId, 'coordinator.wakeup-done', { wakeupId, note: wakeup.note },
        { source: actor?.id ?? 'local-operator' })
      return wakeup
    })
  }

  /** @param {any} [input] @param {{actor?: any}} [meta] */
  async addSuggestion(collabId, input = {}, meta = {}) {
    const { instanceId, kind, note = '', targetInstanceId = '' } = input ?? {}
    const { actor = null } = meta ?? {}
    this.ensureLoaded()
    if (!SUGGESTION_KINDS.includes(kind)) {
      throw coordinationError(400, `未知建议类型：${kind}`, { code: 'coordination.suggestion-kind-invalid', values: { kind: String(kind ?? '') } })
    }
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
      const id = nextId('SG', state.nextSuggestion)
      state.nextSuggestion += 1
      const suggestion = {
        id, collaborationId: collabId, instanceId: textOf(instanceId) || null, kind,
        note: clip(textOf(note), LIMITS.note), targetInstanceId: textOf(targetInstanceId) || null,
        status: 'open', at, createdBy: actor ?? null,
      }
      state.suggestions.push(suggestion)
      collab.updatedAt = at
      this._event(state, collabId, 'member.suggestion', { suggestionId: id, kind, instanceId: suggestion.instanceId },
        { source: suggestion.instanceId ?? actor?.id ?? 'member', mergeKey: `suggestion:${id}`, pending: true })
      return suggestion
    })
  }

  async addMessage(collabId, input = {}, { actor = null } = {}) {
    this.ensureLoaded()
    const { fromInstanceId = '', kind = 'note', body = '', taskId = '', replyTo = '', clientId = '',
      toInstanceId = '', expectedAction = '', evidenceRefs = [], actionResult = '', resolved = false } = input ?? {}
    const messageKind = textOf(kind) || 'note'
    if (!MESSAGE_KINDS.includes(messageKind)) {
      throw coordinationError(400, `未知交流类型：${messageKind}`, { code: 'coordination.message-kind-invalid', values: { kind: String(kind ?? '') } })
    }
    const text = textOf(body)
    if (!text) throw coordinationError(400, '交流内容不能为空', { code: 'coordination.message-body-required' })
    const targetId = textOf(toInstanceId)
    const expected = clip(textOf(expectedAction), 500)
    const evidence = normalizeEvidenceRefs(evidenceRefs)
    const resultText = typeof actionResult === 'string' ? clip(textOf(actionResult), LIMITS.note)
      : (isObject(actionResult) ? JSON.stringify(actionResult).slice(0, LIMITS.note) : '')
    const bridgeOrigin = isObject(input?.origin) ? {
      backend: textOf(input.origin.backend), runId: textOf(input.origin.runId), instanceId: textOf(input.origin.instanceId),
      roleId: textOf(input.origin.roleId), roleVersion: Number(input.origin.roleVersion) || 0,
    } : null
    const senderVersion = isObject(input?.senderVersion) ? input.senderVersion : null
    const packageRef = isObject(input?.packageRef) ? input.packageRef : null
    const planRevision = Number.isInteger(input?.bridgePlanRevision) ? input.bridgePlanRevision : null
    const normalized = {
      fromInstanceId: textOf(fromInstanceId), toInstanceId: targetId, kind: messageKind, body: text,
      taskId: textOf(taskId), replyTo: textOf(replyTo), clientId: textOf(clientId),
      expectedAction: expected, evidenceRefs: evidence, actionResult: resultText, resolved: resolved === true,
      ...(bridgeOrigin ? { origin: bridgeOrigin } : {}),
      ...(senderVersion ? { senderVersion } : {}),
      ...(packageRef ? { packageRef } : {}),
      ...(planRevision !== null ? { planRevision } : {}),
    }
    const at = new Date().toISOString()
    const collabForClaims = this.state.collaborations.find(item => item.id === collabId) ?? null
    const planForClaims = this.state.plans.find(item => item.id === collabForClaims?.currentPlanId) ?? null
    let claimPack = { ok: true, claims: [], evidenceBindings: [], errors: [] }
    if (Array.isArray(input?.claims) && input.claims.length) {
      claimPack = normalizeClaims(input.claims, {
        now: at, actor, goalId: collabForClaims?.goalId ?? '', planId: planForClaims?.id ?? '',
        planRevision: Number(planForClaims?.revision ?? 0), stateDir: this.stateDir,
        target: collabForClaims ? this._currentTargetOf(collabForClaims) : '',
      })
      if (!claimPack.ok) {
        const error = claimPack.errors[0] ?? { code: 'evidence.claim-invalid', field: 'claims' }
        throw coordinationError(400, `证据主张无效：${error.code}（${error.field}）`,
          { code: 'coordination.claim-invalid', values: { detail: `${error.code}:${error.field}` } })
      }
    }
    const planIdInput = textOf(input?.planId)
    const planRevisionRaw = input?.planRevision ?? input?.expectedRevision ?? input?.expectedPlanRevision
    const planRevisionInput = planRevisionRaw === undefined || planRevisionRaw === null || planRevisionRaw === ''
      ? null : Number(planRevisionRaw)
    const targetInput = textOf(input?.target ?? input?.expectedTarget)
    if (planIdInput || planRevisionInput !== null || targetInput) {
      const collabNow = this.state.collaborations.find(item => item.id === collabId)
      const planNow = this.state.plans.find(item => item.id === collabNow?.currentPlanId) ?? null
      const currentTarget = this._currentTargetOf(collabNow)
      const planStale = Boolean(planIdInput && planIdInput !== planNow?.id)
      const revisionStale = planRevisionInput !== null && planRevisionInput !== Number(planNow?.revision)
      const targetStale = Boolean(targetInput) && targetInput !== currentTarget
      const stale = planStale || revisionStale || targetStale
      if (stale) {
        const archiveMessageId = textOf(input?.messageId) || normalized.clientId || ''
        const targetOnly = targetStale && !planStale && !revisionStale
        const reasonCode = targetOnly ? 'contract-changed' : 'plan-revision-changed'
        const version = {
          ...(planIdInput ? { planId: planIdInput } : {}),
          ...(planRevisionInput !== null ? { planRevision: planRevisionInput } : {}),
          ...(textOf(input?.target ?? input?.expectedTarget) ? { target: textOf(input?.target ?? input?.expectedTarget) } : {}),
        }
        const appended = await this.staleArchive.append({
          scope: 'coordination', goalId: collabNow?.goalId ?? '',
          target: targetInput || currentTarget,
          version, currentVersion: versionOfPlan(planNow, currentTarget),
          inputKind: 'message', requestId: normalized.clientId, messageId: archiveMessageId,
          payload: { kind: normalized.kind, body: normalized.body, fromInstanceId: normalized.fromInstanceId,
            taskId: normalized.taskId, planId: planIdInput, planRevision: planRevisionInput },
          reasonCode,
          reason: staleReasonText(reasonCode),
          source: actor?.id ?? normalized.fromInstanceId ?? null, arrivedAt: at,
        })
        return { stale: true, archived: true, replayed: appended.replayed === true, conflict: appended.conflict === true,
          status: 409, reasonCode: appended.conflict ? 'stale-archive-conflict'
            : reasonCode, entry: appended.entry }
      }
    }
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
      const clientKey = clip(textOf(clientId), 200)
      if (clientKey) {
        const existing = state.messages.find(item => item.collaborationId === collabId && item.clientId === clientKey)
        if (existing) {
          if (messageFingerprint(existing) !== messageFingerprint(normalized)) {
            throw coordinationError(409, `clientId ${clientKey} 已用于不同载荷的消息：不能重复落账或唤醒`,
              { code: 'coordination.message-client-conflict', values: { clientId: clientKey } })
          }
          return existing
        }
      }
      const replyId = textOf(replyTo)
      const replyTarget = replyId
        ? state.messages.find(item => item.id === replyId && item.collaborationId === collabId)
        : null
      if (replyId && !replyTarget) {
        throw coordinationError(404, `未知回复消息：${replyId}`, { code: 'coordination.message-reply-unknown', values: { id: replyId } })
      }
      if (replyTarget && replyTarget.toInstanceId) {
        if (!normalized.fromInstanceId || normalized.fromInstanceId !== replyTarget.toInstanceId) {
          throw coordinationError(409, '只有原消息的接收实例可以回应定向消息', {
            code: 'coordination.message-reply-target-mismatch',
            values: { receiver: String(replyTarget.toInstanceId), instance: normalized.fromInstanceId || '' },
          })
        }
        if (!evidence.length) {
          throw coordinationError(400, '定向回应必须携带证据引用', { code: 'coordination.message-reply-evidence-required' })
        }
        if (replyTarget.expectedAction && !resultText) {
          throw coordinationError(400, '定向回应必须携带期望动作结果', { code: 'coordination.message-reply-result-required' })
        }
      }
      const effectiveTarget = targetId || (replyTarget && replyTarget.toInstanceId ? textOf(replyTarget.fromInstanceId) : '')
      const sequence = state.nextMessage
      const id = nextId('M', state.nextMessage)
      state.nextMessage += 1
      const plan = (state.plans ?? []).find(item => item.collaborationId === collabId && item.id === collab.currentPlanId) ?? null
      const task = plan?.tasks?.find(item => item.id === normalized.taskId) ?? null
      const snapshot = {
        seq: sequence,
        planRevision: plan ? Number(plan.revision) || 0 : null,
        taskSnapshot: task ? JSON.parse(JSON.stringify(task)) : null,
      }
      const actionable = messageKind === 'question' || messageKind === 'conflict'
      const message = {
        id, seq: sequence, collaborationId: collabId, fromInstanceId: normalized.fromInstanceId || null, kind: messageKind,
        body: text, taskId: normalized.taskId || null, replyTo: replyId || null,
        bodyMeta: { version: 1, chars: text.length, bytes: Buffer.byteLength(text, 'utf8'),
          sha256: createHash('sha256').update(text).digest('hex'), complete: true },
        bodyRef: `message:${collabId}:${id}`,
        ...(effectiveTarget ? { toInstanceId: effectiveTarget } : {}),
        ...(expected ? { expectedAction: expected } : {}),
        ...(evidence.length ? { evidenceRefs: evidence } : {}),
        ...(claimPack.claims.length ? { claims: claimPack.claims, evidenceBindings: claimPack.evidenceBindings } : {}),
        ...(resultText ? { actionResult: resultText } : {}),
        snapshot,
        ...(bridgeOrigin ? { origin: bridgeOrigin } : {}),
        ...(senderVersion ? { senderVersion } : {}),
        ...(packageRef ? { packageRef } : {}),
        ...(planRevision !== null ? { planRevision } : {}),
        receipts: effectiveTarget ? [normalizeReceipt({ instanceId: effectiveTarget }, effectiveTarget)] : [],
        status: actionable ? 'open' : 'recorded',
        ...(clientKey ? { clientId: clientKey } : {}),
        at, createdBy: actor ?? null,
      }
      state.messages.push(message)
      if (replyTarget) {
        replyTarget.replyIds = Array.isArray(replyTarget.replyIds) ? replyTarget.replyIds : []
        if (!replyTarget.replyIds.includes(id)) replyTarget.replyIds.push(id)
        const receipt = (replyTarget.receipts ?? []).find(item => item.instanceId === normalized.fromInstanceId)
        if (receipt && receipt.instanceId === replyTarget.toInstanceId) {
          advanceReceipt(receipt, 'replied', at)
          if (resolved === true) {
            advanceReceipt(receipt, 'resolved', at)
            replyTarget.status = 'resolved'
            replyTarget.resolvedAt = replyTarget.resolvedAt ?? at
            replyTarget.resolvedBy = actor ?? null
          } else if (replyTarget.status !== 'resolved') replyTarget.status = 'replied'
          receipt.updatedAt = at
        }
      }
      collab.updatedAt = at
      this._event(state, collabId, 'member.message', { messageId: id, kind: messageKind,
        fromInstanceId: message.fromInstanceId, toInstanceId: message.toInstanceId ?? null, taskId: message.taskId },
      { source: message.fromInstanceId ?? actor?.id ?? 'member', pending: actionable,
        mergeKey: actionable ? `message:${messageKind}:${message.taskId ?? 'general'}` : '' })
      return message
    })
  }

  /** @param {{resolutionNote?: string, actor?: any, instanceId?: string}} [options] */
  async resolveMessage(collabId, messageId, options = {}) {
    this.ensureLoaded()
    const { resolutionNote = '', actor = null, instanceId = '' } = options ?? {}
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
      const message = state.messages.find(item => item.id === messageId && item.collaborationId === collabId)
      if (!message) throw coordinationError(404, `未知交流：${messageId}`, { code: 'coordination.message-unknown', values: { id: String(messageId ?? '') } })
      let receipt = null
      if (message.toInstanceId) {
        const who = textOf(instanceId)
        if (!who || who !== message.toInstanceId) {
          throw coordinationError(409, '只有接收实例可以更新定向消息状态', {
            code: 'coordination.message-reader-mismatch',
            values: { instance: who, message: String(messageId ?? '') },
          })
        }
        message.receipts = Array.isArray(message.receipts) ? message.receipts : []
        receipt = message.receipts.find(item => item.instanceId === message.toInstanceId)
        if (!receipt) { receipt = normalizeReceipt({ instanceId: message.toInstanceId }, message.toInstanceId); message.receipts.push(receipt) }
        if (message.status === 'resolved' && receipt.resolvedAt) return message
        advanceReceipt(receipt, 'resolved', at)
        receipt.updatedAt = at
      } else if (message.status === 'resolved') return message
      message.status = 'resolved'
      message.resolvedAt = message.resolvedAt ?? at
      message.resolvedBy = actor ?? null
      message.resolutionNote = clip(textOf(resolutionNote), LIMITS.note)
      if (['question', 'conflict'].includes(message.kind)) this._bumpProgress(state, collab, 'blocker-resolved', at)
      for (const event of state.events) {
        if (event.collaborationId !== collabId || event.kind !== 'member.message' || event.status !== 'pending') continue
        const related = event.payload?.messageId === messageId
          || (Array.isArray(event.payloads) && event.payloads.some(payload => payload?.messageId === messageId))
        if (related) { event.status = 'done'; event.updatedAt = at }
      }
      collab.updatedAt = at
      this._event(state, collabId, 'member.message-resolved', { messageId, note: message.resolutionNote },
        { source: actor?.id ?? 'local-operator' })
      return message
    })
  }

  async markMessageRead(collabId, messageId, { instanceId = '', actor = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
      const message = state.messages.find(item => item.id === messageId && item.collaborationId === collabId)
      if (!message) throw coordinationError(404, `未知交流：${messageId}`, { code: 'coordination.message-unknown', values: { id: String(messageId ?? '') } })
      const who = textOf(instanceId)
      message.receipts = Array.isArray(message.receipts) ? message.receipts : []
      const receipt = message.receipts.find(item => item.instanceId === who)
      if (!message.toInstanceId || !receipt || who !== message.toInstanceId) {
        throw coordinationError(409, '只有定向消息的接收实例可以标记已读', {
          code: 'coordination.message-reader-mismatch',
          values: { instance: who, message: String(messageId ?? '') },
        })
      }
      if (receipt.readAt && receipt.status !== 'pending') return message
      advanceReceipt(receipt, 'read', at)
      receipt.updatedAt = at
      collab.updatedAt = at
      this._event(state, collabId, 'member.message-read', { messageId, instanceId: who },
        { source: who, mergeKey: `message-read:${messageId}:${who}`, pending: false })
      return message
    })
  }

  async recordDeliveryOutcome(collabId, messageId, instanceId, { delivered = false, error = '', actor = null, at: atOverride = '' } = {}) {
    this.ensureLoaded()
    const at = textOf(atOverride) || new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      const message = state.messages.find(item => item.id === messageId && item.collaborationId === collabId)
      if (!message) throw coordinationError(404, `未知交流：${messageId}`, { code: 'coordination.message-unknown', values: { id: String(messageId ?? '') } })
      const who = textOf(instanceId) || textOf(message.toInstanceId)
      message.receipts = Array.isArray(message.receipts) ? message.receipts : []
      let receipt = message.receipts.find(item => item.instanceId === who)
      if (!receipt) {
        if (who !== message.toInstanceId) {
          throw coordinationError(409, '只有定向消息的接收实例可被投递', {
            code: 'coordination.message-reader-mismatch', values: { instance: who, message: String(messageId ?? '') },
          })
        }
        receipt = normalizeReceipt({ instanceId: who }, who)
        message.receipts.push(receipt)
      }
      if (delivered && receipt.deliveredAt) return { changed: false, message }
      receipt.deliveryAttempts = (Number(receipt.deliveryAttempts) || 0) + 1
      receipt.updatedAt = at
      collab.updatedAt = at
      if (delivered) {
        receipt.deliveryStatus = 'delivered'
        receipt.lastDeliveryError = null
        receipt.retryable = false
        advanceReceipt(receipt, 'delivered', at)
        this._event(state, collabId, 'member.message-delivered', { messageId, instanceId: who, deliveryAttempts: receipt.deliveryAttempts },
          { source: who, mergeKey: `message-delivery:${messageId}:${who}`, pending: false })
      } else {
        receipt.deliveryStatus = 'failed'
        receipt.lastDeliveryError = clip(textOf(error), 300) || 'delivery failed'
        receipt.retryable = true
        this._event(state, collabId, 'member.message-delivery-failed', { messageId, instanceId: who, reasonCode: 'coordination.message-delivery-failed' },
          { source: who, mergeKey: `message-delivery-failed:${messageId}:${who}`, pending: false })
      }
      return { changed: true, message }
    })
  }

  /**
   * Read one bounded page of a complete stored message original. Read-only; order is stable by UTF-16 offset.
   * @param {string} collabId
   * @param {{ messageId?: string, cursor?: string, limit?: number }} [options]
   */
  async messagePage(collabId, { messageId, cursor, limit } = {}) {
    this.ensureLoaded()
    const state = this.state
    this._requireCollaboration(state, collabId)
    const id = textOf(messageId)
    const item = state.messages.find(entry => entry.id === id && entry.collaborationId === collabId)
    if (!item) throw coordinationError(404, `未知交流：${id}`, { code: 'coordination.message-unknown', values: { id } })
    const integrity = typeof item.body === 'string' ? messageBodyIntegrity(item.body, item.bodyMeta) : null
    if (!integrity) {
      if (!isObject(item.bodyMeta) || item.bodyMeta.complete !== true) {
        throw coordinationError(409, `消息 ${id} 的历史原文未留存完整标记，无法回读`, { code: 'coordination.message-body-unavailable', values: { id } })
      }
      throw coordinationError(409, `消息 ${id} 的原文与存档摘要不一致`, { code: 'coordination.message-body-mismatch', values: { id } })
    }
    const bodyRef = textOf(item.bodyRef) || `message:${collabId}:${id}`
    let offset = 0
    if (cursor !== undefined && cursor !== null && String(cursor) !== '') {
      const decoded = decodeMessageCursor(cursor)
      const valid = isObject(decoded) && decoded.v === 1 && decoded.kind === 'message-body'
        && decoded.collaborationId === collabId && decoded.messageId === id && decoded.sha256 === integrity.sha256
        && Number.isInteger(decoded.offset) && decoded.offset >= 0 && decoded.offset <= item.body.length
        && !cursorInsideSurrogatePair(item.body, decoded.offset)
      if (!valid) throw coordinationError(400, '原文游标无效或与当前消息不匹配', { code: 'coordination.message-cursor-invalid' })
      offset = decoded.offset
    }
    const requested = Number(limit)
    const maxChars = Number.isInteger(requested) && requested > 0
      ? Math.min(requested, MESSAGE_PAGE_MAX_CHARS) : MESSAGE_PAGE_DEFAULT_CHARS
    const text = sliceMessagePage(item.body, offset, maxChars)
    const nextOffset = offset + text.length
    const hasMore = nextOffset < item.body.length
    const nextCursor = hasMore ? encodeMessageCursor({ v: 1, kind: 'message-body', collaborationId: collabId,
      messageId: id, offset: nextOffset, sha256: integrity.sha256 }) : null
    return {
      collaborationId: collabId, messageId: id, bodyRef, bodyStatus: 'complete',
      text, offset, bytes: Buffer.byteLength(text, 'utf8'), nextCursor, hasMore, done: !hasMore,
      totalChars: integrity.chars, totalBytes: integrity.bytes, sha256: integrity.sha256,
    }
  }

  /**
   * @param {string} collabId
   * @param {{ fromSeq?: number, toSeq?: number, cursor?: string, limit?: number }} [range]
   */
  async backfillMessages(collabId, { fromSeq, toSeq, cursor, limit } = {}) {
    this.ensureLoaded()
    const from = Number(fromSeq)
    const to = Number(toSeq)
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) {
      throw coordinationError(400, '补读区间无效：需要 fromSeq <= toSeq 的正整数', {
        code: 'coordination.message-backfill-range-invalid', values: { from: String(fromSeq ?? ''), to: String(toSeq ?? '') },
      })
    }
    const state = this.state
    this._requireCollaboration(state, collabId)
    let afterSeq = from - 1
    if (cursor !== undefined && cursor !== null && String(cursor) !== '') {
      const decoded = decodeMessageCursor(cursor)
      const valid = isObject(decoded) && decoded.v === 1 && decoded.kind === 'message-backfill'
        && decoded.collaborationId === collabId && decoded.fromSeq === from && decoded.toSeq === to
        && Number.isInteger(decoded.afterSeq) && decoded.afterSeq >= from - 1 && decoded.afterSeq <= to
      if (!valid) throw coordinationError(400, '补读游标无效或与区间不匹配', { code: 'coordination.message-backfill-cursor-invalid' })
      afterSeq = decoded.afterSeq
    }
    const seen = new Set()
    const all = []
    for (const item of state.messages.filter(entry => entry.collaborationId === collabId && entry.seq >= from && entry.seq <= to)
      .sort((a, b) => Number(a.seq) - Number(b.seq))) {
      if (seen.has(item.seq)) continue
      seen.add(item.seq)
      all.push(item)
    }
    const requestedLimit = Number(limit)
    const maxMessages = Number.isInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, MESSAGE_BACKFILL_LIMIT) : MESSAGE_BACKFILL_LIMIT
    const messages = []
    let bytes = 0
    let hasMore = false
    for (const item of all) {
      if (Number(item.seq) <= afterSeq) continue
      if (messages.length >= maxMessages) { hasMore = true; break }
      const projected = storedMessageView(this.stateDir, item)
      const size = Buffer.byteLength(String(projected.bodyPreview ?? ''), 'utf8')
      if (messages.length && bytes + size > MESSAGE_BACKFILL_MAX_BYTES) { hasMore = true; break }
      const receipts = Array.isArray(item.receipts) ? item.receipts.map(receipt => normalizeReceipt(receipt, item.toInstanceId))
        : (item.toInstanceId ? [normalizeReceipt({ instanceId: item.toInstanceId }, item.toInstanceId)] : [])
      messages.push({ ...projected, receipts })
      bytes += size
    }
    const lastSeq = messages.length ? Number(messages[messages.length - 1].seq) : afterSeq
    if (!hasMore && all.some(item => Number(item.seq) > lastSeq)) hasMore = true
    const nextCursor = hasMore ? encodeMessageCursor({ v: 1, kind: 'message-backfill', collaborationId: collabId,
      fromSeq: from, toSeq: to, afterSeq: lastSeq }) : null
    return {
      collaborationId: collabId, fromSeq: from, toSeq: to, messages, hasMore, done: !hasMore, nextCursor,
      missingRanges: computeMissingRanges(all.map(item => Number(item.seq)), from, to),
    }
  }

  /** @param {any} [options] */
  async resolveSuggestion(collabId, suggestionId, options = {}) {
    const { status, note = '', actor = null } = options ?? {}
    this.ensureLoaded()
    if (!['accepted', 'rejected'].includes(status)) {
      throw coordinationError(400, `建议只能接受或拒绝`, { code: 'coordination.suggestion-status-invalid' })
    }
    const at = new Date().toISOString()
    return this.atomic(state => {
      const suggestion = state.suggestions.find(item => item.id === suggestionId && item.collaborationId === collabId)
      if (!suggestion) throw coordinationError(404, `未知建议：${suggestionId}`, { code: 'coordination.suggestion-unknown', values: { id: String(suggestionId ?? '') } })
      if (suggestion.status !== 'open') throw coordinationError(409, `建议已处理：${suggestion.status}`, { code: 'coordination.suggestion-closed', values: { status: suggestion.status } })
      suggestion.status = status
      suggestion.resolutionNote = clip(textOf(note), LIMITS.note)
      suggestion.resolvedAt = at
      suggestion.resolvedBy = actor ?? null
      for (const event of state.events) {
        if (event.collaborationId === collabId && event.kind === 'member.suggestion'
          && event.status === 'pending' && event.payload?.suggestionId === suggestionId) {
          event.status = 'done'
          event.updatedAt = at
        }
      }
      const collab = this._requireCollaboration(state, collabId)
      collab.updatedAt = at
      this._event(state, collabId, 'member.suggestion-resolved', { suggestionId, status, note: suggestion.resolutionNote },
        { source: actor?.id ?? 'local-operator' })
      return suggestion
    })
  }

  /**
   * 解除协同运行中的等待链。决定不可变，动作与恢复步骤落在同一持久 outbox；
   * 同 requestId 同输入幂等返回原决定，异输入或陈旧快照返回 409。
   */
  async resolveWait(collabId, payload = {}, { peer = null, validateReassign = null } = {}) {
    this.ensureLoaded()
    if (!peer?.id || !textOf(peer.id) || peer.signal?.aborted) {
      throw coordinationError(403, '解除等待需要已认证的操作者', { code: 'coordination.wait.forbidden' })
    }
    const action = textOf(payload.action)
    if (!WAIT_ACTIONS.includes(action)) {
      throw coordinationError(400, `未知等待解除动作：${action || '（空）'}`, { code: 'coordination.wait.action-invalid', values: { action } })
    }
    const reason = textOf(payload.reason)
    if (!reason) throw coordinationError(400, '解除等待必须填写理由', { code: 'coordination.wait.reason-required' })
    const operator = {
      kind: textOf(peer.kind) || 'peer', id: String(peer.id), ...(textOf(peer.name) ? { name: textOf(peer.name) } : {}),
    }
    const requestId = textOf(payload.requestId) || `auto-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const input = {
      action,
      cycleId: textOf(payload.cycleId),
      snapshotHash: textOf(payload.snapshotHash),
      messageId: textOf(payload.messageId),
      taskId: textOf(payload.taskId),
      dependsOnTaskId: textOf(payload.dependsOnTaskId ?? payload.dependsOn),
      targetInstanceId: textOf(payload.targetInstanceId),
      confirm: payload.confirm === true,
      impact: textOf(payload.impact),
      reason,
      operatorId: operator.id,
    }
    const inputHash = waitHash(input)
    const at = new Date().toISOString()
    return this.atomic(async state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
      if (goalAccessStatus(this.stateDir, peer, ['engine', 'goal', collab.goalId]) !== 0) {
        throw coordinationError(403, '无权解除该协同的等待链', { code: 'coordination.wait.forbidden' })
      }
      const existing = (state.waitDecisions ?? []).find(item => item.collaborationId === collabId && item.requestId === requestId)
      if (existing) {
        if (existing.inputHash === inputHash) return { decision: existing, replay: true, cycle: null }
        throw coordinationError(409, '同一 requestId 的解除输入不同：拒绝重放', { code: 'coordination.wait.request-conflict' })
      }
      const cycles = computeWaitCycles(state, collab)
      const requestedCycleId = textOf(payload.cycleId)
      const cycle = requestedCycleId
        ? cycles.find(item => item.id === requestedCycleId)
        : (cycles.length === 1 ? cycles[0] : null)
      if (!cycle) {
        throw coordinationError(409, '等待链已变化或已解除，请刷新后重试', { code: 'coordination.wait.cycle-stale' })
      }
      if (textOf(payload.snapshotHash) && textOf(payload.snapshotHash) !== cycle.snapshotHash) {
        throw coordinationError(409, '等待链快照已过期，请刷新后重试', { code: 'coordination.wait.cycle-stale' })
      }
      const plan = state.plans.find(item => item.collaborationId === collabId && item.id === collab.currentPlanId) ?? null
      const currentTarget = this._currentTargetOf(collab)
      const targetInput = textOf(payload.target ?? payload.expectedTarget)
      const targetStale = Boolean(targetInput) && targetInput !== currentTarget
      const planStale = Boolean(plan && ((textOf(payload.planId) && textOf(payload.planId) !== plan.id)
        || (payload.planRevision !== undefined && Number(payload.planRevision) !== Number(plan.revision))))
      if (targetStale || planStale) {
        const targetOnly = targetStale && !planStale
        const reasonCode = targetOnly ? 'contract-changed' : 'plan-revision-changed'
        const version = {
          ...(textOf(payload.planId) ? { planId: textOf(payload.planId) } : {}),
          ...(payload.planRevision !== undefined ? { planRevision: Number(payload.planRevision) } : {}),
          ...(targetInput ? { target: targetInput } : {}),
        }
        await this.staleArchive.append({
          scope: 'coordination', goalId: collab.goalId ?? '', target: targetInput || currentTarget,
          version, currentVersion: versionOfPlan(plan, currentTarget), inputKind: 'wait-resolution', requestId,
          messageId: textOf(payload.messageId),
          payload: { action, reason, cycleId: textOf(payload.cycleId), planId: textOf(payload.planId), planRevision: payload.planRevision },
          reasonCode, reason: staleReasonText(reasonCode),
          source: operator.id, arrivedAt: at,
        })
        throw coordinationError(409, '计划或等待链快照已过期，请刷新后重试', { code: 'coordination.wait.cycle-stale' })
      }
      const taskOf = id => (plan?.tasks ?? []).find(task => task.id === id) ?? null
      const steps = []
      const facts = {}
      const withdrawMessage = message => {
        if (!message || message.status !== 'open') return
        message.status = 'withdrawn'
        message.withdrawnAt = at
        message.withdrawnBy = operator
        message.withdrawReason = clip(reason, LIMITS.reason)
        for (const event of state.events) {
          if (event.collaborationId !== collabId || event.kind !== 'member.message' || event.status !== 'pending') continue
          const related = event.payload?.messageId === message.id
            || (Array.isArray(event.payloads) && event.payloads.some(item => item?.messageId === message.id))
          if (related) { event.status = 'done'; event.updatedAt = at }
        }
      }
      if (action === 'cancel_wait') {
        const responseEdges = cycle.edges.filter(edge => edge.reason === 'response')
        const wanted = textOf(payload.messageId)
        const edge = wanted ? responseEdges.find(item => item.messageId === wanted) : responseEdges[0]
        if (!edge) {
          throw coordinationError(409, '该等待链没有可取消的回应等待（依赖等待请用打破依赖）', { code: 'coordination.wait.action-not-applicable' })
        }
        const message = state.messages.find(item => item.id === edge.messageId && item.collaborationId === collabId)
        if (!message || message.status !== 'open') {
          throw coordinationError(409, '回应等待已结束或已撤销', { code: 'coordination.wait.message-not-open' })
        }
        withdrawMessage(message)
        facts.messageId = message.id
        facts.messageKind = message.kind
        facts.fromInstanceId = message.fromInstanceId ?? null
        facts.toInstanceId = message.toInstanceId ?? null
        facts.taskId = message.taskId ?? null
        steps.push({ kind: 'notify_withdrawn', payload: {
          messageId: message.id, kind: message.kind, reason,
          fromInstanceId: message.fromInstanceId ?? null, toInstanceId: message.toInstanceId ?? null,
          taskId: message.taskId ?? null, messageBody: clip(textOf(message.body), LIMITS.note),
          messageAt: message.at ?? null,
        } })
      } else if (action === 'reassign') {
        const taskId = textOf(payload.taskId)
        const cycleTaskIds = new Set(cycle.edges.flatMap(item => [item.taskId, item.blockerTaskId].filter(Boolean)))
        if (!taskId || !cycleTaskIds.has(taskId)) {
          throw coordinationError(409, '只能改派等待链上的任务', { code: 'coordination.wait.action-not-applicable' })
        }
        const task = taskOf(taskId)
        if (!task) throw coordinationError(404, `计划中没有任务：${taskId}`, { code: 'coordination.task-unknown', values: { id: taskId } })
        if (plan && planDependencyCycle(plan.tasks)) {
          throw coordinationError(409, '依赖互等不能仅靠改派解除：请打破依赖或终止任务', {
            code: 'coordination.wait.dependency-cycle-requires-break',
          })
        }
        if (!task.instanceId) throw coordinationError(409, '任务还没有执行实例，不能改派', { code: 'coordination.wait.no-assignee' })
        if (mandatoryTask(task)) {
          throw coordinationError(409, '必需任务不能移除改派：保留必需任务或调整计划后再处理', {
            code: 'coordination.wait.required-task', values: { task: taskId },
          })
        }
        if (task.status === 'active' || task.ticketId || ['succeeded', 'failed', 'stopped', 'obsolete'].includes(task.status)) {
          throw coordinationError(409, '原任务有在飞/保留工单或已结束：先停止并核对后再改派', {
            code: 'coordination.wait.task-inflight', values: { task: taskId },
          })
        }
        if ((collab.budget?.reservations ?? []).some(entry =>
          entry.instanceId === task.instanceId && ['reserved', 'unknown'].includes(entry.state))) {
          throw coordinationError(409, '原实例仍有在飞或未核对运行：先停止并核对', { code: 'coordination.wait.run-inflight' })
        }
        const targetInstanceId = textOf(payload.targetInstanceId)
        if (!targetInstanceId) throw coordinationError(400, '改派必须指定目标实例', { code: 'coordination.wait.target-required' })
        if (targetInstanceId === task.instanceId) {
          throw coordinationError(409, '改派目标不能是当前实例', { code: 'coordination.wait.target-same' })
        }
        if (collab.coordinatorInstanceId && targetInstanceId === collab.coordinatorInstanceId) {
          throw coordinationError(409, '改派目标不能是协调者', { code: 'coordination.wait.target-coordinator' })
        }
        if (typeof validateReassign === 'function') {
          await validateReassign(targetInstanceId, { collabId, task, collab })
        }
        // 改派后原实例不再承担该任务，涉及它的未解决回应等待随之撤销。
        const withdrawnMessageIds = []
        for (const message of state.messages) {
          if (message.collaborationId !== collabId || message.status !== 'open' || !['question', 'conflict'].includes(message.kind)) continue
          if (message.fromInstanceId !== task.instanceId && message.toInstanceId !== task.instanceId
            && message.taskId !== task.id) continue
          withdrawMessage(message)
          withdrawnMessageIds.push(message.id)
        }
        facts.taskId = task.id
        facts.taskTitle = task.title ?? task.id
        facts.fromInstanceId = task.instanceId
        facts.roleId = task.roleId ?? null
        facts.planId = plan?.id ?? null
        facts.planRevision = plan?.revision ?? null
        facts.targetInstanceId = targetInstanceId
        facts.withdrawnMessageIds = withdrawnMessageIds
        steps.push({ kind: 'reassign_task', payload: {
          taskId: task.id, taskTitle: task.title, fromInstanceId: task.instanceId,
          fromInstanceTaskId: task.instanceTaskId ?? null, targetInstanceId,
          planId: plan?.id ?? null, planRevision: plan?.revision ?? null,
          title: task.title, description: task.description ?? '', roleId: task.roleId,
          roleVersion: task.roleVersion ?? null, requiredOutputs: task.requiredOutputs ?? [],
          kind: task.kind ?? 'task', inputVersion: task.inputVersion ?? '', priority: task.priority ?? 0,
          nodeId: task.nodeId ?? '', taskRole: task.taskRole ?? '',
          dependsOn: [...(task.dependsOn ?? [])],
        } })
      } else if (action === 'break_dependency') {
        if (payload.confirm !== true) {
          throw coordinationError(409, '打破依赖须显式确认并走计划修订', { code: 'coordination.wait.confirm-required' })
        }
        const depTaskId = textOf(payload.dependsOnTaskId ?? payload.dependsOn)
        const wantedTask = textOf(payload.taskId)
        const edge = cycle.edges.find(item => item.reason === 'dependency'
          && (!wantedTask || item.taskId === wantedTask)
          && (!depTaskId || item.blockerTaskId === depTaskId))
        if (!edge) {
          throw coordinationError(409, '该等待链没有可移除的依赖边', { code: 'coordination.wait.action-not-applicable' })
        }
        const task = taskOf(edge.taskId)
        if (!plan) throw coordinationError(409, '协同还没有已采纳计划', { code: 'coordination.no-adopted-plan' })
        if (!task || !(task.dependsOn ?? []).includes(edge.blockerTaskId)) {
          throw coordinationError(409, '依赖关系已变化，请刷新后重试', { code: 'coordination.wait.cycle-stale' })
        }
        if (mandatoryTask(task)) facts.requiredOutputs = task.requiredOutputs ?? []
        facts.taskId = task.id
        facts.dependsOnTaskId = edge.blockerTaskId
        facts.planId = plan.id
        facts.planRevision = plan.revision
        steps.push({ kind: 'revise_plan', payload: {
          planId: plan.id, planRevision: plan.revision, taskId: task.id, dependsOnTaskId: edge.blockerTaskId,
          title: `解除等待依赖：${task.title} 不再等待 ${edge.blockerTitle ?? edge.blockerTaskId}`,
          rationale: reason,
        } })
      } else if (action === 'terminate') {
        const wanted = textOf(payload.taskId)
        const cycleTaskIds = [...new Set(cycle.edges.flatMap(edge =>
          [edge.taskId, edge.blockerTaskId].filter(Boolean)))]
        const targetIds = wanted ? [wanted] : cycleTaskIds
        if (wanted && !cycleTaskIds.includes(wanted)) {
          throw coordinationError(409, '只能终止等待链上的任务', { code: 'coordination.wait.action-not-applicable' })
        }
        const targets = targetIds.map(taskOf).filter(task => task && !['succeeded', 'failed', 'stopped', 'obsolete'].includes(task.status))
        if (!targets.length) throw coordinationError(409, '等待链上没有可终止的任务', { code: 'coordination.wait.action-not-applicable' })
        for (const task of targets) {
          if (mandatoryTask(task) && !canCancelRequiredTask(this.stateDir, peer, collab.goalId)) {
            throw coordinationError(403, '缺少该目标的必需任务取消授权', { code: 'coordination.cancel-forbidden' })
          }
          if (!task.ticketId && (task.status === 'active' || (collab.budget?.reservations ?? []).some(entry =>
            entry.instanceId === task.instanceId && ['reserved', 'unknown'].includes(entry.state)))) {
            throw coordinationError(409, '任务仍有在飞或未核对运行：先在既有运行入口停止并核对', {
              code: 'coordination.wait.task-inflight', values: { task: task.id },
            })
          }
        }
        facts.taskIds = targets.map(task => task.id)
        const withdrawnMessageIds = []
        for (const task of targets) {
          for (const message of state.messages) {
            if (message.collaborationId !== collabId || message.status !== 'open' || !['question', 'conflict'].includes(message.kind)) continue
            const related = message.taskId === task.id
              || (task.instanceId && (message.fromInstanceId === task.instanceId || message.toInstanceId === task.instanceId))
            if (!related) continue
            withdrawMessage(message)
            withdrawnMessageIds.push(message.id)
          }
        }
        facts.withdrawnMessageIds = [...new Set(withdrawnMessageIds)]
        for (const task of targets) {
          steps.push({ kind: 'terminate_task', payload: {
            taskId: task.id, taskTitle: task.title, ticketId: task.ticketId ?? null,
            planId: plan?.id ?? null, planRevision: plan?.revision ?? null, mandatory: mandatoryTask(task),
            cancellationReason: clip(reason, LIMITS.note),
            cancellationImpact: clip(textOf(payload.impact) || reason, LIMITS.note),
          } })
        }
      }
      steps.push({ kind: 'resume', payload: { cycleId: cycle.id } })
      let decisionId = nextId('WD', state.nextWaitDecision)
      state.nextWaitDecision += 1
      while ((state.waitDecisions ?? []).some(item => item.id === decisionId)) {
        decisionId = nextId('WD', state.nextWaitDecision)
        state.nextWaitDecision += 1
      }
      const stepKeys = steps.map(step => `wait:${decisionId}:${step.kind}${step.kind === 'terminate_task' ? `:${step.payload.taskId}` : ''}`)
      const existingKeys = new Set((state.waitOutbox ?? []).map(step => step.key))
      if (new Set(stepKeys).size !== stepKeys.length || stepKeys.some(key => existingKeys.has(key))) {
        throw coordinationError(409, '恢复步骤键已存在：拒绝重复落账', { code: 'coordination.wait.outbox-duplicate' })
      }
      const decision = {
        id: decisionId, collaborationId: collabId, requestId, inputHash, action,
        cycleId: cycle.id, cycleSnapshot: JSON.parse(JSON.stringify(cycle)),
        reason: clip(reason, LIMITS.reason), operator, at,
        before: { cycles: cycles.map(item => ({ id: item.id, snapshotHash: item.snapshotHash })), planId: plan?.id ?? null },
        facts,
      }
      state.waitDecisions.push(decision)
      for (const step of steps) {
        const suffix = step.kind === 'terminate_task' ? `:${step.payload.taskId}` : ''
        state.waitOutbox.push({
          key: `wait:${decisionId}:${step.kind}${suffix}`, decisionId, collaborationId: collabId,
          action, kind: step.kind, payload: step.payload, status: 'pending', attempts: 0,
          createdAt: at, updatedAt: at,
        })
      }
      collab.updatedAt = at
      this._event(state, collabId, 'wait.resolved', {
        decisionId, action, cycleId: cycle.id, operatorId: operator.id, reason: decision.reason,
      }, { source: operator.id, mergeKey: `wait-resolved:${decisionId}` })
      return { decision, replay: false, cycle }
    })
  }

  async waitOutboxForDecision(decisionId) {
    this.ensureLoaded()
    return (this.state.waitOutbox ?? []).filter(step => step.decisionId === decisionId).map(step => JSON.parse(JSON.stringify(step)))
  }

  async pendingWaitOutbox() {
    this.ensureLoaded()
    return (this.state.waitOutbox ?? []).filter(step => ['pending', 'failed'].includes(step.status))
      .map(step => JSON.parse(JSON.stringify(step)))
  }

  async updateWaitOutboxStep(key, patch = {}, { allowUnknown = false } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const step = (state.waitOutbox ?? []).find(item => item.key === key)
      if (!step) throw coordinationError(404, `未知等待恢复步骤：${key}`, { code: 'coordination.wait.outbox-unknown' })
      if (step.status === 'done') return step
      if (step.status === 'unknown' && !(allowUnknown === true || patch.reconcile === true)) return step
      if (patch.status !== undefined && !WAIT_OUTBOX_STATUSES.includes(patch.status)) {
        throw coordinationError(400, `恢复步骤状态不合法：${patch.status}`, { code: 'coordination.wait.outbox-status-invalid' })
      }
      if (patch.status !== undefined) step.status = patch.status
      if (patch.attempts !== undefined) step.attempts = Math.max(0, Number(patch.attempts) || 0)
      if (patch.note !== undefined) step.note = clip(textOf(patch.note), LIMITS.note)
      if (patch.result !== undefined) step.result = patch.result
      if (patch.reconcile === true) {
        step.reconcile = true
        step.reconciledAt = at
        step.reconciledBy = patch.reconciledBy ?? null
        step.reconcileReason = clip(textOf(patch.reconcileReason), LIMITS.reason)
      }
      step.updatedAt = at
      return step
    })
  }

  /** 解除动作 outbox 的 unknown 核对：仅在操作者明确确认运行已退出后，将预算 unknown 预留落为 consumed。 */
  async confirmWaitRunExit(collabId, instanceId, { actor = null, reason = '' } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      const entries = (collab.budget?.reservations ?? []).filter(entry =>
        entry.instanceId === instanceId && entry.state === 'unknown')
      for (const entry of entries) {
        Object.assign(entry, {
          state: 'consumed', usageReported: false, reconciledAt: at, reconciledBy: actor?.id ?? null,
          reconcileReason: clip(textOf(reason), LIMITS.reason),
        })
      }
      if (entries.length) {
        this._event(state, collabId, 'wait.run-exit-confirmed', {
          instanceId: instanceId ?? null, reservationIds: entries.map(entry => entry.id),
          operatorId: actor?.id ?? null, reason: clip(textOf(reason), LIMITS.reason),
        }, { source: actor?.id ?? 'wait-reconcile' })
        collab.updatedAt = at
      }
      return entries
    })
  }

  async submitConclusion(collabId, input = {}, { actor = null } = {}) {
    this.ensureLoaded()
    const summary = textOf(input.summary)
    if (!summary) throw coordinationError(400, '结论包摘要不能为空', { code: 'coordination.conclusion-summary-required' })
    const listField = key => listOf(input[key], 30).map(item => clip(item, 1000))
    const evidenceRefs = listOf(input.evidenceRefs, LIMITS.evidenceRefs)
    const deliverables = normalizeDeliverables(input.deliverables)
    const fields = {
      confirmed: listField('confirmed'),
      counterEvidence: listField('counterEvidence'),
      openQuestions: listField('openQuestions'),
      designChoices: listField('designChoices'),
      impact: listField('impact'),
      verification: listField('verification'),
      nextSteps: listField('nextSteps'),
      problems: listField('problems'),
      options: listField('options'),
      acIds: listField('acIds'),
      risks: listField('risks'),
      steps: listField('steps'),
      evidenceRefs,
      deliverables,
    }
    const at = new Date().toISOString()
    return this.atomic(async state => {
      const collab = this._requireCollaboration(state, collabId)
      if (collab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
      if (input.planId !== collab.currentPlanId) {
        throw coordinationError(409, '结论版本已失效', { code: 'coordination.conclusion-stale' })
      }
      const { plan, cancellations } = await closureFacts(state, collab, null, fields, this.stateDir)
      const claimPack = normalizeClaims(Array.isArray(input.claims) ? input.claims : [], {
        now: at, actor, goalId: collab.goalId, planId: plan.id, planRevision: plan.revision,
        stateDir: this.stateDir, target: this._currentTargetOf(collab),
      })
      if (!claimPack.ok) {
        const error = claimPack.errors[0] ?? { code: 'evidence.claim-invalid', field: 'claims' }
        throw coordinationError(400, `证据主张无效：${error.code}（${error.field}）`,
          { code: 'coordination.claim-invalid', values: { detail: `${error.code}:${error.field}` } })
      }
      const target = this._currentTargetOf(collab)
      const ledger = await this._ledgerFor(collab, plan, target)
      const evaluation = evaluateConsensus({
        claims: claimPack.claims, stateDir: this.stateDir, ledger,
        goalId: collab.goalId, planId: plan.id, planRevision: plan.revision, target,
      })
      const id = nextId('CN', state.nextConclusion)
      state.nextConclusion += 1
      const conclusion = {
        id, collaborationId: collabId, planId: plan.id, planRevision: plan.revision, status: 'submitted', cancellations,
        summary: clip(summary, LIMITS.summary),
        ...fields,
        ...(claimPack.claims.length ? { claims: claimPack.claims, evidenceBindings: claimPack.evidenceBindings } : {}),
        evaluation,
        taskSummary: (plan.tasks ?? []).reduce((acc, task) => { acc[task.status] = (acc[task.status] ?? 0) + 1; return acc }, {}),
        submittedAt: at, submittedBy: actor ?? null,
      }
      state.conclusions.push(conclusion)
      collab.lastConclusionId = id
      collab.updatedAt = at
      this._event(state, collabId, 'conclusion.submitted', { conclusionId: id, planId: plan.id },
        { source: actor?.id ?? 'coordinator' })
      return conclusion
    })
  }

  async _ledgerFor(collab, plan = null, target = '') {
    const expected = { goalId: collab.goalId, planId: textOf(plan?.id), planRevision: Number(plan?.revision ?? 0), target: textOf(target) }
    if (typeof this.evaluateEvidence !== 'function') {
      return { outcome: 'unverified', reason: 'evaluation-unavailable', acs: [], ...expected }
    }
    try {
      const ledger = await this.evaluateEvidence({ goalId: collab.goalId, collaborationId: collab.id,
        planId: expected.planId, planRevision: expected.planRevision, target: expected.target })
      return isObject(ledger) ? ledger : { outcome: 'unverified', reason: 'evaluation-invalid', acs: [], ...expected }
    } catch (error) {
      return { outcome: 'blocked', reason: error instanceof Error ? error.message : String(error), acs: [], ...expected }
    }
  }

  async decideConclusion(collabId, conclusionId, { accept = false, note = '', actor = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(async state => {
      const conclusion = state.conclusions.find(item => item.id === conclusionId && item.collaborationId === collabId)
      if (!conclusion) throw coordinationError(404, `未知结论包：${conclusionId}`, { code: 'coordination.conclusion-unknown', values: { id: String(conclusionId ?? '') } })
      if (!['submitted', 'pending', 'suggestion'].includes(conclusion.status)) {
        throw coordinationError(409, `结论包当前为 ${conclusion.status}`, { code: 'coordination.conclusion-decided', values: { status: conclusion.status } })
      }
      const collab = this._requireCollaboration(state, collabId)
      if (!accept && !['submitted'].includes(conclusion.status)) {
        throw coordinationError(409, `结论包当前为 ${conclusion.status}`, { code: 'coordination.conclusion-decided', values: { status: conclusion.status } })
      }
      if (accept) {
        if (collab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
        if (collab.status === 'paused') throw coordinationError(409, '协同已暂停', { code: 'coordination.paused' })
        const { plan } = await closureFacts(state, collab, conclusion, null, this.stateDir)
        const target = this._currentTargetOf(collab)
        const ledger = await this._ledgerFor(collab, plan, target)
        const evaluation = evaluateConsensus({
          claims: Array.isArray(conclusion.claims) ? conclusion.claims : [], stateDir: this.stateDir, ledger,
          goalId: collab.goalId, planId: plan.id, planRevision: plan.revision, target,
        })
        if (!isObject(conclusion.submittedEvaluation)) {
          conclusion.submittedEvaluation = isObject(conclusion.evaluation)
            ? JSON.parse(JSON.stringify(conclusion.evaluation)) : null
        }
        conclusion.evaluation = evaluation
        if (!evaluation.ready) {
          conclusion.rejectionHistory = Array.isArray(conclusion.rejectionHistory) ? conclusion.rejectionHistory : []
          conclusion.rejectionHistory.push({
            at, by: actor ?? null, action: 'accept', outcome: 'rejected',
            blockers: JSON.parse(JSON.stringify(evaluation.blockers ?? [])),
            reasonCodes: [...new Set((evaluation.blockers ?? []).map(blocker => /** @type {any} */ (blocker).reasonCode ?? blocker.code))],
            evaluationDigest: createHash('sha256').update(JSON.stringify(evaluation)).digest('hex'),
          })
          conclusion.status = evaluation.status === 'suggestion' ? 'suggestion' : 'pending'
          conclusion.decidedAt = at
          conclusion.decidedBy = actor ?? null
          conclusion.decisionNote = clip(textOf(note), LIMITS.note)
          collab.updatedAt = at
          const staleEvidence = evaluation.blockers.some(blocker => ['evidence.stale', 'evidence.missing', 'evidence.unbound', 'consensus.verified-evidence-invalid'].includes(blocker.code))
          this._event(state, collabId, staleEvidence ? 'conclusion.evidence-stale' : 'conclusion.not-ready',
            { conclusionId, status: conclusion.status, blockers: evaluation.blockers.map(blocker => blocker.code),
              reasonCodes: conclusion.rejectionHistory.at(-1).reasonCodes,
              suggestions: evaluation.suggestions.length }, { source: actor?.id ?? 'local-operator' })
          return { ...conclusion, accepted: false }
        }
      }
      conclusion.status = accept ? 'accepted' : 'rejected'
      conclusion.decidedAt = at
      conclusion.decidedBy = actor ?? null
      conclusion.decisionNote = clip(textOf(note), LIMITS.note)
      if (accept) {
        collab.status = 'closed'
        collab.closedAt = at
        this._settlePendingEvents(state, collabId, at)
      }
      collab.updatedAt = at
      this._event(state, collabId, accept ? 'conclusion.accepted' : 'conclusion.rejected',
        { conclusionId, note: conclusion.decisionNote }, { source: actor?.id ?? 'local-operator' })
      return { ...conclusion, accepted: accept === true }
    })
  }
}
