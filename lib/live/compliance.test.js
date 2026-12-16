import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCompliance, complianceAttentionOf, normalizeReview } from './compliance.js'
import { nodeOutcomeOf } from './workflow-run.js'

const CONTRACT = {
  methodProfile: 'sa-method@1', methodDigest: 'method-ui', risk: 'M', specDigest: 'spec-dig',
  specRef: { specId: 'SPEC-100', version: '1.0.0', status: 'approved', path: 'docs/specs/uc-100.md' },
  acs: [
    { id: 'UC-100-H01', kind: 'H', title: '正常导出', evidence: '单测' },
    { id: 'UC-100-E01', kind: 'E', title: '异常边界', evidence: '契约' },
    { id: 'UC-100-INV-001', kind: 'INV', title: '不变式', evidence: '单测' },
  ],
}
const NODES = [
  { id: 'implement', outputs: { redEvidence: [
    { scenarioIds: ['UC-100-E01'], command: 'npm test', exitCode: 1, artifact: 'red.log', at: '2026-01-01T00:00:00Z' }] } },
  { id: 'review', outputs: { review: {
    verdict: 'pass', evidenceRefs: ['review.log'], scenarios: ['UC-100-H01'],
    dimensions: {
      architecture: { verdict: 'pass', findings: [] },
      contract: { verdict: 'pass', findings: [] },
      ux: { verdict: 'pass', findings: [] },
      dataEffects: { verdict: 'pass', findings: [] },
    } } } },
]

test('UC-METHOD-UI-01 buildCompliance aggregates baseline, scenarios, Red evidence, four-dimension review and gaps', () => {
  const compliance = buildCompliance({
    contract: CONTRACT, nodes: NODES, method: { profile: 'sa-method@1', digest: 'method-ui', mode: 'shadow' },
    acRows: [{ id: 'UC-100-H01', state: 'passed' }],
  })
  assert.equal(compliance.baseline.specId, 'SPEC-100')
  assert.equal(compliance.baseline.version, '1.0.0')
  assert.equal(compliance.baseline.status, 'approved')
  assert.equal(compliance.baseline.risk, 'M')
  assert.equal(compliance.baseline.methodProfile, 'sa-method@1')
  assert.equal(compliance.baseline.mode, 'shadow')
  assert.deepEqual(compliance.scenarios.kinds, { H: 1, E: 1, INV: 1 })
  assert.equal(compliance.scenarios.total, 3)
  assert.equal(compliance.scenarios.covered, 1)
  assert.equal(compliance.scenarios.items.find(item => item.id === 'UC-100-E01').red, true)
  assert.equal(compliance.red.length, 1)
  assert.equal(compliance.review.verdict, 'pass')
  assert.equal(compliance.review.dimensions.dataEffects.verdict, 'pass')
  assert.equal(compliance.compliant, false)
  assert.ok(compliance.gaps.some(gap => gap.kind === 'scenario' && gap.id === 'UC-100-INV-001'))
  assert.ok(compliance.gaps.some(gap => gap.kind === 'red' && gap.id === 'UC-100-INV-001'))
  assert.ok(compliance.gaps.some(gap => gap.kind === 'scenario' && gap.id === 'UC-100-E01'))
  assert.ok(!compliance.gaps.some(gap => gap.kind === 'red' && gap.id === 'UC-100-E01'))
  const attention = complianceAttentionOf(compliance)
  assert.ok(attention.length > 0)
  assert.ok(attention.every(item => item.kind === 'compliance'))
})

test('UC-METHOD-UI-01 buildCompliance degrades safely for legacy goals without method data', () => {
  const legacy = buildCompliance({})
  assert.equal(legacy.compliant, null)
  assert.equal(legacy.review.verdict, 'missing')
  assert.equal(legacy.review.dimensions.architecture.verdict, 'missing')
  assert.deepEqual(legacy.gaps, [])
  assert.deepEqual(complianceAttentionOf(legacy), [])
  assert.deepEqual(complianceAttentionOf(null), [])
  const partial = buildCompliance({ contract: { methodProfile: 'sa-method@1' } })
  assert.equal(partial.review.verdict, 'missing')
  assert.ok(partial.gaps.some(gap => gap.kind === 'review'))
})

test('UC-METHOD-UI-01 a clean compliant projection produces no compliance attention', () => {
  const compliance = buildCompliance({
    contract: { ...CONTRACT, acs: [
      { id: 'UC-100-H01', kind: 'H', title: '正常导出', evidence: '单测', state: 'passed' },
      { id: 'UC-100-E01', kind: 'E', title: '异常边界', evidence: '契约', state: 'passed' },
      { id: 'UC-100-INV-001', kind: 'INV', title: '不变式', evidence: '单测', state: 'passed' },
    ] },
    nodes: [
      { outputs: { redEvidence: [{ scenarioIds: ['UC-100-H01', 'UC-100-E01', 'UC-100-INV-001'], command: 'npm test', exitCode: 1 }] } },
      NODES[1],
    ],
  })
  assert.equal(compliance.compliant, true)
  assert.deepEqual(compliance.gaps, [])
  assert.deepEqual(complianceAttentionOf(compliance), [])
})

test('UC-METHOD-UI-01 missing Red evidence on a behavior scenario (H/E/INV) is a gap and enters compliance attention', () => {
  const compliance = buildCompliance({
    contract: { ...CONTRACT, acs: [
      { id: 'UC-100-H01', kind: 'H', title: '正常导出', evidence: '单测', state: 'passed' },
      { id: 'UC-100-E01', kind: 'E', title: '异常边界', evidence: '契约', state: 'passed' },
      { id: 'UC-100-INV-001', kind: 'INV', title: '不变式', evidence: '单测', state: 'passed' },
    ] },
    nodes: [
      { outputs: { redEvidence: [{ scenarioIds: ['UC-100-E01', 'UC-100-INV-001'], command: 'npm test', exitCode: 1 }] } },
      NODES[1],
    ],
  })
  assert.equal(compliance.compliant, false)
  assert.deepEqual(compliance.gaps.filter(gap => gap.kind === 'red'), [
    { kind: 'red', message: 'UC-100-H01', id: 'UC-100-H01' },
  ])
  const attention = complianceAttentionOf(compliance)
  assert.ok(attention.some(item => item.kind === 'compliance' && item.gapKind === 'red' && item.acId === 'UC-100-H01'))
})

test('UC-METHOD-UI-01 nodeOutcomeOf review-code persists structured four-dimension review', () => {
  const report = '结论\n```json\n' + JSON.stringify({
    verdict: 'pass',
    dimensions: {
      architecture: { verdict: 'pass', findings: [] },
      contract: { verdict: 'pass', findings: [] },
      ux: { verdict: 'pass', findings: [] },
      dataEffects: { verdict: 'pass', findings: [] },
    },
    evidenceRefs: ['review.log'], scenarios: ['UC-100-H01'],
  }) + '\n```'
  const outcome = nodeOutcomeOf({ node: { id: 'review', taskRole: 'review-code', deliverable: 'report', reportSchema: 'method@1' },
    ticket: { id: 't', status: 'closed', links: { report: { text: report } }, workflow: {} }, run: {},
    contract: { acs: [{ id: 'UC-100-H01' }] } })
  assert.equal(outcome.state, 'succeeded')
  assert.equal(outcome.outputs.review.verdict, 'pass')
  assert.equal(outcome.outputs.review.dimensions.dataEffects.verdict, 'pass')
  assert.deepEqual(outcome.outputs.review.evidenceRefs, ['review.log'])
  assert.equal(normalizeReview(outcome.outputs.review).verdict, 'pass')
})

test('UC-METHOD-UI-01 failed review-code outcome still persists structured review and blocking', () => {
  const report = '结论\n```json\n' + JSON.stringify({
    verdict: 'fail',
    dimensions: {
      architecture: { verdict: 'pass', findings: [] },
      contract: { verdict: 'pass', findings: [] },
      ux: { verdict: 'pass', findings: [] },
      dataEffects: { verdict: 'fail', findings: ['事务边界丢失'] },
    },
    blocking: ['事务边界丢失'],
    evidenceRefs: ['review.log'], scenarios: ['UC-100-H01'],
  }) + '\n```'
  const outcome = nodeOutcomeOf({ node: { id: 'review', taskRole: 'review-code', deliverable: 'report', reportSchema: 'method@1' },
    ticket: { id: 't', status: 'closed', links: { report: { text: report } }, workflow: {} }, run: {},
    contract: { acs: [{ id: 'UC-100-H01' }] } })
  assert.equal(outcome.state, 'failed')
  assert.equal(outcome.failureClass, 'code-defect')
  assert.equal(outcome.outputs.review.verdict, 'fail')
  assert.equal(outcome.outputs.review.dimensions.dataEffects.verdict, 'fail')
  assert.deepEqual(outcome.outputs.review.blocking, ['事务边界丢失'])
  const compliance = buildCompliance({
    contract: { ...CONTRACT, acs: [{ id: 'UC-100-H01', kind: 'H', title: '正常导出', evidence: '单测', state: 'passed' }] },
    nodes: [{ id: 'review', outputs: outcome.outputs }],
  })
  assert.equal(compliance.review.verdict, 'fail')
  assert.equal(compliance.review.dimensions.dataEffects.verdict, 'fail')
  assert.deepEqual(compliance.review.blocking, ['事务边界丢失'])
  assert.ok(compliance.gaps.some(gap => gap.kind === 'review' && gap.message === '事务边界丢失'))
  assert.equal(compliance.compliant, false)
})
