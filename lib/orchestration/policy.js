/** Trusted independent-control policy and budget arithmetic. Pure validation only; storage lives in SQLite. */
import { commandFailure, requestSnapshot } from './request.js'

export const KERNEL_TASKS = Object.freeze(['check-panel', 'codex-version', 'codex-probe'])
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** No policy row means the legacy local-control defaults: every built-in task, unlimited runs and tokens. */
export function defaultPolicy() {
  return { allowedTasks: [...KERNEL_TASKS], maxRuns: null, maxTokens: null, backend: { codexVersion: null } }
}

const policyError = (message, code = 'KERNEL_POLICY_INVALID') => commandFailure(code, message, 422)

/** Strict shape for a trusted configuration supplied by the local operator. Unknown keys are rejected. */
export function validatePolicyConfig(raw) {
  if (!isObject(raw)) throw policyError('受信配置必须是 JSON 对象')
  const unknown = Object.keys(raw).filter(key => !['allowedTasks', 'maxRuns', 'maxTokens', 'backend'].includes(key))
  if (unknown.length) throw policyError(`受信配置包含未知字段：${unknown.join('、')}`)
  if (!Array.isArray(raw.allowedTasks) || raw.allowedTasks.some(task => typeof task !== 'string')) {
    throw policyError('allowedTasks 必须是任务名数组')
  }
  const allowedTasks = [...raw.allowedTasks]
  if (new Set(allowedTasks).size !== allowedTasks.length) throw policyError('allowedTasks 不能包含重复任务')
  const invalidTask = allowedTasks.find(task => !KERNEL_TASKS.includes(task))
  if (invalidTask !== undefined) throw policyError(`未知任务：${invalidTask}`)
  const bound = key => {
    if (raw[key] === undefined || raw[key] === null) return null
    if (!Number.isSafeInteger(raw[key]) || raw[key] < 0) throw policyError(`${key} 必须是非负整数或 null`)
    return raw[key]
  }
  const maxRuns = bound('maxRuns')
  const maxTokens = bound('maxTokens')
  let codexVersion = null
  if (raw.backend !== undefined && raw.backend !== null) {
    if (!isObject(raw.backend)) throw policyError('backend 必须是对象')
    const extra = Object.keys(raw.backend).filter(key => key !== 'codexVersion')
    if (extra.length) throw policyError(`backend 包含未知字段：${extra.join('、')}`)
    if (raw.backend.codexVersion !== undefined && raw.backend.codexVersion !== null) {
      const value = raw.backend.codexVersion
      if (typeof value !== 'string' || value.length > 80 || !/^[0-9][\w.+-]*$/.test(value)) {
        throw policyError('backend.codexVersion 必须为版本字符串或 null')
      }
      codexVersion = value
    }
  }
  return { allowedTasks, maxRuns, maxTokens, backend: { codexVersion } }
}

/** Canonical snapshot + digest of a validated policy. */
export function snapshotPolicy(raw) {
  const config = validatePolicyConfig(raw)
  const snapshot = requestSnapshot(config)
  return { config: snapshot.value, json: snapshot.json, digest: snapshot.digest }
}

/**
 * Durable budget projection from kernel_runs rows.
 * maxRuns counts every reserved/consumed/unknown attempt; model token holds come from model rows only.
 * @param {any[]} rows
 * @param {{ maxRuns?: number|null, maxTokens?: number|null }} policy
 */
export function budgetSummaryFromRows(rows = [], policy = {}) {
  const active = (Array.isArray(rows) ? rows : []).filter(row => row && ['reserved', 'consumed', 'unknown'].includes(row.state))
  const modelRows = active.filter(row => row.kind === 'model')
  const maxRuns = Number.isSafeInteger(policy?.maxRuns) && policy.maxRuns >= 0 ? policy.maxRuns : null
  const maxTokens = Number.isSafeInteger(policy?.maxTokens) && policy.maxTokens >= 0 ? policy.maxTokens : null
  const usedRuns = active.length
  const reservedRuns = active.filter(row => row.state === 'reserved').length
  const unknownRuns = active.filter(row => row.state === 'unknown').length
  const unreportedRuns = modelRows.filter(row => row.state === 'consumed' && !Number.isSafeInteger(row.tokens)).length
  const usedTokens = modelRows.reduce((sum, row) => sum + (Number.isSafeInteger(row.tokens) && row.tokens > 0 ? row.tokens : 0), 0)
  const modelReserved = modelRows.some(row => row.state === 'reserved')
  const modelUnknown = modelRows.some(row => row.state === 'unknown')
  const tokenHeld = maxTokens !== null && (modelReserved || modelUnknown || unreportedRuns > 0)
  return {
    maxRuns, maxTokens, usedRuns, reservedRuns, unknownRuns, unreportedRuns, usedTokens,
    modelReservedRuns: modelRows.filter(row => row.state === 'reserved').length,
    modelUnknownRuns: modelRows.filter(row => row.state === 'unknown').length,
    availableRuns: maxRuns === null ? null : Math.max(0, maxRuns - usedRuns),
    availableTokens: maxTokens === null ? null : tokenHeld ? 0 : Math.max(0, maxTokens - usedTokens),
    held: maxTokens !== null && tokenHeld,
  }
}

/** A reason the next attempt cannot be admitted, or null. `kind` is `model` or `local`. */
export function budgetAdmissionProblem(summary, kind = 'local') {
  if (summary.maxRuns !== null && summary.usedRuns >= summary.maxRuns) {
    return { code: 'KERNEL_BUDGET_EXHAUSTED', message: '运行次数预算已用尽' }
  }
  if (kind === 'model' && summary.maxTokens !== null) {
    if (summary.modelReservedRuns > 0 || summary.modelUnknownRuns > 0 || summary.unreportedRuns > 0) {
      return { code: 'KERNEL_BUDGET_HELD', message: '存在预留、未知退出或未上报用量，须先核对' }
    }
    if (summary.usedTokens >= summary.maxTokens) {
      return { code: 'KERNEL_BUDGET_EXHAUSTED', message: 'token 预算已用尽' }
    }
  }
  return null
}
