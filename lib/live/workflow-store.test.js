/**
 * Unit contract for N02 (lib/live/workflow-store.js): the per-goal ledger survives window/worktree cleanup (AC-030),
 * records are immutable and idempotent, a crashed write leaves a recoverable orphan instead of losing evidence, and
 * write ownership refuses a second live engine and reclaims after a crash.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { awaitingExit, recordDigest, runNeedsExitVerification, runReconcileSnapshotOf, settlementOutcomeOfTicket,
  ticketConfirmedNotStarted, usageSnapshotOf, WorkflowStore } from './workflow-store.js'
import { activePoolOccupants, poolFull, poolStatus } from './concurrency.js'
import { saveLedger } from './change-ledger.js'
import { acquireResources } from './resource-lease.js'

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-workflow-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function open(t, options = {}) {
  const dir = await tempDir(t)
  const store = new WorkflowStore({ stateDir: dir, goalId: 'G-000007', ...options })
  const loaded = await store.load()
  t.after(() => store.close())
  return { dir, store, loaded }
}

const record = (over = {}) => ({ id: 'ver_acme0001', kind: 'verification', acId: 'AC-DEMO-001', result: 'passed', ...over })

test('terminal state waits for confirmed change recovery and owned lease release', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  const book = { goal: store.goalId, rows: [{ path: '/fixture', phase: 'prepare', value: 'on', state: 'intent', key: 'write-1' }] }
  await saveLedger(dir, book)
  await assert.rejects(store.setStatus('completed'), /待恢复或待核实/)
  assert.notEqual(store.ensureLoaded().status, 'completed')
  book.rows[0].state = 'restored'
  await saveLedger(dir, book)
  const release = await acquireResources(dir, ['environment:fixture'], store.goalId, 'lease-1')
  await assert.rejects(store.setStatus('completed'), /资源租约/)
  await release()
  await store.setStatus('completed')
  assert.equal(store.ensureLoaded().status, 'completed')
})

test('corrupt change ledger blocks terminal status with a recoverable conflict', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  await writeFile(join(dir, 'workflow', store.goalId, 'changes.json'), '{broken')
  await assert.rejects(store.setStatus('stopped'), error => error.status === 409 && /无法核对/.test(error.message))
  assert.notEqual(store.ensureLoaded().status, 'stopped')
})

test('read-only loading an absent ledger creates no directories and grants no write permission', async t => {
  const root = await tempDir(t)
  const store = new WorkflowStore({ stateDir: join(root, 'absent'), goalId: 'G-000007' })
  assert.deepEqual(await store.load({ readOnly: true }), { created: false, unavailable: true })
  assert.equal(store.generation, null)
  assert.equal(store.blocked, true)
  assert.ok(store.readProblem)
  assert.deepEqual(await readdir(root), [])
  await assert.rejects(() => store.atomic(state => state), /阻塞/)
  assert.deepEqual(await readdir(root), [])
})

test('AC-SDLC-030: 运行窗口与工作树清空后,已完成验证的记录与结论仍可读', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  await store.appendRecord(record())
  // Nothing else exists in the state dir: no operations.json, no run index, no worktree — the record is the record.
  const { records, unreadable } = await store.listRecords('verification')
  assert.deepEqual(unreadable, [])
  assert.equal(records.length, 1)
  assert.equal(records[0].acId, 'AC-DEMO-001')
  assert.equal(records[0].result, 'passed')
  // A fresh instance (a later engine, a later day) reads the same evidence from disk.
  const again = new WorkflowStore({ stateDir: dir, goalId: 'G-000007' })
  await again.load()
  t.after(() => again.close())
  assert.equal((await again.getRecord('ver_acme0001')).result, 'passed')
})

test('记录不可变：同 id 同内容幂等,同 id 不同内容拒绝', async t => {
  const { store } = await open(t)
  await store.claim(store.instanceId)
  // Idempotency is by full content: a retry has to send the same `at`, which the caller of a stable action key does.
  const stamped = record({ at: '2026-12-01T00:00:00.000Z' })
  assert.equal((await store.appendRecord(stamped)).created, true)
  assert.equal((await store.appendRecord(stamped)).created, false)
  await assert.rejects(() => store.appendRecord(record({ at: '2026-12-01T00:00:00.000Z', result: 'failed' })), error => error.status === 409)
  // Key order is not content: the same record with reordered keys is still the same record.
  const reordered = { at: '2026-12-01T00:00:00.000Z', result: 'passed', acId: 'AC-DEMO-001', kind: 'verification', id: 'ver_acme0001' }
  assert.equal(recordDigest(reordered), recordDigest(stamped))
  assert.equal((await store.appendRecord(reordered)).created, false)
})

test('索引与记录文件不一致时,孤儿记录仍能被列出', async t => {
  const { dir, store } = await open(t)
  const orphan = { id: 'ver_orphan01', kind: 'verification', acId: 'AC-DEMO-002', result: 'passed', at: '2026-12-01T00:00:00.000Z' }
  await writeFile(join(dir, 'workflow', 'G-000007', 'records', 'ver_orphan01.json'), JSON.stringify(orphan))
  const { records } = await store.listRecords()
  assert.deepEqual(records.map(entry => entry.id), ['ver_orphan01'])
})

test('explicit identical replay repairs an orphan index once without changing the original or making reads write', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  const { record: original } = await store.appendRecord({ id: 'decision_orphan', kind: 'decision', decision: 'confirm',
    actor: { id: 'reviewer' }, target: 'candidate' })
  const bytes = await readFile(store.recordPath(original.id), 'utf8')
  await store.atomic(state => { state.recordRefs = [] })
  const before = await readFile(store.file, 'utf8')
  const reader = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  await reader.load({ readOnly: true })
  assert.equal((await reader.listRecords()).records.length, 1)
  assert.equal(await readFile(store.file, 'utf8'), before)
  const replayed = await Promise.all([store.appendRecord(original), store.appendRecord(original)])
  assert.ok(replayed.every(result => result.created === false))
  const refs = JSON.parse(await readFile(store.file, 'utf8')).recordRefs
  assert.equal(refs.length, 1)
  assert.equal(refs[0].digest, recordDigest(original))
  assert.equal(refs[0].decision, 'confirm')
  assert.deepEqual(refs[0].actor, { id: 'reviewer' })
  assert.equal(await readFile(store.recordPath(original.id), 'utf8'), bytes)
  const indexed = await readFile(store.file, 'utf8')
  await store.appendRecord(original)
  assert.equal(await readFile(store.file, 'utf8'), indexed, 'an already indexed replay is a byte-stable no-op')
})

test('orphan repair refuses content or digest conflicts, missing originals and fenced writers', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  const { record: original } = await store.appendRecord(record({ id: 'ver_repair' }))
  await store.atomic(state => { state.recordRefs = [] })
  await assert.rejects(store.appendRecord({ ...original, result: 'failed' }), error => error.status === 409)
  assert.deepEqual(store.ensureLoaded().recordRefs, [])
  await store.atomic(state => { state.recordRefs = [{ id: original.id, kind: original.kind, digest: 'other' }] })
  await assert.rejects(store.appendRecord(original), error => error.status === 409)
  await store.atomic(state => { state.recordRefs = [{ id: original.id, kind: original.kind, digest: recordDigest(original) }] })
  await rm(store.recordPath(original.id))
  await assert.rejects(store.appendRecord(original), /原件缺失/)
  await assert.rejects(readFile(store.recordPath(original.id)), { code: 'ENOENT' })
  await writeFile(store.recordPath(original.id), JSON.stringify(original))
  await store.atomic(state => { state.recordRefs = [] })
  const next = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  await next.load(); await next.claim('new-owner')
  const before = await readFile(store.file, 'utf8')
  await assert.rejects(store.appendRecord(original), /所有权已变/)
  assert.equal(await readFile(store.file, 'utf8'), before)
})

test('failed index persistence leaves a real orphan that can be replayed without trusting dirty memory', async t => {
  const { store } = await open(t)
  await store.claim(store.instanceId)
  const write = store.writeFenced.bind(store)
  store.writeFenced = async () => { throw new Error('injected index write failure') }
  await assert.rejects(store.appendRecord(record({ id: 'ver_crash' })), /injected/)
  const bytes = await readFile(store.recordPath('ver_crash'), 'utf8')
  assert.deepEqual(JSON.parse(await readFile(store.file, 'utf8')).recordRefs, [])
  assert.deepEqual(store.ensureLoaded().recordRefs, [], 'failed persistence must not leave a trusted in-memory index')
  store.writeFenced = write
  const replayed = await store.appendRecord(JSON.parse(bytes))
  assert.equal(replayed.created, false)
  assert.equal(JSON.parse(await readFile(store.file, 'utf8')).recordRefs.length, 1)
  assert.equal(await readFile(store.recordPath('ver_crash'), 'utf8'), bytes)
})

test('failed workflow writes restore existing budget and node identities and never charge an unstarted attempt', async t => {
  const { store } = await open(t)
  await store.claim(store.instanceId)
  await store.atomic(state => { state.nodes = [{ id: 'verify', status: 'pending' }] })
  const stateRef = store.state, budgetRef = stateRef.budget, reservationsRef = budgetRef.reservations, nodeRef = stateRef.nodes[0]
  const before = JSON.stringify(stateRef), disk = await readFile(store.file, 'utf8')
  store.writeFenced = async () => { throw new Error('injected workflow persistence failure') }
  await assert.rejects(store.reserveAttempt({ id: 'never-started' }), /injected workflow/)
  assert.equal(store.budgetSummary().agentRuns, 0)
  assert.equal(store.state.budget, budgetRef)
  assert.equal(budgetRef.reservations, reservationsRef)
  assert.equal(JSON.stringify(store.state), before)
  await assert.rejects(store.atomic(state => {
    state.nodes[0].status = 'succeeded'
    state.nodes = []
    state.budget.limits.tokens = 999999
    throw new Error('injected mutator rejection')
  }), /injected mutator/)
  assert.equal(store.state, stateRef)
  assert.equal(store.state.nodes[0], nodeRef)
  assert.equal(nodeRef.status, 'pending')
  assert.equal(JSON.stringify(store.state), before)
  assert.equal(await readFile(store.file, 'utf8'), disk)
})

test('failed claim restores ownership and started reservations before a safe retry', async t => {
  const { store } = await open(t)
  await store.claim('old-owner')
  await store.reserveAttempt({ id: 'started-action', nodeId: 'worker' })
  await store.atomic(state => { state.nodes = [{ id: 'worker', status: 'running', ticketId: 'ticket-1' }] })
  const state = store.state, owner = state.owner, reservation = state.budget.reservations[0]
  const before = JSON.stringify(state), disk = await readFile(store.file, 'utf8'), generation = store.generation
  const write = store.write.bind(store)
  store.write = async () => { throw new Error('injected claim failure') }
  await assert.rejects(store.claim('new-owner'), /injected claim/)
  assert.equal(store.state, state)
  assert.equal(state.owner, owner)
  assert.equal(state.budget.reservations[0], reservation)
  assert.equal(JSON.stringify(state), before)
  assert.equal(store.instanceId, 'old-owner')
  assert.equal(store.generation, generation)
  assert.equal(await readFile(store.file, 'utf8'), disk)
  store.write = write
  assert.equal((await store.claim('new-owner')).ok, true)
  assert.equal(store.generation, generation + 1)
  assert.equal(reservation.state, 'reserved', 'same live owner retry does not invent a started takeover')
  await store.atomic(current => { current.summary = 'still writable' })
})

test('failed recovery stays blocked and can perform the same explicit recovery again', async t => {
  const { store } = await open(t)
  await store.claim('recovery-owner')
  await store.atomic(state => { state.status = 'blocked' })
  store.blocked = true
  const state = store.state, before = JSON.stringify(state), disk = await readFile(store.file, 'utf8')
  const generation = store.generation, write = store.write.bind(store)
  store.write = async () => { throw new Error('injected recovery failure') }
  await assert.rejects(store.recover({ reason: 'checked originals' }), /injected recovery/)
  assert.equal(store.blocked, true)
  assert.equal(store.state, state)
  assert.equal(JSON.stringify(state), before)
  assert.equal(store.generation, generation)
  assert.equal(await readFile(store.file, 'utf8'), disk)
  await assert.rejects(store.atomic(current => { current.summary = 'must not write' }), /阻塞/)
  store.write = write
  assert.equal((await store.recover({ reason: 'checked originals' })).recovered, true)
  assert.equal(store.generation, generation + 1)
  await store.atomic(current => { current.summary = 'recovered' })
})

test('failed release retains its owner so retry really releases the disk generation', async t => {
  const { store } = await open(t)
  await store.claim('release-owner')
  const state = store.state, owner = state.owner, before = JSON.stringify(state)
  const disk = await readFile(store.file, 'utf8'), generation = store.generation
  const write = store.write.bind(store)
  store.write = async () => { throw new Error('injected release failure') }
  await assert.rejects(store.release(), /injected release/)
  assert.equal(store.state, state)
  assert.equal(state.owner, owner)
  assert.equal(JSON.stringify(state), before)
  assert.equal(store.generation, generation)
  assert.equal(await readFile(store.file, 'utf8'), disk)
  store.write = write
  await store.release()
  assert.equal(store.generation, null)
  assert.equal(store.state.owner, null)
  assert.equal(JSON.parse(await readFile(store.file, 'utf8')).owner, null)
  await assert.rejects(store.atomic(current => current), /所有权已变/)
})

test('claim preserves all durable updates made after the new owner preloaded its snapshot', async t => {
  const { dir, store } = await open(t)
  await store.claim('first-owner')
  const next = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  await next.load({ readOnly: true })
  await store.reserveAttempt({ id: 'completed' })
  await store.settleAttempt('completed', 'consumed', 42)
  await store.appendRecord(record({ id: 'ver_latest' }))
  await store.atomic(state => {
    state.revision = 2
    state.nodes = [{ id: 'verify', status: 'succeeded', outputs: { candidate: 'candidate-latest' } }]
    state.contract = { target: 'candidate-latest', acs: [] }
    state.waits = [{ nodeId: 'verify', ms: 1500, count: 1 }]
    state.waitTotals = { count: 1, ms: 1500 }
  })
  const durable = JSON.parse(await readFile(store.file, 'utf8'))
  assert.equal((await next.claim('next-owner')).ok, true)
  const after = JSON.parse(await readFile(store.file, 'utf8'))
  const withoutOwner = ({ owner, ownerGeneration, updatedAt, ...rest }) => rest
  assert.deepEqual(withoutOwner(after), withoutOwner(durable))
  assert.equal(after.owner.generation, durable.owner.generation + 1)
  assert.equal(after.ownerGeneration, after.owner.generation)
  assert.equal(next.budgetSummary().tokens, 42)
  assert.equal((await next.getRecord('ver_latest')).result, 'passed')
  await assert.rejects(store.atomic(state => state), /所有权已变/)
})

test('claim refuses a missing or damaged current ledger instead of restoring a preloaded snapshot', async t => {
  const { store } = await open(t)
  const original = await readFile(store.file, 'utf8')
  const cases = [null, '{broken', JSON.stringify({ ...JSON.parse(original), schemaVersion: 999 }),
    JSON.stringify({ ...JSON.parse(original), budget: { tokens: 'unknown' } })]
  for (const [i, bytes] of cases.entries()) {
    await writeFile(store.file, original)
    await store.load({ readOnly: true })
    const before = JSON.stringify(store.state), instanceId = store.instanceId
    const entries = await readdir(store.dir)
    if (bytes === null) await rm(store.file)
    else await writeFile(store.file, bytes)
    await assert.rejects(store.claim(`replacement-${i}`), error => error.status === 409)
    assert.equal(JSON.stringify(store.state), before)
    assert.equal(store.instanceId, instanceId)
    assert.equal(store.generation, null)
    if (bytes === null) await assert.rejects(readFile(store.file), { code: 'ENOENT' })
    else assert.equal(await readFile(store.file, 'utf8'), bytes)
    assert.deepEqual((await readdir(store.dir)).filter(name => name !== 'state.json'), entries.filter(name => name !== 'state.json'))
  }
})

test('a failed takeover restores preloaded references and retry freezes the latest started reservation', async t => {
  const { dir, store } = await open(t)
  await store.claim('first-owner')
  const next = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  await next.load({ readOnly: true })
  const state = next.state, budget = state.budget, before = JSON.stringify(state)
  await store.reserveAttempt({ id: 'started-after-preload', nodeId: 'worker' })
  await store.atomic(current => { current.nodes = [{ id: 'worker', status: 'running', ticketId: 'ticket-latest' }] })
  const bytes = await readFile(store.file, 'utf8'), write = next.write.bind(next)
  next.write = async () => { throw new Error('injected takeover failure') }
  await assert.rejects(next.claim('next-owner'), /injected takeover/)
  assert.equal(next.state, state)
  assert.equal(next.state.budget, budget)
  assert.equal(JSON.stringify(next.state), before)
  assert.equal(next.generation, null)
  assert.equal(await readFile(store.file, 'utf8'), bytes)
  next.write = write
  await next.claim('next-owner')
  assert.equal(next.budgetSummary().reservations[0].state, 'unknown')
  assert.equal(next.budgetSummary().availableTokens, undefined)
  assert.equal((await next.reserveAttempt({ id: 'new-worker' })).ok, false)
})

test('failed post-worker accounting freezes new starts across reload and persists its hold before later writes', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  await store.atomic(state => { state.budget.limits.tokens = 100 })
  await store.reserveAttempt({ id: 'completed-worker' })
  const write = store.writeFenced.bind(store)
  store.writeFenced = async () => { throw new Error('injected settlement persistence failure') }
  await assert.rejects(store.settleAttempt('completed-worker', 'consumed', 42), /injected settlement/)
  assert.equal(store.budgetSummary().tokenAccounting, 'partial')
  assert.equal(store.budgetSummary().availableTokens, undefined)
  assert.deepEqual(store.budgetSummary().unknownUsageAttempts, ['completed-worker'])
  store.writeFenced = write
  await store.load({ readOnly: true })
  assert.equal((await store.reserveAttempt({ id: 'completed-worker' })).ok, false, 'the old reserved id cannot start again')
  assert.equal((await store.reserveAttempt({ id: 'new-worker' })).ok, false)
  await store.atomic(state => { state.summary = 'persist the accounting hold with the next owned write' })
  const reopened = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  await reopened.load({ readOnly: true }); await reopened.claim('reopened')
  assert.equal(reopened.budgetSummary().availableTokens, undefined)
  assert.equal((await reopened.reserveAttempt({ id: 'after-restart' })).ok, false)
  await reopened.settleAttempt('completed-worker', 'consumed', 42)
  assert.equal(reopened.budgetSummary().tokens, 42)
  assert.equal(reopened.budgetSummary().availableTokens, undefined)
  assert.deepEqual(reopened.budgetSummary().unknownUsageAttempts, [])
})

test('a lost settlement acknowledgement never charges the same measured usage twice', async t => {
  const { store } = await open(t)
  await store.claim(store.instanceId)
  await store.atomic(state => { state.budget.limits.tokens = 100 })
  await store.reserveAttempt({ id: 'worker-ack' })
  const write = store.writeFenced.bind(store)
  store.writeFenced = async () => { await write(); throw new Error('injected lost acknowledgement') }
  await assert.rejects(store.settleAttempt('worker-ack', 'consumed', 42), /lost acknowledgement/)
  assert.equal(JSON.parse(await readFile(store.file, 'utf8')).budget.tokens, 42)
  assert.equal(store.budgetSummary().availableTokens, undefined)
  store.writeFenced = write
  await store.load({ readOnly: true })
  await store.settleAttempt('worker-ack', 'consumed', 42)
  assert.equal(store.budgetSummary().tokens, 42)
  assert.equal(store.budgetSummary().availableTokens, undefined)
})

test('ownership recovery freezes an unsettled started worker but preserves a known pre-start reservation', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  await store.reserveAttempt({ id: 'started-action', nodeId: 'worker' })
  await store.reserveAttempt({ id: 'planned-action', nodeId: 'next-worker' })
  await store.atomic(state => {
    state.nodes = [{ id: 'worker', status: 'running', ticketId: 'tkt_started' }, { id: 'next-worker', status: 'dispatching' }]
    state.intentions = [{ key: 'started-action', status: 'running', ticketId: 'tkt_started' },
      { key: 'planned-action', status: 'created', ticketId: 'tkt_not_started' }]
  })
  await store.release()
  const restarted = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  await restarted.load(); await restarted.claim('new-owner')
  const summary = restarted.budgetSummary()
  assert.equal(summary.reservations.find(row => row.id === 'started-action').state, 'unknown')
  assert.equal(summary.reservations.find(row => row.id === 'planned-action').state, 'reserved')
  assert.equal(summary.availableTokens, undefined)
  assert.equal((await restarted.reserveAttempt({ id: 'new-action' })).ok, false)
  assert.equal((await restarted.reserveAttempt({ id: 'planned-action' })).created, false)
})

test('无法解析的记录被报告为 unreadable,而不是悄悄消失', async t => {
  const { dir, store } = await open(t)
  await writeFile(join(dir, 'workflow', 'G-000007', 'records', 'ver_broken.json'), '{not json')
  const { records, unreadable } = await store.listRecords()
  assert.deepEqual(records, [])
  assert.deepEqual(unreadable, ['ver_broken'])
})

test('record reads reject JSON values and metadata that cannot be an immutable original', async t => {
  const { store } = await open(t)
  const invalid = [null, [], 'text', 4, {}, { id: 'other', kind: 'verification', at: 'today' },
    { id: 'ver_shape6', kind: 'verification' }, { id: 'ver_shape7', kind: 'bad kind', at: 'today' }]
  for (const [i, value] of invalid.entries()) {
    const id = `ver_shape${i}`
    await writeFile(store.recordPath(id), JSON.stringify(value))
    await assert.rejects(() => store.getRecord(id), error => error.status === 409)
  }
  const listed = await store.listRecords('verification')
  assert.deepEqual(listed.records, [])
  assert.deepEqual(listed.unreadable.sort(), invalid.map((_, i) => `ver_shape${i}`))
})

test('indexed originals retain digest and kind binding and missing files remain unreadable', async t => {
  const { store } = await open(t)
  await store.claim(store.instanceId)
  const id = 'ver_integrity1'
  const { record: original } = await store.appendRecord(record({ id, result: 'failed' }))
  for (const patch of [{ result: 'passed' }, { kind: 'decision' }]) {
    await writeFile(store.recordPath(id), JSON.stringify({ ...original, ...patch }))
    assert.deepEqual((await store.listRecords('verification')).unreadable, [id])
    assert.deepEqual((await store.listRecords('verification')).records, [])
    await assert.rejects(() => store.getRecord(id), error => error.status === 409)
  }
  await rm(store.recordPath(id))
  assert.deepEqual((await store.listRecords('verification')).unreadable, [id])
  assert.deepEqual((await store.listRecords('exception')).unreadable, [])
  await writeFile(store.recordPath(id), JSON.stringify(original))
  assert.deepEqual((await store.listRecords('verification')).unreadable, [])
  assert.deepEqual((await store.listRecords('verification')).records, [original])
})

test('所有权：活进程占有时拒绝,进程死亡后可接管,释放后可再取', async t => {
  const { dir } = await open(t)
  const foreign = new WorkflowStore({ stateDir: dir, goalId: 'G-000007', pid: 5001, isAlive: () => true })
  await foreign.load()
  await foreign.claim('engine-a')
  const contender = new WorkflowStore({ stateDir: dir, goalId: 'G-000007', pid: 5002, isAlive: () => true })
  await contender.load()
  const refused = await contender.claim('engine-b')
  assert.equal(refused.ok, false)
  assert.equal(refused.owner.instanceId, 'engine-a')
  // F7：claim 被拒之后，写入也必须被拒——否则所有权只是初始化时的一次性检查。
  await assert.rejects(() => contender.appendRecord(record({ id: 'ver_fenced01' })), /所有权已变/)
  await assert.rejects(() => contender.atomic(state => state), /所有权已变/)
  await foreign.release()
  assert.equal((await contender.claim('engine-b')).ok, true)

  // A crashed engine leaves its pid behind: a dead pid is reclaimable.
  await writeFile(join(dir, 'workflow', 'G-000007', 'state.json'), JSON.stringify({
    ...JSON.parse(await readFile(join(dir, 'workflow', 'G-000007', 'state.json'), 'utf8')),
    owner: { instanceId: 'engine-dead', pid: 999999, at: '2026-12-01T00:00:00.000Z' },
  }))
  const recovered = new WorkflowStore({ stateDir: dir, goalId: 'G-000007', pid: 5003, isAlive: () => false })
  await recovered.load()
  assert.equal((await recovered.claim('engine-c')).ok, true)
})

test('损坏的 state.json 备份后重建,记录目录不动', async t => {
  const dir = await tempDir(t)
  await mkdir(join(dir, 'workflow', 'G-000007', 'records'), { recursive: true })
  await writeFile(join(dir, 'workflow', 'G-000007', 'state.json'), '{broken')
  const store = new WorkflowStore({ stateDir: dir, goalId: 'G-000007' })
  t.after(() => store.close())
  const loaded = await store.load()
  assert.equal(loaded.created, true)
  assert.equal(loaded.corrupt, true)
  assert.equal(store.state.goalId, 'G-000007')
  assert.equal(store.state.schemaVersion, 1)
  // F8：损坏的台账进入阻塞状态，恢复前不能写入、也不能当新建目标继续推进。
  assert.equal(store.state.status, 'blocked')
  await assert.rejects(() => store.appendRecord(record({ id: 'ver_blocked01' })), /阻塞状态/)
  await assert.rejects(() => store.atomic(state => state), /阻塞状态/)
  // 显式恢复（人工确认）之后才允许写入。
  const recovered = await store.recover({ reason: '人工核对后恢复' })
  assert.equal(recovered.recovered, true)
  assert.equal((await store.appendRecord(record({ id: 'ver_recovered01' }))).created, true)
})

test('explicit malformed ledger structures block before budget normalization and reads never repair them', async t => {
  const { dir, store } = await open(t)
  const original = JSON.parse(await readFile(store.file, 'utf8'))
  const cases = [
    ['nodes object', state => { state.nodes = {} }],
    ['null node', state => { state.nodes = [null] }],
    ['duplicate nodes', state => { state.nodes = [{ id: 'a' }, { id: 'a' }] }],
    ['contract array', state => { state.contract = [] }],
    ['acs object', state => { state.contract = { acs: {} } }],
    ['null AC', state => { state.contract = { acs: [null] } }],
    ['duplicate AC', state => { state.contract = { acs: [{ id: 'AC-1' }, { id: 'ac-1' }] } }],
    ['refs object', state => { state.recordRefs = {} }],
    ['null ref', state => { state.recordRefs = [null] }],
    ['null finding', state => { state.findings = [null] }],
    ['intentions object', state => { state.intentions = {} }],
    ['waits object', state => { state.waits = {} }],
    ['wait totals array', state => { state.waitTotals = [] }],
    ['budget null', state => { state.budget = null }],
    ['tokens unknown', state => { state.budget.tokens = 'unknown' }],
    ['tokens null', state => { state.budget.tokens = null }],
    ['negative count', state => { state.budget.agentRuns = -1 }],
    ['limits object required', state => { state.budget.limits = [] }],
    ['string limit silently unlimited', state => { state.budget.limits = { tokens: '100' } }],
    ['reservations object', state => { state.budget.reservations = { lost: { state: 'consumed' } } }],
    ['accounting holds object', state => { state.budget.accountingHolds = {} }],
    ['null reservation', state => { state.budget.reservations = [null] }],
    ['unknown reservation state', state => { state.budget.reservations = [{ id: 'a', state: 'maybe', tokens: 0 }] }],
    ['duplicate reservations', state => { state.budget.reservations = [{ id: 'a', state: 'reserved' }, { id: 'a', state: 'consumed' }] }],
    ['reported total missing', state => { delete state.budget.tokens; state.budget.reservations = [{ id: 'a', state: 'consumed', tokens: 10, usageReported: true }] }],
    ['usage waiver reserved', state => { state.budget.reservations = [{ id: 'a', state: 'reserved', tokens: 0,
      usageWaiver: { decisionRef: 'dec_1', actor: { kind: 'operator', id: 'op' }, at: 'today', reason: 'x' } }] }],
    ['usage waiver missing reason', state => { state.budget.reservations = [{ id: 'a', state: 'consumed', tokens: 0,
      usageReported: false, usageWaiver: { decisionRef: 'dec_1', actor: { kind: 'operator', id: 'op' }, at: 'today' } }] }],
    ['usage waiver without actor', state => { state.budget.reservations = [{ id: 'a', state: 'unknown', tokens: 0,
      usageWaiver: { decisionRef: 'dec_1', at: 'today', reason: 'x' } }] }],
    ['usage waiver actor null', state => { state.budget.reservations = [{ id: 'a', state: 'unknown', tokens: 0,
      usageWaiver: { decisionRef: 'dec_1', actor: null, at: 'today', reason: 'x' } }] }],
    ['usage waiver actor empty', state => { state.budget.reservations = [{ id: 'a', state: 'unknown', tokens: 0,
      usageWaiver: { decisionRef: 'dec_1', actor: '', at: 'today', reason: 'x' } }] }],
    ['usage waiver actor blank', state => { state.budget.reservations = [{ id: 'a', state: 'unknown', tokens: 0,
      usageWaiver: { decisionRef: 'dec_1', actor: '   ', at: 'today', reason: 'x' } }] }],
    ['usage waiver actor number', state => { state.budget.reservations = [{ id: 'a', state: 'unknown', tokens: 0,
      usageWaiver: { decisionRef: 'dec_1', actor: 7, at: 'today', reason: 'x' } }] }],
    ['usage waiver actor boolean', state => { state.budget.reservations = [{ id: 'a', state: 'unknown', tokens: 0,
      usageWaiver: { decisionRef: 'dec_1', actor: true, at: 'today', reason: 'x' } }] }],
    ['usage waiver actor array', state => { state.budget.reservations = [{ id: 'a', state: 'unknown', tokens: 0,
      usageWaiver: { decisionRef: 'dec_1', actor: ['operator'], at: 'today', reason: 'x' } }] }],
    ['usage waiver actor empty object', state => { state.budget.reservations = [{ id: 'a', state: 'unknown', tokens: 0,
      usageWaiver: { decisionRef: 'dec_1', actor: {}, at: 'today', reason: 'x' } }] }],
    ['usage waiver actor blank object values', state => { state.budget.reservations = [{ id: 'a', state: 'unknown', tokens: 0,
      usageWaiver: { decisionRef: 'dec_1', actor: { kind: '', id: '   ' }, at: 'today', reason: 'x' } }] }],
    ['usage waiver actor non-string object values', state => { state.budget.reservations = [{ id: 'a', state: 'unknown', tokens: 0,
      usageWaiver: { decisionRef: 'dec_1', actor: { kind: 1, id: null }, at: 'today', reason: 'x' } }] }],
    ['owner string', state => { state.owner = 'lost-owner' }],
    ['missing owner', state => { delete state.owner }],
    ['missing index', state => { delete state.recordRefs }],
    ['missing revision', state => { delete state.revision }],
    ['missing budget', state => { delete state.budget }],
    ['missing token total without reservations', state => { delete state.budget.tokens }],
  ]
  for (const [name, mutate] of cases) await t.test(name, async () => {
    const state = structuredClone(original); mutate(state)
    const bytes = JSON.stringify(state)
    await writeFile(store.file, bytes)
    const reader = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
    assert.equal((await reader.load({ readOnly: true })).unavailable, true)
    assert.equal(reader.blocked, true)
    assert.match(reader.readProblem, /结构|不可读/)
    await assert.rejects(reader.reserveAttempt({ id: 'must-not-run' }), /阻塞/)
    assert.equal(await readFile(store.file, 'utf8'), bytes)
  })
})

test('writable loading preserves the malformed budget in a backup and stays blocked', async t => {
  const { dir, store } = await open(t)
  const invalid = JSON.parse(await readFile(store.file, 'utf8'))
  invalid.budget.reservations = { unknown: { state: 'consumed' } }
  const original = JSON.stringify(invalid)
  await writeFile(store.file, original)
  const writer = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  assert.equal((await writer.load()).corrupt, true)
  assert.equal(writer.blocked, true)
  const backup = (await readdir(writer.dir)).find(name => name.startsWith('state.corrupt-'))
  assert.equal(await readFile(join(writer.dir, backup), 'utf8'), original)
  await assert.rejects(writer.reserveAttempt({ id: 'must-not-run' }), /阻塞/)
})

test('legacy omitted fields stay readable and a restored unknown-usage reservation stays visible', async t => {
  const { dir, store } = await open(t)
  // Exact original schema-1 core (fd9415f): limits/reservations/tickets/findings/waits were added later.
  const legacy = { schemaVersion: 1, goalId: store.goalId, revision: 1, status: 'active', owner: null,
    contract: null, nodes: [], intentions: [], recordRefs: [], budget: { agentRuns: 1, tokens: 42, iterations: 1, stops: 0 } }
  await writeFile(store.file, JSON.stringify(legacy))
  const reader = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  assert.equal((await reader.load({ readOnly: true })).unavailable, undefined)
  assert.equal(reader.budgetSummary().tokens, 42)
  assert.equal(reader.budgetSummary().waivableReservations, undefined)
  legacy.budget = { ...legacy.budget, limits: { tokens: 100 }, reservations: [
    { id: 'unknown-worker', state: 'consumed', tokens: 0, usageReported: false } ] }
  await writeFile(store.file, JSON.stringify(legacy))
  assert.equal((await reader.load({ readOnly: true })).unavailable, undefined)
  assert.equal(reader.budgetSummary().tokenAccounting, 'partial')
  assert.equal(reader.budgetSummary().availableTokens, undefined)
  assert.equal(reader.budgetSummary().tokenHold, undefined)
  assert.equal(reader.budgetSummary().tokens, 42)
  assert.deepEqual(reader.budgetSummary().unknownUsageAttempts, ['unknown-worker'])
})

test('AC-WF-WAIVE-HARDEN-03：合法 usageWaiver 与无豁免旧预留重载可读且不 blocked', async t => {
  const { dir, store } = await open(t)
  const legal = JSON.parse(await readFile(store.file, 'utf8'))
  legal.budget.limits = { tokens: 100 }
  legal.budget.reservations = [
    { id: 'object-actor', state: 'consumed', tokens: 3, usageReported: false,
      usageWaiver: { decisionRef: 'dec_obj', actor: { kind: 'operator', id: 'op-1' },
        at: '2026-12-14T00:00:00.000Z', reason: '人工核对' } },
    { id: 'string-actor', state: 'unknown', tokens: 0,
      usageWaiver: { decisionRef: 'dec_str', actor: 'operator:op-2',
        at: '2026-12-14T00:00:00.000Z', reason: '人工核对' } },
    { id: 'legacy-no-waiver', state: 'consumed', tokens: 0, usageReported: true },
  ]
  const bytes = JSON.stringify(legal)
  await writeFile(store.file, bytes)
  const reader = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  t.after(() => reader.close())
  const loaded = await reader.load({ readOnly: true })
  assert.equal(loaded.unavailable, undefined)
  assert.equal(reader.blocked, false)
  assert.equal(reader.readProblem, undefined)
  const summary = reader.budgetSummary()
  assert.deepEqual(summary.unknownUsageAttempts, ['object-actor', 'string-actor'])
  assert.deepEqual(summary.reservations.find(entry => entry.id === 'object-actor').usageWaiver.actor,
    { kind: 'operator', id: 'op-1' })
  assert.equal(summary.reservations.find(entry => entry.id === 'string-actor').usageWaiver.actor, 'operator:op-2')
  assert.equal(summary.reservations.find(entry => entry.id === 'legacy-no-waiver').usageWaiver, undefined)
  assert.equal(await readFile(store.file, 'utf8'), bytes, '只读重载不补字段、不修复')
  await reader.claim(reader.instanceId)
  await reader.settleAttempt('string-actor', 'consumed', 45)
  await reader.release()
  const reopened = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  t.after(() => reopened.close())
  assert.equal((await reopened.load({ readOnly: true })).unavailable, undefined)
  const recovered = reopened.budgetSummary().reservations.find(entry => entry.id === 'string-actor')
  assert.equal(recovered.tokens, 45)
  assert.equal(recovered.usageWaiver.decisionRef, 'dec_str')
})

test('非法 id 的台账与记录直接拒绝', async t => {
  assert.throws(() => new WorkflowStore({ stateDir: '/tmp', goalId: '../etc' }), error => error.status === 400)
  const { store } = await open(t)
  await assert.rejects(() => store.appendRecord(record({ id: '../escape' })), error => error.status === 400)
  await assert.rejects(() => store.appendRecord(record({ kind: 'Not A Kind' })), error => error.status === 400)
})

test('R05：同进程的新实例接管后,旧实例的写入被代次栅栏挡住', async t => {
  const { dir } = await open(t)
  const old = new WorkflowStore({ stateDir: dir, goalId: 'G-000007', pid: 5009, isAlive: () => true })
  await old.load()
  assert.equal((await old.claim('engine-old')).ok, true)
  const fresh = new WorkflowStore({ stateDir: dir, goalId: 'G-000007', pid: 5009, isAlive: () => true })
  await fresh.load()
  // Same pid: only the generation says who owns it, so a pid check cannot admit the old instance back.
  assert.equal((await fresh.claim('engine-new')).ok, true)
  // The new instance owns generation 2; the old one is fenced off even though it is the same pid.
  assert.equal((await fresh.appendRecord(record({ id: 'ver_fresh01' }))).created, true)
  await assert.rejects(() => old.appendRecord(record({ id: 'ver_zombie01' })), /所有权已变/)
})

test('released ownership never reuses a generation that can revive an older stable instance id', async t => {
  const { dir, store: old } = await open(t)
  await old.claim(old.goalId)
  const second = new WorkflowStore({ stateDir: dir, goalId: old.goalId })
  await second.load({ readOnly: true }); await second.claim(old.goalId)
  assert.equal(second.generation, 2)
  await second.release()
  assert.equal(JSON.parse(await readFile(old.file, 'utf8')).owner, null)
  const third = new WorkflowStore({ stateDir: dir, goalId: old.goalId })
  await third.load({ readOnly: true }); await third.claim(old.goalId)
  assert.equal(third.generation, 3)
  await third.atomic(state => { state.summary = 'latest durable owner' })
  const bytes = await readFile(old.file, 'utf8')
  await assert.rejects(old.atomic(state => { state.summary = 'stale overwrite' }), /所有权已变/)
  assert.equal(await readFile(old.file, 'utf8'), bytes)
  await third.release(); await third.claim(old.goalId)
  assert.equal(third.generation, 4)
})

test('legacy owner generations seed a durable high-water mark through release and explicit recovery', async t => {
  const { dir, store } = await open(t)
  const legacy = JSON.parse(await readFile(store.file, 'utf8'))
  legacy.owner = { instanceId: 'legacy', pid: process.pid, generation: 40, at: '2026-12-01' }
  delete legacy.ownerGeneration
  await writeFile(store.file, JSON.stringify(legacy))
  await store.load({ readOnly: true }); await store.claim('current')
  assert.equal(store.generation, 41)
  assert.equal(store.state.ownerGeneration, 41)
  await store.release()
  const reopened = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  await reopened.load({ readOnly: true }); await reopened.claim('reopened')
  assert.equal(reopened.generation, 42)
  await reopened.atomic(state => { state.status = 'blocked' })
  reopened.blocked = true
  await reopened.recover({ reason: 'checked original' })
  assert.equal(reopened.generation, 43)
  assert.equal(JSON.parse(await readFile(store.file, 'utf8')).ownerGeneration, 43)
})

test('invalid or exhausted ownership counters never round into a reusable generation', async t => {
  const { store } = await open(t)
  const original = JSON.parse(await readFile(store.file, 'utf8'))
  for (const value of [-1, 1.5, '2', null, Number.MAX_SAFE_INTEGER + 1]) {
    const bytes = JSON.stringify({ ...original, ownerGeneration: value })
    await writeFile(store.file, bytes)
    await store.load({ readOnly: true })
    assert.equal(store.blocked, true)
    assert.match(store.readProblem, /ownerGeneration/)
    await assert.rejects(store.claim('never'), error => error.status === 409)
    assert.equal(await readFile(store.file, 'utf8'), bytes)
  }
  const bytes = JSON.stringify({ ...original, ownerGeneration: Number.MAX_SAFE_INTEGER })
  await writeFile(store.file, bytes)
  await store.load({ readOnly: true })
  assert.equal(store.blocked, false)
  await assert.rejects(store.claim('never'), error => error.status === 409)
  assert.equal(store.generation, null)
  assert.equal(await readFile(store.file, 'utf8'), bytes)
})

test('R05：两个实例并发 claim 只有一个成功,另一个被明确拒绝', async t => {
  const { dir } = await open(t)
  const a = new WorkflowStore({ stateDir: dir, goalId: 'G-000007', pid: 5010, isAlive: () => true })
  const b = new WorkflowStore({ stateDir: dir, goalId: 'G-000007', pid: 5011, isAlive: () => true })
  await Promise.all([a.load(), b.load()])
  const results = await Promise.all([a.claim('engine-a'), b.claim('engine-b')])
  assert.equal(results.filter(result => result.ok).length, 1)
  const loser = results[0].ok ? b : a
  await assert.rejects(() => loser.appendRecord(record({ id: 'ver_race01' })), /所有权已变/)
})

test('an aged live write lock cannot be stolen to overwrite a newer ownership generation', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.goalId)
  const fresh = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  await fresh.load({ readOnly: true })
  const acquire = fresh.acquireLock.bind(fresh)
  fresh.acquireLock = () => acquire({ timeoutMs: 40 })
  let enter, resume
  const entered = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { resume = resolve })
  const write = store.write.bind(store)
  store.write = async () => { enter(); await gate; await write() }
  const pending = store.atomic(state => { state.summary = 'durable first writer' })
  await entered
  const aged = new Date(Date.now() - 11000)
  await utimes(join(store.dir, 'owner.lock'), aged, aged)
  try { await assert.rejects(fresh.claim(store.goalId), error => error.status === 409) }
  finally { resume(); await pending; store.write = write }
  const disk = JSON.parse(await readFile(store.file, 'utf8'))
  assert.equal(disk.owner.generation, 1)
  assert.equal(disk.summary, 'durable first writer')
  await fresh.claim(store.goalId)
  assert.equal(fresh.generation, 2)
  assert.equal(fresh.state.summary, disk.summary)
})

test('dead lock reclamation serializes contenders and retains one live holder', async t => {
  const { dir, store } = await open(t), lock = join(store.dir, 'owner.lock')
  await mkdir(lock)
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: 2147483647, token: 'dead-process' }))
  const aged = new Date(Date.now() - 11000)
  await utimes(lock, aged, aged)
  const other = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  const results = await Promise.allSettled([store.acquireLock({ timeoutMs: 60 }), other.acquireLock({ timeoutMs: 60 })])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(results.filter(result => result.status === 'rejected' && result.reason.status === 409).length, 1)
  await results.find(result => result.status === 'fulfilled').value()
  assert.equal((await readdir(store.dir)).includes('owner.reclaim.lock'), false)
  const release = await other.acquireLock({ timeoutMs: 60 }); await release()
})

test('an old release callback cannot remove its successor lock', async t => {
  const { store } = await open(t)
  const oldRelease = await store.acquireLock()
  await oldRelease()
  const currentRelease = await store.acquireLock()
  await oldRelease()
  try { await assert.rejects(store.acquireLock({ timeoutMs: 40 }), error => error.status === 409) }
  finally { await currentRelease() }
})

test('queued workflow mutations, originals and recovery reject after close instead of acknowledging dropped writes', async t => {
  for (const kind of ['atomic', 'original', 'recover']) await t.test(kind, async t => {
    const { store } = await open(t)
    await store.claim('old-engine')
    if (kind === 'recover') { await store.atomic(state => { state.status = 'blocked' }); store.blocked = true }
    const before = await readFile(store.file, 'utf8'), state = JSON.stringify(store.state)
    let enter, resume
    const entered = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { resume = resolve })
    const holding = store.queue(async () => { enter(); await gate })
    await entered
    let mutated = false
    const pending = kind === 'atomic' ? store.atomic(value => { mutated = true; value.summary = 'dropped' })
      : kind === 'original' ? store.appendRecord(record({ id: 'ver_queued_close' })) : store.recover({ reason: 'queued recovery' })
    store.close()
    const rejected = assert.rejects(pending, error => error.status === 409)
    resume(); await holding; await rejected
    assert.equal(mutated, false)
    assert.equal(JSON.stringify(store.state), state)
    assert.equal(await readFile(store.file, 'utf8'), before)
    if (kind === 'original') await assert.rejects(readFile(store.recordPath('ver_queued_close')), { code: 'ENOENT' })
  })
})

test('closing while a workflow mutator awaits rejects and rolls back before any successful acknowledgement', async t => {
  const { store } = await open(t)
  await store.claim('old-engine')
  const before = await readFile(store.file, 'utf8'), state = JSON.stringify(store.state)
  let enter, resume
  const entered = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { resume = resolve })
  const pending = store.atomic(async value => { value.summary = 'not committed'; enter(); await gate })
  await entered
  store.close()
  const rejected = assert.rejects(pending, error => error.status === 409)
  resume(); await rejected
  assert.equal(JSON.stringify(store.state), state)
  assert.equal(await readFile(store.file, 'utf8'), before)
})

test('aged locks without a verifiable process identity remain blocked for manual inspection', async t => {
  for (const [kind, content] of [['missing', null], ['damaged', '{damaged lock owner'],
    ['probe-unavailable', JSON.stringify({ pid: 2147483647, token: 'unavailable-process' })]]) await t.test(kind, async t => {
    const { store } = await open(t), lock = join(store.dir, 'owner.lock')
    await mkdir(lock)
    if (content !== null) await writeFile(join(lock, 'owner.json'), content)
    if (kind === 'probe-unavailable') {
      const kill = process.kill
      t.mock.method(process, 'kill', (pid, signal) => {
        if (pid === 2147483647) throw Object.assign(new Error('process status unavailable'), { code: 'EIO' })
        return kill.call(process, pid, signal)
      })
    }
    const aged = new Date(Date.now() - 11000)
    await utimes(lock, aged, aged)
    await assert.rejects(store.acquireLock({ timeoutMs: 40 }), error => error.status === 409)
    assert.equal((await readdir(store.dir)).includes('owner.lock'), true)
    if (content !== null) assert.equal(await readFile(join(lock, 'owner.json'), 'utf8'), content)
  })
})

test('P1：在途的旧事务恢复写入时,不能覆盖新实例代次', async t => {
  const { dir } = await open(t)
  const old = new WorkflowStore({ stateDir: dir, goalId: 'G-000007', pid: 5105, isAlive: () => true })
  await old.load()
  assert.equal((await old.claim('engine-old')).ok, true)
  let release
  const gate = new Promise(resolve => { release = resolve })
  const inFlight = old.atomic(async state => {
    state.outcome = 'passed'
    await gate
    return 'old'
  })
  const fresh = new WorkflowStore({ stateDir: dir, goalId: 'G-000007', pid: 5105, isAlive: () => true })
  await fresh.load()
  assert.equal((await fresh.claim('engine-new')).ok, true)
  release()
  await assert.rejects(() => inFlight, /所有权已变/)
  const disk = JSON.parse(await readFile(join(dir, 'workflow', 'G-000007', 'state.json'), 'utf8'))
  assert.equal(disk.owner.instanceId, 'engine-new')
  assert.equal(disk.owner.generation, 2, 'the stale write did not roll the owner back')
  assert.equal(disk.outcome, null, 'and it did not land its mutation either')
})

test('F07：预算恰好耗尽时，同一稳定动作的预留仍可找回（恢复不是新尝试）', async t => {
  const { store } = await open(t)
  await store.claim(store.instanceId)
  await store.atomic(state => { state.budget.limits = { agentRuns: 1 }; return state })
  const first = await store.reserveAttempt({ id: 'action-1', nodeId: 'implement' })
  assert.equal(first.ok, true)
  const replay = await store.reserveAttempt({ id: 'action-1', nodeId: 'implement' })
  assert.equal(replay.ok, true)
  assert.equal(replay.created, false)
  assert.equal(store.budgetSummary().agentRuns, 1, '找回已有预留不会再次计数')
  const other = await store.reserveAttempt({ id: 'action-2' })
  assert.equal(other.ok, false)
  assert.equal(other.limit, 'agentRuns')
})

test('F07：released 预留按同一键重新武装，并重新受限', async t => {
  const { store } = await open(t)
  await store.claim(store.instanceId)
  await store.atomic(state => { state.budget.limits = { agentRuns: 1 }; return state })
  assert.equal((await store.reserveAttempt({ id: 'action-1' })).ok, true)
  await store.settleAttempt('action-1', 'released')
  const rearmed = await store.reserveAttempt({ id: 'action-1' })
  assert.equal(rearmed.ok, true)
  assert.equal(rearmed.rearmed, true)
  assert.equal(store.budgetSummary().agentRuns, 1)
  const denied = await store.reserveAttempt({ id: 'action-2' })
  assert.equal(denied.ok, false)
})

test('P0 独立程序活动占用池槽位但不占 Agent/token 预算，接管遗留程序预留转 unknown', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  await store.atomic(state => { state.budget.limits = { tokens: 10, agentRuns: 1 }; return state })
  const reserved = await store.reserveProgramSlot({ id: 'program:a', nodeId: 'full-verify' })
  assert.equal(reserved.ok, true)
  const summary = store.budgetSummary()
  assert.equal(summary.agentRuns, 0, '程序活动不计 Agent 启动次数')
  assert.equal(summary.tokens, 0)
  assert.equal(summary.availableTokens, undefined)
  assert.equal(summary.reservations.find(entry => entry.id === 'program:a').kind, 'program')
  const status = poolStatus({ goalId: 'G-000007', config: { executor: { maxConcurrent: 1 } }, workflowStore: store })
  assert.equal(status.active, 1)
  assert.equal(poolFull(status), true)
  assert.equal(activePoolOccupants({ goalId: 'G-000007', workflowStore: store })[0].kind, 'program')
  // A program slot never consumes the model token balance: an agent reservation can still start.
  assert.equal((await store.reserveAttempt({ id: 'worker:a' })).ok, true)
  await store.settleAttempt('worker:a', 'consumed', 4)
  assert.equal((await store.settleProgramSlot('program:a', 'consumed')).reservation.state, 'consumed')
  assert.equal(poolStatus({ goalId: 'G-000007', config: { executor: { maxConcurrent: 1 } }, workflowStore: store }).active, 0)
  const rearmed = await store.reserveProgramSlot({ id: 'program:a', nodeId: 'full-verify' })
  assert.equal(rearmed.ok, true)
  assert.equal(rearmed.rearmed, true)
  const restarted = new WorkflowStore({ stateDir: dir, goalId: 'G-000007', pid: 6000, isAlive: () => false })
  await restarted.load()
  assert.equal((await restarted.claim('engine-new')).ok, true)
  t.after(() => restarted.close())
  const after = restarted.budgetSummary()
  assert.equal(after.reservations.find(entry => entry.id === 'program:a').state, 'unknown')
  assert.equal(after.unknownUsageAttempts.includes('program:a'), false)
  assert.equal(poolStatus({ goalId: 'G-000007', config: { executor: { maxConcurrent: 1 } }, workflowStore: restarted }).active, 1)
})

test('P0 未知程序槽位人工核对：仅 unknown 可核对，记录结论并放回停在 program-reconcile 的节点', async t => {
  const { store } = await open(t)
  await store.claim(store.instanceId)
  await store.atomic(state => {
    state.status = 'waiting'
    state.nodes = [{ id: 'deliver', status: 'waiting-external', lastError: { class: 'environment', reason: '结果未知',
      reasonI18n: { code: 'workflow.program-reconcile' } } }]
    return state
  })
  assert.equal((await store.reserveProgramSlot({ id: 'program:deliver', nodeId: 'deliver' })).ok, true)
  const slotOf = id => store.ensureLoaded().budget.reservations.find(entry => entry.id === id)
  // A live reserved slot settles normally; it cannot be reconciled by hand.
  const reserved = await store.reconcileProgramSlot({ id: 'program:deliver', outcome: 'released',
    decisionRef: 'dec-1', actor: 'operator', reason: '不应生效' })
  assert.equal(reserved.ok, false); assert.equal(reserved.reason, 'reserved')
  await store.atomic(state => { state.budget.reservations.find(entry => entry.id === 'program:deliver').state = 'unknown'; return state })
  const expected = usageSnapshotOf(slotOf('program:deliver'))
  // A stale snapshot is refused without touching the slot or the node.
  const stale = await store.reconcileProgramSlot({ id: 'program:deliver', outcome: 'released', decisionRef: 'dec-1',
    actor: 'operator', reason: '确认未执行', expected: { ...expected, state: 'reserved' } })
  assert.equal(stale.ok, false); assert.equal(stale.reason, 'changed')
  assert.equal(slotOf('program:deliver').state, 'unknown')
  const operator = { kind: 'local-operator', id: 'operator' }
  const released = await store.reconcileProgramSlot({ id: 'program:deliver', outcome: 'released', decisionRef: 'dec-1',
    actor: operator, reason: '确认未执行', expected })
  assert.equal(released.ok, true); assert.equal(released.created, true)
  assert.equal(released.reservation.state, 'released')
  assert.deepEqual(released.reservation.programReconciliation,
    { decisionRef: 'dec-1', outcome: 'released', actor: operator, at: released.reservation.settledAt, reason: '确认未执行' })
  const reopened = store.ensureLoaded().nodes.find(entry => entry.id === 'deliver')
  assert.equal(reopened.status, 'pending'); assert.equal(reopened.lastError, null)
  assert.equal(store.ensureLoaded().status, 'active')
  // The same decision replays; a second decision for the same slot is refused.
  const replay = await store.reconcileProgramSlot({ id: 'program:deliver', outcome: 'consumed', decisionRef: 'dec-1',
    actor: 'other', reason: '不同内容' })
  assert.equal(replay.ok, true); assert.equal(replay.created, false)
  assert.equal(slotOf('program:deliver').state, 'released')
  const second = await store.reconcileProgramSlot({ id: 'program:deliver', outcome: 'consumed', decisionRef: 'dec-2',
    actor: 'operator', reason: '重复核对' })
  assert.equal(second.ok, false); assert.equal(second.reason, 'already-reconciled')
  // Worker reservations and already settled program slots need no reconciliation.
  await store.reserveAttempt({ id: 'worker-x', nodeId: 'review' })
  assert.equal((await store.reconcileProgramSlot({ id: 'worker-x', outcome: 'released', decisionRef: 'dec-3',
    actor: 'operator', reason: 'x' })).reason, 'unknown-reservation')
  assert.equal((await store.reconcileProgramSlot({ id: 'missing', outcome: 'released', decisionRef: 'dec-3',
    actor: 'operator', reason: 'x' })).reason, 'unknown-reservation')
  assert.equal((await store.reserveProgramSlot({ id: 'program:other', nodeId: 'pr-ready' })).ok, true)
  await store.settleProgramSlot('program:other', 'consumed')
  assert.equal((await store.reconcileProgramSlot({ id: 'program:other', outcome: 'released', decisionRef: 'dec-4',
    actor: 'operator', reason: 'x' })).reason, 'not-unknown')
  // consumed records that the external action happened: tokens stay zero, usage is marked reported for the slot only.
  assert.equal((await store.reserveProgramSlot({ id: 'program:verdict', nodeId: 'full-verify' })).ok, true)
  await store.atomic(state => { state.budget.reservations.find(entry => entry.id === 'program:verdict').state = 'unknown'; return state })
  const consumed = await store.reconcileProgramSlot({ id: 'program:verdict', outcome: 'consumed', decisionRef: 'dec-5',
    actor: 'operator', reason: '确认外部动作已发生' })
  assert.equal(consumed.ok, true)
  assert.equal(consumed.reservation.state, 'consumed')
  assert.equal(consumed.reservation.usageReported, true)
  assert.equal(consumed.reservation.tokens, 0)
  // A consumed reconciliation confirms the external action already happened: the same action key cannot be re-armed.
  const refused = await store.reserveProgramSlot({ id: 'program:verdict', nodeId: 'full-verify' })
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, 'consumed')
  assert.equal(slotOf('program:verdict').state, 'consumed')
  assert.equal(slotOf('program:verdict').programReconciliation.decisionRef, 'dec-5')
  assert.equal((await store.reserveProgramSlot({ id: 'program:released', nodeId: 'full-verify' })).ok, true)
  await store.atomic(state => {
    state.budget.reservations.find(entry => entry.id === 'program:released').state = 'unknown'
    return state
  })
  const releasedDecision = await store.reconcileProgramSlot({ id: 'program:released', outcome: 'released', decisionRef: 'dec-6',
    actor: 'operator', reason: '确认未发生' })
  assert.equal(releasedDecision.ok, true)
  const rearmed = await store.reserveProgramSlot({ id: 'program:released', nodeId: 'full-verify' })
  assert.equal(rearmed.ok, true, 'a released reconciliation means the action never happened and may be re-armed')
  assert.equal('programReconciliation' in rearmed.reservation, false)
})

test('P0 真实子进程强杀：预留的程序槽位在接管时转为 unknown 占用，人工核对后才解除', async t => {
  const dir = await tempDir(t)
  const moduleUrl = new URL('./workflow-store.js', import.meta.url).href
  const script = `
    import { WorkflowStore } from ${JSON.stringify(moduleUrl)}
    const store = new WorkflowStore({ stateDir: process.argv[1], goalId: 'G-KILL' })
    await store.load()
    await store.claim('worker-live')
    await store.atomic(state => {
      state.status = 'waiting'
      state.nodes = [{ id: 'deliver', status: 'waiting-external', lastError: { class: 'environment', reason: '结果未知',
        reasonI18n: { code: 'workflow.program-reconcile' } } }]
      return state
    })
    const slot = await store.reserveProgramSlot({ id: 'program:deliver', nodeId: 'deliver' })
    console.log(slot.ok ? 'SLOT_RESERVED' : 'SLOT_FAILED')
    setInterval(() => {}, 1000)
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  let output = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  for (let attempt = 0; attempt < 200 && !output.includes('SLOT_RESERVED'); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.match(output, /SLOT_RESERVED/)
  const live = new WorkflowStore({ stateDir: dir, goalId: 'G-KILL' })
  await live.load()
  assert.equal((await live.claim('intruder')).ok, false, 'a live child process still owns the ledger')
  live.close()
  child.kill('SIGKILL')
  await new Promise(resolve => child.once('exit', resolve))
  const next = new WorkflowStore({ stateDir: dir, goalId: 'G-KILL' })
  await next.load()
  t.after(() => next.close())
  assert.equal((await next.claim('engine-new')).ok, true, 'a killed owner releases the ledger')
  const slot = next.ensureLoaded().budget.reservations.find(entry => entry.id === 'program:deliver')
  assert.equal(slot.state, 'unknown')
  assert.equal(poolStatus({ goalId: 'G-KILL', config: { executor: { maxConcurrent: 1 } }, workflowStore: next }).active, 1)
  const reconciled = await next.reconcileProgramSlot({ id: slot.id, outcome: 'released', decisionRef: 'dec-kill',
    actor: { kind: 'local-operator', id: 'local-operator' }, reason: '已确认子进程在外部动作前被强杀' })
  assert.equal(reconciled.ok, true)
  assert.equal(reconciled.reservation.state, 'released')
  const node = next.ensureLoaded().nodes.find(entry => entry.id === 'deliver')
  assert.equal(node.status, 'pending'); assert.equal(node.lastError, null)
  assert.equal(poolStatus({ goalId: 'G-KILL', config: { executor: { maxConcurrent: 1 } }, workflowStore: next }).active, 0)
})

test('未确认 worker 运行预留人工核对：consumed/released 结算、不可变 runReconciliation、幂等与守卫', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  const operator = { kind: 'local-operator', id: 'operator' }
  const seat = id => store.ensureLoaded().budget.reservations.find(entry => entry.id === id)
  const waitingNode = () => ({ id: 'implement', taskRole: 'implement', kind: 'bot', status: 'waiting-external',
    ticketId: 'tkt-1', runId: 'run-1', lastError: { class: 'environment', code: 'run-interrupted', reason: '运行退出未确认',
      reasonI18n: { code: 'workflow.ticket-run-interrupted-waiting' } } })
  await store.atomic(state => {
    state.status = 'waiting'
    state.budget.limits = { agentRuns: 3, tokens: 100 }
    state.nodes = [waitingNode()]
    return state
  })
  // Only unknown worker reservations can be reconciled; reserved, program and missing slots are refused.
  await store.reserveAttempt({ id: 'live', nodeId: 'implement', goalId: 'G-000007' })
  const reserved = await store.reconcileAttempt({ id: 'live', outcome: 'released', decisionRef: 'dec-live',
    actor: operator, reason: '不应生效' })
  assert.equal(reserved.ok, false); assert.equal(reserved.reason, 'reserved')
  await store.reserveProgramSlot({ id: 'program:x', nodeId: 'implement' })
  assert.equal((await store.reconcileAttempt({ id: 'program:x', outcome: 'released', decisionRef: 'dec-prog',
    actor: operator, reason: 'x' })).reason, 'unknown-reservation')
  assert.equal((await store.reconcileAttempt({ id: 'missing', outcome: 'released', decisionRef: 'dec-missing',
    actor: operator, reason: 'x' })).reason, 'unknown-reservation')
  await assert.rejects(() => store.reconcileAttempt({ id: 'live', outcome: 'released', decisionRef: 'dec-no-actor',
    reason: 'x' }), error => error.status === 400)
  // An unknown worker reservation with reported usage: stale snapshot refused, released returns slot and tokens.
  assert.equal((await store.reserveAttempt({ id: 'worker-1', nodeId: 'implement', goalId: 'G-000007',
    ticketId: 'tkt-1', runId: 'run-1' })).ok, true)
  await store.settleAttempt('worker-1', 'unknown', 30, { goalId: 'G-000007', nodeId: 'implement',
    ticketId: 'tkt-1', runId: 'run-1' })
  assert.equal(seat('worker-1').state, 'unknown')
  assert.equal(seat('worker-1').tokens, 30)
  assert.equal(seat('worker-1').usageReported, true)
  assert.equal(store.ensureLoaded().budget.agentRuns, 2)
  assert.equal(store.ensureLoaded().budget.tokens, 30)
  const snapshot = runReconcileSnapshotOf(seat('worker-1'))
  assert.deepEqual(Object.keys(snapshot).sort(),
    ['goalId', 'id', 'kind', 'nodeId', 'runId', 'settledAt', 'state', 'ticketId', 'tokens', 'usageReported'])
  assert.equal(snapshot.state, 'unknown'); assert.equal(snapshot.runId, 'run-1'); assert.equal(snapshot.ticketId, 'tkt-1')
  assert.equal(snapshot.tokens, 30); assert.equal(snapshot.usageReported, true)
  const stale = await store.reconcileAttempt({ id: 'worker-1', outcome: 'released', decisionRef: 'dec-1',
    actor: operator, reason: '确认未启动', expected: { ...snapshot, state: 'reserved' } })
  assert.equal(stale.ok, false); assert.equal(stale.reason, 'changed')
  assert.equal(seat('worker-1').state, 'unknown')
  const released = await store.reconcileAttempt({ id: 'worker-1', outcome: 'released', decisionRef: 'dec-1',
    actor: operator, reason: '  确认未启动  ', expected: snapshot })
  assert.equal(released.ok, true); assert.equal(released.created, true)
  const afterRelease = seat('worker-1')
  assert.equal(afterRelease.state, 'released')
  assert.equal(afterRelease.tokens, 0)
  assert.equal('usageReported' in afterRelease, false)
  assert.equal(afterRelease.runReconciliation.decisionRef, 'dec-1')
  assert.equal(afterRelease.runReconciliation.outcome, 'released')
  assert.deepEqual(afterRelease.runReconciliation.actor, operator)
  assert.equal(afterRelease.runReconciliation.at, afterRelease.settledAt)
  assert.equal(afterRelease.runReconciliation.reason, '确认未启动')
  assert.equal(afterRelease.runReconciliation.snapshot.state, 'unknown')
  assert.equal(afterRelease.runReconciliation.snapshot.tokens, 30)
  assert.equal(afterRelease.runReconciliation.snapshot.runId, 'run-1')
  let state = store.ensureLoaded()
  assert.equal(state.nodes[0].status, 'pending'); assert.equal(state.nodes[0].lastError, null)
  assert.equal(state.status, 'active')
  assert.equal(state.budget.agentRuns, 1)
  assert.equal(state.budget.tokens, 0)
  // Same decisionRef replays; another decision is refused; late confirmation cannot revive released.
  const replayRelease = await store.reconcileAttempt({ id: 'worker-1', outcome: 'consumed', decisionRef: 'dec-1',
    actor: { kind: 'other', id: 'other' }, reason: '不同内容' })
  assert.equal(replayRelease.ok, true); assert.equal(replayRelease.created, false)
  assert.equal(seat('worker-1').state, 'released')
  assert.equal((await store.reconcileAttempt({ id: 'worker-1', outcome: 'consumed', decisionRef: 'dec-2',
    actor: operator, reason: '重复核对' })).reason, 'already-reconciled')
  const lateRelease = await store.settleAttempt('worker-1', 'consumed', 90, { goalId: 'G-000007',
    nodeId: 'implement', ticketId: 'tkt-1', runId: 'run-1' })
  assert.equal(lateRelease.unchanged, true)
  assert.equal(seat('worker-1').state, 'released')
  assert.equal(store.ensureLoaded().budget.tokens, 0)
  // A released key may re-arm; re-arming clears the current reconciliation mark only, the record stays immutable.
  const rearmed = await store.reserveAttempt({ id: 'worker-1', nodeId: 'implement', goalId: 'G-000007',
    ticketId: 'tkt-1', runId: 'run-2' })
  assert.equal(rearmed.ok, true); assert.equal(rearmed.rearmed, true)
  assert.equal(seat('worker-1').state, 'reserved')
  assert.equal('runReconciliation' in seat('worker-1'), false)
  assert.equal('reconciledFrom' in seat('worker-1'), false)
  assert.equal(store.ensureLoaded().budget.agentRuns, 2)
  // Consumed with missing usage: keeps agentRuns, charges nothing, usage stays unknown and the run cannot re-arm.
  await store.settleAttempt('worker-1', 'unknown', undefined, { goalId: 'G-000007', nodeId: 'implement',
    ticketId: 'tkt-1', runId: 'run-2' })
  assert.equal(seat('worker-1').usageReported, false)
  await store.atomic(next => { next.status = 'waiting'; next.nodes[0] = waitingNode(); return next })
  const consumed = await store.reconcileAttempt({ id: 'worker-1', outcome: 'consumed', decisionRef: 'dec-3',
    actor: operator, reason: '确认运行已退出' })
  assert.equal(consumed.ok, true); assert.equal(consumed.created, true)
  const afterConsumed = seat('worker-1')
  assert.equal(afterConsumed.state, 'consumed')
  assert.equal(afterConsumed.reconciledFrom, 'unknown')
  assert.equal(afterConsumed.usageReported, false)
  assert.equal(afterConsumed.tokens, 0)
  assert.equal(afterConsumed.runReconciliation.outcome, 'consumed')
  assert.equal(afterConsumed.runReconciliation.snapshot.state, 'unknown')
  assert.equal(afterConsumed.runReconciliation.snapshot.usageReported, false)
  state = store.ensureLoaded()
  assert.equal(state.budget.agentRuns, 2)
  assert.equal(state.budget.tokens, 0)
  assert.equal(state.nodes[0].status, 'pending'); assert.equal(state.nodes[0].lastError, null)
  assert.equal(state.status, 'active')
  assert.ok(store.budgetSummary().unknownUsageAttempts.includes('worker-1'), 'missing usage stays unknown')
  const refusedRearm = await store.reserveAttempt({ id: 'worker-1', nodeId: 'implement', goalId: 'G-000007' })
  assert.equal(refusedRearm.ok, false); assert.equal(refusedRearm.reason, 'consumed')
  const lateConsumed = await store.settleAttempt('worker-1', 'consumed', 99, { goalId: 'G-000007',
    nodeId: 'implement', ticketId: 'tkt-1', runId: 'run-2' })
  assert.equal(lateConsumed.unchanged, true)
  assert.equal(seat('worker-1').tokens, 0)
  assert.equal(store.ensureLoaded().budget.tokens, 0)
  // Consumed with reported usage keeps existing usage counts without charging twice.
  assert.equal((await store.reserveAttempt({ id: 'worker-2', nodeId: 'implement', goalId: 'G-000007',
    ticketId: 'tkt-2', runId: 'run-3' })).ok, true)
  await store.settleAttempt('worker-2', 'unknown', 45, { goalId: 'G-000007', nodeId: 'implement',
    ticketId: 'tkt-2', runId: 'run-3' })
  await store.atomic(next => { next.status = 'waiting'; next.nodes[0] = waitingNode(); return next })
  const consumed2 = await store.reconcileAttempt({ id: 'worker-2', outcome: 'consumed', decisionRef: 'dec-4',
    actor: operator, reason: '确认已退出' })
  assert.equal(consumed2.ok, true)
  assert.equal(seat('worker-2').state, 'consumed')
  assert.equal(seat('worker-2').usageReported, true)
  assert.equal(seat('worker-2').tokens, 45)
  assert.equal(store.ensureLoaded().budget.tokens, 45)
  assert.equal(store.ensureLoaded().budget.agentRuns, 3)
  // A released/settled slot needs no second reconciliation; reconciliation survives reload validation.
  assert.equal((await store.reconcileAttempt({ id: 'worker-2', outcome: 'released', decisionRef: 'dec-5',
    actor: operator, reason: '重复' })).reason, 'already-reconciled')
  const reader = new WorkflowStore({ stateDir: dir, goalId: 'G-000007' })
  await reader.load({ readOnly: true })
  t.after(() => reader.close())
  assert.equal(reader.ensureLoaded().budget.reservations.find(entry => entry.id === 'worker-1')
    .runReconciliation.decisionRef, 'dec-3')
  assert.equal(reader.ensureLoaded().budget.reservations.find(entry => entry.id === 'worker-2')
    .runReconciliation.snapshot.tokens, 45)
})

test('未确认 worker 运行核对：失败或异常保留 accountingHolds，仅成功落账时清理', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  const operator = { kind: 'local-operator', id: 'operator' }
  await store.atomic(state => {
    state.status = 'waiting'
    state.nodes = [{ id: 'implement', kind: 'bot', status: 'waiting-external',
      ticketId: 'tkt-hold', runId: 'run-hold', lastError: { class: 'environment', code: 'run-interrupted', reason: '退出未确认' } }]
    return state
  })
  assert.equal((await store.reserveAttempt({ id: 'worker-hold', nodeId: 'implement', goalId: 'G-000007',
    ticketId: 'tkt-hold', runId: 'run-hold' })).ok, true)
  await store.settleAttempt('worker-hold', 'unknown', 20, { goalId: 'G-000007', nodeId: 'implement',
    ticketId: 'tkt-hold', runId: 'run-hold' })
  store.accountingHolds.add('worker-hold')
  await store.atomic(state => state)
  assert.deepEqual(store.ensureLoaded().budget.accountingHolds, ['worker-hold'])
  const snapshot = runReconcileSnapshotOf(store.ensureLoaded().budget.reservations
    .find(entry => entry.id === 'worker-hold'))
  // A guard refusal (stale snapshot) must not clear the in-memory or persisted accounting hold.
  const stale = await store.reconcileAttempt({ id: 'worker-hold', outcome: 'released', decisionRef: 'dec-hold-1',
    actor: operator, reason: '依据', expected: { ...snapshot, tokens: 99 } })
  assert.equal(stale.ok, false); assert.equal(stale.reason, 'changed')
  assert.equal(store.accountingHolds.has('worker-hold'), true)
  assert.ok(store.ensureLoaded().budget.accountingHolds.includes('worker-hold'))
  const reader = new WorkflowStore({ stateDir: dir, goalId: 'G-000007' })
  await reader.load({ readOnly: true })
  assert.ok(reader.ensureLoaded().budget.accountingHolds.includes('worker-hold'))
  reader.close()
  // A persistence exception must restore the in-memory hold and leave the durable hold untouched.
  const originalWrite = store.writeFenced.bind(store)
  store.writeFenced = async () => { throw new Error('simulated durable write failure') }
  await assert.rejects(() => store.reconcileAttempt({ id: 'worker-hold', outcome: 'released',
    decisionRef: 'dec-hold-2', actor: operator, reason: '确认未启动', expected: snapshot }),
  /simulated durable write failure/)
  store.writeFenced = originalWrite
  assert.equal(store.accountingHolds.has('worker-hold'), true)
  assert.ok(store.ensureLoaded().budget.accountingHolds.includes('worker-hold'))
  assert.equal(store.ensureLoaded().budget.reservations.find(entry => entry.id === 'worker-hold').state, 'unknown')
  // Only a successful reconciliation clears the hold from memory and disk.
  const done = await store.reconcileAttempt({ id: 'worker-hold', outcome: 'released', decisionRef: 'dec-hold-3',
    actor: operator, reason: '确认未启动', expected: snapshot })
  assert.equal(done.ok, true); assert.equal(done.created, true)
  assert.equal(store.accountingHolds.has('worker-hold'), false)
  assert.equal((store.ensureLoaded().budget.accountingHolds ?? []).includes('worker-hold'), false)
  const after = new WorkflowStore({ stateDir: dir, goalId: 'G-000007' })
  await after.load({ readOnly: true })
  assert.equal((after.ensureLoaded().budget.accountingHolds ?? []).includes('worker-hold'), false)
  after.close()
})

test('AC-033：节点等待区间在离开等待时落账，指标可长期累计', async t => {
  let clock = Date.parse('2026-12-09T00:00:00.000Z')
  const { store } = await open(t, { now: () => new Date(clock).toISOString() })
  await store.claim(store.instanceId)
  await store.atomic(state => {
    state.nodes = [{ id: 'review', status: 'running', lastError: null, waitingSince: null }]
    return state
  })
  await store.patchNode('review', { status: 'waiting-external', lastError: { reason: 'CI 还没绿' } })
  clock += 5000
  await store.patchNode('review', { status: 'pending', lastError: null })
  const waits = store.ensureLoaded().waits
  assert.equal(waits.length, 1)
  assert.equal(waits[0].nodeId, 'review')
  assert.equal(waits[0].status, 'waiting-external')
  assert.equal(waits[0].ms, 5000)
  assert.equal(waits[0].reason, 'CI 还没绿')
})

test('F01/AC-033：报告用量幂等，未上报用量仍允许新尝试', async t => {
  const { store } = await open(t)
  await store.claim(store.instanceId)
  assert.equal((await store.reserveAttempt({ id: 'action-1' })).ok, true)
  assert.equal((await store.settleAttempt('action-1', 'consumed', 60)).ok, true)
  await store.settleAttempt('action-1', 'consumed', 60)
  assert.equal((await store.reserveAttempt({ id: 'action-2' })).ok, true)
  assert.equal((await store.reserveAttempt({ id: 'unknown-usage' })).ok, true)
  // Exercise concurrent reservations made before a finite limit was imposed.
  await store.atomic(state => { state.budget.limits = { tokens: 100 }; return state })
  assert.equal((await store.settleAttempt('unknown-usage', 'consumed')).reservation.usageReported, false)
  assert.equal((await store.settleAttempt('action-2', 'consumed', 40)).reservation.usageReported, true)
  assert.equal((await store.reserveAttempt({ id: 'action-3' })).ok, true)
  assert.equal(store.budgetSummary().tokens, 100)
})

test('R06：等待明细超过 200 段后合计不丢（折叠为 carry）', async t => {
  let clock = Date.parse('2026-12-08T00:00:00Z')
  const { store } = await open(t, { now: () => new Date(clock).toISOString() })
  await store.claim(store.instanceId)
  await store.atomic(state => {
    state.nodes = [{ id: 'review', status: 'running', lastError: null, waitingSince: null }]
    return state
  })
  for (let index = 0; index < 201; index += 1) {
    await store.patchNode('review', { status: 'waiting-human', lastError: { reason: 'confirm' } })
    clock += 1000
    await store.patchNode('review', { status: 'pending' })
  }
  const state = store.ensureLoaded()
  assert.equal(state.waits.length, 200, '明细保留上限')
  assert.equal(state.waits.reduce((sum, interval) => sum + Number(interval.ms ?? 0), 0), 201000,
    '折叠后 ms 合计不丢')
  assert.equal(state.waitTotals.count, 201)
  assert.equal(state.waitTotals.ms, 201000)
  assert.equal(state.waits[0].status, 'carry')
  assert.equal(state.waits[0].count, 2, '最旧的一段被折叠进 carry')
})


test('missing usage does not block new attempts across reload without falsifying usage', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  await store.atomic(state => { state.budget.limits = { tokens: 100 }; return state })
  await store.reserveAttempt({ id: 'reported' })
  await store.settleAttempt('reported', 'consumed', 40)
  await store.reserveAttempt({ id: 'stopped' })
  await store.settleAttempt('stopped', 'consumed')
  const summary = store.budgetSummary()
  assert.equal(summary.tokens, 40)
  assert.equal(summary.tokenHold, undefined)
  assert.equal(summary.availableTokens, undefined)
  assert.deepEqual(summary.unknownUsageAttempts, ['stopped'])
  assert.equal(summary.reservations[1].usageReported, false)
  await store.settleAttempt('stopped', 'consumed')
  assert.equal(store.budgetSummary().tokenHold, undefined)
  await store.release()
  const reloaded = new WorkflowStore({ stateDir: dir, goalId: 'G-000007' })
  await reloaded.load()
  t.after(() => reloaded.close())
  await reloaded.claim(reloaded.instanceId)
  assert.equal((await reloaded.reserveAttempt({ id: 'new-run' })).ok, true)
})

test('unconfirmed exit blocks fresh work instead of inventing an estimate', async t => {
  const { store } = await open(t)
  await store.claim(store.instanceId)
  await store.reserveAttempt({ id: 'lost' })
  await store.settleAttempt('lost', 'unknown')
  assert.equal(store.budgetSummary().tokenHold, undefined)
  assert.equal(store.budgetSummary().availableTokens, undefined)
  assert.equal((await store.reserveAttempt({ id: 'new-run' })).ok, false)
  assert.equal((await store.reserveAttempt({ id: 'lost' })).created, false)
})

test('evidence-request 记录校验字段，损坏原件进入 unreadable 且不影响旧记录读取', async t => {
  const { store } = await open(t)
  await store.claim(store.instanceId)
  await store.appendRecord(record({ id: 'ver_legacy1' }))
  const valid = { id: 'evr_demo1', kind: 'evidence-request', at: '2026-01-01T00:00:00.000Z', acId: 'AC-DEMO-001',
    note: '请补 UAT 截图', contractRevision: 1, specDigest: 'digest-demo', target: 'abc1234',
    actor: { kind: 'local-operator', id: 'local-operator' }, requestId: 'req-demo-1' }
  const { record: saved } = await store.appendRecord(valid)
  assert.deepEqual((await store.listRecords('evidence-request')).records, [saved])
  assert.equal((await store.getRecord('evr_demo1')).note, '请补 UAT 截图')
  await assert.rejects(() => store.appendRecord({ ...valid, id: 'evr_badappend', note: '   ' }),
    error => error.status === 400)
  const invalid = [
    { ...valid, id: 'evr_bad1', note: '  ' },
    { ...valid, id: 'evr_bad2', requestId: '' },
    { ...valid, id: 'evr_bad3', contractRevision: '1' },
    { ...valid, id: 'evr_bad4', actor: { kind: 'local-operator' } },
  ]
  for (const value of invalid) await writeFile(store.recordPath(value.id), JSON.stringify(value))
  const listed = await store.listRecords('evidence-request')
  assert.deepEqual(listed.records.map(item => item.id), ['evr_demo1'])
  assert.deepEqual(listed.unreadable.sort(), invalid.map(item => item.id))
  assert.deepEqual((await store.listRecords('verification')).records.map(item => item.id), ['ver_legacy1'])
  await assert.rejects(() => store.getRecord('evr_bad1'), error => error.status === 409)
})

test('P0 legacy token cap does not serialize across coordinator and worker reservations', async t => {
  const { store } = await open(t)
  await store.claim(store.instanceId)
  await store.atomic(state => { state.budget.limits = { tokens: 10 }; return state })
  const race = await Promise.all(['coordinator', 'worker'].map(kind => store.reserveAttempt({ id: kind, kind })))
  assert.equal(race.filter(result => result.created).length, 2)
  assert.equal((await store.reserveAttempt({ id: 'coordinator' })).created, false)
  await store.settleAttempt('coordinator', 'consumed', 7)
  await store.settleAttempt('worker', 'consumed', 3)
  assert.equal((await store.reserveAttempt({ id: 'repair' })).ok, true)
})

test('P0 takeover converts interrupted collaboration reservations to unknown and keeps them occupied', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  await store.atomic(state => { state.budget.limits.tokens = 100; return state })
  await store.reserveAttempt({ id: 'collaboration:C-000001:run-1', kind: 'worker' })
  await store.release()
  const restarted = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  await restarted.load()
  t.after(() => restarted.close())
  await restarted.claim('new-owner')
  const summary = restarted.budgetSummary()
  const entry = summary.reservations.find(item => item.id === 'collaboration:C-000001:run-1')
  assert.equal(entry.state, 'unknown')
  assert.equal(summary.agentRuns, 1)
  assert.deepEqual(summary.unknownUsageAttempts, ['collaboration:C-000001:run-1'])
  assert.equal(summary.availableTokens, undefined)
  assert.equal((await restarted.reserveAttempt({ id: 'new-worker' })).ok, false)
})

test('P0 queued dryRun stop is only not-started without worker sessions, evidence or unconfirmed exit', () => {
  const stopped = { id: 'tkt_q', status: 'ready', runId: null, stop: { mode: 'queued', confirmedAt: '2026-01-01T00:00:00Z', runId: null } }
  const placeholder = { id: 'run_q', ticketId: 'tkt_q', status: 'queued', dryRun: true }
  assert.equal(ticketConfirmedNotStarted({ ticket: stopped, run: placeholder }), true)
  assert.deepEqual(settlementOutcomeOfTicket({ status: stopped.status, run: placeholder, notStarted: true }), {
    outcome: 'released', reason: 'not-started' })

  const withSession = { ...placeholder, worker: { sessionId: 'worker-session-1' } }
  assert.equal(runNeedsExitVerification(withSession, stopped), true)
  assert.equal(ticketConfirmedNotStarted({ ticket: stopped, run: withSession }), false)
  assert.deepEqual(settlementOutcomeOfTicket({ status: stopped.status, run: withSession,
    notStarted: ticketConfirmedNotStarted({ ticket: stopped, run: withSession }),
    ticket: stopped }), { outcome: 'unknown', reason: 'exit-unconfirmed' })

  const withEvidence = { ...placeholder, steps: [{ name: 'worker', state: 'ok' }] }
  assert.equal(runNeedsExitVerification(withEvidence, stopped), true)
  assert.equal(ticketConfirmedNotStarted({ ticket: stopped, run: withEvidence }), false)

  const unconfirmed = { ...withSession, exitConfirmed: false }
  assert.equal(runNeedsExitVerification(unconfirmed, stopped), true)
  assert.equal(ticketConfirmedNotStarted({ ticket: stopped, run: unconfirmed }), false)

  const occupied = { budget: { reservations: [{ id: 'action-q', kind: 'worker', state: 'unknown', ticketId: 'tkt_q', runId: 'run_q' }] } }
  assert.equal(awaitingExit(occupied, stopped, withSession), true)
  assert.equal(awaitingExit(occupied, stopped, { ...placeholder, worker: { exitConfirmed: true } }), false)

  // Existing settled legacy runs are not retroactively treated as unknown merely because they recorded a worker session.
  assert.equal(runNeedsExitVerification({ id: 'run_old', ticketId: 'tkt_q', status: 'failed',
    worker: { sessionId: 'worker-old' } }, { id: 'tkt_q', status: 'failed', runId: 'run_old' }), false)
})

test('P0 full ledger interruption blocks release and retry even when ticket.runId and index canResume are absent', () => {
  const stopped = { id: 'tkt_q', status: 'ready', runId: null,
    stop: { mode: 'queued', confirmedAt: '2026-01-01T00:00:00Z', runId: null } }
  const thinIndex = { id: 'run_q', ticketId: 'tkt_q', status: 'interrupted', dryRun: true, startedAt: '2026-01-01T00:00:00Z' }
  const fullLedger = { ...thinIndex, steps: [{ name: 'reconcile', state: 'interrupted' }],
    interruption: { canResume: false, interruptedAt: '2026-01-01T00:00:01Z', reason: 'plugin reload' } }
  // The thin summary alone has lost the interruption marker; the full ledger must decide.
  assert.equal('interruption' in thinIndex, false)
  assert.equal(runNeedsExitVerification(fullLedger, stopped), true)
  assert.equal(ticketConfirmedNotStarted({ ticket: stopped, run: fullLedger }), false)
  assert.deepEqual(settlementOutcomeOfTicket({ status: stopped.status, run: fullLedger,
    ticket: stopped, notStarted: ticketConfirmedNotStarted({ ticket: stopped, run: fullLedger }) }),
  { outcome: 'unknown', reason: 'exit-unconfirmed' })
})
