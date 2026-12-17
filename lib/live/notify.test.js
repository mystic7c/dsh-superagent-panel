import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ticketCode, ticketLabel, resolveTicketCode, deriveNotifyEvents, renderNotification, parseNotifyCommand,
  isNotifyCommand, inQuietHours, deriveDigestEvents, CODE_ALPHABET, resolveNotifyRoute, stageLabelOf,
  sanitizeNotifyText, summarizeReport, renderReportNotice, planNotifyRoutingMigration,
  applyNotifyRoutingMigration } from './notify.js'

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

test('renderNotification uses the title + two-column field table template in Chinese and English', () => {
  const event = { type: 'intake', ticketCode: 'ABCDE', data: { title: '做一个导出', repoName: 'demo',
    goalId: 'G-000040', goalSummary: '银行账户必填校验', nodeId: 'implement', nodeSummary: '修复校验逻辑',
    stage: 'implement' } }
  const text = renderNotification(event)
  assert.match(text, /^Superagent: 已接单/)
  assert.match(text, /^Superagent: 已接单\n\| 目标 \| G-000040 · 银行账户必填校验 \|/)
  assert.match(text, /\| 工单 \| T-ABCDE · 做一个导出 \|/)
  assert.match(text, /\| 节点 \| implement · 修复校验逻辑 \|/)
  assert.match(text, /\| 阶段 \| 开发 \|/)
  assert.match(text, /\| 仓库 \| demo \|/)
  assert.match(text, /\| 下一步 \|/)
  assert.match(text, /回复「知道了 T-ABCDE」/)
  assert.ok(text.length <= 1500)
  const en = renderNotification(event, { lang: 'en' })
  assert.match(en, /^Superagent: Ticket accepted/)
  assert.match(en, /\| Goal \| G-000040 · 银行账户必填校验 \|/)
  assert.match(en, /\| Ticket \| T-ABCDE · 做一个导出 \|/)
  assert.match(en, /\| Next step \|/)
  const failure = renderNotification({ type: 'failure', ticketCode: 'ABCDE',
    data: { title: 'x', error: 'npm ERR!\nmissing module' } })
  assert.match(failure, /执行失败/)
  assert.match(failure, /\| 原因 \| npm ERR! missing module \|/)
  assert.ok(!/^\| 目标 \|/m.test(failure), 'empty fields are omitted')
  assert.ok(!/^\| 仓库 \|/m.test(failure), 'empty fields are omitted')
  assert.match(failure, /重试 T-ABCDE/)
  assert.ok(failure.length <= 1500)
})

test('notification fields are bounded and sanitized (tokens, absolute paths, diffs)', () => {
  assert.equal(stageLabelOf('requirements'), '需求')
  assert.equal(stageLabelOf('design-solution'), '设计')
  assert.equal(stageLabelOf('review-code'), '复核')
  assert.equal(stageLabelOf('delivery'), '交付')
  const dirty = 'Authorization: Bearer abc.def.ghi token=supersecret glpat-abcdef123456 /Users/mlamp/secret/file.txt '
    + '```diff\n+const leaked = 1\n```\n' + 'x'.repeat(5000)
  const clean = sanitizeNotifyText(dirty)
  assert.ok(!clean.includes('supersecret'))
  assert.ok(!clean.includes('glpat-abcdef123456'))
  assert.ok(!clean.includes('/Users/mlamp'))
  assert.ok(!clean.includes('const leaked'))
  assert.match(clean, /\[已脱敏\]/)
  assert.match(clean, /\[路径\]/)
  assert.match(clean, /\[diff 已省略\]/)
  const text = renderNotification({ type: 'failure', ticketCode: 'ABCDE',
    data: { title: 'x', error: dirty, goalSummary: 'y'.repeat(5000) } })
  assert.ok(text.length <= 1500)
})

test('resolveNotifyRoute uses goal.chatId as authoritative and rejects mismatches', () => {
  const config = { octo: { watchChatIds: ['chat-superagent', 'chat-ml-ebs'], channelType: 2,
    chatRepos: { 'chat-superagent': 'repo-sa', 'chat-ml-ebs': 'repo-ebs' } } }
  const goal = { id: 'G-000001', chatId: 'chat-ml-ebs', repo: 'repo-ebs' }
  const routed = resolveNotifyRoute({ goal, goalId: goal.id, config, repoId: 'repo-ebs', channelId: 'chat-superagent' })
  assert.equal(routed.ok, true)
  assert.equal(routed.channelId, 'chat-ml-ebs', 'goal chat wins over a wrong explicit channel')
  assert.equal(routed.source, 'goal')

  const missing = resolveNotifyRoute({ goal: undefined, goalId: 'G-404', config })
  assert.equal(missing.code, 'notify.route.goal-missing')
  const unbound = resolveNotifyRoute({ goal: { ...goal, chatId: '' }, goalId: goal.id, config, channelId: 'chat-superagent' })
  assert.equal(unbound.code, 'notify.route.goal-unbound')
  assert.equal(unbound.ok, false)
  const wrongRepo = resolveNotifyRoute({ goal, goalId: goal.id, config, repoId: 'repo-sa' })
  assert.equal(wrongRepo.code, 'notify.route.repo-mismatch')
  const wrongChatRepo = resolveNotifyRoute({ goal: { ...goal, repo: 'repo-other' }, goalId: goal.id, config,
    repoId: 'repo-other' })
  assert.equal(wrongChatRepo.code, 'notify.route.repo-mismatch')
  const notAllowed = resolveNotifyRoute({ goal: { ...goal, chatId: 'chat-elsewhere' }, goalId: goal.id,
    config, repoId: 'repo-ebs' })
  assert.equal(notAllowed.code, 'notify.route.chat-not-allowed')

  const direct = resolveNotifyRoute({ ticket: ticket('tkt_direct'), config: { octo: { watchChatIds: ['chat-1'] } } })
  assert.equal(direct.ok, true)
  assert.equal(direct.channelId, 'chat-1')
  assert.equal(direct.source, 'origin')
  const noChannel = resolveNotifyRoute({ ticket: { id: 'tkt_x', origin: {} }, config })
  assert.equal(noChannel.code, 'notify.route.channel-missing')
  const directMismatch = resolveNotifyRoute({ ticket: { ...ticket('tkt_direct'), repoId: 'repo-ebs',
    origin: { channelId: 'chat-superagent', channelType: 2 } }, config })
  assert.equal(directMismatch.code, 'notify.route.repo-mismatch')
})

test('summarizeReport and renderReportNotice produce a bounded summary table with links', () => {
  const report = [
    '# 实现报告', '详细内容'.repeat(300),
    '```json', JSON.stringify({
      conclusion: '修复通知路由并通过全部闸门',
      blocking: ['无'],
      changedFiles: ['lib/live/notify.js', 'lib/live/engine.js'],
      verification: { tests: '900 passed', gates: 'all green' },
      artifacts: ['artifacts/report.md'],
    }), '```',
  ].join('\n')
  const summary = summarizeReport({ reportText: report, ticket: ticket('tkt_a'),
    goal: { id: 'G-000001', objective: '修复通知' }, artifactRef: '/tmp/workflow/G-000001/artifacts/node.md' })
  assert.equal(summary.autoSummary, false)
  assert.match(summary.conclusion, /修复通知路由/)
  assert.match(summary.scope, /notify\.js/)
  assert.match(summary.verification, /900 passed/)
  assert.match(summary.links, /#sa=/)
  assert.match(summary.links, /workflow\/G-000001\/artifacts\/node\.md/)

  const zh = renderReportNotice({ reportText: report, ticket: ticket('tkt_a'),
    goal: { id: 'G-000001', objective: '修复通知' }, artifactRef: 'node.md', lang: 'zh' })
  assert.match(zh, /^Superagent: 报告摘要/)
  assert.match(zh, /\| 结论 \|/)
  assert.match(zh, /\| 改动范围 \|/)
  assert.match(zh, /\| 验证结果 \|/)
  assert.match(zh, /\| 面板\/工件链接 \|/)
  assert.ok(!zh.includes('详细内容详细内容'))
  assert.ok(zh.length <= 1500)
  const en = renderReportNotice({ reportText: report, ticket: ticket('tkt_a'), artifactRef: 'node.md', lang: 'en' })
  assert.match(en, /^Superagent: Report summary/)
  assert.match(en, /\| Conclusion \|/)

  const fallback = renderReportNotice({ reportText: '# 标题\n\n这是自由文本结论，说明本次改动已经完成。',
    ticket: ticket('tkt_a') })
  assert.match(fallback, /报告摘要（自动摘要）/)
  assert.match(fallback, /这是自由文本结论/)
})

test('notify routing migration fixes only unfinished goal tickets and pending notices, idempotently', () => {
  const config = { octo: { watchChatIds: ['chat-superagent', 'chat-ml-ebs'], channelType: 2,
    chatRepos: { 'chat-superagent': 'repo-sa', 'chat-ml-ebs': 'repo-ebs' } } }
  const goals = [{ id: 'G-1', chatId: 'chat-ml-ebs', repo: 'repo-ebs' },
    { id: 'G-unbound', chatId: '', repo: 'repo-ebs' }]
  const tickets = {
    active: { ...ticket('tkt_active'), goalId: 'G-1', repoId: 'repo-ebs', status: 'ready',
      origin: { channelId: 'chat-superagent', channelType: 2 } },
    closed: { ...ticket('tkt_closed'), goalId: 'G-1', repoId: 'repo-ebs', status: 'closed',
      origin: { channelId: 'chat-superagent', channelType: 2 } },
    direct: { ...ticket('tkt_direct'), status: 'ready', origin: { channelId: 'chat-superagent', channelType: 2 } },
    unbound: { ...ticket('tkt_unbound'), goalId: 'G-unbound', repoId: 'repo-ebs', status: 'ready',
      origin: { channelId: 'chat-superagent', channelType: 2 } },
  }
  const notify = { items: [
    { id: 'n1', key: 'pending:1', status: 'pending', goalId: 'G-1', repoId: 'repo-ebs', ticketId: 'tkt_active',
      channelId: 'chat-superagent', channelType: 2 },
    { id: 'n2', key: 'sent:1', status: 'sent', goalId: 'G-1', repoId: 'repo-ebs', ticketId: 'tkt_active',
      channelId: 'chat-superagent', channelType: 2 },
    { id: 'n3', key: 'pending:unbound', status: 'pending', goalId: 'G-unbound', repoId: 'repo-ebs',
      channelId: 'chat-superagent', channelType: 2 },
  ] }
  const plan = planNotifyRoutingMigration({ config, goals, tickets, notify })
  assert.deepEqual(plan.ticketChanges.map(change => change.id), ['tkt_active'])
  assert.equal(plan.ticketChanges[0].to, 'chat-ml-ebs')
  assert.deepEqual(plan.notifyChanges.map(change => change.key), ['pending:1'])
  assert.ok(plan.skipped.some(item => item.kind === 'ticket' && item.id === 'tkt_unbound'
    && item.code === 'notify.route.goal-unbound'))
  assert.ok(plan.skipped.some(item => item.kind === 'notify' && item.key === 'pending:unbound'))

  const applied = applyNotifyRoutingMigration({ tickets: Object.values(tickets), notify, plan })
  const migrated = applied.tickets.find(entry => entry.id === 'tkt_active')
  assert.equal(migrated.origin.channelId, 'chat-ml-ebs')
  assert.equal(tickets.active.origin.channelId, 'chat-superagent', 'copy-on-write does not mutate input')
  assert.equal(applied.tickets.find(entry => entry.id === 'tkt_closed').origin.channelId, 'chat-superagent')
  assert.equal(applied.tickets.find(entry => entry.id === 'tkt_direct').origin.channelId, 'chat-superagent')
  assert.equal(applied.notify.items.find(item => item.id === 'n1').channelId, 'chat-ml-ebs')
  assert.equal(applied.notify.items.find(item => item.id === 'n2').channelId, 'chat-superagent')

  const again = planNotifyRoutingMigration({ config, goals, tickets: applied.tickets, notify: applied.notify })
  assert.equal(again.ticketChanges.length, 0)
  assert.equal(again.notifyChanges.length, 0)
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
