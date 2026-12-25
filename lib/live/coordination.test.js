import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoordinationStore, checkRequiredRevision, countObservationRound, diffPlans, observationView, planImpact, DEFAULT_OBSERVATION_THRESHOLD, OBSERVATION_TIMEOUT_MS } from './coordination.js'
import { buildCoordinatorRunInput, parseCoordinatorOutput } from './coordination-run.js'
import { installLegacyDecisionDefaults } from './legacy-decision-defaults.js'

installLegacyDecisionDefaults()

test('P0-3 协调者输入列出工作流节点，并要求计划任务绑定 nodeId/taskRole', () => {
  const { systemPrompt, task } = buildCoordinatorRunInput({
    collab: { id: 'C-1', title: '协同', objective: '完成目标', coordinator: {}, currentPlan: null },
    goal: { objective: '交付需求' },
    roles: [{ id: 'role-builtin-investigator', name: '调查岗', workType: 'investigation', currentVersion: 1, status: 'active' }],
    workflowNodes: [
      { id: 'draft-requirements', kind: 'bot', taskRole: 'draft-requirements', status: 'running', dependsOn: [] },
      { id: 'implement', kind: 'bot', taskRole: 'implement', status: 'pending', dependsOn: ['design-solution'], deliverable: 'change' },
    ],
  })
  assert.match(systemPrompt, /"nodeId":"工作流节点 id/)
  assert.match(systemPrompt, /"taskRole":"工作流 taskRole/)
  assert.match(task, /nodeId=draft-requirements kind=bot taskRole=draft-requirements status=running/)
  assert.match(task, /nodeId=implement kind=bot taskRole=implement status=pending deliverable=change dependsOn=design-solution/)
  assert.match(task, /带相同 nodeId 与 taskRole/)
})

async function storeFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'coord-'))
  const store = new CoordinationStore({ stateDir: dir,
    evaluateEvidence: input => ({ outcome: 'passed', goalId: input?.goalId ?? '', planId: input?.planId ?? '',
      planRevision: Number(input?.planRevision ?? 0), target: input?.target ?? '',
      acs: [{ acId: 'AC-TEST-1', state: 'passed', validity: 'current', evidenceRefs: [] }] }) })
  await store.load()
  return { dir, store, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

async function engineFixture(t, options = {}) {
  const { Engine } = await import('./engine.js')
  const root = await mkdtemp(join(tmpdir(), 'coord-engine-'))
  await mkdir(join(root, 'repo', 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'repo', 'docs/specs/use-cases/one.md'),
    '## UC-ONE 一\nAC-ONE-1\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-ONE-1 | 一 | 场景 | 动作 | 预期 | 单测 |\n')
  const repo = { id: 'web', name: 'Web', repo: join(root, 'repo'),
    ...(options.observationThreshold !== undefined ? { workflow: { coordination: { observationThreshold: options.observationThreshold } } } : {}) }
  await writeFile(join(root, 'live.json'), JSON.stringify({ enabled: false, repos: [repo], ...(options.live ?? {}) }))
  const engine = new Engine({ stateDir: root, log: () => {}, ...(options.deps ? { deps: options.deps } : {}), ...(options.ctx ? { ctx: options.ctx } : {}) })
  await engine.load()
  engine.coordination.evaluateEvidence = input => ({ outcome: 'passed', goalId: input?.goalId ?? '',
    planId: input?.planId ?? '', planRevision: Number(input?.planRevision ?? 0), target: input?.target ?? '',
    acs: [{ acId: 'AC-TEST-1', state: 'passed', validity: 'current', evidenceRefs: [] }] })
  const opened = await engine.openGoal({ objective: '协同目标一', repo: 'web', env: 'uat' })
  const goalId = opened.id ?? opened.projection?.id ?? engine.goals.list()[0].id
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, engine, goalId }
}

function newGoal(engine, objective) {
  return engine.openGoal({ objective, repo: 'web', env: 'uat', mode: 'delivery' }).then(opened =>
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
  const { root, engine, goalId } = await engineFixture(t)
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
  await assert.rejects(() => engine.collaborationAction(collab.id, 'conclusion.submit', { planId: done.currentPlanId, summary: '提前收口' }),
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
  const closingTasks = engine.coordinationDetail(collab.id).currentPlan.tasks
  const taskByTitle = title => closingTasks.find(task => task.title === title)
  await mkdir(join(root, 'artifacts'), { recursive: true })
  const evidenceByTitle = {
    '调查现状与约束': ['artifact:survey.md'],
    '实现改动': ['artifact:gates.log'],
    '独立复核': ['artifact:independent.md'],
    '补充风险调查': ['artifact:risk.md'],
  }
  for (const [name, file] of [['调查现状与约束', 'survey.md'], ['实现改动', 'gates.log'],
    ['独立复核', 'independent.md'], ['补充风险调查', 'risk.md']]) {
    await writeFile(join(root, 'artifacts', file), `${name} 的证据\n`)
  }
  for (const [title, refs] of Object.entries(evidenceByTitle)) {
    await engine.coordination.updateTask(collab.id, taskByTitle(title).id, { evidenceRefs: refs })
  }
  const submitted = await engine.collaborationAction(collab.id, 'conclusion.submit', {
    planId: engine.coordinationDetail(collab.id).currentPlanId, summary: '完成前端改造并独立复核', confirmed: ['改动通过复核'], counterEvidence: ['未覆盖移动端'],
    claims: [{ id: 'OBS-1', kind: 'observation', text: '改动通过独立复核', verifierRole: '独立复核方' }],
    openQuestions: ['后续观察'], evidenceRefs: ['artifact:survey.md', 'artifact:gates.log', 'artifact:independent.md', 'artifact:risk.md'],
    designChoices: ['拆分调查与复核'], impact: ['影响登录页'], verification: ['单测与独立复核'],
    nextSteps: ['补充移动端回归'],
    deliverables: [
      { taskId: taskByTitle('调查现状与约束').id, output: '调查结论', evidenceRef: 'artifact:survey.md' },
      { taskId: taskByTitle('实现改动').id, output: '改动与验证', evidenceRef: 'artifact:gates.log' },
      { taskId: taskByTitle('独立复核').id, output: '复核结论', evidenceRef: 'artifact:independent.md' },
      { taskId: taskByTitle('补充风险调查').id, output: '风险清单', evidenceRef: 'artifact:risk.md' },
    ],
  })
  assert.equal(submitted.submittedConclusion.status, 'submitted')
  assert.equal(submitted.latestConclusion.summary, '完成前端改造并独立复核')
  assert.deepEqual(submitted.latestConclusion.designChoices, ['拆分调查与复核'])
  assert.deepEqual(submitted.latestConclusion.impact, ['影响登录页'])
  assert.deepEqual(submitted.latestConclusion.verification, ['单测与独立复核'])
  assert.deepEqual(submitted.latestConclusion.nextSteps, ['补充移动端回归'])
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
    fromInstanceId: memberId, kind: 'observation', taskId, body: '接口返回与预期不一致', clientId: 'obs-1',
  })
  assert.equal(observed.messages.length, 1)
  assert.equal(observed.messages[0].bodyPreview, '接口返回与预期不一致')
  assert.equal(observed.messages[0].body, undefined)
  assert.equal(observed.messages[0].status, 'recorded')
  assert.equal(observed.pendingEvents.length, 0)
  const duplicate = await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: memberId, kind: 'observation', taskId, body: '接口返回与预期不一致', clientId: 'obs-1',
  })
  assert.equal(duplicate.messages.length, 1)
  const asked = await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: memberId, kind: 'question', taskId, body: '哪一版是基准？',
  })
  assert.equal(asked.pendingEvents.length, 1)
  assert.equal(asked.messages.at(-1).status, 'open')
  const askedAgain = await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: collab.coordinator.id, kind: 'question', taskId, body: '需要补充证据吗？',
  })
  const questionEvents = askedAgain.events.filter(event => event.kind === 'member.message' && event.status === 'pending')
  assert.equal(questionEvents.length, 1)
  assert.equal(questionEvents[0].occurrences, 2)
  const questionId = asked.messages.at(-1).id
  const answered = await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: collab.coordinator.id, kind: 'answer', taskId, replyTo: questionId, body: '以当前冻结候选为准',
  })
  assert.equal(answered.messages.at(-1).replyTo, questionId)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: memberId, kind: 'answer', replyTo: 'M-999999', body: '回复不存在',
  }), error => error.i18n?.code === 'coordination.message-reply-unknown')
  const resolvedMessage = await engine.collaborationAction(collab.id, 'message.resolve', {
    messageId: questionId, resolutionNote: '已答复',
  })
  assert.equal(resolvedMessage.messages.find(message => message.id === questionId).status, 'resolved')
  assert.equal(resolvedMessage.pendingEvents.some(event => event.kind === 'member.message'), false)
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

test('计划采纳跨存储失败保留日志，重载后幂等恢复且不重复创建实例/任务', async t => {
  const { engine, goalId, root } = await engineFixture(t)
  const collab = await engine.createCollaboration({ goalId, title: '采纳恢复测试' })
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '初始计划',
    tasks: [
      { key: 'investigate', title: '调查现状', roleId: 'role-builtin-investigator', proposedInstance: { name: '调查员' } },
      { key: 'review', title: '独立复核', roleId: 'role-builtin-reviewer', dependsOn: ['investigate'],
        proposedInstance: { name: '审阅员' } },
    ],
  })
  const planId = proposed.proposedPlan.id
  const original = engine.roles.instanceAction.bind(engine.roles)
  let failed = false
  engine.roles.instanceAction = async (instanceId, action, payload, meta) => {
    if (!failed && action === 'task.add' && String(payload?.title ?? '').includes('独立复核')) {
      failed = true
      throw new Error('simulated crash during adoption')
    }
    return original(instanceId, action, payload, meta)
  }
  await assert.rejects(() => engine.collaborationAction(collab.id, 'plan.adopt', { planId }),
    /simulated crash/)
  const afterFailure = engine.coordinationDetail(collab.id)
  assert.equal(afterFailure.currentPlan, null)
  assert.equal(afterFailure.plans.find(plan => plan.id === planId).status, 'proposed')
  assert.equal(afterFailure.adoption?.planId, planId)
  assert.equal(engine.instancesView({ goalId }).instances.length, 3)
  const { Engine } = await import('./engine.js')
  const recoveredEngine = new Engine({ stateDir: root, log: () => {} })
  await recoveredEngine.load()
  const recovered = recoveredEngine.coordinationDetail(collab.id)
  assert.equal(recovered.adoption, undefined)
  assert.equal(recovered.currentPlan?.revision, 1)
  assert.equal(recovered.plans.find(plan => plan.id === planId).status, 'adopted')
  assert.equal(recovered.currentPlan.tasks.every(task => task.instanceId && task.instanceTaskId), true)
  const instances = recoveredEngine.instancesView({ goalId }).instances
  assert.equal(instances.length, 3)
  const memberTaskCounts = instances.filter(instance => instance.scope?.collaborationId === collab.id)
    .map(instance => instance.tasks.length).sort()
  assert.deepEqual(memberTaskCounts, [0, 1, 1])
})

test('协调者模型运行：注入 worker 生成计划提案、记录 Run 与 token 用量、失败重排队事件', async t => {
  const calls = []
  let failNext = false
  const runWorker = async options => {
    calls.push(options)
    if (failNext) { failNext = false; throw new Error('model down') }
    return {
      sessionId: 'worker-coord-1', timedOut: false, toolCalls: ['read'],
      usage: { input_tokens: 60, output_tokens: 30, total_tokens: 90 },
      text: JSON.stringify({
        action: 'plan', title: '模型计划', summary: '模型组队', rationale: '依据待处理事件',
        tasks: [{ key: 't1', title: '调查事件范围', description: '核对事件与约束',
          roleId: 'role-builtin-investigator', proposedInstance: { name: '模型调查员' }, requiredOutputs: ['调查结论'] }],
      }),
    }
  }
  const { engine, goalId } = await engineFixture(t, { deps: { runWorker } })
  const collab = await engine.createCollaboration({ goalId, title: '模型协同', objective: '由模型协调',
    budget: { maxTokens: 100 } })
  const detail = await engine.collaborationAction(collab.id, 'coordinator.run', { reason: '初始计划' })
  assert.equal(calls.length, 1)
  assert.match(calls[0].systemPrompt, /只输出一个 JSON 对象/)
  assert.match(calls[0].task, /由模型协调/)
  assert.equal(detail.coordinatorRun.action, 'plan')
  assert.equal(detail.coordinatorRun.status, 'succeeded')
  assert.equal(detail.coordinatorRun.usage.total_tokens, 90)
  assert.ok(detail.proposedPlans.some(plan => plan.id === detail.coordinatorRun.planId && plan.title === '模型计划'))
  assert.equal(detail.runningWakeup, null)
  assert.equal(detail.pendingEvents.length, 0)
  assert.equal(detail.budget.usedTokens, 90)
  const coordinator = engine.instanceDetail(detail.coordinator.id)
  assert.ok(coordinator.runs.some(run => run.id === detail.coordinatorRun.runId && run.kind === 'coordinator'
    && run.status === 'succeeded'))
  assert.equal(coordinator.tasks.at(-1).status, 'succeeded')

  const second = await engine.collaborationAction(collab.id, 'coordinator.run', { reason: '再次修订' })
  assert.equal(second.coordinatorRun.status, 'succeeded')
  assert.equal(second.budget.usedTokens, 180)
  assert.equal((await engine.collaborationAction(collab.id, 'coordinator.run', {})).coordinatorRun.status, 'succeeded')

  const goal2 = await newGoal(engine, '模型失败目标')
  const collab2 = await engine.createCollaboration({ goalId: goal2, title: '失败重试' })
  failNext = true
  const failed = await engine.collaborationAction(collab2.id, 'coordinator.run', { reason: '故意失败' })
  assert.equal(failed.coordinatorRun.status, 'failed')
  assert.equal(failed.runningWakeup, null)
  assert.equal(failed.pendingEvents.some(event => event.kind === 'coordinator.run-failed'), true)
  const coordinator2 = engine.instanceDetail(failed.coordinator.id)
  assert.equal(coordinator2.tasks.at(-1).status, 'failed')
})

test('P0 late coordinator result arriving after goal stop is archived, not applied while paused', async t => {
  let entered, release
  const ready = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const runWorker = async () => {
    entered()
    await gate
    return {
      sessionId: 'worker-late', timedOut: false, toolCalls: [], usage: { total_tokens: 10 },
      text: JSON.stringify({ action: 'conclusion', summary: '迟到结论', confirmed: ['停止后模型才返回'] }),
    }
  }
  const { engine, goalId } = await engineFixture(t, { deps: { runWorker } })
  const collab = await engine.createCollaboration({ goalId, title: '迟到结果' })
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    tasks: [{ key: 't1', title: '调查', roleId: 'role-builtin-investigator' }],
  })
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  const taskId = adopted.currentPlan.tasks[0].id
  await engine.collaborationAction(collab.id, 'task.update', { taskId, status: 'succeeded' })
  const pending = engine.collaborationAction(collab.id, 'coordinator.run', { reason: '运行中停止' })
  await ready
  await engine.goalAction(goalId, 'goal.stop', { note: '停止协同' })
  const paused = engine.coordination.collaborationView(collab.id)
  assert.equal(paused.status, 'paused')
  release()
  const result = await pending
  const view = engine.coordination.collaborationView(collab.id)
  assert.equal(view.status, 'paused')
  assert.equal(view.conclusions.length, 0, 'late conclusion must not be recorded after stop')
  assert.equal(view.wakeups.at(-1).status, 'done')
  assert.equal(result.coordinatorRun.action, 'late')
  assert.ok(view.messages.some(message => /迟到结论|未应用/.test(message.bodyPreview)),
    'late result stays visible as an archived record')
})

test('P0 late coordinator result for an older plan revision is archived after the plan changes', async t => {
  let entered, release
  const ready = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const runWorker = async () => {
    entered()
    await gate
    return {
      sessionId: 'worker-plan-stale', timedOut: false, toolCalls: [], usage: { total_tokens: 10 },
      text: JSON.stringify({ action: 'conclusion', summary: '旧计划迟到结论', confirmed: ['旧计划'] }),
    }
  }
  const { engine, goalId } = await engineFixture(t, { deps: { runWorker } })
  const collab = await engine.createCollaboration({ goalId, title: '旧计划迟到结果' })
  const first = await engine.collaborationAction(collab.id, 'plan.propose', {
    tasks: [{ key: 't1', title: '调查', roleId: 'role-builtin-investigator' }],
  })
  const adoptedFirst = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: first.proposedPlan.id })
  await engine.collaborationAction(collab.id, 'task.update', {
    taskId: adoptedFirst.currentPlan.tasks[0].id, status: 'succeeded',
  })
  const pending = engine.collaborationAction(collab.id, 'coordinator.run', { reason: '运行中换计划' })
  await ready
  const second = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '修订计划', tasks: [{ key: 't2', title: '追加复核', roleId: 'role-builtin-reviewer' }],
  })
  await engine.collaborationAction(collab.id, 'plan.adopt', { planId: second.proposedPlan.id })
  release()
  const result = await pending
  const view = engine.coordination.collaborationView(collab.id)
  assert.equal(view.currentPlanRevision, 2)
  assert.equal(view.conclusions.length, 0, 'a result from the old plan revision must not be applied')
  assert.equal(result.coordinatorRun.action, 'late')
  assert.equal(result.coordinatorRun.lateReason, 'plan-changed')
})

test('P0 task update from an old plan cannot overwrite the same task on the current plan', async t => {
  const { store, cleanup } = await storeFixture()
  t.after(cleanup)
  const { id } = await store.createCollaboration({ goalId: 'G-STALE', title: '过期任务更新' })
  const first = await store.proposePlan(id, { tasks: [{ key: 'a', title: '调查', roleId: 'R-1' }] })
  await store.adoptPlan(id, first.id)
  const taskId = first.tasks[0].id
  const second = await store.proposePlan(id, { tasks: [{ id: taskId, key: 'a', title: '调查修订', roleId: 'R-1' }] })
  await store.adoptPlan(id, second.id)
  await assert.rejects(() => store.updateTask(id, taskId, { status: 'succeeded', planId: first.id }),
    error => error.i18n?.code === 'coordination.conclusion-stale')
  const view = store.collaborationView(id)
  const current = view.plans.find(plan => plan.id === view.currentPlanId)
  assert.equal(current.tasks.find(task => task.id === taskId).status, 'planned')
})

test('计划任务可转为真实工单并关联实例与计划；执行器启用时自动派发 Run', async t => {
  const executed = []
  const deps = {
    executeTicket: async ({ ticketId }) => {
      executed.push(ticketId)
      return { id: 'run_test', ticketId, status: 'succeeded' }
    },
  }
  const { engine, goalId } = await engineFixture(t, { live: { executor: { enabled: true, autoRun: false } }, deps })
  const collab = await engine.createCollaboration({ goalId, title: '工单桥接', objective: '把计划任务送到执行器' })
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '初始计划',
    tasks: [
      { key: 'investigate', title: '调查现状', roleId: 'role-builtin-investigator', proposedInstance: { name: '调查员' } },
      { key: 'review', title: '独立复核', roleId: 'role-builtin-reviewer', dependsOn: ['investigate'],
        proposedInstance: { name: '审阅员' } },
    ],
  })
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  const first = adopted.currentPlan.tasks[0]
  const second = adopted.currentPlan.tasks[1]
  const dispatched = await engine.collaborationAction(collab.id, 'task.dispatch', { taskId: first.id })
  assert.equal(dispatched.dispatchScheduled, true)
  assert.ok(dispatched.dispatchedTicket?.id)
  assert.equal(dispatched.currentPlan.tasks.find(task => task.id === first.id).ticketId, dispatched.dispatchedTicket.id)
  const stored = engine.state.tickets[dispatched.dispatchedTicket.id]
  assert.equal(stored.goalId, goalId)
  assert.equal(stored.collaboration.instanceId, first.instanceId)
  assert.equal(stored.collaboration.collaborationId, collab.id)
  assert.equal(stored.collaboration.taskId, first.id)
  assert.match(stored.body, /协同：C-/)
  assert.match(stored.body, /岗位职责/)
  const instanceTask = engine.instanceDetail(first.instanceId).tasks.find(task => task.id === first.instanceTaskId)
  assert.equal(instanceTask.ticketId, dispatched.dispatchedTicket.id)
  assert.equal(instanceTask.ticket?.id, dispatched.dispatchedTicket.id)
  await engine.dispatchQueue
  assert.deepEqual(executed, [dispatched.dispatchedTicket.id])
  await engine.collaborationAction(collab.id, 'policy.set', { autoAdopt: ['ordinary'] })
  const current = engine.coordinationDetail(collab.id).currentPlan
  const revised = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '只读补充修订',
    tasks: [
      ...current.tasks.map(task => ({ key: task.id, id: task.id, title: task.title,
        description: task.description ?? '', roleId: task.roleId, dependsOn: task.dependsOn ?? [] })),
      { key: 'extra', title: '补充只读检查', roleId: 'role-builtin-investigator' },
    ],
  })
  assert.equal(revised.autoAdopted, true)
  assert.equal(revised.currentPlan.revision, 2)
  assert.equal(revised.currentPlan.tasks.find(task => task.id === first.id).ticketId, dispatched.dispatchedTicket.id)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'task.dispatch', { taskId: first.id }),
    error => error.i18n?.code === 'coordination.task-already-dispatched')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'task.dispatch', { taskId: second.id }),
    error => error.i18n?.code === 'coordination.task-not-ready')
})


test('协调者模型输出解析：围栏 JSON、note、conclusion 与无效文本回退', () => {
  const plan = parseCoordinatorOutput('说明如下\n```json\n' + JSON.stringify({
    action: 'plan', title: ' 模型计划 ', summary: '摘要',
    tasks: [{ key: 't1', title: '调查', roleId: 'role-builtin-investigator', dependsOn: [], requiredOutputs: ['结论'] }],
    newRoles: [{ key: 'writer', reason: '缺岗位', content: { name: '文档岗' } }],
  }) + '\n```')
  assert.equal(plan.action, 'plan')
  assert.equal(plan.title, '模型计划')
  assert.equal(plan.tasks[0].key, 't1')
  assert.equal(plan.newRoles[0].key, 'writer')
  const note = parseCoordinatorOutput('{"action":"note","message":"等待补充证据"}')
  assert.deepEqual(note, { action: 'note', message: '等待补充证据' })
  const conclusion = parseCoordinatorOutput(JSON.stringify({
    action: 'conclusion', summary: '完成', confirmed: ['a'], counterEvidence: ['b'],
    designChoices: ['c'], impact: ['d'], verification: ['e'], nextSteps: ['f'], evidenceRefs: ['g'],
  }))
  assert.equal(conclusion.action, 'conclusion')
  assert.deepEqual(conclusion.designChoices, ['c'])
  assert.deepEqual(conclusion.nextSteps, ['f'])
  assert.equal(parseCoordinatorOutput('not json at all'), null)
  assert.equal(parseCoordinatorOutput('{"action":"unknown"}'), null)
})


test('自动推进：计划采纳自动派发就绪任务，工单完成回写任务并自动派发后继', async t => {
  const executed = []
  const deps = {
    executeTicket: async ({ engine, ticketId }) => {
      executed.push(ticketId)
      await engine.state.atomic(doc => {
        if (doc.tickets?.[ticketId]) doc.tickets[ticketId].status = 'deployed'
      })
      return { id: `run_${ticketId}`, ticketId, status: 'succeeded' }
    },
  }
  const { engine, goalId } = await engineFixture(t, { live: { executor: { enabled: true, autoRun: false } }, deps })
  const collab = await engine.createCollaboration({ goalId, title: '自动推进协同', objective: '无需逐任务点击',
    policy: { autoDispatch: true } })
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '自动计划',
    tasks: [
      { key: 'investigate', title: '调查现状', roleId: 'role-builtin-investigator', proposedInstance: { name: '调查员' } },
      { key: 'review', title: '独立复核', roleId: 'role-builtin-reviewer', dependsOn: ['investigate'],
        proposedInstance: { name: '审阅员' } },
    ],
  })
  await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (await engine.dispatchQueue) await engine.dispatchQueue.catch(() => {})
    const detail = engine.coordinationDetail(collab.id)
    if (detail.currentPlan?.tasks?.every(task => task.status === 'succeeded')) break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  const detail = engine.coordinationDetail(collab.id)
  assert.equal(detail.currentPlan.tasks.every(task => task.status === 'succeeded' && task.ticketId), true, JSON.stringify({ tasks: detail.currentPlan.tasks.map(t => ({ id:t.id, status:t.status, ticketId:t.ticketId })), executed }))
  assert.equal(executed.length, 2)
  assert.equal(new Set(executed).size, 2)
  assert.ok(detail.pendingEvents.some(event => event.kind === 'task.succeeded'))
  for (const task of detail.currentPlan.tasks) {
    const instanceTask = engine.instanceDetail(task.instanceId).tasks.find(item => item.id === task.instanceTaskId)
    assert.equal(instanceTask.status, 'succeeded')
    assert.equal(instanceTask.ticketId, task.ticketId)
  }
})

test('AC-COLLAB-GOAL-EXEC-03：自动派单跳过工作流节点任务，单独派单被拒且任务/工单/节点可双向查询', async t => {
  const executed = []
  const { engine, goalId } = await engineFixture(t, {
    live: { executor: { enabled: true, autoRun: false } },
    deps: { executeTicket: async ({ ticketId }) => {
      executed.push(ticketId)
      return { id: `run_${ticketId}`, ticketId, status: 'succeeded' }
    } },
  })
  engine.goals.workflowStores.set(goalId, { state: { nodes: [
    { id: 'node-impl', kind: 'bot', taskRole: 'implement', lifecycleStage: 'development', status: 'pending' },
    { id: 'node-review', kind: 'bot', taskRole: 'review-code', lifecycleStage: 'review', status: 'pending' },
  ] } })
  const collab = await engine.createCollaboration({ goalId, title: '节点去重', objective: '同任务只建一张工单',
    policy: { autoDispatch: true } })
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '含节点任务', tasks: [
      { key: 'by-node', title: '节点任务', roleId: 'role-builtin-implementer', nodeId: 'node-impl' },
      { key: 'by-role', title: '角色映射任务', roleId: 'role-builtin-reviewer' },
      { key: 'plain', title: '只读调查普通任务', roleId: 'role-builtin-investigator' },
    ],
  })
  await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  const tasks = engine.coordinationDetail(collab.id).currentPlan.tasks
  const byNode = tasks.find(task => task.nodeId === 'node-impl')
  const byRole = tasks.find(task => task.roleId === 'role-builtin-reviewer')
  const plain = tasks.find(task => task.roleId === 'role-builtin-investigator')
  assert.ok(byNode && byRole && plain)
  assert.equal('nodeId' in plain, true)
  assert.equal(plain.nodeId, '')

  const after = engine.coordinationDetail(collab.id).currentPlan.tasks
  assert.ok(after.find(task => task.id === plain.id).ticketId)
  assert.equal(after.find(task => task.id === byNode.id).ticketId, undefined)
  assert.equal(after.find(task => task.id === byRole.id).ticketId, undefined)
  assert.equal(Object.keys(engine.state.tickets).length, 1)
  const reconfirmed = await engine.autoDispatchCollaborationTasks(collab.id)
  assert.equal(reconfirmed.length, 0)
  assert.equal(Object.keys(engine.state.tickets).length, 1)
  await assert.rejects(() => engine.dispatchCollaborationTask(collab.id, byNode.id),
    error => error.i18n?.code === 'coordination.task-workflow-managed')
  await assert.rejects(() => engine.dispatchCollaborationTask(collab.id, byRole.id),
    error => error.i18n?.code === 'coordination.task-workflow-managed')

  const byTicket = engine.coordination.taskLinks({ ticketId: after.find(task => task.id === plain.id).ticketId })
  assert.equal(byTicket.length, 1)
  assert.equal(byTicket[0].taskId, plain.id)
  assert.equal(byTicket[0].collaborationId, collab.id)
  assert.equal(byTicket[0].nodeId, null)
  assert.equal(engine.coordination.taskLinks({ nodeId: 'node-impl' }).length, 1)
  assert.equal(engine.coordination.taskLinks({ taskId: byNode.id })[0].ticketId, null)

  // 更新任务节点关联后可反向查询；再次派单仍被拒，幂等不自增工单。
  await engine.collaborationAction(collab.id, 'task.update', { taskId: plain.id, nodeId: 'node-impl', taskRole: 'implement' })
  assert.equal(engine.coordination.taskLinks({ nodeId: 'node-impl' }).length, 2)
  await assert.rejects(() => engine.dispatchCollaborationTask(collab.id, plain.id),
    error => error.i18n?.code === 'coordination.task-already-dispatched')
})

test('自动推进：任务事件自动唤醒并运行协调者，结论按策略自动验收关闭', async t => {
  const calls = []
  const runWorker = async options => {
    calls.push(options)
    return {
      sessionId: 'worker-auto', timedOut: false, toolCalls: [],
      usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
      text: JSON.stringify({
        action: 'conclusion', summary: '自动协调收口', confirmed: ['调查完成'], counterEvidence: [],
        claims: [{ id: 'OBS-1', kind: 'observation', text: '调查完成', verifierRole: '独立验证方' }],
        openQuestions: [], evidenceRefs: ['ticket'], nextSteps: ['后续观察'],
      }),
    }
  }
  const { engine, goalId } = await engineFixture(t, { deps: { runWorker } })
  const collab = await engine.createCollaboration({ goalId, title: '自动唤醒收口',
    policy: { autoWake: true, autoRun: true, autoAcceptConclusion: true } })
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '自动收口计划',
    tasks: [{ key: 'investigate', title: '调查现状', roleId: 'role-builtin-investigator', proposedInstance: { name: '调查员' } }],
  })
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  await engine.collaborationAction(collab.id, 'task.update', {
    taskId: adopted.currentPlan.tasks[0].id, status: 'succeeded',
  })
  const scheduled = engine.coordinatorRuns.get(collab.id)
  assert.ok(scheduled, 'autoRun should schedule the coordinator worker after autoWake')
  await scheduled
  const detail = engine.coordinationDetail(collab.id)
  assert.equal(calls.length, 1)
  assert.equal(detail.status, 'closed')
  assert.equal(detail.latestConclusion?.status, 'accepted')
  assert.equal(detail.latestConclusion.summary, '自动协调收口')
  assert.equal(detail.budget.usedTokens, 30)
  const coordinator = engine.instanceDetail(detail.coordinator.id)
  assert.ok(coordinator.runs.some(run => run.kind === 'coordinator' && run.status === 'succeeded'))
})

test('全自动协同：创建即自动运行模型、自动采用初始计划、自动派发工单并同步、唤醒收口和自动验收', async t => {
  const executed = []
  const workerCalls = []
  const deps = {
    executeTicket: async ({ engine, ticketId }) => {
      executed.push(ticketId)
      await engine.state.atomic(doc => {
        if (doc.tickets?.[ticketId]) doc.tickets[ticketId].status = 'deployed'
      })
      return { id: `run_${ticketId}`, ticketId, status: 'succeeded' }
    },
    runWorker: async options => {
      workerCalls.push(options)
      if (workerCalls.length === 1) {
        return {
          sessionId: 'worker-auto-plan', timedOut: false, toolCalls: ['read'],
          usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
          text: JSON.stringify({
            action: 'plan', title: '自动初始计划', summary: '自动组队', rationale: '初始',
            tasks: [{ key: 't1', title: '调查自动目标', description: '调查并输出结论',
              roleId: 'role-builtin-investigator', proposedInstance: { name: '自动调查员' },
              requiredOutputs: ['调查结论'] }],
          }),
        }
      }
      const view = engine.coordination.listViews(goalId)[0]
      const closingTask = view?.plans?.find(plan => plan.id === view.currentPlanId)?.tasks?.[0]
      const evidenceRef = `ticket:${closingTask?.ticketId ?? 'missing'}`
      return {
        sessionId: 'worker-auto-conclusion', timedOut: false, toolCalls: [],
        usage: { input_tokens: 15, output_tokens: 15, total_tokens: 30 },
        text: JSON.stringify({
          action: 'conclusion', summary: '全自动协同收口', confirmed: ['调查完成'],
          claims: [{ id: 'OBS-1', kind: 'observation', text: '调查完成', verifierRole: '独立验证方' }],
          counterEvidence: [], openQuestions: [], evidenceRefs: [evidenceRef],
          designChoices: ['单任务'], impact: ['无'], verification: ['调查'], nextSteps: ['复盘'],
          deliverables: [{ taskId: closingTask.id, output: '调查结论', evidenceRef }],
        }),
      }
    },
  }
  const { engine, goalId } = await engineFixture(t, { live: { executor: { enabled: true, autoRun: false } }, deps })
  const created = await engine.createCollaboration({
    goalId, title: '全自动协同', objective: '从创建到收口不点按钮',
    policy: {
      autoStart: true, autoAdopt: ['initial', 'ordinary'], autoWake: true, autoRun: true,
      autoDispatch: true, autoAcceptConclusion: true,
    },
  })
  let detail = engine.coordinationDetail(created.id)
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const scheduled = engine.coordinatorRuns?.get(created.id)
    if (scheduled) await scheduled.catch(() => {})
    const queue = engine.dispatchQueue
    if (queue) await queue.catch(() => {})
    await engine.collaborationTick()
    detail = engine.coordinationDetail(created.id)
    if (detail.status === 'closed' && detail.latestConclusion?.status === 'accepted') break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(detail.status, 'closed')
  assert.equal(detail.latestConclusion?.status, 'accepted')
  assert.equal(detail.latestConclusion.summary, '全自动协同收口')
  assert.equal(detail.currentPlanRevision, 1)
  assert.equal(detail.currentPlan.tasks.every(task => task.status === 'succeeded' && task.ticketId), true)
  assert.equal(executed.length, 1)
  assert.equal(workerCalls.length, 2)
  assert.equal(detail.budget.usedTokens, 50)
  assert.ok(detail.events.some(event => event.kind === 'plan.adopted'))
  assert.ok(detail.events.some(event => event.kind === 'conclusion.accepted'))
  const coordinator = engine.instanceDetail(detail.coordinator.id)
  assert.equal(coordinator.runs.filter(run => run.kind === 'coordinator' && run.status === 'succeeded').length >= 2, true)
})

test('AC-005 普通只读自动采用边界：范围扩大、验收/绑定变更与伪装只读调整保持受保护，必需任务不可移除', async t => {
  const { engine, goalId } = await engineFixture(t)
  const collab = await engine.createCollaboration({ goalId, title: '普通只读边界', objective: '只放开普通只读调整' })
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '初始计划',
    tasks: [
      { key: 'investigate', title: '调查现状', description: '只读调查现状', roleId: 'role-builtin-investigator',
        proposedInstance: { name: '调查员' }, required: true, requiredOutputs: ['调查结论'] },
      { key: 'review', title: '独立复核', description: '复核调查结论', roleId: 'role-builtin-reviewer',
        dependsOn: ['investigate'], proposedInstance: { name: '审阅员' }, nodeId: 'investigate-node', taskRole: 'investigate' },
    ],
  })
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  const [investigate, review] = adopted.currentPlan.tasks
  const carried = () => engine.coordinationDetail(collab.id).currentPlan.tasks.map(task => ({
    key: task.id, id: task.id, title: task.title, description: task.description ?? '', roleId: task.roleId,
    dependsOn: task.dependsOn ?? [], required: task.required === true, requiredOutputs: task.requiredOutputs ?? [],
    ...(task.nodeId ? { nodeId: task.nodeId } : {}), ...(task.taskRole ? { taskRole: task.taskRole } : {}),
  }))
  const propose = (title, mutate) => {
    const tasks = carried()
    mutate(tasks)
    return engine.collaborationAction(collab.id, 'plan.propose', { title, summary: title, tasks })
  }
  // 删除必需任务：分类为受保护，直接采纳也被必需项检查拒绝。
  const removal = await propose('移除必需调查', tasks => { tasks[1].dependsOn = []; tasks.splice(0, 1) })
  assert.equal(removal.autoAdopted, false)
  assert.equal(removal.proposedPlan.changeClass, 'protected')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'plan.adopt', { planId: removal.proposedPlan.id }),
    error => error.httpStatus === 409 && error.i18n?.code === 'coordination.required-removal')
  await engine.collaborationAction(collab.id, 'plan.reject', { planId: removal.proposedPlan.id, reason: '必需调查不能移除' })
  // 只放开普通只读调整后，纯新增只读任务仍自动采用。
  await engine.collaborationAction(collab.id, 'policy.set', { autoAdopt: ['ordinary'] })
  const ordinary = await propose('补充只读对照调查', tasks => tasks.push({
    key: 'extra', title: '补充对照调查', description: '只读对照', roleId: 'role-builtin-investigator',
    dependsOn: [review.id] }))
  assert.equal(ordinary.autoAdopted, true)
  assert.equal(ordinary.currentPlan.changeClass, 'ordinary')
  assert.ok(ordinary.currentPlan.tasks.some(task => task.title === '补充对照调查'))
  const expectProtected = async (title, mutate) => {
    const result = await propose(title, mutate)
    assert.equal(result.autoAdopted, false, `${title}：不得自动采用`)
    assert.equal(result.proposedPlan.changeClass, 'protected', `${title}：应为受保护变更`)
    assert.equal(result.currentPlan.revision, ordinary.currentPlan.revision, `${title}：当前计划不变`)
    await engine.collaborationAction(collab.id, 'plan.reject', { planId: result.proposedPlan.id, reason: '受保护调整等待人工' })
  }
  // 范围扩大：新增写任务。
  await expectProtected('新增写任务扩大范围', tasks => tasks.push({
    key: 'more-dev', title: '追加实现', roleId: 'role-builtin-implementer', dependsOn: [review.id] }))
  // 伪装只读：只读岗位的新任务带必需标记或工作流绑定。
  await expectProtected('只读岗位新增必需任务', tasks => tasks.push({
    key: 'required-readonly', title: '必须完成的补充调查', roleId: 'role-builtin-investigator', required: true }))
  await expectProtected('只读岗位新增工作流绑定任务', tasks => tasks.push({
    key: 'node-readonly', title: '调查节点', roleId: 'role-builtin-investigator',
    nodeId: 'investigate-node-2', taskRole: 'investigate' }))
  // 伪装只读：改写既有只读任务说明以扩大范围（如顺手实现代码）。
  await expectProtected('改写既有只读任务说明', tasks => {
    tasks.find(task => task.id === review.id).description = '复核调查结论并顺手实现接口修复'
  })
  // 伪装只读：既有只读任务偷偷新增必需产物、必需标记或工作流绑定。
  const extraId = ordinary.currentPlan.tasks.find(task => task.title === '补充对照调查').id
  await expectProtected('既有只读任务新增必需产物', tasks => {
    tasks.find(task => task.id === extraId).requiredOutputs = ['对照结论']
  })
  await expectProtected('既有只读任务补必需标记', tasks => {
    tasks.find(task => task.id === extraId).required = true
  })
  await expectProtected('既有只读任务改工作流绑定', tasks => {
    tasks.find(task => task.id === extraId).nodeId = 'other-node'
  })
  await expectProtected('既有只读任务改岗位版本', tasks => {
    tasks.find(task => task.id === extraId).roleVersion = 1
  })
  // 依赖：补充等待关系仍是普通调整，移除已记录的依赖（隐去阻断）需要人工。
  await expectProtected('既有只读任务移除依赖', tasks => {
    tasks.find(task => task.id === review.id).dependsOn = []
  })
  const addedWait = await propose('补充等待关系', tasks => {
    tasks.find(task => task.id === investigate.id).dependsOn = []
    tasks.push({ key: 'wait-on-review', title: '等待复核后的补充调查', roleId: 'role-builtin-investigator',
      dependsOn: [review.id, ordinary.currentPlan.tasks.find(task => task.title === '补充对照调查').id] })
  })
  assert.equal(addedWait.autoAdopted, true)
  assert.equal(addedWait.currentPlan.changeClass, 'ordinary')
})

test('AC-005 checkRequiredRevision 拒绝删除必需任务、节点/角色绑定或必需产物', () => {
  const existing = [
    { id: 'PT-1', required: true, requiredOutputs: ['调查结论'] },
    { id: 'PT-2', nodeId: 'investigate-node', taskRole: 'investigate' },
    { id: 'PT-3', title: '可选只读任务', roleId: 'R-1' },
  ]
  checkRequiredRevision({ tasks: existing }, { tasks: existing })
  for (const next of [
    { tasks: [existing[1], existing[2]] },
    { tasks: [{ id: 'PT-1', required: true, requiredOutputs: [] }, existing[1], existing[2]] },
    { tasks: [existing[0], { ...existing[1], nodeId: 'other-node' }, existing[2]] },
    { tasks: [existing[0], { ...existing[1], nodeId: '' }, existing[2]] },
    { tasks: [existing[0], { ...existing[1], taskRole: '' }, existing[2]] },
  ]) {
    assert.throws(() => checkRequiredRevision({ tasks: existing }, next),
      error => error.httpStatus === 409 && error.i18n?.code === 'coordination.required-removal')
  }
  checkRequiredRevision({ tasks: existing }, { tasks: [existing[0], existing[1]] })
})

async function closureFixture(t) {
  const { store, cleanup } = await storeFixture()
  t.after(cleanup)
  const { id } = await store.createCollaboration({ goalId: 'G-000001', title: '收口' })
  const adopt = async () => {
    const plan = await store.proposePlan(id, { tasks: [{ key: 'check', title: '复核', roleId: 'R-000001' }] })
    await store.adoptPlan(id, plan.id)
    return plan.tasks[0].id
  }
  const taskId = await adopt()
  await store.updateTask(id, taskId, { status: 'succeeded' })
  return { store, id, taskId, adopt, submit: () => store.submitConclusion(id, { planId: store.collaborationView(id).currentPlanId, summary: '完成',
    claims: [{ id: 'OBS-1', kind: 'observation', text: '复核完成', verifierRole: '独立验证方' }] },
  { actor: { kind: 'member', id: 'inst-a' } }) }
}

test('AC-020 open conflict blocks submission and late mandatory question blocks acceptance until resolved', async t => {
  const { store, id, taskId, submit } = await closureFixture(t)
  const conflict = await store.addMessage(id, { kind: 'conflict', taskId, body: '反证' })
  await assert.rejects(submit, /未解决/)
  await store.resolveMessage(id, conflict.id, { resolutionNote: '已复验' })
  const c = await submit()
  const q = await store.addMessage(id, { kind: 'question', taskId, body: '证据？' })
  await store.addMessage(id, { kind: 'answer', replyTo: q.id, body: '已补' })
  await assert.rejects(store.decideConclusion(id, c.id, { accept: true }), /未解决/)
  assert.equal(store.collaborationView(id).conclusions[0].status, 'submitted')
  await store.resolveMessage(id, q.id, { resolutionNote: '核对通过' })
  await store.addMessage(id, { kind: 'note', body: '非阻断观察' })
  await store.decideConclusion(id, c.id, { accept: true })
  assert.equal(store.collaborationView(id).status, 'closed')
})

test('AC-020 a superseded conclusion cannot close the new plan even after all new tasks finish', async t => {
  const { store, id, adopt, submit } = await closureFixture(t)
  const old = await submit()
  const next = await adopt()
  await assert.rejects(store.submitConclusion(id, { planId: old.planId, summary: '迟到的旧结论' }), /版本/)
  await assert.rejects(store.setStatus(id, { status: 'closed' }), /结论包/)
  const acceptOld = () => store.decideConclusion(id, old.id, { accept: true })
  await assert.rejects(acceptOld, /版本/)
  await store.updateTask(id, next, { status: 'succeeded' })
  await assert.rejects(acceptOld, /版本/)
  const current = await submit()
  await store.updateTask(id, next, { status: 'active' })
  await assert.rejects(store.decideConclusion(id, current.id, { accept: true }), /未收尾/)
  assert.notEqual(store.collaborationView(id).status, 'closed')
})

test('AC-020 cancelled work needs reason and impact and remains visible in the conclusion', async t => {
  const { store, id, taskId, submit } = await closureFixture(t)
  await store.updateTask(id, taskId, { status: 'stopped' })
  await assert.rejects(submit, /取消/)
  await store.updateTask(id, taskId, { cancellationReason: '重复调查', cancellationImpact: '由主调查覆盖' })
  const c = await submit()
  assert.deepEqual(c.cancellations, [{ taskId, reason: '重复调查', impact: '由主调查覆盖' }])
  await store.updateTask(id, taskId, { cancellationImpact: '覆盖范围变更' })
  await assert.rejects(store.decideConclusion(id, c.id, { accept: true }), /版本/)
})

test('AC-020 cancellation without impact cannot release successors, documented cancellation reaches next ticket', async t => {
  const { engine, goalId } = await engineFixture(t)
  const { id } = await engine.createCollaboration({ goalId, title: '取消交接' })
  const proposal = await engine.collaborationAction(id, 'plan.propose', { title: '接力', tasks: [
    { key: 'a', title: '备选调查', roleId: 'role-builtin-investigator' },
    { key: 'b', title: '主调查', roleId: 'role-builtin-investigator', dependsOn: ['a'] },
  ] })
  const adopted = await engine.collaborationAction(id, 'plan.adopt', { planId: proposal.proposedPlan.id })
  const [first, next] = adopted.currentPlan.tasks
  const stopped = await engine.updateCollaborationTask(id, first.id, { status: 'stopped', cancellationReason: '合并调查' })
  assert.equal(stopped.currentPlan.tasks[1].status, 'waiting')
  await assert.rejects(engine.updateCollaborationTask(id, next.id, { status: 'active' }),
    error => error.i18n?.code === 'coordination.task-dependencies-open')
  const ready = await engine.updateCollaborationTask(id, first.id, { status: 'stopped', cancellationImpact: '主调查需补取样本' })
  assert.equal(ready.currentPlan.tasks[1].status, 'ready')
  const sent = await engine.dispatchCollaborationTask(id, next.id, { run: false })
  assert.match(engine.state.tickets[sent.dispatchedTicket.id].body, /合并调查.*主调查需补取样本/)
})

test('P0 shared run reservations serialize the final slot, survive reload and settle exactly once', async t => {
  const { store, dir, cleanup } = await storeFixture()
  t.after(cleanup)
  const { id } = await store.createCollaboration({ goalId: 'G-1', title: '共享', budget: { maxRuns: 1 } })
  const race = await Promise.allSettled(['coordinator', 'worker', 'repair'].map(key => store.reserveRun(id, key, key)))
  assert.equal(race.filter(item => item.status === 'fulfilled').length, 1)
  const after = new CoordinationStore({ stateDir: dir })
  await after.load()
  await assert.rejects(after.reserveRun(id, 'new', 'worker'), /预算/)
  await assert.rejects(after.reserveRun(id, 'coordinator', 'coordinator'), /重复/)
  await after.settleRun(id, 'coordinator', 'consumed', 8)
  await after.settleRun(id, 'coordinator', 'consumed', 8)
  await assert.rejects(after.settleRun(id, 'coordinator', 'released'), /结算/)
  const budget = after.collaborationView(id).budget
  assert.equal(budget.usedRuns, 1)
  assert.equal(budget.usedTokens, 8)
})

test('P0 legacy token limit ignored across runs, confirmed nonstart refunded, unknown frozen', async t => {
  const { store, cleanup } = await storeFixture()
  t.after(cleanup)
  const { id } = await store.createCollaboration({ goalId: 'G-2', title: '余额', budget: { maxTokens: 10, maxRuns: 3 } })
  await store.reserveRun(id, 'a', 'worker')
  await store.reserveRun(id, 'b', 'repair')
  await store.settleRun(id, 'a', 'released')
  await store.settleRun(id, 'b', 'consumed', 6)
  await store.reserveRun(id, 'c', 'coordinator')
  await store.settleRun(id, 'c', 'unknown')
  await assert.rejects(store.reserveRun(id, 'd', 'worker'), /核对/)
  const budget = store.collaborationView(id).budget
  assert.equal(budget.usedTokens, 6)
  assert.equal(budget.usedRuns, 2)
})

test('P0 competing executor calls start one backend and missing usage still counts as one run', async t => {
  const { withCollaborationRun } = await import('./executor.js')
  const { engine, goalId } = await engineFixture(t)
  const { id } = await engine.createCollaboration({ goalId, title: '竞争', budget: { maxRuns: 1 } })
  let starts = 0
  const attempt = (collaborationId, kind) => withCollaborationRun(engine, { collaborationId, instanceId: kind },
    kind, kind, async () => { starts++; return { exitConfirmed: true } })
  const results = await Promise.allSettled(['worker', 'coordinator'].map(kind => attempt(id, kind)))
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(starts, 1)
  await assert.rejects(attempt(id, 'repair'), /预算/)
  assert.equal(engine.coordination.collaborationView(id).budget.reservations[0].tokens, null)
  assert.equal(starts, 1)
})

test('P0 executor releases a revoked prestart but holds a thrown backend call', async t => {
  const { withCollaborationRun } = await import('./executor.js')
  const { store, cleanup } = await storeFixture()
  t.after(cleanup)
  const { id } = await store.createCollaboration({ goalId: 'G-3', title: '撤权', budget: { maxRuns: 1 } })
  const engine = { coordination: store, checkCollaborationStart(_, options) {
    if (options?.reserved) throw new Error('revoked')
  } }
  const link = { collaborationId: id }
  await assert.rejects(withCollaborationRun(engine, link, 'a', 'worker', () => assert.fail()), /revoked/)
  assert.equal(store.collaborationView(id).budget.usedRuns, 0)
  await assert.rejects(withCollaborationRun({ coordination: store }, link, 'b', 'worker', () => {
    throw new Error('lost')
  }), /lost/)
  assert.equal(store.collaborationView(id).budget.reservations[1].state, 'unknown')
})

test('P0 required task cannot be removed, cancelled in flight or waived using an earlier plan', async t => {
  const { store, dir, cleanup } = await storeFixture()
  t.after(cleanup)
  const { id } = await store.createCollaboration({ goalId: 'G-1', title: '必需任务' })
  const task = { key: 'a', title: '审查', roleId: 'R-1' }
  const plan = await store.proposePlan(id, { tasks: [{ ...task, requiredOutputs: ['审查记录'] }] })
  const taskId = plan.tasks[0].id
  await store.adoptPlan(id, plan.id, { mappings: { [taskId]: { instanceId: 'I-1' } } })
  await writeFile(join(dir, 'goal-access.json'), JSON.stringify({ version: 1, goals: { 'G-1': ['owner'] },
    requiredTaskCancellers: { 'G-1': ['owner'] } }))
  const cancel = () => store.updateTask(id, taskId, { planId: plan.id, status: 'stopped',
    cancellationReason: '重复', cancellationImpact: '合并审查' }, { peer: { id: 'owner' } })
  await store.reserveRun(id, 'run', 'worker', 'I-1')
  await assert.rejects(cancel, /原运行/)
  await store.settleRun(id, 'run', 'consumed', 2)
  await cancel()
  const replacement = await store.proposePlan(id, { tasks: [task] })
  await assert.rejects(store.adoptPlan(id, replacement.id), /必需任务/)
  const revision = await store.proposePlan(id, { tasks: [{ ...task, id: taskId }] })
  await store.adoptPlan(id, revision.id)
  assert.deepEqual(revision.tasks[0].requiredOutputs, ['审查记录'])
  await assert.rejects(store.submitConclusion(id, { planId: revision.id, summary: '结束' }), /取消/)
})

test('P0 no-progress parks after three stale windows and only real progress resets it', async t => {
  const { store, cleanup } = await storeFixture()
  t.after(cleanup)
  const { id } = await store.createCollaboration({ goalId: 'G-1', title: '无进展停车',
    budget: { maxNoProgress: 3, maxRuns: 10 } })
  const plan = await store.proposePlan(id, { tasks: [{ key: 'a', title: '调查', roleId: 'R-1' }] })
  const taskId = plan.tasks[0].id
  await store.adoptPlan(id, plan.id)
  const epoch0 = store.progressEpoch(id)
  assert.equal((await store.noteRunOutcome(id, { runId: 'r1', kind: 'coordinator', beforeEpoch: epoch0 })).staleRuns, 1)
  assert.equal((await store.noteRunOutcome(id, { runId: 'r2', kind: 'coordinator', beforeEpoch: epoch0 })).staleRuns, 2)
  const parked = await store.noteRunOutcome(id, { runId: 'r3', kind: 'worker', beforeEpoch: epoch0 })
  assert.equal(parked.parked, true)
  let view = store.collaborationView(id)
  assert.equal(view.status, 'paused')
  assert.equal(view.pausedBy, 'no-progress')
  assert.equal(view.noProgress?.staleRuns ?? view.progress.staleRuns, 3)
  assert.ok(view.events.some(event => event.kind === 'collaboration.no-progress'))
  assert.equal((await store.noteRunOutcome(id, { beforeEpoch: epoch0 })).skipped, 'paused')

  // An explicit operator resume re-arms the streak; the next run can count again.
  await store.setStatus(id, { status: 'active', note: '继续核对' })
  view = store.collaborationView(id)
  assert.equal(view.status, 'active')
  assert.equal(view.progress.staleRuns, 0)
  assert.ok(view.events.some(event => event.kind === 'collaboration.no-progress-reset'))

  // A succeeded task is a real result; notes/repeats are not.
  const beforeTask = store.progressEpoch(id)
  await store.updateTask(id, taskId, { status: 'succeeded' })
  assert.equal(store.progressEpoch(id), beforeTask + 1)
  await store.updateTask(id, taskId, { note: '重复备注' })
  assert.equal(store.progressEpoch(id), beforeTask + 1)
  const afterProgress = await store.noteRunOutcome(id, { runId: 'r4', kind: 'worker', beforeEpoch: beforeTask })
  assert.equal(afterProgress.progressed, true)
  assert.equal(store.progressOf(id).staleRuns, 0)

  // Resolving a blocking question/conflict and adopting a new plan revision also reset the streak.
  const conflict = await store.addMessage(id, { kind: 'conflict', taskId, body: '反证' })
  const beforeResolve = store.progressEpoch(id)
  await store.resolveMessage(id, conflict.id, { resolutionNote: '已复验' })
  assert.ok(store.progressEpoch(id) > beforeResolve)
  const revision = await store.proposePlan(id, { tasks: [{ id: taskId, key: 'a', title: '调查', roleId: 'R-1' }] })
  const beforeAdopt = store.progressEpoch(id)
  await store.adoptPlan(id, revision.id)
  assert.ok(store.progressEpoch(id) > beforeAdopt)
})

test('P0 coordinator runs without progress park the collaboration and an explicit resume re-arms it', async t => {
  const runWorker = async () => ({
    sessionId: 'worker-stale', timedOut: false, toolCalls: [], usage: { total_tokens: 1 },
    text: JSON.stringify({ action: 'note', message: '仍在核对，暂无新证据' }),
  })
  const { engine, goalId } = await engineFixture(t, { deps: { runWorker } })
  const collab = await engine.createCollaboration({ goalId, title: '无进展协同',
    budget: { maxNoProgress: 3, maxRuns: 10 } })
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    tasks: [{ key: 'a', title: '调查', roleId: 'role-builtin-investigator' }],
  })
  await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  for (let i = 0; i < 3; i += 1) {
    await engine.collaborationAction(collab.id, 'coordinator.run', { reason: `无进展 ${i + 1}` })
  }
  const detail = engine.coordinationDetail(collab.id)
  assert.equal(detail.status, 'paused')
  assert.equal(detail.pausedBy, 'no-progress')
  assert.equal(detail.noProgress.staleRuns, 3)
  assert.ok(detail.events.some(event => event.kind === 'collaboration.no-progress'))
  const resumed = await engine.collaborationAction(collab.id, 'status.set', { status: 'active', note: '补充材料后继续' })
  assert.equal(resumed.status, 'active')
  assert.equal(resumed.noProgress.staleRuns, 0)
})

test('P0 host restart reconciles reserved collaboration runs as unknown and keeps budget occupied', async t => {
  const { root, engine, goalId } = await engineFixture(t)
  const collab = await engine.createCollaboration({ goalId, title: '重启核对', budget: { maxRuns: 1 } })
  await engine.coordination.reserveRun(collab.id, 'crashed-run', 'worker', 'I-1')
  engine.stop()
  const { Engine } = await import('./engine.js')
  const restarted = new Engine({ stateDir: root, log: () => {} })
  await restarted.load()
  t.after(() => restarted.stop())
  const view = restarted.coordination.collaborationView(collab.id)
  const entry = view.budget.reservations.find(item => item.id === 'crashed-run')
  assert.equal(entry.state, 'unknown')
  assert.equal(entry.reconcileReason, 'host-restarted')
  assert.equal(view.budget.usedRuns, 1)
  assert.ok(view.events.some(event => event.kind === 'coordination.run-reconciled'))
  await assert.rejects(() => restarted.coordination.reserveRun(collab.id, 'next-run', 'worker', 'I-2'), /核对|预算/)
})

test('P0 unified pool admits one collaboration run at a time and rejects the second without starting it', async t => {
  const { withCollaborationRun } = await import('./executor.js')
  const { engine, goalId } = await engineFixture(t, { live: { executor: { maxConcurrent: 1 } } })
  const { id } = await engine.createCollaboration({ goalId, title: '并发槽', budget: { maxRuns: 5, maxConcurrent: 4 } })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const started = []
  const first = withCollaborationRun(engine, { collaborationId: id, instanceId: 'I-1' }, 'run-1', 'worker', async () => {
    started.push('run-1')
    await gate
    return { exitConfirmed: true, usage: { total_tokens: 2 } }
  })
  for (let i = 0; i < 100; i += 1) {
    const view = engine.coordination.collaborationView(id)
    if ((view.budget?.reservations ?? []).some(entry => entry.id === 'run-1' && entry.state === 'reserved')) break
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  let blocked
  await assert.rejects(withCollaborationRun(engine, { collaborationId: id, instanceId: 'I-2' }, 'run-2', 'worker',
    async () => { started.push('run-2'); return { exitConfirmed: true } }),
  error => { blocked = error; return error.i18n?.code === 'coordination.pool-full' })
  assert.match(blocked.message, /并发池/)
  assert.deepEqual(started, ['run-1'])
  assert.equal((engine.coordination.collaborationView(id).budget?.reservations ?? []).some(entry => entry.id === 'run-2'), false)
  release()
  await first
  const third = await withCollaborationRun(engine, { collaborationId: id, instanceId: 'I-3' }, 'run-3', 'worker',
    async () => { started.push('run-3'); return { exitConfirmed: true, usage: { total_tokens: 3 } } })
  assert.deepEqual(started, ['run-1', 'run-3'])
  assert.equal(third.exitConfirmed, true)
  const budget = engine.coordination.collaborationView(id).budget
  assert.equal(budget.reservations.filter(entry => entry.state === 'consumed').length, 2)
})

test('AC-003/020 conclusion deliverables cover required outputs and parent handoff fields', async t => {
  const { store, cleanup } = await storeFixture()
  t.after(cleanup)
  const { id } = await store.createCollaboration({ goalId: 'G-HANDOFF', title: '调查协同',
    parent: { nodeId: 'investigate', taskRole: 'investigate' } })
  assert.deepEqual(store.collaborationView(id).parent, { nodeId: 'investigate', taskRole: 'investigate' })
  const plan = await store.proposePlan(id, { tasks: [
    { key: 'i1', title: '调查根因', roleId: 'R-1', requiredOutputs: ['调查结论'] },
  ] })
  const taskId = plan.tasks[0].id
  await store.adoptPlan(id, plan.id)
  await store.updateTask(id, taskId, { status: 'succeeded', ticketId: 'tkt_handoff' })
  const submit = payload => store.submitConclusion(id, { planId: plan.id, summary: '调查完成', ...payload },
    { actor: { kind: 'member', id: 'inst-a' } })
  await assert.rejects(() => submit({ evidenceRefs: ['ticket:tkt_handoff'] }),
    error => error.i18n?.code === 'coordination.conclusion-outputs-missing'
      && error.i18n.values.task === taskId && error.i18n.values.outputs === '调查结论')
  await assert.rejects(() => submit({ evidenceRefs: ['ticket:tkt_handoff'],
    deliverables: [{ taskId, output: '调查结论', evidenceRef: 'missing.md' }] }),
  error => error.i18n?.code === 'coordination.deliverable-invalid')
  await assert.rejects(() => submit({ evidenceRefs: ['ticket:tkt_handoff'],
    deliverables: [{ taskId: 'PT-999999', output: '调查结论', evidenceRef: 'ticket:tkt_handoff' }] }),
  error => error.i18n?.code === 'coordination.deliverable-invalid')
  await assert.rejects(() => submit({ evidenceRefs: ['ticket:tkt_handoff'],
    deliverables: [{ output: '调查结论', evidenceRef: 'ticket:tkt_handoff' }] }),
  error => error.i18n?.code === 'coordination.deliverable-invalid')
  await assert.rejects(() => submit({ evidenceRefs: ['ticket:tkt_handoff'],
    deliverables: [{ taskId, output: '调查结论', evidenceRef: 'ticket:tkt_handoff' }] }),
  error => error.i18n?.code === 'coordination.conclusion-handoff-missing'
    && error.i18n.values.fields === 'problems, options')
  const conflict = await store.addMessage(id, { kind: 'conflict', taskId, body: '反证未核对' })
  await assert.rejects(() => submit({ evidenceRefs: ['ticket:tkt_handoff'],
    deliverables: [{ taskId, output: '调查结论', evidenceRef: 'ticket:tkt_handoff' }],
    problems: ['根因'], options: ['方案 A', '方案 B'] }),
  error => error.i18n?.code === 'coordination.conclusion-blocked')
  await store.resolveMessage(id, conflict.id, { resolutionNote: '已复验' })
  const conclusion = await submit({ evidenceRefs: ['ticket:tkt_handoff'],
    deliverables: [{ taskId, output: '调查结论', evidenceRef: 'ticket:tkt_handoff' }],
    problems: ['根因'], options: ['方案 A', '方案 B'],
    claims: [{ id: 'OBS-1', kind: 'observation', text: '根因已核对', verifierRole: '独立验证方' }] })
  assert.deepEqual(conclusion.problems, ['根因'])
  assert.deepEqual(conclusion.options, ['方案 A', '方案 B'])
  assert.deepEqual(conclusion.deliverables, [{ taskId, output: '调查结论', evidenceRef: 'ticket:tkt_handoff' }])
  await store.decideConclusion(id, conclusion.id, { accept: true })
  assert.equal(store.collaborationView(id).status, 'closed')
})

test('P0 deliverables cannot use a wildcard taskId or the same required output name across tasks', async t => {
  const { store, cleanup } = await storeFixture()
  t.after(cleanup)
  const { id } = await store.createCollaboration({ goalId: 'G-OUTPUTS', title: '产物归属' })
  const plan = await store.proposePlan(id, { tasks: [
    { key: 'a', title: '调查 A', roleId: 'R-1', requiredOutputs: ['报告'] },
    { key: 'b', title: '调查 B', roleId: 'R-1', requiredOutputs: ['报告'] },
  ] })
  const [first, second] = plan.tasks
  await store.adoptPlan(id, plan.id)
  await store.updateTask(id, first.id, { status: 'succeeded', ticketId: 'tkt_a' })
  await store.updateTask(id, second.id, { status: 'succeeded', ticketId: 'tkt_b' })
  const submit = payload => store.submitConclusion(id, { planId: plan.id, summary: '完成', ...payload })
  await assert.rejects(() => submit({
    evidenceRefs: ['ticket:tkt_a'], deliverables: [{ output: '报告', evidenceRef: 'ticket:tkt_a' }],
  }), error => error.i18n?.code === 'coordination.deliverable-invalid')
  await assert.rejects(() => submit({
    evidenceRefs: ['ticket:tkt_a'],
    deliverables: [{ taskId: first.id, output: '报告', evidenceRef: 'ticket:tkt_a' }],
  }), error => error.i18n?.code === 'coordination.conclusion-outputs-missing'
    && error.i18n.values.task === second.id)
})

test('P0 deliverables must bind evidence to the task and reject unowned, reused or missing evidence', async t => {
  const { store, dir, cleanup } = await storeFixture()
  t.after(cleanup)
  const { id } = await store.createCollaboration({ goalId: 'G-EVIDENCE', title: '证据归属' })
  const plan = await store.proposePlan(id, { tasks: [
    { key: 'a', title: '调查 A', roleId: 'R-1', requiredOutputs: ['报告'] },
    { key: 'b', title: '调查 B', roleId: 'R-1', requiredOutputs: ['报告'] },
  ] })
  const [first, second] = plan.tasks
  await store.adoptPlan(id, plan.id)
  const artifactDir = join(dir, 'artifacts')
  await mkdir(artifactDir, { recursive: true })
  await writeFile(join(artifactDir, 'task-a.md'), '任务 A 的真实证据\n')
  await store.updateTask(id, first.id, {
    status: 'succeeded', ticketId: 'tkt_a', evidenceRefs: ['artifact:task-a.md'],
  })
  await store.updateTask(id, second.id, {
    status: 'succeeded', ticketId: 'tkt_b', evidenceRefs: ['artifact:task-b-missing.md'],
  })
  const submit = payload => store.submitConclusion(id, { planId: plan.id, summary: '完成', ...payload })
  // Fabricated evidence string only echoed in conclusion.evidenceRefs.
  await assert.rejects(() => submit({
    evidenceRefs: ['fake.md'],
    deliverables: [{ taskId: first.id, output: '报告', evidenceRef: 'fake.md' }],
  }), error => error.i18n?.code === 'coordination.deliverable-invalid')
  // Another task's ticket cannot back this task's output.
  await assert.rejects(() => submit({
    evidenceRefs: ['ticket:tkt_b'],
    deliverables: [{ taskId: first.id, output: '报告', evidenceRef: 'ticket:tkt_b' }],
  }), error => error.i18n?.code === 'coordination.deliverable-invalid')
  // An artifact recorded on the task but missing on disk is not authentic.
  await assert.rejects(() => submit({
    evidenceRefs: ['artifact:task-b-missing.md'],
    deliverables: [{ taskId: second.id, output: '报告', evidenceRef: 'artifact:task-b-missing.md' }],
  }), error => error.i18n?.code === 'coordination.deliverable-invalid')
  // The same evidence cannot satisfy two tasks' deliverables.
  await store.updateTask(id, second.id, { evidenceRefs: ['artifact:task-a.md'] })
  await assert.rejects(() => submit({
    evidenceRefs: ['artifact:task-a.md'],
    deliverables: [
      { taskId: first.id, output: '报告', evidenceRef: 'artifact:task-a.md' },
      { taskId: second.id, output: '报告', evidenceRef: 'artifact:task-a.md' },
    ],
  }), error => error.i18n?.code === 'coordination.deliverable-invalid')
  // Authentic, task-owned artifact and the task's own ticket both pass.
  const valid = await submit({
    evidenceRefs: ['artifact:task-a.md', 'ticket:tkt_b'],
    deliverables: [
      { taskId: first.id, output: '报告', evidenceRef: 'artifact:task-a.md' },
      { taskId: second.id, output: '报告', evidenceRef: 'ticket:tkt_b' },
    ],
  })
  assert.equal(valid.deliverables.length, 2)
})


test('AC-COORD-OBSERVATION-01 观察计数按目标/ordinary 幂等累加，达阈值只提示一次并重启持久', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const collab = await f.store.createCollaboration({ goalId: 'G-000001', title: '观察计数协同' })
  const initial = await f.store.proposePlan(collab.id, {
    title: '初始计划', tasks: [{ key: 'a', title: '调查', roleId: 'role-builtin-investigator' }],
  }, { observationThreshold: 3 })
  assert.equal(initial.changeClass, 'initial')
  assert.equal(f.store.collaborationView(collab.id).observation, null, '初始计划不计入普通观察')
  const carried = { key: 'a', id: initial.tasks[0].id, title: '调查', description: '', roleId: 'role-builtin-investigator', dependsOn: [] }
  const ordinary = []
  for (let index = 1; index <= 4; index += 1) {
    ordinary.push(await f.store.proposePlan(collab.id, {
      title: `普通修订 ${index}`, summary: `摘要 ${index}`, rationale: '只读补充', changeClass: 'ordinary',
      tasks: [...(ordinary.length ? [{ ...carried, id: ordinary.at(-1).tasks[0].id }] : [carried]),
        { key: `extra${index}`, title: `补充调查 ${index}`, roleId: 'role-builtin-investigator' }],
    }, { observationThreshold: 3 }))
  }
  const reloaded = new CoordinationStore({ stateDir: f.dir })
  await reloaded.load()
  const raw = reloaded.collaborationView(collab.id)
  assert.equal(raw.observation.goalId, 'G-000001')
  assert.equal(raw.observation.changeClass, 'ordinary')
  assert.equal(raw.observation.count, 4)
  assert.equal(raw.observation.threshold, 3)
  assert.equal(raw.observation.prompt.id, `OP-${ordinary[2].id}`)
  assert.equal(raw.observation.prompt.planId, ordinary[2].id)
  assert.equal(raw.observation.prompt.closedReason, 'superseded')
  const observationEvents = raw.events.filter(event => event.kind === 'plan.observation')
  assert.equal(observationEvents.length, 1, '达到阈值只产生一次 plan.observation 事件')
  assert.equal(observationEvents[0].payload.promptId, raw.observation.prompt.id)
  assert.equal(observationEvents[0].payload.count, 3)
  assert.equal(raw.plans.find(plan => plan.id === ordinary[2].id).status, 'superseded')
  const observing = observationView(raw.observation, {
    threshold: 3, now: reloaded.now(),
    previous: raw.plans.find(plan => plan.id === ordinary[2].id),
    proposed: raw.plans.find(plan => plan.id === ordinary[3].id),
  })
  assert.equal(observing.count, 4)
  assert.equal(observing.prompt.status, 'closed')
  assert.ok(observing.diff.addedTasks.length >= 1)
  assert.ok(observing.impact.addedTasks.length >= 1)

  // 同一 planId 重放不重复计数。
  const replayPlan = { id: 'P-REPLAY', revision: 9, changeClass: 'ordinary', tasks: [] }
  const firstCount = countObservationRound(null, { goalId: 'G-000001', plan: replayPlan, threshold: 3, at: '2026-01-01T00:00:00.000Z' })
  assert.equal(firstCount.created, true)
  assert.equal(firstCount.observation.count, 1)
  const replayed = countObservationRound(firstCount.observation, { goalId: 'G-000001', plan: replayPlan, threshold: 3, at: '2026-01-01T00:01:00.000Z' })
  assert.equal(replayed.created, false)
  assert.equal(replayed.observation.count, 1)

  // 阈值可配置；显式策略自动采纳的提案跳过观察。
  const other = await f.store.createCollaboration({ goalId: 'G-000002', title: '阈值一' })
  const first = await f.store.proposePlan(other.id, {
    title: '首轮', tasks: [{ key: 'a', title: '调查', roleId: 'role-builtin-investigator' }],
  }, { observationThreshold: 1 })
  const one = await f.store.proposePlan(other.id, {
    title: '普通修订', changeClass: 'ordinary',
    tasks: [{ key: 'a', id: first.tasks[0].id, title: '调查', roleId: 'role-builtin-investigator' },
      { key: 'b', title: '补充', roleId: 'role-builtin-investigator' }],
  }, { observationThreshold: 1 })
  const prompted = observationView(f.store.collaborationView(other.id).observation, { threshold: 1, now: f.store.now(), previous: first, proposed: one })
  assert.equal(prompted.count, 1)
  assert.equal(prompted.status, 'prompted')
  assert.equal(prompted.prompt.status, 'prompted')
  assert.equal(prompted.prompt.planId, one.id)
  assert.equal(f.store.collaborationView(other.id).events.filter(event => event.kind === 'plan.observation').length, 1)
  const skipped = await f.store.proposePlan(other.id, {
    title: '自动采纳修订', changeClass: 'ordinary',
    tasks: [{ key: 'a', id: first.tasks[0].id, title: '调查', roleId: 'role-builtin-investigator' },
      { key: 'b', title: '补充', roleId: 'role-builtin-investigator' }],
  }, { observationThreshold: 1, skipObservation: true })
  assert.ok(skipped.id)
  assert.equal(f.store.collaborationView(other.id).observation.count, 1, '自动采纳不增加观察轮次')
  assert.equal(f.store.collaborationView(other.id).events.filter(event => event.kind === 'plan.observation').length, 1)
})

test('AC-COORD-OBSERVATION-01 差异与影响摘要按稳定任务 id 确定性计算', () => {
  const previous = {
    changeClass: 'initial', title: '旧标题', summary: '旧摘要', rationale: '旧理由',
    tasks: [
      { id: 'T1', title: '调查', description: '原描述', roleId: 'R1', dependsOn: [], priority: 0 },
      { id: 'T2', title: '实现', description: '实现', roleId: 'R1', dependsOn: ['T1'], priority: 0 },
      { id: 'T4', title: '旧任务', description: '', roleId: 'R1', dependsOn: [], priority: 0 },
    ],
  }
  const proposed = {
    changeClass: 'ordinary', title: '新标题', summary: '新摘要', rationale: '旧理由',
    tasks: [
      { id: 'T1', title: '调查（更新）', description: '原描述', roleId: 'R1', dependsOn: ['T2'], priority: 0 },
      { id: 'T2', title: '实现', description: '实现', roleId: 'R1', dependsOn: [], priority: 0 },
      { id: 'T3', title: '复核', description: '复核', roleId: 'R1', dependsOn: ['T2'], priority: 0 },
    ],
  }
  const diff = diffPlans(previous, proposed)
  assert.deepEqual(diff.addedTasks.map(task => task.id), ['T3'])
  assert.deepEqual(diff.removedTasks.map(task => task.id), ['T4'])
  assert.deepEqual(diff.affectedTasks.map(task => task.id).sort(), ['T1', 'T2'])
  assert.deepEqual(diff.dependencyChanges, [
    { taskId: 'T1', title: '调查（更新）', added: ['T2'], removed: [] },
    { taskId: 'T2', title: '实现', added: [], removed: ['T1'] },
  ])
  assert.deepEqual(diff.scope.changeClass, { from: 'initial', to: 'ordinary' })
  assert.equal(diff.scope.titleChanged, true)
  assert.equal(diff.scope.summaryChanged, true)
  assert.equal(diff.scope.rationaleChanged, false)
  assert.equal(diff.scope.title, '新标题')
  const impact = planImpact(previous, proposed, diff)
  assert.deepEqual(impact.affectedTasks.map(task => task.id).sort(), ['T1', 'T2'])
  assert.deepEqual(impact.addedTasks.map(task => task.id), ['T3'])
  assert.deepEqual(impact.waitingTasks.map(task => task.id), ['T1', 'T3'])
})

test('AC-COORD-OBSERVATION-01 已读/忽略/超时不授权；采纳/拒绝/替代关闭提示且不改计数', async t => {
  const f = await storeFixture()
  t.after(() => f.cleanup())
  const collab = await f.store.createCollaboration({ goalId: 'G-000003', title: '提示状态协同' })
  const initial = await f.store.proposePlan(collab.id, {
    title: '初始计划', tasks: [{ key: 'a', title: '调查', roleId: 'role-builtin-investigator' }],
  }, { observationThreshold: 1 })
  await f.store.adoptPlan(collab.id, initial.id)
  const carried = { key: 'a', id: initial.tasks[0].id, title: '调查', roleId: 'role-builtin-investigator' }
  const revised = () => f.store.proposePlan(collab.id, {
    title: '普通修订', changeClass: 'ordinary',
    tasks: [carried, { key: 'b', title: '补充', roleId: 'role-builtin-investigator', dependsOn: [] }],
  }, { observationThreshold: 1 })
  const plan = await revised()
  let view = f.store.collaborationView(collab.id)
  const prompt = view.observation.prompt
  assert.equal(prompt.status, 'prompted')
  assert.equal(view.plans.find(item => item.id === plan.id).status, 'proposed')
  assert.equal(view.currentPlanId, initial.id)
  assert.deepEqual(view.policy.autoAdopt, [])
  const authBefore = JSON.stringify({ currentPlanId: view.currentPlanId, policy: view.policy, status: view.plans.find(item => item.id === plan.id).status })

  const read = await f.store.updateObservationPrompt(collab.id, prompt.id, 'read')
  assert.equal(read.prompt.status, 'read')
  assert.ok(read.prompt.readAt)
  view = f.store.collaborationView(collab.id)
  assert.equal(view.observation.count, 1)
  assert.equal(JSON.stringify({ currentPlanId: view.currentPlanId, policy: view.policy, status: view.plans.find(item => item.id === plan.id).status }), authBefore,
    '已读不得修改计划状态、当前计划或授权策略')
  const readAgain = await f.store.updateObservationPrompt(collab.id, prompt.id, 'read')
  assert.equal(readAgain.prompt.readAt, read.prompt.readAt, '重复已读幂等')
  const ignored = await f.store.updateObservationPrompt(collab.id, prompt.id, 'ignore')
  assert.equal(ignored.prompt.status, 'ignored')
  assert.ok(ignored.prompt.ignoredAt)
  view = f.store.collaborationView(collab.id)
  assert.equal(JSON.stringify({ currentPlanId: view.currentPlanId, policy: view.policy, status: view.plans.find(item => item.id === plan.id).status }), authBefore,
    '忽略提示不得授权或采纳计划')
  await assert.rejects(() => f.store.updateObservationPrompt(collab.id, 'OP-UNKNOWN', 'read'),
    error => error.i18n?.code === 'coordination.observation-unknown')

  // 采纳关闭提示但保留轮次，且不产生新提示；后续新提案只累加计数。
  await f.store.adoptPlan(collab.id, plan.id)
  view = f.store.collaborationView(collab.id)
  assert.equal(view.observation.count, 1)
  assert.equal(view.observation.prompt.id, prompt.id)
  assert.equal(view.observation.prompt.closedReason, 'adopted')
  assert.ok(view.observation.prompt.closedAt)
  assert.equal(view.plans.find(item => item.id === plan.id).status, 'adopted')
  assert.equal(view.currentPlanId, plan.id)
  assert.equal(view.events.filter(event => event.kind === 'plan.observation').length, 1)
  const next = await f.store.proposePlan(collab.id, {
    title: '再次修订', changeClass: 'ordinary',
    tasks: [{ key: 'a', id: plan.tasks[0].id, title: '调查', roleId: 'role-builtin-investigator' },
      { key: 'b', title: '补充', roleId: 'role-builtin-investigator' }],
  }, { observationThreshold: 1 })
  view = f.store.collaborationView(collab.id)
  assert.equal(view.observation.count, 2)
  assert.equal(view.observation.prompt.id, prompt.id)
  assert.equal(view.events.filter(event => event.kind === 'plan.observation').length, 1, '重启/新提案不重复提示')

  // 拒绝只关闭提示，不改计数与当前计划。
  const rejectedPlan = await f.store.proposePlan(collab.id, {
    title: '待拒绝修订', changeClass: 'ordinary',
    tasks: [{ key: 'a', id: next.tasks[0].id, title: '调查', roleId: 'role-builtin-investigator' },
      { key: 'b', title: '补充', roleId: 'role-builtin-investigator' }],
  }, { observationThreshold: 1 })
  await f.store.rejectPlan(collab.id, rejectedPlan.id, { reason: '不需要' })
  view = f.store.collaborationView(collab.id)
  assert.equal(view.observation.count, 3)
  assert.equal(view.observation.prompt.closedReason, 'adopted')
  assert.equal(view.plans.find(item => item.id === rejectedPlan.id).status, 'rejected')
  assert.equal(view.currentPlanId, plan.id)

  // 超时由可注入时钟惰性判定，仍不授权。
  const timeoutDir = await mkdtemp(join(tmpdir(), 'coord-timeout-'))
  t.after(() => rm(timeoutDir, { recursive: true, force: true }))
  let now = new Date('2026-01-01T00:00:00.000Z')
  const clocked = new CoordinationStore({ stateDir: timeoutDir, clock: () => now })
  await clocked.load()
  const tc = await clocked.createCollaboration({ goalId: 'G-000004', title: '超时协同' })
  const tInitial = await clocked.proposePlan(tc.id, { title: '初始', tasks: [{ key: 'a', title: '调查', roleId: 'role-builtin-investigator' }] }, { observationThreshold: 1 })
  await clocked.adoptPlan(tc.id, tInitial.id)
  const tPlan = await clocked.proposePlan(tc.id, {
    title: '普通修订', changeClass: 'ordinary',
    tasks: [{ key: 'a', id: tInitial.tasks[0].id, title: '调查', roleId: 'role-builtin-investigator' },
      { key: 'b', title: '补充', roleId: 'role-builtin-investigator' }],
  }, { observationThreshold: 1 })
  let tView = clocked.collaborationView(tc.id)
  assert.equal(observationView(tView.observation, { threshold: 1, now: clocked.now() }).status, 'prompted')
  now = new Date(Date.parse('2026-01-01T00:00:00.000Z') + OBSERVATION_TIMEOUT_MS + 1000)
  tView = clocked.collaborationView(tc.id)
  const timed = observationView(tView.observation, { threshold: 1, now: clocked.now() })
  assert.equal(timed.status, 'timedOut')
  assert.equal(timed.prompt.status, 'timedOut')
  assert.ok(timed.prompt.timedOutAt)
  assert.equal(tView.plans.find(item => item.id === tPlan.id).status, 'proposed')
  assert.equal(tView.currentPlanId, tInitial.id)
  assert.deepEqual(tView.policy.autoAdopt, [])
  const reloadedTimeout = new CoordinationStore({ stateDir: timeoutDir, clock: () => now })
  await reloadedTimeout.load()
  assert.equal(observationView(reloadedTimeout.collaborationView(tc.id).observation, { threshold: 1, now: reloadedTimeout.now() }).status, 'timedOut')

  // 替代：新提案使旧提示失效，不重复提示。
  const supersedeDir = await mkdtemp(join(tmpdir(), 'coord-supersede-'))
  t.after(() => rm(supersedeDir, { recursive: true, force: true }))
  const sup = new CoordinationStore({ stateDir: supersedeDir })
  await sup.load()
  const sc = await sup.createCollaboration({ goalId: 'G-000005', title: '替代协同' })
  const sInitial = await sup.proposePlan(sc.id, { title: '初始', tasks: [{ key: 'a', title: '调查', roleId: 'role-builtin-investigator' }] }, { observationThreshold: 1 })
  const sOne = await sup.proposePlan(sc.id, {
    title: '普通修订1', changeClass: 'ordinary',
    tasks: [{ key: 'a', id: sInitial.tasks[0].id, title: '调查', roleId: 'role-builtin-investigator' }, { key: 'b', title: '补充', roleId: 'role-builtin-investigator' }],
  }, { observationThreshold: 1 })
  const sPromptId = sup.collaborationView(sc.id).observation.prompt.id
  const sTwo = await sup.proposePlan(sc.id, {
    title: '普通修订2', changeClass: 'ordinary',
    tasks: [{ key: 'a', id: sOne.tasks[0].id, title: '调查', roleId: 'role-builtin-investigator' }, { key: 'b', title: '补充', roleId: 'role-builtin-investigator' }],
  }, { observationThreshold: 1 })
  const sView = sup.collaborationView(sc.id)
  assert.equal(sView.observation.count, 2)
  assert.equal(sView.observation.prompt.id, sPromptId)
  assert.equal(sView.observation.prompt.closedReason, 'superseded')
  assert.equal(sView.plans.find(item => item.id === sOne.id).status, 'superseded')
  assert.equal(sView.plans.find(item => item.id === sTwo.id).status, 'proposed')
  assert.equal(sView.events.filter(event => event.kind === 'plan.observation').length, 1)

  // 旧协同文件缺 observations 字段：按空回退且不改写旧数据。
  const legacyDir = await mkdtemp(join(tmpdir(), 'coord-legacy-'))
  t.after(() => rm(legacyDir, { recursive: true, force: true }))
  const legacy = JSON.parse(await readFile(join(f.dir, 'coordination.json'), 'utf8'))
  delete legacy.observations
  await writeFile(join(legacyDir, 'coordination.json'), JSON.stringify(legacy))
  const legacyStore = new CoordinationStore({ stateDir: legacyDir })
  await legacyStore.load()
  assert.equal(legacyStore.collaborationView(collab.id).observation, null)
  assert.equal(JSON.parse(await readFile(join(legacyDir, 'coordination.json'), 'utf8')).observations, undefined)
})

test('AC-COORD-OBSERVATION-01 Engine 阈值来自仓库配置，自动采纳跳过观察，已读/忽略只更新提示', async t => {
  const { engine, goalId } = await engineFixture(t, { observationThreshold: 2 })
  const collab = await engine.createCollaboration({ goalId, title: '观察集成协同' })
  const initial = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '初始计划', summary: '调查现状',
    tasks: [{ key: 'investigate', title: '调查现状', roleId: 'role-builtin-investigator',
      proposedInstance: { name: '调查员' }, requiredOutputs: ['调查结论'] }],
  })
  assert.equal(initial.autoAdopted, false)
  assert.equal(initial.observation, null)
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: initial.proposedPlan.id })
  assert.equal(adopted.currentPlan.revision, 1)
  const investigate = adopted.currentPlan.tasks[0]
  const carried = task => ({
    key: task.id, id: task.id, title: task.title, description: task.description,
    roleId: task.roleId, dependsOn: task.dependsOn ?? [],
  })
  const ordinary = extra => engine.collaborationAction(collab.id, 'plan.propose', {
    title: `补充只读调查 ${extra}`, summary: `新增只读调查 ${extra}`, rationale: '只读补充',
    tasks: [...adopted.currentPlan.tasks.map(carried), {
      key: `extra${extra}`, title: `补充风险调查 ${extra}`, roleId: 'role-builtin-investigator',
      dependsOn: [investigate.id], proposedInstance: { name: `补充调查员${extra}` }, requiredOutputs: ['风险清单'],
    }],
  })
  const one = await ordinary(1)
  assert.equal(one.autoAdopted, false)
  assert.equal(one.proposedPlan.changeClass, 'ordinary')
  assert.equal(one.observation.count, 1)
  assert.equal(one.observation.threshold, 2)
  assert.equal(one.observation.status, 'observing')
  assert.equal(one.observation.prompt, null)
  assert.equal(one.events.filter(event => event.kind === 'plan.observation').length, 0)
  assert.equal(one.currentPlan.revision, 1, '未达阈值计划仍待采纳')
  assert.deepEqual(one.policy.autoAdopt, [])

  const two = await ordinary(2)
  assert.equal(two.autoAdopted, false)
  assert.equal(two.observation.count, 2)
  assert.equal(two.observation.threshold, 2)
  assert.equal(two.observation.status, 'prompted')
  assert.equal(two.observation.prompt.status, 'prompted')
  assert.equal(two.observation.planId, two.proposedPlan.id)
  assert.ok(two.observation.diff.addedTasks.some(task => task.title === '补充风险调查 2'))
  assert.ok(two.observation.impact.addedTasks.some(task => task.title === '补充风险调查 2'))
  assert.equal(two.events.filter(event => event.kind === 'plan.observation').length, 1)
  assert.equal(two.plans.find(plan => plan.id === two.proposedPlan.id).status, 'proposed')
  assert.equal(two.currentPlan.revision, 1, '提示不构成授权，不自动采纳')
  assert.deepEqual(two.policy.autoAdopt, [])
  const promptId = two.observation.prompt.id

  const read = await engine.collaborationAction(collab.id, 'observation.read', { promptId })
  assert.equal(read.observation.prompt.status, 'read')
  assert.ok(read.observation.prompt.readAt)
  assert.equal(read.observation.count, 2)
  assert.equal(read.proposedPlans[0].id, two.proposedPlan.id)
  assert.equal(read.proposedPlans[0].status, 'proposed')
  assert.equal(read.currentPlan.revision, 1)
  assert.deepEqual(read.policy.autoAdopt, [])
  assert.equal(read.events.filter(event => event.kind === 'plan.observation').length, 1)
  const readAgain = await engine.collaborationAction(collab.id, 'observation.read', { promptId })
  assert.equal(readAgain.observation.prompt.readAt, read.observation.prompt.readAt, '重复已读幂等且不重复提示')
  const ignored = await engine.collaborationAction(collab.id, 'observation.ignore', { promptId })
  assert.equal(ignored.observation.prompt.status, 'ignored')
  assert.ok(ignored.observation.prompt.ignoredAt)
  assert.equal(ignored.proposedPlans[0].status, 'proposed')
  assert.equal(ignored.currentPlan.revision, 1)
  assert.deepEqual(ignored.policy.autoAdopt, [])
  assert.equal(ignored.events.filter(event => event.kind === 'plan.observation').length, 1)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'observation.read', { promptId: 'OP-UNKNOWN' }),
    error => error.i18n?.code === 'coordination.observation-unknown')

  // 显式授权自动采用后绕开观察计数与提示。
  await engine.collaborationAction(collab.id, 'policy.set', { autoAdopt: ['ordinary'] })
  const auto = await ordinary(3)
  assert.equal(auto.autoAdopted, true)
  assert.equal(auto.observation.count, 2, '自动采纳不增加轮次')
  assert.equal(auto.observation.prompt.id, promptId)
  assert.equal(auto.events.filter(event => event.kind === 'plan.observation').length, 1)
  assert.equal(auto.observation.prompt.closedReason, 'superseded')
  assert.equal(auto.currentPlan.tasks.length, 2, '既有采纳/自动采用流程不回退')
})

test('AC-COORD-OBSERVATION-01 默认阈值与旧协同视图兼容', () => {
  assert.equal(DEFAULT_OBSERVATION_THRESHOLD, 3)
  const view = observationView(null, { threshold: 3 })
  assert.equal(view, null)
})

async function targetedFixture(t) {
  const fixture = await engineFixture(t)
  const { engine, goalId } = fixture
  const collab = await engine.createCollaboration({ goalId, title: '定向消息协同', objective: '验证定向投递与恢复' })
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '定向计划', tasks: [
      { key: 'a', title: '实现定向消息', roleId: 'role-builtin-investigator', proposedInstance: { name: '调查员甲' } },
      { key: 'b', title: '复核定向消息', roleId: 'role-builtin-investigator', proposedInstance: { name: '调查员乙' } },
    ],
  })
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  const [taskA, taskB] = adopted.currentPlan.tasks
  const otherGoalId = await newGoal(engine, '另一个目标')
  const otherCollab = await engine.createCollaboration({ goalId: otherGoalId, title: '另一个协同' })
  const otherProposed = await engine.collaborationAction(otherCollab.id, 'plan.propose', {
    title: '外来计划', tasks: [{ key: 'x', title: '外来任务', roleId: 'role-builtin-investigator',
      proposedInstance: { name: '外来调查员' } }],
  })
  const otherAdopted = await engine.collaborationAction(otherCollab.id, 'plan.adopt', { planId: otherProposed.proposedPlan.id })
  return { ...fixture, collab: adopted, taskA, taskB, sender: taskA.instanceId, receiver: taskB.instanceId,
    otherInstance: otherAdopted.currentPlan.tasks[0].instanceId, otherCollab }
}

test('AC-TARGETED-MESSAGE-01 定向消息契约：同协同有效实例投递、字段/快照、拒绝留痕、接收者分态与查询', async t => {
  const f = await targetedFixture(t)
  const { engine, collab, taskA, sender, receiver, otherInstance } = f
  const sameGoalOther = await engine.roles.createInstance({
    roleId: 'role-builtin-investigator', goalId: f.goalId, collaborationId: f.otherCollab.id, name: '同目标他协同实例',
  }).then(instance => instance.id)
  const sent = await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: sender, toInstanceId: receiver, taskId: taskA.id, kind: 'question',
    expectedAction: '实现定向投递并回传证据', evidenceRefs: ['artifact:design.md', 'ticket:tkt_1'],
    body: '请按契约实现定向消息', clientId: 'target-01',
  })
  const msg = sent.messages.find(item => item.clientId === 'target-01')
  assert.ok(msg, 'targeted message stored')
  assert.equal(msg.toInstanceId, receiver)
  assert.equal(msg.taskId, taskA.id)
  assert.equal(msg.expectedAction, '实现定向投递并回传证据')
  assert.deepEqual(msg.evidenceRefs, ['artifact:design.md', 'ticket:tkt_1'])
  assert.equal(msg.snapshot.seq, msg.seq)
  assert.equal(msg.snapshot.planRevision, 1)
  assert.equal(msg.snapshot.taskSnapshot.id, taskA.id)
  assert.equal(msg.snapshot.taskSnapshot.title, '实现定向消息')
  const receipt = msg.receipts.find(item => item.instanceId === receiver)
  assert.ok(receipt, 'receiver receipt recorded')
  assert.equal(receipt.deliveryStatus, 'delivered')
  assert.equal(receipt.deliveredAt, msg.at)
  assert.equal(receipt.readAt, null)
  assert.equal(receipt.repliedAt, null)
  assert.equal(receipt.resolvedAt, null)

  const sentView = await engine.collaborationAction(collab.id, 'message.list', { instanceId: sender, direction: 'sent' })
  assert.ok(sentView.messages.some(item => item.id === msg.id))
  const receivedView = await engine.collaborationAction(collab.id, 'message.list', { instanceId: receiver, direction: 'received' })
  assert.ok(receivedView.messages.some(item => item.id === msg.id))
  const otherView = await engine.collaborationAction(collab.id, 'message.list', { instanceId: sender, direction: 'received' })
  assert.equal(otherView.messages.some(item => item.id === msg.id), false)

  const rejected = [
    { payload: { fromInstanceId: sender, toInstanceId: '', kind: 'question', body: '缺少接收者 secret-body-1' }, code: 'coordination.message-recipient-required' },
    { payload: { fromInstanceId: sender, toInstanceId: 'A-999999', kind: 'question', body: '未知接收者 secret-body-2' }, code: 'roles.instance-unknown' },
    { payload: { fromInstanceId: sender, toInstanceId: otherInstance, kind: 'question', body: '跨目标接收者 secret-body-3' }, code: 'coordination.assignee-scope-mismatch' },
    { payload: { fromInstanceId: otherInstance, toInstanceId: receiver, kind: 'question', body: '跨目标发送者 secret-body-4' }, code: 'coordination.assignee-scope-mismatch' },
    { payload: { fromInstanceId: sender, toInstanceId: sameGoalOther, kind: 'question', body: '跨协同接收者 secret-body-5，同目标不同协同' }, code: 'coordination.message-member-outside-collaboration' },
    { payload: { fromInstanceId: sameGoalOther, toInstanceId: receiver, kind: 'question', body: '跨协同发送者 secret-body-6，同目标不同协同' }, code: 'coordination.message-member-outside-collaboration' },
    { payload: { fromInstanceId: sameGoalOther, toInstanceId: sameGoalOther, kind: 'question', body: '跨协同双向 secret-body-7' }, code: 'coordination.message-member-outside-collaboration' },
  ]
  for (const item of rejected) {
    await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', item.payload),
      error => error.i18n?.code === item.code)
  }
  const afterReject = engine.coordinationDetail(collab.id)
  const traces = afterReject.events.filter(event => event.kind === 'member.message-rejected')
  assert.equal(traces.length, rejected.length)
  assert.deepEqual(traces.map(event => event.payload.reasonCode ?? event.payload.code).sort(),
    rejected.map(item => item.code).sort())
  const serialized = JSON.stringify(traces)
  assert.equal(/secret-body/.test(serialized), false, 'rejection trace must not leak message body')

  const read = await engine.collaborationAction(collab.id, 'message.read', { messageId: msg.id, instanceId: receiver })
  const readReceipt = read.messages.find(item => item.id === msg.id).receipts.find(item => item.instanceId === receiver)
  assert.ok(readReceipt.readAt)
  assert.equal(readReceipt.deliveredAt, receipt.deliveredAt)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.read', { messageId: msg.id, instanceId: sender }),
    error => error.i18n?.code === 'coordination.message-reader-mismatch')
  // 未提供身份或发送方身份不能推进接收者回执为 resolved。
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.resolve', { messageId: msg.id, resolutionNote: '缺少身份的解决' }),
    error => error.i18n?.code === 'coordination.message-reader-mismatch')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.resolve', { messageId: msg.id, instanceId: sender, resolutionNote: '发送方越权解决' }),
    error => error.i18n?.code === 'coordination.message-reader-mismatch')
  const notYetResolved = engine.coordinationDetail(collab.id).messages.find(item => item.id === msg.id)
  assert.equal(notYetResolved.status, 'open')
  const untouchedReceipt = notYetResolved.receipts.find(item => item.instanceId === receiver)
  assert.equal(untouchedReceipt.resolvedAt, null)
  assert.equal(untouchedReceipt.status, 'read')
  const resolved = await engine.collaborationAction(collab.id, 'message.resolve', { messageId: msg.id, resolutionNote: '已处理', instanceId: receiver })
  const resolvedReceipt = resolved.messages.find(item => item.id === msg.id).receipts.find(item => item.instanceId === receiver)
  assert.ok(resolvedReceipt.resolvedAt)
  assert.equal(resolved.messages.find(item => item.id === msg.id).status, 'resolved')
  const reread = await engine.collaborationAction(collab.id, 'message.read', { messageId: msg.id, instanceId: receiver })
  const finalMsg = reread.messages.find(item => item.id === msg.id)
  assert.equal(finalMsg.status, 'resolved')
  assert.equal(finalMsg.receipts.find(item => item.instanceId === receiver).resolvedAt, resolvedReceipt.resolvedAt)
})

test('AC-TARGETED-MESSAGE-02 乱序去重、缺失区间补读、投递失败重试幂等与回应证据更新原状态', async t => {
  const f = await targetedFixture(t)
  const { engine, collab, taskA, sender, receiver } = f
  // 乱序与重复：通过台账人为乱序（模拟补读/重放到达），视图必须按 seq 升序去重。
  await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: sender, toInstanceId: receiver, taskId: taskA.id, kind: 'question',
    expectedAction: '确认基准', evidenceRefs: ['artifact:a.md'], body: '第一条定向消息', clientId: 'order-1',
  })
  const replay = await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: sender, toInstanceId: receiver, taskId: taskA.id, kind: 'question',
    expectedAction: '确认基准', evidenceRefs: ['artifact:a.md'], body: '第一条定向消息', clientId: 'order-1',
  })
  const replayMsg = replay.messages.find(item => item.clientId === 'order-1')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: sender, toInstanceId: receiver, taskId: taskA.id, kind: 'question',
    expectedAction: '确认基准', evidenceRefs: ['artifact:a.md'], body: '同 clientId 不同载荷', clientId: 'order-1',
  }), error => error.i18n?.code === 'coordination.message-client-conflict')
  await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: sender, toInstanceId: receiver, taskId: taskA.id, kind: 'note',
    body: '第二条定向消息', clientId: 'order-2',
  })
  const raw = engine.coordination.state.messages
  raw.reverse()
  const view = engine.coordination.collaborationView(collab.id)
  const seqs = view.messages.map(item => item.seq)
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b))
  assert.equal(new Set(view.messages.map(item => item.seq)).size, view.messages.length)
  assert.equal(view.messages.filter(item => item.clientId === 'order-1').length, 1)

  // 缺失区间补读：故意移除中间 seq 对应消息，按区间返回稳定排序且不重复已有消息。
  const second = raw.find(item => item.clientId === 'order-2')
  const first = raw.find(item => item.clientId === 'order-1')
  raw.splice(raw.indexOf(second), 1)
  const backfill = await engine.collaborationAction(collab.id, 'message.backfill', { fromSeq: first.seq, toSeq: second.seq })
  assert.equal(backfill.backfill.messages.length, 1)
  assert.equal(backfill.backfill.messages[0].id, first.id)
  assert.deepEqual(backfill.backfill.missingRanges, [[second.seq, second.seq]])
  raw.push(second)

  // 回应：来源需为接收者，必须带证据与期望动作结果；原消息回复/解决分态与链接保留。
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: sender, kind: 'answer', replyTo: first.id, body: '发送方不能代替接收者回应',
    evidenceRefs: ['artifact:r.md'], actionResult: 'done',
  }), error => error.i18n?.code === 'coordination.message-reply-target-mismatch')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: receiver, kind: 'answer', replyTo: first.id, body: '缺少证据', actionResult: 'done',
  }), error => error.i18n?.code === 'coordination.message-reply-evidence-required')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: receiver, kind: 'answer', replyTo: first.id, body: '缺少结果', evidenceRefs: ['artifact:r.md'],
  }), error => error.i18n?.code === 'coordination.message-reply-result-required')
  const replied = await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: receiver, kind: 'answer', replyTo: first.id, body: '已完成并附证据',
    evidenceRefs: ['artifact:reply.md'], actionResult: 'completed', resolved: false,
  })
  const reply = replied.messages.at(-1)
  assert.equal(reply.replyTo, first.id)
  assert.deepEqual(reply.evidenceRefs, ['artifact:reply.md'])
  assert.equal(reply.actionResult, 'completed')
  const origAfterReply = replied.messages.find(item => item.id === first.id)
  assert.equal(origAfterReply.status, 'replied')
  assert.ok(origAfterReply.receipts.find(item => item.instanceId === receiver).repliedAt)
  assert.equal(origAfterReply.receipts.find(item => item.instanceId === receiver).resolvedAt, null)
  assert.ok(origAfterReply.replyIds.includes(reply.id))
  const replyResolved = await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: receiver, kind: 'answer', replyTo: first.id, body: '补充说明并解决',
    evidenceRefs: ['artifact:reply2.md'], actionResult: { ok: true }, resolved: true,
  })
  const origResolved = replyResolved.messages.find(item => item.id === first.id)
  assert.equal(origResolved.status, 'resolved')
  const rr = origResolved.receipts.find(item => item.instanceId === receiver)
  assert.ok(rr.repliedAt && rr.resolvedAt)
  assert.ok(origResolved.replyIds.includes(replyResolved.messages.at(-1).id))

  // 投递失败：接收实例不可用时记录失败与可重试，修复后重试幂等；重复重试不新增事件/消息。
  const receiverInst = engine.roles.allInstances().find(item => item.id === receiver)
  const originalStatus = receiverInst.status
  receiverInst.status = 'needs-reassignment'
  const failedSend = await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: sender, toInstanceId: receiver, taskId: taskA.id, kind: 'note', body: '投递失败待重试', clientId: 'fail-1',
  })
  const failedMsg = failedSend.messages.find(item => item.clientId === 'fail-1')
  const failedReceipt = failedMsg.receipts.find(item => item.instanceId === receiver)
  assert.equal(failedReceipt.deliveryStatus, 'failed')
  assert.equal(failedReceipt.deliveredAt, null)
  assert.ok(failedReceipt.lastDeliveryError)
  assert.equal(failedReceipt.retryable, true)
  receiverInst.status = originalStatus
  // 缺少接收实例身份的补投不能默认成接收者；身份不符/跨协同也不得推进为已投递。
  const attemptsBeforeIdentityChecks = failedReceipt.deliveryAttempts
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.retry', { messageId: failedMsg.id }),
    error => error.i18n?.code === 'coordination.message-reader-mismatch')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.retry', { messageId: failedMsg.id, instanceId: sender }),
    error => error.i18n?.code === 'coordination.message-reader-mismatch')
  const stillFailed = engine.coordinationDetail(collab.id).messages.find(item => item.id === failedMsg.id)
    .receipts.find(item => item.instanceId === receiver)
  assert.equal(stillFailed.deliveryStatus, 'failed')
  assert.equal(stillFailed.deliveredAt, null)
  assert.equal(stillFailed.deliveryAttempts, attemptsBeforeIdentityChecks)
  const originalScope = { ...receiverInst.scope }
  receiverInst.scope = { ...receiverInst.scope, collaborationId: f.otherCollab.id }
  const crossCollabRetry = await engine.collaborationAction(collab.id, 'message.retry', { messageId: failedMsg.id, instanceId: receiver })
  const crossCollabReceipt = crossCollabRetry.messages.find(item => item.id === failedMsg.id).receipts.find(item => item.instanceId === receiver)
  assert.equal(crossCollabReceipt.deliveryStatus, 'failed')
  assert.equal(crossCollabReceipt.lastDeliveryError, 'collaboration-mismatch')
  assert.equal(crossCollabReceipt.deliveredAt, null)
  receiverInst.scope = originalScope
  const eventsBeforeRetry = engine.coordination.state.events.filter(event => event.collaborationId === collab.id).length
  const retried = await engine.collaborationAction(collab.id, 'message.retry', { messageId: failedMsg.id, instanceId: receiver })
  const retryReceipt = retried.messages.find(item => item.id === failedMsg.id).receipts.find(item => item.instanceId === receiver)
  assert.equal(retryReceipt.deliveryStatus, 'delivered')
  assert.ok(retryReceipt.deliveredAt)
  assert.equal(retryReceipt.retryable, false)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.retry', { messageId: failedMsg.id, instanceId: sender }),
    error => error.i18n?.code === 'coordination.message-reader-mismatch')
  const eventsAfterFirstRetry = engine.coordination.state.events.filter(event => event.collaborationId === collab.id).length
  const retriedAgain = await engine.collaborationAction(collab.id, 'message.retry', { messageId: failedMsg.id, instanceId: receiver })
  const retryAgainReceipt = retriedAgain.messages.find(item => item.id === failedMsg.id).receipts.find(item => item.instanceId === receiver)
  assert.equal(retryAgainReceipt.deliveredAt, retryReceipt.deliveredAt)
  assert.equal(engine.coordination.state.events.filter(event => event.collaborationId === collab.id).length, eventsAfterFirstRetry)
  assert.equal(retryAgainReceipt.deliveryAttempts, retryReceipt.deliveryAttempts)
  assert.ok(eventsAfterFirstRetry >= eventsBeforeRetry)
})

test('协同 target 守卫以当前契约 target 为准：当前 target 生效，旧 target 409 归档', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'coord-target-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let contractTarget = 'abc1234'
  const store = new CoordinationStore({ stateDir: dir, targetOfGoal: () => contractTarget })
  await store.load()
  const actor = { kind: 'human', id: 'u1', source: 'panel' }
  const collab = await store.createCollaboration({ goalId: 'G-000001', title: '目标版本协同' })
  const planA = await store.proposePlan(collab.id, {
    title: '候选 A 计划', tasks: [{ key: 'a', title: '实现 A', roleId: 'role-builtin-investigator' }],
  })
  const adopted = await store.decidePlan(collab.id, {
    planId: planA.id, revision: planA.revision, action: 'adopt', requestId: 'adopt-current-target',
    target: 'abc1234', actor,
  })
  assert.equal(adopted.ok, true, 'current contract target is accepted, goalId is not the target')
  const planB = await store.proposePlan(collab.id, {
    title: '候选 B 计划', changeClass: 'ordinary',
    tasks: [{ key: 'a', id: planA.tasks[0].id, title: '实现 B', roleId: 'role-builtin-investigator' }],
  })
  contractTarget = 'def5678'
  const lateDecision = await store.decidePlan(collab.id, {
    planId: planB.id, revision: planB.revision, action: 'reject', reason: '旧目标版本决定',
    requestId: 'old-target-decision', target: 'abc1234', actor,
  })
  assert.equal(lateDecision.ok, false)
  assert.equal(lateDecision.status, 409)
  assert.equal(lateDecision.code, 'coordination.plan-stale-target')
  assert.equal(store.collaborationView(collab.id).plans.find(plan => plan.id === planB.id).status, 'proposed')
  const decisionRows = await store.staleArchive.list({ scope: 'coordination', goalId: 'G-000001', requestId: 'old-target-decision' })
  assert.equal(decisionRows.length, 1)
  assert.equal(decisionRows[0].target, 'abc1234')
  assert.equal(decisionRows[0].version.target, 'abc1234')
  assert.equal(decisionRows[0].currentVersion.target, 'def5678')
  assert.equal(decisionRows[0].reasonCode, 'contract-changed')
  const applied = await store.decidePlan(collab.id, {
    planId: planB.id, revision: planB.revision, action: 'revise', reason: '当前目标版本修改',
    requestId: 'current-target-decision', target: 'def5678', actor,
  })
  assert.equal(applied.ok, true)
  assert.equal(store.collaborationView(collab.id).plans.find(plan => plan.id === planB.id).status, 'revision-requested')

  const oldMessage = await store.addMessage(collab.id, {
    kind: 'observation', body: '旧目标版本消息', clientId: 'old-target-message', target: 'abc1234',
  }, { actor: { kind: 'instance', id: 'I-1' } })
  assert.equal(oldMessage.stale, true)
  assert.equal(oldMessage.status, 409)
  assert.equal(oldMessage.reasonCode, 'contract-changed')
  const messageRows = await store.staleArchive.list({ scope: 'coordination', goalId: 'G-000001' })
  const messageEntry = messageRows.find(entry => entry.messageId === 'old-target-message')
  assert.ok(messageEntry)
  assert.equal(messageEntry.target, 'abc1234')
  assert.equal(messageEntry.version.target, 'abc1234')
  assert.equal(messageEntry.currentVersion.target, 'def5678')
  assert.equal(messageEntry.reasonCode, 'contract-changed')
  assert.equal(store.collaborationView(collab.id).messages.some(message => message.clientId === 'old-target-message'), false)
  const currentMessage = await store.addMessage(collab.id, {
    kind: 'observation', body: '当前目标版本消息', clientId: 'current-target-message', target: 'def5678',
  }, { actor: { kind: 'instance', id: 'I-1' } })
  assert.ok(currentMessage.id)
  assert.equal(store.collaborationView(collab.id).messages.some(message => message.clientId === 'current-target-message'), true)

  await store.decidePlan(collab.id, {
    planId: planB.id, revision: planB.revision, action: 'reject', reason: '旧目标版本决定',
    requestId: 'old-target-decision', target: 'abc1234', actor,
  })
  assert.equal((await store.staleArchive.list({ scope: 'coordination', goalId: 'G-000001', requestId: 'old-target-decision' })).length, 1)
  await store.addMessage(collab.id, {
    kind: 'observation', body: '旧目标版本消息', clientId: 'old-target-message', target: 'abc1234',
  }, { actor: { kind: 'instance', id: 'I-1' } })
  assert.equal((await store.staleArchive.list({ scope: 'coordination', goalId: 'G-000001' }))
    .filter(entry => entry.messageId === 'old-target-message').length, 1)
})

test('AC-ROLE-LIFECYCLE-01 协调者生成岗位草案随计划采纳发布并记录来源与消耗；拒绝后零发布零实例零执行；幂等复用与失败清理', async t => {
  const writerContent = {
    name: '结论文档岗', summary: '整理并撰写结论文档', workType: 'implementation',
    responsibilities: '汇总任务证据并撰写结论文档。', prompt: '按证据写结论。', backend: 'dsh',
  }
  const runWorker = async () => ({
    sessionId: 'worker-coord-role', timedOut: false, toolCalls: [],
    usage: { input_tokens: 60, output_tokens: 30, total_tokens: 90 },
    text: JSON.stringify({
      action: 'plan', title: '生成文档岗计划', summary: '按需生成文档岗', rationale: '缺少文档岗位',
      newRoles: [{ key: 'writer', content: writerContent, reason: '缺少结论文档岗位' }],
      tasks: [{ key: 't1', title: '写结论文档', roleKey: 'writer',
        proposedInstance: { name: '文档员' }, requiredOutputs: ['结论文档'] }],
    }),
  })
  const { engine, goalId } = await engineFixture(t, { deps: { runWorker } })
  const collab = await engine.createCollaboration({ goalId, title: '岗位生命周期', objective: '按需生成岗位' })
  const detail = await engine.collaborationAction(collab.id, 'coordinator.run', { reason: '初始计划' })
  assert.equal(detail.coordinatorRun.status, 'succeeded')
  const plan = detail.proposedPlans.find(item => item.id === detail.coordinatorRun.planId)
  assert.ok(plan)
  assert.equal(plan.newRoles.length, 1)
  const entry = plan.newRoles[0]
  assert.equal(entry.reused, false)
  assert.equal(entry.provenance.source, 'coordination')
  assert.equal(entry.provenance.collaborationId, collab.id)
  assert.equal(entry.provenance.coordinatorInstanceId, detail.coordinator.id)
  assert.equal(entry.provenance.coordinatorRunId, detail.coordinatorRun.runId)
  assert.match(entry.provenance.reason, /缺少结论文档岗位/)
  assert.equal(entry.provenance.usage.total_tokens, 90)
  assert.equal(entry.billing.status, 'pending')
  const draft = engine.roles.roleDetail(entry.roleId)
  assert.equal(draft.status, 'draft')
  assert.equal(draft.provenance.coordinatorRunId, detail.coordinatorRun.runId)
  assert.equal(draft.provenance.usage.status, 'reported')
  assert.equal(draft.provenance.usage.total_tokens, 90)
  assert.equal(draft.billing.status, 'pending')
  assert.equal(engine.roles.rolesView().limits.customEnabled, 0)
  assert.equal(engine.roles.allInstances().some(instance => instance.roleId === entry.roleId), false)
  assert.equal(engine.roles.allInstances().filter(instance => instance.scope?.collaborationId === collab.id).length, 1)

  // 拒绝：只落决定，不发布、不建实例/任务/Run、不确认计费；草案保持 draft 可复用。
  const rejected = await engine.collaborationAction(collab.id, 'plan.reject', { planId: plan.id, reason: '不需要新岗' })
  const rejectedPlan = rejected.plans.find(item => item.id === plan.id)
  assert.equal(rejectedPlan.status, 'rejected')
  const afterReject = engine.roles.roleDetail(entry.roleId)
  assert.equal(afterReject.status, 'draft')
  assert.equal(afterReject.billing.status, 'pending')
  assert.equal(afterReject.provenance.coordinatorRunId, detail.coordinatorRun.runId)
  assert.equal(engine.roles.rolesView().roles.filter(role => role.source !== 'builtin' && role.status === 'active').length, 0)
  assert.equal(engine.roles.allInstances().filter(instance => instance.roleId === entry.roleId).length, 0)
  assert.equal(engine.roles.instanceDetail(detail.coordinator.id).tasks.some(task => task.title === '写结论文档'), false)

  // 复用既有草案：同内容重复提案不新建岗位、不重复计额度；采纳后发布 v1 并确认计费一次。
  const limitsBefore = engine.roles.rolesView().limits
  const reusedPlan = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '复用草案计划', summary: '复用已生成草案', rationale: '内容相同',
    newRoles: [{ key: 'writer', content: writerContent, reason: '复用草案' }],
    tasks: [{ key: 't1', title: '写结论文档', roleKey: 'writer', proposedInstance: { name: '文档员' } }],
  })
  assert.equal(reusedPlan.proposedPlan.newRoles[0].roleId, entry.roleId)
  assert.equal(reusedPlan.proposedPlan.newRoles[0].reused, true)
  const limitsAfter = engine.roles.rolesView().limits
  assert.equal(limitsAfter.totalCustom, limitsBefore.totalCustom)
  assert.equal(limitsAfter.customDraft, limitsBefore.customDraft)
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: reusedPlan.proposedPlan.id })
  assert.equal(adopted.status, 'active')
  const published = engine.roles.roleDetail(entry.roleId)
  assert.equal(published.status, 'active')
  assert.equal(published.currentVersion, 1)
  assert.equal(published.provenance.coordinatorRunId, detail.coordinatorRun.runId)
  assert.equal(published.billing.status, 'confirmed')
  assert.equal(published.billing.planId, reusedPlan.proposedPlan.id)
  assert.ok(published.billing.confirmedAt)
  assert.equal(published.billing.usage.total_tokens, 90)
  const confirmedAt = published.billing.confirmedAt
  const adoptedTask = adopted.currentPlan.tasks[0]
  assert.equal(adoptedTask.instanceId !== undefined, true)
  assert.equal(engine.roles.instanceDetail(adoptedTask.instanceId).roleVersion, 1)
  await engine.roles.confirmRoleBilling(entry.roleId, { collaborationId: collab.id, planId: reusedPlan.proposedPlan.id }, { actor: engine.goalActor() })
  assert.equal(engine.roles.roleDetail(entry.roleId).billing.confirmedAt, confirmedAt)

  // 重复内容命中已启用岗位：复用不新增岗位。
  const againPlan = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '重复内容计划', summary: '再次复用', rationale: '岗位已启用',
    newRoles: [{ key: 'writer', content: writerContent, reason: '重复内容' }],
    tasks: [{ key: 't1', title: '再写结论文档', roleKey: 'writer', proposedInstance: { name: '文档员' } }],
  })
  assert.equal(againPlan.proposedPlan.newRoles[0].roleId, entry.roleId)
  assert.equal(againPlan.proposedPlan.newRoles[0].reused, true)
  assert.equal(engine.roles.rolesView().roles.filter(role => role.name === writerContent.name).length, 1)
  await engine.collaborationAction(collab.id, 'plan.reject', { planId: againPlan.proposedPlan.id, reason: '清理' })

  // 重复请求幂等：同 requestId 同摘要返回既有计划；同 requestId 不同摘要 409。
  const roleCountBefore = engine.roles.rolesView().roles.length
  const idemPayload = {
    requestId: 'req-role-idem', title: '幂等计划', summary: '幂等测试', rationale: '只应落一份',
    newRoles: [{ key: 'qa', content: { ...writerContent, name: '幂等测试岗', responsibilities: '另一份职责' }, reason: '新岗' }],
    tasks: [{ key: 't1', title: '测试', roleKey: 'qa', proposedInstance: { name: '测试员' } }],
  }
  const firstPropose = await engine.collaborationAction(collab.id, 'plan.propose', idemPayload)
  assert.equal(firstPropose.proposedPlan.proposalRequestId, 'req-role-idem')
  const rolesAfterFirst = engine.roles.rolesView().roles.length
  assert.equal(rolesAfterFirst, roleCountBefore + 1)
  const plansAfterFirst = engine.coordination.collaborationView(collab.id).plans.length
  const replay = await engine.collaborationAction(collab.id, 'plan.propose', idemPayload)
  assert.equal(replay.proposedPlan.id, firstPropose.proposedPlan.id)
  assert.equal(engine.roles.rolesView().roles.length, rolesAfterFirst)
  assert.equal(engine.coordination.collaborationView(collab.id).plans.length, plansAfterFirst)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'plan.propose', {
    ...idemPayload, title: '幂等计划改标题',
  }), error => error.i18n?.code === 'coordination.request-conflict')
  assert.equal(engine.roles.rolesView().roles.length, rolesAfterFirst)
  await engine.collaborationAction(collab.id, 'plan.reject', { planId: firstPropose.proposedPlan.id, reason: '清理' })

  // 提案落盘前失败清理本次新建草案，不留脏岗位。
  const beforeFail = engine.roles.rolesView().limits
  await assert.rejects(() => engine.collaborationAction(collab.id, 'plan.propose', {
    title: '失败清理计划', summary: '第二项岗位非法', rationale: '验证清理',
    newRoles: [
      { key: 'ok', content: { ...writerContent, name: '待清理草案岗', responsibilities: '待清理职责' }, reason: '新建' },
      { key: 'bad', content: { name: '', summary: '' }, reason: '非法' },
    ],
    tasks: [{ key: 't1', title: '任务', roleKey: 'ok', proposedInstance: { name: '成员' } }],
  }))
  const afterFail = engine.roles.rolesView()
  assert.equal(afterFail.roles.some(role => role.name === '待清理草案岗'), false)
  assert.equal(afterFail.limits.totalCustom, beforeFail.totalCustom)
  assert.equal(afterFail.limits.customDraft, beforeFail.customDraft)
})

test('AC-ROLE-LIFECYCLE-02 引擎层影响预览、版本冻结不自动升级、停用/移除后历史回查与显式替换', async t => {
  const { engine, goalId } = await engineFixture(t)
  const role = await engine.createRole({ content: devContent({ name: '引擎在用岗' }) })
  const alt = await engine.createRole({ content: devContent({ name: '引擎替代岗', responsibilities: '替代实现职责' }) })
  const collab = await engine.createCollaboration({ goalId, title: '在用影响', objective: '影响与冻结' })
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '初始计划', summary: '两任务', rationale: '产生在飞与等待任务',
    tasks: [
      { key: 'a', title: '在飞实现', roleId: role.id, proposedInstance: { name: '开发员' } },
      { key: 'b', title: '等待复核', roleId: role.id, dependsOn: ['a'], proposedInstance: { name: '等待成员' } },
    ],
  })
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  const taskA = adopted.currentPlan.tasks.find(task => task.title === '在飞实现')
  const taskB = adopted.currentPlan.tasks.find(task => task.title === '等待复核')
  assert.equal(taskA.status, 'ready')
  assert.equal(taskB.status, 'waiting')
  const instanceId = taskA.instanceId
  const instance = engine.roles.instanceDetail(instanceId)
  assert.equal(instance.roleVersion, 1)
  const briefBefore = JSON.stringify(instance.effectiveBrief)

  const impact = engine.roleImpact(role.id, 'disable')
  assert.equal(impact.tasks.length >= 2, true)
  assert.equal(impact.tasks.some(task => task.instanceId === instanceId && task.title === '在飞实现' && task.status === 'ready'), true)
  assert.equal(impact.tasks.some(task => task.status === 'waiting' && task.title === '等待复核'), true)
  assert.equal(impact.alternatives.some(item => item.id === alt.id), true)
  assert.equal(impact.counts.inFlightTasks >= 1, true)
  assert.equal(impact.counts.waitingTasks >= 1, true)

  const preview = await engine.previewRoleVersion(role.id, {
    baseVersion: 1, content: devContent({ name: '引擎在用岗', responsibilities: '新版本职责' }),
  })
  assert.equal(preview.impact.tasks.length >= 2, true)
  assert.equal(preview.freeze.autoUpgrade, false)
  assert.equal(preview.freeze.currentVersion, 1)
  assert.equal(preview.freeze.nextVersion, 2)
  assert.equal(preview.freeze.instances.some(item => item.id === instanceId && item.roleVersion === 1), true)

  // 发布新版本：旧实例 roleVersion / effectiveBrief 与历史任务不变，仅显式替换才迁移。
  await engine.roles.publishRoleVersion(role.id, {
    expectedVersion: 1, content: devContent({ name: '引擎在用岗', responsibilities: '新版本职责' }),
  }, { actor: engine.goalActor() })
  assert.equal(engine.roles.roleDetail(role.id).versions.length, 2)
  const frozen = engine.roles.instanceDetail(instanceId)
  assert.equal(frozen.roleVersion, 1)
  assert.equal(JSON.stringify(frozen.effectiveBrief), briefBefore)
  assert.equal(engine.roles.instanceDetail(instanceId).tasks.some(task => task.title === '在飞实现'), true)

  // 停用：影响确认带 expectedVersion；旧实例与历史仍可读，新任务/新实例/派发被拒。
  await assert.rejects(() => engine.disableRole(role.id, { confirm: true, expectedVersion: 1 }),
    error => error.i18n?.code === 'roles.version-conflict')
  const disabled = await engine.disableRole(role.id, { confirm: true, expectedVersion: 2 })
  assert.equal(disabled.status, 'disabled')
  assert.equal(engine.roles.roleDetail(role.id).versions.length, 2)
  assert.equal(engine.roles.instanceDetail(instanceId).roleVersion, 1)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'task.dispatch', { taskId: taskA.id }),
    error => error.i18n?.code === 'roles.role-disabled')
  await assert.rejects(() => engine.roles.instanceAction(instanceId, 'task.add', { title: '停用后任务' }, { actor: engine.goalActor() }),
    error => error.i18n?.code === 'roles.role-disabled')
  await assert.rejects(() => engine.createInstance({ roleId: role.id, goalId, name: '停用后实例' }),
    error => error.i18n?.code === 'roles.role-disabled')
  await engine.enableRole(role.id)

  // 移除：旧实例转待改派，历史版本与实例履历可查，新派发被拒；显式替换才迁移到替代岗。
  const removed = await engine.removeRole(role.id, { confirm: true, expectedVersion: 2 })
  assert.equal(removed.role.status, 'removed')
  assert.equal(removed.role.versions.length, 2)
  assert.equal(removed.role.versions[0].content.responsibilities, '实现任务并提交验证证据。')
  assert.equal(removed.impact.tasks.length >= 2, true)
  const history = engine.roles.roleDetail(role.id)
  assert.equal(history.status, 'removed')
  assert.equal(history.currentVersion, 2)
  assert.equal(history.versions[1].content.responsibilities, '新版本职责')
  const reassigned = engine.roles.instanceDetail(instanceId)
  assert.equal(reassigned.status, 'needs-reassignment')
  assert.equal(reassigned.roleVersion, 1)
  assert.equal(reassigned.tasks.length >= 1, true)
  await assert.rejects(() => engine.collaborationAction(collab.id, 'task.dispatch', { taskId: taskA.id }),
    error => error.i18n?.code === 'roles.role-removed' || error.i18n?.code === 'roles.instance-state-invalid')
  await assert.rejects(() => engine.createInstance({ roleId: role.id, goalId, name: '移除后实例' }),
    error => error.i18n?.code === 'roles.role-removed')
  const migrated = await engine.roles.instanceAction(instanceId, 'replace', { roleId: alt.id, reason: '显式替换' },
    { actor: engine.goalActor() })
  assert.equal(migrated.instance.roleId, alt.id)
  assert.equal(migrated.instance.roleVersion, 1)
  assert.equal(migrated.handoff.toRoleId, alt.id)
  assert.equal(migrated.previous.id, instanceId)
  assert.equal(migrated.previous.roleVersion, 1)
})

test('P0-3 成员上下文包含团队任务与消息，运行结果幂等写入任务证据', async t => {
  const { engine, goalId } = await engineFixture(t)
  const collab = await engine.createCollaboration({ goalId, title: '真实协同', objective: '交付需求' })
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '调查与设计', summary: '先调查再设计', rationale: '职责分离',
    tasks: [
      { key: 'survey', title: '调查现状', roleId: 'role-builtin-investigator',
        proposedInstance: { name: '调查员' }, requiredOutputs: ['调查结论'] },
      { key: 'design', title: '设计方案', roleId: 'role-builtin-investigator', dependsOn: ['survey'],
        proposedInstance: { name: '设计员' }, requiredOutputs: ['设计结论'] },
    ],
  })
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  const survey = adopted.currentPlan.tasks.find(task => task.title === '调查现状')
  const ticket = { id: 'T-COLLAB-1', status: 'closed',
    collaboration: { collaborationId: collab.id, taskId: survey.id, instanceId: survey.instanceId,
      roleId: survey.roleId, roleVersion: survey.roleVersion },
    links: { report: { text: '调查完成：发现两处约束', artifactRef: 'artifact:reports/T-COLLAB-1.md' } } }
  const run = { id: 'run-collab-1', status: 'closed', stopReason: 'report_delivered',
    worker: { backend: 'dsh', text: '调查完成：发现两处约束' } }
  const recorded = await engine.recordCollaborationRunEvidence({ ticket, run })
  assert.deepEqual(recorded.evidenceRefs, ['ticket:T-COLLAB-1', 'artifact:reports/T-COLLAB-1.md'])
  const second = await engine.recordCollaborationRunEvidence({ ticket, run })
  assert.deepEqual(second.evidenceRefs, recorded.evidenceRefs)
  const detail = engine.coordinationDetail(collab.id)
  const task = detail.currentPlan.tasks.find(item => item.id === survey.id)
  assert.ok(task.evidenceRefs.includes('ticket:T-COLLAB-1'))
  assert.match(task.note ?? '', /运行 run-collab-1/)
  const context = engine.collaborationMemberContext(collab.id, survey.instanceId)
  assert.match(context, /调查现状/)
  assert.match(context, /\(you\)/)
  assert.match(context, /artifact:reports\/T-COLLAB-1\.md/)
  assert.match(context, /调查完成：发现两处约束/)
  const messages = detail.messages.filter(message => (message.bodyPreview ?? message.body ?? '').includes('运行 run-collab-1'))
  assert.equal(messages.length, 1, '重复记录同一运行不重复产生成员消息')
})

test('热加载时同步协同视图不发起异步读取，旧引擎刷新结果失效', async t => {
  const { Engine } = await import('./engine.js')
  const stateDir = await mkdtemp(join(tmpdir(), 'coord-reload-'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const engine = new Engine({ stateDir, log: () => {} })
  await engine.load()
  const store = engine.coordination
  store.state.collaborations.push({ id: 'c', goalId: 'g', status: 'closed' })
  store.state.conclusions.push({ collaborationId: 'c', claims: [] })
  let reads = 0
  engine.goals.evaluateEvidence = async () => {
    reads++
    await new Promise(resolve => setImmediate(resolve))
    throw new Error('goals.engine-disposed')
  }
  assert.equal(store.listViews('g')[0].conclusions.length, 1)
  const pending = store.refreshLedgers('g')
  engine.stop()
  store.listViews('g')
  await pending
  await store.refreshLedgers('g')
  assert.equal(reads, 1)
  assert.equal(store._freshLedgers, null)
})

test('local coordinator uses the parent goal as the observation target', () => {
  const { systemPrompt } = buildCoordinatorRunInput({
    collab: { id: 'C-123', parent: { helpKey: 'checkpoint' }, budget: { maxTasks: 2 } },
    goal: { id: 'G-456' },
  })
  assert.match(systemPrompt, /"target":"G-456"/)
  assert.match(systemPrompt, /"kind":"observation"/)
  assert.doesNotMatch(systemPrompt, /"target":"C-123"/)
})
