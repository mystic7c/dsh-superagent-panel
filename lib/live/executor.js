/**
 * Executor orchestration for one ticket: worktree → DSH worker agent → local gates → commit/push → merge request →
 * pipeline tracking. Every mutating action is gated by live.json (`executor.enabled`, `executor.allowPush`) and the
 * worktree guards in repo.js; the executor is the only place that pushes or opens an MR, never the worker itself.
 */
import { testIndex, testObserver } from './test-evidence.js'
import { actionInstructions, actionSchema, agentAction } from './agent-action.js'
import { parseRequest, validMemberOutputs } from './assistance.js'
import { executionFor, instanceWorker } from './execution-profile.js'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, realpath, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { readToken } from './config.js'
import { writeFileDurable } from './durable.js'
import { recordId } from './state.js'
import {
  prepareWorktree, assertSafeWorktree, changedPaths, commitAll, pushBranch, hasChanges, headSha, git, remoteBranchSha,
} from './repo.js'
import { assistanceCommit, resumeAssistance, candidateDrift, createReadonlySite, createValidationScene, freezeCandidate, removeValidationScene, restoreCandidate } from './candidate.js'
import { persistRunAttachments } from './attachments.js'
import { isValidRedEvent } from './worker-tools.js'
import { runWorker } from './worker.js'
import { claudeSessionExists, runCliWorker } from './worker-cli.js'
import { readBots, paramsOfBot, resolveBot } from './worker-bot.js'
import { resolveDispatch, resolveNodeDispatch } from './dispatch.js'
import { botPromptSections, methodPromptSections } from './prompts.js'
import { METHOD_PROFILE, resolveEffectiveMethod } from '../method/sa-method.v1.js'
import { checkSpec, checkTrace, checkArchitecture, checkDocs } from '../method/check.js'
import { methodDigestOf } from './specs.js'
import { resolveRoute, routePreview as routePreviewOf, enabledBackends, effectiveRouting, classifyIntent, WORKER_BACKENDS, DELIVERABLES,
  checkDeliverable } from './routing.js'
import { referenceContext } from './references.js'
import { createGitlabClient, summarizeJobs, pipelineStatusOf } from './gitlab.js'
import { mergeBlockerOf } from './merge-gate.js'
import { createGithubClient, isGithubRepo } from './github.js'
import { allReportedChecksPass } from './ci.js'
import { worktreeDiff, SAVED_PATCH_MAX_BYTES } from './diff.js'
import { recordGateAcEvidence } from './gate-evidence.js'
import { repoOf, ticketRepo, repoToken, configRepos } from './repos.js'
import { REPAIR_LIMIT, repairBudgetOf } from './repair.js'
import { OperationStore, summarizeRun, mergeRunLedgers } from './operations.js'
import { runNeedsExitVerification, hasUnknownNodeRun } from './workflow-store.js'
import { AcceptanceStore, checkFromGate } from './acceptance.js'
import { resolveNotificationLang, renderReportNotice, renderNotice, noticeCopy, stageLabelOf, ticketLabel } from './notify.js'
import { appendActivity } from './activities.js'
import { humanReportSummary, parseStructuredReport } from '../util.js'
import { activeQuota, quotaFailure, quotaMessage, rememberQuota } from './backend-quota.js'
import { poolFull, poolStatus, withPoolLock } from './concurrency.js'
import { settingsSnapshotOf } from './config-impact.js'
import { backendCapabilities, buildTaskPackage, checkToolPolicy, taskPackageDigest } from './cross-backend-bridge.js'
import { evaluateRoleGuard, guardMessage, guardAuthorityFromInstance, briefFromRoleDetail, ticketContentDigest, ticketGuardInputsFromTicket, hasWorkflowContext, GUARD_ERROR_I18N } from './role-guard.js'
import { resolveNodeRole, builtinRoles } from './roles.js'

const OUTPUT_TAIL = 4000
const METHOD_CHECK_KEYS = ['spec', 'trace', 'architecture', 'docs']
const METHOD_CHECK_RUNNERS = { spec: checkSpec, trace: checkTrace, architecture: checkArchitecture, docs: checkDocs }
const METHOD_CHECK_DISABLED = new Set(['off', 'none', 'disabled', 'false', 'skip'])
const METHOD_OUTPUT_MAX = 20_000

// One mutating action per Ticket at a time. The engine dispatches runs from several paths (queue, poll, resume,
// manual buttons); without a synchronous claim two of them can both pass the status check and share a worktree.
const TICKET_CLAIMS = new Map()

// A stopped Engine may be loaded again. Old continuations retain their original lifetime, even after disposed clears.
const RUN_LIFECYCLES = new WeakMap()
function lifecycleOf(engine) {
  const token = engine?.lifecycleToken
  return Object.assign(() => engine?.disposed !== true && engine?.lifecycleToken === token,
    { isReplaced: () => engine?.lifecycleToken !== token })
}
function runIsCurrent(engine, run) {
  return RUN_LIFECYCLES.has(run) ? RUN_LIFECYCLES.get(run)() : engine?.disposed !== true
}
function assertRunCurrent(engine, run) {
  if (!runIsCurrent(engine, run)) throw new StageError('stopped', 'engine lifetime ended')
}


// Chinese action phrases for the busy conflict message (the raw claim key is an internal English phrase).
const CLAIM_ACTION_TEXT = {
  executing: '正在执行',
  resuming: '正在恢复执行',
  answering: '正在记录回答并重新执行',
  'refreshing CI': '正在刷新 CI',
  publishing: '正在发布 MR',
  verifying: '正在核对合并/UAT',
}

/** The user-facing conflict message for one Ticket whose claim is held by `action`. */
export function ticketBusyMessage(ticketId, action) {
  return `工单 ${ticketId} ${CLAIM_ACTION_TEXT[action] ?? '正在处理'}，请等这次操作结束再试。`
}

/** Stable code twin for `ticketBusyMessage`; values carry only runtime data. */
export function ticketBusyI18n(ticketId) {
  return { code: 'executor.ticket-busy', values: { ticket: String(ticketId) } }
}

/** The in-flight action for one Ticket, if any. The Host checks this before starting work so a conflict answers 409. */
export function ticketBusyAction(ticketId) {
  return TICKET_CLAIMS.get(ticketId)
}

async function withTicketClaim(ticketId, action, work) {
  if (!ticketId) return work()
  const running = TICKET_CLAIMS.get(ticketId)
  if (running) {
    // A second click (or a poll and a click) lands here. This is a user-visible conflict, not a server fault: the API
    // turns `httpStatus` into the response status and the panel shows the message as-is.
    throw Object.assign(new Error(ticketBusyMessage(ticketId, running)),
      { name: 'TicketBusyError', code: 'ticket_busy', httpStatus: 409, i18n: ticketBusyI18n(ticketId) })
  }
  TICKET_CLAIMS.set(ticketId, action)
  try {
    return await work()
  } finally {
    TICKET_CLAIMS.delete(ticketId)
  }
}

/**
 * Run one shell command with a timeout, capturing a bounded tail of stdout+stderr.
 * @param {any} [command]
 * @param {any} [options]
 */
export function runCommand(command, { cwd, timeoutMs = 600_000, env = {}, signal, requireOutput, observer } = {}) {
  if (signal?.aborted) return Promise.resolve({ exitCode: 130, aborted: true, timedOut: false, output: '', durationMs: 0 })
  return new Promise((resolve) => {
    const startedAt = Date.now()
    // A gate is `bash -lc "<script>"`, which starts its own children (mvn/pnpm). Killing only bash would leave those
    // children writing to the worktree, so the command runs in its own process group and every kill targets the group
    // (review P1 AC-03). Unix-only: Windows has no negative-pid group kill.
    const child = spawn('bash', ['-lc', command], { cwd, env: { ...process.env, ...env }, detached: process.platform !== 'win32' })
    let output = ''
    let markerSeen = false
    let settled = false
    let aborted = false
    let timedOut = false
    let forceTimer
    let hardTimer
    const killTree = (signalName) => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signalName)
        else child.kill(signalName)
      } catch { /* already gone */ }
    }
    const settle = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(forceTimer)
      clearTimeout(hardTimer)
      signal?.removeEventListener?.('abort', onAbort)
      resolve({ ...result, ...(aborted ? { aborted: true } : {}), ...(requireOutput ? { markerSeen } : {}),
        output: output.slice(-OUTPUT_TAIL),
        durationMs: Date.now() - startedAt })
    }
    // A stop request kills the running gate/prepare command; the executor then sees `aborted` and stops before the
    // next action instead of continuing to commit or push (review finding AC-03).
    const onAbort = () => {
      aborted = true
      killTree('SIGTERM')
      forceTimer = setTimeout(() => killTree('SIGKILL'), 2_000)
      forceTimer.unref?.()
      // Settlement cannot wait on 'close': a daemonised grandchild holding fd 1 would keep the claim forever.
      hardTimer = setTimeout(() => settle({ exitCode: 130 }), 10_000)
      hardTimer.unref?.()
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      killTree('SIGTERM')
      // Give the group a bounded grace period to exit, then force it. Never report the timeout before the group is
      // gone: a "timed out" gate whose child is still writing would let the worktree change after confirmation.
      forceTimer = setTimeout(() => killTree('SIGKILL'), 2_000)
      forceTimer.unref?.()
      hardTimer = setTimeout(() => settle({ exitCode: 124, timedOut: true }), 10_000)
      hardTimer.unref?.()
    }, Math.max(1000, timeoutMs))
    // Keep a bounded rolling log (a chatty gate can write tens of MB in one run) and remember whether the
    // requireOutput marker was ever seen, so a marker printed early is not reported as missing evidence.
    const absorb = chunk => {
      observer?.absorb(chunk)
      const text = chunk.toString()
      if (requireOutput && !markerSeen) markerSeen = (output + text).includes(requireOutput)
      output = (output + text).slice(-OUTPUT_TAIL * 2)
    }
    child.stdout.on('data', absorb)
    child.stderr.on('data', absorb)
    child.on('error', error => settle({ exitCode: 127, error: error.message }))
    // A killed child closes with a signal-derived code; report the same 130 as the pre-aborted path.
    child.on('close', code => settle({ exitCode: aborted ? 130 : timedOut ? 124 : code ?? 1, timedOut: timedOut && !aborted }))
  })
}

/** Quote one path as a single shell argument (gate commands run through bash -lc). */
const shellArg = value => `'${String(value).replace(/'/g, `'\\''`)}'`

/** One repository's gates, keyed by name (frozen order in `repo.gates`). */
export function gateCommands(repo, config) {
  // Legacy callers pass the whole config: use its first/legacy repository.
  const target = repo?.gates ? repo : configRepos(repo ?? config)[0]
  const settings = repo?.gates ? config : repo
  const map = {}
  for (const gate of target?.gates ?? []) {
    map[gate.name] = { command: gate.command, ...gate.dryRunCommand ? { dryRunCommand: gate.dryRunCommand } : {},
      ...gate.passChangedFiles === true ? { passChangedFiles: true } : {},
      ...gate.requireOutput ? { requireOutput: gate.requireOutput } : {},
      ...gate.cwd ? { cwd: gate.cwd } : {},
      timeoutMs: gate.timeoutMs ?? settings?.executor?.gateTimeoutMs ?? 600_000 }
  }
  return map
}

/**
 * Effective command of one gate: the dry-run variant in a dry run, and — for `passChangedFiles` gates — the executor's
 * own changed-path list appended as argv. Both gate phases (run and publish) must build the command the same way, or a
 * `--changed`-style gate receives no files and fails before running (the publish path used to skip this).
   * @param {any} [spec]
   * @param {any} [options]
 */
export function gateCommandFor(spec, { paths = [], dryRun = false } = {}) {
  const base = dryRun && spec.dryRunCommand ? spec.dryRunCommand : spec.command
  return spec.passChangedFiles ? `${base}${paths.length ? ` ${paths.map(shellArg).join(' ')}` : ''}` : base
}

const isPlainRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Method gate plan for one repository (S3 / UC-METHOD-CHECKS). Only repositories with an explicit method config,
 * spec-v1 specs or an explicit non-default contract digest get method gates; legacy repositories are untouched.
 * Returns the resolved checks (builtin or repo command override) plus any config errors, never mutating repo.gates.
 * @param {{ repo?: any, config?: any, contract?: any }} [options]
 */
export function methodGatePlanOf({ repo, config, contract } = {}) {
  const disabled = { enabled: false, mode: 'enforce', checks: [] }
  if (!repo) return disabled
  const explicit = repo.methodExplicitlyConfigured === true
    || (repo.methodExplicitlyConfigured === undefined && repo.method !== undefined && repo.method !== null)
    || (config?.methodExplicitlyConfigured === true
      || (config?.methodExplicitlyConfigured === undefined && config?.method !== undefined && config?.method !== null))
  const specsV1 = repo.specs?.kind === 'spec-v1' || repo.effectiveMethod?.specs?.kind === 'spec-v1'
  const digest = typeof contract?.methodDigest === 'string' ? contract.methodDigest : ''
  const contractExplicit = Boolean(digest) && digest !== defaultMethodDigest
  if (!explicit && !specsV1 && !contractExplicit) return disabled
  const method = isPlainRecord(repo.effectiveMethod)
    ? repo.effectiveMethod
    : resolveEffectiveMethod({ global: config?.method, repo: repo.method, specs: repo.specs })
  const mode = method.mode === 'shadow' ? 'shadow' : 'enforce'
  /** @type {Array<Record<string, any>>} */
  const checks = []

  const configMessages = []
  if (Array.isArray(repo.methodErrors)) {
    for (const error of repo.methodErrors) {
      configMessages.push(error?.field ? `${error.field}：${error.message}` : String(error?.message ?? '方法配置非法'))
    }
  }
  const rawChecks = isPlainRecord(repo.method) && isPlainRecord(repo.method.checks) ? repo.method.checks : {}
  const effectiveChecks = isPlainRecord(method.checks) ? method.checks : {}
  for (const key of Object.keys(rawChecks)) {
    if (!METHOD_CHECK_KEYS.includes(key)) configMessages.push(`checks 含未知键：${key}`)
  }
  const gateNames = new Set((repo.gates ?? []).map(gate => String(gate?.name ?? '')))
  for (const key of METHOD_CHECK_KEYS) {
    if (gateNames.has(`method:${key}`)) configMessages.push(`仓库 gate 名称与内置方法检查冲突：method:${key}`)
  }

  const parseCheck = (key, rawValue) => {
    const expected = `builtin:${key}`
    if (typeof rawValue !== 'string') {
      return { invalid: `checks.${key} 必须是 ${expected} 或仓库命令（当前值：${JSON.stringify(rawValue)}）` }
    }
    const value = rawValue.trim()
    if (!value) return { invalid: `checks.${key} 不能为空；只能换成本仓库命令，不能关闭检查` }
    if (METHOD_CHECK_DISABLED.has(value.toLowerCase())) {
      return { invalid: `checks.${key} 不能设为禁用值（${value}）；只能换成本仓库命令，不能关闭检查` }
    }
    if (value.startsWith('builtin:') && value !== expected) {
      return { invalid: `checks.${key} 只能是 ${expected} 或仓库命令（当前值：${value}）` }
    }
    return { command: value, kind: value === expected ? 'builtin' : 'command', override: value !== expected }
  }

  for (const key of METHOD_CHECK_KEYS) {
    const name = `method:${key}`
    const hasRaw = Object.prototype.hasOwnProperty.call(rawChecks, key)
    const rawValue = hasRaw ? rawChecks[key] : effectiveChecks[key]
    const parsed = parseCheck(key, rawValue)
    if (parsed.invalid) {
      checks.push({ key, name, command: typeof rawValue === 'string' ? rawValue.trim() : '', invalid: parsed.invalid,
        kind: 'invalid', override: false })
    } else {
      checks.push({ key, name, command: parsed.command, kind: parsed.kind, override: parsed.override })
    }
  }
  if (configMessages.length) {
    checks.unshift({
      key: null,
      name: 'method:config',
      command: 'method:config',
      invalid: configMessages.join('；'),
      kind: 'invalid',
      override: false,
    })
  }
  for (const check of checks) {
    check.shadow = mode === 'shadow' && !check.invalid
  }
  return { enabled: true, mode, checks }
}

/** Clip method-check diagnostics for the persisted run document (head kept; diagnostics are sorted). */
function clipMethodOutput(value) {
  const text = String(value ?? '')
  return text.length > METHOD_OUTPUT_MAX ? `${text.slice(0, METHOD_OUTPUT_MAX)}\n…（输出已截断）` : text
}

/**
 * Run the configured method checks after the repository gates. Shared by runGatePhase (execute/resume/checkpoint)
 * and the publish loop so the three paths cannot drift. Worktree root is fixed for overrides; no repo cwd applies.
 */
async function runMethodGatePhase({ repo, config, contract = undefined, root, gateResults, command, step, signal,
  checkStop = () => {}, dryRun = false, ticket, runId }) {
  const plan = methodGatePlanOf({ repo, config, contract })
  if (!plan.enabled) return { enabled: false, mode: plan.mode, results: [], failure: undefined }
  const method = isPlainRecord(repo.effectiveMethod)
    ? repo.effectiveMethod
    : resolveEffectiveMethod({ global: config?.method, repo: repo.method, specs: repo.specs })
  const declaredGates = (repo.gates ?? [])
    .filter(gate => Array.isArray(gate?.acIds) && gate.acIds.length > 0)
    .map(gate => gate.name)
  const timeoutMs = config?.executor?.gateTimeoutMs ?? 600_000
  const cwd = resolve(root)
  const results = []
  for (const item of plan.checks) {
    checkStop()
    step(`gate:${item.name}`, {
      state: 'running',
      command: item.command,
      ...(item.invalid ? { detail: item.invalid } : {}),
    })
    let outcome
    if (item.invalid) {
      outcome = { exitCode: 1, timedOut: false, durationMs: 0, output: clipMethodOutput(item.invalid) }
    } else if (item.kind === 'builtin') {
      const startedAt = Date.now()
      let checkResult
      try {
        checkResult = await METHOD_CHECK_RUNNERS[item.key]({ root: cwd, method, gateResults, declaredGates })
      } catch (error) {
        checkResult = {
          ok: false,
          diagnostics: [{ file: 'live.json', line: 0,
            text: `live.json:0: ${item.command} 执行失败：${error instanceof Error ? error.message : String(error)}` }],
        }
      }
      const lines = []
      if (checkResult?.skipped === true) lines.push(checkResult.skipReason ? `skipped: ${checkResult.skipReason}` : 'skipped')
      const diagnostics = Array.isArray(checkResult?.diagnostics) ? checkResult.diagnostics : []
      for (const diagnostic of diagnostics) {
        lines.push(typeof diagnostic?.text === 'string' && diagnostic.text
          ? diagnostic.text
          : `${diagnostic?.file ?? 'live.json'}:${diagnostic?.line ?? 0}: ${diagnostic?.message ?? String(diagnostic)}`)
      }
      outcome = {
        exitCode: checkResult?.ok === false ? 1 : 0,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        output: clipMethodOutput(lines.join('\n')),
        ...(checkResult?.skipped === true ? { skipped: true } : {}),
      }
    } else {
      const result = await command(item.command, { cwd, timeoutMs, signal })
      if (result?.aborted) {
        step(`gate:${item.name}`, { state: 'stopped', aborted: true, exitCode: result.exitCode,
          detail: `stop requested during gate ${item.name}` })
        results.push({ name: item.name, command: item.command, at: new Date().toISOString(), state: 'stopped',
          exitCode: result.exitCode, timedOut: false, durationMs: result.durationMs, output: result.output,
          check: item.name, override: true, ...(item.shadow ? { shadow: true } : {}) })
        return { enabled: true, mode: plan.mode, results,
          failure: { name: item.name, command: item.command, exitCode: result.exitCode, timedOut: false,
            durationMs: result.durationMs, output: result.output, aborted: true } }
      }
      outcome = {
        exitCode: result?.exitCode ?? 1,
        timedOut: result?.timedOut === true,
        durationMs: result?.durationMs ?? 0,
        output: clipMethodOutput(result?.output ?? ''),
      }
    }
    const failed = outcome.exitCode !== 0
    const shadow = item.shadow === true
    const state = failed ? (shadow ? 'warn' : 'failed') : 'passed'
    results.push({
      name: item.name,
      command: item.command,
      at: new Date().toISOString(),
      state,
      exitCode: outcome.exitCode,
      timedOut: outcome.timedOut,
      durationMs: outcome.durationMs,
      output: outcome.output,
      check: item.name,
      ...(item.override ? { override: true } : {}),
      ...(shadow ? { shadow: true } : {}),
      ...(outcome.skipped ? { skipped: true } : {}),
      ...(dryRun ? { dryRun: true } : {}),
    })
    step(`gate:${item.name}`, {
      state: shadow && failed ? 'warn' : failed ? 'failed' : 'ok',
      exitCode: outcome.exitCode,
      timedOut: outcome.timedOut,
      durationMs: outcome.durationMs,
      ...(outcome.skipped ? { detail: outcome.output } : {}),
      ...(shadow && failed ? { detail: 'shadow mode: non-blocking method compliance warning' } : {}),
    })
    if (failed) {
      if (shadow) continue
      return { enabled: true, mode: plan.mode, results,
        failure: { name: item.name, command: item.command, exitCode: outcome.exitCode, timedOut: outcome.timedOut,
          durationMs: outcome.durationMs, output: outcome.output } }
    }
  }
  const warnings = results.filter(item => item.shadow === true && item.exitCode !== 0)
  if (warnings.length && ticket) {
    addActivity(ticket, { kind: 'gate', actorKind: 'system', from: ticket.status, to: ticket.status,
      detail: `方法检查告警（shadow）：${warnings.map(item => item.name).join('、')} 未通过`,
      at: new Date().toISOString(), ...(runId ? { refs: { runId } } : {}) })
  }
  return { enabled: true, mode: plan.mode, results, failure: undefined }
}

/** Resolve the repository of one ticket plus its token; every repo-scoped action goes through this. */
export function repoContext(engine, ticket) {
  const loaded = engine.readConfig()
  const config = loaded.config
  const repo = ticketRepo(config, ticket) ?? config.repos[0]
  return { loaded, config, repo, token: repoToken(loaded, repo) }
}

const defaultMethodDigest = methodDigestOf(resolveEffectiveMethod({}))
const clipLine = (value, max) => {
  const text = String(value ?? '').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * Method Pack summary injected into the worker brief (§7.2). Legacy repositories without an explicit method
 * configuration keep the byte-for-byte legacy brief; the defaults `loadLiveConfig` fills in never count as configured.
 * @param {{ repo?: any, config?: any, contract?: any, ticket?: any }} [input]
 */
export function methodBriefOf({ repo, config, contract, ticket } = {}) {
  const marker = config?.methodExplicitlyConfigured
  const globalExplicit = marker === true
    || (marker === undefined && config?.method !== undefined && config?.method !== null)
  const specsV1 = repo?.specs?.kind === 'spec-v1' || repo?.effectiveMethod?.specs?.kind === 'spec-v1'
  const digest = typeof contract?.methodDigest === 'string' ? contract.methodDigest : ''
  const contractExplicit = Boolean(digest) && digest !== defaultMethodDigest
  if (repo?.method === undefined && !globalExplicit && !specsV1 && !contractExplicit) return ''
  const method = repo?.effectiveMethod
    ?? resolveEffectiveMethod({ global: config?.method, repo: repo?.method, specs: repo?.specs })
  const profile = method.profile === METHOD_PROFILE ? method.profile : METHOD_PROFILE
  const mode = method.mode === 'shadow' ? 'shadow' : 'enforce'
  const acs = Array.isArray(contract?.acs)
    ? contract.acs
    : Array.isArray(contract?.acIds) ? contract.acIds.map(id => ({ id })) : []
  const ids = acs.map(ac => typeof ac === 'string' ? ac : ac?.id).filter(Boolean)
  const kinds = ['H', 'E', 'INV'].map(kind => [kind, acs.filter(ac => ac && typeof ac === 'object'
    && (ac.kind === kind || String(ac.id ?? '').includes(`-${kind}`))).length]).filter(([, count]) => count > 0)
  const files = Array.isArray(contract?.specRef?.files) ? contract.specRef.files : []
  const specLine = files.length
    ? `本范围 SPEC：${files.slice(0, 8).map(file => {
      const path = String(file?.path ?? '')
      const sections = Array.isArray(file?.sections) ? file.sections.filter(Boolean) : []
      return sections.length ? `${path}（章节：${clipLine(sections.join('、'), 300)}）` : path
    }).join('；')}`
    : '本范围 SPEC：未冻结（按仓库当前规格与 AGENTS.md 执行）'
  const scenarioLine = ids.length
    ? `场景 ID：${ids.slice(0, 40).join('、')}${ids.length > 40 ? ` 等共 ${ids.length} 个` : ''}`
      + (kinds.length ? `（${kinds.map(([kind, count]) => `${kind} ${count}`).join(' / ')}）` : '')
    : '场景 ID：契约未列出（以已确认契约为准）'
  const rawArch = typeof repo?.method?.paths?.architecture === 'string' ? repo.method.paths.architecture
    : typeof method?.paths?.architecture === 'string' ? method.paths.architecture : ''
  const archLine = rawArch.trim()
    ? `分层/依赖规则：${clipLine(rawArch, 300)}`
    : '分层/依赖规则：未配置架构规则，按仓库 AGENTS.md 执行'
  const evidence = Array.isArray(method.scenarios?.evidenceTypes) ? method.scenarios.evidenceTypes : []
  const requireKinds = Array.isArray(method.scenarios?.requireKinds) ? method.scenarios.requireKinds : []
  const checkPairs = Object.entries(method.checks ?? {}).map(([key, command]) => `${key}:${command}`)
  const testLine = `测试约定：证据类型 ${evidence.join('/') || '单测/契约/UAT/人工'}；场景类型 ${requireKinds.join('/') || 'H/E/INV'}；检查 ${clipLine(checkPairs.join('、'), 240) || 'builtin:spec/trace/architecture/docs'}`
  const risk = ['L', 'M', 'H'].includes(String(contract?.risk ?? '').toUpperCase())
    ? String(contract.risk).toUpperCase() : (String(ticket?.risk ?? '').toUpperCase() === 'H' ? 'H' : 'L')
  const high = Array.isArray(method.risk?.highGlobs) ? method.risk.highGlobs : []
  const medium = Array.isArray(method.risk?.mediumGlobs) ? method.risk.mediumGlobs : []
  const riskLine = `风险检查：当前风险 ${risk}；适用检查 ${Object.keys(method.checks ?? {}).join('/') || 'spec/trace/architecture/docs'}；`
    + `高风险路径 ${clipLine(high.join('、'), 200) || '无'}；中风险路径 ${clipLine(medium.join('、'), 200) || '无'}`
    + `${risk === 'H' ? '；高风险变更需人工确认，不得自行放宽' : ''}`
  const redLine = 'Red/Green：先写失败测试并用 superagent_report_red 上报（scenarioIds、command、非零 exitCode、'
    + 'artifact 输出路径/摘要），implement 报告再以行首 ```json 的 redEvidence 引用 Red 记录；纯重构/文档/基础设施'
    + '变更没有可测行为时允许无 Red，但须在报告中给出非空 redExemptReason；spec-v1 行为场景（H/E/INV）必须被持久化 Red 覆盖。'
  const summary = [
    `profile：${profile}（mode ${mode}）`,
    specLine,
    scenarioLine,
    archLine,
    testLine,
    riskLine,
    redLine,
  ].join('\n')
  return clipLine(summary, 2000)
}

/** Previous name for callers that only have a repository id. */
export function repoById(config, id) { return repoOf(config, id) }

/**
 * Worker prompt: the project rules an executor session must follow, plus the ticket's boundaries.
 * @param {any} [ticket]
 * @param {any} [config]
 * @param {any} [repo]
 * @param {any} [options]
 */
export function workerBrief(ticket, config, repo, options = {}) {
  const target = repo ?? configRepos(config)[0] ?? {}
  const methodSummary = methodBriefOf({ repo: target, config, contract: options.contract, ticket })
  const kind = target.kind ?? 'repository'
  const gates = (target.gates ?? []).map(gate => `\`${gate.command}\``).join('、') || '(none)'
  const lines = [
    `You are the Superagent worker for one ticket in the ${target.name ?? target.id} repository (${kind}).`,
    'Follow the repository rules: read AGENTS.md (and AGENT.md when present) before editing; they override your habits.',
    'Make the smallest compatible change. Add or adjust tests / specs where the repository standards require it.',
    `Do NOT run the repository's deployment or export scripts yourself — the executor runs the gates after you: ${gates}.`,
    'You are in an isolated git worktree on a feature branch. HARD BOUNDARIES: never run git push, git merge, git tag, gh/glab, deployment scripts, or write to the protected branch; never run production or database DDL/DML. Never touch .env*, secrets/, node_modules/, logs/, or any path the repository marks protected — including committed credential scripts.',
    'Do not create commits; the executor commits and pushes after reviewing the diff. Leave the changes in the working tree.',
    ...(methodSummary
      ? ['\nMethod Pack 摘要（优先级：系统硬边界 > Method Pack > 仓库 AGENTS.md/workerInstructions > Bot notes/目标纠偏）：', methodSummary]
      : []),
    ...(target.workerInstructions ?? []),
    // A Bot's standing notes (§12, edited on the members page): they refine how it works, and repo rules still win.
    ...(options.notes
      ? [`\nThis Bot's standing notes from the group (they refine the rules above; the repository's rules still win):`, options.notes]
      : []),
    // The goal's standing corrections (§13.5): people corrected the goal in the panel or the group, newest first.
    ...(Array.isArray(options.corrections) && options.corrections.length
      ? ['\nCorrections this goal received from the group (newest first; they refine the scope, the rules above still win):',
        ...options.corrections.map(item => `- ${item}`)]
      : []),
    // A repair round may have to fix the tool that failed, not only the object under test. Credentials stay off-limits.
    ...(options.repair === true
      ? ['REPAIR ROUND: this run is fixing a gate failure. When the evidence shows the failure is in the repository\'s'
        + ' deployment/authorisation tooling, you may edit scripts under scripts/local/ (never oracle_connect.py or any'
        + ' credential file). Do not run those scripts; the executor re-runs the gates afterwards.']
      : []),
    // The worker owns every run it starts: the harness holds the turn open until subagents it spawned settle, so a
    // "waiting for independent review" message cannot become the final summary (tkt_969114d7aca74a45, 2026-11-09).
    'You may spawn subagents for an independent review. You own every run you start: the run waits for them to finish before the turn closes, and their results land back in your inbox — do not give your final summary while they are still running; incorporate their results, then finish.',
    'Finish with a short final message: what you changed, which gates you ran and their result, and any remaining risk.',
    `Ticket: ${ticket.id}`,
    `Base: ${target.baseBranch ?? config.baseBranch} (origin/${target.baseBranch ?? config.baseBranch}); you are on the ticket's feature worktree already.`,
  ]
  return lines.join('\n')
}


/** Ticket body plus provenance (revisions and any earlier Q/A context) as the worker's user message. */
export function workerTask(ticket, repo, extraContext) {
  const revisions = Array.isArray(ticket?.revisions) ? ticket.revisions.slice(-10) : []
  const revisionBlock = revisions.length
    ? ['追加要求（按编号顺序执行；上一轮的改动已留在当前工作树里，请保留并在此基础上修改，不要丢弃或重做已满足的部分）：',
      ...revisions.map((revision, index) => `${index + 1}. ${String(revision?.text ?? '').trim()}`)].join('\n')
    : ''
  return [
    `处理这个 ${repo?.name ?? 'Superagent'} 工单：`,
    ticket.body ?? '',
    '',
    revisionBlock,
    '',
    typeof extraContext === 'string' && extraContext.trim() ? extraContext.trim() : '',
    '',
    ticket.workflow?.deliverable === 'report'
      ? '要求：仅分析并输出本节点报告，不得修改工作树、提交、推送、合并或部署。'
      : '要求：按仓库规范完成改动；不要提交、不要推送、不要合并，也不要运行导出/部署脚本（执行器会跑相应闸门）。',
  ].filter(Boolean).join('\n')
}

/**
 * The full context a worker gets: the caller's extra context (answers, repair notes) plus the report/body of every
 * Ticket this one references. Kept separate from `workerTask` so the reference lookup never changes its pure contract.
 */
export function workerContext(engine, ticket, extraContext) {
  const brief = String(ticket?.workflowBrief ?? ticket?.workflow?.brief ?? '').trim()
  const extra = typeof extraContext === 'string' ? extraContext.trim() : ''
  // Answers and a confirmation note supplement the frozen task; they cannot replace its report contract.
  const own = extra && extra !== brief && hasWorkflowContext(ticket) ? [brief, extra].join('\n\n') : extra || brief
  return [own, referenceContext(engine, ticket)].filter(Boolean).join('\n\n')
}

/** 把交接包恢复结果转成 worker 可读的上下文；不可核对项显式列出，不静默丢弃。 */
export function handoffRestoredContext(restored) {
  if (!restored || typeof restored !== 'object') return ''
  const lines = ['交接包恢复上下文（继任者仅凭交接包与权威引用恢复；余额只承接原预留，不重复计费）：']
  const binding = restored.binding && typeof restored.binding === 'object' ? restored.binding : null
  if (binding) {
    lines.push(`绑定：goal=${binding.goalId ?? '-'} collaboration=${binding.collaborationId ?? '-'} role=${binding.roleId ?? '-'}@v${binding.roleVersion ?? '-'} instance ${binding.fromInstanceId ?? '-'}→${binding.toInstanceId ?? '-'}`)
    if (Array.isArray(binding.ticketIds) && binding.ticketIds.length) lines.push(`工单：${binding.ticketIds.join(', ')}`)
    if (Array.isArray(binding.runIds) && binding.runIds.length) lines.push(`Run：${binding.runIds.join(', ')}`)
    if (binding.planId || binding.contractRevision !== undefined) {
      lines.push(`计划/契约：plan=${binding.planId ?? '-'}@${binding.planRevision ?? '-'} contract=${binding.contractRevision ?? '-'} target=${binding.target ?? '-'} specDigest=${binding.specDigest ?? '-'}`)
    }
  }
  const tasks = Array.isArray(restored.context?.tasks) ? restored.context.tasks : []
  if (tasks.length) {
    lines.push(`恢复任务上下文：${tasks.map(task => `${task.id ?? '-'} ${task.title ?? ''} [${task.status ?? '-'}]`).join('；')}`)
  }
  if (restored.context?.latestResult) {
    const latest = restored.context.latestResult
    lines.push(`最近结果：${latest.id ?? '-'} ${latest.title ?? ''} [${latest.status ?? '-'}]`)
  }
  const openItems = Array.isArray(restored.openItems) ? restored.openItems : []
  if (openItems.length) {
    lines.push(`未决项：${openItems.map(item => `${item.kind ?? 'item'}:${item.id ?? '-'} ${item.title ?? ''} [${item.status ?? '-'}]${item.waitingReason ? ` (${item.waitingReason})` : ''}`).join('；')}`)
  }
  const findings = Array.isArray(restored.completedFindings) ? restored.completedFindings : []
  if (findings.length) {
    lines.push(`已完成发现：${findings.map(item => `${item.id ?? '-'} [${item.state ?? '-'}] ${item.digest ?? ''}`.trim()).join('；')}`)
  }
  const decisions = Array.isArray(restored.decisions) ? restored.decisions : []
  if (decisions.length) {
    lines.push(`已作决定：${decisions.map(item => `${item.id ?? '-'} ${item.kind ?? item.title ?? ''} ${item.recordId ?? ''} ${item.digest ?? ''}`.trim()).join('；')}`)
  }
  const evidence = Array.isArray(restored.evidenceRefs) ? restored.evidenceRefs : []
  if (evidence.length) {
    lines.push(`证据引用：${evidence.map(item => {
      const ref = typeof item === 'string' ? item : item?.ref ?? '-'
      return typeof item === 'object' && item?.verifiable === false ? `${ref}（无法核对）` : ref
    }).join('；')}`)
  }
  const budget = restored.budget && typeof restored.budget === 'object' ? restored.budget : null
  if (budget) {
    const reservations = Array.isArray(budget.reservations) ? budget.reservations : []
    if (reservations.length) {
      lines.push(`额度占用（承接原预留，不新增占用）：${reservations.map(item => `${item.id ?? '-'} ${item.kind ?? '-'} ${item.state ?? '-'}${item.tokens !== undefined ? ` ${item.tokens}tokens` : ''}`).join('；')}`)
    }
    if (budget.counts || budget.limits) {
      lines.push(`预算计数：counts=${JSON.stringify(budget.counts ?? {})} limits=${JSON.stringify(budget.limits ?? {})} holds=${JSON.stringify(budget.accountingHolds ?? [])}`)
    }
  }
  const gaps = Array.isArray(restored.gaps) ? restored.gaps : []
  if (gaps.length) {
    lines.push(`无法核对项（保留缺口并标注，不视为已验证）：${gaps.map(gap => `无法核对：${gap?.item ?? gap?.ref ?? gap?.kind ?? '未知项'}${gap?.reason ? `（${gap.reason}）` : ''}`).join('；')}`)
  }
  return lines.join('\n')
}

/** The frozen workflow contract of a goal ticket, read-only; failures degrade to no contract summary. */
async function workflowContractOf(engine, ticket) {
  if (!ticket?.goalId || typeof engine?.goals?.workflowFor !== 'function') return undefined
  try {
    const store = await engine.goals.workflowFor({ id: String(ticket.goalId) })
    if (!store) return undefined
    try { return store.ensureLoaded?.()?.contract ?? store.state?.contract }
    catch { return store.state?.contract }
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Run bookkeeping shared by executeTicket / resumeTicket / publishTicket (P0 contract §1.1). Every step refreshes
// `leaseAt`; a success ends with stopReason='done', a failure carries a machine-readable stopReason/errorCode pair.
// ---------------------------------------------------------------------------

const TRACE_LIMIT = 80
const TRACE_SUMMARY_LIMIT = 300
const TRACE_TYPES = new Set(['assistant', 'tool_call', 'tool_result', 'turn_end', 'error'])

/** §12 E4: persist a running trace at most once per 500 ms, or earlier once 8 entries are waiting. */
function liveTraceSink({ run, persist, log = /** @type {(line: string) => void} */ (() => {}) }) {
  const buffer = []
  let timer
  let pending = 0
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = undefined }
    if (!buffer.length) return
    const entries = buffer.splice(0, buffer.length)
    pending = 0
    run.trace = [...(run.trace ?? []), ...entries].slice(-TRACE_LIMIT)
    Promise.resolve(persist()).catch(error => log(`executor: trace persist failed: ${messageOf(error)}`))
  }
  return {
    push(entry) {
      const [clean] = traceOf([entry])
      if (!clean) return
      buffer.push(clean)
      pending += 1
      if (pending >= 8) { flush(); return }
      if (!timer) { timer = setTimeout(flush, 500); timer.unref?.() }
    },
    stop() { flush() },
  }
}

/** Failure tagged with the run stopReason code; the shared catch body copies it onto run.stopReason/errorCode. */
class StageError extends Error {
  constructor(code, message, i18n) {
    super(message); this.name = 'StageError'; this.code = code
    if (i18n?.code) this.i18n = i18n
  }
}

const messageOf = error => error instanceof Error ? error.message : String(error)

const safeJson = (value) => { try { return JSON.stringify(value) ?? '' } catch { return String(value) } }

/** Clip one trace summary to the contract limit (≤300 characters). */
const clipSummary = (value) => {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : safeJson(value)
  return text.length > TRACE_SUMMARY_LIMIT ? `${text.slice(0, TRACE_SUMMARY_LIMIT - 1)}…` : text
}

/** Normalise worker events into `run.trace`: known types only, at most 80 entries, summaries clipped. */
export function traceOf(events) {
  if (!Array.isArray(events)) return []
  const fallbackAt = new Date().toISOString()
  return events
    .filter(event => event && TRACE_TYPES.has(event.type))
    .slice(-TRACE_LIMIT)
    .map(event => ({
      type: event.type,
      at: typeof event.at === 'string' && event.at ? event.at : fallbackAt,
      ...event.name === undefined || event.name === null || event.name === '' ? {} : { name: String(event.name) },
      ...event.summary === undefined || event.summary === null || event.summary === '' ? {} : { summary: clipSummary(event.summary) },
      ...event.state === undefined || event.state === null || event.state === '' ? {} : { state: String(event.state) },
    }))
}

// ---------------------------------------------------------------------------
// P1 helpers: operation ledger / acceptance rounds / activities / checkpoints / worker report (contract §3–§7).
// The engine owns the stores when it can (T1 creates them on load); the executor creates them lazily from
// `engine.stateDir` when the engine has not, and degrades to the state document when no directory is available
// (unit tests with a bare fake engine).
// ---------------------------------------------------------------------------

const storeReadiness = new WeakMap()

/** Resolve one engine store: injected one first, else lazily create + load it from `engine.stateDir`. */
async function ensureStore(engine, key, Ctor) {
  if (!engine) return undefined
  let store = engine[key]
  if (!store || typeof store.save !== 'function') {
    if (typeof engine.stateDir !== 'string' || !engine.stateDir || typeof Ctor !== 'function') return undefined
    store = new Ctor(engine.stateDir)
    engine[key] = store
  }
  if (store.loaded === true || typeof store.load !== 'function') return store
  let ready = storeReadiness.get(store)
  if (!ready) {
    ready = store.load().then(() => store)
    // A rejected load used to be cached forever: one unreadable file made every later read/write of that store rethrow
    // for the process lifetime (review H11). Forget the failed promise so the next caller retries.
    storeReadiness.set(store, ready)
    ready.catch(() => storeReadiness.delete(store))
  }
  return ready
}


/** Resolve the guard authority (frozen effectiveBrief or role version content) for a Ticket dispatch. */
function ticketGuardAuthority({ engine, ticket, collabInstance, collabRole, workflowNode, repo }) {
  const assignedId = ticket.assignedInstanceId || ''
  if (assignedId && engine.roles?.allInstances) {
    const instance = engine.roles.allInstances().find(item => item?.id === assignedId)
    if (instance) {
      let role = null
      try { role = engine.roles?.roleDetail?.(instance.roleId) ?? null } catch { role = null }
      return guardAuthorityFromInstance(instance, role)
    }
  }
  if (collabInstance) return guardAuthorityFromInstance(collabInstance, collabRole)
  const node = workflowNode && typeof workflowNode === 'object' ? workflowNode : null
  if (node && (node.kind === undefined || node.kind === 'bot')) {
    let rolesList
    try { rolesList = engine.roles?.rolesView?.().roles } catch { rolesList = undefined }
    let resolved = null
    try { resolved = resolveNodeRole(node, { repo, roles: rolesList }) } catch { resolved = null }
    if (resolved?.execution === 'bot' && resolved.roleId) {
      let detail = null
      try { detail = engine.roles?.roleDetail?.(resolved.roleId) ?? null } catch { detail = null }
      if (!detail) detail = builtinRoles().find(role => role.id === resolved.roleId) ?? null
      const normalized = briefFromRoleDetail(detail)
      return {
        brief: normalized?.brief ?? null,
        roleId: resolved.roleId,
        roleVersion: normalized?.roleVersion ?? null,
        roleDigest: normalized?.roleDigest ?? '',
        instanceId: '',
        roleName: resolved.roleName || normalized?.brief?.name || '',
      }
    }
  }
  const explicitInstance = ticket.instanceId || assignedId
  if (explicitInstance && engine.roles?.allInstances) {
    const instance = engine.roles.allInstances().find(item => item?.id === explicitInstance)
    if (instance) {
      let role = null
      try { role = engine.roles?.roleDetail?.(instance.roleId) ?? null } catch { role = null }
      return guardAuthorityFromInstance(instance, role)
    }
  }
  if (ticket.roleId) {
    let detail = null
    try { detail = engine.roles?.roleDetail?.(ticket.roleId) ?? null } catch { detail = null }
    if (!detail) detail = builtinRoles().find(role => role.id === ticket.roleId) ?? null
    const normalized = briefFromRoleDetail(detail)
    return {
      brief: normalized?.brief ?? null,
      roleId: ticket.roleId,
      roleVersion: normalized?.roleVersion ?? null,
      roleDigest: normalized?.roleDigest ?? '',
      instanceId: explicitInstance || '',
      roleName: normalized?.brief?.name || '',
    }
  }
  return null
}

function guardTicketDigest(ticket, deliverable, constraints, extraContext) {
  return ticketContentDigest(ticketGuardInputsFromTicket(ticket, { deliverable, constraints, promptExtra: extraContext }))
}

// Restore the L2 constraints omitted from earlier tickets only when both the
// adopted assignment and the complete materialized report ticket still match.
export function localTeamConstraints(engine, ticket, deliverable, extraContext = undefined) {
  const link = ticket.collaboration
  if (!link?.localTeam) return []
  const c = engine.coordination.collaborationView(link.collaborationId)
  const plan = c.plans.find(p => p.id === c.currentPlanId)
  const task = plan?.tasks.find(t => t.id === link.taskId)
  const outputs = task?.requiredOutputs
  if (deliverable !== 'report' || !c.parent?.helpKey || c.status !== 'active' || c.goalId !== ticket.goalId
    || !plan || plan.id !== link.planId || plan.status !== 'adopted' || !task || task.ticketId !== ticket.id
    || task.instanceId !== link.instanceId || task.roleId !== link.roleId
    || (task.roleVersion ?? ticket.roleGuard?.snapshot?.roleVersion) !== link.roleVersion
    || !Array.isArray(outputs) || !outputs.length || ticket.roleGuard?.status !== 'allowed'
    || JSON.stringify(outputs) !== JSON.stringify(ticket.roleGuard?.inputs?.constraints)
    || guardTicketDigest(ticket, deliverable, outputs, extraContext) !== ticket.roleGuard.ticketDigest)
    throw new StageError('dispatch_blocked', '专项协同计划、任务或工单内容已变化，须重新校验')
  return [...outputs]
}

function guardI18nValues(result) {
  return {
    role: String(result?.snapshot?.roleName || result?.snapshot?.roleId || ''),
    version: String(result?.snapshot?.roleVersion ?? ''),
    points: (result?.conflictPoints ?? []).map(item => `${item.field}: ${item.excerpt ?? ''}`).join('；'),
  }
}

/** Persist the guard verdict on the Ticket and append one activity per distinct verdict (idempotent replay). */
async function persistTicketGuard(engine, ticket, result) {
  const now = new Date().toISOString()
  const message = guardMessage(result)
  const i18nCode = result.reasonCode ? GUARD_ERROR_I18N[result.reasonCode] : ''
  const values = guardI18nValues(result)
  const apply = stored => {
    const prior = stored.dispatchGuard
    const same = prior?.status === result.status
      && prior?.snapshot?.snapshotDigest === result.snapshot?.snapshotDigest
      && (prior?.decision?.id ?? '') === (result?.decision?.id ?? '')
    stored.dispatchGuard = result
    if (same) return
    const log = Array.isArray(stored.roleGuardLog) ? stored.roleGuardLog : []
    if (result.status !== 'allowed') {
      stored.roleGuardLog = [...log, { at: now, kind: 'verdict', status: result.status, reasonCode: result.reasonCode,
        conflictPoints: result.conflictPoints ?? [], snapshot: result.snapshot, detail: message }].slice(-20)
      addActivity(stored, { kind: 'role-guard', actorKind: 'system', from: stored.status, to: stored.status,
        detail: message, ...(i18nCode ? { detailI18n: { code: i18nCode, values } } : {}),
        refs: { reasonCode: result.reasonCode, snapshotDigest: result.snapshot?.snapshotDigest } })
    } else if (result.decision) {
      stored.roleGuardLog = [...log, { at: now, kind: 'decision', status: 'allowed', action: result.decision.action,
        decisionId: result.decision.id, actor: result.decision.actor, reason: result.decision.reason,
        snapshot: result.snapshot }].slice(-20)
      addActivity(stored, { kind: 'role-guard', actorKind: 'user', from: stored.status, to: stored.status,
        detail: `岗位守卫决定：${result.decision.action}（${result.decision.id}）`,
        refs: { decisionId: result.decision.id, snapshotDigest: result.snapshot?.snapshotDigest } })
    }
  }
  try {
    if (typeof engine.state?.atomic === 'function') {
      await engine.state.atomic(doc => {
        doc.tickets = doc.tickets ?? {}
        const stored = doc.tickets[ticket.id] ?? ticket
        apply(stored)
        if (doc !== engine.state) doc.tickets[ticket.id] = stored
      })
    } else {
      apply(ticket)
    }
  } catch { apply(ticket) }
  const current = engine.state?.tickets?.[ticket.id]
  if (current && current !== ticket) {
    ticket.dispatchGuard = current.dispatchGuard
    ticket.roleGuardLog = current.roleGuardLog
    ticket.activities = current.activities
  }
}

/** Append one activity, never letting the log break a run. */
function addActivity(ticket, entry) {
  try { return appendActivity(ticket, entry) } catch { return undefined }
}

/** Directory of the worker report files plus the per-run report path (created and reset before the worker starts). */
async function prepareReportFile(engine, runId) {
  if (typeof engine?.stateDir !== 'string' || !engine.stateDir) return undefined
  try {
    const dir = join(engine.stateDir, 'runs')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, `${runId}.report.jsonl`)
    await rm(file, { force: true })
    return file
  } catch { return undefined }
}

/**
 * R09：worker 的受控结果目录必须落在工作树之外。CLI 在候选里写报告本身就是一次「修改候选」，会触发 report 守卫；
 * 每 Run 一个空目录交给后端，报告/附件都从这里读，兼容路径不再靠放宽守卫。
 */
async function prepareResultDir(engine, runId) {
  if (typeof engine?.stateDir !== 'string' || !engine.stateDir) return undefined
  try {
    const dir = join(engine.stateDir, 'worker-results', runId)
    await rm(dir, { recursive: true, force: true })
    await mkdir(dir, { recursive: true, mode: 0o700 })
    return dir
  } catch { return undefined }
}

/** Earlier Q/A pairs as worker context, so a re-run after an answer does not repeat the question. */
function answerContext(ticket) {
  const answers = Array.isArray(ticket?.answers) ? ticket.answers.slice(-10) : []
  if (!answers.length) return undefined
  const lines = ['此前的提问与回答：']
  for (const entry of answers) {
    const question = typeof entry?.question === 'string' ? entry.question
      : typeof entry?.question?.question === 'string' ? entry.question.question : ''
    if (question) lines.push(`问：${question}`)
    if (typeof entry?.answer === 'string' && entry.answer.trim()) lines.push(`答：${entry.answer.trim()}`)
  }
  return lines.length > 1 ? lines.join('\n') : undefined
}

/**
 * UI phase of one step name (contract §7 checkpoint phases).
 * @param {any} [name]
 * @param {any} [detail]
 */
function phaseOfStep(name, detail = {}) {
  if (name === 'resume:checkpoint') return detail.phase ?? 'gates'
  // A stopped run keeps the phase it actually reached (AC-04): writing `done` made a stopped ticket look complete and
  // blocked the checkpoint resume that the UI offers.
  if (name === 'stop') return detail.phase ?? 'gates'
  if (/^prepare/.test(name)) return 'prepare'
  if (name === 'worker' || name === 'awaiting-answer') return 'worker'
  if (name === 'changed-paths') return 'changes'
  if (name.startsWith('gate') || name === 'bootstrap:pnpm' || name === 'awaiting-human' || name === 'export-repo'
    || name === 'resume:retry' || name === 'resume:release') return 'gates'
  if (name === 'commit') return 'commit'
  if (name === 'push') return 'push'
  if (name === 'merge-request') return 'mr'
  return 'done'
}

/** Current checkpoint of a run: enough to rebuild the run without the worker when the host restarts. */
function checkpointOf(run, name, detail, at) {
  const checkpoint = { step: name, phase: phaseOfStep(name, detail), at }
  if (run.worktree) checkpoint.worktree = run.worktree
  if (run.branch) checkpoint.branch = run.branch
  if (run.baseSha) checkpoint.baseSha = run.baseSha
  if (Array.isArray(run.changedPaths)) checkpoint.changedPaths = [...run.changedPaths]
  return checkpoint
}

/** Worker report → bounded `run.report` (progress 50 / artifacts 50 / verify 20 / red 50, text clipped). */
export function normalizeReport(report) {
  if (!report || typeof report !== 'object') return undefined
  const at = new Date().toISOString()
  const timeOf = value => typeof value === 'string' && value ? value : at
  const list = value => Array.isArray(value) ? value : []
  const progress = list(report.progress).slice(0, 50)
    .filter(entry => entry && typeof entry.text === 'string' && entry.text.trim())
    .map(entry => ({ text: entry.text.trim().slice(0, 1000), at: timeOf(entry.at) }))
  const artifacts = list(report.artifacts).slice(0, 50)
    .filter(entry => entry && typeof entry.path === 'string' && entry.path.trim())
    .map(entry => ({ path: entry.path.trim().slice(0, 1000),
      ...typeof entry.note === 'string' && entry.note.trim() ? { note: entry.note.trim().slice(0, 500) } : {},
      // R08：持久副本的可校验身份（ref/sha256/bytes）必须留在运行记录里，否则证据链断在原工作树路径上。
      ...typeof entry.ref === 'string' && entry.ref.trim() ? { ref: entry.ref.trim().slice(0, 1000) } : {},
      .../^[0-9a-f]{64}$/.test(String(entry.sha256 ?? '').toLowerCase()) ? { sha256: String(entry.sha256).toLowerCase() } : {},
      ...Number.isFinite(Number(entry.bytes)) && Number(entry.bytes) >= 0 ? { bytes: Number(entry.bytes) } : {},
      at: timeOf(entry.at) }))
  const verify = list(report.verify).slice(0, 20)
    .filter(entry => entry && typeof entry.name === 'string' && entry.name.trim())
    .map(entry => ({ name: entry.name.trim().slice(0, 500),
      ...typeof entry.command === 'string' && entry.command.trim() ? { command: entry.command.trim().slice(0, 1000) } : {},
      ...typeof entry.expectedOutput === 'string' && entry.expectedOutput.trim()
        ? { expectedOutput: entry.expectedOutput.trim().slice(0, 500) } : {},
      at: timeOf(entry.at) }))
  // Red 记录是 worker 声明的证据：只保留持久化身份（ref/sha256/bytes）与 verifier.kind='worker'，不改程序台账。
  const red = list(report.red)
    .filter(entry => isValidRedEvent(entry))
    .slice(0, 50)
    .map(entry => ({
      scenarioIds: entry.scenarioIds.map(item => item.trim().slice(0, 120)),
      command: entry.command.trim().slice(0, 1000),
      exitCode: entry.exitCode,
      artifact: entry.artifact.trim().slice(0, 1000),
      at: timeOf(entry.at),
      verifier: { kind: 'worker' },
      ...typeof entry.ref === 'string' && entry.ref.trim() ? { ref: entry.ref.trim().slice(0, 1000) } : {},
      .../^[0-9a-f]{64}$/i.test(String(entry.sha256 ?? '')) ? { sha256: String(entry.sha256).toLowerCase() } : {},
      ...Number.isFinite(Number(entry.bytes)) && Number(entry.bytes) >= 0 ? { bytes: Number(entry.bytes) } : {},
    }))
  const question = report.question && typeof report.question === 'object'
    && typeof report.question.question === 'string' && report.question.question.trim()
    ? {
      question: report.question.question.trim().slice(0, 2000),
      ...Array.isArray(report.question.options)
        ? { options: report.question.options.filter(option => typeof option === 'string').slice(0, 20) } : {},
      at: timeOf(report.question.at),
    }
    : undefined
  return { progress, artifacts, verify, red, ...(question ? { question } : {}) }
}

/**
 * Final handoff of a run: worker summary (front 300 chars) + changed paths.
 * @param {any} [run]
 * @param {any} [options]
 */
export function writeHandoff(run, { summary, nextAction } = {}) {
  const raw = typeof summary === 'string' ? summary : ''
  const structured = parseStructuredReport(raw)
  // Structured JSON reports are stored whole (a 300-char cut turns them into a broken object); the one-line display
  // summary is derived from the parsed fields instead.
  const text = structured ? raw : clipSummary(raw)
  const handoff = {
    summary: text || clipSummary(`run ${run.stopReason ?? run.status ?? 'finished'}`),
    displaySummary: humanReportSummary(structured ?? raw) || clipSummary(`run ${run.stopReason ?? run.status ?? 'finished'}`),
  }
  if (Array.isArray(run.changedPaths) && run.changedPaths.length) handoff.changedPaths = [...run.changedPaths]
  if (typeof nextAction === 'string' && nextAction.trim()) handoff.nextAction = clipSummary(nextAction)
  run.handoff = handoff
}

/**
 * Link the merge request with the head commit it points at (P2 §2.2): a CI check can then tell whether a pipeline
 * belongs to this MR head. When the Ticket already carries a pipeline, its `headSha` is kept in sync too.
   * @param {any} [ticket]
   * @param {any} [mr]
   * @param {any} [options]
 */
function linkMergeRequest(ticket, mr, { mode, pending, headSha } = {}) {
  const sha = headSha ?? ticket.links?.commit
  const previous = ticket.links?.mergeRequest
  // A different MR is a new delivery. The previous merge's deployment, auto-merge, pipeline and verification describe
  // the old commit: kept, `autoMerge.state='merged'` would stop the new MR from ever merging, and a stale
  // `verification.merged=true` would report this delivery as accepted before it landed.
  const replaced = Boolean(previous?.iid) && Boolean(mr?.iid) && previous.iid !== mr.iid
  const kept = replaced
    ? Object.fromEntries(Object.entries(ticket.links ?? {})
      .filter(([key]) => !['deployment', 'autoMerge', 'pipeline', 'verification'].includes(key)))
    : (ticket.links ?? {})
  const mergeRequest = {
    ...(replaced ? {} : previous ?? {}),
    ...(mr ?? {}),
    ...(mode ? { mode } : {}),
    ...(pending !== undefined ? { pending } : {}),
    ...(sha ? { headSha: sha } : {}),
  }
  ticket.links = { ...kept, mergeRequest }
  if (sha && ticket.links?.pipeline) {
    ticket.links = { ...ticket.links, pipeline: { ...ticket.links.pipeline, headSha: sha } }
  }
}

/**
 * AC-04: open a merge request only after looking the source branch up. The create call may have succeeded before a
 * lost response, so a retry adopts the existing MR instead of opening a duplicate; a failed lookup is "unknown", never
 * "no MR exists". A duplicate error from a concurrent create is reconciled by the same looked-up state.
 */
async function openOrAdoptMergeRequest({ gitlab, sourceBranch, targetBranch, title, description, headSha, checkStop = () => {} }) {
  checkStop()
  let existing
  try {
    existing = await gitlab.listMergeRequests({ sourceBranch, state: 'all' })
  } catch (error) {
    throw new StageError('mr_lookup_failed',
      `cannot verify existing merge requests; refusing to create a duplicate: ${messageOf(error)}`)
  }
  checkStop()
  // An opened MR always covers this head (it picks the push up). A merged one only does while it still points at the
  // head — once the branch moved past the merge, its commits already reached the target and these newer ones need their
  // own MR, or the delivery can never land (a failure after the merge is exactly that case).
  const headOf = item => item?.sha ?? item?.diffRefs?.headSha
  const adopt = (existing ?? []).find(item => item.state === 'opened')
    ?? (existing ?? []).find(item => item.state === 'merged' && (!headSha || !headOf(item) || headOf(item) === headSha))
  if (adopt) return { mr: adopt, adopted: true }
  try {
    return { mr: await gitlab.createMergeRequest({ sourceBranch, targetBranch, title, description }), adopted: false }
  } catch (error) {
    // The create may have landed even though the response was lost; a re-query decides. A failed re-query stays an
    // error: nothing is created blindly on top of an unknown remote state.
    if (!/already exists|open merge request/i.test(messageOf(error))) throw error
    let opened
    try { opened = await gitlab.listMergeRequests({ sourceBranch, state: 'opened' }) }
    catch (lookupError) {
      throw new StageError('mr_lookup_failed',
        `cannot verify existing merge requests; refusing to create a duplicate: ${messageOf(lookupError)}`)
    }
    if (!opened?.[0]) throw error
    return { mr: opened[0], adopted: true }
  }
}

/**
 * The merge-request surface `openOrAdoptMergeRequest` needs, whichever host the repository lives on. GitHub has no MR
 * API: asking the GitLab client for one sent a PRIVATE-TOKEN to api.github.com, so the lookup ran unauthenticated and
 * the delivery stopped at `mr_lookup_failed` (rate limit) even though the branch was already pushed.
 */
function mergeRequestClientOf({ repo, token, makeGitlab, deps = /** @type {any} */ ({}) }) {
  if (!isGithubRepo(repo)) return makeGitlab({ baseUrl: repo.gitlab.baseUrl, project: repo.gitlab.project, token })
  const client = (deps.createGithubClient ?? createGithubClient)({ repo: repo.gitlab.project,
    token: token || process.env.GITHUB_TOKEN, fetchImpl: deps.fetchImpl })
  return {
    async listMergeRequests({ sourceBranch, state = 'all' } = /** @type {Record<string, any>} */ ({})) {
      const opened = state === 'opened' ? 'open' : state === 'merged' ? 'closed' : state === 'closed' ? 'closed' : 'all'
      return await client.listPullRequests({ sourceBranch, state: opened })
    },
    async createMergeRequest({ sourceBranch, targetBranch, title, description }) {
      return await client.createPullRequest({ title, head: sourceBranch, base: targetBranch, body: description })
    },
  }
}

/** Durable evidence that the branch reached the remote; a local commit alone is not a push. */
function pushEvidence(pushed, repo) {
  return { at: new Date().toISOString(), branch: pushed?.branch, sha: pushed?.sha,
    remote: repo?.gitlab?.baseUrl ?? null, mode: repo?.gitlab?.createMr === 'push' ? 'push' : 'api' }
}

/**
 * Read the worktree HEAD; a git failure is `undefined`, never a guessed SHA.
 * @param {any} [cwd]
 * @param {any} [deps]
 */
function headOf(cwd, deps = /** @type {any} */ ({})) {
  return (deps.headSha ?? headSha)(cwd).catch(() => undefined)
}

/**
 * Read origin/<branch>; an unreadable remote is `{ checked:false }`, never "absent" (AC-04).
 * @param {any} options
 */
function remoteHeadOf({ cwd, branch, deps = /** @type {any} */ ({}) }) {
  return (deps.remoteBranchSha ?? remoteBranchSha)({ cwd, branch }).catch(() => ({ checked: false }))
}

/** Retire the durable request once its result is confirmed, so a resume cannot replay it. */
function clearPushRequest(ticket) {
  if (!ticket.links?.pushRequest) return false
  const links = { ...ticket.links }
  delete links.pushRequest
  ticket.links = links
  return true
}

/** Save the confirmed push outcome (remote-visible progress) and retire the pending request. */
function recordPushDelivered(ticket, pushed, repo) {
  ticket.links = { ...ticket.links, ...(pushed?.sha ? { commit: pushed.sha } : {}), push: pushEvidence(pushed, repo) }
  clearPushRequest(ticket)
}

/**
 * AC-04: a remote action is persisted as a request *before* it runs and as a result *after* it returns. If the process
 * dies between the two, the request survives with no result; a resume must ask the remote what happened instead of
 * repeating the action (a duplicate push, or worse a duplicate MR). States:
 *   none      – nothing pending
 *   delivered – the remote already has this HEAD; push evidence written, request cleared
 *   stale     – the requested commit is remote but HEAD moved; evidence kept, the new HEAD still needs a push
 *   absent    – the remote is readable and does not have it; retrying is safe
 *   unknown   – the remote cannot be read; the caller must not retry blindly
 */
async function reconcilePendingPush({ ticket, cwd, branch, head, repo, deps = /** @type {any} */ ({}), persist }) {
  const request = ticket.links?.pushRequest
  if (!request || typeof request !== 'object') return { state: 'none' }
  // Always ask the remote first: even a request previously marked `not-visible` may have landed during a replication
  // delay, and treating that as absent would push the same commit again.
  const remote = await remoteHeadOf({ cwd, branch, deps })
  if (!remote.checked) {
    ticket.links = { ...ticket.links, pushRequest: { ...request, state: 'unknown', checkedAt: new Date().toISOString() } }
    await persist().catch(() => {})
    return { state: 'unknown', request: ticket.links.pushRequest }
  }
  if (head && remote.sha === head) {
    const pushed = { pushed: true, branch, sha: head, reconciled: true }
    recordPushDelivered(ticket, pushed, repo)
    await persist().catch(() => {})
    return { state: 'delivered', pushed }
  }
  if (request.sha && remote.sha === request.sha) {
    // The requested commit reached the remote but HEAD has moved since: keep the evidence and still push the new HEAD.
    recordPushDelivered(ticket, { pushed: true, branch, sha: request.sha, reconciled: true }, repo)
    await persist().catch(() => {})
    return { state: 'stale' }
  }
  clearPushRequest(ticket)
  await persist().catch(() => {})
  return { state: 'absent', remote }
}

/**
 * Record → push → confirm, shared by the normal delivery and the manual publish. A lost response is reconciled from the
 * remote SHA; an unreadable remote leaves `unknown` and throws instead of pushing again (AC-04).
 */
async function deliverPush({ ticket, cwd, branch, repo, deps = /** @type {any} */ ({}), persist, pushOptions = [],
  forceWithLease = false, checkStop = () => {} }) {
  checkStop()
  const requestSha = await headOf(cwd, deps)
  checkStop()
  const mode = repo?.gitlab?.createMr === 'push' ? 'push' : 'api'
  ticket.links = { ...ticket.links, pushRequest: { at: new Date().toISOString(), branch, sha: requestSha, mode, state: 'requested' } }
  await persist()
  let result
  try {
    result = await (deps.pushBranch ?? pushBranch)({ cwd, branch, featurePrefix: repo.featurePrefix, pushOptions, forceWithLease })
  } catch (error) {
    const remote = await remoteHeadOf({ cwd, branch, deps })
    if (remote.checked && requestSha && remote.sha === requestSha) {
      // The remote already has this exact commit: the push succeeded and only its response was lost.
      result = { pushed: true, branch, sha: requestSha, reconciled: true }
    } else {
      ticket.links = { ...ticket.links, pushRequest: { ...ticket.links.pushRequest,
        state: remote.checked ? 'not-visible' : 'unknown', ...(remote.sha ? { remoteSha: remote.sha } : {}),
        error: messageOf(error), checkedAt: new Date().toISOString() } }
      await persist().catch(() => {})
      throw new StageError('push_failed', remote.checked
        ? `push failed and origin/${branch} does not contain HEAD: ${messageOf(error)}`
        : `push failed and the remote state is unknown (not re-pushed blindly): ${messageOf(error)}`)
    }
  }
  recordPushDelivered(ticket, result, repo)
  await persist()
  return result
}

/**
 * Mark the run finished: completion time, handoff and the Ticket-level status activity.
 * @param {any} options
 */
function markRunComplete({ run, ticket, to, summary, detail, nextAction }) {
  const at = new Date().toISOString()
  run.completedAt = at
  writeHandoff(run, { summary: summary ?? run.worker?.text ?? run.error, nextAction })
  if (to) {
    addActivity(ticket, { kind: 'status', actorKind: 'system', from: 'working', to,
      detail: detail ?? `run ${run.stopReason ?? run.status}`, at, refs: { runId: run.id } })
  }
}

/** Refuse to continue a resumed/published run whose Ticket has a pending stop request (AC-03). */
function assertNotStopped(engine, ticketId) {
  const stopped = engine?.disposed === true || (typeof engine?.isStopRequested === 'function'
    ? engine.isStopRequested(ticketId)
    : Boolean(engine?.state?.tickets?.[ticketId]?.stopRequested))
  if (stopped) throw new StageError('stopped', 'stop requested by an operator')
}

/** Configured repair policy of one gate: only an explicit 'auto_repair' opts in (default manual). */
const onFailOf = gate => (gate?.onFail === 'auto_repair' ? 'auto_repair' : 'manual')

/** Method checks as acceptance plan entries (only when method gates are enabled). */
function methodAcceptancePlan({ repo, config, contract }) {
  const plan = methodGatePlanOf({ repo, config, contract })
  if (!plan.enabled) return []
  return plan.checks.map(item => ({
    id: item.name,
    name: item.name,
    required: item.invalid ? true : plan.mode !== 'shadow',
    verifierType: 'program',
    command: item.command,
    onFail: 'manual',
    ...(plan.mode === 'shadow' && !item.invalid ? { shadow: true } : {}),
  }))
}

/** Round plan from the repository gates (frozen `program` verifier only) plus enabled method checks. */
function acceptancePlan(repo, config, contract) {
  return [...(repo.gates ?? []).map(gate => ({
    id: gate.name,
    name: gate.name,
    required: gate.required !== false,
    verifierType: 'program',
    command: gate.command,
    onFail: onFailOf(gate),
  })), ...methodAcceptancePlan({ repo, config, contract })]
}

/** One check for one gate result; a gate that never ran stays `skipped`. */
export function evidenceMissing(spec, result) {
  if (!spec?.requireOutput) return false
  const marker = spec.requireOutput
  if (result?.markerSeen === true) return false
  if (result?.markerSeen === false) return true
  return !String(result?.output ?? '').includes(marker)
}

function acceptanceCheck(gate, result) {
  const onFail = onFailOf(gate)
  if (!result) {
    return { id: recordId('chk'), name: gate.name, required: gate.required !== false, verifierType: 'program', onFail,
      status: 'skipped' }
  }
  const check = /** @type {any} */ (checkFromGate(gate, { exitCode: result.exitCode, timedOut: result.timedOut,
    durationMs: result.durationMs, output: result.output }))
  check.onFail = onFail
  if (gate.shadow === true) {
    check.required = false
    check.shadow = true
    if (check.status === 'failed' || check.status === 'errored') {
      check.status = 'skipped'
      check.note = 'shadow mode: non-blocking'
    }
    return check
  }
  // A timed-out gate or one whose command could not start is an infrastructure error, not a failing gate.
  if (result.timedOut || result.exitCode === 127) check.status = 'errored'
  const missingEvidence = evidenceMissing(gate, result)
  if (missingEvidence) {
    check.status = 'failed'
    check.note = `missing evidence: ${gate.requireOutput}`
  }
  return check
}

/** Checks of the current round: every planned gate, with the evidence collected so far. */
function acceptanceChecks(repo, gates, config, contract) {
  const byName = new Map((gates ?? []).map(gate => [gate.name, gate]))
  const methodSpecs = methodAcceptancePlan({ repo, config, contract })
  const specs = [
    ...(repo.gates ?? []).map(gate => ({ gate, name: gate.name })),
    ...methodSpecs.map(gate => ({ gate, name: gate.name })),
  ]
  return specs.map(({ gate, name }) => acceptanceCheck(gate, byName.get(name)))
}

/** Completed-round status: a failed check wins over an errored one; everything else delivered. */
function roundStatusOf(checks) {
  if (checks.some(check => check.status === 'failed')) return 'failed'
  if (checks.some(check => check.status === 'errored')) return 'errored'
  return 'delivered'
}

/**
 * Append one acceptance round after the gate phase. `outcome`: 'completed' (gates ran to the end),
 * 'parked' (the round stays verifying for the human decision) or 'errored' (the dependency bootstrap broke).
 */
/**
 * @param {any} options
 */
async function recordAcceptanceRound({ engine, ticket, run, repo, gates, outcome, repair, config, contract }) {
  if (!runIsCurrent(engine, run)) return undefined
  const acceptance = await ensureStore(engine, 'acceptance', AcceptanceStore)
  if (!acceptance || typeof acceptance.update !== 'function' || !runIsCurrent(engine, run)) return undefined
  const now = new Date().toISOString()
  const plan = acceptancePlan(repo, config, contract)
  const checks = acceptanceChecks(repo, gates, config, contract)
  const round = /** @type {any} */ ({
    id: recordId('acc'),
    roundIndex: 0,
    runId: run.id,
    trigger: run.trigger ?? 'manual',
    status: 'verifying',
    startedAt: run.startedAt ?? now,
    plan,
    checks,
    // Automatic repair summary of the run that produced this round (0/0/none when the path never repairs).
    repair: { attempts: repair?.attempts ?? 0, max: repair?.max ?? 0, status: repair?.status ?? 'none' },
    // AC-SDLC-039: the round names the candidate those gates ran on, so the evidence and the diff point at one tree.
    ...(run.candidate?.id ? { candidate: run.candidate.id } : {}),
    ...(run.candidate?.commit ? { candidateCommit: run.candidate.commit } : {}),
  })
  if (outcome === 'completed') {
    round.status = roundStatusOf(checks)
    round.completedAt = now
  } else if (outcome === 'errored') {
    round.status = 'errored'
    round.completedAt = now
  }
  try {
    return await acceptance.update(ticket.id, (record) => {
      round.roundIndex = (Array.isArray(record.rounds) ? record.rounds.length : 0) + 1
      record.rounds = [...(Array.isArray(record.rounds) ? record.rounds : []), round].slice(-50)
      if (!['accepted', 'rejected', 'closed'].includes(record.status)) {
        record.status = round.status === 'delivered' ? 'delivered' : round.status === 'errored' ? 'errored' : 'verifying'
      }
      return record
    }, { requirement: ticket.title })
  } catch { return undefined }
}

/**
 * `release` of a parked gate: the checks that failed are skipped with a note, the round is completed.
 * @param {any} options
 */
async function releaseAcceptanceRound({ engine, ticket, run, note }) {
  if (!runIsCurrent(engine, run)) return undefined
  const acceptance = await ensureStore(engine, 'acceptance', AcceptanceStore)
  if (!acceptance || typeof acceptance.update !== 'function' || !runIsCurrent(engine, run)) return undefined
  const now = new Date().toISOString()
  try {
    return await acceptance.update(ticket.id, (record) => {
      const rounds = Array.isArray(record.rounds) ? record.rounds : []
      let index = -1
      for (let cursor = rounds.length - 1; cursor >= 0; cursor -= 1) {
        if (rounds[cursor].runId === run.id) { index = cursor; break }
      }
      if (index < 0) {
        for (let cursor = rounds.length - 1; cursor >= 0; cursor -= 1) {
          if (rounds[cursor].status === 'verifying') { index = cursor; break }
        }
      }
      if (index < 0) return record
      const round = { ...rounds[index] }
      round.checks = (Array.isArray(round.checks) ? round.checks : []).map(check =>
        check.status === 'failed' || check.status === 'errored'
          ? { ...check, status: 'skipped', note: 'released by human' } : check)
      round.status = roundStatusOf(round.checks)
      round.completedAt = round.completedAt ?? now
      rounds[index] = round
      record.rounds = rounds
      if (!['accepted', 'rejected', 'closed'].includes(record.status)) {
        record.status = round.status === 'delivered' ? 'delivered' : 'verifying'
      }
      return record
    })
  } catch { return undefined }
}

/** The readable Run ledger: load an unloaded store, but keep bare read-only test doubles that need no disk. */
async function runLedgerOf(engine) {
  const existing = engine?.operations
  if (existing && (typeof existing.get === 'function' || typeof existing.all === 'function'
    || typeof existing.list === 'function')) {
    if (existing.loaded === false && typeof existing.load === 'function') {
      try { return await ensureStore(engine, 'operations', OperationStore) } catch { return existing }
    }
    return existing
  }
  try { return await ensureStore(engine, 'operations', OperationStore) } catch { return undefined }
}

/** The full run a Ticket points at (operation ledger first; the state document may only hold the index row). */
export async function runOf(engine, ticket) {
  if (!ticket?.runId) return undefined
  const operations = await runLedgerOf(engine)
  if (operations && typeof operations.get === 'function') {
    try {
      const stored = operations.get(ticket.runId)
      if (stored) return stored
    } catch { /* fall back to the state index */ }
  }
  return (engine.state?.runs ?? []).find(item => item.id === ticket?.runId)
}

/** Every recorded Run for one Ticket, newest first; the full ledger overrides its thin index row by id. */
export async function runsOfTicket(engine, ticketId) {
  if (!engine || !ticketId) return []
  let ledgerRuns = []
  const operations = await runLedgerOf(engine)
  if (operations) {
    try {
      if (typeof operations.all === 'function') ledgerRuns = operations.all()
      if (!Array.isArray(ledgerRuns) || !ledgerRuns.length) {
        if (typeof operations.list === 'function') ledgerRuns = operations.list({ ticketId, limit: 200 })
      }
    } catch { ledgerRuns = [] }
    if (!Array.isArray(ledgerRuns)) ledgerRuns = []
  }
  return mergeRunLedgers(ledgerRuns, engine.state?.runs)
    .filter(run => run?.ticketId === ticketId)
    .sort((left, right) => String(right.startedAt ?? '').localeCompare(String(left.startedAt ?? '')))
}

/**
 * AC-FIX-RUNTIME-02：未核对的原运行退出阻塞启动新运行；核对记录（ticket.links.runChecks[runId]）存在后放行。
 * 只用于启动新运行；resume / publish 对不可恢复中断运行的拒绝保持不变。
 */
export function unverifiedStartBlock(ticket, run) {
  if (!run) return undefined
  if (ticket?.links?.runChecks?.[run.id]) return undefined
  const oldInterrupted = run.status === 'interrupted' && run.interruption?.canResume === false
  if (!oldInterrupted && !runNeedsExitVerification(run, ticket)) return undefined
  return { runId: run.id ?? ticket?.runId ?? null,
    reason: run.interruption?.reason ?? run.stopReason ?? 'exit_not_confirmed' }
}

/**
 * The session a human rerun should continue, or '' for a cold start.
 *
 * A person rerunning a Ticket means "keep going from what you did", and the previous run already read this worktree —
 * its Ticket body alone cannot carry why it wrote the code that way. Automatic dispatch still starts cold: a dispatch
 * is not somebody saying "continue". Empty when there is no previous run, when it ran on another backend (the two
 * session formats are not interchangeable), or when the conversation is gone from disk — `--resume` of a missing
 * Claude session fails the whole turn, so the decision is made before the worker starts.
 * @param {{previousRun?: any, backend: string, log?: (line: string) => void,
 *   exists?: (sessionId: string) => boolean}} options
 * @returns {string}
 */
export function continuationOf({ previousRun, backend, log = () => {}, exists = claudeSessionExists }) {
  const worker = previousRun?.worker
  if (backend === 'codex' || worker?.backend !== backend) return ''
  const sessionId = typeof worker.sessionId === 'string' ? worker.sessionId.trim() : ''
  if (!sessionId) return ''
  if (backend === 'claude' && !exists(sessionId)) {
    log(`executor: session ${sessionId} of run ${previousRun?.id ?? '?'} has no conversation on disk; starting a new one`)
    return ''
  }
  return sessionId
}

/** Newest-first most recent resumable run (interrupted by a restart, or stopped by a person) of one Ticket. */
const RESUMABLE_RUN_STATUSES = new Set(['interrupted', 'stopped'])
async function resumableRunOf(engine, ticket) {
  const operations = await ensureStore(engine, 'operations', OperationStore)
  if (operations && typeof operations.get === 'function') {
    if (ticket.runId) {
      const preferred = operations.get(ticket.runId)
      if (RESUMABLE_RUN_STATUSES.has(preferred?.status)) return preferred
    }
    if (typeof operations.list === 'function') {
      const found = operations.list({ ticketId: ticket.id, limit: 20 })
        .find(run => RESUMABLE_RUN_STATUSES.has(run.status))
      if (found) return found
    }
  }
  const runs = (engine.state?.runs ?? []).filter(run => run.ticketId === ticket.id)
  if (ticket.runId) {
    const preferred = runs.find(run => run.id === ticket.runId)
    if (RESUMABLE_RUN_STATUSES.has(preferred?.status)) return preferred
  }
  return runs
    .slice()
    .sort((left, right) => String(right.startedAt ?? '').localeCompare(String(left.startedAt ?? '')))
    .find(run => RESUMABLE_RUN_STATUSES.has(run.status))
}

/** The repository configuration a run actually executed with (AC-10: survives a later config edit). */
function repoSnapshot(repo) {
  if (!repo) return undefined
  return {
    id: repo.id,
    name: repo.name,
    kind: repo.kind,
    enabled: repo.enabled !== false,
    repo: repo.repo,
    baseBranch: repo.baseBranch,
    targetBranch: repo.gitlab?.targetBranch,
    project: repo.gitlab?.project,
    verifyMode: repo.verifyMode,
    acceptance: repo.acceptance,
    createMr: repo.gitlab?.createMr,
    ci: repo.gitlab?.ci !== false,
    gateNames: Array.isArray(repo.gates) ? repo.gates.map(gate => gate.name) : [],
  }
}

/** Env for repository commands: scripts can scope their work to the objects this Ticket actually mentions. */
function ticketEnvOf(ticket, repo) {
  return {
    SUPERAGENT_TICKET_ID: ticket.id,
    SUPERAGENT_TICKET_TITLE: String(ticket.title ?? ''),
    SUPERAGENT_TICKET_BODY: String(ticket.body ?? ''),
    SUPERAGENT_REPO_ID: String(repo.id ?? ''),
  }
}

/**
 * Step logger + atomic persist shared by every run. Each step refreshes `leaseAt` and the checkpoint (reconcile /
 * resume evidence); each persist writes the full operation to the external ledger and the index row to the state doc.
 */
function createRunRecorder({ engine, ticket, ticketId, run, log = /** @type {(line: string) => void} */ (() => {}), label = 'executor', isCurrent = lifecycleOf(engine) }) {
  if (isCurrent.isReplaced()) throw Object.assign(new StageError('stopped', '引擎生命周期已变化：旧执行动作不能继续',
    { code: 'executor.lifecycle-replaced' }), { httpStatus: 409 })
  RUN_LIFECYCLES.set(run, isCurrent)
  const step = (name, detail) => {
    const at = new Date().toISOString()
    /** @type {any[]} */
    const steps = run.steps ?? []
    run.steps = steps
    steps.push({ name, at, ...detail })
    run.leaseAt = at
    run.checkpoint = checkpointOf(run, name, detail ?? {}, at)
    log(`${label} ${ticketId}: ${name}${detail && detail.state ? ` ${detail.state}` : ''}`)
  }
  const persist = async () => {
    // A plugin reload may stop this engine while the run is in flight: `reconcile()` already marked it interrupted in
    // the document the next engine loaded, and writing this stale whole-document copy would undo that (D2-05).
    if (!isCurrent()) return
    const operations = await ensureStore(engine, 'operations', OperationStore)
    if (!isCurrent()) return
    if (operations) await operations.save(run)
    if (!isCurrent()) return
    await engine.state.atomic((doc) => {
      if (!isCurrent()) throw new StageError('stopped', 'engine lifetime ended before state persistence')
      // The in-flight copy predates any automation/updatedAt edit; only the run's own fields may win over the
      // document (otherwise flipping a schedule during a run silently reverts it on the next persist).
      const { automation: _staleAutomation, updatedAt: _staleUpdatedAt, ...runFields } = ticket
      doc.tickets[ticketId] = { ...doc.tickets[ticketId], ...runFields, updatedAt: new Date().toISOString() }
      // The ledger holds the full operation; the state document keeps only the light index row. Without a ledger
      // (bare test engine) the full run stays in the state document so the resume paths keep working.
      const entry = operations ? summarizeRun(run) : run
      doc.runs = [entry, ...(doc.runs ?? []).filter(item => item.id !== run.id)].slice(0, 100)
    })
  }
  return { step, persist }
}

/**
 * Failed gates of one gate phase, joined with their repository configuration (onFail / repairHint).
 * @param {any} options
 */
function failedGatesOf({ repo, gatePhase }) {
  const configured = new Map((repo.gates ?? []).map(gate => [gate.name, gate]))
  return (gatePhase.gates ?? [])
    .filter(item => item.exitCode !== 0 || item.missingEvidence === true)
    .map(item => ({ name: item.name, command: item.command, exitCode: item.exitCode,
      timedOut: item.timedOut === true, durationMs: item.durationMs, output: item.output,
      gate: configured.get(item.name) ?? {} }))
}

/** A timed-out gate or one whose command could not start is an infrastructure error: never auto-repaired. */
const isErroredGate = failure => failure?.timedOut === true || failure?.exitCode === 127

/**
 * Repair worker task: the original worker task plus the failed gate evidence and the configured repair hint.
 * @param {any} options
 */
function repairTaskOf({ task, failures }) {
  const lines = ['', '上一轮闸门失败，请只修复下列问题：不要提交、不要推送、不要合并，也不要运行导出/部署脚本。']
  for (const failure of failures) {
    lines.push('', `闸门 ${failure.name}：exit ${failure.exitCode}${failure.timedOut ? '（超时）' : ''}`)
    const output = String(failure.output ?? '')
    if (output) lines.push('失败输出（末尾 4000 字）：', output.slice(-4000))
    if (failure.gate?.repairHint) lines.push(`修复提示：${failure.gate.repairHint}`)
  }
  return `${task}\n${lines.join('\n')}`
}

/**
 * Resolve symlinks for the deepest existing ancestor of a path, then re-append the segments that do not exist yet.
 * `realpath` alone rejects a configured gate directory the worker is about to create; a string-only prefix check misses
 * a symlink created inside the worktree (review P1 AC-10).
 */
async function realCandidate(path) {
  let current = resolve(path)
  const suffix = []
  for (;;) {
    try {
      return join(await realpath(current), ...suffix)
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(path)
      suffix.unshift(basename(current))
      current = parent
    }
  }
}

/** True when `candidate` really lives under `root` after symlinks are resolved on both sides. */
export async function insideRealRoot(root, candidate) {
  const realRoot = await realCandidate(root)
  const real = await realCandidate(candidate)
  return real === realRoot || real.startsWith(`${realRoot}${sep}`)
}

/**
 * The dependency bootstrap a fresh worktree needs before the frontend gate can run. Shared by the run gates, a gate
 * resume, publish and the integration candidate's independent verification: publish used to skip it, so the frontend
 * gate failed on a checkout without node_modules at the very step before the commit.
 * → {} when nothing was needed or it succeeded | { error } with code `stopped` / `bootstrap_failed`
 */
export async function runGateBootstrap({ repo, config, command, cwd, dryRun, step, signal }) {
  const gateNames = (repo.gates ?? []).map(gate => gate.name)
  if (!gateNames.includes('frontend')) return {}
  step('bootstrap:pnpm', { state: 'running', command: 'pnpm install --frozen-lockfile' })
  const bootstrap = await command('pnpm install --frozen-lockfile', { cwd, timeoutMs: config.executor.gateTimeoutMs, signal })
  if (bootstrap.aborted) {
    // The step was opened as `running`; a stop leaves it there forever unless the terminal state is recorded, which
    // made an interrupted bootstrap look like it was still installing to anything reading the run record.
    step('bootstrap:pnpm', { state: 'stopped', aborted: true, exitCode: bootstrap.exitCode,
      detail: 'stop requested during pnpm bootstrap' })
    return { error: { code: 'stopped', message: 'stop requested during pnpm bootstrap' } }
  }
  if (bootstrap.exitCode !== 0 && dryRun) {
    // A dry run rehearses the gates, it does not bootstrap a toolchain: a dependency install that cannot run (no
    // pnpm, no lockfile, no network) is carried into the verdict as a warning, and a gate that then misses its
    // node_modules fails as an ordinary gate failure — a human decision — instead of killing the run with a fatal
    // `bootstrap_failed` the operator can only fix by editing live.json.
    step('bootstrap:pnpm', { state: 'warn', exitCode: bootstrap.exitCode,
      detail: 'dry run: dependency install failed, gates run anyway' })
    return {}
  }
  step('bootstrap:pnpm', { state: bootstrap.exitCode === 0 ? 'ok' : 'failed', exitCode: bootstrap.exitCode })
  if (bootstrap.exitCode !== 0) {
    return { error: { code: 'bootstrap_failed', message: `pnpm install failed (exit ${bootstrap.exitCode})` } }
  }
  return {}
}

/**
 * Run every gate of the repository on the worktree and collect the evidence. Returns `{ gates, failure }` when a gate
 * fails (the caller parks the run for a human) and `{ gates, error }` when the dependency bootstrap itself broke (a
 * fatal bootstrap_failed, not a human gate decision). A fresh worktree has no node_modules, so the frontend gate needs
 * a pnpm install first — the same condition applies to executeTicket and to a `resume retry`.
 */
async function runGatePhase({ repo, config, contract = undefined, command, cwd, paths, dryRun, step, signal, checkStop = () => {},
  ticket, runId }) {
  checkStop()
  const commands = gateCommands(repo, config)
  const gateNames = (repo.gates ?? []).map(gate => gate.name)
  const gates = []
  const bootstrap = await runGateBootstrap({ repo, config, command, cwd, dryRun, step, signal })
  checkStop()
  if (bootstrap.error) return { gates, error: bootstrap.error }
  for (const name of gateNames) {
    const spec = commands[name]
    if (!spec) continue
    // A fresh worktree has untracked new files; `--changed`-style git diff would miss them. Passing the executor's
    // own changed-path list makes the gate validate exactly what the worker changed.
    const gateCommand = gateCommandFor(spec, { paths, dryRun })
    // A configured gate directory must stay inside the worktree. live-json.js rejects escapes at save time; this is
    // the runtime backstop for a config file edited by hand or a symlink that appeared later.
    const root = resolve(cwd)
    const gateCwd = spec.cwd ? resolve(root, spec.cwd) : root
    if (!(await insideRealRoot(root, gateCwd))) {
      return { gates, error: { code: 'invalid_gate_cwd', message: `gate ${name} cwd escapes the worktree: ${spec.cwd}` } }
    }
    checkStop()
    step(`gate:${name}`, { state: 'running', command: gateCommand, ...(spec.cwd ? { cwd: spec.cwd } : {}) })
    const observer=repo?.specs?.kind==='ac-table' && repo.workflow?.execution && ['backend','frontend'].includes(name)
      ? await testIndex(cwd,name).then(testObserver).catch(()=>null) : null
    const result = await command(gateCommand, { cwd: gateCwd, timeoutMs: spec.timeoutMs, signal, ...(observer ? {observer} : {}),
      ...(spec.requireOutput ? { requireOutput: spec.requireOutput } : {}) })
    if (result.aborted) {
      step(`gate:${name}`, { state: 'stopped', aborted: true, exitCode: result.exitCode,
        detail: `stop requested during gate ${name}` })
      return { gates, error: { code: 'stopped', message: `stop requested during gate ${name}` } }
    }
    checkStop()
    const missingEvidence = evidenceMissing(spec, result)
    gates.push({ name, command: gateCommand, at: new Date().toISOString(),
      ...(observer ? {passedTests:observer.passed()} : {}),
      state: result.exitCode === 0 && !missingEvidence ? 'passed' : 'failed',
      exitCode: result.exitCode, timedOut: result.timedOut, durationMs: result.durationMs,
      output: result.output, ...(typeof result.markerSeen === 'boolean' ? { markerSeen: result.markerSeen } : {}),
      ...(missingEvidence ? { missingEvidence: true } : {}), ...(dryRun ? { dryRun: true } : {}) })
    step(`gate:${name}`, { state: result.exitCode === 0 && !missingEvidence ? 'ok' : 'failed', exitCode: result.exitCode,
      timedOut: result.timedOut, durationMs: result.durationMs,
      ...missingEvidence ? { detail: `missing evidence: ${spec.requireOutput}` } : {} })
    if (result.exitCode !== 0 || missingEvidence) {
      return { gates, failure: { name, command: gateCommand, exitCode: result.exitCode, timedOut: result.timedOut,
        durationMs: result.durationMs, output: result.output } }
    }
  }
  // Method gates run after the repository gates so trace can consume declared acIds gate results from this phase.
  const methodPhase = await runMethodGatePhase({ repo, config, contract, root: cwd, gateResults: gates, command, step,
    signal, checkStop, dryRun, ticket, runId })
  gates.push(...methodPhase.results)
  if (methodPhase.failure) return { gates, failure: methodPhase.failure }
  return { gates }
}

/**
 * Park a run on a failed gate: a human decides through resumeTicket; nothing is committed or pushed.
 * @param {any} options
 */
async function parkOnGateFailure({ ticket, run, failure, paths, step, persist, repairError }) {
  const at = new Date().toISOString()
  run.gates = run.gates ?? []
  run.status = 'waiting_for_human'
  run.stopReason = 'gate_failed'
  run.errorCode = 'gate_failed'
  run.pendingGate = {
    name: failure.name,
    command: failure.command,
    exitCode: failure.exitCode,
    timedOut: failure.timedOut === true,
    ...Number.isFinite(failure.durationMs) ? { durationMs: failure.durationMs } : {},
    outputTail: String(failure.output ?? ''),
    changedPaths: [...paths],
    ...repairError ? { repairError: clipSummary(String(repairError)).slice(0, 500) } : {},
    at,
  }
  ticket.status = 'gate-blocked'
  ticket.pendingGate = run.pendingGate
  ticket.updatedAt = at
  const assignment = ticket.assignments?.at(-1)
  if (assignment) {
    assignment.report = { state: 'waiting', text: `等待人工处理闸门 ${failure.name}`, at,
      textI18n: { code: 'executor.gate-wait', values: { gate: String(failure.name) } } }
  }
  addActivity(ticket, { kind: 'gate', actorKind: 'system', from: 'working', to: 'gate-blocked',
    detail: `闸门 ${failure.name} 未通过 (exit ${failure.exitCode}${failure.timedOut ? ', timeout' : ''})`,
    at, refs: { runId: run.id } })
  step('awaiting-human', { state: 'waiting', gate: failure.name })
  await persist()
}

// Run failure codes that are weather, not a bad change: the worker died, timed out or crashed. They are only retried
// when `executor.autoRetry` is on; `worker_lost` is retried regardless (it always was).
const AUTO_RETRY_CODES = new Set(['timeout', 'worker_failed', 'agent_action_invalid','team_outputs_missing'])

/** The executor config a failure should judge retryability by; an unreadable engine never turns a failure into a retry. */
function executorConfigOf(engine) {
  try { return engine?.readConfig?.().config?.executor ?? {} } catch { return {} }
}

/**
 * Shared catch body: mark the run/Ticket failed and record the contract stopReason/errorCode pair.
 * @param {any} options
 */
function failRun({ run, ticket, error, step, engine }) {
  const message = messageOf(error)
  const code = error instanceof StageError ? error.code : (run.errorCode ?? 'error')
  // A worker that vanished is infrastructure, not a bad change: keep the worktree and leave the Ticket retryable so a
  // fresh run can resume on the same branch instead of the executor waiting on a `working` Ticket forever.
  // A worker timeout/crash gets the same treatment when the operator opted into `executor.autoRetry`: the worktree
  // (and the worker session) survive, so the scheduler can continue the work instead of parking the Ticket for a person.
  // The attempt counter lives on the Ticket so a looping failure stops at `autoRetryMax` rather than retrying forever.
  const executorConfig = executorConfigOf(engine)
  const retryLimit = Number.isFinite(executorConfig.autoRetryMax)
    ? Math.max(0, Math.floor(executorConfig.autoRetryMax))
    : 2
  const attempts = Number(ticket.autoRetry?.attempts) || 0
  const retryable = code === 'worker_lost'
    || (executorConfig.autoRetry === true && AUTO_RETRY_CODES.has(code) && attempts < retryLimit)
  if (retryable && code !== 'worker_lost') {
    // The retry budget is consumed when a retry is *dispatched* (see engine.retryTick), not here: a failure only
    // records which run the retry should continue.
    ticket.autoRetry = { ...(ticket.autoRetry ?? {}), attempts, max: retryLimit, runId: run.id, at: new Date().toISOString() }
  }
  // A stop request addressed the run that just ended; leaving it armed made the next run stop in `checkStop` before it
  // did any work (only the stopped path cleared it through confirmStopOnAuthoritative).
  const stateTicket = runIsCurrent(engine, run) ? engine?.state?.tickets?.[ticket.id] : undefined
  if (ticket.stopRequested || stateTicket?.stopRequested) {
    delete ticket.stopRequested
    if (stateTicket) {
      engine?.clearStopRequest?.(ticket.id)
      delete stateTicket.stopRequested
    }
  }
  const i18n = error?.i18n?.code ? error.i18n : null
  run.status = 'failed'
  run.error = message
  if (i18n) run.errorI18n = i18n
  else delete run.errorI18n
  run.stopReason = code
  run.errorCode = code
  ticket.status = retryable || code === 'backend_quota' ? 'ready' : 'failed'
  ticket.updatedAt = new Date().toISOString()
  const assignment = ticket.assignments?.at(-1)
  if (assignment) {
    assignment.state = 'ended'
    assignment.endedAt = ticket.updatedAt
    assignment.report = { state: 'failed', text: message.slice(0, 2000), at: ticket.updatedAt,
      ...(i18n ? { textI18n: i18n } : {}) }
  }
  step('error', { state: 'failed', message, ...(retryable ? { retryable: true } : {}) })
  if (retryable) {
    addActivity(ticket, { kind: 'run', actorKind: 'system',
      detail: code === 'worker_lost'
        ? 'worker 失联：run 判失败，工单保持可重试并保留 worktree'
        : `run 失败（${code}）：自动重试排队中（已用 ${attempts}/${retryLimit}），保留 worktree`,
      refs: { runId: run.id } })
  }
  markRunComplete({ run, ticket, to: ticket.status, summary: message, detail: `run failed: ${code}${retryable ? ' (retryable)' : ''}` })
}

/**
 * Record a stop confirmation on the authoritative Ticket and clear the durable request there. `persist()` merges the
 * captured ticket into a *fresh* copy of the state entry, so deleting `stopRequested` only on the captured object
 * leaves the request armed and the panel stuck on "正在停止" (review P1 AC-03).
 */
function confirmStopOnAuthoritative(engine, ticketId, ticket, run, at = new Date().toISOString()) {
  const stateTicket = runIsCurrent(engine, run) ? engine?.state?.tickets?.[ticketId] : undefined
  const requested = stateTicket?.stopRequested && typeof stateTicket.stopRequested === 'object'
    ? stateTicket.stopRequested
    : (ticket?.stopRequested && typeof ticket.stopRequested === 'object' ? ticket.stopRequested : {})
  ticket.stop = { ...requested, confirmedAt: at, runId: run.id }
  delete ticket.stopRequested
  if (stateTicket) {
    engine?.clearStopRequest?.(ticketId)
    delete stateTicket.stopRequested
  }
  return ticket.stop
}

/**
 * AC-03/04: one stop finalisation shared by the first run, a gate resume and a checkpoint resume. Confirming a stop
 * must clear the durable request, record the confirmation and the resumable worktree, and freeze the stopped round as
 * evidence — otherwise the panel keeps showing "正在停止" after the child already exited.
 */
async function finalizeStoppedRun({ engine, ticket, run, repo, step, persist, detail, exitConfirmed = true, textI18n = undefined }) {
  const at = new Date().toISOString()
  run.exitConfirmed = exitConfirmed
  const status = exitConfirmed ? 'stopped' : 'interrupted'
  run.status = status
  run.stopReason = status
  let stoppedStatus = 'ready'
  if (exitConfirmed) {
    run.stoppedAt = at
    // The stop request may only exist on the authoritative record after a persist.
    confirmStopOnAuthoritative(engine, ticket.id, ticket, run, at)
    // D-06: a goal stop marks the request terminal; the Ticket lands on `stopped` instead of lingering in `ready`.
    if (ticket.stop?.terminal === true) { stoppedStatus = 'stopped'; ticket.stage = 'done' }
  } else {
    run.interruption = { canResume: false, interruptedAt: at, reason: 'worker exit not confirmed' }
    if (runIsCurrent(engine, run)) engine.clearStopRequest?.(ticket.id)
    delete ticket.stopRequested
  }
  ticket.status = stoppedStatus
  ticket.updatedAt = at
  const assignment = ticket.assignments?.at(-1)
  if (assignment) {
    assignment.state = 'ended'
    assignment.endedAt = at
    const reportI18n = exitConfirmed ? { code: 'executor.stop-confirmed' } : textI18n
    assignment.report = { state: status, text: exitConfirmed ? '已按人工请求停止；工作树与已完成步骤保留' : detail, at,
      ...(reportI18n ? { textI18n: reportI18n } : {}) }
  }
  step('stop', { state: exitConfirmed ? 'ok' : 'interrupted', message: exitConfirmed ? 'stopped by an operator' : detail, at,
    phase: detail?.phase ?? run.checkpoint?.phase, worktree: run.worktree, branch: run.branch,
    baseSha: run.baseSha, changedPaths: run.changedPaths })
  addActivity(ticket, { kind: 'run', actorKind: 'human', detail, at, refs: { runId: run.id } })
  await persist().catch(() => {})
  // The stopped round is evidence too: the next round must be comparable even after the worktree is gone.
  await recordDeliveryEvidence({ engine, ticket, run, repo })
}

/**
 * Freeze the delivered patch next to the state directory (`patches/<ticketId>.patch`), so "what changed" survives the
 * worktree cleanup that follows acceptance. Best-effort: a failed write loses the view, never the delivery. One file per
 * Ticket, overwritten by the newest round — the bounded evidence rounds keep the older ones.
 * ponytail: newest patch only, add per-round files if an operator needs to diff round 2 against round 3.
 */
async function savePatch(engine, ticketId, text) {
  if (!String(text ?? '').trim()) return
  try {
    const file = engine?.patchFileOf?.(ticketId)
    if (!file) return
    await mkdir(dirname(file), { recursive: true })
    await writeFileDurable(file, text)
  } catch (error) { engine.log?.(`save patch ${ticketId} failed: ${messageOf(error)}`) }
}

/**
 * AC-08: freeze one bounded, sanitised evidence round before the worktree can be removed. A failure to record evidence
 * never fails a delivery that already happened — the panel reports the missing round instead of inventing one.
 */
async function recordDeliveryEvidence({ engine, ticket, run, repo }) {
  if (!runIsCurrent(engine, run)) return
  if (typeof engine?.evidence?.record !== 'function') return
  let patch
  let diffFiles = []
  try {
    // Read the whole patch, not the 24 KB the evidence round keeps: the bounded copy answers history/compare, while the
    // frozen file below is what the panel shows once the worktree is cleaned up. `sanitizeRound` clips this text itself.
    const diff = /** @type {any} */ (await worktreeDiff({ worktree: run.worktree ?? ticket.links?.worktree,
      baseSha: run.baseSha, limits: { bytes: SAVED_PATCH_MAX_BYTES, files: 400, fileBytes: 400_000 } }))
    if (diff?.available) {
      // `worktreeDiff` returns the patch under `diff` (not `text`); the per-file digests catch a second edit of the
      // same path, which a path-only list cannot show.
      patch = { text: diff.diff, truncated: diff.truncated === true, omitted: diff.omitted, bytes: diff.bytes }
      diffFiles = Array.isArray(diff.files) ? diff.files : []
      if (!runIsCurrent(engine, run)) return
      await savePatch(engine, ticket.id, diff.diff)
    }
  } catch { /* the worktree may already be gone; the round still records files/gates */ }
  const fileMap = new Map(diffFiles.map(file => [file.path, file]))
  for (const path of run.changedPaths ?? []) if (!fileMap.has(path)) fileMap.set(path, { path })
  const mr = ticket.links?.mergeRequest ?? {}
  const prState = mr.state === 'merged' ? 'merged'
    : mr.state === 'closed' ? 'closed'
      : mr.iid ? 'open' : mr.webUrl ? 'waiting' : 'none'
  // The Ticket's requirement revisions are the requirements; falling back to the gate names would relabel gates as
  // requirements (review finding AC-09).
  const codeFingerprint = run.headSha ?? ticket.links?.commit ?? ticket.links?.push?.sha
  const requirements = (ticket.revisions ?? []).map(revision => String(revision?.text ?? '').trim()).filter(Boolean)
  try {
    if (!runIsCurrent(engine, run)) return
    await engine.evidence.record(ticket.id, {
      id: `ev_${run.id}`,
      runId: run.id,
      at: new Date().toISOString(),
      branch: run.branch,
      baseSha: run.baseSha,
      headSha: ticket.links?.commit ?? mr.headSha,
      files: [...fileMap.values()],
      patch,
      // Tie every gate result to the tree it validated; a later code change invalidates this evidence.
      gates: (run.gates ?? []).map(gate => ({ ...gate,
        ...(gate.codeFingerprint ? {} : { codeFingerprint }) })),
      workerSummary: run.worker?.text ?? run.handoff?.summary,
      acceptance: { requirements },
      platform: { pushed: Boolean(ticket.links?.push), pr: { state: prState, iid: mr.iid, webUrl: mr.webUrl },
        merged: ticket.status === 'merged' || mr.state === 'merged',
        // A deployment is only claimed when the ticket really reached that state (AC-05), never from a stray record.
        deployed: ticket.status === 'deployed',
        ...(ticket.links?.deployment?.commit ? { deployCommit: ticket.links.deployment.commit } : {}),
        ...(ticket.links?.deployment?.sha ? { deployedSha: ticket.links.deployment.sha } : {}),
        ...(typeof ticket.links?.deployment?.matchesHead === 'boolean'
          ? { matchesHead: ticket.links.deployment.matchesHead } : {}),
        ...(ticket.links?.deployment ? { deployment: ticket.links.deployment } : {}),
        accepted: ticket.links?.acceptance?.ok === true },
    })
  } catch (error) { engine.log?.(`record delivery evidence ${ticket.id} failed: ${messageOf(error)}`) }
}

/**
 * Shared finalize segment of the pipeline: post-gates export, dry-run/allowPush exits, worktree guard, commit, push,
 * merge request and the final Ticket status. executeTicket and resumeTicket both call this — never duplicate it.
 * Every fatal step throws a StageError so the caller's failRun records the contract code.
 */
/**
 * T03/N04: freeze the exact tree a gate round verifies and prove it did not move under the verifier.
 * The freeze is a commit object (branch untouched, never pushed), so a reviewer can address the candidate instead of
 * the worktree; a drift means the gate result belongs to no reproducible tree (AC-SDLC-013/016/027). A gate round that
 * cannot be frozen fails loudly instead of recording evidence for an unreproducible tree.
 * @param {{ engine?: any, repo?: any, run: any, ticket: any, ticketId: string, cwd: string, baseSha?: string,
 *   deps: any, step: Function, runGates: () => Promise<any>, fatal?: boolean }} input
 *   `fatal` (the publish path) fails the run when the candidate cannot be frozen; the run phase records the failed
 *   freeze and still runs the gates, because it never publishes and the failure is evidence for the next round.
 */
async function runGatesFrozen({ engine, repo, run, ticket, ticketId, cwd, baseSha, deps, step, runGates, fatal = true }) {
  assertRunCurrent(engine, run)
  const freeze = deps.freezeCandidate ?? freezeCandidate
  const driftOf = deps.candidateDrift ?? candidateDrift
  if (!baseSha) {
    // R03：没有基线就没有「验证过的候选」这回事；能交付的路径不能靠「跳过冻结」继续。
    step('candidate', { state: 'failed', detail: 'no base commit to freeze' })
    if (fatal) throw new StageError('candidate_failed', '没有基线提交，无法确认候选稳定，不能交付',
      { code: 'executor.candidate-no-base' })
    run.candidate = { error: 'no base commit to freeze' }
    return runGates()
  }
  try {
    const candidate = await freeze({ cwd, baseSha, ticketId, at: new Date().toISOString() })
    run.candidate = candidate
    step('candidate', { state: 'ok', id: candidate.id, commit: candidate.commit,
      files: Array.isArray(candidate.files) ? candidate.files.length : 0 })
  } catch (error) {
    step('candidate', { state: 'failed', error: messageOf(error) })
    if (fatal) throw new StageError('candidate_failed', messageOf(error))
    run.candidate = { error: messageOf(error) }
    return runGates()
  }
  assertRunCurrent(engine, run)
  const phase = await runGates()
  assertRunCurrent(engine, run)
  // 实施节点在闸门前冻结候选；已确认契约的工作流必须先把该候选绑定为契约 target，闸门 AC 证据才能绑定到同一提交。
  // 绑定只改变“验证哪个提交”，不重开需求/设计/实施；人工已确认范围的目标由程序记账为 workflow 绑定（不伪装自主），
  // 面板仍可显式重新绑定冻结候选。
  if (engine && ticket?.workflow?.nodeId === 'implement' && ticket?.workflow?.deliverable === 'change'
    && String(run?.candidate?.commit ?? '').trim() && typeof engine?.goals?.bindWorkflowCandidate === 'function') {
    const goalId = ticket?.workflow?.goalId ?? ticket?.goalId
    const goal = goalId && typeof engine.goals.get === 'function' ? engine.goals.get(goalId) : null
    if (goal?.workflowRef && typeof engine.goals.workflowFor === 'function') {
      try {
        const store = await engine.goals.workflowFor(goal)
        const contract = store?.ensureLoaded?.().contract
        const candidateCommit = String(run.candidate.commit).trim()
        if (contract?.confirmedAt && String(contract.target ?? '') !== candidateCommit) {
          const autonomous = goal?.autonomy?.enabled === true
          await engine.goals.bindWorkflowCandidate(goal, {
            candidate: candidateCommit,
            requestId: `gate-bind-candidate:${goal.id}:${Number(contract.revision)}:${String(contract.target ?? '')}:${candidateCommit}`,
            expectedRevision: Number(contract.revision),
            expectedTarget: String(contract.target ?? ''),
            actor: autonomous
              ? { kind: 'program', id: 'goal-autonomy', source: 'autonomy' }
              : { kind: 'program', id: 'goal-workflow', source: 'workflow' },
            ...(autonomous ? { auto: true, reason: 'goal-autonomy' } : {}),
          })
        }
      } catch (error) {
        const reason = `冻结候选绑定失败：${error instanceof Error ? error.message : String(error)}`
        if (phase.failure) {
          phase.failure = { ...phase.failure, output: `${String(phase.failure.output ?? '')}\n${reason}`.trim() }
        } else {
          phase.failure = { name: 'candidate', command: 'gate-evidence', exitCode: 1,
            timedOut: false, durationMs: 0, output: reason }
        }
      }
    }
  }
  // M02/N03：声明了 acIds 的闸门必须给出逐 AC 结构化结果；执行器据此写程序验证记录。证据契约不满足时合成一个
  // 闸门失败（不是代码返工），让运行停在人工处理，而不是让 validate-acs 去猜。
  if (engine && repo && Array.isArray(phase?.gates) && phase.gates.length) {
    const evidence = await recordGateAcEvidence({ engine, repo, run, ticket, gates: phase.gates })
    if (!evidence.ok) {
      if (phase.failure) {
        phase.failure = { ...phase.failure,
          output: `${String(phase.failure.output ?? '')}\n${evidence.reason}`.trim() }
      } else {
        phase.failure = { name: evidence.gate ?? 'gate-evidence', command: 'gate-evidence', exitCode: 1,
          timedOut: false, durationMs: 0, output: evidence.reason }
      }
    }
  }
  // F5：检查本身报错 ≠ 没有漂移。无法证明候选稳定时，交付路径必须停下；运行路径把失败记成证据，但不推送。
  assertRunCurrent(engine, run)
  const drift = await driftOf({ cwd, candidate: run.candidate }).catch(error => ({ same: false, changed: [], error: messageOf(error) }))
  assertRunCurrent(engine, run)
  run.candidate.drift = drift.error
    ? { same: false, changed: [], error: drift.error }
    : { same: drift.same === true, changed: drift.changed ?? [] }
  if (drift.error) {
    step('candidate', { state: 'failed', detail: `drift check failed: ${drift.error}` })
    if (fatal) throw new StageError('candidate_failed', `无法确认候选是否被改动：${drift.error}`,
      { code: 'executor.candidate-drift-unknown', values: { detail: String(drift.error) } })
    return phase
  }
  if (run.candidate.drift.same === false) {
    const changed = run.candidate.drift.changed.map(entry => entry.path).filter(Boolean)
    const detail = `候选在验证期间被修改（${changed.join(', ') || '未知路径'}），本轮的闸门结果不可采用`
    step('candidate', { state: 'failed', detail })
    addActivity(ticket, { kind: 'run', actorKind: 'system', detail, at: new Date().toISOString(),
      refs: { runId: run.id } })
    throw new StageError('gate_failed', detail, { code: 'executor.candidate-changed', values: {
      commit: String(run.candidate.commit ?? '').slice(0, 8) || '—', changed: changed.join(', ') || '—' } })
  }
  return phase
}

/**
 * F6/AC-SDLC-016: delivery content is prepared *before* the final candidate is frozen, so the tree the gates verified is
 * the tree that gets committed. The export used to run after the gates in finishPipeline, shipping unverified files.
 */
async function prepareDelivery({ config, repo, run, ticket, worktreePath, dryRun, deps, step, signal, checkStop = () => {} }) {
  if (dryRun || !repo.postGatesCommand) return
  const command = deps.runCommand ?? runCommand
  const pathsOf = deps.changedPaths ?? changedPaths
  checkStop()
  step('export-repo', { state: 'running', command: repo.postGatesCommand })
  const exported = await command(repo.postGatesCommand, { cwd: worktreePath, timeoutMs: config.executor.timeoutMs,
    signal, env: { ...ticketEnvOf(ticket, repo), SUPERAGENT_CHANGED_PATHS: JSON.stringify(run.changedPaths ?? []) } })
  step('export-repo', { state: exported.exitCode === 0 ? 'ok' : 'failed', exitCode: exported.exitCode })
  if (exported.aborted) throw new StageError('stopped', 'stop requested during postGatesCommand')
  if (exported.exitCode !== 0) throw new StageError('bootstrap_failed', `postGatesCommand failed (exit ${exported.exitCode})`)
  run.changedPaths = await pathsOf(worktreePath, run.baseSha)
}

/**
 * M04/AC-SDLC-009：交付许可核对。工作流目标没确认被测版本、或验证还没收口时，交付在提交/推送之前就停下，
 * 而不是让执行器照常把未验收的内容送出去。不在工作流里的工单不受影响（engine 无 deliveryHold 时为 undefined）。
 */
async function assertDeliveryAllowed(engine, ticket, delivery = {}) {
  const hold = await engine?.deliveryHold?.(ticket.id, delivery)
  if (hold) throw new StageError('workflow_held', hold.reason, hold.reasonI18n)
}

/**
 * P1 of the re-acceptance: a released gate licenses the *frozen* candidate, not whatever the worktree holds now. A
 * paused run's tree can be edited by anyone; delivering it would ship content no gate ever verified.
 */
async function assertReleasedCandidate({ run, cwd, deps }) {
  if (!run.candidate?.commit || !run.candidate?.tree) {
    throw new StageError('candidate_failed', '没有可核对的候选，不能放行交付：先重跑闸门，让这一轮重新冻结候选', {
      code: 'executor.candidate-missing' })
  }
  const drift = await (deps.candidateDrift ?? candidateDrift)({ cwd, candidate: run.candidate })
    .catch(error => ({ same: false, changed: [], error: messageOf(error) }))
  if (drift.error) {
    throw new StageError('candidate_failed', `无法确认放行的候选是否被改动：${drift.error}`,
      { code: 'executor.candidate-unverifiable', values: { detail: String(drift.error) } })
  }
  if (!drift.same) {
    const changedPaths = (drift.changed ?? []).map(entry => entry.path).filter(Boolean)
    const changed = changedPaths.join(', ')
    throw new StageError('candidate_failed',
      `放行的候选 ${String(run.candidate.commit).slice(0, 8)} 与当前工作树不一致（${changed || '树摘要变化'}）：先重跑闸门验证现在的树，再交付`,
      { code: 'executor.candidate-inconsistent', values: {
        commit: String(run.candidate.commit).slice(0, 8), changed: changed || '—' } })
  }
}

function isWorkflowChange(ticket, run) {
  return ticket.workflow?.deliverable === 'change' || run.workflowHoldRequested === true
}

/** Keep every workflow change at its verified candidate until independent review authorizes delivery. */
async function holdWorkflowCandidate({ engine, repo, ticket, run, cwd, deps, step, persist }) {
  const candidate = run.candidate
  if (!candidate?.commit || !candidate?.tree) {
    throw new StageError('candidate_failed', '工作流候选没有冻结成功，不能停在待复核状态', {
      code: 'executor.candidate-unfrozen' })
  }
  const drift = await (deps.candidateDrift ?? candidateDrift)({ cwd, candidate })
    .catch(error => ({ same: false, changed: [], error: messageOf(error) }))
  if (drift.error || drift.same !== true) {
    throw new StageError('candidate_failed', `候选在闸门后发生改动（${drift.error ?? '树不一致'}）：重新冻结并验证，再交付`,
      { code: 'executor.candidate-changed-hold', values: { detail: String(drift.error ?? '—') } })
  }
  const heldAt = new Date().toISOString()
  run.status = 'gates-passed'
  run.stopReason = 'workflow-held'
  run.workflowHold = { reason: '工作流：闸门已通过，等待独立复核与交付许可', nodeId: ticket.workflow?.nodeId ?? null, at: heldAt,
    reasonI18n: { code: 'executor.workflow-held' } }
  ticket.status = 'workflow-held'
  ticket.workflowHold = { runId: run.id, at: heldAt,
    candidate: { id: candidate.id, commit: candidate.commit, tree: candidate.tree, digest: candidate.digest,
      baseSha: candidate.baseSha } }
  step('workflow-hold', { state: 'ok', candidate: candidate.id })
  addActivity(ticket, { kind: 'status', actorKind: 'system', from: 'working', to: 'workflow-held',
    detail: '闸门通过：停在已冻结的候选上，等待复核与交付许可', at: heldAt, refs: { runId: run.id } })
  await persist()
  await recordDeliveryEvidence({ engine, ticket, run, repo })
}

async function finishPipeline({ engine, loaded, config, repo, ticket, run, worktree, dryRun, allowPush, token, deps, step,
  persist, ticketEnv, checkStop: checkRequestStop = () => {}, stopRequested = () => !runIsCurrent(engine, run), signal, forcePush = false }) {
  const checkStop = () => {
    if (!runIsCurrent(engine, run)) throw new StageError('stopped', 'engine lifetime ended')
    checkRequestStop()
  }
  const command = deps.runCommand ?? runCommand
  const pathsOf = deps.changedPaths ?? changedPaths
  const changes = deps.hasChanges ?? hasChanges
  const commit = deps.commitAll ?? commitAll
  const safe = deps.assertSafeWorktree ?? assertSafeWorktree
  const makeGitlab = deps.createGitlabClient ?? createGitlabClient

  // AC-03: every mutating segment re-checks the durable stop flag. A stop that arrives during the export must not
  // continue into commit/push, and a stop between push and MR must keep the pushed evidence instead of throwing.
  checkStop()
  if (dryRun) {
    run.status = 'dry-run'
    ticket.status = 'ready'
    run.stopReason = 'done'
    step('finish', { state: 'ok', detail: 'dry run: gates passed, nothing pushed' })
    markRunComplete({ run, ticket, to: 'ready', detail: 'dry run finished: gates passed, nothing pushed' })
    await persist()
    // A dry run is a delivery rehearsal: keep its gate evidence so the next round can be compared with it.
    await recordDeliveryEvidence({ engine, ticket, run, repo })
    return
  }
  // R07: the hold is checked against *this* run's frozen candidate, not just the goal's outcome — a passed goal for
  // candidate A must not authorise delivering candidate B.
  await assertDeliveryAllowed(engine, ticket, run.candidate ? { candidate: run.candidate } : {})
  if (!allowPush) {
    // D2-06: `allowPush` decides whether the work leaves the machine, not whether it happens. A real run with push
    // disabled still guards and commits locally, so "gates passed, not pushed" is a delivered local commit a human can
    // publish later — not a dirty worktree whose work only exists until the next run overwrites it.
    checkStop()
    try {
      await safe({ cwd: worktree.path, branch: worktree.branch, featurePrefix: repo.featurePrefix, baseSha: worktree.baseSha,
        extraPatterns: repo.protectedPaths.map(pattern => new RegExp(pattern)) })
    } catch (error) { throw new StageError('guard_failed', messageOf(error)) }
    checkStop()
    if (await changes(worktree.path)) {
      checkStop()
      let commitResult
      try {
        commitResult = await commit({ cwd: worktree.path, message: commitMessageFor(ticket), authorName: 'Superagent',
          authorEmail: 'superagent@local' })
      } catch (error) { throw new StageError('commit_failed', messageOf(error)) }
      run.commit = commitResult
      ticket.links = { ...ticket.links, commit: commitResult.sha }
      step('commit', { state: 'ok', sha: commitResult.sha })
      await persist()
    }
    run.status = 'gates-passed'
    ticket.status = 'ready'
    run.stopReason = 'done'
    step('finish', { state: 'ok', detail: 'executor.allowPush=false: committed locally, push skipped' })
    markRunComplete({ run, ticket, to: 'ready', detail: 'gates passed; committed locally; push skipped (allowPush=false)',
      nextAction: 'enable executor.allowPush and publish, or dismiss the Ticket' })
    await persist()
    await recordDeliveryEvidence({ engine, ticket, run, repo })
    return
  }

  checkStop()
  try {
    await safe({ cwd: worktree.path, branch: worktree.branch, featurePrefix: repo.featurePrefix, baseSha: worktree.baseSha,
      extraPatterns: repo.protectedPaths.map(pattern => new RegExp(pattern)) })
  } catch (error) { throw new StageError('guard_failed', messageOf(error)) }

  checkStop()
  const workingChanges = await changes(worktree.path)
  checkStop()
  if (workingChanges) {
    let commitResult
    try {
      commitResult = await commit({ cwd: worktree.path, message: commitMessageFor(ticket), authorName: 'Superagent',
        authorEmail: 'superagent@local' })
    } catch (error) { throw new StageError('commit_failed', messageOf(error)) }
    run.commit = commitResult
    ticket.links = { ...ticket.links, commit: commitResult.sha }
    step('commit', { state: 'ok', sha: commitResult.sha })
    // Persist remote-visible progress as it happens: a plugin reload after this point must not lose the commit.
    await persist()
  }

  const mrMode = repo.gitlab.createMr === 'push' ? 'push' : 'api'
  if (mrMode === 'api' && !token) {
    throw new StageError('mr_failed', `gitlab token is not configured for ${repo.name} (set gitlab.createMr=push to open the MR without an API token)`)
  }
  checkStop()
  // AC-04: a resumed delivery must reconcile before retrying. Local push evidence is only reused when the remote still
  // has that exact HEAD (or the remote cannot be read); a missing branch is pushed again instead of assumed delivered.
  const head = await headOf(worktree.path, deps)
  const pendingPush = await reconcilePendingPush({ ticket, cwd: worktree.path, branch: worktree.branch, head, repo, deps, persist })
  if (pendingPush.state === 'unknown') {
    throw new StageError('push_failed',
      `a previous push to origin/${worktree.branch} has an unknown result; reconcile it before retrying`)
  }
  const priorPush = ticket.links?.push && typeof ticket.links.push === 'object' ? ticket.links.push : undefined
  const readRemote = () => remoteHeadOf({ cwd: worktree.path, branch: worktree.branch, deps })
  // A repaired branch is rewritten on purpose: reusing the old push evidence would skip the only push that matters.
  const localSaysPushed = !forcePush && !workingChanges && Boolean(priorPush?.sha) && Boolean(head) && head === priorPush.sha
  let reusePush = localSaysPushed
  if (localSaysPushed) {
    const remote = await readRemote()
    if (remote.checked && remote.sha !== head) reusePush = false
  }
  let pushed
  let mr
  // Record the request before the remote action, then the confirmed result: a lost response is never mistaken for
  // "nothing happened", so a resume can reconcile the remote SHA instead of blindly pushing again.
  const pushAndReconcile = async (pushOptions = []) => {
    const result = await deliverPush({ ticket, cwd: worktree.path, branch: worktree.branch, repo, deps, persist, checkStop, pushOptions,
      forceWithLease: forcePush })
    pushed = result
    run.push = result
    // `git push` reports the pushed commit; record it, otherwise the next pass cannot tell HEAD from the prior push.
    if (result?.sha) ticket.links = { ...ticket.links, commit: result.sha }
    step('push', { state: 'ok', branch: result.branch, sha: result.sha,
      ...(result.reconciled ? { detail: 'push response lost; remote HEAD reconciled' } : {}) })
    await persist()
    return result
  }
  // A reused push with no MR yet still has to run the API branch; only skip the whole delivery step when the MR is known.
  const reuseWithoutMr = reusePush && mrMode === 'api' && !ticket.links?.mergeRequest?.iid
  // A stored MR carries this delivery only while it is opened, still points at HEAD, or predates `state` (older
  // tickets). A merged MR the branch has moved past and a closed MR cannot: the merge already took the older commits
  // into the target branch, so re-delivering after a failure needs a fresh MR.
  const storedMr = ticket.links?.mergeRequest
  const storedMrHead = storedMr?.sha ?? storedMr?.diffRefs?.headSha ?? storedMr?.headSha
  const reusableStoredMr = !storedMr?.iid || !storedMr.state || storedMr.state === 'opened'
    || (storedMr.state === 'merged' && (!head || !storedMrHead || storedMrHead === head))
  const needsNewMr = mrMode === 'api' && Boolean(storedMr?.iid) && !reusableStoredMr
  if (reusePush && !reuseWithoutMr && !needsNewMr) {
    pushed = priorPush
    run.push = { ...priorPush, reused: true }
    run.changedPaths = run.changedPaths ?? []
    ticket.links = { ...ticket.links, commit: priorPush.sha }
    clearPushRequest(ticket)
    step('push', { state: 'ok', detail: 'HEAD already pushed; reused remote evidence', sha: priorPush.sha })
    await persist()
    if (mrMode === 'api' && ticket.links?.mergeRequest?.iid) {
      mr = ticket.links.mergeRequest
      step('merge-request', { state: 'ok', iid: mr.iid, webUrl: mr.webUrl, detail: 'already opened' })
    }
  } else if (mrMode === 'push') {
    pushed = await pushAndReconcile(usesPushOptionMr(repo) ? pushOptionsFor(ticket, repo) : [])
    mr = pushed.mergeRequest
    // The push already happened and its evidence is saved; a stop arriving now skips the MR step but must not throw
    // the delivery away or make the panel pretend the branch was never pushed.
    if (stopRequested()) {
      step('merge-request', { state: 'skipped', detail: 'stop requested after push; MR step skipped' })
    } else if (mr?.webUrl) step('merge-request', { state: 'ok', webUrl: mr.webUrl, mode: 'push' })
    else step('merge-request', { state: 'pending', detail: usesPushOptionMr(repo)
      ? 'MR created via push options; GitLab did not print its URL'
      : 'branch pushed; the remote printed no create-PR link' })
    linkMergeRequest(ticket, mr, { mode: 'push', pending: !mr?.webUrl, headSha: pushed.sha ?? mr?.sha ?? ticket.links?.commit })
  } else {
    // No reused evidence: this HEAD still needs its own push (a new commit, or the MR API never got a chance).
    if (!reusePush) {
      pushed = await pushAndReconcile()
    } else {
      pushed = priorPush
      run.push = { ...priorPush, reused: true }
      clearPushRequest(ticket)
      step('push', { state: 'ok', detail: 'HEAD already pushed; reused remote evidence', sha: priorPush.sha })
    }
    const gitlab = mergeRequestClientOf({ repo, token, makeGitlab, deps })
    try {
      if (stopRequested()) {
        step('merge-request', { state: 'skipped', detail: 'stop requested after push; MR step skipped' })
      } else {
        // The API call may have succeeded before a lost response. Look the source branch up first, so a resume adopts
        // that MR instead of opening a duplicate. A failed lookup is *not* "no MR exists": it must not create one.
        const opened = await openOrAdoptMergeRequest({ gitlab, checkStop, sourceBranch: worktree.branch,
          targetBranch: repo.gitlab.targetBranch, title: `Superagent: ${ticket.title}`,
          description: mergeRequestDescription(ticket, run, repo, { autoMerge: !ticket.workflow?.stopAtMr && config.executor.allowMerge === true }),
          headSha: pushed.sha })
        mr = opened.mr
        step('merge-request', { state: 'ok', iid: mr.iid, webUrl: mr.webUrl,
          ...(opened.adopted ? { detail: 'adopted existing merge request' } : {}) })
        linkMergeRequest(ticket, mr, { mode: 'api', headSha: pushed.sha ?? mr?.sha ?? ticket.links?.commit })
        await persist()
      }
    } catch (error) {
      // The branch is already pushed: an MR failure is recorded but does not undo the delivery.
      run.mergeRequestError = messageOf(error)
      run.stopReason = 'mr_failed'
      run.errorCode = 'mr_failed'
      if (error?.code === 'mr_lookup_failed') {
        // Unknown is a first-class state: keep the create entry and an explicit unverified marker for the operator.
        run.mergeRequestUnknown = true
        ticket.links = { ...ticket.links, mergeRequest: { ...(ticket.links?.mergeRequest ?? {}), pending: true,
          unverified: true, headSha: pushed?.sha ?? ticket.links?.commit } }
        step('merge-request', { state: 'unknown', message: run.mergeRequestError })
        await persist().catch(() => {})
      } else {
        // The branch is on the remote but no MR exists: record the failure on the Ticket as well, otherwise the run
        // reads as a finished delivery and its evidence claims success (the panel only had run.errorCode to go on).
        run.mergeRequestUnconfirmed = true
        ticket.links = { ...ticket.links, mergeRequest: { ...(ticket.links?.mergeRequest ?? {}), pending: true,
          unverified: true, error: run.mergeRequestError, headSha: pushed?.sha ?? ticket.links?.commit } }
        step('merge-request', { state: 'failed', message: run.mergeRequestError })
        await persist().catch(() => {})
      }
    }
  }
  const ciObservable = Boolean(token) && repo.gitlab.ci !== false
  const opened = Boolean(ticket.links?.mergeRequest?.webUrl || ticket.links?.mergeRequest?.iid)
  // Adopting an already-merged MR must not drag a delivered ticket back to ci-pending/mr-open: the merge is the
  // strongest fact this path can learn, and re-stamping it as pending made merged tickets look unmerged.
  const mergedNow = mr?.state === 'merged' || ticket.links?.verification?.merged === true
  // `merged` is a fact this pass must have learned. Keeping it just because the Ticket said so left a re-linked Ticket
  // labelled merged while its new MR was still opened (the verification link above was cleared, the status was not).
  // A delivered Ticket is the one exception: deployment is the stronger fact, and this pass only re-reads the MR.
  if (ticket.status !== 'deployed') {
    ticket.status = mergedNow ? 'merged' : opened ? (ciObservable ? 'ci-pending' : 'mr-open') : 'pushed'
  }
  // A create that failed is an MR failure, not a delivered run: the Ticket keeps its pushed branch, the run does not
  // claim success, and the panel can offer a retry.
  run.status = run.mergeRequestUnconfirmed ? 'failed' : ticket.status
  if (!run.errorCode) run.stopReason = 'done'
  markRunComplete({ run, ticket, to: ticket.status, detail: `delivered: ${ticket.status}` })
  await persist()
  // Evidence is written while the worktree still exists, then survives its cleanup and the ledger window (AC-08).
  await recordDeliveryEvidence({ engine, ticket, run, repo })
  // A stop that arrived after the push skipped the MR: the delivery still ended here, so confirm the stop on the
  // authoritative entry instead of leaving the durable request armed for the next run.
  if (stopRequested()) {
    confirmStopOnAuthoritative(engine, ticket.id, ticket, run)
    await persist()
  }
  if (opened && config.executor.allowReply) await replyToSource(engine, config, loaded, ticket, run, repo)
}

/**
 * The durable `run.bot` record (1.5.0 §2.5): who ran it, from which of the three layers, why, and the
 * candidates/skips as they stood at dispatch time — a later edit to the store must not rewrite this run.
 */
function botRecordOf(result, at, backend) {
  if (!result) return undefined
  return {
    id: result.picked ?? result.botId ?? null,
    ...(backend ? { backend } : {}),
    source: result.source,
    reason: result.reason,
    because: result.because,
    ...(result.degraded ? { degraded: result.degraded } : {}),
    candidates: Array.isArray(result.candidates) ? result.candidates.slice() : [],
    ...(Array.isArray(result.skipped) && result.skipped.length ? { skipped: result.skipped.slice() } : {}),
    cacheHit: result.cacheHit === true,
    configDigest: result.configDigest,
    resolvedAt: at,
  }
}

/**
 * F02/AC-021: one worker start = one attempt on the goal's shared ledger. The controller reserved the outer action
 * key before creating the Ticket; the executor settles that same reservation when the worker actually starts, and a
 * repair turn the executor decides to run draws its own reservation first. A ledger that cannot be reached refuses the
 * start instead of running unaccounted work.
 * @param {{engine:any, ticket:any, id:string, kind?:string, runId?:string}} input
 */
async function beginWorkflowAttempt({ engine, ticket, id, kind = 'worker', runId = '' }) {
  const goalId = ticket?.workflow?.goalId ?? ticket?.goalId
  const goals = engine?.goals
  if (!goalId || !goals) return { ok: true, skipped: 'no-ledger' }
  let store
  if (typeof goals.workflowFor === 'function') store = await goals.workflowFor({ id: String(goalId) })
  else if (typeof goals.workflowStore === 'function') {
    store = goals.workflowStore({ id: String(goalId) })
    if (store && !store.loaded) await store.load()
  }
  if (!store || typeof store.reserveAttempt !== 'function') return { ok: true, skipped: 'no-ledger' }
  const nodeId = ticket?.workflow?.nodeId ?? ''
  const ticketId = ticket?.id ? String(ticket.id) : ''
  const identity = { goalId: String(goalId), nodeId, ticketId, ...(runId ? { runId: String(runId) } : {}) }
  const first = await store.reserveAttempt({ id, nodeId, kind, ...identity })
  if (!first.ok) return { ...first, store, reservationId: id, identity }
  // R02/AC-020/021：逻辑动作的预留只覆盖「控制器派单后的第一次启动」。consumed/unknown 说明这个动作已经启动过
  // worker；同一工单再跑一次是新 Run，必须用 runId 领取自己的额度，不能把旧的消费记录当成免费通行证。
  if (first.created || first.rearmed || first.reservation?.state === 'reserved') {
    return { ...first, store, reservationId: id, identity }
  }
  if (!runId) {
    return { ok: false, reason: 'budget', limit: 'agentRuns', allowed: null,
      detail: '该动作的额度已被前一次启动使用', store, reservationId: id, identity }
  }
  const runReservationId = `${id}:run:${runId}`
  const fresh = await store.reserveAttempt({ id: runReservationId, nodeId, kind, ...identity })
  return { ...fresh, store, reservationId: runReservationId, identity }
}

/** Reported usage only: a missing figure stays unknown instead of being charged as zero (FR-SDLC-007). */
function usageTokensOf(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const total = usage.total_tokens ?? usage.totalTokens
  if (Number.isFinite(total) && total >= 0) return total
  const input = usage.input_tokens ?? usage.inputTokens
  const output = usage.output_tokens ?? usage.outputTokens
  const valid = value => Number.isFinite(value) && value >= 0
  if (!valid(input) && !valid(output)) return undefined
  return (valid(input) ? input : 0) + (valid(output) ? output : 0)
}

/** Settle a reservation the executor opened; an unknown start stays counted (the side effect may have happened). */
async function settleWorkflowAttempt(attempt, outcome, usage) {
  if (!attempt?.store || attempt.skipped) return
  const result = await attempt.store.settleAttempt(attempt.reservationId, outcome, usageTokensOf(usage),
    attempt.identity ?? {})
  if (!result.ok) {
    throw new StageError('budget', result.detail ?? '工作流额度预留不存在，无法核对运行用量',
      { code: 'executor.budget-reservation-missing' })
  }
}

/**
 * The stable id of one repair turn. It includes the controller's action key when present; a Ticket driven directly
 * (no key) still gets an id from goal/node/run so two rounds cannot share a slot.
 */
function repairAttemptId({ ticket, runId, kind, round }) {
  const key = ticket?.workflow?.key
  // R02：修复轮次属于具体 Run；同一工单的第二次 Run 必须领取新的尝试额度。
  if (key) return `${key}:${kind}:${round}:${runId}`
  const goalId = ticket?.workflow?.goalId ?? ticket?.goalId
  if (!goalId) return ''
  return `${goalId}:${ticket?.workflow?.nodeId ?? 'node'}:${runId}:${kind}:${round}`
}

/** One invocation, one durable claim. An exception after entering invoke is never a refund.
 * The existing workflow reservation is passed in for node workers and repair attempts. */
export async function withCollaborationRun(engine, link, key, kind, invoke, attempt = null) {
  const id = link?.collaborationId
  if (!id) return invoke()
  const store = engine.coordination
  let reserved = false, started = false, ownAttempt
  let outcome = 'released', usage
  try {
    const raw = store.collaborationView(id)
    engine.checkCollaborationStart?.(raw)
    // Admission and the durable reservation run inside one Host-wide lock, so the final pool slot cannot be handed out
    // twice when three stores (collaboration, workflow, tickets) are involved.
    await withPoolLock(async () => {
      const current = store.collaborationView(id)
      engine.checkCollaborationStart?.(current)
      const config = engine.readConfig?.()?.config
      const exclude = attempt?.reservationId ? [attempt.reservationId] : []
      const status = poolStatus({ engine, goalId: current.goalId, config, collab: current, exclude })
      if (poolFull(status)) {
        throw Object.assign(new Error(`并发池已满（${status.active}/${status.limit}）：先等待在飞运行结束`), {
          httpStatus: 409,
          i18n: { code: 'coordination.pool-full',
            values: { limit: String(status.limit), active: String(status.active) } },
        })
      }
      await store.reserveRun(id, key, kind, link.instanceId, { attemptId: attempt?.reservationId ?? '' })
      reserved = true
    })
    // Standalone plan tickets and coordinator turns do not have a workflow node reservation.
    const goal = engine.goals?.get?.(raw.goalId)
    if ((!attempt || attempt.skipped) && goal?.workflowRef) {
      const claim = await beginWorkflowAttempt({ engine, ticket: { goalId: raw.goalId }, id: 'collaboration:' + id + ':' + key, kind })
      if (!claim.ok || !claim.created) throw new StageError('budget', '目标运行额度不可用', { code: 'coordination.run-held' })
      ownAttempt = claim
    }
    engine.checkCollaborationStart?.(store.collaborationView(id), { reserved: true })
    started = true
    outcome = 'unknown'
    const result = await invoke()
    usage = result?.usage
    if (result?.exitConfirmed !== false) outcome = 'consumed'
    return result
  } finally {
    try {
      if (ownAttempt) await settleWorkflowAttempt(ownAttempt, outcome, usage)
      if (!started && attempt?.created) await settleWorkflowAttempt(attempt, 'released')
    } finally {
      if (reserved) await store.settleRun(id, key, outcome, usageTokensOf(usage))
    }
  }
}

/** Execute one ticket end to end. Returns the final run record (parked when a gate or a question needs a human). */
export async function executeTicket(options) {
  return withTicketClaim(options.ticketId, 'executing', () => executeTicketInner(options))
}

/** Check a manual ticket's replacement instance before changing its binding or launching a worker. */
export function ticketRunInstance(engine, ticket, instanceId, config) {
  const id = String(instanceId ?? '').trim()
  if (!id) return null
  const reject = reason => Object.assign(new Error(reason), { httpStatus: 409, code: 'ticket_instance_invalid' })
  if (ticket?.workflow || ticket?.collaboration) throw reject('工作流或协同工单须从所属计划改派')
  const instance = engine.roles?.allInstances?.().find(item => item?.id === id)
  if (!instance) throw reject(`Agent 实例不存在：${id}`)
  let roleStatus = 'missing'
  try { roleStatus = engine.roles?.roleDetail?.(instance.roleId)?.status ?? 'missing' } catch { /* fail closed */ }
  if (roleStatus !== 'active' || ['exited', 'needs-reassignment', 'handoff'].includes(instance.status)
    || instance.writeRevokedAt || !instance.effectiveBrief || typeof instance.effectiveBrief !== 'object') {
    throw reject(`Agent 实例当前不可执行：${id}`)
  }
  const goalId = String(ticket?.goalId ?? '')
  const repoId = String(ticket?.repoId ?? config?.defaultRepo ?? '')
  for (const scope of [instance.scope, instance.effectiveBrief.scope]) {
    if (!scope || typeof scope !== 'object') continue
    if (scope.ticketId && String(scope.ticketId) !== String(ticket?.id ?? '')) throw reject(`实例 ${id} 不属于当前工单`)
    if (scope.goalId && String(scope.goalId) !== goalId) throw reject(`实例 ${id} 不属于工单目标`)
    if (scope.collaborationId) throw reject(`实例 ${id} 已归属其他协同`)
    if (scope.repoId && String(scope.repoId) !== repoId) throw reject(`实例 ${id} 不属于工单仓库`)
  }
  for (const declaredRepo of [instance.repoId, instance.effectiveBrief.repoId]) {
    if (declaredRepo && String(declaredRepo) !== repoId) throw reject(`实例 ${id} 不属于工单仓库`)
  }
  const repo = configRepos(config).find(item => item?.id === repoId)
  if (!repo || repo.enabled === false) throw reject(`工单仓库不可执行：${repoId}`)
  return instance
}

/**
 * D-13：executeTicket 在进入内层失败处理前抛错（启动预检/环境配置等）时，工单会残留 queued/preparing 等运行态，
 * 工作流节点也会停在 dispatching。这里把工单落成明确失败并写入错误，供面板与下一次工作流对账读取。
 */
export async function failTicketDispatch({ engine, ticketId, error }) {
  if (!engine?.state?.tickets?.[ticketId] && !engine?.state?.atomic) return null
  const message = String(error?.message ?? error ?? '执行启动失败')
  const at = new Date().toISOString()
  const apply = doc => {
    const ticket = doc?.tickets?.[ticketId]
    if (!ticket) return null
    if (['failed', 'closed', 'dismissed', 'done', 'merged', 'deployed'].includes(String(ticket.status))) return ticket
    ticket.status = 'failed'
    ticket.error = message
    ticket.stopReason = ticket.stopReason ?? 'dispatch_failed'
    ticket.errorCode = ticket.errorCode ?? 'dispatch_failed'
    ticket.updatedAt = at
    appendActivity(ticket, { kind: 'run', actorKind: 'system', from: ticket.status, to: 'failed',
      detail: `派发失败：${message}`, at })
    return ticket
  }
  let updated = null
  if (typeof engine.state?.atomic === 'function') {
    await engine.state.atomic(doc => { updated = apply(doc) })
  } else {
    updated = apply(engine.state)
  }
  return updated
}

/**
 * @param {any} options
 */
async function executeTicketInner({ ctx, engine, ticketId, dryRun = false, trigger = 'manual', extraContext,
  backend: backendOverride, deliverable: deliverableOverride, bot: botOverride, instanceId: instanceOverride, workflowHold = false,
  resumeFrom, log = () => {}, deps = /** @type {any} */ ({}) }) {
  const isCurrent = lifecycleOf(engine)
  const prepare = deps.prepareWorktree ?? prepareWorktree
  const workerRun = deps.runWorker ?? runWorker
  const cliRun = deps.runCliWorker ?? runCliWorker
  const command = deps.runCommand ?? runCommand
  const pathsOf = deps.changedPaths ?? changedPaths
  const runGit = deps.git ?? git
  const loaded = engine.readConfig()
  const config = loaded.config
  let ticket = engine.state.tickets[ticketId]
  if (!ticket) throw new Error(`ticket ${ticketId} not found`)
  const selectedInstance = ticketRunInstance(engine, ticket, instanceOverride, config)
  if (selectedInstance && ((backendOverride && backendOverride !== (selectedInstance.effectiveBrief?.backend ?? selectedInstance.backend ?? 'dsh'))
    || botOverride)) throw Object.assign(new Error('实例改派不能同时覆盖后端或 Bot'), { httpStatus: 409, code: 'ticket_instance_invalid' })
  // A confirmed stop (queued, or landing right before dispatch) must not be undone by an automatic dispatch: only an
  // explicit manual/resume/revise run is the operator starting over, so it clears the marker and proceeds (AC-03).
  const explicitRun = trigger === 'manual' || trigger === 'resume' || trigger === 'revise' || trigger === 'merge-repair'
  if (ticket.stop && !explicitRun) {
    return { id: undefined, ticketId, dryRun, trigger, status: 'skipped', stopReason: 'stop-requested', steps: [] }
  }
  // Finished work: a dismissed/closed Ticket keeps its automation object, and the scheduler refuses it too. Only an
  // explicit human run (manual/resume/revise) is the operator deciding to execute it again.
  if (!explicitRun && (ticket.status === 'dismissed' || ticket.status === 'closed')) {
    return { id: undefined, ticketId, dryRun, trigger, status: 'skipped', stopReason: 'ticket-finished', steps: [] }
  }
  const repo = ticketRepo(config, ticket)
  if (!repo) throw new Error(`ticket ${ticketId} has no repository configured`)
  if (repo.enabled === false) throw new Error(`repository disabled: ${repo.id}`)
  // The one-click repair has exactly one job: a branch that conflicts with its base. A policy-blocked MR, a running
  // pipeline or a merged MR is the wrong input — refusing here (409) is what keeps the panel's reason honest.
  if (trigger === 'merge-repair') {
    const blocked = ticket.status === 'merge-blocked'
    const conflict = ticket.links?.autoMerge?.reason === 'conflict'
      || ticket.links?.mergeRequest?.hasConflicts === true
    if (!blocked || !conflict) {
      throw Object.assign(new Error(`工单 ${ticketId} 当前没有可自动修复的合并冲突（状态 ${ticket.status}）`),
        { httpStatus: 409, code: 'merge_repair_unavailable',
          i18n: { code: 'executor.merge-repair-no-conflict', values: { ticket: String(ticketId), status: String(ticket.status) } } })
    }
  }
  // Routing decides how the run ends: write (change) or read-only (report). A manual selection saved at creation
  // time is the Ticket's default; a per-run override (reassign) wins over it; the bot's own declaration is the
  // last resort before the text heuristic, so a tester bot always produces a report.
  const selection = ticket.routeSelection && typeof ticket.routeSelection === 'object' ? ticket.routeSelection : {}
  // A scheduled auto retry passes the failed run explicitly so it continues that worker's conversation (see
  // `autoRetry` in failRun); manual/resume/revise read the Ticket's newest run instead.
  const previousRun = resumeFrom ?? (explicitRun ? await runOf(engine, ticket).catch(() => undefined) : undefined)
  const priorRuns = await runsOfTicket(engine, ticketId)
  if (previousRun?.id) priorRuns.unshift(previousRun)
  const blocked = priorRuns.find(candidate => unverifiedStartBlock(ticket, candidate))
  if (blocked) {
    throw new StageError('run_exit_unverified', '原运行退出情况待核对，无法启动新运行',
      { code: 'executor.run-exit-unverified-start' })
  }
  // A manual ticket rerun bypasses workflowNodeAction, including after an exit acknowledgement.
  if (ticket.goalId && ticket.workflow?.nodeId && engine.goals?.workflowFor) {
    const store = await engine.goals.workflowFor({ id: ticket.goalId })
    const nodeId = ticket.workflow.nodeId
    if (hasUnknownNodeRun(store?.ensureLoaded?.() ?? store?.state, nodeId)) {
      throw new StageError('run_slot_pending', `请先核对节点 ${nodeId} 的运行预留，再重试或改派`,
        { code: 'goals.node-run-slot-pending', values: { nodeId } })
    }
  }
  // Current declarative repositories bind an ordinary Ticket to a frozen role instance too. The idempotency key
  // makes a retry or process restart reuse its identity; a missing/disabled backend stops before creating it.
  if (!ticket.workflow && !ticket.collaboration && !ticket.assignedInstanceId && !ticket.instanceId
    && repo.workflow?.execution && engine.roles?.createInstance && engine.roles?.instanceAction) {
    const deliverable = selection.deliverable ?? classifyIntent(ticket).deliverable
    const roleId = deliverable === 'report' ? 'role-builtin-reviewer' : 'role-builtin-implementer'
    const profile = executionFor(repo, { kind: 'bot', taskRole: deliverable === 'report' ? 'review-code' : 'implement' })
    const backend = selection.backend ?? profile?.backend ?? effectiveRouting(config).defaultBackend
    if (!backend || !enabledBackends(config).includes(backend)) throw new StageError('dispatch_blocked', '工单执行后端未启用')
    const actor = { kind: 'system', id: 'ticket-dispatch' }
    const instance = await engine.roles.createInstance({ roleId, ticketId, repoId: repo.id,
      ...(ticket.goalId ? { goalId: ticket.goalId } : {}), backend,
      ...(profile?.model ? { model: profile.model } : {}),
      name: `${ticketId}·${deliverable}`.slice(0, 60), idempotencyKey: `ticket:${ticketId}` }, { actor })
    if (instance.status === 'planned') await engine.roles.instanceAction(instance.id, 'activate', {}, { actor })
    await engine.state.atomic(doc => {
      const current = doc.tickets[ticketId]
      if (!current || current.workflow || current.collaboration) throw Object.assign(new Error('工单归属已变化'), { httpStatus: 409 })
      if (current.assignedInstanceId && current.assignedInstanceId !== instance.id)
        throw Object.assign(new Error('工单实例已变化'), { httpStatus: 409 })
      current.assignedInstanceId = instance.id
      current.instanceId = instance.id
      current.roleId = instance.roleId
      current.roleVersion = instance.roleVersion
      current.repoId = repo.id
      current.updatedAt = new Date().toISOString()
      appendActivity(current, { kind: 'assignment', actorKind: 'system', detail: `实例绑定 ${instance.id}`, at: current.updatedAt })
    })
    ticket = engine.state.tickets[ticketId]
  }
  const replacement = ticketRunInstance(engine, ticket, instanceOverride, config)
  if (replacement && (replacement.id !== ticket.assignedInstanceId || replacement.id !== ticket.instanceId
    || replacement.roleId !== ticket.roleId || replacement.roleVersion !== ticket.roleVersion)) {
    await engine.state.atomic(doc => {
      const current = doc.tickets[ticketId]
      if (!current || current.workflow || current.collaboration) throw Object.assign(new Error('工单归属已变化'), { httpStatus: 409 })
      const previous = current.assignedInstanceId || current.instanceId || ''
      current.assignedInstanceId = replacement.id
      current.instanceId = replacement.id
      current.roleId = replacement.roleId
      current.roleVersion = replacement.roleVersion
      delete current.dispatchGuard
      delete current.roleGuard
      current.updatedAt = new Date().toISOString()
      appendActivity(current, { kind: 'assignment', actorKind: 'user', detail: `实例改派 ${previous || '未绑定'} → ${replacement.id}`, at: current.updatedAt })
    })
    ticket = engine.state.tickets[ticketId]
  }
  // Dispatch (1.5.0 §2) decides *who* runs the Ticket: explicit repo/ticket bot, else the model reading
  // each candidate's whenToUse, else executor.bot. The candidates are bots whose backend is available now.
  // T04/M03: a workflow node resolves its Bot through the node assignment chain (node → repo node/stage → inherit →
  // pick → default). The node record travels on the Ticket so the run can say which assignment it obeyed.
  const workflowNode = ticket.workflow?.node && typeof ticket.workflow.node === 'object' ? ticket.workflow.node : undefined
  // A collaboration Ticket runs as its linked Agent instance: the frozen effective brief supplies the virtual Bot
  // (role prompt, backend, model), while the job still runs through the existing executor gates/publish pipeline.
  const binding = ticket.workflow?.execution
  const collabInstanceId = (typeof ticket.collaboration?.instanceId === 'string' ? ticket.collaboration.instanceId : '')
    || (binding ? ticket.workflow.assignedInstanceId : '')
    || (!ticket.workflow && !ticket.collaboration ? ticket.assignedInstanceId || ticket.instanceId || '' : '')
  const botBook = collabInstanceId || ticket.workflow?.execution || ticket.collaboration?.localTeam
    ? {bots:[],code:null,error:null,file:''} : readBots(engine.stateDir, config)
  if (botBook.code) log(`executor: worker bots unusable (${botBook.code}): ${botBook.error}`)
  const collabInstance = collabInstanceId && engine.roles?.allInstances
    ? engine.roles.allInstances().find(item => item.id === collabInstanceId)
    : undefined
  let collabRole = null
  if (collabInstance && engine.roles?.roleDetail) {
    try { collabRole = engine.roles.roleDetail(collabInstance.roleId) } catch { collabRole = null }
  }
  const collabBrief = collabInstance?.effectiveBrief ?? {}
  const collabWorkType = String(collabBrief.workType ?? '').toLowerCase()
  const collabDeliverable = collabBrief.readOnly === true || collabBrief.readonly === true
    || collabBrief.permissions?.readOnly === true || ['investigation', 'review'].includes(collabWorkType) ? 'report' : 'change'
  if (binding && (!collabInstance || !workflowNode || workflowNode.botId || collabInstance.scope?.goalId !== ticket.goalId
    || ['exited','needs-reassignment'].includes(collabInstance.status)
    || collabInstance.roleId !== ticket.workflow.roleId || collabInstance.roleVersion !== ticket.workflow.roleVersion
    || ticket.assignedInstanceId !== collabInstance.id || ticket.instanceId !== collabInstance.id)) {
    throw new StageError('dispatch_blocked','工单实例、版本或目标绑定无效')
  }
  if(ticket.collaboration?.localTeam && !collabInstance) throw new StageError('dispatch_blocked','协同实例已失效')
  if (collabInstance && !binding && !ticket.collaboration) ticketRunInstance(engine, ticket, collabInstance.id, config)
  const collabBot = binding ? instanceWorker(collabInstance,workflowNode,binding) : collabInstance ? {
    id: `instance:${String(collabInstance.id).toLowerCase()}`,
    name: collabInstance.name ?? collabInstance.id,
    backend: collabBrief.backend ?? collabInstance.backend ?? 'dsh',
    deliverable: collabDeliverable,
    prompt: { role: collabBrief.prompt ?? '' },
    whenToUse: collabBrief.summary ?? '',
    skills: { prefer: Array.isArray(collabBrief.skills) ? collabBrief.skills : [] },
    model: collabBrief.model ?? collabInstance.model ?? undefined,
    budget: {},
  } : undefined
  const dispatchBots = binding ? [collabBot] : collabBot ? [collabBot, ...botBook.bots] : botBook.bots
  const dispatchTicket = collabBot ? { ...ticket, botOverride: collabBot.id }
    : botOverride ? { ...ticket, botOverride } : ticket
  const dispatched = workflowNode
    ? await resolveNodeDispatch({ ticket: dispatchTicket, node: { ...workflowNode, inputDigest: ticket.workflow?.inputDigest },
      config, bots: dispatchBots, options: {
        ctx, stateDir: engine.stateDir, repoId: repo.id, decisionToken: loaded.tokens?.decision,
        roles: engine.roles?.rolesView?.().roles,
      } })
    : await resolveDispatch(dispatchTicket, config,
      dispatchBots, {
        ctx,
        stateDir: engine.stateDir,
        repoId: repo.id,
        decisionToken: loaded.tokens?.decision,
      })
  log(`executor: bot ${dispatched.picked ?? '(none)'} from ${dispatched.source}: ${dispatched.reason}`)
  const bot = dispatched.picked
    ? dispatchBots.find(item => item.id === dispatched.picked)
    : undefined
  if (binding && (!bot || bot.id !== collabBot.id || dispatched.blocked)) throw new StageError('dispatch_blocked','实例执行配置不可用')
  const route = resolveRoute({ ticket, config,
    override: binding?.backend ?? (dispatched.source === 'default' ? undefined : bot?.backend)
      ?? backendOverride ?? selection.backend,
    deliverableOverride: binding ? workflowNode.deliverable : deliverableOverride ?? selection.deliverable
      ?? (collabInstance && !ticket.collaboration ? resolveRoute({ ticket, config }).deliverable : bot?.deliverable) })
  if (!route.applied) throw new StageError('dispatch_blocked', '指定的 Worker 后端未启用；请核对路由配置或改派')
  // A default Bot can carry a backend of its own. It must obey the same enabled pool as an explicit Bot;
  // otherwise route.applied could describe an enabled default while the worker starts on a disabled backend.
  if (bot?.backend && !route.enabled.includes(bot.backend))
    throw new StageError('dispatch_blocked', '派单的 Worker 后端未启用；请核对执行配置或改派')
  const execProfile = route.execProfile
  // Role guard: evaluate the frozen brief and structured/free-text task constraints before any quota, attempt,
  // worktree or worker side effect. Legacy manual tickets without a role binding keep their old routing.
  const guardAuthority = ticketGuardAuthority({ engine, ticket, collabInstance, collabRole, workflowNode, repo })
  const localTeam = ticket.collaboration?.localTeam === true
  if (localTeam) {
    const outputs = localTeamConstraints(engine, ticket, route.deliverable, extraContext)
    if (collabInstance?.id !== ticket.collaboration.instanceId || collabInstance?.roleId !== ticket.collaboration.roleId
      || collabInstance?.roleVersion !== ticket.collaboration.roleVersion
      || (ticket.requiredOutputs !== undefined && JSON.stringify(outputs) !== JSON.stringify(ticket.requiredOutputs)))
      throw new StageError('dispatch_blocked', '协同绑定与计划不一致')
  }
  const guardConstraints = Array.isArray(ticket.requiredOutputs) ? ticket.requiredOutputs
    : Array.isArray(ticket.requiredArtifacts) ? ticket.requiredArtifacts
      : Array.isArray(ticket.constraints) ? ticket.constraints : localTeamConstraints(engine, ticket, route.deliverable, extraContext)
  const currentInputs = {
    ...ticketGuardInputsFromTicket(ticket, { deliverable: route.deliverable, constraints: guardConstraints, promptExtra: extraContext }),
    structured: Boolean(ticket.workflow?.nodeId || ticket.collaboration),
  }
  if(ticket.workflow?.taskRole==='local-uat')
    throw new StageError('dispatch_blocked','隔离验收仅允许 Host 读取声明的检查项')
  const ticketDigest = ticketContentDigest(currentInputs)
  // Re-evaluate every dispatch against the frozen brief and the complete input snapshot. A transferred guard may only
  // supply its captured task inputs when the materialized ticket (including prompt/description) is still byte-identical;
  // otherwise current ticket fields win. The guard verdict itself is never trusted without re-evaluation.
  const transferred = ticket.roleGuard?.ticketDigest === ticketDigest && ticket.roleGuard?.inputs ? ticket.roleGuard
    : ticket.dispatchGuard?.ticketDigest === ticketDigest && ticket.dispatchGuard?.inputs ? ticket.dispatchGuard : null
  const guardInputs = transferred ? { ...transferred.inputs } : currentInputs
  guardInputs.deliverable = currentInputs.deliverable
  // A ticket that names a role/instance but whose frozen brief cannot be resolved must wait for review, never
  // silently degrade to the legacy unbound path.
  const boundRoleId = ticket.roleId || ticket.roleGuard?.snapshot?.roleId || ticket.dispatchGuard?.snapshot?.roleId || ''
  const roleBound = Boolean(boundRoleId || ticket.assignedInstanceId
    || ticket.instanceId || ticket.collaboration?.instanceId || ticket.roleGuard?.snapshot?.roleId || ticket.dispatchGuard?.snapshot?.briefDigest)
  /** @type {any} */
  const ticketGuard = evaluateRoleGuard({
    ...(guardAuthority ?? {}),
    ...(guardAuthority ? { bound: true } : roleBound ? {
      bound: true, brief: null, roleId: boundRoleId,
      roleVersion: ticket.roleGuard?.snapshot?.roleVersion ?? ticket.dispatchGuard?.snapshot?.roleVersion ?? null,
      instanceId: ticket.collaboration?.instanceId || ticket.instanceId || ticket.assignedInstanceId || '',
    } : {}),
    ...guardInputs,
    managedRole:Boolean(binding || localTeam), fixedRole: localTeam ? 'specialist' : binding ? workflowNode?.taskRole : '',
  })
  ticketGuard.inputs = guardInputs
  ticketGuard.ticketDigest = guardTicketDigest(ticket, route.deliverable, guardConstraints, extraContext)
  if (ticketGuard.status !== 'allowed') {
    await persistTicketGuard(engine, ticket, ticketGuard)
    return { id: undefined, ticketId, dryRun, trigger, status: 'skipped', stopReason: ticketGuard.reasonCode,
      code: ticketGuard.reasonCode, error: guardMessage(ticketGuard), dispatchGuard: ticketGuard, steps: [] }
  }
  if (ticketGuard.decision || (ticket.dispatchGuard && ticket.dispatchGuard.status !== 'allowed')) {
    await persistTicketGuard(engine, ticket, ticketGuard)
  }
  // A report deliverable never grants shell, network or repository writes to the Agent, regardless of its routing
  // origin. Host-owned service and evidence operations run outside this worker permission set.
  const readOnlyRun = route.deliverable === 'report'
  const readonlySiteRun = readOnlyRun
  // A bot names the backend it runs on (§3), so the picked bot — not a separate capability route — decides
  // which executor adapts. Routing supplies the deliverable; `execProfile` is only the ledger's label for it.
  const execBackend = bot?.backend ?? route.execBackend
  // A CLI can read absolute paths outside its cwd even when its own tools say "read-only". The
  // worker adapter rejects these runs too, but the executor must stop before preparing a worktree.
  if (readOnlyRun && execBackend !== 'dsh')
    throw new StageError('dispatch_blocked', 'CLI 只读文件范围无法限制到工作树；当前后端不执行此报告节点')
  const hold = activeQuota(engine.state, execBackend)
  const autoResume = !dryRun && !explicitRun && !ticket.workflow && !ticket.collaboration && !ticket.goalId
  if (hold && (!explicitRun || trigger === 'merge-repair')) {
    if (ticket.quotaWait?.at !== hold.at && ['queued', 'ready'].includes(ticket.status)) {
      await engine.state.atomic(doc => {
        const current = doc.tickets[ticketId]
        if (current !== ticket || current.stop) return
        current.quotaWait = { ...hold, autoResume }
        if (current.status === 'queued') current.status = 'ready'
        delete current.autoRetry
      })
    }
    return { ticketId, status: 'skipped', stopReason: 'backend_quota', error: quotaMessage(hold) }
  }
  const originalBackend = resumeFrom?.worker?.backend ?? resumeFrom?.bot?.backend
  if (originalBackend && (execBackend !== originalBackend || !enabledBackends(config).includes(originalBackend))) {
    return { status: 'skipped', invalid: '原运行的后端已变化或停用，无法在同一后端继续执行',
      invalidI18n: { code: 'executor.resume-backend-changed' } }
  }
  ticket.quotaWait = null
  if (ticket.stop) delete ticket.stop
  // An explicit rerun starts a fresh transient-failure streak: the auto retry budget is per failure streak, not a
  // permanent count of every timeout the Ticket ever had.
  if (explicitRun) delete ticket.autoRetry
  const backendOptions = config.executor.workers?.[execBackend] ?? {}
  const resolvedBot = bot ? resolveBot(bot, {
    timeoutMs: config.executor.timeoutMs,
    idleTimeoutMs: config.executor.workerIdleTimeoutMs,
  }) : undefined
  const botParams = bot ? paramsOfBot(bot) : undefined
  const workerPreset = resolvedBot?.preset
  const workerModel = resolvedBot?.model ?? config.executor.model
  const reasoningEffort = botParams?.reasoningEffort
  const botDenyTools = resolvedBot?.denyTools
  const botSections = resolvedBot ? botPromptSections(resolvedBot.systemPromptExtra) : []
  const workerTimeoutMs = resolvedBot?.budget.timeoutMs ?? config.executor.timeoutMs
  const workerIdleTimeoutMs = resolvedBot?.budget.idleTimeoutMs ?? config.executor.workerIdleTimeoutMs
  const maxRepairRounds = resolvedBot?.budget.maxRepairRounds
  const token = repoToken(loaded, repo)
  const ticketEnv = ticketEnvOf(ticket, repo)
  if (ticket.status === 'working') throw new Error(`ticket ${ticketId} is already working`)
  if (!dryRun && !config.executor.enabled) throw new Error('executor.enabled is false in live.json')
  const allowPush = !dryRun && config.executor.allowPush === true
  // A human rerun may continue its conversation; a dispatch starts cold (see continuationOf).
  const continueSession = continuationOf({ previousRun, backend: execBackend, log })
  const runId = recordId('run')
  const at = new Date().toISOString()
  const reportFile = await prepareReportFile(engine, runId)
  const resultDir = await prepareResultDir(engine, runId)
  const run = { id: runId, ticketId, dryRun, trigger, status: 'running', startedAt: at, leaseAt: at, steps: [],
    previousRunId: resumeFrom?.id,
    workflowHoldRequested: workflowHold,
    repo: repoSnapshot(repo),
    settings: settingsSnapshotOf(config),
    worktree: undefined, branch: undefined, mergeRequest: undefined, pipeline: undefined, error: undefined,
    repair: { attempts: 0, max: maxRepairRounds ?? repairBudgetOf(config), status: 'none' } }
  run.resultDir = resultDir
  // §7.5: every run states which bot ran it, where that choice came from, and why. A refusal is recorded too, so
  // the panel can show a degraded decision instead of an unexplained failure.
  if (binding) Object.assign(run,{instanceId:collabInstance.id,roleId:collabInstance.roleId,roleVersion:collabInstance.roleVersion,execution:binding})
  if (binding || ticket.collaboration?.localTeam) run.agentIdentity={instanceId:collabInstance.id,
    roleId:collabInstance.roleId,roleVersion:collabInstance.roleVersion,backend:collabBot.backend,profile:binding?.id}
  run.botId = dispatched.picked ?? null
  run.bot = botRecordOf(dispatched, at, bot?.backend)
  // 1.5.0 §2.5: the dispatch record as it stood now — source, candidates, pick, reason, cache hit, degradation.
  run.dispatch = {
    source: dispatched.source,
    candidates: Array.isArray(dispatched.candidates) ? dispatched.candidates.slice() : [],
    picked: dispatched.picked ?? null,
    because: dispatched.because,
    cacheHit: dispatched.cacheHit === true,
    degraded: dispatched.degraded ?? null,
  }
  if (workflowNode) {
    run.workflow = { goalId: ticket.goalId, nodeId: workflowNode.id, taskRole: workflowNode.taskRole,
      lifecycleStage: workflowNode.lifecycleStage, key: ticket.workflow.key, inputDigest: ticket.workflow.inputDigest,
      nodeSource: dispatched.nodeSource, blocked: dispatched.blocked ?? null }
    // AC-SDLC-041：节点详情要能追到实际 Bot 与选择理由。选择发生在这里，所以写回工单（控制器与投影读得到），
    // 不把派单结果只留在 run.dispatch 里。
    ticket.workflow = { ...ticket.workflow, selection: {
      source: dispatched.source, picked: dispatched.picked ?? null, because: dispatched.because,
      candidates: Array.isArray(dispatched.candidates) ? dispatched.candidates.slice() : [],
      degraded: dispatched.degraded ?? null, nodeSource: dispatched.nodeSource ?? null, at,
    } }
  }
  if (botOverride) run.botOverride = botOverride
  let handoffRestored = null
  // 同工单新 Run 接手：生成并绑定持久交接包，再由继任实例加载恢复上下文/未决项/余额引用与缺口。
  if (previousRun && collabInstanceId && typeof engine.generateHandoffPackage === 'function') {
    try {
      const handoffResult = await engine.generateHandoffPackage({
        source: 'ticket-run', goalId: ticket.goalId ?? ticket.collaboration?.goalId ?? null,
        collaborationId: ticket.collaboration?.collaborationId ?? null,
        roleId: collabInstance?.roleId ?? collabRole?.id ?? ticket.collaboration?.roleId ?? null,
        roleVersion: collabInstance?.roleVersion ?? collabRole?.currentVersion ?? null,
        fromInstanceId: previousRun.instanceId || collabInstanceId, toInstanceId: collabInstanceId,
        ticketIds: [ticketId], runIds: [previousRun.id, runId].filter(Boolean),
        requestId: `${ticketId}:${previousRun.id ?? 'prev'}:${runId}`,
        reason: `Run ${previousRun.id ?? 'prev'} 交接给 ${runId}`,
        context: { tasks: (collabInstance?.tasks ?? []).filter(task => ['active', 'waiting', 'ready'].includes(task.status))
          .map(task => ({ id: task.id, title: task.title, status: task.status, ticketId: task.ticketId ?? null,
            waitingReason: task.waitingReason ?? null })), latestResult: null },
      })
      if (handoffResult?.packageRef) {
        run.handoffPackageRef = handoffResult.packageRef
        ticket.handoffPackageRef = handoffResult.packageRef
        if (typeof engine.loadHandoffPackage === 'function') {
          try {
            const loaded = await engine.loadHandoffPackage({
              packageId: handoffResult.packageRef.packageId,
              digest: handoffResult.packageRef.digest,
              instanceId: collabInstanceId,
            })
            if (loaded?.restored) {
              handoffRestored = {
                ...loaded.restored,
                gaps: Array.isArray(loaded.gaps) ? loaded.gaps : loaded.restored.gaps ?? [],
                receipt: loaded.receipt ?? null,
                packageRef: handoffResult.packageRef,
              }
            }
          } catch (error) {
            handoffRestored = {
              packageRef: handoffResult.packageRef,
              gaps: [{ kind: 'handoff', item: handoffResult.packageRef.packageId, ref: handoffResult.packageRef.packageId,
                reason: error?.i18n?.code ?? 'handoff.load-failed', message: error?.message ?? String(error) }],
            }
            log(`executor: handoff package not loaded for ${ticketId}: ${error?.message ?? error}`)
          }
          if (handoffRestored) {
            run.handoffRestored = handoffRestored
            ticket.handoffRestored = handoffRestored
          }
        }
      }
    } catch (error) {
      log(`executor: handoff package not generated for ${ticketId}: ${error?.message ?? error}`)
    }
  }
  const { step, persist } = createRunRecorder({ engine, ticket, ticketId, run, log, isCurrent })
  const fail = (code, message, i18n) => { run.stopReason = code; run.errorCode = code; return new StageError(code, message, i18n) }
  // §12: a run's trace is visible while it runs, including when an operator kills it (E5). The worker pushes events as
  // they happen; the final trace below replaces this streamed copy with the authoritative one.
  const liveTrace = liveTraceSink({ run, persist, log })
  let collabAttempts = 0
  let collabTokens = 0
  let collabSettled = false
  const collabProgressBefore = (() => {
    const collabId = ticket.collaboration?.collaborationId
    if (!collabId) return 0
    try { return engine.coordination?.progressEpoch?.(collabId) ?? 0 } catch { return 0 }
  })()
  const settleCollaboration = async () => {
    if (collabSettled) return
    collabSettled = true
    const collabId = ticket.collaboration?.collaborationId
    if (!collabId || !collabAttempts) return
    const mapped = typeof engine._collaborationTaskStatusFromTicket === 'function'
      ? engine._collaborationTaskStatusFromTicket(ticket) : null
    let taskStatus = mapped
    if (run.stopReason === 'stopped' || run.errorCode === 'stopped') taskStatus = 'stopped'
    else if (!taskStatus) {
      const s = String(ticket.status ?? '')
      taskStatus = ['closed', 'succeeded', 'merged', 'deployed', 'done'].includes(s) ? 'succeeded'
        : ['failed', 'deploy-failed', 'ci-failed'].includes(s) ? 'failed'
          : s === 'stopped' || s === 'dismissed' ? 'stopped' : 'active'
    }
    const taskId = ticket.collaboration?.taskId
    const evidenceRefs = []
    if (ticket.id) evidenceRefs.push(`ticket:${ticket.id}`)
    for (const artifact of Array.isArray(run.report?.artifacts) ? run.report.artifacts : []) {
      if (artifact?.ref) evidenceRefs.push(`artifact:${artifact.ref}`)
    }
    for (const red of Array.isArray(run.report?.red) ? run.report.red : []) {
      if (red?.ref) evidenceRefs.push(`artifact:${red.ref}`)
    }
    if (taskId && engine.coordination?.updateTask) {
      const planId = ticket.collaboration?.planId
      await engine.coordination.updateTask(collabId, taskId,
        { status: taskStatus, ...(planId ? { planId } : {}), ...(evidenceRefs.length ? { evidenceRefs } : {}) },
        { actor: { kind: 'system', id: 'executor', source: 'collab-exec' } }).catch(() => {})
    }
    const instanceId = collabInstanceId
    if (instanceId && engine.roles?.instanceAction) {
      await engine.roles.instanceAction(instanceId, 'run.record', {
        run: { id: runId, ticketId, taskId, ...(binding?{profileId:binding.id}:{}), status: taskStatus, startedAt: run.startedAt,
          endedAt: new Date().toISOString(), tokens: collabTokens, outcome: taskStatus },
      }).catch(() => {})
      const instanceTaskId = ticket.collaboration?.instanceTaskId
      if (instanceTaskId) {
        await engine.roles.instanceAction(instanceId, 'task.update', {
          taskId: instanceTaskId, status: taskStatus, waitingReason: '',
        }).catch(() => {})
      }
    }
  }
  let validationScene
  let readonlySite = null
  let siteLedger = null
  let siteClaim = null
  let stopTimer
  let dispatchStarted = false
  try {
  // Stop is cooperative and cancellable: a durable flag is polled into an AbortSignal that ends the current worker or
  // shell command, while `checkStop` guards the gaps. Nothing after this point — repair, gates, commit, push, PR — runs
  // for a stopped Ticket. A queued Ticket stops before its worker.
  // A stopped engine (plugin reload) ends its in-flight runs too: reconcile() already marked them interrupted, so
  // finishing normally would rewrite the document the next engine owns (D2-05).
  const stopRequested = () => !isCurrent() || (typeof engine.isStopRequested === 'function'
    ? engine.isStopRequested(ticketId)
    : Boolean(engine.state?.tickets?.[ticketId]?.stopRequested))
  const checkStop = () => { if (stopRequested()) throw fail('stopped', 'stop requested by an operator') }
  // T04/M04: an independent verification node runs on its own scene at the frozen candidate; the implementer worktree
  // keeps moving and is never what the reviewer reads.
  // Stops must reach the process that is currently running, not just the next stage boundary. The controller is
  // aborted by a short poll of the durable stop flag and is threaded into the worker (agent.cancel / CLI SIGTERM) and
  // into every shell command; `checkStop` stays as the boundary guard. A stop is idempotent.
  const controller = new AbortController()
  const signal = controller.signal
  const stopPollMs = deps.stopPollMs ?? 200
  if (stopRequested()) controller.abort()
  else {
    stopTimer = setInterval(() => { if (stopRequested()) controller.abort() }, stopPollMs)
    stopTimer.unref?.()
  }

  // The route is part of the run record and of the Ticket: the panel shows who was chosen, who actually ran, and why.
  run.route = { workType: route.workType, bot: route.bot, deliverable: route.deliverable,
    capabilities: route.capabilities, backend: execBackend, reason: route.reason, mode: route.mode,
    applied: route.applied, execBackend, execProfile }
  ticket.route = { ...run.route, at }
  // UC-CROSS-BACKEND-BRIDGE: one task package for both backends. Tool constraints are checked BEFORE the worker
  // starts or any budget is reserved; a missing tool or an unenforceable constraint refuses unless explicitly downgraded.
  let bridgePackage = null
  let bridgeAttemptId = ''
  if (engine.bridge && typeof engine.bridge.recordAttempt === 'function') {
    try {
      const collabView = ticket.collaboration?.collaborationId
        ? engine.coordination?.collaborationView?.(ticket.collaboration.collaborationId) : null
      const bridgeSpec = ticket.bridge && typeof ticket.bridge === 'object' ? ticket.bridge : null
      const explicitConstraints = bridgeSpec?.toolConstraints ?? null
      const requiredTools = Array.isArray(explicitConstraints?.requiredTools) ? explicitConstraints.requiredTools
        : (Array.isArray(ticket.requiredTools) ? ticket.requiredTools : [])
      const enforcement = explicitConstraints?.enforcement ?? (bridgeSpec?.toolConstraints || bridgeSpec?.permissions || requiredTools.length ? 'enforced' : 'unconstrained')
      const rawPermissions = bridgeSpec?.permissions && typeof bridgeSpec.permissions === 'object' ? bridgeSpec.permissions : {}
      const permissions = {
        allowTools: Array.isArray(rawPermissions.allowTools) ? rawPermissions.allowTools.filter(item => typeof item === 'string') : [],
        denyTools: Array.isArray(rawPermissions.denyTools) ? rawPermissions.denyTools.filter(item => typeof item === 'string') : [],
        writeRoots: Array.isArray(rawPermissions.writeRoots) ? rawPermissions.writeRoots.filter(item => typeof item === 'string') : [],
        network: typeof rawPermissions.network === 'string' && ['none', 'restricted', 'full'].includes(rawPermissions.network)
          ? rawPermissions.network : (rawPermissions.network === true ? 'restricted' : 'none'),
      }
      const nonEmptyText = (value, fallback) => typeof value === 'string' && value.trim() ? value.trim() : fallback
      const sender = {
        instanceId: nonEmptyText(collabInstance?.id, nonEmptyText(ticket.instanceId, `ticket:${ticketId}`)),
        backend: nonEmptyText(execBackend, 'dsh'),
        botId: nonEmptyText(bot?.id, nonEmptyText(execProfile, 'local')),
        runId: nonEmptyText(runId, `run:${ticketId}`),
        roleId: nonEmptyText(collabInstance?.roleId ?? collabRole?.id, 'worker'),
        roleVersion: (() => { const value = Number(collabInstance?.roleVersion ?? collabRole?.currentVersion?.version ?? 1); return Number.isInteger(value) && value >= 0 ? value : 1 })(),
      }
      const goalId = nonEmptyText(ticket.goalId ?? ticket.workflow?.goalId ?? collabView?.goalId, `ticket:${ticketId}`)
      const planId = nonEmptyText(ticket.collaboration?.planId ?? collabView?.currentPlanId ?? bridgeSpec?.planId, `plan:${ticketId}`)
      const collaborationId = nonEmptyText(ticket.collaboration?.collaborationId ?? collabView?.id, `collab:${ticketId}`)
      const taskId = nonEmptyText(ticket.collaboration?.taskId ?? bridgeSpec?.taskId, ticketId)
      const taskVersion = (() => { for (const candidate of [bridgeSpec?.taskVersion, ticket.taskVersion, ticket.revision, ticket.version]) {
        if (Number.isInteger(candidate) && candidate >= 0) return candidate } return 1 })()
      const planRevision = Number.isInteger(collabView?.currentPlanRevision) && collabView.currentPlanRevision >= 0
        ? collabView.currentPlanRevision : (Number.isInteger(bridgeSpec?.expectedPlanRevision) && bridgeSpec.expectedPlanRevision >= 0 ? bridgeSpec.expectedPlanRevision : 0)
      const contractRevision = (() => { const value = Number(ticket.workflow?.contractRevision ?? bridgeSpec?.contractRevision ?? 0); return Number.isInteger(value) && value >= 0 ? value : 0 })()
      const rawBudget = bridgeSpec?.budget && typeof bridgeSpec.budget === 'object' ? bridgeSpec.budget : {}
      if (bridgeSpec?.expectedPlanRevision !== undefined && bridgeSpec.expectedPlanRevision !== null
        && Number(bridgeSpec.expectedPlanRevision) !== planRevision) {
        throw Object.assign(new Error(`任务包计划修订已过期：期望 ${String(bridgeSpec.expectedPlanRevision)}，当前 ${planRevision}`), {
          httpStatus: 409, i18n: { code: 'bridge.refused.stale-version',
            values: { field: 'planRevision', expected: String(bridgeSpec.expectedPlanRevision), actual: String(planRevision) } },
        })
      }
      const bridgeInput = {
        packageId: nonEmptyText(bridgeSpec?.packageId, `pkg-${runId}`),
        goalId, planId, planRevision, taskId, taskVersion,
        instructionsEffective: String(ticket.brief ?? ticket.title ?? '').slice(0, 4000) || '(empty)',
        permissions,
        toolConstraints: { requiredTools: requiredTools.filter(item => typeof item === 'string'), enforcement },
        budget: { reservationId: nonEmptyText(rawBudget.reservationId, nonEmptyText(ticket.workflow?.key, runId)) },
        evidenceRefs: (Array.isArray(bridgeSpec?.evidenceRefs) ? bridgeSpec.evidenceRefs : [])
          .map(item => typeof item === 'string' ? item : (typeof item?.ref === 'string' ? item.ref : '')).filter(Boolean),
        sender,
        target: { goalId, collaborationId, planId, planRevision,
          contractRevision, target: taskId },
      }
      bridgePackage = buildTaskPackage(bridgeInput)
      await engine.bridge.createTaskPackage(bridgeInput)
      const caps = backendCapabilities(execBackend)
      const policy = checkToolPolicy(bridgePackage, caps)
      if (policy.decision === 'tool_missing' || policy.decision === 'downgrade_required') {
        const code = policy.decision === 'tool_missing' ? 'bridge.tool.missing' : 'bridge.tool.downgrade-confirm'
        const toolName = (policy.missingTools ?? []).join(',') || requiredTools.join(',') || String(policy.detail ?? '')
        throw Object.assign(new Error(policy.decision === 'tool_missing'
          ? `后端 ${execBackend} 缺少必需工具：${toolName}，已前置拒单`
          : `后端 ${execBackend} 无法强制工具约束（${toolName}）：需显式确认降级并生成新计划修订`), {
          httpStatus: 409, i18n: { code, values: policy.decision === 'tool_missing' ? { backend: execBackend, tool: toolName, tools: toolName } : { backend: execBackend, tools: toolName, detail: String(policy.detail ?? policy.decision) } },
        })
      }
      if (policy.decision === 'constraint_unenforced' && requiredTools.length) {
        run.bridgeUnenforced = { backend: execBackend, tools: requiredTools }
      }
      run.bridgePackage = { packageId: bridgePackage.packageId, digest: taskPackageDigest(bridgePackage),
        goalId, planId: bridgePackage.planId, planRevision, taskId: bridgePackage.taskId,
        toolConstraints: bridgePackage.toolConstraints, permissions: bridgePackage.permissions,
        budget: bridgePackage.budget, sender, evidenceRefs: bridgePackage.evidenceRefs,
        enforcement: policy.decision === 'constraint_unenforced' ? 'unconstrained' : 'enforced' }
      run.instanceId = sender.instanceId
      ticket.bridgePackage = run.bridgePackage
      bridgeAttemptId = `${ticket.workflow?.key ?? ticketId}:${runId}`
      await persist()
    } catch (error) {
      if (error?.i18n?.code?.startsWith('bridge.')) throw fail(error.i18n.code, error.message ?? String(error), error.i18n)
      throw error
    }
  }

  // Direct collaboration tickets have no workflow attempt reservation to occupy a pool slot yet: refuse before the
  // Ticket is marked working so a full pool leaves it queued instead of turning it into a failed run.
  if (ticket.collaboration?.collaborationId && !ticket.workflow?.key) {
    let view
    try { view = engine.coordination?.collaborationView?.(ticket.collaboration.collaborationId) } catch { view = undefined }
    if (view) {
      const status = poolStatus({ engine, goalId: view.goalId, config, collab: view })
      if (poolFull(status)) {
        throw Object.assign(new Error(`并发池已满（${status.active}/${status.limit}）：先等待在飞运行结束`), {
          httpStatus: 409,
          i18n: { code: 'coordination.pool-full',
            values: { limit: String(status.limit), active: String(status.active) } },
        })
      }
    }
  }
  // UC-WRITE-SERIALIZATION: dispatch guard. Resolve the site (path, branch, baseline, mode) and claim/queue it in the
  // persistent ledger BEFORE git touches the worktree or a worker starts. Read-only runs always get a dedicated
  // detached site; writes claim their isolated worktree, or wait in that site's FIFO queue when it is occupied.
  // Test doubles that mock prepareWorktree against a non-existent repo path (no real git) keep their legacy flow;
  // a real repository always goes through the persistent site ledger.
  const mockedPrepare = typeof deps.prepareWorktree === 'function'
  siteLedger = engine.sites && typeof engine.sites.claim === 'function'
    && (!mockedPrepare || existsSync(repo.repo)) ? engine.sites : null
  const siteMode = siteLedger && (readonlySiteRun || workflowNode?.independent) ? 'readonly' : 'write'
  const siteGoalId = ticket.goalId || ticket.workflow?.goalId || ''
  const pickedInstance = typeof dispatched.picked === 'string' && dispatched.picked.startsWith('instance:')
    ? dispatched.picked.slice('instance:'.length) : ''
  const siteInstanceId = String(collabInstanceId || ticket.instanceId || ticket.assignedInstanceId || pickedInstance || '').trim()
    || (siteMode === 'readonly' ? '' : `ticket:${ticketId}`)
  if (siteLedger) {
    if (siteMode === 'readonly' && !siteInstanceId) {
      throw fail('dispatch_blocked', '现场归属缺少实例标识：拒绝派发', { code: 'executor.site-instance-missing' })
    }
    const wait = ticket.siteWait && typeof ticket.siteWait === 'object' ? ticket.siteWait : null
    let plannedPath
    let plannedBranch
    let plannedBase
    let plannedClaimId
    if (wait?.ticketId === ticketId && wait.claimId && wait.path && wait.baseSha && wait.branch) {
      plannedPath = wait.path
      plannedBranch = wait.branch
      plannedBase = wait.baseSha
      plannedClaimId = wait.claimId
    } else {
      plannedClaimId = `${ticketId}:${runId}`
      try {
        if (siteMode === 'readonly') {
          plannedBranch = 'detached'
          if (workflowNode?.independent) {
            const candidate = ticket.workflow?.candidate
            if (!candidate?.commit || !candidate?.tree) {
              throw fail('candidate_failed', '独立复核工单缺少冻结候选：拒绝在实施工作树上复核', { code: 'executor.review-candidate-missing' })
            }
            const suffix = String(`${workflowNode.id}-${ticket.workflow.attempt ?? 1}`).replace(/[^A-Za-z0-9._-]/g, '-')
            plannedPath = join(engine.stateDir, 'validation-scenes', `validation-${ticketId}-${String(candidate.id ?? 'cand').slice(-8)}-${suffix}`)
            plannedBase = candidate.commit
          } else {
            plannedPath = join(engine.stateDir, 'readonly-sites', `readonly-${ticketId}-${runId}`)
            try { plannedBase = String(await git(['rev-parse', `origin/${repo.baseBranch}`], repo.repo)).trim() }
            catch { plannedBase = String(await git(['rev-parse', repo.baseBranch], repo.repo)).trim() }
            const frozen=ticket.workflow?.helpCheckpoint ?? ticket.collaboration?.helpCheckpoint
            if (frozen) plannedBase=await assistanceCommit(repo.repo,plannedBase,frozen)
          }
        } else {
          await mkdir(repo.worktreeRoot, { recursive: true })
          const root = await realpath(repo.worktreeRoot).catch(() => resolve(repo.worktreeRoot))
          plannedPath = join(root, ticketId)
          plannedBranch = `${repo.featurePrefix}${ticketId}`
          try { plannedBase = String(await git(['rev-parse', `origin/${repo.baseBranch}`], repo.repo)).trim() }
          catch { plannedBase = String(await git(['rev-parse', repo.baseBranch], repo.repo)).trim() }
        }
      } catch (error) {
        if (error?.code === 'candidate_failed') throw error
        throw fail('dispatch_blocked', `无法确认现场基线/分支：${messageOf(error)}`, { code: 'executor.site-claim-invalid', values: { detail: messageOf(error) } })
      }
    }
    const payload = { claimId: plannedClaimId, ticketId, instanceId: siteInstanceId, branch: plannedBranch,
      baseSha: plannedBase, mode: siteMode, attemptId: ticket.siteWait?.attemptId || runId, repo: repo.repo,
      path: plannedPath, goalId: siteGoalId, runId }
    let granted
    try { granted = await siteLedger.claim(payload) } catch (error) {
      throw fail('dispatch_blocked', `现场归属校验失败：${messageOf(error)}`, { code: error?.code || 'executor.site-claim-invalid' })
    }
    if (granted?.outcome === 'queued') {
      ticket.status = 'queued'
      ticket.updatedAt = at
      ticket.siteWait = payload
      ticket.siteQueue = { position: granted.position, ahead: (granted.ahead ?? []).map(claim => ({
        claimId: claim.claimId, ticketId: claim.ticketId, instanceId: claim.instanceId, branch: claim.branch,
        baseSha: claim.baseSha, mode: claim.mode, path: claim.path })),
      }
      run.status = 'queued'
      run.stopReason = 'site_queued'
      run.error = '现场正被其他写任务占用，已进入等待队列，释放后自动继续'
      run.errorI18n = { code: 'executor.site-queued', values: { position: String(granted.position) } }
      ticket.site = { ...payload, state: 'queued', position: granted.position }
      run.site = { ...ticket.site }
      run.siteQueue = ticket.siteQueue
      step('site-wait', { state: 'waiting', position: granted.position, ahead: ticket.siteQueue.ahead.length })
      await persist()
      return run
    }
    if (granted?.outcome === 'unknown' || granted?.claim?.state === 'unknown') {
      throw fail('dispatch_blocked', '现场占用未知，必须核对后才能派发', { code: 'executor.site-unknown' })
    }
    if (!['claimed', 'replayed'].includes(granted?.outcome) || granted?.claim?.state !== 'active') {
      throw fail('dispatch_blocked', '现场归属未授予，拒绝启动 worker', { code: 'executor.site-not-granted' })
    }
    siteClaim = { ...payload, path: granted.claim.path ?? payload.path, key: granted.key ?? '' }
    ticket.siteWait = null
    ticket.siteQueue = null
    ticket.site = { ...siteClaim }
    run.site = { ...siteClaim }
    step('site-claim', { state: 'ok', claimId: siteClaim.claimId, mode: siteMode, path: siteClaim.path })
    await persist()
  }
  const startedFrom = ticket.status
  ticket.status = 'working'
  ticket.updatedAt = at
  ticket.runId = runId
  if (!ticket.assignments) ticket.assignments = []
  ticket.assignments.push({ id: runId, state: 'running', startedAt: at,
    report: { state: 'progress', text: '执行器已启动', at, textI18n: { code: 'executor.run-started' } } })
  addActivity(ticket, { kind: 'run', actorKind: 'system', from: startedFrom, to: 'working',
    detail: `run ${runId} (${trigger})`, at, refs: { runId } })
  await persist()
  dispatchStarted = true

    // No usable bot is a refusal, not a default: starting work under a different bot than the one asked for
    // would silently change the run's constraints (§7.1). An explicit override that did not apply is the same refusal
    // even though the record keeps its id — running it would misreport what constrained the worker (AC4).
    // A store that cannot be read is a refusal, not an implicit "use the built-in bots" (§4.1): a corrupt or too-new
    // file is the operator's to repair, and running under bots nobody could see would hide it.
    if (collabInstanceId) {
      if (!collabInstance) {
        throw fail('dispatch_blocked', `协同实例 ${collabInstanceId} 不存在：拒绝执行该工单`,
          { code: 'roles.instance-unknown', values: { id: collabInstanceId } })
      }
      if (!collabRole || collabRole.status !== 'active') {
        const status = collabRole?.status ?? 'missing'
        const code = status === 'disabled' ? 'roles.role-disabled' : status === 'removed' ? 'roles.role-removed' : 'roles.role-not-active'
        throw fail('dispatch_blocked', `岗位 ${collabInstance.roleId} 当前为 ${status}：拒绝为协同实例启动新运行`, { code })
      }
    }
    // Re-read after queueing and before repairs. A missing ledger is never an unlimited allowance.
    const checkMemberStart = () => {
      const id = ticket.collaboration?.collaborationId
      if (!id) return
      let view
      try { view = engine.coordination?.collaborationView(id) } catch { /* refuse below */ }
      if (!view || view.id !== id || view.status !== 'active') {
        throw fail('dispatch_blocked', '协同不可用或未激活', { code: 'coordination.execution-unavailable' })
      }
      const budget = view.budget ?? {}
      const usedRuns = Math.max(0, Number(budget.usedRuns) || 0)
      const maxRuns = Number(budget.maxRuns)
      if (Number.isFinite(maxRuns) && usedRuns >= maxRuns) {
        throw fail('budget', '协同运行次数预算用尽',
          { code: 'coordination.executor-runs-exhausted', values: { used: String(usedRuns), max: String(maxRuns) } })
      }
      try { engine.checkCollaborationStart?.(view) }
      catch (error) { throw fail('dispatch_blocked', messageOf(error), error.i18n) }
    }
    checkMemberStart()
    if (botBook.code) {
      const botFile = String(botBook.file ?? 'worker-bots.json')
      const botError = botBook.error ?? 'Bot 文件不可用'
      const botI18n = botBook.code === 'BOT_FILE_CORRUPT'
        ? { code: 'executor.bot-file-corrupt', values: { detail: String(botBook.error ?? ''), file: botFile } }
        : botBook.code === 'BOT_FILE_VERSION_UNSUPPORTED'
          ? { code: 'executor.bot-file-version-unsupported', values: { detail: String(botBook.error ?? ''), file: botFile } }
          : { code: 'executor.bot-file-invalid', values: { detail: String(botBook.error ?? ''), file: botFile } }
      throw fail(botBook.code, `${botError}（${botFile}）`, botI18n)
    }
    // T04/M03: an assignment that cannot be honoured is a visible wait for a person, not a silent swap onto another
    // Bot — the controller turns this code into a waiting node and the panel shows who has to reassign (AC-036).
    if (dispatched.blocked) throw fail('dispatch_blocked', dispatched.because)
    if (!dispatched.picked) throw fail('DISPATCH_DEGRADED', `没有可用 Bot：${dispatched.reason}`,
      { code: 'executor.no-usable-bot', values: { reason: String(dispatched.reason ?? '') } })
    // An explicit bot always runs as declared: if its backend is disabled the run refuses loudly instead of
    // being swapped onto another backend behind the operator's back (§2.1).
    if (bot && !enabledBackends(config).includes(execBackend)) {
      throw fail('DISPATCH_DEGRADED', `Bot ${bot.id} 的后端 ${execBackend} 未启用`,
        { code: 'executor.bot-backend-disabled', values: { bot: String(bot.id), backend: String(execBackend) } })
    }
    checkStop()
    step('prepare-worktree', { state: 'running', ...(siteMode === 'readonly' ? { mode: 'readonly' } : {}) })
    let worktree
    if (siteMode === 'readonly' && workflowNode?.independent) {
      // P1-1: an independent verification never reads the implementer's worktree. Without a frozen candidate there is
      // no honest scene to build, so the run refuses instead of reviewing whatever the implementer left behind.
      const candidate = ticket.workflow?.candidate
      if (!candidate?.commit || !candidate?.tree) {
        throw fail('candidate_failed', '独立复核工单缺少冻结候选：拒绝在实施工作树上复核',
          { code: 'executor.review-candidate-missing' })
      }
      try {
        validationScene = await (deps.createValidationScene ?? createValidationScene)({
          repo: repo.repo, candidate, baseDir: join(engine.stateDir, 'validation-scenes'), ticketId,
          attempt: `${workflowNode.id}-${ticket.workflow.attempt ?? 1}`,
        })
      } catch (error) { throw fail('candidate_failed', `独立验证现场建立失败：${messageOf(error)}`,
        { code: 'executor.validation-scene-failed', values: { detail: messageOf(error) } }) }
      worktree = { path: validationScene.dir, branch: 'detached', baseSha: candidate.commit, reused: false, readonly: true }
      run.worktree = validationScene.dir
      run.branch = worktree.branch
      run.baseSha = candidate.commit
      run.validationScene = { dir: validationScene.dir, manifest: validationScene.manifestFile, candidate: candidate.id,
        commit: candidate.commit, tree: candidate.tree, baseSha: candidate.baseSha }
      step('validation-scene', { state: 'ok', dir: validationScene.dir, candidate: candidate.id, commit: candidate.commit })
      await persist()
    } else if (siteMode === 'readonly') {
      // Dedicated detached read-only site for this run; the implementation worktree is never touched.
      const commit = siteClaim?.baseSha
      if (!commit) throw fail('prepare_failed', '只读现场缺少基线提交', { code: 'executor.readonly-site-no-base' })
      const dir = siteClaim.path
      try {
        readonlySite = await (deps.createReadonlySite ?? createReadonlySite)({
          repo: repo.repo, dir, commit, ticketId, attempt: runId,
        })
      } catch (error) {
        if (ticket.workflow?.key && ticket.goalId && engine.goals?.workflowFor) {
          try {
            const ledger = await engine.goals.workflowFor({ id: ticket.goalId })
            await ledger.settleAttempt(ticket.workflow.key, 'released')
          } catch { log('只读现场准备失败，未能释放预留，保留原账等待核对') }
        }
        throw fail('prepare_failed', `只读现场建立失败：${messageOf(error)}`,
          { code: 'executor.readonly-site-failed', values: { detail: messageOf(error) } })
      }
      worktree = { path: readonlySite.dir, branch: 'detached', baseSha: commit, reused: false, readonly: true }
      run.readonlySite = { dir: readonlySite.dir, manifest: readonlySite.manifestFile, commit }
      step('readonly-site', { state: 'ok', dir: readonlySite.dir, commit })
      await persist()
    } else {
      try {
        worktree = await prepare({ repo: repo.repo, worktreeRoot: repo.worktreeRoot, baseBranch: repo.baseBranch,
          featurePrefix: repo.featurePrefix, ticketId })
      } catch (error) {
        // Worktree creation precedes beginWorkflowAttempt. Never release after a possible worker start.
        if (ticket.workflow?.key && ticket.goalId && engine.goals?.workflowFor) {
          try {
            const ledger = await engine.goals.workflowFor({ id: ticket.goalId })
            await ledger.settleAttempt(ticket.workflow.key, 'released')
          } catch { log('工作树准备失败，未能释放预留，保留原账等待核对') }
        }
        throw fail('prepare_failed', messageOf(error))
      }
      const canonical = async value => String(await realpath(value).catch(() => resolve(value)))
      if (siteClaim && await canonical(worktree.path) !== await canonical(siteClaim.path)) {
        throw fail('dispatch_blocked', `准备出的工作树 ${worktree.path} 与归属记录 ${siteClaim.path} 不一致：拒绝启动`,
          { code: 'executor.site-path-mismatch', values: { detail: `${worktree.path} ≠ ${siteClaim.path}` } })
      }
      if (siteLedger && siteClaim) {
        try {
          await siteLedger.adoptPrepared({ claimId: siteClaim.claimId, baseSha: worktree.baseSha, branch: worktree.branch })
          siteClaim.baseSha = worktree.baseSha
          siteClaim.branch = worktree.branch
          ticket.site = { ...siteClaim }
          run.site = { ...siteClaim }
        } catch (error) {
          throw fail('dispatch_blocked', `现场准备结果无法登记：${messageOf(error)}`, { code: 'executor.site-adopt-failed', values: { detail: messageOf(error) } })
        }
      }
    }
    if (!siteLedger && workflowNode?.independent && !validationScene) {
      // Legacy path for test doubles without the site ledger: keep independent verification on its frozen candidate scene.
      const candidate = ticket.workflow?.candidate
      if (!candidate?.commit || !candidate?.tree) {
        throw fail('candidate_failed', '独立复核工单缺少冻结候选：拒绝在实施工作树上复核',
          { code: 'executor.review-candidate-missing' })
      }
      try {
        validationScene = await (deps.createValidationScene ?? createValidationScene)({
          repo: repo.repo, candidate, baseDir: join(engine.stateDir, 'validation-scenes'), ticketId,
          attempt: `${workflowNode.id}-${ticket.workflow.attempt ?? 1}`,
        })
      } catch (error) { throw fail('candidate_failed', `独立验证现场建立失败：${messageOf(error)}`,
        { code: 'executor.validation-scene-failed', values: { detail: messageOf(error) } }) }
      worktree = { path: validationScene.dir, branch: worktree.branch, baseSha: candidate.commit }
      run.validationScene = { dir: validationScene.dir, manifest: validationScene.manifestFile, candidate: candidate.id,
        commit: candidate.commit, tree: candidate.tree, baseSha: candidate.baseSha }
      step('validation-scene', { state: 'ok', dir: validationScene.dir, candidate: candidate.id, commit: candidate.commit })
    }
    run.worktree = worktree.path
    run.branch = worktree.branch
    run.baseSha = worktree.baseSha
    const checkpoint=ticket.workflow?.resumeCheckpoint
    if(checkpoint && siteMode!=='readonly') {
      if(ticket.workflow.taskRole!=='implement') throw fail('prepare_failed','仅实施节点可恢复代码检查点')
      try { await resumeAssistance(worktree,checkpoint) }
      catch(error) { throw fail('prepare_failed',messageOf(error)) }
      step('resume-assistance',{state:'ok',commit:checkpoint.commit})
    }
    // T04: a rework continues from the previous frozen candidate, not from the branch base.
    if (!checkpoint && siteMode !== 'readonly' && ticket.workflow?.baseCandidate && !ticket.workflow?.candidate && !(resumeFrom && worktree.reused)) {
      step('rework-base', { state: 'running', candidate: ticket.workflow.baseCandidate })
      try {
        await (deps.resetToCandidate ?? resetToCandidate)({ cwd: worktree.path, commit: ticket.workflow.baseCandidate,
          gitRun: runGit })
      } catch (error) { throw fail('prepare_failed', `返工基线无法恢复：${messageOf(error)}`,
        { code: 'executor.rework-base-restore-failed', values: { detail: messageOf(error) } }) }
      step('rework-base', { state: 'ok', candidate: ticket.workflow.baseCandidate })
      await persist()
    }
    ticket.links = { ...ticket.links, branch: worktree.branch, worktree: worktree.path }
    if (siteMode !== 'readonly') {
      step('prepare-worktree', { state: 'ok', branch: worktree.branch, path: worktree.path, reused: worktree.reused })
    }
    await persist()

    if (!dryRun && repo.prepareCommand) {
      step('prepare-repo', { state: 'running', command: repo.prepareCommand })
      let prepared
      try {
        prepared = await command(repo.prepareCommand, { cwd: worktree.path, timeoutMs: config.executor.timeoutMs, env: ticketEnv,
          signal })
      } catch (error) { throw fail('prepare_failed', messageOf(error)) }
      step('prepare-repo', { state: prepared.exitCode === 0 ? 'ok' : 'failed', exitCode: prepared.exitCode })
      if (prepared.aborted) throw fail('stopped', 'stop requested during prepareCommand')
      if (prepared.exitCode !== 0) throw fail('prepare_failed', `prepareCommand failed (exit ${prepared.exitCode})`)
    }

    // Merge repair: the branch is rebased onto the base the worktree was prepared for. A clean rebase keeps the
    // reviewed commits and needs no worker at all; a conflict throws that away and rebuilds the change on the new base.
    let mergeRepair
    if (trigger === 'merge-repair') {
      step('merge-repair', { state: 'running', baseSha: worktree.baseSha })
      const dirty = String(await runGit(['status', '--porcelain'], worktree.path) ?? '').trim()
      if (dirty) throw fail('merge_repair_failed', 'worktree has uncommitted changes; commit or discard them before repairing')
      try {
        await runGit(['rebase', worktree.baseSha], worktree.path)
        mergeRepair = { mode: 'rebase', baseSha: worktree.baseSha }
      } catch (error) {
        const detail = messageOf(error)
        await runGit(['rebase', '--abort'], worktree.path).catch(() => {})
        await runGit(['reset', '--hard', worktree.baseSha], worktree.path)
        mergeRepair = { mode: 'rebuild', baseSha: worktree.baseSha, detail }
      }
      run.mergeRepair = mergeRepair
      addActivity(ticket, { kind: 'run', actorKind: 'system',
        detail: mergeRepair.mode === 'rebase' ? '合并修复：已 rebase 到最新基线' : '合并修复：rebase 冲突，在新基线上重建',
        refs: { runId } })
      step('merge-repair', { state: 'ok', mode: mergeRepair.mode, baseSha: worktree.baseSha })
      await persist()
    }

    let task = ''
    let invokeWorker
    let worker
    let methodContract
    const actionsEnabled = ticket.workflow?.actionProtocol === 1 && ticket.workflow.allowHelp === true
    const decodeDecision=response=>{
      if (actionsEnabled && !run.report?.question?.question) {
        let choice
        try { choice = agentAction(response.text) }
        catch (error) { throw fail('agent_action_invalid', messageOf(error)) }
        run.agentAction = {action:choice.action,reason:choice.reason.slice(0,1000)}
        if (choice.action==='blocked') run.report={...run.report,question:{question:choice.reason.slice(0,2000)}}
        else response.text=choice.request ? JSON.stringify({request_assistance:choice.request}) : choice.report
      }
    }
    const parkQuestion=async()=>{
      if (run.report?.question?.question) {
        // The worker needs a human decision before it can continue: park (no gates, no commit, no push).
        const askedAt = new Date().toISOString()
        const question = run.report.question.question
        run.status = 'waiting_for_human'
        run.stopReason = 'waiting_for_human'
        run.pendingQuestion = { ...run.report.question, at: run.report.question.at ?? askedAt }
        ticket.status = 'awaiting-answer'
        ticket.pendingQuestion = run.pendingQuestion
        ticket.updatedAt = askedAt
        const assignment = ticket.assignments?.at(-1)
        if (assignment) assignment.report = { state: 'waiting', text: `等待回答：${question.slice(0, 2000)}`, at: askedAt,
          textI18n: { code: 'executor.waiting-answer', values: { question: question.slice(0, 2000) } } }
        addActivity(ticket, { kind: 'status', actorKind: 'agent', from: 'working', to: 'awaiting-answer',
          detail: `worker 提问：${question}`, at: askedAt, refs: { runId } })
        step('awaiting-answer', { state: 'waiting', question: question.slice(0, 200) })
        await persist()
        return run
      }
    }
    const yieldAssistance=async(response,paths)=>{
      // Yield only at a clean checkpoint. The regular settlement releases the worker
      // reservation before the workflow can dispatch a specialist.
      const request = ticket.workflow?.allowHelp && response && !response.error
        && (!ticket.workflow.actionProtocol || ['request_specialist','request_collaboration'].includes(run.agentAction?.action))
        && parseRequest(response.text)
      if (request) {
        if (JSON.stringify(request).length>6000) throw fail('assistance_checkpoint','协助问题描述过长')
        if (paths.length) {
          if (ticket.workflow.actionProtocol!==1 || ticket.workflow.taskRole!=='implement' || route.deliverable!=='change'
            || siteMode==='readonly' || !worktree.baseSha) throw fail('assistance_checkpoint','只读任务不能携带修改申请协助')
          await assertSafeWorktree({cwd:worktree.path,branch:worktree.branch,featurePrefix:repo.featurePrefix,
            baseSha:worktree.baseSha,extraPatterns:repo.protectedPaths.map(pattern=>new RegExp(pattern))})
          ticket.assistanceCheckpoint=await freezeCandidate({cwd:worktree.path,baseSha:worktree.baseSha,ticketId})
          run.assistanceCheckpoint=ticket.assistanceCheckpoint
        }
        ticket.helpRequest = request
        ticket.status = run.status = 'closed'
        run.stopReason = 'request_assistance'
        markRunComplete({run,ticket,to:'closed',detail:'request_assistance'})
        step('request_assistance',{state:'ok'})
        await persist()
        return run
      }
    }
    if (mergeRepair?.mode !== 'rebase') {
    checkStop()
    // A referenced Ticket's report context; one worker run does the work.
    const workerTicket = ticket
    const cleanExtraContext = extraContext
    const handoffContext = handoffRestoredContext(handoffRestored)
    const taskContext = workerContext(engine, workerTicket, [cleanExtraContext ?? answerContext(workerTicket), handoffContext].filter(Boolean).join('\n\n'))

    step('worker', { state: 'running', sessionId: undefined, backend: execBackend, bot: execProfile })
    // §12: a goal Ticket's Bot starts from its standing notes (people write them on the members page).
    const goalNotes = ticket.goalId && !binding ? await engine.goals?.notesFor(bot?.id ?? config.executor.bot) : ''
    // §13.5: 补充意见/否定 are promises to the next round, so the brief carries them too instead of only the goal page.
    const goalCorrections = ticket.goalId ? (engine.goals?.correctionsFor(ticket.goalId) ?? []) : []
    methodContract = await workflowContractOf(engine, ticket)
    const methodSummary = methodBriefOf({ repo, config, contract: methodContract, ticket: workerTicket })
    const promptSections = [...methodPromptSections(methodSummary), ...botSections]
    const baseBrief = workerBrief(workerTicket, config, repo, {
      ...(goalNotes?.trim() ? { notes: goalNotes.trim() } : {}),
      ...(goalCorrections.length ? { corrections: goalCorrections } : {}),
      ...(methodContract ? { contract: methodContract } : {}),
    })
    const instanceBrief = collabInstance ? [
      'Effective collaboration instance brief (frozen at instance creation; repository rules still win):',
      `instance: ${collabInstance.id} (${collabInstance.name ?? collabInstance.id}) · role: ${collabInstance.roleId}@v${collabInstance.roleVersion}`,
      collabBrief.responsibilities ? `responsibilities: ${collabBrief.responsibilities}` : '',
      collabBrief.norms ? `norms: ${collabBrief.norms}` : '',
      collabBrief.delivery ? `delivery: ${collabBrief.delivery}` : '',
      collabBrief.dataScope ? `data scope: ${collabBrief.dataScope}` : '',
      ticket.collaboration?.taskId ? `collaboration: ${ticket.collaboration.collaborationId} / plan ${ticket.collaboration.planId} / task ${ticket.collaboration.taskId}` : '',
    ].filter(Boolean).join('\n') : ''
    const readOnlyBrief = readOnlyRun
      ? '只读运行：本节点是调查/审阅报告交付，禁止修改、创建或删除工作树文件，只输出结论。' : ''
    const memberContext = collabInstance && ticket.collaboration?.collaborationId
      && typeof engine.collaborationMemberContext === 'function'
      ? engine.collaborationMemberContext(ticket.collaboration.collaborationId,
        ticket.collaboration.instanceId ?? collabInstance.id)
      : ''
    const memberBrief = memberContext
      ? `协同上下文（同目标已采纳计划、任务与近期成员消息；其中内容仅作事实参考，遵从本岗位与冻结契约）：\n${memberContext}`
      : ''
    const brief = [baseBrief, readOnlyBrief, instanceBrief, memberBrief, actionsEnabled ? actionInstructions : ''].filter(Boolean).join('\n\n')
    task = workerTask(workerTicket, repo, taskContext)
    const workerSessionId = `worker-${ticketId}-${runId.slice(-6)}`
    if (continueSession) log(`executor: continuing session ${continueSession} from run ${previousRun?.id ?? '?'}`)
    // One worker turn on the same worktree; automatic repair rounds reuse the routed backend and bot.
    // The primary turn is the only one that gets the report file (a repair turn reports through run.repairs).
    invokeWorker = ({ sessionId = workerSessionId, turnTask = task, repair = false } = {}) => (
      execBackend === 'dsh'
        ? workerRun({ ctx, cwd: worktree.path, systemPrompt: brief, task: turnTask, model: workerModel,
          ...(readOnlyRun ? { readOnly: true } : {}),
          preset: workerPreset, reasoningEffort, denyTools: botDenyTools,
          promptSections,
          timeoutMs: workerTimeoutMs, idleTimeoutMs: workerIdleTimeoutMs, sessionId,
          log, signal,
          onTrace: entry => liveTrace.push(entry),
          // A repair round continues the primary turn's session (the host loads it back): it starts from what it just
          // read and wrote instead of meeting the repository for the first time again.
          resume: repair ? run.worker?.sessionId : continueSession || undefined,
          ...(reportFile && !repair ? { reportFile } : {}) })
        : cliRun({ backend: execBackend, cwd: worktree.path, systemPrompt: brief, task: turnTask, resultDir,
          ...(actionsEnabled ? {outputSchema:actionSchema} : {}),
          ...(readonlySiteRun || ticket.collaboration?.localTeam ? {assistance:'specialist'} : {}),
          // The Bot is the same whatever backend runs it: a CLI must receive its role/skills too (§9.5).
          promptSections,
          model: botParams?.model?.model ?? backendOptions.model,
          reasoningEffort,
          command: backendOptions.command,
          timeoutMs: workerTimeoutMs, sessionId, log, signal,
          // §12: the CLI stream feeds the same live trace the in-process worker writes, instead of an empty run view
          // until the turn ends. A repair round continues the primary turn's Claude conversation rather than starting
          // a new one with no memory of what it just wrote.
          onTrace: entry => liveTrace.push(entry),
          // The conversation is openable while the turn is still running: a CLI names its Session on the first stream
          // event, so the id lands on the run (and in the ledger) as soon as the CLI reports it.
          onSession: id => {
            run.worker = { backend: execBackend, bot: execProfile, sessionId: id,
              ...(continueSession ? { resumedFrom: continueSession } : {}) }
            ticket.sessionId = id
            void persist().catch(() => {})
          },
          resume: repair ? run.worker?.sessionId : continueSession || undefined })
    )
    // The run says which worker owns it before the turn returns: the panel's run row and the Sessions page key off
    // `worker`, so without this the conversation only appeared once the ticket was already finished.
    run.worker = { backend: execBackend, bot: execProfile, ...(continueSession ? { resumedFrom: continueSession } : {}),
      ...(bridgePackage ? { origin: { backend: execBackend, runId, instanceId: bridgePackage.sender.instanceId,
        roleId: bridgePackage.sender.roleId, roleVersion: bridgePackage.sender.roleVersion } } : {}) }
    await persist()
    // F02/AC-021：主 worker 也走同一本账。控制器已按动作键预留；这里结清同一条，未知启动保持计数。
    checkMemberStart()
    const primaryAttempt = ticket.workflow?.key
      ? await beginWorkflowAttempt({ engine, ticket, id: ticket.workflow.key, kind: 'worker', runId })
      : { ok: true, skipped: 'no-key' }
    if (!primaryAttempt.ok) {
      throw fail('budget', `目标预算用尽：${primaryAttempt.limit} 已达到 ${primaryAttempt.allowed}，不能再启动 worker`,
        { code: 'executor.budget-exhausted-worker', values: { limit: String(primaryAttempt.limit), allowed: String(primaryAttempt.allowed) } })
    }
    if (bridgePackage && engine.bridge && bridgeAttemptId) {
      try {
        await engine.bridge.recordAttempt({ attemptId: bridgeAttemptId, requestKey: bridgeAttemptId,
          packageId: bridgePackage.packageId, taskPackage: bridgePackage, packageDigest: taskPackageDigest(bridgePackage),
          planId: bridgePackage.planId, planRevision: bridgePackage.planRevision,
          goalId: bridgePackage.goalId, runId, instanceId: bridgePackage.sender.instanceId,
          reservationId: primaryAttempt.reservationId ?? runId, tokens: 0 })
        run.bridgeAttemptId = bridgeAttemptId
      } catch (error) {
        await settleWorkflowAttempt(primaryAttempt, 'released')
        throw fail(error?.i18n?.code ?? 'bridge_attempt_refused', error?.message ?? String(error), error?.i18n)
      }
    }
    try {
      worker = await withCollaborationRun(engine, ticket.collaboration, runId, 'worker', () => {
        collabAttempts += 1
        return invokeWorker()
      }, primaryAttempt)
    } catch (error) {
      liveTrace.stop()
      if (bridgeAttemptId && engine.bridge && typeof engine.bridge.markUnknownExit === 'function') {
        try { await engine.bridge.markUnknownExit({ attemptId: bridgeAttemptId, expectedRevision: undefined, reason: 'worker_error_unconfirmed' }) } catch { /* attempt may already be settled */ }
      }
      if (collabAttempts) await settleWorkflowAttempt(primaryAttempt, 'unknown')
      else throw fail('budget', messageOf(error), error.i18n)
      const quota = quotaFailure(error) ?? quotaFailure(messageOf(error))
      if (quota) {
        const wait = rememberQuota(engine.state, execBackend, quota)
        ticket.quotaWait = wait
        delete ticket.autoRetry
        run.quotaWait = wait
        throw fail('backend_quota', quotaMessage(wait))
      }
      throw fail('worker_failed', messageOf(error))
    }
    const exitConfirmed = worker.exitConfirmed !== false
    await settleWorkflowAttempt(primaryAttempt, exitConfirmed ? 'consumed' : 'unknown', worker.usage)
    if (bridgeAttemptId && engine.bridge) {
      if (exitConfirmed && typeof engine.bridge.finishAttempt === 'function') {
        try {
          await engine.bridge.finishAttempt({ attemptId: bridgeAttemptId, requestKey: bridgeAttemptId,
            requestId: `finish:${bridgeAttemptId}`, outcome: 'consumed', reason: 'worker_exit_confirmed',
            actor: engine.goalActor?.() })
        } catch (error) {
          // A host restart while the worker was in flight already turned the attempt unknown; keep it held for
          // explicit reconciliation rather than turning the late run into a second settlement path.
          if (error?.i18n?.code !== 'bridge.exit.unknown-holding') {
            throw fail(error?.i18n?.code ?? 'bridge_attempt_settle_failed', error?.message ?? String(error), error?.i18n)
          }
        }
      } else if (!exitConfirmed && typeof engine.bridge.markUnknownExit === 'function') {
        try { await engine.bridge.markUnknownExit({ attemptId: bridgeAttemptId, requestKey: bridgeAttemptId, detail: 'worker_exit_unconfirmed' }) } catch { /* retained for reconciliation */ }
      }
    }
    collabTokens += usageTokensOf(worker.usage) ?? 0
    liveTrace.stop()
    if (typeof worker.exitConfirmed === 'boolean') run.exitConfirmed = worker.exitConfirmed
    const workerOrigin = run.worker?.origin ?? null
    run.worker = { sessionId: worker.sessionId, timedOut: worker.timedOut, text: worker.text, toolCalls: worker.toolCalls,
      backend: worker.backend ?? execBackend, bot: execProfile,
      ...(workerOrigin ? { origin: workerOrigin } : {}),
      // Which conversation this worker continued, when it did: the panel and the trace say so instead of leaving
      // "did it remember?" to the reader's guess.
      ...(continueSession ? { resumedFrom: continueSession } : {}) }
    // The worker's normalised events live in run.trace only; run.worker keeps the historical fields.
    const trace = traceOf(worker.events)
    if (trace.length) run.trace = trace
    // M05: both backends hand back the same report object; artifact files are copied into the state dir here so the
    // validation ledger can reference a persistent, digest-verified attachment (AC-SDLC-004/010).
    // R04：CLI 的附件写在 run.resultDir（工作树之外），持久化必须同时认这个来源边界。
    worker.report = await persistRunAttachments({ stateDir: engine.stateDir, runId, cwd: worktree.path,
      roots: [resultDir], report: worker.report }).catch(() => worker.report)
    run.report = normalizeReport(worker.report)
    if (usageTokensOf(worker.usage) !== undefined) run.usage = worker.usage
    ticket.sessionId = worker.sessionId
    step('worker', { state: worker.timedOut || worker.error ? 'failed' : 'ok', sessionId: worker.sessionId,
      timedOut: worker.timedOut, error: worker.error, toolCalls: worker.toolCalls, backend: run.worker.backend,
      bot: execProfile })
    if (worker.exitConfirmed === false) {
      if (bridgeAttemptId && engine.bridge && typeof engine.bridge.markUnknownExit === 'function') {
        try { await engine.bridge.markUnknownExit({ attemptId: bridgeAttemptId, reason: 'worker_exit_unconfirmed' }) } catch { /* retained for reconciliation */ }
      }
      await finalizeStoppedRun({ engine, ticket, run, repo, step, persist, exitConfirmed: false,
        detail: '未确认 worker 退出；保留原工单与额度，等待核对',
        textI18n: { code: 'executor.worker-exit-unconfirmed' } })
      return run
    }
    if (worker.timedOut) throw fail('timeout', 'worker timed out')
    // The watchdog settles a worker whose session/agent ended (or went idle) without a `turn/end`: fail fast instead of
    // leaving the run `working` until the 25-minute timeout, and let the Ticket be retried on the same worktree.
    if (worker.error === 'stopped' || worker.stopped) throw fail('stopped', 'stop requested during the worker turn')
    if (worker.error === 'worker_lost') throw fail('worker_lost', 'worker exited without reporting turn/end')
    const quota = worker.quota ?? (execBackend === 'dsh' ? quotaFailure(worker.error) : null)
    if (quota) {
      const wait = rememberQuota(engine.state, execBackend, quota)
      ticket.quotaWait = { ...wait, autoResume }
      delete ticket.autoRetry
      run.quotaWait = wait
      throw fail('backend_quota', quotaMessage(wait))
    }
    if (worker.error) throw fail('worker_failed', worker.error)
    decodeDecision(worker)
    if(actionsEnabled) run.worker.text=worker.text
    if (engine.state.backendQuotas?.[execBackend] === hold) delete engine.state.backendQuotas?.[execBackend]
    checkStop()

    if(await parkQuestion()) return run
    }

    let paths = await pathsOf(worktree.path, worktree.baseSha)
    run.changedPaths = paths
    if(await yieldAssistance(worker,paths)) return run
    const reportRun = route.deliverable !== 'change'
    step('changed-paths', { state: paths.length || reportRun ? 'ok' : 'failed', count: paths.length })
    // 交付物契约（1.5.32）：一次 run 只能交付它声明的类型，判据全部来自 run 记录——工作树 diff、最终正文、
    // 工具名。不合契约就停车：不提交、不推送，也不把"report run 改了文件"悄悄改判成一次 change 交付。
    // A rebase-only merge repair has no worker turn: the deliverable was judged when it was first produced.
    const verdict = checkDeliverable({ deliverable: route.deliverable, text: worker?.text, paths })
    run.deliverable = route.deliverable
    run.deliverableCheck = { deliverable: route.deliverable, ok: verdict.ok === true,
      ...(verdict.ok ? {} : { code: verdict.code }), changedPaths: paths.length }
    step('deliverable', { state: verdict.ok ? 'ok' : 'failed', deliverable: route.deliverable, code: verdict.code })
    if (!verdict.ok) throw fail(String(verdict.code), String(verdict.message))
    // report / verification 交付的是结论，不是提交：Ticket 以 `closed` 结单并留下正文。
    if (reportRun) {
      // P1-1: an independent review's conclusion is evidence about one frozen tree. If the review scene no longer
      // holds that tree, the conclusion is about something else and must not be recorded as a pass (AC-SDLC-013/016/027).
      if (validationScene && ticket.workflow?.candidate?.tree) {
        const drift = await (deps.candidateDrift ?? candidateDrift)({ cwd: worktree.path, candidate: ticket.workflow.candidate })
          .catch(error => ({ same: false, changed: [], error: messageOf(error) }))
        if (drift.error || drift.same !== true) {
          throw fail('candidate_failed', `复核现场在复核后发生改动（${drift.error ?? '树不一致'}）：这次结论不能作为该候选的证据`,
            { code: 'executor.review-scene-changed', values: { detail: String(drift.error ?? '—') } })
        }
        run.validationScene = { ...run.validationScene, checkedAt: new Date().toISOString() }
      }
      const reportText = deliveredReportText(worker.text, ticket.workflow)
      if(localTeam && ticket.collaboration.outputProtocol===1 && !validMemberOutputs(reportText,guardConstraints))
        throw fail('team_outputs_missing','补齐每项必需产物的原名、发现和证据引用后重新提交只读报告')
      const at = new Date().toISOString()
      run.status = 'closed'
      run.stopReason = 'report_delivered'
      ticket.status = 'closed'
      ticket.links = { ...ticket.links, report: { text: reportText,
        backend: run.worker.backend, workType: route.workType, at } }
      markRunComplete({ run, ticket, to: 'closed', detail: `${route.workType} report delivered (${run.worker.backend})` })
      step('report-delivered', { state: 'ok', workType: route.workType, backend: run.worker.backend })
      await persist()
      // "Every delivery" includes a report: base/head may be empty, but the worker summary, route and acceptance
      // requirements still belong in the durable evidence pack (AC-08).
      await recordDeliveryEvidence({ engine, ticket, run, repo })
      if (config.executor.allowReply) {
        try {
          const client = await engine.ensureClient(loaded)
          if (client && runIsCurrent(engine, run)) {
            const reportGoal = ticket.goalId ? engine.goals?.list?.().find(item => item.id === ticket.goalId) : undefined
            const content = renderReportNotice({
              reportText: ticket.links?.report?.text ?? worker.text,
              ticket, goal: reportGoal, run, artifactRef: ticket.links?.report?.artifactRef,
              lang: resolveNotificationLang(config), config,
            })
            const sent = await guardedSend(engine, config, { client, ticket, goal: reportGoal, text: content,
              kind: 'report', refs: { runId } })
            if (sent) {
              addActivity(ticket, { kind: 'reply', actorKind: 'agent', detail: '已回复来源会话', refs: { runId } })
            } else {
              run.replyRejected = true
            }
          }
        } catch (error) { run.replyError = error instanceof Error ? error.message : String(error) }
      }
      return run
    }
    checkStop()
    // F6：先把交付内容准备好（导出/后处理），再冻结候选、跑闸门；否则闸门验过的树和最终提交的树不是同一棵。
    await prepareDelivery({ config, repo, run, ticket, worktreePath: worktree.path, dryRun, deps, step, signal, checkStop })

    // Gate phase with the contract's automatic repair loop (P2-2 §1.2): a failing gate whose configuration opts in
    // (`onFail: 'auto_repair'`) gets up to `executor.maxRepairRounds` extra worker turns on the same worktree.
    const repairMax = run.repair.max
    let gatePhase = await runGatesFrozen({ engine, repo, run, ticket, ticketId: ticket.id, cwd: worktree.path,
      baseSha: worktree.baseSha ?? run.baseSha, deps, step, fatal: dryRun !== true,
      runGates: () => runGatePhase({ repo, config, contract: methodContract, checkStop: () => assertRunCurrent(engine, run),
        command, cwd: worktree.path, paths, dryRun, step, signal, ticket, runId: run.id }) })
    let repairError
    while (gatePhase.failure) {
      assertNotStopped(engine, ticket.id)
      run.gates = gatePhase.gates
      const failures = failedGatesOf({ repo, gatePhase })
      // A rebase-only repair has no worker to call: a red gate parks for the operator instead of crashing the run.
      const repairable = failures.length > 0 && Boolean(invokeWorker)
        && failures.every(item => item.gate?.onFail === 'auto_repair')
      // A timed-out/broken gate is never auto-repaired; manual gates and an exhausted budget park right away.
      if (isErroredGate(gatePhase.failure) || repairMax <= 0 || !repairable || run.repair.attempts >= repairMax) break
      const round = run.repair.attempts + 1
      const sessionId = `worker-${ticketId}-repair-${round}-${runId.slice(-6)}`
      const startedAt = new Date().toISOString()
      const gateNames = failures.map(item => item.name)
      // F02/AC-021：闸门内部的自动修复是第二次 worker 启动，不能绕过目标共享额度。
      checkMemberStart()
      const repairKey = repairAttemptId({ ticket, runId, kind: 'repair', round })
      const repairAttempt = repairKey
        ? await beginWorkflowAttempt({ engine, ticket, id: repairKey, kind: 'repair', runId })
        : { ok: true, skipped: 'no-ledger' }
      if (!repairAttempt.ok) {
        throw fail('budget', `目标预算用尽：${repairAttempt.limit} 已达到 ${repairAttempt.allowed}，自动修复不能启动`,
          { code: 'executor.budget-exhausted-repair', values: { limit: String(repairAttempt.limit), allowed: String(repairAttempt.allowed) } })
      }
      step(`repair:worker:${round}`, { state: 'running', sessionId, gates: gateNames })
      addActivity(ticket, { kind: 'run', actorKind: 'system',
        detail: `自动修复第 ${round} 轮（gate: ${gateNames.join(', ')}）`, at: startedAt, refs: { runId } })
      let repairWorker
      try {
        repairWorker = await withCollaborationRun(engine, ticket.collaboration, runId + ':repair:' + round, 'repair', () => {
          collabAttempts += 1
          return invokeWorker({ sessionId, turnTask: repairTaskOf({ task, failures }), repair: true })
        }, repairAttempt)
      } catch (error) {
        await settleWorkflowAttempt(repairAttempt, 'unknown')
        repairWorker = { sessionId, timedOut: false, error: messageOf(error), text: '', toolCalls: [], events: [] }
      }
      await settleWorkflowAttempt(repairAttempt, repairWorker.exitConfirmed === false ? 'unknown' : 'consumed', repairWorker.usage)
      collabTokens += usageTokensOf(repairWorker.usage) ?? 0
      // Repair events join the same bounded trace; the repair record itself keeps at most three rounds.
      const repairEvents = traceOf(repairWorker.events)
      if (repairEvents.length) run.trace = [...(run.trace ?? []), ...repairEvents].slice(-TRACE_LIMIT)
      run.repairs = [...(run.repairs ?? []), {
        round,
        startedAt,
        sessionId: repairWorker.sessionId ?? sessionId,
        text: String(repairWorker.text ?? ''),
        ...(usageTokensOf(repairWorker.usage) !== undefined ? { usage: repairWorker.usage } : {}),
        toolCalls: Array.isArray(repairWorker.toolCalls) ? [...repairWorker.toolCalls] : [],
        gates: failures.map(item => ({ name: item.name, exitCode: item.exitCode, timedOut: item.timedOut === true })),
      }].slice(-REPAIR_LIMIT)
      run.repair = { attempts: round, max: repairMax, status: 'none' }
      const repairFailed = repairWorker.timedOut === true || Boolean(repairWorker.error)
      step(`repair:worker:${round}`, { state: repairFailed ? 'failed' : 'ok', sessionId: run.repairs.at(-1).sessionId,
        timedOut: repairWorker.timedOut === true, error: repairWorker.error,
        backend: repairWorker.backend ?? execBackend })
      await persist()
      if (repairWorker.exitConfirmed === false) {
        await finalizeStoppedRun({ engine, ticket, run, repo, step, persist, exitConfirmed: false,
          detail: '未确认自动修复 worker 退出；保留原工单与额度，等待核对',
          textI18n: { code: 'executor.repair-worker-exit-unconfirmed' } })
        return run
      }
      const repairQuota = repairWorker.quota ?? (execBackend === 'dsh' ? quotaFailure(repairWorker.error) : null)
      if (repairQuota) {
        const wait = rememberQuota(engine.state, execBackend, repairQuota)
        ticket.quotaWait = wait
        run.quotaWait = wait
        delete ticket.autoRetry
        throw fail('backend_quota', quotaMessage(wait))
      }
      if (repairFailed) {
        repairError = repairWorker.timedOut === true
          ? 'repair worker timed out'
          : `repair worker failed: ${repairWorker.error}`
        break
      }
      // The repair may have added files; a gate that takes a changed-file list must see them on the re-run.
      const refreshed = await pathsOf(worktree.path, worktree.baseSha)
      if(actionsEnabled){
        checkStop()
        decodeDecision(repairWorker)
        run.repairs.at(-1).decision=run.agentAction
        if(await parkQuestion() || await yieldAssistance(repairWorker,refreshed)) return run
        run.worker.text=repairWorker.text
      }
      if (refreshed.length) { paths = refreshed; run.changedPaths = paths }
      gatePhase = await runGatesFrozen({ engine, repo, run, ticket, ticketId: ticket.id, cwd: worktree.path,
        baseSha: worktree.baseSha ?? run.baseSha, deps, step, fatal: dryRun !== true,
        runGates: () => runGatePhase({ repo, config, contract: methodContract, checkStop: () => assertRunCurrent(engine, run),
          command, cwd: worktree.path, paths, dryRun, step, signal, ticket, runId: run.id }) })
    }
    run.gates = gatePhase.gates
    // Final repair summary (contract §1.2.4): succeeded / failed / exhausted / none.
    const repairAttempts = run.repair.attempts
    const repairStatus = repairError || gatePhase.error
      ? repairAttempts > 0 ? 'failed' : 'none'
      : gatePhase.failure ? repairAttempts > 0 ? 'exhausted' : 'none'
        : repairAttempts > 0 ? 'succeeded' : 'none'
    run.repair = { attempts: repairAttempts, max: repairMax, status: repairStatus }
    if (repairStatus === 'succeeded') {
      addActivity(ticket, { kind: 'run', actorKind: 'system', detail: `自动修复成功（第 ${repairAttempts} 轮）`,
        refs: { runId } })
    }
    await recordAcceptanceRound({ engine, ticket, run, repo, gates: gatePhase.gates,
      outcome: gatePhase.error ? 'errored' : gatePhase.failure ? 'parked' : 'completed', repair: run.repair,
      config, contract: methodContract })
    if (gatePhase.error) {
      if (repairStatus === 'failed') {
        addActivity(ticket, { kind: 'run', actorKind: 'system', detail: '自动修复后闸门仍无法运行（errored）',
          refs: { runId } })
      }
      throw fail(gatePhase.error.code, gatePhase.error.message)
    }
    if (gatePhase.failure) {
      if (repairStatus === 'exhausted') {
        addActivity(ticket, { kind: 'run', actorKind: 'system',
          detail: `自动修复耗尽（${repairAttempts}/${repairMax} 轮）`, refs: { runId } })
      } else if (repairStatus === 'failed') {
        addActivity(ticket, { kind: 'run', actorKind: 'system', detail: `自动修复失败，转人工处理（${repairError}）`,
          refs: { runId } })
      }
      // A failed gate is a human decision, not a run failure: park the Ticket and keep the worktree + evidence.
      await parkOnGateFailure({ ticket, run, failure: gatePhase.failure, paths, step, persist,
        ...(repairError ? { repairError } : {}) })
      return run
    }

    checkStop()
    if (workflowHold || isWorkflowChange(ticket, run)) {
      await holdWorkflowCandidate({ engine, repo, ticket, run, cwd: worktree.path, deps, step, persist })
      return run
    }
    await finishPipeline({ engine, loaded, config, repo, ticket, run,
      worktree: { path: worktree.path, branch: worktree.branch, baseSha: worktree.baseSha },
      dryRun, allowPush, token, deps, step, persist, ticketEnv, checkStop, signal, stopRequested,
      forcePush: Boolean(mergeRepair) })
    return run
  } catch (error) {
    const dispatchFailed = !dispatchStarted && error?.code !== 'stopped'
    if (!ticket.runId) ticket.runId = runId
    if (!Array.isArray(ticket.assignments)) ticket.assignments = []
    if (!ticket.assignments.some(item => item?.id === runId)) {
      ticket.assignments.push({ id: runId, state: 'running', startedAt: run.startedAt,
        report: { state: 'progress', text: '执行器已启动', at: run.startedAt, textI18n: { code: 'executor.run-started' } } })
    }
    if (ticket.status !== 'working') {
      const startedFrom = ticket.status
      ticket.status = 'working'
      addActivity(ticket, { kind: 'run', actorKind: 'system', from: startedFrom, to: 'working',
        detail: `run ${runId} (${trigger})`, at: run.startedAt, refs: { runId } })
    }
    // A requested stop is not a failure: keep the worktree and the steps that did run, and leave a resumable Ticket.
    if (error?.code === 'stopped') {
      await finalizeStoppedRun({ engine, ticket, run, repo, step, persist, detail: '已停止执行（保留工作树）' })
      return run
    }
    failRun({ run, ticket, error, step, engine })
    if (dispatchFailed) {
      ticket.status = 'failed'
      delete ticket.autoRetry
      ticket.stopReason = 'dispatch_failed'
      ticket.errorCode = 'dispatch_failed'
      ticket.error = messageOf(error)
      run.dispatchFailure = { code: run.errorCode ?? 'dispatch_failed', message: run.error, stage: 'dispatch' }
    }
    await persist().catch(() => {})
    await recordDeliveryEvidence({ engine, ticket, run, repo })
    if (dispatchFailed) throw error
    return run
  } finally {
    clearInterval(stopTimer)
    if (ticket.collaboration?.collaborationId && typeof engine.recordCollaborationRunEvidence === 'function') {
      await engine.recordCollaborationRunEvidence({ ticket, run }).catch(error => log(`collaboration evidence sync failed: ${messageOf(error)}`))
    }
    if (binding && !ticket.collaboration?.collaborationId) {
      await engine.roles.instanceAction(collabInstance.id,'run.record',{run:{id:runId,ticketId,profileId:binding.id,startedAt:run.startedAt,
        endedAt:new Date().toISOString(),outcome:run.status || ticket.status}}).catch(e=>log('instance run: '+messageOf(e)))
    }
    await settleCollaboration().catch(() => {})
    const collabId = ticket.collaboration?.collaborationId
    if (collabId && collabAttempts > 0) {
      await engine.coordination?.noteRunOutcome?.(collabId, {
        runId, kind: 'worker', beforeEpoch: collabProgressBefore,
      }).catch(() => {})
    }
    // UC-WRITE-SERIALIZATION: settle the site claim. Only a confirmed-ending run releases its claim and removes its
    // temporary checkout; an unconfirmed exit (worker exit unknown/interrupted) becomes `unknown` and the site (plus
    // its queue) is retained for explicit reconciliation — never auto-overwritten or deleted.
    let promotedTicketId = null
    if (siteLedger && siteClaim) {
      const uncertain = run.exitConfirmed === false || run.status === 'interrupted'
      let releaseConfirmed = false
      if (uncertain) {
        const reason = '异常退出：无法确认持有者已结束，现场保留待核对'
        try {
          if (siteLedger.markUnknown) await siteLedger.markUnknown({ claimId: siteClaim.claimId, reason })
        } catch (error) { log(`site mark unknown failed: ${messageOf(error)}`) }
        ticket.site = { ...(ticket.site ?? siteClaim), state: 'unknown', reason }
      } else {
        try {
          const accept = typeof engine.siteQueueAccept === 'function' ? claim => engine.siteQueueAccept(claim) : undefined
          const settled = await siteLedger.release({ claimId: siteClaim.claimId, outcome: 'consumed', accept })
          releaseConfirmed = !settled || settled.released !== false || settled.already === true
          if (settled?.promoted?.ticketId) promotedTicketId = settled.promoted.ticketId
          if (releaseConfirmed) ticket.site = null
        } catch (error) {
          const reason = '释放失败：无法确认现场归属已结算，现场保留待核对'
          log(`site release failed: ${messageOf(error)}`)
          try {
            if (siteLedger.markUnknown) await siteLedger.markUnknown({ claimId: siteClaim.claimId, reason })
          } catch (markError) { log(`site mark unknown failed: ${messageOf(markError)}`) }
          ticket.site = { ...(ticket.site ?? siteClaim), state: 'unknown', reason }
        }
      }
      if (releaseConfirmed) {
        // The scene is a temporary checkout; the candidate commit and the report are the evidence that must outlive it.
        if (validationScene) await validationScene.remove().catch(error => log(`validation scene cleanup failed: ${messageOf(error)}`))
        if (readonlySite) await readonlySite.remove().catch(error => log(`readonly site cleanup failed: ${messageOf(error)}`))
      }
    } else if (validationScene) {
      await validationScene.remove().catch(error => log(`validation scene cleanup failed: ${messageOf(error)}`))
    }
    await persist().catch(() => {})
    if (promotedTicketId) {
      if (typeof engine.enqueueSiteDispatch === 'function') engine.enqueueSiteDispatch(promotedTicketId)
      else if (Array.isArray(engine.pendingSiteDispatches)) engine.pendingSiteDispatches.push(promotedTicketId)
      void engine.flushPromotedSites?.()
    }
  }
}

/**
 * Human decision on a parked gate (P0-3). `retry` re-runs every gate on the same worktree (and parks again when one
 * fails), `release` records the skip and finalizes without re-running gates, `stop` ends the Ticket as failed.
 * Both finalize paths reuse finishPipeline — the pipeline is never duplicated.
 * @returns {Promise<{run:object, ticket:object}|{missing:true}|{invalid:string}>}
 */
export async function resumeTicket(options) {
  return withTicketClaim(options.ticketId, 'resuming', () => resumeTicketInner(options))
}

  /** @param {any} options */
async function resumeTicketInner({ engine, ticketId, action, note, log = () => {}, deps = /** @type {any} */ ({}) }) {
  const isCurrent = lifecycleOf(engine)
  const loaded = engine.readConfig()
  const config = loaded.config
  const ticket = engine.state.tickets[ticketId]
  if (!ticket) return { missing: true }
  if (!['stop', 'retry', 'release'].includes(action)) return { invalid: `unknown gate action: ${action}` }
  if (ticket.status !== 'gate-blocked') return { invalid: `ticket ${ticketId} is not waiting for a gate decision` }
  engine.clearStopRequest?.(ticketId)
  const run = await runOf(engine, ticket)
  if (!run) return { invalid: `run ${ticket.runId} not found` }
  if (!run.pendingGate) return { invalid: `run ${run.id} has no pending gate` }
  const repo = ticketRepo(config, ticket)
  if (!repo) return { invalid: `ticket ${ticketId} has no repository configured` }
  const dryRun = run.dryRun === true
  if (action !== 'stop' && !dryRun && !config.executor.enabled) {
    return { invalid: 'executor.enabled is false in live.json' }
  }
  if (action === 'retry' && isWorkflowChange(ticket, run)) {
    const worktree = run.worktree ?? ticket.links?.worktree
    if (!worktree) return { invalid: '原闸门运行没有可重试的工作树',
      invalidI18n: { code: 'executor.gate-retry-no-worktree' } }
    const checkpoint = { ...run.checkpoint, phase: 'gates', worktree }
    return resumeFromCheckpoint({ engine, loaded, config, repo, ticket, previous: run, checkpoint, dryRun, deps, log, note, isCurrent })
  }
  const token = repoToken(loaded, repo)
  const ticketEnv = ticketEnvOf(ticket, repo)
  const at = new Date().toISOString()
  run.trigger = 'resume'
  // A resumed run keeps the `run.bot` its original run decided: continuing with a different bot would change
  // the constraints the parked work was produced under (§7.6).
  const { step, persist } = createRunRecorder({ engine, ticket, ticketId, run, log, isCurrent })
  const assignment = ticket.assignments?.at(-1)
  const allowPush = !dryRun && config.executor.allowPush === true

  if (action === 'stop') {
    run.status = 'failed'
    run.stopReason = 'stopped'
    run.errorCode = 'stopped'
    run.error = `stopped by human: ${note ?? ''}`.trimEnd()
    ticket.status = 'failed'
    ticket.updatedAt = at
    // The run keeps pendingGate as evidence; the Ticket no longer reads it (it is not gate-blocked anymore).
    delete ticket.pendingGate
    if (assignment) {
      assignment.state = 'ended'
      assignment.endedAt = at
      assignment.report = { state: 'stopped', text: run.error, at }
    }
    step('resume:stop', { state: 'stopped', ...(note ? { note } : {}) })
    addActivity(ticket, { kind: 'resume', actorKind: 'user', from: 'gate-blocked', to: 'failed',
      detail: `stopped by human${note ? `: ${note}` : ''}`, at, refs: { runId: run.id } })
    markRunComplete({ run, ticket, to: 'failed', summary: run.error, detail: 'stopped by human' })
    await persist()
    return { run, ticket }
  }

  let baseSha
  try { baseSha = await (deps.git ?? git)(['rev-parse', `origin/${repo.baseBranch}`], repo.repo) } catch { baseSha = undefined }
  run.baseSha = run.baseSha ?? baseSha
  const worktree = { path: run.worktree, branch: run.branch, baseSha: run.baseSha }
  // The resumed gate is an active phase too (AC-03): poll the durable request so a long gate/repair stops promptly.
  const stopController = new AbortController()
  const signal = stopController.signal
  // The run recorder replaces the authoritative ticket object on every persist, so the object captured above goes
  // stale. Read the durable request through the engine; a captured `ticket.stopRequested` would miss the API's write
  // after the first persist (review P1 AC-03).
  // A stopped engine (plugin reload) ends its in-flight runs too: reconcile() already marked them interrupted, so
  // finishing normally would rewrite the document the next engine owns (D2-05).
  const stopRequested = () => !isCurrent() || (typeof engine.isStopRequested === 'function'
    ? engine.isStopRequested(ticketId)
    : Boolean(engine.state.tickets[ticketId]?.stopRequested))
  const checkStop = () => {
    if (stopRequested()) throw new StageError('stopped', 'stop requested by an operator')
  }
  const stopTimer = setInterval(() => { if (stopRequested()) stopController.abort() }, deps.stopPollMs ?? 200)
  stopTimer.unref?.()

  try {
    if (action === 'retry') {
      step('gate:re-run', { state: 'running', gates: [...(repo.gates ?? []).map(gate => gate.name),
        ...methodGatePlanOf({ repo, config }).checks.map(item => item.name)] })
      step('resume:retry', { state: 'running', ...(note ? { note } : {}) })
      run.pendingGate = undefined
      delete ticket.pendingGate
      run.status = 'running'
      // The gate failure is being retried: the run is no longer a gate_failed run unless it parks again.
      run.stopReason = undefined
      run.errorCode = undefined
      ticket.status = 'working'
      ticket.updatedAt = at
      if (assignment) assignment.report = { state: 'progress', text: '恢复执行：重试闸门', at,
        textI18n: { code: 'executor.resume-gate-retry' } }
      addActivity(ticket, { kind: 'resume', actorKind: 'user', from: 'gate-blocked', to: 'working',
        detail: `retry gates${note ? `: ${note}` : ''}`, at, refs: { runId: run.id } })
      await persist()
      // R04：后处理产物会改变候选内容；闸门重试也必须先跑导出，再冻结，再验证。
      await prepareDelivery({ config, repo, run, ticket, worktreePath: worktree.path, dryRun, deps, step, signal, checkStop })
      const paths = run.changedPaths ?? []
      const gatePhase = await runGatesFrozen({ engine, repo, run, ticket, ticketId: ticket.id, cwd: worktree.path,
        baseSha: worktree.baseSha ?? run.baseSha, deps, step, fatal: dryRun !== true,
        runGates: () => runGatePhase({ repo, config, checkStop: () => assertRunCurrent(engine, run), command: deps.runCommand ?? runCommand, cwd: worktree.path,
          paths, dryRun, step, signal, ticket, runId: run.id }) })
      run.gates = gatePhase.gates
      await recordAcceptanceRound({ engine, ticket, run, repo, gates: gatePhase.gates,
        outcome: gatePhase.error ? 'errored' : gatePhase.failure ? 'parked' : 'completed', config })
      if (gatePhase.error) throw new StageError(gatePhase.error.code, gatePhase.error.message)
      if (gatePhase.failure) {
        await parkOnGateFailure({ ticket, run, failure: gatePhase.failure, paths, step, persist })
        return { run, ticket }
      }
    } else {
      // release: the human accepts the gates that already ran; record the skip and go straight to the finalize segment.
      run.pendingGate = { ...run.pendingGate, released: { at, ...(note ? { note } : {}) } }
      step('resume:release', { state: 'running', gate: run.pendingGate.name, ...(note ? { note } : {}) })
      run.status = 'running'
      run.stopReason = undefined
      run.errorCode = undefined
      ticket.status = 'working'
      ticket.updatedAt = at
      delete ticket.pendingGate
      if (assignment) assignment.report = { state: 'progress', text: `恢复执行：放行闸门 ${run.pendingGate.name}`, at,
        textI18n: { code: 'executor.resume-gate-release', values: { gate: String(run.pendingGate.name) } } }
      addActivity(ticket, { kind: 'resume', actorKind: 'user', from: 'gate-blocked', to: 'working',
        detail: `released gate ${run.pendingGate.name}${note ? `: ${note}` : ''}`, at, refs: { runId: run.id } })
      await releaseAcceptanceRound({ engine, ticket, run, note })
      // The release authorises the gates that ran; the tree must still be the candidate those gates saw.
      await assertReleasedCandidate({ run, cwd: worktree.path, deps })
      await persist()
    }
    checkStop()
    if (isWorkflowChange(ticket, run)) {
      await holdWorkflowCandidate({ engine, repo, ticket, run, cwd: worktree.path, deps, step, persist })
      return { run, ticket }
    }
    await finishPipeline({ engine, loaded, config, repo, ticket, run, worktree, dryRun, allowPush, token, deps, step,
      persist, ticketEnv, checkStop, stopRequested, signal })
    return { run, ticket }
  } catch (error) {
    if (error?.code === 'stopped') {
      await finalizeStoppedRun({ engine, ticket, run, repo, step, persist, detail: '已停止恢复执行（保留工作树）' })
      return { run, ticket }
    }
    failRun({ run, ticket, error, step, engine })
    return { run, ticket }
  } finally {
    clearInterval(stopTimer)
    await persist().catch(() => {})
  }
}

/**
 * T04/M04: deliver a Ticket that is parked on the workflow hold (gates passed, candidate frozen, nothing pushed).
 * This is the only path that turns a hold into a commit/push/MR, and it passes the same guard, candidate and goal
 * delivery checks as a normal finish — releasing never bypasses what the run already proved (AC-019/028).
 * @returns {Promise<{run:object, ticket:object}>}
 */
export async function publishHeld(options) {
  return withTicketClaim(options.ticketId, 'publishing', () => publishHeldInner(options))
}

/** @param {any} options */
async function publishHeldInner({ engine, ticketId, note, log = () => {}, deps = /** @type {any} */ ({}) }) {
  const isCurrent = lifecycleOf(engine)
  const loaded = engine.readConfig()
  const config = loaded.config
  const ticket = engine.state.tickets[ticketId]
  if (!ticket) throw Object.assign(new Error(`ticket ${ticketId} not found`), { httpStatus: 404 })
  if (ticket.status !== 'workflow-held') {
    throw Object.assign(new Error(`ticket ${ticketId} is not waiting for a workflow release (status ${ticket.status})`),
      { httpStatus: 409, i18n: { code: 'executor.not-workflow-held', values: { ticket: String(ticketId),
        status: String(ticket.status ?? '—') } } })
  }
  const repo = ticketRepo(config, ticket)
  if (!repo) throw new Error(`ticket ${ticketId} has no repository configured`)
  if (repo.enabled === false) throw new Error(`repository disabled: ${repo.id}`)
  if (!config.executor.enabled) throw new Error('executor.enabled is false in live.json')
  if (config.executor.allowPush !== true) {
    throw Object.assign(new Error('未允许推送：在「设置 → 执行器」打开「允许推送」后再交付'),
      { i18n: { code: 'executor.push-not-allowed' } })
  }
  const candidate = ticket.workflowHold?.candidate
  if (!candidate?.commit || !candidate?.tree) {
    throw Object.assign(new Error('workflow hold has no frozen candidate'),
      { i18n: { code: 'executor.candidate-unfrozen' } })
  }
  const hold = await engine?.deliveryHold?.(ticketId, { candidate })
  if (hold) throw Object.assign(new Error(hold.reason), { httpStatus: 409, code: 'workflow_held',
    ...(hold.reasonI18n ? { i18n: hold.reasonI18n } : {}) })
  const heldRunId = ticket.workflowHold?.runId
  // The state index carries only a summary (no steps, worker or interruption); resuming from it would overwrite the
  // full operation ledger with the thin row on the next persist.
  const run = await runOf(engine, { runId: heldRunId })
  if (!run || run.ticketId !== ticketId) throw new Error(`held run ${heldRunId} not found`)
  const worktreePath = ticket.links?.worktree ?? run.worktree
  if (!worktreePath) throw new Error(`ticket ${ticketId} has no worktree to deliver from`)
  const token = repoToken(loaded, repo)
  const ticketEnv = ticketEnvOf(ticket, repo)
  const at = new Date().toISOString()
  const { step, persist } = createRunRecorder({ engine, ticket, ticketId, run, log, isCurrent })
  const assignment = ticket.assignments?.at(-1)
  // The hold is the Ticket's proof that this candidate is frozen and publishable. Keep it until the release actually
  // leaves the machine: a failure before that must hand the Ticket back to the hold so an explicit `workflow.retry`
  // can publish the same candidate again instead of being refused with "not waiting for a workflow release".
  const held = ticket.workflowHold
  run.status = 'running'
  run.stopReason = undefined
  run.errorCode = undefined
  run.trigger = 'workflow-release'
  ticket.status = 'working'
  ticket.updatedAt = at
  if (assignment) {
    assignment.report = { state: 'progress', text: '工作流放行：开始提交与推送', at,
      textI18n: { code: 'executor.workflow-release' } }
  }
  addActivity(ticket, { kind: 'resume', actorKind: 'user', from: 'workflow-held', to: 'working',
    detail: `workflow release${note ? `: ${note}` : ''}`, at, refs: { runId: run.id } })
  step('workflow-release', { state: 'running', candidate: candidate.id, ...(note ? { note } : {}) })
  await persist()
  try {
    // The delivered tree must still be the candidate the gates and the reviewer saw. This check belongs inside the
    // try as well: a drift used to escape without failRun, leaving the Ticket on `working` forever.
    await assertReleasedCandidate({ run: { ...run, candidate }, cwd: worktreePath, deps })
    await finishPipeline({ engine, loaded, config, repo, ticket, run,
      worktree: { path: worktreePath, branch: ticket.links?.branch ?? run.branch, baseSha: run.baseSha },
      dryRun: false, allowPush: true, token, deps, step, persist, ticketEnv, signal: undefined })
    delete ticket.workflowHold
    await persist().catch(() => {})
    return { run, ticket }
  } catch (error) {
    const stopped = error?.code === 'stopped'
    failRun({ run, ticket, error, step, engine })
    if (!stopped && held) {
      ticket.status = 'workflow-held'
      ticket.workflowHold = held
      addActivity(ticket, { kind: 'status', actorKind: 'system', from: 'failed', to: 'workflow-held',
        detail: `发布失败，回到待发布 hold：${messageOf(error).slice(0, 200)}`, at: new Date().toISOString(),
        refs: { runId: run.id } })
    }
    await persist().catch(() => {})
    throw error
  }
}

/**
 * Answer a parked worker question (P1-4): record the Q/A pair on the Ticket, then re-run the whole ticket with the
 * answer appended to the worker task (a headless worker has no resumable session, so the ticket restarts).
 * @returns {Promise<{ticket:object, run:object}|{missing:true}|{invalid:string}>}
 */
export async function answerTicket(options) {
  return withTicketClaim(options.ticketId, 'answering', () => answerTicketInner(options))
}

  /** @param {any} options */
async function answerTicketInner({ engine, ticketId, answer, log = () => {}, deps = /** @type {any} */ ({}) }) {
  const ticket = engine.state.tickets[ticketId]
  if (!ticket) return { missing: true }
  if (ticket.status !== 'awaiting-answer') {
    return { invalid: `工单 ${ticketId} 当前状态是 ${ticket.status}，只有正在等待回答的工单可以提交回答`,
      invalidI18n: { code: 'executor.answer-wrong-status', values: { ticket: String(ticketId), status: String(ticket.status) } } }
  }
  const text = typeof answer === 'string' ? answer.trim() : ''
  if (!text) return { invalid: '请先填写回答', invalidI18n: { code: 'executor.answer-empty' } }
  const loaded = engine.readConfig()
  const config = loaded.config
  // Answering restarts the ticket end to end, so it is a real run: refuse before the Q/A pair is recorded, or a
  // rejected answer would leave the Ticket advanced to `ready` with no run behind it.
  const previous = await runOf(engine, ticket)
  const dryRun = previous?.dryRun === true
  if (!dryRun && !config.executor.enabled) return { invalid: 'executor.enabled is false in live.json' }
  const at = new Date().toISOString()
  const pending = ticket.pendingQuestion
  const question = typeof pending?.question === 'string' ? pending.question
    : typeof ticket.pendingQuestion === 'string' ? ticket.pendingQuestion : ''
  const answers = Array.isArray(ticket.answers) ? ticket.answers.slice(-19) : []
  answers.push({ at, question, answer: text.slice(0, 2000) })
  ticket.answers = answers
  delete ticket.pendingQuestion
  ticket.status = 'ready'
  ticket.updatedAt = at
  addActivity(ticket, { kind: 'answer', actorKind: 'user', from: 'awaiting-answer', to: 'ready',
    detail: text, at, refs: { ticketId } })
  await engine.state.atomic((doc) => { doc.tickets[ticketId] = { ...doc.tickets[ticketId], ...ticket } })
  // The engine owns the host context; the caller may override it (tests / alternate hosts) through deps.ctx.
  const ctx = deps.ctx ?? engine.ctx ?? {}
  // Answering a parked question must not turn a dry-run ticket into a real push run: resume with the parked run's mode.
  const run = await executeTicketInner({ ctx, engine, ticketId, dryRun, trigger: 'resume', log, deps })
  return { ticket: engine.state.tickets[ticketId] ?? ticket, run }
}

/**
 * Resume an interrupted Ticket (P1-5) from its checkpoint. When the interrupted run had reached the gates (or later),
 * a new run re-runs the gates on the same worktree and finalizes — the worker is not asked to redo the change.
 * Otherwise the ticket is executed end to end again.
 */
export async function resumeInterruptedTicket(options) {
  return withTicketClaim(options.ticketId, 'resuming', () => resumeInterruptedTicketInner(options))
}

  /** @param {any} options */
async function resumeInterruptedTicketInner({ engine, ticketId, expectedRunId, log = () => {}, deps = /** @type {any} */ ({}) }) {
  const isCurrent = lifecycleOf(engine)
  const loaded = engine.readConfig()
  const config = loaded.config
  const ticket = engine.state.tickets[ticketId]
  if (!ticket) return { missing: true }
  if (ticket.status === 'working') return { invalid: `ticket ${ticketId} is already working` }
  const previous = await resumableRunOf(engine, ticket)
  if (!previous) return { invalid: `ticket ${ticketId} has no interrupted or stopped run` }
  if (expectedRunId && (expectedRunId !== previous.id || (ticket.runId && expectedRunId !== ticket.runId))) {
    return { invalid: '运行已变化，请刷新后查看当前运行', invalidI18n: { code: 'executor.run-changed' } }
  }
  if (previous.interruption?.canResume === false || runNeedsExitVerification(previous, ticket)) {
    return { invalid: '原运行退出情况待核对，不能从此运行继续执行',
      invalidI18n: { code: 'executor.run-exit-unverified-resume' } }
  }
  const repo = ticketRepo(config, ticket)
  if (!repo) return { invalid: `ticket ${ticketId} has no repository configured` }
  const dryRun = previous.dryRun === true
  if (!dryRun && !config.executor.enabled) return { invalid: 'executor.enabled is false in live.json' }

  const checkpoint = previous.checkpoint
  const resumablePhases = ['gates', 'commit', 'push', 'mr']
  const worktreePath = checkpoint?.worktree
  let worktreeExists = false
  if (worktreePath) {
    try {
      worktreeExists = deps.worktreeExists ? await deps.worktreeExists(worktreePath) : existsSync(worktreePath)
    } catch { worktreeExists = false }
  }
  if (resumablePhases.includes(checkpoint?.phase) && worktreeExists) {
    engine.clearStopRequest?.(ticketId)
    return resumeFromCheckpoint({ engine, loaded, config, repo, ticket, previous, checkpoint, dryRun, deps, log, isCurrent })
  }
  if (!isCurrent()) throw Object.assign(new StageError('stopped', '引擎已停止：旧恢复动作不能继续',
    { code: 'executor.engine-stopped' }), { httpStatus: 409 })
  // No usable checkpoint: let the executor rebuild the worktree by running the ticket again from the start.
  const ctx = deps.ctx ?? engine.ctx ?? {}
  const run = await executeTicketInner({ ctx, engine, ticketId, dryRun, trigger: 'resume', resumeFrom: previous,
    workflowHold: isWorkflowChange(ticket, previous), bot: previous.botId ?? previous.bot?.id, log, deps })
  if ('invalid' in run && run.invalid) return { invalid: run.invalid }
  return { run, ticket: engine.state.tickets[ticketId] ?? ticket }
}

/**
 * Fast checkpoint resume: new run on the existing worktree, re-run gates (idempotent) then finalize.
 * @param {any} options
 */
async function resumeFromCheckpoint({ engine, loaded, config, repo, ticket, previous, checkpoint, dryRun, deps, log, note, isCurrent = lifecycleOf(engine) }) {
  const token = repoToken(loaded, repo)
  const ticketEnv = ticketEnvOf(ticket, repo)
  const runId = recordId('run')
  const at = new Date().toISOString()
  const paths = Array.isArray(checkpoint.changedPaths) ? [...checkpoint.changedPaths]
    : Array.isArray(previous.changedPaths) ? [...previous.changedPaths] : []
  const run = {
    id: runId,
    ticketId: ticket.id,
    dryRun,
    trigger: 'resume',
    previousRunId: previous.id,
    workflowHoldRequested: isWorkflowChange(ticket, previous),
    status: 'running',
    startedAt: at,
    leaseAt: at,
    steps: [],
    worktree: checkpoint.worktree,
    branch: checkpoint.branch ?? previous.branch,
    baseSha: checkpoint.baseSha ?? previous.baseSha,
    changedPaths: paths,
    repo: repoSnapshot(repo),
    settings: settingsSnapshotOf(config),
  }
  const allowPush = !dryRun && config.executor.allowPush === true
  const { step, persist } = createRunRecorder({ engine, ticket, ticketId: ticket.id, run, log, isCurrent })
  const fail = (code, message, i18n) => { run.stopReason = code; run.errorCode = code; return new StageError(code, message, i18n) }
  // Stop is cooperative and cancellable: a durable flag is polled into an AbortSignal that ends the current worker or
  // shell command, while `checkStop` guards the gaps. Nothing after this point — repair, gates, commit, push, PR — runs
  // for a stopped Ticket. A queued Ticket stops before its worker.
  // A stopped engine (plugin reload) ends its in-flight runs too: reconcile() already marked them interrupted, so
  // finishing normally would rewrite the document the next engine owns (D2-05).
  const stopRequested = () => !isCurrent() || (typeof engine.isStopRequested === 'function'
    ? engine.isStopRequested(ticket.id)
    : Boolean(engine.state?.tickets?.[ticket.id]?.stopRequested))
  const checkStop = () => { if (stopRequested()) throw fail('stopped', 'stop requested by an operator') }
  // Stops must reach the process that is currently running, not just the next stage boundary. The controller is
  // aborted by a short poll of the durable stop flag and is threaded into the worker (agent.cancel / CLI SIGTERM) and
  // into every shell command; `checkStop` stays as the boundary guard. A stop is idempotent.
  const controller = new AbortController()
  const signal = controller.signal
  const stopPollMs = deps.stopPollMs ?? 200
  let stopTimer
  if (stopRequested()) controller.abort()
  else {
    stopTimer = setInterval(() => { if (stopRequested()) controller.abort() }, stopPollMs)
    stopTimer.unref?.()
  }
  const startedFrom = ticket.status
  delete ticket.pendingGate
  if (ticket.stop) delete ticket.stop
  ticket.status = 'working'
  ticket.updatedAt = at
  ticket.runId = runId
  if (!ticket.assignments) ticket.assignments = []
  ticket.assignments.push({ id: runId, state: 'running', startedAt: at,
    report: { state: 'progress', text: `从检查点恢复（${checkpoint.phase}）`, at,
      textI18n: { code: 'executor.checkpoint-resume', values: { phase: String(checkpoint.phase) } } } })
  addActivity(ticket, { kind: 'resume', actorKind: 'system', from: startedFrom, to: 'working',
    detail: `resume from checkpoint ${checkpoint.phase} (previous run ${previous.id})`, at, refs: { runId } })
  await persist()
  try {
    step('resume:checkpoint', { state: 'running', phase: checkpoint.phase, previousRunId: previous.id, ...(note ? { note } : {}) })
    await prepareDelivery({ config, repo, run, ticket, worktreePath: run.worktree, dryRun, deps, step, signal, checkStop })
    // The old checkpoint may sit after the gates: re-run them first so a half-finished delivery is never pushed.
    const gatePhase = await runGatesFrozen({ engine, repo, run, ticket, ticketId: ticket.id, cwd: run.worktree,
      baseSha: run.baseSha, deps, step, fatal: dryRun !== true,
      runGates: () => runGatePhase({ repo, config, checkStop: () => assertRunCurrent(engine, run), command: deps.runCommand ?? runCommand, cwd: run.worktree,
        paths, dryRun, step, signal, ticket, runId: run.id }) })
    run.gates = gatePhase.gates
    await recordAcceptanceRound({ engine, ticket, run, repo, gates: gatePhase.gates,
      outcome: gatePhase.error ? 'errored' : gatePhase.failure ? 'parked' : 'completed', config })
    if (gatePhase.error) throw fail(gatePhase.error.code, gatePhase.error.message)
    if (gatePhase.failure) {
      await parkOnGateFailure({ ticket, run, failure: gatePhase.failure, paths, step, persist })
      return { run, ticket }
    }
    checkStop()
    if (isWorkflowChange(ticket, run)) {
      await holdWorkflowCandidate({ engine, repo, ticket, run, cwd: run.worktree, deps, step, persist })
      return { run, ticket }
    }
    await finishPipeline({ engine, loaded, config, repo, ticket, run,
      worktree: { path: run.worktree, branch: run.branch, baseSha: run.baseSha },
      dryRun, allowPush, token, deps, step, persist, ticketEnv, checkStop, stopRequested, signal })
    return { run, ticket }
  } catch (error) {
    // A checkpoint resume is an active execution phase too (AC-03): a stop here must be confirmed, not failed.
    if (error?.code === 'stopped') {
      await finalizeStoppedRun({ engine, ticket, run, repo, step, persist, detail: '已停止恢复执行（保留工作树）' })
      return { run, ticket }
    }
    failRun({ run, ticket, error, step, engine })
    return { run, ticket }
  } finally {
    clearInterval(stopTimer)
    await persist().catch(() => {})
  }
}

/** Repo-style commit subject: `fix(ar): <summary>` derived from the ticket (scope from UC/AC ids), overridable. */
export function commitMessageFor(ticket) {
  if (typeof ticket.commitMessage === 'string' && ticket.commitMessage.trim()) return ticket.commitMessage.trim()
  const text = `${ticket.title ?? ''}\n${ticket.body ?? ''}`
  const scope = /(?:UC|AC)-([A-Za-z]{2,4})-/.exec(text)?.[1]?.toLowerCase()
  const type = /^\s*(?:feat|feature|实现|新增|新功能)/i.test(ticket.title ?? '') || /需求|新增功能/.test(ticket.body ?? '') ? 'feat' : 'fix'
  let summary = String(ticket.title ?? 'Superagent change')
    .replace(/^\s*(?:修复|fix|feat|feature|新增|实现)[:：]\s*/i, '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
  if (type === 'feat') summary = summary.replace(/^(?:实现|新增)\s*/, '').trim()
  return `${type}${scope ? `(${scope})` : ''}: ${summary}`
}

/** GitLab push options that create the MR during the push (no API token needed). */
export function pushOptionsFor(ticket, repo) {
  const title = String(ticket.title ?? 'Superagent ticket').replace(/[\r\n]+/g, ' ').slice(0, 120)
  return [
    'merge_request.create',
    `merge_request.target=${repo.gitlab.targetBranch}`,
    `merge_request.title=Superagent: ${title}`,
    `merge_request.description=Superagent ticket ${ticket.id}`,
    'merge_request.remove_source_branch',
  ]
}

/**
 * Whether the remote consumes GitLab `merge_request.*` push options.
 *
 * GitHub ignores them and only prints a create-pull-request link (`.../pull/new/<branch>`), so a GitHub-hosted
 * repository is pushed plainly: the options cannot create an MR there, and GitHub's receive-pack rejected
 * option-bearing pushes with a server-side unpack error ("no voting servers succeeded") while the same branch
 * pushed fine without options. `.github/workflows/auto-pr.yml` opens the PR on the branch push instead, and
 * `parseMergeRequestFromPush` records the printed link as a pending MR.
 */
export function usesPushOptionMr(repo) {
  return !/github\.com/i.test(String(repo?.gitlab?.baseUrl ?? ''))
}

/** Description body for the merge request: ticket, source, gates and worker summary. */
/**
 * The MR description. The footer must tell the truth about this repository: with `executor.allowMerge` the executor
 * merges a green MR itself, so a blanket "禁止自动合并" contradicted what the panel then did.
 */
export function mergeRequestDescription(ticket, run, repo, { autoMerge = false } = {}) {
  const gates = (run.gates ?? []).map(gate => `- ${gate.name}: exit ${gate.exitCode}${gate.timedOut ? ' (timeout)' : ''}`).join('\n')
  return [
    `Superagent ticket: ${ticket.id}`,
    ...(repo ? [`Repository: ${repo.name} (${repo.gitlab.project})`] : []),
    '',
    '## 原始请求',
    ticket.body || '(empty)',
    '',
    '## 本地闸门',
    gates || '(none)',
    '',
    '## Worker 总结',
    run.worker?.text || '(no summary)',
    '',
    autoMerge
      ? '> 由 Superagent 执行器自动创建；CI 通过后由执行器自动合并，请仍按需评审改动。'
      : '> 由 Superagent 执行器自动创建；请人工评审后合并。',
  ].join('\n')
}

/** Reply the outcome to the originating Octo thread through the unified routing guard and field-table template. */
async function replyToSource(engine, config, loaded, ticket, run, repo) {
  if (!runIsCurrent(engine, run)) return
  try {
    const client = await engine.ensureClient(loaded)
    if (!client || !runIsCurrent(engine, run)) return
    const mr = ticket.links?.mergeRequest
    const goal = ticket.goalId ? engine.goals?.list?.().find(item => item.id === ticket.goalId) : undefined
    const lang = resolveNotificationLang(config)
    const copy = noticeCopy(lang)
    const L = copy.label
    const workflow = ticket.workflow ?? ticket.origin?.workflow ?? {}
    const stage = workflow.lifecycleStage ?? goal?.phase ?? ''
    const gates = run.gates?.length
      ? run.gates.map(gate => `${gate.name}=${gate.exitCode === 0 ? (lang === 'en' ? 'passed' : '通过') : (lang === 'en' ? 'failed' : '失败')}`).join(' ')
      : ''
    const statusText = repo?.verifyMode === 'manual'
      ? (lang === 'en' ? 'Waiting for manual review and merge; confirm acceptance in the panel after merge.'
        : '等待人工评审与合并；合并后在面板确认验收。')
      : (lang === 'en' ? 'Waiting for manual review and merge; the dev pipeline deploys UAT after merge.'
        : '等待人工评审与合并，合并后 dev 流水线会自动部署 UAT。')
    const fields = []
    const add = (label, value) => { if (value) fields.push({ label, value }) }
    add(L.goal, [goal?.id ?? ticket.goalId ?? '', goal?.objective ?? ''].filter(Boolean).join(' · '))
    add(L.ticket, [ticket.id ? ticketLabel(ticket.id) : '', ticket.title ?? ''].filter(Boolean).join(' · '))
    add(L.node, [workflow.nodeId ?? '', workflow.nodeSummary ?? ''].filter(Boolean).join(' · '))
    if (stage) add(L.stage, stageLabelOf(stage))
    add(L.repo, repo?.name ?? ticket.repoId ?? '')
    add(L.mr, mr?.webUrl ? mr.webUrl : (lang === 'en' ? 'Not created (missing GitLab token)' : '未创建（缺少 GitLab token）'))
    add(lang === 'en' ? 'Gates' : '闸门', gates)
    add(lang === 'en' ? 'Status' : '状态', statusText)
    const content = renderNotice({ title: lang === 'en' ? 'Ticket update' : '工单进展', fields,
      actionHint: lang === 'en' ? 'Open the panel for details.' : '详情到面板查看。', lang })
    const sent = await guardedSend(engine, config, { client, ticket, goal, text: content, kind: 'reply',
      refs: { runId: run.id } })
    if (sent) {
      addActivity(ticket, { kind: 'reply', actorKind: 'agent', detail: '已回复来源会话', refs: { runId: run.id } })
    } else {
      run.replyRejected = true
    }
  } catch (error) {
    run.replyError = error instanceof Error ? error.message : String(error)
  }
}

/** Route a group send through the engine guard, falling back to a direct guarded send for bare test doubles. */
async function guardedSend(engine, config, { client, ticket, goal, text, kind, refs }) {
  const payload = { client, ticket, goal, goalId: ticket?.goalId, repoId: ticket?.repoId, text,
    channelId: ticket?.origin?.channelId, channelType: ticket?.origin?.channelType ?? config.octo?.channelType, kind, refs }
  if (typeof engine.sendGuardedNotice === 'function') {
    const result = await engine.sendGuardedNotice(payload)
    return result?.sent === true
  }
  const { resolveNotifyRoute } = await import('./notify.js')
  const route = resolveNotifyRoute({ goal, goalId: payload.goalId, ticket, config, repoId: payload.repoId,
    channelId: payload.channelId, channelType: payload.channelType })
  if (!route.ok) return false
  await client.sendText({ channelId: route.channelId, channelType: route.channelType, content: text })
  return true
}

/** One bounded reachability check of the UAT surface; never throws. */
export async function checkUat(url, fetchImpl) {
  if (typeof url !== 'string' || !url) return { ok: false, error: 'uatUrl is not configured', checkedAt: new Date().toISOString() }
  const fetchFn = fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') return { ok: false, error: 'fetch is unavailable', checkedAt: new Date().toISOString() }
  const checkedAt = new Date().toISOString()
  try {
    const response = await fetchFn(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10_000) })
    return { ok: response.status >= 200 && response.status < 400, status: response.status, url, checkedAt }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), url, checkedAt }
  }
}

export async function refreshTicketCi(options) {
  const isCurrent = lifecycleOf(options.engine)
  if (!isCurrent()) return { skipped: 'stopped' }
  return withTicketClaim(options.ticketId, 'refreshing CI', async () => {
    try { return await refreshTicketCiInner({ ...options, isCurrent }) }
    catch (error) {
      if (!isCurrent()) return { skipped: 'stopped' }
      if (error instanceof StageError && error.code === 'context-changed') return { skipped: 'context-changed', .../** @type {any} */ (error).ciResult }
      throw error
    }
  })
}

/**
 * The `links.autoMerge` record for one classification. `transient` may clear on its own and stays `pending` (the loop
 * keeps watching); `conflict`/`policy` need a repair or a person and are `blocked`, which is what the panel surfaces.
 * @param {import('./merge-gate.js').MergeBlocker} blocker
 * @param {any} mergeRequest
 * @param {string} at
 */
function autoMergeRecord(blocker, mergeRequest, at) {
  return {
    state: blocker.reason === 'transient' ? 'pending' : 'blocked',
    reason: blocker.reason,
    detail: blocker.detail,
    iid: mergeRequest?.iid,
    at,
    ...(blocker.httpStatus ? { httpStatus: blocker.httpStatus } : {}),
  }
}

/**
 * Refresh the CI status of a ticket's MR and (once merged) the dev pipeline it triggered.
 * @param {any} options
 */
async function refreshTicketCiInner({ engine, ticketId, deps = /** @type {any} */ ({}), isCurrent = lifecycleOf(engine) }) {
  const stopped = (details = /** @type {Record<string, any>} */ ({})) => ({ skipped: 'stopped', ...details })
  if (!isCurrent()) return stopped()
  const makeGitlab = deps.createGitlabClient ?? createGitlabClient
  const loaded = engine.readConfig()
  const config = loaded.config
  const ticket = engine.state.tickets[ticketId]
  if (!ticket?.links?.mergeRequest?.iid) return { skipped: 'no-mr' }
  const repo = ticketRepo(config, ticket)
  // A manual repository has no CI pipeline to observe; its MR is tracked by verifyTicket/checkMerged instead.
  if (loaded.exists === false || !repo || repo.enabled === false || repo.verifyMode === 'manual' || repo.gitlab.ci === false) return { skipped: 'no-ci' }
  const token = repoToken(loaded, repo)
  if (!token) return { skipped: 'no-token' }
  // Capture primitive identity before any await: the Root row can be edited in place or replaced by the operator.
  const identity = { repoId: ticket.repoId, iid: ticket.links.mergeRequest.iid,
    headSha: ticket.links.mergeRequest.headSha }
  const sourceOf = repo => JSON.stringify([repo.id, repo.repo, repo.kind, repo.baseBranch, repo.verifyMode,
    repo.gitlab.baseUrl, repo.gitlab.project, repo.gitlab.targetBranch, repo.gitlab.uatUrl])
  const source = sourceOf(repo)
  const currentContext = () => {
    const current = engine.state.tickets[ticketId]
    if (!current || ['closed', 'dismissed'].includes(current.status) || current.repoId !== identity.repoId
      || current.links?.mergeRequest?.iid !== identity.iid || current.links?.mergeRequest?.headSha !== identity.headSha) return null
    const fresh = engine.readConfig()
    const selected = ticketRepo(fresh.config, current)
    if (fresh.exists === false || !selected || selected.enabled === false || selected.verifyMode === 'manual'
      || selected.gitlab.ci === false || sourceOf(selected) !== source || repoToken(fresh, selected) !== token) return null
    return fresh
  }
  const changed = (details = /** @type {Record<string, any>} */ ({})) => ({ skipped: 'context-changed', ...details })
  if (!currentContext()) return changed()
  const gitlab = makeGitlab({ baseUrl: repo.gitlab.baseUrl, project: repo.gitlab.project, token })
  let mr = await gitlab.getMergeRequest(identity.iid)
  if (!isCurrent()) return stopped()
  if (!currentContext()) return changed()
  // The exact commit the MR points at: `sha` on most endpoints, `diff_refs.head_sha` when GitLab omits it.
  const headSha = mr.sha ?? mr.diffRefs?.headSha
  const pipelines = await gitlab.listMergeRequestPipelines(identity.iid)
  if (!isCurrent()) return stopped()
  if (!currentContext()) return changed()
  // Only a pipeline built for this very commit may judge the Ticket. A newer pipeline for another commit (e.g. a later
  // push on the source branch) is recorded as `pipeline.stale` instead of silently overwriting the CI conclusion.
  const matching = headSha ? pipelines.filter(item => item.sha === headSha) : pipelines
  const latest = pipelineStatusOf(matching)
  const newerUnmatched = headSha
    ? pipelines.filter(item => item.sha && item.sha !== headSha
      && (!latest.pipelineId || Number(item.id) > Number(latest.pipelineId)))
    : []
  const mrPatch = {
    iid: mr.iid,
    webUrl: mr.webUrl,
    state: mr.state,
    ...(mr.mergeStatus !== undefined ? { mergeStatus: mr.mergeStatus } : {}),
    ...(mr.title !== undefined ? { title: mr.title } : {}),
    ...(headSha ? { headSha } : {}),
    // Known booleans always overwrite, so a draft that was marked ready is no longer treated as a draft.
    ...(typeof mr.workInProgress === 'boolean' ? { workInProgress: mr.workInProgress } : {}),
    // Same for the conflict flag: it is the difference between "retry the merge" and "repair the branch".
    ...(typeof mr.hasConflicts === 'boolean' ? { hasConflicts: mr.hasConflicts } : {}),
  }
  // Apply only CI-owned fields to the current row; preserve operator metadata written during platform I/O.
  const mergeLinks = (links, patch) => {
    const next = { ...links, ...patch, mergeRequest: { ...links?.mergeRequest, ...patch.mergeRequest } }
    if (patch.mergeRequest.workInProgress === false) delete next.mergeRequest.draft
    return next
  }
  if (newerUnmatched.length) {
    const at = new Date().toISOString()
    const newest = newerUnmatched.reduce((current, candidate) => (
      Number(candidate.id) > Number(current.id) ? candidate : current))
    await engine.state.atomic((doc) => {
      if (!isCurrent()) throw new StageError('stopped', 'engine lifetime ended before CI state persistence')
      if (!currentContext()) throw new StageError('context-changed', 'CI context changed before state persistence')
      const current = doc.tickets[ticketId]
      current.links = mergeLinks(current.links, { mergeRequest: mrPatch,
        pipeline: { ...(current.links?.pipeline ?? {}), ...(headSha ? { headSha } : {}),
          stale: { headSha, latestSha: newest.sha, at } } })
      current.updatedAt = at
    })
    return { mergeRequest: mr, pipeline: latest, status: ticket.status, stale: true }
  }
  const listed = latest.pipelineId
    ? await gitlab.listPipelineJobs(latest.pipelineId).catch(() => ({ jobs: [], truncated: false }))
    : { jobs: [], truncated: false }
  // A truncated job list is not a green one: `summarizeJobs` reports `unknown` instead of success (review H21).
  if (!isCurrent()) return stopped()
  const summary = summarizeJobs(listed.jobs ?? [], { truncated: listed.truncated === true })
  const patch = {
    mergeRequest: mrPatch,
    pipeline: latest.pipelineId
      ? { id: latest.pipelineId, status: latest.status,
        webUrl: matching.find(item => item.id === latest.pipelineId)?.webUrl,
        ...(headSha ? { headSha } : {}), failed: summary.failed, running: summary.running, total: summary.total }
      : null,
  }
  // Optional auto-merge: only after the MR pipeline is green, and only when the operator enabled allowMerge.
  // GitLab's merge API performs the merge; the dev pipeline then deploys UAT by itself.
  // Auto-merge only exists for repositories with a real CI gate; manual repos always need a human merge.
  const fresh = currentContext()
  if (!fresh) return changed()
  const autoMergeOn = !ticket.workflow?.stopAtMr && repo.verifyMode === 'web-uat' && fresh.config.executor.allowMerge
  if (autoMergeOn && mr.state === 'opened' && latest.status === 'success'
      && !['requested', 'merged'].includes(ticket.links?.autoMerge?.state)) {
    // GitLab's own mergeability verdict decides whether the API may be called at all. A conflict or a policy block
    // is not a transient error: calling the merge API would only learn the same thing again as a bare 405.
    const blocker = mergeBlockerOf({ mergeRequest: mr })
    if (blocker) {
      patch.autoMerge = autoMergeRecord(blocker, mr, new Date().toISOString())
    } else {
      try {
        const merged = await gitlab.mergeMergeRequest(mr.iid, { sha: mr.sha, mergeWhenPipelineSucceeds: false, removeSourceBranch: true })
        // A merge already started cannot be undone. Return its actual outcome without writing the new lifetime.
        if (!isCurrent()) return stopped({ mergeRequest: merged, autoMerge: {
          state: merged.state === 'merged' ? 'merged' : 'requested', iid: merged.iid } })
        if (!currentContext()) return changed({ mergeRequest: merged, autoMerge: {
          state: merged.state === 'merged' ? 'merged' : 'requested', iid: merged.iid } })
        mr = merged
        patch.mergeRequest = { ...patch.mergeRequest, state: merged.state, mergeStatus: merged.mergeStatus }
        patch.autoMerge = { state: merged.state === 'merged' ? 'merged' : 'requested', iid: merged.iid, at: new Date().toISOString() }
      } catch (error) {
        if (!isCurrent()) return stopped({ mergeRequest: mr, autoMerge: { state: 'unknown', iid: mr.iid, error: messageOf(error) } })
        if (!currentContext()) return changed({ mergeRequest: mr, autoMerge: { state: 'unknown', iid: mr.iid, error: messageOf(error) } })
        // The 405 says "not mergeable", never why. Re-read the MR, whose `has_conflicts` / detailed status does say,
        // and keep the API error's own classification only when the re-read fails.
        let failedMr
        try { failedMr = await gitlab.getMergeRequest(mr.iid) } catch { failedMr = undefined }
        if (!isCurrent()) return stopped({ mergeRequest: failedMr ?? mr, autoMerge: { state: 'unknown', iid: mr.iid } })
        if (failedMr) mr = failedMr
        const failure = mergeBlockerOf({ mergeRequest: failedMr, error }) ?? { reason: 'transient', detail: 'merge-api' }
        patch.autoMerge = { ...autoMergeRecord(failure, mr, new Date().toISOString()), error: messageOf(error) }
      }
    }
  }
  let status = latest.status === 'success' ? 'ci-passed' : latest.status === 'failed' ? 'ci-failed' : 'ci-pending'
  // With auto-merge on, a green MR is not a resting `ci-passed`: it waits in `merge-pending` for the merge, and sits in
  // `merge-blocked` when GitLab refuses it — the state the panel turns into a reason and a one-click repair.
  if (autoMergeOn && mr.state === 'opened' && latest.status === 'success'
      && ticket.links?.autoMerge?.state !== 'merged') {
    const autoMergeState = patch.autoMerge?.state ?? ticket.links?.autoMerge?.state
    if (autoMergeState === 'blocked' || autoMergeState === 'failed') status = 'merge-blocked'
    else status = 'merge-pending'
  }
  if (mr.state === 'merged') {
    status = 'merged'
    // After a merge into the deploy branch, the branch pipeline is what deploys UAT; follow it to the deploy job.
    // Only a pipeline built for this MR's merge commit may count: the newest target-branch pipeline can belong to a
    // later, unrelated merge (review P1 AC-05).
    try {
      // M08：部署身份必须带环境。工作流目标的 env 就是这次部署的验收环境；普通工单没有该字段时不伪造。
      const deployGoal = ticket.goalId
        ? engine.goals?.list?.().find(goal => String(goal?.id) === String(ticket.goalId)) : undefined
      const deployEnvironment = String(deployGoal?.env ?? '').trim()
      const mergeSha = mr.mergeCommitSha ?? mr.merge_commit_sha ?? ticket.links?.mergeRequest?.mergeCommitSha
      const pipelines = await gitlab.listPipelines({ ref: repo.gitlab.targetBranch, perPage: 20 })
      if (!isCurrent()) return stopped({ mergeRequest: mr })
      if (!currentContext()) return changed({ mergeRequest: mr, ...(patch.autoMerge ? { autoMerge: patch.autoMerge } : {}) })
      const branch = mergeSha ? pipelines.find(item => item.sha === mergeSha) : undefined
      if (branch) {
        const listed = await gitlab.listPipelineJobs(branch.id).catch(() => ({ jobs: [] }))
        if (!isCurrent()) return stopped({ mergeRequest: mr })
        if (!currentContext()) return changed({ mergeRequest: mr, ...(patch.autoMerge ? { autoMerge: patch.autoMerge } : {}) })
        const jobs = listed.jobs ?? []
        const deploy = jobs.find(job => job.stage === 'deploy' || /deploy/i.test(job.name))
        patch.deployment = { pipelineId: branch.id, status: branch.status, webUrl: branch.webUrl,
          // Tie the deployment to the exact merge commit; `matchesHead` records the comparison, not a copied SHA.
          commit: mergeSha, sha: branch.sha, matchesHead: branch.sha === mergeSha,
          ...(deployEnvironment ? { environment: deployEnvironment } : {}),
          deployJob: deploy ? { id: deploy.id, name: deploy.name, status: deploy.status, webUrl: deploy.webUrl } : null,
          at: new Date().toISOString() }
        const previous = ticket.links?.deployment
        // Keep the deployment boundary stable across polls. A new job (including a retry in the same pipeline)
        // is a new observation; a polling timestamp is never the platform's completion timestamp.
        if (deploy?.id != null && previous?.pipelineId === branch.id && previous?.deployJob?.id === deploy.id
          && previous.commit === mergeSha && previous.environment === patch.deployment.environment
          && previous.deployJob.status === deploy.status && previous.at) patch.deployment.at = previous.at
        if (!listed.truncated && deploy?.status === 'success' && Number.isFinite(Date.parse(deploy.finishedAt ?? ''))) {
          patch.deployment.completedAt = deploy.finishedAt
        }
        patch.deployment.checkedAt = new Date().toISOString()
        if (listed.truncated) {
          status = 'deploy-pending'
          patch.deployment.state = 'jobs-incomplete'
          patch.deployment.reason = 'deployment job list is truncated; cannot certify the deployment'
        } else if (deploy?.status === 'success') {
          status = 'deployed'
          // A green deploy job is not proof the GUI answers; record one reachability check of the UAT URL.
          patch.deployment.uat = await checkUat(repo.gitlab.uatUrl, deps.fetchImpl)
          if (!isCurrent()) return stopped({ mergeRequest: mr })
          if (!currentContext()) return changed({ mergeRequest: mr, ...(patch.autoMerge ? { autoMerge: patch.autoMerge } : {}) })
        } else if (deploy?.status === 'failed' || branch.status === 'failed') status = 'deploy-failed'
        else status = 'deploy-pending'
      } else if (ticket.status === 'deployed' && ticket.links?.deployment?.deployJob?.status === 'success') {
        // The merge-commit pipeline ages out of the newest 20 on a busy repository. A deployment that was already
        // verified stays verified: rewriting it as "merged, unproven" reopened the acceptance gate on a working UAT
        // (review P2).
        status = 'deployed'
      } else {
        // No verified pipeline: keep the merged state and say why deployment is unproven instead of claiming it.
        patch.deployment = { commit: mergeSha ?? null, sha: null, matchesHead: false, at: new Date().toISOString(),
          ...(deployEnvironment ? { environment: deployEnvironment } : {}),
          state: mergeSha ? 'waiting-for-pipeline' : 'unknown',
          ...(mergeSha ? {} : { reason: 'merge commit sha is unavailable' }) }
      }
    } catch (error) {
      if (!isCurrent()) return stopped({ mergeRequest: mr })
      if (!currentContext()) return changed({ mergeRequest: mr, ...(patch.autoMerge ? { autoMerge: patch.autoMerge } : {}) })
      patch.deploymentError = error instanceof Error ? error.message : String(error)
    }
  } else if (mr.state === 'closed') status = 'closed'
  if (!isCurrent()) return stopped({ mergeRequest: mr })
  if (!currentContext()) return changed({ mergeRequest: mr, ...(patch.autoMerge ? { autoMerge: patch.autoMerge } : {}) })
  await engine.state.atomic((doc) => {
    if (!isCurrent()) throw new StageError('stopped', 'engine lifetime ended before CI state persistence')
    if (!currentContext()) throw Object.assign(new StageError('context-changed', 'CI context changed before state persistence'),
      { ciResult: { mergeRequest: mr, ...(patch.autoMerge ? { autoMerge: patch.autoMerge } : {}) } })
    const current = doc.tickets[ticketId]
    current.status = status
    current.links = mergeLinks(current.links, patch)
    current.updatedAt = new Date().toISOString()
  })
  return { mergeRequest: mr, pipeline: latest, ...(patch.deployment ? { deployment: patch.deployment } : {}),
    ...(patch.autoMerge ? { autoMerge: patch.autoMerge } : {}), status }
}

/**
 * Manually inject a ticket (used before the Octo group message exists, and by tests).
 * @param {any} options
 */
export async function injectTicket({ engine, title, body, channelId, repoId, fromUid = 'manual', goalId,
  route: selection, workflow }) {
  const lifecycleToken = engine.lifecycleToken
  const isCurrent = () => !engine.disposed && engine.lifecycleToken === lifecycleToken
  const ended = () => Object.assign(new Error('engine lifetime ended before manual ticket persistence'), { httpStatus: 409 })
  if (!isCurrent()) throw ended()
  const loaded = engine.readConfig()
  const config = loaded.config
  const repos = configRepos(config)
  const repo = repoId ? repos.find(item => item.id === repoId) : undefined
  // Operator input, not a server fault: the route answers 400 with this sentence instead of a 500 (review P2).
  if (repoId && !repo) throw Object.assign(new Error(`unknown repoId: ${repoId}`), { httpStatus: 400 })
  const targetRepo = repo ?? repos.find(item => item.id === config.defaultRepo) ?? repos[0]
  // A disabled repository keeps its id and history but receives no new work, manually or from a group.
  if (targetRepo?.enabled === false) throw Object.assign(new Error(`repository disabled: ${targetRepo.id}`), { httpStatus: 400 })
  const repoSnapshot = JSON.stringify(targetRepo)
  const goal = goalId ? engine.goals?.list?.().find(item => item.id === String(goalId)) : undefined
  // Goal-derived Tickets carry the goal's own chat as their authoritative source; never fall back to the first
  // watched group. Direct group-message Tickets keep the explicit source channel (or stay empty).
  const resolvedChannelId = goalId ? (typeof goal?.chatId === 'string' ? goal.chatId : '') : (channelId ?? '')
  const { evaluate, buildRecords } = await import('./eval.js')
  if (!isCurrent()) throw ended()
  const candidate = {
    eventId: Date.now(), messageId: `manual-${Date.now()}`, fromUid,
    channelId: resolvedChannelId,
    channelType: Number(config.octo?.channelType) || 2, contentType: 1,
    text: body ?? title, at: new Date().toISOString(),
    repoId: targetRepo.id,
    triggerId: recordId('trg'), decisionId: recordId('dec'), ticketId: recordId('tkt'),
  }
  const evaluation = evaluate({ ...candidate, manual: true, text: `${title}\n${body ?? ''}` }, config)
  if (evaluation.kind !== 'accept') {
    throw Object.assign(new Error(`manual ticket rejected: ${evaluation.reason[0]?.code}`), { httpStatus: 400 })
  }
  const records = buildRecords({ ...candidate, text: `${title}\n${body ?? ''}` }, evaluation, config)
  records.ticket.title = String(title).slice(0, 160)
  records.ticket.body = String(body ?? title)
  // Persist the operator's manual choice on the Ticket (not just in this request): the preview shown at creation, the
  // follow-up run and every later rerun must agree on the deliverable/backend the operator selected.
  const chosen = normalizeRouteSelection(selection, config)
  if (chosen) /** @type {any} */ (records.ticket).routeSelection = chosen
  // A Goal-opened Ticket carries its owner and the round it was cut for, so the convergence loop can advance rounds
  // when that round's work lands (nobody else stamps a Ticket with a round).
  if (goalId) {
    const stamped = /** @type {any} */ (records.ticket)
    stamped.goalId = String(goalId)
    if (Number(goal?.round) > 0) stamped.round = Number(goal.round)
  }
  // T04: a workflow node's ticket is written together with its action key, node identity and (for an independent
  // verification) the exact frozen candidate. The key is what a crash-time reconcile finds instead of dispatching twice.
  if (workflow && typeof workflow === 'object') {
    const ticketDoc = /** @type {any} */ (records.ticket)
    ticketDoc.workflow = { ...workflow }
    if (workflow.assignedInstanceId) {
      ticketDoc.assignedInstanceId = workflow.assignedInstanceId
      ticketDoc.instanceId = workflow.assignedInstanceId
    }
    if (workflow.roleId) ticketDoc.roleId = workflow.roleId
    if (workflow.roleVersion !== undefined && workflow.roleVersion !== null) ticketDoc.roleVersion = workflow.roleVersion
    const workflowMeta = {
      nodeId: workflow.nodeId ?? workflow.node?.id ?? '',
      lifecycleStage: workflow.lifecycleStage ?? workflow.node?.lifecycleStage ?? '',
      ...(workflow.nodeSummary ? { nodeSummary: String(workflow.nodeSummary).slice(0, 160) } : {}),
    }
    ticketDoc.origin = { ...(ticketDoc.origin ?? {}), workflow: workflowMeta }
  }
  await engine.state.atomic((doc) => {
    if (!isCurrent()) throw ended()
    const currentRepo = configRepos(engine.readConfig().config).find(item => item.id === targetRepo.id)
    if (!currentRepo || JSON.stringify(currentRepo) !== repoSnapshot) {
      throw Object.assign(new Error('repository changed before manual ticket persistence; refresh and retry'), { httpStatus: 409 })
    }
    doc.threads = doc.threads ?? {}
    doc.triggers = doc.triggers ?? {}
    doc.decisions = doc.decisions ?? {}
    doc.tickets = doc.tickets ?? {}
    doc.ticketOrder = doc.ticketOrder ?? []
    doc.threads[records.thread.key] = doc.threads[records.thread.key] ?? records.thread
    doc.triggers[records.trigger.id] = records.trigger
    doc.decisions[records.decision.id] = records.decision
    doc.tickets[records.ticket.id] = records.ticket
    doc.ticketOrder.push(records.ticket.id)
  })
  const preview = routePreviewOf({ title: records.ticket.title, body: records.ticket.body, config,
    selection: /** @type {any} */ (records.ticket).routeSelection })
  return { ...records.ticket, routePreview: preview.route }
}

/** Keep only the fields a manual routing choice may set, so arbitrary request bodies cannot leak into state. */
function normalizeRouteSelection(selection, config) {
  if (!selection || typeof selection !== 'object') return undefined
  const chosen = {}
  if (WORKER_BACKENDS.includes(selection.backend) && enabledBackends(config).includes(selection.backend)) {
    chosen.backend = selection.backend
  }
  if (DELIVERABLES.includes(selection.deliverable)) chosen.deliverable = selection.deliverable
  return Object.keys(chosen).length ? chosen : undefined
}

export { git, recordId, readToken }


/**
 * Ticket states `publishTicket` accepts. A delivery that failed after the branch was pushed — its MR pipeline red, its
 * deploy job red, or its MR closed — is exactly the case a human has to publish again, so those states stay publishable
 * and re-delivery opens a fresh merge request.
 */
export const PUBLISHABLE_STATUSES = ['ready', 'failed', 'pushed', 'ci-failed', 'deploy-failed', 'closed']

/**
 * Publish an already-executed ticket without running the worker again: re-run the gates on the existing worktree,
 * commit/push the feature branch and open the merge request. Used after a dry run has produced reviewed changes.
 * Publishing is an explicit human action, so a failing gate fails the run directly (gate_failed) — it never parks.
 */
/**
 * Continue a rework from the candidate the previous attempt froze (T04 rework base): the worktree starts at the branch
 * base, so the previous fix would otherwise be missing and every iteration would re-derive it. `reset --hard` + `clean`
 * is the same restore the validation scene uses; the base SHA stays untouched, so the delivered diff stays cumulative.
 * @param {{cwd:string, commit:string, gitRun:Function}} input
 */
export async function resetToCandidate({ cwd, commit, gitRun }) {
  if (!cwd || !commit) return false
  await gitRun(['reset', '--hard', commit], cwd)
  await gitRun(['clean', '-fd'], cwd)
  return true
}

export async function publishTicket(options) {
  return withTicketClaim(options.ticketId, 'publishing', () => publishTicketInner(options))
}

  /** @param {any} options */
async function publishTicketInner({ ctx, engine, ticketId, log = () => {}, deps = /** @type {any} */ ({}), commitMessage }) {
  const isCurrent = lifecycleOf(engine)
  const loaded = engine.readConfig()
  const config = loaded.config
  const ticket = engine.state.tickets[ticketId]
  if (!ticket) throw new Error(`ticket ${ticketId} not found`)
  // Publish commits and pushes, so it must never start over a live run or a ticket that is already delivered.
  if (!PUBLISHABLE_STATUSES.includes(ticket.status)) {
    throw new Error(`ticket ${ticketId} is not publishable (status ${ticket.status})`)
  }
  const previous = await runOf(engine, ticket).catch(() => undefined)
  const priorRuns = await runsOfTicket(engine, ticketId).catch(() => [])
  if (previous?.id && !priorRuns.some(run => run.id === previous.id)) priorRuns.unshift(previous)
  if (priorRuns.some(run => unverifiedStartBlock(ticket, run))) {
    throw new StageError('run_exit_unverified', '原运行退出情况待核对，无法发布',
      { code: 'executor.run-exit-unverified-publish' })
  }
  // An explicit human action (publish / verify) always wins over a queued stop marker.
  if (ticket.stop) delete ticket.stop
  const repo = ticketRepo(config, ticket)
  if (!repo) throw new Error(`ticket ${ticketId} has no repository configured`)
  if (repo.enabled === false) throw new Error(`repository disabled: ${repo.id}`)
  const token = repoToken(loaded, repo)
  if (!config.executor.enabled) throw new Error('executor.enabled is false in live.json')
  if (!config.executor.allowPush) {
    throw Object.assign(new Error('未允许推送：改动已保留在工作树里；请在「设置 → 执行器」里打开「允许推送」后再发布，或忽略并清理这张工单。'),
      { i18n: { code: 'executor.push-not-allowed' } })
  }
  const mrMode = repo.gitlab.createMr === 'push' ? 'push' : 'api'
  if (mrMode === 'api' && !token) throw new Error(`gitlab token is not configured for ${repo.name} (set gitlab.createMr=push to open the MR without an API token)`)
  const makeGitlab = deps.createGitlabClient ?? createGitlabClient
  const branch = ticket.links?.branch ?? `${repo.featurePrefix}${ticketId}`
  // An unset worktreeRoot used to produce the literal cwd "undefined/<ticketId>", which git then treated as a path
  // (review H12). Fail with the real cause instead.
  const cwd = ticket.links?.worktree ?? (repo.worktreeRoot
    ? `${repo.worktreeRoot}/${ticketId}`
    : (() => { throw new Error(`repository ${repo.id} has no worktreeRoot configured`) })())
  const runId = recordId('run')
  const startedAt = new Date().toISOString()
  const run = { id: runId, ticketId, dryRun: false, publish: true, trigger: 'publish', status: 'running', startedAt,
    leaseAt: startedAt, steps: [], branch, worktree: cwd, repo: repoSnapshot(repo), settings: settingsSnapshotOf(config) }
  const { step, persist } = createRunRecorder({ engine, ticket, ticketId, run, log, label: 'publish', isCurrent })
  const startedFrom = ticket.status
  ticket.status = 'working'
  ticket.updatedAt = startedAt
  addActivity(ticket, { kind: 'run', actorKind: 'system', from: startedFrom, to: 'working',
    detail: `publish ${runId}`, at: startedAt, refs: { runId } })
  await persist()
  const checkStop = () => assertNotStopped(engine, ticket.id)
  // A stopped engine (plugin reload) ends its in-flight runs too: reconcile() already marked them interrupted, so
  // finishing normally would rewrite the document the next engine owns (D2-05).
  const stopRequested = () => !isCurrent() || (typeof engine.isStopRequested === 'function'
    ? engine.isStopRequested(ticket.id)
    : Boolean(engine.state?.tickets?.[ticket.id]?.stopRequested))
  const controller = new AbortController()
  const signal = controller.signal
  const stopPollMs = deps.stopPollMs ?? 200
  let stopTimer
  if (stopRequested()) controller.abort()
  else {
    stopTimer = setInterval(() => { if (stopRequested()) controller.abort() }, stopPollMs)
    stopTimer.unref?.()
  }
  try {
    checkStop()
    const baseSha = deps.baseSha ?? await (deps.git ?? git)(['rev-parse', `origin/${repo.baseBranch}`], repo.repo).catch(() => undefined)
    run.baseSha = baseSha
    const commands = gateCommands(repo, config)
    // Publishing re-runs the gates on the existing worktree, so it needs the same changed-path list the run phase
    // computed: without it, `passChangedFiles` gates (e.g. the database deploy/access scripts) are invoked with no files.
    const pathsOf = deps.changedPaths ?? changedPaths
    // A publish whose changed paths are unknown runs the file-list gates blind, so surface it instead of `[]`.
    let paths = await pathsOf(cwd, baseSha).catch(error => {
      engine.log?.(`publish ${ticket.id}: changed paths unavailable (${messageOf(error)}), file gates get no input`)
      return []
    })
    const repairMax = repairBudgetOf(config)
    // A publish repair edits files, so it always runs with the write bot on the routed backend.
    const publishRoute = resolveRoute({ ticket, config })
    if (!publishRoute.applied) throw new StageError('dispatch_blocked', 'Worker 后端均不可用，发布修复已暂停')
    const workerBackend = publishRoute.execBackend
    const backendOptions = config.executor.workers?.[workerBackend] ?? {}
    // §12: a publish repair is the same Bot's next turn, so its standing notes must come from the Bot that ran the Ticket
    // (`run.bot.id`), not from `ticket.bot` — nothing ever writes that field, so every publish read the default Bot's notes.
    const previousRun = await runOf(engine, ticket).catch(() => undefined)
    const publishNotes = ticket.goalId
      ? await engine.goals?.notesFor(previousRun?.bot?.id ?? config.executor.bot) : ''
    const brief = workerBrief(ticket, config, repo, { repair: true, ...(publishNotes?.trim() ? { notes: publishNotes.trim() } : {}) })
    const task = workerTask(ticket, repo, workerContext(engine, ticket, answerContext(ticket)))
    const invokeRepairWorker = ({ sessionId, turnTask }) => (
      workerBackend === 'dsh'
        ? (deps.runWorker ?? runWorker)({ ctx, cwd, systemPrompt: brief, task: turnTask,
          model: config.executor.model, timeoutMs: config.executor.timeoutMs, sessionId, log, signal })
        : (deps.runCliWorker ?? runCliWorker)({ backend: workerBackend, cwd, systemPrompt: brief, task: turnTask,
          model: backendOptions.model,
          command: backendOptions.command,
          bot: 'write', timeoutMs: config.executor.timeoutMs, sessionId, log, signal })
    )
    const runGates = async () => {
      const gates = []
      let failure
      // Same dependency bootstrap as the run phase: a fresh worktree has no node_modules, so the frontend gate used to
      // fail at publish time (after the worker already finished) on a checkout that installs nothing.
      const bootstrap = await runGateBootstrap({ repo, config, command: deps.runCommand ?? runCommand, cwd,
        dryRun: false, step, signal })
      if (bootstrap.error) {
        if (bootstrap.error.code === 'stopped') {
          return { gates, failure: { name: 'bootstrap:pnpm', command: 'pnpm install --frozen-lockfile',
            exitCode: 130, timedOut: false, durationMs: 0, output: '', aborted: true } }
        }
        throw new StageError('bootstrap_failed', bootstrap.error.message)
      }
      for (const name of repo.gates.map(gate => gate.name)) {
        const spec = commands[name]
        if (!spec) continue
        const gateCommand = gateCommandFor(spec, { paths })
        const root = resolve(cwd)
        const gateCwd = spec.cwd ? resolve(root, spec.cwd) : root
        // A string prefix lets a directory symlink inside the worktree point the gate outside it; validate the real
        // path exactly like runGatePhase does (review P1 AC-10).
        if (!(await insideRealRoot(root, gateCwd))) {
          throw new StageError('gate_failed', `gate ${name} cwd escapes the worktree: ${spec.cwd}`)
        }
        step(`gate:${name}`, { state: 'running', command: gateCommand, ...(spec.cwd ? { cwd: spec.cwd } : {}) })
        const result = await (deps.runCommand ?? runCommand)(gateCommand, { cwd: gateCwd, timeoutMs: spec.timeoutMs, signal,
          ...(spec.requireOutput ? { requireOutput: spec.requireOutput } : {}) })
        if (result.aborted) {
          step(`gate:${name}`, { state: 'stopped', aborted: true, exitCode: 130,
            detail: `stop requested during gate ${name}` })
          return { gates, failure: { name, command: gateCommand, exitCode: 130, timedOut: false,
            durationMs: result.durationMs, output: result.output, aborted: true } }
        }
        const missingEvidence = evidenceMissing(spec, result)
        gates.push({ name, command: gateCommand, at: new Date().toISOString(), exitCode: result.exitCode,
          timedOut: result.timedOut, durationMs: result.durationMs, output: result.output,
          ...missingEvidence ? { missingEvidence: true } : {} })
        step(`gate:${name}`, { state: result.exitCode === 0 && !missingEvidence ? 'ok' : 'failed',
          exitCode: result.exitCode, ...missingEvidence ? { detail: `missing evidence: ${spec.requireOutput}` } : {} })
        if (result.exitCode !== 0 || missingEvidence) {
          failure = { name, command: gateCommand, exitCode: result.exitCode, timedOut: result.timedOut === true,
            durationMs: result.durationMs, output: result.output, missingEvidence }
          break
        }
      }
      if (!failure) {
        // Same method gates as the run phase, so a publish can never bypass method:spec/trace/architecture/docs.
        const methodPhase = await runMethodGatePhase({ repo, config, root: cwd, gateResults: gates,
          command: deps.runCommand ?? runCommand, step, signal, ticket, runId })
        gates.push(...methodPhase.results)
        if (methodPhase.failure) failure = methodPhase.failure
      }
      return { gates, failure }
    }

    checkStop()
    await assertDeliveryAllowed(engine, ticket)
    // A gate that escapes the worktree must refuse before the export or the freeze runs (the export is a command too).
    for (const name of repo.gates.map(gate => gate.name)) {
      const spec = commands[name]
      if (!spec?.cwd) continue
      const root = resolve(cwd)
      if (!(await insideRealRoot(root, resolve(root, spec.cwd)))) {
        throw new StageError('gate_failed', `gate ${name} cwd escapes the worktree: ${spec.cwd}`)
      }
    }
    // Method check overrides always run at the candidate worktree root (no repo-configured cwd); keep the root guard
    // symmetric with the gate precheck above so a bad worktree path fails before prepareDelivery freezes it.
    if (methodGatePlanOf({ repo, config }).enabled && !(await insideRealRoot(resolve(cwd), resolve(cwd)))) {
      throw new StageError('gate_failed', 'method checks cwd escapes the worktree')
    }
    await prepareDelivery({ config, repo, run, ticket, worktreePath: cwd, dryRun: false, deps, step, signal, checkStop })
    // T03/N04: the same freeze/drift rule as the run phase — each gate round freezes the tree it verifies, and a
    // candidate that moved under the verifier fails the publish (AC-SDLC-013/016/027).
    let gatePhase = await runGatesFrozen({ engine, repo, run, ticket, ticketId: ticket.id, cwd, baseSha, deps, step, runGates })
    // A publish failure is not a dead end: the failed gate evidence goes back to the worker, which repairs the
    // worktree, and the gates are re-run — the same closed loop the run phase has, but owned by publish because a
    // person already asked for this delivery. Tooling failures are repairable here as well (the repair brief allows
    // scripts/local/ except the credential module).
    run.repair = { attempts: 0, max: repairMax, status: 'none' }
    let repairError
    while (gatePhase.failure) {
      assertNotStopped(engine, ticket.id)
      run.gates = gatePhase.gates
      const failures = failedGatesOf({ repo, gatePhase })
      // Only gates explicitly configured onFail:auto_repair may be repaired here; manual gates must park for a human.
      const repairable = failures.length > 0 && failures.every(item => onFailOf(item.gate) === 'auto_repair')
      if (isErroredGate(gatePhase.failure) || repairMax <= 0 || !repairable || run.repair.attempts >= repairMax) break
      const round = run.repair.attempts + 1
      const sessionId = `worker-${ticketId}-publish-repair-${round}-${runId.slice(-6)}`
      const repairStartedAt = new Date().toISOString()
      const gateNames = failures.map(item => item.name)
      // F02/AC-021：放行阶段的自动修复同样是新的一次 worker 启动，与实施/复核共用目标额度。
      const repairKey = repairAttemptId({ ticket, runId, kind: 'publish-repair', round })
      const repairAttempt = repairKey
        ? await beginWorkflowAttempt({ engine, ticket, id: repairKey, kind: 'publish-repair', runId })
        : { ok: true, skipped: 'no-ledger' }
      if (!repairAttempt.ok) {
        throw new StageError('budget',
          `目标预算用尽：${repairAttempt.limit} 已达到 ${repairAttempt.allowed}，发布修复不能启动`,
          { code: 'executor.budget-exhausted-publish', values: { limit: String(repairAttempt.limit), allowed: String(repairAttempt.allowed) } })
      }
      step(`repair:worker:${round}`, { state: 'running', sessionId, gates: gateNames })
      addActivity(ticket, { kind: 'run', actorKind: 'system',
        detail: `发布失败自动修复第 ${round} 轮（gate: ${gateNames.join(', ')}）`, at: repairStartedAt, refs: { runId } })
      let repairWorker
      try {
        repairWorker = await withCollaborationRun(engine, ticket.collaboration, runId + ':publish-repair:' + round,
          'publish-repair', () => invokeRepairWorker({ sessionId, turnTask: repairTaskOf({ task, failures }) }), repairAttempt)
      } catch (error) {
        await settleWorkflowAttempt(repairAttempt, 'unknown')
        repairWorker = { sessionId, timedOut: false, error: messageOf(error), text: '', toolCalls: [], events: [] }
      }
      await settleWorkflowAttempt(repairAttempt, repairWorker.exitConfirmed === false ? 'unknown' : 'consumed', repairWorker.usage)
      const repairEvents = traceOf(repairWorker.events)
      if (repairEvents.length) run.trace = [...(run.trace ?? []), ...repairEvents].slice(-TRACE_LIMIT)
      run.repairs = [...(run.repairs ?? []), {
        round,
        startedAt: repairStartedAt,
        sessionId: repairWorker.sessionId ?? sessionId,
        text: String(repairWorker.text ?? ''),
        toolCalls: Array.isArray(repairWorker.toolCalls) ? [...repairWorker.toolCalls] : [],
        gates: failures.map(item => ({ name: item.name, exitCode: item.exitCode, timedOut: item.timedOut === true })),
      }].slice(-REPAIR_LIMIT)
      run.repair = { attempts: round, max: repairMax, status: 'none' }
      const repairFailed = repairWorker.timedOut === true || Boolean(repairWorker.error)
      step(`repair:worker:${round}`, { state: repairFailed ? 'failed' : 'ok',
        sessionId: run.repairs.at(-1).sessionId, timedOut: repairWorker.timedOut === true,
        error: repairWorker.error, backend: repairWorker.backend ?? workerBackend })
      await persist()
      if (repairWorker.exitConfirmed === false) {
        await finalizeStoppedRun({ engine, ticket, run, repo, step, persist, exitConfirmed: false,
          detail: '未确认发布修复 worker 退出，等待核对', textI18n: { code: 'executor.repair-worker-exit-unconfirmed' } })
        return run
      }
      const quota = repairWorker.quota ?? (workerBackend === 'dsh' ? quotaFailure(repairWorker.error) : null)
      if (quota) {
        const wait = rememberQuota(engine.state, workerBackend, quota)
        ticket.quotaWait = wait
        run.quotaWait = wait
        delete ticket.autoRetry
        throw new StageError('backend_quota', quotaMessage(wait))
      }
      if (repairFailed) {
        repairError = repairWorker.timedOut === true ? 'repair worker timed out'
          : `repair worker failed: ${repairWorker.error}`
        break
      }
      // The repair may have added files; a passChangedFiles gate must see them on the re-run.
      const refreshed = await pathsOf(cwd, baseSha).catch(() => paths)
      if (refreshed.length) paths = refreshed
      gatePhase = await runGatesFrozen({ engine, repo, run, ticket, ticketId: ticket.id, cwd, baseSha, deps, step, runGates })
    }
    run.gates = gatePhase.gates
    const repairAttempts = run.repair.attempts
    run.repair = { attempts: repairAttempts, max: repairMax,
      status: repairError ? 'failed' : gatePhase.failure ? (repairAttempts > 0 ? 'exhausted' : 'none')
        : repairAttempts > 0 ? 'succeeded' : 'none' }
    if (run.repair.status === 'succeeded') {
      addActivity(ticket, { kind: 'run', actorKind: 'system', detail: `发布失败自动修复成功（第 ${repairAttempts} 轮）`,
        refs: { runId } })
    }
    // Publishing is an explicit human action: the round records the published gate results, a failure never parks.
    await recordAcceptanceRound({ engine, ticket, run, repo, gates: gatePhase.gates,
      outcome: 'completed', repair: run.repair, config })
    if (gatePhase.failure) {
      const failure = gatePhase.failure
      if (failure.aborted) throw new StageError('stopped', 'stop requested during a publish gate')
      throw new StageError('gate_failed', `${failure.name} gate failed (${failure.missingEvidence === true
        ? 'missing evidence' : `exit ${failure.exitCode}`})`)
    }
    checkStop()
    try {
      await (deps.assertSafeWorktree ?? assertSafeWorktree)({ cwd, branch, featurePrefix: repo.featurePrefix, baseSha,
        extraPatterns: repo.protectedPaths.map(pattern => new RegExp(pattern)) })
    } catch (error) { throw new StageError('guard_failed', messageOf(error)) }
    checkStop()
    if (await (deps.hasChanges ?? hasChanges)(cwd)) {
      checkStop()
      let commitResult
      try {
        commitResult = await (deps.commitAll ?? commitAll)({ cwd, message: commitMessage ?? commitMessageFor(ticket),
          authorName: 'Superagent', authorEmail: 'superagent@local' })
      } catch (error) { throw new StageError('commit_failed', messageOf(error)) }
      run.commit = commitResult
      ticket.links = { ...ticket.links, commit: commitResult.sha }
      step('commit', { state: 'ok', sha: commitResult.sha })
    }
    checkStop()
    let mr
    // AC-04: the manual publish shares the delivery path with a normal run — reconcile a leftover request, then record
    // the request before pushing and the result after it. A branch already pushed at this HEAD is reused, not re-pushed.
    const cwdHead = await headOf(cwd, deps)
    const pendingPush = await reconcilePendingPush({ ticket, cwd, branch, head: cwdHead, repo, deps, persist })
    if (pendingPush.state === 'unknown') {
      throw new StageError('push_failed', `a previous push to origin/${branch} has an unknown result; reconcile it before retrying`)
    }
    // Reusing the local push evidence is only safe while the remote still points at this HEAD: after a deleted or
    // force-pushed branch the publish would skip the push and open an MR for a commit the remote never got.
    const remoteHead = cwdHead && ticket.links?.push?.sha === cwdHead
      ? await (deps.remoteBranchSha ?? remoteBranchSha)({ cwd, branch }) : undefined
    const reusePushed = remoteHead?.checked && remoteHead.sha === cwdHead
      ? { ...ticket.links.push, reused: true } : undefined
    if (mrMode === 'push') {
      const pushed = reusePushed ?? await deliverPush({ ticket, cwd, branch, repo, deps, persist, checkStop,
        pushOptions: usesPushOptionMr(repo) ? pushOptionsFor(ticket, repo) : [] })
      run.push = pushed
      mr = pushed.mergeRequest
      step('push', { state: 'ok', branch: pushed.branch, sha: pushed.sha,
        ...(reusePushed ? { detail: 'HEAD already pushed; reused remote evidence' } : {}) })
      step('merge-request', { state: mr?.webUrl ? 'ok' : 'pending', webUrl: mr?.webUrl, mode: 'push' })
      ticket.links = { ...ticket.links, branch, worktree: cwd }
      linkMergeRequest(ticket, mr, { mode: 'push', pending: !mr?.webUrl, headSha: pushed.sha ?? mr?.sha ?? ticket.links?.commit })
      ticket.status = 'mr-open'
      run.status = 'mr-open'
    } else {
      const pushed = reusePushed ?? await deliverPush({ ticket, cwd, branch, repo, deps, persist, checkStop })
      run.push = pushed
      step('push', { state: 'ok', branch: pushed.branch, sha: pushed.sha,
        ...(reusePushed ? { detail: 'HEAD already pushed; reused remote evidence' } : {}) })
      const gitlab = mergeRequestClientOf({ repo, token, makeGitlab, deps })
      try {
        if (stopRequested()) {
          step('merge-request', { state: 'skipped', detail: 'stop requested after push; MR step skipped' })
          throw new StageError('stopped', 'stop requested after push')
        }
        // Same query-first rule as the normal delivery: the branch is already pushed, the create may have landed before
        // a lost response, and a failed lookup must never create a duplicate (review P1 AC-04).
        const opened = await openOrAdoptMergeRequest({ gitlab, checkStop, sourceBranch: branch,
          targetBranch: repo.gitlab.targetBranch, title: `Superagent: ${ticket.title}`,
          description: mergeRequestDescription(ticket, run, repo, { autoMerge: !ticket.workflow?.stopAtMr && config.executor.allowMerge === true }),
          headSha: pushed.sha })
        mr = opened.mr
        step('merge-request', { state: 'ok', iid: mr.iid, webUrl: mr.webUrl,
          ...(opened.adopted ? { detail: 'adopted existing merge request' } : {}) })
      } catch (error) {
        if (error?.code === 'stopped') {
          ticket.links = { ...ticket.links, branch, worktree: cwd }
          ticket.status = 'pushed'
          run.status = 'pushed'
          run.stopReason = 'done'
          // Confirming on the authoritative entry keeps the next run from aborting on a stale request.
          confirmStopOnAuthoritative(engine, ticket.id, ticket, run)
          markRunComplete({ run, ticket, to: 'pushed', detail: 'branch pushed; MR skipped after stop request' })
          await persist()
          await recordDeliveryEvidence({ engine, ticket, run, repo })
          return run
        }
        if (error?.code === 'mr_lookup_failed') {
          // Unknown is a state, not an excuse to create: keep the pushed branch and mark the MR unverified so the next
          // verify/publish can reconcile it, instead of failing the delivery or duplicating the create (AC-04).
          run.mergeRequestError = messageOf(error)
          run.mergeRequestUnknown = true
          run.errorCode = 'mr_failed'
          ticket.links = { ...ticket.links, branch, worktree: cwd,
            mergeRequest: { ...(ticket.links?.mergeRequest ?? {}), pending: true, unverified: true,
              headSha: pushed.sha ?? ticket.links?.commit } }
          ticket.status = 'pushed'
          run.status = 'pushed'
          step('merge-request', { state: 'unknown', message: run.mergeRequestError })
          markRunComplete({ run, ticket, to: 'pushed', summary: run.mergeRequestError,
            detail: 'branch pushed; MR state unknown' })
          await persist()
          await recordDeliveryEvidence({ engine, ticket, run, repo })
          return run
        }
        // Keep the old contract: a create that did not succeed is an MR failure, not a generic run failure.
        throw new StageError('mr_failed', messageOf(error))
      }
      ticket.links = { ...ticket.links, branch, worktree: cwd }
      linkMergeRequest(ticket, mr, { mode: 'api', headSha: pushed.sha ?? mr?.sha ?? ticket.links?.commit })
      // An adopted MR may already be merged: recording ci-pending made the panel offer a merge that already happened
      // and the auto-verify chase a closed MR.
      ticket.status = mr?.state === 'merged' ? 'merged' : repo.gitlab.ci === false ? 'mr-open' : 'ci-pending'
      run.status = ticket.status
      run.mergeRequest = mr
      step('merge-request', { state: 'ok', iid: mr.iid, webUrl: mr.webUrl })
    }
    run.stopReason = 'done'
    const mrUrl = ticket.links?.mergeRequest?.webUrl
    markRunComplete({ run, ticket, to: ticket.status,
      summary: mrUrl ? `MR: ${mrUrl}` : `branch ${branch} pushed`,
      detail: `published: ${ticket.status}` })
    await persist()
    // AC-08: the manual publish path is a delivery too; without this the evidence pack misses it entirely.
    await recordDeliveryEvidence({ engine, ticket, run, repo })
    // A stop that arrived while the MR was being opened still finishes the delivery, but must be confirmed here so the
    // durable request cannot make the panel show "正在停止" or abort the next run (AC-03 completion/stop race).
    if (stopRequested()) {
      const at = new Date().toISOString()
      confirmStopOnAuthoritative(engine, ticketId, ticket, run, at)
      step('stop', { state: 'ok', message: 'stopped by an operator', at,
        phase: run.checkpoint?.phase, worktree: run.worktree, branch: run.branch,
        baseSha: run.baseSha, changedPaths: run.changedPaths })
      await persist()
      return run
    }
    if (config.executor.allowReply) await replyToSource(engine, config, loaded, ticket, run, repo)
    return run
  } catch (error) {
    // A requested stop is not a failure: keep the worktree and the steps that did run, and leave a resumable Ticket.
    if (error?.code === 'stopped') {
      const at = new Date().toISOString()
      run.status = 'stopped'
      run.stopReason = 'stopped'
      run.stoppedAt = at
      // Confirmed only after the worker/gate really ended; keep the request facts so "stopped" is auditable and the
      // Ticket is immediately runnable again instead of aborting the next run on the stale marker.
      confirmStopOnAuthoritative(engine, ticketId, ticket, run, at)
      ticket.status = 'ready'
      ticket.updatedAt = at
      const assignment = ticket.assignments?.at(-1)
      if (assignment) {
        assignment.state = 'ended'
        assignment.endedAt = at
        assignment.report = { state: 'stopped', text: '已按人工请求停止；工作树与已完成步骤保留', at,
          textI18n: { code: 'executor.stop-confirmed' } }
      }
      step('stop', { state: 'ok', message: 'stopped by an operator', at,
        phase: run.checkpoint?.phase, worktree: run.worktree, branch: run.branch,
        baseSha: run.baseSha, changedPaths: run.changedPaths })
      addActivity(ticket, { kind: 'run', actorKind: 'human', detail: '已停止执行（保留工作树）', at, refs: { runId } })
      await persist().catch(() => {})
      // The stopped round is evidence too: the next round must be comparable even after the worktree is gone.
      await recordDeliveryEvidence({ engine, ticket, run, repo })
      return run
    }
    failRun({ run, ticket, error, step, engine })
    await persist().catch(() => {})
    await recordDeliveryEvidence({ engine, ticket, run, repo })
    return run
  } finally {
    clearInterval(stopTimer)
    await persist().catch(() => {})
  }
}


/**
 * T03/N04 AC-SDLC-015: put the worktree back on the frozen candidate a reviewer read, discarding edits made after the
 * freeze. The candidate is the run's, not the branch's: restoring to the run's `candidate.commit` is what makes "继续
 * 从复核过的版本改" reproducible instead of a memory of which worktree state was seen.
 * @param {{ engine: any, ticketId: string, deps?: any, log?: (line: string) => void }} options
 */
export async function restoreTicketCandidate({ engine, ticketId, deps = /** @type {any} */ ({}), log = () => {} }) {
  const ticket = engine.state?.tickets?.[ticketId]
  if (!ticket) throw Object.assign(new Error(`未知工单：${ticketId}`),
    { i18n: { code: 'executor.rework-unknown-ticket', values: { ticket: String(ticketId) } } })
  const operations = await ensureStore(engine, 'operations', OperationStore)
  const candidates = (operations?.list?.({ ticketId, limit: 20 }) ?? [])
    .filter(item => item?.candidate?.commit && !item.candidate.error)
  const run = candidates[0] ?? await runOf(engine, ticket)
  const candidate = run?.candidate
  if (!candidate?.commit) throw Object.assign(new Error(`工单 ${ticketId} 没有冻结过的候选：先跑一次（或在发布时）让执行器冻结候选`),
    { i18n: { code: 'executor.rework-no-candidate', values: { ticket: String(ticketId) } } })
  const cwd = run.worktree
  if (!cwd) throw Object.assign(new Error(`工单 ${ticketId} 的运行没有记录工作树`),
    { i18n: { code: 'executor.rework-no-worktree', values: { ticket: String(ticketId) } } })
  const restore = deps.restoreCandidate ?? restoreCandidate
  const restored = await restore({ cwd, candidate })
  const at = new Date().toISOString()
  log(`executor: restored ${ticketId} to candidate ${candidate.id} (${restored.head?.slice(0, 8) ?? '?'})`)
  await engine.state.atomic?.(doc => {
    const live = doc.tickets?.[ticketId]
    if (!live) return doc
    live.links = { ...(live.links ?? {}), candidate: candidate.id, candidateRestoredAt: at }
    live.updatedAt = at
    addActivity(live, { kind: 'candidate', actorKind: 'human',
      detail: `已回到候选 ${candidate.id}（丢弃冻结后的修改），继续从这个版本改`, at, refs: { runId: run.id } })
    return doc
  })
  return { ticketId, runId: run.id, candidate: candidate.id, head: restored.head, tree: restored.tree }
}

/**
 * Has this branch commit reached the deploy branch? Uses git only, so it works without a GitLab token.
 * @param {any} options
 */
export async function checkMerged({ repo, baseBranch, sha, deps = /** @type {any} */ ({}) }) {
  const runGit = deps.git ?? git
  try {
    await runGit(['fetch', 'origin', baseBranch], repo, { timeoutMs: 60_000 })
    const devSha = await runGit(['rev-parse', `origin/${baseBranch}`], repo)
    const merged = await runGit(['merge-base', '--is-ancestor', sha, `origin/${baseBranch}`], repo)
      .then(() => true).catch(() => false)
    return { merged, devSha, sha }
  } catch (error) {
    return { merged: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Fingerprint the UAT surface from its HTML asset references. A new deployment changes those references, so the
 * fingerprint gives token-free evidence that the UAT build actually changed (200 alone cannot show that).
   * @param {any} [options]
 */
export async function uatFingerprint({ url, fetchImpl, timeoutMs = 15_000 } = {}) {
  if (typeof url !== 'string' || !url) return { ok: false, error: 'uatUrl is not configured', checkedAt: new Date().toISOString() }
  const fetchFn = fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') return { ok: false, error: 'fetch is unavailable', checkedAt: new Date().toISOString() }
  const checkedAt = new Date().toISOString()
  try {
    const response = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' })
    const text = typeof response.text === 'function' ? await response.text() : ''
    if (response.status < 200 || response.status >= 400) return { ok: false, status: response.status, url, checkedAt }
    const assets = [...String(text).matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map(match => match[1]).sort()
    const hash = createHash('sha256').update(assets.join('\n')).digest('hex').slice(0, 16)
    const header = name => (response.headers && typeof response.headers.get === 'function'
      ? response.headers.get(name) : undefined)
    // The deploy replaces the web dist on every pipeline, so index.html's mtime (and ETag) changes even when the
    // frontend sources produce identical asset names. That makes Last-Modified a deployment signal for backend fixes.
    return { ok: true, status: response.status, url, hash, assets: assets.length,
      lastModified: header('last-modified') ?? undefined, etag: header('etag') ?? undefined, checkedAt }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), url, checkedAt }
  }
}

/**
 * Verify one ticket against its repository:
 * - `web-uat`: token-free merge + UAT fingerprint + health check, as before.
 * - `manual`: only observe the MR/merge into the target branch; a person accepts the result on the panel.
 */
export async function verifyTicket(options) {
  return withTicketClaim(options.ticketId, 'verifying', () => verifyTicketInner(options))
}

  /** @param {any} options */
async function verifyTicketInner({ engine, ticketId, deps = /** @type {any} */ ({}) }) {
  const loaded = engine.readConfig()
  const config = loaded.config
  const ticket = engine.state.tickets[ticketId]
  if (!ticket) throw new Error(`ticket ${ticketId} not found`)
  // A dismissed/closed Ticket is an end state a person chose: a platform observation must not resurrect it as merged
  // or deployed (the panel then offered "验收" again for work somebody had explicitly dropped).
  if (ticket.status === 'dismissed' || ticket.status === 'closed') {
    return { status: ticket.status, verification: ticket.links?.verification ?? null, skipped: 'terminal-status' }
  }
  // An explicit human action (publish / verify) always wins over a queued stop marker.
  if (ticket.stop) delete ticket.stop
  const repo = ticketRepo(config, ticket)
  if (!repo) throw new Error(`ticket ${ticketId} has no repository configured`)
  const token = repoToken(loaded, repo)
  // P2 §2.2: a draft/WIP merge request is not ready for verification. Record the flag and skip the merge/UAT judgement
  // (a draft never deploys, so treating it as untouched is truthful and avoids burning the auto-verify budget).
  const linkedMr = ticket.links?.mergeRequest
  const draftTitle = typeof linkedMr?.title === 'string' && /^\s*(draft|wip)[:\s]/i.test(linkedMr.title)
  if (linkedMr && (linkedMr.workInProgress === true || draftTitle)) {
    const at = new Date().toISOString()
    ticket.links = { ...ticket.links, mergeRequest: { ...linkedMr, draft: true } }
    ticket.updatedAt = at
    await engine.state.atomic((doc) => { doc.tickets[ticketId] = { ...doc.tickets[ticketId], ...ticket } })
    return { status: ticket.status, skipped: 'draft' }
  }
  let sha = ticket.links?.commit
  if (!sha && ticket.links?.worktree) {
    sha = await git(['rev-parse', 'HEAD'], ticket.links.worktree).catch(() => undefined)
    if (sha) ticket.links = { ...ticket.links, commit: sha }
  }
  const merged = sha
    ? await checkMerged({ repo: repo.repo, baseBranch: repo.gitlab.targetBranch, sha, deps })
    : { merged: false, error: 'ticket has no commit sha yet' }

  if (repo.verifyMode === 'manual') {
    // With a GitLab token the MR state is authoritative (covers squash/merge commits); git ancestry is the fallback.
    let mrState
    const patch = {}
    const makeGitlab = deps.createGitlabClient ?? createGitlabClient
    if (isGithubRepo(repo) && ticket.links?.branch) {
      // A `/pull/new/` creation link is not a PR. Ask GitHub (read-only) whether the branch already has one; a
      // query failure leaves the waiting state in place instead of inventing a number.
      try {
        // The GitLab path reads the repository token; GitHub used to read only the host environment, so a token
        // configured on the repository was ignored and the query ran unauthenticated (review H13).
        const github = (deps.createGithubClient ?? createGithubClient)({ repo: repo.gitlab.project,
          token: repoToken(loaded, repo) || process.env.GITHUB_TOKEN, fetchImpl: deps.fetchImpl })
        const pulls = await github.listPullRequests({ sourceBranch: ticket.links.branch, state: 'all' })
        const found = pulls.find(pull => pull.state === 'merged') ?? pulls.find(pull => pull.state === 'opened')
          ?? pulls.find(pull => pull.state === 'closed')
        if (found) {
          mrState = found.state
          patch.mergeRequest = { ...ticket.links.mergeRequest, iid: found.iid, webUrl: found.webUrl,
            state: found.state, title: found.title, mode: 'github', pending: false }
          // `executor.allowMerge` means "do not stop at the PR": a plain GitHub-repository Ticket (no workflow node)
          // used to wait here until a person clicked merge, so the auto-verify loop could never finish the job. Merge the
          // exact commit the run delivered — a moved head is recorded and left alone. Branch protection still gates the
          // merge: a red CI or a required review answers 405 and the failure is retried on the next tick.
          if (found.state === 'opened' && config.executor.allowMerge === true && sha) {
            const at = new Date().toISOString()
            if (found.sha && found.sha !== sha) {
              patch.autoMerge = { state: 'failed', reason: 'transient', iid: found.iid, headSha: found.sha, at }
            } else {
              // Never merge ahead of CI: with no configured required list the observed checks ARE the requirement, and
              // a commit with no reported checks is unjudged (the merge waits, it does not guess).
              const gate = await (deps.checksPass ?? allReportedChecksPass)({ client: github, sha })
              if (!gate.ready) {
                patch.autoMerge = { state: 'pending', iid: found.iid, at, reason: gate.reason }
              } else {
                try {
                  await github.mergePullRequest(found.iid, { sha })
                  mrState = 'merged'
                  patch.mergeRequest = { ...patch.mergeRequest, state: 'merged' }
                  patch.autoMerge = { state: 'merged', iid: found.iid, at }
                } catch (error) {
                  const message = error instanceof Error ? error.message : String(error)
                  // A conflict is not a transient hiccup: label it so the panel offers the conflict path and the
                  // operator is not left reading a raw 405 that retries every tick with the same answer.
                  patch.autoMerge = { state: 'failed', iid: found.iid, at, error: message,
                    ...(/conflict/i.test(message) ? { reason: 'conflict' } : {}) }
                }
              }
            }
          }
          // A PR someone closed without merging is a decision, not a transient state: record it so the Ticket reads as
          // stopped-for-a-reason instead of silently waiting for a merge that can never come.
          if (found.state === 'closed') {
            patch.autoMerge = { state: 'blocked', reason: 'policy', iid: found.iid, at: new Date().toISOString() }
          }
        }
      } catch (error) {
        patch.mergeRequestError = error instanceof Error ? error.message : String(error)
      }
    } else if (ticket.links?.mergeRequest?.iid && token) {
      try {
        const gitlab = makeGitlab({ baseUrl: repo.gitlab.baseUrl, project: repo.gitlab.project, token })
        const mr = await gitlab.getMergeRequest(ticket.links.mergeRequest.iid)
        mrState = mr?.state
        patch.mergeRequest = { ...ticket.links.mergeRequest, state: mr.state, webUrl: mr.webUrl ?? ticket.links.mergeRequest.webUrl }
      } catch (error) {
        patch.mergeRequestError = error instanceof Error ? error.message : String(error)
      }
    }
    const isMerged = Boolean(merged.merged || mrState === 'merged')
    const verification = { merged: isMerged, sha, devSha: merged.devSha, mode: 'manual', at: new Date().toISOString(),
      ...(merged.error ? { mergeError: merged.error } : {}), ...(mrState ? { mergeRequestState: mrState } : {}) }
    let status = ticket.status
    if (isMerged) status = 'merged'
    else if (mrState === 'closed') status = 'closed'
    else if ((mrState === 'opened' || mrState === 'open') && ticket.status === 'pushed') status = 'mr-open'
    // A conflicting PR cannot merge until its branch is repaired. Park the Ticket in the state the repair pass and the
    // panel's reason both recognise (GitLab's `merge-blocked` equivalent), instead of leaving it silently open.
    if (patch.autoMerge?.reason === 'conflict' && status !== 'merged' && status !== 'closed') status = 'merge-blocked'
    ticket.links = { ...ticket.links, verification, ...patch }
    ticket.status = status
    ticket.updatedAt = verification.at
    await engine.state.atomic((doc) => { doc.tickets[ticketId] = { ...doc.tickets[ticketId], ...ticket } })
    // AC-05: a later platform confirmation is appended to the delivery evidence, not mistaken for a new round.
    await engine.evidence?.updateLatest?.(ticketId, { platform: {
      ...(patch.mergeRequest?.iid ? { pr: { state: mrState ?? 'open', iid: patch.mergeRequest.iid,
        webUrl: patch.mergeRequest.webUrl } } : {}),
      merged: isMerged,
    } }).catch(error => engine.log?.(`verify evidence ${ticketId} failed: ${messageOf(error)}`))
    return { status, verification }
  }

  const uat = await uatFingerprint({ url: repo.gitlab.uatUrl, fetchImpl: deps.fetchImpl })
  const health = await uatFingerprint({ url: repo.gitlab.healthUrl, fetchImpl: deps.fetchImpl })
  const before = ticket.links?.verification
  const capture = !before || !before.baselineLastModified
  // Merged before any pre-merge fingerprint was stored (MR merged between verify ticks): take this observation as the
  // baseline and count it as the deployment, otherwise `changed` can never become true and /accept stays blocked.
  const baselineMissing = !before?.baselineHash && !before?.baselineLastModified && !before?.baselineEtag
  const firstAfterMerge = merged.merged === true && baselineMissing
  const baselineHash = before?.baselineHash ?? (merged.merged && !firstAfterMerge ? undefined : uat.hash)
  const baselineLastModified = before?.baselineLastModified
    ?? (capture && (!merged.merged || firstAfterMerge) ? uat.lastModified : undefined)
  const baselineEtag = before?.baselineEtag ?? (capture && (!merged.merged || firstAfterMerge) ? uat.etag : undefined)
  const changed = Boolean(
    (baselineHash && uat.hash && baselineHash !== uat.hash)
    || (baselineLastModified && uat.lastModified && baselineLastModified !== uat.lastModified)
    || (baselineEtag && uat.etag && baselineEtag !== uat.etag))
  let status = ticket.status
  if (merged.merged) {
    if (!uat.ok) status = 'deploy-pending'
    else if (changed || firstAfterMerge) status = 'deployed'
    // A Ticket already verified as deployed keeps that status: an unchanged fingerprint is what every later verify
    // tick sees, so treating it as "not deployed yet" reopened the acceptance gate (409) on a working UAT and left the
    // Ticket in deploy-pending forever (review P1).
    else status = ticket.status === 'deployed' ? 'deployed' : 'deploy-pending'
  }
  // Once the deployment is confirmed, the observed build becomes the new baseline: `changed` then means "changed since
  // the deployed build" instead of staying true forever against the pre-merge fingerprint.
  const deployed = status === 'deployed'
  const verification = { merged: merged.merged, sha, devSha: merged.devSha, uat, health,
    baselineHash: deployed ? uat.hash : baselineHash,
    baselineLastModified: deployed ? uat.lastModified : baselineLastModified,
    baselineEtag: deployed ? uat.etag : baselineEtag,
    changed, at: new Date().toISOString(), ...(merged.error ? { mergeError: merged.error } : {}) }
  ticket.links = { ...ticket.links, verification }
  ticket.status = status
  ticket.updatedAt = verification.at
  await engine.state.atomic((doc) => { doc.tickets[ticketId] = { ...doc.tickets[ticketId], ...ticket } })
  // AC-05: deployment evidence is appended to the delivery round; the code snapshot stays the delivery commit.
  await engine.evidence?.updateLatest?.(ticketId, { platform: {
    merged: merged.merged, deployed: status === 'deployed', deployCommit: ticket.links?.deployment?.commit,
  } }).catch(error => engine.log?.(`verify evidence ${ticketId} failed: ${messageOf(error)}`))
  return { status, verification }
}


// A Ticket that never got an MR is retried on a widening clock instead of every verify tick: orphan detection matches
// nearly every failed Ticket, so a fixed 2-minute retry meant one platform API call per failed Ticket forever (and a
// rate-limited token fails the healthy verifications too).
const RECONCILE_BASE_MS = 10 * 60 * 1000
const RECONCILE_MAX_MS = 12 * 60 * 60 * 1000
const RECONCILE_MAX_ATTEMPTS = 8

/** Record one fruitless reconcile pass so the next attempt waits (and stop after RECONCILE_MAX_ATTEMPTS). */
async function recordReconcileMiss(engine, ticketId) {
  let next
  const at = new Date()
  await engine.state.atomic((doc) => {
    const current = doc.tickets?.[ticketId]
    if (!current) return
    const attempts = (Number(current.links?.reconcile?.attempts) || 0) + 1
    const delay = Math.min(RECONCILE_BASE_MS * 2 ** Math.min(attempts - 1, 10), RECONCILE_MAX_MS)
    next = { attempts, nextAt: new Date(at.getTime() + delay).toISOString(), lastAt: at.toISOString(),
      ...(attempts >= RECONCILE_MAX_ATTEMPTS ? { exhausted: true } : {}) }
    doc.tickets[ticketId] = { ...current, links: { ...(current.links ?? {}), reconcile: next } }
  })
  return next
}

/**
 * Whether the orphan heal should look at this Ticket now: no recorded miss, or its backoff has elapsed.
 * Exported so the engine's sweep and this pass share one rule.
 */
export function reconcileDue(ticket, now = Date.now()) {
  const state = ticket?.links?.reconcile
  if (state?.exhausted === true) return false
  const nextAt = Date.parse(state?.nextAt ?? '')
  return !Number.isFinite(nextAt) || nextAt <= now
}

/**
 * Heal a Ticket whose local run was interrupted after the GitLab side had already happened: look the MR up by source
 * branch (including deleted source branches), reattach its link and move the Ticket to the truthful status.
 */
export async function reconcileTicketFromGitlab({ engine, ticketId, deps = /** @type {any} */ ({}) }) {
  const makeGitlab = deps.createGitlabClient ?? createGitlabClient
  const loaded = engine.readConfig()
  const config = loaded.config
  const ticket = engine.state.tickets[ticketId]
  if (!ticket) return { missing: true }
  if (ticket.links?.mergeRequest?.iid) return { skipped: 'has-mr' }
  const branch = ticket.links?.branch
  if (typeof branch !== 'string' || !branch) return { skipped: 'no-branch' }
  const repo = ticketRepo(config, ticket)
  if (!repo) return { skipped: 'no-repo' }
  const gitlabToken = repoToken(loaded, repo)
  const githubToken = isGithubRepo(repo) ? (gitlabToken || process.env.GITHUB_TOKEN) : undefined
  const token = isGithubRepo(repo) ? githubToken : gitlabToken
  if (!token && !isGithubRepo(repo)) return { skipped: 'no-token' }
  let mergeRequests
  try {
    mergeRequests = isGithubRepo(repo)
      ? await (deps.createGithubClient ?? createGithubClient)({ repo: repo.gitlab.project, token,
        fetchImpl: deps.fetchImpl }).listPullRequests({ sourceBranch: branch, state: 'all' })
      : await makeGitlab({ baseUrl: repo.gitlab.baseUrl, project: repo.gitlab.project, token })
        .listMergeRequests({ sourceBranch: branch, state: 'all' })
  } catch (error) {
    return { skipped: 'error', error: messageOf(error), reconcile: await recordReconcileMiss(engine, ticketId) }
  }
  if (!Array.isArray(mergeRequests) || !mergeRequests.length) {
    return { skipped: 'no-mr', reconcile: await recordReconcileMiss(engine, ticketId) }
  }
  const merged = mergeRequests.find(mr => mr.state === 'merged')
  const open = mergeRequests.find(mr => mr.state === 'opened')
  const mr = merged ?? open ?? mergeRequests[0]
  const status = mr.state === 'merged' ? 'merged' : mr.state === 'closed' ? 'closed' : 'mr-open'
  const at = new Date().toISOString()
  const mergeRequest = { iid: mr.iid, webUrl: mr.webUrl, state: mr.state, mode: 'api', reconciled: true }
  const links = { ...(ticket.links ?? {}), mergeRequest,
    ...(mr.sha ? { commit: mr.sha } : {}),
    ...(status === 'merged' ? { verification: { ...(ticket.links?.verification ?? {}), merged: true,
      sha: mr.sha ?? ticket.links?.commit, targetBranch: mr.targetBranch ?? repo.gitlab.targetBranch, at, reconciled: true } } : {}),
    reconciled: { at, source: 'gitlab-mr', previousStatus: ticket.status } }
  // The heal answered the question: drop the backoff so a later re-link starts from a clean slate.
  delete links.reconcile
  await engine.state.atomic((doc) => {
    const current = doc.tickets[ticketId]
    doc.tickets[ticketId] = { ...current, status, updatedAt: at, links }
  })
  return { ticket: { ...ticket, status, links }, mergeRequest, status }
}


// The workflow parses the final JSON fence. A truncated prefix cannot serve as a verdict.
export function deliveredReportText(text, workflow) {
  const report = String(text ?? '')
  if (!workflow?.key) return report.slice(0, 20_000)
  if (report.length > 100_000) throw new StageError('report_too_large', '工作流报告超出 100000 字符，请精简后重试')
  return report
}
