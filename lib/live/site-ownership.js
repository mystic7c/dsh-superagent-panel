/**
 * Persistent site ownership ledger (UC-WRITE-SERIALIZATION): one writable worktree has at most one active/unknown
 * owner; conflicting write claims wait in a persisted FIFO queue; releases promote at most one queue head; unknown
 * sites are retained until an operator reconciles them. All mutations run under a cross-process directory lock and
 * are written durably; every operation is idempotent by claimId/requestId and survives a restart.
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { renameDurable, writeFileDurable } from './durable.js'
import { pidAlive } from './workflow-store.js'
import { serial } from '../util.js'

const SCHEMA_VERSION = 1
const MODES = new Set(['write', 'readonly'])
const IDENTITY_FIELDS = ['ticketId', 'instanceId', 'branch', 'baseSha', 'attemptId', 'claimId', 'repo', 'path', 'mode']

export class SiteOwnershipError extends Error {
  constructor(status, message, code = 'site.invalid') {
    super(message)
    this.status = status
    this.code = code
  }
}

const text = value => (typeof value === 'string' ? value.trim() : '')

/** Normalize a repo/worktree path into the stable site key: canonical realpath when it exists, else resolved. */
export function siteKeyOf(repo, path) {
  const canon = value => {
    const resolved = resolve(String(value ?? ''))
    try { return realpathSync(resolved) } catch { return resolved }
  }
  return `${canon(repo)}\u0000${canon(path)}`
}

function validateClaimInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SiteOwnershipError(400, '现场归属缺少必填字段', 'site.claim-invalid')
  for (const field of IDENTITY_FIELDS) {
    if (!text(input[field])) throw new SiteOwnershipError(400, `现场归属缺少 ${field}`, 'site.claim-invalid')
  }
  if (!MODES.has(input.mode)) throw new SiteOwnershipError(400, '现场模式只能是 write 或 readonly', 'site.claim-invalid')
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(text(input.baseSha))) {
    throw new SiteOwnershipError(400, '现场归属基线必须是完整的提交 SHA', 'site.claim-invalid')
  }
  return {
    claimId: text(input.claimId), ticketId: text(input.ticketId), instanceId: text(input.instanceId),
    branch: text(input.branch), baseSha: text(input.baseSha).toLowerCase(), mode: text(input.mode),
    attemptId: text(input.attemptId), repo: text(input.repo), path: resolve(text(input.path)),
    ...(text(input.goalId) ? { goalId: text(input.goalId) } : {}),
    ...(text(input.runId) ? { runId: text(input.runId) } : {}),
    ...(Number.isSafeInteger(input.pid) && input.pid > 0 ? { pid: input.pid } : {}),
  }
}

const sameIdentity = (claim, input) => claim.claimId === input.claimId && claim.ticketId === input.ticketId
  && claim.instanceId === input.instanceId && claim.branch === input.branch && claim.baseSha === input.baseSha
  && claim.mode === input.mode && claim.attemptId === input.attemptId && claim.repo === input.repo
  && claim.path === input.path

function snapshotOf(claim) {
  return { key: claim.key, claimId: claim.claimId, ticketId: claim.ticketId, instanceId: claim.instanceId,
    branch: claim.branch, baseSha: claim.baseSha, mode: claim.mode, attemptId: claim.attemptId,
    repo: claim.repo, path: claim.path, state: claim.state }
}

function emptyState() {
  return { schemaVersion: SCHEMA_VERSION, revision: 0, sites: {}, history: [], decisions: [], requests: {} }
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.schemaVersion !== SCHEMA_VERSION
    || !raw.sites || typeof raw.sites !== 'object' || !Array.isArray(raw.history) || !Array.isArray(raw.decisions)) {
    throw new SiteOwnershipError(409, '现场归属台账无法解析：保留原件等待核对', 'site.ledger-unreadable')
  }
  return { ...raw, revision: Number(raw.revision) || 0, requests: raw.requests && typeof raw.requests === 'object' ? raw.requests : {} }
}

export class SiteOwnershipStore {
  /** @param {{ stateDir: string, now?: () => string, isAlive?: (pid: number) => boolean, pid?: number, acquireTimeoutMs?: number }} [options] */
  constructor({ stateDir, now = () => new Date().toISOString(), isAlive = pidAlive, pid = process.pid, acquireTimeoutMs = 5000 } = /** @type {any} */ ({})) {
    this.stateDir = stateDir
    this.file = join(stateDir, 'sites.json')
    this.lock = join(stateDir, 'sites.lock')
    this.reclaimLock = join(stateDir, 'sites.reclaim.lock')
    this.now = now
    this.isAlive = isAlive
    this.pid = pid
    this.acquireTimeoutMs = acquireTimeoutMs
    this.queue = serial()
    this.state = emptyState()
    this.readProblem = ''
  }

  async load() {
    try {
      const raw = await readFile(this.file, 'utf8')
      this.state = normalizeState(JSON.parse(raw))
      this.readProblem = ''
    } catch (error) {
      if (error?.code === 'ENOENT') { this.state = emptyState(); this.readProblem = ''; return this.state }
      this.readProblem = error instanceof SiteOwnershipError ? error.message : '现场归属台账读取失败'
      throw error instanceof SiteOwnershipError ? error : new SiteOwnershipError(409, this.readProblem, 'site.ledger-unreadable')
    }
    return this.state
  }

  async ownerOfLock(lock) {
    try {
      const owner = JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8'))
      if (owner && typeof owner === 'object' && Number.isSafeInteger(owner.pid) && owner.pid > 0 && text(owner.token)) return owner
    } catch { /* unidentified lock is never stolen by age */ }
    return null
  }

  async reclaimDeadLock() {
    try { await mkdir(this.reclaimLock, { mode: 0o700 }) }
    catch (error) { if (error?.code === 'EEXIST') return; throw error }
    try {
      const owner = await this.ownerOfLock(this.lock)
      const age = await stat(this.lock).then(info => Date.now() - info.mtimeMs, () => 0)
      if (owner && !this.isAlive(owner.pid) && age > 10_000) await rm(this.lock, { recursive: true, force: true })
    } finally { await rm(this.reclaimLock, { recursive: true, force: true }).catch(() => {}) }
  }

  async acquireLock() {
    const started = Date.now()
    for (;;) {
      let acquired = false
      try { await mkdir(this.lock, { recursive: false, mode: 0o700 }); acquired = true }
      catch (error) { if (!error || error.code !== 'EEXIST') throw error }
      if (acquired) {
        const token = randomBytes(16).toString('hex')
        try { await writeFileDurable(join(this.lock, 'owner.json'), JSON.stringify({ pid: process.pid, token }), { flag: 'wx', mode: 0o600 }) }
        catch (error) { await rm(this.lock, { recursive: true, force: true }).catch(() => {}); throw error }
        return async () => {
          const owner = await this.ownerOfLock(this.lock)
          if (owner?.pid === process.pid && owner?.token === token) await rm(this.lock, { recursive: true, force: true }).catch(() => {})
        }
      }
      const age = await stat(this.lock).then(info => Date.now() - info.mtimeMs, () => 0)
      if (age > 10_000) await this.reclaimDeadLock()
      if (Date.now() - started > this.acquireTimeoutMs) {
        throw new SiteOwnershipError(409, '现场归属锁超时：台账正在写入或锁身份待核对', 'site.lock-timeout')
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, 10))
    }
  }

  async write(state) {
    const tmp = `${this.file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    await writeFileDurable(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    await renameDurable(tmp, this.file)
  }

  /** Cross-process serialized read-modify-write. `work(state)` mutates and returns `{result, changed}`. */
  mutate(work) {
    return this.queue(async () => {
      await mkdir(this.stateDir, { recursive: true, mode: 0o700 }).catch(error => {
        if (error?.code !== 'EEXIST') throw error
      })
      const release = await this.acquireLock()
      try {
        await this.load()
        const { result, changed } = await work(this.state)
        if (changed) {
          this.state.revision = (Number(this.state.revision) || 0) + 1
          await this.write(this.state)
        }
        return result
      } finally { await release() }
    })
  }

  /** Try to make the caller the single active owner of its site, or append it to the site FIFO queue. */
  async claim(input) {
    const payload = validateClaimInput(input)
    const key = siteKeyOf(payload.repo, payload.path)
    return this.mutate(state => {
      const at = this.now()
      for (const site of Object.values(state.sites)) {
        const found = site.claim?.claimId === payload.claimId ? site.claim
          : site.queue?.find(entry => entry.claimId === payload.claimId)
        if (!found) continue
        if (!sameIdentity(found, payload)) throw new SiteOwnershipError(409, `归属 ${payload.claimId} 已用于不同的工单/分支/基线`, 'site.claim-conflict')
        if (found.state === 'unknown') return { result: { outcome: 'unknown', claim: found, key: site.key, retained: true }, changed: false }
        if (found.state === 'queued') {
          const ahead = [...(site.claim ? [site.claim] : []), ...site.queue.filter(entry => entry.claimId !== found.claimId)]
          return { result: { outcome: 'queued', claim: found, key: site.key, position: site.queue.findIndex(entry => entry.claimId === found.claimId) + 1, ahead }, changed: false }
        }
        return { result: { outcome: 'replayed', claim: found, key: site.key }, changed: false }
      }
      const prior = state.history.find(entry => entry.claimId === payload.claimId)
      if (prior) {
        if (!sameIdentity(prior, payload)) throw new SiteOwnershipError(409, `归属 ${payload.claimId} 已用于不同的工单/分支/基线`, 'site.claim-conflict')
        return { result: { outcome: 'replayed', claim: prior, key: prior.key }, changed: false }
      }
      let site = state.sites[key]
      if (!site) {
        site = { key, repo: payload.repo, path: payload.path, mode: payload.mode, state: 'idle', claim: null, queue: [], retained: false, updatedAt: at }
        state.sites[key] = site
      }
      const claim = { ...payload, key, state: 'x', claimedAt: at, queuedAt: at }
      if (!site.claim && site.queue.length === 0) {
        claim.state = 'active'
        site.claim = claim
        site.mode = claim.mode
        site.state = 'active'
        site.updatedAt = at
        return { result: { outcome: 'claimed', claim, key, position: 0, ahead: [] }, changed: true }
      }
      if (site.claim?.state === 'active' && site.claim.ticketId === claim.ticketId && site.claim.instanceId === claim.instanceId && site.mode === 'readonly' && claim.mode === 'readonly') {
        // Readonly claims on distinct paths never reach the same site, so an exact duplicate path is still a conflict.
      }
      claim.state = 'queued'
      site.queue.push(claim)
      site.updatedAt = at
      const ahead = [...(site.claim ? [site.claim] : []), ...site.queue.slice(0, -1)]
      return { result: { outcome: 'queued', claim, key, position: site.queue.length, ahead }, changed: true }
    })
  }

  promoteHead(state, site, at, accept) {
    while (site.queue.length) {
      const next = site.queue.shift()
      let eligible = true
      if (typeof accept === 'function') {
        try { eligible = accept(next) !== false } catch { eligible = false }
      }
      if (!eligible) {
        state.history.push({ ...next, state: 'released', releasedAt: at, skipped: 'dispatch-ineligible' })
        site.updatedAt = at
        continue
      }
      next.state = 'active'
      next.promoted = true
      next.promotedAt = at
      site.claim = next
      site.mode = next.mode
      site.state = 'active'
      site.updatedAt = at
      return next
    }
    site.claim = null
    site.state = 'idle'
    site.updatedAt = at
    return null
  }

  /** A prepared worktree reported its actual base/branch; update only the live active claim, with valid fields.
   * @param {{ claimId?: string, baseSha?: string, branch?: string }} [input] */
  adoptPrepared({ claimId, baseSha, branch } = {}) {
    const id = text(claimId)
    return this.mutate(state => {
      const site = Object.values(state.sites).find(entry => entry.claim?.claimId === id)
      if (!site) throw new SiteOwnershipError(404, `未找到现场归属 ${id}`, 'site.claim-not-found')
      if (site.claim.state !== 'active') throw new SiteOwnershipError(409, '只有活动归属可以更新准备结果', 'site.not-active')
      const base = text(baseSha).toLowerCase()
      const nextBranch = text(branch)
      if (base && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(base)) throw new SiteOwnershipError(400, '基线提交不合法', 'site.claim-invalid')
      if (!base && !nextBranch) return { result: site.claim, changed: false }
      const changed = (base && base !== site.claim.baseSha) || (nextBranch && nextBranch !== site.claim.branch)
      if (base) site.claim.baseSha = base
      if (nextBranch) site.claim.branch = nextBranch
      site.updatedAt = this.now()
      return { result: site.claim, changed }
    })
  }

  /** Mark an active claim unknown (crash/uncertain exit): the site and its queue are retained pending reconciliation.
   * @param {{ claimId?: string, reason?: string }} [input] */
  markUnknown({ claimId, reason } = {}) {
    const id = text(claimId)
    return this.mutate(state => {
      const at = this.now()
      for (const site of Object.values(state.sites)) {
        if (site.claim?.claimId !== id) continue
        if (site.claim.state === 'unknown') return { result: site.claim, changed: false }
        if (site.claim.state !== 'active') throw new SiteOwnershipError(409, '只有活动归属可以转为未知占用', 'site.not-active')
        site.claim.state = 'unknown'
        site.claim.reason = text(reason) || '异常退出：无法确认持有者已结束，现场保留待核对'
        site.claim.unknownAt = at
        site.state = 'unknown'
        site.retained = true
        site.updatedAt = at
        return { result: site.claim, changed: true }
      }
      throw new SiteOwnershipError(404, `未找到现场归属 ${id}`, 'site.claim-not-found')
    })
  }

  /** Release an active claim (idempotent), cancel a queued one, and atomically promote the next waiting claim.
   * @param {{ claimId?: string, accept?: (claim: any) => boolean }} [input] */
  release({ claimId, accept } = {}) {
    const id = text(claimId)
    if (!id) return Promise.reject(new SiteOwnershipError(400, '缺少 claimId', 'site.claim-id-required'))
    return this.mutate(state => {
      const at = this.now()
      for (const site of Object.values(state.sites)) {
        if (site.claim?.claimId === id) {
          if (site.claim.state === 'unknown') throw new SiteOwnershipError(409, '现场占用未知，必须核对后才能释放', 'site.claim-unknown')
          const settled = { ...site.claim, state: 'released', releasedAt: at }
          state.history.push(settled)
          const promoted = this.promoteHead(state, site, at, accept)
          return { result: { released: true, claim: settled, promoted }, changed: true }
        }
        const index = site.queue.findIndex(entry => entry.claimId === id)
        if (index >= 0) {
          const [cancelled] = site.queue.splice(index, 1)
          const settled = { ...cancelled, state: 'released', releasedAt: at }
          state.history.push(settled)
          site.updatedAt = at
          return { result: { released: true, claim: settled, promoted: null }, changed: true }
        }
      }
      if (state.history.some(entry => entry.claimId === id)) return { result: { released: false, already: true, promoted: null }, changed: false }
      throw new SiteOwnershipError(404, `未找到现场归属 ${id}`, 'site.claim-not-found')
    })
  }

  /**
   * D-07: drop queued claims and release non-unknown claims belonging to the given Tickets (goal deletion cascade).
   * An unknown claim is never silently overwritten: the call rejects so deletion aborts and an operator reconciles first.
   * @param {string[]} ticketIds @param {{reason?: string}} [options]
   */
  releaseForTickets(ticketIds, { reason = 'goal-deleted' } = {}) {
    const wanted = new Set((Array.isArray(ticketIds) ? ticketIds : []).map(String).filter(Boolean))
    if (!wanted.size) return Promise.resolve({ released: [], queued: 0, changed: false, reason })
    return this.mutate(state => {
      const at = this.now()
      const released = []
      let queued = 0
      let changed = false
      for (const site of Object.values(state.sites ?? {})) {
        if (Array.isArray(site.queue) && site.queue.length) {
          const before = site.queue.length
          site.queue = site.queue.filter(entry => !wanted.has(String(entry?.ticketId ?? '')))
          if (site.queue.length !== before) { queued += before - site.queue.length; changed = true; site.updatedAt = at }
        }
        if (site.claim && wanted.has(String(site.claim.ticketId ?? ''))) {
          if (site.claim.state === 'unknown') {
            throw new SiteOwnershipError(409,
              `工单 ${site.claim.ticketId} 的现场占用未知，须先核对后才能删除目标`, 'site.claim-unknown')
          }
          const settled = { ...site.claim, state: 'released', releasedAt: at, releaseReason: reason }
          state.history.push(settled)
          released.push(settled.claimId)
          site.claim = null
          site.state = 'idle'
          site.updatedAt = at
          changed = true
        }
      }
      return { result: { released, queued, changed, reason }, changed }
    })
  }

  /**
   * Restart/crash recovery. `observe(claim)` may return 'not-started' (confirmed no worker started -> released),
   * 'finished' (confirmed ended -> consumed), 'running' (confirmed alive -> keep active), or anything else (-> unknown).
   * Unknown sites and the queue survive untouched; promotion is atomic and never duplicates a dispatch because the
   * promoted claim keeps its claimId/attemptId.
   * @param {{ observe?: (claim: any, site: any) => any, accept?: (claim: any) => boolean }} [options]
   */
  recover({ observe, accept } = {}) {
    return this.mutate(async state => {
      const at = this.now()
      const released = [], consumed = [], unknown = [], kept = [], promoted = []
      let changed = false
      const observer = typeof observe === 'function' ? observe : async () => 'unknown'
      for (const site of Object.values(state.sites)) {
        if (!site.claim) continue
        if (site.claim.state === 'unknown') {
          if (!unknown.includes(site.claim)) unknown.push(site.claim)
          continue
        }
        let verdict = 'unknown'
        try { verdict = await observer(site.claim, site) } catch { verdict = 'unknown' }
        if (verdict === 'running') { kept.push(site.claim); continue }
        if (!['not-started', 'finished'].includes(verdict)) {
          site.claim.state = 'unknown'
          site.claim.reason = site.claim.reason || '持有者状态无法确认：现场保留待核对'
          site.state = 'unknown'
          site.retained = true
          site.updatedAt = at
          unknown.push(site.claim)
          changed = true
          continue
        }
        if (verdict === 'not-started') {
          const settled = { ...site.claim, state: 'released', releasedAt: at, recovery: 'not-started' }
          state.history.push(settled)
          released.push(settled)
        } else {
          const settled = { ...site.claim, state: 'consumed', releasedAt: at, recovery: 'finished' }
          state.history.push(settled)
          consumed.push(settled)
        }
        const next = this.promoteHead(state, site, at, accept)
        if (next) promoted.push(next)
        changed = true
      }
      return { result: { released, consumed, unknown, kept, promoted }, changed }
    })
  }

  /**
   * Operator reconciliation of an unknown site. Requires expectedRevision and a non-empty reason; outcome is released
   * or consumed. Same requestId replays the immutable decision; a different payload is rejected.
   * @param {{ claimId?: string, outcome?: string, reason?: string, actor?: any, requestId?: string, expectedRevision?: any, expectedSnapshot?: any, accept?: (claim: any) => boolean }} [input]
   */
  reconcile({ claimId, outcome, reason, actor, requestId, expectedRevision, expectedSnapshot, accept } = {}) {
    const id = text(claimId)
    const reqKey = text(requestId)
    const textReason = text(reason)
    const actorValue = actor && typeof actor === 'object' ? { ...actor }
      : text(actor) ? { kind: 'operator', id: text(actor) } : { kind: 'local-operator', id: 'local-operator' }
    return this.mutate(state => {
      if (reqKey && state.requests[reqKey]) {
        const existing = state.decisions.find(decision => decision.requestId === reqKey)
        if (!existing || existing.claimId !== id || existing.outcome !== outcome || existing.reason !== textReason
          || JSON.stringify(existing.actor) !== JSON.stringify(actorValue)) {
          throw new SiteOwnershipError(409, `requestId ${reqKey} 已用于不同核对内容`, 'site.request-conflict')
        }
        return { result: { ...existing.result, promoted: null, replayed: true, decision: existing }, changed: false }
      }
      if (!id) throw new SiteOwnershipError(400, '缺少 claimId', 'site.claim-id-required')
      if (outcome !== 'released' && outcome !== 'consumed') {
        throw new SiteOwnershipError(400, '核对结论只能是 released 或 consumed', 'site.outcome-invalid')
      }
      if (!textReason) throw new SiteOwnershipError(400, '核对要写明依据', 'site.reason-required')
      if (textReason.length > 500) throw new SiteOwnershipError(400, '核对依据最多 500 个字符', 'site.reason-too-long')
      if (expectedRevision === undefined || expectedRevision === null || !Number.isFinite(Number(expectedRevision))
        || Number(expectedRevision) !== Number(state.revision)) {
        throw new SiteOwnershipError(409, '现场归属已变化：请刷新后重新核对', 'site.revision-conflict')
      }
      const site = Object.values(state.sites).find(entry => entry.claim?.claimId === id)
      if (!site) {
        const prior = state.history.find(entry => entry.claimId === id)
        if (prior) throw new SiteOwnershipError(409, '该归属已结束，不是待核对的未知占用', 'site.not-unknown')
        throw new SiteOwnershipError(404, `未找到现场归属 ${id}`, 'site.claim-not-found')
      }
      const claim = site.claim
      const expected = expectedSnapshot === undefined || expectedSnapshot === null ? null : snapshotOf(claim)
      if (expected && JSON.stringify(expectedSnapshot) !== JSON.stringify(expected)) {
        throw new SiteOwnershipError(409, '现场占用快照已变化：请刷新后重新核对', 'site.snapshot-conflict')
      }
      if (claim.state !== 'unknown') throw new SiteOwnershipError(409, '只有未知占用需要核对', 'site.not-unknown')
      const at = this.now()
      const decisionId = `site-reconcile-${reqKey ? randomBytes(6).toString('hex') : randomBytes(8).toString('hex')}`
      const settled = { ...claim, state: outcome, releasedAt: at, reconciledAt: at, reason: textReason, actor: actorValue, decisionRef: decisionId }
      state.history.push(settled)
      const next = this.promoteHead(state, site, at, accept)
      const result = { claim: settled, promoted: next, decisionRef: decisionId }
      const decision = { id: decisionId, kind: 'site-reconcile', requestId: reqKey || undefined, claimId: id,
        outcome, reason: textReason, actor: actorValue, at, revisionBefore: state.revision,
        snapshot: snapshotOf(claim), promotedClaimId: next?.claimId ?? null, result: { ...result, decision: undefined, replayed: false } }
      state.decisions.push(decision)
      if (reqKey) state.requests[reqKey] = decision.id
      return { result: { ...result, decision: { ...decision, result: undefined }, replayed: false }, changed: true }
    })
  }

  /** Read-only projection: every known site with its current claim, waiting queue, retention flag and audit. */
  view() {
    if (this.readProblem) {
      return { available: false, readProblem: this.readProblem,
        readProblemI18n: { code: 'site.ledger-unreadable' }, revision: 0, items: [], history: [], decisions: [] }
    }
    const items = Object.values(this.state.sites ?? {}).map(site => ({
      key: site.key, repo: site.repo, path: site.path, mode: site.mode, state: site.state,
      retained: site.retained === true, claim: site.claim ? { ...site.claim } : null,
      queue: Array.isArray(site.queue) ? site.queue.map(entry => ({ ...entry, position: site.queue.indexOf(entry) + 1 })) : [],
      updatedAt: site.updatedAt,
    }))
    return { available: true, revision: Number(this.state.revision) || 0, items,
      history: [...(this.state.history ?? [])], decisions: [...(this.state.decisions ?? [])] }
  }

  /** Roll an already-promoted active claim back to the head of its queue (dispatch paused/refused). Idempotent.
   * @param {{ claimId?: string, reason?: string }} [input] */
  remand({ claimId, reason } = {}) {
    const id = text(claimId)
    if (!id) return Promise.reject(new SiteOwnershipError(400, '缺少 claimId', 'site.claim-id-required'))
    return this.mutate(state => {
      const at = this.now()
      for (const site of Object.values(state.sites)) {
        if (site.claim?.claimId === id) {
          if (site.claim.state !== 'active') throw new SiteOwnershipError(409, '只有活动归属可以退回等待队列', 'site.not-active')
          const queued = { ...site.claim, state: 'queued' }
          delete queued.promoted
          delete queued.promotedAt
          if (text(reason)) queued.remandReason = text(reason)
          site.queue.unshift(queued)
          site.claim = null
          site.state = 'idle'
          site.updatedAt = at
          return { result: { remanded: true, claim: queued }, changed: true }
        }
        const queued = site.queue.find(entry => entry.claimId === id)
        if (queued) return { result: { remanded: false, already: true, claim: queued }, changed: false }
      }
      if (state.history.some(entry => entry.claimId === id)) return { result: { remanded: false, settled: true, already: true }, changed: false }
      throw new SiteOwnershipError(404, `未找到现场归属 ${id}`, 'site.claim-not-found')
    })
  }

  /** Promote idle sites' queue heads (e.g. after a paused/remanded promotion), filtering ineligible claims.
   * @param {{ accept?: (claim: any) => boolean }} [input] */
  promoteQueued({ accept } = {}) {
    return this.mutate(state => {
      const at = this.now()
      const promoted = []
      let changed = false
      for (const site of Object.values(state.sites)) {
        if (site.claim || site.state !== 'idle' || !Array.isArray(site.queue) || site.queue.length === 0) continue
        const next = this.promoteHead(state, site, at, accept)
        if (next) promoted.push(next)
        changed = true
      }
      return { result: { promoted }, changed }
    })
  }
}
