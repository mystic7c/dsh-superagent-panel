/**
 * Stale decisions: (1) pure version comparison helpers and invalidation fact builders shared by the goal/workflow
 * and coordination ledgers, and (2) the append-only stale archive (`stale-decisions.json`).
 *
 * The archive records late decisions/messages and rejected stale write requests with their original version,
 * arrival time and reason. It never authorizes a new version and never rewrites a current plan/candidate/AC state.
 * Same key + same payload is idempotent; same key + different payload is refused without overwriting the first row.
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { renameDurable, writeFileDurable } from './durable.js'
import { serial } from '../util.js'

export const STALE_ARCHIVE_FILE = 'stale-decisions.json'
export const STALE_ARCHIVE_VERSION = 1

/** @type {Map<string, StaleDecisionArchive>} one in-process archive per file so every store shares append order */
const archiveRegistry = new Map()

/** Stable digest of any JSON payload (keys sorted). */
export function staleDigest(value) {
  const seen = new WeakSet()
  const canonical = input => {
    if (input === null || typeof input !== 'object') return input
    if (seen.has(input)) return '[circular]'
    seen.add(input)
    if (Array.isArray(input)) return input.map(canonical)
    return Object.fromEntries(Object.keys(input).sort().map(key => [key, canonical(input[key])]))
  }
  return createHash('sha256').update(JSON.stringify(canonical(value ?? null))).digest('hex')
}

/** Human reason for a reason code; the client localizes by code where it has one and falls back to this text. */
export function staleReasonText(reasonCode) {
  switch (reasonCode) {
    case 'contract-revision-changed': return '契约修订已变化，旧版本的输入已失效'
    case 'candidate-changed': return '被测候选版本已变化，旧版本的输入已失效'
    case 'candidate-switched': return '候选已切换，旧回应不能授权新候选，请重新确认'
    case 'contract-changed': return '契约修订或目标版本已变化，旧输入已失效，请重新确认'
    case 'plan-superseded': return '计划修订已被替代，旧修订的输入已失效，请重新确认'
    case 'plan-revision-changed': return '计划修订已变化，旧回应不能授权新修订，请重新确认'
    case 'stale-revision': return '携带的计划修订已过期，迟到决定仅归档未生效'
    case 'stale-code': return '携带的计划稳定码已过期，迟到决定仅归档未生效'
    case 'stale-archive-conflict': return '同一归档键已用于不同内容，拒绝覆盖'
    default: return '旧版本输入已失效，仅归档未生效'
  }
}

/** Current contract version envelope of a workflow contract. */
export function versionOfContract(contract) {
  return { contractRevision: Number(contract?.revision ?? 0), target: String(contract?.target ?? '') }
}

/** Current plan version envelope of a coordination plan. */
export function versionOfPlan(plan, target = '') {
  return {
    planId: String(plan?.id ?? ''),
    planRevision: Number(plan?.revision ?? 0),
    ...(target ? { target: String(target) } : {}),
  }
}

/** Compact label used in keys and inbox summaries. */
export function versionLabel(version = {}) {
  const parts = []
  if (version.contractRevision !== undefined && version.contractRevision !== null) parts.push(`r${version.contractRevision}`)
  if (version.target !== undefined && version.target !== null) parts.push(String(version.target || '未确认'))
  if (version.planId) parts.push(String(version.planId))
  if (version.planRevision !== undefined && version.planRevision !== null) parts.push(`p${version.planRevision}`)
  return parts.length ? parts.join('@') : 'unknown'
}

/** Deterministic archive key: scope + goal + target + original version + input kind + requestId/messageId. */
export function staleArchiveKey({ scope, goalId, target, version, inputKind, requestId, messageId }) {
  const ref = String(requestId || messageId || '')
  return [String(scope ?? ''), String(goalId ?? ''), String(target ?? ''), versionLabel(version ?? {}),
    String(inputKind ?? ''), ref].join('|')
}

/** Normalize one archive row; deriving id/digest/key keeps callers from having to agree on them. */
export function staleEntryOf(input = {}) {
  const scope = String(input.scope ?? 'goal')
  const goalId = String(input.goalId ?? '')
  const target = input.target === undefined || input.target === null ? '' : String(input.target)
  const version = input.version && typeof input.version === 'object' ? { ...input.version } : {}
  const currentVersion = input.currentVersion && typeof input.currentVersion === 'object' ? { ...input.currentVersion } : {}
  const inputKind = String(input.inputKind ?? 'input')
  const requestId = input.requestId === undefined || input.requestId === null ? '' : String(input.requestId)
  const messageId = input.messageId === undefined || input.messageId === null ? '' : String(input.messageId)
  const key = String(input.key ?? staleArchiveKey({ scope, goalId, target, version, inputKind, requestId, messageId }))
  const payload = input.payload === undefined ? {} : input.payload
  const arrivedAt = String(input.arrivedAt ?? input.at ?? new Date().toISOString())
  const requestKey = String(input.requestKey ?? requestId)
  return {
    id: String(input.id ?? `SD-${staleDigest(key).slice(0, 16)}`),
    key, scope, goalId, target, version, currentVersion, inputKind,
    requestId, messageId,
    requestKey,
    action: String(input.action ?? ''),
    contentDigest: String(input.contentDigest ?? ''),
    payload, payloadDigest: staleDigest(payload),
    reasonCode: String(input.reasonCode ?? 'stale'),
    reason: String(input.reason ?? staleReasonText(input.reasonCode)),
    source: input.source ?? null,
    status: 'stale',
    arrivedAt,
  }
}

/** Append-only stale archive persisted beside the other ledgers. Never auto-truncates. */
export class StaleDecisionArchive {
  /** @param {{stateDir?: string, file?: string}} [options] */
  constructor({ stateDir, file } = {}) {
    const resolved = file ?? (stateDir ? join(stateDir, STALE_ARCHIVE_FILE) : '')
    this.stateDir = stateDir
    this.file = resolved
    this.state = undefined
    this.queue = serial()
    if (resolved) {
      const key = resolve(resolved)
      const shared = archiveRegistry.get(key)
      if (shared) return shared
      archiveRegistry.set(key, this)
    }
  }

  async load() {
    return this.queue(async () => {
      if (!this.state) await this._load()
      return this.state
    })
  }

  async _load() {
    if (!this.file) { this.state = { schemaVersion: STALE_ARCHIVE_VERSION, entries: [] }; return this.state }
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== STALE_ARCHIVE_VERSION
        || !Array.isArray(parsed.entries)) throw new Error('unexpected stale archive schema')
      this.state = parsed
    } catch (error) {
      if (error && typeof error.code === 'string' && error.code !== 'ENOENT') throw error
      this.state = { schemaVersion: STALE_ARCHIVE_VERSION, entries: [] }
    }
    return this.state
  }

  /**
   * Append one stale record. Returns `{ok:true, entry, replayed}` for a new row or an identical replay, and
   * `{ok:false, conflict:true, entry}` for the same key with different content (the first row is kept untouched).
   */
  async append(input = {}) {
    return this.queue(async () => {
      if (!this.state) await this._load()
      const entry = staleEntryOf(input)
      const existing = this.state.entries.find(row => row.key === entry.key)
      if (existing) {
        if (existing.payloadDigest === entry.payloadDigest) return { ok: true, replayed: true, conflict: false, entry: existing }
        return { ok: false, replayed: false, conflict: true, entry: existing }
      }
      this.state.entries.push(entry)
      await this._save()
      return { ok: true, replayed: false, conflict: false, entry }
    })
  }

  /** Rows matching the optional filter (scope, goalId, target, inputKind, requestId, messageId, status, versionKey). */
  async list(filter = {}) {
    await this.load()
    return this.state.entries.filter(entry => {
      for (const field of ['scope', 'goalId', 'target', 'inputKind', 'requestId', 'messageId', 'status',
        'requestKey', 'action', 'contentDigest', 'reasonCode']) {
        if (filter[field] !== undefined && String(entry[field] ?? '') !== String(filter[field])) return false
      }
      if (filter.versionKey !== undefined && versionLabel(entry.version) !== String(filter.versionKey)) return false
      if (filter.planId !== undefined && String(entry.version?.planId ?? '') !== String(filter.planId)) return false
      if (filter.planRevision !== undefined && Number(entry.version?.planRevision) !== Number(filter.planRevision)) return false
      if (filter.contractRevision !== undefined && Number(entry.version?.contractRevision) !== Number(filter.contractRevision)) return false
      return true
    }).map(entry => ({ ...entry }))
  }

  async _save() {
    if (!this.file) return
    const dir = this.stateDir ?? join(this.file, '..')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.tmp`
    try {
      await writeFileDurable(tmp, `${JSON.stringify(this.state, undefined, 2)}\n`, { mode: 0o600 })
      await renameDurable(tmp, this.file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }
}

/**
 * One invalidation fact per (scope, goal, old version, new version, input kind, input id). The key is the
 * dedupe/merge key shared by the ledger projection, coordination events and inbox todos.
 */
export function invalidationFactKey({ scope, goalId, from, to, inputKind, inputId }) {
  return [String(scope), String(goalId), versionLabel(from ?? {}), versionLabel(to ?? {}),
    String(inputKind), String(inputId)].join(':')
}

export function invalidationFacts({ scope, goalId, collaborationId = '', from, to, reasonCode, reason, at, inputs = [] }) {
  const arrivedAt = at ?? new Date().toISOString()
  const text = reason ?? staleReasonText(reasonCode)
  return inputs.map(input => {
    const inputKind = String(input.inputKind ?? 'input')
    const inputId = String(input.inputId ?? input.id ?? goalId)
    const base = { scope, goalId, ...(collaborationId ? { collaborationId } : {}), from: { ...from }, to: { ...to },
      inputKind, inputId, ...(input.taskId ? { taskId: String(input.taskId) } : {}),
      ...(input.instanceId ? { instanceId: String(input.instanceId) } : {}),
      ...(input.ticketId ? { ticketId: String(input.ticketId) } : {}),
      reasonCode: String(reasonCode ?? 'stale'), reason: text, at: arrivedAt }
    const dedupeKey = invalidationFactKey(base)
    return { id: `inv-${staleDigest(dedupeKey).slice(0, 16)}`, dedupeKey, ...base }
  })
}

/** Append new facts once, preserving earlier rows and their order. */
export function mergeInvalidations(existing, incoming) {
  const list = Array.isArray(existing) ? existing.slice() : []
  const seen = new Set(list.map(item => item?.dedupeKey).filter(Boolean))
  for (const fact of Array.isArray(incoming) ? incoming : []) {
    if (!fact?.dedupeKey || seen.has(fact.dedupeKey)) continue
    seen.add(fact.dedupeKey)
    list.push(fact)
  }
  return list
}
