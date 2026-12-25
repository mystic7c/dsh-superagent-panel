import { createHash } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GoalStore, NEEDS_HUMAN_KINDS, doneWhenFor, fingerprintOf, groupByType, scopeAcs } from './goals.js'
import { git } from './repo.js'
import { findingSnapshotOf, mergeFindings } from './findings.js'
import { Engine } from './engine.js'
import { advanceWorkflow, inputDigestsOf } from './workflow-run.js'
import { WorkflowStore } from './workflow-store.js'
import { installLegacyDecisionDefaults } from './legacy-decision-defaults.js'

installLegacyDecisionDefaults()

const GATE_REF = `gate-fixture-00000000-${'0'.repeat(64)}.log`

/**
 * Bind an import to the confirmed contract (R01/AC-SDLC-003): external records must carry the被测版本与定义摘要.
 */
function boundRecord(store, goal, acId, over = {}) {
  const view = store.workflowView(store.get(goal.id))
  const ac = (view?.acs ?? []).find(item => item.id === String(acId).toUpperCase())
  return {
    acId, acDigest: ac?.digest, contractRevision: view?.contract?.revision,
    specDigest: view?.contract?.specDigest, target: view?.contract?.target,
    verifier: { kind: 'program', id: 'gates' }, method: 'npm run verify', observed: 'ok',
    result: 'passed', evidenceRefs: [GATE_REF],
    ...(ac?.evidence === 'UAT' ? { deployment: { state: 'success', commit: view?.contract?.target,
      environment: view?.contract?.environment, deploymentId: 'dep-fixture' } } : {}),
    ...over }
}

const SPEC = [
  '## UC-ORD 下单',
  'AC-ORD-001 AC-ORD-002 AC-ORD-003 AC-ORD-004 AC-ORD-005',
  '',
  '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| AC-ORD-001 | 提交订单 | 正常 | 点击 | 生成订单 | 单测 |',
  '| AC-ORD-002 | 库存校验 | 缺货 | 点击 | 提示缺货 | 单测 |',
  '| AC-ORD-003 | 接口签名 | 接口 | 调用 | 返回 200 | 契约 |',
  '| AC-ORD-004 | UAT 走查 | 环境 | 操作 | 可用 | UAT |',
  '| AC-ORD-005 | 人工确认 | 现场 | 验收 | 通过 | 人工 |',
].join('\n')

async function fixture({ withSpec = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'goals-'))
  if (withSpec) {
    await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
    await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC)
  }
  const store = new GoalStore({ stateDir: join(root, 'state') })
  // 证据工件真的存在（AC-SDLC-010）：测试里的 program 记录引用它，删除后就该判证据不足。
  await mkdir(join(store.stateDir, 'artifacts'), { recursive: true })
  await writeFile(join(store.stateDir, 'artifacts', GATE_REF), 'all gates passed\n')
  await store.load()
  const config = { repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'] }], defaultRepo: 'web' }
  return { root, store, config, stateDir: join(root, 'state') }
}

const draft = (store, overrides = {}) => store.addDraft({
  objective: '把下单流程收敛到可部署', repo: 'web', env: 'uat', scope: [], ...overrides,
}, { repos: [{ id: 'web' }] })

test('ml-ebs UAT goal pins change@5 and accepts a version-bound per-goal grant', async t => {
  const { root, store } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = { repos: [{ id: 'ml-ebs', repo: root, acceptance: 'deployed',
    workflow: { enabled: true, template: 'change' }, specs: { kind: 'ac-table', path: 'docs/specs/use-cases' } }] }
  const grant = { enabled: true, environment: 'uat', acIds: ['AC-ORD-004'],
    accountRefs: [], testDataRef: 'fixtures/导入.xlsx', allowedActions: ['read-only-verification'] }
  for (const bad of [{ accountRefs: ['audit:0001911'] }, { accountRefs: ['admin:other'] },
    { testDataRef: 'password=redacted' }, { testDataRef: '../data' }, { allowedActions: ['push'] }]) {
    await assert.rejects(store.addDraft({ objective: '拒绝无效授权', repo: 'ml-ebs',
      uatPermissions: { ...grant, ...bad } }, config), /脱敏测试数据引用/)
  }
  assert.equal(store.drafts().length, 0)
  const pending = await store.addDraft({ uatPermissions: grant, objective: 'TASK-261125-00325 AC-ORD-004', repo: 'ml-ebs', env: 'uat',
    scope: [{ uc: 'UC-ORD', acIds: ['AC-ORD-004'] }] }, config)
  const goal = await store.open(pending, config)
  assert.deepEqual(goal.uatPermissions, grant)
  assert.equal(goal.workflowRef.templateVersion, 1)
  const state = store.workflowStore(goal).ensureLoaded()
  assert.equal(state.template.version, 1)
  assert.equal(state.contract.endpoint, 'deployed')
  await assert.rejects(store.setUatPermissions(goal, { expectedRevision: 9, expectedTarget: '',
    permissions: { enabled: true, environment: 'uat', acIds: ['AC-ORD-004'] } }), /契约版本/)
  const permissions = await store.setUatPermissions(goal, { expectedRevision: 1, expectedTarget: '',
    permissions: { enabled: true, environment: 'uat', acIds: ['AC-ORD-004'],
      accountRefs: [], testDataRef: 'fixture', allowedActions: ['read-only-verification'] } })
  assert.deepEqual(permissions.acIds, ['AC-ORD-004'])
  assert.equal(store.get(goal.id).uatPermissions.enabled, true)
  assert.equal(goal.doneWhen[0].id, 'uat_deployed_ok')
})

test('new goals never reuse a retained ledger identity after counter rollback or index loss', async t => {
  for (const fault of ['counter-backwards', 'corrupt-index', 'missing-index']) await t.test(fault, async t => {
    const { root, store, config } = await fixture()
    t.after(() => rm(root, { recursive: true, force: true }))
    const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
    const original = await store.open(await draft(store), wfConfig)
    await store.confirmWorkflowTarget(original, { target: 'original-candidate' })
    const file = store.workflowStore(original).file, bytes = await readFile(file, 'utf8')
    if (fault === 'missing-index') await rm(store.file)
    else if (fault === 'corrupt-index') await writeFile(store.file, '{invalid')
    else { const index = JSON.parse(await readFile(store.file, 'utf8')); index.next = 1; await writeFile(store.file, JSON.stringify(index)) }
    const restarted = new GoalStore({ stateDir: store.stateDir })
    await restarted.load()
    const next = await restarted.open(await draft(restarted, { objective: '新目标保留旧身份' }), wfConfig)
    assert.equal(next.id, 'G-000002')
    assert.equal(await readFile(file, 'utf8'), bytes)
    assert.equal(restarted.workflowStores.get(original.id).generation, null)
    assert.equal(new Set(restarted.list().map(goal => goal.id)).size, restarted.list().length)
  })
})

test('goal allocation respects legacy records and unfinished or corrupt workflow buckets', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const legacy = await store.open(await draft(store), config)
  await store.atomic(state => { state.next = 1 })
  const next = await store.open(await draft(store), config)
  assert.notEqual(next.id, legacy.id)
  const reserved = join(store.stateDir, 'workflow', 'G-000009')
  await mkdir(join(reserved, 'records'), { recursive: true })
  await writeFile(join(reserved, 'state.json'), '{invalid')
  const restarted = new GoalStore({ stateDir: store.stateDir })
  await restarted.load()
  const fresh = await restarted.open(await draft(restarted), config)
  assert.equal(fresh.id, 'G-000010')
  assert.equal(await readFile(join(reserved, 'state.json'), 'utf8'), '{invalid')
})

test('initialization never overwrites a bucket appearing after preload and preserves the failed draft', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  const pending = await draft(store, { chatId: 'chat-identity' })
  const reserved = join(store.stateDir, 'workflow', 'G-000001')
  await mkdir(join(reserved, 'records'), { recursive: true })
  await writeFile(join(reserved, 'records', 'original.json'), 'original evidence')
  await assert.rejects(store.open(pending, wfConfig), /台账.*身份.*存在/)
  assert.equal(await readFile(join(reserved, 'records', 'original.json'), 'utf8'), 'original evidence')
  await assert.rejects(readFile(join(reserved, 'state.json')), { code: 'ENOENT' })
  assert.equal(store.list().length, 0)
  assert.deepEqual(store.drafts().find(row => row.key === pending.key), pending)
  const retried = await store.open(pending, wfConfig)
  assert.equal(retried.id, 'G-000002')
})

test('opening an older card never consumes a newer draft in the same chat', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const older = await draft(store, { chatId: 'same-chat', objective: '旧确认卡' })
  const newer = await draft(store, { chatId: 'same-chat', objective: '新的目标草案' })
  await store.open(older, config)
  assert.deepEqual(store.drafts().find(row => row.key === newer.key), newer)
})

test('failed initialization never restores an old draft over a newly arrived one', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  const older = await draft(store, { chatId: 'same-chat', objective: '旧草案准备建立台账' })
  let entered, release
  const ready = new Promise(resolve => { entered = resolve })
  const held = new Promise(resolve => { release = resolve })
  store.initWorkflowGoal = async () => { entered(); await held; throw new Error('injected initialization failure') }
  const opening = store.open(older, wfConfig)
  const refused = assert.rejects(opening, /injected initialization failure/)
  await ready
  const newer = await draft(store, { chatId: 'same-chat', objective: '等待期间新草案' })
  release(); await refused
  assert.equal(store.list().length, 0)
  assert.deepEqual(store.drafts().find(row => row.key === newer.key), newer)
})

test('failed root persistence restores the same goal, scope and draft objects without exposing uncommitted limits', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const goal = await store.open(await draft(store), config)
  const pending = await draft(store, { chatId: 'retained-draft' })
  const stateRef = store.state, goalRef = store.get(goal.id), scopeRef = goalRef.scope, listRef = stateRef.goals
  const before = JSON.stringify(store.state), disk = await readFile(store.file, 'utf8')
  store.save = async () => { throw new Error('injected persistence failure') }
  await assert.rejects(store.atomic(state => {
    goalRef.maxTickets = 30
    delete goalRef.objective
    scopeRef.push({ uc: 'uncommitted-scope' })
    state.goals.splice(0, 1, { id: 'G-999999', objective: 'uncommitted' })
    state.pending = {}
    state.next += 1
  }), /injected persistence failure/)
  assert.equal(store.state, stateRef)
  assert.equal(store.state.goals, listRef)
  assert.equal(store.get(goal.id), goalRef)
  assert.equal(goalRef.scope, scopeRef)
  assert.equal(store.drafts().find(row => row.key === pending.key), pending)
  assert.equal(JSON.stringify(store.state), before)
  assert.equal(await readFile(store.file, 'utf8'), disk)
})

test('root reloading cannot replace a goal while its durable write is in flight', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const goal = await store.open(await draft(store), config)
  let entered, release
  const ready = new Promise(resolve => { entered = resolve }), held = new Promise(resolve => { release = resolve })
  const writing = store.atomic(async state => { state.goals[0].objective = 'pending durable write'; entered(); await held })
  await ready
  const queue = store.queue, preload = store.preloadWorkflowStores.bind(store)
  // New queued loads release the writer when scheduled. Old unqueued loads release it after replacing the state.
  store.queue = fn => { const result = queue(fn); release(); return result }
  store.preloadWorkflowStores = async () => { release(); return preload() }
  await Promise.all([writing, store.load()])
  assert.equal(store.get(goal.id).objective, 'pending durable write')
  assert.equal(JSON.parse(await readFile(store.file, 'utf8')).goals[0].objective, 'pending durable write')
})

test('a failed legacy tick rolls back its metadata transition without consuming the next retry', async t => {
  const { root, store, config } = await fixture({ withSpec: false })
  t.after(() => rm(root, { recursive: true, force: true }))
  const goal = await store.open(await draft(store), config)
  await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC)
  await store.refreshSpecs(config, { force: true })
  const before = JSON.stringify(store.state), disk = await readFile(store.file, 'utf8'), save = store.save.bind(store)
  store.save = async () => { throw new Error('injected tick persistence failure') }
  assert.match((await store.tick({ config })).error, /injected tick/)
  assert.equal(JSON.stringify(store.state), before)
  assert.equal(await readFile(store.file, 'utf8'), disk)
  assert.equal(store.get(goal.id), goal)
  store.save = save
  assert.equal((await store.tick({ config })).changed, true)
  assert.equal(store.get(goal.id).mode, 'loop')
  assert.equal(store.get(goal.id).activity.filter(row => row.kind === 'spec-merged').length, 1)
})

test('workflow waits never hold the root queue needed to stop a goal', { timeout: 10000 }, async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig), refresh = store.refreshWorkflow.bind(store)
  let entered, release, waiting = false
  const ready = new Promise(resolve => { entered = resolve }), held = new Promise(resolve => { release = resolve })
  t.after(() => release())
  store.refreshWorkflow = async (current, options) => {
    if (!options?.snapshotOnly && !waiting) { waiting = true; entered(); await held }
    return refresh(current, options)
  }
  const ticking = store.tick({ config: wfConfig })
  await ready
  const stopped = await store.stop(goal.id)
  assert.equal(stopped.stopped, true, 'stop commits while workflow work is still waiting')
  release()
  await ticking
  assert.equal(store.get(goal.id).stopped, true)
})

test('validations GET reads current evidence without fencing the writer or persisting the evaluated outcome', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  await store.confirmWorkflowTarget(goal, { target: 'abc1234' })
  await store.importWorkflowValidations(goal, { records: [boundRecord(store, goal, 'AC-ORD-001')] })
  const writer = store.workflowStore(goal)
  const before = await readFile(writer.file, 'utf8')
  const reader = new GoalStore({ stateDir: store.stateDir })
  await reader.load()
  await rm(join(store.stateDir, 'artifacts', GATE_REF))
  const result = await Engine.prototype.workflowValidations.call({ goals: reader }, goal.id)
  assert.equal(result.workflow.counts.passed, 0)
  assert.equal(result.records.length, 1)
  assert.equal(reader.workflowStore(goal).generation, null)
  assert.equal(await readFile(writer.file, 'utf8'), before)
  await writer.atomic(state => { state.readTest = 'writer still owns the ledger' })
  assert.equal(JSON.parse(await readFile(writer.file, 'utf8')).readTest, 'writer still owns the ledger')
})

test('validations GET waits for an in-flight write and projects its committed target', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const goal = await store.open(await draft(store), { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] })
  const ledger = store.workflowStore(goal)
  let release
  let entered
  const held = new Promise(resolve => { release = resolve })
  const ready = new Promise(resolve => { entered = resolve })
  const writing = ledger.atomic(async state => { state.contract.target = 'pending-write'; entered(); await held })
  await ready
  const reading = Engine.prototype.workflowValidations.call({ goals: store }, goal.id)
  release()
  await writing
  const result = await reading
  assert.equal(result.workflow.contract.target, 'pending-write')
  assert.equal(JSON.parse(await readFile(ledger.file, 'utf8')).contract.target, 'pending-write')
})

test('missing and corrupt validation ledgers invalidate stale success without repairing disk on GET or preload', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const goal = await store.open(await draft(store), { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] })
  const ledger = store.workflowStore(goal)
  const original = await readFile(ledger.file, 'utf8')
  for (const broken of [null, '{invalid', JSON.stringify({ schemaVersion: -1 })]) {
    if (broken === null) await rm(ledger.file)
    else await writeFile(ledger.file, broken)
    const files = await readdir(ledger.dir)
    const result = await Engine.prototype.workflowValidations.call({ goals: store }, goal.id)
    assert.equal(result.workflow.blocked, true)
    assert.equal(result.workflow.outcome, 'blocked')
    assert.ok(result.workflow.readProblem)
    // 台账损坏时的原文来自读盘错误，没有稳定 code：客户端只能原样显示，不能假装翻译过。
    assert.equal(result.workflow.readProblemI18n, undefined)
    assert.equal(store.workflowView(goal).signature, null)
    const projected = store.project(goal, { config })
    assert.ok(projected.progress.readProblem)
    assert.deepEqual(projected.progress.manualPending, [])
    assert.ok(projected.progress.conditions.every(row => row.state === 'unknown' && row.evidence.length === 0))
    assert.equal(projected.progress.conditions.find(row => row.id === 'uat_deployed_ok').label, '工作流终点待核对')
    assert.match(projected.nextAction, /恢复台账原件/)
    assert.equal(projected.needsHumanKind, 'workflow-human')
    assert.match(projected.needsHumanReason, /恢复台账原件/)
    const restarted = new GoalStore({ stateDir: store.stateDir })
    await restarted.load()
    assert.equal(restarted.workflowView(restarted.get(goal.id)).blocked, true)
    assert.deepEqual(await readdir(ledger.dir), files, 'no repair or backup during reads')
    if (broken === null) await assert.rejects(readFile(ledger.file), { code: 'ENOENT' })
    else assert.equal(await readFile(ledger.file, 'utf8'), broken)
    await writeFile(ledger.file, original)
    const recovered = await Engine.prototype.workflowValidations.call({ goals: store }, goal.id)
    assert.equal(recovered.workflow.blocked, false)
    assert.equal(await readFile(ledger.file, 'utf8'), original)
  }
})

test('unreadable latest failure never falls back to an older pass or lets the controller advance', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const goal = await store.open(await draft(store), { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] })
  await store.confirmWorkflowTarget(goal, { target: 'abc1234' })
  await store.importWorkflowValidations(goal, { requestId: 'old-pass', records: [boundRecord(store, goal, 'AC-ORD-001')] })
  await store.importWorkflowValidations(goal, { requestId: 'latest-failure', records: [boundRecord(store, goal, 'AC-ORD-001', { result: 'failed' })] })
  const ledger = store.workflowStore(goal)
  const failed = (await ledger.listRecords('verification')).records.find(row => row.result === 'failed')
  const file = ledger.recordPath(failed.id), original = await readFile(file, 'utf8')
  const before = await readFile(ledger.file, 'utf8')
  for (const damaged of [null, '{invalid', JSON.stringify({ ...failed, result: 'passed' })]) {
    if (damaged === null) await rm(file)
    else await writeFile(file, damaged)
    const snapshot = await store.workflowValidationSnapshot(goal)
    assert.equal(snapshot.workflow.outcome, 'blocked')
    assert.ok(snapshot.workflow.readProblem)
    assert.deepEqual(snapshot.workflow.readProblemI18n, { code: 'ledger.unreadable', values: { count: 1 } })
    assert.equal(snapshot.unreadable, 1, 'one original counted once across record kinds')
    assert.equal(snapshot.workflow.signature, null)
    const advanced = await advanceWorkflow({ engine: { state: { tickets: {} } }, goal, store: ledger, view: snapshot.workflow,
      deps: { createTicket: () => { throw new Error('must not dispatch') }, execute: () => { throw new Error('must not execute') } } })
    assert.equal(advanced.skipped, 'ledger-unavailable')
    assert.equal(await readFile(ledger.file, 'utf8'), before)
    await writeFile(file, original)
    const restored = await store.workflowValidationSnapshot(goal)
    assert.equal(restored.workflow.readProblem, undefined)
    assert.equal(restored.workflow.acs.find(ac => ac.id === 'AC-ORD-001').state, 'failed')
    assert.equal(restored.unreadable, 0)
  }
})

test('a validations response evaluates and returns the same originals when a late orphan arrives', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const goal = await store.open(await draft(store), { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] })
  await store.confirmWorkflowTarget(goal, { target: 'abc1234' })
  await store.importWorkflowValidations(goal, { records: [boundRecord(store, goal, 'AC-ORD-001')] })
  const ledger = store.workflowStore(goal), originalRefresh = store.refreshWorkflow.bind(store)
  const source = (await ledger.listRecords('verification')).records[0]
  store.refreshWorkflow = async (...args) => {
    const view = await originalRefresh(...args)
    await writeFile(ledger.recordPath('late-orphan'), JSON.stringify({ ...source, id: 'late-orphan',
      result: 'failed', attempt: 'late', at: new Date(Date.now() + 10000).toISOString() }))
    return view
  }
  const snapshot = await store.workflowValidationSnapshot(goal)
  assert.equal(snapshot.records.length, snapshot.workflow.records.verifications)
  assert.equal(snapshot.records.length, 1, 'the response returns the exact originals used by its evaluation')
  assert.equal(snapshot.workflow.counts.passed, 1)
  store.refreshWorkflow = originalRefresh
  const later = await store.workflowValidationSnapshot(goal)
  assert.equal(later.records.length, 2)
  assert.equal(later.workflow.counts.failed, 1)
})

test('controller and action loads do not repair a malformed existing budget or claim its writer', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const goal = await store.open(await draft(store), { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] })
  const ledger = store.workflowStore(goal), original = await readFile(ledger.file, 'utf8')
  const invalid = JSON.parse(original)
  invalid.budget.tokens = 'unknown'
  const bytes = JSON.stringify(invalid)
  await writeFile(ledger.file, bytes)
  const beforeFiles = await readdir(ledger.dir)
  const restarted = new GoalStore({ stateDir: store.stateDir })
  await restarted.load()
  const current = restarted.get(goal.id)
  restarted.engine = { state: { tickets: {}, runs: [] }, ctx: {}, goals: restarted, readConfig: () => ({ config }) }
  const view = await restarted.refreshWorkflow(current)
  assert.ok(view.readProblem)
  assert.equal(restarted.workflowStore(current).generation, null)
  assert.equal(await readFile(ledger.file, 'utf8'), bytes)
  const tick = await restarted.tick({ config })
  assert.equal(tick?.error, undefined)
  assert.equal(await readFile(ledger.file, 'utf8'), bytes)
  assert.equal(restarted.workflowStore(current).generation, null)
  await assert.rejects(restarted.confirmWorkflowTarget(current, { target: 'abc1234' }), error => error.httpStatus === 409)
  assert.equal(await readFile(ledger.file, 'utf8'), bytes)
  assert.deepEqual(await readdir(ledger.dir), beforeFiles)
  await writeFile(ledger.file, original)
  assert.equal((await restarted.workflowValidationSnapshot(current)).workflow.readProblem, undefined)
})

test('stopped and queued workflows restore read models without claiming or advancing their ledgers', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  const queued = await store.open(await draft(store), wfConfig)
  await store.confirmWorkflowTarget(goal, { target: 'abc1234' })
  await store.importWorkflowValidations(goal, { records: ['AC-ORD-001','AC-ORD-002','AC-ORD-003','AC-ORD-004']
    .map(id => boundRecord(store, goal, id)) })
  await store.atomic(state => { state.goals.find(row => row.id === goal.id).stopped = true })
  const original = await Promise.all([goal, queued].map(row => readFile(store.workflowStore(row).file, 'utf8')))
  const restarted = new GoalStore({ stateDir: store.stateDir })
  await restarted.load()
  assert.equal(restarted.workflowView(restarted.get(goal.id)).counts.passed, 4)
  assert.ok(restarted.workflowView(restarted.get(queued.id)), 'queued goals also publish their frozen contract')
  await rm(join(store.stateDir, 'artifacts', GATE_REF))
  await restarted.tick({ config: wfConfig })
  assert.equal(restarted.workflowView(restarted.get(goal.id)).counts.passed, 0)
  assert.equal(restarted.get(goal.id).stopped, true)
  assert.equal(restarted.get(queued.id).state, 'active', 'normal queue promotion still occurs when the previous goal is stopped')
  for (const [index, row] of [goal, queued].entries()) {
    const ledger = restarted.workflowStore(restarted.get(row.id))
    assert.equal(ledger.generation, null)
    assert.equal(await readFile(ledger.file, 'utf8'), original[index])
  }
})

test('ids are allocated only when a goal opens; a cancelled draft never consumes one', async () => {
  const { root, store, config } = await fixture()
  const discarded = await draft(store, { chatId: 'chat-a' })
  assert.equal(await store.removeDraft(discarded.key), true)
  assert.equal(await store.removeDraft(discarded.key), false)

  const first = await store.open(await draft(store, { mode: 'loop' }), config)
  assert.equal(first.id, 'G-000001')
  assert.equal(first.createdAt > 1_600_000_000, true)
  assert.equal(first.stopped, false)
  const second = await store.open(await draft(store, { mode: 'loop' }), config)
  assert.equal(second.id, 'G-000002')
  await rm(root, { recursive: true, force: true })
})

test('candidate confirmation refuses an old unbound page even when the first bind kept revision one', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  await store.confirmWorkflowTarget(goal, { target: 'candidate-A', expectedRevision: 1, expectedTarget: '' })
  await assert.rejects(store.confirmWorkflowTarget(goal, { target: 'candidate-B', expectedRevision: 1, expectedTarget: '' }),
    error => error.httpStatus === 409 && /候选已变/.test(error.message))
  assert.equal(store.workflowStore(goal).ensureLoaded().contract.target, 'candidate-A')
})

test('candidate confirmation cannot overwrite a newer contract after its admission check', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  await store.confirmWorkflowTarget(goal, { target: 'candidate-A' })
  const ledger = store.workflowStore(goal)
  const results = await Promise.all([
    store.confirmWorkflowTarget(goal, { target: 'candidate-late', expectedRevision: 1, expectedTarget: 'candidate-A' })
      .then(value => ({ value }), error => ({ error })),
    store.confirmWorkflowTarget(goal, { target: 'candidate-current', expectedRevision: 1, expectedTarget: 'candidate-A' })
      .then(value => ({ value }), error => ({ error })),
  ])
  const winner = results.find(result => result.value)
  assert.ok(winner, 'one concurrent confirmation must win')
  assert.equal(results.filter(result => result.error?.httpStatus === 409).length, 1)
  assert.equal(ledger.ensureLoaded().contract.target, winner.value.contract.target)
  assert.equal(ledger.ensureLoaded().contract.revision, winner.value.contract.revision)
  assert.equal(store.get(goal.id).workflowRef.contractRevision, winner.value.contract.revision)
})

test('workflow reload waits for an owned mutation instead of resetting its in-memory contract', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  const ledger = store.workflowStore(goal), load = ledger.load.bind(ledger)
  let release, entered, loadStarted = false
  const barrier = new Promise(resolve => { release = resolve }), ready = new Promise(resolve => { entered = resolve })
  const writing = ledger.atomic(async state => { state.contract.target = 'durable-target'; entered(); await barrier; return state })
  await ready
  ledger.load = async () => { loadStarted = true; return load() }
  const reading = store.workflowFor(goal)
  try { assert.equal(loadStarted, false, 'reading must wait for the serialized writer') }
  finally { release(); await Promise.all([writing, reading]); ledger.load = load }
  assert.equal(ledger.ensureLoaded().contract.target, 'durable-target')
  assert.equal(JSON.parse(await readFile(ledger.file, 'utf8')).contract.target, 'durable-target')
})

test('validation-only explicit acceptance binds evidence, rejects stale snapshots and replays idempotently', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, acceptance: 'merged', workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  await store.refreshWorkflow(goal)
  const unsigned = store.project(goal, { config: wfConfig }).progress.conditions[0]
  assert.equal(unsigned.label, '验证报告签收')
  assert.equal(unsigned.state, 'waiting')
  assert.match(unsigned.detail, /本次终点为验证报告签收/)
  assert.doesNotMatch(unsigned.label, /合并|部署/)
  const archived = store.project({ ...goal, state: 'done' }, { config: wfConfig }).progress.conditions[0]
  assert.equal(archived.state, 'unmet', 'archiving without a signature cannot satisfy the report endpoint')
  assert.match(archived.detail, /未签收验证报告/)
  assert.deepEqual(archived.evidence, [])
  store.engine = { state: { tickets: {}, runs: [] }, ctx: {}, goals: store, readConfig: () => ({ config: wfConfig }) }
  await store.confirmWorkflowTarget(goal, { target: 'abc1234' })
  await store.importWorkflowValidations(goal, { requestId: 'initial',
    records: ['AC-ORD-001','AC-ORD-002','AC-ORD-003','AC-ORD-004'].map(id => boundRecord(store, goal, id)) })
  await store.confirmAc(goal.id, { acId: 'AC-ORD-005', result: 'passed', evidence: '实际核对人工 AC' })
  await store.tick({ config: wfConfig })
  await store.tick({ config: wfConfig })
  const view = await store.refreshWorkflow(store.get(goal.id))
  const payload = { requestId: 'accept-1', note: '核对五条证据，签收当前报告', expectedRevision: view.contract.revision,
    expectedTarget: view.contract.target, expectedAcceptanceDigest: view.acceptanceDigest, actor: { kind: 'human', id: 'reviewer' } }
  assert.equal(view.nodes.find(node => node.id === 'accept').status, 'waiting-human')
  await assert.rejects(store.acceptWorkflow(goal, { ...payload, expectedAcceptanceDigest: 'stale' }), /证据已变/)
  await assert.rejects(store.acceptWorkflow(goal, { ...payload, expectedTarget: 'old' }), /候选已变/)
  await rm(join(store.stateDir, 'artifacts', GATE_REF))
  await assert.rejects(store.acceptWorkflow(goal, payload), /证据尚未收口/)
  await writeFile(join(store.stateDir, 'artifacts', GATE_REF), 'all gates passed\n')
  const ledger = store.workflowStore(goal)
  const append = ledger.appendRecord.bind(ledger)
  let commit
  const [source] = (await ledger.listRecords('verification')).records
  ledger.appendRecord = async record => {
    const result = await append(record)
    if (record.decision === 'accept') await append({ ...source, id: 'concurrent-observation',
      attempt: 'concurrent', at: new Date().toISOString() })
    return result
  }
  if (typeof ledger.commitRecord === 'function') {
    commit = ledger.commitRecord.bind(ledger)
    ledger.commitRecord = async (input, validate) => {
      if (input?.decision === 'accept') await append({ ...source, id: 'concurrent-observation',
        attempt: 'concurrent', at: new Date().toISOString() })
      return commit(input, validate)
    }
  }
  await assert.rejects(store.acceptWorkflow(goal, { ...payload, requestId: 'raced-accept' }), /证据已变/)
  ledger.appendRecord = append
  if (commit) ledger.commitRecord = commit
  const racedId = `accept-${createHash('sha256').update('raced-accept').digest('hex').slice(0, 32)}`
  assert.equal((await readdir(ledger.recordsDir)).includes(`${racedId}.json`), false, '失败签收不得残留通过决定原件')
  assert.equal((await ledger.listRecords('decision')).records.some(row => row.id === racedId && row.decision === 'accept'), false)
  assert.notEqual(ledger.ensureLoaded().status, 'completed', 'a concurrently changed evidence set cannot be signed')
  payload.expectedAcceptanceDigest = (await store.refreshWorkflow(goal)).acceptanceDigest
  const accepted = await store.acceptWorkflow(store.get(goal.id), payload)
  assert.equal(accepted.workflow.status, 'completed')
  assert.equal(accepted.workflow.endpoint, 'report-delivered')
  assert.equal(store.get(goal.id).state, 'done')
  const projection = store.project(store.get(goal.id), { config: wfConfig })
  assert.doesNotMatch(projection.nextAction, /还有.*完成条件/)
  assert.equal(projection.progress.conditions[0].label, '验证报告已签收')
  assert.equal(projection.progress.conditions[0].state, 'met')
  assert.match(projection.progress.conditions[0].detail, /未声明合并或部署/)
  const replay = await store.acceptWorkflow(store.get(goal.id), payload)
  assert.equal(replay.replayed, true)
  assert.equal((await store.workflowStore(goal).listRecords('decision')).records.filter(row => row.id === accepted.record.id).length, 1)
  await assert.rejects(store.acceptWorkflow(store.get(goal.id), { ...payload, note: 'different' }), /不同签收内容/)
  const ledgerBeforeRead = await readFile(ledger.file, 'utf8')
  const restarted = new GoalStore({ stateDir: store.stateDir })
  await restarted.load()
  const restored = restarted.project(restarted.get(goal.id), { config: wfConfig })
  assert.equal(restored.progress.passed, 5, 'a completed goal restores its evidence projection without opening validations')
  assert.equal(restored.progress.conditions[0].label, '验证报告已签收')
  assert.equal(restarted.workflowStore(restarted.get(goal.id)).generation, null, 'restoring a read model must not claim the writer generation')
  await restarted.tick({ config: wfConfig })
  assert.equal(await readFile(ledger.file, 'utf8'), ledgerBeforeRead, 'reading a completed workflow must not write the ledger')
  await rm(join(store.stateDir, 'artifacts', GATE_REF))
  await restarted.tick({ config: wfConfig })
  assert.equal(restarted.project(restarted.get(goal.id), { config: wfConfig }).progress.passed, 1,
    'completed goals still recheck artifact availability; only the human observation remains readable')
  assert.equal(await readFile(ledger.file, 'utf8'), ledgerBeforeRead, 'diagnostic evidence refresh is not a new workflow decision')
  const decisionFile = ledger.recordPath(accepted.record.id)
  const decisionOriginal = await readFile(decisionFile, 'utf8')
  for (const [name, change] of [
    ['missing signature original', async () => rm(decisionFile)],
    ['changed signature original', async () => writeFile(decisionFile, JSON.stringify({ ...JSON.parse(decisionOriginal), actor: { id: 'forged' } }))],
  ]) await t.test(name, async () => {
    try {
      await change()
      const invalid = await store.refreshWorkflow(store.get(goal.id))
      assert.equal(invalid.signature, null, 'ledger metadata alone cannot prove a signature')
      assert.match(invalid.signatureProblem, /签收决定原件/)
      const condition = store.project(store.get(goal.id), { config: wfConfig }).progress.conditions[0]
      assert.equal(condition.state, 'unmet')
      assert.match(condition.detail, /签收原件待核对/)
      await assert.rejects(store.acceptWorkflow(store.get(goal.id), { ...payload, requestId: `${payload.requestId}-${name.replace(/\s+/g, '-')}` }), /签收.*原件|目标已收口/)
    } finally {
      await writeFile(decisionFile, decisionOriginal)
      assert.ok((await store.refreshWorkflow(store.get(goal.id))).signature)
    }
  })
})

test('acceptance rereads immutable originals inside the completion transaction and leaves no accept original when rejected', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  store.engine = { state: { tickets: {}, runs: [] }, ctx: {}, goals: store, readConfig: () => ({ config: wfConfig }) }
  const goal = await store.open(await draft(store), wfConfig)
  await store.confirmWorkflowTarget(goal, { target: 'abc1234' })
  await store.importWorkflowValidations(goal, { records: ['AC-ORD-001','AC-ORD-002','AC-ORD-003','AC-ORD-004']
    .map(id => boundRecord(store, goal, id)) })
  await store.confirmAc(goal.id, { acId: 'AC-ORD-005', result: 'passed', evidence: 'isolated synthetic confirmation' })
  await store.tick({ config: wfConfig }); await store.tick({ config: wfConfig })
  const ledger = store.workflowStore(goal), append = ledger.appendRecord.bind(ledger)
  let commit
  const source = (await ledger.listRecords('verification')).records[0]
  const file = ledger.recordPath(source.id), original = await readFile(file, 'utf8')
  for (const damage of ['missing', 'digest']) {
    const view = await store.refreshWorkflow(goal)
    const payload = { requestId: `late-original-${damage}`, note: 'synthetic race regression',
      expectedRevision: view.contract.revision, expectedTarget: view.contract.target, expectedAcceptanceDigest: view.acceptanceDigest }
    const damageOriginal = async () => {
      if (damage === 'missing') await rm(file)
      else await writeFile(file, JSON.stringify({ ...source, observed: 'changed after preflight' }))
    }
    ledger.appendRecord = async record => {
      const result = await append(record)
      if (record.decision === 'accept') await damageOriginal()
      return result
    }
    if (typeof ledger.commitRecord === 'function') {
      commit = ledger.commitRecord.bind(ledger)
      ledger.commitRecord = async (input, validate) => {
        if (input?.decision === 'accept') await damageOriginal()
        return commit(input, validate)
      }
    }
    try {
      await assert.rejects(store.acceptWorkflow(goal, payload), /原件|证据.*变/)
      assert.notEqual(ledger.ensureLoaded().status, 'completed')
      assert.notEqual(store.get(goal.id).state, 'done')
      assert.equal(ledger.ensureLoaded().acceptance, undefined)
      const racedId = `accept-${createHash('sha256').update(payload.requestId).digest('hex').slice(0, 32)}`
      assert.equal((await readdir(ledger.recordsDir)).includes(`${racedId}.json`), false, '失败签收不得残留通过决定原件')
    } finally {
      ledger.appendRecord = append
      if (commit) ledger.commitRecord = commit
      await writeFile(file, original)
    }
  }
})

test('explicit identical import repairs a crash orphan and lets the original signature request complete', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  store.engine = { state: { tickets: {}, runs: [] }, ctx: {}, goals: store, readConfig: () => ({ config: wfConfig }) }
  const goal = await store.open(await draft(store), wfConfig)
  await store.confirmWorkflowTarget(goal, { target: 'abc1234' })
  const inputs = ['AC-ORD-001','AC-ORD-002','AC-ORD-003','AC-ORD-004'].map(id => boundRecord(store, goal, id))
  const importPayload = { requestId: 'crash-import', records: inputs }
  await store.importWorkflowValidations(goal, importPayload)
  await store.confirmAc(goal.id, { acId: 'AC-ORD-005', result: 'passed', evidence: 'isolated fixture confirmation' })
  await store.tick({ config: wfConfig }); await store.tick({ config: wfConfig })
  const ledger = store.workflowStore(goal)
  const original = (await ledger.listRecords('verification')).records.find(row => row.acId === 'AC-ORD-001')
  const bytes = await readFile(ledger.recordPath(original.id), 'utf8')
  await ledger.atomic(state => { state.recordRefs = state.recordRefs.filter(ref => ref.id !== original.id) })
  const beforeRead = await readFile(ledger.file, 'utf8')
  const snapshot = await store.workflowValidationSnapshot(goal)
  assert.equal(await readFile(ledger.file, 'utf8'), beforeRead)
  const payload = { requestId: 'crash-signature', note: 'synthetic orphan recovery', expectedRevision: snapshot.workflow.contract.revision,
    expectedTarget: snapshot.workflow.contract.target, expectedAcceptanceDigest: snapshot.workflow.acceptanceDigest }
  await assert.rejects(store.acceptWorkflow(goal, payload), /契约或证据已变/)
  const originalFiles = (await readdir(ledger.recordsDir)).sort()
  assert.equal(originalFiles.some(name => name.startsWith('accept-')), false, '被拒绝签收不得残留通过决定原件')
  const replayed = await store.importWorkflowValidations(goal, importPayload)
  assert.equal(replayed.replayed, true)
  assert.equal(replayed.created, 0)
  assert.equal(ledger.ensureLoaded().recordRefs.filter(ref => ref.id === original.id).length, 1)
  assert.equal(await readFile(ledger.recordPath(original.id), 'utf8'), bytes)
  const accepted = await store.acceptWorkflow(goal, payload)
  assert.ok(accepted.workflow.signature)
  assert.equal(accepted.workflow.endpoint, 'report-delivered')
  assert.equal(ledger.budgetSummary().agentRuns, 0)
  const afterAccept = (await readdir(ledger.recordsDir)).sort()
  assert.deepEqual(afterAccept.filter(name => !name.startsWith('accept-')), originalFiles,
    'recovery reuses the verification originals without rewriting them')
  assert.deepEqual(afterAccept.filter(name => name.startsWith('accept-')),
    [`${accepted.record.id}.json`], 'a successful signature stores exactly one decision original')
})

test('a second loop goal on the same repository queues; a delivery goal does not', async () => {
  const { root, store, config } = await fixture()
  const active = await store.open(await draft(store), config)
  const queued = await store.open(await draft(store), config)
  assert.equal(active.mode, 'loop')
  assert.equal(queued.state, 'queued')
  assert.equal(queued.phase, '')
  const delivery = await store.open(await draft(store, { mode: 'delivery' }), config)
  assert.equal(delivery.state, 'active')
  await rm(root, { recursive: true, force: true })
})

test('a loop goal with a usable spec starts at round 1; bootstrap is round 0', async () => {
  const { root, store, config } = await fixture()
  const loop = await store.open(await draft(store), config)
  assert.equal(loop.mode, 'loop')
  assert.equal(loop.phase, 'testing')
  assert.equal(loop.round, 1)
  await rm(root, { recursive: true, force: true })
})

test('a scope sent as bare strings is kept: UC entries and AC entries both count', async () => {
  const { root, store, config } = await fixture()
  const byUc = await store.open(await draft(store, { scope: ['UC-ORD'] }), config)
  assert.deepEqual(byUc.scope, [{ uc: 'UC-ORD', acIds: [] }])
  assert.equal(byUc.doneWhen.some(item => item.id === 'all_acs_verified'), true)
  const byAc = await store.addDraft({ objective: '只收一条 AC', repo: 'web', env: 'uat', mode: 'delivery', scope: ['AC-ORD-003'] },
    { repos: [{ id: 'web' }] })
  assert.deepEqual(byAc.scope, [{ uc: '', acIds: ['AC-ORD-003'] }])
  await rm(root, { recursive: true, force: true })
})

test('a missing AC table turns the same goal into bootstrap/delivery, not a second goal', async () => {
  const { root, store, config } = await fixture({ withSpec: false })
  const goal = await store.open(await draft(store), config)
  assert.equal(goal.phase, 'bootstrap')
  assert.equal(goal.mode, 'delivery')
  assert.equal(goal.specs.acCount, 0)
  assert.equal(goal.doneWhen.find(item => item.id === 'all_acs_verified').state, 'unknown')
  assert.equal(store.list().length, 1)
  await rm(root, { recursive: true, force: true })
})

test('an open goal records the spec digest, AC count and participants', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  assert.equal(goal.phase, 'testing')
  assert.equal(goal.specs.acCount, 5)
  assert.equal(goal.specs.digest.length, 64)
  assert.ok(goal.specs.path.endsWith('docs/specs/use-cases'))
  assert.deepEqual(goal.participants, [{ bot: 'beta', role: 'worker' }])
  await rm(root, { recursive: true, force: true })
})

test('groupByType and scopeAcs count scoped ACs per evidence type', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  await store.refreshSpecs(config, { force: true })
  const probe = store.specsOf(goal)
  assert.deepEqual(scopeAcs(probe, [{ uc: 'UC-ORD', acIds: [] }]).map(ac => ac.id),
    ['AC-ORD-001', 'AC-ORD-002', 'AC-ORD-003', 'AC-ORD-004', 'AC-ORD-005'])
  assert.deepEqual(scopeAcs(probe, [{ uc: 'UC-ORD', acIds: ['AC-ORD-003'] }]).map(ac => ac.id), ['AC-ORD-003'])
  const grouped = groupByType(probe.acs, { 'AC-ORD-001': 'passed', 'AC-ORD-003': 'passed' })
  assert.deepEqual(grouped['单测'], { passed: 1, total: 2 })
  assert.deepEqual(grouped['契约'], { passed: 1, total: 1 })
  assert.deepEqual(grouped['人工'], { passed: 0, total: 1 })
  const projection = store.project(goal, { config })
  assert.deepEqual(projection.progress.byType['UAT'], [0, 1])
  assert.equal(projection.progress.total, 5)
  assert.equal(projection.progress.passed, 0)
  // §13.5 ac.confirm needs the waiting human AC named, or the row has nothing to confirm.
  assert.deepEqual(projection.progress.manualPending, [{ id: 'AC-ORD-005', title: '人工确认' }])
  // A single spec file is named as the file; the directory would not tell an operator what is judged.
  assert.equal(projection.specs.path, 'docs/specs/use-cases/orders.md')
  await rm(root, { recursive: true, force: true })
})

test('confirmAc records the human verdict and settles the ac-confirm need', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  await store.refreshSpecs(config, { force: true })
  assert.equal(store.project(goal, { config }).needsHumanKind, 'ac-confirm')
  assert.equal(store.project(goal, { config }).needsHuman, true)
  await store.confirmAc(goal.id, { acId: 'AC-ORD-005', result: 'passed' })
  const projection = store.project(store.get(goal.id), { config })
  assert.equal(projection.progress.passed, 1)
  assert.equal(projection.needsHuman, false)
  assert.equal(projection.needsHumanKind, 'none')
  assert.equal(projection.progress.byType['人工'][0], 1)
  await assert.rejects(() => store.confirmAc(goal.id, { acId: '', result: 'passed' }), /acId/)
  await assert.rejects(() => store.confirmAc('G-999999', { acId: 'X', result: 'passed' }), /未知目标/)
  await assert.rejects(() => store.confirmAc(goal.id, { acId: 'X', result: 'maybe' }), /result/)
  await rm(root, { recursive: true, force: true })
})

test('a range sent as one string keeps every entry instead of being dropped', async () => {
  const { root, store, config } = await fixture()
  const opened = await store.open(await draft(store, { scope: 'UC-ORD-001, AC-ORD-003' }), config)
  assert.deepEqual(store.get(opened.id).scope, [{ uc: 'UC-ORD-001', acIds: [] }, { uc: '', acIds: ['AC-ORD-003'] }])
  await rm(root, { recursive: true, force: true })
})

test('a scope naming a UC the spec does not carry says so instead of showing 0/0', async () => {
  const { root, store, config } = await fixture()
  const opened = await store.open(await draft(store, { scope: [{ uc: 'UC-NOPE', acIds: [] }] }), config)
  const projection = store.project(store.get(opened.id), { config })
  assert.ok(projection.specs.gaps.includes('范围里的 UC-NOPE 在规格里找不到'))
  assert.equal(projection.progress.total, 0)
  await rm(root, { recursive: true, force: true })
})

test('a human verdict settles the condition at once, not at the next tick', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  const before = store.project(store.get(goal.id), { config })
  // Nothing has been verified yet: the AC conditions wait, and a manual AC is what a person owes.
  assert.equal(before.needsHumanKind, 'ac-confirm')
  const manual = store.acsOf(store.get(goal.id)).filter(ac => ac.evidence === '人工')
  for (const ac of manual) await store.confirmAc(goal.id, { acId: ac.id, result: 'passed', evidence: '人工核对过' })
  const after = store.project(store.get(goal.id), { config })
  // No tick ran in between; the projection already reflects the click.
  assert.equal(after.needsHumanKind, 'none')
  const all = after.progress.conditions.find(condition => condition.id === 'all_acs_verified')
  assert.ok(all, 'the all-ACs condition is projected')
  const proven = all.evidence.find(item => item.acId === manual[0].id)
  assert.ok(proven, 'condition evidence carries the AC id for ledger drilldown')
  assert.equal(proven.label, manual[0].id)
  const singleUc = after.progress.conditions.find(condition => String(condition.id).startsWith('uc:'))
  assert.ok(singleUc?.evidence.some(item => item.acId === manual[0].id && item.label === manual[0].id))
  assert.ok(after.progress.passed > before.progress.passed, 'the human pass counts without waiting for a tick')
  assert.match(all.detail, new RegExp(`^${after.progress.passed}/`), 'the condition detail follows the click')
  await rm(root, { recursive: true, force: true })
})

test('a scope naming a use case the table lacks says which one is missing', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop', scope: ['UC-GONE'] }), config)
  const projection = store.project(store.get(goal.id), { config })
  assert.equal(projection.progress.total, 0)
  assert.equal(projection.needsHumanKind, 'ac-unknown')
  assert.match(projection.needsHumanReason, /UC-GONE/)
  assert.match(projection.nextAction, /UC-GONE/)
  await rm(root, { recursive: true, force: true })
})

test('the collab chain lists the Bot that ran a Ticket even when it was configured later', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  const before = store.project(store.get(goal.id), { config }).participants.map(item => item.bot)
  assert.ok(!before.includes('claude'), 'nobody has run this goal yet')
  await store.tick({ config, tickets: [{ id: 'tkt_1', goalId: goal.id, round: 1, status: 'working', bot: 'claude' }] })
  const after = store.project(store.get(goal.id), { config })
  assert.ok(after.participants.some(item => item.bot === 'claude' && item.role === 'worker'))
  assert.equal(new Set(after.participants.map(item => item.bot)).size, after.participants.length)
  // A recorded participant and a Ticket owner with the same id must not appear twice.
  const recorded = store.get(goal.id)
  recorded.participants = [{ bot: 'claude', role: 'reviewer' }]
  const merged = store.project(recorded, { config })
  assert.deepEqual(merged.participants, [{ bot: 'claude', role: 'reviewer' }])
  await rm(root, { recursive: true, force: true })
})

test('the collab chain follows the run that actually carried the Ticket, since Tickets never name a Bot', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  // Real Tickets carry no `bot`: the executor records the routed Bot on the run. Reading only the Ticket hid every Bot
  // that worked the goal after the repository's Bot list changed.
  const tickets = [{ id: 'tkt_run', goalId: goal.id, round: 1, status: 'working' }]
  const runs = [{ id: 'run_1', ticketId: 'tkt_run', startedAt: '2026-12-07T01:00:00.000Z', bot: { id: 'reviewer' } }]
  await store.tick({ config, tickets, runs })
  const projection = store.project(store.get(goal.id), { config, tickets, runs })
  assert.ok(projection.participants.some(item => item.bot === 'reviewer' && item.role === 'worker'))
  // The latest run wins, so a re-run by another Bot names that Bot.
  const rerun = [...runs, { id: 'run_2', ticketId: 'tkt_run', startedAt: '2026-12-07T02:00:00.000Z', bot: { id: 'claude' } }]
  const after = store.project(store.get(goal.id), { config, tickets, runs: rerun })
  assert.ok(after.participants.some(item => item.bot === 'claude'))
  await rm(root, { recursive: true, force: true })
})

test('closing a stopped goal archives it instead of leaving it marked as stopped', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  await store.stop(goal.id)
  await store.close(goal.id)
  assert.equal(store.get(goal.id).state, 'done')
  assert.equal(store.get(goal.id).stopped, false, 'a closed goal is not a stopped goal')
  await rm(root, { recursive: true, force: true })
})

test('“this round” counts this round, not every round the goal has ever had', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  const tickets = [
    { id: 'tkt_r1', goalId: goal.id, round: 1, status: 'merged', acIds: ['AC-ORD-001'], title: '第一轮' },
    { id: 'tkt_r2a', goalId: goal.id, round: 2, status: 'working', acIds: ['AC-ORD-002'], title: '第二轮 A' },
    { id: 'tkt_r2b', goalId: goal.id, round: 2, status: 'queued', acIds: ['AC-ORD-003'], title: '第二轮 B' },
    { id: 'tkt_other', goalId: 'G-999999', round: 2, status: 'working', acIds: [], title: '别的目标' },
  ]
  store.get(goal.id).round = 2
  const projection = store.project(store.get(goal.id), { config, tickets, deployments: [] })
  assert.equal(projection.roundTickets, 2, 'two Tickets carry round 2 for this goal')
  await rm(root, { recursive: true, force: true })
})

test('a stop on a blocked goal is not a one-way door either', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop', maxRounds: 1 }), config)
  // A blocked goal (engine gave up on the round cap) is exactly the one a person stops; the fixture blocks it directly
  // because the tick path that blocks has its own test.
  store.get(goal.id).state = 'blocked'
  store.get(goal.id).blockReason = 'rounds'
  await store.stop(goal.id)
  assert.equal(store.get(goal.id).stopped, true)
  await store.resume(goal.id)
  assert.equal(store.get(goal.id).stopped, false, 'a blocked goal can be resumed')
  assert.equal(store.get(goal.id).blockReason, 'rounds', 'resume does not pretend the block is gone')
  await rm(root, { recursive: true, force: true })
})

test('a spec that renumbers every AC says so instead of asking for N human verdicts', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  const file = join(config.repos[0].repo, 'docs/specs/use-cases/orders.md')
  const header = ['## UC-ORD 下单', '', '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |', '| --- | --- | --- | --- | --- | --- |']
  await writeFile(file, [...header,
    '| AC-ORD-101 | 提交订单 | 正常 | 点击 | 生成订单 | 单测 |',
    '| AC-ORD-102 | 校验金额 | 异常 | 点击 | 报错 | 单测 |',
    '| AC-ORD-103 | 回滚 | 异常 | 点击 | 还原 | 契约 |',
    '| AC-ORD-104 | 记录日志 | 正常 | 点击 | 落库 | 单测 |',
    '| AC-ORD-105 | 群里确认 | 人工 | 人工 | 有人确认 | 人工 |',
  ].join('\n'))
  await store.refreshSpecs(config, { force: true })
  await store.tick({ config, tickets: [], deployments: [] })
  const projection = store.project(store.get(goal.id), { config, tickets: [], deployments: [] })
  assert.equal(projection.needsHumanKind, 'spec-drift')
  assert.match(projection.needsHumanReason, /已不在用例表里/)
  assert.match(projection.nextAction, /用例编号改回来/)
  await rm(root, { recursive: true, force: true })
})

test('the AC source says whether that Ticket passed it or failed it', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  const passing = { id: 'tkt_pass', goalId: goal.id, round: 1, status: 'ready', title: '实现 AC-ORD-002',
    links: { acceptance: { ok: true } } }
  await store.tick({ config, tickets: [passing], deployments: [] })
  assert.equal(store.get(goal.id).acResults['AC-ORD-002'], 'passed')
  const passedYesterday = store.project(store.get(goal.id), { config, tickets: [passing], deployments: [] })
  assert.equal(passedYesterday.acSources.find(item => item.acId === 'AC-ORD-002').result, 'passed', 'the passing Ticket is the source while it holds')
  // A later round fails on the same AC: it is downgraded and its source becomes the failing Ticket.
  const failing = { id: 'tkt_fail', goalId: goal.id, round: 2, status: 'failed', title: '金额校验回归 AC-ORD-002' }
  await store.tick({ config, tickets: [passing, failing], deployments: [] })
  const projection = store.project(store.get(goal.id), { config, tickets: [passing, failing], deployments: [] })
  const second = projection.acSources.find(item => item.acId === 'AC-ORD-002')
  assert.equal(second.ticket, 'tkt_fail', 'the failing Ticket is why this AC is red')
  assert.equal(second.result, 'failed')

  await rm(root, { recursive: true, force: true })
})

test('evidence written for an AC the range no longer covers is not shown as this goal\'s evidence', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  await store.confirmAc(goal.id, { acId: 'AC-ORD-005', result: 'passed', evidence: '导出的合计行与页面一致' })
  const before = store.project(store.get(goal.id), { config, tickets: [], deployments: [] })
  assert.ok(before.acEvidence.some(item => item.acId === 'AC-ORD-005'), 'while it is in range the note is evidence')
  await store.setRange(goal.id, { scope: [{ uc: 'UC-ORD', acIds: ['AC-ORD-001', 'AC-ORD-002'] }] })
  const after = store.project(store.get(goal.id), { config, tickets: [], deployments: [] })
  assert.equal(after.acEvidence.length, 0, 'dropping the AC drops its note from the package too')
  assert.ok(store.get(goal.id).acEvidence?.['AC-ORD-005'], 'but the ledger keeps the record')
  await rm(root, { recursive: true, force: true })
})

test('an AC that vanished from the spec waits for a person, not for a worker', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  // Rewrite the table without AC-ORD-003: the frozen range still lists it.
  await writeFile(join(config.repos[0].repo, 'docs/specs/use-cases/orders.md'), [
    '## UC-ORD 下单', '', '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |', '| --- | --- | --- | --- | --- | --- |',
    '| AC-ORD-001 | 提交订单 | 正常 | 点击 | 生成订单 | 单测 |',
    '| AC-ORD-002 | 校验金额 | 异常 | 点击 | 报错 | 单测 |',
    '| AC-ORD-004 | 回滚 | 异常 | 点击 | 还原 | 契约 |',
    '| AC-ORD-005 | 群里确认 | 人工 | 人工 | 有人确认 | 人工 |',
  ].join('\n'))
  await store.refreshSpecs(config, { force: true })
  const gone = store.acsOf(store.get(goal.id)).find(ac => ac.id === 'AC-ORD-003')
  assert.ok(gone, 'the frozen range keeps it')
  assert.equal(gone.evidence, '人工', 'a row nobody can read is not machine-verifiable')
  const projection = store.project(store.get(goal.id), { config, tickets: [], deployments: [] })
  assert.ok(projection.progress.manualPending.some(item => item.id === 'AC-ORD-003'), 'and it shows up as pending for a person')
  await rm(root, { recursive: true, force: true })
})

test('the range entry says what moved, not just that something did (§13.2)', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  await store.setRange(goal.id, { scope: [{ uc: 'UC-ORD', acIds: ['AC-ORD-002'] }], maxRounds: 12 })
  const range = store.get(goal.id).activity.filter(item => item.kind === 'range').at(-1)
  assert.match(range.text, /已调整：范围 UC-ORD AC-ORD-002；轮次上限 12/)
  // A change that never touched the range must not claim it did — the old entry said 「范围已调整」 for a maxTickets bump.
  await store.setRange(goal.id, { maxTickets: 6 })
  const second = store.get(goal.id).activity.filter(item => item.kind === 'range').at(-1)
  assert.match(second.text, /已调整：工单上限 6/)
  assert.doesNotMatch(second.text, /范围/)
  // A long scope is cut, because these rows live in state and get rendered one line at a time.
  await store.setRange(goal.id, { scope: [{ uc: 'UC-ORD', acIds: ['AC-ORD-001', 'AC-ORD-002', 'AC-ORD-003', 'AC-ORD-004', 'AC-ORD-005'] }] })
  const third = store.get(goal.id).activity.filter(item => item.kind === 'range').at(-1)
  assert.ok(third.text.length <= 160, 'the entry stays one line')
  await rm(root, { recursive: true, force: true })
})

test('a range change is also the way back from a stop, as the notice promises', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  await store.stop(goal.id)
  assert.equal(store.get(goal.id).stopped, true)
  await store.setRange(goal.id, { maxRounds: 7 })
  assert.equal(store.get(goal.id).stopped, false, 'the goal is running again')
  assert.ok(store.get(goal.id).activity.some(item => item.kind === 'resume'), 'and the timeline says why')
  // resume() itself is idempotent and refuses a closed goal.
  await store.stop(goal.id)
  await store.resume(goal.id)
  assert.equal(store.get(goal.id).stopped, false)
  await store.close(goal.id)
  await assert.rejects(() => store.resume(goal.id), /已收口/)
  await rm(root, { recursive: true, force: true })
})

test('the same correction twice in a row is one instruction', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  await store.addCorrection(goal.id, { text: '不要动结算模块', kind: 'negate' })
  const again = await store.addCorrection(goal.id, { text: '不要动结算模块', kind: 'negate' })
  assert.equal(again.duplicate, true)
  assert.equal(store.get(goal.id).corrections.length, 1, 'one line, not two')
  // A different wording is a different instruction, even with the same kind.
  await store.addCorrection(goal.id, { text: '不要碰结算模块', kind: 'negate' })
  assert.equal(store.get(goal.id).corrections.length, 2)
  await rm(root, { recursive: true, force: true })
})

test('closing or stopping twice does not write the same line into the timeline again', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  await store.stop(goal.id)
  await store.stop(goal.id)
  const stoppedLines = store.get(goal.id).activity.filter(item => item.kind === 'stop')
  assert.equal(stoppedLines.length, 1, 'one stop, one line')
  await store.close(goal.id)
  const closedAt = store.get(goal.id).updatedAt
  await store.close(goal.id)
  const closes = store.get(goal.id).activity.filter(item => item.kind === 'close')
  assert.equal(closes.length, 1)
  assert.equal(store.get(goal.id).updatedAt, closedAt, 'a second close does not move the timestamp')
  await rm(root, { recursive: true, force: true })
})

test('a closed goal takes no verdict flip and no new correction', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'delivery' }), config)
  await store.tick({ config, tickets: [{ id: 'tkt_d', goalId: goal.id, title: '上线', status: 'deployed', round: 1 }],
    deployments: [{ ticket: 'tkt_d', state: 'deployed' }] })
  assert.equal(store.get(goal.id).state, 'done')
  await assert.rejects(() => store.confirmAc(goal.id, { acId: 'AC-ORD-005', result: 'passed' }), /已收口/)
  await assert.rejects(() => store.addCorrection(goal.id, { text: '再加一条', kind: 'augment' }), /已收口/)
  assert.equal(store.get(goal.id).acResults?.['AC-ORD-005'], undefined, 'the signed record is untouched')
  assert.equal((store.get(goal.id).corrections ?? []).length, 0)
  await rm(root, { recursive: true, force: true })
})

test('a closed goal is not rewritten by a range change (§12: the new range starts a new goal)', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  await store.stop(goal.id)
  await store.close(goal.id)
  const before = { ...store.get(goal.id), scope: JSON.parse(JSON.stringify(store.get(goal.id).scope)) }
  await assert.rejects(() => store.setRange(goal.id, { scope: ['AC-ORD-002'], maxRounds: 9 }),
    error => error.httpStatus === 409 && /目标已收口/.test(error.message))
  const after = store.get(goal.id)
  assert.deepEqual(after.scope, before.scope, 'the closed scope is untouched')
  assert.equal(after.maxRounds, before.maxRounds)
  await rm(root, { recursive: true, force: true })
})

test('a closed goal cannot be stopped after the fact', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  await store.close(goal.id)
  await assert.rejects(() => store.stop(goal.id),
    error => error.httpStatus === 409 && /目标已收口/.test(error.message))
  assert.equal(store.get(goal.id).stopped, false)
  await rm(root, { recursive: true, force: true })
})

test('a goal whose repository was removed says so instead of asking for a spec table', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  store.config = { repos: [] }
  const missing = store.project(store.get(goal.id), { config: { repos: [] } })
  assert.equal(missing.needsHumanKind, 'repo-missing')
  assert.equal(missing.needsHuman, true)
  assert.match(missing.nextAction, /目标的仓库不在配置里/)
  assert.match(missing.needsHumanReason, /改范围或恢复仓库/)
  // Without a configuration the store cannot tell「no repos」from「this repo is gone」, so it stays quiet.
  assert.equal(store.project(store.get(goal.id)).needsHumanKind, 'spec-missing')
  await rm(root, { recursive: true, force: true })
})

test('a verdict for an AC this goal does not verify is refused, not filed', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  await assert.rejects(() => store.confirmAc(goal.id, { acId: 'AC-NOT-HERE', result: 'passed' }), /未知 AC：AC-NOT-HERE/)
  assert.equal(store.get(goal.id).acResults?.['AC-NOT-HERE'], undefined)
  await rm(root, { recursive: true, force: true })
})

test('every completion condition carries a sentence, not an empty detail', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  const projection = store.project(store.get(goal.id), { config })
  const missing = projection.progress.conditions.filter(condition => !String(condition.detail ?? '').trim())
  assert.deepEqual(missing.map(condition => condition.id), [], 'each condition says why it is where it is')
  const deploy = projection.progress.conditions.find(condition => condition.id === 'uat_deployed_ok')
  assert.match(deploy.detail, /等一次成功部署|合并即验收/)
  const all = projection.progress.conditions.find(condition => condition.id === 'all_acs_verified')
  assert.match(all.detail, /\d+\/\d+ 条通过/)
  await rm(root, { recursive: true, force: true })
})

test('a converging round with no Ticket says to open one instead of implying work is in flight', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  const projection = store.project(store.get(goal.id), { config })
  assert.equal(projection.phase, 'testing')
  // The sheet still has a manual AC owing a verdict: that outranks「还没有工单」, because only a person can unblock it.
  assert.match(projection.nextAction, /等待人工确认/)
  // §5.4: the sentence names the ACs, so nobody has to hunt the queue for which row owes a verdict.
  assert.match(projection.nextAction, /AC-ORD-005/);
  for (const ac of store.acsOf(store.get(goal.id)).filter(item => item.evidence === '人工')) {
    await store.confirmAc(goal.id, { acId: ac.id, result: 'passed' })
  }
  const noTicket = store.project(store.get(goal.id), { config })
  assert.match(noTicket.nextAction, /范围内还没有工单/)
  assert.match(noTicket.nextAction, /面板不会替你拆单/)
  // Once a Ticket is linked (tick rebuilds the link table), the sentence goes back to counting evidence.
  const ticket = { id: 'tkt_x', goalId: goal.id, status: 'working', title: '按 UC 实测', updatedAt: 1 }
  store.linked.set(goal.id, [ticket])
  const withTicket = store.project(store.get(goal.id), { config })
  assert.match(withTicket.nextAction, /条 AC 有通过证据/)
  store.linked.delete(goal.id)
  await rm(root, { recursive: true, force: true })
})

test('a human verdict keeps what the person checked, and the next round can read it', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  await store.refreshSpecs(config, { force: true })
  await store.confirmAc(goal.id, { acId: 'AC-ORD-005', result: 'failed', evidence: '  导出的合计行少了两分钱  ' })
  const saved = store.get(goal.id)
  assert.equal(saved.acResults['AC-ORD-005'], 'failed')
  assert.equal(saved.acEvidence['AC-ORD-005'].text, '导出的合计行少了两分钱')
  assert.ok(saved.acEvidence['AC-ORD-005'].at > 0)
  assert.match(saved.activity.at(-1).text, /AC-ORD-005 人工确认：不通过 · 导出的合计行少了两分钱/)
  // §13.5: the note travels on the projection so the page can read it back as evidence.
  const projection = store.project(saved, { config })
  assert.deepEqual(projection.acEvidence.map(item => item.acId), ['AC-ORD-005'])
  assert.equal(projection.acEvidence[0].text, '导出的合计行少了两分钱')
  // The note is bounded: one paste cannot grow goals.json past the round's budget.
  await store.confirmAc(goal.id, { acId: 'AC-ORD-005', result: 'passed', evidence: 'x'.repeat(2000) })
  assert.equal(store.get(goal.id).acEvidence['AC-ORD-005'].text.length, 1000)
  await rm(root, { recursive: true, force: true })
})

test('stop then close: stopped projects as needsHuman=stopped, closed projects as done', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  await store.stop(goal.id, { note: '先停下' })
  const stopped = store.project(store.get(goal.id), { config })
  assert.equal(stopped.stopped, true)
  assert.equal(stopped.needsHuman, true)
  assert.equal(stopped.needsHumanKind, 'stopped')
  assert.deepEqual(stopped.actions, ['goal.resume', 'goal.close', 'goal.range', 'goal.notify', 'correction.create', 'goal.delete'])
  await store.close(goal.id)
  const closed = store.project(store.get(goal.id), { config })
  assert.equal(closed.state, 'done')
  assert.deepEqual(closed.actions, [])
  await rm(root, { recursive: true, force: true })
})

test('a queued goal cancels but an active one refuses', async () => {
  const { root, store, config } = await fixture()
  await store.open(await draft(store), config)
  const queued = await store.open(await draft(store), config)
  assert.deepEqual(await store.cancel(queued.id), { removed: true, id: queued.id })
  assert.equal(store.list().length, 1)
  await assert.rejects(() => store.cancel(store.list()[0].id), /只有排队中的目标可以取消/)
  await assert.rejects(() => store.cancel('G-999999'), /未知目标/)
  await rm(root, { recursive: true, force: true })
})

test('tick links tickets, marks their AC passed and records which ticket carried it', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  assert.equal(fingerprintOf(' A   b '), fingerprintOf('a b'))
  const result = await store.tick({
    config,
    // `ready`: the run ended (a round advances when its Tickets settle, not when they are merely cut).
    tickets: [{ id: 'tkt_1', goalId: goal.id, title: '实现 AC-ORD-001', status: 'ready', round: 1,
      links: { acceptance: { ok: true } } }],
    deployments: [],
  })
  assert.equal(result.changed, true)
  const loaded = store.get(goal.id)
  assert.equal(loaded.round, 2)
  // The Ticket was accepted, but one AC out of the range is all it proved: verifying, not verdict.
  assert.equal(loaded.phase, 'verifying')
  assert.deepEqual(loaded.acSources['AC-ORD-001'], { kind: 'ticket', ticket: 'tkt_1', at: null })
  assert.equal(loaded.acResults['AC-ORD-001'], 'passed')
  const projection = store.project(loaded, { config })
  assert.equal(projection.progress.passed, 1)
  assert.equal(projection.phase, 'verifying')
  assert.deepEqual(projection.acSources.find(item => item.acId === 'AC-ORD-001'), { acId: 'AC-ORD-001', kind: 'ticket', ticket: 'tkt_1', at: null, result: 'passed' })
  // A failed Ticket becomes one issue per fingerprint, not one per tick.
  const failed = { id: 'tkt_2', goalId: goal.id, title: '失败的实现', status: 'failed', round: 2 }
  await store.tick({ config, tickets: [failed], deployments: [] })
  await store.tick({ config, tickets: [failed], deployments: [] })
  assert.equal(store.get(goal.id).issues.length, 1)
  await rm(root, { recursive: true, force: true })
})

test('a goal past acceptance but short of full verification says what is still missing', async () => {
  const { root, store, config } = await fixture()
  // Range limited to the two 单测 ACs: no human queue, so the 等验收 sentence is the only thing standing between the
  // person and a goal that looks stuck.
  const goal = await store.open(await draft(store, { mode: 'loop', scope: ['AC-ORD-001', 'AC-ORD-002'] }), config)
  await store.tick({ config, tickets: [{ id: 'tkt_1', goalId: goal.id, title: '实现 AC-ORD-001', status: 'ready', round: 1,
    links: { acceptance: { ok: true } } }], deployments: [] })
  const projection = store.project(store.get(goal.id), { config })
  assert.equal(projection.phase, 'verifying')
  assert.match(projection.nextAction, /已合并并验收通过，但范围内还有 1 条 AC 没有通过证据/)
  await rm(root, { recursive: true, force: true })
})

test('an AC that leaves the table while others stay says which one left, not just "there is a manual AC"', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop', scope: ['AC-ORD-001', 'AC-ORD-002'] }), config)
  // AC-ORD-002 is gone from the table: the frozen range still holds it, and only a person can decide what it now means.
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC.replace(/\| AC-ORD-002 .*\n/, ''))
  await store.refreshSpecs(config, { force: true })
  const projection = store.project(store.get(goal.id), { config })
  assert.equal(projection.needsHumanKind, 'ac-confirm')
  assert.match(projection.needsHumanReason, /1 条 AC 已不在用例表里（AC-ORD-002）/)
  assert.match(projection.nextAction, /AC-ORD-002/)
  await rm(root, { recursive: true, force: true })
})

test('a spec that does not parse puts the file and line into the next step, not only into the banner', async () => {
  const { root, store, config } = await fixture()
  // A duplicate AC id breaks the table at line 7 (1-based): the banner names it, and so must the next step.
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC.replace('| AC-ORD-002 |', '| AC-ORD-001 |'))
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  await store.refreshSpecs(config, { force: true })
  const projection = store.project(store.get(goal.id), { config })
  assert.equal(projection.specs.state, 'parse-error')
  assert.match(projection.nextAction, /docs\/specs\/use-cases\/orders\.md:\d+/)
  await rm(root, { recursive: true, force: true })
})

test('deploy evidence settles the condition, a delivery goal then closes, and round overflow blocks', async () => {
  const { root, store, config } = await fixture()
  // A deployment alone does not close a loop goal: its AC condition is still waiting for evidence.
  const loop = await store.open(await draft(store), config)
  await store.tick({ config, tickets: [{ id: 'tkt_9', goalId: loop.id, title: '上线', status: 'deployed', round: 1 }],
    deployments: [{ ticket: 'tkt_9', state: 'deployed' }] })
  const waiting = store.project(store.get(loop.id), { config })
  assert.equal(waiting.state, 'active')
  assert.equal(waiting.progress.conditions.find(item => item.id === 'uat_deployed_ok').state, 'met')
  assert.equal(waiting.progress.conditions.find(item => item.id === 'all_acs_verified').state, 'waiting')

  // A delivery goal has no AC contract: the same deploy evidence closes it.
  const closed = await store.open(await draft(store, { mode: 'delivery' }), config)
  assert.equal(closed.mode, 'delivery')
  await store.tick({ config, tickets: [{ id: 'tkt_8', goalId: closed.id, title: '上线', status: 'deployed', round: 1 }],
    deployments: [{ ticket: 'tkt_8', state: 'deployed' }] })
  const done = store.project(store.get(closed.id), { config })
  assert.equal(done.state, 'done')
  assert.equal(done.progress.conditions.find(item => item.id === 'uat_deployed_ok').state, 'met')

  // A `merged` repository settles on the merge, not on a deploy job.
  const merged = { repos: [{ id: 'm', repo: root, acceptance: 'merged' }] }
  const mergeDraft = await store.addDraft({ objective: '合入即完成', repo: 'm', env: 'uat', mode: 'delivery' }, merged)
  const mergeGoal = await store.open(mergeDraft, merged)
  await store.tick({ config: merged, tickets: [{ id: 'tkt_m', goalId: mergeGoal.id, title: 'x', status: 'merged' }], deployments: [] })
  assert.equal(store.project(store.get(mergeGoal.id), { config: merged }).state, 'done')

  const limited = await store.open(await draft(store, { repo: 'web', mode: 'delivery', maxRounds: 2 }), config)
  await store.tick({ config, tickets: [{ id: 'tkt_3', goalId: limited.id, title: 'x', status: 'failed', round: 9 }], deployments: [] })
  const blocked = store.project(store.get(limited.id), { config })
  assert.equal(blocked.state, 'blocked')
  // Lowering the cap never rewrites the round the ledger reached (a delivery goal stays at 第 0 轮).
  assert.equal(blocked.round, 0)
  assert.equal(blocked.needsHuman, true)
  assert.equal(blocked.needsHumanKind, 'round-limit')
  assert.deepEqual(blocked.actions, ['goal.stop', 'goal.range', 'goal.notify', 'correction.create', 'goal.delete'])
  assert.match(blocked.nextAction, /调高轮次上限/, 'round-limit names the one lever that changes the count')
  // §13.8: 追加纠偏 was in this sentence and changes nothing about rounds already run.
  await store.addCorrection(limited.id, { text: '少跑几轮', kind: 'negate' })
  assert.equal(store.project(store.get(limited.id), { config }).state, 'blocked')
  await store.setRange(limited.id, { maxRounds: 12 })
  await store.tick({ config, tickets: [{ id: 'tkt_3', goalId: limited.id, title: 'x', status: 'failed', round: 9 }],
    deployments: [] })
  assert.notEqual(store.get(limited.id).state, 'blocked', 'a raised round cap unblocks on the next tick')
  await rm(root, { recursive: true, force: true })
})

test('corrections and range edits persist and appear in the projection', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  await store.addCorrection(goal.id, { text: '不要动结算模块', kind: 'negate' })
  await store.setRange(goal.id, { scope: [{ uc: 'UC-ORD', acIds: ['AC-ORD-001'] }], maxRounds: 3 })
  const loaded = store.get(goal.id)
  assert.equal(loaded.corrections.length, 1)
  assert.equal(loaded.corrections[0].kind, 'negate')
  assert.equal(loaded.maxRounds, 3)
  await store.refreshSpecs(config, { force: true })
  const projection = store.project(loaded, { config })
  assert.equal(projection.progress.total, 1)
  assert.equal(projection.scope[0].uc, 'UC-ORD')
  await rm(root, { recursive: true, force: true })
})

test('the corrections a goal carries are readable newest first, with their kind', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  await store.addCorrection(goal.id, { text: '金额保留两位小数', kind: 'augment' })
  await store.addCorrection(goal.id, { text: '不要动结算模块', kind: 'negate' })
  assert.deepEqual(store.correctionsFor(goal.id), ['否定：不要动结算模块', '补充：金额保留两位小数'])
  assert.deepEqual(store.correctionsFor(goal.id, 1), ['否定：不要动结算模块'])
  // An unknown goal is an empty list, not a throw: the brief builder must not take a ticket down with it.
  assert.deepEqual(store.correctionsFor('G-999999'), [])
  await rm(root, { recursive: true, force: true })
})

test('a corrupt goals.json is backed up and replaced by an empty document', async () => {
  const { root, store, config } = await fixture()
  await store.open(await draft(store), config)
  await writeFile(join(root, 'state/goals.json'), '{not json')
  const reloaded = new GoalStore({ stateDir: join(root, 'state') })
  const outcome = await reloaded.load()
  assert.equal(outcome.corrupt, true)
  assert.deepEqual(reloaded.list(), [])
  const names = await readdir(join(root, 'state'))
  assert.ok(names.some(name => name.startsWith('goals.corrupt-')))
  await rm(root, { recursive: true, force: true })
})

test('index recovery notice survives new goals and restarts until a verified original index is restored', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  const original = await store.open(await draft(store), wfConfig)
  const rootBytes = await readFile(store.file, 'utf8'), ledgerFile = store.workflowStore(original).file
  const ledgerBytes = await readFile(ledgerFile, 'utf8')
  await writeFile(store.file, '{damaged original')
  const restarted = new GoalStore({ stateDir: store.stateDir })
  await restarted.load()
  assert.equal(restarted.state.recovery?.kind, 'corrupt-index')
  assert.match(restarted.state.recovery.backup, /^goals\.corrupt-\d+\.json$/)
  assert.equal(await readFile(join(store.stateDir, restarted.state.recovery.backup), 'utf8'), '{damaged original')
  const view = Engine.prototype.goalsView.call({ goals: restarted, state: { tickets: {} }, goalContext: () => ({ runs: [] }) })
  assert.deepEqual(view.goals, [])
  assert.deepEqual(view.recovery, restarted.state.recovery)
  const next = await restarted.open(await draft(restarted), wfConfig)
  assert.equal(next.id, 'G-000002')
  const again = new GoalStore({ stateDir: store.stateDir })
  await again.load()
  assert.deepEqual(again.state.recovery, restarted.state.recovery)
  assert.equal(await readFile(ledgerFile, 'utf8'), ledgerBytes)
  await writeFile(store.file, rootBytes)
  await again.load()
  assert.equal(again.state.recovery, undefined)
  assert.equal(again.get(original.id).id, original.id)
  assert.equal(await readFile(ledgerFile, 'utf8'), ledgerBytes)
})

test('missing index with retained workflow directories warns, while first use has no recovery notice', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  assert.equal(store.state.recovery, undefined)
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  const file = store.workflowStore(goal).file, bytes = await readFile(file, 'utf8')
  await rm(store.file)
  const restarted = new GoalStore({ stateDir: store.stateDir })
  await restarted.load()
  assert.equal(restarted.state.recovery?.kind, 'missing-index')
  assert.equal(restarted.state.recovery.backup, null)
  assert.equal(await readFile(file, 'utf8'), bytes)
  const again = new GoalStore({ stateDir: store.stateDir })
  await again.load()
  assert.deepEqual(again.state.recovery, restarted.state.recovery)
})

test('notes are written to bot-notes with a sanitized bot id', async () => {
  const { root, store } = await fixture()
  const path = await store.saveNotes({ botId: '../beta!', text: '下一轮注意' })
  assert.ok(path.endsWith('bot-notes/beta.md'))
  assert.equal((await readFile(path, 'utf8')).trim(), '下一轮注意')
  await assert.rejects(() => store.saveNotes({ botId: '!!!', text: 'x' }), /botId/)
  await rm(root, { recursive: true, force: true })
})

test('standing notes read back for the editor, and an unwritten bot answers empty', async () => {
  const { root, store } = await fixture()
  assert.equal(await store.notesFor('alpha'), '')
  await store.saveNotes({ botId: 'alpha', text: '合计行走金额列' })
  assert.equal((await store.notesFor('alpha')).trim(), '合计行走金额列')
  assert.equal(await store.notesFor('beta'), '')
  await rm(root, { recursive: true, force: true })
})

test('a bootstrap goal whose spec still fails to parse does not close on the drafting ticket deployment', async () => {
  const { root, store, config } = await fixture({ withSpec: false })
  await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'), [
    '# 草稿', '', '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |', '| --- | --- | --- | --- | --- | --- |',
    '| AC-ORD-001 | 标题 | 场景 | 动作 | 预期 |',
  ].join('\n'))
  const goal = await store.open(await draft(store, { mode: 'delivery' }), config)
  assert.equal(goal.mode, 'delivery')
  assert.equal(goal.phase, 'bootstrap')
  await store.tick({ config, tickets: [{ id: 'tkt_draft', goalId: goal.id, title: '起草用例规格：x',
    status: 'deployed', round: 0, links: { deployment: { status: 'success', matchesHead: true }, acceptance: { ok: true } } }],
    deployments: [{ ticket: 'tkt_draft', state: 'deployed', accepted: true, deployStatus: 'success', matchesHead: true }] })
  const after = store.get(goal.id)
  assert.equal(after.state, 'active', 'the spec-drafting merge is not the goal delivered')
  assert.equal(after.phase, 'bootstrap')
  assert.equal(after.doneWhen.find(item => item.id === 'uat_deployed_ok').state, 'waiting')
  assert.equal(after.activity.some(entry => entry.kind === 'verdict'), false)
  assert.equal(after.activity.some(entry => entry.kind === 'deploy'), false)
  const projection = store.project(after, { config })
  assert.equal(projection.needsHumanKind, 'spec-parse-error')
  // Once a real table parses, the same goal becomes loop and only then can evidence close it.
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC)
  await store.refreshSpecs(config, { force: true })
  await store.tick({ config, tickets: [{ id: 'tkt_draft', goalId: goal.id, title: '起草用例规格：x', status: 'deployed', round: 1 }],
    deployments: [{ ticket: 'tkt_draft', state: 'deployed', accepted: true, deployStatus: 'success', matchesHead: true }] })
  const converted = store.get(goal.id)
  assert.equal(converted.mode, 'loop')
  assert.equal(converted.phase, 'verifying')
  assert.notEqual(converted.state, 'done', 'a loop goal needs AC evidence, not only a merge')
  await rm(root, { recursive: true, force: true })
})

test('a delivery verdict says it was a delivery, not every scoped AC passing', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'delivery' }), config)
  await store.tick({ config, tickets: [{ id: 'tkt_done', goalId: goal.id, title: '上线', status: 'deployed', round: 1 }],
    deployments: [{ ticket: 'tkt_done', state: 'deployed' }] })
  const done = store.get(goal.id)
  assert.equal(done.state, 'done')
  const verdict = done.activity.at(-1)
  assert.equal(verdict.kind, 'verdict')
  assert.equal(verdict.textI18n?.code, 'goals.activity.verdict-delivery')
  assert.match(verdict.text, /交付已验收/)
  assert.doesNotMatch(verdict.text, /范围内 AC 都有通过证据/)
  const doneView = store.project(done, { config })
  assert.equal(doneView.nextActionI18n?.code, 'goals.next.done-delivery')
  assert.match(doneView.nextAction, /交付已验收/)
  assert.doesNotMatch(doneView.nextAction, /范围内 AC 都有通过证据/)
  await rm(root, { recursive: true, force: true })
})

test('a bootstrapping delivery goal turns into a loop goal when the spec lands', async () => {
  const { root, store, config } = await fixture({ withSpec: false })
  const goal = await store.open(await draft(store), config)
  assert.equal(goal.mode, 'delivery')
  assert.equal(goal.phase, 'bootstrap')
  // The spec MR merges: the same repository now parses an AC table.
  await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC)
  await store.refreshSpecs(config, { force: true })
  const ticked = await store.tick({ config, tickets: {}, deployments: new Map(), now: Date.now() + 60_000 })
  assert.equal(ticked.changed, true)
  const promoted = store.get(goal.id)
  assert.equal(promoted.id, goal.id)
  assert.equal(promoted.mode, 'loop')
  assert.equal(promoted.phase, 'testing')
  assert.equal(promoted.round, 1)
  assert.equal(promoted.specs.acCount, 5)
  // §13.3: the merge is one event in the ledger, and the range it froze is the table as it stood then — not a promise to
  // re-read it every round. Both are what the cockpit's「规格已合入」line and the 0/5 progress are drawn from.
  assert.deepEqual(promoted.specs.acIds, ['AC-ORD-001', 'AC-ORD-002', 'AC-ORD-003', 'AC-ORD-004', 'AC-ORD-005'])
  assert.match(promoted.activity.map(entry => entry.text).join('\n'), /用例规格已合入（5 条 AC）：转为收敛目标，第 1 轮开始/)
  assert.equal(promoted.activity.filter(entry => entry.kind === 'spec-merged').length, 1, 'the merge is recorded once')
  // §13.2「群内动态」: the sheet's activity section reads the projection, so the ledger has to travel on it — the merge line
  // is written for people to read, and a panel that only ever showed corrections hid it.
  const shown = store.project(promoted, { config }).activity
  assert.deepEqual(shown.map(entry => entry.kind), ['open', 'spec-merged'])
  assert.match(shown.at(-1).text, /用例规格已合入（5 条 AC）/)
  assert.ok(shown.every(entry => Number.isFinite(entry.at) && entry.text), 'every row carries a time and a sentence')
  await rm(root, { recursive: true, force: true })
})

test('a bootstrap goal opened on one AC freezes that AC, not the whole table the spec MR brings', async () => {
  // §13.1 + §13.3: the range is decided at open time, and the merged table only fills it in. A goal that was narrowed to
  // AC-ORD-002 must converge one AC and stop, not silently become a five-AC goal when the drafted table lands.
  const { root, store, config } = await fixture({ withSpec: false })
  const goal = await store.open(await draft(store, { scope: [{ uc: 'UC-ORD', acIds: ['AC-ORD-002'] }] }), config)
  assert.equal(goal.phase, 'bootstrap')
  await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC)
  await store.refreshSpecs(config, { force: true })
  await store.tick({ config, tickets: {}, deployments: new Map(), now: Date.now() + 60_000 })
  const promoted = store.get(goal.id)
  assert.equal(promoted.mode, 'loop')
  assert.equal(promoted.round, 1)
  assert.equal(promoted.specs.acCount, 5, 'the table it froze is the whole file')
  assert.deepEqual(promoted.specs.acIds, ['AC-ORD-002'], 'but the range is the AC that was asked for')
  const projection = store.project(promoted, { config })
  assert.equal(projection.progress.total, 1)
  // `specs` carries the one AC the sheet lists and confirms; the table it came from is 5 rows.
  assert.equal(projection.specs.scopeAcCount, 1)
  assert.deepEqual(projection.specs.acs.map(item => item.id), ['AC-ORD-002'])
  await rm(root, { recursive: true, force: true })
})

test('a delivery goal stays at round 0 while it bootstraps the spec', async () => {
  const { root, store, config } = await fixture({ withSpec: false })
  // No AC table in the repo: opening the goal forces delivery/bootstrap (§13.3), not an invented round.
  const goal = await store.open(await draft(store), config)
  assert.equal(goal.mode, 'delivery')
  assert.equal(goal.phase, 'bootstrap')
  assert.equal(goal.round, 0)
  const ticked = await store.tick({ config, tickets: {}, deployments: new Map(), now: Date.now() + 60_000 })
  assert.equal(ticked.changed, false)
  assert.equal(store.get(goal.id).round, 0)
  await rm(root, { recursive: true, force: true })
})

test('the stall notice repeats only after the phase moves or a day passes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sa-goals-stall-'))
  const store = new GoalStore({ stateDir: dir, log: () => {} })
  // A stale active goal: last activity two days ago, so `stalled` looks at the report marker instead of the clock.
  const goal = {
    id: 'G-000400', objective: '静默目标', repo: 'demo', env: 'uat', mode: 'loop', state: 'active', phase: 'fixing', round: 2,
    scope: [], doneWhen: [], issues: [], activity: [], corrections: [], participants: [],
    maxRounds: 5, maxTickets: 8, chatId: 'chat-1', updatedAt: 1_000,
  }
  await writeFile(join(dir, 'goals.json'), JSON.stringify({ version: 1, next: 401, goals: [goal], pending: [] }))
  const now = 2_000_000
  const first = await store.stalled(now)
  assert.equal(first.length, 1)
  await store.markReported('G-000400', now, first[0].key)
  assert.equal((await store.stalled(now + 60)).length, 0, 'the same phase does not re-send inside a day')
  // The round advanced while the goal stayed idle: the old sentence no longer describes it, so it speaks once more.
  await store.atomic(state => {
    const item = state.goals.find(entry => entry.id === 'G-000400')
    item.round = 3
    return item
  })
  assert.equal((await store.stalled(now + 120)).length, 1)
  // And after that, quiet again until a day passes.
  await store.markReported('G-000400', now + 120, (await store.stalled(now + 120))[0].key)
  assert.equal((await store.stalled(now + 180)).length, 0)
  assert.equal((await store.stalled(now + 90_000)).length, 1)
})

test('a queued loop goal starts its first round when it is promoted, however it is promoted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sa-goals-promote-'))
  const repo = join(dir, 'repo')
  await mkdir(join(repo, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(repo, 'docs/specs/use-cases/orders.md'), SPEC)
  const config = { repos: [{ id: 'demo', name: 'Demo', repo, verifyMode: 'manual', acceptance: 'merged' }],
    executor: {}, notify: {}, octo: {} }
  const store = new GoalStore({ stateDir: dir, log: () => {} })
  await store.load()
  const open = objective => store.open({ objective, repo: 'demo', env: 'uat', mode: 'loop', maxRounds: 5, maxTickets: 8, config })
  const finish = id => store.atomic(state => {
    const goal = state.goals.find(item => item.id === id)
    goal.state = 'done'
    goal.mode = 'delivery'
    return goal
  })
  // Two loop goals in one repository: the second queues behind the first.
  const first = await open('先跑的那个')
  const second = await open('排在后面的')
  assert.equal(second.state, 'queued')
  await finish(first.id)
  // Promoted by hand: round 1, not the round 0 a bootstrap keeps.
  await store.promote(second.id)
  assert.equal(store.get(second.id).state, 'active')
  assert.equal(store.get(second.id).round, 1)
  // Queued, then promoted by the tick after the second finishes.
  const third = await open('自动提升的')
  assert.equal(third.state, 'queued')
  await finish(second.id)
  await store.tick({ config })
  assert.equal(store.get(third.id).state, 'active')
  assert.equal(store.get(third.id).round, 1)
})

test('a spec edit between rounds is noticed: the goal adopts the new digest and says so', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  await store.refreshSpecs(config, { force: true })
  await store.tick({ config })
  // `get()` hands back the live record, so snapshot the values this test compares across a mutation.
  const before = { ...store.get(goal.id).specs }
  assert.equal(before.digest.length, 64)
  // Adding an AC changes the table; the digest on the goal is what makes that visible (§5.4).
  const original = await readFile(join(root, 'docs/specs/use-cases/orders.md'), 'utf8')
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'),
    `${original}\n| AC-ORD-006 | 导出合计 | 页面 | 点击 | 有合计 | 契约 |\n`)
  await store.refreshSpecs(config, { force: true })
  await store.tick({ config })
  const after = store.get(goal.id)
  assert.notEqual(after.specs.digest, before.digest)
  assert.equal(after.specs.acCount, 6)
  assert.match(after.activity.map(entry => entry.text).join('\n'), /用例规格已更新（6 条 AC）/)
  // A second tick with no new edit must not repeat the notice.
  await store.tick({ config })
  assert.equal(store.get(goal.id).activity.filter(entry => entry.kind === 'spec-changed').length, 1)
  await rm(root, { recursive: true, force: true })
})

test('a goal Ticket is cut for the round it belongs to, and that round settles into the next', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  assert.equal(goal.round, 1)
  // Cutting a Ticket for round 1 is not progress by itself.
  await store.tick({ config, tickets: [{ id: 'tkt_1', goalId: goal.id, status: 'working', round: 1 }] })
  assert.equal(store.get(goal.id).round, 1)
  // Landing it starts round 2, so the next Ticket is cut for round 2.
  await store.tick({ config, tickets: [{ id: 'tkt_1', goalId: goal.id, status: 'deployed', round: 1 }] })
  assert.equal(store.get(goal.id).round, 2)
  await rm(root, { recursive: true, force: true })
})

test('a pushed round waits on deploy, and acceptance moves the goal to verifying', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  await store.tick({ config, tickets: [{ id: 'tkt_w', goalId: goal.id, status: 'ready', round: 1 }] })
  assert.equal(store.get(goal.id).phase, 'waiting-deploy')
  // On a repository that settles only after deploy, a merged branch is still waiting for the deploy job.
  const deployRepo = { repos: [{ id: 'web', repo: root, acceptance: 'deployed' }], defaultRepo: 'web' }
  await store.tick({ config: deployRepo, tickets: [{ id: 'tkt_w', goalId: goal.id, status: 'merged', round: 1 }] })
  assert.equal(store.get(goal.id).phase, 'waiting-deploy')
  // A merge is acceptance evidence for a `merged` repository, but with ACs still unproven the goal is verifying, not
  // verdict: verdict means there is nothing left to check.
  const merged = { repos: [{ id: 'm', repo: root, acceptance: 'merged' }] }
  const mGoal = await store.open(await store.addDraft({ objective: '合入后复验', repo: 'm', env: 'uat' }, merged), merged)
  await store.tick({ config: merged, tickets: [{ id: 'tkt_m', goalId: mGoal.id, status: 'merged', round: 1 }] })
  assert.equal(store.get(mGoal.id).phase, 'verifying')
  await rm(root, { recursive: true, force: true })
})

test('a spec edit does not grow the frozen range; goal.range re-freezes it', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  assert.equal(goal.specs.acIds.length, 5)
  assert.equal(store.project(goal, { config }).progress.total, 5)
  // Someone adds an AC to the same UC in the spec table: the goal is still verifying the range it was opened against.
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC.replace(
    '| AC-ORD-005 | 人工确认 |', '| AC-ORD-006 | 新加的导出列 | 导出页面显示合计 | 打开导出页 | 合计行出现 | UAT |\n| AC-ORD-005 | 人工确认 |'))
  await store.refreshSpecs(config, { force: true })
  await store.tick({ config, tickets: [] })
  const projection = store.project(store.get(goal.id), { config })
  assert.equal(projection.progress.total, 5, '范围确认后不自动扩张（§12）')
  assert.equal(projection.specs.acCount, 6, '规格表本身是 6 条')
  assert.equal(projection.specs.scopeAcCount, 5)
  // Re-scoping is the explicit way to take more in.
  await store.setRange(goal.id, { scope: ['UC-ORD'] })
  const grown = store.project(store.get(goal.id), { config })
  assert.equal(grown.progress.total, 6)
  assert.equal(grown.specs.scopeAcCount, 6)
  await rm(root, { recursive: true, force: true })
})

test('a later Ticket that fixes the same work closes the issue the failed one opened', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  const failed = { id: 'tkt_bad', goalId: goal.id, title: '实现 AC-ORD-001 提交订单', body: '按规格实现', status: 'failed', round: 1 }
  await store.tick({ config, tickets: [failed] })
  assert.equal(store.get(goal.id).issues.length, 1)
  assert.equal(store.get(goal.id).phase, 'fixing')
  const fixed = { id: 'tkt_fix', goalId: goal.id, title: '实现 AC-ORD-001 提交订单', body: '按规格实现', status: 'merged',
    round: 1, links: { acceptance: { ok: true } } }
  await store.tick({ config, tickets: [fixed] })
  const issues = store.get(goal.id).issues
  assert.equal(issues.length, 1, 'the issue stays on record, it is not deleted')
  assert.equal(issues[0].state, 'merged', 'but it now says how it was settled')
  await rm(root, { recursive: true, force: true })
})

test('a human verdict takes over the evidence source, and pending drops it', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  await store.tick({ config, tickets: [{ id: 'tkt_s', goalId: goal.id, title: '实现 AC-ORD-001', status: 'merged',
    round: 1, links: { acceptance: { ok: true } } }] })
  assert.equal(store.get(goal.id).acSources['AC-ORD-001'].kind, 'ticket')
  await store.confirmAc(goal.id, { acId: 'AC-ORD-001', result: 'failed', evidence: '合计行少了两分钱' })
  const failed = store.get(goal.id)
  assert.equal(failed.acResults['AC-ORD-001'], 'failed')
  assert.equal(failed.acSources['AC-ORD-001'].kind, 'manual', 'the person who overruled the Ticket is the source now')
  await store.confirmAc(goal.id, { acId: 'AC-ORD-001', result: 'pending' })
  assert.equal(store.get(goal.id).acSources['AC-ORD-001'], undefined, 'a pending verdict has no evidence behind it')
  await rm(root, { recursive: true, force: true })
})

test('what people write into a goal stays bounded: corrections and manual evidence both cap', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  for (let index = 0; index < 25; index += 1) {
    await store.addCorrection(goal.id, { text: `第 ${index} 条修改意见`, kind: 'augment' })
  }
  const corrections = store.get(goal.id).corrections
  assert.equal(corrections.length, 20, 'the newest 20 survive, the rest are dropped')
  assert.match(corrections.at(-1).text, /第 24 条/)
  // Only ACs the goal actually verifies can be judged, so the cap is exercised with a table that has more than 12.
  await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
  const rows = Array.from({ length: 15 }, (_, index) => `| AC-CAP-${String(index + 1).padStart(3, '0')} | 第 ${index} 条 | 场景 | 动作 | 预期 | 人工 |`)
  await writeFile(join(root, 'docs/specs/use-cases/uc-cap.md'), [
    '# UC-CAP', '', '## UC-CAP 容量', '', '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |', '| --- | --- | --- | --- | --- | --- |',
    ...rows, '', '本次要做的范围：', '- UC-CAP', '',
  ].join('\n'))
  await store.refreshSpecs(config, { force: true })
  const wide = await store.open(await draft(store, { mode: 'loop', scope: ['UC-CAP'] }), config)
  for (let index = 1; index <= 15; index += 1) {
    await store.confirmAc(wide.id, { acId: `AC-CAP-${String(index).padStart(3, '0')}`, result: 'failed',
      evidence: `第 ${index - 1} 次判定` })
  }
  const evidence = store.get(wide.id).acEvidence
  assert.equal(Object.keys(evidence).length, 12, 'manual evidence keeps the newest 12 ACs')
  assert.ok(evidence['AC-CAP-015'], 'the newest verdict is the one that stays')
  assert.equal(evidence['AC-CAP-001'], undefined, 'the oldest ones are dropped')
  await rm(root, { recursive: true, force: true })
})

test('a repair Ticket closes the issue it repaired, even though it is worded differently', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  await store.tick({ config, tickets: [{ id: 'tkt_bad', goalId: goal.id, round: 1, status: 'failed',
    title: '导出金额两位小数没有对齐', body: 'AC-ORD-002 在导出时丢精度' }] })
  const opened = store.get(goal.id).issues
  assert.equal(opened.length, 1)
  // The repair describes a different change; nothing about its wording matches the failure.
  await store.tick({ config, tickets: [
    { id: 'tkt_bad', goalId: goal.id, round: 1, status: 'failed', title: '导出金额两位小数没有对齐', body: 'AC-ORD-002 在导出时丢精度' },
    { id: 'tkt_fix', goalId: goal.id, round: 2, status: 'merged', title: '统一导出金额格式化', body: '实现 AC-ORD-002',
      links: { acceptance: { ok: true } } }] })
  const closed = store.get(goal.id).issues
  assert.equal(closed.length, 1, 'no second issue row')
  assert.equal(closed[0].state, 'merged', 'the repaired issue follows the repair Ticket')
  await rm(root, { recursive: true, force: true })
})

test('taking a verdict back also takes back the evidence it carried', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  await store.confirmAc(goal.id, { acId: 'AC-ORD-005', result: 'failed', evidence: '导出合计少了两分钱' })
  assert.equal(store.project(store.get(goal.id), { config }).acEvidence.length, 1)
  await store.confirmAc(goal.id, { acId: 'AC-ORD-005', result: 'pending' })
  const back = store.project(store.get(goal.id), { config })
  assert.equal(back.acEvidence.length, 0, 'no evidence for an AC without a verdict')
  assert.equal(store.get(goal.id).acResults['AC-ORD-005'], 'pending')
  await rm(root, { recursive: true, force: true })
})

test('old token settings do not stop goals', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop', budgetTokens: 1000 }), config)
  assert.equal(store.get(goal.id).policy.budgetTokens, undefined)
  const tickets = [{ id: 'tkt_b', goalId: goal.id, round: 1, status: 'working' }]
  await store.tick({ config, tickets,
    runs: [{ ticketId: 'tkt_b', usage: { total_tokens: 400 } }] })
  assert.equal(store.project(store.get(goal.id), { config }).state, 'active', 'still under the budget')
  await store.tick({ config, tickets,
    runs: [{ ticketId: 'tkt_b', usage: { input_tokens: 500, output_tokens: 600 } }] })
  const capped = store.project(store.get(goal.id), { config })
  assert.equal(capped.state, 'active')
  await store.tick({ config, tickets, runs: [{ ticketId: 'tkt_b', usage: { total_tokens: 1100 } }] })
  assert.notEqual(store.get(goal.id).state, 'blocked')
  await rm(root, { recursive: true, force: true })
})

test('the Ticket cap is a hard limit, not a number on the card', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop', maxTickets: 2 }), config)
  const tickets = [{ id: 'tkt_1', goalId: goal.id, round: 1, status: 'working', bot: 'claude', title: '实现 AC-ORD-001' }]
  await store.tick({ config, tickets })
  assert.equal(store.project(store.get(goal.id), { config }).state, 'active', 'one Ticket is under the cap')
  await store.tick({ config, tickets: [...tickets,
    { id: 'tkt_2', goalId: goal.id, round: 1, status: 'working', bot: 'claude', title: '实现 AC-ORD-002' }] })
  const capped = store.project(store.get(goal.id), { config })
  assert.equal(capped.state, 'blocked')
  assert.equal(capped.needsHumanKind, 'ticket-limit')
  assert.match(capped.nextAction, /2 张工单硬上限/)
  assert.match(capped.nextAction, /调高工单上限/, 'the sentence names the cap, not「追加纠偏」')
  assert.match(capped.needsHumanReason, /调高工单上限/)
  // A correction is advice for the next round; it does not change how many Tickets exist, so it cannot lift the cap.
  await store.addCorrection(goal.id, { text: '先把范围缩到两张工单', kind: 'negate' })
  assert.equal(store.project(store.get(goal.id), { config }).state, 'blocked', 'a correction does not lift a hard limit')
  // Raising the cap is the lever the copy names, and the block flag must not be sticky.
  await store.setRange(goal.id, { maxTickets: 4 })
  await store.tick({ config, tickets: [...tickets,
    { id: 'tkt_2', goalId: goal.id, round: 1, status: 'working', bot: 'claude', title: '实现 AC-ORD-002' }] })
  assert.notEqual(store.get(goal.id).state, 'blocked', 'a raised cap unblocks on the next tick')
  await rm(root, { recursive: true, force: true })
})

test('the Ticket cap counts this round only: a full previous round does not block the next one', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop', maxTickets: 3 }), config)
  const settled = id => ({ id, goalId: goal.id, round: 1, status: 'merged', links: { acceptance: { ok: true } } })
  const working = id => ({ id, goalId: goal.id, round: 2, status: 'working' })
  // Round 1 used two Tickets and settled: the goal advances to round 2.
  await store.tick({ config, tickets: [settled('tkt_r1a'), settled('tkt_r1b')] })
  assert.equal(store.get(goal.id).round, 2)
  // Round 2 opens two Tickets while three more Round-1 Tickets are still on the ledger: under the per-round cap.
  await store.tick({ config, tickets: [settled('tkt_r1a'), settled('tkt_r1b'), settled('tkt_r1c'),
    working('tkt_r2a'), working('tkt_r2b')] })
  let goalNow = store.get(goal.id)
  assert.equal(goalNow.round, 2)
  assert.notEqual(goalNow.state, 'blocked', 'five linked Tickets must not block a Round-2 goal with two')
  assert.notEqual(store.project(goalNow, { config }).needsHumanKind, 'ticket-limit')
  // The third Ticket of round 2 is what reaches the cap.
  await store.tick({ config, tickets: [settled('tkt_r1a'), settled('tkt_r1b'), settled('tkt_r1c'),
    working('tkt_r2a'), working('tkt_r2b'), working('tkt_r2c')] })
  goalNow = store.get(goal.id)
  assert.equal(goalNow.state, 'blocked')
  assert.equal(store.project(goalNow, { config }).needsHumanKind, 'ticket-limit')
  await rm(root, { recursive: true, force: true })
})

test('switching a bootstrapping goal to loop with no AC table is a 400, not a stranded goal', async () => {
  const { root, store, config } = await fixture({ withSpec: false })
  const goal = await store.open(await draft(store), config)
  assert.equal(store.get(goal.id).phase, 'bootstrap')
  await assert.rejects(() => store.setRange(goal.id, { mode: 'loop' }, config),
    error => error.httpStatus === 400 && /AC 表/.test(error.message))
  const kept = store.get(goal.id)
  assert.equal(kept.mode, 'delivery', 'a rejected edit leaves the bootstrap goal as it was')
  assert.equal(kept.phase, 'bootstrap')
  assert.equal(store.project(kept, { config }).needsHumanKind, 'spec-missing')
  await rm(root, { recursive: true, force: true })
})

test('switching a bootstrapping goal to loop with a parseable table starts round 1', async () => {
  const { root, store, config } = await fixture({ withSpec: false })
  const goal = await store.open(await draft(store, { scope: [{ uc: 'UC-ORD', acIds: ['AC-ORD-002'] }] }), config)
  assert.equal(store.get(goal.id).phase, 'bootstrap')
  // The spec MR lands before the tick observes it; the edit itself must not leave the goal half-bootstrapped.
  await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC)
  await store.setRange(goal.id, { mode: 'loop' }, config)
  const promoted = store.get(goal.id)
  assert.equal(promoted.mode, 'loop')
  assert.equal(promoted.phase, 'testing', 'not stuck at phase=bootstrap with mode=loop')
  assert.equal(promoted.round, 1)
  assert.equal(promoted.specs.acCount, 5)
  assert.deepEqual(promoted.specs.acIds, ['AC-ORD-002'], 'the range that was asked for still decides the ACs')
  assert.match(promoted.activity.map(entry => entry.text).join('\n'), /转为收敛目标，第 1 轮开始/)
  const projection = store.project(promoted, { config })
  assert.notEqual(projection.needsHumanKind, 'spec-incomplete')
  assert.ok(projection.actions.includes('goal.stop'), 'the goal is a normal active loop goal now')
  await rm(root, { recursive: true, force: true })
})

test('a merged repository labels its condition by merge, and a closed goal says the condition did not land', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  await store.refreshSpecs(config, { force: true })
  await store.tick({ config })
  const merged = { ...config, repos: [{ ...config.repos[0], acceptance: 'merged' }] }
  const live = store.project(store.get(goal.id), { config: merged })
  const deployRow = live.progress.conditions.find(row => row.id === 'uat_deployed_ok')
  assert.equal(deployRow.label, 'MR 合并即验收', 'a merged repo never runs a UAT deploy gate')
  assert.match(deployRow.detail, /合并判定/)
  // A goal closed before its conditions landed must not keep saying 进行中.
  await store.close(goal.id)
  const closed = store.project(store.get(goal.id), { config: merged })
  const stillOpen = closed.progress.conditions.filter(row => row.state === 'waiting')
  assert.equal(stillOpen.length, 0, 'nothing is still running on a closed goal')
  const unmet = closed.progress.conditions.find(row => row.id === 'all_acs_verified')
  assert.equal(unmet.state, 'unmet')
  assert.match(unmet.detail, /收口时未达成/)
  await rm(root, { recursive: true, force: true })
})

test('a round ends when its whole batch settles, not when the first Ticket does', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  const base = { goalId: goal.id, round: 1, title: '按 UC 实测' }
  await store.tick({ config, tickets: [
    { ...base, id: 'tkt_a', status: 'merged', links: { acceptance: { ok: true } } },
    { ...base, id: 'tkt_b', status: 'working' }] })
  assert.equal(store.get(goal.id).round, 1, 'the second Ticket of this round is still running')
  await store.tick({ config, tickets: [
    { ...base, id: 'tkt_a', status: 'merged', links: { acceptance: { ok: true } } },
    { ...base, id: 'tkt_b', status: 'failed' }] })
  assert.equal(store.get(goal.id).round, 2, 'once the batch settles the next round opens')
  await rm(root, { recursive: true, force: true })
})

test('a failing Ticket downgrades the ACs it names, so a later regression cannot be ignored', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  await store.tick({ config, tickets: [{ id: 'tkt_ok', goalId: goal.id, title: '实现 AC-ORD-001', status: 'merged',
    round: 1, links: { acceptance: { ok: true } } }] })
  assert.equal(store.get(goal.id).acResults['AC-ORD-001'], 'passed')
  await store.tick({ config, tickets: [{ id: 'tkt_broken', goalId: goal.id, title: '实现 AC-ORD-001', status: 'failed',
    round: 2, links: { acceptance: { ok: false } } }] })
  const after = store.get(goal.id)
  assert.equal(after.acResults['AC-ORD-001'], 'failed', 'a regression has to be recorded, not averaged away')
  assert.equal(after.acSources['AC-ORD-001'].ticket, 'tkt_broken')
  assert.equal(store.project(after, { config }).progress.conditions.find(item => item.id === 'all_acs_verified').state,
    'unmet')
  await rm(root, { recursive: true, force: true })
})

test('a 人工 AC stays with its person: a Ticket that names it cannot check it off', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  await store.tick({ config, tickets: [{ id: 'tkt_all', goalId: goal.id, round: 1, status: 'merged',
    title: '实现 AC-ORD-001 AC-ORD-002 AC-ORD-003 AC-ORD-004 AC-ORD-005', links: { acceptance: { ok: true } } }] })
  const passed = store.get(goal.id)
  assert.equal(passed.acResults['AC-ORD-001'], 'passed')
  assert.equal(passed.acResults['AC-ORD-005'], undefined, '§5.2: 人工 AC 由人判定，工单证不了')
  const projection = store.project(passed, { config })
  assert.deepEqual(projection.progress.manualPending.map(item => item.id), ['AC-ORD-005'])
  // And a failure does not self-check it off either: it is neither passed nor failed until a person says so.
  await store.tick({ config, tickets: [{ id: 'tkt_fail', goalId: goal.id, round: 2, status: 'failed',
    title: '实现 AC-ORD-005' }] })
  assert.equal(store.get(goal.id).acResults['AC-ORD-005'], undefined)
  await rm(root, { recursive: true, force: true })
})

test('the projection reports the tokens a goal actually burned, from the runs that measured it', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  const projection = store.project(store.get(goal.id), {
    config,
    tickets: [{ id: 'tkt_a', goalId: goal.id }, { id: 'tkt_b', goalId: 'G-999999' }],
    runs: [
      { id: 'run_1', ticketId: 'tkt_a', usage: { input_tokens: 1200, output_tokens: 300 } },
      { id: 'run_2', ticketId: 'tkt_a', usage: { total_tokens: 500 } },
      { id: 'run_3', ticketId: 'tkt_b', usage: { total_tokens: 9999 } },
      { id: 'run_4', ticketId: 'tkt_a', usage: {} },
    ],
  })
  assert.deepEqual(projection.budget, { usedTokens: 2000, reportedRuns: 2 })
  await rm(root, { recursive: true, force: true })
})

test('a queued goal offers no open button while another loop goal holds its repository, and closing a never-run goal writes no verdict', async () => {
  const { root, store, config } = await fixture()
  const first = await store.open(await draft(store), config)
  // Another goal in the same repository has to queue; GoalStore.open would reject opening it, so advertising the button
  // would be a trap.
  const second = await store.open(await draft(store), config)
  assert.equal(store.get(second.id).state, 'queued')
  // §13.5 `goal.range` is listed for queued goals too: a queued goal can narrow its range while it waits.
  assert.deepEqual(store.project(store.get(second.id), { config }).actions, ['goal.range', 'goal.notify', 'goal.cancel', 'goal.delete'])
  // A queued goal that is closed never ran: it must not read as if a verdict was reached.
  await store.close(second.id)
  const closed = store.get(second.id)
  assert.equal(closed.state, 'done')
  assert.equal(closed.phase, '')
  // Once the first goal is closed the repository is free again: the next loop goal opens active, and only then does a
  // queued goal behind it still lack goal.open.
  await store.close(first.id)
  const third = await store.open(await draft(store, { mode: 'loop' }), config)
  assert.equal(store.get(third.id).state, 'active')
  const fourth = await store.open(await draft(store, { mode: 'loop' }), config)
  assert.equal(store.get(fourth.id).state, 'queued')
  assert.deepEqual(store.project(store.get(fourth.id), { config }).actions, ['goal.range', 'goal.notify', 'goal.cancel', 'goal.delete'])
  // §13.10「面板队列要能看见它、开它、取消它」: once the blocker is gone (before the next tick sweeps the queue) the
  // projection has to advertise `goal.open` — the panel renders a button for exactly what is listed here.
  await store.close(third.id)
  const free = store.project(store.get(fourth.id), { config })
  assert.equal(free.blockedBy, null)
  assert.deepEqual(free.actions, ['goal.open', 'goal.range', 'goal.notify', 'goal.cancel', 'goal.delete'])
  await store.promote(fourth.id)
  const started = store.get(fourth.id)
  assert.equal(started.state, 'active')
  assert.equal(started.round, 1, 'a hand-started loop goal starts at round 1, not 0')
  assert.match(started.activity.at(-1).text, /排队的已开始（手动开始）/)
  await rm(root, { recursive: true, force: true })
})

test('a merged Ticket on a deployed repository names the missing deploy instead of sitting silently (§5.1)', async () => {
  const { root, store, config } = await fixture()
  const deployed = structuredClone(config)
  deployed.repos[0].acceptance = 'deployed'
  // 单测-only scope: a pending 人工 AC outranks「等部署」by design (the person is the blocker), so keep it out here.
  const goal = await store.open(await draft(store, { mode: 'loop', chatId: 'chat-1', scope: ['AC-ORD-001', 'AC-ORD-002'] }), deployed)
  const tickets = [{ id: 'tkt_1', goalId: goal.id, round: 1, status: 'merged',
    links: { mergeRequest: { iid: 41 } } }]
  // `linked` is filled by tick, which is also what moves the goal into 等部署.
  await store.tick({ config: deployed, tickets })
  const view = store.project(store.get(goal.id), { config: deployed, tickets })
  assert.deepEqual(view.deployWait, [{ ticket: 'tkt_1', mr: 41, href: '' }])
  assert.match(view.nextAction, /等部署：tkt_1（MR !41）已合并/)
  // A successful deploy of that exact head clears the wait and the sentence with it.
  const landed = [{ ...tickets[0], links: { mergeRequest: { iid: 41 }, deployment: { status: 'success', matchesHead: true } } }]
  await store.tick({ config: deployed, tickets: landed })
  const after = store.project(store.get(goal.id), { config: deployed, tickets: landed })
  assert.deepEqual(after.deployWait, [])
  assert.doesNotMatch(after.nextAction, /等部署/)
  await rm(root, { recursive: true, force: true })
})

test('the projection keeps every field the cockpit reads (§13.2)', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  const projection = store.project(store.get(goal.id), { config })
  // The cockpit reads these by name; a field that stops being projected turns into a blank spot, not an error.
  const required = ['title', 'state', 'stopped', 'mode', 'phase', 'repo', 'env', 'round', 'maxRounds', 'maxTickets',
    'scope', 'participants', 'doneWhen', 'issues', 'corrections', 'acEvidence', 'acSources', 'budget', 'blockedBy',
    'lastActivityAt', 'specs', 'progress', 'policy', 'nextAction', 'needsHuman', 'needsHumanKind', 'needsHumanReason',
    'actions']
  assert.deepEqual(required.filter(key => !(key in projection)), [])
  await rm(root, { recursive: true, force: true })
})

test('closing a goal mid-loop keeps the phase it was in instead of writing a verdict', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  // One round ran and the loop is still testing when the person archives it.
  await store.tick({ config, tickets: [], deployments: [] })
  const before = store.get(goal.id)
  assert.equal(before.phase, 'testing')
  await store.close(goal.id)
  const closed = store.get(goal.id)
  assert.equal(closed.state, 'done')
  assert.equal(closed.phase, 'testing', 'no verdict was reached, so none is written')
  assert.match(store.project(closed, { config }).nextAction, /还有 \d+ 条完成条件没有达成/)
  await rm(root, { recursive: true, force: true })
})

test('a goal closed before its conditions landed does not read as verified', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store), config)
  await store.stop(goal.id)
  await store.close(goal.id)
  const closed = store.project(store.get(goal.id), { config })
  assert.equal(closed.state, 'done')
  assert.match(closed.nextAction, /还有 \d+ 条完成条件没有达成/)
  await rm(root, { recursive: true, force: true })
})

test('a thin but parseable table starts convergence instead of leaving the goal in bootstrap', async () => {
  const { root, store, config } = await fixture({ withSpec: false })
  // Three ACs for one small use case is a legitimate spec: the ≥5 and one-manual rules are advisory gaps, not a gate.
  // Gating on them left small changes in bootstrap forever, saying "先补用例规格" about a table that already parses.
  const goal = await store.open(await draft(store, { mode: 'delivery' }), config)
  await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'docs/specs/use-cases/uc-q1.md'), [
    '# UC-Q1', '', '## UC-Q1 下单', '', '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |', '| --- | --- | --- | --- | --- | --- |',
    '| AC-Q1-001 | 覆盖 | 下单 | 点击 | 成功 | 单测 |', '', '本次要做的范围：', '- UC-Q1（AC-Q1-001）', '',
  ].join('\n'))
  await store.refreshSpecs(config, { force: true })
  await store.tick({ config, tickets: [], deployments: [] })
  const projection = store.project(store.get(goal.id), { config })
  assert.equal(projection.mode, 'loop')
  assert.equal(projection.phase, 'testing')
  assert.equal(projection.round, 1)
  assert.notEqual(projection.needsHumanKind, 'ac-confirm')
  // What is still thin stays visible as a gap next to the sheet.
  assert.ok(projection.specs.gaps.some(gap => /少于 5 条/.test(gap)))
  await rm(root, { recursive: true, force: true })
})

test('a queued goal names the one holding its slot instead of "something is running"', async () => {
  const { root, store, config } = await fixture()
  const first = await store.open(await draft(store, { mode: 'loop' }), config)
  const second = await store.open(await draft(store, { mode: 'loop' }), config)
  const projection = store.project(store.get(second.id), { config })
  assert.equal(projection.state, 'queued')
  assert.equal(projection.blockedBy, first.id)
  assert.match(projection.nextAction, new RegExp(`同仓已有 ${first.id} 在收敛`))
  await rm(root, { recursive: true, force: true })
})

test('a queued goal waits without claiming the group has to answer anything', async () => {
  const { root, store, config } = await fixture()
  const first = await store.open(await draft(store, { mode: 'loop' }), config)
  const queued = await store.open(await draft(store, { mode: 'loop', scope: ['UC-NOPE'] }), config)
  const projection = store.project(store.get(queued.id), { config })
  assert.equal(projection.state, 'queued')
  assert.equal(projection.needsHuman, false)
  assert.equal(projection.needsHumanKind, 'none')
  assert.equal(projection.blockedBy, first.id)
  await rm(root, { recursive: true, force: true })
})

test('a closed goal with scoped ACs settles all_acs_verified from the same evidence as the UC rows', async () => {
  const { root, store, config } = await fixture()
  // G-000006 shape: a delivery goal WITH a frozen spec range, closed by hand.
  const goal = await store.open(await draft(store, { mode: 'delivery', scope: ['UC-ORD'] }), config)
  await store.close(goal.id)
  const conditions = store.project(store.get(goal.id), { config }).progress.conditions
  const all = conditions.find(item => item.id === 'all_acs_verified')
  assert.equal(all.state, 'unmet', 'no scoped AC passed, so a closed goal says 收口时未达成')
  assert.match(all.detail, /0\/5 条 AC 有通过证据/)
  assert.doesNotMatch(all.detail, /没有 AC 规格/,
    'the goal froze 5 ACs — saying it had no AC contract contradicts the UC row next to it')
  // Same evidence, same direction: every scoped AC passed means the closed condition is met.
  for (const ac of ['AC-ORD-001', 'AC-ORD-002', 'AC-ORD-003', 'AC-ORD-004', 'AC-ORD-005']) {
    store.get(goal.id).acResults[ac] = 'passed'
  }
  const met = store.project(store.get(goal.id), { config }).progress.conditions.find(item => item.id === 'all_acs_verified')
  assert.equal(met.state, 'met')
  assert.equal(met.detail, '5/5 条通过')
  await rm(root, { recursive: true, force: true })
})

test('a closed delivery goal without a spec still records that it had no AC contract', async () => {
  const { root, store, config } = await fixture({ withSpec: false })
  const goal = await store.open(await draft(store, { mode: 'delivery' }), config)
  await store.close(goal.id)
  const all = store.project(store.get(goal.id), { config }).progress.conditions.find(item => item.id === 'all_acs_verified')
  assert.equal(all.state, 'met', 'nothing scoped was left undetermined on a closed record')
  assert.match(all.detail, /不按 AC 表判定/, 'and the record still says why there was no AC evidence to read')
  await rm(root, { recursive: true, force: true })
})

test('resuming a stopped goal while another loop holds the repo queues it instead of running two', async () => {
  const { root, store, config } = await fixture()
  const first = await store.open(await draft(store), config)
  const second = await store.open(await draft(store), config)
  await store.stop(first.id)
  await store.tick({ config, tickets: [], deployments: [] })
  assert.equal(store.get(second.id).state, 'active')
  await store.resume(first.id)
  const resumed = store.get(first.id)
  assert.equal(resumed.stopped, false)
  assert.equal(resumed.state, 'queued', 'two loop goals must never hold one repository')
  assert.equal(resumed.phase, '')
  assert.ok(resumed.activity.some(item => item.kind === 'resume-queued'), 'the ledger says it waits behind the holder')
  const projection = store.project(resumed, { config })
  assert.equal(projection.state, 'queued')
  assert.equal(projection.blockedBy, second.id)
  assert.deepEqual(projection.actions, ['goal.range', 'goal.notify', 'goal.cancel', 'goal.delete'])
  await rm(root, { recursive: true, force: true })
})

test('改范围 is the other resume path and queues the same way', async () => {
  const { root, store, config } = await fixture()
  const first = await store.open(await draft(store), config)
  const second = await store.open(await draft(store), config)
  await store.stop(first.id)
  await store.tick({ config, tickets: [], deployments: [] })
  await store.setRange(first.id, { maxRounds: 9 }, config)
  const resumed = store.get(first.id)
  assert.equal(resumed.stopped, false)
  assert.equal(resumed.state, 'queued')
  assert.deepEqual(resumed.activity.slice(-2).map(item => item.kind), ['range', 'resume-queued'])
  await rm(root, { recursive: true, force: true })
})

test('a queued goal cannot switch to loop without an AC table, and the goal is untouched', async () => {
  const { root, store, config } = await fixture()
  const first = await store.open(await draft(store), config)
  const queued = await store.open(await draft(store), config)
  await store.setRange(queued.id, { mode: 'delivery' }, config)
  assert.equal(store.get(queued.id).mode, 'delivery')
  await rm(join(root, 'docs/specs/use-cases/orders.md'))
  await store.refreshSpecs(config, { force: true })
  await assert.rejects(() => store.setRange(queued.id, { mode: 'loop' }, config), /没有可解析的 AC 表/)
  const after = store.get(queued.id)
  assert.equal(after.mode, 'delivery', 'a rejected range change writes nothing')
  assert.equal(after.state, 'queued')
  assert.equal(after.phase, '')
  await rm(root, { recursive: true, force: true })
})

test('a loop goal left in bootstrap starts converging once the AC table appears', async () => {
  const { root, store, config } = await fixture()
  const first = await store.open(await draft(store), config)
  await store.open(await draft(store), config)
  const queued = store.list()[1]
  // The ledger shape the old setRange bug wrote: queued, already loop, no frozen AC table (phase '' is what promotion
  // turns into bootstrap when specs.acCount is 0).
  assert.equal(queued.state, 'queued')
  queued.mode = 'loop'
  queued.specs = { path: 'docs/specs/use-cases', digest: '', acCount: 0, acIds: [] }
  await store.stop(first.id)
  await store.tick({ config, tickets: [], deployments: [] })
  assert.equal(store.get(queued.id).phase, 'bootstrap', 'promotion with no frozen table lands in bootstrap')
  await store.refreshSpecs(config, { force: true })
  await store.tick({ config, tickets: [], deployments: [] })
  const converged = store.get(queued.id)
  assert.equal(converged.mode, 'loop')
  assert.equal(converged.phase, 'testing', 'the same goal converts instead of reading 规格自举 forever')
  assert.equal(converged.round, 1)
  assert.ok(converged.activity.some(item => item.kind === 'spec-merged' && /进入收敛第 1 轮/.test(item.text)))
  await rm(root, { recursive: true, force: true })
})

test('lowering maxRounds below the round already run neither rewinds it nor repeats the block line', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { maxRounds: 5 }), config)
  store.get(goal.id).round = 4
  await store.setRange(goal.id, { maxRounds: 2 }, config)
  const tickets = [{ id: 'tkt_limit', goalId: goal.id, round: 3, status: 'merged' }]
  await store.tick({ config, tickets, deployments: [] })
  const blocked = store.get(goal.id)
  assert.equal(blocked.state, 'blocked')
  assert.equal(blocked.blockReason, 'rounds')
  assert.equal(blocked.round, 4, 'the ledger keeps the rounds its Tickets reported; only the cap moved')
  const lines = blocked.activity.filter(item => item.kind === 'round-limit').length
  assert.equal(lines, 1)
  await store.tick({ config, tickets, deployments: [] })
  assert.equal(store.get(goal.id).activity.filter(item => item.kind === 'round-limit').length, 1,
    'a tick that changes nothing does not log the same limit again')
  await rm(root, { recursive: true, force: true })
})

test('a queued goal switched from delivery to loop carries the scoped condition through promotion', async () => {
  const { root, store, config } = await fixture()
  const first = await store.open(await draft(store, { mode: 'loop' }), config)
  const queued = await store.open(await draft(store, { mode: 'loop' }), config)
  assert.equal(store.get(queued.id).state, 'queued')
  // The ledger shape a delivery goal keeps after its table landed: mode delivery, a frozen count, the no-spec record.
  const record = store.get(queued.id)
  record.mode = 'delivery'
  record.doneWhen = doneWhenFor('delivery', 0)
  assert.equal(record.doneWhen.find(entry => entry.id === 'all_acs_verified').detail,
    '交付型：不按 AC 表判定，按合并+部署判定')
  // `toLoop` skips a queued goal, so the switch has to normalize the record on its own.
  await store.setRange(queued.id, { mode: 'loop' }, config)
  const switched = store.get(queued.id)
  assert.equal(switched.mode, 'loop')
  assert.equal(switched.state, 'queued', 'the same-repo loop keeps it in the queue')
  const normalized = switched.doneWhen.find(entry => entry.id === 'all_acs_verified')
  assert.equal(normalized.state, 'waiting')
  assert.equal(normalized.detail, undefined, 'the delivery sentence is gone before promotion')
  await store.stop(first.id)
  await store.promote(queued.id)
  const promoted = store.get(queued.id)
  assert.equal(promoted.state, 'active')
  assert.equal(promoted.phase, 'testing')
  const detail = store.project(promoted, { config }).progress.conditions
    .find(entry => entry.id === 'all_acs_verified').detail
  assert.match(detail, /^0\/5 条通过/, 'the condition reads the same scoped evidence the UC rows do')
  assert.doesNotMatch(detail, /交付型/)
  await rm(root, { recursive: true, force: true })
})

test('a non-done delivery goal with a frozen table reads scoped evidence, not the no-spec sentence', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'delivery', scope: ['UC-ORD'] }), config)
  assert.equal(goal.specs.acCount, 5, 'the table landed, so the record has a count')
  store.get(goal.id).state = 'blocked'
  store.get(goal.id).blockReason = 'rounds'
  const row = store.project(store.get(goal.id), { config }).progress.conditions
    .find(entry => entry.id === 'all_acs_verified')
  assert.equal(row.state, 'unknown')
  assert.equal(row.detail, '0/5 条有通过证据')
  assert.doesNotMatch(row.detail, /交付型/)
  await rm(root, { recursive: true, force: true })
})

test('D-09：无规格范围的交付型目标进入目标专属验收工作流，不加载全仓 AC', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store, { mode: 'delivery' }), wfConfig)
  assert.equal(goal.mode, 'delivery')
  assert.equal(goal.specs.acCount, 0, 'existing ACs are not frozen into a delivery goal without a scope')
  assert.deepEqual(goal.specs.acIds, [])
  assert.equal(goal.specs.goalLocal, true)
  assert.match(goal.workflowRef.planDigest,/^[a-f0-9]{64}$/)
  assert.deepEqual(goal.workflowRef, { template: 'change', templateVersion:1,planDigest:goal.workflowRef.planDigest,contractRevision: 1 }, 'no repo template with drafting falls back to change')
  const ledger = store.workflowStore(goal)
  await ledger.load()
  assert.deepEqual(ledger.ensureLoaded().nodes.map(node => node.id),
    ['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates', 'review', 'validate-acs', 'deliver', 'pr-ready'])
  const opened = store.project(goal, { config: wfConfig })
  assert.equal(opened.specs.acCount, 0)
  assert.equal(opened.specs.scopeAcCount, 0)
  assert.equal(opened.progress.manualPending.length, 0, 'the repo manual AC is unrelated')
  assert.deepEqual(opened.specs.acs, [])
  assert.equal(opened.progress.conditions.find(entry => entry.id === 'all_acs_verified').state, 'waiting')
  assert.match(opened.progress.conditions.find(entry => entry.id === 'all_acs_verified').detail, /目标专属验收条件/)

  const criteria = [
    { id: 'AC-GOAL-001', title: '空范围目标可进入工作流', scenario: '用户直接描述开发需求', action: '打开交付型目标', expected: '生成目标专属验收条件', evidence: '单测' },
    { id: 'AC-GOAL-002', title: '确认后进入开发交付', scenario: '验收条件生成并确认', action: '推进工作流', expected: '进入设计开发复核交付', evidence: '单测' },
  ]
  await store.adoptGoalLocalCriteria(goal, criteria, { repo: wfConfig.repos[0] })
  const drafted = store.project(store.get(goal.id), { config: wfConfig })
  assert.deepEqual(drafted.specs.acs.map(ac => ac.id), ['AC-GOAL-001', 'AC-GOAL-002'])
  assert.equal(drafted.specs.acCount, 2)
  assert.equal(drafted.specs.scopeAcCount, 2)
  assert.equal(drafted.progress.manualPending.length, 0)
  assert.equal(drafted.progress.total, 2)
  assert.equal(drafted.progress.passed, 0)
  assert.equal(drafted.doneWhen.find(entry => entry.id === 'all_acs_verified').detail, '0/2 条通过')
  const confirmed = await store.confirmWorkflowScope(store.get(goal.id), {})
  assert.ok(confirmed.contract.confirmedAt, 'goal-local ACs can be confirmed without a repo spec table probe')
  assert.equal(confirmed.acs.length, 2)
  assert.deepEqual(confirmed.acs.map(ac => ac.id), ['AC-GOAL-001', 'AC-GOAL-002'])
  await assert.rejects(() => store.adoptGoalLocalCriteria(store.get(goal.id), [criteria[0]], { repo: wfConfig.repos[0] }),
    /契约已确认/)
  await rm(root, { recursive: true, force: true })
})

test('D-08：工作流关闭时无规格范围的存量交付目标不加载全仓 AC', async () => {
  const { root, store, config } = await fixture()
  const legacyConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: false } }] }
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store, { mode: 'delivery' }), legacyConfig)
  assert.equal(goal.workflowRef ?? null, null)
  const view = store.project(goal, { config: legacyConfig })
  assert.equal(view.specs.acCount, 0)
  assert.equal(view.specs.scopeAcCount, 0)
  assert.equal(view.specs.acs.length, 0)
  assert.equal(view.progress.manualPending.length, 0)
  assert.equal(view.progress.total, 0)
  const row = view.progress.conditions.find(entry => entry.id === 'all_acs_verified')
  assert.equal(row.state, 'unknown')
  assert.equal(row.detail, '交付型：不按 AC 表判定，按合并+部署判定')
  // 存量 G-000092 形态：没有 goalLocal/workflowRef，即使仓库后来启用了工作流，也不回填全表 AC，也不自动迁入工作流。
  const current = store.project(goal, { config: wfConfig })
  assert.equal(current.specs.acCount, 0)
  assert.equal(current.specs.scopeAcCount, 0)
  assert.equal(current.specs.acs.length, 0)
  assert.equal(current.progress.manualPending.length, 0)
  assert.equal(current.progress.total, 0)
  assert.equal(goal.workflowRef ?? null, null)
  await rm(root, { recursive: true, force: true })
})

test('D-08/D-09 反例：显式规格范围仍按 UC 冻结并由仓库模板验收，loop 空范围仍覆盖全表', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }] }
  const scoped = await store.open(await draft(store, { mode: 'delivery', scope: ['UC-ORD'] }), wfConfig)
  assert.equal(scoped.specs.goalLocal, undefined)
  assert.equal(scoped.specs.acCount, 5)
  assert.equal(scoped.workflowRef.template, 'validation-only', 'explicit-scope behavior keeps the repo workflow template')
  const scopedView = store.project(scoped, { config: wfConfig })
  assert.equal(scopedView.specs.scopeAcCount, 5)
  assert.equal(scopedView.progress.total, 5)
  const loop = await store.open(await draft(store, { mode: 'loop', scope: [] }), wfConfig)
  assert.equal(loop.specs.goalLocal, undefined)
  assert.equal(loop.specs.acCount, 5, 'loop mode with an empty scope still covers the whole table')
  const loopView = store.project(loop, { config: wfConfig })
  assert.equal(loopView.specs.scopeAcCount, 5)
  assert.equal(loopView.progress.total, 5)
  await rm(root, { recursive: true, force: true })
})

test('a delivery goal with no AC table at all keeps the merge-and-deploy sentence', async () => {
  const { root, store, config } = await fixture({ withSpec: false })
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  assert.equal(goal.mode, 'delivery', 'a repository without a table opens as delivery')
  const row = store.project(store.get(goal.id), { config }).progress.conditions
    .find(entry => entry.id === 'all_acs_verified')
  assert.equal(row.state, 'unknown')
  assert.equal(row.detail, '交付型：不按 AC 表判定，按合并+部署判定')
  await rm(root, { recursive: true, force: true })
})

test('a stopped delivery goal switched to loop queued behind a holder writes the requeue line, not 第 1 轮开始', async () => {
  const { root, store, config } = await fixture()
  const holder = await store.open(await draft(store, { mode: 'loop' }), config)
  // Delivery does not queue (it only drafts Tickets), so this goal opens beside the holder and is then stopped.
  const goal = await store.open(await draft(store, { mode: 'delivery' }), config)
  assert.equal(store.get(goal.id).state, 'active')
  await store.stop(goal.id)
  await store.setRange(goal.id, { mode: 'loop' }, config)
  const switched = store.get(goal.id)
  assert.equal(switched.state, 'queued', 'the holder keeps the repository')
  assert.equal(switched.stopped, false)
  const text = switched.activity.map(item => item.text).join('|')
  assert.match(text, new RegExp(`转为收敛目标，同仓已有 ${holder.id} 在收敛，排到它之后`))
  assert.doesNotMatch(text, /第 1 轮开始/, 'the ledger must not promise a round that has not begun')
  // One line says it: the switch wrote the requeue, so the later resume branch must not repeat it.
  assert.equal(switched.activity.filter(item => /排到它之后/.test(item.text)).length, 1)
  await store.stop(holder.id)
  await store.promote(goal.id)
  assert.equal(store.get(goal.id).state, 'active', 'promotion starts it when the holder ends')
  await rm(root, { recursive: true, force: true })
})

test('M1：启用工作流的仓库开出带 workflowRef 的目标，台账自带契约，旧 tick 不再写 acResults', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store, { mode: 'loop' }), wfConfig)
  assert.match(goal.workflowRef.planDigest,/^[a-f0-9]{64}$/)
  assert.deepEqual(goal.workflowRef, { template: 'validation-only', templateVersion:1,planDigest:goal.workflowRef.planDigest,contractRevision: 1 })
  const ledger = store.workflowStore(goal)
  await ledger.load()
  assert.equal(ledger.ensureLoaded().contract.acs.length, 5)
  assert.equal(ledger.ensureLoaded().contract.target, '')
  // M01：工单在群里被验收通过，也不能变成 AC 通过——工作流目标的 acResults 由台账投影，不由旧 tick 写入。
  await store.tick({ config: wfConfig, deployments: [], now: Date.now() / 1000,
    tickets: [{ id: 'tkt_1', goalId: goal.id, title: '导出', status: 'merged', links: { acceptance: { ok: true } } }] })
  assert.deepEqual(store.get(goal.id).acResults, {})
  assert.notEqual(store.get(goal.id).state, 'done')
  await rm(root, { recursive: true, force: true })
})

test('M1：确认目标版本后导入验证记录；人工 AC 只认人工记录；目标切换后旧记录过期', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  const record = (acId, over = {}) => boundRecord(store, goal, acId, over)
  const confirmed = await store.confirmWorkflowTarget(goal, { target: 'abc1234', actor: { kind: 'human', id: 'u1' } })
  assert.equal(confirmed.contract.target, 'abc1234')
  assert.equal(confirmed.contract.revision, 1)
  const imported = await store.importWorkflowValidations(store.get(goal.id), { records: [record('AC-ORD-001'), record('AC-ORD-002')] })
  assert.equal(imported.created, 2)
  assert.equal(imported.workflow.acs.find(ac => ac.id === 'AC-ORD-001').state, 'passed')
  assert.equal(imported.workflow.acs.find(ac => ac.id === 'AC-ORD-004').state, 'unverified')
  // 人工 AC：程序记录被拒（整批不动）
  await assert.rejects(() => store.importWorkflowValidations(store.get(goal.id), { records: [record('AC-ORD-005')] }), /人工 AC 只接受人工验证记录/)
  const human = await store.confirmAc(goal.id, { acId: 'AC-ORD-005', result: 'passed', evidence: '现场走过',
    evidenceRefs: ['evidence/walkthrough.md'], actor: { kind: 'human', id: 'u2' } })
  assert.equal(human.verifier.kind, 'human')
  assert.equal(human.target, 'abc1234')
  // 切目标版本：旧记录全部过期，人工记录保留但需要在新版本上重新确认（AC-004/007）。
  const rebound = await store.confirmWorkflowTarget(store.get(goal.id), { target: 'def5678', actor: { kind: 'human', id: 'u1' } })
  assert.equal(rebound.contract.revision, 2)
  assert.equal(rebound.acs.every(ac => ac.state === 'unverified'), true)
  // 有记录的 AC 标 stale；从没有记录的 AC 无从过期，仍是 unbound。
  assert.equal(rebound.acs.find(ac => ac.id === 'AC-ORD-001').validity, 'stale')
  assert.equal(rebound.acs.find(ac => ac.id === 'AC-ORD-005').validity, 'stale')
  assert.equal(rebound.acs.find(ac => ac.id === 'AC-ORD-003').validity, 'unbound')
  const ledger = store.workflowStore(store.get(goal.id))
  await ledger.load()
  assert.equal((await ledger.listRecords('verification')).records.length, 3)
  await rm(root, { recursive: true, force: true })
})

test('M1 反例：重标旧证据、缺证据、换环境、未绑版本都拒绝或失效（AC-003/004/007/010）', async () => {
  const { root, store, stateDir, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  const record = (acId, over = {}) => boundRecord(store, goal, acId, over)
  const live = () => store.get(goal.id)
  // F9：还没确认被测版本，人工结论不能先落成通过。
  await assert.rejects(() => store.confirmAc(goal.id, { acId: 'AC-ORD-005', result: 'passed', evidence: '现场走过',
    actor: { kind: 'human', id: 'u2' } }), /先「确认候选版本」/)
  await store.confirmWorkflowTarget(live(), { target: 'abc1234', actor: { kind: 'human', id: 'u1' } })
  assert.equal((await store.importWorkflowValidations(live(), { records: [record('AC-ORD-001')] })).created, 1)
  assert.equal(store.workflowView(live()).acs.find(ac => ac.id === 'AC-ORD-001').state, 'passed')
  // F1：旧版本记录（目标 aaa111）不能靠重新导入变成当前候选的通过，整批拒绝。
  await assert.rejects(() => store.importWorkflowValidations(live(),
    { records: [record('AC-ORD-002', { target: 'aaa111' })] }), /target.*不一致|目标.*不一致/)
  const ledger = store.workflowStore(live())
  assert.equal((await ledger.listRecords('verification')).records.length, 1)
  // F2：证据文件被删掉，通过降级为证据不足（AC-010）。
  await rm(join(stateDir, 'artifacts', GATE_REF))
  await store.refreshWorkflow(live())
  const missing = store.workflowView(live()).acs.find(ac => ac.id === 'AC-ORD-001')
  assert.equal(missing.state, 'unverified')
  assert.equal(missing.validity, 'missing-evidence')
  await writeFile(join(stateDir, 'artifacts', GATE_REF), 'all gates passed\n')
  await store.refreshWorkflow(live())
  assert.equal(store.workflowView(live()).acs.find(ac => ac.id === 'AC-ORD-001').state, 'passed')
  // R02：文件在但被清空/替换，同样不算证据（存在的路径不是证据，可读且对得上才是）。
  await writeFile(join(stateDir, 'artifacts', GATE_REF), '')
  await store.refreshWorkflow(live())
  assert.equal(store.workflowView(live()).acs.find(ac => ac.id === 'AC-ORD-001').state, 'unverified')
  await writeFile(join(stateDir, 'artifacts', GATE_REF), 'all gates passed\n')
  const sha = createHash('sha256').update('all gates passed\n').digest('hex')
  await store.importWorkflowValidations(live(), { records: [record('AC-ORD-002', { evidenceSha256: sha })] })
  assert.equal(store.workflowView(live()).acs.find(ac => ac.id === 'AC-ORD-002').state, 'passed')
  await writeFile(join(stateDir, 'artifacts', GATE_REF), 'all gates passed\nbut truncated\n')
  await store.refreshWorkflow(live())
  assert.equal(store.workflowView(live()).acs.find(ac => ac.id === 'AC-ORD-002').state, 'unverified')
  await writeFile(join(stateDir, 'artifacts', GATE_REF), 'all gates passed\n')
  // 残留项：声明了字节数就要按字节数核对——28 字节的证据被截成 1 字节不能继续算通过。
  const bytes = Buffer.byteLength('all gates passed\n')
  await store.importWorkflowValidations(live(), { records: [record('AC-ORD-003', { evidenceBytes: bytes })] })
  assert.equal(store.workflowView(live()).acs.find(ac => ac.id === 'AC-ORD-003').state, 'passed')
  await writeFile(join(stateDir, 'artifacts', GATE_REF), 'a')
  await store.refreshWorkflow(live())
  assert.equal(store.workflowView(live()).acs.find(ac => ac.id === 'AC-ORD-003').state, 'unverified')
  await writeFile(join(stateDir, 'artifacts', GATE_REF), 'all gates passed\n')
  // R01：外部记录缺被测身份时必须整批拒绝，不能补成当前版本。
  await assert.rejects(() => store.importWorkflowValidations(live(),
    { records: [{ acId: 'AC-ORD-003', verifier: { kind: 'program', id: 'gates' }, method: 'verify', observed: 'ok', result: 'passed', evidenceRefs: [GATE_REF] }] }),
    /必须携带被测版本/)
  assert.equal((await ledger.listRecords('verification')).records.length, 3)
  // F3：换环境是一次新的绑定，旧环境结果不再有效。
  const prod = await store.confirmWorkflowTarget(live(), { target: 'abc1234', environment: 'prod', actor: { kind: 'human', id: 'u1' } })
  assert.equal(prod.contract.environment, 'prod')
  assert.equal(prod.contract.revision, 2)
  assert.equal(prod.acs.find(ac => ac.id === 'AC-ORD-001').validity, 'stale')
  await assert.rejects(() => store.importWorkflowValidations(live(),
    { records: [record('AC-ORD-001', { environment: 'uat' })] }), /验证环境/)
  await rm(root, { recursive: true, force: true })
})

test('M1：规格预期改了之后旧记录不再支持通过，确认新修订前一直标待确认（AC-005）', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  const record = acId => boundRecord(store, goal, acId)
  await store.confirmWorkflowTarget(goal, { target: 'abc1234', actor: { kind: 'human', id: 'u1' } })
  const imported = await store.importWorkflowValidations(store.get(goal.id), {
    records: [record('AC-ORD-001'), record('AC-ORD-002'), record('AC-ORD-003'), record('AC-ORD-004')] })
  assert.equal(imported.workflow.acs.find(ac => ac.id === 'AC-ORD-001').state, 'passed')
  // 规格里的预期变了（同一份 AC 表，AC-ORD-001 的预期从「生成订单」改成「生成订单+回执」）。
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC.replace('| 生成订单 |', '| 生成订单并推送回执 |'))
  await store.refreshSpecs(wfConfig, { force: true })
  await store.tick({ config: wfConfig, deployments: [], now: Date.now() / 1000 })
  const drifted = store.workflowView(store.get(goal.id))
  assert.equal(drifted.contract.specDrift, true)
  assert.notEqual(drifted.outcome, 'passed')
  // 有记录的 AC 全过期；从没记录过的 AC 无从过期，仍是 unbound。
  assert.equal(drifted.acs.filter(ac => ac.id !== 'AC-ORD-005').every(ac => ac.validity === 'stale'), true)
  assert.equal(drifted.acs.find(ac => ac.id === 'AC-ORD-005').validity, 'unbound')
  // F4：确认新规格时重建 AC 定义与逐项摘要，而不是只换总摘要。
  const ledger = store.workflowStore(store.get(goal.id))
  await ledger.load()
  const oldDigest = ledger.ensureLoaded().contract.acs.find(ac => ac.id === 'AC-ORD-001').digest
  // 人确认候选版本即连同当前规格快照一起确认：漂移消失，但旧记录仍要按新表重验。
  const reconfirmed = await store.confirmWorkflowTarget(store.get(goal.id), { target: 'abc1234', actor: { kind: 'human', id: 'u1' } })
  assert.equal(reconfirmed.contract.specDrift, false)
  assert.equal(reconfirmed.acs.find(ac => ac.id === 'AC-ORD-001').validity, 'stale')
  const newDigest = ledger.ensureLoaded().contract.acs.find(ac => ac.id === 'AC-ORD-001').digest
  assert.notEqual(newDigest, oldDigest, '确认后 AC 摘要跟随新规格重建')
  await rm(root, { recursive: true, force: true })
})

test('验收漂移只看契约冻结的 AC：新增无关 UC 文件不会让既有记录变旧', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store, { scope: ['AC-ORD-002'] }), wfConfig)
  await store.confirmWorkflowTarget(goal, { target: 'abc1234', actor: { kind: 'human', id: 'u1' } })
  await store.importWorkflowValidations(store.get(goal.id), { records: [boundRecord(store, goal, 'AC-ORD-002')] })
  const before = store.workflowView(store.get(goal.id))
  assert.equal(before.outcome, 'passed')
  await writeFile(join(root, 'docs/specs/use-cases/invoice.md'), [
    '## UC-INV 发票', 'AC-INV-001', '',
    '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
    '| --- | --- | --- | --- | --- | --- |',
    '| AC-INV-001 | 发票导入 | 正常 | 导入 | 生成草稿 | 单测 |',
  ].join('\n'))
  await store.refreshSpecs(wfConfig, { force: true })
  await store.tick({ config: wfConfig, deployments: [], now: Date.now() / 1000 })
  const after = store.workflowView(store.get(goal.id))
  assert.notEqual(store.specsOf(store.get(goal.id)).digest, before.contract.specDigest)
  assert.equal(after.contract.specDrift, false)
  assert.equal(after.contract.specDigest, before.contract.specDigest)
  assert.equal(after.outcome, 'passed')
  assert.equal(after.acs.find(ac => ac.id === 'AC-ORD-002').state, 'passed')
  const reconfirmed = await store.confirmWorkflowTarget(store.get(goal.id), { target: 'abc1234', actor: { kind: 'human', id: 'u1' } })
  assert.equal(reconfirmed.contract.revision, before.contract.revision)
  assert.equal(reconfirmed.contract.specDigest, before.contract.specDigest)
  assert.equal(reconfirmed.outcome, 'passed')
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC.replace('| 提示缺货 |', '| 提示缺货并锁定库存 |'))
  await store.refreshSpecs(wfConfig, { force: true })
  await store.tick({ config: wfConfig, deployments: [], now: Date.now() / 1000 })
  const drifted = store.workflowView(store.get(goal.id))
  assert.equal(drifted.contract.specDrift, true)
  assert.equal(drifted.acs.find(ac => ac.id === 'AC-ORD-002').validity, 'stale')
})

test('P1：重启后的 GoalStore 能接管已有目标的台账并写入（不再 409）', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store, { mode: 'loop' }), wfConfig)
  // A restarted engine loads the same state dir: the goal exists, the ledger exists, but this GoalStore never claimed it.
  const restarted = new GoalStore({ stateDir: store.stateDir, log: () => {} })
  await restarted.load()
  const live = restarted.get(goal.id)
  assert.ok(live.workflowRef, 'the goal record survives the restart')
  const confirmed = await restarted.confirmWorkflowTarget(live, { target: 'abc1234', environment: 'uat' })
  assert.equal(confirmed.contract.target, 'abc1234')
  assert.ok(Number(restarted.workflowStore(live).generation) >= 1, 'the restarted GoalStore holds a generation')
  await rm(root, { recursive: true, force: true })
})

test('T06：绑定冻结候选只把 target 收到候选上，保持契约修订不变（deliveryHold 精确匹配）', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  await assert.rejects(() => store.bindWorkflowCandidate(goal, { candidate: 'def5678' }), /先确认契约范围/)
  await store.confirmWorkflowTarget(goal, { target: 'abc1234', actor: { kind: 'human', id: 'u1' } })
  await assert.rejects(() => store.bindWorkflowCandidate(store.get(goal.id), { candidate: 'nope' }), /提交 SHA/)
  const bound = await store.bindWorkflowCandidate(store.get(goal.id), { candidate: 'def5678', expectedRevision: 1 })
  assert.equal(bound.contract.target, 'def5678')
  assert.equal(bound.contract.revision, 1, 'D-15：候选绑定不递增 revision，避免重开已完成节点')
  const ledger = store.workflowStore(store.get(goal.id))
  await ledger.load()
  const decisions = (await ledger.listRecords('decision')).records.filter(record => record.decision === 'bind-candidate')
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].previousTarget, 'abc1234')
  assert.equal(decisions[0].contractRevision, 1)
  await rm(root, { recursive: true, force: true })
})

test('workflow goal exposes the frozen candidate and only asks for human ACs after a target is bound', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'],
    workflow: { enabled: true, template: 'change' } }] }
  const goal = await store.open(await draft(store, { mode: 'loop' }), wfConfig)
  await store.confirmWorkflowScope(store.get(goal.id), {})
  // 候选未绑定前人工 AC 不可操作：「需要你」不能把这些 AC 当成待办，否则只会把人引到一排禁用按钮。
  let projection = store.project(store.get(goal.id), { config: wfConfig })
  assert.equal(projection.progress.manualPending.length, 1)
  assert.notEqual(projection.needsHumanKind, 'ac-confirm')
  assert.equal(projection.needsHuman, false)
  assert.deepEqual(projection.attention, [])
  // implement 节点在写 outputs 前就被环境失败停住时，投影仍从停在 hold 的工单带出冻结候选。
  const candidate = { id: 'cand_view', commit: 'a'.repeat(40), tree: 'b'.repeat(40), digest: 'digest_view', baseSha: 'c'.repeat(40) }
  const ledger = await store.workflowFor(store.get(goal.id))
  await ledger.patchNode('implement', { status: 'waiting-external', attempt: 1, ticketId: 'tkt-held',
    lastError: { class: 'environment', code: 'budget', reason: '目标预算用尽：tokens 已达到 0，不能再启动 worker' } })
  store.engine = { state: { tickets: { 'tkt-held': { id: 'tkt-held', status: 'workflow-held',
    workflowHold: { candidate } } }, runs: [] } }
  const fromTicket = await store.refreshWorkflow(store.get(goal.id))
  assert.deepEqual(fromTicket.candidate, { id: 'cand_view', commit: 'a'.repeat(40), tree: 'b'.repeat(40),
    digest: 'digest_view', baseSha: 'c'.repeat(40), nodeId: 'implement', ticketId: 'tkt-held' })
  // 节点自己 succeeded 并落账 outputs.candidate 时优先读节点，不再依赖工单是否还在。
  store.engine = { state: { tickets: {}, runs: [] } }
  await ledger.patchNode('implement', { status: 'succeeded', outputs: { candidate } })
  assert.deepEqual((await store.refreshWorkflow(store.get(goal.id))).candidate, {
    id: 'cand_view', commit: 'a'.repeat(40), tree: 'b'.repeat(40), digest: 'digest_view', baseSha: 'c'.repeat(40),
    nodeId: 'implement' })
  // 没有任何冻结候选时明确给 null（旧 Host 没有该字段时客户端按无候选处理）。
  await ledger.patchNode('implement', { outputs: {}, ticketId: null })
  assert.equal((await store.refreshWorkflow(store.get(goal.id))).candidate, null)
  // 绑定被测版本后，人工 AC 才成为真正可点的待办。
  await store.confirmWorkflowTarget(store.get(goal.id), { target: candidate.commit })
  projection = store.project(store.get(goal.id), { config: wfConfig })
  assert.equal(projection.needsHumanKind, 'ac-confirm')
  assert.equal(projection.needsHuman, true)
  assert.ok(projection.attention.some(item => item.id === 'ac:AC-ORD-005'))
  await rm(root, { recursive: true, force: true })
})

test('T06：发布失败停在 waiting-external 的 deliver 节点可被 workflow.retry 放回 pending（AC-T06-02）', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'],
    workflow: { enabled: true, template: 'change' } }] }
  const goal = await store.open(await draft(store, { mode: 'loop' }), wfConfig)
  assert.equal(goal.workflowRef?.template, 'change', 'change 模板才有 deliver 节点')
  const ledger = store.workflowStore(goal)
  await ledger.load()
  // 控制器发布失败后写下的就是这一状态（环境类失败原因），人工重试是唯一的重开方式。
  await ledger.patchNode('deliver', { status: 'waiting-external',
    lastError: { class: 'environment', code: 'publish-failed', reason: '发布失败：远端拒绝：权限不足' } })
  const retried = await store.workflowNodeAction(store.get(goal.id), { nodeId: 'deliver', action: 'retry' })
  assert.equal(retried.node.status, 'pending')
  assert.equal(retried.node.lastError, null)
  assert.equal(store.workflowStore(goal).ensureLoaded().nodes.find(node => node.id === 'deliver').status, 'pending')
  await rm(root, { recursive: true, force: true })
})

test('P1-3：台账 completed 后目标同步为 done，投影、活动集合与同仓队列一致', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }] }
  const first = await store.open(await draft(store, { mode: 'loop' }), wfConfig)
  const second = await store.open(await draft(store, { mode: 'loop' }), wfConfig)
  assert.equal(second.state, 'queued')
  // 让台账真的收口：确认候选、逐 AC 通过（含人工），再把工作流标成 pr-ready。
  await store.confirmWorkflowTarget(store.get(first.id), { target: 'abc1234', actor: { kind: 'human', id: 'u1' } })
  const record = acId => boundRecord(store, first, acId)
  await store.importWorkflowValidations(store.get(first.id), {
    records: [record('AC-ORD-001'), record('AC-ORD-002'), record('AC-ORD-003'), record('AC-ORD-004')] })
  await store.confirmAc(first.id, { acId: 'AC-ORD-005', result: 'passed', evidence: '现场走过',
    actor: { kind: 'human', id: 'u2' } })
  assert.equal(store.workflowView(store.get(first.id)).outcome, 'passed')
  const ledger = store.workflowStore(first)
  await ledger.setStatus('completed', { endpoint: 'pr-ready' })
  store.engine = { state: { tickets: {}, runs: [] }, ctx: {} }
  await store.tick({ config: wfConfig, tickets: [], deployments: [], now: Date.now() / 1000 })
  const done = store.get(first.id)
  assert.equal(done.state, 'done', '台账完成必须把目标带出进行中')
  assert.equal(done.phase, 'verdict')
  assert.equal(done.endpoint, 'pr-ready')
  assert.equal(store.get(second.id).state, 'active', '同仓目标完成后，排队的下一个目标开始')
  assert.equal(store.list().filter(goal => goal.state === 'active').some(goal => goal.id === first.id), false,
    '完成的目标不再属于活动集合')
  const projection = store.project(done, { config: wfConfig })
  assert.equal(projection.state, 'done')
  assert.equal(projection.endpoint, 'pr-ready')
  assert.equal(projection.needsHuman, false)
  assert.equal(projection.progress.passed, 5, '投影读台账的逐 AC 结论，而不是空 acResults')
  const allAcs = projection.progress.conditions.find(row => row.id === 'all_acs_verified')
  assert.equal(allAcs.state, 'met')
  const uat = () => projection.progress.conditions.find(row => row.id === 'uat_deployed_ok')
  assert.equal(uat().state, 'unmet', 'PR 可审阅不是已合并/已部署')
  assert.match(uat().detail, /PR 可审阅/)
  // 更强的终点分别显示，不能把 PR 可审阅说成合并或部署。
  await ledger.setStatus('completed', { endpoint: 'merged' })
  await store.refreshWorkflow(done)
  const merged = store.project(done, { config: wfConfig })
  assert.equal(merged.endpoint, 'merged')
  assert.equal(merged.progress.conditions.find(row => row.id === 'uat_deployed_ok').state, 'unmet')
  assert.match(merged.progress.conditions.find(row => row.id === 'uat_deployed_ok').detail, /已合并，尚未部署/)
  await ledger.setStatus('completed', { endpoint: 'deployed' })
  await store.refreshWorkflow(done)
  const deployedEnd = store.project(done, { config: wfConfig })
  assert.equal(deployedEnd.endpoint, 'deployed')
  assert.equal(deployedEnd.progress.conditions.find(row => row.id === 'uat_deployed_ok').state, 'met')
  await rm(root, { recursive: true, force: true })
})

test('change 工作流以 MR 可审阅为终点：完成条件是 MR 必需检查通过，收口时条件全部达成', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'],
    workflow: { enabled: true, template: 'change' } }] }
  const goal = await store.open(await draft(store, { mode: 'loop' }), wfConfig)
  assert.deepEqual(goal.doneWhen[0], { id: 'pr-ready', label: 'GitLab MR 必需检查通过，等待授权合并', state: 'waiting' })
  const todo = store.project(goal, { config: wfConfig }).progress.conditions.find(row => row.id === 'pr-ready')
  assert.equal(todo.state, 'waiting')
  assert.match(todo.detail, /GitLab MR 必需检查通过/)
  await store.confirmWorkflowTarget(goal, { target: 'abc1234', actor: { kind: 'human', id: 'u1' } })
  const records = ['AC-ORD-001', 'AC-ORD-002', 'AC-ORD-003', 'AC-ORD-004'].map(id => boundRecord(store, goal, id))
  await store.importWorkflowValidations(store.get(goal.id), { records })
  await store.confirmAc(goal.id, { acId: 'AC-ORD-005', result: 'passed', evidence: '现场走过', actor: { kind: 'human', id: 'u2' } })
  const ledger = store.workflowStore(goal)
  await ledger.setStatus('completed', { endpoint: 'pr-ready' })
  store.engine = { state: { tickets: {}, runs: [] }, ctx: {} }
  await store.tick({ config: wfConfig, tickets: [], deployments: [], now: Date.now() / 1000 })
  const done = store.get(goal.id)
  assert.equal(done.state, 'done')
  const projection = store.project(done, { config: wfConfig })
  const conditions = projection.progress.conditions
  const pr = conditions.find(row => row.id === 'pr-ready')
  assert.equal(pr.state, 'met')
  assert.match(pr.detail, /PR 可审阅/)
  assert.equal(conditions.find(row => row.id === 'all_acs_verified').state, 'met')
  assert.equal(conditions.some(row => row.id === 'uat_deployed_ok'), false)
  assert.deepEqual(conditions.filter(row => row.state !== 'met').map(row => row.id), [])
  assert.equal(projection.nextActionI18n?.code, 'goals.next.done')
  // 旧记录沿用 uat_deployed_ok、契约终点仍是 pr-ready：同样按 MR 可审阅条件读取，不能把完成说成未达成。
  await store.atomic(state => {
    const live = state.goals.find(item => item.id === goal.id)
    live.doneWhen[0] = { id: 'uat_deployed_ok', label: 'UAT 部署成功', state: 'waiting' }
    return live
  })
  const legacy = store.project(store.get(goal.id), { config: wfConfig }).progress.conditions
    .find(row => row.id === 'uat_deployed_ok')
  assert.equal(legacy.state, 'met')
  assert.equal(legacy.label, 'GitLab MR 必需检查通过，等待授权合并')
  assert.match(legacy.detail, /PR 可审阅/)
  await rm(root, { recursive: true, force: true })
})

test('GitHub 的 change 工作流完成条件使用 PR 措辞', async () => {
  const { root, store, config } = await fixture()
  const ghConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, gitlab: { baseUrl: 'https://github.com' },
    bots: ['beta'], workflow: { enabled: true, template: 'change' } }] }
  const goal = await store.open(await draft(store, { mode: 'loop' }), ghConfig)
  assert.deepEqual(goal.doneWhen[0], { id: 'pr-ready', label: 'PR 必需检查通过，等待授权合并', state: 'waiting' })
  await rm(root, { recursive: true, force: true })
})

test('AC-SDLC-022：迟到/重复的人工确认被拒绝或幂等，不落到新版本', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  await store.confirmWorkflowTarget(store.get(goal.id), { target: 'aaa1111', actor: { kind: 'human', id: 'u1' } })
  const live = () => store.get(goal.id)
  const confirm = (overrides = {}) => store.confirmAc(live().id, {
    acId: 'AC-ORD-005', result: 'passed', evidence: '现场走过', expectedRevision: 1, expectedTarget: 'aaa1111',
    requestId: 'req-ac-1', actor: { kind: 'human', id: 'u2' }, ...overrides })
  const first = await confirm()
  const replay = await confirm()
  assert.equal(replay.id, first.id, '同一 requestId 的重放落到同一条记录')
  const ledger = store.workflowStore(live())
  assert.equal((await ledger.listRecords('verification')).records.length, 1)
  // 同一个 requestId 换内容（结论不同）必须拒绝，而不是写出第二条相反事实。
  await assert.rejects(() => confirm({ result: 'failed' }), /requestId/)
  assert.equal((await ledger.listRecords('verification')).records.length, 1)
  // 换 target：旧修订/旧候选的迟到确认被拒，不落到新版本上。
  await store.confirmWorkflowTarget(live(), { target: 'bbb2222', actor: { kind: 'human', id: 'u1' } })
  assert.equal(live().workflowRef.contractRevision, 2)
  await assert.rejects(() => confirm({ requestId: 'req-ac-2' }), /契约修订已变/)
  await assert.rejects(() => confirm({ requestId: 'req-ac-3', expectedRevision: 2 }), /被测版本已变/)
  // 用当前版本确认仍然可以落账。
  const fresh = await confirm({ requestId: 'req-ac-4', expectedRevision: 2, expectedTarget: 'bbb2222' })
  assert.equal(fresh.target, 'bbb2222')
  assert.equal((await ledger.listRecords('verification')).records.length, 2)
  await rm(root, { recursive: true, force: true })
})

test('AC-SDLC-041：节点详情的 Bot 与选择理由来自执行器写回工单的派单记录', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'],
    workflow: { enabled: true, template: 'change' } }] }
  const goal = await store.open(await draft(store), wfConfig)
  store.engine = { state: { tickets: {
    tkt_x: { id: 'tkt_x', workflow: { selection: { source: 'explicit-repo', picked: 'reviewer',
      because: '仓库按节点角色 review-code 指定', candidates: ['reviewer'], degraded: null,
      nodeSource: 'node-bot', at: '2026-01-01T00:00:00Z' } } },
  }, runs: [] }, ctx: {} }
  await store.workflowStore(goal).atomic(state => {
    const node = state.nodes.find(entry => entry.id === 'review')
    node.status = 'succeeded'; node.ticketId = 'tkt_x'; node.summary = '复核通过'
    return state
  })
  const view = await store.refreshWorkflow(store.get(goal.id))
  const review = view.nodes.find(entry => entry.id === 'review')
  assert.equal(review.botId, 'reviewer')
  assert.equal(review.selection.nodeSource, 'node-bot')
  assert.equal(review.selection.because, '仓库按节点角色 review-code 指定')
  await rm(root, { recursive: true, force: true })
})

test('AC-SDLC-042：节点改派只更新下次派单的选择，已跑尝试与结果保留', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'],
    workflow: { enabled: true, template: 'change' } }] }
  const goal = await store.open(await draft(store), wfConfig)
  await store.workflowStore(goal).atomic(state => {
    const node = state.nodes.find(entry => entry.id === 'review')
    node.status = 'failed'; node.attempt = 1; node.runIds = ['run-1']; node.summary = '旧的复核结论'
    return state
  })
  const assigned = await store.workflowNodeAction(store.get(goal.id), { nodeId: 'review', action: 'assign', botId: 'beta' })
  assert.equal(assigned.node.botId, 'beta')
  assert.equal(assigned.node.status, 'failed', '改派不假装失败已恢复')
  assert.deepEqual(assigned.node.runIds, ['run-1'])
  assert.equal(assigned.node.summary, '旧的复核结论')
  await assert.rejects(() => store.workflowNodeAction(store.get(goal.id), { nodeId: 'review', action: 'assign', botId: 'bad id!' }),
    /不合法/)
  await rm(root, { recursive: true, force: true })
})

test('AC-SDLC-029：工作流人工节点进入「需要你」，下一步指向确认候选版本', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'],
    workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store, { mode: 'loop' }), wfConfig)
  assert.equal(goal.workflowRef?.template, 'validation-only')
  await store.workflowStore(goal).atomic(state => {
    const node = state.nodes.find(entry => entry.id === 'confirm-target')
    node.status = 'waiting-human'
    return state
  })
  await store.refreshWorkflow(store.get(goal.id))
  const projection = store.project(store.get(goal.id), { config: wfConfig })
  assert.equal(projection.needsHuman, true, '等人工的工作流节点必须进入「需要你」')
  assert.equal(projection.needsHumanKind, 'workflow-human')
  assert.match(projection.needsHumanReason, /confirm-target/)
  assert.match(projection.needsHumanReason, /确认被测候选版本/)
  assert.match(projection.nextAction, /confirm-target/)
  assert.match(projection.nextAction, /确认被测候选版本/)
  assert.doesNotMatch(projection.nextAction, /先去队列建单/, '下一步不能被旧的建单提示抢先')
  await rm(root, { recursive: true, force: true })
})

test('AC-025：环境故障不降级 AC、不进代码修复，同现象复用并计数', async () => {
  const { root, store, config } = await fixture()
  const goal = await store.open(await draft(store, { mode: 'loop' }), config)
  await store.atomic(state => {
    const live = state.goals.find(item => item.id === goal.id)
    live.acResults = { 'AC-ORD-001': 'passed' }
    return state
  })
  const first = { id: 'tkt_env1', goalId: goal.id, title: '导出 500', body: '复现：导出 500',
    status: 'failed', round: 1, updatedAt: new Date().toISOString(), links: {} }
  const run = { id: 'run_env1', ticketId: 'tkt_env1', status: 'failed', errorCode: 'prepare_failed',
    startedAt: '2026-01-01T00:00:00Z' }
  await store.tick({ config, tickets: [first], deployments: [], runs: [run], now: Date.now() / 1000 })
  const after = store.get(goal.id)
  assert.equal(after.acResults['AC-ORD-001'], 'passed', '环境故障不是这条 AC 的失败证据')
  assert.notEqual(after.phase, 'fixing', '环境故障不进代码修复')
  assert.equal(after.issues.length, 1)
  assert.equal(after.issues[0].category, 'environment')
  assert.equal(after.issues[0].occurrences, 1)
  // 同一现象从另一张工单再次出现：复用同一条 finding，只累计次数。
  const second = { ...first, id: 'tkt_env2', updatedAt: new Date(Date.now() + 1000).toISOString() }
  const run2 = { ...run, id: 'run_env2', ticketId: 'tkt_env2' }
  await store.tick({ config, tickets: [first, second], deployments: [], runs: [run, run2], now: Date.now() / 1000 + 1 })
  const again = store.get(goal.id)
  assert.equal(again.issues.length, 1)
  assert.equal(again.issues[0].occurrences, 2)
  await rm(root, { recursive: true, force: true })
})

test('AC-025：收敛 findings 进工作流投影，按稳定 id 去重并计数', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'],
    workflow: { enabled: true, template: 'converge' } }] }
  const goal = await store.open(await draft(store, { mode: 'loop' }), wfConfig)
  await store.workflowStore(goal).atomic(state => {
    state.findings = [
      { id: 'fnd_1', fingerprint: 'fp1', category: 'code-defect', state: 'open', acIds: ['AC-ORD-001'], summary: '登录 500', occurrences: 2 },
      { id: 'fnd_2', fingerprint: 'fp2', category: 'environment', state: 'open', acIds: [], summary: 'CI 不可达', occurrences: 1 },
    ]
    return state
  })
  const view = await store.refreshWorkflow(store.get(goal.id))
  assert.deepEqual(view.findings.counts,
    { total: 2, open: 2, fixed: 0, verified: 0, environment: 1, business: 0, code: 1 })
  assert.equal(view.findings.items[0].id, 'fnd_1')
  assert.equal(view.findings.items[0].occurrences, 2)
  await rm(root, { recursive: true, force: true })
})

test('T07/AC-025：环境故障可由人记录处理结论并按 target 收口；代码缺陷不能人工关闭', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'],
    workflow: { enabled: true, template: 'converge' } }] }
  const goal = await store.open(await draft(store, { mode: 'loop' }), wfConfig)
  await store.confirmWorkflowTarget(goal, { target: 'abc1234', actor: { kind: 'human', id: 'u1' } })
  const ledger = store.workflowStore(store.get(goal.id))
  await ledger.load()
  let waitingNodeId = ''
  await ledger.atomic(state => {
    state.status = 'waiting'
    state.findings = [
      { id: 'fnd_env', fingerprint: 'fp-env', category: 'environment', acIds: ['AC-ORD-001'], phenomenon: 'deploy-502',
        summary: 'UAT 部署环境 502', state: 'open', occurrences: 2, target: 'abc1234' },
      { id: 'fnd_code', fingerprint: 'fp-code', category: 'code-defect', acIds: ['AC-ORD-002'], phenomenon: 'paging',
        summary: '导出分页少一页', state: 'open', occurrences: 1, target: 'abc1234' },
    ]
    const node = state.nodes.find(entry => entry.id === 'merge-findings') ?? state.nodes[0]
    node.status = 'waiting-external'
    node.lastError = { class: 'environment', reason: '1 项环境故障待处理：fnd_env' }
    waitingNodeId = node.id
    return state
  })
  const live = store.get(goal.id)
  await assert.rejects(() => store.resolveWorkflowFinding(live, { findingId: 'fnd_code', note: '先放过' }),
    /代码缺陷必须走修复/)
  await assert.rejects(() => store.resolveWorkflowFinding(live, { findingId: 'fnd_env', note: '  ' }),
    /写明结论/)
  await assert.rejects(() => store.resolveWorkflowFinding(live, { findingId: 'fnd_nope', note: 'x' }), /没有 finding/)
  // 旧页面带来的 target 不能落到新版本上；服务端只接受仍匹配当前契约的处理。
  await assert.rejects(() => store.resolveWorkflowFinding(live,
    { findingId: 'fnd_env', note: '环境已恢复', expectedTarget: 'old999' }), /被测版本已变/)
  const findingView = await store.refreshWorkflow(live)
  const findingDigest = findingView.findings.items.find(item => item.id === 'fnd_env').digest
  assert.equal(findingDigest, findingSnapshotOf(ledger.ensureLoaded().findings[0], ledger.ensureLoaded().contract))
  const resolved = await store.resolveWorkflowFinding(live, { findingId: 'fnd_env', note: 'UAT 环境已恢复，导出已重跑',
    actor: { kind: 'human', id: 'u1' }, requestId: 'req-env-1', expectedFindingDigest: findingDigest })
  assert.equal(resolved.finding.state, 'verified')
  assert.equal(resolved.finding.verifiedTarget, 'abc1234')
  assert.equal(resolved.finding.verifiedBy, 'human')
  assert.equal(resolved.finding.resolvedBy.id, 'u1')
  const after = ledger.ensureLoaded()
  assert.equal(after.status, 'active', '等在这条 finding 上的目标恢复推进')
  const waitingNode = after.nodes.find(entry => entry.id === waitingNodeId)
  assert.equal(waitingNode.status, 'pending', '等待节点放回 pending')
  assert.equal(waitingNode.lastError, null)
  assert.equal(after.nodes.filter(entry => entry.status === 'waiting-external').length, 0)
  const decisions = (await ledger.listRecords('decision')).records.filter(record => record.decision === 'resolve-finding')
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].findingId, 'fnd_env')
  assert.equal(decisions[0].target, 'abc1234')
  assert.equal(decisions[0].note, 'UAT 环境已恢复，导出已重跑')
  // 同一 requestId 的重放落地到同一条结论，不报错也不重复记录。
  const replay = await store.resolveWorkflowFinding(store.get(goal.id), { findingId: 'fnd_env', note: 'UAT 环境已恢复，导出已重跑',
    actor: { kind: 'human', id: 'u1' }, requestId: 'req-env-1', expectedFindingDigest: findingDigest })
  assert.equal(replay.finding.state, 'verified')
  assert.equal(replay.replayed, true)
  assert.equal((await ledger.listRecords('decision')).records.filter(record => record.decision === 'resolve-finding').length, 1)
  await assert.rejects(store.resolveWorkflowFinding(store.get(goal.id), { findingId: 'fnd_env', note: 'changed reason',
    actor: { kind: 'human', id: 'u1' }, requestId: 'req-env-1', expectedFindingDigest: findingDigest }), /请求.*不同|重放.*不同/)
  const decisionFile = ledger.recordPath(resolved.finding.resolutionDecisionRef)
  const original = await readFile(decisionFile, 'utf8')
  try {
    await rm(decisionFile)
    const missing = await store.refreshWorkflow(live)
    assert.equal(missing.findings.counts.verified, 0, 'missing human originals cannot support a verified finding')
    assert.match(missing.findings.items.find(item => item.id === 'fnd_env').resolutionProblem, /原件缺失/)
    await writeFile(decisionFile, JSON.stringify({ ...JSON.parse(original), note: 'altered original' }))
    const tamperedReplay = await store.resolveWorkflowFinding(store.get(goal.id), { findingId: 'fnd_env', note: 'UAT 环境已恢复，导出已重跑',
      actor: { kind: 'human', id: 'u1' }, requestId: 'req-env-1', expectedFindingDigest: findingDigest })
    assert.equal(tamperedReplay.replayed, true)
  } finally { await writeFile(decisionFile, original) }
  try {
    await rm(decisionFile)
    const missingReplay = await store.resolveWorkflowFinding(live, { findingId: 'fnd_env', note: 'UAT 环境已恢复，导出已重跑',
      actor: { kind: 'human', id: 'u1' }, requestId: 'req-env-1', expectedFindingDigest: findingDigest })
    assert.equal(missingReplay.replayed, true)
    const reviewed = await store.resolveWorkflowFinding(live, { findingId: 'fnd_env', note: '重新审阅后记录的新结论',
      actor: { kind: 'human', id: 'u1' }, requestId: 'req-env-reaffirm', expectedFindingDigest: findingDigest })
    assert.notEqual(reviewed.finding.resolutionDecisionRef, resolved.finding.resolutionDecisionRef)
    assert.equal((await store.refreshWorkflow(live)).findings.counts.verified, 1)
  } finally { await writeFile(decisionFile, original) }
  await rm(root, { recursive: true, force: true })
})

test('finding resolution refuses a stale observation and preserves a recurrence that arrives during the decision', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  await store.confirmWorkflowTarget(goal, { target: 'abc1234' })
  const ledger = store.workflowStore(goal)
  const input = { category: 'environment', phenomenon: 'deploy-502', summary: 'UAT 502', target: 'abc1234' }
  await ledger.atomic(state => { state.findings = mergeFindings([], [input], { source: 'report-A' }).findings })
  const first = ledger.ensureLoaded().findings[0]
  const old = findingSnapshotOf(first, ledger.ensureLoaded().contract)
  await ledger.atomic(state => { state.findings = mergeFindings(state.findings, [input], { source: 'report-B' }).findings })
  await assert.rejects(store.resolveWorkflowFinding(goal, { findingId: first.id, note: 'old note', expectedFindingDigest: old }), /观察.*变|发现.*变/)
  const before = ledger.ensureLoaded().findings[0], digest = findingSnapshotOf(before, ledger.ensureLoaded().contract)
  const append = ledger.appendRecord.bind(ledger)
  ledger.appendRecord = async record => {
    const result = await append(record)
    if (record.decision === 'resolve-finding') await ledger.atomic(state => {
      state.findings = mergeFindings(state.findings, [input], { source: 'report-C' }).findings
    })
    return result
  }
  await assert.rejects(store.resolveWorkflowFinding(goal, { findingId: first.id, note: 'reviewed B', expectedFindingDigest: digest }), /观察.*变|发现.*变/)
  assert.equal(ledger.ensureLoaded().findings[0].state, 'open')
  assert.equal(ledger.ensureLoaded().findings[0].occurrences, 3)
  ledger.appendRecord = append
  const current = ledger.ensureLoaded().findings[0]
  const request = { findingId: current.id, note: 'reviewed C', expectedFindingDigest: findingSnapshotOf(current, ledger.ensureLoaded().contract),
    requestId: 'review-current-C' }
  const results = await Promise.all([store.resolveWorkflowFinding(goal, request), store.resolveWorkflowFinding(goal, request)])
  assert.ok(results.some(result => result.replayed))
  assert.equal((await ledger.listRecords('decision')).records.filter(row => row.decision === 'resolve-finding').length, 2,
    'one unapplied raced intent and one applied idempotent decision')
  await ledger.atomic(state => { state.findings = mergeFindings(state.findings, [input], { source: 'report-D' }).findings })
  await assert.rejects(store.resolveWorkflowFinding(goal, { ...request, requestId: 'review-current-D' }), /发现.*变/)
  assert.equal(ledger.ensureLoaded().findings[0].state, 'open')
  assert.equal(ledger.ensureLoaded().findings[0].occurrences, 4)
  await assert.rejects(store.resolveWorkflowFinding(goal, { findingId: first.id, note: 'missing snapshot',
    requestId: 'missing-finding-snapshot', __legacyRawDecision: true }), /缺少必需的目标快照字段/)
  await store.confirmWorkflowTarget(goal, { target: 'new-candidate' })
  const newContract = ledger.ensureLoaded().contract
  const newDigest = findingSnapshotOf(ledger.ensureLoaded().findings[0], newContract)
  await assert.rejects(store.resolveWorkflowFinding(goal, { findingId: first.id, note: 'old revision',
    expectedFindingDigest: newDigest, expectedRevision: 1 }), /契约修订已变/)
  await assert.rejects(store.resolveWorkflowFinding(goal, { findingId: first.id, note: 'wrong candidate observation',
    expectedFindingDigest: newDigest }), /其它被测版本/)
  assert.equal(ledger.ensureLoaded().findings[0].state, 'open')
})

test('F01：启动确认把终点/授权/预算写进台账，工单上限真的约束新链路（AC-011/020/021）', async () => {
  const { root, store, config } = await fixture()
  const plan = { maxRounds: 1, maxTickets: 1, budgetTokens: 100 }
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'],
    workflow: { enabled: true, template: 'change', plan } }] }
  const goal = await store.open(await draft(store, { mode: 'loop', maxTickets: 1, maxRounds: 1, budgetTokens: 100 }), wfConfig)
  const ledger = store.workflowStore(goal)
  await ledger.load()
  assert.deepEqual(ledger.ensureLoaded().budget.limits, { tickets: 1, iterations: 1 })
  await store.confirmWorkflowTarget(goal, { target: 'a'.repeat(40), actor: { kind: 'human', id: 'u1' } })
  const view = store.workflowView(store.get(goal.id))
  assert.equal(view.contract.endpoint, 'pr-ready')
  assert.deepEqual(view.contract.authority.allowedActions, ['prepare-change', 'push-branch', 'open-pr'])
  assert.equal(view.contract.confirmedBy.id, 'u1')
  // 推进真实控制器：第一张工单后，第二张必须被工单硬上限拒绝。
  const { advanceWorkflow } = await import('./workflow-run.js')
  const engine = { state: { tickets: {}, runs: [] }, ctx: {},
    readConfig: () => ({ config: wfConfig }), goals: { refreshWorkflow: async () => ({ outcome: 'incomplete' }) } }
  const created = []
  const createTicket = async ({ engine: target, workflow }) => {
    const ticket = { id: `budget-ticket-${created.length}`, status: 'queued', workflow, links: {} }
    target.state.tickets[ticket.id] = ticket
    created.push(ticket)
    return ticket
  }
  const deps = { createTicket, execute: async () => {} }
  await advanceWorkflow({ engine, goal: store.get(goal.id), store: ledger, deps })
  assert.equal(created.length, 1)
  created[0].status = 'closed'
  const acIds = ['AC-ORD-001', 'AC-ORD-002', 'AC-ORD-003', 'AC-ORD-004', 'AC-ORD-005']
  created[0].links.report = { text: '需求报告：AC-ORD-001..005\n```json\n' + JSON.stringify({
    scope: '订单范围', acIds,
    uxd: { flows: ['下单'], states: ['提交'], copy: ['提示'], accessibility: ['键盘可达'] },
    ddd: { contexts: ['订单'], invariants: ['库存不超卖'], transactions: ['创建订单'], crossDomain: ['库存'] },
    layers: { host: ['lib/live/orders.js'], client: [] }, riskLevel: 'M', risks: [],
    steps: ['实现'], verification: acIds, openQuestions: [],
  }) + '\n```' }
  const blocked = await advanceWorkflow({ engine, goal: store.get(goal.id), store: ledger, deps })
  assert.equal(blocked.blocked, 'budget', JSON.stringify(blocked))
  assert.equal(created.length, 1, '目标 maxTickets=1 不能再建第二张单')
  assert.equal(ledger.ensureLoaded().status, 'waiting')
  await rm(root, { recursive: true, force: true })
})

test('F06：旧修订/旧 target 的 retry 被 409 拒绝，同 requestId 重放幂等（AC-022）', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'],
    workflow: { enabled: true, template: 'change' } }] }
  const goal = await store.open(await draft(store), wfConfig)
  await store.confirmWorkflowTarget(goal, { target: 'a'.repeat(40), actor: { kind: 'human', id: 'u1' } })
  await store.confirmWorkflowTarget(store.get(goal.id), { target: 'b'.repeat(40), actor: { kind: 'human', id: 'u2' } })
  const ledger = store.workflowStore(store.get(goal.id))
  await ledger.load()
  await ledger.patchNode('deliver', { status: 'waiting-external', lastError: { code: 'publish-failed', reason: '网络结果未知' } })
  await assert.rejects(() => store.workflowNodeAction(store.get(goal.id), { nodeId: 'deliver', action: 'retry',
    expectedRevision: 1, requestId: 'stale-page' }), /修订已变/)
  await assert.rejects(() => store.workflowNodeAction(store.get(goal.id), { nodeId: 'deliver', action: 'retry',
    expectedRevision: 2, expectedTarget: 'a'.repeat(40), requestId: 'stale-page' }), /被测版本已变/)
  const retrySnapshot = (await store.refreshWorkflow(store.get(goal.id), { snapshotOnly: true })).nodes
    .find(entry => entry.id === 'deliver')?.retryEligibility?.snapshot
  const first = await store.workflowNodeAction(store.get(goal.id), { nodeId: 'deliver', action: 'retry',
    expectedRevision: 2, expectedTarget: 'b'.repeat(40), expectedRetrySnapshot: retrySnapshot,
    requestId: 'req-1', actor: { kind: 'human', id: 'u1' } })
  assert.equal(first.node.status, 'pending')
  const replay = await store.workflowNodeAction(store.get(goal.id), { nodeId: 'deliver', action: 'retry',
    expectedRevision: 2, expectedTarget: 'b'.repeat(40), expectedRetrySnapshot: retrySnapshot,
    requestId: 'req-1', actor: { kind: 'human', id: 'u1' } })
  assert.equal(replay.replayed, true)
  assert.equal(replay.node.status, 'pending')
  await assert.rejects(() => store.workflowNodeAction(store.get(goal.id), { nodeId: 'review', action: 'assign',
    botId: 'beta', expectedRevision: 2, expectedTarget: 'b'.repeat(40), requestId: 'req-1' }),
  /已经用在不同的节点动作/)
  await rm(root, { recursive: true, force: true })
})

test('F08：运行中改派先请求停止并登记意图，未启动的节点仍只改 Bot（AC-042）', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'],
    workflow: { enabled: true, template: 'change' } }] }
  const goal = await store.open(await draft(store), wfConfig)
  const ledger = store.workflowStore(goal)
  await ledger.load()
  await ledger.patchNode('review', { status: 'running', attempt: 1, ticketId: 'old-ticket', botId: 'old-bot',
    runIds: ['old-run'] })
  const stopped = []
  store.engine = { state: { tickets: { 'old-ticket': { id: 'old-ticket', status: 'running' } }, runs: [] },
    requestStop: async id => { stopped.push(id) } }
  const assigned = await store.workflowNodeAction(store.get(goal.id), { nodeId: 'review', action: 'assign',
    botId: 'beta', actor: { kind: 'human', id: 'u1' } })
  assert.deepEqual(stopped, ['old-ticket'])
  assert.equal(assigned.node.status, 'waiting-external')
  assert.equal(assigned.node.ticketId, 'old-ticket', '旧运行仍留在节点上供审计')
  assert.equal(assigned.node.attempt, 1)
  assert.deepEqual(assigned.node.pendingAssign.botId, 'beta')
  // 未启动的节点：改派只改下次派单的默认值，不触发停止。
  await ledger.patchNode('review', { status: 'failed', ticketId: null, pendingAssign: null })
  const idle = await store.workflowNodeAction(store.get(goal.id), { nodeId: 'review', action: 'assign', botId: 'gamma' })
  assert.equal(idle.node.status, 'failed')
  assert.equal(idle.node.botId, 'gamma')
  assert.deepEqual(stopped, ['old-ticket'])
  await rm(root, { recursive: true, force: true })
})

test('M02/AC-005：确认时冻结规格 commit/path/原文，漂移时给出可审阅差异', async () => {
  const { root, store, config } = await fixture()
  try {
    await git(['init'], root)
    await git(['config', 'user.email', 'test@example.com'], root)
    await git(['config', 'user.name', 'test'], root)
    await git(['add', '.'], root)
    await git(['commit', '-m', 'spec'], root)
    const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'],
      workflow: { enabled: true } }] }
    store.engine = { readConfig: () => ({ config: wfConfig }) }
    const goal = await store.open(await draft(store, { mode: 'loop' }), wfConfig)
    await store.confirmWorkflowTarget(goal, { target: 'a'.repeat(40), actor: { kind: 'human', id: 'u1' } })
    const ledger = store.workflowStore(goal)
    await ledger.load()
    const specRef = ledger.ensureLoaded().contract.specRef
    assert.match(String(specRef.commit), /^[0-9a-f]{40}$/, '确认绑定的是具体 commit')
    assert.equal(specRef.files.length, 1)
    assert.equal(specRef.files[0].path, 'docs/specs/use-cases/orders.md')
    const frozen = await readFile(join(ledger.dir, 'artifacts', specRef.files[0].artifactRef), 'utf8')
    assert.equal(frozen, SPEC, '冻结原文来自确认时的 commit，不是后来改过的工作区')
    // 工作区改动后，投影保留旧 specRef，并给出旧/新原文的行级差异。
    await writeFile(join(root, 'docs/specs/use-cases/orders.md'),
      SPEC.replace('| 生成订单 |', '| 生成订单并推送回执 |'))
    await store.refreshSpecs(wfConfig, { force: true })
    const view = await store.refreshWorkflow(store.get(goal.id))
    assert.equal(view.contract.specDrift, true)
    assert.equal(view.contract.specRef.files[0].sha256, specRef.files[0].sha256, '确认快照不被漂移重写')
    assert.ok(view.specDiff?.files?.length)
    const lines = view.specDiff.files[0].lines.join('\n')
    assert.match(lines, /-\| AC-ORD-001 \| 提交订单/)
    assert.match(lines, /\+\| AC-ORD-001 \| 提交订单/)
    assert.ok(view.specDiff.files[0].added >= 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('UC-UI-AC-EVIDENCE-01/02：补证请求只追加不可变记录，幂等/冲突与校验失败不改台账', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  const ledger = store.workflowStore(goal)
  await store.confirmWorkflowTarget(goal, { target: 'abc1234' })
  await store.refreshWorkflow(goal)
  const view = store.workflowView(store.get(goal.id))
  const beforeAcs = view.acs.map(ac => ({ id: ac.id, state: ac.state, validity: ac.validity, reason: ac.reason }))
  const snapshot = async () => ({
    ledger: await readFile(ledger.file, 'utf8'),
    state: await readFile(store.file, 'utf8'),
  })
  const valid = { acId: 'AC-ORD-005', note: '  请补 UAT 导出的合计行截图  ',
    expectedRevision: view.contract.revision, expectedTarget: view.contract.target, requestId: 'req-evidence-1',
    actor: { kind: 'local-operator', id: 'local-operator', source: 'panel' } }
  const first = await store.requestAcEvidence(goal, valid)
  assert.equal(first.replayed, false)
  assert.equal(first.record.kind, 'evidence-request')
  assert.match(first.record.id, /^evr_[a-f0-9]{32}$/)
  assert.equal(first.record.acId, 'AC-ORD-005')
  assert.equal(first.record.note, '请补 UAT 导出的合计行截图')
  assert.equal(first.record.actor.id, 'local-operator')
  assert.equal(first.record.contractRevision, view.contract.revision)
  assert.equal(first.record.specDigest, view.contract.specDigest)
  assert.equal(first.record.target, view.contract.target)
  assert.equal(first.record.requestId, 'req-evidence-1')
  const listed = await ledger.listRecords('evidence-request')
  assert.equal(listed.records.length, 1)
  assert.equal(listed.unreadable.length, 0)
  assert.equal((await ledger.listRecords('verification')).records.length, 0)
  const after = store.workflowView(store.get(goal.id))
  assert.deepEqual(after.acs.map(ac => ({ id: ac.id, state: ac.state, validity: ac.validity, reason: ac.reason })), beforeAcs)
  assert.equal(after.outcome, view.outcome)
  assert.equal(after.acceptanceDigest, view.acceptanceDigest)
  assert.deepEqual(after.contract, view.contract)
  const target = after.acs.find(ac => ac.id === 'AC-ORD-005')
  assert.equal(target.evidenceRequest.id, first.record.id)
  assert.equal(target.evidenceRequest.note, '请补 UAT 导出的合计行截图')
  assert.equal(target.evidenceRequest.actor.kind, 'local-operator')
  assert.equal(target.evidenceRequest.contractRevision, view.contract.revision)
  assert.equal(target.evidenceRequest.target, view.contract.target)
  for (const ac of after.acs.filter(row => row.id !== 'AC-ORD-005')) {
    assert.equal(Object.prototype.hasOwnProperty.call(ac, 'evidenceRequest'), true)
    assert.equal(ac.evidenceRequest, null)
  }
  const snapshotFile = await snapshot()
  const replay = await store.requestAcEvidence(goal, valid)
  assert.equal(replay.replayed, true)
  assert.equal(replay.record.id, first.record.id)
  assert.deepEqual(await snapshot(), snapshotFile, '同 requestId 重放不重复追加、不改台账')
  assert.equal((await ledger.listRecords('evidence-request')).records.length, 1)
  await assert.rejects(() => store.requestAcEvidence(goal, { ...valid, note: '换一条补证说明' }),
    error => error.httpStatus === 409 && /requestId/.test(error.message))
  assert.deepEqual(await snapshot(), snapshotFile, '同 requestId 不同内容被拒且不改台账')
  const copies = { ...valid, requestId: 'req-evidence-2' }
  const failures = [
    [{ ...copies, acId: '   ' }, 409],
    [{ ...copies, acId: 'AC-NOPE' }, 404],
    [{ ...copies, note: '   ' }, 400],
    [{ ...copies, note: 'x'.repeat(1001) }, 400],
    [{ ...copies, note: 42 }, 400],
    [{ ...copies, requestId: '' }, 409],
    [{ ...copies, requestId: 'x'.repeat(161) }, 400],
    [{ ...copies, expectedRevision: view.contract.revision - 1 }, 409],
    [{ ...copies, expectedRevision: undefined, __legacyRawDecision: true }, 409],
    [{ ...copies, expectedRevision: 'not-a-number' }, 409],
    [{ ...copies, expectedTarget: 'old-target' }, 409],
    [{ ...copies, expectedTarget: undefined, __legacyRawDecision: true }, 409],
    [{ ...valid, expectedRevision: view.contract.revision - 1 }, 409],
  ]
  for (const [attempt, status] of failures) {
    const bytes = await snapshot()
    await assert.rejects(() => store.requestAcEvidence(goal, attempt), error => error.httpStatus === status,
      `失败分支 ${JSON.stringify(attempt)} 应返回 ${status}`)
    assert.deepEqual(await snapshot(), bytes, `失败分支 ${JSON.stringify(attempt)} 不改台账/state`)
    assert.equal((await ledger.listRecords('evidence-request')).records.length, 1)
  }
  await assert.rejects(() => store.requestAcEvidence('G-999999', valid), error => error.httpStatus === 404)
  const plain = await store.open(await draft(store, { objective: '非工作流目标' }), config)
  await assert.rejects(() => store.requestAcEvidence(plain, valid), error => error.httpStatus === 409)
  const live = store.get(goal.id), originalState = live.state
  live.state = 'done'
  try {
    const bytes = await snapshot()
    const replayedDone = await store.requestAcEvidence(goal, valid)
    assert.equal(replayedDone.replayed, true)
    assert.deepEqual(await snapshot(), bytes, '同键重放返回首次回执且不改台账')
    await assert.rejects(() => store.requestAcEvidence(goal, { ...valid, requestId: 'req-goal-done' }), error => error.httpStatus === 409 && /已完成/.test(error.message))
  } finally { live.state = originalState }
  await ledger.atomic(state => { state.status = 'completed'; return state })
  try {
    const bytes = await snapshot()
    await assert.rejects(() => store.requestAcEvidence(goal, { ...valid, requestId: 'req-completed' }),
      error => error.httpStatus === 409 && /已完成/.test(error.message))
    assert.deepEqual(await snapshot(), bytes, '已收口工作流不改台账')
  } finally { await ledger.atomic(state => { state.status = 'active'; return state }) }
  const reader = new WorkflowStore({ stateDir: store.stateDir, goalId: goal.id })
  await reader.load({ readOnly: true })
  const readOnly = await reader.listRecords('evidence-request')
  assert.equal(readOnly.records.length, 1)
  assert.equal(readOnly.records[0].note, '请补 UAT 导出的合计行截图')
  reader.close()
})

test('UC-UI-AC-EVIDENCE-02：投影取每条 AC 最近一次有效补证请求，契约变化后旧请求失效', async t => {
  const { root, store, config } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true } }] }
  const goal = await store.open(await draft(store), wfConfig)
  const ledger = store.workflowStore(goal)
  await store.confirmWorkflowTarget(goal, { target: 'abc1234' })
  await store.refreshWorkflow(goal)
  const view = store.workflowView(store.get(goal.id))
  const base = { kind: 'evidence-request', contractRevision: view.contract.revision,
    specDigest: view.contract.specDigest, target: view.contract.target,
    actor: { kind: 'local-operator', id: 'local-operator' } }
  await ledger.appendRecord({ id: 'evr_old', at: '2026-01-01T00:00:01.000Z', acId: 'AC-ORD-005',
    note: '第一条补证', requestId: 'proj-1', ...base })
  await ledger.appendRecord({ id: 'evr_newer', at: '2026-01-01T00:00:03.000Z', acId: 'AC-ORD-005',
    note: '最新一条补证', requestId: 'proj-2', ...base })
  await ledger.appendRecord({ id: 'evr_late_insert', at: '2026-01-01T00:00:02.000Z', acId: 'AC-ORD-005',
    note: '插入较晚但时间较早', requestId: 'proj-3', ...base })
  await ledger.appendRecord({ id: 'evr_other_ac', at: '2026-01-01T00:00:09.000Z', acId: 'AC-ORD-004',
    note: '另一条 AC 的补证', requestId: 'proj-4', ...base })
  await store.refreshWorkflow(goal)
  const projected = store.workflowView(store.get(goal.id))
  const ac5 = projected.acs.find(ac => ac.id === 'AC-ORD-005')
  assert.equal(ac5.evidenceRequest.id, 'evr_newer')
  assert.equal(ac5.evidenceRequest.note, '最新一条补证')
  assert.equal(ac5.evidenceRequest.contractRevision, view.contract.revision)
  assert.equal(ac5.evidenceRequest.target, view.contract.target)
  assert.equal(ac5.evidenceRequest.actor.id, 'local-operator')
  assert.equal(projected.acs.find(ac => ac.id === 'AC-ORD-004').evidenceRequest.id, 'evr_other_ac')
  assert.equal(projected.acs.find(ac => ac.id === 'AC-ORD-001').evidenceRequest, null)
  const snapshot = await store.workflowValidationSnapshot(store.get(goal.id))
  assert.equal(snapshot.workflow.acs.find(ac => ac.id === 'AC-ORD-005').evidenceRequest.id, 'evr_newer')
  assert.equal(snapshot.records.length, 0, '只读快照的 records 仍只含验证/例外记录')
  assert.equal(projected.outcome, view.outcome)
  assert.equal(projected.acceptanceDigest, view.acceptanceDigest)
  await store.confirmWorkflowTarget(goal, { target: 'def5678', expectedRevision: view.contract.revision,
    expectedTarget: view.contract.target })
  await store.refreshWorkflow(goal)
  const changed = store.workflowView(store.get(goal.id))
  assert.ok(changed.contract.revision > view.contract.revision)
  assert.equal(changed.contract.target, 'def5678')
  for (const ac of changed.acs) assert.equal(ac.evidenceRequest, null, '契约修订/被测版本变化后旧补证请求失效')
  assert.equal((await ledger.listRecords('evidence-request')).records.length, 4, '失效请求仍保留在台账里')
  assert.equal(changed.outcome, view.outcome)
})

test('UC-METHOD-UI-01 目标投影只在启用 method 时返回 compliance，并追加 attention 而不改变 needsHuman', async t => {
  const legacyFixture = await fixture()
  t.after(() => rm(legacyFixture.root, { recursive: true, force: true }))
  // Old ac-table goal without method config: no compliance block and no compliance attention.
  const legacy = await legacyFixture.store.open(await draft(legacyFixture.store), legacyFixture.config)
  await legacyFixture.store.refreshSpecs(legacyFixture.config, { force: true })
  const legacyProjection = legacyFixture.store.project(legacyFixture.store.get(legacy.id), { config: legacyFixture.config })
  assert.equal(legacyProjection.compliance, null)
  assert.ok(!legacyProjection.attention.some(item => item.kind === 'compliance'))

  const methodFixture = await fixture()
  t.after(() => rm(methodFixture.root, { recursive: true, force: true }))
  const { root, store, config } = methodFixture
  // Method-enabled goal: compliance + attention, needsHuman semantics unchanged (shadow is warning only).
  const methodConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], method: { mode: 'shadow' } }] }
  const methodGoal = await store.open(await draft(store), methodConfig)
  await store.refreshSpecs(methodConfig, { force: true })
  const methodProjection = store.project(store.get(methodGoal.id), { config: methodConfig })
  assert.equal(methodProjection.compliance?.baseline?.methodProfile, 'sa-method@1')
  assert.equal(methodProjection.compliance?.baseline?.mode, 'shadow')
  assert.equal(methodProjection.compliance?.scenarios?.total, 5)
  const complianceAttention = methodProjection.attention.filter(item => item.kind === 'compliance')
  assert.ok(complianceAttention.length > 0)
  assert.ok(complianceAttention.every(item => item.severity === 'warn' && item.blocking === false))
  assert.equal(methodProjection.needsHuman, legacyProjection.needsHuman, '合规告警不改变 needsHuman 口径')
  assert.equal(methodProjection.needsHumanKind, legacyProjection.needsHumanKind)
  assert.notEqual(methodProjection.needsHumanKind, 'compliance')
  assert.ok(!NEEDS_HUMAN_KINDS.includes('compliance'))

  // Workflow projection carries the same compliance block through refreshWorkflow and project.
  const wfConfig = { ...config, repos: [{ id: 'web', repo: root, workflow: { enabled: true }, method: { mode: 'enforce' } }] }
  store.engine = { state: { tickets: {}, runs: [] }, ctx: {}, goals: store, readConfig: () => ({ config: wfConfig }) }
  const wfGoal = await store.open(await draft(store), wfConfig)
  await store.refreshSpecs(wfConfig, { force: true })
  const summary = await store.refreshWorkflow(wfGoal)
  assert.equal(summary.compliance?.baseline?.methodProfile, 'sa-method@1')
  assert.equal(summary.compliance?.baseline?.mode, 'enforce')
  assert.equal(summary.compliance?.scenarios?.total, 5)
  const wfProjection = store.project(store.get(wfGoal.id), { config: wfConfig })
  assert.equal(wfProjection.compliance?.baseline?.methodProfile, 'sa-method@1')
  assert.ok(wfProjection.attention.some(item => item.kind === 'compliance'))
  assert.notEqual(wfProjection.needsHumanKind, 'compliance')
})

test('issue 01/02: notification chat is bound from repo-matched chats, cleared explicitly, and mismatches are rejected', async () => {
  const { root, store, config } = await fixture()
  const octo = {
    watchChatIds: ['chat-web', 'chat-api', 'chat-free'],
    chatRepos: { 'chat-web': 'web', 'chat-api': 'api' },
    chatTitles: { 'chat-web': 'Web 群' },
  }
  const cfg = { ...config, octo }
  // A chatId carried in from a group source still opens (it is provenance, not a selector write); mismatches are
  // refused when the panel explicitly binds a notification chat below.
  const goal = await store.open(await draft(store, { chatId: 'chat-free' }), cfg)
  const projected = store.project(goal, { config: cfg })
  // Options are only watched chats explicitly mapped to this goal's repository; no guessed default.
  assert.deepEqual(projected.notify.options, [{ id: 'chat-web', title: 'Web 群' }])
  assert.equal(projected.notify.status, 'bound')
  await store.setNotifyChat(goal, { chatId: 'chat-web' }, cfg)
  assert.equal(store.get(goal.id).chatId, 'chat-web')
  assert.equal(store.get(goal.id).activity.at(-1).textI18n?.code, 'goals.activity.notify-bound')
  await assert.rejects(() => store.setNotifyChat(goal, { chatId: 'chat-api' }, cfg),
    err => err.httpStatus === 400 && err.i18n?.code === 'goals.notify-repo-mismatch')
  await assert.rejects(() => store.setNotifyChat(goal, { chatId: 'chat-unknown' }, cfg),
    err => err.httpStatus === 400 && err.i18n?.code === 'goals.notify-chat-not-allowed')
  await store.setNotifyChat(goal, { chatId: '' }, cfg)
  assert.equal(store.get(goal.id).chatId, undefined)
  assert.equal(store.get(goal.id).activity.at(-1).textI18n?.code, 'goals.activity.notify-cleared')
  assert.equal(store.project(store.get(goal.id), { config: cfg }).notify.status, 'unbound')
  // A done goal exposes no notification mutation.
  await store.close(goal.id)
  assert.ok(!store.project(store.get(goal.id), { config: cfg }).actions.includes('goal.notify'))
  await rm(root, { recursive: true, force: true })
})

test('D-11: adopting the draft output advances once to confirmation, then design, without hiding external drift', async t => {
  const { root, store, config, stateDir } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  config.repos[0].workflow = { enabled: true, template: 'change' }
  const engine = { stateDir, goals: store, readConfig: () => ({ config }), state: { tickets: {}, runs: [] } }
  store.engine = engine
  const goal = await store.open(await draft(store, { mode: 'delivery', objective: '修复工作流轮次上限与重试逻辑' }), config)
  const ledger = await store.workflowFor(goal)
  const tickets = []
  const deps = {
    execute: async () => {},
    createTicket: async ({ title, body, workflow, goalId }) => {
      const ticket = { id: 'tk-' + tickets.length, goalId, title, body, workflow, status: 'queued', links: {} }
      engine.state.tickets[ticket.id] = ticket
      tickets.push(ticket)
      return ticket
    },
  }
  const advance = () => advanceWorkflow({ engine, goal: store.get(goal.id), store: ledger, deps })
  await advance()
  const [first] = tickets
  assert.equal(first.workflow.nodeId, 'draft-requirements')
  const report = {
    scope: '轮次', acIds: ['AC-GOAL-001'],
    acceptanceCriteria: [{ id: 'AC-GOAL-001', title: '调整轮次', scenario: '授权', action: '修改上限', expected: '更新台账', evidence: '单测' }],
    uxd: { flows: ['调整'], states: ['成功'], copy: ['完成'], accessibility: ['键盘'] },
    ddd: { contexts: ['工作流'], invariants: ['上限'], transactions: ['台账'], crossDomain: ['目标'] },
    layers: { host: ['lib/live/goals.js'], client: [] }, riskLevel: 'L', risks: [],
    steps: ['调整轮次'], verification: ['AC-GOAL-001 单测'], openQuestions: [],
  }
  first.status = 'closed'
  first.links.report = { text: '```json\n' + JSON.stringify(report) + '\n```' }
  engine.state.runs.push({ id: 'draft-run', ticketId: first.id, worker: { usage: { total_tokens: 0 } } })
  for (let i = 0; i < 2; i++) assert.equal((await advance()).nodeId, 'confirm-contract')
  const state = ledger.ensureLoaded()
  assert.equal(tickets.length, 1)
  assert.equal(state.nodes[0].status, 'succeeded')
  assert.equal(state.budget.reservations.length, 1)
  assert.equal(state.budget.reservations[0].state, 'consumed')
  assert.equal(store.get(goal.id).specs.acCount, 1)
  const digests = patch => inputDigestsOf({ nodes: state.nodes,
    contract: { ...state.contract, contractRevision: 1, ...patch } })
  const actual = digests({})
  assert.equal(actual['draft-requirements'], first.workflow.inputDigest)
  for (const patch of [{ specDigest: 'external' }, { contractRevision: 2 }, { methodDigest: 'new-method' }]) {
    assert.notEqual(digests(patch)['draft-requirements'], first.workflow.inputDigest)
  }
  assert.notEqual(actual['design-solution'], digests({ specDigest: '' })['design-solution'])
  await store.confirmWorkflowScope(store.get(goal.id), {})
  assert.equal((await advance()).nodeId, 'design-solution')
  assert.equal(tickets.length, 2)
  assert.match(tickets[1].workflowBrief, /AC-GOAL-001/)
})

test('D-05/D-02：非阻塞节点不投影历史 lastError；validate-acs 等待投影待收口 AC 与复核预填', async () => {
  const { root, store, config } = await fixture()
  const wfConfig = { ...config, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true, template: 'change' } }] }
  const goal = await store.open(await draft(store, { mode: 'loop' }), wfConfig)
  const ledger = store.workflowStore(goal)
  await ledger.load()
  await ledger.atomic(state => {
    const validate = state.nodes.find(node => node.taskRole === 'validate-acs')
    Object.assign(validate, { status: 'pending', summary: '', lastError: { class: 'environment', reason: '上一轮 CI 未通过' } })
    const review = state.nodes.find(node => node.taskRole === 'review-code')
    if (review) Object.assign(review, { status: 'succeeded', outputs: { review: { verdict: 'pass', scenarios: ['AC-ORD-001'], evidenceRefs: ['docs/a.md'] } } })
    return state
  })
  let view = await store.refreshWorkflow(store.get(goal.id))
  const pendingValidate = view.nodes.find(node => node.taskRole === 'validate-acs')
  assert.equal(pendingValidate.lastError, null, '待命节点不把上一轮 lastError 当主状态')
  assert.equal(ledger.ensureLoaded().nodes.find(node => node.taskRole === 'validate-acs').lastError.reason, '上一轮 CI 未通过',
    '原始台账仍保留失败绑定供审计')
  await ledger.patchNode(pendingValidate.id, {
    status: 'waiting-human',
    lastError: { class: 'environment', reason: 'AC 验证还没有收口（incomplete）',
      reasonI18n: { code: 'workflow.ac-open', values: { outcome: 'incomplete' } } },
  })
  view = await store.refreshWorkflow(store.get(goal.id))
  const waitingValidate = view.nodes.find(node => node.id === pendingValidate.id)
  assert.equal(waitingValidate.lastError.reasonI18n.code, 'workflow.ac-open')
  assert.ok(Array.isArray(waitingValidate.pendingAcs) && waitingValidate.pendingAcs.length >= 1)
  assert.equal(waitingValidate.acCounts.total, 5)
  assert.equal(waitingValidate.ledgerOutcome, 'incomplete')
  assert.match(String(waitingValidate.pendingAcs[0].suggestedObserved ?? ''), /独立复核通过/)
  assert.deepEqual(waitingValidate.pendingAcs[0].suggestedEvidenceRefs, ['docs/a.md'])
  const projection = store.project(store.get(goal.id), { config: wfConfig })
  const waitingItem = projection.attention.find(item => item.kind === 'workflow-node' && item.nodeId === waitingValidate.id)
  assert.ok(waitingItem, 'waiting validate-acs is in attention')
  assert.match(waitingItem.title, /待确认 AC/)
  assert.ok(waitingItem.actions.some(action => action.id === 'open-ledger'))
  assert.match(waitingItem.detail, /AC-ORD-001/)
  await rm(root, { recursive: true, force: true })
})
