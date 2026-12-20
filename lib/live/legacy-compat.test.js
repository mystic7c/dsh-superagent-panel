import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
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
import { canonicalJson } from './workflow-store.js'
import { RoleStore } from './roles.js'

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
  assert.deepEqual(instances.body.snapshot.instances, [{ id: 'A-000001', roleId: 'R-000001' }])
  const bots = await call('GET', ['engine', 'bots'])
  assert.deepEqual(bots.body.bots.map(bot => bot.id), ['bot-a', 'bot-b'])

  const unsupportedRun = await call('POST', ['engine', 'ticket', 'tkt_done', 'merge-repair'])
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
  const unsupported = await request('POST', '/superagent/api/engine/ticket/tkt_done/merge-repair', {})
  assert.equal(unsupported.status, 409)
  assert.equal(unsupported.json.code, 'KERNEL_COMPAT_WRITE_UNSUPPORTED')
  assert.equal(existsSync(join(target, 'live-state.json')), false, 'no embedded engine state is created')
  assert.equal(existsSync(join(target, 'live.json')), false)
})

test('A0-A schema v4 upgrades explicitly to v6 with the legacy role/instance tables and preserves existing facts', async t => {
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
  assert.equal(store.metadata().schemaVersion, 6)
  store.transaction(q => {
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_runs').n, 1)
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_roles').n, 0)
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_actions').n, 0)
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_role_defs').n, 0)
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_instances').n, 0)
  })
})


const legacyRoleContent = (name, extra = {}) => ({
  name,
  summary: `${name}摘要`,
  workType: 'development',
  responsibilities: '实施旧任务并保留证据',
  scenarios: ['旧场景'],
  skills: ['旧技能'],
  norms: '遵守旧规范',
  prompt: `你是${name}`,
  delivery: '交付旧结果',
  dataScope: '旧目标材料',
  backend: 'dsh',
  ...extra,
})

const roleDigestOf = value => createHash('sha256').update(canonicalJson(value)).digest('hex')
const kernelDigestOf = value => `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`
const roleNameOf = role => role.versions?.find(version => version.version === role.currentVersion)?.content?.name
  ?? role.draft?.content?.name ?? role.name ?? role.legacyName ?? role.id

async function rolesFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'legacy-roles-store-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new RoleStore({ stateDir: dir })
  await store.load()
  const actor = { kind: 'local-operator', id: 'local-operator' }
  const implemented = await store.createRole({ content: legacyRoleContent('旧实施岗'), source: 'user', note: '旧版' }, { actor })
  const published = await store.publishRoleVersion(implemented.id, {
    expectedVersion: 1, note: '第二版',
    content: legacyRoleContent('旧实施岗', { summary: '第二版摘要', skills: ['旧技能', '新技能'] }),
  }, { actor })
  assert.equal(published.currentVersion, 2)
  const draft = await store.createRole({ content: legacyRoleContent('旧草案岗'), draft: true, source: 'coordination' }, { actor })
  const disabled = await store.createRole({ content: legacyRoleContent('旧停用岗') }, { actor })
  await store.disableRole(disabled.id, { confirm: true }, { actor })
  const removed = await store.createRole({ content: legacyRoleContent('旧移除岗') }, { actor })
  await store.removeRole(removed.id, { confirm: true }, { actor })
  const legacyRole = await store.createRole({ content: legacyRoleContent('旧Bot岗'), source: 'legacy-bot', legacyBotId: 'old-bot' }, { actor })
  const reassignRole = await store.createRole({ content: legacyRoleContent('旧改派岗') }, { actor })
  const reassignInstance = await store.createInstance({ roleId: reassignRole.id, goalId: 'G-000002', name: '待改派实例' }, { actor })
  await store.removeRole(reassignRole.id, { confirm: true }, { actor })
  const first = await store.createInstance({ roleId: implemented.id, roleVersion: 1, goalId: 'G-000001', name: '旧实例一', backend: 'codex' }, { actor })
  await store.instanceAction(first.id, 'activate', {}, { actor })
  await store.instanceAction(first.id, 'task.add', { title: '旧任务一', status: 'succeeded', ticketId: 'tkt_done', evidenceRefs: ['artifact:a.log'] }, { actor })
  await store.instanceAction(first.id, 'task.add', { title: '待继任任务', status: 'waiting', ticketId: 'tkt_queued' }, { actor })
  await store.instanceAction(first.id, 'run.record', { run: { id: 'run-old-1', status: 'succeeded', startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T01:00:00.000Z', outcome: 'ok' } }, { actor })
  const replaced = await store.instanceAction(first.id, 'replace', { roleId: implemented.id, roleVersion: 2, reason: '旧继任交接' }, { actor })
  const exiting = await store.createInstance({ roleId: implemented.id, collaborationId: 'C-000001', name: '旧实例二' }, { actor })
  await store.instanceAction(exiting.id, 'exit', { reason: '旧退出说明' }, { actor })
  const rolesDoc = JSON.parse(await readFile(join(dir, 'roles.json'), 'utf8'))
  return {
    dir, store, rolesDoc, actor,
    ids: {
      implemented: implemented.id, draft: draft.id, disabled: disabled.id, removed: removed.id,
      legacy: legacyRole.id, reassignRole: reassignRole.id, reassignInstance: reassignInstance.id,
      first: first.id, successor: replaced.instance.id, exiting: exiting.id,
    },
  }
}

function validRoleWithId(doc, id, name) {
  const role = structuredClone(doc.roles[0])
  role.id = id
  for (const version of role.versions ?? []) {
    version.content = { ...version.content, name }
    version.digest = roleDigestOf(version.content)
  }
  if (role.draft) role.draft.content = { ...role.draft.content, name }
  return role
}

function insertLegacyRoleRow(store, role) {
  store.transaction(q => q.run(`INSERT INTO kernel_legacy_role_defs (role_id, name, source, status, legacy_bot_id,
    current_version, content_digest, raw_json, source_digest, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  role.id, roleNameOf(role), role.source, role.status, role.legacyBotId ?? null, role.currentVersion,
  kernelDigestOf(role), canonicalJson(role), 'sha256:test', '2026-01-01T00:00:00.000Z'))
}

function insertLegacyInstanceRow(store, instance) {
  store.transaction(q => q.run(`INSERT INTO kernel_legacy_instances (instance_id, role_id, role_version,
    scope_goal_id, scope_collaboration_id, status, effective_brief_json, content_digest, raw_json, source_digest, imported_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  instance.id, instance.roleId, instance.roleVersion, instance.scope?.goalId ?? null, instance.scope?.collaborationId ?? null,
  instance.status, canonicalJson(instance.effectiveBrief), kernelDigestOf(instance), canonicalJson(instance),
  'sha256:test', '2026-01-01T00:00:00.000Z'))
}

async function migratedRolesControl(t, rolesDoc, extra = {}) {
  const source = extra.source ?? await legacySource(t, { files: { 'roles.json': rolesDoc, ...(extra.files ?? {}) } })
  return migratedControl(t, { source, ...(extra.target ? { target: extra.target } : {}) })
}

test('AC-LEGACY-ROLES-INSTANCES-01 schema v5 upgrades explicitly to v6 with immutable legacy role and instance tables', async t => {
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
    CREATE TABLE kernel_legacy_roles (role_id TEXT PRIMARY KEY, legacy_bot_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      content_digest TEXT NOT NULL, content_json TEXT NOT NULL, source_digest TEXT NOT NULL, imported_at TEXT NOT NULL);
    CREATE TABLE kernel_legacy_actions (action_id TEXT PRIMARY KEY,
      action_kind TEXT NOT NULL CHECK(action_kind IN ('legacy-ticket')), ticket_id TEXT NOT NULL UNIQUE,
      request_digest TEXT NOT NULL, request_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('planned', 'completed', 'unknown')), result_json TEXT,
      owner_epoch INTEGER NOT NULL, created_at TEXT NOT NULL, settled_at TEXT);
    INSERT INTO kernel_runs VALUES ('old-run','old-run','check-panel','local','consumed',0,5,0,'',NULL,NULL,NULL,'t','t');
    PRAGMA application_id = 1398100033; PRAGMA user_version = 5;`)
  db.close()
  await chmod(join(root, 'kernel.sqlite'), 0o600)
  await assert.rejects(() => openKernelStore({ root, mode: 'independent' }), isCode('KERNEL_UPGRADE_REQUIRED'))
  const store = await openKernelStore({ root, mode: 'independent', upgrade: true })
  t.after(() => store.close())
  assert.equal(store.metadata().ownerEpoch, 8)
  assert.equal(store.metadata().schemaVersion, 6)
  store.transaction(q => {
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_runs').n, 1)
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_role_defs').n, 0)
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_instances').n, 0)
    q.run(`INSERT INTO kernel_legacy_role_defs (role_id, name, source, status, legacy_bot_id, current_version,
      content_digest, raw_json, source_digest, imported_at) VALUES ('R-x', 'n', 'user', 'active', NULL, 1, 'sha256:x', '{}', 'sha256:y', 't')`)
  })
  assert.throws(() => store.transaction(q => q.run("UPDATE kernel_legacy_role_defs SET name = 'changed' WHERE role_id = 'R-x'")), /append-only/)
  assert.throws(() => store.transaction(q => q.run("DELETE FROM kernel_legacy_role_defs WHERE role_id = 'R-x'")), /append-only/)
  assert.equal(store.transaction(q => q.get("SELECT name FROM kernel_legacy_role_defs WHERE role_id = 'R-x'").name), 'n')
})

test('AC-LEGACY-ROLES-INSTANCES-01 immutable legacy role and instance tables reject INSERT OR REPLACE overwrite', async t => {
  const fixture = await rolesFixture(t)
  const run = await migratedRolesControl(t, fixture.rolesDoc)
  try {
    const role = fixture.rolesDoc.roles.find(entry => entry.id === fixture.ids.implemented)
    const instance = fixture.rolesDoc.instances.find(entry => entry.id === fixture.ids.first)
    insertLegacyRoleRow(run.store, role)
    insertLegacyInstanceRow(run.store, instance)
    const beforeRole = run.store.transaction(q => q.get('SELECT * FROM kernel_legacy_role_defs WHERE role_id = ?', role.id))
    const beforeInstance = run.store.transaction(q => q.get('SELECT * FROM kernel_legacy_instances WHERE instance_id = ?', instance.id))
    assert.throws(() => run.store.transaction(q => q.run(`INSERT OR REPLACE INTO kernel_legacy_role_defs
      (role_id, name, source, status, legacy_bot_id, current_version, content_digest, raw_json, source_digest, imported_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    role.id, '被覆盖岗位', 'user', 'active', null, 1, 'sha256:bad', '{}', 'sha256:bad', '2026-01-02T00:00:00.000Z')), /append-only/)
    assert.throws(() => run.store.transaction(q => q.run(`INSERT OR REPLACE INTO kernel_legacy_instances
      (instance_id, role_id, role_version, scope_goal_id, scope_collaboration_id, status, effective_brief_json,
       content_digest, raw_json, source_digest, imported_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    instance.id, instance.roleId, instance.roleVersion, 'G-override', null, 'exited', '{}', 'sha256:bad', '{}', 'sha256:bad',
    '2026-01-02T00:00:00.000Z')), /append-only/)
    assert.throws(() => run.store.transaction(q => q.run(`INSERT INTO kernel_legacy_role_defs
      (role_id, name, source, status, legacy_bot_id, current_version, content_digest, raw_json, source_digest, imported_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(role_id) DO UPDATE SET name = excluded.name`,
    role.id, '被覆盖岗位', 'user', 'active', null, 1, 'sha256:bad', '{}', 'sha256:bad', '2026-01-02T00:00:00.000Z')), /append-only/)
    assert.deepEqual(run.store.transaction(q => q.get('SELECT * FROM kernel_legacy_role_defs WHERE role_id = ?', role.id)), beforeRole)
    assert.deepEqual(run.store.transaction(q => q.get('SELECT * FROM kernel_legacy_instances WHERE instance_id = ?', instance.id)), beforeInstance)
  } finally { run.store.close() }
})

test('AC-LEGACY-ROLES-INSTANCES-01/02 legacy roles snapshot merges into immutable kernel tables with complete projection', async t => {
  const fixture = await rolesFixture(t)
  const { target, store, control } = await migratedRolesControl(t, fixture.rolesDoc)
  try {
    const before = await readFile(join(target, 'legacy/state/roles.json'))
    const initial = await control.legacyState()
    assert.deepEqual(initial.roles, [])
    assert.deepEqual(initial.instances, [])
    assert.deepEqual(initial.legacyRoles, [])
    assert.deepEqual(initial.legacyInstances, [])
    assert.equal(initial.counts.roles, 0)
    assert.equal(initial.counts.instances, 0)
    assert.equal(initial.counts.legacyRoles, 0)
    assert.equal(initial.counts.legacyBotRoles, 0)
    assert.equal(initial.counts.legacyInstances, 0)
    const empty = control.legacyRoles()
    assert.deepEqual(empty.roles, [])
    assert.deepEqual(empty.instances, [])
    assert.deepEqual(empty.counts, { roles: 0, instances: 0, legacyBotRoles: 0, legacyRoles: 0, legacyInstances: 0 })

    const result = await control.mergeLegacyRoles()
    assert.equal(result.ok, true)
    assert.equal(result.createdRoles, fixture.rolesDoc.roles.length)
    assert.equal(result.createdInstances, fixture.rolesDoc.instances.length)
    assert.equal(result.created, fixture.rolesDoc.roles.length + fixture.rolesDoc.instances.length)
    assert.equal(result.existing, 0)
    assert.equal(result.total, result.created)
    assert.equal(result.counts.roles, fixture.rolesDoc.roles.length)
    assert.equal(result.counts.legacyRoles, fixture.rolesDoc.roles.length)
    assert.equal(result.counts.instances, fixture.rolesDoc.instances.length)
    assert.equal(result.counts.legacyInstances, fixture.rolesDoc.instances.length)
    assert.deepEqual(await readFile(join(target, 'legacy/state/roles.json')), before)
    assert.equal(existsSync(join(target, 'legacy/runtime')), false)
    assert.equal(existsSync(join(target, 'roles.json')), false)

    const applied = control.legacyRoles()
    assert.equal(applied.roles.length, fixture.rolesDoc.roles.length)
    assert.equal(applied.instances.length, fixture.rolesDoc.instances.length)
    assert.equal(applied.legacyRoles.length, fixture.rolesDoc.roles.length)
    assert.equal(applied.legacyBotRoles.length, 0)
    assert.equal(applied.legacyInstances.length, fixture.rolesDoc.instances.length)
    assert.deepEqual(applied.counts, {
      roles: fixture.rolesDoc.roles.length,
      instances: fixture.rolesDoc.instances.length,
      legacyBotRoles: 0,
      legacyRoles: fixture.rolesDoc.roles.length,
      legacyInstances: fixture.rolesDoc.instances.length,
    })
    assert.ok(applied.roles.every(role => role.source === 'legacy-roles'))
    assert.ok(applied.instances.every(instance => instance.source === 'legacy-roles'))
    const roleById = new Map(applied.roles.map(role => [role.id, role]))
    const implemented = roleById.get(fixture.ids.implemented)
    assert.equal(implemented.roleSource, 'user')
    assert.equal(implemented.status, 'active')
    assert.equal(implemented.currentVersion, 2)
    assert.equal(implemented.versions.length, 2)
    assert.equal(implemented.versions[1].content.summary, '第二版摘要')
    assert.deepEqual(implemented.versions[1].content.skills, ['旧技能', '新技能'])
    assert.match(implemented.versions[0].digest, /^[0-9a-f]{64}$/)
    const draft = roleById.get(fixture.ids.draft)
    assert.equal(draft.status, 'draft')
    assert.equal(draft.currentVersion, 0)
    assert.equal(draft.draft.content.name, '旧草案岗')
    assert.equal(roleById.get(fixture.ids.disabled).status, 'disabled')
    assert.equal(roleById.get(fixture.ids.removed).status, 'removed')
    assert.equal(roleById.get(fixture.ids.legacy).legacyBotId, 'old-bot')
    assert.equal(roleById.get(fixture.ids.legacy).roleSource, 'legacy-bot')
    assert.ok(Array.isArray(implemented.audit) && implemented.audit.length >= 1)

    const instanceById = new Map(applied.instances.map(instance => [instance.id, instance]))
    const previous = instanceById.get(fixture.ids.first)
    assert.equal(previous.roleId, fixture.ids.implemented)
    assert.equal(previous.roleVersion, 1)
    assert.equal(previous.status, 'exited')
    assert.equal(previous.replacedBy, fixture.ids.successor)
    assert.equal(previous.exitReason, '旧继任交接')
    assert.ok(previous.exitedAt)
    assert.ok(previous.effectiveBrief && previous.effectiveBrief.instanceId === previous.id)
    assert.equal(previous.effectiveBrief.roleId, previous.roleId)
    assert.equal(previous.effectiveBrief.roleVersion, previous.roleVersion)
    assert.ok(previous.tasks.some(task => task.ticketId === 'tkt_done' && task.status === 'succeeded'))
    assert.ok(previous.tasks.some(task => task.handedOffTo === fixture.ids.successor))
    assert.ok(previous.runs.some(run => run.id === 'run-old-1' && run.outcome === 'ok'))
    assert.ok(previous.events.length >= 1)
    assert.ok(previous.handoff && previous.handoff.toRoleVersion === 2)
    const successor = instanceById.get(fixture.ids.successor)
    assert.equal(successor.handoffFrom, fixture.ids.first)
    assert.equal(successor.roleVersion, 2)
    assert.ok(successor.handoff && successor.handoff.from === fixture.ids.first)
    assert.ok(successor.tasks.some(task => task.previousInstanceId === fixture.ids.first))
    const exiting = instanceById.get(fixture.ids.exiting)
    assert.deepEqual(exiting.scope, { collaborationId: 'C-000001' })
    assert.equal(exiting.status, 'exited')
    assert.equal(exiting.exitReason, '旧退出说明')
    const reassigning = instanceById.get(fixture.ids.reassignInstance)
    assert.equal(reassigning.status, 'needs-reassignment')
    assert.deepEqual(reassigning.scope, { goalId: 'G-000002' })

    const state = await control.legacyState()
    assert.equal(state.roles.length, fixture.rolesDoc.roles.length)
    assert.deepEqual(state.instances.map(instance => instance.id), applied.instances.map(instance => instance.id))
    assert.equal(state.legacyRoles.length, fixture.rolesDoc.roles.length)
    assert.equal(state.legacyInstances.length, fixture.rolesDoc.instances.length)
    assert.equal(state.legacyBotRoles.length, 0)
    assert.deepEqual(state.mappedRoles, [])
    assert.equal(state.counts.roles, fixture.rolesDoc.roles.length)
    assert.equal(state.counts.instances, fixture.rolesDoc.instances.length)
    assert.equal(state.counts.legacyRoles, fixture.rolesDoc.roles.length)
    assert.equal(state.counts.legacyBotRoles, 0)
    assert.equal(state.counts.legacyInstances, fixture.rolesDoc.instances.length)
    assert.equal(state.counts.snapshotRoles, fixture.rolesDoc.roles.length)
    assert.equal(state.counts.snapshotInstances, fixture.rolesDoc.instances.length)

    const replay = await control.mergeLegacyRoles()
    assert.equal(replay.ok, true)
    assert.equal(replay.created, 0)
    assert.equal(replay.createdRoles, 0)
    assert.equal(replay.createdInstances, 0)
    assert.equal(replay.existingRoles, fixture.rolesDoc.roles.length)
    assert.equal(replay.existingInstances, fixture.rolesDoc.instances.length)
    assert.equal(replay.existing, fixture.rolesDoc.roles.length + fixture.rolesDoc.instances.length)
    assert.equal(store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_role_defs').n), fixture.rolesDoc.roles.length)
    assert.equal(store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_instances').n), fixture.rolesDoc.instances.length)

    assert.throws(() => store.transaction(q => q.run("UPDATE kernel_legacy_role_defs SET name = 'changed' WHERE role_id = ?", fixture.ids.implemented)), /append-only/)
    assert.throws(() => store.transaction(q => q.run('DELETE FROM kernel_legacy_instances WHERE instance_id = ?', fixture.ids.first)), /append-only/)
    assert.equal(store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_role_defs').n), fixture.rolesDoc.roles.length)
    assert.equal(store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_instances').n), fixture.rolesDoc.instances.length)
  } finally { store.close() }
})

test('AC-LEGACY-ROLES-INSTANCES-01 legacy roles merge rejects conflicts atomically across roles, instances and legacy-bot ids', async t => {
  const fixture = await rolesFixture(t)
  const conflictRole = structuredClone(fixture.rolesDoc.roles.find(role => role.id === fixture.ids.implemented))
  conflictRole.versions[0].content.name = '冲突岗位'
  conflictRole.versions[0].digest = roleDigestOf(conflictRole.versions[0].content)
  const roleRun = await migratedRolesControl(t, fixture.rolesDoc)
  try {
    insertLegacyRoleRow(roleRun.store, conflictRole)
    await assert.rejects(() => roleRun.control.mergeLegacyRoles(), error =>
      error?.code === 'KERNEL_LEGACY_ROLES_CONFLICT' && error.httpStatus === 409
      && Array.isArray(error.conflicts) && error.conflicts.length === 1)
    assert.equal(roleRun.store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_role_defs').n), 1)
    assert.equal(roleRun.store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_instances').n), 0)
  } finally { roleRun.store.close() }

  const conflictInstance = structuredClone(fixture.rolesDoc.instances.find(instance => instance.id === fixture.ids.first))
  conflictInstance.name = '冲突实例'
  const instanceRun = await migratedRolesControl(t, fixture.rolesDoc)
  try {
    insertLegacyInstanceRow(instanceRun.store, conflictInstance)
    await assert.rejects(() => instanceRun.control.mergeLegacyRoles(), error =>
      error?.code === 'KERNEL_LEGACY_ROLES_CONFLICT' && error.httpStatus === 409)
    assert.equal(instanceRun.store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_role_defs').n), 0)
    assert.equal(instanceRun.store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_instances').n), 1)
  } finally { instanceRun.store.close() }

  const collisionSource = await legacySource(t, { files: {
    'roles.json': { ...fixture.rolesDoc, roles: [...fixture.rolesDoc.roles, validRoleWithId(fixture.rolesDoc, legacyRoleIdOf('old-bot'), '碰撞岗位')] },
    'worker-bots.json': { version: 3, bots: [{ id: 'old-bot', name: 'Old Bot', backend: 'dsh', deliverable: 'report' }] },
  } })
  const collisionRun = await migratedControl(t, { source: collisionSource })
  try {
    await collisionRun.control.mapLegacyRoles()
    await assert.rejects(() => collisionRun.control.mergeLegacyRoles(), error =>
      error?.code === 'KERNEL_LEGACY_ROLES_CONFLICT' && error.httpStatus === 409)
    assert.equal(collisionRun.store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_role_defs').n), 0)
    assert.equal(collisionRun.store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_instances').n), 0)
  } finally { collisionRun.store.close() }

  const reverseSource = await legacySource(t, { files: {
    'roles.json': { ...fixture.rolesDoc, roles: [...fixture.rolesDoc.roles, validRoleWithId(fixture.rolesDoc, legacyRoleIdOf('reverse-bot'), '反向碰撞岗')] },
    'worker-bots.json': { version: 3, bots: [{ id: 'reverse-bot', name: 'Reverse Bot', backend: 'dsh', deliverable: 'report' }] },
  } })
  const reverseRun = await migratedControl(t, { source: reverseSource })
  try {
    const merged = await reverseRun.control.mergeLegacyRoles()
    assert.equal(merged.ok, true)
    await assert.rejects(() => reverseRun.control.mapLegacyRoles(), error =>
      error?.code === 'KERNEL_LEGACY_ROLE_CONFLICT' && error.httpStatus === 409)
    assert.equal(reverseRun.store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_roles').n), 0)
  } finally { reverseRun.store.close() }
})

test('AC-LEGACY-ROLES-INSTANCES-01 legacy roles merge rejects invalid definitions, missing files and corrupted data', async t => {
  const fixture = await rolesFixture(t)
  const cases = [
    ['missing versions', doc => { delete doc.roles.find(role => role.id === fixture.ids.implemented).versions }],
    ['bad version digest', doc => { doc.roles.find(role => role.id === fixture.ids.implemented).versions[0].content.summary = '被改写' }],
    ['invalid role status', doc => { doc.roles.find(role => role.id === fixture.ids.implemented).status = 'paused' }],
    ['invalid role source', doc => { doc.roles.find(role => role.id === fixture.ids.implemented).source = 'alien' }],
    ['duplicate role id', doc => { doc.roles.push(structuredClone(doc.roles.find(role => role.id === fixture.ids.implemented))) }],
    ['draft without draft content', doc => { delete doc.roles.find(role => role.id === fixture.ids.draft).draft }],
    ['missing current version entry', doc => { doc.roles.find(role => role.id === fixture.ids.implemented).currentVersion = 9 }],
    ['invalid role version digest', doc => { doc.roles.find(role => role.id === fixture.ids.implemented).versions[0].digest = 'bad' }],
    ['instance missing role', doc => { doc.instances.find(instance => instance.id === fixture.ids.first).roleId = 'R-missing' }],
    ['instance missing version', doc => { doc.instances.find(instance => instance.id === fixture.ids.first).roleVersion = 9 }],
    ['invalid instance status', doc => { doc.instances.find(instance => instance.id === fixture.ids.first).status = 'zombie' }],
    ['instance missing effectiveBrief', doc => { delete doc.instances.find(instance => instance.id === fixture.ids.first).effectiveBrief }],
    ['instance missing scope', doc => { delete doc.instances.find(instance => instance.id === fixture.ids.first).scope }],
    ['instance effectiveBrief role mismatch', doc => { doc.instances.find(instance => instance.id === fixture.ids.first).effectiveBrief.roleVersion = 2 }],
    ['duplicate instance id', doc => { doc.instances.push(structuredClone(doc.instances.find(instance => instance.id === fixture.ids.first))) }],
    ['invalid task status', doc => { doc.instances.find(instance => instance.id === fixture.ids.first).tasks[0].status = 'exploded' }],
  ]
  for (const [name, mutate] of cases) {
    await t.test(name, async sub => {
      const doc = structuredClone(fixture.rolesDoc)
      mutate(doc)
      const run = await migratedRolesControl(sub, doc)
      try {
        await assert.rejects(() => run.control.mergeLegacyRoles(), error =>
          error?.code === 'KERNEL_LEGACY_ROLES_INVALID' && error.httpStatus === 422
          && Array.isArray(error.problems) && error.problems.length > 0)
        assert.equal(run.store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_role_defs').n), 0)
        assert.equal(run.store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_instances').n), 0)
      } finally { run.store.close() }
    })
  }
  await t.test('missing roles.json is treated as no legacy roles', async sub => {
    const missing = await migratedRolesControl(sub, null)
    try {
      const merged = await missing.control.mergeLegacyRoles()
      assert.equal(merged.ok, true)
      assert.equal(merged.created, 0)
      assert.equal(merged.existing, 0)
      assert.equal(merged.total, 0)
      assert.deepEqual(merged.roles, [])
      assert.deepEqual(merged.instances, [])
      assert.deepEqual(merged.counts, { roles: 0, instances: 0, legacyBotRoles: 0, legacyRoles: 0, legacyInstances: 0 })
      const view = missing.control.legacyRoles()
      assert.deepEqual(view.roles, [])
      assert.deepEqual(view.instances, [])
      const state = await missing.control.legacyState()
      assert.deepEqual(state.roles, [])
      assert.deepEqual(state.instances, [])
      assert.equal(state.counts.legacyRoles, 0)
      assert.equal(state.counts.legacyInstances, 0)
    } finally { missing.store.close() }
  })
  await t.test('tampered snapshot roles.json fails closed with the existing corruption error', async sub => {
    const run = await migratedRolesControl(sub, fixture.rolesDoc)
    try {
      await writeFile(join(run.target, 'legacy/state/roles.json'), '{broken', { mode: 0o600 })
      await assert.rejects(() => run.control.mergeLegacyRoles(), error =>
        error?.code === 'KERNEL_MIGRATION_CORRUPT' && error.httpStatus === 503)
      assert.equal(run.store.transaction(q => q.get('SELECT COUNT(*) AS n FROM kernel_legacy_role_defs').n), 0)
      await assert.rejects(() => run.control.legacyState(), isCode('KERNEL_MIGRATION_CORRUPT'))
    } finally { run.store.close() }
  })
  await t.test('corrupted stored legacy rows fail closed on projection with 503', async sub => {
    const roleRun = await migratedRolesControl(sub, fixture.rolesDoc)
    try {
      roleRun.store.transaction(q => q.run(`INSERT INTO kernel_legacy_role_defs (role_id, name, source, status,
        legacy_bot_id, current_version, content_digest, raw_json, source_digest, imported_at)
        VALUES ('R-bad', 'bad', 'user', 'active', NULL, 1, 'sha256:deadbeef', '{"id":"R-bad"}', 'sha256:test', 't')`))
      assert.throws(() => roleRun.control.legacyRoles(), isCode('KERNEL_LEGACY_ROLES_CORRUPT'))
      await assert.rejects(() => roleRun.control.legacyState(), isCode('KERNEL_LEGACY_ROLES_CORRUPT'))
    } finally { roleRun.store.close() }
    const instanceRun = await migratedRolesControl(sub, fixture.rolesDoc)
    try {
      instanceRun.store.transaction(q => q.run(`INSERT INTO kernel_legacy_instances (instance_id, role_id, role_version,
        scope_goal_id, scope_collaboration_id, status, effective_brief_json, content_digest, raw_json, source_digest, imported_at)
        VALUES ('A-bad', 'R-1', 1, 'G-1', NULL, 'idle', '{}', 'sha256:deadbeef', '{"id":"A-bad"}', 'sha256:test', 't')`))
      assert.throws(() => instanceRun.control.legacyRoles(), isCode('KERNEL_LEGACY_ROLES_CORRUPT'))
    } finally { instanceRun.store.close() }
  })
})

test('AC-LEGACY-ROLES-INSTANCES-01/02 merge facts gate rollback and kernel writes leave legacy rows immutable', async t => {
  const fixture = await rolesFixture(t)
  const run = await migratedRolesControl(t, fixture.rolesDoc)
  try {
    await run.control.mergeLegacyRoles()
    assert.throws(() => run.control.rollbackMigration('合并旧岗位后回滚'), isCode('KERNEL_ROLLBACK_BLOCKED'))
    const beforeRoles = run.store.transaction(q => q.all('SELECT * FROM kernel_legacy_role_defs ORDER BY role_id'))
    const beforeInstances = run.store.transaction(q => q.all('SELECT * FROM kernel_legacy_instances ORDER BY instance_id'))
    const snapshotBefore = await readFile(join(run.target, 'legacy/state/roles.json'))
    const ticket = await run.control.legacyTicket('act-after-legacy-roles', TICKET_INPUT)
    assert.equal(ticket.ok, true)
    assert.equal(run.control.configure({ allowedTasks: ['check-panel'] }).configured, true)
    assert.equal((await run.control.run('job-after-legacy-roles', 'check-panel')).state, 'succeeded')
    const mapped = await run.control.mapLegacyRoles()
    assert.equal(mapped.ok, true)
    const reconciled = await run.control.reconcileLegacy()
    assert.equal(typeof reconciled.ok, 'boolean')
    assert.deepEqual(run.store.transaction(q => q.all('SELECT * FROM kernel_legacy_role_defs ORDER BY role_id')), beforeRoles)
    assert.deepEqual(run.store.transaction(q => q.all('SELECT * FROM kernel_legacy_instances ORDER BY instance_id')), beforeInstances)
    assert.deepEqual(await readFile(join(run.target, 'legacy/state/roles.json')), snapshotBefore)
    const view = run.control.legacyRoles()
    assert.equal(view.counts.legacyRoles, fixture.rolesDoc.roles.length)
    assert.equal(view.counts.legacyInstances, fixture.rolesDoc.instances.length)
    assert.equal(view.counts.legacyBotRoles, 2)
  } finally { run.store.close() }

  const rolled = await migratedRolesControl(t, fixture.rolesDoc)
  try {
    assert.equal(rolled.control.rollbackMigration('回滚后再只读查看').state, 'rolled_back')
    await assert.rejects(() => rolled.control.mergeLegacyRoles(), isCode('KERNEL_MIGRATION_ROLLED_BACK'))
    const view = rolled.control.legacyRoles()
    assert.deepEqual(view.counts, { roles: 0, instances: 0, legacyBotRoles: 0, legacyRoles: 0, legacyInstances: 0 })
    const state = await rolled.control.legacyState()
    assert.equal(state.migration.state, 'rolled_back')
    assert.deepEqual(state.roles, [])
    assert.deepEqual(state.instances, [])
    assert.equal(state.counts.legacyRoles, 0)
    assert.equal(state.counts.legacyInstances, 0)
  } finally { rolled.store.close() }

  const busyTarget = await kernelTarget(t)
  const busyStore = await openKernelStore({ root: busyTarget, mode: 'independent', initialize: true })
  try {
    busyStore.transaction(q => q.run(`INSERT INTO kernel_legacy_role_defs (role_id, name, source, status,
      legacy_bot_id, current_version, content_digest, raw_json, source_digest, imported_at)
      VALUES ('R-busy', 'busy', 'user', 'active', NULL, 1, 'sha256:x', '{}', 'sha256:y', 't')`))
    const source = await legacySource(t, { files: { 'roles.json': fixture.rolesDoc } })
    await assert.rejects(() => new KernelControl(busyStore).migrateLegacy(source.root), isCode('KERNEL_MIGRATION_TARGET_BUSY'))
  } finally { busyStore.close() }
})

test('AC-LEGACY-ROLES-INSTANCES-01 merge imports the verified snapshot even when a runtime working copy exists', async t => {
  const fixture = await rolesFixture(t)
  const run = await migratedRolesControl(t, fixture.rolesDoc)
  try {
    const ticket = await run.control.legacyTicket('act-runtime-before-merge', TICKET_INPUT)
    assert.equal(ticket.ok, true)
    const runtimeRoles = join(run.target, 'legacy/runtime/state/roles.json')
    assert.equal(existsSync(runtimeRoles), true)
    const altered = structuredClone(fixture.rolesDoc)
    altered.roles.push(validRoleWithId(fixture.rolesDoc, 'R-runtime-only', '仅运行副本岗位'))
    await writeFile(runtimeRoles, `${JSON.stringify(altered, null, 2)}\n`, { mode: 0o600 })
    const runtimeBefore = await readFile(runtimeRoles)
    const merged = await run.control.mergeLegacyRoles()
    assert.equal(merged.ok, true)
    assert.equal(merged.createdRoles, fixture.rolesDoc.roles.length)
    assert.equal(run.control.legacyRoles().roles.some(role => role.id === 'R-runtime-only'), false)
    assert.equal(run.control.legacyRoles().legacyInstances.length, fixture.rolesDoc.instances.length)
    assert.deepEqual(await readFile(runtimeRoles), runtimeBefore)
  } finally { run.store.close() }
})

test('AC-LEGACY-ROLES-INSTANCES-02 legacy roles CLI, HTTP proxy and plugin route project complete roles and instances', async t => {
  const fixture = await rolesFixture(t)
  const source = await legacySource(t, { files: { 'roles.json': fixture.rolesDoc } })
  const base = await kernelTarget(t)
  const target = join(base, 'state')
  const invoke = (...args) => spawnSync(process.execPath, [cli, target, ...args], { encoding: 'utf8', timeout: 20000 })
  assert.equal(invoke('init').status, 0)
  const migrated = invoke('migrate-legacy', source.root)
  assert.equal(migrated.status, 0, migrated.stderr)
  const merged = invoke('merge-legacy-roles')
  assert.equal(merged.status, 0, merged.stderr)
  const mergedBody = JSON.parse(merged.stdout)
  assert.equal(mergedBody.ok, true)
  assert.equal(mergedBody.createdRoles, fixture.rolesDoc.roles.length)
  assert.equal(mergedBody.createdInstances, fixture.rolesDoc.instances.length)
  const replay = invoke('merge-legacy-roles')
  assert.equal(replay.status, 0, replay.stderr)
  assert.equal(JSON.parse(replay.stdout).existing, fixture.rolesDoc.roles.length + fixture.rolesDoc.instances.length)
  const roles = invoke('legacy-roles')
  assert.equal(roles.status, 0, roles.stderr)
  const rolesBody = JSON.parse(roles.stdout)
  assert.equal(rolesBody.roles.length, fixture.rolesDoc.roles.length)
  assert.equal(rolesBody.instances.length, fixture.rolesDoc.instances.length)
  assert.equal(rolesBody.counts.legacyRoles, fixture.rolesDoc.roles.length)
  assert.equal(rolesBody.counts.legacyInstances, fixture.rolesDoc.instances.length)
  assert.ok(rolesBody.roles.every(role => role.source === 'legacy-roles'))
  assert.ok(rolesBody.instances.every(instance => instance.source === 'legacy-roles'))
  assert.ok(rolesBody.instances.some(instance => instance.replacedBy === fixture.ids.successor && instance.exitReason === '旧继任交接'))
  const state = invoke('legacy-state')
  assert.equal(state.status, 0, state.stderr)
  const stateBody = JSON.parse(state.stdout)
  assert.equal(stateBody.counts.legacyRoles, fixture.rolesDoc.roles.length)
  assert.equal(stateBody.counts.legacyInstances, fixture.rolesDoc.instances.length)
  assert.equal(stateBody.roles.length, fixture.rolesDoc.roles.length)
  assert.equal(stateBody.instances.length, fixture.rolesDoc.instances.length)
  const httpRoles = await proxyLegacyHttp({ root: target, method: 'GET', segments: ['engine', 'roles'] })
  assert.equal(httpRoles.status, 200)
  assert.deepEqual(httpRoles.body.roles, [])
  assert.deepEqual(httpRoles.body.instances, [])
  assert.equal(httpRoles.body.legacyRoles.length, fixture.rolesDoc.roles.length)
  assert.equal(httpRoles.body.legacyInstances.length, fixture.rolesDoc.instances.length)
  assert.equal(httpRoles.body.counts.legacyRoles, fixture.rolesDoc.roles.length)
  assert.equal(httpRoles.body.snapshot.roles.length, fixture.rolesDoc.roles.length)
  assert.equal(httpRoles.body.legacyRoles.some(role => role.source === 'legacy-roles'), true)
  const httpInstances = await proxyLegacyHttp({ root: target, method: 'GET', segments: ['engine', 'instances'] })
  assert.equal(httpInstances.status, 200)
  assert.deepEqual(httpInstances.body.instances, httpInstances.body.snapshot.instances)
  assert.equal(httpInstances.body.instances.length, fixture.rolesDoc.instances.length)
  assert.equal(httpInstances.body.instances.some(instance => 'source' in instance), false)
  assert.equal(httpInstances.body.legacyInstances.length, fixture.rolesDoc.instances.length)
  assert.equal(httpInstances.body.legacyInstances.some(instance => instance.source === 'legacy-roles'), true)
  assert.equal(httpInstances.body.snapshot.instances.length, fixture.rolesDoc.instances.length)
  const httpStatus = await proxyLegacyHttp({ root: target, method: 'GET', segments: ['engine', 'status'] })
  assert.equal(httpStatus.status, 200)
  assert.equal(httpStatus.body.counts.legacyRoles, fixture.rolesDoc.roles.length)
  assert.equal(httpStatus.body.counts.legacyInstances, fixture.rolesDoc.instances.length)

  const { apply } = await import('../../index.js')
  let handler
  const disposers = []
  const ctx = {
    effect(callback) { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose) },
    webServer: { register(route) { handler = route.handler; return () => {} } },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  await apply(ctx, { stateDir: target })
  t.after(() => { for (const dispose of disposers.reverse()) { try { dispose() } catch { /* disposed */ } } })
  const request = async (path) => {
    const out = { status: 0, json: undefined }
    await handler({ method: 'GET', url: path, headers: { host: '127.0.0.1:1', 'x-superagent-request': '1' },
      async *[Symbol.asyncIterator]() {} }, {
      writeHead(status) { out.status = status },
      end(text) { try { out.json = JSON.parse(String(text ?? '')) } catch { out.json = undefined } },
    }, undefined)
    return out
  }
  const pluginRoles = await request('/superagent/api/engine/roles')
  assert.equal(pluginRoles.status, 200)
  assert.deepEqual(pluginRoles.json.roles, [])
  assert.deepEqual(pluginRoles.json.instances, [])
  assert.equal(pluginRoles.json.legacyRoles.length, fixture.rolesDoc.roles.length)
  assert.equal(pluginRoles.json.legacyInstances.length, fixture.rolesDoc.instances.length)
  assert.equal(pluginRoles.json.legacyRoles.some(role => role.source === 'legacy-roles'), true)
  const pluginInstances = await request('/superagent/api/engine/instances')
  assert.equal(pluginInstances.status, 200)
  assert.deepEqual(pluginInstances.json.instances, pluginInstances.json.snapshot.instances)
  assert.equal(pluginInstances.json.instances.length, fixture.rolesDoc.instances.length)
  assert.equal(pluginInstances.json.legacyInstances.length, fixture.rolesDoc.instances.length)
  assert.equal(pluginInstances.json.legacyInstances.some(instance => instance.source === 'legacy-roles'), true)

  const rolledTarget = join(base, 'rolled')
  const invokeRolled = (...args) => spawnSync(process.execPath, [cli, rolledTarget, ...args], { encoding: 'utf8', timeout: 20000 })
  assert.equal(invokeRolled('init').status, 0)
  assert.equal(invokeRolled('migrate-legacy', source.root).status, 0)
  assert.equal(invokeRolled('rollback-migration', '只读回滚验证').status, 0)
  const rolledMerge = invokeRolled('merge-legacy-roles')
  assert.equal(rolledMerge.status, 1)
  assert.match(rolledMerge.stderr, /KERNEL_MIGRATION_ROLLED_BACK/)
  const rolledRoles = invokeRolled('legacy-roles')
  assert.equal(rolledRoles.status, 0, rolledRoles.stderr)
  assert.equal(JSON.parse(rolledRoles.stdout).counts.legacyRoles, 0)
  const rolledHttp = await proxyLegacyHttp({ root: rolledTarget, method: 'GET', segments: ['engine', 'roles'] })
  assert.equal(rolledHttp.status, 200)
  assert.equal(rolledHttp.body.migration.state, 'rolled_back')
  assert.equal(rolledHttp.body.roles.length, 0)

  const invalidDoc = structuredClone(fixture.rolesDoc)
  delete invalidDoc.roles[0].versions
  const invalidSource = await legacySource(t, { files: { 'roles.json': invalidDoc } })
  const invalidTarget = join(base, 'invalid')
  const invokeInvalid = (...args) => spawnSync(process.execPath, [cli, invalidTarget, ...args], { encoding: 'utf8', timeout: 20000 })
  assert.equal(invokeInvalid('init').status, 0)
  assert.equal(invokeInvalid('migrate-legacy', invalidSource.root).status, 0)
  const invalid = invokeInvalid('merge-legacy-roles')
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /KERNEL_LEGACY_ROLES_INVALID/)
  assert.equal(invokeInvalid('legacy-roles').stdout.includes('"legacyRoles":0'), true)

  const corruptTarget = join(base, 'corrupt')
  const corruptStore = await openKernelStore({ root: corruptTarget, mode: 'independent', initialize: true })
  try {
    assert.equal((await new KernelControl(corruptStore).migrateLegacy(source.root)).ok, true)
    corruptStore.transaction(q => q.run(`INSERT INTO kernel_legacy_role_defs (role_id, name, source, status,
      legacy_bot_id, current_version, content_digest, raw_json, source_digest, imported_at)
      VALUES ('R-bad', 'bad', 'user', 'active', NULL, 1, 'sha256:deadbeef', '{"id":"R-bad"}', 'sha256:test', 't')`))
  } finally { corruptStore.close() }
  const corruptHttp = await proxyLegacyHttp({ root: corruptTarget, method: 'GET', segments: ['engine', 'roles'] })
  assert.equal(corruptHttp.status, 503)
  assert.equal(corruptHttp.body.code, 'KERNEL_LEGACY_ROLES_CORRUPT')
})

test('AC-LEGACY-ROLES-INSTANCES-03 changelog fragment and A0/progress docs record legacy roles/instances merge', async () => {
  const { parseFragment } = await import('../../scripts/release-lib.mjs')
  const fragmentDir = new URL('../../changelog.d/', import.meta.url)
  const names = (await readdir(fragmentDir)).filter(name => name.endsWith('.md') && name !== 'README.md')
  let found = false
  for (const name of names) {
    const text = await readFile(new URL(name, fragmentDir), 'utf8')
    parseFragment(text, name)
    if (text.includes('merge-legacy-roles') && text.includes('kernel_legacy_role_defs')
      && text.includes('kernel_legacy_instances')) found = true
  }
  if (!found) {
    const changelog = await readFile(new URL('../../CHANGELOG.md', import.meta.url), 'utf8')
    found = changelog.includes('merge-legacy-roles') && changelog.includes('kernel_legacy_role_defs')
      && changelog.includes('kernel_legacy_instances')
  }
  assert.equal(found, true, 'changelog.d fragment or CHANGELOG must describe merge-legacy-roles and the schema v6 tables')
  const slice = await readFile(new URL('../../docs/plans/a0/storage-slice.md', import.meta.url), 'utf8')
  assert.ok(slice.includes('merge-legacy-roles'))
  assert.ok(slice.includes('kernel_legacy_role_defs') && slice.includes('kernel_legacy_instances'))
  const progress = await readFile(new URL('../../docs/ac-orch-progress.md', import.meta.url), 'utf8')
  assert.ok(progress.includes('merge-legacy-roles'))
})
