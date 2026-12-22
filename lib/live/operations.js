/**
 * Operation ledger (`operations.json`, P1 contract §3): the full append-only record of every executor run, kept out of
 * `live-state.json` so a long trace cannot bloat the document the panel polls. `live-state.json` keeps a small index
 * row per run (`summarizeRun`), which is what the status payload and lists read; the full object (steps, trace, gates,
 * report, checkpoint) lives here and is read on demand for one Ticket.
 *
 * Same storage contract as the other stores: atomic temp+rename, serialized writes, corrupt-file backup, bounded size.
 */
import { mkdir, readFile, rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { copyFileDurable, renameDurable, writeFileDurable } from './durable.js'
import { join } from 'node:path'
import { clone, serial } from '../util.js'
import { isDeepStrictEqual } from 'node:util'

const SCHEMA_VERSION = 1
const MAX_OPERATIONS = 500

export function emptyOperationState() {
  return { schemaVersion: SCHEMA_VERSION, items: {}, order: [] }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const timeOf = value => {
  const parsed = Date.parse(value ?? '')
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Combine the full operation ledger with the thin `doc.runs` index. The ledger always wins for an id that exists in
 * both places: an index row may omit interruption/exit evidence, and a later index write must never erase it.
 * Index-only legacy rows survive, and callers decide their own ordering.
 */
export function mergeRunLedgers(ledgerRuns, indexRuns) {
  const merged = new Map()
  for (const run of Array.isArray(indexRuns) ? indexRuns : []) {
    if (run && typeof run === 'object' && run.id && !merged.has(run.id)) merged.set(run.id, run)
  }
  for (const run of Array.isArray(ledgerRuns) ? ledgerRuns : []) {
    if (run && typeof run === 'object' && run.id) merged.set(run.id, run)
  }
  return [...merged.values()]
}

/**
 * The small index row written to `live-state.json` (`doc.runs`) instead of the full operation.
 *
 * It carries the few things a list needs to link a run back to its conversation: the worker's backend and Session id,
 * the worktree, and when it ended. Without them the panel's Sessions page saw rows it could not attribute to a
 * backend, so a run executed by the `claude` worker showed no conversation anywhere.
 */
export function summarizeRun(run) {
  if (!run || typeof run !== 'object') return undefined
  const worker = isObject(run.worker)
    ? {
        ...(typeof run.worker.exitConfirmed === 'boolean' ? { exitConfirmed: run.worker.exitConfirmed } : {}),
        ...(run.worker.backend ? { backend: run.worker.backend } : {}),
        ...(isObject(run.worker.origin) ? { origin: {
          backend: String(run.worker.origin.backend ?? ''), runId: String(run.worker.origin.runId ?? ''),
          instanceId: String(run.worker.origin.instanceId ?? ''), roleId: String(run.worker.origin.roleId ?? ''),
          roleVersion: Number(run.worker.origin.roleVersion ?? 0),
        } } : {}),
        ...(run.worker.sessionId ? { sessionId: run.worker.sessionId } : {}),
        ...(run.worker.resumedFrom ? { resumedFrom: run.worker.resumedFrom } : {}),
      }
    : undefined
  const summary = {
    id: run.id,
    ticketId: run.ticketId,
    ...(run.instanceId ? { instanceId: run.instanceId } : {}),
    ...(run.bridgeAttemptId ? { bridgeAttemptId: run.bridgeAttemptId } : {}),
    status: run.status,
    startedAt: run.startedAt,
    ...(run.trigger ? { trigger: run.trigger } : {}),
    ...(run.previousRunId ? { previousRunId: run.previousRunId } : {}),
    ...(typeof run.exitConfirmed === 'boolean' ? { exitConfirmed: run.exitConfirmed } : {}),
    ...(isObject(run.usage) ? { usage: Object.fromEntries(Object.entries(run.usage).filter(([key, value]) =>
      ['total_tokens', 'input_tokens', 'output_tokens', 'totalTokens', 'inputTokens', 'outputTokens'].includes(key)
      && Number.isSafeInteger(value) && value >= 0)) } : {}),
    ...(run.stopReason ? { stopReason: run.stopReason } : {}),
    ...(run.dryRun ? { dryRun: true } : {}),
    ...(run.completedAt ? { completedAt: run.completedAt } : {}),
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    ...(worker && Object.keys(worker).length ? { worker } : {}),
    ...(run.worktree ? { worktree: run.worktree } : {}),
    // T03/N04: the frozen candidate is what a reviewer addresses; keep enough of it (never the file list) so a run row
    // can say "this run verified cand_x" and offer restoring to it (AC-SDLC-013/016/039).
    ...(isObject(run.candidate) ? { candidate: {
      ...(run.candidate.id ? { id: run.candidate.id } : {}),
      ...(run.candidate.commit ? { commit: run.candidate.commit } : {}),
      ...(run.candidate.tree ? { tree: run.candidate.tree } : {}),
      ...(run.candidate.digest ? { digest: run.candidate.digest } : {}),
      ...(run.candidate.baseSha ? { baseSha: run.candidate.baseSha } : {}),
      ...(Array.isArray(run.candidate.files) ? { files: run.candidate.files.length } : {}),
      ...(run.candidate.drift ? { drift: run.candidate.drift } : {}),
      ...(run.candidate.error ? { error: run.candidate.error } : {}),
    } } : {}),
    ...(run.error ? { error: run.error } : {}),
    ...(run.errorI18n ? { errorI18n: run.errorI18n } : {}),
  }
  return summary
}

export class OperationStore {
  constructor(dir) {
    this.dir = dir
    this.file = join(dir, 'operations.json')
    this.state = undefined
    this.queue = serial()
    this.closed = false
    this.writeBlocked = false
  }

  /** The stopped engine must never acknowledge a write over its replacement. */
  close() { this.closed = true }

  async load() { return this.queue(() => this.loadFromDisk()) }

  async loadFromDisk() {
    this.closed = false
    if (!this.writeBlocked) await mkdir(this.dir, { recursive: true, mode: 0o700 })
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== SCHEMA_VERSION
        || !isObject(parsed.items) || !Array.isArray(parsed.order)) throw new Error('unexpected schema version')
      this.state = parsed
      this.writeBlocked = false
      return { created: false }
    } catch (error) {
      if (this.writeBlocked) throw error
      if (error && typeof error.code === 'string' && error.code !== 'ENOENT') throw error
      const corrupt = Boolean(error && error.code !== 'ENOENT')
      if (corrupt) await copyFileDurable(this.file, join(this.dir, `operations.corrupt-${Date.now()}.json`))
      this.state = emptyOperationState()
      await this.write()
      return { created: true, corrupt }
    }
  }

  get loaded() { return Boolean(this.state) }
  get(id) { return clone(this.state?.items?.[id]) }
  all() { return clone(this.#records()) }

  /** Read-only view of every full record without cloning (for read models that only inspect run facts). */
  readAll() { return this.#records() }

  /** Latest Bot that ran each Ticket, read straight from the ledger without cloning the full records. */
  ticketBots() {
    const map = new Map()
    for (const run of this.#records()) {
      const ticketId = run?.ticketId
      const bot = typeof run?.bot?.id === 'string' && run.bot.id ? run.bot.id
        : typeof run?.botId === 'string' && run.botId ? run.botId : null
      if (!ticketId || !bot) continue
      const previous = map.get(ticketId)
      if (!previous || String(run.startedAt ?? '') >= String(previous.at ?? '')) {
        map.set(ticketId, { at: run.startedAt, bot })
      }
    }
    return map
  }
  #records() { return this.state?.order?.map(id => this.state.items[id]).filter(Boolean) ?? [] }

  /** Small detached rows for polling; avoid copying up to 500 complete traces into the status response path. */
  summaries() { return this.#records().map(run => clone(summarizeRun(run))) }

  /** Newest-first operations, optionally narrowed to one Ticket/status. */
  list({ ticketId, status, limit = 20 } = /** @type {Record<string, any>} */ ({})) {
    const size = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 20
    return this.#records()
      .filter(run => (!ticketId || run.ticketId === ticketId) && (!status || run.status === status))
      .sort((left, right) => timeOf(right.startedAt) - timeOf(left.startedAt))
      .slice(0, size)
      .map(run => clone(run))
  }

  assertWritable() {
    if (!this.state) throw new Error('OperationStore is not loaded')
    if (this.closed) throw new Error('OperationStore is closed')
    if (this.writeBlocked) throw new Error('Run 台账写入结果不可核对：恢复经核对的原件并重新加载后才能继续')
  }

  /** Snapshot at invocation: the worker may keep mutating its actual Run while this save waits in the queue. */
  async save(run) {
    this.assertWritable()
    if (!run || typeof run !== 'object' || !run.id) return undefined
    await this.commitRuns([clone(run)])
    return run
  }

  async saveAll(runs) {
    this.assertWritable()
    await this.commitRuns(clone(Array.isArray(runs) ? runs : []))
    return clone(this.state)
  }

  async commitRuns(runs) {
    return this.queue(async () => {
      this.assertWritable()
      const current = this.state
      const next = { ...current, items: { ...current.items }, order: [...current.order] }
      for (const run of runs) {
        if (!run || typeof run !== 'object' || !run.id) continue
        if (!Object.hasOwn(next.items, run.id)) next.order.push(run.id)
        Object.defineProperty(next.items, run.id, { value: run, enumerable: true, writable: true, configurable: true })
      }
      while (next.order.length > MAX_OPERATIONS) delete next.items[next.order.shift()]
      try {
        await this.write(next)
        this.state = next
      } catch (error) {
        let persisted, readable = false
        try { persisted = JSON.parse(await readFile(this.file, 'utf8')); readable = true } catch {}
        if (readable && isDeepStrictEqual(persisted, next)) this.state = next
        else if (!readable || !isDeepStrictEqual(persisted, current)) this.writeBlocked = true
        throw error
      }
    })
  }

  async write(state = this.state) {
    this.assertWritable()
    // Same collision/leftover-temp fix as LiveState.save (N2-05): random suffix, remove the temp file on error.
    const tmp = join(this.dir, `.operations-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.json`)
    try {
      await writeFileDurable(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 })
      this.assertWritable()
      await renameDurable(tmp, this.file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }
}
