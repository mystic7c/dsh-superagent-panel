import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
const past = '2000-01-01T00:00:00Z'
const items = (ids = ['one', 'two']) => ids.map(ticketId => ({ ticketId, mode: 'heartbeat', restore: { executions: 0, nextAt: past } }))
async function fixture(t, { fails = false } = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'schedule-lifecycle-'))
  let enter, release, first = true
  const ready = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
  const calls = []
  const config = { enabled: false, repo: '/tmp/repo', defaultRepo: 'fixture',
    repos: [{ id: 'fixture', repo: '/tmp/repo' }], octo: { watchChatIds: [] }, executor: { enabled: true } }
  const engine = new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config, tokens: {} }),
    executeTicket: async ({ ticketId }) => {
      calls.push(ticketId)
      if (first) { first = false; enter(); await gate; if (fails) throw new Error('fixture scheduled failure') }
      return { status: 'done' }
    },
  } })
  t.after(async () => { release(); engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  await engine.state.atomic(doc => { for (const id of ['one', 'two']) doc.tickets[id] = { id, status: 'queued', links: {},
    automation: { mode: 'heartbeat', enabled: true, intervalMinutes: 10, nextAt: past, executions: 1 } } })
  return { engine, ready, release, calls }
}
for (const fails of [false, true]) test(`an old scheduled batch stops after its first ${fails ? 'failure' : 'success'} across reload`, async t => {
  const f = await fixture(t, { fails })
  f.engine.queueScheduledRuns(items())
  const pending = f.engine.scheduleDispatchQueue
  await f.ready
  f.engine.stop(); await f.engine.load()
  const before = await readFile(f.engine.state.file, 'utf8')
  f.release(); await pending
  assert.deepEqual(f.calls, ['one'])
  assert.equal(await readFile(f.engine.state.file, 'utf8'), before)
  f.engine.queueScheduledRuns(items(['two']))
  await f.engine.scheduleDispatchQueue
  assert.deepEqual(f.calls, ['one', 'two'])
})
test('a stopped scheduled executor starts no new work', async t => {
  const f = await fixture(t)
  f.engine.stop(); f.release()
  assert.equal((await f.engine.executeScheduledTicket('one', 'heartbeat', items(['one'])[0].restore)).skipped, 'stopped')
  assert.deepEqual(f.calls, [])
})
test('a stopped scheduled queue does not enqueue a new batch', async t => {
  const f = await fixture(t)
  f.engine.stop(); f.release()
  f.engine.queueScheduledRuns(items())
  await f.engine.scheduleDispatchQueue
  assert.deepEqual(f.calls, [])
  assert.equal(f.engine.scheduleDispatching.size, 0)
})
test('a scheduled failure from the old lifetime cannot refund over a new automation counter', async t => {
  const f = await fixture(t, { fails: true }), pending = f.engine.executeScheduledTicket('one', 'heartbeat', items(['one'])[0].restore)
  await f.ready
  f.engine.stop(); await f.engine.load()
  await f.engine.state.atomic(doc => { doc.tickets.one.automation.executions = 9; doc.tickets.one.automation.nextAt = '2030-01-01T00:00:00Z' })
  const before = await readFile(f.engine.state.file, 'utf8')
  f.release(); await pending
  assert.equal(await readFile(f.engine.state.file, 'utf8'), before)
  assert.equal(f.engine.state.tickets.one.automation.executions, 9)
})
test('a scheduled batch waiting behind another queue cannot begin after reload', async t => {
  const f = await fixture(t)
  let unblock
  f.engine.scheduleDispatchQueue = new Promise(resolve => { unblock = resolve })
  f.engine.queueScheduledRuns(items())
  const pending = f.engine.scheduleDispatchQueue
  f.engine.stop(); await f.engine.load()
  f.release(); unblock(); await pending
  assert.deepEqual(f.calls, [])
})
test('a tick waiting after attempt persistence cannot enqueue work into a reloaded engine', async t => {
  const f = await fixture(t)
  let enter, release, first = true
  const ready = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const atomic = f.engine.state.atomic.bind(f.engine.state)
  f.engine.state.atomic = async mutate => { const value = await atomic(mutate); if (first) { first = false; enter(); await gate }; return value }
  const pending = f.engine.tickSchedules()
  await ready
  f.engine.stop(); await f.engine.load()
  const before = await readFile(f.engine.state.file, 'utf8')
  f.release(); release(); await pending
  await f.engine.scheduleDispatchQueue
  assert.deepEqual(f.calls, [])
  assert.equal(await readFile(f.engine.state.file, 'utf8'), before)
})
test('an old tick finally cannot release the new lifetime tick slot', async t => {
  const f = await fixture(t)
  let enterOld, releaseOld, enterFresh, releaseFresh, stage = 0
  const oldReady = new Promise(resolve => { enterOld = resolve }), oldGate = new Promise(resolve => { releaseOld = resolve })
  const freshReady = new Promise(resolve => { enterFresh = resolve }), freshGate = new Promise(resolve => { releaseFresh = resolve })
  t.after(() => { releaseOld(); releaseFresh() })
  const atomic = f.engine.state.atomic.bind(f.engine.state)
  f.engine.state.atomic = async mutate => {
    const value = await atomic(mutate)
    if (stage === 0) { stage = 1; enterOld(); await oldGate }
    else if (stage === 2) { stage = 3; enterFresh(); await freshGate }
    return value
  }
  const old = f.engine.tickSchedules()
  await oldReady
  f.engine.stop(); await f.engine.load()
  await atomic(doc => { doc.tickets.one.automation.nextAt = past })
  stage = 2
  const fresh = f.engine.tickSchedules()
  await Promise.race([freshReady, fresh.then(value => { throw new Error(`fresh tick did not acquire slot: ${JSON.stringify(value)}`) })])
  f.release(); releaseOld(); await old
  const other = await f.engine.tickSchedules()
  assert.equal(other.busy, true)
  releaseFresh(); await fresh
  await f.engine.scheduleDispatchQueue
})

test('a late old batch cannot clear the working marker of a fresh scheduled run', async t => {
  const f = await fixture(t)
  let enterOld, releaseOld, enterFresh, releaseFresh, count = 0, timer
  const oldReady = new Promise(resolve => { enterOld = resolve }), oldGate = new Promise(resolve => { releaseOld = resolve })
  const freshReady = new Promise(resolve => { enterFresh = resolve }), freshGate = new Promise(resolve => { releaseFresh = resolve })
  t.after(() => { clearTimeout(timer); releaseOld(); releaseFresh() })
  f.engine.deps.executeTicket = async () => {
    if (++count === 1) { enterOld(); await oldGate }
    else { enterFresh(); await freshGate }
    return { status: 'done' }
  }
  f.engine.queueScheduledRuns(items(['one']))
  const old = f.engine.scheduleDispatchQueue
  await oldReady
  f.engine.stop(); await f.engine.load()
  f.engine.queueScheduledRuns(items(['one']))
  const fresh = f.engine.scheduleDispatchQueue
  try {
    await Promise.race([freshReady, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('fresh run remained blocked by old lifetime queue')), 3000) })])
  } finally { clearTimeout(timer) }
  releaseOld(); await old
  assert.equal(f.engine.automationSkipReason(f.engine.state.tickets.one, { executor: { enabled: true } }), 'working')
  releaseFresh(); await fresh
  assert.notEqual(f.engine.automationSkipReason(f.engine.state.tickets.one, { executor: { enabled: true } }), 'working')
})
