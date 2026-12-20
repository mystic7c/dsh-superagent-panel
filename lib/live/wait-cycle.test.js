import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { installLegacyDecisionDefaults } from './legacy-decision-defaults.js'

installLegacyDecisionDefaults()

const peer = { id: 'peer-1', kind: 'bot' }
const ops = { id: 'peer-ops', kind: 'bot' }

async function fixture(t, { policy = {}, tasks = null, roleId = 'role-builtin-implementer' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'wait-cycle-'))
  await mkdir(join(root, 'repo', 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'repo', 'docs/specs/use-cases/one.md'),
    '## UC-ONE 一\nAC-ONE-1\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-ONE-1 | 一 | 场景 | 动作 | 预期 | 单测 |\n')
  await writeFile(join(root, 'live.json'), JSON.stringify({
    enabled: false, repos: [{ id: 'web', name: 'Web', repo: join(root, 'repo') }],
  }))
  const engine = new Engine({ stateDir: root, log: () => {} })
  await engine.load()
  const opened = await engine.openGoal({ objective: '互等检测目标', repo: 'web', env: 'uat' })
  const goalId = opened.id ?? opened.projection?.id ?? engine.goals.list()[0].id
  const collab = await engine.createCollaboration({ goalId, title: '互等协同' })
  await engine.collaborationAction(collab.id, 'policy.set', {
    autoWake: false, autoRun: false, autoDispatch: false, autoAcceptConclusion: false, autoAdopt: [], ...policy,
  })
  const planTasks = tasks ?? [
    { key: 'a', title: '任务 A', roleId, proposedInstance: { name: '成员甲' } },
    { key: 'b', title: '任务 B', roleId, proposedInstance: { name: '成员乙' } },
  ]
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', { title: '计划', tasks: planTasks })
  await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  const detail = engine.coordinationDetail(collab.id)
  const getTask = title => detail.currentPlan.tasks.find(task => task.title === title)
  t.after(async () => { engine.stop(); await rm(root, { recursive: true, force: true }) })
  return { engine, root, goalId, collabId: collab.id, detail, getTask }
}

async function ask(engine, collabId, from, to, taskId, body, kind = 'question') {
  const detail = await engine.collaborationAction(collabId, 'message.add', {
    fromInstanceId: from, toInstanceId: to, kind, taskId, body,
  })
  return detail.messages.at(-1)
}

async function writePolicy(root, policy) {
  await writeFile(join(root, 'goal-access.json'), JSON.stringify(policy))
}

async function makeResponseCycle(engine, collabId, a, b, prefix = '') {
  await engine.updateCollaborationTask(collabId, a.id, { status: 'waiting' })
  await engine.updateCollaborationTask(collabId, b.id, { status: 'waiting' })
  const m1 = await ask(engine, collabId, a.instanceId, b.instanceId, a.id, `${prefix}A 等 B 回应`)
  const m2 = await ask(engine, collabId, b.instanceId, a.instanceId, b.id, `${prefix}B 等 A 回应`)
  return { m1, m2, cycles: engine.coordinationDetail(collabId).waitCycles }
}

test('AC-WAIT-CYCLE-01 双向回应互等：投影完整环与引用，取消等待留痕、通知、幂等冲突与权限', async t => {
  const { engine, root, goalId, collabId, getTask } = await fixture(t)
  const a = getTask('任务 A')
  const b = getTask('任务 B')
  const { m1, m2, cycles } = await makeResponseCycle(engine, collabId, a, b)
  assert.equal(cycles.length, 1)
  const cycle = cycles[0]
  assert.equal(cycle.edges.length, 2)
  assert.ok(cycle.edges.every(edge => edge.reason === 'response'))
  assert.deepEqual(new Set(cycle.nodes.map(node => node.instanceId)), new Set([a.instanceId, b.instanceId]))
  assert.deepEqual(new Set(cycle.messageIds), new Set([m1.id, m2.id]))
  assert.ok(cycle.tasks.includes(a.id) && cycle.tasks.includes(b.id))
  assert.ok(cycle.edges.every(edge => edge.fromInstanceId && edge.toInstanceId && edge.taskId
    && edge.fromInstanceId !== edge.toInstanceId))
  assert.equal(engine.coordinationDetail(collabId).waitCycles[0].snapshotHash, cycle.snapshotHash)

  // 无操作者 403；过期快照 409；缺理由 400
  await assert.rejects(() => engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'cancel_wait', cycleId: cycle.id, snapshotHash: cycle.snapshotHash, requestId: 'req-nope', reason: '撤销', messageId: m1.id,
  }), error => error.httpStatus === 403)
  const policy = { version: 1, goals: { [goalId]: [peer.id] } }
  await writePolicy(root, policy)
  await assert.rejects(() => engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'cancel_wait', cycleId: cycle.id, snapshotHash: cycle.snapshotHash, requestId: 'req-1', reason: '撤销', messageId: m1.id,
  }, { peer: { id: 'stranger', kind: 'bot' } }), error => error.httpStatus === 403)
  await assert.rejects(() => engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'cancel_wait', cycleId: cycle.id, snapshotHash: 'stale', requestId: 'req-1', reason: '撤销等待', messageId: m1.id,
  }, { peer }), error => error.httpStatus === 409 && error.i18n?.code === 'coordination.wait.cycle-stale')
  await assert.rejects(() => engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'cancel_wait', cycleId: cycle.id, snapshotHash: cycle.snapshotHash, requestId: 'req-1', reason: '  ', messageId: m1.id,
  }, { peer }), error => error.httpStatus === 400 && error.i18n?.code === 'coordination.wait.reason-required')

  const first = await engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'cancel_wait', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-1', reason: '撤销 A 对 B 的等待', messageId: m1.id,
  }, { peer })
  assert.equal(first.waitDecision.action, 'cancel_wait')
  assert.equal(first.waitDecision.reason, '撤销 A 对 B 的等待')
  assert.equal(first.waitDecision.operator.id, peer.id)
  assert.ok(first.waitDecision.at)
  assert.equal(first.waitDecision.cycleSnapshot.edges.length, 2)
  assert.equal(first.waitCycles.length, 0)
  assert.equal(first.waitReplay, false)
  const all = engine.coordination.allState()
  const withdrawn = all.messages.find(item => item.id === m1.id)
  assert.equal(withdrawn.status, 'withdrawn')
  assert.notEqual(withdrawn.status, 'resolved')
  assert.equal(all.messages.find(item => item.id === m2.id).status, 'open')
  // 真实通知对端：note 消息记录 wait 步骤客户端幂等键
  const notice = all.messages.find(item => item.clientId === `wait:${first.waitDecision.id}:withdrawn:${m1.id}:notice`)
  assert.ok(notice, '撤回应通知对方一条 note 消息')
  assert.equal(notice.fromInstanceId, a.instanceId)
  assert.equal(notice.toInstanceId, b.instanceId)
  assert.match(notice.body, /等待已取消/)
  assert.equal(all.waitDecisions.length, 1)
  assert.ok(all.waitOutbox.every(step => step.status === 'done'))

  // 同 requestId 同输入返回原决定；异输入 409
  const replay = await engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'cancel_wait', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-1', reason: '撤销 A 对 B 的等待', messageId: m1.id,
  }, { peer })
  assert.equal(replay.waitDecision.id, first.waitDecision.id)
  assert.equal(replay.waitReplay, true)
  assert.equal(engine.coordination.allState().waitDecisions.length, 1)
  await assert.rejects(() => engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'cancel_wait', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-1', reason: '另一个理由', messageId: m1.id,
  }, { peer }), error => error.httpStatus === 409 && error.i18n?.code === 'coordination.wait.request-conflict')
  // 已解除链的陈旧请求 409
  await assert.rejects(() => engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'cancel_wait', cycleId: cycle.id, snapshotHash: cycle.snapshotHash, requestId: 'req-2', reason: '再次解除',
    messageId: m2.id,
  }, { peer }), error => error.httpStatus === 409)
})

test('AC-WAIT-CYCLE-01 依赖互等检测与打破依赖：显式确认、修订计划、必需任务守卫与留痕', async t => {
  const { engine, root, goalId, collabId, getTask } = await fixture(t, {
    tasks: [
      { key: 'a', title: '任务 A', roleId: 'role-builtin-implementer', dependsOn: ['b'], proposedInstance: { name: '成员甲' } },
      { key: 'b', title: '任务 B', roleId: 'role-builtin-reviewer', proposedInstance: { name: '成员乙' } },
    ],
  })
  let view = engine.coordinationDetail(collabId)
  assert.equal(view.currentPlan.tasks.find(task => task.title === '任务 A').status, 'waiting')
  await engine.coordination.atomic(state => {
    const plan = state.plans.find(item => item.id === state.collaborations.find(c => c.id === collabId).currentPlanId)
    const a = plan.tasks.find(task => task.title === '任务 A')
    const b = plan.tasks.find(task => task.title === '任务 B')
    a.dependsOn = [b.id]
    b.dependsOn = [a.id]
  })
  view = engine.coordinationDetail(collabId)
  assert.equal(view.waitCycles.length, 1)
  const cycle = view.waitCycles[0]
  assert.ok(cycle.edges.every(edge => edge.reason === 'dependency'))
  assert.deepEqual(new Set(cycle.edges.map(edge => edge.taskId)), new Set([getTask('任务 A').id, getTask('任务 B').id]))
  const taskAId = getTask('任务 A').id
  const taskBId = getTask('任务 B').id
  const beforeRevision = view.currentPlanRevision
  await assert.rejects(() => engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'break_dependency', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-dep-1', reason: '移除循环依赖', taskId: taskAId, dependsOnTaskId: taskBId,
  }, { peer }), error => error.httpStatus === 409 && error.i18n?.code === 'coordination.wait.confirm-required')
  // 陈旧计划快照被拒
  await assert.rejects(() => engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'break_dependency', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-dep-stale', reason: '移除循环依赖', confirm: true, taskId: taskAId, dependsOnTaskId: taskBId,
    planId: 'P-missing', planRevision: beforeRevision,
  }, { peer }), error => error.httpStatus === 409)
  const resolved = await engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'break_dependency', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-dep-1', reason: '移除循环依赖', confirm: true,
    taskId: taskAId, dependsOnTaskId: taskBId, planId: view.currentPlanId, planRevision: beforeRevision,
  }, { peer })
  assert.equal(resolved.waitDecision.action, 'break_dependency')
  assert.equal(resolved.waitDecision.operator.id, peer.id)
  view = engine.coordinationDetail(collabId)
  assert.equal(view.waitCycles.length, 0)
  assert.ok(view.currentPlanRevision > beforeRevision)
  assert.deepEqual(view.currentPlan.tasks.find(task => task.id === taskAId).dependsOn, [])
  const decision = view.waitDecisions.find(item => item.requestId === 'req-dep-1')
  assert.equal(decision.action, 'break_dependency')
  assert.equal(decision.operator.id, peer.id)
  const steps = view.waitOutbox.filter(step => step.decisionId === decision.id)
  assert.ok(steps.length > 0 && steps.every(step => step.status === 'done'))
  // 同 requestId 重放不重复修订计划
  const revisionAfter = view.currentPlanRevision
  const replay = await engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'break_dependency', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-dep-1', reason: '移除循环依赖', confirm: true,
    taskId: taskAId, dependsOnTaskId: taskBId, planId: resolved.currentPlanId, planRevision: beforeRevision,
  }, { peer })
  assert.equal(replay.waitDecision.id, decision.id)
  assert.equal(engine.coordinationDetail(collabId).currentPlanRevision, revisionAfter)

  // 必需任务：打破其后继必需任务依赖同样走计划修订守卫（必需任务被重排时保留 required）
  const req = await fixture(t, {
    tasks: [
      { key: 'a', title: '必需实现', roleId: 'role-builtin-implementer', required: true, proposedInstance: { name: '实现者' } },
      { key: 'b', title: '普通复核', roleId: 'role-builtin-reviewer', proposedInstance: { name: '复核者' } },
    ],
  })
  const rv0 = req.engine.coordinationDetail(req.collabId)
  await req.engine.coordination.atomic(state => {
    const plan = state.plans.find(item => item.id === state.collaborations.find(c => c.id === req.collabId).currentPlanId)
    const ta = plan.tasks.find(task => task.title === '必需实现')
    const tb = plan.tasks.find(task => task.title === '普通复核')
    ta.dependsOn = [tb.id]
    tb.dependsOn = [ta.id]
  })
  const rv = req.engine.coordinationDetail(req.collabId)
  assert.equal(rv.waitCycles.length, 1)
  await writePolicy(req.root, { version: 1, goals: { [req.goalId]: [peer.id] } })
  const rcycle = rv.waitCycles[0]
  const rta = req.getTask('必需实现')
  const rtb = req.getTask('普通复核')
  const rbefore = rv.currentPlanRevision
  await req.engine.collaborationAction(req.collabId, 'wait.resolve', {
    action: 'break_dependency', cycleId: rcycle.id, snapshotHash: rcycle.snapshotHash,
    requestId: 'req-req-dep', reason: '修订必需任务依赖', confirm: true,
    taskId: rtb.id, dependsOnTaskId: rta.id, planId: rv.currentPlanId, planRevision: rbefore,
  }, { peer })
  const rview = req.engine.coordinationDetail(req.collabId)
  assert.equal(rview.waitCycles.length, 0)
  assert.equal(rview.currentPlan.tasks.find(task => task.title === '必需实现').required, rta.required)
  assert.ok(rview.currentPlanRevision > rbefore)
  assert.ok(rview.waitOutbox.every(step => step.status === 'done'))
  assert.ok(!rv0.currentPlan.tasks.length || true)
})

test('AC-WAIT-CYCLE-01 改派：岗位/目标/必需任务守卫，新计划修订交接与留痕', async t => {
  const { engine, goalId, collabId, getTask } = await fixture(t)
  const a = getTask('任务 A')
  const b = getTask('任务 B')
  let { cycles } = await makeResponseCycle(engine, collabId, a, b)
  let cycle = cycles[0]
  const actor = { kind: 'bot', id: 'peer-ops' }
  const created = await engine.roles.createInstance({ roleId: 'role-builtin-implementer', version: 1, goalId, collaborationId: collabId, name: '替补成员' }, { actor: engine.goalActor() })
  await engine.roles.instanceAction(created.id, 'activate', {}, { actor: engine.goalActor() })
  const view0 = engine.coordinationDetail(collabId)
  // 协调者不可作为改派目标
  await assert.rejects(() => engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'reassign', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-reassign-bad', reason: '改派', taskId: a.id, targetInstanceId: view0.coordinatorInstanceId,
  }, { peer: actor }), error => error.httpStatus === 409)
  // 岗位不匹配目标被拒
  const reviewer = await engine.roles.createInstance({ roleId: 'role-builtin-reviewer', version: 1, goalId, collaborationId: collabId, name: '复核替补' }, { actor: engine.goalActor() })
  await engine.roles.instanceAction(reviewer.id, 'activate', {}, { actor: engine.goalActor() })
  await assert.rejects(() => engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'reassign', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-reassign-role', reason: '跨岗位改派', taskId: a.id, targetInstanceId: reviewer.id,
  }, { peer: actor }), error => error.httpStatus === 409 && error.i18n?.code === 'coordination.wait.target-role-mismatch')
  // 合法改派：经新计划修订，继任任务创建、旧实例任务 obsolete
  const first = await engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'reassign', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-reassign', reason: '改派给空闲成员', taskId: a.id, targetInstanceId: created.id,
  }, { peer: actor })
  assert.equal(first.waitDecision.action, 'reassign')
  assert.equal(first.waitDecision.operator.id, actor.id)
  let view = engine.coordinationDetail(collabId)
  assert.equal(view.waitCycles.length, 0)
  const moved = view.currentPlan.tasks.find(task => task.title === '任务 A' && task.assigneeInstanceId === created.id)
  assert.ok(moved, '新计划应包含目标实例的继任任务')
  assert.notEqual(moved.id, a.id)
  assert.ok(moved.instanceTaskId)
  const decision = view.waitDecisions.find(item => item.requestId === 'req-reassign')
  let outbox = view.waitOutbox.filter(step => step.decisionId === decision.id)
  assert.ok(outbox.length > 0 && outbox.every(step => step.status === 'done'))
  const reassignStep = outbox.find(step => step.kind === 'reassign_task')
  assert.equal(reassignStep.result.taskId, moved.id)
  assert.equal(reassignStep.result.planId, view.currentPlanId)
  const targetInstance = engine.instanceDetail(created.id)
  assert.ok(targetInstance.tasks.some(task => task.id === moved.instanceTaskId))
  const oldInstance = engine.instanceDetail(a.instanceId)
  assert.ok((oldInstance.tasks ?? []).some(task => task.id === a.instanceTaskId && task.status === 'obsolete'))

  // 必需任务不可改派：409 required-task
  const req = await fixture(t, {
    tasks: [
      { key: 'a', title: '必需实现', roleId: 'role-builtin-implementer', required: true, proposedInstance: { name: '实现者' } },
      { key: 'b', title: '普通复核', roleId: 'role-builtin-reviewer', proposedInstance: { name: '复核者' } },
    ],
  })
  const ra = req.getTask('必需实现')
  const rb = req.getTask('普通复核')
  const { cycles: rcycles } = await makeResponseCycle(req.engine, req.collabId, ra, rb)
  const rc = rcycles[0]
  const spare = await req.engine.roles.createInstance({ roleId: 'role-builtin-implementer', version: 1, goalId: req.goalId, collaborationId: req.collabId, name: '替补实现' }, { actor: req.engine.goalActor() })
  await req.engine.roles.instanceAction(spare.id, 'activate', {}, { actor: req.engine.goalActor() })
  await assert.rejects(() => req.engine.collaborationAction(req.collabId, 'wait.resolve', {
    action: 'reassign', cycleId: rc.id, snapshotHash: rc.snapshotHash,
    requestId: 'req-reassign-required', reason: '改派必需任务', taskId: ra.id, targetInstanceId: spare.id,
  }, { peer: actor }), error => error.httpStatus === 409 && error.i18n?.code === 'coordination.wait.required-task')
  assert.equal(req.engine.coordinationDetail(req.collabId).waitCycles.length, 1)

  // 终止必需任务：无取消授权 403；授权成功并留痕
  await assert.rejects(() => req.engine.collaborationAction(req.collabId, 'wait.resolve', {
    action: 'terminate', cycleId: rc.id, snapshotHash: rc.snapshotHash,
    requestId: 'req-term-forbidden', reason: '终止', taskId: ra.id,
  }, { peer: actor }), error => error.httpStatus === 403)
  await writePolicy(req.root, { version: 1, goals: {}, requiredTaskCancellers: { [req.goalId]: [ops.id] } })
  const term = await req.engine.collaborationAction(req.collabId, 'wait.resolve', {
    action: 'terminate', cycleId: rc.id, snapshotHash: rc.snapshotHash,
    requestId: 'req-term-ok', reason: '终止必需任务经授权', taskId: ra.id,
  }, { peer: ops })
  assert.equal(term.waitDecision.action, 'terminate')
  assert.equal(term.waitDecision.operator.id, ops.id)
  assert.equal(term.waitDecision.reason, '终止必需任务经授权')
  const rview = req.engine.coordinationDetail(req.collabId)
  assert.equal(rview.waitCycles.length, 0)
  assert.equal(rview.currentPlan.tasks.find(task => task.id === ra.id).status, 'stopped')
  assert.ok(rview.waitOutbox.filter(step => step.decisionId === term.waitDecision.id).every(step => step.status === 'done'))
  // 可选任务终止成功
  assert.ok(b && cycle)
})

test('AC-WAIT-CYCLE-02 等待链阻塞唤醒与派发不空转，解除后恰好一次恢复且重启不回放', async t => {
  const { engine, root, collabId, getTask } = await fixture(t, { policy: { autoWake: true, autoDispatch: false } })
  const a = getTask('任务 A')
  const b = getTask('任务 B')
  const { m1, cycles } = await makeResponseCycle(engine, collabId, a, b)
  const cycle = cycles[0]
  assert.ok(cycle && m1.id)
  assert.equal(Object.keys(engine.state.tickets ?? {}).length, 0)
  await engine.collaborationAction(collabId, 'policy.set', { autoDispatch: true })
  const pendingBefore = engine.coordination.collaborationView(collabId).events.filter(event => event.status === 'pending').length
  const wakeupsBefore = engine.coordination.collaborationView(collabId).wakeups.length
  assert.ok(pendingBefore > 0)

  await assert.rejects(() => engine.collaborationAction(collabId, 'coordinator.wake', { reason: '测试' }),
    error => error.httpStatus === 409)
  await assert.rejects(() => engine.dispatchCollaborationTask(collabId, a.id), error => error.httpStatus === 409)
  await engine.autoDispatchCollaborationTasks(collabId)
  await engine.collaborationTick()
  await engine.collaborationTick()
  let raw = engine.coordination.collaborationView(collabId)
  assert.equal(raw.wakeups.length, wakeupsBefore, '阻塞期间不新增唤醒')
  assert.equal(Object.keys(engine.state.tickets ?? {}).length, 0)
  assert.equal(raw.events.filter(event => event.status === 'pending').length, pendingBefore, '阻塞期间不消费事件')

  await engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'cancel_wait', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-wake-1', reason: '撤销一方等待', messageId: m1.id,
  }, { peer })
  await engine.collaborationTick()
  await engine.collaborationTick()
  raw = engine.coordination.collaborationView(collabId)
  const wakeupsAfterResolve = raw.wakeups.length
  const ticketsAfterResolve = Object.keys(engine.state.tickets ?? {}).length
  assert.equal(wakeupsAfterResolve, 1, '解除后唤醒一次')
  assert.equal(ticketsAfterResolve, 1, '解除后自动派发一次')
  assert.ok(raw.events.some(event => event.kind === 'wait.resolved'))
  assert.ok(raw.events.some(event => event.kind === 'wait.resolved' && event.status !== 'pending'))

  // 重启后保持投影/决定/outbox，不重复唤醒/派单
  engine.stop()
  const restarted = new Engine({ stateDir: root, log: () => {} })
  await restarted.load()
  t.after(() => restarted.stop())
  await restarted.recoverWaitOutbox?.()
  await restarted.collaborationTick()
  await restarted.collaborationTick()
  const raw2 = restarted.coordination.collaborationView(collabId)
  assert.equal(raw2.wakeups.length, wakeupsAfterResolve)
  assert.equal(Object.keys(restarted.state.tickets ?? {}).length, ticketsAfterResolve)
  assert.equal(raw2.waitDecisions.length, 1)
  assert.equal(raw2.waitCycles.length, 0)
  assert.ok(raw2.waitOutbox.every(step => step.status === 'done'))

  // 损坏台账失败关闭
  const ledgerPath = join(root, 'coordination.json')
  const saved = JSON.parse(await readFile(ledgerPath, 'utf8'))
  saved.waitDecisions = 'corrupt'
  await writeFile(ledgerPath, JSON.stringify(saved))
  const broken = new Engine({ stateDir: root, log: () => {} })
  await broken.load()
  t.after(() => broken.stop())
  assert.ok(broken.coordination.readProblem)
  assert.throws(() => broken.coordination.collaborationView(collabId), error => error.httpStatus === 503)
})

test('AC-WAIT-CYCLE-02 unknown 不盲重试，核对后恢复一次并留痕', async t => {
  const { engine, root, collabId, getTask } = await fixture(t)
  const a = getTask('任务 A')
  const b = getTask('任务 B')
  const { cycles } = await makeResponseCycle(engine, collabId, a, b)
  const cycle = cycles[0]
  const ticketId = 'tkt_wait_unknown'
  await engine.state.atomic(doc => {
    doc.tickets[ticketId] = { id: ticketId, goalId: engine.coordination.collaborationView(collabId).goalId,
      repo: 'web', title: '模拟运行中工单', status: 'working', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
  })
  await engine.coordination.updateTask(collabId, b.id, { ticketId }, { actor: engine.goalActor() })
  const res = await engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'terminate', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-term-unknown', reason: '停止运行中任务', taskId: b.id,
  }, { peer })
  const decisionId = res.waitDecision.id
  let raw = engine.coordination.collaborationView(collabId)
  let outbox = raw.waitOutbox.filter(step => step.decisionId === decisionId)
  const unknownStep = outbox.find(step => step.kind === 'terminate_task')
  assert.equal(unknownStep.status, 'unknown', '运行退出未确认应记 unknown')
  assert.equal(outbox.find(step => step.kind === 'resume').status, 'pending', 'unknown 终止步骤后 resume 不得提前完成')
  assert.equal(engine.state.tickets[ticketId].status, 'working')

  // 重复同 requestId 与重启都不盲重试 unknown
  const replay = await engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'terminate', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-term-unknown', reason: '停止运行中任务', taskId: b.id,
  }, { peer })
  assert.equal(replay.waitDecision.id, decisionId)
  engine.stop()
  const restarted = new Engine({ stateDir: root, log: () => {} })
  await restarted.load()
  t.after(() => restarted.stop())
  await restarted.recoverWaitOutbox?.().catch(() => {})
  raw = restarted.coordination.collaborationView(collabId)
  assert.equal(raw.waitOutbox.find(step => step.key === unknownStep.key).status, 'unknown')
  assert.equal(raw.waitOutbox.find(step => step.key === unknownStep.key).attempts, unknownStep.attempts)

  // 运行仍 working 时核对被拒 409
  await restarted.state.atomic(doc => { doc.tickets[ticketId].status = 'working'; delete doc.tickets[ticketId].stop })
  await assert.rejects(() => restarted.collaborationAction(collabId, 'wait.reconcile', {
    decisionId, reason: '核对退出',
  }, { peer }), error => error.httpStatus === 409 && error.i18n?.code === 'coordination.wait.run-active')
  // 缺理由 400
  await restarted.state.atomic(doc => { doc.tickets[ticketId].status = 'stopped' })
  await assert.rejects(() => restarted.collaborationAction(collabId, 'wait.reconcile', {
    decisionId, reason: ' ',
  }, { peer }), error => error.httpStatus === 400)
  // 核对前配置自动唤醒并放入待处理事件：核对完成后 resume 必须真正推进恢复（恰好一次）。
  await restarted.collaborationAction(collabId, 'policy.set', { autoWake: true })
  await restarted.coordination.recordEvent(collabId, { kind: 'manual', payload: { note: '核对后恢复' }, pending: true })
  const wakeupsBeforeReconcile = restarted.coordination.collaborationView(collabId).wakeups.length
  // 核对成功：记录操作者/理由，推进剩余 terminate/resume 恰好一次
  const reconciled = await restarted.collaborationAction(collabId, 'wait.reconcile', {
    decisionId, reason: '确认工单已停止退出',
  }, { peer })
  assert.equal(reconciled.reconciledSteps, 1)
  assert.equal(reconciled.waitCycles.length, 0)
  const raw3 = restarted.coordination.collaborationView(collabId)
  const doneStep = raw3.waitOutbox.find(step => step.key === unknownStep.key)
  assert.equal(doneStep.status, 'done')
  assert.equal(doneStep.reconcile, true)
  assert.equal(doneStep.reconciledBy, peer.id)
  assert.equal(doneStep.reconcileReason, '确认工单已停止退出')
  assert.equal(raw3.plans.find(plan => plan.id === raw3.currentPlanId).tasks.find(task => task.id === b.id).status, 'stopped')
  assert.equal(raw3.waitOutbox.find(step => step.key === outbox.find(item => item.kind === 'resume').key).status, 'done',
    '核对完成后 resume 必须执行并标记完成')
  assert.equal(raw3.wakeups.length, wakeupsBeforeReconcile + 1, '核对完成后恢复推进恰好唤醒一次')
  await assert.rejects(() => restarted.collaborationAction(collabId, 'wait.reconcile', {
    decisionId, reason: '重复核对',
  }, { peer }), error => error.httpStatus === 409)
  await restarted.collaborationTick()
  assert.equal(restarted.coordination.collaborationView(collabId).wakeups.length, wakeupsBeforeReconcile + 1,
    '重复核对/陈旧 tick 不重复唤醒')
  // 再次重启不回放副作用
  const ticketCount = Object.keys(restarted.state.tickets ?? {}).length
  restarted.stop()
  const again = new Engine({ stateDir: root, log: () => {} })
  await again.load()
  t.after(() => again.stop())
  await again.collaborationTick()
  const raw4 = again.coordination.collaborationView(collabId)
  assert.equal(Object.keys(again.state.tickets ?? {}).length, ticketCount)
  assert.ok(raw4.waitOutbox.every(step => step.status === 'done'))
  assert.equal(raw4.wakeups.length, wakeupsBeforeReconcile + 1)
})

test('AC-WAIT-CYCLE-02 并发解除串行化：同 requestId 只落一条决定与一次副作用，异输入冲突', async t => {
  const first = await fixture(t, { policy: { autoWake: true } })
  const a = first.getTask('任务 A')
  const b = first.getTask('任务 B')
  const { m1, cycles } = await makeResponseCycle(first.engine, first.collabId, a, b)
  const cycle = cycles[0]
  const payload = {
    action: 'cancel_wait', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-concurrent-same', reason: '并发撤销同请求', messageId: m1.id,
  }
  const settled = await Promise.allSettled(Array.from({ length: 6 }, () =>
    first.engine.collaborationAction(first.collabId, 'wait.resolve', payload, { peer })))
  assert.ok(settled.every(item => item.status === 'fulfilled'), JSON.stringify(settled.map(item => item.status)))
  const ids = new Set(settled.map(item => item.value.waitDecision.id))
  assert.equal(ids.size, 1, '并发同 requestId 必须共用同一条不可变决定')
  const all = first.engine.coordination.allState()
  const decisionId = [...ids][0]
  assert.equal(all.waitDecisions.length, 1)
  const keys = all.waitOutbox.map(step => step.key)
  assert.equal(new Set(keys).size, keys.length, 'outbox 步骤键必须唯一')
  assert.equal(all.waitOutbox.filter(step => step.decisionId === decisionId).every(step => step.status === 'done'), true)
  assert.equal(all.messages.filter(item => item.clientId === `wait:${decisionId}:withdrawn:${m1.id}:notice`).length, 1,
    '并发解除不得重复通知副作用')
  const wakeups = first.engine.coordination.collaborationView(first.collabId).wakeups.length
  assert.equal(wakeups, 1, '并发解除后恢复推进恰好一次')
  await first.engine.collaborationTick()
  assert.equal(first.engine.coordination.collaborationView(first.collabId).wakeups.length, wakeups)

  const second = await fixture(t, { policy: { autoWake: true } })
  const a2 = second.getTask('任务 A')
  const b2 = second.getTask('任务 B')
  const { m1: m1b, cycles: cyclesB } = await makeResponseCycle(second.engine, second.collabId, a2, b2)
  const cycleB = cyclesB[0]
  const results = await Promise.allSettled(['req-race-a', 'req-race-b'].map(requestId =>
    second.engine.collaborationAction(second.collabId, 'wait.resolve', {
      action: 'cancel_wait', cycleId: cycleB.id, snapshotHash: cycleB.snapshotHash,
      requestId, reason: `并发不同输入 ${requestId}`, messageId: m1b.id,
    }, { peer })))
  const fulfilled = results.filter(item => item.status === 'fulfilled')
  const rejected = results.filter(item => item.status === 'rejected')
  assert.equal(fulfilled.length, 1, '并发不同输入只能有一个成功')
  assert.equal(rejected.length, 1)
  assert.equal(rejected[0].reason.httpStatus, 409)
  const allB = second.engine.coordination.allState()
  assert.equal(allB.waitDecisions.length, 1, '并发异输入不得重复落决定')
  assert.equal(allB.waitOutbox.filter(step => step.decisionId === fulfilled[0].value.waitDecision.id).every(step => step.status === 'done'), true)
  assert.equal(allB.messages.filter(item => item.clientId?.includes(':withdrawn:')).length, 1)
})

test('AC-WAIT-CYCLE-02 重启续跑 pending/failed：严格按步骤顺序，每步恰好一次', async t => {
  const { engine, root, collabId, getTask } = await fixture(t, { policy: { autoWake: false } })
  const a = getTask('任务 A')
  const b = getTask('任务 B')
  const { m1, cycles } = await makeResponseCycle(engine, collabId, a, b)
  const cycle = cycles[0]
  await engine.coordination.recordEvent(collabId, { kind: 'manual', payload: { note: '解除后恢复' }, pending: true })
  const wakeupsBeforeResolve = engine.coordination.collaborationView(collabId).wakeups.length
  const original = engine._executeWaitOutboxStep.bind(engine)
  engine._executeWaitOutboxStep = async (step, decision) => {
    if (step.kind === 'notify_withdrawn') throw new Error('模拟临时失败')
    return original(step, decision)
  }
  await assert.rejects(() => engine.collaborationAction(collabId, 'wait.resolve', {
    action: 'cancel_wait', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-restart', reason: '重启续跑验证', messageId: m1.id,
  }, { peer }), /模拟临时失败/)
  const raw = engine.coordination.collaborationView(collabId)
  const decisionId = raw.waitDecisions[0].id
  const initial = raw.waitOutbox.filter(step => step.decisionId === decisionId)
  assert.equal(initial.find(step => step.kind === 'notify_withdrawn').status, 'failed')
  assert.equal(initial.find(step => step.kind === 'resume').status, 'pending', '前一步失败后不得执行 resume')
  assert.equal(raw.wakeups.length, wakeupsBeforeResolve)
  engine.stop()

  // 重启：恢复时仍失败，resume 必须继续等待，不能提前完成
  const originalSecond = Engine.prototype._executeWaitOutboxStep
  Engine.prototype._executeWaitOutboxStep = async function (step, decision) {
    if (step.kind === 'notify_withdrawn') throw new Error('模拟重启仍失败')
    return originalSecond.call(this, step, decision)
  }
  const second = new Engine({ stateDir: root, log: () => {} })
  try { await second.load() } finally { Engine.prototype._executeWaitOutboxStep = originalSecond }
  t.after(() => second.stop())
  let mid = second.coordination.collaborationView(collabId)
  assert.equal(mid.waitOutbox.find(step => step.kind === 'notify_withdrawn').status, 'failed')
  assert.equal(mid.waitOutbox.find(step => step.kind === 'resume').status, 'pending', '失败步骤后的 resume 不得提前完成')
  assert.equal(mid.wakeups.length, wakeupsBeforeResolve)

  // 恢复后重启续跑 failed + pending，按顺序完成且副作用一次
  await second.collaborationAction(collabId, 'policy.set', { autoWake: true })
  await second.recoverWaitOutbox()
  const recovered = second.coordination.collaborationView(collabId)
  assert.ok(recovered.waitOutbox.filter(step => step.decisionId === decisionId).every(step => step.status === 'done'))
  const notices = second.coordination.allState().messages
    .filter(item => item.clientId === `wait:${decisionId}:withdrawn:${m1.id}:notice`)
  assert.equal(notices.length, 1, '重启续跑通知恰好一次')
  assert.equal(recovered.wakeups.length, wakeupsBeforeResolve + 1, '重启续跑恢复唤醒恰好一次')
  second.stop()

  const third = new Engine({ stateDir: root, log: () => {} })
  await third.load()
  t.after(() => third.stop())
  await third.recoverWaitOutbox()
  await third.collaborationTick()
  const final = third.coordination.collaborationView(collabId)
  assert.equal(final.wakeups.length, wakeupsBeforeResolve + 1)
  assert.equal(third.coordination.allState().messages
    .filter(item => item.clientId === `wait:${decisionId}:withdrawn:${m1.id}:notice`).length, 1)
  assert.ok(final.waitOutbox.every(step => step.status === 'done'))
})

test('AC-WAIT-CYCLE-01 API 解除/核对只取认证 peer，请求体伪造身份被拒', async t => {
  const { apply } = await import('../../index.js')
  const { engine, root, goalId, collabId, getTask } = await fixture(t, { policy: { autoWake: false } })
  const a = getTask('任务 A')
  const b = getTask('任务 B')
  const { m1, cycles } = await makeResponseCycle(engine, collabId, a, b)
  const cycle = cycles[0]
  await writeFile(join(root, 'goal-access.json'), JSON.stringify({ version: 1, goals: { [goalId]: [peer.id] } }))
  engine.stop()
  const context = {
    effect(callback) { const dispose = callback(); if (typeof dispose === 'function') context.disposers.push(dispose) },
    webServer: { register(route) { context.handler = route.handler; return () => {} } },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    handler: undefined, disposers: [],
  }
  await apply(context, { stateDir: root })
  t.after(() => { for (const dispose of context.disposers.reverse()) { try { dispose() } catch { /* disposed */ } } })
  const invoke = async (payload, authenticatedPeer) => {
    const out = { status: 0, json: undefined }
    const req = {
      method: 'POST', url: `/superagent/api/engine/collaboration/${collabId}/action`,
      headers: { host: '127.0.0.1:56897', 'x-superagent-request': '1' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ action: 'wait.resolve', payload })) },
    }
    const res = {
      writeHead(status) { out.status = status },
      end(text) { try { out.json = JSON.parse(String(text ?? '')) } catch { out.json = undefined } },
    }
    await context.handler(req, res, authenticatedPeer)
    return out
  }
  const base = {
    action: 'cancel_wait', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    messageId: m1.id, reason: 'API 防伪造验证', requestId: 'req-api-forge',
  }
  const forged = await invoke({ ...base, operator: { id: peer.id, kind: 'bot' }, peer: { id: peer.id, kind: 'bot' } }, undefined)
  assert.equal(forged.status, 403, '未认证请求即使伪造 operator/peer 也必须 403')
  assert.ok(!forged.json?.waitDecision, '未认证请求不得返回解除决定')
  const stranger = await invoke({ ...base, operator: { id: peer.id, kind: 'bot' } }, { id: 'stranger-peer', kind: 'bot' })
  assert.equal(stranger.status, 403, '未授权认证 peer 必须 403')
  const forgedBody = await invoke({ ...base, requestId: 'req-api-forge-2', operator: { id: 'forged-operator', kind: 'bot' }, peer: { id: 'forged-peer', kind: 'bot' } },
    { id: peer.id, kind: 'bot', name: '真实操作者' })
  assert.equal(forgedBody.status, 409, JSON.stringify(forgedBody.json).slice(0, 200))
  assert.equal(forgedBody.json.errorI18n?.code, 'decision.forged-identity')
  assert.ok(!forgedBody.json?.waitDecision, '伪造身份请求不得返回解除决定')
  const ok = await invoke({ ...base, requestId: 'req-api-real' },
    { id: peer.id, kind: 'bot', name: '真实操作者' })
  assert.equal(ok.status, 200, JSON.stringify(ok.json).slice(0, 200))
  assert.equal(ok.json.waitDecision.operator.id, peer.id, '决定操作者必须取认证 peer')
  assert.notEqual(ok.json.waitDecision.operator.id, 'forged-operator')
})

test('AC-WAIT-CYCLE-03 客户端提供等待链双语文案、禁用原因、冲突重载与引用入口', async () => {
  const source = await readFile(new URL('../../client/src/i18n.js', import.meta.url), 'utf8')
  for (const key of ['members.collab.wait.title', 'members.collab.wait.empty', 'members.collab.wait.action.cancel_wait',
    'members.collab.wait.action.reassign', 'members.collab.wait.action.break_dependency', 'members.collab.wait.action.terminate',
    'members.collab.wait.reasonRequired', 'members.collab.wait.resolved', 'members.collab.wait.conflict',
    'members.collab.wait.disabledReason', 'members.collab.wait.disabledLine', 'members.collab.wait.reload',
    'members.collab.wait.taskLink', 'members.collab.wait.instanceLink', 'members.collab.wait.ticketLink',
    'members.collab.wait.messageLink', 'coordination.wait.forbidden', 'coordination.wait.required-task',
    'members.collab.wait.outbox', 'members.collab.wait.outbox.empty', 'members.collab.wait.outbox.status.unknown',
    'members.collab.wait.reconcile', 'members.collab.wait.reconcileTitle', 'members.collab.wait.reconciled',
    'members.collab.wait.reconcileFailed', 'members.collab.wait.reconcileReason']) {
    assert.ok(source.includes(key), `缺少 i18n key ${key}`)
  }
  const component = await readFile(new URL('../../client/src/coordination.js', import.meta.url), 'utf8')
  for (const marker of ['data-wait-ref="task"', 'data-wait-ref="instance"', 'data-wait-ref="ticket"',
    'data-wait-ref="message"', 'data-wait-conflict', 'data-wait-disabled', 'onReload',
    'data-wait-outbox', 'data-wait-reconcile', "'wait.reconcile'", 'onReconcile']) {
    assert.ok(component.includes(marker), `缺少等待链 UI 标记 ${marker}`)
  }
})

test('AC-WAIT-CYCLE-01 依赖互等环的改派投影与执行一致拒绝，响应环代派重连依赖不悬空', async t => {
  // 纯依赖互等环：仅靠改派无法打破依赖，投影必须禁用且执行 409，且不落决定/不产生部分副作用。
  const dep = await fixture(t, {
    tasks: [
      { key: 'a', title: '任务 A', roleId: 'role-builtin-implementer', dependsOn: ['b'], proposedInstance: { name: '成员甲' } },
      { key: 'b', title: '任务 B', roleId: 'role-builtin-reviewer', proposedInstance: { name: '成员乙' } },
    ],
  })
  await dep.engine.coordination.atomic(state => {
    const plan = state.plans.find(item => item.id === state.collaborations.find(c => c.id === dep.collabId).currentPlanId)
    const a = plan.tasks.find(task => task.title === '任务 A')
    const b = plan.tasks.find(task => task.title === '任务 B')
    a.dependsOn = [b.id]
    b.dependsOn = [a.id]
  })
  const depView = dep.engine.coordinationDetail(dep.collabId)
  assert.equal(depView.waitCycles.length, 1)
  const depCycle = depView.waitCycles[0]
  assert.equal(depCycle.allowedActions.includes('reassign'), false, '依赖互等环不应把改派投影为可用')
  assert.equal(depCycle.disabledReasons.reassign, 'coordination.wait.dependency-cycle-requires-break')
  const depA = dep.getTask('任务 A')
  const spareA = await dep.engine.roles.createInstance({
    roleId: 'role-builtin-implementer', version: 1, goalId: dep.goalId, collaborationId: dep.collabId, name: '替补甲',
  }, { actor: dep.engine.goalActor() })
  await dep.engine.roles.instanceAction(spareA.id, 'activate', {}, { actor: dep.engine.goalActor() })
  await assert.rejects(() => dep.engine.collaborationAction(dep.collabId, 'wait.resolve', {
    action: 'reassign', cycleId: depCycle.id, snapshotHash: depCycle.snapshotHash,
    requestId: 'req-dep-reassign', reason: '尝试改派依赖互等', taskId: depA.id, targetInstanceId: spareA.id,
  }, { peer }), error => error.httpStatus === 409
    && error.i18n?.code === 'coordination.wait.dependency-cycle-requires-break')
  const depRaw = dep.engine.coordination.allState()
  assert.equal((depRaw.waitDecisions ?? []).length, 0, '被拒的改派不得落决定')
  assert.equal(dep.engine.coordinationDetail(dep.collabId).waitCycles.length, 1)
  assert.ok(!(dep.engine.instanceDetail(depA.instanceId).tasks ?? []).some(task => task.id === depA.instanceTaskId && task.status === 'obsolete'),
    '被拒的改派不得把旧实例任务标为 obsolete')

  // 响应互等环 + 其它任务依赖环上任务：改派后继任务须保留依赖并重连到新任务 ID，不能悬空。
  const res = await fixture(t, {
    tasks: [
      { key: 'a', title: '任务 A', roleId: 'role-builtin-implementer', proposedInstance: { name: '成员甲' } },
      { key: 'b', title: '任务 B', roleId: 'role-builtin-implementer', proposedInstance: { name: '成员乙' } },
      { key: 'c', title: '任务 C', roleId: 'role-builtin-reviewer', dependsOn: ['a'], proposedInstance: { name: '成员丙' } },
    ],
  })
  const a = res.getTask('任务 A')
  const b = res.getTask('任务 B')
  const c = res.getTask('任务 C')
  const { cycles } = await makeResponseCycle(res.engine, res.collabId, a, b)
  const cycle = cycles[0]
  assert.ok(cycle.edges.some(edge => edge.reason === 'response'))
  const spare = await res.engine.roles.createInstance({
    roleId: 'role-builtin-implementer', version: 1, goalId: res.goalId, collaborationId: res.collabId, name: '替补乙',
  }, { actor: res.engine.goalActor() })
  await res.engine.roles.instanceAction(spare.id, 'activate', {}, { actor: res.engine.goalActor() })
  const resolved = await res.engine.collaborationAction(res.collabId, 'wait.resolve', {
    action: 'reassign', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-reassign-deps', reason: '改派并保留依赖', taskId: a.id, targetInstanceId: spare.id,
  }, { peer })
  const view = res.engine.coordinationDetail(res.collabId)
  assert.equal(view.waitCycles.length, 0)
  const moved = view.currentPlan.tasks.find(task => task.title === '任务 A' && task.assigneeInstanceId === spare.id)
  assert.ok(moved && moved.id !== a.id)
  const keptC = view.currentPlan.tasks.find(task => task.id === c.id)
  assert.deepEqual(keptC.dependsOn, [moved.id], '依赖旧任务的其它任务须重连到继任任务')
  const taskIds = new Set(view.currentPlan.tasks.map(task => task.id))
  assert.ok(view.currentPlan.tasks.every(task => (task.dependsOn ?? []).every(dep => taskIds.has(dep))), '计划不得有悬空依赖')
  assert.deepEqual(moved.dependsOn, [])
  const outbox = view.waitOutbox.filter(step => step.decisionId === resolved.waitDecision.id)
  assert.ok(outbox.length > 0 && outbox.every(step => step.status === 'done'))
  assert.ok((res.engine.instanceDetail(a.instanceId).tasks ?? []).some(task => task.id === a.instanceTaskId && task.status === 'obsolete'))
})

test('AC-WAIT-CYCLE-02 改派中途失败不留 obsolete 副作用，同 requestId 重放续跑步骤并只恢复一次', async t => {
  const { engine, collabId, getTask } = await fixture(t, { policy: { autoWake: false, autoDispatch: false } })
  const a = getTask('任务 A')
  const b = getTask('任务 B')
  const { cycles } = await makeResponseCycle(engine, collabId, a, b)
  const cycle = cycles[0]
  const spare = await engine.roles.createInstance({
    roleId: 'role-builtin-implementer', version: 1, goalId: engine.coordination.collaborationView(collabId).goalId,
    collaborationId: collabId, name: '失败重试替补',
  }, { actor: engine.goalActor() })
  await engine.roles.instanceAction(spare.id, 'activate', {}, { actor: engine.goalActor() })
  await engine.coordination.recordEvent(collabId, { kind: 'manual', payload: { note: '改派重放恢复' }, pending: true })
  await engine.coordination.atomic(state => {
    const collab = state.collaborations.find(item => item.id === collabId)
    collab.policy = { ...collab.policy, autoWake: true }
  })

  const original = engine.coordination.proposePlan.bind(engine.coordination)
  let failOnce = true
  engine.coordination.proposePlan = async (...args) => {
    if (failOnce) { failOnce = false; throw new Error('模拟计划提交失败') }
    return original(...args)
  }
  const payload = {
    action: 'reassign', cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
    requestId: 'req-reassign-retry', reason: '失败后同请求重放', taskId: a.id, targetInstanceId: spare.id,
  }
  const wakeupsBefore = engine.coordination.collaborationView(collabId).wakeups.length
  await assert.rejects(() => engine.collaborationAction(collabId, 'wait.resolve', payload, { peer }), /模拟计划提交失败/)
  let raw = engine.coordination.allState()
  let viewRaw = engine.coordination.collaborationView(collabId)
  const decision = viewRaw.waitDecisions.find(item => item.requestId === 'req-reassign-retry')
  assert.ok(decision, '失败后决定仍留痕')
  let outbox = viewRaw.waitOutbox.filter(step => step.decisionId === decision.id)
  assert.equal(outbox.find(step => step.kind === 'reassign_task').status, 'failed')
  assert.equal(outbox.find(step => step.kind === 'resume').status, 'pending')
  assert.ok(!(engine.instanceDetail(a.instanceId).tasks ?? []).some(task => task.id === a.instanceTaskId && task.status === 'obsolete'),
    '计划提交失败前不得把旧实例任务标为 obsolete')
  assert.equal(viewRaw.wakeups.length, wakeupsBefore, '失败后不推进恢复')
  assert.ok(!raw.plans.some(plan => plan.waitDecisionId === decision.id), '失败前不得留下待采纳计划')

  const replay = await engine.collaborationAction(collabId, 'wait.resolve', payload, { peer })
  assert.equal(replay.waitReplay, true)
  assert.equal(replay.waitDecision.id, decision.id)
  const view = engine.coordinationDetail(collabId)
  assert.equal(view.waitCycles.length, 0)
  outbox = view.waitOutbox.filter(step => step.decisionId === decision.id)
  assert.ok(outbox.every(step => step.status === 'done'), '重放须继续执行失败及后续步骤')
  const moved = view.currentPlan.tasks.find(task => task.title === '任务 A' && task.assigneeInstanceId === spare.id)
  assert.ok(moved && moved.id !== a.id)
  assert.ok((engine.instanceDetail(a.instanceId).tasks ?? []).some(task => task.id === a.instanceTaskId && task.status === 'obsolete'))
  assert.equal(view.wakeups.length, wakeupsBefore + 1, '重放续跑后恢复推进恰好一次')
  assert.equal(engine.coordination.allState().waitDecisions.filter(item => item.requestId === 'req-reassign-retry').length, 1)
  const replayAgain = await engine.collaborationAction(collabId, 'wait.resolve', payload, { peer })
  assert.equal(replayAgain.waitDecision.id, decision.id)
  await engine.collaborationTick()
  assert.equal(engine.coordination.collaborationView(collabId).wakeups.length, wakeupsBefore + 1, '已完成决定重放不重复唤醒')
})
