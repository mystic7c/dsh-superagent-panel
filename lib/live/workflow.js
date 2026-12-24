/**
 * N01：版本化工作流模板 + 纯函数 next-action（T04 的前置）。
 *
 * 「下一步做什么」是这里唯一需要裁决的事：给定契约修订、节点表与各节点的状态/尝试，算出该派单、该等人、该重跑
 * 还是该停车。它不写文件、不建工单、不碰 git——副作用归 engine/执行器。这样同一份状态在任何实例上重算都得到同一个
 * 下一步，恢复与对账才能不依赖上一个会话。
 *
 * 状态机（§7.3）：pending → ready → dispatching → running → evaluating → succeeded；分支 waiting-human、
 * waiting-external、blocked、failed、stopped。输入变化的成功节点标 stale 并生成新尝试，不复用旧通过。
 */
import { createHash } from 'node:crypto'
import { canonicalJson } from './workflow-store.js'

export const WORKFLOW_TEMPLATE_IDS = ['validation-only', 'change', 'investigate-change', 'converge']
export const NODE_KINDS = ['bot', 'program', 'human']
/** Program roles that perform an independent external/command activity and share the concurrency pool. */
export const PROGRAM_POOL_ROLES = new Set(['deliver', 'pr-ready', 'await-deploy', 'full-verify', 'start-local-uat'])
export const NODE_STATES = ['pending', 'ready', 'dispatching', 'running', 'evaluating', 'succeeded',
  'waiting-human', 'waiting-external', 'blocked', 'failed', 'stopped']
/** Terminal states: a node here does not run again unless a new attempt is opened on purpose. */
const TERMINAL = ['succeeded', 'failed', 'stopped', 'blocked']

/** The five-stage relay nodes shared by `change@2` and the investigation path. Each node names its own role and
 * deliverable so selection, the task package and the hold policy do not have to guess from the node id; a node's
 * `inheritBot` is what allows the general implementer to take the work, and independent verification never inherits it
 * (AC-034/035/036/040). */
const CHANGE_NODES = Object.freeze([
  Object.freeze({ id: 'draft-requirements', kind: 'bot', lifecycleStage: 'requirements', dependsOn: [],
    taskRole: 'draft-requirements', deliverable: 'report', inheritBot: true, allowDefault: true }),
  Object.freeze({ id: 'confirm-contract', kind: 'human', lifecycleStage: 'requirements', dependsOn: ['draft-requirements'],
    taskRole: 'confirm-contract', deliverable: 'decision' }),
  Object.freeze({ id: 'implement', kind: 'bot', lifecycleStage: 'development', dependsOn: ['confirm-contract'],
    taskRole: 'implement', deliverable: 'change', inheritBot: true, allowDefault: true }),
  Object.freeze({ id: 'gates', kind: 'program', lifecycleStage: 'development', dependsOn: ['implement'],
    taskRole: 'gates', deliverable: 'verdict' }),
  Object.freeze({ id: 'review', kind: 'bot', lifecycleStage: 'testing', dependsOn: ['gates'],
    taskRole: 'review-code', deliverable: 'report', independent: true, inheritBot: false, allowDefault: false, bindsTarget: true }),
  Object.freeze({ id: 'validate-acs', kind: 'program', lifecycleStage: 'testing', dependsOn: ['review'],
    taskRole: 'validate-acs', deliverable: 'verdict', bindsTarget: true }),
  Object.freeze({ id: 'deliver', kind: 'program', lifecycleStage: 'delivery', dependsOn: ['validate-acs'],
    taskRole: 'deliver', deliverable: 'program', bindsTarget: true }),
  Object.freeze({ id: 'pr-ready', kind: 'program', lifecycleStage: 'delivery', dependsOn: ['deliver'],
    taskRole: 'pr-ready', deliverable: 'program', bindsTarget: true }),
])

/** S2 method@1: every Bot node in a method-schema template declares the strict report contract it is judged against. */
const methodNodes = nodes => Object.freeze(nodes.map(node =>
  node.kind === 'bot' ? Object.freeze({ ...node, reportSchema: 'method@1' }) : node))

/** Shared relay of converge@1/v2 up to the directed re-verify. */
const CONVERGE_RELAY = Object.freeze([
  Object.freeze({ id: 'confirm-scope', kind: 'human', lifecycleStage: 'requirements', dependsOn: [],
    taskRole: 'confirm-contract', deliverable: 'decision' }),
  Object.freeze({ id: 'test', kind: 'bot', lifecycleStage: 'testing', dependsOn: ['confirm-scope'],
    taskRole: 'test', deliverable: 'report', inheritBot: true, allowDefault: true }),
  Object.freeze({ id: 'merge-findings', kind: 'program', lifecycleStage: 'testing', dependsOn: ['test'],
    taskRole: 'merge-findings', deliverable: 'verdict' }),
  Object.freeze({ id: 'implement', kind: 'bot', lifecycleStage: 'development', dependsOn: ['merge-findings'],
    taskRole: 'implement', deliverable: 'change', inheritBot: true, allowDefault: true }),
  Object.freeze({ id: 'gates', kind: 'program', lifecycleStage: 'development', dependsOn: ['implement'],
    taskRole: 'gates', deliverable: 'verdict' }),
  Object.freeze({ id: 'review', kind: 'bot', lifecycleStage: 'testing', dependsOn: ['gates'],
    taskRole: 'review-code', deliverable: 'report', independent: true, inheritBot: false, allowDefault: false, bindsTarget: true }),
  Object.freeze({ id: 'validate-acs', kind: 'program', lifecycleStage: 'testing', dependsOn: ['review'],
    taskRole: 'validate-acs', deliverable: 'verdict', bindsTarget: true }),
  Object.freeze({ id: 'deliver', kind: 'program', lifecycleStage: 'delivery', dependsOn: ['validate-acs'],
    taskRole: 'deliver', deliverable: 'program', bindsTarget: true }),
  Object.freeze({ id: 'await-deploy', kind: 'program', lifecycleStage: 'delivery', dependsOn: ['deliver'],
    taskRole: 'await-deploy', deliverable: 'verdict', bindsTarget: true }),
  Object.freeze({ id: 're-verify', kind: 'bot', lifecycleStage: 'testing', dependsOn: ['await-deploy'],
    taskRole: 're-verify', deliverable: 'report', independent: true, inheritBot: false, allowDefault: false, bindsTarget: true }),
])
const finalCheckNode = dependsOn => Object.freeze({ id: 'final-check', kind: 'program',
  lifecycleStage: 'testing', dependsOn: Object.freeze([dependsOn]), taskRole: 'final-check', deliverable: 'verdict', bindsTarget: true })

/**
 * §8：设计阶段。`change@2` 之前把「需求 → 实施」直接接起来；v3 在契约确认后增加一个只出结论的设计节点，要求
 * 覆盖范围/AC、依赖与风险、实施步骤和验证计划。已有材料可直接引用，但节点本身不修改工作树（文档入库走独立
 * 文档 change 节点是后续项）。
 */
const DESIGN_NODE = Object.freeze({ id: 'design-solution', kind: 'bot', lifecycleStage: 'design',
  dependsOn: Object.freeze(['confirm-contract']), taskRole: 'design-solution', deliverable: 'report',
  inheritBot: true, allowDefault: true })
const CHANGE_V3_NODES = Object.freeze([
  CHANGE_NODES[0],
  CHANGE_NODES[1],
  DESIGN_NODE,
  Object.freeze({ ...CHANGE_NODES[2], dependsOn: Object.freeze(['design-solution']) }),
  ...CHANGE_NODES.slice(3),
])
const CHANGE_V5_NODES = Object.freeze([
  ...CHANGE_V3_NODES.slice(0, 6),
  Object.freeze({ id: 'start-local-uat', kind: 'program', lifecycleStage: 'testing', dependsOn: ['review'],
    taskRole: 'start-local-uat', deliverable: 'verdict', bindsTarget: true }),
  Object.freeze({ id: 'local-uat', kind: 'bot', lifecycleStage: 'testing', dependsOn: ['start-local-uat'],
    taskRole: 'local-uat', deliverable: 'report', independent: true, inheritBot: false, allowDefault: false, bindsTarget: true }),
  Object.freeze({ ...CHANGE_V3_NODES[6], dependsOn: ['local-uat'] }),
  ...CHANGE_V3_NODES.slice(7),
  Object.freeze({ id: 'await-deploy', kind: 'program', lifecycleStage: 'delivery', dependsOn: ['pr-ready'],
    taskRole: 'await-deploy', deliverable: 'verdict', bindsTarget: true }),
])

/**
 * The versions this build understands; an unknown template id/version must block, not silently fall back. Versions are
 * kept per id so adding a new shape never redefines the nodes a running goal was pinned to.
 */
const TEMPLATES = Object.freeze({
  'validation-only': Object.freeze({
    2: Object.freeze({ reportSchema: 'method@1', nodes: Object.freeze([
      Object.freeze({ id: 'confirm-target', kind: 'human', lifecycleStage: 'delivery', dependsOn: [] }),
      Object.freeze({ id: 'verify-acs', kind: 'program', lifecycleStage: 'verification', dependsOn: ['confirm-target'] }),
      Object.freeze({ id: 'accept', kind: 'human', lifecycleStage: 'acceptance', dependsOn: ['verify-acs'] }),
    ]) }),
  }),
  // The change template is the five-stage relay (§8). Each node names its own role and deliverable so selection, the task
  // package and the hold policy do not have to guess from the node id; a node's `inheritBot` is what allows the general
  // implementer to take the work, and independent verification never inherits it (AC-034/035/036/040).
  change: Object.freeze({
    4: Object.freeze({ reportSchema: 'method@1', nodes: methodNodes(CHANGE_V3_NODES) }),
    6: Object.freeze({nodes:Object.freeze([
      Object.freeze({...CHANGE_NODES[1],dependsOn:[]}),
      Object.freeze({...CHANGE_V5_NODES[6],dependsOn:['confirm-contract']}),
      CHANGE_V5_NODES[7],CHANGE_V5_NODES[8],
    ])}),
    5: Object.freeze({ reportSchema: 'method@1', nodes: methodNodes(CHANGE_V5_NODES) }),
  }),
  // M3/T07：调查型开发。先由调查节点产出“具体问题/依据”，再走人工契约确认；确认前实施不会启动。调查后是否需要
  // 业务取舍由人读报告后判断——本版本保守地总是等人工确认，不自动跳过决定点（AC-023）。
  'investigate-change': Object.freeze({
    2: Object.freeze({ reportSchema: 'method@1', nodes: methodNodes(Object.freeze([
      CHANGE_NODES[0],
      Object.freeze({ id: 'investigate', kind: 'bot', lifecycleStage: 'requirements', dependsOn: ['draft-requirements'],
        taskRole: 'investigate', deliverable: 'report', inheritBot: true, allowDefault: true }),
      Object.freeze({ ...CHANGE_NODES[1], dependsOn: Object.freeze(['investigate']) }),
      ...CHANGE_NODES.slice(2),
    ])) }),
  }),
  // M3/T07：测试 → 归并发现 → 修复 → 等授权合并/部署 → 定向复验 → 同版本全范围终检（AC-024/025）。真实环境不可用时
  // 程序节点会如实等待，不以模拟结果宣告收敛。v2 在终检前增加 full-verify 程序节点：部署后用配置的验证命令产出
  // 同一构建/环境、定向复验之后的全范围逐 AC 证据（v1 保留给已运行的台账）。
  converge: Object.freeze({
    3: Object.freeze({ reportSchema: 'method@1', nodes: methodNodes(Object.freeze([...CONVERGE_RELAY,
      Object.freeze({ id: 'full-verify', kind: 'program', lifecycleStage: 'testing', dependsOn: ['re-verify'],
        taskRole: 'full-verify', deliverable: 'verdict', bindsTarget: true }),
      finalCheckNode('full-verify'),
    ])) }),
  }),
})

/** Resolve one versioned template. The grant and task determine local verification. */
function templateEntryOf(id, version) {
  const versions = Object.prototype.hasOwnProperty.call(TEMPLATES, String(id)) ? TEMPLATES[String(id)] : undefined
  if (!versions) throw new Error(`未知工作流模板：${id}（可用：${WORKFLOW_TEMPLATE_IDS.join(' / ')}）`)
  const known = Object.keys(versions).map(Number).sort((left, right) => left - right)
  const resolved = version === undefined && id === 'change' ? 4 : version === undefined ? known.at(-1) : Number(version)
  const entry = versions[resolved]
  if (!entry) throw new Error(`模板 ${id} 没有版本 ${version}（本插件支持：${known.join(' / ')}）`)
  return { id: String(id), version: resolved, nodes: entry.nodes, ...(entry.reportSchema ? { reportSchema: entry.reportSchema } : {}) }
}

/**
 * One template, with the digest that pins it: a contract records `template.digest`, so changing a template without a
 * version bump invalidates instead of silently redefining what a running goal means.
 * @param {string} id
 * @param {number} [version]
 */
export function templateOf(id, version) {
  const entry = templateEntryOf(id, version)
  // 每个调用者拿到自己的节点表：共享的 dependsOn 数组被人改动会污染全局模板（T04 纯函数缺陷之一）。
  return { id: entry.id, version: entry.version, digest: templateDigest(entry.id, entry.version),
    ...(entry.reportSchema ? { reportSchema: entry.reportSchema } : {}),
    nodes: entry.nodes.map(node => ({ ...node, dependsOn: [...node.dependsOn] })) }
}

/**
 * Effective template for a goal. A goal-local delivery goal has no repository AC table to verify: it needs the
 * requirements-drafting relay so the coordinator can produce its own acceptance criteria before development. Explicit
 * spec-scoped goals keep the repository's configured template unchanged.
 * @param {any} repo @param {{goalLocal?: boolean}} [options]
 */
export function workflowTemplateForGoal(repo, { goalLocal = false } = {}) {
  const configured = String(repo?.workflow?.template ?? 'validation-only')
  if (!goalLocal) return configured
  const template = templateOf(configured)
  return template.nodes.some(node => node.id === 'draft-requirements') ? configured : 'change'
}

/**
 * AC-SDLC-011: the endpoint a template is aiming at. The confirmation card has to name it, and a completed goal must
 * report what it actually reached — PR ready, merged and deployed are different facts.
 * @param {string} templateId @param {{acceptance?: string}} [repo]
 */
export function declaredEndpointOf(templateId, repo = {}) {
  if (templateId === 'converge') return repo?.acceptance === 'merged' ? 'merged' : 'deployed'
  if (templateId === 'validation-only') return 'report-delivered'
  return 'pr-ready'
}

/**
 * AC-SDLC-011/020/021: the budget a workflow is allowed to consume is the **stricter** intersection of the goal's own
 * policy (what the person chose when opening it) and the repository's workflow plan. `null` means "no configured
 * limit"; taking the min of every finite value keeps a later, tighter configuration effective without letting a looser
 * one expand an old confirmation.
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
 * AC-SDLC-011: the authority snapshot a confirmation binds. Policy changes that would widen it are not adopted by a
 * later tick; the confirmation names exactly what the workflow may do (prepare/push/open a PR) and the policy it read.
 * @param {{workflow?: any}} input
 */
export function workflowAuthorityOf({ workflow } = {}) {
  const requiredCi = Array.isArray(workflow?.requiredCi)
    ? workflow.requiredCi.map(String).filter(Boolean).sort() : []
  return {
    allowedActions: ['prepare-change', 'push-branch', 'open-pr'],
    ...(requiredCi.length ? { requiredCi } : {}),
    policyDigest: createHash('sha256').update(canonicalJson({
      execution: workflow?.execution??{},
      nodeRoles: workflow?.nodeRoles??{},
      stageRoles: workflow?.stageRoles??{},
      requiredCi,
      plan: workflow?.plan ?? {},
      nonWaivable: workflow?.nonWaivable ?? [],
    })).digest('hex'),
  }
}

/** Digest of a template's nodes + version: the identity a contract binds to. */
export function templateDigest(id, version) {
  const entry = templateEntryOf(id, version)
  return createHash('sha256').update(canonicalJson({ id: entry.id, version: entry.version, nodes: entry.nodes }))
    .digest('hex')
}

/** The execution type a plan node implies, rejecting a node that lies about its executor. */
export function executorTypeOf(node) {
  const kind = node?.kind
  if (!NODE_KINDS.includes(kind)) throw new Error(`节点 ${node?.id ?? '?'} 的执行者未知：${kind}（只能是 bot/program/human）`)
  return kind
}

/**
 * Stable action key (design §7.3): the same intent must resolve to the same key on every instance, so a retry after a
 * crash finds the ticket it already created instead of creating a second one. Any field changing — a new attempt, a new
 * contract revision, different inputs — is a different action on purpose.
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

/** The action a bot node needs: dispatch a ticket; other kinds describe what the operator must do. */
const ACTION_KINDS = { bot: 'dispatch-node', program: 'run-program-node', human: 'await-human' }

/**
 * T04: materialise the template as persisted node attempts. Called once when the contract is confirmed; the controller
 * owns every later mutation. The attempt identity (`iteration`, `attempt`) is stable from here on, so a rework keeps the
 * node id and only opens a new attempt (AC-042).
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
 * What a node was asked against: the contract identity plus the outputs of the nodes it depends on. A change here is
 * what marks a succeeded node stale — re-running on the same inputs must reuse the previous attempt instead (AC-021).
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

/**
 * 纯函数：给定一个工作流状态，算下一步。返回 `{action, nodeId, attempt, actionKind, key, reason}`，`action` 可以是
 * `dispatch`（该派单/该跑程序）、`wait`（等人/等外部/等运行中）或 `stop`（阻塞/失败/完成）。
 * 规则：
 * - 没有节点表、模板不识别、依赖成环都是 `stop`，不去猜。
 * - 人节点只能等（`wait-human`），程序/Bot 节点才 dispatch；同一节点已在 running/dispatching 时等它。
 * - 成功但输入摘要变了（stale）→ 新尝试重开该节点；失败的节点按 `retry: false` 停车。
 * - 后继必须等依赖成功后才有资格 ready（顺序由模板决定，不按节点表数组顺序猜）。
 * @param {{ goalId?: string, contractRevision?: number, nodes?: any[], inputDigest?: string, maxAttempts?: number }} state
 */
/** Depth-first cycle search over the node graph; returns the cycle path or null. */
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

export function nextActionOf(state = {}) {
  const nodes = Array.isArray(state.nodes) ? state.nodes : []
  if (!nodes.length) return { action: 'stop', reason: '工作流还没有节点表' }
  const ids = new Set(nodes.map(node => String(node?.id ?? '')))
  for (const node of nodes) {
    for (const dependency of Array.isArray(node?.dependsOn) ? node.dependsOn : []) {
      if (!ids.has(String(dependency))) return { action: 'stop', reason: `节点 ${node?.id} 依赖的 ${dependency} 不在节点表里` }
    }
  }
  // 依赖成环不是「再等等」：等待会让目标永远停在这里，必须显式停车让人改模板/节点表。
  const cycle = findCycle(nodes, ids)
  if (cycle) return { action: 'stop', reason: `节点依赖成环：${cycle.join(' → ')}（要停车修模板或节点表）` }
  const goalId = String(state.goalId ?? '')
  const contractRevision = Number(state.contractRevision ?? 0)
  // T04: each node is asked against its own input digest (contract + its upstream outputs); the flat `inputDigest` is
  // the older one-node-per-goal form and stays as the fallback.
  const digestFor = node => String(state.inputDigests?.[String(node?.id ?? '')] ?? state.inputDigest ?? '')

  // A failed or blocked node is where the workflow stops until a human decides; retry is a decision, not a default.
  const stopped = nodes.find(node => stateOf(node) === 'stopped'
    || (stateOf(node) === 'failed' && node?.retry !== true)
    || (stateOf(node) === 'blocked' && node?.retry !== true))
  if (stopped) {
    return { action: 'stop', nodeId: String(stopped.id ?? ''), status: stateOf(stopped),
      reason: `节点 ${stopped.id} ${stateOf(stopped) === 'failed' ? '失败' : stateOf(stopped) === 'blocked' ? '阻塞' : '已停止'}：需要人工决定（重试需要显式 retry）` }
  }

  // 等待人工/外部结果的节点不是「完成」：它仍在等人，下一步必须继续等，不能报完成。
  const awaiting = nodes.find(node => ['waiting-human', 'waiting-external'].includes(stateOf(node))
    && !(stateOf(node)==='waiting-external' && node.assistance?.child && !node.assistance.answer
      && nodes.some(child=>child.id===node.assistance.child && child.helpFor?.parent===node.id
        && ['pending','ready','dispatching','running'].includes(stateOf(child)))))
  if (awaiting) {
    return { action: 'wait', nodeId: String(awaiting.id ?? ''), status: stateOf(awaiting),
      actionKind: ACTION_KINDS[executorTypeOf(awaiting)],
      reason: `节点 ${awaiting.id} 在等${stateOf(awaiting) === 'waiting-human' ? '人处理' : '外部结果'}` }
  }

  // Still working: dispatching/running/evaluating nodes finish first, so two attempts never overlap.
  const busy = nodes.find(node => ['dispatching', 'running', 'evaluating'].includes(stateOf(node)))
  if (busy) {
    return { action: 'wait', nodeId: String(busy.id ?? ''), status: stateOf(busy), reason: `节点 ${busy.id} 仍在${stateOf(busy) === 'running' ? '运行' : '处理'}中` }
  }

  // An explicit retry (a human decision) reopens the failed node as a new attempt on the same node id.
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

  // Input changed under a succeeded node: the old pass does not count, a new attempt is opened.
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
  // Ready order follows the template: first node whose dependencies all succeeded and which has not run.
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

  // A pending node whose dependencies are still running/waiting: nothing to start yet.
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

/** The same immutable inputs select the graph in the confirmation card and at admission. */
export function compilePlan({repo, draft, goalLocal = false, acs = [], candidate = '', capabilities = {}}) {
  if (draft.planWithAgent||draft.expectedBody) {
    const execution=repo.workflow.execution
    const agent=execution.agentReview
    const selected=draft.planned?.changes??execution.changes
    const changes=draft.authorizeChanges&&selected?.length?selected:undefined
    const checks=draft.planned?.checks??[{path:execution.service.checkPath??execution.service.health,field:execution.service.field,expected:draft.expectedBody},...(execution.checks??[])]
    const review=agent?'review':'get'
    const ids=[execution.service.origin?'verify-version':'start','preflight',...(changes?['prepare','execute']:[]),...checks.map((_,i)=>i?review+'-'+(i+1):review),...(changes?['restore']:[]),'release']
    const nodes=ids.map((id,i)=>({id,kind:id.startsWith('review')?'bot':'program',permission:['prepare','execute','restore'].includes(id)?'conditional-write':['verify-version','start','release'].includes(id)?'service':'read',dependsOn:i?[ids[i-1]]:[]}))
    const digest=createHash('sha256').update(canonicalJson({nodes,candidate,execution,planned:draft.planned??null,
      expected:draft.expectedBody,env:draft.env,objective:draft.objective})).digest('hex')
    return {template:'inspection',version:3,proposal:draft.planned?.proposal,changes,checks,nodes,local:true,budget:agent?checks.length:0,blockers:[],digest}
  }
  const id = workflowTemplateForGoal(repo, {goalLocal})
  const local = id === 'change' && Boolean(draft.uatPermissions) &&
    (draft.acceptanceOnly || acs.some(ac=>ac.evidence==='UAT'))
  const graph = templateOf(id, local ? (draft.acceptanceOnly ? 6 : 5) : undefined)
  const nodes = graph.nodes.map(({id,kind,taskRole,dependsOn,deliverable})=>({
    id,kind,taskRole,dependsOn,permission:deliverable==='change'?'workspace-write':
      kind==='bot'?'read':kind
  }))
  const blockers = nodes.filter(n=>capabilities[n.permission]===false).map(n=>n.id)
  const budget = nodes.filter(n=>n.kind==='bot').length
  const inputs = {graph:graph.digest,branch:repo?.baseBranch??'HEAD',candidate,
    scope:draft.scope??[],acs,grant:draft.uatPermissions??null,environment:draft.env??null,
    config:repo?.workflow??{},capabilities}
  const digest=createHash('sha256').update(canonicalJson(JSON.parse(JSON.stringify(inputs)))).digest('hex')
  return {template:id,version:graph.version,nodes,local,budget,blockers,digest}
}
