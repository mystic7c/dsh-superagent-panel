import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { openKernelStore } from '../orchestration/store.js'
import { KernelControl } from '../orchestration/service.js'
import { previewLegacyState } from '../orchestration/legacy.js'
import { templateOf } from './workflow.js'
import { Engine } from './engine.js'

const isCode = code => error => error?.code === code

async function legacySource(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'legacy-source-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const write = async (rel, value) => {
    const path = join(root, rel)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  }
  const template = templateOf('validation-only', 1)
  const files = {
    'live.json': { enabled: false, paused: true, repos: [{ id: 'web', name: 'Web' }], octo: { watchChatIds: ['chat-1', 'chat-2'] } },
    'live-state.json': { schemaVersion: 1, cursor: 42, channelCursors: { 'chat-1': 7 }, tickets: {
      tkt_done: { id: 'tkt_done', status: 'merged' },
      tkt_queued: { id: 'tkt_queued', status: 'queued' },
    }, runs: [] },
    'goals.json': { version: 1, next: 2, goals: [
      { id: 'G-000001', state: 'active', workflowRef: { template: 'validation-only', contractRevision: 1 } },
    ], pending: {} },
    'coordination.json': { schemaVersion: 1,
      collaborations: [{ id: 'C-000001', status: 'active', budget: { reservations: [] } }], plans: [], wakeups: [] },
    'roles.json': { schemaVersion: 1, roles: [{ id: 'R-000001' }], instances: [{ id: 'A-000001', runs: [] }] },
    'worker-bots.json': { version: 2, bots: [{ id: 'bot-a', name: 'Bot A' }, { id: 'bot-b', name: 'Bot B' }] },
    'operations.json': { schemaVersion: 1, operations: [{ id: 'op-1' }] },
    'workflow/G-000001/state.json': {
      schemaVersion: 1, goalId: 'G-000001', status: 'active',
      template: { id: template.id, version: template.version, digest: template.digest },
      nodes: [
        { id: 'confirm-target', dependsOn: [] },
        { id: 'verify-acs', dependsOn: ['confirm-target'] },
        { id: 'accept', dependsOn: ['verify-acs'] },
      ],
      budget: { reservations: [] },
    },
    'workflow/G-000001/records/ver_1.json': { id: 'ver_1', kind: 'verification', acId: 'AC-ONE-1', result: 'passed' },
    'evidence/tkt_done.json': { ticketId: 'tkt_done', rounds: [] },
    'artifacts/run-1.log': 'ALL PASS\n',
    'octo.token': 'secret-token\n',
    'bot-notes/bot-a.md': 'private note\n',
    'worktrees/tkt_done/README': 'worktree copy\n',
    ...(options.files ?? {}),
  }
  for (const [rel, value] of Object.entries(files)) {
    if (value === null) continue
    await write(rel, value)
  }
  for (const rel of options.remove ?? []) await rm(join(root, rel), { recursive: true, force: true })
  return { root, write }
}

async function kernelTarget(t) {
  const root = await mkdtemp(join(tmpdir(), 'kernel-target-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('A0-A legacy preview reports counts, digests, affected scope and never writes the source', async t => {
  const source = await legacySource(t)
  const before = await readFile(join(source.root, 'live-state.json'))
  const beforeEntries = (await readdir(source.root)).sort()
  const preview = await previewLegacyState(source.root)
  assert.equal(preview.ok, true, JSON.stringify(preview.blockers))
  assert.equal(preview.schema, 'kernel-migration.v1')
  assert.match(preview.snapshotDigest, /^sha256:[0-9a-f]{64}$/)
  assert.deepEqual(preview.versions, { liveState: 1, goals: 1, coordination: 1, roles: 1, workflow: 1 })
  assert.equal(preview.counts.tickets, 2)
  assert.equal(preview.counts.goals, 1)
  assert.equal(preview.counts.openGoals, 1)
  assert.equal(preview.counts.workflowLedgers, 1)
  assert.equal(preview.counts.workflowRecords, 1)
  assert.equal(preview.counts.collaborations, 1)
  assert.equal(preview.counts.legacyBots, 2)
  assert.equal(preview.counts.operations, 1)
  assert.equal(preview.counts.sourceWatermarks.cursor, 42)
  assert.equal(preview.counts.sourceWatermarks.channels, 1)
  assert.deepEqual(preview.affected, { repos: ['web'], chats: ['chat-1', 'chat-2'] })
  assert.deepEqual(preview.legacyBots, [{ id: 'bot-a', name: 'Bot A' }, { id: 'bot-b', name: 'Bot B' }])
  assert.deepEqual(preview.excluded.map(entry => entry.path).sort(), ['bot-notes', 'octo.token', 'worktrees'])
  assert.equal(preview.entries.some(entry => entry.path === 'octo.token'
    || entry.path === 'bot-notes/bot-a.md' || entry.path === 'worktrees/tkt_done/README'), false)
  assert.equal(preview.entries.some(entry => entry.path === 'workflow/G-000001/records/ver_1.json'), true)
  assert.deepEqual(await readFile(join(source.root, 'live-state.json')), before)
  assert.deepEqual((await readdir(source.root)).sort(), beforeEntries)
})

test('A0-A legacy preview blocks in-flight work, open reservations, unknown templates, corrupt records and unknown entries', async t => {
  const cases = [
    ['in-flight ticket', { files: { 'live-state.json': { schemaVersion: 1, tickets: { tkt: { id: 'tkt', status: 'running' } } } } }, 'legacy-ticket-inflight'],
    ['workflow reservation', { files: { 'workflow/G-000001/state.json': {
      schemaVersion: 1, goalId: 'G-000001', status: 'active', nodes: [],
      budget: { reservations: [{ id: 'program:deliver', nodeId: 'deliver', kind: 'program', state: 'unknown' }] } } } }, 'legacy-reservation-open'],
    ['coordination reservation', { files: { 'coordination.json': { schemaVersion: 1, plans: [], collaborations: [
      { id: 'C-000001', status: 'active', budget: { reservations: [{ id: 'PT-000001', state: 'reserved' }] } }] } } }, 'legacy-reservation-open'],
    ['running coordination wakeup', { files: { 'coordination.json': { schemaVersion: 1, plans: [], collaborations: [],
      wakeups: [{ id: 'WK-000001', collaborationId: 'C-000001', status: 'running' }] } } }, 'legacy-wakeup-open'],
    ['open instance run', { files: { 'roles.json': { schemaVersion: 1, roles: [],
      instances: [{ id: 'A-000001', runs: [{ id: 'run-1' }] }] } } }, 'legacy-run-open'],
    ['unknown goal template', { files: { 'goals.json': { version: 1, goals: [
      { id: 'G-000001', state: 'active', workflowRef: { template: 'mystery-template' } }] } } }, 'legacy-template-unknown'],
    ['workflow template digest mismatch', { files: { 'workflow/G-000001/state.json': {
      schemaVersion: 1, goalId: 'G-000001', status: 'active', nodes: [],
      template: { id: 'validation-only', version: 1, digest: 'sha256:deadbeef' }, budget: { reservations: [] } } } }, 'legacy-template-mismatch'],
    ['missing workflow dependency', { files: { 'workflow/G-000001/state.json': {
      schemaVersion: 1, goalId: 'G-000001', status: 'active', nodes: [{ id: 'a', dependsOn: ['ghost'] }],
      budget: { reservations: [] } } } }, 'legacy-workflow-dependency-missing'],
    ['blocked workflow ledger', { files: { 'workflow/G-000001/state.json': {
      schemaVersion: 1, goalId: 'G-000001', status: 'blocked', nodes: [], budget: { reservations: [] } } } }, 'legacy-workflow-ledger-blocked'],
    ['corrupt record JSON', { files: { 'workflow/G-000001/records/bad.json': '{not json' } }, 'legacy-file-corrupt'],
    ['unsupported live-state schema', { files: { 'live-state.json': { schemaVersion: 2, tickets: {} } } }, 'legacy-schema-unsupported'],
    ['unknown top-level entry', { files: { 'surprise.json': { unknown: true } } }, 'legacy-unknown-entry'],
  ]
  for (const [name, options, code] of cases) {
    await t.test(name, async sub => {
      const source = await legacySource(sub, options)
      const preview = await previewLegacyState(source.root)
      assert.equal(preview.ok, false)
      assert.ok(preview.blockers.some(blocker => blocker.code === code),
        `${name}: expected ${code} in ${JSON.stringify(preview.blockers.map(blocker => blocker.code))}`)
    })
  }
  await t.test('symlink entry', async sub => {
    const source = await legacySource(sub)
    const other = await kernelTarget(sub)
    await writeFile(join(other, 'outside.json'), '{}', { mode: 0o600 })
    await symlink(join(other, 'outside.json'), join(source.root, 'linked.json'))
    const preview = await previewLegacyState(source.root)
    assert.equal(preview.ok, false)
    assert.ok(preview.blockers.some(blocker => blocker.code === 'legacy-entry-unsafe'))
  })
  await t.test('unsafe source directory', async sub => {
    const source = await legacySource(sub)
    await chmod(source.root, 0o777)
    await assert.rejects(() => previewLegacyState(source.root), isCode('KERNEL_SOURCE_UNSAFE'))
  })
})

test('A0-A explicit migration copies a verified snapshot once and records the migration row', async t => {
  const source = await legacySource(t)
  const target = await kernelTarget(t)
  let result
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  try {
    const control = new KernelControl(store)
    result = await control.migrateLegacy(source.root)
    assert.equal(result.ok, true)
    assert.equal(result.idempotent, false)
    assert.match(result.migrationId, /^mig-[0-9a-f]{16}$/)
    assert.match(result.snapshotDigest, /^sha256:[0-9a-f]{64}$/)
    assert.equal(result.sourceRoot, await realpath(source.root))
    assert.equal(result.counts.tickets, 2)
    const status = control.status()
    assert.equal(status.migration.migrationId, result.migrationId)
    assert.equal(status.migration.state, 'completed')
    assert.equal(status.migration.counts.goals, 1)
    assert.deepEqual(status.migration.legacyBots.map(bot => bot.id), ['bot-a', 'bot-b'])
    const again = await control.migrateLegacy(source.root)
    assert.equal(again.idempotent, true)
    assert.equal(again.migrationId, result.migrationId)
    const verified = await control.verifyMigration()
    assert.equal(verified.ok, true)
    assert.equal(verified.migrationId, result.migrationId)
    assert.equal(verified.state, 'completed')
    assert.equal(verified.entryCount, result.entryCount)
    const copied = JSON.parse(await readFile(join(target, 'legacy/state/workflow/G-000001/records/ver_1.json'), 'utf8'))
    assert.equal(copied.acId, 'AC-ONE-1')
    assert.equal(existsSync(join(target, 'legacy/state/octo.token')), false)
    assert.equal(existsSync(join(target, 'legacy/state/bot-notes')), false)
    assert.equal(existsSync(join(target, 'legacy/state/worktrees')), false)
  } finally { store.close() }
  const reopened = await openKernelStore({ root: target, mode: 'independent' })
  t.after(() => reopened.close())
  const control = new KernelControl(reopened)
  assert.equal(control.migration().migrationId, result.migrationId)
  const replay = await control.migrateLegacy(source.root)
  assert.equal(replay.idempotent, true)
  assert.equal((await control.verifyMigration()).ok, true)
})

test('A0-A migration refuses a blocked source, a busy or already-migrated target, and a changed snapshot', async t => {
  const blocked = await legacySource(t, { files: { 'live-state.json': {
    schemaVersion: 1, tickets: { tkt: { id: 'tkt', status: 'working' } } } } })
  const target = await kernelTarget(t)
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  try {
    const control = new KernelControl(store)
    await assert.rejects(() => control.migrateLegacy(blocked.root),
      error => error.code === 'KERNEL_MIGRATION_BLOCKED' && error.blockers.length > 0)
    assert.equal(control.migration(), null)
    assert.equal(existsSync(join(target, 'legacy')), false, 'a blocked preview leaves no snapshot behind')
  } finally { store.close() }
  // A target that already ran a kernel task cannot accept a legacy snapshot.
  const busy = await kernelTarget(t)
  const busyStore = await openKernelStore({ root: busy, mode: 'independent', initialize: true })
  try {
    const control = new KernelControl(busyStore)
    assert.equal((await control.run('job-1', 'check-panel')).state, 'succeeded')
    const source = await legacySource(t)
    await assert.rejects(() => control.migrateLegacy(source.root), isCode('KERNEL_MIGRATION_TARGET_BUSY'))
  } finally { busyStore.close() }
  // The same target refuses a different snapshot under another migration identity.
  const source = await legacySource(t)
  const migrated = await kernelTarget(t)
  const migratedStore = await openKernelStore({ root: migrated, mode: 'independent', initialize: true })
  try {
    const control = new KernelControl(migratedStore)
    const first = await control.migrateLegacy(source.root)
    assert.equal(first.idempotent, false)
    const changed = await legacySource(t, { files: { 'live.json': { enabled: false, repos: [{ id: 'other' }] } } })
    await assert.rejects(() => control.migrateLegacy(changed.root), isCode('KERNEL_MIGRATION_CONFLICT'))
    assert.equal(control.migration().migrationId, first.migrationId)
  } finally { migratedStore.close() }
})

test('A0-A migration verification refuses tampered snapshot files or manifest bytes', async t => {
  const source = await legacySource(t)
  const target = await kernelTarget(t)
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  t.after(() => store.close())
  const control = new KernelControl(store)
  await control.migrateLegacy(source.root)
  const file = join(target, 'legacy/state/live.json')
  const original = await readFile(file)
  await writeFile(file, '{"enabled":true}', { mode: 0o600 })
  await assert.rejects(() => control.verifyMigration(), isCode('KERNEL_MIGRATION_CORRUPT'))
  await writeFile(file, original, { mode: 0o600 })
  assert.equal((await control.verifyMigration()).ok, true)
  const manifest = join(target, 'legacy/manifest.json')
  const manifestOriginal = await readFile(manifest)
  await writeFile(manifest, manifestOriginal.toString('utf8').replace('"live.json"', '"lie.json"'), { mode: 0o600 })
  await assert.rejects(() => control.verifyMigration(), isCode('KERNEL_MIGRATION_CORRUPT'))
  await writeFile(manifest, manifestOriginal, { mode: 0o600 })
  assert.equal((await control.verifyMigration()).ok, true)
})

test('A0-A rollback is gated on no post-migration facts and keeps the snapshot', async t => {
  const source = await legacySource(t)
  const target = await kernelTarget(t)
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  const control = new KernelControl(store)
  const migrated = await control.migrateLegacy(source.root)
  assert.throws(() => control.rollbackMigration('  '), isCode('KERNEL_ROLLBACK_REASON_REQUIRED'))
  const rolled = control.rollbackMigration('试点暂停，回到旧目录')
  assert.equal(rolled.ok, true)
  assert.equal(rolled.state, 'rolled_back')
  assert.equal(rolled.already, false)
  const again = control.rollbackMigration('重复回滚')
  assert.equal(again.already, true)
  assert.equal(control.migration().state, 'rolled_back')
  assert.equal(control.migration().rollbackReason, '试点暂停，回到旧目录')
  assert.equal((await control.verifyMigration()).state, 'rolled_back')
  await assert.rejects(() => control.migrateLegacy(source.root), isCode('KERNEL_MIGRATION_CONFLICT'))
  assert.equal(existsSync(join(target, 'legacy/manifest.json')), true)
  assert.equal(control.status().migration.migrationId, migrated.migrationId)
  await assert.rejects(() => control.run('after-rollback', 'check-panel'), isCode('KERNEL_MIGRATION_ROLLED_BACK'))
  assert.throws(() => control.configure({ allowedTasks: ['check-panel'] }), isCode('KERNEL_MIGRATION_ROLLED_BACK'))
  store.close()
  // Once a run exists the migration cannot be rolled back over new facts.
  const busy = await kernelTarget(t)
  const busyStore = await openKernelStore({ root: busy, mode: 'independent', initialize: true })
  t.after(() => busyStore.close())
  const busyControl = new KernelControl(busyStore)
  await busyControl.migrateLegacy(source.root)
  assert.equal((await busyControl.run('job-1', 'check-panel')).state, 'succeeded')
  assert.throws(() => busyControl.rollbackMigration('有运行后回滚'), isCode('KERNEL_ROLLBACK_BLOCKED'))
  assert.equal(busyControl.migration().state, 'completed')
})

test('A0-A kernel-control CLI previews, migrates, verifies and rolls back a legacy state directory', async t => {
  const source = await legacySource(t)
  const base = await kernelTarget(t)
  const target = join(base, 'state')
  const cli = fileURLToPath(new URL('../../scripts/kernel-control.mjs', import.meta.url))
  const invoke = (root, ...args) => spawnSync(process.execPath, [cli, root, ...args], { encoding: 'utf8', timeout: 20000 })
  const preview = invoke(target, 'preview-legacy', source.root)
  assert.equal(preview.status, 0, preview.stderr)
  assert.equal(JSON.parse(preview.stdout).ok, true)
  assert.equal(existsSync(target), false, 'preview never creates the target directory')
  const blocked = await legacySource(t, { files: { 'live-state.json': {
    schemaVersion: 1, tickets: { tkt: { id: 'tkt', status: 'running' } } } } })
  const blockedTarget = join(base, 'blocked-state')
  const blockedRun = invoke(blockedTarget, 'migrate-legacy', blocked.root)
  assert.equal(blockedRun.status, 2)
  assert.equal(JSON.parse(blockedRun.stdout).ok, false)
  assert.equal(existsSync(blockedTarget), false, 'a blocked migration never initializes the target')
  const migrated = invoke(target, 'migrate-legacy', source.root)
  assert.equal(migrated.status, 0, migrated.stderr)
  const result = JSON.parse(migrated.stdout)
  assert.equal(result.ok, true)
  assert.equal(result.idempotent, false)
  const replay = invoke(target, 'migrate-legacy', source.root)
  assert.equal(replay.status, 0, replay.stderr)
  assert.equal(JSON.parse(replay.stdout).idempotent, true)
  const status = JSON.parse(invoke(target, 'status').stdout)
  assert.equal(status.migration.migrationId, result.migrationId)
  const verified = invoke(target, 'verify-migration')
  assert.equal(verified.status, 0, verified.stderr)
  assert.equal(JSON.parse(verified.stdout).ok, true)
  const rollback = invoke(target, 'rollback-migration', '试点暂停')
  assert.equal(rollback.status, 0, rollback.stderr)
  assert.equal(JSON.parse(rollback.stdout).state, 'rolled_back')
  const afterRollback = JSON.parse(invoke(target, 'verify-migration').stdout)
  assert.equal(afterRollback.state, 'rolled_back')
})

test('A0-A plugin entry proxies old HTTP reads on a kernel-managed directory and never starts the embedded engine', async t => {
  const { apply } = await import('../../index.js')
  const target = await kernelTarget(t)
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  store.close()
  let handler
  const ctx = {
    effect(callback) { const dispose = callback(); if (typeof dispose === 'function') t.after(dispose) },
    webServer: { register(route) { handler = route.handler; return () => {} } },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  await apply(ctx, { stateDir: target })
  assert.equal(typeof handler, 'function')
  const out = { status: 0, body: '' }
  await handler({
    method: 'GET', url: '/superagent/api/engine/status',
    headers: { host: '127.0.0.1:1', 'x-superagent-request': '1' },
    async *[Symbol.asyncIterator]() {},
  }, {
    writeHead(status) { out.status = status },
    end(text) { out.body = String(text ?? '') },
  }, undefined)
  assert.equal(out.status, 409)
  const parsed = JSON.parse(out.body)
  assert.equal(parsed.code, 'KERNEL_LEGACY_NOT_MIGRATED')
  assert.equal(parsed.compat, 'legacy-http.v1')
  assert.equal(existsSync(join(target, 'live-state.json')), false)
})

test('A0-A migration rejects overlapping source and target roots', async t => {
  const { assertSeparateRoots } = await import('../orchestration/legacy.js')
  const base = await kernelTarget(t)
  assert.throws(() => assertSeparateRoots(base, base), isCode('KERNEL_MIGRATION_PATH_OVERLAP'))
  assert.throws(() => assertSeparateRoots(join(base, 'inner'), base), isCode('KERNEL_MIGRATION_PATH_OVERLAP'))
  assert.throws(() => assertSeparateRoots(base, join(base, 'inner')), isCode('KERNEL_MIGRATION_PATH_OVERLAP'))
  assert.doesNotThrow(() => assertSeparateRoots(join(base, 'a'), join(base, 'b')))
})

test('A0-A embedded Engine refuses a kernel-managed directory and leaves it untouched', async t => {
  const target = await kernelTarget(t)
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  store.close()
  const before = (await readdir(target)).sort()
  const engine = new Engine({ stateDir: target, log: () => {} })
  await assert.rejects(() => engine.load(), isCode('KERNEL_INDEPENDENT_MODE'))
  assert.deepEqual((await readdir(target)).sort(), before)
  assert.equal(existsSync(join(target, 'live-state.json')), false)
  assert.equal(existsSync(join(target, 'goals.json')), false)
  // The reverse guard still holds: a legacy directory cannot be initialized as a kernel in place.
  const source = await legacySource(t)
  await assert.rejects(() => openKernelStore({ root: source.root, mode: 'independent', initialize: true }),
    isCode('KERNEL_MIGRATION_REQUIRED'))
})

test('A0-A schema v3 upgrades explicitly to the current schema and preserves existing runs', async t => {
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
    INSERT INTO kernel_runs VALUES ('old-run','old-run','check-panel','local','consumed',0,5,0,'',NULL,NULL,NULL,'t','t');
    PRAGMA application_id = 1398100033; PRAGMA user_version = 3;`)
  db.close()
  await chmod(join(root, 'kernel.sqlite'), 0o600)
  await assert.rejects(() => openKernelStore({ root, mode: 'independent' }), isCode('KERNEL_UPGRADE_REQUIRED'))
  const store = await openKernelStore({ root, mode: 'independent', upgrade: true })
  t.after(() => store.close())
  assert.equal(store.metadata().ownerEpoch, 8)
  assert.equal(store.metadata().schemaVersion, 5)
  store.transaction(q => {
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_runs').n, 1)
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_migrations').n, 0)
  })
})
