/**
 * Unit contract for N03 (lib/live/verification.js): only bound verification records produce a pass, a bad batch
 * imports nothing, and missing evidence or a changed contract/target degrades the verdict instead of keeping it.
 * AC mapping: AC-SDLC-001/002/003/010/030 plus the 人工-AC rule from §5.2 and the stale rules from the design.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkflowStore } from './workflow-store.js'
import {
  buildContract,
  evaluateAcs,
  importVerifications,
  localRunKey,
  toGoalAcResults,
  validateException,
  validateVerification,
} from './verification.js'

const AC_TABLE = [
  { id: 'AC-DEMO-001', title: '导出成功', scenario: '有数据', action: '导出', expected: '文件可下载', evidence: '单测', kind: 'E' },
  { id: 'AC-DEMO-002', title: '空数据', scenario: '无数据', action: '导出', expected: '提示为空', evidence: '契约', kind: 'E' },
  { id: 'AC-DEMO-003', title: '人确认', scenario: 'UAT', action: '人工', expected: '确认', evidence: '人工' },
]

const contractOf = (over = {}) => buildContract({ revision: 1, specDigest: 'spec-abc', acs: AC_TABLE, ...over })
const contract = contractOf()

function recordFor(acId, over = {}) {
  const ac = contract.acs.find(entry => entry.id === acId)
  return {
    acId,
    acDigest: ac.digest,
    contractRevision: contract.revision,
    specDigest: contract.specDigest,
    target: 'candidate-7',
    environment: 'uat',
    verifier: { kind: 'program', id: 'gates' },
    method: 'npm run verify',
    observed: '13/13 gates passed',
    evidenceRefs: ['lib/live/verification.test.js:1'],
    result: 'passed',
    ...over,
  }
}

async function tempStore(t) {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-workflow-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new WorkflowStore({ stateDir: dir, goalId: 'G-000007' })
  await store.load()
  // R05：写入受所有权代次约束，台账必须先被声明（真实路径由 GoalStore.initWorkflowGoal 做）。
  await store.claim(store.instanceId)
  return { dir, store }
}

test('AC-SDLC-001: 工单验收不产生 AC 通过 —— 没有验证记录时全部未验证', () => {
  // The evaluator's only input is verification records; a Ticket's `links.acceptance.ok` never reaches this function.
  const evaluation = evaluateAcs({ contract, records: [], target: 'candidate-7' })
  assert.equal(evaluation.outcome, 'incomplete')
  assert.deepEqual(evaluation.results.map(result => result.state), ['unverified', 'unverified', 'unverified'])
  assert.deepEqual(toGoalAcResults(evaluation), {
    'AC-DEMO-001': 'pending',
    'AC-DEMO-002': 'pending',
    'AC-DEMO-003': 'pending',
  })
})

test('AC-SDLC-002: 只覆盖范围内一项时,只有该项更新,其余仍未验证', async t => {
  const { store } = await tempStore(t)
  const imported = await importVerifications(store, { inputs: [recordFor('AC-DEMO-001')], contract, attempt: 'try-1' })
  assert.equal(imported.ok, true)
  assert.equal(imported.created, 1)
  const { records } = await store.listRecords('verification')
  const evaluation = evaluateAcs({ contract, records, target: 'candidate-7' })
  assert.deepEqual(evaluation.results.map(result => [result.acId, result.state]), [
    ['AC-DEMO-001', 'passed'],
    ['AC-DEMO-002', 'unverified'],
    ['AC-DEMO-003', 'unverified'],
  ])
  // A record for an AC outside the frozen range is counted as ignored, never as a pass for anything.
  const outside = { ...recordFor('AC-DEMO-002'), acId: 'AC-DEMO-999' }
  const wide = evaluateAcs({ contract, records: [...records, outside] })
  assert.equal(wide.ignored, 1)
  assert.deepEqual(wide.results.map(result => result.state), ['passed', 'unverified', 'unverified'])
})

test('AC-SDLC-003: 缺目标版本或观察的通过记录被拒绝,且不污染已有记录', async t => {
  const { store } = await tempStore(t)
  assert.equal((await importVerifications(store, { inputs: [recordFor('AC-DEMO-001')], contract, attempt: 'try-1' })).ok, true)
  const bad = [
    recordFor('AC-DEMO-002', { target: '' }),
    recordFor('AC-DEMO-002', { observed: '   ' }),
  ]
  const rejected = await importVerifications(store, { inputs: bad, contract, attempt: 'try-2' })
  assert.equal(rejected.ok, false)
  assert.deepEqual(rejected.errors.map(error => error.field), ['target', 'observed'])
  assert.equal(rejected.created, 0)
  const { records } = await store.listRecords('verification')
  assert.equal(records.length, 1, '被拒绝的批次不应写入任何记录')
  // A single bad entry rejects the whole batch, including the valid one next to it.
  const mixed = await importVerifications(store, { inputs: [recordFor('AC-DEMO-002'), recordFor('AC-DEMO-002', { method: '' })], contract })
  assert.equal(mixed.ok, false)
  assert.equal((await store.listRecords('verification')).records.length, 1)
})

test('AC-SDLC-010: 通过记录缺少证据引用时降级为证据不足,不判通过', () => {
  const bare = recordFor('AC-DEMO-001', { evidenceRefs: [] })
  const validation = validateVerification(bare, contract)
  assert.equal(validation.ok, false)
  assert.deepEqual(validation.errors.map(error => error.field), ['evidenceRefs'])
  // A record that reached storage before the rule existed (or from an older build) is still degraded at evaluation.
  const evaluation = evaluateAcs({ contract, records: [bare], target: 'candidate-7' })
  assert.equal(evaluation.results[0].state, 'unverified')
  assert.equal(evaluation.results[0].validity, 'missing-evidence')
  assert.equal(evaluation.outcome, 'incomplete')
})

test('人工 AC 只接受人工验证记录', () => {
  assert.equal(validateVerification(recordFor('AC-DEMO-003'), contract).ok, false)
  const human = recordFor('AC-DEMO-003', { verifier: { kind: 'human', id: 'mlamp' }, method: '按 UC 走一遍', observed: '文件与提示正确' })
  assert.equal(validateVerification(human, contract).ok, true)
  const evaluation = evaluateAcs({ contract, records: [recordFor('AC-DEMO-003'), human], target: 'candidate-7' })
  assert.equal(evaluation.results[2].state, 'passed')
})

test('当前尝试只检查自己的证据，历史缺件保留历史但不阻塞新通过', () => {
  const older = recordFor('AC-DEMO-001', { attempt: 'old', at: '2026-12-01T00:00:00Z',
    evidenceRefs: ['expired.log'] })
  const latest = recordFor('AC-DEMO-001', { attempt: 'new', at: '2026-12-02T00:00:00Z',
    evidenceRefs: ['current.log'] })
  for (const old of [older, { ...older, evidenceRefs: [] }]) {
    const probed = []
    const result = evaluateAcs({ contract, records: [old, latest], target: 'candidate-7',
      evidenceAvailable: ref => { probed.push(ref); return ref === 'current.log' } })
    assert.equal(result.results[0].state, 'passed')
    assert.deepEqual(result.results[0].evidenceRefs, ['current.log'])
    assert.deepEqual(probed, ['current.log'])
  }
  const missingCurrent = evaluateAcs({ contract, records: [latest, { ...latest, evidenceRefs: ['missing.log'] }],
    target: 'candidate-7', evidenceAvailable: ref => ref === 'current.log' })
  assert.equal(missingCurrent.results[0].validity, 'missing-evidence', 'all refs of the current attempt remain mandatory')
})

test('同一次尝试里通过与失败并存时停车为冲突', () => {
  const conflict = evaluateAcs({
    contract,
    records: [recordFor('AC-DEMO-001'), recordFor('AC-DEMO-001', { result: 'failed' })],
    target: 'candidate-7',
  })
  assert.equal(conflict.results[0].state, 'conflict')
  assert.equal(conflict.outcome, 'conflict')
})

test('旧契约版本或旧目标的记录显示过期,不能沿用通过', () => {
  const oldRevision = evaluateAcs({
    contract,
    records: [recordFor('AC-DEMO-001', { contractRevision: 0 })],
    target: 'candidate-7',
  })
  assert.equal(oldRevision.results[0].state, 'unverified')
  assert.equal(oldRevision.results[0].validity, 'stale')
  const oldTarget = evaluateAcs({ contract, records: [recordFor('AC-DEMO-001')], target: 'candidate-8' })
  assert.equal(oldTarget.results[0].validity, 'stale')
})

test('Host 为每条 AC 原因配稳定 code：客户端按 code 翻译，中文原文仍可回退', () => {
  const none = evaluateAcs({ contract, records: [], target: 'candidate-7' })
  assert.deepEqual(none.results.map(result => result.reasonI18n),
    [{ code: 'verification.no-record' }, { code: 'verification.no-record' }, { code: 'verification.no-record' }])
  assert.equal(none.results[0].reason, '没有验证记录')
  const stale = evaluateAcs({ contract, records: [recordFor('AC-DEMO-001', { contractRevision: 0 })], target: 'candidate-7' })
  assert.equal(stale.results[0].reasonI18n.code, 'verification.stale-revision')
  assert.equal(stale.results[0].reason, '契约版本已变，需要重验')
  // The workflow ledger carries `environment` beside the built contract, so the evaluator reads it from the contract
  // object it is handed (buildContract itself only freezes revision/specDigest/ACs).
  const envContract = { ...contract, environment: 'uat' }
  const envStale = evaluateAcs({ contract: envContract, records: [recordFor('AC-DEMO-001', { environment: 'prod' })],
    target: 'candidate-7' })
  assert.deepEqual(envStale.results[0].reasonI18n,
    { code: 'verification.stale-environment', values: { recorded: 'prod', current: 'uat' } })
  const failed = evaluateAcs({ contract, records: [recordFor('AC-DEMO-001', { result: 'failed' })], target: 'candidate-7' })
  assert.equal(failed.results[0].reasonI18n.code, 'verification.failed')
  const conflict = evaluateAcs({ contract,
    records: [recordFor('AC-DEMO-001'), recordFor('AC-DEMO-001', { result: 'failed' })], target: 'candidate-7' })
  assert.equal(conflict.results[0].reasonI18n.code, 'verification.conflict')
  const bare = evaluateAcs({ contract, records: [recordFor('AC-DEMO-001', { evidenceRefs: [] })], target: 'candidate-7' })
  assert.deepEqual(bare.results[0].reasonI18n, { code: 'verification.missing-evidence', values: { count: 1 } })
  const manual = evaluateAcs({ contract, records: [recordFor('AC-DEMO-003')], target: 'candidate-7' })
  assert.equal(manual.results[2].reasonI18n.code, 'verification.manual-needs-human')
})

test('最新尝试的失败不会被更早的通过掩盖', () => {
  const evaluation = evaluateAcs({
    contract,
    records: [
      recordFor('AC-DEMO-001', { attempt: 'try-1', at: '2026-12-01T00:00:00.000Z' }),
      recordFor('AC-DEMO-001', { attempt: 'try-2', at: '2026-12-02T00:00:00.000Z', result: 'failed', observed: '导出报错' }),
    ],
    target: 'candidate-7',
  })
  assert.equal(evaluation.results[0].state, 'failed')
  assert.equal(toGoalAcResults(evaluation)['AC-DEMO-001'], 'failed')
})

test('AC-008/009：例外保留失败并让整体成为「带例外验收」,过期例外不适用,硬规则在写入前被拒', () => {
  const single = contractOf({ acs: [AC_TABLE[0]] })
  const ac = single.acs[0]
  const failed = {
    acId: ac.id, acDigest: ac.digest, contractRevision: 1, specDigest: single.specDigest, target: 'candidate-7',
    environment: 'uat', verifier: { kind: 'program', id: 'gates' }, method: 'npm run verify', observed: '导出报错',
    evidenceRefs: ['artifacts/gates.log'], result: 'failed', attempt: 'try-2', at: '2026-12-03T00:00:00.000Z',
  }
  const exception = {
    acId: ac.id, acDigest: ac.digest, contractRevision: 1, specDigest: single.specDigest, target: 'candidate-7',
    environment: 'uat', reason: '已知缺陷，排下一版', actor: { kind: 'human', id: 'u1' }, at: '2026-12-03T01:00:00.000Z',
    failureDigest: evaluateAcs({ contract: single, records: [failed], target: 'candidate-7' }).results[0].failureDigest,
  }
  const accepted = evaluateAcs({ contract: single, records: [failed], exceptions: [exception], target: 'candidate-7' })
  // The failure stays in the result; the exception is an annotation, never a rewrite.
  assert.equal(accepted.results[0].state, 'failed')
  assert.equal(accepted.results[0].excepted, true)
  assert.equal(accepted.results[0].exception.reason, '已知缺陷，排下一版')
  assert.equal(accepted.outcome, 'accepted-with-exceptions')
  const recurrence = { ...failed, attempt: 'try-3', at: '2026-12-04T00:00:00Z' }
  const next = evaluateAcs({ contract: single, records: [failed, recurrence], exceptions: [exception], target: 'candidate-7' })
  assert.equal(next.outcome, 'failed', 'a previous risk acceptance cannot waive a new failure on the same version')
  assert.equal(next.results[0].excepted, undefined)
  const legacy = { ...exception }
  delete legacy.failureDigest
  assert.equal(evaluateAcs({ contract: single, records: [failed], exceptions: [legacy], target: 'candidate-7' }).outcome,
    'failed', 'unbound legacy exceptions must be reconfirmed')
  assert.notEqual(accepted.outcome, 'passed')
  const withoutException = evaluateAcs({ contract: single, records: [failed], target: 'candidate-7' })
  assert.equal(withoutException.outcome, 'failed')
  // An exception taken against an older contract revision stops applying, exactly like the record it excuses.
  const stale = evaluateAcs({ contract: single, records: [failed], exceptions: [{ ...exception, contractRevision: 0 }], target: 'candidate-7' })
  assert.equal(stale.results[0].excepted, undefined)
  assert.equal(stale.outcome, 'failed')
  // AC-009: a hard rule is refused at validation time, before any record exists.
  const hard = validateException({ acId: ac.id, reason: '赶发布', actor: { id: 'u1' } }, single, { nonWaivable: [ac.id] })
  assert.equal(hard.ok, false)
  assert.match(hard.errors.map(error => error.message).join('；'), /不可豁免/)
  const waivable = validateException({ acId: ac.id, reason: '赶发布', actor: { id: 'u1' } }, single, { nonWaivable: [] })
  assert.equal(waivable.ok, true)
  const anonymous = validateException({ acId: ac.id, reason: '赶发布' }, single, {})
  assert.equal(anonymous.ok, false)
})

test('同一 requestId 重放同一批导入不产生重复记录（M12 幂等）', async t => {
  const { store } = await tempStore(t)
  const now = () => '2026-12-01T00:00:00.000Z'
  const first = await importVerifications(store, { inputs: [recordFor('AC-DEMO-001')], contract, requestId: 'req-1', now })
  assert.equal(first.ok, true)
  assert.equal(first.created, 1)
  const second = await importVerifications(store, { inputs: [recordFor('AC-DEMO-001')], contract, requestId: 'req-1', now })
  assert.equal(second.ok, true)
  assert.equal(second.created, 0)
  assert.equal(second.records[0].id, first.records[0].id)
})

test('all replay conflicts are checked before a batch writes or repairs any earlier entry', async t => {
  const { store } = await tempStore(t)
  const inputs = [recordFor('AC-DEMO-001'), recordFor('AC-DEMO-002')]
  const first = await importVerifications(store, { inputs, contract, requestId: 'batch-replay' })
  const missing = first.records[0]
  await rm(store.recordPath(missing.id))
  await store.atomic(state => { state.recordRefs = state.recordRefs.filter(ref => ref.id !== missing.id) })
  const before = await readFile(store.file, 'utf8')
  await assert.rejects(importVerifications(store, { contract, requestId: 'batch-replay',
    inputs: [inputs[0], { ...inputs[1], observed: 'different' }] }), /不同.*验证内容/)
  await assert.rejects(readFile(store.recordPath(missing.id)), { code: 'ENOENT' })
  assert.equal(await readFile(store.file, 'utf8'), before)
})

test('concurrent identical imports retain the first timestamp and admit only one immutable record', async t => {
  const { store } = await tempStore(t), get = store.getRecord.bind(store)
  let release, ready, entered = 0
  const held = new Promise(resolve => { release = resolve })
  const both = new Promise(resolve => { ready = resolve })
  store.getRecord = async id => {
    const result = await get(id)
    if (!result && entered < 2) { entered++; if (entered === 2) ready(); await held }
    return result
  }
  const input = { inputs: [recordFor('AC-DEMO-001')], contract, requestId: 'concurrent-import' }
  const a = importVerifications(store, { ...input, now: () => '2026-12-01T00:00:01.000Z' })
  const b = importVerifications(store, { ...input, now: () => '2026-12-01T00:00:02.000Z' })
  await both; release()
  const results = await Promise.all([a, b])
  assert.equal(results.reduce((sum, result) => sum + result.created, 0), 1)
  assert.deepEqual(results[0].records, results[1].records)
  assert.equal((await store.listRecords('verification')).records.length, 1)
  assert.equal(store.ensureLoaded().recordRefs.length, 1)
})

// --- UC-METHOD-VERIFY (S3): 验证台账收紧 ---

const S3_TABLE = [
  { id: 'AC-S3-E01', title: '单测', scenario: '单元', action: '运行', expected: '通过', evidence: '单测', kind: 'E' },
  { id: 'AC-S3-C02', title: '契约', scenario: '契约', action: '验证', expected: '通过', evidence: '契约', kind: 'E' },
  { id: 'AC-S3-U03', title: 'UAT', scenario: '验收', action: '部署验证', expected: '可用', evidence: 'UAT', kind: 'E' },
  { id: 'AC-S3-M04', title: '人工', scenario: '人工', action: '确认', expected: '确认', evidence: '人工', kind: 'E' },
  { id: 'AC-S3-H05', title: '高风险', scenario: '风险', action: '确认', expected: '安全', evidence: '单测', kind: 'H' },
]
const s3Contract = buildContract({ revision: 2, specDigest: 'spec-s3', acs: S3_TABLE })
const s3Record = (acId, over = {}) => {
  const ac = s3Contract.acs.find(entry => entry.id === acId)
  return {
    acId,
    acDigest: ac.digest,
    contractRevision: s3Contract.revision,
    specDigest: s3Contract.specDigest,
    target: 'candidate-9',
    environment: 'uat',
    verifier: { kind: 'program', id: 'gates' },
    method: 'npm test',
    observed: 'passed',
    evidenceRefs: ['lib/live/verification.test.js:12'],
    result: 'passed',
    ...over,
  }
}
const s3Deployment = { state: 'success', commit: 'candidate-9', environment: 'uat', deploymentId: 'd-42', completedAt: '2026-12-01T00:00:00Z' }

test('local UAT requires a trusted service occurrence and becomes stale when it changes', async t => {
  const ac = s3Contract.acs.find(entry => entry.id === 'AC-S3-U03')
  const localRun = { trusted: true, ready: true, candidateCommit: 'candidate-9', candidateTree: 'tree-9',
    instanceId: 'instance-1', environment: 'uat', acDigest: ac.digest, pid: 1234, port: 8080 }
  const input = s3Record(ac.id, { candidate: { id: 'cand-9', commit: 'candidate-9', tree: 'tree-9',
    digest: 'digest-9', baseSha: 'base-9' }, ticketId: 'tkt-9',
    source: { kind: 'ticket', id: 'tkt-9', ticketId: 'tkt-9', goalId: 'G-9' }, localRunKey: localRunKey(localRun),
    operations: '业务账号执行获准测试，回查测试记录', observed: '回查结果符合预期',
    checks: [{ role: 'business', action: 'upload', result: 'passed', observed: '上传成功', evidenceRefs: ['artifact:upload'] }] })
  assert.equal(validateVerification(input, s3Contract).ok, false, 'a caller cannot self-attest a local run')
  assert.equal(validateVerification(input, s3Contract, { localRun }).ok, true,
    JSON.stringify(validateVerification(input, s3Contract, { localRun }).errors))
  assert.equal(validateVerification(input, s3Contract, { localRun: { ...localRun, ready: false } }).ok, false)
  assert.equal(validateVerification(input, s3Contract, { localRun: { ...localRun, candidateTree: 'other' } }).ok, false)
  assert.equal(validateVerification({ ...input, operations: '' }, s3Contract, { localRun }).ok, false)
  const { store } = await tempStore(t)
  const imported = await importVerifications(store, { inputs: [input], contract: s3Contract, localRun })
  assert.equal(imported.ok, true)
  const { records } = await store.listRecords('verification')
  assert.equal(evaluateAcs({ contract: s3Contract, records, target: input.target, localRun }).results[2].state, 'passed')
  const unreadableCheck = evaluateAcs({ contract: s3Contract, records, target: input.target, localRun,
    evidenceAvailable: ref => ref !== 'artifact:upload' }).results[2]
  assert.equal(unreadableCheck.validity, 'missing-evidence', 'a missing per-operation artifact invalidates the local UAT pass')
  for (const changed of [undefined, { ...localRun, instanceId: 'instance-2' }, { ...localRun, acDigest: 'changed' }]) {
    const verdict = evaluateAcs({ contract: s3Contract, records, target: input.target, localRun: changed }).results[2]
    assert.equal(verdict.state, 'unverified')
    assert.equal(verdict.validity, 'stale')
  }
})

test('AC-IMPORT-016 local pass requires the full role and CUX evidence matrix', () => {
  const keys = ['business:menu', 'business:upload', 'business:precheck', 'business:revise', 'business:cancel',
    'audit:cross-user-readonly', 'admin:config-version', 'unauthorized:direct-api', 'business:cux-state', 'business:no-ebs-push']
  const contract = buildContract({ specDigest: 'spec-import', acs: [{ requiredChecks:keys,id: 'AC-IMPORT-016', evidence: 'UAT', title: '角色矩阵' }] })
  const ac = contract.acs[0]
  const localRun = { trusted: true, ready: true, candidateCommit: 'commit', candidateTree: 'tree',
    instanceId: 'instance', environment: 'uat', acDigest: ac.digest, pid: 111, port: 8080 }
  const base = { acId: ac.id, acDigest: ac.digest, contractRevision: 1, specDigest: 'spec-import',
    target: 'commit', environment: 'uat', candidate: { id: 'cand', commit: 'commit', tree: 'tree', digest: 'digest', baseSha: 'base' },
    ticketId: 'tkt', source: { kind: 'ticket', id: 'tkt', ticketId: 'tkt', goalId: 'G-1' },
    verifier: { kind: 'judge', id: 'uat-agent' }, method: 'local-agent-uat', operations: '逐角色实测',
    observed: '实际结果与预期一致', evidenceRefs: ['artifact:uat'], result: 'passed', localRunKey: localRunKey(localRun) }
  assert.ok(validateVerification(base, contract, { localRun }).errors.some(item => item.field === 'checks'))
  const checks = keys.map(key => { const [role, action] = key.split(':'); return { role, action, result: 'passed', observed: '已核对', evidenceRefs: [`artifact:${key}`] } })
  assert.equal(validateVerification({ ...base, checks }, contract, { localRun }).ok, true)
  assert.equal(validateVerification({ ...base, checks: checks.slice(1) }, contract, { localRun }).ok, false)
})

test('UC-METHOD-VERIFY-01: 未知场景、kind 不符或伪造 kind 被拒绝', () => {
  const unknownInput = { ...s3Record('AC-S3-E01'), acId: 'AC-S3-XXX' }
  assert.equal(validateVerification(unknownInput, s3Contract).ok, false)
  assert.ok(validateVerification(unknownInput, s3Contract).errors.some(e => e.field === 'acId'))
  // 记录自报与契约不符的 kind
  const mismatch = validateVerification(s3Record('AC-S3-E01', { kind: 'H' }), s3Contract)
  assert.equal(mismatch.ok, false)
  assert.ok(mismatch.errors.some(e => e.field === 'kind'))
  // 契约缺 kind 时，后缀 E 的服务端推导仍生效；自报不一致拒绝
  const oldContract = buildContract({ revision: 1, specDigest: 'spec-old',
    acs: [{ id: 'AC-OLD-E01', title: 'x', evidence: '单测', kind: undefined }] })
  const oldAc = oldContract.acs[0]
  const oldBase = { acId: oldAc.id, acDigest: oldAc.digest, contractRevision: 1, specDigest: 'spec-old',
    target: 'candidate-9', environment: 'uat', verifier: { kind: 'program', id: 'gates' },
    method: 'npm test', observed: 'ok', evidenceRefs: ['lib/live/verification.test.js:1'], result: 'passed' }
  assert.equal(validateVerification(oldBase, oldContract).ok, true)
  const forged = validateVerification({ ...oldBase, kind: 'H' }, oldContract)
  assert.equal(forged.ok, false)
  assert.ok(forged.errors.some(e => e.field === 'kind'))
  // 无 kind 且无后缀：不得自报 kind 放行
  const bareContract = buildContract({ revision: 1, specDigest: 'spec-bare',
    acs: [{ id: 'AC-BARE-01', title: 'x', evidence: '单测' }] })
  const bareAc = bareContract.acs[0]
  assert.equal(validateVerification({ ...oldBase, acId: bareAc.id, acDigest: bareAc.digest, specDigest: 'spec-bare', kind: 'E' }, bareContract).ok, false)
})

test('UC-METHOD-VERIFY-01: 单测/契约通过记录必须有可定位证据引用', () => {
  for (const acId of ['AC-S3-E01', 'AC-S3-C02']) {
    // 纯说明文字拒绝
    const prose = validateVerification(s3Record(acId, { evidenceRefs: ['全部测试都通过了，人工看过没问题'] }), s3Contract)
    assert.equal(prose.ok, false)
    assert.ok(prose.errors.some(e => e.field === 'evidenceRefs'))
    // 无身份路径拒绝
    assert.equal(validateVerification(s3Record(acId, { evidenceRefs: ['artifacts/gates.log'] }), s3Contract).ok, false)
    // 测试/断言引用通过
    assert.equal(validateVerification(s3Record(acId, { evidenceRefs: ['test/foo.test.js:42'] }), s3Contract).ok, true)
    assert.equal(validateVerification(s3Record(acId, { evidenceRefs: ['case:exports-empty-data'] }), s3Contract).ok, true)
    // 闸门 acResults 工件引用通过
    const gateRef = `artifacts/gate-run1-1a2b3c4d-${'a'.repeat(64)}.log`
    assert.equal(validateVerification(s3Record(acId, { evidenceRefs: [gateRef] }), s3Contract).ok, true)
    assert.equal(validateVerification(s3Record(acId, { evidenceRefs: ['artifacts/gates.log'], evidenceSha256: 'b'.repeat(64), evidenceBytes: 10 }), s3Contract).ok, true)
    // trace 命中通过：traceRef 或 options.trace
    assert.equal(validateVerification(s3Record(acId, { that: undefined, traceRef: 'method:trace#AC-S3-E01' }), s3Contract).ok, true)
    assert.equal(validateVerification(s3Record(acId, { trace: undefined }), s3Contract, { trace: [{ acId, covered: true }] }).ok, true)
  }
})

test('UC-METHOD-VERIFY-01: UAT 通过记录必须绑定真实部署与环境', () => {
  // 缺部署绑定
  const noDeploy = validateVerification(s3Record('AC-S3-U03'), s3Contract)
  assert.equal(noDeploy.ok, false)
  assert.ok(noDeploy.errors.some(e => ['deployment', 'deploymentKey', 'environment'].includes(e.field)))
  // 环境不符
  const envMismatch = validateVerification(s3Record('AC-S3-U03'), s3Contract,
    { deployment: { ...s3Deployment, environment: 'prod' } })
  assert.equal(envMismatch.ok, false)
  // commit 不符
  const commitMismatch = validateVerification(s3Record('AC-S3-U03'), s3Contract,
    { deployment: { ...s3Deployment, commit: 'other' } })
  assert.equal(commitMismatch.ok, false)
  // 未成功部署
  assert.equal(validateVerification(s3Record('AC-S3-U03'), s3Contract,
    { deployment: { ...s3Deployment, state: 'failed' } }).ok, false)
  // 记录内绑定一致才通过
  const ok = validateVerification(s3Record('AC-S3-U03', { deployment: s3Deployment }), s3Contract)
  assert.equal(ok.ok, true)
  // deploymentKey 与提供部署不一致拒绝
  assert.equal(validateVerification(s3Record('AC-S3-U03', { deployment: { ...s3Deployment, deploymentId: 'd-99' } }),
    s3Contract, { deployment: s3Deployment }).ok, false)
  // 工单 deployed 状态不能代替部署证据
  assert.equal(validateVerification(s3Record('AC-S3-U03', { deployed: true }), s3Contract).ok, false)
})

test('UC-METHOD-VERIFY-01: 人工 AC 只接受 human，非法 traceRef 被拒绝', () => {
  assert.equal(validateVerification(s3Record('AC-S3-M04', { verifier: { kind: 'judge', id: 'goal-autonomy' } }), s3Contract).ok, false)
  assert.equal(validateVerification(s3Record('AC-S3-M04', { verifier: { kind: 'program', id: 'gates' } }), s3Contract).ok, false)
  const human = validateVerification(s3Record('AC-S3-M04', { verifier: { kind: 'human', id: 'mlamp' }, evidenceRefs: ['人工验收记录'] }), s3Contract)
  assert.equal(human.ok, true)
  for (const bad of ['', '   ', '随便写的', 'x'.repeat(501)]) {
    const res = validateVerification(s3Record('AC-S3-E01', { traceRef: bad }), s3Contract)
    assert.equal(res.ok, false)
    assert.ok(res.errors.some(e => e.field === 'traceRef'))
  }
})

test('UC-METHOD-VERIFY-01: 过期 specDigest/acDigest/target/revision 被拒绝，旧记录仍可读', async t => {
  const bad = [
    s3Record('AC-S3-E01', { specDigest: 'old-spec' }),
    s3Record('AC-S3-E01', { acDigest: 'old-digest' }),
    s3Record('AC-S3-E01', { contractRevision: 1 }),
    s3Record('AC-S3-E01', { target: '' }),
  ]
  for (const input of bad) {
    const res = validateVerification(input, s3Contract)
    assert.equal(res.ok, false, JSON.stringify(input))
  }
  // 旧格式记录（无 kind/traceRef/部署字段）读取不崩溃、不误判通过
  const legacyContract = buildContract({ revision: 1, specDigest: 'spec-legacy',
    acs: [{ id: 'AC-LEGACY-E01', title: '旧', evidence: '单测' }] })
  const legacyAc = legacyContract.acs[0]
  const legacy = { acId: legacyAc.id, acDigest: legacyAc.digest, contractRevision: 1, specDigest: 'spec-legacy',
    target: 'candidate-7', environment: 'uat', verifier: { kind: 'program', id: 'gates' },
    method: 'npm test', observed: 'ok', result: 'passed' }
  const evaluated = evaluateAcs({ contract: legacyContract, records: [legacy], target: 'candidate-7' })
  assert.equal(evaluated.results[0].state, 'unverified')
  // 旧记录缺 evidenceRefs 仍按既有规则判未验证
  assert.equal(validateVerification({ ...legacy, evidenceRefs: [] }, legacyContract).ok, false)
})

test('UC-METHOD-VERIFY-01: 导入持久化 kind/traceRef/部署绑定，失败批量不污染', async t => {
  const { store } = await tempStore(t)
  const first = await importVerifications(store, { inputs: [s3Record('AC-S3-E01')], contract: s3Contract, attempt: 'try-1' })
  assert.equal(first.ok, true)
  assert.equal(first.records[0].kind, 'verification')
  assert.equal(first.records[0].acKind, 'E')
  const traceRecord = s3Record('AC-S3-C02', { traceRef: 'method:trace#AC-S3-C02', evidenceRefs: ['case:contract'] })
  const imported = await importVerifications(store, { inputs: [traceRecord], contract: s3Contract, attempt: 'try-2' })
  assert.equal(imported.ok, true)
  assert.equal(imported.records[0].traceRef, 'method:trace#AC-S3-C02')
  const uat = s3Record('AC-S3-U03', { deployment: s3Deployment, verifier: { kind: 'program', id: 'full-verify:deploy' }, method: 'full-verify' })
  const importedUat = await importVerifications(store, { inputs: [uat], contract: s3Contract, attempt: 'try-3' })
  assert.equal(importedUat.ok, true)
  assert.ok(importedUat.records[0].deploymentKey)
  assert.equal(importedUat.records[0].deploymentCommit, 'candidate-9')
  assert.equal(importedUat.records[0].deploymentEnvironment, 'uat')
  const before = ((await store.listRecords('verification')).records).length
  // 一批中有非法记录：整批拒绝且不写入
  const mixed = await importVerifications(store, { inputs: [
    s3Record('AC-S3-E01', { attempt: 'try-4', evidenceRefs: ['lib/live/verification.test.js:2'] }),
    s3Record('AC-S3-U03', { attempt: 'try-4' }),
  ], contract: s3Contract, attempt: 'try-4' })
  assert.equal(mixed.ok, false)
  assert.equal(((await store.listRecords('verification')).records).length, before)
})
