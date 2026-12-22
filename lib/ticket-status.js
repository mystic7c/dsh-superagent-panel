/**
 * Shared Ticket status contract for the Host engine and the Web client. Pure ESM with no Node imports so esbuild can
 * bundle it into client/index.js. Unknown statuses stay visible in `working` on both sides and warn once.
 */
export const STAGES = ['queued', 'working', 'waiting', 'failed', 'done']

export const STAGE_OF_STATUS = {
  queued: 'queued', ready: 'queued',
  working: 'working', merged: 'working', 'ci-pending': 'working', 'deploy-pending': 'working', pushed: 'working',
  'merge-pending': 'working',
  deployed: 'waiting', 'mr-open': 'waiting', 'ci-passed': 'waiting',
  'merge-blocked': 'waiting',
  'awaiting-answer': 'waiting',
  'gate-blocked': 'waiting',
  // Gates passed; waiting for the workflow's own independent review/delivery — an internal wait, not a person action.
  'workflow-held': 'working',
  failed: 'failed', 'ci-failed': 'failed', 'deploy-failed': 'failed',
  closed: 'done',
  dismissed: 'done',
  superseded: 'done',
  stopped: 'done',
}

/** Run-level statuses that are not Ticket phases (kept explicit so consistency checks do not demand them as Tickets). */
export const RUN_LEVEL_STATUSES = [
  'waiting_for_human', 'interrupted', 'gates-passed', 'dry-run', 'running', 'accepted',
]

export const TICKET_STATUSES = Object.keys(STAGE_OF_STATUS)

const warned = new Set()
const warnUnknown = status => {
  const key = String(status ?? '')
  if (warned.has(key)) return
  warned.add(key)
  if (typeof console !== 'undefined' && typeof console.warn === 'function') {
    console.warn(`[superagent] unknown Ticket status "${key}"; grouped as working`)
  }
}

/** Ticket status → the five stage groups; unknown statuses are grouped as `working` on both sides. */
export function stageOfStatus(status) {
  if (Object.hasOwn(STAGE_OF_STATUS, status)) return STAGE_OF_STATUS[status]
  warnUnknown(status)
  return 'working'
}
