/**
 * T05: the PR endpoint predicate (AC-017/028). "The exact pushed commit passed every required check" is a fact read
 * from GitHub, not an inference from the Ticket's own status. Anything missing, pending, skipped, neutral, cancelled or
 * unreadable is not a pass — the failure mode this closes is a green-looking panel on an unread check list.
 */
const PASSING = new Set(['success'])
// `skipped`/`neutral` are completed but not a pass: a required check that opted out never verified anything (AC-017).
const FAILING = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale', 'error',
  'skipped', 'neutral'])

/** Fold check-runs and legacy statuses into one context list keyed by name. */
export function collectChecks({ checkRuns, combined }) {
  const checks = []
  for (const entry of checkRuns?.runs ?? []) {
    checks.push({ name: entry.name, kind: entry.kind, state: entry.status, conclusion: entry.conclusion })
  }
  for (const entry of combined?.statuses ?? []) {
    checks.push({ name: entry.name, kind: 'status', state: entry.state, conclusion: entry.state })
  }
  return checks
}

/**
 * @param {{requiredChecks:string[], checkRuns:any, combined:any}} input
 * @returns {{ready:boolean, reason:string, reasonI18n:any, missing:string[], failed:string[], pending:string[], checks:any[]}}
 */
export function evaluateRequiredChecks({ requiredChecks, checkRuns, combined }) {
  const checks = collectChecks({ checkRuns, combined })
  const required = (Array.isArray(requiredChecks) ? requiredChecks : []).map(name => String(name)).filter(Boolean)
  if (!required.length) {
    return { ready: false, reason: '仓库没有配置 PR 所需的 CI 检查清单（必需 CI），无法判定 pr-ready', missing: [], failed: [],
      pending: [], checks,
      reasonI18n: { code: 'workflow.pr-ci-no-config' } }
  }
  if (checkRuns?.complete === false) {
    return { ready: false, reason: 'CI 检查列表没有读全（分页不完整），不能当作通过', missing: [], failed: [], pending: [],
      checks,
      reasonI18n: { code: 'workflow.pr-ci-incomplete' } }
  }
  const missing = []
  const failed = []
  const pending = []
  for (const name of required) {
    const matches = checks.filter(entry => entry.name === name)
    if (!matches.length) { missing.push(name); continue }
    // A required context is one entry: any failing/pending instance wins over a passing duplicate.
    if (matches.some(entry => FAILING.has(String(entry.conclusion ?? entry.state)))) { failed.push(name); continue }
    if (matches.some(entry => !PASSING.has(String(entry.conclusion ?? entry.state)))) { pending.push(name); continue }
  }
  const ready = !missing.length && !failed.length && !pending.length
  const reason = ready ? '必需检查全部通过'
    : `必需检查未通过：失败 ${failed.join('、') || '无'}；等待 ${pending.join('、') || '无'}；缺失 ${missing.join('、') || '无'}`
  const reasonI18n = ready
    ? { code: 'workflow.pr-ci-passed' }
    : { code: 'workflow.pr-ci-failed', values: {
      failed: failed.join(', ') || '—', pending: pending.join(', ') || '—', missing: missing.join(', ') || '—' } }
  return { ready, reason, missing, failed, pending, checks, reasonI18n }
}

/**
 * Read the exact commit's required checks. `sha` must be the pushed head — a PR's `sha` or the Ticket's own commit.
 */
export async function prReadyOf({ client, sha, requiredChecks }) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(sha)) {
    return { ready: false, reason: '没有可读取的提交（PR head 缺失）', missing: [], failed: [], pending: [], checks: [],
      reasonI18n: { code: 'workflow.pr-ci-no-head' } }
  }
  const [checkRuns, combined] = await Promise.all([client.listCheckRuns(sha), client.getCombinedStatus(sha)])
  return evaluateRequiredChecks({ requiredChecks, checkRuns, combined })
}

/**
 * The conservative merge gate for a repository with no configured required list: every check GitHub reports for this
 * commit passed. Zero reported checks is "not judged", never "green" — the auto-merge must never run ahead of CI.
 */
export async function allReportedChecksPass({ client, sha }) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(sha)) {
    return { ready: false, reason: '该工单没有可读取的提交', missing: [], failed: [], pending: [], checks: [],
      reasonI18n: { code: 'workflow.pr-ci-no-commit' } }
  }
  const [checkRuns, combined] = await Promise.all([client.listCheckRuns(sha), client.getCombinedStatus(sha)])
  const checks = collectChecks({ checkRuns, combined })
  const names = [...new Set(checks.map(entry => entry.name).filter(Boolean))]
  if (!names.length) return { ready: false, reason: '该提交还没有任何 CI 检查结果', missing: [], failed: [], pending: [], checks,
    reasonI18n: { code: 'workflow.pr-ci-no-checks' } }
  return { ...evaluateRequiredChecks({ requiredChecks: names, checkRuns, combined }), checks }
}
