import {executionProfile} from './execution-profile.js'
/**
 * Safe writes for the handful of live.json switches the panel exposes. Repository paths, tokens and every other URL
 * stay file-only: the UI cannot point the executor at another repository or read a secret through this path. The one
 * exception is the decision-model endpoint/model — a provider retirement must not need a hand edit — and even there the
 * token is written to its tokenFile (mode 600) through saveTokenFile, never into live.json.
 */
import { chmod, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { renameDurable, writeFileDurable } from './durable.js'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { defaultLiveConfig, MAX_POLL_SECONDS, MAX_VERIFY_SECONDS, MIN_VERIFY_SECONDS } from './config.js'
import { REPAIR_LIMIT } from './repair.js'
import { normalizeRepos, normalizeGates, WORKFLOW_TEMPLATES } from './repos.js'
import { assertBranchName } from './repo.js'
import { assertJudgeEndpoint } from './judge.js'
import { serial } from '../util.js'
import { METHOD_PROFILE, METHOD_MODES, isRepoRelativePath, validateMethodOverride } from '../method/sa-method.v1.js'
import { effectiveSettingsOf, impactPreviewOf } from './config-impact.js'

/**
 * One writer for `live.json`. Two settings saves that run at the same time each read the file, merge their own key and
 * write the whole document back; without this queue the second write drops the first change (and the two temp files
 * collided on `<pid>-<ms>`, turning one of the two requests into a 500). Serializing read→snapshot→write fixes both.
 */
const configWrites = serial()

const FIELDS = {
  enabled: [null, 'enabled', 'boolean'],
  paused: [null, 'paused', 'boolean'],
  // Split switches: intake keeps the source cursor, dispatch keeps the queue and leaves running work alone.
  pausedIntake: [null, 'pausedIntake', 'boolean'],
  pausedDispatch: [null, 'pausedDispatch', 'boolean'],
  pollSeconds: [null, 'pollSeconds', 'poll-seconds'],
  'octo.allowAnyHuman': ['octo', 'allowAnyHuman', 'boolean'],
  'octo.allowSenderIds': ['octo', 'allowSenderIds', 'strings'],
  'executor.enabled': ['executor', 'enabled', 'boolean'],
  'executor.autoRun': ['executor', 'autoRun', 'boolean'],
  'executor.allowPush': ['executor', 'allowPush', 'boolean'],
  'executor.allowReply': ['executor', 'allowReply', 'boolean'],
  'executor.allowMerge': ['executor', 'allowMerge', 'boolean'],
  // Transient worker failures resume the same session when this is on; the budget caps the attempts (0..6).
  'executor.autoRetry': ['executor', 'autoRetry', 'boolean'],
  'executor.autoRetryMax': ['executor', 'autoRetryMax', 'retry-budget'],
  // Shared Host concurrency ceiling for collaboration runs and workflow node attempts (1..20, default 2).
  'executor.maxConcurrent': ['executor', 'maxConcurrent', 'max-concurrent'],
  // Worker backend selection + optional CLI path/model (contract §13). CLI execution is still sandboxed by the adapter.
  'executor.workerBackend': ['executor', 'workerBackend', 'worker-backend'],
  'executor.workerModel': ['executor', 'workerModel', 'string'],
  'executor.workerCommand': ['executor', 'workerCommand', 'string'],
  // P1 multi-backend routing: the whole workers map and routing table are one atomic patch each.
  // The default Bot: the fallback when the pick cannot run. Chosen on the Bot page, stored with the settings.
  'executor.bot': ['executor', 'bot', 'bot-id'],
  'executor.workers': ['executor', 'workers', 'workers'],
  'executor.routing': ['executor', 'routing', 'routing'],
  // The run timeout was file-only until an operator needed to raise it after a worker timeout.
  'executor.timeoutMs': ['executor', 'timeoutMs', 'timeout-ms'],
  // A silent worker is declared lost after this window; editable so an operator can shorten the hang.
  'executor.workerIdleTimeoutMs': ['executor', 'workerIdleTimeoutMs', 'worker-idle-ms'],
  // Repair budget 0..6 (default 2) for gates that opt in with onFail='auto_repair'.
  'executor.maxRepairRounds': ['executor', 'maxRepairRounds', 'repair-budget'],
  'gitlab.createMr': ['gitlab', 'createMr', 'mr-mode'],
  'gitlab.verifySeconds': ['gitlab', 'verifySeconds', 'verify-seconds'],
  // Group ↔ repository bindings (contract §12). Editable from Settings so a new intake group needs no file edit.
  'octo.watchChatIds': ['octo', 'watchChatIds', 'strings'],
  'octo.chatTitles': ['octo', 'chatTitles', 'string-map'],
  'octo.chatRepos': ['octo', 'chatRepos', 'string-map'],
  // Group confirmation loop (review prompts): who may answer and how long a prompt stays answerable.
  'review.enabled': ['review', 'enabled', 'boolean'],
  'review.scope': ['review', 'scope', 'review-scope'],
  'review.allowSenderIds': ['review', 'allowSenderIds', 'strings'],
  'review.expireHours': ['review', 'expireHours', 'hours'],
  // Group notifications (outbox.js): who may answer, which event types post, quiet hours and the pump's own knobs.
  'notify.enabled': ['notify', 'enabled', 'boolean'],
  'notify.allowSenderIds': ['notify', 'allowSenderIds', 'strings'],
  'notify.types': ['notify', 'types', 'notify-types'],
  'notify.silence': ['notify', 'silence', 'silence-window'],
  'notify.expireHours': ['notify', 'expireHours', 'hours'],
  'notify.maxPerPump': ['notify', 'maxPerPump', 'notify-batch'],
  'notify.perTicketSeconds': ['notify', 'perTicketSeconds', 'notify-gap'],
  'notify.digest.enabled': [['notify', 'digest'], 'enabled', 'boolean'],
  'notify.digest.time': [['notify', 'digest'], 'time', 'notify-time'],
  // Decision-model (evaluator) connection: a deprecated model id used to need a hand edit of live.json, so the panel
  // writes both halves here. The token has its own writer (saveTokenFile) and never enters this document.
  'eval.decision.endpoint': [['eval', 'decision'], 'endpoint', 'judge-endpoint'],
  'eval.decision.model': [['eval', 'decision'], 'model', 'judge-model'],
  // Method Pack global defaults (`live.json method`): profile/mode/protocol only; paths/checks/risk are repo-level.
  method: [null, 'method', 'global-method'],
  'method.profile': [['method'], 'profile', 'method-profile'],
  'method.mode': [['method'], 'mode', 'method-mode'],
  'method.protocol': [['method'], 'protocol', 'method-protocol'],
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const WORKER_BACKENDS = ['dsh', 'codex', 'claude']

/** One `executor.workers.<backend>` entry as the panel sends it: enabled plus an optional CLI command/model. */
/** A refused settings value is the caller's fault (400), not a host failure (500): tag it so `index.js` maps it. */
const invalid = message => Object.assign(new Error(message), { httpStatus: 400 })
const fieldInvalid = (message, field, value) => Object.assign(new Error(message), { httpStatus: 400, field, value })
const methodInvalid = error => fieldInvalid(`${error.field}：${error.message}`, error.field, error.value)
function methodOrThrow(value, options) {
  const result = /** @type {{ ok: boolean, value?: any, errors?: Array<{ field: string, value: unknown, message: string }> }} */ (
    validateMethodOverride(value, options)
  )
  if (!result.ok) {
    const errors = result.errors ?? []
    throw Object.assign(methodInvalid(errors[0]), { errors })
  }
  return result.value
}

/**
 * Apply a repository `method` patch: objects merge recursively, arrays/scalars replace, and an explicit `null`
 * removes that key (including nested keys such as `paths.registry` or `checks.spec`) so the settings editor can
 * delete fields without a shallow merge restoring them from the previous config.
 */
function mergeMethodPatch(previous, patch) {
  if (!isObject(patch)) return patch
  const merged = isObject(previous) ? { ...previous } : {}
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) { delete merged[key]; continue }
    merged[key] = isObject(value) && isObject(merged[key]) ? mergeMethodPatch(merged[key], value) : value
  }
  return merged
}

function validateWorkerEntry(key, backend, value) {
  if (!isObject(value)) throw invalid(`${key}.${backend} 必须是对象`)
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw invalid(`${key}.${backend}.enabled 必须是布尔值`)
  for (const field of ['command', 'model']) {
    if (value[field] !== undefined && (typeof value[field] !== 'string' || /[\r\n]/.test(value[field]))) {
      throw invalid(`${key}.${backend}.${field} 必须是单行字符串`)
    }
  }
}

/** The routing table: the default backend and the fallback order. */
function validateRouting(key, value) {
  if (!isObject(value)) throw invalid(`${key} 必须是对象`)
  if (value.defaultBackend !== undefined && !WORKER_BACKENDS.includes(value.defaultBackend)) {
    throw invalid(`${key}.defaultBackend 只能是 dsh / codex / claude`)
  }
  if (value.fallback !== undefined && !(Array.isArray(value.fallback) && value.fallback.every(backend => WORKER_BACKENDS.includes(backend)))) {
    throw invalid(`${key}.fallback 必须是后端数组`)
  }
}

function validate(key, value, kind) {
  if (kind === 'global-method') {
    const normalized = methodOrThrow(value, { scope: 'global', field: 'method' })
    return { profile: METHOD_PROFILE, mode: 'enforce', ...normalized }
  }
  if (kind === 'method-profile' || kind === 'method-mode' || kind === 'method-protocol') {
    const field = kind === 'method-profile' ? 'profile' : kind === 'method-mode' ? 'mode' : 'protocol'
    const normalized = methodOrThrow({ [field]: value }, { scope: 'global', field: 'method' })
    return normalized[field]
  }
  if (kind === 'boolean' && typeof value !== 'boolean') throw invalid(`${key} 必须是布尔值`)
  if (kind === 'number' && (!Number.isFinite(value) || value < 2)) throw invalid(`${key} 必须是不小于 2 的数字`)
  // An unbounded seconds value overflows setTimeout (fires almost immediately), so both timers have a ceiling.
  if (kind === 'poll-seconds' && (!Number.isFinite(value) || value < 2 || value > MAX_POLL_SECONDS)) {
    throw invalid(`${key} 必须是 2–${MAX_POLL_SECONDS} 之间的数字`)
  }
  if (kind === 'verify-seconds' && (!Number.isFinite(value) || value < MIN_VERIFY_SECONDS || value > MAX_VERIFY_SECONDS)) {
    throw invalid(`${key} 必须是 ${MIN_VERIFY_SECONDS}–${MAX_VERIFY_SECONDS} 之间的数字`)
  }
  if (kind === 'strings' && !(Array.isArray(value) && value.every(item => typeof item === 'string' && item))) {
    throw invalid(`${key} 必须是非空字符串数组`)
  }
  if (kind === 'mr-mode' && value !== 'api' && value !== 'push') throw invalid(`${key} 只能是 api 或 push`)
  // A Bot id, never free text: the panel picks an existing Bot, and a typo must fail here rather than become a silent
  // "no bot found" fallback at dispatch time.
  if (kind === 'bot-id' && (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{1,31}$/.test(value))) {
    throw invalid(`${key} 必须是 Bot id（小写字母、数字与连字符）`)
  }
  if (kind === 'worker-backend' && !['dsh', 'codex', 'claude'].includes(value)) {
    throw invalid(`${key} 只能是 dsh / codex / claude`)
  }
  if (kind === 'workers') {
    if (!isObject(value) || !Object.keys(value).length) throw invalid(`${key} 必须是非空对象`)
    for (const [backend, entry] of Object.entries(value)) {
      if (!WORKER_BACKENDS.includes(backend)) throw invalid(`${key} 只能包含 dsh / codex / claude`)
      validateWorkerEntry(key, backend, entry)
    }
  }
  if (kind === 'routing') validateRouting(key, value)
  if (kind === 'timeout-ms' && (!Number.isInteger(value) || value < 60_000 || value > 86_400_000)) {
    throw invalid(`${key} 必须是 60000–86400000 之间的整数毫秒`)
  }
  if (kind === 'worker-idle-ms' && (!Number.isInteger(value) || value < 60_000 || value > 3_600_000)) {
    throw invalid(`${key} 必须是 60000–3600000 之间的整数毫秒`)
  }
  if (kind === 'repair-budget' && (!Number.isInteger(value) || value < 0 || value > REPAIR_LIMIT)) {
    throw invalid(`${key} 必须是 0–${REPAIR_LIMIT} 之间的整数`)
  }
  if (kind === 'retry-budget' && (!Number.isInteger(value) || value < 0 || value > 6)) {
    throw invalid(`${key} 必须是 0–6 之间的整数`)
  }
  if (kind === 'max-concurrent' && (!Number.isInteger(value) || value < 1 || value > 20)) {
    throw invalid(`${key} 必须是 1–20 之间的整数`)
  }
  if (kind === 'node-roles' || kind === 'stage-roles') {
    const field = kind === 'node-roles' ? 'nodeRoles' : 'stageRoles'
    if (!isObject(value)) throw invalid(`${key} 必须是对象`)
    for (const [node, role] of Object.entries(value)) {
      if (typeof role !== 'string' || !/^(?:R-\d+|[a-z0-9][a-z0-9-]{1,63})$/.test(role)) {
        throw invalid(`workflow.${field}.${node} 必须是合法岗位 id`)
      }
    }
  }
  if (kind === 'review-scope' && value !== 'all' && value !== 'uncertain') {
    throw invalid(`${key} 只能是 all 或 uncertain`)
  }
  if (kind === 'hours' && (!Number.isFinite(value) || !Number.isInteger(value) || value < 1 || value > 168)) {
    throw invalid(`${key} 必须是 1–168 之间的整数`)
  }
  // The decision-model connection is validated at save time with the judge's own rule, so a bad endpoint is a save
  // error the operator sees instead of a silent shadow failure on the next poll.
  if (kind === 'judge-endpoint') {
    if (typeof value !== 'string' || !value.trim()) throw invalid(`${key} 必须是非空字符串`)
    try { assertJudgeEndpoint(value.trim()) } catch (error) { throw invalid(error.message) }
  }
  if (kind === 'judge-model' && (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value))) {
    throw invalid(`${key} 必须是非空单行字符串`)
  }
  // Group notifications: a boolean map (unknown types are rejected by the caller's allow-list), a {from,to} window of
  // `HH:MM` (both empty = no quiet hours), and the two numeric limits.
  if (kind === 'notify-types') {
    if (!isObject(value)) throw invalid(`${key} 必须是对象`)
    const known = ['review', 'intake', 'failure', 'gate', 'question', 'accept', 'merge', 'publish', 'delivered', 'merged',
      'closed', 'started', 'system']
    for (const [type, enabled] of Object.entries(value)) {
      if (!known.includes(type)) throw invalid(`${key} 含未知事件类型：${type}`)
      if (typeof enabled !== 'boolean') throw invalid(`${key}.${type} 必须是布尔值`)
    }
  }
  if (kind === 'silence-window') {
    if (!isObject(value)) throw invalid(`${key} 必须是 {from,to} 对象`)
    const clock = /^([01]\d|2[0-3]):[0-5]\d$/
    for (const field of ['from', 'to']) {
      const text = value[field]
      if (text === undefined || text === '') continue
      if (typeof text !== 'string' || !clock.test(text)) throw invalid(`${key}.${field} 必须是 HH:MM（或留空）`)
    }
  }
  if (kind === 'notify-time' && (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value))) {
    throw invalid(`${key} 必须是 HH:MM 时间`)
  }
  if (kind === 'notify-batch' && (!Number.isInteger(value) || value < 1 || value > 10)) {
    throw invalid(`${key} 必须是 1–10 之间的整数`)
  }
  if (kind === 'notify-gap' && (!Number.isInteger(value) || value < 0 || value > 3600)) {
    throw invalid(`${key} 必须是 0–3600 之间的整数秒`)
  }
  if (kind === 'string' && (typeof value !== 'string' || /[\r\n]/.test(value))) {
    throw invalid(`${key} 必须是单行字符串`)
  }
  if (kind === 'string-map') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${key} 必须是对象`)
    for (const [mapKey, mapValue] of Object.entries(value)) {
      if (!mapKey.trim() || typeof mapValue !== 'string' || !mapValue.trim()) {
        throw invalid(`${key} 必须是从非空字符串到非空字符串的映射`)
      }
    }
  }
}

/** Resolve a settings patch key: static FIELDS plus per-repository workflow keys (assistance / roles). */
function resolveSettingKey(key) {
  if (FIELDS[key]) return { entry: FIELDS[key], repoId: null }
  const match = /^repos\.(.+)\.workflow\.(execution\.assistance\.mode|nodeRoles|stageRoles)$/.exec(key)
  if (!match) return null
  const [, repoId, field] = match
  const kind = field === 'execution.assistance.mode' ? 'assistance-mode' : field === 'nodeRoles' ? 'node-roles' : 'stage-roles'
  return { entry: [['repos', repoId, 'workflow'], field, kind], repoId }
}

/**
 * Merge an allow-listed patch into `<stateDir>/live.json`, write it atomically with mode 600 and return the result.
 * Unknown keys are rejected rather than silently ignored, so a UI typo never looks like a successful save.
 */
export async function updateLiveConfig(stateDir, patch, { context = {} } = {}) {
  return configWrites(async () => {
    if (!isObject(patch)) throw invalid('设置补丁必须是对象')
    const keys = Object.keys(patch)
    if (!keys.length) throw invalid('设置补丁不能为空')
    const resolved = new Map()
    for (const key of keys) {
      const item = resolveSettingKey(key)
      if (!item) throw invalid(`不支持的设置项：${key}`)
      resolved.set(key, item)
    }
    const file = join(stateDir, 'live.json')
    const raw = await readLiveJsonForWrite(file)
    const before = structuredClone(raw)
    const applied = []
    for (const key of keys) {
      const { entry: [section, field, kind], repoId } = resolved.get(key)
      const validated = validate(key, patch[key], kind)
      const value = validated === undefined ? patch[key] : validated
      if (repoId) {
        const repo = (Array.isArray(raw.repos) ? raw.repos : []).find(item => isObject(item) && item.id === repoId)
        if (!repo) throw invalid(`未知仓库：${repoId}`)
        if (!isObject(repo.workflow)) repo.workflow = {}
        const workflow = repo.workflow
        if (field === 'execution.assistance.mode') {
          const execution=workflow.execution??{}
          workflow.execution=executionProfile({...execution,assistance:{roles:[],...execution.assistance,mode:value}})
        } else {
          workflow[field] = value
        }
        applied.push(key)
        continue
      }
      // `section` is null (top level), a name, or a path for the nested eval.decision fields.
      if (section === null) {
        raw[field] = value
      } else {
        const path = Array.isArray(section) ? section : [section]
        let target = raw
        for (const part of path) {
          if (!isObject(target[part])) target[part] = {}
          target = target[part]
        }
        // A stray space would be written into live.json and then fail the judge's own endpoint/model check.
        target[field] = kind === 'judge-endpoint' || kind === 'judge-model' ? value.trim() : value
      }
      applied.push(key)
    }
    const effective = effectiveSettingsOf(raw)
    const preview = impactPreviewOf(before, raw, context)
    const snapshot = await snapshotLiveConfig(stateDir, `settings: ${keys.join(', ')}`, {
      kind: 'settings', after: raw, effective, preview,
    })
    await mkdir(stateDir, { recursive: true, mode: 0o700 })
    // The suffix keeps two saves in the same millisecond on distinct temp files even across processes.
    const tmp = join(stateDir, `.live-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.json`)
    try {
      await writeFileDurable(tmp, `${JSON.stringify(raw, undefined, 2)}\n`, { mode: 0o600 })
      await chmod(tmp, 0o600)
      await renameDurable(tmp, file)
    } catch (error) {
      if (snapshot?.id) await rm(join(stateDir, 'live-history', snapshot.id), { force: true }).catch(() => {})
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
    return { applied, raw, effective, preview }
  })
}

/**
 * Store one token in the file the configuration already names (mode 600, atomic replace). An empty token removes the
 * file (disconnect). The path comes from configuration, never from the request, so this can only ever write to a file
 * the operator declared.
 */
export async function saveTokenFile(file, token) {
  if (typeof file !== 'string' || !file.trim()) throw new Error('tokenFile is not configured')
  const target = resolve(file.trim())
  const value = typeof token === 'string' ? token.trim() : ''
  if (!value) {
    await rm(target, { force: true })
    return { configured: false }
  }
  if (/\s/.test(value)) throw new Error('token must not contain whitespace')
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const tmp = tmpPath(target)
  await writeFileDurable(tmp, `${value}\n`, { mode: 0o600 })
  await chmod(tmp, 0o600)
  await renameDurable(tmp, target)
  return { configured: true }
}

/** Store one repository's GitLab token in the file its live.json entry names. */
export async function saveRepoToken(repo, token) {
  const file = repo?.gitlab?.tokenFile
  if (typeof file !== 'string' || !file.trim()) throw new Error(`repository ${repo?.id ?? ''} has no tokenFile configured`)
  return saveTokenFile(file, token)
}

/** Store the Octo bot token in the file the live config names (the same token file octo.js reads). */
export async function saveOctoToken(config, token) {
  const file = config?.octo?.tokenFile
  if (typeof file !== 'string' || !file.trim()) throw new Error('octo.tokenFile is not configured')
  return saveTokenFile(file, token)
}


/**
 * Temp path for one atomic replace. The random suffix keeps two writers in the same process and the same millisecond
 * (two tabs, a settings save racing a repository add) on distinct files instead of sharing one half-written tmp.
 */
function tmpPath(file) {
  return `${file}.${process.pid}.${Date.now()}-${randomBytes(6).toString('hex')}.tmp`
}

/** Write one live.json document atomically with mode 600. */
async function writeLiveJson(file, value) {
  const tmp = tmpPath(file)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await writeFileDurable(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  await chmod(tmp, 0o600)
  await renameDurable(tmp, file)
}

/**
 * Read live.json before a write. A missing file starts from `{}`, but an unreadable or corrupt one must never be
 * silently replaced by the incoming patch: that would discard every other setting the operator had configured.
 */
async function readLiveJsonForWrite(file) {
  let raw
  try {
    raw = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    throw new Error(`live.json 无法读取或不是合法 JSON（${file}）：${error instanceof Error ? error.message : String(error)}；请先修复或移走该文件再保存`)
  }
  // A syntactically valid but non-object document (array, string, null) would lose every setting if replaced by the
  // incoming patch: refuse it exactly like unparseable JSON.
  if (!isObject(raw)) throw new Error(`live.json 顶层不是对象（${file}）；请先修复或移走该文件再保存`)
  return raw
}

const REPO_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
const asText = (value, label) => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 不能为空`)
  return value.trim()
}
const asUrl = (value, label, required = false) => {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text && !required) return undefined
  if (!/^https?:\/\/[^\s]+$/i.test(text)) throw new Error(`${label} 必须是 http(s) 地址`)
  return text
}
const BOT_ID = /^[a-z0-9-]{2,32}$/
/** Validate a repository's multi-Bot selection. An empty list means "no restriction"; ids are de-duplicated. */
const asBotIdList = value => {
  if (!Array.isArray(value)) throw new Error('仓库 Bot 列表必须是数组')
  const ids = []
  for (const item of value) {
    if (typeof item !== 'string') throw new Error('仓库 Bot id 必须是字符串')
    const id = item.trim().toLowerCase()
    if (!BOT_ID.test(id)) throw new Error(`Bot id 不合法：${item}`)
    if (!ids.includes(id)) ids.push(id)
  }
  return ids
}

/**
 * Add one repository definition to live.json. Repository fields are file-only by design, so this is the one place the
 * host extends that block; token values still go through saveRepoToken. Existing repositories are kept and normalised,
 * so a legacy single-repository file becomes a real `repos` array the first time a second repo is added.
 */
/**
 * `specs`: `null` disables spec parsing, an object names the directory (relative to the repository) and an optional id
 * pattern. `kind` selects `ac-table` (legacy, the default) or `spec-v1` (a registry-backed SPEC repository, which also
 * names the registry file). Nothing else is accepted — a path escaping the repository would read a stranger's markdown.
 */
function specsOrThrow(input) {
  if (input?.specs === undefined) return undefined
  const value = input.specs
  if (value === null) return null
  if (!isObject(value)) throw new Error('specs 必须是对象或 null')
  const kind = value.kind === undefined ? 'ac-table' : value.kind
  if (kind !== 'ac-table' && kind !== 'spec-v1') throw new Error('specs.kind 只能是 ac-table 或 spec-v1')
  const defaultPath = kind === 'spec-v1' ? 'docs/specs' : 'docs/specs/use-cases'
  if (value.path !== undefined && value.dir !== undefined) {
    const pathText = String(value.path ?? '').trim()
    const dirText = String(value.dir ?? '').trim()
    if (pathText !== dirText) {
      throw fieldInvalid(`specs.path 与 specs.dir 不能同时指定不同目录（${pathText} / ${dirText}）`, 'specs.dir', value.dir)
    }
  }
  const pathKey = value.path !== undefined ? 'path' : value.dir !== undefined ? 'dir' : 'path'
  const pathInput = value.path !== undefined ? value.path : value.dir
  const path = pathInput === undefined ? defaultPath : String(pathInput ?? '').trim()
  if (!path) throw fieldInvalid('specs.path 不能为空', `specs.${pathKey}`, pathInput)
  if (!isRepoRelativePath(path)) {
    throw fieldInvalid('specs.path 只能是仓库内的相对路径（不能是绝对路径或包含 ..）', `specs.${pathKey}`, pathInput)
  }
  const idPattern = value.idPattern === undefined ? undefined : value.idPattern
  if (idPattern !== undefined && (typeof idPattern !== 'string' || !idPattern.trim() || idPattern.length > 120)) {
    throw new Error('specs.idPattern 必须是 1 到 120 个字符的字符串')
  }
  let registry
  if (kind === 'spec-v1') {
    registry = value.registry === undefined ? 'docs/specs/registry.json' : String(value.registry ?? '').trim()
    if (!registry) throw fieldInvalid('specs.registry 不能为空', 'specs.registry', value.registry)
    if (!isRepoRelativePath(registry)) {
      throw fieldInvalid('specs.registry 只能是仓库内的相对路径（不能是绝对路径或包含 ..）', 'specs.registry', value.registry)
    }
  }
  return {
    kind,
    path,
    ...(registry !== undefined ? { registry } : {}),
    ...(idPattern !== undefined ? { idPattern: idPattern.trim() } : {}),
  }
}

/**
 * Save-time check for `repo.workflow` (M09). The read path normalises leniently, but a save must reject a template or
 * a flag the engine cannot honour instead of writing it into live.json and calling the goal disabled forever.
 */
function workflowOrThrow(input) {
  if (input?.workflow === undefined) return undefined
  const value = isObject(input.workflow) ? {...input.workflow} : input.workflow
  if (value === null) return null
  if (!isObject(value)) throw new Error('workflow 必须是对象或 null')
  if(value.nodeBots || value.stageBots) throw Error('请使用 workflow.execution 和岗位绑定')
  if(value.enabled || value.execution) value.execution=executionProfile(value.execution??{})
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw new Error('workflow.enabled 必须是布尔值')
  if (value.template !== undefined && !WORKFLOW_TEMPLATES.includes(value.template)) {
    throw new Error(`workflow.template 只能是 ${WORKFLOW_TEMPLATES.join(' / ')}`)
  }
  // 协同只配置组队后的策略。是否允许组队由 execution.assistance.mode 决定。
  if (value.coordination !== undefined) {
    if (!isObject(value.coordination)) throw new Error('workflow.coordination 必须是对象')
    if (value.coordination.enabled !== undefined) {
      throw new Error('请使用 execution.assistance.mode')
    }
    if (value.coordination.observationThreshold !== undefined) {
      const threshold = value.coordination.observationThreshold
      if (!Number.isInteger(threshold) || threshold < 1) {
        throw new Error('workflow.coordination.observationThreshold 必须是正整数')
      }
    }
    if (value.coordination.policy !== undefined) {
      if (!isObject(value.coordination.policy)) throw new Error('workflow.coordination.policy 必须是对象')
      for (const key of ['autoStart', 'autoRun', 'autoDispatch', 'autoAcceptConclusion', 'autoWake']) {
        if (value.coordination.policy[key] !== undefined && typeof value.coordination.policy[key] !== 'boolean') {
          throw new Error(`workflow.coordination.policy.${key} 必须是布尔值`)
        }
      }
      if (value.coordination.policy.autoAdopt !== undefined) {
        const adopt = value.coordination.policy.autoAdopt
        if (!Array.isArray(adopt) || adopt.some(item => item !== 'ordinary' && item !== 'initial')) {
          throw new Error('workflow.coordination.policy.autoAdopt 只能是 ordinary / initial 数组')
        }
      }
    }
  }
  for (const key of ['nodeRoles', 'stageRoles']) {
    if (value[key] === undefined) continue
    if (!isObject(value[key])) throw new Error(`workflow.${key} 必须是对象`)
    for (const [node, role] of Object.entries(value[key])) {
      if (typeof role !== 'string' || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(role)) {
        throw new Error(`workflow.${key}.${node} 必须是合法岗位 id`)
      }
    }
  }
  // M02/N03：部署后全范围验证命令。保存时只做形状校验；每条命令必须声明 AC，运行时会要求结构化 acResults。
  if (value.fullVerify !== undefined) {
    if (!Array.isArray(value.fullVerify)) throw new Error('workflow.fullVerify 必须是数组')
    for (const [index, entry] of value.fullVerify.entries()) {
      if (!isObject(entry)) throw new Error(`workflow.fullVerify[${index}] 必须是对象`)
      if (typeof entry.command !== 'string' || !entry.command.trim()) {
        throw new Error(`workflow.fullVerify[${index}] 缺少命令`)
      }
      if (/[\r\n]/.test(entry.command)) throw new Error(`workflow.fullVerify[${index}] 的命令必须是单行`)
      if (!Array.isArray(entry.acIds) || !entry.acIds.length
        || entry.acIds.some(id => typeof id !== 'string' || !id.trim())) {
        throw new Error(`workflow.fullVerify[${index}] 的 acIds 必须是非空 AC 列表`)
      }
    }
  }
  return value
}

/**
 * Validate the combined repo.specs / repo.method relationship (AC-METHOD-CONFIG invariants): `ac-table` repositories
 * may not declare `method.paths.registry`, and specs dir/registry explicitly supplied in the same request cannot
 * disagree with an explicit method.paths override. Persisted normalized specs are not a request conflict. Called
 * before both add and update write anything.
 */
function validateRepoMethodSpecs(repoId, candidate, {
  explicitPath = false, explicitRegistry = false,
  explicitMethodPath = false, explicitMethodRegistry = false,
} = {}) {
  const method = candidate.method
  if (method === undefined) return
  const field = `repos.${repoId}.method`
  const paths = isObject(method.paths) ? method.paths : {}
  const specs = candidate.specs
  const kind = specs === null ? 'ac-table' : specs?.kind === 'spec-v1' ? 'spec-v1' : 'ac-table'
  if (kind !== 'spec-v1' && paths.registry !== undefined) {
    throw fieldInvalid(
      `${field}.paths.registry：ac-table 仓库不支持 method.paths.registry（当前值：${JSON.stringify(paths.registry)}）`,
      `${field}.paths.registry`,
      paths.registry,
    )
  }
  if (explicitPath && explicitMethodPath && isObject(specs) && paths.specs !== undefined
    && specs.path !== paths.specs) {
    throw fieldInvalid(
      `${field}.paths.specs：specs.path 与 method.paths.specs 不能同时指向不同目录（${specs.path} / ${paths.specs}）`,
      `${field}.paths.specs`,
      paths.specs,
    )
  }
  if (kind === 'spec-v1' && explicitRegistry && explicitMethodRegistry && isObject(specs)
    && paths.registry !== undefined
    && specs.registry !== paths.registry) {
    throw fieldInvalid(
      `${field}.paths.registry：specs.registry 与 method.paths.registry 不能同时指向不同文件（${specs.registry} / ${paths.registry}）`,
      `${field}.paths.registry`,
      paths.registry,
    )
  }
}

export async function addRepoDefinition(stateDir, input, { makeDefault = false } = {}) {
  // Every live.json writer takes the same queue: without it a concurrent settings save could read the file before
  // this add and write its own snapshot back, silently dropping the new repository.
  return configWrites(async () => addRepoDefinitionInner(stateDir, input, { makeDefault }))
}

/** @param {string} stateDir @param {any} input @param {{makeDefault?: boolean}} opts */
async function addRepoDefinitionInner(stateDir, input, { makeDefault = false }) {
  const file = join(stateDir, 'live.json')
  const raw = await readLiveJsonForWrite(file)
  const defaults = defaultLiveConfig(stateDir)
  const merged = {
    ...defaults,
    ...raw,
    octo: { ...defaults.octo, ...(raw.octo ?? {}) },
    gitlab: { ...defaults.gitlab, ...(raw.gitlab ?? {}) },
    executor: { ...defaults.executor, ...(raw.executor ?? {}) },
    repos: Array.isArray(raw.repos) ? raw.repos : [],
  }
  const current = normalizeRepos(merged)
  const id = asText(input?.id, '仓库 id')
  if (!REPO_ID.test(id)) throw new Error('仓库 id 只能使用小写字母、数字、点、下划线或短横线')
  if (current.repos.some(repo => repo.id === id)) throw new Error(`仓库 ${id} 已存在`)
  const kind = input?.kind === 'external' ? 'external' : 'web'
  if (input?.kind !== undefined && !['web', 'external'].includes(input.kind)) throw new Error('仓库 kind 只能是 web 或 external')
  const localPath = resolve(asText(input?.repo, '本地路径'))
  const samePath = current.repos.find(repo => resolve(repo.repo) === localPath)
  if (samePath) throw new Error(`本地路径已绑定仓库 ${samePath.id}`)
  if (!existsSync(localPath) || !statSync(localPath).isDirectory()) throw new Error(`本地路径不存在或不是目录：${localPath}`)
  const baseUrl = asUrl(input?.gitlab?.baseUrl, 'GitLab 地址', true)
  const project = asText(input?.gitlab?.project, 'GitLab 项目')
  const targetBranch = branchNameOrThrow(asText(input?.gitlab?.targetBranch, '目标分支'), '目标分支')
  const baseBranch = branchNameOrThrow(asText(input?.baseBranch ?? merged.baseBranch, '基础分支'), '基础分支')
  const verifyMode = input?.verifyMode === 'manual' ? 'manual' : kind === 'external' ? 'manual' : 'web-uat'
  const acceptance = input?.acceptance === 'merged' || verifyMode === 'manual' ? 'merged' : 'deployed'
  const uatUrl = asUrl(input?.gitlab?.uatUrl, 'UAT 地址')
  const healthUrl = asUrl(input?.gitlab?.healthUrl, '健康检查地址')
  const bots = input?.bots === undefined ? [] : asBotIdList(input.bots)
  const specs = specsOrThrow(input)
  const workflow = workflowOrThrow(input)
  const method = input?.method === undefined || input.method === null
    ? undefined
    : methodOrThrow(input.method, { scope: 'repo', field: `repos.${id}.method` })
  const candidate = {
    id,
    name: typeof input?.name === 'string' && input.name.trim() ? input.name.trim() : id,
    kind,
    repo: localPath,
    baseBranch,
    featurePrefix: typeof input?.featurePrefix === 'string' && input.featurePrefix.trim() ? input.featurePrefix.trim() : 'feature/',
    verifyMode,
    acceptance,
    ...(bots.length ? { bots } : {}),
    gitlab: {
      baseUrl,
      project,
      targetBranch,
      createMr: input?.gitlab?.createMr === 'push' ? 'push' : 'api',
      tokenFile: join(stateDir, `gitlab-${id}.token`),
      ...(uatUrl ? { uatUrl } : {}),
      ...(healthUrl ? { healthUrl } : {}),
    },
    ...(specs !== undefined ? { specs } : {}),
    ...(method !== undefined ? { method } : {}),
    ...(workflow !== undefined ? { workflow } : {}),
  }
  validateRepoMethodSpecs(id, candidate, {
    explicitPath: isObject(input?.specs) && (input.specs.path !== undefined || input.specs.dir !== undefined),
    explicitRegistry: isObject(input?.specs) && input.specs.registry !== undefined,
    explicitMethodPath: isObject(input?.method?.paths)
      && (input.method.paths.specs !== undefined || input.method.paths.dir !== undefined),
    explicitMethodRegistry: isObject(input?.method?.paths) && input.method.paths.registry !== undefined,
  })
  const next = normalizeRepos({ ...merged, repos: [...current.repos, candidate],
    defaultRepo: makeDefault ? id : current.defaultRepo })
  const saved = next.repos.find(repo => repo.id === id)
  if (!saved) throw new Error('仓库定义校验失败')
  raw.repos = next.repos
  raw.defaultRepo = next.defaultRepo
  await snapshotLiveConfig(stateDir, `add repository ${id}`)
  await writeLiveJson(file, raw)
  return { repo: saved, defaultRepo: next.defaultRepo }
}


/**
 * Validate an edited gate list before it is saved. Unlike the read path (which must keep old files readable), a save
 * never silently falls back to the default gates: an empty/invalid list, a duplicate name, a bad timeout or a path
 * escaping the repository is an error the panel shows the operator.
 */
function validateGateList(gates, repoPath) {
  if (!Array.isArray(gates) || !gates.length) throw new Error('闸门列表不能为空')
  const seen = new Set()
  const root = repoPath ? resolve(repoPath) : undefined
  for (const gate of gates) {
    if (!gate || typeof gate !== 'object' || Array.isArray(gate)) throw new Error('闸门必须是对象')
    const name = typeof gate.name === 'string' ? gate.name.trim() : ''
    if (!name) throw new Error('闸门名称不能为空')
    if (seen.has(name)) throw new Error(`闸门名称重复：${name}`)
    seen.add(name)
    if (typeof gate.command !== 'string' || !gate.command.trim()) throw new Error(`闸门 ${name} 缺少命令`)
    if (/[\r\n]/.test(gate.command)) throw new Error(`闸门 ${name} 的命令必须是单行`)
    if (gate.onFail !== undefined && !['manual', 'auto_repair'].includes(gate.onFail)) {
      throw new Error(`闸门 ${name} 的失败策略只能是 manual 或 auto_repair`)
    }
    if (gate.timeoutMs !== undefined && (!Number.isFinite(gate.timeoutMs) || gate.timeoutMs <= 0)) {
      throw new Error(`闸门 ${name} 的超时必须是正数毫秒`)
    }
    // M02/N03：声明 acIds 的闸门必须能为这些 AC 输出结构化断言；空列表是配置错误，不能静默当作没有映射。
    if (gate.acIds !== undefined) {
      if (!Array.isArray(gate.acIds) || !gate.acIds.length) throw new Error(`闸门 ${name} 的 acIds 必须是非空数组`)
      for (const acId of gate.acIds) {
        if (typeof acId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(acId.trim())) {
          throw new Error(`闸门 ${name} 的 AC id 不合法：${String(acId)}`)
        }
      }
    }
    if (gate.cwd !== undefined) {
      if (typeof gate.cwd !== 'string' || !gate.cwd.trim()) throw new Error(`闸门 ${name} 的目录不能为空`)
      const cwd = gate.cwd.trim()
      if (cwd.startsWith('/') || /^[A-Za-z]:[\\/]/.test(cwd)) throw new Error(`闸门 ${name} 的目录必须是相对路径`)
      if (root) {
        const target = resolve(root, cwd)
        if (target !== root && !target.startsWith(`${root}${sep}`)) {
          throw new Error(`闸门 ${name} 的目录越出了仓库范围`)
        }
        // Lexical resolution alone lets `cwd: 'link'` out through a symlink; resolve both sides when they exist.
        if (target !== root) {
          let realRoot
          let realTarget
          try { realRoot = realpathSync(root) } catch { /* root may not exist yet in tests */ }
          try { realTarget = realpathSync(target) } catch { /* a missing gate dir fails at execution, not at save */ }
          if (realRoot && realTarget && realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) {
            throw new Error(`闸门 ${name} 的目录越出了仓库范围`)
          }
        }
      }
    }
  }
  return gates
}

/**
 * Edit one existing repository definition by id (AC-10): the id and all history stay, `enabled:false` only stops new
 * intake/dispatch. Editable fields are deliberately narrow — the local path, project, target branch and gate list.
 * Returns the normalised saved repo and the new default repository id.
 */
/** Save-time branch-name check: the same rule the executor enforces before `git fetch` (see repo.js). */
function branchNameOrThrow(value, label) {
  try {
    return assertBranchName(value, label)
  } catch {
    throw new Error(`${label}不合法：${value}（不能以 - 开头，不能含空格或 ..）`)
  }
}

export async function updateRepoDefinition(stateDir, repoId, input = {}, { context = {} } = {}) {
  return configWrites(() => updateRepoDefinitionInner(stateDir, repoId, input, { context }))
}

/** @param {string} stateDir @param {string} repoId @param {any} input */
async function updateRepoDefinitionInner(stateDir, repoId, input = {}, { context = {} } = {}) {
  if (!REPO_ID.test(String(repoId ?? ''))) throw new Error('仓库 id 不合法')
  if (!isObject(input)) throw new Error('仓库修改必须是一个对象')
  const file = join(stateDir, 'live.json')
  const raw = await readLiveJsonForWrite(file)
  const before = structuredClone(raw)
  const defaults = defaultLiveConfig(stateDir)
  const merged = {
    ...defaults, ...raw,
    octo: { ...defaults.octo, ...(raw.octo ?? {}) },
    gitlab: { ...defaults.gitlab, ...(raw.gitlab ?? {}) },
    executor: { ...defaults.executor, ...(raw.executor ?? {}) },
    repos: Array.isArray(raw.repos) ? raw.repos : [],
  }
  const current = normalizeRepos(merged)
  const existing = current.repos.find(repo => repo.id === repoId)
  if (!existing) throw new Error(`未知仓库：${repoId}`)
  const candidate = { ...existing }
  if (input.name !== undefined) {
    if (typeof input.name !== 'string' || !input.name.trim()) throw new Error('仓库名称不能为空')
    candidate.name = input.name.trim().slice(0, 80)
  }
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new Error('enabled 必须是布尔值')
    candidate.enabled = input.enabled
  }
  if (input.repo !== undefined) {
    if (typeof input.repo !== 'string' || !input.repo.trim()) throw new Error('本地路径不能为空')
    const localPath = resolve(input.repo.trim())
    if (!existsSync(localPath) || !statSync(localPath).isDirectory()) throw new Error(`本地路径不存在或不是目录：${localPath}`)
    candidate.repo = localPath
  }
  if (input.baseBranch !== undefined) {
    if (typeof input.baseBranch !== 'string' || !input.baseBranch.trim()) throw new Error('基础分支不能为空')
    // The value goes straight into `git fetch origin <baseBranch>`: an option-shaped name ran an arbitrary command.
    candidate.baseBranch = branchNameOrThrow(input.baseBranch.trim(), '基础分支')
  }
  if (input.verifyMode !== undefined) {
    if (!['manual', 'web-uat'].includes(input.verifyMode)) throw new Error('verifyMode 只能是 manual 或 web-uat')
    candidate.verifyMode = input.verifyMode
  }
  if (input.acceptance !== undefined) {
    if (!['merged', 'deployed'].includes(input.acceptance)) throw new Error('acceptance 只能是 merged 或 deployed')
    candidate.acceptance = input.acceptance
  }
  if (input.bots !== undefined) {
    const bots = asBotIdList(input.bots)
    // The editor now owns the selection: a saved set replaces the legacy single explicit `bot`, so a repo edited
    // from one Bot to several cannot keep an old explicit id that would still win the dispatch.
    delete candidate.bot
    if (bots.length) candidate.bots = bots
    else delete candidate.bots
  }
  if (input.gates !== undefined) {
    validateGateList(input.gates, candidate.repo)
    candidate.gates = normalizeGates(input.gates, candidate.kind)
  }
  if (input.prepareCommand !== undefined) {
    if (typeof input.prepareCommand !== 'string' || /[\r\n]/.test(input.prepareCommand)) throw new Error('prepareCommand 必须是单行字符串')
    candidate.prepareCommand = input.prepareCommand.trim()
  }
  if (input.postGatesCommand !== undefined) {
    if (typeof input.postGatesCommand !== 'string' || /[\r\n]/.test(input.postGatesCommand)) throw new Error('postGatesCommand 必须是单行字符串')
    candidate.postGatesCommand = input.postGatesCommand.trim()
  }
  if (input.gitlab !== undefined) {
    if (!isObject(input.gitlab)) throw new Error('gitlab 必须是对象')
    const gitlab = { ...candidate.gitlab }
    if (input.gitlab.project !== undefined) {
      if (typeof input.gitlab.project !== 'string' || !input.gitlab.project.trim()) throw new Error('GitLab 项目不能为空')
      gitlab.project = input.gitlab.project.trim()
    }
    if (input.gitlab.baseUrl !== undefined) gitlab.baseUrl = asUrl(input.gitlab.baseUrl, 'GitLab 地址', true)
    if (input.gitlab.targetBranch !== undefined) {
      if (typeof input.gitlab.targetBranch !== 'string' || !input.gitlab.targetBranch.trim()) throw new Error('目标分支不能为空')
      gitlab.targetBranch = branchNameOrThrow(input.gitlab.targetBranch.trim(), '目标分支')
    }
    // The editor lets a person change (or clear) the UAT and health URLs; add accepted them, update silently ignored them.
    if (input.gitlab.uatUrl !== undefined) {
      const next = asUrl(input.gitlab.uatUrl, 'UAT 地址', true)
      if (next) gitlab.uatUrl = next
      else delete gitlab.uatUrl
    }
    if (input.gitlab.healthUrl !== undefined) {
      const next = asUrl(input.gitlab.healthUrl, '健康检查地址', true)
      if (next) gitlab.healthUrl = next
      else delete gitlab.healthUrl
    }
    candidate.gitlab = gitlab
  }
  if (input.specs !== undefined) candidate.specs = specsOrThrow(input)
  if (input.method !== undefined) {
    if (input.method === null) delete candidate.method
    else {
      const previous = isObject(candidate.method) ? candidate.method : {}
      const patch = input.method
      candidate.method = methodOrThrow(isObject(patch) ? mergeMethodPatch(previous, patch) : patch,
        { scope: 'repo', field: `repos.${repoId}.method` })
    }
  }
  if (candidate.method !== undefined) {
    candidate.method = methodOrThrow(candidate.method, { scope: 'repo', field: `repos.${repoId}.method` })
  }
  const explicitPath = isObject(input.specs)
    && (input.specs.path !== undefined || input.specs.dir !== undefined)
  const explicitRegistry = isObject(input.specs) && input.specs.registry !== undefined
  const explicitMethodPath = isObject(input.method?.paths)
    && (input.method.paths.specs !== undefined || input.method.paths.dir !== undefined)
  const explicitMethodRegistry = isObject(input.method?.paths) && input.method.paths.registry !== undefined
  validateRepoMethodSpecs(repoId, candidate, {
    explicitPath, explicitRegistry, explicitMethodPath, explicitMethodRegistry,
  })
  if (input.workflow !== undefined) {
    const workflow = workflowOrThrow(input)
    if (workflow === null || workflow === undefined) delete candidate.workflow
    else candidate.workflow = workflow
  }
  // Keep the raw fields the editor does not own (tokenFile, chat bindings, …) by merging the normalised repo back.
  const repos = current.repos.map(repo => repo.id === repoId ? candidate : repo)
  const next = normalizeRepos({ ...merged, repos })
  const saved = next.repos.find(repo => repo.id === repoId)
  if (!saved) throw new Error('仓库定义校验失败')
  raw.repos = next.repos
  raw.defaultRepo = next.defaultRepo
  const effective = effectiveSettingsOf(raw)
  const preview = impactPreviewOf(before, raw, context)
  const snapshot = await snapshotLiveConfig(stateDir, `update repository ${repoId}`, {
    kind: 'repo', after: raw, effective, preview,
  })
  try {
    await writeLiveJson(file, raw)
  } catch (error) {
    if (snapshot?.id) await rm(join(stateDir, 'live-history', snapshot.id), { force: true }).catch(() => {})
    throw error
  }
  return { repo: saved, defaultRepo: next.defaultRepo, effective, preview }
}

const HISTORY_LIMIT = 30
// Same-millisecond snapshots must still sort deterministically: the name suffix is a monotonic counter, not only
// random, otherwise list/restore can pick the wrong "previous" version in a busy test or a fast settings loop.
let snapshotSequence = 0

// Snapshot views are configuration-only: secrets and credential file pointers never enter history files.
const SECRET_KEY = /(token|secret|password|passphrase|api[_-]?key|privatekey|authorization|credential)/i
const isSecretKey = key => SECRET_KEY.test(String(key))
// Role/bot maps are keyed by user-chosen node names: a node called "tokenizer" or "secret-review" is not a credential.
const OPAQUE_MAP_KEYS = new Set(['nodeRoles', 'stageRoles'])
const isSecretPath = key => {
  const parts = String(key).split('.')
  for (let index = 0; index < parts.length; index += 1) {
    if (index === 1 && parts[0] === 'repos') continue
    if (index > 0 && OPAQUE_MAP_KEYS.has(parts[index - 1])) return false
    if (isSecretKey(parts[index])) return true
  }
  return false
}

function cloneOpaque(value) {
  if (Array.isArray(value)) return value.map(cloneOpaque)
  if (!isObject(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, cloneOpaque(child)]))
}

function sanitizeConfig(value, opaque = false) {
  if (opaque) return cloneOpaque(value)
  if (Array.isArray(value)) return value.map(item => sanitizeConfig(item))
  if (!isObject(value)) return value
  const out = {}
  for (const [key, child] of Object.entries(value)) {
    if (isSecretKey(key)) continue
    out[key] = sanitizeConfig(child, OPAQUE_MAP_KEYS.has(key))
  }
  return out
}

/** Only the secret leaves under a container the target snapshot does not mention (credentials stay put on restore). */
function secretLeaves(value) {
  if (!isObject(value)) return undefined
  const out = {}
  for (const [key, child] of Object.entries(value)) {
    if (isSecretKey(key)) out[key] = child
    else if (!OPAQUE_MAP_KEYS.has(key) && isObject(child)) {
      const nested = secretLeaves(child)
      if (nested) out[key] = nested
    }
  }
  return Object.keys(out).length ? out : undefined
}

/** Put current credential pointers/values back when restoring a sanitized snapshot; other settings come from target. */
function mergeSecretPointers(target, current, opaque = false) {
  if (opaque) return target
  if (Array.isArray(target)) {
    const currentList = Array.isArray(current) ? current : []
    return target.map((item, index) => {
      const match = isObject(item) && typeof item.id === 'string'
        ? currentList.find(entry => isObject(entry) && entry.id === item.id)
        : currentList[index]
      return mergeSecretPointers(item, match)
    })
  }
  if (!isObject(target)) return target
  const result = { ...target }
  if (!isObject(current)) return result
  for (const [key, child] of Object.entries(current)) {
    if (isSecretKey(key)) {
      result[key] = child
    } else if (OPAQUE_MAP_KEYS.has(key)) {
      if (key in result) continue
    } else if ((isObject(child) || Array.isArray(child)) && (isObject(result[key]) || Array.isArray(result[key]))) {
      result[key] = mergeSecretPointers(result[key], child)
    } else if (isObject(child)) {
      const nested = secretLeaves(child)
      if (nested) result[key] = nested
    }
  }
  return result
}

/**
 * Copy the current live.json into the local rollback history (mode 600). The history keeps configuration only; token
 * values live in separate files and are never copied here. Missing/broken live.json is a no-op.
 */
export async function snapshotLiveConfig(stateDir, label, meta = {}) {
  const file = join(stateDir, 'live.json')
  let config
  try { config = JSON.parse(await readFile(file, 'utf8')) } catch { return undefined }
  if (!isObject(config)) return undefined
  const sanitizedBefore = sanitizeConfig(config)
  const record = {
    at: undefined,
    label: String(label ?? '').slice(0, 160),
    schemaVersion: 2,
    kind: typeof meta?.kind === 'string' ? meta.kind : 'settings',
    config: sanitizedBefore,
    before: sanitizedBefore,
    ...(meta?.after !== undefined ? { after: sanitizeConfig(meta.after) } : {}),
    ...(isObject(meta?.effective) ? { effective: meta.effective } : {}),
    ...(Array.isArray(meta?.preview) ? { preview: meta.preview } : {}),
  }
  const dir = join(stateDir, 'live-history')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const at = new Date().toISOString()
  record.at = at
  snapshotSequence += 1
  const id = `${Date.now()}-${String(snapshotSequence).padStart(6, '0')}-${Math.random().toString(36).slice(2, 8)}.json`
  await writeFile(join(dir, id), `${JSON.stringify(record, null, 2)}\n`,
    { mode: 0o600 })
  await chmod(join(dir, id), 0o600)
  const names = (await readdir(dir)).filter(name => name.endsWith('.json')).sort().reverse()
  for (const name of names.slice(HISTORY_LIMIT)) await rm(join(dir, name), { force: true })
  return { id, at, label: String(label ?? '') }
}

// A history row names the change that was about to happen; the values behind it are what the settings page shows as
// "old → new". Cap each side so one pasted SQL or a long gate list cannot blow up the list payload.
const HISTORY_VALUE_MAX = 2000
const HISTORY_CHANGE_MAX = 60

function historyValue(value) {
  if (value === undefined) return ''
  let text
  try { text = typeof value === 'string' ? value : JSON.stringify(value) } catch { text = String(value) }
  if (text === undefined) text = String(value)
  return text.length > HISTORY_VALUE_MAX ? `${text.slice(0, HISTORY_VALUE_MAX)}…` : text
}

/** Flatten a config into dotted leaf keys; arrays stay one value because their order is part of the setting. */
function flattenConfig(value, prefix, out) {
  if (Array.isArray(value)) {
    // Repository entries are addressed by id so a per-repo change reads `repos.<id>.method.mode`, not the whole array.
    if (prefix === 'repos' && value.every(item => isObject(item) && typeof item.id === 'string' && item.id)) {
      for (const item of value) flattenConfig(item, `repos.${item.id}`, out)
      return out
    }
    if (prefix) out.set(prefix, value)
    return out
  }
  if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) flattenConfig(child, prefix ? `${prefix}.${key}` : key, out)
    return out
  }
  if (prefix) out.set(prefix, value)
  return out
}

/** Dotted-key diff of two configs, oldest value first. `changesTruncated` says the cap hid rows, never the opposite. */
function configChanges(before, after) {
  const left = flattenConfig(before ?? {}, '', new Map())
  const right = flattenConfig(after ?? {}, '', new Map())
  const keys = [...new Set([...left.keys(), ...right.keys()])].sort()
  const changes = []
  for (const key of keys) {
    if (isSecretPath(key)) continue
    const oldValue = historyValue(left.get(key))
    const newValue = historyValue(right.get(key))
    if (oldValue === newValue) continue
    changes.push({ key, before: oldValue, after: newValue })
    if (changes.length >= HISTORY_CHANGE_MAX) return { changes, changesTruncated: true }
  }
  return { changes, changesTruncated: false }
}

/**
 * Newest-first list of saved configuration versions; entries never contain token values.
 * Each snapshot was taken just before its labeled write, so its "after" side is the next newer snapshot — and for the
 * newest one, the config currently on disk. That is what lets the UI say "field: old → new" without storing diffs.
 */
export async function listLiveConfigHistory(stateDir) {
  const dir = join(stateDir, 'live-history')
  let names
  try { names = await readdir(dir) } catch { return [] }
  const entries = []
  for (const id of names.filter(name => name.endsWith('.json'))) {
    try {
      const data = JSON.parse(await readFile(join(dir, id), 'utf8'))
      if (!isObject(data?.config)) continue
      entries.push({
        id, at: data.at, label: data.label ?? '',
        schemaVersion: data.schemaVersion === 2 ? 2 : 1,
        config: sanitizeConfig(data.config),
        ...(data.schemaVersion === 2 && isObject(data.after) ? { recordedAfter: sanitizeConfig(data.after) } : {}),
        ...(data.schemaVersion === 2 && isObject(data.effective) ? { effective: data.effective } : {}),
        ...(data.schemaVersion === 2 && Array.isArray(data.preview) ? { preview: data.preview } : {}),
      })
    } catch { /* skip a corrupted snapshot; one bad file must not hide the rest */ }
  }
  // Two snapshots can share a millisecond; the file id (timestamp + sequence + random) breaks the tie so a fast
  // settings loop can never reorder "previous" and "current" between two list calls.
  entries.sort((left, right) => String(right.at).localeCompare(String(left.at))
    || String(right.id).localeCompare(String(left.id)))
  let current
  try {
    const live = JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8'))
    if (isObject(live)) current = live
  } catch { /* a missing/broken live.json only means the newest entry has no "after" side */ }
  return entries.map((entry, index) => {
    const after = index === 0 ? (entry.recordedAfter ?? current) : entries[index - 1]?.config
    const { changes, changesTruncated } = configChanges(entry.config, after)
    const { config: _config, recordedAfter: _recordedAfter, ...rest } = entry
    return {
      ...rest,
      effective: entry.schemaVersion === 2 ? entry.effective ?? null : null,
      preview: entry.schemaVersion === 2 ? entry.preview ?? null : null,
      changes, changesTruncated,
    }
  })
}

/** Restore one snapshot; the current file is snapshotted first, so a restore is itself undoable. */
export async function restoreLiveConfig(stateDir, rawId, { context = {} } = {}) {
  return configWrites(() => restoreLiveConfigInner(stateDir, rawId, { context }))
}

/** Resolve a history snapshot into the config a restore would write; shared by preview and restore. */
async function readRestoreTarget(stateDir, rawId) {
  const id = String(rawId ?? '')
  if (id !== basename(id) || !id.endsWith('.json')) throw new Error('invalid history id')
  const file = join(stateDir, 'live-history', id)
  const data = JSON.parse(await readFile(file, 'utf8'))
  if (!isObject(data?.config)) throw new Error('history entry has no config')
  let current = {}
  try {
    const live = JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8'))
    if (isObject(live)) current = live
  } catch { /* restoring into a fresh state dir has no current pointers to preserve */ }
  const target = mergeSecretPointers(sanitizeConfig(data.config), current)
  return { id, data, current, target }
}

/** Read-only preview of what restoring one snapshot would change; never writes live.json or a backup snapshot. */
export async function previewRestoreLiveConfig(stateDir, rawId, { context = {} } = {}) {
  const { id, data, current, target } = await readRestoreTarget(stateDir, rawId)
  return {
    id, at: data.at, label: data.label ?? '',
    effective: effectiveSettingsOf(target),
    preview: impactPreviewOf(current, target, context),
  }
}

/** @param {string} stateDir @param {string} rawId */
async function restoreLiveConfigInner(stateDir, rawId, { context = {} } = {}) {
  const { id, data, current, target } = await readRestoreTarget(stateDir, rawId)
  const effective = effectiveSettingsOf(target)
  const preview = impactPreviewOf(current, target, context)
  const snapshot = await snapshotLiveConfig(stateDir, 'before restore', { kind: 'restore', after: target, effective, preview })
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  try {
    await writeLiveJson(join(stateDir, 'live.json'), target)
  } catch (error) {
    if (snapshot?.id) await rm(join(stateDir, 'live-history', snapshot.id), { force: true }).catch(() => {})
    throw error
  }
  return { id, at: data.at, label: data.label ?? '', effective, preview }
}
