import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { workflowGuardDeliverable, evaluateRoleGuard, briefFromRoleDetail, GUARD_CODES, ticketContentDigest, ticketGuardInputsFromTicket, workflowContextDigest } from './role-guard.js'
import { builtinRoles } from './roles.js'
import { executeTicket, ticketRunInstance, workerContext, workerTask } from './executor.js'
import { WorkflowStore } from './workflow-store.js'
import { instantiateNodes, templateOf } from './workflow.js'
import { advanceWorkflow, workflowBrief } from './workflow-run.js'
import { normalizeRepos } from './repos.js'

const readonlyBrief = {
  name: '调查员', workType: 'investigation', readOnly: true,
  responsibilities: '只读调查与定位问题', norms: '不得修改代码或工作树', delivery: '只读报告', dataScope: '当前仓库', prompt: '只读调查',
}
const writableBrief = {
  name: '实现工程师', workType: 'development', readOnly: false,
  responsibilities: '实现需求并修改代码，修复缺陷并提交测试', norms: '遵循仓库规范', delivery: '代码改动与测试', dataScope: '当前仓库', prompt: '实现并提交改动',
}
const authority = (brief, roleId, roleVersion = 2, instanceId = 'inst-1') => ({
  brief, roleId, roleVersion, roleDigest: `digest-${roleId}-${roleVersion}`, instanceId, roleName: brief?.name ?? '', bound: true,
})
const readonlyAuthority = authority(readonlyBrief, 'role-ro', 3)
const writableAuthority = authority(writableBrief, 'role-rw', 4, 'inst-rw')

test('local UAT admits reports and denies changes', () => {
  const role = builtinRoles().find(item => item.id === 'role-builtin-local-uat')
  const binding = briefFromRoleDetail(role)
  const task = { ...binding, instanceId: 'uat-instance', bound: true, title: '本地 UAT',
    body: '核查结果', structured:true, fixedRole:'local-uat', managedRole:true }
  assert.equal(evaluateRoleGuard({ ...task, deliverable: 'report' }).allowed, true)
  assert.equal(evaluateRoleGuard({ ...task, deliverable: 'change' }).status, 'rejected')
})

test('AC-READONLY-ROLE-GUARD-01：只读岗位/实例拒绝写任务、写交付与写工作流节点并给出结构化依据', () => {
  const rejected = evaluateRoleGuard({ ...readonlyAuthority, title: '实现订单接口', body: '修改代码并提交 PR', deliverable: 'change', constraints: ['需要提交代码'] })
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.allowed, false)
  assert.equal(rejected.reasonCode, GUARD_CODES.readonlyWrite)
  assert.ok(rejected.conflictPoints.length > 0)
  assert.equal(rejected.snapshot.roleId, 'role-ro')
  assert.equal(rejected.snapshot.roleVersion, 3)
  assert.ok(rejected.snapshot.snapshotDigest)
  const writeNode = evaluateRoleGuard({ ...readonlyAuthority, title: 'implement 节点', body: '写代码并提交', deliverable: 'change' })
  assert.equal(writeNode.status, 'rejected')
  const writeConstraint = evaluateRoleGuard({ ...readonlyAuthority, title: '调查订单', body: '输出报告', deliverable: 'report', constraints: ['必须提交代码并合并 PR'] })
  assert.equal(writeConstraint.status, 'allowed')
})

test('AC-READONLY-ROLE-GUARD-01：正常只读任务与可写岗位放行保持不变', () => {
  const ok = evaluateRoleGuard({ ...readonlyAuthority, title: '调查订单状态', body: '只读调查并输出报告', deliverable: 'report' })
  assert.equal(ok.status, 'allowed')
  assert.equal(ok.allowed, true)
  assert.equal(ok.reasonCode, null)
  const writableWrite = evaluateRoleGuard({ ...writableAuthority, title: '实现订单接口', body: '修改代码并新增测试', deliverable: 'change' })
  assert.equal(writableWrite.status, 'allowed')
  const writableReport = evaluateRoleGuard({ ...writableAuthority, title: '评审报告', body: '评审当前改动并给出结论', deliverable: 'report', constraints: ['只出结论，不要修改代码'] })
  assert.equal(writableReport.status, 'allowed')
})

async function fixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'role-guard-'))
  const engine = new Engine({ stateDir, log: () => {}, deps: { loadConfig: () => ({ exists: true, config: { enabled: false, repos: [] }, tokens: {} }) } })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  const readonlyInstance = { id: 'inst-ro', name: '只读实例', roleId: 'role-ro', roleVersion: 3, roleStatus: 'active', status: 'idle', effectiveBrief: readonlyBrief }
  const writableInstance = { id: 'inst-rw', name: '可写实例', roleId: 'role-rw', roleVersion: 4, roleStatus: 'active', status: 'idle', effectiveBrief: writableBrief }
  engine.roles = { ...engine.roles, allInstances: () => [readonlyInstance, writableInstance] }
  return engine
}

test('AC-READONLY-ROLE-GUARD-01：执行器入口拒绝写任务且不启动 worker、不占额度', async t => {
  const engine = await fixture(t)
  const guardInstance = { id: 'inst-ro', name: '只读实例', roleId: 'role-ro', roleVersion: 3, roleStatus: 'active', status: 'idle', effectiveBrief: readonlyBrief }
  engine.roles = { ...engine.roles, allInstances: () => [guardInstance],
    roleDetail: id => ({ id, status: 'active', currentVersion: 3 }) }
  await engine.state.atomic(doc => {
    doc.tickets.tk1 = {
      id: 'tk1', title: '实现订单接口', body: '修改代码并提交 PR', status: 'queued', assignedInstanceId: 'inst-ro',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
  })
  const calls = []
  const config = {
    enabled: true, defaultRepo: 'repo-a', baseBranch: 'develop',
    repos: [{ id: 'repo-a', name: 'A', kind: 'java', baseBranch: 'develop', gitlab: { targetBranch: 'develop', project: 'g/p' } }],
    executor: { enabled: true, workers: { dsh: {} } }, gitlab: { targetBranch: 'develop' },
  }
  engine.readConfig = () => ({ exists: true, config, tokens: {} })
  engine.state.tickets.tk1.repoId = 'repo-a'
  const run = await executeTicket({
    ctx: {}, engine, ticketId: 'tk1', trigger: 'manual',
    deps: {
      prepareWorktree: async () => { calls.push('worktree') },
      runWorker: async () => { calls.push('worker') },
      changedPaths: async () => { calls.push('paths'); return [] },
    },
  })
  assert.equal(run.status, 'skipped')
  assert.equal(run.code, GUARD_CODES.readonlyWrite)
  assert.equal(calls.length, 0)
  const stored = engine.state.state.tickets.tk1
  assert.equal(stored.dispatchGuard.status, 'rejected')
  assert.equal((stored.roleGuardLog ?? []).length, 1)
  assert.equal((stored.activities ?? []).filter(item => item.kind === 'role-guard').length, 1)
  assert.equal((engine.state.state.runs ?? []).length, 0)
})

test('标准工单运行入口改派实例时校验目标、仓库、状态和工作流归属', async t => {
  const engine = await fixture(t)
  const available = { id: 'inst-rw', roleId: 'role-rw', roleVersion: 4, roleStatus: 'active', status: 'idle',
    effectiveBrief: writableBrief, scope: { goalId: 'g1', repoId: 'repo-a' } }
  const foreignGoal = { ...available, id: 'inst-other-goal', scope: { goalId: 'g2', repoId: 'repo-a' } }
  const foreignRepo = { ...available, id: 'inst-other-repo', scope: { goalId: 'g1', repoId: 'repo-b' } }
  const frozenForeignRepo = { ...available, id: 'inst-frozen-repo', effectiveBrief: { ...writableBrief,
    scope: { goalId: 'g1', repoId: 'repo-b' } } }
  const exited = { ...available, id: 'inst-exited', status: 'exited' }
  const revoked = { ...available, id: 'inst-revoked', writeRevokedAt: '2026-01-01T00:00:00.000Z' }
  const disabled = { ...available, id: 'inst-disabled', roleId: 'role-disabled' }
  const foreignTicket = { ...available, id: 'inst-other-ticket', scope: { ticketId: 'tk2', repoId: 'repo-a' } }
  engine.roles = { ...engine.roles, allInstances: () => [available, foreignGoal, foreignRepo, frozenForeignRepo, exited, revoked, disabled, foreignTicket],
    roleDetail: id => ({ id, status: id === 'role-disabled' ? 'disabled' : 'active', currentVersion: 4 }) }
  const ticket = { id: 'tk1', goalId: 'g1', repoId: 'repo-a' }
  const config = { defaultRepo: 'repo-a', repos: [{ id: 'repo-a', enabled: true }] }
  assert.equal(ticketRunInstance(engine, ticket, 'inst-rw', config)?.id, 'inst-rw')
  for (const id of ['missing', 'inst-other-goal', 'inst-other-repo', 'inst-frozen-repo', 'inst-exited', 'inst-revoked', 'inst-disabled', 'inst-other-ticket']) {
    assert.throws(() => ticketRunInstance(engine, ticket, id, config), error => error.httpStatus === 409)
  }
  assert.throws(() => ticketRunInstance(engine, { ...ticket, workflow: {} }, 'inst-rw', config),
    error => error.httpStatus === 409)
})

test('普通工单改派仍按新实例冻结说明拦截写交付，不启动 worker', async t => {
  const engine = await fixture(t)
  engine.roles = { ...engine.roles, roleDetail: id => ({ id, status: 'active', currentVersion: 4 }) }
  await engine.state.atomic(doc => {
    doc.tickets.tk1 = { id: 'tk1', repoId: 'repo-a', title: '实现接口', body: '提交代码', status: 'queued',
      assignedInstanceId: 'inst-rw', instanceId: 'inst-rw', roleId: 'role-rw', roleVersion: 4,
      routeSelection: { deliverable: 'change' }, links: {} }
  })
  const config = { enabled: true, defaultRepo: 'repo-a', baseBranch: 'develop',
    repos: [{ id: 'repo-a', name: 'A', kind: 'java', baseBranch: 'develop', gitlab: { targetBranch: 'develop', project: 'g/p' } }],
    executor: { enabled: true, workers: { dsh: {} } }, gitlab: { targetBranch: 'develop' } }
  engine.readConfig = () => ({ exists: true, config, tokens: {} })
  const calls = []
  const result = await executeTicket({ ctx: { get: () => ({}) }, engine, ticketId: 'tk1', trigger: 'manual', instanceId: 'inst-ro',
    deps: { prepareWorktree: async () => { calls.push('worktree') }, runWorker: async () => { calls.push('worker') } } })
  assert.equal(result.code, GUARD_CODES.readonlyWrite)
  assert.deepEqual(calls, [])
  assert.equal(engine.state.tickets.tk1.assignedInstanceId, 'inst-ro')
  assert.equal(engine.state.tickets.tk1.dispatchGuard.snapshot.instanceId, 'inst-ro')
  assert.equal(engine.state.tickets.tk1.activities.filter(item => item.kind === 'assignment').length, 1)
})

test('普通工单从只读实例改派可写实例后进入正常执行阶段', async t => {
  const engine = await fixture(t)
  engine.roles = { ...engine.roles, roleDetail: id => ({ id, status: 'active', currentVersion: 4 }) }
  await engine.state.atomic(doc => {
    doc.tickets.tk1 = { id: 'tk1', repoId: 'repo-a', title: '实现接口', body: '提交代码', status: 'queued',
      assignedInstanceId: 'inst-ro', instanceId: 'inst-ro', roleId: 'role-ro', roleVersion: 3,
      routeSelection: { deliverable: 'change' }, links: {} }
  })
  const config = { enabled: true, defaultRepo: 'repo-a', baseBranch: 'develop',
    repos: [{ id: 'repo-a', name: 'A', kind: 'java', baseBranch: 'develop', gitlab: { targetBranch: 'develop', project: 'g/p' } }],
    executor: { enabled: true, workers: { dsh: {} } }, gitlab: { targetBranch: 'develop' } }
  engine.readConfig = () => ({ exists: true, config, tokens: {} })
  const calls = []
  const result = await executeTicket({ ctx: { get: () => ({}) }, engine, ticketId: 'tk1', trigger: 'manual', instanceId: 'inst-rw',
    deps: { prepareWorktree: async () => { calls.push('worktree'); throw new Error('test worktree stop') },
      runWorker: async () => { calls.push('worker') } } })
  assert.ok(calls.includes('worktree'), JSON.stringify(result))
  assert.ok(!calls.includes('worker'))
  assert.equal(engine.state.tickets.tk1.assignedInstanceId, 'inst-rw')
  assert.equal(result.dispatch?.picked, 'instance:inst-rw')
})

for (const [name, workflow] of [
  ['显式执行配置', { execution: { profiles: { default: { backend: 'dsh' } }, bindings: {} } }],
  ['默认执行配置', undefined],
]) test(`${name}的普通工单自动绑定冻结岗位实例并由实例派发`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ticket-instance-dispatch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const engine = new Engine({ stateDir: dir, log: () => {}, deps: { loadConfig: () => ({ exists: true,
    config: { enabled: false, repos: [] }, tokens: {} }) } })
  await engine.load()
  t.after(() => engine.stop())
  engine.sites = null
  const config = normalizeRepos({ enabled: true, defaultRepo: 'repo-a', baseBranch: 'main',
    repos: [{ id: 'repo-a', name: 'A', kind: 'web', repo: dir, baseBranch: 'main',
      featurePrefix: 'feature/', worktreeRoot: join(dir, 'worktrees'),
      ...(workflow ? { workflow } : {}),
      gitlab: { targetBranch: 'main', project: 'g/p' } }],
    executor: { enabled: true, workers: { dsh: {} } }, gitlab: { targetBranch: 'main' } })
  engine.readConfig = () => ({ exists: true, config, tokens: {} })
  await engine.state.atomic(doc => {
    doc.tickets.tk1 = { id: 'tk1', repoId: 'repo-a', title: '实现接口', body: '提交代码', status: 'queued', links: {} }
  })
  await writeFile(join(dir, 'worker-bots.json'), '{broken legacy bot file')
  await assert.rejects(executeTicket({ ctx: {}, engine, ticketId: 'tk1', trigger: 'manual' }), /agentPresets/)
  assert.equal(engine.state.runs.length, 0)
  const calls = []
  const result = await executeTicket({ ctx: { get: () => ({}) }, engine, ticketId: 'tk1', trigger: 'manual',
    deps: { prepareWorktree: async () => { calls.push('worktree'); throw new Error('test worktree stop') },
      runWorker: async () => { calls.push('worker') } } })
  const ticket = engine.state.tickets.tk1
  const instances = engine.roles.allInstances()
  assert.equal(instances.length, 1)
  assert.equal(instances[0].scope.ticketId, 'tk1')
  assert.equal(ticket.assignedInstanceId, instances[0].id)
  assert.equal(result.agentIdentity.instanceId, instances[0].id)
  assert.equal(result.dispatch.source, 'ticket-instance')
  assert.deepEqual(result.dispatch.candidates, ['instance:' + instances[0].id.toLowerCase()])
  assert.deepEqual(calls, ['worktree'])
  await engine.state.atomic(doc => {
    doc.tickets.tk2 = { id: 'tk2', repoId: 'repo-a', title: '实现接口', status: 'queued',
      workflow: { nodeId: 'implement', node: { id: 'implement', kind: 'bot' } }, links: {} }
  })
  await assert.rejects(executeTicket({ ctx: { get: () => ({}) }, engine, ticketId: 'tk2',
    deps: { prepareWorktree: async () => calls.push('unexpected') } }), /缺少有效的冻结岗位实例/)
  assert.deepEqual(calls, ['worktree'])
  assert.equal(engine.roles.allInstances().length, 1)
})

test('AC-READONLY-ROLE-GUARD-01：工作流只读入口拒绝写节点并停在 waiting-human，不建单不占预算', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'role-guard-wf-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new WorkflowStore({ stateDir: dir, goalId: 'g1' })
  await store.load()
  await store.claim('test-instance')
  const template = templateOf('change')
  await store.atomic(state => {
    state.template = { id: template.id, version: template.version, digest: template.digest }
    state.nodes = instantiateNodes(template)
    state.contract = { target: '', environment: 'test', confirmedAt: null, acIds: ['AC-1'] }
    state.status = 'active'
    for (const node of state.nodes) {
      node.assignedInstanceId = 'inst-ro'
      if (node.id === 'draft-requirements') node.deliverable = 'change'
    }
    return state
  })
  const instance = { id: 'inst-ro', name: '只读实例', roleId: 'role-ro', roleVersion: 3, roleStatus: 'active', status: 'idle', effectiveBrief: readonlyBrief }
  const created = []
  const executed = []
  const engine = {
    stateDir: dir, state: { tickets: {}, runs: [] }, ctx: {},
    readConfig: () => ({ exists: true, config: { repos: [], executor: {} }, tokens: {} }),
    roles: { allInstances: () => [instance], rolesView: () => ({ roles: [] }), instanceDetail: () => instance, roleDetail: () => null },
    goals: { refreshWorkflow: async () => ({ outcome: 'pending', counts: { passed: 0, failed: 0, pending: 1 } }) },
  }
  const goal = { id: 'g1', title: '只读岗位写节点', workflowRef: { contractRevision: 2 }, state: 'active', mode: 'loop', phase: 'testing' }
  const result = await advanceWorkflow({ engine, goal, store, deps: {
    createTicket: async ({ engine: eng, workflow }) => { created.push(workflow); const ticket = { id: 'tkt-1', status: 'queued', workflow, links: {} }; eng.state.tickets['tkt-1'] = ticket; return ticket },
    execute: async ticket => { executed.push(ticket.id) },
  } })
  assert.equal(result.waiting, 'rejected')
  assert.equal(result.guard.reasonCode, GUARD_CODES.readonlyWrite)
  assert.equal(created.length, 0)
  assert.equal(executed.length, 0)
  const state = store.ensureLoaded()
  const node = state.nodes.find(item => item.id === 'draft-requirements')
  assert.equal(node.status, 'waiting-human')
  assert.equal(node.dispatchGuard.status, 'rejected')
  assert.equal(state.intentions.length, 0)
  assert.equal(state.budget.reservations.length, 0)
})

test('AC-READONLY-ROLE-GUARD-01/02：工作流 bot 节点绑定实例缺失或冻结说明损坏转需人工审阅且不派发', async t => {
  const scenarios = [
    ['missing-instance', null],
    ['null-brief', { effectiveBrief: null }],
    ['empty-brief', { effectiveBrief: {} }],
  ]
  for (const [name, instanceOverride] of scenarios) {
    const dir = await mkdtemp(join(tmpdir(), 'role-guard-wf-bound-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const store = new WorkflowStore({ stateDir: dir, goalId: 'g1' })
    await store.load()
    await store.claim('test-instance')
    const template = templateOf('change')
    await store.atomic(state => {
      state.template = { id: template.id, version: template.version, digest: template.digest }
      state.nodes = instantiateNodes(template)
      state.contract = { target: '', environment: 'test', confirmedAt: null, acIds: ['AC-1'] }
      state.status = 'active'
      for (const node of state.nodes) {
        if (node.kind === 'bot') node.assignedInstanceId = instanceOverride ? 'inst-bad' : 'inst-missing'
      }
      return state
    })
    const badInstance = instanceOverride ? {
      id: 'inst-bad', name: '损坏实例', roleId: 'role-bad', roleVersion: 3, roleStatus: 'active', status: 'idle',
      ...instanceOverride,
    } : null
    const created = []
    const executed = []
    const engine = {
      stateDir: dir, state: { tickets: {}, runs: [] }, ctx: {},
      readConfig: () => ({ exists: true, config: { repos: [], executor: {} }, tokens: {} }),
      roles: {
        allInstances: () => (badInstance ? [badInstance] : []),
        rolesView: () => ({ roles: [] }),
        instanceDetail: () => badInstance,
        roleDetail: () => null,
      },
      goals: { refreshWorkflow: async () => ({ outcome: 'pending', counts: { passed: 0, failed: 0, pending: 1 } }) },
    }
    const goal = { id: 'g1', title: '绑定校验目标', workflowRef: { contractRevision: 2 }, state: 'active', mode: 'loop', phase: 'testing' }
    const result = await advanceWorkflow({ engine, goal, store, deps: {
      createTicket: async ({ engine: eng, workflow }) => {
        created.push(workflow)
        const ticket = { id: 'tkt-1', status: 'queued', workflow, links: {} }
        eng.state.tickets['tkt-1'] = ticket
        return ticket
      },
      execute: async ticket => { executed.push(ticket.id) },
    } })
    assert.equal(result.waiting, 'needs_review', `${name}: ${JSON.stringify(result)}`)
    assert.equal(result.guard.status, 'needs_review', name)
    assert.equal(result.guard.reasonCode, GUARD_CODES.reviewRequired, name)
    assert.equal(result.guard.reviewRequired, true, name)
    assert.equal(created.length, 0, name)
    assert.equal(executed.length, 0, name)
    const state = store.ensureLoaded()
    const node = state.nodes.find(item => item.id === 'draft-requirements')
    assert.equal(node.status, 'waiting-human', name)
    assert.equal(node.dispatchGuard.status, 'needs_review', name)
    assert.equal(node.lastError?.code, GUARD_CODES.reviewRequired, name)
    assert.equal(state.intentions.length, 0, name)
    assert.equal(state.budget.reservations.length, 0, name)
  }
})

test('AC-READONLY-ROLE-GUARD-01/02：协同入口按冻结 effectiveBrief 判定，只读正常任务放行、写任务拒绝且不建单', async t => {
  const engine = await fixture(t)
  const frozenReadonly = {
    id: 'inst-ro', name: '调查实例', roleId: 'role-ro', roleVersion: 3, roleStatus: 'active', status: 'idle',
    role: { workType: 'development', name: '实现工程师' }, effectiveBrief: readonlyBrief,
  }
  engine.readConfig = () => ({ exists: true, tokens: {}, config: {
    enabled: false, defaultRepo: 'repo-a', repos: [{ id: 'repo-a', name: 'A', kind: 'java', baseBranch: 'develop', gitlab: { targetBranch: 'develop' } }],
    gitlab: { targetBranch: 'develop' }, octo: {}, executor: { enabled: false },
  } })
  engine.goalActor = () => ({ kind: 'user', id: 'u1', name: 'tester' })
  engine._coordGoal = () => ({ id: 'g1', repo: 'repo-a' })
  engine._coordText = value => typeof value === 'string' ? value.trim() : ''
  engine._waitCycleBlocked = () => null
  engine._taskWorkflowManaged = () => false
  engine.checkCollaborationStart = () => {}
  engine.coordinationDetail = () => ({ id: 'c1' })
  engine.roles = {
    allInstances: () => [frozenReadonly],
    instanceDetail: () => frozenReadonly,
    roleDetail: () => ({ id: 'role-rw', version: 9, content: writableBrief }),
    instanceAction: async () => ({}),
  }
  const makeCollab = task => {
    const collab = { id: 'c1', goalId: 'g1', currentPlanId: 'p1', objective: 'goal',
      plans: [{ id: 'p1', revision: 1, tasks: [{ id: 'task1', status: 'ready', instanceId: 'inst-ro', ...task }] }], messages: [] }
    const updates = []
    const coordination = {
      collaborationView: () => structuredClone(collab),
      updateTask: async (_cid, _tid, patch) => { updates.push(patch); Object.assign(collab.plans[0].tasks[0], patch); return collab },
    }
    return { collab, updates, coordination }
  }
  const read = makeCollab({ title: '调查订单', description: '只读调查现状并输出报告' })
  const blocked = makeCollab({ deliverable:'change', title: '实现订单接口', description: '修改代码并提交 PR' })
  // Write scenario runs first; it must be blocked before injectTicket creates any ticket.
  engine.coordination = blocked.coordination
  const blockedResult = await engine._dispatchCollaborationTaskLocked('c1', 'task1', { run: false })
  assert.equal(blockedResult.dispatchBlocked, 'rejected')
  assert.equal(blockedResult.code, GUARD_CODES.readonlyWrite)
  assert.equal(blockedResult.dispatchScheduled, false)
  assert.equal(blockedResult.dispatchedTicket, undefined)
  assert.equal(Object.keys(engine.state.state.tickets).length, 0)
  assert.equal(blocked.updates.length, 1)
  assert.equal(blocked.updates[0].status, 'waiting')
  assert.equal(blocked.updates[0].dispatchGuard.status, 'rejected')
  // Normal read-only task is still allowed even though the role's latest version is writable.
  engine.coordination = read.coordination
  const allowedResult = await engine._dispatchCollaborationTaskLocked('c1', 'task1', { run: false })
  assert.equal(allowedResult.dispatchScheduled, false)
  assert.ok(allowedResult.dispatchedTicket)
  assert.equal(allowedResult.dispatchedTicket.routeSelection?.deliverable, 'report')
  assert.equal(read.updates.at(-1).ticketId, allowedResult.dispatchedTicket.id)
})

test('AC-READONLY-ROLE-GUARD-02：协同任务改用可写实例后重新校验并派发', async t => {
  const engine = await fixture(t)
  const frozenReadonly = {
    id: 'inst-ro', name: '调查实例', roleId: 'role-ro', roleVersion: 3, roleStatus: 'active', status: 'idle',
    role: { workType: 'development', name: '实现工程师' }, effectiveBrief: readonlyBrief,
  }
  const writable = {
    id: 'inst-rw', name: '实现实例', roleId: 'role-rw', roleVersion: 4, roleStatus: 'active', status: 'idle',
    effectiveBrief: writableBrief,
  }
  engine.readConfig = () => ({ exists: true, tokens: {}, config: {
    enabled: false, defaultRepo: 'repo-a', repos: [{ id: 'repo-a', name: 'A', kind: 'java', baseBranch: 'develop', gitlab: { targetBranch: 'develop' } }],
    gitlab: { targetBranch: 'develop' }, octo: {}, executor: { enabled: false },
  } })
  engine.goalActor = () => ({ kind: 'user', id: 'u1', name: 'tester' })
  engine._coordGoal = () => ({ id: 'g1', repo: 'repo-a' })
  engine._coordText = value => typeof value === 'string' ? value.trim() : ''
  engine._waitCycleBlocked = () => null
  engine._taskWorkflowManaged = () => false
  engine.checkCollaborationStart = () => {}
  engine.coordinationDetail = () => ({ id: 'c1' })
  engine.roles = {
    allInstances: () => [frozenReadonly, writable],
    instanceDetail: id => [frozenReadonly, writable].find(item => item.id === id) ?? null,
    roleDetail: () => null,
    instanceAction: async () => ({}),
  }
  const collab = { id: 'c1', goalId: 'g1', currentPlanId: 'p1', objective: 'goal',
    plans: [{ id: 'p1', revision: 1, tasks: [{ id: 'task1', status: 'ready', instanceId: 'inst-ro', deliverable:'change', title: '实现订单接口', description: '修改代码并提交 PR' }] }], messages: [] }
  const updates = []
  engine.coordination = {
    collaborationView: () => structuredClone(collab),
    updateTask: async (_cid, _tid, patch) => { updates.push(patch); Object.assign(collab.plans[0].tasks[0], patch); return collab },
  }
  const blocked = await engine._dispatchCollaborationTaskLocked('c1', 'task1', { run: false })
  assert.equal(blocked.dispatchBlocked, 'rejected')
  assert.equal(blocked.code, GUARD_CODES.readonlyWrite)
  await engine.coordination.updateTask('c1', 'task1', { instanceId: 'inst-rw', status: 'ready', dispatchGuard: null })
  assert.equal(collab.plans[0].tasks[0].instanceId, 'inst-rw')
  const redispatched = await engine._dispatchCollaborationTaskLocked('c1', 'task1', { run: false })
  assert.equal(redispatched.dispatchBlocked, undefined, JSON.stringify(redispatched.dispatchGuard ?? redispatched))
  assert.ok(redispatched.dispatchedTicket)
  assert.equal(redispatched.dispatchedTicket.routeSelection?.deliverable, 'change')
  assert.equal(redispatched.dispatchedTicket.collaboration?.instanceId, 'inst-rw')
})

test('AC-READONLY-ROLE-GUARD-01/02：协同工单绑定可写实例后执行器按实例与 deliverable 运行', async t => {
  const engine = await fixture(t)
  const readonlyInstance = { id: 'inst-ro', name: '只读实例', roleId: 'role-ro', roleVersion: 3, roleStatus: 'active', status: 'idle', effectiveBrief: readonlyBrief }
  const writableInstance = { id: 'inst-rw', name: '可写实例', roleId: 'role-rw', roleVersion: 4, roleStatus: 'active', status: 'idle', effectiveBrief: writableBrief }
  engine.roles = {
    ...engine.roles,
    allInstances: () => [readonlyInstance, writableInstance],
    roleDetail: id => ({ id, status: 'active', currentVersion: 4 }),
    instanceAction: async () => ({}),
  }
  engine.coordination = {
    updateTask: async () => collabDoc,
    reserveRun: async () => ({}),
    settleRun: async () => ({}),
    progressEpoch: () => 0,
    collaborationView: () => ({ id: 'c1', status: 'active', budget: {},
      goalId: 'g1',
      plans: [{ id: 'p1', revision: 1, tasks: [{ id: 'task1', status: 'ready', instanceId: 'inst-rw' }] }] }),
  }
  engine.checkCollaborationStart = () => {}
  engine.goals.get = id => (id === 'g1' ? { id: 'g1', title: '订单目标' } : undefined)
  const config = {
    enabled: true, repo: '/tmp/repo', baseBranch: 'dev', featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', pollSeconds: 10,
    defaultRepo: 'repo-a',
    repos: [{ id: 'repo-a', name: 'A', kind: 'java', baseBranch: 'dev', gitlab: { targetBranch: 'dev' } }],
    gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api' },
    eval: { mode: 'rules' },
    executor: { enabled: true, allowPush: true, allowReply: false, workers: { dsh: {} }, gates: ['standards', 'backend', 'frontend'], timeoutMs: 60_000, gateTimeoutMs: 60_000, model: null },
  }
  engine.readConfig = () => ({ exists: true, config, tokens: { octo: 'tok', gitlab: undefined }, error: undefined })
  const collabDoc = { collaborationId: 'c1', planId: 'p1', taskId: 'task1', instanceId: 'inst-ro', roleId: 'role-ro', roleVersion: 3 }
  const fields = {
    id: 'tkcol', title: '实现订单接口', body: '修改代码并提交 PR', goalId: 'g1', repoId: 'repo-a', status: 'waiting-human',
    collaboration: { ...collabDoc },
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const inputs = ticketGuardInputsFromTicket(fields, { deliverable: 'change', constraints: [] })
  const rejected = evaluateRoleGuard({ ...readonlyAuthority, instanceId: 'inst-ro', ...inputs })
  assert.equal(rejected.status, 'rejected')
  rejected.inputs = inputs
  rejected.ticketDigest = ticketContentDigest(inputs)
  await engine.state.atomic(doc => { doc.tickets.tkcol = { ...fields, dispatchGuard: rejected } })
  await engine.state.atomic(doc => {
    doc.tickets.tkcol.collaboration.instanceId = 'inst-rw'
    doc.tickets.tkcol.status = 'queued'
    delete doc.tickets.tkcol.dispatchGuard
  })
  assert.equal(engine.state.state.tickets.tkcol.collaboration.instanceId, 'inst-rw')
  const workerCalls = []
  const deps = {
    prepareWorktree: async () => ({ path: '/tmp/wt/tkcol', branch: 'feature/tkcol', baseFound: true, baseSha: 'abc123', reused: false }),
    git: async () => 'abc123',
    runWorker: async options => { workerCalls.push(options); return { sessionId: 'worker-tkcol', timedOut: false, text: '改了 validator 并跑了单测', toolCalls: ['bash', 'edit'] } },
    changedPaths: async () => ['ebs/ebs-ar/src/main/java/X.java'],
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 5, output: 'ok' }),
    hasChanges: async () => true,
    commitAll: async () => ({ sha: 'deadbeef', subject: 'fix: x' }),
    assertSafeWorktree: async () => ({ paths: [] }),
    pushBranch: async () => ({ pushed: true, branch: 'feature/tkcol', sha: 'deadbeef' }),
    freezeCandidate: async ({ baseSha }) => ({ id: 'cand_test', commit: 'cand-commit', tree: 'tree_test', baseSha, files: [], newFiles: [], digest: 'digest_test' }),
    candidateDrift: async () => ({ same: true, changed: [] }),
  }
  const ctx = {
    get(name) {
      if (name === 'agentPresets') return { resolve: async () => ({ id: 'standard', tools: ['write', 'edit', 'bash', 'web_search', 'web_fetch'].map(tool => ({ name: tool })) }) }
      if (name === 'web') return { searchReady: () => true, fetchReady: () => true }
      return undefined
    },
  }
  const run = await executeTicket({ ctx, engine, ticketId: 'tkcol', dryRun: true, deps })
  assert.equal(run.status, 'dry-run', JSON.stringify({ status: run.status, code: run.code, error: run.error, stopReason: run.stopReason }))
  assert.equal(run.route?.deliverable, 'change')
  assert.equal(run.botId, 'instance:inst-rw')
  assert.equal(workerCalls.length, 1)
})


test('AC-READONLY-ROLE-GUARD-01：只读岗位正常调查节点不因 scaffold 标题写动词被误拒', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'role-guard-wf-scaffold-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new WorkflowStore({ stateDir: dir, goalId: 'g1' })
  await store.load()
  await store.claim('test-instance')
  const template = templateOf('change')
  await store.atomic(state => {
    state.template = { id: template.id, version: template.version, digest: template.digest }
    state.nodes = instantiateNodes(template)
    state.contract = { target: '', environment: 'test', confirmedAt: null, acIds: ['AC-1'] }
    state.status = 'active'
    for (const node of state.nodes) node.assignedInstanceId = 'inst-ro'
    const draft = state.nodes.find(node => node.id === 'draft-requirements')
    draft.instructions = '调查当前实现并输出结论报告'
  })
  const instance = { id: 'inst-ro', name: '只读实例', roleId: 'role-ro', roleVersion: 3, roleStatus: 'active', status: 'idle', effectiveBrief: readonlyBrief }
  const created = []
  const executed = []
  const engine = {
    stateDir: dir, state: { tickets: {}, runs: [] }, ctx: {},
    readConfig: () => ({ exists: true, config: { repos: [], executor: {} }, tokens: {} }),
    roles: { allInstances: () => [instance], rolesView: () => ({ roles: [] }), instanceDetail: () => instance, roleDetail: () => null },
    goals: { refreshWorkflow: async () => ({ outcome: 'pending', counts: { passed: 0, failed: 0, pending: 1 } }) },
  }
  const goal = { id: 'g1', title: '修复订单查询问题', workflowRef: { contractRevision: 2 }, state: 'active', mode: 'loop', phase: 'testing' }
  const result = await advanceWorkflow({ engine, goal, store, deps: {
    createTicket: async ({ engine: eng, workflow, route }) => {
      const ticket = { id: `tkt-${created.length + 1}`, status: 'queued', workflow, links: {}, routeSelection: route }
      created.push({ workflow, route })
      eng.state.tickets[ticket.id] = ticket
      return ticket
    },
    execute: async ticket => { executed.push(ticket.id) },
  } })
  assert.equal(result.waiting, undefined, JSON.stringify(result))
  assert.ok(result.dispatched, JSON.stringify(result))
  assert.equal(created.length, 1)
  assert.equal(created[0].route?.deliverable, 'report')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(executed.length, 1)
  const node = store.ensureLoaded().nodes.find(item => item.id === 'draft-requirements')
  assert.notEqual(node.status, 'waiting-human')
})

test('D-16：节点重开时历史 summary 不进入本次指令，不触发只读岗位守卫', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'role-guard-wf-summary-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new WorkflowStore({ stateDir: dir, goalId: 'g1' })
  await store.load()
  await store.claim('test-instance')
  const template = templateOf('change')
  await store.atomic(state => {
    state.template = { id: template.id, version: template.version, digest: template.digest }
    state.nodes = instantiateNodes(template)
    state.contract = { target: '', environment: 'test', confirmedAt: null, acIds: ['AC-1'] }
    state.status = 'active'
    for (const node of state.nodes) node.assignedInstanceId = 'inst-ro'
    const draft = state.nodes.find(node => node.id === 'draft-requirements')
    draft.instructions = '调查当前实现并输出结论报告'
    draft.summary = '上次已经修改代码并提交 PR'
  })
  const instance = { id: 'inst-ro', name: '只读实例', roleId: 'role-ro', roleVersion: 3, roleStatus: 'active', status: 'idle', effectiveBrief: readonlyBrief }
  const created = []
  const executed = []
  const engine = {
    stateDir: dir, state: { tickets: {}, runs: [] }, ctx: {},
    readConfig: () => ({ exists: true, config: { repos: [], executor: {} }, tokens: {} }),
    roles: { allInstances: () => [instance], rolesView: () => ({ roles: [] }), instanceDetail: () => instance, roleDetail: () => null },
    goals: { refreshWorkflow: async () => ({ outcome: 'pending', counts: { passed: 0, failed: 0, pending: 1 } }) },
  }
  const goal = { id: 'g1', title: '修复订单查询问题', workflowRef: { contractRevision: 2 }, state: 'active', mode: 'loop', phase: 'testing' }
  const result = await advanceWorkflow({ engine, goal, store, deps: {
    createTicket: async ({ engine: eng, workflow }) => {
      const ticket = { id: `tkt-${created.length + 1}`, status: 'queued', workflow, links: {} }
      created.push(ticket)
      eng.state.tickets[ticket.id] = ticket
      return ticket
    },
    execute: async ticket => { executed.push(ticket.id) },
  } })
  assert.equal(result.waiting, undefined, JSON.stringify(result))
  assert.ok(result.dispatched)
  assert.equal(created.length, 1)
  assert.equal(created[0].roleGuard?.status, 'allowed')
  assert.equal(created[0].roleGuard?.inputs?.summary, '', '历史 summary 不得作为本次指令')
  const dispatchedNode = store.ensureLoaded().nodes.find(item => item.id === 'draft-requirements')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(executed.length, 1)
  assert.notEqual(dispatchedNode.status, 'waiting-human')
})

for (const botId of [null, 'explicit-plan']) test(`D-12：只读节点绑定真实岗位实例 ${botId ?? 'default'}`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'role-guard-wf-auto-instance-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new WorkflowStore({ stateDir: dir, goalId: 'g1' })
  await store.load()
  await store.claim('test-instance')
  const template = templateOf('change')
  await store.atomic(state => {
    state.template = { id: template.id, version: template.version, digest: template.digest }
    state.nodes = instantiateNodes(template)
    state.nodes.find(n => n.id === 'draft-requirements').botId = botId
    state.contract = { target: '', environment: 'test', confirmedAt: null, acIds: ['AC-1'] }
    state.status = 'active'
    return state
  })
  const createdInstance = { id: 'inst-auto', name: 'g1·draft-requirements', roleId: 'role-builtin-investigator',
    roleVersion: 1, roleStatus: 'active', status: 'active', effectiveBrief: readonlyBrief }
  let instances = []
  const instanceCalls = []
  const created = []
  const executed = []
  const engine = {
    stateDir: dir, state: { tickets: {}, runs: [] }, ctx: {},
    readConfig: () => ({ exists: true, config: { repos: [], executor: {} }, tokens: {} }),
    goalActor: () => ({ kind: 'user', id: 'tester' }),
    roles: {
      rolesView: () => ({ roles: [] }),
      allInstances: () => instances,
      roleDetail: () => null,
      createInstance: async (input, opts) => { instanceCalls.push({ input, opts }); instances = [createdInstance]; return createdInstance },
    },
    goals: { refreshWorkflow: async () => ({ outcome: 'pending', counts: { passed: 0, failed: 0, pending: 1 } }) },
  }
  const goal = { id: 'g1', title: '调查当前实现并输出结论报告', workflowRef: { contractRevision: 2 }, state: 'active', mode: 'loop', phase: 'testing' }
  const result = await advanceWorkflow({ engine, goal, store, deps: {
    createTicket: async ({ engine: eng, workflow }) => {
      const ticket = { id: `tkt-${created.length + 1}`, status: 'queued', workflow, links: {} }
      created.push(workflow)
      eng.state.tickets[ticket.id] = ticket
      return ticket
    },
    execute: async ticket => { executed.push(ticket.id) },
  } })
  assert.equal(result.waiting, undefined, JSON.stringify(result))
  assert.ok(result.dispatched)
  assert.equal(instanceCalls.length, 1)
  assert.equal(instanceCalls[0].input.roleId, 'role-builtin-investigator')
  assert.equal(instanceCalls[0].input.goalId, 'g1')
  assert.equal(instanceCalls[0].input.idempotencyKey, 'workflow-node:g1:draft-requirements:role-builtin-investigator@1')
  assert.equal(created.length, 1)
  assert.equal(created[0].assignedInstanceId, 'inst-auto')
  assert.equal(created[0].instanceId, 'inst-auto')
  assert.equal(created[0].roleId, 'role-builtin-investigator')
  assert.equal(created[0].node.assignedInstanceId, 'inst-auto')
  const node = store.ensureLoaded().nodes.find(item => item.id === 'draft-requirements')
  assert.equal(node.assignedInstanceId, 'inst-auto')
  assert.notEqual(node.status, 'waiting-human')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(executed.length, 1)
})

const workflowBots = new Map()
for (const template of ['change', 'investigate-change', 'converge']) {
  for (const node of instantiateNodes(templateOf(template))) {
    if (node.kind === 'bot') workflowBots.set(node.taskRole, node)
  }
}
for (const node of workflowBots.values()) {
  test(`D-11: ${node.taskRole} keeps goal context separate from node instructions`, () => {
    const objective = '修复轮次上限。解决重复重试问题。支持授权调整轮次并记录审计，补测试后合并 PR。'
    const goal = { id: 'G-11', objective }
    const contract = { goalLocal: true, acs: [{ id: 'AC-GOAL-001', title: '修改上限', expected: '更新台账' }] }
    const brief = workflowBrief({ goal, node, contract, upstream: [{ id: 'previous', summary: '修复代码并提交 PR' }] })
    const ticket = {
      id: 't11', goalId: goal.id, title: 'G-11', body: '按节点要求执行',
      workflow: { key: 'k', nodeId: node.id, inputDigest: 'input', deliverable: node.deliverable, brief },
      workflowBrief: brief,
    }
    ticket.roleGuard = { status: 'allowed', workflowContextDigest: workflowContextDigest(ticket, brief) }
    const inputs = (patch = {}) => ticketGuardInputsFromTicket({ ...ticket, ...patch }, { deliverable: node.deliverable })
    const guard = (role, patch = {}, decision = null) => evaluateRoleGuard({ ...role, ...inputs(patch), decision })
    if (node.deliverable === 'change') {
      assert.equal(guard(writableAuthority).status, 'allowed')
      assert.equal(guard(readonlyAuthority).status, 'rejected')
      assert.equal(guard(writableAuthority, { instructions: '只读调查，不修改代码' }).status, 'allowed')
      return
    }
    assert.equal(guard(readonlyAuthority).status, 'allowed')
    const write = '请修改代码并提交 PR'
    for (const patch of [
      { instructions: write }, { temporaryPrompt: write }, { extraContext: write },
      { revisions: [{ text: write }] }, { answers: [{ answer: write }] },
      { workflowBrief: brief + '\n' + write, scaffoldFields: ['workflowBrief'] },
      { workflowBrief: write, workflow: { ...ticket.workflow, brief: write } },
      { roleGuard: null }, { goalId: 'other' }, { workflow: { ...ticket.workflow, nodeId: 'other' } },
    ]) assert.equal(guard(readonlyAuthority, patch).status, 'allowed', Object.keys(patch).join(','))
  })
}

test('AC-READONLY-ROLE-GUARD-02：本地验收仅显式纯只读授权按报告校验', () => {
  const read = { enabled: true, allowedActions: ['read-only-verification'] }
  assert.equal(workflowGuardDeliverable('local-uat', 'report', read), 'report')
  assert.equal(workflowGuardDeliverable('local-uat', 'change', read), 'change')
  for (const p of [undefined, { ...read, enabled: false }, { enabled: true, allowedActions: [] },
    { enabled: true, allowedActions: [...read.allowedActions, 'draft'] }]) {
    assert.equal(workflowGuardDeliverable('local-uat', 'report', p), 'change')
  }
})

test('fixed role uses structured permissions even when the AC describes writes', () => {
  const input = { ...authority(readonlyBrief, 'role-builtin-investigator'), fixedRole: 'design-solution',
    structured: true, prompt: '分析修改代码的影响，不得修改代码', deliverable: 'report' }
  assert.equal(evaluateRoleGuard(input).status, 'allowed')
  assert.equal(evaluateRoleGuard({ ...input, deliverable: 'change' }).status, 'rejected')
  assert.equal(evaluateRoleGuard({ ...input, brief: null }).status !== 'allowed', true)
})

test('profile executor uses non-coordinated bound instance for actual worker dispatch', async t=>{
  const engine = await fixture(t)
  const readonlyInstance = { id: 'inst-ro', name: '只读实例', roleId: 'role-ro', roleVersion: 3, roleStatus: 'active', status: 'idle', effectiveBrief: readonlyBrief }
  const writableInstance = { id: 'inst-rw', name: '可写实例', roleId: 'role-rw', roleVersion: 4, roleStatus: 'active', status: 'idle', effectiveBrief: writableBrief }
  engine.roles = {
    ...engine.roles,
    allInstances: () => [readonlyInstance, writableInstance],
    roleDetail: id => ({ id, status: 'active', currentVersion: 4 }),
    instanceAction: async () => ({}),
  }
  writableInstance.scope={goalId:'g1'}
  engine.goals.workflowFor=async()=>({state:{nodes:[]}})
  engine.goals.get = id => (id === 'g1' ? { id: 'g1', title: '订单目标' } : undefined)
  const config = {
    enabled: true, repo: '/tmp/repo', baseBranch: 'dev', featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', pollSeconds: 10,
    defaultRepo: 'repo-a',
    repos: [{ id: 'repo-a', name: 'A', kind: 'java', baseBranch: 'dev', gitlab: { targetBranch: 'dev' } }],
    gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api' },
    eval: { mode: 'rules' },
    executor: { enabled: true, allowPush: true, allowReply: false, workers: { dsh: {} }, gates: ['standards', 'backend', 'frontend'], timeoutMs: 60_000, gateTimeoutMs: 60_000, model: null },
  }
  engine.readConfig = () => ({ exists: true, config, tokens: { octo: 'tok', gitlab: undefined }, error: undefined })
  const identity={assignedInstanceId:'inst-rw',instanceId:'inst-rw',roleId:'role-rw',roleVersion:4}
  const node={...identity,id:'implement',taskRole:'implement',deliverable:'change'}
  const execution={id:'default',backend:'dsh'}
  config.repos[0].workflow={execution:{profiles:{default:{backend:'dsh'}},bindings:{}},coordination:{enabled:false}}
  await engine.state.atomic(doc=>{doc.tickets.tkcol={...identity,id:'tkcol',title:'实现订单接口',body:'修改代码并测试',goalId:'g1',repoId:'repo-a',status:'queued',
    workflow:{...identity,execution,node,nodeId:node.id,taskRole:node.taskRole}}})
  const workerCalls = []
  const deps = {
    prepareWorktree: async () => ({ path: '/tmp/wt/tkcol', branch: 'feature/tkcol', baseFound: true, baseSha: 'abc123', reused: false }),
    git: async () => 'abc123',
    runWorker: async options => { workerCalls.push(options); return { sessionId: 'worker-tkcol', timedOut: false, text: '改了 validator 并跑了单测', toolCalls: ['bash', 'edit'] } },
    changedPaths: async () => ['ebs/ebs-ar/src/main/java/X.java'],
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 5, output: 'ok' }),
    hasChanges: async () => true,
    commitAll: async () => ({ sha: 'deadbeef', subject: 'fix: x' }),
    assertSafeWorktree: async () => ({ paths: [] }),
    pushBranch: async () => ({ pushed: true, branch: 'feature/tkcol', sha: 'deadbeef' }),
    freezeCandidate: async ({ baseSha }) => ({ id: 'cand_test', commit: 'cand-commit', tree: 'tree_test', baseSha, files: [], newFiles: [], digest: 'digest_test' }),
    candidateDrift: async () => ({ same: true, changed: [] }),
  }
  const ctx = {
    get(name) {
      if (name === 'agentPresets') return { resolve: async () => ({ id: 'standard', tools: ['write', 'edit', 'bash', 'web_search', 'web_fetch'].map(tool => ({ name: tool })) }) }
      if (name === 'web') return { searchReady: () => true, fetchReady: () => true }
      return undefined
    },
  }
  const run = await executeTicket({ ctx, engine, ticketId: 'tkcol', dryRun: true, deps })
  assert.equal(run.status, 'dry-run', JSON.stringify({ status: run.status, code: run.code, error: run.error, stopReason: run.stopReason }))
  assert.equal(run.route?.deliverable, 'change')
  assert.equal(run.botId, 'instance:inst-rw')
  assert.equal(workerCalls.length, 1)
  assert.equal(run.instanceId,'inst-rw')
  assert.equal(run.roleVersion,4)
})

test('managed specialist permissions follow frozen capability, not business words', () => {
  const base = { ...authority(readonlyBrief,'investigator'), managedRole:true, fixedRole:'specialist',
    deliverable:'report', title:'修改汇率后保存', note:'已核对，等待派发', constraints:['修改日期的测试报告'],
    description:'检查 InvoiceFormPage.tsx；不得执行审批或 EBS 写操作' }
  assert.equal(evaluateRoleGuard(base).status, 'allowed')
  assert.equal(evaluateRoleGuard({...base,deliverable:'change'}).status, 'rejected')
  assert.equal(evaluateRoleGuard({...base,brief:writableBrief}).status, 'rejected')
  assert.equal(evaluateRoleGuard({...base,brief:null}).status, 'needs_review')
})
