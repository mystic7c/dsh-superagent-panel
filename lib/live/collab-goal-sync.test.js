import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import {
  bridgeWorkflowCollaboration, workflowNodeEventMergeKey, workflowNodeSnapshot,
} from './collab-exec.js'
import { WorkflowStore } from './workflow-store.js'
import { instantiateNodes, templateOf } from './workflow.js'
import { advanceWorkflow, inputDigestsOf } from './workflow-run.js'
import { installLegacyDecisionDefaults } from './legacy-decision-defaults.js'

installLegacyDecisionDefaults()

async function fixture(t, { policy = {}, budget = null, deps = {}, finish = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'collab-goal-sync-'))
  await mkdir(join(root, 'repo', 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'repo', 'docs/specs/use-cases/one.md'),
    '## UC-ONE 一\nAC-ONE-1\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-ONE-1 | 一 | 场景 | 动作 | 预期 | 单测 |\n')
  await writeFile(join(root, 'live.json'), JSON.stringify({
    enabled: false, repos: [{ id: 'web', name: 'Web', repo: join(root, 'repo') }],
  }))
  const engine = new Engine({ stateDir: root, log: () => {}, ...(Object.keys(deps).length ? { deps } : {}) })
  await engine.load()
  engine.coordination.evaluateEvidence = input => ({ outcome: 'passed', goalId: input?.goalId ?? goalId,
    planId: input?.planId ?? '', planRevision: Number(input?.planRevision ?? 0), target: input?.target ?? '',
    acs: [{ acId: 'AC-ONE-1', state: 'passed', validity: 'current', evidenceRefs: [] }] })
  const opened = await engine.openGoal({ objective: '协同目标一', repo: 'web', env: 'uat' })
  const goalId = opened.id ?? opened.projection?.id ?? engine.goals.list()[0].id
  const collab = await engine.createCollaboration({
    goalId, title: '目标协同', ...(budget ? { budget } : {}),
  })
  await engine.collaborationAction(collab.id, 'policy.set', {
    autoWake: false, autoRun: false, autoDispatch: false, autoAcceptConclusion: false, autoAdopt: [],
    ...policy,
  })
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '实现与复核',
    tasks: [
      { key: 'implement', title: '实现改动', roleId: 'role-builtin-implementer',
        nodeId: 'implement', taskRole: 'implement', proposedInstance: { name: '实现者' } },
      { key: 'review', title: '独立复核', roleId: 'role-builtin-reviewer', dependsOn: ['implement'],
        nodeId: 'review', taskRole: 'review-code', proposedInstance: { name: '复核者' } },
    ],
  })
  await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  if (finish) {
    const adopted = engine.coordinationDetail(collab.id)
    const implement = adopted.currentPlan.tasks.find(task => task.title === '实现改动')
    await engine.updateCollaborationTask(collab.id, implement.id, { status: 'active' })
  }
  t.after(async () => { engine.stop(); await rm(root, { recursive: true, force: true }) })
  return { engine, goalId, collabId: collab.id, goal: engine.goals.get(goalId) }
}

function node(id, status, extra = {}) {
  return { id, kind: 'bot', taskRole: id === 'review' ? 'review-code' : 'implement', status,
    iteration: 1, attempt: 1, ...extra }
}

async function bridge(engine, goal, { before = [], after = [], result = null } = {}) {
  return bridgeWorkflowCollaboration({
    engine, goal, before: workflowNodeSnapshot(before), nodes: after, result, log: () => {},
  })
}

test('UC-COLLAB-GOAL-SYNC AC-01 工作流节点事件经真实队列合并，同步计划任务/实例任务/后继提升并含 iteration 区分', async t => {
  const { engine, goal, collabId } = await fixture(t)
  const detail0 = engine.coordinationDetail(collabId)
  const implementTask = detail0.currentPlan.tasks.find(task => task.title === '实现改动')
  const reviewTask = detail0.currentPlan.tasks.find(task => task.title === '独立复核')
  assert.equal(implementTask.status, 'active')
  assert.equal(reviewTask.status, 'waiting')

  // 首次节点成功：写 workflow.node.succeeded 事件，并经 updateCollaborationTask 同步任务、实例任务和任务终态事件。
  await bridge(engine, goal, {
    before: [node('implement', 'running', { ticketId: 'TK-1' })],
    after: [node('implement', 'succeeded', { ticketId: 'TK-1' })],
  })
  let view = engine.coordination.collaborationView(collabId)
  const firstEvent = view.events.filter(event => event.kind === 'workflow.node.succeeded')
  assert.equal(firstEvent.length, 1)
  assert.equal(firstEvent[0].mergeKey, 'workflow-node:implement:succeeded:1:1')
  assert.equal(firstEvent[0].status, 'pending')
  assert.equal(firstEvent[0].payload.iteration, 1)
  assert.equal(firstEvent[0].payload.ticketId, 'TK-1')
  const afterTask = engine.coordinationDetail(collabId)
  assert.equal(afterTask.currentPlan.tasks.find(task => task.id === implementTask.id).status, 'succeeded')
  assert.equal(afterTask.currentPlan.tasks.find(task => task.id === implementTask.id).ticketId, 'TK-1')
  assert.equal(afterTask.currentPlan.tasks.find(task => task.id === reviewTask.id).status, 'ready')
  assert.equal(engine.instanceDetail(reviewTask.instanceId).tasks.find(item => item.id === reviewTask.instanceTaskId).status, 'ready')
  assert.equal(engine.instanceDetail(implementTask.instanceId).tasks.find(item => item.id === implementTask.instanceTaskId).status, 'succeeded')
  assert.ok(view.events.some(event => event.kind === 'task.succeeded'
    && event.mergeKey === `task-terminated:${implementTask.id}`), '终态任务事件经 engine 写入')

  // 同一节点同一 iteration/attempt 重复上报：同 mergeKey 合并 occurrences/payloads。
  await bridge(engine, goal, {
    before: [node('implement', 'running', { ticketId: 'TK-1' })],
    after: [node('implement', 'succeeded', { ticketId: 'TK-1' })],
  })
  view = engine.coordination.collaborationView(collabId)
  const merged = view.events.filter(event => event.kind === 'workflow.node.succeeded'
    && event.mergeKey === 'workflow-node:implement:succeeded:1:1')
  assert.equal(merged.length, 1)
  assert.equal(merged[0].occurrences, 2)
  assert.equal(merged[0].payloads.length, 2)

  // 返工后第二 iteration 节点成功：即使历史里已有成功事件，新 iteration 也必须产生独立 mergeKey 事件。
  await bridge(engine, goal, {
    before: [node('implement', 'running', { ticketId: 'TK-1', iteration: 2, attempt: 2 })],
    after: [node('implement', 'succeeded', { ticketId: 'TK-1', iteration: 2, attempt: 2 })],
  })
  view = engine.coordination.collaborationView(collabId)
  const iter2 = view.events.filter(event => event.kind === 'workflow.node.succeeded'
    && event.mergeKey === workflowNodeEventMergeKey({ id: 'implement', iteration: 2, attempt: 2 }, 'succeeded'))
  assert.equal(iter2.length, 1)
  assert.equal(iter2[0].mergeKey, 'workflow-node:implement:succeeded:2:2')
  assert.equal(iter2[0].occurrences, 1)
  assert.equal(view.events.filter(event => event.kind === 'workflow.node.succeeded').length, 2)

  // 等待人/外部为审计事件：入队但不待处理、不唤醒协调者。
  await engine.collaborationAction(collabId, 'policy.set', { autoWake: true, autoRun: false })
  await bridge(engine, goal, {
    before: [node('review', 'running')],
    after: [node('review', 'waiting-human')],
  })
  view = engine.coordination.collaborationView(collabId)
  const waiting = view.events.find(event => event.kind === 'workflow.node.waiting-human')
  assert.equal(waiting.status, 'done')
  assert.equal(waiting.mergeKey, 'workflow-node:review:waiting-human:1:1')
  assert.equal(view.wakeups.length, 0)

  // 交付事件带稳定 mergeKey，重复交付合并（关闭自动唤醒以观察 pending 合并）。
  await engine.collaborationAction(collabId, 'policy.set', { autoWake: false, autoRun: false })
  await bridge(engine, goal, {
    after: [node('implement', 'succeeded', { ticketId: 'TK-1' })],
    result: { completed: true, endpoint: 'report-delivered' },
  })
  await bridge(engine, goal, {
    after: [node('implement', 'succeeded', { ticketId: 'TK-1' })],
    result: { completed: true, endpoint: 'report-delivered' },
  })
  view = engine.coordination.collaborationView(collabId)
  const delivery = view.events.filter(event => event.kind === 'workflow.delivery')
  assert.equal(delivery.length, 1)
  assert.equal(delivery[0].mergeKey, `workflow-delivery:${goal.id}:report-delivered:TK-1`)
  assert.equal(delivery[0].occurrences, 2)
})

test('UC-COLLAB-GOAL-SYNC AC-01 受控唤醒矩阵：autoWake 开关、暂停、协调者不可用、预算与单并发', async t => {
  // autoWake=false：入队但不唤醒。
  {
    const { engine, goal, collabId } = await fixture(t)
    await bridge(engine, goal, {
      before: [node('implement', 'active')],
      after: [node('implement', 'succeeded')],
    })
    let view = engine.coordination.collaborationView(collabId)
    assert.ok(view.events.some(event => event.kind === 'workflow.node.succeeded' && event.status === 'pending'))
    assert.equal(view.wakeups.length, 0)

    // 暂停：入队但保持现场不唤醒。
    await engine.collaborationAction(collabId, 'policy.set', { autoWake: true, autoRun: false })
    await engine.collaborationAction(collabId, 'status.set', { status: 'paused' })
    await bridge(engine, goal, {
      before: [node('review', 'waiting')],
      after: [node('review', 'succeeded')],
    })
    view = engine.coordination.collaborationView(collabId)
    assert.equal(view.events.find(event => event.kind === 'workflow.node.succeeded'
      && event.mergeKey === 'workflow-node:review:succeeded:1:1').status, 'pending')
    assert.equal(view.wakeups.length, 0)

    // 恢复后正常唤醒一次，运行中再次事件不产生并发唤醒。
    await engine.collaborationAction(collabId, 'status.set', { status: 'active' })
    await engine._maybeAutoWakeCoordinator(collabId)
    view = engine.coordination.collaborationView(collabId)
    assert.equal(view.wakeups.length, 1)
    assert.equal(view.wakeups[0].status, 'running')
    assert.equal(view.events.some(event => event.status === 'pending'), false)
    await bridge(engine, goal, {
      after: [node('review', 'succeeded')],
      result: { completed: true, endpoint: 'again' },
    })
    view = engine.coordination.collaborationView(collabId)
    assert.equal(view.wakeups.length, 1)
    assert.ok(view.events.some(event => event.kind === 'workflow.delivery' && event.status === 'pending'))
    // 空闲/无待处理事件时不空转唤醒。
    await engine.collaborationAction(collabId, 'wakeup.finish', { wakeupId: view.wakeups[0].id, note: 'done' })
    const secondWake = await engine.collaborationAction(collabId, 'coordinator.wake', { reason: '处理交付事件' })
    await engine.collaborationAction(collabId, 'wakeup.finish', { wakeupId: secondWake.runningWakeup.id, note: 'done' })
    await engine.collaborationAction(collabId, 'coordinator.wake', {}).then(
      () => assert.fail('无待处理事件不应允许唤醒'),
      error => assert.equal(error.i18n?.code, 'coordination.no-pending-events'))
  }

  // 协调者不可用：不唤醒。
  {
    const { engine, goal, collabId } = await fixture(t, { policy: { autoWake: true, autoRun: false } })
    await engine.collaborationAction(collabId, 'coordinator.unavailable', { unavailable: true, reason: '离线' })
    await bridge(engine, goal, { result: { completed: true, endpoint: 'unavailable' } })
    const view = engine.coordination.collaborationView(collabId)
    assert.equal(view.wakeups.length, 0)
    assert.ok(view.events.some(event => event.kind === 'workflow.delivery' && event.status === 'pending'))
  }

  // token 预算用尽：即使有待处理事件也不唤醒，不产生失败唤醒占用。
  {
    const { engine, goal, collabId } = await fixture(t, { policy: { autoWake: true, autoRun: false }, budget: { maxTokens: 5 } })
    await engine.coordination.recordBudgetUsage(collabId, { tokens: 5, runs: 0 })
    await bridge(engine, goal, { result: { completed: true, endpoint: 'budget' } })
    const view = engine.coordination.collaborationView(collabId)
    assert.equal(view.wakeups.length, 1)
  }
})

test('UC-COLLAB-GOAL-SYNC AC-01 协调者失败重排：失败留 pending run-failed，tick 自动重排成功并受 maxRuns 封顶', async t => {
  let calls = 0
  const deps = {
    runWorker: async () => {
      calls += 1
      if (calls === 1) return { text: '', error: 'worker failed before inference', usage: { total_tokens: 0 }, timedOut: false, toolCalls: [], sessionId: null }
      return { text: JSON.stringify({ action: 'note', message: '已重新处理事件' }), toolCalls: [], sessionId: 's1',
        usage: { total_tokens: 7 } }
    },
  }
  const { engine, goal, collabId } = await fixture(t, {
    deps, policy: { autoWake: true, autoRun: true }, budget: { maxRuns: 2 },
  })
  await bridge(engine, goal, {
    before: [node('implement', 'active')],
    after: [node('implement', 'succeeded')],
  })
  const first = engine.coordinatorRuns?.get(collabId)
  assert.ok(first, 'autoRun 已调度协调者运行')
  await first
  assert.equal(calls, 1)
  let view = engine.coordination.collaborationView(collabId)
  assert.equal(view.wakeups.length, 1)
  assert.equal(view.wakeups[0].status, 'done')
  const failedEvent = view.events.find(event => event.kind === 'coordinator.run-failed')
  assert.ok(failedEvent)
  assert.equal(failedEvent.status, 'pending')
  assert.equal(failedEvent.mergeKey, `run-failed:${view.wakeups[0].id}`)
  assert.equal(view.budget.usedRuns, 1)

  // 后续 tick 自动重排：第二次唤醒纳入 run-failed 事件，运行成功后事件收尾且用量入账。
  await engine.collaborationTick()
  const second = engine.coordinatorRuns?.get(collabId)
  assert.ok(second, 'tick 重排调度了第二次运行')
  await second
  assert.equal(calls, 2)
  view = engine.coordination.collaborationView(collabId)
  assert.equal(view.wakeups.length, 2)
  assert.deepEqual(view.wakeups[1].eventIds, [failedEvent.id])
  assert.equal(view.events.find(event => event.id === failedEvent.id).status, 'done')
  assert.equal(view.budget.usedRuns, 2)
  assert.equal(view.budget.usedTokens, 7)
  assert.equal(view.events.some(event => event.status === 'pending'), false)

  // maxRuns 封顶：再次待处理事件不产生第三次唤醒，事件保留 pending。
  await bridge(engine, goal, { result: { completed: true, endpoint: 'final' } })
  view = engine.coordination.collaborationView(collabId)
  assert.equal(view.wakeups.length, 2)
  assert.ok(view.events.some(event => event.kind === 'workflow.delivery' && event.status === 'pending'))
  assert.equal(engine.coordinatorRuns?.has(collabId) ?? false, false)
})

test('UC-COLLAB-GOAL-SYNC AC-02 目标完成：生成结论包并按 autoAcceptConclusion 验收关闭；已有 submitted 结论也能自动验收；幂等', async t => {
  // autoAccept=false：done 生成 submitted 结论但不关闭；重复收口不重复结论/完成事件。
  {
    const { engine, goalId, collabId } = await fixture(t, { policy: { autoAcceptConclusion: false } })
    const detail = engine.coordinationDetail(collabId)
    for (const task of detail.currentPlan.tasks) {
      if (!['succeeded', 'stopped', 'obsolete'].includes(task.status)) {
        await engine.updateCollaborationTask(collabId, task.id, { status: 'succeeded' })
      }
    }
    await engine.goalAction(goalId, 'goal.close', {})
    let view = engine.coordination.collaborationView(collabId)
    assert.equal(view.conclusions.length, 1)
    assert.equal(view.conclusions[0].status, 'submitted')
    assert.equal(view.status, 'active')
    assert.equal(view.events.filter(event => event.kind === 'workflow.goal.completed'
      && event.mergeKey === `goal-completed:${goalId}`).length, 1)

    await engine.goalAction(goalId, 'goal.close', {}).catch(() => null)
    await engine.syncGoalCollaborationTerminal(goalId, { source: 'repeat' })
    view = engine.coordination.collaborationView(collabId)
    assert.equal(view.conclusions.length, 1)
    assert.equal(view.events.filter(event => event.kind === 'workflow.goal.completed').length, 1)
    assert.equal(view.status, 'active')
  }

  // 已有 submitted 结论且 autoAcceptConclusion=true：目标完成时自动验收并关闭协同。
  {
    const { engine, goalId, collabId } = await fixture(t, { policy: { autoAcceptConclusion: false } })
    const detail = engine.coordinationDetail(collabId)
    for (const task of detail.currentPlan.tasks) {
      if (!['succeeded', 'stopped', 'obsolete'].includes(task.status)) {
        await engine.updateCollaborationTask(collabId, task.id, { status: 'succeeded' })
      }
    }
    const submitted = await engine.collaborationAction(collabId, 'conclusion.submit', {
      planId: detail.currentPlanId, summary: '已有结论包', confirmed: ['实现与复核完成'], evidenceRefs: ['review.md'],
      claims: [{ id: 'OBS-1', kind: 'observation', text: '实现与复核完成', verifierRole: '独立验证方' }],
    })
    assert.equal(submitted.submittedConclusion.status, 'submitted')
    await engine.collaborationAction(collabId, 'policy.set', { autoAcceptConclusion: true })
    await engine.goalAction(goalId, 'goal.close', {})
    const view = engine.coordination.collaborationView(collabId)
    assert.equal(view.status, 'closed')
    assert.equal(view.conclusions.length, 1)
    assert.equal(view.conclusions[0].status, 'accepted')
    assert.equal(view.events.filter(event => event.kind === 'workflow.goal.completed').length, 1)
    await engine.syncGoalCollaborationTerminal(goalId, { source: 'repeat' })
    const again = engine.coordination.collaborationView(collabId)
    assert.equal(again.status, 'closed')
    assert.equal(again.conclusions.length, 1)
    assert.equal(again.conclusions[0].status, 'accepted')
  }

  // 仍有未收尾任务：不绕过校验，不提交结论，不自动验收，保留完成事件。
  {
    const { engine, goalId, collabId } = await fixture(t, { policy: { autoAcceptConclusion: true } })
    await engine.goalAction(goalId, 'goal.close', {})
    const view = engine.coordination.collaborationView(collabId)
    assert.equal(view.status, 'active')
    assert.equal(view.conclusions.length, 0)
    assert.ok(view.events.some(event => event.kind === 'workflow.goal.completed' && event.status === 'pending'))
  }
})

test('UC-COLLAB-GOAL-SYNC AC-02 目标停止：暂停协同保留现场，不自动验收；重复停止幂等；恢复后协同继续', async t => {
  const { engine, goalId, collabId } = await fixture(t, { policy: { autoAcceptConclusion: true } })
  const detail = engine.coordinationDetail(collabId)
  for (const task of detail.currentPlan.tasks) {
    if (!['succeeded', 'stopped', 'obsolete'].includes(task.status)) {
      await engine.updateCollaborationTask(collabId, task.id, { status: 'succeeded' })
    }
  }
  await engine.collaborationAction(collabId, 'conclusion.submit', {
    planId: detail.currentPlanId, summary: '停止前结论', confirmed: ['实现完成'], evidenceRefs: ['review.md'],
  })
  await engine.goalAction(goalId, 'goal.stop', { note: '暂停' })
  let view = engine.coordination.collaborationView(collabId)
  assert.equal(view.status, 'paused')
  assert.equal(view.conclusions.some(item => item.status === 'accepted'), false)
  assert.equal(view.conclusions.length, 1)
  const eventsBefore = view.events.length
  await engine.goalAction(goalId, 'goal.stop', { note: '再次暂停' }).catch(() => null)
  await engine.syncGoalCollaborationTerminal(goalId, { source: 'repeat' })
  view = engine.coordination.collaborationView(collabId)
  assert.equal(view.status, 'paused')
  assert.equal(view.events.length, eventsBefore)
  assert.equal(view.conclusions.length, 1)
  await engine.goalAction(goalId, 'goal.resume', {})
  view = engine.coordination.collaborationView(collabId)
  assert.equal(view.status, 'active')
})

test('UC-COLLAB-GOAL-SYNC AC-02 目标阻塞：记录事件并暂停保留现场，不自动验收；重复同步幂等', async t => {
  const { engine, goalId, collabId } = await fixture(t, { policy: { autoAcceptConclusion: true } })
  const goal = engine.goals.get(goalId)
  goal.state = 'blocked'
  goal.blockReason = 'budget'
  const first = await engine.syncGoalCollaborationTerminal(goalId, { source: 'test' })
  assert.equal(first.status, 'paused')
  let view = engine.coordination.collaborationView(collabId)
  assert.equal(view.status, 'paused')
  assert.equal(view.conclusions.length, 0, '阻塞不自动验收关闭')
  const blockedEvents = view.events.filter(event => event.kind === 'workflow.goal.blocked')
  assert.equal(blockedEvents.length, 1)
  assert.equal(blockedEvents[0].mergeKey, `goal-blocked:${goalId}`)
  assert.equal(blockedEvents[0].status, 'pending')
  assert.equal(blockedEvents[0].payload.blockReason, 'budget')
  const eventsBefore = view.events.length
  await engine.syncGoalCollaborationTerminal(goalId, { source: 'test-repeat' })
  view = engine.coordination.collaborationView(collabId)
  assert.equal(view.status, 'paused')
  assert.equal(view.events.length, eventsBefore)
  assert.equal(view.conclusions.length, 0)
})

test('UC-COLLAB-GOAL-SYNC AC-01 advanceWorkflow 真实入口：代码缺陷失败经返工重置仍写 failed 事件并同步计划任务', async t => {
  const { engine, goalId, collabId, goal } = await fixture(t)
  const dir = await mkdtemp(join(tmpdir(), 'collab-goal-wf-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new WorkflowStore({ stateDir: dir, goalId })
  await store.load()
  await store.claim('test-instance')
  const template = templateOf('change', 4)
  const candidate = { id: 'c1', commit: 'a'.repeat(40), digest: 'digest-1' }
  engine.state.tickets['TK-REVIEW'] = { id: 'TK-REVIEW', status: 'failed', errorCode: 'boom', links: {},
    workflow: { goalId, nodeId: 'review' } }
  await store.atomic(state => {
    state.template = { id: template.id, version: template.version, digest: template.digest }
    state.nodes = instantiateNodes(template)
    state.contract = { target: candidate.commit, environment: 'test', confirmedAt: '2026-01-01T00:00:00Z',
      acIds: ['AC-ONE-1'], contractRevision: 1 }
    state.status = 'active'
    for (const node of state.nodes) {
      if (['draft-requirements', 'confirm-contract', 'implement', 'gates'].includes(node.id)) node.status = 'succeeded'
      if (node.id === 'implement') { node.iteration = 1; node.attempt = 1; node.outputs = { candidate } }
      if (node.id === 'review') {
        node.status = 'dispatching'; node.ticketId = 'TK-REVIEW'; node.iteration = 1; node.attempt = 1
      }
    }
    return state
  })
  const seeded = store.ensureLoaded()
  const digests = inputDigestsOf({ nodes: seeded.nodes,
    contract: { ...seeded.contract, contractRevision: Number(goal.workflowRef?.contractRevision ?? seeded.revision) },
    revision: seeded.revision })
  await store.atomic(state => {
    for (const node of state.nodes) if (node.status === 'succeeded') node.inputDigest = digests[node.id]
    return state
  })
  const created = []
  const createTicket = async ({ engine: eng, workflow }) => {
    const ticket = { id: `tkt-rework-${created.length + 1}`, status: 'queued', workflow, links: {} }
    eng.state.tickets[ticket.id] = ticket
    created.push(ticket)
    return ticket
  }
  const result = await advanceWorkflow({ engine, goal, store,
    view: { outcome: 'pending', counts: { passed: 0, failed: 0, pending: 1 } },
    deps: { createTicket, execute: async () => {} } })
  assert.ok(result, 'advance pass returned a result')
  const state = store.ensureLoaded()
  assert.equal(state.nodes.find(node => node.id === 'review').status, 'pending', '返工已重置失败节点')
  assert.equal(state.nodes.find(node => node.id === 'implement').iteration, 2, '代码缺陷开启新一轮实施')

  const view = engine.coordination.collaborationView(collabId)
  const failed = view.events.filter(event => event.kind === 'workflow.node.failed')
  assert.equal(failed.length, 1, '失败事件不因返工重置而丢失')
  assert.equal(failed[0].mergeKey, workflowNodeEventMergeKey({ id: 'review', iteration: 1, attempt: 1 }, 'failed'))
  assert.equal(failed[0].payload.failureClass, 'code-defect')
  assert.match(failed[0].payload.reason, /工单结束于 failed/)
  const reviewTask = engine.coordinationDetail(collabId).currentPlan.tasks.find(task => task.nodeId === 'review')
  assert.equal(reviewTask.status, 'failed', '关联计划任务同步为 failed')
})

test('AC-020 automatic acceptance stays pending for late conflict, then closes after resolution', async t => {
  const { engine, goalId, collabId } = await fixture(t)
  for (const task of engine.coordinationDetail(collabId).currentPlan.tasks) {
    await engine.updateCollaborationTask(collabId, task.id, { status: 'succeeded' })
  }
  await engine.submitCollaborationConclusion(collabId, { planId: engine.coordinationDetail(collabId).currentPlanId, summary: '完成',
    claims: [{ id: 'OBS-1', kind: 'observation', text: '完成', verifierRole: '独立验证方' }] })
  const message = await engine.coordination.addMessage(collabId, { kind: 'conflict', body: '证据待核实' })
  await engine.setCollaborationPolicy(collabId, { autoAcceptConclusion: true })
  assert.equal((await engine.collaborationTick()).accepted, 0)
  await engine.goalAction(goalId, 'goal.close', {})
  const pending = await engine.syncGoalCollaborationTerminal(goalId)
  assert.equal(pending.pending, 'coordination.conclusion-blocked')
  await engine.coordination.resolveMessage(collabId, message.id, { resolutionNote: '复验通过' })
  assert.equal((await engine.syncGoalCollaborationTerminal(goalId)).status, 'closed')
})

test('AC-028/054 exhausted collaboration blocks wake, dispatch and start but retains events and terminal reports', async t => {
  for (const budget of [{ maxRuns: 0 }, { maxRuns: 1 }]) {
    const { engine, collabId } = await fixture(t, { budget, finish: false })
    if (budget.maxRuns) await engine.coordination.recordBudgetUsage(collabId, { runs: 1 })
    const task = engine.coordinationDetail(collabId).currentPlan.tasks[0]
    const event = await engine.coordination.recordEvent(collabId, { kind: 'required' })
    for (const action of ['task.dispatch', 'coordinator.wake', 'coordinator.run', 'task.update']) {
      await assert.rejects(engine.collaborationAction(collabId, action, { taskId: task.id, status: 'active' }), /预算/)
    }
    await engine.updateCollaborationTask(collabId, task.id, { status: 'succeeded' })
    const view = engine.coordinationDetail(collabId)
    assert.equal(view.currentPlan.tasks[0].status, 'succeeded')
    assert.ok(view.pendingEvents.some(item => item.id === event.id))
    assert.equal(view.wakeups.length, 0)
  }
})

test('AC-026 queued goals cannot spend wakeups or consume events', async t => {
  const { engine } = await fixture(t)
  const goal = await engine.openGoal({ objective: '排队目标', repo: 'web', env: 'uat' })
  const collab = await engine.createCollaboration({ goalId: goal.id ?? goal.projection.id, title: '排队协同' })
  await engine.coordination.recordEvent(collab.id, { kind: 'required' })
  await assert.rejects(engine.wakeCollaborationCoordinator(collab.id), error => error.i18n?.code === 'coordination.goal-inactive')
  assert.equal(engine.coordinationDetail(collab.id).wakeups.length, 0)
})

test('AC-003 parent collaboration handoff waits for an accepted conclusion and delivers its package', async t => {
  const root = await mkdtemp(join(tmpdir(), 'collab-handoff-'))
  await mkdir(join(root, 'repo', 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'repo', 'docs/specs/use-cases/one.md'),
    '## UC-ONE 一\nAC-ONE-1\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-ONE-1 | 一 | 场景 | 动作 | 预期 | 单测 |\n')
  await writeFile(join(root, 'live.json'), JSON.stringify({
    enabled: false, repos: [{ id: 'web', name: 'Web', repo: join(root, 'repo') }],
  }))
  const engine = new Engine({ stateDir: root, log: () => {} })
  await engine.load()
  engine.coordination.evaluateEvidence = input => ({ outcome: 'passed', goalId: input?.goalId ?? '',
    planId: input?.planId ?? '', planRevision: Number(input?.planRevision ?? 0), target: input?.target ?? '',
    acs: [{ acId: 'AC-ONE-1', state: 'passed', validity: 'current', evidenceRefs: ['ticket:TK-INV'] }] })
  t.after(async () => { engine.stop(); await rm(root, { recursive: true, force: true }) })
  const opened = await engine.openGoal({ objective: '父节点协同交接', repo: 'web', env: 'uat' })
  const goalId = opened.id ?? opened.projection?.id ?? engine.goals.list()[0].id
  const goal = engine.goals.get(goalId)
  const wfDir = await mkdtemp(join(tmpdir(), 'collab-handoff-wf-'))
  t.after(() => rm(wfDir, { recursive: true, force: true }))
  const store = new WorkflowStore({ stateDir: wfDir, goalId })
  await store.load()
  await store.claim('handoff-test')
  t.after(() => store.close())
  const template = templateOf('investigate-change', 2)
  await store.atomic(state => {
    state.template = { id: template.id, version: template.version, digest: template.digest }
    state.nodes = instantiateNodes(template)
    state.contract = { target: '', environment: 'test', confirmedAt: null, acIds: ['AC-ONE-1'] }
    state.status = 'active'
    for (const node of state.nodes) {
      if (node.id === 'draft-requirements') node.status = 'succeeded'
      if (node.id === 'investigate') { node.status = 'dispatching'; node.ticketId = 'TK-INV'; node.attempt = 1; node.iteration = 1 }
    }
    return state
  })
  const seeded = store.ensureLoaded()
  const digests = inputDigestsOf({ nodes: seeded.nodes,
    contract: { ...seeded.contract, contractRevision: Number(goal.workflowRef?.contractRevision ?? seeded.revision) },
    revision: seeded.revision })
  await store.atomic(state => {
    for (const node of state.nodes) if (node.status === 'succeeded') node.inputDigest = digests[node.id]
    return state
  })
  engine.goals.workflowStores.set(goalId, store)
  await assert.rejects(() => engine.createCollaboration({
    goalId, title: '伪造父节点角色', parent: { nodeId: 'investigate', taskRole: 'other' },
  }), error => error.i18n?.code === 'coordination.parent-role-mismatch')
  await assert.rejects(() => engine.createCollaboration({
    goalId, title: '未知父节点', parent: { nodeId: 'missing-node', taskRole: 'investigate' },
  }), error => error.i18n?.code === 'coordination.parent-node-unknown')
  const collab = await engine.createCollaboration({
    goalId, title: '调查协同', parent: { nodeId: 'investigate' },
  })
  assert.equal(engine.coordination.collaborationView(collab.id).parent.taskRole, 'investigate')
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    tasks: [{ key: 'i1', title: '调查根因', roleId: 'role-builtin-investigator', nodeId: 'investigate',
      taskRole: 'investigate', requiredOutputs: ['调查结论'], proposedInstance: { name: '调查员' } }],
  })
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  const task = adopted.currentPlan.tasks[0]
  await engine.updateCollaborationTask(collab.id, task.id, { status: 'succeeded' })
  await engine.coordination.updateTask(collab.id, task.id, { ticketId: 'TK-INV' })
  await assert.rejects(() => engine.createCollaboration({
    goalId: 'G-999999', title: '未知目标', parent: { nodeId: 'investigate' },
  }), error => error.i18n?.code === 'coordination.goal-unknown')
  engine.state.tickets['TK-INV'] = {
    id: 'TK-INV', status: 'closed', links: { report: { text:
      '调查报告\n```json\n{"scenarioIds":["AC-ONE-1"],"problems":["根因"],"options":["方案 A","方案 B"],"evidenceRefs":["report.md"]}\n```' } },
    workflow: { goalId, nodeId: 'investigate' },
  }
  const created = []
  const createTicket = async ({ engine: eng, workflow }) => {
    const ticket = { id: `tkt-${created.length + 1}`, status: 'queued', workflow, links: {} }
    eng.state.tickets[ticket.id] = ticket
    created.push(ticket)
    return ticket
  }
  const deps = { createTicket, execute: async () => {} }
  const view = { outcome: 'pending', counts: { passed: 0, failed: 0, pending: 1 } }
  await advanceWorkflow({ engine, goal, store, view, deps })
  let state = store.ensureLoaded()
  const waiting = state.nodes.find(node => node.id === 'investigate')
  assert.equal(waiting.status, 'waiting-external')
  assert.equal(waiting.lastError.reasonI18n.code, 'workflow.collab-handoff-pending')
  assert.equal(state.nodes.find(node => node.id === 'confirm-contract').status, 'pending')
  assert.deepEqual(created, [], 'direct ticket completion must not advance the parent node before the conclusion')

  const submitted = await engine.submitCollaborationConclusion(collab.id, {
    planId: engine.coordinationDetail(collab.id).currentPlanId,
    summary: '根因已定位', evidenceRefs: ['ticket:TK-INV'],
    claims: [{ id: 'OBS-1', kind: 'observation', text: '根因已定位', verifierRole: '独立验证方' }],
    deliverables: [{ taskId: task.id, output: '调查结论', evidenceRef: 'ticket:TK-INV' }],
    problems: ['根因'], options: ['方案 A', '方案 B'], openQuestions: ['非阻断未知'],
  })
  await engine.decideCollaborationConclusion(collab.id, submitted.submittedConclusion.id, { accept: true })
  const originalListViews = engine.coordination.listViews
  engine.coordination.listViews = () => { throw new Error('simulated ledger read failure') }
  try {
    await advanceWorkflow({ engine, goal, store, view, deps })
    state = store.ensureLoaded()
    const blockedNode = state.nodes.find(node => node.id === 'investigate')
    assert.equal(blockedNode.status, 'waiting-external')
    assert.equal(blockedNode.lastError.reasonI18n.code, 'workflow.collab-handoff-unreadable')
  } finally {
    engine.coordination.listViews = originalListViews
  }
  await advanceWorkflow({ engine, goal, store, view, deps })
  state = store.ensureLoaded()
  const done = state.nodes.find(node => node.id === 'investigate')
  assert.equal(done.status, 'succeeded')
  const handoff = done.outputs.collaborationHandoff
  assert.ok(handoff, 'parent node carries the accepted collaboration package')
  assert.equal(handoff.collaborationId, collab.id)
  assert.equal(handoff.conclusionId, submitted.submittedConclusion.id)
  assert.equal(handoff.planId, adopted.currentPlan.id)
  assert.deepEqual(handoff.deliverables, [{ taskId: task.id, output: '调查结论', evidenceRef: 'ticket:TK-INV' }])
  assert.deepEqual(handoff.problems, ['根因'])
  assert.deepEqual(handoff.options, ['方案 A', '方案 B'])
  assert.match(handoff.artifact.ref, /^node-investigate-/)
  const artifactText = await readFile(join(store.dir, 'artifacts', handoff.artifact.ref), 'utf8')
  assert.match(artifactText, /根因/)
  assert.match(artifactText, /方案 A/)
  assert.equal(state.nodes.find(node => node.id === 'confirm-contract').status, 'waiting-human')
  assert.deepEqual(created, [])
})
