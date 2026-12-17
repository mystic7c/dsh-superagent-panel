import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { ticketCode } from './notify.js'

/** A fake Octo client: records sends, never touches the network. */
function fakeClient() {
  const sent = []
  return { sent, async sendText(payload) { sent.push(payload) } }
}

async function withEngine(config, state, run) {
  const dir = await mkdtemp(join(tmpdir(), 'engine-notify-'))
  try {
    await writeFile(join(dir, 'live.json'), JSON.stringify({ octo: { watchChatIds: ['chat-1'], channelType: 2 },
      notify: { enabled: true, allowSenderIds: ['u1'] }, ...config }, null, 2))
    const engine = new Engine({ stateDir: dir, log: () => {}, deps: {} })
    await engine.state.load()
    Object.assign(engine.state.state, state)
    await run(engine, dir)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

const ticket = (id, at = '2026-12-01T00:00:00.000Z') => ({ id, title: `需求 ${id}`, status: 'ready', createdAt: at,
  updatedAt: at, origin: { channelId: 'chat-1', channelType: 2 }, links: {} })

test('first pump seeds the baseline; later events post once and never twice', () => withEngine({}, {
  tickets: { tkt_a: ticket('tkt_a') },
  decisions: { dec_1: { id: 'dec_1', kind: 'accept', ticketId: 'tkt_a', at: '2026-11-30T00:00:00.000Z' } },
  runs: [],
}, async (engine, dir) => {
  const client = fakeClient()
  const first = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:00:00.000Z') })
  assert.equal(first.seeded, 1)
  assert.equal(client.sent.length, 0)
  assert.equal(engine.notify.baselineAt, '2026-12-01T00:00:00.000Z')

  engine.state.state.decisions.dec_2 = { id: 'dec_2', kind: 'accept', ticketId: 'tkt_b', at: '2026-12-01T00:01:00.000Z' }
  engine.state.state.tickets.tkt_b = ticket('tkt_b', '2026-12-01T00:01:00.000Z')
  const second = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:02:00.000Z') })
  assert.equal(second.sent, 1)
  assert.match(client.sent[0].content, new RegExp(`已接单`))
  assert.equal(client.sent[0].channelId, 'chat-1')

  const third = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:03:00.000Z') })
  assert.equal(third.sent, 0)
  assert.equal(client.sent.length, 1)
  void dir
}))

test('a post-send ledger failure is never classified as a definitive send failure or retried automatically', async t => {
  for (const committed of [false, true]) await t.test(committed ? 'acknowledgement lost' : 'not committed', () => withEngine({}, {}, async engine => {
    const client = fakeClient()
    await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:00:00Z') })
    await engine.notify.enqueue([{ key: 'sent-accounting-fixture', type: 'intake', channelId: 'chat-1', channelType: 2,
      priority: 'high', data: { title: 'local fixture' } }])
    const save = engine.notify.save.bind(engine.notify)
    engine.notify.save = async () => {
      if (engine.notify.items.some(item => item.status === 'sent')) {
        if (committed) await save()
        throw new Error('sent receipt IO failure')
      }
      await save()
    }
    await assert.rejects(engine.pumpNotifications({ client, now: new Date('2026-12-01T00:00:01Z') }), /sent receipt IO/)
    assert.equal(client.sent.length, 1, 'fake client only; no real network')
    assert.equal(engine.notify.items[0].status, 'sending')
    engine.notify.save = save
    await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:00:02Z') })
    assert.equal(client.sent.length, 1)
    assert.equal(engine.notify.items[0].status, committed ? 'sent' : 'sending')
  }))
})

test('only actual send failures are classified as failed or unknown and neither auto-retries', async t => {
  for (const timeout of [false, true]) await t.test(timeout ? 'timeout' : 'definitive failure', () => withEngine({}, {}, async engine => {
    const baseline = fakeClient()
    await engine.pumpNotifications({ client: baseline, now: new Date('2026-12-01T00:00:00Z') })
    await engine.notify.enqueue([{ key: 'send-error-fixture', type: 'intake', channelId: 'chat-1', channelType: 2,
      priority: 'high', data: { title: 'local fixture' } }])
    let attempts = 0
    const client = { async sendText() { attempts++; throw new Error(timeout ? 'ETIMEDOUT' : 'recipient unavailable') } }
    const result = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:00:01Z') })
    assert.equal(result[timeout ? 'unknown' : 'failed'], 1)
    assert.equal(engine.notify.items[0].status, timeout ? 'unknown' : 'failed')
    await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:00:02Z') })
    assert.equal(attempts, 1)
  }))
})

test('stopping during a notification send closes the ledger and prevents remaining claimed sends', () => withEngine({}, {}, async engine => {
  const client = fakeClient()
  await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:00:00Z') })
  await engine.notify.enqueue(['first', 'second'].map(key => ({ key, type: 'intake', channelId: 'chat-1', channelType: 2,
    priority: 'high', data: { title: key } })))
  const send = client.sendText.bind(client)
  client.sendText = async value => { await send(value); engine.stop() }
  await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:00:01Z') })
  assert.equal(client.sent.length, 1)
  assert.equal(engine.notify.closed, true)
  await assert.rejects(engine.notify.enqueue([{ key: 'late', type: 'intake' }]), /关闭|closed/)
}))

test('say "知道了" silences pending posts for that Ticket; unknown codes and foreign senders get a reply', () => withEngine({}, {
  tickets: { tkt_a: ticket('tkt_a') },
}, async engine => {
  const client = fakeClient()
  await engine.notify.enqueue([{ key: `inbox:gate:tkt_a:run_1`, type: 'gate', ticketId: 'tkt_a',
    ticketCode: ticketCode('tkt_a'), channelId: 'chat-1', channelType: 2, priority: 'urgent', data: {} }])
  const code = `T-${ticketCode('tkt_a')}`
  assert.equal(await engine.handleNotifyCommand({ text: `知道了 ${code}`, channelId: 'chat-1', fromUid: 'u1' }, engine.safeConfig().config, client), true)
  assert.equal(engine.notify.items.every(item => item.status !== 'pending'), true)
  assert.match(client.sent.at(-1).content, /已确认/)

  const unknown = await engine.handleNotifyCommand({ text: '重试 T-ZZZZZ', channelId: 'chat-1', fromUid: 'u1' }, engine.safeConfig().config, client)
  assert.equal(unknown, true)
  assert.match(client.sent.at(-1).content, /没找到/)

  const denied = await engine.handleNotifyCommand({ text: `重试 ${code}`, channelId: 'chat-1', fromUid: 'u2' }, engine.safeConfig().config, client)
  assert.equal(denied, true)
  assert.match(client.sent.at(-1).content, /没有操作权限/)

  // Not a command: leave it to intake.
  assert.equal(await engine.handleNotifyCommand({ text: '这个需求帮我看看', channelId: 'chat-1', fromUid: 'u1' }, engine.safeConfig().config, client), false)
}))

test('a notice past the shared reply window refuses group actions but still allows 知道了', () => withEngine({}, {
  tickets: { tkt_q: { ...ticket('tkt_q'), status: 'awaiting-answer' } },
}, async engine => {
  const client = fakeClient()
  const code = `T-${ticketCode('tkt_q')}`
  await engine.notify.enqueue([{ key: `question:tkt_q:run_1`, type: 'question', ticketId: 'tkt_q',
    ticketCode: ticketCode('tkt_q'), channelId: 'chat-1', channelType: 2, priority: 'high', expectsReply: true, data: {} }],
  { now: new Date(Date.now() - 48 * 3600_000).toISOString(), expireHours: 24 })
  assert.equal(await engine.handleNotifyCommand({ text: `回答 ${code} 继续`, channelId: 'chat-1', fromUid: 'u1' },
    engine.safeConfig().config, client), true)
  assert.match(client.sent.at(-1).content, /回复有效期/)
  assert.equal(engine.state.tickets.tkt_q.status, 'awaiting-answer')
  assert.equal(await engine.handleNotifyCommand({ text: `知道了 ${code}`, channelId: 'chat-1', fromUid: 'u1' },
    engine.safeConfig().config, client), true)
  assert.match(client.sent.at(-1).content, /已确认/)
}))

test('legacy notify.json without baseline seeds first-enable only; later events still post', () => withEngine({}, {
  tickets: { tkt_old: ticket('tkt_old', '2026-11-30T00:00:00.000Z') },
  decisions: { dec_old: { id: 'dec_old', kind: 'accept', ticketId: 'tkt_old', at: '2026-11-30T00:00:00.000Z' } },
  runs: [],
}, async (engine, dir) => {
  await writeFile(join(dir, 'notify.json'), JSON.stringify({ schemaVersion: 1, createdAt: '2026-11-30T00:00:00.000Z',
    items: [], rejections: [] }))
  const client = fakeClient()
  const first = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:00:00.000Z') })
  assert.equal(first.seeded, 1)
  assert.equal(client.sent.length, 0)
  assert.equal(engine.notify.baselineAt, '2026-12-01T00:00:00.000Z')
  assert.equal(engine.notify.dedupeMigrated, true)
  engine.state.state.tickets.tkt_new = ticket('tkt_new', '2026-12-01T00:02:00.000Z')
  engine.state.state.decisions.dec_new = { id: 'dec_new', kind: 'accept', ticketId: 'tkt_new', at: '2026-12-01T00:02:00.000Z' }
  const second = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:03:00.000Z') })
  assert.equal(second.sent, 1)
  assert.equal(client.sent.length, 1)
  assert.match(client.sent[0].content, /tkt_new/)
  const third = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:04:00.000Z') })
  assert.equal(third.sent, 0)
  assert.equal(client.sent.length, 1)
}))

test('legacy baselined file with >500 historical events absorbs across a restart without replaying', () => withEngine({
  notify: { enabled: true, allowSenderIds: ['u1'], maxPerPump: 50 },
}, {}, async (engine, dir) => {
  const total = 520
  for (let index = 0; index < total; index += 1) {
    const id = `tkt_${String(index).padStart(3, '0')}`
    const at = '2026-12-01T00:00:01.000Z'
    engine.state.state.tickets[id] = ticket(id, at)
    engine.state.state.decisions[`dec_${index}`] = { id: `dec_${index}`, kind: 'accept', ticketId: id, at }
  }
  await writeFile(join(dir, 'notify.json'), JSON.stringify({ schemaVersion: 1, createdAt: '2026-12-01T00:00:00.000Z',
    baselineAt: '2026-12-01T00:00:00.000Z', items: [], rejections: [] }))
  // Simulate an unrelated durable save before the backfill, then a restart: the file must still be recognised legacy.
  await engine.notify.load()
  assert.equal(engine.notify.dedupeMigrated, false)
  await engine.notify.recoverStale(Date.parse('2026-12-01T00:00:00.000Z'))
  const restarted = new Engine({ stateDir: dir, log: () => {}, deps: {} })
  try {
    await restarted.state.load()
    Object.assign(restarted.state.state, engine.state.state)
    const client = fakeClient()
    const migrated = await restarted.pumpNotifications({ client, now: new Date('2026-12-01T00:02:00.000Z') })
    assert.equal(migrated.sent ?? 0, 0)
    assert.equal(client.sent.length, 0)
    assert.equal(restarted.notify.dedupeMigrated, true)
    assert.equal(restarted.notify.state.seenKeys.length, total)
    restarted.state.state.tickets.tkt_new = ticket('tkt_new', '2026-12-01T00:05:00.000Z')
    restarted.state.state.decisions.dec_new = { id: 'dec_new', kind: 'accept', ticketId: 'tkt_new',
      at: '2026-12-01T00:05:00.000Z' }
    const after = await restarted.pumpNotifications({ client, now: new Date('2026-12-01T00:06:00.000Z') })
    assert.equal(after.sent, 1)
    assert.equal(client.sent.length, 1)
    assert.match(client.sent[0].content, /tkt_new/)
  } finally { await restarted.notify.close?.() }
}))

test('>500 derived events each enqueue and send once across multi-pump trimming', () => withEngine({
  notify: { enabled: true, allowSenderIds: ['u1'], maxPerPump: 10 },
}, {}, async engine => {
  const client = fakeClient()
  const first = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:00:00.000Z') })
  assert.equal(first.seeded, 0)
  assert.equal(client.sent.length, 0)
  const total = 520
  for (let index = 0; index < total; index += 1) {
    const id = `tkt_${String(index).padStart(3, '0')}`
    const at = '2026-12-01T00:01:00.000Z'
    engine.state.state.tickets[id] = ticket(id, at)
    engine.state.state.decisions[`dec_${index}`] = { id: `dec_${index}`, kind: 'accept', ticketId: id, at }
  }
  let posted = 0
  for (let pump = 0; pump < 60; pump += 1) {
    const result = await engine.pumpNotifications({ client,
      now: new Date(Date.parse('2026-12-01T00:02:00.000Z') + pump * 60_000) })
    posted += result.sent ?? 0
  }
  // The 500-row ledger keeps the newest 500 events; the older 20 are trimmed once and never re-derived because
  // their keys stay in seenKeys. No key is enqueued or sent twice.
  assert.equal(posted, 500)
  assert.equal(client.sent.length, 500)
  const titles = client.sent.map(payload => String(payload.content).match(/需求 (tkt_\d{3})/)?.[1]).filter(Boolean)
  assert.equal(titles.length, 500)
  assert.equal(new Set(titles).size, 500)
  assert.equal(engine.notify.state.seenKeys.length, total)
  assert.equal(engine.notify.items.length, 500)
  const quiet = await engine.pumpNotifications({ client, now: new Date('2026-12-01T02:00:00.000Z') })
  assert.equal(quiet.sent ?? 0, 0)
  assert.equal(quiet.enqueued ?? 0, 0)
  assert.equal(client.sent.length, 500)
}))
