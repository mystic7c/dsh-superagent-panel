/**
 * Worker routing (P1/P3): which backend runs one Ticket, with which bot and deliverable.
 *
 * The old classifier read the first matching keyword in the title/body. That put "修复登录问题，先分析原因" into a
 * read-only analysis run and "实现搜索功能" into research, because the incidental word won over the request's actual
 * deliverable. Routing now answers three separate questions:
 *
 *   1. deliverable — does this Ticket owe a code change or a written report?
 *   2. work type — which label the panel shows and which gates/evidence apply.
 *
 * The backend is no longer chosen here: 1.5.0 dispatch picks the Bot, and the Bot names its own backend. Routing
 * keeps `defaultBackend`/`fallback` only for the preview and for the no-Bot fallback path.
 *
 * An explicit "只分析 / 不要修改 / read-only" still pins the deliverable to a report; an explicit change verb
 * (修复/实现/新增/…) wins over incidental analysis/research words, so a fix that also asks for a test or a web lookup is
 * still a code change.
 */

export const WORKER_BACKENDS = ['dsh', 'codex', 'claude']
export const WORK_TYPES = ['analysis', 'review', 'test', 'dev', 'docs', 'research', 'interactive']
export const ROUTE_PROFILES = ['read-only', 'write']
/**
 * 交付物类型 —— 这是"什么算交付"的唯一契约，Bot 声明它、执行器按它判定、不符合就停车：
 *
 *   change   改代码。必备：工作树有改动（之后过闸门、提交、推分支）。
 *   report   写文档。必备：正文非空；工作树零改动（改了就是越界）。
 *
 * 只有两类，因为对插件而言交付物只有两种物理形态：代码改动，或一份文档。分析报告与测试报告是同一类文档
 * （1.5.33 从这里删掉了 verification——"实测后才写结论"是文档怎么写出来的过程，不是另一种交付物；
 * 而且 `verification` 这个名字还和 `ticket.links.verification`（UAT 可达性证据）撞车）。
 *
 * 工单是否要求"动手实测"是工单的属性，由 `requiresExecutionOf` 从正文判定，作为一条附加判据挂在 report 上：
 * 正文说"登录 UAT、点击、提交审批"，就不能只读代码交一份"验收报告"。
 *
 * 判据必须能从 run 记录机械复核（工作树 diff / 最终文本 / 工具名）。任何主观判断都不许进这里：
 * 规则一旦含判断，"严格停车"就会误伤正常工单。类型只约束"交付什么、能不能碰工作树"，
 * 不约束 worker 能用哪些工具——后端解绑（1.5.32）。
 */
export const DELIVERABLES = ['change', 'report']
export const CAPABILITIES = ['edit', 'exec', 'web']

/** Work types that deliver a written report instead of a code change (no commit/push; Ticket ends `closed`). */
const REPORT_TYPES = new Set(['analysis', 'review', 'research', 'interactive'])

export const botOf = workType => REPORT_TYPES.has(workType) ? 'read-only' : 'write'
export const deliverableOf = workType => REPORT_TYPES.has(workType) ? 'report' : 'change'

/**
 * The operator explicitly wants a report, no matter which change words the request also contains. "先分析原因"
 * (analyze first) is not this: only words that forbid the edit ("只分析", "不要修改") pin the deliverable.
 *
 * A bare "只读" is NOT one of them: it is routinely a noun inside the requirement ("EBS 只读", "自建只读输入框",
 * "--verify 的只读检查"), and pinning the whole Ticket to a report because the request quotes such a phrase is the
 * exact misroute this rule now avoids (ticket tkt_e3c4b7ce8ddd4399: the quoted line "只有一次 EBS 只读" made a
 * BI-02 implementation request deliver a report). Only a read-only *activity* or an explicit edit ban counts.
 */
const READ_ONLY_INTENT = /(只(?:做|要|需)?(?:分析|调研|评估|阅读|看看|查看|梳理)|仅(?:做|需)?(?:分析|调研|评估|阅读|梳理)|本次(?:仅|只)?只读|只读(?:分析|审查|评审|梳理|调研|阅读|看看)|不要(?:修改|改动|动代码|改代码|实现)|无需(?:修改|改动)|不(?:修改|改|动)(?:任何)?代码|read[-\s]?only\s+(?:analysis|review|run)|no code changes?|do not (?:modify|change|edit)|analysis only)/iu

/** Explicit change verbs. Any one of them makes the deliverable a code change, whatever else the text says. */
const CHANGE_INTENT = /(修复|修正|修好|修一下|实现|新增|添加|增加|开发|构建|编写|改造|重构|接入|支持|优化|调整|加上|补上|补齐|落地|迁移|升级|替换|删除|移除|fix|implement|add|build|refactor|migrate|upgrade|support|replace|remove)/iu

/** The worker must reach the network / look up external documentation (not merely contain the word 搜索). */
const WEB_CAPABILITY = /(联网|上网|查(?:一下)?(?:资料|文档|官网|文档链接)|查阅(?:文档|资料)|搜索(?:一下)?(?:资料|文档|网页)|浏览器|官网|最新(?:版本|文档)|look up|search the web|browse|latest docs?|documentation link)/iu

/** The worker must run commands (tests, builds, repro scripts). */
const EXEC_CAPABILITY = /(测试|验证|回归|复现|单测|跑一遍|自测|编译|构建|执行|运行|命令|脚本|test|verify|regression|build|compile|run (?:the )?(?:tests?|build|command)|mvn|pnpm|npm)/iu

const DOCS_INTENT = /(文档|readme|注释|说明文档|documentation)/iu

/**
 * 工单要求"动手操作外部系统"（不是读代码就能回答）。这是"实测 vs 推理"唯一的文本信号，只对 report 生效：
 * 命中就意味着交付文档必须有执行证据（`checkDeliverable` 的 `requiresExecution`）。
 *
 * 刻意的窄：登录/点击/打开页面/界面操作/填表/提交审批/实测/UAT 环境里操作。两类不算：
 * 只是提到 "UAT" 这个词（"UAT 地址配错了"可以只读分析），以及动词后面跟着故障词（"登录失败"/"点击没反应"
 * 是 bug 描述，不是要你去点）。
 */
const SYMPTOM_AFTER = '(?!\\s*(?:失败|报错|异常|不了|不上|超时|没反应|无反应|问题|错误|bug))'
const ACTIVITY_INTENT = new RegExp('(?:登录|登入|点击|点一下|点点看|打开页面|打开界面|页面上|界面上|输入框|填写|录入'
  + '|保存草稿|提交审批)' + SYMPTOM_AFTER
  + '|(?:实际操作|手工|手动(?:操作|验证|实测|点|走)|实测|走一遍流程|UAT\\s*(?:环境|上|里|中))', 'iu')

/** First matching rule wins for a request that does not ask for a code change. */
/** @type {Array<[string, RegExp]>} */
const REPORT_RULES = [
  ['research', /(调研|查资料|查一下资料|搜索|搜一下|联网|浏览器|网页|官网|最新版本|文档链接|look up|search|browse|web)/iu],
  ['interactive', /(需要确认|请确认|待确认|先讨论|讨论一下|给个建议|你来决定|需要你决定|confirm)/iu],
  ['review', /(review|审查|评审|代码质量|检查代码|过一遍代码|code review)/iu],
  ['test', /(测试|验证|回归|复现|单测|跑一遍|自测|test|verify|regression)/iu],
  ['docs', DOCS_INTENT],
  ['analysis', /(分析|梳理|评估|方案|影响面|排查|定位|梳理一下|analy[sz]e|analysis|assess)/iu],
]

const textOf = ticket => `${ticket?.title ?? ''}\n${ticket?.body ?? ''}`

/** The Ticket asks for hands-on work (login, click, fill in, submit) rather than a read-only reading. */
export const requiresExecutionOf = ticket => ACTIVITY_INTENT.test(textOf(ticket))

/**
 * Classify one Ticket into the three dimensions routing cares about.
 *
 * @returns {{workType:string, deliverable:string, bot:string, capabilities:string[], explicitReadOnly:boolean,
 *   requiresExecution:boolean}}
 */
export function classifyIntent(ticket) {
  const text = textOf(ticket)
  const explicitReadOnly = READ_ONLY_INTENT.test(text)
  const change = !explicitReadOnly && CHANGE_INTENT.test(text)
  let workType
  if (explicitReadOnly) {
    workType = REPORT_RULES.find(([, pattern]) => pattern.test(text))?.[0] ?? 'analysis'
  } else if (change) {
    workType = 'dev'
  } else {
    workType = REPORT_RULES.find(([, pattern]) => pattern.test(text))?.[0] ?? 'dev'
  }
  const deliverable = explicitReadOnly ? 'report' : change ? 'change' : deliverableOf(workType)
  const capabilities = new Set()
  if (deliverable === 'change') capabilities.add('edit')
  if (WEB_CAPABILITY.test(text)) capabilities.add('web')
  if (EXEC_CAPABILITY.test(text)) capabilities.add('exec')
  return { workType, deliverable, bot: deliverable === 'report' ? 'read-only' : 'write',
    capabilities: CAPABILITIES.filter(capability => capabilities.has(capability)), explicitReadOnly,
    // 只有 report 需要这条：change 的"做过事"由工作树 diff 证明。
    requiresExecution: deliverable === 'report' && requiresExecutionOf(ticket) }
}

/** Classify one Ticket's work type from its title and body. Kept for callers that only need the type. */
export function classifyWorkType(ticket) {
  return classifyIntent(ticket).workType
}

/** Backends enabled today: the legacy single backend, or every listed `executor.workers.<backend>` not disabled. */
export function enabledBackends(config) {
  const executor = config?.executor ?? {}
  const legacy = WORKER_BACKENDS.includes(executor.workerBackend) ? executor.workerBackend : 'dsh'
  if (!executor.workers || typeof executor.workers !== 'object') return [legacy]
  const enabled = WORKER_BACKENDS.filter(backend =>
    Object.prototype.hasOwnProperty.call(executor.workers, backend) && executor.workers[backend]?.enabled !== false)
  return enabled.length ? enabled : [legacy]
}

/** Effective routing block: the enabled default backend and the fallback order, otherwise legacy-compatible defaults. */
export function effectiveRouting(config) {
  const enabled = enabledBackends(config)
  const executor = config?.executor ?? {}
  const raw = executor.routing && typeof executor.routing === 'object' ? executor.routing : {}
  const legacy = WORKER_BACKENDS.includes(executor.workerBackend) ? executor.workerBackend : 'dsh'
  const defaultBackend = enabled.includes(raw.defaultBackend) ? raw.defaultBackend
    : enabled.includes(legacy) ? legacy : enabled[0]
  const fallback = (Array.isArray(raw.fallback) ? raw.fallback : [])
    .filter((backend, index, list) => enabled.includes(backend) && backend !== defaultBackend && list.indexOf(backend) === index)
    .slice(0, 2)
  return { defaultBackend, fallback }
}

/**
 * Decide the route of one Ticket.
 *
 * `override` is an operator-chosen backend (manual reassign); it still records `manual` for the preview, but the
 * executing backend comes from the dispatched Bot (1.5.0 §3).
 * `deliverableOverride` is an operator-chosen deliverable (change|report).
 *
 * @returns {object} route record: {workType, bot, deliverable, capabilities, backend, reason, mode, applied,
 *   execBackend, execProfile, enabled}
 */
export function resolveRoute({ ticket, config, override, deliverableOverride } = /** @type {Record<string, any>} */ ({})) {
  const enabled = enabledBackends(config)
  const routing = effectiveRouting(config)
  const intent = classifyIntent(ticket)
  const manualDeliverable = DELIVERABLES.includes(deliverableOverride) ? deliverableOverride : undefined
  const deliverable = manualDeliverable ?? intent.deliverable
  // Choosing a deliverable by hand changes the label too: a report-type run is never labelled `dev` (it commits
  // nothing), and a hand-declared change is never labelled `analysis`.
  const workType = deliverable === intent.deliverable ? intent.workType
    : deliverable === 'report' ? (REPORT_TYPES.has(intent.workType) ? intent.workType : 'analysis')
      : (intent.workType === 'analysis' ? 'dev' : intent.workType)
  // 展示标签，历史上叫 read-only：它现在只表示"工作树只读"，不限制任何工具（见 checkDeliverable）。
  const bot = deliverable === 'change' ? 'write' : 'read-only'
  const effectiveIntent = { ...intent, workType, deliverable, bot }
  // 手工把一单改成 report 时，"要不要实测"仍由正文决定：正文说登录点页面，就不能交纯推理文档。
  const requiresExecution = deliverable === 'report' && requiresExecutionOf(ticket)
  const required = CAPABILITIES.filter(capability => effectiveIntent.capabilities.includes(capability))
  const manual = WORKER_BACKENDS.includes(override) && enabled.includes(override) ? override : undefined
  const chosen = manual ?? routing.defaultBackend
  const reason = manual || manualDeliverable
    ? { code: 'manual', ...(manualDeliverable ? { deliverable: manualDeliverable } : {}) }
    : { code: 'default' }
  return {
    workType,
    bot,
    deliverable,
    requiresExecution,
    capabilities: required,
    backend: chosen,
    reason,
    mode: manual || manualDeliverable ? 'manual' : 'default',
    applied: true,
    execBackend: chosen,
    execProfile: bot,
    enabled,
  }
}

/**
 * Preview one draft Ticket's route without creating anything. Shared by the Host preview endpoint and the creation
 * response so the panel's "what will run" and the run itself are produced by one resolver.
 */
export function routePreview({ title = '', body = '', config, selection } = /** @type {Record<string, any>} */ ({})) {
  const chosen = selection && typeof selection === 'object' ? selection : {}
  const preview = resolveRoute({
    ticket: { title: String(title ?? ''), body: String(body ?? '') },
    config,
    override: chosen.backend,
    deliverableOverride: chosen.deliverable,
  })
  return {
    route: { workType: preview.workType, bot: preview.bot, deliverable: preview.deliverable,
      requiresExecution: preview.requiresExecution,
      capabilities: preview.capabilities, backend: preview.backend, reason: preview.reason, mode: preview.mode,
      applied: preview.applied, execBackend: preview.execBackend, execProfile: preview.execProfile },
    selection: Object.keys(chosen).length ? chosen : null,
    options: { backends: preview.enabled, deliverables: DELIVERABLES },
    enabled: preview.enabled,
  }
}

/** Short English log line for one route; the panel renders its own localized labels from `reason.code`. */
export function routeSummary(route) {
  const capabilities = Array.isArray(route.capabilities) && route.capabilities.length
    ? ` [${route.capabilities.join('+')}]` : ''
  return `${route.workType}/${route.deliverable}/${route.bot}${capabilities} -> ${route.backend}`
}

// ---------------------------------------------------------------------------
// 交付物判定（1.5.32）。执行器在拿到工作树 diff 之后、进闸门/提交之前调用一次，不合契约就停车。
// ---------------------------------------------------------------------------

/** 真的"做过事"的工具名：起进程、跑命令。只读查询（read/grep/web_fetch/…）不算做过事。 */
const ACTING_TOOL = /^(bash|shell|sh|exec|execute|run|run_command|terminal|command|powershell|process)/i
/** 浏览器类工具（MCP 常见命名）也算做过事：导航、点击、截图就是实测本身。 */
const ACTING_MCP = /(browser|playwright|ego|puppeteer|chrome|cdp|navigate|click|screenshot)/i

/**
 * One tool name → did it act on something (run a command, drive a browser)?
 *
 * ponytail: 名字层面只能证明"用过执行类工具"，证明不了"真点开了浏览器"——`Bash` 也可能是 `git log`。要更强就两步：
 * 把 dsh 后端 `superagent_set_verify` 的条目算作证据（CLI 后端没有这个工具，判定会分后端），或让验收 bot 把证据
 * 落到 `<stateDir>/evidence/<ticketId>/` 再核文件数（跨后端一致，但要改 bot 契约）。
 */
export function toolActs(name) {
  const value = String(name ?? '').trim()
  return Boolean(value) && (ACTING_TOOL.test(value) || ACTING_MCP.test(value))
}

/**
 * 判定一次 run 的交付是否合契约。
 *
 * 入参全部来自 run 记录，没有一个是模型自述：`paths` 是执行器算出的工作树 diff，`text` 是最终消息，
 * `toolCalls` 是执行器采到的工具名集合。`report` 的 dsh 结构化证据（verify/artifacts）不参与判定——
 * CLI 后端拿不到它，按它判会让同一份契约在三个后端上有三种含义。
 *
 * @param {{deliverable:string, text?:string, paths?:string[], toolCalls?:string[],
 *   requiresExecution?:boolean}} input
 * @returns {{ok:boolean, code?:string, message?:string}}
 */
export function checkDeliverable({ deliverable, text, paths, toolCalls, requiresExecution } = /** @type {any} */ ({})) {
  const changed = Array.isArray(paths) ? paths : []
  const body = String(text ?? '').trim()
  const calls = Array.isArray(toolCalls) ? toolCalls.map(name => String(name ?? '')).filter(Boolean) : []
  if (!DELIVERABLES.includes(deliverable)) {
    return { ok: false, code: 'deliverable_unknown', message: `unknown deliverable: ${String(deliverable ?? '')}` }
  }
  if (deliverable === 'change') {
    return changed.length ? { ok: true } : { ok: false, code: 'no_changes', message: 'worker made no changes' }
  }
  // report：工作树必须干净。改了文件不是"顺带变成 change run"，是把契约违约，停车等人。
  if (changed.length) {
    return { ok: false, code: 'deliverable_violation',
      message: `a ${deliverable} run must not change the worktree; ${changed.length} path(s) changed: ${changed.slice(0, 5).join(', ')}` }
  }
  if (!body) return { ok: false, code: 'empty_report', message: 'worker returned no report text' }
  // 工单要求动手实测时，文档必须有执行证据：只读代码写出的"验收报告"不是验收。
  if (requiresExecution === true && !calls.some(toolActs)) {
    return { ok: false, code: 'execution_missing',
      message: `this Ticket requires hands-on execution but the run only used read-only tools: ${calls.join(', ') || 'none'}` }
  }
  return { ok: true }
}
