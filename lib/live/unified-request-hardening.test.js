import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GoalStore } from './goals.js'
import { guardDecision, buildDecisionIdentity, DECISION_REQUESTS_FILE } from './decision-request.js'
import { withDecisionLock, reclaimStaleLock, DECISION_LOCK_FILE } from './decision-lock.js'

const SPEC = [
  '## UC-ORD 下单',
  'AC-ORD-001 AC-ORD-002 AC-ORD-005',
  '',
  '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| AC-ORD-001 | 提交订单 | 正常 | 点击 | 生成订单 | 单测 |',
  '| AC-ORD-002 | 库存校验 | 缺货 | 点击 | 提示缺货 | 单测 |',
  '| AC-ORD-005 | 人工确认 | 现场 | 验收 | 通过 | 人工 |',
].join('\n')

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'unified-hard-'))
  await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC)
  const stateDir = join(root, 'state')
  await mkdir(join(stateDir, 'artifacts'), { recursive: true })
  await writeFile(join(stateDir, 'artifacts', `gate-fixture-00000000-${'0'.repeat(64)}.log`), 'ok\n')
  const store = new GoalStore({ stateDir })
  await store.load()
  t.after(() => rm(root, { recursive: true, force: true }))
  const legacyConfig = { repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'] }], defaultRepo: 'web' }
  const wfConfig = { repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }], defaultRepo: 'web' }
  const open = async objective => store.open(await store.addDraft({ objective, repo: 'web', env: 'uat', scope: [] }, { repos: [{ id: 'web' }] }), wfConfig)
  const openLegacy = async objective => store.open(await store.addDraft({ objective, repo: 'web', env: 'uat', scope: [] }, { repos: [{ id: 'web' }] }), legacyConfig)
  return { root, store, open, openLegacy, stateDir }
}

test('AC-UNIFIED-REQUEST-ID-01 守卫 fail-closed：缺 requestId/缺快照/伪造身份拒绝并留痕', async t => {
  const { store, stateDir } = await fixture(t)
  let applied = 0
  await assert.rejects(() => guardDecision({
    stateDir, goalId: 'G-1', action: 'ac.confirm', payload: { acId: 'AC-1', result: 'passed', expectedRevision: 1, expectedTarget: 'abc1234' },
    apply: async () => { applied += 1; return { ok: true } },
  }), error => error.httpStatus === 409 && error.i18n?.code === 'decision.request-key-required')
  await assert.rejects(() => guardDecision({
    stateDir, goalId: 'G-1', action: 'ac.confirm', requestKey: 'k-miss-snap',
    payload: { acId: 'AC-1', result: 'passed' },
    apply: async () => { applied += 1; return { ok: true } },
  }), error => error.httpStatus === 409 && error.i18n?.code === 'decision.snapshot-missing')
  await assert.rejects(() => guardDecision({
    stateDir, goalId: 'G-1', action: 'ac.confirm', requestKey: 'k-forged',
    payload: { acId: 'AC-1', result: 'passed', expectedRevision: 1, expectedTarget: 'abc1234',
      actor: { kind: 'admin', id: 'forged' }, source: 'forged-channel' },
    apply: async () => { applied += 1; return { ok: true } },
  }), error => error.httpStatus === 409 && error.i18n?.code === 'decision.forged-identity')
  assert.equal(applied, 0)
  const rows = await store.staleArchive.list({ goalId: 'G-1' })
  assert.ok(rows.some(row => row.reasonCode === 'request-key-missing'))
  assert.ok(rows.some(row => row.reasonCode === 'snapshot-missing' && row.requestKey === 'k-miss-snap'))
  const forged = rows.find(row => row.reasonCode === 'forged-identity' && row.requestKey === 'k-forged')
  assert.ok(forged)
  assert.ok(!JSON.stringify(forged).includes('forged-channel'))
  let registry = { entries: [] }
  try { registry = JSON.parse(await readFile(join(stateDir, DECISION_REQUESTS_FILE), 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
  assert.equal(registry.entries.length, 0)
})

test('AC-UNIFIED-REQUEST-ID-01 遗留 confirmAc / 补证 / 验收导入统一走守卫且旧版或异内容 409 留痕', async t => {
  const { store, open, openLegacy } = await fixture(t)
  const goal = await openLegacy('遗留 AC 与补证')
  // legacy goal has workflowRef? goal opened with workflow config still legacy until workflow enabled; confirmAc should still require identity
  await assert.rejects(() => store.confirmAc(goal.id, { acId: 'AC-ORD-005', result: 'passed', evidence: 'x' }),
    error => error.httpStatus === 409 && error.i18n?.code === 'decision.request-key-required')
  await assert.rejects(() => store.confirmAc(goal.id, {
    acId: 'AC-ORD-005', result: 'passed', evidence: 'x', requestId: 'legacy-1',
  }), error => error.httpStatus === 409 && error.i18n?.code === 'decision.snapshot-missing')
  const first = await store.confirmAc(goal.id, {
    acId: 'AC-ORD-005', result: 'passed', evidence: 'x', expectedRevision: 0, expectedTarget: '', requestId: 'legacy-1',
  })
  assert.equal(store.get(goal.id).acResults['AC-ORD-005'], 'passed')
  const replay = await store.confirmAc(goal.id, {
    acId: 'AC-ORD-005', result: 'passed', evidence: 'x', expectedRevision: 0, expectedTarget: '', requestId: 'legacy-1',
    actor: { kind: 'octo-user', id: 'u2', source: 'octo' }, source: 'octo',
  })
  assert.equal(replay.replayed, true)
  await assert.rejects(() => store.confirmAc(goal.id, {
    acId: 'AC-ORD-005', result: 'failed', evidence: 'y', expectedRevision: 0, expectedTarget: '', requestId: 'legacy-1',
  }), error => error.httpStatus === 409)
  const legacyRows = await store.staleArchive.list({ goalId: goal.id, requestKey: 'legacy-1' })
  assert.ok(legacyRows.some(row => row.reasonCode === 'request-conflict' && row.action === 'ac.confirm'))

  // Workflow goal: evidence request requires unified guard with snapshot and archives conflicts
  const wf = await open('工作流补证')
  await store.confirmWorkflowTarget(store.get(wf.id), { target: 'abc1234', expectedRevision: 1, expectedTarget: '', requestId: 'wf-init-1', actor: { kind: 'human', id: 'u1' } })
  await assert.rejects(() => store.requestAcEvidence(wf.id, { acId: 'AC-ORD-001', note: '补证', requestId: 'ev-1' }),
    error => error.httpStatus === 409 && error.i18n?.code === 'decision.snapshot-missing')
  const ev1 = await store.requestAcEvidence(wf.id, { acId: 'AC-ORD-001', note: '补证', expectedRevision: 1, expectedTarget: 'abc1234', requestId: 'ev-1', actor: { kind: 'local-operator', id: 'op' } })
  const evReplay = await store.requestAcEvidence(wf.id, { acId: 'AC-ORD-001', note: '补证', expectedRevision: 1, expectedTarget: 'abc1234', requestId: 'ev-1', actor: { kind: 'octo-user', id: 'u2', source: 'octo' } })
  assert.equal(evReplay.record.id, ev1.record.id)
  assert.equal(evReplay.replayed, true)
  await assert.rejects(() => store.requestAcEvidence(wf.id, { acId: 'AC-ORD-001', note: '不同补证', expectedRevision: 1, expectedTarget: 'abc1234', requestId: 'ev-1' }),
    error => error.httpStatus === 409)
  assert.ok((await store.staleArchive.list({ goalId: wf.id, requestKey: 'ev-1' })).some(row => row.reasonCode === 'request-conflict'))

  const wfView = store.workflowView(store.get(wf.id))
  const wfAc = wfView.acs.find(item => item.id === 'AC-ORD-001')
  const impRecords = [{ acId: 'AC-ORD-001', result: 'passed', acDigest: wfAc.digest, contractRevision: 1,
    specDigest: wfView.contract.specDigest, target: 'abc1234', verifier: { kind: 'program', id: 'gates' }, method: 'test', observed: 'ok', evidenceRefs: [`gate-fixture-00000000-${'0'.repeat(64)}.log`] }]
  await assert.rejects(() => store.importWorkflowValidations(store.get(wf.id), { records: impRecords, requestId: 'imp-1' }),
    error => error.httpStatus === 409 && error.i18n?.code === 'decision.snapshot-missing')
  const imported = await store.importWorkflowValidations(store.get(wf.id), {
    records: impRecords, requestId: 'imp-2', expectedRevision: 1, expectedTarget: 'abc1234',
  })
  assert.ok(imported)
  const replayImport = await store.importWorkflowValidations(store.get(wf.id), {
    records: impRecords, requestId: 'imp-2', expectedRevision: 1, expectedTarget: 'abc1234',
  })
  assert.equal(replayImport.replayed, true)
})

test('AC-UNIFIED-REQUEST-ID-02 pending 崩溃对账不重复生效，长请求持锁不被超时抢占', async t => {
  const { store, openLegacy, stateDir } = await fixture(t)
  const goal = await openLegacy('pending 对账')
  const request = {
    acId: 'AC-ORD-005', result: 'passed', evidence: 'x', expectedRevision: 0, expectedTarget: '', requestId: 'pending-1',
  }
  const identity = { snapshot: { contractRevision: 0, target: '', acId: 'AC-ORD-005' } }
  const digestPayload = { ...request }
  const first = await store.confirmAc(goal.id, request)
  const registry = JSON.parse(await readFile(join(stateDir, DECISION_REQUESTS_FILE), 'utf8'))
  const entry = registry.entries.find(row => row.requestKey === 'pending-1')
  assert.ok(entry)
  // simulate crash after domain write before registry commit
  entry.status = 'pending'
  delete entry.result
  delete entry.committedAt
  await writeFile(join(stateDir, DECISION_REQUESTS_FILE), JSON.stringify(registry))
  const reconciled = await store.confirmAc(goal.id, request)
  assert.equal(reconciled.replayed, true)
  assert.equal(reconciled.id, first.id)
  const after = JSON.parse(await readFile(join(stateDir, DECISION_REQUESTS_FILE), 'utf8'))
  assert.equal(after.entries.find(row => row.requestKey === 'pending-1').status, 'committed')
  assert.equal(Object.keys(store.get(goal.id).acResults).length, 1)

  // Alive lock holder with old mtime must not be stolen just because timeout elapsed
  const lockFile = join(stateDir, DECISION_LOCK_FILE)
  await writeFile(lockFile, JSON.stringify({ pid: process.pid, token: 'alive-holder', at: Date.now() - 120000 }))
  const old = new Date(Date.now() - 120000)
  await utimes(lockFile, old, old)
  await assert.rejects(() => withDecisionLock(stateDir, async () => 'should-not-run', { lockTimeoutMs: 80 }))
  await rm(lockFile, { force: true })
})

test('AC-UNIFIED-REQUEST-ID-02 锁回收带 token 条件：旧回收者不删除新持有者锁，死锁可回收', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'unified-lock-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, DECISION_LOCK_FILE)
  const dead = 2147483646
  await writeFile(file, JSON.stringify({ pid: dead, token: 'stale-1', at: Date.now() }))
  // While a stale observe was pending, another acquirer replaced the lock with its own token.
  await writeFile(file, JSON.stringify({ pid: process.pid, token: 'new-2', at: Date.now() }))
  await reclaimStaleLock(file, { pid: dead, token: 'stale-1' })
  assert.equal(JSON.parse(await readFile(file, 'utf8')).token, 'new-2', '旧 token 的回收者不能删除新持有者的锁')
  // A genuinely dead holder's lock is still reclaimed by the next acquirer.
  await writeFile(file, JSON.stringify({ pid: dead, token: 'dead-3', at: Date.now() }))
  const ran = await withDecisionLock(dir, async () => 'entered', { lockTimeoutMs: 1000 })
  assert.equal(ran, 'entered')
  await assert.rejects(() => readFile(file, 'utf8'), error => error.code === 'ENOENT')
})

test('AC-UNIFIED-REQUEST-ID-01/02 workflow pending 对账：领域已写回放、写后异常保留 pending、领域未写才执行', async t => {
  const { store, open, stateDir } = await fixture(t)
  const regPath = join(stateDir, DECISION_REQUESTS_FILE)
  const readReg = async () => JSON.parse(await readFile(regPath, 'utf8'))
  const markPending = async key => {
    const reg = await readReg()
    const entry = reg.entries.find(row => row.requestKey === key)
    assert.ok(entry)
    entry.status = 'pending'
    delete entry.result
    delete entry.committedAt
    delete entry.decisionId
    delete entry.receiptId
    await writeFile(regPath, JSON.stringify(reg))
  }
  const actor = { kind: 'local-operator', id: 'op' }

  // 领域已写（崩溃在登记提交前）：重放回执，不重复写决定记录/推进契约修订
  const wf = await open('pending 契约已写')
  const req = { target: 'abc1234', expectedRevision: 1, expectedTarget: '', requestId: 'wf-pending-written', actor }
  await store.confirmWorkflowTarget(store.get(wf.id), req)
  const wfStore = await store.workflowFor(store.get(wf.id))
  const ref = store.workflowView(store.get(wf.id)).contract.confirmationRef
  const revisions = store.workflowView(store.get(wf.id)).contract.revision
  const recordCount = (await wfStore.listRecords('decision')).records.length
  await markPending(req.requestId)
  assert.equal((await readReg()).entries.find(row => row.requestKey === req.requestId).status, 'pending')
  const replayed = await store.confirmWorkflowTarget(store.get(wf.id), req)
  assert.equal(replayed.replayed, true)
  assert.equal(store.workflowView(store.get(wf.id)).contract.confirmationRef, ref)
  assert.equal(store.workflowView(store.get(wf.id)).contract.revision, revisions)
  assert.equal((await wfStore.listRecords('decision')).records.length, recordCount)
  assert.equal((await readReg()).entries.find(row => row.requestKey === req.requestId).status, 'committed')

  // 领域写后、提交前抛出异常：pending 保留不删除，重试按台账回放，不重复写领域状态
  const wf2 = await open('pending 写后异常')
  const req2 = { target: 'def5678', expectedRevision: 1, expectedTarget: '', requestId: 'wf-after-write-throw', actor }
  const originalRefresh = store.refreshWorkflow
  store.refreshWorkflow = async () => { throw new Error('simulated crash after domain write') }
  await assert.rejects(() => store.confirmWorkflowTarget(store.get(wf2.id), req2), /simulated crash/)
  store.refreshWorkflow = originalRefresh
  const pending2 = (await readReg()).entries.find(row => row.requestKey === req2.requestId)
  assert.equal(pending2?.status, 'pending', '登记提交失败/中断不得删除已生效领域对应 pending')
  const wfStore2 = await store.workflowFor(store.get(wf2.id))
  const ref2 = store.workflowView(store.get(wf2.id)).contract.confirmationRef
  const count2 = (await wfStore2.listRecords('decision')).records.length
  const replay2 = await store.confirmWorkflowTarget(store.get(wf2.id), req2)
  assert.equal(replay2.replayed, true)
  assert.equal(store.workflowView(store.get(wf2.id)).contract.confirmationRef, ref2)
  assert.equal((await wfStore2.listRecords('decision')).records.length, count2)
  assert.equal((await readReg()).entries.find(row => row.requestKey === req2.requestId).status, 'committed')

  // 领域未写（登记后崩溃）：对账为 absent，移除 pending 后只执行一次
  const wf3 = await open('pending 契约未写')
  const req3 = { target: 'aaa1111', expectedRevision: 1, expectedTarget: '', requestId: 'wf-pending-absent', actor }
  const identity = buildDecisionIdentity({ goalId: wf3.id, action: 'contract.confirm', requestKey: req3.requestId, payload: req3 })
  await writeFile(regPath, JSON.stringify({ version: 1, entries: [{
    requestKey: req3.requestId, goalId: wf3.id, action: 'contract.confirm', contentDigest: identity.contentDigest,
    identity, request: req3, status: 'pending', createdAt: new Date().toISOString(),
  }] }))
  const applied = await store.confirmWorkflowTarget(store.get(wf3.id), req3)
  assert.equal(applied.contract.target, 'aaa1111')
  assert.notEqual(applied.replayed, true)
  const wfStore3 = await store.workflowFor(store.get(wf3.id))
  const decisions3 = (await wfStore3.listRecords('decision')).records.filter(row => row.decision === 'confirm')
  assert.equal(decisions3.length, 1)
  assert.equal((await readReg()).entries.find(row => row.requestKey === req3.requestId).status, 'committed')
})

test('AC-UNIFIED-REQUEST-ID-01/03 validation.import 已提交请求在契约前进后重放仍返回首次回执，不写 stale 拒绝', async t => {
  const { store, open } = await fixture(t)
  const wf = await open('导入后契约前进重放')
  const actor = { kind: 'local-operator', id: 'op' }
  await store.confirmWorkflowTarget(store.get(wf.id), { target: 'abc1234', expectedRevision: 1, expectedTarget: '', requestId: 'imp-adv-init', actor })
  const view = store.workflowView(store.get(wf.id))
  const ac = view.acs.find(item => item.id === 'AC-ORD-001')
  const payload = {
    requestId: 'imp-adv-replay', expectedRevision: 1, expectedTarget: 'abc1234', actor,
    records: [{ acId: 'AC-ORD-001', result: 'passed', acDigest: ac.digest, contractRevision: 1,
      specDigest: view.contract.specDigest, target: 'abc1234', verifier: { kind: 'program', id: 'gates' },
      method: 'test', observed: 'ok', evidenceRefs: [`gate-fixture-00000000-${'0'.repeat(64)}.log`] }],
  }
  const first = await store.importWorkflowValidations(store.get(wf.id), payload)
  assert.equal(first.records, 1)
  const wfStore = await store.workflowFor(store.get(wf.id))
  const recordsBefore = (await wfStore.listRecords('verification')).records.length
  await store.confirmWorkflowTarget(store.get(wf.id), { target: 'def5678', expectedRevision: 1, expectedTarget: 'abc1234', requestId: 'imp-adv-next', actor })
  const advanced = store.workflowView(store.get(wf.id))
  assert.equal(advanced.contract.revision, 2)
  assert.equal(advanced.contract.target, 'def5678')
  const replay = await store.importWorkflowValidations(store.get(wf.id), payload)
  assert.equal(replay.created, 0)
  assert.equal(replay.records, 1)
  assert.equal(replay.replayed, true)
  assert.equal((await wfStore.listRecords('verification')).records.length, recordsBefore)
  const stale = (await store.staleArchive.list({ goalId: wf.id })).filter(row => row.requestKey === 'imp-adv-replay')
  assert.equal(stale.length, 0, '幂等重放不得写 stale 拒绝归档')
})

test('AC-UNIFIED-REQUEST-ID-02/03 workflow.node 领域已写而决定记录缺失时对账修复回执，不永久 409', async t => {
  const { store, open, stateDir } = await fixture(t)
  const regPath = join(stateDir, DECISION_REQUESTS_FILE)
  const wf = await open('节点重试崩溃恢复')
  const actor = { kind: 'local-operator', id: 'op' }
  await store.confirmWorkflowTarget(store.get(wf.id), { target: 'abc1234', expectedRevision: 1, expectedTarget: '', requestId: 'node-crash-init', actor })
  const wfStore = await store.workflowFor(store.get(wf.id))
  await wfStore.load()
  const nodeId = (wfStore.ensureLoaded().nodes ?? []).find(node => node.kind === 'program')?.id ?? wfStore.ensureLoaded().nodes[0]?.id
  assert.ok(nodeId)
  await wfStore.patchNode(nodeId, { status: 'waiting-external', lastError: { code: 'publish-failed', reason: '网络结果未知' } })
  const request = { nodeId, action: 'retry', expectedRevision: 1, expectedTarget: 'abc1234', requestId: 'node-crash-retry', actor }
  const identity = buildDecisionIdentity({ goalId: wf.id, action: 'workflow.node', requestKey: request.requestId, payload: request })
  const pendingRegistry = JSON.parse(await readFile(regPath, 'utf8'))
  pendingRegistry.entries.push({
    requestKey: request.requestId, goalId: wf.id, action: 'workflow.node', contentDigest: identity.contentDigest,
    identity, request, status: 'pending', createdAt: new Date(Date.now() - 50).toISOString(),
  })
  await writeFile(regPath, JSON.stringify(pendingRegistry))
  // 领域写入已发生（节点被放回 pending），但决定记录 nodereq-* 尚未落盘，随后进程崩溃。
  await wfStore.patchNode(nodeId, { status: 'pending', retry: false, lastError: null, runReconcilePending: null })
  const retried = await store.workflowNodeAction(store.get(wf.id), request)
  assert.equal(retried.node.status, 'pending')
  assert.equal(retried.replayed, true)
  const after = JSON.parse(await readFile(regPath, 'utf8'))
  assert.equal(after.entries.find(row => row.requestKey === request.requestId).status, 'committed')
  const replay = await store.workflowNodeAction(store.get(wf.id), request)
  assert.equal(replay.replayed, true)
  assert.equal(replay.node.status, 'pending')
  const nodereq = (await wfStore.listRecords('decision')).records.filter(row => row.decision === 'node-retry')
  assert.equal(nodereq.length, 1, '崩溃恢复应补写唯一决定记录')
})
