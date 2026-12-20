/** Local, single-owner A0 control. No network listener or arbitrary command input. */
import { createHash } from 'node:crypto'
import { probeRevision, runModelProbe } from './model-probe.js'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { KernelReceipts } from './receipts.js'
import { commandFailure, requestSnapshot } from './request.js'
import { resolveCliCommand } from '../live/worker-cli.js'
import { budgetAdmissionProblem, budgetSummaryFromRows, defaultPolicy, snapshotPolicy, validatePolicyConfig } from './policy.js'
import { readRunArtifact, writeRunArtifact } from './artifacts.js'
import { migrateLegacyState, migrationSummary, rollbackLegacyMigration, verifyLegacyMigration } from './legacy.js'
import { dispatchLegacyTicket, legacyActionsView, legacyRolesView, legacyStateView, mapLegacyBotsToRoleSnapshots,
  mergeLegacyRoles as mergeLegacyRolesSnapshot, reconcileLegacyActions } from './legacy-compat.js'
import { advanceLegacyRuntime, executeLegacyTicket, reconcileLegacyHandoff, settleLegacyTicket } from './legacy-runtime.js'
import { accessPolicySet, accessPolicyShow } from './access-policy.js'

const packageRoot = fileURLToPath(new URL('../../', import.meta.url))
/** @type {Map<string, () => [string, string[]]>} */
const tasks = new Map([
  ['check-panel', () => [process.execPath, ['--check', 'index.js']]],
  ['codex-version', () => [resolveCliCommand('codex'), ['--version']]],
])

const RUN_COLUMNS = 'run_id, request_id, task, kind, state, tokens, owner_epoch, policy_revision, policy_digest, artifact_ref, artifact_sha256, artifact_bytes, created_at, settled_at'

// Resolve only on close, not on a signal request. Never persist stderr, environment or arbitrary CLI output.
async function execute(task, signal) {
  const [file, args] = tasks.get(task)()
  if (signal?.aborted) return { state: 'cancelled' }
  return new Promise(resolve => {
    const child = spawn(file, args, { cwd: packageRoot, stdio: ['ignore', 'pipe', 'ignore'] })
    let output = '', failure, requested
    const stop = () => {
      if (child.kill('SIGKILL')) requested = signal?.aborted ? 'cancelled' : 'timeout'
    }
    const deadline = setTimeout(stop, 15000)
    signal?.addEventListener('abort', stop, { once: true })
    child.stdout?.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(0, 256) })
    child.once('error', error => { failure = 'code' in error ? String(error.code) : 'SPAWN_ERROR' })
    child.once('close', (code, exitSignal) => {
      clearTimeout(deadline)
      signal?.removeEventListener('abort', stop)
      if (failure) return resolve({ state: 'failed', error: failure })
      if (exitSignal) return resolve({ state: requested ?? 'failed', signal: exitSignal })
      if (code !== 0) return resolve({ state: 'failed', code })
      if (task === 'codex-version') {
        const version = /^codex-cli ([0-9][\w.+-]*)$/.exec(output.trim())?.[1]
        return resolve(version ? { state: 'succeeded', version } : { state: 'failed', error: 'UNVERIFIED_VERSION' })
      }
      resolve({ state: 'succeeded', version: process.version })
    })
  })
}

function decodePolicyRow(row) {
  if (!row) return { configured: false, revision: 0, digest: '', config: defaultPolicy(), updatedAt: null }
  let parsed
  try { parsed = JSON.parse(row.config_json) } catch { throw commandFailure('KERNEL_POLICY_CORRUPT', '受信配置原件不可解析', 503) }
  let snapshot, config
  try {
    config = validatePolicyConfig(parsed)
    snapshot = requestSnapshot(config)
  } catch { throw commandFailure('KERNEL_POLICY_CORRUPT', '受信配置内容不可核对', 503) }
  if (snapshot.digest !== row.config_digest || snapshot.json !== row.config_json
    || !Number.isSafeInteger(row.revision) || row.revision < 1) {
    throw commandFailure('KERNEL_POLICY_CORRUPT', '受信配置摘要或版本不一致', 503)
  }
  return { configured: true, revision: row.revision, digest: row.config_digest, config: snapshot.value, updatedAt: row.updated_at }
}

export class KernelControl {
  #receipts
  #principal
  #store
  #model
  constructor(store, { model = runModelProbe } = {}) {
    this.#model = model
    if (store.metadata().mode !== 'independent') throw commandFailure('KERNEL_MODE_MISMATCH', '仅支持独立模式')
    this.#store = store
    this.#receipts = new KernelReceipts(store)
    this.#principal = 'local:' + (process.getuid?.() ?? 'owner')
    // A previous open store holds its own ownerEpoch. Any run left reserved by an older epoch can no longer be running
    // under this controller; keep it occupied as unknown instead of releasing or retrying it.
    const ownerEpoch = store.metadata().ownerEpoch
    store.transaction(q => {
      const at = new Date().toISOString()
      q.run(`UPDATE kernel_runs SET state = 'unknown', settled_at = ? WHERE state = 'reserved' AND owner_epoch != ?`,
        at, ownerEpoch)
      q.run(`UPDATE kernel_legacy_actions SET state = 'unknown', settled_at = ? WHERE state = 'planned' AND owner_epoch != ?`,
        at, ownerEpoch)
    })
  }

  #assertOperational() {
    const migration = migrationSummary(this.#store)
    if (migration?.state === 'rolled_back') {
      throw commandFailure('KERNEL_MIGRATION_ROLLED_BACK', '旧状态迁移已回滚：此目录仅供只读核对，不再接受新的运行或配置', 409)
    }
  }

  #key(requestId, phase) {
    const context = { principalId: this.#principal, scope: 'local-control.' + phase }
    return { context, requestId, authorize: key => key.principalId === this.#principal && key.scope === context.scope }
  }

  #rows(q) { return q.all(`SELECT ${RUN_COLUMNS} FROM kernel_runs ORDER BY created_at, run_id`) }

  /** Current trusted policy (or the unlimited default when none was configured). */
  policy() {
    return this.#store.transaction(q => decodePolicyRow(q.get('SELECT revision, config_digest, config_json, updated_at FROM kernel_policy WHERE id = 1')))
  }

  budgetSummary() {
    const policy = this.policy()
    const rows = this.#store.transaction(q => this.#rows(q))
    return budgetSummaryFromRows(rows, policy.config)
  }

  status() {
    const metadata = this.#store.metadata()
    const policy = this.policy()
    const rows = this.#store.transaction(q => this.#rows(q))
    const migration = this.migration()
    return { ...metadata, policy, budget: budgetSummaryFromRows(rows, policy.config),
      ...(migration ? { migration } : {}) }
  }

  /** Legacy Engine JSON migration recorded in this independent directory, or null. */
  migration() {
    return migrationSummary(this.#store)
  }

  /** Explicitly hand off a stopped legacy state directory into this fresh independent kernel directory. */
  async migrateLegacy(source, options) {
    return migrateLegacyState({ store: this.#store, source, options })
  }

  /** Re-verify the migrated snapshot manifest and copied files against the recorded digests. */
  async verifyMigration() {
    return verifyLegacyMigration({ store: this.#store })
  }

  /** Roll back a migration only while the directory has no post-migration facts. */
  rollbackMigration(reason) {
    return rollbackLegacyMigration({ store: this.#store, reason })
  }

  /** Read the effective goal access policy, source, digest, revision and immutable audit history. */
  async accessShow() {
    return accessPolicyShow({ store: this.#store })
  }

  /** Validate and apply one operator-attributed goal access policy change under this controller's exclusive lock. */
  async accessSet(input) {
    return accessPolicySet({ store: this.#store, input })
  }

  /** Read-only legacy domain projection over the immutable migrated snapshot and kernel compat tables. */
  async legacyState() {
    return legacyStateView({ store: this.#store })
  }

  /** Map legacy worker bots into immutable legacy-bot role snapshots without synthesising past instances. */
  async mapLegacyRoles() {
    this.#assertOperational()
    return mapLegacyBotsToRoleSnapshots({ store: this.#store })
  }

  /** Merge the verified legacy roles.json role definitions and instances into immutable kernel snapshots. */
  async mergeLegacyRoles() {
    this.#assertOperational()
    return mergeLegacyRolesSnapshot({ store: this.#store })
  }

  legacyRoles() {
    return legacyRolesView({ store: this.#store })
  }

  legacyActions() {
    return legacyActionsView({ store: this.#store })
  }

  /** Plan/reconcile a deterministic legacy ticket action; an injected executor runs at most once per action id.
   * @param {string} actionId @param {any} input @param {{ execute?: Function|null }} [options] */
  async legacyTicket(actionId, input, options = {}) {
    this.#assertOperational()
    const opts = /** @type {{ execute?: Function|null }} */ (options && typeof options === 'object' ? options : {})
    const execute = Object.prototype.hasOwnProperty.call(opts, 'execute')
      ? opts.execute
      : (args => executeLegacyTicket({ store: this.#store, ...args }))
    return dispatchLegacyTicket({ store: this.#store, actionId, input, execute })
  }

  /** Re-check planned/unknown legacy actions against the verified snapshot/runtime; never re-dispatch. */
  async reconcileLegacy() {
    this.#assertOperational()
    return reconcileLegacyActions({ store: this.#store })
  }

  /** Advance migrated legacy workflow goals in the kernel working copy; optional executor hook runs dispatched tickets.
   * @param {{ execute?: Function|null, programDeps?: any, maxPasses?: number }} [options] */
  async advanceLegacy(options = {}) {
    this.#assertOperational()
    return advanceLegacyRuntime({ store: this.#store, execute: options?.execute, programDeps: options?.programDeps,
      maxPasses: options?.maxPasses })
  }

  /** Record an old-executor result (status/report/candidate) on one runtime legacy ticket. */
  async settleLegacyTicket(ticketId, outcome) {
    this.#assertOperational()
    return settleLegacyTicket({ store: this.#store, ticketId, outcome })
  }

  /** Reconciled one frozen in-flight handoff item with explicit operator evidence. */
  async reconcileHandoff(input) {
    this.#assertOperational()
    return reconcileLegacyHandoff({ store: this.#store, input })
  }

  /** Install the trusted policy once. Identical re-submission is idempotent; a different policy is refused. */
  configure(input) {
    this.#assertOperational()
    const { config, json, digest } = snapshotPolicy(input)
    const at = new Date().toISOString()
    return this.#store.transaction(q => {
      const existing = q.get('SELECT revision, config_digest, config_json, updated_at FROM kernel_policy WHERE id = 1')
      if (existing) {
        const decoded = decodePolicyRow(existing)
        if (existing.config_digest !== digest) {
          throw commandFailure('KERNEL_POLICY_CONFLICT', '受信配置已存在且内容不同：不能静默改写在用策略', 409)
        }
        return { configured: true, created: false, revision: decoded.revision, digest: decoded.digest, config: decoded.config }
      }
      const reserved = q.get("SELECT COUNT(*) AS n FROM kernel_runs WHERE state = 'reserved'").n
      if (reserved > 0) throw commandFailure('KERNEL_POLICY_BUSY', '有在预留的运行：先在原控制者核对后再安装受信配置', 409)
      q.run('INSERT INTO kernel_policy (id, revision, config_digest, config_json, updated_at) VALUES (1, ?, ?, ?, ?)',
        1, digest, json, at)
      return { configured: true, created: true, revision: 1, digest, config }
    })
  }

  show(requestId) {
    const claim = this.#receipts.read(this.#key(requestId, 'claim'))
    if (!claim) throw commandFailure('KERNEL_NOT_FOUND', '未找到请求')
    const finish = this.#receipts.read(this.#key(requestId, 'finish'))
    if (finish && finish.result.claim !== claim.eventSeq) throw commandFailure('KERNEL_RECEIPT_CORRUPT', '运行回执与预留不匹配')
    return { requestId, ...claim.result, ownerEpoch: claim.result.ownerEpoch, startedAt: claim.createdAt,
      ...(finish ? { ...finish.result, finishedAt: finish.createdAt } : { state: 'unknown' }) }
  }

  /** Read and verify the persisted result artifact of a finished run. */
  async artifact(runId) {
    const shown = this.show(runId)
    if (!shown.artifact) throw commandFailure('KERNEL_ARTIFACT_MISSING', '该运行没有已登记的产物', 404)
    return { runId, ...(await readRunArtifact(this.#store.root, shown.artifact)) }
  }

  /** @param {{signal?: AbortSignal, onStarted?:Function}} [options] */
  async resume(previousRunId, options = {}) {
    const parent = this.show(previousRunId)
    if (parent.task !== 'codex-probe' || parent.revision !== probeRevision || !parent.exitConfirmed
      || !['cancelled', 'timeout'].includes(parent.state)) {
      throw commandFailure('KERNEL_RESUME_BLOCKED', '只允许恢复已确认退出且被中断的同版本模型任务')
    }
    // One successor per interrupted run, including when the client lost its first response.
    const next = 'resume-' + createHash('sha256').update(JSON.stringify([previousRunId, parent.claim])).digest('hex')
    return this.#execute(next, parent.task, options, { previousRunId, previousClaim: parent.claim })
  }

  /** @param {{signal?: AbortSignal, onStarted?:Function}} [options] */
  async run(requestId, task, options = {}) {
    if (String(requestId).startsWith('resume-')) throw commandFailure('KERNEL_REQUEST_INVALID', '恢复请求键由控制器生成')
    return this.#execute(requestId, task, options, {})
  }

  async #execute(requestId, task, options, lineage) {
    this.#assertOperational()
    const model = task === 'codex-probe'
    if (!model && !tasks.has(task)) throw commandFailure('KERNEL_COMMAND_INVALID', '只允许 check-panel、codex-version 或 codex-probe')
    const command = model ? { task, revision: probeRevision, ...lineage } : { task }
    const ownerEpoch = this.#store.metadata().ownerEpoch
    /** @type {any} */
    let boundPolicy = null
    // The claim commits before spawning. A crash between transactions must never trigger a blind retry.
    let fresh = false
    const claim = this.#receipts.apply({ ...this.#key(requestId, 'claim'), command,
      perform: q => {
        fresh = true
        const policy = decodePolicyRow(q.get('SELECT revision, config_digest, config_json, updated_at FROM kernel_policy WHERE id = 1'))
        if (!policy.config.allowedTasks.includes(task)) {
          throw commandFailure('KERNEL_TASK_NOT_ALLOWED', `受信配置未允许任务：${task}`, 403)
        }
        const kind = model ? 'model' : 'local'
        const problem = budgetAdmissionProblem(budgetSummaryFromRows(this.#rows(q), policy.config), kind)
        if (problem) throw commandFailure(problem.code, problem.message, 409)
        q.run(`INSERT INTO kernel_runs (run_id, request_id, task, kind, state, tokens, owner_epoch, policy_revision, policy_digest, created_at)
          VALUES (?, ?, ?, ?, 'reserved', NULL, ?, ?, ?, ?)`,
        requestId, requestId, task, kind, ownerEpoch, policy.revision, policy.digest, new Date().toISOString())
        boundPolicy = policy
        return { ...command, ownerEpoch, policyRevision: policy.revision, policyDigest: policy.digest }
      } })
    if (!fresh) return this.show(requestId)
    let outcome
    try {
      outcome = model
        ? await this.#model({ ...options, expectedVersion: boundPolicy?.config?.backend?.codexVersion ?? null })
        : await execute(task, options.signal)
      if (model && outcome?.exitConfirmed !== true) outcome = { ...outcome, state: 'unknown' }
    } catch {
      outcome = { state: 'unknown', error: 'KERNEL_EXIT_UNCONFIRMED', exitConfirmed: false }
    }
    const artifactPayload = {
      schema: 'kernel-artifact.v1', task, state: String(outcome?.state ?? 'unknown'),
      ...(outcome?.answer !== undefined ? { answer: outcome.answer } : {}),
      ...(outcome?.version !== undefined && outcome.version !== null ? { version: String(outcome.version) } : {}),
      ...(Number.isSafeInteger(outcome?.tokens) ? { tokens: outcome.tokens } : {}),
      ...(outcome?.exitConfirmed !== undefined ? { exitConfirmed: outcome.exitConfirmed === true } : {}),
      ...(outcome?.error !== undefined ? { error: String(outcome.error) } : {}),
      at: new Date().toISOString(),
    }
    /** @type {any} */
    let artifact = null
    let artifactError
    try { artifact = await writeRunArtifact(this.#store.root, artifactPayload) }
    catch (error) { artifactError = String(error?.code ?? error?.message ?? error).slice(0, 200) }
    const confirmed = outcome?.exitConfirmed !== false && outcome?.state !== 'unknown'
    const runState = confirmed ? 'consumed' : 'unknown'
    const tokens = model
      ? (Number.isSafeInteger(outcome?.tokens) && outcome.tokens >= 0 ? outcome.tokens : null)
      : 0
    this.#receipts.apply({ ...this.#key(requestId, 'finish'), command: { claim: claim.eventSeq, task },
      perform: q => {
        const updated = q.run(`UPDATE kernel_runs SET state = ?, tokens = ?, artifact_ref = ?, artifact_sha256 = ?,
          artifact_bytes = ?, settled_at = ? WHERE run_id = ? AND state = 'reserved'`,
        runState, tokens, artifact?.ref ?? null, artifact?.sha256 ?? null, artifact?.bytes ?? null,
        new Date().toISOString(), requestId)
        if (Number(updated.changes) !== 1) throw commandFailure('KERNEL_BUDGET_CORRUPT', '运行预留行不存在或已结算', 503)
        const budget = budgetSummaryFromRows(this.#rows(q), boundPolicy?.config ?? defaultPolicy())
        return { ...outcome, claim: claim.eventSeq, ...(artifact ? { artifact } : {}),
          ...(artifactError ? { artifactError } : {}), budget }
      } })
    return this.show(requestId)
  }
}
