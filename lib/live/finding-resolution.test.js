import test from 'node:test'
import assert from 'node:assert/strict'
import { findingResolutionProblem, readFindingResolutions } from './finding-resolution.js'
import { findingSnapshotOf } from './findings.js'
import { recordDigest } from './workflow-store.js'

function fixture() {
  const actor = { kind: 'local-operator', id: 'operator' }, note = 'reviewed current observation'
  const contract = { revision: 2, target: 'candidate', environment: 'uat', specDigest: 'spec', confirmationRef: 'confirm' }
  const finding = { id: 'fnd-env', fingerprint: 'fp', category: 'environment', state: 'open', target: 'candidate',
    summary: '502', source: 'report-A', acIds: ['AC-1'], occurrences: 1, lastSeenAt: 'observed' }
  const digest = findingSnapshotOf(finding, contract)
  const record = { id: 'resolution', kind: 'decision', decision: 'resolve-finding', findingId: finding.id,
    category: finding.category, target: contract.target, contractRevision: 2, findingDigest: digest,
    note, actor, at: '2026-12-12T00:00:00Z', request: { findingId: finding.id, note, actor,
      expectedFindingDigest: digest, expectedRevision: 2, expectedTarget: contract.target } }
  Object.assign(finding, { state: 'verified', verifiedBy: 'human', verifiedTarget: 'candidate', resolution: note,
    resolvedBy: actor, resolvedAt: record.at, resolutionDecisionRef: record.id, resolutionDigest: digest })
  const state = { recordRefs: [{ id: record.id, kind: record.kind, digest: recordDigest(record) }] }
  const store = { getRecord: async () => record, ensureLoaded: () => state }
  return { actor, contract, finding, record, state, store }
}

test('human finding originals must match their index, identity, decision and observation bindings', async t => {
  const healthy = fixture()
  assert.equal(await findingResolutionProblem(healthy.store, healthy.finding, healthy.contract), '')
  for (const [name, mutate, reason] of [
    ['legacy summary only', f => { delete f.finding.resolutionDecisionRef }, /历史人工处理/],
    ['missing original', f => { f.store.getRecord = async () => undefined }, /原件缺失/],
    ['malformed original', f => { f.store.getRecord = async () => { throw new Error('parse') } }, /无法解析/],
    ['missing index', f => { f.state.recordRefs = [] }, /固定摘要/],
    ['changed original', f => { f.record.note = 'changed' }, /固定摘要/],
    ['different reviewer', f => { f.finding.resolvedBy = { id: 'other' } }, /人员不一致/],
    ['different resolution note', f => { f.finding.resolution = 'different' }, /说明或人员不一致/],
    ['new observation', f => { f.finding.source = 'report-B'; f.finding.occurrences++ }, /契约或观察已变/],
    ['new contract', f => { f.contract.revision++ }, /契约或观察已变/],
    ['changed request binding', f => {
      f.record.request = { ...f.record.request, expectedTarget: 'other' }
      f.state.recordRefs[0].digest = recordDigest(f.record)
    }, /契约或观察已变/],
  ]) await t.test(name, async () => {
    const f = fixture(); mutate(f)
    assert.match(await findingResolutionProblem(f.store, f.finding, f.contract), reason)
  })
})

test('unavailable human receipts affect the read model without rewriting its stored history', async () => {
  const f = fixture()
  f.store.getRecord = async () => undefined
  const original = JSON.stringify(f.finding)
  const result = await readFindingResolutions(f.store, [f.finding], f.contract)
  assert.equal(result.findings[0].state, 'open')
  assert.equal(result.findings[0].recordedState, 'verified')
  assert.match(result.problems[0].reason, /原件缺失/)
  assert.equal(JSON.stringify(f.finding), original)
})

test('a recurrence does not inherit a requirement to restore the prior human original', async () => {
  const f = fixture()
  f.finding.state = 'open'; f.finding.source = 'report-B'; f.finding.occurrences = 2
  f.store.getRecord = async () => { throw new Error('the old receipt is unrelated to this new open observation') }
  assert.equal(await findingResolutionProblem(f.store, f.finding, f.contract), '')
  const result = await readFindingResolutions(f.store, [f.finding], f.contract)
  assert.equal(result.findings[0].state, 'open')
  assert.deepEqual(result.problems, [])
})
