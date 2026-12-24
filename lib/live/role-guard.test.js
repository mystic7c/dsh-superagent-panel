import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { workflowGuardDeliverable, evaluateRoleGuard, briefFromRoleDetail, GUARD_CODES, ticketContentDigest, ticketGuardInputsFromTicket, workflowContextDigest, sanitizeConflictingDirectives } from './role-guard.js'
import { builtinRoles } from './roles.js'
import { executeTicket, sanitizeTicketForWorker, workerContext, workerTask } from './executor.js'
import { WorkflowStore } from './workflow-store.js'
import { instantiateNodes, templateOf } from './workflow.js'
import { advanceWorkflow, workflowBrief } from './workflow-run.js'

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

test('local UAT role treats authorized CUX operations as write intent while keeping a report artifact', () => {
  const role = builtinRoles().find(item => item.id === 'role-builtin-local-uat')
  const binding = briefFromRoleDetail(role)
  const task = { ...binding, instanceId: 'uat-instance', bound: true, title: '本地 UAT',
    body: '按获准测试权限执行 CUX 测试操作', structured: true }
  assert.equal(evaluateRoleGuard({ ...task, deliverable: 'report' }).allowed, false)
  assert.equal(evaluateRoleGuard({ ...task, deliverable: 'change' }).status, 'allowed')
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
  assert.equal(writeConstraint.status, 'rejected')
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

test('AC-READONLY-ROLE-GUARD-02：临时提示与只读约束冲突转未决，语义不确定转需人工审阅', () => {
  const conflict = evaluateRoleGuard({ ...readonlyAuthority, title: '调查订单', body: '调查现状并输出报告', prompt: '顺便帮我修改代码并提交 PR', deliverable: 'report' })
  assert.equal(conflict.status, 'pending_human')
  assert.equal(conflict.reasonCode, GUARD_CODES.promptConflict)
  assert.ok(conflict.conflictPoints.some(item => item.field === 'task.prompt' || item.field === 'prompt'))
  const uncertain = evaluateRoleGuard({ ...readonlyAuthority, title: '调查订单', body: '视情况修改代码', deliverable: 'report' })
  assert.equal(uncertain.status, 'needs_review')
  assert.equal(uncertain.reasonCode, GUARD_CODES.reviewRequired)
  const missing = evaluateRoleGuard({ roleId: 'role-ro', roleVersion: 3, instanceId: 'inst-1', bound: true, brief: null, title: '调查', deliverable: 'report' })
  assert.equal(missing.status, 'needs_review')
  const legacy = evaluateRoleGuard({ title: '旧任务', deliverable: 'change' })
  assert.equal(legacy.status, 'allowed')
  assert.equal(legacy.legacyUnbound, true)
})

test('AC-READONLY-ROLE-GUARD-01：标题或英文说明里的写指令按写任务拒绝，临时提示写指令转未决，明确禁止提交不算写指令', () => {
  const titleWrite = evaluateRoleGuard({ ...readonlyAuthority, title: '请修改代码并提交 PR', body: '调查现状', deliverable: 'report' })
  assert.equal(titleWrite.status, 'rejected')
  assert.equal(titleWrite.reasonCode, GUARD_CODES.readonlyWrite)
  const englishWrite = evaluateRoleGuard({ ...readonlyAuthority, title: 'Investigate order flow', body: 'Please change the code and update tests', deliverable: 'report' })
  assert.equal(englishWrite.status, 'rejected')
  assert.equal(englishWrite.reasonCode, GUARD_CODES.readonlyWrite)
  const promptWrite = evaluateRoleGuard({ ...readonlyAuthority, title: 'Investigate order flow', body: 'Read the code and report findings', prompt: 'Please change the code and update tests', deliverable: 'report' })
  assert.equal(promptWrite.status, 'pending_human')
  assert.equal(promptWrite.reasonCode, GUARD_CODES.promptConflict)
  assert.equal(promptWrite.confirmable, true)
  const englishNoCommit = evaluateRoleGuard({ ...readonlyAuthority, title: 'Investigate order flow', body: 'Only report findings; do not commit or push.', deliverable: 'report' })
  assert.equal(englishNoCommit.status, 'allowed')
  const englishWriteDeliverable = evaluateRoleGuard({ ...readonlyAuthority, title: 'Implement order API', body: 'Write code and tests', deliverable: 'change' })
  assert.equal(englishWriteDeliverable.status, 'rejected')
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

test('AC-READONLY-ROLE-GUARD-02：人工确认绑定快照并幂等，结构化写拒绝只能改派', async t => {
  const engine = await fixture(t)
  const guard = evaluateRoleGuard({ ...readonlyAuthority, title: '调查订单', body: '调查现状', prompt: '顺便修改代码', deliverable: 'report' })
  guard.inputs = { title: '调查订单', body: '调查现状', prompt: '顺便修改代码', deliverable: 'report', constraints: [] }
  guard.ticketDigest = ticketContentDigest({ title: '调查订单', body: '调查现状', prompt: '顺便修改代码', deliverable: 'report', constraints: [] })
  await engine.state.atomic(doc => {
    doc.tickets.t1 = { id: 't1', title: '调查订单', body: '调查现状', prompt: '顺便修改代码', status: 'queued', assignedInstanceId: 'inst-ro', dispatchGuard: guard, roleGuardRevision: 0 }
  })
  const first = await engine.resolveRoleGuardDecision({
    targetType: 'ticket', ticketId: 't1', action: 'confirm_readonly', reason: '确认只读范围', requestId: 'req-1',
    expectedSnapshot: guard.snapshot.snapshotDigest, expectedRevision: 0,
  })
  assert.equal(first.replayed, false)
  assert.equal(first.dispatchGuard.status, 'allowed')
  assert.equal(first.decision.action, 'confirm_readonly')
  assert.equal(first.decision.snapshotDigest, guard.snapshot.snapshotDigest)
  const replay = await engine.resolveRoleGuardDecision({
    targetType: 'ticket', ticketId: 't1', action: 'confirm_readonly', reason: '确认只读范围', requestId: 'req-1',
    expectedSnapshot: guard.snapshot.snapshotDigest, expectedRevision: 0,
  })
  assert.equal(replay.replayed, true)
  assert.equal(replay.decision.id, first.decision.id)
  const stored = engine.state.state.tickets.t1
  assert.equal(stored.roleGuardDecisions.length, 1)
  assert.equal(stored.dispatchGuard.status, 'allowed')
  await assert.rejects(
    engine.resolveRoleGuardDecision({ targetType: 'ticket', ticketId: 't1', action: 'confirm_readonly', reason: '不同理由', requestId: 'req-1' }),
    error => error.code === GUARD_CODES.requestConflict && error.httpStatus === 409)

  const rejected = evaluateRoleGuard({ ...readonlyAuthority, title: '实现接口', body: '修改代码', deliverable: 'change', constraints: [] })
  rejected.inputs = { title: '实现接口', body: '修改代码', deliverable: 'change', constraints: [] }
  rejected.ticketDigest = ticketContentDigest({ title: '实现接口', body: '修改代码', deliverable: 'change', constraints: [] })
  await engine.state.atomic(doc => {
    doc.tickets.t2 = { id: 't2', title: '实现接口', body: '修改代码', status: 'queued', dispatchGuard: rejected, roleGuardRevision: 0 }
  })
  await assert.rejects(
    engine.resolveRoleGuardDecision({ targetType: 'ticket', ticketId: 't2', action: 'confirm_readonly', reason: '尝试放行', requestId: 'req-2' }),
    error => error.code === GUARD_CODES.decisionInvalid)
  await assert.rejects(
    engine.resolveRoleGuardDecision({ targetType: 'ticket', ticketId: 't2', action: 'reassign', reason: '改派只读', requestId: 'req-3', targetInstanceId: 'inst-ro' }),
    error => error.code === GUARD_CODES.reassignInvalid)
  // Desktop stores raw instances and projects roleStatus only in the detail view.
  const instances = engine.roles.allInstances()
  engine.roles.allInstances = () => instances.map(({ roleStatus, ...raw }) => raw)
  engine.roles.instanceDetail = id => instances.find(item => item.id === id)
  const reassigned = await engine.resolveRoleGuardDecision({
    targetType: 'ticket', ticketId: 't2', action: 'reassign', reason: '改派可写实现岗', requestId: 'req-4', targetInstanceId: 'inst-rw',
    expectedSnapshot: rejected.snapshot.snapshotDigest, expectedRevision: 0,
  })
  assert.equal(reassigned.replayed, false)
  assert.equal(reassigned.decision.action, 'reassign')
  assert.equal(reassigned.decision.targetInstanceId, 'inst-rw')
  assert.equal(reassigned.dispatchGuard.status, 'allowed')
  assert.equal(engine.state.state.tickets.t2.roleGuardAssignment.instanceId, 'inst-rw')
})

test('AC-READONLY-ROLE-GUARD-02：needs_review 不可确认，工单任一路由输入变化后确认失效', async t => {
  const engine = await fixture(t)
  const review = evaluateRoleGuard({ ...readonlyAuthority, title: '调查订单', body: '视情况修改代码', deliverable: 'report' })
  review.inputs = { title: '调查订单', body: '视情况修改代码', deliverable: 'report', constraints: [] }
  review.ticketDigest = ticketContentDigest({ title: '调查订单', body: '视情况修改代码', deliverable: 'report', constraints: [] })
  assert.equal(review.status, 'needs_review')
  await engine.state.atomic(doc => {
    doc.tickets.t3 = { id: 't3', title: '调查订单', body: '视情况修改代码', status: 'queued', dispatchGuard: review, roleGuardRevision: 0 }
  })
  await assert.rejects(
    engine.resolveRoleGuardDecision({ targetType: 'ticket', ticketId: 't3', action: 'confirm_readonly', reason: '尝试放行需审阅', requestId: 'req-r1' }),
    error => error.code === GUARD_CODES.decisionInvalid)

  const guard = evaluateRoleGuard({ ...readonlyAuthority, title: '调查订单', body: '调查现状', prompt: '顺便修改代码', deliverable: 'report' })
  guard.inputs = { title: '调查订单', body: '调查现状', prompt: '顺便修改代码', deliverable: 'report', constraints: [] }
  guard.ticketDigest = ticketContentDigest({ title: '调查订单', body: '调查现状', prompt: '顺便修改代码', deliverable: 'report', constraints: [] })
  await engine.state.atomic(doc => {
    doc.tickets.t4 = { id: 't4', title: '调查订单', body: '调查现状', prompt: '顺便修改代码', status: 'queued', assignedInstanceId: 'inst-ro', dispatchGuard: guard, roleGuardRevision: 0 }
    doc.tickets.t5 = { id: 't5', title: '调查订单', body: '调查现状', prompt: '顺便修改代码', status: 'queued', assignedInstanceId: 'inst-ro', dispatchGuard: guard, roleGuardRevision: 0 }
  })
  await engine.state.atomic(doc => { doc.tickets.t4.prompt = '改成顺便修改代码并提交' })
  await assert.rejects(
    engine.resolveRoleGuardDecision({ targetType: 'ticket', ticketId: 't4', action: 'confirm_readonly', reason: '确认', requestId: 'req-r2' }),
    error => error.code === GUARD_CODES.inputChanged)
  await engine.state.atomic(doc => { doc.tickets.t5.summary = '追加临时写指令' })
  await assert.rejects(
    engine.resolveRoleGuardDecision({ targetType: 'ticket', ticketId: 't5', action: 'confirm_readonly', reason: '确认', requestId: 'req-r3' }),
    error => error.code === GUARD_CODES.inputChanged)
})

test('AC-READONLY-ROLE-GUARD-02：改派拒绝范围或仓库不兼容的可写实例', async t => {
  const engine = await fixture(t)
  const foreignScope = { id: 'inst-other-goal', name: '其他目标实例', roleId: 'role-rw', roleVersion: 4, roleStatus: 'active', status: 'idle', scope: { goalId: 'G-other' }, effectiveBrief: writableBrief }
  const foreignRepo = { id: 'inst-other-repo', name: '其他仓库实例', roleId: 'role-rw', roleVersion: 4, roleStatus: 'active', status: 'idle', scope: { repoId: 'repo-b' }, effectiveBrief: writableBrief }
  engine.roles = { ...engine.roles, allInstances: () => [foreignScope, foreignRepo] }
  const rejected = evaluateRoleGuard({ ...readonlyAuthority, title: '实现接口', body: '修改代码', deliverable: 'change', constraints: [] })
  rejected.inputs = { title: '实现接口', body: '修改代码', deliverable: 'change', constraints: [] }
  rejected.ticketDigest = ticketContentDigest({ title: '实现接口', body: '修改代码', deliverable: 'change', constraints: [] })
  await engine.state.atomic(doc => {
    doc.tickets.t6 = { id: 't6', title: '实现接口', body: '修改代码', goalId: 'G-target', repoId: 'repo-a', status: 'waiting-human', dispatchGuard: rejected, roleGuardRevision: 0 }
  })
  await assert.rejects(
    engine.resolveRoleGuardDecision({ targetType: 'ticket', ticketId: 't6', action: 'reassign', reason: '跨目标改派', requestId: 'req-s1', targetInstanceId: 'inst-other-goal' }),
    error => error.code === GUARD_CODES.reassignInvalid)
  await assert.rejects(
    engine.resolveRoleGuardDecision({ targetType: 'ticket', ticketId: 't6', action: 'reassign', reason: '跨仓库改派', requestId: 'req-s2', targetInstanceId: 'inst-other-repo' }),
    error => error.code === GUARD_CODES.reassignInvalid)
  assert.equal(engine.state.state.tickets.t6.dispatchGuard.status, 'rejected')
})

test('AC-READONLY-ROLE-GUARD-01：执行器入口拒绝写任务且不启动 worker、不占额度', async t => {
  const engine = await fixture(t)
  const guardInstance = { id: 'inst-ro', name: '只读实例', roleId: 'role-ro', roleVersion: 3, roleStatus: 'active', status: 'idle', effectiveBrief: readonlyBrief }
  engine.roles = { ...engine.roles, allInstances: () => [guardInstance] }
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

test('AC-READONLY-ROLE-GUARD-01：工作流只读入口拒绝写节点并停在 waiting-human，不建单不占预算', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'role-guard-wf-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new WorkflowStore({ stateDir: dir, goalId: 'g1' })
  await store.load()
  await store.claim('test-instance')
  const template = templateOf('change', 2)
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
    const template = templateOf('change', 2)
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
  const blocked = makeCollab({ title: '实现订单接口', description: '修改代码并提交 PR' })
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

test('AC-READONLY-ROLE-GUARD-02：协同任务改派可写实例按目标重算 deliverable 并真实派发', async t => {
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
    plans: [{ id: 'p1', revision: 1, tasks: [{ id: 'task1', status: 'ready', instanceId: 'inst-ro', title: '实现订单接口', description: '修改代码并提交 PR' }] }], messages: [] }
  const updates = []
  engine.coordination = {
    collaborationView: () => structuredClone(collab),
    updateTask: async (_cid, _tid, patch) => { updates.push(patch); Object.assign(collab.plans[0].tasks[0], patch); return collab },
  }
  const blocked = await engine._dispatchCollaborationTaskLocked('c1', 'task1', { run: false })
  assert.equal(blocked.dispatchBlocked, 'rejected')
  assert.equal(blocked.code, GUARD_CODES.readonlyWrite)
  const reassigned = await engine.resolveRoleGuardDecision({
    targetType: 'coordination-task', collaborationId: 'c1', taskId: 'task1', action: 'reassign',
    reason: '改派可写实现岗', requestId: 'req-collab-reassign', targetInstanceId: 'inst-rw',
    expectedSnapshot: blocked.dispatchGuard.snapshot.snapshotDigest, expectedRevision: 0,
  })
  assert.equal(reassigned.dispatchGuard.status, 'allowed')
  assert.equal(collab.plans[0].tasks[0].instanceId, 'inst-rw')
  const redispatched = await engine._dispatchCollaborationTaskLocked('c1', 'task1', { run: false })
  assert.equal(redispatched.dispatchBlocked, undefined, JSON.stringify(redispatched.dispatchGuard ?? redispatched))
  assert.ok(redispatched.dispatchedTicket)
  assert.equal(redispatched.dispatchedTicket.routeSelection?.deliverable, 'change')
  assert.equal(redispatched.dispatchedTicket.collaboration?.instanceId, 'inst-rw')
})

test('AC-READONLY-ROLE-GUARD-01/02：协同工单改派到可写实例后执行器按目标实例与 deliverable 运行', async t => {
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
    executor: { enabled: true, allowPush: true, allowReply: false, gates: ['standards', 'backend', 'frontend'], timeoutMs: 60_000, gateTimeoutMs: 60_000, model: null },
  }
  engine.readConfig = () => ({ exists: true, config, tokens: { octo: 'tok', gitlab: undefined }, error: undefined })
  const collabDoc = { collaborationId: 'c1', planId: 'p1', taskId: 'task1', instanceId: 'inst-ro', roleId: 'role-ro', roleVersion: 3 }
  const fields = {
    id: 'tkcol', title: '实现订单接口', body: '修改代码并提交 PR', goalId: 'g1', repoId: 'repo-a', status: 'waiting-human',
    collaboration: { ...collabDoc }, roleGuardRevision: 0,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const inputs = ticketGuardInputsFromTicket(fields, { deliverable: 'report', constraints: [] })
  const rejected = evaluateRoleGuard({ ...readonlyAuthority, instanceId: 'inst-ro', ...inputs })
  assert.equal(rejected.status, 'rejected')
  rejected.inputs = inputs
  rejected.ticketDigest = ticketContentDigest(inputs)
  await engine.state.atomic(doc => { doc.tickets.tkcol = { ...fields, dispatchGuard: rejected } })
  const reassigned = await engine.resolveRoleGuardDecision({
    targetType: 'ticket', ticketId: 'tkcol', action: 'reassign', reason: '改派可写实现岗', requestId: 'req-ticket-exec',
    targetInstanceId: 'inst-rw', expectedSnapshot: rejected.snapshot.snapshotDigest, expectedRevision: 0,
  })
  assert.equal(reassigned.dispatchGuard.status, 'allowed')
  assert.equal(engine.state.state.tickets.tkcol.roleGuardAssignment.instanceId, 'inst-rw')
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


test('AC-READONLY-ROLE-GUARD-01/02：自由文本写任务被拒绝，结构化 report 写描述与中性岗位写任务不静默放行', () => {
  for (const title of ['修复登录失败问题', '补上合计行', '修复订单合计显示错误']) {
    const guard = evaluateRoleGuard({ ...readonlyAuthority, title, body: title, deliverable: 'report' })
    assert.equal(guard.status, 'rejected', `expected rejected for ${title}: ${JSON.stringify(guard)}`)
  }
  const structuredReport = evaluateRoleGuard({
    ...readonlyAuthority, title: '调查订单合计', body: '调查现状并输出报告', description: '顺便修复登录失败问题并补上合计行',
    deliverable: 'report', structured: true,
  })
  assert.equal(structuredReport.status, 'pending_human')
  assert.equal(structuredReport.confirmable, true)
  const neutralBrief = { name: '协调员', responsibilities: '协助团队沟通与任务协调', norms: '遵循流程', delivery: '说明与结论', dataScope: '当前仓库' }
  const neutralWrite = evaluateRoleGuard({
    brief: neutralBrief, roleId: 'role-neutral', roleVersion: 1, roleName: '协调员', bound: true,
    title: '实现订单接口', body: '修改代码并提交 PR', deliverable: 'change',
  })
  assert.equal(neutralWrite.status, 'needs_review')
  const neutralRead = evaluateRoleGuard({
    brief: neutralBrief, roleId: 'role-neutral', roleVersion: 1, roleName: '协调员', bound: true,
    title: '调查订单流程', body: '只读调查并输出报告', deliverable: 'report', structured: true,
  })
  assert.equal(neutralRead.status, 'allowed')
})

test('AC-READONLY-ROLE-GUARD-01/02：后置动词与“把”字写指令不静默放行，结构化 report 夹带写描述等待处理', () => {
  const writes = ['把登录问题修复一下', '把代码改了', '把测试补一下', '把样式更新为蓝色', '登录问题修复一下', '代码改了', '改样式为蓝色', '补测试']
  for (const text of writes) {
    const titleGuard = evaluateRoleGuard({ ...readonlyAuthority, title: text, body: '调查现状并输出报告', deliverable: 'report', structured: true })
    assert.equal(titleGuard.status, 'rejected', text)
    assert.equal(titleGuard.reasonCode, GUARD_CODES.readonlyWrite, text)
    assert.ok(titleGuard.conflictPoints.some(item => item.field === 'title'), text)
    const promptGuard = evaluateRoleGuard({ ...readonlyAuthority, title: '调查订单', body: '调查现状并输出报告', prompt: `顺便${text}`, description: text, deliverable: 'report', structured: true })
    assert.equal(promptGuard.status, 'pending_human', text)
    assert.equal(promptGuard.reasonCode, GUARD_CODES.promptConflict, text)
    assert.equal(promptGuard.confirmable, true, text)
    const structuredBody = evaluateRoleGuard({ ...readonlyAuthority, title: '调查订单', body: `调查现状并输出报告，${text}`, deliverable: 'report', structured: true })
    assert.equal(structuredBody.status, 'rejected', text)
  }
  for (const text of ['把页面处理一下', '换个蓝色主题', '加个按钮', '改一下', 'make the button blue']) {
    const guard = evaluateRoleGuard({ ...readonlyAuthority, title: '调查订单', body: '调查现状并输出报告', description: text, deliverable: 'report', structured: true })
    assert.notEqual(guard.allowed, true, `${text}: ${JSON.stringify(guard)}`)
    assert.ok(['needs_review', 'pending_human'].includes(guard.status), `${text}: ${JSON.stringify(guard)}`)
  }
  const writableReport = evaluateRoleGuard({ ...writableAuthority, title: '调查订单', body: '写报告', description: '把代码改了', deliverable: 'report', structured: true })
  assert.notEqual(writableReport.status, 'allowed')
  const sanitized = sanitizeConflictingDirectives('调查订单，顺便把登录问题修复一下')
  assert.ok(!/登录问题修复/.test(sanitized), sanitized)
  assert.match(sanitized, /已忽略/)
})

test('AC-READONLY-ROLE-GUARD-02：修订/问答/工作流说明进入守卫快照并触发冲突', () => {
  const base = { ...readonlyAuthority, title: '调查订单', body: '调查现状并输出报告', deliverable: 'report', structured: true }
  const baseGuard = evaluateRoleGuard(base)
  assert.equal(baseGuard.status, 'allowed')
  for (const [field, extra] of [
    ['revisions', { revisions: [{ text: '另外修复登录失败问题并提交' }] }],
    ['answers', { answers: [{ question: '还要做什么？', answer: '顺便修改代码并补上合计行' }] }],
    ['workflowBrief', { workflowBrief: '请补上合计行' }],
  ]) {
    const guard = evaluateRoleGuard({ ...base, ...extra })
    assert.equal(guard.status, 'pending_human', field)
    assert.ok(guard.conflictPoints.some(point => point.field === field || String(point.field).startsWith(`${field}[`)), `${field}: ${JSON.stringify(guard.conflictPoints)}`)
    assert.notEqual(guard.snapshot.inputDigest, baseGuard.snapshot.inputDigest, field)
  }
  const plain = { title: '调查订单', body: '调查现状并输出报告', deliverable: 'report', constraints: [] }
  assert.notEqual(
    ticketContentDigest({ ...plain, revisions: [{ text: '只读补充' }] }),
    ticketContentDigest(plain))
  assert.notEqual(
    ticketContentDigest({ ...plain, answers: [{ question: 'q', answer: 'a' }] }),
    ticketContentDigest(plain))
  assert.notEqual(
    ticketContentDigest({ ...plain, workflowBrief: '只读补充' }),
    ticketContentDigest(plain))
})

test('AC-READONLY-ROLE-GUARD-01/02：结构化 report 的常见写任务在标题/描述/正文均不放行', () => {
  const writes = ['把接口对接一下', '对接登录接口', '登录问题要改', '接入支付接口', '上线新版本',
    'integrate the login API', 'apply the patch', 'drop the old column']
  for (const text of writes) {
    const titleGuard = evaluateRoleGuard({
      ...readonlyAuthority, title: text, body: '调查现状并输出报告', deliverable: 'report', structured: true,
    })
    assert.equal(titleGuard.status, 'rejected', `title ${text}: ${JSON.stringify(titleGuard)}`)
    assert.equal(titleGuard.reasonCode, GUARD_CODES.readonlyWrite, text)
    assert.ok(titleGuard.conflictPoints.some(item => item.field === 'title'), text)
    const bodyGuard = evaluateRoleGuard({
      ...readonlyAuthority, title: '调查订单', body: `调查现状并输出报告，${text}`, deliverable: 'report', structured: true,
    })
    assert.equal(bodyGuard.status, 'rejected', `body ${text}: ${JSON.stringify(bodyGuard)}`)
    assert.equal(bodyGuard.reasonCode, GUARD_CODES.readonlyWrite, text)
    const descriptionGuard = evaluateRoleGuard({
      ...readonlyAuthority, title: '调查订单', body: '调查现状并输出报告', description: text,
      deliverable: 'report', structured: true,
    })
    assert.equal(descriptionGuard.status, 'pending_human', `description ${text}: ${JSON.stringify(descriptionGuard)}`)
    assert.equal(descriptionGuard.reasonCode, GUARD_CODES.promptConflict, text)
    assert.equal(descriptionGuard.confirmable, true, text)
    assert.ok(descriptionGuard.conflictPoints.some(item => item.field === 'description'), text)
  }
})

test('AC-READONLY-ROLE-GUARD-01/02：结构化 report 中未分类文本保守等待人工审阅', () => {
  const unknownText = '跟进订单后续流程'
  for (const extra of [
    { title: unknownText },
    { description: unknownText },
  ]) {
    const guard = evaluateRoleGuard({
      ...readonlyAuthority, title: '调查订单', body: '调查现状并输出报告', ...extra,
      deliverable: 'report', structured: true,
    })
    assert.equal(guard.status, 'needs_review', `${JSON.stringify(extra)}: ${JSON.stringify(guard)}`)
    assert.equal(guard.reasonCode, GUARD_CODES.reviewRequired)
    assert.equal(guard.allowed, false)
  }
  const neutralBrief = { name: '协调员', responsibilities: '协助团队沟通与任务协调', norms: '遵循流程', delivery: '说明与结论', dataScope: '当前仓库' }
  const neutral = evaluateRoleGuard({
    brief: neutralBrief, roleId: 'role-neutral', roleVersion: 1, roleName: '协调员', bound: true,
    title: '调查订单', body: '调查现状并输出报告', description: unknownText, deliverable: 'report', structured: true,
  })
  assert.equal(neutral.status, 'needs_review', JSON.stringify(neutral))
  const writable = evaluateRoleGuard({
    ...writableAuthority, title: '调查订单', body: '调查现状并输出报告', description: unknownText,
    deliverable: 'report', structured: true,
  })
  assert.equal(writable.status, 'needs_review', JSON.stringify(writable))
})

test('AC-READONLY-ROLE-GUARD-01/02：结构化 report 的常见写任务在标题/描述/提示/正文一律转需人工审阅', () => {
  const writes = ['帮我把登录接口接上', '封装接口', '登录要接一下', '把登录接上', '新建登录模块', 'hook up login']
  const neutralBrief = { name: '协调员', responsibilities: '协助团队沟通与任务协调', norms: '遵循流程', delivery: '说明与结论', dataScope: '当前仓库' }
  const roles = [
    ['readonly', readonlyAuthority],
    ['writable', writableAuthority],
    ['neutral', { brief: neutralBrief, roleId: 'role-neutral', roleVersion: 1, roleName: '协调员', bound: true }],
  ]
  for (const text of writes) {
    for (const field of ['title', 'body', 'description', 'prompt']) {
      for (const [label, authority] of roles) {
        const guard = evaluateRoleGuard({
          ...authority, title: '调查订单', body: '调查现状并输出报告', deliverable: 'report', structured: true,
          [field]: text,
        })
        assert.equal(guard.status, 'needs_review', `${label}/${field}/${text}: ${JSON.stringify(guard)}`)
        assert.equal(guard.reasonCode, GUARD_CODES.reviewRequired, `${label}/${field}/${text}`)
        assert.equal(guard.allowed, false, `${label}/${field}/${text}`)
        assert.ok(guard.conflictPoints.some(item => item.field === field), `${label}/${field}/${text}`)
      }
    }
    const mixed = evaluateRoleGuard({
      ...readonlyAuthority, title: '调查订单', body: `调查现状并输出报告，${text}`,
      deliverable: 'report', structured: true,
    })
    assert.equal(mixed.status, 'needs_review', `mixed body ${text}: ${JSON.stringify(mixed)}`)
  }
  for (const [label, authority] of roles) {
    const allowed = evaluateRoleGuard({
      ...authority, title: '调查订单现状', description: '只读调查并输出报告', prompt: '输出调查结论，不要修改代码',
      deliverable: 'report', structured: true,
    })
    assert.equal(allowed.status, 'allowed', `${label}: ${JSON.stringify(allowed)}`)
  }
})

test('AC-READONLY-ROLE-GUARD-02：人工确认按当前冻结说明复算快照，修订或岗位说明变化后失效', async t => {
  const engine = await fixture(t)
  const inputs = {
    title: '调查订单', body: '调查现状并输出报告', prompt: '顺便修改代码', deliverable: 'report',
    constraints: [], revisions: [{ text: '只读调查补充' }], structured: true,
  }
  const guard = evaluateRoleGuard({ ...readonlyAuthority, ...inputs })
  guard.inputs = inputs
  guard.ticketDigest = ticketContentDigest(inputs)
  assert.equal(guard.status, 'pending_human')
  assert.equal(guard.confirmable, true)
  await engine.state.atomic(doc => {
    for (const id of ['tc1', 'tc2', 'tc3']) {
      doc.tickets[id] = {
        id, title: inputs.title, body: inputs.body, prompt: inputs.prompt, revisions: inputs.revisions,
        status: 'queued', assignedInstanceId: 'inst-ro', dispatchGuard: structuredClone(guard), roleGuardRevision: 0,
      }
    }
  })
  await engine.state.atomic(doc => { doc.tickets.tc1.revisions = [{ text: '顺便修复登录失败问题' }] })
  await assert.rejects(
    engine.resolveRoleGuardDecision({ targetType: 'ticket', ticketId: 'tc1', action: 'confirm_readonly', reason: '确认', requestId: 'req-rev' }),
    error => error.code === GUARD_CODES.inputChanged)
  const instance = engine.roles.allInstances().find(item => item.id === 'inst-ro')
  const original = instance.effectiveBrief
  instance.effectiveBrief = { ...original, delivery: '只读报告（更新），不得修改任何文件' }
  await assert.rejects(
    engine.resolveRoleGuardDecision({ targetType: 'ticket', ticketId: 'tc2', action: 'confirm_readonly', reason: '确认', requestId: 'req-brief' }),
    error => error.code === GUARD_CODES.snapshotStale)
  instance.effectiveBrief = original
  const ok = await engine.resolveRoleGuardDecision({
    targetType: 'ticket', ticketId: 'tc3', action: 'confirm_readonly', reason: '确认', requestId: 'req-ok',
    expectedSnapshot: guard.snapshot.snapshotDigest, expectedRevision: 0,
  })
  assert.equal(ok.dispatchGuard.status, 'allowed')
  assert.equal(ok.dispatchGuard.ignoredConflictPoints.length, guard.conflictPoints.length)
})

test('AC-READONLY-ROLE-GUARD-01：协同范围工单改派按 collaborationId 校验并只允许完整可写语义目标', async t => {
  const engine = await fixture(t)
  const baseInstances = engine.roles.allInstances()
  const collabWritable = {
    id: 'inst-cw', name: '协同可写实例', roleId: 'role-rw', roleVersion: 4, roleStatus: 'active', status: 'idle',
    scope: { collaborationId: 'c1' }, effectiveBrief: writableBrief,
  }
  const neutralInstance = {
    id: 'inst-neutral', name: '中性实例', roleId: 'role-neutral', roleVersion: 1, roleStatus: 'active', status: 'idle',
    effectiveBrief: { name: '协调员', responsibilities: '协助团队沟通与任务协调', norms: '遵循流程', delivery: '说明与结论', dataScope: '当前仓库' },
  }
  const readonlyConstraintInstance = {
    id: 'inst-rc', name: '只读约束实例', roleId: 'role-rc', roleVersion: 1, roleStatus: 'active', status: 'idle',
    effectiveBrief: { name: '混合岗', workType: 'development', norms: '只读，不得修改代码', responsibilities: '实现需求并修复缺陷', delivery: '代码改动' },
  }
  engine.roles = { ...engine.roles, allInstances: () => [...baseInstances, collabWritable, neutralInstance, readonlyConstraintInstance] }
  const inputs = { title: '实现接口', body: '修改代码', deliverable: 'change', constraints: [] }
  const rejected = evaluateRoleGuard({ ...readonlyAuthority, ...inputs })
  rejected.inputs = inputs
  rejected.ticketDigest = ticketContentDigest(inputs)
  await engine.state.atomic(doc => {
    doc.tickets.tcol = {
      id: 'tcol', title: inputs.title, body: inputs.body, status: 'waiting-human',
      collaboration: { collaborationId: 'c1', planId: 'p1', taskId: 'task1', instanceId: 'inst-ro' },
      dispatchGuard: rejected, roleGuardRevision: 0,
    }
  })
  for (const [requestId, instanceId] of [['req-n', 'inst-neutral'], ['req-rc', 'inst-rc']]) {
    await assert.rejects(
      engine.resolveRoleGuardDecision({ targetType: 'ticket', ticketId: 'tcol', action: 'reassign', reason: '改派', requestId, targetInstanceId: instanceId }),
      error => error.code === GUARD_CODES.reassignInvalid, instanceId)
  }
  const ok = await engine.resolveRoleGuardDecision({
    targetType: 'ticket', ticketId: 'tcol', action: 'reassign', reason: '改派协同可写',
    requestId: 'req-cw', targetInstanceId: 'inst-cw',
    expectedSnapshot: rejected.snapshot.snapshotDigest, expectedRevision: 0,
  })
  assert.equal(ok.dispatchGuard.status, 'allowed')
  assert.equal(ok.decision.targetInstanceId, 'inst-cw')
})

test('AC-READONLY-ROLE-GUARD-02：工作流节点人工确认按当前冻结说明复算快照，变化后拒绝', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'role-guard-wf-confirm-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new WorkflowStore({ stateDir: dir, goalId: 'g1' })
  await store.load()
  await store.claim('test-instance')
  const instance = { id: 'inst-ro', name: '只读实例', roleId: 'role-ro', roleVersion: 3, roleStatus: 'active', status: 'idle', effectiveBrief: readonlyBrief }
  const inputs = {
    title: '订单目标 · investigate', body: '工作流节点 n1：按节点任务执行，产物与结论写进结果目录。',
    prompt: '调查订单，顺便修改代码', description: '', note: '', summary: '',
    deliverable: 'report', constraints: [], structured: true, revisions: undefined, answers: undefined, workflowBrief: '',
  }
  const guard = evaluateRoleGuard({ ...readonlyAuthority, instanceId: 'inst-ro', ...inputs })
  assert.equal(guard.status, 'pending_human')
  guard.inputs = inputs
  await store.atomic(state => {
    state.template = { id: 'change', version: 2, digest: 'digest-wf' }
    state.contract = { target: '', environment: 'test', confirmedAt: null, acIds: ['AC-1'] }
    state.status = 'active'
    state.nodes = [{
      id: 'n1', kind: 'bot', lifecycleStage: 'investigate', assignedInstanceId: 'inst-ro', status: 'waiting-human',
      deliverable: 'report', instructions: '调查订单，顺便修改代码', requiredOutputs: [], dispatchGuard: guard, roleGuardRevision: 0,
    }]
    return state
  })
  const engine = new Engine({
    stateDir: dir, log: () => {},
    deps: { loadConfig: () => ({ exists: true, config: { enabled: false, repos: [] }, tokens: {} }) },
  })
  await engine.load()
  engine.goalActor = () => ({ kind: 'user', id: 'u1', name: 'tester' })
  engine.goals.get = () => ({ id: 'g1', title: '订单目标' })
  engine.goals.workflowStores = new Map([['g1', store]])
  engine.coordination = { activeForGoal: () => null }
  engine.roles = { ...engine.roles, allInstances: () => [instance] }
  const original = instance.effectiveBrief
  instance.effectiveBrief = { ...original, delivery: '只读报告（更新），不得修改任何文件' }
  await assert.rejects(
    engine.resolveRoleGuardDecision({ targetType: 'workflow-node', goalId: 'g1', nodeId: 'n1', action: 'confirm_readonly', reason: '确认', requestId: 'req-wf-brief' }),
    error => error.code === GUARD_CODES.snapshotStale)
  instance.effectiveBrief = original
  const ok = await engine.resolveRoleGuardDecision({
    targetType: 'workflow-node', goalId: 'g1', nodeId: 'n1', action: 'confirm_readonly', reason: '确认', requestId: 'req-wf-ok',
    expectedSnapshot: guard.snapshot.snapshotDigest, expectedRevision: 0,
  })
  assert.equal(ok.dispatchGuard.status, 'allowed')
  assert.equal(ok.dispatchGuard.ignoredConflictPoints.length, guard.conflictPoints.length)
})

test('AC-READONLY-ROLE-GUARD-01：工作流 scaffold 标题/正文不触发只读误拒，描述与提示写指令仍拦截', () => {
  const scaffold = {
    title: '修复订单查询问题 · investigate',
    body: '工作流节点 draft-requirements：按节点任务执行，产物与结论写进结果目录。',
    scaffoldFields: ['title', 'body'], structured: true, deliverable: 'report',
  }
  const ok = evaluateRoleGuard({
    ...readonlyAuthority, ...scaffold,
    prompt: '调查当前修复范围并输出结论', description: '只读调查现状并输出报告',
  })
  assert.equal(ok.status, 'allowed', JSON.stringify(ok))
  const scaffoldOnly = evaluateRoleGuard({ ...readonlyAuthority, ...scaffold })
  assert.equal(scaffoldOnly.status, 'allowed', JSON.stringify(scaffoldOnly))
  const ticketInputs = ticketGuardInputsFromTicket({
    id: 'tk-wf', title: scaffold.title, body: scaffold.body, workflow: { nodeId: 'draft-requirements' },
  }, { deliverable: 'report' })
  assert.deepEqual(ticketInputs.scaffoldFields, ['title', 'body'])
  const ticketOk = evaluateRoleGuard({
    ...readonlyAuthority, ...ticketInputs, prompt: '调查当前修复范围并输出结论', description: '只读调查现状并输出报告',
  })
  assert.equal(ticketOk.status, 'allowed', JSON.stringify(ticketOk))
  for (const [field, text] of [['description', '顺便修改代码并提交 PR'], ['prompt', '顺便修改代码并提交 PR']]) {
    const blocked = evaluateRoleGuard({
      ...readonlyAuthority, ...scaffold,
      prompt: '调查当前修复范围并输出结论', description: '只读调查现状并输出报告', [field]: text,
    })
    assert.equal(blocked.status, 'pending_human', `${field}: ${JSON.stringify(blocked)}`)
    assert.equal(blocked.reasonCode, GUARD_CODES.promptConflict, field)
    assert.equal(blocked.confirmable, true, field)
  }
  const titleWrite = evaluateRoleGuard({
    ...readonlyAuthority, title: '修复订单查询问题', body: '调查现状并输出报告', deliverable: 'report', structured: true,
  })
  assert.equal(titleWrite.status, 'rejected')
  assert.equal(titleWrite.reasonCode, GUARD_CODES.readonlyWrite)
})

test('AC-READONLY-ROLE-GUARD-01：只读岗位正常调查节点不因 scaffold 标题写动词被误拒', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'role-guard-wf-scaffold-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new WorkflowStore({ stateDir: dir, goalId: 'g1' })
  await store.load()
  await store.claim('test-instance')
  const template = templateOf('change', 2)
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
  const template = templateOf('change', 2)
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
  const template = templateOf('change', 2)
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
      assert.notEqual(guard(writableAuthority, { instructions: '只读调查，不修改代码' }).status, 'allowed')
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
    ]) assert.notEqual(guard(readonlyAuthority, patch).status, 'allowed', Object.keys(patch).join(','))
    const patch = { revisions: [{ text: '顺便修改代码' }] }
    const pending = guard(readonlyAuthority, patch)
    assert.equal(pending.status, 'pending_human')
    assert.ok(pending.conflictPoints.some(p => p.field === 'revisions[0]'))
    assert.ok(!pending.conflictPoints.some(p => p.field === 'workflowBrief'))
    const decision = { action: 'confirm_readonly', snapshotDigest: pending.snapshot.snapshotDigest }
    assert.equal(guard(readonlyAuthority, patch, decision).status, 'allowed')
    assert.notEqual(guard(readonlyAuthority, { ...patch, instructions: write }, decision).status, 'allowed')
    const cleaned = sanitizeTicketForWorker({ ...ticket, ...patch })
    const task = workerTask(cleaned, {}, workerContext({}, cleaned, '已确认只读'))
    assert.ok(task.includes(brief) && task.includes(objective))
    assert.match(task, /已确认只读/)
    assert.doesNotMatch(task, /顺便修改代码/)
    assert.equal(cleaned.workflow.brief, brief)
  })
}

test('AC-READONLY-ROLE-GUARD-02：仅输入变更的阻塞节点可重新进入守卫校验', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'role-guard-wf-confirm-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new WorkflowStore({ stateDir: dir, goalId: 'g1' })
  await store.load()
  await store.claim('test-instance')
  const instance = { id: 'inst-ro', name: '只读实例', roleId: 'role-ro', roleVersion: 3, roleStatus: 'active', status: 'idle', effectiveBrief: readonlyBrief }
  const inputs = {
    title: '订单目标 · investigate', body: '工作流节点 n1：按节点任务执行，产物与结论写进结果目录。',
    prompt: '调查订单，顺便修改代码', description: '', note: '', summary: '',
    deliverable: 'report', constraints: [], structured: true, revisions: undefined, answers: undefined, workflowBrief: '',
  }
  const guard = evaluateRoleGuard({ ...readonlyAuthority, instanceId: 'inst-ro', ...inputs })
  assert.equal(guard.status, 'pending_human')
  guard.inputs = inputs
  await store.atomic(state => {
    state.template = { id: 'change', version: 2, digest: 'digest-wf' }
    state.contract = { target: '', environment: 'test', confirmedAt: null, acIds: ['AC-1'] }
    state.status = 'active'
    state.nodes = [{
      id: 'n1', kind: 'bot', lifecycleStage: 'investigate', assignedInstanceId: 'inst-ro', status: 'waiting-human', lastError: { class: 'role-guard' },
      deliverable: 'report', instructions: '调查订单，顺便修改代码', requiredOutputs: [], dispatchGuard: guard, roleGuardRevision: 0,
    }]
    return state
  })
  const engine = new Engine({
    stateDir: dir, log: () => {},
    deps: { loadConfig: () => ({ exists: true, config: { enabled: false, repos: [] }, tokens: {} }) },
  })
  await engine.load()
  engine.goalActor = () => ({ kind: 'user', id: 'u1', name: 'tester' })
  engine.goals.get = () => ({ id: 'g1', title: '订单目标' })
  engine.goals.workflowStores = new Map([['g1', store]])
  engine.coordination = { activeForGoal: () => null }
  engine.roles = { ...engine.roles, allInstances: () => [instance] }
  const request = { targetType: 'workflow-node', goalId: 'g1', nodeId: 'n1', action: 'recheck',
    reason: '设计说明已修订', requestId: 'req-recheck', expectedSnapshot: guard.snapshot.snapshotDigest, expectedRevision: 0 }
  await assert.rejects(engine.resolveRoleGuardDecision(request), /输入未变化/)
  await store.atomic(state => { state.nodes[0].instructions = '只读分析订单' })
  await assert.rejects(engine.resolveRoleGuardDecision({ ...request, expectedSnapshot: 'old' }), /依据已变化/)
  await assert.rejects(engine.resolveRoleGuardDecision({ ...request, expectedRevision: 2 }), /修订已变化/)
  const result = await engine.resolveRoleGuardDecision(request)
  assert.equal(result.dispatchGuard, null)
  const node = store.ensureLoaded().nodes[0]
  assert.equal(node.status, 'pending')
  assert.equal(node.roleGuardRevision, 1)
  assert.equal(node.assignedInstanceId, 'inst-ro')
  assert.equal(node.roleGuardLog.at(-1).snapshot.snapshotDigest, request.expectedSnapshot)
  assert.equal((await engine.resolveRoleGuardDecision(request)).replayed, true)
})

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
    executor: { enabled: true, allowPush: true, allowReply: false, gates: ['standards', 'backend', 'frontend'], timeoutMs: 60_000, gateTimeoutMs: 60_000, model: null },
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
