/**
 * Acceptance ledger (`acceptance.json`, P1 contract §4): the delivery-verification history of one Ticket, one record
 * per Ticket and one round per executor attempt. The executor appends a round from the gate results (program checks);
 * the human decision (accepted / rejected / overridden) is written onto that round, so "how many rounds did it take
 * and why was each rejected" survives retries. The Ticket's legacy `links.acceptance` stays for compatibility.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { copyFileDurable, renameDurable, writeFileDurable } from './durable.js'
import { join } from 'node:path'
import { serial } from '../util.js'
import { recordId } from './state.js'
import { isDeepStrictEqual } from 'node:util'
import { captureRollback } from './rollback.js'

const SCHEMA_VERSION = 1

export function emptyAcceptanceState() {
  return { schemaVersion: SCHEMA_VERSION, items: {} }
}

/** A fresh record for one Ticket. */
export function emptyAcceptanceRecord(ticketId, { requirement } = /** @type {{ requirement?: string }} */ ({})) {
  return {
    ticketId,
    ...(typeof requirement === 'string' && requirement.trim() ? { requirement: requirement.trim().slice(0, 500) } : {}),
    status: 'unverified',
    rounds: [],
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Build the plan/check shapes from a repository gate list and executor results (both stores stay dumb). */
export function checkFromGate(gate, result) {
  const name = String(gate?.name ?? result?.name ?? 'gate')
  return {
    id: recordId('chk'),
    name,
    required: gate?.required !== false,
    verifierType: 'program',
    status: result?.timedOut ? 'errored' : (result?.exitCode === 0 ? 'passed' : 'failed'),
    ...(result?.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
    ...(result?.timedOut ? { timedOut: true } : {}),
    ...(result?.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
    ...(typeof result?.output === 'string' && result.output ? { outputTail: result.output.slice(-4000) } : {}),
    at: new Date().toISOString(),
  }
}

export class AcceptanceStore {
  constructor(dir) {
    this.dir = dir
    this.file = join(dir, 'acceptance.json')
    this.state = undefined
    this.queue = serial()
    this.closed = false
    this.writeBlocked = false
    this.readSnapshot = undefined
  }

  /** A stopped engine cannot acknowledge new acceptance decisions. */
  close() { this.closed = true }

  async load() {
    return this.queue(() => this.loadFromDisk())
  }

  async loadFromDisk() {
    this.closed = false
    if (!this.writeBlocked) await mkdir(this.dir, { recursive: true, mode: 0o700 })
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== SCHEMA_VERSION || !isObject(parsed.items)) {
        throw new Error('unexpected schema version')
      }
      this.state = parsed
      this.writeBlocked = false
      return { created: false }
    } catch (error) {
      if (this.writeBlocked) throw error
      if (error && typeof error.code === 'string' && error.code !== 'ENOENT') throw error
      const corrupt = Boolean(error && error.code !== 'ENOENT')
      if (corrupt) await copyFileDurable(this.file, join(this.dir, `acceptance.corrupt-${Date.now()}.json`))
      this.state = emptyAcceptanceState()
      await this.write()
      return { created: true, corrupt }
    }
  }

  get loaded() { return Boolean(this.state) }
  get(ticketId) { return (this.readSnapshot ?? this.state)?.items?.[ticketId] }
  all() { return Object.values((this.readSnapshot ?? this.state)?.items ?? {}) }

  /** Upsert one record (serialized) and return it. */
  async save(record) {
    if (!this.state) throw new Error('AcceptanceStore is not loaded')
    if (!record || typeof record !== 'object' || !record.ticketId) return undefined
    return this.atomic(state => {
      state.items[record.ticketId] = record
      return record
    })
  }

  /** Replace one record through a mutator; creates a fresh record when missing. */
  async update(ticketId, mutate, { requirement, persistIf } = /** @type {{ requirement?: string, persistIf?:(result:any)=>boolean }} */ ({})) {
    if (!this.state) throw new Error('AcceptanceStore is not loaded')
    return this.atomic(async state => {
      const current = state.items[ticketId] ?? emptyAcceptanceRecord(ticketId, { requirement })
      const next = await mutate(current)
      state.items[ticketId] = next ?? current
      return state.items[ticketId]
    }, { persistIf })
  }

  /** Keep UI and idempotency checks tied to the actually persisted acceptance, even after a lost acknowledgement.
   * @param {(state:any)=>any} mutate @param {{persistIf?:(result:any)=>boolean}} [options] */
  async atomic(mutate, { persistIf = () => true } = {}) {
    if (!this.state) throw new Error('AcceptanceStore is not loaded')
    return this.queue(async () => {
      if (this.closed) throw new Error('AcceptanceStore is closed')
      if (this.writeBlocked) throw new Error('验收台账写入结果不可核对：恢复经核对的原件并重新加载后才能继续')
      const current = this.state, rollback = captureRollback(current)
      this.readSnapshot = JSON.parse(JSON.stringify(current))
      let persisting = false, attempted
      try {
        const result = await mutate(current)
        if (this.closed) throw new Error('AcceptanceStore is closed')
        if (!persistIf(result)) return result
        attempted = JSON.parse(JSON.stringify(current))
        persisting = true
        await this.write()
        return result
      } catch (error) {
        let persisted, readable = false
        if (persisting) {
          try { persisted = JSON.parse(await readFile(this.file, 'utf8')); readable = true } catch {}
          if (readable && isDeepStrictEqual(persisted, attempted)) { this.state = current; throw error }
        }
        this.state = current
        rollback()
        if (persisting && (!readable || !isDeepStrictEqual(persisted, JSON.parse(JSON.stringify(current))))) this.writeBlocked = true
        throw error
      } finally { this.readSnapshot = undefined }
    })
  }

  async write() {
    if (this.closed) throw new Error('AcceptanceStore is closed')
    if (this.writeBlocked) throw new Error('验收台账写入结果不可核对：恢复经核对的原件并重新加载后才能继续')
    // Same collision/leftover-temp fix as LiveState.save (N2-05): random suffix, remove the temp file on error.
    const tmp = join(this.dir, `.acceptance-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.json`)
    try {
      await writeFileDurable(tmp, `${JSON.stringify(this.state)}\n`, { mode: 0o600 })
      if (this.closed) throw new Error('AcceptanceStore is closed')
      await renameDurable(tmp, this.file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }
}
