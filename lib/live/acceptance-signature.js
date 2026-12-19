import { canonicalJson, recordDigest } from './workflow-store.js'
import { acceptanceSnapshotOf } from './acceptance-snapshot.js'

/** Read the applied signature from its immutable original, not just the mutable ledger summary.
 * @param {any} store @param {any} state @param {{snapshotDigest?: string, evidenceInspector?: (ref: string, record?: any) => any}} [options] */
export async function readAppliedAcceptance(store, state, { snapshotDigest, evidenceInspector } = {}) {
  const unavailable = problem => ({ signature: null, record: null, problem })
  const applied = state.acceptance
  if (state.status !== 'completed' || state.endpoint !== 'report-delivered') {
    return applied ? unavailable('台账终点与签收回执不一致') : { signature: null, record: null, problem: '' }
  }
  if (!applied?.decisionRef) return unavailable('缺少签收回执索引')
  let record
  try { record = await store.getRecord(applied.decisionRef) }
  catch { return unavailable('签收决定原件无法解析') }
  if (!record) return unavailable('签收决定原件缺失')
  const refs = (state.recordRefs ?? []).filter(ref => ref.id === applied.decisionRef)
  if (record.id !== applied.decisionRef || record.kind !== 'decision' || record.decision !== 'accept'
    || refs.length !== 1 || refs[0].kind !== 'decision' || refs[0].digest !== recordDigest(record)) {
    return unavailable('签收决定原件与固定摘要不符')
  }
  const contract = state.contract ?? {}
  const digest = String(applied.acceptanceDigest ?? '')
  if (!digest || record.acceptanceDigest !== digest || record.request?.expectedAcceptanceDigest !== digest
    || record.target !== contract.target || Number(record.contractRevision) !== Number(contract.revision)
    || record.request?.expectedTarget !== contract.target || Number(record.request?.expectedRevision) !== Number(contract.revision)
    || canonicalJson(applied.actor) !== canonicalJson(record.actor) || canonicalJson(record.request?.actor) !== canonicalJson(record.actor)
    || applied.at !== record.at) return unavailable('签收回执的人员、时间或候选绑定不一致')
  const node = (state.nodes ?? []).find(item => item.taskRole === 'accept' && item.kind === 'human')
  if (node?.status !== 'succeeded' || !node.decisionRefs?.includes(record.id) || node.outputDigest !== digest
    || node.outputs?.acceptanceDigest !== digest || node.outputs?.decisionRef !== record.id
    || node.outputs?.endpoint !== 'report-delivered') return unavailable('签收节点与决定原件不一致')
  if (snapshotDigest === undefined) {
    const [verifications, exceptions] = await Promise.all([store.listRecords('verification'), store.listRecords('exception')])
    if (verifications.unreadable.length || exceptions.unreadable.length) return unavailable('验证原件缺失、不可读或与固定摘要不符')
    const rows = [...verifications.records, ...exceptions.records]
    if (typeof evidenceInspector === 'function') {
      for (const row of rows) {
        for (const ref of (Array.isArray(row.evidenceRefs) ? row.evidenceRefs : [])) {
          const inspected = evidenceInspector(ref, row)
          if (inspected && inspected.ok === false) {
            return unavailable(`证据原件无效：${ref}（${inspected.reasonCode ?? 'evidence.missing'}）`)
          }
        }
      }
    }
    snapshotDigest = acceptanceSnapshotOf(contract, rows.map(row => ({ id: row.id, kind: row.kind, digest: recordDigest(row) })))
  }
  if (acceptanceSnapshotOf(contract, state.recordRefs) !== digest || snapshotDigest !== digest) {
    return unavailable('签收后的契约或证据快照与原件不一致')
  }
  return { signature: applied, record, problem: '' }
}
