import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'

async function opened(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'notify-lifetime-'))
  await writeFile(join(stateDir, 'live.json'), JSON.stringify({ enabled: false, octo: { watchChatIds: ['fixture'], channelType: 2 },
    notify: { enabled: true, perTicketSeconds: 0, maxPerPump: 5 } }))
  const engine = new Engine({ stateDir, log: () => {}, deps: {} })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  await engine.pumpNotifications({ client: { sendText: async () => {} }, now: new Date('2026-12-12T00:00:00Z') })
  return engine
}
const events = keys => keys.map(key => ({ key, type: 'intake', channelId: 'fixture', channelType: 2, priority: 'high', data: { title: key } }))

test('a notification client resolved after stop and reload cannot send an old pump batch', async t => {
  const engine = await opened(t)
  await engine.notify.enqueue(events(['first']))
  let entered, release, sends = 0
  const ready = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
  const client = { async sendText() { sends++ } }
  engine.ensureClient = async () => { entered(); await gate; return client }
  const pending = engine.pumpNotifications({ now: new Date('2026-12-12T00:00:01Z') })
  await ready
  engine.stop()
  await engine.load()
  const bytes = await readFile(engine.notify.file, 'utf8')
  release()
  const result = await pending
  assert.equal(result.skipped, 'stopped')
  assert.equal(sends, 0)
  assert.equal(await readFile(engine.notify.file, 'utf8'), bytes)
  const fresh = await engine.pumpNotifications({ client, now: new Date('2026-12-12T00:00:02Z') })
  assert.equal(fresh.sent, 1)
  assert.equal(sends, 1)
})

for (const outcome of ['success', 'failure']) test(`late notification send ${outcome} cannot mark a reopened ledger or send its next claimed row`, async t => {
  const engine = await opened(t)
  await engine.notify.enqueue(events(['first', 'second']))
  let entered, release, sends = 0
  const ready = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
  const client = { async sendText() {
    sends++
    entered()
    await gate
    if (outcome === 'failure') throw new Error('fixture failure after reload')
  } }
  const pending = engine.pumpNotifications({ client, now: new Date('2026-12-12T00:00:01Z') })
  await ready
  engine.stop()
  await engine.load()
  const bytes = await readFile(engine.notify.file, 'utf8')
  release()
  const result = await pending
  assert.equal(result.skipped, 'stopped')
  assert.equal(sends, 1)
  assert.equal(await readFile(engine.notify.file, 'utf8'), bytes)
  assert.deepEqual(engine.notify.items.map(row => row.status), ['sending', 'sending'])
  const fresh = await engine.pumpNotifications({ client: { async sendText() { sends++ } }, now: new Date('2026-12-12T00:06:00Z') })
  assert.equal(fresh.sent, 0)
  assert.equal(sends, 1)
  assert.deepEqual(engine.notify.items.map(row => row.status), ['unknown', 'unknown'])
})

test('an old Octo client factory cannot replace the client cached by a reopened Engine', async t => {
  const engine = await opened(t)
  const loaded = { ...engine.readConfig(), tokens: { octo: 'fixture-token' } }
  let entered, release, calls = 0
  const ready = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
  const oldClient = { id: 'old' }, newClient = { id: 'new' }
  engine.deps.createClient = async () => {
    calls++
    if (calls === 1) { entered(); await gate; return oldClient }
    return newClient
  }
  const old = engine.ensureClient(loaded)
  await ready
  engine.stop()
  await engine.load()
  assert.equal(await engine.ensureClient(loaded), newClient)
  release()
  assert.equal(await old, undefined)
  assert.equal(engine.client, newClient)
  assert.equal(await engine.ensureClient(loaded), newClient)
  assert.equal(calls, 2)
})
