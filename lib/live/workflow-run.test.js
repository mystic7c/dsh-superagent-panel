import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:net'
import { startLocalUat, stopLocalUat } from './local-uat.js'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkflowStore } from './workflow-store.js'
import { instantiateNodes, templateOf } from './workflow.js'
import { advanceWorkflow, deploymentIdentityProblem, inputDigestsOf, nodeOutcomeOf, reworkPatch, workflowEndpointOf,
  reviewVerdictOf, roleReportProblemDetail, upstreamOf, workflowBrief } from './workflow-run.js'
import { findingFingerprintOf, findingSnapshotOf } from './findings.js'
import { deploymentBindingOf } from './deployment.js'
import { buildContract } from './verification.js'
import { runCommand as realRunCommand } from './executor.js'
import { builtinRoles } from './roles.js'
import { acquireResources } from './resource-lease.js'
import { saveLedger } from './change-ledger.js'

test('change@5 reports deployment only after await-deploy succeeds', () => {
  const nodes = templateOf('change', { localUat: true }).nodes.map(node => ({ ...node, status: 'succeeded', outputs: {} }))
  nodes.find(node => node.id === 'pr-ready').outputs = { endpoint: 'pr-ready' }
  nodes.find(node => node.id === 'await-deploy').status = 'waiting-external'
  assert.equal(workflowEndpointOf(nodes), 'pr-ready')
  nodes.find(node => node.id === 'await-deploy').status = 'succeeded'
  nodes.find(node => node.id === 'await-deploy').outputs = { endpoint: 'deployed' }
  assert.equal(workflowEndpointOf(nodes), 'deployed')
})

async function fixture(overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-run-'))
  const store = new WorkflowStore({ stateDir: dir, goalId: 'g1' })
  await store.load()
  await store.claim('test-instance')
  const templateId = overrides.template ?? 'change'
  // 既有用例验证 change@2 的接力与预算；change@3 的设计节点由专门用例覆盖。
  const template = templateOf(templateId, { localUat: overrides.localUat === true })
  await store.atomic(state => {
    state.template = { id: template.id, version: template.version, digest: template.digest }
    state.nodes = instantiateNodes(template)
    state.contract = { target: '', environment: 'test', confirmedAt: null, acIds: ['AC-1'] }
    state.status = 'active'
    if (overrides.budget) state.budget = { ...state.budget, ...overrides.budget }
    return state
  })
  const engine = { stateDir: dir, state: { tickets: {}, runs: [] }, ctx: {},
    goals: { refreshWorkflow: async () => ({ outcome: 'pending', counts: { passed: 0, failed: 0, pending: 1 } }) } }
  const goal = { id: 'g1', title: '让导入不再静默失败', repoId: 'r1', workflowRef: { contractRevision: 2 },
    state: 'active', mode: 'loop', phase: 'testing' }
  return { dir, store, engine, goal, cleanup: async () => {
    // Async dispatch can expose its in-memory node update before the ledger write finishes.
    // Drain that write before removing the fixture directory.
    await store.queue(async () => {})
    store.close()
    await rm(dir, { recursive: true, force: true })
  } }
}

// Multi-repository config for workflow dispatch tests: repo-a is the default (legacy top-level dev), repo-b uses
// develop, repo-off is disabled. The top-level branches intentionally match repo-a so only the selected repo proves
// that buildRecords reads per-repository metadata.
const dispatchConfig = {
  octo: { watchChatIds: ['chat-1'], allowSenderIds: [], allowAnyHuman: true, channelType: 2 },
  executor: {},
  baseBranch: 'dev',
  gitlab: { targetBranch: 'dev' },
  defaultRepo: 'repo-a',
  repos: [
    { id: 'repo-a', name: 'A', kind: 'web', baseBranch: 'dev', gitlab: { targetBranch: 'dev' } },
    { id: 'repo-b', name: 'B', kind: 'web', baseBranch: 'develop', gitlab: { targetBranch: 'develop' } },
    { id: 'repo-off', name: 'Off', kind: 'web', baseBranch: 'develop', gitlab: { targetBranch: 'develop' }, enabled: false },
  ],
}

/**
 * Engine backed by a real ticket document so the default injectTicket path (repo lookup + buildRecords) runs instead
 * of a stub. `goalOverrides` sets/clears goal.repo / goal.repoId per scenario.
 */
function injectable(f, goalOverrides = {}) {
  const doc = { tickets: {}, threads: {}, triggers: {}, decisions: {}, ticketOrder: [], runs: [] }
  const goal = { ...f.goal, ...goalOverrides }
  const engine = {
    ...f.engine,
    readConfig: () => ({ exists: true, config: dispatchConfig, tokens: {}, error: undefined }),
    goals: { ...f.engine.goals, list: () => [goal] },
    state: {
      tickets: doc.tickets,
      runs: doc.runs,
      atomic: async mutate => {
        const next = await mutate(doc)
        return next ?? doc
      },
    },
  }
  return { engine, doc, goal }
}

/**
 * Give the currently-succeeded nodes the input digest the controller records when an attempt passes. Tests that forge
 * a mid-workflow ledger (rather than driving every dispatch) must do this: a success without its input identity would
 * be re-opened by the next advance, which is the rule P1-2 introduced.
 */
async function seedSucceededDigests(f, { keep = [] } = {}) {
  await f.store.atomic(state => {
    const digests = inputDigestsOf({ nodes: state.nodes,
      contract: { ...state.contract, contractRevision: Number(f.goal.workflowRef?.contractRevision ?? state.revision) },
      revision: state.revision })
    for (const node of state.nodes) {
      if (node.status === 'succeeded' && !keep.includes(node.id)) node.inputDigest = digests[node.id]
    }
    return state
  })
}

test('第一次推进只派 draft-requirements：动作键/意图/节点都落账，且只执行一次', async () => {
  const f = await fixture()
  try {
    const executed = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-${executed.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      return ticket
    }
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket, execute: async ticket => { executed.push(ticket.id) } } })
    assert.equal(result.nodeId, 'draft-requirements')
    assert.deepEqual(executed, ['tkt-1'])
    const state = f.store.ensureLoaded()
    assert.equal(state.nodes.find(n => n.id === 'draft-requirements').status, 'dispatching')
    assert.equal(state.intentions.length, 1)
    assert.equal(state.intentions[0].ticketId, 'tkt-1')
    assert.equal(state.budget.tickets, 1)
    assert.deepEqual(state.budget.reservations.map(r => r.state), ['reserved'])
    // a second tick while the Ticket runs must not dispatch again
    const again = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket, execute: async ticket => { executed.push(ticket.id) } } })
    assert.equal(again.waiting !== undefined || again.skipped !== undefined, true)
    assert.deepEqual(executed, ['tkt-1'])
  } finally { await f.cleanup() }
})

test('AC-WF-GOAL-REPO-01：工作流派单继承 goal.repo 并按目标仓库配置建单', async () => {
  const f = await fixture()
  try {
    const { engine, doc, goal } = injectable(f, { repo: 'repo-b', repoId: undefined })
    const result = await advanceWorkflow({ engine, goal, store: f.store, deps: { execute: async () => {} } })
    const tickets = Object.values(doc.tickets)
    assert.equal(tickets.length, 1)
    assert.equal(result.dispatched, tickets[0].id)
    assert.equal(tickets[0].repoId, 'repo-b')
    assert.equal(tickets[0].baseBranch, 'develop')
    assert.equal(tickets[0].targetBranch, 'develop')
    assert.equal(f.store.ensureLoaded().nodes.find(n => n.id === 'draft-requirements').ticketId, tickets[0].id)
  } finally { await f.cleanup() }
})

test('AC-WF-GOAL-REPO-02：goal.repo 优先于旧 repoId，仅旧字段与字段缺失各有兼容路径', async () => {
  const cases = [
    { name: 'goal.repo 与 goal.repoId 冲突', overrides: { repo: 'repo-b', repoId: 'repo-a' },
      repoId: 'repo-b', branch: 'develop' },
    { name: '仅旧 goal.repoId', overrides: { repo: undefined, repoId: 'repo-b' },
      repoId: 'repo-b', branch: 'develop' },
    { name: '两字段都缺失走默认仓库', overrides: { repo: undefined, repoId: undefined },
      repoId: 'repo-a', branch: 'dev' },
  ]
  for (const item of cases) {
    const f = await fixture()
    try {
      const { engine, doc, goal } = injectable(f, item.overrides)
      const result = await advanceWorkflow({ engine, goal, store: f.store, deps: { execute: async () => {} } })
      const tickets = Object.values(doc.tickets)
      assert.equal(tickets.length, 1, item.name)
      assert.equal(result.dispatched, tickets[0].id, item.name)
      assert.equal(tickets[0].repoId, item.repoId, item.name)
      assert.equal(tickets[0].baseBranch, item.branch, item.name)
      assert.equal(tickets[0].targetBranch, item.branch, item.name)
    } finally { await f.cleanup() }
  }
})

test('AC-WF-GOAL-REPO-02：显式未知或停用仓库派单失败、释放意图且不在其他仓库建单', async () => {
  const cases = [
    { name: '显式未知 goal.repo', overrides: { repo: 'repo-ghost', repoId: undefined },
      error: /unknown repoId: repo-ghost/ },
    { name: '仅旧 goal.repoId 指向未知仓库', overrides: { repo: undefined, repoId: 'repo-ghost' },
      error: /unknown repoId: repo-ghost/ },
    { name: '显式停用仓库', overrides: { repo: 'repo-off', repoId: 'repo-a' },
      error: /repository disabled: repo-off/ },
  ]
  for (const item of cases) {
    const f = await fixture()
    try {
      const { engine, doc, goal } = injectable(f, item.overrides)
      const result = await advanceWorkflow({ engine, goal, store: f.store,
        deps: { execute: async () => { throw new Error('failed dispatch must not execute a ticket') } } })
      assert.equal(result.failed, 'ticket-create', item.name)
      assert.match(result.error, item.error, item.name)
      assert.equal(Object.keys(doc.tickets).length, 0, item.name)
      const state = f.store.ensureLoaded()
      const node = state.nodes.find(n => n.id === 'draft-requirements')
      assert.equal(node.status, 'failed', item.name)
      assert.match(node.lastError.reason, item.error, item.name)
      assert.equal(node.lastError.reasonI18n.code, 'workflow.node-dispatch-failed', item.name)
      assert.equal(node.lastError.reasonI18n.values.error, result.error, item.name)
      assert.equal(state.intentions[0].status, 'released', item.name)
      assert.equal(state.budget.reservations[0].state, 'released', item.name)
      assert.equal(state.budget.agentRuns, 0, item.name)
    } finally { await f.cleanup() }
  }
})

test('D-13：执行启动异步拒绝时工单落 failed，意图/预算释放且节点有可展示错误', async () => {
  const f = await fixture()
  try {
    const { engine, doc, goal } = injectable(f, { repo: 'repo-a', repoId: undefined })
    const result = await advanceWorkflow({ engine, goal, store: f.store, deps: {
      execute: async () => { throw new Error('执行桥连接失败') },
    } })
    assert.ok(result.dispatched)
    for (let i = 0; i < 100; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      const current = f.store.ensureLoaded().nodes.find(item => item.id === 'draft-requirements')
      if (current.lastError?.reason?.includes('执行启动失败')) break
    }
    const ticket = doc.tickets[result.dispatched]
    assert.equal(ticket.status, 'failed')
    assert.match(ticket.error, /执行桥连接失败/)
    assert.equal(ticket.stopReason, 'dispatch_failed')
    const state = f.store.ensureLoaded()
    const node = state.nodes.find(item => item.id === 'draft-requirements')
    assert.equal(node.status, 'dispatching', '下一轮对账据 failed 工单判定失败，不伪装成功')
    assert.equal(node.retry, false, JSON.stringify(node))
    assert.match(node.lastError?.reason ?? '', /执行启动失败.*执行桥连接失败/)
    assert.equal(node.lastError?.reasonI18n?.code, 'workflow.node-dispatch-failed')
    assert.equal(state.intentions[0].status, 'released')
    assert.equal(state.budget.reservations[0].state, 'released')
    assert.equal(state.budget.agentRuns, 0)
  } finally { await f.cleanup() }
})

test('validation-only：确认候选后推进逐 AC 证据，人工验收仍等待显式决定', async () => {
  const f = await fixture({ template: 'validation-only' })
  try {
    const deps = { createTicket: async () => { throw new Error('validation-only must not dispatch a worker') },
      execute: async () => {} }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    assert.equal(f.store.ensureLoaded().nodes[0].status, 'waiting-human')
    await f.store.atomic(state => { state.contract = { ...state.contract, target: 'candidate-1',
      confirmedAt: '2026-12-11T00:00:00Z', confirmationRef: 'confirm-1' }; return state })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      view: { outcome: 'passed', counts: { passed: 1 } }, deps })
    assert.equal(f.store.ensureLoaded().nodes[0].status, 'succeeded')
    assert.equal(f.store.ensureLoaded().nodes[1].status, 'succeeded')
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      view: { outcome: 'passed', counts: { passed: 1 } }, deps })
    assert.equal(f.store.ensureLoaded().nodes[2].status, 'waiting-human')
    assert.notEqual(f.store.ensureLoaded().status, 'completed', 'AC evidence does not impersonate human acceptance')
    assert.equal(f.store.budgetSummary().agentRuns, 0)
    await f.store.atomic(state => { state.contract = { ...state.contract, target: 'candidate-2',
      confirmedAt: '2026-12-11T01:00:00Z', confirmationRef: 'confirm-2' }; return state })
    for (let i = 0; i < 3; i++) await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      view: { outcome: 'incomplete', counts: { pending: 1 } }, deps })
    assert.notEqual(f.store.ensureLoaded().nodes[1].status, 'succeeded', 'new candidate cannot inherit the old AC pass')
    // 节点原因/摘要带 code，客户端据此翻译；中文原文保留给日志和回退。
    const waitingNode = f.store.ensureLoaded().nodes[1]
    assert.equal(waitingNode.lastError.reason, 'AC 验证还没有收口（incomplete）')
    assert.deepEqual(waitingNode.lastError.reasonI18n,
      { code: 'workflow.ac-open', values: { outcome: 'incomplete' } })
    const confirmNode = f.store.ensureLoaded().nodes[0]
    assert.equal(confirmNode.summaryI18n?.code, 'workflow.candidate-confirmed')
    assert.equal(confirmNode.summaryI18n.values.target, 'candidate-2')
  } finally { await f.cleanup() }
})

test('复核结论读回后节点成功；确认契约是人工记录，下一步派实施', async () => {
  const f = await fixture()
  try {
    const executed = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-${executed.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      return ticket
    }
    const execute = async ticket => { executed.push(ticket.id) }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    const ticket = f.engine.state.tickets['tkt-1']
    ticket.status = 'closed'
    ticket.links.report = { text: '需求已在 docs/specs 中覆盖：AC-1\n```json\n{"scope":"范围","acIds":["AC-1"],"uxd":{"flows":["f"],"states":["s"],"copy":["c"],"accessibility":["a"]},"ddd":{"contexts":["c"],"invariants":["i"],"transactions":["t"],"crossDomain":["x"]},"layers":{"host":["lib/a.js"],"client":[]},"riskLevel":"M","risks":[],"steps":["实现"],"verification":["AC-1 单测"],"openQuestions":[]}\n```' }
    f.engine.state.runs.push({ id: 'run-1', ticketId: ticket.id, startedAt: '2026-01-01T00:00:00Z',
      deliverableCheck: { ok: true }, worker: { usage: { total_tokens: 0 }, text: '需求已覆盖' } })
    await f.store.atomic(state => { state.contract = { ...state.contract, target: 'abc123', confirmedAt: '2026-01-01T00:00:00Z' }; return state })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    const state = f.store.ensureLoaded()
    assert.equal(state.nodes.find(n => n.id === 'draft-requirements').status, 'succeeded')
    assert.equal(state.nodes.find(n => n.id === 'confirm-contract').status, 'succeeded')
    assert.equal(state.nodes.find(n => n.id === 'design-solution').status, 'dispatching')
    assert.equal(executed.length, 2)
    // M05/M07：报告节点留下完整正文工件，实施任务包拿到路径与摘要，而不是只有截断文本。
    const draft = state.nodes.find(n => n.id === 'draft-requirements')
    assert.ok(draft.outputs?.artifact?.ref)
    assert.equal(draft.outputs.artifact.digest, digestOf('需求已在 docs/specs 中覆盖：AC-1\n```json\n{"scope":"范围","acIds":["AC-1"],"uxd":{"flows":["f"],"states":["s"],"copy":["c"],"accessibility":["a"]},"ddd":{"contexts":["c"],"invariants":["i"],"transactions":["t"],"crossDomain":["x"]},"layers":{"host":["lib/a.js"],"client":[]},"riskLevel":"M","risks":[],"steps":["实现"],"verification":["AC-1 单测"],"openQuestions":[]}\n```'))
    assert.match(String(draft.outputRefs.join(' ')), /artifact:/)
    const artifactText = await readFile(join(f.dir, 'workflow', 'g1', 'artifacts', draft.outputs.artifact.ref), 'utf8')
    assert.equal(artifactText, '需求已在 docs/specs 中覆盖：AC-1\n```json\n{"scope":"范围","acIds":["AC-1"],"uxd":{"flows":["f"],"states":["s"],"copy":["c"],"accessibility":["a"]},"ddd":{"contexts":["c"],"invariants":["i"],"transactions":["t"],"crossDomain":["x"]},"layers":{"host":["lib/a.js"],"client":[]},"riskLevel":"M","risks":[],"steps":["实现"],"verification":["AC-1 单测"],"openQuestions":[]}\n```')
    const implementTicket = f.engine.state.tickets['tkt-2']
    assert.match(String(implementTicket.workflowBrief), /上游权威产物/)
    assert.ok(String(implementTicket.workflowBrief).includes(draft.outputs.artifact.ref),
      '任务包给出权威产物文件名')
  } finally { await f.cleanup() }
})

test('闸门失败按代码缺陷回到 implement 的新尝试，并作废其后的节点', async () => {
  const f = await fixture()
  try {
    const nodes = f.store.ensureLoaded().nodes
    nodes.find(n => n.id === 'implement').status = 'dispatching'
    nodes.find(n => n.id === 'implement').attempt = 1
    nodes.find(n => n.id === 'implement').ticketId = 'tkt-9'
    nodes.find(n => n.id === 'implement').iteration = 1
    nodes.find(n => n.id === 'gates').status = 'pending'
    f.engine.state.tickets['tkt-9'] = { id: 'tkt-9', status: 'gate-blocked', workflow: {}, links: {} }
    f.engine.state.runs.push({ id: 'run-9', ticketId: 'tkt-9', status: 'failed', errorCode: 'gate_failed',
      error: 'lint failed', startedAt: '2026-01-01T00:00:00Z' })
    await f.store.atomic(state => { state.contract = { ...state.contract, target: 'abc', confirmedAt: 'x' }; return state })
    const patches = reworkPatch(nodes, nodes.find(n => n.id === 'implement'), 'code-defect', 'lint failed')
    assert.equal(patches[0].patch.iteration, 2)
    assert.equal(patches[0].patch.status, 'pending')
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('should not create') }, execute: async () => {} } })
    assert.ok(result.failed === 'ticket-create' || result.waiting !== undefined || result.dispatched !== undefined)
    const state = f.store.ensureLoaded()
    assert.equal(state.nodes.find(n => n.id === 'implement').iteration, 2)
  } finally { await f.cleanup() }
})

test('停止、退出未知和闸门暂停都保留实施工单及轮次，后续 Run 仍可核对', async () => {
  const f = await fixture()
  try {
    const node = f.store.ensureLoaded().nodes.find(n => n.id === 'implement')
    Object.assign(node, { status: 'dispatching', iteration: 1, attempt: 1, ticketId: 'tkt-original' })
    const ticket = { id: node.ticketId, status: 'ready', runId: 'run-original', links: {} }
    f.engine.state.tickets[ticket.id] = ticket
    const run = { id: ticket.runId, ticketId: ticket.id, status: 'stopped' }
    f.engine.state.runs = [run]
    const deps = { createTicket: async () => assert.fail('must keep the original ticket') }
    const setNode = patch => f.store.patchNode('implement', patch)
    for (const status of ['stopped', 'interrupted']) {
      await setNode({ status: 'dispatching' })
      run.status = status
      await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
      const current = f.store.ensureLoaded().nodes.find(n => n.id === 'implement')
      assert.equal(current.ticketId, ticket.id)
      assert.equal(current.iteration, 1)
      assert.equal(current.attempt, 1)
      assert.equal(current.status, 'waiting-external')
      assert.equal(current.lastError?.reasonI18n?.code, 'workflow.ticket-run-interrupted-waiting')
      assert.deepEqual(current.runIds, [run.id])
      // 再 tick 一次不重复刷错误/不丢原工单。
      await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
      const again = f.store.ensureLoaded().nodes.find(n => n.id === 'implement')
      assert.equal(again.status, 'waiting-external')
      assert.equal(again.ticketId, ticket.id)
      assert.equal(again.lastError?.reasonI18n?.code, 'workflow.ticket-run-interrupted-waiting')
    }
    await setNode({ status: 'dispatching' })
    ticket.status = 'gate-blocked'
    ticket.pendingGate = { name: 'lint' }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    const waiting = f.store.ensureLoaded().nodes.find(n => n.id === 'implement')
    assert.equal(waiting.ticketId, ticket.id)
    assert.equal(waiting.lastError?.reasonI18n?.code, 'workflow.ticket-awaiting-gate')
    await setNode({ status: 'dispatching' })
    ticket.status = 'working'
    ticket.runId = 'run-continued'
    f.engine.state.runs.unshift({ id: ticket.runId, ticketId: ticket.id, status: 'running', previousRunId: run.id })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    assert.equal(f.store.ensureLoaded().nodes.find(n => n.id === 'implement').attempt, 1)
    // AC-FIX-RUNTIME-03：操作者重试后重开 attempt+1，新工单替代 ticketId，原工单/run 留作审计。
    await setNode({ status: 'dispatching' })
    ticket.status = 'ready'
    ticket.runId = 'run-original'
    run.status = 'interrupted'
    f.engine.state.runs = [run]
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    assert.equal(f.store.ensureLoaded().nodes.find(n => n.id === 'implement').status, 'waiting-external')
    await setNode({ status: 'pending', retry: false, lastError: null })
    await f.store.atomic(state => { for (const n of state.nodes) if (n.id !== 'implement') n.status = 'succeeded'; return state })
    await seedSucceededDigests(f, { keep: ['implement'] })
    const created = []
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async args => { created.push(args); return { id: 'tkt-attempt-2', status: 'queued', links: {} } },
        execute: async () => {} } })
    assert.equal(created.length, 1)
    const reworked = f.store.ensureLoaded().nodes.find(n => n.id === 'implement')
    assert.equal(reworked.attempt, 2)
    assert.equal(reworked.ticketId, 'tkt-attempt-2')
    assert.equal(reworked.previousTicketId, 'tkt-original')
    assert.equal(f.engine.state.tickets['tkt-original'], ticket)
    assert.equal(f.engine.state.tickets['tkt-original'].runId, 'run-original')
  } finally { await f.cleanup() }
})

test('AC-FIX-RUNTIME-03：可恢复等待的节点在工单随后交付后自动推进，不重开新尝试', async () => {
  const f = await fixture()
  try {
    const executed = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-${executed.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      return ticket
    }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket, execute: async ticket => { executed.push(ticket.id) } } })
    const ticket = f.engine.state.tickets['tkt-1']
    // 插件重载与在飞执行重叠：run 先被标为 interrupted，控制器把节点停在可恢复等待。
    const run = { id: 'run-1', ticketId: ticket.id, status: 'interrupted', startedAt: '2026-01-01T00:00:00Z' }
    f.engine.state.runs.push(run)
    ticket.status = 'ready'
    ticket.runId = run.id
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute: async () => {} } })
    let node = f.store.ensureLoaded().nodes.find(n => n.id === 'draft-requirements')
    assert.equal(node.status, 'waiting-external')
    assert.equal(node.lastError?.code, 'run-interrupted')
    // 同一张工单随后正常交付报告：停在等待的节点应读到它并成功，而不是要求人工重试。
    ticket.status = 'closed'
    ticket.links = { ...ticket.links, report: { text: '需求已在 docs/specs 中覆盖：AC-1\n```json\n{"scope":"范围","acIds":["AC-1"],"uxd":{"flows":["f"],"states":["s"],"copy":["c"],"accessibility":["a"]},"ddd":{"contexts":["c"],"invariants":["i"],"transactions":["t"],"crossDomain":["x"]},"layers":{"host":["lib/a.js"],"client":[]},"riskLevel":"M","risks":[],"steps":["实现"],"verification":["AC-1 单测"],"openQuestions":[]}\n```' } }
    Object.assign(run, { status: 'closed', exitConfirmed: true, stopReason: 'report_delivered', deliverableCheck: { ok: true },
      worker: { usage: { total_tokens: 0 }, text: '需求已覆盖' } })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute: async () => {} } })
    const state = f.store.ensureLoaded()
    node = state.nodes.find(n => n.id === 'draft-requirements')
    assert.equal(node.status, 'succeeded')
    assert.equal(node.ticketId, ticket.id)
    assert.equal(node.lastError, null)
    assert.ok(node.outputs?.artifact?.ref)
    assert.equal(executed.length, 1, 'already-delivered Ticket must not open another attempt')
  } finally { await f.cleanup() }
})

test('预算失败停在 waiting-external 的实施节点，在同一工单恢复跑完后自动推进并保留原候选', async () => {
  const f = await fixture()
  try {
    const candidate = { id: 'cand_recovered', commit: 'd'.repeat(40), tree: 'e'.repeat(40),
      baseSha: 'f'.repeat(40), digest: 'd-recovered' }
    await f.store.atomic(state => {
      state.nodes.find(n => n.id === 'draft-requirements').status = 'succeeded'
      state.nodes.find(n => n.id === 'confirm-contract').status = 'succeeded'
      state.contract = { ...state.contract, confirmedAt: '2026-01-01T00:00:00Z' }
      Object.assign(state.nodes.find(n => n.id === 'implement'), {
        status: 'waiting-external', attempt: 1, iteration: 1, ticketId: 'tkt-impl',
        lastError: { class: 'environment', code: 'budget', reason: '目标预算用尽：tokens 已达到 0，不能再启动 worker' },
      })
      return state
    })
    const seeded = f.store.ensureLoaded()
    const digests = inputDigestsOf({ nodes: seeded.nodes,
      contract: { ...seeded.contract, contractRevision: Number(f.goal.workflowRef?.contractRevision ?? seeded.revision) },
      revision: seeded.revision })
    await f.store.atomic(state => {
      state.nodes.find(n => n.id === 'draft-requirements').inputDigest = digests['draft-requirements']
      state.nodes.find(n => n.id === 'confirm-contract').inputDigest = digests['confirm-contract']
      return state
    })
    f.engine.state.tickets['tkt-impl'] = { id: 'tkt-impl', status: 'workflow-held',
      workflow: { goalId: 'g1', nodeId: 'implement', inputDigest: digests.implement },
      workflowHold: { candidate }, links: {report:{text:'```json\n{"changes":["改动"],"scenarioIds":["AC-1"],"redEvidence":["red.log"],"commands":[{"command":"node --test","result":"pass"}]}\n```'}} }
    f.engine.state.runs.push({ id: 'run-impl', ticketId: 'tkt-impl', status: 'gates-passed',
      stopReason: 'workflow-held', candidate })
    const created = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket, execute: async () => {} } })
    const state = f.store.ensureLoaded()
    const implement = state.nodes.find(n => n.id === 'implement')
    assert.equal(implement.status, 'succeeded')
    assert.equal(implement.ticketId, 'tkt-impl', '同工单恢复不得重开新尝试')
    assert.equal(implement.lastError, null)
    assert.equal(implement.outputs?.candidate?.commit, candidate.commit)
    assert.equal(created.some(ticket => ticket.workflow?.nodeId === 'implement'), false)
  } finally { await f.cleanup() }
})

test('程序节点复核成功后清除旧的等待原因', async () => {
  const f = await fixture()
  try {
    const candidate = { id: 'cand_1', commit: 'a'.repeat(40), tree: 't'.repeat(40), digest: 'd1' }
    await f.store.atomic(state => {
      for (const node of state.nodes) {
        if (node.id === 'validate-acs') continue
        node.status = 'succeeded'
      }
      const implement = state.nodes.find(node => node.id === 'implement')
      implement.ticketId = 'tkt-impl'
      implement.outputs = { candidate }
      implement.outputDigest = candidate.digest
      const gates = state.nodes.find(node => node.id === 'gates')
      gates.outputs = { candidate }
      gates.outputDigest = candidate.digest
      state.nodes.find(node => node.id === 'review').outputs = { candidate }
      state.contract = { ...state.contract, target: candidate.commit, confirmedAt: '2026-01-01T00:00:00Z' }
      const validate = state.nodes.find(node => node.id === 'validate-acs')
      validate.status = 'waiting-human'
      validate.lastError = { class: 'environment', reason: 'AC 验证还没有收口（incomplete）' }
      return state
    })
    await seedSucceededDigests(f)
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      view: { outcome: 'passed', counts: { passed: 1, failed: 0, pending: 0 } },
      deps: { createTicket: async () => { throw new Error('no ticket') }, execute: async () => {} } })
    const node = f.store.ensureLoaded().nodes.find(entry => entry.id === 'validate-acs')
    assert.equal(node.status, 'succeeded')
    assert.equal(node.lastError, null)
  } finally { await f.cleanup() }
})

test('预算用尽时停在工作流等待态，不再建单', async () => {
  const f = await fixture({ budget: { limits: { agentRuns: 0 } } })
  try {
    let created = 0
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { created += 1 }, execute: async () => {} } })
    assert.equal(result.blocked, 'budget')
    assert.equal(created, 0)
    assert.equal(f.store.ensureLoaded().status, 'waiting')
    assert.deepEqual(f.store.ensureLoaded().blockedReasonI18n,
      { code: 'workflow.budget-exhausted', values: { limit: 'agentRuns', allowed: '0' } })
  } finally { await f.cleanup() }
})

test('节点结论只认产物：没有候选的 change 工单不算成功', () => {
  const outcome = nodeOutcomeOf({ node: { deliverable: 'change' }, ticket: { id: 't1', status: 'ready', links: {} }, run: {} })
  assert.equal(outcome.state, 'failed')
  const report = nodeOutcomeOf({ node: { deliverable: 'report' }, ticket: { id: 't2', status: 'closed', links: { report: { text: '' } } }, run: {} })
  assert.equal(report.state, 'failed')
})

test('pr-ready 只认读取器给的确切 head 检查结果，全绿才收口（T05/AC-017/028）', async () => {
  const f = await fixture()
  try {
    await f.store.atomic(state => {
      for (const node of state.nodes) {
        if (['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates', 'review', 'validate-acs', 'deliver'].includes(node.id)) {
          node.status = 'succeeded'
        }
      }
      state.nodes.find(n => n.id === 'implement').ticketId = 'tkt-p'
      state.contract = { ...state.contract, target: 'deadbeef', confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
    await seedSucceededDigests(f)
    f.engine.state.tickets['tkt-p'] = { id: 'tkt-p', status: 'ci-pending', links: { commit: 'a'.repeat(40),
      mergeRequest: { iid: 3, sha: 'a'.repeat(40) } }, workflow: {}, workflowHold: {} }
    const seen = []
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('no ticket') },
        prReady: async ({ sha, requiredChecks }) => { seen.push(sha); return { ready: true, reason: 'ok' } },
        execute: async () => {} } })
    assert.deepEqual(seen, ['a'.repeat(40)], JSON.stringify(result))
    assert.equal(result.program, 'pr-ready')
    const done = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store }) 
    assert.equal(done.completed, true)
    assert.equal(done.endpoint, 'pr-ready')
    assert.equal(f.store.ensureLoaded().endpoint, 'pr-ready')
  } finally { await f.cleanup() }
})

test('必需检查没绿时 pr-ready 停在外部等待，不推进也不伪造完成', async () => {
  const f = await fixture()
  try {
    await f.store.atomic(state => {
      for (const node of state.nodes) {
        if (['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates', 'review', 'validate-acs', 'deliver'].includes(node.id)) {
          node.status = 'succeeded'
        }
      }
      state.nodes.find(n => n.id === 'implement').ticketId = 'tkt-q'
      state.contract = { ...state.contract, target: 'deadbeef', confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
    await seedSucceededDigests(f)
    f.engine.state.tickets['tkt-q'] = { id: 'tkt-q', status: 'ci-pending', links: { commit: 'b'.repeat(40) }, workflow: {} }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('no ticket') },
        prReady: async () => ({ ready: false, reason: '等待 ci / gates' }), execute: async () => {} } })
    const state = f.store.ensureLoaded()
    assert.equal(state.nodes.find(n => n.id === 'pr-ready').status, 'waiting-external')
    assert.ok(!state.endpoint, '未收口的目标不能有终点')
  } finally { await f.cleanup() }
})

/** 把节点表推进到 deliver 前一步：前六个节点成功，实施工单停在冻结候选上。 */
async function readyToDeliver(f) {
  await f.store.atomic(state => {
    for (const node of state.nodes) {
      if (['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates', 'review', 'validate-acs'].includes(node.id)) {
        node.status = 'succeeded'
      }
    }
    state.nodes.find(node => node.id === 'implement').ticketId = 'tkt-held'
    state.contract = { ...state.contract, target: 'deadbeef', confirmedAt: '2026-01-01T00:00:00Z' }
    return state
  })
  await seedSucceededDigests(f)
  f.engine.state.tickets['tkt-held'] = { id: 'tkt-held', status: 'workflow-held', links: {}, workflow: {},
    workflowHold: { candidate: { id: 'cand-1', commit: 'a'.repeat(40), tree: 'b'.repeat(40), digest: 'cand-digest' } } }
}

test('deliver 的 publish 抛错归类为环境等待，异常不冒泡到调用方（T06/AC-T06-01）', async () => {
  const f = await fixture()
  try {
    await readyToDeliver(f)
    const calls = []
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { publish: async ticketId => { calls.push(ticketId); throw new Error('远端拒绝：权限不足') },
        createTicket: async () => { throw new Error('发布失败不应建单') }, execute: async () => {} } })
    assert.deepEqual(calls, ['tkt-held'])
    assert.equal(result.program, 'deliver')
    assert.equal(result.state, 'failed')
    const node = f.store.ensureLoaded().nodes.find(entry => entry.id === 'deliver')
    assert.equal(node.status, 'waiting-external')
    assert.equal(node.lastError.class, 'environment')
    assert.equal(node.lastError.code, 'publish-failed')
    assert.match(node.lastError.reason, /权限不足/)
    assert.deepEqual(node.lastError.reasonI18n, { code: 'workflow.publish-failed', values: { error: '远端拒绝：权限不足' } })
  } finally { await f.cleanup() }
})

test('发布失败时优先保留底层 error.i18n.code，不再包成 workflow.publish-failed', async () => {
  const f = await fixture()
  try {
    await readyToDeliver(f)
    const underlying = { code: 'executor.push-not-allowed', values: { detail: 'refused' } }
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { publish: async () => { throw Object.assign(new Error('推送被拒绝'), { i18n: underlying }) },
        createTicket: async () => { throw new Error('发布失败不应建单') }, execute: async () => {} } })
    assert.equal(result.program, 'deliver')
    assert.equal(result.state, 'failed')
    const node = f.store.ensureLoaded().nodes.find(entry => entry.id === 'deliver')
    assert.equal(node.status, 'waiting-external')
    assert.deepEqual(node.lastError.reasonI18n, underlying)
  } finally { await f.cleanup() }
})

test('发布失败后不自动重试；workflow.retry 放回节点后下一次 tick 才再次发布（T06/AC-T06-02）', async () => {
  const f = await fixture()
  try {
    await readyToDeliver(f)
    let calls = 0
    const run = () => advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { publish: async () => { calls += 1; throw new Error('发布器不可用') },
        createTicket: async () => { throw new Error('发布失败不应建单') }, execute: async () => {} } })
    await run()
    const second = await run()
    assert.equal(calls, 1, '第二次 tick 只等外部结果，不会自动重试发布')
    assert.ok(second.waiting, JSON.stringify(second))
    assert.equal(f.store.ensureLoaded().nodes.find(entry => entry.id === 'deliver').status, 'waiting-external')
    // workflow.retry（goals.workflowNodeAction）写的就是这一笔：放回 pending 并清掉失败，下一次 tick 才重新发布。
    await f.store.patchNode('deliver', { status: 'pending', retry: false, lastError: null })
    await run()
    assert.equal(calls, 2, '人工重试之后的 tick 才再次调用 publish')
    assert.equal(f.store.ensureLoaded().nodes.find(entry => entry.id === 'deliver').status, 'waiting-external')
  } finally { await f.cleanup() }
})

test('P0 并发池满时交付程序节点等待不发布；释放后执行并结算程序槽位', async () => {
  const f = await fixture()
  try {
    await readyToDeliver(f)
    f.engine.readConfig = () => ({ exists: true, config: { executor: { maxConcurrent: 1 } }, tokens: {} })
    await f.store.reserveAttempt({ id: 'active-worker', nodeId: 'implement', kind: 'worker' })
    const published = []
    const deps = {
      publish: async ticketId => {
        published.push(ticketId)
        f.engine.state.tickets[ticketId] = { ...f.engine.state.tickets[ticketId], status: 'pushed', links: { commit: 'c'.repeat(40) } }
        return { ticket: f.engine.state.tickets[ticketId] }
      },
      createTicket: async () => { throw new Error('发布不应建单') }, execute: async () => {},
    }
    const blocked = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    assert.equal(blocked.waiting, 'pool-full')
    assert.deepEqual(published, [])
    const waiting = f.store.ensureLoaded().nodes.find(node => node.id === 'deliver')
    assert.equal(waiting.status, 'pending')
    assert.equal(waiting.lastError.reasonI18n.code, 'workflow.pool-full')
    assert.equal(f.store.ensureLoaded().budget.reservations.some(entry => entry.kind === 'program'), false,
      'a blocked program node reserves no pool slot')
    await f.store.settleAttempt('active-worker', 'released')
    const ran = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    assert.equal(ran.program, 'deliver')
    assert.equal(ran.state, 'succeeded')
    assert.deepEqual(published, ['tkt-held'])
    const done = f.store.ensureLoaded().nodes.find(node => node.id === 'deliver')
    assert.equal(done.status, 'succeeded')
    assert.equal(done.lastError, null)
    const slot = f.store.ensureLoaded().budget.reservations.find(entry => entry.kind === 'program')
    assert.equal(slot.state, 'consumed')
    assert.equal(slot.tokens, 0)
  } finally { await f.cleanup() }
})

test('P0 遗留 unknown 程序槽位阻止程序节点自动重放直到核对', async () => {
  const f = await fixture()
  try {
    await readyToDeliver(f)
    f.engine.readConfig = () => ({ exists: true, config: { executor: { maxConcurrent: 1 } }, tokens: {} })
    await f.store.reserveAttempt({ id: 'active-worker', nodeId: 'implement', kind: 'worker' })
    const deps = {
      publish: async () => { throw new Error('unknown slot must not publish') },
      createTicket: async () => { throw new Error('no ticket') }, execute: async () => {},
    }
    const full = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    assert.equal(full.waiting, 'pool-full')
    const key = f.store.ensureLoaded().intentions.find(entry => entry.actionKind === 'run-program-node')?.key
    assert.ok(key, 'the blocked action planned its stable intention')
    await f.store.reserveProgramSlot({ id: `program:${key}`, nodeId: 'deliver' })
    await f.store.atomic(state => {
      const slot = state.budget.reservations.find(entry => entry.id === `program:${key}`)
      slot.state = 'unknown'
      return state
    })
    await f.store.settleAttempt('active-worker', 'released')
    f.engine.readConfig = () => ({ exists: true, config: { executor: { maxConcurrent: 3 } }, tokens: {} })
    const blocked = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    const deliver = f.store.ensureLoaded().nodes.find(node => node.id === 'deliver')
    assert.equal(blocked.waiting, 'program-reconcile')
    assert.equal(deliver.status, 'waiting-external')
    assert.equal(deliver.lastError.reasonI18n.code, 'workflow.program-reconcile')
    // The operator reconciles the unknown slot as released: the node returns to pending and the next tick re-arms the
    // slot, runs the program action and settles it as consumed.
    const reconciled = await f.store.reconcileProgramSlot({ id: `program:${key}`, outcome: 'released',
      decisionRef: 'dec-program', actor: { kind: 'local-operator', id: 'local-operator' }, reason: '确认未执行' })
    assert.equal(reconciled.ok, true)
    assert.equal(reconciled.reservation.state, 'released')
    const reopened = f.store.ensureLoaded().nodes.find(node => node.id === 'deliver')
    assert.equal(reopened.status, 'pending')
    assert.equal(reopened.lastError, null)
    const published = []
    const ran = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: {
      ...deps,
      publish: async ticketId => {
        published.push(ticketId)
        f.engine.state.tickets[ticketId] = { ...f.engine.state.tickets[ticketId], status: 'pushed',
          links: { commit: 'c'.repeat(40) } }
        return { ticket: f.engine.state.tickets[ticketId] }
      } } })
    assert.equal(ran.program, 'deliver')
    assert.equal(ran.state, 'succeeded')
    assert.deepEqual(published, ['tkt-held'])
    const settled = f.store.ensureLoaded().budget.reservations.find(entry => entry.id === `program:${key}`)
    assert.equal(settled.state, 'consumed')
    assert.equal(settled.programReconciliation, undefined, 're-arming starts a new attempt without the old reconciliation')
  } finally { await f.cleanup() }
})

test('发布成功仍按发布后的工单状态收口，try/catch 不改变成功路径（T06 回归）', async () => {
  const f = await fixture()
  try {
    await readyToDeliver(f)
    let calls = 0
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { publish: async ticketId => { calls += 1
        f.engine.state.tickets[ticketId] = { ...f.engine.state.tickets[ticketId], status: 'pushed',
          links: { commit: 'c'.repeat(40) } }
        return { ticket: f.engine.state.tickets[ticketId] } },
      createTicket: async () => { throw new Error('发布成功不应建单') }, execute: async () => {} } })
    assert.equal(calls, 1)
    assert.equal(result.program, 'deliver')
    assert.equal(result.state, 'succeeded')
    const node = f.store.ensureLoaded().nodes.find(entry => entry.id === 'deliver')
    assert.equal(node.status, 'succeeded')
    assert.match(String(node.outputDigest), /^[0-9a-f]{64}$/)
    assert.match(String(node.summary), /已交付/)
  } finally { await f.cleanup() }
})

test('确认候选后只重开绑定候选的节点：implement 的输入摘要不受 target 变化影响（T06）', async () => {
  const template = templateOf('change')
  const nodes = instantiateNodes(template)
  const base = inputDigestsOf({ nodes, contract: { contractRevision: 1, specDigest: 'spec', target: 'base-sha' }, revision: 1 })
  const rebound = inputDigestsOf({ nodes, contract: { contractRevision: 1, specDigest: 'spec', target: 'candidate-sha' },
    revision: 1 })
  for (const id of ['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates']) {
    assert.equal(base[id], rebound[id], `${id} 不应因 target 变化而重开`)
  }
  for (const id of ['review', 'validate-acs', 'deliver', 'pr-ready']) {
    assert.notEqual(base[id], rebound[id], `${id} 必须绑定被测候选`)
  }
})

test('evidence requests enter the next brief only for the same AC, revision and target', () => {
  const request = { target: 'abc', contractRevision: 1, acId: 'AC-1', note: 'current-proof' }
  const brief = workflowBrief({ goal: { id: 'G' }, node: { id: 'review', taskRole: 'review-evidence' },
    contract: { target: 'abc', contractRevision: 1, acIds: ['AC-1'], evidenceRequests: [request,
      { ...request, target: 'old', note: 'wrong-target' }, { ...request, contractRevision: 2, note: 'wrong-revision' },
      { ...request, acId: 'AC-2', note: 'wrong-scope' }] } })
  assert.match(brief, /current-proof/)
  assert.doesNotMatch(brief, /wrong-/)
})

test('节点任务包带上游结论正文，实施节点不必自己再找（T06）', () => {
  const brief = workflowBrief({
    goal: { id: 'g1', title: '目标' },
    node: { id: 'implement', lifecycleStage: 'development', taskRole: 'implement', deliverable: 'change' },
    contract: { contractRevision: 1, target: '', acIds: ['AC-1'] },
    upstream: [{ id: 'draft-requirements', summary: '已复现', digest: 'd1', report: '缺陷在 workflow-run.js:175' }],
  })
  assert.match(brief, /缺陷在 workflow-run\.js:175/)
  assert.match(brief, /交付：直接修改工作树/)
})

test('M05：任务包给出上游权威产物路径与摘要身份，而不只是截断文本', () => {
  const brief = workflowBrief({
    goal: { id: 'g1', title: '目标' },
    node: { id: 'implement', lifecycleStage: 'development', taskRole: 'implement', deliverable: 'change' },
    contract: { contractRevision: 1, target: 'abc', acIds: ['AC-1'] },
    upstream: [{ id: 'draft-requirements', summary: '已复现', digest: 'd1', report: '短摘要',
      ref: 'node-draft-requirements-1-abc123.md', refDigest: 'f'.repeat(64), refBytes: 1234 }],
    artifactDir: '/state/workflow/g1/artifacts',
  })
  assert.match(brief, /上游权威产物/)
  assert.match(brief, /\/state\/workflow\/g1\/artifacts\/node-draft-requirements-1-abc123\.md/)
  assert.match(brief, /sha256 f{64}，1234 bytes/)
  assert.match(brief, /摘要：/)
})

test('任务包的上游是整条依赖链，不是直接父节点（T06）', () => {
  const nodes = [
    { id: 'draft', dependsOn: [] },
    { id: 'confirm', dependsOn: ['draft'] },
    { id: 'implement', dependsOn: ['confirm'] },
    { id: 'gates', dependsOn: ['implement'] },
  ]
  assert.deepEqual(upstreamOf(nodes, nodes[2]).map(n => n.id), ['draft', 'confirm'])
  assert.deepEqual(upstreamOf(nodes, nodes[3]).map(n => n.id), ['draft', 'confirm', 'implement'])
  assert.deepEqual(upstreamOf(nodes, nodes[0]).map(n => n.id), [])
})

test('停在外部等待的程序节点每轮重读：CI 变绿后自动收口，不用人工重试（T06）', async () => {
  const f = await fixture()
  try {
    const sha = 'a'.repeat(40)
    f.engine.state.tickets['tkt-impl'] = { id: 'tkt-impl', status: 'ci-pending', links: { commit: sha } }
    await f.store.atomic(state => {
      state.contract = { ...state.contract, target: sha, confirmedAt: '2026-01-01T00:00:00Z' }
      for (const node of state.nodes) {
        if (node.id === 'confirm-contract') { node.status = 'succeeded'; node.outputDigest = sha; continue }
        if (node.id === 'implement') { node.status = 'succeeded'; node.outputDigest = sha; node.ticketId = 'tkt-impl'; continue }
        if (node.id === 'pr-ready') { node.status = 'waiting-external'; continue }
        node.status = 'succeeded'
        node.outputDigest = sha
      }
      return state
    })
    await seedSucceededDigests(f)
    const calls = []
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { prReady: async ({ sha: head }) => { calls.push(head); return { ready: true, reason: '必需检查全部通过' } } } })
    assert.equal(result.endpoint, 'pr-ready')
    assert.deepEqual(calls, [sha])
    const state = f.store.ensureLoaded()
    assert.equal(state.nodes.find(n => n.id === 'pr-ready').status, 'succeeded')
    assert.deepEqual(state.nodes.find(n => n.id === 'pr-ready').summaryI18n,
      { code: 'workflow.checks-passed', values: { sha: sha.slice(0, 12) } })
    assert.equal(state.status, 'completed')
    assert.equal(state.endpoint, 'pr-ready')
    // a second tick does not call GitHub again
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { prReady: async ({ sha: head }) => { calls.push(head); return { ready: true } } } })
    assert.deepEqual(calls, [sha])
  } finally { await f.cleanup() }
})

test('停在外部等待的程序节点每轮重写 lastError 时保留 reasonI18n（3.5 twin）', async () => {
  const f = await fixture()
  try {
    const sha = 'c'.repeat(40)
    f.engine.state.tickets['tkt-impl'] = { id: 'tkt-impl', status: 'ci-pending', links: { commit: sha } }
    await f.store.atomic(state => {
      state.contract = { ...state.contract, target: sha, confirmedAt: '2026-01-01T00:00:00Z' }
      for (const node of state.nodes) {
        if (node.id === 'confirm-contract') { node.status = 'succeeded'; node.outputDigest = sha; continue }
        if (node.id === 'implement') { node.status = 'succeeded'; node.outputDigest = sha; node.ticketId = 'tkt-impl'; continue }
        if (node.id === 'pr-ready') { node.status = 'waiting-external'; continue }
        node.status = 'succeeded'
        node.outputDigest = sha
      }
      return state
    })
    await seedSucceededDigests(f)
    const waitTwin = { code: 'workflow.pr-ci-failed',
      values: { failed: 'test (22)', pending: '—', missing: '—' } }
    const waiting = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { prReady: async () => ({ ready: false, reason: '必需检查未通过：test (22)',
        failed: [], reasonI18n: waitTwin }) } })
    assert.ok(waiting.waiting !== undefined, JSON.stringify(waiting))
    const parked = f.store.ensureLoaded().nodes.find(n => n.id === 'pr-ready')
    assert.equal(parked.status, 'waiting-external')
    assert.equal(parked.lastError.reason, '必需检查未通过：test (22)')
    assert.deepEqual(parked.lastError.reasonI18n, waitTwin)
    const done = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { prReady: async () => ({ ready: true }) } })
    assert.equal(done.completed, true)
    const node = f.store.ensureLoaded().nodes.find(n => n.id === 'pr-ready')
    assert.equal(node.status, 'succeeded')
    assert.deepEqual(node.summaryI18n, { code: 'workflow.checks-passed', values: { sha: sha.slice(0, 12) } })
  } finally { await f.cleanup() }
})

test('CI 红检查回到实施节点重新开工，而不是永远停在外部等待（T06 / AC-043）', async () => {
  const f = await fixture()
  try {
    const sha = 'b'.repeat(40)
    f.engine.state.tickets['tkt-impl'] = { id: 'tkt-impl', status: 'ci-pending', updatedAt: '2026-01-02T00:00:00Z',
      goalId: f.goal.id, workflow: { nodeId: 'implement' },
      workflowHold: { candidate: { commit: 'd'.repeat(40) } },
      links: { commit: sha, mergeRequest: { number: 163 } } }
    await f.store.atomic(state => {
      state.contract = { ...state.contract, target: sha, confirmedAt: '2026-01-01T00:00:00Z' }
      for (const node of state.nodes) {
        if (node.id === 'confirm-contract') { node.status = 'succeeded'; node.outputDigest = sha; continue }
        if (node.id === 'implement') { node.status = 'succeeded'; node.outputDigest = sha; node.ticketId = 'tkt-impl'; continue }
        if (node.id === 'pr-ready') { node.status = 'waiting-external'; continue }
        node.status = 'succeeded'
        node.outputDigest = sha
      }
      return state
    })
    await seedSucceededDigests(f)
    const created = []
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: {
        prReady: async () => ({ ready: false, reason: '必需检查未通过', failed: ['test (22)', 'test (24)'] }),
        createTicket: async ticket => { created.push(ticket); return ticket },
        execute: async () => {},
      } })
    const state = f.store.ensureLoaded()
    const implement = state.nodes.find(n => n.id === 'implement')
    assert.equal(implement.iteration, 2, 'failed CI opens a new implement attempt')
    assert.equal(implement.status, 'dispatching', 'the next tick dispatches the repair')
    assert.match(implement.lastError.reason, /test \(22\)/)
    assert.equal(state.nodes.find(n => n.id === 'gates').status, 'pending', 'downstream verdicts are stale again')
    assert.equal(state.nodes.find(n => n.id === 'pr-ready').status, 'pending')
    assert.match(created[0].workflow.brief, /上次失败.*test \(22\)/)
    assert.equal(created[0].workflow.baseCandidate, 'd'.repeat(40), '返工从上一轮候选继续')
    assert.equal(implement.ticketId, created[0].id ?? implement.ticketId)
  } finally { await f.cleanup() }
})

test('把 target 绑定到复核过的同一候选不算变化：复核不重跑（T06）', async () => {
  const f = await fixture()
  try {
    const sha = 'c'.repeat(40)
    await f.store.atomic(state => {
      for (const node of state.nodes) {
        if (node.id === 'review') { node.status = 'succeeded'; node.inputDigest = 'stale'; node.outputDigest = 'r1'; continue }
        if (['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates'].includes(node.id)) node.status = 'succeeded'
      }
      state.nodes.find(n => n.id === 'gates').outputs = { candidate: { commit: sha } }
      state.nodes.find(n => n.id === 'review').outputs = { candidate: { commit: sha } }
      state.contract = { ...state.contract, target: sha, confirmedAt: 'x' }
      return state
    })
    await seedSucceededDigests(f, { keep: ['review'] })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('no dispatch') }, execute: async () => {} } })
    const review = f.store.ensureLoaded().nodes.find(n => n.id === 'review')
    assert.equal(review.status, 'succeeded', 'review of the bound commit stays succeeded')
    assert.notEqual(review.inputDigest, 'stale', 'the digest was absorbed, not left to reopen')
  } finally { await f.cleanup() }
})

const digestOf = text => createHash('sha256').update(String(text ?? '')).digest('hex')

test('P1-1：闸门冻结的候选写入节点 outputs，复核工单带着同一候选派出去', async () => {
  const f = await fixture()
  try {
    const commit = 'c'.repeat(40)
    const candidate = { id: 'cand_c1', commit, tree: 't'.repeat(40), digest: 'cand-digest', baseSha: 'b'.repeat(40) }
    await f.store.atomic(state => {
      for (const id of ['draft-requirements', 'confirm-contract', 'design-solution', 'implement']) {
        state.nodes.find(node => node.id === id).status = 'succeeded'
      }
      state.nodes.find(node => node.id === 'implement').outputDigest = 'implement-out'
      state.nodes.find(node => node.id === 'implement').ticketId = 'tkt-impl'
      state.contract = { ...state.contract, target: commit, confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
    await seedSucceededDigests(f)
    f.engine.state.tickets['tkt-impl'] = { id: 'tkt-impl', status: 'workflow-held', links: {},
      workflow: { goalId: 'g1', nodeId: 'implement' }, workflowHold: { candidate } }
    const created = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-new-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    const execute = async () => {}
    // gates 是程序节点：本轮直接读取实施工单上的冻结候选并落账。
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    const gates = f.store.ensureLoaded().nodes.find(node => node.id === 'gates')
    assert.equal(gates.status, 'succeeded')
    assert.deepEqual(gates.outputs?.candidate, candidate, '候选必须作为结构化 outputs 留在节点上')
    assert.equal(gates.outputDigest, candidate.digest)
    // 复核必须从这个候选构建任务包，而不是拿空候选退回普通工作树。
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    assert.equal(result.nodeId, 'review', JSON.stringify(result))
    assert.equal(created.length, 1)
    assert.equal(created[0].workflow.candidate.commit, commit)
    assert.match(String(created[0].workflow.brief), /复核对象：候选 cand_c1/)
    assert.equal(created[0].workflow.node.independent, true)
  } finally { await f.cleanup() }
})

test('P1-1 反例：独立复核找不到冻结候选时拒绝派单，停在等人而不是退回普通工作树', async () => {
  const f = await fixture()
  try {
    await f.store.atomic(state => {
      for (const id of ['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates']) {
        state.nodes.find(node => node.id === id).status = 'succeeded'
      }
      for (const node of state.nodes) if (node.status === 'succeeded') node.outputDigest = `${node.id}-out`
      state.contract = { ...state.contract, target: 'abc', confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
    await seedSucceededDigests(f)
    let created = 0
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { created += 1; throw new Error('缺少候选时不能建单') }, execute: async () => {} } })
    assert.equal(created, 0, '没有候选就不派复核工单')
    assert.equal(result.waiting, 'no-candidate')
    const review = f.store.ensureLoaded().nodes.find(node => node.id === 'review')
    assert.equal(review.status, 'waiting-human')
    assert.match(String(review.lastError?.reason), /候选/)
    assert.deepEqual(review.lastError?.reasonI18n, { code: 'workflow.independent-review-no-candidate' })
  } finally { await f.cleanup() }
})

test('P1-2：换 target 后旧复核不再算数，复核按新输入重开而不是重标成功节点', async () => {
  const f = await fixture()
  try {
    const c1 = '1'.repeat(40)
    const c2 = '2'.repeat(40)
    const candidate = { id: 'cand_c1', commit: c1, tree: 't'.repeat(40), digest: 'd1', baseSha: 'b'.repeat(40) }
    await f.store.atomic(state => {
      for (const node of state.nodes) {
        if (node.id === 'pr-ready') continue
        node.status = 'succeeded'
        if (node.id === 'gates') node.outputDigest = 'gates-out'
      }
      const gates = state.nodes.find(node => node.id === 'gates')
      const review = state.nodes.find(node => node.id === 'review')
      gates.outputs = { candidate }
      review.outputs = { report: '复核 C1 通过', candidate }
      review.outputDigest = digestOf('复核 C1 通过')
      state.contract = { ...state.contract, target: c1, confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
    await seedSucceededDigests(f)
    const reviewBefore = f.store.ensureLoaded().nodes.find(node => node.id === 'review')
    assert.equal(reviewBefore.status, 'succeeded')
    const reviewDigestBefore = String(reviewBefore.inputDigest)
    // 换到 C2：同一个旧复核不能继续支撑新 target。
    await f.store.atomic(state => { state.contract = { ...state.contract, target: c2 }; return state })
    const created = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-re-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    const execute = async () => {}
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    const state = f.store.ensureLoaded()
    const review = state.nodes.find(node => node.id === 'review')
    assert.equal(created.length, 1, '旧复核必须重开一次，而不是把成功结论重标成新输入')
    assert.equal(review.status, 'dispatching')
    assert.equal(review.attempt, 1, '重开是一次新尝试（伪造的旧成功没有记录 attempt）')
    assert.notEqual(review.inputDigest, reviewDigestBefore, '新尝试使用新输入的身份')
    assert.equal(created[0].workflow.candidate.commit, c1, '复核对象仍是上游冻结的候选')
    assert.equal(state.nodes.find(node => node.id === 'implement').status, 'succeeded', '实施本身没有被重做')
    assert.equal(state.nodes.find(node => node.id === 'gates').status, 'succeeded')
    assert.equal(state.budget.agentRuns, 1, '重开复核占用同一份预算')
    // 新复核完成后，依赖它的验证节点同样按新输入求值，而不是沿用旧通过。
    const ticket = f.engine.state.tickets[created[0].id]
    ticket.status = 'closed'
    const reviewReport = '复核 C2 通过\n```json\n{"verdict":"pass","dimensions":{"architecture":{"verdict":"pass","findings":[]},"contract":{"verdict":"pass","findings":[]},"ux":{"verdict":"pass","findings":[]},"dataEffects":{"verdict":"pass","findings":[]}},"scenarios":["AC-1"],"blocking":[],"evidenceRefs":["review.log"]}\n```'
    ticket.links.report = { text: reviewReport }
    f.engine.state.runs.push({ id: 'run-review-2', ticketId: ticket.id, startedAt: '2026-01-02T00:00:00Z',
      worker: { usage: { total_tokens: 0 }, text: reviewReport } })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    const after = f.store.ensureLoaded()
    assert.equal(after.nodes.find(node => node.id === 'review').status, 'succeeded')
    assert.equal(after.nodes.find(node => node.id === 'review').outputDigest, digestOf(reviewReport))
    assert.equal(after.nodes.find(node => node.id === 'validate-acs').status, 'waiting-human',
      '旧验证结论不能在新复核之后继续算数')
  } finally { await f.cleanup() }
})

test('P1-2：上游候选换了、target 没换，旧复核同样失效（不能只按 target 吸收）', async () => {
  const f = await fixture()
  try {
    const c1 = '1'.repeat(40)
    const c2 = '2'.repeat(40)
    const oldCandidate = { id: 'cand_c1', commit: c1, tree: 't'.repeat(40), digest: 'd1' }
    const newCandidate = { id: 'cand_c2', commit: c2, tree: 'u'.repeat(40), digest: 'd2' }
    await f.store.atomic(state => {
      for (const node of state.nodes) {
        if (node.id === 'pr-ready') continue
        node.status = 'succeeded'
      }
      state.nodes.find(node => node.id === 'gates').outputs = { candidate: oldCandidate }
      state.nodes.find(node => node.id === 'gates').outputDigest = 'gates-c1'
      state.nodes.find(node => node.id === 'review').outputs = { report: '复核 C1 通过', candidate: oldCandidate }
      state.nodes.find(node => node.id === 'review').outputDigest = digestOf('复核 C1 通过')
      state.contract = { ...state.contract, target: c1, confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
    await seedSucceededDigests(f)
    // 实施返工后闸门冻出了新候选；target 还没改。旧复核只绑定 C1，不能继续算数。
    await f.store.atomic(state => {
      state.nodes.find(node => node.id === 'gates').outputs = { candidate: newCandidate }
      state.nodes.find(node => node.id === 'gates').outputDigest = 'gates-c2'
      return state
    })
    const created = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-up-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket, execute: async () => {} } })
    const review = f.store.ensureLoaded().nodes.find(node => node.id === 'review')
    assert.equal(created.length, 1, '闸门换了候选，旧复核必须重开而不是被 target 吸收')
    assert.equal(review.status, 'dispatching')
    assert.equal(created[0].workflow.candidate.commit, c2)
  } finally { await f.cleanup() }
})

test('AC-018：建单后节点回写前中断，重启按动作键找回同一工单与预算预留', async () => {
  const f = await fixture()
  try {
    const created = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    const execute = async () => {}
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    assert.equal(created.length, 1)
    // 模拟崩溃：工单、意图与预算预留已落盘，节点的 dispatching 回写丢失。
    await f.store.atomic(state => {
      const node = state.nodes.find(entry => entry.id === 'draft-requirements')
      node.status = 'pending'; node.ticketId = null; node.attempt = 0
      return state
    })
    const restarted = new WorkflowStore({ stateDir: f.dir, goalId: 'g1' })
    await restarted.load()
    await restarted.claim('restarted-instance')
    const again = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: restarted,
      deps: { createTicket: async () => { throw new Error('必须复用原工单') }, execute } })
    assert.equal(again.reused, true, JSON.stringify(again))
    assert.equal(created.length, 1, '不允许创建第二张工单')
    const state = restarted.ensureLoaded()
    assert.equal(state.nodes.find(entry => entry.id === 'draft-requirements').ticketId, created[0].id)
    assert.equal(state.budget.agentRuns, 1, '同一动作的预算预留没有重复计数')
  } finally { await f.cleanup() }
})

test('AC-020：目标停止后不再派单，台账记录 stopped', async () => {
  const f = await fixture()
  try {
    f.goal.stopped = true
    let created = 0
    const deps = { createTicket: async () => { created += 1; throw new Error('停止后不能建单') }, execute: async () => {} }
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    assert.equal(result.skipped, 'goal-stopped')
    assert.equal(created, 0)
    assert.equal(f.store.ensureLoaded().status, 'stopped')
    const again = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    assert.equal(again.skipped, 'inactive')
    assert.equal(created, 0)
  } finally { await f.cleanup() }
})

test('stopping waits for change recovery and retries after the ledger is settled', async () => {
  const f = await fixture()
  try {
    const book = { goal: f.goal.id, rows: [{ path: '/shared', phase: 'prepare', value: 'on',
      state: 'intent', key: 'write-1' }] }
    await saveLedger(f.dir, book)
    f.goal.stopped = true
    const blocked = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store })
    assert.equal(blocked.blocked, 'recovery-pending')
    assert.match(blocked.reason, /待恢复或待核实/)
    assert.equal(f.store.ensureLoaded().status, 'active')
    book.rows[0].state = 'restored'
    await saveLedger(f.dir, book)
    const resumed = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store })
    assert.equal(resumed.skipped, 'goal-stopped')
    assert.equal(f.store.ensureLoaded().status, 'stopped')
  } finally { await f.cleanup() }
})

test('stopping a workflow releases the service lease before writing a terminal status', async () => {
  const f = await fixture({ template: 'acceptance-only', localUat: true })
  try {
    const keys = ['environment:local:test', 'port:3301']
    const nonce = 'stop-test'
    const release = await acquireResources(f.dir, keys, f.goal.id, nonce)
    await f.store.patchNode('start-local-uat', { status: 'succeeded', outputs: { external: true, leaseKeys: keys, leaseNonce: nonce } })
    f.goal.stopped = true
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store })
    assert.equal(result.skipped, 'goal-stopped')
    assert.equal(f.store.ensureLoaded().status, 'stopped')
    await assert.rejects(release(), { code: 'ENOENT' })
    const again = await acquireResources(f.dir, keys, 'other', 'other-nonce')
    await again()
  } finally { await f.cleanup() }
})

test('AC-021：节点切换与返工共用同一份执行预算，额度用尽就停', async () => {
  const f = await fixture({ budget: { limits: { agentRuns: 1 } } })
  try {
    const candidate = { id: 'cand_c1', commit: 'c'.repeat(40), tree: 't'.repeat(40), digest: 'd1', baseSha: 'b'.repeat(40) }
    await f.store.atomic(state => {
      for (const node of state.nodes) {
        if (['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates'].includes(node.id)) node.status = 'succeeded'
      }
      state.nodes.find(entry => entry.id === 'implement').ticketId = 'tkt-impl'
      state.nodes.find(entry => entry.id === 'implement').outputDigest = 'impl-out'
      state.nodes.find(entry => entry.id === 'gates').outputDigest = 'gates-out'
      state.nodes.find(entry => entry.id === 'gates').outputs = { candidate }
      state.contract = { ...state.contract, target: candidate.commit, confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
    await seedSucceededDigests(f)
    f.engine.state.tickets['tkt-impl'] = { id: 'tkt-impl', status: 'workflow-held', links: {},
      workflow: { goalId: 'g1', nodeId: 'implement' }, workflowHold: { candidate } }
    const created = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-b-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    const execute = async () => {}
    // 第一次派复核用掉唯一的执行额度。
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    assert.equal(created.length, 1)
    assert.equal(f.store.ensureLoaded().budget.agentRuns, 1)
    // 复核失败按代码缺陷回到实施；下一次派实施必须被同一预算挡住。
    const reviewTicket = f.engine.state.tickets[created[0].id]
    reviewTicket.status = 'failed'
    reviewTicket.error = '复核失败'
    f.engine.state.runs.push({ id: 'run-fail', ticketId: reviewTicket.id, status: 'failed',
      errorCode: 'gate_failed', error: '复核失败', startedAt: '2026-01-02T00:00:00Z' })
    const second = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    assert.equal(second.blocked, 'budget', JSON.stringify(second))
    assert.equal(created.length, 1, '预算用尽后不再建新单')
    assert.equal(f.store.ensureLoaded().nodes.find(entry => entry.id === 'implement').iteration, 2)
  } finally { await f.cleanup() }
})

test('AC-043：三类失败分别回到需求、实施与环境等待，并携带失败原因', () => {
  const nodes = [
    { id: 'draft-requirements', taskRole: 'draft-requirements', status: 'succeeded' },
    { id: 'confirm-contract', taskRole: 'confirm-contract', status: 'succeeded' },
    { id: 'implement', taskRole: 'implement', status: 'succeeded' },
    { id: 'gates', taskRole: 'gates', status: 'succeeded' },
    { id: 'review', taskRole: 'review-code', status: 'succeeded' },
  ]
  const business = reworkPatch(nodes, nodes[0], 'business-ambiguity', '两个业务选择互斥')
  assert.deepEqual(business, [{ id: 'draft-requirements', patch: { status: 'waiting-human',
    lastError: { class: 'business-ambiguity', reason: '两个业务选择互斥' } } }])
  const environment = reworkPatch(nodes, nodes[3], 'environment', 'CI 不可达', 'dispatch_blocked')
  assert.equal(environment[0].id, 'gates')
  assert.equal(environment[0].patch.status, 'waiting-external')
  assert.deepEqual(environment[0].patch.lastError, { class: 'environment', reason: 'CI 不可达', code: 'dispatch_blocked' })
  const defect = reworkPatch(nodes, nodes[3], 'code-defect', 'gates 红')
  assert.equal(defect[0].id, 'implement')
  assert.equal(defect[0].patch.status, 'pending')
  assert.deepEqual(defect[0].patch.lastError, { class: 'code-defect', reason: 'gates 红', from: 'gates' })
  assert.equal(defect.some(entry => entry.id === 'gates'), true, '失败节点本身也要重开，不能留在 dispatching')
})

test('AC-023：调查型路径先出调查结论，人工确认前不进入实施', async () => {
  const f = await fixture({ template: 'investigate-change' })
  try {
    const created = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-i-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    const execute = async () => {}
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    assert.equal(created[0].workflow.nodeId, 'draft-requirements')
    const draft = f.engine.state.tickets[created[0].id]
    draft.status = 'closed'
    draft.links.report = { text: '需求草案：需要先查清现有实现与两种业务口径的差异。\n'
      + '```json\n{"scope":"现有实现与两种业务口径","acIds":["AC-1"],"uxd":{"flows":["x"],"states":["x"],"copy":["x"],"accessibility":["x"]},'
      + '"ddd":{"contexts":["x"],"invariants":["x"],"transactions":["x"],"crossDomain":["x"]},"layers":{"host":["x"],"client":[]},'
      + '"riskLevel":"L","risks":[],"steps":["x"],"verification":["AC-1"],"openQuestions":[]}\n```' }
    f.engine.state.runs.push({ id: 'run-draft', ticketId: draft.id, startedAt: '2026-01-01T00:00:00Z',
      worker: { usage: { total_tokens: 0 }, text: draft.links.report.text } })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    assert.equal(created[1].workflow.nodeId, 'investigate')
    assert.match(String(created[1].workflow.brief), /需求草案/)
    const investigate = f.engine.state.tickets[created[1].id]
    investigate.status = 'closed'
    investigate.links.report = { text: '调查结论：口径 A 与口径 B 互斥，需要人决定；依据见代码与用例。\n'
      + '```json\n{"problems":["两种业务口径互斥"],"options":["口径 A","口径 B"],'
      + '"scenarioIds":["AC-1"],"evidenceRefs":["docs/specs/use-cases/orders.md"]}\n```' }
    f.engine.state.runs.push({ id: 'run-investigate', ticketId: investigate.id, startedAt: '2026-01-02T00:00:00Z',
      worker: { usage: { total_tokens: 0 }, text: investigate.links.report.text } })
    const confirmed = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('确认前不能派实施') }, execute } })
    const state = f.store.ensureLoaded()
    assert.equal(state.nodes.find(entry => entry.id === 'investigate').status, 'succeeded')
    assert.equal(state.nodes.find(entry => entry.id === 'confirm-contract').status, 'waiting-human')
    assert.equal(state.nodes.find(entry => entry.id === 'implement').status, 'pending')
    assert.equal(confirmed.nodeId, 'confirm-contract', JSON.stringify(confirmed))
    assert.match(String(confirmed.waiting), /需要人处理/)
    assert.equal(created.length, 2, '人工确认前只建了草案和调查两张工单')
  } finally { await f.cleanup() }
})

test('AC-025：converge 归并代码缺陷后才派实施；环境故障停在外部等待', async () => {
  const runCase = async (category) => {
    const f = await fixture({ template: 'converge' })
    try {
      await f.store.atomic(state => {
        state.contract = { ...state.contract, target: 'base123', confirmedAt: '2026-01-01T00:00:00Z' }
        return state
      })
      const created = []
      const createTicket = async ({ engine, workflow }) => {
        const ticket = { id: `tkt-c-${created.length + 1}`, status: 'queued', workflow, links: {} }
        engine.state.tickets[ticket.id] = ticket
        created.push(ticket)
        return ticket
      }
      const execute = async () => {}
      await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
      assert.equal(created[0].workflow.nodeId, 'test')
      const testTicket = f.engine.state.tickets[created[0].id]
      testTicket.status = 'closed'
      testTicket.links.report = { text: `测试结论\n\`\`\`json\n{"findings":[{"phenomenon":"login-500","category":"${category}","acIds":["AC-1"],"summary":"登录 500"}]}\n\`\`\`` }
      f.engine.state.runs.push({ id: 'run-test', ticketId: testTicket.id, startedAt: '2026-01-01T00:00:00Z',
        worker: { usage: { total_tokens: 0 }, text: testTicket.links.report.text } })
      await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
      const state = f.store.ensureLoaded()
      assert.equal(state.findings.length, 1)
      assert.equal(state.findings[0].category, category)
      if (category === 'environment') {
        assert.equal(state.nodes.find(entry => entry.id === 'merge-findings').status, 'waiting-external')
        assert.match(String(state.nodes.find(entry => entry.id === 'merge-findings').lastError?.reason), /环境故障/)
        await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
        assert.equal(created.length, 1, '环境故障不派代码修复')
        return f.store.ensureLoaded()
      }
      assert.equal(state.nodes.find(entry => entry.id === 'merge-findings').status, 'succeeded')
      await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
      const after = f.store.ensureLoaded()
      assert.equal(created[1].workflow.nodeId, 'implement', '有代码缺陷才派实施')
      return after
    } finally { await f.cleanup() }
  }
  await runCase('code-defect')
  await runCase('environment')
})

test('AC-024：等准确部署、定向复验后在同一个 target 上完成终检', async () => {
  // final-check 的版本证据规则用 converge@1 验证；converge@2 的 full-verify 链路由后续专门用例覆盖。
  const f = await fixture({ template: 'converge', templateVersion: 1 })
  try {
    const candidate = { id: 'cand_c1', commit: 'c'.repeat(40), tree: 't'.repeat(40), digest: 'd1', baseSha: 'b'.repeat(40) }
    await f.store.atomic(state => {
      const ids = ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs', 'deliver']
      for (const node of state.nodes) if (ids.includes(node.id)) node.status = 'succeeded'
      state.nodes.find(entry => entry.id === 'implement').ticketId = 'tkt-impl'
      state.nodes.find(entry => entry.id === 'implement').outputs = { candidate }
      state.contract = { ...state.contract, target: candidate.commit, confirmedAt: '2026-01-01T00:00:00Z' }
      state.findings = [{ id: 'fnd_1', fingerprint: 'fp', category: 'code-defect', acIds: ['AC-1'], phenomenon: 'login-500',
        summary: '登录 500', state: 'open', occurrences: 1, target: candidate.commit }]
      return state
    })
    await seedSucceededDigests(f)
    f.engine.state.tickets['tkt-impl'] = { id: 'tkt-impl', status: 'deployed', links: { commit: candidate.commit,
      deployment: { commit: candidate.commit, sha: candidate.commit, environment: 'test', matchesHead: true,
        completedAt: '2026-01-01T00:00:00Z' } } }
    const created = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-cv-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute: async () => {} } })
    const deployed = f.store.ensureLoaded().nodes.find(entry => entry.id === 'await-deploy')
    assert.equal(deployed.status, 'succeeded', JSON.stringify(deployed))
    assert.equal(deployed.outputs?.endpoint, 'deployed')
    // 交付落地后代码缺陷记为已修复；复验报告（无复现）是终检收成 verified 的证据。
    assert.equal(f.store.ensureLoaded().findings[0].state, 'fixed')
    f.engine.state.tickets['tkt-rev'] = { id: 'tkt-rev', status: 'closed', completedAt: '2026-01-02T00:00:00Z',
      links: { report: { text: '定向复验：登录正常。\n```json\n{"target":"' + candidate.commit
        + '","environment":"test","checked":["fnd_1"],"findings":[]}\n```' } } }
    // R05：全范围终检要求部署/定向复验之后的新逐 AC 证据，而不是部署前的旧汇总。
    await f.store.appendRecord({ id: 'ver_fresh_after_deploy', kind: 'verification', acId: 'AC-1',
      target: candidate.commit, environment: 'test', result: 'passed', at: '2026-01-03T00:00:00Z' })
    await f.store.atomic(state => {
      const node = state.nodes.find(entry => entry.id === 're-verify')
      node.status = 'succeeded'; node.outputDigest = 'reverify'; node.ticketId = 'tkt-rev'
      return state
    })
    await f.store.patchNode('full-verify',{status:'succeeded',outputDigest:'full',outputs:{deploymentKey:deploymentBindingOf(f.engine.state.tickets['tkt-impl'].links.deployment).key}})
    await seedSucceededDigests(f)
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      view: { outcome: 'passed', counts: { passed: 1, failed: 0, pending: 0 } },
      deps: { createTicket, execute: async () => {} } })
    const final = f.store.ensureLoaded().nodes.find(entry => entry.id === 'final-check')
    assert.equal(final.status, 'succeeded', JSON.stringify(final))
    const finding = f.store.ensureLoaded().findings[0]
    assert.equal(finding.state, 'verified')
    assert.equal(finding.verifiedTarget, candidate.commit)
  } finally { await f.cleanup() }
})

test('AC-024/AC-025：复验仍复现的 finding 重新打开，终检失败并回到实施', async () => {
  const f = await fixture({ template: 'converge', templateVersion: 1 })
  try {
    const candidate = { id: 'cand_c2', commit: 'e'.repeat(40), tree: 'f'.repeat(40), digest: 'd2', baseSha: 'b'.repeat(40) }
    const fingerprint = findingFingerprintOf({ category: 'code-defect', acIds: ['AC-1'], phenomenon: 'login-500' })
    await f.store.atomic(state => {
      const ids = ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs', 'deliver']
      for (const node of state.nodes) if (ids.includes(node.id)) node.status = 'succeeded'
      state.nodes.find(entry => entry.id === 'implement').ticketId = 'tkt-impl'
      state.nodes.find(entry => entry.id === 'implement').outputs = { candidate }
      state.contract = { ...state.contract, target: candidate.commit, confirmedAt: '2026-01-01T00:00:00Z' }
      state.findings = [{ id: 'fnd_1', fingerprint, category: 'code-defect', acIds: ['AC-1'], phenomenon: 'login-500',
        summary: '登录 500', state: 'fixed', occurrences: 1, target: candidate.commit }]
      return state
    })
    await seedSucceededDigests(f)
    f.engine.state.tickets['tkt-impl'] = { id: 'tkt-impl', status: 'deployed', links: { commit: candidate.commit,
      deployment: { commit: candidate.commit, sha: candidate.commit, environment: 'test', matchesHead: true,
        completedAt: '2026-01-01T00:00:00Z' } } }
    f.engine.state.tickets['tkt-rev'] = { id: 'tkt-rev', status: 'closed', links: { report: { text:
      '定向复验：登录仍然 500。\n```json\n{"target":"' + candidate.commit
      + '","environment":"test","checked":["fnd_1"],"findings":[{"phenomenon":"login-500","category":"code-defect","acIds":["AC-1"],"summary":"登录仍然 500"}]}\n```' } } }
    await f.store.atomic(state => {
      const node = state.nodes.find(entry => entry.id === 're-verify')
      node.status = 'succeeded'; node.outputDigest = 'reverify'; node.ticketId = 'tkt-rev'
      return state
    })
    await seedSucceededDigests(f)
    const created = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-rw-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    // 第一次推进让 await-deploy 落地；第二次推进才轮到 final-check 读复验报告。
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute: async () => {} } })
    assert.equal(f.store.ensureLoaded().nodes.find(entry => entry.id === 'await-deploy').status, 'succeeded')
    await f.store.patchNode('full-verify',{status:'succeeded',outputDigest:'full',outputs:{deploymentKey:deploymentBindingOf(f.engine.state.tickets['tkt-impl'].links.deployment).key}})
    await seedSucceededDigests(f)
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      view: { outcome: 'passed', counts: { passed: 1, failed: 0, pending: 0 } },
      deps: { createTicket, execute: async () => {} } })
    const state = f.store.ensureLoaded()
    const finding = state.findings[0]
    assert.equal(finding.state, 'open', '复现的现象重新打开')
    assert.equal(finding.occurrences, 2)
    assert.equal(state.nodes.find(entry => entry.id === 'final-check').status, 'pending')
    assert.equal(state.nodes.find(entry => entry.id === 'implement').status, 'pending', '回实施节点')
    assert.equal(state.nodes.find(entry => entry.id === 'deliver').status, 'pending', '交付也要重来')
  } finally { await f.cleanup() }
})

test('AC-025：人工处理环境故障后重试归并，同一份报告不重开、代码缺陷继续派实施', async () => {
  const f = await fixture({ template: 'converge' })
  try {
    await f.store.atomic(state => {
      state.contract = { ...state.contract, revision: 1, target: 'base123', confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
    const created = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-rt-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    const execute = async () => {}
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    const testTicket = f.engine.state.tickets[created[0].id]
    testTicket.status = 'closed'
    testTicket.links.report = { text: '测试结论\n```json\n{"findings":['
      + '{"phenomenon":"deploy-502","category":"environment","acIds":["AC-1"],"summary":"UAT 502"},'
      + '{"phenomenon":"paging","category":"code-defect","acIds":["AC-1"],"summary":"分页少一页"}'
      + ']}\n```' }
    f.engine.state.runs.push({ id: 'run-test', ticketId: testTicket.id, startedAt: '2026-01-01T00:00:00Z',
      worker: { usage: { total_tokens: 0 }, text: testTicket.links.report.text } })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    let state = f.store.ensureLoaded()
    assert.equal(state.nodes.find(entry => entry.id === 'merge-findings').status, 'waiting-external')
    const env = state.findings.find(finding => finding.category === 'environment')
    assert.equal(env.occurrences, 1)
    const actor = { kind: 'human', id: 'reviewer' }, note = '已恢复隔离环境'
    const digest = findingSnapshotOf(env, state.contract)
    const { record: resolution } = await f.store.appendRecord({ id: 'env-resolution', kind: 'decision', decision: 'resolve-finding',
      findingId: env.id, category: env.category, target: 'base123', contractRevision: 1,
      actor, note, findingDigest: digest, request: { findingId: env.id, actor, note,
        expectedFindingDigest: digest, expectedRevision: 1, expectedTarget: 'base123' } })
    // 人工处理：按契约 target 收口，并把等待的归并节点放回 pending（resolveWorkflowFinding 的落盘效果）。
    await f.store.atomic(next => {
      next.findings = next.findings.map(finding => (finding.id === env.id
        ? { ...finding, state: 'verified', verifiedBy: 'human', verifiedTarget: 'base123',
          resolutionDecisionRef: resolution.id, resolutionDigest: digest, resolution: note,
          resolvedBy: actor, resolvedAt: resolution.at } : finding))
      const node = next.nodes.find(entry => entry.id === 'merge-findings')
      node.status = 'pending'; node.lastError = null
      return next
    })
    await seedSucceededDigests(f)
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    state = f.store.ensureLoaded()
    const merge = state.nodes.find(entry => entry.id === 'merge-findings')
    assert.equal(merge.status, 'succeeded', JSON.stringify(merge))
    const resolved = state.findings.find(finding => finding.id === env.id)
    assert.equal(resolved.state, 'verified', '同一份报告不能推翻人工结论')
    assert.equal(resolved.occurrences, 1, '重放不重复计数')
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    assert.equal(created[1].workflow.nodeId, 'implement', '代码缺陷继续派实施')
  } finally { await f.cleanup() }
})

test('F03：独立复核明确 FAIL 不是成功；缺角色 schema 也不能推进或交付（AC-038）', async () => {
  const fail = nodeOutcomeOf({ node: { id: 'review', taskRole: 'review-code', deliverable: 'report' },
    ticket: { id: 'r', status: 'closed', links: { report: { text: 'FAIL：发现 P1 缺陷，禁止交付。' } } }, run: {} })
  assert.equal(fail.state, 'failed')
  assert.equal(fail.failureClass, 'code-defect')
  const structured = nodeOutcomeOf({ node: { id: 'review', taskRole: 'review-code', deliverable: 'report' },
    ticket: { id: 'r', status: 'closed', links: { report: { text:
      '结论\n```json\n{"verdict":"fail","blocking":["并发丢单"]}\n```' } } }, run: {} })
  assert.equal(structured.state, 'failed')
  assert.match(structured.reason, /并发丢单/)
  const contradiction = nodeOutcomeOf({ node: { id: 'review', taskRole: 'review-code', deliverable: 'report' },
    ticket: { id: 'r', status: 'closed', links: { report: { text:
      '```json\n{"verdict":"pass","blocking":["P1：权限检查缺失"],"evidenceRefs":["review.log"]}\n```' } } }, run: {} })
  assert.equal(contradiction.state, 'failed', 'pass 与非空 blocking 自相矛盾，不能当成通过')
  assert.equal(contradiction.failureClass, 'code-defect')
  const invalid = nodeOutcomeOf({ node: { id: 'review', taskRole: 'review-code', deliverable: 'report' },
    ticket: { id: 'r', status: 'closed', links: { report: { text: '看起来没问题' } } },
    run: { deliverableCheck: { ok: false, reason: 'missing structured review' } } })
  assert.equal(invalid.state, 'failed')
  assert.equal(invalid.code, 'report-invalid')
  assert.equal(invalid.failureClass, 'environment')
  const failWins = nodeOutcomeOf({ node: { id: 'review', taskRole: 'review-code', deliverable: 'report' },
    ticket: { id: 'r', status: 'closed', links: { report: { text: 'FAIL：存在 P1 缺陷' } } },
    run: { deliverableCheck: { ok: false, reason: 'missing structured review' } } })
  assert.equal(failWins.failureClass, 'code-defect', '明确 FAIL 优先于通用交付物标志')
  const pass = nodeOutcomeOf({ node: { id: 'review', taskRole: 'review-code', deliverable: 'report' },
    ticket: { id: 'r', status: 'closed',
      links: { report: { text: '结论\n```json\n{"verdict":"pass","evidenceRefs":["review.log"]}\n```' } } }, run: {} })
  assert.equal(pass.state, 'succeeded')
  assert.equal(reviewVerdictOf('pass').verdict, 'missing')

  // 端到端：FAIL 的复核不得触发发布。
  const f = await fixture()
  try {
    const candidate = { id: 'cand_fail', commit: 'a'.repeat(40), tree: 'b'.repeat(40), baseSha: 'c'.repeat(40), digest: 'dfail' }
    await f.store.atomic(state => {
      state.contract = { ...state.contract, target: candidate.commit, confirmedAt: '2026-01-01T00:00:00Z' }
      for (const node of state.nodes) {
        if (['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates'].includes(node.id)) node.status = 'succeeded'
      }
      Object.assign(state.nodes.find(node => node.id === 'implement'), { ticketId: 'impl', outputs: { candidate } })
      state.nodes.find(node => node.id === 'gates').outputs = { candidate }
      Object.assign(state.nodes.find(node => node.id === 'review'), { status: 'dispatching', ticketId: 'review' })
      return state
    })
    await seedSucceededDigests(f)
    f.engine.state.tickets.impl = { id: 'impl', status: 'workflow-held', workflowHold: { candidate } }
    f.engine.state.tickets.review = { id: 'review', status: 'closed', workflow: { candidate },
      links: { report: { text: 'FAIL：发现 P1 缺陷，禁止交付。' } } }
    let publishes = 0
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      view: { outcome: 'passed', counts: { passed: 1 } },
      deps: { publish: async () => { publishes += 1 }, createTicket: async () => { throw new Error('no') }, execute: async () => {} } })
    assert.equal(publishes, 0, '复核否决后没有任何发布调用')
    assert.notEqual(f.store.ensureLoaded().nodes.find(node => node.id === 'review').status, 'succeeded')
  } finally { await f.cleanup() }
})

test('F10：失败分类只有一份：业务歧义去需求、超时/失联先等待、闸门失败才是代码缺陷（AC-043）', () => {
  const route = code => nodeOutcomeOf({ node: { deliverable: 'report' },
    ticket: { id: 't', status: 'failed' }, run: { errorCode: code } }).failureClass
  assert.equal(route('business-ambiguity'), 'business-ambiguity')
  assert.equal(route('timeout'), 'environment')
  assert.equal(route('worker_lost'), 'environment')
  assert.equal(route('budget'), 'environment')
  assert.equal(route('gate_failed'), 'code-defect')
})

test('F04：pr-ready 读取当前 PR 身份与 head，关闭/换 base/换 head 都不收口（AC-017）', async () => {
  const f = await fixture()
  try {
    const head = 'a'.repeat(40)
    await f.store.atomic(state => {
      for (const node of state.nodes) if (node.id !== 'pr-ready') node.status = 'succeeded'
      state.nodes.find(node => node.id === 'implement').ticketId = 'impl'
      state.contract = { ...state.contract, target: head, confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
    await seedSucceededDigests(f)
    // 缓存里的 mergeRequest.sha 故意落后于交付提交：回执必须记录实际核对/查询 CI 的 head，而不是旧缓存。
    f.engine.state.tickets.impl = { id: 'impl', status: 'mr-open',
      links: { commit: head, branch: 'feature/x', mergeRequest: { iid: 165, sha: 'c'.repeat(40) } } }
    f.engine.readConfig = () => ({ tokens: { repoTokens: { r1: 'fixture-token' } }, config: { repos: [{ id: 'r1', repo: '/tmp/fixture-repo',
      gitlab: { baseUrl: 'https://github.com', project: 'owner/repo', targetBranch: 'develop' },
      workflow: { requiredCi: ['test'] } }] } })
    const pr = { state: 'closed', sha: head, targetBranch: 'develop', sourceBranch: 'feature/x' }
    const calls = []
    const deps = {
      createGithubClient: () => ({
        getPullRequest: async number => { calls.push(['pr', number]); return { ...pr } },
        listCheckRuns: async sha => { calls.push(['checks', sha])
          return { complete: true, runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] } },
        getCombinedStatus: async sha => { calls.push(['status', sha]); return { statuses: [] } },
      }),
      createTicket: async () => { throw new Error('no ticket') }, execute: async () => {},
    }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    let node = f.store.ensureLoaded().nodes.find(entry => entry.id === 'pr-ready')
    assert.equal(node.status, 'waiting-external')
    assert.match(node.lastError.reason, /closed/)
    assert.ok(calls.some(call => call[0] === 'pr' && call[1] === 165), '读取的是当前 PR 号')
    pr.state = 'opened'
    pr.sha = 'b'.repeat(40)
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    node = f.store.ensureLoaded().nodes.find(entry => entry.id === 'pr-ready')
    assert.equal(node.status, 'waiting-external')
    assert.match(node.lastError.reason, /head 已变/)
    pr.sha = head
    pr.targetBranch = 'wrong-base'
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    node = f.store.ensureLoaded().nodes.find(entry => entry.id === 'pr-ready')
    assert.equal(node.status, 'waiting-external')
    assert.match(node.lastError.reason, /目标分支/)
    pr.targetBranch = 'develop'
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    node = f.store.ensureLoaded().nodes.find(entry => entry.id === 'pr-ready')
    assert.equal(node.status, 'succeeded')
    assert.equal(node.outputs.pr.number, 165)
    assert.equal(node.outputs.sha, head, '回执记录的是实际查询 CI 的 head，不是缓存 SHA')
    assert.equal(node.outputs.pr.head, head)
  } finally { await f.cleanup() }
})

test('F05：错误部署身份不能把 open finding 收成 fixed（AC-024）', async () => {
  assert.equal(deploymentIdentityProblem({ deployment: { commit: 'a', environment: 'uat' }, target: 'a', environment: 'uat' }), '')
  assert.match(deploymentIdentityProblem({ deployment: { commit: 'a', environment: 'uat', state: 'jobs-incomplete' },
    target: 'a', environment: 'uat' }), /列表不完整/)
  assert.match(deploymentIdentityProblem({ deployment: { commit: 'a', environment: 'uat', deployJob: { status: 'running' } },
    target: 'a', environment: 'uat' }), /尚未成功/)
  assert.match(deploymentIdentityProblem({ deployment: { sha: 'b' }, target: 'a', environment: 'uat' }), /不一致/)
  assert.match(deploymentIdentityProblem({ deployment: { commit: 'a', environment: 'old' }, target: 'a', environment: 'uat' }), /环境/)
  assert.match(deploymentIdentityProblem({ deployment: undefined, target: 'a', environment: 'uat' }), /没有可识别/)
  const f = await fixture({ template: 'converge' })
  try {
    const target = 'a'.repeat(40)
    const wrong = 'b'.repeat(40)
    const candidate = { id: 'cand_wrong', commit: target, tree: 'c'.repeat(40), digest: 'dw', baseSha: 'd'.repeat(40) }
    await f.store.atomic(state => {
      const ids = ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs', 'deliver']
      for (const node of state.nodes) if (ids.includes(node.id)) node.status = 'succeeded'
      Object.assign(state.nodes.find(node => node.id === 'implement'), { ticketId: 'impl', outputs: { candidate } })
      state.contract = { ...state.contract, target, environment: 'uat', confirmedAt: '2026-01-01T00:00:00Z' }
      state.findings = [{ id: 'fnd_1', fingerprint: 'fp', category: 'code-defect', acIds: ['AC-1'],
        phenomenon: 'login-500', summary: '登录 500', state: 'open', occurrences: 1, target }]
      return state
    })
    await seedSucceededDigests(f)
    f.engine.state.tickets.impl = { id: 'impl', status: 'deployed',
      links: { commit: wrong, deployment: { commit: wrong, sha: wrong, environment: 'uat', matchesHead: true } } }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('no') }, execute: async () => {} } })
    const node = f.store.ensureLoaded().nodes.find(entry => entry.id === 'await-deploy')
    assert.equal(node.status, 'waiting-external')
    assert.match(node.lastError.reason, /不一致/)
    assert.equal(f.store.ensureLoaded().findings[0].state, 'open', '错版本部署不能把 finding 记成已修复')
  } finally { await f.cleanup() }
})

test('F05：旧版本/空复验报告不能把 fixed finding 收成当前 target 的 verified（AC-024）', async () => {
  const f = await fixture({ template: 'converge', templateVersion: 1 })
  try {
    const target = 'a'.repeat(40)
    const other = 'b'.repeat(40)
    await f.store.atomic(state => {
      const ids = ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs', 'deliver', 'await-deploy']
      for (const node of state.nodes) if (ids.includes(node.id)) node.status = 'succeeded'
      state.contract = { ...state.contract, target, environment: 'uat', confirmedAt: '2026-01-01T00:00:00Z' }
      state.findings = [{ id: 'fnd_1', fingerprint: 'fp', category: 'code-defect', acIds: ['AC-1'],
        phenomenon: 'login-500', summary: '登录 500', state: 'fixed', occurrences: 1, target }]
      return state
    })
    f.engine.state.tickets['old-reverify'] = { id: 'old-reverify', status: 'closed', links: { report: { text:
      '```json\n{"target":"' + other + '","environment":"old","checked":["fnd_1"],"findings":[]}\n```' } } }
    await f.store.atomic(state => {
      Object.assign(state.nodes.find(node => node.id === 're-verify'),
        { status: 'succeeded', outputDigest: 'old-report', ticketId: 'old-reverify' })
      return state
    })
    await f.store.patchNode('full-verify',{status:'succeeded',outputDigest:'full'})
    await seedSucceededDigests(f)
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      view: { outcome: 'passed', counts: { passed: 1 } },
      deps: { createTicket: async () => { throw new Error('no') }, execute: async () => {} } })
    const state = f.store.ensureLoaded()
    assert.notEqual(state.nodes.find(node => node.id === 'final-check').status, 'succeeded')
    assert.equal(state.nodes.find(node => node.id === 're-verify').status, 'pending', '旧报告让 re-verify 重跑')
    const finding = state.findings[0]
    assert.equal(finding.state, 'fixed')
    assert.equal(finding.verifiedTarget ?? '', '')
  } finally { await f.cleanup() }
})

test('F07：额度恰好用尽时，崩溃恢复仍按动作键找回工单与预留（AC-018）', async () => {
  const f = await fixture({ budget: { limits: { agentRuns: 1 } } })
  try {
    const created = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-cap-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute: async () => {} } })
    assert.equal(created.length, 1)
    assert.equal(f.store.ensureLoaded().budget.agentRuns, 1)
    // 节点回写前中断：重开台账时额度已满，但同一动作的预留必须优先找回。
    await f.store.atomic(state => {
      const node = state.nodes.find(entry => entry.id === 'draft-requirements')
      node.status = 'pending'; node.ticketId = null; node.attempt = 0
      return state
    })
    const restarted = new WorkflowStore({ stateDir: f.dir, goalId: 'g1' })
    await restarted.load()
    await restarted.claim('restarted-at-limit')
    const again = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: restarted,
      deps: { createTicket: async () => { throw new Error('必须复用原工单') }, execute: async () => {} } })
    assert.equal(again.reused, true, JSON.stringify(again))
    assert.equal(created.length, 1)
    assert.equal(restarted.ensureLoaded().nodes[0].ticketId, created[0].id)
    assert.equal(restarted.ensureLoaded().budget.agentRuns, 1)
  } finally { await f.cleanup() }
})

test('R01：maxRounds 上限阻止第二轮代码返工派单（AC-011/020/021）', async () => {
  const f = await fixture({ budget: { limits: { iterations: 1, tickets: 20 } } })
  try {
    f.goal.maxRounds = 1
    f.goal.maxTickets = 20
    await f.store.atomic(state => {
      state.contract = { ...state.contract, target: 'a'.repeat(40), confirmedAt: '2026-01-01T00:00:00Z' }
      for (const node of state.nodes) {
        if (['draft-requirements', 'confirm-contract', 'design-solution'].includes(node.id)) node.status = 'succeeded'
      }
      Object.assign(state.nodes.find(node => node.id === 'implement'),
        { status: 'dispatching', attempt: 1, iteration: 1, ticketId: 'failed' })
      return state
    })
    await seedSucceededDigests(f)
    f.engine.state.tickets.failed = { id: 'failed', status: 'gate-blocked', errorCode: 'gate_failed' }
    const created = []
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async ({ workflow }) => {
        const ticket = { id: 'second-iteration', workflow, status: 'queued' }
        created.push(ticket); f.engine.state.tickets[ticket.id] = ticket; return ticket
      }, execute: async () => {} } })
    assert.equal(created.length, 0, '第 2 轮超过 maxRounds=1，不再派单')
    assert.equal(result.waiting !== undefined || result.blocked !== undefined, true, JSON.stringify(result))
    const node = f.store.ensureLoaded().nodes.find(entry => entry.id === 'implement')
    assert.equal(node.status, 'waiting-human')
    assert.match(String(node.lastError?.reason), /轮次硬上限/)
    assert.deepEqual(node.lastError?.reasonI18n,
      { code: 'workflow.rework-iteration-limit', values: { limit: '1', nextIteration: '2' } })
    assert.equal(f.store.ensureLoaded().budget.iterations, 0, '被上限拒绝的轮次不计入已用轮次')
  } finally { await f.cleanup() }
})

test('R03：verdict=pass 但带阻塞项的复核仍不得交付（AC-038）', async () => {
  const f = await fixture()
  try {
    const candidate = { id: 'cand_blocked', commit: 'a'.repeat(40), tree: 'b'.repeat(40), baseSha: 'c'.repeat(40), digest: 'db' }
    await f.store.atomic(state => {
      state.contract = { ...state.contract, target: candidate.commit, confirmedAt: '2026-01-01T00:00:00Z' }
      for (const node of state.nodes) {
        if (['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates'].includes(node.id)) node.status = 'succeeded'
      }
      Object.assign(state.nodes.find(node => node.id === 'implement'), { ticketId: 'impl', outputs: { candidate } })
      state.nodes.find(node => node.id === 'gates').outputs = { candidate }
      Object.assign(state.nodes.find(node => node.id === 'review'), { status: 'dispatching', ticketId: 'review' })
      return state
    })
    await seedSucceededDigests(f)
    f.engine.state.tickets.impl = { id: 'impl', status: 'workflow-held', workflowHold: { candidate } }
    f.engine.state.tickets.review = { id: 'review', status: 'closed', workflow: { candidate },
      links: { report: { text:
        '```json\n{"verdict":"pass","blocking":["P1：权限检查缺失，必须修复"],"evidenceRefs":["review.log"]}\n```' } } }
    let publishes = 0
    const view = { outcome: 'passed', counts: { passed: 1 } }
    const deps = { publish: async () => { publishes += 1; return { ticket: f.engine.state.tickets.impl } } }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, view, deps })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, view, deps })
    assert.equal(publishes, 0)
    assert.notEqual(f.store.ensureLoaded().nodes.find(node => node.id === 'review').status, 'succeeded')
  } finally { await f.cleanup() }
})

test('R05：定向复验后没有部署后的全范围新证据，终检不得通过（AC-024）', async () => {
  const f = await fixture({ template: 'converge', templateVersion: 1 })
  try {
    const target = 'a'.repeat(40)
    const candidate = { id: 'cand_scope', commit: target, tree: 'b'.repeat(40), digest: 'ds', baseSha: 'c'.repeat(40) }
    await f.store.atomic(state => {
      const ids = ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs', 'deliver']
      for (const node of state.nodes) if (ids.includes(node.id)) node.status = 'succeeded'
      Object.assign(state.nodes.find(node => node.id === 'implement'), { ticketId: 'impl', outputs: { candidate } })
      state.contract = { ...state.contract, target, environment: 'uat', confirmedAt: '2026-01-01T00:00:00Z',
        acIds: ['AC-1', 'AC-2'] }
      state.findings = [{ id: 'f1', fingerprint: 'fp', category: 'code-defect', acIds: ['AC-1'],
        phenomenon: 'login-500', summary: 'login fails', state: 'open', occurrences: 1, target }]
      return state
    })
    await seedSucceededDigests(f)
    f.engine.state.tickets.impl = { id: 'impl', goalId: 'g1', workflow: { goalId: 'g1', nodeId: 'implement' }, status: 'deployed', links: { commit: target,
      deployment: { sha: target, environment: 'uat', matchesHead: true, completedAt: '2026-01-01T07:00:00Z' } } }
    // 部署前的逐 AC 证据：即使汇总 outcome=passed，也不能冒充部署后的全范围终检。
    await f.store.appendRecord({ id: 'ver_old_1', kind: 'verification', acId: 'AC-1', target, environment: 'uat',
      result: 'passed', at: '2026-01-01T06:00:00Z' })
    await f.store.appendRecord({ id: 'ver_old_2', kind: 'verification', acId: 'AC-2', target, environment: 'uat',
      result: 'passed', at: '2026-01-01T06:00:00Z' })
    const deps = { createTicket: async () => { throw new Error('no') }, execute: async () => {} }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    f.engine.state.tickets.rev = { id: 'rev', status: 'closed', completedAt: '2026-01-01T08:00:00Z',
      links: { report: { text: '```json\n' + JSON.stringify({ target, environment: 'uat', checked: ['f1'],
        findings: [] }) + '\n```' } } }
    await f.store.patchNode('re-verify', { status: 'succeeded', ticketId: 'rev', outputDigest: 'directed' })
    await f.store.patchNode('full-verify',{status:'succeeded',outputDigest:'full',outputs:{deploymentKey:deploymentBindingOf(f.engine.state.tickets['impl'].links.deployment).key}})
    await seedSucceededDigests(f)
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      view: { outcome: 'passed', counts: { passed: 2 } }, deps })
    const final = f.store.ensureLoaded().nodes.find(node => node.id === 'final-check')
    assert.equal(final.status, 'waiting-human')
    assert.match(String(final.lastError?.reason), /全范围终检需要/)
    assert.equal(f.store.ensureLoaded().findings[0].state, 'fixed', '没有全范围新证据时 finding 不得收成 verified')
  } finally { await f.cleanup() }
})

test('converge@2：full-verify 用配置命令在部署后产出全范围逐 AC 证据，final-check 才收口（AC-024）', async () => {
  const f = await fixture({ template: 'converge' })
  try {
    const target = 'a'.repeat(40)
    const candidate = { id: 'cand_full', commit: target, tree: 'b'.repeat(40), digest: 'df', baseSha: 'c'.repeat(40) }
    const contract = buildContract({ revision: 2, specDigest: 'spec-full',
      acs: [{ id: 'AC-1', title: '导出合计行', scenario: '导出', action: '点击', expected: '合计正确', evidence: 'UAT' }] })
    await f.store.atomic(state => {
      const ids = ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs', 'deliver', 'await-deploy']
      for (const node of state.nodes) if (ids.includes(node.id)) node.status = 'succeeded'
      Object.assign(state.nodes.find(node => node.id === 'implement'), { ticketId: 'impl', outputs: { candidate } })
      Object.assign(state.nodes.find(node => node.id === 're-verify'), { status: 'succeeded', ticketId: 'rev' })
      state.contract = { ...contract, target, environment: 'uat', confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
    await seedSucceededDigests(f)
    f.engine.state.tickets.impl = { id: 'impl', goalId: 'g1', workflow: { goalId: 'g1', nodeId: 'implement' }, status: 'deployed', links: { commit: target,
      deployment: { commit: target, sha: target, environment: 'uat', matchesHead: true,
        completedAt: '2026-01-01T07:00:00Z' } } }
    f.engine.state.tickets.rev = { id: 'rev', status: 'closed', completedAt: '2026-01-01T08:00:00Z',
      links: { report: { text: '```json\n' + JSON.stringify({ target, environment: 'uat', checked: [],
        findings: [] }) + '\n```' } } }
    f.engine.readConfig = () => ({ config: { repos: [{ id: 'r1', repo: '/tmp/fixture-repo',
      workflow: { requiredCi: [], fullVerify: [{ name: 'uat-ac', command: 'npm run verify-ac',
        acIds: ['AC-1'], timeoutMs: 5000 }] } }] } })
    const commands = []
    await f.store.patchNode('re-verify', { outputs: {
      deploymentKey: deploymentBindingOf(f.engine.state.tickets.impl.links.deployment).key } })
    const deps = {
      createTicket: async () => { throw new Error('no ticket') }, execute: async () => {},
      runCommand: async (command, options) => { commands.push({ command, options })
        return { exitCode: 0, timedOut: false, durationMs: 1, output:
          'ok\n```json\n{"acResults":[{"acId":"AC-1","result":"passed","observed":"UAT 合计行正确"}]}\n```' } },
    }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps })
    assert.equal(commands.length, 1, '部署后验证命令真的执行')
    assert.equal(commands[0].options.env.SUPERAGENT_AC_TARGET, target)
    assert.equal(commands[0].options.env.SUPERAGENT_AC_ENVIRONMENT, 'uat')
    assert.match(commands[0].options.env.SUPERAGENT_AC_DEPLOYMENT_KEY, /^[a-f0-9]{64}$/)
    const records = (await f.store.listRecords('verification')).records
    assert.equal(records.length, 1)
    assert.equal(records[0].verifier.id, 'full-verify:uat-ac')
    assert.equal(records[0].target, target)
    assert.equal(records[0].environment, 'uat')
    assert.equal(records[0].result, 'passed')
    await seedSucceededDigests(f)
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      view: { outcome: 'passed', counts: { passed: 1 } },
      deps: { createTicket: async () => { throw new Error('no ticket') }, execute: async () => {} } })
    const final = f.store.ensureLoaded().nodes.find(node => node.id === 'final-check')
    assert.equal(final.status, 'succeeded', JSON.stringify(final))
  } finally { await f.cleanup() }
})

test('converge@2：没有 fullVerify 配置时停在人工，不拿旧汇总收口（AC-024）', async () => {
  const f = await fixture({ template: 'converge' })
  try {
    const target = 'a'.repeat(40)
    const contract = buildContract({ revision: 1, specDigest: 's',
      acs: [{ id: 'AC-1', title: 't', scenario: 's', action: 'a', expected: 'e', evidence: 'UAT' }] })
    await f.store.atomic(state => {
      const ids = ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs', 'deliver', 'await-deploy']
      for (const node of state.nodes) if (ids.includes(node.id)) node.status = 'succeeded'
      Object.assign(state.nodes.find(node => node.id === 'implement'), { ticketId: 'impl',
        outputs: { candidate: { id: 'c', commit: target, tree: 't', digest: 'd', baseSha: 'b' } } })
      state.nodes.find(node => node.id === 're-verify').status = 'succeeded'
      state.contract = { ...contract, target, environment: 'uat', confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
    await seedSucceededDigests(f)
    f.engine.state.tickets.impl = { id: 'impl', goalId: 'g1', workflow: { goalId: 'g1', nodeId: 'implement' }, status: 'deployed', links: { commit: target,
      deployment: { commit: target, sha: target, environment: 'uat', matchesHead: true,
        completedAt: '2026-01-01T07:00:00Z' } } }
    f.engine.readConfig = () => ({ config: { repos: [{ id: 'r1', repo: '/tmp/fixture-repo',
      workflow: { requiredCi: [] } }] } })
    await f.store.patchNode('re-verify', { outputs: {
      deploymentKey: deploymentBindingOf(f.engine.state.tickets.impl.links.deployment).key } })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('no') }, execute: async () => {} } })
    const node = f.store.ensureLoaded().nodes.find(entry => entry.id === 'full-verify')
    assert.equal(node.status, 'waiting-human')
    assert.match(String(node.lastError?.reason), /fullVerify/)
  } finally { await f.cleanup() }
})

async function fullVerifyProbe(result, { acIds = ['AC-1'], rows, deployment = {}, duringCommand, afterVerify,
  evidence = 'UAT', beforeVerify, runner } = {}) {
  const f = await fixture({ template: 'converge' })
  const target = 'a'.repeat(40)
  const contract = buildContract({ revision: 2, specDigest: 'spec-full-probe',
    acs: acIds.map(id => ({ id, title: '验证', scenario: '操作', action: '点击', expected: '正确', evidence })) })
  await f.store.atomic(state => {
    const ready = ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs',
      'deliver', 'await-deploy', 're-verify']
    for (const node of state.nodes) if (ready.includes(node.id)) node.status = 'succeeded'
    Object.assign(state.nodes.find(node => node.id === 'implement'), { ticketId: 'impl',
      outputs: { candidate: { id: 'candidate', commit: target, tree: 'b'.repeat(40), digest: 'probe', baseSha: 'c'.repeat(40) } } })
    state.contract = { ...contract, target, environment: 'uat', confirmedAt: '2026-01-01T00:00:00Z' }
    return state
  })
  await seedSucceededDigests(f)
  f.engine.state.tickets.impl = { id: 'impl', goalId: 'g1', workflow: { goalId: 'g1', nodeId: 'implement' }, status: 'deployed', links: { commit: target,
    deployment: { commit: target, environment: 'uat', matchesHead: true, completedAt: '2026-01-01T07:00:00Z', ...deployment } } }
  f.engine.readConfig = () => ({ config: { repos: [{ id: 'r1', repo: '/tmp/fixture-repo',
    workflow: { fullVerify: [{ name: 'uat-ac', command: 'npm run verify-ac', acIds, timeoutMs: 5000 }] } }] } })
  await f.store.patchNode('re-verify', { outputs: {
    deploymentKey: deploymentBindingOf(f.engine.state.tickets.impl.links.deployment)?.key } })
  try {
    await beforeVerify?.(f)
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: {
      createTicket: async () => { throw new Error('unexpected dispatch') }, execute: async () => {},
      runCommand: runner ?? (async () => {
        await duringCommand?.(f)
        return { exitCode: 0, timedOut: false, durationMs: 1,
        output: '```json\n' + JSON.stringify({ acResults: rows ?? acIds.map(acId => ({ acId, result: 'passed' })) })
          + '\n```', ...result }
      }),
    } })
    await afterVerify?.(f)
    return { node: f.store.ensureLoaded().nodes.find(node => node.id === 'full-verify'),
      reverify: f.store.ensureLoaded().nodes.find(node => node.id === 're-verify'),
      final: f.store.ensureLoaded().nodes.find(node => node.id === 'final-check'),
      records: (await f.store.listRecords('verification')).records }
  } finally { await f.cleanup() }
}

test('final-check cannot trust a human finding resolution without its immutable original', async () => {
  const result = await fullVerifyProbe({}, { afterVerify: async f => {
    const target = 'a'.repeat(40)
    await f.store.atomic(state => { state.findings = [{ id: 'human-env', category: 'environment', summary: '502',
      state: 'verified', verifiedBy: 'human', target, verifiedTarget: target }]; return state })
    await f.store.patchNode('re-verify', { ticketId: 'rv' })
    f.engine.state.tickets.rv = { id: 'rv', status: 'closed', completedAt: '2026-01-01T08:00:00Z', links: {
      report: { text: '```json\n' + JSON.stringify({ target, environment: 'uat', checked: ['human-env'], findings: [] }) + '\n```' } } }
    f.engine.goals.refreshWorkflow = async () => ({ outcome: 'passed', counts: { passed: 1, failed: 0, pending: 0 } })
    await seedSucceededDigests(f)
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('unexpected dispatch') }, execute: async () => {} } })
  } })
  assert.equal(result.final.status, 'waiting-human')
  assert.match(String(result.final.lastError?.reason), /人工.*原件/)
})

test('final-check refuses damaged originals even when the preceding view still says passed', async t => {
  for (const damage of ['missing', 'null', 'digest']) await t.test(damage, async () => {
    const result = await fullVerifyProbe({}, { afterVerify: async f => {
      const target = 'a'.repeat(40)
      await f.store.patchNode('re-verify', { ticketId: 'rv' })
      f.engine.state.tickets.rv = { id: 'rv', status: 'closed', completedAt: '2026-01-01T08:00:00Z', links: {
        report: { text: '```json\n' + JSON.stringify({ target, environment: 'uat', checked: [], findings: [] }) + '\n```' } } }
      const original = (await f.store.listRecords('verification')).records[0]
      if (damage === 'missing') await rm(f.store.recordPath(original.id))
      else await writeFile(f.store.recordPath(original.id), damage === 'null' ? 'null' : JSON.stringify({ ...original, observed: 'changed' }))
      f.engine.goals.refreshWorkflow = async () => ({ outcome: 'passed', counts: { passed: 1, failed: 0, pending: 0 } })
      await seedSucceededDigests(f)
      await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
        deps: { createTicket: async () => { throw new Error('unexpected dispatch') }, execute: async () => {} } })
    } })
    assert.equal(result.final.status, 'waiting-human')
    assert.match(String(result.final.lastError?.reason), /验证原件/)
  })
})

test('full-verify：非零退出、超时、停止和未知退出不采纳 stdout 的通过声明', async t => {
  for (const result of [{ exitCode: 1 }, { exitCode: 0, timedOut: true },
    { exitCode: 0, aborted: true }, { exitCode: null }]) {
    await t.test(JSON.stringify(result), async () => {
      const observed = await fullVerifyProbe(result)
      assert.notEqual(observed.node.status, 'succeeded')
      assert.equal(observed.records.length, 0, 'unsuccessful command must not leave passing AC evidence')
    })
  }
})

test('full-verify：重复、未声明或无效的 AC 结果拒绝整份报告，不先写部分通过', async t => {
  const pass = { acId: 'AC-1', result: 'passed' }
  const second = { acId: 'AC-2', result: 'passed' }
  for (const rows of [[{ ...pass, result: 'failed' }, pass, second],
    [pass, second, { acId: 'AC-9', result: 'passed' }],
    [pass, { acId: 'AC-2', result: 'unknown' }], [pass]]) {
    await t.test(JSON.stringify(rows), async () => {
      const observed = await fullVerifyProbe({}, { acIds: ['AC-1', 'AC-2'], rows })
      assert.notEqual(observed.node.status, 'succeeded')
      assert.equal(observed.records.length, 0, 'invalid report must not partially populate the evidence ledger')
    })
  }
})

test('full-verify：完整通过与有效失败报告仍按条款入账', async () => {
  const passed = await fullVerifyProbe({})
  assert.equal(passed.node.status, 'succeeded')
  assert.equal(passed.records[0].result, 'passed')
  assert.equal(passed.records[0].deploymentKey, passed.node.outputs.deploymentKey)
  assert.match(passed.records[0].evidenceSha256, /^[a-f0-9]{64}$/)
  assert.ok(passed.records[0].evidenceBytes > 0)
  const failed = await fullVerifyProbe({}, { rows: [{ acId: 'AC-1', result: 'failed', observed: '实际断言失败' }] })
  assert.notEqual(failed.node.status, 'succeeded')
  assert.equal(failed.records.length, 1)
  assert.equal(failed.records[0].result, 'failed', 'valid failed assertion remains available for diagnosis')
})

test('full-verify rejects a passing assertion when its durable output was truncated', async () => {
  const output = 'diagnostic '.repeat(20000) + '\n```json\n{"acResults":[{"acId":"AC-1","result":"passed"}]}\n```'
  const observed = await fullVerifyProbe({ output })
  assert.notEqual(observed.node.status, 'succeeded')
  assert.match(observed.node.lastError.reason, /工件已截断/)
  assert.equal(observed.records.length, 0)
})

test('full-verify：缺部署批次不启动命令，执行中换批次不采纳结果并重开复验', async () => {
  let calls = 0
  const unknown = await fullVerifyProbe({}, { deployment: { completedAt: undefined },
    duringCommand: async () => { calls += 1 } })
  assert.equal(calls, 0)
  assert.notEqual(unknown.node.status, 'succeeded')
  assert.match(unknown.node.lastError.reason, /批次身份/)
  const changed = await fullVerifyProbe({}, { duringCommand: async f => {
    f.engine.state.tickets.impl.links.deployment.completedAt = '2026-01-01T09:00:00Z'
  } })
  assert.equal(changed.records.length, 0)
  assert.equal(changed.reverify.status, 'pending')
  assert.notEqual(changed.node.status, 'succeeded')
})

test('final-check：同构建重部署不能沿用上一批次的全范围结果', async () => {
  const observed = await fullVerifyProbe({}, { afterVerify: async f => {
    assert.equal(f.store.ensureLoaded().nodes.find(node => node.id === 'full-verify').status, 'succeeded')
    f.engine.state.tickets.impl.links.deployment.completedAt = '2026-01-01T09:00:00Z'
    await seedSucceededDigests(f)
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      view: { outcome: 'passed', counts: { passed: 1 } }, deps: {
        createTicket: async () => { throw new Error('no dispatch') }, execute: async () => {},
      } })
  } })
  assert.equal(observed.node.status, 'pending')
  assert.equal(observed.reverify.status, 'pending')
  assert.notEqual(observed.final.status, 'succeeded')
  assert.match(observed.final.lastError.reason, /部署批次已变/)
  assert.equal(observed.records.length, 1, 'old evidence stays readable under its original deployment key')
})

test('parked full-verify cannot rerun before its reopened directed verification succeeds', async () => {
  let prematureCommands = 0
  await fullVerifyProbe({}, { duringCommand: async f => {
    f.engine.state.tickets.impl.links.deployment.completedAt = '2026-01-01T09:00:00Z'
  }, afterVerify: async f => {
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: {
      runCommand: async () => { prematureCommands += 1; throw new Error('must wait for dependency') },
      createTicket: async ({ workflow }) => {
        const ticket = { id: 'new-directed', status: 'queued', workflow, links: {} }
        f.engine.state.tickets[ticket.id] = ticket
        return ticket
      }, execute: async () => {},
    } })
  } })
  assert.equal(prematureCommands, 0)
})

test('a full verification with only human ACs still binds its deployment without executing commands', async () => {
  let calls = 0
  const observed = await fullVerifyProbe({}, { evidence: '人工', duringCommand: async () => { calls += 1 } })
  assert.equal(calls, 0)
  assert.equal(observed.node.status, 'succeeded')
  assert.ok(observed.node.outputs.deploymentKey)
})

test('redeployment after directed verification rejects full verification before running any command', async () => {
  let calls = 0
  const observed = await fullVerifyProbe({}, { beforeVerify: async f => {
    f.engine.state.tickets.impl.links.deployment.completedAt = '2026-01-01T09:00:00Z'
  }, duringCommand: async () => { calls += 1 } })
  assert.equal(calls, 0)
  assert.equal(observed.reverify.status, 'pending')
  assert.equal(observed.records.length, 0)
})

test('converge@2 directed attempts receive and preserve the controller deployment snapshot', async () => {
  let dispatched
  await fullVerifyProbe({}, { afterVerify: async f => {
    await f.store.patchNode('re-verify', { status: 'pending', ticketId: null, outputs: {} })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: {
      createTicket: async ({ workflow }) => {
        dispatched = { id: 'directed-bound', status: 'queued', workflow, links: {} }
        f.engine.state.tickets[dispatched.id] = dispatched
        return dispatched
      }, execute: async () => {},
    } })
    assert.equal(dispatched.workflow.deploymentKey, deploymentBindingOf(f.engine.state.tickets.impl.links.deployment).key)
    assert.match(dispatched.workflow.brief, /部署批次/)
  } })
  const outcome = nodeOutcomeOf({ node: { deliverable: 'report', taskRole: 're-verify' },
    ticket: { ...dispatched, status: 'closed', links: { report: { text: '定向观察报告' } } } })
  assert.equal(outcome.outputs.deploymentKey, dispatched.workflow.deploymentKey)
})

test('unknown deployment refuses a directed dispatch before consuming ticket or worker budget', async () => {
  await fullVerifyProbe({}, { afterVerify: async f => {
    delete f.engine.state.tickets.impl.links.deployment.completedAt
    await f.store.patchNode('re-verify', { status: 'pending', ticketId: null, outputs: {} })
    const before = f.store.budgetSummary()
    const intentions = f.store.ensureLoaded().intentions.length
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('unknown deployment') }, execute: async () => {} } })
    const after = f.store.budgetSummary()
    assert.equal(after.tickets, before.tickets)
    assert.equal(after.agentRuns, before.agentRuns)
    assert.equal(after.reservations.length, before.reservations.length)
    assert.equal(f.store.ensureLoaded().intentions.length, intentions)
    const pending = f.store.ensureLoaded().nodes.find(node => node.id === 're-verify')
    assert.equal(pending.status, 'waiting-external')
    assert.deepEqual(pending.lastError?.reasonI18n, { code: 'workflow.deploy-identity-pending' })
  } })
})

test('deployment change never discards an active directed attempt before stop is confirmed', async () => {
  let stopRequests = 0
  const observed = await fullVerifyProbe({}, { afterVerify: async f => {
    f.engine.state.tickets.impl.links.deployment.completedAt = '2026-01-01T09:00:00Z'
    f.engine.state.tickets.old = { id: 'old', status: 'working', links: {} }
    f.engine.requestStop = async () => { stopRequests += 1; return { stopping: true } }
    await f.store.patchNode('re-verify', { status: 'running', ticketId: 'old' })
    await f.store.patchNode('final-check', { status: 'waiting-external' })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      view: { outcome: 'passed', counts: { passed: 1 } }, deps: {
        createTicket: async () => { throw new Error('old attempt still owns the work') }, execute: async () => {},
      } })
  } })
  assert.equal(stopRequests, 1)
  assert.equal(observed.reverify.ticketId, 'old')
  assert.equal(observed.reverify.status, 'running')
  assert.equal(observed.node.status, 'succeeded', 'old full-scope result stays historical, not relabelled for the new batch')
  assert.notEqual(observed.final.status, 'succeeded')
  assert.match(observed.final.lastError.reason, /先核对停止/)
})

test('deployment change keeps an unknown worker exit reserved even when the ticket claims it is closed', async () => {
  const observed = await fullVerifyProbe({}, { afterVerify: async f => {
    f.engine.state.tickets.impl.links.deployment.completedAt = '2026-01-01T09:00:00Z'
    f.engine.state.tickets.old = { id: 'old', status: 'closed', links: { report: { text: 'late report' } } }
    f.engine.state.runs = [{ id: 'run_unknown', ticketId: 'old', worker: { exitConfirmed: false } }]
    await f.store.patchNode('re-verify', { status: 'succeeded', ticketId: 'old' })
    await f.store.patchNode('final-check', { status: 'waiting-external' })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('unknown exit must not release the attempt') }, execute: async () => {} } })
  } })
  assert.equal(observed.reverify.ticketId, 'old')
  assert.notEqual(observed.final.status, 'succeeded')
  assert.match(observed.final.lastError.reason, /退出未知/)
})

test('full-verify runs a real local command with deployment context and persists exact evidence integrity', async () => {
  const observed = await fullVerifyProbe({}, { runner: realRunCommand, beforeVerify: async f => {
    await writeFile(join(f.dir, 'verify.mjs'), [
      'const key = process.env.SUPERAGENT_AC_DEPLOYMENT_KEY;',
      'if (!key || !process.env.SUPERAGENT_AC_TARGET || process.env.SUPERAGENT_AC_ENVIRONMENT !== "uat") process.exit(2);',
      'console.log("```json\\n" + JSON.stringify({ acResults: [{ acId: "AC-1", result: "passed", observed: key }] }) + "\\n```");',
    ].join('\n'))
    f.engine.readConfig = () => ({ config: { repos: [{ id: 'r1', repo: f.dir,
      workflow: { fullVerify: [{ name: 'local', command: 'node verify.mjs', acIds: ['AC-1'], timeoutMs: 5000 }] } }] } })
  }, afterVerify: async f => {
    const [record] = (await f.store.listRecords('verification')).records
    const artifact = await readFile(join(f.dir, 'artifacts', record.evidenceRefs[0]))
    assert.equal(record.evidenceBytes, artifact.length)
    assert.equal(record.evidenceSha256, createHash('sha256').update(artifact).digest('hex'))
    assert.match(artifact.toString(), /deploymentKey:/)
  } })
  assert.equal(observed.node.status, 'succeeded')
  assert.equal(observed.records[0].observed, observed.node.outputs.deploymentKey)
})

test('change@3：契约确认后先出设计结论，实施依赖设计节点（AC-012）', async () => {
  const f = await fixture({ template: 'change', templateVersion: 1 })
  try {
    const created = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt3-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    const execute = async () => {}
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    assert.equal(created[0].workflow.nodeId, 'draft-requirements')
    created[0].status = 'closed'
    created[0].links.report = { text: '需求已在 docs/specs 中覆盖：AC-1\n```json\n{"scope":"范围","acIds":["AC-1"],"uxd":{"flows":["f"],"states":["s"],"copy":["c"],"accessibility":["a"]},"ddd":{"contexts":["c"],"invariants":["i"],"transactions":["t"],"crossDomain":["x"]},"layers":{"host":["lib/a.js"],"client":[]},"riskLevel":"M","risks":[],"steps":["实现"],"verification":["AC-1 单测"],"openQuestions":[]}\n```' }
    f.engine.state.runs.push({ id: 'fixture-draft', ticketId: created[0].id, worker: { usage: { total_tokens: 0 } } })
    await f.store.atomic(state => {
      state.contract = { ...state.contract, target: 'abc1234', confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    assert.equal(created[1].workflow.nodeId, 'design-solution')
    assert.match(String(created[1].workflowBrief), /设计契约/)
    assert.match(String(created[1].workflowBrief), /验证计划/)
    assert.equal(f.store.ensureLoaded().nodes.find(node => node.id === 'implement').status, 'pending')
    // 设计结论读回后，实施才依赖设计成功并派出。
    created[1].status = 'closed'
    f.engine.state.runs.push({ id: 'fixture-design', ticketId: created[1].id, worker: { usage: { total_tokens: 0 } } })
    created[1].links.report = {text:'需求已在 docs/specs 中覆盖：AC-1\n```json\n{"scope":"范围","acIds":["AC-1"],"uxd":{"flows":["f"],"states":["s"],"copy":["c"],"accessibility":["a"]},"ddd":{"contexts":["c"],"invariants":["i"],"transactions":["t"],"crossDomain":["x"]},"layers":{"host":["lib/a.js"],"client":[]},"riskLevel":"M","risks":[],"steps":["实现"],"verification":["AC-1 单测"],"openQuestions":[]}\n```'}
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    assert.equal(f.store.ensureLoaded().nodes.find(node => node.id === 'design-solution').status, 'succeeded')
    assert.equal(created[2].workflow.nodeId, 'implement')
  } finally { await f.cleanup() }
})

test('AC-023/037：调查/设计报告缺角色 schema 时停车，不能作为下一阶段输入', () => {
  const investigate = nodeOutcomeOf({ node: { taskRole: 'investigate', deliverable: 'report' },
    ticket: { status: 'closed', links: { report: { text: '调查完成，看起来没问题' } } }, run: {} })
  assert.equal(investigate.state, 'failed')
  assert.match(String(investigate.reason), /结构化 JSON|problems/)
  const design = nodeOutcomeOf({ node: { taskRole: 'design-solution', deliverable: 'report' },
    ticket: { status: 'closed', links: { report: { text:
      '```json\n{"acIds":["AC-1"],"steps":["x"]}\n```' } } }, run: {} })
  assert.equal(design.state, 'failed')
  assert.match(String(design.reason), /risks|verification/)
  const good = nodeOutcomeOf({ node: { taskRole: 'design-solution', deliverable: 'report' },
    ticket: { status: 'closed', links: { report: { text:
      '```json\n{"acIds":["AC-1"],"risks":[],"steps":["x"],"verification":["gates"]}\n```' } } }, run: {} })
  assert.equal(good.state, 'succeeded')
})

test('S2 method@1：workflowBrief 按角色要求结构化 JSON 代码块（宽松提取，仍建议规范输出）', () => {
  const briefOf = taskRole => workflowBrief({
    goal: { id: 'g1', title: '目标' },
    node: { id: taskRole, lifecycleStage: 'development', taskRole, deliverable: taskRole === 'implement' ? 'change' : 'report',
      reportSchema: 'method@1' },
    contract: { contractRevision: 1, target: 'abc', acIds: ['AC-1'] },
  })
  const design = briefOf('design-solution')
  for (const field of ['scope', 'acIds', 'uxd', 'ddd', 'layers', 'riskLevel', 'risks', 'steps', 'verification', 'openQuestions', '设计契约', '验证计划']) {
    assert.match(design, new RegExp(field))
  }
  const draft = briefOf('draft-requirements')
  for (const field of ['uxd', 'ddd', 'layers', 'riskLevel', 'openQuestions']) assert.match(draft, new RegExp(field))
  const implement = briefOf('implement')
  for (const field of ['changes', 'scenarioIds', 'redEvidence', 'redExemptReason', 'commands']) assert.match(implement, new RegExp(field))
  const review = briefOf('review-code')
  for (const field of ['dimensions', 'architecture', 'contract', 'ux', 'dataEffects', 'scenarios', 'evidenceRefs']) assert.match(review, new RegExp(field))
  for (const role of ['design-solution', 'draft-requirements', 'implement', 'review-code', 'investigate', 're-verify']) {
    assert.match(briefOf(role), /以 ```json 开头的代码块/, role)
  }
  const investigate = briefOf('investigate')
  assert.match(investigate, /scenarioIds/)
  assert.match(briefOf('re-verify'), /scenarioIds/)
  assert.match(briefOf('re-verify'), /evidenceRefs/)
})

test('S2 method@1：roleReportProblemDetail 严格校验四类角色结构化产物', () => {
  const contract = { acIds: ['AC-1', 'AC-2'] }
  const options = { schema: 'method@1', contract }
  const report = value => `正文\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``
  const design = {
    scope: '范围', acIds: ['AC-1', 'AC-2'],
    uxd: { flows: ['f'], states: ['s'], copy: ['c'], accessibility: ['a'] },
    ddd: { contexts: ['c'], invariants: ['i'], transactions: ['t'], crossDomain: ['x'] },
    layers: { host: ['lib/live/a.js'], client: [] },
    riskLevel: 'M', risks: [], steps: ['改文件'], verification: ['AC-1 单测', 'AC-2 契约'], openQuestions: [],
  }
  assert.equal(roleReportProblemDetail('design-solution', report(design), options).reason, '')
  assert.equal(roleReportProblemDetail('draft-requirements', report(design), options).reason, '')
  const { uxd, ...noUxd } = design
  assert.match(roleReportProblemDetail('design-solution', report(noUxd), options).reason, /uxd/)
  const missingLayer = { ...design, layers: {} }
  assert.match(roleReportProblemDetail('design-solution', report(missingLayer), options).reason, /layers/)
  const missingScenario = { ...design, verification: ['AC-1 单测'] }
  assert.match(roleReportProblemDetail('design-solution', report(missingScenario), options).reason, /verification 未覆盖/)

  const implement = { changes: ['改动'], scenarioIds: ['AC-1'], redEvidence: ['red.log'],
    commands: [{ command: 'node --test', result: 'pass' }] }
  assert.equal(roleReportProblemDetail('implement', report(implement), options).reason, '')
  assert.equal(roleReportProblemDetail('implement', report({ ...implement, redExemptReason: '纯文档' }), options).reason, '')
  assert.match(roleReportProblemDetail('implement', report({ ...implement, scenarioIds: [] }), options).reason, /scenarioIds/)
  assert.match(roleReportProblemDetail('implement', report({ ...implement, scenarioIds: ['AC-9'] }), options).reason, /契约外/)
  assert.match(roleReportProblemDetail('implement', report({ ...implement, redEvidence: [], commands: [] }), options).reason,
    /redEvidence|commands/)

  const investigate = { problems: ['问题'], options: ['A', 'B'], scenarioIds: ['AC-1'], evidenceRefs: ['log'] }
  assert.equal(roleReportProblemDetail('investigate', report(investigate), options).reason, '')
  assert.match(roleReportProblemDetail('investigate', report({ ...investigate, scenarioIds: [] }), options).reason, /scenarioIds/)
  assert.match(roleReportProblemDetail('investigate', report({ ...investigate, evidenceRefs: [] }), options).reason, /evidenceRefs/)

  const reVerify = { target: 'abc', environment: 'test', checked: ['fnd_1'], findings: [],
    scenarioIds: ['AC-2'], evidenceRefs: ['log'] }
  for (const role of ['re-verify', 're-test']) {
    assert.equal(roleReportProblemDetail(role, report(reVerify), options).reason, '')
    assert.match(roleReportProblemDetail(role, report({ ...reVerify, evidenceRefs: [] }), options).reason, /evidenceRefs/)
  }

  // AC-FIX-RUNTIME-01：缩进围栏、追加标签、尾部说明、前置坏示例都被容忍；数组/非法 JSON/缺块仍报错。
  assert.equal(roleReportProblemDetail('design-solution', report(design) + '\n尾部说明', options).reason, '')
  assert.equal(roleReportProblemDetail('design-solution', '  ```json Design Contract\n'
    + JSON.stringify(design) + '\n  ```', options).reason, '')
  assert.equal(roleReportProblemDetail('design-solution', '```json\n{bad\n```\n' + report(design), options).reason, '')
  assert.equal(roleReportProblemDetail('design-solution', report({ ...design, risks: ['旧'] })
    + '\n```json\n' + JSON.stringify(design) + '\n```', options).reason, '')
  assert.match(roleReportProblemDetail('design-solution', '```json5\n' + JSON.stringify(design) + '\n```', options).reason,
    /没有可解析/)
  assert.match(roleReportProblemDetail('design-solution', '```json\n[]\n```', options).reason, /对象/)
  assert.match(roleReportProblemDetail('design-solution', '```json\nnot json\n```', options).reason, /无法解析/)
})

test('D-09：无规格交付目标的协调 Agent 生成并校验目标专属 AC', () => {
  const contract = { contractRevision: 1, goalLocal: true, target: '', acIds: [], acs: [] }
  const brief = workflowBrief({
    goal: { id: 'g1', title: '直接描述开发需求', mode: 'delivery' },
    node: { id: 'draft-requirements', lifecycleStage: 'requirements', taskRole: 'draft-requirements', deliverable: 'report', reportSchema: 'method@1' },
    contract,
  })
  assert.match(brief, /acceptanceCriteria/)
  assert.match(brief, /目标专属验收条件/)
  const criteria = [
    { id: 'AC-GOAL-001', title: '目标可进入工作流', scenario: '直接描述需求', action: '打开目标', expected: '生成验收条件', evidence: '单测' },
    { id: 'AC-GOAL-002', title: '确认后进入交付', scenario: '验收条件确认', action: '推进目标', expected: '进入开发交付', evidence: '单测' },
  ]
  const draft = {
    scope: '目标专属范围', acIds: ['AC-GOAL-001', 'AC-GOAL-002'], acceptanceCriteria: criteria,
    uxd: { flows: ['f'], states: ['s'], copy: ['c'], accessibility: ['a'] },
    ddd: { contexts: ['c'], invariants: ['i'], transactions: ['t'], crossDomain: ['x'] },
    layers: { host: ['lib/live/a.js'], client: [] },
    riskLevel: 'M', risks: [], steps: ['改文件'], verification: ['AC-GOAL-001 单测', 'AC-GOAL-002 单测'], openQuestions: [],
  }
  const report = `正文\n\`\`\`json\n${JSON.stringify(draft)}\n\`\`\``
  const options = { schema: 'method@1', contract }
  assert.equal(roleReportProblemDetail('draft-requirements', report, options).reason, '')
  const { acceptanceCriteria, ...missing } = draft
  assert.match(roleReportProblemDetail('draft-requirements', `\`\`\`json\n${JSON.stringify(missing)}\n\`\`\``, options).reason, /acceptanceCriteria/)
  const badId = { ...draft, acceptanceCriteria: [{ ...criteria[0], id: 'NOT-AN-AC' }, criteria[1]] }
  assert.match(roleReportProblemDetail('draft-requirements', `\`\`\`json\n${JSON.stringify(badId)}\n\`\`\``, options).reason, /acceptanceCriteria/)
  const mismatch = { ...draft, acIds: ['AC-GOAL-001'] }
  assert.match(roleReportProblemDetail('draft-requirements', `\`\`\`json\n${JSON.stringify(mismatch)}\n\`\`\``, options).reason, /acIds/)
  const outcome = nodeOutcomeOf({ node: { taskRole: 'draft-requirements', deliverable: 'report', reportSchema: 'method@1' },
    ticket: { status: 'closed', links: { report: { text: report } } }, run: {}, contract })
  assert.equal(outcome.state, 'succeeded')
  assert.deepEqual(outcome.outputs.acceptanceCriteria, criteria)
})

test('S2 method@1：reviewVerdictOf 四维评审严格校验与矛盾判定', () => {
  const contract = { acIds: ['AC-1', 'AC-2'] }
  const options = { schema: 'method@1', contract }
  const dims = () => ({
    architecture: { verdict: 'pass', findings: [] }, contract: { verdict: 'pass', findings: [] },
    ux: { verdict: 'pass', findings: [] }, dataEffects: { verdict: 'pass', findings: [] },
  })
  const base = { verdict: 'pass', dimensions: dims(), blocking: [], scenarios: ['AC-1', 'AC-2'], evidenceRefs: ['review.log'] }
  const report = value => `结论\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``
  assert.equal(reviewVerdictOf(report(base), options).verdict, 'pass')
  const missingDim = dims(); delete missingDim.ux
  const missing = reviewVerdictOf(report({ ...base, dimensions: missingDim }), options)
  assert.equal(missing.verdict, 'invalid')
  assert.match(missing.reason, /dimensions\.ux/)
  const badFindings = dims(); badFindings.contract.findings = 'nope'
  assert.match(reviewVerdictOf(report({ ...base, dimensions: badFindings }), options).reason, /contract\.findings/)
  assert.match(reviewVerdictOf(report({ ...base, scenarios: ['AC-1'] }), options).reason, /未覆盖/)
  assert.match(reviewVerdictOf(report({ ...base, scenarios: ['AC-1', 'AC-9'] }), options).reason, /契约外/)
  assert.match(reviewVerdictOf(report({ ...base, evidenceRefs: [] }), options).reason, /evidenceRefs/)
  const contradiction = reviewVerdictOf(report({ ...base, blocking: ['P1 缺陷'] }), options)
  assert.equal(contradiction.verdict, 'fail')
  assert.equal(contradiction.contradiction, true)
  const failedDim = dims(); failedDim.dataEffects = { verdict: 'fail', findings: ['事务边界丢失'] }
  const dimContradiction = reviewVerdictOf(report({ ...base, dimensions: failedDim }), options)
  assert.equal(dimContradiction.verdict, 'fail')
  assert.match(dimContradiction.blocking.join(' '), /事务边界丢失/)
  const failed = reviewVerdictOf(report({ ...base, verdict: 'fail', blocking: ['AC-2 未覆盖'] }), options)
  assert.equal(failed.verdict, 'fail')
  assert.match(failed.blocking.join(' '), /AC-2/)
  assert.equal(reviewVerdictOf(report({ ...base, verdict: 'maybe' }), options).verdict, 'invalid')
  assert.equal(reviewVerdictOf(report(base) + '\n说明', options).verdict, 'pass')
  assert.equal(reviewVerdictOf('```json\n{bad\n```\n  ```json Review\n' + JSON.stringify(base) + '\n  ```',
    options).verdict, 'pass')
  assert.equal(reviewVerdictOf('looks fine', options).verdict, 'invalid')
  assert.equal(roleReportProblemDetail('review-code', report(base), options).reason, '')
  assert.match(roleReportProblemDetail('review-code', report({ ...base, dimensions: missingDim }), options).reason, /dimensions\.ux/)
})

test('S2 method@1：nodeOutcomeOf 对 implement/review 缺项不判成功并走 report-invalid/复核失败路由', () => {
  const contract = { acIds: ['AC-1'] }
  const candidate = { id: 'cand_1', commit: 'a'.repeat(40), digest: 'd1' }
  const implementNode = { id: 'implement', taskRole: 'implement', deliverable: 'change', reportSchema: 'method@1' }
  const implementReport = { changes: ['x'], scenarioIds: ['AC-1'], redEvidence: ['red.log'],
    commands: [{ command: 'node --test', result: 'pass' }] }
  const badImpl = nodeOutcomeOf({ node: implementNode, contract,
    ticket: { id: 'impl', status: 'workflow-held', workflowHold: { candidate },
      links: { report: { text: '```json\n{"changes":["x"]}\n```' } } }, run: {} })
  assert.equal(badImpl.state, 'failed')
  assert.equal(badImpl.failureClass, 'environment')
  assert.equal(badImpl.code, 'report-invalid')
  assert.match(badImpl.reason, /scenarioIds/)
  const goodImpl = nodeOutcomeOf({ node: implementNode, contract,
    ticket: { id: 'impl', status: 'workflow-held', workflowHold: { candidate },
      links: { report: { text: '改动完成\n```json\n' + JSON.stringify(implementReport) + '\n```' } } }, run: {} })
  assert.equal(goodImpl.state, 'succeeded')
  const reviewNode = { id: 'review', taskRole: 'review-code', deliverable: 'report', reportSchema: 'method@1' }
  const dims = { architecture: { verdict: 'pass', findings: [] }, contract: { verdict: 'pass', findings: [] },
    ux: { verdict: 'pass', findings: [] }, dataEffects: { verdict: 'pass', findings: [] } }
  const goodReview = nodeOutcomeOf({ node: reviewNode, contract,
    ticket: { id: 'r', status: 'closed', workflow: { candidate },
      links: { report: { text: '```json\n' + JSON.stringify({ verdict: 'pass', dimensions: dims,
        scenarios: ['AC-1'], evidenceRefs: ['review.log'] }) + '\n```' } } }, run: {} })
  assert.equal(goodReview.state, 'succeeded')
  const missingDim = { ...dims }; delete missingDim.architecture
  const badReview = nodeOutcomeOf({ node: reviewNode, contract,
    ticket: { id: 'r', status: 'closed', workflow: { candidate },
      links: { report: { text: '```json\n' + JSON.stringify({ verdict: 'pass', dimensions: missingDim,
        scenarios: ['AC-1'], evidenceRefs: ['review.log'] }) + '\n```' } } }, run: {} })
  assert.equal(badReview.state, 'failed')
  assert.equal(badReview.failureClass, 'environment')
  assert.equal(badReview.code, 'report-invalid')
  assert.match(badReview.reason, /architecture/)
  const failReview = nodeOutcomeOf({ node: reviewNode, contract,
    ticket: { id: 'r', status: 'closed', workflow: { candidate },
      links: { report: { text: '```json\n' + JSON.stringify({ verdict: 'fail', dimensions: dims,
        blocking: ['AC-1 未验证'], scenarios: ['AC-1'], evidenceRefs: ['review.log'] }) + '\n```' } } }, run: {} })
  assert.equal(failReview.state, 'failed')
  assert.equal(failReview.failureClass, 'code-defect')
  assert.equal(failReview.code, 'review_failed')
})

test('UC-METHOD-RED：spec-v1 行为场景须被持久化 Red 覆盖，纯文档允许 redExemptReason', () => {
  const contract = { acIds: ['AC-1', 'AC-2', 'AC-3'],
    acs: [{ id: 'AC-1', kind: 'H' }, { id: 'AC-2', kind: 'E' }, { id: 'AC-3', kind: 'INV' }] }
  const candidate = { id: 'cand_red', commit: 'b'.repeat(40), digest: 'd2' }
  const node = { id: 'implement', taskRole: 'implement', deliverable: 'change', reportSchema: 'method@1' }
  const reportText = value => '实现完成\n```json\n' + JSON.stringify(value) + '\n```'
  const redRecord = (scenarioIds, extra = {}) => ({
    scenarioIds, command: 'node --test', exitCode: 1, artifact: 'reports/red.log',
    at: '2026-11-07T00:00:00.000Z', verifier: { kind: 'worker' },
    ref: 'run_1/red-1.json', sha256: 'c'.repeat(64), bytes: 123, ...extra,
  })
  const held = (report, run = {}) => ({ node, contract, specKind: 'spec-v1',
    ticket: { id: 'impl', status: 'workflow-held', workflowHold: { candidate }, links: { report: { text: report } } }, run })
  const report = { changes: ['x'], scenarioIds: ['AC-1'], redEvidence: ['run_1/red-1.json'],
    commands: [{ command: 'node --test', result: 'pass' }] }

  const covered = nodeOutcomeOf(held(reportText(report), { report: { red: [redRecord(['AC-1'])] } }))
  assert.equal(covered.state, 'succeeded')
  assert.equal(covered.outputs.redEvidence.length, 1)
  assert.deepEqual(covered.outputs.redEvidence[0].verifier, { kind: 'worker' })
  assert.equal(covered.outputs.redEvidence[0].ref, 'run_1/red-1.json')
  assert.equal(covered.outputs.redEvidence[0].sha256, 'c'.repeat(64))

  const uncovered = nodeOutcomeOf(held(reportText({ ...report, redExemptReason: '纯文档' }),
    { report: { red: [redRecord(['AC-2'])] } }))
  assert.equal(uncovered.state, 'failed')
  assert.equal(uncovered.failureClass, 'environment')
  assert.equal(uncovered.code, 'report-invalid')
  assert.match(uncovered.reason, /AC-1/)

  // JSON redEvidence 字符串、无持久化身份或冒充 program 的记录都不算 Red 证据。
  for (const red of [
    [],
    [redRecord(['AC-1'], { ref: undefined })],
    [redRecord(['AC-1'], { sha256: undefined })],
    [redRecord(['AC-1'], { verifier: { kind: 'program' } })],
  ]) {
    const outcome = nodeOutcomeOf(held(reportText(report), { report: { red } }))
    assert.equal(outcome.state, 'failed')
    assert.equal(outcome.code, 'report-invalid')
  }

  // 成功结算（DONE）路径与 workflow-held 走同一套校验。
  const done = nodeOutcomeOf({ node, contract, specKind: 'spec-v1',
    ticket: { id: 'impl', status: 'succeeded', workflowHold: { candidate }, links: { report: { text: reportText(report) } } },
    run: { report: { red: [redRecord(['AC-1'])] } } })
  assert.equal(done.state, 'succeeded')
  assert.equal(done.outputs.redEvidence.length, 1)

  // 没有可测行为场景：无 Red 时必须给 redExemptReason，给了即可通过；已有持久 Red 也可通过。
  const docContract = { acIds: ['AC-1'], acs: [{ id: 'AC-1' }] }
  const docReport = { changes: ['docs'], scenarioIds: ['AC-1'], redEvidence: ['无'], commands: [{ command: 'x', result: 'ok' }] }
  const noReason = nodeOutcomeOf({ node, contract: docContract, specKind: 'spec-v1',
    ticket: { id: 'impl', status: 'workflow-held', workflowHold: { candidate },
      links: { report: { text: reportText(docReport) } } }, run: {} })
  assert.equal(noReason.state, 'failed')
  assert.equal(noReason.code, 'report-invalid')
  const exempt = nodeOutcomeOf({ node, contract: docContract, specKind: 'spec-v1',
    ticket: { id: 'impl', status: 'workflow-held', workflowHold: { candidate },
      links: { report: { text: reportText({ ...docReport, redExemptReason: '纯文档变更，无行为场景' }) } } }, run: {} })
  assert.equal(exempt.state, 'succeeded')
  assert.deepEqual(exempt.outputs.redEvidence, [])
  const withRed = nodeOutcomeOf({ node, contract: docContract, specKind: 'spec-v1',
    ticket: { id: 'impl', status: 'workflow-held', workflowHold: { candidate },
      links: { report: { text: reportText(docReport) } } }, run: { report: { red: [redRecord(['AC-1'])] } } })
  assert.equal(withRed.state, 'succeeded')
  assert.equal(withRed.outputs.redEvidence.length, 1)

  // 旧模板（非 method@1）保持原输出，不要求 Red。
  const legacyNode = { id: 'implement', taskRole: 'implement', deliverable: 'change' }
  const legacy = nodeOutcomeOf({ node: legacyNode, contract, specKind: 'spec-v1',
    ticket: { id: 'impl', status: 'workflow-held', workflowHold: { candidate },
      links: { report: { text: 'done' } } }, run: {} })
  assert.equal(legacy.state, 'succeeded')
  assert.equal(legacy.outputs.redEvidence, undefined)
  assert.equal(legacy.outputs.candidate.id, 'cand_red')
})

function methodReviewReport({ verdict = 'pass', blocking = [], failed = [], missing = '' } = {}) {
  const dimensions = {}
  for (const name of ['architecture', 'contract', 'ux', 'dataEffects']) {
    dimensions[name] = name === failed[0]
      ? { verdict: 'fail', findings: [name === 'dataEffects' ? '事务边界丢失' : `${name} 缺陷`] }
      : { verdict: 'pass', findings: [] }
  }
  if (missing) delete dimensions[missing]
  return '复核结论\n```json\n' + JSON.stringify({
    verdict, dimensions, blocking, scenarios: ['AC-1'], evidenceRefs: ['review.log'],
  }) + '\n```'
}

async function forgeReviewAt(f, { candidate, reviewTicketId = 'tkt-review', target = candidate.commit } = {}) {
  await f.store.atomic(state => {
    for (const id of ['draft-requirements', 'confirm-contract', 'design-solution', 'design-solution', 'implement', 'gates']) {
      state.nodes.find(node => node.id === id).status = 'succeeded'
    }
    const implement = state.nodes.find(node => node.id === 'implement')
    implement.ticketId = 'tkt-impl'
    implement.outputDigest = candidate.digest
    implement.outputs = { candidate }
    const gates = state.nodes.find(node => node.id === 'gates')
    gates.outputDigest = candidate.digest
    gates.outputs = { candidate }
    Object.assign(state.nodes.find(node => node.id === 'review'),
      { status: 'dispatching', ticketId: reviewTicketId, attempt: 1 })
    state.contract = { ...state.contract, target, confirmedAt: '2026-01-01T00:00:00Z' }
    return state
  })
  await seedSucceededDigests(f)
  f.engine.state.tickets['tkt-impl'] = { id: 'tkt-impl', status: 'workflow-held',
    workflow: { goalId: 'g1', nodeId: 'implement' }, workflowHold: { candidate } }
}

test('S2 method@1：实施节点在 workflow-held 时从操作台账读取完整报告，不被摘要索引误判缺少 JSON', async () => {
  const f = await fixture({ templateVersion: 1 })
  try {
    const candidate = { id: 'cand_h', commit: 'a'.repeat(40), tree: 't'.repeat(40), baseSha: 'b'.repeat(40), digest: 'dh' }
    const implementReport = '实施完成\n```json\n' + JSON.stringify({ changes: '新增 AP 导入处理与测试',
      scenarioIds: ['AC-1'], redExemptReason: '骨架与接口', commands: 'mvn test' }) + '\n```'
    await f.store.atomic(state => {
      for (const id of ['draft-requirements', 'confirm-contract', 'design-solution', 'design-solution']) {
        state.nodes.find(node => node.id === id).status = 'succeeded'
      }
      Object.assign(state.nodes.find(node => node.id === 'implement'),
        { status: 'dispatching', attempt: 1, ticketId: 'tkt-impl' })
      state.contract = { ...state.contract, confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
    const seeded = f.store.ensureLoaded()
    const digests = inputDigestsOf({ nodes: seeded.nodes,
      contract: { ...seeded.contract, contractRevision: Number(f.goal.workflowRef?.contractRevision ?? seeded.revision) },
      revision: seeded.revision })
    await f.store.atomic(state => {
      for (const node of state.nodes) if (node.status === 'succeeded') node.inputDigest = digests[node.id]
      return state
    })
    const fullRun = { id: 'run-impl', ticketId: 'tkt-impl', status: 'gates-passed', stopReason: 'workflow-held',
      deliverableCheck: { ok: true }, candidate, worker: { backend: 'claude', text: implementReport } }
    // The live state document only keeps the thin index row (no worker text); the full report lives in operations.
    f.engine.state.runs.push({ id: 'run-impl', ticketId: 'tkt-impl', status: 'gates-passed',
      stopReason: 'workflow-held', worker: { backend: 'claude' }, candidate })
    f.engine.operations = { loaded: true, get: id => id === 'run-impl' ? fullRun : undefined }
    f.engine.state.tickets['tkt-impl'] = { id: 'tkt-impl', status: 'workflow-held', runId: 'run-impl',
      workflow: { goalId: 'g1', nodeId: 'implement', inputDigest: digests.implement,
        selection: { picked: 'ml-l3-dev' } },
      workflowHold: { runId: 'run-impl', candidate }, links: {} }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('no new attempt') }, execute: async () => {} } })
    const state = f.store.ensureLoaded()
    const implement = state.nodes.find(node => node.id === 'implement')
    assert.equal(implement.status, 'succeeded')
    assert.equal(implement.outputs?.candidate?.commit, candidate.commit)
    assert.equal(implement.lastError, null)
    // 交付节点是 program 且这里直接读得到冻结候选；不应被报告校验挡住。
    assert.equal(state.nodes.find(node => node.id === 'gates').status, 'succeeded')
  } finally { await f.cleanup() }
})

test('S2 method@1：四维评审 FAIL 经 advanceWorkflow 回到 implement 新一轮并保留上一候选（AC-METHOD-TEMPLATES-02）', async () => {
  const f = await fixture({ templateVersion: 1 })
  try {
    const candidate = { id: 'cand_f', commit: 'a'.repeat(40), tree: 't'.repeat(40),
      baseSha: 'b'.repeat(40), digest: 'df' }
    await forgeReviewAt(f, { candidate })
    f.engine.state.tickets['tkt-review'] = { id: 'tkt-review', status: 'closed',
      workflow: { goalId: 'g1', nodeId: 'review', candidate },
      links: { report: { text: methodReviewReport({ verdict: 'fail', blocking: ['事务边界丢失'],
        failed: ['dataEffects'] }) } } }
    const created = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-rework-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket, execute: async () => {} } })
    const state = f.store.ensureLoaded()
    const implement = state.nodes.find(node => node.id === 'implement')
    assert.equal(implement.status, 'dispatching')
    assert.equal(implement.iteration, 2, '代码缺陷开新一轮实施')
    assert.equal(implement.lastError?.class, 'code-defect')
    assert.equal(implement.lastError?.from, 'review')
    assert.match(String(implement.lastError?.reason), /独立复核未通过.*事务边界丢失/)
    assert.equal(state.nodes.find(node => node.id === 'review').status, 'pending')
    const persisted = state.nodes.find(node => node.id === 'review').outputs?.review
    assert.equal(persisted?.verdict, 'fail', '失败评审的结构化结论也要留在节点 outputs，供合规投影读取')
    assert.equal(persisted?.dimensions?.dataEffects?.verdict, 'fail')
    assert.deepEqual(persisted?.blocking, ['事务边界丢失'])
    assert.equal(state.nodes.find(node => node.id === 'gates').status, 'pending', '下游结论随返工失效')
    assert.equal(created.length, 1)
    assert.equal(implement.reworkItems[0].issue, '事务边界丢失')
    assert.match(created[0].workflow.brief, /返工清单.*事务边界丢失/)
    assert.equal(created[0].workflow.baseCandidate, candidate.commit, '返工从上一轮候选继续')
    assert.equal(created[0].workflow.node.taskRole, 'implement')
  } finally { await f.cleanup() }
})

test('S2 method@1：评审 JSON 缺维度/证据走环境等待，不推进实施或交付（AC-METHOD-TEMPLATES-02）', async () => {
  const f = await fixture({ templateVersion: 1 })
  try {
    const candidate = { id: 'cand_i', commit: 'c'.repeat(40), tree: 't'.repeat(40),
      baseSha: 'b'.repeat(40), digest: 'di' }
    await forgeReviewAt(f, { candidate })
    f.engine.state.tickets['tkt-review'] = { id: 'tkt-review', status: 'closed',
      workflow: { goalId: 'g1', nodeId: 'review', candidate },
      links: { report: { text: methodReviewReport({ missing: 'ux' }) } } }
    let created = 0
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { created += 1; throw new Error('缺字段时不能派新单') }, execute: async () => {} } })
    const state = f.store.ensureLoaded()
    const review = state.nodes.find(node => node.id === 'review')
    assert.equal(created, 0)
    assert.equal(review.status, 'waiting-external')
    assert.equal(review.lastError?.class, 'environment')
    assert.equal(review.lastError?.code, 'report-invalid')
    assert.equal(state.nodes.find(node => node.id === 'implement').status, 'succeeded')
    assert.equal(state.nodes.find(node => node.id === 'review').iteration, 1)
  } finally { await f.cleanup() }
})

test('S2 method@1：业务歧义经失败分类回到 draft-requirements 等人，而不是重开实施（AC-METHOD-TEMPLATES-02）', async () => {
  const f = await fixture({ templateVersion: 1 })
  try {
    const candidate = { id: 'cand_b', commit: 'd'.repeat(40), tree: 't'.repeat(40),
      baseSha: 'b'.repeat(40), digest: 'db' }
    await forgeReviewAt(f, { candidate })
    f.engine.state.tickets['tkt-review'] = { id: 'tkt-review', status: 'failed',
      workflow: { goalId: 'g1', nodeId: 'review', candidate } }
    f.engine.state.runs.push({ id: 'run-ba', ticketId: 'tkt-review', status: 'failed',
      errorCode: 'business-ambiguity', error: '两个业务选择互斥', startedAt: '2026-01-02T00:00:00Z' })
    let created = 0
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { created += 1; throw new Error('业务歧义不能直接派单') }, execute: async () => {} } })
    const state = f.store.ensureLoaded()
    const requirements = state.nodes.find(node => node.id === 'draft-requirements')
    assert.equal(created, 0)
    assert.equal(requirements.status, 'waiting-human')
    assert.equal(requirements.lastError?.class, 'business-ambiguity')
    assert.equal(requirements.lastError?.reason, '两个业务选择互斥')
    assert.equal(state.nodes.find(node => node.id === 'implement').status, 'succeeded')
    assert.equal(state.nodes.find(node => node.id === 'implement').iteration, 1)
  } finally { await f.cleanup() }
})

test('S2 method@1：评审通过后绑定被评审候选，候选变化后旧评审失效并重开（AC-METHOD-TEMPLATES-02）', async () => {
  const f = await fixture({ templateVersion: 1 })
  try {
    const c1 = '1'.repeat(40)
    const c2 = '2'.repeat(40)
    const candidate = { id: 'cand_c1', commit: c1, tree: 't'.repeat(40),
      baseSha: 'b'.repeat(40), digest: 'dc1' }
    const nextCandidate = { id: 'cand_c2', commit: c2, tree: 'u'.repeat(40),
      baseSha: 'b'.repeat(40), digest: 'dc2' }
    await forgeReviewAt(f, { candidate })
    const stateBefore = f.store.ensureLoaded()
    const reviewDigest = inputDigestsOf({ nodes: stateBefore.nodes,
      contract: { ...stateBefore.contract,
        contractRevision: Number(f.goal.workflowRef?.contractRevision ?? stateBefore.revision) },
      revision: stateBefore.revision }).review
    f.engine.state.tickets['tkt-review'] = { id: 'tkt-review', status: 'closed',
      workflow: { goalId: 'g1', nodeId: 'review', candidate, inputDigest: reviewDigest },
      links: { report: { text: methodReviewReport() } } }
    const created = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-review-${created.length + 2}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket, execute: async () => {} } })
    let state = f.store.ensureLoaded()
    const review = state.nodes.find(node => node.id === 'review')
    assert.equal(review.status, 'succeeded')
    assert.deepEqual(review.outputs.candidate, candidate, '评审结论绑定被评审候选')
    assert.equal(created.length, 0, '评测通过后不重开')
    // 闸门冻出新候选：旧评审只覆盖 C1，必须按新输入重开。
    await f.store.atomic(next => {
      next.nodes.find(node => node.id === 'implement').outputs = { candidate: nextCandidate }
      next.nodes.find(node => node.id === 'gates').outputs = { candidate: nextCandidate }
      next.nodes.find(node => node.id === 'gates').outputDigest = nextCandidate.digest
      next.contract = { ...next.contract, target: c2 }
      // 首轮推进可能已让下游 validate-acs 进入等待；先恢复 pending，避免等待节点掩盖重开的复核。
      next.nodes.find(node => node.id === 'validate-acs').status = 'pending'
      return next
    })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket, execute: async () => {} } })
    state = f.store.ensureLoaded()
    assert.equal(created.length, 1, '候选变化后旧评审失效并重开')
    assert.equal(state.nodes.find(node => node.id === 'review').status, 'dispatching')
    assert.equal(created[0].workflow.candidate.commit, c2)
  } finally { await f.cleanup() }
})

/** 前七个节点成功、实施工单停在给定 PR 上：pr-ready 只差读检查。 */
async function readyForPrReady(f, { ticketId = 'tkt-m', head }) {
  await f.store.atomic(state => {
    for (const node of state.nodes) {
      if (['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates', 'review', 'validate-acs', 'deliver'].includes(node.id)) {
        node.status = 'succeeded'
      }
    }
    state.nodes.find(n => n.id === 'implement').ticketId = ticketId
    state.contract = { ...state.contract, target: 'deadbeef', confirmedAt: '2026-01-01T00:00:00Z' }
    return state
  })
  await seedSucceededDigests(f)
  f.engine.state.tickets[ticketId] = { id: ticketId, status: 'ci-pending', workflow: {},
    links: { commit: head, branch: `feature/${ticketId}`, mergeRequest: { number: 7, sha: head } } }
}

function prReadyEngine(f, { allowMerge = true } = {}) {
  f.engine.readConfig = () => ({ tokens: { repoTokens: { r1: 'fixture-token' } }, config: { executor: { allowMerge },
    repos: [{ id: 'r1', gitlab: { project: 'owner/repo', baseUrl: 'https://github.com', targetBranch: 'develop' },
      workflow: { requiredCi: ['lint'] } }] } })
}

function greenPrClient(head, { merge } = {}) {
  const merges = []
  return { merges, client: {
    async getPullRequest() { return { number: 7, state: 'opened', sha: head, sourceBranch: 'feature/tkt-m', targetBranch: 'develop' } },
    async listCheckRuns() { return { runs: [{ name: 'lint', status: 'completed', conclusion: 'success' }], totalCount: 1, complete: true } },
    async getCombinedStatus() { return { state: 'success', statuses: [] } },
    async mergePullRequest(number, options) {
      merges.push({ number, ...options })
      if (merge) return merge(number, options)
      return { merged: true, sha: options.sha }
    },
  } }
}

test('pr-ready 缺仓库令牌时不调用 PR 客户端', async () => {
  const f = await fixture()
  try {
    await readyForPrReady(f, { head: 'a'.repeat(40) })
    prReadyEngine(f)
    const configured = f.engine.readConfig()
    f.engine.readConfig = () => ({ ...configured, tokens: { repoTokens: {} } })
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('no ticket') }, execute: async () => {},
        createGithubClient: () => { throw new Error('must not read PR') } } })
    assert.match(result.waiting, /仓库令牌缺失/)
    assert.equal(f.store.ensureLoaded().nodes.find(node => node.id === 'pr-ready').status, 'waiting-external')
  } finally { await f.cleanup() }
})

test('pr-ready 在 allowMerge 全开时合并刚核对过的 head，并以 merged 收口', async () => {
  const f = await fixture()
  try {
    const head = 'a'.repeat(40)
    await readyForPrReady(f, { head })
    prReadyEngine(f)
    const { merges, client } = greenPrClient(head)
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('no ticket') }, execute: async () => {},
        createGithubClient: () => client } })
    assert.equal(result.program, 'pr-ready', JSON.stringify(result))
    assert.deepEqual(merges, [{ number: 7, sha: head }])
    assert.equal(f.engine.state.tickets['tkt-m'].links.autoMerge.state, 'merged')
    const done = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store })
    assert.equal(done.completed, true)
    assert.equal(done.endpoint, 'merged')
    assert.equal(f.store.ensureLoaded().endpoint, 'merged')
  } finally { await f.cleanup() }
})

test('pr-ready 自动合并失败时退回外部等待，不伪造端点', async () => {
  const f = await fixture()
  try {
    const head = 'b'.repeat(40)
    await readyForPrReady(f, { head })
    prReadyEngine(f)
    const { client } = greenPrClient(head, { merge: async () => { throw new Error('GitHub 405: Pull Request is not mergeable') } })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('no ticket') }, execute: async () => {},
        createGithubClient: () => client } })
    const state = f.store.ensureLoaded()
    assert.equal(state.nodes.find(n => n.id === 'pr-ready').status, 'waiting-external')
    assert.ok(!state.endpoint, '合并失败的目标不能有终点')
    assert.ok(!f.engine.state.tickets['tkt-m'].links.autoMerge, '没合并成功就不能记账')
  } finally { await f.cleanup() }
})

test('pr-ready 合并冲突时把工单标成 merge-blocked 交给修复岗', async () => {
  const f = await fixture()
  try {
    const head = 'd'.repeat(40)
    await readyForPrReady(f, { head })
    prReadyEngine(f)
    const { client } = greenPrClient(head, { merge: async () => { throw new Error('405: Pull Request has merge conflicts') } })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('no ticket') }, execute: async () => {},
        createGithubClient: () => client } })
    const ticket = f.engine.state.tickets['tkt-m']
    assert.equal(ticket.status, 'merge-blocked')
    assert.equal(ticket.links.autoMerge.state, 'failed')
    assert.equal(ticket.links.autoMerge.reason, 'conflict')
    assert.ok(!f.store.ensureLoaded().endpoint, '冲突的目标不能有终点')
  } finally { await f.cleanup() }
})

test('人工已合并的 PR 直接以 merged 收口，不读检查也不要求开放', async () => {
  const f = await fixture()
  try {
    const head = 'c'.repeat(40)
    await readyForPrReady(f, { head })
    prReadyEngine(f, { allowMerge: false })
    const merges = []
    const client = { async getPullRequest() { return { number: 7, state: 'merged', sha: head, targetBranch: 'develop' } },
      async mergePullRequest() { merges.push(1); return { merged: true } } }
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('no ticket') }, execute: async () => {},
        createGithubClient: () => client } })
    assert.equal(result.program, 'pr-ready', JSON.stringify(result))
    assert.deepEqual(merges, [], '已合并的 PR 不再发合并请求')
    const done = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store })
    assert.equal(done.endpoint, 'merged')
  } finally { await f.cleanup() }
})

test('建单失败时节点写入双语 lastError（node-dispatch-failed）', async () => {
  const f = await fixture()
  try {
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('gitlab 502') }, execute: async () => {} } })
    assert.equal(result.failed, 'ticket-create')
    const node = f.store.ensureLoaded().nodes.find(entry => entry.id === 'draft-requirements')
    assert.equal(node.status, 'failed')
    assert.deepEqual(node.lastError?.reasonI18n,
      { code: 'workflow.node-dispatch-failed', values: { error: 'gitlab 502' } })
  } finally { await f.cleanup() }
})

test('在途节点的工单丢失时回退 pending 并写双语 lastError（node-ticket-lost）', async () => {
  const f = await fixture({ template: 'validation-only' })
  try {
    await f.store.patchNode('verify-acs', { status: 'dispatching', ticketId: 'tkt-missing' })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: {} })
    const node = f.store.ensureLoaded().nodes.find(entry => entry.id === 'verify-acs')
    assert.equal(node.status, 'pending')
    assert.deepEqual(node.lastError,
      { class: 'environment', reason: '节点工单丢失', reasonI18n: { code: 'workflow.node-ticket-lost' } })
  } finally { await f.cleanup() }
})

test('AC-COLLAB-GOAL-EXEC-01：活跃协同按岗位实例派单并写入工单关联，缺实例时等待改派', async () => {
  const makeCollab = async instances => {
    const f = await fixture()
    const view = { id: 'C-1', status: 'active', currentPlanId: 'P-1', plans: [{ id: 'P-1',
      tasks: [{ id: 'PT-1', title: '调查现状', roleId: 'role-builtin-investigator', status: 'ready' }] }] }
    const updates = [], actions = []
    f.engine.readConfig = () => ({ exists: true, config: { repos: [{ id: 'r1', repo: '/tmp/r1',
      workflow: { execution:{profiles:{default:{backend:'dsh'}},bindings:{},assistance:{mode:'on-demand',roles:[]}} } }] } })
    f.engine.coordination = {
      activeForGoal: id => (id === 'g1' ? { id: 'C-1', status: 'active' } : null),
      collaborationView: () => view,
      updateTask: async (...args) => { updates.push(args); return {} },
      recordBudgetUsage: async () => ({}),
    }
    f.engine.roles = {
      rolesView: () => ({ roles: builtinRoles() }),
      allInstances: () => instances,
      instanceAction: async (instanceId, action, payload) => {
        actions.push([instanceId, action, payload])
        return { id: instanceId, tasks: [{ id: 'IT-1', idempotencyKey: payload.idempotencyKey,
          ticketId: payload.ticketId }] }
      },
    }
    return { f, updates, actions, view }
  }
  const linked = await makeCollab([{ id: 'A-1', name: '调查员', roleId: 'role-builtin-investigator', roleVersion: 3,
    roleStatus: 'active',
    effectiveBrief: builtinRoles().find(role => role.id === 'role-builtin-investigator').versions[0].content,
    status: 'idle', scope: { collaborationId: 'C-1', goalId: 'g1' } }])
  try {
    const { f } = linked
    let creates = 0
    const executed = []
    const createTicket = async ({ engine, workflow }) => {
      creates += 1
      const ticket = { id: `tkt-${creates}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      return ticket
    }
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket, execute: async ticket => { executed.push(ticket.id) } } })
    assert.equal(result.nodeId, 'draft-requirements')
    assert.deepEqual(executed, ['tkt-1'])
    const ticket = f.engine.state.tickets['tkt-1']
    assert.ok(ticket.workflowBrief)
    assert.equal(ticket.workflowHold, false)
    assert.equal(ticket.collaboration.collaborationId, 'C-1')
    assert.equal(ticket.collaboration.planId, 'P-1')
    assert.equal(ticket.collaboration.taskId, 'PT-1')
    assert.equal(ticket.collaboration.instanceId, 'A-1')
    assert.equal(ticket.collaboration.roleId, 'role-builtin-investigator')
    assert.equal(ticket.collaboration.roleVersion, 3)
    assert.equal(ticket.collaboration.instanceTaskId, 'IT-1')
    assert.equal(ticket.collaboration.nodeId, 'draft-requirements')
    assert.ok(linked.actions.some(([, action, payload]) => action === 'task.add'
      && payload.idempotencyKey === 'workflow:C-1:P-1:PT-1:task' && payload.ticketId === 'tkt-1'))
    assert.ok(linked.updates.some(([, taskId, patch]) => taskId === 'PT-1'
      && patch.ticketId === 'tkt-1' && patch.nodeId === 'draft-requirements' && patch.instanceId === 'A-1'))
    // 同一节点在途时再次推进不重复建单。
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket, execute: async ticket => { executed.push(ticket.id) } } })
    assert.equal(creates, 1)
    assert.deepEqual(executed, ['tkt-1'])
  } finally { await linked.f.cleanup() }

  const blocked = await makeCollab([])
  try {
    const { f } = blocked
    let creates = 0
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { creates += 1; return { id: 'nope', status: 'queued' } },
        execute: async () => {} } })
    assert.equal(result.waiting, 'collab-instance')
    assert.match(result.waitingReason, /没有可用实例/)
    assert.equal(creates, 0)
    const node = f.store.ensureLoaded().nodes.find(item => item.id === 'draft-requirements')
    assert.equal(node.status, 'waiting-external')
    assert.match(node.lastError.reason, /没有可用实例/)
  } finally { await blocked.f.cleanup() }
})

test('GitLab change: ci-passed reads current MR jobs and ends at pr-ready', async () => {
  const f = await fixture()
  try {
    const head = 'a'.repeat(40)
    await readyForPrReady(f, { head })
    const ticket = f.engine.state.tickets['tkt-m']
    ticket.status = 'ci-passed'
    ticket.links.mergeRequest.iid = 7
    f.engine.readConfig = () => ({ config: { repos: [{ id: 'r1', gitlab: { baseUrl: 'https://gitlab.example',
      targetBranch: 'dev' }, workflow: { requiredCi: ['lint'] } }] } })
    const client = {
      getMergeRequest: async () => ({ iid: 7, state: 'opened', sha: head, sourceBranch: 'feature/tkt-m', targetBranch: 'dev' }),
      listMergeRequestPipelines: async () => [{ id: 123, sha: head, status: 'success' }],
      listPipelineJobs: async () => ({ jobs: [{ name: 'lint', status: 'success' }] }),
    }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createGitlabClient: () => client } })
    const done = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store })
    assert.equal(done.endpoint, 'pr-ready')
  } finally { await f.cleanup() }
})

test('workflow brief uses the same frozen AC list as validation on persisted contracts', () => {
  const text = workflowBrief({ goal: { id: 'G-ap' },
    node: { id: 'draft-requirements', taskRole: 'draft-requirements', reportSchema: 'method@1' },
    contract: { acIds: ['AC-OLD-001'], acs: [{id: 'AC-IMPORT-002', title: '装配'}, {id: 'AC-IMPORT-006', title: '权限'}] } })
  assert.match(text, /验收项：AC-IMPORT-002、AC-IMPORT-006/)
  assert.ok(text.includes('["AC-IMPORT-002","AC-IMPORT-006"]'))
  assert.ok(!text.includes('AC-OLD-001'))
})

test('P0 pool full keeps the node pending without reserving or creating a ticket, then dispatches on the next tick', async t => {
  const f = await fixture()
  try {
    f.engine.readConfig = () => ({ exists: true, config: { executor: { maxConcurrent: 1 } }, tokens: {} })
    await f.store.atomic(state => {
      state.budget.reservations = [{ id: 'occupied', nodeId: 'other', kind: 'worker', state: 'reserved',
        tokens: 0, at: new Date().toISOString() }]
      state.budget.agentRuns = 1
      return state
    })
    const executed = []
    const createTicket = async ({ engine, workflow }) => {
      const ticket = { id: `tkt-${executed.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      return ticket
    }
    const blocked = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket, execute: async ticket => { executed.push(ticket.id) } } })
    assert.equal(blocked.waiting, 'pool-full')
    assert.deepEqual(executed, [])
    const state = f.store.ensureLoaded()
    const node = state.nodes.find(entry => entry.id === 'draft-requirements')
    assert.equal(node.status, 'pending')
    assert.equal(node.lastError.reasonI18n.code, 'workflow.pool-full')
    assert.equal(state.intentions.length, 1)
    assert.equal(state.intentions[0].ticketId, null)
    assert.equal(Object.keys(f.engine.state.tickets).length, 0)
    await f.store.settleAttempt('occupied', 'consumed', 1)
    const next = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket, execute: async ticket => { executed.push(ticket.id) } } })
    assert.equal(next.nodeId, 'draft-requirements')
    assert.deepEqual(executed, ['tkt-1'])
  } finally { await f.cleanup() }
})

test('D-05：reworkPatch 重置待命节点时清除上一轮摘要与 summaryI18n', () => {
  const nodes = [
    { id: 'draft-requirements', taskRole: 'draft-requirements', status: 'succeeded', summary: '旧需求' },
    { id: 'implement', taskRole: 'implement', status: 'succeeded', summary: '上一轮实现摘要', assistance:{checkpoint:{tree:'old'}}, summaryI18n: { code: 'old' } },
    { id: 'gates', taskRole: 'gates', status: 'succeeded', summary: '旧闸门' },
    { id: 'review', taskRole: 'review-code', status: 'dispatching', summary: '旧复核', summaryI18n: { code: 'old-review' } },
  ]
  const defect = reworkPatch(nodes, nodes[3], 'code-defect', 'gates 红')
  assert.ok(defect.length >= 2)
  assert.equal(defect[0].patch.assistance,null)
  assert.equal(defect[0].patch.previousAssistance.at(-1).checkpoint.tree,'old')
  for (const entry of defect) {
    assert.equal(entry.patch.summary, '', `${entry.id} summary cleared`)
    assert.equal(entry.patch.summaryI18n, null, `${entry.id} summaryI18n cleared`)
  }
})

test('change@5 UAT, rework and review briefs isolate each role and disclose only the UAT evidence destination to the tester', () => {
  const contract = { localUatPlanned: true, localRun: { evidenceDir: '/tmp/isolated-uat-evidence' },
    reworkItems: [{ index: 1, issue: 'check transaction boundary' }] }
  const brief = taskRole => workflowBrief({ goal: {}, node: { taskRole }, contract })
  assert.match(brief('local-uat'), /isolated-uat-evidence.*禁止申请账号/)
  assert.doesNotMatch(brief('review-code'), /isolated-uat-evidence/)
  assert.match(brief('review-code'), /复核后独立执行/)
  assert.match(brief('review-code'), /check transaction boundary/)
  assert.match(brief('implement'), /check transaction boundary/)
})

test('change@5 refuses missing evidence before importing UAT and stops only its own service', async t => {
  const f = await fixture({ localUat: true })
  t.after(f.cleanup)
  const store = f.store
  const dir = await mkdtemp(join(tmpdir(), 'workflow-owned-uat-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const scripts = join(dir, 'scripts')
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const freePort = () => new Promise(resolve => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)) })
  })
  await mkdir(scripts)
  const script = join(scripts, 'dev.sh')
  await writeFile(script, `#!/bin/bash\nnode -e 'const http=require("http"); for (const p of [Number(process.env.SERVER_PORT),Number(process.env.FRONTEND_PORT)]) http.createServer((q,r)=>{r.end("ok")}).listen(p,"127.0.0.1")'\n`)
  git(dir, 'init', '-q')
  git(dir, 'add', 'scripts/dev.sh')
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'fixture')
  const candidate = { commit: git(dir, 'rev-parse', 'HEAD'), tree: git(dir, 'rev-parse', 'HEAD^{tree}') }
  const backendPort = await freePort()
  const frontendPort = await freePort()

  Object.assign(candidate, { id: 'cand_uat', digest: 'digest', baseSha: 'base' })
  const run = await startLocalUat({ store, worktree: dir, candidate, environment: 'uat', acDigest: 'spec', service:{start:['bash','scripts/dev.sh'],port:backendPort,frontendPort} })
  try {
    await forgeReviewAt(f, { candidate })
    await store.atomic(state => {
      Object.assign(state.contract, buildContract({ specDigest: 'spec', acs: [{ id: 'AC-UAT-001', evidence: 'UAT', title: 'check' }] }),
        { environment: 'uat', target: candidate.commit })
      Object.assign(state.nodes.find(n => n.id === 'review'), { status: 'succeeded', outputDigest: 'review' })
      Object.assign(state.nodes.find(n => n.id === 'start-local-uat'), { status: 'succeeded', outputDigest: 'ready', outputs: { localRun: run } })
      Object.assign(state.nodes.find(n => n.id === 'local-uat'), { status: 'dispatching', attempt: 1, ticketId: 'uat-ticket' })
    })
    await seedSucceededDigests(f)
    const acs = [{ acId: 'AC-UAT-001', result: 'passed', operations: 'test', observed: 'ok', evidenceRefs: ['missing.txt'] }]
    f.engine.state.tickets['uat-ticket'] = { id: 'uat-ticket', status: 'closed',
      workflow: { goalId: 'g1', nodeId: 'local-uat', candidate },
      links: { report: { text: '```json\n' + JSON.stringify({ acs }) + '\n```' } } }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store })
    const node = store.ensureLoaded().nodes.find(n => n.id === 'local-uat')
    assert.match(node.lastError?.reason ?? node.status, /证据归档失败/)
    assert.equal(node.status, 'waiting-human')
    assert.equal(JSON.parse(await readFile(join(store.dir, 'local-uat.json'), 'utf8')).exitConfirmed, true)
  } finally { await stopLocalUat(store) }
})

test('rework releases implicit Bot choices while preserving explicit operator assignments', () => {
  const auto = { id: 'implement', taskRole: 'implement', botId: 'x', executorSelection: { picked: 'x', nodeSource: 'collab-instance' } }
  const manual = { id: 'review', taskRole: 'review-code', status: 'failed', botId: 'y', executorSelection: { picked: 'y', nodeSource: 'node' } }
  const patches = reworkPatch([auto, manual], manual, 'code-defect', 'fix')
  assert.equal(({ ...auto, ...patches[0].patch }).botId, null)
  assert.equal(({ ...manual, ...patches[1].patch }).botId, 'y')
  assert.equal(patches[1].patch.executorSelection, null)
})

test('change@5 cannot fall back to the implementation tree without a configured repository', async t => {
  const f = await fixture({ localUat: true })
  t.after(f.cleanup)
  const candidate = { id: 'candidate', commit: 'commit', tree: 'tree', digest: 'digest', baseSha: 'base' }
  await forgeReviewAt(f, { candidate })
  await f.store.atomic(state => {
    Object.assign(state.nodes.find(n => n.id === 'review'), { status: 'succeeded', outputDigest: 'review' })
  })
  await seedSucceededDigests(f)
  await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store })
  const start = f.store.ensureLoaded().nodes.find(n => n.id === 'start-local-uat')
  assert.match(start.lastError?.reason ?? start.status, /主仓库绝对路径/)
  assert.equal(start.status, 'waiting-human')
})

test('profile dispatch persists one agent identity without any coordination or worker bot',async t=>{
  const f=await fixture({localUat:true})
  t.after(f.cleanup)
  const {RoleStore}=await import('./roles.js')
  f.engine.roles=new RoleStore({stateDir:f.dir})
  await f.engine.roles.load()
  f.engine.readConfig=()=>({config:{repos:[{id:'r1',repo:f.dir,workflow:{enabled:true,template:'change',
    execution:{profiles:{default:{backend:'dsh'}},bindings:{}},coordination:{enabled:false}}}]}})
  const calls=[]
  const result=await advanceWorkflow({engine:f.engine,goal:f.goal,store:f.store,deps:{
    createTicket:async({engine,workflow})=>engine.state.tickets.profile={id:'profile',goalId:'g1',workflow,status:'queued',links:{}},
    execute:async ticket=>{calls.push(ticket.id)}
  }})
  assert.deepEqual(calls,['profile'],JSON.stringify(result))
  const ticket=f.engine.state.tickets.profile
  const node=f.store.ensureLoaded().nodes.find(n=>n.id===result.nodeId)
  assert.equal(ticket.workflow.execution.backend,'dsh')
  assert.ok(ticket.instanceId)
  assert.equal(ticket.instanceId,node.assignedInstanceId)
  assert.equal(ticket.roleId,node.roleId)
  assert.equal(ticket.workflow.node.assignedInstanceId,ticket.instanceId)
})

for(const repair of [false,true]) test('L1 resumes same instance with evidence, repair='+repair,async t=>{
  const f=await fixture({templateVersion:1})
  t.after(f.cleanup)
  const {RoleStore}=await import('./roles.js')
  f.engine.roles=new RoleStore({stateDir:f.dir})
  await f.engine.roles.load()
  f.goal.autonomy={enabled:true}
  const roles=['role-builtin-investigator']
  f.engine.readConfig=()=>({config:{repos:[{id:'r1',repo:f.dir,workflow:{enabled:true,template:'change',
    execution:{profiles:{default:{backend:'claude'}},bindings:{},assistance:{mode:'specialist',roles,timeoutMinutes:5}},coordination:{enabled:false}}}]}})
  const calls=[]
  const advance=()=>advanceWorkflow({engine:f.engine,goal:f.goal,store:f.store,deps:{
    createTicket:async({engine,workflow})=>{
      const id='tkt-'+(calls.length+1)
      return engine.state.tickets[id]={id,goalId:'g1',workflow,status:'queued',links:{}}
    },execute:async ticket=>{calls.push(ticket)}
  }})
  const close=(ticket,stopReason)=>{
    ticket.status='closed'
    ticket.runId='run-'+ticket.id
    f.engine.state.runs.push({id:ticket.runId,ticketId:ticket.id,status:'closed',usage:{totalTokens:10},stopReason})
  }
  await advance()
  assert.equal(calls[0].workflow.allowHelp,true)
  calls[0].helpRequest={requestedLevel:'L1',problem:'AP',reason:'missing info',attempted:['docs'],requiredRoles:roles,
    expectedOutput:'evidence',blocking:true,requestedCapabilities:['repository.read']}
  close(calls[0],'request_assistance')
  const a=await advance()
  assert.equal(a.waiting,'assistance-request',JSON.stringify(a))
  assert.equal(f.store.ensureLoaded().budget.reservations[0].state,'consumed')
  const b=await advance()
  assert.equal(calls.length,2,JSON.stringify([b,f.store.ensureLoaded().nodes.map(n=>n.lastError)]))
  assert.equal(calls[1].workflow.taskRole,'specialist')
  assert.notEqual(calls[1].instanceId,calls[0].instanceId)
  await advance()
  assert.equal(calls.length,2)
  if(repair){
    calls[1].links.report={text:'missing evidence'}
    close(calls[1],'report_delivered')
    await advance()
    assert.equal(calls.length,3,JSON.stringify(f.store.ensureLoaded().nodes.map(n=>n.lastError)))
    assert.match(calls[2].workflow.brief,/上次回复/)
  }
  calls.at(-1).links.report={text:JSON.stringify({answer:'found',evidenceRefs:['doc.md:12']})}
  close(calls.at(-1),'report_delivered')
  const c=await advance()
  assert.equal(calls.length,3+Number(repair),JSON.stringify([c,f.store.ensureLoaded().nodes.map(n=>n.lastError)]))
  assert.equal(calls.at(-1).instanceId,calls[0].instanceId)
  assert.match(calls.at(-1).workflow.brief,/doc.md:12/)
  assert.equal(calls.at(-1).workflow.allowHelp,true)
  calls.at(-1).helpRequest=calls[0].helpRequest
  close(calls.at(-1),'request_assistance')
  await advance()
  await advance()
  assert.equal(calls.length,4+Number(repair))
  assert.equal(calls.filter(t=>t.workflow.taskRole==='specialist').length,1+Number(repair))
  assert.equal(calls.at(-1).workflow.allowHelp,undefined)
})

test('pure acceptance has no delivery path and cannot inherit a deployment endpoint', () => {
  const nodes = templateOf('acceptance-only').nodes.map(node => ({ ...node, status: 'succeeded' }))
  assert.deepEqual(nodes.map(node => node.id), ['confirm-contract', 'plan-freeze', 'verify-readonly', 'review-evidence', 'validate-acs'])
  assert.equal(workflowEndpointOf(nodes, { status: 'deployed' }), 'completed')
})

test('declarative read-only service binds the candidate and releases Host resources on stop', async t => {
  const f = await fixture({ localUat: true })
  t.after(f.cleanup)
  const requests = []
  const candidate = { id:'candidate', commit:'b'.repeat(40), tree:'c'.repeat(40), digest:'digest', baseSha:'base' }
  const http = await import('node:http')
  const server = http.createServer((req,res) => {
    requests.push([req.method,req.url,req.headers.authorization,req.headers.cookie])
    res.end(candidate.commit)
  })
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  t.after(() => server.close())
  const service = {origin:'http://127.0.0.1:'+server.address().port,health:'/ready',versionPath:'/version'}
  f.engine.readConfig = () => ({config:{repos:[{id:'r1',repo:f.dir,workflow:{execution:{service}}}]}})
  f.goal.uatPermissions = {enabled:true,environment:'test',acIds:['AC-1'],allowedActions:['read-only-verification'],testDataRef:'fixture'}
  await forgeReviewAt(f,{candidate})
  await f.store.atomic(state => {
    Object.assign(state.contract,{environment:'test',acs:[{id:'AC-1',evidence:'UAT'}]})
    Object.assign(state.nodes.find(n=>n.id==='review'),{status:'succeeded',outputDigest:'review'})
  })
  await seedSucceededDigests(f)
  await advanceWorkflow({engine:f.engine,goal:f.goal,store:f.store})
  const start = f.store.ensureLoaded().nodes.find(n=>n.id==='start-local-uat')
  assert.equal(start.status,'succeeded',JSON.stringify(start.lastError))
  assert.equal(start.outputs.candidateCommit,candidate.commit)
  assert.ok(start.outputs.authorizationId)
  assert.deepEqual(requests,[['GET','/version',undefined,undefined]])
  f.goal.stopped = true
  await advanceWorkflow({engine:f.engine,goal:f.goal,store:f.store})
  assert.equal(f.store.ensureLoaded().status,'stopped')
  const release = await acquireResources(f.dir,start.outputs.leaseKeys,'another','another-nonce')
  await release()
})

async function temporaryService(t) {
  const f=await fixture({localUat:true})
  f.goal.workflowRef.localUat=true; t.after(f.cleanup)
  const {loadLedger}=await import('./change-ledger.js')
  const {ownedResources}=await import('./resource-lease.js')
  const {GoalStore}=await import('./goals.js')
  const http=await import('node:http')
  const candidate={id:'C1',commit:'a'.repeat(40),tree:'b'.repeat(40),digest:'d',baseSha:'base'}
  const controls={lost:false,unavailable:false,denyUndo:false,afterWrite:()=>{}}
  const writes=[]
  const data=new Map()
  const ledger=()=>loadLedger(f.dir,f.goal.id)
  const leases=()=>ownedResources(f.dir,f.goal.id)
  const server=http.createServer(async(req,res)=>{
    if(req.url==='/version')return res.end(candidate.commit)
    const row=data.get(req.url)
    if(!row){res.writeHead(404);return res.end()}
    if(req.method==='PUT'){
      let value=''
      for await(const chunk of req)value+=chunk
      const key=req.headers['idempotency-key']
      const persisted=(await ledger()).rows.find(r=>r.path===req.url)
      assert.equal(value==='off'?persisted.undo:persisted.key,key)
      assert.equal(persisted.state,value==='off'?'restoring':'intent')
      if(req.headers['if-match']!==row.tag || (controls.denyUndo&&value==='off')){
        res.writeHead(412);return res.end()
      }
      writes.push({path:req.url,key,value})
      Object.assign(row,{value,key,tag:'"v'+writes.length+'"'})
      controls.afterWrite(row)
      if(controls.lost)return res.destroy()
    }
    if(controls.unavailable){res.writeHead(503);return res.end()}
    res.setHeader('etag',row.tag)
    if(row.key)res.setHeader('idempotency-key',row.key)
    res.end(row.value)
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  const service={origin:'http://127.0.0.1:'+server.address().port,health:'/ready',versionPath:'/version'}
  f.engine.readConfig=()=>({config:{repos:[{id:'r1',repo:f.dir,workflow:{execution:{service}}}]}})
  await forgeReviewAt(f,{candidate})
  await f.store.atomic(state=>{
    Object.assign(state.contract,{revision:1,environment:'test',acs:[{id:'AC-1',evidence:'UAT'}]})
    Object.assign(state.nodes.find(n=>n.id==='review'),{status:'succeeded',outputDigest:'review'})
  })
  await seedSucceededDigests(f)
  const operations=Array.from({length:5},(_,i)=>({path:'/objects/'+i,action:'op'+i,phase:i?'execute':'prepare',value:'on'}))
  for(const op of operations)data.set(op.path,{value:'off',tag:'"v0"'})
  const permissions={enabled:true,environment:'test',acIds:['AC-1'],allowedActions:['temporary-change'],testDataRef:'fixture',
    plans:[{id:'alpha',operations:operations.slice(0,3)},{id:'beta',operations:[operations[0],...operations.slice(3)]}]}
  const grant=()=>GoalStore.prototype.setUatPermissions.call({engine:f.engine,workflowFor:async()=>f.store,
    atomic:async mutate=>mutate({goals:[f.goal]})},f.goal,{expectedRevision:1,expectedTarget:candidate.commit,permissions})
  await grant()
  return {...f,controls,writes,data,ledger,leases,grant,advance:()=>advanceWorkflow(f),
    start:()=>f.store.ensureLoaded().nodes.find(n=>n.id==='start-local-uat')}
}

test('temporary UAT: two plans, five writes, ten originals, lost receipts and exactly one shared undo',async t=>{
  const f=await temporaryService(t)
  f.controls.lost=true
  await f.advance()
  assert.equal(f.start().status,'succeeded',JSON.stringify(f.start().lastError))
  assert.equal(f.start().outputs.changeEvidence.length,10)
  assert.equal(f.writes.length,5)
  assert.ok((await f.ledger()).rows.every(r=>r.observed.key===r.key && r.uncertain))
  await assert.rejects(f.store.setStatus('completed'),/变更台账/)
  f.goal.stopped=true
  await f.advance()
  assert.equal(f.store.ensureLoaded().status,'stopped')
  assert.deepEqual(f.writes.slice(5).map(r=>r.path),f.writes.slice(0,5).map(r=>r.path).reverse())
  assert.ok((await f.ledger()).rows.every(r=>r.state==='restored'&&r.undoUncertain))
  assert.deepEqual(await f.leases(),[])
})

test('temporary UAT: cancellation during preparation prevents all following writes',async t=>{
  const f=await temporaryService(t)
  f.controls.afterWrite=()=>{f.goal.stopped=true}
  await f.advance()
  await f.advance()
  assert.deepEqual(f.writes.map(w=>w.value),['on','off'])
  assert.equal(f.store.ensureLoaded().status,'stopped')
  assert.deepEqual(await f.leases(),[])
})

test('temporary UAT: failed read after write and restart reconcile without replay',async t=>{
  const f=await temporaryService(t)
  f.controls.afterWrite=()=>{f.controls.unavailable=true}
  await f.advance()
  assert.equal(f.writes.length,1)
  assert.equal((await f.ledger()).phase,'recovering')
  assert.ok((await f.leases()).length)
  f.controls.unavailable=false
  f.controls.afterWrite=()=>{}
  await advanceWorkflow({...f,engine:{...f.engine}})
  assert.deepEqual(f.writes.map(w=>w.value),['on','off'])
  assert.deepEqual(await f.leases(),[])
})

test('temporary UAT: external changes block terminal state without overwriting a newer version',async t=>{
  const f=await temporaryService(t)
  await f.advance()
  Object.assign(f.data.get('/objects/2'),{tag:'"outside"',value:'outside',key:'outside'})
  f.goal.stopped=true
  assert.equal((await f.advance()).blocked,'recovery-pending')
  assert.equal(f.data.get('/objects/2').value,'outside')
  assert.equal((await f.ledger()).rows[2].state,'conflict')
  const {workflowRecoveryView,retryWorkflowRecovery}=await import('./workflow-changes.js')
  const view=await workflowRecoveryView(f.dir,f.goal.id)
  assert.equal(view.conflicts,1)
  await assert.rejects(retryWorkflowRecovery(f.dir,f.goal.id,'stale'),/刷新/)
  assert.equal(await retryWorkflowRecovery(f.dir,f.goal.id,view.snapshot),false)
  assert.equal(f.data.get('/objects/2').value,'outside')
  assert.ok((await f.leases()).length)
  await assert.rejects(f.store.setStatus('stopped'),/变更台账/)
  await f.advance()
  assert.equal(f.writes.length,9)
})

test('temporary UAT: failed undo retains leases, retry restores only unsettled rows',async t=>{
  const f=await temporaryService(t)
  await f.advance()
  f.controls.denyUndo=true
  f.goal.stopped=true
  assert.equal((await f.advance()).blocked,'recovery-pending')
  const undo=(await f.ledger()).rows.map(r=>r.undo)
  f.controls.denyUndo=false
  const {workflowRecoveryView,retryWorkflowRecovery}=await import('./workflow-changes.js')
  const view=await workflowRecoveryView(f.dir,f.goal.id)
  assert.equal(await retryWorkflowRecovery(f.dir,f.goal.id,view.snapshot),true)
  assert.equal(await workflowRecoveryView(f.dir,f.goal.id),null)
  await f.advance()
  assert.deepEqual(f.writes.slice(5).map(w=>w.key),undo.reverse())
  assert.deepEqual(await f.leases(),[])
})

test('temporary UAT: real process exit after PUT before receipt recovers from the durable intent',async t=>{
  const f=await temporaryService(t)
  const {spawn}=await import('node:child_process')
  const {once}=await import('node:events')
  await f.store.release()
  const script=`
    import { WorkflowStore } from './lib/live/workflow-store.js'
    import { advanceWorkflow } from './lib/live/workflow-run.js'
    const {root,goal,config,state}=JSON.parse(process.argv[1])
    const store=new WorkflowStore({stateDir:root,goalId:goal.id})
    await store.load()
    await store.claim('crash-test')
    await advanceWorkflow({engine:{stateDir:root,state,readConfig:()=>config},goal,store})
  `
  const worker=spawn(process.execPath,['--input-type=module','-e',script,JSON.stringify({
    root:f.dir,goal:f.goal,config:f.engine.readConfig(),state:f.engine.state
  })],{cwd:new URL('../../',import.meta.url),stdio:['ignore','ignore','pipe']})
  let errors=''
  worker.stderr.on('data',chunk=>{errors+=chunk})
  f.controls.afterWrite=()=>worker.kill('SIGKILL')
  const [code,signal]=await once(worker,'exit')
  assert.equal(signal,'SIGKILL',errors+' exit '+code)
  f.controls.afterWrite=()=>{}
  assert.equal((await f.ledger()).rows[0].state,'intent')
  const store=new WorkflowStore({stateDir:f.dir,goalId:f.goal.id})
  await store.load()
  await store.claim('restarted')
  t.after(()=>store.close())
  f.goal.stopped=true
  await advanceWorkflow({...f,store})
  assert.equal(store.ensureLoaded().status,'stopped')
  assert.deepEqual(f.writes.map(w=>w.value),['on','off'])
  assert.deepEqual(await f.leases(),[])
})

test('temporary UAT: expired verification rolls back without rerunning a confirmed operation',async t=>{
  const f=await temporaryService(t)
  await f.advance()
  const now=Date.now
  try {
    Date.now=()=>now()+16*60_000
    const result=await f.advance()
    assert.equal(result.blocked,'recovery-pending')
  } finally { Date.now=now }
  assert.equal(f.writes.length,10)
  assert.deepEqual(await f.leases(),[])
  await f.advance()
  assert.equal(f.writes.length,10)
})

test('temporary UAT: missing report triggers recovery before releasing the verification environment',async t=>{
  const f=await temporaryService(t)
  await f.advance()
  await f.store.patchNode('local-uat',{status:'dispatching',attempt:1,ticketId:'uat-ticket'})
  f.engine.state.tickets['uat-ticket']={id:'uat-ticket',status:'closed',
    workflow:{goalId:'g1',nodeId:'local-uat',candidate:f.engine.state.tickets['tkt-impl'].workflowHold.candidate},
    links:{report:{text:'{}'}}}
  await f.advance()
  assert.equal((await f.ledger()).phase,'released')
  assert.deepEqual(await f.leases(),[])
  assert.equal(f.writes.length,10)
  assert.notEqual(f.store.ensureLoaded().nodes.find(n=>n.id==='local-uat').status,'succeeded')
})

test('temporary UAT: mismatched target and service cannot consume the approved operations',async t=>{
  for(const key of ['target','service']){
    const f=await temporaryService(t)
    f.goal.uatPermissions.approval[key]='another'
    await f.advance()
    assert.equal(f.writes.length,0)
    assert.notEqual(f.start().status,'succeeded')
    assert.deepEqual(await f.leases(),[])
  }
})

test('temporary UAT: formal local service accepts evidence, restores before shutdown and permits terminal state',async t=>{
  const f=await fixture({localUat:true})
  t.after(f.cleanup)
  const dir=await mkdtemp(join(tmpdir(),'conditional-service-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',args,{cwd:dir,encoding:'utf8'}).trim()
  const port=await new Promise(resolve=>{
    const server=createServer()
    server.listen(0,'127.0.0.1',()=>{const p=server.address().port;server.close(()=>resolve(p))})
  })
  await writeFile(join(dir,'server.cjs'),`
    let value='off',key,tag='"0"',version=0
    require('node:http').createServer(async(req,res)=>{
      if(req.method==='PUT'){
        if(req.headers['if-match']!==tag){res.writeHead(412);return res.end()}
        let text=''
        for await(const chunk of req)text+=chunk
        value=text
        key=req.headers['idempotency-key']
        tag='"'+(++version)+'"'
      }
      res.setHeader('etag',tag)
      if(key)res.setHeader('idempotency-key',key)
      res.end(value)
    }).listen(Number(process.env.SERVER_PORT),'127.0.0.1')
  `)
  git('init','-q')
  git('add','server.cjs')
  git('-c','user.name=test','-c','user.email=test@example.com','commit','-qm','fixture')
  const candidate={commit:git('rev-parse','HEAD'),tree:git('rev-parse','HEAD^{tree}'),id:'cand_test',digest:'digest',baseSha:'base'}
  const service={start:['node','server.cjs'],port,frontendPort:port,health:'/'}
  f.engine.readConfig=()=>({config:{repos:[{id:'r1',repo:dir,workflow:{execution:{service,bindings:{},profiles:{default:{backend:'dsh'}}}}}]}})
  await forgeReviewAt(f,{candidate})
  await f.store.atomic(state=>{
    Object.assign(state.contract,buildContract({specDigest:'spec',acs:[{id:'AC-UAT-001',evidence:'UAT',title:'check'}]}),
      {environment:'test',target:candidate.commit,revision:1})
    Object.assign(state.nodes.find(n=>n.id==='review'),{status:'succeeded',outputDigest:'review'})
  })
  await seedSucceededDigests(f)
  f.goal.uatPermissions={enabled:true,environment:'test',acIds:['AC-UAT-001'],testDataRef:'fixture',
    allowedActions:['temporary-change'],approval:{id:'grant',goalId:f.goal.id,target:candidate.commit,revision:1,service},
    plans:[{id:'p',operations:[{action:'activate',path:'/state',phase:'execute',value:'on'}]}]}
  try {
    await advanceWorkflow(f)
    const start=f.store.ensureLoaded().nodes.find(n=>n.id==='start-local-uat')
    assert.equal(start.status,'succeeded',JSON.stringify(start.lastError))
    const run=start.outputs.localRun
    const observed=await (await fetch('http://127.0.0.1:'+port+'/state')).text()
    assert.equal(observed,'on')
    await writeFile(join(run.evidenceDir,'proof.txt'),observed)
    await f.store.patchNode('local-uat',{status:'dispatching',attempt:1,ticketId:'uat-ticket'})
    await f.store.atomic(state=>{
      const contract={...state.contract,contractRevision:f.goal.workflowRef.contractRevision}
      state.nodes.find(n=>n.id==='local-uat').inputDigest=inputDigestsOf({nodes:state.nodes,contract,revision:state.revision})['local-uat']
    })
    const acs=[{acId:'AC-UAT-001',result:'passed',operations:'read state',observed,evidenceRefs:['proof.txt']}]
    f.engine.state.tickets['uat-ticket']={id:'uat-ticket',status:'closed',
      workflow:{goalId:'g1',nodeId:'local-uat',candidate},
      links:{report:{text:'```json\n'+JSON.stringify({acs})+'\n```'}}}
    await advanceWorkflow(f)
    const node=f.store.ensureLoaded().nodes.find(n=>n.id==='local-uat')
    assert.equal(node.status,'succeeded',JSON.stringify(node.lastError))
    const {loadLedger}=await import('./change-ledger.js')
    assert.equal((await loadLedger(f.dir,f.goal.id)).rows[0].state,'restored')
    assert.equal(JSON.parse(await readFile(join(f.store.dir,'local-uat.json'),'utf8')).exitConfirmed,true)
    await f.store.setStatus('completed')
    assert.equal(git('status','--porcelain'),'')
  } finally {await stopLocalUat(f.store)}
})

test('temporary UAT: partial reservation cannot steal another goal lease or reach the service',async t=>{
  const f=await temporaryService(t)
  const service=f.goal.uatPermissions.approval.service
  const release=await acquireResources(f.dir,['resource:'+service.origin+'/objects/3'],'another','owner')
  try {
    await f.advance()
    assert.equal(f.writes.length,0)
    assert.deepEqual(await f.leases(),[])
    assert.equal((await f.ledger()).phase,'released')
    assert.notEqual(f.start().status,'succeeded')
  } finally {await release()}
})

test('temporary UAT: tampered before-image inhibits compensation and terminal status until restored',async t=>{
  const f=await temporaryService(t)
  await f.advance()
  const file=join(f.store.dir,'changes.json')
  const original=await readFile(file,'utf8')
  const invalid=JSON.parse(original)
  invalid.rows[0].before.value='forged'
  await writeFile(file,JSON.stringify(invalid))
  f.goal.stopped=true
  assert.equal((await f.advance()).blocked,'recovery-pending')
  await assert.rejects(f.store.setStatus('completed'),/台账/)
  assert.equal(f.writes.length,5)
  assert.ok((await f.leases()).length)
  await writeFile(file,original)
  await f.advance()
  assert.deepEqual(await f.leases(),[])
  assert.equal(f.data.get('/objects/0').value,'off')
})

test('temporary UAT: reload and retry cannot reuse a consumed approval',async t=>{
  const f=await temporaryService(t)
  await f.advance()
  await advanceWorkflow({...f,engine:{...f.engine}})
  assert.equal(f.start().status,'waiting-human')
  assert.deepEqual(await f.leases(),[])
  assert.equal(f.writes.length,10)
  await f.store.patchNode('start-local-uat',{status:'pending',retry:true})
  await f.advance()
  assert.equal(f.writes.length,10)
  assert.notEqual(f.start().status,'succeeded')
  assert.deepEqual((await f.ledger()).stages.map(s=>s.phase),[
    'reserving','authorized','preflight','prepare','execute','checking','recovering','releasing','released'])
})

test('temporary UAT: revoking a consumed grant cancels verification and restores the approved scope',async t=>{
  const f=await temporaryService(t)
  await f.advance()
  const {revokeUatAuthorization}=await import('./uat-authorization.js')
  await revokeUatAuthorization(f.dir,f.goal.id,f.start().outputs.authorizationId)
  assert.equal((await f.advance()).blocked,'recovery-pending')
  assert.equal(f.start().status,'waiting-human')
  assert.equal(f.writes.length,10)
  assert.ok([...f.data.values()].every(row=>row.value==='off'))
  assert.deepEqual(await f.leases(),[])
})

test('confirmed read-only timeout opens one Host diagnosis and revocation blocks it without redispatch', async t => {
  const f = await fixture()
  t.after(f.cleanup)
  const { RoleStore } = await import('./roles.js')
  f.engine.roles = new RoleStore({ stateDir: f.dir })
  await f.engine.roles.load()
  f.goal.autonomy = { enabled: true }
  const assistance = { mode: 'specialist', roles: ['role-builtin-investigator'], timeoutMinutes: 5 }
  const repo = { id: 'r1', repo: f.dir, workflow: { enabled: true, template: 'change',
    execution: { profiles: { default: { backend: 'dsh' } }, bindings: {}, assistance } } }
  f.engine.readConfig = () => ({ config: { repos: [repo] } })
  const calls = []
  const advance = () => advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: {
    createTicket: async ({ engine, workflow }) => {
      const id = 'tkt-' + (calls.length + 1)
      return engine.state.tickets[id] = { id, goalId: 'g1', workflow, status: 'queued', links: {} }
    }, execute: async ticket => { calls.push(ticket) },
  } })
  await advance()
  const ticket = calls[0]
  assert.equal(ticket.workflow.deliverable, 'report')
  Object.assign(ticket, { status: 'failed', runId: 'timeout' })
  f.engine.state.runs.push({ id: 'timeout', ticketId: ticket.id, status: 'failed', exitConfirmed: true,
    usage: { totalTokens: 10 }, stopReason: 'timeout' })
  assert.equal((await advance()).waiting, 'assistance-diagnostic')
  assistance.mode = 'off'
  await advance()
  await advance()
  const nodes = f.store.ensureLoaded().nodes
  assert.equal(nodes.filter(n => n.helpFor).length, 1)
  assert.equal(nodes.find(n => n.assistance).status, 'waiting-human')
  assert.equal(calls.length, 1)
})
