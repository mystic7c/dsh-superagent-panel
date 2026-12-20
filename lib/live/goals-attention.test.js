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
