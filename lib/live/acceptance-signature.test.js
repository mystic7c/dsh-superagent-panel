import test from 'node:test'
import assert from 'node:assert/strict'
import { readAppliedAcceptance } from './acceptance-signature.js'
import { acceptanceSnapshotOf } from './acceptance-snapshot.js'
import { recordDigest } from './workflow-store.js'

function fixture() {
  const actor = { kind: 'local-operator', id: 'local-operator' }, at = '2026-12-12T00:00:00Z'
  const contract = { revision: 1, target: 'abc1234', environment: 'uat', specDigest: 'spec', confirmationRef: 'confirm' }
  const verification = { id: 'v1', kind: 'verification', result: 'passed' }
  const refs = [{ id: verification.id, kind: verification.kind, digest: recordDigest(verification) }]
  const digest = acceptanceSnapshotOf(contract, refs)
  const record = { id: 'accept-1', kind: 'decision', decision: 'accept', actor, at,
    target: contract.target, contractRevision: 1, acceptanceDigest: digest,
    request: { actor, note: 'reviewed', expectedRevision: 1, expectedTarget: contract.target, expectedAcceptanceDigest: digest } }
  refs.push({ id: record.id, kind: record.kind, digest: recordDigest(record) })
  const state = { status: 'completed', endpoint: 'report-delivered', contract, recordRefs: refs,
    acceptance: { decisionRef: record.id, acceptanceDigest: digest, actor, at },
    nodes: [{ kind: 'human', taskRole: 'accept', status: 'succeeded', decisionRefs: [record.id], outputDigest: digest,
      outputs: { endpoint: 'report-delivered', decisionRef: record.id, acceptanceDigest: digest } }] }
  const store = { getRecord: async () => record,
    listRecords: async kind => ({ records: kind === 'verification' ? [verification] : [], unreadable: [] }) }
  return { state, record, verification, store }
}

test('applied acceptance requires the original decision, fixed digest, node and evidence bindings', async t => {
  const healthy = fixture()
  assert.deepEqual((await readAppliedAcceptance(healthy.store, healthy.state)).signature, healthy.state.acceptance)
  for (const [name, mutate, reason] of [
    ['missing original', f => { f.store.getRecord = async () => undefined }, /原件缺失/],
    ['unparseable original', f => { f.store.getRecord = async () => { throw new Error('parse') } }, /无法解析/],
    ['changed original', f => { f.record.request.note = 'altered' }, /固定摘要/],
    ['changed summary actor', f => { f.state.acceptance.actor = { id: 'other' } }, /绑定不一致/],
    ['changed summary timestamp', f => { f.state.acceptance.at = 'later' }, /绑定不一致/],
    ['missing node decision', f => { f.state.nodes[0].decisionRefs = [] }, /节点/],
    ['changed indexed evidence', f => { f.state.recordRefs[0].digest = 'other' }, /快照/],
    ['changed evidence original', f => { f.verification.result = 'failed' }, /快照/],
    ['unreadable orphan original', f => { f.store.listRecords = async () => ({ records: [], unreadable: ['orphan'] }) }, /验证原件/],
  ]) await t.test(name, async () => {
    const f = fixture(); mutate(f)
    const result = await readAppliedAcceptance(f.store, f.state)
    assert.equal(result.signature, null)
    assert.match(result.problem, reason)
  })
})

test('an unsigned active workflow has no receipt problem; a completed report without a receipt does', async () => {
  const f = fixture(); delete f.state.acceptance
  assert.match((await readAppliedAcceptance(f.store, f.state)).problem, /缺少签收/)
  f.state.status = 'active'; f.state.endpoint = ''
  assert.equal((await readAppliedAcceptance(f.store, f.state)).problem, '')
})
