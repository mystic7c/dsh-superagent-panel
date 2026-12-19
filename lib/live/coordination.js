/**
 * 协同与专职协调者台账：协同单元、计划/团队修订、成员建议、协调事件与结论包。
 *
 * 产品设计 §3.3/§4.2/§5.3/§6：协调者固定为独立 Agent 实例，负责提出计划、组织任务与依赖、处理事件和提交结论；
 * 不承接同协同的调查/实验/实施/独立复核。计划初始必须被采纳；普通只读调整可在明确授权后自动采用；
 * 新岗位/改派/收口等受保护变化等待人工采纳。本文件只做状态与校验，跨岗位/实例的写入由 Engine 调用 RoleStore 完成。
 */
import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { canCancelRequiredTask } from './goal-access.js'
import { serial } from '../util.js'
import { renameDurable, writeFileDurable } from './durable.js'

export const COORDINATION_FILE_NAME = 'coordination.json'
export const COORDINATION_FILE_VERSION = 1
export const COLLABORATION_STATUSES = Object.freeze(['preparing', 'active', 'paused', 'closed'])
export const PLAN_STATUSES = Object.freeze(['proposed', 'adopted', 'rejected', 'superseded'])
export const PLAN_CHANGE_CLASSES = Object.freeze(['initial', 'ordinary', 'protected'])
export const PLAN_TASK_STATUSES = Object.freeze(['planned', 'waiting', 'ready', 'active', 'succeeded', 'failed', 'stopped', 'obsolete'])
export const AUTO_ADOPT_CATEGORIES = Object.freeze(['ordinary', 'initial'])
export const SUGGESTION_KINDS = Object.freeze(['reinforce', 'exit', 'replace'])
export const MESSAGE_KINDS = Object.freeze(['observation', 'question', 'answer', 'conflict', 'note'])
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
    clip(textOf(input.body), LIMITS.message), textOf(input.taskId), textOf(input.replyTo),
    textOf(input.expectedAction), normalizeEvidenceRefs(input.evidenceRefs),
    textOf(input.actionResult ?? input.expectedActionResult), input.resolved === true, textOf(input.clientId),
  ])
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
    collaborations: [],
    plans: [],
    events: [],
    suggestions: [],
    wakeups: [],
    conclusions: [],
    messages: [],
    observations: [],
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

export class CoordinationStore {
  /** @param {{stateDir: string, log?: any, clock?: () => Date}} input */
  constructor({ stateDir, log = () => {}, clock = () => new Date() }) {
    this.stateDir = stateDir
    this.file = join(stateDir, COORDINATION_FILE_NAME)
    this.log = log
    this.clock = typeof clock === 'function' ? clock : () => new Date()
    this.state = null
    this.loaded = false
    this.readProblem = undefined
    this.queue = serial()
  }

  now() {
    const value = typeof this.clock === 'function' ? this.clock() : new Date()
    const date = value instanceof Date ? value : new Date(value)
    return Number.isNaN(date.getTime()) ? new Date() : date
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
        return result
      } catch (error) {
        this.state = JSON.parse(before)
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
    return {
      ...collab,
      plans: state.plans.filter(plan => plan.collaborationId === collab.id).sort((a, b) => a.revision - b.revision),
      events: state.events.filter(event => event.collaborationId === collab.id).slice(-100),
      suggestions: state.suggestions.filter(item => item.collaborationId === collab.id),
      wakeups: state.wakeups.filter(item => item.collaborationId === collab.id).slice(-50),
      conclusions: state.conclusions.filter(item => item.collaborationId === collab.id).slice(-20),
      messages,
      messageGaps,
      observation: (state.observations ?? []).find(item => item.goalId === collab.goalId && item.changeClass === 'ordinary') ?? null,
    }
  }

  allState() { this.ensureLoaded(); return this.state }
  collaborations() { this.ensureLoaded(); return this.state.collaborations.slice() }
  collaborationView(id) {
    this.ensureLoaded()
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
        ...(parentNodeId ? { parent: { nodeId: parentNodeId, ...(parentTaskRole ? { taskRole: parentTaskRole } : {}) } } : {}),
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

  async replaceCoordinator(collabId, instanceId, { handoff = null, reason = '', actor = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      const previous = collab.coordinatorInstanceId
      collab.coordinatorInstanceId = String(instanceId)
      collab.coordinatorUnavailable = false
      collab.coordinatorNote = ''
      collab.coordinatorHandoff = handoff ?? collab.coordinatorHandoff ?? null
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
      })).filter(entry => entry.roleId || entry.content) : []
      const changeClass = PLAN_CHANGE_CLASSES.includes(input.changeClass) ? input.changeClass : (previous ? 'protected' : 'initial')
      for (const superseded of state.plans.filter(item => item.collaborationId === collabId && item.status === 'proposed')) {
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
        ...(previous ? { basePlanId: previous.id } : {}),
        createdAt: at, createdBy: actor ?? null,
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

  async adoptPlan(collabId, planId, { mappings = {}, auto = false, actor = null, note = '' } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      const plan = this._planOf(state, collabId, planId)
      if (collab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
      if (plan.status === 'adopted' && collab.currentPlanId === plan.id) return plan
      if (plan.status !== 'proposed') {
        throw coordinationError(409, `计划当前为 ${plan.status}，不能采纳`, { code: 'coordination.plan-not-proposed', values: { status: plan.status } })
      }
      const previous = collab.currentPlanId ? state.plans.find(item => item.id === collab.currentPlanId) : null
      checkRequiredRevision(previous, plan)
      if (previous) {
        previous.status = 'superseded'
        previous.supersededAt = at
        previous.supersededBy = plan.id
      }
      for (const task of plan.tasks) {
        const mapping = mappings[task.id]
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
      plan.adoptedBy = actor ?? null
      plan.autoAdopted = auto === true
      plan.adoptionNote = clip(textOf(note), LIMITS.note)
      collab.currentPlanId = plan.id
      collab.currentPlanRevision = Number(plan.revision)
      if (collab.status === 'preparing') collab.status = 'active'
      delete collab.adoption
      collab.updatedAt = at
      this._event(state, collabId, 'plan.adopted', { planId: plan.id, revision: plan.revision, auto: auto === true },
        { source: actor?.id ?? (auto ? 'auto-policy' : 'local-operator') })
      this._closeObservationPrompt(state, collab, plan.id, 'adopted', at)
      this._bumpProgress(state, collab, 'plan-adopted', at)
      return plan
    })
  }

  async rejectPlan(collabId, planId, { reason = '', actor = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const collab = this._requireCollaboration(state, collabId)
      const plan = this._planOf(state, collabId, planId)
      if (plan.status !== 'proposed') {
        throw coordinationError(409, `计划当前为 ${plan.status}，不能拒绝`, { code: 'coordination.plan-not-proposed', values: { status: plan.status } })
      }
      plan.status = 'rejected'
      plan.rejectedAt = at
      plan.rejectionReason = clip(textOf(reason), LIMITS.note)
      if (collab.adoption?.planId === plan.id) delete collab.adoption
      collab.updatedAt = at
      this._event(state, collabId, 'plan.rejected', { planId: plan.id, reason: plan.rejectionReason },
        { source: actor?.id ?? 'local-operator' })
      this._closeObservationPrompt(state, collab, plan.id, 'rejected', at)
      return plan
    })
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
        if (held || task.status === 'active' || (task.ticketId && !['stopped', 'obsolete'].includes(task.status))) {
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
    const text = clip(textOf(body), LIMITS.message)
    if (!text) throw coordinationError(400, '交流内容不能为空', { code: 'coordination.message-body-required' })
    const targetId = textOf(toInstanceId)
    const expected = clip(textOf(expectedAction), 500)
    const evidence = normalizeEvidenceRefs(evidenceRefs)
    const resultText = typeof actionResult === 'string' ? clip(textOf(actionResult), LIMITS.note)
      : (isObject(actionResult) ? JSON.stringify(actionResult).slice(0, LIMITS.note) : '')
    const normalized = {
      fromInstanceId: textOf(fromInstanceId), toInstanceId: targetId, kind: messageKind, body: text,
      taskId: textOf(taskId), replyTo: textOf(replyTo), clientId: textOf(clientId),
      expectedAction: expected, evidenceRefs: evidence, actionResult: resultText, resolved: resolved === true,
    }
    const at = new Date().toISOString()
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
        ...(effectiveTarget ? { toInstanceId: effectiveTarget } : {}),
        ...(expected ? { expectedAction: expected } : {}),
        ...(evidence.length ? { evidenceRefs: evidence } : {}),
        ...(resultText ? { actionResult: resultText } : {}),
        snapshot,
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
        const who = textOf(instanceId) || message.toInstanceId
        if (who !== message.toInstanceId) {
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
   * @param {string} collabId
   * @param {{ fromSeq?: number, toSeq?: number }} [range]
   */
  async backfillMessages(collabId, { fromSeq, toSeq } = {}) {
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
    const seen = new Set()
    const messages = []
    for (const item of state.messages.filter(entry => entry.collaborationId === collabId && entry.seq >= from && entry.seq <= to)
      .sort((a, b) => Number(a.seq) - Number(b.seq))) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      const receipts = Array.isArray(item.receipts) ? item.receipts.map(receipt => normalizeReceipt(receipt, item.toInstanceId))
        : (item.toInstanceId ? [normalizeReceipt({ instanceId: item.toInstanceId }, item.toInstanceId)] : [])
      messages.push({ ...item, receipts })
    }
    return {
      collaborationId: collabId, fromSeq: from, toSeq: to, messages,
      missingRanges: computeMissingRanges(messages.map(item => item.seq), from, to),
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
      const id = nextId('CN', state.nextConclusion)
      state.nextConclusion += 1
      const conclusion = {
        id, collaborationId: collabId, planId: plan.id, planRevision: plan.revision, status: 'submitted', cancellations,
        summary: clip(summary, LIMITS.summary),
        ...fields,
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

  async decideConclusion(collabId, conclusionId, { accept = false, note = '', actor = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(async state => {
      const conclusion = state.conclusions.find(item => item.id === conclusionId && item.collaborationId === collabId)
      if (!conclusion) throw coordinationError(404, `未知结论包：${conclusionId}`, { code: 'coordination.conclusion-unknown', values: { id: String(conclusionId ?? '') } })
      if (conclusion.status !== 'submitted') {
        throw coordinationError(409, `结论包当前为 ${conclusion.status}`, { code: 'coordination.conclusion-decided', values: { status: conclusion.status } })
      }
      const collab = this._requireCollaboration(state, collabId)
      if (accept) {
        if (collab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
        if (collab.status === 'paused') throw coordinationError(409, '协同已暂停', { code: 'coordination.paused' })
        await closureFacts(state, collab, conclusion, null, this.stateDir)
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
      return conclusion
    })
  }
}
