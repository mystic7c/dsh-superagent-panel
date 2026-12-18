/**
 * Kernel-owned goal access policy under the single controller: read the effective v1 policy (root override, private
 * runtime copy, migrated snapshot), apply changes only inside the private runtime copy, and keep an append-only audit
 * ledger with a crash-recoverable commit journal. The immutable migration snapshot and the kernel root are never written.
 */
import { randomUUID } from 'node:crypto'
import { lstat, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { commandFailure } from './request.js'
import { ensureLegacyRuntime } from './legacy-runtime.js'
import { verifyLegacyMigration } from './legacy.js'
import { renameDurable, writeFileDurable, syncDirectory } from '../live/durable.js'
import { serial } from '../util.js'
import { EMPTY_GOAL_ACCESS_POLICY, canonicalGoalAccessPolicyJson, goalAccessPolicyDigest,
  goalAccessAuditEntryDigest, isGoalAccessDigest, normalizeGoalAccessPolicy,
  parseGoalAccessPolicyText } from '../goal-access-policy.js'

export const GOAL_ACCESS_RELATIVE_PATH = 'legacy/runtime/state/goal-access.json'
export const GOAL_ACCESS_LEDGER_PATH = 'legacy/runtime/state/goal-access-ledger.json'
export const GOAL_ACCESS_JOURNAL_PATH = 'legacy/runtime/state/.goal-access-journal.json'
const ROOT_POLICY_PATH = 'goal-access.json'
const SNAPSHOT_POLICY_PATH = 'legacy/state/goal-access.json'
const LEDGER_VERSION = 1
const JOURNAL_VERSION = 1
const EMPTY_DIGEST = goalAccessPolicyDigest(EMPTY_GOAL_ACCESS_POLICY)
const LEDGER_FIELDS = ['version', 'revision', 'policyDigest', 'entries']
const ENTRY_FIELDS = ['revision', 'at', 'operator', 'reason', 'beforeDigest', 'afterDigest', 'prevDigest', 'digest']
const JOURNAL_FIELDS = ['version', 'beforeDigest', 'afterDigest', 'policy', 'entry']
const INPUT_FIELDS = new Set(['operator', 'reason', 'policy'])
const accessQueues = new Map()

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)

function withAccessLock(store, task) {
  const key = String(store?.root ?? 'kernel-access')
  let queue = accessQueues.get(key)
  if (!queue) {
    queue = serial()
    accessQueues.set(key, queue)
  }
  return queue(task)
}

function pathsOf(store) {
  const root = store.root
  const runtime = join(root, 'legacy', 'runtime')
  return {
    root,
    runtimeDir: runtime,
    stateDir: join(runtime, 'state'),
    policy: join(root, ...GOAL_ACCESS_RELATIVE_PATH.split('/')),
    ledger: join(root, ...GOAL_ACCESS_LEDGER_PATH.split('/')),
    journal: join(root, ...GOAL_ACCESS_JOURNAL_PATH.split('/')),
    rootPolicy: join(root, ROOT_POLICY_PATH),
    snapshotPolicy: join(root, ...SNAPSHOT_POLICY_PATH.split('/')),
  }
}

function invalidInput(message) {
  return commandFailure('KERNEL_ACCESS_INPUT_INVALID', message, 422)
}
function policyCorrupt(message = '目标访问策略损坏或不符合 v1 结构') {
  return commandFailure('KERNEL_ACCESS_POLICY_CORRUPT', message, 503)
}
function ledgerCorrupt(message = '目标访问审计账本损坏、摘要链断裂或与策略不一致') {
  return commandFailure('KERNEL_ACCESS_LEDGER_CORRUPT', message, 503)
}
function recoveryRequired(message = '待恢复的目标访问策略提交无法核对，已失败关闭') {
  return commandFailure('KERNEL_ACCESS_RECOVERY_REQUIRED', message, 503)
}

function assertMigrationCompleted(store) {
  store.metadata()
  const row = store.transaction(q => q.get('SELECT state FROM kernel_migrations ORDER BY migrated_at LIMIT 1'))
  if (!row) throw commandFailure('KERNEL_LEGACY_NOT_MIGRATED', '尚未迁移旧状态：先完成 migrate-legacy 再管理目标访问策略', 409)
  if (row.state === 'rolled_back') {
    throw commandFailure('KERNEL_MIGRATION_ROLLED_BACK', '旧状态迁移已回滚：不再接受目标访问策略变更', 409)
  }
  if (row.state !== 'completed') throw commandFailure('KERNEL_MIGRATION_CORRUPT', '迁移状态不可核对', 503)
}

function normalizeAccessInput(input) {
  if (!isPlainObject(input)) throw invalidInput('目标访问变更输入必须为 JSON 对象')
  for (const key of Object.keys(input)) {
    if (!INPUT_FIELDS.has(key)) throw invalidInput('目标访问变更输入含未知字段')
  }
  for (const key of ['operator', 'reason', 'policy']) {
    if (!Object.hasOwn(input, key)) throw invalidInput(`目标访问变更输入缺少 ${key}`)
  }
  if (typeof input.operator !== 'string' || input.operator.trim() === '') {
    throw invalidInput('operator 必须为非空字符串')
  }
  if (typeof input.reason !== 'string' || input.reason.trim() === '') {
    throw invalidInput('reason 必须为非空字符串')
  }
  if (!isPlainObject(input.policy)) throw invalidInput('policy 必须为 JSON 对象')
  let policy
  try { policy = normalizeGoalAccessPolicy(input.policy) }
  catch (error) { throw invalidInput(error instanceof Error ? error.message : 'policy 结构非法') }
  return { operator: input.operator, reason: input.reason, policy,
    hasCancellers: Object.hasOwn(input.policy, 'requiredTaskCancellers') }
}

async function readOptionalText(path, code, message) {
  try { return await readFile(path, 'utf8') }
  catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw commandFailure(code, message, 503)
  }
}

async function writeAtomicPrivate(path, text) {
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`
  try {
    await writeFileDurable(temp, text, { mode: 0o600 })
    await renameDurable(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

async function removeJournal(paths) {
  try { await rm(paths.journal) }
  catch (error) {
    if (error?.code !== 'ENOENT') throw recoveryRequired('待恢复提交日志无法清除')
  }
  await syncDirectory(dirname(paths.journal))
}

async function readPolicyAt(path, message) {
  let text
  try { text = await readFile(path, 'utf8') }
  catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw policyCorrupt(message)
  }
  try {
    const policy = parseGoalAccessPolicyText(text)
    return { policy, digest: goalAccessPolicyDigest(policy) }
  } catch { throw policyCorrupt(message) }
}

async function readEffectivePolicy(paths) {
  const root = await readPolicyAt(paths.rootPolicy, '根目录目标访问策略损坏或不符合 v1 结构')
  if (root) return { policy: root.policy, digest: root.digest, source: ROOT_POLICY_PATH, location: 'root' }
  const runtime = await readPolicyAt(paths.policy, '运行副本目标访问策略损坏或不符合 v1 结构')
  if (runtime) {
    return { policy: runtime.policy, digest: runtime.digest, source: GOAL_ACCESS_RELATIVE_PATH, location: 'runtime' }
  }
  const snapshot = await readPolicyAt(paths.snapshotPolicy, '迁移快照目标访问策略损坏或不符合 v1 结构')
  if (snapshot) {
    return { policy: snapshot.policy, digest: snapshot.digest, source: SNAPSHOT_POLICY_PATH, location: 'snapshot' }
  }
  return { policy: normalizeGoalAccessPolicy(EMPTY_GOAL_ACCESS_POLICY), digest: EMPTY_DIGEST,
    source: null, location: 'none' }
}

function hasExactKeys(value, fields) {
  const keys = Object.keys(value)
  if (keys.length !== fields.length) return false
  for (const field of fields) if (!Object.hasOwn(value, field)) return false
  return keys.every(key => fields.includes(key))
}

function entryProblem(entry) {
  if (!isPlainObject(entry) || !hasExactKeys(entry, ENTRY_FIELDS)) return '审计条目结构不符'
  if (!Number.isSafeInteger(entry.revision) || entry.revision < 1) return '审计修订非法'
  if (typeof entry.at !== 'string' || !entry.at.trim() || Number.isNaN(Date.parse(entry.at))) return '审计时间非法'
  if (typeof entry.operator !== 'string' || !entry.operator.trim()) return '审计操作者非法'
  if (typeof entry.reason !== 'string' || !entry.reason.trim()) return '审计原因非法'
  if (!isGoalAccessDigest(entry.beforeDigest) || !isGoalAccessDigest(entry.afterDigest)
    || !isGoalAccessDigest(entry.digest)) return '审计摘要格式非法'
  if (entry.prevDigest !== null && !isGoalAccessDigest(entry.prevDigest)) return '前条审计摘要格式非法'
  if (entry.beforeDigest === entry.afterDigest) return '审计前后摘要相同'
  if (entry.digest !== goalAccessAuditEntryDigest(entry)) return '审计自身摘要不符'
  return null
}

function parseLedgerText(text) {
  let value
  try { value = JSON.parse(text) } catch { throw ledgerCorrupt() }
  if (!isPlainObject(value) || !hasExactKeys(value, LEDGER_FIELDS)) throw ledgerCorrupt()
  if (value.version !== LEDGER_VERSION || !Number.isSafeInteger(value.revision) || value.revision < 0) {
    throw ledgerCorrupt()
  }
  if (!isGoalAccessDigest(value.policyDigest) || !Array.isArray(value.entries)
    || value.entries.length !== value.revision) throw ledgerCorrupt()
  /** @type {any[]} */
  const entries = []
  let previousDigest = null
  for (let index = 0; index < value.entries.length; index++) {
    const entry = value.entries[index]
    if (entryProblem(entry) !== null) throw ledgerCorrupt()
    if (entry.revision !== index + 1) throw ledgerCorrupt()
    if (entry.prevDigest !== previousDigest) throw ledgerCorrupt()
    if (index > 0 && entry.beforeDigest !== entries[index - 1].afterDigest) throw ledgerCorrupt()
    previousDigest = entry.digest
    entries.push(entry)
  }
  if (entries.length > 0 && entries[entries.length - 1].afterDigest !== value.policyDigest) throw ledgerCorrupt()
  return { version: LEDGER_VERSION, revision: value.revision, policyDigest: value.policyDigest, entries }
}

function parseJournalText(text) {
  let value
  try { value = JSON.parse(text) } catch { throw recoveryRequired('待恢复提交日志不是有效 JSON') }
  if (!isPlainObject(value) || !hasExactKeys(value, JOURNAL_FIELDS) || value.version !== JOURNAL_VERSION) {
    throw recoveryRequired('待恢复提交日志结构不符')
  }
  if (!isGoalAccessDigest(value.beforeDigest) || !isGoalAccessDigest(value.afterDigest)
    || value.beforeDigest === value.afterDigest) throw recoveryRequired('待恢复提交日志摘要非法')
  let policy
  try { policy = normalizeGoalAccessPolicy(value.policy) }
  catch { throw recoveryRequired('待恢复提交日志中的策略非法') }
  if (goalAccessPolicyDigest(policy) !== value.afterDigest) throw recoveryRequired('待恢复提交日志策略摘要不符')
  if (entryProblem(value.entry) !== null) throw recoveryRequired('待恢复提交日志审计条目非法')
  const entry = value.entry
  if (entry.beforeDigest !== value.beforeDigest || entry.afterDigest !== value.afterDigest) {
    throw recoveryRequired('待恢复提交日志与审计条目不匹配')
  }
  return { version: JOURNAL_VERSION, beforeDigest: value.beforeDigest, afterDigest: value.afterDigest, policy, entry }
}

async function readLedgerWith(paths, expectedDigest) {
  const text = await readOptionalText(paths.ledger, 'KERNEL_ACCESS_LEDGER_CORRUPT', '目标访问审计账本不可读')
  if (text === undefined) return null
  let ledger
  try { ledger = parseLedgerText(text) } catch { throw ledgerCorrupt() }
  if (expectedDigest !== undefined && ledger.policyDigest !== expectedDigest) throw ledgerCorrupt()
  return ledger
}

async function recoverJournal(paths) {
  const text = await readOptionalText(paths.journal, 'KERNEL_ACCESS_RECOVERY_REQUIRED', '待恢复提交日志不可读')
  if (text === undefined) return
  const journal = parseJournalText(text)
  const runtimeText = await readOptionalText(paths.policy, 'KERNEL_ACCESS_RECOVERY_REQUIRED', '运行副本目标访问策略不可读')
  let currentDigest
  if (runtimeText === undefined) {
    if (journal.beforeDigest !== EMPTY_DIGEST) {
      throw recoveryRequired('运行副本目标访问策略缺失，无法核对已开始的待恢复提交')
    }
    currentDigest = EMPTY_DIGEST
  }
  else {
    try { currentDigest = goalAccessPolicyDigest(parseGoalAccessPolicyText(runtimeText)) }
    catch { throw recoveryRequired('运行副本目标访问策略损坏，无法核对待恢复提交') }
  }
  if (currentDigest === journal.beforeDigest) {
    // Policy replacement did not become visible: the incomplete commit is discarded, keeping the old policy.
    await removeJournal(paths)
    return
  }
  if (currentDigest !== journal.afterDigest) {
    throw recoveryRequired('当前策略摘要与待恢复提交的旧/新摘要均不符')
  }
  // Policy is already the new one; complete the ledger (or verify it already contains the entry), then clear journal.
  const ledgerText = await readOptionalText(paths.ledger, 'KERNEL_ACCESS_RECOVERY_REQUIRED', '目标访问审计账本不可读')
  const entry = journal.entry
  if (ledgerText === undefined) {
    if (entry.revision !== 1 || entry.prevDigest !== null) throw recoveryRequired('缺少待恢复提交之前的审计账本')
    const ledger = { version: LEDGER_VERSION, revision: 1, policyDigest: journal.afterDigest, entries: [entry] }
    await writeAtomicPrivate(paths.ledger, `${JSON.stringify(ledger)}\n`)
  } else {
    let ledger
    try { ledger = parseLedgerText(ledgerText) } catch { throw recoveryRequired('目标访问审计账本损坏，无法完成待恢复提交') }
    const last = ledger.entries[ledger.entries.length - 1]
    const alreadyApplied = ledger.revision === entry.revision && ledger.entries.length === ledger.revision
      && last !== undefined && last.digest === entry.digest && ledger.policyDigest === journal.afterDigest
    if (!alreadyApplied) {
      const expectedRevision = entry.revision - 1
      const priorDigest = ledger.entries[ledger.entries.length - 1]?.digest ?? null
      const compatible = ledger.revision === expectedRevision && ledger.entries.length === ledger.revision
        && ledger.policyDigest === journal.beforeDigest && entry.prevDigest === priorDigest
        && (ledger.revision === 0 || ledger.entries[ledger.revision - 1].afterDigest === journal.beforeDigest)
      if (!compatible) throw recoveryRequired('审计账本链与待恢复提交不衔接')
      const nextLedger = { version: LEDGER_VERSION, revision: entry.revision, policyDigest: journal.afterDigest,
        entries: [...ledger.entries, entry] }
      await writeAtomicPrivate(paths.ledger, `${JSON.stringify(nextLedger)}\n`)
    }
  }
  await removeJournal(paths)
}

async function rootOverridePresent(paths) {
  try { await lstat(paths.rootPolicy); return true }
  catch (error) {
    if (error?.code === 'ENOENT') return false
    throw policyCorrupt('根目录目标访问策略不可核对')
  }
}

async function verifyCommitted(paths, expectedDigest, expectedEntry) {
  let policy
  try {
    const text = await readFile(paths.policy, 'utf8')
    policy = parseGoalAccessPolicyText(text)
  } catch { throw recoveryRequired('提交后回读目标访问策略失败') }
  if (goalAccessPolicyDigest(policy) !== expectedDigest) throw recoveryRequired('提交后回读策略摘要不符')
  let ledger
  try { ledger = parseLedgerText(await readFile(paths.ledger, 'utf8')) } catch { throw recoveryRequired('提交后回读审计账本失败') }
  const last = ledger.entries[ledger.entries.length - 1]
  if (ledger.policyDigest !== expectedDigest || ledger.revision !== expectedEntry.revision
    || ledger.entries.length !== expectedEntry.revision || last?.digest !== expectedEntry.digest) {
    throw recoveryRequired('提交后回读审计账本不一致')
  }
  return { policy, ledger }
}

/**
 * Read the effective goal access policy plus revision and immutable audit history. Requires a completed migration.
 * @param {{ store: any }} options
 */
export async function accessPolicyShow(options) {
  const { store } = options
  return withAccessLock(store, async () => {
    assertMigrationCompleted(store)
    await verifyLegacyMigration({ store })
    const paths = pathsOf(store)
    await recoverJournal(paths)
    const effective = await readEffectivePolicy(paths)
    if (effective.location === 'root') {
      const ledger = await readLedgerWith(paths, undefined)
      if (ledger) {
        let runtime
        try { runtime = await readPolicyAt(paths.policy, '运行副本目标访问策略损坏') }
        catch { throw ledgerCorrupt() }
        if (!runtime || ledger.policyDigest !== runtime.digest) throw ledgerCorrupt()
      }
      return { policy: effective.policy, source: effective.source, digest: effective.digest, revision: 0, audits: [] }
    }
    const ledger = await readLedgerWith(paths, undefined)
    if (ledger) {
      if (effective.location !== 'runtime' || ledger.policyDigest !== effective.digest) throw ledgerCorrupt()
      return { policy: effective.policy, source: effective.source, digest: effective.digest,
        revision: ledger.revision, audits: ledger.entries }
    }
    return { policy: effective.policy, source: effective.source, digest: effective.digest, revision: 0, audits: [] }
  })
}

/**
 * Validate and apply one operator-attributed policy change under the controller lock. Identical canonical policies are
 * idempotent and never append an audit entry; actual changes write only the private runtime copy and audit ledger.
 * @param {{ store: any, input: any }} options
 */
export async function accessPolicySet(options) {
  const { store, input } = options
  const normalized = normalizeAccessInput(input)
  return withAccessLock(store, async () => {
    assertMigrationCompleted(store)
    await verifyLegacyMigration({ store })
    const paths = pathsOf(store)
    await recoverJournal(paths)
    const effective = await readEffectivePolicy(paths)
    /** @type {any} */
    const merged = { version: 1, goals: normalized.policy.goals }
    if (normalized.hasCancellers) {
      if (normalized.policy.requiredTaskCancellers) {
        merged.requiredTaskCancellers = normalized.policy.requiredTaskCancellers
      }
    } else if (effective.policy.requiredTaskCancellers) {
      merged.requiredTaskCancellers = effective.policy.requiredTaskCancellers
    }
    const desired = normalizeGoalAccessPolicy(merged)
    const desiredDigest = goalAccessPolicyDigest(desired)

    if (effective.location === 'root') {
      const ledger = await readLedgerWith(paths, undefined)
      if (ledger) {
        let runtime
        try { runtime = await readPolicyAt(paths.policy, '运行副本目标访问策略损坏') }
        catch { throw ledgerCorrupt() }
        if (!runtime || ledger.policyDigest !== runtime.digest) throw ledgerCorrupt()
      }
      if (desiredDigest === effective.digest) {
        return { changed: false, revision: 0, digest: effective.digest, policy: effective.policy,
          source: effective.source, audit: null, audits: [] }
      }
      throw commandFailure('KERNEL_ACCESS_SHADOWED', '根目录目标访问策略遮蔽了运行副本：拒绝写入无效位置', 409)
    }

    const ledger = await readLedgerWith(paths, undefined)
    if (ledger) {
      if (effective.location !== 'runtime' || ledger.policyDigest !== effective.digest) throw ledgerCorrupt()
    }
    const currentRevision = ledger ? ledger.revision : 0
    const priorEntries = ledger ? ledger.entries : []
    if (desiredDigest === effective.digest) {
      return { changed: false, revision: currentRevision, digest: effective.digest, policy: effective.policy,
        source: effective.source, audit: null, audits: priorEntries }
    }

    // Only an actual change may assemble the private runtime working copy; unchanged requests leave rollback open.
    await ensureLegacyRuntime({ store })
    if (await rootOverridePresent(paths)) {
      throw commandFailure('KERNEL_ACCESS_SHADOWED', '根目录目标访问策略遮蔽了运行副本：拒绝写入无效位置', 409)
    }
    store.metadata()

    const at = new Date().toISOString()
    const entry = {
      revision: currentRevision + 1,
      at,
      operator: normalized.operator,
      reason: normalized.reason,
      beforeDigest: effective.digest,
      afterDigest: desiredDigest,
      prevDigest: priorEntries[priorEntries.length - 1]?.digest ?? null,
    }
    entry.digest = goalAccessAuditEntryDigest(entry)
    const journal = { version: JOURNAL_VERSION, beforeDigest: effective.digest, afterDigest: desiredDigest,
      policy: desired, entry }
    const nextLedger = { version: LEDGER_VERSION, revision: entry.revision, policyDigest: desiredDigest,
      entries: [...priorEntries, entry] }

    await writeAtomicPrivate(paths.journal, `${JSON.stringify(journal)}\n`)
    await writeAtomicPrivate(paths.policy, `${canonicalGoalAccessPolicyJson(desired)}\n`)
    await writeAtomicPrivate(paths.ledger, `${JSON.stringify(nextLedger)}\n`)
    await removeJournal(paths)
    store.metadata()

    const verified = await verifyCommitted(paths, desiredDigest, entry)
    return { changed: true, revision: entry.revision, digest: desiredDigest, policy: verified.policy,
      source: GOAL_ACCESS_RELATIVE_PATH, audit: entry, audits: verified.ledger.entries }
  })
}
