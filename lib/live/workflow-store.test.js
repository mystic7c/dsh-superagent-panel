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
import { recordDigest, usageSnapshotOf, WorkflowStore } from './workflow-store.js'
import { activePoolOccupants, poolFull, poolStatus } from './concurrency.js'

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
  assert.equal(next.budgetSummary().availableTokens, 0)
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
  assert.equal(store.budgetSummary().tokenAccounting, 'conservative-hold')
  assert.equal(store.budgetSummary().availableTokens, 0)
  assert.deepEqual(store.budgetSummary().unknownUsageAttempts, ['completed-worker'])
  store.writeFenced = write
  await store.load({ readOnly: true })
  assert.equal((await store.reserveAttempt({ id: 'completed-worker' })).ok, false, 'the old reserved id cannot start again')
  assert.equal((await store.reserveAttempt({ id: 'new-worker' })).ok, false)
  await store.atomic(state => { state.summary = 'persist the accounting hold with the next owned write' })
  const reopened = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  await reopened.load({ readOnly: true }); await reopened.claim('reopened')
  assert.equal(reopened.budgetSummary().availableTokens, 0)
  assert.equal((await reopened.reserveAttempt({ id: 'after-restart' })).ok, false)
  await reopened.settleAttempt('completed-worker', 'consumed', 42)
  assert.equal(reopened.budgetSummary().tokens, 42)
  assert.equal(reopened.budgetSummary().availableTokens, 58)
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
  assert.equal(store.budgetSummary().availableTokens, 0)
  store.writeFenced = write
  await store.load({ readOnly: true })
  await store.settleAttempt('worker-ack', 'consumed', 42)
  assert.equal(store.budgetSummary().tokens, 42)
  assert.equal(store.budgetSummary().availableTokens, 58)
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
  assert.equal(summary.availableTokens, 0)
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

test('legacy omitted fields stay readable and a restored unknown-usage reservation stays frozen', async t => {
  const { dir, store } = await open(t)
  // Exact original schema-1 core (fd9415f): limits/reservations/tickets/findings/waits were added later.
  const legacy = { schemaVersion: 1, goalId: store.goalId, revision: 1, status: 'active', owner: null,
    contract: null, nodes: [], intentions: [], recordRefs: [], budget: { agentRuns: 1, tokens: 42, iterations: 1, stops: 0 } }
  await writeFile(store.file, JSON.stringify(legacy))
  const reader = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  assert.equal((await reader.load({ readOnly: true })).unavailable, undefined)
  assert.equal(reader.budgetSummary().tokens, 42)
  assert.deepEqual(reader.budgetSummary().waivableReservations, [], '旧台账无 reservations 时返回空数组')
  legacy.budget = { ...legacy.budget, limits: { tokens: 100 }, reservations: [
    { id: 'unknown-worker', state: 'consumed', tokens: 0, usageReported: false } ] }
  await writeFile(store.file, JSON.stringify(legacy))
  assert.equal((await reader.load({ readOnly: true })).unavailable, undefined)
  assert.equal(reader.budgetSummary().tokenAccounting, 'conservative-hold')
  assert.equal(reader.budgetSummary().availableTokens, 0)
  assert.equal(reader.budgetSummary().tokenHold, 58)
  assert.equal(reader.budgetSummary().tokens, 42)
  assert.deepEqual(reader.budgetSummary().waivableReservations.map(entry => entry.id), ['unknown-worker'])
})

test('AC-UI-USAGE-WAIVE-01：budgetSummary 只读暴露待豁免预留，过滤已上报/已豁免/释放/预留中', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  assert.deepEqual(store.budgetSummary().waivableReservations, [], '无预留时始终为空数组')
  await store.atomic(state => {
    state.budget = { ...state.budget, limits: { tokens: 100 }, tokens: 5, reservations: [
      { id: 'consumed-reported', state: 'consumed', tokens: 5, usageReported: true },
      { id: 'reserved-planned', state: 'reserved', tokens: 0 },
      { id: 'released-cancel', state: 'released', tokens: 0 },
      { id: 'waived-consumed', state: 'consumed', tokens: 0, usageReported: false,
        usageWaiver: { decisionRef: 'dec_old', actor: { kind: 'operator', id: 'op' },
          at: '2026-12-14T00:00:00.000Z', reason: '旧豁免' } },
      { id: 'consumed-missing', nodeId: 'implement', kind: 'worker', state: 'consumed', tokens: 7,
        usageReported: false, settledAt: '2026-12-14T01:00:00.000Z' },
      { id: 'unknown-run', nodeId: 'review', kind: 'worker', state: 'unknown', tokens: 0, usageReported: false },
      { id: 'unknown-reported-flag', state: 'unknown', tokens: 3, usageReported: true },
    ] }
    return state
  })
  const summary = store.budgetSummary()
  assert.deepEqual(summary.waivableReservations.map(entry => entry.id),
    ['consumed-missing', 'unknown-run', 'unknown-reported-flag'])
  assert.deepEqual(summary.waivableReservations[0], { id: 'consumed-missing', nodeId: 'implement', kind: 'worker',
    state: 'consumed', tokens: 7, usageReported: false, settledAt: '2026-12-14T01:00:00.000Z' })
  assert.equal(summary.waivableReservations.some(entry => 'usageWaiver' in entry), false, '投影不携带可写豁免引用')
  assert.equal(summary.reservations.find(entry => entry.id === 'waived-consumed').usageWaiver.decisionRef, 'dec_old',
    '既有 reservations 浅拷贝保持不变')
  assert.deepEqual(summary.unknownUsageAttempts, ['consumed-missing', 'unknown-run', 'unknown-reported-flag'])
  assert.equal(summary.tokenAccounting, 'conservative-hold')

  const waived = await store.waiveAttemptUsage({ id: 'consumed-missing', decisionRef: 'dec_new',
    actor: { kind: 'operator', id: 'op-1' }, reason: '人工核对',
    expected: usageSnapshotOf(summary.waivableReservations[0]) })
  assert.equal(waived.ok, true)
  assert.deepEqual(store.budgetSummary().waivableReservations.map(entry => entry.id),
    ['unknown-run', 'unknown-reported-flag'], '豁免后立即移出待豁免列表')
  await store.release()
  const reloaded = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  await reloaded.load({ readOnly: true })
  t.after(() => reloaded.close())
  assert.deepEqual(reloaded.budgetSummary().waivableReservations.map(entry => entry.id),
    ['unknown-run', 'unknown-reported-flag'], '重载后投影与台账一致')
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
  assert.deepEqual(summary.unknownUsageAttempts, [])
  assert.deepEqual(summary.waivableReservations, [])
  assert.deepEqual(summary.reservations.find(entry => entry.id === 'object-actor').usageWaiver.actor,
    { kind: 'operator', id: 'op-1' })
  assert.equal(summary.reservations.find(entry => entry.id === 'string-actor').usageWaiver.actor, 'operator:op-2')
  assert.equal(summary.reservations.find(entry => entry.id === 'legacy-no-waiver').usageWaiver, undefined)
  assert.equal(await readFile(store.file, 'utf8'), bytes, '只读重载不补字段、不修复')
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
  assert.equal(summary.availableTokens, 10, '程序活动不冻结模型 token 余额')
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

test('F01/AC-033：报告用量幂等，未知用量冻结余额并阻止新尝试', async t => {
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
  const denied = await store.reserveAttempt({ id: 'action-3' })
  assert.equal(denied.ok, false)
  assert.equal(denied.limit, 'tokens')
  assert.equal(store.budgetSummary().tokens, 100)
  assert.equal(denied.detail, '历史运行用量未核实，剩余 token 额度已保守冻结')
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


test('unknown settled usage freezes the entire finite balance across reload without falsifying usage', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  await store.atomic(state => { state.budget.limits = { tokens: 100 }; return state })
  await store.reserveAttempt({ id: 'reported' })
  await store.settleAttempt('reported', 'consumed', 40)
  await store.reserveAttempt({ id: 'stopped' })
  await store.settleAttempt('stopped', 'consumed')
  const summary = store.budgetSummary()
  assert.equal(summary.tokens, 40)
  assert.equal(summary.tokenHold, 60)
  assert.equal(summary.availableTokens, 0)
  assert.deepEqual(summary.unknownUsageAttempts, ['stopped'])
  assert.equal(summary.reservations[1].usageReported, false)
  await store.settleAttempt('stopped', 'consumed')
  assert.equal(store.budgetSummary().tokenHold, 60)
  await store.release()
  const reloaded = new WorkflowStore({ stateDir: dir, goalId: 'G-000007' })
  await reloaded.load()
  t.after(() => reloaded.close())
  await reloaded.claim(reloaded.instanceId)
  const before = reloaded.budgetSummary()
  assert.equal((await reloaded.reserveAttempt({ id: 'new-run' })).ok, false)
  assert.deepEqual(reloaded.budgetSummary(), before)
  assert.equal(before.availableTokens, 0)
})

test('unknown usage without a configured ceiling blocks fresh work instead of inventing an estimate', async t => {
  const { store } = await open(t)
  await store.claim(store.instanceId)
  await store.reserveAttempt({ id: 'lost' })
  await store.settleAttempt('lost', 'unknown')
  assert.equal(store.budgetSummary().tokenHold, null)
  assert.equal(store.budgetSummary().availableTokens, 0)
  assert.equal((await store.reserveAttempt({ id: 'new-run' })).ok, false)
  assert.equal((await store.reserveAttempt({ id: 'lost' })).created, false)
})

test('AC-WF-USAGE-WAIVE-01：豁免指定未上报预留保留原始事实与计数，其余未知用量继续保守冻结', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  await store.reserveAttempt({ id: 'reported' })
  await store.settleAttempt('reported', 'consumed', 40)
  await store.reserveAttempt({ id: 'missing-a', nodeId: 'implement', tokens: 7 })
  await store.reserveAttempt({ id: 'unknown-b', nodeId: 'review' })
  // Exercise concurrent reservations made before a finite limit was imposed.
  await store.atomic(state => { state.budget.limits = { tokens: 100 }; return state })
  await store.settleAttempt('missing-a', 'consumed')
  await store.settleAttempt('unknown-b', 'unknown')
  const before = store.budgetSummary()
  assert.deepEqual(before.waivableReservations.map(entry => entry.id), ['missing-a', 'unknown-b'])
  const missing = before.reservations.find(entry => entry.id === 'missing-a')
  assert.equal(missing.state, 'consumed')
  assert.equal(missing.usageReported, false)
  assert.equal(missing.tokens, 7)
  const waived = await store.waiveAttemptUsage({ id: 'missing-a', decisionRef: 'dec_waive_1',
    actor: { kind: 'operator', id: 'op-1' }, reason: 'worker 启动前退出，没有产生用量',
    at: '2026-12-14T00:00:00.000Z', expected: usageSnapshotOf(missing) })
  assert.equal(waived.ok, true)
  assert.equal(waived.created, true)
  const reservation = waived.reservation
  assert.equal(reservation.state, 'consumed', '原状态不变')
  assert.equal(reservation.usageReported, false, '不写成 usageReported=true')
  assert.equal(reservation.tokens, 7, '原 tokens 不变，也不伪造 0 用量')
  assert.deepEqual(reservation.usageWaiver, { decisionRef: 'dec_waive_1',
    actor: { kind: 'operator', id: 'op-1' }, at: '2026-12-14T00:00:00.000Z', reason: 'worker 启动前退出，没有产生用量' })
  const summary = store.budgetSummary()
  assert.deepEqual(summary.waivableReservations.map(entry => entry.id), ['unknown-b'])
  assert.equal(summary.tokens, before.tokens, '预算计数不因豁免扣减或重报')
  assert.equal(summary.agentRuns, before.agentRuns)
  assert.deepEqual(summary.unknownUsageAttempts, ['unknown-b'])
  assert.equal(summary.tokenAccounting, 'conservative-hold')
  assert.equal(summary.availableTokens, 0)
  assert.equal((await store.reserveAttempt({ id: 'new-run' })).ok, false, '其余未知用量仍冻结新预留')
  const replay = await store.waiveAttemptUsage({ id: 'missing-a', decisionRef: 'dec_waive_1',
    actor: { kind: 'operator', id: 'op-1' }, reason: 'worker 启动前退出，没有产生用量' })
  assert.equal(replay.ok, true)
  assert.equal(replay.created, false, '同 decisionRef 重放幂等')
  const conflict = await store.waiveAttemptUsage({ id: 'missing-a', decisionRef: 'dec_waive_2',
    actor: { kind: 'operator', id: 'op-2' }, reason: '另一个操作者' })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.reason, 'already-waived')
  const second = await store.waiveAttemptUsage({ id: 'unknown-b', decisionRef: 'dec_waive_3',
    actor: { kind: 'operator', id: 'op-2' }, reason: '已人工核对' })
  assert.equal(second.ok, true)
  assert.equal(store.budgetSummary().tokenAccounting, 'reported')
  assert.equal(store.budgetSummary().availableTokens, 100 - store.budgetSummary().tokens)
  assert.equal((await store.reserveAttempt({ id: 'after-waiver' })).ok, true, '全部处理后恢复预留')
  await store.release()
  const reloaded = new WorkflowStore({ stateDir: dir, goalId: 'G-000007' })
  await reloaded.load()
  t.after(() => reloaded.close())
  await reloaded.claim(reloaded.instanceId)
  const persisted = reloaded.budgetSummary().reservations.find(entry => entry.id === 'missing-a')
  assert.equal(persisted.usageWaiver.decisionRef, 'dec_waive_1')
  assert.equal(persisted.usageReported, false)
  assert.equal(persisted.tokens, 7)
  assert.equal(reloaded.budgetSummary().tokenAccounting, 'reported')
})

test('AC-WF-WAIVE-HARDEN-01：非法 actor 的 store 豁免被拒绝且不改台账，合法 actor 原样写入并可重载', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  await store.reserveAttempt({ id: 'persisted-hold', nodeId: 'implement', tokens: 7 })
  await store.reserveAttempt({ id: 'object-actor' })
  await store.reserveAttempt({ id: 'string-actor' })
  // Exercise concurrent reservations made before a finite limit was imposed.
  await store.atomic(state => { state.budget.limits = { tokens: 100 }; return state })
  await store.settleAttempt('persisted-hold', 'consumed')
  await store.settleAttempt('object-actor', 'consumed')
  await store.settleAttempt('string-actor', 'unknown')
  store.accountingHolds.add('persisted-hold')
  await store.atomic(state => state)
  const bytes = await readFile(store.file, 'utf8')
  const before = store.budgetSummary()
  assert.ok(JSON.parse(bytes).budget.accountingHolds.includes('persisted-hold'))
  const invalidActors = [
    ['omitted', {}],
    ['undefined', { actor: undefined }],
    ['null', { actor: null }],
    ['empty string', { actor: '' }],
    ['blank string', { actor: '   ' }],
    ['number', { actor: 42 }],
    ['boolean', { actor: true }],
    ['array', { actor: ['operator'] }],
    ['empty object', { actor: {} }],
    ['blank object values', { actor: { kind: '', id: '   ' } }],
    ['non-string object values', { actor: { kind: 1, id: null } }],
  ]
  for (const [label, actorOverride] of invalidActors) {
    await assert.rejects(() => store.waiveAttemptUsage({ id: 'persisted-hold', decisionRef: 'dec_bad_actor',
      reason: '核对后豁免', ...actorOverride }),
    error => error.status === 400 && /操作者|actor/.test(error.message), label)
    assert.equal(await readFile(store.file, 'utf8'), bytes, `${label} 拒绝不改台账`)
    const persisted = JSON.parse(bytes)
    assert.ok(persisted.budget.reservations.every(entry => entry.usageWaiver === undefined), label)
    assert.ok(persisted.budget.accountingHolds.includes('persisted-hold'), `${label} 不清理 accountingHolds`)
    assert.equal(store.accountingHolds.has('persisted-hold'), true, `${label} 不清本地 hold`)
    assert.deepEqual(store.budgetSummary(), before, label)
  }
  const objectActor = { kind: 'operator', id: 'op-1' }
  const objectWaiver = await store.waiveAttemptUsage({ id: 'object-actor', decisionRef: 'dec_object_actor',
    actor: objectActor, reason: '人工核对：未产生用量', at: '2026-12-14T00:00:00.000Z' })
  assert.equal(objectWaiver.ok, true)
  assert.equal(objectWaiver.created, true)
  assert.deepEqual(objectWaiver.reservation.usageWaiver, { decisionRef: 'dec_object_actor',
    actor: objectActor, at: '2026-12-14T00:00:00.000Z', reason: '人工核对：未产生用量' })
  assert.equal(objectWaiver.reservation.state, 'consumed')
  assert.equal(objectWaiver.reservation.usageReported, false)
  assert.equal(objectWaiver.reservation.tokens, 0)
  const afterObject = store.budgetSummary()
  assert.equal(afterObject.tokens, before.tokens)
  assert.equal(afterObject.agentRuns, before.agentRuns)
  const afterObjectBytes = await readFile(store.file, 'utf8')
  await assert.rejects(() => store.waiveAttemptUsage({ id: 'object-actor', decisionRef: 'dec_object_actor',
    actor: null, reason: '人工核对：未产生用量' }),
  error => error.status === 400 && /操作者|actor/.test(error.message))
  assert.equal(await readFile(store.file, 'utf8'), afterObjectBytes, '同 decisionRef 重放非法 actor 不改台账')
  const stringActor = 'operator:op-2'
  const stringWaiver = await store.waiveAttemptUsage({ id: 'string-actor', decisionRef: 'dec_string_actor',
    actor: stringActor, reason: '已人工核对' })
  assert.equal(stringWaiver.ok, true)
  assert.equal(stringWaiver.created, true)
  assert.equal(stringWaiver.reservation.usageWaiver.actor, stringActor)
  assert.equal(stringWaiver.reservation.state, 'unknown')
  await store.release()
  const reloaded = new WorkflowStore({ stateDir: dir, goalId: store.goalId })
  await reloaded.load()
  t.after(() => reloaded.close())
  assert.equal(reloaded.blocked, false)
  assert.equal(reloaded.readProblem, undefined)
  const reservations = reloaded.budgetSummary().reservations
  assert.deepEqual(reservations.find(entry => entry.id === 'object-actor').usageWaiver.actor, objectActor)
  assert.equal(reservations.find(entry => entry.id === 'string-actor').usageWaiver.actor, stringActor)
  assert.equal(reservations.find(entry => entry.id === 'persisted-hold').usageWaiver, undefined)
})

test('Waiver 清理持久化 accountingHolds 而拒绝本地未落账 hold 与非法状态，拒绝时不写台账', async t => {
  const { dir, store } = await open(t)
  await store.claim(store.instanceId)
  await store.atomic(state => { state.budget.limits = { tokens: 100 }; return state })
  await store.reserveAttempt({ id: 'persisted-hold' })
  await store.settleAttempt('persisted-hold', 'consumed')
  store.accountingHolds.add('persisted-hold')
  await store.atomic(state => state)
  assert.equal(store.budgetSummary().tokenAccounting, 'conservative-hold')
  assert.ok(JSON.parse(await readFile(store.file, 'utf8')).budget.accountingHolds.includes('persisted-hold'))
  const waived = await store.waiveAttemptUsage({ id: 'persisted-hold', decisionRef: 'dec_hold_1',
    actor: { kind: 'operator', id: 'op' }, reason: '核对后豁免' })
  assert.equal(waived.ok, true)
  assert.ok(!store.accountingHolds.has('persisted-hold'))
  assert.equal(store.budgetSummary().tokenAccounting, 'reported')
  const disk = JSON.parse(await readFile(store.file, 'utf8'))
  assert.deepEqual(disk.budget.accountingHolds ?? [], [])

  await store.reserveAttempt({ id: 'local-hold' })
  await store.settleAttempt('local-hold', 'consumed')
  store.accountingHolds.add('local-hold')
  const localBytes = await readFile(store.file, 'utf8')
  const localRejected = await store.waiveAttemptUsage({ id: 'local-hold', decisionRef: 'dec_hold_2',
    actor: { kind: 'operator', id: 'op' }, reason: '尝试豁免' })
  assert.equal(localRejected.ok, false)
  assert.equal(localRejected.reason, 'accounting-hold')
  assert.equal(await readFile(store.file, 'utf8'), localBytes, '本地 hold 拒绝不改台账')
  store.accountingHolds.delete('local-hold')
  assert.equal((await store.waiveAttemptUsage({ id: 'local-hold', decisionRef: 'dec_hold_2',
    actor: { kind: 'operator', id: 'op' }, reason: '核对后豁免' })).ok, true)

  for (const [name, seed, mutate, reason] of [
    ['missing', null, input => input, 'unknown-reservation'],
    ['reserved', async () => store.reserveAttempt({ id: 'still-running' }), input => ({ ...input, id: 'still-running' }), 'reserved'],
    ['released', async () => { await store.reserveAttempt({ id: 'released' }); await store.settleAttempt('released', 'released') },
      input => ({ ...input, id: 'released' }), 'released'],
    ['reported', async () => { await store.reserveAttempt({ id: 'reported' }); await store.settleAttempt('reported', 'consumed', 5) },
      input => ({ ...input, id: 'reported' }), 'reported'],
    ['snapshot changed', async () => { await store.reserveAttempt({ id: 'changed' }); await store.settleAttempt('changed', 'consumed') },
      input => ({ ...input, id: 'changed', expected: { ...input.expected, tokens: 99 } }), 'changed'],
  ]) {
    if (seed) await seed()
    const params = mutate({ decisionRef: `dec_${name.replace(/\s+/g, '_')}`, actor: { kind: 'operator', id: 'op' },
      id: 'no-such-reservation', reason: '测试',
      expected: { id: 'stale', nodeId: '', kind: '', state: 'consumed', tokens: 0, usageReported: false } })
    const bytes = await readFile(store.file, 'utf8')
    const rejected = await store.waiveAttemptUsage(params)
    assert.equal(rejected.ok, false, name)
    assert.equal(rejected.reason, reason, name)
    assert.equal(await readFile(store.file, 'utf8'), bytes, `${name} 拒绝不改台账`)
    if (name === 'reserved') await store.settleAttempt('still-running', 'released')
  }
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

test('P0 goal token balance is exclusive across coordinator and worker reservations', async t => {
  const { store } = await open(t)
  await store.claim(store.instanceId)
  await store.atomic(state => { state.budget.limits = { tokens: 10 }; return state })
  const race = await Promise.all(['coordinator', 'worker'].map(kind => store.reserveAttempt({ id: kind, kind })))
  assert.equal(race.filter(result => result.created).length, 1)
  assert.equal(race[1].limit, 'tokens')
  assert.equal(store.budgetSummary().availableTokens, 0)
  assert.equal((await store.reserveAttempt({ id: 'coordinator' })).created, false)
  await store.settleAttempt('coordinator', 'consumed', 7)
  assert.equal((await store.reserveAttempt({ id: 'worker', tokens: 4 })).ok, false)
  assert.equal((await store.reserveAttempt({ id: 'worker' })).created, true)
  await store.settleAttempt('worker', 'consumed', 3)
  assert.equal((await store.reserveAttempt({ id: 'repair' })).ok, false)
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
  assert.equal(summary.availableTokens, 0)
  assert.equal((await restarted.reserveAttempt({ id: 'new-worker' })).ok, false)
})
