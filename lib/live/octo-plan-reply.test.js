import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoordinationStore } from './coordination.js'
import { Engine, candidateOfSync } from './engine.js'
import { normalizeSyncedMessage } from './octo.js'
import { parsePlanReply, planStableCode, renderPlanNotice, planReceiptText } from './plan-reply.js'

const SPEC = ['## UC-ORD 下单', 'AC-ORD-001', '', '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
  '| --- | --- | --- | --- | --- | --- |', '| AC-ORD-001 | 提交订单 | 正常 | 点击 | 生成订单 | 单测 |'].join('\n')

function fakeClient() {
  const sent = []
  return { sent, async sendText(payload) { sent.push(payload) } }
}

async function storeFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'plan-reply-store-'))
  const store = new CoordinationStore({ stateDir: dir })
  await store.load()
  return { dir, store, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

async function engineFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'plan-reply-engine-'))
  const repo = join(dir, 'repo')
  await mkdir(join(repo, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(repo, 'docs/specs/use-cases/orders.md'), SPEC)
  await writeFile(join(dir, 'live.json'), JSON.stringify({
    enabled: false,
    octo: { watchChatIds: ['chat-1', 'chat-2'], channelType: 2, allowSenderIds: ['u1'] },
    repos: [{ id: 'web', name: 'Web', repo, verifyMode: 'manual', acceptance: 'merged' }],
  }))
  const engine = new Engine({ stateDir: dir, log: () => {}, deps: {} })
  await engine.load()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const opened = await engine.openGoal({ draft: { objective: '计划回复目标', repo: 'web', env: 'uat', chatId: 'chat-1' } })
  const goalId = opened.id
  const collab = await engine.createCollaboration({ goalId, title: '群回复协同' })
  const propose = async () => engine.collaborationAction(collab.id, 'plan.propose', {
    title: '调查计划', tasks: [{ key: 'a', title: '调查现状', roleId: 'role-builtin-investigator' }],
  })
  return { dir, engine, goalId, collab, propose, config: engine.safeConfig().config }
}

const command = (text, overrides = {}) => ({ text, channelId: 'chat-1', channelType: 2, fromUid: 'u1', messageId: 'm-1', ...overrides })

test('协议解析：编号/稳定码 + 修订 + 三动作，歧义与引用转发拒绝', () => {
  const valid = parsePlanReply('采纳 PL-AB12 r3')
  assert.equal(valid.recognized, true)
  assert.equal(valid.ok, true)
  assert.equal(valid.action, 'adopt')
  assert.equal(valid.refKind, 'code')
  assert.equal(valid.ref, 'PL-AB12')
  assert.equal(valid.revision, 3)
  const revise = parsePlanReply('修改 P-12 r2：补充回滚步骤')
  assert.equal(revise.ok, true)
  assert.equal(revise.action, 'revise')
  assert.equal(revise.refKind, 'id')
  assert.equal(revise.ref, 'P-12')
  assert.equal(revise.revision, 2)
  assert.equal(revise.reason, '补充回滚步骤')
  assert.equal(parsePlanReply('不采纳 PL-AB12 r1').action, 'reject')
  const missingRevision = parsePlanReply('采纳 PL-AB12')
  assert.equal(missingRevision.recognized, true)
  assert.equal(missingRevision.ok, false)
  assert.equal(missingRevision.code, 'plan-reply-revision-required')
  for (const text of ['修改 PL-AB12 r1', '修改 PL-AB12 r1：   ', '采纳 PL-AB12 r1 不采纳 PL-AB12 r1',
    '> 采纳 PL-AB12 r1', '转发：采纳 PL-AB12 r1', '引用 采纳 PL-AB12 r1', '采纳', '采纳 PLAN r1', '随便说说']) {
    const parsed = parsePlanReply(text)
    assert.equal(parsed.ok, false, text)
  }
  assert.equal(parsePlanReply('采纳 PL-AB12 r1', { quoted: true }).ok, false)
  assert.equal(parsePlanReply('采纳 PL-AB12 r1', { forwarded: true }).ok, false)
  assert.equal(parsePlanReply('随便说说').recognized, false)
  const code = planStableCode({ collaborationId: 'C-1', planId: 'P-000001', revision: 1 })
  assert.match(code, /^PL-[A-Z0-9]{4}$/)
  assert.equal(code, planStableCode({ collaborationId: 'C-1', planId: 'P-000001', revision: 1 }))
  assert.notEqual(code, planStableCode({ collaborationId: 'C-1', planId: 'P-000001', revision: 2 }))
  const notice = renderPlanNotice({ plan: { id: 'P-000001', revision: 2, replyCode: code } })
  assert.match(notice, /P-000001/)
  assert.match(notice, new RegExp(code))
  assert.match(notice, /r2/)
  assert.match(notice, /采纳 /)
  assert.match(notice, /修改 /)
  assert.match(notice, /不采纳 /)
  assert.match(planReceiptText('adopt'), /已采纳/)
  assert.match(planReceiptText('revise'), /已登记修改意见/)
  assert.match(planReceiptText('reject'), /已记录不采纳/)
})

test('计划决定域：三动作语义、要求修改理由必填、旧码/旧修订拒绝留痕、请求身份幂等与异输入冲突', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const collab = await f.store.createCollaboration({ goalId: 'G-1', title: '决定域' })
  const first = await f.store.proposePlan(collab.id, { tasks: [{ key: 'a', title: '调查', roleId: 'R-1' }] })
  assert.match(first.replyCode, /^PL-[A-Z0-9]{4}$/)
  const actor = { kind: 'octo-user', id: 'u1', source: 'octo' }
  // 旧码、旧修订、缺理由均不生效且留审计
  const staleCode = await f.store.decidePlan(collab.id, {
    planId: first.id, revision: 1, replyCode: 'PL-0000', action: 'adopt', requestId: 'r-stale-code', actor, source: 'octo', messageKey: 'octo:chat-1:m1',
  })
  assert.equal(staleCode.ok, false)
  assert.equal(staleCode.code, 'coordination.plan-stale-code')
  const staleRev = await f.store.decidePlan(collab.id, {
    planId: first.id, revision: 9, replyCode: first.replyCode, action: 'adopt', requestId: 'r-stale-rev', actor, source: 'octo',
  })
  assert.equal(staleRev.ok, false)
  assert.equal(staleRev.code, 'coordination.plan-stale-revision')
  const noReason = await f.store.decidePlan(collab.id, {
    planId: first.id, revision: 1, action: 'revise', requestId: 'r-no-reason', actor, source: 'octo',
  })
  assert.equal(noReason.ok, false)
  assert.equal(noReason.code, 'coordination.plan-reason-required')
  assert.equal(f.store.collaborationView(collab.id).plans[0].status, 'proposed')
  assert.equal(f.store.planReplyAudit.length, 3)
  // 要求修改生效：关闭该修订采纳入口、保留当前已采纳计划
  const reviseReq = { collaborationId: collab.id, planId: first.id, revision: 1, replyCode: first.replyCode, action: 'revise',
    reason: '补充回滚步骤', requestId: 'octo:chat-1:m2', messageKey: 'octo:chat-1:m2', messageId: 'm2', channelId: 'chat-1', actor, source: 'octo' }
  const revised = await f.store.decidePlan(collab.id, reviseReq)
  assert.equal(revised.ok, true)
  assert.equal(revised.outcome, 'applied')
  assert.equal(revised.plan.status, 'revision-requested')
  assert.equal(revised.plan.revisionReason, '补充回滚步骤')
  assert.equal(revised.decision.action, 'revise')
  assert.equal(revised.receipt.status, 'pending')
  assert.match(revised.receipt.text, /已登记修改意见/)
  // 同请求重放返回原回执；同键异输入冲突；同消息身份重复投递幂等
  const replay = await f.store.decidePlan(collab.id, reviseReq)
  assert.equal(replay.ok, true)
  assert.equal(replay.outcome, 'replayed')
  assert.equal(replay.receipt.id, revised.receipt.id)
  const diff = await f.store.decidePlan(collab.id, { ...reviseReq, action: 'reject', reason: '不采纳' })
  assert.equal(diff.ok, false)
  assert.equal(diff.code, 'coordination.request-conflict')
  const dupMsg = await f.store.decidePlan(collab.id, { ...reviseReq, requestId: 'another-request' })
  assert.equal(dupMsg.ok, true)
  assert.equal(dupMsg.outcome, 'replayed')
  assert.equal(dupMsg.receipt.id, revised.receipt.id)
  // 已决定后另一请求冲突并附公开结果
  const loser = await f.store.decidePlan(collab.id, {
    planId: first.id, revision: 1, action: 'adopt', requestId: 'panel-r1', actor: { kind: 'local-operator', id: 'op', source: 'panel' }, source: 'panel',
  })
  assert.equal(loser.ok, false)
  assert.equal(loser.code, 'coordination.plan-already-decided')
  assert.equal(loser.decision.action, 'revise')
  assert.equal(loser.decision.actor.id, 'u1')
  assert.equal(f.store.collaborationView(collab.id).planDecisions.length, 1)
  // 新修订采纳、再拒绝语义
  const second = await f.store.proposePlan(collab.id, { tasks: [{ key: 'a', title: '调查', roleId: 'R-1' }] })
  assert.equal(f.store.collaborationView(collab.id).plans.find(p => p.id === first.id).status, 'superseded')
  const oldAdopt = await f.store.decidePlan(collab.id, {
    planId: first.id, revision: 1, action: 'adopt', requestId: 'old-1', actor, source: 'octo',
  })
  assert.equal(oldAdopt.ok, false)
  assert.ok(['coordination.plan-stale', 'coordination.plan-already-decided'].includes(oldAdopt.code))
  const adopted = await f.store.decidePlan(collab.id, {
    planId: second.id, revision: 2, action: 'adopt', requestId: 'adopt-2', actor, source: 'panel',
  })
  assert.equal(adopted.ok, true)
  assert.equal(adopted.plan.status, 'adopted')
  const third = await f.store.proposePlan(collab.id, { tasks: [{ key: 'a', title: '调查修订', roleId: 'R-1' }] })
  const rejected = await f.store.decidePlan(collab.id, {
    planId: third.id, revision: 3, action: 'reject', reason: '不需要', requestId: 'reject-3', actor, source: 'panel',
  })
  assert.equal(rejected.ok, true)
  assert.equal(rejected.plan.status, 'rejected')
  assert.equal(f.store.collaborationView(collab.id).currentPlanId, second.id)
  const reloaded = new CoordinationStore({ stateDir: f.dir })
  await reloaded.load()
  assert.equal(reloaded.collaborationView(collab.id).planDecisions.length, 3)
  assert.equal(reloaded.collaborationView(collab.id).planReceipts.length, 3)
})

test('群入口：有效回复映射同一决定请求并回执；无权/跨群/旧码/含糊拒绝不生效且可追溯；重投幂等', async t => {
  const f = await engineFixture(t)
  const { engine, collab, propose, config } = f
  const client = fakeClient()
  const proposed = await propose()
  const plan = proposed.proposedPlan
  // 授权群采纳
  await engine.handleOperatorCommand(command(`采纳 ${plan.replyCode} r${plan.revision}`), config, client)
  let detail = engine.coordinationDetail(collab.id)
  assert.equal(detail.currentPlanId, plan.id)
  assert.equal(detail.plans.find(p => p.id === plan.id).status, 'adopted')
  assert.equal(detail.planDecisions.length, 1)
  assert.equal(detail.planDecisions[0].action, 'adopt')
  assert.equal(detail.planDecisions[0].actor.id, 'u1')
  assert.equal(detail.planReceipts.length, 1)
  assert.equal(detail.planReceipts[0].status, 'sent')
  assert.match(client.sent.at(-1).content, /已采纳/)
  // 同消息重复投递：不新增决定，返回原回执
  const sendsBefore = client.sent.length
  await engine.handleOperatorCommand(command(`采纳 ${plan.replyCode} r${plan.revision}`), config, client)
  detail = engine.coordinationDetail(collab.id)
  assert.equal(detail.planDecisions.length, 1)
  assert.equal(client.sent.length, sendsBefore + 1)
  assert.match(client.sent.at(-1).content, /已采纳/)
  // 新修订：无权发送者不生效、回执不泄露目标
  const second = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '第二版', tasks: [{ key: 'a', title: '调查现状', roleId: 'role-builtin-investigator' }],
  })
  const p2 = second.proposedPlan
  const beforeUnauthorized = engine.coordinationDetail(collab.id).plans.find(p => p.id === p2.id).status
  await engine.handleOperatorCommand(command(`不采纳 ${p2.replyCode} r${p2.revision}`, { fromUid: 'u2', messageId: 'm-u2' }), config, client)
  let after = engine.coordinationDetail(collab.id)
  assert.equal(after.plans.find(p => p.id === p2.id).status, beforeUnauthorized)
  assert.equal(after.planDecisions.filter(d => d.planId === p2.id).length, 0)
  assert.match(client.sent.at(-1).content, /未执行/)
  assert.equal(client.sent.at(-1).content.includes(p2.replyCode), false)
  assert.equal(client.sent.at(-1).content.includes(p2.id), false)
  // 跨群：目标绑定 chat-1，从 chat-2 回复被拒绝且不泄露目标
  await engine.handleOperatorCommand(command(`不采纳 ${p2.replyCode} r${p2.revision}`, { channelId: 'chat-2', messageId: 'm-cross' }), config, client)
  after = engine.coordinationDetail(collab.id)
  assert.equal(after.plans.find(p => p.id === p2.id).status, 'proposed')
  assert.match(client.sent.at(-1).content, /未执行/)
  assert.equal(client.sent.at(-1).content.includes(p2.replyCode), false)
  // 旧码/旧修订、歧义多指令、引用转发均不生效并留审计
  await engine.handleOperatorCommand(command(`不采纳 ${plan.replyCode} r${plan.revision}`, { messageId: 'm-old' }), config, client)
  await engine.handleOperatorCommand(command(`修改 ${p2.replyCode} r${p2.revision}`, { messageId: 'm-noreason' }), config, client)
  await engine.handleOperatorCommand(command(`采纳 ${p2.replyCode} r${p2.revision} 不采纳 ${p2.replyCode} r${p2.revision}`, { messageId: 'm-amb' }), config, client)
  await engine.handleOperatorCommand(command(`> 采纳 ${p2.replyCode} r${p2.revision}`, { messageId: 'm-quote' }), config, client)
  await engine.handleOperatorCommand(command(`采纳 ${p2.replyCode} r${p2.revision}`, { messageId: 'm-fwd', forwarded: true }), config, client)
  after = engine.coordinationDetail(collab.id)
  assert.equal(after.plans.find(p => p.id === p2.id).status, 'proposed')
  assert.ok(after.planReplyAudit.length >= 5)
  assert.ok(engine.coordination.planReplyAudit.length >= 6)
  // 有效要求修改入账
  await engine.handleOperatorCommand(command(`修改 ${p2.replyCode} r${p2.revision}：补充回滚步骤`, { messageId: 'm-revise' }), config, client)
  after = engine.coordinationDetail(collab.id)
  assert.equal(after.plans.find(p => p.id === p2.id).status, 'revision-requested')
  assert.equal(after.planDecisions.filter(d => d.planId === p2.id).length, 1)
  assert.match(client.sent.at(-1).content, /已登记修改意见/)
  // 新修订被拒绝并保留当前已采纳计划
  const third = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '第三版', tasks: [{ key: 'a', title: '调查现状', roleId: 'role-builtin-investigator' }],
  })
  const p3 = third.proposedPlan
  await engine.handleOperatorCommand(command(`不采纳 ${p3.replyCode} r${p3.revision}`, { messageId: 'm-reject' }), config, client)
  after = engine.coordinationDetail(collab.id)
  assert.equal(after.plans.find(p => p.id === p3.id).status, 'rejected')
  assert.equal(after.currentPlanId, plan.id)
  assert.match(client.sent.at(-1).content, /已记录不采纳/)
})

test('双入口竞争：群与面板共用决定身份，并发仅一条生效，输家得到已处理/冲突，面板重试幂等', async t => {
  const f = await engineFixture(t)
  const { engine, collab, propose, config } = f
  const client = fakeClient()
  const proposed = await propose()
  const plan = proposed.proposedPlan
  const groupText = `采纳 ${plan.replyCode} r${plan.revision}`
  const [groupResult, panelResult] = await Promise.all([
    engine.handleOperatorCommand(command(groupText, { messageId: 'race-1' }), config, client).then(() => 'group'),
    engine.collaborationAction(collab.id, 'plan.adopt', { planId: plan.id, revision: plan.revision, requestId: 'panel-race-1' })
      .then(result => ({ ok: true, result })).catch(error => ({ ok: false, error })),
  ])
  const detail = engine.coordinationDetail(collab.id)
  assert.equal(detail.planDecisions.length, 1)
  assert.equal(detail.plans.find(p => p.id === plan.id).status, 'adopted')
  assert.equal(detail.currentPlanId, plan.id)
  const appliedBy = detail.planDecisions[0]
  if (panelResult.ok) {
    assert.equal(appliedBy.source, 'panel')
    assert.match(client.sent.at(-1)?.content ?? '', /已处理/)
  } else {
    assert.equal(appliedBy.source, 'octo')
    assert.equal(panelResult.error.i18n?.code, 'coordination.plan-already-decided')
    assert.equal(panelResult.error.planDecision?.action, 'adopt')
    assert.equal(panelResult.error.planDecision?.actor?.id, 'u1')
  }
  // 旧码/旧修订在生效后被拒绝
  await engine.handleOperatorCommand(command(groupText, { messageId: 'race-2' }), config, client)
  assert.equal(engine.coordinationDetail(collab.id).planDecisions.length, 1)
  assert.match(client.sent.at(-1).content, /已处理/)
  // 面板要求修改 + requestId 重试幂等
  const next = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '面板修订', tasks: [{ key: 'a', title: '调查现状', roleId: 'role-builtin-investigator' }],
  })
  const p2 = next.proposedPlan
  const req = { planId: p2.id, revision: p2.revision, action: 'revise', reason: '面板要求补充验证', requestId: 'panel-revise-1' }
  const first = await engine.collaborationAction(collab.id, 'plan.revise', req)
  assert.equal(first.planDecisionOutcome, 'applied')
  assert.equal(first.plans.find(p => p.id === p2.id).status, 'revision-requested')
  const retry = await engine.collaborationAction(collab.id, 'plan.revise', req)
  assert.equal(retry.planDecisionOutcome, 'replayed')
  assert.equal(retry.planDecisions.filter(d => d.planId === p2.id).length, 1)
  const conflict = await engine.collaborationAction(collab.id, 'plan.revise', { ...req, reason: '不同输入' })
    .then(() => null).catch(error => error)
  assert.equal(conflict?.i18n?.code, 'coordination.request-conflict')
})

test('规范化保留可信引用/转发字段：真实 quoted/forwarded 群回复不生效且留审计', async t => {
  const f = await engineFixture(t)
  const { engine, collab, propose, config } = f
  const client = fakeClient()
  const proposed = await propose()
  const plan = proposed.proposedPlan
  // candidateOfSync: normalizeSyncedMessage 的 raw/payload 中的真实引用字段必须原样保留到解析器。
  const quotedText = `不采纳 ${plan.replyCode} r${plan.revision}`
  const synced = normalizeSyncedMessage({
    message_seq: 501, message_id: 95001, message_idstr: '95001',
    channel_id: 'chat-1', channel_type: 2, from_uid: 'u1', timestamp: 1792465123,
    payload: Buffer.from(JSON.stringify({
      type: 1, content: quotedText, quote: { message_id: 95000, content: '原消息' },
    }), 'utf8').toString('base64'),
    quote_message_id: 95000,
  })
  const syncCandidate = candidateOfSync(synced, config)
  assert.equal(syncCandidate.skip, undefined)
  assert.ok(syncCandidate.raw && syncCandidate.payload, 'candidateOfSync 必须保留 raw/payload')
  await engine.handleOperatorCommand(syncCandidate, config, client)
  let detail = engine.coordinationDetail(collab.id)
  assert.equal(detail.plans.find(p => p.id === plan.id).status, 'proposed')
  assert.equal(detail.planDecisions.filter(d => d.planId === plan.id).length, 0)
  assert.match(client.sent.at(-1)?.content ?? '', /未执行/)
  assert.ok(engine.coordination.planReplyAudit.some(entry => entry.reasonCode === 'plan-reply-quoted'))
  // candidateOf（事件流）：真实 raw 转发字段同样保留并在解析前判定为引用/转发。
  const eventClient = {
    sent: [],
    async pollEvents() {
      return { events: [{
        eventId: 701, eventType: 'message', messageId: 97001, seq: 7, fromUid: 'u1',
        channelId: 'chat-1', channelType: 2, contentType: 1, text: `采纳 ${plan.replyCode} r${plan.revision}`,
        at: '2026-11-04T03:00:00.000Z',
        payload: { type: 1, content: `采纳 ${plan.replyCode} r${plan.revision}`, forward_from: { uid: 'other' } },
        raw: { message: { message_id: 97001, forward_message_id: 96001, quoted_message: { id: 1 } } },
      }], identity: { bot_kind: 'user_bot' } }
    },
    async ack() { return { acknowledged: true } },
    async sendText(payload) { this.sent.push(payload) },
  }
  const baseConfig = engine.readConfig()
  engine.client = eventClient
  engine.clientToken = 'tok'
  engine.readConfig = () => ({
    ...baseConfig, tokens: { ...(baseConfig.tokens ?? {}), octo: 'tok' },
    config: { ...baseConfig.config, enabled: true, octo: { ...baseConfig.config.octo, intake: 'events' } },
  })
  const polled = await engine.pollOnce({ dryRun: false })
  assert.equal(polled.error, undefined, JSON.stringify(polled))
  detail = engine.coordinationDetail(collab.id)
  assert.equal(detail.plans.find(p => p.id === plan.id).status, 'proposed')
  assert.equal(detail.planDecisions.filter(d => d.planId === plan.id).length, 0)
  assert.match(eventClient.sent.at(-1)?.content ?? '', /未执行/)
  const audits = engine.coordination.planReplyAudit.filter(entry => entry.messageId === '97001')
  assert.equal(audits.length, 1)
  assert.equal(audits[0].reasonCode, 'plan-reply-quoted')
})

test('修订绑定：群命令缺 rN 不自动绑定当前修订，旧编号/旧码按旧修订拒绝', async t => {
  const f = await engineFixture(t)
  const { engine, collab, propose, config } = f
  const client = fakeClient()
  const first = (await propose()).proposedPlan
  const second = (await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '第二版', tasks: [{ key: 'a', title: '调查现状', roleId: 'role-builtin-investigator' }],
  })).proposedPlan
  assert.equal(second.revision, 2)
  // 无 rN 的计划编号回复：即使当前有 proposed 修订也不得自动绑定并生效。
  await engine.handleOperatorCommand(command(`采纳 ${second.id}`, { messageId: 'm-norev' }), config, client)
  let detail = engine.coordinationDetail(collab.id)
  assert.equal(detail.plans.find(p => p.id === second.id).status, 'proposed')
  assert.equal(detail.planDecisions.length, 0)
  assert.match(client.sent.at(-1)?.content ?? '', /未执行/)
  assert.ok(engine.coordination.planReplyAudit.some(entry => entry.messageId === 'm-norev'
    && entry.reasonCode === 'plan-reply-revision-required'))
  // 新修订 r2 已提出后，旧编号 r1 / 旧稳定码 r1 均按旧修订拒绝。
  await engine.handleOperatorCommand(command(`采纳 ${first.id} r${first.revision}`, { messageId: 'm-old-id' }), config, client)
  await engine.handleOperatorCommand(command(`不采纳 ${first.replyCode} r${first.revision}`, { messageId: 'm-old-code' }), config, client)
  detail = engine.coordinationDetail(collab.id)
  assert.equal(detail.plans.find(p => p.id === second.id).status, 'proposed')
  assert.equal(detail.plans.find(p => p.id === first.id).status, 'superseded')
  assert.equal(detail.planDecisions.length, 0)
  for (const id of ['m-norev', 'm-old-id', 'm-old-code']) {
    assert.ok(engine.coordination.planReplyAudit.some(entry => entry.messageId === id
      && ['rejected', 'conflict'].includes(entry.outcome)), id)
  }
  // 只有带当前 rN 的回复才生效
  await engine.handleOperatorCommand(command(`采纳 ${second.replyCode} r${second.revision}`, { messageId: 'm-current' }), config, client)
  detail = engine.coordinationDetail(collab.id)
  assert.equal(detail.plans.find(p => p.id === second.id).status, 'adopted')
  assert.equal(detail.planDecisions.length, 1)
})

test('计划通知：绑定群收到计划编号、稳定码、修订与三命令格式；未绑定不发', async t => {
  const f = await engineFixture(t)
  const { engine, collab, config } = f
  const client = fakeClient()
  engine.client = client
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '群通知计划', tasks: [{ key: 'a', title: '调查现状', roleId: 'role-builtin-investigator' }],
  })
  const plan = proposed.proposedPlan
  const notice = client.sent.find(item => item.channelId === 'chat-1')
  assert.ok(notice, '绑定群应收到计划通知')
  assert.match(notice.content, new RegExp(plan.id))
  assert.match(notice.content, new RegExp(plan.replyCode))
  assert.match(notice.content, new RegExp(`r${plan.revision}`))
  assert.ok(notice.content.includes(`采纳 ${plan.replyCode} r${plan.revision}`))
  assert.ok(notice.content.includes(`修改 ${plan.replyCode} r${plan.revision}：`))
  assert.ok(notice.content.includes(`不采纳 ${plan.replyCode} r${plan.revision}`))
  assert.equal(client.sent.filter(item => item.channelId === 'chat-1').length, 1)
  // 未绑定通知群的目标不发送、不影响提案
  const unboundGoal = await engine.openGoal({ draft: { objective: '未绑定目标', repo: 'web', env: 'uat' } })
  const other = await engine.createCollaboration({ goalId: unboundGoal.id, title: '未绑定协同' })
  const before = client.sent.length
  const unbound = await engine.collaborationAction(other.id, 'plan.propose', {
    title: '未绑定通知', tasks: [{ key: 'a', title: '调查现状', roleId: 'role-builtin-investigator' }],
  })
  assert.equal(unbound.proposedPlan.status, 'proposed')
  assert.equal(client.sent.length, before)
  assert.equal(config.octo.channelType, 2)
})

test('自动采纳与群/面板共用锁与前置校验：并发群拒绝时仅自动采纳生效，输家无实例副作用', async t => {
  const f = await engineFixture(t)
  const { engine, collab, config } = f
  const client = fakeClient()
  await engine.collaborationAction(collab.id, 'policy.set', { autoAdopt: ['initial'] })
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  let enteredResolve
  const entered = new Promise(resolve => { enteredResolve = resolve })
  const originalBegin = engine.coordination.beginAdoption.bind(engine.coordination)
  engine.coordination.beginAdoption = async (...args) => {
    const result = await originalBegin(...args)
    const current = engine.coordination.collaborationView(collab.id)
    const plan = current.plans.find(item => item.status === 'proposed')
    enteredResolve(plan)
    await gate
    return result
  }
  const proposing = engine.collaborationAction(collab.id, 'plan.propose', {
    title: '自动采用计划', tasks: [{ key: 'a', title: '调查现状', roleId: 'role-builtin-investigator' }],
  }).then(value => ({ value }), error => ({ error }))
  const plan = await entered
  assert.ok(plan?.id)
  const groupRun = engine.handleOperatorCommand(command(`不采纳 ${plan.replyCode} r${plan.revision}`, { messageId: 'm-auto-race' }), config, client)
  await new Promise(resolve => setTimeout(resolve, 50))
  releaseGate()
  const [proposeOutcome] = await Promise.all([proposing, groupRun])
  assert.equal(proposeOutcome.error, undefined, proposeOutcome.error?.message)
  assert.equal(proposeOutcome.value.autoAdopted, true)
  const detail = engine.coordinationDetail(collab.id)
  const stored = detail.plans.find(item => item.id === plan.id)
  assert.equal(stored.status, 'adopted')
  assert.equal(detail.planDecisions.filter(item => item.planId === plan.id).length, 1)
  assert.equal(detail.planDecisions[0].action, 'adopt')
  assert.equal(detail.planDecisions[0].source, 'auto-policy')
  assert.match(client.sent.at(-1)?.content ?? '', /已处理/)
  // 仅接受采纳（胜者）创建一套实例/任务，拒绝（输家）没有遗留实例或任务副作用。
  const instances = engine.roles.allInstances().filter(instance => instance.scope?.collaborationId === collab.id
    && instance.id !== collab.coordinator.id)
  assert.equal(instances.length, 1)
  assert.equal(instances[0].tasks.filter(task => task.status !== 'obsolete').length, 1)
})
