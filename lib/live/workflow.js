/**
 * 统一语义工作流构图器 + 纯函数 next-action。
 *
 * 只保留当前执行图构造器（单版本 v1），按目标意图（validation-only / change / investigate-change /
 * converge / acceptance-only）、资源声明与交付终点组合节点，彻底移除历史版本表与按数组下标拼图。
 * 纯验收图由独立语义节点列表构成，物理上不包含实施、闸门、交付、合并或部署能力。
 */
import { createHash } from 'node:crypto'
import { canonicalJson } from './workflow-store.js'

export const CURRENT_WORKFLOW_VERSION = 1
export const WORKFLOW_TEMPLATE_IDS = ['validation-only', 'change', 'investigate-change', 'converge', 'acceptance-only']
export const NODE_KINDS = ['bot', 'program', 'human']
/** Program roles that perform an independent external/command activity and share the concurrency pool. */
export const PROGRAM_POOL_ROLES = new Set(['deliver', 'pr-ready', 'await-deploy', 'full-verify', 'start-local-uat'])
export const NODE_STATES = ['pending', 'ready', 'dispatching', 'running', 'evaluating', 'succeeded',
  'waiting-human', 'waiting-external', 'blocked', 'failed', 'stopped']
const TERMINAL = ['succeeded', 'failed', 'stopped', 'blocked']

const nodeSpec = spec => Object.freeze({ ...spec })

const NODES = Object.freeze({
  draftRequirements: () => nodeSpec({ id: 'draft-requirements', kind: 'bot', lifecycleStage: 'requirements',
    taskRole: 'draft-requirements', deliverable: 'report', inheritBot: true, allowDefault: true }),
  investigate: () => nodeSpec({ id: 'investigate', kind: 'bot', lifecycleStage: 'requirements',
    taskRole: 'investigate', deliverable: 'report', inheritBot: true, allowDefault: true }),
  confirmContract: () => nodeSpec({ id: 'confirm-contract', kind: 'human', lifecycleStage: 'requirements',
    taskRole: 'confirm-contract', deliverable: 'decision' }),
  planFreeze: () => nodeSpec({ id: 'plan-freeze', kind: 'bot', lifecycleStage: 'testing',
    taskRole: 'plan-freeze', deliverable: 'report', independent: true, allowDefault: true, bindsTarget: true }),
  designSolution: () => nodeSpec({ id: 'design-solution', kind: 'bot', lifecycleStage: 'design',
    taskRole: 'design-solution', deliverable: 'report', inheritBot: true, allowDefault: true }),
  implement: () => nodeSpec({ id: 'implement', kind: 'bot', lifecycleStage: 'development',
    taskRole: 'implement', deliverable: 'change', inheritBot: true, allowDefault: true }),
  gates: () => nodeSpec({ id: 'gates', kind: 'program', lifecycleStage: 'development',
    taskRole: 'gates', deliverable: 'verdict' }),
  reviewCode: () => nodeSpec({ id: 'review', kind: 'bot', lifecycleStage: 'testing',
    taskRole: 'review-code', deliverable: 'report', independent: true, inheritBot: false, allowDefault: false, bindsTarget: true }),
  startLocalUat: () => nodeSpec({ id: 'start-local-uat', kind: 'program', lifecycleStage: 'testing',
    taskRole: 'start-local-uat', deliverable: 'verdict', bindsTarget: true }),
  localUat: () => nodeSpec({ id: 'local-uat', kind: 'bot', lifecycleStage: 'testing',
    taskRole: 'local-uat', deliverable: 'report', independent: true, inheritBot: false, allowDefault: false, bindsTarget: true }),
  verifyReadonly: () => nodeSpec({ id: 'verify-readonly', kind: 'bot', lifecycleStage: 'testing',
    taskRole: 'verify-readonly', deliverable: 'report', independent: true, inheritBot: false, allowDefault: false, bindsTarget: true }),
  reviewEvidence: () => nodeSpec({ id: 'review-evidence', kind: 'bot', lifecycleStage: 'testing',
    taskRole: 'review-evidence', deliverable: 'report', independent: true, inheritBot: false, allowDefault: false, bindsTarget: true }),
  validateAcs: () => nodeSpec({ id: 'validate-acs', kind: 'program', lifecycleStage: 'testing',
    taskRole: 'validate-acs', deliverable: 'verdict', bindsTarget: true }),
  deliver: () => nodeSpec({ id: 'deliver', kind: 'program', lifecycleStage: 'delivery',
    taskRole: 'deliver', deliverable: 'program', bindsTarget: true }),
  prReady: () => nodeSpec({ id: 'pr-ready', kind: 'program', lifecycleStage: 'delivery',
    taskRole: 'pr-ready', deliverable: 'program', bindsTarget: true }),
  awaitDeploy: () => nodeSpec({ id: 'await-deploy', kind: 'program', lifecycleStage: 'delivery',
    taskRole: 'await-deploy', deliverable: 'verdict', bindsTarget: true }),
  confirmTarget: () => nodeSpec({ id: 'confirm-target', kind: 'human', lifecycleStage: 'delivery' }),
  verifyAcs: () => nodeSpec({ id: 'verify-acs', kind: 'program', lifecycleStage: 'verification' }),
  accept: () => nodeSpec({ id: 'accept', kind: 'human', lifecycleStage: 'acceptance' }),
  confirmScope: () => nodeSpec({ id: 'confirm-scope', kind: 'human', lifecycleStage: 'requirements',
    taskRole: 'confirm-contract', deliverable: 'decision' }),
  test: () => nodeSpec({ id: 'test', kind: 'bot', lifecycleStage: 'testing',
    taskRole: 'test', deliverable: 'report', inheritBot: true, allowDefault: true }),
  mergeFindings: () => nodeSpec({ id: 'merge-findings', kind: 'program', lifecycleStage: 'testing',
    taskRole: 'merge-findings', deliverable: 'verdict' }),
  reVerify: () => nodeSpec({ id: 're-verify', kind: 'bot', lifecycleStage: 'testing',
    taskRole: 're-verify', deliverable: 'report', independent: true, inheritBot: false, allowDefault: false, bindsTarget: true }),
  fullVerify: () => nodeSpec({ id: 'full-verify', kind: 'program', lifecycleStage: 'testing',
    taskRole: 'full-verify', deliverable: 'verdict', bindsTarget: true }),
  finalCheck: () => nodeSpec({ id: 'final-check', kind: 'program', lifecycleStage: 'testing',
    taskRole: 'final-check', deliverable: 'verdict', bindsTarget: true }),
})

/** @param {any[]} specs @param {{ reportSchema?: string }} [options] */
function chain(specs, { reportSchema } = {}) {
  return Object.freeze(specs.map((spec, index) => Object.freeze({
    ...spec,
    dependsOn: Object.freeze(index ? [specs[index - 1].id] : []),
    ...(reportSchema && spec.kind === 'bot' ? { reportSchema } : {}),
  })))
}

function normalizeGraphOptions(optionsOrVersion) {
  if (optionsOrVersion === undefined || optionsOrVersion === null) return {}
  if (typeof optionsOrVersion === 'number' || (typeof optionsOrVersion === 'string' && /^\d+$/.test(optionsOrVersion))) {
    const num = Number(optionsOrVersion)
    if (num !== CURRENT_WORKFLOW_VERSION) {
      throw new Error(`模板没有版本 ${optionsOrVersion}（本插件仅支持当前版本 ${CURRENT_WORKFLOW_VERSION}）`)
    }
    return {}
  }
  if (typeof optionsOrVersion === 'object' && !Array.isArray(optionsOrVersion)) {
    if (optionsOrVersion.version !== undefined && Number(optionsOrVersion.version) !== CURRENT_WORKFLOW_VERSION) {
      throw new Error(`模板没有版本 ${optionsOrVersion.version}（本插件仅支持当前版本 ${CURRENT_WORKFLOW_VERSION}）`)
    }
    return {
      localUat: optionsOrVersion.localUat === true,
      hasService: optionsOrVersion.hasService === true,
    }
  }
  throw new Error(`无效的工作流构图参数：${String(optionsOrVersion)}`)
}

/** Build the single current semantic graph for one workflow intent. */
export function buildWorkflowGraph(id, optionsOrVersion) {
  const key = String(id)
  if (!WORKFLOW_TEMPLATE_IDS.includes(key)) {
    throw new Error(`未知工作流模板：${id}（可用：${WORKFLOW_TEMPLATE_IDS.join(' / ')}）`)
  }
  const options = normalizeGraphOptions(optionsOrVersion)
  if (key === 'validation-only') {
    return {
      id: key,
      version: CURRENT_WORKFLOW_VERSION,
      reportSchema: 'method@1',
      nodes: chain([NODES.confirmTarget(), NODES.verifyAcs(), NODES.accept()], { reportSchema: 'method@1' }),
    }
  }
  if (key === 'acceptance-only') {
    const verificationStages = (options.localUat || options.hasService)
      ? [NODES.startLocalUat(), NODES.localUat(), NODES.reviewEvidence()]
      : [NODES.verifyReadonly(), NODES.reviewEvidence()]
    return {
      id: key,
      version: CURRENT_WORKFLOW_VERSION,
      nodes: chain([NODES.confirmContract(), NODES.planFreeze(), ...verificationStages, NODES.validateAcs()]),
    }
  }
  if (key === 'change') {
    const verificationStages = options.localUat
      ? [NODES.startLocalUat(), NODES.localUat()]
      : []
    const postDeliveryStages = options.localUat ? [NODES.awaitDeploy()] : []
    return {
      id: key,
      version: CURRENT_WORKFLOW_VERSION,
      reportSchema: 'method@1',
      nodes: chain([
        NODES.draftRequirements(),
        NODES.confirmContract(),
        NODES.designSolution(),
        NODES.implement(),
        NODES.gates(),
        NODES.reviewCode(),
        ...verificationStages,
        NODES.validateAcs(),
        NODES.deliver(),
        NODES.prReady(),
        ...postDeliveryStages,
      ], { reportSchema: 'method@1' }),
    }
  }
  if (key === 'investigate-change') {
    return {
      id: key,
      version: CURRENT_WORKFLOW_VERSION,
      reportSchema: 'method@1',
      nodes: chain([
        NODES.draftRequirements(),
        NODES.investigate(),
        NODES.confirmContract(),
        NODES.implement(),
        NODES.gates(),
        NODES.reviewCode(),
        NODES.validateAcs(),
        NODES.deliver(),
        NODES.prReady(),
      ], { reportSchema: 'method@1' }),
    }
  }
  return {
    id: 'converge',
    version: CURRENT_WORKFLOW_VERSION,
    reportSchema: 'method@1',
    nodes: chain([
      NODES.confirmScope(),
      NODES.test(),
      NODES.mergeFindings(),
      NODES.implement(),
      NODES.gates(),
      NODES.reviewCode(),
      NODES.validateAcs(),
      NODES.deliver(),
      NODES.awaitDeploy(),
      NODES.reVerify(),
      NODES.fullVerify(),
      NODES.finalCheck(),
    ], { reportSchema: 'method@1' }),
  }
}

/**
 * Current workflow template with deterministic digest pinned to the contract.
 * @param {string} id
 * @param {number | { localUat?: boolean, hasService?: boolean, version?: number }} [optionsOrVersion]
 */
export function templateOf(id, optionsOrVersion) {
  const entry = buildWorkflowGraph(id, optionsOrVersion)
  const digest = createHash('sha256')
    .update(canonicalJson({ id: entry.id, version: entry.version, nodes: entry.nodes }))
    .digest('hex')
  return {
    id: entry.id,
    version: entry.version,
    digest,
    ...(entry.reportSchema ? { reportSchema: entry.reportSchema } : {}),
    nodes: entry.nodes.map(node => ({ ...node, dependsOn: [...node.dependsOn] })),
  }
}

/**
 * Effective template for a goal. Acceptance-only goals always resolve to the independent `acceptance-only` graph;
 * goal-local delivery goals use a template with requirements drafting.
 * @param {any} repo @param {{goalLocal?: boolean, acceptanceOnly?: boolean}} [options]
 */
export function workflowTemplateForGoal(repo, { goalLocal = false, acceptanceOnly = false } = {}) {
  if (acceptanceOnly) return 'acceptance-only'
  const configured = String(repo?.workflow?.template ?? 'validation-only')
  if (!goalLocal) return configured
  const template = templateOf(configured)
  return template.nodes.some(node => node.id === 'draft-requirements') ? configured : 'change'
}

/**
 * Delivery endpoint a template targets.
 * @param {string} templateId @param {{acceptance?: string}} [repo] @param {{localUat?: boolean}} [options]
 */
export function declaredEndpointOf(templateId, repo = {}, options = {}) {
  if (templateId === 'acceptance-only') return 'completed'
  if (templateId === 'converge') return repo?.acceptance === 'merged' ? 'merged' : 'deployed'
  if (templateId === 'validation-only') return 'report-delivered'
  if (templateId === 'change' && options?.localUat) return repo?.acceptance === 'merged' ? 'merged' : 'deployed'
  return 'pr-ready'
}

/**
 * Effective budget limits: stricter intersection of goal policy and repository workflow plan.
 * @param {{goal?: any, workflow?: any}} input
 */
export function effectiveBudgetLimits({ goal, workflow } = {}) {
  const plan = workflow?.plan ?? {}
  const stricter = (left, right) => {
    const values = [left, right].filter(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    return values.length ? Math.min(...values) : null
  }
  const limits = {}
  const tickets = stricter(goal?.maxTickets, plan.maxTickets)
  if (tickets !== null) limits.tickets = tickets
  const iterations = stricter(goal?.maxRounds, plan.maxRounds)
  if (iterations !== null) limits.iterations = iterations
  return limits
}

/**
 * Authority snapshot frozen at contract confirmation.
 * @param {{workflow?: any, acceptanceOnly?: boolean}} input
 */
export function workflowAuthorityOf({ workflow, acceptanceOnly = false } = {}) {
  const requiredCi = Array.isArray(workflow?.requiredCi)
    ? workflow.requiredCi.map(String).filter(Boolean).sort() : []
  return {
    allowedActions: acceptanceOnly
      ? ['read-only-verification']
      : ['prepare-change', 'push-branch', 'open-pr'],
    ...(!acceptanceOnly && requiredCi.length ? { requiredCi } : {}),
    policyDigest: createHash('sha256').update(canonicalJson({
      execution: workflow?.execution ?? {},
      nodeRoles: workflow?.nodeRoles ?? {},
      stageRoles: workflow?.stageRoles ?? {},
      requiredCi: acceptanceOnly ? [] : requiredCi,
      plan: workflow?.plan ?? {},
      nonWaivable: workflow?.nonWaivable ?? [],
    })).digest('hex'),
  }
}

/** Digest of a template's semantic graph. */
export function templateDigest(id, optionsOrVersion) {
  return templateOf(id, optionsOrVersion).digest
}

/** The execution type a plan node implies, rejecting a node that lies about its executor. */
export function executorTypeOf(node) {
  const kind = node?.kind
  if (!NODE_KINDS.includes(kind)) throw new Error(`节点 ${node?.id ?? '?'} 的执行者未知：${kind}（只能是 bot/program/human）`)
  return kind
}

/**
 * Stable action key for idempotent dispatch across restarts.
 * @param {{ goalId?: string, contractRevision?: number, nodeId?: string, iteration?: number, attempt?: number,
 *   actionKind?: string, inputDigest?: string }} input
 */
export function actionKeyOf(input = {}) {
  const fields = {
    goalId: String(input.goalId ?? ''),
    contractRevision: Number(input.contractRevision ?? 0),
    nodeId: String(input.nodeId ?? ''),
    iteration: Number(input.iteration ?? 0),
    attempt: Number(input.attempt ?? 0),
    actionKind: String(input.actionKind ?? ''),
    inputDigest: String(input.inputDigest ?? ''),
  }
  if (!fields.goalId || !fields.nodeId || !fields.actionKind) {
    throw new Error('稳定动作键需要 goalId、nodeId 与 actionKind')
  }
  return createHash('sha256').update(canonicalJson(fields)).digest('hex')
}

const ACTION_KINDS = { bot: 'dispatch-node', program: 'run-program-node', human: 'await-human' }

/**
 * Materialise a template into persisted node attempt records.
 * @param {ReturnType<typeof templateOf>} template
 * @param {string} [at]
 */
export function instantiateNodes(template, at = new Date().toISOString()) {
  return template.nodes.map(node => ({
    id: String(node.id),
    kind: executorTypeOf(node),
    executorType: executorTypeOf(node),
    lifecycleStage: String(node.lifecycleStage ?? ''),
    taskRole: String(node.taskRole ?? node.id),
    deliverable: String(node.deliverable ?? (node.kind === 'bot' ? 'report' : 'verdict')),
    independent: node.independent === true,
    inheritBot: node.inheritBot === true,
    allowDefault: node.allowDefault !== false,
    bindsTarget: node.bindsTarget === true,
    ...(node.reportSchema ? { reportSchema: String(node.reportSchema) } : {}),
    iteration: 1,
    attempt: 0,
    dependsOn: [...(node.dependsOn ?? [])],
    status: 'pending',
    inputDigest: '',
    inputRefs: [],
    attemptIds: [],
    ticketId: null,
    runIds: [],
    outputRefs: [],
    decisionRefs: [],
    executorSelection: null,
    lastError: null,
    createdAt: at,
    updatedAt: at,
  }))
}

/**
 * Node input digest over contract identity and upstream outputs.
 * @param {{ contractRevision?: number, specDigest?: string, methodDigest?: string, risk?: string, target?: string, node?: any, upstream?: any[] }} input
 */
export function nodeInputDigestOf({ contractRevision, specDigest, methodDigest, risk, target, node, upstream = [] } = {}) {
  const method = String(methodDigest ?? '')
  const riskLevel = String(risk ?? '').trim().toUpperCase()
  return createHash('sha256').update(canonicalJson({
    contractRevision: Number(contractRevision ?? 0),
    specDigest: String(specDigest ?? ''),
    ...(method ? { methodDigest: method } : {}),
    ...(riskLevel ? { risk: riskLevel } : {}),
    target: String(target ?? ''),
    nodeId: String(node?.id ?? ''),
    taskRole: String(node?.taskRole ?? ''),
    iteration: Number(node?.iteration ?? 1),
    upstream: upstream.map(entry => ({ id: String(entry?.id ?? ''), digest: String(entry?.digest ?? '') })),
  })).digest('hex')
}

const stateOf = node => (NODE_STATES.includes(node?.status) ? node.status : 'pending')
const terminal = node => TERMINAL.includes(stateOf(node))

function findCycle(nodes, ids) {
  const byId = new Map(nodes.map(node => [String(node?.id ?? ''), node]))
  const done = new Set()
  const path = []
  const inPath = new Set()
  const visit = id => {
    if (inPath.has(id)) return path.slice(path.indexOf(id))
    if (done.has(id) || !byId.has(id)) return null
    inPath.add(id)
    path.push(id)
    for (const dependency of Array.isArray(byId.get(id).dependsOn) ? byId.get(id).dependsOn : []) {
      const found = visit(String(dependency))
      if (found) return found
    }
    path.pop()
    inPath.delete(id)
    done.add(id)
    return null
  }
  for (const id of ids) {
    const found = visit(String(id))
    if (found) return found
  }
  return null
}

/**
 * Pure workflow next-action reducer.
 * @param {{ goalId?: string, contractRevision?: number, nodes?: any[], inputDigest?: string, inputDigests?: any, maxAttempts?: number }} state
 */
export function nextActionOf(state = {}) {
  const nodes = Array.isArray(state.nodes) ? state.nodes : []
  if (!nodes.length) return { action: 'stop', reason: '工作流还没有节点表' }
  const ids = new Set(nodes.map(node => String(node?.id ?? '')))
  for (const node of nodes) {
    for (const dependency of Array.isArray(node?.dependsOn) ? node.dependsOn : []) {
      if (!ids.has(String(dependency))) return { action: 'stop', reason: `节点 ${node?.id} 依赖的 ${dependency} 不在节点表里` }
    }
  }
  const cycle = findCycle(nodes, ids)
  if (cycle) return { action: 'stop', reason: `节点依赖成环：${cycle.join(' → ')}（要停车修模板或节点表）` }
  const goalId = String(state.goalId ?? '')
  const contractRevision = Number(state.contractRevision ?? 0)
  const digestFor = node => String(state.inputDigests?.[String(node?.id ?? '')] ?? state.inputDigest ?? '')

  const stopped = nodes.find(node => stateOf(node) === 'stopped'
    || (stateOf(node) === 'failed' && node?.retry !== true)
    || (stateOf(node) === 'blocked' && node?.retry !== true))
  if (stopped) {
    return { action: 'stop', nodeId: String(stopped.id ?? ''), status: stateOf(stopped),
      reason: `节点 ${stopped.id} ${stateOf(stopped) === 'failed' ? '失败' : stateOf(stopped) === 'blocked' ? '阻塞' : '已停止'}：需要人工决定（重试需要显式 retry）` }
  }

  const awaiting = nodes.find(node => ['waiting-human', 'waiting-external'].includes(stateOf(node))
    && !(stateOf(node) === 'waiting-external' && node.assistance?.child && !node.assistance.answer
      && nodes.some(child => child.id === node.assistance.child && child.helpFor?.parent === node.id
        && ['pending', 'ready', 'dispatching', 'running'].includes(stateOf(child)))))
  if (awaiting) {
    return { action: 'wait', nodeId: String(awaiting.id ?? ''), status: stateOf(awaiting),
      actionKind: ACTION_KINDS[executorTypeOf(awaiting)],
      reason: `节点 ${awaiting.id} 在等${stateOf(awaiting) === 'waiting-human' ? '人处理' : '外部结果'}` }
  }

  const busy = nodes.find(node => ['dispatching', 'running', 'evaluating'].includes(stateOf(node)))
  if (busy) {
    return { action: 'wait', nodeId: String(busy.id ?? ''), status: stateOf(busy), reason: `节点 ${busy.id} 仍在${stateOf(busy) === 'running' ? '运行' : '处理'}中` }
  }

  const retried = nodes.find(node => stateOf(node) === 'failed' && node?.retry === true)
  if (retried) {
    const attempt = Number(retried.attempt ?? 0) + 1
    if (executorTypeOf(retried) === 'human') {
      return { action: 'wait', nodeId: String(retried.id ?? ''), status: 'waiting-human', actionKind: ACTION_KINDS.human,
        reason: `人工节点 ${retried.id} 被重开：等人重新给结论` }
    }
    return { action: 'dispatch', nodeId: String(retried.id ?? ''), attempt, actionKind: ACTION_KINDS[executorTypeOf(retried)],
      key: actionKeyOf({ goalId, contractRevision, nodeId: retried.id, iteration: Number(retried.iteration ?? 0), attempt,
        actionKind: ACTION_KINDS[executorTypeOf(retried)], inputDigest: String(state.inputDigest ?? '') }),
      reason: `节点 ${retried.id} 被显式重试：第 ${attempt} 次尝试` }
  }

  const reopened = nodes.find(node => stateOf(node) === 'succeeded' && digestFor(node)
    && node?.inputDigest !== undefined && String(node.inputDigest) !== digestFor(node))
  if (reopened) {
    const attempt = Number(reopened.attempt ?? 0) + 1
    if (executorTypeOf(reopened) === 'human') {
      return { action: 'wait', nodeId: String(reopened.id ?? ''), status: 'waiting-human', actionKind: ACTION_KINDS.human,
        reason: `人工节点 ${reopened.id} 的输入已变：等重新确认` }
    }
    return { action: 'dispatch', nodeId: String(reopened.id ?? ''), attempt, actionKind: ACTION_KINDS[executorTypeOf(reopened)],
      key: actionKeyOf({ goalId, contractRevision, nodeId: reopened.id, iteration: Number(reopened.iteration ?? 0), attempt,
        actionKind: ACTION_KINDS[executorTypeOf(reopened)], inputDigest: digestFor(reopened) }),
      reason: `节点 ${reopened.id} 的输入已变：旧通过失效，按新输入重开（第 ${attempt} 次尝试）` }
  }

  const byId = new Map(nodes.map(node => [String(node.id), node]))
  for (const node of nodes) {
    const status = stateOf(node)
    if (status !== 'pending' && status !== 'ready') continue
    const unmet = (Array.isArray(node.dependsOn) ? node.dependsOn : []).filter(id => {
      const dependency = byId.get(String(id))
      return !dependency || stateOf(dependency) !== 'succeeded'
    })
    if (unmet.length) continue
    const attempt = Number(node.attempt ?? 0) + 1
    const kind = executorTypeOf(node)
    const digest = digestFor(node)
    if (kind === 'human') {
      return { action: 'wait', nodeId: String(node.id), status: 'waiting-human', actionKind: ACTION_KINDS.human,
        reason: `节点 ${node.id} 需要人处理（${node.lifecycleStage ?? node.kind}）` }
    }
    return { action: 'dispatch', nodeId: String(node.id), attempt, actionKind: ACTION_KINDS[kind],
      key: actionKeyOf({ goalId, contractRevision, nodeId: node.id, iteration: Number(node.iteration ?? 0), attempt,
        actionKind: ACTION_KINDS[kind], inputDigest: digest }),
      reason: `节点 ${node.id} 的依赖已满足，派给 ${kind}` }
  }

  const waiting = nodes.find(node => stateOf(node) === 'pending' || stateOf(node) === 'ready')
  if (waiting) {
    const deps = (Array.isArray(waiting.dependsOn) ? waiting.dependsOn : []).map(String)
    const blockedBy = deps.find(id => stateOf(byId.get(id)) !== 'succeeded')
    if (blockedBy) {
      const dependency = byId.get(blockedBy)
      return { action: 'wait', nodeId: String(waiting.id), blockedBy, dependencyStatus: stateOf(dependency),
        reason: `节点 ${waiting.id} 要等 ${blockedBy}（当前 ${stateOf(dependency)}）` }
    }
  }
  return { action: 'stop', reason: '所有节点都已完成，但终点没有被判定' }
}

/**
 * Unified pure plan compiler shared by UI preview, API draft/open, and automation.
 * Output depends only on intent, materials, authority, capabilities, and project declaration — never on project name.
 * @param {{ repo?: any, draft?: any, goalLocal?: boolean, acs?: any[], candidate?: string, capabilities?: Record<string, any> }} input
 */
export function compilePlan({ repo, draft = {}, goalLocal = false, acs = [], candidate = '', capabilities = {} }) {
  const acceptanceOnly = draft.acceptanceOnly === true
  const hasService = Boolean(repo?.workflow?.execution?.service)
  const id = workflowTemplateForGoal(repo, { goalLocal, acceptanceOnly })
  const local = acceptanceOnly
    ? Boolean(draft.uatPermissions || hasService)
    : id === 'change' && Boolean(draft.uatPermissions) && acs.some(ac => ac.evidence === 'UAT')
  const graph = templateOf(id, { localUat: local, hasService })
  const nodes = graph.nodes.map(({ id: nodeId, kind, taskRole, lifecycleStage, dependsOn, deliverable }) => ({
    id: nodeId,
    kind,
    taskRole,
    lifecycleStage,
    dependsOn,
    deliverable,
    permission: deliverable === 'change' ? 'workspace-write'
      : taskRole === 'start-local-uat' ? 'service'
        : kind === 'bot' ? 'read' : kind,
  }))
  const blockers = nodes.filter(node => capabilities[node.permission] === false).map(node => node.id)
  const budget = nodes.filter(node => node.kind === 'bot').length
  const endpoint = declaredEndpointOf(id, repo, { localUat: local })
  const inputs = {
    graph: graph.digest,
    intent: { mode: draft.mode ?? null, acceptanceOnly, sourceTask: draft.sourceTask ?? null },
    branch: repo?.baseBranch ?? 'HEAD',
    candidate,
    objective: draft.objective ?? '',
    scope: draft.scope ?? [],
    acs,
    grant: draft.uatPermissions ?? null,
    environment: draft.env ?? null,
    config: repo?.workflow ?? {},
    capabilities,
  }
  const digest = createHash('sha256').update(canonicalJson(JSON.parse(JSON.stringify(inputs)))).digest('hex')
  return {
    template: id,
    version: graph.version,
    nodes,
    local,
    hasService,
    endpoint,
    budget,
    blockers,
    digest,
  }
}
