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
