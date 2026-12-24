import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { openKernelStore } from '../orchestration/store.js'
import { KernelControl } from '../orchestration/service.js'
import { legacyCanonicalJson, previewLegacyState } from '../orchestration/legacy.js'
import { nodeInputDigestOf, templateOf } from './workflow.js'

const cli = fileURLToPath(new URL('../../scripts/kernel-control.mjs', import.meta.url))
const isCode = code => error => error?.code === code
const sha256 = text => `sha256:${createHash('sha256').update(text).digest('hex')}`
const handoffDigestOf = handoff => sha256(legacyCanonicalJson({
  schema: handoff.schema, sourceRoot: handoff.sourceRoot, snapshotDigest: handoff.snapshotDigest,
  items: handoff.items.map(item => ({ type: item.type, id: item.id, sourcePath: item.sourcePath,
    originalState: item.originalState, snapshotDigest: item.snapshotDigest }))
    .sort((a, b) => `${a.type}:${a.id}`.localeCompare(`${b.type}:${b.id}`)),
}))

async function inflightSource(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'legacy-handoff-source-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const write = async (rel, value) => {
    const path = join(root, rel)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  }
  const template = templateOf('validation-only', 2)
  const contract = { contractRevision: 1, specDigest: 'spec-1', methodDigest: '', risk: '', target: '' }
  const nodeDigest = (id, dependsOn) => nodeInputDigestOf({ contractRevision: 1, specDigest: contract.specDigest,
    methodDigest: contract.methodDigest, risk: contract.risk, target: '', node: { id, dependsOn, kind: 'human' }, upstream: [] })
  const ledger = {
    schemaVersion: 1, goalId: 'G-000001', revision: 1, status: 'active',
    template: { id: template.id, version: template.version, digest: template.digest },
    contract,
    nodes: [
      { id: 'confirm-target', dependsOn: [], status: 'running', kind: 'human', ticketId: 'tkt_run', inputDigest: nodeDigest('confirm-target', []) },
      { id: 'verify-acs', dependsOn: ['confirm-target'], status: 'pending', kind: 'human', inputDigest: nodeDigest('verify-acs', ['confirm-target']) },
      { id: 'accept', dependsOn: ['verify-acs'], status: 'pending', kind: 'human', inputDigest: nodeDigest('accept', ['verify-acs']) },
    ],
    budget: { iterations: 0, agentRuns: 1, tokens: 10, stops: 0, tickets: 1, limits: {},
      reservations: [{ id: 'program:verify-acs', nodeId: 'verify-acs', kind: 'program', state: 'reserved' }] },
    intentions: [], waits: [], waitTotals: { count: 0, ms: 0 }, findings: [], recordRefs: [], owner: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const files = {
    'live.json': { enabled: false, paused: true, repos: [{ id: 'web', name: 'Web', baseBranch: 'dev', gitlab: { targetBranch: 'dev' } }],
      octo: { watchChatIds: ['chat-1'] } },
    'live-state.json': { schemaVersion: 1, cursor: 7, channelCursors: { 'chat-1': 3 }, tickets: {
      tkt_run: { id: 'tkt_run', title: '运行中工单', status: 'running', runId: 'run-tkt-1', goalId: 'G-000001', repoId: 'web',
        workflow: { goalId: 'G-000001', nodeId: 'confirm-target', key: 'k1' } },
      tkt_work: { id: 'tkt_work', title: '执行中工单', status: 'working', repoId: 'web' },
      tkt_done: { id: 'tkt_done', title: '已完成', status: 'merged', repoId: 'web' },
    }, runs: [
      { id: 'run-tkt-1', ticketId: 'tkt_run', status: 'running', goalId: 'G-000001', nodeId: 'confirm-target', exitConfirmed: true },
      { id: 'run-old', ticketId: 'tkt_done', status: 'exited', endedAt: '2026-01-01T00:00:00.000Z' },
    ] },
    'goals.json': { version: 1, next: 2, goals: [
      { id: 'G-000001', objective: '旧目标', state: 'active', workflowRef: { template: 'validation-only', contractRevision: 1 }, activity: [] },
    ], pending: {} },
    'coordination.json': { schemaVersion: 1, plans: [], collaborations: [
      { id: 'C-000001', status: 'active', budget: { reservations: [{ id: 'PT-000001', state: 'reserved', kind: 'worker' }] } },
    ], wakeups: [
      { id: 'WK-000001', collaborationId: 'C-000001', status: 'running' },
      { id: 'WK-000002', collaborationId: 'C-000001', status: 'consumed' },
    ] },
    'roles.json': { schemaVersion: 1, roles: [{ id: 'R-000001' }], instances: [{ id: 'A-000001', runs: [
      { id: 'run-1', status: 'running' },
      { id: 'run-2', status: 'succeeded', outcome: 'success', endedAt: '2026-01-01T00:00:00.000Z' },
    ] }] },
    'workflow/G-000001/state.json': ledger,
    ...(options.files ?? {}),
  }
  for (const [rel, value] of Object.entries(files)) await write(rel, value)
  return { root, write }
}

async function kernelTarget(t) {
  const root = await mkdtemp(join(tmpdir(), 'legacy-handoff-target-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function migratedControl(t, options = {}) {
  const source = await inflightSource(t, options)
  const target = await kernelTarget(t)
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  t.after(() => store.close())
  const control = new KernelControl(store)
  const preview = await previewLegacyState(source.root)
  assert.equal(preview.ok, false)
  const result = await control.migrateLegacy(source.root, { allowInflight: true, handoff: preview.handoff })
  assert.equal(result.ok, true, JSON.stringify(result))
  return { source, target, store, control, preview, result }
}

test('AC-LEGACY-INFLIGHT-HANDOFF-01 preview lists all in-flight items and default migrate stays blocked without writes', async t => {
  const source = await inflightSource(t)
  const preview = await previewLegacyState(source.root)
  assert.equal(preview.ok, false)
  assert.match(preview.snapshotDigest, /^sha256:[0-9a-f]{64}$/)
  assert.equal(preview.handoff.schema, 'legacy-inflight-handoff.v1')
  assert.equal(preview.handoff.sourceRoot, await realpath(source.root))
  assert.equal(preview.handoff.snapshotDigest, preview.snapshotDigest)
  const byType = type => preview.handoff.items.filter(item => item.type === type)
  assert.deepEqual(byType('ticket').map(item => item.id).sort(), ['ticket:tkt_run', 'ticket:tkt_work'])
  assert.deepEqual(byType('reservation').map(item => item.id).sort(),
    ['coordination:C-000001:reservation:PT-000001', 'workflow:G-000001:reservation:program:verify-acs'])
  assert.deepEqual(byType('wakeup').map(item => item.id), ['coordination:C-000001:wakeup:WK-000001'])
  assert.deepEqual(byType('instance-run').map(item => item.id), ['roles:A-000001:run:run-1'])
  for (const item of preview.handoff.items) {
    assert.equal(typeof item.sourcePath, 'string')
    assert.equal(typeof item.originalState, 'string')
    assert.equal(item.snapshotDigest, sha256(legacyCanonicalJson(item.snapshot)))
  }
  assert.equal(preview.handoff.digest, handoffDigestOf(preview.handoff))
  const blockerCodes = preview.blockers.map(blocker => blocker.code)
  for (const code of ['legacy-ticket-inflight', 'legacy-reservation-open', 'legacy-wakeup-open', 'legacy-run-open']) {
    assert.ok(blockerCodes.includes(code), `missing blocker ${code}`)
  }
  const target = await kernelTarget(t)
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  t.after(() => store.close())
  const control = new KernelControl(store)
  await assert.rejects(() => control.migrateLegacy(source.root), error => error.code === 'KERNEL_MIGRATION_BLOCKED' && error.blockers.length > 0)
  await assert.rejects(() => control.migrateLegacy(source.root, { allowInflight: true }),
    isCode('KERNEL_MIGRATION_HANDOFF_MISMATCH'))
  await assert.rejects(() => control.migrateLegacy(source.root, { allowInflight: true, handoff: preview.handoff, bogus: true }),
    isCode('KERNEL_OPTIONS_INVALID'))
  const forged = structuredClone(preview.handoff)
  forged.items[0].originalState = 'merged'
  forged.digest = handoffDigestOf(forged)
  await assert.rejects(() => control.migrateLegacy(source.root, { allowInflight: true, handoff: forged }),
    isCode('KERNEL_MIGRATION_HANDOFF_MISMATCH'))
  const short = structuredClone(preview.handoff)
  short.items = short.items.slice(1)
  short.digest = handoffDigestOf(short)
  await assert.rejects(() => control.migrateLegacy(source.root, { allowInflight: true, handoff: short }),
    isCode('KERNEL_MIGRATION_HANDOFF_MISMATCH'))
  assert.equal(control.migration(), null)
  assert.equal(existsSync(join(target, 'legacy')), false, 'rejected handoff leaves no snapshot behind')
  // Source changed after preview: stale but self-consistent handoff is refused as source changed.
  const stale = await inflightSource(t)
  const stalePreview = await previewLegacyState(stale.root)
  await stale.write('live-state.json', { schemaVersion: 1, cursor: 99, channelCursors: {}, tickets: {
    tkt_run: { id: 'tkt_run', title: '运行中工单', status: 'running' }, tkt_done: { id: 'tkt_done', status: 'merged' } }, runs: [] })
  await assert.rejects(() => control.migrateLegacy(stale.root, { allowInflight: true, handoff: stalePreview.handoff }),
    isCode('KERNEL_MIGRATION_SOURCE_CHANGED'))
  assert.equal(control.migration(), null)
  assert.equal(existsSync(join(target, 'legacy')), false)
})

test('AC-LEGACY-INFLIGHT-HANDOFF-01 explicit handoff migration records and verifies the handoff, blocks rollback and replays idempotently', async t => {
  const { target, store, control, preview, result } = await migratedControl(t)
  assert.equal(result.idempotent, false)
  assert.equal(result.handoffDigest, preview.handoff.digest)
  assert.equal(result.handoffItemCount, preview.handoff.items.length)
  assert.deepEqual(result.handoffCounts, { tickets: 2, reservations: 2, wakeups: 1, 'instance-runs': 1 })
  const manifest = JSON.parse(await readFile(join(target, 'legacy/manifest.json'), 'utf8'))
  assert.equal(manifest.handoff.digest, preview.handoff.digest)
  assert.equal(manifest.handoff.items.length, preview.handoff.items.length)
  const status = control.status()
  assert.equal(status.migration.handoffDigest, preview.handoff.digest)
  assert.equal(status.migration.handoffItemCount, preview.handoff.items.length)
  const verified = await control.verifyMigration()
  assert.equal(verified.ok, true)
  assert.equal(verified.handoffDigest, preview.handoff.digest)
  assert.equal(verified.handoffItemCount, preview.handoff.items.length)
  // Rollback is blocked by handoff facts and preserves the snapshot.
  assert.throws(() => control.rollbackMigration('试图回滚接管'), isCode('KERNEL_ROLLBACK_BLOCKED'))
  assert.equal(control.migration().state, 'completed')
  assert.equal(existsSync(join(target, 'legacy/manifest.json')), true)
  // Same snapshot + same handoff replay is idempotent; a self-consistent but different handoff is refused.
  const replay = await control.migrateLegacy(preview.handoff.sourceRoot, { allowInflight: true, handoff: preview.handoff })
  assert.equal(replay.idempotent, true)
  assert.equal(replay.migrationId, result.migrationId)
  const altered = structuredClone(preview.handoff)
  altered.items[0].snapshot = { ...altered.items[0].snapshot, tampered: true }
  altered.items[0].snapshotDigest = sha256(legacyCanonicalJson(altered.items[0].snapshot))
  altered.digest = handoffDigestOf(altered)
  await assert.rejects(() => control.migrateLegacy(preview.handoff.sourceRoot, { allowInflight: true, handoff: altered }),
    error => error.code === 'KERNEL_MIGRATION_HANDOFF_MISMATCH' || error.code === 'KERNEL_MIGRATION_CONFLICT')
  // Tampering the handoff in the manifest while re-sealing the manifest digest is still caught by verify.
  const manifestPath = join(target, 'legacy/manifest.json')
  const original = await readFile(manifestPath, 'utf8')
  const tampered = JSON.parse(original)
  tampered.handoff.items[0].originalState = 'merged'
  const tamperedText = `${JSON.stringify(tampered, null, 2)}\n`
  await writeFile(manifestPath, tamperedText, { mode: 0o600 })
  const manifestSha = `sha256:${createHash('sha256').update(tamperedText).digest('hex')}`
  store.transaction(q => { q.run('UPDATE kernel_migrations SET manifest_sha256 = ?', manifestSha) })
  await assert.rejects(() => control.verifyMigration(), isCode('KERNEL_MIGRATION_CORRUPT'))
  await writeFile(manifestPath, original, { mode: 0o600 })
  store.transaction(q => { q.run('UPDATE kernel_migrations SET manifest_sha256 = ?', `sha256:${createHash('sha256').update(original).digest('hex')}`) })
  assert.equal((await control.verifyMigration()).ok, true)
})

test('AC-LEGACY-INFLIGHT-HANDOFF-02 runtime freezes in-flight facts as unknown without replay, release or false success', async t => {
  const { source, target, store, control } = await migratedControl(t)
  const sourceBefore = await readFile(join(source.root, 'live-state.json'))
  const first = await control.advanceLegacy({ execute: async () => { throw new Error('must not dispatch') } })
  assert.equal(first.ok, true)
  assert.equal(first.counts.dispatched, 0)
  assert.equal(first.counts.waiting > 0, true)
  const runtime = join(target, 'legacy/runtime/state')
  const live = JSON.parse(await readFile(join(runtime, 'live-state.json'), 'utf8'))
  assert.equal(live.tickets.tkt_run.status, 'unknown')
  assert.equal(live.tickets.tkt_work.status, 'unknown')
  assert.equal(live.tickets.tkt_done.status, 'merged')
  assert.equal(live.runs.find(run => run.id === 'run-tkt-1').status, 'running', 'exit-confirmed ticket run is not overwritten')
  assert.equal(live.runs.some(run => run.id.startsWith('run-') && run.id !== 'run-tkt-1' && run.id !== 'run-old'), false,
    'no replacement runs created')
  const ledger = JSON.parse(await readFile(join(runtime, 'workflow/G-000001/state.json'), 'utf8'))
  assert.equal(ledger.status, 'waiting')
  const node = ledger.nodes.find(entry => entry.id === 'confirm-target')
  assert.equal(node.status, 'waiting-external')
  assert.equal(node.lastError.reasonI18n.code, 'workflow.handoff-unknown')
  const reservation = ledger.budget.reservations.find(entry => entry.id === 'program:verify-acs')
  assert.equal(reservation.state, 'unknown')
  assert.equal(reservation.handoffId !== undefined || reservation.unknownReason !== undefined, true)
  const verifyNode = ledger.nodes.find(entry => entry.id === 'verify-acs')
  assert.equal(verifyNode.status, 'waiting-external')
  assert.equal(ledger.budget.agentRuns >= 1, true, 'budget usage remains accounted')
  const coordination = JSON.parse(await readFile(join(runtime, 'coordination.json'), 'utf8'))
  assert.equal(coordination.collaborations[0].budget.reservations[0].state, 'unknown')
  assert.equal(coordination.wakeups.find(entry => entry.id === 'WK-000001').status, 'unknown')
  assert.equal(coordination.wakeups.find(entry => entry.id === 'WK-000002').status, 'consumed')
  const roles = JSON.parse(await readFile(join(runtime, 'roles.json'), 'utf8'))
  assert.equal(roles.instances[0].runs.find(run => run.id === 'run-1').status, 'unknown')
  assert.equal(roles.instances[0].runs.find(run => run.id === 'run-1').endedAt, undefined)
  assert.equal(roles.instances[0].runs.find(run => run.id === 'run-2').status, 'succeeded')
  assert.deepEqual(await readFile(join(source.root, 'live-state.json')), sourceBefore)
  // Repeated advance is idempotent and never dispatches or releases the frozen occupancy.
  const snapshot = async () => JSON.stringify(Object.fromEntries(await Promise.all(
    ['live-state.json', 'workflow/G-000001/state.json', 'coordination.json', 'roles.json']
      .map(async rel => [rel, await readFile(join(runtime, rel), 'utf8')]))))
  const stable = await snapshot()
  const second = await control.advanceLegacy({ execute: async () => { throw new Error('must not dispatch') } })
  assert.equal(second.ok, true)
  assert.equal(second.counts.dispatched, 0)
  assert.equal(second.counts.waiting > 0, true)
  assert.equal(await snapshot(), stable)
  // Restart: close and reopen store, runtime and frozen facts stay identical.
  await assert.rejects(() => openKernelStore({ root: target, mode: 'independent' }), isCode('KERNEL_BUSY'))
  store.close()
  const store2 = await openKernelStore({ root: target, mode: 'independent' })
  t.after(() => store2.close())
  const control2 = new KernelControl(store2)
  const afterRestart = await control2.advanceLegacy({ execute: async () => { throw new Error('must not dispatch') } })
  assert.equal(afterRestart.ok, true)
  assert.equal(afterRestart.counts.dispatched, 0)
  assert.equal(await snapshot(), stable)
  // Late trusted confirmation recovers the ticket through the existing settlement path.
  const settled = await control2.settleLegacyTicket('tkt_work', { status: 'succeeded', report: '迟到确认：已完成' })
  assert.equal(settled.ok, true)
  const liveAfter = JSON.parse(await readFile(join(runtime, 'live-state.json'), 'utf8'))
  assert.equal(liveAfter.tickets.tkt_work.status, 'succeeded')
  const again = await control2.settleLegacyTicket('tkt_work', { status: 'succeeded', report: '迟到确认：已完成' })
  assert.equal(again.unchanged, true)
  await assert.rejects(() => control2.settleLegacyTicket('tkt_work', { status: 'failed', error: '冲突' }),
    isCode('KERNEL_LEGACY_TICKET_CONFLICT'))
})

test('AC-LEGACY-INFLIGHT-HANDOFF-02 CLI refuses default in-flight migration and accepts an explicit verified handoff', async t => {
  const source = await inflightSource(t)
  const target = await kernelTarget(t)
  const preview = await previewLegacyState(source.root)
  const rejected = spawnSync(process.execPath, [cli, target, 'migrate-legacy', source.root], { encoding: 'utf8', cwd: dirname(cli) })
  assert.notEqual(rejected.status, 0)
  assert.equal(JSON.parse(rejected.stdout).ok, false)
  assert.equal(existsSync(join(target, 'legacy')), false)
  const manifestFile = await mkdtemp(join(tmpdir(), 'legacy-handoff-manifest-'))
  t.after(() => rm(manifestFile, { recursive: true, force: true }))
  const handoffPath = join(manifestFile, 'handoff.json')
  await writeFile(handoffPath, JSON.stringify(preview.handoff), { mode: 0o600 })
  const accepted = spawnSync(process.execPath, [cli, target, 'migrate-legacy', source.root, '--allow-inflight', handoffPath],
    { encoding: 'utf8', cwd: dirname(cli) })
  assert.equal(accepted.status, 0, `${accepted.stdout}\n${accepted.stderr}`)
  const output = JSON.parse(accepted.stdout)
  assert.equal(output.ok, true)
  assert.equal(output.handoffDigest, preview.handoff.digest)
  assert.equal(output.handoffItemCount, preview.handoff.items.length)
  const verified = spawnSync(process.execPath, [cli, target, 'verify-migration'], { encoding: 'utf8', cwd: dirname(cli) })
  assert.equal(verified.status, 0, `${verified.stdout}\n${verified.stderr}`)
  assert.match(verified.stdout, new RegExp(preview.handoff.digest))
  const rolled = spawnSync(process.execPath, [cli, target, 'rollback-migration', 'r'], { encoding: 'utf8', cwd: dirname(cli) })
  assert.notEqual(rolled.status, 0)
  assert.match(`${rolled.stdout}\n${rolled.stderr}`, /KERNEL_ROLLBACK_BLOCKED/)
})

async function cleanSource(t) {
  const source = await inflightSource(t)
  await source.write('live-state.json', { schemaVersion: 1, cursor: 1, channelCursors: {}, tickets: {
    tkt_done: { id: 'tkt_done', title: '已完成', status: 'merged', repoId: 'web' },
  }, runs: [{ id: 'run-old', ticketId: 'tkt_done', status: 'exited', endedAt: '2026-01-01T00:00:00.000Z' }] })
  await source.write('coordination.json', { schemaVersion: 1, plans: [], collaborations: [], wakeups: [] })
  await source.write('roles.json', { schemaVersion: 1, roles: [{ id: 'R-000001' }], instances: [] })
  const ledgerPath = join(source.root, 'workflow/G-000001/state.json')
  const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
  ledger.status = 'completed'
  ledger.budget.reservations = []
  ledger.nodes = ledger.nodes.map(node => ({ ...node, status: 'succeeded' }))
  await source.write('workflow/G-000001/state.json', ledger)
  return source
}

test('AC-LEGACY-INFLIGHT-HANDOFF-01 strict manifest validation rejects extra fields and empty handoff does not block rollback', async t => {
  const source = await inflightSource(t)
  const preview = await previewLegacyState(source.root)
  const target = await kernelTarget(t)
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  t.after(() => store.close())
  const control = new KernelControl(store)
  const withExtraTop = { ...preview.handoff, extra: true }
  await assert.rejects(() => control.migrateLegacy(source.root, { allowInflight: true, handoff: withExtraTop }),
    isCode('KERNEL_MIGRATION_HANDOFF_MISMATCH'))
  const withExtraItem = structuredClone(preview.handoff)
  withExtraItem.items[0].extra = true
  await assert.rejects(() => control.migrateLegacy(source.root, { allowInflight: true, handoff: withExtraItem }),
    isCode('KERNEL_MIGRATION_HANDOFF_MISMATCH'))
  await assert.rejects(() => control.migrateLegacy(source.root, { handoff: preview.handoff }),
    isCode('KERNEL_OPTIONS_INVALID'))
  assert.equal(control.migration(), null)
  assert.equal(existsSync(join(target, 'legacy')), false)

  const clean = await cleanSource(t)
  const cleanPreview = await previewLegacyState(clean.root)
  assert.equal(cleanPreview.ok, true)
  assert.equal(cleanPreview.handoff.items.length, 0)
  const cleanTarget = await kernelTarget(t)
  const cleanStore = await openKernelStore({ root: cleanTarget, mode: 'independent', initialize: true })
  t.after(() => cleanStore.close())
  const cleanControl = new KernelControl(cleanStore)
  const migrated = await cleanControl.migrateLegacy(clean.root, { allowInflight: true, handoff: cleanPreview.handoff })
  assert.equal(migrated.ok, true)
  assert.equal(migrated.handoffItemCount, 0)
  assert.equal((await cleanControl.verifyMigration()).ok, true)
  const rolled = cleanControl.rollbackMigration('空接管清单不应阻止回滚')
  assert.equal(rolled.state, 'rolled_back')
  assert.equal(cleanControl.migration().state, 'rolled_back')
})

test('AC-LEGACY-INFLIGHT-HANDOFF-02 marker loss recovers untouched seed but refuses to discard reconciled runtime facts', async t => {
  const { target, store, control } = await migratedControl(t)
  const markerPath = join(target, 'legacy/runtime/runtime.json')
  await control.advanceLegacy({ execute: async () => { throw new Error('must not dispatch') } })
  await rm(markerPath)
  const recovered = await control.advanceLegacy({ execute: async () => { throw new Error('must not dispatch') } })
  assert.equal(recovered.ok, true)
  assert.equal(existsSync(markerPath), true)
  const runtimeLive = join(target, 'legacy/runtime/state/live-state.json')
  assert.equal(JSON.parse(await readFile(runtimeLive, 'utf8')).tickets.tkt_run.status, 'unknown', 'untouched seed stays frozen')
  const settled = await control.settleLegacyTicket('tkt_run', { status: 'succeeded', report: '已核对完成' })
  assert.equal(settled.ok, true)
  await rm(markerPath)
  await assert.rejects(() => control.advanceLegacy({ execute: async () => { throw new Error('must not dispatch') } }),
    isCode('KERNEL_LEGACY_RUNTIME_CORRUPT'))
  assert.equal(JSON.parse(await readFile(runtimeLive, 'utf8')).tickets.tkt_run.status, 'succeeded',
    'reconciled ticket fact must survive marker loss refusal')
})

test('AC-LEGACY-INFLIGHT-HANDOFF-02 reconcile-handoff recovers wakeup, instance run, reservations and tickets with idempotency and conflicts', async t => {
  const { target, store, control } = await migratedControl(t)
  await control.advanceLegacy({ execute: async () => { throw new Error('must not dispatch') } })
  const runtime = join(target, 'legacy/runtime/state')
  const actor = 'operator:alice'
  const reconcile = input => control.reconcileHandoff(input)
  // Validation before any change.
  await assert.rejects(() => reconcile({ itemId: 'coordination:C-000001:wakeup:WK-000009', outcome: 'done',
    actor, reason: 'x', requestId: 'req-unknown' }), isCode('KERNEL_LEGACY_HANDOFF_UNKNOWN'))
  await assert.rejects(() => reconcile({ itemId: 'coordination:C-000001:wakeup:WK-000001', outcome: 'done',
    actor, reason: '', requestId: 'req-empty' }), isCode('KERNEL_LEGACY_HANDOFF_INVALID'))
  await assert.rejects(() => reconcile({ itemId: 'coordination:C-000001:wakeup:WK-000001', outcome: 'bogus',
    actor, reason: 'x', requestId: 'req-bogus' }), isCode('KERNEL_LEGACY_HANDOFF_INVALID'))
  // Wakeup.
  const wake = await reconcile({ itemId: 'coordination:C-000001:wakeup:WK-000001', outcome: 'done',
    actor, reason: '人工核对：协调者已结束', requestId: 'req-handoff-wake-1' })
  assert.equal(wake.ok, true)
  assert.equal(wake.unchanged, false)
  let coordination = JSON.parse(await readFile(join(runtime, 'coordination.json'), 'utf8'))
  assert.equal(coordination.wakeups.find(w => w.id === 'WK-000001').status, 'done')
  assert.equal(coordination.wakeups.find(w => w.id === 'WK-000001').handoff, undefined)
  const wakeReplay = await reconcile({ itemId: 'coordination:C-000001:wakeup:WK-000001', outcome: 'done',
    actor, reason: '人工核对：协调者已结束', requestId: 'req-handoff-wake-1' })
  assert.equal(wakeReplay.unchanged, true)
  await assert.rejects(() => reconcile({ itemId: 'coordination:C-000001:wakeup:WK-000001', outcome: 'cancelled',
    actor, reason: '人工核对：协调者已结束', requestId: 'req-handoff-wake-1' }), isCode('KERNEL_LEGACY_HANDOFF_CONFLICT'))
  await assert.rejects(() => reconcile({ itemId: 'coordination:C-000001:wakeup:WK-000001', outcome: 'done',
    actor, reason: '人工核对：协调者已结束', requestId: 'req-handoff-wake-2' }), isCode('KERNEL_LEGACY_HANDOFF_CONFLICT'))
  // Instance run: explicit failure is recorded as failure, never faked success.
  const runResult = await reconcile({ itemId: 'roles:A-000001:run:run-1', outcome: 'failed',
    actor, reason: '人工核对：运行明确失败', requestId: 'req-handoff-run-1' })
  assert.equal(runResult.ok, true)
  const roles = JSON.parse(await readFile(join(runtime, 'roles.json'), 'utf8'))
  const run = roles.instances[0].runs.find(entry => entry.id === 'run-1')
  assert.equal(run.status, 'failed')
  assert.equal(run.outcome, 'failure')
  assert.equal(typeof run.endedAt, 'string')
  assert.equal(run.handoff, undefined)
  // Coordination reservation.
  const coordRes = await reconcile({ itemId: 'coordination:C-000001:reservation:PT-000001', outcome: 'consumed',
    actor, reason: '人工核对：成员运行已消耗', requestId: 'req-handoff-cres-1' })
  assert.equal(coordRes.ok, true)
  coordination = JSON.parse(await readFile(join(runtime, 'coordination.json'), 'utf8'))
  assert.equal(coordination.collaborations[0].budget.reservations[0].state, 'consumed')
  assert.equal(coordination.collaborations[0].budget.reservations[0].handoff, undefined)
  // Workflow reservation keeps the ledger blocked while its bound ticket is still frozen.
  const ledgerPath = join(runtime, 'workflow/G-000001/state.json')
  const wfRes = await reconcile({ itemId: 'workflow:G-000001:reservation:program:verify-acs', outcome: 'released',
    actor, reason: '人工核对：程序活动未发生', requestId: 'req-handoff-wres-1' })
  assert.equal(wfRes.ok, true)
  let ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
  assert.equal(ledger.status, 'waiting')
  assert.equal(ledger.budget.reservations.find(r => r.id === 'program:verify-acs').state, 'released')
  assert.equal(ledger.budget.reservations.find(r => r.id === 'program:verify-acs').handoff, undefined)
  const verifyNode = ledger.nodes.find(n => n.id === 'verify-acs')
  assert.equal(verifyNode.status, 'pending')
  assert.equal(verifyNode.handoffUnknown, undefined)
  const ticketNode = ledger.nodes.find(n => n.id === 'confirm-target')
  assert.equal(ticketNode.handoffUnknown !== undefined, true, 'still frozen ticket keeps node unknown')
  // Ticket reconciliation unblocks the ledger; advance reconciles the ticket outcome without replaying.
  const ticketRes = await reconcile({ itemId: 'ticket:tkt_run', outcome: 'succeeded', report: '人工核对：已完成',
    actor, reason: '人工核对：旧执行器已完成', requestId: 'req-handoff-ticket-1' })
  assert.equal(ticketRes.ok, true)
  ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
  assert.equal(ledger.status, 'active')
  assert.equal(ledger.handoff, undefined)
  assert.equal(ledger.nodes.find(n => n.id === 'confirm-target').handoffUnknown, undefined)
  const live = JSON.parse(await readFile(join(runtime, 'live-state.json'), 'utf8'))
  assert.equal(live.tickets.tkt_run.status, 'succeeded')
  assert.equal(live.tickets.tkt_run.handoff, undefined)
  assert.equal(live.tickets.tkt_work.status, 'unknown', 'unrelated frozen ticket stays unknown')
  const advanced = await control.advanceLegacy({ execute: async () => { throw new Error('must not dispatch') } })
  assert.equal(advanced.ok, true)
  ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
  assert.equal(ledger.nodes.find(n => n.id === 'confirm-target').status, 'succeeded')
  assert.notEqual(ledger.reasonI18n?.code, 'workflow.handoff-unknown')
})

test('AC-LEGACY-INFLIGHT-HANDOFF-02 existing settle/unblock path resumes ledger after all frozen items are reconciled', async t => {
  const { store, control } = await migratedControl(t)
  await control.advanceLegacy({ execute: async () => { throw new Error('must not dispatch') } })
  await control.settleLegacyTicket('tkt_run', { status: 'succeeded', report: '迟到确认：完成' })
  const pending = await control.advanceLegacy({ execute: async () => { throw new Error('must not dispatch') } })
  assert.equal(pending.goals.find(g => g.goalId === 'G-000001').status, 'waiting',
    'frozen workflow reservation still blocks the ledger')
  await control.reconcileHandoff({ itemId: 'workflow:G-000001:reservation:program:verify-acs', outcome: 'released',
    actor: 'operator:bob', reason: '人工核对：程序活动未发生', requestId: 'req-handoff-wres-2' })
  const resumed = await control.advanceLegacy({ execute: async () => { throw new Error('must not dispatch') } })
  const goalResult = resumed.goals.find(g => g.goalId === 'G-000001')
  assert.notEqual(goalResult.status, 'waiting')
  const ledger = JSON.parse(await readFile(join(store.root, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
  assert.equal(ledger.nodes.find(n => n.id === 'confirm-target').status, 'succeeded')
})

test('AC-LEGACY-INFLIGHT-HANDOFF-02 workflow attempt reservation reconcile releases share and returns node to pending', async t => {
  const source = await inflightSource(t)
  const ledgerPath = join(source.root, 'workflow/G-000001/state.json')
  const ledgerDoc = JSON.parse(await readFile(ledgerPath, 'utf8'))
  ledgerDoc.budget.agentRuns = 2
  ledgerDoc.budget.tokens = 13
  ledgerDoc.budget.reservations.push({ id: 'attempt-verify', kind: 'worker', nodeId: 'verify-acs', state: 'reserved', tokens: 3 })
  ledgerDoc.nodes.find(n => n.id === 'verify-acs').status = 'running'
  await writeFile(ledgerPath, `${JSON.stringify(ledgerDoc, null, 2)}\n`, { mode: 0o600 })
  const target = await kernelTarget(t)
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  t.after(() => store.close())
  const control = new KernelControl(store)
  const preview = await previewLegacyState(source.root)
  assert.equal(preview.handoff.items.some(item => item.id === 'workflow:G-000001:reservation:attempt-verify'), true)
  await control.migrateLegacy(source.root, { allowInflight: true, handoff: preview.handoff })
  await control.advanceLegacy({ execute: async () => { throw new Error('must not dispatch') } })
  const runtimeLedger = join(target, 'legacy/runtime/state/workflow/G-000001/state.json')
  let ledger = JSON.parse(await readFile(runtimeLedger, 'utf8'))
  assert.equal(ledger.nodes.find(n => n.id === 'verify-acs').handoffUnknown, true)
  const res = await control.reconcileHandoff({ itemId: 'workflow:G-000001:reservation:attempt-verify',
    outcome: 'released', actor: 'operator:carol', reason: '人工核对：尝试未启动', requestId: 'req-handoff-attempt-1' })
  assert.equal(res.ok, true)
  ledger = JSON.parse(await readFile(runtimeLedger, 'utf8'))
  assert.equal(ledger.budget.reservations.find(r => r.id === 'attempt-verify').state, 'released')
  assert.equal(ledger.budget.reservations.find(r => r.id === 'attempt-verify').handoff, undefined)
  assert.equal(ledger.nodes.find(n => n.id === 'verify-acs').status, 'waiting-external',
    'still-frozen program reservation keeps the same node parked')
  const res2 = await control.reconcileHandoff({ itemId: 'workflow:G-000001:reservation:program:verify-acs',
    outcome: 'released', actor: 'operator:carol', reason: '人工核对：程序活动未发生', requestId: 'req-handoff-attempt-2' })
  assert.equal(res2.ok, true)
  ledger = JSON.parse(await readFile(runtimeLedger, 'utf8'))
  assert.equal(ledger.nodes.find(n => n.id === 'verify-acs').status, 'pending')
  assert.equal(ledger.nodes.find(n => n.id === 'verify-acs').handoffUnknown, undefined)
  assert.equal(ledger.budget.agentRuns, 1)
  assert.equal(ledger.budget.tokens, 10)
  assert.equal(ledger.status, 'waiting', 'frozen ticket still keeps the ledger waiting')
})

test('AC-LEGACY-INFLIGHT-HANDOFF-02 CLI reconcile-handoff recovers a frozen wakeup', async t => {
  const { source, target, store, control, preview } = await migratedControl(t)
  await control.advanceLegacy({ execute: async () => { throw new Error('must not dispatch') } })
  const dir = await mkdtemp(join(tmpdir(), 'legacy-handoff-reconcile-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const inputPath = join(dir, 'reconcile.json')
  await writeFile(inputPath, JSON.stringify({ itemId: 'coordination:C-000001:wakeup:WK-000001', outcome: 'done',
    actor: 'operator:cli', reason: '人工核对：协调者已完成', requestId: 'req-cli-handoff-1' }), { mode: 0o600 })
  assert.equal(store.metadata().mode, 'independent')
  store.close()
  const result = spawnSync(process.execPath, [cli, target, 'reconcile-handoff', inputPath],
    { encoding: 'utf8', cwd: dirname(cli) })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  const output = JSON.parse(result.stdout)
  assert.equal(output.ok, true)
  assert.equal(output.type, 'wakeup')
  const coordination = JSON.parse(await readFile(join(target, 'legacy/runtime/state/coordination.json'), 'utf8'))
  assert.equal(coordination.wakeups.find(w => w.id === 'WK-000001').status, 'done')
  assert.equal(preview.handoff.digest.length > 0, true)
  assert.equal(source.root.length > 0, true)
})
