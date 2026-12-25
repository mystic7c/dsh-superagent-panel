import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoleStore } from './roles.js'
import {
  HANDOFF_SCHEMA_VERSION, HandoffPackageStore, buildHandoffPackage, handoffDigest, validateHandoffPackage,
  verifyHandoffPackage, checkHandoffFreshness, handoffGaps,
} from './handoff-package.js'
import { reserveAttemptInState, settleAttemptInState, emptyWorkflowState } from './workflow-store.js'

const actor = { kind: 'local-operator', id: 'local-operator' }

const baseContent = {
  goalId: 'G-000001', collaborationId: null, roleId: 'role-builtin-implementer', roleVersion: 1,
  fromInstanceId: 'A-000001', toInstanceId: 'A-000002',
  ticketIds: ['T-1'], runIds: ['R-1'], planId: 'P-1', planRevision: 2,
  contractRevision: 3, target: 'abc123', specDigest: 'spec-d',
  candidateCommit: 'commit-1', candidateTree: 'tree-1',
  snapshotAt: '2026-12-20T00:00:00.000Z', requestId: 'req-1',
  sourceVersions: { roles: 4, workflow: 5, coordination: 6 },
  completedFindings: [{ id: 'F-1', fingerprint: 'fp-1', state: 'verified', target: 'abc123', digest: 'fd-1' }],
  decisions: [{ id: 'D-1', kind: 'contract-confirm', recordId: 'REC-1', digest: 'dd-1' }],
  openItems: [{ kind: 'task', id: 'T-1', title: '等待接口', status: 'waiting' }],
  evidenceRefs: [{ ref: 'gates.log', source: 'task', digest: 'ed-1' }],
  context: { tasks: [{ id: 'task-1', title: '实现', status: 'ready' }], latestResult: null },
  budget: { reservations: [{ id: 'res-1', kind: 'worker', state: 'reserved', tokens: 120, goalId: 'G-000001', nodeId: 'N-1', ticketId: 'T-1', runId: 'R-1' }],
    counts: { agentRuns: 1, tokens: 120 }, limits: { agentRuns: 3 }, accountingHolds: [] },
  instanceBudget: { tokens: 120 },
}

test('交接包构建、摘要可核验、字段完整与未知 schema/篡改/缺字段拒绝', () => {
  const pkg = buildHandoffPackage(baseContent)
  assert.equal(pkg.schemaVersion, HANDOFF_SCHEMA_VERSION)
  assert.equal(pkg.packageVersion, 1)
  assert.equal(pkg.digest, handoffDigest(pkg))
  assert.equal(validateHandoffPackage(pkg).ok, true)
  assert.equal(verifyHandoffPackage(pkg).ok, true)
  for (const key of ['goalId', 'roleId', 'roleVersion', 'fromInstanceId', 'toInstanceId', 'ticketIds', 'runIds',
    'planId', 'planRevision', 'contractRevision', 'target', 'specDigest', 'candidateCommit', 'candidateTree',
    'snapshotAt', 'sourceVersions', 'completedFindings', 'decisions', 'openItems', 'evidenceRefs', 'budget']) {
    assert.ok(Object.prototype.hasOwnProperty.call(pkg, key), `missing ${key}`)
  }
  assert.equal(pkg.collaborationId, null)
  assert.ok(pkg.ticketIds instanceof Array)

  mangle('digest', '0'.repeat(64))
  mangle('schemaVersion', 99)
  mangle('goalId', undefined)
  mangle('contractRevision', undefined)
  mangle('budget', undefined)
  function mangle(key, value) {
    const bad = { ...pkg }
    if (value === undefined) delete bad[key]
    else bad[key] = value
    assert.equal(validateHandoffPackage(bad).ok, false, `should reject ${key}`)
    assert.throws(() => verifyHandoffPackage(bad), error => error.httpStatus >= 400)
  }
})

test('交接包存储追加不可变、同幂等键同内容复用、异内容冲突、新版本不覆盖旧字节', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'handoff-store-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new HandoffPackageStore({ stateDir: dir })
  await store.load()
  const first = await store.append({ ...baseContent, idempotencyKey: 'replace:A-000001:req-1' })
  const rawFirst = await readFile(join(dir, 'handoff-packages', `${first.packageId}.json`), 'utf8')
  const same = await store.append({ ...baseContent, idempotencyKey: 'replace:A-000001:req-1' })
  assert.equal(same.packageId, first.packageId)
  assert.equal(same.digest, first.digest)
  assert.equal(same.duplicate, true)
  await assert.rejects(() => store.append({ ...baseContent, requestId: 'req-1', reason: 'changed', idempotencyKey: 'replace:A-000001:req-1' }),
    error => error.httpStatus === 409 && error.i18n?.code === 'handoff.idempotency-conflict')
  const second = await store.append({ ...baseContent, requestId: 'req-2', idempotencyKey: 'replace:A-000001:req-2', snapshotAt: '2026-12-20T00:01:00.000Z' })
  assert.notEqual(second.packageId, first.packageId)
  assert.ok(second.packageVersion > first.packageVersion)
  assert.equal(await readFile(join(dir, 'handoff-packages', `${first.packageId}.json`), 'utf8'), rawFirst)
  const reloaded = new HandoffPackageStore({ stateDir: dir })
  await reloaded.load()
  assert.equal(reloaded.get(first.packageId).digest, first.digest)
  assert.equal(reloaded.list().length, 2)
})

test('来源新鲜度校验返回字段级过期项；证据/台账缺失归为 gap 而不是过期', () => {
  const pkg = buildHandoffPackage(baseContent)
  const fresh = checkHandoffFreshness(pkg, {
    contractRevision: 3, target: 'abc123', specDigest: 'spec-d', planId: 'P-1', planRevision: 2,
    candidateCommit: 'commit-1', candidateTree: 'tree-1', instanceEpoch: 0, reservations: pkg.budget.reservations,
  })
  assert.equal(fresh.ok, true)
  const stale = checkHandoffFreshness(pkg, {
    contractRevision: 4, target: 'abc123', specDigest: 'spec-d', planId: 'P-1', planRevision: 2,
    candidateCommit: 'commit-1', candidateTree: 'tree-1', instanceEpoch: 1, reservations: [],
  })
  assert.equal(stale.ok, false)
  assert.ok(stale.staleFields.includes('contractRevision'))
  assert.ok(stale.staleFields.includes('budget'))
  const gaps = handoffGaps(pkg, {
    evidenceCheck: ref => ref === 'gates.log' ? { ok: false, reasonCode: 'evidence.unreadable' } : { ok: true },
    ledgerReadable: false,
  })
  assert.ok(gaps.some(gap => gap.kind === 'evidence' && gap.ref === 'gates.log' && gap.reason === 'evidence.unreadable'))
  assert.ok(gaps.some(gap => gap.kind === 'ledger'))
})

test('实例替换生成绑定完整交接包、请求幂等、旧身份写拒绝、来源过期拒绝且不落包', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'handoff-roles-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new RoleStore({ stateDir: dir })
  await store.load()
  let authority = {
    contractRevision: 2, target: 'sha-abc', specDigest: 'spec-digest', planId: 'P-1', planRevision: 1,
    candidateCommit: 'commit-a', candidateTree: 'tree-a', ticketIds: ['T-1'], runIds: ['R-1'],
    completedFindings: [{ id: 'F-1', fingerprint: 'fp-1', state: 'verified', target: 'sha-abc', digest: 'd' }],
    decisions: [{ id: 'D-1', kind: 'contract-confirm', recordId: 'REC-1', digest: 'rd' }],
    evidenceRefs: [{ ref: 'gates.log', source: 'task' }],
    budget: { reservations: [{ id: 'res-1', kind: 'worker', state: 'reserved', tokens: 120, ticketId: 'T-1', runId: 'R-1' }],
      counts: { agentRuns: 1, tokens: 120 }, limits: { agentRuns: 3 }, accountingHolds: [] },
  }
  store.handoffAuthorities = async () => authority
  const old = await store.createInstance({ roleId: 'role-builtin-implementer', goalId: 'G-000001', name: '旧实例' }, { actor })
  await store.instanceAction(old.id, 'activate', {}, { actor })
  await store.instanceAction(old.id, 'task.add', { title: '等待接口', status: 'waiting', ticketId: 'T-1',
    evidenceRefs: ['gates.log'] }, { actor })
  const first = await store.instanceAction(old.id, 'replace', { reason: '换人', requestId: 'req-1' }, { actor })
  assert.equal(first.instance.ownershipEpoch, 1)
  assert.equal(first.previous.ownershipEpoch, 1)
  const ref = first.handoff.packageRef
  assert.ok(ref?.packageId && ref?.digest)
  const pkg = store.handoffPackages.get(ref.packageId)
  assert.equal(pkg.goalId, 'G-000001')
  assert.equal(pkg.roleId, old.roleId)
  assert.equal(pkg.fromInstanceId, old.id)
  assert.equal(pkg.toInstanceId, first.instance.id)
  assert.equal(pkg.contractRevision, 2)
  assert.equal(pkg.target, 'sha-abc')
  assert.equal(pkg.planRevision, 1)
  assert.equal(pkg.candidateCommit, 'commit-a')
  assert.equal(pkg.completedFindings[0].id, 'F-1')
  assert.equal(pkg.decisions[0].kind, 'contract-confirm')
  assert.equal(pkg.budget.reservations[0].id, 'res-1')
  assert.deepEqual(pkg.ticketIds, ['T-1'])
  assert.deepEqual(pkg.runIds, ['R-1'])
  assert.equal(verifyHandoffPackage(pkg).ok, true)
  assert.equal(pkg.evidenceRefs[0].verifiable, true)

  const replay = await store.instanceAction(old.id, 'replace', { reason: '换人', requestId: 'req-1' }, { actor })
  assert.equal(replay.instance.id, first.instance.id)
  assert.equal(replay.handoff.packageRef.packageId, ref.packageId)
  assert.equal(store.handoffPackages.list().length, 1)

  await assert.rejects(() => store.instanceAction(old.id, 'task.update', { taskId: first.previous.tasks[0].id, status: 'succeeded' }, { actor }),
    error => error.httpStatus === 409 && error.i18n?.code === 'roles.instance-revoked')
  await assert.rejects(() => store.instanceAction(old.id, 'run.record', { run: { id: 'R-2' } }, { actor }),
    error => error.httpStatus === 409 && error.i18n?.code === 'roles.instance-revoked')

  const second = await store.instanceAction(first.instance.id, 'replace', { reason: '再次换人', requestId: 'req-2' }, { actor })
  assert.equal(second.instance.id !== first.instance.id, true)
  assert.ok(second.handoff.packageRef.packageVersion > ref.packageVersion)

  authority = { ...authority, contractRevision: 9 }
  const statusBefore = store.allInstances().find(item => item.id === second.instance.id).status
  await assert.rejects(() => store.instanceAction(second.instance.id, 'replace', { reason: '过期', requestId: 'req-3', expected: { contractRevision: 2 } }, { actor }),
    error => error.httpStatus === 409 && error.i18n?.code === 'handoff.stale')
  assert.equal(store.handoffPackages.list().length, 2)
  assert.equal(store.allInstances().find(item => item.id === second.instance.id).status, statusBefore)
})

test('余额只承接原预留引用，恢复加载标记缺口，重复加载幂等且旧预留结算不重复扣费', async () => {
  const state = emptyWorkflowState('G-000001')
  const reserved = reserveAttemptInState(state, { id: 'res-1', nodeId: 'N-1', ticketId: 'T-1', runId: 'R-1', tokens: 120 })
  assert.equal(reserved.ok, true)
  const pkg = buildHandoffPackage({ ...baseContent, budget: {
    reservations: state.budget.reservations, counts: { agentRuns: state.budget.agentRuns, tokens: state.budget.tokens },
    limits: state.budget.limits, accountingHolds: [],
  } })
  assert.equal(pkg.budget.reservations.length, 1)
  assert.equal(pkg.budget.reservations[0].id, 'res-1')
  assert.equal(state.budget.agentRuns, 1)
  assert.equal(state.budget.tokens, 120)
  const gaps = handoffGaps(pkg, { evidenceCheck: () => ({ ok: false, reasonCode: 'evidence.missing' }), ledgerReadable: true })
  assert.ok(gaps.length >= 1)
  const settledOnce = settleAttemptInState(state, { id: 'res-1', outcome: 'consumed', tokens: 20, ticketId: 'T-1', runId: 'R-1' })
  assert.equal(settledOnce.ok, true)
  const tokensAfter = state.budget.tokens
  const runsAfter = state.budget.agentRuns
  const settledTwice = settleAttemptInState(state, { id: 'res-1', outcome: 'consumed', tokens: 20, ticketId: 'T-1', runId: 'R-1' })
  assert.equal(settledTwice.unchanged, true)
  assert.equal(state.budget.tokens, tokensAfter)
  assert.equal(state.budget.agentRuns, runsAfter)
  assert.equal(state.budget.reservations.filter(item => item.id === 'res-1').length, 1)
})

test('引擎加载交接包仅凭包恢复并标注无法核对项，重复加载不推进代号/预算；协调者替换绑定包引用', async t => {
  const { Engine } = await import('./engine.js')
  const root = await mkdtemp(join(tmpdir(), 'handoff-engine-'))
  await mkdir(join(root, 'repo', 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'repo', 'docs/specs/use-cases/h.md'),
    '## UC-H 交接\nAC-H-1\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-H-1 | 一 | 场景 | 动作 | 预期 | 单测 |\n')
  await writeFile(join(root, 'live.json'), JSON.stringify({ enabled: false, repos: [{ id: 'web', name: 'Web', repo: join(root, 'repo') }] }))
  t.after(() => rm(root, { recursive: true, force: true }))
  const engine = new Engine({ stateDir: root, log: () => {} })
  await engine.load()
  const old = await engine.roles.createInstance({ roleId: 'role-builtin-implementer', goalId: 'G-000001', name: '旧实例' }, { actor })
  await engine.instanceAction(old.id, 'activate', {})
  await engine.instanceAction(old.id, 'task.add', { title: '待续任务', status: 'waiting' })
  const replaced = await engine.instanceAction(old.id, 'replace', { reason: '换人', requestId: 'req-e1' })
  const ref = replaced.handoff.packageRef
  const pkgBefore = engine.handoffPackages.get(ref.packageId)
  assert.ok(pkgBefore.packageId)
  const loaded = await engine.loadHandoffPackage({ packageId: ref.packageId, digest: ref.digest, instanceId: replaced.instance.id })
  assert.equal(loaded.package.digest, ref.digest)
  assert.equal(loaded.receipt.instanceId, replaced.instance.id)
  assert.ok(Array.isArray(loaded.gaps))
  assert.equal(loaded.restored.context.tasks[0].title, '待续任务')
  assert.ok(loaded.restored.openItems.some(item => item.title === '待续任务'))
  assert.equal(loaded.restored.budget.reservations.length, pkgBefore.budget.reservations.length)
  const again = await engine.loadHandoffPackage({ packageId: ref.packageId, digest: ref.digest, instanceId: replaced.instance.id })
  assert.equal(again.receipt.loadedAt, loaded.receipt.loadedAt)
  assert.equal(again.receipt.ownershipEpoch, loaded.receipt.ownershipEpoch)
  await assert.rejects(() => engine.loadHandoffPackage({ packageId: ref.packageId, digest: 'bad', instanceId: replaced.instance.id }),
    error => error.httpStatus === 409)
  await assert.rejects(() => engine.instanceAction(old.id, 'task.update', { taskId: old.tasks[0].id, status: 'succeeded' }),
    error => error.httpStatus === 409)

  // 同工单新 Run 交接入口
  const runPkg = await engine.generateHandoffPackage({
    source: 'ticket-run', goalId: 'G-000001', roleId: old.roleId, fromInstanceId: old.id,
    toInstanceId: replaced.instance.id, ticketIds: ['T-1'], runIds: ['R-9'], requestId: 'run-handoff-1',
  })
  assert.equal(runPkg.source, 'ticket-run')
  assert.ok(runPkg.packageRef.packageId)
})

test('复核回归：空 packageId 拒绝、authority 产出岗位/计划/契约/实例状态过期字段', async t => {
  const pkg = buildHandoffPackage(baseContent)
  const emptyId = { ...pkg, packageId: '' }
  emptyId.digest = handoffDigest(emptyId)
  assert.equal(validateHandoffPackage(emptyId).ok, false)
  const { Engine } = await import('./engine.js')
  const root = await mkdtemp(join(tmpdir(), 'handoff-auth-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const engine = new Engine({ stateDir: root, log: () => {} })
  await engine.load()
  const old = await engine.roles.createInstance({ roleId: 'role-builtin-implementer', goalId: 'G-1', name: '旧' }, { actor })
  engine.goals = {
    list: () => [{ id: 'G-1', workflowRef: { key: 'k' } }],
    refreshWorkflow: async () => ({
      contract: { revision: 4, target: 't-new', specDigest: 's-new' }, candidate: { commit: 'c-new', tree: 't-new' },
      findings: { items: [] }, records: { exceptions: [] }, updatedAt: '2026-12-20T01:00:00.000Z',
    }),
    workflowStores: new Map(),
    inspectEvidenceAvailable: () => ({ ok: true }),
  }
  engine.coordination.collaborationView = () => ({
    id: 'C-1', currentPlanId: 'P-1', currentPlanRevision: 5, updatedAt: '2026-12-20T01:00:00.000Z',
    planDecisions: [], plans: [],
  })
  const authority = await engine.handoffAuthorities({ instance: old, goalId: 'G-1', collaborationId: 'C-1',
    expected: { contractRevision: 3, target: 't-old', specDigest: 's-old', planId: 'P-1', planRevision: 2, roleVersion: 99 } })
  assert.ok(authority.staleFields.includes('contractRevision'))
  assert.ok(authority.staleFields.includes('planRevision'))
  assert.ok(authority.staleFields.includes('roleVersion'))
  const exited = await engine.roles.createInstance({ roleId: 'role-builtin-implementer', goalId: 'G-1', name: '停' }, { actor })
  await engine.roles.instanceAction(exited.id, 'exit', {}, { actor })
  const staleInstance = await engine.handoffAuthorities({ instance: { ...exited, roleId: old.roleId, status: 'exited' }, goalId: 'G-1' })
  assert.ok(staleInstance.staleFields.includes('instanceStatus'))
})

test('复核回归：替换 requestId 同键异内容 409 冲突', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'handoff-conflict-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new RoleStore({ stateDir: dir })
  await store.load()
  store.handoffAuthorities = async () => ({ contractRevision: 1, target: 't', specDigest: 's', planId: null, planRevision: null,
    completedFindings: [], decisions: [], openItems: [], evidenceRefs: [], budget: { reservations: [], counts: {}, limits: {}, accountingHolds: [] } })
  const old = await store.createInstance({ roleId: 'role-builtin-implementer', goalId: 'G-1', name: '旧' }, { actor })
  await store.instanceAction(old.id, 'replace', { reason: '换人', requestId: 'req-x' }, { actor })
  await assert.rejects(() => store.instanceAction(old.id, 'replace', { reason: '换人', name: '不同继任', requestId: 'req-x' }, { actor }),
    error => error.httpStatus === 409 && error.i18n?.code === 'roles.request-conflict')
  await assert.rejects(() => store.instanceAction(old.id, 'replace', { reason: '不同原因', requestId: 'req-x' }, { actor }),
    error => error.httpStatus === 409 && error.i18n?.code === 'roles.request-conflict')
})

test('复核回归：首次加载切换所有权一次、旧身份隔离、缺口标注与重复加载幂等', async t => {
  const { Engine } = await import('./engine.js')
  const root = await mkdtemp(join(tmpdir(), 'handoff-load-'))
  await mkdir(join(root, 'repo', 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'repo', 'docs/specs/use-cases/h.md'),
    '## UC-H 交接\nAC-H-1\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-H-1 | 一 | 场景 | 动作 | 预期 | 单测 |\n')
  await writeFile(join(root, 'live.json'), JSON.stringify({ enabled: false, repos: [{ id: 'web', name: 'Web', repo: join(root, 'repo') }] }))
  t.after(() => rm(root, { recursive: true, force: true }))
  const engine = new Engine({ stateDir: root, log: () => {} })
  await engine.load()
  const old = await engine.roles.createInstance({ roleId: 'role-builtin-implementer', goalId: 'G-1', name: '旧实例' }, { actor })
  await engine.instanceAction(old.id, 'activate', {})
  await engine.instanceAction(old.id, 'task.add', { title: '等待证据', status: 'waiting', evidenceRefs: ['missing.log'] })
  await engine.roles.instanceAction(old.id, 'run.record', { run: { id: 'R-1', status: 'succeeded', outcome: 'succeeded' } }, { actor })
  const replaced = await engine.instanceAction(old.id, 'replace', { reason: '换人', requestId: 'req-load' })
  const ref = replaced.handoff.packageRef
  engine.goals.inspectEvidenceAvailable = () => ({ ok: false, reasonCode: 'evidence.unreadable' })
  const before = engine.roles.allInstances().find(item => item.id === replaced.instance.id).ownershipEpoch
  const loaded = await engine.loadHandoffPackage({ packageId: ref.packageId, digest: ref.digest, instanceId: replaced.instance.id })
  const after = engine.roles.allInstances().find(item => item.id === replaced.instance.id).ownershipEpoch
  assert.equal(after, before + 1)
  assert.equal(loaded.receipt.ownershipEpoch, after)
  assert.ok(loaded.gaps.some(gap => gap.kind === 'evidence' && gap.ref === 'missing.log'))
  assert.equal(loaded.restored.evidenceRefs.find(entry => entry.ref === 'missing.log').verifiable, false)
  assert.equal(loaded.restored.budget.reservations.length, 0)
  const again = await engine.loadHandoffPackage({ packageId: ref.packageId, digest: ref.digest, instanceId: replaced.instance.id })
  assert.equal(again.receipt.loadedAt, loaded.receipt.loadedAt)
  assert.equal(again.receipt.ownershipEpoch, after)
  assert.equal(engine.roles.allInstances().find(item => item.id === replaced.instance.id).ownershipEpoch, after)
  await assert.rejects(() => engine.instanceAction(old.id, 'run.record', { run: { id: 'R-2' }, expectedEpoch: before }, { actor }),
    error => error.httpStatus === 409)
  await assert.rejects(() => engine.instanceAction(old.id, 'task.update', { taskId: replaced.previous.tasks[0].id, status: 'succeeded' }, { actor }),
    error => error.httpStatus === 409)
})

test('复核回归：协调者替换两分支绑定交接包，同工单新 Run 由执行器生成并绑定交接包', async t => {
  const { Engine } = await import('./engine.js')
  const { executeTicket } = await import('./executor.js')
  const root = await mkdtemp(join(tmpdir(), 'handoff-coord-'))
  await mkdir(join(root, 'repo', 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'repo', 'docs/specs/use-cases/h.md'),
    '## UC-H 交接\nAC-H-1\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-H-1 | 一 | 场景 | 动作 | 预期 | 单测 |\n')
  await writeFile(join(root, 'live.json'), JSON.stringify({ enabled: false, repos: [{ id: 'web', name: 'Web', repo: join(root, 'repo') }] }))
  t.after(() => rm(root, { recursive: true, force: true }))
  const engine = new Engine({ stateDir: root, log: () => {} })
  await engine.load()
  engine.coordination.evaluateEvidence = input => ({ outcome: 'passed', goalId: input?.goalId ?? '', planId: input?.planId ?? '',
    planRevision: Number(input?.planRevision ?? 0), target: input?.target ?? '', acs: [] })
  const opened = await engine.openGoal({ objective: '协调目标', repo: 'web', env: 'uat' })
  const goalId = opened.id ?? opened.projection?.id ?? engine.goals.list()[0].id
  const collab = await engine.createCollaboration({ goalId, title: '协同' })
  const firstCoord = engine.coordination.collaborationView(collab.id).coordinatorInstanceId
  const replaced = await engine.replaceCollaborationCoordinator(collab.id, { reason: '换协调者', requestId: 'creq-1' })
  const newCoord = replaced.coordinatorInstanceId
  assert.notEqual(newCoord, firstCoord)
  assert.ok(replaced.coordinatorHandoff?.packageRef?.packageId)
  assert.ok(engine.roles.allInstances().find(item => item.id === newCoord).handoffPackageRef?.packageId)
  const pkg = engine.handoffPackages.get(replaced.coordinatorHandoff.packageRef.packageId)
  assert.equal(pkg.fromInstanceId, firstCoord)
  assert.equal(pkg.toInstanceId, newCoord)
  // 旧协调者已退出的分支也要生成并绑定交接包
  await engine.roles.instanceAction(newCoord, 'exit', {}, { actor })
  const replaced2 = await engine.replaceCollaborationCoordinator(collab.id, { reason: '再换', requestId: 'creq-2' })
  assert.ok(replaced2.coordinatorHandoff?.packageRef?.packageId)
  assert.ok(engine.roles.allInstances().find(item => item.id === replaced2.coordinatorInstanceId).handoffPackageRef?.packageId)

  // 同工单新 Run 生产路径调用 generateHandoffPackage 并绑定引用
  const config = { enabled: true, repo: '/tmp/repo', baseBranch: 'dev', featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', pollSeconds: 10,
    repos: [{ id: 'web', name: 'Web', repo: join(root, 'repo'), enabled: true, targetBranch: 'dev' }],
    octo: { watchChatIds: [], channelType: 2, allowSenderIds: [], allowAnyHuman: true, cliPath: '/bin/true' },
    gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api' },
    eval: { mode: 'rules' },
    executor: { enabled: true, allowPush: false, allowReply: false, workers: { dsh: {} }, gates: ['standards'], timeoutMs: 60000, gateTimeoutMs: 60000, model: null } }
  const ticket = { goalId, id: 'tkt_run', routeSelection:{deliverable:'report'},title: '同工单新 Run', body: '继续', status: 'queued', repoId: 'web',
    createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z', assignments: [],
    origin: { channelId: 'chat-1', channelType: 2, triggerId: 't', decisionId: 'd', threadKey: 'octo:chat-1' },
    links: { branch: null, mergeRequest: null, pipeline: null }, runId: 'run_prev',
    collaboration: { collaborationId: collab.id, instanceId: replaced2.coordinatorInstanceId } }
  const doc = { tickets: { [ticket.id]: ticket }, runs: [{ id: 'run_prev', ticketId: ticket.id, status: 'failed', instanceId: replaced2.coordinatorInstanceId }] }
  const calls = []
  const loadCalls = []
  let workerInput = null
  const fake = {
    stateDir: root,
    roles: engine.roles,
    readConfig: () => ({ exists: true, config, tokens: {}, error: undefined }),
    state: { tickets: doc.tickets, get runs() { return doc.runs }, atomic: async mutate => mutate(doc) },
    isStopRequested: () => false,
    requestStop: async () => ({ stopping: true }),
    clearStopRequest: () => false,
    generateHandoffPackage: async payload => { calls.push(payload); return { packageRef: { packageId: 'HP-RUN', packageVersion: 1, digest: 'd'.repeat(64) } } },
    coordination: {
      collaborationView: id => ({ id, status: 'active', goalId, budget: { maxRuns: 10, usedRuns: 0 } }),
      checkCollaborationStart: () => {},
      reserveRun: async () => {},
      settleRun: async () => {},
      updateTask: async () => {},
      progressEpoch: () => 0,
    },
    loadHandoffPackage: async payload => {
      loadCalls.push(payload)
      const gaps = [{ kind: 'evidence', item: 'missing.log', ref: 'missing.log', reason: 'evidence.missing' }]
      return {
        duplicate: false,
        receipt: { packageId: 'HP-RUN', instanceId: replaced2.coordinatorInstanceId, digest: 'd'.repeat(64), ownershipEpoch: 2 },
        gaps,
        restored: {
          binding: { goalId, collaborationId: collab.id, roleId: 'role-builtin-coordinator', roleVersion: 1,
            fromInstanceId: replaced2.coordinatorInstanceId, toInstanceId: replaced2.coordinatorInstanceId, ticketIds: [ticket.id], runIds: ['run_prev'] },
          context: { tasks: [{ id: 'task-resume', title: '恢复任务上下文', status: 'active' }], latestResult: null },
          openItems: [{ kind: 'task', id: 'open-1', title: '未决任务', status: 'waiting' }],
          completedFindings: [{ id: 'F-1', state: 'verified', digest: 'fd-1' }],
          decisions: [{ id: 'D-1', kind: 'contract-confirm', recordId: 'REC-1', digest: 'dd-1' }],
          evidenceRefs: [{ ref: 'missing.log', verifiable: false }],
          budget: { reservations: [{ id: 'res-1', kind: 'worker', state: 'reserved', tokens: 120 }],
            counts: { agentRuns: 1, tokens: 120 }, limits: { agentRuns: 3 }, accountingHolds: [] },
          gaps,
        },
      }
    },
  }
  const deps = {
    prepareWorktree: async () => ({ path: '/tmp/wt/tkt_run', branch: 'feature/tkt_run', baseFound: true, baseSha: 'abc123', reused: false }),
    git: async () => 'abc123',
    runWorker: async options => { workerInput = options; return { sessionId: 'w', timedOut: false, text: 'ok', toolCalls: ['bash'] } },
    changedPaths: async () => [],
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 1, output: 'ok' }),
    hasChanges: async () => false,
    assertSafeWorktree: async () => ({ paths: [] }),
    freezeCandidate: async ({ baseSha }) => ({ id: 'cand', commit: 'c', tree: 't', baseSha, files: [], newFiles: [], digest: 'dg' }),
    candidateDrift: async () => ({ same: true, changed: [] }),
  }
  const hostCtx = { get: name => name === 'agentPresets'
    ? { resolve: async () => ({ id: 'standard', tools: [{ name: 'read' }, { name: 'bash' }] }) }
    : name === 'web' ? { searchReady: () => true, fetchReady: () => true } : undefined }
  const run = await executeTicket({ ctx: hostCtx, engine: fake, ticketId: ticket.id, dryRun: true, trigger: 'manual', deps })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].source, 'ticket-run')
  assert.equal(calls[0].fromInstanceId, replaced2.coordinatorInstanceId)
  assert.equal(calls[0].toInstanceId, replaced2.coordinatorInstanceId)
  assert.ok(calls[0].ticketIds.includes(ticket.id))
  assert.ok(calls[0].runIds.includes('run_prev') && calls[0].runIds.includes(run.id))
  assert.equal(run.handoffPackageRef?.packageId, 'HP-RUN')
  assert.equal(doc.tickets[ticket.id].handoffPackageRef?.packageId, 'HP-RUN')
  // 同工单新 Run 继任闭环：加载交接包，恢复上下文/未决项/预算引用并显式标注无法核对项
  assert.equal(loadCalls.length, 1)
  assert.equal(loadCalls[0].packageId, 'HP-RUN')
  assert.equal(loadCalls[0].instanceId, replaced2.coordinatorInstanceId)
  assert.equal(run.handoffRestored?.budget?.reservations?.[0]?.id, 'res-1')
  assert.equal(run.handoffRestored?.gaps?.[0]?.item, 'missing.log')
  assert.equal(doc.tickets[ticket.id].handoffRestored?.gaps?.[0]?.item, 'missing.log')
  assert.ok(workerInput?.task?.includes('恢复任务上下文'))
  assert.ok(workerInput?.task?.includes('未决任务'))
  assert.ok(workerInput?.task?.includes('res-1'))
  assert.ok(workerInput?.task?.includes('无法核对') && workerInput?.task?.includes('missing.log'))
})

test('复核回归：协调者替换跨台账失败回滚旧身份与无半包，同 requestId 重试收敛到单个继任', async t => {
  const { Engine } = await import('./engine.js')
  const root = await mkdtemp(join(tmpdir(), 'handoff-coord-rollback-'))
  await mkdir(join(root, 'repo', 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'repo', 'docs/specs/use-cases/h.md'),
    '## UC-H 交接\nAC-H-1\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-H-1 | 一 | 场景 | 动作 | 预期 | 单测 |\n')
  await writeFile(join(root, 'live.json'), JSON.stringify({ enabled: false, repos: [{ id: 'web', name: 'Web', repo: join(root, 'repo') }] }))
  t.after(() => rm(root, { recursive: true, force: true }))
  const engine = new Engine({ stateDir: root, log: () => {} })
  await engine.load()
  engine.coordination.evaluateEvidence = input => ({ outcome: 'passed', goalId: input?.goalId ?? '', planId: input?.planId ?? '',
    planRevision: Number(input?.planRevision ?? 0), target: input?.target ?? '', acs: [] })
  const opened = await engine.openGoal({ objective: '协调回滚目标', repo: 'web', env: 'uat' })
  const goalId = opened.id ?? opened.projection?.id ?? engine.goals.list()[0].id
  const collab = await engine.createCollaboration({ goalId, title: '协同回滚' })
  const oldCoord = engine.coordination.collaborationView(collab.id).coordinatorInstanceId
  const instanceIds = engine.roles.allInstances().map(item => item.id).sort()
  const packageIds = engine.handoffPackages.list().map(pkg => pkg.packageId)
  const originalReplace = engine.coordination.replaceCoordinator.bind(engine.coordination)
  engine.coordination.replaceCoordinator = async () => {
    const error = new Error('协同台账暂不可用')
    error.httpStatus = 503
    error.i18n = { code: 'test.coord-unavailable' }
    throw error
  }
  await assert.rejects(() => engine.replaceCollaborationCoordinator(collab.id, {
    reason: '故障回滚', requestId: 'creq-rollback',
  }), /协同台账暂不可用/)
  engine.coordination.replaceCoordinator = originalReplace
  const restoredOld = engine.roles.instanceDetail(oldCoord)
  assert.notEqual(restoredOld.status, 'exited')
  assert.equal(restoredOld.replacedBy ?? null, null)
  assert.equal(restoredOld.writeRevokedAt ?? null, null)
  assert.equal(engine.coordination.collaborationView(collab.id).coordinatorInstanceId, oldCoord)
  assert.deepEqual(engine.roles.allInstances().map(item => item.id).sort(), instanceIds)
  assert.deepEqual(engine.handoffPackages.list().map(pkg => pkg.packageId), packageIds)
  // 旧身份在失败后仍可写，且重试同一 requestId 只产生一个继任与一个交接包
  await engine.roles.instanceAction(oldCoord, 'task.add', { title: '回滚后旧身份仍可写', status: 'waiting' }, { actor })
  const retried = await engine.replaceCollaborationCoordinator(collab.id, {
    reason: '故障回滚', requestId: 'creq-rollback',
  })
  assert.notEqual(retried.coordinatorInstanceId, oldCoord)
  assert.equal(engine.roles.allInstances().length, instanceIds.length + 1)
  assert.equal(engine.roles.instanceDetail(oldCoord).status, 'exited')
  assert.ok(retried.coordinatorHandoff?.packageRef?.packageId)
  assert.equal(engine.handoffPackages.list().length, packageIds.length + 1)
})

test('复核回归：角色台账写失败不留下可加载半包；已退出旧协调者同 requestId 重放复用继任', async t => {
  const { Engine } = await import('./engine.js')
  const root = await mkdtemp(join(tmpdir(), 'handoff-coord-replay-'))
  await mkdir(join(root, 'repo', 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'repo', 'docs/specs/use-cases/h.md'),
    '## UC-H 交接\nAC-H-1\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-H-1 | 一 | 场景 | 动作 | 预期 | 单测 |\n')
  await writeFile(join(root, 'live.json'), JSON.stringify({ enabled: false, repos: [{ id: 'web', name: 'Web', repo: join(root, 'repo') }] }))
  t.after(() => rm(root, { recursive: true, force: true }))
  const engine = new Engine({ stateDir: root, log: () => {} })
  await engine.load()
  engine.coordination.evaluateEvidence = input => ({ outcome: 'passed', goalId: input?.goalId ?? '', planId: input?.planId ?? '',
    planRevision: Number(input?.planRevision ?? 0), target: input?.target ?? '', acs: [] })
  const opened = await engine.openGoal({ objective: '协调重放目标', repo: 'web', env: 'uat' })
  const goalId = opened.id ?? opened.projection?.id ?? engine.goals.list()[0].id
  const collab = await engine.createCollaboration({ goalId, title: '协同重放' })
  const oldCoord = engine.coordination.collaborationView(collab.id).coordinatorInstanceId
  const oldInstance = engine.roles.allInstances().find(item => item.id === oldCoord)
  const packageIds = engine.handoffPackages.list().map(pkg => pkg.packageId)
  const originalSave = engine.roles.save.bind(engine.roles)
  engine.roles.save = async () => { throw new Error('岗位台账写入失败') }
  await assert.rejects(() => engine.roles.instanceAction(oldCoord, 'replace', {
    roleId: oldInstance.roleId, roleVersion: oldInstance.roleVersion, collaborationId: collab.id,
    requestId: 'creq-save-fail', reason: '写入失败',
  }, { actor }), /岗位台账写入失败/)
  engine.roles.save = originalSave
  assert.notEqual(engine.roles.instanceDetail(oldCoord).status, 'exited')
  assert.deepEqual(engine.handoffPackages.list().map(pkg => pkg.packageId), packageIds)
  // 模拟 roles 已提交但 coordination 未提交的中断态，同 requestId 重放应复用已有继任者与包
  await engine.roles.instanceAction(oldCoord, 'replace', {
    roleId: oldInstance.roleId, roleVersion: oldInstance.roleVersion, collaborationId: collab.id,
    requestId: 'creq-partial', reason: '协调者替换',
  }, { actor })
  const partial = engine.roles.instanceDetail(oldCoord)
  assert.equal(partial.status, 'exited')
  assert.ok(partial.replacedBy)
  const packageIdsAfterReplace = engine.handoffPackages.list().map(pkg => pkg.packageId)
  const instancesAfterReplace = engine.roles.allInstances().map(item => item.id).sort()
  const converged = await engine.replaceCollaborationCoordinator(collab.id, {
    reason: '协调者替换', requestId: 'creq-partial',
  })
  assert.equal(converged.coordinatorInstanceId, partial.replacedBy)
  assert.deepEqual(engine.roles.allInstances().map(item => item.id).sort(), instancesAfterReplace)
  assert.deepEqual(engine.handoffPackages.list().map(pkg => pkg.packageId), packageIdsAfterReplace)
  assert.ok(converged.coordinatorHandoff?.packageRef?.packageId)
})

test('摘要对 undefined 字段持久化前后保持一致，校验不因 JSON 归一化失败', () => {
  const pkg = buildHandoffPackage({ ...baseContent, requestId: undefined, extraUndefined: undefined })
  const reloaded = JSON.parse(JSON.stringify(pkg))
  assert.equal(handoffDigest(reloaded), pkg.digest)
  assert.equal(validateHandoffPackage(reloaded).ok, true)
})

test('复核回归：旧身份被撤销后所有写入动作拒绝，写入按当前身份校验所有权代号', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'handoff-revoke-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new RoleStore({ stateDir: dir })
  await store.load()
  const old = await store.createInstance({ roleId: 'role-builtin-implementer', goalId: 'G-1', name: '旧实例' }, { actor })
  await store.instanceAction(old.id, 'activate', {}, { actor })
  const successor = await store.createInstance({ roleId: 'role-builtin-implementer', goalId: 'G-1', name: '继任实例' }, { actor })
  const claimed = await store.claimHandoffOwnership(successor.id, { packageId: 'HP-REVOKE', fromInstanceId: old.id, epoch: 1 })
  assert.equal(claimed.advanced, true)
  assert.ok(store.allInstances().find(item => item.id === old.id).writeRevokedAt)

  const revokedWrites = [
    ['activate', {}],
    ['scope.bind', { goalId: 'G-1' }],
    ['rename', { name: '旧身份改名' }],
    ['task.add', { title: '旧身份新任务' }],
    ['task.update', { taskId: 'T-404', status: 'ready' }],
    ['run.record', { run: { id: 'R-404' } }],
  ]
  for (const [action, payload] of revokedWrites) {
    await assert.rejects(() => store.instanceAction(old.id, action, payload, { actor }),
      error => error.httpStatus === 409 && error.i18n?.code === 'roles.instance-revoked', `${action} 应拒绝旧身份`)
  }

  const current = store.allInstances().find(item => item.id === successor.id)
  const staleEpoch = Number(current.ownershipEpoch ?? 0) - 1
  for (const [action, payload] of revokedWrites) {
    await assert.rejects(() => store.instanceAction(successor.id, action, { ...payload, expectedEpoch: staleEpoch }, { actor }),
      error => error.httpStatus === 409 && error.i18n?.code === 'roles.stale-owner', `${action} 应拒绝过期代号`)
  }
  await store.instanceAction(successor.id, 'scope.bind', { goalId: 'G-2', expectedEpoch: current.ownershipEpoch }, { actor })
  await store.instanceAction(successor.id, 'rename', { name: '新名字', expectedEpoch: current.ownershipEpoch }, { actor })
  const added = await store.instanceAction(successor.id, 'task.add', { title: '继任任务', expectedEpoch: current.ownershipEpoch }, { actor })
  assert.ok(added.tasks.some(task => task.title === '继任任务'))
})

test('交接允许缺失或迟到的 Token 统计，仍拒绝预留状态变化', () => {
  const entry = { id: 'r', kind: 'worker', state: 'reserved' }
  const limits = { tokens: 0, agentRuns: 2 }
  const pkg = buildHandoffPackage({ ...baseContent, context: { bridge: { budget: { limitTokens: 0 } } },
    budget: { reservations: [entry], counts: {}, limits, accountingHolds: [] }, instanceBudget: { limits } })
  assert.deepEqual(pkg.budget.limits, { agentRuns: 2 })
  assert.deepEqual(pkg.instanceBudget.limits, { agentRuns: 2 })
  assert.equal(pkg.context.bridge.budget, undefined)
  assert.equal(limits.tokens, 0, '构建新包不能改写旧快照')
  assert.equal(verifyHandoffPackage(pkg).ok, true)
  assert.equal(checkHandoffFreshness(pkg, { reservations: [{ ...entry, tokens: 999 }] }).ok, true)
  assert.equal(checkHandoffFreshness(pkg, { reservations: [{ ...entry, state: 'unknown' }] }).ok, false)
})
