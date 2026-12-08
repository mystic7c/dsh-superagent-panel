import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkflowStore } from './workflow-store.js'
import { instantiateNodes, templateOf } from './workflow.js'
import { advanceWorkflow, inputDigestsOf, nodeOutcomeOf, reworkPatch, upstreamOf, workflowBrief } from './workflow-run.js'

async function fixture(overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-run-'))
  const store = new WorkflowStore({ stateDir: dir, goalId: 'g1' })
  await store.load()
  await store.claim('test-instance')
  const template = templateOf('change')
  await store.atomic(state => {
    state.template = { id: template.id, version: template.version, digest: template.digest }
    state.nodes = instantiateNodes(template)
    state.contract = { target: '', environment: 'test', confirmedAt: null, acIds: ['AC-1'] }
    state.status = 'active'
    if (overrides.budget) state.budget = { ...state.budget, ...overrides.budget }
    return state
  })
  const engine = { state: { tickets: {}, runs: [] }, ctx: {}, goals: { refreshWorkflow: async () => ({ outcome: 'pending', counts: { passed: 0, failed: 0, pending: 1 } }) } }
  const goal = { id: 'g1', title: '让导入不再静默失败', repoId: 'r1', workflowRef: { contractRevision: 2 },
    state: 'active', mode: 'loop', phase: 'testing' }
  return { dir, store, engine, goal, cleanup: () => rm(dir, { recursive: true, force: true }) }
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
    ticket.links.report = { text: '需求已在 docs/specs 中覆盖：AC-1' }
    f.engine.state.runs.push({ id: 'run-1', ticketId: ticket.id, startedAt: '2026-01-01T00:00:00Z',
      deliverableCheck: { ok: true }, worker: { text: '需求已覆盖' } })
    await f.store.atomic(state => { state.contract = { ...state.contract, target: 'abc123', confirmedAt: '2026-01-01T00:00:00Z' }; return state })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store, deps: { createTicket, execute } })
    const state = f.store.ensureLoaded()
    assert.equal(state.nodes.find(n => n.id === 'draft-requirements').status, 'succeeded')
    assert.equal(state.nodes.find(n => n.id === 'confirm-contract').status, 'succeeded')
    assert.equal(state.nodes.find(n => n.id === 'implement').status, 'dispatching')
    assert.equal(executed.length, 2)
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

test('预算用尽时停在工作流等待态，不再建单', async () => {
  const f = await fixture({ budget: { limits: { agentRuns: 0 } } })
  try {
    let created = 0
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { created += 1 }, execute: async () => {} } })
    assert.equal(result.blocked, 'budget')
    assert.equal(created, 0)
    assert.equal(f.store.ensureLoaded().status, 'waiting')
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
        if (['draft-requirements', 'confirm-contract', 'implement', 'gates', 'review', 'validate-acs', 'deliver'].includes(node.id)) {
          node.status = 'succeeded'
        }
      }
      state.nodes.find(n => n.id === 'implement').ticketId = 'tkt-p'
      state.contract = { ...state.contract, target: 'deadbeef', confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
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
    assert.equal(done.outcome, 'pr-ready')
    assert.equal(f.store.ensureLoaded().outcome, 'pr-ready')
  } finally { await f.cleanup() }
})

test('必需检查没绿时 pr-ready 停在外部等待，不推进也不伪造完成', async () => {
  const f = await fixture()
  try {
    await f.store.atomic(state => {
      for (const node of state.nodes) {
        if (['draft-requirements', 'confirm-contract', 'implement', 'gates', 'review', 'validate-acs', 'deliver'].includes(node.id)) {
          node.status = 'succeeded'
        }
      }
      state.nodes.find(n => n.id === 'implement').ticketId = 'tkt-q'
      state.contract = { ...state.contract, target: 'deadbeef', confirmedAt: '2026-01-01T00:00:00Z' }
      return state
    })
    f.engine.state.tickets['tkt-q'] = { id: 'tkt-q', status: 'ci-pending', links: { commit: 'b'.repeat(40) }, workflow: {} }
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('no ticket') },
        prReady: async () => ({ ready: false, reason: '等待 ci / gates' }), execute: async () => {} } })
    const state = f.store.ensureLoaded()
    assert.equal(state.nodes.find(n => n.id === 'pr-ready').status, 'waiting-external')
    assert.ok(!state.outcome, '未收口的目标不能有终点')
  } finally { await f.cleanup() }
})

/** 把节点表推进到 deliver 前一步：前六个节点成功，实施工单停在冻结候选上。 */
async function readyToDeliver(f) {
  await f.store.atomic(state => {
    for (const node of state.nodes) {
      if (['draft-requirements', 'confirm-contract', 'implement', 'gates', 'review', 'validate-acs'].includes(node.id)) {
        node.status = 'succeeded'
      }
    }
    state.nodes.find(node => node.id === 'implement').ticketId = 'tkt-held'
    state.contract = { ...state.contract, target: 'deadbeef', confirmedAt: '2026-01-01T00:00:00Z' }
    return state
  })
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
  for (const id of ['draft-requirements', 'confirm-contract', 'implement', 'gates']) {
    assert.equal(base[id], rebound[id], `${id} 不应因 target 变化而重开`)
  }
  for (const id of ['review', 'validate-acs', 'deliver', 'pr-ready']) {
    assert.notEqual(base[id], rebound[id], `${id} 必须绑定被测候选`)
  }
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
    const calls = []
    const result = await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { prReady: async ({ sha: head }) => { calls.push(head); return { ready: true, reason: '必需检查全部通过' } } } })
    assert.equal(result.outcome, 'pr-ready')
    assert.deepEqual(calls, [sha])
    const state = f.store.ensureLoaded()
    assert.equal(state.nodes.find(n => n.id === 'pr-ready').status, 'succeeded')
    assert.equal(state.status, 'completed')
    assert.equal(state.outcome, 'pr-ready')
    // a second tick does not call GitHub again
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { prReady: async ({ sha: head }) => { calls.push(head); return { ready: true } } } })
    assert.deepEqual(calls, [sha])
  } finally { await f.cleanup() }
})

test('CI 红检查回到实施节点重新开工，而不是永远停在外部等待（T06 / AC-043）', async () => {
  const f = await fixture()
  try {
    const sha = 'b'.repeat(40)
    f.engine.state.tickets['tkt-impl'] = { id: 'tkt-impl', status: 'ci-pending', updatedAt: '2026-01-02T00:00:00Z',
      workflow: { goalId: f.goal.id, nodeId: 'implement' },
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
        if (['draft-requirements', 'confirm-contract', 'implement', 'gates'].includes(node.id)) node.status = 'succeeded'
      }
      state.nodes.find(n => n.id === 'gates').outputs = { candidate: { commit: sha } }
      state.contract = { ...state.contract, target: sha, confirmedAt: 'x' }
      return state
    })
    await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.store,
      deps: { createTicket: async () => { throw new Error('no dispatch') }, execute: async () => {} } })
    const review = f.store.ensureLoaded().nodes.find(n => n.id === 'review')
    assert.equal(review.status, 'succeeded', 'review of the bound commit stays succeeded')
    assert.notEqual(review.inputDigest, 'stale', 'the digest was absorbed, not left to reopen')
  } finally { await f.cleanup() }
})
