/**
 * M3/T07 convergence findings (AC-025): one stable record per phenomenon, not one per retry.
 *
 * A converge run tests a version, collects findings and ships them to the node that can act on them. The same
 * phenomenon recurring across rounds must reuse its finding (and its fix), an environment failure must never become a
 * blind code-fix request, and a finding learnt on version A must not silently support version B (AC-024). This module
 * is pure: the controller owns persistence and dispatch.
 */
import { createHash } from 'node:crypto'
import { canonicalJson } from './workflow-store.js'

export const FINDING_CATEGORIES = Object.freeze(['code-defect', 'business-ambiguity', 'environment'])
export const FINDING_STATES = Object.freeze(['open', 'fixed', 'verified'])

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = value => (typeof value === 'string' ? value.trim() : '')

/** Environment/external codes that must wait, not open a code fix. Mirrors the executor's failure classes. */
const ENVIRONMENT_CODES = new Set(['dispatch_blocked', 'prepare_failed', 'push_failed', 'mr_failed',
  'bootstrap_failed', 'guard_failed', 'commit_failed', 'worker_lost', 'timeout', 'stopped', 'budget'])

/** The category a finished run's failure belongs to; unknown failures stay code defects (conservative). */
export function findingCategoryOfRun(run, ticket) {
  const code = text(run?.errorCode) || text(run?.stopReason) || text(ticket?.errorCode) || text(ticket?.stopReason)
  if (ENVIRONMENT_CODES.has(code)) return 'environment'
  if (code === 'business-ambiguity') return 'business-ambiguity'
  return 'code-defect'
}

/** The phenomenon key: an explicit slug beats free text, so rewording a symptom does not fork the finding. */
function phenomenonOf(input) {
  const explicit = text(input?.phenomenon)
  if (explicit) return explicit.toLowerCase().replace(/\s+/gu, ' ')
  const summary = text(input?.summary) || text(input?.title)
  return summary.toLowerCase().replace(/\s+/gu, ' ').slice(0, 200)
}

/** Stable identity of one phenomenon for one category and AC range. */
export function findingFingerprintOf(input = {}) {
  const category = FINDING_CATEGORIES.includes(input.category) ? input.category : 'code-defect'
  const acIds = [...new Set((Array.isArray(input.acIds) ? input.acIds : []).map(id => text(id).toUpperCase()).filter(Boolean))].sort()
  return createHash('sha256').update(canonicalJson({ category, acIds, phenomenon: phenomenonOf(input) })).digest('hex')
}

/** The observation and contract an operator is reviewing; resolution bookkeeping is deliberately excluded. */
export function findingSnapshotOf(finding = {}, contract = {}) {
  return createHash('sha256').update(canonicalJson({
    contract: { revision: Number(contract.revision ?? 0), target: text(contract.target),
      specDigest: text(contract.specDigest), environment: text(contract.environment), confirmationRef: text(contract.confirmationRef) },
    finding: { id: text(finding.id), fingerprint: text(finding.fingerprint), category: text(finding.category),
      acIds: finding.acIds ?? [], target: text(finding.target), source: text(finding.source),
      summary: text(finding.summary), repro: text(finding.repro), evidenceRefs: finding.evidenceRefs ?? [],
      observations: finding.observations ?? [], occurrences: Number(finding.occurrences ?? 1), lastSeenAt: text(finding.lastSeenAt) },
  })).digest('hex')
}

/**
 * One finding record. `id` is stable for the fingerprint, so a retry that reports the same phenomenon lands on the
 * same row instead of a second one. `target` is the version the finding was observed on; a different version cannot
 * reuse the result (AC-024).
 * @param {any} input @param {{at?: string}} [options]
 */
export function normalizeFinding(input = {}, { at = new Date().toISOString() } = {}) {
  const category = FINDING_CATEGORIES.includes(input?.category) ? input.category : 'code-defect'
  const acIds = [...new Set((Array.isArray(input?.acIds) ? input.acIds : []).map(id => text(id).toUpperCase()).filter(Boolean))].sort()
  const summary = text(input?.summary) || text(input?.title) || phenomenonOf(input)
  const phenomenon = phenomenonOf(input)
  const fingerprint = findingFingerprintOf({ category, acIds, phenomenon })
  return {
    id: `fnd_${fingerprint.slice(0, 12)}`,
    fingerprint,
    category,
    acIds,
    phenomenon,
    summary: summary.slice(0, 1000),
    ...(text(input?.repro) ? { repro: text(input.repro).slice(0, 2000) } : {}),
    evidenceRefs: (Array.isArray(input?.evidenceRefs) ? input.evidenceRefs : []).map(ref => text(ref)).filter(Boolean).slice(0, 8),
    target: text(input?.target),
    // Which report first recorded the phenomenon; re-merging the same report is a replay, not a recurrence.
    source: text(input?.source),
    state: FINDING_STATES.includes(input?.state) ? input.state : 'open',
    occurrences: 1,
    firstSeenAt: text(input?.firstSeenAt) || at,
    lastSeenAt: at,
  }
}

/**
 * Merge one round's findings into the goal's list. Same fingerprint: reuse the id, bump occurrences, and reopen a
 * fixed/verified finding — a regression is the same phenomenon, not a new one. New fingerprints append.
 *
 * `source` names the report being merged. Re-processing the same report (the controller retries a waiting node) must be
 * idempotent: occurrences do not grow and a human resolution is not overturned by the stale text it was based on.
 * @param {any[]} existing @param {any[]} incoming @param {{at?: string, source?: string}} [options]
 */
export function mergeFindings(existing = [], incoming = [], { at = new Date().toISOString(), source = '' } = {}) {
  const reportSource = text(source)
  const list = (Array.isArray(existing) ? existing : []).filter(isObject).map(finding => ({
    ...finding,
    acIds: Array.isArray(finding.acIds) ? finding.acIds.slice() : [],
    evidenceRefs: Array.isArray(finding.evidenceRefs) ? finding.evidenceRefs.slice() : [],
    observations: Array.isArray(finding.observations)
      ? finding.observations.filter(isObject).map(observation => ({ ...observation,
        evidenceRefs: Array.isArray(observation.evidenceRefs) ? observation.evidenceRefs.slice() : [] }))
      // Older ledgers only retained the most recent report. Preserve that known identity; do not invent earlier ones.
      : text(finding.source) ? [{ source: text(finding.source), target: text(finding.target),
        at: text(finding.lastSeenAt), summary: text(finding.summary),
        evidenceRefs: Array.isArray(finding.evidenceRefs) ? finding.evidenceRefs.slice() : [] }] : [],
  }))
  const byFingerprint = new Map(list.map(finding => [finding.fingerprint, finding]))
  let created = 0
  let merged = 0
  for (const input of Array.isArray(incoming) ? incoming : []) {
    if (!isObject(input)) continue
    // Only the controller may populate report identities; report payloads cannot supply replay history.
    const fresh = { ...normalizeFinding(input, { at }), observations: /** @type {any[]} */ ([]) }
    const observation = { source: reportSource, target: fresh.target, at,
      summary: fresh.summary, evidenceRefs: fresh.evidenceRefs.slice() }
    const current = byFingerprint.get(fresh.fingerprint)
    if (!current) {
      if (reportSource) fresh.source = reportSource
      fresh.observations = reportSource ? [observation] : []
      list.push(fresh)
      byFingerprint.set(fresh.fingerprint, fresh)
      created += 1
      continue
    }
    // The same report merged twice is a retry, not a recurrence: do not double count, do not overturn a resolution.
    if (reportSource && (current.source === reportSource
      || current.observations.some(observation => observation.source === reportSource))) continue
    merged += 1
    if (reportSource) {
      current.source = reportSource
      current.observations.push(observation)
    }
    current.occurrences = Number(current.occurrences ?? 1) + 1
    current.lastSeenAt = at
    // A recurrence after a fix/verification is a regression: the finding is open again (and keeps its id/fix item).
    if (fresh.state === 'open') current.state = 'open'
    if (fresh.summary) current.summary = fresh.summary
    if (fresh.repro) current.repro = fresh.repro
    if (fresh.target) current.target = fresh.target
    if (fresh.evidenceRefs.length) current.evidenceRefs = fresh.evidenceRefs
    if (fresh.acIds.length) current.acIds = fresh.acIds
  }
  return { findings: list, created, merged }
}

/** Which node a finding routes to (design §8 failure routing). */
export function routeOfFinding(finding) {
  if (finding?.category === 'environment') return 'environment'
  if (finding?.category === 'business-ambiguity') return 'requirements'
  return 'implement'
}

/** Counts for the projection: how many findings still owe a fix or a verification. */
export function findingsCounts(findings = []) {
  const list = (Array.isArray(findings) ? findings : []).filter(isObject)
  const counts = { total: list.length, open: 0, fixed: 0, verified: 0, environment: 0, business: 0, code: 0 }
  for (const finding of list) {
    if (finding.state === 'open') counts.open += 1
    else if (finding.state === 'fixed') counts.fixed += 1
    else if (finding.state === 'verified') counts.verified += 1
    if (finding.category === 'environment') counts.environment += 1
    else if (finding.category === 'business-ambiguity') counts.business += 1
    else counts.code += 1
  }
  return counts
}

/**
 * Parse the structured findings block a test report must carry. The report is free prose plus one fenced ```json
 * block; anything else is a contract violation the controller must not guess around.
 * @param {string} reportText
 */
export function parseFindingsReport(reportText) {
  const report = String(reportText ?? '')
  const blocks = [...report.matchAll(/```json\s*\n([\s\S]*?)\n```/g)]
  if (!blocks.length) return { findings: [], error: '测试报告里没有 ```json findings 代码块' }
  let parsed
  try { parsed = JSON.parse(blocks.at(-1)[1]) } catch (error) {
    return { findings: [], error: `findings JSON 无法解析：${error instanceof Error ? error.message : String(error)}` }
  }
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.findings) ? parsed.findings : null
  if (!list) return { findings: [], error: 'findings JSON 必须是数组或 { findings: [...] }' }
  // F05/AC-024：报告自己的被测身份与覆盖范围。没有这些字段时 `meta` 为空（不是“匹配所有版本”）——终检据此拒绝
  // 用旧版本或未声明覆盖范围的空报告把 fixed finding 收成当前 target 的 verified。
  const meta = !Array.isArray(parsed) && isObject(parsed)
    ? {
      target: text(parsed.target),
      environment: text(parsed.environment),
      build: text(parsed.build),
      checked: Array.isArray(parsed.checked) ? parsed.checked.map(text).filter(Boolean) : null,
    }
    : undefined
  return { findings: list.filter(isObject).map(item => normalizeFinding(item)), error: undefined, meta }
}

/**
 * Mark findings whose fix shipped: open → fixed. Verification is a separate, version-bound step.
 * @param {any[]} findings @param {(finding:any)=>boolean} [shouldMark] restrict to the findings the delivery fixes
 */
export function markFindingsFixed(findings = [], shouldMark = () => true) {
  return (Array.isArray(findings) ? findings : []).map(finding => {
    if (!isObject(finding) || finding.state !== 'open' || !shouldMark(finding)) return finding
    return { ...finding, state: 'fixed', fixedAt: new Date().toISOString() }
  })
}

/**
 * Verify fixed findings on the exact target (AC-024). A verified finding whose `verifiedTarget` differs from the
 * current target is stale: it goes back to `fixed` and must be re-verified on the new version.
 * @param {any[]} findings @param {string} target
 */
export function markFindingsVerified(findings = [], target) {
  const wanted = text(target)
  return (Array.isArray(findings) ? findings : []).map(finding => {
    if (!isObject(finding)) return finding
    const verifiedTarget = text(finding.verifiedTarget)
    if (finding.state === 'verified' && wanted && verifiedTarget && verifiedTarget !== wanted) {
      return { ...finding, state: 'fixed', verifiedTarget: '', verifiedStaleAt: new Date().toISOString() }
    }
    if (finding.state === 'fixed' && wanted) {
      return { ...finding, state: 'verified', verifiedTarget: wanted, verifiedAt: new Date().toISOString() }
    }
    return finding
  })
}

/** True when every finding is verified on the current target: the full-scope final check may pass (AC-024). */
export function findingsReadyForFinal(findings = [], target) {
  const wanted = text(target)
  return (Array.isArray(findings) ? findings : []).filter(isObject)
    .every(finding => finding.state === 'verified' && (!wanted || text(finding.verifiedTarget) === wanted))
}
