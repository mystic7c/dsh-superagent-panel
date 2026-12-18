/**
 * Immutable workflow ledger records inside the kernel-owned legacy runtime working copy:
 * `workflow/<goalId>/records/<id>.json` plus the matching `recordRefs` index entry on `state.json`.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { commandFailure } from './request.js'
import { renameDurable, writeFileDurable } from '../live/durable.js'
import { recordDigest } from '../live/workflow-store.js'

const ID_PATTERN = /^[A-Za-z0-9._-]{1,80}$/
const KIND_PATTERN = /^[a-z][a-z0-9-]{1,40}$/

export function legacyHashOf(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex')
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
  if (!record || typeof record !== 'object' || Array.isArray(record) || record.id !== id
    || typeof record.kind !== 'string' || !KIND_PATTERN.test(record.kind)
    || typeof record.at !== 'string' || !record.at.trim()) {
    throw commandFailure('KERNEL_LEGACY_RECORD_CORRUPT', `验证记录格式不符：${id}`, 409)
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
  const path = join(dir, `${id}.json`)
  const existing = await readLegacyRecord({ stateRoot, goalId, id })
  if (existing) {
    if (recordDigest(existing) !== recordDigest(normalized)) {
      throw commandFailure('KERNEL_LEGACY_RECORD_CONFLICT', `记录 ${id} 已存在且内容不同`, 409)
    }
    indexRecord(ledger, existing)
    return { record: existing, created: false }
  }
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`
  try {
    await writeFileDurable(temp, `${JSON.stringify(normalized)}\n`, { mode: 0o600 })
    await renameDurable(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
  indexRecord(ledger, normalized)
  return { record: normalized, created: true }
}

export { indexRecord as indexLegacyRecord }
