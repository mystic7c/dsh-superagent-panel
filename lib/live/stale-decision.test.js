import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GoalStore } from './goals.js'
import { CoordinationStore } from './coordination.js'
import { deriveInboxItems } from './engine.js'
import { StaleDecisionArchive } from './stale-decision.js'
import { installLegacyDecisionDefaults } from './legacy-decision-defaults.js'

installLegacyDecisionDefaults()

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

const GATE_REF = `gate-fixture-00000000-${'0'.repeat(64)}.log`

async function goalFixture() {
  const root = await mkdtemp(join(tmpdir(), 'stale-goals-'))
  await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC)
  const store = new GoalStore({ stateDir: join(root, 'state') })
  await mkdir(join(store.stateDir, 'artifacts'), { recursive: true })
  await writeFile(join(store.stateDir, 'artifacts', GATE_REF), 'all gates passed\n')
  await store.load()
  const config = { repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }], defaultRepo: 'web' }
  const draft = await store.addDraft({ objective: '换版失效验证', repo: 'web', env: 'uat', scope: [] }, { repos: [{ id: 'web' }] })
  const goal = await store.open(draft, config)
  return { root, store, config, goal, cleanup: () => rm(root, { recursive: true, force: true }) }
}

function boundRecord(view, acId, over = {}) {
  const ac = (view?.acs ?? []).find(item => item.id === String(acId).toUpperCase())
  return {
    acId, acDigest: ac?.digest, contractRevision: view?.contract?.revision,
    specDigest: view?.contract?.specDigest, target: view?.contract?.target,
    verifier: { kind: 'program', id: 'gates' }, method: 'npm run verify', observed: 'ok',
    result: 'passed', evidenceRefs: [GATE_REF], ...over,
  }
}

test('AC-STALE-DECISION-01 换版使旧批准/回应/验证/任务引用失效并通知受影响任务，旧请求 409 落拒绝记录', async t => {
  const f = await goalFixture()
  t.after(() => f.cleanup())
  await f.store.confirmWorkflowTarget(f.goal, { target: 'abc1234' })
  const before = f.store.workflowView(f.store.get(f.goal.id))
  await f.store.importWorkflowValidations(f.store.get(f.goal.id), { records: [boundRecord(before, 'AC-ORD-001')] })
  const passedView = f.store.workflowView(f.store.get(f.goal.id))
  assert.equal(passedView.acs.find(ac => ac.id === 'AC-ORD-001').state, 'passed')

  await f.store.bindWorkflowCandidate(f.store.get(f.goal.id), { candidate: 'def5678', expectedRevision: 1 })
  const after = f.store.workflowView(f.store.get(f.goal.id))
  assert.equal(after.contract.target, 'def5678')
  const invalidations = after.invalidations ?? []
  assert.ok(invalidations.length >= 4, 'records approval/response/verification/task-reference invalidation facts')
  for (const kind of ['approval', 'response', 'verification', 'task-reference']) {
    assert.ok(invalidations.some(item => item.inputKind === kind), `missing invalidation kind ${kind}`)
  }
  const switched = invalidations.filter(item => item.reasonCode === 'candidate-switched')
  assert.ok(switched.length >= 4)
  assert.ok(switched.every(item => String(item.from?.target) === 'abc1234' && String(item.to?.target) === 'def5678'))
  assert.ok(invalidations.every(item => item.reasonCode && item.reason), 'each fact explains why')
  // 旧验证记录历史保留但不再通过新候选。
  const ledger = f.store.workflowStore(f.store.get(f.goal.id))
  await ledger.load()
  assert.equal((await ledger.listRecords('verification')).records.length, 1)
  assert.notEqual(after.acs.find(ac => ac.id === 'AC-ORD-001').state, 'passed')
  assert.equal(after.acs.find(ac => ac.id === 'AC-ORD-001').validity, 'stale')

  // 受影响任务/实例得到带去重键的失效待办，重复投影不重复。
  const inboxOpts = { state: { tickets: {}, runs: [] }, loaded: { config: { repos: [] } }, staleInvalidations: switched }
  const todos = deriveInboxItems(inboxOpts).filter(item => item.kind === 'stale-decision')
  assert.equal(todos.length, switched.length)
  assert.ok(todos.every(item => item.dedupeKey.startsWith('stale:') && item.title && item.summary.includes('abc1234')))
  assert.deepEqual(deriveInboxItems(inboxOpts).filter(item => item.kind === 'stale-decision').map(item => item.dedupeKey),
    todos.map(item => item.dedupeKey))

  // 带旧 revision/target 的迟到写请求 409、保留拒绝记录、当前状态不变。
  const snapshot = JSON.stringify(f.store.workflowStore(f.store.get(f.goal.id)).ensureLoaded().contract)
  await assert.rejects(() => f.store.confirmWorkflowTarget(f.store.get(f.goal.id), {
    target: 'ffff999', expectedRevision: 1, expectedTarget: 'abc1234', requestId: 'stale-confirm-1',
  }), error => error.httpStatus === 409)
  const nodeId = (ledger.ensureLoaded().nodes ?? [])[0]?.id ?? 'implement'
  await assert.rejects(() => f.store.workflowNodeAction(f.store.get(f.goal.id), {
    nodeId, action: 'retry', expectedRevision: 1, expectedTarget: 'abc1234', requestId: 'stale-node-1',
  }), error => error.httpStatus === 409)
  const rejected = await f.store.staleArchive.list({ goalId: f.goal.id })
  assert.ok(rejected.length >= 2)
  for (const entry of rejected) {
    assert.equal(entry.status, 'stale')
    assert.ok(entry.arrivedAt)
    assert.ok(entry.reasonCode)
    assert.ok(entry.version)
  }
  assert.equal(JSON.stringify(f.store.workflowStore(f.store.get(f.goal.id)).ensureLoaded().contract), snapshot)

  // 重复同一迟到请求幂等：归档不新增行。
  const countBefore = rejected.length
  await assert.rejects(() => f.store.confirmWorkflowTarget(f.store.get(f.goal.id), {
    target: 'ffff999', expectedRevision: 1, expectedTarget: 'abc1234', requestId: 'stale-confirm-1',
  }), error => error.httpStatus === 409)
  assert.equal((await f.store.staleArchive.list({ goalId: f.goal.id })).length, countBefore)
})

test('AC-STALE-DECISION-02 迟到计划决定/消息只归档不应用、按目标版本可查且幂等', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'stale-coord-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new CoordinationStore({ stateDir: dir })
  await store.load()
  const collab = await store.createCollaboration({ goalId: 'G-000001', title: '换版协同' })
  const planA = await store.proposePlan(collab.id, {
    title: '候选 A 计划', tasks: [{ key: 'a', title: '实现 A', roleId: 'role-builtin-investigator' }],
  })
  await store.adoptPlan(collab.id, planA.id, { requestId: 'adopt-a', actor: { kind: 'human', id: 'u1' } })
  const planB = await store.proposePlan(collab.id, {
    title: '候选 B 计划', changeClass: 'ordinary',
    tasks: [{ key: 'a', id: planA.tasks[0].id, title: '实现 B', roleId: 'role-builtin-investigator' },
      { key: 'b', title: '复核 B', roleId: 'role-builtin-investigator' }],
  })
  await store.adoptPlan(collab.id, planB.id, { requestId: 'adopt-b', actor: { kind: 'human', id: 'u1' } })
  const viewBefore = store.collaborationView(collab.id)
  assert.equal(viewBefore.currentPlanId, planB.id)
  assert.ok((viewBefore.invalidations ?? []).length >= 2, 'plan replacement records invalidation facts')
  assert.ok(viewBefore.events.some(event => event.kind === 'input.invalidated'), 'affected work receives invalidation event')
  const todos = deriveInboxItems({ state: { tickets: {}, runs: [] }, loaded: { config: { repos: [] } },
    staleInvalidations: store.allState().invalidations }).filter(item => item.kind === 'stale-decision')
  assert.ok(todos.some(item => item.refs?.collaborationId === collab.id && item.refs?.taskId))
  const snapshot = JSON.stringify({ plans: viewBefore.plans, decisions: viewBefore.planDecisions ?? [], messages: viewBefore.messages })

  // 候选 A 的迟到决定（旧计划修订）只归档，不应用、不改当前状态。
  const lateDecision = await store.decidePlan(collab.id, {
    planId: planA.id, revision: 1, action: 'reject', reason: '迟到决定', requestId: 'late-req-1',
    actor: { kind: 'human', id: 'u1' },
  })
  assert.equal(lateDecision.ok, false)
  assert.equal(lateDecision.status, 409)
  const archived = await store.staleArchive.list({ scope: 'coordination', goalId: 'G-000001' })
  const decisionEntry = archived.find(entry => entry.requestId === 'late-req-1')
  assert.ok(decisionEntry)
  assert.equal(decisionEntry.status, 'stale')
  assert.equal(decisionEntry.inputKind, 'plan-decision')
  assert.equal(decisionEntry.version.planRevision, 1)
  assert.equal(decisionEntry.version.planId, planA.id)
  assert.ok(decisionEntry.arrivedAt)
  assert.ok(decisionEntry.reason && decisionEntry.reasonCode)
  assert.equal(decisionEntry.currentVersion.planId, planB.id)
  const afterDecision = store.collaborationView(collab.id)
  assert.equal(JSON.stringify({ plans: afterDecision.plans, decisions: afterDecision.planDecisions ?? [], messages: afterDecision.messages }), snapshot)

  // 重复迟到幂等；同键不同内容拒绝且不覆盖。
  const again = await store.decidePlan(collab.id, {
    planId: planA.id, revision: 1, action: 'reject', reason: '迟到决定', requestId: 'late-req-1',
    actor: { kind: 'human', id: 'u1' },
  })
  assert.equal(again.ok, false)
  assert.equal((await store.staleArchive.list({ scope: 'coordination', goalId: 'G-000001' })).filter(entry => entry.requestId === 'late-req-1').length, 1)
  const conflict = await store.decidePlan(collab.id, {
    planId: planA.id, revision: 1, action: 'adopt', reason: '不同内容', requestId: 'late-req-1',
    actor: { kind: 'human', id: 'u1' },
  })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.reasonCode, 'stale-archive-conflict')
  const kept = (await store.staleArchive.list({ scope: 'coordination', goalId: 'G-000001' })).find(entry => entry.requestId === 'late-req-1')
  assert.equal(kept.payload.reason, '迟到决定')
  assert.ok(kept.reason)

  // 迟到消息携带旧计划版本只归档，不新增消息、不改变计划/状态。
  const lateMessage = await store.addMessage(collab.id, {
    kind: 'observation', body: '候选 A 的迟到回应', clientId: 'late-msg-1',
    planId: planA.id, planRevision: planA.revision,
  }, { actor: { kind: 'instance', id: 'I-1' } })
  assert.equal(lateMessage.stale, true)
  assert.equal(lateMessage.archived, true)
  const msgEntry = (await store.staleArchive.list({ scope: 'coordination', goalId: 'G-000001' }))
    .find(entry => entry.messageId === 'late-msg-1')
  assert.ok(msgEntry)
  assert.equal(msgEntry.inputKind, 'message')
  assert.equal(msgEntry.version.planRevision, 1)
  assert.ok(msgEntry.arrivedAt && msgEntry.reason)
  const afterMessage = store.collaborationView(collab.id)
  assert.equal(afterMessage.messages.some(message => message.clientId === 'late-msg-1'), false)
  assert.equal(JSON.stringify({ plans: afterMessage.plans, decisions: afterMessage.planDecisions ?? [], messages: afterMessage.messages }), snapshot)
  await store.addMessage(collab.id, {
    kind: 'observation', body: '候选 A 的迟到回应', clientId: 'late-msg-1',
    planId: planA.id, planRevision: planA.revision,
  }, { actor: { kind: 'instance', id: 'I-1' } })
  assert.equal((await store.staleArchive.list({ scope: 'coordination', goalId: 'G-000001' }))
    .filter(entry => entry.messageId === 'late-msg-1').length, 1)
})

test('stale archive: same key same payload idempotent, same key different payload rejected without overwrite', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'stale-archive-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const archive = new StaleDecisionArchive({ stateDir: dir })
  const base = { scope: 'goal', goalId: 'G-000001', target: 'abc1234', version: { contractRevision: 1, target: 'abc1234' },
    inputKind: 'plan-decision', requestId: 'r1', payload: { action: 'adopt' }, reasonCode: 'stale', reason: '已失效' }
  const first = await archive.append(base)
  assert.equal(first.ok, true)
  const second = await archive.append(base)
  assert.equal(second.replayed, true)
  const conflict = await archive.append({ ...base, payload: { action: 'reject' } })
  assert.equal(conflict.conflict, true)
  assert.equal(conflict.ok, false)
  const rows = await archive.list({ goalId: 'G-000001' })
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].payload, { action: 'adopt' })
})

test('AC-STALE-DECISION-01 首次确认不产生失效事实；候选切换保持 revision 但旧 target 验证导入 409', async t => {
  const f = await goalFixture()
  t.after(() => f.cleanup())
  const confirmed = await f.store.confirmWorkflowTarget(f.goal, { target: 'abc1234' })
  assert.equal(confirmed.contract.revision, 1)
  assert.equal((confirmed.invalidations ?? []).length, 0, 'first confirmation has no old version inputs')
  const before = f.store.workflowView(f.store.get(f.goal.id))
  await f.store.bindWorkflowCandidate(f.store.get(f.goal.id), { candidate: 'def5678', expectedRevision: 1 })
  const after = f.store.workflowView(f.store.get(f.goal.id))
  assert.equal(after.contract.revision, 1, 'D-15：候选绑定保持 contract revision')
  assert.equal(after.contract.target, 'def5678')
  assert.equal((await f.store.workflowStore(f.store.get(f.goal.id)).listRecords('decision')).records.at(-1).contractRevision, 1)
  // 旧 target 的验证输入仍必须被拒绝（由 target 变化触发，而不是 revision 变化）。
  await assert.rejects(() => f.store.importWorkflowValidations(f.store.get(f.goal.id), {
    records: [boundRecord(before, 'AC-ORD-001')],
  }), error => error.httpStatus === 409)
})

test('AC-STALE-DECISION-02 GoalStore 与 CoordinationStore 共用同一 stale 归档文件', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'stale-shared-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const goals = new GoalStore({ stateDir: dir })
  const coord = new CoordinationStore({ stateDir: dir })
  await goals.load()
  await coord.load()
  const base = { scope: 'goal', goalId: 'G-1', target: 't1', version: { contractRevision: 1, target: 't1' },
    inputKind: 'plan-decision', requestId: 'shared-1', payload: { a: 1 }, reasonCode: 'stale', reason: '旧' }
  await goals.staleArchive.append(base)
  await coord.staleArchive.append({ ...base, scope: 'coordination', goalId: 'G-1', requestId: 'shared-2' })
  assert.equal((await goals.staleArchive.list({ goalId: 'G-1' })).length, 2)
  assert.equal((await coord.staleArchive.list({ goalId: 'G-1' })).length, 2)
})

test('AC-STALE-DECISION-02 Engine 迟到协同消息返回 409 只归档且不改变当前状态', async t => {
  const { Engine } = await import('./engine.js')
  const root = await mkdtemp(join(tmpdir(), 'stale-engine-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'repo', 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'repo', 'docs/specs/use-cases/one.md'),
    '## UC-ONE 一\nAC-ONE-1\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-ONE-1 | 一 | 场景 | 动作 | 预期 | 单测 |\n')
  await writeFile(join(root, 'live.json'), JSON.stringify({ enabled: false, repos: [{ id: 'web', name: 'Web', repo: join(root, 'repo') }] }))
  const engine = new Engine({ stateDir: root, log: () => {} })
  await engine.load()
  const opened = await engine.openGoal({ objective: '迟到消息目标', repo: 'web', env: 'uat' })
  const goalId = opened.id ?? opened.projection?.id ?? engine.goals.list()[0].id
  const collab = await engine.createCollaboration({ goalId, title: '迟到消息协同' })
  const planA = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '候选 A', tasks: [{ key: 'a', title: '调查 A', roleId: 'role-builtin-investigator' }],
  })
  const adoptedA = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: planA.proposedPlan.id })
  const planB = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '候选 B', changeClass: 'ordinary',
    tasks: [{ key: 'a', id: adoptedA.currentPlan.tasks[0].id, title: '调查 B', roleId: 'role-builtin-investigator' }],
  })
  const adoptedB = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: planB.proposedPlan.id })
  const before = engine.coordinationDetail(collab.id)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    kind: 'observation', body: '候选 A 的迟到回应', clientId: 'late-engine-1',
    planId: adoptedA.currentPlan.id, planRevision: adoptedA.currentPlan.revision,
    taskId: adoptedB.currentPlan.tasks[0].id,
  }), error => error.httpStatus === 409 && error.i18n?.code === 'coordination.message-stale-version')
  const after = engine.coordinationDetail(collab.id)
  assert.equal(after.messages.length, before.messages.length)
  assert.equal(after.currentPlan.id, adoptedB.currentPlan.id)
  assert.equal(after.pendingEvents.length, before.pendingEvents.length)
  assert.equal(after.events.filter(event => event.kind === 'member.message-rejected').length,
    before.events.filter(event => event.kind === 'member.message-rejected').length)
  const archived = await engine.staleDecisions({ scope: 'coordination', goalId })
  assert.equal(archived.filter(entry => entry.messageId === 'late-engine-1').length, 1)
  // 再次重放同一迟到消息仍 409 且不新增归档。
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    kind: 'observation', body: '候选 A 的迟到回应', clientId: 'late-engine-1',
    planId: adoptedA.currentPlan.id, planRevision: adoptedA.currentPlan.revision,
  }), error => error.httpStatus === 409)
  assert.equal((await engine.staleDecisions({ scope: 'coordination', goalId })).length, archived.length)
  // 只携带旧 target 的迟到消息同样 409、归档且重放幂等。
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    kind: 'observation', body: '旧目标版本的迟到回应', clientId: 'late-engine-target', target: 'old-target',
  }), error => error.httpStatus === 409 && error.i18n?.code === 'coordination.message-stale-version')
  const targetRows = await engine.staleDecisions({ scope: 'coordination', goalId, requestId: 'late-engine-target' })
  assert.equal(targetRows.length, 1)
  assert.equal(targetRows[0].reasonCode, 'contract-changed')
  assert.equal(targetRows[0].version.target, 'old-target')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    kind: 'observation', body: '旧目标版本的迟到回应', clientId: 'late-engine-target', target: 'old-target',
  }), error => error.httpStatus === 409)
  assert.equal((await engine.staleDecisions({ scope: 'coordination', goalId, requestId: 'late-engine-target' })).length, 1)
})

test('AC-STALE-DECISION-02 Engine 协同 target 守卫读取当前契约 target：当前目标生效，旧目标 409 归档', async t => {
  const { Engine } = await import('./engine.js')
  const root = await mkdtemp(join(tmpdir(), 'stale-engine-target-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'repo', 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'repo', 'docs/specs/use-cases/one.md'),
    '## UC-ONE 一\nAC-ONE-1\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-ONE-1 | 一 | 场景 | 动作 | 预期 | 单测 |\n')
  await writeFile(join(root, 'live.json'), JSON.stringify({
    enabled: false,
    repos: [{ id: 'web', name: 'Web', repo: join(root, 'repo'), workflow: { enabled: true, template: 'change' } }],
  }))
  const engine = new Engine({ stateDir: root, log: () => {} })
  await engine.load()
  const opened = await engine.openGoal({ objective: '目标版本守卫', repo: 'web', env: 'uat' })
  const goalId = opened.id ?? opened.projection?.id ?? engine.goals.list()[0].id
  const goal = engine.goals.get(goalId)
  assert.ok(goal.workflowRef, 'workflow goal')
  await engine.goals.confirmWorkflowTarget(goal, { target: 'abc1234', actor: { kind: 'human', id: 'u1' } })
  assert.equal(engine._coordinationTargetOf(goalId), 'abc1234')
  const collab = await engine.createCollaboration({ goalId, title: '目标版本协同' })
  const planA = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '候选 A', tasks: [{ key: 'a', title: '调查 A', roleId: 'role-builtin-investigator' }],
  })
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', {
    planId: planA.proposedPlan.id, target: 'abc1234', requestId: 'engine-adopt-current',
  })
  assert.equal(adopted.currentPlan.id, planA.proposedPlan.id)
  const planB = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '候选 B', changeClass: 'ordinary',
    tasks: [{ key: 'a', id: adopted.currentPlan.tasks[0].id, title: '调查 B', roleId: 'role-builtin-investigator' }],
  })
  await engine.collaborationAction(collab.id, 'message.add', {
    kind: 'observation', body: '当前目标消息', clientId: 'engine-current-target-msg', target: 'abc1234',
  })
  assert.ok(engine.coordinationDetail(collab.id).messages.some(item => item.clientId === 'engine-current-target-msg'))
  // 契约 target 切换后：旧 target 的决定 409 且归档，计划不被拒绝。
  await engine.goals.confirmWorkflowTarget(engine.goals.get(goalId), { target: 'def5678', actor: { kind: 'human', id: 'u1' } })
  assert.equal(engine._coordinationTargetOf(goalId), 'def5678')
  const before = engine.coordinationDetail(collab.id)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'plan.reject', {
    planId: planB.proposedPlan.id, revision: planB.proposedPlan.revision,
    reason: '旧目标拒绝', requestId: 'engine-old-target-decision', target: 'abc1234',
  }), error => error.httpStatus === 409 && error.i18n?.code === 'coordination.plan-stale-target')
  const after = engine.coordinationDetail(collab.id)
  assert.equal(after.plans.find(item => item.id === planB.proposedPlan.id).status, 'proposed')
  assert.equal(after.currentPlan.id, before.currentPlan.id)
  const decisionRows = await engine.staleDecisions({ scope: 'coordination', goalId, requestId: 'engine-old-target-decision' })
  assert.equal(decisionRows.length, 1)
  assert.equal(decisionRows[0].target, 'abc1234')
  assert.equal(decisionRows[0].version.target, 'abc1234')
  assert.equal(decisionRows[0].currentVersion.target, 'def5678')
  assert.equal(decisionRows[0].reasonCode, 'contract-changed')
  // 当前 target 的决定仍可生效（拒绝候选 B 的计划决定可达目标校验之后）。
  await engine.collaborationAction(collab.id, 'plan.reject', {
    planId: planB.proposedPlan.id, revision: planB.proposedPlan.revision,
    reason: '当前目标拒绝', requestId: 'engine-new-target-decision', target: 'def5678',
  })
  assert.equal(engine.coordinationDetail(collab.id).plans.find(item => item.id === planB.proposedPlan.id).status, 'rejected')
  // 迟到旧 target 消息：409 归档，不写入消息，重放不新增归档。
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    kind: 'observation', body: '旧目标消息', clientId: 'engine-old-target-msg', target: 'abc1234',
  }), error => error.httpStatus === 409 && error.i18n?.code === 'coordination.message-stale-version')
  const msgRows = await engine.staleDecisions({ scope: 'coordination', goalId, requestId: 'engine-old-target-msg' })
  assert.equal(msgRows.length, 1)
  assert.equal(msgRows[0].target, 'abc1234')
  assert.equal(msgRows[0].version.target, 'abc1234')
  assert.equal(msgRows[0].currentVersion.target, 'def5678')
  assert.equal(msgRows[0].reasonCode, 'contract-changed')
  assert.equal(engine.coordinationDetail(collab.id).messages.some(item => item.clientId === 'engine-old-target-msg'), false)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    kind: 'observation', body: '旧目标消息', clientId: 'engine-old-target-msg', target: 'abc1234',
  }), error => error.httpStatus === 409)
  assert.equal((await engine.staleDecisions({ scope: 'coordination', goalId, requestId: 'engine-old-target-msg' })).length, 1)
})

test('G95: terminal workflow and collaboration invalidations retire without deleting history or masking real decisions', async () => {
  const { Engine } = await import('./engine.js')
  const { applyDesiredInbox } = await import('./inbox.js')
  const goal = { id: 'g95', workflowRef: {}, state: 'active' }
  const invalidations = Array.from({ length: 36 }, (_, i) => ({
    goalId: goal.id, inputKind: 'approval', dedupeKey: String(i), to: { target: 'rev' + Math.floor(i / 6) }
  }))
  const state = { invalidations, contract: { target: 'rev5' } }
  const collector = { coordination: { loaded: true, allState: () => ({ invalidations: [
    { goalId: goal.id, dedupeKey: 'plan' }, { goalId: 'active', dedupeKey: 'other' }] }) },
    goals: { list: () => [goal], workflowStore: () => ({ loaded: true, state }) } }
  const doc = { items: {} }
  const other = { kind: 'gate', blocking: true, dedupeKey: 'real' }
  const derive = staleInvalidations => deriveInboxItems({ state: { tickets: {}, runs: [] },
    loaded: { config: { repos: [] } }, staleInvalidations })
  const read = async () => derive(await Engine.prototype.collectStaleInvalidations.call(collector))
  applyDesiredInbox(doc, [...derive(invalidations).map(x => ({ ...x, blocking: true })), other])
  assert.equal((await read()).length, 8)
  assert.ok((await read()).every(x => !x.blocking))
  goal.state = 'done'
  assert.equal(applyDesiredInbox(doc, [...await read(), other]).resolved, 36)
  assert.equal(applyDesiredInbox(doc, [...await read(), other]).changed, false)
  assert.deepEqual(Object.values(doc.items).filter(x => x.blocking && !x.resolvedAt).map(x => x.dedupeKey), ['real'])
  goal.state = 'stopped'
  assert.equal((await read()).length, 1)
  assert.equal(state.invalidations.length, 36)
})

test('manual merge is actionable only until the tracked MR is merged', () => {
  const ticket = { id: 't', goalId: 'g', status: 'ci-passed', links: { commit: 'head' }, workflow: { stopAtMr: true } }
  const items = () => deriveInboxItems({ state: { tickets: { t: ticket } } }).filter(item => item.kind === 'merge')
  assert.equal(items().length, 0)
  ticket.workflow.requiresMergeAuthorization = true
  assert.equal(items()[0].blocking, true)
  ticket.status = 'merged'
  assert.equal(items().length, 0)
})
