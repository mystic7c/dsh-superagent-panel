import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GoalStore } from './goals.js'
import { Engine } from './engine.js'
import { buildDecisionIdentity, guardDecision } from './decision-request.js'
import { findingSnapshotOf } from './findings.js'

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

async function workflowFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'unified-request-'))
  await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(root, 'docs/specs/use-cases/orders.md'), SPEC)
  const store = new GoalStore({ stateDir: join(root, 'state') })
  await store.load()
  t.after(() => rm(root, { recursive: true, force: true }))
  const wfConfig = { repos: [{ id: 'web', name: 'Web', repo: root, bots: ['beta'], workflow: { enabled: true } }], defaultRepo: 'web' }
  const open = async objective => store.open(await store.addDraft({
    objective, repo: 'web', env: 'uat', scope: [],
  }, { repos: [{ id: 'web' }] }), wfConfig)
  return { root, store, wfConfig, open, stateDir: join(root, 'state') }
}

function fakeClient() {
  const sent = []
  return { sent, async sendText(payload) { sent.push(payload) } }
}

async function planFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'unified-plan-'))
  const repo = join(dir, 'repo')
  await mkdir(join(repo, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(repo, 'docs/specs/use-cases/orders.md'), SPEC)
  await writeFile(join(dir, 'live.json'), JSON.stringify({
    enabled: false,
    octo: { watchChatIds: ['chat-1'], channelType: 2, allowSenderIds: ['u1'] },
    repos: [{ id: 'web', name: 'Web', repo, verifyMode: 'manual', acceptance: 'merged' }],
  }))
  const engine = new Engine({ stateDir: dir, log: () => {}, deps: {} })
  await engine.load()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const opened = await engine.openGoal({ draft: { objective: '统一决定身份', repo: 'web', env: 'uat', chatId: 'chat-1' } })
  const collab = await engine.createCollaboration({ goalId: opened.id, title: '计划竞争' })
  const propose = () => engine.collaborationAction(collab.id, 'plan.propose', {
    title: '调查计划', tasks: [{ key: 'a', title: '调查现状', roleId: 'role-builtin-investigator' }],
  })
  return { dir, engine, collab, propose, goalId: opened.id }
}

test('AC-UNIFIED-REQUEST-ID-01：跨入口统一身份与摘要排除操作者/来源/传输元数据，动作与快照参与绑定', () => {
  const semantic = {
    acId: 'AC-ORD-005', result: 'passed', evidence: '现场走过',
    expectedRevision: 1, expectedTarget: 'abc1234',
  }
  const panel = buildDecisionIdentity({
    goalId: 'G-000001', action: 'ac.confirm', requestKey: 'key-1',
    payload: { ...semantic, actor: { kind: 'local-operator', id: 'op', source: 'panel' }, source: 'panel' },
  })
  const group = buildDecisionIdentity({
    goalId: 'G-000001', action: 'ac.confirm', requestKey: 'key-1',
    payload: { ...semantic, actor: { kind: 'octo-user', id: 'u1', source: 'octo' }, source: 'octo',
      messageId: 'm-1', channelId: 'chat-1', at: 12345 },
  })
  assert.deepEqual(panel, group)
  assert.equal(panel.version, 1)
  assert.equal(panel.goalId, 'G-000001')
  assert.equal(panel.action, 'ac.confirm')
  assert.deepEqual(panel.snapshot, { contractRevision: 1, target: 'abc1234', acId: 'AC-ORD-005' })
  assert.match(panel.contentDigest, /^[a-f0-9]{64}$/)
  assert.equal(panel.requestKey, 'key-1')
  const changedDecision = buildDecisionIdentity({
    goalId: 'G-000001', action: 'ac.confirm', requestKey: 'key-1',
    payload: { ...semantic, result: 'failed' },
  })
  assert.notEqual(changedDecision.contentDigest, panel.contentDigest)
  const changedGoal = buildDecisionIdentity({
    goalId: 'G-000002', action: 'ac.confirm', requestKey: 'key-1', payload: semantic,
  })
  assert.notEqual(changedGoal.contentDigest, panel.contentDigest)

  const planPanel = buildDecisionIdentity({
    goalId: 'G-000001', action: 'plan.adopt', requestKey: 'plan-key',
    payload: { planId: 'P-1', revision: 2, replyCode: 'PL-AB12', action: 'adopt', source: 'panel',
      actor: { kind: 'local-operator', id: 'op', source: 'panel' } },
  })
  const planGroup = buildDecisionIdentity({
    goalId: 'G-000001', action: 'plan.adopt', requestKey: 'plan-key',
    payload: { planId: 'P-1', revision: 2, replyCode: 'PL-AB12', action: 'adopt', source: 'octo',
      actor: { kind: 'octo-user', id: 'u1', source: 'octo' }, messageKey: 'octo:chat-1:m-9' },
  })
  assert.deepEqual(planPanel, planGroup)
  assert.deepEqual(planPanel.snapshot, { planId: 'P-1', planRevision: 2, replyCode: 'PL-AB12' })
  const planReject = buildDecisionIdentity({
    goalId: 'G-000001', action: 'plan.reject', requestKey: 'plan-key',
    payload: { planId: 'P-1', revision: 2, replyCode: 'PL-AB12', action: 'reject', reason: '不需要' },
  })
  assert.notEqual(planReject.contentDigest, planPanel.contentDigest)
})

test('AC-UNIFIED-REQUEST-ID-01/03：AC 确认同键幂等（跨入口/快照前进）、异内容与旧快照 409 留痕、跨目标与伪造目标拒绝', async t => {
  const { store, open } = await workflowFixture(t)
  const goalA = await open('目标 A')
  await store.confirmWorkflowTarget(goalA, {
    target: 'aaa1111', expectedRevision: 1, expectedTarget: '', requestId: 'wf-target-a',
    actor: { kind: 'human', id: 'u1' },
  })
  const goalB = await open('目标 B')
  await store.confirmWorkflowTarget(goalB, {
    target: 'bbb2222', expectedRevision: 1, expectedTarget: '', requestId: 'wf-target-b',
    actor: { kind: 'human', id: 'u1' },
  })

  const request = {
    acId: 'AC-ORD-005', result: 'passed', evidence: '现场走过',
    expectedRevision: 1, expectedTarget: 'aaa1111', requestId: 'panel-ac-1',
    actor: { kind: 'local-operator', id: 'op', source: 'panel' },
  }
  const first = await store.confirmAc(goalA.id, request)
  assert.ok(first.id)
  const ledgerA = store.workflowStore(store.get(goalA.id))
  assert.equal((await ledgerA.listRecords('verification')).records.length, 1)

  // 群入口同键同语义（actor/source 不同）返回首次记录，不新增第二条验证。
  const replay = await store.confirmAc(goalA.id, {
    ...request, actor: { kind: 'octo-user', id: 'u1', source: 'octo' }, source: 'octo', messageId: 'm-1',
  })
  assert.equal(replay.id, first.id)
  assert.equal(replay.replayed, true)
  assert.equal((await ledgerA.listRecords('verification')).records.length, 1)

  // 同键异内容 409 并留拒绝记录，不写第二条决定。
  await assert.rejects(() => store.confirmAc(goalA.id, {
    ...request, result: 'failed', evidence: '不通过',
  }), error => error.httpStatus === 409 && /requestId/.test(error.message))
  assert.equal((await ledgerA.listRecords('verification')).records.length, 1)

  // 新键携带过期契约修订快照：409 留痕，附带统一请求身份字段。
  await assert.rejects(() => store.confirmAc(goalA.id, {
    ...request, requestId: 'stale-ac-1', expectedRevision: 9,
  }), error => error.httpStatus === 409 && /修订已变/.test(error.message))
  const staleEntries = await store.staleArchive.list({ goalId: goalA.id })
  const stale = staleEntries.find(entry => entry.requestId === 'stale-ac-1')
  assert.ok(stale, '旧快照拒绝必须留痕')
  assert.equal(stale.action, 'ac.confirm')
  assert.equal(stale.contentDigest.length, 64)
  assert.equal(stale.version.contractRevision, 9)
  assert.equal(stale.currentVersion.contractRevision, 1)

  // 快照前进后，同一已生效请求同键重放仍返回首次回执（不因新版本误判）。
  await store.confirmWorkflowTarget(store.get(goalA.id), {
    target: 'ccc3333', expectedRevision: 1, expectedTarget: 'aaa1111', requestId: 'wf-target-a2',
    actor: { kind: 'human', id: 'u1' },
  })
  const replayAfterAdvance = await store.confirmAc(goalA.id, request)
  assert.equal(replayAfterAdvance.id, first.id)
  assert.equal((await ledgerA.listRecords('verification')).records.length, 1)

  // 同键跨目标重放：409 拒绝且不在目标 B 生效。
  await assert.rejects(() => store.confirmAc(goalB.id, {
    acId: 'AC-ORD-005', result: 'passed', evidence: '现场走过',
    expectedRevision: 1, expectedTarget: 'bbb2222', requestId: 'panel-ac-1',
  }), error => error.httpStatus === 409 && error.i18n?.code === 'decision.cross-goal')
  assert.equal((await store.workflowStore(store.get(goalB.id)).listRecords('verification')).records.length, 0)
  const crossRows = await store.staleArchive.list({ goalId: goalB.id, requestKey: 'panel-ac-1' })
  assert.ok(crossRows.some(entry => entry.reasonCode === 'cross-goal'))

  // 伪造目标绑定（请求体声明的目标与路由目标不同）拒绝。
  await assert.rejects(() => store.confirmAc(goalB.id, {
    acId: 'AC-ORD-005', result: 'passed', evidence: '现场走过',
    expectedRevision: 1, expectedTarget: 'bbb2222', requestId: 'forged-goal-1', goalId: goalA.id,
  }), error => error.httpStatus === 409 && error.i18n?.code === 'decision.goal-mismatch')
  assert.equal((await store.workflowStore(store.get(goalB.id)).listRecords('verification')).records.length, 0)
  const forgedRows = await store.staleArchive.list({ goalId: goalB.id, requestKey: 'forged-goal-1' })
  assert.ok(forgedRows.some(entry => entry.reasonCode === 'goal-mismatch'))
})

test('AC-UNIFIED-REQUEST-ID-01/03：契约确认、发现处理同键幂等与冲突留痕，旧调用保持兼容', async t => {
  const { store, open } = await workflowFixture(t)
  const goal = await open('契约与发现')
  const confirmed = await store.confirmWorkflowTarget(store.get(goal.id), {
    target: 'abc1234', expectedRevision: 1, expectedTarget: '', requestId: 'panel-contract-1',
    actor: { kind: 'local-operator', id: 'op', source: 'panel' },
  })
  assert.equal(confirmed.contract.target, 'abc1234')
  const replayContract = await store.confirmWorkflowTarget(store.get(goal.id), {
    target: 'abc1234', expectedRevision: 1, expectedTarget: '', requestId: 'panel-contract-1',
    actor: { kind: 'octo-user', id: 'u1', source: 'octo' },
  })
  assert.equal(replayContract.replayed, true)
  assert.equal(replayContract.contract.revision, confirmed.contract.revision)
  const contractDecisions = async () => (await store.workflowStore(store.get(goal.id)).listRecords('decision')).records
    .filter(record => record.decision === 'confirm')
  assert.equal((await contractDecisions()).length, 1)
  await assert.rejects(() => store.confirmWorkflowTarget(store.get(goal.id), {
    target: 'def5678', expectedRevision: 1, expectedTarget: '', requestId: 'panel-contract-1',
  }), error => error.httpStatus === 409 && /requestId/.test(error.message))
  assert.equal((await contractDecisions()).length, 1)
  const contractConflict = (await store.staleArchive.list({ goalId: goal.id, requestKey: 'panel-contract-1' }))
    .find(entry => entry.reasonCode === 'request-conflict')
  assert.ok(contractConflict, '契约同键异内容必须留痕')

  // finding 处理：先写入一条环境故障；跨入口同键幂等；异内容 409 留痕。
  const ledger = store.workflowStore(store.get(goal.id))
  await ledger.atomic(state => {
    state.status = 'waiting'
    state.findings = [{
      id: 'fnd_env', fingerprint: 'fp-env', category: 'environment', acIds: ['AC-ORD-001'], phenomenon: 'deploy-502',
      summary: 'UAT 环境 502', state: 'open', occurrences: 1, target: 'abc1234',
    }]
    const node = state.nodes.find(entry => entry.id === 'merge-findings') ?? state.nodes[0]
    if (node) { node.status = 'waiting-external'; node.lastError = { class: 'environment', reason: '1 项环境故障' } }
    return state
  })
  const ledgerState = ledger.ensureLoaded()
  const findingDigest = findingSnapshotOf(ledgerState.findings[0], ledgerState.contract)
  const findingReq = {
    findingId: 'fnd_env', note: 'UAT 环境已恢复', expectedFindingDigest: findingDigest,
    expectedRevision: 1, expectedTarget: 'abc1234', requestId: 'finding-req-1',
    actor: { kind: 'local-operator', id: 'op', source: 'panel' },
  }
  const resolved = await store.resolveWorkflowFinding(store.get(goal.id), findingReq)
  assert.equal(resolved.finding.state, 'verified')
  const replayFinding = await store.resolveWorkflowFinding(store.get(goal.id), {
    ...findingReq, actor: { kind: 'octo-user', id: 'u1', source: 'octo' }, messageId: 'm-find',
  })
  assert.equal(replayFinding.replayed, true)
  assert.equal(replayFinding.finding.id, 'fnd_env')
  const decisions = (await ledger.listRecords('decision')).records.filter(r => r.decision === 'resolve-finding')
  assert.equal(decisions.length, 1)
  await assert.rejects(() => store.resolveWorkflowFinding(store.get(goal.id), {
    ...findingReq, note: '不同说明',
  }), error => error.httpStatus === 409 && /requestId|请求.*不同/.test(error.message))
  assert.equal((await ledger.listRecords('decision')).records.filter(r => r.decision === 'resolve-finding').length, 1)
  const findingConflict = (await store.staleArchive.list({ goalId: goal.id, requestKey: 'finding-req-1' }))
    .find(entry => entry.reasonCode === 'request-conflict')
  assert.ok(findingConflict, '发现处理同键异内容必须留痕')
  assert.equal(findingConflict.action, 'finding.resolve')
})

test('AC-UNIFIED-REQUEST-ID-02：双入口并发同键同内容仅一条生效，输家返回已处理回执；计划副作用不重复', async t => {
  const { engine, collab, propose } = await planFixture(t)
  const proposed = await propose()
  const plan = proposed.proposedPlan
  const shared = {
    planId: plan.id, revision: plan.revision, replyCode: plan.replyCode, requestId: 'cross-entry-race-1',
  }
  const [panel, group] = await Promise.all([
    engine.collaborationAction(collab.id, 'plan.adopt', {
      ...shared, actor: { kind: 'local-operator', id: 'op', source: 'panel' }, source: 'panel',
    }),
    engine.collaborationAction(collab.id, 'plan.adopt', {
      ...shared, actor: { kind: 'octo-user', id: 'u1', source: 'octo' }, source: 'octo',
      messageKey: 'octo:chat-1:race-1', messageId: 'race-1', channelId: 'chat-1',
    }),
  ])
  const outcomes = [panel.planDecisionOutcome, group.planDecisionOutcome].sort()
  assert.deepEqual(outcomes, ['applied', 'replayed'])
  const detail = engine.coordinationDetail(collab.id)
  assert.equal(detail.planDecisions.length, 1)
  assert.equal(detail.planReceipts.length, 1)
  assert.equal(detail.plans.find(item => item.id === plan.id).status, 'adopted')
  assert.equal(panel.planDecision?.id ?? panel.planDecision?.decision?.id, group.planDecision?.id ?? group.planDecision?.decision?.id)

  // 同键异内容并发：一条生效，另一条 409 并留拒绝记录，不产生第二条决定。
  const next = await propose()
  const p2 = next.proposedPlan
  const conflictKey = 'cross-entry-conflict-1'
  const attempts = [
    { reason: '不需要', actor: { kind: 'local-operator', id: 'op', source: 'panel' }, source: 'panel' },
    { reason: '先不做', actor: { kind: 'octo-user', id: 'u1', source: 'octo' }, source: 'octo' },
  ]
  const settled = await Promise.allSettled(attempts.map((extra, index) => engine.collaborationAction(collab.id, 'plan.reject', {
    planId: p2.id, revision: p2.revision, replyCode: p2.replyCode, requestId: conflictKey,
    messageKey: `octo:chat-1:conflict-${index}`, messageId: `conflict-${index}`, channelId: 'chat-1', ...extra,
  })))
  assert.equal(settled.filter(item => item.status === 'fulfilled').length, 1)
  const rejected = settled.find(item => item.status === 'rejected')
  assert.ok(rejected && rejected.status === 'rejected')
  assert.equal(rejected.reason.httpStatus, 409)
  assert.equal(rejected.reason.i18n?.code, 'coordination.request-conflict')
  const after = engine.coordinationDetail(collab.id)
  assert.equal(after.planDecisions.filter(d => d.planId === p2.id).length, 1)
  assert.equal(after.plans.find(item => item.id === p2.id).status, 'rejected')
  const conflictRows = await engine.goals.staleArchive.list({ requestKey: conflictKey })
  assert.ok(conflictRows.some(entry => entry.reasonCode === 'request-conflict' && entry.action === 'plan.reject'),
    '计划同键异内容必须带统一身份留痕')
})

test('AC-UNIFIED-REQUEST-ID-02：跨进程并发同键同内容仅首个生效，共享登记与持久锁保证唯一回执', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'unified-proc-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const effects = join(dir, 'effects.log')
  const moduleUrl = pathToFileURL(resolve('lib/live/decision-request.js')).href
  const script = [
    `import { appendFile } from 'node:fs/promises'`,
    `const { guardDecision } = await import(${JSON.stringify(moduleUrl)})`,
    `const result = await guardDecision({`,
    `  stateDir: process.argv[1], goalId: 'G-PROC', action: 'ac.confirm', requestKey: 'proc-race-1',`,
    `  payload: { acId: 'AC-ORD-005', result: 'passed', evidence: 'ok', expectedRevision: 1, expectedTarget: 'abc1234' },`,
    `  apply: async () => {`,
    `    await new Promise(resolve => setTimeout(resolve, 80));`,
    `    await appendFile(process.argv[2], process.pid + '\\n');`,
    `    return { id: 'first', applied: true }`,
    `  },`,
    `})`,
    `process.stdout.write(JSON.stringify(result))`,
  ].join('\n')
  const runChild = () => new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, effects], {
      cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => code === 0
      ? resolvePromise(JSON.parse(stdout))
      : reject(new Error(`child exit ${code}: ${stderr}`)))
  })
  const results = await Promise.all([runChild(), runChild()])
  const lines = (await readFile(effects, 'utf8')).trim().split('\n').filter(Boolean)
  assert.equal(lines.length, 1, '副作用只能执行一次')
  assert.equal(results.filter(result => result.replayed === true).length, 1)
  assert.equal(results.filter(result => result.replayed !== true && result.applied === true).length, 1)
  assert.ok(results.every(result => result.id === 'first'))
  assert.equal(results[0].decisionRequest.version, 1)
  assert.equal(results[0].decisionRequest.requestKey, 'proc-race-1')
})

test('AC-UNIFIED-REQUEST-ID-01：守卫拒绝跨目标与伪造目标并归档，同目标同键同内容重放', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'unified-guard-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let applied = 0
  const first = await guardDecision({
    stateDir: dir, goalId: 'G-1', action: 'contract.confirm', requestKey: 'guard-key-1',
    payload: { target: 'abc1234', expectedRevision: 1, expectedTarget: '', actor: { id: 'u1' }, source: 'octo' },
    trustedIdentityFields: ['actor', 'source'],
    apply: async () => ({ receiptId: 'r-1', applied: ++applied }),
  })
  assert.equal(first.applied, 1)
  const replay = await guardDecision({
    stateDir: dir, goalId: 'G-1', action: 'contract.confirm', requestKey: 'guard-key-1',
    payload: { target: 'abc1234', expectedRevision: 1, expectedTarget: '', actor: { id: 'other' }, source: 'panel' },
    trustedIdentityFields: ['actor', 'source'],
    apply: async () => ({ receiptId: 'r-2', applied: ++applied }),
  })
  assert.equal(replay.receiptId, 'r-1')
  assert.equal(replay.replayed, true)
  assert.equal(applied, 1)
  await assert.rejects(() => guardDecision({
    stateDir: dir, goalId: 'G-2', action: 'contract.confirm', requestKey: 'guard-key-1',
    payload: { target: 'abc1234', expectedRevision: 1, expectedTarget: '' },
    archive: null, apply: async () => ({ receiptId: 'r-3' }),
  }), error => error.httpStatus === 409 && error.i18n?.code === 'decision.cross-goal')
  await assert.rejects(() => guardDecision({
    stateDir: dir, goalId: 'G-1', action: 'contract.confirm', requestKey: 'guard-key-1',
    payload: { target: 'different', expectedRevision: 1, expectedTarget: '' },
    apply: async () => ({ receiptId: 'r-4' }),
  }), error => error.httpStatus === 409 && error.i18n?.code === 'decision.request-conflict')
  await assert.rejects(() => guardDecision({
    stateDir: dir, goalId: 'G-1', action: 'contract.confirm', requestKey: 'guard-forged',
    payload: { target: 'abc1234', expectedRevision: 1, expectedTarget: '', goalId: 'G-OTHER' },
    apply: async () => ({ receiptId: 'r-5' }),
  }), error => error.httpStatus === 409 && error.i18n?.code === 'decision.goal-mismatch')
})

test('AC-UNIFIED-REQUEST-ID-01/02：直接调用 legacy adoptPlan/rejectPlan 走统一守卫，幂等/冲突/跨目标/pending 对账', async t => {
  const { dir, engine, collab, propose, goalId } = await planFixture(t)
  const coordination = engine.coordination
  const actor = { kind: 'local-operator', id: 'op', source: 'panel' }
  const regPath = join(dir, 'decision-requests.json')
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
  const proposeFor = async id => {
    const proposed = await engine.collaborationAction(id, 'plan.propose', {
      title: '调查计划', tasks: [{ key: 'a', title: '调查现状', roleId: 'role-builtin-investigator' }],
    })
    return proposed.proposedPlan
  }

  // legacy-adopt 回退（无 requestId）经统一守卫登记，重复调用幂等，pending 已写回放不重复写副作用
  const plan = (await propose()).proposedPlan
  const adopted = await coordination.adoptPlan(collab.id, plan.id, { actor, source: 'panel', note: 'legacy direct' })
  assert.equal(adopted.status, 'adopted')
  const key = `legacy-adopt:${collab.id}:${plan.id}`
  const entry = (await readReg()).entries.find(row => row.requestKey === key)
  assert.equal(entry?.status, 'committed')
  assert.equal(entry?.action, 'plan.adopt')
  assert.equal(entry?.goalId, goalId)
  const view1 = coordination.collaborationView(collab.id)
  assert.equal(view1.planDecisions.filter(row => row.requestId === key).length, 1)
  assert.equal(view1.planReceipts.length, 1)
  const repeated = await coordination.adoptPlan(collab.id, plan.id, { actor, source: 'panel', note: 'legacy direct' })
  assert.equal(repeated.id, plan.id)
  const view2 = coordination.collaborationView(collab.id)
  assert.equal(view2.planDecisions.length, view1.planDecisions.length)
  assert.equal(view2.planReceipts.length, view1.planReceipts.length)
  await assert.rejects(() => coordination.adoptPlan(collab.id, plan.id, {
    actor, source: 'panel', note: '不同内容',
  }), error => error.httpStatus === 409 && error.i18n?.code === 'coordination.request-conflict')
  assert.equal(coordination.collaborationView(collab.id).planDecisions.length, view1.planDecisions.length)
  assert.ok((await coordination.staleArchive.list({ requestKey: key }))
    .some(row => row.reasonCode === 'request-conflict' && row.action === 'plan.adopt' && row.scope === 'coordination'))

  await markPending(key)
  const replay = await coordination.adoptPlan(collab.id, plan.id, { actor, source: 'panel', note: 'legacy direct' })
  assert.equal(replay.id, plan.id)
  const view3 = coordination.collaborationView(collab.id)
  assert.equal(view3.planDecisions.length, view1.planDecisions.length)
  assert.equal(view3.planReceipts.length, view1.planReceipts.length)
  assert.equal(view3.plans.find(row => row.id === plan.id).status, 'adopted')
  assert.equal((await readReg()).entries.find(row => row.requestKey === key).status, 'committed')

  // 跨目标重放 legacy 键被拒绝并留痕
  const other = await engine.openGoal({ draft: { objective: '另一个目标', repo: 'web', env: 'uat', chatId: 'chat-1' } })
  const collab2 = await engine.createCollaboration({ goalId: other.id, title: '另一目标计划' })
  const p2 = await proposeFor(collab2.id)
  await assert.rejects(() => coordination.adoptPlan(collab2.id, p2.id, {
    requestId: key, actor, source: 'panel', revision: p2.revision, replyCode: p2.replyCode,
  }), error => error.httpStatus === 409 && error.i18n?.code === 'decision.cross-goal')
  assert.ok((await coordination.staleArchive.list({ requestKey: key }))
    .some(row => row.reasonCode === 'cross-goal' && row.scope === 'coordination'))
  assert.equal(coordination.collaborationView(collab2.id).plans.find(row => row.id === p2.id).status, 'proposed')

  // legacy-reject 回退直接调用：统一登记、幂等、同键异内容冲突留痕
  const rejected = await coordination.rejectPlan(collab2.id, p2.id, { actor, source: 'panel', reason: '不需要' })
  assert.equal(rejected.status, 'rejected')
  const keyR = `legacy-reject:${collab2.id}:${p2.id}`
  const entryR = (await readReg()).entries.find(row => row.requestKey === keyR)
  assert.equal(entryR?.status, 'committed')
  assert.equal(entryR?.action, 'plan.reject')
  const viewR = coordination.collaborationView(collab2.id)
  assert.equal(viewR.planDecisions.filter(row => row.requestId === keyR).length, 1)
  const rejectedAgain = await coordination.rejectPlan(collab2.id, p2.id, { actor, source: 'panel', reason: '不需要' })
  assert.equal(rejectedAgain.id, p2.id)
  assert.equal(coordination.collaborationView(collab2.id).planDecisions.length, viewR.planDecisions.length)
  await assert.rejects(() => coordination.rejectPlan(collab2.id, p2.id, {
    actor, source: 'panel', reason: '换一个理由',
  }), error => error.httpStatus === 409 && error.i18n?.code === 'coordination.request-conflict')
  assert.ok((await coordination.staleArchive.list({ requestKey: keyR }))
    .some(row => row.reasonCode === 'request-conflict' && row.action === 'plan.reject' && row.scope === 'coordination'))
  assert.equal(coordination.collaborationView(collab2.id).planDecisions.length, viewR.planDecisions.length)

  // pending 未写（登记后崩溃）：对账 absent 后执行一次并提交
  const other3 = await engine.openGoal({ draft: { objective: '未写目标', repo: 'web', env: 'uat', chatId: 'chat-1' } })
  const collab3 = await engine.createCollaboration({ goalId: other3.id, title: '未写计划' })
  const p3 = await proposeFor(collab3.id)
  const keyA = 'legacy-pending-absent'
  const payloadA = {
    planId: p3.id, action: 'adopt', requestId: keyA, source: 'panel', actor,
    mappings: {}, auto: false, note: '', revision: p3.revision, replyCode: p3.replyCode,
  }
  const identity = buildDecisionIdentity({ goalId: other3.id, action: 'plan.adopt', requestKey: keyA, payload: payloadA })
  await writeFile(regPath, JSON.stringify({ version: 1, entries: [{
    requestKey: keyA, goalId: other3.id, action: 'plan.adopt', contentDigest: identity.contentDigest,
    identity, request: payloadA, status: 'pending', createdAt: new Date().toISOString(),
  }] }))
  const applied = await coordination.adoptPlan(collab3.id, p3.id, {
    requestId: keyA, actor, source: 'panel', revision: p3.revision, replyCode: p3.replyCode,
  })
  assert.equal(applied.status, 'adopted')
  const viewA = coordination.collaborationView(collab3.id)
  assert.equal(viewA.planDecisions.filter(row => row.requestId === keyA).length, 1)
  assert.equal(viewA.plans.find(row => row.id === p3.id).status, 'adopted')
  assert.equal((await readReg()).entries.find(row => row.requestKey === keyA).status, 'committed')
})
