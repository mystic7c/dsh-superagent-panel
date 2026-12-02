import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ticketCode, ticketLabel, resolveTicketCode, deriveNotifyEvents, renderNotification, parseNotifyCommand,
  isNotifyCommand, inQuietHours, deriveDigestEvents, CODE_ALPHABET } from './notify.js'

const ticket = (id, extra = {}) => ({ id, title: `需求 ${id}`, status: 'ready', createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z', origin: { channelId: 'chat-1', channelType: 2, actor: 'u1' }, links: {}, ...extra })

test('ticketCode is a stable 5-char code from the unambiguous alphabet', () => {
  assert.equal(ticketCode('tkt_abc'), ticketCode('tkt_abc'))
  assert.match(ticketCode('tkt_abc'), new RegExp(`^[${CODE_ALPHABET}]{5}$`))
  assert.equal(ticketLabel('tkt_abc'), `T-${ticketCode('tkt_abc')}`)
  assert.equal(ticketCode(''), ticketCode(''))
})

test('resolveTicketCode reports missing, invalid and collisions instead of guessing', () => {
  const tickets = { a: ticket('tkt_a'), b: ticket('tkt_b') }
  assert.equal(resolveTicketCode(tickets, ticketCode('tkt_a')).ticket.id, 'tkt_a')
  assert.equal(resolveTicketCode(tickets, 'ZZZZZ').missing, true)
  assert.equal(resolveTicketCode(tickets, 'A12').invalid, true)
  const collision = { a: ticket('tkt_a'), b: ticket('tkt_a') }
  assert.equal(resolveTicketCode(collision, ticketCode('tkt_a')).ambiguous.length, 2)
})

test('parseNotifyCommand accepts the exact command shape only', () => {
  assert.deepEqual(parseNotifyCommand('重试 T-ABCDE'), { kind: 'retry', code: 'ABCDE', text: '' })
  assert.deepEqual(parseNotifyCommand('知道了 ABCDE'), { kind: 'ack', code: 'ABCDE', text: '' })
  assert.deepEqual(parseNotifyCommand('回答 T-ABCDE 用方案二'), { kind: 'answer', code: 'ABCDE', text: '用方案二' })
  assert.deepEqual(parseNotifyCommand('拒绝 ABCDE 颜色不对'), { kind: 'reject', code: 'ABCDE', text: '颜色不对' })
  assert.equal(parseNotifyCommand('回答 T-ABCDE'), undefined)     // answer requires text
  assert.equal(parseNotifyCommand('重试 A12'), undefined)         // wrong code length
  assert.equal(parseNotifyCommand('这个需求重试一下'), undefined)
  assert.equal(parseNotifyCommand(''), undefined)
  assert.equal(isNotifyCommand('发布 T-ABCDE'), true)
  assert.equal(isNotifyCommand('接单 ABCD'), false)
})

test('renderNotification is fixed Chinese, prefixed and bounded', () => {
  const text = renderNotification({ type: 'intake', ticketCode: 'ABCDE',
    data: { title: '做一个导出', repoName: 'demo' } })
  assert.match(text, /^Superagent: 已接单/)
  assert.match(text, /工单：T-ABCDE/)
  assert.match(text, /回复「知道了 T-ABCDE」/)
  assert.ok(text.length <= 1500)
  const failure = renderNotification({ type: 'failure', ticketCode: 'ABCDE',
    data: { title: 'x', error: 'npm ERR!\nmissing module' } })
  assert.match(failure, /执行失败/)
  assert.match(failure, /重试 T-ABCDE/)
  assert.ok(!failure.includes('\n\n'))
})

test('inQuietHours handles overnight windows and empty settings', () => {
  const at = hour => new Date(`2026-12-01T${String(hour).padStart(2, '0')}:30:00`)
  assert.equal(inQuietHours({ from: '22:00', to: '08:00' }, at(23)), true)
  assert.equal(inQuietHours({ from: '22:00', to: '08:00' }, at(7)), true)
  assert.equal(inQuietHours({ from: '22:00', to: '08:00' }, at(12)), false)
  assert.equal(inQuietHours({ from: '09:00', to: '18:00' }, at(12)), true)
  assert.equal(inQuietHours({ from: '', to: '' }, at(12)), false)
  assert.equal(inQuietHours({ from: '09:00', to: '09:00' }, at(9)), false)
})

test('deriveNotifyEvents maps intake decisions and actionable inbox items onto the source group', () => {
  const state = { decisions: { dec_1: { id: 'dec_1', kind: 'accept', ticketId: 'tkt_a', at: '2026-12-01T00:01:00.000Z' } },
    tickets: { tkt_a: ticket('tkt_a') } }
  const events = deriveNotifyEvents({ state, inbox: [], now: '2026-12-01T00:02:00.000Z', types: { started: false } })
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'intake')
  assert.equal(events[0].key, 'intake:dec_1')
  assert.equal(events[0].channelId, 'chat-1')
  assert.equal(events[0].ticketCode, ticketCode('tkt_a'))

  const inbox = [{ kind: 'gate', dedupeKey: 'gate:tkt_a:run_1', priority: 'urgent', summary: 'gates 未通过',
    refs: { ticketId: 'tkt_a' } }]
  const mapped = deriveNotifyEvents({ state, inbox, now: '2026-12-01T00:02:00.000Z' })
  assert.equal(mapped.find(item => item.type === 'gate').key, 'inbox:gate:tkt_a:run_1')
  assert.equal(mapped.find(item => item.type === 'gate').priority, 'urgent')
})

test('deriveNotifyEvents skips history before the baseline and disabled types', () => {
  const state = { decisions: { dec_1: { id: 'dec_1', kind: 'accept', ticketId: 'tkt_a', at: '2026-11-30T00:00:00.000Z' } },
    tickets: { tkt_a: ticket('tkt_a') } }
  assert.equal(deriveNotifyEvents({ state, baselineAt: '2026-12-01T00:00:00.000Z' }).length, 0)
  assert.equal(deriveNotifyEvents({ state, types: { intake: false } }).length, 0)
})

test('deriveNotifyEvents turns a broken source into one per-day system event', () => {
  const inbox = [{ kind: 'source', title: 'GitLab demo', summary: '401', refs: { sourceId: 'gitlab:demo' } }]
  const config = { octo: { watchChatIds: ['chat-1'], channelType: 2 } }
  const events = deriveNotifyEvents({ state: { tickets: {} }, inbox, config, types: { system: true }, now: '2026-12-01T10:00:00.000Z' })
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'system')
  assert.equal(events[0].key, 'system:gitlab:demo:2026-12-01')
  const off = deriveNotifyEvents({ state: { tickets: {} }, inbox, config, types: { system: false } })
  assert.equal(off.length, 0)
})

const digestTicket = (id, status, at) => ({ id, title: `需求 ${id}`, status, createdAt: at, updatedAt: at,
  origin: { channelId: 'chat-1', channelType: 2 }, links: {} })
const digestState = () => ({
  tickets: {
    tkt_a: digestTicket('tkt_a', 'ready', new Date(2026, 11, 1, 9, 0).toISOString()),
    tkt_b: digestTicket('tkt_b', 'merged', new Date(2026, 11, 1, 8, 0).toISOString()),
    tkt_c: digestTicket('tkt_c', 'failed', new Date(2026, 11, 1, 7, 0).toISOString()),
    tkt_d: digestTicket('tkt_d', 'gate-blocked', new Date(2026, 11, 1, 10, 0).toISOString()),
    tkt_e: digestTicket('tkt_e', 'closed', new Date(2026, 11, 1, 9, 30).toISOString()),
  },
  decisions: { dec_1: { id: 'dec_1', kind: 'accept', ticketId: 'tkt_a', at: new Date(2026, 11, 1, 9, 0).toISOString() } },
})
const digestConfig = () => ({ octo: { watchChatIds: ['chat-1', 'chat-empty'], channelType: 2 },
  notify: { digest: { enabled: true, time: '09:00' } } })

test('deriveDigestEvents stays silent unless enabled and after the configured local time', () => {
  const now = new Date(2026, 11, 1, 10, 0).toISOString()
  assert.equal(deriveDigestEvents({ state: digestState(), config: { notify: {} }, now }).length, 0)
  assert.equal(deriveDigestEvents({ state: digestState(), config: digestConfig(), now: new Date(2026, 11, 1, 8, 0).toISOString() }).length, 0)
})

test('deriveDigestEvents summarises one group with counts, failures and waiting items', () => {
  const now = new Date(2026, 11, 1, 10, 0).toISOString()
  const events = deriveDigestEvents({ state: digestState(), config: digestConfig(), now })
  assert.equal(events.length, 1)                    // the empty watched group gets nothing
  const [event] = events
  assert.equal(event.type, 'digest')
  assert.equal(event.key, 'digest:chat-1:2026-12-01')
  assert.equal(event.channelId, 'chat-1')
  assert.deepEqual(event.data.counts, { intake: 1, merged: 1, failed: 1, closed: 1, waiting: 1 })
  assert.equal(event.data.failures[0].ticketCode, ticketCode('tkt_c'))
  assert.equal(event.data.waitingList[0].title, '需求 tkt_d')
})

test('renderNotification renders the digest in fixed Chinese', () => {
  const [event] = deriveDigestEvents({ state: digestState(), config: digestConfig(),
    now: new Date(2026, 11, 1, 10, 0).toISOString() })
  const text = renderNotification(event)
  assert.match(text, /^Superagent: 昨日概况 2026-12-01/)
  assert.match(text, /新接单 1 · 已合并 1 · 失败 1 · 关闭 1 · 等你 1/)
  assert.match(text, /失败：需求 tkt_c（T-/)
  assert.match(text, /等你：需求 tkt_d（T-/)
  assert.ok(text.length <= 1500)
})
