import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { installLegacyDecisionDefaults } from './legacy-decision-defaults.js'

installLegacyDecisionDefaults()

const SPEC = [
  '## UC-ORD 下单',
  'AC-ORD-001',
  '',
  '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| AC-ORD-001 | 提交订单 | 正常 | 点击 | 生成订单 | 单测 |',
].join('\n')

async function withEngine(run, { workflow = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'goal-delete-'))
  const removed = []
  try {
    const repo = join(dir, 'repo')
    await mkdir(join(repo, 'docs/specs/use-cases'), { recursive: true })
    await writeFile(join(repo, 'docs/specs/use-cases/orders.md'), SPEC)
    await writeFile(join(dir, 'live.json'), JSON.stringify({
      enabled: false,
      octo: { watchChatIds: ['chat-1'], channelType: 2, allowSenderIds: ['u1'] },
      repos: [{ id: 'web', name: 'Web', repo, verifyMode: 'manual', acceptance: 'merged',
        ...(workflow ? { workflow: { enabled: true, template: 'change' } } : {}) }],
    }, null, 2))
    const engine = new Engine({ stateDir: dir, log: () => {}, deps: {
      removeWorktree: async input => {
        removed.push(input)
        return { worktreeRemoved: true, branchRemoved: true }
      },
    } })
    await engine.load()
    await run(engine, dir, removed)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

const openGoal = async (engine, over = {}) => engine.openGoal({
  draft: { objective: '库存对账', repo: 'web', env: 'uat', mode: 'loop', scope: ['UC-ORD'], chatId: 'chat-1', ...over },
})

test('goal.delete keeps a stopped goal when its local UAT startup has unknown effects', () => withEngine(async (engine, dir, removed) => {
  const goal = await openGoal(engine)
  await engine.goalAction(goal.id, 'goal.stop')
  await writeFile(join(dir, 'workflow', goal.id, 'local-uat.json'), JSON.stringify({
    instanceId: 'unknown', pid: 999999, ready: false, port: 8080, frontendPort: 5173,
  }))
  const error = await engine.goalAction(goal.id, 'goal.delete', { confirm: true, requestId: 'del-unknown-uat' })
    .then(() => null, cause => cause)
  assert.equal(error?.httpStatus, 409)
  assert.equal(error?.i18n?.code, 'engine.goal-delete-workflow-failed')
  assert.equal(engine.goals.list().some(item => item.id === goal.id), true)
  assert.equal(removed.length, 0)
  assert.equal(existsSync(join(dir, 'workflow', goal.id, 'local-uat.json')), true)
}))

test('D-07：goal.delete 校验确认/请求键/状态，活动与运行中工单的目标被拒绝', () => withEngine(async engine => {
  const active = await openGoal(engine)
  const missingId = await engine.goalAction(active.id, 'goal.delete', { confirm: true })
    .then(() => null, error => error)
  assert.equal(missingId?.httpStatus, 400)
  assert.equal(missingId?.i18n?.code, 'engine.goal-delete-request-required')
  const missingConfirm = await engine.goalAction(active.id, 'goal.delete', { requestId: 'del-x' })
    .then(() => null, error => error)
  assert.equal(missingConfirm?.httpStatus, 400)
  assert.equal(missingConfirm?.i18n?.code, 'engine.goal-delete-confirm-required')
  const activeError = await engine.goalAction(active.id, 'goal.delete', { confirm: true, requestId: 'del-active' })
    .then(() => null, error => error)
  assert.equal(activeError?.httpStatus, 409)
  assert.equal(activeError?.i18n?.code, 'engine.goal-delete-active-goal')
  // Stop the goal, then a working ticket blocks deletion until it is stopped.
  await engine.goalAction(active.id, 'goal.stop')
  await engine.state.atomic(state => {
    state.tickets.tkt_work = { id: 'tkt_work', goalId: active.id, status: 'working', title: '在跑' }
  })
  const busy = await engine.goalAction(active.id, 'goal.delete', { confirm: true, requestId: 'del-busy' })
    .then(() => null, error => error)
  assert.equal(busy?.httpStatus, 409)
  assert.equal(busy?.i18n?.code, 'engine.goal-delete-active-tickets')
  assert.equal(await engine.goals.list().some(goal => goal.id === active.id), true, 'goal stays after refusal')
  // Done goals are read-only.
  const done = await openGoal(engine, { objective: '已收口' })
  await engine.goalAction(done.id, 'goal.close')
  const doneError = await engine.goalAction(done.id, 'goal.delete', { confirm: true, requestId: 'del-done' })
    .then(() => null, error => error)
  assert.equal(doneError?.httpStatus, 409)
  assert.equal(doneError?.i18n?.code, 'engine.goal-delete-goal-done')
}))

test('D-07：删除已停止目标级联收口工单、归档工作流、关闭协同/实例、清理收件箱/pin/通知/现场并写审计', () => withEngine(async (engine, dir, removed) => {
  const goal = await openGoal(engine)
  const goalId = goal.id
  await engine.goalAction(goalId, 'goal.stop')
  const at = new Date().toISOString()
  // Build an adopted collaboration with one open task (creates a goal-scoped instance).
  const collab = await engine.createCollaboration({ goalId, title: '删除协同', objective: '清理级联' })
  const proposed = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '初始计划', summary: '调查', tasks: [
      { key: 'a', title: '调查现状', roleId: 'role-builtin-investigator', proposedInstance: { name: '调查员' },
        requiredOutputs: ['调查结论'] },
    ],
  })
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: proposed.proposedPlan.id })
  const taskId = adopted.currentPlan.tasks[0].id
  const instanceId = adopted.currentPlan.tasks[0].instanceId
  await engine.state.atomic(state => {
    state.tickets = {
      tkt_ready: { id: 'tkt_ready', goalId, repoId: 'web', status: 'ready', title: '就绪', createdAt: at,
        links: { worktree: join(dir, 'wt-ready'), branch: 'feature/ready', mergeRequest: { iid: 9, webUrl: 'https://example.test/mr/9' } } },
      tkt_held: { id: 'tkt_held', goalId, repoId: 'web', status: 'workflow-held', title: '冻结', createdAt: at,
        workflow: { goalId, nodeId: 'implement' }, workflowHold: { candidate: { commit: 'a'.repeat(40) } }, links: {} },
      tkt_ans: { id: 'tkt_ans', goalId, repoId: 'web', status: 'awaiting-answer', title: '等答', runId: 'run_ans',
        pendingQuestion: { id: 'q1' }, createdAt: at },
      tkt_done: { id: 'tkt_done', goalId, repoId: 'web', status: 'deployed', title: '已上线', createdAt: at, links: {} },
    }
  })
  await engine.operations.save({ id: 'run_ans', ticketId: 'tkt_ans', status: 'waiting_for_human', startedAt: at })
  await engine.acceptance.update('tkt_ready', record => record, { requirement: '就绪交付' })
  await engine.inbox.atomic(state => {
    state.items.ibx_goal = { id: 'ibx_goal', dedupeKey: 'goal-item', kind: 'ticket', blocking: true,
      title: '待办', summary: '', refs: { goalId, ticketId: 'tkt_ready' }, createdAt: at, updatedAt: at }
    return true
  })
  await engine.attentionPins.set(`attention:${goalId}:node:review`, true)
  await engine.notify.enqueue([{ key: 'notify:1', type: 'ticket', ticketId: 'tkt_ready', goalId,
    channelId: 'chat-1', channelType: 2, data: {} }])
  await engine.sites.mutate(state => {
    state.sites.site1 = { key: 'k1', repo: 'repo', path: '/tmp/site1', mode: 'write', state: 'active', updatedAt: at,
      claim: { claimId: 'claim-1', ticketId: 'tkt_ready', instanceId: 'i1', branch: 'feature/ready',
        baseSha: 'a'.repeat(40), mode: 'write', attemptId: 't1', repo: 'repo', path: '/tmp/site1', state: 'active' },
      queue: [] }
    return { result: {}, changed: true }
  })
  const result = await engine.goalAction(goalId, 'goal.delete', { confirm: true, requestId: 'del-cascade-1', reason: '清理' })
  assert.equal(result.ok, true)
  assert.equal(result.deleted, true)
  assert.equal(result.id, goalId)
  assert.equal(engine.goals.list().some(item => item.id === goalId), false)
  // Tickets: open ones dismissed with goal-deleted; terminal kept; links/PR preserved; cleanup recorded.
  for (const id of ['tkt_ready', 'tkt_held', 'tkt_ans']) {
    const ticket = engine.state.tickets[id]
    assert.equal(ticket.status, 'dismissed', id)
    assert.equal(ticket.links.dismissal.reason, 'goal-deleted', id)
  }
  assert.equal(engine.state.tickets.tkt_ready.links.mergeRequest.iid, 9)
  assert.equal(engine.state.tickets.tkt_ready.links.cleanup.worktreeRemoved, true)
  assert.ok(removed.some(call => call.branch === 'feature/ready'))
  assert.equal(engine.state.tickets.tkt_done.status, 'deployed')
  assert.equal(engine.operations.get('run_ans').status, 'failed')
  assert.equal(engine.operations.get('run_ans').stopReason, 'abandoned')
  assert.equal(engine.acceptance.get('tkt_ready').status, 'closed')
  // Workflow ledger moved out of workflow/ into workflow-archive/.
  assert.equal(existsSync(join(dir, 'workflow', goalId)), false)
  const archived = await readdir(join(dir, 'workflow-archive'))
  assert.equal(archived.some(name => name.startsWith(`${goalId}-`)), true)
  // Collaboration closed and task stopped with a recorded reason; instance exited.
  const collabView = engine.coordination.collaborationView(collab.id)
  assert.equal(collabView.status, 'closed')
  assert.equal(collabView.plans.find(plan => plan.id === adopted.currentPlan.id).tasks.find(task => task.id === taskId).status, 'stopped')
  assert.match(collabView.plans.find(plan => plan.id === adopted.currentPlan.id).tasks.find(task => task.id === taskId).cancellationReason, /目标已删除/)
  const instance = engine.roles.allInstances().find(item => item.id === instanceId)
  assert.ok(instance, 'instance still exists for audit')
  assert.equal(instance.status, 'exited')
  // Inbox, pins, notify, sites.
  assert.ok(engine.inbox.get('ibx_goal').resolvedAt)
  assert.equal(engine.attentionPins.has(`attention:${goalId}:node:review`), false)
  assert.equal(engine.notify.items.find(item => item.key === 'notify:1').status, 'dropped')
  assert.equal(engine.sites.view().items.find(item => item.key === 'k1').claim, null)
  assert.equal(engine.sites.view().items.find(item => item.key === 'k1').state, 'idle')
  // Audit recorded; same requestId replays the recorded result, different target conflicts.
  const audit = engine.goals.deletionFor('del-cascade-1')
  assert.equal(audit.goalId, goalId)
  assert.equal(audit.cascade.ticketsClosed.length, 3)
  assert.equal(audit.cascade.workflow.archived, true)
  const replay = await engine.goalAction(goalId, 'goal.delete', { confirm: true, requestId: 'del-cascade-1' })
  assert.equal(replay.replayed, true)
  assert.equal(replay.id, goalId)
  const conflict = await engine.goalAction('G-999999', 'goal.delete', { confirm: true, requestId: 'del-cascade-1' })
    .then(() => null, error => error)
  assert.equal(conflict?.httpStatus, 409)
  assert.equal(conflict?.i18n?.code, 'engine.goal-delete-request-conflict')
}))

test('D-07：goal.cancel 对待取消的排队目标走同一级联，不遗留工单', () => withEngine(async (engine) => {
  const holder = await openGoal(engine)
  const queued = await openGoal(engine, { objective: '排队目标' })
  assert.equal(engine.goals.get(queued.id).state, 'queued')
  await engine.state.atomic(state => {
    state.tickets = {
      tkt_q: { id: 'tkt_q', goalId: queued.id, repoId: 'web', status: 'queued', title: '排队工单', createdAt: new Date().toISOString() },
    }
  })
  const result = await engine.goalAction(queued.id, 'goal.cancel')
  assert.equal(result.ok, true)
  assert.equal(result.id, queued.id)
  assert.equal(engine.goals.list().some(goal => goal.id === queued.id), false)
  assert.equal(engine.state.tickets.tkt_q.status, 'dismissed')
  assert.equal(engine.state.tickets.tkt_q.links.dismissal.reason, 'goal-deleted')
  assert.ok(engine.goals.deletionFor(`goal-cancel:${queued.id}`))
  assert.equal(engine.goals.list().some(goal => goal.id === holder.id), true)
}))

test('D-07：工单本地 worktree 清理失败时中止删除并保留目标', () => {
  return withEngine(async (engine, dir) => {
    const goal = await openGoal(engine, { objective: '清理失败' })
    await engine.goalAction(goal.id, 'goal.stop')
    await engine.state.atomic(state => {
      state.tickets.tkt_fail_clean = { id: 'tkt_fail_clean', goalId: goal.id, repoId: 'web', status: 'ready',
        title: '就绪', links: { worktree: join(dir, 'wt-missing'), branch: 'feature/x' } }
    })
    // Inject a failing cleanup for this case.
    engine.deps.removeWorktree = async () => { throw new Error('disk busy') }
    const error = await engine.goalAction(goal.id, 'goal.delete', { confirm: true, requestId: 'del-cleanup-fail' })
      .then(() => null, item => item)
    assert.equal(error?.httpStatus, 409)
    assert.equal(error?.i18n?.code, 'engine.goal-delete-cleanup-failed')
    assert.match(String(error?.message), /disk busy/)
    assert.equal(engine.goals.list().some(item => item.id === goal.id), true, 'goal kept after cleanup failure')
    assert.equal(engine.state.tickets.tkt_fail_clean.status, 'ready', 'ticket untouched when cleanup fails')
    assert.equal(engine.goals.deletionFor('del-cleanup-fail'), null)
  }, { workflow: false })
})
