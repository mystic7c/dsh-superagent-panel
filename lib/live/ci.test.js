import { test } from 'node:test'
import assert from 'node:assert/strict'
import { allReportedChecksPass, collectChecks, evaluateRequiredChecks, prReadyOf } from './ci.js'

const runs = (...entries) => ({ totalCount: entries.length, complete: true,
  runs: entries.map(([name, conclusion, status = 'completed']) => ({ kind: 'check-run', name, status, conclusion })) })

test('必需检查全 success 才算通过', () => {
  const result = evaluateRequiredChecks({ requiredChecks: ['ci / gates', 'ci / render'],
    checkRuns: runs(['ci / gates', 'success'], ['ci / render', 'success']), combined: { statuses: [] } })
  assert.equal(result.ready, true)
})

test('skipped/neutral/cancelled/失败/等待/缺失都不是通过（AC-017）', () => {
  for (const [entry, bucket] of [[['x', 'skipped'], 'failed'], [['x', 'neutral'], 'failed'],
    [['x', 'cancelled'], 'failed'], [['x', 'failure'], 'failed'], [['x', null, 'in_progress'], 'pending']]) {
    const result = evaluateRequiredChecks({ requiredChecks: ['x'], checkRuns: runs(entry), combined: { statuses: [] } })
    assert.equal(result.ready, false, String(entry))
    assert.deepEqual(result[bucket], ['x'])
  }
  const missing = evaluateRequiredChecks({ requiredChecks: ['x'], checkRuns: runs(), combined: { statuses: [] } })
  assert.equal(missing.ready, false)
  assert.deepEqual(missing.missing, ['x'])
})

test('没有配置必需清单、清单没读全、没有 sha 都不算 pr-ready', async () => {
  assert.equal(evaluateRequiredChecks({ requiredChecks: [], checkRuns: runs(), combined: { statuses: [] } }).ready, false)
  assert.equal(evaluateRequiredChecks({ requiredChecks: ['x'], checkRuns: { runs: [{ name: 'x', conclusion: 'success' }], complete: false },
    combined: { statuses: [] } }).ready, false)
  const noSha = await prReadyOf({ client: {}, sha: '', requiredChecks: ['x'] })
  assert.equal(noSha.ready, false)
})

test('legacy status contexts 与 check runs 合并后按名字匹配', async () => {
  const checks = collectChecks({ checkRuns: runs(['ci / gates', 'success']),
    combined: { statuses: [{ kind: 'status', name: 'ci / gates', state: 'success' }] } })
  assert.equal(checks.length, 2)
  const result = await prReadyOf({ client: {
    listCheckRuns: async () => runs(['ci / gates', 'success'], ['ci / render', 'success']),
    getCombinedStatus: async () => ({ statuses: [] }) }, sha: 'a'.repeat(40), requiredChecks: ['ci / gates', 'ci / render'] })
  assert.equal(result.ready, true)
})

test('allReportedChecksPass: every reported check green is the only pass; no checks is unjudged', async () => {
  const client = (checkRuns, combined = { statuses: [] }) => ({
    listCheckRuns: async () => checkRuns, getCombinedStatus: async () => combined })
  const green = await allReportedChecksPass({ client: client(runs(['ci / gates', 'success'], ['ci / render', 'success'])),
    sha: 'a'.repeat(40) })
  assert.equal(green.ready, true)
  const red = await allReportedChecksPass({ client: client(runs(['ci / gates', 'failure'])), sha: 'a'.repeat(40) })
  assert.equal(red.ready, false)
  assert.deepEqual(red.failed, ['ci / gates'])
  const running = await allReportedChecksPass({ client: client(runs(['ci / gates', null, 'in_progress'])), sha: 'a'.repeat(40) })
  assert.equal(running.ready, false)
  assert.deepEqual(running.pending, ['ci / gates'])
  const empty = await allReportedChecksPass({ client: client(runs()), sha: 'a'.repeat(40) })
  assert.equal(empty.ready, false)
  assert.match(empty.reason, /还没有任何 CI 检查结果/)
  const prStatus = await allReportedChecksPass({ client: client(runs(), { statuses: [{ name: 'pr', state: 'failure' }] }),
    sha: 'a'.repeat(40) })
  assert.equal(prStatus.ready, false)
})
