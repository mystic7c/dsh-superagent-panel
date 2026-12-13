/**
 * Raw-signal log (`signal-log.json`, P1 contract §2.1): facts the outside world produced, one row per event, stored
 * before any interpretation. The engine records every candidate here — including the ones it filters out — so
 * "why was this message not accepted" is answerable from data, and a skipped/ignored event can be replayed later.
 *
 * Storage follows `LiveState`/`InboxStore`: one JSON file, atomic temp+rename replace, serialized read-modify-write,
 * a corrupt file reset only after its backup succeeds. Retention is applied on save: payload text expires (7 days),
 * rows are capped per source scope (2000), and rows referenced by a decision/trigger (evidence) are exempt.
 */
import { mkdir, readFile, rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { copyFileDurable, renameDurable, writeFileDurable } from './durable.js'
import { join } from 'node:path'
import { serial } from '../util.js'
import { isDeepStrictEqual } from 'node:util'
import { captureRollback } from './rollback.js'

const SCHEMA_VERSION = 1
const DAY_MS = 24 * 60 * 60 * 1000
const PAYLOAD_TTL_MS = 7 * DAY_MS
const MAX_PER_SCOPE = 2000
// Evidence rows are exempt from both rules — but only while the decision they support is still being read. Without a
// horizon the exemption covered every processed message (recordSignalOutcome stamps decisionId on each one), so the
// cap never applied, payload text lived forever and every save rewrote the whole log.
const EVIDENCE_TTL_MS = 30 * DAY_MS

/** Fresh signal document. */
export function emptySignalState() {
  return { schemaVersion: SCHEMA_VERSION, items: {}, byKey: {} }
}

/** Stable dedupe key for one source event. */
export const signalKey = (source, externalId) => `${source}|${externalId}`

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const timeOf = value => {
  const parsed = Date.parse(value ?? '')
  return Number.isFinite(parsed) ? parsed : 0
}

const isEvidence = item => Boolean(item?.decisionId || item?.triggerId)
const evidenceExpired = (item, nowMs) => isEvidence(item) && nowMs - timeOf(item.receivedAt) > EVIDENCE_TTL_MS

/** Keep payload text only while inside the TTL; the row's shape and evidence outlive the raw content. */
function sweepPayloads(items, nowMs) {
  let changed = false
  for (const item of Object.values(items)) {
    if (!item?.payload || item.payloadPurgedAt) continue
    // Evidence rows keep both the row and its raw payload: a decision/trigger points at them.
    if (isEvidence(item) && !evidenceExpired(item, nowMs)) continue
    if (nowMs - timeOf(item.receivedAt) < PAYLOAD_TTL_MS) continue
    item.payload = {}
    item.payloadPurgedAt = new Date(nowMs).toISOString()
    changed = true
  }
  return changed
}

/** Cap one scope, keeping evidence rows and the newest arrivals. */
function sweepScope(items, byKey, scopeKey, nowMs) {
  const rows = Object.values(items).filter(item => item.scopeKey === scopeKey)
  if (rows.length <= MAX_PER_SCOPE) return false
  const ordered = rows.sort((left, right) => timeOf(left.receivedAt) - timeOf(right.receivedAt))
  let changed = false
  let overflow = rows.length - MAX_PER_SCOPE
  for (const row of ordered) {
    if (overflow <= 0) break
    if (isEvidence(row) && !evidenceExpired(row, nowMs)) continue
    delete items[row.id]
    const key = signalKey(row.source, row.externalId)
    if (byKey[key] === row.id) delete byKey[key]
    overflow -= 1
    changed = true
  }
  return changed
}

/** Retention pass (payload TTL + per-scope cap). Returns whether the document changed. */
export function sweepSignals(doc, now = Date.now()) {
  const items = doc.items ?? (doc.items = {})
  const byKey = doc.byKey ?? (doc.byKey = {})
  let changed = sweepPayloads(items, now)
  const scopes = new Set(Object.values(items).map(item => item?.scopeKey).filter(Boolean))
  for (const scope of scopes) if (sweepScope(items, byKey, scope, now)) changed = true
  return changed
}

export class SignalStore {
  constructor(dir) {
    this.dir = dir
    this.file = join(dir, 'signal-log.json')
    this.state = undefined
    this.queue = serial()
    this.closed = false
    this.writeBlocked = false
    this.readSnapshot = undefined
  }

  /** A stopped engine cannot acknowledge changes to signal evidence. */
  close() { this.closed = true }

  async load() { return this.queue(() => this.loadFromDisk()) }

  async loadFromDisk() {
    this.closed = false
    if (!this.writeBlocked) await mkdir(this.dir, { recursive: true, mode: 0o700 })
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== SCHEMA_VERSION
        || !isObject(parsed.items) || !isObject(parsed.byKey)) throw new Error('unexpected schema version')
      this.state = parsed
      this.writeBlocked = false
      return { created: false }
    } catch (error) {
      if (this.writeBlocked) throw error
      if (error && typeof error.code === 'string' && error.code !== 'ENOENT') throw error
      const corrupt = Boolean(error && error.code !== 'ENOENT')
      if (corrupt) await copyFileDurable(this.file, join(this.dir, `signal-log.corrupt-${Date.now()}.json`))
      this.state = emptySignalState()
      await this.save()
      return { created: true, corrupt }
    }
  }

  get loaded() { return Boolean(this.state) }
  get items() { return (this.readSnapshot ?? this.state)?.items ?? {} }

  get(id) { return this.items[id] }
  byExternalId(source, externalId) {
    const id = (this.readSnapshot ?? this.state)?.byKey?.[signalKey(source, externalId)]
    return id ? this.items[id] : undefined
  }
  all() { return Object.values(this.items) }

  assertWritable() {
    if (!this.state) throw new Error('SignalStore is not loaded')
    if (this.closed) throw new Error('SignalStore is closed')
    if (this.writeBlocked) throw new Error('信号台账写入结果不可核对：恢复经核对的原件并重新加载后才能继续')
  }

  /** Signal evidence is transactional; it does not roll back an actual command or Ticket created elsewhere. */
  async commit(mutate) {
    this.assertWritable()
    return this.queue(async () => {
      this.assertWritable()
      const current = this.state, rollback = captureRollback(current)
      this.readSnapshot = JSON.parse(JSON.stringify(current))
      let persisting = false
      try {
        const result = await mutate(current)
        this.assertWritable()
        persisting = true
        await this.save()
        return result
      } catch (error) {
        let persisted, readable = false
        if (persisting) {
          try { persisted = JSON.parse(await readFile(this.file, 'utf8')); readable = true } catch {}
          // save also performs retention: compare the document after that pass, including its payload purge time.
          let attempted
          try { attempted = JSON.parse(JSON.stringify(current)) } catch {}
          if (readable && attempted !== undefined && isDeepStrictEqual(persisted, attempted)) throw error
        }
        this.state = current
        rollback()
        if (persisting && (!readable || !isDeepStrictEqual(persisted, JSON.parse(JSON.stringify(current))))) this.writeBlocked = true
        throw error
      } finally { this.readSnapshot = undefined }
    })
  }

  async save() {
    this.assertWritable()
    sweepSignals(this.state, Date.now())
    // Same collision/leftover-temp fix as LiveState.save (N2-05): random suffix, remove the temp file on error.
    const tmp = join(this.dir, `.signal-log-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.json`)
    try {
      await writeFileDurable(tmp, `${JSON.stringify(this.state)}\n`, { mode: 0o600 })
      this.assertWritable()
      await renameDurable(tmp, this.file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }
}
