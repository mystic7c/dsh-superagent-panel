/** Store-level tests for the P1 data files: signal log, operation ledger and acceptance rounds. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SignalStore, emptySignalState, sweepSignals, signalKey } from './signals.js'
import { OperationStore, summarizeRun } from './operations.js'
import { AcceptanceStore, emptyAcceptanceRecord, checkFromGate } from './acceptance.js'

const tempDir = async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-store-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const signal = (id, overrides = {}) => ({
  id, source: 'octo', type: 'message.received', externalId: `chat:${id}`, scopeKey: 'octo:chat',
  entryPoint: 'sync', receivedAt: new Date().toISOString(), candidate: { channelId: 'chat', text: 'hi' },
  payload: { text: 'hi' }, status: 'processed', attempts: 1, createdAt: new Date().toISOString(), ...overrides,
})

test('SignalStore round-trips, dedupes by external id and keeps read evidence', async (t) => {
  const dir = await tempDir(t)
  const store = new SignalStore(dir)
  assert.equal((await store.load()).created, true)
  await store.commit(doc => {
    const item = signal('sig_a')
    doc.items[item.id] = item
    doc.byKey[signalKey(item.source, item.externalId)] = item.id
  })
  const reloaded = new SignalStore(dir)
  await reloaded.load()
  assert.equal(reloaded.get('sig_a').payload.text, 'hi')
  assert.equal(reloaded.byExternalId('octo', 'chat:sig_a').id, 'sig_a')
})

test('signal retention purges expired payloads but keeps evidence rows', () => {
  const doc = emptySignalState()
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
  doc.items.evidence = signal('evidence', { receivedAt: old, decisionId: 'dec_1' })
  doc.items.plain = signal('plain', { receivedAt: old })
  assert.equal(sweepSignals(doc), true)
  assert.equal(doc.items.plain.payload.text, undefined)
  assert.ok(doc.items.plain.payloadPurgedAt)
  assert.equal(doc.items.evidence.payload.text, 'hi')
})

test('signal retention stops exempting evidence once its decision is a month old (P2)', () => {
  const day = 24 * 60 * 60 * 1000
  const doc = emptySignalState()
  // Every processed message carries a decisionId, so an unconditional exemption meant the payload never expired and the
  // per-scope cap never applied: the exemption now has a horizon.
  doc.items.stale = signal('stale', { receivedAt: new Date(Date.now() - 31 * day).toISOString(), decisionId: 'dec_old' })
  doc.items.fresh = signal('fresh', { receivedAt: new Date(Date.now() - 8 * day).toISOString(), decisionId: 'dec_new' })
  assert.equal(sweepSignals(doc), true)
  assert.equal(doc.items.stale.payload.text, undefined)
  assert.ok(doc.items.stale.payloadPurgedAt)
  assert.equal(doc.items.fresh.payload.text, 'hi')
})

test('signal retention caps one scope but exempts decision/trigger evidence', () => {
  const doc = emptySignalState()
  const now = Date.now()
  for (let index = 0; index < 2002; index += 1) {
    const item = signal(`sig_${index}`, { receivedAt: new Date(now - index * 1000).toISOString(),
      ...(index % 500 === 0 ? { decisionId: `dec_${index}` } : {}) })
    doc.items[item.id] = item
    doc.byKey[signalKey(item.source, item.externalId)] = item.id
  }
  sweepSignals(doc, now)
  const rows = Object.values(doc.items).filter(item => item.scopeKey === 'octo:chat')
  assert.ok(rows.length <= 2000, `rows=${rows.length}`)
  assert.ok(rows.some(item => item.id === 'sig_0' && item.decisionId), 'evidence row survived')
})

test('OperationStore saves full runs and lists by ticket; summaries keep the index small', async (t) => {
  const dir = await tempDir(t)
  const store = new OperationStore(dir)
  await store.load()
  await store.save({ id: 'op_1', ticketId: 'tkt_1', status: 'done', startedAt: new Date(Date.now() - 1000).toISOString(),
    trigger: 'manual', steps: [{ name: 'worker' }], trace: [{ type: 'tool_call' }], checkpoint: { step: 'finish', phase: 'done' } })
  await store.save({ id: 'op_2', ticketId: 'tkt_2', status: 'failed', startedAt: new Date().toISOString(), error: 'boom' })
  const reloaded = new OperationStore(dir)
  await reloaded.load()
  assert.equal(reloaded.get('op_1').trace.length, 1)
  assert.deepEqual(reloaded.list({ ticketId: 'tkt_1' }).map(run => run.id), ['op_1'])
  assert.deepEqual(reloaded.list().map(run => run.id), ['op_2', 'op_1'])
  const summary = summarizeRun(reloaded.get('op_1'))
  assert.deepEqual(Object.keys(summary).sort(), ['id', 'startedAt', 'status', 'ticketId', 'trigger'])
  // A run executed by the claude/codex worker keeps the Session and worktree the list needs to link a conversation;
  // a run without them carries neither field (the panel reads their absence as "no session to open").
  await store.save({ id: 'op_3', ticketId: 'tkt_3', status: 'done', startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(), worktree: '/tmp/wt',
    worker: { backend: 'claude', sessionId: 'sess-3', text: 'done' } })
  const claude = summarizeRun(store.get('op_3'))
  assert.deepEqual(claude.worker, { backend: 'claude', sessionId: 'sess-3' })
  assert.equal(claude.worktree, '/tmp/wt')
  assert.ok(claude.endedAt)
  const bare = summarizeRun({ id: 'op_4', ticketId: 'tkt_4', status: 'done', worker: {} })
  assert.equal('worker' in bare, false)
  assert.equal('worktree' in bare, false)
  const failed = summarizeRun({ id: 'op_err', ticketId: 'tkt_err', status: 'failed', error: 'boom',
    errorI18n: { code: 'workflow.publish-failed', values: { error: 'boom' } } })
  assert.deepEqual(failed.errorI18n, { code: 'workflow.publish-failed', values: { error: 'boom' } })
  assert.equal('errorI18n' in summarizeRun({ id: 'op_ok', ticketId: 'tkt_ok', status: 'done' }), false)
  // T03/N04: a frozen candidate survives the summary as an address (never the file list), so a run row can say what it
  // verified and offer restoring to it.
  const candidate = summarizeRun({ id: 'op_5', ticketId: 'tkt_5', status: 'failed', startedAt: '2026-12-08T00:00:00Z',
    candidate: { schemaVersion: 1, id: 'cand_1', commit: 'c1', tree: 't1', digest: 'd1', baseSha: 'b1',
      files: [{ status: 'M', path: 'a.js' }, { status: 'A', path: 'b.js' }], drift: { same: false, changed: [] } } })
  assert.deepEqual(candidate.candidate, { id: 'cand_1', commit: 'c1', tree: 't1', digest: 'd1', baseSha: 'b1',
    files: 2, drift: { same: false, changed: [] } })
})

test('AcceptanceStore creates/updates one record per ticket and gate checks map status', async (t) => {
  const dir = await tempDir(t)
  const store = new AcceptanceStore(dir)
  await store.load()
  const record = await store.update('tkt_1', current => {
    current.status = 'verifying'
    current.rounds.push({ id: 'rnd_1', roundIndex: 1, trigger: 'manual', status: 'verifying', startedAt: new Date().toISOString(),
      plan: [{ id: 'chk_1', name: 'backend', required: true, verifierType: 'program', command: 'mvn test' }],
      checks: [checkFromGate({ name: 'backend', required: true }, { exitCode: 0, durationMs: 12, output: 'ok' })] })
    return current
  }, { requirement: '什么算完成' })
  assert.equal(record.rounds[0].checks[0].status, 'passed')
  assert.equal(record.requirement, '什么算完成')
  const reloaded = new AcceptanceStore(dir)
  await reloaded.load()
  assert.equal(reloaded.get('tkt_1').rounds[0].plan[0].name, 'backend')
  assert.equal(checkFromGate({ name: 'x' }, { timedOut: true }).status, 'errored')
  assert.deepEqual(emptyAcceptanceRecord('t').rounds, [])
})

test('a store load never resets state on a permission error', async (t) => {
  const dir = await tempDir(t)
  const store = new SignalStore(dir)
  await store.load()
  await store.commit(doc => {
    const item = signal('sig_perm')
    doc.items[item.id] = item
    doc.byKey[signalKey(item.source, item.externalId)] = item.id
  })
  const file = join(dir, 'signal-log.json')
  await chmod(file, 0o000)
  await assert.rejects(() => new SignalStore(dir).load(), error => error.code === 'EACCES')
  await chmod(file, 0o600)
  const reloaded = new SignalStore(dir)
  await reloaded.load()
  assert.equal(reloaded.get('sig_perm').payload.text, 'hi')
})

test('a failed state save leaves no temporary file behind (N2-05)', async (t) => {
  const { LiveState } = await import('./state.js')
  const { mkdir, readdir, rm: remove } = await import('node:fs/promises')
  const dir = await tempDir(t)
  const state = new LiveState(dir)
  await state.load()
  // Make the atomic rename fail: a directory cannot be replaced by rename(2) on any platform we support.
  await remove(join(dir, 'live-state.json'), { force: true })
  await mkdir(join(dir, 'live-state.json'))
  await assert.rejects(() => state.save())
  const leftovers = (await readdir(dir)).filter(name => name.startsWith('.live-state-'))
  assert.deepEqual(leftovers, [])
})

test('a closed store writes nothing and never leaves a temp file behind (review P2)', async (t) => {
  const dir = await tempDir(t)
  const stores = [
    { name: 'signal-log.json', store: new SignalStore(dir),
      write: store => store.commit(doc => { const item = signal('sig_closed'); doc.items[item.id] = item }) },
    { name: 'operations.json', store: new OperationStore(dir),
      write: store => store.save({ id: 'run_closed', ticketId: 'tkt_x', status: 'succeeded', startedAt: new Date().toISOString() }) },
    { name: 'acceptance.json', store: new AcceptanceStore(dir),
      write: store => store.save({ id: 'acc_closed', ticketId: 'tkt_x', round: 1, state: 'waiting',
        createdAt: new Date().toISOString() }) },
  ]
  for (const entry of stores) {
    await entry.store.load()
    await entry.write(entry.store)
    const before = await readFile(join(dir, entry.name), 'utf8')
    // stop() closes every ledger, so a run finishing after the engine was stopped must not rewrite the snapshot.
    entry.store.close()
    await assert.rejects(() => entry.write(entry.store), /closed/)
    assert.equal(await readFile(join(dir, entry.name), 'utf8'), before, entry.name)
  }
  // The temp file used to be `${pid}-${Date.now()}.json`, so two saves in one millisecond collided and one rm'd the
  // other's file. Nothing may survive, including after a partial write.
  assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.tmp')), [])
})
