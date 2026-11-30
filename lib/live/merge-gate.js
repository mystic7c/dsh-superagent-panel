/**
 * Why an auto-merge did not land, and what could fix it.
 *
 * A blocked merge is a fact about the MR, not an error the executor can retry: GitLab's merge API answers `405`
 * for a conflict and for an approval rule alike, and retrying it forever tells nobody why the Ticket is stuck. The
 * two inputs that do know are the MR itself (`has_conflicts`, `detailed_merge_status`) and the API's error message.
 * Merge-gate classification names one of three reasons:
 *
 *  - `conflict`  — the source branch no longer applies to the target; only a rebase or a rebuild can fix it.
 *  - `transient` — GitLab is still checking, or the answer is a timeout/5xx/429; the same MR head may succeed later.
 *  - `policy`    — approvals, discussions, draft, protected branch, auth: a person decides, not the executor.
 *
 * The module is pure on purpose: every caller (auto-merge, one-click repair, the panel) reads the same answer.
 */

/** `detailed_merge_status` values that mean the branch must be rebased/rebuilt. */
const CONFLICT_DETAILS = new Set(['conflict', 'need_rebase'])

/** `detailed_merge_status` / legacy `merge_status` values that may clear by themselves. */
const TRANSIENT_DETAILS = new Set([
  'checking', 'unchecked', 'preparing', 'cannot_be_merged_recheck', 'approvals_syncing', 'ci_still_running',
])

/** Values that only a person (or a GitLab setting) can clear. */
const POLICY_DETAILS = new Set([
  'not_approved', 'discussions_not_resolved', 'draft_status', 'blocked_status', 'jira_association_missing',
  'external_status_checks', 'requested_changes', 'security_policy_violations', 'status_checks_must_pass',
  'ci_must_pass', 'merge_request_commit_message', 'merge_request_commit_message_sha',
])

/**
 * @typedef {'conflict' | 'transient' | 'policy'} MergeBlockReason
 * @typedef {{ reason: MergeBlockReason, detail: string, mergeStatus?: string, detailedMergeStatus?: string, httpStatus?: number }} MergeBlocker
 */

/**
 * Classify why one MR cannot be merged right now.
 *
 * The MR's own verdict comes first: GitLab reports a conflict immediately, while the merge API only says `405`.
 * A green `mergeable` verdict returns `undefined` (the merge may be attempted); an MR with no verdict at all also
 * returns `undefined` so a missing field never invents a blocker.
 *
 * @param {{ mergeRequest?: any, error?: any }} input
 * @returns {MergeBlocker | undefined}
 */
export function mergeBlockerOf({ mergeRequest, error } = {}) {
  const fromMergeRequest = mergeRequestBlocker(mergeRequest)
  if (fromMergeRequest) return fromMergeRequest
  if (!error) return undefined
  return mergeErrorBlocker(error)
}

/**
 * @param {any} mergeRequest
 * @returns {MergeBlocker | undefined}
 */
function mergeRequestBlocker(mergeRequest) {
  if (!mergeRequest || typeof mergeRequest !== 'object') return undefined
  if (mergeRequest.state && mergeRequest.state !== 'opened') return undefined
  const detailed = String(mergeRequest.detailedMergeStatus ?? '')
  const status = String(mergeRequest.mergeStatus ?? '')
  const base = { mergeStatus: status || undefined, detailedMergeStatus: detailed || undefined }
  if (mergeRequest.hasConflicts === true) {
    return { reason: 'conflict', detail: 'has-conflicts', ...base }
  }
  if (CONFLICT_DETAILS.has(detailed) || CONFLICT_DETAILS.has(status)) {
    return { reason: 'conflict', detail: detailed || status, ...base }
  }
  if (detailed === 'mergeable' || status === 'can_be_merged') return undefined
  if (TRANSIENT_DETAILS.has(detailed) || TRANSIENT_DETAILS.has(status)) {
    return { reason: 'transient', detail: detailed || status, ...base }
  }
  if (POLICY_DETAILS.has(detailed) || POLICY_DETAILS.has(status)) {
    return { reason: 'policy', detail: detailed || status, ...base }
  }
  // `cannot_be_merged` without a detailed status is GitLab's pre-15.6 "blocked, reason unstated"; that is a
  // conflict until someone proves otherwise — the merge API answers 405 for exactly this.
  if (status === 'cannot_be_merged') return { reason: 'conflict', detail: 'cannot-be-merged', ...base }
  // An unknown non-mergeable detail is surfaced to a person: guessing "transient" would retry forever.
  if (detailed || status) return { reason: 'policy', detail: detailed || status, ...base }
  return undefined
}

/**
 * @param {any} error
 * @returns {MergeBlocker}
 */
function mergeErrorBlocker(error) {
  const httpStatus = Number(error?.status ?? 0) || undefined
  const message = String(error?.message ?? '').toLowerCase()
  if (/conflict|rebase|not mergeable|cannot be merged/.test(message)) {
    return { reason: 'conflict', detail: 'merge-api', httpStatus }
  }
  if (/not approved|approval|discussion|draft|blocked|protected|forbidden|unauthorized|policy|jira/.test(message)) {
    return { reason: 'policy', detail: 'merge-api', httpStatus }
  }
  if (httpStatus === 401 || httpStatus === 403) return { reason: 'policy', detail: 'merge-api', httpStatus }
  if (httpStatus === 405 || httpStatus === 409 || httpStatus === 422) {
    return { reason: 'conflict', detail: 'merge-api', httpStatus }
  }
  // No HTTP status is GitLab unreachable/timed out; 429 and 5xx are the documented retryable answers.
  if (!httpStatus || httpStatus === 429 || httpStatus >= 500) {
    return { reason: 'transient', detail: 'merge-api', httpStatus }
  }
  return { reason: 'policy', detail: 'merge-api', httpStatus }
}
