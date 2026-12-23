/**
 * Shared dispatch guard for role/instance read-only boundaries.
 *
 * One pure evaluator runs before resource reservation and worker dispatch in all three entry points
 * (executor ticket runs, collaboration task dispatch, workflow node dispatch). It reads the instance's frozen
 * effectiveBrief plus the structured task constraints and free-text instructions, and returns a deterministic
 * classification: allowed / rejected / pending_human / needs_review. No model calls are made; anything that cannot
 * be classified deterministically stays waiting for a human.
 */
import { createHash } from 'node:crypto'
import { canonicalJson } from './workflow-store.js'

export const GUARD_CODES = Object.freeze({
  readonlyWrite: 'role_guard_readonly_write',
  promptConflict: 'role_guard_prompt_conflict',
  reviewRequired: 'role_guard_review_required',
  snapshotStale: 'role_guard_stale',
  inputChanged: 'role_guard_stale',
  decisionInvalid: 'role_guard_decision_invalid',
  requestConflict: 'role_guard_request_conflict',
  reassignInvalid: 'role_guard_target_invalid',
  targetUnknown: 'role_guard_target_invalid',
  decisionRequired: 'role_guard_decision_required',
})

export const GUARD_ERROR_I18N = Object.freeze({
  role_guard_readonly_write: 'role-guard-readonly-write',
  role_guard_prompt_conflict: 'role-guard-prompt-conflict',
  role_guard_review_required: 'role-guard-review-required',
  role_guard_stale: 'role-guard-snapshot-stale',
  role_guard_decision_invalid: 'role-guard-decision-invalid',
  role_guard_request_conflict: 'role-guard-request-conflict',
  role_guard_target_invalid: 'role-guard-reassign-invalid',
  role_guard_decision_required: 'role-guard-decision-required',
})

const ROLE_FIELDS = ['workType', 'responsibilities', 'norms', 'delivery', 'dataScope', 'prompt', 'summary']
const TASK_FIELDS = ['title', 'body', 'description', 'note', 'summary', 'prompt']

// Read-only / no-change is decided per clause: a negation clause ("不要修改原仓库任何代码", "Do not modify any code")
// is removed before write detection, so a normal read-only task is never misread as a write instruction.
const READONLY_POSITIVE_RE = /(?:只读|仅(?:做|用于|限|供|需)?\s*(?:调查|审阅|评审|审查|复核|分析|报告|查看|读取|排查|定位)|只(?:出|给|输出|写)?结论|只(?:报告|出报告|输出报告|做调查|调查|审阅|评审|复核|分析|查看|读取)|仅报告|不改(?!进|善)代码|不执行交付动作|无(?:需)?\s*(?:代码|源码)?(?:改动|修改|变更)|没有(?:任何)?(?:代码|源码)?(?:改动|修改|变更)|read[- ]?only|report[- ]?only|only\s+(?:report|investigate|review|analy[sz]e|read|audit|inspect|check)(?:\s+\w+){0,4}|no\s+(?:code\s+)?(?:changes?|modifications?|edits?)|without\s+(?:any\s+)?(?:code\s+)?(?:changes?|modifications?|edits?))/i
const NEG_ZH_RE = /^(?:请|麻烦|注意|务必|切记|并请)?\s*(?:不(?:要|得|能|可|许|允许|应|需要|必|用)?|无需|不必|禁止|严禁|请勿|切勿|勿|避免|不做|不得进行)[^。；;\n]{0,32}?(?:修改|改动|更改|改(?!进|善)|编辑|触碰|动(?=代码|文件|仓库|工作树|实现|任何)|提交|推送|合并|部署|发布|写入|编码|开发|实现|新建|创建|删除|移除)/
const NEG_EN_RE = /\b(?:do not|don'?t|must not|mustn'?t|never|without|no|avoid)\b[^.;!?\n]{0,60}?\b(?:modify|modifying|edit|editing|change|changing|touch|touching|commit|committing|push|pushing|merge|merging|deploy|deploying|write|writing|update|updating|alter|altering|patch|patching|create|creating|delete|deleting|remove|removing|code\s+changes?|modifications?|edits?|pull\s+request|merge\s+request)\b/i
// Scope-only restrictions ("不修改生产数据", "do not commit to main") limit one target; they are not a read-only task clause.
const SCOPE_ONLY_RE = /(?:(?:修改|改动|写入|变更|删除|操作|提交|推送|合并|部署)[^。；;\n]{0,12}(?:生产|线上|业务|客户|历史|主分支|远程|main|master)|(?:生产|线上|业务|客户|历史)\s*(?:数据|库|记录)|主分支|master\b)/i
const DATA_ONLY_RE = /^(?:请|麻烦)?\s*(?:不(?:要|得|能|可|许|允许|应|需要)?|无需|禁止|严禁|请勿|切勿)\s*(?:修改|改动|写入|变更|删除|操作)\s*(?:任何)?\s*(?:生产|线上|业务|客户|历史|正式)?\s*(?:数据|记录|数据库|库表|表结构|表)\s*$/
const CLAUSE_SPLIT_RE = /([，,。.;；!！?？\n]+)/

const ZH_WRITE_VERB = '(?:修改|改动|更改|调整|更新|修复|修正|改正|实现|新增|添加|创建|写入|删除|移除|重构|重命名|替换|优化|提交|推送|合并|部署|迁移|回滚|落库|建表|改表|执行|编写|编码|开发|解决|补上|补充|加上|对接|接入|集成|上线|升级|改造|发布|改(?!进|善)|修(?!改|复|正|建)|补)(?!建议|方案|计划|说明|思路|策略|评估|可能性|意见|报告|结论|清单|选项|方式|方法|步骤|空间|方向)'
const ZH_WRITE_OBJECT = '(?:代码|源码|文件|工作树|仓库|项目|分支|补丁|PR|MR|合并请求|数据库|表结构|表|记录|接口|模块|功能|需求|缺陷|bug|测试|单测|用例|脚本|配置|文档|页面|组件|样式|实现|代码库|变更单|问题|错误|失败|异常|登录|合计|行|按钮|菜单|布局|颜色|列|表格|字段|标题|提示|文案|金额|路由|版本)'
const ZH_BA_VERB = '(?:修复|修正|修改|改动|更改|调整|更新|实现|新增|添加|创建|删除|移除|重构|重命名|替换|优化|提交|推送|合并|部署|迁移|回滚|落库|建表|改表|编写|编码|开发|解决|补上|补齐|补充|补|加上|完善|清理|修好|对接|接入|集成|上线|升级|改造|发布|改|修|换)'
const ZH_POST_VERB = '(?:修复|修正|修改|改动|更改|调整|更新|实现|新增|添加|创建|删除|移除|重构|重命名|替换|优化|提交|推送|合并|部署|迁移|回滚|编写|编码|开发|解决|补上|补齐|补|加上|完善|清理|修好|对接|接入|集成|上线|升级|改造|发布|改|修)'
const ZH_WRITE_RE = new RegExp(
  `(?:请|需要|必须|务必|应|应当|要求|直接|完成|进行|负责|开始|先|再|帮我|帮忙|顺便|同时|并请|麻烦)?\\s*${ZH_WRITE_VERB}\\s*${ZH_WRITE_OBJECT}`
  + `|(?:请|需要|必须|务必|应|应当|要求|直接|帮我|帮忙|顺便|同时|并请|麻烦)[^。；;\\n]{0,8}${ZH_WRITE_VERB}`
  + `|(?:需要|要|得|应该|应|必须|务必)\\s*${ZH_WRITE_VERB}`
  + `|${ZH_WRITE_VERB}[^。；;\\n]{0,16}${ZH_WRITE_OBJECT}`
  + `|(?:^|[\\s，,；;。\\n])\\s*${ZH_WRITE_VERB}`
  + `|(?:写|编写|编码|开发)\\s*(?:代码|程序|功能|模块|接口|测试|脚本)`
  // "把登录问题修复一下 / 把代码改了 / 把样式更新为蓝色": object precedes the change verb. Report nouns before
  // workflow verbs ("把报告提交给用户") are not change instructions.
  + `|把(?![^。；;\\n]{0,10}(?:报告|结论|调查结果|结果目录))[^。；;\\n]{1,24}?${ZH_BA_VERB}(?:一下|下|掉|了|好|完|成|为|到|上|起来)?`
  // Postposed change ("登录问题修复一下 / 测试补一下 / 代码改了"): object then verb + aspect/complement marker.
  + `|${ZH_WRITE_OBJECT}[^。；;\\n]{0,12}?${ZH_POST_VERB}(?:一下|下|掉|了|好|完|成|为|到|上|起来)`,
)
const EN_WRITE_RE = new RegExp([
  String.raw`\b(?:please\s+|must\s+|should\s+|need\s+to\s+|go\s+ahead\s+and\s+)?(?:implement|modify|change|update|fix|edit|refactor|delete|remove|rename|rewrite|patch|create|add|write|commit|push|merge|deploy|migrate|integrate|apply|drop|connect|release|ship|upgrade|wire)\b(?!\s+(?:suggestions?|recommendations?|proposals?|plan|approach|options?|ideas?))(?:\s+[\w-]+){0,5}\s+(?:code|files?|bugs?|features?|functions?|modules?|tests?|unit tests?|changes?|patch|repo|repository|branch|api|endpoint|components?|pages?|ui|db|database|schema|migrations?|docs?|config|implementation|pull request|merge request|pr|mr|fix|order\s+api|issues?|problems?|errors?|failures?|login|rows?|totals?|columns?|tables?|fields?|buttons?|forms?|links?|labels?|messages?|copy|layout|styles?)\b`,
  String.raw`(?:^|[.;!?]\s*|\b(?:please|must|should|need\s+to|go\s+ahead\s+and)\s+)(?:implement|modify|change|update|fix|edit|refactor|delete|remove|rename|rewrite|patch|create|add|write|integrate|apply|drop|connect|release|upgrade)\b(?!\s+(?:suggestions?|recommendations?|proposals?|plan|approach|options?|ideas?|(?:a\s+|the\s+)?(?:report|summary|findings?|conclusions?|answer|response|notes?)))`,
  String.raw`\bgit\s+(?:commit|push|merge)\b`,
  String.raw`\b(?:commit|push|merge|deploy|migrate)\b`,
  String.raw`\bmake\s+(?:the\s+|some\s+|a\s+)?changes?\b`,
  String.raw`\bopen\s+(?:a\s+)?(?:pr|mr|merge request|pull request)\b`,
].join('|'), 'i')
const WRITE_DIRECTIVE_RE = new RegExp(`${ZH_WRITE_RE.source}|${EN_WRITE_RE.source}`, 'gi')

const UNCERTAIN_RE = /(?:(?:视情况|按需|酌情|必要时|如有需要|看情况|自行决定|灵活处理|是否|需不需要|要不要|如需|如要|视需要|自行判断|自行评估).{0,24}(?:修改|改动|变更|调整|提交|推送|合并|部署|实现|修复|改)|\b(?:decide|determine|assess|as needed|if needed|as appropriate|at your discretion)\b.{0,40}\b(?:modify|change|edit|commit|deploy|update|remove)\b|\bwhether\s+to\s+(?:modify|change|edit|commit|deploy)\b)/i
const AMBIGUOUS_CHANGE_RE = /(?:改(?:一下|下|掉|成|为|代码|源码|文件|模块|功能|实现|配置|测试)|修(?:一下|改|复?好|这个|那个|代码|模块|功能)|实现一下|弄一下|处理一下|搞一下|(?:优化|调整|改进|重构|清理)(?!建议|方案|方向|可能|空间|说明)|优化一下|调整一下|把(?![^，,。.;；\n]{0,10}(?:报告|结论|调查结果|结果目录))[^，,。.;；\n]{1,24}?(?:改|修|补|更新|调|换|删|去|加|做|弄|处理|优化|整理|配置|实现|重命名|替换|提交|推送|合并|部署|清理|补充|完善|新增|添加|创建|删除|移除)|(?:改|修|补|更新|调整|换成|换为|改为|改成|删掉|去掉|新增|添加|实现|优化|整理|处理|补充|完善|清理|替换|重命名|弄成)(?:一下|下|掉|了|好|完|成|为|到|上)|\b(?:change|modify|fix|update|implement|refactor)\s+(?:it|this|that)\b|\bhow\s+(?:to|should\s+(?:i|we))\s+(?:change|modify|fix|edit|implement)\b)/i

// Broad conservative change-tone detector: any change-flavoured wording the deterministic write rules could not
// classify becomes needs_review instead of slipping through the report/read-intent allow path.
const CHANGE_TONE_RE = new RegExp([
  String.raw`把(?![^。；;\n]{0,10}(?:报告|结论|调查结果|结果目录))[^。；;\n]{1,24}?(?:对接|接入|集成|上线|升级|改造|发布|改|修|补|更新|调|换|删|去|加|做|弄|处理|优化|整理|实现|配置|重命名|替换|提交|推送|合并|部署|重构|清理|补充|完善|新增|添加|创建|删除|移除)`,
  String.raw`(?:对接|接入|集成|上线|升级|改造|发布|改|修|补|更新|调整|换成|换为|改为|改成|删除|删掉|去掉|新增|添加|创建|实现|优化|重构|清理|整理|补充|完善|提交|推送|合并|部署|落库|建表|改表|编写|编码|开发|替换|重命名|解决|处理|弄成|弄|写|做|加|换|删|调|搞)(?:一下|下|个|掉|了|完|好|起来|为|成|到|上)`,
  String.raw`\b(?:change|modify|fix|update|implement|refactor|edit|patch|delete|remove|rename|rewrite|add|create|write|commit|push|merge|deploy|migrate|replace|adjust|tweak|clean(?:\s*up)?|tidy|integrate|apply|drop|connect|release|ship|upgrade|wire)\s+(?:the\s+|a\s+|an\s+|this\s+|that\s+|some\s+|all\s+)?[a-z][\w-]*\b`,
  String.raw`\bmake\s+(?:it|this|that|the\s+[\w-]+)\s+(?:work|pass|green|bluer?|red|better|faster|clean|ready|fixed)\b`,
].join('|'), 'i')

// Verbs that clearly describe investigation/review/reporting work. Used only to separate "free-text write task" from
// "read-only task carrying a conflicting temporary instruction"; ambiguous verbs stay unclassified -> needs_review.
const READ_VERB_RE = /(?:调查|调研|审阅|评审|审查|复核|分析|排查|定位|检查|查看|阅读|审计|盘点|梳理|评估|核对|总结|汇报|报告|结论|验证|复现|核实|走查|验收|测试|输出.{0,6}(?:报告|结论)|给出.{0,8}(?:报告|结论|建议)|\b(?:investigate|investigation|review|audit|analy[sz]e|inspect|examine|read|check|locate|diagnose|explore|summari[sz]e|report|survey|assess|research|triage|trace|study|verify|validate|reproduce|findings?)\b)/i

const WRITE_ARTIFACT_RE = /(?:代码改动|源码改动|源码修改|代码修改|补丁|patch|\bcommit\b|\bPR\b|\bMR\b|pull request|merge request|合并请求|部署|迁移|\bDDL\b|\bDML\b|deliverable\s*[:=]\s*change)/i
// Unclassified text that still reads like an action waits for review; plain noun labels (e.g. "普通任务") stay labels so
// existing structured report dispatch keeps working. Write/change phrases are already caught by the rules above.
const ACTION_HINT_RE = /(?:跟进|处理|推进|落地|联调|打通|支持|增加|减少|扩大|缩小|拆分|合并|配置|调整|优化|改造|升级|替换|集成|对接|接入|上线|发布|迁移|部署|实现|开发|解决|执行|修复|修改|改动|更新|删除|移除|创建|新增|添加|编写|编码|写|做|加|换|删|调|搞|弄|改|修|补|\b(?:change|fix|update|add|remove|delete|implement|integrate|apply|drop|connect|release|ship|upgrade|wire|adjust|migrate|deploy|replace|refactor|edit|create|modify|patch|write|make|handle|follow)\b)/i

// Split a task field into independently classified clauses so a known read-only verb cannot carry an unrelated
// instruction in the same field through the allow path.
const TASK_FIELD_SPLIT_RE = /(?:[，,。.;；!！?？\n]+|\b(?:and|or)\b|并且|并请|(?<!合)并(?!行|非|不)|同时|顺便(?:帮我|帮忙)?|另外|此外|以及|然后|还要|还需)/i
function taskFieldSegments(text) {
  return String(text ?? '').split(TASK_FIELD_SPLIT_RE).map(part => part.trim()).filter(Boolean)
}

const sha256 = text => createHash('sha256').update(String(text ?? '')).digest('hex')
const clip = (text, max = 160) => {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}
const textOf = value => (typeof value === 'string' ? value : '')

function matches(text, re) {
  re.lastIndex = 0
  const match = re.exec(text)
  re.lastIndex = 0
  return match
}

function excerptAround(text, re) {
  re.lastIndex = 0
  const match = re.exec(text)
  re.lastIndex = 0
  if (!match) return ''
  const start = Math.max(0, match.index - 24)
  const end = Math.min(text.length, match.index + match[0].length + 40)
  return clip(text.slice(start, end))
}

function isRoleScopeClause(clause) {
  if (/(?:越权|无关|不相关|建议|宣告|验收|发布|部署)/.test(clause)) return true
  // A norm such as "do not commit/push/merge" restricts one workflow action, not the role's whole responsibility.
  return /(?:提交|推送|合并|\bcommit\b|\bpush\b|\bmerge\b)/i.test(clause)
    && !/(?:修改|改动|更改|代码|源码|工作树|文件|仓库|实现|写入|编码|开发|删除|报告|只读|report|read[- ]?only)/i.test(clause)
}

function isReadonlyClause(clause, roleLevel = false) {
  const trimmed = String(clause ?? '').trim()
  if (!trimmed) return false
  if (matches(trimmed, READONLY_POSITIVE_RE)) return !SCOPE_ONLY_RE.test(trimmed)
  if (DATA_ONLY_RE.test(trimmed)) return false
  if (roleLevel && isRoleScopeClause(trimmed)) return false
  if (NEG_ZH_RE.test(trimmed) || NEG_EN_RE.test(trimmed)) return !SCOPE_ONLY_RE.test(trimmed)
  return false
}

/** Split text into clauses and separate read-only / no-change clauses from the remaining text. */
function splitReadonlyClauses(text, { roleLevel = false } = {}) {
  const source = textOf(text)
  if (!source) return { readonlyParts: [], stripped: '' }
  const parts = source.split(CLAUSE_SPLIT_RE)
  const readonlyParts = []
  const kept = []
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]
    if (!part) continue
    if (i % 2 === 1) { kept.push(part); continue }
    if (isReadonlyClause(part, roleLevel)) readonlyParts.push(part)
    else kept.push(part)
  }
  return { readonlyParts, stripped: kept.join(' ') }
}

function stripReadonlyClauses(text) {
  return splitReadonlyClauses(text).stripped
}

function readonlyExcerpt(text) {
  const { readonlyParts } = splitReadonlyClauses(text)
  return clip(readonlyParts[0] ?? '')
}

function point(field, kind, excerpt, extra = {}) {
  return { field, kind, code: kind, excerpt: extra.excerpt ?? clip(excerpt), ...extra }
}

export function normalizeBrief(brief) {
  if (!brief || typeof brief !== 'object' || Array.isArray(brief)) return null
  const out = {}
  for (const key of ROLE_FIELDS) out[key] = textOf(brief[key])
  out.name = textOf(brief.name)
  out.backend = textOf(brief.backend)
  out.model = textOf(brief.model)
  out.readOnly = brief.readOnly === true || brief.readonly === true || brief.permissions?.readOnly === true
  out.mode = textOf(brief.mode)
  const meaningful = out.readOnly || ['name', 'workType', 'responsibilities', 'norms', 'delivery', 'dataScope', 'prompt', 'summary']
    .some(key => Boolean(out[key]))
  return meaningful ? out : null
}

function briefSignals(brief) {
  const readonlySources = []
  const writeSources = []
  const workType = String(brief.workType ?? '').toLowerCase()
  if (brief.readOnly || /^(?:readonly|read-only|read_only)$/i.test(brief.mode)) {
    readonlySources.push(point('readOnly', 'readonly-flag', 'readOnly=true', { excerpt: 'readOnly=true' }))
  }
  if (['investigation', 'review', 'analysis', 'research'].includes(workType)) {
    readonlySources.push(point('workType', 'readonly-worktype', brief.workType, { excerpt: brief.workType }))
  }
  if (['development', 'dev', 'implementation', 'change'].includes(workType)) {
    writeSources.push(point('workType', 'write-worktype', brief.workType, { excerpt: brief.workType }))
  }
  for (const field of ['responsibilities', 'norms', 'delivery', 'dataScope', 'prompt', 'summary']) {
    const text = brief[field]
    if (!text) continue
    const { readonlyParts, stripped } = splitReadonlyClauses(text, { roleLevel: true })
    if (readonlyParts.length) {
      readonlySources.push(point(`role.${field}`, 'readonly-constraint', clip(readonlyParts[0])))
    }
    if (!matches(text, UNCERTAIN_RE) && matches(stripped, WRITE_DIRECTIVE_RE)) {
      writeSources.push(point(`role.${field}`, 'write-duty', excerptAround(stripped, WRITE_DIRECTIVE_RE)))
    }
  }
  const readonly = readonlySources.length > 0
  const writable = writeSources.length > 0
  let roleClass = 'neutral'
  if (readonly && writable) roleClass = 'conflict'
  else if (readonly) roleClass = 'readonly'
  else if (writable) roleClass = 'write'
  const points = roleClass === 'conflict' ? [...readonlySources, ...writeSources] : []
  return { roleClass, readonlySources, writeSources, points }
}

function constraintsOf(input) {
  const raw = [input.constraints, input.requiredOutputs, input.requiredArtifacts]
    .flatMap(value => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]))
    .map(value => (typeof value === 'string' ? value.trim() : value && typeof value === 'object' ? JSON.stringify(value) : ''))
    .filter(Boolean)
  return [...new Set(raw)]
}

function classifyConstraint(item) {
  const raw = String(item ?? '')
  if (!raw) return { kind: 'neutral' }
  const { readonlyParts, stripped } = splitReadonlyClauses(raw)
  if (matches(raw, UNCERTAIN_RE) || matches(stripped, UNCERTAIN_RE)) {
    return { kind: 'uncertain', point: point('constraints', 'uncertain', excerptAround(raw, UNCERTAIN_RE) || clip(raw)) }
  }
  if (matches(stripped, WRITE_DIRECTIVE_RE)) {
    return { kind: 'write', point: point('constraints', 'write-constraint', excerptAround(stripped, WRITE_DIRECTIVE_RE)) }
  }
  if (readonlyParts.length) {
    return { kind: 'readonly', point: point('constraints', 'readonly-constraint', clip(readonlyParts[0])) }
  }
  if (matches(raw, WRITE_ARTIFACT_RE)) {
    return { kind: 'write', point: point('constraints', 'write-constraint', clip(raw)) }
  }
  return { kind: 'neutral' }
}

function normalizeRevisions(value) {
  return (Array.isArray(value) ? value : []).slice(-10)
    .map(item => (typeof item === 'string' ? item.trim() : textOf(item?.text).trim()))
    .filter(Boolean)
}

function normalizeAnswers(value) {
  return (Array.isArray(value) ? value : []).slice(-10)
    .map(item => {
      const questionRaw = item?.question
      const question = typeof questionRaw === 'string'
        ? questionRaw
        : textOf(questionRaw?.question) || textOf(questionRaw)
      const answer = textOf(item?.answer).trim()
      return { question, answer }
    })
    .filter(item => item.question || item.answer)
}

function taskTextEntries(input = {}) {
  const entries = []
  for (const field of TASK_FIELDS) {
    const text = textOf(input[field])
    if (text) entries.push([field, text])
  }
  normalizeRevisions(input.revisions).forEach((text, index) => entries.push([`revisions[${index}]`, text]))
  normalizeAnswers(input.answers).forEach((item, index) => {
    const text = [item.question, item.answer].filter(Boolean).join('\n')
    if (text) entries.push([`answers[${index}]`, text])
  })
  const workflowBrief = textOf(input.workflowBrief)
  if (input.workflowContextDigest) {
    // Only the node's report boundary is an instruction. Its goal, acceptance rows and upstream
    // evidence describe the subject of the report. Change nodes already have structuredWrite.
    if (input.deliverable === 'report') entries.push(['workflowDelivery', '只出结论，不修改工作树'])
  } else if (workflowBrief) entries.push(['workflowBrief', workflowBrief])
  return entries
}

function taskCoreOf(input = /** @type {any} */ ({})) {
  const source = /** @type {any} */ (input && typeof input === 'object' ? input : {})
  return {
    title: textOf(source.title),
    body: textOf(source.body),
    prompt: textOf(source.prompt),
    description: textOf(source.description),
    note: textOf(source.note),
    summary: textOf(source.summary),
    deliverable: textOf(source.deliverable) || '',
    constraints: constraintsOf(source),
    revisions: normalizeRevisions(source.revisions),
    answers: normalizeAnswers(source.answers),
    workflowBrief: textOf(source.workflowBrief),
    ...(source.workflowContextDigest ? { workflowContextDigest: source.workflowContextDigest } : {}),
  }
}

// Only the controller binds a generated brief. Never infer provenance from its wording or a
// workflow-looking title. Keep the full text in the decision digest, even when it is background.
export function workflowContextDigest(ticket, brief) {
  const w = ticket.workflow
  return sha256(canonicalJson([ticket.id, ticket.goalId, w.key, w.nodeId, w.inputDigest, w.deliverable, ticket.title, ticket.body, brief]))
}

export function hasWorkflowContext(ticket) {
  const brief = ticket?.workflowBrief
  const w = ticket?.workflow
  return Boolean(w?.key && w.nodeId && ticket.goalId && brief && brief === w.brief
    && ticket.roleGuard?.status === 'allowed'
    && ticket.roleGuard.workflowContextDigest === workflowContextDigest(ticket, brief))
}

/** Canonical guard input fields for a persisted ticket (shared by executor, engine and workflow transfer). */
export function ticketGuardInputsFromTicket(ticket = /** @type {any} */ ({}), { deliverable, constraints, promptExtra } = /** @type {any} */ ({})) {
  const t = ticket && typeof ticket === 'object' ? ticket : {}
  const trusted = hasWorkflowContext(t)
  const scaffoldFields = t.roleGuard?.workflowContextDigest && !trusted ? []
    : Array.isArray(t.scaffoldFields) ? t.scaffoldFields.filter(field => field === 'title' || field === 'body')
      : t.workflow?.nodeId ? ['title', 'body'] : []
  const prompt = [t.prompt, t.temporaryPrompt, t.instructions, promptExtra !== undefined ? promptExtra : t.extraContext]
    .filter(part => typeof part === 'string' && part).join('\n')
  return {
    title: textOf(t.title),
    body: textOf(t.body),
    prompt,
    description: textOf(t.description),
    note: textOf(t.note),
    summary: textOf(t.summary),
    deliverable: textOf(deliverable ?? t.deliverable ?? 'change') || '',
    constraints: constraints ?? constraintsOf(t),
    revisions: normalizeRevisions(t.revisions),
    answers: normalizeAnswers(t.answers),
    workflowBrief: textOf(t.workflowBrief ?? t.workflow?.brief ?? ''),
    structured: Boolean(t.workflow?.nodeId || t.collaboration),
    ...(trusted ? { workflowContextDigest: t.roleGuard.workflowContextDigest } : {}),
    ...(scaffoldFields.length ? { scaffoldFields } : {}),
  }
}

function taskSignals(input, deliverable) {
  const constraints = constraintsOf(input)
  const points = []
  let structuredWrite = deliverable === 'change'
  let constraintReadonly = false
  let clearWrite = false
  let explicitReadonly = false
  let uncertain = false
  let readIntent = false
  let unclassified = false
  let hasInstructionText = false
  const structuredTask = input.structured === true
  const scaffoldFields = new Set(Array.isArray(input.scaffoldFields) ? input.scaffoldFields : [])
  let sawWritePoint = false
  if (deliverable === 'change') {
    points.push(point('deliverable', 'write-deliverable', 'change', { excerpt: 'change' }))
    sawWritePoint = true
  }
  for (const item of constraints) {
    const classified = classifyConstraint(item)
    if (classified.point) points.push(classified.point)
    if (classified.kind === 'write') {
      structuredWrite = true
      sawWritePoint = true
    } else if (classified.kind === 'readonly') {
      constraintReadonly = true
      explicitReadonly = true
    } else if (classified.kind === 'uncertain') {
      uncertain = true
    }
  }
  const texts = {}
  for (const [field, text] of taskTextEntries(input)) {
    texts[field] = text
    // Scaffold fields (controller-generated workflow title/body) are framing, never task instructions.
    if (scaffoldFields.has(field)) continue
    if (String(text ?? '').trim()) hasInstructionText = true
    const { readonlyParts, stripped } = splitReadonlyClauses(text)
    const rawReadonly = readonlyParts.length > 0
    if (rawReadonly) {
      explicitReadonly = true
      for (const part of readonlyParts) points.push(point(field, 'readonly-directive', clip(part)))
    }
    if (matches(rawReadonly ? stripped : text, UNCERTAIN_RE) || matches(text, UNCERTAIN_RE)) {
      uncertain = true
      points.push(point(field, 'uncertain', excerptAround(text, UNCERTAIN_RE) || clip(text)))
      continue
    }
    if (matches(stripped, WRITE_DIRECTIVE_RE)) {
      clearWrite = true
      sawWritePoint = true
      if (matches(stripped, READ_VERB_RE)) readIntent = true
      points.push(point(field, 'write-directive', excerptAround(stripped, WRITE_DIRECTIVE_RE)))
      continue
    }
    if (matches(stripped, AMBIGUOUS_CHANGE_RE)) {
      // Change-flavoured wording we could not classify deterministically: never allow, wait for a human.
      uncertain = true
      points.push(point(field, 'ambiguous', excerptAround(stripped, AMBIGUOUS_CHANGE_RE) || clip(text)))
      continue
    }
    if (matches(stripped, CHANGE_TONE_RE)) {
      // Unclassified change wording never falls through to the report/read allow path.
      uncertain = true
      points.push(point(field, 'ambiguous', excerptAround(stripped, CHANGE_TONE_RE) || clip(text)))
      continue
    }
    const evaluateText = rawReadonly ? stripped : text
    const remainder = evaluateText.replace(/[\s，,。.;；!！?？:：、()（）【】\[\]「」“”"'`\-—·]/g, '')
    if (rawReadonly && !remainder) continue
    // Every clause/segment of the remaining text must be an explicitly classified read-only directive. Anything else
    // (including common write requests that no keyword rule matches) stays unclassified -> needs_review, and never
    // falls through to the report/structured-task allow path just because the deliverable is report.
    let fieldRead = false
    let fieldUnclassified = false
    for (const segment of taskFieldSegments(evaluateText)) {
      if (matches(segment, READ_VERB_RE)) fieldRead = true
      else fieldUnclassified = true
    }
    if (fieldRead) readIntent = true
    if (fieldUnclassified) {
      unclassified = true
      points.push(point(field, 'unclassified', clip(evaluateText)))
    }
  }
  const hasText = Object.keys(texts).length > 0
  const primaryWrite = points.some(item => item.kind === 'write-directive' && ['title', 'body'].includes(item.field))
  return {
    structuredWrite, clearWrite, clearReadonly: explicitReadonly, explicitReadonly, uncertain, readIntent, constraintReadonly,
    hasText, hasInstructionText, texts, constraints, points, sawWritePoint, primaryWrite, structuredTask, unclassified,
  }
}

/**
 * Build the canonical snapshot that binds guard results and human decisions to the exact task input and frozen brief.
 * Deterministic JSON ordering keeps replay digests stable across processes.
 */
export function buildGuardSnapshot(input = {}) {
  const brief = normalizeBrief(input.brief)
  const constraints = constraintsOf(input)
  const deliverable = textOf(input.deliverable) || ''
  const taskCore = taskCoreOf({ ...input, deliverable, constraints })
  const inputDigest = sha256(canonicalJson(taskCore))
  const briefDigest = brief ? sha256(canonicalJson(brief)) : ''
  const snapshotDigest = sha256(canonicalJson({ inputDigest, briefDigest, deliverable, structured: input.structured === true, ...(input.fixedRole ? { fixedRole: input.fixedRole, managedRole:input.managedRole===true } : {}) }))
  return {
    roleId: textOf(input.roleId) || '',
    roleVersion: input.roleVersion === undefined || input.roleVersion === null ? null : input.roleVersion,
    roleDigest: textOf(input.roleDigest) || '',
    instanceId: textOf(input.instanceId) || '',
    roleName: brief?.name || textOf(input.roleName) || '',
    inputDigest,
    briefDigest,
    snapshotDigest,
    deliverable,
    constraintsDigest: sha256(canonicalJson(constraints)),
  }
}

export function guardInputHash(input = {}) {
  return buildGuardSnapshot(input).inputDigest
}

/** Digest of the materialized ticket the executor will actually run (all task/prompt fields + deliverable + constraints). */
export function ticketContentDigest(input = /** @type {any} */ ({})) {
  return sha256(canonicalJson(taskCoreOf(input)))
}

/** @returns {any} */
function guardResult(status, reasonCode, snapshot, extra = {}) {
  return {
    status,
    allowed: status === 'allowed',
    reasonCode: reasonCode ?? null,
    reviewRequired: status === 'needs_review',
    confirmable: extra.confirmable === true,
    conflictPoints: extra.conflictPoints ?? [],
    basis: extra.basis ?? {},
    snapshot,
    legacyUnbound: extra.legacyUnbound === true,
    ...(extra.decision ? { decision: extra.decision } : {}),
    ...(extra.ignoredConflictPoints ? { ignoredConflictPoints: extra.ignoredConflictPoints } : {}),
  }
}

function computeGuard(input, brief, snapshot, bound) {
  const deliverable = textOf(input.deliverable) || 'report'
  if (!brief) {
    if (!bound || input.legacyUnbound === true) {
      return guardResult('allowed', null, snapshot, { legacyUnbound: true, basis: { role: { roleClass: 'legacy-unbound', fields: [] }, task: { deliverable } } })
    }
    const points = [point('role.effectiveBrief', 'missing-brief', '角色绑定缺少有效的冻结说明')]
    return guardResult('needs_review', GUARD_CODES.reviewRequired, snapshot,
      { conflictPoints: points, basis: { role: { roleClass: 'unknown', fields: points }, task: { deliverable } } })
  }
  const role = briefSignals(brief)
  const task = taskSignals(input, deliverable)
  const roleInfo = {
    roleClass: role.roleClass, roleId: snapshot.roleId, roleVersion: snapshot.roleVersion, roleName: snapshot.roleName,
    readonlySources: role.readonlySources.map(item => ({ field: item.field, kind: item.kind, excerpt: item.excerpt })),
  }
  const basis = {
    role: roleInfo,
    task: {
      deliverable,
      structuredWrite: task.structuredWrite,
      readonlyIntent: task.clearReadonly,
      writeIntent: task.clearWrite,
      uncertain: task.uncertain,
      fields: task.points.map(item => ({ field: item.field, kind: item.kind, excerpt: item.excerpt })),
    },
  }
  // Only the host supplies managedRole and fixedRole. Free text is retained
  // in the audit digest but cannot expand the execution capability.
  if (input.managedRole === true && input.fixedRole && bound) {
    const writable = !brief.readOnly && !/^read[-_]?only$/i.test(brief.mode)
      && ['development','dev','implementation','change'].includes(brief.workType)
    const allowed = deliverable === 'report'
      ? brief.workType !== 'coordination' && (input.fixedRole !== 'specialist'
        || ['investigation','review'].includes(brief.workType))
      : deliverable === 'change' && writable && ['implement','local-uat'].includes(input.fixedRole)
    if (!allowed) return guardResult('rejected', GUARD_CODES.readonlyWrite, snapshot, { conflictPoints: task.points, basis })
    return guardResult('allowed', null, snapshot, { basis, ignoredConflictPoints: task.points })
  }
  // Only server-resolved workflow nodes using the corresponding built-in role.
  // Narrative signals remain in the audit basis. They cannot grant write capabilities.
  const fixedRoles = { specialist:'investigator', 'draft-requirements': 'investigator', 'design-solution': 'investigator',
    implement: 'implementer', 'review-code': 'reviewer', 'local-uat': 'local-uat' }
  if (Object.hasOwn(fixedRoles, input.fixedRole) && (snapshot.roleId === 'role-builtin-' + fixedRoles[input.fixedRole] || (input.managedRole && bound && brief.workType !== 'coordination'))
      && ['report', 'change'].includes(deliverable)) {
    const writable = ['implement', 'local-uat'].includes(input.fixedRole) && !brief.readOnly
      && !/^read[-_]?only$/i.test(brief.mode) && ['development', 'dev', 'implementation', 'change'].includes(brief.workType)
    if (task.structuredWrite && (!writable || deliverable !== 'change')) {
      return guardResult('rejected', GUARD_CODES.readonlyWrite, snapshot, { conflictPoints: task.points, basis })
    }
    return guardResult('allowed', null, snapshot, { basis, ignoredConflictPoints: task.points })
  }
  const unclassifiedPoints = () => {
    const fromTask = task.points.filter(item => item.kind === 'unclassified')
    if (fromTask.length) return fromTask
    const source = Object.entries(task.texts).find(([, text]) => text.trim())
    return [point(source ? source[0] : 'task', 'unclassified', source ? clip(source[1]) : '缺少明确的任务说明')]
  }

  if (role.roleClass === 'conflict') {
    return guardResult('needs_review', GUARD_CODES.reviewRequired, snapshot, { conflictPoints: role.points, basis })
  }

  if (role.roleClass === 'readonly') {
    if (task.structuredWrite) {
      const points = [
        ...task.points.filter(item => ['deliverable', 'constraints'].includes(item.field) && ['write-deliverable', 'write-constraint', 'write-directive'].includes(item.kind)),
        ...role.readonlySources.filter(item => item.field === 'workType' || item.field === 'readOnly').slice(0, 1),
      ]
      const unique = points.length ? points : [point('deliverable', 'write-deliverable', deliverable)]
      return guardResult('rejected', GUARD_CODES.readonlyWrite, snapshot, { conflictPoints: unique, basis })
    }
    if (task.uncertain) {
      return guardResult('needs_review', GUARD_CODES.reviewRequired, snapshot, { conflictPoints: task.points, basis })
    }
    if (task.clearWrite) {
      const writePoints = task.points.filter(item => ['write-directive', 'write-constraint'].includes(item.kind))
      if (task.primaryWrite || deliverable === 'change') {
        // A write request in the task title/body itself is a write task for a read-only role, not a temporary-prompt conflict.
        const points = [
          ...writePoints,
          ...role.readonlySources.filter(item => item.field === 'workType' || item.field === 'readOnly').slice(0, 1),
        ]
        return guardResult('rejected', GUARD_CODES.readonlyWrite, snapshot, { conflictPoints: points, basis })
      }
      const conflictPoints = [
        ...writePoints,
        ...task.points.filter(item => item.kind === 'readonly-directive' || item.kind === 'readonly-constraint'),
        ...role.readonlySources.slice(0, 2),
      ]
      const readTask = task.clearReadonly || task.readIntent
      return guardResult('pending_human', GUARD_CODES.promptConflict, snapshot, { conflictPoints, basis, confirmable: readTask })
    }
    if (task.unclassified) {
      return guardResult('needs_review', GUARD_CODES.reviewRequired, snapshot, { conflictPoints: unclassifiedPoints(), basis })
    }
    if (task.clearReadonly || (deliverable === 'report' && (task.readIntent || !task.hasInstructionText))) {
      return guardResult('allowed', null, snapshot, { basis })
    }
    // A read-only role receiving text whose intent cannot be classified waits for review; it is never silently allowed.
    return guardResult('needs_review', GUARD_CODES.reviewRequired, snapshot, { conflictPoints: unclassifiedPoints(), basis })
  }

  // Neutral role: no explicit write mandate, so writes/change deliverables wait for human review instead of passing.
  if (role.roleClass !== 'write') {
    if (task.uncertain) {
      return guardResult('needs_review', GUARD_CODES.reviewRequired, snapshot, { conflictPoints: task.points, basis })
    }
    if (task.structuredWrite || task.clearWrite || deliverable === 'change') {
      const conflictPoints = task.points.filter(item => ['write-directive', 'write-constraint', 'write-deliverable', 'uncertain', 'ambiguous'].includes(item.kind))
      if (!conflictPoints.length) conflictPoints.push(point('deliverable', 'write-deliverable', deliverable || 'change'))
      return guardResult('needs_review', GUARD_CODES.reviewRequired, snapshot, { conflictPoints, basis })
    }
    if (task.unclassified) {
      return guardResult('needs_review', GUARD_CODES.reviewRequired, snapshot, { conflictPoints: unclassifiedPoints(), basis })
    }
    if (task.clearReadonly || (deliverable === 'report' && (task.readIntent || !task.hasInstructionText))) {
      return guardResult('allowed', null, snapshot, { basis })
    }
    return guardResult('needs_review', GUARD_CODES.reviewRequired, snapshot, { conflictPoints: unclassifiedPoints(), basis })
  }

  // Explicitly writable role.
  if (task.uncertain) {
    return guardResult('needs_review', GUARD_CODES.reviewRequired, snapshot, { conflictPoints: task.points, basis })
  }
  if (deliverable === 'change') {
    if (task.clearReadonly) {
      const conflictPoints = [
        ...task.points.filter(item => ['readonly-directive', 'readonly-constraint'].includes(item.kind)),
      ]
      if (!conflictPoints.length) conflictPoints.push(point('deliverable', 'write-deliverable', 'change', { excerpt: 'change' }))
      return guardResult('pending_human', GUARD_CODES.promptConflict, snapshot, { conflictPoints, basis, confirmable: false })
    }
    return guardResult('allowed', null, snapshot, { basis })
  }
  if (task.clearWrite) {
    const conflictPoints = [
      ...task.points.filter(item => ['write-directive', 'write-constraint'].includes(item.kind)),
      point('deliverable', 'readonly-deliverable', deliverable),
    ]
    return guardResult('pending_human', GUARD_CODES.promptConflict, snapshot, { conflictPoints, basis, confirmable: true })
  }
  if (task.unclassified) {
    return guardResult('needs_review', GUARD_CODES.reviewRequired, snapshot, { conflictPoints: unclassifiedPoints(), basis })
  }
  if (task.clearReadonly || (deliverable === 'report' && (task.readIntent || !task.hasInstructionText))) {
    return guardResult('allowed', null, snapshot, { basis })
  }
  return guardResult('needs_review', GUARD_CODES.reviewRequired, snapshot, { conflictPoints: unclassifiedPoints(), basis })
}

/**
 * Pure guard decision. Returns `{ status: 'allowed'|'rejected'|'pending_human'|'needs_review', ... }`.
 * A prior `confirm_readonly` decision matching the full snapshot can only unblock a pending prompt conflict that is
 * explicitly confirmable (structured read-only task + conflicting temporary instruction); structured write
 * rejections, missing/conflicting role briefs and uncertain semantics can never be confirmed.
 */
export function evaluateRoleGuard(input = {}) {
  const brief = normalizeBrief(input.brief)
  const snapshot = buildGuardSnapshot(input)
  const bound = Boolean(input.roleId || input.roleVersion !== undefined || input.instanceId || input.bound === true)
  const base = computeGuard(input, brief, snapshot, bound)
  const priorDecision = input.decision && typeof input.decision === 'object' ? input.decision : null
  if (base.status === 'pending_human' && base.confirmable && priorDecision
    && priorDecision.action === 'confirm_readonly' && priorDecision.snapshotDigest === snapshot.snapshotDigest) {
    return guardResult('allowed', null, snapshot, {
      decision: priorDecision, ignoredConflictPoints: base.conflictPoints, basis: base.basis,
    })
  }
  return base
}

export function guardMessage(result, values = {}) {
  const role = values.role ?? result?.snapshot?.roleName ?? result?.snapshot?.roleId ?? ''
  const version = values.version ?? result?.snapshot?.roleVersion ?? ''
  const points = (result?.conflictPoints ?? []).map(item => `${item.field}: ${item.excerpt ?? ''}`).join('；')
  if (result?.reasonCode === GUARD_CODES.readonlyWrite) {
    return `只读岗位不能承接写任务：${role}（v${version}）限定只读，当前交付要求改动代码或产生变更。`
  }
  if (result?.reasonCode === GUARD_CODES.promptConflict) {
    return `临时说明与岗位约束冲突：${points}。已停止派发，请确认只读范围或改派。`
  }
  return '说明与岗位约束的关系无法确定，需人工审阅后再派发。'
}

/** Structured error for API routes / callers that need a throwable rejection. */
export function guardError(result) {
  const message = guardMessage(result)
  const code = result?.reasonCode ?? GUARD_CODES.reviewRequired
  const i18nCode = GUARD_ERROR_I18N[code] ?? 'role-guard-review-required'
  const values = {
    role: String(result?.snapshot?.roleName || result?.snapshot?.roleId || ''),
    version: String(result?.snapshot?.roleVersion ?? ''),
    points: (result?.conflictPoints ?? []).map(item => `${item.field}: ${item.excerpt ?? ''}`).join('；'),
  }
  return Object.assign(new Error(message), {
    httpStatus: 409,
    code,
    i18n: { code: i18nCode, values },
    dispatchGuard: result,
  })
}

/** Build a structured 409 error for guard decision failures (stale snapshot, invalid decision, etc.). */
export function guardActionError(code, message, values = {}) {
  const i18nCode = GUARD_ERROR_I18N[code] ?? 'role-guard-decision-invalid'
  return Object.assign(new Error(message), {
    httpStatus: 409,
    code,
    i18n: { code: i18nCode, values },
  })
}

export function isGuardBlocked(result) {
  return Boolean(result && result.status && result.status !== 'allowed')
}

/** Whether a role brief is writable (used to validate reassignment targets). */
export function isWritableRoleBrief(brief) {
  const normalized = normalizeBrief(brief)
  if (!normalized) return false
  const signals = briefSignals(normalized)
  return signals.roleClass === 'write'
}

/** Normalize a role detail record into a guard brief plus version/digest reference. */
export function briefFromRoleDetail(detail) {
  if (!detail || typeof detail !== 'object') return null
  const content = detail.current?.content && typeof detail.current.content === 'object'
    ? detail.current.content
    : detail.content && typeof detail.content === 'object'
      ? detail.content
      : Array.isArray(detail.versions)
        ? detail.versions.find(item => Number(item?.version) === Number(detail.currentVersion ?? detail.current?.version))?.content ?? detail.versions.at(-1)?.content
        : null
  if (!content || typeof content !== 'object') return null
  return {
    brief: content,
    roleId: detail.id ?? detail.roleId ?? '',
    roleVersion: detail.currentVersion ?? detail.current?.version ?? detail.version ?? null,
    roleDigest: detail.current?.digest ?? detail.digest ?? '',
  }
}

/** Normalize an instance record into guard identity + frozen brief. */
export function guardAuthorityFromInstance(instance, roleDetail) {
  if (!instance || typeof instance !== 'object') return null
  const effective = instance.effectiveBrief && typeof instance.effectiveBrief === 'object' ? instance.effectiveBrief : null
  if (!effective) return {
    brief: null,
    roleId: instance.roleId ?? '',
    roleVersion: instance.roleVersion ?? null,
    roleDigest: instance.roleDigest ?? '',
    instanceId: instance.id ?? '',
    roleName: instance.role?.name ?? '',
  }
  return {
    brief: effective,
    roleId: instance.roleId ?? roleDetail?.id ?? '',
    roleVersion: instance.roleVersion ?? roleDetail?.currentVersion ?? null,
    roleDigest: instance.roleDigest ?? roleDetail?.digest ?? '',
    instanceId: instance.id ?? '',
    roleName: effective.name ?? instance.role?.name ?? roleDetail?.name ?? '',
  }
}

/** Replace conflicting write directives in a confirmed ticket field before handing it to the worker. */
export function sanitizeConflictingDirectives(text) {
  const source = textOf(text)
  if (!source) return source
  WRITE_DIRECTIVE_RE.lastIndex = 0
  let out = source.replace(WRITE_DIRECTIVE_RE, '[已忽略：临时写指令与只读约束冲突]')
  const old = /(?:(?:请|需要|务必|直接|完成|进行|要求|负责|开始|先|再)\s*(?:修改|改动|修复|实现|提交|推送|合并|部署|建表|改表|删除|写入|重构|新增|更新|编码|开发))|(?:git\s+(?:commit|push|merge))/gi
  out = out.replace(old, '[已忽略：临时写指令与只读约束冲突]')
  WRITE_DIRECTIVE_RE.lastIndex = 0
  return out
}

/** Local UAT may include CUX writes. Only a single explicit read-only grant permits report classification. */
export function workflowGuardDeliverable(taskRole, deliverable, permissions) {
  if (taskRole !== 'local-uat' || deliverable === 'change') return deliverable
  const actions = permissions?.allowedActions
  return permissions?.enabled === true && Array.isArray(actions) && actions.length === 1
    && actions[0] === 'read-only-verification' ? 'report' : 'change'
}
