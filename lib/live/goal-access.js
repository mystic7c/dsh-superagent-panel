/** Host-managed goal read grants, evaluated for every request and again before sending a response. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** A missing policy preserves the Host's existing authentication boundary. Malformed policies fail closed.
 * Peer ids come exclusively from the Host's authenticated third handler argument, never HTTP input.
 */
export function goalAccessStatus(stateDir, peer, segments, engine) {
  let policy
  try {
    policy = JSON.parse(readFileSync(join(stateDir, 'goal-access.json'), 'utf8'))
  } catch (error) {
    return error?.code === 'ENOENT' ? 0 : 503
  }
  if (policy?.version !== 1 || !policy.goals || typeof policy.goals !== 'object' || Array.isArray(policy.goals)
    || Object.values(policy.goals).some(readers => !Array.isArray(readers)
      || readers.some(id => typeof id !== 'string' || !id.trim()))) return 503
  if (!peer?.id || peer.signal?.aborted) return 403
  const [first, collection, id] = segments
  // Only caller identity is exposed for local grant provisioning; no target metadata.
  if (first === 'engine' && collection === 'access' && !id) return 0
  const canRead = goalId => !Object.hasOwn(policy.goals, goalId) || policy.goals[goalId].includes(peer.id)
  let goalId
  if (first === 'engine' && id) {
    if (collection === 'goal') goalId = id
    if (collection === 'ticket' || collection === 'evidence') goalId = engine?.state.tickets?.[id]?.goalId
    if (collection === 'operation') {
      const operation = engine?.operationView?.(id)?.operation ?? engine?.state.runs?.find(run => run.id === id)
      goalId = operation?.goalId ?? engine?.state.tickets?.[operation?.ticketId]?.goalId
    }
  }
  if (goalId) return canRead(goalId) ? 0 : 404
  // Unscoped/global responses may contain notes, snippets or transcripts from several goals. Until those read
  // models carry per-row ownership, deny the entire response when any goal is inaccessible to this peer.
  return Object.keys(policy.goals).every(canRead) ? 0 : 403
}

/** This grant is separate from read access. Re-read it at the serialized cancellation boundary. */
export function canCancelRequiredTask(stateDir, peer, goalId) {
  if (typeof peer?.id !== 'string' || !peer.id.trim() || peer.signal?.aborted) return false
  if (goalAccessStatus(stateDir, peer, ['engine', 'goal', goalId]) !== 0) return false
  try {
    const policy = JSON.parse(readFileSync(join(stateDir, 'goal-access.json'), 'utf8'))
    const ids = policy.requiredTaskCancellers?.[goalId]
    return policy.version === 1 && Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.trim())
      && ids.includes(peer.id)
  } catch { return false }
}
