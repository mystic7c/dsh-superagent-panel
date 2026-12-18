/** Only inspect backend failure envelopes. A 429, timeout or a mention in a successful answer is not a quota signal. */
export function quotaFailure(error, now = Date.now()) {
  if (!error) return null
  let body
  try {
    body = typeof error === 'string' ? error : JSON.stringify(error, ['code', 'type', 'kind', 'error', 'message',
      'resets_at', 'reset_at', 'resetsAt', 'resetAt', 'result', 'reason'])
  } catch { return null }
  if (!/you(?:'ve| have)? (?:hit|reached) your (?:weekly |session |claude )?limit\b|\b(?:backend_quota|insufficient_quota|usage_limit_reached|quota_exceeded|credit_balance_too_low|billing_hard_limit_reached|out_of_credits)\b|(?:you(?:'ve| have)? (?:hit|reached)|exceeded) (?:your |the )?(?:current |weekly |monthly |daily |session |plan |codex |claude )*(?:usage limit|quota)|(?:usage limit|quota) (?:has been )?(?:reached|exceeded|exhausted)|credit balance is too low|insufficient (?:credits|balance)|out of credits|(?:额度|配额|余额)(?:已)?(?:用尽|耗尽|不足)/i.test(body)) return null
  // Only an absolute machine-readable reset is safe to schedule. Never guess a timezone from display text.
  const raw = /"reset(?:s_at|_at|sAt|At)"\s*:\s*"?(\d{10,13}\b|\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d))/i.exec(body)?.[1]
  const time = raw && /^\d+$/.test(raw) ? Number(raw) * (raw.length === 10 ? 1000 : 1) : Date.parse(raw ?? '')
  return { resetAt: Number.isFinite(time) && time > now ? new Date(time).toISOString() : null }
}

export function activeQuota(state, backend, now = Date.now()) {
  const entry = state?.backendQuotas?.[backend]
  return entry && (!(Date.parse(entry.resetAt) <= now)) ? entry : null
}

export function rememberQuota(state, backend, failure) {
  state.backendQuotas ??= {}
  return state.backendQuotas[backend] = { backend, resetAt: failure.resetAt, at: new Date().toISOString() }
}

export function quotaMessage(entry) {
  return `${entry.backend} 额度已用尽，等待额度恢复${entry.resetAt ? '（' + entry.resetAt + '）' : ''}。可在恢复后手动重试或改用其他后端。`
}

/** Inspect failed CLI events only. Tool output and assistant text can quote unrelated quota errors. */
export function cliQuotaFailure(proc) {
  if (proc.aborted || proc.timedOut || proc.exitConfirmed === false) return null
  let failure
  for (const line of String(proc.stdout).split('\n')) {
    let event
    try { event = JSON.parse(line) } catch { continue }
    const info = event?.rate_limit_info
    if (event?.type === 'rate_limit_event' && info?.status === 'rejected'
        && ['five_hour', 'seven_day'].includes(info.rateLimitType)) {
      failure = quotaFailure({ code: 'usage_limit_reached', resetsAt: info.resetsAt })
    } else if (event?.type === 'error' || event?.type === 'turn.failed' || (event?.type === 'result' && event.is_error)) {
      const quota = quotaFailure(event)
      if (quota && !failure?.resetAt) failure = quota
    }
  }
  return failure ?? quotaFailure(proc.stderr)
}

export function quotaOutcome(ticket, run) {
  if (!ticket?.quotaWait && run?.stopReason !== 'backend_quota') return null
  return { state: 'wait', recoverable: true, status: ticket?.status, runId: run?.id,
    reason: '后端额度已用尽，等待额度恢复后重试', reasonI18n: { code: 'workflow.backend-quota' } }
}
