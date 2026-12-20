/** Host-managed goal read grants, evaluated for every request and again before sending a response. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseGoalAccessPolicyText } from '../goal-access-policy.js'

const POLICY_FILES = ['goal-access.json', 'legacy/runtime/state/goal-access.json', 'legacy/state/goal-access.json']
const LEGACY_LIVE_STATE_FILES = ['legacy/runtime/state/live-state.json', 'legacy/state/live-state.json']

function readFirstJson(stateDir, files) {
  for (const rel of files) {
    let text
    try { text = readFileSync(join(stateDir, rel), 'utf8') }
    catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    return JSON.parse(text)
  }
  return undefined
}

/** The first policy present wins; missing policy returns undefined, malformed or invalid policy throws (503). */
function goalAccessPolicyOf(stateDir) {
  for (const rel of POLICY_FILES) {
    let text
    try { text = readFileSync(join(stateDir, rel), 'utf8') }
    catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    return parseGoalAccessPolicyText(text)
  }
  return undefined
}

/** Independent kernel directories keep the migrated Engine state under legacy/; resolve old IDs from the working copy. */
function legacyLiveStateOf(stateDir) {
  try { return readFirstJson(stateDir, LEGACY_LIVE_STATE_FILES) } catch { return undefined }
}

/** A missing policy preserves the Host's existing authentication boundary. Malformed policies fail closed.
 * Peer ids come exclusively from the Host's authenticated third handler argument, never HTTP input.
 * In independent mode the policy lives in the migrated snapshot/runtime copy or an operator override at the root.
 */
export function goalAccessStatus(stateDir, peer, segments, engine) {
  let policy
  try {
    policy = goalAccessPolicyOf(stateDir)
  } catch (error) {
    return 503
  }
  if (policy === undefined) return 0
  if (!peer?.id || peer.signal?.aborted) return 403
  const [first, collection, id] = segments
  // Only caller identity is exposed for local grant provisioning; no target metadata.
  if (first === 'engine' && collection === 'access' && !id) return 0
  const canRead = goalId => !Object.hasOwn(policy.goals, goalId) || policy.goals[goalId].includes(peer.id)
  let goalId
  if (first === 'engine' && id) {
    if (collection === 'goal') goalId = id
    if (collection === 'ticket' || collection === 'evidence') {
      goalId = engine
        ? engine?.state?.tickets?.[id]?.goalId
        : legacyLiveStateOf(stateDir)?.tickets?.[id]?.goalId
    }
    if (collection === 'operation') {
      if (engine) {
        const operation = engine?.operationView?.(id)?.operation ?? engine?.state?.runs?.find(run => run.id === id)
        goalId = operation?.goalId ?? engine?.state?.tickets?.[operation?.ticketId]?.goalId
      } else {
        const live = legacyLiveStateOf(stateDir)
        const run = Array.isArray(live?.runs) ? live.runs.find(item => item?.id === id) : undefined
        goalId = run?.goalId ?? live?.tickets?.[run?.ticketId]?.goalId
      }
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
    const policy = goalAccessPolicyOf(stateDir)
    const ids = policy?.requiredTaskCancellers?.[goalId]
    return policy?.version === 1 && Array.isArray(ids) && ids.includes(peer.id)
  } catch { return false }
}
