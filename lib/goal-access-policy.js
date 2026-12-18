/**
 * Shared strict goal-access.json (version 1) policy rules: validation, normalization, canonical JSON and digests.
 * Both the Host HTTP read boundary and the independent kernel control entry use this single implementation so a
 * policy accepted by one is interpreted identically by the other.
 */
import { createHash } from 'node:crypto'

export const MAX_GOAL_ACCESS_POLICY_BYTES = 64 * 1024
export const EMPTY_GOAL_ACCESS_POLICY = Object.freeze({ version: 1, goals: Object.freeze({}) })

const POLICY_FIELDS = new Set(['version', 'goals', 'requiredTaskCancellers'])
const SHA256 = /^sha256:[0-9a-f]{64}$/

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)

function policyFailure(message) {
  return Object.assign(new Error(message), { code: 'KERNEL_ACCESS_POLICY_CORRUPT' })
}

function normalizeGoalMap(value, label) {
  if (!isPlainObject(value)) throw policyFailure(`${label} 必须为普通对象`)
  const entries = []
  for (const goalId of Object.keys(value)) {
    if (goalId.trim() === '') throw policyFailure(`${label} 的目标 ID 不能为空`)
    const readers = value[goalId]
    if (!Array.isArray(readers)) throw policyFailure(`${label} 的 peer 列表必须为数组`)
    const seen = new Set()
    const peers = []
    for (const peerId of readers) {
      if (typeof peerId !== 'string' || peerId === '' || peerId.trim() !== peerId) {
        throw policyFailure(`${label} 的 peer 必须为非空且无首尾空白的字符串`)
      }
      if (seen.has(peerId)) throw policyFailure(`${label} 的 peer 不能重复`)
      seen.add(peerId)
      peers.push(peerId)
    }
    peers.sort()
    entries.push([goalId, peers])
  }
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return Object.fromEntries(entries)
}

/**
 * Validate and normalize a version 1 goal access policy. Throws `KERNEL_ACCESS_POLICY_CORRUPT` on any violation.
 * @param {any} value
 */
export function normalizeGoalAccessPolicy(value) {
  if (!isPlainObject(value)) throw policyFailure('目标访问策略必须为普通对象')
  for (const key of Object.keys(value)) {
    if (!POLICY_FIELDS.has(key)) throw policyFailure('目标访问策略含未知字段')
  }
  if (value.version !== 1) throw policyFailure('目标访问策略 version 必须为 1')
  if (!Object.hasOwn(value, 'goals')) throw policyFailure('目标访问策略缺少 goals')
  const goals = normalizeGoalMap(value.goals, 'goals')
  /** @type {any} */
  const normalized = { version: 1, goals }
  if (Object.hasOwn(value, 'requiredTaskCancellers')) {
    const cancellers = normalizeGoalMap(value.requiredTaskCancellers, 'requiredTaskCancellers')
    if (Object.keys(cancellers).length > 0) normalized.requiredTaskCancellers = cancellers
  }
  return normalized
}

/** Alias used by callers that frame the operation as validation rather than normalization. */
export function validateGoalAccessPolicy(value) {
  return normalizeGoalAccessPolicy(value)
}

/** Stable JSON with sorted object keys; arrays keep their already-normalized order. */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
}

function digestOfCanonical(canonical) {
  return `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`
}

/** Canonical JSON string of a normalized policy; normalizes first so callers cannot emit a non-canonical shape. */
export function canonicalGoalAccessPolicyJson(policy) {
  return canonicalJson(normalizeGoalAccessPolicy(policy))
}

/** SHA-256 over the UTF-8 canonical policy JSON. */
export function goalAccessPolicyDigest(policy) {
  return digestOfCanonical(canonicalGoalAccessPolicyJson(policy))
}

export function isGoalAccessDigest(value) {
  return typeof value === 'string' && SHA256.test(value)
}

/** Self digest of one immutable audit entry (all fields except the digest itself). */
export function goalAccessAuditEntryDigest(entry) {
  const base = {
    revision: entry?.revision,
    at: entry?.at,
    operator: entry?.operator,
    reason: entry?.reason,
    beforeDigest: entry?.beforeDigest,
    afterDigest: entry?.afterDigest,
    prevDigest: entry?.prevDigest ?? null,
  }
  return digestOfCanonical(canonicalJson(base))
}

/** Parse policy file text with a strict 64 KiB bound, then validate and normalize it. */
export function parseGoalAccessPolicyText(text) {
  if (typeof text !== 'string') throw policyFailure('目标访问策略不可读')
  if (Buffer.byteLength(text, 'utf8') > MAX_GOAL_ACCESS_POLICY_BYTES) throw policyFailure('目标访问策略超过 64 KiB')
  let parsed
  try { parsed = JSON.parse(text) }
  catch { throw policyFailure('目标访问策略不是有效 JSON') }
  return normalizeGoalAccessPolicy(parsed)
}

/** Parse and validate an already decoded policy value. */
export function parseGoalAccessPolicy(value) {
  return normalizeGoalAccessPolicy(value)
}
