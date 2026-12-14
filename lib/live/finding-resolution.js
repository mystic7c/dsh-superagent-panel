import { canonicalJson, recordDigest } from './workflow-store.js'
import { findingSnapshotOf } from './findings.js'

/** An applied human resolution must retain its original decision and exact observation binding. */
export async function findingResolutionProblem(store, finding, contract) {
  if (finding?.verifiedBy !== 'human' || finding.state === 'open') return ''
  if (!finding.resolutionDecisionRef) return '历史人工处理缺少决定原件引用，需重新审阅'
  let record
  try { record = await store.getRecord(finding.resolutionDecisionRef) }
  catch { return '人工处理决定原件无法解析' }
  if (!record) return '人工处理决定原件缺失'
  const ref = (store.ensureLoaded().recordRefs ?? []).find(entry => entry.id === finding.resolutionDecisionRef)
  if (record.id !== finding.resolutionDecisionRef || record.kind !== 'decision' || record.decision !== 'resolve-finding'
    || ref?.kind !== 'decision' || ref.digest !== recordDigest(record)) return '人工处理决定原件与固定摘要不符'
  if (!['environment', 'business-ambiguity'].includes(finding.category) || record.findingId !== finding.id
    || record.category !== finding.category || record.note !== finding.resolution || record.at !== finding.resolvedAt
    || canonicalJson(record.actor) !== canonicalJson(finding.resolvedBy)) return '人工处理决定与发现、说明或人员不一致'
  const digest = findingSnapshotOf(finding, contract)
  if (finding.resolutionDigest !== digest || record.findingDigest !== digest || record.request?.expectedFindingDigest !== digest
    || record.target !== contract.target || finding.verifiedTarget !== contract.target || finding.target !== contract.target
    || Number(record.contractRevision) !== Number(contract.revision) || record.request?.findingId !== finding.id
    || record.request?.note !== record.note || canonicalJson(record.request?.actor) !== canonicalJson(record.actor)
    || record.request?.expectedTarget !== contract.target || Number(record.request?.expectedRevision) !== Number(contract.revision)) {
    return '人工处理决定对应的契约或观察已变'
  }
  return ''
}

/** Keep the stored history intact, while an unreadable human decision cannot count as currently verified. */
export async function readFindingResolutions(store, findings = [], contract = {}) {
  const inspected = await Promise.all(findings.map(async finding => ({ finding,
    reason: await findingResolutionProblem(store, finding, contract) })))
  return {
    findings: inspected.map(({ finding, reason }) => reason
      ? { ...finding, recordedState: finding.state, state: 'open', resolutionProblem: reason } : finding),
    problems: inspected.filter(item => item.reason).map(({ finding, reason }) => ({ id: finding.id, reason })),
  }
}
