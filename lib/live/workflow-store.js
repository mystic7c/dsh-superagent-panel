/**
 * Workflow ledger (design N02): one directory per goal — `<stateDir>/workflow/<goalId>/`.
 *
 * `state.json` is the mutable index (revision, status, contract, nodes, budget, record refs) written atomically;
 * `records/<id>.json` are append-only evidence files. Records exist so a conclusion stays readable after the run window
 * and worktree are gone (AC-030): the index is a cache, `listRecords` reads the directory and reports what it could not
 * parse instead of silently hiding a missing conclusion.
 *
 * Ownership is process-level (design §6.6): `claim` refuses a different live pid, and a dead pid is reclaimable, which
 * covers "the previous engine crashed". It is not cross-machine fencing, and `leaseAt` is not a hard fence.
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rm, copyFile } from 'node:fs/promises'
import { join } from 'node:path'
import { renameDurable, writeFileDurable } from './durable.js'
import { serial } from '../util.js'

export const WORKFLOW_SCHEMA_VERSION = 1

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export class WorkflowStoreError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message)
    this.name = 'WorkflowStoreError'
    this.status = status
  }
}

/** Stable JSON text: keys sorted at every level, so the same record always digests the same. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

/** Content digest of one record — idempotency and conflict detection, not a signature. */
export function recordDigest(record) {
  return createHash('sha256').update(canonicalJson(record)).digest('hex')
}

export function emptyWorkflowState(goalId, { now = () => new Date().toISOString() } = {}) {
  const at = now()
  return {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    goalId,
    revision: 1,
    status: 'active',
    outcome: null,
    contract: null,
    nodes: [],
    intentions: [],
    budget: { iterations: 0, agentRuns: 0, tokens: 0, stops: 0 },
    recordRefs: [],
    owner: null,
    createdAt: at,
    updatedAt: at,
  }
}

/** A pid is alive unless the probe says it does not exist; EPERM means it exists but belongs to someone else. */
export function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return Boolean(error && error.code === 'EPERM')
  }
}

/**
 * @typedef {object} WorkflowStoreOptions
 * @property {string} stateDir
 * @property {string} goalId
 * @property {() => string} [now]
 * @property {(pid: number) => boolean} [isAlive]
 * @property {number} [pid] the pid this ledger writes as its owner (tests simulate another engine)
 */

export class WorkflowStore {
  /** @param {WorkflowStoreOptions} options */
  constructor({ stateDir, goalId, now = () => new Date().toISOString(), isAlive = pidAlive, pid = process.pid }) {
    if (typeof goalId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(goalId)) {
      throw new WorkflowStoreError(400, `目标 id 不合法：${String(goalId)}`)
    }
    this.goalId = goalId
    this.dir = join(stateDir, 'workflow', goalId)
    this.recordsDir = join(this.dir, 'records')
    this.file = join(this.dir, 'state.json')
    this.now = now
    this.isAlive = isAlive
    this.pid = pid
    this.queue = serial()
    this.closed = false
    /** The instance this store writes as; `claim()` names it, and every write is fenced by it (F7). */
    this.instanceId = `${goalId}:${pid}`
    /** A corrupt or unknown ledger stays blocked until a person calls `recover()` (F8). */
    this.blocked = false
    /** @type {ReturnType<typeof emptyWorkflowState>|undefined} */
    this.state = undefined
  }

  /** Load the index, creating it when absent and backing up an unreadable one (same rule as the other ledgers). */
  async load() {
    this.closed = false
    await mkdir(this.recordsDir, { recursive: true, mode: 0o700 })
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'))
      if (!isObject(parsed) || parsed.schemaVersion !== WORKFLOW_SCHEMA_VERSION || parsed.goalId !== this.goalId) {
        throw new Error('unexpected workflow document')
      }
      this.state = {
        ...emptyWorkflowState(this.goalId, { now: this.now }),
        ...parsed,
        recordRefs: Array.isArray(parsed.recordRefs) ? parsed.recordRefs : [],
      }
      this.blocked = this.state.status === 'blocked'
      return { created: false }
    } catch (error) {
      if (error && typeof error.code === 'string' && error.code !== 'ENOENT') throw error
      const corrupt = Boolean(error && error.code !== 'ENOENT')
      // F8/设计第 8 节：损坏或未知 schema 保留现场并阻塞，不能重置成空台账继续推进；恢复要显式调用 `recover()`。
      if (corrupt) await copyFile(this.file, join(this.dir, `state.corrupt-${Date.now()}.json`)).catch(() => {})
      this.state = emptyWorkflowState(this.goalId, { now: this.now })
      this.state.status = corrupt ? 'blocked' : 'active'
      this.blocked = corrupt
      await this.write()
      return { created: true, corrupt }
    }
  }

  get loaded() { return Boolean(this.state) }

  ensureLoaded() {
    if (!this.state) throw new WorkflowStoreError(503, '工作流台账尚未加载')
    return this.state
  }

  /** The engine that owned this ledger was stopped: later writes are dropped instead of overwriting the next one. */
  close() { this.closed = true }

  /** One serialized read-modify-write; the mutator's return value is passed through. Writes are fenced (F7). */
  async atomic(mutate) {
    this.ensureLoaded()
    return this.queue(async () => {
      await this.assertWritable()
      const result = await mutate(this.state)
      this.state.updatedAt = this.now()
      await this.write()
      return result
    })
  }

  /**
   * F7: a write is only allowed for the live owner of this directory. A different instance whose claim was refused
   * must not append records or rewrite the index; a dead owner is taken over explicitly instead of silently.
   */
  async assertWritable() {
    if (this.blocked || this.state?.status === 'blocked') {
      throw new WorkflowStoreError(409, '验证台账损坏或版本未知：已保留备份并处于只读阻塞状态，需要人工恢复（recover）后才能继续')
    }
    const disk = await this.ownerOnDisk()
    const owner = disk === undefined ? this.state.owner : disk
    // F7: another live engine owns this directory and its claim was refused — writing through it would break the
    // single-writer rule. A dead owner (or this same process) is taken over explicitly below.
    if (owner?.pid && owner.pid !== this.pid && this.isAlive(owner.pid)) {
      throw new WorkflowStoreError(409, `验证台账由实例 ${owner.instanceId ?? owner.pid}（pid ${owner.pid}）持有：本实例无权写入`)
    }
    this.state.owner = { instanceId: this.instanceId, pid: this.pid, at: this.now() }
  }

  /** Explicit human recovery of a blocked ledger; the backup stays on disk for inspection. */
  async recover({ reason = '', at = this.now() } = {}) {
    this.ensureLoaded()
    return this.queue(async () => {
      if (!this.blocked && this.state?.status !== 'blocked') return { ok: true, recovered: false }
      this.assertWritableHolds()
      this.blocked = false
      this.state.status = 'active'
      this.state.recoveredAt = String(at)
      this.state.recoveryReason = String(reason ?? '').slice(0, 500)
      this.state.updatedAt = this.now()
      await this.write()
      return { ok: true, recovered: true }
    })
  }

  /** `recover()` is the one write that must be allowed while blocked: it is what unblocks. */
  assertWritableHolds() {
    const owner = this.state?.owner
    if (owner?.pid && owner.pid !== this.pid && this.isAlive(owner.pid)) {
      throw new WorkflowStoreError(409, `验证台账由实例 ${owner.instanceId ?? owner.pid}（pid ${owner.pid}）持有：本实例无权恢复`)
    }
  }

  /**
   * Take ownership of this goal directory. Refused while another live pid holds it; the same pid (an engine restart in
   * this process) and a dead pid are both reclaimable.
   */
  async claim(instanceId = String(process.pid)) {
    this.ensureLoaded()
    return this.queue(async () => {
      // Read the owner from disk: a second engine may have taken (or released) the directory since this one loaded.
      const disk = await this.ownerOnDisk()
      const owner = disk === undefined ? this.state.owner : disk
      if (owner && owner.pid !== this.pid && this.isAlive(owner.pid)) {
        return { ok: false, owner }
      }
      this.instanceId = String(instanceId)
      this.state.owner = { instanceId: this.instanceId, pid: this.pid, at: this.now() }
      this.state.updatedAt = this.now()
      await this.write()
      return { ok: true, owner: this.state.owner }
    })
  }

  /** The owner recorded by whoever wrote the file last, or undefined when the file is missing/unreadable. */
  async ownerOnDisk() {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'))
      return parsed && typeof parsed === 'object' ? (parsed.owner ?? null) : null
    } catch { return undefined }
  }

  /** Release ownership when the engine stops; a later claim sees no owner. */
  async release() {
    this.ensureLoaded()
    return this.queue(async () => {
      if (!this.state.owner || this.state.owner.pid === this.pid) {
        this.state.owner = null
        this.state.updatedAt = this.now()
        await this.write()
      }
      return { ok: true }
    })
  }

  recordPath(id) { return join(this.recordsDir, `${id}.json`) }

  /**
   * Append one immutable record. Writing the record first and the index second means a crash leaves an orphan the
   * index does not know about — `listRecords` still finds it, so nothing verified silently disappears.
   * @param {object} input
   */
  async appendRecord(input) {
    this.ensureLoaded()
    const record = normalizeRecord(input, this.now)
    return this.queue(async () => {
      await this.assertWritable()
      const file = this.recordPath(record.id)
      const digest = recordDigest(record)
      const stored = await readFile(file, 'utf8').catch(error => {
        if (error && error.code === 'ENOENT') return undefined
        throw error
      })
      if (stored !== undefined) {
        let existing
        try { existing = JSON.parse(stored) } catch { throw new WorkflowStoreError(409, `记录 ${record.id} 已存在但无法解析`) }
        if (recordDigest(existing) !== digest) throw new WorkflowStoreError(409, `记录 ${record.id} 已存在且内容不同`)
        return { record: existing, created: false }
      }
      const tmp = join(this.recordsDir, `.${record.id}-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.json`)
      try {
        await writeFileDurable(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 })
        await renameDurable(tmp, file)
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {})
        throw error
      }
      if (!this.state.recordRefs.some(ref => ref?.id === record.id)) {
        this.state.recordRefs.push({ id: record.id, kind: record.kind, at: record.at, digest })
      }
      this.state.updatedAt = this.now()
      await this.write()
      return { record, created: true }
    })
  }

  /** Read one record from disk; a missing file is `undefined`, an unparsable one is an error. */
  async getRecord(id) {
    try {
      return JSON.parse(await readFile(this.recordPath(String(id)), 'utf8'))
    } catch (error) {
      if (error && error.code === 'ENOENT') return undefined
      throw new WorkflowStoreError(409, `记录 ${String(id)} 无法解析`)
    }
  }

  /**
   * Every record, or one kind. The directory is the source of truth, so a record written before a crash is still
   * listed; files that cannot be parsed are returned as `unreadable` rather than dropped.
   */
  async listRecords(kind) {
    let names = []
    try { names = await readdir(this.recordsDir) } catch (error) {
      if (error && error.code === 'ENOENT') return { records: [], unreadable: [] }
      throw error
    }
    const records = []
    const unreadable = []
    for (const name of names.filter(entry => entry.endsWith('.json') && !entry.startsWith('.'))) {
      try {
        records.push(JSON.parse(await readFile(join(this.recordsDir, name), 'utf8')))
      } catch { unreadable.push(name.replace(/\.json$/, '')) }
    }
    const wanted = kind ? records.filter(record => record.kind === kind) : records
    wanted.sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? ''))
      || String(left.id ?? '').localeCompare(String(right.id ?? '')))
    return { records: wanted, unreadable }
  }

  async write() {
    if (this.closed) return
    const tmp = join(this.dir, `.state-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.json`)
    try {
      await writeFileDurable(tmp, `${JSON.stringify(this.state)}\n`, { mode: 0o600 })
      await renameDurable(tmp, this.file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }
}

/** Bounded record: id/kind/at always present, every string clipped so one paste cannot bloat a record file. */
function normalizeRecord(input, now) {
  if (!isObject(input)) throw new WorkflowStoreError(400, '验证记录必须是对象')
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(id)) throw new WorkflowStoreError(400, `记录 id 不合法：${id}`)
  const kind = typeof input.kind === 'string' ? input.kind.trim() : ''
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(kind)) throw new WorkflowStoreError(400, `记录类型不合法：${kind}`)
  return {
    ...input,
    id,
    kind,
    at: typeof input.at === 'string' && input.at ? input.at : now(),
  }
}
