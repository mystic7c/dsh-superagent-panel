/**
 * Immutable workflow ledger records inside the kernel-owned legacy runtime working copy:
 * `workflow/<goalId>/records/<id>.json` plus the matching `recordRefs` index entry on `state.json`.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { commandFailure } from './request.js'
import { renameDurable, writeFileDurable } from '../live/durable.js'
import { recordDigest } from '../live/workflow-store.js'

const ID_PATTERN = /^[A-Za-z0-9._-]{1,80}$/
const KIND_PATTERN = /^[a-z][a-z0-9-]{1,40}$/
const RECORD_DIGEST_PATTERN = /^[0-9a-f]{64}$/
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function legacyHashOf(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex')
}

/** Whether an existing `recordRefs` entry carries the complete fixed metadata of its original record. */
export function legacyRecordRefMatches(ref, record) {
  return isObject(ref) && isObject(record) && ref.id === record.id && ref.kind === record.kind
    && typeof ref.at === 'string' && ref.at === record.at
    && typeof ref.digest === 'string' && ref.digest === recordDigest(record)
}

/**
 * Validate the explicit batch metadata of one `requestId`, if the ledger recorded it. Malformed or duplicate metadata
 * throws instead of silently dropping members.
 * @param {any} ledger
 * @param {string} requestId
 */
export function legacyRecordBatchOf(ledger, requestId) {
  const batches = ledger?.recordBatches
  if (batches === undefined || batches === null) return null
  if (!Array.isArray(batches) || batches.some(entry => !isObject(entry))) {
    throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', '验证记录批次元数据损坏：待核对', 409)
  }
  const matches = batches.filter(entry => entry.requestId === requestId)
  if (!matches.length) return null
  if (matches.length > 1) {
    throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `请求 ${requestId} 的验证批次元数据重复：待核对`, 409)
  }
  const batch = matches[0]
  const members = batch.members
  if (!Number.isInteger(batch.count) || batch.count < 1 || !Array.isArray(members)
    || members.length !== batch.count) {
    throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `请求 ${requestId} 的验证批次元数据不完整：待核对`, 409)
  }
  const seen = new Set()
  const normalized = []
  for (const [position, member] of members.entries()) {
    if (!isObject(member) || member.index !== position || typeof member.id !== 'string'
      || !ID_PATTERN.test(member.id) || typeof member.digest !== 'string'
      || !RECORD_DIGEST_PATTERN.test(member.digest) || seen.has(member.id)) {
      throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `请求 ${requestId} 的验证批次元数据不合法：待核对`, 409)
    }
    const hasOrigin = Object.hasOwn(member, 'originRequestId') || Object.hasOwn(member, 'originRequestIndex')
    if (hasOrigin) {
      const originId = member.originRequestId
      const originIndex = member.originRequestIndex
      if (!(originId === null || (typeof originId === 'string' && originId.length <= 160))
        || !(originIndex === null || (Number.isInteger(originIndex) && originIndex >= 0))) {
        throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `请求 ${requestId} 的验证批次元数据不合法：待核对`, 409)
      }
    }
    seen.add(member.id)
    normalized.push({
      index: member.index, id: member.id, digest: member.digest,
      // A reused same-id original keeps its own request tag; normal request-owned members omit the origin fields so
      // their persisted shape stays {index,id,digest}.
      ...(hasOrigin ? {
        originRequestId: member.originRequestId ?? null,
        originRequestIndex: member.originRequestIndex ?? null,
        hasOrigin: true,
      } : {}),
    })
  }
  return { requestId, count: batch.count, members: normalized }
}

/** Build the deterministic batch metadata entry for an ordered list of stored originals. */
export function legacyRecordBatchEntry(requestId, records) {
  return {
    requestId,
    count: records.length,
    members: records.map((record, index) => {
      const member = { index, id: record.id, digest: recordDigest(record) }
      const actualRequestId = typeof record.requestId === 'string' ? record.requestId : null
      const actualRequestIndex = Number.isInteger(record.requestIndex) ? record.requestIndex : null
      if (actualRequestId !== requestId || actualRequestIndex !== index) {
        member.originRequestId = actualRequestId
        member.originRequestIndex = actualRequestIndex
      }
      return member
    }),
  }
}

/** Insert or replace the explicit batch metadata of one `requestId` on the ledger. */
export function indexLegacyRecordBatch(ledger, requestId, records) {
  if (!requestId) return
  const next = legacyRecordBatchEntry(requestId, records)
  const batches = Array.isArray(ledger.recordBatches) ? ledger.recordBatches : []
  const index = batches.findIndex(entry => isObject(entry) && entry.requestId === requestId)
  if (index < 0) ledger.recordBatches = [...batches, next]
  else ledger.recordBatches = batches.map((entry, position) => (position === index ? next : entry))
}

function recordsDir(stateRoot, goalId) {
  return join(stateRoot, 'workflow', goalId, 'records')
}

function indexRecord(ledger, record) {
  const refs = Array.isArray(ledger.recordRefs) ? ledger.recordRefs : (ledger.recordRefs = [])
  const next = {
    id: record.id, kind: record.kind, at: record.at, digest: recordDigest(record),
    ...(record.decision ? { decision: record.decision } : {}),
    ...(record.actor ? { actor: record.actor } : {}),
    ...(record.target ? { target: record.target } : {}),
  }
  const index = refs.findIndex(ref => ref?.id === record.id)
  if (index < 0) refs.push(next)
  else refs[index] = { ...refs[index], ...next }
}

function isRecordShape(record, id) {
  return Boolean(record) && typeof record === 'object' && !Array.isArray(record)
    && record.id === id && typeof record.kind === 'string' && KIND_PATTERN.test(record.kind)
    && typeof record.at === 'string' && Boolean(record.at.trim())
}

/**
 * Read one ledger record from the runtime working copy. Missing files return `undefined`; malformed or mismatched
 * files throw `KERNEL_LEGACY_RECORD_CORRUPT` instead of looking like absent records.
 * @param {{ stateRoot?: string, goalId?: string, id?: string }} [input]
 */
export async function readLegacyRecord(input = {}) {
  const { stateRoot = '', goalId = '', id = '' } = input
  if (!ID_PATTERN.test(String(id))) {
    throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `验证记录 id 不合法：${String(id)}`, 409)
  }
  let text
  try { text = await readFile(join(recordsDir(stateRoot, goalId), `${id}.json`), 'utf8') }
  catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `验证记录不可读：${id}`, 409)
  }
  let record
  try { record = JSON.parse(text) }
  catch { throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `验证记录无法解析：${id}`, 409) }
  if (!isRecordShape(record, id)) {
    throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `验证记录格式不符：${id}`, 409)
  }
  return record
}

/**
 * Scan the immutable records of one workflow ledger and reconcile the directory with `recordRefs`. Indexed originals
 * must exist and match their fixed kind/digest; unparseable files and unindexed evidence files are reported instead of
 * silently hidden. Orphan decision files are listed so an explicit replay can reuse them, never auto-indexed.
 * @param {{ stateRoot?: string, goalId?: string, ledger?: any }} [input]
 */
export async function listLegacyRecords(input = {}) {
  const { stateRoot = '', goalId = '', ledger } = input
  const dir = recordsDir(stateRoot, goalId)
  const refs = Array.isArray(ledger?.recordRefs) ? ledger.recordRefs : []
  const unreadable = new Set()
  const orphan = new Set()
  const refById = new Map()
  for (const ref of refs) {
    const id = typeof ref?.id === 'string' ? ref.id : ''
    if (!ID_PATTERN.test(id) || refById.has(id)) { unreadable.add(id || '（无效索引）'); continue }
    refById.set(id, ref)
  }
  let names = []
  try { names = await readdir(dir) }
  catch (error) { if (error?.code !== 'ENOENT') unreadable.add('records') }
  const fileIds = [...new Set(names.filter(name => name.endsWith('.json') && !name.startsWith('.'))
    .map(name => name.slice(0, -5)))].sort()
  const fileSet = new Set(fileIds)
  for (const id of refById.keys()) if (!fileSet.has(id)) unreadable.add(id)
  const records = []
  const byId = new Map()
  for (const id of fileIds) {
    let record
    try {
      const text = await readFile(join(dir, `${id}.json`), 'utf8')
      record = JSON.parse(text)
      if (!isRecordShape(record, id)) throw new Error('invalid record')
    } catch { unreadable.add(id); continue }
    const ref = refById.get(id)
    if (!ref) {
      // A crash may leave a complete original before the index commits; evidence without an index stays blocked until
      // an explicit same-content replay indexes it, while orphan decisions stay readable for their own replay.
      orphan.add(id)
      if (record.kind === 'verification' || record.kind === 'exception') unreadable.add(id)
      records.push(record)
      byId.set(id, record)
      continue
    }
    if (!legacyRecordRefMatches(ref, record)) {
      unreadable.add(id)
    }
    records.push(record)
    byId.set(id, record)
  }
  records.sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? ''))
    || String(left.id ?? '').localeCompare(String(right.id ?? '')))
  const unreadableList = [...unreadable].sort()
  const blocked = new Set(unreadableList)
  return {
    records: records.filter(record => !blocked.has(record.id)),
    all: records,
    byId,
    orphan: [...orphan].sort(),
    unreadable: unreadableList,
    verification: records.filter(record => record.kind === 'verification'
      && !blocked.has(record.id)),
    exception: records.filter(record => record.kind === 'exception'
      && !blocked.has(record.id)),
  }
}

/**
 * Write one immutable original without overwriting existing bytes. Callers hold the runtime lock and have already
 * checked that the id is absent; a conflicting file is refused rather than replaced.
 * @param {{ stateRoot?: string, goalId?: string, record?: any }} [input]
 */
export async function writeLegacyRecordOriginal(input = {}) {
  const { stateRoot = '', goalId = '', record } = input
  const id = String(record?.id ?? '')
  if (!ID_PATTERN.test(id) || typeof record?.kind !== 'string' || !KIND_PATTERN.test(record.kind)
    || typeof record.at !== 'string' || !record.at.trim()) {
    throw commandFailure('KERNEL_LEGACY_RECORD_INVALID', `验证记录不合法：${id || '（空）'}`, 400)
  }
  const dir = recordsDir(stateRoot, goalId)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, `${id}.json`)
  const existing = await readLegacyRecord({ stateRoot, goalId, id })
  if (existing) throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT', `记录 ${id} 已存在，不能覆盖历史原件`, 409)
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`
  try {
    await writeFileDurable(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    await renameDurable(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
  return record
}

/**
 * Append one immutable record to the runtime working copy and update the ledger index. Replaying the same record is
 * idempotent; a different record under the same id is a conflict.
 * @param {{ stateRoot?: string, goalId?: string, ledger?: any, record?: any }} [input]
 */
export async function appendLegacyRecord(input = {}) {
  const { stateRoot = '', goalId = '', ledger, record } = input
  const id = String(record?.id ?? '')
  if (!ID_PATTERN.test(id) || typeof record?.kind !== 'string' || !KIND_PATTERN.test(record.kind)) {
    throw commandFailure('KERNEL_LEGACY_RECORD_INVALID', `验证记录不合法：${id || '（空）'}`, 400)
  }
  const normalized = {
    ...record, id, kind: record.kind,
    at: typeof record.at === 'string' && record.at.trim() ? record.at : new Date().toISOString(),
  }
  const dir = recordsDir(stateRoot, goalId)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const existing = await readLegacyRecord({ stateRoot, goalId, id })
  if (existing) {
    const refs = (Array.isArray(ledger.recordRefs) ? ledger.recordRefs : []).filter(ref => isObject(ref) && ref.id === id)
    if (refs.length > 1 || (refs.length === 1 && !legacyRecordRefMatches(refs[0], existing))) {
      throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `记录 ${id} 的索引缺失或与原件不符：待核对`, 409)
    }
    if (recordDigest(existing) !== recordDigest(normalized)) {
      throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT', `记录 ${id} 已存在且内容不同`, 409)
    }
    indexRecord(ledger, existing)
    return { record: existing, created: false }
  }
  if ((Array.isArray(ledger.recordRefs) ? ledger.recordRefs : []).some(ref => isObject(ref) && ref.id === id)) {
    throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `记录 ${id} 已有索引但原件缺失：恢复原件后重新核对`, 409)
  }
  await writeLegacyRecordOriginal({ stateRoot, goalId, record: normalized })
  indexRecord(ledger, normalized)
  return { record: normalized, created: true }
}

export { indexRecord as indexLegacyRecord }
