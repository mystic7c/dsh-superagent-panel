import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { openKernelStore } from '../orchestration/store.js'
import { KernelControl } from '../orchestration/service.js'
import { legacyRoleIdOf, legacyTicketIdOf, legacyTicketIdentity } from '../orchestration/legacy-compat.js'
import { proxyLegacyHttp } from '../orchestration/legacy-http.js'
import { templateOf } from './workflow.js'

const isCode = code => error => error?.code === code
const cli = fileURLToPath(new URL('../../scripts/kernel-control.mjs', import.meta.url))

async function legacySource(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'legacy-compat-source-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const write = async (rel, value) => {
    const path = join(root, rel)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  }
  const template = templateOf('validation-only', 1)
  const files = {
    'live.json': { enabled: false, paused: true, repos: [{ id: 'web', name: 'Web' }], octo: { watchChatIds: ['chat-2', 'chat-1'] } },
    'live-state.json': { schemaVersion: 1, cursor: 42, channelCursors: { 'chat-1': 7 }, tickets: {
      tkt_done: { id: 'tkt_done', title: '完成', status: 'merged' },
      tkt_queued: { id: 'tkt_queued', title: '排队', status: 'queued' },
    }, runs: [] },
    'goals.json': { version: 1, next: 2, goals: [
      { id: 'G-000001', objective: '把旧目标接回内核', repo: 'web', state: 'active', phase: 'testing', round: 1,
        workflowRef: { template: 'validation-only', contractRevision: 1 } },
    ], pending: {} },
    'coordination.json': { schemaVersion: 1, collaborations: [], plans: [], wakeups: [] },
    'roles.json': { schemaVersion: 1, roles: [{ id: 'R-000001', name: '旧岗位', source: 'user' }],
      instances: [{ id: 'A-000001', roleId: 'R-000001', runs: [] }] },
    'worker-bots.json': { version: 3, bots: [
      { id: 'bot-a', name: 'Bot A', description: '分析旧问题', whenToUse: '只读调查', backend: 'codex', deliverable: 'report',
        skills: { prefer: ['git', 'docs'] }, prompt: { role: '你是旧调查员' }, model: { provider: 'openai', model: 'm1' } },
      { id: 'bot-b', name: 'Bot B', deliverable: 'change', backend: 'dsh', prompt: '直接提示词' },
    ] },
    'workflow/G-000001/state.json': {
      schemaVersion: 1, goalId: 'G-000001', status: 'active',
      template: { id: template.id, version: template.version, digest: template.digest },
      nodes: [
        { id: 'confirm-target', dependsOn: [], status: 'succeeded' },
        { id: 'verify-acs', dependsOn: ['confirm-target'], status: 'pending', taskRole: 'review' },
        { id: 'accept', dependsOn: ['verify-acs'], status: 'pending' },
      ],
      budget: { reservations: [] },
    },
    ...(options.files ?? {}),
  }
  for (const [rel, value] of Object.entries(files)) if (value !== null) await write(rel, value)
  return { root, write }
}

async function kernelTarget(t) {
  const root = await mkdtemp(join(tmpdir(), 'kernel-compat-target-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function migratedControl(t, options = {}) {
  const source = options.source ?? await legacySource(t, options.sourceOptions)
  const target = options.target ?? await kernelTarget(t)
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  const control = new KernelControl(store)
  const migrated = await control.migrateLegacy(source.root)
  assert.equal(migrated.ok, true)
  return { source, target, store, control, migrated }
}

const TICKET_INPUT = { title: '旧工单恢复', body: '用稳定动作 ID 找回', repoId: 'web', goalId: 'G-000001' }

test('A0-A legacy compat projection requires a verified completed migration and reads the frozen snapshot', async t => {
  const empty = await kernelTarget(t)
  const store = await openKernelStore({ root: empty, mode: 'independent', initialize: true })
  try {
    const control = new KernelControl(store)
    await assert.rejects(() => control.legacyState(), isCode('KERNEL_LEGACY_NOT_MIGRATED'))
    await assert.rejects(() => control.mapLegacyRoles(), isCode('KERNEL_LEGACY_NOT_MIGRATED'))
    await assert.rejects(() => control.legacyTicket('act-1', TICKET_INPUT), isCode('KERNEL_LEGACY_NOT_MIGRATED'))
    await assert.rejects(() => control.reconcileLegacy(), isCode('KERNEL_LEGACY_NOT_MIGRATED'))
  } finally { store.close() }

  const { source, target, store: migratedStore, control, migrated } = await migratedControl(t)
  const sourceBefore = await readFile(join(source.root, 'live-state.json'))
  try {
    const view = await control.legacyState()
    assert.equal(view.schema, 'kernel-legacy-compat.v1')
    assert.equal(view.migration.migrationId, migrated.migrationId)
    assert.equal(view.migration.state, 'completed')
    assert.equal(view.migration.snapshotDigest, migrated.snapshotDigest)
    assert.deepEqual(view.goals.map(goal => goal.id), ['G-000001'])
    assert.equal(view.goals[0].objective, '把旧目标接回内核')
    assert.equal(view.goals[0].workflowRef.template, 'validation-only')
    assert.deepEqual(view.tickets.map(ticket => ticket.id), ['tkt_done', 'tkt_queued'])
    assert.equal(view.tickets[1].title, '排队')
    assert.deepEqual(view.workflows.map(item => item.goalId), ['G-000001'])
    assert.equal(view.workflows[0].nodes.length, 3)
    assert.equal(view.workflows[0].nodes[1].taskRole, 'review')
    assert.deepEqual(view.workflows[0].nodes[1].dependsOn, ['confirm-target'])
    assert.deepEqual(view.bots.map(bot => bot.id), ['bot-a', 'bot-b'])
    assert.deepEqual(view.snapshotRoles.map(role => role.id), ['R-000001'])
    assert.deepEqual(view.snapshotInstances, [{ id: 'A-000001', roleId: 'R-000001' }])
    assert.deepEqual(view.mappedRoles, [])
    assert.deepEqual(view.actions, [])
    assert.deepEqual(view.affected, { repos: ['web'], chats: ['chat-1', 'chat-2'] })
    assert.equal(view.counts.goals, 1)
    assert.equal(view.counts.openGoals, 1)
    assert.equal(view.counts.tickets, 2)
    assert.equal(view.counts.inFlightTickets, 0)
    assert.equal(view.counts.workflows, 1)
    assert.equal(view.counts.bots, 2)
    assert.equal(view.counts.snapshotInstances, 1)
    assert.deepEqual(await readFile(join(source.root, 'live-state.json')), sourceBefore)
  } finally { migratedStore.close() }

  // Tampering with the snapshot after migration fails closed instead of projecting altered state.
  const reopened = await openKernelStore({ root: target, mode: 'independent' })
  t.after(() => reopened.close())
  const control2 = new KernelControl(reopened)
  await writeFile(join(target, 'legacy/state/live-state.json'), '{"schemaVersion":1,"tickets":{}}\n', { mode: 0o600 })
  await assert.rejects(() => control2.legacyState(), isCode('KERNEL_MIGRATION_CORRUPT'))
})

test('A0-A legacy bots map to immutable legacy-bot role snapshots without synthesising instances', async t => {
  const { target, store, control } = await migratedControl(t)
  try {
    const first = await control.mapLegacyRoles()
    assert.equal(first.ok, true)
    assert.equal(first.created, 2)
    assert.equal(first.existing, 0)
    assert.deepEqual(first.instances, [])
    assert.equal(first.roles.length, 2)
    const botA = first.roles.find(role => role.legacyBotId === 'bot-a')
    assert.equal(botA.roleId, legacyRoleIdOf('bot-a'))
    assert.equal(botA.source, 'legacy-bot')
    assert.equal(botA.name, 'Bot A')
    assert.equal(botA.content.workType, 'other')
    assert.equal(botA.content.summary, '分析旧问题')
    assert.equal(botA.content.responsibilities, '只读调查')
    assert.deepEqual(botA.content.skills, ['git', 'docs'])
    assert.equal(botA.content.prompt, '你是旧调查员')
    assert.equal(botA.content.backend, 'codex')
    assert.equal(botA.content.delivery, '交付报告与结论。')
    assert.deepEqual(botA.content.model, { provider: 'openai', model: 'm1' })
    const botB = first.roles.find(role => role.legacyBotId === 'bot-b')
    assert.equal(botB.content.workType, 'development')
    assert.equal(botB.content.prompt, '直接提示词')
    assert.equal(botB.content.delivery, '交付代码改动与可核对结果。')
    assert.equal(botB.content.backend, 'dsh')

    const again = await control.mapLegacyRoles()
    assert.equal(again.created, 0)
    assert.equal(again.existing, 2)
    assert.deepEqual(again.roles.map(role => role.roleId), first.roles.map(role => role.roleId))
    const roles = control.legacyRoles()
    assert.equal(roles.counts.roles, 2)
    assert.equal(roles.counts.instances, 0)
    assert.deepEqual(roles.instances, [])
    assert.equal(store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_roles').n), 2)
    const view = await control.legacyState()
    assert.equal(view.counts.mappedRoles, 2)
    assert.equal(view.counts.snapshotInstances, 1, 'pre-existing snapshot instances are only projected, never recreated')
    assert.equal(view.mappedRoles.length, 2)
    // Skill: every stored snapshot is digest-verified on read; a conflicting insert is refused rather than overwritten.
    store.transaction(q => q.run("UPDATE kernel_legacy_roles SET content_digest = 'sha256:deadbeef' WHERE legacy_bot_id = 'bot-a'"))
    await assert.rejects(() => control.mapLegacyRoles(), isCode('KERNEL_LEGACY_ROLE_CONFLICT'))
    assert.throws(() => control.legacyRoles(), isCode('KERNEL_LEGACY_ROLE_CORRUPT'))
  } finally { store.close() }

  const invalid = await legacySource(t, { files: { 'worker-bots.json': { version: 3, bots: [{ id: 'bad', name: 'Bad', backend: 'unknown' }] } } })
  const invalidTarget = await kernelTarget(t)
  const invalidStore = await openKernelStore({ root: invalidTarget, mode: 'independent', initialize: true })
  t.after(() => invalidStore.close())
  const invalidControl = new KernelControl(invalidStore)
  await invalidControl.migrateLegacy(invalid.root)
  await assert.rejects(() => invalidControl.mapLegacyRoles(),
    error => error?.code === 'KERNEL_LEGACY_ROLE_INVALID' && error.problems.length === 1)
  assert.equal(invalidStore.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_roles').n), 0)
  assert.equal(existsSync(join(target, 'live-state.json')), false)
})

test('A0-A deterministic legacy ticket actions look up before executing and replay idempotently', async t => {
  const { target, store, control } = await migratedControl(t)
  try {
    const identity = legacyTicketIdentity('act-1', TICKET_INPUT)
    assert.equal(identity.ticketId, legacyTicketIdOf('act-1', TICKET_INPUT))
    assert.match(identity.ticketId, /^tkt_[0-9a-f]{16}$/)
    assert.equal(legacyTicketIdentity('act-1', { ...TICKET_INPUT }).ticketId, identity.ticketId)
    assert.notEqual(legacyTicketIdOf('act-1', { ...TICKET_INPUT, title: '换标题' }), identity.ticketId)
    assert.notEqual(legacyTicketIdOf('act-2', TICKET_INPUT), identity.ticketId)
    for (const bad of ['', 'x', 'has space', 'bad/slash', 'x'.repeat(81)]) {
      assert.throws(() => legacyTicketIdentity(bad, TICKET_INPUT), isCode('KERNEL_LEGACY_ACTION_INVALID'))
    }
    for (const bad of [null, [], { title: '' }, { title: 'a', mystery: 1 }, { title: 'a', body: 7 },
      { title: 'a', deliverable: 'other' }, { title: 'x'.repeat(161) }]) {
      assert.throws(() => legacyTicketIdentity('act-1', bad), isCode('KERNEL_LEGACY_ACTION_INVALID'))
    }

    // Default in-kernel legacy executor dispatches the deterministic ticket into the runtime working copy.
    const dispatched = await control.legacyTicket('act-1', TICKET_INPUT)
    assert.equal(dispatched.ok, true)
    assert.equal(dispatched.ticketId, identity.ticketId)
    assert.equal(dispatched.action.state, 'completed')
    assert.equal(dispatched.dispatched, true)
    assert.equal(dispatched.ticket.status, 'queued')
    const runtimeLive = JSON.parse(await readFile(join(target, 'legacy/runtime/state/live-state.json'), 'utf8'))
    assert.equal(runtimeLive.tickets[identity.ticketId].title, TICKET_INPUT.title)
    assert.equal(runtimeLive.tickets[identity.ticketId].status, 'queued')
    assert.equal(runtimeLive.tickets[identity.ticketId].origin.actionId, 'act-1')
    const replay = await control.legacyTicket('act-1', TICKET_INPUT)
    assert.equal(replay.existing, true)
    assert.equal(replay.action.state, 'completed')
    assert.equal(control.legacyActions().actions.length, 1)
    await assert.rejects(() => control.legacyTicket('act-1', { ...TICKET_INPUT, title: '另一张' }),
      isCode('KERNEL_LEGACY_ACTION_CONFLICT'))
    const planOnly = await control.legacyTicket('act-planned', TICKET_INPUT, { execute: null })
    assert.equal(planOnly.action.state, 'planned')
    assert.equal(planOnly.dispatched, false)

    let calls = 0
    const execute = async ({ actionId, ticketId, input }) => {
      calls += 1
      assert.equal(actionId, 'act-exec')
      assert.equal(ticketId, legacyTicketIdOf('act-exec', TICKET_INPUT))
      assert.equal(input.goalId, 'G-000001')
      return { state: 'completed', runId: 'run_1', ticket: { id: 'ignored', title: input.title, status: 'queued' } }
    }
    const done = await control.legacyTicket('act-exec', TICKET_INPUT, { execute })
    assert.equal(calls, 1)
    assert.equal(done.ok, true)
    assert.equal(done.dispatched, true)
    assert.equal(done.action.state, 'completed')
    assert.equal(done.action.result.runId, 'run_1')
    assert.equal(done.ticket.id, done.ticketId, 'executor cannot replace the deterministic ticket id')
    const doneAgain = await control.legacyTicket('act-exec', TICKET_INPUT, { execute })
    assert.equal(calls, 1, 'recorded action is returned without executing again')
    assert.equal(doneAgain.existing, true)
    assert.equal(doneAgain.action.state, 'completed')

    let failing = 0
    const unknown = await control.legacyTicket('act-unknown', TICKET_INPUT, { execute: async () => {
      failing += 1
      throw new Error('legacy executor disconnected')
    } })
    assert.equal(failing, 1)
    assert.equal(unknown.ok, false)
    assert.equal(unknown.action.state, 'unknown')
    assert.equal(unknown.action.result.error, 'legacy executor disconnected')
    const unknownReplay = await control.legacyTicket('act-unknown', TICKET_INPUT, { execute: async () => {
      failing += 1
      return { state: 'completed' }
    } })
    assert.equal(failing, 1, 'unknown action is never blindly re-dispatched')
    assert.equal(unknownReplay.existing, true)
    assert.equal(unknownReplay.action.state, 'unknown')
    const unconfirmed = await control.legacyTicket('act-unconfirmed', TICKET_INPUT, {
      execute: async () => ({ state: 'cancelled', runId: 'run_2' }) })
    assert.equal(unconfirmed.action.state, 'unknown')
    assert.equal(unconfirmed.ok, false)

    const reconciled = await control.reconcileLegacy()
    assert.equal(reconciled.ok, false)
    assert.deepEqual(reconciled.reconciled, [])
    const unresolved = new Map(reconciled.unresolved.map(item => [item.actionId, item.state]))
    assert.equal(unresolved.get('act-planned'), 'planned', 'same-controller plan is still in flight, not resolved')
    assert.equal(unresolved.get('act-unknown'), 'unknown')
    assert.equal(unresolved.get('act-unconfirmed'), 'unknown')
    const counts = control.legacyActions().counts
    assert.equal(counts.completed, 2)
    assert.equal(counts.planned, 1)
    assert.equal(counts.unknown, 2)
  } finally { store.close() }
})

test('A0-A legacy ticket action adopts snapshot tickets and reconciles recovery by deterministic id or action key', async t => {
  const knownInput = { title: '快照里已经有', body: '不应重复派发', repoId: 'web' }
  const knownTicketId = legacyTicketIdOf('act-known', knownInput)
  const source = await legacySource(t, { files: { 'live-state.json': { schemaVersion: 1, tickets: {
    [knownTicketId]: { id: knownTicketId, title: '快照里已经有', status: 'queued' },
    tkt_existing: { id: 'tkt_existing', title: '按动作键找到', status: 'queued',
      workflow: { key: 'act-recover', nodeId: 'implement' } },
    tkt_stale_target: { id: 'tkt_stale_target', title: '恢复对账', status: 'queued',
      workflow: { key: 'act-stale', nodeId: 'verify-acs' } },
  }, runs: [] } } })
  const { store, control } = await migratedControl(t, { source })
  try {
    let calls = 0
    const execute = async () => { calls += 1; return { state: 'completed' } }
    const adopted = await control.legacyTicket('act-known', knownInput, { execute })
    assert.equal(calls, 0, 'lookup before execute finds the deterministic ticket id in the snapshot')
    assert.equal(adopted.adopted, true)
    assert.equal(adopted.dispatched, false)
    assert.equal(adopted.ticketId, knownTicketId)
    assert.equal(adopted.ticket.title, '快照里已经有')
    assert.equal(adopted.action.state, 'completed')
    assert.equal(adopted.action.result.reconciled, true)
    const replay = await control.legacyTicket('act-known', knownInput, { execute })
    assert.equal(replay.existing, true)
    assert.equal(calls, 0)

    const byKey = await control.legacyTicket('act-recover', { title: '按动作键' }, { execute })
    assert.equal(calls, 0)
    assert.equal(byKey.adopted, true)
    assert.equal(byKey.ticketId, 'tkt_existing')
    assert.equal(byKey.action.result.ticketId, 'tkt_existing')
    const byKeyReplay = await control.legacyTicket('act-recover', { title: '按动作键' }, { execute })
    assert.equal(byKeyReplay.existing, true)
    assert.equal(byKeyReplay.ticketId, 'tkt_existing')
    assert.equal(calls, 0)

    // Simulate leftover planned rows from an older controller: one matches a snapshot ticket by workflow action key,
    // the other has no snapshot counterpart and must stay unknown instead of being retried.
    store.transaction(q => {
      q.run(`INSERT INTO kernel_legacy_actions (action_id, action_kind, ticket_id, request_digest,
        request_json, state, owner_epoch, created_at) VALUES ('act-stale', 'legacy-ticket', 'tkt_planned', 'sha256:x', '{}',
        'planned', 0, '2026-01-01T00:00:00.000Z')`)
      q.run(`INSERT INTO kernel_legacy_actions (action_id, action_kind, ticket_id, request_digest,
        request_json, state, owner_epoch, created_at) VALUES ('act-stale-unmatched', 'legacy-ticket', 'tkt_nothing',
        'sha256:y', '{}', 'planned', 0, '2026-01-01T00:00:00.000Z')`)
    })
    const reconciled = await control.reconcileLegacy()
    assert.equal(reconciled.ok, false)
    assert.deepEqual(reconciled.reconciled.map(item => item.actionId), ['act-stale'])
    assert.equal(reconciled.reconciled[0].ticketId, 'tkt_stale_target')
    assert.deepEqual(reconciled.unresolved, [{ actionId: 'act-stale-unmatched', ticketId: 'tkt_nothing', state: 'unknown' }])
    const actions = new Map(control.legacyActions().actions.map(item => [item.actionId, item.state]))
    assert.equal(actions.get('act-stale'), 'completed')
    assert.equal(actions.get('act-stale-unmatched'), 'unknown')
  } finally { store.close() }
})

test('A0-A legacy action takeover turns old-epoch plans unknown and rollback is blocked by compat facts', async t => {
  const { target, store, control } = await migratedControl(t)
  await control.legacyTicket('act-orphan', TICKET_INPUT, { execute: null })
  store.close()
  const reopened = await openKernelStore({ root: target, mode: 'independent' })
  t.after(() => reopened.close())
  let calls = 0
  const control2 = new KernelControl(reopened)
  assert.equal(control2.legacyActions().actions[0].state, 'unknown', 'new controller never assumes an old plan finished')
  const replay = await control2.legacyTicket('act-orphan', TICKET_INPUT, { execute: async () => { calls += 1; return { state: 'completed' } } })
  assert.equal(replay.existing, true)
  assert.equal(replay.action.state, 'unknown')
  assert.equal(calls, 0)
  const checked = await control2.reconcileLegacy()
  assert.equal(checked.ok, false)
  assert.deepEqual(checked.unresolved, [{ actionId: 'act-orphan', ticketId: legacyTicketIdOf('act-orphan', TICKET_INPUT), state: 'unknown' }])
  assert.throws(() => control2.rollbackMigration('有旧动作后回滚'), isCode('KERNEL_ROLLBACK_BLOCKED'))

  const mapped = await migratedControl(t)
  await mapped.control.mapLegacyRoles()
  assert.throws(() => mapped.control.rollbackMigration('映射岗位后回滚'), isCode('KERNEL_ROLLBACK_BLOCKED'))
  mapped.store.close()

  const rolled = await migratedControl(t)
  assert.equal(rolled.control.rollbackMigration('试点暂停').state, 'rolled_back')
  const view = await rolled.control.legacyState()
  assert.equal(view.migration.state, 'rolled_back')
  await assert.rejects(() => rolled.control.mapLegacyRoles(), isCode('KERNEL_MIGRATION_ROLLED_BACK'))
  await assert.rejects(() => rolled.control.legacyTicket('act-after', TICKET_INPUT), isCode('KERNEL_MIGRATION_ROLLED_BACK'))
  await assert.rejects(() => rolled.control.reconcileLegacy(), isCode('KERNEL_MIGRATION_ROLLED_BACK'))
  await assert.rejects(() => rolled.control.run('after-rollback', 'check-panel'), isCode('KERNEL_MIGRATION_ROLLED_BACK'))
  rolled.store.close()
})

test('A0-A kernel-control exposes legacy projection, role mapping, ticket actions and reconciliation', async t => {
  const source = await legacySource(t)
  const base = await kernelTarget(t)
  const target = join(base, 'state')
  const inputDir = await kernelTarget(t)
  const inputFile = join(inputDir, 'ticket.json')
  const otherFile = join(inputDir, 'other.json')
  await writeFile(inputFile, JSON.stringify(TICKET_INPUT), { mode: 0o600 })
  await writeFile(otherFile, JSON.stringify({ ...TICKET_INPUT, title: '改了内容' }), { mode: 0o600 })
  const invoke = (...args) => spawnSync(process.execPath, [cli, target, ...args], { encoding: 'utf8', timeout: 20000 })
  assert.equal(invoke('init').status, 0)
  const migrated = invoke('migrate-legacy', source.root)
  assert.equal(migrated.status, 0, migrated.stderr)
  const state = invoke('legacy-state')
  assert.equal(state.status, 0, state.stderr)
  const view = JSON.parse(state.stdout)
  assert.equal(view.source, 'snapshot')
  assert.equal(view.counts.goals, 1)
  assert.equal(view.counts.bots, 2)
  assert.equal(view.migration.state, 'completed')
  const mapped = invoke('map-legacy-roles')
  assert.equal(mapped.status, 0, mapped.stderr)
  assert.equal(JSON.parse(mapped.stdout).created, 2)
  const roles = invoke('legacy-roles')
  assert.equal(roles.status, 0, roles.stderr)
  assert.deepEqual(JSON.parse(roles.stdout).instances, [])
  assert.equal(JSON.parse(roles.stdout).roles.length, 2)
  const dispatched = invoke('legacy-ticket', 'cli-act', inputFile)
  assert.equal(dispatched.status, 0, dispatched.stderr)
  const dispatchedBody = JSON.parse(dispatched.stdout)
  assert.equal(dispatchedBody.ok, true)
  assert.equal(dispatchedBody.action.state, 'completed')
  assert.equal(dispatchedBody.ticketId, legacyTicketIdOf('cli-act', TICKET_INPUT))
  const actions = invoke('legacy-actions')
  assert.equal(JSON.parse(actions.stdout).actions.length, 1)
  const afterState = JSON.parse(invoke('legacy-state').stdout)
  assert.equal(afterState.source, 'runtime')
  assert.ok(afterState.tickets.some(ticket => ticket.id === dispatchedBody.ticketId))
  const reconcile = invoke('reconcile-legacy')
  assert.equal(reconcile.status, 0, reconcile.stderr)
  assert.equal(JSON.parse(reconcile.stdout).ok, true)
  const replay = invoke('legacy-ticket', 'cli-act', inputFile)
  assert.equal(replay.status, 0, replay.stderr)
  assert.equal(JSON.parse(replay.stdout).existing, true)
  assert.equal(JSON.parse(replay.stdout).action.state, 'completed')
  const conflict = invoke('legacy-ticket', 'cli-act', otherFile)
  assert.equal(conflict.status, 1)
  assert.match(conflict.stderr, /KERNEL_LEGACY_ACTION_CONFLICT/)
  const relative = invoke('legacy-ticket', 'cli-rel', 'relative.json')
  assert.equal(relative.status, 1)
})

test('A0-A legacy HTTP proxy serves read-only old engine queries on kernel directories and refuses writes', async t => {
  const { target, store, control } = await migratedControl(t)
  await control.mapLegacyRoles()
  store.close()
  const call = async (method, segments, body) => proxyLegacyHttp({ root: target, method, segments, body })

  const status = await call('GET', ['engine', 'status'])
  assert.equal(status.status, 200)
  assert.equal(status.body.ok, true)
  assert.equal(status.body.compat, 'legacy-http.v1')
  assert.equal(status.body.migration.state, 'completed')
  assert.equal(status.body.counts.tickets, 2)
  assert.equal(status.body.counts.mappedRoles, 2)
  assert.deepEqual(status.body.legacyBots.map(bot => bot.id), ['bot-a', 'bot-b'])
  const goals = await call('GET', ['engine', 'goals'])
  assert.equal(goals.status, 200)
  assert.deepEqual(goals.body.goals.map(goal => goal.id), ['G-000001'])
  assert.equal(goals.body.workflows.length, 1)
  const tickets = await call('GET', ['engine', 'tickets'])
  assert.deepEqual(tickets.body.tickets.map(ticket => ticket.id), ['tkt_done', 'tkt_queued'])
  const ticket = await call('GET', ['engine', 'ticket', 'tkt_done'])
  assert.equal(ticket.status, 200)
  assert.equal(ticket.body.ticket.title, '完成')
  const missingTicket = await call('GET', ['engine', 'ticket', 'tkt_missing'])
  assert.equal(missingTicket.status, 404)
  assert.equal(missingTicket.body.code, 'KERNEL_LEGACY_TICKET_UNKNOWN')
  const roles = await call('GET', ['engine', 'roles'])
  assert.equal(roles.status, 200)
  assert.equal(roles.body.roles.length, 2)
  assert.deepEqual(roles.body.instances, [])
  assert.equal(roles.body.snapshot.instances.length, 1)
  const instances = await call('GET', ['engine', 'instances'])
  assert.deepEqual(instances.body.instances, [{ id: 'A-000001', roleId: 'R-000001' }])
  const bots = await call('GET', ['engine', 'bots'])
  assert.deepEqual(bots.body.bots.map(bot => bot.id), ['bot-a', 'bot-b'])

  const unsupportedRun = await call('POST', ['engine', 'ticket', 'tkt_done', 'run'])
  assert.equal(unsupportedRun.status, 409)
  assert.equal(unsupportedRun.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
  const unsupportedGoal = await call('POST', ['engine', 'goal', 'G-000001', 'action'], { action: 'goal.autonomy' })
  assert.equal(unsupportedGoal.status, 409)
  assert.equal(unsupportedGoal.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
  const unsupportedMethod = await call('PUT', ['engine', 'ticket'])
  assert.equal(unsupportedMethod.status, 409)
  assert.equal(unsupportedMethod.body.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
  const unknown = await call('GET', ['engine', 'metrics'])
  assert.equal(unknown.status, 404)
  assert.equal(unknown.body.code, 'KERNEL_COMPAT_ENDPOINT_UNKNOWN')
  const notEngine = await call('GET', ['other'])
  assert.equal(notEngine.status, 404)
  assert.equal(notEngine.body.code, 'KERNEL_COMPAT_ENDPOINT_UNKNOWN')

  const empty = await kernelTarget(t)
  const idleStore = await openKernelStore({ root: empty, mode: 'independent', initialize: true })
  idleStore.close()
  const unmigrated = await proxyLegacyHttp({ root: empty, method: 'GET', segments: ['engine', 'status'] })
  assert.equal(unmigrated.status, 409)
  assert.equal(unmigrated.body.code, 'KERNEL_LEGACY_NOT_MIGRATED')

  const holder = await openKernelStore({ root: target, mode: 'independent' })
  try {
    const busy = await call('GET', ['engine', 'status'])
    assert.equal(busy.status, 503)
    assert.equal(busy.body.code, 'KERNEL_BUSY')
  } finally { holder.close() }
})

test('A0-A plugin routes proxy old HTTP reads on a migrated kernel directory through the compat entry', async t => {
  const { apply } = await import('../../index.js')
  const { target, store, control } = await migratedControl(t)
  await control.mapLegacyRoles()
  store.close()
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
  const status = await request('GET', '/superagent/api/engine/status')
  assert.equal(status.status, 200)
  assert.equal(status.json.compat, 'legacy-http.v1')
  assert.equal(status.json.counts.tickets, 2)
  const tickets = await request('GET', '/superagent/api/engine/tickets')
  assert.equal(tickets.status, 200)
  assert.equal(tickets.json.tickets.length, 2)
  const write = await request('POST', '/superagent/api/engine/ticket', { title: '旧调用' })
  assert.equal(write.status, 200)
  assert.equal(write.json.compat, 'legacy-http.v1')
  assert.match(write.json.ticket.id, /^tkt_[0-9a-f]{16}$/)
  assert.equal(write.json.ticket.title, '旧调用')
  assert.equal(write.json.ticket.status, 'queued')
  const afterWrite = await request('GET', '/superagent/api/engine/tickets')
  assert.equal(afterWrite.status, 200)
  assert.ok(afterWrite.json.tickets.some(ticket => ticket.id === write.json.ticket.id))
  const unsupported = await request('POST', '/superagent/api/engine/ticket/tkt_done/run', {})
  assert.equal(unsupported.status, 409)
  assert.equal(unsupported.json.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
  assert.equal(existsSync(join(target, 'live-state.json')), false, 'no embedded engine state is created')
  assert.equal(existsSync(join(target, 'live.json')), false)
})

test('A0-A schema v4 upgrades explicitly to v5 with the legacy compat tables and preserves existing facts', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const root = await kernelTarget(t)
  const db = new DatabaseSync(join(root, 'kernel.sqlite'))
  db.exec(`CREATE TABLE runtime_metadata (id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL,
      owner_epoch INTEGER NOT NULL CHECK(owner_epoch>=0), owner_id TEXT NOT NULL, started_at TEXT NOT NULL);
    INSERT INTO runtime_metadata VALUES(1,'independent',7,'previous-owner','previous-time');
    CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
      principal_id TEXT NOT NULL, scope TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
      kind TEXT NOT NULL, created_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE TABLE receipts (principal_id TEXT NOT NULL, scope TEXT NOT NULL, request_id TEXT NOT NULL,
      request_digest TEXT NOT NULL, request_json TEXT NOT NULL, result_digest TEXT NOT NULL,
      result_json TEXT NOT NULL, event_seq INTEGER NOT NULL REFERENCES events(seq), created_at TEXT NOT NULL,
      PRIMARY KEY(principal_id, scope, request_id)) WITHOUT ROWID;
    CREATE TABLE kernel_policy (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL CHECK(revision >= 1),
      config_digest TEXT NOT NULL, config_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE kernel_runs (run_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('reserved', 'consumed', 'unknown', 'released')),
      tokens INTEGER CHECK(tokens IS NULL OR tokens >= 0), owner_epoch INTEGER NOT NULL,
      policy_revision INTEGER NOT NULL DEFAULT 0, policy_digest TEXT NOT NULL DEFAULT '',
      artifact_ref TEXT, artifact_sha256 TEXT, artifact_bytes INTEGER, created_at TEXT NOT NULL, settled_at TEXT);
    CREATE TABLE kernel_migrations (migration_id TEXT PRIMARY KEY, source_root TEXT NOT NULL, snapshot_digest TEXT NOT NULL,
      manifest_sha256 TEXT NOT NULL, entry_count INTEGER NOT NULL CHECK(entry_count >= 0),
      total_bytes INTEGER NOT NULL CHECK(total_bytes >= 0), summary_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('completed', 'rolled_back')), owner_epoch INTEGER NOT NULL,
      migrated_at TEXT NOT NULL, rolled_back_at TEXT, rollback_reason TEXT);
    INSERT INTO kernel_runs VALUES ('old-run','old-run','check-panel','local','consumed',0,5,0,'',NULL,NULL,NULL,'t','t');
    PRAGMA application_id = 1398100033; PRAGMA user_version = 4;`)
  db.close()
  await chmod(join(root, 'kernel.sqlite'), 0o600)
  await assert.rejects(() => openKernelStore({ root, mode: 'independent' }), isCode('KERNEL_UPGRADE_REQUIRED'))
  const store = await openKernelStore({ root, mode: 'independent', upgrade: true })
  t.after(() => store.close())
  assert.equal(store.metadata().ownerEpoch, 8)
  assert.equal(store.metadata().schemaVersion, 5)
  store.transaction(q => {
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_runs').n, 1)
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_roles').n, 0)
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_actions').n, 0)
  })
})
