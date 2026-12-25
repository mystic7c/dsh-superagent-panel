import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { appendActivity } from './activities.js'
const past = '2000-01-01T00:00:00Z'
async function fixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'schedule-reservation-'))
  const config = { enabled: false, repo: '/tmp/repo', defaultRepo: 'fixture',
    repos: [{ id: 'fixture', repo: '/tmp/repo' }], octo: { watchChatIds: [] }, executor: { enabled: true } }
  let enter, release, calls = 0, reserved = []
  const ready = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
  const engine = new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config, tokens: {} }),
    executeTicket: async () => { calls++; enter(); await gate; throw new Error('fixture refused before Run creation') },
  } })
  t.after(async () => { release(); engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  await engine.state.atomic(doc => { doc.tickets.one = { id: 'one', status: 'queued', title: 'original', links: {},
    automation: { mode: 'heartbeat', enabled: true, intervalMinutes: 10, executions: 0, nextAt: past } } })
  engine.queueScheduledRuns = items => { reserved.push(...items) }
  return { engine, config, ready, release, calls: () => calls, reserved,
    reserve: () => engine.tickSchedules(),
    execute: () => engine.executeScheduledTicket('one', reserved[0].mode, reserved[0].restore) }
}
for (const [name, mutate] of [
  ['execution count', row => { row.executions = 9 }],
  ['next run', row => { row.nextAt = '2030-01-01T00:00:00Z' }],
  ['last run', row => { row.lastRunAt = '2026-12-13T00:00:00Z' }],
]) test(`a late schedule refund preserves an operator-edited ${name}`, async t => {
  const f = await fixture(t)
  await f.reserve()
  const pending = f.execute(); await f.ready
  await f.engine.state.atomic(doc => { mutate(doc.tickets.one.automation) })
  const before = await readFile(f.engine.state.file, 'utf8')
  f.release(); await pending
  assert.equal(await readFile(f.engine.state.file, 'utf8'), before)
})
test('an unedited refused schedule attempt restores its own counters and removes its activity', async t => {
  const f = await fixture(t)
  await f.reserve()
  const pending = f.execute(); await f.ready
  f.release(); await pending
  const row = f.engine.state.tickets.one
  assert.equal(row.automation.executions, 0)
  assert.equal(row.automation.nextAt, past)
  assert.equal(row.activities.length, 0)
})
test('a refund preserves unrelated title and link metadata while restoring its own attempt', async t => {
  const f = await fixture(t)
  await f.reserve()
  const pending = f.execute(); await f.ready
  await f.engine.state.atomic(doc => { doc.tickets.one.title = 'edited'; doc.tickets.one.links.operatorNote = 'keep' })
  f.release(); await pending
  assert.equal(f.engine.state.tickets.one.automation.executions, 0)
  assert.equal(f.engine.state.tickets.one.title, 'edited')
  assert.equal(f.engine.state.tickets.one.links.operatorNote, 'keep')
})
test('a refund removes exactly its own activity and keeps a newer operator run event', async t => {
  const f = await fixture(t)
  await f.reserve()
  const attemptId = f.engine.state.tickets.one.activities.at(-1).id
  const pending = f.execute(); await f.ready
  let operatorId
  await f.engine.state.atomic(doc => { operatorId = appendActivity(doc.tickets.one, { kind: 'run', actorKind: 'user',
    detail: 'operator event', refs: { trigger: 'manual' } }).id })
  f.release(); await pending
  const activities = f.engine.state.tickets.one.activities
  assert.equal(activities.some(row => row.id === operatorId), true)
  assert.equal(activities.some(row => row.id === attemptId), false)
})
for (const change of ['disabled', 'postponed']) test(`a ${change} automation while the tick waits for Root cannot receive the old reservation`, async t => {
  const f = await fixture(t)
  let unblock, enter
  const gate = new Promise(resolve => { unblock = resolve }), queued = new Promise(resolve => { enter = resolve })
  const atomic = f.engine.state.atomic.bind(f.engine.state)
  const blocking = atomic(async doc => { await gate; if (change === 'disabled') doc.tickets.one.automation.enabled = false
    else doc.tickets.one.automation.nextAt = '2030-01-01T00:00:00Z' })
  f.engine.state.atomic = mutate => { enter(); return atomic(mutate) }
  const pending = f.reserve()
  await queued; unblock(); await blocking; await pending
  assert.equal(f.reserved.length, 0)
  assert.equal(f.engine.state.tickets.one.automation.executions, 0)
  if (change === 'disabled') assert.equal(f.engine.state.tickets.one.automation.enabled, false)
  else assert.equal(f.engine.state.tickets.one.automation.nextAt, '2030-01-01T00:00:00Z')
})
test('disabling automation after reservation stops the queued dispatch and preserves the edited reservation', async t => {
  const f = await fixture(t)
  await f.reserve()
  await f.engine.state.atomic(doc => { doc.tickets.one.automation.enabled = false })
  const before = await readFile(f.engine.state.file, 'utf8')
  f.release(); await f.execute()
  assert.equal(f.calls(), 0)
  assert.equal(await readFile(f.engine.state.file, 'utf8'), before)
})
test('revoking executor permission after reservation stops dispatch and refunds a matching unused attempt', async t => {
  const f = await fixture(t)
  await f.reserve()
  f.config.executor.enabled = false
  f.release(); await f.execute()
  assert.equal(f.calls(), 0)
  assert.equal(f.engine.state.tickets.one.automation.executions, 0)
})

test('a reserved final budget slot may dispatch and its proven unused attempt can be refunded', async t => {
  const f = await fixture(t)
  await f.engine.state.atomic(doc => { doc.tickets.one.automation.maxExecutions = 1 })
  await f.reserve()
  assert.equal(f.reserved.length, 1)
  const pending = f.execute()
  await Promise.race([f.ready, pending.then(() => { throw new Error('final reserved budget slot was refused') })])
  f.release(); await pending
  assert.equal(f.calls(), 1)
  assert.equal(f.engine.state.tickets.one.automation.executions, 0)
  assert.equal(f.engine.state.tickets.one.automation.maxExecutions, 1)
})
