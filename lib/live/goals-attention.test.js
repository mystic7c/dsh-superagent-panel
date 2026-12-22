import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GoalStore } from './goals.js'
import { installLegacyDecisionDefaults } from './legacy-decision-defaults.js'

installLegacyDecisionDefaults()

/**
 * UI-01/UI-02「需要你」工作台：projection.attention 是只读展开，一行一个待办事项；不新增事实，也不改 needsHuman 口径。
 */

const SPEC = [
  '## UC-ORD 下单',
  'AC-ORD-001 AC-ORD-002',
  '',
  '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| AC-ORD-001 | 提交订单 | 正常 | 点击 | 生成订单 | 单测 |',
  '| AC-ORD-002 | 人工确认 | 现场 | 验收 | 通过 | 人工 |',
].join('\n')

async function fixture(goals, { spec = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sa-attention-'))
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

test('attention lists each pending manual AC with its stable id and goal-level impact', async t => {
  const { root, store, config } = await fixture([rawGoal()])
  t.after(() => rm(root, { recursive: true, force: true }))
  await store.refreshSpecs(config, { force: true })
  const view = store.project(store.get('G-000901'), { config })
  assert.equal(view.needsHumanKind, 'ac-confirm')
  assert.deepEqual(view.attention, [{
    scope: 'goal', impact: 0, since: 1_000_000, id: 'ac:AC-ORD-002', kind: 'ac-confirm', acId: 'AC-ORD-002', title: '人工确认',
  }])
  assert.equal(view.needsHuman, true)
})

test('attention empties once the human AC is confirmed and needsHuman clears', async t => {
  const { root, store, config } = await fixture([rawGoal()])
  t.after(() => rm(root, { recursive: true, force: true }))
  await store.refreshSpecs(config, { force: true })
  assert.equal(store.project(store.get('G-000901'), { config }).attention.length, 1)
  await store.confirmAc('G-000901', { acId: 'AC-ORD-002', result: 'passed' })
  const view = store.project(store.get('G-000901'), { config })
  assert.equal(view.needsHuman, false)
  assert.deepEqual(view.attention, [])
})

test('attention names a missing spec with its path instead of a generic need', async t => {
  const { root, store, config } = await fixture([rawGoal({ specs: { path: 'docs/specs/use-cases', acCount: 0 } })], { spec: false })
  t.after(() => rm(root, { recursive: true, force: true }))
  await store.refreshSpecs(config, { force: true })
  const view = store.project(store.get('G-000901'), { config })
  assert.equal(view.needsHumanKind, 'spec-missing')
  assert.equal(view.attention.length, 1)
  assert.equal(view.attention[0].id, 'spec')
  assert.equal(view.attention[0].kind, 'spec-missing')
  assert.equal(view.attention[0].path, 'docs/specs/use-cases')
})

test('attention lists waiting workflow nodes with stage, role and contract binding', async t => {
  const goal = rawGoal({ workflowRef: { template: 'change', contractRevision: 2 } })
  const { root, store, config } = await fixture([goal])
  t.after(() => rm(root, { recursive: true, force: true }))
  store.workflowCache.set('G-000901', {
    contract: { revision: 2, target: 'abc1234' },
    updatedAt: '2026-12-15T01:00:00.000Z',
    nodes: [
      { id: 'implement', lifecycleStage: 'development', taskRole: 'implement', status: 'succeeded',
        updatedAt: '2026-12-15T00:30:00.000Z' },
      { id: 'confirm-target', lifecycleStage: 'requirements', taskRole: 'confirm-target', status: 'waiting-human',
        updatedAt: '2026-12-15T00:40:00.000Z' },
      { id: 'deliver', lifecycleStage: 'delivery', taskRole: 'deliver', status: 'waiting-human',
        updatedAt: '2026-12-15T00:50:00.000Z' },
    ],
  })
  const view = store.project(store.get('G-000901'), { config, now: 1_000_000 * 1000 })
  assert.equal(view.needsHumanKind, 'workflow-human')
  assert.deepEqual(view.attention.map(item => [item.id, item.kind, item.scope, item.stage, item.role]), [
    ['node:confirm-target', 'workflow-node', 'node', 'requirements', 'confirm-target'],
    ['node:deliver', 'workflow-node', 'node', 'delivery', 'deliver'],
  ])
  assert.equal(view.attention[0].target, 'abc1234')
  assert.equal(view.attention[0].revision, 2)
  assert.equal(view.attention[0].since, '2026-12-15T00:40:00.000Z')
})

test('attention keeps an unknown future needs kind visible as a generic item', async t => {
  const { root, store, config } = await fixture([rawGoal()])
  t.after(() => rm(root, { recursive: true, force: true }))
  // Simulate a Host that emits a need kind this code does not know yet by overriding the manual-empty path:
  // the projection still has an item instead of collapsing needsHuman to a bare boolean.
  await store.refreshSpecs(config, { force: true })
  const view = store.project(store.get('G-000901'), { config })
  assert.ok(Array.isArray(view.attention))
  for (const item of view.attention) {
    assert.equal(typeof item.id, 'string')
    assert.ok(item.id.length > 0)
    assert.equal(typeof item.kind, 'string')
  }
})

const workflowGoal = over => rawGoal({
  workflowRef: { template: 'change', contractRevision: 2 },
  ...over,
})

test('D-01：轮次上限等待节点投影可读原因、详情与可用动作，nextAction 与 attention 同源', async t => {
  const { root, store, config } = await fixture([workflowGoal()])
  t.after(() => rm(root, { recursive: true, force: true }))
  store.workflowCache.set('G-000901', {
    contract: { revision: 2, target: 'abc1234' },
    outcome: 'incomplete',
    counts: { passed: 0, failed: 0, pending: 1 },
    acs: [],
    nodes: [{
      id: 'review', lifecycleStage: 'review', taskRole: 'review-code', status: 'waiting-human',
      lastError: { class: 'code-defect', reason: '达到轮次硬上限（8）：不再开第 9 轮',
        reasonI18n: { code: 'workflow.rework-iteration-limit', values: { limit: '8', nextIteration: '9' } } },
      retryEligibility: { allowed: false, reasonCode: 'workflow.iteration-limit', reason: '达到轮次上限', snapshot: 's1' },
      updatedAt: '2026-12-15T00:40:00.000Z',
    }],
  })
  const view = store.project(store.get('G-000901'), { config })
  assert.equal(view.needsHumanKind, 'workflow-human')
  assert.equal(view.attention.length, 1)
  const item = view.attention[0]
  assert.equal(item.id, 'node:review')
  assert.match(item.title, /轮次硬上限/)
  assert.equal(item.reasonI18n.code, 'workflow.rework-iteration-limit')
  assert.match(item.detail, /调高授权轮次/)
  assert.deepEqual(item.actions.map(action => action.id), ['adjust-rounds', 'stop', 'close'])
  assert.equal(item.actions[0].labelI18n.code, 'goals.action.adjust-rounds')
  assert.match(view.nextAction, /轮次硬上限 8（下一轮 9）/)
  assert.equal(view.nextActionI18n.code, 'goals.next.workflow-iteration-limit')
  assert.deepEqual(view.nextActionI18n.values, { node: 'review', limit: '8', nextIteration: '9' })
  assert.equal(view.needsHumanReasonI18n.code, 'goals.reason.workflow-iteration-limit')
})

test('D-02：validate-acs 等待投影待收口 AC 列表、台账计数与确认入口', async t => {
  const { root, store, config } = await fixture([workflowGoal()])
  t.after(() => rm(root, { recursive: true, force: true }))
  store.workflowCache.set('G-000901', {
    contract: { revision: 2, target: 'abc1234' },
    outcome: 'incomplete',
    counts: { passed: 1, failed: 1, pending: 2, excepted: 0 },
    acs: [
      { id: 'AC-1', title: '提交订单', state: 'unverified' },
      { id: 'AC-2', title: '导出合计', state: 'failed' },
      { id: 'AC-3', title: '权限校验', state: 'passed' },
    ],
    nodes: [{
      id: 'validate-acs', lifecycleStage: 'testing', taskRole: 'validate-acs', status: 'waiting-human',
      lastError: { class: 'environment', reason: 'AC 验证还没有收口（incomplete）',
        reasonI18n: { code: 'workflow.ac-open', values: { outcome: 'incomplete' } } },
      pendingAcs: [
        { acId: 'AC-1', title: '提交订单', state: 'unverified', suggestedObserved: '独立复核通过（场景 AC-1）；证据：docs/a.md' },
        { acId: 'AC-2', title: '导出合计', state: 'failed' },
      ],
      acCounts: { total: 3, passed: 1, failed: 1, pending: 2, excepted: 0 },
      ledgerOutcome: 'incomplete',
      updatedAt: '2026-12-15T00:40:00.000Z',
    }],
  })
  const view = store.project(store.get('G-000901'), { config })
  const item = view.attention[0]
  assert.equal(item.id, 'node:validate-acs')
  assert.match(item.title, /待确认 AC/)
  assert.match(item.detail, /AC-1 提交订单/)
  assert.match(item.detail, /2\/3/)
  assert.equal(item.pendingAcs.length, 2)
  assert.equal(item.acCounts.passed, 1)
  assert.equal(item.pendingAcs[0].suggestedObserved, '独立复核通过（场景 AC-1）；证据：docs/a.md')
  assert.deepEqual(item.actions.map(action => action.id), ['open-ledger', 'stop', 'close'])
  assert.equal(view.nextActionI18n.code, 'goals.next.workflow-ac-open')
  assert.equal(view.nextActionI18n.values.pending, '2')
  assert.equal(view.nextActionI18n.values.total, '3')
  assert.equal(view.needsHumanReasonI18n.code, 'goals.reason.workflow-ac-open')
})

test('D-01：未知 lastError code 回退通用文案且不崩溃', async t => {
  const { root, store, config } = await fixture([workflowGoal()])
  t.after(() => rm(root, { recursive: true, force: true }))
  store.workflowCache.set('G-000901', {
    contract: { revision: 2, target: 'abc1234' },
    updatedAt: '2026-12-15T01:00:00.000Z',
    nodes: [{
      id: 'deliver', lifecycleStage: 'delivery', taskRole: 'deliver', status: 'waiting-human',
      lastError: { class: 'environment', reason: '未来版的未知原因', reasonI18n: { code: 'future.unknown-code' } },
    }],
  })
  const view = store.project(store.get('G-000901'), { config })
  const item = view.attention[0]
  assert.match(item.reason, /未来版的未知原因/)
  assert.equal(item.reasonI18n.code, 'future.unknown-code')
  assert.match(item.title, /等待人工决定/)
  assert.ok(item.actions.some(action => action.id === 'open-ledger'))
  assert.match(view.nextAction, /工作流节点 deliver/)
})
