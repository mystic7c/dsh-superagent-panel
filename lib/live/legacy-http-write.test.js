import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openKernelStore } from '../orchestration/store.js'
import { KernelControl } from '../orchestration/service.js'
import { proxyLegacyHttp } from '../orchestration/legacy-http.js'
import { legacyRetrySnapshot, settleLegacyTicket } from '../orchestration/legacy-runtime.js'
import { buildContract, evaluateAcs } from './verification.js'
import { acceptanceSnapshotOf } from './acceptance-snapshot.js'
import { findingSnapshotOf } from './findings.js'
import { actionKeyOf } from './workflow.js'
import { inputDigestsOf } from './workflow-run.js'
import { recordDigest } from './workflow-store.js'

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
  for (const [rel, value] of Object.entries(options.files ?? {})) await write(rel, value)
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
const runtimeLivePath = target => join(target, 'legacy/runtime/state/live-state.json')
const readRuntimeLive = async target => JSON.parse(await readFile(runtimeLivePath(target), 'utf8'))
async function ensureRuntimeWith(target, mutate) {
  const store = await openKernelStore({ root: target, mode: 'independent' })
  try { await new KernelControl(store).legacyTicket('write-proxy-seed', { title: 'seed', repoId: 'web' }) }
  finally { store.close() }
  const live = await readRuntimeLive(target)
  if (mutate) {
    mutate(live)
    await writeFile(runtimeLivePath(target), `${JSON.stringify(live, null, 2)}\n`, { mode: 0o600 })
  }
  return live
}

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
  const unsupported = await post(migrated.target, ['engine', 'ticket', 'tkt_dep', 'merge-repair'], {})
  assert.equal(unsupported.status, 409)
  assert.equal(unsupported.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
  const unsupportedGoal = await post(migrated.target, ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.autonomy' })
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
  const automated = await request('POST', '/superagent/api/engine/ticket/tkt_dep/automation',
    { mode: 'heartbeat', enabled: true, intervalMinutes: 15 })
  assert.equal(automated.status, 200, JSON.stringify(automated.json))
  assert.equal(automated.json.automation.intervalMinutes, 15)
  const ranged = await request('POST', '/superagent/api/engine/goal/G-000001/action',
    { action: 'goal.range', payload: { maxRounds: 4 } })
  assert.equal(ranged.status, 200, JSON.stringify(ranged.json))
  assert.equal(ranged.json.goal.maxRounds, 4)
  const goalStopped = await request('POST', '/superagent/api/engine/goal/G-000001/action', { action: 'goal.stop' })
  assert.equal(goalStopped.status, 200)
  assert.equal(goalStopped.json.goal.stopped, true)
  const unsupported = await request('POST', '/superagent/api/engine/ticket/tkt_dep/merge-repair', {})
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
  assert.equal(workflowAc.body.code, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED')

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
  const unsupportedAction = await post(target, ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.autonomy' })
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

test('A0-A legacy HTTP write proxy updates goal range, notify chat and ticket automation', async t => {
  const baseGoal = {
    repo: 'web', mode: 'loop', phase: 'testing', round: 1, maxRounds: 3, maxTickets: 3,
    policy: { mode: 'loop', maxRounds: 3, maxTickets: 3, budgetTokens: null }, state: 'active', env: 'dev',
    specs: { path: 'x', digest: 'd1', acCount: 2, acIds: ['AC-1', 'AC-2'] },
    doneWhen: [], acResults: {}, acSources: {}, acEvidence: {}, issues: [], activity: [],
  }
  const { target } = await fixture(t, {
    goals: [
      { ...baseGoal, id: 'G-000001', objective: '目标一' },
      { ...baseGoal, id: 'G-000006', objective: '停止目标', stopped: true },
      { ...baseGoal, id: 'G-000007', objective: '交付目标', mode: 'delivery',
        specs: { path: 'y', digest: 'd2', acCount: 0, acIds: [] } },
      { ...baseGoal, id: 'G-000008', objective: '已完成', state: 'done' },
    ],
    tickets: {
      tkt_auto: { id: 'tkt_auto', title: '自动化工单', status: 'ready', repoId: 'web', links: {} },
      tkt_fail: { id: 'tkt_fail', title: '失败工单', status: 'failed', repoId: 'web', links: {} },
    },
    files: {
      'live.json': { enabled: false, paused: false,
        repos: [{ id: 'web', name: 'Web', baseBranch: 'dev', gitlab: { targetBranch: 'dev' } }],
        octo: { watchChatIds: ['chat-1'], chatRepos: { 'chat-2': 'web', 'chat-3': 'other' } } },
    },
  })

  const ranged = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'goal.range', payload: { scope: 'UC-1', env: 'uat', maxRounds: 5, maxTickets: 40, budgetTokens: 5000 } })
  assert.equal(ranged.status, 200, JSON.stringify(ranged.body))
  assert.equal(ranged.body.goal.env, 'uat')
  assert.equal(ranged.body.goal.maxRounds, 5)
  assert.equal(ranged.body.goal.maxTickets, 30)
  assert.deepEqual(ranged.body.goal.scope, [{ uc: 'UC-1', acIds: [] }])
  assert.deepEqual(ranged.body.goal.policy, { mode: 'loop', maxRounds: 5, maxTickets: 30, budgetTokens: null })
  assert.equal(ranged.body.goal.activity.at(-1).kind, 'range')
  assert.match(ranged.body.goal.activity.at(-1).text, /范围 UC-1/)
  assert.match(ranged.body.goal.activity.at(-1).text, /环境 uat/)
  assert.match(ranged.body.goal.activity.at(-1).text, /轮次上限 5/)
  assert.match(ranged.body.goal.activity.at(-1).text, /工单上限 30/)
  assert.doesNotMatch(ranged.body.goal.activity.at(-1).text, /预算/)
  const rangeOld = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'goal.range', payload: { maxRounds: 7, budgetTokens: 0 } })
  assert.equal(rangeOld.status, 200)
  assert.equal(rangeOld.body.goal.policy.budgetTokens, null)
  assert.doesNotMatch(rangeOld.body.goal.activity.at(-1).text, /预算/)
  const rangeLoop = await post(target, ['engine', 'goal', 'G-000007', 'action'],
    { action: 'goal.range', payload: { mode: 'loop' } })
  assert.equal(rangeLoop.status, 400)
  const rangeDone = await post(target, ['engine', 'goal', 'G-000008', 'action'],
    { action: 'goal.range', payload: { maxRounds: 2 } })
  assert.equal(rangeDone.status, 409)
  assert.equal(rangeDone.body.code, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED')
  const stoppedRange = await post(target, ['engine', 'goal', 'G-000006', 'action'],
    { action: 'goal.range', payload: { maxRounds: 4 } })
  assert.equal(stoppedRange.status, 200, JSON.stringify(stoppedRange.body))
  assert.equal(stoppedRange.body.goal.stopped, false)
  assert.equal(stoppedRange.body.goal.state, 'queued')
  assert.equal(stoppedRange.body.goal.phase, '')
  assert.equal(stoppedRange.body.goal.activity.at(-1).kind, 'resume-queued')
  assert.match(stoppedRange.body.goal.activity.at(-1).text, /G-000001/)
  const badRangeField = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'goal.range', payload: { extra: 1 } })
  assert.equal(badRangeField.status, 400)

  const notified = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'goal.notify', payload: { chatId: 'chat-1' } })
  assert.equal(notified.status, 200)
  assert.equal(notified.body.goal.chatId, 'chat-1')
  assert.equal(notified.body.goal.activity.at(-1).kind, 'notify')
  const notifyReplay = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'goal.notify', payload: { chatId: 'chat-1' } })
  assert.equal(notifyReplay.status, 200)
  assert.equal(notifyReplay.body.unchanged, true)
  const mapped = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'goal.notify', payload: { chatId: 'chat-2' } })
  assert.equal(mapped.status, 200)
  assert.equal(mapped.body.goal.chatId, 'chat-2')
  const mismatch = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'goal.notify', payload: { chatId: 'chat-3' } })
  assert.equal(mismatch.status, 400)
  const notAllowed = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'goal.notify', payload: { chatId: 'chat-9' } })
  assert.equal(notAllowed.status, 400)
  const cleared = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'goal.notify', payload: { chatId: null } })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.body.goal.chatId, undefined)
  const nonWorkflowConfirm = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'workflow.confirm', payload: { target: 'x' } })
  assert.equal(nonWorkflowConfirm.status, 409)
  assert.equal(nonWorkflowConfirm.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
  const nonWorkflowEvidence = await post(target, ['engine', 'goal', 'G-000001', 'action'],
    { action: 'ac.request-evidence', payload: { acId: 'AC-1', note: '补证', expectedRevision: 1, expectedTarget: 'x', requestId: 'r' } })
  assert.equal(nonWorkflowEvidence.status, 409)
  assert.equal(nonWorkflowEvidence.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')

  const automatic = await post(target, ['engine', 'ticket', 'tkt_auto', 'automation'],
    { mode: 'heartbeat', enabled: true, intervalMinutes: 30, maxExecutions: 3 })
  assert.equal(automatic.status, 200, JSON.stringify(automatic.body))
  assert.equal(automatic.body.automation.mode, 'heartbeat')
  assert.equal(automatic.body.automation.enabled, true)
  assert.equal(automatic.body.automation.intervalMinutes, 30)
  assert.equal(automatic.body.automation.maxExecutions, 3)
  assert.ok(Number.isFinite(Date.parse(automatic.body.automation.nextAt)))
  assert.equal(automatic.body.ticket.automation.mode, 'heartbeat')
  assert.match(automatic.body.ticket.activities.at(-1).detail, /自动化：每 30 分钟/)
  const invalidAutomation = await post(target, ['engine', 'ticket', 'tkt_auto', 'automation'],
    { mode: 'schedule', enabled: true, at: '25:99' })
  assert.equal(invalidAutomation.status, 409)
  assert.equal(invalidAutomation.body.code, 'KERNEL_COMPAT_TICKET_AUTOMATION_INVALID')
  const automationMissing = await post(target, ['engine', 'ticket', 'tkt_nope', 'automation'], { mode: 'off' })
  assert.equal(automationMissing.status, 404)
  const automationArray = await post(target, ['engine', 'ticket', 'tkt_auto', 'automation'], [])
  assert.equal(automationArray.status, 400)
  const automaticOff = await post(target, ['engine', 'ticket', 'tkt_auto', 'automation'], { mode: 'off' })
  assert.equal(automaticOff.status, 200)
  assert.equal(automaticOff.body.automation.enabled, false)
  assert.equal(automaticOff.body.automation.nextAt, undefined)
  const runtimeLive = JSON.parse(await readFile(join(target, 'legacy/runtime/state/live-state.json'), 'utf8'))
  assert.equal(runtimeLive.tickets.tkt_auto.automation.mode, 'off')
})

test('A0-A legacy HTTP write proxy applies workflow confirmations, records and node actions', async t => {
  const AT = '2026-01-01T00:00:00.000Z'
  const base = buildContract({ revision: 1, specDigest: 'spec-1', acs: [
    { id: 'AC-1', title: '登录', scenario: '登录', action: '提交', expected: '成功', evidence: '单测' },
    { id: 'AC-2', title: '人工核对', scenario: '人工', action: '核对', expected: '通过', evidence: '人工' },
  ] })
  const contract = { ...base, target: '', environment: 'uat', confirmedAt: null, confirmationRef: '',
    endpoint: 'merged', authority: {} }
  const failedRecord = {
    id: 'ver_fail', kind: 'verification', acId: 'AC-1', acDigest: base.acs[0].digest,
    contractRevision: 1, specDigest: 'spec-1', target: 'target-1', environment: 'uat',
    verifier: { kind: 'program', id: 'unit' }, method: 'unit', observed: '失败', result: 'failed',
    evidenceRefs: ['a'], at: AT, attempt: 'a1',
  }
  const ledger = {
    schemaVersion: 1, goalId: 'G-000010', revision: 1, status: 'waiting',
    template: { id: 'converge', version: 1 }, contract,
    nodes: [
      { id: 'confirm-scope', kind: 'human', taskRole: 'confirm-contract', status: 'succeeded', dependsOn: [] },
      { id: 'implement', kind: 'bot', taskRole: 'implement', deliverable: 'change', status: 'waiting-human',
        dependsOn: [], lastError: { reason: 'fnd_env 环境故障未处理' } },
      { id: 'full-verify', kind: 'program', taskRole: 'full-verify', status: 'failed',
        dependsOn: [], lastError: { class: 'code-defect', reason: '验证未通过' } },
    ],
    budget: { iterations: 0, agentRuns: 0, tokens: 0, stops: 0, tickets: 0, limits: {}, reservations: [] },
    intentions: [],
    findings: [
      { id: 'fnd_env', fingerprint: 'fp_env', category: 'environment', state: 'open', summary: '环境故障',
        target: 'target-1', acIds: ['AC-1'], source: 'tkt_t' },
      { id: 'fnd_code', fingerprint: 'fp_code', category: 'code-defect', state: 'open', summary: '代码缺陷',
        target: 'target-1', acIds: ['AC-1'], source: 'tkt_t' },
    ],
    recordRefs: [recordRefOf(failedRecord)],
    waits: [], waitTotals: { count: 0, ms: 0 }, createdAt: AT, updatedAt: AT,
  }
  const { target } = await fixture(t, {
    goals: [{
      id: 'G-000010', objective: '工作流目标', repo: 'web', state: 'active', phase: 'testing', mode: 'delivery',
      workflowRef: { template: 'converge', contractRevision: 1 }, activity: [],
    }],
    tickets: {},
    files: {
      'workflow/G-000010/state.json': ledger,
      'workflow/G-000010/records/ver_fail.json': failedRecord,
    },
  })

  const confirmed = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.confirm', payload: { target: 'target-1', environment: 'uat', expectedRevision: 1 } })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  assert.equal(confirmed.body.workflow.contract.target, 'target-1')
  assert.equal(confirmed.body.workflow.contract.environment, 'uat')
  assert.equal(confirmed.body.workflow.contract.revision, 1)
  assert.ok(confirmed.body.workflow.contract.confirmedAt)
  assert.match(confirmed.body.workflow.contract.confirmationRef, /^dec_/)
  assert.equal(confirmed.body.goal.workflowRef.contractRevision, 1)
  const ledgerAfterConfirm = JSON.parse(await readFile(
    join(target, 'legacy/runtime/state/workflow/G-000010/state.json'), 'utf8'))
  assert.equal(ledgerAfterConfirm.contract.target, 'target-1')
  assert.ok(ledgerAfterConfirm.recordRefs.some(ref => ref.id === confirmed.body.workflow.contract.confirmationRef
    && ref.kind === 'decision' && ref.decision === 'confirm'))
  const confirmStale = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.confirm', payload: { target: 'target-2', expectedRevision: 99 } })
  assert.equal(confirmStale.status, 409)
  const confirmEmpty = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.confirm', payload: { target: '' } })
  assert.equal(confirmEmpty.status, 400)

  const acPassed = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'ac.confirm', payload: { acId: 'ac-2', result: 'passed', evidence: '人工验收通过',
      expectedRevision: 1, expectedTarget: 'target-1', requestId: 'req-ac-1' } })
  assert.equal(acPassed.status, 200, JSON.stringify(acPassed.body))
  assert.equal(acPassed.body.receipt.kind, 'verification')
  assert.equal(acPassed.body.receipt.acId, 'AC-2')
  assert.equal(acPassed.body.receipt.result, 'passed')
  assert.equal(acPassed.body.receipt.verifier.kind, 'human')
  assert.deepEqual(acPassed.body.receipt.evidenceRefs, ['manual:人工验收通过'])
  assert.match(acPassed.body.receipt.id, /^acreq-/)
  const acReplay = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'ac.confirm', payload: { acId: 'ac-2', result: 'passed', evidence: '人工验收通过',
      expectedRevision: 1, expectedTarget: 'target-1', requestId: 'req-ac-1' } })
  assert.equal(acReplay.status, 200)
  assert.equal(acReplay.body.replayed, true)
  assert.equal(acReplay.body.receipt.id, acPassed.body.receipt.id)
  const acConflict = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'ac.confirm', payload: { acId: 'ac-2', result: 'failed', evidence: '改了',
      expectedRevision: 1, expectedTarget: 'target-1', requestId: 'req-ac-1' } })
  assert.equal(acConflict.status, 409)
  assert.equal(acConflict.body.code, 'KERNEL_LEGACY_RECORD_CONFLICT')
  const acUnknown = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'ac.confirm', payload: { acId: 'AC-9', result: 'passed' } })
  assert.equal(acUnknown.status, 404)
  assert.equal(acUnknown.body.code, 'KERNEL_LEGACY_GOAL_AC_UNKNOWN')

  const evidence = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'ac.request-evidence', payload: { acId: 'AC-1', note: '补充失败日志',
      expectedRevision: 1, expectedTarget: 'target-1', requestId: 'req-ev-1' } })
  assert.equal(evidence.status, 200, JSON.stringify(evidence.body))
  assert.equal(evidence.body.replayed, false)
  assert.equal(evidence.body.receipt.kind, 'evidence-request')
  assert.equal(evidence.body.receipt.note, '补充失败日志')
  assert.match(evidence.body.receipt.id, /^evr_/)
  const evidenceReplay = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'ac.request-evidence', payload: { acId: 'AC-1', note: '补充失败日志',
      expectedRevision: 1, expectedTarget: 'target-1', requestId: 'req-ev-1' } })
  assert.equal(evidenceReplay.status, 200)
  assert.equal(evidenceReplay.body.replayed, true)
  assert.equal(evidenceReplay.body.receipt.id, evidence.body.receipt.id)
  const evidenceConflict = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'ac.request-evidence', payload: { acId: 'AC-1', note: '不同说明',
      expectedRevision: 1, expectedTarget: 'target-1', requestId: 'req-ev-1' } })
  assert.equal(evidenceConflict.status, 409)
  const evidenceStale = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'ac.request-evidence', payload: { acId: 'AC-1', note: '补证',
      expectedRevision: 9, expectedTarget: 'target-1', requestId: 'req-ev-2' } })
  assert.equal(evidenceStale.status, 409)

  const evaluated = evaluateAcs({ contract: ledgerAfterConfirm.contract,
    records: [failedRecord], target: 'target-1' })
  const failure = evaluated.results.find(ac => ac.acId === 'AC-1')
  assert.equal(failure.state, 'failed')
  assert.ok(failure.failureDigest)
  const decided = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.decide', payload: { acId: 'AC-1', reason: '环境已知故障，人工接受风险',
      expectedRevision: 1, expectedTarget: 'target-1', expectedFailureDigest: failure.failureDigest } })
  assert.equal(decided.status, 200, JSON.stringify(decided.body))
  assert.equal(decided.body.record.kind, 'exception')
  assert.equal(decided.body.record.failureDigest, failure.failureDigest)
  assert.match(decided.body.record.id, /^exc_/)
  const decideWrong = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.decide', payload: { acId: 'AC-1', reason: '环境已知故障，人工接受风险',
      expectedRevision: 1, expectedTarget: 'target-1', expectedFailureDigest: 'wrong' } })
  assert.equal(decideWrong.status, 409)

  const retryGoal = JSON.parse(await readFile(join(target, 'legacy/runtime/state/goals.json'), 'utf8'))
    .goals.find(goal => goal.id === 'G-000010')
  const retrySnapshot = await legacyRetrySnapshot(join(target, 'legacy/runtime/state'), retryGoal,
    JSON.parse(await readFile(join(target, 'legacy/runtime/state/workflow/G-000010/state.json'), 'utf8')), 'full-verify')
  const retried = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.retry', payload: { nodeId: 'full-verify', expectedRevision: 1,
      expectedTarget: 'target-1', expectedRetrySnapshot: retrySnapshot, requestId: 'retry-1' } })
  assert.equal(retried.status, 200, JSON.stringify(retried.body))
  // Code-defect rework opens the next implementation round and resets the failing node with its failure binding.
  assert.equal(retried.body.node.status, 'pending')
  assert.equal(retried.body.node.lastError.class, 'code-defect')
  assert.equal(retried.body.workflow.nodes.find(node => node.id === 'implement').iteration, 2)
  assert.equal(retried.body.workflow.status, 'active')
  assert.equal(retried.body.replayed, false)
  const retryReplay = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.retry', payload: { nodeId: 'full-verify', expectedRevision: 1,
      expectedTarget: 'target-1', expectedRetrySnapshot: retrySnapshot, requestId: 'retry-1' } })
  assert.equal(retryReplay.status, 200)
  assert.equal(retryReplay.body.replayed, true)
  const retryConflict = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.retry', payload: { nodeId: 'implement', expectedRevision: 1,
      expectedTarget: 'target-1', expectedRetrySnapshot: retrySnapshot, requestId: 'retry-1' } })
  assert.equal(retryConflict.status, 409)
  const scopeSnapshot = await legacyRetrySnapshot(join(target, 'legacy/runtime/state'), retryGoal,
    JSON.parse(await readFile(join(target, 'legacy/runtime/state/workflow/G-000010/state.json'), 'utf8')), 'confirm-scope')
  const retrySucceeded = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.retry', payload: { nodeId: 'confirm-scope', expectedRetrySnapshot: scopeSnapshot,
      requestId: 'retry-scope-1' } })
  assert.equal(retrySucceeded.status, 409)
  const retryUnknown = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.retry', payload: { nodeId: 'nope' } })
  assert.equal(retryUnknown.status, 404)
  assert.equal(retryUnknown.body.code, 'KERNEL_LEGACY_WORKFLOW_NODE_UNKNOWN')

  const runtimeBeforeResolve = JSON.parse(await readFile(
    join(target, 'legacy/runtime/state/workflow/G-000010/state.json'), 'utf8'))
  const finding = runtimeBeforeResolve.findings.find(item => item.id === 'fnd_env')
  const frame = findingSnapshotOf(finding, runtimeBeforeResolve.contract)
  const resolved = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.resolve-finding', payload: { findingId: 'fnd_env', note: '宿主机故障已恢复',
      expectedRevision: 1, expectedTarget: 'target-1', expectedFindingDigest: frame, requestId: 'find-1' } })
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body))
  assert.equal(resolved.body.finding.state, 'verified')
  assert.equal(resolved.body.finding.verifiedBy, 'human')
  assert.match(resolved.body.finding.resolutionDecisionRef, /^findingreq-/)
  assert.equal(resolved.body.replayed, false)
  assert.equal(resolved.body.workflow.nodes.find(node => node.id === 'implement').status, 'pending')
  const findReplay = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.resolve-finding', payload: { findingId: 'fnd_env', note: '宿主机故障已恢复',
      expectedRevision: 1, expectedTarget: 'target-1', expectedFindingDigest: frame, requestId: 'find-1' } })
  assert.equal(findReplay.status, 200)
  assert.equal(findReplay.body.replayed, true)
  const findConflict = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.resolve-finding', payload: { findingId: 'fnd_env', note: '别的说明',
      expectedRevision: 1, expectedTarget: 'target-1', expectedFindingDigest: frame, requestId: 'find-1' } })
  assert.equal(findConflict.status, 409)
  const findCode = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.resolve-finding', payload: { findingId: 'fnd_code', note: '想手工关闭',
      expectedRevision: 1, expectedTarget: 'target-1', expectedFindingDigest: 'x' } })
  assert.equal(findCode.status, 409)
  const findWrongFrame = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.resolve-finding', payload: { findingId: 'fnd_env', note: '宿主机故障已恢复',
      expectedRevision: 1, expectedTarget: 'target-1', expectedFindingDigest: 'wrong', requestId: 'find-2' } })
  assert.equal(findWrongFrame.status, 409)

  const finalLedger = JSON.parse(await readFile(
    join(target, 'legacy/runtime/state/workflow/G-000010/state.json'), 'utf8'))
  const ids = finalLedger.recordRefs.map(ref => ref.id)
  assert.ok(ids.includes(acPassed.body.receipt.id))
  assert.ok(ids.includes(evidence.body.receipt.id))
  assert.ok(ids.includes(decided.body.record.id))
  assert.ok(ids.some(id => /^nodereq-/.test(id)))
  assert.ok(ids.includes(resolved.body.finding.resolutionDecisionRef))
  for (const id of [acPassed.body.receipt.id, evidence.body.receipt.id, decided.body.record.id,
    resolved.body.finding.resolutionDecisionRef]) {
    const saved = JSON.parse(await readFile(
      join(target, 'legacy/runtime/state/workflow/G-000010/records', `${id}.json`), 'utf8'))
    assert.equal(saved.id, id)
  }

  const reConfirmed = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.confirm', payload: { target: 'target-2', environment: 'uat',
      expectedRevision: 1, expectedTarget: 'target-1' } })
  assert.equal(reConfirmed.status, 200, JSON.stringify(reConfirmed.body))
  assert.equal(reConfirmed.body.workflow.contract.revision, 2)
  assert.equal(reConfirmed.body.workflow.contract.target, 'target-2')
  assert.equal(reConfirmed.body.goal.workflowRef.contractRevision, 2)
  const staleAfterBump = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.retry', payload: { nodeId: 'implement', expectedRevision: 1, expectedTarget: 'target-2',
      requestId: 'retry-stale-after-bump' } })
  assert.equal(staleAfterBump.status, 409)
  assert.equal(staleAfterBump.body.code, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED')

  const stopped = await post(target, ['engine', 'goal', 'G-000010', 'action'], { action: 'goal.stop' })
  assert.equal(stopped.status, 200)
  const blockedAfterStop = await post(target, ['engine', 'goal', 'G-000010', 'action'],
    { action: 'workflow.retry', payload: { nodeId: 'implement', requestId: 'retry-after-stop' } })
  assert.equal(blockedAfterStop.status, 409)
  assert.equal(blockedAfterStop.body.code, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED')
})

test('A0-A plugin routes enforce migrated goal read grants across unauthorized peers and restart', async t => {
  const { apply } = await import('../../index.js')
  const policyObject = { version: 1, goals: { 'G-000001': ['owner'] } }
  const policy = JSON.stringify(policyObject)
  const { target } = await fixture(t, {
    goals: [{ id: 'G-000001', objective: '私有目标', repo: 'web', state: 'active', phase: 'testing', round: 1,
      specs: { path: 'x', digest: 'd1', acCount: 1, acIds: ['AC-1'] }, doneWhen: [], acResults: {}, acSources: {},
      acEvidence: {}, issues: [], activity: [] }],
    tickets: {
      tkt_priv: { id: 'tkt_priv', title: '私有工单', status: 'queued', repoId: 'web', goalId: 'G-000001', links: {} },
      tkt_pub: { id: 'tkt_pub', title: '公开工单', status: 'queued', repoId: 'web', goalId: 'G-000002', links: {} },
    },
    files: { 'goal-access.json': policyObject },
  })
  const seededStore = await openKernelStore({ root: target, mode: 'independent' })
  try { await new KernelControl(seededStore).legacyTicket('access-seed', { title: 'seed', repoId: 'web' }) }
  finally { seededStore.close() }
  const runtimePolicy = join(target, 'legacy/runtime/state/goal-access.json')
  const boot = async () => {
    let handler
    const disposers = []
    const ctx = {
      effect(callback) { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose) },
      webServer: { register(route) { handler = route.handler; return () => {} } },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    }
    await apply(ctx, { stateDir: target })
    const request = async (method, path, body, peer) => {
      const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
      const out = { status: 0, json: undefined }
      await handler({
        method, url: path, headers: { host: '127.0.0.1:1', 'x-superagent-request': '1' },
        async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
      }, {
        writeHead(status) { out.status = status },
        end(text) { const raw = String(text ?? ''); try { out.json = JSON.parse(raw) } catch { out.json = undefined } },
      }, peer)
      return out
    }
    const dispose = () => { for (const fn of disposers.reverse()) { try { fn() } catch { /* disposed */ } } }
    return { request, dispose }
  }

  const first = await boot()
  try {
    const owner = { id: 'owner' }
    const reader = { id: 'reader' }
    const ownerGoals = await first.request('GET', '/superagent/api/engine/goals', undefined, owner)
    assert.equal(ownerGoals.status, 200, JSON.stringify(ownerGoals.json))
    assert.ok(ownerGoals.json.goals.some(goal => goal.id === 'G-000001'))
    const readerGoals = await first.request('GET', '/superagent/api/engine/goals', undefined, reader)
    assert.equal(readerGoals.status, 403)
    const readerTickets = await first.request('GET', '/superagent/api/engine/tickets', undefined, reader)
    assert.equal(readerTickets.status, 403)
    const readerPrivateGoal = await first.request('POST', '/superagent/api/engine/goal/G-000001/action',
      { action: 'goal.close' }, reader)
    assert.equal(readerPrivateGoal.status, 404)
    const readerPrivateTicket = await first.request('GET', '/superagent/api/engine/ticket/tkt_priv', undefined, reader)
    assert.equal(readerPrivateTicket.status, 404)
    const readerPublicTicket = await first.request('GET', '/superagent/api/engine/ticket/tkt_pub', undefined, reader)
    assert.equal(readerPublicTicket.status, 200, JSON.stringify(readerPublicTicket.json))
    const ownerPrivateTicket = await first.request('GET', '/superagent/api/engine/ticket/tkt_priv', undefined, owner)
    assert.equal(ownerPrivateTicket.status, 200, JSON.stringify(ownerPrivateTicket.json))
    const anonymous = await first.request('GET', '/superagent/api/engine/tickets', undefined, undefined)
    assert.equal(anonymous.status, 403)
    // Malformed or revoked runtime policies fail closed rather than exposing restricted goals.
    await writeFile(runtimePolicy, '{', { mode: 0o600 })
    assert.equal((await first.request('GET', '/superagent/api/engine/goals', undefined, owner)).status, 503)
    await writeFile(runtimePolicy, JSON.stringify({ version: 1, goals: { 'G-000001': [] } }), { mode: 0o600 })
    assert.equal((await first.request('GET', '/superagent/api/engine/ticket/tkt_priv', undefined, owner)).status, 404)
    await writeFile(runtimePolicy, policy, { mode: 0o600 })
    assert.equal((await first.request('GET', '/superagent/api/engine/ticket/tkt_priv', undefined, owner)).status, 200)
  } finally { first.dispose() }

  // Restart: a fresh plugin handler over the same migrated kernel directory keeps enforcing the policy.
  const second = await boot()
  try {
    assert.equal((await second.request('GET', '/superagent/api/engine/goals', undefined, { id: 'owner' })).status, 200)
    assert.equal((await second.request('GET', '/superagent/api/engine/goals', undefined, { id: 'reader' })).status, 403)
    assert.equal((await second.request('GET', '/superagent/api/engine/ticket/tkt_priv', undefined, { id: 'reader' })).status, 404)
  } finally { second.dispose() }
})

const RECONCILE_AT = '2026-01-01T00:00:00.000Z'
const reconcileContract = (target = 'target-1') => ({
  revision: 1, contractRevision: 1, specDigest: 'spec-1', methodDigest: '', risk: '',
  target, environment: 'uat', confirmedAt: RECONCILE_AT, confirmationRef: 'dec-confirm',
  acIds: ['AC-1'], acs: [],
})

function reconcileGoal(goalId, { workflow = true } = {}) {
  return {
    id: goalId, objective: '旧兼容程序槽位核对', repo: 'web', state: 'active', phase: 'testing',
    mode: 'delivery', round: 1, activity: [],
    ...(workflow ? { workflowRef: { template: 'converge', contractRevision: 1 } } : {}),
  }
}

function reconcileLedger(goalId, {
  reservations = [], status = 'waiting', deliverStatus = 'pending', reason = '上一轮程序活动结果未知',
  contractTarget = 'target-1',
} = {}) {
  const parked = ['waiting-external', 'waiting-human'].includes(deliverStatus)
  return {
    schemaVersion: 1, goalId, revision: 1, status,
    template: { id: 'converge', version: 1 },
    contract: reconcileContract(contractTarget),
    nodes: [
      { id: 'implement', kind: 'bot', taskRole: 'implement', status: 'succeeded',
        outputDigest: 'implement-digest', dependsOn: [], ticketId: 'tkt-held' },
      { id: 'deliver', kind: 'program', taskRole: 'deliver', status: deliverStatus,
        dependsOn: ['implement'],
        lastError: parked ? { class: 'environment', reason, reasonI18n: { code: 'workflow.program-reconcile' } } : null },
    ],
    budget: { iterations: 0, agentRuns: 0, tokens: 0, stops: 0, tickets: 0, limits: {}, reservations },
    intentions: [], findings: [], recordRefs: [], waits: [], waitTotals: { count: 0, ms: 0 },
    createdAt: RECONCILE_AT, updatedAt: RECONCILE_AT,
  }
}

function reconcileSlotId(goalId, ledger) {
  const deliver = ledger.nodes.find(node => node.id === 'deliver')
  const digests = inputDigestsOf({
    nodes: ledger.nodes, contract: { ...ledger.contract, contractRevision: 1 }, revision: 1,
  })
  const key = actionKeyOf({
    goalId, contractRevision: 1, nodeId: 'deliver', iteration: Number(deliver.iteration ?? 0),
    attempt: Number(deliver.attempt ?? 0) + 1, actionKind: 'run-program-node', inputDigest: digests.deliver,
  })
  return `program:${key}`
}

async function seedRuntimeCopy(target) {
  const store = await openKernelStore({ root: target, mode: 'independent' })
  try { await new KernelControl(store).legacyTicket('reconcile-seed', { title: 'seed', repoId: 'web' }) }
  finally { store.close() }
}

const runtimeLedgerPath = (target, goalId) =>
  join(target, 'legacy/runtime/state/workflow', goalId, 'state.json')

async function writeRuntimeLedger(target, goalId, ledger) {
  await writeFile(runtimeLedgerPath(target, goalId), `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 })
}

async function readRuntimeLedger(target, goalId) {
  return JSON.parse(await readFile(runtimeLedgerPath(target, goalId), 'utf8'))
}

const reconcileTickets = {
  'tkt-held': {
    id: 'tkt-held', title: '冻结候选', status: 'workflow-held', repoId: 'web', links: {}, workflow: {},
    workflowHold: { candidate: { id: 'cand-1', commit: 'a'.repeat(40), digest: 'cand-digest' } },
  },
}

test('A0-A legacy HTTP ticket run, publish and revision writes queue deterministic intents', async t => {
  const { target } = await fixture(t, { tickets: {
    tkt_ready: { id: 'tkt_ready', title: '待执行', status: 'ready', repoId: 'web', links: {} },
    tkt_ready2: { id: 'tkt_ready2', title: '待执行二', status: 'ready', repoId: 'web', links: {} },
    tkt_ready3: { id: 'tkt_ready3', title: '待执行三', status: 'ready', repoId: 'web', links: {} },
    tkt_fail: { id: 'tkt_fail', title: '失败工单', status: 'failed', repoId: 'web', links: {} },
    tkt_pub: { id: 'tkt_pub', title: '已推送', status: 'pushed', repoId: 'web', links: {} },
    tkt_closed: { id: 'tkt_closed', title: '已关闭', status: 'closed', repoId: 'web', links: {} },
    tkt_dep: { id: 'tkt_dep', title: '已部署', status: 'deployed', repoId: 'web', links: {} },
    tkt_m: { id: 'tkt_m', title: '已合并', status: 'merged', repoId: 'web', links: {} },
    tkt_q: { id: 'tkt_q', title: '排队', status: 'queued', repoId: 'web', links: {} },
  } })
  const snapshotBefore = await readFile(join(target, 'legacy/state/live-state.json'))
  await ensureRuntimeWith(target, live => {
    live.tickets.tkt_work = { id: 'tkt_work', title: '执行中', status: 'working', repoId: 'web', links: {} }
    live.tickets.tkt_ans = { id: 'tkt_ans', title: '等回答', status: 'awaiting-answer', repoId: 'web', links: {} }
    live.tickets.tkt_acc = { id: 'tkt_acc', title: '已验收', status: 'deployed', repoId: 'web',
      links: { acceptance: { ok: true } } }
    live.tickets.tkt_unv = { id: 'tkt_unv', title: '待核对', status: 'ready', repoId: 'web',
      runId: 'run_unv', links: {} }
    live.runs = [
      ...(Array.isArray(live.runs) ? live.runs : []),
      { id: 'run_unv', ticketId: 'tkt_unv', status: 'interrupted', steps: [{ name: 'exit', state: 'unknown' }],
        interruption: { canResume: false, reason: 'worker_exit_unverified' }, exitConfirmed: false },
    ]
  })
  const runsBefore = (await readRuntimeLive(target)).runs

  const firstRun = await post(target, ['engine', 'ticket', 'tkt_fail', 'run'],
    { dryRun: false, bot: 'b1', wait: false })
  assert.equal(firstRun.status, 202, JSON.stringify(firstRun.body))
  assert.equal(firstRun.body.ok, true)
  assert.equal(firstRun.body.compat, 'legacy-http.v1')
  assert.equal(typeof firstRun.body.schema, 'string')
  assert.equal(firstRun.body.ticket.id, 'tkt_fail')
  assert.equal(firstRun.body.ticket.status, 'queued')
  assert.match(firstRun.body.actionId, /^http-ticket-[0-9a-f]{16}$/)
  assert.equal(firstRun.body.intent.actionId, firstRun.body.actionId)
  assert.equal(firstRun.body.intent.route, 'run')
  assert.equal(firstRun.body.intent.ticketId, 'tkt_fail')
  assert.equal(firstRun.body.intent.payload.dryRun, false)
  assert.equal(firstRun.body.intent.payload.bot, 'b1')
  assert.equal(firstRun.body.intent.queued, true)
  assert.equal(firstRun.body.replayed, undefined)
  let live = await readRuntimeLive(target)
  assert.equal(live.tickets.tkt_fail.status, 'queued')
  assert.equal(live.legacyHttpIntents[firstRun.body.actionId].route, 'run')
  const failActivityCount = live.tickets.tkt_fail.activities.length
  assert.equal(live.tickets.tkt_fail.activities.at(-1).kind, 'run')
  assert.equal(live.tickets.tkt_fail.activities.at(-1).to, 'queued')
  assert.deepEqual(live.runs, runsBefore)

  const replayRun = await post(target, ['engine', 'ticket', 'tkt_fail', 'run'],
    { dryRun: false, bot: 'b1', wait: false })
  assert.equal(replayRun.status, 200, JSON.stringify(replayRun.body))
  assert.equal(replayRun.body.replayed, true)
  assert.equal(replayRun.body.unchanged, true)
  assert.equal(replayRun.body.actionId, firstRun.body.actionId)
  live = await readRuntimeLive(target)
  assert.equal(live.tickets.tkt_fail.activities.length, failActivityCount)

  const store = await openKernelStore({ root: target, mode: 'independent' })
  try {
    await settleLegacyTicket({ store, ticketId: 'tkt_fail', outcome: { status: 'pushed', report: '旧执行器回写' } })
    live = await readRuntimeLive(target)
    assert.equal(live.tickets.tkt_fail.status, 'pushed')
    assert.equal(live.tickets.tkt_fail.links.report.text, '旧执行器回写')
  } finally { store.close() }
  const replayAfterSettle = await post(target, ['engine', 'ticket', 'tkt_fail', 'run'],
    { dryRun: false, bot: 'b1', wait: false })
  assert.equal(replayAfterSettle.status, 200)
  assert.equal(replayAfterSettle.body.replayed, true)
  assert.equal(replayAfterSettle.body.unchanged, true)
  assert.equal(replayAfterSettle.body.ticket.id, 'tkt_fail')
  assert.equal(replayAfterSettle.body.ticket.status, 'pushed')

  const keyed = await post(target, ['engine', 'ticket', 'tkt_ready', 'run'],
    { dryRun: true, requestId: 'req-run-1' })
  assert.equal(keyed.status, 202, JSON.stringify(keyed.body))
  assert.equal(keyed.body.actionId, 'http-ticket-req-run-1')
  assert.equal(keyed.body.ticket.status, 'queued')
  const keyedReplay = await post(target, ['engine', 'ticket', 'tkt_ready', 'run'],
    { dryRun: true, requestId: 'req-run-1' })
  assert.equal(keyedReplay.status, 200)
  assert.equal(keyedReplay.body.replayed, true)
  assert.equal(keyedReplay.body.actionId, 'http-ticket-req-run-1')
  const keyedConflict = await post(target, ['engine', 'ticket', 'tkt_ready', 'run'],
    { dryRun: false, requestId: 'req-run-1' })
  assert.equal(keyedConflict.status, 409)
  assert.equal(keyedConflict.body.code, 'KERNEL_LEGACY_ACTION_CONFLICT')
  const alias = await post(target, ['engine', 'ticket', 'tkt_ready2', 'run'],
    { dryRun: true, actionId: 'req-run-2' })
  assert.equal(alias.status, 202, JSON.stringify(alias.body))
  assert.equal(alias.body.actionId, 'http-ticket-req-run-2')
  const mismatch = await post(target, ['engine', 'ticket', 'tkt_ready2', 'run'],
    { dryRun: true, requestId: 'a', actionId: 'b' })
  assert.equal(mismatch.status, 400)
  assert.equal(mismatch.body.code, 'KERNEL_COMPAT_WRITE_INVALID')
  const badReq = await post(target, ['engine', 'ticket', 'tkt_ready2', 'run'],
    { dryRun: true, requestId: 'bad space' })
  assert.equal(badReq.status, 400)
  assert.equal(badReq.body.code, 'KERNEL_COMPAT_WRITE_INVALID')

  for (const [body, code] of [
    [{ dryRun: 'yes' }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ bot: 5 }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ backend: 5 }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ wait: 'later' }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ extra: 1 }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ route: { backend: 'claude' } }, 'KERNEL_COMPAT_WRITE_UNSUPPORTED'],
  ]) {
    const response = await post(target, ['engine', 'ticket', 'tkt_ready3', 'run'], body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.body.code, code, JSON.stringify(body))
  }
  assert.equal((await post(target, ['engine', 'ticket', 'tkt_ready3', 'run'], [])).status, 400)

  for (const id of ['tkt_work', 'tkt_q', 'tkt_dep', 'tkt_m', 'tkt_closed', 'tkt_acc', 'tkt_ans']) {
    const guarded = await post(target, ['engine', 'ticket', id, 'run'], { dryRun: true })
    assert.equal(guarded.status, 409, id)
    assert.equal(guarded.body.code, 'KERNEL_COMPAT_TICKET_WRITE_BLOCKED', id)
  }
  const missing = await post(target, ['engine', 'ticket', 'tkt_nope', 'run'], {})
  assert.equal(missing.status, 404)
  assert.equal(missing.body.code, 'KERNEL_LEGACY_TICKET_UNKNOWN')
  const unverified = await post(target, ['engine', 'ticket', 'tkt_unv', 'run'], { dryRun: true })
  assert.equal(unverified.status, 409)
  assert.equal(unverified.body.code, 'KERNEL_COMPAT_TICKET_WRITE_BLOCKED')
  assert.equal(unverified.body.runId, 'run_unv')

  const published = await post(target, ['engine', 'ticket', 'tkt_pub', 'publish'], { commitMessage: '发布说明' })
  assert.equal(published.status, 202, JSON.stringify(published.body))
  assert.equal(published.body.ticket.status, 'queued')
  assert.equal(published.body.intent.route, 'publish')
  assert.equal(published.body.intent.payload.commitMessage, '发布说明')
  assert.equal(published.body.intent.queued, true)
  const publishReplay = await post(target, ['engine', 'ticket', 'tkt_pub', 'publish'], { commitMessage: '发布说明' })
  assert.equal(publishReplay.status, 200)
  assert.equal(publishReplay.body.replayed, true)
  assert.equal(publishReplay.body.unchanged, true)
  const publishedClosed = await post(target, ['engine', 'ticket', 'tkt_closed', 'publish'], {})
  assert.equal(publishedClosed.status, 202)
  for (const id of ['tkt_ready', 'tkt_ready2', 'tkt_q', 'tkt_work', 'tkt_ans', 'tkt_dep', 'tkt_m']) {
    const response = await post(target, ['engine', 'ticket', id, 'publish'], {})
    assert.equal(response.status, 409, id)
    assert.equal(response.body.code, 'KERNEL_COMPAT_TICKET_WRITE_BLOCKED', id)
  }
  for (const [body, code] of [
    [{ commitMessage: 5 }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ extra: 1 }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ backend: 'claude' }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ route: { deliverable: 'change' } }, 'KERNEL_COMPAT_WRITE_UNSUPPORTED'],
  ]) {
    const response = await post(target, ['engine', 'ticket', 'tkt_ready3', 'publish'], body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.body.code, code, JSON.stringify(body))
  }
  const pubKey = await post(target, ['engine', 'ticket', 'tkt_ready3', 'publish'],
    { commitMessage: 'A', requestId: 'pub-1' })
  assert.equal(pubKey.status, 202, JSON.stringify(pubKey.body))
  const pubReplay = await post(target, ['engine', 'ticket', 'tkt_ready3', 'publish'],
    { commitMessage: 'A', requestId: 'pub-1' })
  assert.equal(pubReplay.status, 200)
  const pubConflict = await post(target, ['engine', 'ticket', 'tkt_ready3', 'publish'],
    { commitMessage: 'B', requestId: 'pub-1' })
  assert.equal(pubConflict.status, 409)
  assert.equal(pubConflict.body.code, 'KERNEL_LEGACY_ACTION_CONFLICT')

  const revision = await post(target, ['engine', 'ticket', 'tkt_ready3', 'revision'], { text: '补充要求' })
  assert.equal(revision.status, 202, JSON.stringify(revision.body))
  assert.equal(revision.body.ticket.status, 'queued')
  assert.equal(revision.body.ticket.revisions.length, 1)
  assert.equal(revision.body.ticket.revisions[0].text, '补充要求')
  assert.equal(revision.body.intent.route, 'revision')
  assert.equal(revision.body.intent.payload.text, '补充要求')
  live = await readRuntimeLive(target)
  const revisionActivityCount = live.tickets.tkt_ready3.activities.length
  assert.equal(live.tickets.tkt_ready3.activities.at(-1).kind, 'revision')
  const revisionReplay = await post(target, ['engine', 'ticket', 'tkt_ready3', 'revision'], { text: '补充要求' })
  assert.equal(revisionReplay.status, 200)
  assert.equal(revisionReplay.body.replayed, true)
  live = await readRuntimeLive(target)
  assert.equal(live.tickets.tkt_ready3.revisions.length, 1)
  assert.equal(live.tickets.tkt_ready3.activities.length, revisionActivityCount)
  const secondRevision = await post(target, ['engine', 'ticket', 'tkt_ready3', 'revision'], { text: '再补一条' })
  assert.equal(secondRevision.status, 202)
  live = await readRuntimeLive(target)
  assert.deepEqual(live.tickets.tkt_ready3.revisions.map(entry => entry.text), ['补充要求', '再补一条'])
  for (const body of [{}, { text: '   ' }, { text: 'x'.repeat(4001) }, { text: 5 }, { extra: 1 }]) {
    const response = await post(target, ['engine', 'ticket', 'tkt_ready3', 'revision'], body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.body.code, 'KERNEL_COMPAT_WRITE_INVALID', JSON.stringify(body))
  }
  const revisionOverride = await post(target, ['engine', 'ticket', 'tkt_ready3', 'revision'],
    { text: 'x', route: {} })
  assert.equal(revisionOverride.status, 400)
  assert.equal(revisionOverride.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
  for (const id of ['tkt_work', 'tkt_ans', 'tkt_dep', 'tkt_m', 'tkt_acc', 'tkt_fail']) {
    const response = await post(target, ['engine', 'ticket', id, 'revision'], { text: '再改' })
    assert.equal(response.status, 409, id)
    assert.equal(response.body.code, 'KERNEL_COMPAT_TICKET_WRITE_BLOCKED', id)
  }
  for (const action of ['publish', 'revision']) {
    const missingTicket = await post(target, ['engine', 'ticket', 'tkt_nope', action],
      action === 'revision' ? { text: 'x' } : {})
    assert.equal(missingTicket.status, 404)
    assert.equal(missingTicket.body.code, 'KERNEL_LEGACY_TICKET_UNKNOWN')
  }

  assert.deepEqual(await readFile(join(target, 'legacy/state/live-state.json')), snapshotBefore)
  assert.equal(existsSync(join(target, 'live.json')), false)
  assert.equal(existsSync(join(target, 'live-state.json')), false)
  const verifyStore = await openKernelStore({ root: target, mode: 'independent' })
  try { assert.equal((await new KernelControl(verifyStore).verifyMigration()).ok, true) } finally { verifyStore.close() }
})

test('A0-A legacy HTTP ticket gate, answer, resume and acknowledge-run writes enforce guards and record decisions', async t => {
  const { target } = await fixture(t, { tickets: {
    tkt_dep: { id: 'tkt_dep', title: '已部署', status: 'deployed', repoId: 'web', links: {} },
    tkt_fail: { id: 'tkt_fail', title: '失败工单', status: 'failed', repoId: 'web', links: {} },
  } })
  const snapshotBefore = await readFile(join(target, 'legacy/state/live-state.json'))
  await ensureRuntimeWith(target, live => {
    for (const id of ['tkt_gate', 'tkt_gate2', 'tkt_gate3']) {
      live.tickets[id] = { id, title: '闸门工单', status: 'gate-blocked', repoId: 'web', links: {},
        pendingGate: { name: 'unit', command: 'npm test' } }
    }
    live.tickets.tkt_ans = { id: 'tkt_ans', title: '等回答', status: 'awaiting-answer', repoId: 'web', links: {},
      pendingQuestion: { question: '用哪个？', options: ['A', 'B'] },
      answers: [{ at: '2026-01-01T00:00:00.000Z', question: '旧问题', answer: '旧回答' }] }
    live.tickets.tkt_int = { id: 'tkt_int', title: '可恢复', status: 'failed', repoId: 'web', runId: 'run_int', links: {} }
    live.tickets.tkt_stop = { id: 'tkt_stop', title: '已停止', status: 'failed', repoId: 'web', runId: 'run_stop', links: {} }
    live.tickets.tkt_work = { id: 'tkt_work', title: '执行中', status: 'working', repoId: 'web', runId: 'run_work', links: {} }
    live.tickets.tkt_unv = { id: 'tkt_unv', title: '待核对', status: 'ready', repoId: 'web', runId: 'run_unv', links: {} }
    live.tickets.tkt_badrun = { id: 'tkt_badrun', title: '正常运行', status: 'ready', repoId: 'web',
      runId: 'run_bad', links: {} }
    live.runs = [
      { id: 'run_int', ticketId: 'tkt_int', status: 'interrupted', interruption: { canResume: true }, steps: [] },
      { id: 'run_stop', ticketId: 'tkt_stop', status: 'stopped', interruption: { canResume: true }, steps: [] },
      { id: 'run_work', ticketId: 'tkt_work', status: 'interrupted', interruption: { canResume: true }, steps: [] },
      { id: 'run_unv', ticketId: 'tkt_unv', status: 'interrupted', steps: [{ name: 'exit', state: 'unknown' }],
        interruption: { canResume: false, reason: 'worker_exit_unverified' }, exitConfirmed: false },
      { id: 'run_bad', ticketId: 'tkt_badrun', status: 'succeeded', steps: [] },
    ]
  })

  for (const action of ['gate', 'answer', 'resume', 'acknowledge-run']) {
    const response = await post(target, ['engine', 'ticket', 'tkt_nope', action],
      action === 'gate' ? { action: 'stop' } : action === 'answer' ? { answer: 'x' }
        : action === 'acknowledge-run' ? { runId: 'r', reason: 'r' } : {})
    assert.equal(response.status, 404, action)
    assert.equal(response.body.code, 'KERNEL_LEGACY_TICKET_UNKNOWN', action)
  }
  for (const [body, code] of [
    [{}, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ action: 'maybe' }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ action: 'release', note: 5 }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ action: 'release', extra: 1 }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ action: 'release', backend: 'claude' }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ action: 'release', route: { backend: 'claude' } }, 'KERNEL_COMPAT_WRITE_UNSUPPORTED'],
  ]) {
    const response = await post(target, ['engine', 'ticket', 'tkt_gate', 'gate'], body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.body.code, code, JSON.stringify(body))
  }

  const released = await post(target, ['engine', 'ticket', 'tkt_gate', 'gate'], { action: 'release', note: '人工放行' })
  assert.equal(released.status, 202, JSON.stringify(released.body))
  assert.equal(released.body.ticket.id, 'tkt_gate')
  assert.equal(released.body.ticket.status, 'queued')
  assert.equal(released.body.ticket.pendingGate, undefined)
  assert.equal(released.body.ticket.links.gateDecision.action, 'release')
  assert.equal(released.body.ticket.links.gateDecision.note, '人工放行')
  assert.equal(released.body.intent.route, 'gate')
  assert.equal(released.body.intent.payload.action, 'release')
  assert.equal(released.body.intent.payload.note, '人工放行')
  assert.equal(released.body.intent.queued, true)
  let live = await readRuntimeLive(target)
  const gateActivityCount = live.tickets.tkt_gate.activities.length
  assert.equal(live.tickets.tkt_gate.activities.at(-1).kind, 'resume')
  assert.equal(live.tickets.tkt_gate.activities.at(-1).from, 'gate-blocked')
  assert.equal(live.tickets.tkt_gate.activities.at(-1).to, 'queued')
  const replayRelease = await post(target, ['engine', 'ticket', 'tkt_gate', 'gate'],
    { action: 'release', note: '人工放行' })
  assert.equal(replayRelease.status, 200)
  assert.equal(replayRelease.body.replayed, true)
  assert.equal(replayRelease.body.unchanged, true)
  live = await readRuntimeLive(target)
  assert.equal(live.tickets.tkt_gate.activities.length, gateActivityCount)

  const retried = await post(target, ['engine', 'ticket', 'tkt_gate2', 'gate'],
    { action: 'retry', note: '重试一次', requestId: 'gate-retry-1' })
  assert.equal(retried.status, 202, JSON.stringify(retried.body))
  assert.equal(retried.body.actionId, 'http-ticket-gate-retry-1')
  assert.equal(retried.body.ticket.status, 'queued')
  assert.equal(retried.body.ticket.links.gateDecision.action, 'retry')
  const retryReplay = await post(target, ['engine', 'ticket', 'tkt_gate2', 'gate'],
    { action: 'retry', note: '重试一次', requestId: 'gate-retry-1' })
  assert.equal(retryReplay.status, 200)
  assert.equal(retryReplay.body.replayed, true)
  const retryConflict = await post(target, ['engine', 'ticket', 'tkt_gate2', 'gate'],
    { action: 'release', note: '重试一次', requestId: 'gate-retry-1' })
  assert.equal(retryConflict.status, 409)
  assert.equal(retryConflict.body.code, 'KERNEL_LEGACY_ACTION_CONFLICT')

  const runsBeforeGateStop = (await readRuntimeLive(target)).runs
  const stopped = await post(target, ['engine', 'ticket', 'tkt_gate3', 'gate'],
    { action: 'stop', note: '人工停止' })
  assert.equal(stopped.status, 202, JSON.stringify(stopped.body))
  assert.equal(stopped.body.ticket.status, 'failed')
  assert.equal(stopped.body.ticket.pendingGate, undefined)
  assert.equal(stopped.body.ticket.links.gateDecision.action, 'stop')
  assert.equal(stopped.body.intent.queued, false)
  live = await readRuntimeLive(target)
  assert.equal(live.tickets.tkt_gate3.activities.at(-1).kind, 'resume')
  assert.equal(live.tickets.tkt_gate3.activities.at(-1).from, 'gate-blocked')
  assert.equal(live.tickets.tkt_gate3.activities.at(-1).to, 'failed')
  assert.deepEqual(live.runs, runsBeforeGateStop)
  const stopReplay = await post(target, ['engine', 'ticket', 'tkt_gate3', 'gate'],
    { action: 'stop', note: '人工停止' })
  assert.equal(stopReplay.status, 200)
  assert.equal(stopReplay.body.replayed, true)
  const stopGuard = await post(target, ['engine', 'ticket', 'tkt_gate3', 'gate'], { action: 'stop', requestId: 'new-stop' })
  assert.equal(stopGuard.status, 409)
  assert.equal(stopGuard.body.code, 'KERNEL_COMPAT_TICKET_WRITE_BLOCKED')
  for (const id of ['tkt_gate', 'tkt_gate2', 'tkt_ans', 'tkt_work', 'tkt_dep', 'tkt_fail']) {
    const response = await post(target, ['engine', 'ticket', id, 'gate'], { action: 'release' })
    assert.equal(response.status, 409, id)
    assert.equal(response.body.code, 'KERNEL_COMPAT_TICKET_WRITE_BLOCKED', id)
  }

  for (const [body, code] of [
    [{}, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ answer: '   ' }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ answer: 'x'.repeat(4001) }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ answer: 5 }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ answer: 'x', extra: 1 }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ answer: 'x', backend: 'claude' }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ answer: 'x', route: { backend: 'claude' } }, 'KERNEL_COMPAT_WRITE_UNSUPPORTED'],
  ]) {
    const response = await post(target, ['engine', 'ticket', 'tkt_ans', 'answer'], body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.body.code, code, JSON.stringify(body))
  }
  for (const id of ['tkt_dep', 'tkt_fail', 'tkt_int', 'tkt_work']) {
    const response = await post(target, ['engine', 'ticket', id, 'answer'], { answer: '选 A' })
    assert.equal(response.status, 409, id)
    assert.equal(response.body.code, 'KERNEL_COMPAT_TICKET_WRITE_BLOCKED', id)
  }
  const answered = await post(target, ['engine', 'ticket', 'tkt_ans', 'answer'],
    { answer: '选 A', requestId: 'ans-1' })
  assert.equal(answered.status, 202, JSON.stringify(answered.body))
  assert.equal(answered.body.ticket.status, 'queued')
  assert.equal(answered.body.ticket.pendingQuestion, undefined)
  assert.equal(answered.body.ticket.answers.length, 2)
  assert.equal(answered.body.ticket.answers[1].question, '用哪个？')
  assert.equal(answered.body.ticket.answers[1].answer, '选 A')
  assert.equal(answered.body.intent.route, 'answer')
  assert.equal(answered.body.intent.payload.answer, '选 A')
  live = await readRuntimeLive(target)
  const answerActivityCount = live.tickets.tkt_ans.activities.length
  assert.equal(live.tickets.tkt_ans.activities.at(-1).kind, 'answer')
  assert.equal(live.tickets.tkt_ans.activities.at(-1).from, 'awaiting-answer')
  assert.equal(live.tickets.tkt_ans.activities.at(-1).to, 'queued')
  const answerReplay = await post(target, ['engine', 'ticket', 'tkt_ans', 'answer'],
    { answer: '选 A', requestId: 'ans-1' })
  assert.equal(answerReplay.status, 200)
  assert.equal(answerReplay.body.replayed, true)
  live = await readRuntimeLive(target)
  assert.equal(live.tickets.tkt_ans.answers.length, 2)
  assert.equal(live.tickets.tkt_ans.activities.length, answerActivityCount)
  const answerConflict = await post(target, ['engine', 'ticket', 'tkt_ans', 'answer'],
    { answer: '选 B', requestId: 'ans-1' })
  assert.equal(answerConflict.status, 409)
  assert.equal(answerConflict.body.code, 'KERNEL_LEGACY_ACTION_CONFLICT')
  const answerGuard = await post(target, ['engine', 'ticket', 'tkt_ans', 'answer'], { answer: '选 B' })
  assert.equal(answerGuard.status, 409)

  for (const [body, code] of [
    [{}, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ reason: '核对' }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ runId: 'run_unv' }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ runId: 'run_unv', reason: '   ' }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ runId: 'run_unv', reason: 'x'.repeat(501) }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ runId: 5, reason: '核对' }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ runId: 'run_unv', reason: '核对', extra: 1 }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ runId: 'run_unv', reason: '核对', backend: 'claude' }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ runId: 'run_unv', reason: '核对', route: {} }, 'KERNEL_COMPAT_WRITE_UNSUPPORTED'],
  ]) {
    const response = await post(target, ['engine', 'ticket', 'tkt_unv', 'acknowledge-run'], body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.body.code, code, JSON.stringify(body))
  }
  const ackMismatch = await post(target, ['engine', 'ticket', 'tkt_unv', 'acknowledge-run'],
    { runId: 'run_other', reason: '核对' })
  assert.equal(ackMismatch.status, 409)
  assert.equal(ackMismatch.body.code, 'KERNEL_COMPAT_TICKET_WRITE_BLOCKED')
  for (const [id, runId] of [['tkt_badrun', 'run_bad'], ['tkt_int', 'run_int'], ['tkt_work', 'run_work']]) {
    const response = await post(target, ['engine', 'ticket', id, 'acknowledge-run'], { runId, reason: '核对' })
    assert.equal(response.status, 409, id)
    assert.equal(response.body.code, 'KERNEL_COMPAT_TICKET_WRITE_BLOCKED', id)
  }
  const runsBeforeAck = (await readRuntimeLive(target)).runs
  const acked = await post(target, ['engine', 'ticket', 'tkt_unv', 'acknowledge-run'],
    { runId: 'run_unv', reason: '确认原 worker 已退出', by: 'operator-a', requestId: 'ack-1' })
  assert.equal(acked.status, 202, JSON.stringify(acked.body))
  assert.equal(acked.body.ticket.status, 'ready')
  const acknowledgement = acked.body.ticket.links.runChecks.run_unv
  assert.equal(acknowledgement.runId, 'run_unv')
  assert.equal(acknowledgement.by, 'operator-a')
  assert.equal(acknowledgement.reason, '确认原 worker 已退出')
  assert.ok(acknowledgement.at)
  assert.equal(acked.body.intent.route, 'acknowledge-run')
  assert.equal(acked.body.intent.queued, false)
  live = await readRuntimeLive(target)
  assert.equal(live.tickets.tkt_unv.status, 'ready')
  assert.deepEqual(live.runs, runsBeforeAck)
  const ackActivityCount = live.tickets.tkt_unv.activities.length
  assert.equal(live.tickets.tkt_unv.activities.at(-1).kind, 'run-check')
  const ackReplay = await post(target, ['engine', 'ticket', 'tkt_unv', 'acknowledge-run'],
    { runId: 'run_unv', reason: '确认原 worker 已退出', by: 'operator-a', requestId: 'ack-1' })
  assert.equal(ackReplay.status, 200)
  assert.equal(ackReplay.body.replayed, true)
  live = await readRuntimeLive(target)
  assert.equal(live.tickets.tkt_unv.activities.length, ackActivityCount)
  const ackConflict = await post(target, ['engine', 'ticket', 'tkt_unv', 'acknowledge-run'],
    { runId: 'run_unv', reason: '另一原因', by: 'operator-a', requestId: 'ack-1' })
  assert.equal(ackConflict.status, 409)
  assert.equal(ackConflict.body.code, 'KERNEL_LEGACY_ACTION_CONFLICT')
  const ackAgain = await post(target, ['engine', 'ticket', 'tkt_unv', 'acknowledge-run'],
    { runId: 'run_unv', reason: '再次核对', by: 'operator-b' })
  assert.equal(ackAgain.status, 200, JSON.stringify(ackAgain.body))
  assert.equal(ackAgain.body.already, true)
  assert.equal(ackAgain.body.acknowledgement.by, 'operator-a')
  live = await readRuntimeLive(target)
  assert.equal(live.tickets.tkt_unv.links.runChecks.run_unv.by, 'operator-a')
  assert.equal(live.tickets.tkt_unv.activities.length, ackActivityCount)
  assert.deepEqual(live.runs, runsBeforeAck)

  for (const [body, code] of [
    [{ runId: 5 }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ runId: '   ', requestId: 'r-1' }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ runId: 'run_int', extra: 1 }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ runId: 'run_int', backend: 'claude' }, 'KERNEL_COMPAT_WRITE_INVALID'],
    [{ runId: 'run_int', route: {} }, 'KERNEL_COMPAT_WRITE_UNSUPPORTED'],
  ]) {
    const response = await post(target, ['engine', 'ticket', 'tkt_int', 'resume'], body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.body.code, code, JSON.stringify(body))
  }
  for (const [id, body] of [
    ['tkt_badrun', {}], ['tkt_work', {}], ['tkt_unv', { runId: 'run_unv' }], ['tkt_int', { runId: 'run_stop' }],
  ]) {
    const response = await post(target, ['engine', 'ticket', id, 'resume'], body)
    assert.equal(response.status, 409, id)
    assert.equal(response.body.code, 'KERNEL_COMPAT_TICKET_WRITE_BLOCKED', id)
  }
  const resumeUnvBlocked = await post(target, ['engine', 'ticket', 'tkt_unv', 'resume'],
    { runId: 'run_unv', requestId: 'resume-unv-1' })
  assert.equal(resumeUnvBlocked.status, 409)
  assert.equal(resumeUnvBlocked.body.code, 'KERNEL_COMPAT_TICKET_WRITE_BLOCKED')
  const runAfterAck = await post(target, ['engine', 'ticket', 'tkt_unv', 'run'],
    { dryRun: false, requestId: 'run-unv-after-ack' })
  assert.equal(runAfterAck.status, 202, JSON.stringify(runAfterAck.body))
  assert.equal(runAfterAck.body.ticket.status, 'queued')
  const runAfterAckReplay = await post(target, ['engine', 'ticket', 'tkt_unv', 'run'],
    { dryRun: false, requestId: 'run-unv-after-ack' })
  assert.equal(runAfterAckReplay.status, 200)
  assert.equal(runAfterAckReplay.body.replayed, true)
  const resumeQueuedGuard = await post(target, ['engine', 'ticket', 'tkt_unv', 'resume'],
    { runId: 'run_unv', requestId: 'resume-new' })
  assert.equal(resumeQueuedGuard.status, 409)
  const resumeStopped = await post(target, ['engine', 'ticket', 'tkt_stop', 'resume'], { runId: 'run_stop' })
  assert.equal(resumeStopped.status, 202, JSON.stringify(resumeStopped.body))
  assert.equal(resumeStopped.body.ticket.status, 'queued')
  assert.equal(resumeStopped.body.intent.route, 'resume')
  assert.equal(resumeStopped.body.intent.payload.runId, 'run_stop')
  assert.equal(resumeStopped.body.intent.queued, true)
  live = await readRuntimeLive(target)
  assert.equal(live.tickets.tkt_stop.activities.at(-1).kind, 'resume')
  assert.equal(live.tickets.tkt_stop.activities.at(-1).from, 'failed')
  assert.equal(live.tickets.tkt_stop.activities.at(-1).to, 'queued')
  const resumeStoppedReplay = await post(target, ['engine', 'ticket', 'tkt_stop', 'resume'], { runId: 'run_stop' })
  assert.equal(resumeStoppedReplay.status, 200)
  assert.equal(resumeStoppedReplay.body.replayed, true)
  const resumeInterrupted = await post(target, ['engine', 'ticket', 'tkt_int', 'resume'], { runId: 'run_int' })
  assert.equal(resumeInterrupted.status, 202)

  assert.deepEqual(await readFile(join(target, 'legacy/state/live-state.json')), snapshotBefore)
  assert.equal(existsSync(join(target, 'live.json')), false)
  assert.equal(existsSync(join(target, 'live-state.json')), false)
})

test('A0-A plugin routes proxy ticket writes with goal access and no embedded engine', async t => {
  const { apply } = await import('../../index.js')
  const policyObject = { version: 1, goals: { 'G-000001': ['owner'] } }
  const { target } = await fixture(t, {
    goals: [{ id: 'G-000001', objective: '私有目标', repo: 'web', state: 'active', phase: 'testing', round: 1,
      specs: { path: 'x', digest: 'd1', acCount: 1, acIds: ['AC-1'] }, doneWhen: [], acResults: {}, acSources: {},
      acEvidence: {}, issues: [], activity: [] }],
    tickets: {
      tkt_priv: { id: 'tkt_priv', title: '私有工单', status: 'ready', repoId: 'web', goalId: 'G-000001', links: {} },
      tkt_priv2: { id: 'tkt_priv2', title: '私有备用', status: 'ready', repoId: 'web', goalId: 'G-000001', links: {} },
      tkt_priv_gate: { id: 'tkt_priv_gate', title: '私有闸门', status: 'gate-blocked', repoId: 'web',
        goalId: 'G-000001', links: {}, pendingGate: { name: 'unit' } },
      tkt_pub: { id: 'tkt_pub', title: '公开工单', status: 'ready', repoId: 'web', goalId: 'G-000002', links: {} },
    },
    files: { 'goal-access.json': policyObject },
  })
  await ensureRuntimeWith(target)
  const snapshotBefore = await readFile(join(target, 'legacy/state/live-state.json'))
  let handler
  const disposers = []
  const ctx = {
    effect(callback) { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose) },
    webServer: { register(route) { handler = route.handler; return () => {} } },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  await apply(ctx, { stateDir: target })
  t.after(() => { for (const dispose of disposers.reverse()) { try { dispose() } catch { /* disposed */ } } })
  const request = async (method, path, body, peer, headers = { host: '127.0.0.1:1', 'x-superagent-request': '1' }) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const out = { status: 0, json: undefined }
    await handler({
      method, url: path, headers,
      async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
    }, {
      writeHead(status) { out.status = status },
      end(text) { const raw = String(text ?? ''); try { out.json = JSON.parse(raw) } catch { out.json = undefined } },
    }, peer)
    return out
  }
  const owner = { id: 'owner' }, reader = { id: 'reader' }
  const ownerRun = await request('POST', '/superagent/api/engine/ticket/tkt_priv/run',
    { dryRun: true, requestId: 'plug-run-1' }, owner)
  assert.equal(ownerRun.status, 202, JSON.stringify(ownerRun.json))
  assert.equal(ownerRun.json.compat, 'legacy-http.v1')
  assert.equal(ownerRun.json.ticket.status, 'queued')
  assert.equal(ownerRun.json.intent.route, 'run')
  const ownerReplay = await request('POST', '/superagent/api/engine/ticket/tkt_priv/run',
    { dryRun: true, requestId: 'plug-run-1' }, owner)
  assert.equal(ownerReplay.status, 200)
  assert.equal(ownerReplay.json.replayed, true)
  const readerRun = await request('POST', '/superagent/api/engine/ticket/tkt_priv2/run',
    { dryRun: true, requestId: 'plug-run-reader' }, reader)
  assert.equal(readerRun.status, 404)
  const readerGate = await request('POST', '/superagent/api/engine/ticket/tkt_priv_gate/gate',
    { action: 'release', requestId: 'plug-gate-reader' }, reader)
  assert.equal(readerGate.status, 404)
  const anonymousRun = await request('POST', '/superagent/api/engine/ticket/tkt_priv2/run',
    { dryRun: true }, undefined)
  assert.equal(anonymousRun.status, 403)
  const noHeader = await request('POST', '/superagent/api/engine/ticket/tkt_priv2/run',
    { dryRun: true }, owner, { host: '127.0.0.1:1' })
  assert.equal(noHeader.status, 403)
  const badOrigin = await request('POST', '/superagent/api/engine/ticket/tkt_priv2/run',
    { dryRun: true }, owner, { host: '127.0.0.1:1', origin: 'https://evil.example', 'x-superagent-request': '1' })
  assert.equal(badOrigin.status, 403)
  let live = await readRuntimeLive(target)
  assert.equal(live.tickets.tkt_priv2.status, 'ready')
  assert.equal(live.tickets.tkt_priv_gate.status, 'gate-blocked')
  assert.equal((live.tickets.tkt_priv2.activities ?? []).length, 0)
  assert.equal((live.tickets.tkt_priv_gate.activities ?? []).length, 0)
  const ownerGate = await request('POST', '/superagent/api/engine/ticket/tkt_priv_gate/gate',
    { action: 'release', requestId: 'plug-gate-1' }, owner)
  assert.equal(ownerGate.status, 202, JSON.stringify(ownerGate.json))
  assert.equal(ownerGate.json.ticket.status, 'queued')
  assert.equal(ownerGate.json.intent.payload.action, 'release')
  const publicRun = await request('POST', '/superagent/api/engine/ticket/tkt_pub/run',
    { dryRun: true, requestId: 'plug-public-1' }, reader)
  assert.equal(publicRun.status, 202, JSON.stringify(publicRun.json))
  assert.equal(publicRun.json.ticket.status, 'queued')
  assert.deepEqual(await readFile(join(target, 'legacy/state/live-state.json')), snapshotBefore)
  assert.equal(existsSync(join(target, 'live.json')), false)
  assert.equal(existsSync(join(target, 'live-state.json')), false)
})

test('A0-A legacy HTTP write proxy reconciles unknown program slots with idempotency, guards and restart persistence', async t => {
  const goalId = 'G-000030'
  const clean = reconcileLedger(goalId, { status: 'active', deliverStatus: 'pending' })
  const { target } = await fixture(t, {
    goals: [reconcileGoal(goalId)],
    tickets: reconcileTickets,
    files: { [`workflow/${goalId}/state.json`]: clean },
  })
  await seedRuntimeCopy(target)
  const slotId = reconcileSlotId(goalId, clean)
  const reservedLedger = reconcileLedger(goalId, {
    deliverStatus: 'waiting-external',
    reservations: [{ id: slotId, nodeId: 'deliver', kind: 'program', state: 'unknown', tokens: 0, at: RECONCILE_AT }],
  })
  await writeRuntimeLedger(target, goalId, reservedLedger)
  const action = (payload, goal = goalId) => post(target, ['engine', 'goal', goal, 'action'],
    { action: 'workflow.reconcile-program', payload })
  const base = {
    slotId, outcome: 'released', reason: '确认发布未发生', expectedRevision: 1, expectedTarget: 'target-1',
    requestId: 'http-reconcile-1',
  }

  const unknownField = await action({ ...base, extra: 1 })
  assert.equal(unknownField.status, 400)
  assert.equal(unknownField.body.code, 'KERNEL_COMPAT_WRITE_INVALID')
  assert.equal((await action({ ...base, outcome: 'maybe' })).status, 400)
  assert.equal((await action({ ...base, reason: '   ' })).status, 400)
  assert.equal((await action({ ...base, reason: 'x'.repeat(501) })).status, 400)
  assert.equal((await action({ ...base, slotId: 'x'.repeat(201) })).status, 400)
  assert.equal((await action({ ...base, requestId: '' })).status, 400)
  assert.equal((await action({ ...base, requestId: undefined })).status, 400, 'requestId is required')
  const missingRevision = await action({ ...base, expectedRevision: undefined })
  assert.equal(missingRevision.status, 409)
  const missingTarget = await action({ ...base, expectedTarget: undefined })
  assert.equal(missingTarget.status, 409)
  const staleRevision = await action({ ...base, expectedRevision: 99 })
  assert.equal(staleRevision.status, 409)
  assert.equal(staleRevision.body.code, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED')
  assert.equal((await action({ ...base, expectedTarget: 'target-2' })).status, 409)
  assert.equal((await readdir(join(target, 'legacy/runtime/state/workflow', goalId, 'records')).catch(() => [])).length, 0)

  const done = await action({ ...base, actor: { kind: 'human', id: 'forged' } })
  assert.equal(done.status, 200, JSON.stringify(done.body))
  assert.equal(done.body.ok, true)
  assert.equal(done.body.compat, 'legacy-http.v1')
  assert.match(done.body.receipt.recordId, /^progreconcile-[0-9a-f]{32}$/)
  assert.equal(done.body.receipt.slotId, slotId)
  assert.equal(done.body.receipt.outcome, 'released')
  assert.equal(done.body.receipt.nodeId, 'deliver')
  assert.deepEqual(done.body.receipt.actor, { kind: 'local-operator', id: 'local-operator' })
  assert.equal(done.body.receipt.reason, base.reason)
  assert.equal(done.body.receipt.replayed, false)
  assert.equal(done.body.receipt.contractRevision, 1)
  assert.equal(done.body.receipt.target, 'target-1')
  assert.equal(done.body.receipt.slotSnapshot.id, slotId)
  assert.equal(done.body.receipt.slotSnapshot.state, 'unknown')
  assert.equal(done.body.record.kind, 'decision')
  assert.equal(done.body.record.decision, 'program-slot-reconcile')
  assert.equal(done.body.record.slotId, slotId)
  assert.equal(done.body.record.outcome, 'released')
  assert.equal(done.body.record.nodeId, 'deliver')
  assert.equal(done.body.record.contractRevision, 1)
  assert.equal(done.body.record.target, 'target-1')
  assert.equal(done.body.record.slotSnapshot.state, 'unknown')
  assert.deepEqual(done.body.record.actor, { kind: 'local-operator', id: 'local-operator' })
  assert.equal(done.body.record.request.slotId, slotId)
  assert.equal(done.body.record.request.reason, base.reason)
  const after = await readRuntimeLedger(target, goalId)
  const slot = after.budget.reservations.find(entry => entry.id === slotId)
  assert.equal(slot.state, 'released')
  assert.equal(slot.programReconciliation.decisionRef, done.body.receipt.recordId)
  const deliver = after.nodes.find(node => node.id === 'deliver')
  assert.equal(deliver.status, 'pending')
  assert.equal(deliver.lastError, null)
  assert.equal(after.status, 'active')
  assert.equal(after.recordRefs.length, 1)
  assert.equal(after.recordRefs[0].id, done.body.receipt.recordId)
  assert.equal(after.recordRefs[0].digest, recordDigest(done.body.record))
  const recordPath = join(target, 'legacy/runtime/state/workflow', goalId, 'records', `${done.body.receipt.recordId}.json`)
  const stored = JSON.parse(await readFile(recordPath, 'utf8'))
  assert.deepEqual(stored, done.body.record)

  // Same request replays across a fresh store opening; a different payload under the same requestId conflicts.
  const replay = await action(base)
  assert.equal(replay.status, 200, JSON.stringify(replay.body))
  assert.equal(replay.body.receipt.replayed, true)
  assert.equal(replay.body.receipt.recordId, done.body.receipt.recordId)
  assert.equal((await readdir(join(target, 'legacy/runtime/state/workflow', goalId, 'records'))).length, 1)
  const conflict = await action({ ...base, reason: '不同依据' })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.code, 'KERNEL_LEGACY_RECORD_CONFLICT')
  const secondDecision = await action({ ...base, requestId: 'http-reconcile-other' })
  assert.equal(secondDecision.status, 409)
  assert.equal(secondDecision.body.code, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED')

  // A replay repairs a missing record index entry without writing a second decision.
  const damaged = await readRuntimeLedger(target, goalId)
  damaged.recordRefs = []
  await writeRuntimeLedger(target, goalId, damaged)
  const repaired = await action(base)
  assert.equal(repaired.status, 200, JSON.stringify(repaired.body))
  assert.equal(repaired.body.receipt.replayed, true)
  assert.equal((await readRuntimeLedger(target, goalId)).recordRefs.length, 1)
  assert.equal((await readdir(join(target, 'legacy/runtime/state/workflow', goalId, 'records'))).length, 1)

  // After a released reconciliation the node re-arms and completes, clearing the previous reconciliation mark.
  await new Promise(resolve => setImmediate(resolve))
  const previous = await openKernelStore({ root: target, mode: 'independent' })
  try {
    let publishCalls = 0
    const advanced = await new KernelControl(previous).advanceLegacy({ programDeps: {
      publish: async () => { publishCalls += 1; return { status: 'pushed' } },
    } })
    assert.equal(advanced.ok, true)
    assert.equal(publishCalls, 1)
  } finally { previous.close() }
  const completed = await readRuntimeLedger(target, goalId)
  assert.equal(completed.nodes.find(node => node.id === 'deliver').status, 'succeeded')
  const settledSlot = completed.budget.reservations.find(entry => entry.id === slotId)
  assert.equal(settledSlot.state, 'consumed')
  assert.equal(settledSlot.programReconciliation, undefined)
  assert.equal(completed.status, 'completed')
})

test('A0-A legacy HTTP write proxy refuses non-program, reserved, stale and consumed re-arming of program slots', async t => {
  const goalId = 'G-000040'
  const otherGoalId = 'G-000041'
  const clean = reconcileLedger(goalId, { status: 'active', deliverStatus: 'pending' })
  const { target } = await fixture(t, {
    goals: [reconcileGoal(goalId), reconcileGoal(otherGoalId, { workflow: false })],
    tickets: reconcileTickets,
    files: { [`workflow/${goalId}/state.json`]: clean },
  })
  await seedRuntimeCopy(target)
  const slotId = reconcileSlotId(goalId, clean)
  const rejected = await readRuntimeLedger(target, goalId)
  const extra = [
    { id: 'program:reserved-change', nodeId: 'deliver', kind: 'program', state: 'reserved', tokens: 0, at: RECONCILE_AT },
    { id: 'worker-slot', nodeId: 'deliver', kind: 'worker', state: 'unknown', tokens: 0, at: RECONCILE_AT },
    { id: 'program:bot-owner', nodeId: 'implement', kind: 'program', state: 'unknown', tokens: 0, at: RECONCILE_AT },
  ]
  Object.assign(rejected, reconcileLedger(goalId, {
    deliverStatus: 'waiting-external',
    reservations: [{ id: slotId, nodeId: 'deliver', kind: 'program', state: 'unknown', tokens: 0, at: RECONCILE_AT }, ...extra],
  }))
  await writeRuntimeLedger(target, goalId, rejected)
  const action = (payload, goal = goalId) => post(target, ['engine', 'goal', goal, 'action'],
    { action: 'workflow.reconcile-program', payload })
  const payload = { slotId, outcome: 'consumed', reason: '确认外部动作已发生',
    expectedRevision: 1, expectedTarget: 'target-1', requestId: 'http-consume-1' }
  const reserved = await action({ ...payload, slotId: 'program:reserved-change', requestId: 'rej-1' })
  assert.equal(reserved.status, 409)
  assert.equal(reserved.body.code, 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED')
  const nonProgram = await action({ ...payload, slotId: 'worker-slot', requestId: 'rej-2' })
  assert.equal(nonProgram.status, 404)
  const wrongOwner = await action({ ...payload, slotId: 'program:bot-owner', requestId: 'rej-3' })
  assert.equal(wrongOwner.status, 409)
  const missing = await action({ ...payload, slotId: 'missing-slot', requestId: 'rej-4' })
  assert.equal(missing.status, 404)
  const nonWorkflow = await action(payload, otherGoalId)
  assert.equal(nonWorkflow.status, 409)
  assert.equal(nonWorkflow.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
  const recordsDir = join(target, 'legacy/runtime/state/workflow', goalId, 'records')
  assert.equal((await readdir(recordsDir).catch(() => [])).length, 0)

  // Leave only the target unknown slot and reconcile it as consumed.
  await writeRuntimeLedger(target, goalId, reconcileLedger(goalId, {
    deliverStatus: 'waiting-external',
    reservations: [{ id: slotId, nodeId: 'deliver', kind: 'program', state: 'unknown', tokens: 0, at: RECONCILE_AT }],
  }))
  const consumed = await action(payload)
  assert.equal(consumed.status, 200, JSON.stringify(consumed.body))
  assert.equal(consumed.body.receipt.outcome, 'consumed')
  assert.equal(consumed.body.receipt.replayed, false)
  const after = await readRuntimeLedger(target, goalId)
  const slot = after.budget.reservations.find(entry => entry.id === slotId)
  assert.equal(slot.state, 'consumed')
  assert.equal(slot.usageReported, true)
  assert.equal(slot.tokens, 0)
  assert.equal(slot.programReconciliation.decisionRef, consumed.body.receipt.recordId)
  assert.equal((await action({ ...payload, reason: '不同依据' })).status, 409)
  assert.equal((await action({ ...payload, requestId: 'http-consume-2' })).status, 409)

  // A consumed reconciliation confirms the external action happened: advance must not re-arm and must park the node.
  const store = await openKernelStore({ root: target, mode: 'independent' })
  try {
    let publishCalls = 0
    const deps = { publish: async () => { publishCalls += 1; return { status: 'pushed' } } }
    const advanced = await new KernelControl(store).advanceLegacy({ programDeps: deps })
    assert.equal(advanced.ok, true)
    assert.equal(publishCalls, 0)
    const ledger = await readRuntimeLedger(target, goalId)
    const deliver = ledger.nodes.find(node => node.id === 'deliver')
    assert.equal(deliver.status, 'waiting-human')
    assert.equal(deliver.lastError.reasonI18n.code, 'workflow.program-consumed')
    assert.equal(ledger.budget.reservations.find(entry => entry.id === slotId).state, 'consumed')
  } finally { store.close() }
  const restarted = await openKernelStore({ root: target, mode: 'independent' })
  try {
    let publishCalls = 0
    await new KernelControl(restarted).advanceLegacy({ programDeps: {
      publish: async () => { publishCalls += 1; return { status: 'pushed' } },
    } })
    assert.equal(publishCalls, 0)
    const ledger = await readRuntimeLedger(target, goalId)
    assert.equal(ledger.nodes.find(node => node.id === 'deliver').status, 'waiting-human')
    assert.equal(ledger.budget.reservations.find(entry => entry.id === slotId).state, 'consumed')
  } finally { restarted.close() }
})

test('A0-A plugin routes reconcile program slots with server peer actor and goal access grants', async t => {
  const { apply } = await import('../../index.js')
  const goalId = 'G-000050'
  const otherGoalId = 'G-000051'
  const policyObject = { version: 1, goals: { [goalId]: ['owner'] } }
  const clean = reconcileLedger(goalId, { status: 'active', deliverStatus: 'pending' })
  const { target } = await fixture(t, {
    goals: [reconcileGoal(goalId), reconcileGoal(otherGoalId, { workflow: false })],
    tickets: reconcileTickets,
    files: { [`workflow/${goalId}/state.json`]: clean, 'goal-access.json': policyObject },
  })
  await seedRuntimeCopy(target)
  const slotId = reconcileSlotId(goalId, clean)
  await writeRuntimeLedger(target, goalId, reconcileLedger(goalId, {
    deliverStatus: 'waiting-external',
    reservations: [{ id: slotId, nodeId: 'deliver', kind: 'program', state: 'unknown', tokens: 0, at: RECONCILE_AT }],
  }))
  let handler
  const disposers = []
  const ctx = {
    effect(callback) { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose) },
    webServer: { register(route) { handler = route.handler; return () => {} } },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  await apply(ctx, { stateDir: target })
  t.after(() => { for (const dispose of disposers.reverse()) { try { dispose() } catch { /* disposed */ } } })
  const request = async (method, path, body, peer) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const out = { status: 0, json: undefined }
    await handler({
      method, url: path, headers: { host: '127.0.0.1:1', 'x-superagent-request': '1' },
      async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
    }, {
      writeHead(status) { out.status = status },
      end(text) { const raw = String(text ?? ''); try { out.json = JSON.parse(raw) } catch { out.json = undefined } },
    }, peer)
    return out
  }
  const payload = {
    slotId, outcome: 'released', reason: '已核对：发布前进程退出', expectedRevision: 1, expectedTarget: 'target-1',
    requestId: 'plugin-reconcile-1', actor: { kind: 'human', id: 'forged' },
  }
  const endpoint = `/superagent/api/engine/goal/${goalId}/action`
  const reader = await request('POST', endpoint, { action: 'workflow.reconcile-program', payload }, { id: 'reader' })
  assert.equal(reader.status, 404)
  const anonymous = await request('POST', endpoint, { action: 'workflow.reconcile-program', payload }, undefined)
  assert.equal(anonymous.status, 403)
  const recordsDir = join(target, 'legacy/runtime/state/workflow', goalId, 'records')
  assert.equal((await readdir(recordsDir).catch(() => [])).length, 0)
  assert.equal((await readRuntimeLedger(target, goalId)).status, 'waiting')

  const owner = { id: 'owner' }
  const badField = await request('POST', endpoint, {
    action: 'workflow.reconcile-program', payload: { ...payload, extra: true },
  }, owner)
  assert.equal(badField.status, 400)
  const badOutcome = await request('POST', endpoint, {
    action: 'workflow.reconcile-program', payload: { ...payload, outcome: 'maybe' },
  }, owner)
  assert.equal(badOutcome.status, 400)
  const nonWorkflow = await request('POST', `/superagent/api/engine/goal/${otherGoalId}/action`, {
    action: 'workflow.reconcile-program', payload,
  }, owner)
  assert.equal(nonWorkflow.status, 409)
  assert.equal(nonWorkflow.json.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')

  const done = await request('POST', endpoint, { action: 'workflow.reconcile-program', payload }, owner)
  assert.equal(done.status, 200, JSON.stringify(done.json))
  assert.equal(done.json.receipt.replayed, false)
  assert.deepEqual(done.json.receipt.actor, { kind: 'operator', id: 'owner' })
  assert.deepEqual(done.json.record.actor, { kind: 'operator', id: 'owner' })
  assert.notEqual(done.json.receipt.actor.id, 'forged')
  const ledger = await readRuntimeLedger(target, goalId)
  const slot = ledger.budget.reservations.find(entry => entry.id === slotId)
  assert.equal(slot.state, 'released')
  assert.deepEqual(slot.programReconciliation.actor, { kind: 'operator', id: 'owner' })
  assert.equal(ledger.nodes.find(node => node.id === 'deliver').status, 'pending')
  assert.equal(ledger.status, 'active')
  const stored = JSON.parse(await readFile(join(recordsDir, `${done.json.receipt.recordId}.json`), 'utf8'))
  assert.deepEqual(stored.actor, { kind: 'operator', id: 'owner' })
  const replay = await request('POST', endpoint, { action: 'workflow.reconcile-program', payload }, owner)
  assert.equal(replay.status, 200)
  assert.equal(replay.json.receipt.replayed, true)
  assert.equal(replay.json.receipt.recordId, done.json.receipt.recordId)

  // A direct compatibility proxy call without a peer falls back to the local operator identity.
  const directSlot = 'program:direct-slot'
  const directLedger = await readRuntimeLedger(target, goalId)
  directLedger.status = 'waiting'
  directLedger.budget.reservations.push({
    id: directSlot, nodeId: 'deliver', kind: 'program', state: 'unknown', tokens: 0, at: RECONCILE_AT,
  })
  directLedger.nodes.find(node => node.id === 'deliver').status = 'waiting-external'
  directLedger.nodes.find(node => node.id === 'deliver').lastError = {
    class: 'environment', reason: '再次未知', reasonI18n: { code: 'workflow.program-reconcile' },
  }
  await writeRuntimeLedger(target, goalId, directLedger)
  const direct = await post(target, ['engine', 'goal', goalId, 'action'], {
    action: 'workflow.reconcile-program',
    payload: { ...payload, slotId: directSlot, outcome: 'consumed', requestId: 'plugin-reconcile-direct',
      actor: { kind: 'human', id: 'forged-direct' } },
  })
  assert.equal(direct.status, 200, JSON.stringify(direct.body))
  assert.deepEqual(direct.body.receipt.actor, { kind: 'local-operator', id: 'local-operator' })
})

const WORKFLOW_WRITE_AT = '2026-01-01T00:00:00.000Z'

function workflowWriteContract(acs) {
  const base = buildContract({ revision: 1, specDigest: 'spec-1', acs })
  const contract = { ...base, target: 'target-1', environment: 'uat', confirmedAt: WORKFLOW_WRITE_AT,
    confirmationRef: 'dec_confirm', endpoint: 'report-delivered', authority: {} }
  return { base, contract }
}

function manualWriteAcs() {
  return [
    { id: 'AC-1', title: '人工核对一', scenario: '人工核对', action: '核对', expected: '通过', evidence: '人工' },
    { id: 'AC-2', title: '人工核对二', scenario: '人工核对', action: '核对', expected: '通过', evidence: '人工' },
  ]
}

function verificationRecordFor(base, acId, id, overrides = {}) {
  return {
    id, kind: 'verification', acId, acDigest: base.acs.find(ac => ac.id === acId).digest,
    contractRevision: 1, specDigest: 'spec-1', target: 'target-1', environment: 'uat',
    verifier: { kind: 'human', id: 'u1' }, method: '人工核对', observed: '通过', result: 'passed',
    evidenceRefs: ['manual:ok'], at: WORKFLOW_WRITE_AT, attempt: 'a1', ...overrides,
  }
}

function recordRefOf(record) {
  return { id: record.id, kind: record.kind, at: record.at, digest: recordDigest(record) }
}

function validationOnlyLedger(goalId, contract, { recordRefs = [], nodes, ...extra } = {}) {
  return {
    schemaVersion: 1, goalId, revision: 1, status: 'active',
    template: { id: 'validation-only', version: 2 },
    contract,
    nodes: nodes ?? [
      { id: 'confirm-target', kind: 'human', taskRole: 'confirm-target', status: 'succeeded', dependsOn: [] },
      { id: 'verify-acs', kind: 'program', taskRole: 'verify-acs', status: 'succeeded', dependsOn: ['confirm-target'] },
      { id: 'accept', kind: 'human', taskRole: 'accept', status: 'waiting-human', dependsOn: ['verify-acs'] },
    ],
    budget: { iterations: 0, agentRuns: 0, tokens: 0, stops: 0, tickets: 0, limits: {}, reservations: [] },
    intentions: [], findings: [], recordRefs, waits: [], waitTotals: { count: 0, ms: 0 },
    createdAt: WORKFLOW_WRITE_AT, updatedAt: WORKFLOW_WRITE_AT,
    ...extra,
  }
}

function workflowWriteGoal(goalId, extra = {}) {
  return {
    id: goalId, objective: '验证工作流目标', repo: 'web', state: 'active', phase: 'verification', mode: 'delivery',
    workflowRef: { template: 'validation-only', contractRevision: 1 },
    doneWhen: [{ id: 'all_acs_verified', state: 'waiting' }, { id: 'uat_deployed_ok', state: 'waiting' }],
    activity: [], ...extra,
  }
}

test('A0-A legacy HTTP write proxy signs validation-only workflow acceptances with replay and conflict guards', async t => {
  const goalId = 'G-000100'
  const { base, contract } = workflowWriteContract(manualWriteAcs().slice(0, 1))
  const record = verificationRecordFor(base, 'AC-1', 'ver_ok')
  const digest = acceptanceSnapshotOf(contract, [{ id: 'ver_ok', kind: 'verification', digest: recordDigest(record) }])
  const ledger = validationOnlyLedger(goalId, contract, { recordRefs: [recordRefOf(record)] })
  const { target } = await fixture(t, {
    goals: [workflowWriteGoal(goalId)], tickets: {},
    files: {
      [`workflow/${goalId}/state.json`]: ledger,
      [`workflow/${goalId}/records/ver_ok.json`]: record,
    },
  })
  const action = payload => post(target, ['engine', 'goal', goalId, 'action'], { action: 'workflow.accept', payload })
  const valid = {
    expectedRevision: 1, expectedTarget: 'target-1', expectedAcceptanceDigest: digest,
    requestId: 'accept-1', note: '已核对验证报告，确认签收', actor: { kind: 'human', id: 'forged' },
  }
  assert.equal((await action({ ...valid, extra: 1 })).status, 400)
  assert.equal((await action({ ...valid, note: '   ' })).status, 400)
  assert.equal((await action({ ...valid, requestId: '' })).status, 400)
  assert.equal((await action({ ...valid, expectedRevision: undefined })).status, 400)
  assert.equal((await action({ ...valid, expectedTarget: undefined })).status, 400)
  assert.equal((await action({ ...valid, expectedAcceptanceDigest: undefined })).status, 400)
  assert.equal((await action({ ...valid, expectedRevision: 2 })).status, 409)
  assert.equal((await action({ ...valid, expectedTarget: 'target-2' })).status, 409)
  assert.equal((await action({ ...valid, expectedAcceptanceDigest: '0'.repeat(64) })).status, 409)
  const recordsDir = join(target, 'legacy/runtime/state/workflow', goalId, 'records')
  assert.equal((await readdir(recordsDir).catch(() => [])).filter(name => name.startsWith('accept-')).length, 0)

  const done = await action(valid)
  assert.equal(done.status, 200, JSON.stringify(done.body))
  assert.equal(done.body.ok, true)
  assert.equal(done.body.replayed, false)
  const decisionId = done.body.record.id
  assert.match(decisionId, /^accept-[0-9a-f]{32}$/)
  assert.equal(done.body.record.kind, 'decision')
  assert.equal(done.body.record.decision, 'accept')
  assert.equal(done.body.record.acceptanceDigest, digest)
  assert.equal(done.body.record.target, 'target-1')
  assert.equal(done.body.record.contractRevision, 1)
  assert.deepEqual(done.body.record.actor, { kind: 'local-operator', id: 'local-operator' })
  assert.equal(done.body.record.request.note, valid.note)
  assert.equal(done.body.receipt.decisionRef, decisionId)
  assert.equal(done.body.receipt.endpoint, 'report-delivered')
  const after = await readRuntimeLedger(target, goalId)
  assert.equal(after.status, 'completed')
  assert.equal(after.endpoint, 'report-delivered')
  assert.equal(after.outcome, 'passed')
  assert.equal(after.acceptance.decisionRef, decisionId)
  assert.equal(after.acceptance.acceptanceDigest, digest)
  const acceptNode = after.nodes.find(node => node.id === 'accept')
  assert.equal(acceptNode.status, 'succeeded')
  assert.equal(acceptNode.outputDigest, digest)
  assert.equal(acceptNode.outputs.endpoint, 'report-delivered')
  assert.equal(acceptNode.outputs.acceptanceDigest, digest)
  assert.equal(acceptNode.outputs.decisionRef, decisionId)
  assert.equal(acceptNode.summary, valid.note)
  assert.ok(acceptNode.decisionRefs.includes(decisionId))
  assert.equal(after.recordRefs.find(ref => ref.id === 'ver_ok').digest, recordDigest(record))
  assert.equal(after.recordRefs.find(ref => ref.id === decisionId).digest, recordDigest(done.body.record))
  const goalDoc = JSON.parse(await readFile(join(target, 'legacy/runtime/state/goals.json'), 'utf8'))
  const doneGoal = goalDoc.goals.find(goal => goal.id === goalId)
  assert.equal(doneGoal.state, 'done')
  assert.equal(doneGoal.phase, 'verdict')
  assert.equal(doneGoal.endpoint, 'report-delivered')
  assert.equal(doneGoal.doneWhen.find(item => item.id === 'uat_deployed_ok').state, 'met')
  const recordPath = join(recordsDir, `${decisionId}.json`)
  const decisionBytes = await readFile(recordPath)
  assert.deepEqual(JSON.parse(decisionBytes.toString('utf8')), done.body.record)
  assert.deepEqual((await readdir(recordsDir)).sort(), [`${decisionId}.json`, 'ver_ok.json'].sort())

  const replay = await action(valid)
  assert.equal(replay.status, 200, JSON.stringify(replay.body))
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.record.id, decisionId)
  assert.deepEqual(await readFile(recordPath), decisionBytes)
  const conflict = await action({ ...valid, note: '不同核对说明' })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.code, 'KERNEL_LEGACY_RECORD_CONFLICT')
  assert.equal((await action({ ...valid, requestId: 'accept-2' })).status, 409)

  // Tampered evidence or decision originals are refused instead of producing a second signature.
  const tamperedEvidence = { ...record, observed: '被改写的观察结果' }
  await writeFile(join(recordsDir, 'ver_ok.json'), `${JSON.stringify(tamperedEvidence)}\n`, { mode: 0o600 })
  const replayTampered = await action(valid)
  assert.equal(replayTampered.status, 409, JSON.stringify(replayTampered.body))
  assert.deepEqual(await readFile(recordPath), decisionBytes)
})

test('A0-A workflow accept refuses non-workflow, wrong template, pending upstream, hard rules and corrupt evidence', async t => {
  const { base, contract } = workflowWriteContract(manualWriteAcs().slice(0, 1))
  const record = verificationRecordFor(base, 'AC-1', 'ver_ok')
  const digest = acceptanceSnapshotOf(contract, [{ id: 'ver_ok', kind: 'verification', digest: recordDigest(record) }])
  const payload = {
    expectedRevision: 1, expectedTarget: 'target-1', expectedAcceptanceDigest: digest,
    requestId: 'accept-guard-1', note: '核对后签收',
  }
  const nonWorkflow = await fixture(t, {
    goals: [{ id: 'G-000101', objective: '普通目标', repo: 'web', state: 'active', phase: 'testing',
      specs: { acIds: ['AC-1'] }, doneWhen: [], activity: [] }],
    tickets: {},
  })
  const nonWorkflowResult = await post(nonWorkflow.target, ['engine', 'goal', 'G-000101', 'action'],
    { action: 'workflow.accept', payload })
  assert.equal(nonWorkflowResult.status, 409)
  assert.equal(nonWorkflowResult.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')

  const wrongTemplate = await fixture(t, {
    goals: [workflowWriteGoal('G-000102', { workflowRef: { template: 'change', contractRevision: 1 } })], tickets: {},
    files: {
      'workflow/G-000102/state.json': validationOnlyLedger('G-000102', contract, {
        recordRefs: [recordRefOf(record)],
        extra: true,
        template: { id: 'change', version: 4 },
      }),
      'workflow/G-000102/records/ver_ok.json': record,
    },
  })
  const wrongTemplateResult = await post(wrongTemplate.target, ['engine', 'goal', 'G-000102', 'action'],
    { action: 'workflow.accept', payload: { ...payload, requestId: 'accept-guard-2' } })
  assert.equal(wrongTemplateResult.status, 409)

  const pendingUpstream = await fixture(t, {
    goals: [workflowWriteGoal('G-000103')], tickets: {},
    files: {
      'workflow/G-000103/state.json': validationOnlyLedger('G-000103', contract, {
        recordRefs: [recordRefOf(record)],
        nodes: [
          { id: 'confirm-target', kind: 'human', taskRole: 'confirm-target', status: 'succeeded', dependsOn: [] },
          { id: 'verify-acs', kind: 'program', taskRole: 'verify-acs', status: 'running', dependsOn: ['confirm-target'] },
          { id: 'accept', kind: 'human', taskRole: 'accept', status: 'waiting-human', dependsOn: ['verify-acs'] },
        ],
      }),
      'workflow/G-000103/records/ver_ok.json': record,
    },
  })
  const pendingResult = await post(pendingUpstream.target, ['engine', 'goal', 'G-000103', 'action'],
    { action: 'workflow.accept', payload: { ...payload, requestId: 'accept-guard-3' } })
  assert.equal(pendingResult.status, 409)

  const stoppedGoal = await fixture(t, {
    goals: [workflowWriteGoal('G-000104', { stopped: true })], tickets: {},
    files: {
      'workflow/G-000104/state.json': validationOnlyLedger('G-000104', contract, {
        recordRefs: [recordRefOf(record)],
      }),
      'workflow/G-000104/records/ver_ok.json': record,
    },
  })
  const stoppedResult = await post(stoppedGoal.target, ['engine', 'goal', 'G-000104', 'action'],
    { action: 'workflow.accept', payload: { ...payload, requestId: 'accept-guard-4' } })
  assert.equal(stoppedResult.status, 409)

  const missingEvidence = await fixture(t, {
    goals: [workflowWriteGoal('G-000105')], tickets: {},
    files: {
      'workflow/G-000105/state.json': validationOnlyLedger('G-000105', contract, {
        recordRefs: [recordRefOf(record)],
      }),
    },
  })
  const missingResult = await post(missingEvidence.target, ['engine', 'goal', 'G-000105', 'action'],
    { action: 'workflow.accept', payload: { ...payload, requestId: 'accept-guard-5' } })
  assert.equal(missingResult.status, 409)
  assert.equal((await readdir(join(missingEvidence.target, 'legacy/runtime/state/workflow/G-000105/records'))
    .catch(() => [])).length, 0)
  assert.equal((await readRuntimeLedger(missingEvidence.target, 'G-000105')).status, 'active')

  const orphanEvidence = await fixture(t, {
    goals: [workflowWriteGoal('G-000106')], tickets: {},
    files: {
      'workflow/G-000106/state.json': validationOnlyLedger('G-000106', contract),
      'workflow/G-000106/records/ver_ok.json': record,
    },
  })
  const orphanResult = await post(orphanEvidence.target, ['engine', 'goal', 'G-000106', 'action'],
    { action: 'workflow.accept', payload: { ...payload, requestId: 'accept-guard-6' } })
  assert.equal(orphanResult.status, 409)
  assert.equal((await readRuntimeLedger(orphanEvidence.target, 'G-000106')).status, 'active')

  // An accepted-with-exceptions ledger still refuses signing when the waived AC is a hard rule.
  const failedRecord = verificationRecordFor(base, 'AC-1', 'ver_fail', { result: 'failed', observed: '失败' })
  const failure = evaluateAcs({ contract, records: [failedRecord], target: 'target-1' })
    .results.find(result => result.acId === 'AC-1')
  assert.ok(failure.failureDigest)
  const exceptionRecord = {
    id: 'exc_1', kind: 'exception', acId: 'AC-1', acDigest: base.acs[0].digest, contractRevision: 1,
    specDigest: 'spec-1', target: 'target-1', environment: 'uat', failureDigest: failure.failureDigest,
    attempt: 'a1', reason: '接受风险', actor: { kind: 'human', id: 'u1' }, at: WORKFLOW_WRITE_AT,
  }
  const exceptionDigest = acceptanceSnapshotOf(contract, [
    { id: 'ver_fail', kind: 'verification', digest: recordDigest(failedRecord) },
    { id: 'exc_1', kind: 'exception', digest: recordDigest(exceptionRecord) },
  ])
  const hardRule = await fixture(t, {
    goals: [workflowWriteGoal('G-000107')], tickets: {},
    files: {
      'live.json': { enabled: false, paused: false, octo: { watchChatIds: [] }, repos: [{
        id: 'web', name: 'Web', baseBranch: 'dev', gitlab: { targetBranch: 'dev' },
        workflow: { nonWaivable: ['AC-1'] },
      }] },
      'workflow/G-000107/state.json': validationOnlyLedger('G-000107', contract, {
        recordRefs: [recordRefOf(failedRecord), recordRefOf(exceptionRecord)],
      }),
      'workflow/G-000107/records/ver_fail.json': failedRecord,
      'workflow/G-000107/records/exc_1.json': exceptionRecord,
    },
  })
  const hardResult = await post(hardRule.target, ['engine', 'goal', 'G-000107', 'action'],
    { action: 'workflow.accept', payload: {
      ...payload, expectedAcceptanceDigest: exceptionDigest, requestId: 'accept-guard-7',
    } })
  assert.equal(hardResult.status, 409)

  // A decision original written before the ledger commit is reused instead of producing a second signature.
  const crashGoalId = 'G-000108'
  const crashRequest = {
    expectedRevision: 1, expectedTarget: 'target-1', expectedAcceptanceDigest: digest,
    note: '崩溃恢复签收', actor: { kind: 'local-operator', id: 'local-operator' },
  }
  const crashDecisionId = `accept-${createHash('sha256').update('crash-accept').digest('hex').slice(0, 32)}`
  const crashDecision = {
    id: crashDecisionId, kind: 'decision', decision: 'accept', request: crashRequest,
    actor: { kind: 'local-operator', id: 'local-operator' }, target: 'target-1', contractRevision: 1,
    acceptanceDigest: digest, at: WORKFLOW_WRITE_AT,
  }
  const crash = await fixture(t, {
    goals: [workflowWriteGoal(crashGoalId)], tickets: {},
    files: {
      [`workflow/${crashGoalId}/state.json`]: validationOnlyLedger(crashGoalId, contract, {
        recordRefs: [recordRefOf(record)],
      }),
      [`workflow/${crashGoalId}/records/ver_ok.json`]: record,
      [`workflow/${crashGoalId}/records/${crashDecisionId}.json`]: crashDecision,
    },
  })
  const crashPath = join(crash.target, 'legacy/runtime/state/workflow', crashGoalId, 'records', `${crashDecisionId}.json`)
  const crashResult = await post(crash.target, ['engine', 'goal', crashGoalId, 'action'], {
    action: 'workflow.accept', payload: {
      expectedRevision: 1, expectedTarget: 'target-1', expectedAcceptanceDigest: digest,
      requestId: 'crash-accept', note: '崩溃恢复签收',
    },
  })
  assert.equal(crashResult.status, 200, JSON.stringify(crashResult.body))
  assert.equal(crashResult.body.record.id, crashDecisionId)
  assert.equal(crashResult.body.record.at, WORKFLOW_WRITE_AT)
  const crashLedger = await readRuntimeLedger(crash.target, crashGoalId)
  assert.equal(crashLedger.status, 'completed')
  assert.ok(crashLedger.recordRefs.some(ref => ref.id === crashDecisionId && ref.digest === recordDigest(crashDecision)))
  assert.equal((await readdir(dirname(crashPath))).filter(name => name.startsWith('accept-')).length, 1)
})

test('A0-A legacy HTTP write proxy imports verification records atomically with immutable originals and replay repair', async t => {
  const goalId = 'G-000110'
  const { base, contract } = workflowWriteContract(manualWriteAcs())
  const ledger = validationOnlyLedger(goalId, contract)
  const { target } = await fixture(t, {
    goals: [workflowWriteGoal(goalId)], tickets: {},
    files: { [`workflow/${goalId}/state.json`]: ledger },
  })
  const importAction = payload => post(target, ['engine', 'goal', goalId, 'action'],
    { action: 'workflow.validation.import', payload })
  const input = {
    id: 'ver_imp_1', kind: 'verification', at: WORKFLOW_WRITE_AT, acId: 'AC-1',
    acDigest: base.acs[0].digest, contractRevision: 1, specDigest: 'spec-1', target: 'target-1',
    environment: 'uat', verifier: { kind: 'human', id: 'qa' }, method: '外部核对', observed: '通过',
    result: 'passed', evidenceRefs: ['manual:外部记录'], actor: 'forged',
  }
  const basePayload = { records: [input], requestId: 'import-1' }
  assert.equal((await importAction({ ...basePayload, extra: 1 })).status, 400)
  assert.equal((await importAction({ records: [], requestId: 'import-empty' })).status, 400)
  assert.equal((await importAction({ inputs: [input], records: 'bad', requestId: 'import-bad' })).status, 400)
  const wrongKind = await importAction({ records: [{ ...input, kind: 'exception' }], requestId: 'import-bad-kind' })
  assert.equal(wrongKind.status, 400)
  const badTime = await importAction({ records: [{ ...input, at: 'not-a-date' }], requestId: 'import-bad-at' })
  assert.equal(badTime.status, 400)
  const badId = await importAction({ records: [{ ...input, id: 'bad/id' }], requestId: 'import-bad-id' })
  assert.equal(badId.status, 400)
  // A stale binding in the same batch must reject the whole batch without writing any original.
  const staleBatch = await importAction({
    records: [input, { ...input, id: 'ver_imp_2', acId: 'AC-2', acDigest: base.acs[1].digest, target: 'old-target' }],
    requestId: 'import-stale',
  })
  assert.equal(staleBatch.status, 400)
  const staleRevision = await importAction({ records: [{ ...input, contractRevision: 2 }], requestId: 'import-r2' })
  assert.equal(staleRevision.status, 400)
  const staleSpec = await importAction({ records: [{ ...input, specDigest: 'spec-2' }], requestId: 'import-spec' })
  assert.equal(staleSpec.status, 400)
  const missingBinding = await importAction({ records: [{ ...input, acDigest: '' }], requestId: 'import-gap' })
  assert.equal(missingBinding.status, 400)
  const recordsDir = join(target, 'legacy/runtime/state/workflow', goalId, 'records')
  assert.equal((await readdir(recordsDir).catch(() => [])).length, 0)
  assert.equal((await readRuntimeLedger(target, goalId)).recordRefs.length, 0)

  const created = await importAction(basePayload)
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.equal(created.body.created, 1)
  assert.equal(created.body.reused, 0)
  assert.equal(created.body.records.length, 1)
  assert.equal(created.body.records[0].id, 'ver_imp_1')
  assert.equal(created.body.records[0].kind, 'verification')
  assert.equal(created.body.records[0].acId, 'AC-1')
  assert.equal(created.body.records[0].result, 'passed')
  assert.equal(created.body.records[0].actor, 'local-operator')
  const storedPath = join(recordsDir, 'ver_imp_1.json')
  const storedText = await readFile(storedPath, 'utf8')
  const stored = JSON.parse(storedText)
  assert.deepEqual(stored, created.body.records[0])
  const storedStat = await stat(storedPath)
  assert.equal(storedStat.mode & 0o777, 0o600)
  const afterCreate = await readRuntimeLedger(target, goalId)
  const importedRef = afterCreate.recordRefs.find(ref => ref.id === 'ver_imp_1')
  assert.equal(importedRef.kind, 'verification')
  assert.equal(importedRef.at, WORKFLOW_WRITE_AT)
  assert.equal(importedRef.digest, recordDigest(stored))
  const statePath = join(target, 'legacy/runtime/state/workflow', goalId, 'state.json')
  const stateAfterCreate = await readFile(statePath)

  const replay = await importAction(basePayload)
  assert.equal(replay.status, 200, JSON.stringify(replay.body))
  assert.equal(replay.body.created, 0)
  assert.equal(replay.body.reused, 1)
  assert.equal(replay.body.records[0].id, 'ver_imp_1')
  assert.equal(await readFile(storedPath, 'utf8'), storedText)
  assert.equal((await stat(storedPath)).mtimeMs, storedStat.mtimeMs)
  assert.deepEqual(await readFile(statePath), stateAfterCreate)
  assert.equal((await readRuntimeLedger(target, goalId)).recordRefs.length, 1)

  const conflict = await importAction({ records: [{ ...input, observed: '改过的观察结果' }], requestId: 'import-1' })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.code, 'KERNEL_LEGACY_RECORD_CONFLICT')
  assert.equal(await readFile(storedPath, 'utf8'), storedText)
  const sameIdConflict = await importAction({ records: [{ ...input, observed: '不同内容' }], requestId: 'import-other' })
  assert.equal(sameIdConflict.status, 409)
  assert.equal(sameIdConflict.body.code, 'KERNEL_LEGACY_RECORD_CONFLICT')

  const inputsDerived = await importAction({
    inputs: [{ acId: 'AC-2', acDigest: base.acs[1].digest, contractRevision: 1, specDigest: 'spec-1',
      target: 'target-1', environment: 'uat', verifier: { kind: 'human', id: 'qa' }, method: '外部核对',
      observed: '通过', result: 'passed', evidenceRefs: ['manual:另外的记录'] }],
    requestId: 'import-inputs-1',
  })
  assert.equal(inputsDerived.status, 200, JSON.stringify(inputsDerived.body))
  assert.equal(inputsDerived.body.created, 1)
  assert.match(inputsDerived.body.records[0].id, /^[A-Za-z0-9._-]{1,80}$/)
  assert.equal(inputsDerived.body.records[0].kind, 'verification')
  assert.ok(inputsDerived.body.records[0].at)
  assert.equal((await readRuntimeLedger(target, goalId)).recordRefs.length, 2)

  // A crash orphan (original written, index not committed) is reused and indexed without rewriting the file.
  const orphanPayload = { records: [{ ...input, id: 'ver_orphan' }], requestId: 'import-orphan' }
  const orphanCreated = await importAction(orphanPayload)
  assert.equal(orphanCreated.status, 200, JSON.stringify(orphanCreated.body))
  const orphanPath = join(recordsDir, 'ver_orphan.json')
  const orphanBytes = await readFile(orphanPath)
  const orphanStat = await stat(orphanPath)
  const orphanLedger = await readRuntimeLedger(target, goalId)
  orphanLedger.recordRefs = orphanLedger.recordRefs.filter(ref => ref.id !== 'ver_orphan')
  await writeRuntimeLedger(target, goalId, orphanLedger)
  const orphanReplay = await importAction(orphanPayload)
  assert.equal(orphanReplay.status, 200, JSON.stringify(orphanReplay.body))
  assert.equal(orphanReplay.body.created, 0)
  assert.equal(orphanReplay.body.reused, 1)
  assert.deepEqual(await readFile(orphanPath), orphanBytes)
  assert.equal((await stat(orphanPath)).mtimeMs, orphanStat.mtimeMs)
  assert.ok((await readRuntimeLedger(target, goalId)).recordRefs.some(ref => ref.id === 'ver_orphan'))

  // Missing original behind an index entry and corrupted originals are refused without writes.
  const indexOnly = await readRuntimeLedger(target, goalId)
  indexOnly.recordRefs.push({ id: 'ver_missing', kind: 'verification', at: WORKFLOW_WRITE_AT, digest: '0'.repeat(64) })
  await writeRuntimeLedger(target, goalId, indexOnly)
  const missingOriginal = await importAction({ records: [{ ...input, id: 'ver_missing' }], requestId: 'import-missing' })
  assert.equal(missingOriginal.status, 409)
  const damaged = await readRuntimeLedger(target, goalId)
  damaged.recordRefs = damaged.recordRefs.filter(ref => ref.id !== 'ver_missing')
  await writeRuntimeLedger(target, goalId, damaged)
  const damagedPath = join(recordsDir, 'ver_orphan.json')
  const damagedBefore = await readFile(damagedPath)
  await writeFile(damagedPath, '{not json', { mode: 0o600 })
  const damagedReplay = await importAction(orphanPayload)
  assert.equal(damagedReplay.status, 409)
  assert.equal(damagedReplay.body.code, 'KERNEL_LEGACY_RECORD_CORRUPT')
  await writeFile(damagedPath, damagedBefore, { mode: 0o600 })

  const unconfirmed = await fixture(t, {
    goals: [workflowWriteGoal('G-000111')], tickets: {},
    files: {
      'workflow/G-000111/state.json': validationOnlyLedger('G-000111', {
        ...contract, confirmedAt: null, target: '',
      }),
    },
  })
  const unconfirmedResult = await post(unconfirmed.target, ['engine', 'goal', 'G-000111', 'action'], {
    action: 'workflow.validation.import', payload: { records: [input], requestId: 'import-unconfirmed' },
  })
  assert.equal(unconfirmedResult.status, 409)
  const nonWorkflow = await fixture(t, {
    goals: [{ id: 'G-000112', objective: '普通目标', repo: 'web', state: 'active', phase: 'testing',
      specs: { acIds: ['AC-1'] }, doneWhen: [], activity: [] }],
    tickets: {},
  })
  const nonWorkflowResult = await post(nonWorkflow.target, ['engine', 'goal', 'G-000112', 'action'], {
    action: 'workflow.validation.import', payload: { records: [input], requestId: 'import-nonworkflow' },
  })
  assert.equal(nonWorkflowResult.status, 409)
  assert.equal(nonWorkflowResult.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
})

test('AC-LEGACY-HTTP-WORKFLOW-WRITES-01 workflow accept rejects incomplete recordRefs without backfill or signing', async t => {
  const { base, contract } = workflowWriteContract(manualWriteAcs().slice(0, 1))
  const record = verificationRecordFor(base, 'AC-1', 'ver_ok')
  const digest = recordDigest(record)
  const snapshot = acceptanceSnapshotOf(contract, [{ id: 'ver_ok', kind: 'verification', digest }])
  const variants = [
    ['missing kind', { id: 'ver_ok', at: record.at, digest }],
    ['empty kind', { id: 'ver_ok', kind: '', at: record.at, digest }],
    ['missing digest', { id: 'ver_ok', kind: 'verification', at: record.at }],
    ['empty digest', { id: 'ver_ok', kind: 'verification', at: record.at, digest: '' }],
    ['missing at', { id: 'ver_ok', kind: 'verification', digest }],
    ['mismatched at', { id: 'ver_ok', kind: 'verification', at: '2025-12-31T00:00:00.000Z', digest }],
    ['mismatched digest', { id: 'ver_ok', kind: 'verification', at: record.at, digest: 'f'.repeat(64) }],
  ]
  for (const [index, [label, ref]] of variants.entries()) {
    const goalId = `G-00012${index}`
    const { target } = await fixture(t, {
      goals: [workflowWriteGoal(goalId)], tickets: {},
      files: {
        [`workflow/${goalId}/state.json`]: validationOnlyLedger(goalId, contract, { recordRefs: [ref] }),
        [`workflow/${goalId}/records/ver_ok.json`]: record,
      },
    })
    const result = await post(target, ['engine', 'goal', goalId, 'action'], {
      action: 'workflow.accept', payload: {
        expectedRevision: 1, expectedTarget: 'target-1', expectedAcceptanceDigest: snapshot,
        requestId: `accept-ref-${index}`, note: '核对签收',
      },
    })
    assert.equal(result.status, 409, `${label}: ${JSON.stringify(result.body)}`)
    const after = await readRuntimeLedger(target, goalId)
    assert.deepEqual(after.recordRefs, [ref], `${label}: index must not be backfilled`)
    assert.equal(after.status, 'active', label)
    assert.equal(after.nodes.find(node => node.id === 'accept').status, 'waiting-human', label)
    const recordsDir = join(target, 'legacy/runtime/state/workflow', goalId, 'records')
    assert.equal((await readdir(recordsDir)).filter(name => name.startsWith('accept-')).length, 0, label)
    const goalsDoc = JSON.parse(await readFile(join(target, 'legacy/runtime/state/goals.json'), 'utf8'))
    assert.equal(goalsDoc.goals.find(goal => goal.id === goalId).state, 'active', label)
  }

  // A replay must not tolerate or repair incomplete decisionRefs/evidence index metadata either.
  const goalId = 'G-000128'
  const validRef = { id: 'ver_ok', kind: 'verification', at: record.at, digest }
  const { target } = await fixture(t, {
    goals: [workflowWriteGoal(goalId)], tickets: {},
    files: {
      [`workflow/${goalId}/state.json`]: validationOnlyLedger(goalId, contract, { recordRefs: [validRef] }),
      [`workflow/${goalId}/records/ver_ok.json`]: record,
    },
  })
  const payload = {
    expectedRevision: 1, expectedTarget: 'target-1', expectedAcceptanceDigest: snapshot,
    requestId: 'accept-ref-replay', note: '核对签收',
  }
  const accepted = await post(target, ['engine', 'goal', goalId, 'action'], { action: 'workflow.accept', payload })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
  const decisionId = accepted.body.record.id
  const complete = await readRuntimeLedger(target, goalId)
  const decisionRef = complete.recordRefs.find(ref => ref.id === decisionId)
  const statePath = join(target, 'legacy/runtime/state/workflow', goalId, 'state.json')
  const decisionVariants = [
    ['missing kind', { id: decisionId, at: decisionRef.at, digest: decisionRef.digest }],
    ['missing digest', { id: decisionId, kind: 'decision', at: decisionRef.at }],
    ['empty digest', { id: decisionId, kind: 'decision', at: decisionRef.at, digest: '' }],
    ['missing at', { id: decisionId, kind: 'decision', digest: decisionRef.digest }],
    ['mismatched at', { id: decisionId, kind: 'decision', at: '2025-12-31T00:00:00.000Z', digest: decisionRef.digest }],
  ]
  for (const [index, [label, ref]] of decisionVariants.entries()) {
    const damaged = await readRuntimeLedger(target, goalId)
    damaged.recordRefs = damaged.recordRefs.map(entry => entry.id === decisionId ? ref : entry)
    await writeRuntimeLedger(target, goalId, damaged)
    const before = await readFile(statePath, 'utf8')
    const replay = await post(target, ['engine', 'goal', goalId, 'action'],
      { action: 'workflow.accept', payload })
    assert.equal(replay.status, 409, `${label}: ${JSON.stringify(replay.body)}`)
    assert.equal(await readFile(statePath, 'utf8'), before, `${label}: ledger must stay unchanged`)
    assert.deepEqual((await readRuntimeLedger(target, goalId)).recordRefs.find(entry => entry.id === decisionId),
      ref, `${label}: decision ref must not be repaired`)
    // Restore the complete ref for the next variant.
    const restored = await readRuntimeLedger(target, goalId)
    restored.recordRefs = restored.recordRefs.map(entry => entry.id === decisionId ? decisionRef : entry)
    await writeRuntimeLedger(target, goalId, restored)
  }
})

test('AC-LEGACY-HTTP-WORKFLOW-WRITES-02 import rejects incomplete recordRefs without backfill', async t => {
  const goalId = 'G-000130'
  const { base, contract } = workflowWriteContract(manualWriteAcs())
  const ledger = validationOnlyLedger(goalId, contract)
  const { target } = await fixture(t, {
    goals: [workflowWriteGoal(goalId)], tickets: {},
    files: { [`workflow/${goalId}/state.json`]: ledger },
  })
  const importAction = payload => post(target, ['engine', 'goal', goalId, 'action'],
    { action: 'workflow.validation.import', payload })
  const input = {
    id: 'ver_ref_1', kind: 'verification', at: WORKFLOW_WRITE_AT, acId: 'AC-1',
    acDigest: base.acs[0].digest, contractRevision: 1, specDigest: 'spec-1', target: 'target-1',
    environment: 'uat', verifier: { kind: 'human', id: 'qa' }, method: '外部核对', observed: '通过',
    result: 'passed', evidenceRefs: ['manual:外部记录'],
  }
  const payload = { records: [input], requestId: 'import-ref-1' }
  const created = await importAction(payload)
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const recordsDir = join(target, 'legacy/runtime/state/workflow', goalId, 'records')
  const storedPath = join(recordsDir, 'ver_ref_1.json')
  const storedBytes = await readFile(storedPath)
  const storedStat = await stat(storedPath)
  const statePath = join(target, 'legacy/runtime/state/workflow', goalId, 'state.json')
  const full = await readRuntimeLedger(target, goalId)
  const completeRef = full.recordRefs.find(ref => ref.id === 'ver_ref_1')
  const variants = [
    ['missing kind', { id: 'ver_ref_1', at: completeRef.at, digest: completeRef.digest }],
    ['empty kind', { id: 'ver_ref_1', kind: '', at: completeRef.at, digest: completeRef.digest }],
    ['missing digest', { id: 'ver_ref_1', kind: 'verification', at: completeRef.at }],
    ['empty digest', { id: 'ver_ref_1', kind: 'verification', at: completeRef.at, digest: '' }],
    ['missing at', { id: 'ver_ref_1', kind: 'verification', digest: completeRef.digest }],
    ['mismatched at', { id: 'ver_ref_1', kind: 'verification', at: '2025-12-31T00:00:00.000Z', digest: completeRef.digest }],
    ['mismatched digest', { id: 'ver_ref_1', kind: 'verification', at: completeRef.at, digest: 'f'.repeat(64) }],
  ]
  for (const [label, ref] of variants) {
    const damaged = await readRuntimeLedger(target, goalId)
    damaged.recordRefs = damaged.recordRefs.map(entry => entry.id === 'ver_ref_1' ? ref : entry)
    await writeRuntimeLedger(target, goalId, damaged)
    const before = await readFile(statePath, 'utf8')
    const replay = await importAction(payload)
    assert.equal(replay.status, 409, `${label}: ${JSON.stringify(replay.body)}`)
    assert.equal(await readFile(statePath, 'utf8'), before, `${label}: ledger must stay unchanged`)
    assert.deepEqual((await readRuntimeLedger(target, goalId)).recordRefs.find(entry => entry.id === 'ver_ref_1'),
      ref, `${label}: record ref must not be repaired`)
    assert.deepEqual(await readFile(storedPath), storedBytes, `${label}: original bytes must stay unchanged`)
    assert.equal((await stat(storedPath)).mtimeMs, storedStat.mtimeMs, `${label}: original mtime must stay unchanged`)
  }
})

test('AC-LEGACY-HTTP-WORKFLOW-WRITES-02 import rejects a shortened batch for the same requestId', async t => {
  const goalId = 'G-000140'
  const { base, contract } = workflowWriteContract(manualWriteAcs())
  const { target } = await fixture(t, {
    goals: [workflowWriteGoal(goalId)], tickets: {},
    files: { [`workflow/${goalId}/state.json`]: validationOnlyLedger(goalId, contract) },
  })
  const importAction = payload => post(target, ['engine', 'goal', goalId, 'action'],
    { action: 'workflow.validation.import', payload })
  const recordA = {
    id: 'ver_batch_a', kind: 'verification', at: WORKFLOW_WRITE_AT, acId: 'AC-1',
    acDigest: base.acs[0].digest, contractRevision: 1, specDigest: 'spec-1', target: 'target-1',
    environment: 'uat', verifier: { kind: 'human', id: 'qa' }, method: '外部核对', observed: '通过',
    result: 'passed', evidenceRefs: ['manual:外部记录'],
  }
  const recordB = {
    ...recordA, id: 'ver_batch_b', acId: 'AC-2', acDigest: base.acs[1].digest, evidenceRefs: ['manual:第二条'],
  }
  const full = await importAction({ records: [recordA, recordB], requestId: 'import-batch-short' })
  assert.equal(full.status, 200, JSON.stringify(full.body))
  assert.equal(full.body.created, 2)
  const recordsDir = join(target, 'legacy/runtime/state/workflow', goalId, 'records')
  const statePath = join(target, 'legacy/runtime/state/workflow', goalId, 'state.json')
  const stateBefore = await readFile(statePath, 'utf8')
  const bytesA = await readFile(join(recordsDir, 'ver_batch_a.json'))
  const statA = await stat(join(recordsDir, 'ver_batch_a.json'))
  const bytesB = await readFile(join(recordsDir, 'ver_batch_b.json'))
  const statB = await stat(join(recordsDir, 'ver_batch_b.json'))
  const shortened = await importAction({ records: [recordA], requestId: 'import-batch-short' })
  assert.equal(shortened.status, 409, JSON.stringify(shortened.body))
  assert.equal(shortened.body.code, 'KERNEL_LEGACY_RECORD_CONFLICT')
  assert.equal(await readFile(statePath, 'utf8'), stateBefore)
  assert.deepEqual((await readdir(recordsDir)).sort(), ['ver_batch_a.json', 'ver_batch_b.json'])
  assert.deepEqual(await readFile(join(recordsDir, 'ver_batch_a.json')), bytesA)
  assert.deepEqual(await readFile(join(recordsDir, 'ver_batch_b.json')), bytesB)
  assert.equal((await stat(join(recordsDir, 'ver_batch_a.json'))).mtimeMs, statA.mtimeMs)
  assert.equal((await stat(join(recordsDir, 'ver_batch_b.json'))).mtimeMs, statB.mtimeMs)
})

test('AC-LEGACY-HTTP-WORKFLOW-WRITES-02 import rejects an expanded batch for the same requestId with zero writes', async t => {
  const goalId = 'G-000141'
  const { base, contract } = workflowWriteContract(manualWriteAcs())
  const { target } = await fixture(t, {
    goals: [workflowWriteGoal(goalId)], tickets: {},
    files: { [`workflow/${goalId}/state.json`]: validationOnlyLedger(goalId, contract) },
  })
  const importAction = payload => post(target, ['engine', 'goal', goalId, 'action'],
    { action: 'workflow.validation.import', payload })
  const recordA = {
    id: 'ver_batch_a', kind: 'verification', at: WORKFLOW_WRITE_AT, acId: 'AC-1',
    acDigest: base.acs[0].digest, contractRevision: 1, specDigest: 'spec-1', target: 'target-1',
    environment: 'uat', verifier: { kind: 'human', id: 'qa' }, method: '外部核对', observed: '通过',
    result: 'passed', evidenceRefs: ['manual:外部记录'],
  }
  const recordB = {
    ...recordA, id: 'ver_batch_b', acId: 'AC-2', acDigest: base.acs[1].digest, evidenceRefs: ['manual:第二条'],
  }
  const first = await importAction({ records: [recordA], requestId: 'import-batch-long' })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.equal(first.body.created, 1)
  const recordsDir = join(target, 'legacy/runtime/state/workflow', goalId, 'records')
  const statePath = join(target, 'legacy/runtime/state/workflow', goalId, 'state.json')
  const stateBefore = await readFile(statePath, 'utf8')
  const bytesA = await readFile(join(recordsDir, 'ver_batch_a.json'))
  const statA = await stat(join(recordsDir, 'ver_batch_a.json'))
  const expanded = await importAction({ records: [recordA, recordB], requestId: 'import-batch-long' })
  assert.equal(expanded.status, 409, JSON.stringify(expanded.body))
  assert.equal(expanded.body.code, 'KERNEL_LEGACY_RECORD_CONFLICT')
  assert.equal(await readFile(statePath, 'utf8'), stateBefore)
  assert.deepEqual((await readdir(recordsDir)).sort(), ['ver_batch_a.json'])
  assert.equal(existsSync(join(recordsDir, 'ver_batch_b.json')), false)
  assert.deepEqual(await readFile(join(recordsDir, 'ver_batch_a.json')), bytesA)
  assert.equal((await stat(join(recordsDir, 'ver_batch_a.json'))).mtimeMs, statA.mtimeMs)
})

test('AC-LEGACY-HTTP-WORKFLOW-WRITES-02 import rejects batch replays after a member original is deleted or damaged', async t => {
  const goalId = 'G-000142'
  const { base, contract } = workflowWriteContract(manualWriteAcs())
  const { target } = await fixture(t, {
    goals: [workflowWriteGoal(goalId)], tickets: {},
    files: { [`workflow/${goalId}/state.json`]: validationOnlyLedger(goalId, contract) },
  })
  const importAction = payload => post(target, ['engine', 'goal', goalId, 'action'],
    { action: 'workflow.validation.import', payload })
  const recordA = {
    id: 'ver_batch_a', kind: 'verification', at: WORKFLOW_WRITE_AT, acId: 'AC-1',
    acDigest: base.acs[0].digest, contractRevision: 1, specDigest: 'spec-1', target: 'target-1',
    environment: 'uat', verifier: { kind: 'human', id: 'qa' }, method: '外部核对', observed: '通过',
    result: 'passed', evidenceRefs: ['manual:外部记录'],
  }
  const recordB = {
    ...recordA, id: 'ver_batch_b', acId: 'AC-2', acDigest: base.acs[1].digest, evidenceRefs: ['manual:第二条'],
  }
  const requestId = 'import-batch-damage'
  const full = await importAction({ records: [recordA, recordB], requestId })
  assert.equal(full.status, 200, JSON.stringify(full.body))
  assert.equal(full.body.created, 2)
  const recordsDir = join(target, 'legacy/runtime/state/workflow', goalId, 'records')
  const statePath = join(target, 'legacy/runtime/state/workflow', goalId, 'state.json')
  const pathA = join(recordsDir, 'ver_batch_a.json')
  const pathB = join(recordsDir, 'ver_batch_b.json')
  const bytesA = await readFile(pathA)
  const bytesB = await readFile(pathB)
  const statA = await stat(pathA)
  const assertRejected = async (label, payload) => {
    const beforeState = await readFile(statePath, 'utf8')
    const beforeNames = (await readdir(recordsDir)).sort()
    const beforeBytes = Object.fromEntries(await Promise.all(beforeNames.map(async name => (
      [name, await readFile(join(recordsDir, name))]
    ))))
    const result = await importAction(payload)
    assert.equal(result.status, 409, `${label}: ${JSON.stringify(result.body)}`)
    assert.equal(await readFile(statePath, 'utf8'), beforeState, `${label}: ledger must stay unchanged`)
    assert.deepEqual((await readdir(recordsDir)).sort(), beforeNames, `${label}: files must stay unchanged`)
    for (const name of beforeNames) {
      assert.deepEqual(await readFile(join(recordsDir, name)), beforeBytes[name], `${label}: ${name} bytes must stay unchanged`)
    }
  }
  const originalReplay = await importAction({ records: [recordA, recordB], requestId })
  assert.equal(originalReplay.status, 200, JSON.stringify(originalReplay.body))
  assert.equal(originalReplay.body.created, 0)
  assert.equal(originalReplay.body.reused, 2)

  // Deleting one original while its index remains must reject both the original batch and a shortened batch.
  await rm(pathB)
  await assertRejected('original batch after missing member', { records: [recordA, recordB], requestId })
  await assertRejected('shortened batch after missing member', { records: [recordA], requestId })
  assert.deepEqual(await readFile(pathA), bytesA)
  assert.equal((await stat(pathA)).mtimeMs, statA.mtimeMs)
  assert.equal(existsSync(pathB), false)
  await writeFile(pathB, bytesB, { mode: 0o600 })

  // An unparseable member original must also reject both replays without overwriting the damaged file.
  await writeFile(pathB, '{not json', { mode: 0o600 })
  await assertRejected('original batch after damaged member', { records: [recordA, recordB], requestId })
  await assertRejected('shortened batch after damaged member', { records: [recordA], requestId })
  assert.equal(await readFile(pathB, 'utf8'), '{not json')
  assert.deepEqual(await readFile(pathA), bytesA)
  assert.equal((await stat(pathA)).mtimeMs, statA.mtimeMs)
  await writeFile(pathB, bytesB, { mode: 0o600 })

  // Removing both the member original and its recordRefs entry must still be detected from batch metadata.
  await rm(pathB)
  const withoutB = await readRuntimeLedger(target, goalId)
  withoutB.recordRefs = withoutB.recordRefs.filter(ref => ref.id !== 'ver_batch_b')
  await writeRuntimeLedger(target, goalId, withoutB)
  await assertRejected('original batch after missing member and index', { records: [recordA, recordB], requestId })
  await assertRejected('shortened batch after missing member and index', { records: [recordA], requestId })
  assert.equal(existsSync(pathB), false)
  assert.equal((await readRuntimeLedger(target, goalId)).recordRefs.some(ref => ref.id === 'ver_batch_b'), false)

  // A tampered batch metadata record must be rejected instead of falling back to the readable subset.
  await writeFile(pathB, bytesB, { mode: 0o600 })
  const restoreState = await readRuntimeLedger(target, goalId)
  restoreState.recordRefs.push({ id: 'ver_batch_b', kind: 'verification', at: WORKFLOW_WRITE_AT,
    digest: recordDigest(JSON.parse(bytesB.toString('utf8'))) })
  await writeRuntimeLedger(target, goalId, restoreState)
  const batches = restoreState.recordBatches
  assert.ok(Array.isArray(batches) && batches.length === 1, 'batch metadata must be persisted in the ledger')
  assert.equal(batches[0].requestId, requestId)
  assert.equal(batches[0].count, 2)
  assert.equal(batches[0].members.length, 2)
  const restoredB = await stat(pathB)
  const tampered = await readRuntimeLedger(target, goalId)
  tampered.recordBatches[0].members = tampered.recordBatches[0].members.slice(0, 1)
  tampered.recordBatches[0].count = 1
  await writeRuntimeLedger(target, goalId, tampered)
  await assertRejected('tampered batch metadata replay', { records: [recordA, recordB], requestId })
  assert.equal((await stat(pathB)).mtimeMs, restoredB.mtimeMs)
})

test('A0-A plugin routes proxy workflow accept and validation import with peer actor and goal access', async t => {
  const { apply } = await import('../../index.js')
  const goalId = 'G-000210'
  const { base, contract } = workflowWriteContract(manualWriteAcs())
  const record = verificationRecordFor(base, 'AC-1', 'ver_ok')
  const ledger = validationOnlyLedger(goalId, contract, { recordRefs: [recordRefOf(record)] })
  const { target } = await fixture(t, {
    goals: [workflowWriteGoal(goalId)], tickets: {},
    files: {
      [`workflow/${goalId}/state.json`]: ledger,
      [`workflow/${goalId}/records/ver_ok.json`]: record,
      'goal-access.json': { version: 1, goals: { [goalId]: ['owner'] } },
    },
  })
  let handler
  const disposers = []
  const ctx = {
    effect(callback) { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose) },
    webServer: { register(route) { handler = route.handler; return () => {} } },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  await apply(ctx, { stateDir: target })
  t.after(() => { for (const dispose of disposers.reverse()) { try { dispose() } catch { /* disposed */ } } })
  const request = async (method, path, body, peer) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const out = { status: 0, json: undefined }
    await handler({
      method, url: path, headers: { host: '127.0.0.1:1', 'x-superagent-request': '1' },
      async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
    }, {
      writeHead(status) { out.status = status },
      end(text) { const raw = String(text ?? ''); try { out.json = JSON.parse(raw) } catch { out.json = undefined } },
    }, peer)
    return out
  }
  const endpoint = `/superagent/api/engine/goal/${goalId}/action`
  const importInput = {
    id: 'ver_plugin_import', kind: 'verification', at: WORKFLOW_WRITE_AT, acId: 'AC-2',
    acDigest: base.acs[1].digest, contractRevision: 1, specDigest: 'spec-1', target: 'target-1',
    environment: 'uat', verifier: { kind: 'human', id: 'qa' }, method: '外部核对', observed: '通过',
    result: 'passed', evidenceRefs: ['manual:外部记录'], actor: 'forged-import',
  }
  const readerImport = await request('POST', endpoint, {
    action: 'workflow.validation.import', payload: { records: [importInput], requestId: 'plugin-import-1' },
  }, { id: 'reader' })
  assert.equal(readerImport.status, 404)
  const anonymousImport = await request('POST', endpoint, {
    action: 'workflow.validation.import', payload: { records: [importInput], requestId: 'plugin-import-1' },
  }, undefined)
  assert.equal(anonymousImport.status, 403)
  const owner = { id: 'owner' }
  const imported = await request('POST', endpoint, {
    action: 'workflow.validation.import',
    payload: { records: [importInput], requestId: 'plugin-import-1', actor: { kind: 'human', id: 'forged' } },
  }, owner)
  assert.equal(imported.status, 200, JSON.stringify(imported.json))
  assert.equal(imported.json.created, 1)
  assert.equal(imported.json.records[0].actor, 'owner')
  const runtimeRecords = await readdir(join(target, 'legacy/runtime/state/workflow', goalId, 'records'))
  const importedStored = JSON.parse(await readFile(join(target, 'legacy/runtime/state/workflow', goalId,
    'records', 'ver_plugin_import.json'), 'utf8'))
  const digest = acceptanceSnapshotOf(contract, [
    { id: 'ver_ok', kind: 'verification', digest: recordDigest(record) },
    { id: 'ver_plugin_import', kind: 'verification', digest: recordDigest(importedStored) },
  ])
  const acceptPayload = {
    expectedRevision: 1, expectedTarget: 'target-1', expectedAcceptanceDigest: digest,
    requestId: 'plugin-accept-1', note: '插件路由核对签收', actor: { kind: 'human', id: 'forged-accept' },
  }
  const readerAccept = await request('POST', endpoint, { action: 'workflow.accept', payload: acceptPayload },
    { id: 'reader' })
  assert.equal(readerAccept.status, 404)
  const anonymousAccept = await request('POST', endpoint, { action: 'workflow.accept', payload: acceptPayload },
    undefined)
  assert.equal(anonymousAccept.status, 403)
  const accepted = await request('POST', endpoint, { action: 'workflow.accept', payload: acceptPayload }, owner)
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json))
  assert.equal(accepted.json.replayed, false)
  assert.deepEqual(accepted.json.record.actor, { kind: 'operator', id: 'owner' })
  assert.equal(accepted.json.record.request.actor.id, 'owner')
  const replay = await request('POST', endpoint, { action: 'workflow.accept', payload: acceptPayload }, owner)
  assert.equal(replay.status, 200)
  assert.equal(replay.json.replayed, true)
  assert.equal(replay.json.record.id, accepted.json.record.id)
  assert.ok(runtimeRecords.includes('ver_plugin_import.json'))
  assert.ok(runtimeRecords.includes('ver_ok.json'))
})

test('AC-LEGACY-HTTP-WORKFLOW-WRITES-01 accept rejects array expectedRevision without signing', async t => {
  const goalId = 'G-000220'
  const { base, contract } = workflowWriteContract(manualWriteAcs().slice(0, 1))
  const record = verificationRecordFor(base, 'AC-1', 'ver_ok')
  const digest = acceptanceSnapshotOf(contract, [{ id: 'ver_ok', kind: 'verification', digest: recordDigest(record) }])
  const ledger = validationOnlyLedger(goalId, contract, { recordRefs: [recordRefOf(record)] })
  const { target } = await fixture(t, {
    goals: [workflowWriteGoal(goalId)], tickets: {},
    files: {
      [`workflow/${goalId}/state.json`]: ledger,
      [`workflow/${goalId}/records/ver_ok.json`]: record,
    },
  })
  const result = await post(target, ['engine', 'goal', goalId, 'action'], {
    action: 'workflow.accept',
    payload: {
      expectedRevision: [1], expectedTarget: 'target-1', expectedAcceptanceDigest: digest,
      requestId: 'accept-type-array', note: '核对后签收',
    },
  })
  assert.equal(result.status, 400, JSON.stringify(result.body))
  assert.equal((await readRuntimeLedger(target, goalId)).status, 'active')
  const recordsDir = join(target, 'legacy/runtime/state/workflow', goalId, 'records')
  assert.equal((await readdir(recordsDir)).filter(name => name.startsWith('accept-')).length, 0)
})

test('AC-LEGACY-HTTP-WORKFLOW-WRITES-02 import refuses stale spec drift before writing originals', async t => {
  const inputFor = (base, id) => ({
    id, kind: 'verification', at: WORKFLOW_WRITE_AT, acId: 'AC-1',
    acDigest: base.acs[0].digest, contractRevision: 1, specDigest: 'spec-1', target: 'target-1',
    environment: 'uat', verifier: { kind: 'human', id: 'qa' }, method: '外部核对', observed: '通过',
    result: 'passed', evidenceRefs: ['manual:外部记录'],
  })
  const driftedGoal = await fixture(t, {
    goals: [workflowWriteGoal('G-000230', { specs: { digest: 'spec-2' } })], tickets: {},
    files: { 'workflow/G-000230/state.json': validationOnlyLedger('G-000230',
      workflowWriteContract(manualWriteAcs()).contract) },
  })
  const { base } = workflowWriteContract(manualWriteAcs())
  const goalDrift = await post(driftedGoal.target, ['engine', 'goal', 'G-000230', 'action'], {
    action: 'workflow.validation.import',
    payload: { records: [inputFor(base, 'ver_drift_goal')], requestId: 'import-drift-goal' },
  })
  assert.equal(goalDrift.status, 409, JSON.stringify(goalDrift.body))
  assert.equal((await readRuntimeLedger(driftedGoal.target, 'G-000230')).recordRefs.length, 0)

  const driftedLedger = await fixture(t, {
    goals: [workflowWriteGoal('G-000231')], tickets: {},
    files: {
      'workflow/G-000231/state.json': validationOnlyLedger('G-000231',
        workflowWriteContract(manualWriteAcs()).contract, { specDrift: true }),
    },
  })
  const ledgerDrift = await post(driftedLedger.target, ['engine', 'goal', 'G-000231', 'action'], {
    action: 'workflow.validation.import',
    payload: { records: [inputFor(base, 'ver_drift_ledger')], requestId: 'import-drift-ledger' },
  })
  assert.equal(ledgerDrift.status, 409, JSON.stringify(ledgerDrift.body))
  assert.equal((await readRuntimeLedger(driftedLedger.target, 'G-000231')).recordRefs.length, 0)
  const recordsDir = join(driftedLedger.target, 'legacy/runtime/state/workflow/G-000231/records')
  assert.equal((await readdir(recordsDir).catch(() => [])).length, 0)
})

test('AC-LEGACY-HTTP-WORKFLOW-WRITES-02 import reuses same-id content across requestIds and replays idempotently', async t => {
  const goalId = 'G-000240'
  const { base, contract } = workflowWriteContract(manualWriteAcs())
  const { target } = await fixture(t, {
    goals: [workflowWriteGoal(goalId)], tickets: {},
    files: { [`workflow/${goalId}/state.json`]: validationOnlyLedger(goalId, contract) },
  })
  const importAction = payload => post(target, ['engine', 'goal', goalId, 'action'],
    { action: 'workflow.validation.import', payload })
  const recordA = {
    id: 'ver_same_a', kind: 'verification', at: WORKFLOW_WRITE_AT, acId: 'AC-1',
    acDigest: base.acs[0].digest, contractRevision: 1, specDigest: 'spec-1', target: 'target-1',
    environment: 'uat', verifier: { kind: 'human', id: 'qa' }, method: '外部核对', observed: '通过',
    result: 'passed', evidenceRefs: ['manual:第一条'], attempt: 'manual-a1',
  }
  const recordB = {
    ...recordA, id: 'ver_same_b', acId: 'AC-2', acDigest: base.acs[1].digest, evidenceRefs: ['manual:第二条'],
  }
  const first = await importAction({ records: [recordA], requestId: 'import-same-a' })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.equal(first.body.created, 1)
  const recordsDir = join(target, 'legacy/runtime/state/workflow', goalId, 'records')
  const pathA = join(recordsDir, 'ver_same_a.json')
  const bytesA = await readFile(pathA)
  const statA = await stat(pathA)

  const otherRequest = await importAction({ records: [recordA], requestId: 'import-same-b' })
  assert.equal(otherRequest.status, 200, JSON.stringify(otherRequest.body))
  assert.equal(otherRequest.body.created, 0)
  assert.equal(otherRequest.body.reused, 1)
  assert.deepEqual(await readFile(pathA), bytesA)
  assert.equal((await stat(pathA)).mtimeMs, statA.mtimeMs)
  const otherReplay = await importAction({ records: [recordA], requestId: 'import-same-b' })
  assert.equal(otherReplay.status, 200, JSON.stringify(otherReplay.body))
  assert.equal(otherReplay.body.created, 0)
  assert.equal(otherReplay.body.reused, 1)

  const mixed = await importAction({ records: [recordA, recordB], requestId: 'import-same-mixed' })
  assert.equal(mixed.status, 200, JSON.stringify(mixed.body))
  assert.equal(mixed.body.created, 1)
  assert.equal(mixed.body.reused, 1)
  const mixedReplay = await importAction({ records: [recordA, recordB], requestId: 'import-same-mixed' })
  assert.equal(mixedReplay.status, 200, JSON.stringify(mixedReplay.body))
  assert.equal(mixedReplay.body.created, 0)
  assert.equal(mixedReplay.body.reused, 2)
})

test('AC-LEGACY-HTTP-WORKFLOW-WRITES-03 changelog fragment and A0/progress docs record workflow writes', async () => {
  const { parseFragment } = await import('../../scripts/release-lib.mjs')
  const fragmentDir = new URL('../../changelog.d/', import.meta.url)
  const names = (await readdir(fragmentDir)).filter(name => name.endsWith('.md') && name !== 'README.md')
  let found = false
  for (const name of names) {
    const text = await readFile(new URL(name, fragmentDir), 'utf8')
    parseFragment(text, name)
    if (text.includes('workflow.accept') && text.includes('workflow.validation.import')) found = true
  }
  if (!found) {
    const changelog = await readFile(new URL('../../CHANGELOG.md', import.meta.url), 'utf8')
    found = changelog.includes('workflow.accept') && changelog.includes('workflow.validation.import')
  }
  assert.equal(found, true, 'changelog.d fragment or CHANGELOG must describe workflow.accept and workflow.validation.import')
  const slice = await readFile(new URL('../../docs/plans/a0/storage-slice.md', import.meta.url), 'utf8')
  assert.ok(slice.includes('workflow.accept') && slice.includes('workflow.validation.import'))
  const progress = await readFile(new URL('../../docs/ac-orch-progress.md', import.meta.url), 'utf8')
  assert.ok(progress.includes('workflow.accept') && progress.includes('workflow.validation.import'))
  const handoff = await readFile(new URL('../../docs/handoff.md', import.meta.url), 'utf8')
  assert.ok(handoff.includes('workflow.accept') && handoff.includes('workflow.validation.import'))
})
