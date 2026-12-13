import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
async function fixture(t, status = 'queued') {
  const stateDir = await mkdtemp(join(tmpdir(), 'stop-transaction-'))
  const engine = new Engine({ stateDir, log: () => {}, deps: { loadConfig: () => ({ exists: true,
    config: { enabled: false, repo: '/tmp/repo', octo: { watchChatIds: [] }, executor: { enabled: false } }, tokens: {} }) } })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  await engine.state.atomic(doc => { doc.tickets.one = { id: 'one', status, title: 'fixture', links: {}, activities: [] } })
  return engine
}
for (const status of ['queued', 'working']) test(`a failed ${status} stop write restores the original projection and retry persists`, async t => {
  const engine = await fixture(t, status), row = engine.state.tickets.one, activities = row.activities
  const before = await readFile(engine.state.file, 'utf8'), save = engine.state.save.bind(engine.state)
  engine.state.save = async () => { throw new Error('fixture stop save failed') }
  await assert.rejects(engine.requestStop('one', { by: 'fixture' }), /fixture stop save failed/)
  assert.equal(engine.state.tickets.one, row)
  assert.equal(row.activities, activities)
  assert.equal(row.status, status)
  assert.equal(row.stop, undefined)
  assert.equal(row.stopRequested, undefined)
  assert.equal(row.activities.length, 0)
  assert.equal(await readFile(engine.state.file, 'utf8'), before)
  engine.state.save = save
  const result = await engine.requestStop('one', { by: 'fixture' })
  assert.ok(result.ticket)
  const saved = JSON.parse(await readFile(engine.state.file, 'utf8')).tickets.one
  assert.equal(saved.status, status === 'queued' ? 'ready' : 'working')
  assert.ok(status === 'queued' ? saved.stop.confirmedAt : saved.stopRequested.at)
  assert.equal(saved.activities.length, 1)
})
for (const status of ['queued', 'working']) test(`a lost ${status} stop acknowledgement retains the actual persisted request`, async t => {
  const engine = await fixture(t, status), save = engine.state.save.bind(engine.state)
  engine.state.save = async () => { await save(); throw new Error('fixture stop acknowledgement lost') }
  await assert.rejects(engine.requestStop('one', { by: 'fixture' }), /fixture stop acknowledgement lost/)
  const committed = await readFile(engine.state.file, 'utf8')
  const actual = JSON.parse(committed).tickets.one
  assert.ok(status === 'queued' ? actual.stop.confirmedAt : actual.stopRequested.at)
  engine.state.save = save
  await engine.requestStop('one', { by: 'fixture retry' })
  assert.equal(engine.state.tickets.one.activities.length, 1)
  assert.equal(await readFile(engine.state.file, 'utf8'), committed)
  assert.equal(status === 'queued' ? engine.state.tickets.one.stop.by : engine.state.tickets.one.stopRequested.by, 'fixture')
})
test('a stopped Engine refuses a stop request without pre-mutating its closed document', async t => {
  const engine = await fixture(t), before = JSON.stringify(engine.state.tickets.one)
  engine.stop()
  assert.equal((await engine.requestStop('one')).skipped, 'stopped')
  assert.equal(JSON.stringify(engine.state.tickets.one), before)
})
test('a queued stop request rechecks a Ticket that closed before its Root transaction', async t => {
  const engine = await fixture(t)
  let unblock, enter
  const gate = new Promise(resolve => { unblock = resolve }), queued = new Promise(resolve => { enter = resolve })
  const atomic = engine.state.atomic.bind(engine.state)
  const blocking = atomic(async doc => { await gate; doc.tickets.one.status = 'closed' })
  engine.state.atomic = mutate => { enter(); return atomic(mutate) }
  const pending = engine.requestStop('one')
  await queued; unblock(); await blocking
  const result = await pending
  assert.match(result.invalid, /closed/)
  assert.equal(engine.state.tickets.one.status, 'closed')
  assert.equal(engine.state.tickets.one.stop, undefined)
  assert.equal(engine.state.tickets.one.activities.length, 0)
})
test('a queued old stop request returns stopped after reload without rewriting the new Root', async t => {
  const engine = await fixture(t)
  let unblock, enter
  const gate = new Promise(resolve => { unblock = resolve }), queued = new Promise(resolve => { enter = resolve })
  const atomic = engine.state.atomic.bind(engine.state)
  const blocking = atomic(async () => { await gate }).catch(() => {})
  engine.state.atomic = mutate => { enter(); return atomic(mutate) }
  const pending = engine.requestStop('one')
  const observed = pending.then(value => ({ value }), error => ({ error }))
  await queued
  engine.stop(); unblock(); await blocking; await engine.load()
  const before = await readFile(engine.state.file, 'utf8'), result = await observed
  assert.equal(result.value?.skipped, 'stopped')
  assert.equal(await readFile(engine.state.file, 'utf8'), before)
})
