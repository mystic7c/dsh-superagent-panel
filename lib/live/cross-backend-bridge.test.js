import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BRIDGE_SCHEMA_VERSION, BRIDGE_FILE_NAME, CrossBackendBridge, buildTaskPackage, validateTaskPackage,
  taskPackageDigest, permissionSubset, checkToolPolicy, assertToolPolicy, backendCapabilities, verifyOriginBinding,
  exchangeEvidence, checkHandoffAcceptance, defaultHandoffBridge,
} from './cross-backend-bridge.js'
import { CoordinationStore } from './coordination.js'
import { HandoffPackageStore, buildHandoffPackage } from './handoff-package.js'
import { emptyWorkflowState, reserveAttemptInState, settleAttemptInState } from './workflow-store.js'
import { poolStatus } from './concurrency.js'

const actor = { kind: 'local-operator', id: 'local-operator' }

function packageInput(overrides = {}) {
  return {
    packageId: 'pkg-1', goalId: 'G-1', planId: 'P-1', planRevision: 2,
    taskId: 'T-1', taskVersion: 1, instructionsEffective: '实现跨后端桥',
    permissions: { allowTools: ['read', 'edit'], denyTools: ['deploy'], writeRoots: ['ebs'], network: 'none' },
    toolConstraints: { requiredTools: ['read'], enforcement: 'enforced' },
    budget: { limitTokens: 1000, usedTokens: 100, reservedTokens: 200, reservationId: 'res-1' },
    evidenceRefs: ['gate:1'],
    sender: { instanceId: 'A-1', backend: 'dsh', botId: 'bot-1', runId: 'R-1', roleId: 'role-1', roleVersion: 1 },
    target: { goalId: 'G-1', collaborationId: 'C-1', planId: 'P-1', planRevision: 2, contractRevision: 1, target: 'tgt-1' },
    ...overrides,
  }
}

test('AC-CROSS-BACKEND-BRIDGE-01 任务包结构在 DSH 与 CLI 后端一致，缺字段/未知权限键/摘要不符默认拒绝', () => {
  const dsh = buildTaskPackage(packageInput())
  const codex = buildTaskPackage(packageInput({ packageId: 'pkg-2', sender: { instanceId: 'A-2', backend: 'codex', botId: 'bot-2', runId: 'R-2', roleId: 'role-1', roleVersion: 1 } }))
  assert.equal(dsh.schemaVersion, BRIDGE_SCHEMA_VERSION)
  assert.deepEqual(Object.keys(dsh.permissions).sort(), ['allowTools', 'denyTools', 'network', 'writeRoots'])
  assert.equal(validateTaskPackage(dsh).ok, true)
  assert.equal(validateTaskPackage(codex).ok, true)
  assert.equal(dsh.digest, taskPackageDigest(dsh))
  const missing = { ...dsh }; delete missing.instructionsEffective
  assert.equal(validateTaskPackage(missing).ok, false)
  assert.ok(validateTaskPackage(missing).errors.some(e => e.field === 'instructionsEffective'))
  const unknownPerm = { ...dsh, permissions: { ...dsh.permissions, admin: true } }
  unknownPerm.digest = taskPackageDigest(unknownPerm)
  const unknownVerdict = validateTaskPackage(unknownPerm)
  assert.equal(unknownVerdict.ok, false)
  assert.ok(unknownVerdict.errors.some(e => e.field === 'permissions.admin'))
  const tampered = { ...dsh, instructionsEffective: '扩大权限' }
  assert.equal(validateTaskPackage(tampered).ok, false)
  assert.ok(validateTaskPackage(tampered).errors.some(e => e.code === 'digest-mismatch'))
  // unknown permission key inside build is rejected too
  assert.throws(() => buildTaskPackage(packageInput({ permissions: { ...dsh.permissions, extra: 1 } })), e => e.httpStatus === 400)
  assert.throws(() => buildTaskPackage(packageInput({ schemaVersion: 2 })), e => e.httpStatus === 400)
})

test('AC-CROSS-BACKEND-BRIDGE-01 复核反例：缺少或非法 digest 的任务包默认拒绝且不落账', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-digest-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const built = buildTaskPackage(packageInput())
  // 逐个删除 schemaVersion=1 必填字段都必须拒绝，不允许任何字段被跳过
  for (const field of ['schemaVersion', 'packageId', 'goalId', 'planId', 'planRevision', 'taskId', 'taskVersion',
    'instructionsEffective', 'permissions', 'toolConstraints', 'budget', 'evidenceRefs', 'sender', 'target', 'digest']) {
    const missing = { ...built }
    delete missing[field]
    const verdict = validateTaskPackage(missing)
    assert.equal(verdict.ok, false, `缺少 ${field} 必须拒绝`)
    if (field !== 'schemaVersion') {
      assert.ok(verdict.errors.some(error => error.field === field && error.code === 'missing-field'),
        `缺少 ${field} 必须报 missing-field`)
    }
  }
  for (const digest of [null, '', '   ', 123]) {
    const invalid = { ...built, digest }
    const verdict = validateTaskPackage(invalid)
    assert.equal(verdict.ok, false)
    assert.ok(verdict.errors.some(error => error.field === 'digest'))
  }
  const noDigest = { ...built }
  delete noDigest.digest
  assert.equal(validateTaskPackage(noDigest).errors.some(error => error.field === 'digest' && error.code === 'missing-field'), true)
  assert.equal(buildTaskPackage(packageInput({ digest: undefined })).digest, taskPackageDigest(built))

  // 生产入口：交换证据与记录尝试都不能接受缺 digest 的任务包
  const store = new CoordinationStore({ stateDir: join(dir, 'coord') })
  await store.load()
  const created = await store.createCollaboration({ goalId: 'G-1', title: '摘要校验', coordinatorInstanceId: 'A-9' })
  const collabId = created.id ?? created.collaboration?.id ?? store.listViews()[0].id
  const authoritative = { instanceId: 'A-1', backend: 'dsh', botId: 'bot-1', runId: 'R-1', roleId: 'role-1', roleVersion: 1 }
  store.bridgeAuthority = async () => authoritative
  const bound = buildTaskPackage(packageInput({ target: { ...packageInput().target, collaborationId: collabId } }))
  const boundNoDigest = { ...bound }
  delete boundNoDigest.digest
  await assert.rejects(() => exchangeEvidence({ store, collabId, actor, authoritative, input: {
    kind: 'note', body: '缺摘要证据', clientId: 'ev-no-digest', taskPackage: boundNoDigest,
  } }), e => e.httpStatus === 409 && e.i18n?.code === 'bridge.invalid-package' && e.i18n.values.field === 'digest')
  assert.equal(store.allState().messages.some(message => message.clientId === 'ev-no-digest'), false)

  const bridge = new CrossBackendBridge({ stateDir: join(dir, 'bridge') })
  await bridge.load()
  await assert.rejects(() => bridge.recordAttempt({ attemptId: 'att-no-digest', requestKey: 'req-no-digest', taskPackage: boundNoDigest }),
    e => e.httpStatus === 409 && e.i18n?.code === 'bridge.invalid-package' && e.i18n.values.field === 'digest')
  assert.equal(bridge.getAttempt('att-no-digest'), null)
})

test('AC-CROSS-BACKEND-BRIDGE-01 权限子集与目标/版本核对，越权或跨目标拒绝', () => {
  const parent = { allowTools: ['read', 'edit'], denyTools: ['deploy'], writeRoots: ['ebs/a'], network: 'restricted' }
  assert.equal(permissionSubset({ allowTools: ['read'], denyTools: ['deploy', 'push'], writeRoots: ['ebs/a/b'], network: 'none' }, parent).ok, true)
  assert.equal(permissionSubset({ allowTools: ['read', 'write'], denyTools: ['deploy'], writeRoots: ['ebs/a'], network: 'none' }, parent).field, 'allowTools')
  assert.equal(permissionSubset({ allowTools: ['read'], denyTools: [], writeRoots: ['ebs/a'], network: 'none' }, parent).field, 'denyTools')
  assert.equal(permissionSubset({ allowTools: ['read'], denyTools: ['deploy'], writeRoots: ['other'], network: 'none' }, parent).field, 'writeRoots')
  assert.equal(permissionSubset({ allowTools: ['read'], denyTools: ['deploy'], writeRoots: ['ebs/a'], network: 'full' }, parent).field, 'network')
})

test('AC-CROSS-BACKEND-BRIDGE-01 来源绑定权威记录，伪造 sender/backend 403，跨目标 403，过期修订 409', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-origin-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const authoritative = { instanceId: 'A-1', backend: 'dsh', botId: 'bot-1', runId: 'R-1', roleId: 'role-1', roleVersion: 1 }
  const dsh = buildTaskPackage(packageInput())
  assert.equal(verifyOriginBinding({ sender: dsh.sender, backend: 'dsh', authoritative }).backend, 'dsh')
  assert.throws(() => verifyOriginBinding({ sender: { ...dsh.sender, backend: 'codex' }, backend: 'codex', authoritative }),
    e => e.httpStatus === 403 && e.i18n?.code === 'bridge.refused.forged-origin')
  assert.throws(() => verifyOriginBinding({ sender: dsh.sender, backend: 'codex', authoritative }),
    e => e.httpStatus === 403 && e.i18n?.code === 'bridge.refused.forged-origin')

  const store = new CoordinationStore({ stateDir: join(dir, 'coord') })
  await store.load()
  const created = await store.createCollaboration({ goalId: 'G-1', title: '跨后端桥', coordinatorInstanceId: 'A-9' })
  const collabId = created.id ?? created.collaboration?.id ?? store.listViews()[0].id
  const collab = store.collaborationView(collabId)
  const bound = buildTaskPackage(packageInput({ target: { ...packageInput().target, collaborationId: collabId } }))
  store.bridgeAuthority = async () => authoritative
  const current = { goalId: 'G-1', collaborationId: collabId, planId: collab.currentPlanId ?? null, planRevision: collab.currentPlanRevision ?? 0, target: '' }
  const ok = await exchangeEvidence({ store, collabId, actor, current, authoritative, input: {
    kind: 'note', body: '证据一', evidenceRefs: ['gate:1'], clientId: 'ev-1', taskPackage: bound,
  } })
  assert.equal(ok.fromInstanceId, 'A-1')
  assert.equal(ok.origin.backend, 'dsh')
  assert.equal(ok.origin.runId, 'R-1')
  assert.equal(ok.origin.instanceId, 'A-1')
  assert.equal(ok.origin.roleVersion, 1)
  assert.equal(ok.senderVersion.planRevision, 2)
  assert.equal(ok.packageRef.packageId, 'pkg-1')
  // same clientId + same payload replays, different payload 409
  const replay = await exchangeEvidence({ store, collabId, actor, current, authoritative, input: {
    kind: 'note', body: '证据一', evidenceRefs: ['gate:1'], clientId: 'ev-1', taskPackage: bound,
  } })
  assert.equal(replay.id, ok.id)
  await assert.rejects(() => exchangeEvidence({ store, collabId, actor, current, authoritative, input: {
    kind: 'note', body: '伪造重放', evidenceRefs: ['gate:1'], clientId: 'ev-1', taskPackage: bound,
  } }), e => e.httpStatus === 409)

  // forged sender / forged backend
  const forgedSender = buildTaskPackage(packageInput({ sender: { ...bound.sender, backend: 'codex', instanceId: 'A-2' } }))
  await assert.rejects(() => exchangeEvidence({ store, collabId, actor, current, authoritative, input: {
    kind: 'note', body: '伪造身份', evidenceRefs: ['gate:2'], clientId: 'ev-2', taskPackage: forgedSender,
  } }), e => e.httpStatus === 403 && e.i18n?.code === 'bridge.refused.forged-origin')
  await assert.rejects(() => exchangeEvidence({ store, collabId, actor, current, authoritative, input: {
    kind: 'note', body: '伪造来源', evidenceRefs: ['gate:2'], clientId: 'ev-3', origin: { backend: 'codex' }, taskPackage: bound,
  } }), e => e.httpStatus === 403 && e.i18n?.code === 'bridge.refused.forged-origin')

  // cross-goal and stale plan revision
  const crossGoal = buildTaskPackage(packageInput({ goalId: 'G-2', packageId: 'pkg-x', target: { ...bound.target, goalId: 'G-2' } }))
  await assert.rejects(() => exchangeEvidence({ store, collabId, actor, current, authoritative, input: {
    kind: 'note', body: '跨目标', evidenceRefs: ['gate:3'], clientId: 'ev-4', taskPackage: crossGoal,
  } }), e => e.httpStatus === 403 && e.i18n?.code === 'bridge.refused.cross-goal')
  const stale = buildTaskPackage(packageInput({ packageId: 'pkg-s', planRevision: 9,
    target: { ...bound.target, planRevision: 9 } }))
  await assert.rejects(() => exchangeEvidence({ store, collabId, actor, current: { ...current, planRevision: 3 }, authoritative, input: {
    kind: 'note', body: '过期修订', evidenceRefs: ['gate:4'], clientId: 'ev-5', taskPackage: stale,
  } }), e => e.httpStatus === 409 && e.i18n?.code === 'bridge.refused.stale-version')
})

test('AC-CROSS-BACKEND-BRIDGE-02 工具缺失前置拒单，无约束/降级需显式，不静默扩大权限', () => {
  const pkg = buildTaskPackage(packageInput({ toolConstraints: { requiredTools: ['read', 'deploy_tool'], enforcement: 'enforced' } }))
  const cliCaps = backendCapabilities('codex')
  assert.equal(cliCaps.canEnforceToolList, false)
  const missing = checkToolPolicy(pkg, backendCapabilities('dsh'))
  assert.equal(missing.decision, 'tool_missing')
  assert.deepEqual(missing.missingTools, ['deploy_tool'])
  assert.throws(() => assertToolPolicy(pkg, backendCapabilities('dsh')),
    e => e.httpStatus === 409 && e.i18n?.code === 'bridge.tool.missing' && e.i18n.values.tool === 'deploy_tool')

  const constrained = buildTaskPackage(packageInput({ packageId: 'pkg-c', toolConstraints: { requiredTools: ['read'], enforcement: 'enforced' } }))
  const unenforced = checkToolPolicy(constrained, cliCaps)
  assert.equal(unenforced.decision, 'downgrade_required')
  assert.throws(() => assertToolPolicy(constrained, cliCaps),
    e => e.httpStatus === 409 && e.i18n?.code === 'bridge.tool.downgrade-confirm')

  const explicit = buildTaskPackage(packageInput({ packageId: 'pkg-u',
    permissions: { allowTools: [], denyTools: [], writeRoots: [], network: 'none' },
    toolConstraints: { requiredTools: ['read'], enforcement: 'unconstrained' } }))
  const verdict = checkToolPolicy(explicit, cliCaps)
  assert.equal(verdict.decision, 'constraint_unenforced')
  assert.equal(verdict.ok, true)
  assert.equal(checkToolPolicy(buildTaskPackage(packageInput({ packageId: 'pkg-ok', permissions: { allowTools: [], denyTools: [], writeRoots: [], network: 'none' }, toolConstraints: { requiredTools: ['read'], enforcement: 'enforced' } })), backendCapabilities('dsh')).decision, 'allow')
})

test('AC-CROSS-BACKEND-BRIDGE-02 取消/未知退出占位不重放，显式核对释放，重启与半写恢复', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-exit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bridge = new CrossBackendBridge({ stateDir: dir })
  await bridge.load()
  await bridge.createTaskPackage(packageInput())
  await bridge.recordAttempt({ attemptId: 'att-1', requestKey: 'req-1', packageId: 'pkg-1', reservationId: 'res-1' })
  await bridge.assertDispatchable({ attemptId: 'att-1', requestKey: 'req-1' })
  const held = await bridge.markUnknownExit({ attemptId: 'att-1', requestKey: 'req-1' })
  assert.equal(held.state, 'unknown')
  await assert.rejects(() => bridge.assertDispatchable({ attemptId: 'att-1', requestKey: 'req-1' }),
    e => e.httpStatus === 409 && e.i18n?.code === 'bridge.exit.unknown-holding')
  await assert.rejects(() => bridge.assertDispatchable({ attemptId: 'att-new', requestKey: 'req-1' }),
    e => e.httpStatus === 409 && e.i18n?.code === 'bridge.exit.unknown-holding')
  // idempotent reconcile same requestId replay, different payload 409
  const settled = []
  const first = await bridge.reconcile({ attemptId: 'att-1', requestId: 'rc-1', outcome: 'released', reason: '核对确认已退出',
    actor, expectedRevision: 2, settle: async (attempt, outcome) => { settled.push([attempt.attemptId, outcome]) } })
  assert.equal(first.attempt.state, 'released')
  assert.deepEqual(settled, [['att-1', 'released']])
  const replay = await bridge.reconcile({ attemptId: 'att-1', requestId: 'rc-1', outcome: 'released', reason: '核对确认已退出', actor })
  assert.equal(replay.duplicate, true)
  await assert.rejects(() => bridge.reconcile({ attemptId: 'att-1', requestId: 'rc-2', outcome: 'consumed', reason: '改判', actor }),
    e => e.httpStatus === 409 && e.i18n?.code === 'bridge.reconcile-conflict')
  assert.equal((await bridge.reconcile({ attemptId: 'att-1', requestId: 'rc-1', outcome: 'released', reason: '核对确认已退出', actor })).duplicate, true)
  await assert.rejects(() => bridge.assertDispatchable({ attemptId: 'att-1', requestKey: 'req-1' }),
    e => e.httpStatus === 409)
  // persisted across restart
  const reloaded = new CrossBackendBridge({ stateDir: dir })
  await reloaded.load()
  assert.equal(reloaded.getAttempt('att-1').state, 'released')
  await assert.rejects(() => reloaded.recordAttempt({ attemptId: 'att-1', requestKey: 'req-1', packageId: 'pkg-1' }),
    e => e.httpStatus === 409)
  // half-written JSON refuses instead of rebuilding
  const corruptDir = await mkdtemp(join(tmpdir(), 'bridge-corrupt-'))
  t.after(() => rm(corruptDir, { recursive: true, force: true }))
  await writeFile(join(corruptDir, BRIDGE_FILE_NAME), '{"schemaVersion":1,')
  const corrupt = new CrossBackendBridge({ stateDir: corruptDir })
  await assert.rejects(() => corrupt.createTaskPackage(packageInput()), e => e.httpStatus === 409 && e.i18n?.code === 'bridge.ledger-corrupt')
})

test('AC-CROSS-BACKEND-BRIDGE-02 并发占位只一次、失败原子不落预留，未知退出继续占用资源池', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-pool-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let failNext = false
  const bridge = new CrossBackendBridge({ stateDir: dir, fs: {
    writeFileDurable: async (...args) => {
      if (failNext) throw new Error('disk full')
      const { writeFileDurable } = await import('./durable.js')
      return writeFileDurable(...args)
    },
  } })
  await bridge.load()
  await bridge.createTaskPackage(packageInput())
  const outcomes = await Promise.all([1, 2, 3].map(async i => {
    try {
      await bridge.recordAttempt({ attemptId: 'att-c', requestKey: 'req-c', packageId: 'pkg-1', reservationId: 'res-c' })
      return 'ok'
    } catch (error) { return error.httpStatus ?? error.message }
  }))
  assert.equal(outcomes.filter(x => x === 'ok').length, 1)
  assert.equal(outcomes.filter(x => x === 409).length, 2)

  // failure atomic: a failed save never leaves an attempt or reservation behind
  failNext = true
  await assert.rejects(() => bridge.recordAttempt({ attemptId: 'att-fail', requestKey: 'req-fail', packageId: 'pkg-1' }), /disk full/)
  failNext = false
  assert.equal(bridge.getAttempt('att-fail'), null)
  const onDisk = JSON.parse(await readFile(join(dir, BRIDGE_FILE_NAME), 'utf8'))
  assert.equal(onDisk.attempts['att-fail'], undefined)

  // unknown attempt occupies the shared concurrency pool via workflow/coordination reservations
  const workflowStore = { state: emptyWorkflowState('G-1') }
  assert.equal(reserveAttemptInState(workflowStore.state, { id: 'att-u', nodeId: 'N-1', kind: 'worker', tokens: 50, goalId: 'G-1', ticketId: 'T-1', runId: 'R-u' }).ok, true)
  assert.equal(reserveAttemptInState(workflowStore.state, { id: 'att-u2', nodeId: 'N-1', kind: 'worker', tokens: 50, goalId: 'G-1', ticketId: 'T-1', runId: 'R-u2' }).ok, true)
  assert.equal(settleAttemptInState(workflowStore.state, { id: 'att-u', outcome: 'unknown', tokens: 0 }).ok, true)
  const status = poolStatus({ goalId: 'G-1', workflowStore, config: { executor: { maxConcurrent: 2 } } })
  assert.equal(status.active, 2)
  assert.equal(status.occupants.filter(o => o.state === 'unknown').length, 1)
  await bridge.markUnknownExit({ attemptId: 'att-c', requestKey: 'req-c' })
  await bridge.reconcile({ attemptId: 'att-c', requestId: 'rc-c', outcome: 'released', reason: '已确认退出', actor })
  assert.equal(bridge.getAttempt('att-c').state, 'released')
  const after = poolStatus({ goalId: 'G-1', workflowStore, config: { executor: { maxConcurrent: 2 } } })
  assert.equal(after.active, 2)
})

test('AC-CROSS-BACKEND-BRIDGE-02 换后端接手校验持久交接包/权限子集/预留与幂等回执', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-handoff-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const handoffStore = new HandoffPackageStore({ stateDir: dir })
  await handoffStore.load()
  const base = {
    goalId: 'G-1', collaborationId: 'C-1', roleId: 'role-1', roleVersion: 1,
    fromInstanceId: 'A-1', toInstanceId: 'A-2', ticketIds: ['T-1'], runIds: ['R-1'], planId: 'P-1', planRevision: 2,
    contractRevision: 1, target: 'tgt-1', specDigest: 'spec-d', candidateCommit: 'c1', candidateTree: 't1',
    snapshotAt: '2026-12-20T00:00:00.000Z', requestId: 'req-h', sourceVersions: { roles: 1 }, completedFindings: [],
    decisions: [], openItems: [], evidenceRefs: ['gate:1'],
    context: { permissions: { allowTools: ['read', 'edit'], denyTools: ['deploy'], writeRoots: ['ebs'], network: 'restricted' } },
    budget: { reservations: [{ id: 'res-1', kind: 'worker', state: 'reserved', tokens: 200, goalId: 'G-1', nodeId: 'N-1', ticketId: 'T-1', runId: 'R-1' }],
      counts: { agentRuns: 1 }, limits: { agentRuns: 3 }, accountingHolds: [] },
    instanceBudget: { tokens: 200 },
  }
  const stored = await handoffStore.append(base)
  const pkg = handoffStore.get(stored.packageId)
  const bridge = new CrossBackendBridge({ stateDir: join(dir, 'bridge') })
  await bridge.load()
  const acceptInput = {
    handoffStore, packageId: pkg.packageId, digest: pkg.digest, toInstanceId: 'A-2', goalId: 'G-1', collaborationId: 'C-1',
    permissions: { allowTools: ['read'], denyTools: ['deploy', 'push'], writeRoots: ['ebs/sub'], network: 'none' },
    parentPermissions: pkg.context.permissions,
    budget: { limitTokens: 1000, usedTokens: 500, reservedTokens: 200, requestedTokens: 100 },
    reservation: { id: 'res-1', state: 'reserved' }, runId: 'R-2',
  }
  // pure acceptance checks
  const verdict = checkHandoffAcceptance({ package: pkg, ...acceptInput })
  assert.equal(verdict.reservationId, 'res-1')
  assert.equal(verdict.remaining, undefined)
  assert.throws(() => checkHandoffAcceptance({ package: pkg, ...acceptInput, digest: '0'.repeat(64) }),
    e => e.httpStatus === 409 && e.i18n?.code === 'handoff.digest-mismatch')
  assert.throws(() => checkHandoffAcceptance({ package: pkg, ...acceptInput,
    permissions: { allowTools: ['read', 'deploy'], denyTools: ['deploy'], writeRoots: ['ebs'], network: 'none' } }),
    e => e.status === 403 && e.i18n?.code === 'bridge.handoff.permission-exceeded')
  assert.equal(checkHandoffAcceptance({ package: pkg, ...acceptInput,
    budget: { limitTokens: 0, usedTokens: 700, reservedTokens: 200, requestedTokens: 200 } }).reservationId, 'res-1')
  assert.throws(() => checkHandoffAcceptance({ package: pkg, ...acceptInput, reservation: { id: 'res-9', state: 'unknown' } }),
    e => e.httpStatus === 409 && e.i18n?.code === 'bridge.handoff.reservation-mismatch')

  const accepted = await bridge.acceptHandoff({ ...acceptInput, budget: undefined })
  assert.equal(accepted.duplicate, false)
  assert.deepEqual(accepted.receipt, { packageId: pkg.packageId, instanceId: 'A-2', digest: pkg.digest, duplicate: false })
  const replay = await bridge.acceptHandoff({ ...acceptInput, budget: { limitTokens: 1000, usedTokens: 500, reservedTokens: 200, requestedTokens: 100 } })
  assert.equal(replay.duplicate, true)
  assert.equal(replay.charge.duplicate, true)
  assert.equal(replay.receipt.duplicate, true)
  const changed = await bridge.acceptHandoff({ ...acceptInput,
    budget: { limitTokens: 0, usedTokens: 500, reservedTokens: 200, requestedTokens: 150 } })
  assert.equal(changed.duplicate, true)
  await assert.rejects(() => bridge.acceptHandoff({ ...acceptInput, runId: 'R-other' }),
    e => e.httpStatus === 409 && e.i18n?.code === 'bridge.handoff.duplicate')
  await assert.rejects(() => bridge.acceptHandoff({ ...acceptInput, toInstanceId: 'A-3' }), e => e.httpStatus === 409)
  // reload shows charge persisted idempotently
  const reloaded = new CrossBackendBridge({ stateDir: join(dir, 'bridge') })
  await reloaded.load()
  assert.equal(reloaded.getCharge('res-1|R-2').tokens, undefined)
  assert.equal(reloaded.getReceipt(pkg.packageId, 'A-2').digest, pkg.digest)
})

test('AC-CROSS-BACKEND-BRIDGE-03 持久台账默认拒绝、未知 schema 拒绝', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-schema-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, BRIDGE_FILE_NAME), JSON.stringify({ schemaVersion: 9 }))
  const bridge = new CrossBackendBridge({ stateDir: dir })
  await assert.rejects(() => bridge.createTaskPackage(packageInput()), e => e.httpStatus === 409 && e.i18n?.code === 'bridge.ledger-corrupt')
})

test('桥任务包只要求运行预留身份，缺失用量和旧上限不阻塞，历史摘要仍防篡改', () => {
  for (const budget of [{ reservationId: 'r' }, { reservationId: 'r', limitTokens: 0, usedTokens: 900, reservedTokens: 90 }]) {
    const pkg = buildTaskPackage(packageInput({ budget }))
    assert.deepEqual(pkg.budget, { reservationId: 'r' })
    assert.equal(validateTaskPackage(pkg).ok, true)
    assert.equal(validateTaskPackage({ ...pkg, budget: { ...pkg.budget, usedTokens: 777 } }).ok, false)
  }
  const bad = buildTaskPackage(packageInput())
  bad.budget = {}
  bad.digest = taskPackageDigest(bad)
  assert.equal(validateTaskPackage(bad).ok, false)
  const { bridge } = defaultHandoffBridge({ budget: { counts: { tokens: 999 }, limits: { tokens: 0 },
    reservations: [{ id: 'r', state: 'unknown' }] } })
  assert.equal(bridge.budget, undefined)
  assert.equal(bridge.reservation.id, 'r')
  assert.equal(bridge.reservation.state, 'unknown')
})

test('旧任务包按原摘要回读，重放忽略 Token 差异，仍拒绝预留改绑', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'bridge-legacy-'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const bridge = new CrossBackendBridge({ stateDir })
  await bridge.createTaskPackage(packageInput())
  const file = join(stateDir, BRIDGE_FILE_NAME)
  const doc = JSON.parse(await readFile(file, 'utf8'))
  const old = doc.packages['pkg-1']
  old.budget = { ...old.budget, limitTokens: 0, usedTokens: 300, reservedTokens: 50 }
  old.digest = taskPackageDigest(old)
  await writeFile(file, JSON.stringify(doc))
  const reloaded = new CrossBackendBridge({ stateDir })
  const replay = await reloaded.createTaskPackage(packageInput({ budget: { reservationId: 'res-1' } }))
  assert.equal(replay.duplicate, true)
  assert.equal(replay.digest, old.digest)
  await assert.rejects(() => reloaded.createTaskPackage(packageInput({ budget: { reservationId: 'changed' } })),
    error => error.i18n?.code === 'bridge.package-conflict')
})
