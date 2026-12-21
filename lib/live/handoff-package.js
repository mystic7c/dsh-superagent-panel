// @ts-nocheck
/**
 * 持久交接包（UC-HANDOFF-PACKAGE）：不可变快照、canonical SHA-256 摘要、幂等追加存储、字段级新鲜度校验与缺口标注。
 * 交接包只引用权威来源（goal/workflow/coordination/roles/operations），承接预算时只保留原 reservation id/state。
 */
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { serial } from '../util.js'
import { renameDurable, writeFileDurable } from './durable.js'
import { canonicalJson } from './workflow-store.js'

export const HANDOFF_SCHEMA_VERSION = 1
export const HANDOFF_DIR_NAME = 'handoff-packages'
export const RECEIPTS_FILE_NAME = 'handoff-package-receipts.json'
export const HANDOFF_REQUIRED_FIELDS = Object.freeze([
  'schemaVersion', 'packageId', 'packageVersion', 'goalId', 'collaborationId', 'roleId', 'roleVersion',
  'fromInstanceId', 'toInstanceId', 'ticketIds', 'runIds', 'planId', 'planRevision',
  'contractRevision', 'target', 'specDigest', 'candidateCommit', 'candidateTree', 'snapshotAt',
  'sourceVersions', 'completedFindings', 'decisions', 'openItems', 'evidenceRefs', 'budget', 'context', 'digest',
])

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0
const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const sha256 = text => createHash('sha256').update(text).digest('hex')

export function handoffError(status, message, i18n) {
  const error = /** @type {any} */ (new Error(message))
  error.httpStatus = status
  if (i18n?.code) error.i18n = i18n
  return error
}

/** 计算交接包摘要：去掉 digest/gaps 后按 canonical JSON 求 SHA-256。 */
export function handoffDigest(pkg) {
  // JSON 归一化：持久化与内存克隆都会丢弃 undefined 字段，摘要必须先保持一致口径。
  const body = JSON.parse(JSON.stringify(pkg ?? {}))
  delete body.digest
  delete body.gaps
  return sha256(canonicalJson(body))
}

/** 幂等内容指纹：忽略存储与装载产生的易变字段。 */
export function handoffContentDigest(pkg) {
  const body = JSON.parse(JSON.stringify(pkg ?? {}))
  for (const key of ['digest', 'gaps', 'packageId', 'packageVersion', 'snapshotAt', 'idempotencyKey']) delete body[key]
  return sha256(canonicalJson(body))
}

export function validateHandoffPackage(pkg) {
  const errors = /** @type {{field:string, code:string, detail?:string}[]} */ ([])
  const missing = []
  if (!isObject(pkg)) return { ok: false, errors: [{ field: 'package', code: 'not-object' }], missing: ['package'] }
  for (const field of HANDOFF_REQUIRED_FIELDS) {
    if (pkg[field] === undefined || pkg[field] === null && !['collaborationId', 'planId', 'planRevision', 'contractRevision',
      'target', 'specDigest', 'candidateCommit', 'candidateTree', 'idempotencyKey', 'reason', 'source'].includes(field)) {
      missing.push(field)
      errors.push({ field, code: 'missing-field' })
    }
  }
  const fail = (field, code = 'invalid-field') => errors.push({ field, code })
  if (pkg.schemaVersion !== HANDOFF_SCHEMA_VERSION) fail('schemaVersion', 'unknown-schema')
  if (!nonEmpty(pkg.packageId)) fail('packageId')
  if (!Number.isInteger(pkg.packageVersion) || pkg.packageVersion < 1) fail('packageVersion')
  for (const field of ['goalId', 'roleId', 'fromInstanceId', 'toInstanceId']) if (!nonEmpty(pkg[field])) fail(field)
  if (!Number.isFinite(Number(pkg.roleVersion)) || Number(pkg.roleVersion) < 1) fail('roleVersion')
  if (pkg.collaborationId !== null && pkg.collaborationId !== undefined && typeof pkg.collaborationId !== 'string') fail('collaborationId')
  for (const field of ['ticketIds', 'runIds', 'completedFindings', 'decisions', 'openItems', 'evidenceRefs']) {
    if (pkg[field] !== undefined && (!Array.isArray(pkg[field]) || pkg[field].some(item => typeof item !== 'string' && !isObject(item)))) fail(field)
  }
  if (pkg.ticketIds !== undefined && pkg.ticketIds.some(item => typeof item !== 'string')) fail('ticketIds')
  if (pkg.runIds !== undefined && pkg.runIds.some(item => typeof item !== 'string')) fail('runIds')
  for (const field of ['planId', 'target', 'specDigest', 'candidateCommit', 'candidateTree']) {
    if (pkg[field] !== null && pkg[field] !== undefined && typeof pkg[field] !== 'string') fail(field)
  }
  for (const field of ['planRevision', 'contractRevision']) {
    if (pkg[field] !== null && pkg[field] !== undefined && (!Number.isInteger(pkg[field]) || pkg[field] < 0)) fail(field)
  }
  if (!nonEmpty(pkg.snapshotAt) || !Number.isFinite(Date.parse(pkg.snapshotAt))) fail('snapshotAt')
  if (!isObject(pkg.sourceVersions)) fail('sourceVersions')
  if (!isObject(pkg.budget)) fail('budget')
  else {
    if (!Array.isArray(pkg.budget.reservations)) fail('budget.reservations')
    else {
      const ids = new Set()
      for (const entry of pkg.budget.reservations) {
        if (!isObject(entry) || !nonEmpty(entry.id) || !nonEmpty(entry.kind) || typeof entry.state !== 'string') { fail('budget.reservations'); break }
        if (ids.has(entry.id)) { fail('budget.reservations'); break }
        ids.add(entry.id)
      }
    }
    if (!isObject(pkg.budget.counts)) fail('budget.counts')
  }
  if (!isObject(pkg.context)) fail('context')
  if (!nonEmpty(pkg.digest) || !/^[0-9a-f]{64}$/.test(pkg.digest)) fail('digest')
  const validShape = errors.length === 0
  if (validShape && pkg.digest !== handoffDigest(pkg)) fail('digest', 'digest-mismatch')
  return { ok: errors.length === 0, errors, missing }
}

export function verifyHandoffPackage(pkg) {
  const result = validateHandoffPackage(pkg)
  if (!result.ok) {
    const first = result.errors[0]
    const code = first.code === 'missing-field' ? 'handoff.missing-field'
      : first.code === 'digest-mismatch' ? 'handoff.digest-mismatch'
        : first.code === 'unknown-schema' ? 'handoff.unknown-schema' : 'handoff.invalid-field'
    const status = code === 'handoff.digest-mismatch' ? 409 : 400
    throw handoffError(status, `交接包校验失败：${first.field} (${code})`,
      { code, values: { field: first.field, errors: result.errors.map(item => item.field) } })
  }
  return { ok: true }
}

/** 规范化并构建带摘要的交接包（不写存储）。 */
export function buildHandoffPackage(input = {}) {
  if (!isObject(input)) throw handoffError(400, '交接包内容不合法', { code: 'handoff.invalid-field', values: { field: 'package', errors: ['package'] } })
  const at = new Date().toISOString()
  const raw = { ...input }
  const body = {
    ...raw,
    schemaVersion: raw.schemaVersion ?? HANDOFF_SCHEMA_VERSION,
    packageVersion: raw.packageVersion ?? 1,
    idempotencyKey: raw.idempotencyKey ?? null,
    reason: raw.reason ?? raw.payload?.reason ?? null,
    source: raw.source ?? 'handoff',
    goalId: raw.goalId ?? null,
    collaborationId: raw.collaborationId ?? null,
    roleId: raw.roleId ?? null,
    roleVersion: raw.roleVersion ?? null,
    fromInstanceId: raw.fromInstanceId ?? null,
    toInstanceId: raw.toInstanceId ?? null,
    ticketIds: Array.isArray(raw.ticketIds) ? [...new Set(raw.ticketIds.map(String))] : [],
    runIds: Array.isArray(raw.runIds) ? [...new Set(raw.runIds.map(String))] : [],
    planId: raw.planId ?? null,
    planRevision: raw.planRevision ?? null,
    contractRevision: raw.contractRevision ?? null,
    target: raw.target ?? null,
    specDigest: raw.specDigest ?? null,
    candidateCommit: raw.candidateCommit ?? null,
    candidateTree: raw.candidateTree ?? null,
    snapshotAt: raw.snapshotAt ?? at,
    sourceVersions: isObject(raw.sourceVersions) ? { ...raw.sourceVersions } : {},
    completedFindings: Array.isArray(raw.completedFindings) ? raw.completedFindings : [],
    decisions: Array.isArray(raw.decisions) ? raw.decisions : [],
    openItems: Array.isArray(raw.openItems) ? raw.openItems : [],
    evidenceRefs: Array.isArray(raw.evidenceRefs) ? raw.evidenceRefs : [],
    budget: isObject(raw.budget) ? raw.budget : { reservations: [], counts: {}, limits: {}, accountingHolds: [] },
    context: isObject(raw.context) ? raw.context : {},
    toOwnershipEpoch: Number.isInteger(raw.toOwnershipEpoch) ? raw.toOwnershipEpoch : 0,
  }
  // Sanitize new snapshots from both instance replacement and coordinator handoff.
  // Never rewrite historical packages during verification.
  if (isObject(body.context.bridge)) {
    const bridge = { ...body.context.bridge }
    delete bridge.budget
    body.context = { ...body.context, bridge }
  }
  for (const field of ['budget', 'instanceBudget']) {
    const snapshot = body[field]
    if (!isObject(snapshot?.limits)) continue
    const limits = { ...snapshot.limits }
    delete limits.tokens
    body[field] = { ...snapshot, limits }
  }
  body.packageId = nonEmpty(raw.packageId) ? raw.packageId.trim() : null
  const provisional = { ...body, packageId: body.packageId ?? 'pending', digest: '0'.repeat(64) }
  provisional.packageId = body.packageId ?? `HP-${sha256(canonicalJson(body)).slice(0, 16)}`
  delete provisional.digest
  const pkg = { ...provisional, digest: handoffDigest(provisional) }
  const check = validateHandoffPackage(pkg)
  if (!check.ok) {
    const first = check.errors[0]
    throw handoffError(first.code === 'missing-field' ? 409 : 400,
      first.code === 'missing-field' ? `交接包缺少字段：${first.field}` : `交接包字段不合法：${first.field}`,
      { code: first.code === 'missing-field' ? 'handoff.missing-field' : 'handoff.invalid-field',
        values: { field: first.field, errors: check.errors.map(item => item.field) } })
  }
  return pkg
}

/** 实时来源新鲜度核对：字段级返回过期项，证据不可读不属于过期。 */
export function checkHandoffFreshness(pkg, live = {}) {
  const staleFields = []
  const values = {}
  const compare = (field, pkgValue, liveValue) => {
    if (liveValue === undefined) return
    const left = pkgValue === undefined ? null : pkgValue
    const right = liveValue === undefined ? null : liveValue
    if (String(left ?? '') !== String(right ?? '')) {
      staleFields.push(field)
      values[field] = { expected: left, actual: right }
    }
  }
  const source = isObject(live) ? live : {}
  for (const field of ['contractRevision', 'target', 'specDigest', 'planId', 'planRevision', 'candidateCommit', 'candidateTree', 'goalId', 'roleId', 'roleVersion']) {
    if (field in source) compare(field, pkg[field], source[field])
  }
  if (typeof source.instanceStatus === 'string' && ['exited', 'needs-reassignment'].includes(source.instanceStatus)) {
    staleFields.push('instanceStatus')
    values.instanceStatus = { expected: 'active', actual: source.instanceStatus }
  }
  if (source.instanceWriteRevokedAt && !staleFields.includes('instanceStatus')) {
    staleFields.push('instanceStatus')
    values.instanceStatus = { expected: 'active', actual: 'write-revoked' }
  }
  if (source.instanceEpoch !== undefined && source.instanceEpoch !== null) {
    const expectedEpoch = Number(pkg.toOwnershipEpoch ?? 0)
    const actualEpoch = Number(source.instanceEpoch)
    if (source.ownershipAtLeast === true ? actualEpoch < expectedEpoch : actualEpoch !== expectedEpoch) {
      staleFields.push('ownershipEpoch')
      values.ownershipEpoch = { expected: expectedEpoch, actual: actualEpoch }
    }
  }
  if (Array.isArray(source.reservations)) {
    // Late usage updates do not change which execution owns a reservation.
    const identities = rows => JSON.stringify(rows.map(entry => JSON.stringify([entry.id, entry.kind, entry.state])).sort())
    const expected = identities(pkg.budget?.reservations ?? [])
    const actual = identities(source.reservations)
    if (expected !== actual) {
      staleFields.push('budget')
      values.budget = { expected: pkg.budget?.reservations ?? [], actual: source.reservations }
    }
  }
  if (Array.isArray(source.staleFields) && source.staleFields.length) {
    for (const field of source.staleFields) if (!staleFields.includes(field)) {
      staleFields.push(field)
      values[field] = values[field] ?? { expected: pkg[field] ?? null, actual: null }
    }
  }
  return { ok: staleFields.length === 0, staleFields, values }
}

/** 推导无法核对的缺口：缺失/不可读证据、台账不可读或引用丢失；不静默丢弃。 */
export function handoffGaps(pkg, sources = {}) {
  const gaps = []
  const evidenceCheck = typeof sources?.evidenceCheck === 'function' ? sources.evidenceCheck : null
  for (const entry of pkg.evidenceRefs ?? []) {
    const ref = typeof entry === 'string' ? entry : String(entry?.ref ?? '')
    if (!ref) { gaps.push({ kind: 'evidence', item: '(empty ref)', ref: '', reason: 'evidence.unbound' }); continue }
    if (isObject(entry) && entry.verifiable === false) {
      gaps.push({ kind: 'evidence', item: ref, ref, reason: entry.reason ?? 'evidence.unverifiable' })
      continue
    }
    if (!evidenceCheck) continue
    let result
    try { result = evidenceCheck(ref, entry) } catch { result = { ok: false, reasonCode: 'evidence.unreadable' } }
    if (!result?.ok) gaps.push({ kind: 'evidence', item: ref, ref, reason: result?.reasonCode || 'evidence.unverifiable' })
  }
  if (sources?.ledgerReadable === false) gaps.push({ kind: 'ledger', item: 'workflow ledger', reason: sources.ledgerReason ?? 'ledger.unreadable' })
  if (sources?.coordinationReadable === false) gaps.push({ kind: 'ledger', item: 'coordination ledger', reason: 'coordination.unreadable' })
  if (sources?.rolesReadable === false) gaps.push({ kind: 'ledger', item: 'roles ledger', reason: 'roles.unreadable' })
  for (const entry of [...(pkg.decisions ?? []), ...(pkg.openItems ?? [])]) {
    if (isObject(entry) && entry.verifiable === false) {
      gaps.push({ kind: entry.kind ?? 'record', item: String(entry.title ?? entry.id ?? entry.recordId ?? 'record'), reason: entry.reason ?? 'record.unverifiable' })
    }
  }
  if (sources?.missingRefs?.length) {
    for (const ref of sources.missingRefs) gaps.push({ kind: 'reference', item: String(ref), reason: 'reference.missing' })
  }
  const seen = new Set()
  return gaps.filter(gap => {
    const key = `${gap.kind}:${gap.ref ?? gap.item}:${gap.reason}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** append-only 交接包存储：<stateDir>/handoff-packages/<id>.json，写入后不覆盖旧记录。 */
export class HandoffPackageStore {
  /** @param {{stateDir: string}} input */
  constructor({ stateDir }) {
    if (typeof stateDir !== 'string' || !stateDir.trim()) throw new Error('HandoffPackageStore requires a stateDir')
    this.stateDir = stateDir
    this.dir = join(stateDir, HANDOFF_DIR_NAME)
    this.receiptsFile = join(stateDir, RECEIPTS_FILE_NAME)
    this.packages = new Map()
    this.receipts = new Map()
    this.loaded = false
    this.queue = serial()
  }

  ensureLoaded() {
    if (!this.loaded) throw new Error('handoff package store is not loaded')
  }

  async load() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const packages = new Map()
    let entries = []
    try { entries = await readdir(this.dir) } catch { entries = [] }
    for (const name of entries.filter(name => name.endsWith('.json')).sort()) {
      try {
        const parsed = JSON.parse(await readFile(join(this.dir, name), 'utf8'))
        if (isObject(parsed) && nonEmpty(parsed.packageId)) packages.set(parsed.packageId, parsed)
      } catch { /* 损坏记录留给显式校验报告；不静默重写 */ }
    }
    this.packages = packages
    try {
      const parsed = JSON.parse(await readFile(this.receiptsFile, 'utf8'))
      this.receipts = new Map(Array.isArray(parsed?.receipts) ? parsed.receipts.map(entry => [`${entry.packageId}:${entry.instanceId}`, entry]) : [])
    } catch { this.receipts = new Map() }
    this.loaded = true
    return { count: this.packages.size }
  }

  get(packageId) {
    this.ensureLoaded()
    const pkg = this.packages.get(String(packageId ?? ''))
    return pkg ? clone(pkg) : null
  }

  list({ instanceId, goalId } = {}) {
    this.ensureLoaded()
    return [...this.packages.values()].filter(pkg => (!instanceId || pkg.toInstanceId === instanceId || pkg.fromInstanceId === instanceId)
      && (!goalId || pkg.goalId === goalId)).sort((left, right) => left.packageVersion - right.packageVersion).map(clone)
  }

  /** 追加一个不可变交接包；同幂等键同内容返回原包，异内容 409 冲突。 */
  async append(input = {}) {
    this.ensureLoaded()
    return this.queue(async () => {
      const idempotencyKey = nonEmpty(input.idempotencyKey) ? input.idempotencyKey.trim()
        : nonEmpty(input.requestId) ? `${input.fromInstanceId ?? 'handoff'}:${input.requestId.trim()}` : null
      if (idempotencyKey) {
        const existing = [...this.packages.values()].find(pkg => pkg.idempotencyKey === idempotencyKey)
        if (existing) {
          const incoming = buildHandoffPackage({ ...input, idempotencyKey })
          if (handoffContentDigest(incoming) !== handoffContentDigest(existing)) {
            throw handoffError(409, `幂等键 ${idempotencyKey} 已用于不同内容的交接包`,
              { code: 'handoff.idempotency-conflict', values: { key: idempotencyKey, packageId: existing.packageId } })
          }
          return { ...clone(existing), duplicate: true }
        }
      }
      const maxVersion = [...this.packages.values()].reduce((max, pkg) => Math.max(max, Number(pkg.packageVersion) || 0), 0)
      let seq = maxVersion + 1
      let packageId = `HP-${String(seq).padStart(6, '0')}`
      while (this.packages.has(packageId)) { seq += 1; packageId = `HP-${String(seq).padStart(6, '0')}` }
      const built = buildHandoffPackage({ ...input, packageId, packageVersion: seq, idempotencyKey })
      verifyHandoffPackage(built)
      const tmp = join(this.dir, `.${packageId}-${process.pid}-${Date.now()}.tmp`)
      try {
        await writeFileDurable(tmp, `${JSON.stringify(built, undefined, 2)}\n`, { mode: 0o600 })
        await renameDurable(tmp, join(this.dir, `${packageId}.json`))
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {})
        throw error
      }
      this.packages.set(packageId, built)
      return clone(built)
    })
  }

  getReceipt(packageId, instanceId) {
    this.ensureLoaded()
    const entry = this.receipts.get(`${packageId}:${instanceId}`)
    return entry ? clone(entry) : null
  }

  async recordReceipt(packageId, instanceId, { digest, ownershipEpoch } = {}) {
    this.ensureLoaded()
    return this.queue(async () => {
      const key = `${packageId}:${instanceId}`
      const existing = this.receipts.get(key)
      if (existing) {
        if (digest && existing.digest !== digest) throw handoffError(409, '交接包回执摘要不一致', { code: 'handoff.digest-mismatch', values: { field: 'digest' } })
        return { receipt: clone(existing), duplicate: true }
      }
      const receipt = {
        packageId, instanceId, digest: digest ?? null,
        ownershipEpoch: Number.isInteger(ownershipEpoch) ? ownershipEpoch : 0,
        loadedAt: new Date().toISOString(),
      }
      this.receipts.set(key, receipt)
      const tmp = join(this.stateDir, `.handoff-receipts-${process.pid}-${Date.now()}.tmp`)
      try {
        await writeFileDurable(tmp, `${JSON.stringify({ schemaVersion: 1, receipts: [...this.receipts.values()] }, undefined, 2)}\n`, { mode: 0o600 })
        await renameDurable(tmp, this.receiptsFile)
      } catch (error) {
        this.receipts.delete(key)
        await rm(tmp, { force: true }).catch(() => {})
        throw error
      }
      return { receipt: clone(receipt), duplicate: false }
    })
  }

  /** 删除随失败交易回滚的未提交加载回执；摘要不符或不存在时不动。 */
  async removeReceipt(packageId, instanceId, { digest } = {}) {
    this.ensureLoaded()
    return this.queue(async () => {
      const key = `${packageId}:${instanceId}`
      const existing = this.receipts.get(key)
      if (!existing) return false
      if (digest && existing.digest !== digest) return false
      this.receipts.delete(key)
      const tmp = join(this.stateDir, `.handoff-receipts-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`)
      try {
        await writeFileDurable(tmp, `${JSON.stringify({ schemaVersion: 1, receipts: [...this.receipts.values()] }, undefined, 2)}\n`, { mode: 0o600 })
        await renameDurable(tmp, this.receiptsFile)
      } catch (error) {
        this.receipts.set(key, existing)
        await rm(tmp, { force: true }).catch(() => {})
        throw error
      }
      return true
    })
  }

  /** 回滚未提交的交接包（仅限无回执的新记录；已加载/已回执的记录永不删除）。 */
  async discard(packageId) {
    this.ensureLoaded()
    return this.queue(async () => {
      const id = String(packageId ?? '')
      if (!this.packages.has(id)) return false
      if ([...this.receipts.values()].some(entry => entry.packageId === id)) return false
      await rm(join(this.dir, `${id}.json`), { force: true })
      this.packages.delete(id)
      return true
    })
  }
}
