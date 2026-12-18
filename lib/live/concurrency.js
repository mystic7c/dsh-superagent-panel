/**
 * Unified Host concurrency pool for collaboration runs and workflow node attempts.
 *
 * Collaboration reservations and workflow attempts live in separate ledgers, so a start is only counted once when both
 * sides name the same attempt. `withPoolLock` serializes the short admission window (check + durable reservation)
 * inside one Host process; it is not a cross-process lock and does not replace the per-ledger ownership fences.
 */
import { serial } from '../util.js'

const queue = serial()

/** @template T @param {() => Promise<T>} task @returns {Promise<T>} */
export function withPoolLock(task) { return queue(task) }

const activeState = state => state === 'reserved' || state === 'unknown'

/**
 * Stricter of the system ceiling and the collaboration budget. Missing limits mean "unconfigured", never zero.
 * @param {{ config?: any, collab?: any }} [input]
 * @returns {number | null}
 */
export function poolLimitOf({ config, collab } = {}) {
  const values = []
  for (const raw of [config?.executor?.maxConcurrent, collab?.budget?.maxConcurrent]) {
    const value = Number(raw)
    if (Number.isFinite(value) && value >= 1) values.push(Math.floor(value))
  }
  return values.length ? Math.min(...values) : null
}

/**
 * Durable occupants of the pool for one goal: collaboration reservations plus workflow attempts, with a paired
 * collaboration/workflow attempt counted once.
 * @param {{ engine?: any, goalId?: string, collab?: any, workflowStore?: any,
 *   exclude?: Iterable<string> }} [input]
 */
export function activePoolOccupants({ engine, goalId = '', collab = null, workflowStore = null, exclude = [] } = {}) {
  const excluded = new Set(Array.from(exclude ?? [], value => String(value)))
  const skip = (...values) => values.some(value => excluded.has(String(value)))
  const occupants = []
  const pairedAttempts = new Set()
  const collabKeys = new Map()
  /** @type {Map<string, any>} */
  const collabs = new Map()
  try {
    for (const item of engine?.coordination?.listViews?.(goalId) ?? []) {
      if (item?.id) collabs.set(item.id, item)
    }
  } catch { /* an unreadable coordination ledger is refused by the callers' own preflight */ }
  if (collab?.id) collabs.set(collab.id, collab)
  for (const item of collabs.values()) {
    if (goalId && item.goalId && item.goalId !== goalId) continue
    const reservations = Array.isArray(item.budget?.reservations) ? item.budget.reservations : []
    for (const entry of reservations) {
      if (!entry || !activeState(entry.state)) continue
      const collabId = String(item.id)
      if (String(entry.id ?? '') === '') continue
      if (skip(entry.id, entry.attemptId, `collab:${collabId}:${entry.id}`)) continue
      occupants.push({
        source: 'coordination', id: String(entry.id), collaborationId: collabId,
        goalId: item.goalId ?? goalId, state: entry.state, kind: entry.kind ?? null,
      })
      if (!collabKeys.has(collabId)) collabKeys.set(collabId, new Set())
      collabKeys.get(collabId).add(String(entry.id))
      if (entry.attemptId) pairedAttempts.add(String(entry.attemptId))
    }
  }
  /** @type {Map<string, any>} */
  const stores = new Map()
  try {
    for (const [id, store] of engine?.goals?.workflowStores ?? []) {
      if (!goalId || String(id) === String(goalId)) stores.set(String(id), store)
    }
  } catch { /* no preloaded workflow stores */ }
  if (workflowStore) stores.set(String(goalId || workflowStore.goalId || 'workflow'), workflowStore)
  for (const [storeGoal, store] of stores) {
    const reservations = Array.isArray(store?.state?.budget?.reservations) ? store.state.budget.reservations : []
    for (const entry of reservations) {
      if (!entry || !activeState(entry.state)) continue
      const id = String(entry.id ?? '')
      if (skip(id, `workflow:${storeGoal}:${id}`)) continue
      if (pairedAttempts.has(id)) continue
      const paired = /^collaboration:([^:]+):(.+)$/.exec(id)
      if (paired && collabKeys.get(paired[1])?.has(paired[2])) continue
      occupants.push({
        source: 'workflow', id, goalId: storeGoal, state: entry.state, kind: entry.kind ?? null,
      })
    }
  }
  return occupants
}

/**
 * @param {{ engine?: any, goalId?: string, config?: any, collab?: any, workflowStore?: any,
 *   exclude?: Iterable<string> }} [input]
 */
export function poolStatus(input = {}) {
  const collab = input.collab ?? (input.goalId ? (() => {
    try { return input.engine?.coordination?.activeForGoal?.(input.goalId) ?? null } catch { return null }
  })() : null)
  const limit = poolLimitOf({ config: input.config, collab })
  const occupants = activePoolOccupants({ ...input, collab })
  return {
    limit,
    active: occupants.length,
    available: limit === null ? null : Math.max(0, limit - occupants.length),
    occupants,
  }
}

/** True when the pool has no free slot. An unconfigured pool is unlimited. */
export function poolFull(status) {
  return status?.limit !== null && status?.limit !== undefined && Number(status.active) >= Number(status.limit)
}
