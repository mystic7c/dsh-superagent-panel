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
/** A `sending` row older than this means the process died between claim and result: it is `unknown`, not pending. */
export const SENDING_STALE_MS = 5 * 60 * 1000

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function emptyNotifyState(now = new Date().toISOString()) {
  return { schemaVersion: SCHEMA_VERSION, createdAt: now, items: [] }
}

export function pruneNotifyState(state, now = Date.now()) {
  const items = Array.isArray(state.items) ? state.items : []
  state.items = items.slice(-MAX_ITEMS)
  const kept = state.items.filter(item => {
    const done = item.status === 'sent' || item.status === 'dropped' || item.status === 'unknown'
    if (!done) return true
    const at = Date.parse(item.sentAt ?? item.updatedAt ?? '')
    return !Number.isFinite(at) || now - at < 90 * 24 * 60 * 60 * 1000
  })
  state.items = kept.slice(-MAX_ITEMS)
  return state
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
      this.state = { ...emptyNotifyState(), ...parsed, items: Array.isArray(parsed.items) ? parsed.items : [] }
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
  get baselineAt() { return this.state.baselineAt }

  counts() {
    const counts = { total: this.state.items.length, pending: 0, sending: 0, sent: 0, failed: 0, unknown: 0, dropped: 0,
      seeded: 0 }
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
          this.state = parsed
          this.durableKnown = true
        }
        this.reloadRequired = false
      }
      const current = this.state, rollback = captureRollback(current)
      let persisting = false
      try {
        const result = await mutate(current)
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
      const known = new Set(state.items.map(item => item.key))
      let added = 0
      for (const event of Array.isArray(events) ? events : []) {
        if (!event?.key || known.has(event.key)) continue
        if (types && types[event.type] === false) continue
        known.add(event.key)
        state.items.push({
          id: `ntf_${randomBytes(8).toString('hex')}`,
          key: event.key,
          type: event.type,
          ticketId: event.ticketId,
          ticketCode: event.ticketCode,
          channelId: event.channelId,
          channelType: event.channelType,
          priority: event.priority ?? 'normal',
          data: event.data ?? {},
          status: 'pending',
          attempts: 0,
          createdAt: now,
          updatedAt: now,
          ...(event.expectsReply && expireHours >= 1
            ? { expiresAt: new Date(Date.parse(now) + expireHours * 3600_000).toISOString() } : {}),
        })
        added += 1
      }
      return added
    })
  }

  /** First enable: everything currently derivable is history, so record it without posting. */
  /** @returns {Promise<number>} */
  async seed(events, { now = new Date().toISOString() } = {}) {
    return this.atomic(state => {
      const known = new Set(state.items.map(item => item.key))
      for (const event of Array.isArray(events) ? events : []) {
        if (!event?.key || known.has(event.key)) continue
        known.add(event.key)
        state.items.push({
          id: `ntf_${randomBytes(8).toString('hex')}`,
          key: event.key,
          type: event.type,
          ticketId: event.ticketId,
          ticketCode: event.ticketCode,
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
      state.baselineAt = now
      return state.items.length
    })
  }

  /** Put a claimed row back to `pending` but not before `holdUntil` (quiet hours / per-Ticket gap). */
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

  /** Re-open one row for a manual re-send (`failed`/`unknown`/`dropped` only). */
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

