import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CrossBackendBridge, buildTaskPackage, checkHandoffAcceptance, exchangeEvidence,
} from './cross-backend-bridge.js'
import {
  emptyWorkflowState, reserveAttemptInState, settleAttemptInState, reconcileAttemptInState,
} from './workflow-store.js'
import { poolStatus } from './concurrency.js'
import { installLegacyDecisionDefaults } from './legacy-decision-defaults.js'

installLegacyDecisionDefaults()
const actor = { kind: 'local-operator', id: 'local-operator' }

async function engineFixture(t) {
  const { Engine } = await import('./engine.js')
  const root = await mkdtemp(join(tmpdir(), 'bridge-wiring-'))
  await mkdir(join(root, 'repo', 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'repo', 'docs/specs/use-cases/one.md'),
    '## UC-ONE 一\nAC-ONE-1\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-ONE-1 | 一 | 场景 | 动作 | 预期 | 单测 |\n')
  const repo = { id: 'web', name: 'Web', repo: join(root, 'repo') }
  await writeFile(join(root, 'live.json'), JSON.stringify({ enabled: false, repos: [repo] }))
  const engine = new Engine({ stateDir: root, log: () => {} })
  await engine.load()
  engine.coordination.evaluateEvidence = input => ({ outcome: 'passed', goalId: input?.goalId ?? '',
    planId: input?.planId ?? '', planRevision: Number(input?.planRevision ?? 0), target: input?.target ?? '',
    acs: [{ acId: 'AC-ONE-1', state: 'passed', validity: 'current', evidenceRefs: [] }] })
  const opened = await engine.openGoal({ objective: '跨后端桥目标', repo: 'web', env: 'uat' })
  const goalId = opened.id ?? opened.projection?.id ?? engine.goals.list()[0].id
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, engine, goalId }
}

async function plannedCollab(engine, goalId) {
  const collab = await engine.createCollaboration({ goalId, title: '跨后端协同' })
  const planned = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '初始计划', tasks: [{ key: 't1', title: '实现', roleId: 'role-builtin-investigator', proposedInstance: { name: '执行者' } }],
  })
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: planned.proposedPlan.id })
  return { collab, adopted, taskId: adopted.currentPlan.tasks[0].id, memberId: adopted.currentPlan.tasks[0].instanceId }
}

function packageInput(overrides = {}) {
  return {
    packageId: 'pkg-w-1', goalId: 'G-1', planId: 'P-1', planRevision: 1,
    taskId: 'T-1', taskVersion: 1, instructionsEffective: '实现跨后端桥',
    permissions: { allowTools: ['read'], denyTools: ['deploy'], writeRoots: ['ebs'], network: 'none' },
    toolConstraints: { requiredTools: ['read'], enforcement: 'enforced' },
    budget: { limitTokens: 1000, usedTokens: 100, reservedTokens: 0, reservationId: 'res-1' },
    evidenceRefs: ['gate:1'],
    sender: { instanceId: 'A-1', backend: 'dsh', botId: 'bot-1', runId: 'R-1', roleId: 'role-1', roleVersion: 1 },
    target: { goalId: 'G-1', collaborationId: 'C-1', planId: 'P-1', planRevision: 1, contractRevision: 1, target: 'tgt-1' },
    ...overrides,
  }
}

test('AC-CROSS-BACKEND-BRIDGE-01 普通协同消息默认拒绝伪造来源，合法消息落账权威 origin', async t => {
  const { engine, goalId } = await engineFixture(t)
  const { collab, memberId } = await plannedCollab(engine, goalId)
  const coordinatorId = collab.coordinator.id
  // ordinary message path must reject payload-declared origin/backend that differs from authority
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: memberId, toInstanceId: coordinatorId, kind: 'note', body: '伪造来源', origin: { backend: 'codex' },
  }), e => e.httpStatus === 403 && e.i18n?.code === 'bridge.refused.forged-origin')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: memberId, toInstanceId: coordinatorId, kind: 'note', body: '伪造运行', runId: 'R-forged',
  }), e => e.httpStatus === 403 && e.i18n?.code === 'bridge.refused.forged-origin')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: memberId, toInstanceId: coordinatorId, kind: 'note', body: '越目标', goalId: 'G-other',
  }), e => e.httpStatus === 403 && e.i18n?.code === 'bridge.refused.cross-goal')
  const sent = await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: memberId, toInstanceId: coordinatorId, kind: 'note', body: '合法消息', clientId: 'w-msg-1',
  })
  const message = sent.messages.find(item => item.clientId === 'w-msg-1')
  assert.ok(message.origin, '消息必须带服务端绑定的 origin')
  assert.equal(message.origin.instanceId, memberId)
  assert.equal(message.origin.backend, 'dsh')
  assert.ok(message.origin.runId)
  assert.equal(message.originStatus, 'verified')
})

test('AC-CROSS-BACKEND-BRIDGE-01 exchangeEvidence 缺任务包/缺权威字段默认拒绝', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-origin-red-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new (await import('./coordination.js')).CoordinationStore({ stateDir: join(dir, 'coord') })
  await store.load()
  const created = await store.createCollaboration({ goalId: 'G-1', title: '拒绝缺包', coordinatorInstanceId: 'A-9' })
  const collabId = created.id ?? created.collaboration?.id ?? store.listViews()[0].id
  const collab = store.collaborationView(collabId)
  const authoritative = { instanceId: 'A-1', backend: 'dsh', botId: 'bot-1', runId: 'R-1', roleId: 'role-1', roleVersion: 1 }
  const current = { goalId: 'G-1', collaborationId: collabId, planId: collab.currentPlanId ?? null, planRevision: collab.currentPlanRevision ?? 0, target: '' }
  await assert.rejects(() => exchangeEvidence({ store, collabId, actor, current, authoritative, input: {
    kind: 'note', body: '无任务包', evidenceRefs: ['gate:1'], clientId: 'ev-red-1',
  } }), e => e.httpStatus === 409 && e.i18n?.code === 'bridge.invalid-package')
  const pkg = buildTaskPackage(packageInput({ target: { ...packageInput().target, collaborationId: collabId } }))
  await assert.rejects(() => exchangeEvidence({ store, collabId, actor, current, authoritative: { instanceId: 'A-1', runId: 'R-1' }, input: {
    kind: 'note', body: '缺权威字段', evidenceRefs: ['gate:1'], clientId: 'ev-red-2', taskPackage: pkg,
  } }), e => e.httpStatus === 403 && e.i18n?.code === 'bridge.refused.forged-origin')
})

test('AC-CROSS-BACKEND-BRIDGE-02 工具降级生产接线生成新计划修订与 grant，旧包失效', async t => {
  const { engine, goalId } = await engineFixture(t)
  const { collab, adopted, memberId } = await plannedCollab(engine, goalId)
  const member = engine.roles.allInstances().find(item => item.id === memberId)
  engine.state.runs.push({ id: 'R-cli-1', instanceId: memberId,
    worker: { backend: 'codex', origin: { backend: 'codex', runId: 'R-cli-1', instanceId: memberId,
      roleId: member.roleId, roleVersion: member.roleVersion } } })
  const currentRevision = adopted.currentPlan.revision ?? 1
  const pkg = buildTaskPackage(packageInput({
    packageId: 'pkg-cli-1', goalId, planId: adopted.currentPlan.id, planRevision: currentRevision,
    permissions: { allowTools: ['read'], denyTools: [], writeRoots: [], network: 'none' },
    toolConstraints: { requiredTools: ['read'], enforcement: 'enforced' },
    sender: { instanceId: memberId, backend: 'codex', botId: 'codex', runId: 'R-cli-1', roleId: member.roleId, roleVersion: member.roleVersion },
    target: { goalId, collaborationId: collab.id, planId: adopted.currentPlan.id, planRevision: currentRevision, contractRevision: 0, target: collab.id },
  }))
  await assert.rejects(() => engine.bridgeToolDowngrade(collab.id, {
    taskPackage: pkg, confirmed: true, reason: '未入账任务包',
  }), e => e.httpStatus === 403 && e.i18n?.code === 'bridge.refused.forged-origin')
  await engine.bridge.createTaskPackage(pkg)
  await assert.rejects(() => engine.bridgeToolDowngrade(collab.id, {
    taskPackage: pkg, confirmed: false, reason: '未确认',
  }), e => e.httpStatus === 409)
  const result = await engine.bridgeToolDowngrade(collab.id, {
    taskPackage: pkg, confirmed: true, reason: 'CLI 无法强制工具白名单', actor: { kind: 'admin', id: 'forged-admin' },
  })
  const newRevision = result.revision
  assert.ok(Number.isInteger(newRevision) && newRevision > currentRevision, '降级必须生成新的计划修订')
  const current = engine.coordination.collaborationView(collab.id)
  assert.equal(current.plans.find(plan => plan.id === current.currentPlanId).revision, newRevision)
  const grant = engine.bridge.getGrant(pkg.packageId, pkg.planId, newRevision)
  assert.ok(grant, '必须落账 grant')
  assert.equal(grant.grantedBy, 'local-operator')
  assert.equal(grant.confirmedBy, 'local-operator')
  await assert.rejects(() => engine.bridge.recordAttempt({
    attemptId: 'att-old', requestKey: 'req-old', packageId: pkg.packageId, taskPackage: pkg, reservationId: 'res-1',
  }), e => e.httpStatus === 409 && e.i18n?.code === 'bridge.refused.stale-version')
})

test('AC-CROSS-BACKEND-BRIDGE-02 成功尝试结清、unknown 占池与显式核对释放真实预留', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-lifecycle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bridge = new CrossBackendBridge({ stateDir: dir })
  await bridge.load()
  await bridge.createTaskPackage(packageInput())
  await bridge.recordAttempt({ attemptId: 'att-ok', requestKey: 'req-ok', packageId: 'pkg-w-1', reservationId: 'res-ok' })
  const consumed = await bridge.finishAttempt({ attemptId: 'att-ok', requestId: 'fin-1', outcome: 'consumed', reason: 'worker 已确认退出' })
  assert.equal(consumed.attempt.state, 'consumed')

  const state = emptyWorkflowState('G-1')
  assert.equal(reserveAttemptInState(state, { id: 'res-unknown', nodeId: 'N-1', kind: 'worker', tokens: 50, goalId: 'G-1', ticketId: 'T-1', runId: 'R-1' }).ok, true)
  assert.equal(settleAttemptInState(state, { id: 'res-unknown', outcome: 'unknown', tokens: 0 }).ok, true)
  const calls = []
  const workflowStore = {
    state,
    async reconcileAttempt(args = {}) {
      calls.push(args)
      return reconcileAttemptInState(state, { ...args, at: '2026-12-20T00:00:00.000Z' })
    },
  }
  const { engine } = await engineFixture(t)
  engine.goals.workflowFor = async () => workflowStore
  await engine.bridge.load()
  await engine.bridge.createTaskPackage(packageInput({ goalId: 'G-1' }))
  await engine.bridge.recordAttempt({ attemptId: 'att-unknown', requestKey: 'req-unknown', goalId: 'G-1', packageId: 'pkg-w-1', reservationId: 'res-unknown' })
  await engine.bridge.markUnknownExit({ attemptId: 'att-unknown', requestKey: 'req-unknown', reason: '退出未确认' })
  const before = poolStatus({ goalId: 'G-1', workflowStore, config: { executor: { maxConcurrent: 1 } } })
  assert.equal(before.active, 1)
  assert.equal(before.occupants.some(item => item.state === 'unknown'), true)
  const reconciled = await engine.bridgeReconcile({
    attemptId: 'att-unknown', requestId: 'rc-real-1', outcome: 'released', reason: '人工确认已退出', goalId: 'G-1', expectedRevision: 2,
  })
  assert.equal(reconciled.attempt.state, 'released')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, 'res-unknown', '核对必须按 attempt.reservationId 而不是 requestKey 调用 workflow-store')
  assert.equal(calls[0].decisionRef, 'rc-real-1')
  assert.equal(calls[0].actor.id, 'local-operator')
  assert.equal(state.budget.reservations.find(item => item.id === 'res-unknown').state, 'released')
  const after = poolStatus({ goalId: 'G-1', workflowStore, config: { executor: { maxConcurrent: 1 } } })
  assert.equal(after.active, 0)
})

test('AC-CROSS-BACKEND-BRIDGE-02 接手严格校验权限/预留且拒绝不落回执', async t => {
  const { engine } = await engineFixture(t)
  const old = await engine.roles.createInstance({ roleId: 'role-builtin-implementer', goalId: 'G-000001', name: '旧实例' }, { actor })
  await engine.instanceAction(old.id, 'activate', {})
  const replaced = await engine.instanceAction(old.id, 'replace', { reason: '换后端', requestId: 'req-w-1' })
  const ref = replaced.handoff.packageRef
  const pkg = engine.handoffPackages.get(ref.packageId)
  const resId = pkg.budget?.reservations?.[0]?.id ?? 'res-missing'
  const baseBridge = {
    permissions: { allowTools: ['deploy'], denyTools: [], writeRoots: ['/'], network: 'full' },
    parentPermissions: { allowTools: ['read'], denyTools: ['deploy'], writeRoots: ['ebs'], network: 'restricted' },
    budget: { limitTokens: 100, usedTokens: 0, reservedTokens: 0, requestedTokens: 10 },
    reservation: { id: resId, state: 'reserved' },
    runId: 'R-new-1',
  }
  await assert.rejects(() => engine.loadHandoffPackage({
    packageId: ref.packageId, digest: ref.digest, instanceId: replaced.instance.id, bridge: baseBridge,
  }), e => e.httpStatus === 403 && e.i18n?.code === 'bridge.handoff.permission-exceeded')
  assert.equal(engine.handoffPackages.get(ref.packageId).receipts?.length ?? engine.handoffPackages.receipts?.[ref.packageId]?.length ?? 0, 0,
    '被拒绝的接手不得落回执')
  const acceptInput = {
    packageId: ref.packageId, digest: ref.digest, toInstanceId: replaced.instance.id, runId: 'R-1',
    permissions: { allowTools: ['read'], denyTools: ['deploy'], writeRoots: ['ebs'], network: 'none' },
    parentPermissions: pkg.context.permissions,
    budget: { limitTokens: 1000, usedTokens: 100, reservedTokens: 0, requestedTokens: 10 },
    reservation: { id: resId, state: 'reserved' },
  }
  assert.throws(() => checkHandoffAcceptance({ package: pkg,
    ...acceptInput, permissions: undefined }), e => e.httpStatus === 403 && e.i18n?.code === 'bridge.handoff.permission-exceeded')
  assert.throws(() => checkHandoffAcceptance({ package: pkg,
    ...acceptInput, digest: undefined }), e => e.httpStatus === 409 && e.i18n?.code === 'handoff.digest-mismatch')
  // 默认生成的持久交接包（无 payload.bridge）也必须走完整权限/预留校验并幂等登记。
  const defaultAccepted = await engine.loadHandoffPackage({
    packageId: ref.packageId, digest: ref.digest, instanceId: replaced.instance.id, runId: 'R-default-1',
  })
  assert.ok(defaultAccepted.receipt ?? defaultAccepted.acceptance ?? defaultAccepted.receipts, '默认交接包应返回接手回执')
  const receiptAfterFirst = engine.handoffPackages.get(ref.packageId).receipts?.length ?? 0
  const defaultAgain = await engine.loadHandoffPackage({
    packageId: ref.packageId, digest: ref.digest, instanceId: replaced.instance.id, runId: 'R-default-1',
  })
  assert.ok(defaultAgain, '同摘要同 runId 重复加载应幂等复用回执')
  assert.equal(engine.handoffPackages.get(ref.packageId).receipts?.length ?? 0, receiptAfterFirst, '重复加载不得追加回执')
  await assert.rejects(() => engine.loadHandoffPackage({
    packageId: ref.packageId, digest: ref.digest, instanceId: replaced.instance.id, runId: 'R-default-2',
  }), e => e.httpStatus === 409 && e.i18n?.code === 'bridge.handoff.duplicate')
})

test('AC-CROSS-BACKEND-BRIDGE-01 真实 HTTP 路由拒绝伪造身份字段并允许服务端绑定来源', async t => {
  const { apply } = await import('../../index.js')
  const root = await mkdtemp(join(tmpdir(), 'bridge-route-'))
  await writeFile(join(root, 'live.json'), JSON.stringify({ enabled: false,
    repos: [{ id: 'web', name: 'Web', repo: join(root, 'repo') }] }))
  const disposers = []
  const context = {
    effect(callback) { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose) },
    webServer: { register(route) { context.handler = route.handler; return () => { context.handler = undefined } } },
    logger: { info() {}, warn() {}, error() {} }, handler: undefined,
  }
  await apply(context, { stateDir: root })
  t.after(async () => {
    for (const dispose of disposers.reverse()) { try { dispose() } catch { /* already disposed */ } }
    await rm(root, { recursive: true, force: true })
  })
  const call = async (method, path, body, peer) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const out = { status: 0, json: undefined }
    const req = { method, url: path,
      headers: { host: '127.0.0.1:56897', 'x-superagent-request': '1' },
      async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk } }
    const res = { writeHead(status) { out.status = status },
      end(text) { try { out.json = text ? JSON.parse(String(text)) : undefined } catch { out.json = undefined } } }
    await context.handler(req, res, peer)
    return out
  }
  const opened = await call('POST', '/superagent/api/engine/goals', { draft: { objective: '路由桥目标', repo: 'web' } })
  assert.equal(opened.status, 200, JSON.stringify(opened.json))
  const goalId = opened.json.goal?.id ?? opened.json.id
  const created = await call('POST', '/superagent/api/engine/collaborations', { goalId, title: '路由协同' })
  assert.equal(created.status, 200, JSON.stringify(created.json))
  const collabId = created.json.id
  const forged = await call('POST', `/superagent/api/engine/collaboration/${collabId}/action`, {
    action: 'message.add',
    payload: { kind: 'note', body: '伪造字段', instanceId: 'A-forged', runId: 'R-forged' },
  })
  assert.equal(forged.status, 409, JSON.stringify(forged.json))
  assert.equal(forged.json.errorI18n?.code, 'decision.forged-identity')
  const sent = await call('POST', `/superagent/api/engine/collaboration/${collabId}/action`, {
    action: 'message.add',
    payload: { kind: 'note', body: '操作员消息', clientId: 'route-msg-1' },
  })
  assert.equal(sent.status, 200, JSON.stringify(sent.json))
  const detail = await call('GET', `/superagent/api/engine/collaboration/${collabId}`)
  assert.equal(detail.status, 200)
  const message = (detail.json.messages ?? []).find(item => item.clientId === 'route-msg-1')
  assert.ok(message?.origin, '真实路由落账普通消息也必须带服务端绑定 origin')
  assert.equal(message.origin.backend, 'panel')
  assert.equal(message.originStatus, 'verified')
  // 真实路由把认证 peer 透传给实例创建/协同消息：别的 peer 不能冒用该实例获得 verified origin。
  const peerA = { id: 'route-peer-a', name: '甲' }
  const peerB = { id: 'route-peer-b', name: '乙' }
  const inst = await call('POST', '/superagent/api/engine/instances', {
    roleId: 'role-builtin-investigator', goalId, collaborationId: collabId,
    scope: { goalId, collaborationId: collabId }, name: '路由成员',
  }, peerA)
  assert.equal(inst.status, 200, JSON.stringify(inst.json))
  const instId = inst.json.instance?.id ?? inst.json.id
  const forgedPeer = await call('POST', `/superagent/api/engine/collaboration/${collabId}/action`, {
    action: 'message.add',
    payload: { fromInstanceId: instId, kind: 'note', body: '跨 peer 冒充', clientId: 'route-forge-peer' },
  }, peerB)
  assert.equal(forgedPeer.status, 403, JSON.stringify(forgedPeer.json))
  assert.equal(forgedPeer.json.errorI18n?.code, 'bridge.refused.forged-origin')
  const ownPeer = await call('POST', `/superagent/api/engine/collaboration/${collabId}/action`, {
    action: 'message.add',
    payload: { fromInstanceId: instId, kind: 'note', body: '本人 peer 消息', clientId: 'route-own-peer' },
  }, peerA)
  assert.equal(ownPeer.status, 200, JSON.stringify(ownPeer.json))
  const detailPeer = await call('GET', `/superagent/api/engine/collaboration/${collabId}`)
  const peerMessage = (detailPeer.json.messages ?? []).find(item => item.clientId === 'route-own-peer')
  assert.equal(peerMessage?.origin?.instanceId, instId)
  assert.equal(peerMessage?.originStatus, 'verified')
})

test('AC-CROSS-BACKEND-BRIDGE-02 复核反例：协调者替换生产路径经 acceptHandoff 校验权限与预留且失败不落回执', async t => {
  const { engine, goalId } = await engineFixture(t)
  const collab = await engine.createCollaboration({ goalId, title: '替换校验协同' })
  const oldCoord = collab.coordinator.id
  const packageIds = engine.handoffPackages.list().map(pkg => pkg.packageId)
  const originalReplace = engine.coordination.replaceCoordinator.bind(engine.coordination)
  let replaceCalls = 0
  engine.coordination.replaceCoordinator = async (...args) => {
    replaceCalls += 1
    return originalReplace(...args)
  }
  // 越权/篡改预留的接手请求必须在切换协调者之前被 acceptHandoff 拒绝，且不得自动降级或改写包。
  await assert.rejects(() => engine.replaceCollaborationCoordinator(collab.id, {
    reason: '越权替换', requestId: 'creq-forged-perm',
    bridge: { permissions: { allowTools: ['deploy'], denyTools: [], writeRoots: ['/'], network: 'full' } },
  }), e => [403, 409].includes(e.httpStatus))
  assert.equal(replaceCalls, 0, '被拒绝的接手不得切换协调者')
  assert.equal(engine.coordination.collaborationView(collab.id).coordinatorInstanceId, oldCoord)
  assert.deepEqual(engine.handoffPackages.list().map(pkg => pkg.packageId), packageIds, '被拒绝的替换不得遗留交接包')
  await assert.rejects(() => engine.replaceCollaborationCoordinator(collab.id, {
    reason: '篡改预留替换', requestId: 'creq-forged-reservation',
    bridge: { reservation: { id: "forged", state: "reserved" } },
  }), e => e.httpStatus === 409)
  assert.equal(replaceCalls, 0)
  // 协同台账失败时，已接受的交接回执与登记必须回滚，重试才收敛为一次接手与一次登记。
  engine.coordination.replaceCoordinator = async () => {
    const error = new Error('协同台账暂不可用')
    error.httpStatus = 503
    error.i18n = { code: 'test.coord-unavailable' }
    throw error
  }
  await assert.rejects(() => engine.replaceCollaborationCoordinator(collab.id, {
    reason: '故障回滚', requestId: 'creq-accept-rollback',
  }), /协同台账暂不可用/)
  engine.coordination.replaceCoordinator = async (...args) => {
    replaceCalls += 1
    return originalReplace(...args)
  }
  assert.equal(engine.bridge.list().receipts.length, 0, '失败替换不得留下 bridge 接手回执/登记')
  assert.deepEqual(engine.handoffPackages.list().map(pkg => pkg.packageId), packageIds)
  assert.deepEqual(engine.roles.allInstances().map(item => item.id).sort(), [oldCoord].sort())
  const applied = await engine.replaceCollaborationCoordinator(collab.id, {
    bridge: { budget: { limitTokens: 0, usedTokens: 500, reservedTokens: 100, requestedTokens: 999999 } },
    reason: '故障回滚', requestId: 'creq-accept-rollback',
  })
  assert.notEqual(applied.coordinatorInstanceId, oldCoord)
  const ref = applied.coordinatorHandoff?.packageRef
  const receipt = engine.bridge.getReceipt(ref.packageId, applied.coordinatorInstanceId)
  assert.ok(receipt, '成功替换必须留下 acceptHandoff 回执')
  assert.equal(receipt.packageId, ref.packageId)
  assert.equal(receipt.instanceId, applied.coordinatorInstanceId)
  const chargeKey = `${receipt.reservationId}|${receipt.runId}`
  assert.ok(engine.bridge.getCharge(chargeKey), '成功接手必须按原预留幂等登记')
  const chargeCount = Object.keys(engine.bridge.ledger.charges).length
  const receiptCount = engine.bridge.list().receipts.length
  const replayed = await engine.replaceCollaborationCoordinator(collab.id, {
    reason: '故障回滚', requestId: 'creq-accept-rollback',
  })
  assert.equal(replayed.coordinatorInstanceId, applied.coordinatorInstanceId)
  assert.equal(Object.keys(engine.bridge.ledger.charges).length, chargeCount, '重放不得重复登记')
  assert.equal(engine.bridge.list().receipts.length, receiptCount, '重放不得重复落回执')
})

test('AC-CROSS-BACKEND-BRIDGE-01 复核反例：认证 actor 绑定实例，跨 actor 冒用 fromInstanceId 被拒绝', async t => {
  const { engine, goalId } = await engineFixture(t)
  const peerA = { id: 'peer-a', name: '甲' }
  const peerB = { id: 'peer-b', name: '乙' }
  const collab = await engine.createCollaboration({ goalId, title: '身份绑定协同' }, { peer: peerA })
  const planned = await engine.collaborationAction(collab.id, 'plan.propose', {
    title: '绑定计划', tasks: [{ key: 't1', title: '实现', roleId: 'role-builtin-investigator', proposedInstance: { name: '成员' } }],
  }, { peer: peerA })
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', { planId: planned.proposedPlan.id }, { peer: peerA })
  const memberId = adopted.currentPlan.tasks[0].instanceId
  const coordinatorId = collab.coordinator.id
  // 任意已认证 peer 不能仅凭已有实例 id 获得 verified origin。
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: memberId, kind: 'note', body: '冒充成员',
  }, { peer: peerB }), e => e.httpStatus === 403 && e.i18n?.code === 'bridge.refused.forged-origin')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: coordinatorId, kind: 'note', body: '冒充协调者',
  }, { peer: peerB }), e => e.httpStatus === 403 && e.i18n?.code === 'bridge.refused.forged-origin')
  await assert.rejects(() => engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: memberId, kind: 'note', body: '未认证冒用',
  }), e => e.httpStatus === 403 && e.i18n?.code === 'bridge.refused.forged-origin')
  // 仅创建/绑定该实例的认证 actor 可以发送，且 origin 仍由服务端权威记录生成。
  const sent = await engine.collaborationAction(collab.id, 'message.add', {
    fromInstanceId: memberId, kind: 'note', body: '本人消息', clientId: 'peer-a-member-msg',
  }, { peer: peerA })
  const message = sent.messages.find(item => item.clientId === 'peer-a-member-msg')
  assert.ok(message?.origin)
  assert.equal(message.origin.instanceId, memberId)
  assert.equal(message.originStatus, 'verified')
})

test('AC-CROSS-BACKEND-BRIDGE-02 复核反例：替换重放分支接手失败回滚所有权且同 requestId 重试收敛', async t => {
  const { engine, goalId } = await engineFixture(t)
  const collab = await engine.createCollaboration({ goalId, title: '重放失败协同' })
  const oldCoord = collab.coordinator.id
  const oldInstance = engine.roles.allInstances().find(item => item.id === oldCoord)
  await engine.roles.instanceAction(oldCoord, 'replace', {
    roleId: oldInstance.roleId, roleVersion: oldInstance.roleVersion, collaborationId: collab.id,
    requestId: 'creq-replay-fail', reason: '协调者替换',
  }, { actor })
  const partial = engine.roles.instanceDetail(oldCoord)
  assert.equal(partial.status, 'exited')
  const successorId = partial.replacedBy
  assert.ok(successorId)
  const originalReplace = engine.coordination.replaceCoordinator.bind(engine.coordination)
  engine.coordination.replaceCoordinator = async () => {
    const error = new Error('协同台账暂不可用')
    error.httpStatus = 503
    error.i18n = { code: 'test.coord-unavailable' }
    throw error
  }
  await assert.rejects(() => engine.replaceCollaborationCoordinator(collab.id, {
    reason: '协调者替换', requestId: 'creq-replay-fail',
  }), /协同台账暂不可用/)
  engine.coordination.replaceCoordinator = originalReplace
  assert.equal(engine.bridge.list().receipts.length, 0, '重放失败不得遗留接手回执')
  const successorAfterFailure = engine.roles.instanceDetail(successorId)
  assert.equal(successorAfterFailure.loadedHandoffPackageId ?? null, null)
  const retried = await engine.replaceCollaborationCoordinator(collab.id, {
    reason: '协调者替换', requestId: 'creq-replay-fail',
  })
  assert.equal(retried.coordinatorInstanceId, successorId)
  const ref = retried.coordinatorHandoff?.packageRef
  const receipt = engine.bridge.getReceipt(ref.packageId, successorId)
  assert.ok(receipt, '重试成功必须落一次接手回执')
  assert.equal(engine.bridge.list().receipts.length, 1)
})
