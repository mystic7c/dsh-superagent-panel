import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openKernelStore } from '../orchestration/store.js'
import { KernelControl } from '../orchestration/service.js'
import { proxyLegacyHttp } from '../orchestration/legacy-http.js'

async function fixture(t, options = {}) {
  const source = await mkdtemp(join(tmpdir(), 'legacy-http-write-source-'))
  const target = await mkdtemp(join(tmpdir(), 'legacy-http-write-target-'))
  t.after(async () => {
    await rm(source, { recursive: true, force: true })
    await rm(target, { recursive: true, force: true })
  })
  const write = async (rel, value) => {
    const path = join(source, rel)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  }
  const repos = [
    { id: 'web', name: 'Web', baseBranch: 'dev', gitlab: { targetBranch: 'dev' } },
    { id: 'mrepo', name: 'Merged 仓库', baseBranch: 'main', gitlab: { targetBranch: 'main' }, acceptance: 'merged' },
  ]
  const tickets = options.tickets ?? {
    tkt_dep: { id: 'tkt_dep', title: '已部署', status: 'deployed', repoId: 'web', links: {} },
    tkt_fail: { id: 'tkt_fail', title: '失败工单', status: 'failed', repoId: 'web', links: {} },
    tkt_q: { id: 'tkt_q', title: '排队工单', status: 'queued', repoId: 'web', links: {} },
    tkt_m: { id: 'tkt_m', title: '已合并', status: 'merged', repoId: 'mrepo', links: {} },
    tkt_m_fail: { id: 'tkt_m_fail', title: '合并仓失败', status: 'failed', repoId: 'mrepo', links: {} },
  }
  await write('live.json', { enabled: false, paused: false, repos, octo: { watchChatIds: [] } })
  await write('live-state.json', { schemaVersion: 1, cursor: 0, channelCursors: {}, tickets, runs: [] })
  const goals = options.goals ?? []
  await write('goals.json', { version: 1, next: goals.length + 1, goals, pending: {} })
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  const control = new KernelControl(store)
  if (!options.unmigrated) {
    const result = await control.migrateLegacy(source)
    assert.equal(result.ok, true)
  }
  if (options.rollback) control.rollbackMigration('回滚测试')
  store.close()
  return { source, target }
}

const post = (target, segments, body) => proxyLegacyHttp({ root: target, method: 'POST', segments, body })
const get = (target, segments) => proxyLegacyHttp({ root: target, method: 'GET', segments })

test('A0-A legacy HTTP write proxy creates deterministic tickets through the action ledger', async t => {
  const { source, target } = await fixture(t)
  const snapshotBefore = await readFile(join(target, 'legacy/state/live-state.json'))
  const first = await post(target, ['engine', 'ticket'], { title: '旧面板建单', body: '描述', repoId: 'web',
    goalId: 'G-000001', route: { deliverable: 'report' } })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.equal(first.body.ok, true)
  assert.equal(first.body.compat, 'legacy-http.v1')
  assert.match(first.body.ticket.id, /^tkt_[0-9a-f]{16}$/)
  assert.equal(first.body.ticket.title, '旧面板建单')
  assert.equal(first.body.ticket.status, 'queued')
  assert.equal(first.body.route.deliverable, 'report')
  assert.equal(first.body.existing, false)
  assert.match(first.body.action.actionId, /^http-ticket-[0-9a-f]{16}$/)
  assert.equal(first.body.action.ticketId, first.body.ticket.id)
  assert.equal(first.body.action.state, 'completed')
  const runtimeLive = JSON.parse(await readFile(join(target, 'legacy/runtime/state/live-state.json'), 'utf8'))
  const created = runtimeLive.tickets[first.body.ticket.id]
  assert.equal(created.origin.actionId, first.body.action.actionId)
  assert.equal(created.goalId, 'G-000001')
  assert.equal(created.routeSelection.deliverable, 'report')
  assert.equal(Object.keys(runtimeLive.tickets).length, 6)

  const replay = await post(target, ['engine', 'ticket'], { title: '旧面板建单', body: '描述', repoId: 'web',
    goalId: 'G-000001', route: { deliverable: 'report' } })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.existing, true)
  assert.equal(replay.body.ticket.id, first.body.ticket.id)
  assert.equal(Object.keys(JSON.parse(await readFile(
    join(target, 'legacy/runtime/state/live-state.json'), 'utf8')).tickets).length, 6)
  const other = await post(target, ['engine', 'ticket'], { title: '另一张', repoId: 'web' })
  assert.equal(other.status, 200)
  assert.notEqual(other.body.ticket.id, first.body.ticket.id)

  const keyed = await post(target, ['engine', 'ticket'], { title: '请求一', requestId: 'req-1' })
  assert.equal(keyed.status, 200)
  assert.equal(keyed.body.action.actionId, 'http-ticket-req-1')
  const keyedReplay = await post(target, ['engine', 'ticket'], { title: '请求一', requestId: 'req-1' })
  assert.equal(keyedReplay.status, 200)
  assert.equal(keyedReplay.body.existing, true)
  assert.equal(keyedReplay.body.ticket.id, keyed.body.ticket.id)
  const keyedConflict = await post(target, ['engine', 'ticket'], { title: '改了标题', requestId: 'req-1' })
  assert.equal(keyedConflict.status, 409)
  assert.equal(keyedConflict.body.code, 'KERNEL_LEGACY_ACTION_CONFLICT')
  const alias = await post(target, ['engine', 'ticket'], { title: '请求二', actionId: 'req-2' })
  assert.equal(alias.body.action.actionId, 'http-ticket-req-2')
  const mismatch = await post(target, ['engine', 'ticket'], { title: '请求三', requestId: 'a', actionId: 'b' })
  assert.equal(mismatch.status, 400)
  assert.equal(mismatch.body.code, 'KERNEL_COMPAT_WRITE_INVALID')

  const blankTitle = await post(target, ['engine', 'ticket'], { body: 'only body' })
  assert.equal(blankTitle.status, 400)
  assert.equal(blankTitle.body.code, 'KERNEL_LEGACY_ACTION_INVALID')
  const arrayBody = await post(target, ['engine', 'ticket'], [])
  assert.equal(arrayBody.status, 400)
  assert.equal(arrayBody.body.code, 'KERNEL_COMPAT_WRITE_INVALID')
  const unknownField = await post(target, ['engine', 'ticket'], { title: 'x', surprise: 1 })
  assert.equal(unknownField.status, 400)
  assert.equal(unknownField.body.code, 'KERNEL_COMPAT_WRITE_INVALID')
  const badDeliverable = await post(target, ['engine', 'ticket'], { title: 'x', route: { deliverable: 'other' } })
  assert.equal(badDeliverable.status, 400)
  const backendOverride = await post(target, ['engine', 'ticket'], { title: 'x', route: { backend: 'claude' } })
  assert.equal(backendOverride.status, 400)
  assert.equal(backendOverride.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
  const badRequestId = await post(target, ['engine', 'ticket'], { title: 'x', requestId: 'bad space' })
  assert.equal(badRequestId.status, 400)
  assert.equal(badRequestId.body.code, 'KERNEL_COMPAT_WRITE_INVALID')

  const listed = await get(target, ['engine', 'tickets'])
  assert.equal(listed.status, 200)
  assert.ok(listed.body.tickets.some(ticket => ticket.id === first.body.ticket.id))
  assert.equal((await get(target, ["engine", "status"])).body.counts.tickets, 9)
  // Snapshot evidence stays untouched and still verifies; no old state files appear in the kernel root.
  assert.deepEqual(await readFile(join(target, 'legacy/state/live-state.json')), snapshotBefore)
  assert.equal(existsSync(join(source, 'live-state.json')), true)
  assert.equal(existsSync(join(target, 'live-state.json')), false)
  const store = await openKernelStore({ root: target, mode: 'independent' })
  try { assert.equal((await new KernelControl(store).verifyMigration()).ok, true) } finally { store.close() }
})

test('A0-A legacy HTTP write proxy accepts and dismisses runtime tickets with old preconditions', async t => {
  const { target } = await fixture(t)
  const accepted = await post(target, ['engine', 'ticket', 'tkt_dep', 'accept'], { ok: true, note: '验收通过', intents: ['unmet'] })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
  assert.equal(accepted.body.unchanged, false)
  assert.equal(accepted.body.cleanup, null)
  assert.equal(accepted.body.ticket.links.acceptance.ok, true)
  assert.equal(accepted.body.ticket.links.acceptance.note, '验收通过')
  assert.deepEqual(accepted.body.ticket.links.acceptance.intents, ['unmet'])
  const runtimeAfterAccept = JSON.parse(await readFile(join(target, 'legacy/runtime/state/live-state.json'), 'utf8'))
  assert.equal(runtimeAfterAccept.tickets.tkt_dep.activities.at(-1).kind, 'acceptance')
  const activityCount = runtimeAfterAccept.tickets.tkt_dep.activities.length

  const replay = await post(target, ['engine', 'ticket', 'tkt_dep', 'accept'], { ok: true, note: '验收通过', intents: ['unmet'] })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.unchanged, true)
  assert.equal(JSON.parse(await readFile(join(target, 'legacy/runtime/state/live-state.json'), 'utf8'))
    .tickets.tkt_dep.activities.length, activityCount)
  const changed = await post(target, ['engine', 'ticket', 'tkt_dep', 'accept'], { ok: false, note: '需要返工' })
  assert.equal(changed.status, 200)
  assert.equal(changed.body.unchanged, false)
  assert.equal(changed.body.ticket.links.acceptance.ok, false)
  assert.equal(JSON.parse(await readFile(join(target, 'legacy/runtime/state/live-state.json'), 'utf8'))
    .tickets.tkt_dep.activities.at(-1).to, 'rejected')

  const queued = await post(target, ['engine', 'ticket', 'tkt_q', 'accept'], { ok: true })
  assert.equal(queued.status, 409)
  assert.equal(queued.body.code, 'KERNEL_COMPAT_ACCEPT_BLOCKED')
  const mergedOk = await post(target, ['engine', 'ticket', 'tkt_m', 'accept'], { ok: true })
  assert.equal(mergedOk.status, 200)
  assert.equal(mergedOk.body.ticket.links.acceptance.ok, true)
  const mergedBlocked = await post(target, ['engine', 'ticket', 'tkt_m_fail', 'accept'], { ok: true })
  assert.equal(mergedBlocked.status, 409)
  assert.equal(mergedBlocked.body.code, 'KERNEL_COMPAT_ACCEPT_BLOCKED')
  const missing = await post(target, ['engine', 'ticket', 'tkt_nope', 'accept'], { ok: true })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.code, 'KERNEL_LEGACY_TICKET_UNKNOWN')
  for (const body of [{ ok: 'yes' }, { intents: 'unmet' }, { extra: 1 }, { note: 'x'.repeat(501) }]) {
    const response = await post(target, ['engine', 'ticket', 'tkt_dep', 'accept'], body)
    assert.equal(response.status, 400, JSON.stringify(body))
  }

  const dismissed = await post(target, ['engine', 'ticket', 'tkt_fail', 'dismiss'], { note: '不再处理' })
  assert.equal(dismissed.status, 200, JSON.stringify(dismissed.body))
  assert.equal(dismissed.body.unchanged, false)
  assert.equal(dismissed.body.ticket.status, 'dismissed')
  assert.equal(dismissed.body.ticket.stage, 'done')
  assert.equal(dismissed.body.ticket.links.dismissal.note, '不再处理')
  const dismissedReplay = await post(target, ['engine', 'ticket', 'tkt_fail', 'dismiss'], { note: '不再处理' })
  assert.equal(dismissedReplay.status, 200)
  assert.equal(dismissedReplay.body.unchanged, true)
  const dismissedConflict = await post(target, ['engine', 'ticket', 'tkt_fail', 'dismiss'], { note: '换个原因' })
  assert.equal(dismissedConflict.status, 409)
  assert.equal(dismissedConflict.body.code, 'KERNEL_LEGACY_TICKET_CONFLICT')
  const queuedDismiss = await post(target, ['engine', 'ticket', 'tkt_q', 'dismiss'], {})
  assert.equal(queuedDismiss.status, 200)
  assert.equal(queuedDismiss.body.ticket.status, 'dismissed')
  const deployedDismiss = await post(target, ['engine', 'ticket', 'tkt_dep', 'dismiss'], {})
  assert.equal(deployedDismiss.status, 409)
  assert.equal(deployedDismiss.body.code, 'KERNEL_COMPAT_DISMISS_BLOCKED')
  const dismissMissing = await post(target, ['engine', 'ticket', 'tkt_nope', 'dismiss'], {})
  assert.equal(dismissMissing.status, 404)
  for (const body of [{ note: 5 }, { extra: 1 }, { note: 'x'.repeat(501) }]) {
    const response = await post(target, ['engine', 'ticket', 'tkt_fail', 'dismiss'], body)
    assert.equal(response.status, 400, JSON.stringify(body))
  }
})

test('A0-A legacy HTTP write proxy refuses unmigrated, rolled-back and locked directories', async t => {
  const unmigrated = await fixture(t, { unmigrated: true })
  const blocked = await post(unmigrated.target, ['engine', 'ticket'], { title: 'x' })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.code, 'KERNEL_LEGACY_NOT_MIGRATED')

  const rolledBack = await fixture(t, { rollback: true })
  const afterRollback = await post(rolledBack.target, ['engine', 'ticket'], { title: 'x' })
  assert.equal(afterRollback.status, 409)
  assert.equal(afterRollback.body.code, 'KERNEL_MIGRATION_ROLLED_BACK')

  const migrated = await fixture(t)
  const unsupported = await post(migrated.target, ['engine', 'ticket', 'tkt_dep', 'run'], {})
  assert.equal(unsupported.status, 409)
  assert.equal(unsupported.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
  const unsupportedGoal = await post(migrated.target, ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.range' })
  assert.equal(unsupportedGoal.status, 409)
  assert.equal(unsupportedGoal.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
  const notEngine = await post(migrated.target, ['other'], {})
  assert.equal(notEngine.status, 404)
  assert.equal(notEngine.body.code, 'KERNEL_COMPAT_ENDPOINT_UNKNOWN')
  const holder = await openKernelStore({ root: migrated.target, mode: 'independent' })
  try {
    const busy = await post(migrated.target, ['engine', 'ticket'], { title: 'x' })
    assert.equal(busy.status, 503)
    assert.equal(busy.body.code, 'KERNEL_BUSY')
  } finally { holder.close() }
})

test('A0-A plugin routes pass old HTTP write bodies to the compat write proxy', async t => {
  const { apply } = await import('../../index.js')
  const { source, target } = await fixture(t, { goals: [{
    id: 'G-000001', objective: '插件目标', repo: 'web', state: 'active', phase: 'testing', mode: 'loop', round: 1,
    maxRounds: 3, maxTickets: 3, policy: { mode: 'loop', maxRounds: 3, maxTickets: 3, budgetTokens: null },
    specs: { path: 'x', digest: 'd1', acCount: 1, acIds: ['AC-1'] },
    doneWhen: [{ id: 'uat_deployed_ok', state: 'waiting' }, { id: 'all_acs_verified', state: 'waiting' }],
    acResults: {}, acSources: {}, acEvidence: {}, issues: [], activity: [],
  }] })
  void source
  let handler
  const disposers = []
  const ctx = {
    effect(callback) { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose) },
    webServer: { register(route) { handler = route.handler; return () => {} } },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  await apply(ctx, { stateDir: target })
  t.after(() => { for (const dispose of disposers.reverse()) { try { dispose() } catch { /* disposed */ } } })
  const request = async (method, path, body) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const out = { status: 0, json: undefined }
    await handler({
      method, url: path, headers: { host: '127.0.0.1:1', 'x-superagent-request': '1' },
      async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
    }, {
      writeHead(status) { out.status = status },
      end(text) { const raw = String(text ?? ''); try { out.json = JSON.parse(raw) } catch { out.json = undefined } },
    }, undefined)
    return out
  }
  const initial = await request('GET', '/superagent/api/engine/tickets')
  assert.equal(initial.status, 200)
  assert.equal(initial.json.tickets.length, 5)
  const created = await request('POST', '/superagent/api/engine/ticket', { title: '插件代理建单', body: '详情',
    route: { deliverable: 'change' } })
  assert.equal(created.status, 200, JSON.stringify(created.json))
  assert.equal(created.json.ticket.title, '插件代理建单')
  assert.equal(created.json.route.deliverable, 'change')
  const replay = await request('POST', '/superagent/api/engine/ticket', { title: '插件代理建单', body: '详情',
    route: { deliverable: 'change' } })
  assert.equal(replay.status, 200)
  assert.equal(replay.json.existing, true)
  assert.equal(replay.json.ticket.id, created.json.ticket.id)
  const accepted = await request('POST', '/superagent/api/engine/ticket/tkt_dep/accept', { ok: true, note: '通过' })
  assert.equal(accepted.status, 200)
  assert.equal(accepted.json.ticket.links.acceptance.ok, true)
  const dismissed = await request('POST', '/superagent/api/engine/ticket/tkt_fail/dismiss', { note: '关闭' })
  assert.equal(dismissed.status, 200)
  assert.equal(dismissed.json.ticket.status, 'dismissed')
  const stopped = await request('POST', '/superagent/api/engine/ticket/tkt_q/stop', { note: '停排队' })
  assert.equal(stopped.status, 200)
  assert.equal(stopped.json.ticket.status, 'ready')
  const goalStopped = await request('POST', '/superagent/api/engine/goal/G-000001/action', { action: 'goal.stop' })
  assert.equal(goalStopped.status, 200)
  assert.equal(goalStopped.json.goal.stopped, true)
  const unsupported = await request('POST', '/superagent/api/engine/ticket/tkt_dep/run', {})
  assert.equal(unsupported.status, 409)
  assert.equal(unsupported.json.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
  assert.equal(existsSync(join(target, 'live-state.json')), false)
  assert.equal(existsSync(join(target, 'live.json')), false)
  const after = await request('GET', '/superagent/api/engine/tickets')
  assert.equal(after.status, 200)
  assert.ok(after.json.tickets.some(ticket => ticket.id === created.json.ticket.id))
})

test('A0-A legacy HTTP write proxy stops runtime tickets by state', async t => {
  // In-flight tickets block migration, so the running/awaiting tickets are placed in the working copy after seeding.
  const { target } = await fixture(t, { tickets: {
    tkt_q: { id: 'tkt_q', title: '排队', status: 'queued', repoId: 'web', links: {} },
    tkt_dep: { id: 'tkt_dep', title: '已部署', status: 'deployed', repoId: 'web', links: {} },
  } })
  const stoppedQueued = await post(target, ['engine', 'ticket', 'tkt_q', 'stop'], { note: '排队取消', by: 'panel' })
  assert.equal(stoppedQueued.status, 200, JSON.stringify(stoppedQueued.body))
  assert.equal(stoppedQueued.body.stopping, false)
  assert.equal(stoppedQueued.body.ticket.status, 'ready')
  assert.equal(stoppedQueued.body.ticket.stop.mode, 'queued')
  assert.equal(stoppedQueued.body.ticket.stop.note, '排队取消')
  assert.equal(stoppedQueued.body.ticket.stop.by, 'panel')
  const replay = await post(target, ['engine', 'ticket', 'tkt_q', 'stop'], {})
  assert.equal(replay.status, 200)
  assert.equal(replay.body.unchanged, true)
  const runtimeLivePath = join(target, 'legacy/runtime/state/live-state.json')
  const runtimeLive = JSON.parse(await readFile(runtimeLivePath, 'utf8'))
  assert.equal(runtimeLive.tickets.tkt_q.status, 'ready')
  assert.equal(runtimeLive.tickets.tkt_q.activities.at(-1).detail, '已停止排队中的工单')
  runtimeLive.tickets.tkt_work = { id: 'tkt_work', title: '运行中', status: 'working', repoId: 'web', links: {} }
  runtimeLive.tickets.tkt_aw = { id: 'tkt_aw', title: '等回答', status: 'awaiting-answer', repoId: 'web', links: {} }
  await writeFile(runtimeLivePath, `${JSON.stringify(runtimeLive, null, 2)}\n`, { mode: 0o600 })

  const running = await post(target, ['engine', 'ticket', 'tkt_work', 'stop'], { note: '停机' })
  assert.equal(running.status, 200)
  assert.equal(running.body.stopping, true)
  assert.equal(running.body.ticket.stopRequested.note, '停机')
  const runningReplay = await post(target, ['engine', 'ticket', 'tkt_work', 'stop'], {})
  assert.equal(runningReplay.status, 200)
  assert.equal(runningReplay.body.unchanged, true)

  const answerBlocked = await post(target, ['engine', 'ticket', 'tkt_aw', 'stop'], {})
  assert.equal(answerBlocked.status, 409)
  assert.equal(answerBlocked.body.code, 'KERNEL_COMPAT_STOP_BLOCKED')
  const deployedBlocked = await post(target, ['engine', 'ticket', 'tkt_dep', 'stop'], {})
  assert.equal(deployedBlocked.status, 409)
  assert.equal(deployedBlocked.body.code, 'KERNEL_COMPAT_STOP_BLOCKED')
  const missing = await post(target, ['engine', 'ticket', 'tkt_nope', 'stop'], {})
  assert.equal(missing.status, 404)
  assert.equal(missing.body.code, 'KERNEL_LEGACY_TICKET_UNKNOWN')
  for (const body of [{ note: 5 }, { by: 5 }, { extra: 1 }]) {
    const response = await post(target, ['engine', 'ticket', 'tkt_q', 'stop'], body)
    assert.equal(response.status, 400, JSON.stringify(body))
  }
})

test('A0-A legacy HTTP write proxy applies allowlisted goal actions', async t => {
  const baseGoal = {
    repo: 'web', mode: 'loop', phase: 'testing', round: 1, maxRounds: 3, maxTickets: 3,
    policy: { mode: 'loop', maxRounds: 3, maxTickets: 3, budgetTokens: null }, state: 'active',
    specs: { path: 'x', digest: 'd1', acCount: 2, acIds: ['AC-1', 'AC-2'] },
    doneWhen: [{ id: 'uat_deployed_ok', label: 'UAT 部署成功', state: 'waiting' },
      { id: 'all_acs_verified', label: '范围内 AC 全部有通过证据', state: 'waiting' }],
    acResults: {}, acSources: {}, acEvidence: {}, issues: [], activity: [],
  }
  const { target } = await fixture(t, {
    goals: [
      { ...baseGoal, id: 'G-000001', objective: '目标一' },
      { ...baseGoal, id: 'G-000002', objective: '排队目标', state: 'queued', phase: '', round: 0,
        specs: { path: 'y', digest: 'd2', acCount: 1, acIds: ['AC-1'] } },
      { ...baseGoal, id: 'G-000003', objective: '工作流目标', mode: 'delivery',
        workflowRef: { template: 'change', contractRevision: 1 } },
    ],
    tickets: { tkt_goal: { id: 'tkt_goal', title: '目标工单', status: 'queued', goalId: 'G-000001', repoId: 'web', links: {} } },
  })

  const stopped = await post(target, ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.stop', payload: { note: '停止试点' } })
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body))
  assert.equal(stopped.body.goal.stopped, true)
  assert.equal(stopped.body.goal.activity.at(-1).kind, 'stop')
  assert.equal(stopped.body.goal.activity.at(-1).text, '停止试点')
  assert.deepEqual(stopped.body.stoppedTickets, ['tkt_goal'])
  const runtimeLive = JSON.parse(await readFile(join(target, 'legacy/runtime/state/live-state.json'), 'utf8'))
  assert.equal(runtimeLive.tickets.tkt_goal.status, 'ready')
  assert.equal(runtimeLive.tickets.tkt_goal.stop.mode, 'queued')
  const stopReplay = await post(target, ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.stop' })
  assert.equal(stopReplay.status, 200)
  assert.equal(stopReplay.body.unchanged, true)
  assert.deepEqual(stopReplay.body.stoppedTickets, [])

  const resumed = await post(target, ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.resume' })
  assert.equal(resumed.status, 200)
  assert.equal(resumed.body.goal.stopped, false)
  assert.equal(resumed.body.goal.state, 'active')
  assert.equal(resumed.body.goal.activity.at(-1).kind, 'resume')

  const cancelled = await post(target, ['engine', 'goal', 'G-000002', 'action'], { action: 'goal.cancel' })
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.body.goal, null)
  const cancelAgain = await post(target, ['engine', 'goal', 'G-000002', 'action'], { action: 'goal.cancel' })
  assert.equal(cancelAgain.status, 404)
  assert.equal(cancelAgain.body.code, 'KERNEL_LEGACY_GOAL_UNKNOWN')
  const cancelActive = await post(target, ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.cancel' })
  assert.equal(cancelActive.status, 409)
  assert.equal(cancelActive.body.code, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED')

  const confirmOne = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'ac.confirm', payload: { acId: 'AC-1', result: 'passed', evidence: '人工验收通过' } })
  assert.equal(confirmOne.status, 200, JSON.stringify(confirmOne.body))
  assert.equal(confirmOne.body.goal.acResults['AC-1'], 'passed')
  assert.equal(confirmOne.body.goal.acSources['AC-1'].kind, 'manual')
  assert.equal(confirmOne.body.goal.acEvidence['AC-1'].text, '人工验收通过')
  assert.equal(confirmOne.body.goal.doneWhen.find(item => item.id === 'all_acs_verified').state, 'waiting')
  assert.equal(confirmOne.body.goal.doneWhen.find(item => item.id === 'all_acs_verified').detail, '1/2 条通过')
  assert.equal(confirmOne.body.receipt, null)
  const confirmTwo = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'ac.confirm', payload: { acId: 'AC-2', result: 'passed' } })
  assert.equal(confirmTwo.status, 200)
  assert.equal(confirmTwo.body.goal.doneWhen.find(item => item.id === 'all_acs_verified').state, 'met')
  assert.equal(confirmTwo.body.goal.doneWhen.find(item => item.id === 'all_acs_verified').detail, '2/2 条通过')
  const unknownAc = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'ac.confirm', payload: { acId: 'AC-9', result: 'passed' } })
  assert.equal(unknownAc.status, 404)
  assert.equal(unknownAc.body.code, 'KERNEL_LEGACY_GOAL_AC_UNKNOWN')
  for (const payload of [{ acId: 'AC-1', result: 'maybe' }, { result: 'passed' }, { acId: 'AC-1', result: 'passed', extra: 1 }]) {
    const response = await post(target, ['engine', 'goal', 'G-000001', 'action'], { action: 'ac.confirm', payload })
    assert.equal(response.status, 400, JSON.stringify(payload))
  }
  const workflowAc = await post(target, ['engine', 'goal', 'G-000003', 'action'],
    { action: 'ac.confirm', payload: { acId: 'AC-1', result: 'passed' } })
  assert.equal(workflowAc.status, 409)
  assert.equal(workflowAc.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')

  const closed = await post(target, ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.close' })
  assert.equal(closed.status, 200)
  assert.equal(closed.body.goal.state, 'done')
  assert.equal(closed.body.goal.stopped, false)
  assert.equal(closed.body.goal.activity.at(-1).kind, 'close')
  const closeReplay = await post(target, ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.close' })
  assert.equal(closeReplay.status, 200)
  assert.equal(closeReplay.body.unchanged, true)
  const confirmDone = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'ac.confirm', payload: { acId: 'AC-1', result: 'failed' } })
  assert.equal(confirmDone.status, 409)
  assert.equal(confirmDone.body.code, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED')
  const stopDone = await post(target, ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.stop' })
  assert.equal(stopDone.status, 409)
  assert.equal(stopDone.body.code, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED')

  const unknownGoal = await post(target, ['engine', 'goal', 'G-999999', 'action'], { action: 'goal.stop' })
  assert.equal(unknownGoal.status, 404)
  assert.equal(unknownGoal.body.code, 'KERNEL_LEGACY_GOAL_UNKNOWN')
  const missingAction = await post(target, ['engine', 'goal', 'G-000001', 'action'], {})
  assert.equal(missingAction.status, 400)
  const unsupportedAction = await post(target, ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.range' })
  assert.equal(unsupportedAction.status, 409)
  assert.equal(unsupportedAction.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
  const badBody = await post(target, ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.stop', extra: 1 })
  assert.equal(badBody.status, 400)
  const badPayload = await post(target, ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.stop', payload: [] })
  assert.equal(badPayload.status, 400)

  // Resume of a stopped loop goal while another active loop goal holds the repository queues it behind the holder.
  const holder = await fixture(t, { goals: [
    { ...baseGoal, id: 'G-000001', objective: '目标一', stopped: true },
    { ...baseGoal, id: 'G-000004', objective: '持单目标' },
  ] })
  const queued = await post(holder.target, ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.resume' })
  assert.equal(queued.status, 200)
  assert.equal(queued.body.goal.stopped, false)
  assert.equal(queued.body.goal.state, 'queued')
  assert.equal(queued.body.goal.phase, '')
  assert.equal(queued.body.goal.activity.at(-1).kind, 'resume-queued')
  assert.match(queued.body.goal.activity.at(-1).text, /G-000004/)
})
