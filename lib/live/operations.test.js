import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OperationStore, mergeRunLedgers } from './operations.js'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'operation-snapshot-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new OperationStore(dir)
  await store.load()
  return store
}
const run = (id = 'run_1') => ({ id, ticketId: 'ticket_1', status: 'running', trace: [], worker: { backend: 'claude', sessionId: 'session_1' } })
const disk = async store => JSON.parse(await readFile(store.file, 'utf8'))

test('failed Run persistence keeps the last committed projection without undoing actual execution', async t => {
  const store = await fixture(t), executing = run()
  await store.save(executing)
  executing.status = 'succeeded'
  executing.trace.push({ name: 'worker-completed' })
  const write = store.write.bind(store)
  store.write = async () => { throw new Error('disk failure') }
  await assert.rejects(store.save(executing), /disk failure/)
  assert.equal(executing.status, 'succeeded')
  assert.equal(executing.trace.length, 1)
  assert.equal(store.get(executing.id).status, 'running')
  assert.equal(store.get(executing.id).trace.length, 0)
  assert.deepEqual(store.get(executing.id), (await disk(store)).items[executing.id])
  store.write = write
  await store.save(executing)
  assert.deepEqual(store.get(executing.id), executing)
})

test('readers and queued inputs cannot mutate committed Run history', async t => {
  const store = await fixture(t), executing = run()
  await store.save(executing)
  for (const value of [store.get(executing.id), store.all()[0], store.list()[0]]) value.worker.sessionId = 'dirty'
  let release
  const held = store.queue(() => new Promise(resolve => { release = resolve }))
  await new Promise(resolve => setImmediate(resolve))
  executing.status = 'stopped'
  const saving = store.save(executing)
  executing.status = 'succeeded'
  release()
  await held
  await saving
  assert.equal(store.get(executing.id).status, 'stopped')
  assert.equal(store.get(executing.id).worker.sessionId, 'session_1')
})

test('readAll exposes loaded records without cloning while all() stays detached', async t => {
  const store = await fixture(t), executing = run()
  await store.save(executing)
  const first = store.readAll(), second = store.readAll()
  assert.equal(first.length, 1)
  assert.equal(first[0], second[0], 'read-only view reuses the committed record objects')
  const detached = store.all()
  assert.notEqual(detached[0], first[0])
  assert.deepEqual(detached[0], first[0])
  detached[0].worker.sessionId = 'dirty'
  assert.equal(store.readAll()[0].worker.sessionId, 'session_1')
})

test('pending saveAll retains the committed view and failed pruning loses no history', async t => {
  const store = await fixture(t)
  await store.saveAll(Array.from({ length: 500 }, (_, i) => run(`run_${i}`)))
  let release
  store.write = () => new Promise((_, reject) => { release = () => reject(new Error('write failed')) })
  const pending = store.saveAll([run('new_run')])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(store.all().length, 500)
  assert.ok(store.get('run_0'))
  assert.equal(store.get('new_run'), undefined)
  release()
  await assert.rejects(pending, /write failed/)
  assert.ok(store.get('run_0'))
  assert.equal(store.get('new_run'), undefined)
})

test('lost acknowledgement adopts the confirmed disk Run while still rejecting the caller', async t => {
  const store = await fixture(t), executing = run()
  await store.save(executing)
  const write = store.write.bind(store)
  store.write = async (...args) => { await write(...args); throw new Error('lost acknowledgement') }
  executing.status = 'succeeded'
  await assert.rejects(store.save(executing), /lost acknowledgement/)
  assert.equal(store.get(executing.id).status, 'succeeded')
  assert.deepEqual(store.get(executing.id), (await disk(store)).items[executing.id])
})

for (const damage of ['missing', 'corrupt', 'other']) test(`unknown write outcome (${damage}) blocks overwrite until verified reload`, async t => {
  const store = await fixture(t), executing = run()
  await store.save(executing)
  const original = await readFile(store.file, 'utf8'), write = store.write.bind(store)
  store.write = async () => {
    if (damage === 'missing') await rm(store.file)
    else await writeFile(store.file, damage === 'corrupt' ? '{broken' : JSON.stringify({ schemaVersion: 1, items: {}, order: [] }))
    throw new Error('uncertain write')
  }
  await assert.rejects(store.save({ ...executing, status: 'succeeded' }), /uncertain write/)
  store.write = write
  await assert.rejects(store.save(executing), /重新加载/)
  if (damage !== 'other') await assert.rejects(store.load())
  await writeFile(store.file, original)
  await store.load()
  await store.save({ ...executing, status: 'stopped' })
  assert.equal(store.get(executing.id).status, 'stopped')
})

test('a queued save rejects after close and preserves the replacement engine history', async t => {
  const store = await fixture(t)
  await store.save(run())
  let release
  const held = store.queue(() => new Promise(resolve => { release = resolve }))
  await new Promise(resolve => setImmediate(resolve))
  const pending = store.save({ ...run(), status: 'succeeded' })
  store.close()
  const replacement = new OperationStore(store.dir)
  await replacement.load()
  await replacement.save({ ...run(), status: 'interrupted' })
  release()
  await held
  await assert.rejects(pending, /closed/)
  assert.equal((await disk(store)).items.run_1.status, 'interrupted')
  assert.equal(store.get('run_1').status, 'running')
})

test('reload queues behind an in-flight save instead of replacing its committed state', async t => {
  const store = await fixture(t)
  await store.save(run())
  const write = store.write.bind(store)
  let release
  store.write = async (...args) => {
    await new Promise(resolve => { release = resolve })
    await write(...args)
  }
  const pending = store.save({ ...run(), status: 'stopped' })
  await new Promise(resolve => setImmediate(resolve))
  let loaded = false
  const loading = store.load().then(() => { loaded = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(loaded, false)
  assert.equal(store.get('run_1').status, 'running')
  release()
  await pending
  await loading
  assert.equal(store.get('run_1').status, 'stopped')
})

test('successful retention and batch inputs preserve frozen candidates and sessions without aliases', async t => {
  const store = await fixture(t)
  const runs = Array.from({ length: 501 }, (_, i) => ({ ...run(`run_${i}`), startedAt: new Date(i * 1000).toISOString(),
    candidate: { id: `candidate_${i}`, commit: 'frozen', files: ['one.js'] } }))
  const result = await store.saveAll(runs)
  assert.equal(store.get('run_0'), undefined)
  assert.equal(store.all().length, 500)
  runs[500].candidate.commit = 'dirty'
  result.items.run_500.worker.sessionId = 'dirty'
  const latest = store.list({ ticketId: 'ticket_1', status: 'running', limit: 1 })[0]
  assert.equal(latest.id, 'run_500')
  assert.equal(latest.candidate.commit, 'frozen')
  assert.equal(latest.worker.sessionId, 'session_1')
  assert.deepEqual(latest, (await disk(store)).items.run_500)
})

test('native rename failure leaves no temporary file and unknown outcome cannot reset the original', async t => {
  const store = await fixture(t)
  await store.save(run())
  const original = await readFile(store.file, 'utf8')
  await rm(store.file)
  await mkdir(store.file)
  await assert.rejects(store.save({ ...run(), status: 'succeeded' }))
  assert.equal(store.get('run_1').status, 'running')
  assert.deepEqual((await readdir(store.dir)).filter(name => name.startsWith('.operations-')), [])
  await assert.rejects(store.load())
  await rm(store.file, { recursive: true })
  await writeFile(store.file, original)
  await store.load()
  await store.save({ ...run(), status: 'stopped' })
  assert.equal(store.get('run_1').status, 'stopped')
})

test('polling summaries keep sessions and frozen candidates detached without traversing traces', async t => {
  const store = await fixture(t)
  await store.save({ ...run(), candidate: { id: 'candidate_1', commit: 'frozen', files: ['one.js'], drift: { reason: 'fixture' } } })
  // A trace getter is an instrumentation guard: generating summary rows must never serialize the large trace.
  Object.defineProperty(store.state.items.run_1, 'trace', { enumerable: true, get() { throw new Error('copied full trace') } })
  const [summary] = store.summaries()
  assert.equal(summary.worker.sessionId, 'session_1')
  assert.equal(summary.candidate.files, 1)
  summary.worker.sessionId = 'dirty'
  summary.candidate.drift.reason = 'dirty'
  assert.equal(store.summaries()[0].worker.sessionId, 'session_1')
  assert.equal(store.summaries()[0].candidate.drift.reason, 'fixture')
  assert.equal('trace' in summary, false)
})

test('UC-FIX-STATE-04: ticketBots resolves the latest Bot per Ticket from the ledger, terminal runs included', async t => {
  const store = await fixture(t)
  await store.save({ ...run('run_old'), ticketId: 'ticket_closed', status: 'succeeded', startedAt: '2026-12-01T01:00:00Z', bot: { id: 'reviewer' } })
  await store.save({ ...run('run_new'), ticketId: 'ticket_closed', status: 'succeeded', startedAt: '2026-12-02T01:00:00Z', bot: { id: 'claude' } })
  await store.save({ ...run('run_unassigned'), ticketId: 'ticket_other', startedAt: '2026-12-02T01:00:00Z' })
  const bots = store.ticketBots()
  assert.equal(bots.get('ticket_closed')?.bot, 'claude')
  assert.equal(bots.has('ticket_other'), false)
})

test('P0 full operation ledger wins over a thin index row for the same Run id', () => {
  const ledger = { id: 'run_1', ticketId: 'ticket_1', status: 'interrupted', dryRun: true,
    interruption: { canResume: false, reason: 'plugin reload' }, trace: [{ name: 'reconcile' }] }
  const index = { id: 'run_1', ticketId: 'ticket_1', status: 'interrupted', dryRun: true }
  const legacy = { id: 'run_legacy', ticketId: 'ticket_1', status: 'failed', dryRun: true }
  const merged = mergeRunLedgers([ledger], [index, legacy])
  assert.equal(merged.length, 2)
  assert.deepEqual(merged.find(run => run.id === 'run_1'), ledger)
  assert.equal(merged.find(run => run.id === 'run_1').interruption.canResume, false)
  assert.deepEqual(merged.find(run => run.id === 'run_legacy'), legacy)
})
