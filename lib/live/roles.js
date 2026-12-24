/**
 * 岗位定义（版本化）与 Agent 实例的本地权威存储。
 *
 * 产品设计 §2.3–2.5：岗位定义是一类工作的稳定身份加不可变发布版本（职责、场景、技能、规范、提示词、交付、
 * 数据范围与后端/模型偏好）；Agent 实例固定采用某个岗位版本，归属一个目标/协同，拥有独立身份、任务、Run
 * 关联、交接卡与履历。旧 Bot 只能作为 legacy-bot 来源映射为历史岗位快照，不补造过去实例。
 *
 * 存储与 worker-bots.json 同级（<stateDir>/roles.json），0600、临时文件 + 原子改名；写入串行，坏文件拒绝覆盖。
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { serial } from '../util.js'
import { renameDurable, writeFileDurable } from './durable.js'
import { canonicalJson } from './workflow-store.js'
import { HandoffPackageStore, buildHandoffPackage, checkHandoffFreshness, handoffError } from './handoff-package.js'
import { defaultHandoffBridge } from './cross-backend-bridge.js'

export const ROLES_FILE_NAME = 'roles.json'
export const ROLES_FILE_VERSION = 1
export const ROLE_LIMIT = 32
export const ROLE_DRAFT_LIMIT = 64
export const ROLE_SOURCES = Object.freeze(['builtin', 'user', 'coordination', 'legacy-bot'])
export const ROLE_STATUSES = Object.freeze(['draft', 'active', 'disabled', 'removed'])
export const ROLE_WORK_TYPES = Object.freeze(['coordination', 'investigation', 'review', 'development', 'other'])
export const INSTANCE_STATUSES = Object.freeze(['planned', 'idle', 'running', 'waiting', 'handoff', 'exited', 'needs-reassignment'])
const INSTANCE_WRITE_ACTIONS = Object.freeze(['activate', 'scope.bind', 'rename', 'task.add', 'task.update', 'run.record'])
export const TASK_STATUSES = Object.freeze(['ready', 'waiting', 'active', 'succeeded', 'failed', 'stopped', 'obsolete'])
// Coordinator records before 1.8.8-19 used finishedAt only. Never infer completion from a timestamp alone.
export function runInFlight(run) {
  if (run.endedAt || run.outcome) return false
  return !(run.kind === 'coordinator' && ['succeeded','failed'].includes(run.status)
    && Number.isFinite(Date.parse(run.finishedAt)) && Date.parse(run.finishedAt)>=Date.parse(run.startedAt))
}

export const OPEN_TASK_STATUSES = Object.freeze(['ready', 'waiting', 'active'])
export const BOT_BACKENDS = Object.freeze(['dsh', 'claude', 'codex'])
export const ROLE_LIMITS = Object.freeze({
  name: 60,
  summary: 240,
  responsibilities: 6000,
  scenarios: 20,
  scenario: 180,
  skills: 30,
  skill: 100,
  norms: 6000,
  prompt: 12000,
  delivery: 3000,
  dataScope: 3000,
  instanceName: 80,
  taskTitle: 160,
  note: 1000,
  reason: 1000,
})

export function roleError(status, message, i18n) {
  const error = /** @type {any} */ (new Error(message))
  error.httpStatus = status
  if (i18n?.code) error.i18n = i18n
  return error
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = value => (typeof value === 'string' ? value.trim() : '')
const clip = (value, max) => value.length > max

function cleanText(value, max, truncated, field) {
  if (value === undefined || value === null) return ''
  const text = String(value).trim()
  if (clip(text, max)) {
    truncated.push(field)
    return text.slice(0, max)
  }
  return text
}

function cleanList(value, maxItems, maxItem, truncated, field) {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\n,，、]+/) : []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string' && typeof item !== 'number') continue
    const value = String(item).trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(clip(value, maxItem) ? value.slice(0, maxItem) : value)
    if (out.length >= maxItems) {
      if (raw.length > out.length) truncated.push(field)
      break
    }
  }
  return out
}

function cleanModel(raw, truncated) {
  if (!isObject(raw)) return undefined
  const model = {}
  if (typeof raw.provider === 'string' && raw.provider.trim()) {
    const value = raw.provider.trim()
    model.provider = value.slice(0, 64)
    if (clip(value, 64)) truncated.push('model.provider')
  }
  if (typeof raw.model === 'string' && raw.model.trim()) {
    const value = raw.model.trim()
    model.model = value.slice(0, 128)
    if (clip(value, 128)) truncated.push('model.model')
  }
  if (typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()) {
    model.reasoningEffort = raw.reasoningEffort.trim().toLowerCase().slice(0, 16)
  }
  return Object.keys(model).length ? model : undefined
}

/**
 * Normalize one role content snapshot. Unknown keys are reported and dropped, overlong values are capped with a
 * warning; a missing name is the only hard error.
 * @param {any} raw
 * @returns {{ content: any, errors: string[], dropped: string[], truncated: string[] }}
 */
export function normalizeRoleContent(raw) {
  const source = isObject(raw) ? raw : {}
  const dropped = []
  const truncated = []
  const errors = []
  const allowed = new Set(['name', 'summary', 'workType', 'responsibilities', 'scenarios', 'skills', 'norms', 'prompt',
    'delivery', 'dataScope', 'backend', 'model'])
  for (const key of Object.keys(source)) if (!allowed.has(key)) dropped.push(key)
  const name = cleanText(source.name, ROLE_LIMITS.name, truncated, 'name')
  if (!name) errors.push('岗位名称不能为空')
  const workTypeRaw = textOf(source.workType).toLowerCase()
  const workType = ROLE_WORK_TYPES.includes(workTypeRaw) ? workTypeRaw : 'other'
  if (source.workType !== undefined && workTypeRaw && workType !== workTypeRaw) truncated.push('workType')
  const backendRaw = textOf(source.backend).toLowerCase()
  let backend = ''
  if (backendRaw) {
    if (BOT_BACKENDS.includes(backendRaw)) backend = backendRaw
    else errors.push(`后端只能是 ${BOT_BACKENDS.join(' / ')}`)
  }
  const content = {
    name,
    summary: cleanText(source.summary, ROLE_LIMITS.summary, truncated, 'summary'),
    workType,
    responsibilities: cleanText(source.responsibilities, ROLE_LIMITS.responsibilities, truncated, 'responsibilities'),
    scenarios: cleanList(source.scenarios, ROLE_LIMITS.scenarios, ROLE_LIMITS.scenario, truncated, 'scenarios'),
    skills: cleanList(source.skills, ROLE_LIMITS.skills, ROLE_LIMITS.skill, truncated, 'skills'),
    norms: cleanText(source.norms, ROLE_LIMITS.norms, truncated, 'norms'),
    prompt: cleanText(source.prompt, ROLE_LIMITS.prompt, truncated, 'prompt'),
    delivery: cleanText(source.delivery, ROLE_LIMITS.delivery, truncated, 'delivery'),
    dataScope: cleanText(source.dataScope, ROLE_LIMITS.dataScope, truncated, 'dataScope'),
    ...(backend ? { backend } : {}),
    ...(cleanModel(source.model, truncated) ? { model: cleanModel(source.model, truncated) } : {}),
  }
  return { content, errors, dropped, truncated }
}

const digestOf = value => createHash('sha256').update(canonicalJson(value)).digest('hex')

/** 生成消耗快照：缺失或未上报记为 unknown，不伪造 token 数字。 */
function normalizeUsage(raw) {
  if (!isObject(raw) || raw.status === 'unknown') return { status: 'unknown' }
  const out = { ...raw }
  const reported = raw.status === 'reported' || Number.isFinite(Number(raw.total_tokens))
    || Number.isFinite(Number(raw.input_tokens)) || Number.isFinite(Number(raw.output_tokens))
  out.status = reported ? 'reported' : 'unknown'
  return out
}

function normalizeProvenance(raw, source) {
  if (!isObject(raw)) return null
  return {
    source: textOf(raw.source) || textOf(source) || 'user',
    ...(textOf(raw.collaborationId) ? { collaborationId: textOf(raw.collaborationId) } : {}),
    ...(textOf(raw.planId) ? { planId: textOf(raw.planId) } : {}),
    ...(textOf(raw.coordinatorInstanceId) ? { coordinatorInstanceId: textOf(raw.coordinatorInstanceId) } : {}),
    ...(textOf(raw.coordinatorRunId) ? { coordinatorRunId: textOf(raw.coordinatorRunId) } : {}),
    ...(textOf(raw.reason) ? { reason: textOf(raw.reason).slice(0, 500) } : {}),
    usage: normalizeUsage(raw.usage),
  }
}

function normalizeBilling(raw, provenance) {
  if (!isObject(raw) && !provenance) return null
  const base = isObject(raw) ? raw : {}
  const status = base.status === 'confirmed' ? 'confirmed' : 'pending'
  return {
    status,
    usage: normalizeUsage(base.usage ?? provenance?.usage),
    ...(textOf(base.collaborationId) ? { collaborationId: textOf(base.collaborationId) } : {}),
    ...(textOf(base.planId) ? { planId: textOf(base.planId) } : {}),
    ...(status === 'confirmed' ? { confirmedAt: base.confirmedAt ?? null, confirmedBy: base.confirmedBy ?? null } : {}),
  }
}

const BUILTIN_AT = '2026-01-01T00:00:00.000Z'

const BUILTIN_DEFS = Object.freeze([
  Object.freeze({
    id: 'role-builtin-coordinator',
    content: {
      name: '协同协调岗',
      summary: '负责任务拆解、计划修订、成员协调与收口结论；不执行同协同的调查、实验或独立复核。',
      workType: 'coordination',
      responsibilities: '拆解目标与任务依赖；形成并采纳计划；整合共享发现、决定和结论包；协调成员增援、退出与替换；核对阻塞并给出下一步。',
      scenarios: ['目标需要多成员协作', '需要计划修订与任务分配', '需要收口结论和证据引用'],
      skills: ['任务拆解', '依赖与风险识别', '证据核对', '跨成员沟通'],
      norms: '不替代调查、实验和独立复核；不以协调者建议直接宣告验收通过或执行发布；决定与理由必须可追溯。',
      prompt: '你是本次协同的专职协调者。先核对目标、契约、计划与现有证据，再整理分工、依赖、风险和需要人决定的问题；只提出可核对事实与明确下一步。',
      delivery: '交付更新后的计划/分工、阻塞与待办摘要、带证据引用的结论包。',
      dataScope: '当前目标的权威材料、共享发现/任务记录与已准许的证据引用；不读取成员私有会话。',
      backend: 'dsh',
    },
  }),
  Object.freeze({
    id: 'role-builtin-investigator',
    content: {
      name: '通用调查岗',
      summary: '只读调查、证据收集与方案比较，产出可核对报告。',
      workType: 'investigation',
      responsibilities: '澄清问题与输入版本；按获准范围调查代码/数据/运行事实；列出候选方案、证据与未知；不修改实现。',
      scenarios: ['现状调查与根因定位', '方案比较与风险评估', '需要可核对证据的分析'],
      skills: ['代码与运行事实阅读', '证据整理', '方案权衡', '未知显式标注'],
      norms: '只读，不把猜测写成事实；引用原始材料或可核对工件；不能确认的事项明确标注未知。',
      prompt: '你是通用调查岗成员。只做调查和结论，不修改工作树或执行交付动作；报告必须包含问题、选项、依据与未知。',
      delivery: '结构化调查报告：问题、候选方案、证据引用、未决事项与建议下一步。',
      dataScope: '当前任务获准的工作树、目标材料与公开证据引用。',
      backend: 'dsh',
    },
  }),
  Object.freeze({
    id: 'role-builtin-implementer',
    content: {
      name: '内置实施岗',
      summary: '在指定仓库与范围内实施实现类节点（implement），产出可验证改动与测试。',
      workType: 'development',
      responsibilities: '阅读仓库规范与相关实现；按契约做最小兼容改动；补齐测试与必要构建产物；报告改动、验证与风险。',
      scenarios: ['实现类节点开发', '缺陷修复与回归补测', '交付前构建与自检'],
      skills: ['代码阅读与最小改动', '测试设计与断言补齐', '构建与闸门执行', '风险与未覆盖项说明'],
      norms: '遵守仓库 AGENTS.md 与边界；不提交/推送/合并（除非明确要求）；不伪造验证结果；不越权改无关逻辑。',
      prompt: '你是内置实施岗成员。先读规范与相关代码，再做最小兼容改动并补测试；交付时必须给出改动、验证命令结果与风险。',
      delivery: '工作树改动、测试与验证结果、未覆盖项与风险说明。',
      dataScope: '当前任务获准的仓库工作树、契约与验证命令输出。',
      backend: 'dsh',
    },
  }),
  Object.freeze({
    id: 'role-builtin-reviewer',
    content: {
      name: '审阅岗',
      summary: '只读独立复核候选、报告或结论，给出通过/阻塞判断和证据引用。',
      workType: 'review',
      responsibilities: '独立核对目标契约、AC、候选差异与证据；逐条指出阻塞项和依据；不修改实现、不替代人工 AC。',
      scenarios: ['冻结候选独立复核', '报告/方案结论审阅', '交付前风险核对'],
      skills: ['契约与 AC 对照', '差异阅读', '反证与边界检查', '证据核验'],
      norms: '只读；必须逐条核对验收项并给出结构化 verdict 与证据引用；不得以闸门退出码代替实际审阅。',
      prompt: '你是独立审阅岗成员。只复核、不改代码；报告必须含 {"verdict":"pass|fail","blocking":[],"evidenceRefs":[]} 并说明每条验收项的依据。',
      delivery: '独立复核报告：verdict、阻塞项、逐项证据与建议。',
      dataScope: '当前复核对象（候选/报告）、目标契约与已冻结证据材料。',
      backend: 'dsh',
    },
  }),
  Object.freeze({
    id: 'role-builtin-local-uat',
    content: {
      name: '本地 UAT 岗', summary: '在受信候选服务上逐 AC 执行真实测试并报告脱敏证据。',
      workType: 'development', responsibilities: '核对目标授权、测试账号与环境；按 AC 执行浏览器/API/数据回查；逐项报告实际操作、观察与证据。',
      scenarios: ['本地服务真实 UAT'], skills: ['浏览器操作', 'API 验证', '数据回查'],
      norms: '只使用逐目标获准的测试账号和专用测试数据；可执行获准的 CUX 测试写入。仅 business-uat 可通过项目接口备样、审批和推送测试 EBS。禁止生产写入和业务签收。缺账号、权限、环境或结果未知时报告 not-run/blocked，不推断通过，不盲目重放。',
      prompt: '你是独立本地 UAT 岗。先核对服务实例与逐目标授权，再逐 AC 执行真实操作和回查。每条报告脱敏 operations、observed、evidenceRefs、result。未执行或结果未知不得写 passed。',
      delivery: '逐 AC 的真实测试操作、观察、结果和脱敏证据引用。',
      dataScope: '当前目标获准的本地服务、测试账号、CUX/EBS/CAS 专用测试数据与冻结 AC。', backend: 'dsh',
    },
  }),
])

/** Built-in definitions are virtual immutable roles; callers get fresh copies. */
export function builtinRoles() {
  return BUILTIN_DEFS.map(def => {
    const normalized = normalizeRoleContent(def.content)
    const content = normalized.content
    return {
      id: def.id,
      source: 'builtin',
      status: 'active',
      currentVersion: 1,
      versions: [{ version: 1, digest: digestOf(content), content, createdAt: BUILTIN_AT, createdBy: 'builtin', note: '内置岗位' }],
      createdAt: BUILTIN_AT,
      updatedAt: BUILTIN_AT,
      createdBy: 'builtin',
      immutable: true,
      audit: [],
    }
  })
}

const builtinById = id => builtinRoles().find(role => role.id === id)

export const BUILTIN_TASK_ROLES = Object.freeze({
  coordinate: 'role-builtin-coordinator',
  coordinator: 'role-builtin-coordinator',
  coordination: 'role-builtin-coordinator',
  'draft-requirements': 'role-builtin-investigator',
  'design-solution': 'role-builtin-investigator',
  investigate: 'role-builtin-investigator',
  investigation: 'role-builtin-investigator',
  implement: 'role-builtin-implementer',
  implementation: 'role-builtin-implementer',
  develop: 'role-builtin-implementer',
  'review-code': 'role-builtin-reviewer',
  'local-uat': 'role-builtin-local-uat',
  review: 'role-builtin-reviewer',
  verify: 'role-builtin-reviewer',
})

export const BUILTIN_STAGE_ROLES = Object.freeze({
  coordination: 'role-builtin-coordinator',
  requirements: 'role-builtin-investigator',
  design: 'role-builtin-investigator',
  investigation: 'role-builtin-investigator',
  development: 'role-builtin-implementer',
  implementation: 'role-builtin-implementer',
  test: 'role-builtin-reviewer',
  testing: 'role-builtin-reviewer',
  review: 'role-builtin-reviewer',
  verification: 'role-builtin-reviewer',
})

function roleMapOf(value) {
  const out = {}
  if (!isObject(value)) return out
  for (const [key, raw] of Object.entries(value)) {
    const k = textOf(key).toLowerCase()
    const v = textOf(raw)
    if (k && v) out[k] = v
  }
  return out
}

function roleContentOf(role) {
  if (!isObject(role)) return null
  const current = isObject(role.current) ? role.current : null
  if (isObject(current?.content)) return current.content
  const versions = Array.isArray(role.versions) ? role.versions : []
  const version = Number(role.currentVersion ?? current?.version)
  const entry = versions.find(item => Number(item?.version) === version) ?? versions[versions.length - 1]
  return isObject(entry?.content) ? entry.content : null
}

function roleListOf(roles) {
  if (Array.isArray(roles)) return roles
  if (isObject(roles) && Array.isArray(roles.roles)) return roles.roles
  return null
}

function roleRefOf(role, source) {
  const content = roleContentOf(role)
  return {
    execution: 'bot',
    roleId: role.id,
    roleName: content?.name ?? role.name ?? role.id,
    workType: content?.workType ?? role.workType ?? null,
    source,
    blocked: null,
    reason: '',
  }
}

/**
 * 将工作流节点映射到岗位（仅映射与校验，不改变旧 Bot 派单语义）。
 * 显式仓库覆盖不可用时 blocked（不静默降级）；未知角色走内置映射并回退调查岗。
 * @param {any} node
 * @param {{ repo?: any, roles?: any }} [options]
 */
export function resolveNodeRole(node, { repo, roles } = {}) {
  const kind = textOf(node?.kind) || 'bot'
  if (kind !== 'bot') {
    return { execution: kind === 'human' ? 'human' : 'program', roleId: null, roleName: null, workType: null,
      source: 'non-bot', blocked: null, reason: '' }
  }
  const workflow = isObject(repo?.workflow) ? repo.workflow : {}
  const nodeRoles = roleMapOf(workflow.nodeRoles)
  const stageRoles = roleMapOf(workflow.stageRoles)
  const taskRole = textOf(node?.taskRole).toLowerCase()
  const lifecycleStage = textOf(node?.lifecycleStage).toLowerCase()
  const list = roleListOf(roles)
  const explicit = (nodeRoles[taskRole] ? { id: nodeRoles[taskRole] } : null)
    ?? (stageRoles[lifecycleStage] ? { id: stageRoles[lifecycleStage] } : null)
  if (explicit) {
    const fromList = list ? list.find(role => role?.id === explicit.id) : undefined
    const role = fromList ?? builtinById(explicit.id)
    if (!role) {
      return { execution: 'bot', roleId: explicit.id, roleName: explicit.id, workType: null, source: 'override',
        blocked: 'role-missing', reason: `显式映射岗位不存在：${explicit.id}` }
    }
    const content = roleContentOf(role)
    const status = role.status ?? 'active'
    if (status !== 'active') {
      return { execution: 'bot', roleId: role.id, roleName: content?.name ?? role.name ?? role.id,
        workType: content?.workType ?? null, source: 'override',
        blocked: status === 'disabled' ? 'role-disabled' : status === 'removed' ? 'role-removed' : 'role-not-active',
        reason: `显式映射岗位状态为 ${status}：${role.id}` }
    }
    if (!content) {
      return { execution: 'bot', roleId: role.id, roleName: role.name ?? role.id, workType: null, source: 'override',
        blocked: 'role-content-missing', reason: `显式映射岗位缺少可解析版本内容：${role.id}` }
    }
    return roleRefOf(role, 'override')
  }
  const builtinTask = BUILTIN_TASK_ROLES[taskRole]
  if (builtinTask) {
    const role = (list ? list.find(item => item?.id === builtinTask) : undefined) ?? builtinById(builtinTask)
    if (role) return roleRefOf(role, 'builtin-task-role')
  }
  const builtinStage = BUILTIN_STAGE_ROLES[lifecycleStage]
  if (builtinStage) {
    const role = (list ? list.find(item => item?.id === builtinStage) : undefined) ?? builtinById(builtinStage)
    if (role) return roleRefOf(role, 'builtin-stage')
  }
  const fallback = (list ? list.find(item => item?.id === 'role-builtin-investigator') : undefined)
    ?? builtinById('role-builtin-investigator')
  return roleRefOf(fallback, 'fallback')
}


const ROLE_MUTABLE_FIELDS = ['name', 'summary', 'workType', 'responsibilities', 'scenarios', 'skills', 'norms', 'prompt',
  'delivery', 'dataScope', 'backend', 'model']

function contentDiff(before = {}, after = {}) {
  const list = []
  for (const field of ROLE_MUTABLE_FIELDS) {
    const left = before[field] ?? null
    const right = after[field] ?? null
    if (canonicalJson(left) !== canonicalJson(right)) list.push({ field, before: left, after: right })
  }
  return list
}

function emptyState() {
  return { schemaVersion: ROLES_FILE_VERSION, nextRole: 1, nextInstance: 1, nextTask: 1, roles: [], instances: [] }
}

function nextId(prefix, n) {
  return `${prefix}-${String(n).padStart(6, '0')}`
}

function safeInt(value, fallback = 1) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}

function nextFromIds(ids, prefix) {
  let max = 0
  for (const id of ids) {
    const match = new RegExp(`^${prefix}-(\\d{6,})$`).exec(String(id ?? ''))
    if (match && Number.isSafeInteger(Number(match[1]))) max = Math.max(max, Number(match[1]))
  }
  return max + 1
}

function replaceRequestDigest(instance, payload) {
  const body = {
    roleId: typeof payload?.roleId === 'string' && payload.roleId.trim() ? payload.roleId.trim() : String(instance.roleId ?? ''),
    roleVersion: payload?.roleVersion === undefined || payload?.roleVersion === null || payload?.roleVersion === '' ? null : Number(payload.roleVersion),
    name: typeof payload?.name === 'string' ? payload.name.trim() : '',
    backend: typeof payload?.backend === 'string' ? payload.backend.trim() : '',
    model: typeof payload?.model === 'string' ? payload.model.trim() : '',
    reason: typeof payload?.reason === 'string' ? payload.reason.trim() : '',
    collaborationId: typeof payload?.collaborationId === 'string' ? payload.collaborationId.trim() : '',
    expected: payload?.expected && typeof payload.expected === 'object' && !Array.isArray(payload.expected) ? payload.expected : null,
  }
  return createHash('sha256').update(canonicalJson(body)).digest('hex')
}

function normalizeInstanceRecord(record) {
  if (!isObject(record)) return record
  record.ownershipEpoch = Number.isInteger(record.ownershipEpoch) ? record.ownershipEpoch : 0
  record.tasks = Array.isArray(record.tasks) ? record.tasks : []
  record.runs = Array.isArray(record.runs) ? record.runs : []
  record.events = Array.isArray(record.events) ? record.events : []
  return record
}

/**
 * Durable role/instance store. Mutations are serialized and persist via temp-file + rename; a corrupt file is reported
 * and never silently overwritten.
 */
export class RoleStore {
  /** @param {{stateDir: string, log?: any, handoffPackages?: any}} input */
  constructor({ stateDir, log = () => {}, handoffPackages = undefined }) {
    if (typeof stateDir !== 'string' || !stateDir.trim()) throw new Error('RoleStore requires a stateDir')
    this.stateDir = stateDir
    this.file = join(stateDir, ROLES_FILE_NAME)
    this.log = log
    this.handoffPackages = handoffPackages ?? new HandoffPackageStore({ stateDir })
    this.handoffAuthorities = async (_input = {}) => ({})
    this.state = null
    this.loaded = false
    this.readProblem = undefined
    this.queue = serial()
  }

  ensureLoaded() {
    if (!this.state) throw new Error('role store is not loaded')
  }

  async load() {
    if (this.loaded) return this.state
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    try {
      const raw = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      if (!isObject(parsed) || parsed.schemaVersion !== ROLES_FILE_VERSION || !Array.isArray(parsed.roles)
        || !Array.isArray(parsed.instances)) {
        throw new Error('roles.json schema 不受支持')
      }
      this.state = {
        ...emptyState(),
        ...parsed,
        roles: parsed.roles.filter(isObject).map(role => ({
          ...role,
          versions: Array.isArray(role.versions) ? role.versions : [],
          audit: Array.isArray(role.audit) ? role.audit : [],
        })),
        instances: parsed.instances.filter(isObject).map(normalizeInstanceRecord),
      }
      this.state.nextRole = Math.max(safeInt(parsed.nextRole), nextFromIds(this.state.roles.map(role => role.id), 'R'))
      this.state.nextInstance = Math.max(safeInt(parsed.nextInstance),
        nextFromIds(this.state.instances.map(item => item.id), 'A'))
      this.state.nextTask = Math.max(safeInt(parsed.nextTask),
        nextFromIds(this.state.instances.flatMap(item => (item.tasks ?? []).map(task => task.id)), 'T'))
      this.readProblem = undefined
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.state = emptyState()
        this.readProblem = undefined
      } else {
        this.state = emptyState()
        this.readProblem = `岗位库文件不可读：${error instanceof Error ? error.message : String(error)}`
      }
    }
    try { await this.handoffPackages.load() } catch { /* package store read problem is reported on access */ }
    this.loaded = true
    return this.state
  }

  async save() {
    this.ensureLoaded()
    const tmp = join(this.stateDir, `.roles-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`)
    try {
      await writeFileDurable(tmp, `${JSON.stringify(this.state, undefined, 2)}\n`, { mode: 0o600 })
      await renameDurable(tmp, this.file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }

  async atomic(mutate) {
    this.ensureLoaded()
    if (this.readProblem) throw roleError(503, `岗位库文件损坏：${this.readProblem}`, { code: 'roles.store-corrupt' })
    return this.queue(async () => {
      if (this.readProblem) throw roleError(503, `岗位库文件损坏：${this.readProblem}`, { code: 'roles.store-corrupt' })
      const before = JSON.stringify(this.state)
      try {
        const result = await mutate(this.state)
        await this.save()
        return result
      } catch (error) {
        this.state = JSON.parse(before)
        throw error
      }
    })
  }

  _builtin(id) {
    return builtinById(id)
  }

  _role(id) {
    const builtin = this._builtin(id)
    if (builtin) return builtin
    const role = this.state?.roles?.find(item => item.id === id)
    return role
  }

  _requireRole(id) {
    const role = this._role(id)
    if (!role) throw roleError(404, `未知岗位：${id}`, { code: 'roles.role-unknown', values: { id: String(id ?? '') } })
    return role
  }

  _requireInstance(id) {
    const instance = this.state?.instances?.find(item => item.id === id)
    if (!instance) throw roleError(404, `未知 Agent 实例：${id}`, { code: 'roles.instance-unknown', values: { id: String(id ?? '') } })
    return instance
  }

  _customActiveCount() {
    return (this.state?.roles ?? []).filter(role => role.source !== 'builtin' && role.status === 'active').length
  }

  _draftCount() {
    return (this.state?.roles ?? []).filter(role => role.status === 'draft').length
  }

  _instancesOf(roleId) {
    return (this.state?.instances ?? []).filter(instance => instance.roleId === roleId)
  }

  _versionOf(role, version) {
    const wanted = version === undefined || version === null ? role.currentVersion : Number(version)
    const entry = (role.versions ?? []).find(item => Number(item.version) === Number(wanted))
    return entry
  }

  _roleView(role) {
    const instances = this._instancesOf(role.id)
    const activeInstances = instances.filter(instance => ['planned', 'idle', 'running', 'waiting', 'handoff'].includes(instance.status))
    const inFlightTasks = activeInstances.flatMap(instance => instance.tasks ?? []).filter(task => task.status === 'active').length
    const versions = (role.versions ?? []).map(version => ({
      version: Number(version.version),
      digest: String(version.digest ?? ''),
      content: version.content,
      createdAt: String(version.createdAt ?? ''),
      createdBy: version.createdBy ?? null,
      note: String(version.note ?? ''),
      current: Number(version.version) === Number(role.currentVersion),
    }))
    const current = versions.find(version => version.current) ?? null
    const draft = role.draft ? {
      baseVersion: Number(role.draft.baseVersion ?? 0),
      content: role.draft.content,
      updatedAt: String(role.draft.updatedAt ?? ''),
      updatedBy: role.draft.updatedBy ?? null,
      note: String(role.draft.note ?? ''),
      stale: Number(role.draft.baseVersion ?? 0) !== Number(role.currentVersion),
    } : null
    const immutable = role.id.startsWith('role-builtin-') || role.source === 'builtin'
    return {
      id: role.id,
      source: role.source,
      status: role.status,
      immutable,
      currentVersion: Number(role.currentVersion ?? 0),
      current,
      versions,
      draft,
      name: current?.content?.name ?? draft?.content?.name ?? role.legacyName ?? role.id,
      summary: current?.content?.summary ?? draft?.content?.summary ?? '',
      workType: current?.content?.workType ?? draft?.content?.workType ?? 'other',
      copiedFrom: role.copiedFrom ?? null,
      legacyBotId: role.legacyBotId ?? null,
      provenance: role.provenance ?? null,
      billing: role.billing ?? null,
      createdAt: role.createdAt ?? null,
      updatedAt: role.updatedAt ?? null,
      createdBy: role.createdBy ?? null,
      audit: Array.isArray(role.audit) ? role.audit.slice(-30) : [],
      usage: {
        instances: instances.length,
        activeInstances: activeInstances.length,
        inFlightTasks,
        byStatus: INSTANCE_STATUSES.reduce((acc, key) => {
          acc[key] = instances.filter(instance => instance.status === key).length
          return acc
        }, {}),
        instanceSummaries: instances.map(instance => ({ id: instance.id, name: instance.name, status: instance.status,
          goalId: instance.scope?.goalId ?? null, roleVersion: instance.roleVersion })),
      },
      canInstantiate: role.status === 'active',
      canEdit: !immutable && role.status !== 'removed',
      canDisable: !immutable && role.status === 'active',
      canEnable: !immutable && role.status === 'disabled',
      canRemove: !immutable && role.status !== 'removed',
    }
  }

  _roleAudit(role, kind, detail, actor, at) {
    if (!Array.isArray(role.audit)) role.audit = []
    role.audit = [...role.audit, { at, kind, detail, actor: actor ?? null }].slice(-50)
  }

  rolesView() {
    this.ensureLoaded()
    const builtins = builtinRoles().map(role => this._roleView(role))
    const custom = this.state.roles.map(role => this._roleView(role))
    const all = [...builtins, ...custom]
    const customRoles = this.state.roles
    return {
      roles: all,
      builtins: builtins.map(role => role.id),
      limits: {
        maxCustom: ROLE_LIMIT,
        customEnabled: this._customActiveCount(),
        customDraft: customRoles.filter(role => role.status === 'draft').length,
        customDisabled: customRoles.filter(role => role.status === 'disabled').length,
        customRemoved: customRoles.filter(role => role.status === 'removed').length,
        totalCustom: customRoles.length,
      },
      ...(this.readProblem ? { readProblem: this.readProblem } : {}),
      file: this.file,
    }
  }

  roleDetail(id) {
    this.ensureLoaded()
    return this._roleView(this._requireRole(id))
  }

  async createRole(input = {}, { actor = null } = {}) {
    this.ensureLoaded()
    const source = input.source === undefined ? 'user' : String(input.source)
    if (!['user', 'coordination', 'legacy-bot'].includes(source)) {
      throw roleError(400, `岗位来源不合法：${source}`, { code: 'roles.invalid-source', values: { source } })
    }
    const normalized = normalizeRoleContent(input.content ?? input)
    if (normalized.errors.length) {
      throw roleError(400, normalized.errors.join('；'), { code: 'roles.name-required' })
    }
    const contentDigest = digestOf(normalized.content)
    const findDuplicate = state => state.roles.find(role => role.status !== 'removed'
      && role.source !== 'builtin' && role.source !== 'legacy-bot'
      && (role.versions ?? []).concat(role.draft ? [{ content: role.draft.content }] : [])
        .some(version => digestOf(version.content ?? {}) === contentDigest))
    const duplicate = findDuplicate(this.state)
    if (duplicate && input.reuseExisting === true) {
      return { ...this._roleView(duplicate), reused: true }
    }
    if (duplicate) {
      throw roleError(409, `已有内容完全相同的岗位 ${duplicate.id}：可直接复用现有岗位，或修改内容后保存`,
        { code: 'roles.duplicate-role', values: { id: duplicate.id } })
    }
    const wantsDraft = input.draft === true || input.publish === false
    const activeCount = this._customActiveCount()
    if (!wantsDraft && activeCount >= ROLE_LIMIT) {
      throw roleError(409, `自定义正式岗位已达上限（${ROLE_LIMIT}）：可先保存为草案或停用/移除不再使用的岗位`,
        { code: 'roles.limit-reached', values: { max: ROLE_LIMIT } })
    }
    if (wantsDraft && this._draftCount() >= ROLE_DRAFT_LIMIT) {
      throw roleError(409, `岗位草案已达上限（${ROLE_DRAFT_LIMIT}）`, { code: 'roles.draft-limit-reached', values: { max: ROLE_DRAFT_LIMIT } })
    }
    const at = new Date().toISOString()
    const provenance = normalizeProvenance(input.provenance, source)
    const billing = normalizeBilling(input.billing, provenance)
    const created = await this.atomic(state => {
      const existing = findDuplicate(state)
      if (existing) {
        if (input.reuseExisting === true) return { role: existing, reused: true }
        throw roleError(409, `已有内容完全相同的岗位 ${existing.id}：可直接复用现有岗位，或修改内容后保存`,
          { code: 'roles.duplicate-role', values: { id: existing.id } })
      }
      const id = nextId('R', state.nextRole)
      state.nextRole += 1
      const version = { version: 1, digest: digestOf(normalized.content), content: normalized.content, createdAt: at,
        createdBy: actor ?? null, note: cleanText(input.note, ROLE_LIMITS.note, [], 'note') }
      const role = {
        id,
        source,
        status: wantsDraft ? 'draft' : 'active',
        currentVersion: wantsDraft ? 0 : 1,
        versions: wantsDraft ? [] : [version],
        ...(wantsDraft ? { draft: { baseVersion: 0, content: normalized.content, updatedAt: at, updatedBy: actor ?? null,
          note: cleanText(input.note, ROLE_LIMITS.note, [], 'note') } } : {}),
        ...(typeof input.copiedFrom === 'string' && input.copiedFrom.trim() ? { copiedFrom: input.copiedFrom.trim() } : {}),
        ...(typeof input.legacyBotId === 'string' && input.legacyBotId.trim() ? { legacyBotId: input.legacyBotId.trim() } : {}),
        ...(provenance ? { provenance } : {}),
        ...(billing ? { billing } : {}),
        createdAt: at,
        updatedAt: at,
        createdBy: actor ?? null,
        audit: [{ at, kind: 'create', detail: wantsDraft ? '创建岗位草案' : '创建岗位并发布 v1', actor: actor ?? null }],
      }
      state.roles.push(role)
      return { role, reused: false }
    })
    const view = this._roleView(created.role)
    return created.reused ? { ...view, reused: true } : view
  }

  async annotateRoleProvenance(roleId, patch = {}, { actor = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    const role = await this.atomic(state => {
      const target = state.roles.find(item => item.id === roleId)
      if (!target) throw roleError(404, `未知岗位：${roleId}`, { code: 'roles.role-unknown', values: { id: String(roleId ?? '') } })
      const merged = { ...(target.provenance ?? {}), ...(isObject(patch) ? patch : {}) }
      target.provenance = normalizeProvenance(merged, target.provenance?.source ?? target.source)
      target.updatedAt = at
      return target
    })
    return this._roleView(role)
  }

  async confirmRoleBilling(roleId, input = {}, { actor = null } = {}) {
    this.ensureLoaded()
    if (this._builtin(roleId)) {
      throw roleError(409, '内置岗位没有生成计费', { code: 'roles.builtin-readonly' })
    }
    const at = new Date().toISOString()
    const changed = await this.atomic(state => {
      const role = state.roles.find(item => item.id === roleId)
      if (!role) throw roleError(404, `未知岗位：${roleId}`, { code: 'roles.role-unknown', values: { id: String(roleId ?? '') } })
      if (!isObject(role.billing) || role.billing.status === 'confirmed') return { role, changed: false }
      const collaborationId = textOf(input.collaborationId) || textOf(role.billing.collaborationId)
        || textOf(role.provenance?.collaborationId)
      const planId = textOf(input.planId) || textOf(role.billing.planId)
      role.billing = {
        ...role.billing,
        status: 'confirmed',
        ...(collaborationId ? { collaborationId } : {}),
        ...(planId ? { planId } : {}),
        confirmedAt: at,
        confirmedBy: actor ?? null,
      }
      role.updatedAt = at
      this._roleAudit(role, 'billing', '确认生成计费归属', actor, at)
      return { role, changed: true }
    })
    return { ...this._roleView(changed.role), ...(changed.changed ? {} : { unchanged: true }) }
  }

  async discardRoleDraft(roleId, { actor = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(state => {
      const index = state.roles.findIndex(item => item.id === roleId)
      if (index < 0) return { discarded: false, id: roleId }
      const role = state.roles[index]
      if (role.status !== 'draft') return { discarded: false, id: roleId, status: role.status }
      state.roles.splice(index, 1)
      return { discarded: true, id: roleId, actor: actor ?? null, at }
    }).then(result => ({ discarded: result.discarded, id: result.id }))
  }

  async saveRoleDraft(roleId, input = {}, { actor = null } = {}) {
    this.ensureLoaded()
    const normalized = normalizeRoleContent(input.content ?? input)
    if (normalized.errors.length) throw roleError(400, normalized.errors.join('；'), { code: 'roles.name-required' })
    const at = new Date().toISOString()
    return this.atomic(state => {
      const role = state.roles.find(item => item.id === roleId)
      if (!role) {
        if (this._builtin(roleId)) throw roleError(409, '内置岗位不可修改；请先「以此创建岗位」', { code: 'roles.builtin-readonly' })
        throw roleError(404, `未知岗位：${roleId}`, { code: 'roles.role-unknown', values: { id: String(roleId ?? '') } })
      }
      if (role.status === 'removed') throw roleError(409, '岗位已移除，不能再保存修订', { code: 'roles.role-removed' })
      const baseVersion = input.baseVersion === undefined ? role.currentVersion : Math.max(0, Number(input.baseVersion) || 0)
      if (role.status === 'draft') {
        role.draft = { baseVersion: 0, content: normalized.content, updatedAt: at, updatedBy: actor ?? null,
          note: cleanText(input.note, ROLE_LIMITS.note, [], 'note') }
        role.updatedAt = at
        this._roleAudit(role, 'draft', '更新岗位草案', actor, at)
        return role
      }
      role.draft = { baseVersion, content: normalized.content, updatedAt: at, updatedBy: actor ?? null,
        note: cleanText(input.note, ROLE_LIMITS.note, [], 'note') }
      role.updatedAt = at
      this._roleAudit(role, 'draft', `保存基于 v${baseVersion} 的修订草案`, actor, at)
      return role
    }).then(role => this._roleView(role))
  }

  async publishRoleVersion(roleId, input = {}, { actor = null } = {}) {
    this.ensureLoaded()
    if (this._builtin(roleId)) {
      throw roleError(409, '内置岗位不可修改；请先「以此创建岗位」', { code: 'roles.builtin-readonly' })
    }
    const normalized = normalizeRoleContent(input.content ?? input)
    if (normalized.errors.length) throw roleError(400, normalized.errors.join('；'), { code: 'roles.name-required' })
    const at = new Date().toISOString()
    let unchanged = false
    const view = await this.atomic(state => {
      const role = state.roles.find(item => item.id === roleId)
      if (!role) throw roleError(404, `未知岗位：${roleId}`, { code: 'roles.role-unknown', values: { id: String(roleId ?? '') } })
      if (role.status === 'removed') throw roleError(409, '岗位已移除，不能发布新版本', { code: 'roles.role-removed' })
      if (role.status === 'disabled') throw roleError(409, '岗位已停用：先恢复启用，再发布新版本', { code: 'roles.role-disabled' })
      const current = Number(role.currentVersion ?? 0)
      const expected = input.expectedVersion === undefined || input.expectedVersion === null
        ? (role.draft?.baseVersion ?? current) : Number(input.expectedVersion)
      if (!Number.isInteger(expected) || expected !== current) {
        throw roleError(409, `岗位版本已变（当前 v${current}）：请刷新最新版本，核对差异后重新确认`,
          { code: 'roles.version-conflict', values: { current: String(current) } })
      }
      if (current === 0) {
        if (this._customActiveCount() >= ROLE_LIMIT) {
          throw roleError(409, `自定义正式岗位已达上限（${ROLE_LIMIT}）：可保留草案或停用/移除旧岗位`,
            { code: 'roles.limit-reached', values: { max: ROLE_LIMIT } })
        }
        const version = { version: 1, digest: digestOf(normalized.content), content: normalized.content, createdAt: at,
          createdBy: actor ?? null, note: cleanText(input.note, ROLE_LIMITS.note, [], 'note') }
        role.versions = [version]
        role.currentVersion = 1
        role.status = 'active'
        delete role.draft
        role.updatedAt = at
        this._roleAudit(role, 'publish', '发布岗位 v1', actor, at)
        return role
      }
      const currentEntry = (role.versions ?? []).find(version => Number(version.version) === current)
      if (currentEntry && currentEntry.digest === digestOf(normalized.content)) {
        unchanged = true
        delete role.draft
        role.updatedAt = at
        return role
      }
      const nextVersion = current + 1
      role.versions = [...(role.versions ?? []), { version: nextVersion, digest: digestOf(normalized.content),
        content: normalized.content, createdAt: at, createdBy: actor ?? null,
        note: cleanText(input.note, ROLE_LIMITS.note, [], 'note') }]
      role.currentVersion = nextVersion
      delete role.draft
      role.updatedAt = at
      this._roleAudit(role, 'publish', `发布岗位 v${nextVersion}`, actor, at)
      return role
    })
    const viewOut = this._roleView(view)
    return unchanged ? { ...viewOut, unchanged: true } : viewOut
  }

  _impact(role) {
    const instances = this._instancesOf(role.id)
    const openInstances = instances.filter(instance => !['exited'].includes(instance.status))
    const allTasks = instances.flatMap(instance => (instance.tasks ?? []).map(task => ({
      ...task,
      instanceId: instance.id,
      instanceName: instance.name,
      instanceStatus: instance.status,
      instanceRoleVersion: instance.roleVersion,
      goalId: instance.scope?.goalId ?? null,
    })))
    const taskWeight = { active: 0, waiting: 1, ready: 2 }
    const tasks = allTasks.filter(task => OPEN_TASK_STATUSES.includes(task.status)).map(task => ({
      id: task.id,
      title: task.title,
      status: task.status,
      waitingReason: task.waitingReason ?? '',
      ticketId: task.ticketId ?? null,
      instanceId: task.instanceId,
      instanceName: task.instanceName ?? '',
      instanceStatus: task.instanceStatus,
      instanceRoleVersion: task.instanceRoleVersion,
      goalId: task.goalId,
      updatedAt: task.updatedAt ?? null,
    })).sort((left, right) => (taskWeight[left.status] ?? 9) - (taskWeight[right.status] ?? 9)
      || String(left.id).localeCompare(String(right.id)))
    const byStatus = INSTANCE_STATUSES.reduce((acc, key) => {
      acc[key] = instances.filter(instance => instance.status === key).length
      return acc
    }, {})
    const alternatives = [...builtinRoles(), ...this.state.roles]
      .filter(item => item.id !== role.id && item.status === 'active')
      .map(item => {
        const view = this._roleView(item)
        return { id: view.id, name: view.name, workType: view.workType, source: view.source, summary: view.summary }
      })
    alternatives.sort((left, right) => Number(right.workType === role.workType) - Number(left.workType === role.workType)
      || left.name.localeCompare(right.name))
    return {
      roleId: role.id,
      roleVersion: Number(role.currentVersion ?? 0),
      instances: instances.map(instance => ({ id: instance.id, name: instance.name, status: instance.status,
        goalId: instance.scope?.goalId ?? null, roleVersion: instance.roleVersion })),
      tasks,
      counts: {
        instances: instances.length,
        activeInstances: openInstances.length,
        byStatus,
        openTasks: allTasks.filter(task => OPEN_TASK_STATUSES.includes(task.status)).length,
        inFlightTasks: tasks.filter(task => task.status === 'active' || task.status === 'ready').length,
        waitingTasks: tasks.filter(task => task.status === 'waiting').length,
        drafts: (this.state.roles ?? []).filter(item => item.id === role.id && item.status === 'draft').length,
      },
      alternatives: alternatives.slice(0, 6),
      defaultsAffected: [],
    }
  }

  roleImpact(roleId, action = 'disable') {
    this.ensureLoaded()
    const role = this._requireRole(roleId)
    if (role.source === 'builtin') throw roleError(409, '内置岗位不可停用或移除', { code: 'roles.builtin-readonly' })
    if (role.status === 'removed') throw roleError(409, '岗位已移除', { code: 'roles.role-removed' })
    return { action, ...this._impact(role) }
  }

  async previewRoleVersion(roleId, input = {}) {
    this.ensureLoaded()
    const role = this._requireRole(roleId)
    const normalized = normalizeRoleContent(input.content ?? input)
    const baseVersion = input.baseVersion === undefined ? role.currentVersion : Number(input.baseVersion)
    const baseEntry = (role.versions ?? []).find(version => Number(version.version) === Number(baseVersion))
    const base = baseEntry?.content ?? role.draft?.content ?? {}
    const diff = contentDiff(base, normalized.content)
    const currentVersion = Number(role.currentVersion ?? 0)
    const currentEntry = (role.versions ?? []).find(version => Number(version.version) === currentVersion)
    const contentDigest = digestOf(normalized.content)
    const sameContent = Boolean(currentEntry && currentEntry.digest === contentDigest)
    const nextVersion = currentVersion === 0 ? 1 : (sameContent ? currentVersion : currentVersion + 1)
    const impact = this._impact(role)
    const wantedSkills = new Set(normalized.content.skills.map(skill => skill.toLowerCase()))
    const similarRoles = [...builtinRoles(), ...this.state.roles]
      .filter(item => item.id !== role.id && item.status === 'active')
      .map(item => {
        const view = this._roleView(item)
        const other = view.current?.content ?? view.draft?.content ?? {}
        const otherSkills = new Set((other.skills ?? []).map(skill => skill.toLowerCase()))
        const shared = [...wantedSkills].filter(skill => otherSkills.has(skill))
        const score = (other.workType === normalized.content.workType ? 1 : 0) + shared.length
        return { id: view.id, name: view.name, workType: view.workType, source: view.source, score,
          reason: [other.workType === normalized.content.workType ? '同工作类型' : '', shared.length ? `共同技能：${shared.slice(0, 3).join(' / ')}` : '']
            .filter(Boolean).join(' · ') }
      })
      .filter(item => item.score > 0)
      .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))
      .slice(0, 3)
    return {
      valid: normalized.errors.length === 0,
      errors: normalized.errors,
      dropped: normalized.dropped,
      truncated: normalized.truncated,
      diff,
      impact,
      freeze: {
        autoUpgrade: false,
        currentVersion,
        nextVersion,
        unchanged: sameContent,
        instances: impact.instances.map(instance => ({ ...instance })),
        note: '发布新版本只追加不可变版本，旧实例与历史任务继续冻结原版本，不会自动升级；需要变更请显式替换/改派实例。',
      },
      similarRoles,
      baseVersion: Number(baseVersion),
      ...(normalized.errors.length ? {} : { content: normalized.content }),
    }
  }

  async disableRole(roleId, /** @type {any} */ { confirm = false, expectedVersion, actor = null } = {}) {
    this.ensureLoaded()
    if (this._builtin(roleId)) throw roleError(409, '内置岗位不可停用；可改用其他岗位或移除自定义岗位', { code: 'roles.builtin-readonly' })
    const at = new Date().toISOString()
    return this.atomic(state => {
      const role = state.roles.find(item => item.id === roleId)
      if (!role) throw roleError(404, `未知岗位：${roleId}`, { code: 'roles.role-unknown', values: { id: String(roleId ?? '') } })
      if (role.status === 'removed') throw roleError(409, '岗位已移除', { code: 'roles.role-removed' })
      if (expectedVersion !== undefined && expectedVersion !== null && Number(expectedVersion) !== Number(role.currentVersion ?? 0)) {
        throw roleError(409, `岗位版本已变（当前 v${Number(role.currentVersion ?? 0)}）：请刷新影响预览后重新确认`,
          { code: 'roles.version-conflict', values: { current: String(Number(role.currentVersion ?? 0)) } })
      }
      if (role.status === 'disabled') return role
      if (role.status !== 'active' && role.status !== 'draft') {
        throw roleError(409, `岗位状态 ${role.status} 不能停用`, { code: 'roles.role-not-active' })
      }
      if (!confirm) {
        const impact = this._impact(role)
        throw roleError(409, `停用岗位前请确认影响：${impact.counts.activeInstances} 个在用实例、${impact.counts.inFlightTasks} 个在飞任务`,
          { code: 'roles.confirm-required', values: { instances: String(impact.counts.activeInstances),
            tasks: String(impact.counts.inFlightTasks) } })
      }
      role.status = 'disabled'
      role.updatedAt = at
      this._roleAudit(role, 'disable', '停用岗位', actor, at)
      return role
    }).then(role => this._roleView(role))
  }

  async enableRole(roleId, { actor = null } = {}) {
    this.ensureLoaded()
    if (this._builtin(roleId)) throw roleError(409, '内置岗位始终可用', { code: 'roles.builtin-readonly' })
    const at = new Date().toISOString()
    return this.atomic(state => {
      const role = state.roles.find(item => item.id === roleId)
      if (!role) throw roleError(404, `未知岗位：${roleId}`, { code: 'roles.role-unknown', values: { id: String(roleId ?? '') } })
      if (role.status === 'removed') throw roleError(409, '岗位已移除，不能恢复启用', { code: 'roles.role-removed' })
      if (role.status === 'active') return role
      if (role.status !== 'disabled') throw roleError(409, `岗位状态 ${role.status} 不能直接启用`, { code: 'roles.role-not-active' })
      if (this._customActiveCount() >= ROLE_LIMIT) {
        throw roleError(409, `自定义正式岗位已达上限（${ROLE_LIMIT}）`, { code: 'roles.limit-reached', values: { max: ROLE_LIMIT } })
      }
      role.status = 'active'
      role.updatedAt = at
      this._roleAudit(role, 'enable', '恢复启用岗位', actor, at)
      return role
    }).then(role => this._roleView(role))
  }

  async removeRole(roleId, /** @type {any} */ { confirm = false, expectedVersion, actor = null } = {}) {
    this.ensureLoaded()
    if (this._builtin(roleId)) throw roleError(409, '内置岗位不可移除', { code: 'roles.builtin-readonly' })
    const at = new Date().toISOString()
    const result = await this.atomic(state => {
      const role = state.roles.find(item => item.id === roleId)
      if (!role) throw roleError(404, `未知岗位：${roleId}`, { code: 'roles.role-unknown', values: { id: String(roleId ?? '') } })
      if (expectedVersion !== undefined && expectedVersion !== null && Number(expectedVersion) !== Number(role.currentVersion ?? 0)) {
        throw roleError(409, `岗位版本已变（当前 v${Number(role.currentVersion ?? 0)}）：请刷新影响预览后重新确认`,
          { code: 'roles.version-conflict', values: { current: String(Number(role.currentVersion ?? 0)) } })
      }
      if (role.status === 'removed') return { role, impact: this._impact(role), changed: false }
      if (!confirm) {
        const impact = this._impact(role)
        throw roleError(409, `移除岗位前请确认影响：${impact.counts.activeInstances} 个在用实例、${impact.counts.inFlightTasks} 个在飞任务`,
          { code: 'roles.confirm-required', values: { instances: String(impact.counts.activeInstances),
            tasks: String(impact.counts.inFlightTasks) } })
      }
      const impact = this._impact(role)
      role.status = 'removed'
      role.updatedAt = at
      this._roleAudit(role, 'remove', '移除岗位（历史版本与实例保留）', actor, at)
      for (const instance of state.instances.filter(item => item.roleId === roleId && item.status !== 'exited')) {
        instance.status = 'needs-reassignment'
        instance.updatedAt = at
        instance.events = [...(instance.events ?? []), { at, kind: 'role-removed',
          text: `岗位 ${roleId} 已移除：实例待改派；历史任务与 Run 保留` }].slice(-50)
      }
      return { role, impact, changed: true }
    })
    return { role: this._roleView(result.role), impact: result.impact, changed: result.changed }
  }

  async importLegacyBots(bots = [], { actor = null } = {}) {
    this.ensureLoaded()
    const list = Array.isArray(bots) ? bots.filter(isObject) : []
    let imported = 0
    let drafts = 0
    let skipped = 0
    let overLimit = 0
    const existing = new Set(this.state.roles.map(role => role.legacyBotId).filter(Boolean))
    for (const bot of list) {
      const botId = textOf(bot.id)
      if (!botId || existing.has(botId)) { skipped += 1; continue }
      const content = normalizeRoleContent({
        name: bot.name || botId,
        summary: bot.description ?? '',
        workType: bot.deliverable === 'change' ? 'development' : 'other',
        responsibilities: bot.whenToUse ?? '',
        skills: bot.skills?.prefer ?? [],
        prompt: typeof bot.prompt?.role === 'string' ? bot.prompt.role : typeof bot.prompt === 'string' ? bot.prompt : '',
        delivery: bot.deliverable === 'change' ? '交付代码改动与可核对结果。'
          : bot.deliverable === 'report' ? '交付报告与结论。' : '交付可核对结果。',
        backend: bot.backend ?? '',
        model: bot.model,
      }).content
      const draft = this._customActiveCount() >= ROLE_LIMIT
      if (draft && this._draftCount() >= ROLE_DRAFT_LIMIT) { overLimit += 1; continue }
      try {
        await this.createRole({ content, source: 'legacy-bot', legacyBotId: botId, draft,
          note: `映射自旧 Bot ${botId}` }, { actor })
      } catch (error) {
        if (error?.i18n?.code === 'roles.duplicate-role') { skipped += 1; existing.add(botId); continue }
        throw error
      }
      existing.add(botId)
      if (draft) drafts += 1
      else imported += 1
    }
    return { imported, drafts, skipped, overLimit }
  }

  _instanceSummary(instance) {
    const role = this._role(instance.roleId)
    return {
      id: instance.id,
      name: instance.name,
      roleId: instance.roleId,
      roleVersion: instance.roleVersion,
      roleName: role?.versions?.find(v => Number(v.version) === Number(instance.roleVersion))?.content?.name
        ?? role?.draft?.content?.name ?? instance.roleId,
      roleStatus: role?.status ?? 'missing',
      status: instance.status,
      scope: instance.scope ?? {},
      backend: instance.backend,
      model: instance.model ?? null,
      createdAt: instance.createdAt,
      updatedAt: instance.updatedAt,
      taskCounts: (instance.tasks ?? []).reduce((acc, task) => {
        acc[task.status] = (acc[task.status] ?? 0) + 1
        return acc
      }, {}),
    }
  }

  _buildInstance(state, { role, version, input, actor, at }) {
    const content = version.content
    const contentBackend = textOf(content.backend)
    const backendRaw = textOf(input.backend) || contentBackend || 'dsh'
    const backend = backendRaw.toLowerCase()
    if (!BOT_BACKENDS.includes(backend)) {
      throw roleError(400, `后端只能是 ${BOT_BACKENDS.join(' / ')}`, { code: 'roles.invalid-backend', values: { backend } })
    }
    const name = cleanText(input.name, ROLE_LIMITS.instanceName, [], 'name') || content.name
    const goalId = textOf(input.goalId ?? input.scope?.goalId)
    const collaborationId = textOf(input.collaborationId ?? input.scope?.collaborationId)
    if (!goalId && !collaborationId) {
      throw roleError(400, '实例必须归属一个目标或协同（scope）', { code: 'roles.scope-required' })
    }
    const scope = { ...(goalId ? { goalId } : {}), ...(collaborationId ? { collaborationId } : {}) }
    const model = cleanModel(input.model, []) ?? content.model ?? null
    const id = nextId('A', state.nextInstance)
    state.nextInstance += 1
    const status = input.status === 'idle' ? 'idle' : 'planned'
    const effectiveBrief = {
      roleId: role.id,
      roleVersion: Number(version.version),
      roleDigest: version.digest,
      roleName: content.name,
      roleSummary: content.summary,
      workType: content.workType,
      responsibilities: content.responsibilities,
      scenarios: content.scenarios,
      skills: content.skills,
      norms: content.norms,
      prompt: content.prompt,
      delivery: content.delivery,
      dataScope: content.dataScope,
      instanceId: id,
      instanceName: name,
      scope,
      backend,
      model,
      permissions: { note: '工具、数据与动作许可由执行许可控制；实例记录不自行授予权限' },
      source: { kind: 'role-version', roleId: role.id, roleVersion: Number(version.version), digest: version.digest },
      frozenAt: at,
    }
    const instance = {
      id,
      name,
      roleId: role.id,
      roleVersion: Number(version.version),
      scope,
      status,
      backend,
      model,
      effectiveBrief,
      tasks: [],
      runs: [],
      events: [{ at, kind: 'created', text: `创建实例并冻结岗位 ${role.id}@v${version.version}`,
        actor: actor ?? null }],
      ...(input.handoffFrom ? { handoffFrom: input.handoffFrom } : {}),
      ...(input.handoff ? { handoff: input.handoff } : {}),
      ...(input.handoffPackageRef ? { handoffPackageRef: input.handoffPackageRef } : {}),
      ownershipEpoch: Number.isInteger(input.ownershipEpoch) ? input.ownershipEpoch : 0,
      ...(input.budget !== undefined ? { budget: input.budget } : {}),
      ...(textOf(input.idempotencyKey) ? { idempotencyKey: textOf(input.idempotencyKey) } : {}),
      createdAt: at,
      updatedAt: at,
      createdBy: actor ?? null,
    }
    state.instances.push(instance)
    return instance
  }

  async createInstance(input = {}, { actor = null } = {}) {
    this.ensureLoaded()
    const role = this._requireRole(input.roleId)
    if (role.status !== 'active') {
      const code = role.status === 'disabled' ? 'roles.role-disabled' : role.status === 'removed' ? 'roles.role-removed' : 'roles.role-not-active'
      throw roleError(409, `岗位 ${role.id} 当前为 ${role.status}，不能创建新实例`, { code })
    }
    const versionNumber = input.roleVersion === undefined || input.roleVersion === null || input.roleVersion === ''
      ? role.currentVersion : Number(input.roleVersion)
    const version = this._versionOf(role, versionNumber)
    if (!version) {
      throw roleError(409, `岗位 ${role.id} 没有版本 v${String(input.roleVersion ?? '')}`, { code: 'roles.version-missing', values: { version: String(input.roleVersion ?? '') } })
    }
    const at = new Date().toISOString()
    const idempotencyKey = textOf(input.idempotencyKey)
    return this.atomic(state => {
      if (idempotencyKey) {
        const existing = state.instances.find(instance => instance.idempotencyKey === idempotencyKey)
        if (existing) return existing
      }
      return this._buildInstance(state, { role, version, input: { ...input, ...(idempotencyKey ? { idempotencyKey } : {}) }, actor, at })
    })
  }

  _findTask(instance, taskId) {
    const task = (instance.tasks ?? []).find(item => item.id === taskId)
    if (!task) throw roleError(404, `未知任务：${taskId}`, { code: 'roles.task-unknown', values: { id: String(taskId ?? '') } })
    return task
  }

  _pushInstanceEvent(instance, kind, text, at, actor) {
    instance.events = [...(instance.events ?? []), { at, kind, text, actor: actor ?? null }].slice(-50)
    instance.updatedAt = at
  }

  _syncInstanceState(instance) {
    if (['exited', 'needs-reassignment', 'handoff'].includes(instance.status)) return
    const tasks = instance.tasks ?? []
    if (tasks.some(task => task.status === 'active')) instance.status = 'running'
    else if (tasks.some(task => task.status === 'waiting')) instance.status = 'waiting'
    else if (instance.status === 'running' || instance.status === 'waiting') instance.status = 'idle'
  }

  _roleActiveForWork(instance) {
    const role = this._role(instance.roleId)
    if (!role || role.status !== 'active') {
      const status = role?.status ?? 'missing'
      const code = status === 'disabled' ? 'roles.role-disabled' : status === 'removed' ? 'roles.role-removed' : 'roles.role-not-active'
      throw roleError(409, `岗位 ${instance.roleId} 当前为 ${status}，不能为该实例创建新任务或 Run`, { code })
    }
    return role
  }

  /** 所有实例写入动作统一校验当前身份：已退出/被撤销写入权的旧身份与过期所有权代号一律 409。 */
  _assertInstanceWritable(instance, payload = {}) {
    if (['exited', 'needs-reassignment'].includes(instance.status) || instance.writeRevokedAt) {
      throw roleError(409, `实例身份 ${instance.id} 已退出或停止，不能写入`, { code: 'roles.instance-revoked', values: { instance: instance.id } })
    }
    if (payload.expectedEpoch !== undefined && payload.expectedEpoch !== null && Number(payload.expectedEpoch) !== Number(instance.ownershipEpoch ?? 0)) {
      throw roleError(409, '实例所有权代号已推进，旧身份不能写入', { code: 'roles.stale-owner', values: { instance: instance.id } })
    }
  }

  /** 绑定交接包引用到新增实例（协调者旧实例已退出等生产路径）。 */
  async bindHandoffPackage(instanceId, packageRef) {
    this.ensureLoaded()
    if (!packageRef?.packageId || !packageRef?.digest) {
      throw roleError(400, '交接包引用不完整', { code: 'handoff.missing-field', values: { field: 'packageRef', errors: ['packageRef'] } })
    }
    const at = new Date().toISOString()
    return this.atomic(async state => {
      const instance = state.instances.find(item => item.id === instanceId)
      if (!instance) throw roleError(404, `未知 Agent 实例：${instanceId}`, { code: 'roles.instance-unknown', values: { id: String(instanceId ?? '') } })
      instance.handoffPackageRef = { packageId: String(packageRef.packageId), packageVersion: Number(packageRef.packageVersion ?? 1), digest: String(packageRef.digest) }
      instance.handoff = { ...(instance.handoff && typeof instance.handoff === 'object' ? instance.handoff : {}), packageRef: instance.handoffPackageRef }
      instance.updatedAt = at
      return instance
    })
  }

  /** 继任者首次加载交接包时接管所有权一次：推进代号并撤销原身份写入；重复加载不重复推进。 */
  async claimHandoffOwnership(instanceId, { packageId = '', fromInstanceId = '', epoch = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    return this.atomic(async state => {
      const instance = state.instances.find(item => item.id === instanceId)
      if (!instance) throw roleError(404, `未知 Agent 实例：${instanceId}`, { code: 'roles.instance-unknown', values: { id: String(instanceId ?? '') } })
      if (['exited', 'needs-reassignment'].includes(instance.status) || instance.writeRevokedAt) {
        throw roleError(409, `实例身份 ${instance.id} 已退出或停止，不能写入`, { code: 'roles.instance-revoked', values: { instance: instance.id } })
      }
      if (packageId && instance.loadedHandoffPackageId === packageId) return { instance, advanced: false, previous: null }
      const floor = Number(epoch ?? instance.ownershipEpoch ?? 0)
      const next = Math.max(Number(instance.ownershipEpoch ?? 0), Number.isFinite(floor) ? floor : 0) + 1
      instance.ownershipEpoch = next
      if (packageId) instance.loadedHandoffPackageId = packageId
      instance.handoffLoadedAt = at
      let previous = null
      if (fromInstanceId && fromInstanceId !== instanceId) {
        const old = state.instances.find(item => item.id === fromInstanceId)
        if (old) {
          if (!old.writeRevokedAt) old.writeRevokedAt = at
          if (Number(old.ownershipEpoch ?? 0) < next) old.ownershipEpoch = next
          old.updatedAt = at
          previous = old
        }
      }
      instance.updatedAt = at
      this._pushInstanceEvent(instance, 'handoff-loaded', `加载交接包 ${packageId} 并接管所有权（代号 ${next}）`, at, null)
      return { instance, advanced: true, previous }
    })
  }

  async instanceAction(instanceId, action, payload = {}, { actor = null } = {}) {
    this.ensureLoaded()
    const at = new Date().toISOString()
    /** @type {{ packageId?: string | null }} */
    const appendedPackage = { packageId: null }
    try {
      return await this.atomic(async state => {
      const instance = state.instances.find(item => item.id === instanceId)
      if (!instance) throw roleError(404, `未知 Agent 实例：${instanceId}`, { code: 'roles.instance-unknown', values: { id: String(instanceId ?? '') } })
      if (INSTANCE_WRITE_ACTIONS.includes(action)) this._assertInstanceWritable(instance, isObject(payload) ? payload : {})
      if (action === 'activate') {
        const role = this._role(instance.roleId)
        if (!role || role.status !== 'active') {
          const status = role?.status ?? 'missing'
          throw roleError(409, `岗位 ${instance.roleId} 当前为 ${status}，实例不能激活`, { code: 'roles.role-not-active' })
        }
        if (instance.status === 'exited' || instance.status === 'needs-reassignment') {
          throw roleError(409, `实例状态 ${instance.status} 不能激活`, { code: 'roles.instance-state-invalid' })
        }
        if (instance.status === 'planned') {
          instance.status = 'idle'
          this._pushInstanceEvent(instance, 'activated', '实例进入在岗待命', at, actor)
        }
        return instance
      }
      if (action === 'scope.bind') {
        if (instance.status === 'exited' || instance.status === 'needs-reassignment') {
          throw roleError(409, `实例状态 ${instance.status} 不能变更归属`, { code: 'roles.instance-state-invalid' })
        }
        const goalId = textOf(payload.goalId)
        const collaborationId = textOf(payload.collaborationId)
        if (!goalId && !collaborationId) {
          throw roleError(400, '归属绑定缺少 goalId 或 collaborationId', { code: 'roles.name-required' })
        }
        const before = { goalId: instance.scope?.goalId ?? null, collaborationId: instance.scope?.collaborationId ?? null }
        const next = { goalId: goalId || before.goalId, collaborationId: collaborationId || before.collaborationId }
        if (next.goalId !== before.goalId || next.collaborationId !== before.collaborationId) {
          instance.scope = { ...(instance.scope ?? {}), ...next }
          if (isObject(instance.effectiveBrief) && isObject(instance.effectiveBrief.scope)) {
            instance.effectiveBrief = { ...instance.effectiveBrief, scope: { ...instance.effectiveBrief.scope, ...next } }
          }
          instance.updatedAt = at
          this._pushInstanceEvent(instance, 'scope-bound', `归属绑定到目标 ${next.goalId} / 协同 ${next.collaborationId}`, at, actor)
        }
        return instance
      }
      if (action === 'rename') {
        if (instance.status === 'exited' || instance.status === 'needs-reassignment') {
          throw roleError(409, `实例状态 ${instance.status} 不能改名`, { code: 'roles.instance-state-invalid' })
        }
        const name = cleanText(payload.name, ROLE_LIMITS.instanceName, [], 'name')
        if (!name) throw roleError(400, '实例名称不能为空', { code: 'roles.name-required' })
        if (name !== instance.name) {
          instance.name = name
          this._pushInstanceEvent(instance, 'renamed', `显示名改为「${name}」（身份与历史不变）`, at, actor)
        }
        return instance
      }
      if (action === 'task.add') {
        this._roleActiveForWork(instance)
        if (['exited', 'needs-reassignment', 'handoff'].includes(instance.status)) {
          throw roleError(409, `实例状态 ${instance.status} 不能再添加任务`, { code: 'roles.instance-state-invalid' })
        }
        const idempotencyKey = textOf(payload.idempotencyKey)
        if (idempotencyKey) {
          const existing = (instance.tasks ?? []).find(task => task.idempotencyKey === idempotencyKey)
          if (existing) return instance
        }
        const title = cleanText(payload.title, ROLE_LIMITS.taskTitle, [], 'title')
        if (!title) throw roleError(400, '任务标题不能为空', { code: 'roles.task-title-required' })
        const requested = payload.status === undefined ? 'ready' : String(payload.status)
        if (!TASK_STATUSES.includes(requested)) {
          throw roleError(400, `任务状态不合法：${requested}`, { code: 'roles.task-status-invalid', values: { status: requested } })
        }
        const task = {
          id: nextId('T', state.nextTask),
          title,
          status: requested,
          ...(textOf(payload.ticketId) ? { ticketId: textOf(payload.ticketId) } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(textOf(payload.waitingReason) ? { waitingReason: textOf(payload.waitingReason).slice(0, 500) } : {}),
          evidenceRefs: Array.isArray(payload.evidenceRefs)
            ? payload.evidenceRefs.map(ref => String(ref).trim()).filter(Boolean).slice(0, 12) : [],
          createdAt: at,
          updatedAt: at,
          createdBy: actor ?? null,
        }
        state.nextTask += 1
        instance.tasks = [...(instance.tasks ?? []), task]
        this._syncInstanceState(instance)
        this._pushInstanceEvent(instance, 'task-added', `添加任务 ${task.id}：${title}`, at, actor)
        return instance
      }
      if (action === 'task.update') {
        const task = this._findTask(instance, payload.taskId)
        if (payload.title !== undefined) {
          const title = cleanText(payload.title, ROLE_LIMITS.taskTitle, [], 'title')
          if (!title) throw roleError(400, '任务标题不能为空', { code: 'roles.task-title-required' })
          task.title = title
        }
        if (payload.status !== undefined) {
          const status = String(payload.status)
          if (!TASK_STATUSES.includes(status)) {
            throw roleError(400, `任务状态不合法：${status}`, { code: 'roles.task-status-invalid', values: { status } })
          }
          task.status = status
        }
        if (payload.waitingReason !== undefined) task.waitingReason = String(payload.waitingReason ?? '').trim().slice(0, 500)
        if (Array.isArray(payload.evidenceRefs)) {
          task.evidenceRefs = payload.evidenceRefs.map(ref => String(ref).trim()).filter(Boolean).slice(0, 12)
        }
        if (payload.ticketId !== undefined) {
          const ticketId = textOf(payload.ticketId)
          if (ticketId) task.ticketId = ticketId
          else delete task.ticketId
        }
        task.updatedAt = at
        this._syncInstanceState(instance)
        this._pushInstanceEvent(instance, 'task-updated', `更新任务 ${task.id} 为 ${task.status}`, at, actor)
        return instance
      }
      if (action === 'run.record') {
        this._roleActiveForWork(instance)
        const run = isObject(payload.run) ? { ...payload.run } : null
        if (!run || !textOf(run.id)) {
          throw roleError(400, '运行记录缺少 id', { code: 'roles.name-required' })
        }
        instance.runs = [...(instance.runs ?? []).filter(item => item?.id !== run.id), run].slice(-50)
        this._pushInstanceEvent(instance, 'run', `Run ${run.id} ${run.status ?? ''}`, at, actor)
        return instance
      }
      if (action === 'exit') {
        const open = (instance.tasks ?? []).filter(task => OPEN_TASK_STATUSES.includes(task.status))
        const openRuns = (instance.runs ?? []).filter(runInFlight)
        if (open.length || openRuns.length) {
          throw roleError(409, `实例仍有未收尾任务或运行（${open.length} 个任务、${openRuns.length} 个运行）：先完成交接或停止`,
            { code: 'roles.instance-busy', values: { tasks: String(open.length), runs: String(openRuns.length) } })
        }
        if (instance.status === 'exited') return instance
        instance.status = 'exited'
        instance.exitedAt = at
        instance.exitReason = cleanText(payload.reason, ROLE_LIMITS.reason, [], 'reason') || '人工退出'
        instance.ownershipEpoch = Number(instance.ownershipEpoch ?? 0) + 1
        instance.writeRevokedAt = at
        this._pushInstanceEvent(instance, 'exited', `实例退出：${instance.exitReason}`, at, actor)
        return instance
      }
      if (action === 'replace') {
        const requestKey = textOf(payload.requestId) || textOf(payload.idempotencyKey)
        const requestDigest = replaceRequestDigest(instance, payload)
        if (requestKey && instance.replaceRequestKey === requestKey && instance.replacedBy) {
          const conflict = instance.replaceRequestDigest
            ? instance.replaceRequestDigest !== requestDigest
            : (textOf(payload.reason) && instance.handoff?.reason && textOf(payload.reason) !== instance.handoff.reason)
          if (conflict) {
            throw roleError(409, '同一替换请求键已用于不同内容的替换', { code: 'roles.request-conflict', values: { key: requestKey } })
          }
          const successor = state.instances.find(item => item.id === instance.replacedBy)
          if (successor) return { instance: successor, previous: instance, handoff: instance.handoff }
        }
        if (instance.writeRevokedAt) {
          throw roleError(409, `实例身份 ${instance.id} 已退出或停止，不能写入`, { code: 'roles.instance-revoked', values: { instance: instance.id } })
        }
        if (payload.expectedEpoch !== undefined && payload.expectedEpoch !== null && Number(payload.expectedEpoch) !== Number(instance.ownershipEpoch ?? 0)) {
          throw roleError(409, '实例所有权代号已推进，旧身份不能写入', { code: 'roles.stale-owner', values: { instance: instance.id } })
        }
        const targetRoleId = textOf(payload.roleId) || instance.roleId
        const role = this._role(targetRoleId)
        if (!role || role.status !== 'active') {
          const status = role?.status ?? 'missing'
          const code = status === 'disabled' ? 'roles.role-disabled' : status === 'removed' ? 'roles.role-removed' : 'roles.role-not-active'
          throw roleError(409, `继任岗位 ${targetRoleId} 当前为 ${status}，不能创建继任实例`, { code })
        }
        if (instance.status === 'exited') {
          throw roleError(409, `实例状态 ${instance.status} 不能替换`, { code: 'roles.instance-state-invalid' })
        }
        if ((instance.tasks ?? []).some(task => task.status === 'active')
          || (instance.runs ?? []).some(runInFlight)) {
          throw roleError(409, '原实例仍有在飞任务或运行：先核对并收尾后再替换', { code: 'roles.instance-busy',
            values: { tasks: String((instance.tasks ?? []).filter(task => task.status === 'active').length),
              runs: String((instance.runs ?? []).filter(runInFlight).length) } })
        }
        const requestedVersion = payload.roleVersion === undefined || payload.roleVersion === null || payload.roleVersion === ''
          ? role.currentVersion : Number(payload.roleVersion)
        const version = this._versionOf(role, requestedVersion)
        if (!version) throw roleError(409, `岗位 ${role.id} 没有版本 v${String(payload.roleVersion ?? '')}`,
          { code: 'roles.version-missing', values: { version: String(payload.roleVersion ?? '') } })
        const openTasks = (instance.tasks ?? []).filter(task => OPEN_TASK_STATUSES.includes(task.status))
        const lastFinished = [...(instance.tasks ?? [])].reverse().find(task => ['succeeded', 'failed'].includes(task.status))
        const nextEpoch = Number(instance.ownershipEpoch ?? 0) + 1
        const authority = await this.handoffAuthorities({ instance, goalId: instance.scope?.goalId ?? null,
          collaborationId: instance.scope?.collaborationId ?? textOf(payload.collaborationId) ?? null,
          targetRoleId: role.id, targetRoleVersion: version.version, payload, nextEpoch, at,
          allowExitedFromInstance: instance.status === 'needs-reassignment' })
        if (authority?.staleFields?.length) {
          throw handoffError(409, `交接包来源已过期：${authority.staleFields.join(', ')}`,
            { code: 'handoff.stale', values: { field: authority.staleFields[0], fields: authority.staleFields, values: {} } })
        }
        const authorityBudget = isObject(authority?.budget) ? authority.budget : null
        const budgetSnapshot = authorityBudget ?? (isObject(instance.budget) && Array.isArray(instance.budget.reservations)
          ? { reservations: instance.budget.reservations, counts: { agentRuns: instance.budget.agentRuns ?? 0, tokens: instance.budget.tokens ?? 0 },
            limits: instance.budget.limits ?? {}, accountingHolds: instance.budget.accountingHolds ?? [] }
          : { reservations: [], counts: {}, limits: {}, accountingHolds: [] })
        const evidenceRefs = (Array.isArray(authority?.evidenceRefs) && authority.evidenceRefs.length
          ? authority.evidenceRefs
          : [...new Set((instance.tasks ?? []).flatMap(task => task.evidenceRefs ?? []))].map(ref => ({ ref, source: 'task' })))
          .map(entry => typeof entry === 'string' ? { ref: entry, source: 'task', verifiable: true }
            : { ...entry, verifiable: entry.verifiable === undefined ? true : entry.verifiable })
        const openItems = Array.isArray(authority?.openItems) && authority.openItems.length
          ? authority.openItems
          : openTasks.map(task => ({ kind: 'task', id: task.id, title: task.title, status: task.status,
            ticketId: task.ticketId ?? null, waitingReason: task.waitingReason ?? null }))
        const handoffCard = {
          from: instance.id,
          fromName: instance.name,
          fromRoleVersion: instance.roleVersion,
          toRoleId: role.id,
          toRoleName: version.content.name,
          toRoleVersion: version.version,
          at,
          reason: cleanText(payload.reason, ROLE_LIMITS.reason, [], 'reason') || '人工替换',
          oldStatus: instance.status,
          tasks: openTasks.map(task => ({ id: task.id, title: task.title, status: task.status,
            ticketId: task.ticketId ?? null, waitingReason: task.waitingReason ?? null })),
          latestResult: lastFinished ? { id: lastFinished.id, title: lastFinished.title, status: lastFinished.status,
            ticketId: lastFinished.ticketId ?? null, updatedAt: lastFinished.updatedAt ?? null } : null,
          unresolved: openTasks.filter(task => task.status === 'waiting' || task.status === 'ready')
            .map(task => ({ id: task.id, title: task.title, status: task.status })),
          evidenceRefs: [...new Set((instance.tasks ?? []).flatMap(task => task.evidenceRefs ?? []))],
          budget: instance.budget ?? null,
          inputVersion: instance.effectiveBrief?.roleVersion ?? instance.roleVersion,
          source: 'instance-replace',
        }
        const successor = this._buildInstance(state, {
          role,
          version,
          input: {
            goalId: instance.scope?.goalId,
            collaborationId: instance.scope?.collaborationId ?? (textOf(payload.collaborationId) || undefined),
            name: cleanText(payload.name, ROLE_LIMITS.instanceName, [], 'name') || `${instance.name}·继任`,
            backend: payload.backend ?? instance.backend,
            model: payload.model ?? instance.model,
            status: 'planned',
            handoffFrom: instance.id,
            handoff: handoffCard,
            handoffPackageRef: null,
            ownershipEpoch: nextEpoch,
            budget: instance.budget,
          },
          actor,
          at,
        })
        const baseContext = isObject(authority?.context) ? JSON.parse(JSON.stringify(authority.context)) : {
          tasks: openTasks.map(task => ({ id: task.id, title: task.title, status: task.status,
            ticketId: task.ticketId ?? null, waitingReason: task.waitingReason ?? null })),
          latestResult: lastFinished ? { id: lastFinished.id, title: lastFinished.title, status: lastFinished.status } : null,
        }
        const runIdsForHandoff = authority?.runIds ?? [...new Set((instance.runs ?? []).map(run => run?.id).filter(Boolean))]
        const bridgeDefaults = defaultHandoffBridge({
          permissions: baseContext.permissions ?? authority?.permissions ?? payload.permissions,
          budget: budgetSnapshot,
          runId: payload.runId ?? runIdsForHandoff[0] ?? instance.runs?.at?.(-1)?.id ?? null,
          packageId: payload.packageId ?? requestKey ?? undefined,
        })
        const defaultedContext = {
          ...baseContext,
          permissions: isObject(baseContext.permissions) ? baseContext.permissions : bridgeDefaults.permissions,
          bridge: {
            ...(isObject(baseContext.bridge) ? baseContext.bridge : {}),
            ...bridgeDefaults.bridge,
          },
        }
        const defaultedBudget = { ...budgetSnapshot, reservations: bridgeDefaults.reservations }
        const handoffPackage = buildHandoffPackage({
          ...(isObject(authority?.binding) ? authority.binding : {}),
          source: 'instance-replace',
          requestId: requestKey || undefined,
          idempotencyKey: requestKey ? `replace:${instance.id}:${requestKey}` : undefined,
          goalId: instance.scope?.goalId ?? authority?.goalId ?? null,
          collaborationId: (instance.scope?.collaborationId ?? textOf(payload.collaborationId)) || null,
          roleId: role.id, roleVersion: version.version,
          fromInstanceId: instance.id, toInstanceId: successor.id,
          ticketIds: authority?.ticketIds ?? [...new Set((instance.tasks ?? []).map(task => task.ticketId).filter(Boolean))],
          runIds: runIdsForHandoff,
          planId: authority?.planId ?? null, planRevision: authority?.planRevision ?? null,
          contractRevision: authority?.contractRevision ?? null, target: authority?.target ?? null,
          specDigest: authority?.specDigest ?? null, candidateCommit: authority?.candidateCommit ?? null,
          candidateTree: authority?.candidateTree ?? null,
          snapshotAt: at, sourceVersions: authority?.sourceVersions ?? { roles: state.nextInstance ?? 0 },
          completedFindings: authority?.completedFindings ?? [], decisions: authority?.decisions ?? [],
          openItems, evidenceRefs, budget: defaultedBudget, instanceBudget: instance.budget ?? null,
          context: defaultedContext,
          toOwnershipEpoch: nextEpoch,
          reason: cleanText(payload.reason, ROLE_LIMITS.reason, [], 'reason') || '人工替换',
        })
        const expected = isObject(payload.expected) ? payload.expected : null
        if (expected) {
          const liveCheck = checkHandoffFreshness(handoffPackage, expected)
          if (!liveCheck.ok) {
            throw handoffError(409, `交接包已过期：${liveCheck.staleFields[0]} 已变更，请重新生成`,
              { code: 'handoff.stale', values: { field: liveCheck.staleFields[0], fields: liveCheck.staleFields, ...liveCheck.values } })
          }
        }
        const storedPackage = await this.handoffPackages.append({ ...handoffPackage, toInstanceId: successor.id })
        appendedPackage.packageId = storedPackage && !storedPackage.duplicate ? storedPackage.packageId : null
        const packageRef = { packageId: storedPackage.packageId, packageVersion: storedPackage.packageVersion, digest: storedPackage.digest }
        successor.handoffPackageRef = packageRef
        successor.handoff = { ...handoffCard, packageRef }
        handoffCard.packageRef = packageRef
        handoffCard.digest = packageRef.digest
        handoffCard.packageVersion = packageRef.packageVersion
        successor.tasks = openTasks.map(task => ({ ...task, previousInstanceId: instance.id,
          handedOffTo: undefined, updatedAt: at }))
        for (const task of successor.tasks) delete task.handedOffTo
        instance.tasks = (instance.tasks ?? []).map(task => openTasks.some(open => open.id === task.id)
          ? { ...task, handedOffTo: successor.id, updatedAt: at } : task)
        instance.status = 'exited'
        instance.exitedAt = at
        instance.exitReason = handoffCard.reason
        instance.replacedBy = successor.id
        instance.handoff = handoffCard
        instance.ownershipEpoch = nextEpoch
        instance.writeRevokedAt = at
        instance.replaceRequestKey = requestKey || null
        instance.replaceRequestDigest = requestKey ? requestDigest : null
        instance.handoffPackageRef = packageRef
        this._pushInstanceEvent(instance, 'replaced', `由 ${successor.id} 接替：${handoffCard.reason}`, at, actor)
        this._pushInstanceEvent(successor, 'handoff', `从 ${instance.id} 接手 ${successor.tasks.length} 个任务`, at, actor)
        return { instance: successor, previous: instance, handoff: handoffCard }
      }
      throw roleError(400, `未知实例动作：${action}`, { code: 'roles.action-unknown', values: { action: String(action ?? '') } })
      })
    } catch (error) {
      if (appendedPackage.packageId && typeof this.handoffPackages?.discard === 'function') {
        await this.handoffPackages.discard(appendedPackage.packageId).catch(() => {})
      }
      throw error
    }
  }

  /** 供协调者替换在跨台账失败时恢复旧实例快照并移除未提交的继任实例。 */
  snapshotInstance(instanceId) {
    this.ensureLoaded()
    const instance = this.state?.instances?.find(item => item.id === instanceId)
    return instance ? JSON.parse(JSON.stringify(instance)) : null
  }

  /**
   * @param {{ instanceId?: string, successorId?: string, packageId?: string | null, snapshot?: any }} [options]
   */
  async revertReplace({ instanceId, successorId, packageId, snapshot } = {}) {
    this.ensureLoaded()
    return this.atomic(state => {
      const successorIndex = state.instances.findIndex(item => item.id === successorId)
      if (successorIndex >= 0) {
        const successor = state.instances[successorIndex]
        if ((successor.handoffPackageRef?.packageId ?? null) !== (packageId ?? null)) {
          throw roleError(409, '继任实例已绑定其他交接包，不能回滚替换', { code: 'roles.replace-conflict', values: { instance: successorId } })
        }
        state.instances.splice(successorIndex, 1)
      }
      const index = state.instances.findIndex(item => item.id === instanceId)
      if (index >= 0 && snapshot) state.instances[index] = JSON.parse(JSON.stringify(snapshot))
      return true
    })
  }

  /** 仅恢复既有实例快照（不删除实例）；用于失败接手时撤销所有权接管与写撤销标记。 */
  async restoreInstances(snapshots = []) {
    this.ensureLoaded()
    return this.atomic(state => {
      for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
        if (!snapshot?.id) continue
        const index = state.instances.findIndex(item => item.id === snapshot.id)
        if (index >= 0) state.instances[index] = JSON.parse(JSON.stringify(snapshot))
      }
      return true
    })
  }

  async discardInstance(instanceId, { packageId = null } = {}) {
    this.ensureLoaded()
    return this.atomic(state => {
      const index = state.instances.findIndex(item => item.id === instanceId)
      if (index < 0) return false
      const instance = state.instances[index]
      const boundPackageId = instance.handoffPackageRef?.packageId ?? null
      if (packageId && boundPackageId && boundPackageId !== packageId) {
        throw roleError(409, '实例已绑定其他交接包，不能清理', { code: 'roles.replace-conflict', values: { instance: instanceId } })
      }
      state.instances.splice(index, 1)
      return true
    })
  }

  _taskView(task, runtime) {
    const ticketId = textOf(task.ticketId)
    const ticket = ticketId && typeof runtime.ticket === 'function' ? runtime.ticket(ticketId) : null
    const runtimeRuns = ticketId && typeof runtime.runsForTicket === 'function' ? runtime.runsForTicket(ticketId) : []
    return {
      ...task,
      ...(ticketId ? { ticketId } : {}),
      ...(ticket ? { ticket } : {}),
      runs: runtimeRuns,
    }
  }

  instanceView(instance, runtime = {}) {
    if (!instance) return null
    const role = this._role(instance.roleId)
    const roleView = role ? this._roleView(role) : null
    const version = role ? (role.versions ?? []).find(item => Number(item.version) === Number(instance.roleVersion)) : null
    const roleStatus = role?.status ?? 'missing'
    const canRun = roleStatus === 'active' && !['exited', 'needs-reassignment'].includes(instance.status)
    const blockReason = roleStatus !== 'active'
      ? (roleStatus === 'disabled' ? '岗位已停用：不能新建任务或 Run；在飞项按当前许可收尾，需改派或恢复启用'
        : roleStatus === 'removed' ? '岗位已移除：实例待改派，历史保留'
          : roleStatus === 'draft' ? '岗位仍是草案，未采用'
            : '岗位定义缺失')
      : instance.status === 'exited' ? `实例已退出：${instance.exitReason ?? '无原因'}`
        : instance.status === 'needs-reassignment' ? '岗位已移除：实例待改派' : ''
    const tasks = (instance.tasks ?? []).map(task => this._taskView(task, runtime))
    const storedRuns = Array.isArray(instance.runs) ? instance.runs : []
    const runtimeRuns = tasks.flatMap(task => task.runs ?? [])
    const seen = new Set()
    const runs = [...storedRuns, ...runtimeRuns].filter(run => {
      const key = String(run?.id ?? `${run?.ticketId}:${run?.startedAt}`)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    const snapshotContent = version?.content ?? (role ? null : instance.effectiveBrief?.content)
    return {
      id: instance.id,
      name: instance.name,
      roleId: instance.roleId,
      roleVersion: instance.roleVersion,
      role: roleView ? {
        id: roleView.id, name: roleView.name, source: roleView.source, status: roleView.status,
        currentVersion: roleView.currentVersion, versionExists: Boolean(version), workType: roleView.workType,
        summary: roleView.summary, immutable: roleView.immutable,
      } : null,
      roleStatus,
      roleVersionSnapshot: version ? {
        version: Number(version.version), digest: version.digest, content: version.content,
        createdAt: version.createdAt, createdBy: version.createdBy,
      } : null,
      ...(role && !version ? { roleVersionMissing: true } : {}),
      scope: instance.scope ?? {},
      status: instance.status,
      backend: instance.backend,
      model: instance.model ?? null,
      effectiveBrief: instance.effectiveBrief ?? null,
      tasks,
      runs,
      handoff: instance.handoff ?? null,
      handoffPackageRef: instance.handoffPackageRef ?? instance.handoff?.packageRef ?? null,
      ownershipEpoch: Number(instance.ownershipEpoch ?? 0),
      writeRevokedAt: instance.writeRevokedAt ?? null,
      handoffFrom: instance.handoffFrom ?? null,
      handoffCard: instance.handoff ?? null,
      handoffOut: instance.handoffOut ?? null,
      replacedBy: instance.replacedBy ?? null,
      events: Array.isArray(instance.events) ? instance.events.slice(-50) : [],
      budget: instance.budget ?? null,
      canRun,
      blockReason,
      createdAt: instance.createdAt ?? null,
      updatedAt: instance.updatedAt ?? null,
      createdBy: instance.createdBy ?? null,
      exitedAt: instance.exitedAt ?? null,
      exitReason: instance.exitReason ?? null,
      ...(snapshotContent ? { roleContentAtCreation: instance.effectiveBrief?.content ?? snapshotContent } : {}),
    }
  }

  instancesView(query = {}, runtime = {}) {
    this.ensureLoaded()
    const goalFilter = textOf(query.goalId)
    const roleFilter = textOf(query.roleId)
    const statusFilter = textOf(query.status)
    const collabFilter = textOf(query.collaborationId)
    let list = this.state.instances.slice()
    if (goalFilter) list = list.filter(instance => instance.scope?.goalId === goalFilter)
    if (collabFilter) list = list.filter(instance => instance.scope?.collaborationId === collabFilter)
    if (roleFilter) list = list.filter(instance => instance.roleId === roleFilter)
    if (statusFilter) list = list.filter(instance => instance.status === statusFilter)
    list.sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
    const views = list.map(instance => this.instanceView(instance, runtime))
    const all = this.state.instances
    return {
      instances: views,
      counts: {
        total: all.length,
        ...INSTANCE_STATUSES.reduce((acc, key) => {
          acc[key] = all.filter(instance => instance.status === key).length
          return acc
        }, {}),
      },
      filters: { goalId: goalFilter || null, roleId: roleFilter || null, status: statusFilter || null,
        collaborationId: collabFilter || null },
    }
  }

  instanceDetail(id, runtime = {}) {
    this.ensureLoaded()
    return this.instanceView(this._requireInstance(id), runtime)
  }

  allInstances() {
    this.ensureLoaded()
    return this.state.instances.slice()
  }
}
