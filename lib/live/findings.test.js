import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkflowStore } from './workflow-store.js'
import { findingCategoryOfRun, findingSnapshotOf, findingsCounts, findingsReadyForFinal, markFindingsFixed, markFindingsVerified,
  mergeFindings, normalizeFinding, parseFindingsReport, routeOfFinding } from './findings.js'

test('finding review snapshots survive resolution and replay but change with a new observation or contract', () => {
  const observation = { category: 'environment', phenomenon: 'deploy-502', summary: 'UAT 502', target: 'v1' }
  const contract = { revision: 1, target: 'v1', specDigest: 'spec', confirmationRef: 'confirm-1' }
  const first = mergeFindings([], [observation], { source: 'report-A', at: '2026-12-12T00:00:00Z' }).findings[0]
  const digest = findingSnapshotOf(first, contract)
  const resolved = { ...first, state: 'verified', resolution: 'restored', verifiedTarget: 'v1', resolvedAt: 'later' }
  assert.equal(findingSnapshotOf(resolved, contract), digest)
  const replay = mergeFindings([resolved], [observation], { source: 'report-A' }).findings[0]
  assert.equal(findingSnapshotOf(replay, contract), digest)
  const recurrence = mergeFindings([resolved], [observation], { source: 'report-B' }).findings[0]
  assert.notEqual(findingSnapshotOf(recurrence, contract), digest)
  assert.notEqual(findingSnapshotOf(first, { ...contract, revision: 2 }), digest)
  assert.notEqual(findingSnapshotOf(first, { ...contract, confirmationRef: 'confirm-2' }), digest)
})

test('finding identity is stable across rewording when the phenomenon is explicit', () => {
  const a = normalizeFinding({ category: 'code-defect', acIds: ['ac-x-1'], phenomenon: 'login-500', summary: '登录 500' })
  const b = normalizeFinding({ category: 'code-defect', acIds: ['AC-X-1'], phenomenon: '  Login-500 ', summary: '登录报错' })
  assert.equal(a.id, b.id)
  assert.deepEqual(a.acIds, ['AC-X-1'])
  // Without a phenomenon slug, the normalized summary is the key (whitespace is noise).
  const c = normalizeFinding({ acIds: ['AC-X-1'], summary: '登录 500' })
  const d = normalizeFinding({ acIds: ['AC-X-1'], summary: '  登录   500 ' })
  assert.equal(c.id, d.id)
  // Category is part of the identity: an environment fault is not the same fix item as a code defect.
  const environment = normalizeFinding({ category: 'environment', acIds: ['AC-X-1'], phenomenon: 'login-500' })
  assert.notEqual(environment.id, a.id)
})

test('a recurring phenomenon reuses its finding, reopens after verification and counts occurrences', () => {
  const first = normalizeFinding({ phenomenon: 'login-500', summary: '登录 500', category: 'code-defect', target: 'v1' })
  const merged = mergeFindings([], [{ phenomenon: 'login-500', summary: '登录 500', target: 'v1' }],
    { at: '2026-01-01T00:00:00Z' })
  assert.equal(merged.created, 1)
  const fixed = markFindingsFixed(merged.findings)
  assert.equal(fixed[0].state, 'fixed')
  const verified = fixed.map(finding => ({ ...finding, state: 'verified' }))
  const again = mergeFindings(verified, [{ phenomenon: 'login-500', summary: '登录 500 复发', target: 'v1' }],
    { at: '2026-01-02T00:00:00Z' })
  assert.equal(again.created, 0)
  assert.equal(again.merged, 1)
  assert.equal(again.findings[0].id, first.id)
  assert.equal(again.findings[0].occurrences, 2)
  assert.equal(again.findings[0].state, 'open')
})

test('routing: code→implement, ambiguity→requirements, environment→environment; counts separate them', () => {
  assert.equal(routeOfFinding({ category: 'code-defect' }), 'implement')
  assert.equal(routeOfFinding({ category: 'business-ambiguity' }), 'requirements')
  assert.equal(routeOfFinding({ category: 'environment' }), 'environment')
  const { findings } = mergeFindings([], [
    { phenomenon: 'a', category: 'code-defect', acIds: ['AC-1'] },
    { phenomenon: 'b', category: 'environment', acIds: ['AC-1'] },
    { phenomenon: 'c', category: 'business-ambiguity', acIds: ['AC-2'] },
  ])
  assert.deepEqual(findingsCounts(findings),
    { total: 3, open: 3, fixed: 0, verified: 0, environment: 1, business: 1, code: 1 })
})

test('verification is bound to the target: another version invalidates it', () => {
  const finding = normalizeFinding({ phenomenon: 'a', target: 'v1' })
  const [fixed] = markFindingsFixed([finding])
  assert.equal(fixed.state, 'fixed')
  const [verified] = markFindingsVerified([fixed], 'v1')
  assert.equal(verified.state, 'verified')
  assert.equal(verified.verifiedTarget, 'v1')
  assert.equal(findingsReadyForFinal([verified], 'v1'), true)
  const [stale] = markFindingsVerified([verified], 'v2')
  assert.equal(stale.state, 'fixed', '换版本后旧验证失效，必须重验')
  assert.equal(findingsReadyForFinal([stale], 'v2'), false)
})

test('a test report must carry one parseable findings JSON block', () => {
  const ok = parseFindingsReport('结论见下\n```json\n{"findings":[{"phenomenon":"login-500","summary":"登录 500","acIds":["AC-1"]}]}\n```\n')
  // F05/AC-024：报告自带的被测身份与覆盖清单随 findings 一起解析；没有声明时 meta 为空，不是“匹配所有版本”。
  const bound = parseFindingsReport('```json\n{"target":"abc1234","environment":"uat","checked":["fnd_1"],"findings":[]}\n```')
  assert.deepEqual(bound.meta, { target: 'abc1234', environment: 'uat', build: '', checked: ['fnd_1'] })
  assert.equal(bound.findings.length, 0)
  assert.equal(parseFindingsReport('```json\n{"findings":[]}\n```').meta.checked, null)
  assert.equal(ok.error, undefined)
  assert.equal(ok.findings.length, 1)
  assert.equal(ok.findings[0].phenomenon, 'login-500')
  const array = parseFindingsReport('```json\n[{"summary":"x"}]\n```')
  assert.equal(array.findings.length, 1)
  assert.match(parseFindingsReport('没有 JSON').error, /没有/)
  assert.match(parseFindingsReport('```json\n{bad}\n```').error, /无法解析/)
})

test('run failure classification maps external/environment codes away from code fixes', () => {
  assert.equal(findingCategoryOfRun({ errorCode: 'prepare_failed' }, {}), 'environment')
  assert.equal(findingCategoryOfRun({ stopReason: 'worker_lost' }, {}), 'environment')
  assert.equal(findingCategoryOfRun({ errorCode: 'gate_failed' }, {}), 'code-defect')
  assert.equal(findingCategoryOfRun({ stopReason: 'business-ambiguity' }, {}), 'business-ambiguity')
  assert.equal(findingCategoryOfRun({}, {}), 'code-defect')
})

test('merging the same report twice is idempotent and does not overturn a human resolution', () => {
  const incoming = [{ phenomenon: 'deploy-502', category: 'environment', summary: 'UAT 部署环境 502' }]
  const first = mergeFindings([], incoming, { source: 'tkt-test-1' })
  assert.equal(first.created, 1)
  assert.equal(first.findings[0].source, 'tkt-test-1')
  // 人处理后收成 verified；控制器重试归并节点时读到的还是同一张测试报告。
  const resolved = first.findings.map(finding => ({ ...finding, state: 'verified', verifiedBy: 'human', verifiedTarget: 'v1' }))
  const replay = mergeFindings(resolved, incoming, { source: 'tkt-test-1' })
  assert.equal(replay.merged, 0, '同一份报告不重复计入 recurrence')
  assert.equal(replay.findings[0].occurrences, 1)
  assert.equal(replay.findings[0].state, 'verified', '旧报告的文本不能推翻人工结论')
  // 新一轮测试（新报告）再报同一现象，才是复发。
  const nextRound = mergeFindings(replay.findings, incoming, { source: 'tkt-test-2' })
  assert.equal(nextRound.findings[0].occurrences, 2)
  assert.equal(nextRound.findings[0].state, 'open')
  assert.equal(nextRound.findings[0].source, 'tkt-test-2')
})

test('A/B/A report replay remains idempotent after ledger reload and preserves observation provenance', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'superagent-findings-'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const options = { stateDir, goalId: 'G-findings' }
  const store = new WorkflowStore(options)
  await store.load()
  await store.claim()
  const input = target => [{ phenomenon: 'login-500', target, summary: `failure on ${target}`,
    evidenceRefs: [`evidence-${target}`] }]
  const a = mergeFindings([], input('build-a'), { source: 'report-a', at: '2026-01-01T00:00:00Z' })
  const b = mergeFindings(a.findings, input('build-b'), { source: 'report-b', at: '2026-01-02T00:00:00Z' })
  const resolved = markFindingsVerified(markFindingsFixed(b.findings), 'build-b')
  await store.atomic(next => { next.findings = resolved; return next })
  const reopened = new WorkflowStore(options)
  await reopened.load()
  const before = JSON.stringify(reopened.ensureLoaded().findings)
  const replay = mergeFindings(reopened.ensureLoaded().findings, input('build-a'),
    { source: 'report-a', at: '2026-01-03T00:00:00Z' })
  assert.equal(replay.created, 0)
  assert.equal(replay.merged, 0)
  assert.equal(JSON.stringify(replay.findings), before, 'replay must not change resolution, target or timestamps')
  assert.deepEqual(replay.findings[0].observations.map(row => [row.source, row.target, row.evidenceRefs]),
    [['report-a', 'build-a', ['evidence-build-a']], ['report-b', 'build-b', ['evidence-build-b']]])
  const recurrence = mergeFindings(replay.findings, input('build-c'), { source: 'report-c' })
  assert.equal(recurrence.findings[0].id, a.findings[0].id)
  assert.equal(recurrence.findings[0].state, 'open')
  assert.equal(recurrence.findings[0].occurrences, 3)
  assert.equal(recurrence.findings[0].observations.length, 3)
  assert.equal(replay.findings[0].observations.length, 2, 'merge does not mutate caller history')
})

test('legacy findings retain their last known source and duplicate rows in one report count once', () => {
  const legacy = { ...normalizeFinding({ phenomenon: 'login-500', target: 'v1', source: 'report-a' }),
    occurrences: 7, state: 'verified', verifiedTarget: 'v1' }
  const input = [{ phenomenon: 'login-500', target: 'v2' }]
  const next = mergeFindings([legacy], [...input, ...input], { source: 'report-b' })
  assert.equal(next.merged, 1)
  assert.equal(next.findings[0].occurrences, 8)
  const replay = mergeFindings(next.findings, input, { source: 'report-a' })
  assert.equal(replay.merged, 0)
  assert.equal(replay.findings[0].target, 'v2')
  assert.equal(replay.findings[0].observations.length, 2)
  assert.equal(legacy.observations, undefined)
})

test('report identity comes from the controller and is scoped to each phenomenon', () => {
  const report = [{ phenomenon: 'a', source: 'forged' }, { phenomenon: 'b', source: 'forged' }]
  const initial = mergeFindings([], report, { source: 'report-a' })
  assert.equal(initial.created, 2)
  assert.deepEqual(initial.findings.map(row => row.source), ['report-a', 'report-a'])
  const again = mergeFindings(initial.findings, report, { source: 'report-b' })
  assert.equal(again.merged, 2)
  assert.deepEqual(again.findings.map(row => row.occurrences), [2, 2])
})
