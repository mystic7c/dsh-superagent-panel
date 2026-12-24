import { executionProfile } from './execution-profile.js'
/**
 * Multi-repository registry for the live engine.
 *
 * `live.json` can describe several GitLab repositories (`repos: [...]`), each with its own local clone, branches,
 * gates and verification mode. Older single-repository files (top-level `repo`, `baseBranch`, `gitlab`, …) are
 * normalised into exactly one repository, so every caller can rely on `config.repos` being populated.
 *
 * Verification modes:
 * - `web-uat`   — a web application with CI, a dev pipeline and a UAT URL. Existing fingerprint/health logic.
 * - `manual`    — a repository whose acceptance happens outside GitLab (e.g. Oracle EBS object import/compile).
 *                 Only the merge into the target branch is observed automatically; a person accepts on the panel.
 */
import { MIN_VERIFY_SECONDS } from './config.js'
import { isRemovedBot } from './worker-bot.js'
import {
  METHOD_PROFILE,
  METHOD_MODES,
  normalizeMethodOverrideRead,
  normalizeGlobalMethod,
  resolveEffectiveMethod,
} from '../method/sa-method.v1.js'

/** Built-in gate commands for the legacy gate names (`executor.gates: ['standards', …]`). */
export const BUILTIN_GATES = {
  standards: { command: 'python3 scripts/standards_check.py' },
  backend: { command: 'cd ebs && mvn -B -ntp test' },
  frontend: { command: 'pnpm lint && pnpm typecheck && pnpm test:web' },
}

/** Default gates for a repository that does not list its own gates. */
export function defaultGatesFor(kind = 'web') {
  if (kind === 'oracle-ebs') {
    return [{
      name: 'ebs-deploy',
      command: 'python3 scripts/local/deploy_object.py',
      dryRunCommand: 'python3 scripts/local/deploy_object.py --dry-run',
      passChangedFiles: true,
      requireOutput: '待部署对象',
      timeoutMs: 1_800_000,
    }, {
      name: 'ebs-access',
      command: 'python3 scripts/local/apply_sql_script.py',
      dryRunCommand: 'python3 scripts/local/apply_sql_script.py --dry-run',
      passChangedFiles: true,
      requireOutput: 'ACCESS 脚本',
      timeoutMs: 600_000,
    }]
  }
  return Object.entries(BUILTIN_GATES).map(([name, spec]) => ({ name, ...spec }))
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const strings = value => Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()) : []

const REPO_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** Repository id: explicit, else the last segment of the GitLab project, else a positional fallback. */
export function repoIdOf(raw, index = 0, fallbackProject) {
  const explicit = typeof raw?.id === 'string' && raw.id.trim()
  // A hand-edited live.json can carry any string here; the id becomes a path segment and a token-file suffix, so the
  // charset is enforced rather than trusted (an explicit id used to bypass the add-repository validation).
  if (explicit && REPO_ID.test(explicit)) return explicit
  const project = raw?.gitlab?.project ?? fallbackProject
  const segment = typeof project === 'string' && project ? project.split('/').filter(Boolean).at(-1) : undefined
  return segment ? segment.replace(/[^A-Za-z0-9._-]/g, '-') : `repo-${index + 1}`
}

/** 目标级工作流模板（设计 M09）：validation-only 只确认现有版本；change 由节点接力到 PR。 */
export const WORKFLOW_TEMPLATES = Object.freeze(['validation-only', 'change', 'investigate-change', 'converge'])

/**
 * `repo.workflow`: the planning half of a goal-level workflow (M09). Missing values retain the disabled default; explicit template values are preserved for diagnosis.
 * New goals reject unknown templates rather than silently selecting different workflow semantics.
 */
function normalizeWorkflow(value) {
  const raw = isObject(value) ? value : {}
  const plan = isObject(raw.plan) ? raw.plan : {}
  const botMap = (source) => Object.fromEntries(Object.entries(isObject(source) ? source : {})
    .map(([node, bot]) => [node, typeof bot === 'string' ? bot.trim().toLowerCase() : ''])
    .filter(([, bot]) => /^[a-z0-9-]{2,32}$/.test(bot)))
  const roleMap = (source) => Object.fromEntries(Object.entries(isObject(source) ? source : {})
    .map(([node, role]) => [String(node).trim().toLowerCase(), typeof role === 'string' ? role.trim() : ''])
    .filter(([node, role]) => node && /^(?:R-\d+|[a-z0-9][a-z0-9-]{1,63})$/.test(role)))
  const coordinationRaw = isObject(raw.coordination) ? raw.coordination : {}
  const policyRaw = isObject(coordinationRaw.policy) ? coordinationRaw.policy : {}
  const autoAdopt = Array.isArray(policyRaw.autoAdopt)
    ? [...new Set(policyRaw.autoAdopt.filter(item => item === 'ordinary' || item === 'initial'))] : []
  const coordination = {
    enabled: coordinationRaw.enabled === true,
    observationThreshold: Number.isFinite(Number(coordinationRaw.observationThreshold)) && Number(coordinationRaw.observationThreshold) > 0
      ? Math.min(50, Math.floor(Number(coordinationRaw.observationThreshold))) : 3,
    policy: {
      autoStart: policyRaw.autoStart === true,
      autoRun: policyRaw.autoRun === true,
      autoDispatch: policyRaw.autoDispatch === true,
      autoAcceptConclusion: policyRaw.autoAcceptConclusion === true,
      autoWake: policyRaw.autoWake === true,
      autoAdopt,
    },
  }
  // M02/N03：部署后的全范围验证命令。每条命令必须声明它负责的 AC，并输出结构化 acResults；没有配置就是没有
  // 程序证据，converge 的 full-verify 会如实等待，不会用旧汇总冒充。
  const fullVerify = (Array.isArray(raw.fullVerify) ? raw.fullVerify : []).map((entry, index) => {
    if (!isObject(entry) || typeof entry.command !== 'string' || !entry.command.trim()) return undefined
    const acIds = Array.isArray(entry.acIds)
      ? [...new Set(entry.acIds.map(id => String(id).trim().toUpperCase()).filter(Boolean))].slice(0, 50) : []
    if (!acIds.length) return undefined
    const name = typeof entry.name === 'string' && entry.name.trim()
      ? entry.name.trim() : `full-verify-${index + 1}`
    return {
      name: name.slice(0, 80),
      command: entry.command.trim(),
      acIds,
      ...Number.isFinite(entry.timeoutMs) && entry.timeoutMs > 0 ? { timeoutMs: Math.floor(entry.timeoutMs) } : {},
      ...typeof entry.cwd === 'string' && entry.cwd.trim() ? { cwd: entry.cwd.trim() } : {},
    }
  }).filter(Boolean).slice(0, 20)
  return {
    enabled: raw.enabled === true,
    template: raw.template === undefined ? 'validation-only' : raw.template,
    // 节点→Bot、阶段→Bot 的选择：只接受合法 bot id，空表就意味着按仓库 bots 回退。
    ...(raw.execution != null ? { execution: executionProfile(raw.execution) } : {}),
    nodeBots: botMap(raw.nodeBots),
    stageBots: botMap(raw.stageBots),
    // 目标自动接入协同的开关/策略与节点→岗位显式覆盖；默认关闭，旧 live.json 行为不变。
    coordination,
    nodeRoles: roleMap(raw.nodeRoles),
    stageRoles: roleMap(raw.stageRoles),
    requiredCi: strings(raw.requiredCi),
    fullVerify,
    // 硬规则清单：这些 AC 只能被真实证据通过，人也不能放行（AC-009）。
    nonWaivable: strings(raw.nonWaivable).map(id => id.toUpperCase()),
    plan: {
      maxRounds: Number.isFinite(plan.maxRounds) && plan.maxRounds > 0 ? Math.min(20, Math.floor(plan.maxRounds)) : 5,
      maxTickets: Number.isFinite(plan.maxTickets) && plan.maxTickets > 0 ? Math.min(30, Math.floor(plan.maxTickets)) : 8,
    },
  }
}

/** Normalise a gate list: names resolve through BUILTIN_GATES; objects keep their own command. */
export function normalizeGates(gates, kind = 'web') {
  const list = Array.isArray(gates) ? gates : []
  const normalized = []
  for (const entry of list) {
    if (typeof entry === 'string') {
      const builtin = BUILTIN_GATES[entry]
      if (builtin) normalized.push({ name: entry, ...builtin })
      continue
    }
    if (!isObject(entry) || typeof entry.command !== 'string' || !entry.command.trim()) continue
    normalized.push({
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : `gate-${normalized.length + 1}`,
      command: entry.command.trim(),
      ...typeof entry.dryRunCommand === 'string' && entry.dryRunCommand.trim() ? { dryRunCommand: entry.dryRunCommand.trim() } : {},
      ...entry.passChangedFiles === true ? { passChangedFiles: true } : {},
      ...typeof entry.requireOutput === 'string' && entry.requireOutput.trim() ? { requireOutput: entry.requireOutput.trim() } : {},
      // M02/N03：闸门可以声明它能为哪些 AC 提供程序证据；运行时还要求输出结构化 acResults，不能用退出码泛化。
      ...Array.isArray(entry.acIds) ? {
        acIds: [...new Set(entry.acIds.map(id => String(id).trim().toUpperCase()).filter(Boolean))].slice(0, 50),
      } : {},
      // P2-2: a gate can ask for one extra repair round (onFail='auto_repair') instead of parking immediately.
      ...(entry.onFail === 'auto_repair' ? { onFail: 'auto_repair' } : entry.onFail === 'manual' ? { onFail: 'manual' } : {}),
      ...(typeof entry.repairHint === 'string' && entry.repairHint.trim() ? { repairHint: entry.repairHint.trim().slice(0, 500) } : {}),
      ...Number.isFinite(entry.timeoutMs) && entry.timeoutMs > 0 ? { timeoutMs: Math.floor(entry.timeoutMs) } : {},
      // A gate may run in a subdirectory of the repository. It is validated again on save (no absolute/escaping path).
      ...typeof entry.cwd === 'string' && entry.cwd.trim() ? { cwd: entry.cwd.trim() } : {},
    })
  }
  // Only a missing list gets the standard gates. An explicit empty list means "run no gates" — the old fallback made
  // that impossible to configure (review H17); an all-unknown list also lands here, which is the caller's typed error.
  if (!Array.isArray(gates)) return defaultGatesFor(kind)
  return normalized
}

/**
 * Normalise one repository entry. `base` is the merged legacy config (top-level repo/baseBranch/gitlab/executor),
 * used for every field the entry does not set, so an older file stays valid.
 */
export function normalizeRepo(raw, base, index = 0, fallbackProject, globalMethod) {
  // Partial callers (tests, a hand-written live.json without the legacy top-level block) must not crash here:
  // every base.* fallback below assumes both objects exist.
  base = isObject(base) ? base : {}
  if (!isObject(base.gitlab)) base = { ...base, gitlab: {} }
  const gitlab = isObject(raw?.gitlab) ? raw.gitlab : {}
  const kind = raw?.kind === 'oracle-ebs' ? 'oracle-ebs' : 'web'
  const baseBranch = typeof raw?.baseBranch === 'string' && raw.baseBranch ? raw.baseBranch : base.baseBranch
  const verifyMode = raw?.verifyMode === 'manual' || raw?.verifyMode === 'web-uat'
    ? raw.verifyMode
    : kind === 'oracle-ebs' ? 'manual' : 'web-uat'
  const targetBranch = typeof gitlab.targetBranch === 'string' && gitlab.targetBranch
    ? gitlab.targetBranch
    : verifyMode === 'manual' ? baseBranch : base.gitlab.targetBranch
  // Repository Bot selection: a set of bots allowed to take this repository's work. The legacy single `bot`
  // stays an explicit choice (it wins over the pick); `bots` is only a candidate range. Both are normalised here
  // so the panel can show a hand-written `bot` as one selected entry without a separate UI path.
  const botIds = []
  for (const value of [...(Array.isArray(raw?.bots) ? raw.bots : []), ...(typeof raw?.bot === 'string' ? [raw.bot] : [])]) {
    if (typeof value !== 'string') continue
    const id = value.trim().toLowerCase()
    if (!/^[a-z0-9-]{2,32}$/.test(id) || isRemovedBot(id) || botIds.includes(id)) continue
    botIds.push(id)
  }
  const id = repoIdOf(raw, index, fallbackProject)
  const specs = normalizeSpecs(raw?.specs)
  const methodField = `repos.${id}.method`
  const repoMethod = normalizeMethodOverrideRead(raw?.method, { scope: 'repo', field: methodField })
  const globalSource = globalMethod !== undefined ? globalMethod : base.method
  const globalRead = normalizeMethodOverrideRead(globalSource, { scope: 'global', field: 'method' })
  const globalErrors = Array.isArray(base.methodErrors)
    ? base.methodErrors
    : normalizeGlobalMethod(base.method).errors
  const effectiveMethod = resolveEffectiveMethod({
    global: globalRead.value,
    repo: repoMethod.value,
    specs,
  })
  const methodErrors = [...globalErrors, ...repoMethod.errors]
  const methodExplicitlyConfigured = raw?.method !== undefined || base.methodExplicitlyConfigured === true
  const normalized = {
    id,
    name: typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : repoIdOf(raw, index, fallbackProject),
    kind,
    // A disabled repository keeps its id and all history; intake and dispatch simply stop using it.
    enabled: raw?.enabled !== false,
    repo: typeof raw?.repo === 'string' && raw.repo.trim() ? raw.repo.trim() : base.repo,
    baseBranch,
    featurePrefix: typeof raw?.featurePrefix === 'string' && raw.featurePrefix ? raw.featurePrefix : base.featurePrefix,
    worktreeRoot: typeof raw?.worktreeRoot === 'string' && raw.worktreeRoot ? raw.worktreeRoot : base.worktreeRoot,
    // Optional per-repository worker bot (1.5.0 §2.1 layer 1): an explicit choice that wins over the
    // pick and the default. A reference to a removed built-in (1.5.0 dropped `surgical`) loads as absent,
    // so the run falls through to the normal layers instead of failing (§7.4).
    ...(typeof raw?.bot === 'string' && /^[a-z0-9-]{2,32}$/.test(raw.bot.trim().toLowerCase())
      && !isRemovedBot(raw.bot.trim().toLowerCase())
      ? { bot: raw.bot.trim().toLowerCase() } : {}),
    ...(botIds.length ? { bots: botIds } : {}),
    verifyMode,
    acceptance: raw?.acceptance === 'merged' || raw?.acceptance === 'deployed'
      ? raw.acceptance
      : verifyMode === 'manual' ? 'merged' : 'deployed',
    gitlab: {
      baseUrl: typeof gitlab.baseUrl === 'string' && gitlab.baseUrl ? gitlab.baseUrl.replace(/\/$/, '') : base.gitlab.baseUrl,
      project: typeof gitlab.project === 'string' && gitlab.project ? gitlab.project : base.gitlab.project,
      targetBranch,
      createMr: gitlab.createMr === 'push' || gitlab.createMr === 'api' ? gitlab.createMr : base.gitlab.createMr,
      // The legacy single-file token backs only the first repository; giving every repository that file made them
      // all read the same credential (and a second repository's "token configured" was the first one's token).
      tokenFile: typeof gitlab.tokenFile === 'string' && gitlab.tokenFile ? gitlab.tokenFile
        : index === 0 ? base.gitlab.tokenFile : undefined,
      // The UAT surface belongs to the base legacy file too: without this fallback a normalised single repository
      // would lose the base file's uatUrl/healthUrl and the web verification would have nothing to check. Manual repositories
      // never inherit it — they have no web UAT (their verification is manual acceptance after the merge).
      ...typeof gitlab.uatUrl === 'string' && gitlab.uatUrl ? { uatUrl: gitlab.uatUrl }
        : verifyMode !== 'manual' && typeof base.gitlab.uatUrl === 'string' && base.gitlab.uatUrl ? { uatUrl: base.gitlab.uatUrl } : {},
      ...typeof gitlab.healthUrl === 'string' && gitlab.healthUrl ? { healthUrl: gitlab.healthUrl }
        : verifyMode !== 'manual' && typeof base.gitlab.healthUrl === 'string' && base.gitlab.healthUrl ? { healthUrl: base.gitlab.healthUrl } : {},
      ci: typeof gitlab.ci === 'boolean' ? gitlab.ci : kind !== 'oracle-ebs',
      verifySeconds: Number.isFinite(gitlab.verifySeconds) && gitlab.verifySeconds > 0
        ? Math.max(MIN_VERIFY_SECONDS, Math.floor(gitlab.verifySeconds)) : base.gitlab.verifySeconds,
    },
    gates: normalizeGates(raw?.gates ?? (index === 0 ? base.executor?.gates : undefined), kind),
    prepareCommand: typeof raw?.prepareCommand === 'string' ? raw.prepareCommand.trim() : '',
    postGatesCommand: typeof raw?.postGatesCommand === 'string' ? raw.postGatesCommand.trim() : '',
    workerInstructions: strings(raw?.workerInstructions),
    protectedPaths: strings(raw?.protectedPaths),
    specs,
    // M09: planning fields only — `enabled` is what lets a new goal carry a workflowRef (M01), never written back
    // into the repository's existing config by opening a goal.
    workflow: normalizeWorkflow(raw?.workflow),
    ...raw?.method !== undefined ? { method: repoMethod.value !== undefined ? repoMethod.value : raw.method } : {},
  }
  Object.defineProperty(normalized, 'effectiveMethod', {
    value: effectiveMethod,
    enumerable: false,
    configurable: true,
  })
  Object.defineProperty(normalized, 'methodErrors', {
    value: methodErrors,
    enumerable: false,
    configurable: true,
  })
  Object.defineProperty(normalized, 'methodExplicitlyConfigured', {
    value: methodExplicitlyConfigured,
    enumerable: false,
    configurable: true,
    writable: true,
  })
  return normalized
}

/**
 * The AC-table source of truth (`specs` in live.json): `null` disables spec parsing for the repository, an object
 * points at a directory inside it. A malformed value falls back to the default path rather than failing the load —
 * the probe reports the real problem with file and line.
 */
function normalizeSpecs(value) {
  if (value === null) return null
  if (!isObject(value)) return { kind: 'ac-table', path: 'docs/specs/use-cases' }
  const isSpecV1 = value.kind === 'spec-v1'
  const defaultPath = isSpecV1 ? 'docs/specs' : 'docs/specs/use-cases'
  const rawPath = typeof value.path === 'string' && value.path.trim()
    ? value.path.trim()
    : typeof value.dir === 'string' && value.dir.trim() ? value.dir.trim() : defaultPath
  const path = rawPath
  const idPattern = typeof value.idPattern === 'string' && value.idPattern.trim() && value.idPattern.length <= 120
    ? value.idPattern.trim() : undefined
  if (isSpecV1) {
    const registry = typeof value.registry === 'string' && value.registry.trim()
      ? value.registry.trim() : 'docs/specs/registry.json'
    return { kind: 'spec-v1', path, registry, ...(idPattern ? { idPattern } : {}) }
  }
  return { kind: 'ac-table', path, ...(idPattern ? { idPattern } : {}) }
}

/**
 * Ensure `config.repos` / `config.defaultRepo` / `config.octo.chatRepos` exist. A legacy config yields one repository
 * built from the top-level fields; `defaultRepo` falls back to the first repository; chat bindings that point at an
 * unknown repository are dropped (with no repo the engine must not silently route a ticket somewhere else).
 */
export function normalizeRepos(config) {
  const raw = Array.isArray(config.repos) ? config.repos.filter(isObject) : []
  const fallbackProject = config.gitlab?.project
  const globalState = normalizeGlobalMethod(config.method)
  const globalRead = normalizeMethodOverrideRead(config.method, { scope: 'global', field: 'method' })
  const globalErrors = Array.isArray(config.methodErrors) ? config.methodErrors : globalState.errors
  const methodExplicitlyConfigured = typeof config.methodExplicitlyConfigured === 'boolean'
    ? config.methodExplicitlyConfigured
    : config.method !== undefined && config.method !== null
  const base = { ...config, method: config.method }
  Object.defineProperty(base, 'methodExplicitlyConfigured', {
    value: methodExplicitlyConfigured,
    enumerable: false,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(base, 'methodErrors', {
    value: globalErrors,
    enumerable: false,
    configurable: true,
  })
  const repos = raw.length
    ? raw.map((entry, index) => normalizeRepo(entry, base, index, fallbackProject, globalRead.value))
    : [normalizeRepo({ id: undefined, name: undefined, kind: 'web' }, base, 0, fallbackProject, globalRead.value)]
  // Duplicate ids would make routing ambiguous: keep the first occurrence.
  const seen = new Set()
  const unique = repos.filter(repo => { if (seen.has(repo.id)) return false; seen.add(repo.id); return true })
  const byId = new Map(unique.map(repo => [repo.id, repo]))
  const requestedDefault = typeof config.defaultRepo === 'string' ? config.defaultRepo : undefined
  const defaultRepo = requestedDefault && byId.has(requestedDefault) ? requestedDefault : unique[0].id
  const chatRepos = {}
  for (const [chatId, repoId] of Object.entries(isObject(config.octo?.chatRepos) ? config.octo.chatRepos : {})) {
    if (typeof repoId === 'string' && byId.has(repoId)) chatRepos[String(chatId)] = repoId
  }
  const normalized = { ...config, repos: unique, defaultRepo, octo: { ...config.octo, chatRepos } }
  Object.defineProperty(normalized, 'methodExplicitlyConfigured', {
    value: methodExplicitlyConfigured,
    enumerable: false,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(normalized, 'methodErrors', {
    value: globalErrors,
    enumerable: false,
    configurable: true,
  })
  return normalized
}

/** Every configured repository; a config object that was not normalised (tests, callers with a partial config) is
 *  treated as the legacy single-repository file so lookups never fail on a missing `repos` array. */
export function configRepos(config) {
  if (Array.isArray(config?.repos) && config.repos.length) return config.repos
  const globalRead = normalizeMethodOverrideRead(config?.method, { scope: 'global', field: 'method' })
  const base = isObject(config) ? config : {}
  if (!Array.isArray(base.methodErrors)) {
    const withErrors = { ...base }
    Object.defineProperty(withErrors, 'methodErrors', {
      value: normalizeGlobalMethod(base.method).errors,
      enumerable: false,
      configurable: true,
    })
    return [normalizeRepo({}, withErrors, 0, withErrors.gitlab?.project, globalRead.value)]
  }
  return [normalizeRepo({}, base, 0, base.gitlab?.project, globalRead.value)]
}

/** The repository a record belongs to; legacy records without `repoId` use the default repository. */
export function repoOf(config, id) {
  const repos = configRepos(config)
  return repos.find(repo => repo.id === id) ?? repos.find(repo => repo.id === config?.defaultRepo) ?? repos[0]
}

/** The repository of a ticket (persisted `ticket.repoId`, default repository otherwise). */
export function ticketRepo(config, ticket) {
  return repoOf(config, ticket?.repoId)
}

/** Token for one repository; the legacy single `gitlab.tokenFile` also backs the first repository. */
export function repoToken(loaded, repo) {
  if (!repo) return undefined
  const tokens = loaded?.tokens ?? {}
  if (tokens.repoTokens && Object.prototype.hasOwnProperty.call(tokens.repoTokens, repo.id)) return tokens.repoTokens[repo.id]
  if (configRepos(loaded?.config)[0]?.id === repo.id) return tokens.gitlab
  return undefined
}

/** Redacted repository summary used by the panel (`status.repos` and `config.repos`). */
export function repoSummary(loaded, repo) {
  const effective = isObject(repo.effectiveMethod)
    ? repo.effectiveMethod
    : resolveEffectiveMethod({
      global: normalizeMethodOverrideRead(loaded?.config?.method, { scope: 'global', field: 'method' }).value,
      repo: repo.method,
      specs: repo.specs,
    })
  const methodProfile = effective.profile === METHOD_PROFILE ? effective.profile : METHOD_PROFILE
  const methodMode = METHOD_MODES.includes(effective.mode) ? effective.mode : 'enforce'
  return {
    id: repo.id,
    name: repo.name,
    kind: repo.kind,
    enabled: repo.enabled !== false,
    repo: repo.repo,
    baseBranch: repo.baseBranch,
    targetBranch: repo.gitlab.targetBranch,
    project: repo.gitlab.project,
    baseUrl: repo.gitlab.baseUrl,
    tokenConfigured: Boolean(repoToken(loaded, repo)),
    verifyMode: repo.verifyMode,
    acceptance: repo.acceptance,
    // `bots` is the repository's candidate range; `bot` is the legacy single explicit choice still honoured by
    // dispatch. Both are exposed so the editor can show a hand-written `bot` as one selected entry.
    ...(repo.bots?.length ? { bots: [...repo.bots] } : {}),
    ...(repo.bot ? { bot: repo.bot } : {}),
    // Keep the full gate objects: the settings page edits one field at a time and must not lose command/cwd/onFail.
    gates: repo.gates.map(gate => ({ ...gate })),
    ...repo.gitlab.uatUrl ? { uatUrl: repo.gitlab.uatUrl } : {},
    ...repo.gitlab.healthUrl ? { healthUrl: repo.gitlab.healthUrl } : {},
    specs: repo.specs ?? null,
    method: { profile: methodProfile, mode: methodMode },
    // M09: the editor loads a repository from this summary — a workflow field missing here is invisible in the UI.
    workflow: repo.workflow ?? normalizeWorkflow(undefined),
  }
}

/** Derived repository fields attached to ticket payloads (never persisted). */
export function decorateTicket(config, ticket) {
  const repo = ticketRepo(config, ticket)
  if (!repo) return ticket
  return { ...ticket, repoId: repo.id, repoName: repo.name, repoKind: repo.kind,
    repoVerifyMode: repo.verifyMode, repoAcceptance: repo.acceptance }
}
