import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AttentionPinsStore } from './attention-pins.js'
import { sortAttentionItems, attentionImpactOf, projectReminders } from './notify.js'
import { Engine } from './engine.js'

function fakeClient() {
  const sent = []
  return { sent, async sendText(payload) { sent.push(payload) } }
}

async function withEngine(run) {
  const dir = await mkdtemp(join(tmpdir(), 'attention-priority-'))
  try {
    await writeFile(join(dir, 'live.json'), JSON.stringify({ octo: { watchChatIds: ['chat-1'], channelType: 2 },
      notify: { enabled: true, allowSenderIds: ['u1'] } }, null, 2))
    const engine = new Engine({ stateDir: dir, log: () => {}, deps: {} })
    await engine.state.load()
    await run(engine, dir)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

const ticket = (id, at = '2026-12-01T00:00:00.000Z') => ({ id, title: `需求 ${id}`, status: 'ready', createdAt: at,
  updatedAt: at, origin: { channelId: 'chat-1', channelType: 2 }, links: {} })

test('AC-ATTENTION-PRIORITY-01 sorts by pinned -> impact -> waiting -> codepoint key with legacy fallback', () => {
  const items = [
    { key: 'inbox:compliance', kind: 'compliance', scope: 'goal', since: '2026-01-01T00:00:00Z' },
    { key: 'inbox:ticket-Z', scope: 'ticket', since: '2026-01-01T00:00:00Z' },
    { key: 'inbox:ticket-a', scope: 'ticket', since: '2026-01-01T00:00:00Z' },
    { key: 'inbox:missing-since', scope: 'ticket', since: 'not-a-date' },
    { key: 'attention:G:node', scope: 'node', since: 1000 },
    { key: 'attention:G:old', scope: 'goal', since: '2026-01-01T00:00:00Z' },
    { key: 'attention:G:new', scope: 'goal', since: '2026-01-02T00:00:00Z' },
    { key: 'inbox:pinned', scope: 'ticket', since: '2026-06-01T00:00:00Z' },
  ]
  const sorted = sortAttentionItems(items, { pins: ['inbox:pinned'] }).map(item => item.key)
  assert.deepEqual(sorted, [
    'inbox:pinned',
    'attention:G:old',
    'attention:G:new',
    'attention:G:node',
    'inbox:ticket-Z',
    'inbox:ticket-a',
    'inbox:missing-since',
    'inbox:compliance',
  ])
  assert.equal(attentionImpactOf({ scope: 'goal' }), 0)
  assert.equal(attentionImpactOf({ scope: 'node' }), 1)
  assert.equal(attentionImpactOf({ scope: 'ticket' }), 2)
  assert.equal(attentionImpactOf({ kind: 'compliance' }), 3)
  assert.equal(attentionImpactOf({ impact: 1, scope: 'goal' }), 1)
})

test('AC-ATTENTION-PRIORITY-01 pins persist atomically across reload and are idempotent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'attention-pins-'))
  try {
    const store = new AttentionPinsStore(dir)
    await store.load()
    assert.deepEqual(store.list(), [])
    assert.equal(await store.set('attention:G-1:ac:AC-1', true), true)
    assert.equal(await store.set('inbox:accept:tkt_a', true), true)
    assert.equal(await store.set('attention:G-1:ac:AC-1', true), false)
    const reloaded = new AttentionPinsStore(dir)
    await reloaded.load()
    assert.deepEqual(reloaded.list().sort(), ['attention:G-1:ac:AC-1', 'inbox:accept:tkt_a'])
    assert.equal(await reloaded.set('inbox:accept:tkt_a', false), true)
    assert.equal(await reloaded.set('inbox:accept:tkt_a', false), false)
    const third = new AttentionPinsStore(dir)
    await third.load()
    assert.deepEqual(third.list(), ['attention:G-1:ac:AC-1'])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('AC-ATTENTION-PRIORITY-01 engine pin API validates keys and keeps inbox/goal ledgers untouched', async () => {
  await withEngine(async (engine, dir) => {
    await engine.notify.load()
    await engine.inbox.load()
    await engine.inbox.refresh([{ kind: 'gate', blocking: true, priority: 'urgent', title: 'gate', summary: 'failed',
      dedupeKey: 'gate:tkt_a:run_1', refs: { ticketId: 'tkt_a' } }])
    await engine.attentionPins.load()
    const view = engine.inboxView()
    assert.equal(view.attentionPins.length, 0)
    const key = 'inbox:gate:tkt_a:run_1'
    const pinned = await engine.setAttentionPin({ key, pinned: true })
    assert.equal(pinned.ok, true)
    assert.equal(pinned.changed, true)
    assert.deepEqual(engine.inboxView().attentionPins, [key])
    assert.equal((await engine.setAttentionPin({ key, pinned: true })).changed, false)
    const reloaded = new AttentionPinsStore(dir)
    await reloaded.load()
    assert.deepEqual(reloaded.list(), [key])
    await assert.rejects(engine.setAttentionPin({ key: 'inbox:unknown', pinned: true }), error => error.code === 'attention-pin-invalid')
    assert.equal(engine.inboxItems()[0].resolvedAt, undefined)
    const unpinned = await engine.setAttentionPin({ key, pinned: false })
    assert.equal(unpinned.changed, true)
    assert.deepEqual(engine.inboxView().attentionPins, [])
  })
})

test('AC-ATTENTION-PRIORITY-02 merges new decisions into one reminder, keeps each path/status and never re-sends', async () => {
  await withEngine(async (engine) => {
    engine.state.state.tickets = { tkt_a: ticket('tkt_a') }
    engine.state.state.decisions = {}
    const client = fakeClient()
    const first = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:00:00Z') })
    assert.equal(first.seeded, 0)
    engine.state.state.decisions.dec_1 = { id: 'dec_1', kind: 'accept', ticketId: 'tkt_a', at: '2026-12-01T00:01:00Z' }
    engine.state.state.decisions.dec_2 = { id: 'dec_2', kind: 'accept', ticketId: 'tkt_a', at: '2026-12-01T00:01:30Z' }
    const second = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:02:00Z') })
    assert.equal(second.sent, 1)
    assert.equal(client.sent.length, 1)
    assert.match(client.sent[0].content, /已读或关闭.*不授权|Reading or closing does not authorize/)
    assert.match(client.sent[0].content, /dec_1|需求 tkt_a/)
    const rows = engine.notify.items.filter(item => item.type === 'reminder')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].decisions.length, 2)
    assert.ok(rows[0].decisionKeys.includes('intake:dec_1'))
    assert.ok(rows[0].decisionKeys.includes('intake:dec_2'))

    const third = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:03:00Z') })
    assert.equal(third.sent, 0)
    assert.equal(client.sent.length, 1)

    const view = engine.inboxView()
    assert.equal(view.mergedReminders.length, 1)
    assert.deepEqual(view.mergedReminders[0].decisions.map(item => item.decisionKey).sort(),
      ['intake:dec_1', 'intake:dec_2'])
    assert.ok(view.mergedReminders[0].decisions.every(item => item.status === 'pending' && item.path))

    const id = rows[0].id
    const before = JSON.stringify({ decisions: engine.state.state.decisions, inbox: engine.inbox.state })
    const read = await engine.readReminder(id)
    assert.equal(read.reminder.readAt !== undefined, true)
    assert.equal(JSON.stringify({ decisions: engine.state.state.decisions, inbox: engine.inbox.state }), before)
    assert.equal(engine.inboxView().mergedReminders.length, 1)

    engine.state.state.decisions.dec_1 = { ...engine.state.state.decisions.dec_1, status: 'resolved', resolvedAt: '2026-12-01T00:04:00Z' }
    const afterPartial = engine.inboxView().mergedReminders
    assert.deepEqual(afterPartial[0].decisions.map(item => item.decisionKey), ['intake:dec_2'])
    assert.equal((await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:05:00Z') })).sent, 0)
    assert.equal(client.sent.length, 1)

    engine.state.state.decisions.dec_3 = { id: 'dec_3', kind: 'accept', ticketId: 'tkt_a', at: '2026-12-01T00:06:00Z' }
    const fourth = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:07:00Z') })
    assert.equal(fourth.sent, 1)
    assert.equal(engine.notify.items.filter(item => item.type === 'reminder').length, 1)
    assert.ok(engine.notify.items.some(item => item.decisionKeys?.includes('intake:dec_3')))

    const beforeClose = JSON.stringify({ decisions: engine.state.state.decisions, inbox: engine.inbox.state })
    const closed = await engine.closeReminder(id)
    assert.equal(closed.reminder.closedAt !== undefined, true)
    assert.equal(JSON.stringify({ decisions: engine.state.state.decisions, inbox: engine.inbox.state }), beforeClose)
    assert.equal(engine.inboxView().mergedReminders.some(item => item.id === id), false)
  })
})

test('AC-ATTENTION-PRIORITY-02 closing an unsent reminder drops only its delivery and no pending decisions stay visible', async () => {
  await withEngine(async (engine) => {
    await engine.notify.load()
    const row = await engine.notify.enqueue([{ key: 'reminder:manual', type: 'reminder', channelId: 'chat-1', channelType: 2,
      ticketId: 'tkt_a', ticketCode: 'ABCDE', decisionKeys: ['intake:dec_x'],
      decisions: [{ decisionKey: 'intake:dec_x', source: 'intake', decisionId: 'dec_x', kind: 'accept', ticketId: 'tkt_a',
        title: 'x', path: 'ticket:tkt_a' }] }])
    assert.equal(row, 1)
    const item = engine.notify.items.find(entry => entry.key === 'reminder:manual')
    const closed = await engine.closeReminder(item.id)
    assert.equal(closed.status, 'dropped')
    assert.equal(closed.dropReason, 'reminder-closed')
    const view = projectReminders({ notify: engine.notify.state, state: { decisions: {} }, inbox: [], now: '2026-12-01T00:00:00Z' })
    assert.equal(view.length, 0)
    assert.equal(await engine.closeReminder('ntf_missing'), undefined)
    assert.equal(await engine.readReminder('ntf_missing'), undefined)
  })
})
