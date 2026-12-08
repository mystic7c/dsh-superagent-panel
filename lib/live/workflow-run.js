/**
 * T04 controller: turns a confirmed workflow contract into node attempts.
 *
 * The pure decision is `nextActionOf` (workflow.js); this module owns the side effects around it — reusing one Ticket
 * per action key, reserving budget before a worker starts, reading the finished Ticket back, and routing a failure to
 * the node that can act on it. It never dispatches while another node runs, and it writes every transition through the
 * ledger's own fence (WorkflowStore.patchNode), so a restarted instance cannot duplicate work (AC-018/019/020/022).
 */
import { createHash } from 'node:crypto'
import { nodeInputDigestOf, nextActionOf } from './workflow.js'
import { executeTicket, injectTicket, publishHeld } from './executor.js'
import { createGithubClient, isGithubRepo } from './github.js'
import { prReadyOf } from './ci.js'
import { configRepos, repoToken } from './repos.js'

const BUSY_TICKET = ['queued', 'preparing', 'running', 'working', 'awaiting-answer']
const DONE = ['succeeded']

const digestOfText = text => createHash('sha256').update(String(text ?? '')).digest('hex')

/** The five-stage brief handed to the worker: goal, node role, contract, upstream outputs and the deliverable. */
export function workflowBrief({ goal, node, contract, upstream = [], candidate }) {
  const lines = [
    `# 工作流节点：${node.id}（${node.lifecycleStage} / ${node.taskRole}）`,
    `目标：${goal.title ?? goal.objective ?? goal.id}`,
    node.deliverable === 'change'
      ? '交付：直接修改工作树。闸门与复核通过前不会提交、不会推送；不要自己 git commit/push。'
      : '交付：只出结论，不修改工作树；不要自己 git commit/push。',
    `契约：revision ${contract.contractRevision ?? contract.revision ?? '?'}，被测版本 ${contract.target || '未确认'}`,
    Array.isArray(contract.acIds) && contract.acIds.length ? `验收项：${contract.acIds.join('、')}` : '',
    candidate ? `复核对象：候选 ${candidate.id}（commit ${candidate.commit}，tree ${candidate.tree}）` : '',
    node.lastError?.reason
      ? `上次失败${node.lastError.from ? `（来自节点 ${node.lastError.from}）` : ''}：${node.lastError.reason}`
      : '',
    upstream.filter(entry => entry?.id).length
      ? `上游产物：\n${upstream.filter(entry => entry?.id).map(entry => {
          const text = String(entry.report ?? '').trim()
          return `- ${entry.id}：${entry.summary ?? entry.digest ?? ''}${text ? `\n${text.slice(0, 4000)}` : ''}`
        }).join('\n')}`
      : '',
    '边界：只做本节点该做的事；不能确认的事实写清未知，不要凭猜测推进（AC-019/038）。',
  ].filter(Boolean)
  return lines.join('\n')
}

/**
 * Every earlier step, in template order: the dependency closure, not just the direct parents. The requirement draft has
 * to reach the implementer and the review report has to reach delivery, so one hop is not enough.
 * @param {any[]} nodes @param {any} node
 */
export function upstreamOf(nodes, node) {
  const seen = []
  const visit = id => {
    if (seen.includes(id)) return
    const entry = nodes.find(item => item.id === id)
    if (!entry) return
    for (const parent of Array.isArray(entry.dependsOn) ? entry.dependsOn : []) visit(parent)
    seen.push(id)
  }
  for (const id of Array.isArray(node?.dependsOn) ? node.dependsOn : []) visit(id)
  return seen.map(id => nodes.find(entry => entry.id === id)).filter(Boolean)
}

/** The per-node input digest map `nextActionOf` reads; a dependency's output digest is its upstream contribution. */
export function inputDigestsOf({ nodes, contract, revision }) {
  const byId = new Map(nodes.map(node => [String(node.id), node]))
  const digests = {}
  for (const node of nodes) {
    const upstream = (Array.isArray(node.dependsOn) ? node.dependsOn : [])
      .map(id => byId.get(String(id)))
      .filter(Boolean)
      .map(entry => ({ id: entry.id, digest: entry.outputDigest ?? '' }))
    digests[node.id] = nodeInputDigestOf({ contractRevision: Number(contract?.contractRevision ?? revision ?? 0),
      specDigest: contract?.specDigest, target: node?.bindsTarget ? contract?.target : '', node, upstream })
  }
  return digests
}

/** Latest run of one Ticket, from the engine's ledger (the executor writes it there). */
function latestRunOf(engine, ticketId) {
  const runs = Array.isArray(engine?.state?.runs) ? engine.state.runs : []
  let latest
  for (const run of runs) {
    if (run?.ticketId !== ticketId) continue
    if (!latest || String(run.startedAt ?? '') >= String(latest.startedAt ?? '')) latest = run
  }
  return latest
}

/**
 * What a finished Ticket means for its node. Success needs the declared deliverable to exist — a report with no text
 * or a change with no frozen candidate is not a success (AC-038: the completion message alone never advances).
 */
export function nodeOutcomeOf({ node, ticket, run }) {
  const status = String(ticket?.status ?? '')
  if (!ticket) return { state: 'failed', failureClass: 'environment', reason: '节点工单不存在（台账与执行记录不一致）' }
  if (DONE.includes(status) || status === 'dismissed' || status === 'closed') {
    if (node.deliverable === 'change') {
      const candidate = ticket.workflowHold?.candidate ?? run?.candidate
      if (!candidate?.commit) return { state: 'failed', failureClass: 'code-defect', reason: '变更工单没有冻结候选，不能作为通过证据' }
      return { state: 'succeeded', outputDigest: candidate.digest ?? candidate.commit, outputs: { candidate },
        summary: `候选 ${candidate.id ?? candidate.commit}` }
    }
    const report = ticket.links?.report?.text ?? run?.worker?.text ?? ''
    if (!report.trim()) return { state: 'failed', failureClass: 'code-defect', reason: '复核工单没有留下结论正文' }
    return { state: 'succeeded', outputDigest: digestOfText(report), outputs: { report: report.slice(0, 4000) },
      summary: report.slice(0, 200) }
  }
  if (status === 'workflow-held') {
    const candidate = ticket.workflowHold?.candidate
    if (!candidate?.commit) return { state: 'failed', failureClass: 'code-defect', reason: '停在 hold 却没有冻结候选' }
    return { state: 'succeeded', outputDigest: candidate.digest ?? candidate.commit, outputs: { candidate },
      summary: `候选 ${candidate.id ?? candidate.commit}（待复核）` }
  }
  if (status === 'failed' || status === 'gate-blocked' || status === 'interrupted' || status === 'stopped') {
    const code = String(run?.errorCode ?? run?.stopReason ?? status)
    const failureClass = code === 'dispatch_blocked' ? 'environment'
      : ['prepare_failed', 'push_failed', 'mr_failed', 'bootstrap_failed'].includes(code) ? 'environment'
        : 'code-defect'
    return { state: 'failed', failureClass, reason: run?.error ?? `工单结束于 ${status}（${code}）`, code }
  }
  if (status === 'ready' && node.deliverable === 'change') {
    // A change node only ever passes through the workflow hold; "ready" means the run finished outside the hold policy,
    // so its gates are not a reviewable candidate (AC-013/016).
    return { state: 'failed', failureClass: 'code-defect', reason: '变更工单没有停在冻结候选上（缺少工作流 hold）' }
  }
  if (status === 'merged' || status === 'deployed' || status === 'pushed' || status === 'ci-pending') {
    return { state: 'succeeded', outputDigest: digestOfText(ticket.links?.mergeRequest?.sha ?? ticket.links?.commit ?? status),
      outputs: { delivery: status }, summary: `交付状态 ${status}` }
  }
  // queued/preparing/running/working/awaiting-answer: still in flight.
  return { state: 'wait', reason: `工单 ${ticket.id} 当前 ${status || '未知'}`, status }
}

/** One node's failure routed to the node that can act on it (design M04 / AC-043). */
export function reworkPatch(nodes, failedNode, failureClass, reason, code) {
  const implement = nodes.find(node => node.taskRole === 'implement') ?? failedNode
  if (failureClass === 'business-ambiguity') {
    const requirements = nodes.find(node => node.taskRole === 'draft-requirements') ?? failedNode
    return [{ id: requirements.id, patch: { status: 'waiting-human', lastError: { class: failureClass, reason } } }]
  }
  if (failureClass === 'environment') {
    return [{ id: failedNode.id, patch: { status: 'waiting-external',
      lastError: { class: failureClass, reason, ...(code ? { code } : {}) } } }]
  }
  // Code defect: the implementation is opened as a new attempt on the same node id; every node after it is stale.
  const patches = [{ id: implement.id, patch: {
    status: 'pending', iteration: Number(implement.iteration ?? 1) + 1, attempt: 0, ticketId: null, runIds: [],
    outputDigest: '', outputRefs: [], lastError: { class: failureClass, reason, from: failedNode.id },
  } }]
  const order = nodes.map(node => String(node.id))
  const from = order.indexOf(String(implement.id))
  for (const node of nodes.slice(from + 1)) {
    if (DONE.includes(node.status) || ['failed', 'waiting-human', 'waiting-external'].includes(node.status)) {
      patches.push({ id: node.id, patch: { status: 'pending', iteration: Number(node.iteration ?? 1), attempt: 0,
        ticketId: null, runIds: [], outputDigest: '', outputRefs: [], lastError: { class: failureClass, reason, from: failedNode.id } } })
    }
  }
  return patches
}

/**
 * A code-defect rework starts from the candidate the previous attempt froze, not from the branch base: the deliverable is
 * cumulative, and re-deriving the same fix on every iteration wastes the reviewed work and can change it by accident.
 * The previous attempt's Ticket still carries that candidate (`workflowHold.candidate`).
 *
 * @param {{ goal:any, store:any, engine:any, nodes:any[], failedNode:any, failureClass:string, reason:string,
 *   code?:string, log?:Function }} input
 */
async function applyRework({ goal, store, engine, nodes, failedNode, failureClass, reason, code, log = () => {} }) {
  const implement = nodes.find(node => node.taskRole === 'implement')
  // The candidate may sit on an earlier attempt's Ticket (a failed dispatch already cleared `ticketId`), so scan the
  // goal's implement Tickets for the newest frozen candidate instead of trusting the current pointer.
  const held = Object.values(engine?.state?.tickets ?? {})
    .filter(ticket => ticket?.workflow?.goalId === goal?.id && ticket?.workflow?.nodeId === implement?.id
      && ticket?.workflowHold?.candidate?.commit)
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0]
  const baseCandidate = held?.workflowHold?.candidate?.commit ?? ''
  for (const entry of reworkPatch(nodes, failedNode, failureClass, reason, code)) {
    if (entry.id === implement?.id && failureClass === 'code-defect' && baseCandidate) entry.patch.baseCandidate = baseCandidate
    await store.patchNode(entry.id, entry.patch)
  }
  if (failureClass === 'code-defect' && baseCandidate) log(`workflow rework continues from candidate ${baseCandidate.slice(0, 12)}`)
}

/**
 * Run the program node: derive its verdict from records the executor already wrote (never from a completion message).
 * Returns `{state:'succeeded'|'wait'|'failed', ...}`.
 */
async function runProgramNode({ engine, goal, node, nodes, contract, view, publish, deps, log }) {
  const implement = nodes.find(entry => entry.taskRole === 'implement')
  const implementTicket = implement?.ticketId ? engine.state?.tickets?.[implement.ticketId] : undefined
  const held = implementTicket?.workflowHold?.candidate
  if (node.taskRole === 'gates') {
    if (implement?.status !== 'succeeded') return { state: 'wait', reason: '实施节点还没有成功' }
    if (!held) return { state: 'failed', failureClass: 'code-defect', reason: '实施节点没有可核查的冻结候选' }
    return { state: 'succeeded', outputDigest: held.digest ?? held.commit, summary: `候选 ${held.id ?? held.commit}`,
      outputs: { candidate: held } }
  }
  if (node.taskRole === 'validate-acs') {
    const current = view ?? await engine?.goals?.refreshWorkflow?.(goal)
    if (!current) return { state: 'wait', reason: '验证台账还不可读' }
    if (current.outcome === 'passed' || current.outcome === 'accepted-with-exceptions') {
      return { state: 'succeeded', outputDigest: digestOfText(JSON.stringify(current.counts ?? {})),
        summary: `AC 通过 ${current.counts?.passed ?? 0}、例外 ${current.counts?.acceptedWithExceptions ?? 0}` }
    }
    if (current.outcome === 'failed') {
      return { state: 'failed', failureClass: 'code-defect',
        reason: `AC 验证失败（失败 ${current.counts?.failed ?? 0}、未收口 ${current.counts?.pending ?? 0}）` }
    }
    // Not-run/stale/unbound: evidence is missing, which is a person's errand, not a code defect (AC-031/038).
    return { state: 'wait', waitingHuman: true, reason: `AC 验证还没有收口（${current.outcome}）` }
  }
  if (node.taskRole === 'deliver') {
    if (!implementTicket) return { state: 'wait', reason: '没有可交付的实施工单' }
    const status = String(implementTicket.status ?? '')
    if (['pushed', 'ci-pending', 'mr-open', 'merged', 'deployed', 'ci-failed', 'merge-blocked'].includes(status)) {
      return { state: 'succeeded', outputDigest: digestOfText(implementTicket.links?.commit ?? status),
        summary: `交付状态 ${status}`, outputs: { delivery: status } }
    }
    // T06/AC-T06-02: a publish that already threw must not be tried again by §3.5's cheap re-read. The failed attempt
    // leaves `lastError.code`, so every later tick just re-states the wait until a person runs `workflow.retry` (which
    // clears `lastError` and reopens the node). A `deliveryHold` wait carries no code and is still re-read: binding the
    // candidate later must let the held Ticket publish without another manual step.
    if (node.lastError?.code === 'publish-failed') {
      return { state: 'wait', external: true, reason: node.lastError.reason }
    }
    if (status !== 'workflow-held') return { state: 'wait', reason: `实施工单当前 ${status}，还不能交付` }
    const hold = await engine?.deliveryHold?.(implementTicket.id, { candidate: implementTicket.workflowHold?.candidate })
    if (hold) return { state: 'wait', external: true, reason: hold.reason }
    let result
    try {
      result = await publish(implementTicket.id)
    } catch (error) {
      // T06/AC-T06-01: publishing talks to the remote (credentials, branch protection, network), so a throw is an
      // environment/external failure, not a code defect — and it must reach the ledger instead of only the tick log.
      // The environment route parks the node on waiting-external with the reason, so the next tick waits for a person
      // instead of publishing again; only an explicit `workflow.retry` reopens it (AC-T06-02).
      return { state: 'failed', failureClass: 'environment', code: 'publish-failed',
        reason: `发布失败：${error?.message ?? error}` }
    }
    const after = result?.ticket ?? engine.state?.tickets?.[implementTicket.id]
    const afterStatus = String(after?.status ?? '')
    if (['pushed', 'ci-pending', 'mr-open', 'merged', 'deployed'].includes(afterStatus)) {
      return { state: 'succeeded', outputDigest: digestOfText(after.links?.commit ?? afterStatus),
        summary: `已交付（${afterStatus}）`, outputs: { delivery: afterStatus } }
    }
    return { state: 'failed', failureClass: 'environment', reason: `放行后工单状态是 ${afterStatus || '未知'}` }
  }
  if (node.taskRole === 'pr-ready') {
    const status = String(implementTicket?.status ?? '')
    // Merged/deployed is a later, stronger endpoint; it satisfies pr-ready without reading checks.
    if (['merged', 'deployed'].includes(status)) {
      return { state: 'succeeded', outputDigest: digestOfText(status), summary: `终点 ${status}` }
    }
    if (!['pushed', 'ci-pending', 'mr-open', 'ci-failed'].includes(status)) {
      return { state: 'wait', reason: `PR 终点需要先交付（当前 ${status || '未知'}）` }
    }
    const sha = implementTicket?.links?.mergeRequest?.sha ?? implementTicket?.links?.commit
    if (!sha) return { state: 'wait', external: true, reason: '还没有可读取的提交（PR head 缺失）' }
    let checked
    if (deps?.prReady) {
      checked = await deps.prReady({ sha, engine, goal, ticket: implementTicket, node })
    } else {
      const loaded = engine?.readConfig?.() ?? {}
      const repoId = goal.repo ?? goal.repoId
      const repo = configRepos(loaded.config ?? {}).find(item => item.id === repoId)
      if (!repo) return { state: 'failed', failureClass: 'environment', reason: `读不到仓库 ${repoId} 的配置` }
      if (!isGithubRepo(repo)) return { state: 'wait', external: true, reason: 'PR 终点当前只判定 GitHub 仓库' }
      const token = repoToken(loaded, repo) ?? process.env.GITHUB_TOKEN
      const client = (deps?.createGithubClient ?? createGithubClient)({ repo: repo.gitlab.project, token })
      checked = await prReadyOf({ client, sha, requiredChecks: repo.workflow?.requiredCi })
    }
    if (checked.ready) {
      return { state: 'succeeded', outputDigest: digestOfText(sha), summary: `必需检查全部通过 @ ${sha.slice(0, 12)}`,
        outputs: { endpoint: 'pr-ready', sha } }
    }
    // A red check is a code defect, not weather: route it back to the implementer with the failing names and the PR
    // head, instead of parking forever on "CI not green" (design §8 failure routing).
    if (Array.isArray(checked.failed) && checked.failed.length) {
      const pr = implementTicket?.links?.mergeRequest
      const where = pr?.number ? `（PR #${pr.number}，head ${sha.slice(0, 12)}）` : `（head ${sha.slice(0, 12)}）`
      return { state: 'failed', failureClass: 'code-defect',
        reason: `必需检查未通过：${checked.failed.join('、')}${where}` }
    }
    return { state: 'wait', external: true, reason: checked.reason }
  }
  return { state: 'failed', failureClass: 'environment', reason: `未知程序节点 ${node.taskRole}` }
}

/**
 * Advance one workflow goal by at most one step. Called from the goal tick after `refreshWorkflow`; the caller passes
 * the refreshed projection (`view`) and can inject the effects for tests.
 *
 * @param {{ engine:any, goal:any, store:any, view?:any, log?:Function,
 *   deps?:{execute?:Function, publish?:Function, createTicket?:Function, now?:Function} }} input
 */
export async function advanceWorkflow({ engine, goal, store, view, log = () => {}, deps = {} }) {
  const now = deps.now ?? (() => new Date().toISOString())
  const execute = deps.execute ?? (async ticket => executeTicket({ ctx: engine.ctx, engine, ticketId: ticket.id,
    dryRun: false, trigger: 'auto', extraContext: ticket.workflowBrief,
    // Change-delivering nodes stop at the frozen candidate; report nodes are evidence-only and do not publish.
    workflowHold: ticket.workflow?.deliverable === 'change' }))
  const publish = deps.publish ?? (ticketId => publishHeld({ engine, ticketId, log }))
  const createTicket = deps.createTicket ?? injectTicket
  const state = store.ensureLoaded()
  if (!state || state.status !== 'active') return { skipped: 'inactive' }
  if (goal.stopped || goal.state === 'stopped') {
    await store.setStatus('stopped')
    return { skipped: 'goal-stopped' }
  }
  const nodes = Array.isArray(state.nodes) ? state.nodes : []
  if (!nodes.length) return { skipped: 'no-nodes' }
  const contract = { ...(state.contract ?? {}), contractRevision: Number(goal.workflowRef?.contractRevision ?? state.revision ?? 0) }

  // 1. Reconcile in-flight nodes with the Tickets the executor actually finished.
  for (const node of nodes) {
    if (!['dispatching', 'running'].includes(node.status)) continue
    const ticket = node.ticketId ? engine.state?.tickets?.[node.ticketId] : undefined
    if (!ticket) {
      await store.patchNode(node.id, { status: 'pending', lastError: { class: 'environment', reason: '节点工单丢失' } })
      continue
    }
    if (BUSY_TICKET.includes(String(ticket.status))) continue
    if (String(ticket.status) === 'ready' && !node.ticketId) continue
    const run = latestRunOf(engine, ticket.id)
    const outcome = nodeOutcomeOf({ node, ticket, run })
    if (outcome.state === 'wait') continue
    if (outcome.state === 'succeeded') {
      await store.patchNode(node.id, { status: 'succeeded', outputDigest: outcome.outputDigest,
        outputRefs: [`ticket:${ticket.id}`], summary: outcome.summary, retry: false,
        runIds: [...new Set([...(node.runIds ?? []), ...(run?.id ? [run.id] : [])])] })
      const intention = (store.ensureLoaded().intentions ?? []).find(entry => entry.ticketId === ticket.id)
      if (intention?.key) await store.settleAttempt(intention.key, 'consumed').catch(() => {})
      log(`workflow ${goal.id}: node ${node.id} succeeded from ticket ${ticket.id}`)
    } else {
      await applyRework({ goal, store, engine, nodes, failedNode: node, failureClass: outcome.failureClass,
        reason: outcome.reason, code: outcome.code, log })
      log(`workflow ${goal.id}: node ${node.id} failed (${outcome.failureClass}): ${outcome.reason}`)
    }
  }

  // 2. A confirmed contract is the human decision the confirm node represents; the decision is written on the ledger
  // by `confirmWorkflowTarget`, so the node succeeds from that record instead of needing a ticket (AC-011).
  const confirmNow = store.ensureLoaded()
  if (contract.confirmedAt) {
    const confirmNode = confirmNow.nodes.find(node => node.taskRole === 'confirm-contract')
    const depsDone = confirmNode && (confirmNode.dependsOn ?? []).every(id =>
      confirmNow.nodes.find(node => node.id === id)?.status === 'succeeded')
    if (confirmNode && confirmNode.status !== 'succeeded' && depsDone) {
      await store.patchNode(confirmNode.id, { status: 'succeeded', outputDigest: contract.target,
        outputRefs: [contract.confirmationRef].filter(Boolean), summary: `确认被测版本 ${contract.target}` })
    }
  }

  // 3. Recompute input digests (a changed contract or upstream output reopens a stale success). This pass follows the
  // confirm write above: the confirm node's output digest is what its successors hash.
  const fresh = store.ensureLoaded()
  const digests = inputDigestsOf({ nodes: fresh.nodes, contract, revision: fresh.revision })
  // Binding the target to the candidate the reviewer already covered is not a change of what was reviewed: keep the
  // success and absorb the new digest instead of asking the reviewer to read the same commit twice.
  const gates = fresh.nodes.find(entry => entry.taskRole === 'gates')
  const reviewedCommit = gates?.outputs?.candidate?.commit
  const absorbed = new Set()
  if (reviewedCommit && contract.target && String(reviewedCommit) === String(contract.target)) {
    for (const node of fresh.nodes) {
      if (node.status === 'succeeded' && node.bindsTarget && node.taskRole === 'review-code') absorbed.add(node.id)
    }
  }
  for (const node of fresh.nodes) {
    if (node.inputDigest !== digests[node.id] && ['pending', 'ready', 'succeeded', 'waiting-human', 'waiting-external'].includes(node.status)) {
      if (absorbed.has(node.id)) log(`workflow ${goal.id}: node ${node.id} covered ${reviewedCommit}; binding keeps the review`)
      await store.patchNode(node.id, { inputDigest: digests[node.id] })
    }
  }

  // 3.5 A program check that parks on waiting-human/waiting-external (CI not green yet, AC evidence not imported yet)
  // is a cheap re-read, not a terminal state: re-run it every tick so a late green pipeline or evidence record moves
  // the workflow on without an operator clicking retry. Human nodes stay waiting (AC-020/036).
  for (const node of store.ensureLoaded().nodes.filter(item => item.kind === 'program'
    && ['waiting-external', 'waiting-human'].includes(item.status))) {
    const outcome = await runProgramNode({ engine, goal, node, nodes: store.ensureLoaded().nodes, contract, view, publish, deps, log })
    if (outcome.state === 'failed') {
      await applyRework({ goal, store, engine, nodes: store.ensureLoaded().nodes, failedNode: node,
        failureClass: outcome.failureClass, reason: outcome.reason, code: outcome.code, log })
      log(`workflow ${goal.id}: node ${node.id} failed (${outcome.failureClass}): ${outcome.reason}`)
      continue
    }
    if (outcome.state !== 'succeeded') {
      // Keep the parked reason current: a stale "读不到配置" beside a healthy check is worse than no note at all.
      if (outcome.state === 'wait' && outcome.reason && outcome.reason !== node.lastError?.reason) {
        await store.patchNode(node.id, { lastError: { class: 'environment', reason: outcome.reason } })
      }
      continue
    }
    await store.patchNode(node.id, { status: 'succeeded', outputDigest: outcome.outputDigest, outputs: outcome.outputs,
      inputDigest: digests[node.id], summary: outcome.summary, retry: false })
    log(`workflow ${goal.id}: node ${node.id} succeeded on recheck`)
  }

  // 4. Ask the pure planner for the next action.
  const current = store.ensureLoaded()
  const finalDigests = inputDigestsOf({ nodes: current.nodes, contract, revision: current.revision })
  const action = nextActionOf({ goalId: goal.id, contractRevision: contract.contractRevision ?? current.revision,
    nodes: current.nodes, inputDigests: finalDigests })
  if (process.env.WORKFLOW_DEBUG) {
    for (const node of current.nodes) {
      if (node.status === 'succeeded' && String(node.inputDigest) !== String(finalDigests[node.id])) {
        console.error('digest-mismatch', node.id, JSON.stringify(node.inputDigest), JSON.stringify(finalDigests[node.id]))
      }
    }
  }
  if (action.action === 'stop') {
    const allDone = current.nodes.length > 0 && current.nodes.every(node => node.status === 'succeeded')
    if (allDone) {
      const endpoint = current.nodes.find(node => node.taskRole === 'pr-ready')?.status === 'succeeded'
        ? 'pr-ready' : 'completed'
      await store.setStatus('completed', { outcome: endpoint })
      return { completed: true, outcome: endpoint }
    }
    // A stuck graph is a wait for a person (retry/edit nodes), not a corrupt ledger: `waiting` stays writable.
    await store.setStatus('waiting', { reason: action.reason })
    return { blocked: action.reason }
  }
  if (action.action === 'wait') {
    if (action.status === 'waiting-human' && action.nodeId) {
      await store.patchNode(action.nodeId, { status: 'waiting-human', lastError: null })
    }
    return { waiting: action.reason, nodeId: action.nodeId }
  }

  // 4. Dispatch. The intention and its budget reservation are written before the Ticket exists.
  const node = current.nodes.find(entry => entry.id === action.nodeId)
  if (!node) return { skipped: 'node-missing' }
  const plan = await store.planIntention({ key: action.key, nodeId: node.id, actionKind: action.actionKind,
    inputDigest: node.inputDigest ?? '', params: { attempt: action.attempt, taskRole: node.taskRole } })
  if (!plan.ok) {
    await store.setStatus('waiting', { reason: `预算用尽：${plan.limit} 已达到 ${plan.allowed}` })
    return { blocked: 'budget', limit: plan.limit }
  }
  if (action.actionKind === 'run-program-node') {
    const result = await runProgramNode({ engine, goal, node, nodes: current.nodes, contract, view, publish, deps, log })
    if (result.state === 'succeeded') {
      await store.patchNode(node.id, { status: 'succeeded', outputDigest: result.outputDigest, summary: result.summary,
        outputRefs: [`program:${node.id}`] })
      await store.setIntention(action.key, { status: 'finished' })
      log(`workflow ${goal.id}: program node ${node.id} succeeded`)
    } else if (result.state === 'wait') {
      if (result.waitingHuman) await store.patchNode(node.id, { status: 'waiting-human', lastError: { reason: result.reason } })
      else if (result.external) await store.patchNode(node.id, { status: 'waiting-external', lastError: { reason: result.reason } })
      return { waiting: result.reason, nodeId: node.id }
    } else {
      for (const entry of reworkPatch(current.nodes, node, result.failureClass, result.reason, result.code)) {
        await store.patchNode(entry.id, entry.patch)
      }
      log(`workflow ${goal.id}: program node ${node.id} failed (${result.failureClass}): ${result.reason}`)
    }
    return { program: node.id, state: result.state }
  }
  if (action.actionKind === 'await-human') {
    await store.setIntention(action.key, { status: 'planned' })
    await store.patchNode(node.id, { status: 'waiting-human' })
    return { waitingHuman: node.id }
  }
  const reservation = await store.reserveAttempt({ id: action.key, nodeId: node.id, kind: 'worker' })
  if (!reservation.ok) {
    await store.setStatus('waiting', { reason: `预算用尽：${reservation.limit} 已达到 ${reservation.allowed}` })
    return { blocked: 'budget', limit: reservation.limit }
  }
  const existingTicket = plan.intention.ticketId ? engine.state?.tickets?.[plan.intention.ticketId] : undefined
  if (existingTicket) {
    // A crash after Ticket creation but before the node update: reuse it, never dispatch a second one (AC-018).
    await store.patchNode(node.id, { status: 'dispatching', attempt: action.attempt, ticketId: existingTicket.id,
      runIds: node.runIds ?? [] })
    if (!BUSY_TICKET.includes(String(existingTicket.status)) && String(existingTicket.status) !== 'workflow-held') {
      void Promise.resolve(execute(existingTicket)).catch(error => log(`workflow execute ${existingTicket.id}: ${error?.message ?? error}`))
    }
    return { dispatched: existingTicket.id, reused: true }
  }

  const upstream = upstreamOf(current.nodes, node)
    .map(entry => ({ id: entry.id, summary: entry.summary, digest: entry.outputDigest, report: entry.outputs?.report }))
  const reviewSource = node.deliverable === 'report'
    ? current.nodes.map(entry => entry.outputs?.candidate).find(Boolean) ?? undefined
    : undefined
  const brief = workflowBrief({ goal, node, contract, upstream, candidate: reviewSource })
  let ticket
  try {
    ticket = await createTicket({ engine, title: `${String(goal.title ?? goal.id).slice(0, 80)} · ${node.lifecycleStage}`,
      body: `工作流节点 ${node.id}：按节点任务执行，产物与结论写进结果目录。`,
      repoId: goal.repoId, fromUid: 'workflow', goalId: goal.id,
      route: { deliverable: node.deliverable === 'change' ? 'change' : 'report' },
      workflow: { key: action.key, nodeId: node.id, attempt: action.attempt, inputDigest: node.inputDigest, brief,
        taskRole: node.taskRole, lifecycleStage: node.lifecycleStage, deliverable: node.deliverable, baseCandidate: node.baseCandidate,
        independent: node.independent === true, candidate: reviewSource,
        node: { id: node.id, taskRole: node.taskRole, lifecycleStage: node.lifecycleStage, deliverable: node.deliverable,
          independent: node.independent === true, inheritBot: node.inheritBot === true, inputDigest: node.inputDigest } } })
  } catch (error) {
    await store.setIntention(action.key, { status: 'released' })
    await store.settleAttempt(action.key, 'released').catch(() => {})
    await store.patchNode(node.id, { status: 'failed', lastError: { class: 'environment', reason: `建单失败：${error?.message ?? error}` }, retry: false })
    return { failed: 'ticket-create', error: String(error?.message ?? error) }
  }
  ticket.workflowBrief = brief
  ticket.workflowHold = node.deliverable === 'change'
  await store.setIntention(action.key, { status: 'created', ticketId: ticket.id })
  await store.patchNode(node.id, { status: 'dispatching', attempt: action.attempt, ticketId: ticket.id,
    runIds: node.runIds ?? [] })
  log(`workflow ${goal.id}: dispatched node ${node.id} as ticket ${ticket.id}`)
  void Promise.resolve(execute(ticket)).catch(error => log(`workflow execute ${ticket.id}: ${error?.message ?? error}`))
  return { dispatched: ticket.id, nodeId: node.id }
}
