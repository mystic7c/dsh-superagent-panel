/**
 * Outbox for group notifications (`notify.json`).
 *
 * The outbox is the durable "what was posted" ledger. Delivery is at-most-once: `octo-cli message send` has no
 * server-side idempotency key, so a retry after a timeout means a duplicate message in the group — a timeout is
 * recorded as `unknown`, never re-sent automatically, and only a person can press "重发".
 *
 * Storage follows `inbox.js`: one JSON file, atomic temp+rename, serialized read-modify-write, bounded retention.
 * Statuses: `pending → sending → sent|failed|unknown|dropped`, plus `seeded` for history that predates the feature.
 */
import { mkdir, readFile, rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { serial } from '../util.js'
import { copyFileDurable, renameDurable, writeFileDurable } from './durable.js'
import { captureRollback } from './rollback.js'

const SCHEMA_VERSION = 1
const MAX_ITEMS = 500
const MAX_REJECTIONS = 100
const SKIP_SAVE = Symbol('skip-save')
/** A `sending` row older than this means the process died between claim and result: it is `unknown`, not pending. */
export const SENDING_STALE_MS = 5 * 60 * 1000

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function emptyNotifyState(now = new Date().toISOString()) {
  return { schemaVersion: SCHEMA_VERSION, createdAt: now, items: [], rejections: [], seenKeys: [], seenDecisionKeys: [],
    dedupeMigrated: false }
}

export function pruneNotifyState(state, now = Date.now()) {
  const items = Array.isArray(state.items) ? state.items : []
  // ponytail: seenKeys grows with every event ever enqueued (no cap) so trimming items can never resurrect a key;
  // replace with per-ticket/decision watermarks if notify.json size becomes a problem.
  state.items = items.slice(-MAX_ITEMS)
  const kept = state.items.filter(item => {
    const done = item.status === 'sent' || item.status === 'dropped' || item.status === 'unknown'
    if (!done) return true
    const at = Date.parse(item.sentAt ?? item.updatedAt ?? '')
    return !Number.isFinite(at) || now - at < 90 * 24 * 60 * 60 * 1000
  })
  state.items = kept.slice(-MAX_ITEMS)
  const rejections = Array.isArray(state.rejections) ? state.rejections : []
  state.rejections = rejections.slice(-MAX_REJECTIONS)
  return state
}

/**
 * Normalize a loaded document. Dedupe facts (`seenKeys`) live outside the 500-row display ledger: trimming `items`
 * must never make an old derived event look new again. `dedupeMigrated` is a durable marker written together with the
 * full-key backfill, so a crash before/after any unrelated save cannot strand a half-migrated file.
 */
function normalizeNotifyState(parsed, base = emptyNotifyState()) {
  return {
    ...base,
    ...parsed,
    items: Array.isArray(parsed?.items) ? parsed.items : [],
    rejections: Array.isArray(parsed?.rejections) ? parsed.rejections : [],
    seenKeys: Array.isArray(parsed?.seenKeys) ? parsed.seenKeys.filter(key => typeof key === 'string' && key) : [],
    seenDecisionKeys: Array.isArray(parsed?.seenDecisionKeys)
      ? parsed.seenDecisionKeys.filter(key => typeof key === 'string' && key) : [],
    dedupeMigrated: parsed?.dedupeMigrated === true,
  }
}

export class NotifyStore {
  constructor(dir) {
    this.dir = dir
    this.file = join(dir, 'notify.json')
    this.state = emptyNotifyState()
    this.loaded = false
    this.closed = false
    this.durableKnown = false
    this.reloadRequired = false
    /** @type {Promise<any>} */
    this.queue = Promise.resolve()
  }

  load() {
    const operation = this.queue.then(() => this.loadFromDisk())
    this.queue = operation.catch(() => {})
    return operation
  }

  async loadFromDisk() {
    if (!this.reloadRequired) await mkdir(this.dir, { recursive: true })
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      if (!isObject(parsed)) throw new Error('notify.json is not an object')
      if (this.reloadRequired && (parsed.schemaVersion !== SCHEMA_VERSION || !Array.isArray(parsed.items))) {
        throw new Error('通知台账不可核对：请恢复原件后重试')
      }
      this.state = normalizeNotifyState(parsed)
      this.durableKnown = true
    } catch (error) {
      if (this.reloadRequired && (error?.code !== 'ENOENT' || this.durableKnown)) throw error
      if (error?.code === 'ENOENT') {
        this.state = emptyNotifyState()
        this.durableKnown = false
      } else {
        // Move the unreadable file aside before replacing it, so nothing is silently destroyed.
        await copyFileDurable(this.file, `${this.file}.corrupt-${Date.now()}`)
        await rm(this.file, { force: true }).catch(() => {})
        this.state = emptyNotifyState()
        this.durableKnown = false
        this.state.lastError = `notify.json unreadable: ${error?.message ?? error}`
      }
    }
    this.loaded = true
    this.closed = false
    this.reloadRequired = false
    return this.state
  }

  get items() { return this.state.items }
  get rejections() { return Array.isArray(this.state.rejections) ? this.state.rejections : [] }
  get baselineAt() { return this.state.baselineAt }
  /** Whether the legacy full-key backfill for this document has been committed (see `absorbSeen`). */
  get dedupeMigrated() { return this.state.dedupeMigrated === true }

  counts() {
    const counts = { total: this.state.items.length, pending: 0, sending: 0, sent: 0, failed: 0, unknown: 0, dropped: 0,
      seeded: 0, rejected: 0 }
    for (const item of this.state.items) if (statusKey(counts, item.status)) counts[item.status] += 1
    return counts
  }

  /** Newest first, optionally capped — the panel list. */
  latest(limit = 50) {
    const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50
    return this.state.items.slice(-n).reverse()
  }

  find(id) { return this.state.items.find(item => item.id === id) }

  /**
   * @template T
   * @param {(state: any) => T} mutate
   * @returns {Promise<T>}
   */
  atomic(mutate) {
    if (this.closed) return Promise.reject(new Error('通知台账已关闭：旧实例不能再写入'))
    const operation = this.queue.then(async () => {
      if (this.closed) throw new Error('通知台账已关闭：旧实例不能再写入')
      if (this.reloadRequired) {
        let parsed
        try { parsed = JSON.parse(await readFile(this.file, 'utf8')) }
        catch (error) { if (error?.code !== 'ENOENT' || this.durableKnown) throw error }
        // First load intentionally does not create notify.json. Only that known pristine state may retry without it.
        if (parsed !== undefined) {
          if (!isObject(parsed) || parsed.schemaVersion !== SCHEMA_VERSION || !Array.isArray(parsed.items)) {
            throw new Error('通知台账不可核对：请恢复原件后重试')
          }
          this.state = normalizeNotifyState(parsed)
          this.durableKnown = true
        }
        this.reloadRequired = false
      }
      const current = this.state, rollback = captureRollback(current)
      let persisting = false
      try {
        const result = await mutate(current)
        if (result === SKIP_SAVE) { rollback(); return undefined }
        if (this.closed) throw new Error('通知台账已关闭：旧实例不能再写入')
        current.updatedAt = new Date().toISOString()
        pruneNotifyState(current)
        persisting = true
        await this.save()
        return result
      } catch (error) {
        this.state = current
        rollback()
        if (persisting) this.reloadRequired = true
        throw error
      }
    })
    // Keep serialization usable after one failure, while each caller still receives its own rejection.
    this.queue = operation.catch(() => {})
    return operation
  }

  /**
   * Add derived events whose key is not in the ledger yet. A key already present (in any status, including `failed`)
   * is skipped: repeating a problem is the operator's call, not the loop's.
   */
  /** @returns {Promise<number>} */
  async enqueue(events, { types = {}, now = new Date().toISOString(), expireHours = 0 } = {}) {
    return this.atomic(state => {
      const seen = new Set(Array.isArray(state.seenKeys) ? state.seenKeys : [])
      const known = new Set(seen)
      const seenDecisions = new Set(Array.isArray(state.seenDecisionKeys) ? state.seenDecisionKeys : [])
      const knownDecisions = new Set(seenDecisions)
      for (const item of state.items) if (item?.key) known.add(item.key)
      for (const item of state.items) for (const key of Array.isArray(item?.decisionKeys) ? item.decisionKeys : []) knownDecisions.add(key)
      let added = 0
      for (const event of Array.isArray(events) ? events : []) {
        if (!event?.key || known.has(event.key)) continue
        if (types && types[event.type] === false) continue
        const decisionKeys = Array.isArray(event.decisionKeys) ? event.decisionKeys.filter(key => typeof key === 'string' && key)
          : (event.decisionKey ? [String(event.decisionKey)] : [])
        // Any already-notified member decision blocks the whole batch: a partially handled reminder must not re-send.
        if (decisionKeys.some(key => knownDecisions.has(key))) continue
        const decisions = Array.isArray(event.decisions) ? event.decisions : []
        if (event.type === 'reminder' && decisions.length && decisions.every(entry => entry?.status && entry.status !== 'pending')) continue
        known.add(event.key)
        seen.add(event.key)
        for (const key of decisionKeys) { knownDecisions.add(key); seenDecisions.add(key) }
        state.items.push({
          id: `ntf_${randomBytes(8).toString('hex')}`,
          key: event.key,
          type: event.type,
          ticketId: event.ticketId,
          ticketCode: event.ticketCode,
          ...(event.goalId ? { goalId: event.goalId } : {}),
          ...(event.repoId ? { repoId: event.repoId } : {}),
          channelId: event.channelId,
          channelType: event.channelType,
          priority: event.priority ?? 'normal',
          data: event.data ?? {},
          ...(decisionKeys.length ? { decisionKeys } : {}),
          ...(decisions.length ? { decisions } : {}),
          status: 'pending',
          attempts: 0,
          createdAt: now,
          updatedAt: now,
          ...(event.expectsReply && expireHours >= 1
            ? { expiresAt: new Date(Date.parse(now) + expireHours * 3600_000).toISOString() } : {}),
        })
        added += 1
      }
      state.seenKeys = [...seen]
      state.seenDecisionKeys = [...seenDecisions]
      return added
    })
  }

  /** First enable: everything currently derivable is history, so record it without posting. */
  /** @returns {Promise<number>} */
  async seed(events, { now = new Date().toISOString() } = {}) {
    return this.atomic(state => {
      const seen = new Set(Array.isArray(state.seenKeys) ? state.seenKeys : [])
      const known = new Set(seen)
      for (const item of state.items) if (item?.key) known.add(item.key)
      for (const event of Array.isArray(events) ? events : []) {
        if (!event?.key || known.has(event.key)) continue
        known.add(event.key)
        seen.add(event.key)
        state.items.push({
          id: `ntf_${randomBytes(8).toString('hex')}`,
          key: event.key,
          type: event.type,
          ticketId: event.ticketId,
          ticketCode: event.ticketCode,
          ...(event.goalId ? { goalId: event.goalId } : {}),
          ...(event.repoId ? { repoId: event.repoId } : {}),
          channelId: event.channelId,
          channelType: event.channelType,
          priority: event.priority ?? 'normal',
          data: event.data ?? {},
          status: 'seeded',
          attempts: 0,
          createdAt: now,
          updatedAt: now,
        })
      }
      state.seenKeys = [...seen]
      state.baselineAt = now
      // First-enable seed settles migration for this document too: without this marker a legacy file (no baselineAt,
      // no seenKeys) would look un-migrated on the next pump and silently absorb post-baseline events.
      state.dedupeMigrated = true
      return state.items.length
    })
  }

  /**
   * Legacy migration for an already-baselined file that predates `seenKeys`: absorb every currently derivable key
   * (including history trimmed out of the 500-row ledger) into the durable dedupe set without creating rows or posting.
   * The marker and the full key set are written in one atomic save; any earlier save leaves the marker false.
   * @returns {Promise<number>} newly absorbed keys
   */
  async absorbSeen(events, { now = new Date().toISOString() } = {}) {
    return this.atomic(state => {
      const seen = new Set(Array.isArray(state.seenKeys) ? state.seenKeys : [])
      let added = 0
      for (const event of Array.isArray(events) ? events : []) {
        if (!event?.key || seen.has(event.key)) continue
        seen.add(event.key)
        added += 1
      }
      state.seenKeys = [...seen]
      state.dedupeMigrated = true
      state.dedupeMigratedAt = now
      return added
    })
  }

  /**
   * Operator bulk cleanup: mark pending rows as `dropped` after backing up `notify.json`. `sent`/`failed`/`unknown`/
   * `sending`/`seeded` rows (and their resend semantics) are never touched; a zero-target call is a no-op and writes
   * nothing. The backup is created before any row changes, and any backup failure aborts the whole mutation.
   * @param {{reason?: string, ids?: string[], operator?: string|null, now?: string}} [options]
   */
  async clearPending({ reason = 'operator-clear-pending', ids, operator, now = new Date().toISOString() } = {}) {
    let outcome
    await this.atomic(async state => {
      const pending = state.items.filter(item => item.status === 'pending')
      let targets = pending
      let ignored = 0
      if (Array.isArray(ids)) {
        const wanted = new Set(ids.map(String))
        targets = pending.filter(item => wanted.has(String(item.id)))
        const matched = new Set(targets.map(item => String(item.id)))
        ignored = [...wanted].filter(id => !matched.has(id)).length
      }
      if (!targets.length) {
        outcome = { dropped: 0, ignored, backup: null, at: now, counts: this.counts() }
        return SKIP_SAVE
      }
      const backup = `${this.file}.bak-${Date.now()}-${randomBytes(3).toString('hex')}`
      await copyFileDurable(this.file, backup)
      const cleanReason = String(reason ?? '').trim().slice(0, 500) || 'operator-clear-pending'
      const by = operator ?? null
      for (const item of targets) {
        item.status = 'dropped'
        item.dropReason = cleanReason
        item.droppedAt = now
        item.droppedBy = by
        item.updatedAt = now
      }
      state.lastClear = { at: now, operator: by, reason: cleanReason, dropped: targets.length, backup }
      outcome = { dropped: targets.length, ignored, backup, at: now, counts: this.counts() }
      return outcome
    })
    return outcome
  }

  /** Put a claimed row back to `pending` but not before `holdUntil` (quiet hours / per-Ticket gap). */
  /** Read / close a merged reminder row. Touches only reminder delivery state — never a decision ledger. */
  /** @param {string} id @param {'read'|'close'} action @param {{now?: string}} [options] */
  async markReminder(id, action, { now = new Date().toISOString() } = {}) {
    /** @type {{item?: any, changed?: boolean, error?: string}|undefined} */
    let outcome
    await this.atomic(state => {
      const item = state.items.find(row => row.id === id)
      if (!item || !Array.isArray(item.decisions) || !item.decisions.length) {
        outcome = { error: 'notification-not-found' }
        return SKIP_SAVE
      }
      const reminder = isObject(item.reminder) ? { ...item.reminder } : {}
      if (action === 'read') {
        if (reminder.readAt) { outcome = { item, changed: false }; return SKIP_SAVE }
        reminder.readAt = now
      } else if (action === 'close') {
        if (reminder.closedAt) { outcome = { item, changed: false }; return SKIP_SAVE }
        reminder.closedAt = now
        if (item.status === 'pending') {
          item.status = 'dropped'
          item.dropReason = 'reminder-closed'
          item.droppedAt = now
          item.updatedAt = now
        }
      } else {
        outcome = { error: 'notification-invalid-action' }
        return SKIP_SAVE
      }
      item.reminder = reminder
      item.updatedAt = now
      outcome = { item: { ...item }, changed: true }
      return true
    })
    return outcome
  }

  async hold(id, until, { now = new Date().toISOString() } = {}) {
    return this.atomic(state => {
      const item = state.items.find(row => row.id === id)
      if (!item || item.status !== 'sending') return false
      item.status = 'pending'
      item.sendingAt = undefined
      item.holdUntil = until
      item.updatedAt = now
      return true
    })
  }

  /** Turn every `sending` row that outlived its process into `unknown`; never back to pending. */
  async recoverStale(now = Date.now()) {
    return this.atomic(state => {
      let recovered = 0
      for (const item of state.items) {
        if (item.status !== 'sending') continue
        const at = Date.parse(item.sendingAt ?? item.updatedAt ?? '')
        if (!Number.isFinite(at) || now - at < SENDING_STALE_MS) continue
        item.status = 'unknown'
        item.error = item.error ?? '发送结果未知（进程中断），未自动重发'
        item.updatedAt = new Date().toISOString()
        recovered += 1
      }
      return recovered
    })
  }

  /**
   * Claim up to `limit` pending rows for sending. The claim is one atomic write, so two pumps racing on the same
   * state directory cannot post the same row twice.
   */
  /** @returns {Promise<any[]>} */
  async claimPending({ limit = 3, now = new Date().toISOString() } = {}) {
    return this.atomic(state => {
      const claimed = []
      for (const item of state.items) {
        if (claimed.length >= limit) break
        if (item.status !== 'pending') continue
        // `holdUntil` is the pump's own back-off (quiet hours, per-Ticket gap): skip, do not consume the slot.
        if (item.holdUntil && item.holdUntil > now) continue
        item.status = 'sending'
        item.attempts = (Number(item.attempts) || 0) + 1
        item.sendingAt = now
        item.updatedAt = now
        claimed.push({ ...item })
      }
      return claimed
    })
  }

  async markSent(id, { now = new Date().toISOString() } = {}) {
    return this.mark(id, { status: 'sent', sentAt: now, updatedAt: now })
  }

  async markRejected(id, rejection = {}, { now = new Date().toISOString() } = {}) {
    return this.mark(id, { status: 'rejected', rejection: isObject(rejection) ? rejection : {}, updatedAt: now })
  }

  async markFailed(id, error, { now = new Date().toISOString() } = {}) {
    return this.mark(id, { status: 'failed', error: String(error ?? '').slice(0, 500), updatedAt: now })
  }

  async markUnknown(id, error, { now = new Date().toISOString() } = {}) {
    return this.mark(id, { status: 'unknown', error: String(error ?? '').slice(0, 500), updatedAt: now })
  }

  /** @returns {Promise<boolean>} */
  async mark(id, patch) {
    return this.atomic(state => {
      const item = state.items.find(row => row.id === id)
      if (!item) return false
      Object.assign(item, patch)
      return true
    })
  }

  /**
   * Record an observability entry for a refused send, deduplicated by `kind:ticketId:goalId:code`.
   * `increment` (default true) bumps `count` on repeated runtime refusals; migration passes false so a rerun that
   * changes nothing does not rewrite notify.json.
   * @param {any} [entry]
   * @param {{now?: string, increment?: boolean}} [options]
   */
  async recordRejection(entry = {}, { now = new Date().toISOString(), increment = true } = {}) {
    return this.atomic(state => {
      const rejections = Array.isArray(state.rejections) ? state.rejections : (state.rejections = [])
      const kind = String(entry.kind ?? 'notify')
      const key = `${kind}:${entry.ticketId ?? ''}:${entry.goalId ?? ''}:${entry.code ?? ''}`
      const existing = rejections.find(row => row?.dedupeKey === key && !row.resolvedAt)
      if (existing) {
        if (!increment) return SKIP_SAVE
        existing.count = (Number(existing.count) || 1) + 1
        existing.at = now
        existing.reason = String(entry.reason ?? existing.reason ?? '')
        existing.targetChannelId = String(entry.targetChannelId ?? existing.targetChannelId ?? '')
        existing.expectedChannelId = String(entry.expectedChannelId ?? existing.expectedChannelId ?? '')
        return existing
      }
      const row = {
        id: `rej_${randomBytes(8).toString('hex')}`,
        dedupeKey: key,
        kind,
        code: String(entry.code ?? ''),
        reason: String(entry.reason ?? ''),
        goalId: entry.goalId ?? undefined,
        ticketId: entry.ticketId ?? undefined,
        repoId: entry.repoId ?? undefined,
        targetChannelId: String(entry.targetChannelId ?? ''),
        expectedChannelId: String(entry.expectedChannelId ?? ''),
        at: now,
        count: 1,
        resolvedAt: null,
      }
      rejections.push(row)
      state.rejections = rejections.slice(-MAX_REJECTIONS)
      return row
    })
  }

  /**
   * Mark matching unresolved rejections resolved after a successful send of the same kind/ticket/goal.
   * @param {{kind?: string, ticketId?: any, goalId?: any, code?: any, now?: string}} [options]
   */
  async resolveRejection({ kind, ticketId, goalId, code, now = new Date().toISOString() } = {}) {
    return this.atomic(state => {
      const rejections = Array.isArray(state.rejections) ? state.rejections : []
      let changed = 0
      for (const row of rejections) {
        if (row?.resolvedAt) continue
        if (kind !== undefined && row.kind !== kind) continue
        if (ticketId !== undefined && String(row.ticketId ?? '') !== String(ticketId ?? '')) continue
        if (goalId !== undefined && String(row.goalId ?? '') !== String(goalId ?? '')) continue
        if (code !== undefined && row.code !== code) continue
        row.resolvedAt = now
        changed += 1
      }
      if (!changed) return SKIP_SAVE
      return changed
    })
  }

  /** Re-open one row for a manual re-send (`failed`/`unknown`/`dropped` only; `rejected` stays terminal). */
  /** @returns {Promise<boolean>} */
  async resend(id, { now = new Date().toISOString() } = {}) {
    return this.atomic(state => {
      const item = state.items.find(row => row.id === id)
      if (!item || !['failed', 'unknown', 'dropped'].includes(item.status)) return false
      item.status = 'pending'
      item.error = undefined
      item.updatedAt = now
      return true
    })
  }

  async save() {
    if (this.closed) throw new Error('通知台账已关闭：旧实例不能再写入')
    const tmp = join(this.dir, `.notify-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.json`)
    try {
      await writeFileDurable(tmp, `${JSON.stringify(this.state, undefined, 2)}\n`, { mode: 0o600 })
      if (this.closed) throw new Error('通知台账已关闭：旧实例不能再写入')
      await renameDurable(tmp, this.file)
      this.durableKnown = true
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }

  async close() { this.closed = true; await this.queue.catch(() => {}) }
}

function statusKey(counts, status) {
  return Object.hasOwn(counts, status) && status !== 'total'
}
