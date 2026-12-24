import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AttentionPinsStore } from './attention-pins.js'
import { sortAttentionItems, attentionImpactOf, projectReminders } from './notify.js'
import { Engine } from './engine.js'
import { apply } from '../../index.js'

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

const API = '/superagent/api'

function fakeContext() {
  const disposers = []
  const context = {
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    webServer: {
      register(route) {
        context.handler = route.handler
        return () => { context.handler = undefined }
      },
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    handler: undefined,
  }
  return { context, disposers }
}

async function callApi(handler, method, path, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const out = { status: 0, json: undefined }
  const req = {
    method,
    url: path,
    headers: { host: '127.0.0.1:56897', 'x-superagent-request': '1' },
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
  }
  const res = {
    writeHead(status) { out.status = status },
    end(text) {
      const raw = text === undefined ? '' : String(text)
      try { out.json = JSON.parse(raw) } catch { out.json = undefined }
    },
  }
  await handler(req, res)
  return out
}

test('AC-ATTENTION-PRIORITY-01/02 engine routes for attention pin and reminder read/close are reachable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'attention-routes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'live.json'), JSON.stringify({ enabled: false, octo: { watchChatIds: [] } }))
  const { context, disposers } = fakeContext()
  await apply(context, { stateDir: dir })
  t.after(() => { for (const dispose of disposers.reverse()) { try { dispose() } catch { /* already disposed */ } } })
  const pin = await callApi(context.handler, 'POST', `${API}/engine/attention/pin`, { key: 'inbox:unknown', pinned: true })
  assert.equal(pin.status, 400)
  assert.equal(pin.json?.errorI18n?.code, 'engine.attention-pin-invalid')
  for (const action of ['read', 'close']) {
    const missing = await callApi(context.handler, 'POST', `${API}/engine/notification/nope/${action}`)
    assert.equal(missing.status, 404)
    assert.equal(missing.json?.errorI18n?.code, 'routes.notification-unknown')
  }
})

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

test('AC-ATTENTION-PRIORITY-01 attention pin keys must name a current goal attention item', async () => {
  const root = await mkdtemp(join(tmpdir(), 'attention-goal-pin-'))
  try {
    const repo = join(root, 'repo')
    await mkdir(join(repo, 'docs/specs/use-cases'), { recursive: true })
    await writeFile(join(repo, 'docs/specs/use-cases/orders.md'), [
      '## UC-ORD 下单', 'AC-ORD-001 AC-ORD-002', '', '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
      '| --- | --- | --- | --- | --- | --- |',
      '| AC-ORD-001 | 提交订单 | 正常 | 点击 | 生成订单 | 单测 |',
      '| AC-ORD-002 | 人工确认 | 现场 | 验收 | 通过 | 人工 |',
    ].join('\n'))
    const stateDir = join(root, 'state')
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({
      repos: [{ id: 'demo', name: 'Demo', repo }], defaultRepo: 'demo',
      octo: { watchChatIds: ['chat-1'], channelType: 2 }, notify: { enabled: false },
    }))
    await writeFile(join(stateDir, 'goals.json'), JSON.stringify({ version: 1, next: 902, goals: [{
      id: 'G-000901', objective: '导出合计行', repo: 'demo', env: 'uat', mode: 'loop', state: 'active',
      phase: 'testing', round: 1, maxRounds: 5, maxTickets: 8, scope: [{ uc: 'UC-ORD', acIds: [] }],
      doneWhen: [], issues: [], corrections: [], participants: [],
      activity: [{ at: 1_000_000, kind: 'open', text: '目标已创建' }], updatedAt: 1_000_000,
    }], pending: [] }))
    const engine = new Engine({ stateDir, log: () => {}, deps: {} })
    await engine.state.load()
    await engine.goals.load()
    await engine.goals.refreshSpecs(engine.goalContext().config, { force: true })
    assert.equal(engine.goals.project(engine.goals.get('G-000901'), engine.goalContext()).attention[0].id, 'ac:AC-ORD-002')
    const pinned = await engine.setAttentionPin({ key: 'attention:G-000901:ac:AC-ORD-002', pinned: true })
    assert.equal(pinned.changed, true)
    await assert.rejects(engine.setAttentionPin({ key: 'attention:G-000901:made-up', pinned: true }),
      error => error.code === 'attention-pin-invalid')
    await assert.rejects(engine.setAttentionPin({ key: 'attention:G-000999:ac:AC-ORD-002', pinned: true }),
      error => error.code === 'attention-pin-invalid')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('AC-ATTENTION-PRIORITY-02 merges new decisions into one reminder, keeps each path/status and never re-sends', async () => {
  await withEngine(async (engine) => {
    engine.state.state.decisions = {}
    await engine.inbox.load()
    await engine.inbox.refresh([])
    const client = fakeClient()
    const first = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:00:00Z') })
    assert.equal(first.seeded, 0)
    engine.state.state.tickets = { tkt_a: { ...ticket('tkt_a'), status: 'failed' }, tkt_b: ticket('tkt_b') }
    engine.state.state.decisions.dec_1 = { id: 'dec_1', kind: 'accept', ticketId: 'tkt_a', at: '2026-12-01T00:01:00Z' }
    await engine.refreshInbox()
    const second = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:02:00Z') })
    assert.equal(second.sent, 1)
    assert.equal(client.sent.length, 1)
    assert.match(client.sent[0].content, /已读或关闭.*不授权|Reading or closing does not authorize/)
    assert.match(client.sent[0].content, /dec_1|需求 tkt_a/)
    const rows = engine.notify.items.filter(item => item.type === 'reminder')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].decisions.length, 2)
    assert.ok(rows[0].decisionKeys.includes('intake:dec_1'))
    assert.ok(rows[0].decisionKeys.includes('inbox:failure:tkt_a:none'))

    const third = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:03:00Z') })
    assert.equal(third.sent, 0)
    assert.equal(client.sent.length, 1)

    const view = engine.inboxView()
    assert.equal(view.mergedReminders.length, 1)
    assert.deepEqual(view.mergedReminders[0].decisions.map(item => item.decisionKey).sort(),
      ['inbox:failure:tkt_a:none', 'intake:dec_1'])
    assert.ok(view.mergedReminders[0].decisions.every(item => item.status === 'pending' && item.path))

    const id = rows[0].id
    const before = JSON.stringify({ decisions: engine.state.state.decisions, inbox: engine.inbox.state })
    const read = await engine.readReminder(id)
    assert.equal(read.reminder.readAt !== undefined, true)
    assert.equal(JSON.stringify({ decisions: engine.state.state.decisions, inbox: engine.inbox.state }), before)
    assert.equal(engine.inboxView().mergedReminders.length, 1)

    const failure = engine.inboxItems().find(item => item.dedupeKey === 'failure:tkt_a:none')
    await engine.resolveInbox(failure.id, { action: 'retry' })
    const afterPartial = engine.inboxView().mergedReminders
    assert.deepEqual(afterPartial[0].decisions.map(item => item.decisionKey), ['intake:dec_1'])
    assert.equal((await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:05:00Z') })).sent, 0)
    assert.equal(client.sent.length, 1)

    engine.state.state.decisions.dec_3 = { id: 'dec_3', kind: 'accept', ticketId: 'tkt_b', at: '2026-12-01T00:06:00Z' }
    const fourth = await engine.pumpNotifications({ client, now: new Date('2026-12-01T00:07:00Z') })
    assert.equal(fourth.sent, 1)
    assert.equal(engine.notify.items.filter(item => item.type === 'reminder').length, 1)
    assert.ok(engine.notify.items.some(item => item.decisionKeys?.includes('intake:dec_3')))

    const dismissed = await engine.dismissTicket({ ticketId: 'tkt_a', note: 'handled original action' })
    assert.equal(dismissed.ticket.status, 'dismissed')
    const remaining = engine.inboxView().mergedReminders
    assert.deepEqual(remaining.flatMap(item => item.decisions.map(ref => ref.decisionKey)).sort(), ['intake:dec_3'])
    assert.equal(engine.state.state.decisions.dec_1.status, undefined)

    const beforeClose = JSON.stringify({ decisions: engine.state.state.decisions, tickets: engine.state.state.tickets,
      inbox: engine.inbox.state })
    const closed = await engine.closeReminder(id)
    assert.equal(closed.reminder.closedAt !== undefined, true)
    assert.equal(JSON.stringify({ decisions: engine.state.state.decisions, tickets: engine.state.state.tickets,
      inbox: engine.inbox.state }), beforeClose)
    assert.equal(engine.inboxView().mergedReminders.some(item => item.id === id), false)
    assert.deepEqual(engine.inboxView().mergedReminders.flatMap(item => item.decisions.map(ref => ref.decisionKey)), ['intake:dec_3'])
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

test('closed goal and superseded tickets leave all attention surfaces without hiding live failures', async () => {
  await withEngine(async engine => {
    await engine.goals.load()
    await engine.notify.load()
    const goal = { id: 'G-000095', state: 'active', chatId: 'chat-1', repo: 'web', objective: 'fixture', scope: [] }
    engine.goals.state.goals = [goal]
    const doc = engine.state.state
    const past = { ...ticket('past'), goalId: goal.id, status: 'failed' }
    const live = { ...ticket('live'), status: 'failed' }
    const old = { ...ticket('old'), status: 'superseded', goalId: goal.id }
    doc.tickets = { past, live, old }
    doc.ticketOrder = Object.keys(doc.tickets)
    doc.decisions = {}
    const decisions = []
    for (const t of Object.values(doc.tickets)) {
      doc.decisions[t.id] = { kind: 'accept', ticketId: t.id, id: t.id }
      decisions.push({ source: 'intake', decisionId: t.id, ticketId: t.id, decisionKey: 'intake:' + t.id })
    }
    decisions.push({ source: 'inbox', ticketId: 'past', decisionKey: 'inbox:failure:past:none' })
    engine.notify.state.items = [{ id: 'mixed', key: 'mixed', status: 'sent', decisions }]
    await engine.refreshInbox()
    assert.deepEqual(engine.inboxView().mergedReminders[0].decisions.map(d => d.decisionKey),
      ['intake:live', 'inbox:failure:past:none'])
    for (const state of ['done', 'done', 'stopped']) {
      goal.state = state
      await engine.refreshInbox()
      const view = engine.inboxView()
      assert.deepEqual(view.mergedReminders[0].decisions.map(d => d.ticketId), ['live'])
      assert.ok(!view.items.some(i => i.refs?.ticketId === 'past'))
      assert.deepEqual(engine.goalsView().queue.map(t => t.ticket), ['live'])
      assert.deepEqual(engine.ticketsView({ stage: 'failed' }).items.map(t => t.id), ['live'])
      assert.equal(engine.status().counts.needsHuman, 1)
      assert.ok(engine.ticketsView({ stage: 'done' }).items.find(t => t.id === 'past')?.historyOnly)
      assert.ok(!engine.deriveNotifyEventsAt().some(e => ['intake', 'failure'].includes(e.type) && e.ticketId !== 'live'))
    }
    assert.equal(past.status, 'failed')
    assert.equal(decisions.length, 4)
  })
})
