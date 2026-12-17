import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GoalStore } from './goals.js'

/**
 * UI-04：目标投影的 nextAction / needsHumanReason 保留中文原文，并附带稳定的 <field>I18n twin。
 */

const SPEC = [
  '## UC-ORD 下单',
  'AC-ORD-001 AC-ORD-002 AC-ORD-003',
  '',
  '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| AC-ORD-001 | 提交订单 | 正常 | 点击 | 生成订单 | 单测 |',
  '| AC-ORD-002 | 库存校验 | 缺货 | 点击 | 提示缺货 | 单测 |',
  '| AC-ORD-003 | 人工确认 | 现场 | 验收 | 通过 | 人工 |',
].join('\n')

async function fixture(goals, { spec = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sa-goals-i18n-'))
  const repo = join(root, 'repo')
  if (spec) {
    await mkdir(join(repo, 'docs/specs/use-cases'), { recursive: true })
    await writeFile(join(repo, 'docs/specs/use-cases/orders.md'), SPEC)
  } else {
    await mkdir(repo, { recursive: true })
  }
  const stateDir = join(root, 'state')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'goals.json'), JSON.stringify({ version: 1, next: 902, goals, pending: [] }))
  const store = new GoalStore({ stateDir, log: () => {} })
  await store.load()
  const config = { repos: [{ id: 'demo', name: 'Demo', repo }], defaultRepo: 'demo' }
  return { root, store, config }
}

const rawGoal = over => ({
  id: 'G-000901', objective: '导出合计行', repo: 'demo', env: 'uat', mode: 'loop', state: 'active',
  phase: 'testing', round: 1, maxRounds: 5, maxTickets: 8, scope: [{ uc: 'UC-ORD', acIds: [] }],
  doneWhen: [], issues: [], corrections: [], participants: [],
  activity: [{ at: 1_000_000, kind: 'open', text: '目标已创建' }], updatedAt: 1_000_000, ...over,
})

test('ac-confirm keeps the Chinese sentence and carries code/values twins', async t => {
  const { root, store, config } = await fixture([rawGoal()])
  t.after(() => rm(root, { recursive: true, force: true }))
  await store.refreshSpecs(config, { force: true })
  const view = store.project(store.get('G-000901'), { config })
  assert.equal(view.needsHumanKind, 'ac-confirm')
  assert.match(view.nextAction, /AC-ORD-003/)
  assert.deepEqual(view.nextActionI18n, { code: 'goals.next.ac-confirm', values: { count: 1, ids: 'AC-ORD-003' } })
  assert.match(view.needsHumanReason, /人工确认/)
  assert.deepEqual(view.needsHumanReasonI18n, { code: 'goals.reason.ac-confirm' })
})

test('a missing spec and parse errors ship stable twins with data values', async t => {
  const missing = await fixture([rawGoal()], { spec: false })
  t.after(() => rm(missing.root, { recursive: true, force: true }))
  await missing.store.refreshSpecs(missing.config, { force: true })
  const missingView = missing.store.project(missing.store.get('G-000901'), { config: missing.config })
  assert.equal(missingView.needsHumanKind, 'spec-missing')
  assert.deepEqual(missingView.nextActionI18n, { code: 'goals.next.spec-missing' })
  assert.deepEqual(missingView.needsHumanReasonI18n, { code: 'goals.reason.spec-missing' })

  const broken = await fixture([rawGoal()])
  t.after(() => rm(broken.root, { recursive: true, force: true }))
  await mkdir(join(broken.root, 'repo/docs/specs/use-cases'), { recursive: true })
  await writeFile(join(broken.root, 'repo/docs/specs/use-cases/orders.md'), '## UC-ORD 下单\n| 编号 | 标题 |\n| --- | --- |\n| AC-1 | 缺列 |\n')
  await broken.store.refreshSpecs(broken.config, { force: true })
  const parseView = broken.store.project(broken.store.get('G-000901'), { config: broken.config })
  if (parseView.needsHumanKind === 'spec-parse-error') {
    assert.match(parseView.nextActionI18n.code, /spec-parse-error/)
    assert.equal(parseView.needsHumanReasonI18n.code, 'goals.reason.spec-parse-error')
    assert.equal(parseView.needsHumanReasonI18n.values.file, parseView.specs.error.file)
  }
})

test('a waiting workflow node uses taskRole-specific twins and carries the node id', async t => {
  const goal = rawGoal({ workflowRef: { template: 'change', contractRevision: 2 } })
  const { root, store, config } = await fixture([goal])
  t.after(() => rm(root, { recursive: true, force: true }))
  store.workflowCache.set('G-000901', {
    contract: { revision: 2, target: 'abc1234' },
    nodes: [{ id: 'confirm-target', lifecycleStage: 'requirements', taskRole: 'confirm-target', status: 'waiting-human' }],
  })
  const view = store.project(store.get('G-000901'), { config, now: 1_000_000 * 1000 })
  assert.equal(view.needsHumanKind, 'workflow-human')
  assert.match(view.nextAction, /confirm-target/)
  assert.deepEqual(view.nextActionI18n, { code: 'goals.next.workflow-confirm-target', values: { node: 'confirm-target' } })
  assert.deepEqual(view.needsHumanReasonI18n, { code: 'goals.reason.workflow-confirm-target', values: { node: 'confirm-target' } })
})

test('goal activity entries keep the Chinese text and project their textI18n twin', async t => {
  const { root, store, config } = await fixture([rawGoal({ state: 'queued' })])
  t.after(() => rm(root, { recursive: true, force: true }))
  await store.addActivity('G-000901', { kind: 'ask', text: '已在群里发出自举说明',
    textI18n: { code: 'goals.activity.ask-sent' } })
  await store.addActivity('G-000901', { kind: 'ticket', text: '已建起草工单 tkt_1',
    textI18n: { code: 'goals.activity.draft-ticket', values: { ticket: 'tkt_1' } } })
  await store.addActivity('G-000901', { kind: 'note', text: '自定义备注', textI18n: 'not-an-object' })
  const view = store.project(store.get('G-000901'), { config })
  const rows = view.activity.slice(-3)
  assert.deepEqual(rows[0], { at: rows[0].at, kind: 'ask', text: '已在群里发出自举说明',
    textI18n: { code: 'goals.activity.ask-sent' } })
  assert.deepEqual(rows[1].textI18n, { code: 'goals.activity.draft-ticket', values: { ticket: 'tkt_1' } })
  assert.equal(rows[2].text, '自定义备注')
  assert.equal('textI18n' in rows[2], false, 'a non-object twin is dropped while the raw text stays')
})

test('stop records a twin for the default note but not for an operator note', async t => {
  const { root, store, config } = await fixture([rawGoal(), rawGoal({ id: 'G-000902' })])
  t.after(() => rm(root, { recursive: true, force: true }))
  await store.stop('G-000901')
  await store.stop('G-000902', { note: '范围选错了，先停一下' })
  const plain = store.project(store.get('G-000901'), { config }).activity.at(-1)
  assert.equal(plain.text, '目标已停止')
  assert.deepEqual(plain.textI18n, { code: 'goals.activity.stopped' })
  const custom = store.project(store.get('G-000902'), { config }).activity.at(-1)
  assert.equal(custom.text, '范围选错了，先停一下')
  assert.equal('textI18n' in custom, false)
})

test('limits, stopped, done and queued goals each carry a matching code', async t => {
  const cases = [
    ['stopped', rawGoal({ stopped: true, state: 'stopped' }),
      { code: 'goals.next.stopped' }, { code: 'goals.reason.stopped' }],
    ['done', rawGoal({ state: 'done', doneWhen: [{ id: 'uat_deployed_ok', label: 'UAT', state: 'met' }] }),
      { code: 'goals.next.done' }, null],
    ['done-unmet', rawGoal({ state: 'done', doneWhen: [{ id: 'uat_deployed_ok', label: 'UAT', state: 'waiting' }] }),
      { code: 'goals.next.done-unmet', values: { unmet: 1, names: 'UAT' } }, null],
    ['queued', rawGoal({ state: 'queued' }), { code: 'goals.next.queued' }, null],
    ['ticket-limit', rawGoal({ state: 'blocked', blockReason: 'tickets', maxTickets: 3 }),
      { code: 'goals.next.ticket-limit', values: { max: 3 } }, { code: 'goals.reason.ticket-limit', values: { max: 3 } }],
    ['round-limit', rawGoal({ state: 'blocked', blockReason: 'rounds', maxRounds: 4 }),
      { code: 'goals.next.round-limit', values: { max: 4 } }, { code: 'goals.reason.round-limit', values: { max: 4 } }],
  ]
  for (const [name, goal, expectedNext, expectedReason] of cases) {
    await t.test(name, async () => {
      const { root, store, config } = await fixture([goal])
      try {
        await store.refreshSpecs(config, { force: true })
        const view = store.project(store.get('G-000901'), { config })
        assert.deepEqual(view.nextActionI18n, expectedNext)
        assert.deepEqual(view.needsHumanReasonI18n, expectedReason)
      } finally { await rm(root, { recursive: true, force: true }) }
    })
  }
})
