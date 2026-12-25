import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine, createEngine } from './engine.js'
import { injectTicket } from './executor.js'
import { ticketCode } from './notify.js'
import { recordDigest, WorkflowStore } from './workflow-store.js'
import { installLegacyDecisionDefaults } from './legacy-decision-defaults.js'

installLegacyDecisionDefaults()

const SPEC = [
  '## UC-ORD 下单',
  'AC-ORD-001',
  '',
  '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| AC-ORD-001 | 提交订单 | 正常 | 点击 | 生成订单 | 单测 |',
].join('\n')

/** A fake Octo client: records sends, never touches the network. */
function fakeClient() {
  const sent = []
  return { sent, async sendText(payload) { sent.push(payload) } }
}

async function withEngine(run, { specs = true, workflow = false, executor, executeTicket, pausedDispatch,
  verifyMode = 'manual', acceptance = 'merged', repoMethod, octo } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'engine-goals-'))
  try {
    const repo = join(dir, 'repo')
    await mkdir(join(repo, 'docs/specs/use-cases'), { recursive: true })
    if (specs) await writeFile(join(repo, 'docs/specs/use-cases/orders.md'), SPEC)
    await writeFile(join(dir, 'live.json'), JSON.stringify({
      enabled: false,
      octo: { watchChatIds: ['chat-1'], channelType: 2, allowSenderIds: ['u1'], ...(octo ?? {}) },
      ...(executor ? { executor } : {}),
      ...(pausedDispatch ? { pausedDispatch } : {}),
      repos: [{ id: 'web', name: 'Web', repo, verifyMode, acceptance,
        ...(repoMethod ? { method: repoMethod } : {}),
        ...(workflow ? { workflow: { enabled: true, template: 'change' } } : {}) }],
    }, null, 2))
    const engine = new Engine({ stateDir: dir, log: () => {}, deps: { ...(executeTicket ? { executeTicket } : {}) } })
    await engine.load()
    await run(engine, dir)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

const command = (text, overrides = {}) => ({ text: /^目标[：:]/.test(text) && text.trim().length > 2
  && !/\b(?:UC|AC)-[A-Za-z0-9]+(?:-\d+)?\b/.test(text) ? `${text} UC-ORD` : text,
  channelId: 'chat-1', channelType: 2, fromUid: 'u1', ...overrides })

test('「开」的回复按目标实际从哪里起步，不替交付型许第 1 轮的愿', async () => {
  await withEngine(async engine => {
    const client = fakeClient()
    const config = engine.safeConfig().config
    await engine.handleOperatorCommand(command('目标：给导出补合计行'), config, client)
    assert.equal(await engine.handleOperatorCommand(command('开'), config, client), true)
    // A repository with an AC table really does start at round 1.
    assert.match(client.sent.at(-1)?.content ?? '', /第 1 轮按用例规格收敛/)
  })
  await withEngine(async engine => {
    const client = fakeClient()
    const config = engine.safeConfig().config
    await engine.handleOperatorCommand(command('目标：给导出补合计行'), config, client)
    assert.equal(await engine.handleOperatorCommand(command('开'), config, client), true)
    // With no AC table the goal starts in bootstrap; the round-1 sentence would be a promise the loop cannot keep.
    assert.match(client.sent.at(-1)?.content ?? '', /先补用例规格/)
  }, { specs: false })
})

test('a group command that acted on a goal names it, so the flow can link it (§13.4)', () => withEngine(async engine => {
  const client = fakeClient()
  const config = engine.safeConfig().config
  await engine.handleOperatorCommand(command('目标：给导出补合计行'), config, client)
  await engine.handleOperatorCommand(command('开'), config, client)
  const goal = engine.goals.list()[0]
  const ack = command('收到')
  assert.equal(await engine.handleOperatorCommand(ack, config, client), true)
  assert.equal(ack.goalId, goal.id, '收到 is about that goal')
  const signal = await engine.recordCommandSignal(ack, 'sync', { channelId: 'chat-1', messageId: 7001 })
  assert.equal(signal.status, 'command')
  assert.equal(signal.goalId, goal.id, 'the stored fact carries the goal, so 关联目标 is not「—」')
}))

test('a goal cut from an older one names it on the card and in the projection (§13.3)', () => withEngine(async engine => {
  const client = fakeClient()
  const config = engine.safeConfig().config
  await engine.handleOperatorCommand(command('目标：给导出补合计行'), config, client)
  await engine.handleOperatorCommand(command('开'), config, client)
  const source = engine.goals.list()[0]
  // 沿用范围：the new draft records where its scope came from, and the card says whose evidence to read.
  const draft = await engine.goalDraft({ objective: '给导出补合计行（第二轮）', repo: 'web', env: 'uat', scope: ['UC-ORD'], from: source.id })
  assert.equal(draft.from, source.id)
  assert.match(engine.goalDraftCard(draft), new RegExp(`沿用 ${source.id} 的范围`))
  const opened = await engine.openGoal({ draft })
  assert.equal(opened.projection.from, source.id)
}))

test('群确认卡与面板卡同源：条件、人工 AC、自动化口径都来自草案记录', () => withEngine(async engine => {
  const card = engine.goalDraftCard({
    key: 'draft_abc', repo: 'web', repoName: 'Web', env: 'uat', maxRounds: 5, maxTickets: 8,
    scope: [{ uc: 'UC-ORD', acIds: ['AC-ORD-001'] }],
    spec: { level: 'complete', acs: [{ id: 'AC-ORD-001', title: '提交订单' }], uses: [{ uc: 'UC-ORD', title: '下单', acIds: ['AC-ORD-001'] }] },
    doneWhen: [{ id: 'uat_deployed_ok', label: 'UAT 部署成功' }],
    report: { manualCount: 2, ucs: [{ uc: 'UC-ORD', title: '下单', acCount: 1 }] },
    auto: { merge: true, acceptance: 'deployed', deployTracked: true },
  })
  assert.match(card, /范围：UC-ORD 下单 · AC-ORD-001 提交订单，共 1 条 AC/)
  assert.match(card, /完成条件：UAT 部署成功/)
  assert.match(card, /人工 AC 2 条：由人在群里确认/)
  assert.match(card, /合入：执行器绿灯自动合并 · 验收：部署 UAT 后算过/)
  // A complete spec is not bootstrapping: the card promises no drafting step it will not need.
  assert.doesNotMatch(card, /自举：/)
}))

test('自举卡写明补表之后会发生什么：先确认前 12 条 AC，合入后同一目标转收敛 (§13.6)', () => withEngine(async engine => {
  const card = engine.goalDraftCard({
    key: 'draft_boot', repo: 'web', env: 'uat', maxRounds: 5, maxTickets: 8,
    scope: [{ uc: 'UC-BOOT', acIds: [] }],
    spec: { level: 'none', acs: [], uses: [], gaps: ['UC-BOOT 还没有 AC 表'], acCount: 0 },
    report: { ucs: [{ uc: 'UC-BOOT', acCount: 0 }], manualCount: 0 },
  })
  assert.match(card, /规格待补/)
  assert.match(card, /自举：.*前 12 条 AC/)
  assert.match(card, /规格合入集成分支后同一目标转收敛/)
  assert.match(card, /不新建目标/)
}))

test('群指令：目标：出草案卡，「开」落盘分配编号，其余文本留给接单', () => withEngine(async engine => {
  const client = fakeClient()
  const config = engine.safeConfig().config
  assert.equal(await engine.handleOperatorCommand(command('目标：把下单收敛到一个可部署版本'), config, client), true)
  assert.equal(client.sent.length, 1)
  assert.match(client.sent[0].content, /目标草案/)
  assert.match(client.sent[0].content, /Web/)
  // §13.6: the group card is the same confirmation as the panel card — UC name, frozen conditions, and the automation.
  assert.match(client.sent[0].content, /UC-ORD 下单/)
  assert.match(client.sent[0].content, /完成条件：UAT 部署成功；范围内 AC 全部有通过证据|完成条件：/)
  assert.match(client.sent[0].content, /合入：人工合并 · 验收：合入即算过/)

  assert.equal(await engine.handleOperatorCommand(command('开'), config, client), true)
  const view = engine.goalsView()
  assert.equal(view.goals.length, 1)
  assert.equal(view.goals[0].id, 'G-000001')
  assert.equal(view.goals[0].projection.state, 'active')
  assert.equal(view.goals[0].projection.needsHuman, false)
  assert.deepEqual(view.goals[0].projection.specs.state, 'ok')

  assert.equal(await engine.handleOperatorCommand(command('这个需求帮我看看'), config, client), false)
}))

test('「按成员」的队列行跟随真正跑它的 Bot，因为工单本身不记 Bot (§13.4)', async () => {
  await withEngine(async engine => {
    engine.state.tickets.tkt_lane = { id: 'tkt_lane', title: '修合计行', status: 'working', repoId: 'web',
      createdAt: '2026-12-07T01:00:00.000Z', updatedAt: '2026-12-07T01:00:00.000Z' }
    engine.state.runs.push({ id: 'run_a', ticketId: 'tkt_lane', startedAt: '2026-12-07T01:00:00.000Z', bot: { id: 'reviewer' } },
      { id: 'run_b', ticketId: 'tkt_lane', startedAt: '2026-12-07T02:00:00.000Z', bot: { id: 'claude' } })
    const row = engine.goalsView().queue.find(item => item.ticket === 'tkt_lane')
    assert.equal(row.bot, 'claude', 'the latest run names the Bot; without it every card landed in one 未指派 lane')
  })
})

test('UC-FIX-STATE-04: operations-only Bot attribution reaches queue, goal projection and terminal ticket', async () => {
  await withEngine(async engine => {
    const client = fakeClient()
    const config = engine.safeConfig().config
    await engine.handleOperatorCommand(command('目标：把下单收敛'), config, client)
    await engine.handleOperatorCommand(command('开'), config, client)
    const goalId = engine.goals.list()[0].id
    engine.state.tickets.tkt_ops_closed = { id: 'tkt_ops_closed', goalId, title: '已收口单', status: 'closed',
      repoId: 'web', createdAt: '2026-12-01T01:00:00.000Z', updatedAt: '2026-12-01T02:00:00.000Z' }
    engine.state.tickets.tkt_ops_held = { id: 'tkt_ops_held', goalId, title: '等待许可单', status: 'workflow-held',
      repoId: 'web', createdAt: '2026-12-01T03:00:00.000Z', updatedAt: '2026-12-01T03:00:00.000Z' }
    // Only the operations ledger carries the Bot; the thin state.run index is empty.
    engine.state.state.runs = []
    await engine.operations.save({ id: 'run_ops_closed', ticketId: 'tkt_ops_closed', status: 'succeeded',
      startedAt: '2026-12-01T02:00:00.000Z', bot: { id: 'reviewer' } })
    await engine.operations.save({ id: 'run_ops_held', ticketId: 'tkt_ops_held', status: 'running',
      startedAt: '2026-12-01T03:00:00.000Z', bot: { id: 'claude' } })
    const view = engine.goalsView()
    assert.equal(view.queue.find(row => row.ticket === 'tkt_ops_held')?.bot, 'claude')
    const projection = view.goals.find(goal => goal.id === goalId).projection
    assert.equal(projection.tickets.find(row => row.id === 'tkt_ops_closed')?.bot, 'reviewer')
    assert.equal(projection.tickets.find(row => row.id === 'tkt_ops_held')?.bot, 'claude')
    assert.ok(projection.participants.some(row => row.bot === 'claude'))
    assert.ok(projection.participants.some(row => row.bot === 'reviewer'))
    assert.equal(engine.ticketView('tkt_ops_closed')?.ticket?.bot, 'reviewer')
  })
})

test('draft 把 AC 表带回确认卡：编号、标题、证据类型，最多 12 条', () => withEngine(async engine => {
  const draft = await engine.goalDraft({ objective: '把下单收敛', repo: 'web', scope: ['UC-ORD'] })
  assert.deepEqual(draft.acs, [{ id: 'AC-ORD-001', title: '提交订单', type: '单测', inScope: true }])
  assert.equal(draft.spec.acCount, 1)
}))

test('群指令权限：名单外的人被拒，空「目标」不抛、只回一条提示', () => withEngine(async engine => {
  const client = fakeClient()
  const config = engine.safeConfig().config
  assert.equal(await engine.handleOperatorCommand(command('目标：x', { fromUid: 'u2' }), config, client), true)
  assert.match(client.sent.at(-1).content, /没有操作权限/)

  // `目标：` with nothing after it used to throw a 400 through the poll; it is a reply now.
  assert.equal(await engine.handleOperatorCommand(command('目标'), config, client), true)
  assert.match(client.sent.at(-1).content, /目标描述不能为空/)
}))

test('goal actions raise 4xx for unknown ids and actions, and stop/close move the projection', () => withEngine(async engine => {
  const client = fakeClient()
  const config = engine.safeConfig().config
  await engine.handleOperatorCommand(command('目标：把下单收敛 AC-ORD-001'), config, client)
  await engine.handleOperatorCommand(command('开'), config, client)
  const id = engine.goalsView().goals[0].id

  await assert.rejects(() => engine.goalAction('G-999999', 'goal.stop'), error => error.httpStatus === 404)
  await assert.rejects(() => engine.goalAction(id, 'goal.explode'), error => error.httpStatus === 400)

  const stopped = await engine.goalAction(id, 'goal.stop', { note: '先停下' })
  assert.equal(stopped.goal.projection.needsHumanKind, 'stopped')
  const closed = await engine.goalAction(id, 'goal.close')
  assert.equal(closed.goal.projection.state, 'done')
  assert.deepEqual(closed.goal.projection.actions, [])
}))

test('spec.draft opens a drafting ticket that carries the goal and the AC table shape', () => withEngine(async engine => {
  const client = fakeClient()
  const config = engine.safeConfig().config
  await engine.handleOperatorCommand(command('目标：把下单收敛到一个可部署版本'), config, client)
  await engine.handleOperatorCommand(command('开'), config, client)
  const id = engine.goalsView().goals[0].id
  const view = engine.goalsView().goals[0].projection
  // No AC table in this repo, so the goal self-bootstraps and offers the drafting ticket (§5.3).
  assert.equal(view.phase, 'bootstrap')
  assert.equal(view.specs.state, 'missing')
  // §13.5: the projection says which moves are on offer, and drafting is one of them.
  assert.deepEqual(view.actions, ['spec.draft', 'method.init', 'spec.ask', 'spec.nudge', 'goal.stop', 'goal.notify', 'correction.create'])

  const result = await engine.goalAction(id, 'spec.draft')
  assert.ok(result.ticket?.id, 'spec.draft returns the ticket it opened')
  const ticket = engine.state.tickets[result.ticket.id]
  assert.equal(ticket.goalId, id)
  // A bootstrap draft is round 0, so the Ticket carries no round yet (the loop goal below is where stamping starts).
  assert.equal(ticket.round, undefined)
  assert.match(ticket.title, /起草用例规格/)
  assert.match(ticket.body, /docs\/specs\/use-cases/)
  assert.match(ticket.body, /编号｜标题｜场景｜动作｜预期｜证据类型/)
  assert.match(ticket.body, /单测/, 'the body names the evidence types')
  const activity = engine.goals.list().find(goal => goal.id === id).activity.map(item => item.text).join('\n')
  assert.match(activity, /起草工单/)
  // Whole-UC scope: every AC the drafted table ends up holding is this round's range.
  assert.match(ticket.body, /规格里有的 AC 就是本轮范围/)
  assert.doesNotMatch(ticket.body, /只验收那几个 AC/)
}, { specs: false }))

test('spec.draft starts the drafting Ticket when autoRun is on, and leaves it queued otherwise', async () => {
  const calls = []
  const executeTicket = async args => { calls.push(args); return { status: 'mr-open' } }
  await withEngine(async engine => {
    const opened = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'delivery',
      scope: ['UC-ORD'] } })
    const result = await engine.goalAction(opened.id, 'spec.draft')
    await engine.dispatchQueue
    assert.equal(result.ticket?.id, calls[0]?.ticketId)
    assert.equal(calls[0]?.dryRun, false)
    assert.equal(calls[0]?.trigger, 'auto')
  }, { specs: false, executor: { enabled: true, autoRun: true }, executeTicket })
  calls.length = 0
  await withEngine(async engine => {
    const opened = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'delivery',
      scope: ['UC-ORD'] } })
    const result = await engine.goalAction(opened.id, 'spec.draft')
    await engine.dispatchQueue
    assert.equal(engine.state.tickets[result.ticket.id].status, 'queued')
    assert.equal(calls.length, 0)
  }, { specs: false, executor: { enabled: true, autoRun: false }, executeTicket })
  calls.length = 0
  await withEngine(async engine => {
    const opened = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'delivery',
      scope: ['UC-ORD'] } })
    const result = await engine.goalAction(opened.id, 'spec.draft')
    await engine.dispatchQueue
    assert.equal(engine.state.tickets[result.ticket.id].status, 'queued')
    assert.equal(calls.length, 0)
  }, { specs: false, executor: { enabled: true, autoRun: true }, executeTicket, pausedDispatch: true })
})

test('clicking spec.draft again on a reused queued drafting Ticket dispatches it', async () => {
  const calls = []
  await withEngine(async engine => {
    const opened = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'delivery',
      scope: ['UC-ORD'] } })
    // Create it while dispatch is paused, then allow dispatch and click「建起草工单」again.
    await engine.state.atomic(state => {
      state.tickets = { ...(state.tickets ?? {}), tkt_existing: { id: 'tkt_existing', title: '起草用例规格：库存对账',
        body: '- 范围：UC-ORD', repoId: 'web', goalId: opened.id, status: 'queued', links: {}, activity: [] } }
    })
    const result = await engine.goalAction(opened.id, 'spec.draft')
    assert.equal(result.reused, true)
    await engine.dispatchQueue
    assert.deepEqual(calls.map(call => call.ticketId), ['tkt_existing'])
  }, { specs: false, executor: { enabled: true, autoRun: true },
    executeTicket: async args => { calls.push(args); return { status: 'mr-open' } } })
})

test('spec.draft lists every probe gap, states the id rule and does not reuse a deploy-pending draft', () => withEngine(async (engine, dir) => {
  const specsDir = join(dir, 'repo', 'docs/specs/use-cases')
  await writeFile(join(specsDir, 'UC-ONE.md'), '# one\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-ONE-001 | 标题 | 场景 | 动作 | 预期 | 单测 |\n| AC-ONE-002 | 标题 | 场景 | 动作 | 预期 |\n')
  for (const name of ['UC-TWO.md', 'UC-THREE.md', 'UC-FOUR.md']) {
    await writeFile(join(specsDir, name), '# no table yet\n')
  }
  const opened = await engine.openGoal({ draft: { objective: '多缺口起草', repo: 'web', env: 'uat', mode: 'delivery',
    scope: ['UC-ORD'] } })
  const result = await engine.goalAction(opened.id, 'spec.draft')
  const ticket = engine.state.tickets[result.ticket?.id]
  assert.match(ticket.body, /编号规则：\^AC-\[A-Z0-9\]\+/)
  assert.match(ticket.body, /当前缺口（共 4 条/)
  assert.match(ticket.body, /UC-ONE\.md 第 6 行/)
  assert.match(ticket.body, /UC-TWO\.md/)
  assert.match(ticket.body, /UC-FOUR\.md/, 'every gap is listed, not only the first three')
  await engine.state.atomic(state => {
    state.tickets[ticket.id] = { ...state.tickets[ticket.id], status: 'deploy-pending' }
  })
  const again = await engine.goalAction(opened.id, 'spec.draft')
  assert.notEqual(again.reused, true, 'a deploy-pending drafting Ticket is finished drafting and must not be reused')
  assert.notEqual(again.ticket.id, ticket.id, 'a fresh drafting Ticket is opened instead')
}, { specs: false }))

test('a narrowed scope drafts a body that does not claim every AC in the table is in range (§13.1)', () => withEngine(async engine => {
  // The goal was opened on one AC of UC-ORD: the drafting worker must be told that the rest of the table is out of scope,
  // or it writes twelve ACs and the round is read as converging all of them.
  const opened = await engine.openGoal({ draft: { objective: '只补提交订单这一条', repo: 'web', env: 'uat', mode: 'delivery',
    scope: [{ uc: 'UC-ORD', acIds: ['AC-ORD-001'] }] } })
  const result = await engine.goalAction(opened.id, 'spec.draft')
  const ticket = engine.state.tickets[result.ticket?.id]
  assert.match(ticket?.body ?? '', /UC-ORD（AC-ORD-001）/, 'the body names the narrowed AC, not just the UC')
  assert.match(ticket?.body ?? '', /只验收那几个 AC/)
  assert.doesNotMatch(ticket?.body ?? '', /规格里有的 AC 就是本轮范围/)
}, { specs: false }))

test('asking twice for the same bootstrap note posts it once', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const goalId = (await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'delivery',
    scope: ['UC-ORD'], chatId: 'chat-1' } })).id
  const first = await engine.goalAction(goalId, 'spec.ask')
  const second = await engine.goalAction(goalId, 'spec.ask')
  assert.equal(first.throttled, undefined)
  assert.equal(second.throttled, true)
  assert.equal(client.sent.length, 1, 'one note, not two')
  // Chasing is a different act and is not silenced by the earlier ask.
  const chase = await engine.goalAction(goalId, 'spec.nudge')
  assert.equal(chase.throttled, undefined)
  assert.equal(client.sent.length, 2)
}), { specs: false })

test('the same chase does not go into the group twice in a day', () => withEngine(async engine => {
  const started = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'] } })
  const goalId = started.id
  await engine.goals.atomic(state => {
    state.goals = state.goals.map(goal => (goal.id === goalId ? { ...goal, chatId: 'chat-1' } : goal))
  })
  const client = fakeClient()
  engine.client = client
  const first = await engine.goalAction(goalId, 'spec.nudge')
  const second = await engine.goalAction(goalId, 'spec.nudge')
  assert.equal(first.throttled, undefined)
  assert.equal(second.throttled, true)
  assert.equal(client.sent.length, 1, 'one message, not two')
  assert.deepEqual(engine.goals.get(goalId).nudge.digest, String(engine.goals.specsOf(engine.goals.get(goalId))?.digest ?? ''))
}), { specs: false })

test('a drafting ticket catches up with a range change instead of silently drafting the old one', () => withEngine(async engine => {
  const started = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'] } })
  const goalId = started.id
  // No spec table on disk: point the goal back at bootstrap so spec.draft is the move that applies.
  await engine.goals.atomic(state => {
    state.goals = state.goals.map(goal => (goal.id === goalId
      ? { ...goal, mode: 'delivery', phase: 'bootstrap', specs: { ...goal.specs, acCount: 0, acIds: [], digest: '' } }
      : goal))
  })
  const first = await engine.goalAction(goalId, 'spec.draft')
  assert.ok(first.ticket?.id)
  await engine.goalAction(goalId, 'goal.range', { scope: ['UC-ORD', 'AC-ORD-009'] })
  const again = await engine.goalAction(goalId, 'spec.draft')
  assert.equal(again.reused, true)
  assert.equal(again.revised, true, 'the queued drafting Ticket got the new range')
  const ticket = engine.state.tickets[first.ticket.id]
  assert.ok(Array.isArray(ticket.revisions) && ticket.revisions.some(item => String(item.text).includes('UC-ORD')))
}), { specs: false })

test('a group「开」 that lands behind another goal says it is queued, not that round 1 started (§13.3)', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const config = engine.safeConfig().config
  // Same repository, already converging: the second loop goal can only queue (goals.open keeps it `queued`, round 0).
  await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })
  assert.equal(await engine.handleOperatorCommand(command('目标：给导出的合计行补两位小数'), config, client), true)
  assert.equal(await engine.handleOperatorCommand(command('开'), config, client), true)
  const reply = client.sent.at(-1)?.content ?? ''
  const goal = engine.goals.list().at(-1)
  assert.equal(goal.state, 'queued')
  assert.match(reply, /已排队：同仓还有一张在收敛的目标/)
  assert.match(reply, /第一轮才起算/)
  assert.doesNotMatch(reply, /第 1 轮按用例规格收敛/)
}))

test('「开」 in the group resumes the goal that was stopped, as the notice promised', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const goalId = (await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })).id
  await engine.goalAction(goalId, 'goal.stop')
  assert.equal(engine.goals.get(goalId).stopped, true)
  assert.equal(await engine.handleOperatorCommand(command('开'), engine.readConfig().config, client), true)
  assert.equal(engine.goals.get(goalId).stopped, false, 'resumed')
  assert.ok(client.sent.some(item => new RegExp(`目标 ${goalId} 已恢复`).test(item.content)))
}))

test('开之前回「不对，因为…」改的是确认卡，不是新工单 (§13.3)', () => withEngine(async engine => {
  const client = fakeClient()
  const config = engine.safeConfig().config
  assert.equal(await engine.handleOperatorCommand(command('目标：把导出合计行补上'), config, client), true)
  assert.match(client.sent.at(-1)?.content ?? '', /目标草案/)
  assert.equal(engine.goals.drafts().length, 1)

  // Before 开 there is no goal, but there is a pending card: the correction refines it and the card is posted again.
  assert.equal(await engine.handleOperatorCommand(command('不对，因为只算导出页，不含明细页'), config, client), true)
  const card = client.sent.at(-1)?.content ?? ''
  assert.match(card, /目标草案/, 'the card is posted again, not a work Ticket')
  assert.match(card, /已记下纠偏：只算导出页，不含明细页/)
  assert.equal(engine.goals.drafts().length, 1, 'still one pending draft')
  assert.equal(engine.state.tickets && Object.keys(engine.state.tickets).length, 0, 'no Ticket was created')

  // 开 carries the agreed boundary into the goal.
  assert.equal(await engine.handleOperatorCommand(command('开'), config, client), true)
  const goal = engine.goals.list()[0]
  assert.deepEqual(goal.corrections.map(item => item.text), ['只算导出页，不含明细页'])
  assert.equal(engine.goalsView().goals[0].projection.corrections.at(0).text, '只算导出页，不含明细页')
}))

test('群里的「停」也请求停止子工单，并说清哪张停了、留了什么', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const config = engine.safeConfig().config
  const goalId = (await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })).id
  await engine.state.atomic(state => {
    state.tickets = {
      tkt_run: { id: 'tkt_run', goalId, repoId: 'web', status: 'working', title: '跑着', createdAt: new Date().toISOString() },
      tkt_ready: { id: 'tkt_ready', goalId, repoId: 'web', status: 'ready', title: '排着', createdAt: new Date().toISOString() },
    }
  })
  assert.equal(await engine.handleOperatorCommand(command('停'), config, client), true)
  // §13.5/D-06: the group entrance does the same stop as the panel one — a running Ticket gets a terminal stop
  // request, a ready Ticket is closed to stopped immediately.
  assert.equal(engine.state.tickets.tkt_run.stopRequested?.terminal, true, 'the running Ticket carries a terminal stop request')
  assert.equal(engine.state.tickets.tkt_ready.status, 'stopped', 'a ready Ticket is closed')
  assert.equal(engine.state.tickets.tkt_ready.stopRequested, undefined)
  const reply = client.sent.at(-1)?.content ?? ''
  assert.match(reply, /2 张工单已停止\/收口/)
  assert.match(reply, /- tkt_run（worktree 保留；还没有 PR）/)
  assert.match(reply, /- tkt_ready（worktree 保留；还没有 PR）/)
  // §13.6 has no「改范围」command, so the stop notice must send people to the panel for it instead of naming a reply
  // that would fall through to intake and become a work Ticket.
  assert.match(reply, /改范围在面板那张目标上/)
  assert.doesNotMatch(reply, /回「开」或「改范围」/)
}))

test('群里的「AC-x 通过/不通过」写的是验收判定，不是一张新工单 (§13.5 × §13.6)', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const config = engine.safeConfig().config
  const goalId = (await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })).id
  // The card promises the group can judge a manual AC; a sentence with the id has to reach the ledger, not intake.
  assert.equal(await engine.handleOperatorCommand(command('AC-ORD-001 不通过 合计行少了两位小数'), config, client), true)
  const goal = engine.goals.get(goalId)
  assert.equal(goal.acResults['AC-ORD-001'], 'failed')
  assert.equal(goal.acEvidence['AC-ORD-001'].text, '合计行少了两位小数')
  assert.equal(goal.activity.at(-1).kind, 'ac-confirm')
  assert.match(client.sent.at(-1)?.content ?? '', /已记录 AC-ORD-001 未达成：合计行少了两位小数/)
  assert.equal(Object.keys(engine.state.tickets).length, 0, 'no Ticket was created from the verdict')

  assert.equal(await engine.handleOperatorCommand(command('AC-ORD-001 通过'), config, client), true)
  assert.equal(engine.goals.get(goalId).acResults['AC-ORD-001'], 'passed')
  assert.equal(Object.keys(engine.state.tickets).length, 0)

  // A「不通过」 with nothing to act on is refused, and an id outside the scope says which one it did not know.
  assert.equal(await engine.handleOperatorCommand(command('AC-ORD-001 不通过'), config, client), true)
  assert.match(client.sent.at(-1)?.content ?? '', /要带一句你看到什么/)
  assert.equal(await engine.handleOperatorCommand(command('AC-ORD-404 通过'), config, client), true)
  assert.match(client.sent.at(-1)?.content ?? '', /AC 判定没记下：未知 AC：AC-ORD-404/)
  // A bare「通过」 carries no id: it stays ordinary chatter and must still reach intake.
  assert.equal(await engine.handleOperatorCommand(command('通过'), config, client), false)
}))

test('stopping a goal also asks its running Tickets to stop (§13.5)', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const goalId = (await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })).id
  await engine.state.atomic(state => {
    state.tickets = {
      tkt_run: { id: 'tkt_run', goalId, repoId: 'web', status: 'working', title: '跑着', createdAt: new Date().toISOString() },
      tkt_wait: { id: 'tkt_wait', goalId, repoId: 'web', status: 'ready', title: '已完成', createdAt: new Date().toISOString() },
    }
  })
  const result = await engine.goalAction(goalId, 'goal.stop')
  assert.deepEqual(result.stoppedTickets, ['tkt_run', 'tkt_wait'])
  assert.equal(engine.state.tickets.tkt_run.stopRequested?.terminal, true, 'the running Ticket carries a terminal stop request')
  assert.equal(engine.state.tickets.tkt_wait.status, 'stopped', 'an unstarted Ticket lands on stopped')
  assert.equal(engine.state.tickets.tkt_wait.stopRequested, undefined)
  assert.equal(engine.state.tickets.tkt_wait.stop?.mode, 'goal-stopped')
  assert.ok(engine.state.tickets.tkt_wait.stop?.confirmedAt)
  assert.ok(client.sent.some(item => /2 张工单已停止\/收口/.test(item.content)))
  // Stopping again is the same intention: no second round of requests, no second message about tickets.
  const again = await engine.goalAction(goalId, 'goal.stop')
  assert.deepEqual(again.stoppedTickets, [])
  assert.equal(client.sent.filter(item => /已在面板叫停/.test(item.content)).length, 2)
}))

test('repeating the same correction from the group is acknowledged once', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const goalId = (await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })).id
  const repeated = command('不对，因为不要动结算模块')
  await engine.handleOperatorCommand(repeated, engine.readConfig().config, client)
  await engine.handleOperatorCommand(repeated, engine.readConfig().config, client)
  assert.equal(engine.goals.get(goalId).corrections.length, 1)
  assert.ok(client.sent.some(item => /这条刚才已经记下了/.test(item.content)),
    `replies: ${client.sent.map(item => item.content).join(' / ')}`)
}))

test('closing twice says it once, to the group and to the timeline', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const goalId = (await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })).id
  await engine.goalAction(goalId, 'goal.close')
  await engine.goalAction(goalId, 'goal.close')
  assert.equal(client.sent.filter(item => /已收口归档/.test(item.content)).length, 1)
  assert.equal(engine.goals.get(goalId).activity.filter(item => item.kind === 'close').length, 1)
}))

test('a queue row does not name a goal that no longer exists', () => withEngine(async engine => {
  await engine.state.atomic(state => {
    state.tickets = { tkt_ghost: { id: 'tkt_ghost', status: 'queued', title: '起草', goalId: 'G-999999', repoId: 'web' } }
  })
  const view = engine.goalsView()
  assert.equal(view.queue.length, 1)
  assert.equal(view.queue[0].goal, null, 'a cancelled goal leaves no chip to navigate to')
}))

test('asking for the drafting ticket twice hands back the one in the queue', () => withEngine(async engine => {
  const client = fakeClient()
  const config = engine.safeConfig().config
  await engine.handleOperatorCommand(command('目标：把下单收敛到一个可部署版本'), config, client)
  await engine.handleOperatorCommand(command('开'), config, client)
  const id = engine.goalsView().goals[0].id
  const first = await engine.goalAction(id, 'spec.draft')
  const second = await engine.goalAction(id, 'spec.draft')
  assert.equal(second.reused, true, 'the second click reuses the open drafting Ticket')
  assert.equal(second.ticket.id, first.ticket.id)
  const drafting = Object.values(engine.state.tickets).filter(ticket => ticket.goalId === id
    && String(ticket.title).startsWith('起草用例规格'))
  assert.equal(drafting.length, 1)
}, { specs: false }))

test('a queued goal can be stopped and archived without touching the active one', () => withEngine(async engine => {
  const config = engine.safeConfig().config
  const open = async objective => (await engine.openGoal({ draft: { objective, repo: 'web', env: 'uat', scope: ['UC-ORD'], mode: 'loop' } })).id
  const first = await open('先把下单收敛')
  const second = await open('第二个目标先排队')
  const queued = engine.goalsView().goals.find(item => item.id === second).projection
  assert.equal(queued.state, 'queued', 'a second goal on the same repo waits')

  const stopped = (await engine.goalAction(second, 'goal.stop')).goal.projection
  assert.equal(stopped.stopped, true)
  assert.equal(stopped.state, 'queued', 'stopping a queued goal does not promote it')
  assert.equal(stopped.needsHumanKind, 'stopped')
  // §12: 收口归档 archives the stopped goal; the goal that is still running is untouched.
  const closed = (await engine.goalAction(second, 'goal.close')).goal.projection
  assert.equal(closed.state, 'done')
  assert.deepEqual(closed.actions, [])
  assert.equal(engine.goalsView().goals.find(item => item.id === first).projection.state, 'active')
}))

test('goal.range narrows the fence, recomputes the AC total and keeps policy in step', () => withEngine(async engine => {
  const opened = (await engine.openGoal({ draft: { objective: '对齐下单口径', repo: 'web', env: 'uat', scope: ['UC-ORD'], mode: 'loop' } })).id
  const before = engine.goalsView().goals[0].projection
  assert.equal(before.progress.total, 1)
  const after = (await engine.goalAction(opened, 'goal.range', { scope: ['AC-ORD-001'], maxRounds: 3 })).goal.projection
  assert.deepEqual(after.scope, [{ uc: '', acIds: ['AC-ORD-001'] }])
  assert.equal(after.progress.total, 1)
  assert.equal(after.maxRounds, 3)
  assert.equal(after.policy.maxRounds, 3, 'policy follows the flat fields')
  assert.equal(engine.goals.get(opened).maxTickets, after.maxTickets)
}))

test('a goal with no evidence for a day gets one sentence in its group, then stays quiet', () => withEngine(async engine => {
  const id = (await engine.openGoal({ draft: { objective: '停滞播报', repo: 'web', env: 'uat', scope: ['UC-ORD'], mode: 'loop', chatId: 'chat-1' } })).id
  const client = fakeClient()
  engine.client = client
  const day = 24 * 3600
  const now = Math.floor(Date.now() / 1000)
  // Fresh goal: nothing to report.
  assert.equal(await engine.goalStallReports(now), 0)
  // Two days of silence: exactly one sentence, naming the goal and the hours.
  await engine.goals.atomic(state => {
    const goal = state.goals.find(item => item.id === id)
    goal.activity = []
    goal.updatedAt = now - 2 * day
    return goal
  })
  assert.equal(await engine.goalStallReports(now), 1)
  assert.match(client.sent[0].content, /目标 G-000001 仍停在「测试」阶段/)
  assert.match(client.sent[0].content, /48 小时无新证据；继续观察/)
  assert.ok(engine.goals.get(id).lastReportAt > 0, 'the report is recorded')
  // Still silent a moment later: no nagging.
  assert.equal(await engine.goalStallReports(now), 0)
  // A day later it is due again.
  assert.equal(await engine.goalStallReports(now + day), 1)
}))

test('a stalled goal with no phase names the round it is stuck in instead of an empty stage (§13.2)', () => withEngine(async engine => {
  const id = (await engine.openGoal({ draft: { objective: '没有阶段的目标', repo: 'web', env: 'uat', scope: ['UC-ORD'], mode: 'loop', chatId: 'chat-1' } })).id
  const client = fakeClient()
  engine.client = client
  const day = 24 * 3600
  const now = Math.floor(Date.now() / 1000)
  await engine.goals.atomic(state => {
    const goal = state.goals.find(item => item.id === id)
    goal.phase = ''
    goal.round = 2
    goal.activity = []
    goal.updatedAt = now - 2 * day
    return goal
  })
  assert.equal(await engine.goalStallReports(now), 1)
  assert.match(client.sent[0].content, /目标 G-000001 仍停在「第 2 轮」/)
  assert.doesNotMatch(client.sent[0].content, /仍停在阶段|仍停在，/)
}))

test('goal-derived tickets inherit goal.chatId instead of the first watched group (AC-FIX-NOTIFY-01)', () => withEngine(async engine => {
  const id = (await engine.openGoal({ draft: { objective: '派生来源群', repo: 'web', env: 'uat', scope: ['UC-ORD'],
    mode: 'loop', chatId: 'chat-ml-ebs' } })).id
  const bound = await injectTicket({ engine, title: '实现 AC-ORD-001 提交订单', body: '按规格实现', repoId: 'web', goalId: id })
  assert.equal(bound.origin.channelId, 'chat-ml-ebs')
  const unboundId = (await engine.openGoal({ draft: { objective: '没有来源群', repo: 'web', env: 'uat', scope: ['UC-ORD'],
    mode: 'loop' } })).id
  const unbound = await injectTicket({ engine, title: '实现 AC-ORD-001 提交订单', body: '按规格实现', repoId: 'web',
    goalId: unboundId })
  assert.equal(unbound.origin.channelId, '', 'an unbound goal never falls back to watchChatIds[0]')
  const direct = await injectTicket({ engine, title: '实现 AC-ORD-001 提交订单', body: '按规格实现', repoId: 'web',
    channelId: 'chat-superagent' })
  assert.equal(direct.origin.channelId, 'chat-superagent', 'a direct group-message ticket keeps its channel')
}, { octo: { watchChatIds: ['chat-superagent', 'chat-ml-ebs'] } }))

test('a stalled or blocked goal is refused on a mismatched route, recorded, and never marked reported', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const id = (await engine.openGoal({ draft: { objective: '错配群目标', repo: 'web', env: 'uat', scope: ['UC-ORD'],
    mode: 'loop', chatId: 'chat-ml-ebs' } })).id
  const goal = () => engine.goals.get(id)
  const loaded = engine.readConfig()
  engine.readConfig = () => ({ ...loaded, config: { ...loaded.config,
    octo: { ...loaded.config.octo, chatRepos: { 'chat-ml-ebs': 'other-repo' } } } })
  assert.equal(engine.goalView(goal()).projection.notify.status, 'mismatch')
  const day = 24 * 3600
  const now = Math.floor(Date.now() / 1000)
  await engine.goals.atomic(state => {
    const item = state.goals.find(entry => entry.id === id)
    item.activity = []
    item.updatedAt = now - 2 * day
    return item
  })
  assert.equal(await engine.goalStallReports(now), 0)
  assert.equal(client.sent.length, 0, 'refused before the client is called')
  assert.equal(goal().lastReportAt, undefined, 'a refused stall report is not marked reported')
  assert.ok(engine.notify.rejections.some(row => row.code === 'notify.route.repo-mismatch' && row.goalId === id))
  assert.ok(engine.inboxItems().some(item => item.kind === 'notify-rejected' && /仓库/.test(item.title)))

  goal().state = 'blocked'
  goal().blockReason = 'rounds'
  assert.equal(await engine.goalBlockedNotices(), 0)
  assert.equal(goal().blockNotifyAttemptAt, undefined, 'a refused route does not write the throttle')
  assert.equal(client.sent.length, 0)
}, { octo: { watchChatIds: ['chat-superagent', 'chat-ml-ebs'], chatRepos: { 'chat-ml-ebs': 'other-repo' } } }))

test('migration fixes an old goal ticket and pending notice to goal.chatId, backs up, and is idempotent (AC-FIX-NOTIFY-02)', () => withEngine(async (engine, dir) => {
  const id = (await engine.openGoal({ draft: { objective: '迁移目标', repo: 'web', env: 'uat', scope: ['UC-ORD'],
    mode: 'loop', chatId: 'chat-ml-ebs' } })).id
  const ticket = await injectTicket({ engine, title: '实现 AC-ORD-001 提交订单', body: '按规格实现', repoId: 'web', goalId: id })
  await engine.state.atomic(doc => { doc.tickets[ticket.id].origin.channelId = 'chat-superagent' })
  await engine.notify.enqueue([{ key: 'pending:migrate', type: 'intake', ticketId: ticket.id, ticketCode: ticketCode(ticket.id),
    goalId: id, repoId: 'web', channelId: 'chat-superagent', channelType: 2, priority: 'high', data: { title: '迁移通知' } }])
  await engine.notify.atomic(state => {
    state.items.push({ id: 'sent-history', key: 'sent:history', status: 'sent', goalId: id, repoId: 'web',
      ticketId: ticket.id, channelId: 'chat-superagent', channelType: 2, data: { title: '历史已发' } })
  })
  engine.notifyMigrationDone = false
  const migrated = await engine.migrateNotifyRouting()
  assert.equal(migrated.changed, true)
  assert.equal(engine.goals.get(id).chatId, 'chat-ml-ebs')
  assert.equal(engine.state.state.tickets[ticket.id].origin.channelId, 'chat-ml-ebs')
  const pending = engine.notify.items.find(item => item.key === 'pending:migrate')
  assert.equal(pending.channelId, 'chat-ml-ebs')
  assert.equal(engine.notify.items.find(item => item.id === 'sent-history').channelId, 'chat-superagent',
    'sent history is never rewritten')
  const files = await readdir(dir)
  assert.ok(files.some(name => name.startsWith('live-state.json.bak-notify-routing-')))
  assert.ok(files.some(name => name.startsWith('notify.json.bak-notify-routing-')))
  engine.notifyMigrationDone = false
  const again = await engine.migrateNotifyRouting()
  assert.equal(again.changed, false)
  assert.equal(again.ticketChanges.length, 0)
  assert.equal(again.notifyChanges.length, 0)
  const backups = (await readdir(dir)).filter(name => name.includes('.bak-notify-routing-'))
  assert.equal(backups.length, 2, 'second run makes no new backup')
}, { octo: { watchChatIds: ['chat-superagent', 'chat-ml-ebs'], chatRepos: { 'chat-ml-ebs': 'web' } } }))

test('spec.nudge really posts when the goal knows its group, and records what happened', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const opened = (await engine.openGoal({ draft: { objective: '催规格', repo: 'web', env: 'uat', scope: ['UC-ORD'], mode: 'loop', chatId: 'chat-1' } })).id
  const nudged = await engine.goalAction(opened, 'spec.nudge')
  assert.equal(nudged.ok, true)
  assert.equal(client.sent.length, 1)
  assert.match(client.sent[0].content, /催一下规格 MR/)
  assert.match(client.sent[0].content, /合入后我这边转收敛/)
  assert.match(nudged.reply, /催一下规格 MR/, 'the reply travels back so the panel can show what was posted')
  assert.equal(nudged.sent, true, 'sent says the group already has it; reply is only the text')
  const activity = engine.goals.get(opened).activity.map(item => item.text).join('\n')
  assert.match(activity, /已在群里催规格 MR/)
}, { specs: false }))

test('spec.nudge without a client stays honest instead of claiming a send', () => withEngine(async engine => {
  const opened = (await engine.openGoal({ draft: { objective: '没有群地址', repo: 'web', env: 'uat', scope: ['UC-ORD'], mode: 'loop', chatId: 'chat-1' } })).id
  const nudged = await engine.goalAction(opened, 'spec.nudge')
  assert.equal(nudged.ok, true)
  // §13.6: no client means `sent: false`, but the sentence still comes back — the panel toast says「请把这句发到群里」, so
  // there has to be a this-sentence to copy.
  assert.equal(nudged.sent, false)
  assert.match(nudged.reply, /催一下规格 MR/)
  const activity = engine.goals.get(opened).activity.map(item => item.text).join('\n')
  assert.match(activity, /请在群里实际发一次/)
}, { specs: false }))

test('a note that never reached the group does not start the 24h clock (§13.8)', () => withEngine(async engine => {
  const opened = (await engine.openGoal({ draft: { objective: '没有群地址', repo: 'web', env: 'uat', scope: ['UC-ORD'],
    mode: 'delivery', chatId: 'chat-1' } })).id
  // No client: the panel only gets the text. Nothing was posted, so nothing should be silenced.
  const firstAsk = await engine.goalAction(opened, 'spec.ask')
  assert.equal(firstAsk.sent, false)
  assert.equal(firstAsk.throttled, undefined)
  assert.equal(engine.goals.get(opened).ask, undefined, 'no ask record without a send')
  const secondAsk = await engine.goalAction(opened, 'spec.ask')
  assert.equal(secondAsk.throttled, undefined, 'asking again still works and still hands back the text')
  assert.match(secondAsk.reply, /目标 G-000001/)

  const firstNudge = await engine.goalAction(opened, 'spec.nudge')
  assert.equal(firstNudge.sent, false)
  assert.equal(engine.goals.get(opened).nudge, undefined, 'no nudge record without a send')
  const secondNudge = await engine.goalAction(opened, 'spec.nudge')
  assert.equal(secondNudge.throttled, undefined)
  assert.match(secondNudge.reply, /催一下规格 MR/)

  // With a client the clock does start, and the second click is the one that says「刚催过」.
  const client = fakeClient()
  engine.client = client
  await engine.goalAction(opened, 'spec.nudge')
  const third = await engine.goalAction(opened, 'spec.nudge')
  assert.equal(third.throttled, true)
  assert.equal(client.sent.length, 1)
}, { specs: false }))

test('spec.ask posts the bootstrap note when there is a group, and hands back the text otherwise', () => withEngine(async engine => {
  const withGroup = (await engine.openGoal({ draft: { objective: '有群的自举', repo: 'web', env: 'uat', scope: ['UC-ORD'], mode: 'loop', chatId: 'chat-1' } })).id
  const client = fakeClient()
  engine.client = client
  const posted = await engine.goalAction(withGroup, 'spec.ask')
  assert.equal(posted.sent, true)
  assert.equal(client.sent.length, 1)
  assert.match(client.sent[0].content, /目标 G-000001/)
  const activity = engine.goals.get(withGroup).activity.map(item => item.text).join('\n')
  assert.match(activity, /已在群里发出自举说明/)

  engine.client = undefined
  const draftOnly = (await engine.openGoal({ draft: { objective: '面板没有客户端', repo: 'web', env: 'uat', scope: ['UC-ORD'], mode: 'delivery' } })).id
  const handed = await engine.goalAction(draftOnly, 'spec.ask')
  assert.equal(handed.sent, false)
  assert.match(handed.reply, /需要补用例规格/)
}, { specs: false }))

test('stopping or closing from the panel tells the group that opened the goal', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const id = (await engine.openGoal({ draft: { objective: '面板叫停要告知', repo: 'web', env: 'uat', scope: ['UC-ORD'], mode: 'loop', chatId: 'chat-1' } })).id
  await engine.goalAction(id, 'goal.stop')
  await engine.goalAction(id, 'goal.close')
  assert.equal(client.sent.length, 2)
  assert.match(client.sent[0].content, /已在面板叫停：工单、worktree、PR 都保留/)
  assert.match(client.sent[1].content, /已收口归档/)
}))

test('a goal ticket says which goal it serves on its own view too', () => withEngine(async engine => {
  const goalId = (await engine.openGoal({ draft: { objective: '带目标的工单', repo: 'web', env: 'uat', scope: ['UC-ORD'] } })).id
  await engine.goalAction(goalId, 'spec.draft')
  const ticketId = (engine.state.tickets ? Object.keys(engine.state.tickets) : []).at(-1)
  assert.ok(ticketId, 'the draft ticket exists')
  const view = engine.ticketView(ticketId)
  assert.equal(view.ticket.goalId, goalId, 'decorating a ticket keeps the goal pointer the panel links back with')
  assert.equal(view.goalTitle, '带目标的工单', 'handoff shows the goal title instead of only its id')
}, { specs: false }))

test('UC-METHOD-UI-01 ticketView exposes compliance only for method-enabled goals', async () => {
  await withEngine(async engine => {
    const goal = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', scope: ['UC-ORD'] } })
    engine.state.tickets['tkt-legacy'] = { id: 'tkt-legacy', goalId: goal.id, status: 'queued', title: '旧工单', body: '' }
    const view = engine.ticketView('tkt-legacy')
    assert.equal(view.compliance, undefined, '未启用 method 的旧目标不返回 compliance 对象')
  })
  await withEngine(async engine => {
    const goal = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', scope: ['UC-ORD'] } })
    engine.state.tickets['tkt-method'] = { id: 'tkt-method', goalId: goal.id, status: 'queued', title: '方法工单', body: '' }
    const view = engine.ticketView('tkt-method')
    assert.equal(view.compliance?.baseline?.methodProfile, 'sa-method@1')
    assert.equal(view.compliance?.baseline?.mode, 'shadow')
    assert.equal(view.compliance?.scenarios?.total, 1)
    assert.ok(view.compliance.gaps.length > 0)
  }, { repoMethod: { mode: 'shadow' } })
})

test('「收到」only acks a running goal, and only from someone the group trusts', () => withEngine(async engine => {
  const config = engine.safeConfig().config
  const client = fakeClient()
  // No goal yet: the word is ordinary chatter, so it must keep travelling to intake.
  assert.equal(await engine.handleOperatorCommand(command('收到'), config, client), false)
  const id = (await engine.openGoal({ draft: { objective: '收货确认', repo: 'web', env: 'uat', scope: ['UC-ORD'], mode: 'loop', chatId: 'chat-1' } })).id
  assert.equal(await engine.handleOperatorCommand(command('收到', { fromUid: 'stranger' }), config, client), false)
  assert.equal(engine.goals.get(id).activity.filter(item => item.kind === 'ack').length, 0)
  assert.equal(await engine.handleOperatorCommand(command('收到'), config, client), true)
  assert.match(engine.goals.get(id).activity.map(item => item.text).join('\n'), /群里已确认收到/)
}))

test('a 不对，因为 sentence for a stopped goal is a correction, not a work Ticket (§13.3 × §13.5)', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const config = engine.safeConfig().config
  const goalId = (await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })).id
  await engine.goalAction(goalId, 'goal.stop')
  assert.equal(await engine.handleOperatorCommand(command('不对，因为先把结算模块放一边'), config, client), true)
  const goal = engine.goals.get(goalId)
  assert.deepEqual(goal.corrections.map(item => item.text), ['先把结算模块放一边'])
  assert.equal(goal.stopped, true, 'recording a correction must not resume the goal on its own')
  assert.equal(engine.state.tickets && Object.keys(engine.state.tickets).length, 0, 'no Ticket was created')
  // The reply must not promise a next round the stopped goal does not have.
  const reply = client.sent.at(-1)?.content ?? ''
  assert.match(reply, /已记下纠偏：先把结算模块放一边/)
  assert.match(reply, /目标现在没在跑：回「开」恢复，或在面板改范围/)
}))

test('a correction without a source-bound goal asks for a target and never becomes work', () => withEngine(async engine => {
  const config = engine.safeConfig().config
  const client = fakeClient()
  // A recognized correction cannot borrow another source or silently create a work Ticket.
  assert.equal(await engine.handleOperatorCommand(command('不对，因为导出页少了合计行，麻烦看下'), config, client), true)
  assert.match(client.sent.at(-1)?.content ?? '', /当前群没有可纠偏的目标或草案/)
  assert.equal(engine.goals.list().length, 0)
  assert.equal(engine.goals.drafts().length, 0)
  assert.equal(Object.keys(engine.state.tickets).length, 0)
  const id = (await engine.openGoal({ draft: { objective: '纠偏目标', repo: 'web', env: 'uat', scope: ['UC-ORD'], mode: 'loop', chatId: 'chat-1' } })).id
  assert.equal(await engine.handleOperatorCommand(command('不对，因为导出页少了合计行'), config, client), true)
  assert.match(engine.goals.get(id).corrections.map(item => item.text).join('\n'), /导出页少了合计行/)
}))

test('every action the projection advertises is one the engine actually implements', async () => {
  // Cheap drift guard: adding a key to actionsOf() without a goalAction branch shows a button, then 400s on click.
  // Two fixtures because the advertised set differs: no spec table ⇒ bootstrap actions; a spec table ⇒ loop actions.
  const probe = async (engine, goalId, action) => engine.goalAction(goalId, action).then(() => null, item => item)
  const assertKnown = (error, action) => {
    if (error) assert.ok(!/未知动作/.test(String(error.message)), `${action} is advertised but has no branch`)
  }
  await withEngine(async engine => {
    // `openGoal` answers `{id, projection}` — read the projection, not the wrapper.
    const bootstrap = (await engine.openGoal({ draft: { objective: '自举目标', repo: 'web', env: 'uat', scope: ['UC-MISSING'], mode: 'delivery' } })).id
    const view = engine.goalView(engine.goals.get(bootstrap)).projection
    assert.equal(view.phase, 'bootstrap')
    for (const action of ['spec.draft', 'spec.ask', 'spec.nudge']) assert.ok(view.actions.includes(action), action)
    for (const action of view.actions) assertKnown(await probe(engine, bootstrap, action), action)
  }, { specs: false })
  await withEngine(async engine => {
    const loop = (await engine.openGoal({ draft: { objective: '收敛目标', repo: 'web', env: 'uat', scope: ['UC-ORD'], mode: 'loop' } })).id
    const queued = (await engine.openGoal({ draft: { objective: '排队目标', repo: 'web', env: 'uat', scope: ['UC-ORD'], mode: 'loop' } })).id
    const viewOf = id => engine.goalView(engine.goals.get(id)).projection
    assert.equal(viewOf(loop).state, 'active')
    assert.equal(viewOf(queued).state, 'queued')
    // Its repository is held by `loop`, so opening it would 409: no goal.open. §13.5 still lists 改范围 for queued goals,
    // and setRange has no queued guard, so the projection offers the narrowing plus the cancel.
    assert.deepEqual(viewOf(queued).actions, ['goal.range', 'goal.notify', 'goal.cancel', 'goal.delete'])
    assert.equal(viewOf(queued).blockedBy, loop)
    // §13.4 caps the active header at three and §13.5 gives 改范围 its entry only for stopped/queued/blocked: an active
    // loop goal advertises the stop and the correction, not a fourth 改范围 button.
    for (const action of ['goal.stop', 'correction.create']) assert.ok(viewOf(loop).actions.includes(action), action)
    assert.ok(!viewOf(loop).actions.includes('goal.range'), '改范围 belongs to the stopped/queued/blocked sheets')
    for (const action of viewOf(loop).actions) assertKnown(await probe(engine, loop, action), action)
    for (const action of viewOf(queued).actions) assertKnown(await probe(engine, queued, action), action)
  })
})

test('a loop goal stamps the round it is on onto every Ticket it opens', async () => withEngine(async (engine) => {
  const { id } = await engine.openGoal({
    draft: { objective: '把下单流程收敛到可部署', repo: 'web', env: 'uat', scope: ['UC-ORD'] },
  })
  assert.equal(engine.goals.list()[0].round, 1)
  const ticket = await injectTicket({ engine, title: '实现 AC-ORD-001 提交订单', body: '按规格实现', repoId: 'web', goalId: id })
  assert.equal(ticket.goalId, id)
  assert.equal(ticket.round, 1, 'nothing else writes ticket.round, so cutting a Ticket has to carry it')
}))

test('UI-02: goal tasks remain complete beyond the global queue window and retain current run ownership', async () => withEngine(async engine => {
  const { id } = await engine.openGoal({ draft: { objective: '完整任务集合', repo: 'web', scope: ['UC-ORD'] } })
  for (let index = 0; index < 61; index += 1) {
    const key = `tkt_ui_${index}`
    engine.state.tickets[key] = { id: key, goalId: id, title: `AC-ORD-001 task ${index}`,
      status: index === 0 ? 'accepted' : 'queued', runId: index === 0 ? 'run_ui' : undefined,
      workflow: { nodeId: 'review', lifecycleStage: 'review' } }
  }
  engine.state.tickets.foreign = { id: 'foreign', goalId: 'G-OTHER', title: 'foreign', status: 'queued' }
  engine.state.runs.push({ id: 'run_ui', ticketId: 'tkt_ui_0', bot: { id: 'reviewer' },
    startedAt: '2026-12-13T00:00:00Z', candidate: { commit: 'abc1234' } })
  const view = engine.goalsView()
  const goal = view.goals.find(row => row.id === id).projection
  assert.equal(view.queue.length, 50, 'global queue stays a bounded preview')
  assert.equal(goal.tickets.length, 61)
  assert.ok(!goal.tickets.some(row => row.id === 'foreign'))
  const completed = goal.tickets.find(row => row.id === 'tkt_ui_0')
  assert.equal(completed.state, 'accepted')
  assert.equal(completed.bot, 'reviewer')
  assert.equal(completed.runId, 'run_ui')
  assert.equal(completed.candidate, 'abc1234')
  assert.equal(completed.lifecycleStage, 'review')
  assert.deepEqual(completed.acIds, ['AC-ORD-001'])
  assert.ok(goal.participants.some(row => row.bot === 'reviewer'))
}))

test('every §13.5 action still has a handler, and the documented gaps stay documented', async () => {
  const { readFile } = await import('node:fs/promises')
  const engineSource = await readFile(new URL('./engine.js', import.meta.url), 'utf8')
  const routerSource = await readFile(new URL('../../index.js', import.meta.url), 'utf8')
  // goal-level actions the engine switches on
  const goalActions = ['goal.open', 'goal.cancel', 'goal.stop', 'goal.close', 'goal.delete', 'goal.range', 'correction.create',
    'ac.confirm', 'ac.request-evidence', 'spec.ask', 'spec.nudge', 'spec.draft', 'method.init']
  for (const action of goalActions) {
    assert.ok(engineSource.includes(`case '${action}'`), `${action} 在 §13.5 里，但 engine.goalAction 没有分支`)
  }
  // the rest are their own routes, not goalAction cases
  assert.ok(!routerSource.includes("second === 'notes'"))
  const routes = { 'repo.probe': "segments[3] === 'probe'", 'settings.save': "'settings'",
    'queue.build': "'ticket'", 'ticket.stop': "segments[3] === 'stop'" }
  for (const [action, marker] of Object.entries(routes)) {
    assert.ok(routerSource.includes(marker), `${action} 在 §13.5 里，但 index.js 没有对应路由（找 ${marker}）`)
  }
  // `ticket.pause` has no route on purpose: §13.5 is served by `ticket.stop` until the executor grows a pause.
  assert.ok(!routerSource.includes("segments[3] === 'pause'"))
  const plan = await readFile(new URL('../../docs/reference/goal-contract.md', import.meta.url), 'utf8')
  assert.match(plan, /ticket\.pause/, 'the contract must keep saying pause is not implemented, or this guard is stale')
})

test('the projection carries the spec digest the page names as a revision', () => withEngine(async engine => {
  const opened = (await engine.openGoal({ draft: { objective: '规格版本', repo: 'web', env: 'uat', scope: ['UC-ORD'], mode: 'loop' } })).id
  const view = engine.goalView(engine.goals.get(opened)).projection
  assert.match(view.specs.digest, /^[a-f0-9]{64}$/, 'the digest is the probed table hash')
}))

test('the draft card gets a qualification report: how much a person must judge, and what the table covers', async () => {
  await withEngine(async (engine, dir) => {
    await writeFile(join(dir, 'repo/docs/specs/use-cases/UC-Q1.md'), [
      '# UC-Q1 导出', '',
      '## UC-Q1', '',
      '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
      '| --- | --- | --- | --- | --- | --- |',
      '| AC-Q1-001 | 合计行 | 导出 | 打开 | 有合计 | 单测 |',
      '| AC-Q1-002 | 两位小数 | 导出 | 打开 | 两位 | 契约 |',
      '| AC-Q1-003 | 财务确认 | 导出 | 核对 | 通过 | 人工 |',
      '', ].join('\n'))
    const draft = await engine.goalDraft({ objective: '把导出补上合计行', repo: 'web', env: 'uat',
      scope: ['UC-Q1', 'UC-GONE'], mode: 'loop' })
    // (the shared fixture's orders.md is not present in this run, so the table is exactly the three ACs above)
    assert.equal(draft.report.acCount, 3)
    assert.deepEqual(draft.report.byType, { 单测: 1, 契约: 1, 人工: 1 })
    assert.equal(draft.report.manualCount, 1)
    assert.equal(draft.report.scopedManualCount, 1)
    assert.deepEqual(draft.report.ucs, [{ uc: 'UC-Q1', title: '', acCount: 3 }])
    // §13.6: 「会自动触发的合并/部署有哪项列哪项」 — the card states the automation instead of leaving it to the box.
    // This fixture repository accepts on merge, so the card says 合入即算过 and tracks no deploy job.
    assert.deepEqual(draft.auto, { merge: false, acceptance: 'merged', deployTracked: false })
    assert.deepEqual(draft.report.missingUcs, ['UC-GONE'])
  }, { specs: false })
})

test('a no-scope draft on a repo with ACs matches a UC from its wording, or falls back to delivery', () => withEngine(async (engine, dir) => {
  await writeFile(join(dir, 'repo/docs/specs/use-cases/manual.md'), [
    '## UC-MANUAL 人工核对', '',
    '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
    '| --- | --- | --- | --- | --- | --- |',
    '| AC-MAN-001 | 财务确认 | 导出 | 核对 | 通过 | 人工 |', ''].join('\n'))
  const client = fakeClient()
  const config = engine.safeConfig().config
  const raw = text => ({ text, channelId: 'chat-1', channelType: 2, fromUid: 'u1' })
  // No UC/AC and nothing in the titles matches: do not freeze the whole AC table, fall back to a delivery draft.
  assert.equal(await engine.handleOperatorCommand(raw('目标：给导出补合计行'), config, client), true)
  assert.match(client.sent.at(-1)?.content ?? '', /目标草案[\s\S]*规格匹配：未找到足够匹配的 UC，按交付型处理/)
  assert.equal(engine.goals.drafts().length, 1)
  assert.equal(engine.goals.drafts()[0].mode, 'delivery')
  assert.equal(engine.goals.list().length, 0)
  await engine.goals.removeDraft(engine.goals.drafts()[0].key)
  const fallback = await engine.goalDraft({ objective: '漏了范围', repo: 'web' })
  assert.equal(fallback.mode, 'delivery')
  assert.equal(fallback.scopeMatch.hit, 'delivery')
  assert.equal(fallback.acs.length, 0)
  await engine.goals.removeDraft(fallback.key)
  // Narrowed to one machine-checkable AC: the whole table still has its counts, but the manual count is now 0.
  const draft = await engine.goalDraft({ objective: '只做合计行', repo: 'web', env: 'uat',
    scope: [{ uc: 'UC-ORD', acIds: ['AC-ORD-001'] }] })
  assert.equal(draft.report.manualCount, 1)
  assert.equal(draft.report.scopedManualCount, 0)
  assert.doesNotMatch(engine.goalDraftCard(draft), /人工 AC/)
  // With a manual AC in scope the card counts only that scoped manual AC.
  const manual = await engine.goalDraft({ objective: '只做财务确认', repo: 'web', env: 'uat',
    scope: ['UC-MANUAL'] })
  assert.equal(manual.report.scopedManualCount, 1)
  assert.match(engine.goalDraftCard(manual), /人工 AC 1 条/)
}))

test('a no-scope group goal auto-matches its UC and「开」opens with that persisted scope', () => withEngine(async (engine) => {
  const client = fakeClient()
  const config = engine.safeConfig().config
  const raw = text => ({ text, channelId: 'chat-1', channelType: 2, fromUid: 'u1' })
  assert.equal(await engine.handleOperatorCommand(raw('目标：把下单收敛'), config, client), true)
  const card = client.sent.at(-1)?.content ?? ''
  assert.match(card, /范围：UC-ORD 下单 · AC-ORD-001 提交订单，共 1 条 AC/)
  assert.match(card, /规格匹配：按目标描述选出 UC-ORD 下单/)
  assert.doesNotMatch(card, /交付型：不逐条核对 AC/)
  const draft = engine.goals.drafts().find(item => item.key === 'chat-1')
  assert.deepEqual(draft.scope, [{ uc: 'UC-ORD', acIds: [] }])
  assert.equal(draft.mode, 'loop')
  assert.deepEqual(draft.scopeMatch.hits.map(hit => hit.uc), ['UC-ORD'])
  assert.equal(await engine.handleOperatorCommand(raw('开'), config, client), true)
  const goal = engine.goals.list()[0]
  assert.deepEqual(goal.scope, [{ uc: 'UC-ORD', acIds: [] }])
  assert.equal(goal.mode, 'loop')
}))

test('D-09：交付目标 with no UC/AC enters goal-local workflow and drafts goal-specific ACs', () => withEngine(async (engine) => {
  const client = fakeClient()
  const config = engine.safeConfig().config
  const preview = await engine.goalDraft({ objective: '实现 Agent 开放平台（CLI）GL 只读查询能力', repo: 'web', env: 'uat',
    mode: 'delivery', scope: [], chatId: 'preview-chat' })
  assert.equal(preview.acs.length, 0)
  assert.equal(preview.report.manualCount, 0)
  assert.equal(preview.goalLocal, true)
  assert.equal(preview.workflowTemplate, 'change')
  assert.equal(preview.spec.acs.length, 0, 'repo ACs are not carried into the goal-local draft')
  await engine.goals.removeDraft('preview-chat')
  const input = { text: '交付目标：实现 Agent 开放平台（CLI）GL 只读查询能力', channelId: 'chat-1', channelType: 2, fromUid: 'u1' }
  assert.equal(await engine.handleOperatorCommand(input, config, client), true)
  const card = client.sent.at(-1)?.content ?? ''
  assert.match(card, /目标草案/)
  assert.match(card, /范围：交付型，不限定现有 UC\/AC；协调 Agent 生成目标专属验收条件/)
  assert.match(card, /交付型：由协调 Agent 分析需求并生成目标专属验收条件/)
  assert.match(card, /范围内 AC 全部有通过证据/)
  assert.doesNotMatch(card, /人工 AC/)
  const draft = engine.goals.drafts()[0]
  assert.equal(draft.mode, 'delivery')
  assert.equal(draft.scope.length, 0)
  assert.equal(await engine.handleOperatorCommand({ ...input, text: '开' }, config, client), true)
  assert.match(client.sent.at(-1)?.content ?? '', /协调 Agent 正在分析需求并生成目标专属验收条件/)
  const goal = engine.goals.list()[0]
  assert.equal(goal.mode, 'delivery')
  assert.equal(goal.specs.acCount, 0)
  assert.deepEqual(goal.specs.acIds, [])
  assert.equal(goal.specs.goalLocal, true)
  assert.match(goal.workflowRef.planDigest,/^[a-f0-9]{64}$/)
  assert.deepEqual(goal.workflowRef, { template: 'change',templateVersion:1,planDigest:goal.workflowRef.planDigest,contractRevision: 1 })
  const view = engine.goals.project(goal)
  assert.equal(view.specs.acCount, 0)
  assert.equal(view.specs.scopeAcCount, 0)
  assert.equal(view.progress.manualPending.length, 0)
  const row = view.progress.conditions.find(item => item.id === 'all_acs_verified')
  assert.equal(row.state, 'waiting')
  assert.match(row.detail, /目标专属验收条件/)
}, { workflow: true }))

test('a repo with no AC table may still draft with an empty scope (bootstrap)', () => withEngine(async engine => {
  const client = fakeClient()
  const config = engine.safeConfig().config
  const raw = text => ({ text, channelId: 'chat-1', channelType: 2, fromUid: 'u1' })
  assert.equal(await engine.handleOperatorCommand(raw('目标：从零写规格'), config, client), true)
  assert.match(client.sent.at(-1)?.content ?? '', /目标草案/)
  assert.equal(engine.goals.drafts().length, 1)
}, { specs: false }))

test('opening by a draft key that no longer exists says so, instead of complaining about the objective', async () => {
  await withEngine(async (engine) => {
    const error = await engine.openGoal({ draft: { key: 'walk-chat' } }).then(() => null, item => item)
    assert.ok(error, 'an unknown key must fail')
    assert.equal(error.httpStatus, 404)
    assert.match(String(error.message), /草稿不存在：walk-chat/)
  })
})

test('the queue row carries what the cockpit ages each card by', async () => {
  await withEngine(async (engine) => {
    const config = engine.safeConfig().config
    await engine.openGoal({ draft: { objective: '把下单收敛到一个可部署版本', repo: 'web', env: 'uat', mode: 'loop' } })
    const ticket = await injectTicket({ engine, title: '起草用例规格：下单', body: '范围：UC-1', repoId: 'web', fromUid: 'panel', goalId: 'G-000001' })
    engine.state.tickets[ticket.id].updatedAt = 1_800_000_000_000
    const row = engine.goalsView().queue.find(item => item.ticket === ticket.id)
    assert.ok(row, 'the ticket is in the queue')
    assert.equal(row.updatedAt, 1_800_000_000_000)
  })
})

test('a stopped or closed goal takes no drafting Ticket and no group nudge', () => withEngine(async engine => {
  const opened = await engine.openGoal({ draft: { objective: '库存口径', repo: 'web', env: 'uat', mode: 'delivery' } })
  const id = opened.id ?? opened.goal?.id
  await engine.goalAction(id, 'goal.stop')
  for (const action of ['spec.draft', 'spec.ask', 'spec.nudge']) {
    await assert.rejects(() => engine.goalAction(id, action), /已叫停/, action)
  }
  // Resuming lifts the stop, then closing is final: neither reopening a drafting Ticket nor nudging the group is offered.
  await engine.goals.resume(id)
  await engine.goalAction(id, 'goal.close')
  assert.equal(engine.goals.get(id).state, 'done')
  for (const action of ['spec.draft', 'spec.ask', 'spec.nudge']) {
    await assert.rejects(() => engine.goalAction(id, action), /已收口/, action)
  }
}))

test('the draft carries the completion conditions the open will freeze', () => withEngine(async engine => {
  // §13.6: the confirm card must state what done means. The draft record does not compute it, so the endpoint does.
  const withSpec = await engine.goalDraft({ objective: '把下单收敛', repo: 'web', scope: ['UC-ORD'] })
  assert.deepEqual(withSpec.doneWhen.map(item => item.id), ['uat_deployed_ok', 'all_acs_verified'])
  assert.equal(withSpec.doneWhen[1].state, 'waiting')
  const delivery = await engine.goalDraft({ objective: '只交付一版', repo: 'web', mode: 'delivery', scope: ['UC-ORD'] })
  assert.equal(delivery.doneWhen[1].state, 'unknown', 'a delivery goal says the AC condition does not apply')
}))

test('the draft and the opened goal freeze the same MR-ready condition for a change workflow', () => withEngine(async engine => {
  const card = await engine.goalDraft({ objective: '把下单收敛', repo: 'web', scope: ['UC-ORD'] })
  const opened = await engine.openGoal({ draft: { objective: '把下单收敛', repo: 'web', env: 'uat', mode: 'loop' } })
  const expected = { id: 'pr-ready', label: 'GitLab MR 必需检查通过，等待授权合并', state: 'waiting' }
  assert.deepEqual(card.doneWhen[0], expected)
  assert.deepEqual(engine.goals.get(opened.id).doneWhen[0], expected)
  assert.equal(card.doneWhen[0].id, 'pr-ready', 'the card no longer promises a UAT deploy the workflow never runs')
}, { workflow: true }))

test('closing a goal posts the package, not just "archived"', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const goalId = (await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })).id
  await engine.goalAction(goalId, 'goal.close')
  const text = client.sent.map(item => item.content).join('\n')
  // §13.6 群回包: 要求 / 达成 / 证据 all there; a condition that is not met is named as such instead of glossed over.
  assert.match(text, /要求：UC-ORD/)
  // The fixture repo is `acceptance: 'merged'`, so the UAT condition is named by merge — the same label the sheet shows.
  assert.match(text, /达成：MR 合并即验收=/)
  assert.match(text, /证据：.*单测 0\//)
}))

test('the package keeps its 要求 line when the goal never named a use case (§8)', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const goalId = (await engine.openGoal({ draft: { objective: '整张规格都算', repo: 'web', env: 'uat', mode: 'loop',
    chatId: 'chat-1' } })).id
  await engine.goalAction(goalId, 'goal.close')
  const text = client.sent.at(-1)?.content ?? ''
  assert.match(text, /已收口归档/)
  // An empty scope means «the whole table», and the package has to say that instead of dropping the row (it used to).
  assert.match(text, /- 要求：整张规格（范围没写 UC）/)
  assert.match(text, /- 达成：MR 合并即验收=/)
  assert.match(text, /- 证据：.*单测 0\//)
}))

test('the package admits how many failing AC it did not name (§8)', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const goalId = (await engine.openGoal({ draft: { objective: '一堆没过', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })).id
  await engine.goals.atomic(state => {
    const goal = state.goals.find(item => item.id === goalId)
    goal.acResults = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`AC-ORD-00${index + 1}`, 'failed']))
    return goal
  })
  await engine.goalAction(goalId, 'goal.close')
  const text = client.sent.at(-1)?.content ?? ''
  assert.match(text, /未通过 AC-ORD-001、AC-ORD-002、AC-ORD-003、AC-ORD-004、AC-ORD-005、另 3 条/)
}))

test('the stop message lists which Tickets stopped and what each kept', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const goalId = (await engine.openGoal({ draft: { objective: '叫停清单', repo: 'web', env: 'uat', scope: ['UC-ORD'], chatId: 'chat-1' } })).id
  await engine.state.atomic(state => {
    state.tickets = {
      tkt_with_mr: { id: 'tkt_with_mr', goalId, repoId: 'web', status: 'working', title: '带 MR', createdAt: new Date().toISOString(),
        links: { mergeRequest: { iid: 41, webUrl: 'https://gitlab.example.com/mr/41' } } },
      tkt_no_mr: { id: 'tkt_no_mr', goalId, repoId: 'web', status: 'running', title: '没 MR', createdAt: new Date().toISOString() },
    }
  })
  await engine.goalAction(goalId, 'goal.stop')
  const text = client.sent.map(item => item.content).join('\n')
  // §13.6 叫停清单: ids and what stayed behind, not just a count.
  assert.match(text, /- tkt_with_mr（MR !41 保留 https:\/\/gitlab\.example\.com\/mr\/41）/)
  assert.match(text, /- tkt_no_mr（worktree 保留；还没有 PR）/)
}))

test('收到 moves the bootstrap sheet past the group-confirmation step', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const id = (await engine.openGoal({ draft: { objective: '群里确认', repo: 'web', env: 'uat', scope: ['UC-ORD'], chatId: 'chat-1' } })).id
  // §13.6: 收到 acknowledges the card while a goal runs. It wrote an activity line but the projection never said so, so
  // the sheet's second step stayed at 进行中 no matter how many times the group acknowledged.
  assert.equal(engine.goalView(engine.goals.get(id)).projection.ackedAt, null)
  await engine.handleOperatorCommand(command('收到'), engine.readConfig().config, client)
  assert.ok(engine.goalView(engine.goals.get(id)).projection.ackedAt, 'the projection carries the acknowledgment')
}))

test('reaching a hard cap says so in the group once, on the transition (§13.1/§13.8)', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const id = (await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], maxTickets: 1, chatId: 'chat-1' } })).id
  await injectTicket({ engine, title: '实现 AC-ORD-001 提交订单', body: '按规格实现', repoId: 'web', goalId: id })
  const before = client.sent.length
  await engine.goalTick({ force: true })
  const notices = client.sent.slice(before)
  assert.equal(notices.length, 1, 'one message when the goal enters blocked')
  assert.match(notices[0].content, /已停在「等你」/)
  assert.match(notices[0].content, /工单硬上限（1 张）/, 'the message names the cap that was hit')
  assert.match(notices[0].content, /改范围/, 'and the lever that lifts it')
  assert.match(notices[0].content, /收口归档/, 'and the way out')
  // The next tick is not a second transition: the goal was already blocked.
  await engine.goalTick({ force: true })
  assert.equal(client.sent.length, before + 1, 'no repeated notice while it stays blocked')
}))

test('a blocked notice is retried until a send actually reaches the group, then stays quiet', async () => {
  await withEngine(async engine => {
    const config = engine.safeConfig().config
    const sent = []
    let offline = true
    // The notice path reads `engine.client` (not the per-command client), and a failed send must be observable.
    engine.client = {
      async sendText(payload) {
        if (offline) throw new Error('offline')
        sent.push(payload)
      },
    }
    await engine.handleOperatorCommand(command('目标：给导出补合计行'), config, engine.client)
    await engine.handleOperatorCommand(command('开'), config, engine.client)
    const goal = () => engine.goals.list()[0]
    assert.equal(goal().chatId, 'chat-1')
    goal().state = 'blocked'
    goal().blockReason = 'rounds'

    assert.equal(await engine.goalBlockedNotices(), 0, 'an offline client got nothing')
    assert.equal(goal().blockNotifiedAt, undefined, 'and nothing claims the group was told')
    assert.ok(goal().blockNotifyAttemptAt > 0, 'the attempt is recorded so the retry can be throttled')

    // The offline client comes back; only the throttle is in the way, so age it instead of waiting 60s.
    goal().blockNotifyAttemptAt -= 61
    offline = false
    assert.equal(await engine.goalBlockedNotices(), 1)
    assert.ok(goal().blockNotifiedAt > 0, 'a successful send persists the marker')
    assert.equal(sent.length, 1)
    assert.match(sent[0].content, new RegExp(`目标 ${goal().id} 已停在`))

    assert.equal(await engine.goalBlockedNotices(), 0, 'the same block is not announced twice')
    assert.equal(sent.length, 1)
  })
})

test('draft marks which listed ACs the scope freezes, and a merged repo labels the deploy condition honestly', () => withEngine(async engine => {
  // §13.6: the card lists the whole table as material, so each row must say whether this goal actually freezes it.
  const scoped = await engine.goalDraft({ objective: '把下单收敛', repo: 'web', scope: [{ uc: 'UC-ORD', acIds: ['AC-ORD-001'] }] })
  assert.equal(scoped.acs[0].inScope, true, 'the listed AC is inside the frozen range')
  const outside = await engine.goalDraft({ objective: '把下单收敛', repo: 'web', scope: [{ uc: 'UC-ORD', acIds: ['AC-ORD-009'] }] })
  assert.equal(outside.acs[0].inScope, false, 'a row outside the scope is listed as material, not frozen')
  // §5.1: this fixture repo settles on the merge, so the card must not promise a UAT deploy.
  assert.equal(scoped.doneWhen.find(row => row.id === 'uat_deployed_ok')?.label, 'MR 合并即验收')
}))

test('a goal stopped and resumed announces its next block again, even for the same reason', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const id = (await engine.openGoal({ draft: { objective: '停了又开', repo: 'web', env: 'uat', scope: ['UC-ORD'],
    chatId: 'chat-1' } })).id
  const goal = () => engine.goals.get(id)
  goal().state = 'blocked'
  goal().blockReason = 'rounds'
  assert.equal(await engine.goalBlockedNotices(), 1)
  assert.ok(goal().blockNotifiedAt > 0, 'the group was told')
  await engine.goalAction(id, 'goal.stop')
  // `resume` is the store path「开」takes for a stopped goal; it lifts the stop, the block reason stays on the record.
  await engine.goals.resume(id)
  assert.equal(goal().stopped, false)
  assert.equal(goal().blockNotifiedAt, undefined, 'resume ends that chapter, so the next block is news')
  assert.equal(goal().blockNotifiedReason, undefined)
  assert.equal(goal().blockNotifyAttemptAt, undefined)
  const before = client.sent.length
  assert.equal(await engine.goalBlockedNotices(), 1, 'the same block reason is announced again after a resume')
  assert.equal(client.sent.length, before + 1)
}))

test('a goal with no chat is never written to goals.json by the notice throttle', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const id = (await engine.openGoal({ draft: { objective: '没有群的目标', repo: 'web', env: 'uat',
    scope: ['UC-ORD'] } })).id
  const goal = () => engine.goals.get(id)
  assert.equal(goal().chatId, undefined)
  goal().state = 'blocked'
  goal().blockReason = 'rounds'
  assert.equal(await engine.goalBlockedNotices(), 0)
  // Nothing can ever reach a group, so the throttle must not claim an attempt (that rewrote goals.json every 60s).
  assert.equal(goal().blockNotifyAttemptAt, undefined)
  assert.equal(goal().blockNotifiedAt, undefined)
  assert.equal(client.sent.length, 0)
  await engine.goalTick({ force: true })
  assert.equal(goal().blockNotifyAttemptAt, undefined, 'a tick does not write the throttle either')
}))

/** A goal whose ledger says whatever the test wants; deliveryHold only reads the projection. */
function holdEngine(view, goalOverride = {}) {
  const engine = new Engine({ stateDir: tmpdir(), log: () => {}, deps: {} })
  const goal = { id: 'G-000001', workflowRef: { template: 'validation-only', contractRevision: 1 }, ...goalOverride }
  engine.goals = { get: () => goal, refreshWorkflow: async () => view, workflowView: () => view }
  engine.state = { tickets: { tkt_hold: { id: 'tkt_hold', goalId: 'G-000001' } } }
  return engine
}

test('R06：台账不可读或阻塞时交付被挡住，不能把状态未知当成「没有限制」', async () => {
  const unreadable = await holdEngine(null).deliveryHold('tkt_hold')
  assert.match(unreadable.reason, /验证台账不可读/)
  assert.deepEqual(unreadable.reasonI18n, { code: 'engine.delivery-ledger-unreadable', values: { goal: 'G-000001' } })
  const blocked = await holdEngine({ blocked: true, outcome: 'passed', contract: { target: 'abc1234', confirmedAt: 't' } })
    .deliveryHold('tkt_hold')
  assert.match(blocked.reason, /阻塞状态/)
  assert.deepEqual(blocked.reasonI18n, { code: 'engine.delivery-ledger-blocked', values: { goal: 'G-000001' } })
  const unconfirmed = await holdEngine({ blocked: false, outcome: 'passed', counts: { passed: 1, failed: 0, pending: 0 },
    contract: {} }).deliveryHold('tkt_hold')
  assert.match(unconfirmed.reason, /还没有确认被测版本/)
  assert.deepEqual(unconfirmed.reasonI18n, { code: 'engine.delivery-target-unconfirmed',
    values: { goal: 'G-000001' } })
  const unsettled = await holdEngine({ blocked: false, outcome: 'pending', counts: { passed: 1, failed: 2, pending: 3 },
    contract: { target: 'abc1234', confirmedAt: 't' } }).deliveryHold('tkt_hold')
  assert.match(unsettled.reason, /验证还没有收口/)
  assert.deepEqual(unsettled.reasonI18n, { code: 'engine.delivery-unsettled', values: {
    goal: 'G-000001', outcome: 'pending', passed: 1, failed: 2, pending: 3 } })
  // A legacy goal (no workflowRef) is the only case that falls through to the old delivery path.
  const legacy = await holdEngine(null, { workflowRef: null }).deliveryHold('tkt_hold')
  assert.equal(legacy, null)
})

test('R07：通过的目标也不能替另一个候选放行，许可绑定精确候选', async () => {
  const view = { blocked: false, outcome: 'passed', counts: { passed: 2, failed: 0, pending: 0 },
    contract: { target: 'abc1234', confirmedAt: '2026-12-08T00:00:00.000Z' } }
  const mismatch = await holdEngine(view).deliveryHold('tkt_hold', { candidate: { commit: 'def5678', id: 'cand_1', tree: 'tree_1' } })
  assert.match(mismatch.reason, /验证的是 abc1234/)
  assert.match(mismatch.reason, /def5678/)
  assert.deepEqual(mismatch.reasonI18n, { code: 'engine.delivery-candidate-mismatch',
    values: { goal: 'G-000001', verified: 'abc1234', candidate: 'def5678' } })
  const blank = await holdEngine(view).deliveryHold('tkt_hold', { candidate: { tree: 'tree_1' } })
  assert.deepEqual(blank.reasonI18n.values.candidate, '—', 'values 不出现中文兜底字面量')
  // The verified candidate itself is allowed (target may name the commit, the candidate id or its tree).
  for (const match of [{ commit: 'abc1234' }, { id: 'abc1234' }, { tree: 'abc1234' }]) {
    assert.equal(await holdEngine(view).deliveryHold('tkt_hold', { candidate: match }), null)
  }
  assert.equal(await holdEngine(view).deliveryHold('tkt_hold'), null)
})

test('AC-SDLC-022：群里的 AC 判定绑定消息写时的版本，迟到的判定不落到新版本', () => withEngine(async engine => {
  const client = fakeClient()
  engine.client = client
  const config = engine.safeConfig().config
  const opened = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })
  const goal = engine.goals.get(opened.id)
  assert.ok(goal.workflowRef, 'workflow goal')
  await engine.goals.confirmWorkflowTarget(goal, { target: 'aaa1111', actor: { kind: 'human', id: 'u1' } })
  const store = engine.goals.workflowStore(goal)
  const confirms = async () => (await store.listRecords('decision')).records.filter(record => record.decision === 'confirm')
  const firstAt = (await confirms())[0].at
  // 先换版本，再处理一条写于旧版本的消息。
  await engine.goals.confirmWorkflowTarget(engine.goals.get(opened.id), { target: 'bbb2222', actor: { kind: 'human', id: 'u1' } })
  assert.equal(engine.goals.get(opened.id).workflowRef.contractRevision, 2)
  assert.equal(await engine.handleOperatorCommand(command('AC-ORD-001 通过 现场看过', { at: firstAt }), config, client), true)
  assert.match(client.sent.at(-1)?.content ?? '', /契约修订已变/)
  assert.equal((await store.listRecords('verification')).records.length, 0, '迟到的判定没有写进新版本')
  // 同一条判定在当前版本上可以落账，并记录发送者。
  assert.equal(await engine.handleOperatorCommand(command('AC-ORD-001 通过 当前版本看过',
    { at: new Date().toISOString() }), config, client), true)
  const records = (await store.listRecords('verification')).records
  assert.equal(records.length, 1)
  assert.equal(records[0].target, 'bbb2222')
  assert.equal(records[0].verifier.id, 'u1')
  assert.equal(records[0].by.kind, 'octo')
  assert.match(client.sent.at(-1)?.content ?? '', /已记录 AC-ORD-001 通过/)
}, { workflow: true }))

test('token waiver action retired even for workflow goals', () => withEngine(async engine => {
  assert.equal(typeof engine.goals.waiveWorkflowUsage, 'undefined')
}))
test('workflow.reconcile-program 核对未知程序槽位：服务端注入操作者、幂等、冲突与状态守卫', () => withEngine(async (engine, dir) => {
  const opened = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })
  const goal = engine.goals.get(opened.id)
  assert.ok(goal.workflowRef)
  const ledger = await engine.goals.workflowFor(goal)
  const serverActor = { kind: 'local-operator', id: 'local-operator', source: 'panel' }
  await ledger.atomic(state => {
    state.status = 'waiting'
    state.nodes = [{ id: 'deliver', status: 'waiting-external', lastError: { class: 'environment', reason: '结果未知',
      reasonI18n: { code: 'workflow.program-reconcile' } } }]
    return state
  })
  assert.equal((await ledger.reserveProgramSlot({ id: 'program:deliver', nodeId: 'deliver' })).ok, true)
  await ledger.atomic(state => {
    state.budget.reservations.find(entry => entry.id === 'program:deliver').state = 'unknown'
    return state
  })
  // Payload validation and unknown slot are rejected before anything is recorded.
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-program', {
    slotId: 'program:deliver', outcome: 'maybe', reason: '依据' }), error => error.httpStatus === 400)
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-program', {
    slotId: 'program:deliver', outcome: 'released', reason: '   ' }), error => error.httpStatus === 400)
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-program', {
    slotId: 'missing-slot', outcome: 'released', reason: '依据' }), error => error.httpStatus === 404)
  const payload = { slotId: 'program:deliver', outcome: 'released', reason: '已核对：推送前进程退出',
    requestId: 'engine-reconcile-1' }
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-program', {
    ...payload, requestId: 'engine-reconcile-forged', actor: { kind: 'human', id: 'forged-user' },
    source: 'forged-source', channelId: 'forged-channel' }),
  error => error.httpStatus === 409 && error.i18n?.code === 'decision.forged-identity')
  const forgedRows = await engine.goals.staleArchive.list({ goalId: opened.id, requestKey: 'engine-reconcile-forged' })
  assert.ok(forgedRows.some(row => row.reasonCode === 'forged-identity'))
  assert.equal(ledger.ensureLoaded().budget.reservations.find(entry => entry.id === 'program:deliver').state, 'unknown')
  const done = await engine.goalAction(opened.id, 'workflow.reconcile-program', payload)
  assert.equal(done.ok, true)
  assert.equal(done.receipt.replayed, false)
  assert.equal(done.receipt.outcome, 'released')
  assert.equal(done.receipt.slotId, 'program:deliver')
  assert.deepEqual(done.receipt.actor, serverActor, '请求体 actor 不被采信')
  assert.equal(done.record.decision, 'program-slot-reconcile')
  assert.deepEqual(done.record.actor, serverActor)
  assert.equal(done.record.outcome, 'released')
  assert.equal(done.record.slotSnapshot.state, 'unknown')
  assert.equal(done.record.nodeId, 'deliver')
  assert.equal(done.reservation.state, 'released')
  assert.equal(done.reservation.tokens, 0)
  assert.deepEqual(done.reservation.programReconciliation.actor, serverActor)
  assert.equal(done.goal.id, opened.id)
  const node = ledger.ensureLoaded().nodes.find(entry => entry.id === 'deliver')
  assert.equal(node.status, 'pending'); assert.equal(node.lastError, null)
  const view = await engine.readGoalsView()
  const workflow = view.goals.find(item => item.id === opened.id).workflow
  assert.equal(workflow.budget.reservations.find(entry => entry.id === 'program:deliver').state, 'released')
  assert.equal(workflow.nodes.find(entry => entry.id === 'deliver').status, 'pending')
  // Same request replays; different content under the same requestId conflicts; a second decision is refused.
  const replay = await engine.goalAction(opened.id, 'workflow.reconcile-program', payload)
  assert.equal(replay.receipt.replayed, true)
  assert.equal(replay.receipt.recordId, done.receipt.recordId)
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-program', {
    ...payload, reason: '不同依据' }), error => error.httpStatus === 409 && error.i18n?.code === 'goals.program-slot-request-conflict')
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-program', {
    ...payload, requestId: 'engine-reconcile-other' }),
  error => error.httpStatus === 409 && error.i18n?.code === 'goals.program-slot-already-reconciled')
  // reserved slots must settle normally; consumed outcome records the external action happened without usage.
  await ledger.reserveProgramSlot({ id: 'program:other', nodeId: 'pr-ready' })
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-program', {
    slotId: 'program:other', outcome: 'consumed', reason: '依据' }),
  error => error.httpStatus === 409 && error.i18n?.code === 'goals.program-slot-reserved')
  await ledger.atomic(state => {
    state.budget.reservations.find(entry => entry.id === 'program:other').state = 'unknown'
    return state
  })
  const consumed = await engine.goalAction(opened.id, 'workflow.reconcile-program', {
    slotId: 'program:other', outcome: 'consumed', reason: '确认外部动作已发生', requestId: 'engine-reconcile-2' })
  assert.equal(consumed.reservation.state, 'consumed')
  assert.equal(consumed.reservation.usageReported, true)
  assert.equal(consumed.reservation.tokens, 0)
  // A fresh reader sees the immutable decision original and its index.
  const reader = new WorkflowStore({ stateDir: dir, goalId: opened.id })
  await reader.load({ readOnly: true })
  const record = await reader.getRecord(done.receipt.recordId)
  assert.equal(record.kind, 'decision')
  assert.equal(record.decision, 'program-slot-reconcile')
  assert.equal(record.slotId, 'program:deliver')
  assert.equal(record.request.reason, '已核对：推送前进程退出')
  reader.close()
}, { workflow: true }))

test('workflow.reconcile-program 拒绝非工作流目标', () => withEngine(async engine => {
  const client = fakeClient()
  const config = engine.safeConfig().config
  await engine.handleOperatorCommand(command('目标：给导出补合计行'), config, client)
  await engine.handleOperatorCommand(command('开'), config, client)
  const id = engine.goals.list()[0].id
  await assert.rejects(() => engine.goalAction(id, 'workflow.reconcile-program', {
    slotId: 'x', outcome: 'released', reason: 'y' }), error => error.httpStatus === 409 && /不是工作流目标/.test(error.message))
}))

test('workflow.reconcile-run 核对未知 worker 运行预留：服务端注入操作者、投影、幂等、冲突与守卫', () => withEngine(async (engine, dir) => {
  const opened = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })
  const goal = engine.goals.get(opened.id)
  assert.ok(goal.workflowRef)
  const ledger = await engine.goals.workflowFor(goal)
  const serverActor = { kind: 'local-operator', id: 'local-operator', source: 'panel' }
  const bindRun = (ticketId, runId) => {
    engine.state.tickets[ticketId] = { id: ticketId, goalId: opened.id, status: 'closed', runId,
      workflow: { goalId: opened.id, nodeId: 'implement' }, links: {} }
    engine.state.runs.push({ id: runId, ticketId, goalId: opened.id, nodeId: 'implement',
      status: 'closed', exitConfirmed: false })
  }
  const waitingNode = () => ({ id: 'implement', taskRole: 'implement', kind: 'bot', lifecycleStage: 'implement',
    status: 'waiting-external', ticketId: 'tkt-run-1', runId: 'run-1',
    lastError: { class: 'environment', code: 'run-interrupted', reason: '退出未确认：等待核对',
      reasonI18n: { code: 'workflow.ticket-run-interrupted-waiting',
        values: { ticket: 'tkt-run-1', runId: 'run-1', status: 'interrupted' } } } })
  await ledger.atomic(state => {
    state.status = 'waiting'
    state.contract = { ...state.contract, revision: 2, target: 'abc1234' }
    state.nodes = [waitingNode()]
    return state
  })
  assert.equal((await ledger.reserveAttempt({ id: 'run-action-1', nodeId: 'implement', kind: 'worker',
    goalId: opened.id, ticketId: 'tkt-run-1', runId: 'run-1' })).ok, true)
  await ledger.settleAttempt('run-action-1', 'unknown', 30, { goalId: opened.id, nodeId: 'implement',
    ticketId: 'tkt-run-1', runId: 'run-1' })
  bindRun('tkt-run-1', 'run-1')
  // Projection lists unknown worker run reservations with identity, reason and snapshot.
  let view = await engine.readGoalsView()
  let wf = view.goals.find(item => item.id === opened.id).workflow
  assert.equal(wf.unknownRunSlots.length, 1)
  const [slot] = wf.unknownRunSlots
  assert.equal(slot.id, 'run-action-1')
  assert.equal(slot.nodeId, 'implement')
  assert.equal(slot.nodeLabel, 'implement')
  assert.equal(slot.ticketId, 'tkt-run-1')
  assert.equal(slot.runId, 'run-1')
  assert.match(slot.reason, /退出未确认/)
  assert.equal(slot.reasonI18n.code, 'workflow.ticket-run-interrupted-waiting')
  assert.equal(slot.snapshot.state, 'unknown')
  assert.equal(slot.snapshot.tokens, 30)
  assert.equal(slot.snapshot.runId, 'run-1')
  // Payload validation and non-worker slots are rejected before anything is recorded.
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-run', {
    slotId: 'run-action-1', outcome: 'maybe', reason: '依据' }),
  error => error.httpStatus === 400 && error.i18n?.code === 'goals.run-slot-outcome-invalid')
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-run', {
    slotId: 'run-action-1', outcome: 'released', reason: '   ' }),
  error => error.httpStatus === 400 && error.i18n?.code === 'goals.run-slot-reason-required')
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-run', {
    slotId: 'run-action-1', outcome: 'released', reason: 'x'.repeat(501) }),
  error => error.httpStatus === 400 && error.i18n?.code === 'goals.run-slot-reason-too-long')
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-run', {
    slotId: 'missing-slot', outcome: 'released', reason: '依据' }),
  error => error.httpStatus === 404 && error.i18n?.code === 'goals.run-slot-unknown')
  await ledger.reserveProgramSlot({ id: 'program:deliver', nodeId: 'implement' })
  await ledger.atomic(state => {
    state.budget.reservations.find(entry => entry.id === 'program:deliver').state = 'unknown'
    return state
  })
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-run', {
    slotId: 'program:deliver', outcome: 'released', reason: '依据' }),
  error => error.httpStatus === 409 && error.i18n?.code === 'goals.run-slot-not-worker')
  const payload = { slotId: 'run-action-1', outcome: 'released', reason: '已核对：启动前进程退出',
    requestId: 'engine-run-reconcile-1', expectedRevision: 2, expectedTarget: 'abc1234',
    expectedSnapshot: slot.snapshot }
  // Stale revision, target and snapshot are refused without touching the slot.
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-run', {
    ...payload, expectedRevision: 1 }),
  error => error.httpStatus === 409 && error.i18n?.code === 'goals.run-slot-revision-changed')
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-run', {
    ...payload, expectedTarget: 'zzz9999' }),
  error => error.httpStatus === 409 && error.i18n?.code === 'goals.run-slot-target-changed')
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-run', {
    ...payload, expectedSnapshot: { ...slot.snapshot, state: 'reserved' } }),
  error => error.httpStatus === 409 && error.i18n?.code === 'goals.run-slot-changed')
  assert.equal(ledger.ensureLoaded().budget.reservations.find(entry => entry.id === 'run-action-1').state, 'unknown')
  // Success: server actor is injected, record is immutable and indexed, reservation/node/budget settle.
  await assert.rejects(engine.goalAction(opened.id, 'workflow.reconcile-run', { ...payload, requestId: 'early-release' }),
    error => error.httpStatus === 409 && error.i18n?.code === 'goals.run-slot-exit-pending')
  assert.ok((await engine.acknowledgeInterruptedRun('tkt-run-1', { runId: 'run-1',
    reason: '已独立确认退出', by: 'local-operator' })).acknowledgement?.at)
  const done = await engine.goalAction(opened.id, 'workflow.reconcile-run', payload)
  assert.equal(done.ok, true)
  assert.equal(done.receipt.replayed, false)
  assert.equal(done.receipt.outcome, 'released')
  assert.equal(done.receipt.slotId, 'run-action-1')
  assert.equal(done.receipt.nodeId, 'implement')
  assert.equal(done.receipt.ticketId, 'tkt-run-1')
  assert.equal(done.receipt.runId, 'run-1')
  assert.deepEqual(done.receipt.actor, serverActor)
  assert.equal(done.record.decision, 'run-slot-reconcile')
  assert.deepEqual(done.record.actor, serverActor)
  assert.equal(done.record.outcome, 'released')
  assert.equal(done.record.slotId, 'run-action-1')
  assert.equal(done.record.slotSnapshot.state, 'unknown')
  assert.equal(done.record.slotSnapshot.tokens, 30)
  assert.equal(done.record.slotSnapshot.runId, 'run-1')
  assert.equal(done.record.nodeId, 'implement')
  assert.equal(done.record.contractRevision, 2)
  assert.equal(done.record.target, 'abc1234')
  assert.equal(done.reservation.state, 'released')
  assert.equal(done.reservation.tokens, 0)
  assert.equal(done.reservation.runReconciliation.outcome, 'released')
  assert.deepEqual(done.reservation.runReconciliation.actor, serverActor)
  assert.equal(done.reservation.runReconciliation.snapshot.state, 'unknown')
  assert.equal(done.goal.id, opened.id)
  const node = ledger.ensureLoaded().nodes.find(entry => entry.id === 'implement')
  assert.equal(node.status, 'pending'); assert.equal(node.lastError, null)
  assert.equal(ledger.ensureLoaded().status, 'active')
  assert.equal(ledger.ensureLoaded().budget.agentRuns, 0)
  assert.equal(ledger.ensureLoaded().budget.tokens, 0)
  view = await engine.readGoalsView()
  wf = view.goals.find(item => item.id === opened.id).workflow
  assert.equal(wf.unknownRunSlots.some(entry => entry.id === 'run-action-1'), false)
  assert.equal(wf.nodes.find(entry => entry.id === 'implement').status, 'pending')
  // Same request replays; different content under the same requestId conflicts; a second decision is refused.
  const replay = await engine.goalAction(opened.id, 'workflow.reconcile-run', payload)
  assert.equal(replay.receipt.replayed, true)
  assert.equal(replay.receipt.recordId, done.receipt.recordId)
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-run', {
    ...payload, reason: '不同依据' }),
  error => error.httpStatus === 409 && error.i18n?.code === 'goals.run-slot-request-conflict')
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-run', {
    ...payload, requestId: 'engine-run-reconcile-other' }),
  error => error.httpStatus === 409 && error.i18n?.code === 'goals.run-slot-already-reconciled')
  // A fresh reader sees the immutable decision original and its index.
  const reader = new WorkflowStore({ stateDir: dir, goalId: opened.id })
  await reader.load({ readOnly: true })
  const stored = await reader.getRecord(done.receipt.recordId)
  assert.equal(stored.kind, 'decision')
  assert.equal(stored.decision, 'run-slot-reconcile')
  assert.equal(stored.slotId, 'run-action-1')
  assert.equal(stored.request.reason, '已核对：启动前进程退出')
  const ref = reader.ensureLoaded().recordRefs.find(entry => entry.id === done.receipt.recordId)
  assert.ok(ref); assert.equal(ref.digest, recordDigest(stored))
  reader.close()
  // Consumed with missing usage keeps occupant and usage-unknown flag.
  await ledger.atomic(state => {
    state.status = 'waiting'
    state.nodes[0] = { ...waitingNode(), ticketId: 'tkt-run-2', runId: 'run-2' }
    return state
  })
  assert.equal((await ledger.reserveAttempt({ id: 'run-action-2', nodeId: 'implement', kind: 'worker',
    goalId: opened.id, ticketId: 'tkt-run-2', runId: 'run-2' })).ok, true)
  await ledger.settleAttempt('run-action-2', 'unknown', undefined, { goalId: opened.id, nodeId: 'implement',
    ticketId: 'tkt-run-2', runId: 'run-2' })
  bindRun('tkt-run-2', 'run-2')
  assert.ok((await engine.acknowledgeInterruptedRun('tkt-run-2', { runId: 'run-2',
    reason: '已独立确认退出', by: 'local-operator' })).acknowledgement?.at)
  const consumed = await engine.goalAction(opened.id, 'workflow.reconcile-run', {
    slotId: 'run-action-2', outcome: 'consumed', reason: '确认运行已退出',
    requestId: 'engine-run-reconcile-2', expectedRevision: 2, expectedTarget: 'abc1234' })
  assert.equal(consumed.reservation.state, 'consumed')
  assert.equal(consumed.reservation.usageReported, false)
  assert.equal(consumed.reservation.reconciledFrom, 'unknown')
  assert.equal(ledger.ensureLoaded().budget.agentRuns, 1)
  assert.equal(ledger.ensureLoaded().budget.tokens, 0)
  assert.ok(ledger.budgetSummary().unknownUsageAttempts.includes('run-action-2'))
  assert.equal(consumed.workflow.unknownRunSlots.some(entry => entry.id === 'run-action-2'), false)
  // A blocked ledger refuses reconciliation without writing state.
  await ledger.atomic(state => {
    state.status = 'waiting'
    state.nodes[0] = { ...waitingNode(), ticketId: 'tkt-run-3', runId: 'run-3' }
    return state
  })
  assert.equal((await ledger.reserveAttempt({ id: 'run-action-3', nodeId: 'implement', kind: 'worker',
    goalId: opened.id, ticketId: 'tkt-run-3', runId: 'run-3' })).ok, true)
  await ledger.settleAttempt('run-action-3', 'unknown', 5, { goalId: opened.id, nodeId: 'implement',
    ticketId: 'tkt-run-3', runId: 'run-3' })
  bindRun('tkt-run-3', 'run-3')
  await ledger.atomic(state => { state.status = 'blocked'; return state })
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-run', {
    slotId: 'run-action-3', outcome: 'released', reason: '依据' }),
  error => error.httpStatus === 409 && error.i18n?.code === 'goals.run-slot-ledger-blocked')
  assert.equal(ledger.ensureLoaded().budget.reservations.find(entry => entry.id === 'run-action-3').state, 'unknown')
}, { workflow: true }))

test('workflow.reconcile-run released 后改派或显式重试，同 requestId 仍幂等回放既有决定', () => withEngine(async (engine, dir) => {
  const opened = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })
  const goal = engine.goals.get(opened.id)
  const ledger = await engine.goals.workflowFor(goal)
  const bindRun = (ticketId, runId) => {
    engine.state.tickets[ticketId] = { id: ticketId, goalId: opened.id, status: 'closed', runId,
      workflow: { goalId: opened.id, nodeId: 'implement' }, links: {} }
    engine.state.runs.push({ id: runId, ticketId, goalId: opened.id, nodeId: 'implement',
      status: 'closed', exitConfirmed: false })
  }
  const waitingNode = (ticketId, runId) => ({ id: 'implement', taskRole: 'implement', kind: 'bot',
    lifecycleStage: 'implement', status: 'waiting-external', ticketId, runId,
    lastError: { class: 'environment', code: 'run-interrupted', reason: '退出未确认：等待核对',
      reasonI18n: { code: 'workflow.ticket-run-interrupted-waiting' } } })
  await ledger.atomic(state => {
    state.status = 'waiting'
    state.contract = { ...state.contract, revision: 2, target: 'abc1234' }
    state.nodes = [waitingNode('tkt-replay-1', 'run-replay-1')]
    return state
  })
  assert.equal((await ledger.reserveAttempt({ id: 'run-replay-slot', nodeId: 'implement', kind: 'worker',
    goalId: opened.id, ticketId: 'tkt-replay-1', runId: 'run-replay-1' })).ok, true)
  await ledger.settleAttempt('run-replay-slot', 'unknown', 7, { goalId: opened.id, nodeId: 'implement',
    ticketId: 'tkt-replay-1', runId: 'run-replay-1' })
  bindRun('tkt-replay-1', 'run-replay-1')
  assert.ok((await engine.acknowledgeInterruptedRun('tkt-replay-1', { runId: 'run-replay-1',
    reason: '已独立确认退出', by: 'local-operator' })).acknowledgement?.at)
  const payload = { slotId: 'run-replay-slot', outcome: 'released', reason: '确认未启动',
    requestId: 'engine-run-replay-1', expectedRevision: 2, expectedTarget: 'abc1234' }
  const done = await engine.goalAction(opened.id, 'workflow.reconcile-run', payload)
  assert.equal(done.receipt.replayed, false)
  assert.equal(done.receipt.outcome, 'released')
  assert.equal(done.reservation.state, 'released')
  assert.equal(ledger.ensureLoaded().budget.agentRuns, 0)
  // Next tick reassigns the node to a fresh attempt (new ticket/run) that no longer matches the released slot.
  await ledger.atomic(state => {
    state.status = 'waiting'
    state.nodes = [waitingNode('tkt-replay-2', 'run-replay-2')]
    return state
  })
  bindRun('tkt-replay-2', 'run-replay-2')
  const replayReassigned = await engine.goalAction(opened.id, 'workflow.reconcile-run', payload)
  assert.equal(replayReassigned.receipt.replayed, true)
  assert.equal(replayReassigned.receipt.recordId, done.receipt.recordId)
  assert.equal(replayReassigned.receipt.nodeId, 'implement')
  assert.equal(replayReassigned.receipt.ticketId, 'tkt-replay-1')
  assert.equal(replayReassigned.receipt.runId, 'run-replay-1')
  assert.equal(replayReassigned.reservation.state, 'released')
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-run', {
    ...payload, reason: '不同依据' }),
  error => error.httpStatus === 409 && error.i18n?.code === 'goals.run-slot-request-conflict')
  // An explicit retry re-arms the same slot key, clearing runReconciliation while the immutable record remains.
  const rearmed = await ledger.reserveAttempt({ id: 'run-replay-slot', nodeId: 'implement', kind: 'worker',
    goalId: opened.id })
  assert.equal(rearmed.ok, true)
  assert.equal(rearmed.rearmed, true)
  const current = ledger.ensureLoaded().budget.reservations.find(entry => entry.id === 'run-replay-slot')
  assert.equal(current.state, 'reserved')
  assert.equal(current.runReconciliation, undefined)
  const replayRearmed = await engine.goalAction(opened.id, 'workflow.reconcile-run', payload)
  assert.equal(replayRearmed.receipt.replayed, true)
  assert.equal(replayRearmed.receipt.recordId, done.receipt.recordId)
  assert.equal(replayRearmed.receipt.runId, 'run-replay-1')
  assert.equal(replayRearmed.reservation.state, 'reserved')
  const stored = await ledger.getRecord(done.receipt.recordId)
  assert.equal(stored.request.outcome, 'released')
  assert.equal(stored.request.reason, '确认未启动')
  // A new decision still refuses the reserved slot.
  await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-run', {
    ...payload, requestId: 'engine-run-replay-2' }),
  error => error.httpStatus === 409)
}, { workflow: true }))

test('workflow.reconcile-run 记录原件后崩溃可凭同一 requestId 补结算，原件不可覆盖', () => withEngine(async (engine, dir) => {
  const opened = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })
  const goal = engine.goals.get(opened.id)
  const ledger = await engine.goals.workflowFor(goal)
  const serverActor = { kind: 'local-operator', id: 'local-operator', source: 'panel' }
  await ledger.atomic(state => {
    state.status = 'waiting'
    state.contract = { ...state.contract, revision: 2, target: 'abc1234' }
    state.nodes = [{ id: 'implement', taskRole: 'implement', kind: 'bot', lifecycleStage: 'implement',
      status: 'waiting-external', ticketId: 'tkt-crash-1', runId: 'run-crash-1',
      lastError: { class: 'environment', code: 'run-interrupted', reason: '退出未确认：等待核对',
        reasonI18n: { code: 'workflow.ticket-run-interrupted-waiting' } } }]
    return state
  })
  assert.equal((await ledger.reserveAttempt({ id: 'run-crash-action', nodeId: 'implement', kind: 'worker',
    goalId: opened.id, ticketId: 'tkt-crash-1', runId: 'run-crash-1' })).ok, true)
  await ledger.settleAttempt('run-crash-action', 'unknown', 12, { goalId: opened.id, nodeId: 'implement',
    ticketId: 'tkt-crash-1', runId: 'run-crash-1' })
  const view = await engine.readGoalsView()
  const slot = view.goals.find(item => item.id === opened.id).workflow.unknownRunSlots[0]
  const requestId = 'engine-run-crash-1'
  const decisionId = `runreconcile-${createHash('sha256').update(requestId).digest('hex').slice(0, 32)}`
  const reason = '确认运行已退出，核对补结算'
  const request = { slotId: 'run-crash-action', outcome: 'consumed', reason, actor: serverActor }
  engine.state.tickets['tkt-crash-1'] = { id: 'tkt-crash-1', goalId: opened.id, status: 'closed',
    runId: 'run-crash-1', workflow: { goalId: opened.id, nodeId: 'implement' }, links: {} }
  engine.state.runs.push({ id: 'run-crash-1', ticketId: 'tkt-crash-1', goalId: opened.id, nodeId: 'implement',
    status: 'closed', exitConfirmed: false })
  assert.ok((await engine.acknowledgeInterruptedRun('tkt-crash-1', { runId: 'run-crash-1',
    reason: '已独立确认退出', by: 'local-operator' })).acknowledgement?.at)
  await ledger.appendRecord({
    id: decisionId, kind: 'decision', decision: 'run-slot-reconcile', slotId: 'run-crash-action',
    outcome: 'consumed', nodeId: 'implement', ticketId: 'tkt-crash-1', runId: 'run-crash-1',
    actor: serverActor, at: '2026-01-01T00:00:00.000Z', reason, contractRevision: 2, target: 'abc1234',
    request, slotSnapshot: slot.snapshot,
  })
  const done = await engine.goalAction(opened.id, 'workflow.reconcile-run', {
    slotId: 'run-crash-action', outcome: 'consumed', reason, requestId,
    expectedRevision: 2, expectedTarget: 'abc1234' })
  assert.equal(done.receipt.recordId, decisionId)
  assert.equal(done.receipt.replayed, false)
  assert.equal(done.reservation.state, 'consumed')
  assert.equal(done.reservation.runReconciliation.decisionRef, decisionId)
  assert.equal(done.reservation.runReconciliation.snapshot.tokens, 12)
  assert.equal(ledger.ensureLoaded().nodes[0].status, 'pending')
  const reader = new WorkflowStore({ stateDir: dir, goalId: opened.id })
  await reader.load({ readOnly: true })
  const original = await reader.getRecord(decisionId)
  assert.equal(original.at, '2026-01-01T00:00:00.000Z')
  assert.equal(original.request.outcome, 'consumed')
  reader.close()
  const replay = await engine.goalAction(opened.id, 'workflow.reconcile-run', {
    slotId: 'run-crash-action', outcome: 'consumed', reason, requestId,
    expectedRevision: 2, expectedTarget: 'abc1234' })
  assert.equal(replay.receipt.replayed, true)
  assert.equal(replay.receipt.recordId, decisionId)
}, { workflow: true }))

test('workflow.reconcile-run 校验节点、工单、Run 归属绑定：错配槽位拒绝且不落记录、不改状态', () => withEngine(async (engine, dir) => {
  const opened = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })
  const goal = engine.goals.get(opened.id)
  const ledger = await engine.goals.workflowFor(goal)
  await ledger.atomic(state => {
    state.status = 'waiting'
    state.contract = { ...state.contract, revision: 2, target: 'abc1234' }
    state.nodes = [{ id: 'implement', taskRole: 'implement', kind: 'bot', lifecycleStage: 'implement',
      status: 'waiting-external', ticketId: 'tkt-own', runId: 'run-own',
      lastError: { class: 'environment', code: 'run-interrupted', reason: '退出未确认：等待核对',
        reasonI18n: { code: 'workflow.ticket-run-interrupted-waiting' } } }]
    return state
  })
  const ticket = { id: 'tkt-own', goalId: opened.id, status: 'closed', runId: 'run-own',
    workflow: { goalId: opened.id, nodeId: 'implement' }, links: {} }
  const run = { id: 'run-own', ticketId: 'tkt-own', goalId: opened.id, nodeId: 'implement',
    status: 'closed', exitConfirmed: false, worker: { usage: { total_tokens: 10 } } }
  engine.state.tickets['tkt-own'] = ticket
  engine.state.runs.push(run)
  assert.equal((await ledger.reserveAttempt({ id: 'owned-slot', nodeId: 'implement', kind: 'worker',
    goalId: opened.id, ticketId: 'tkt-own', runId: 'run-own' })).ok, true)
  await ledger.settleAttempt('owned-slot', 'unknown', 10, { goalId: opened.id, nodeId: 'implement',
    ticketId: 'tkt-own', runId: 'run-own' })
  const base = { slotId: 'owned-slot', outcome: 'released', reason: '核对越权槽位', expectedRevision: 2,
    expectedTarget: 'abc1234' }
  const reject = async requestId => {
    const decisionId = `runreconcile-${createHash('sha256').update(requestId).digest('hex').slice(0, 32)}`
    await assert.rejects(() => engine.goalAction(opened.id, 'workflow.reconcile-run', { ...base, requestId }),
      error => error.httpStatus === 409 && error.i18n?.code === 'goals.run-slot-owner-mismatch')
    const current = ledger.ensureLoaded()
    assert.equal(current.budget.reservations.find(entry => entry.id === 'owned-slot').state, 'unknown')
    assert.equal(current.nodes.find(entry => entry.id === 'implement').status, 'waiting-external')
    assert.equal(current.recordRefs.some(entry => entry.id === decisionId), false)
    assert.equal(await ledger.getRecord(decisionId), undefined)
  }
  // Ticket belongs to another goal.
  ticket.goalId = 'G-OTHER'
  await reject('own-foreign-ticket-goal')
  ticket.goalId = opened.id
  // Ticket is bound to another node.
  ticket.workflow = { goalId: opened.id, nodeId: 'review' }
  await reject('own-ticket-node')
  ticket.workflow = { goalId: opened.id, nodeId: 'implement' }
  // Run belongs to another ticket.
  run.ticketId = 'tkt-other'
  await reject('own-run-ticket')
  run.ticketId = 'tkt-own'
  // Ticket references another run than the reservation.
  ticket.runId = 'run-other'
  await reject('own-ticket-run')
  ticket.runId = 'run-own'
  // Ticket is missing from engine state.
  delete engine.state.tickets['tkt-own']
  await reject('own-missing-ticket')
  engine.state.tickets['tkt-own'] = ticket
  // Run is missing from engine state.
  engine.state.state.runs = engine.state.runs.filter(entry => entry.id !== 'run-own')
  await reject('own-missing-run')
  engine.state.runs.push(run)
  // Node on the ledger points at another ticket.
  await ledger.atomic(state => { state.nodes[0].ticketId = 'tkt-other'; return state })
  await reject('own-node-ticket')
  await ledger.atomic(state => { state.nodes[0].ticketId = 'tkt-own'; return state })
  // Intention binding disagrees with the reservation.
  await ledger.atomic(state => {
    state.intentions = [{ key: 'owned-slot', nodeId: 'implement', ticketId: 'tkt-other', status: 'failed' }]
    return state
  })
  await reject('own-intention-ticket')
}, { workflow: true }))

test('workflow.reconcile-run 拒绝非工作流目标', () => withEngine(async engine => {
  const client = fakeClient()
  const config = engine.safeConfig().config
  await engine.handleOperatorCommand(command('目标：给导出补合计行'), config, client)
  await engine.handleOperatorCommand(command('开'), config, client)
  const id = engine.goals.list()[0].id
  await assert.rejects(() => engine.goalAction(id, 'workflow.reconcile-run', {
    slotId: 'x', outcome: 'released', reason: 'y' }),
  error => error.httpStatus === 409 && /不是工作流目标/.test(error.message))
}))

test('AC-UI-AC-EVIDENCE-01/02：ac.request-evidence 由服务端注入操作者、幂等并刷新目标投影', () => withEngine(async engine => {
  const opened = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })
  const goal = engine.goals.get(opened.id)
  await engine.goalAction(opened.id, 'workflow.confirm', { target: 'abc1234' })
  const before = (await engine.readGoalsView()).goals.find(item => item.id === opened.id)
  const workflow = before.workflow
  const beforeAcs = workflow.acs.map(ac => ({ id: ac.id, state: ac.state, validity: ac.validity, reason: ac.reason }))
  const serverActor = { kind: 'local-operator', id: 'local-operator', source: 'panel' }
  const payload = { acId: 'AC-ORD-001', note: ' 请补单测日志 ', expectedRevision: workflow.contract.revision,
    expectedTarget: workflow.contract.target, requestId: 'engine-evidence-1' }
  await assert.rejects(() => engine.goalAction(opened.id, 'ac.request-evidence', {
    ...payload, requestId: 'engine-evidence-forged', actor: { kind: 'human', id: 'forged-user' } }),
  error => error.httpStatus === 409 && error.i18n?.code === 'decision.forged-identity')
  const first = await engine.goalAction(opened.id, 'ac.request-evidence', payload)
  assert.equal(first.ok, true)
  assert.equal(first.receipt.kind, 'evidence-request')
  assert.equal(first.receipt.replayed, false)
  assert.equal(first.receipt.goalId, opened.id)
  assert.equal(first.receipt.acId, 'AC-ORD-001')
  assert.equal(first.receipt.note, '请补单测日志')
  assert.equal(first.receipt.contractRevision, workflow.contract.revision)
  assert.equal(first.receipt.target, workflow.contract.target)
  assert.deepEqual(first.receipt.actor, serverActor, '请求体 actor 不被采信')
  const stored = await (await engine.goals.workflowFor(goal)).listRecords('evidence-request')
  assert.equal(stored.records.length, 1)
  assert.deepEqual(stored.records[0].actor, serverActor)
  assert.equal(stored.records[0].id, first.receipt.id)
  const after = await engine.readGoalsView()
  const projected = after.goals.find(item => item.id === opened.id)
  assert.equal(projected.workflow.acs.find(ac => ac.id === 'AC-ORD-001').evidenceRequest.id, first.receipt.id)
  assert.equal(projected.workflow.acs.find(ac => ac.id === 'AC-ORD-001').evidenceRequest.note, '请补单测日志')
  assert.deepEqual(projected.workflow.acs.map(ac => ({ id: ac.id, state: ac.state, validity: ac.validity, reason: ac.reason })),
    beforeAcs, '补证请求不改变 AC 判定')
  assert.equal(projected.workflow.outcome, workflow.outcome)
  assert.equal(projected.workflow.acceptanceDigest, workflow.acceptanceDigest)
  const replay = await engine.goalAction(opened.id, 'ac.request-evidence', payload)
  assert.equal(replay.receipt.replayed, true)
  assert.equal(replay.receipt.id, first.receipt.id)
  assert.equal((await (await engine.goals.workflowFor(goal)).listRecords('evidence-request')).records.length, 1)
  await assert.rejects(() => engine.goalAction(opened.id, 'ac.request-evidence', { ...payload, note: '换一条' }),
    error => error.httpStatus === 409)
  await assert.rejects(() => engine.goalAction(opened.id, 'ac.request-evidence', {
    ...payload, requestId: 'engine-evidence-stale', expectedRevision: workflow.contract.revision - 1 }),
  error => error.httpStatus === 409 && /契约修订已变/.test(error.message))
}, { workflow: true }))

test('goal auto-advance releases a goal ticket gate when autoRun is on, bounded', () => withEngine(async engine => {
  const opened = await engine.openGoal({ draft: { objective: '自动推进闸门', repo: 'web', env: 'uat', mode: 'delivery',
    scope: ['UC-ORD'] } })
  const ticket = await injectTicket({ engine, title: '实现', body: '改一下', repoId: 'web', fromUid: 'panel', goalId: opened.id })
  await engine.state.atomic(doc => {
    doc.tickets[ticket.id].status = 'gate-blocked'
    doc.tickets[ticket.id].pendingGate = { name: 'frontend', exitCode: 1, timedOut: false }
  })
  const calls = []
  engine.deps.resumeTicket = async args => { calls.push(args); return { ticket: engine.state.tickets[args.ticketId] } }
  await engine.autoAdvanceGoalTickets()
  await engine.advanceQueue
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'release')
  assert.match(calls[0].note, /自动推进/)
  assert.equal(engine.state.tickets[ticket.id].autoAdvance.gateReleases, 1)
  // A Ticket that stays gate-blocked is retried only up to the bounded budget, then parks for a person again.
  await engine.autoAdvanceGoalTickets()
  await engine.advanceQueue
  await engine.autoAdvanceGoalTickets()
  await engine.advanceQueue
  assert.equal(calls.length, 2)
}, { specs: false, executor: { enabled: true, autoRun: true, allowPush: true } }))

test('goal auto-advance restarts a CI-failed goal ticket as a bounded repair run', () => withEngine(async engine => {
  const opened = await engine.openGoal({ draft: { objective: '自动推进 CI', repo: 'web', env: 'uat', mode: 'delivery',
    scope: ['UC-ORD'] } })
  const ticket = await injectTicket({ engine, title: '实现', body: '改一下', repoId: 'web', fromUid: 'panel', goalId: opened.id })
  await engine.state.atomic(doc => {
    Object.assign(doc.tickets[ticket.id], { status: 'ci-failed' })
    doc.tickets[ticket.id].links = { ...(doc.tickets[ticket.id].links ?? {}), commit: 'abc123',
      pipeline: { id: 1, status: 'failed', failed: ['test (22)'], webUrl: 'https://gitlab.example/p/1' } }
  })
  const runs = []
  engine.deps.executeTicket = async args => { runs.push(args); return { status: 'ci-pending' } }
  await engine.autoAdvanceGoalTickets()
  await engine.advanceQueue
  assert.equal(runs.length, 1)
  assert.equal(runs[0].trigger, 'revise')
  assert.match(engine.state.tickets[ticket.id].revisions.at(-1).text, /CI 失败（test \(22\)）/)
  assert.equal(engine.state.tickets[ticket.id].autoAdvance.ciRepair.attempts, 1)
  await engine.autoAdvanceGoalTickets()
  await engine.advanceQueue
  await engine.autoAdvanceGoalTickets()
  await engine.advanceQueue
  assert.equal(runs.length, 2)
}, { specs: false, executor: { enabled: true, autoRun: true, allowPush: true } }))

test('goal auto-advance accepts a delivered goal ticket instead of waiting for a click', () => withEngine(async engine => {
  const opened = await engine.openGoal({ draft: { objective: '自动推进验收', repo: 'web', env: 'uat', mode: 'delivery',
    scope: ['UC-ORD'] } })
  const ticket = await injectTicket({ engine, title: '实现', body: '改一下', repoId: 'web', fromUid: 'panel', goalId: opened.id })
  await engine.state.atomic(doc => { doc.tickets[ticket.id].status = 'deployed' })
  const calls = []
  engine.acceptTicket = async args => { calls.push(args); return { ticket: engine.state.tickets[args.ticketId] } }
  await engine.autoAdvanceGoalTickets()
  await engine.advanceQueue
  assert.equal(calls.length, 1)
  assert.equal(calls[0].ok, true)
  assert.match(calls[0].note, /自动推进/)
}, { specs: false, verifyMode: 'web-uat', acceptance: 'deployed', executor: { enabled: true, autoRun: true } }))

test('goal auto-advance unfreezes a parked automatic verification for a goal ticket', () => withEngine(async engine => {
  const opened = await engine.openGoal({ draft: { objective: '自动推进核对', repo: 'web', env: 'uat', mode: 'delivery',
    scope: ['UC-ORD'] } })
  const ticket = await injectTicket({ engine, title: '实现', body: '改一下', repoId: 'web', fromUid: 'panel', goalId: opened.id })
  await engine.state.atomic(doc => {
    Object.assign(doc.tickets[ticket.id], { status: 'ci-pending' })
    doc.tickets[ticket.id].links = { ...(doc.tickets[ticket.id].links ?? {}), commit: 'abc123',
      mergeRequest: { iid: 7, headSha: 'abc123' },
      autoVerify: { headSha: 'abc123', count: 3, lastAt: new Date().toISOString(), lastSkipReason: 'auto-verify-limit' } }
  })
  const ci = [], verify = []
  engine.deps.refreshTicketCi = async args => { ci.push(args); return { status: 'ci-pending' } }
  engine.deps.verifyTicket = async args => { verify.push(args); return { status: 'deployed' } }
  await engine.autoAdvanceGoalTickets()
  await engine.advanceQueue
  assert.deepEqual(ci.map(args => args.ticketId), [ticket.id])
  assert.deepEqual(verify.map(args => args.ticketId), [ticket.id])
  assert.equal(engine.state.tickets[ticket.id].links.autoVerify.lastSkipReason, undefined)
  assert.equal(engine.state.tickets[ticket.id].links.autoVerify.count, 0)
  // Throttled: a second immediate tick does not hammer the platform again.
  await engine.autoAdvanceGoalTickets()
  await engine.advanceQueue
  assert.equal(ci.length, 1)
}, { specs: false, verifyMode: 'web-uat', acceptance: 'deployed', executor: { enabled: true, autoRun: true } }))

const d10Objective = '修复工作流轮次上限与重试逻辑（D-03/D-04）。解决目标轮次上限与工作流台账不同步、轮次耗尽后重复重试仍消耗工单配额的问题。支持在仓库上限内授权调整轮次并记录审计，保留合法的验证重试能力。由协调 Agent 自主组队、调查根因、制定验收条件，开展协同开发、独立复核和反例测试，补齐 changelog.d，必要时重建 client，走 PR 合入 develop。保留协作及验收证据。'

test('D-10: weak overlap in a long group goal opens a goal-local workflow, without repository ACs', () => withEngine(async (engine, dir) => {
  await writeFile(join(dir, 'repo/docs/specs/use-cases/verify.md'), [
    '## UC-METHOD-VERIFY 验证台账收紧与自主边界', '',
    '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
    '| --- | --- | --- | --- | --- | --- |',
    '| AC-METHOD-VERIFY-01 | 收紧 | 检查 | 核对 | 通过 | 人工 |', ''].join('\n'))
  const client = fakeClient()
  const send = text => engine.handleOperatorCommand({ text, channelId: 'chat-1', channelType: 2, fromUid: 'u1' },
    engine.safeConfig().config, client)
  await send('目标：' + d10Objective)
  const card = client.sent.at(-1).content
  assert.match(card, /协调 Agent 生成目标专属验收条件/)
  assert.match(card, /目标：UC-/)
  assert.doesNotMatch(card, /UC-METHOD-VERIFY|AC-METHOD-VERIFY/)
  await send('开')
  const [goal] = engine.goals.list()
  assert.equal(goal.specs.goalLocal, true)
  assert.equal(goal.workflowRef.template, 'change')
  assert.deepEqual(goal.scope, [])
  assert.deepEqual(goal.specs.acIds, [])
  assert.equal(goal.objective, d10Objective)
}, { workflow: true }))

test('D-10: explicit multi-part IDs bypass inference and delivery can replace a matched group draft', () => withEngine(async engine => {
  assert.deepEqual(engine.scopeFromText('UC-METHOD-VERIFY，AC-METHOD-VERIFY-01'), [
    { uc: 'UC-METHOD-VERIFY', acIds: ['AC-METHOD-VERIFY-01'] },
  ])
  const client = fakeClient()
  const send = text => engine.handleOperatorCommand({ text, channelId: 'chat-1', channelType: 2, fromUid: 'u1' },
    engine.safeConfig().config, client)
  await send('目标：把下单收敛')
  assert.match(client.sent.at(-1).content, /交付目标：/)
  await send('交付目标：把下单收敛')
  await send('开')
  const [goal] = engine.goals.list()
  assert.equal(goal.specs.goalLocal, true)
  assert.deepEqual(goal.scope, [])
}, { workflow: true }))

test('terminal workflow tick and cached cockpit poll reuse the authoritative snapshot', () => withEngine(async engine => {
  const opened = await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })
  await engine.readGoalsView()
  await engine.goals.atomic(state => {
    const goal = state.goals.find(item => item.id === opened.id)
    goal.state = 'done'
    return state
  })
  let snapshots = 0
  const original = engine.goals.workflowValidationSnapshot.bind(engine.goals)
  engine.goals.workflowValidationSnapshot = async (...args) => { snapshots++; return original(...args) }
  await engine.goalTick({ force: true })
  assert.equal(snapshots, 0, 'a terminal goal with a fresh snapshot is not re-read on every tick')
  await engine.readGoalsView({ cached: true })
  assert.equal(snapshots, 0, 'a cached cockpit poll does not re-read the ledger')
  engine.goals.workflowSnapshots.delete(opened.id)
  await engine.readGoalsView({ cached: true })
  assert.equal(snapshots, 1, 'a missing snapshot is still loaded on the cached path')
  await engine.readGoalsView()
  assert.equal(snapshots, 2, 'the default read view stays authoritative')
}, { workflow: true }))

test('D-06：goal.stop 收口全部非终态工单，队列投影不显示已停止目标的工单，resume 不复活旧工单', () => withEngine(async engine => {
  const goalId = (await engine.openGoal({ draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })).id
  const at = new Date().toISOString()
  await engine.state.atomic(state => {
    state.tickets = {
      tkt_q: { id: 'tkt_q', goalId, repoId: 'web', status: 'queued', title: '等', createdAt: at },
      tkt_r: { id: 'tkt_r', goalId, repoId: 'web', status: 'ready', title: '就绪', createdAt: at,
        links: { worktree: '/tmp/keep', branch: 'feature/keep', mergeRequest: { iid: 7 } } },
      tkt_p: { id: 'tkt_p', goalId, repoId: 'web', status: 'preparing', title: '备', createdAt: at },
      tkt_g: { id: 'tkt_g', goalId, repoId: 'web', status: 'gate-blocked', title: '闸门', createdAt: at },
      tkt_a: { id: 'tkt_a', goalId, repoId: 'web', status: 'awaiting-answer', title: '等答', runId: 'run_ask',
        pendingQuestion: { id: 'q1' }, createdAt: at },
      tkt_h: { id: 'tkt_h', goalId, repoId: 'web', status: 'workflow-held', title: '冻结', createdAt: at,
        workflow: { goalId, nodeId: 'implement' }, workflowHold: { candidate: { commit: 'a'.repeat(40) } } },
      tkt_done: { id: 'tkt_done', goalId, repoId: 'web', status: 'deployed', title: '已上线', createdAt: at },
      tkt_fail: { id: 'tkt_fail', goalId, repoId: 'web', status: 'failed', title: '失败', createdAt: at },
    }
  })
  await engine.operations.save({ id: 'run_ask', ticketId: 'tkt_a', status: 'waiting_for_human', startedAt: at })
  const stopped = await engine.goalAction(goalId, 'goal.stop')
  assert.deepEqual([...stopped.stoppedTickets].sort(),
    ['tkt_q', 'tkt_r', 'tkt_p', 'tkt_g', 'tkt_a', 'tkt_h'].sort())
  for (const id of ['tkt_q', 'tkt_r', 'tkt_p', 'tkt_g', 'tkt_a']) {
    const ticket = engine.state.tickets[id]
    assert.equal(ticket.status, 'stopped', id)
    assert.equal(ticket.stop?.mode, 'goal-stopped', id)
    assert.ok(ticket.stop?.confirmedAt, id)
  }
  assert.equal(engine.state.tickets.tkt_r.links.branch, 'feature/keep', 'worktree/PR links preserved')
  assert.equal(engine.state.tickets.tkt_r.links.mergeRequest.iid, 7)
  assert.equal(engine.state.tickets.tkt_h.status, 'superseded')
  assert.equal(engine.state.tickets.tkt_done.status, 'deployed')
  assert.equal(engine.state.tickets.tkt_fail.status, 'failed')
  assert.equal(engine.operations.get('run_ask').status, 'failed')
  assert.equal(engine.operations.get('run_ask').stopReason, 'abandoned')
  // 队列投影不显示已停止目标的任何工单（包括投影前残留的非终态行）。
  await engine.state.atomic(state => { state.tickets.tkt_left = { id: 'tkt_left', goalId, status: 'ready', title: '遗留' } })
  const view = engine.goalsView()
  assert.ok(!view.queue.some(row => ['tkt_q', 'tkt_r', 'tkt_p', 'tkt_g', 'tkt_a', 'tkt_h', 'tkt_left'].includes(row.ticket)))
  // 恢复目标不复活旧工单。
  await engine.goalAction(goalId, 'goal.resume')
  assert.equal(engine.state.tickets.tkt_q.status, 'stopped')
  assert.equal(engine.state.tickets.tkt_r.status, 'stopped')
  // 恢复后再次叫停只收口遗留的 ready 工单；已 stopped 的旧工单保持原样（幂等）。
  const again = await engine.goalAction(goalId, 'goal.stop')
  assert.deepEqual(again.stoppedTickets, ['tkt_left'])
  assert.equal(engine.state.tickets.tkt_left.status, 'stopped')
}))

test('D-06：启动时幂等收口存量 stopped 目标遗留的 ready/workflow-held 工单', () => withEngine(async (engine, dir) => {
  const goal = await engine.openGoal({ draft: { objective: '遗留停止', repo: 'web', chatId: 'chat-1' } })
  await engine.state.atomic(state => {
    state.tickets = {
      tkt_ready: { id: 'tkt_ready', goalId: goal.id, status: 'ready', title: '遗留就绪', links: { branch: 'feature/x' } },
      tkt_held: { id: 'tkt_held', goalId: goal.id, status: 'workflow-held', title: '冻结',
        workflow: { goalId: goal.id }, links: {} },
    }
  })
  await engine.goals.stop(goal.id)
  engine.stop()
  const restarted = new Engine({ stateDir: dir, log: () => {}, deps: {} })
  await restarted.load()
  assert.equal(restarted.state.tickets.tkt_ready.status, 'stopped')
  assert.ok(restarted.state.tickets.tkt_ready.stop?.confirmedAt)
  assert.equal(restarted.state.tickets.tkt_ready.links.branch, 'feature/x')
  assert.equal(restarted.state.tickets.tkt_held.status, 'superseded')
  restarted.stop()
  const again = new Engine({ stateDir: dir, log: () => {}, deps: {} })
  await again.load()
  assert.equal(again.state.tickets.tkt_ready.status, 'stopped')
  assert.equal(again.state.tickets.tkt_held.status, 'superseded')
  again.stop()
}))

test('D-06：goal.stop 挂起工作流台账，显式 goal.resume 只恢复台账、不复活旧工单', () => withEngine(async engine => {
  const goal = await engine.openGoal({ draft: { objective: '工作流收口', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })
  const store = engine.goals.workflowStore(engine.goals.get(goal.id))
  assert.equal(store.ensureLoaded().status, 'active')
  await engine.state.atomic(state => {
    state.tickets.tkt_held = { id: 'tkt_held', goalId: goal.id, status: 'workflow-held', title: '冻结',
      workflow: { goalId: goal.id, nodeId: 'implement' }, workflowHold: { candidate: { commit: 'a'.repeat(40) } }, links: {} }
  })
  await engine.goalAction(goal.id, 'goal.stop')
  assert.equal(store.ensureLoaded().status, 'stopped')
  assert.equal(engine.state.tickets.tkt_held.status, 'superseded')
  await engine.goalAction(goal.id, 'goal.resume')
  assert.equal(store.ensureLoaded().status, 'active')
  assert.equal(engine.state.tickets.tkt_held.status, 'superseded', 'resume does not revive an old held ticket')
}, { workflow: true }))


test('D-06：重启收口已停止且无遗留工单的目标不重写状态/台账，也不为每个目标克隆运行台账', () => withEngine(async (engine, dir) => {
  const goal = await engine.openGoal({ draft: { objective: '已停止无遗留', repo: 'web', env: 'uat', mode: 'loop',
    scope: ['UC-ORD'], chatId: 'chat-1' } })
  const store = engine.goals.workflowStore(engine.goals.get(goal.id))
  await engine.goalAction(goal.id, 'goal.stop')
  assert.equal(store.ensureLoaded().status, 'stopped')
  const ledgerFile = join(dir, 'workflow', goal.id, 'state.json')
  const ledgerBefore = await readFile(ledgerFile, 'utf8')
  engine.stop()
  const restarted = new Engine({ stateDir: dir, log: () => {}, deps: {} })
  let atomicCalls = 0, allCalls = 0
  const atomic = restarted.state.atomic.bind(restarted.state)
  restarted.state.atomic = async (...args) => { atomicCalls += 1; return atomic(...args) }
  const originalAll = restarted.operations.all.bind(restarted.operations)
  restarted.operations.all = () => { allCalls += 1; return originalAll() }
  await restarted.load()
  assert.equal(atomicCalls, 0, 'no live-state rewrite when nothing needs reconciling')
  assert.equal(allCalls, 1, 'only reconcile reads a cloned ledger during boot; projections use the uncloned view')
  assert.equal(await readFile(ledgerFile, 'utf8'), ledgerBefore, 'already-stopped ledger is neither claimed nor rewritten')
  restarted.operations.all = () => { allCalls += 1; throw new Error('full operations clone not expected') }
  const view = await restarted.readGoalsView({ cached: false })
  assert.equal(view.goals.length, 1)
  assert.equal(allCalls, 1, 'authoritative goal view also avoids the full operations clone')
  restarted.stop()
}, { workflow: true }))

test('start() does not load a second time after createEngine() already loaded', () => withEngine(async (engine, dir) => {
  engine.stop()
  const created = await createEngine({ stateDir: dir, log: () => {}, deps: {} })
  let loads = 0
  const load = created.load.bind(created)
  created.load = async () => { loads += 1; return load() }
  await created.start()
  assert.equal(loads, 0)
  assert.equal(created.started, true)
  created.stop()
  // A fresh Engine.start() (no createEngine) still loads; a restart after stop() reloads instead of reviving dead stores.
  const fresh = new Engine({ stateDir: dir, log: () => {}, deps: {} })
  await fresh.start()
  assert.equal(fresh.loaded, true)
  fresh.stop()
  const restarted = new Engine({ stateDir: dir, log: () => {}, deps: {} })
  let restartLoads = 0
  const origRestartLoad = restarted.load.bind(restarted)
  restarted.load = async () => { restartLoads += 1; return origRestartLoad() }
  await restarted.load()
  restarted.stop()
  await restarted.start()
  assert.equal(restartLoads, 2, 'stop disposes the stores so start reloads')
  restarted.stop()
}))
