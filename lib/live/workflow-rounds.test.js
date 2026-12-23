import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GoalStore } from './goals.js'
import { Engine } from './engine.js'
import { advanceWorkflow, nodeOutcomeOf } from './workflow-run.js'
import { planIntentionInState, reserveAttemptInState } from './workflow-store.js'

const candidate = { id: 'cand_rounds', commit: 'a'.repeat(40), tree: 'b'.repeat(40),
  digest: 'c'.repeat(64), baseSha: 'd'.repeat(40) }
const actor = { kind: 'peer', id: 'trusted-reviewer', source: 'peer' }
const spec = '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n'
  + '| --- | --- | --- | --- | --- | --- |\n'
  + '| AC-ROUND-001 | 保留范围 | 正常 | 查看 | 范围不变 | 单测 |\n'

async function fixture(t, { cap = 2, repoCap = 5, used = 2 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sa-rounds-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'docs/specs/use-cases/rounds.md'), spec)
  const stateDir = join(root, 'state')
  const config = { repos: [{ id: 'rounds', repo: root, workflow: { enabled: true, template: 'change',
    plan: { maxRounds: repoCap, maxTickets: 30 } } }], defaultRepo: 'rounds' }
  const store = new GoalStore({ stateDir })
  await store.load()
  const goal = await store.open(await store.addDraft({ objective: '核对工作流轮次与验证重试', repo: 'rounds',
    scope: ['AC-ROUND-001'], maxRounds: cap, maxTickets: 30 }, config), config)
  const engine = { stateDir, state: { tickets: {}, runs: [] }, operations: { all: () => [] },
    readConfig: () => ({ config }), goals: store, ctx: {} }
  store.engine = engine
  const ledger = await store.workflowFor(goal)
  await ledger.atomic(state => {
    Object.assign(state.contract, { target: candidate.commit, confirmedAt: '2026-12-22T00:00:00.000Z' })
    for (const node of state.nodes) Object.assign(node, { status: 'succeeded', outputDigest: node.id })
    Object.assign(state.nodes.find(n => n.id === 'implement'), { iteration: used || 1, outputs: { candidate }, ticketId: 'implementation' })
    Object.assign(state.nodes.find(n => n.id === 'review'), { status: 'waiting-external', attempt: 1,
      lastError: { class: 'environment', reason: 'verification environment unavailable' } })
    Object.assign(state.budget, { iterations: used, tickets: 1, agentRuns: 1 })
    state.status = 'waiting'
  })
  engine.state.tickets.implementation = { id: 'implementation', goalId: goal.id,
    workflow: { goalId: goal.id, nodeId: 'implement' }, workflowHold: { candidate }, status: 'workflow-held' }
  const snapshot = async () => store.refreshWorkflow(store.get(goal.id), { snapshotOnly: true })
  const adjustment = async (over = {}) => {
    const view = await snapshot()
    return { maxRounds: 3, reason: '授权增加一轮修复', requestId: 'round-adjust-1', actor,
      expectedRevision: view.contract.revision, expectedTarget: view.contract.target,
      expectedBudgetRevision: view.rounds?.revision ?? 0,
      expectedBudgetSnapshot: view.rounds?.snapshot ?? 'baseline-no-budget-snapshot', ...over }
  }
  const retry = async (over = {}) => {
    const view = await snapshot()
    return { nodeId: 'review', action: 'retry', requestId: 'retry-review-1', actor,
      expectedRevision: view.contract.revision, expectedTarget: view.contract.target,
      expectedRetrySnapshot: view.nodes.find(n => n.id === 'review')?.retryEligibility?.snapshot ?? 'baseline-no-retry-snapshot', ...over }
  }
  return { root, stateDir, config, store, goal, engine, ledger, snapshot, adjustment, retry }
}

const counters = state => Object.fromEntries(['iterations', 'tickets', 'agentRuns'].map(k => [k, state.budget[k]]))
const protectedFacts = state => JSON.stringify({ contract: state.contract, nodes: state.nodes,
  counters: counters(state), reservations: state.budget.reservations, intentions: state.intentions })

// AC-GOAL-001: D-03 must fail on the old goal-only range edit, not on a fabricated running instance.
test('AC-GOAL-001 authorized 2→3 synchronizes goal, policy, projection and ledger without changing history', async t => {
  const f = await fixture(t)
  const facts = protectedFacts(f.ledger.ensureLoaded())
  const input = await f.adjustment()
  const result = await f.store.setRange(f.goal.id, input, f.config)
  assert.equal(f.store.get(f.goal.id).maxRounds, 3)
  assert.equal(f.store.get(f.goal.id).policy.maxRounds, 3)
  assert.equal(f.ledger.ensureLoaded().budget.limits.iterations, 3)
  assert.equal((await f.snapshot()).rounds.effective, 3)
  assert.equal(protectedFacts(f.ledger.ensureLoaded()), facts)
  assert.equal(result.receipt.requestId, input.requestId)
  const reloaded = new GoalStore({ stateDir: f.stateDir })
  reloaded.engine = { ...f.engine, goals: reloaded }
  await reloaded.load()
  assert.equal((await reloaded.workflowValidationSnapshot(reloaded.get(f.goal.id))).workflow.rounds.effective, 3)
})

test('AC-GOAL-002 strict caps, snapshots and trusted audit; rejected requests leave domain files untouched', async t => {
  const f = await fixture(t)
  for (const over of [{ maxRounds: 0 }, { maxRounds: 2.5 }, { maxRounds: 6 }, { maxRounds: 21 },
    { maxRounds: true }, { maxRounds: [3] }, { reason: '' }, { actor: null },
    { expectedBudgetSnapshot: 'stale' }, { expectedBudgetRevision: 10 }, { scope: [] }]) {
    const before = await Promise.all([readFile(f.store.file, 'utf8'), readFile(f.ledger.file, 'utf8')])
    await assert.rejects(f.store.setRange(f.goal.id, await f.adjustment(over), f.config))
    assert.deepEqual(await Promise.all([readFile(f.store.file, 'utf8'), readFile(f.ledger.file, 'utf8')]), before)
  }
  const result = await f.store.setRange(f.goal.id, await f.adjustment(), f.config)
  const record = await f.ledger.getRecord(result.receipt.id)
  assert.deepEqual(record.previous, { authorized: 2, effective: 2 })
  assert.deepEqual(record.next, { authorized: 3, effective: 3 })
  assert.equal(record.repoLimit, 5)
  assert.deepEqual(record.actor, actor)
  assert.equal(record.reason, '授权增加一轮修复')
  assert.equal(record.budgetRevision, 1)
  assert.equal(record.contractRevision, f.ledger.ensureLoaded().contract.revision)
  assert.equal(record.target, candidate.commit)
  assert.equal(record.candidate.commit, candidate.commit)
  assert.ok(Number.isFinite(Date.parse(record.at)))
})

test('AC-GOAL-003 exhausted code rework rejects ten retries and restart without intents, runs or charges', async t => {
  const f = await fixture(t)
  await f.ledger.atomic(state => {
    const review = state.nodes.find(n => n.id === 'review')
    Object.assign(review, { status: 'waiting-human', lastError: { class: 'code-defect', reason: 'needs a code fix',
      reasonI18n: { code: 'workflow.rework-iteration-limit', values: { limit: '2', nextIteration: '3' } } } })
  })
  const facts = protectedFacts(f.ledger.ensureLoaded())
  for (let i = 0; i < 10; i++) {
    await assert.rejects(f.store.workflowNodeAction(f.goal, await f.retry({ requestId: `exhausted-${i}` })),
      error => error.httpStatus === 409 && error.code === 'workflow.iteration-limit')
    assert.equal(protectedFacts(f.ledger.ensureLoaded()), facts)
  }
  const reloaded = new GoalStore({ stateDir: f.stateDir })
  reloaded.engine = { ...f.engine, goals: reloaded }
  await reloaded.load()
  await assert.rejects(reloaded.workflowNodeAction(reloaded.get(f.goal.id), await f.retry({ requestId: 'exhausted-restart' })),
    error => error.code === 'workflow.iteration-limit')
  assert.deepEqual(Object.keys(f.engine.state.tickets), ['implementation'])
  assert.deepEqual(f.engine.state.runs, [])
})

test('AC-GOAL-004 same-candidate verification retries only attempt; a new Bot ticket is charged exactly once', async t => {
  const f = await fixture(t)
  const view = await f.snapshot()
  assert.equal(view.nodes.find(n => n.id === 'review').retryEligibility.allowed, true)
  const result = await f.store.workflowNodeAction(f.goal, await f.retry())
  assert.equal(result.node.status, 'pending')
  const state = f.ledger.ensureLoaded()
  const before = counters(state)
  const plan = planIntentionInState(state, { key: 'verification-attempt-2', nodeId: 'review', actionKind: 'dispatch-node' })
  assert.equal(plan.ok, true)
  assert.equal(reserveAttemptInState(state, { id: plan.intention.key, nodeId: 'review' }).ok, true)
  assert.equal(planIntentionInState(state, { key: plan.intention.key, nodeId: 'review', actionKind: 'dispatch-node' }).created, false)
  assert.deepEqual(counters(state), { ...before, tickets: before.tickets + 1, agentRuns: before.agentRuns + 1 })
  assert.notEqual(nodeOutcomeOf({ node: state.nodes.find(n => n.id === 'review'),
    ticket: { id: 'new-verification', status: 'closed', links: {} }, contract: state.contract }).state, 'succeeded')
})

test('AC-GOAL-005 same-key receipts replay, different/stale contents conflict, concurrent adjustments and retries apply once', async t => {
  const f = await fixture(t)
  const input = await f.adjustment()
  const results = await Promise.all([f.store.setRange(f.goal.id, input, f.config), f.store.setRange(f.goal.id, input, f.config)])
  assert.equal(results[0].receipt.id, results[1].receipt.id)
  // 锁的获取顺序不保证与 Promise.all 的数组顺序一致：只要求恰好一个请求是重放。
  assert.equal(results.filter(result => result.replayed === true).length, 1)
  await assert.rejects(f.store.setRange(f.goal.id, { ...input, maxRounds: 4 }, f.config), { httpStatus: 409 })
  await assert.rejects(f.store.setRange(f.goal.id, { ...input, requestId: 'stale-cap' }, f.config), { httpStatus: 409 })
  const fresh = await f.adjustment({ maxRounds: 4, requestId: 'concurrent-a' })
  const race = await Promise.allSettled([f.store.setRange(f.goal.id, fresh, f.config),
    f.store.setRange(f.goal.id, { ...fresh, requestId: 'concurrent-b' }, f.config)])
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1)
  const retry = await f.retry()
  const retryCompetitor = { ...retry, requestId: 'concurrent-retry' }
  const retried = await Promise.allSettled([f.store.workflowNodeAction(f.goal, retry),
    f.store.workflowNodeAction(f.goal, retryCompetitor)])
  assert.equal(retried.filter(r => r.status === 'fulfilled').length, 1)
  // 两个不同 requestId 并发时，胜出的未必是数组第一个；重放必须用真正生效的那个请求。
  const replay = await f.store.workflowNodeAction(f.goal, retried[0].status === 'fulfilled' ? retry : retryCompetitor)
  assert.equal(replay.replayed, true)
  assert.deepEqual(counters(f.ledger.ensureLoaded()), { iterations: 2, tickets: 1, agentRuns: 1 })
})

test('AC-GOAL-006 interrupted root/audit/ledger writes block admission and same-key recovery preserves history and owner', async t => {
  for (const fault of ['root-before', 'root-after', 'audit-before', 'audit-after', 'ledger-after']) await t.test(fault, async t => {
    const f = await fixture(t)
    const originalFacts = protectedFacts(f.ledger.ensureLoaded())
    const input = await f.adjustment()
    let failed = false
    if (fault.startsWith('root-')) {
      const save = f.store.save.bind(f.store)
      f.store.save = async () => {
        if (failed) return save()
        failed = true
        if (fault === 'root-after') await save()
        throw new Error(`injected ${fault}`)
      }
    } else if (fault.startsWith('audit-')) {
      const append = f.ledger.appendRecord.bind(f.ledger)
      f.ledger.appendRecord = async record => {
        if (failed || record.decision !== 'round-adjustment') return append(record)
        failed = true
        if (fault === 'audit-after') await append(record)
        throw new Error(`injected ${fault}`)
      }
    } else {
      const write = f.ledger.write.bind(f.ledger)
      f.ledger.write = async () => {
        await write()
        if (!failed && f.ledger.ensureLoaded().budget.limits.iterations === 3) {
          failed = true
          throw new Error(`injected ${fault}`)
        }
      }
    }
    await assert.rejects(f.store.setRange(f.goal.id, input, f.config), /injected|待核对/)
    assert.equal(failed, true)
    const restarted = new GoalStore({ stateDir: f.stateDir })
    restarted.engine = { ...f.engine, goals: restarted }
    await restarted.load()
    const read = await restarted.workflowValidationSnapshot(restarted.get(f.goal.id))
    assert.equal(read.workflow.rounds.pending, true)
    const pending = planIntentionInState(restarted.workflowStore(f.goal).ensureLoaded(),
      { key: 'must-not-dispatch', nodeId: 'review', actionKind: 'dispatch-node' })
    assert.equal(pending.ok, false)
    const result = await restarted.setRange(f.goal.id, input, f.config)
    assert.equal(result.receipt.requestId, input.requestId)
    assert.equal((await restarted.workflowValidationSnapshot(restarted.get(f.goal.id))).workflow.rounds.effective, 3)
    const state = restarted.workflowStore(f.goal).ensureLoaded()
    assert.equal(protectedFacts(state), originalFacts)
    assert.equal(state.owner.instanceId, restarted.workflowStore(f.goal).instanceId)
    assert.equal((await readdir(restarted.workflowStore(f.goal).recordsDir)).filter(n => n.startsWith('roundreq-')).length, 1)
  })
})

test('AC-GOAL-007 stricter repository caps persist; relaxation and lowering authorization never rewind used rounds', async t => {
  const f = await fixture(t, { cap: 5, used: 3 })
  f.config.repos[0].workflow.plan.maxRounds = 2
  await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.ledger })
  assert.equal(f.ledger.ensureLoaded().budget.limits.iterations, 2)
  f.config.repos[0].workflow.plan.maxRounds = 5
  await advanceWorkflow({ engine: f.engine, goal: f.goal, store: f.ledger })
  assert.equal((await f.snapshot()).rounds.effective, 2)
  await f.store.setRange(f.goal.id, await f.adjustment({ maxRounds: 2 }), f.config)
  assert.deepEqual(counters(f.ledger.ensureLoaded()), { iterations: 3, tickets: 1, agentRuns: 1 })
})

test('AC-GOAL-008 stopped/queued/closed goals, old authority, unknown exits and missing candidates fail closed', async t => {
  const f = await fixture(t)
  for (const patch of [{ stopped: true }, { state: 'queued' }, { state: 'done' }]) {
    await f.store.atomic(state => Object.assign(state.goals[0], { state: 'active', stopped: false }, patch))
    const before = protectedFacts(f.ledger.ensureLoaded())
    await assert.rejects(f.store.workflowNodeAction(f.goal, await f.retry({ requestId: `retry-${JSON.stringify(patch)}` })), { httpStatus: 409 })
    assert.equal(protectedFacts(f.ledger.ensureLoaded()), before)
  }
  await assert.rejects(f.store.setRange(f.goal.id, await f.adjustment(), f.config), { httpStatus: 409 })
  await f.store.atomic(state => Object.assign(state.goals[0], { state: 'active', stopped: false }))
  await f.ledger.atomic(state => { delete state.budget.roundAuthorization })
  assert.equal((await f.snapshot()).rounds.authorization, 'unverified')
  const review = f.ledger.ensureLoaded().nodes.find(n => n.id === 'review')
  review.ticketId = 'old-review'
  f.engine.state.tickets['old-review'] = { id: 'old-review', status: 'failed', goalId: f.goal.id,
    workflow: { goalId: f.goal.id, nodeId: review.id } }
  f.engine.operations.all = () => [{ id: 'unknown-exit', ticketId: 'old-review', state: 'failed',
    dryRun: true, worker: { sessionId: 'real-worker' }, interruption: { canResume: false }, exitConfirmed: false }]
  await f.ledger.atomic(() => {})
  await assert.rejects(f.store.workflowNodeAction(f.goal, await f.retry({ requestId: 'unknown-exit-retry' })), { httpStatus: 409 })
  f.engine.operations.all = () => []
  await f.ledger.atomic(state => { delete state.nodes.find(n => n.id === 'implement').outputs.candidate })
  delete f.engine.state.tickets.implementation.workflowHold
  await assert.rejects(f.store.workflowNodeAction(f.goal, await f.retry({ requestId: 'missing-candidate' })), { httpStatus: 409 })
})

test('AC-GOAL-002 API derives the audit actor from the authenticated peer and rejects body impersonation', async t => {
  const f = await fixture(t)
  const engine = new Engine({ stateDir: f.stateDir, log: () => {} })
  await engine.state.load()
  await engine.operations.load()
  engine.goals = f.store
  f.store.engine = engine
  engine.readConfig = () => ({ config: f.config })
  engine.goalTick = async () => ({})
  engine.goalContext = () => ({ config: f.config, tickets: [], runs: [] })
  const input = await f.adjustment()
  delete input.actor
  const result = await engine.goalAction(f.goal.id, 'goal.range', input, { peer: { id: 'authenticated-peer' } })
  assert.equal(result.receipt.actor.id, 'authenticated-peer')
  await assert.rejects(engine.goalAction(f.goal.id, 'goal.range', { ...input, actor: { id: 'forged' } },
    { peer: { id: 'authenticated-peer' } }), { httpStatus: 409 })
})

test('ticket limit sync respects both caps, preserves usage and rejects stale snapshots', async t => {
  const f = await fixture(t)
  await f.ledger.atomic(s => {
    s.status = 'waiting'
    s.blockedReasonI18n = { code: 'workflow.budget-exhausted', values: { limit: 'tickets', allowed: '8' } }
    s.budget.limits.tickets = 8
    s.budget.tickets = 8
  })
  f.config.repos[0].workflow.plan.maxTickets = 20
  const s = f.ledger.ensureLoaded()
  const input = { actor, reason: 'rework', requestId: 'sync-1', expectedLimit: 8,
    expectedUsed: 8, expectedRevision: s.revision, expectedTarget: s.contract.target, maxTickets: 20 }
  const sync = over => f.store.syncTicketLimit(f.goal.id, { ...input, ...over }, f.config)
  await assert.rejects(sync({ maxTickets: 21 }))
  await assert.rejects(sync({ expectedUsed: 7 }))
  assert.equal((await sync({})).created, true)
  assert.equal(f.ledger.ensureLoaded().status, 'active')
  await f.ledger.atomic(state => {
    state.status = 'waiting'
    state.blockedReasonI18n = { code: 'workflow.budget-exhausted', values: { limit: 'tickets', allowed: '8' } }
  })
  const replay = await sync({ actor: { ...actor, id: 'new-peer' } })
  assert.equal(replay.created, false)
  assert.deepEqual(replay.record.actor, actor)
  await assert.rejects(sync({ maxTickets: 19 }))
  assert.equal(f.ledger.ensureLoaded().status, 'active')
  await f.ledger.atomic(state => {
    state.status = 'waiting'
    state.blockedReasonI18n = { code: 'workflow.iteration-limit' }
  })
  await sync({})
  assert.equal(f.ledger.ensureLoaded().status, 'waiting')
  assert.equal(f.ledger.ensureLoaded().budget.limits.tickets, 20)
  assert.equal(f.ledger.ensureLoaded().budget.tickets, 8)
  await assert.rejects(sync({ requestId: 'sync-2' }))
})

test('authorized rework retry removes the obsolete limit and keeps review blockers', async t => {
  const f = await fixture(t, { cap: 3 })
  await f.ledger.atomic(state => {
    state.status = 'waiting'
    state.blockedReason = '达到轮次硬上限（2）'
    state.blockedReasonI18n = { code: 'workflow.iteration-limit' }
    Object.assign(state.nodes.find(n => n.id === 'review'), { status: 'waiting-human',
      outputs: { review: { blocking: ['fix import'] } },
      lastError: { class: 'code-defect', requiredIteration: 3, reason: 'fix import' } })
  })
  const view = await f.snapshot()
  assert.equal(view.executionSummary.rounds.used, 2)
  await f.store.workflowNodeAction(f.goal, await f.retry())
  const current = f.ledger.ensureLoaded()
  assert.equal(current.blockedReason, undefined)
  assert.equal(current.blockedReasonI18n, undefined)
  assert.equal(current.nodes.find(n => n.id === 'implement').reworkItems[0].issue, 'fix import')
})
