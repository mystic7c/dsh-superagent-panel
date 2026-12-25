/**
 * Live-run configuration for the Superagent engine.
 *
 * The panel half keeps its demo document untouched; the engine reads one small JSON file in the state
 * directory (`live.json`, mode 600) so turning a real run on or off never needs a bot patch or a restart.
 * Credentials live in separate token files (also 600) and are never returned by the redacted view.
 */
import { readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { normalizeRepos, repoSummary, repoToken, configRepos } from './repos.js'
import { DEFAULT_BOT_ID, BOT_ID_PATTERN, BOT_BACKENDS, botsFileOf, isRemovedBot } from './worker-bot.js'
import { REPAIR_LIMIT } from './repair.js'
import { METHOD_PROFILE, METHOD_MODES, normalizeGlobalMethod } from '../method/sa-method.v1.js'

/** Where the engine looks for its configuration and tokens. */
export const LIVE_CONFIG_NAME = 'live.json'
export const OCTO_TOKEN_NAME = 'octo.token'
export const GITLAB_TOKEN_NAME = 'gitlab.token'
/** API key for the System One decision model (shadow evaluation; see judge.js). */
export const DECISION_TOKEN_NAME = 'decision.token'

/**
 * Hard ceilings for the two timers the engine arms straight from config: `setTimeout` above 2^31-1 ms overflows and
 * fires almost immediately, which turns a bad poll/verify value into a request storm instead of a slow loop.
 */
export const MAX_POLL_SECONDS = 3600
export const MAX_VERIFY_SECONDS = 86_400
// Verification ticks cannot be faster than this, so the editor rejects anything lower instead of saving a value the
// engine silently rounds up (previously 2–29 was accepted and then behaved as 30).
export const MIN_VERIFY_SECONDS = 30

const DEFAULT_EXECUTOR = {
  enabled: false,
  autoRun: false,
  allowPush: false,
  allowReply: false,
  allowMerge: false,
  // Transient worker failures (timeout/crash) become retryable runs that continue the same session (0..6 attempts).
  autoRetry: false,
  autoRetryMax: 2,
  // Unified Host concurrency ceiling shared by collaboration runs and workflow node attempts (C1 pilot value 2).
  maxConcurrent: 2,
  gates: ['standards', 'backend', 'frontend'],
  timeoutMs: 1_500_000,
  gateTimeoutMs: 600_000,
  // A worker whose session stops emitting events is declared lost after this window (60s..1h).
  workerIdleTimeoutMs: 300_000,
  model: null,
  // Worker backend: the in-process DSH agent (default) or a local CLI session (contract §13).
  workerBackend: 'dsh',
  workerModel: '',
  workerCommand: '',
  // Worker bot ("Bot", worker-bots spec §4–§5). `generalist` is the built-in that reproduces the
  // v1.0.x defaults; a bot only ever adds constraints on top of that behaviour.
  bot: DEFAULT_BOT_ID,
  // Bare filename under the state dir — never a path, so a repository cannot redirect the bot store (§4.1).
  botsFile: 'worker-bots.json',
  // Dispatch (1.5.0 §2): explicit -> pick -> default. The knobs left are the cache window, the per-poll
  // rate limit, and the legacy ad-hoc ledger keys (kept so old live.json files still round-trip).
  dispatch: {
    adhoc: true,
    cacheSeconds: 600,
    maxPerPoll: 10,
    adhocOrder: ['dsh'],
  },
}

/** Defaults used when a key is absent; the file only needs the values that differ. */
export function defaultLiveConfig(stateDir) {
  const config = {
    enabled: false,
    // Legacy total stop switch: `paused` pauses intake AND dispatch (kept for existing live.json files).
    // `pausedIntake` stops consuming new requests; `pausedDispatch` keeps the queue but starts nothing new.
    paused: false,
    pausedIntake: false,
    pausedDispatch: false,
    repo: '',
    baseBranch: 'dev',
    featurePrefix: 'feature/',
    worktreeRoot: join(stateDir, 'worktrees'),
    pollSeconds: 10,
    octo: {
      cliPath: 'octo-cli',
      tokenFile: join(stateDir, OCTO_TOKEN_NAME),
      intake: 'sync',
      watchChatIds: [],
      chatTitles: {},
      channelType: 2,
      allowSenderIds: [],
      allowAnyHuman: false,
      requireMention: false,
      botName: 'DSH_BOT',
      botUid: '',
      syncLimit: 100,
      backfill: false,
      replyPrefix: 'Superagent:',
    },
    gitlab: {
      baseUrl: '',
      project: '',
      tokenFile: join(stateDir, GITLAB_TOKEN_NAME),
      targetBranch: 'dev',
      createMr: 'api',
      uatUrl: '',
      healthUrl: '',
      verifySeconds: 120,
    },
    // Rule evaluation is the default and the only mode that decides today. `shadow` asks the decision model the same
    // question and stores its answer on the Decision (never acting on it); `llm` stays accepted for compatibility but
    // is still unimplemented, as before. See judge.js and README §决策模型 shadow.
    eval: {
      mode: 'rules',
      decision: {
        endpoint: '',
        model: '',
        tokenFile: join(stateDir, DECISION_TOKEN_NAME),
        timeoutMs: 6000,
        // 0.5 is calibrated from the labelled pilot: ticket-worthy messages scored P(repo_task) ≥ 0.71, non-tickets ≤ 0.26.
        acceptAt: 0.5,
        rejectAt: 0.2,
        riskAt: 0.5,
        maxPerPoll: 10,
        concurrency: 2,
      },
    },
    // Group confirmation loop: every evaluated candidate can be posted back to its source group and answered with
    // 「接单 A12」/「忽略 A12」; disabled by default (the operator enables it in live.json).
    review: {
      enabled: false,
      scope: 'all',
      allowSenderIds: [],
      expireHours: 24,
    },
    // Group notifications (outbox.js, notify.js): intake/progress/failure posts into the source group, answered with
    // 「重试 T-XXXXX」and friends. Off by default; the first enable seeds history instead of replaying it.
    notify: {
      enabled: false,
      allowSenderIds: [],
      types: {},
      silence: { from: '', to: '' },
      // Reply window shared by every notice that asks for a group action (review confirmations included).
      expireHours: 24,
      digest: { enabled: false, time: '09:00' },
      maxPerPump: 3,
      perTicketSeconds: 60,
      language: 'zh',
    },
    executor: {
      ...DEFAULT_EXECUTOR,
      gates: [...DEFAULT_EXECUTOR.gates],
      dispatch: { ...DEFAULT_EXECUTOR.dispatch, adhocOrder: [...DEFAULT_EXECUTOR.dispatch.adhocOrder] },
    },
    // Multi-repository execution (#12): absent means the legacy single-repo file is used.
    repos: [],
    defaultRepo: undefined,
    // Method Pack (`sa-method/1`) global defaults; old files without this block fall back to these values.
    method: { profile: METHOD_PROFILE, mode: 'enforce' },
  }
  // Defaults always carry a method object; only a file that actually wrote `method` counts as configured.
  Object.defineProperty(config, 'methodExplicitlyConfigured', {
    value: false,
    enumerable: false,
    configurable: true,
    writable: true,
  })
  return config
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isProbability = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
const stringMap = (value) => isObject(value)
  ? Object.fromEntries(Object.entries(value).filter(([, item]) => typeof item === 'string' && item))
  : {}

// --- P1 worker routing: per-backend enablement, a default backend and a fallback order (see routing.js) -----------
const ROUTED_BACKENDS = ['dsh', 'codex', 'claude']

/** One `executor.workers.<backend>` entry: enabled by default once the backend is listed; empty command/model allowed. */
function normalizeWorkerEntry(raw) {
  const entry = isObject(raw) ? raw : {}
  return {
    enabled: entry.enabled !== false,
    ...(typeof entry.command === 'string' ? { command: entry.command.trim() } : {}),
    ...(typeof entry.model === 'string' ? { model: entry.model.trim() } : {}),
  }
}

function normalizeWorkers(raw) {
  const workers = {}
  for (const backend of ROUTED_BACKENDS) {
    if (typeof raw[backend] === 'boolean') workers[backend] = normalizeWorkerEntry({ enabled: raw[backend] })
    else if (isObject(raw[backend])) workers[backend] = normalizeWorkerEntry(raw[backend])
  }
  return workers
}

function normalizeRouting(raw) {
  return {
    // Preserve an explicitly invalid default as unavailable. Dropping it would silently
    // select the first enabled backend when an older live.json contains a typo.
    ...(Object.prototype.hasOwnProperty.call(raw, 'defaultBackend')
      ? { defaultBackend: typeof raw.defaultBackend === 'string' ? raw.defaultBackend : '' } : {}),
    ...(Array.isArray(raw.fallback)
      ? { fallback: raw.fallback.filter((backend, index, list) => ROUTED_BACKENDS.includes(backend) && list.indexOf(backend) === index).slice(0, 2) }
      : {}),
  }
}

// --- dispatch (worker-bots 1.5.0 §2): cache window, per-poll limit, legacy ad-hoc keys only ------
/**
 * Dispatch normalization keeps the previous value for anything invalid (never silently guesses).
 * 1.5.0 removed `mode` and `rules`: a stored file that still carries them loads, they are ignored and
 * the next write drops them (§7.3). `adhoc` / `adhocOrder` stay so an old file round-trips unchanged;
 * a new run no longer synthesizes a bot — it degrades to the default Bot instead.
 */
function normalizeDispatch(current, raw) {
  const base = isObject(current) ? current : DEFAULT_EXECUTOR.dispatch
  const dispatch = { ...base, adhocOrder: [...base.adhocOrder] }
  if (typeof raw.adhoc === 'boolean') dispatch.adhoc = raw.adhoc
  if (Number.isFinite(raw.cacheSeconds) && raw.cacheSeconds >= 0 && raw.cacheSeconds <= 86_400) {
    dispatch.cacheSeconds = Math.floor(raw.cacheSeconds)
  }
  if (Number.isFinite(raw.maxPerPoll) && raw.maxPerPoll >= 0 && raw.maxPerPoll <= 50) {
    dispatch.maxPerPoll = Math.floor(raw.maxPerPoll)
  }
  if (Array.isArray(raw.adhocOrder)) {
    const order = raw.adhocOrder.filter(backend => BOT_BACKENDS.includes(backend))
    const permutation = order.length === BOT_BACKENDS.length
      && BOT_BACKENDS.every(backend => order.includes(backend))
    if (permutation) dispatch.adhocOrder = order
  }
  return dispatch
}

/** Read one token file; a missing or empty file yields undefined instead of failing the whole engine. */
export function readToken(file) {
  if (typeof file !== 'string' || !file) return undefined
  try {
    const text = readFileSync(resolve(file), 'utf8').trim()
    return text || undefined
  } catch {
    return undefined
  }
}

/** Merge a parsed file over the defaults, keeping only the keys the engine understands. */
function mergeConfig(base, raw) {
  if (!isObject(raw)) return base
  const config = {
    ...base,
    ...(typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {}),
    ...(typeof raw.paused === 'boolean' ? { paused: raw.paused } : {}),
    ...(typeof raw.pausedIntake === 'boolean' ? { pausedIntake: raw.pausedIntake } : {}),
    ...(typeof raw.pausedDispatch === 'boolean' ? { pausedDispatch: raw.pausedDispatch } : {}),
    ...(typeof raw.repo === 'string' ? { repo: raw.repo } : {}),
    ...(typeof raw.baseBranch === 'string' && raw.baseBranch ? { baseBranch: raw.baseBranch } : {}),
    ...(typeof raw.featurePrefix === 'string' && raw.featurePrefix ? { featurePrefix: raw.featurePrefix } : {}),
    ...(typeof raw.worktreeRoot === 'string' && raw.worktreeRoot ? { worktreeRoot: raw.worktreeRoot } : {}),
    ...(Number.isFinite(raw.pollSeconds) && raw.pollSeconds >= 2
      ? { pollSeconds: Math.min(MAX_POLL_SECONDS, Math.floor(raw.pollSeconds)) } : {}),
    ...(typeof raw.defaultRepo === 'string' && raw.defaultRepo ? { defaultRepo: raw.defaultRepo } : {}),
    ...(Array.isArray(raw.repos) ? { repos: raw.repos.filter(item => isObject(item)) } : {}),
  }
  const methodState = normalizeGlobalMethod(raw.method)
  config.method = raw.method !== undefined ? methodState.value : config.method
  Object.defineProperty(config, 'methodExplicitlyConfigured', {
    value: raw.method !== undefined,
    enumerable: false,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(config, 'methodErrors', {
    value: methodState.errors,
    enumerable: false,
    configurable: true,
    writable: true,
  })
  if (isObject(raw.octo)) config.octo = {
    ...config.octo,
    ...(typeof raw.octo.cliPath === 'string' ? { cliPath: raw.octo.cliPath } : {}),
    ...(typeof raw.octo.tokenFile === 'string' ? { tokenFile: raw.octo.tokenFile } : {}),
    ...(raw.octo.intake === 'events' || raw.octo.intake === 'sync' ? { intake: raw.octo.intake } : {}),
    ...(Array.isArray(raw.octo.watchChatIds) ? { watchChatIds: raw.octo.watchChatIds.filter(value => typeof value === 'string' && value) } : {}),
    ...(isObject(raw.octo.chatTitles) ? { chatTitles: Object.fromEntries(Object.entries(raw.octo.chatTitles).filter(([, value]) => typeof value === 'string')) } : {}),
    ...(typeof raw.octo.botUid === 'string' ? { botUid: raw.octo.botUid } : {}),
    ...(Number.isFinite(raw.octo.syncLimit) && raw.octo.syncLimit > 0 ? { syncLimit: Math.min(200, Math.floor(raw.octo.syncLimit)) } : {}),
    ...(typeof raw.octo.backfill === 'boolean' ? { backfill: raw.octo.backfill } : {}),
    ...(typeof raw.octo.replyPrefix === 'string' ? { replyPrefix: raw.octo.replyPrefix } : {}),
    ...(Number.isFinite(raw.octo.channelType) ? { channelType: Math.floor(raw.octo.channelType) } : {}),
    ...(Array.isArray(raw.octo.allowSenderIds) ? { allowSenderIds: raw.octo.allowSenderIds.filter(value => typeof value === 'string' && value) } : {}),
    ...(typeof raw.octo.allowAnyHuman === 'boolean' ? { allowAnyHuman: raw.octo.allowAnyHuman } : {}),
    ...(typeof raw.octo.requireMention === 'boolean' ? { requireMention: raw.octo.requireMention } : {}),
    ...(typeof raw.octo.botName === 'string' ? { botName: raw.octo.botName } : {}),
    ...(isObject(raw.octo.chatRepos) ? { chatRepos: stringMap(raw.octo.chatRepos) } : {}),
  }
  if (isObject(raw.gitlab)) config.gitlab = {
    ...config.gitlab,
    ...(typeof raw.gitlab.baseUrl === 'string' ? { baseUrl: raw.gitlab.baseUrl.replace(/\/$/, '') } : {}),
    ...(typeof raw.gitlab.project === 'string' ? { project: raw.gitlab.project } : {}),
    ...(typeof raw.gitlab.tokenFile === 'string' ? { tokenFile: raw.gitlab.tokenFile } : {}),
    ...(typeof raw.gitlab.targetBranch === 'string' ? { targetBranch: raw.gitlab.targetBranch } : {}),
    ...(raw.gitlab.createMr === 'push' || raw.gitlab.createMr === 'api' ? { createMr: raw.gitlab.createMr } : {}),
    ...(typeof raw.gitlab.uatUrl === 'string' ? { uatUrl: raw.gitlab.uatUrl } : {}),
    ...(typeof raw.gitlab.healthUrl === 'string' ? { healthUrl: raw.gitlab.healthUrl } : {}),
    ...(Number.isFinite(raw.gitlab.verifySeconds) && raw.gitlab.verifySeconds > 0
      ? { verifySeconds: Math.min(MAX_VERIFY_SECONDS, Math.max(MIN_VERIFY_SECONDS, Math.floor(raw.gitlab.verifySeconds))) } : {}),
  }
  if (isObject(raw.review)) {
    const review = raw.review
    config.review = {
      ...config.review,
      ...(typeof review.enabled === 'boolean' ? { enabled: review.enabled } : {}),
      ...(review.scope === 'all' || review.scope === 'uncertain' ? { scope: review.scope } : {}),
      ...(Array.isArray(review.allowSenderIds)
        ? { allowSenderIds: review.allowSenderIds.filter(value => typeof value === 'string' && value) } : {}),
      ...(Number.isFinite(review.expireHours) && review.expireHours >= 1
        ? { expireHours: Math.min(24 * 7, Math.floor(review.expireHours)) } : {}),
    }
  }
  if (isObject(raw.notify)) {
    const notify = raw.notify
    const clock = value => (typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value.trim()) ? value.trim() : '')
    config.notify = {
      ...config.notify,
      ...(typeof notify.enabled === 'boolean' ? { enabled: notify.enabled } : {}),
      ...(Array.isArray(notify.allowSenderIds)
        ? { allowSenderIds: notify.allowSenderIds.filter(value => typeof value === 'string' && value) } : {}),
      ...(isObject(notify.types)
        ? { types: Object.fromEntries(Object.entries(notify.types).filter(([, value]) => typeof value === 'boolean')) } : {}),
      ...(isObject(notify.silence) ? { silence: { from: clock(notify.silence.from), to: clock(notify.silence.to) } } : {}),
      ...(isObject(notify.digest) ? { digest: {
        enabled: notify.digest.enabled === true,
        time: clock(notify.digest.time) || '09:00',
      } } : {}),
      ...(Number.isFinite(notify.expireHours) && notify.expireHours >= 1
        ? { expireHours: Math.min(24 * 7, Math.floor(notify.expireHours)) } : {}),
      ...(Number.isFinite(notify.maxPerPump) && notify.maxPerPump >= 1
        ? { maxPerPump: Math.min(10, Math.floor(notify.maxPerPump)) } : {}),
      ...(Number.isFinite(notify.perTicketSeconds) && notify.perTicketSeconds >= 0
        ? { perTicketSeconds: Math.min(3600, Math.floor(notify.perTicketSeconds)) } : {}),
      ...(typeof notify.language === 'string' && ['zh', 'en'].includes(notify.language.trim().toLowerCase())
        ? { language: notify.language.trim().toLowerCase() } : {}),
    }
  }
  if (isObject(raw.eval)) {
    const current = isObject(config.eval) ? config.eval : { mode: 'rules' }
    let mode = current.mode
    if (typeof raw.eval.mode === 'string' && ['rules', 'llm', 'shadow', 'hybrid'].includes(raw.eval.mode)) mode = raw.eval.mode
    const decision = { ...(current.decision ?? {}) }
    if (isObject(raw.eval.decision)) {
      const d = raw.eval.decision
      if (typeof d.endpoint === 'string') decision.endpoint = d.endpoint.trim()
      if (typeof d.model === 'string') decision.model = d.model.trim()
      if (typeof d.tokenFile === 'string' && d.tokenFile.trim()) decision.tokenFile = d.tokenFile.trim()
      if (Number.isFinite(d.timeoutMs) && d.timeoutMs >= 500) decision.timeoutMs = Math.min(30_000, Math.floor(d.timeoutMs))
      if (isProbability(d.acceptAt)) decision.acceptAt = d.acceptAt
      if (isProbability(d.rejectAt)) decision.rejectAt = d.rejectAt
      if (isProbability(d.riskAt)) decision.riskAt = d.riskAt
      if (Number.isFinite(d.maxPerPoll) && d.maxPerPoll >= 0) decision.maxPerPoll = Math.min(50, Math.floor(d.maxPerPoll))
      if (Number.isFinite(d.concurrency) && d.concurrency >= 1) decision.concurrency = Math.min(4, Math.floor(d.concurrency))
    }
    config.eval = { mode, decision }
  }
  if (isObject(raw.executor)) {
    const e = raw.executor
    config.executor = {
      ...config.executor,
      ...(typeof e.enabled === 'boolean' ? { enabled: e.enabled } : {}),
      ...(typeof e.autoRun === 'boolean' ? { autoRun: e.autoRun } : {}),
      ...(typeof e.allowPush === 'boolean' ? { allowPush: e.allowPush } : {}),
      ...(typeof e.allowReply === 'boolean' ? { allowReply: e.allowReply } : {}),
      ...(typeof e.allowMerge === 'boolean' ? { allowMerge: e.allowMerge } : {}),
      ...(typeof e.autoRetry === 'boolean' ? { autoRetry: e.autoRetry } : {}),
      ...(Number.isFinite(e.autoRetryMax) && e.autoRetryMax >= 0 && e.autoRetryMax <= 6
        ? { autoRetryMax: Math.floor(e.autoRetryMax) } : {}),
      ...(Number.isFinite(e.maxConcurrent) && e.maxConcurrent >= 1 && e.maxConcurrent <= 20
        ? { maxConcurrent: Math.floor(e.maxConcurrent) } : {}),
      ...(Array.isArray(e.gates) ? { gates: e.gates.filter(value => ['standards', 'backend', 'frontend'].includes(value)) } : {}),
      ...(Number.isFinite(e.timeoutMs) && e.timeoutMs >= 60_000 ? { timeoutMs: Math.floor(e.timeoutMs) } : {}),
      ...(Number.isFinite(e.gateTimeoutMs) && e.gateTimeoutMs >= 30_000 ? { gateTimeoutMs: Math.floor(e.gateTimeoutMs) } : {}),
      // Idle watchdog: a silent worker is declared lost after this window (60s..1h).
      ...(Number.isFinite(e.workerIdleTimeoutMs) && e.workerIdleTimeoutMs >= 60_000 && e.workerIdleTimeoutMs <= 3_600_000
        ? { workerIdleTimeoutMs: Math.floor(e.workerIdleTimeoutMs) } : {}),
      // Repair budget (0..6, default 2): automatic rounds for gates that opt in with onFail='auto_repair'.
      ...(Number.isFinite(e.maxRepairRounds) && e.maxRepairRounds >= 0 && e.maxRepairRounds <= REPAIR_LIMIT
        ? { maxRepairRounds: Math.floor(e.maxRepairRounds) } : {}),
      ...(isObject(e.model) && typeof e.model.provider === 'string' && typeof e.model.model === 'string' ? { model: e.model } : {}),
      ...(e.workerBackend === 'dsh' || e.workerBackend === 'codex' || e.workerBackend === 'claude'
        ? { workerBackend: e.workerBackend } : {}),
      ...(typeof e.workerModel === 'string' ? { workerModel: e.workerModel } : {}),
      ...(typeof e.workerCommand === 'string' ? { workerCommand: e.workerCommand } : {}),
      // P1 multi-backend routing: a map of enabled backends, a default backend and a fallback order. Absent keeps
      // the legacy single-backend behaviour exactly as before.
      ...(isObject(e.workers) ? { workers: normalizeWorkers(e.workers) } : {}),
      ...(Object.prototype.hasOwnProperty.call(e, 'workerBackend')
        && !ROUTED_BACKENDS.includes(e.workerBackend) && !isObject(e.workers) ? { workers: {} } : {}),
      ...(isObject(e.routing) ? { routing: normalizeRouting(e.routing) } : {}),
      // P2 bots: id of the whole-ticket default, the store filename, and the dispatch table.
      // A removed built-in id (1.5.0 dropped `surgical`) falls back to the default bot instead of failing the load (§7.4).
      ...(typeof e.bot === 'string' && BOT_ID_PATTERN.test(e.bot.trim().toLowerCase())
        ? { bot: isRemovedBot(e.bot.trim().toLowerCase()) ? DEFAULT_BOT_ID : e.bot.trim().toLowerCase() } : {}),
      ...(typeof e.botsFile === 'string' && !botsFileOf({ executor: { botsFile: e.botsFile } }).error
        ? { botsFile: e.botsFile.trim() } : {}),
      ...(isObject(e.dispatch) ? { dispatch: normalizeDispatch(config.executor.dispatch, e.dispatch) } : {}),
    }
  }
  return config
}

/** Read the live configuration and its secrets; `exists` says whether the file is present at all. */
export function loadLiveConfig(stateDir) {
  const file = join(stateDir, LIVE_CONFIG_NAME)
  const defaults = defaultLiveConfig(stateDir)
  let raw
  let exists = false
  try {
    if (existsSync(file)) {
      exists = true
      raw = JSON.parse(readFileSync(file, 'utf8'))
    }
  } catch (error) {
    // Normalise the defaults like every other path: the raw default carries no `repos`, and `config.repos` used to be
    // `[]` here while the legacy fallback lived only in `configRepos()` (review H18).
    return { file, exists: true, config: normalizeRepos(defaults), error: `live.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      tokens: { octo: undefined, octoSource: null, gitlab: undefined, repoTokens: {}, decision: undefined, decisionSource: null } }
  }
  const config = normalizeRepos(mergeConfig(defaults, raw))
  const octoFromFile = readToken(config.octo.tokenFile)
  const octoFromEnv = process.env.OCTO_TOKEN || undefined
  const octoToken = octoFromFile ?? octoFromEnv
  // The decision model is optional: a missing file simply leaves shadow mode unconfigured (status says why).
  const decisionFromFile = readToken(config.eval?.decision?.tokenFile)
  const decisionFromEnv = process.env.DECISION_TOKEN || undefined
  const decisionToken = decisionFromFile ?? decisionFromEnv
  const repoTokens = {}
  for (const repo of config.repos) {
    const fromFile = readToken(repo.gitlab.tokenFile)
    const fromEnv = repo.id === config.repos[0].id ? process.env.GITLAB_TOKEN : undefined
    repoTokens[repo.id] = fromFile ?? fromEnv
  }
  return {
    file,
    exists,
    config,
    error: undefined,
    tokens: {
      octo: octoToken,
      // Where the effective token came from; the file wins so a UI-saved token is not surprised by an old env.
      octoSource: octoFromFile ? 'file' : octoFromEnv ? 'env' : null,
      // Legacy single-repository seam: the first repository's token.
      gitlab: repoTokens[config.repos[0].id],
      repoTokens,
      decision: decisionToken,
      decisionSource: decisionFromFile ? 'file' : decisionFromEnv ? 'env' : null,
    },
  }
}

/** A config view safe to send to the browser: token file paths are reduced to booleans. */
export function redactedLiveConfig(loaded) {
  const { config, tokens } = loaded
  const repos = configRepos(config)
  const first = repos[0]
  const { tokenFile: firstTokenFile, ...firstGitlab } = first.gitlab
  const { tokenFile: _octoTokenFile, ...octoSafe } = config.octo
  // The decision model's token path is file-only as well: the browser sees whether a token exists, never where it lives.
  const { tokenFile: _decisionTokenFile, ...decisionSafe } = config.eval?.decision ?? {}
  return {
    file: loaded.file,
    exists: loaded.exists,
    error: loaded.error ?? null,
    enabled: config.enabled,
    paused: config.paused,
    pausedIntake: config.pausedIntake,
    pausedDispatch: config.pausedDispatch,
    // Legacy single-repository fields mirror the first (default) repository for older callers and pages.
    repo: first.repo,
    baseBranch: first.baseBranch,
    featurePrefix: first.featurePrefix,
    worktreeRoot: first.worktreeRoot,
    pollSeconds: config.pollSeconds,
    octo: { ...octoSafe, tokenConfigured: !!tokens.octo, tokenSource: tokens.octoSource ?? null },
    gitlab: { ...firstGitlab, tokenConfigured: !!repoToken(loaded, first) },
    eval: {
      ...(config.eval ?? { mode: 'rules' }),
      decision: { ...decisionSafe, tokenConfigured: !!tokens.decision, tokenSource: tokens.decisionSource ?? null },
    },
    review: config.review,
    notify: config.notify,
    executor: config.executor,
    method: {
      profile: config.method?.profile === METHOD_PROFILE ? config.method.profile : METHOD_PROFILE,
      mode: METHOD_MODES.includes(config.method?.mode) ? config.method.mode : 'enforce',
    },
    repos: repos.map(repo => repoSummary(loaded, repo)),
    defaultRepo: config.defaultRepo,
  }
}
