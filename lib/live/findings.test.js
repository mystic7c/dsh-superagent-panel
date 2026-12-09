import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findingCategoryOfRun, findingMatchesTarget, findingsCounts, markFindingsFixed,
  mergeFindings, normalizeFinding, routeOfFinding } from './findings.js'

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
  const fixed = markFindingsFixed(merged.findings, 'v1')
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

test('version binding: a fix on another target does not close the finding', () => {
  const finding = normalizeFinding({ phenomenon: 'a', target: 'v1' })
  assert.equal(findingMatchesTarget(finding, 'v1'), true)
  assert.equal(findingMatchesTarget(finding, 'v2'), false)
  const [kept] = markFindingsFixed([finding], 'v2')
  assert.equal(kept.state, 'open')
})

test('run failure classification maps external/environment codes away from code fixes', () => {
  assert.equal(findingCategoryOfRun({ errorCode: 'prepare_failed' }, {}), 'environment')
  assert.equal(findingCategoryOfRun({ stopReason: 'worker_lost' }, {}), 'environment')
  assert.equal(findingCategoryOfRun({ errorCode: 'gate_failed' }, {}), 'code-defect')
  assert.equal(findingCategoryOfRun({ stopReason: 'business-ambiguity' }, {}), 'business-ambiguity')
  assert.equal(findingCategoryOfRun({}, {}), 'code-defect')
})
