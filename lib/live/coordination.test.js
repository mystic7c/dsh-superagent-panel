import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoordinationStore } from './coordination.js'

async function storeFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'coord-'))
  const store = new CoordinationStore({ stateDir: dir })
  await store.load()
  return { dir, store, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

async function engineFixture(t) {
  const { Engine } = await import('./engine.js')
  const root = await mkdtemp(join(tmpdir(), 'coord-engine-'))
  await mkdir(join(root, 'repo', 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'repo', 'docs/specs/use-cases/one.md'),
    '## UC-ONE 一\nAC-ONE-1\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-ONE-1 | 一 | 场景 | 动作 | 预期 | 单测 |\n')
  await writeFile(join(root, 'live.json'), JSON.stringify({ enabled: false, repos: [{ id: 'web', name: 'Web', repo: join(root, 'repo') }] }))
  const engine = new Engine({ stateDir: root, log: () => {} })
  await engine.load()
  const opened = await engine.openGoal({ objective: '协同目标一', repo: 'web', env: 'uat' })
  const goalId = opened.id ?? opened.projection?.id ?? engine.goals.list()[0].id
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, engine, goalId }
}

function newGoal(engine, objective) {
  return engine.openGoal({ objective, repo: 'web', env: 'uat' }).then(opened =>
    opened.id ?? opened.projection?.id ?? engine.goals.list().find(goal => goal.objective === objective)?.id)
}

const devContent = (over = {}) => ({
  name: '开发岗', summary: '实现改动并交付验证', workType: 'development',
  responsibilities: '实现任务并提交验证证据。', prompt: '按任务完成实现。', backend: 'dsh', ...over,
})

test('协同计划校验：缺依赖、自依赖与依赖成环被拒绝，状态与事件可持久化重载', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const collab = await f.store.createCollaboration({ goalId: 'G-000001', title: '目标协同' })
  await assert.rejects(() => f.store.createCollaboration({ goalId: 'G-000001', title: '重复' }),
    error => error.i18n?.code === 'coordination.goal-busy')
  await assert.rejects(() => f.store.proposePlan(collab.id, {
    tasks: [{ key: 'a', title: 'A', roleId: 'R-000001', dependsOn: ['missing'] }],
  }), error => error.i18n?.code === 'coordination.task-dependency-missing')
  await assert.rejects(() => f.store.proposePlan(collab.id, {
    tasks: [{ key: 'a', title: 'A', roleId: 'R-000001', dependsOn: ['a'] }],
  }), error => error.i18n?.code === 'coordination.task-self-dependency')
  await assert.rejects(() => f.store.proposePlan(collab.id, {
    tasks: [
      { key: 'a', title: 'A', roleId: 'R-000001', dependsOn: ['b'] },
      { key: 'b', title: 'B', roleId: 'R-000001', dependsOn: ['a'] },
    ],
  }), error => error.i18n?.code === 'coordination.plan-cycle')
  const plan = await f.store.proposePlan(collab.id, {
    title: '初始计划', summary: '组队',
    tasks: [
      { key: 'a', title: '调查', roleId: 'role-builtin-investigator' },
      { key: 'b', title: '复核', roleId: 'role-builtin-reviewer', dependsOn: ['a'], requiredOutputs: ['复核结论'] },
    ],
  })
  assert.equal(plan.status, 'proposed')
  assert.equal(plan.changeClass, 'initial')
  assert.equal(plan.tasks[1].dependsOn[0], plan.tasks[0].id)
  const first = await f.store.recordEvent(collab.id, { kind: 'question', payload: { taskId: 'PT-1' }, mergeKey: 'q:PT-1' })
  const second = await f.store.recordEvent(collab.id, { kind: 'question', payload: { taskId: 'PT-2' }, mergeKey: 'q:PT-1' })
  assert.equal(first.id, second.id)
  assert.equal(second.occurrences, 2)
  assert.equal(second.payloads.length, 2)
  assert.equal(f.store.collaborationView(collab.id).events.filter(event => event.kind === 'question').length, 1)
  const reloaded = new CoordinationStore({ stateDir: f.dir })
  await reloaded.load()
  const view = reloaded.collaborationView(collab.id)
  assert.equal(view.plans.length, 1)
  assert.equal(view.events.some(event => event.kind === 'plan.proposed'), true)
  await writeFile(join(f.dir, 'coordination.json'), '{bad json')
  const broken = new CoordinationStore({ stateDir: f.dir })
  await broken.load()
  assert.match(broken.listViews().length >= 0 ? broken.readProblem ?? '' : 'ok', /不可读/)
  await assert.rejects(() => broken.createCollaboration({ goalId: 'G-000002' }),
    error => error.i18n?.code === 'coordination.store-corrupt')
})

test('Engine 协调者全流程：组队采纳、职责隔离、事件唤醒、协调者替换、建议、结论包', async t => {
  const { engine, goalId } = await engineFixture(t)
  await assert.rejects(() => engine.createCollaboration({ goalId: 'G-999999' }),
    error => error.i18n?.code === 'coordination.goal-unknown')
  const dev = await engine.createRole({ content: devContent() })
  await assert.rejects(() => engine.createCollaboration({ goalId, coordinator: { roleId: dev.id } }),
    error => error.i18n?.code === 'coordination.role-not-coordinator')
  const collab = await engine.createCollaboration({ goalId, title: '前端改造协同', objective: '完成前端改造' })
  assert.equal(collab.status, 'preparing')
  assert.equal(collab.coordinator.role.workType, 'coordination')
  assert.equal(collab.coordinator.id, 'A-000001')
  assert.equal(collab.coordinator.status, 'idle')
  await assert.rejects(() => engine.createCollaboration({ goalId, title: '第二个协同' }),
    error => error.i18n?.code === 'coordination.goal-busy')

  // 职责隔离：协调岗/协调者实例不能承接执行任务。
  await assert.rejects(() => engine.collaborationAction(collab.id, 'plan.propose', {
    tasks: [{ key: 'bad', title: '越权执行', roleId: 'role-builtin-coordinator' }],
  }), error => error.i18n?.code === 'roles.coordinator-not-executor')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'plan.propose', {
    tasks: [{ key: 'bad', title: '越权执行', roleId: 'role-builtin-investigator', assigneeInstanceId: collab.coordinator.id }],
  }), error => error.i18n?.code === 'coordination.assignee-role-mismatch')

  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '初始团队与计划', summary: '调查→实现→独立复核', rationale: '先调查再实现，独立复核不兼任实现',
    tasks: [
      { key: 'investigate', title: '调查现状与约束', roleId: 'role-builtin-investigator',
        proposedInstance: { name: '调查员' }, requiredOutputs: ['调查结论'] },
      { key: 'implement', title: '实现改动', roleId: dev.id, dependsOn: ['investigate'],
        proposedInstance: { name: '开发员' }, requiredOutputs: ['改动与验证'] },
      { key: 'review', title: '独立复核', roleId: 'role-builtin-reviewer', dependsOn: ['implement'],
        proposedInstance: { name: '审阅员' }, requiredOutputs: ['复核结论'] },
    ],
  })
  assert.equal(proposed.autoAdopted, false)
  assert.equal(proposed.proposedPlan.status, 'proposed')
  assert.equal(proposed.proposedPlan.changeClass, 'initial')
  assert.equal(proposed.currentPlan, null)
  assert.equal(proposed.coordinator.status, 'idle')

  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  assert.equal(adopted.status, 'active')
  assert.equal(adopted.currentPlan.revision, 1)
  assert.equal(adopted.currentPlan.tasks.length, 3)
  assert.ok(adopted.currentPlan.tasks.every(task => task.instanceId && task.instanceTaskId))
  assert.ok(adopted.currentPlan.tasks.some(task => task.instanceName === '调查员'))
  const taskByName = name => adopted.currentPlan.tasks.find(task => task.title === name)
  const investigate = taskByName('调查现状与约束')
  const implement = taskByName('实现改动')
  const review = taskByName('独立复核')
  assert.equal(investigate.status, 'ready')
  assert.equal(implement.status, 'waiting')
  assert.equal(adopted.instances?.length ?? 0, 0)
  const instances = engine.instancesView({ goalId }).instances
  assert.equal(instances.length, 4)
  assert.equal(instances.filter(item => item.scope.collaborationId === collab.id).length, 4)
  assert.equal(instances.find(item => item.id === collab.coordinator.id).scope.collaborationId, collab.id)

  // 成员更新任务并同步实例任务；完成后产生待处理事件。
  const updated = await engine.collaborationAction(collab.id, 'task.update', {
    taskId: investigate.id, status: 'active',
  })
  assert.equal(updated.currentPlan.tasks.find(task => task.id === investigate.id).status, 'active')
  assert.equal(engine.instanceDetail(investigate.instanceId).status, 'running')
  const done = await engine.collaborationAction(collab.id, 'task.update', {
    taskId: investigate.id, status: 'succeeded', evidenceRefs: ['investigation.md'],
  })
  assert.equal(done.currentPlan.tasks.find(task => task.id === investigate.id).status, 'succeeded')
  assert.equal(engine.instanceDetail(investigate.instanceId).status, 'idle')
  assert.equal(done.pendingEvents.some(event => event.kind === 'task.succeeded'), true)
  assert.equal(done.currentPlan.tasks.find(task => task.id === implement.id).status, 'ready')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'conclusion.submit', { summary: '提前收口' }),
    error => error.i18n?.code === 'coordination.conclusion-tasks-open')

  // 唤醒受控：无任务时启动一个协调任务，事件转为已投递；重复唤醒被拒绝。
  const woken = await engine.collaborationAction(collab.id, 'coordinator.wake', { reason: '调查完成' })
  assert.equal(woken.runningWakeup.status, 'running')
  assert.equal(woken.pendingEvents.length, 0)
  assert.equal(woken.coordinator.status, 'running')
  assert.equal(engine.instanceDetail(woken.coordinator.id).status, 'running')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'coordinator.wake', { reason: '重复' }),
    error => error.i18n?.code === 'coordination.coordinator-busy')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'coordinator.replace', { reason: '忙碌替换' }),
    error => error.i18n?.code === 'roles.instance-busy')
  const finishedWake = await engine.collaborationAction(collab.id, 'wakeup.finish', {
    wakeupId: woken.runningWakeup.id, note: '已阅读调查结论',
  })
  assert.equal(finishedWake.runningWakeup, null)
  assert.equal(finishedWake.coordinator.status, 'idle')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'coordinator.wake', {}),
    error => error.i18n?.code === 'coordination.no-pending-events')

  // 协调者替换：继任者采用相同协调岗，旧实例退出并保留交接卡；协同改绑新协调者。
  const oldCoordinator = finishedWake.coordinator.id
  const replaced = await engine.collaborationAction(collab.id, 'coordinator.replace', {
    reason: '协调者离线替换', name: '协调者继任',
  })
  assert.notEqual(replaced.coordinator.id, oldCoordinator)
  assert.equal(replaced.coordinator.status, 'idle')
  assert.equal(replaced.coordinator.role.workType, 'coordination')
  assert.equal(replaced.coordinator.handoff.from, oldCoordinator)
  const oldDetail = engine.instanceDetail(oldCoordinator)
  assert.equal(oldDetail.status, 'exited')
  assert.equal(oldDetail.replacedBy, replaced.coordinator.id)
  assert.equal(replaced.plans[0].status, 'adopted')

  // 普通只读调整在明确授权后可自动采用，保持既有任务身份。
  const policy = await engine.collaborationAction(collab.id, 'policy.set', { autoAdopt: ['ordinary'] })
  assert.deepEqual(policy.policy.autoAdopt, ['ordinary'])
  const carried = replaced.currentPlan.tasks.map((task, index) => ({
    key: `t${index + 1}`, id: task.id, title: task.title, description: task.description,
    roleId: task.roleId, dependsOn: task.dependsOn ?? [],
  }))
  const ordinary = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '补充只读调查', summary: '保持既有任务，新增只读调查',
    tasks: [...carried, { key: 'extra', title: '补充风险调查', roleId: 'role-builtin-investigator',
      dependsOn: [review.id], proposedInstance: { name: '补充调查员' }, requiredOutputs: ['风险清单'] }],
  })
  assert.equal(ordinary.autoAdopted, true)
  assert.equal(ordinary.currentPlan.revision, 2)
  assert.equal(ordinary.currentPlan.changeClass, 'ordinary')
  assert.equal(ordinary.currentPlan.tasks.length, 4)
  const preserved = ordinary.currentPlan.tasks.find(task => task.id === investigate.id)
  assert.equal(preserved.instanceId, investigate.instanceId)
  assert.equal(preserved.instanceTaskId, investigate.instanceTaskId)
  const extra = ordinary.currentPlan.tasks.find(task => task.title === '补充风险调查')
  assert.ok(extra.instanceId && extra.instanceTaskId)

  // 受保护调整（新增开发任务）即使打开普通自动采用也保持待采纳。
  const protectedPlan = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '增加实现任务',
    tasks: [...ordinary.currentPlan.tasks.map(task => ({
      key: task.id, id: task.id, title: task.title, description: task.description,
      roleId: task.roleId, dependsOn: task.dependsOn ?? [],
    })), { key: 'more-dev', title: '追加开发', roleId: dev.id, dependsOn: [review.id] }],
  })
  assert.equal(protectedPlan.autoAdopted, false)
  assert.equal(protectedPlan.proposedPlan.changeClass, 'protected')
  const rejected = await engine.collaborationAction(collab.id, 'plan.reject', {
    planId: protectedPlan.proposedPlan.id, reason: '暂不需要追加开发',
  })
  assert.equal(rejected.plans.find(plan => plan.id === protectedPlan.proposedPlan.id).status, 'rejected')

  // 成员建议进入事件队列，可由协调侧接受。
  const suggestion = await engine.collaborationAction(collab.id, 'suggestion.add', {
    instanceId: implement.instanceId, kind: 'reinforce', note: '补充测试人手',
  })
  assert.equal(suggestion.openSuggestions.length, 1)
  assert.equal(suggestion.pendingEvents.some(event => event.kind === 'member.suggestion'), true)
  const resolved = await engine.collaborationAction(collab.id, 'suggestion.resolve', {
    suggestionId: suggestion.openSuggestions[0].id, status: 'accepted', note: '纳入下次计划',
  })
  assert.equal(resolved.openSuggestions.length, 0)
  assert.equal(resolved.pendingEvents.some(event => event.kind === 'member.suggestion'), false)

  // 收口：所有计划任务收尾后才能提交结论包，接受结论后协同关闭。
  for (const task of (engine.coordinationDetail(collab.id).currentPlan.tasks ?? [])) {
    if (task.status !== 'succeeded' && task.status !== 'stopped' && task.status !== 'obsolete') {
      await engine.collaborationAction(collab.id, 'task.update', { taskId: task.id, status: 'succeeded' })
    }
  }
  const submitted = await engine.collaborationAction(collab.id, 'conclusion.submit', {
    summary: '完成前端改造并独立复核', confirmed: ['改动通过复核'], counterEvidence: [],
    openQuestions: [], evidenceRefs: ['review.md', 'gates.log'],
  })
  assert.equal(submitted.submittedConclusion.status, 'submitted')
  assert.equal(submitted.latestConclusion.summary, '完成前端改造并独立复核')
  const accepted = await engine.collaborationAction(collab.id, 'conclusion.decide', {
    conclusionId: submitted.submittedConclusion.id, accept: true, note: '验收通过',
  })
  assert.equal(accepted.status, 'closed')
  assert.equal(accepted.latestConclusion.status, 'accepted')
  assert.equal(accepted.pendingEvents.length, 0)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'plan.propose', {
    tasks: [{ key: 'x', title: '关闭后提案', roleId: 'role-builtin-investigator' }],
  }), error => error.i18n?.code === 'coordination.closed')
})

test('Engine 协调者不可用阻止新安排但不阻止在飞工作；替换后恢复；协调者起草新岗位随计划发布', async t => {
  const { engine, goalId } = await engineFixture(t)
  const secondGoal = await newGoal(engine, '协同目标二')
  assert.ok(secondGoal)
  const collab = await engine.createCollaboration({ goalId: secondGoal, title: '新岗位协同' })
  const plan = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '起草新岗位并组队',
    newRoles: [{
      key: 'writer', reason: '现有岗位不足，需要结论文档岗',
      content: { name: '结论文档岗', summary: '整理结论包', workType: 'other',
        responsibilities: '整理已确认结论与证据引用。', prompt: '根据任务产出整理结论。', backend: 'dsh' },
    }],
    tasks: [{
      key: 'write', title: '整理结论文档', roleKey: 'writer', proposedInstance: { name: '文档员' },
      requiredOutputs: ['结论文档'],
    }],
  })
  const draftRole = engine.rolesView().roles.find(role => role.source === 'coordination')
  assert.equal(draftRole.status, 'draft')
  assert.equal(draftRole.usage.instances, 0)
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: plan.proposedPlan.id })
  assert.equal(adopted.currentPlan.tasks.length, 1)
  const published = engine.rolesView().roles.find(role => role.id === draftRole.id)
  assert.equal(published.status, 'active')
  assert.equal(published.currentVersion, 1)
  const member = engine.instanceDetail(adopted.currentPlan.tasks[0].instanceId)
  assert.equal(member.roleId, draftRole.id)
  assert.equal(member.roleVersion, 1)
  assert.equal(member.scope.collaborationId, collab.id)
  // 重复内容的建岗请求复用已有正式岗位，不消耗额度、不新建岗位。
  const duplicatePlan = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '复用已有岗位',
    newRoles: [{ key: 'writer2', content: { name: '结论文档岗', summary: '整理结论包', workType: 'other',
      responsibilities: '整理已确认结论与证据引用。', prompt: '根据任务产出整理结论。', backend: 'dsh' } }],
    tasks: [
      { key: 't1', id: adopted.currentPlan.tasks[0].id, title: adopted.currentPlan.tasks[0].title,
        description: adopted.currentPlan.tasks[0].description, roleId: adopted.currentPlan.tasks[0].roleId },
      { key: 'write2', title: '再次整理结论', roleKey: 'writer2', dependsOn: ['t1'], proposedInstance: { name: '文档员二' } },
    ],
  })
  assert.equal(duplicatePlan.proposedPlan.newRoles[0].roleId, draftRole.id)
  assert.equal(engine.rolesView().roles.filter(role => role.source === 'coordination').length, 1)
  const rejectedDuplicate = await engine.collaborationAction(collab.id, 'plan.reject', {
    planId: duplicatePlan.proposedPlan.id, reason: '测试复用后拒绝',
  })
  assert.equal(rejectedDuplicate.plans.find(plan => plan.id === duplicatePlan.proposedPlan.id).status, 'rejected')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'plan.propose', {
    title: '直接换岗',
    tasks: [{ key: 't1', id: adopted.currentPlan.tasks[0].id, title: adopted.currentPlan.tasks[0].title,
      description: adopted.currentPlan.tasks[0].description, roleId: 'role-builtin-investigator' }],
  }), error => error.i18n?.code === 'coordination.task-role-change')

  const unavailable = await engine.collaborationAction(collab.id, 'coordinator.unavailable', {
    unavailable: true, reason: '协调者离线',
  })
  assert.equal(unavailable.coordinatorUnavailable, true)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'plan.propose', {
    tasks: [{ key: 'x', title: '等待中的安排', roleId: 'role-builtin-investigator' }],
  }), error => error.i18n?.code === 'coordination.coordinator-unavailable')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'coordinator.wake', {}),
    error => error.i18n?.code === 'coordination.coordinator-unavailable')
  // 已采纳的合法工作在协调者不可用时仍可推进。
  const progressed = await engine.collaborationAction(collab.id, 'task.update', {
    taskId: adopted.currentPlan.tasks[0].id, status: 'succeeded',
  })
  assert.equal(progressed.currentPlan.tasks[0].status, 'succeeded')
  const replaced = await engine.collaborationAction(collab.id, 'coordinator.replace', {
    reason: '更换可用协调者',
  })
  assert.equal(replaced.coordinatorUnavailable, false)
  assert.equal(replaced.coordinator.status, 'idle')
  const after = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '恢复后的计划',
    tasks: [{ key: 'follow', title: '后续调查', roleId: 'role-builtin-investigator' }],
  })
  assert.equal(after.proposedPlan.status, 'proposed')
  assert.ok(goalId)
})

test('成员直接交流与事件合并；暂停阻止新计划与唤醒但不阻止在飞任务；唤醒预算耗尽后拒绝', async t => {
  const { engine, goalId } = await engineFixture(t)
  const collab = await engine.createCollaboration({ goalId, title: '停止与预算协同',
    budget: { maxRuns: 1 } })
  const planned = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '初始计划', tasks: [{ key: 't1', title: '调查', roleId: 'role-builtin-investigator',
      proposedInstance: { name: '调查员' } }],
  })
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: planned.proposedPlan.id })
  const taskId = adopted.currentPlan.tasks[0].id
  const memberId = adopted.currentPlan.tasks[0].instanceId

  // 成员直接交流：观察不唤醒；关联任务的提问合并为一条待处理事件并保留来源。
  const observed = await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: memberId, kind: 'observation', taskId, body: '接口返回与预期不一致',
  })
  assert.equal(observed.messages.length, 1)
  assert.equal(observed.messages[0].body, '接口返回与预期不一致')
  assert.equal(observed.pendingEvents.length, 0)
  const asked = await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: memberId, kind: 'question', taskId, body: '哪一版是基准？',
  })
  assert.equal(asked.pendingEvents.length, 1)
  const askedAgain = await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: collab.coordinator.id, kind: 'question', taskId, body: '需要补充证据吗？',
  })
  const questionEvents = askedAgain.events.filter(event => event.kind === 'member.message' && event.status === 'pending')
  assert.equal(questionEvents.length, 1)
  assert.equal(questionEvents[0].occurrences, 2)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', { body: '   ' }),
    error => error.i18n?.code === 'coordination.message-body-required')

  // 暂停：阻止新计划与唤醒；已采纳任务仍可推进。
  const paused = await engine.collaborationAction(collab.id, 'status.set', { status: 'paused', note: '暂停试验' })
  assert.equal(paused.status, 'paused')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'coordinator.wake', {}),
    error => error.i18n?.code === 'coordination.paused')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'plan.propose', {
    tasks: [{ key: 'x', title: '暂停中的计划', roleId: 'role-builtin-investigator' }],
  }), error => error.i18n?.code === 'coordination.paused')
  const progressed = await engine.collaborationAction(collab.id, 'task.update', { taskId, status: 'succeeded' })
  assert.equal(progressed.currentPlan.tasks[0].status, 'succeeded')
  await engine.collaborationAction(collab.id, 'status.set', { status: 'active' })

  // 首次唤醒消耗 1 次预算并处理掉待处理事件。
  const woken = await engine.collaborationAction(collab.id, 'coordinator.wake', { reason: '暂停恢复后处理问题' })
  assert.equal(woken.runningWakeup.status, 'running')
  assert.equal(woken.pendingEvents.length, 0)
  await engine.collaborationAction(collab.id, 'wakeup.finish', { wakeupId: woken.runningWakeup.id })

  // 新的待处理事件到达后，预算（maxRuns=1）已用尽：拒绝唤醒，事件保留待处理。
  const followup = await engine.collaborationAction(collab.id, 'suggestion.add', {
    instanceId: memberId, kind: 'exit', note: '成员申请退出',
  })
  assert.equal(followup.pendingEvents.length > 0, true)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'coordinator.wake', { reason: '超预算' }),
    error => error.i18n?.code === 'coordination.budget-exhausted')
  const after = engine.coordinationDetail(collab.id)
  assert.equal(after.pendingEvents.length > 0, true)
})
