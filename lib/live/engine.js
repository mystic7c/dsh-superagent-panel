import {inspectionPlan} from './inspection.js'
/**
 * The live engine: reads watched Octo conversations, turns human requests into Triggers/Decisions/Tickets, persists
 * cursors, and exposes a status surface for the panel plus a manual poll for dry runs.
 *
 * Two intake modes:
 * - `sync` (default for groups): pull the newest messages of each watched group and dedupe by message_seq. Group/thread
 *   events do not carry a channel id on this deployment, so message sync is the reliable channel-scoped source.
 * - `events`: the bot event queue; kept for deployments whose events do carry channel fields.
 *
 * Execution is owned by `executor.js`; this module only owns intake and evaluation.
 */
import { uatPreflight } from './uat-preflight.js'
import { loadLiveConfig, redactedLiveConfig, MAX_POLL_SECONDS, MAX_VERIFY_SECONDS } from './config.js'
import { kernelStatePresent } from '../orchestration/store.js'
import { addRepoDefinition, updateRepoDefinition, listLiveConfigHistory, previewRestoreLiveConfig, restoreLiveConfig, saveOctoToken as writeOctoToken } from './live-json.js'
import { LiveState, recordId } from './state.js'
import { InboxStore } from './inbox.js'
import { evaluate, buildRecords, EVAL_RULES, pipelineVersion } from './eval.js'
import { createSystemOneJudge, shadowOf, shadowErrorOf, verdictOf, JUDGE_QUESTIONS_VERSION } from './judge.js'
import { parseReviewCommand, newReviewCode, reviewNotification, reviewAck, reviewLabelOf,
  reviewAnswerable } from './reviews.js'
import { SignalStore } from './signals.js'
import { OperationStore, summarizeRun, mergeRunLedgers } from './operations.js'
import { AcceptanceStore } from './acceptance.js'
import { EvidenceStore } from './evidence.js'
import { isGithubRepo } from './github.js'
import { acceptanceBase, acceptanceChecks } from './acceptance-only.js'
import { acceptanceChecklist, remainingScope } from './task-intake.js'
import { GoalStore, goalError, phaseLabel, doneWhenForGoal, scopeAcs } from './goals.js'
import { projectKnowledge } from './project-resource.js'
import { teamLedger, bindTeamTasks, deferTeamWake, teamConclusion } from './assistance.js'
import { executionFor, instanceWorker, mirrorComplete } from './execution-profile.js'
import { resolveNodeDispatch } from './dispatch.js'
import { compilePlan, templateOf, workflowTemplateForGoal } from './workflow.js'
import { taskCoverage } from './task-intake.js'
import { archiveFailedStartup, stopLocalUat } from './local-uat.js'
import { SiteOwnershipStore } from './site-ownership.js'
import { STAGES, STAGE_OF_STATUS, stageOfStatus } from '../ticket-status.js'
import { runInFlight, OPEN_TASK_STATUSES, RoleStore, roleError, resolveNodeRole, builtinRoles } from './roles.js'
import { HandoffPackageStore, buildHandoffPackage, checkHandoffFreshness, handoffError, handoffGaps, verifyHandoffPackage } from './handoff-package.js'
import { CrossBackendBridge, bridgeError, backendCapabilities, bindMessageOrigin, checkToolPolicy, defaultHandoffBridge, exchangeEvidence, normalizeBackend, permissionSubset, validateTaskPackage, verifyOriginBinding } from './cross-backend-bridge.js'
import { parsePlanReply, planReplyCodeOf, planReceiptText, renderPlanNotice } from './plan-reply.js'
import { guardDecision, forgedIdentityFields, normalizeDecisionAction } from './decision-request.js'
import { CoordinationStore, coordinationError, checkRequiredRevision, checkCoordinationBudget, coordinationDependencySatisfied, effectiveCoordinationPolicy, progressSummaryOf, normalizeObservationThreshold, observationView } from './coordination.js'
import { goalAccessStatus } from './goal-access.js'
import { poolFull, poolStatus } from './concurrency.js'
import { collaborationTaskLockKey, taskMappedToWorkflowNode, withTaskLock } from './collab-exec.js'
import { retireHeldTickets } from './workflow-run.js'
import { runNeedsExitVerification } from './workflow-store.js'
import { buildCoordinatorRunInput, parseCoordinatorOutput } from './coordination-run.js'
import { probeSpecRepo, DEFAULT_ID_PATTERN_SOURCE, DEFAULT_SPEC_V1_ID_PATTERN, methodDigestOf, scenarioKindOf } from './specs.js'
import { matchGoalToSpec } from './spec-match.js'
import { METHOD, METHOD_PROTOCOL, METHOD_PROFILE, resolveEffectiveMethod } from '../method/sa-method.v1.js'
import { appendActivity, activitiesOf } from './activities.js'
import { createHash } from 'node:crypto'
import {
  workflowGuardDeliverable, evaluateRoleGuard, guardMessage, guardAuthorityFromInstance, briefFromRoleDetail, ticketContentDigest, ticketGuardInputsFromTicket,
  guardError, guardActionError, guardInputHash, GUARD_ERROR_I18N, GUARD_CODES, isWritableRoleBrief,
} from './role-guard.js'

async function stopGoalLocalUat(stateDir, goalId) {
  const dir = join(stateDir, 'workflow', goalId)
  try { await stat(join(dir, 'local-uat.json')) } catch (error) {
    if (error?.code === 'ENOENT') return true
    throw error
  }
  return stopLocalUat({ dir })
}

function guardI18nValues(result) {
  return {
    role: String(result?.snapshot?.roleName || result?.snapshot?.roleId || ''),
    version: String(result?.snapshot?.roleVersion ?? ''),
    points: (result?.conflictPoints ?? []).map(item => `${item.field}: ${item.excerpt ?? ''}`).join('；'),
  }
}

const isObjectLike = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Frozen effectiveBrief workType drives the collab deliverable; never the role's latest version. */
function frozenCollabDeliverable(instance) {
  const brief = instance?.effectiveBrief
  if (!brief || typeof brief !== 'object') return 'change'
  return isWritableRoleBrief(brief) ? 'change' : 'report'
}

function ticketGuardConstraints(ticket) {
  if (Array.isArray(ticket?.requiredOutputs)) return ticket.requiredOutputs
  if (Array.isArray(ticket?.requiredArtifacts)) return ticket.requiredArtifacts
  if (Array.isArray(ticket?.constraints)) return ticket.constraints
  return []
}

function guardTicketDigest(ticket, deliverable, constraints = ticketGuardConstraints(ticket)) {
  return ticketContentDigest(ticketGuardInputsFromTicket(ticket, { deliverable, constraints }))
}

/** Only an explicitly confirmable read-only prompt conflict can be confirmed; rejects, needs_review and legacy rows cannot. */
function guardCanConfirm(guard) {
  return Boolean(guard
    && guard.status === 'pending_human'
    && guard.confirmable === true
    && guard.reviewRequired !== true
    && guard.legacyUnbound !== true
    && guard.basis?.task?.structuredWrite !== true)
}

/** Reassign targets must stay within the same goal/collaboration scope and a configured, enabled repository. */
function guardReassignIncompatibility(instance, target = {}, config = null) {
  const scope = instance?.scope ?? instance?.effectiveBrief?.scope ?? {}
  const goalId = String(target?.goalId ?? '')
  const collaborationId = String(target?.collaborationId ?? '')
  const repoId = String(target?.repoId ?? '')
  if (scope.goalId && String(scope.goalId) !== goalId) return `改派目标实例归属目标 ${scope.goalId}，与改派范围 ${goalId || '无目标'} 不一致`
  if (scope.collaborationId && String(scope.collaborationId) !== collaborationId) {
    return `改派目标实例归属协同 ${scope.collaborationId}，与改派范围 ${collaborationId || '无协同'} 不一致`
  }
  const instanceRepo = String(scope.repoId ?? instance?.effectiveBrief?.repoId ?? instance?.repoId ?? '')
  if (instanceRepo && instanceRepo !== repoId) return `改派目标实例仓库 ${instanceRepo} 与改派范围 ${repoId || '无仓库'} 不一致`
  if (repoId && config) {
    const repo = configRepos(config).find(item => item?.id === repoId)
    if (!repo) return `改派目标仓库不在配置里：${repoId}`
    if (repo.enabled === false) return `改派目标仓库未启用：${repoId}`
  }
  return ''
}
import { activeQuota, quotaFailure, quotaMessage, rememberQuota } from './backend-quota.js'
import { withCollaborationRun, workerBrief, answerTicket, resumeTicket, resumeInterruptedTicket, publishTicket, injectTicket,
  executeTicket, refreshTicketCi, verifyTicket } from './executor.js'
import { NotifyStore } from './outbox.js'
import { AttentionPinsStore } from './attention-pins.js'
import { deriveNotifyEvents, renderNotification, parseNotifyCommand, resolveTicketCode, inQuietHours, NOTIFY_TYPES,
  DEFAULT_NOTIFY_TYPES, resolveNotificationLang, resolveNotifyRoute, planNotifyRoutingMigration,
  applyNotifyRoutingMigration, noticeCopy, renderNotice, stageLabelOf, mergeReminderEvents, projectReminders, endedGoalIds, historicalTicket } from './notify.js'
import { resolveRoute, routePreview as routePreviewOf, DELIVERABLES, enabledBackends } from './routing.js'
import { readBots, writeBots, migrateBots, BOT_BACKENDS, BUILTIN_BOT_IDS, botsFileOf, botsPath }
  from './worker-bot.js'
import { availabilityOf, clearVersionCache } from './backend-capability.js'
import { runBackendSmoke } from './backend-smoke.js'
import { botCatalog as catalogOf, CATALOG_TTL_MS } from './bot-catalog.js'
import { repoOf, repoToken, repoSummary, ticketRepo, decorateTicket, configRepos } from './repos.js'
import { git, removeWorktree, deleteRemoteBranch } from './repo.js'
import { worktreeDiff, patchDiff } from './diff.js'
import { normalizeAutomation, nextRunAt, isDue, describeAutomation } from './schedule.js'
import { preview } from '../util.js'
import { existsSync } from 'node:fs'
import { copyFileDurable } from './durable.js'
import { mkdir, readFile, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_EVENTS = 100
const SMOKE_RETRY_MS = 300_000
// Bounded memory of consumed event ids (see `handledEvents` in state.js): 500 ids is a few polls of headroom.
const MAX_HANDLED_EVENT_IDS = 500
/** One revision request is bounded so a pasted document cannot bloat the state document. */
const REVISION_MAX = 4000
const DAY_MS = 24 * 60 * 60 * 1000
// Queue ownership compares the exact JSON projection selected/reserved by this tick.
const automationKey = value => JSON.stringify(value ?? null)

const stageOf = status => stageOfStatus(status)

// ---------------------------------------------------------------------------
// Method preflight (docs/plans/methodology-implementation.md §5.4/§7.1, S1)
// ---------------------------------------------------------------------------
const METHOD_CHECK_LABELS = {
  spec: { title: '规格检查', description: 'SPEC 必填章节与验收表的解析与完整性' },
  trace: { title: '追踪检查', description: '需求到代码与测试的追踪关系' },
  architecture: { title: '架构检查', description: '架构边界与依赖约束' },
  docs: { title: '文档检查', description: '规格与文档同步' },
}
const METHOD_RISK_RANK = { L: 0, M: 1, H: 2 }
const METHOD_RISK_LEVELS = ['L', 'M', 'H']

/** The repo's effective method; normalized repos carry it, raw test objects fall back to the same resolver. */
function effectiveMethodOf(repo) {
  if (repo && typeof repo === 'object' && repo.effectiveMethod && typeof repo.effectiveMethod === 'object') {
    return repo.effectiveMethod
  }
  return resolveEffectiveMethod({ repo: repo?.method, specs: repo?.specs })
}

/** Highest risk level among a probe's SPEC records (`H > M > L`); ac-table and missing specs fall back to L. */
function methodRiskOf(probe) {
  let highest = 'L'
  for (const spec of Array.isArray(probe?.specs) ? probe.specs : []) {
    const risk = String(spec?.risk ?? '').toUpperCase()
    if (METHOD_RISK_LEVELS.includes(risk) && METHOD_RISK_RANK[risk] > METHOD_RISK_RANK[highest]) highest = risk
  }
  return highest
}

/** The method's applicable checks list in configured order, labelled for the confirmation card. */
function methodChecksOf(method) {
  const configured = method && typeof method.checks === 'object' && method.checks ? method.checks : {}
  return Object.entries(configured).map(([id, command]) => {
    const label = METHOD_CHECK_LABELS[id] ?? { title: id, description: '' }
    return { id, title: label.title, description: label.description, check: String(command ?? '') }
  })
}

/** The method metadata the preflight and confirmation card expose (SPEC kind/level, risk, gaps, applicable checks). */
function methodSnapshotOf(repo, probe, method = effectiveMethodOf(repo)) {
  const profile = String(method?.profile || probe?.methodProfile || METHOD_PROFILE)
  const digest = String(probe?.methodDigest || methodDigestOf(method))
  const mode = ['enforce', 'shadow'].includes(method?.mode) ? method.mode : 'enforce'
  const specKind = probe?.kind === 'spec-v1' ? 'spec-v1'
    : (probe?.kind === 'ac-table' ? 'ac-table' : (method?.specs?.kind === 'spec-v1' ? 'spec-v1' : 'ac-table'))
  const allowHighRisk = method?.autonomy?.allowHighRisk === true
  return {
    profile,
    digest,
    mode,
    specKind,
    probeLevel: String(probe?.level ?? 'none'),
    risk: methodRiskOf(probe),
    allowHighRisk,
    gaps: Array.isArray(probe?.gaps) ? probe.gaps.map(String) : [],
    error: probe?.error ?? null,
    checks: methodChecksOf(method),
  }
}

/** Human diagnostic of a probe's parse error and gaps (shared by preflight, openGoal rejection, card pending list). */
function methodGapTextOf(probe) {
  const parts = []
  if (probe?.error) {
    const where = [probe.error.file, probe.error.line ? `第 ${probe.error.line} 行` : ''].filter(Boolean).join(' ')
    parts.push([where, probe.error.message].filter(Boolean).join('：') || '规格解析失败')
  }
  for (const gap of Array.isArray(probe?.gaps) ? probe.gaps : []) parts.push(String(gap))
  return parts.join('；')
}

/** Undecided/gap items the confirmation card can honestly show now (not the full §9 pending audit). */
function methodPendingOf(probe, specOut, allAcs) {
  const pending = []
  if (probe?.error) {
    const where = [probe.error.file, probe.error.line ? `第 ${probe.error.line} 行` : ''].filter(Boolean).join(' ')
    pending.push([where, probe.error.message].filter(Boolean).join('：') || '规格解析失败')
  }
  for (const gap of Array.isArray(specOut?.gaps) ? specOut.gaps : (Array.isArray(probe?.gaps) ? probe.gaps : [])) {
    pending.push(String(gap))
  }
  for (const spec of Array.isArray(probe?.specs) ? probe.specs : []) {
    const missing = Array.isArray(spec?.missingSections) ? spec.missingSections.filter(Boolean) : []
    if (missing.length) pending.push(`SPEC ${spec.specId || spec.path || '未命名'} 缺少章节：${missing.join('、')}`)
  }
  const missingExpected = (Array.isArray(allAcs) ? allAcs : []).filter(ac => !String(ac?.expected ?? '').trim()).length
  if (missingExpected > 0) pending.push(`有 ${missingExpected} 条 AC 缺少预期结果`)
  return [...new Set(pending)]
}

const SPEC_DRAFT_TITLE_PREFIX = '起草用例规格'
const METHOD_INIT_TITLE_PREFIX = '方法初始化'
const DRAFTING_DONE_STATUSES = ['closed', 'dismissed', 'deployed', 'deploy-pending', 'deploy-failed', 'merged', 'failed', 'stopped']
/** Terminal Ticket statuses that never need stopping or closing again (D-06). */
const TERMINAL_TICKET_STATUSES = new Set(['deployed', 'merged', 'closed', 'dismissed', 'superseded', 'stopped',
  'failed', 'ci-failed', 'deploy-failed', 'accepted', 'done', 'dry-run'])

/** The `sa-method.json` skeleton for a repo, built from its effective method so it stays a valid `sa-method/1` config. */
function methodInitPackOf(repo, method = effectiveMethodOf(repo)) {
  const rawMethod = repo && typeof repo === 'object' && repo.method && typeof repo.method === 'object' ? repo.method : {}
  const rawPaths = rawMethod.paths && typeof rawMethod.paths === 'object' ? rawMethod.paths : {}
  const specsKind = method?.specs?.kind === 'spec-v1' ? 'spec-v1' : 'ac-table'
  const specs = method?.specs === null ? null : {
    kind: specsKind,
    dir: String(method?.specs?.dir || (specsKind === 'spec-v1' ? METHOD.specs.dir : 'docs/specs/use-cases')),
    ...(specsKind === 'spec-v1' ? { registry: String(method?.specs?.registry || METHOD.specs.registry) } : {}),
  }
  const checks = {}
  for (const key of ['spec', 'trace', 'architecture', 'docs']) {
    const value = method?.checks?.[key]
    checks[key] = typeof value === 'string' && value.trim() ? value.trim() : METHOD.checks[key]
  }
  const scenarios = method?.scenarios && typeof method.scenarios === 'object' ? method.scenarios : METHOD.scenarios
  return {
    protocol: METHOD_PROTOCOL,
    profile: String(method?.profile || METHOD_PROFILE),
    specs,
    scenarios: {
      idPattern: methodIdPatternOf(repo, method),
      requireKinds: Array.isArray(scenarios.requireKinds) ? [...scenarios.requireKinds] : [...METHOD.scenarios.requireKinds],
      testGlobs: [],
    },
    risk: {
      highGlobs: Array.isArray(method?.risk?.highGlobs) ? [...method.risk.highGlobs] : [...METHOD.risk.highGlobs],
      mediumGlobs: Array.isArray(method?.risk?.mediumGlobs) ? [...method.risk.mediumGlobs] : [...METHOD.risk.mediumGlobs],
    },
    checks,
    architecture: {
      baseline: typeof rawPaths.architecture === 'string' && rawPaths.architecture.trim()
        ? rawPaths.architecture.trim() : 'docs/standards/architecture-baseline.json',
    },
    evidence: {
      dir: typeof rawPaths.evidence === 'string' && rawPaths.evidence.trim() ? rawPaths.evidence.trim() : 'docs/evidence',
    },
  }
}

/** The repository's configured numbering rule, or the effective kind's default (spec-v1 accepts the §6.1 H/E shapes). */
function methodIdPatternOf(repo, method) {
  if (typeof repo?.specs?.idPattern === 'string' && repo.specs.idPattern.trim()) return repo.specs.idPattern.trim()
  return method?.specs?.kind === 'spec-v1' ? DEFAULT_SPEC_V1_ID_PATTERN : DEFAULT_ID_PATTERN_SOURCE
}

/** Method Pack initialization body shared by `method.init` and spec-v1 `spec.draft`. */
function methodInitBody({ goal, repo, probe, method = effectiveMethodOf(repo), scopeLine, gaps }) {
  const pack = methodInitPackOf(repo, method)
  const kind = pack.specs?.kind === 'spec-v1' ? 'spec-v1' : 'ac-table'
  const dir = pack.specs?.dir || 'docs/specs/use-cases'
  const registry = pack.specs?.registry || METHOD.specs.registry
  const idPattern = methodIdPatternOf(repo, method)
  const requireKinds = pack.scenarios.requireKinds.join('/')
  const evidenceTypes = (Array.isArray(method?.scenarios?.evidenceTypes) ? method.scenarios.evidenceTypes : METHOD.scenarios.evidenceTypes).join('/')
  const mode = method?.mode === 'shadow' ? 'shadow' : 'enforce'
  const modeText = mode === 'shadow'
    ? 'shadow（仅告警：规格缺口记入合规报告与活动，不阻断目标推进）'
    : 'enforce（强制：spec-v1 规格不完整会阻断工作流目标推进与自主推进）'
  // Examples follow the same rule the body states, so a reader can copy them and pass the parser.
  const rows = kind === 'spec-v1'
    ? [
      `| UI-IMPACT-H01 | 首个验收场景 | 打开设置影响预览 | 选择仓库 | 列出受影响的 AC 与文件 | 单测 |`,
      `| UI-IMPACT-E01 | 契约场景 | 请求 draft 路由 | POST engine/goals/draft | 返回 method 与检查清单 | 契约 |`,
      `| UI-IMPACT-INV-001 | 不变式 | 写入越界路径 | 保存方法配置 | 拒绝并给出字段错误 | 单测 |`,
    ]
    : [
      `| AC-ORDER-001 | 下单主流程 | 提交订单 | 点击提交 | 生成待支付订单 | 单测 |`,
      `| AC-ORDER-002 | 库存扣减 | 提交订单 | 库存不足 | 拒绝下单并提示 | 契约 |`,
      `| AC-ORDER-003 | 幂等重试 | 重复提交订单 | 同一幂等键 | 返回同一订单 | 单测 |`,
    ]
  const skeleton = [
    '```markdown',
    '---',
    'spec_id: IMPACT',
    'version: 0.1.0',
    'status: Draft',
    'ownership: impact',
    'risk: L',
    '---',
    '',
    '# 设置影响预览',
    '',
    '## 1. 用户目标与不包含项',
    '',
    '## 2. UXD 交互契约',
    '',
    '## 3. DDD 领域契约',
    '',
    '## 4. 落位与依赖（Host/Client 分层）',
    '',
    '## 5. 数据/存储与迁移',
    '',
    '## 6. Host API / 动作契约与权限',
    '',
    '## 7. 验收场景（TDD 输入）',
    '',
    '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    '## 8. 验证计划与证据索引',
    '',
    '## 9. 未决项与影响',
    '',
    '## 10. 变更记录',
    '```',
  ].join('\n')
  const gapList = Array.isArray(gaps) ? gaps : []
  return [
    `方法初始化：为仓库 ${repo?.name ?? repo?.id ?? goal.repo} 建立或升级 Method Pack（目标 ${goal.id}）。`,
    `- 仓库：${repo?.id ?? goal.repo}`,
    `- 模式：${modeText}`,
    scopeLine,
    `- 规格目录：${dir}`,
    `- 编号规则：${idPattern}`,
    `- 场景要求：requireKinds=${requireKinds}；证据类型取 ${evidenceTypes}`,
    '',
    '必需产物（全部提交到目标仓库当前分支）：',
    `1. \`sa-method.json\`：按协议 ${METHOD_PROTOCOL}（profile ${pack.profile}）保存以下骨架；\`scenarios.testGlobs\` 按仓库实际测试/检查文件补齐：`,
    '```json',
    JSON.stringify(pack, null, 2),
    '```',
    `2. \`docs/standards/\`：方法规范 \`docs/standards/method.md\`、架构 \`docs/standards/architecture.md\`、测试 \`docs/standards/testing.md\`、文档 \`docs/standards/documentation.md\`，以及架构基线 \`${pack.architecture.baseline}\`（未建立基线前写 \`{"violations":[]}\` 占位）。`,
    '3. `docs/templates/`：用例规格模板 `docs/templates/spec-v1.md` 与交付/验证记录模板。',
    `4. \`${registry}\`：registry 骨架，protocol 为 ${METHOD_PROTOCOL}，\`specs\` 条目与每份 SPEC 的 frontmatter/path/version/status/ownership 一致：`,
    '```json',
    JSON.stringify({ protocol: METHOD_PROTOCOL, specs: [] }, null, 2),
    '```',
    `5. 用例规格骨架（${kind === 'spec-v1' ? `写成 ${dir}/<domain>/<feature>.md` : `当前生效配置为 ac-table：先写成 ${dir}/<usecase>.md 的六列 AC 表；迁移到 spec-v1 时写成 ${dir}/<domain>/<feature>.md`}），编号必须符合上面的编号规则：`,
    skeleton,
    '',
    gapList.length
      ? [`现有 AC 缺口（共 ${gapList.length} 条，逐条修到探测通过）：`,
        ...gapList.map((gap, index) => `  ${index + 1}. ${gap}`)].join('\n')
      : '- 当前缺口：无',
    '',
    '写完合入集成分支后重新探测；规格里有的 AC 就是目标范围，没写的不算。',
  ].filter(Boolean).join('\n')
}
/**
 * A Ticket as the panel sees it. The staged-workflow record is retired, but Tickets persisted by an older host still
 * carry `workflow`/`workflowDigest`; strip them (and the derived resumable flag) so the panel never offers a resume
 * affordance the host no longer has.
 */
function panelTicketOf(config, ticket, bot = null, ended = new Set()) {
  const { workflow, workflowDigest, workflowResumable, ...panel } = decorateTicket(config, ticket)
  if (historicalTicket(ticket, ended)) panel.historyOnly = true
  return bot && !panel.bot && !panel.botId ? { ...panel, bot } : panel
}

/** Full run records for attribution: the operation ledger wins, the thin state index fills older ids. */
function allRunsOf(engine, { raw = false } = {}) {
  const indexed = Array.isArray(engine?.state?.runs) ? engine.state.runs : []
  const operations = engine?.operations?.loaded
    ? (raw && typeof engine.operations.readAll === 'function' ? engine.operations.readAll() : engine.operations.all())
    : []
  if (!operations.length) return indexed
  const seen = new Set(operations.map(run => run?.id).filter(Boolean))
  return [...operations, ...indexed.filter(run => !run?.id || !seen.has(run.id))]
}

/** Ticket id → latest Bot from the operations ledger, falling back to the newest thin run index entry. */
function botOfTicketsOf(engine) {
  const map = engine?.operations?.loaded ? engine.operations.ticketBots() : new Map()
  for (const run of Array.isArray(engine?.state?.runs) ? engine.state.runs : []) {
    const raw = run?.bot
    const bot = typeof raw?.id === 'string' && raw.id ? raw.id
      : typeof raw === 'string' && raw ? raw : typeof run?.botId === 'string' && run.botId ? run.botId : null
    if (!run?.ticketId || !bot || map.has(run.ticketId)) continue
    const previous = map.get(`index:${run.ticketId}`)
    if (!previous || String(run.startedAt ?? '') >= String(previous.at ?? '')) {
      map.set(`index:${run.ticketId}`, { at: run.startedAt, bot })
    }
  }
  for (const [key, entry] of [...map]) {
    if (!key.startsWith('index:')) continue
    const ticketId = key.slice(6)
    if (!map.has(ticketId)) map.set(ticketId, entry)
    map.delete(key)
  }
  return map
}

function resolvedBotOf(ticket, bots) {
  const direct = typeof ticket?.bot === 'string' && ticket.bot ? ticket.bot
    : typeof ticket?.bot?.id === 'string' && ticket.bot.id ? ticket.bot.id
      : typeof ticket?.botId === 'string' && ticket.botId ? ticket.botId : null
  return direct ?? bots?.get(ticket?.id)?.bot ?? null
}
/** A person accepted a deployed Ticket on UAT; it leaves the "waiting for a human" queue but keeps its deploy record. */
const acceptedOf = ticket => ticket?.links?.acceptance?.ok === true

// ---------------------------------------------------------------------------
// Actionable inbox (P0 contract §1.4): five derived kinds, frozen dedupe keys.
// ---------------------------------------------------------------------------
const INBOX_PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, info: 3 }
// Only `deployed` is a verification a person can perform: `mr-open` / `ci-passed` are observations the engine keeps
// advancing by itself, so offering them as blocking inbox items produced work nobody could settle (the panel's
// `canAccept` refuses them, and a blocking item cannot be resolved by hand). A repo that accepts after the merge is
// handled by `acceptsMerged` below.
const ACCEPT_STATUSES = ['deployed']
const FAILURE_STATUSES = ['failed', 'ci-failed', 'deploy-failed']

const DECISION_KINDS = ['accept', 'reopen', 'stop', 'ignore', 'unavailable']

/** Human text for the filter codes the rules engine writes on an ignored decision (contract §4 octo.filtered). */
const FILTER_REASON_TEXT = {
  contextOnly: '代码/SQL 片段（保存为后续请求的上下文）',
  highRisk: '命中高风险主题（生产 / DDL / 合并 / 密钥）',
  sourceNotWatched: '不在监听群',
  senderNotAllowed: '发送者不在允许名单',
  notText: '不是文本消息',
  // hybrid mode: the model gated a rule-accepted message. Every one of these stays replayable from the sources page
  // (replay re-runs the rules and is the operator's manual override).
  modelSkip: '模型判定不是仓库/工作区任务',
  modelRisk: '模型判定为高风险，转人工',
  modelUncertain: '模型判定不确定，转人工',
}

/** Stable `status.*` twin for a filter reason code; unknown codes stay untranslated (no twin). */
function filterReasonI18n(code, topic) {
  switch (code) {
    case 'contextOnly': return { code: 'status.filter.context-only' }
    case 'highRisk':
      return topic
        ? { code: 'status.filter.high-risk', values: { topic } }
        : { code: 'status.filter.high-risk-generic' }
    case 'sourceNotWatched': return { code: 'status.filter.source-not-watched' }
    case 'senderNotAllowed': return { code: 'status.filter.sender-not-allowed' }
    case 'notText': return { code: 'status.filter.not-text' }
    case 'modelSkip': return { code: 'status.filter.model-skip' }
    case 'modelRisk': return { code: 'status.filter.model-risk' }
    case 'modelUncertain': return { code: 'status.filter.model-uncertain' }
    default: return undefined
  }
}

const CONTEXT_WINDOW_MS = 10 * 60 * 1000

// P1 §1/§2: bounds and enums shared by the raw-signal log and the acceptance ledger.
const SIGNAL_TEXT_MAX = 2000
/** `signalsView` rows carry the full body only when the 160-char preview shortened it (U-05). */
const SIGNAL_ROW_TEXT_PREVIEW = 160
const SIGNAL_ROW_TEXT_MAX = 1000
const SIGNAL_STATUSES = ['pending', 'processed', 'ignored', 'skipped', 'failed']
const REPLAYABLE_SIGNAL_STATUSES = ['skipped', 'ignored', 'failed']
// A signal that already reached an outcome is final: after a cursor rollback (a later message failed) the next poll
// re-reads the already-judged messages, and re-judging them built a second Trigger/Decision/Ticket for one message.
// `command` is a group instruction the engine consumed before intake (目标：/收到/不对…). It is a fact for the flow page,
// never a candidate: re-reading it after a cursor rollback must not run the command a second time.
const TERMINAL_SIGNAL_STATUSES = ['processed', 'ignored', 'command']
const ACCEPTANCE_INTENTS = ['unmet', 'new-idea', 'no-evidence']

// P2 §1.2: the Ticket automation scheduler ticks on its own short clock (independent of the Octo poll cadence).
const SCHEDULE_TICK_MS = 15_000
// P2 §2.3: an automatic verification may wake at most this many times for one MR head commit.
const MAX_AUTO_VERIFY = 3
// The budget caps observations per head, but a merge or deploy that lands late still needs one: after this long the
// parked head is observed again (once), instead of a Ticket sitting at ci-pending until a person presses 验证.
const AUTO_VERIFY_STALE_MS = 10 * 60 * 1000
// A conflicting auto-merge gets at most this many unattended repair runs (rebase → rebuild → force-push). Past it the
// Ticket stays `merge-blocked`: an endless repair loop would burn worker runs on the same conflict.
const AUTO_REPAIR_LIMIT = 2
// Goal auto-advance (only with executor.autoRun + goal-linked Tickets): each manual decision point is retried at most
// this many times before the Ticket parks for a person again.
const AUTO_ADVANCE_GATE_RELEASES = 2
const AUTO_ADVANCE_CI_REPAIRS = 2
const AUTO_ADVANCE_CI_REPAIRS_TOTAL = 4
const AUTO_ADVANCE_VERIFY_MS = 60_000

/**
 * Was this failure a transport-level one (no answer from the platform), rather than a verdict on the commit?
 * The auto-verify wake-ups are budgeted per head SHA, and a timeout must not spend one of the three.
 */
function transportFailure(error) {
  const code = error?.code ?? error?.cause?.code
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)) return true
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return true
  return /timeout|timed out|network|fetch failed|ECONNRESET|ETIMEDOUT/i.test(String(error?.message ?? ''))
}
// P2 §3.1: the human quality labels and their bounds.
const SIGNAL_LABELS = ['correct', 'false_wake', 'missed_wake', 'cleared']
const MAX_SIGNAL_LABELS = 50
const LABEL_COUNTS_WINDOW = 1000
const SIGNAL_NOTE_MAX = 300

// P2-9 run-quality rollup: frozen classification sets and bounds from the p2c contract §1.
const METRICS_WINDOWS = { '24h': DAY_MS, '7d': 7 * DAY_MS }
const METRICS_FAILED_STOP_REASONS = new Set(['error', 'timeout', 'worker_failed', 'no_changes', 'gate_failed',
  'prepare_failed', 'bootstrap_failed', 'guard_failed', 'commit_failed', 'push_failed', 'mr_failed'])
const METRICS_LEGACY_FAILED_STATUSES = new Set(['failed', 'ci-failed', 'deploy-failed'])
const METRICS_ERROR_MAX = 120
const METRICS_FAILURE_LIMIT = 5
const METRICS_COST_NOTE = '宿主未提供 token/成本数据'
// AC-033：目标台账里由人触发的活动种类。只统计这些，spec/ticket/deploy 等系统事件不算「人工事件」。
const METRICS_HUMAN_EVENT_KINDS = new Set(['open', 'stop', 'resume', 'resume-queued', 'range', 'correction',
  'ac-confirm', 'verdict', 'ack', 'ask', 'nudge'])
const METRICS_USAGE_NOTE = '用量只统计 worker 实际回报的 run；缺失不计为 0'

/** Collapse whitespace and clip a human message for grouped failure reasons. */
/**
 * The host's preset catalogue (§4.3): a bot may only name a preset the host actually ships. `undefined` means the
 * host would not answer, and then no preset claim is made — an unknown preset is not invented from a failed call.
 */
async function hostPresetIds(ctx) {
  const service = ctx?.get?.('agentPresets')
  if (!service || typeof service.list !== 'function') return undefined
  try {
    const listed = await service.list()
    const ids = (Array.isArray(listed) ? listed : [])
      .map(item => (typeof item === 'string' ? item : item?.id)).filter(id => typeof id === 'string' && id)
    return ids.length ? ids : undefined
  } catch {
    return undefined
  }
}

/**
 * Each model's real reasoning-effort list, keyed `provider/model` (§9.3). Read from the host's llm service, because
 * only the adapter knows what a model accepts; a model the host cannot resolve is left out (no conclusion).
 */
async function effortTableOf(ctx, bots) {
  const llm = ctx?.get?.('llm')
  if (!llm || typeof llm.resolveModel !== 'function') return undefined
  const keys = new Set()
  for (const bot of bots) {
    const provider = bot?.model?.provider
    const model = bot?.model?.model
    if (typeof provider === 'string' && provider && typeof model === 'string' && model) keys.add(`${provider}/${model}`)
  }
  const table = {}
  for (const key of keys) {
    const [provider, model] = key.split('/')
    try {
      const info = await llm.resolveModel(provider, model)
      const efforts = info?.reasoning?.efforts
      if (Array.isArray(efforts)) table[key] = efforts.map(item => (typeof item === 'string' ? item : item?.id)).filter(id => typeof id === 'string')
    } catch { /* unresolved on this host: no effort conclusion */ }
  }
  return Object.keys(table).length ? table : undefined
}

function clipReason(value, max = METRICS_ERROR_MAX) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** Nearest-rank percentile over an ascending array (0 for an empty one). */
export function percentileOf(sorted, fraction) {
  if (!sorted.length) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return sorted[index]
}

/** One run category (p2c §1), legacy rows included: no stopReason falls back to the status set. */
function runCategoryOf(run) {
  const stopReason = run?.stopReason
  if (stopReason === 'done') return 'succeeded'
  if (METRICS_FAILED_STOP_REASONS.has(stopReason)) return 'failed'
  if (stopReason === 'stopped') return 'stopped'
  if (stopReason === 'interrupted') return 'interrupted'
  if (stopReason === 'waiting_for_human') return 'parked'
  if (run?.status === 'running') return 'running'
  // Legacy runs have no stopReason at all; an unknown reason also falls back to the status rather than disappearing.
  return METRICS_LEGACY_FAILED_STATUSES.has(run?.status) ? 'failed' : 'succeeded'
}

/**
 * Stable external id for one source event (P1 §2.1): `octo` / `<chatId>:<messageId>` with the event id as the
 * fallback when a message has no message id. It is the dedupe key of the signal log, so it must be stable across polls.
 */
function signalExternalId({ channelId, messageId, eventId, seq, at }) {
  const scope = channelId !== undefined && channelId !== null && channelId !== '' ? String(channelId) : 'unknown'
  const ref = messageId ?? eventId ?? seq ?? at
  const tail = ref !== undefined && ref !== null && ref !== '' ? String(ref) : `unknown-${Date.now()}`
  return `${scope}:${tail}`
}

/** The dedupe identity of one raw source event — shared by the writer and by the reader that asks "already consumed?". */
function signalKeyOf(candidate, raw = {}) {
  const channelId = candidate.channelId !== undefined && candidate.channelId !== null && candidate.channelId !== ''
    ? String(candidate.channelId)
    : raw.channelId !== undefined && raw.channelId !== null && raw.channelId !== ''
      ? String(raw.channelId) : undefined
  const messageId = candidate.messageId ?? raw.messageId
  const eventId = candidate.eventId ?? raw.eventId
  const seq = candidate.seq ?? raw.messageSeq ?? raw.seq
  const at = typeof candidate.at === 'string' && candidate.at
    ? candidate.at
    : typeof raw.at === 'string' && raw.at ? raw.at : undefined
  return { channelId, messageId, eventId, seq, at, externalId: signalExternalId({ channelId, messageId, eventId, seq, at }) }
}

/** First filter code of a decision's reason list (what the panel shows as `skipReason` for an ignored signal). */
function decisionCodeOf(decision) {
  if (!Array.isArray(decision?.reason)) return undefined
  return decision.reason.find(item => item && typeof item.code === 'string' && item.code)?.code
}

const inWindow = (value, since) => typeof value === 'string' && value >= since

/** Latest ISO timestamp out of an array, or undefined when there is none. */
function latestOf(values) {
  let best
  for (const value of values) if (typeof value === 'string' && (!best || value > best)) best = value
  return best
}

/** Trigger/decision/ticket counts inside the 24h window (contract §4 flow24h). */
/**
 * Rule ledger for the overview: how many judged messages each policy rule passed in the 24h window. Computed from the
 * full decision store (the status payload only carries the latest 20 decisions), so the panel never undercounts.
 * → { judged, rules: [{ name, hits }] } (rules sorted by hits, then name).
 */
function rules24hOf(state, windowStart) {
  const counts = new Map()
  let judged = 0
  for (const decision of Object.values(state.decisions ?? {})) {
    if (!inWindow(decision.at, windowStart)) continue
    judged += 1
    for (const rule of Array.isArray(decision.rules) ? decision.rules : []) {
      const name = rule.name ?? rule.id
      if (!name) continue
      const entry = counts.get(name) ?? { hits: 0, blocked: 0 }
      if (rule.matched) entry.hits += 1
      else entry.blocked += 1
      counts.set(name, entry)
    }
  }
  // Interception-first: a rule that blocked something is the interesting row; ties fall back to pass volume.
  return { judged, rules: [...counts.entries()].map(([name, entry]) => ({ name, hits: entry.hits, blocked: entry.blocked }))
    .sort((left, right) => right.blocked - left.blocked || right.hits - left.hits
      || String(left.name).localeCompare(String(right.name))) }
}

function flowOf(state, windowStart) {
  const triggers = Object.values(state.triggers ?? {}).filter(trigger => inWindow(trigger.at, windowStart))
  const decisions = Object.values(state.decisions ?? {}).filter(decision => inWindow(decision.at, windowStart))
  const tickets = Object.values(state.tickets ?? {}).filter(ticket => inWindow(ticket.createdAt, windowStart))
  const accepted = decisions.filter(decision => decision.kind === 'accept').length
  const filtered = decisions.filter(decision => decision.kind === 'ignore').length
  // Outbound failures: the executor records `replyError` on a run when the Octo reply could not be sent.
  const dropped = (state.runs ?? []).filter(run => inWindow(run.startedAt, windowStart) && run.replyError).length
  // Prototype topbar「今日已交付」: a Ticket counts as delivered in the window when it reached `deployed` inside it —
  // the deployment record's own timestamp, not `updatedAt`, which any later edit would move.
  const delivered = tickets.filter(ticket => ticket.status === 'deployed'
    && inWindow(ticket.links?.deployment?.at, windowStart)).length
  return { windowStart, received: triggers.length, filtered, judged: decisions.length, accepted,
    tickets: tickets.length, dropped, delivered }
}

/** Ignored decisions in the window joined with the trigger text that was filtered out (contract §4 `sources[].filtered`). */
function filteredMessagesOf(state, windowStart) {
  return Object.values(state.decisions ?? {})
    .filter(decision => decision.kind === 'ignore' && inWindow(decision.at, windowStart))
    .sort((left, right) => String(right.at ?? '').localeCompare(String(left.at ?? '')))
    .slice(0, 20)
    .map(decision => {
      const triggerId = decision.triggerIds?.[0]
      const trigger = triggerId ? state.triggers?.[triggerId] : undefined
      const reason = Array.isArray(decision.reason) ? decision.reason[0] : undefined
      const code = reason?.code ?? 'unknown'
      const topic = code === 'highRisk' ? reason?.values?.topic : undefined
      const reasonI18n = filterReasonI18n(code, topic)
      return {
        id: trigger?.id ?? triggerId ?? decision.id,
        at: trigger?.at ?? decision.at,
        text: String(trigger?.text ?? ''),
        reasonCode: code,
        reason: topic ? `命中高风险主题：${topic}` : FILTER_REASON_TEXT[code] ?? code,
        ...(reasonI18n ? { reasonI18n } : {}),
        threadKey: decision.threadKey,
        decisionId: decision.id,
      }
    })
}

/** State of the Octo intake: off when live.json is disabled, error when it cannot poll, ready after a successful poll. */
function octoStatusOf(loaded, stored) {
  if (loaded.error) return { state: 'error', detail: loaded.error }
  if (!loaded.exists) return { state: 'off', detail: '配置文件缺失',
    detailI18n: { code: 'status.source.octo.config-missing' } }
  if (!loaded.config.enabled) return { state: 'off', detail: '自动触发未启用',
    detailI18n: { code: 'status.source.octo.trigger-disabled' } }
  if (!loaded.tokens?.octo) return { state: 'error', detail: 'Octo token 未配置',
    detailI18n: { code: 'status.source.octo.token-missing' } }
  if (stored?.state === 'error') {
    if (stored.detail !== undefined && stored.detail !== null) return { state: 'error', detail: stored.detail }
    return { state: 'error', detail: '轮询失败', detailI18n: { code: 'status.source.octo.poll-failed' } }
  }
  return { state: stored?.state === 'ready' ? 'ready' : 'idle', ...(stored?.detail ? { detail: stored.detail } : {}) }
}

/** Execution-surface state for one repository: idle until the executor is on, error when MR creation has no token. */
function repoStatusOf(loaded, config, repo) {
  if (loaded.error) return { state: 'error', detail: loaded.error }
  if (!config.executor.enabled) return { state: 'idle', detail: '执行器未启用',
    detailI18n: { code: 'status.source.repo.executor-disabled' } }
  if (repo.gitlab.createMr === 'api' && !repoToken(loaded, repo)) {
    return { state: 'error', detail: `${repo.name} 的 GitLab token 未配置`,
      detailI18n: { code: 'status.source.repo.gitlab-token-missing', values: { repo: repo.name } } }
  }
  return { state: 'ready' }
}

/** The source registry the panel renders (contract §4/§12: Octo plus one execution card per repository). */
function sourceStatuses(loaded, state, flow) {
  const config = loaded.config
  const repos = configRepos(config)
  const tickets = Object.values(state.tickets ?? {})
  const octo = octoStatusOf(loaded, state.sources?.octo)
  const octoCard = {
    id: 'octo',
    kind: 'source',
    title: { zh: 'Octo 群消息', en: 'Octo group' },
    state: octo.state,
    ...(octo.detail ? { detail: octo.detail } : {}),
    ...(octo.detailI18n ? { detailI18n: octo.detailI18n } : {}),
    ...(state.sources?.octo?.at ? { lastAt: state.sources.octo.at } : {}),
    enabled: Boolean(config.enabled),
    config: {
      watchChatIds: config.octo.watchChatIds,
      chatTitles: config.octo.chatTitles,
      allowAnyHuman: config.octo.allowAnyHuman,
      allowSenderIds: config.octo.allowSenderIds,
      chatRepos: config.octo.chatRepos ?? {},
      defaultRepo: config.defaultRepo,
    },
    stats: { received: flow.received, filtered: flow.filtered, accepted: flow.accepted },
    filtered: filteredMessagesOf(state, flow.windowStart),
  }
  const repoCards = repos.map(repo => {
    const own = tickets.filter(ticket => ticketRepo(config, ticket)?.id === repo.id)
    const status = repoStatusOf(loaded, config, repo)
    const tokenConfigured = Boolean(repoToken(loaded, repo))
    const lastAt = latestOf(own.flatMap(ticket => [
      ticket.links?.verification?.at, ticket.links?.deployment?.uat?.checkedAt]))
    return {
      id: `gitlab:${repo.id}`,
      kind: 'execution',
      repoId: repo.id,
      title: { zh: repo.name, en: repo.name },
      state: status.state,
      ...(status.detail ? { detail: status.detail } : {}),
      ...(status.detailI18n ? { detailI18n: status.detailI18n } : {}),
      ...(lastAt ? { lastAt } : {}),
      enabled: Boolean(config.executor.enabled),
      config: {
        project: repo.gitlab.project,
        baseUrl: repo.gitlab.baseUrl,
        targetBranch: repo.gitlab.targetBranch,
        tokenConfigured,
        ...repo.gitlab.uatUrl ? { uatUrl: repo.gitlab.uatUrl } : {},
        verifyMode: repo.verifyMode,
        acceptance: repo.acceptance,
      },
      stats: {
        tickets: own.length,
        mrOpen: own.filter(ticket => ['mr-open', 'ci-pending', 'ci-passed', 'merge-pending', 'merge-blocked']
          .includes(ticket.status)).length,
        deployed: own.filter(ticket => ticket.status === 'deployed').length,
        failed: own.filter(ticket => stageOf(ticket.status) === 'failed').length,
      },
    }
  })
  return [octoCard, ...repoCards]
}

/** Stage used by counts and views: accepted tickets are done; manual repos wait for a person after the merge. */
function ticketStageOf(config, ticket, ended) {
  if (historicalTicket(ticket, ended)) return 'done'
  if (ticket.links?.acceptance?.ok === true) return 'done'
  const repo = ticketRepo(config, ticket)
  if (repo?.acceptance === 'merged' && ticket.status === 'merged') return 'waiting'
  return stageOf(ticket.status)
}

/** The most recently created ticket: ticketOrder is creation order, so the last live id wins. */
function latestTicketOf(state) {
  const order = Array.isArray(state.ticketOrder) ? state.ticketOrder : []
  for (let index = order.length - 1; index >= 0; index -= 1) {
    const ticket = state.tickets?.[order[index]]
    if (ticket) return ticket
  }
  return Object.values(state.tickets ?? {}).sort((left, right) =>
    String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')))[0]
}

/** Last non-empty line of a gate's captured output, clipped for an inbox summary (contract §1.4). */
function lastLineOf(value, max = 160) {
  const lines = String(value ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  return preview(lines.at(-1) ?? '', max)
}

/** The repository of a ticket, or undefined for an absent/partial config: inbox derivation must never throw. */
function safeRepoOf(config, ticket) {
  if (!config || typeof config !== 'object' || (!config.gitlab && !Array.isArray(config.repos))) return undefined
  try { return ticketRepo(config, ticket) } catch { return undefined }
}

/** Latest run of one ticket (newest startedAt), used when a ticket does not name its current run. */
function latestRunOf(runs, ticket) {
  return runs.filter(run => run.ticketId === ticket.id)
    .sort((left, right) => String(right.startedAt ?? '').localeCompare(String(left.startedAt ?? '')))[0]
}

/**
 * Derive the desired inbox from the live document (P0 contract §1.4). Pure: no writes, no throws on empty state or
 * a missing config. The seven kinds and their dedupe keys are the contract: gate / accept / publish / failure /
 * merge / source / engine (`publish` was added for a finished dry run whose next step — publishing the MR — needs a
 * person; `merge` for an auto-merge GitLab refuses, whose next step is either a repair push or a human decision).
 */
export function deriveInboxItems(options = {}) {
  const { state, loaded, lastError, ended = new Set(), now = new Date().toISOString() } = /** @type {any} */ (options)
  const doc = state && typeof state === 'object' ? state : {}
  const config = loaded?.config
  const runs = Array.isArray(doc.runs) ? doc.runs : []
  const items = []
  for (const ticket of Object.values(doc.tickets ?? {})) {
    if (!ticket || typeof ticket !== 'object' || historicalTicket(ticket, ended)) continue
    const ticketId = ticket.id
    if (!ticketId) continue
    const title = String(ticket.title ?? ticketId)
    // The cockpit groups「需要你」items under the goal that owns the Ticket; carry the link instead of guessing it from a title.
    const goalRef = typeof ticket.goalId === 'string' && ticket.goalId ? { goalId: ticket.goalId } : {}
    const repo = safeRepoOf(config, ticket)
    const run = (ticket.runId ? runs.find(candidate => candidate.id === ticket.runId) : undefined) ?? latestRunOf(runs, ticket)
    const runId = ticket.runId ?? run?.id
    const gate = ticket.pendingGate
    if (ticket.status === 'gate-blocked' && gate) {
      items.push({
        kind: 'gate',
        blocking: true,
        priority: 'urgent',
        title: `闸门 ${gate.name ?? ''} 未通过，等待你处理`,
        summary: lastLineOf(gate.outputTail),
        refs: { ticketId, ...(runId ? { runId } : {}), ...goalRef },
        dedupeKey: `gate:${ticketId}:${runId ?? 'none'}`,
      })
    }
    const merge = ticket.links?.autoMerge
    if (ticket.status === 'ci-passed' && ticket.workflow?.requiresMergeAuthorization && ticket.workflow?.stopAtMr) {
      items.push({ kind: 'merge', blocking: true, priority: 'high', title: `工单「${title}」等待授权合并`,
        summary: 'MR 检查通过。请核对候选与目标分支，授权合并后自动跟踪交付。',
        refs: { ticketId, ...goalRef }, dedupeKey: `merge-authorization:${ticketId}:${ticket.links?.commit ?? ''}` })
    }
    if (ticket.status === 'merge-blocked' && merge) {
      // The reason is what tells the reader which button settles it; a bare "merge failed" is what made this invisible.
      const reasonText = merge.reason === 'conflict' ? '与目标分支冲突，需要重推修复'
        : merge.reason === 'policy' ? '仓库策略不允许自动合并，需要人工处理'
          : merge.reason === 'transient' ? '合并状态暂时不可判定' : (merge.error ?? '合并被拒绝')
      items.push({
        kind: 'merge',
        blocking: true,
        priority: merge.reason === 'conflict' ? 'high' : 'normal',
        title: `工单「${title}」合并被阻塞`,
        summary: [repo?.name ?? ticket.repoId, reasonText, merge.detail].filter(Boolean).join(' · '),
        refs: { ticketId, ...(repo?.id ? { repoId: repo.id } : {}), ...(merge.iid ? { iid: merge.iid } : {}), ...goalRef },
        // A repaired head is a different problem: the dedupe key follows the MR head so the old item resolves itself.
        dedupeKey: `merge:${ticketId}:${ticket.links?.mergeRequest?.headSha ?? merge.at ?? 'none'}`,
      })
    }
    const acceptsMerged = repo?.acceptance === 'merged' && ticket.status === 'merged'
    if ((ACCEPT_STATUSES.includes(ticket.status) || acceptsMerged) && ticket.links?.acceptance?.ok !== true) {
      items.push({
        kind: 'accept',
        blocking: true,
        priority: 'normal',
        title: `工单「${title}」等待验收`,
        summary: [repo?.name ?? ticket.repoId, ticket.status].filter(Boolean).join(' · '),
        refs: { ticketId, ...(repo?.id ? { repoId: repo.id } : {}), ...goalRef },
        dedupeKey: `accept:${ticketId}`,
      })
    }
    // A dry run that finished is a human decision point, not a settled Ticket: without this item the overview desk
    // stayed silent while the only next step (publish the MR) lived on the execution page.
    // Two runs land on `ready` with work that is finished but not delivered: a dry run, and a real run whose push was
    // skipped (`executor.allowPush=false` → `run.status='gates-passed'`). Both leave publishing the MR to a person and
    // used to produce no item at all, so the desk looked settled while nothing was delivered.
    const finishedDryRun = run?.dryRun === true && run?.status === 'dry-run'
    // `summarizeRun` only wrote `dryRun` when it was true, so the field is absent on every real run — including the
    // rows already in live-state.json. "Not a dry run" is the absence of a true flag, not an explicit false one.
    const finishedUnpushed = run?.dryRun !== true && run?.status === 'gates-passed'
    if (ticket.status === 'ready' && ticket.links?.acceptance?.ok !== true && (finishedDryRun || finishedUnpushed)) {
      items.push({
        kind: 'publish',
        blocking: true,
        priority: 'normal',
        // D2-06: a run whose push was skipped is not "waiting to publish" — publishing is impossible until the switch
        // is on, so the desk says what happened and names both ways out instead of promising one button.
        title: finishedDryRun ? `工单「${title}」干跑完成，等待你确认发布`
          : `工单「${title}」改动已完成但未推送（allowPush=false）`,
        summary: finishedDryRun
          ? [repo?.name ?? ticket.repoId].filter(Boolean).join(' · ')
          : [repo?.name ?? ticket.repoId, '可在「设置 → 执行器」打开「允许推送」后再发布，或忽略并清理这张工单'].filter(Boolean).join(' · '),
        refs: { ticketId, ...(runId ? { runId } : {}), ...goalRef },
        dedupeKey: `publish:${ticketId}:${runId ?? 'none'}`,
      })
    }
    // A lost worker fails the run but keeps the Ticket retryable (`ready`, same worktree). It still needs a failure
    // item so the desk sees why the run died instead of waiting for a retry that nobody knows about.
    const workerLost = run?.stopReason === 'worker_lost' || run?.errorCode === 'worker_lost'
    if (FAILURE_STATUSES.includes(ticket.status) || (workerLost && ticket.status === 'ready')) {
      items.push({
        kind: 'failure',
        blocking: false,
        priority: 'normal',
        title: workerLost && ticket.status === 'ready' ? `工单「${title}」worker 失联，可重试` : `工单「${title}」执行失败`,
        summary: preview(run?.error ?? '', 160),
        refs: { ticketId, ...(runId ? { runId } : {}), ...goalRef },
        dedupeKey: `failure:${ticketId}:${runId ?? 'none'}`,
      })
    }
  }
  // Broken sources come from the same registry the panel renders (`status().sources`), so the two never disagree.
  let sources = []
  try {
    if (loaded && config && (config.gitlab || Array.isArray(config.repos))) {
      sources = sourceStatuses({ config, tokens: loaded.tokens ?? {} }, doc, flowOf(doc, new Date(Date.now() - DAY_MS).toISOString()))
    }
  } catch { sources = [] }
  for (const source of sources) {
    if (!source || source.enabled === false || source.state !== 'error') continue
    const name = typeof source.title === 'string' ? source.title : source.title?.zh ?? source.title?.en ?? source.id
    items.push({
      kind: 'source',
      blocking: false,
      priority: 'high',
      title: `${name} 来源异常`,
      summary: preview(source.detail ?? '', 160),
      refs: { ...(source.repoId ? { repoId: source.repoId } : {}), sourceId: source.id },
      dedupeKey: `source:${source.id}`,
    })
  }
  if (typeof lastError === 'string' && lastError.trim()) {
    items.push({
      kind: 'engine',
      blocking: false,
      priority: 'high',
      title: '引擎错误',
      summary: preview(lastError, 160),
      refs: {},
      dedupeKey: 'engine:last',
    })
  }
  const notifyRejections = Array.isArray(options.notify?.rejections) ? options.notify.rejections : []
  for (const row of notifyRejections) {
    if (!row || row.resolvedAt) continue
    const ticketId = row.ticketId ? String(row.ticketId) : ''
    items.push({
      kind: 'notify-rejected',
      blocking: false,
      priority: 'high',
      title: `通知发送被拒：${row.reason || row.code || ''}`,
      summary: [ticketId ? `T-${ticketId.slice(-5)}` : '', row.goalId ?? '', row.code ?? ''].filter(Boolean).join(' · '),
      refs: { ...(ticketId ? { ticketId } : {}), ...(row.goalId ? { goalId: row.goalId } : {}),
        ...(row.repoId ? { repoId: row.repoId } : {}) },
      dedupeKey: `notify-rejected:${row.id ?? row.dedupeKey ?? row.code}`,
    })
  }
  // 换版失效：每个受影响任务/实例一条待办，dedupeKey 取失效事实键——重放或重复触发不会堆出第二条。
  const invalidations = Array.isArray(options.staleInvalidations) ? options.staleInvalidations : []
  for (const fact of invalidations) {
    if (!fact || typeof fact !== 'object' || !fact.dedupeKey) continue
    const oldLabel = [fact.from?.contractRevision !== undefined ? `r${fact.from.contractRevision}` : '',
      fact.from?.target || '', fact.from?.planId || '',
      fact.from?.planRevision !== undefined ? `p${fact.from.planRevision}` : ''].filter(Boolean).join('@') || '旧版本'
    const newLabel = [fact.to?.contractRevision !== undefined ? `r${fact.to.contractRevision}` : '',
      fact.to?.target || '', fact.to?.planId || '',
      fact.to?.planRevision !== undefined ? `p${fact.to.planRevision}` : ''].filter(Boolean).join('@') || '新版本'
    items.push({
      // Invalidation is historical. Any actual request for a decision comes from the current workflow/plan.
      kind: 'stale-decision',
      blocking: false,
      priority: 'normal',
      title: `${oldLabel} 的旧输入已失效，已保留历史记录`,
      summary: `旧版本 ${oldLabel} 的${String(fact.inputKind ?? '')}输入不能授权 ${newLabel} · 原因：${fact.reasonCode ?? 'stale'}`,
      refs: {
        ...(fact.goalId ? { goalId: String(fact.goalId) } : {}),
        ...(fact.collaborationId ? { collaborationId: String(fact.collaborationId) } : {}),
        ...(fact.taskId ? { taskId: String(fact.taskId) } : {}),
        ...(fact.instanceId ? { instanceId: String(fact.instanceId) } : {}),
        ...(fact.ticketId ? { ticketId: String(fact.ticketId) } : {}),
        inputKind: String(fact.inputKind ?? ''),
        oldVersion: oldLabel, newVersion: newLabel, reasonCode: String(fact.reasonCode ?? 'stale'),
        at: fact.at ?? '',
      },
      dedupeKey: `stale:${String(fact.dedupeKey)}`,
    })
  }
  for (const item of /** @type {any[]} */ (items)) {
    if (item.impact === undefined) item.impact = item.kind === 'compliance' ? 3 : 2
  }
  return items
}

function idsOf() {
  return { triggerId: recordId('trg'), decisionId: recordId('dec'), ticketId: recordId('tkt') }
}

/**
 * Source filtering shared by both intake paths. The events path used to run only the channel checks, so once
 * `allowAnyHuman` was on, the bot's own replies came back as fresh candidates (self-wake loop) and non-text rows were
 * judged as messages. One guard keeps the two paths honest.
 */
function messageSkipReason(message, config) {
  const channelId = message.channelId
  if (channelId === undefined || channelId === null || channelId === '') return 'channel-missing'
  if (!config.octo.watchChatIds.includes(String(channelId))) return 'chat-not-watched'
  if (!message.fromUid) return 'system-message'
  if (Number(message.contentType) !== 1) return 'not-text'
  if (config.octo.botUid && message.fromUid === config.octo.botUid) return 'bot-self'
  // Octo robot accounts end with `_bot`; a group may contain other bots besides ours, and none should open tickets.
  if (/_bot$/.test(message.fromUid)) return 'bot-sender'
  const prefix = config.octo.replyPrefix
  if (prefix && String(message.text ?? '').trim().startsWith(prefix)) return 'self-reply'
  return undefined
}

/** A candidate message from the event queue, after source filtering. */
export function candidateOf(event, config) {
  const skip = messageSkipReason(event, config)
  if (skip) return { skip }
  const channelText = String(event.channelId)
  const repoId = config.octo.chatRepos?.[channelText] ?? config.defaultRepo
  // A disabled repository receives no new Tickets: decide that here, before judging. Judging first and filtering at
  // persist time marked the signal processed (unreplayable) and counted it as accepted for a Ticket never written.
  if (!repoAcceptsWork(config, repoId)) return { skip: 'repo-disabled' }
  return {
    eventId: event.eventId,
    messageId: event.messageId,
    seq: event.seq,
    fromUid: event.fromUid,
    channelId: channelText,
    channelType: typeof event.channelType === 'number' ? event.channelType : config.octo.channelType,
    contentType: event.contentType,
    text: event.text ?? '',
    at: event.at,
    threadTitle: config.octo.chatTitles?.[channelText],
    repoId,
    ...quoteForwardFieldsOf(event),
    ...idsOf(),
  }
}

/** A candidate message from one message-sync row (exported for the shadow-sample collector). */
export function candidateOfSync(message, config) {
  const skip = messageSkipReason(message, config)
  if (skip) return { skip }
  const channelText = String(message.channelId)
  const repoId = config.octo.chatRepos?.[channelText] ?? config.defaultRepo
  if (!repoAcceptsWork(config, repoId)) return { skip: 'repo-disabled' }
  return {
    eventId: undefined,
    messageId: message.messageId,
    seq: message.messageSeq,
    fromUid: message.fromUid,
    channelId: channelText,
    channelType: Number.isFinite(message.channelType) ? message.channelType : config.octo.channelType,
    contentType: message.contentType,
    text: message.text ?? '',
    at: message.at,
    threadTitle: config.octo.chatTitles?.[channelText],
    repoId,
    ...quoteForwardFieldsOf(message),
    ...idsOf(),
  }
}

/** Keep the source's trusted quote/forward evidence for the plan-reply parser (never inferred from text). */
function quoteForwardFieldsOf(source) {
  if (!source || typeof source !== 'object') return {}
  const out = {}
  for (const key of ['quoted', 'forwarded', 'quote', 'forward', 'quotedBy', 'forwardedBy',
    'quoteMessageId', 'quote_message_id', 'forwardFrom', 'forward_from', 'quotedMessage', 'quoted_message']) {
    if (source[key] !== undefined) out[key] = source[key]
  }
  if (source.raw !== undefined) out.raw = source.raw
  if (source.payload !== undefined) out.payload = source.payload
  return out
}

/** A disabled repository keeps its history but receives no new Tickets (intake filters here, dispatch in autoExecute). */
function repoAcceptsWork(config, repoId) {
  return repoOf(config, repoId)?.enabled !== false
}

/** Merge one record set into the engine document. */
function absorb(doc, records) {
  doc.threads = doc.threads ?? {}
  doc.triggers = doc.triggers ?? {}
  doc.decisions = doc.decisions ?? {}
  doc.tickets = doc.tickets ?? {}
  doc.ticketOrder = doc.ticketOrder ?? []
  for (const record of records) {
    const existing = doc.threads[record.thread.key]
    if (existing) existing.lastAt = record.thread.lastAt
    else doc.threads[record.thread.key] = record.thread
    doc.triggers[record.trigger.id] = record.trigger
    doc.decisions[record.decision.id] = record.decision
    if (record.ticket) {
      doc.tickets[record.ticket.id] = record.ticket
      doc.ticketOrder.push(record.ticket.id)
      // P1 §5: the activity log starts at creation, so every later status/run/gate row has a "where it began".
      appendActivity(record.ticket, {
        kind: 'created', actorKind: 'system', to: record.ticket.status,
        detail: `由 ${record.trigger?.source ?? '来源'} 请求创建：${preview(record.trigger?.text ?? record.ticket.title, 120)}`,
        refs: { triggerId: record.trigger?.id, decisionId: record.decision?.id },
      })
    }
  }
}

/**
 * Per-bot aggregates over its recent runs (§5.5): pass rate, gate pass rate, average repair rounds and median
 * wall-clock duration. Ratios are 0–1 and omitted when no run supports them; no runs means an empty object.
 * @param {any[]} runs newest-first, already windowed
 */
function summarizeBotRuns(runs) {
  if (!Array.isArray(runs) || !runs.length) return {}
  let passed = 0
  let gated = 0
  let gatePassed = 0
  let repairs = 0
  let degraded = 0
  let lastAt
  const durations = []
  for (const run of runs) {
    const startedAt = typeof run.startedAt === 'string' ? run.startedAt : undefined
    if (startedAt && (!lastAt || startedAt > lastAt)) lastAt = startedAt
    if (runCategoryOf(run) === 'succeeded') passed += 1
    if (Array.isArray(run.gates) && run.gates.length) {
      gated += 1
      if (run.gates.every(gate => gate?.exitCode === 0 && gate?.timedOut !== true)) gatePassed += 1
    }
    repairs += Number(run.repair?.attempts) || 0
    if (run.bot?.degraded) degraded += 1
    const start = Date.parse(run.startedAt ?? '')
    const end = Date.parse(run.completedAt ?? '')
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) durations.push(end - start)
  }
  durations.sort((left, right) => left - right)
  const medianMs = durations.length
    ? (durations.length % 2 ? durations[(durations.length - 1) / 2]
      : Math.round((durations[durations.length / 2 - 1] + durations[durations.length / 2]) / 2))
    : undefined
  const ratio = (part, whole) => whole ? Math.round((part / whole) * 100) / 100 : undefined
  return {
    runs: runs.length,
    passed,
    passRate: ratio(passed, runs.length),
    ...(gated ? { gatePassRate: ratio(gatePassed, gated) } : {}),
    avgRepairs: Math.round((repairs / runs.length) * 100) / 100,
    ...(medianMs !== undefined ? { medianMs } : {}),
    ...(degraded ? { degraded } : {}),
    ...(lastAt ? { lastAt } : {}),
  }
}

/** A path as the repository sees it: the panel and the group must never read this host's absolute paths. */
function repoRel(repo, value) {
  const root = String(repo?.repo ?? '')
  const text = String(value ?? '')
  return root && text.startsWith(`${root}/`) ? text.slice(root.length + 1) : text
}

export class Engine {
  /**
   * @param {object} options
   * @param {string} options.stateDir
   * @param {(line:string)=>void} options.log
   * @param {object} [options.ctx] host context (agents service, logger) used by auto-run workers
   * @param {object} [options.deps] injection seam for tests: { loadConfig, createClient }
   */
  constructor({ stateDir, log, ctx, deps = {} }) {
    this.stateDir = stateDir
    // Host context is required by the DSH worker (agents service); auto-run must carry it exactly like manual runs.
    this.ctx = ctx
    this.log = log ?? (() => {})
    this.deps = deps
    this.state = new LiveState(stateDir)
    this.inbox = new InboxStore(stateDir)
    this.notify = new NotifyStore(stateDir)
    this.attentionPins = new AttentionPinsStore(stateDir)
    this.notifyMigrationDone = false
    this.notifyPumpQueue = undefined
    this.notifyPumpedAt = 0
    // P1 stores: the raw signal log, the full operation ledger and the acceptance rounds. The executor writes the
    // latter two through these instances (the engine only creates/loads them and owns the human-facing views).
    this.signals = new SignalStore(stateDir)
    this.operations = new OperationStore(stateDir)
    this.acceptance = new AcceptanceStore(stateDir)
    this.evidence = new EvidenceStore(stateDir)
    // Persistent site ownership/queue ledger (UC-WRITE-SERIALIZATION), shared by the executor and projections.
    this.sites = new SiteOwnershipStore({ stateDir })
    this.pendingSiteDispatches = []
    // §13 goals: the convergence record beside live-state.json. It owns no timer — the existing schedule tick and poll
    // call goalTick(), which is throttled so a busy poll cannot rewrite goals.json.
    this.goals = new GoalStore({ stateDir, log: this.log })
    // T04: the tick advances workflow goals through the controller, which needs the engine's live Tickets/runs.
    this.goals.engine = this
    // 岗位定义（版本化）与 Agent 实例：独立于旧 Bot 存储，持久化在 <stateDir>/roles.json。
    this.roles = new RoleStore({ stateDir, log: this.log })
    this.bridge = new CrossBackendBridge({ stateDir })
    this.handoffPackages = new HandoffPackageStore({ stateDir })
    this.roles.handoffPackages = this.handoffPackages
    this.roles.handoffAuthorities = input => this.handoffAuthorities(input)
    // 协同/计划/事件/结论包台账：持久化在 <stateDir>/coordination.json。
    this.coordination = new CoordinationStore({
      stateDir, log: this.log, targetOfGoal: goalId => this._coordinationTargetOf(goalId),
      evaluateEvidence: (input, options) => teamLedger(this, input) ?? (options?.projectionOnly || this.disposed ? null : this.goals.evaluateEvidence(input?.goalId, {
        acIds: input?.acIds, planId: input?.planId, planRevision: input?.planRevision, target: input?.target,
      })),
    })
    this.coordination.handoffPackages = this.handoffPackages
    this.coordinatorRuns = new Map()
    this.activeCoordinatorCalls = new Set()
    this.goalTickAt = 0
    /** @type {Set<string>} backends whose CLI smoke is running right now (rendered as `checking`) */
    this.smokeRunning = new Set()
    /** @type {Record<string, {at: string, reason: string, reasonI18n?: {code: string, values?: Record<string, any>}}>}
     *  last failed smoke per backend, shown instead of "no evidence" */
    this.smokeFailures = {}
    /** @type {Record<string, number>} last smoke attempt per backend, so a view refresh cannot retry in a loop */
    this.smokeAttempts = {}
    this.client = undefined
    this.clientToken = undefined
    this.timer = undefined
    this.verifyTimer = undefined
    this.scheduleTimer = undefined
    this.dispatchQueue = undefined
    this.polling = false
    this.pollingToken = undefined
    // Shadow-mode decision model (judge.js): in-memory counters for the status surface. The per-decision answer is
    // persisted on `decision.shadow`; nothing here influences intake.
    this.judgeStats = { calls: 0, ok: 0, errors: 0, skipped: 0, lastAt: undefined, lastLatencyMs: undefined, lastError: undefined }
    // hybrid-mode counters (the model sits in the intake path, not after it): judged candidates + rule fallbacks.
    this.hybridStats = { calls: 0, fallbacks: 0 }
    // The reason shadow mode cannot call the model, logged once per transition instead of once per poll.
    this.judgeDisabledReason = undefined
    // P2-1 scheduler state: a re-entrancy flag for the tick and a per-Ticket set so one Ticket never runs twice at once.
    this.scheduleTicking = false
    this.scheduleTickToken = /** @type {object | undefined} */ (undefined)
    this.scheduleDispatching = new Set()
    this.scheduleDispatchQueue = undefined
    this.lastStatus = { phase: 'starting' }
    this.started = false
    // A successful load() makes the engine reusable: createEngine() loads once and start() must not load again.
    this.loaded = false
    // Set by stop(): runs still in flight must end instead of writing their stale document over the next engine's
    // (D2-05). `load()` clears it so a stopped engine can be started again.
    this.disposed = false
    this.lifecycleToken = {}
  }

  async load() {
    // Compatibility guard: an independent kernel directory belongs to the standalone control entry. Refuse before any
    // store load or reconcile so the embedded Engine can never become a second writer.
    if (kernelStatePresent(this.stateDir)) {
      throw Object.assign(new Error('状态目录包含独立内核存储：内嵌 Engine 拒绝启动，避免双重写入'),
        { code: 'KERNEL_INDEPENDENT_MODE' })
    }
    this.disposed = false
    this.loaded = false
    await this.state.load()
    await this.inbox.load()
    await this.notify.load()
    try { await this.attentionPins.load() } catch (error) { this.log(`attention pins load failed: ${this.errorText(error)}`) }
    await this.signals.load()
    const operations = await this.operations.load()
    await this.acceptance.load()
    try { await this.evidence.load() } catch { this.evidence = new EvidenceStore(this.stateDir) }
    try { await this.goals.load() } catch (error) { this.log(`goals load failed: ${this.errorText(error)}`) }
    try {
      await this.sites.load()
      const recovered = await this.sites.recover({ observe: claim => this.observeSiteClaim(claim),
        accept: claim => this.siteQueueAccept(claim) })
      for (const claim of recovered.promoted ?? []) this.enqueueSiteDispatch(claim.ticketId)
      if (recovered.unknown.length) this.log(`sites: ${recovered.unknown.length} unknown occupancy retained for reconciliation`)
    } catch (error) { this.log(`sites load/recover failed: ${this.errorText(error)}`) }
    try {
      for (const goal of this.goals.list()) {
        if (goal.state === 'done') await retireHeldTickets(this, goal.id, { reason: 'goal-done' })
      }
    } catch (error) { this.log(`retire closed goal holds failed: ${this.errorText(error)}`) }
    // D-06：上线/重启时收口存量 stopped 目标下遗留的非终态工单，并挂起其工作流台账（幂等）。
    try {
      for (const goal of this.goals.list()) {
        if (goal.state === 'done' || goal.stopped !== true) continue
        await this.stopOpenTickets(goal.id, { by: 'reconcile', note: '启动时收口已停止目标的遗留工单' })
        await this.syncGoalWorkflowStopped(goal.id)
      }
    } catch (error) { this.log(`reconcile stopped goal tickets failed: ${this.errorText(error)}`) }
    try { await this.roles.load() } catch (error) { this.log(`roles load failed: ${this.errorText(error)}`) }
    try { if (!this.handoffPackages.loaded) await this.handoffPackages.load() } catch (error) { this.log(`handoff packages load failed: ${this.errorText(error)}`) }
    try {
      await this.bridge.load()
      const recovered = await this.bridge.recoverReservedOnRestart()
      if (recovered.recovered.length) this.log(`bridge: ${recovered.recovered.length} reserved attempts marked unknown after restart`)
    } catch (error) { this.log(`bridge load failed: ${this.errorText(error)}`) }
    try { await this.coordination.load() } catch (error) { this.log(`coordination load failed: ${this.errorText(error)}`) }
    try { await this.reconcileCoordinationRuns() } catch (error) { this.log(`coordination reconcile failed: ${this.errorText(error)}`) }
    try { await this.recoverCoordinatorAdoptions() } catch (error) { this.log(`coordination recovery failed: ${this.errorText(error)}`) }
    try { await this.recoverWaitOutbox() } catch (error) { this.log(`wait outbox recovery failed: ${this.errorText(error)}`) }
    await this.migrateOperations(operations)
    try { await this.migrateNotifyRouting() } catch (error) { this.log(`notify routing migration failed: ${this.errorText(error)}`) }
    await this.reconcile()
    // Recover the check projection after an upgrade or interrupted receipt write.
    for (const t of Object.values(this.state.tickets)) {
      if (t.status !== 'ci-pending' || !t.workflow?.stopAtMr || !t.goalId) continue
      try {
        const goal = this.goals.get(t.goalId)
        if (goal?.state !== 'done' || !goal.workflowRef) continue
        const ledger = (await this.goals.workflowFor(goal,{recoverRounds:false})).ensureLoaded()
        if (ledger.status !== 'completed' || ledger.outcome !== 'passed' || ledger.goalId !== goal.id
          || !ledger.nodes.some(n=>n.taskRole==='implement' && n.ticketId===t.id)) continue
        const receipt = ledger.nodes.find(n=>n.taskRole==='pr-ready' && n.status==='succeeded')?.outputs
        const { syncReadyTicket } = await import('./workflow-receipts.js')
        await syncReadyTicket(this.state,t.id,receipt)
      } catch (error) { this.log('MR receipt: '+this.errorText(error)) }
    }
    // Derive the actionable inbox once the interrupted/parked state is settled (contract §3.4).
    await this.refreshInbox()
    // A boot is the one moment the goal view must be fresh even if the throttle window is still open.
    await this.goalTick({ force: true })
    this.loaded = true
  }

  /**
   * P1 §3.2: the first load after the upgrade seeds the operation ledger from the runs still living in
   * `live-state.json`. `doc.runs` keeps accepting index rows (`summarizeRun`) from the executor afterwards, so nothing
   * is rewritten here — the full objects simply gain a durable home the panel can read one Ticket at a time.
   */
  async migrateOperations(loaded) {
    const runs = Array.isArray(this.state.runs) ? this.state.runs.filter(run => run && run.id) : []
    if (!loaded?.created || !runs.length) return { migrated: 0 }
    await this.operations.saveAll(runs)
    this.log(`migrated ${runs.length} runs from live-state.json into operations.json`)
    return { migrated: runs.length }
  }

  // ---------------------------------------------------------------------------
  // P1-1 raw signals (contract §2): every candidate — accepted, ignored or filtered out — is persisted first, so
  // "why was this message not handled" and "handle it again with today's rules" are both answerable from data.
  // ---------------------------------------------------------------------------

  /**
   * Persist one candidate before interpretation (idempotent per source event: an already-recorded event is reused).
   * `raw` is the untouched intake row, used for the ids a skipped candidate never reached.
   * → the stored signal (New or existing) | undefined when the log cannot be written.
   */
  async recordSignal(candidate, entryPoint = 'sync', raw = {}) {
    if (!this.signals?.loaded) await this.signals.load()
    const source = 'octo'
    const { channelId, messageId, eventId, seq, at, externalId } = signalKeyOf(candidate, raw)
    const existing = this.signals.byExternalId(source, externalId)
    if (existing) return existing
    const receivedAt = new Date().toISOString()
    const text = String(candidate.text ?? raw.text ?? '').slice(0, SIGNAL_TEXT_MAX)
    const address = {
      ...(channelId ? { channelId } : {}),
      ...(messageId !== undefined && messageId !== null && messageId !== '' ? { messageId: String(messageId) } : {}),
      ...(eventId !== undefined && eventId !== null && eventId !== '' ? { eventId: String(eventId) } : {}),
      ...(Number.isFinite(candidate.channelType) ? { channelType: candidate.channelType } : {}),
    }
    const signal = {
      id: recordId('sig'),
      source,
      type: entryPoint === 'events' ? 'event' : entryPoint === 'manual' ? 'manual' : 'message.received',
      externalId,
      scopeKey: `octo:${channelId ?? 'unknown'}`,
      entryPoint,
      address,
      ...(at ? { occurredAt: at } : {}),
      receivedAt,
      // The normalized candidate is what a replay re-evaluates: it survives the payload purge.
      candidate: {
        channelId: channelId ?? '',
        ...(Number.isFinite(candidate.channelType) ? { channelType: candidate.channelType } : {}),
        ...(candidate.fromUid !== undefined ? { fromUid: String(candidate.fromUid) } : {}),
        text,
        ...(address.messageId ? { messageId: address.messageId } : {}),
        ...(address.eventId ? { eventId: address.eventId } : {}),
        ...(seq !== undefined && seq !== null ? { seq } : {}),
        ...(candidate.repoId ? { repoId: candidate.repoId } : {}),
        ...(candidate.threadTitle ? { threadTitle: candidate.threadTitle } : {}),
      },
      payload: { text },
      status: candidate.skip ? 'skipped' : 'pending',
      ...(candidate.skip ? { skipReason: candidate.skip } : {}),
      attempts: 0,
      createdAt: receivedAt,
    }
    await this.signals.commit((state) => {
      state.items[signal.id] = signal
      state.byKey[`${source}|${externalId}`] = signal.id
    })
    return signal
  }

  /** The signal already logged for this raw event, so a consumed command stays consumed across cursor rollbacks. */
  async existingSignalFor(candidate, raw = {}) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!this.signals?.loaded) await this.signals.load()
    if (!isCurrent()) return undefined
    const signal = this.signals.byExternalId('octo', signalKeyOf(candidate, raw).externalId)
    if (!signal || signal.status === 'command') return signal
    // A receipt may fail after the Ticket/cursor committed. Pending mutable Root decisions are never dedupe proof.
    const decision = Object.values(this.state.durableDecisions ?? {}).reverse().find(item => item.signalId === signal.id)
    if (!decision) return signal
    const effective = { ...signal, status: decision.kind === 'accept' ? 'processed' : 'ignored', decisionId: decision.id }
    try { return await this.markReplayedSignal(signal, decision) ?? effective }
    catch (error) {
      this.log(`repair committed intake signal ${signal.id} failed: ${this.errorText(error)}`)
      return effective
    }
  }

  /**
   * A group instruction the engine consumed before intake (§13.4 flow): it is a fact, so it belongs in the signal log,
   * but with a terminal `command` status — 接单/重放 refuse it and the next poll sees it already handled.
   */
  async recordCommandSignal(candidate, entryPoint, raw = {}) {
    const signal = await this.recordSignalSafely(candidate, entryPoint, raw)
    if (!signal) return undefined
    // §13.4: a group command that acted on a goal is a fact about that goal, so the flow's 关联目标 column can link it
    // back instead of showing「—」for every instruction the group sent.
    return this.markSignal(signal, { status: 'command', outcome: { kind: 'command' },
      ...(candidate?.goalId ? { goalId: candidate.goalId } : {}), processedAt: new Date().toISOString() })
  }

  /** Update one stored signal in place (serialized with the log's own writes); returns the updated row. */
  async markSignal(signal, patch = {}) {
    if (!signal?.id || !this.signals?.loaded) return undefined
    return this.signals.commit((state) => {
      const row = state.items[signal.id]
      if (!row) return undefined
      Object.assign(row, patch, { updatedAt: new Date().toISOString() })
      return row
    })
  }

  /** Record the evaluation outcome on the signal: a Ticket (accept) or the filter code that ignored it. */
  async recordSignalOutcome(signal, evaluation, built) {
    const accepted = evaluation?.kind === 'accept'
    const decision = built?.decision
    const reasonCode = accepted ? undefined : decisionCodeOf(decision)
    // Which risk topic blocked it: the row says "发版/合并" instead of leaving the reader to guess among four.
    const skipTopic = reasonCode === 'highRisk' ? decision?.reason?.[0]?.values?.topic : undefined
    return this.markSignal(signal, {
      status: accepted ? 'processed' : 'ignored',
      attempts: (signal?.attempts ?? 0) + 1,
      ...(decision?.id ? { decisionId: decision.id } : {}),
      ...(built?.trigger?.id ? { triggerId: built.trigger.id } : {}),
      ...(reasonCode ? { skipReason: reasonCode } : {}),
      ...(typeof skipTopic === 'string' && skipTopic ? { skipTopic } : {}),
      error: undefined,
    })
  }

  /** Record an evaluation/absorption failure on the signal instead of losing it with the poll's exception. */
  async failSignal(signal, error) {
    const message = error instanceof Error ? error.message : String(error)
    return this.markSignal(signal, {
      status: 'failed',
      error: message.slice(0, 500),
      attempts: (signal?.attempts ?? 0) + 1,
    })
  }

  // The signal log is evidence, not a lock: a disk problem there must not stop message intake or a Ticket.
  errorText(error) { return error instanceof Error ? error.message : String(error) }

  async recordSignalSafely(candidate, entryPoint, raw) {
    try { return await this.recordSignal(candidate, entryPoint, raw) }
    catch (error) { this.log(`record signal failed: ${this.errorText(error)}`); return undefined }
  }

  async recordSignalOutcomeSafely(signal, evaluation, built) {
    try { return await this.recordSignalOutcome(signal, evaluation, built) }
    catch (error) { this.log(`update signal ${signal?.id} failed: ${this.errorText(error)}`); return undefined }
  }

  async failSignalSafely(signal, error) {
    if (!signal) return undefined
    try { return await this.failSignal(signal, error) }
    catch (failure) { this.log(`mark signal ${signal.id} failed: ${this.errorText(failure)}`); return undefined }
  }

  /** Rebuild the normalized candidate a stored signal was recorded with (P1 §2.2 replay). */
  candidateOfSignal(signal, config) {
    const stored = signal?.candidate ?? {}
    const channelId = String(stored.channelId ?? signal?.address?.channelId ?? '')
    const ids = idsOf()
    return {
      channelId,
      channelType: Number.isFinite(stored.channelType) ? stored.channelType : signal?.address?.channelType,
      fromUid: stored.fromUid ?? signal?.address?.fromUid,
      text: stored.text ?? signal?.payload?.text ?? '',
      messageId: stored.messageId ?? signal?.address?.messageId,
      eventId: stored.eventId ?? signal?.address?.eventId,
      seq: stored.seq,
      at: signal?.occurredAt ?? signal?.receivedAt,
      threadTitle: stored.threadTitle ?? config?.octo?.chatTitles?.[channelId],
      repoId: stored.repoId ?? config?.octo?.chatRepos?.[channelId] ?? config?.defaultRepo,
      signalId: signal?.id,
      ...ids,
    }
  }

  /**
   * A run cannot survive a plugin reload / host restart: the worker agent and its event listener are gone. The P0
   * reconcile is deliberately gentle (contract §3.3): an interrupted run is marked `interrupted` (not failed) and its
   * Ticket goes back to `ready` so the operator can retry it, while work parked on a human (waiting_for_human runs,
   * gate-blocked tickets) is left exactly as it was.
   * → { runs, tickets, parked } (`parked` counts the runs still waiting for a human).
   */
  async reconcile() {
    const docRuns = Array.isArray(this.state.runs) ? this.state.runs : []
    // P1 §3: the full ledger is authoritative for run objects; `doc.runs` may already carry only index rows.
    const operationRuns = this.operations?.loaded ? this.operations.all() : []
    const operationById = new Map(operationRuns.map(run => [run.id, run]))
    const staleDoc = docRuns.filter(run => run.status === 'running')
    const staleOperations = operationRuns.filter(run => run.status === 'running')
    const working = Object.values(this.state.tickets ?? {}).filter(ticket => ticket.status === 'working')
    // A stop requested before the restart has no execution left to consume it (legacy `ready + stopRequested` included).
    const pendingStops = Object.values(this.state.tickets ?? {}).filter(ticket => ticket.stopRequested)
    const parkedIds = new Set([...docRuns, ...operationRuns]
      .filter(run => run.status === 'waiting_for_human').map(run => run.id))
    const parked = parkedIds.size
    if (!staleDoc.length && !staleOperations.length && !working.length && !pendingStops.length) {
      return { runs: 0, tickets: 0, parked }
    }
    const at = new Date().toISOString()
    const message = 'interrupted by a plugin reload or host restart'
    const marked = new Set()
    const markRun = (run) => {
      if (!run || marked.has(run)) return
      marked.add(run)
      run.status = 'interrupted'
      run.stopReason = 'interrupted'
      run.error = message
      run.interruption = { canResume: false, interruptedAt: at, reason: 'plugin reload' }
      run.steps = [...(run.steps ?? []), { name: 'reconcile', at, state: 'interrupted', message }]
    }
    // The full ledger first: those objects are what a resumed Ticket reads. After marking, `doc.runs` gets the thin
    // index row back (it must not duplicate the whole step list forever).
    for (const run of staleOperations) markRun(run)
    await this.state.atomic((doc) => {
      const runs = Array.isArray(doc.runs) ? doc.runs : (doc.runs = [])
      doc.runs = runs.map(run => {
        const operation = operationById.get(run?.id)
        if (operation) return summarizeRun(operation)
        if (run?.status !== 'running') return run
        // A legacy row without a ledger entry keeps its full shape (there is no other copy of it to fall back to).
        markRun(run)
        return run
      })
      for (const ticket of Object.values(doc.tickets ?? {})) {
        if (ticket.status === 'working') {
          ticket.status = 'ready'
          ticket.updatedAt = at
          const assignment = ticket.assignments?.at(-1)
          if (assignment) {
            assignment.state = 'ended'
            assignment.endedAt = at
            assignment.report = { state: 'interrupted', text: message, at }
          }
        }
        // No executor survives this reconcile pass, so a pending stop has nothing left to consume. Confirm it here:
        // otherwise the Ticket sticks at `ready` while the panel keeps showing "正在停止" and every retry returns 409.
        if (ticket.stopRequested) {
          const terminal = ticket.stopRequested.terminal === true
          ticket.stop = { ...ticket.stopRequested, confirmedAt: at, runId: ticket.runId ?? null, recovered: 'host restart' }
          delete ticket.stopRequested
          // D-06: a terminal stop request left over a restart must not strand the Ticket on `ready`.
          if (terminal) { ticket.status = 'stopped'; ticket.stage = 'done' }
          ticket.updatedAt = at
        }
      }
    })
    if (staleOperations.length) await this.operations.saveAll(staleOperations)
    this.log(`reconciled interrupted runs: ${Math.max(staleDoc.length, staleOperations.length)}, tickets: ${working.length}, parked: ${parked}`)
    return { runs: Math.max(staleDoc.length, staleOperations.length), tickets: working.length, parked }
  }

  /**
   * A Host reload interrupts every in-process run. Reservations still marked `reserved` cannot be proven unstarted, so
   * they stay occupied as `unknown` (and paired workflow attempts are converted by WorkflowStore.claim when taken over).
   */
  async reconcileCoordinationRuns() {
    if (!this.coordination?.loaded) return { reservations: [] }
    const reservations = await this.coordination.reconcileReservedRuns({ reason: 'host-restarted', actor: this.goalActor() })
    if (reservations.length) this.log(`coordination reconciled ${reservations.length} interrupted reservation(s) as unknown`)
    return { reservations }
  }

  /** Read live.json without ever throwing: inbox derivation must survive a missing or broken configuration. */
  safeConfig() {
    try {
      const loaded = this.readConfig()
      if (!loaded || typeof loaded !== 'object') return { exists: false, config: undefined, tokens: {}, error: undefined }
      return { exists: loaded.exists === true, config: loaded.config, tokens: loaded.tokens ?? {}, error: loaded.error }
    } catch {
      return { exists: false, config: undefined, tokens: {}, error: undefined }
    }
  }

  /** Last engine-level error; the inbox shows it until a poll clears it (contract §1.4 `engine`). */
  lastEngineError() {
    const error = this.state?.state?.lastError ?? this.lastStatus?.error
    return typeof error === 'string' && error.trim() ? error : undefined
  }

  reminderGoals() {
    return this.goals?.loaded ? this.goals.list() : []
  }

  /**
   * Recompute the desired inbox from the live document and persist only what changed (contract §1.4/§3.4).
   * Never throws on an empty document or a missing configuration: the panel polls this on its status clock.
   */
  async refreshInbox() {
    if (!this.inbox.loaded) await this.inbox.load()
    const now = new Date().toISOString()
    const loaded = this.safeConfig()
    const staleInvalidations = await this.collectStaleInvalidations()
    const desired = deriveInboxItems({ ended: endedGoalIds(this.reminderGoals()), state: this.state?.state, loaded, lastError: this.lastEngineError(), now,
      notify: this.notify?.state, staleInvalidations })
    return this.inbox.refresh(desired, now)
  }

  /** Invalidation facts recorded transactionally in the goal workflow and coordination ledgers. */
  async collectStaleInvalidations() {
    const out = []
    const closed = new Set()
    try {
      if (this.coordination?.loaded) out.push(...(this.coordination.allState().invalidations ?? []))
    } catch { /* a broken coordination ledger must not hide the rest of the inbox */ }
    try {
      for (const goal of this.goals?.list?.() ?? []) {
        if (goal?.stopped || ['done', 'stopped'].includes(goal?.state)) { closed.add(goal.id); continue }
        if (!goal?.workflowRef) continue
        const cached = this.goals.workflowStores?.get?.(goal.id)
        const store = cached ?? (this.goals.workflowStore ? this.goals.workflowStore(goal) : null)
        if (!store) continue
        if (!store.loaded) await store.load({ readOnly: true }).catch(() => {})
        const state = store.state
        if (['completed', 'stopped'].includes(state?.status)) { closed.add(goal.id); continue }
        for (const fact of state?.invalidations ?? []) {
          if (fact.to?.target && fact.to.target !== state.contract?.target) continue
          if (fact.to?.contractRevision != null && Number(fact.to.contractRevision) !== Number(state.contract?.revision)) continue
          out.push(fact)
        }
      }
    } catch { /* ignore broken workflow ledgers for inbox derivation */ }
    return out.filter(fact => !closed.has(fact.goalId))
  }

  /** Unresolved inbox items in panel order: blocking first, then priority, then newest first (contract §2). */
  inboxItems() {
    if (!this.inbox.loaded) return []
    const rank = item => INBOX_PRIORITY_RANK[item.priority] ?? INBOX_PRIORITY_RANK.normal
    return Object.values(this.inbox.items).filter(item => !item.resolvedAt)
      .sort((left, right) => Number(right.blocking === true) - Number(left.blocking === true)
        || rank(left) - rank(right)
        || String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')))
  }

  /** Counts used by both `inboxView()` and `status()` (contract §1.5). */
  inboxCounts() {
    const items = this.inboxItems()
    return {
      blocking: items.filter(item => item.blocking === true).length,
      system: items.filter(item => item.blocking !== true).length,
      unread: items.filter(item => !item.readAt).length,
    }
  }

  /** `GET engine/inbox` — unresolved items plus their counts (the endpoint refreshes first). */
  inboxView() {
    const pins = this.attentionPins?.loaded ? this.attentionPins.list() : []
    const reminders = this.notify?.loaded ? projectReminders({ goals: this.reminderGoals(), notify: this.notify.state, state: this.state?.state,
      inbox: Object.values(this.inbox?.items ?? {}), now: new Date().toISOString() }) : []
    return { items: this.inboxItems(), counts: this.inboxCounts(), attentionPins: pins, mergedReminders: reminders }
  }

  /** Whether a pin key names a current attention/inbox item, or an existing pin (needed for unpin). */
  _attentionPinEligible(key) {
    if (typeof key !== 'string' || key.length > 400) return false
    if (key.startsWith('inbox:')) {
      const dedupeKey = key.slice('inbox:'.length)
      return Boolean(dedupeKey) && Object.values(this.inbox?.items ?? {})
        .some(item => !item.resolvedAt && item.dedupeKey === dedupeKey)
    }
    const match = /^attention:([^:\s]+):(.+)$/.exec(key)
    if (!match) return false
    const goal = (this.goals?.list?.() ?? []).find(entry => entry.id === match[1])
    if (!goal || !this.goals?.loaded) return false
    try {
      const projection = this.goals.project(goal, this.goalContext())
      return (projection?.attention ?? []).some(item => item?.id === match[2] && key === `attention:${goal.id}:${item.id}`)
    } catch { return false }
  }

  /**
   * `POST engine/attention/pin` — persist an explicit pinned=true/false preference. Display-only: lives in its
   * own ledger and never touches inbox/goal state.
   */
  async setAttentionPin({ key, pinned } = /** @type {any} */ ({})) {
    if (typeof pinned !== 'boolean') {
      const error = /** @type {any} */ (new Error('pinned 必须是布尔值'))
      error.code = 'attention-pin-invalid'
      error.status = 400
      error.httpStatus = 400
      error.i18n = { code: 'engine.attention-pin-invalid' }
      throw error
    }
    if (!this.attentionPins.loaded) await this.attentionPins.load()
    const existing = this.attentionPins.has(key)
    if (!existing && !(pinned === true && this._attentionPinEligible(key))) {
      const error = /** @type {any} */ (new Error('置顶项不存在或键不合法'))
      error.code = 'attention-pin-invalid'
      error.status = 400
      error.httpStatus = 400
      error.i18n = { code: 'engine.attention-pin-invalid' }
      throw error
    }
    try {
      const changed = await this.attentionPins.set(key, pinned)
      return { ok: true, key, pinned, changed }
    } catch (error) {
      const mapped = /** @type {any} */ (error)
      if (mapped.code === 'attention-pin-limit') {
        mapped.status = 409
        mapped.httpStatus = 409
        mapped.i18n = { code: 'engine.attention-pin-limit', values: { max: mapped.max ?? 200 } }
      }
      if (mapped.code === 'attention-pin-invalid') {
        mapped.status = 400
        mapped.httpStatus = 400
        mapped.i18n = { code: 'engine.attention-pin-invalid' }
      }
      throw mapped
    }
  }

  async readReminder(id) {
    if (!this.notify.loaded) await this.notify.load()
    const result = await this.notify.markReminder(id, 'read')
    if (!result || result.error === 'notification-not-found') return undefined
    return result.item
  }

  async closeReminder(id) {
    if (!this.notify.loaded) await this.notify.load()
    const result = await this.notify.markReminder(id, 'close')
    if (!result || result.error === 'notification-not-found') return undefined
    return result.item
  }

  /** `POST engine/inbox/:id/read` — mark read once; unknown ids return undefined (index maps to 404). */
  async readInbox(id) {
    if (!this.inbox.loaded) await this.inbox.load()
    return this.inbox.read(id)
  }

  /**
   * `POST engine/inbox/:id/resolve` — manual acknowledgement for a system item. A blocking item (gate/accept) can only
   * be settled by its real action, so it throws an error with `code='inbox-blocking'` (index maps it to 409).
   * Unknown ids return undefined (404); already-resolved items are returned untouched.
   * @param {any} [id]
   * @param {any} [options]
   */
  async resolveInbox(id, { action, note } = {}) {
    if (!this.inbox.loaded) await this.inbox.load()
    const item = this.inbox.get(id)
    if (!item) return undefined
    if (!item.resolvedAt && item.blocking === true) {
      const error = /** @type {any} */ (new Error('这是必须由动作解决的待办：请处理对应闸门或验收'))
      error.code = 'inbox-blocking'
      error.status = 409
      error.i18n = { code: 'engine.inbox-blocking' }
      throw error
    }
    return this.inbox.resolve(id, /** @type {any} */ ({ action: action ?? 'manual', note }))
  }

  /**
   * AC-11 `POST engine/config/test` — a fixed, read-only configuration probe. It checks the config file, Node runtime,
   * the local repository path, token presence (never its value) and one platform GET. It never runs a configured gate,
   * creates a Ticket, starts a worker or writes anything.
   * @param {any} [options]
   */
  async testConfig(options = {}) {
    const { repoId } = options
    const loaded = this.readConfig()
    const config = loaded.config
    const id = typeof repoId === 'string' && repoId ? repoId : config.defaultRepo ?? config.repos?.[0]?.id
    // An explicitly requested id must resolve exactly; repoOf() falls back to the default repository and would
    // silently test the wrong one.
    const repo = typeof repoId === 'string' && repoId
      ? configRepos(config).find(item => item.id === repoId)
      : id ? repoOf(config, id) : undefined
    if (repoId && !repo) return { ok: false, error: `未知仓库：${repoId}`,
      errorI18n: { code: 'status.selfcheck.unknown-repo', values: { repo: repoId } }, checks: [] }
    const checks = []
    if (loaded.error) {
      checks.push({ id: 'config', label: 'live.json', ok: false, detail: String(loaded.error) })
    } else {
      checks.push({ id: 'config', label: 'live.json', ok: loaded.exists === true,
        detail: loaded.exists ? '可读' : '不存在',
        detailI18n: loaded.exists
          ? { code: 'status.selfcheck.config-readable' }
          : { code: 'status.selfcheck.config-missing' } })
    }
    const major = Number.parseInt(String(process.versions.node ?? '').split('.')[0], 10)
    checks.push({ id: 'node', label: 'Node.js', ok: Number.isFinite(major) && major >= 22,
      detail: process.versions.node })
    if (repo) {
      checks.push({ id: 'repo', label: '本地仓库', ok: existsSync(repo.repo), detail: repo.repo })
      const token = repoToken(loaded, repo)
      checks.push({ id: 'token', label: '平台令牌', ok: Boolean(token), skipped: !token,
        detail: token ? '已配置（值不回显）' : '未配置',
        detailI18n: token
          ? { code: 'status.selfcheck.token-configured' }
          : { code: 'status.selfcheck.token-missing' } })
      const project = repo.gitlab?.project
      const baseUrl = repo.gitlab?.baseUrl
      if (project && baseUrl) {
        const fetchFn = this.deps.fetchImpl ?? globalThis.fetch
        if (typeof fetchFn !== 'function') {
          checks.push({ id: 'connection', label: '平台连接', ok: false, detail: 'fetch 不可用',
            detailI18n: { code: 'status.selfcheck.fetch-unavailable' } })
        }
        else {
          const startedAt = Date.now()
          try {
            const isGithub = /github\.com/i.test(String(baseUrl))
            const url = isGithub
              ? `https://api.github.com/repos/${project}`
              : `${String(baseUrl).replace(/\/+$/, '')}/api/v4/projects/${encodeURIComponent(project)}`
            const headers = isGithub ? { accept: 'application/vnd.github+json' } : { 'PRIVATE-TOKEN': token ?? '' }
            if (isGithub && token) headers.authorization = `Bearer ${token}`
            const response = await fetchFn(url, { headers, signal: AbortSignal.timeout(10_000) })
            const ms = Date.now() - startedAt
            checks.push({ id: 'connection', label: '平台连接', ok: response.ok === true,
              detail: `HTTP ${response.status} · ${ms}ms`,
              detailI18n: { code: 'status.selfcheck.http', values: { status: response.status, ms } } })
          } catch (error) {
            checks.push({ id: 'connection', label: '平台连接', ok: false,
              detail: error instanceof Error ? error.message : String(error) })
          }
        }
      } else checks.push({ id: 'connection', label: '平台连接', ok: true, skipped: true, detail: '未配置项目地址',
        detailI18n: { code: 'status.selfcheck.project-missing' } })
      checks.push({ id: 'enabled', label: '仓库启用', ok: repo.enabled !== false, detail: repo.enabled === false ? '已停用' : '启用',
        detailI18n: repo.enabled === false
          ? { code: 'status.selfcheck.disabled' }
          : { code: 'status.selfcheck.enabled' } })
    }
    return { ok: checks.every(check => check.skipped || check.ok), checks, repoId: repo?.id ?? null,
      at: new Date().toISOString() }
  }

  readConfig() {
    return (this.deps.loadConfig ?? loadLiveConfig)(this.stateDir)
  }

  configView() {
    return redactedLiveConfig(this.readConfig())
  }

  /**
   * One backend's dispatch availability (1.5.0 §4): `available` joins the candidate set, the other three states
   * skip it with a reason the panel shows verbatim — no capability table, the question is only "can it run now".
   */
  async backendStateOf(backend) {
    const loaded = this.readConfig()
    const state = await availabilityOf({ backend, ctx: this.ctx, config: loaded.config, stateDir: this.stateDir })
    // A smoke in flight is the honest answer: the CLI is being asked right now, and the panel says so instead of
    // showing a stale "no evidence" for as long as the model takes to reply.
    if (this.smokeRunning?.has(backend)) {
      return { ...state, state: 'checking', reason: '核验中：正在跑一次 CLI 短提示',
        reasonI18n: { code: 'status.backend.checking' } }
    }
    // A failed smoke is the answer the operator needs: without it "no evidence" reads as "nobody tried".
    const failure = this.smokeFailures?.[backend]
    return state.state === 'available' || !failure ? state
      : { ...state, reason: failure.reason, ...(failure.reasonI18n ? { reasonI18n: failure.reasonI18n } : {}) }
  }

  /** One smoke at a time per backend; the result is evidence on success and a shown reason on failure. */
  async runSmoke(backend) {
    this.smokeRunning ??= new Set()
    if (this.smokeRunning.has(backend)) return
    this.smokeRunning.add(backend)
    this.smokeFailures ??= {}
    try {
      const config = this.readConfig().config
      const smoke = await runBackendSmoke(backend, { config, stateDir: this.stateDir })
      if (smoke.ok) delete this.smokeFailures[backend]
      else this.smokeFailures[backend] = { at: new Date().toISOString(), reason: smoke.reason,
        ...(smoke.reasonI18n ? { reasonI18n: smoke.reasonI18n } : {}) }
      this.log(`engine: backend ${backend} smoke ${smoke.ok ? 'passed' : `failed — ${smoke.reason}`}`)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.smokeFailures[backend] = { at: new Date().toISOString(),
        reason: `冒烟失败：${detail}`,
        reasonI18n: { code: 'status.backend.smoke-crashed', values: { detail } } }
      this.log(`engine: backend ${backend} smoke failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      this.smokeRunning.delete(backend)
    }
  }

  /**
   * Run the CLI smoke once per version and backend: on start-up, and after a backend settings save. The 核验 button
   * runs it synchronously (verifyBackend); this path is background so boot and saves never block on a model call.
   */
  async smokeCliBackends({ force = false } = {}) {
    let config
    try { config = this.readConfig().config } catch { return }
    const enabled = enabledBackends(config)
    for (const backend of BOT_BACKENDS) {
      if (backend === 'dsh' || !enabled.includes(backend)) continue
      const state = await this.backendStateOf(backend)
      if (state.state === 'missing') continue
      if (state.state === 'available') continue
      // A CLI that failed five minutes ago is not re-smoked by every page load; only a version change (checking) or
      // an explicit 核验 forces a new run.
      const last = this.smokeAttempts[backend] ?? 0
      if (!force && state.state !== 'checking' && Date.now() - last < SMOKE_RETRY_MS) continue
      this.smokeAttempts[backend] = Date.now()
      await this.runSmoke(backend)
    }
  }

  /**
   * `GET engine/bots` — the bot store plus every backend's verification state, in one payload: a bot and
   * the probe its capabilities come from must never be rendered from two different reads.
   */
  // §5.4: the Bot editor offers what the host can really run. Lazy and cached: the main bots view stays one fast read,
  // and a page that never opens the advanced section never asks the model/skill services.
  async botCatalog({ force = false } = {}) {
    const at = Date.now()
    const cached = this.botCatalogCache
    if (!force && cached && at - cached.at < CATALOG_TTL_MS) return cached.value
    // The Bot editor lists the skills of the workspace the panel works in: project skills only join the catalogue
    // when the registry knows the cwd.
    const config = this.readConfig().config
    const workspace = (Array.isArray(config.repos) ? config.repos : [])
      .map(repo => repo?.repo).find(path => typeof path === 'string' && existsSync(path))
    const value = await catalogOf(this.ctx, { config, ...(workspace ? { cwd: workspace } : {}) })
    this.botCatalogCache = { at, value }
    return value
  }

  async botsView({ force = false } = {}) {
    const loaded = this.readConfig()
    const book = readBots(this.stateDir, loaded.config)
    if (force) clearVersionCache()
    const backends = {}
    for (const backend of BOT_BACKENDS) backends[backend] = await this.backendStateOf(backend)
    // A CLI version change puts a backend in `checking`; opening the panel is enough to re-run the smoke, in the
    // background, so nobody has to know the button exists.
    if (!force && BOT_BACKENDS.some(backend => backend !== 'dsh' && backends[backend]?.state === 'checking')) {
      void this.smokeCliBackends()
    }
    // §4.3/§18 D2: the host's preset ids let the editor offer a picker instead of a free-text id; when the host
    // cannot answer, the field stays free text rather than showing an invented list.
    const presets = await hostPresetIds(this.ctx)
    return { ...book, backends, enabledBackends: enabledBackends(loaded.config),
      ...(presets ? { presets } : {}) }
  }

  // ---------------------------------------------------------------------------
  // 岗位定义（版本化）与 Agent 实例（产品设计 §2.3–2.5）
  // ---------------------------------------------------------------------------

  /** Runtime adapter for instance tasks/runs: read-only enrichment from the live Ticket/Run state. */
  roleRuntime() {
    return {
      ticket: ticketId => {
        const ticket = this.state?.tickets?.[ticketId]
        if (!ticket) return null
        return { id: ticket.id, title: ticket.title ?? '', status: ticket.status ?? '', goalId: ticket.goalId ?? null,
          repoId: ticket.repoId ?? null, updatedAt: ticket.updatedAt ?? ticket.createdAt ?? null }
      },
      runsForTicket: ticketId => (Array.isArray(this.state?.runs) ? this.state.runs : [])
        .filter(run => run?.ticketId === ticketId)
        .map(run => ({ id: run.id, ticketId: run.ticketId, status: run.status ?? run.state ?? '',
          backend: run.worker?.backend ?? run.backend ?? null,
          model: run.worker?.model ?? run.worker?.modelName ?? run.model ?? null,
          startedAt: run.startedAt ?? null, finishedAt: run.finishedAt ?? run.endedAt ?? null,
          outcome: run.outcome ?? null, error: run.error ?? null })),
    }
  }

  rolesView() {
    const view = this.roles.rolesView()
    let legacyBots = []
    try {
      const loaded = this.readConfig()
      legacyBots = readBots(this.stateDir, loaded.config).bots
        .filter(bot => bot && typeof bot.id === 'string' && !BUILTIN_BOT_IDS.includes(bot.id))
        .filter(bot => !view.roles.some(role => role.legacyBotId === bot.id))
        .map(bot => ({ id: bot.id, name: bot.name ?? bot.id, backend: bot.backend ?? 'dsh' }))
    } catch { legacyBots = [] }
    return { ...view, legacyBots }
  }

  roleDetail(id) {
    return this.roles.roleDetail(id)
  }

  async createRole(payload = {}) {
    return this.roles.createRole(payload, { actor: this.goalActor() })
  }

  async saveRoleDraft(id, payload = {}) {
    return this.roles.saveRoleDraft(id, payload, { actor: this.goalActor() })
  }

  async publishRoleVersion(id, payload = {}) {
    return this.roles.publishRoleVersion(id, payload, { actor: this.goalActor() })
  }

  async previewRoleVersion(id, payload = {}) {
    return this.roles.previewRoleVersion(id, payload)
  }

  roleImpact(id, action = 'disable') {
    return this.roles.roleImpact(id, action)
  }

  async disableRole(id, payload = {}) {
    return this.roles.disableRole(id, { ...payload, actor: this.goalActor() })
  }

  async enableRole(id, payload = {}) {
    return this.roles.enableRole(id, { ...payload, actor: this.goalActor() })
  }

  async removeRole(id, payload = {}) {
    return this.roles.removeRole(id, { ...payload, actor: this.goalActor() })
  }

  async importLegacyRoles() {
    const loaded = this.readConfig()
    const bots = readBots(this.stateDir, loaded.config).bots
      .filter(bot => bot && typeof bot.id === 'string' && !BUILTIN_BOT_IDS.includes(bot.id))
    return this.roles.importLegacyBots(bots, { actor: this.goalActor() })
  }

  instancesView(query = {}) {
    const view = this.roles.instancesView(query, this.roleRuntime())
    if (Array.isArray(view.instances)) {
      view.instances = view.instances.map(item => ({ ...item, writable: isWritableRoleBrief(item.effectiveBrief) }))
    }
    const goals = this.goals?.loaded
      ? this.goals.list().map(goal => ({ id: goal.id, title: goal.objective ?? goal.id, state: goal.state ?? '',
        repo: goal.repo ?? null }))
      : []
    return { ...view, goals }
  }

  instanceDetail(id) {
    return this.roles.instanceDetail(id, this.roleRuntime())
  }

  _assertInstanceTicket(ticketId, instanceId = undefined) {
    const id = String(ticketId ?? '').trim()
    if (!id) return
    const ticket = this.state?.tickets?.[id]
    if (!ticket) throw roleError(404, `未知工单：${id}`, { code: 'roles.ticket-unknown', values: { ticket: id } })
    if (!instanceId) return
    const instance = this.roles.allInstances().find(item => item.id === instanceId)
    const scopeGoal = instance?.scope?.goalId
    if (scopeGoal && ticket.goalId && String(ticket.goalId) !== String(scopeGoal)) {
      throw roleError(409, `工单 ${id} 属于目标 ${ticket.goalId}，与实例作用域 ${scopeGoal} 不一致`,
        { code: 'roles.ticket-scope-mismatch', values: { ticket: id, goal: String(ticket.goalId), scope: String(scopeGoal) } })
    }
  }

  async createInstance(payload = {}, { peer = null } = {}) {
    const goalId = String(payload.goalId ?? payload.scope?.goalId ?? '').trim()
    if (goalId && this.goals?.loaded) {
      const goal = this.goals.list().find(item => item.id === goalId)
      if (!goal) throw roleError(404, `未知目标：${goalId}`, { code: 'roles.goal-unknown', values: { goal: goalId } })
    }
    const record = await this.roles.createInstance(payload, { actor: this._actorForPeer(peer) })
    return this.instanceDetail(record.id)
  }

  async instanceAction(id, action, payload = {}, { peer = null } = {}) {
    if ((action === 'task.add' || action === 'task.update') && payload?.ticketId) {
      this._assertInstanceTicket(payload.ticketId, id)
    }
    const result = await this.roles.instanceAction(id, action, payload, { actor: this._actorForPeer(peer) })
    if (result && result.instance && result.previous) {
      return { ...result, instance: this.instanceDetail(result.instance.id),
        previous: this.roles.instanceView(result.previous, this.roleRuntime()) }
    }
    return this.roles.instanceView(result, this.roleRuntime())
  }

  /** 汇总交接包所需的权威来源快照（字段仅在来源存在时出现，供字段级新鲜度核对）。
   * @param {{ instance?: any, goalId?: string | null, collaborationId?: string | null, expected?: any, ownershipAtLeast?: boolean, allowExitedFromInstance?: boolean }} [options] */
  async handoffAuthorities(options = {}) {
    const { instance = null, goalId = null, collaborationId = null, expected = null, ownershipAtLeast = false, allowExitedFromInstance = false } = options ?? {}
    /** @type {Record<string, any>} */
    const result = { sourceVersions: {}, ledgerReadable: true, coordinationReadable: true, rolesReadable: true }
    let goal = null
    try {
      goal = goalId ? (this.goals?.list?.() ?? []).find(item => item.id === goalId) ?? null : null
    } catch { result.ledgerReadable = false }
    if (goal?.workflowRef) {
      try {
        const view = await this.goals.refreshWorkflow(goal)
        if (view) {
          const contract = view.contract ?? {}
          result.contractRevision = contract.revision ?? null
          result.target = contract.target ?? null
          result.specDigest = contract.specDigest ?? null
          result.candidateCommit = view.candidate?.commit ?? null
          result.candidateTree = view.candidate?.tree ?? null
          result.completedFindings = (view.findings?.items ?? []).map(item => ({ id: String(item.id), fingerprint: String(item.id),
            state: String(item.state ?? ''), target: String(item.target ?? ''), digest: String(item.digest ?? '') }))
          const decisions = []
          if (contract.confirmedAt) decisions.push({ id: `contract:${contract.revision}`, kind: 'contract-confirm',
            recordId: `contract:${contract.revision}:${contract.confirmedAt}`, digest: String(contract.specDigest ?? '') })
          for (const item of view.records?.exceptions ?? []) {
            decisions.push({ id: String(item.id), kind: 'exception', recordId: String(item.id), digest: String(item.digest ?? '') })
          }
          result.decisions = decisions
          result.sourceVersions.workflow = String(view.updatedAt ?? '')
          result.evidenceRefs = [...new Set((instance?.tasks ?? []).flatMap(task => task.evidenceRefs ?? []))]
            .map(ref => ({ ref: String(ref), source: 'task', verifiable: true }))
        }
      } catch { result.ledgerReadable = false }
      try {
        const store = this.goals?.workflowStores?.get?.(goalId)
        if (store?.loaded) {
          const budget = store.budgetSummary()
          result.budget = {
            reservations: (budget.reservations ?? []).map(entry => ({ id: entry.id, kind: entry.kind, state: entry.state,
              ...(entry.usageReported !== false && Number.isFinite(entry.tokens) ? { tokens: entry.tokens } : {}), goalId: entry.goalId ?? goalId ?? '', nodeId: entry.nodeId ?? '',
              ticketId: entry.ticketId ?? '', runId: entry.runId ?? '' })),
            counts: { agentRuns: budget.agentRuns, tickets: budget.tickets, tokens: budget.tokens,
              iterations: budget.iterations, stops: budget.stops },
            limits: budget.limits ?? {},
            accountingHolds: Array.isArray(/** @type {any} */ (budget).accountingHolds) ? /** @type {any} */ (budget).accountingHolds.slice() : [],
          }
          result.sourceVersions.workflowBudget = String(store.state?.updatedAt ?? '')
        }
      } catch { result.ledgerReadable = false }
    }
    let collabId = collaborationId ?? null
    if (!collabId && goalId && this.coordination) {
      try { collabId = this.coordination.activeForGoal(goalId)?.id ?? null } catch { collabId = null }
    }
    if (collabId && this.coordination) {
      try {
        const collab = this.coordination.collaborationView(collabId)
        const planId = collab.currentPlanId || collab.currentPlan?.id || null
        const planRevision = collab.currentPlanRevision ?? collab.currentPlan?.revision ?? null
        result.planId = planId
        result.planRevision = planRevision
        result.collaborationId = collabId
        result.sourceVersions.coordination = String(collab.updatedAt ?? '')
        result.decisions = [...(result.decisions ?? []), ...(collab.planDecisions ?? []).map(item => ({
          id: String(item.id ?? item.planId ?? ''), kind: 'plan-decision', recordId: String(item.id ?? ''), digest: String(item.digest ?? ''),
        }))]
        const plan = collab.currentPlan ?? (collab.plans ?? []).find(item => item.id === planId) ?? null
        const openTasks = (plan?.tasks ?? []).filter(task => ['active', 'waiting', 'ready'].includes(task.status))
        result.openItems = [...(result.openItems ?? []), ...openTasks.map(task => ({ kind: 'task', id: String(task.id ?? ''),
          title: String(task.title ?? ''), status: String(task.status ?? ''), waitingReason: task.waitingReason ?? null }))]
      } catch { result.coordinationReadable = false }
    }
    if (!result.budget && instance?.budget && typeof instance.budget === 'object' && !Array.isArray(instance.budget)) {
      const budget = instance.budget
      if (Array.isArray(budget.reservations)) {
        result.budget = { reservations: budget.reservations.map(entry => ({ id: entry.id, kind: entry.kind, state: entry.state,
          ...(entry.usageReported !== false && Number.isFinite(entry.tokens) ? { tokens: entry.tokens } : {}), goalId: entry.goalId ?? '', nodeId: entry.nodeId ?? '', ticketId: entry.ticketId ?? '', runId: entry.runId ?? '' })),
          counts: { agentRuns: Number(budget.agentRuns ?? 0), tokens: Number(budget.tokens ?? 0) },
          limits: budget.limits ?? {}, accountingHolds: budget.accountingHolds ?? [] }
      }
    }
    try {
      const liveRole = instance?.roleId ? (this.roles?.roleDetail?.(instance.roleId) ?? null) : null
      const liveVersion = liveRole?.currentVersion ?? instance?.roleVersion ?? null
      if (liveVersion !== null && liveVersion !== undefined) result.roleVersion = Number(liveVersion)
      if (instance) result.instanceEpoch = Number(instance.ownershipEpoch ?? 0)
      if (instance?.writeRevokedAt) result.instanceWriteRevokedAt = instance.writeRevokedAt
      if (instance && !allowExitedFromInstance) result.instanceStatus = instance.status
      if (ownershipAtLeast) result.ownershipAtLeast = true
      if (result.budget && Array.isArray(result.budget.reservations)) result.reservations = result.budget.reservations
      if (instance && !allowExitedFromInstance && (['exited', 'needs-reassignment'].includes(instance.status) || instance.writeRevokedAt)) {
        result.staleFields = [...(Array.isArray(result.staleFields) ? result.staleFields : []), 'instanceStatus']
        result.values = { ...(result.values ?? {}), instanceStatus: { expected: 'active', actual: instance.writeRevokedAt ? 'write-revoked' : instance.status } }
      }
      if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
        const probe = {}
        for (const field of ['contractRevision', 'target', 'specDigest', 'planId', 'planRevision', 'candidateCommit', 'candidateTree', 'goalId', 'roleId', 'roleVersion']) {
          if (expected[field] !== undefined) probe[field] = expected[field]
        }
        const expectedReservations = Array.isArray(expected.reservations) ? expected.reservations
          : Array.isArray(expected.budget?.reservations) ? expected.budget.reservations : null
        if (expectedReservations) {
          probe.reservations = expectedReservations
          probe.budget = { ...(expected.budget && typeof expected.budget === 'object' ? expected.budget : {}), reservations: expectedReservations }
        }
        if (expected.toOwnershipEpoch !== undefined) probe.toOwnershipEpoch = expected.toOwnershipEpoch
        const liveCheck = { ...result }
        if (ownershipAtLeast) liveCheck.ownershipAtLeast = true
        const fresh = checkHandoffFreshness(probe, liveCheck)
        if (!fresh.ok) {
          const merged = [...(Array.isArray(result.staleFields) ? result.staleFields : [])]
          for (const field of fresh.staleFields) if (!merged.includes(field)) merged.push(field)
          result.staleFields = merged
          result.values = { ...(result.values ?? {}), ...fresh.values }
        }
      }
    } catch { /* 来源可读性缺口由 handoffGaps 显式标注，不让局部异常掩盖新鲜度结果 */ }
    return result
  }

  /** 同工单新 Run / 继任生成持久交接包（幂等键为 source + requestId）。 */
  async generateHandoffPackage(payload = {}) {
    const at = new Date().toISOString()
    const goalId = typeof payload.goalId === 'string' && payload.goalId.trim() ? payload.goalId.trim() : null
    const roleId = typeof payload.roleId === 'string' && payload.roleId.trim() ? payload.roleId.trim() : null
    const fromInstanceId = typeof payload.fromInstanceId === 'string' && payload.fromInstanceId.trim() ? payload.fromInstanceId.trim() : null
    const toInstanceId = typeof payload.toInstanceId === 'string' && payload.toInstanceId.trim() ? payload.toInstanceId.trim() : null
    if (!roleId || !fromInstanceId || !toInstanceId) {
      throw handoffError(409, '交接包缺少身份绑定字段', { code: 'handoff.missing-field',
        values: { field: !roleId ? 'roleId' : !fromInstanceId ? 'fromInstanceId' : 'toInstanceId', errors: [] } })
    }
    const role = this.roles.rolesView().roles.find(item => item.id === roleId)
    const fromInstance = this.roles.allInstances().find(item => item.id === fromInstanceId)
    const toInstance = this.roles.allInstances().find(item => item.id === toInstanceId)
    const versionNumber = Number(payload.roleVersion ?? fromInstance?.roleVersion ?? role?.currentVersion ?? 1)
    if (!role || !Number.isFinite(versionNumber) || versionNumber < 1) throw handoffError(409, '交接包绑定的岗位版本不存在', { code: 'handoff.missing-field', values: { field: 'roleVersion', errors: [] } })
    if (!toInstance) throw handoffError(409, '继任实例不存在', { code: 'handoff.missing-field', values: { field: 'toInstanceId', errors: [] } })
    const authority = await this.handoffAuthorities({ instance: fromInstance, goalId, collaborationId: payload.collaborationId ?? null,
      expected: payload.expected ?? null, allowExitedFromInstance: Boolean(payload.allowExitedFromInstance || fromInstance?.status === 'exited') })
    if (Array.isArray(authority.staleFields) && authority.staleFields.length) {
      throw handoffError(409, `交接包已过期：${authority.staleFields[0]} 已变更，请重新生成`, { code: 'handoff.stale',
        values: { field: authority.staleFields[0], fields: authority.staleFields, values: authority.values ?? {} } })
    }
    const source = typeof payload.source === 'string' && payload.source.trim() ? payload.source.trim() : 'ticket-run'
    const requestId = typeof payload.requestId === 'string' && payload.requestId.trim() ? payload.requestId.trim() : null
    const baseBudget = authority.budget ?? { reservations: [], counts: {}, limits: {}, accountingHolds: [] }
    const payloadContext = payload.context && typeof payload.context === 'object' && !Array.isArray(payload.context)
      ? JSON.parse(JSON.stringify(payload.context)) : null
    const baseContext = payloadContext ?? {
      tasks: (fromInstance?.tasks ?? []).filter(task => ['active', 'waiting', 'ready'].includes(task.status))
        .map(task => ({ id: task.id, title: task.title, status: task.status, ticketId: task.ticketId ?? null, waitingReason: task.waitingReason ?? null })),
      latestResult: null,
    }
    const runIdsForHandoff = Array.isArray(payload.runIds) ? payload.runIds : authority.runIds ?? []
    const bridgeDefaults = defaultHandoffBridge({
      permissions: baseContext.permissions ?? authority.permissions ?? payload.permissions,
      budget: baseBudget,
      runId: payload.runId ?? runIdsForHandoff[0] ?? (fromInstance?.runs?.at?.(-1)?.id ?? null),
      packageId: payload.packageId ?? requestId ?? undefined,
    })
    const defaultedContext = {
      ...baseContext,
      permissions: baseContext.permissions && typeof baseContext.permissions === 'object'
        ? baseContext.permissions : bridgeDefaults.permissions,
      bridge: {
        ...(baseContext.bridge && typeof baseContext.bridge === 'object' ? baseContext.bridge : {}),
        ...bridgeDefaults.bridge,
      },
    }
    const defaultedBudget = { ...baseBudget, reservations: bridgeDefaults.reservations }
    const built = buildHandoffPackage({
      ...authority,
      source, requestId: requestId ?? undefined,
      idempotencyKey: requestId ? `${source}:${requestId}` : undefined,
      roleId, roleVersion: versionNumber, fromInstanceId, toInstanceId,
      goalId, collaborationId: payload.collaborationId ?? authority.collaborationId ?? fromInstance?.scope?.collaborationId ?? null,
      ticketIds: Array.isArray(payload.ticketIds) ? payload.ticketIds : authority.ticketIds ?? [],
      runIds: runIdsForHandoff,
      snapshotAt: at,
      sourceVersions: { ...(authority.sourceVersions ?? {}), roles: String(this.roles.state?.nextInstance ?? '') },
      completedFindings: authority.completedFindings ?? [], decisions: authority.decisions ?? [],
      openItems: authority.openItems ?? [], evidenceRefs: authority.evidenceRefs ?? [],
      budget: defaultedBudget,
      context: defaultedContext,
      toOwnershipEpoch: Number(toInstance.ownershipEpoch ?? 0),
      reason: typeof payload.reason === 'string' ? payload.reason : null,
    })
    if (payload.expected) {
      const fresh = checkHandoffFreshness(built, payload.expected)
      if (!fresh.ok) throw handoffError(409, `交接包已过期：${fresh.staleFields[0]} 已变更，请重新生成`, { code: 'handoff.stale',
        values: { field: fresh.staleFields[0], fields: fresh.staleFields, values: fresh.values } })
    }
    const stored = await this.handoffPackages.append(built)
    const packageRef = { packageId: stored.packageId, packageVersion: stored.packageVersion, digest: stored.digest }
    return { ...stored, packageRef, package: stored }
  }

  /** 继任者仅凭交接包 + 权威快照恢复上下文；缺口显式标注，重复加载幂等。 */
  /** Authoritative sender binding for the bridge: registered package ledger + instance/run records, never payload self-report. */
  async _bridgeAuthorityOf(payload = {}, context = {}) {
    const pkg = payload?.taskPackage ?? null
    const verdict = validateTaskPackage(pkg)
    if (!verdict.ok) {
      const first = verdict.errors[0]
      throw bridgeError(400, `任务包校验失败：${first.field} (${first.code})`, { code: 'bridge.invalid-package', values: { field: first.field } })
    }
    if (!this.bridge.loaded) await this.bridge.load()
    const stored = this.bridge.getTaskPackage(pkg.packageId)
    if (!stored) {
      throw bridgeError(403, `任务包 ${pkg.packageId} 未在服务端执行桥台账登记`, { code: 'bridge.refused.forged-origin', values: { field: 'taskPackage', expected: 'registered', actual: String(pkg.packageId ?? '') } })
    }
    if (stored.digest !== pkg.digest) {
      throw bridgeError(403, '任务包摘要与服务端登记不符，拒绝篡改的任务包', { code: 'bridge.refused.forged-origin', values: { field: 'digest', expected: stored.digest, actual: String(pkg.digest ?? '') } })
    }
    const sender = stored.sender ?? {}
    const checkClaim = (field, actual, expected) => {
      if (actual === undefined || actual === null || actual === '') return
      if (String(actual) !== String(expected)) {
        throw bridgeError(403, `请求声明 ${field}=${String(actual)} 与服务端权威 sender.${field}=${String(expected)} 不符`,
          { code: 'bridge.refused.forged-origin', values: { field, expected: String(expected ?? ''), actual: String(actual) } })
      }
    }
    checkClaim('instanceId', payload.instanceId, sender.instanceId)
    checkClaim('fromInstanceId', payload.fromInstanceId, sender.instanceId)
    checkClaim('runId', payload.runId, sender.runId)
    if (payload.backend !== undefined && payload.backend !== null && payload.backend !== '' &&
      normalizeBackend(payload.backend) !== normalizeBackend(sender.backend)) {
      throw bridgeError(403, `请求声明 backend=${String(payload.backend)} 与权威 sender.backend=${String(sender.backend)} 不符`,
        { code: 'bridge.refused.forged-origin', values: { field: 'backend', expected: String(sender.backend ?? ''), actual: String(payload.backend) } })
    }
    const allInstances = typeof this.roles?.allInstances === 'function' ? this.roles.allInstances() : []
    const stateRuns = Array.isArray(this.state?.runs) ? this.state.runs : []
    const findRun = id => stateRuns.find(item => item?.id === id)
      ?? allInstances.flatMap(item => Array.isArray(item.runs) ? item.runs : []).find(item => item?.id === id)
      ?? null
    const run = findRun(sender.runId)
    if (!run) {
      throw bridgeError(403, `运行记录 ${String(sender.runId ?? '')} 不在权威运行台账中`, { code: 'bridge.refused.forged-origin', values: { field: 'sender.runId', expected: 'authoritative-run', actual: String(sender.runId ?? '') } })
    }
    const ownerOf = value => value?.instanceId ?? value?.worker?.origin?.instanceId ?? value?.worker?.instanceId ?? ''
    const owner = ownerOf(run)
    let instance = allInstances.find(item => item.id === sender.instanceId) ?? null
    if (owner !== sender.instanceId) {
      throw bridgeError(403, `运行 ${run.id} 归属实例 ${owner || '(missing)'}，不是 ${String(sender.instanceId ?? '')}`,
        { code: 'bridge.refused.forged-origin', values: { field: 'sender.instanceId', expected: owner || '(missing)', actual: String(sender.instanceId ?? '') } })
    }
    const isCollaborationSender = !String(sender.instanceId ?? '').startsWith('ticket:')
    if (!instance && isCollaborationSender) {
      throw bridgeError(403, `实例 ${String(sender.instanceId ?? '')} 不在权威实例台账中`, { code: 'bridge.refused.forged-origin', values: { field: 'sender.instanceId', expected: '', actual: String(sender.instanceId ?? '') } })
    }
    if (instance) {
      if (String(instance.roleId ?? '') !== String(sender.roleId ?? '') || Number(instance.roleVersion) !== Number(sender.roleVersion)) {
        throw bridgeError(403, '发送身份 roleId/roleVersion 与权威实例记录不符', { code: 'bridge.refused.forged-origin', values: { field: 'sender.roleId', expected: `${String(instance.roleId ?? '')}@${String(instance.roleVersion ?? '')}`, actual: `${String(sender.roleId ?? '')}@${String(sender.roleVersion ?? '')}` } })
      }
      if (instance.botId && sender.botId && String(instance.botId) !== String(sender.botId)) {
        throw bridgeError(403, '发送身份 botId 与权威实例记录不符', { code: 'bridge.refused.forged-origin', values: { field: 'sender.botId', expected: String(instance.botId), actual: String(sender.botId) } })
      }
    }
    const workerOrigin = run.worker?.origin && typeof run.worker.origin === 'object' ? run.worker.origin : null
    if (workerOrigin?.instanceId && String(workerOrigin.instanceId) !== String(sender.instanceId)) {
      throw bridgeError(403, '运行来源实例与任务包发送者不符', { code: 'bridge.refused.forged-origin', values: { field: 'sender.instanceId', expected: String(sender.instanceId), actual: String(workerOrigin.instanceId) } })
    }
    if (workerOrigin?.runId && String(workerOrigin.runId) !== String(run.id)) {
      throw bridgeError(403, '运行来源 runId 与权威运行不符', { code: 'bridge.refused.forged-origin', values: { field: 'sender.runId', expected: String(run.id), actual: String(workerOrigin.runId) } })
    }
    const backend = String(run.worker?.backend ?? workerOrigin?.backend ?? run.route?.execBackend ?? run.route?.backend ?? instance?.backend ?? '').trim()
    if (!backend) throw bridgeError(403, '缺少权威后端记录', { code: 'bridge.refused.forged-origin', values: { field: 'sender.backend', expected: '', actual: '' } })
    if (normalizeBackend(backend) !== normalizeBackend(sender.backend)) {
      throw bridgeError(403, `任务包后端 ${String(sender.backend ?? '')} 与运行权威后端 ${backend} 不符`,
        { code: 'bridge.refused.forged-origin', values: { field: 'sender.backend', expected: backend, actual: String(sender.backend ?? '') } })
    }
    const roleId = String(instance?.roleId ?? sender.roleId ?? '').trim()
    const roleVersion = Number(instance?.roleVersion ?? sender.roleVersion)
    if (!roleId || !Number.isInteger(roleVersion) || roleVersion < 0) {
      throw bridgeError(403, '实例缺少岗位版本记录', { code: 'bridge.refused.forged-origin', values: { field: 'sender.roleId', expected: '', actual: roleId } })
    }
    const scopeGoal = instance?.scope?.goalId ? String(instance.scope.goalId) : ''
    const scopeCollab = instance?.scope?.collaborationId ? String(instance.scope.collaborationId) : ''
    if (context.goalId && scopeGoal && scopeGoal !== String(context.goalId)) {
      throw bridgeError(403, `实例归属目标 ${scopeGoal} 与当前目标 ${context.goalId} 不符`, { code: 'bridge.refused.cross-goal', values: { field: 'goalId', expected: String(context.goalId), actual: scopeGoal } })
    }
    if (context.collabId && scopeCollab && scopeCollab !== String(context.collabId)) {
      throw bridgeError(403, `实例归属协同 ${scopeCollab} 与当前协同 ${context.collabId} 不符`, { code: 'bridge.refused.cross-goal', values: { field: 'collaborationId', expected: String(context.collabId), actual: scopeCollab } })
    }
    return {
      instanceId: String(sender.instanceId), backend,
      botId: instance?.botId ?? run.botId ?? sender.botId ?? '',
      runId: run.id,
      roleId, roleVersion,
      ...(scopeGoal ? { goalId: scopeGoal } : {}),
      package: stored,
    }
  }

  /** 普通协同消息（无任务包）的服务端权威绑定：角色实例记录 + 其最新运行记录，不接受 payload 自报后端/运行。 */
  _bridgeInstanceAuthorityOf(instanceId, context = {}) {
    const allInstances = typeof this.roles?.allInstances === 'function' ? this.roles.allInstances() : []
    const instance = allInstances.find(item => item.id === instanceId) ?? null
    if (!instance) {
      throw bridgeError(403, `实例 ${String(instanceId ?? '')} 不在权威实例台账中`,
        { code: 'bridge.refused.forged-origin', values: { field: 'sender.instanceId', expected: '', actual: String(instanceId ?? '') } })
    }
    const ownerOf = value => value?.instanceId ?? value?.worker?.origin?.instanceId ?? value?.worker?.instanceId ?? ''
    const stateRuns = Array.isArray(this.state?.runs) ? this.state.runs : []
    const ownRuns = [
      ...stateRuns.filter(item => ownerOf(item) === instance.id),
      ...(Array.isArray(instance.runs) ? instance.runs.filter(item => !ownerOf(item) || ownerOf(item) === instance.id) : []),
    ]
    const run = ownRuns.length ? ownRuns[ownRuns.length - 1] : null
    if (run && instance.scope?.goalId && context.goalId && String(instance.scope.goalId) !== String(context.goalId)) {
      throw bridgeError(403, `实例归属目标 ${instance.scope.goalId} 与当前目标 ${context.goalId} 不符`,
        { code: 'bridge.refused.cross-goal', values: { field: 'goalId', expected: String(context.goalId), actual: String(instance.scope.goalId) } })
    }
    if (instance.scope?.collaborationId && context.collabId && String(instance.scope.collaborationId) !== String(context.collabId)) {
      throw bridgeError(403, `实例归属协同 ${instance.scope.collaborationId} 与当前协同 ${context.collabId} 不符`,
        { code: 'bridge.refused.cross-goal', values: { field: 'collaborationId', expected: String(context.collabId), actual: String(instance.scope.collaborationId) } })
    }
    const workerOrigin = run?.worker?.origin && typeof run.worker.origin === 'object' ? run.worker.origin : null
    const backend = String(run?.worker?.backend ?? workerOrigin?.backend ?? run?.route?.execBackend ?? run?.route?.backend ?? instance.backend ?? 'dsh').trim()
    const roleId = String(instance.roleId ?? '').trim()
    const roleVersion = Number(instance.roleVersion)
    if (!roleId || !Number.isInteger(roleVersion) || roleVersion < 0) {
      throw bridgeError(403, '实例缺少岗位版本记录', { code: 'bridge.refused.forged-origin', values: { field: 'sender.roleId', expected: '', actual: roleId } })
    }
    return {
      instanceId: instance.id, backend: backend || 'dsh',
      botId: instance.botId ?? run?.botId ?? workerOrigin?.botId ?? '',
      runId: run?.id || `instance:${instance.id}`,
      roleId, roleVersion,
      ...(instance.scope?.goalId ? { goalId: String(instance.scope.goalId) } : {}),
    }
  }

  /** Cross-backend evidence exchange on the shared coordination ledger (origin bound to authority, idempotent). */
  async bridgeExchangeEvidence(collabId, payload = {}, { peer = null } = {}) {
    const collab = this.coordination.collaborationView(collabId)
    if (!collab) throw bridgeError(404, `协同不存在：${collabId}`, { code: 'bridge.refused.cross-goal', values: { field: 'collaborationId', expected: '', actual: String(collabId ?? '') } })
    const authoritative = await this._bridgeAuthorityOf({ ...payload, instanceId: payload.instanceId ?? payload.fromInstanceId },
      { goalId: collab.goalId, collabId })
    const actor = this._actorForPeer(peer)
    const senderInstance = this.roles.allInstances().find(item => item.id === authoritative.instanceId)
    this._assertInstanceActorBinding(senderInstance, actor)
    const current = { goalId: collab.goalId, collaborationId: collabId,
      planId: collab.currentPlanId ?? null, planRevision: collab.currentPlanRevision ?? 0,
      target: this._coordinationTargetOf(collab.goalId) ?? '' }
    return exchangeEvidence({ store: this.coordination, collabId, actor, authoritative, current, input: payload })
  }

  /** Tool downgrade: explicit confirmation + new plan revision, never silent permission expansion. */
  async bridgeToolDowngrade(collabId, payload = {}, { peer = null } = {}) {
    const pkg = payload.taskPackage
    const verdict = validateTaskPackage(pkg)
    if (!verdict.ok) {
      const first = verdict.errors[0]
      throw bridgeError(400, `任务包校验失败：${first.field} (${first.code})`, { code: 'bridge.invalid-package', values: { field: first.field } })
    }
    const raw = this.coordination.collaborationView(collabId)
    if (!raw) throw bridgeError(404, `协同不存在：${collabId}`, { code: 'bridge.refused.cross-goal', values: { field: 'collaborationId', expected: '', actual: String(collabId ?? '') } })
    const authority = await this._bridgeAuthorityOf(payload,
      { goalId: raw.goalId, collabId })
    const actor = this._actorForPeer(peer)
    const senderInstance = this.roles.allInstances().find(item => item.id === authority.instanceId)
    this._assertInstanceActorBinding(senderInstance, actor)
    verifyOriginBinding({ sender: pkg.sender, backend: pkg.sender.backend, authoritative: authority })
    if (pkg.goalId !== raw.goalId || pkg.target.goalId !== raw.goalId || pkg.target.collaborationId !== collabId) {
      throw bridgeError(403, `任务包目标与协同不符：goal=${pkg.goalId}/${pkg.target.goalId} target=${pkg.target.collaborationId}`,
        { code: 'bridge.refused.cross-goal', values: { field: pkg.target.collaborationId !== collabId ? 'target.collaborationId' : 'goalId', expected: pkg.target.collaborationId !== collabId ? collabId : raw.goalId, actual: pkg.target.collaborationId !== collabId ? pkg.target.collaborationId : pkg.goalId } })
    }
    if (pkg.planId !== pkg.target.planId || pkg.planRevision !== pkg.target.planRevision) {
      throw bridgeError(409, '任务包计划/修订与目标不一致', { code: 'bridge.refused.stale-version', values: { field: 'planRevision', expected: pkg.target.planRevision, actual: pkg.planRevision } })
    }
    const currentRevision = Number(raw.currentPlanRevision ?? raw.plans?.find(plan => plan.id === raw.currentPlanId)?.revision ?? 0)
    if ((raw.currentPlanId && pkg.planId !== raw.currentPlanId) || (currentRevision > 0 && pkg.planRevision !== currentRevision)) {
      throw bridgeError(409, `任务包计划修订 ${pkg.planRevision} 已过期，当前修订 ${currentRevision}`,
        { code: 'bridge.refused.stale-version', values: { field: 'planRevision', expected: currentRevision, actual: pkg.planRevision } })
    }
    const storedPackage = this.bridge.getTaskPackage(pkg.packageId)
    if (!storedPackage) {
      throw bridgeError(403, `任务包 ${pkg.packageId} 未在服务端执行桥台账登记`,
        { code: 'bridge.refused.forged-origin', values: { field: 'taskPackage', expected: 'registered', actual: String(pkg.packageId ?? '') } })
    }
    const parentPermissions = storedPackage.permissions ?? null
    const subset = permissionSubset(pkg.permissions, parentPermissions)
    if (!subset.ok) {
      throw bridgeError(403, `任务包权限超出已登记父级任务包：${subset.field}`,
        { code: 'bridge.handoff.permission-exceeded', values: { field: subset.field, expected: subset.expected, actual: subset.actual } })
    }
    const capabilities = { ...backendCapabilities(authority.backend) }
    const decision = checkToolPolicy(pkg, capabilities)
    if (authority.backend !== 'dsh' && decision.decision === 'downgrade_required') {
      // CLI 后端无法强制工具约束：只能显式留痕降级，不静默扩大权限。
    }
    if (decision.decision !== 'downgrade_required' && decision.decision !== 'tool_missing') {
      throw bridgeError(409, `任务包不需要降级：${decision.decision}`, { code: 'bridge.tool.missing', values: { tool: (decision.missingTools ?? []).join(',') || 'none', tools: (decision.missingTools ?? []).join(',') || 'none', backend: pkg.sender?.backend ?? '' } })
    }
    if (payload.confirmed !== true) {
      throw bridgeError(409, `工具约束无法强制（${decision.decision}）：需显式确认降级后再生成新计划修订`,
        { code: 'bridge.tool.downgrade-confirm', values: { backend: authority.backend, tools: (decision.missingTools ?? []).join(',') || (pkg.toolConstraints?.requiredTools ?? []).join(','), detail: String(decision.detail ?? decision.decision ?? '') } })
    }
    const currentPlan = raw.plans?.find(plan => plan.id === raw.currentPlanId) ?? null
    const tasks = (currentPlan?.tasks ?? []).map(task => ({
          id: task.id, key: task.key ?? task.id, title: task.title, description: task.description ?? '',
          roleId: task.roleId, assigneeInstanceId: task.assigneeInstanceId,
          ...(task.roleVersion != null ? { roleVersion: task.roleVersion } : {}),
          ...(task.kind ? { kind: task.kind } : {}), ...(task.priority ? { priority: task.priority } : {}),
          ...(task.nodeId ? { nodeId: task.nodeId } : {}), ...(task.taskRole ? { taskRole: task.taskRole } : {}),
          required: task.required === true, ...(Array.isArray(task.requiredOutputs) ? { requiredOutputs: task.requiredOutputs } : {}),
          ...(Array.isArray(task.dependsOn) ? { dependsOn: task.dependsOn } : []),
        }))
    if (!tasks.length) throw coordinationError(400, '降级需要计划任务列表', { code: 'coordination.task-title-required', values: { index: '1' } })
    const downgradeReason = String(payload.reason ?? decision.decision)
    const proposed = await this.proposeCollaborationPlan(collabId, { tasks,
      provenance: { source: 'bridge.tool-downgrade', reason: downgradeReason, packageId: pkg.packageId, planRevision: pkg.planRevision } })
    let adopted = proposed
    const proposedPlan = proposed.proposedPlan
    if (proposedPlan && proposedPlan.status === 'proposed') {
      adopted = await this.adoptCollaborationPlan(collabId, proposedPlan.id, { note: String(payload.reason ?? 'tool downgrade'),
        requestId: String(payload.requestId || `bridge-downgrade:${pkg.packageId}:${pkg.planRevision}:${proposedPlan.id}`) }, { peer })
    }
    const newRevision = adopted.currentPlanRevision ?? adopted.plan?.revision ?? adopted.proposedPlan?.revision ?? (proposedPlan?.revision ?? 0)
    const grant = await this.bridge.recordGrant({ packageId: pkg.packageId, planId: pkg.planId,
      planRevision: newRevision, oldRevision: pkg.planRevision, backend: authority.backend,
      allowedTools: Array.isArray(pkg.permissions?.allowTools) ? pkg.permissions.allowTools : [],
      reason: downgradeReason, grantedBy: actor.id ?? actor.kind, confirmedBy: actor.id ?? actor.kind,
      decision: decision.decision })
    return { ...adopted, downgrade: grant, revision: newRevision }
  }

  /** Explicit reconciliation of an unknown/cancelled bridge attempt (released or consumed). @param {any} [payload] */
  async bridgeReconcile(payload = {}) {
    const actor = this.goalActor()
    return this.bridge.reconcile({ ...payload, actor, settle: async (attempt, outcome) => {
      const goalId = String(payload.goalId ?? attempt.goalId ?? '')
      const reservationId = String(attempt.reservationId ?? attempt.requestKey ?? '')
      if (!goalId || !reservationId) return
      const store = typeof this.goals?.workflowFor === 'function' ? await this.goals.workflowFor({ id: goalId }) : null
      if (store && typeof store.reconcileAttempt === 'function') {
        const result = await store.reconcileAttempt({ id: reservationId, outcome, decisionRef: String(payload.requestId ?? ''),
          actor, reason: String(payload.reason ?? ''), ...(payload.expectedSnapshot !== undefined ? { expected: payload.expectedSnapshot } : {}) })
        if (result && result.ok === false) {
          throw bridgeError(409, `工作流预留核对失败：${result.reason ?? ''} ${result.detail ?? ''}`.trim(),
            { code: 'bridge.reconcile-conflict', values: { attemptId: attempt.attemptId, requestId: String(payload.requestId ?? ''), state: attempt.state ?? '' } })
        }
      }
    } })
  }

  /** Bridge view for the panel: task packages, attempts and handoff receipts (read-only). @param {any} [options] */
  async bridgeView({ goalId } = {}) {
    if (!this.bridge.loaded) await this.bridge.load()
    const view = this.bridge.list()
    const filter = goalId ? item => !item.goalId || item.goalId === goalId : () => true
    return { packages: (view.packages ?? []).filter(filter), attempts: (view.attempts ?? []).filter(filter),
      grants: view.grants ?? [], receipts: view.receipts ?? [] }
  }

  /** @param {any} acceptance @param {{ packageId?: any, toInstanceId?: any, runId?: any, digest?: any }} [options] */
  async _rollbackBridgeHandoff(acceptance, { packageId, toInstanceId, runId, digest } = {}) {
    if (!acceptance) return
    const receiptCreated = acceptance.duplicate === false
    const chargeCreated = acceptance.charge?.duplicate === false
    if (!receiptCreated && !chargeCreated) return
    if (typeof this.bridge?.rollbackHandoff !== 'function') return
    await this.bridge.rollbackHandoff({ packageId, toInstanceId,
      runId: runId ?? acceptance.charge?.runId ?? undefined, digest })
  }

  async loadHandoffPackage(payload = {}) {
    const packageId = typeof payload.packageId === 'string' ? payload.packageId.trim() : ''
    const instanceId = typeof payload.instanceId === 'string' ? payload.instanceId.trim() : ''
    if (!packageId) throw handoffError(400, '交接包缺少字段：packageId', { code: 'handoff.missing-field', values: { field: 'packageId', errors: ['packageId'] } })
    if (!instanceId) throw handoffError(400, '交接包缺少字段：instanceId', { code: 'handoff.missing-field', values: { field: 'instanceId', errors: ['instanceId'] } })
    const pkg = this.handoffPackages.get(packageId)
    if (!pkg) throw handoffError(404, `交接包不存在：${packageId}`, { code: 'handoff.not-found', values: { packageId } })
    verifyHandoffPackage(pkg)
    if (typeof payload.digest === 'string' && payload.digest.trim() && payload.digest.trim() !== pkg.digest) {
      throw handoffError(409, '交接包摘要不符', { code: 'handoff.digest-mismatch', values: { field: 'digest' } })
    }
    if (pkg.toInstanceId !== instanceId) {
      throw handoffError(409, `交接包不属于实例 ${instanceId}`, { code: 'handoff.identity-mismatch',
        values: { field: 'toInstanceId', expected: pkg.toInstanceId, actual: instanceId } })
    }
    const instance = this.roles.allInstances().find(item => item.id === instanceId)
    if (!instance) throw handoffError(409, `未知实例：${instanceId}`, { code: 'handoff.identity-mismatch', values: { field: 'instanceId', expected: pkg.toInstanceId, actual: instanceId } })
    const authority = await this.handoffAuthorities({ instance, goalId: pkg.goalId, collaborationId: pkg.collaborationId,
      expected: pkg, ownershipAtLeast: true })
    if (authority.contractRevision === undefined && pkg.contractRevision !== null && pkg.contractRevision !== undefined && this.goals?.list?.().find(g => g.id === pkg.goalId)?.workflowRef) {
      authority.ledgerReadable = false
    }
    const fresh = checkHandoffFreshness(pkg, authority)
    if (!fresh.ok) {
      throw handoffError(409, `交接包已过期：${fresh.staleFields[0]} 已变更，请重新生成`, { code: 'handoff.stale',
        values: { field: fresh.staleFields[0], fields: fresh.staleFields, values: fresh.values } })
    }
    const gaps = handoffGaps(pkg, {
      evidenceCheck: ref => this.goals.inspectEvidenceAvailable(ref),
      ledgerReadable: authority.ledgerReadable !== false,
      coordinationReadable: authority.coordinationReadable !== false,
      rolesReadable: authority.rolesReadable !== false,
    })
    const storedBridge = isObjectLike(pkg.context?.bridge) ? pkg.context.bridge : null
    const contextPermissions = isObjectLike(pkg.context?.permissions) ? pkg.context.permissions : null
    const defaults = defaultHandoffBridge({
      permissions: contextPermissions ?? pkg.permissions,
      budget: pkg.budget,
      runId: pkg.runIds?.[0] ?? null,
      packageId: pkg.packageId,
    })
    const parentPermissions = contextPermissions ?? defaults.permissions
    const suppliedDigest = typeof payload.digest === 'string' ? payload.digest.trim() : ''
    if (!suppliedDigest) {
      throw handoffError(409, '交接包缺少摘要，不能接手', { code: 'handoff.digest-mismatch', values: { field: 'digest' } })
    }
    const bridgeInput = isObjectLike(payload.bridge) ? payload.bridge : {}
    const permissions = isObjectLike(bridgeInput.permissions) ? bridgeInput.permissions : parentPermissions
    const authoritativeReservation = isObjectLike(storedBridge?.reservation) ? storedBridge.reservation : defaults.bridge.reservation
    const tamperedReservation = isObjectLike(bridgeInput.reservation)
      && (String(bridgeInput.reservation.id ?? '') !== String(authoritativeReservation?.id ?? '')
        || (bridgeInput.reservation.state && String(bridgeInput.reservation.state) !== String(authoritativeReservation?.state ?? '')))
    if (tamperedReservation) {
      const subset = permissionSubset(permissions, parentPermissions)
      if (!subset.ok) {
        throw bridgeError(403, `接手权限超出原交接包：${subset.field}`,
          { code: 'bridge.handoff.permission-exceeded', values: { field: subset.field, expected: subset.expected, actual: subset.actual } })
      }
      throw bridgeError(409, `原预留 ${authoritativeReservation?.id ?? ''} 被接手请求改写`,
        { code: 'bridge.handoff.reservation-mismatch', values: { field: 'reservation', expected: authoritativeReservation?.state ?? null, actual: String(bridgeInput.reservation?.state ?? bridgeInput.reservation?.id ?? '') } })
    }
    let workflowStore = null
    if (typeof this.goals?.workflowFor === 'function') {
      workflowStore = await this.goals.workflowFor({ id: pkg.goalId }).catch(() => null)
    }
    const realReservations = workflowStore?.state?.budget?.reservations ?? workflowStore?.budget?.reservations ?? []
    if (isObjectLike(authoritativeReservation) && realReservations.length) {
      const real = realReservations.find(item => item.id === authoritativeReservation.id)
      if (!real || (authoritativeReservation.state && real.state !== authoritativeReservation.state)) {
        throw bridgeError(409, `原预留 ${authoritativeReservation.id} 与真实预留台账不符`,
          { code: 'bridge.handoff.reservation-mismatch', values: { field: 'reservation', expected: real?.state ?? null, actual: authoritativeReservation.state ?? '' } })
      }
    }
    const runId = String(payload.runId ?? bridgeInput.runId ?? storedBridge?.runId ?? pkg.runIds?.[0] ?? `handoff:${pkg.packageId}:${instanceId}`)
    const alreadyLoaded = instance.loadedHandoffPackageId === pkg.packageId
    const bridgeAcceptance = await this.bridge.acceptHandoff({
      handoffStore: this.handoffPackages,
      packageId: pkg.packageId, digest: suppliedDigest, toInstanceId: instanceId,
      goalId: pkg.goalId, collaborationId: pkg.collaborationId ?? null,
      permissions, parentPermissions,
      reservation: authoritativeReservation, runId,
      ownershipEpoch: alreadyLoaded ? Number(pkg.toOwnershipEpoch ?? 0) : Number(instance.ownershipEpoch ?? 0),
      ...(bridgeInput.toOwnershipEpoch !== undefined ? { toOwnershipEpoch: Number(bridgeInput.toOwnershipEpoch) } : {}),
      actor: this.goalActor(),
    })
    let claimed
    let receipt
    let duplicate
    try {
      claimed = await this.roles.claimHandoffOwnership(instanceId, {
        packageId: pkg.packageId, fromInstanceId: pkg.fromInstanceId, epoch: pkg.toOwnershipEpoch,
      })
      const ownerInstance = claimed?.instance ?? instance
      ;({ receipt, duplicate } = await this.handoffPackages.recordReceipt(pkg.packageId, instanceId, {
        digest: pkg.digest, ownershipEpoch: Number(ownerInstance.ownershipEpoch ?? 0),
      }))
    } catch (error) {
      await this._rollbackBridgeHandoff(bridgeAcceptance, {
        packageId: pkg.packageId, toInstanceId: instanceId, runId, digest: suppliedDigest,
      }).catch(() => {})
      throw error
    }
    return {
      ...(bridgeAcceptance ? { bridgeAcceptance } : {}),
      package: pkg,
      gaps,
      duplicate,
      receipt,
      restored: {
        binding: { goalId: pkg.goalId, collaborationId: pkg.collaborationId, roleId: pkg.roleId, roleVersion: pkg.roleVersion,
          fromInstanceId: pkg.fromInstanceId, toInstanceId: pkg.toInstanceId, ticketIds: pkg.ticketIds, runIds: pkg.runIds,
          planId: pkg.planId, planRevision: pkg.planRevision, contractRevision: pkg.contractRevision, target: pkg.target,
          specDigest: pkg.specDigest, candidateCommit: pkg.candidateCommit, candidateTree: pkg.candidateTree },
        context: JSON.parse(JSON.stringify(pkg.context ?? {})),
        openItems: pkg.openItems.map(item => JSON.parse(JSON.stringify(item))),
        completedFindings: pkg.completedFindings.map(item => JSON.parse(JSON.stringify(item))),
        decisions: pkg.decisions.map(item => JSON.parse(JSON.stringify(item))),
        evidenceRefs: pkg.evidenceRefs.map(item => ({ ...(typeof item === 'string' ? { ref: item } : JSON.parse(JSON.stringify(item))),
          verifiable: !gaps.some(gap => gap.kind === 'evidence' && gap.ref === (typeof item === 'string' ? item : item.ref)) })),
        budget: JSON.parse(JSON.stringify(pkg.budget)),
        gaps,
      },
    }
  }

  /** @param {{instanceId?: string, goalId?: string}} [options] */
  handoffPackagesView({ instanceId, goalId } = {}) {
    return { packages: this.handoffPackages.list({ instanceId, goalId }) }
  }

  /** @param {string} packageId */
  async handoffPackageView(packageId) {
    const pkg = this.handoffPackages.get(packageId)
    if (!pkg) throw handoffError(404, `交接包不存在：${packageId}`, { code: 'handoff.not-found', values: { packageId } })
    let gaps = []
    try {
      const instance = this.roles?.allInstances?.().find(item => item.id === pkg.toInstanceId) ?? null
      const authority = await this.handoffAuthorities({ instance, goalId: pkg.goalId, collaborationId: pkg.collaborationId,
        allowExitedFromInstance: true })
      gaps = handoffGaps(pkg, {
        evidenceCheck: ref => this.goals.inspectEvidenceAvailable(ref),
        ledgerReadable: authority.ledgerReadable !== false,
        coordinationReadable: authority.coordinationReadable !== false,
        rolesReadable: authority.rolesReadable !== false,
      })
    } catch {
      gaps = handoffGaps(pkg, { ledgerReadable: false })
    }
    return { package: pkg, gaps }
  }

  // ---------------------------------------------------------------------------
  // 协同与协调者（产品设计 §3.3/§4.2/§5.3/§6；AC-ORCH-053/054/057/058）
  // ---------------------------------------------------------------------------

  _coordText(value) { return typeof value === 'string' ? value.trim() : '' }

  _coordGoal(goalId) {
    if (!goalId || !this.goals?.loaded) return null
    return this.goals.list().find(goal => goal.id === goalId) ?? null
  }

  /** 当前契约/候选 target（供协同写请求做版本守卫；与 goalId 无关）。 */
  _coordinationTargetOf(goalId) {
    const goal = this._coordGoal(goalId)
    if (!goal) return ''
    const target = this.goals.workflowView?.(goal)?.contract?.target
    return target === undefined || target === null ? '' : String(target).trim()
  }

  _coordRoleMap() {
    const roles = this.roles.rolesView().roles
    return new Map(roles.map(role => [role.id, role]))
  }

  _coordEnrichPlan(plan, roleMap, instanceMap) {
    const tasks = (plan.tasks ?? []).map(task => {
      const role = roleMap.get(task.roleId)
      const version = role?.versions?.find(item => Number(item.version) === Number(task.roleVersion))
        ?? (task.roleVersion === null ? role?.current : null)
      const rawInstance = task.instanceId ? instanceMap.get(task.instanceId) : null
      const ticket = task.ticketId ? this.state?.tickets?.[task.ticketId] : null
      return {
        ...task,
        roleName: version?.content?.name ?? role?.name ?? task.roleId,
        workType: version?.content?.workType ?? role?.workType ?? 'other',
        instanceName: task.instanceName ?? rawInstance?.name ?? null,
        instanceStatus: rawInstance?.status ?? null,
        ...(ticket ? { ticket: { id: ticket.id, title: ticket.title ?? '', status: ticket.status ?? '',
          goalId: ticket.goalId ?? null } } : {}),
      }
    })
    return { ...plan, tasks }
  }

  _observationThresholdFor(raw) {
    try {
      const goal = raw?.goal ?? this._coordGoal(raw?.goalId)
      const config = this.readConfig()?.config
      const repo = configRepos(config ?? {}).find(item => item.id === goal?.repo)
      const configured = repo?.workflow?.coordination?.observationThreshold
      if (configured !== undefined) return normalizeObservationThreshold(configured)
    } catch {}
    return normalizeObservationThreshold(raw?.observation?.threshold)
  }

  _coordView(raw) {
    const roleMap = this._coordRoleMap()
    const instanceMap = new Map(this.roles.allInstances().map(instance => [instance.id, instance]))
    const plans = (raw.plans ?? []).map(plan => this._coordEnrichPlan(plan, roleMap, instanceMap))
    let coordinator = null
    if (raw.coordinatorInstanceId) {
      try { coordinator = this.roles.instanceDetail(raw.coordinatorInstanceId, this.roleRuntime()) } catch { coordinator = null }
    }
    const currentPlan = plans.find(plan => plan.id === raw.currentPlanId) ?? null
    const proposedPlans = plans.filter(plan => plan.status === 'proposed').sort((a, b) => b.revision - a.revision)
    const goal = this._coordGoal(raw.goalId)
    const pendingEvents = (raw.events ?? []).filter(event => event.status === 'pending')
    const runningWakeup = (raw.wakeups ?? []).find(wakeup => wakeup.status === 'running') ?? null
    const openSuggestions = (raw.suggestions ?? []).filter(item => item.status === 'open')
    const latestConclusion = (raw.conclusions ?? []).slice(-1)[0] ?? null
    const budgetRaw = raw.budget && typeof raw.budget === 'object' ? raw.budget : {}
    const budget = {
      holds: (budgetRaw.reservations ?? []).filter(entry => entry.state === 'reserved' || entry.state === 'unknown').map(({ id, state }) => ({ id, state })),
      usedTokens: Math.max(0, Number(budgetRaw.usedTokens) || 0),
      usedRuns: Math.max(0, Number(budgetRaw.usedRuns) || 0),
      maxRuns: Number.isFinite(budgetRaw.maxRuns) && budgetRaw.maxRuns >= 0 ? Number(budgetRaw.maxRuns) : null,
      maxConcurrent: Number.isFinite(budgetRaw.maxConcurrent) && budgetRaw.maxConcurrent >= 1 ? Number(budgetRaw.maxConcurrent) : null,
      maxNoProgress: Number.isFinite(budgetRaw.maxNoProgress) && budgetRaw.maxNoProgress >= 1 ? Number(budgetRaw.maxNoProgress) : null,
    }
    const observationRaw = raw.observation && typeof raw.observation === 'object' ? raw.observation : null
    const observation = observationRaw ? observationView(observationRaw, {
      threshold: this._observationThresholdFor(raw),
      now: this.coordination.now(),
      previous: currentPlan,
      proposed: proposedPlans[0] ?? null,
    }) : null
    return {
      ...raw,
      observation,
      goal: goal ? { id: goal.id, title: goal.objective ?? goal.id, state: goal.state ?? '', repo: goal.repo ?? null } : null,
      budget,
      noProgress: progressSummaryOf(raw),
      coordinator,
      plans,
      currentPlan,
      proposedPlans,
      pendingEvents,
      runningWakeup,
      openSuggestions,
      latestConclusion,
      capabilities: {
        canProposePlan: raw.status !== 'closed' && !raw.coordinatorUnavailable,
        canWake: raw.status !== 'closed' && !raw.coordinatorUnavailable && pendingEvents.length > 0 && !runningWakeup
          && !(raw.waitCycles?.length),
        canReplaceCoordinator: raw.status !== 'closed',
        canSubmitConclusion: Boolean(currentPlan) && raw.status !== 'closed',
        canClose: raw.status !== 'closed',
      },
    }
  }

  async coordinationsView(query = {}) {
    const goalId = this._coordText(query.goalId ?? query.goal)
    if (typeof this.coordination.refreshLedgers === 'function') await this.coordination.refreshLedgers(goalId)
    const archive = this.coordination.staleArchive ? await this.coordination.staleArchive.list() : []
    const collaborations = this.coordination.listViews(goalId).map(raw => ({
      ...this._coordView(raw),
      staleArchive: archive.filter(entry => String(entry.goalId ?? '') === String(raw.goalId ?? '')),
    }))
    const goals = this.goals?.loaded
      ? this.goals.list().map(goal => ({ id: goal.id, title: goal.objective ?? goal.id, state: goal.state ?? '', repo: goal.repo ?? null }))
      : []
    const roles = this.roles.rolesView().roles
      .filter(role => role.status === 'active')
      .map(role => ({ id: role.id, name: role.name, source: role.source, workType: role.workType,
        currentVersion: role.currentVersion, summary: role.summary, immutable: role.immutable }))
    return {
      collaborations,
      goals,
      roles,
      ...(this.coordination.readProblem ? { readProblem: this.coordination.readProblem } : {}),
    }
  }

  coordinationDetail(id) {
    return this._coordView(this.coordination.collaborationView(id))
  }

  /**
   * Read-only context for a member worker: the adopted plan's tasks, evidence references and recent cross-member
   * messages. Workflow nodes remain independently dispatched by the controller; this only lets a member see what
   * its team already produced instead of running as an isolated Bot.
   */
  collaborationMemberContext(collabId, instanceId) {
    if (!collabId) return ''
    let detail
    try { detail = this.coordinationDetail(collabId) } catch { return '' }
    if (!detail || detail.status === 'closed') return ''
    const plan = detail.currentPlan ?? null
    const tasks = (plan?.tasks ?? []).filter(task => task && task.status !== 'obsolete')
    const taskLines = tasks.slice(0, 20).map(task => {
      const refs = Array.isArray(task.evidenceRefs) && task.evidenceRefs.length
        ? ` evidence=${task.evidenceRefs.slice(0, 6).join(',')}` : ''
      return `- ${task.id} ${task.title ?? ''} [${task.status}] role=${task.roleId ?? '?'}`
        + `${task.instanceId === instanceId ? ' (you)' : ` instance=${task.instanceId ?? '?'}`}${refs}`
    }).join('\n') || '（尚无任务）'
    const messages = (detail.messages ?? []).filter(message => message && (message.bodyPreview || message.body)).slice(-12)
      .map(message => `- [${message.id ?? '?'}] from=${message.fromInstanceId ?? 'operator'}`
        + `${message.toInstanceId ? ` to=${message.toInstanceId}` : ''} kind=${message.kind ?? 'note'}`
        + `${message.taskId ? ` task=${message.taskId}` : ''}: ${String(message.bodyPreview ?? message.body).slice(0, 1200)}`)
      .join('\n') || '（尚无成员消息）'
    return [
      `collaboration: ${detail.id ?? collabId} / plan ${plan?.id ?? '?'} r${plan?.revision ?? 0}`,
      '团队成员与任务：', taskLines,
      '近期成员消息与证据：', messages,
    ].join('\n')
  }

  /**
   * Persist a member run's authoritative outcome into the collaboration ledger. Only the executor calls this, after
   * the run reached its durable status; the message/event is idempotent per run and reuses the ticket evidence ref.
   * @param {{ ticket?: any, run?: any }} [input]
   */
  async recordCollaborationRunEvidence({ ticket, run } = {}) {
    const link = ticket?.collaboration
    const collabId = String(link?.collaborationId ?? '').trim()
    const taskId = String(link?.taskId ?? '').trim()
    const instanceId = String(link?.instanceId ?? ticket?.roleGuardAssignment?.instanceId ?? '').trim()
    if (!collabId || !taskId || !instanceId || !this.coordination?.collaborationView) return null
    let raw
    try { raw = this.coordination.collaborationView(collabId) } catch { return null }
    if (!raw || raw.status === 'closed') return null
    const actor = { kind: 'member', id: instanceId, source: 'worker-run' }
    const status = String(run?.status ?? ticket?.status ?? 'unknown')
    const report = String(ticket?.links?.report?.text ?? run?.worker?.text ?? run?.report?.summary ?? '').trim()
    const evidenceRefs = [`ticket:${ticket.id}`]
    const artifactRef = String(ticket?.links?.report?.artifactRef ?? '').trim()
    if (artifactRef && !evidenceRefs.includes(artifactRef)) evidenceRefs.push(artifactRef)
    const body = [`运行 ${run?.id ?? '?'} 结束：status=${status}${run?.stopReason ? ` (${run.stopReason})` : ''}`,
      report].filter(Boolean).join('\n').slice(0, 4000)
    try {
      await this.coordination.addMessage(collabId, {
        fromInstanceId: instanceId, toInstanceId: '', kind: 'observation',
        body, taskId, clientId: `run-evidence:${String(run?.id ?? '') || ticket.id}`,
        evidenceRefs,
        origin: { backend: run?.worker?.backend ?? '', runId: run?.id ?? '', instanceId,
          roleId: link?.roleId ?? '', roleVersion: Number(link?.roleVersion ?? 0) || 0 },
        ...(Number.isFinite(Number(link?.roleVersion)) ? { senderVersion: { roleId: link?.roleId ?? '', version: Number(link.roleVersion) } } : {}),
      }, { actor })
    } catch (error) {
      this.log(`collaboration run evidence message failed ${collabId}: ${this.errorText(error)}`)
    }
    try {
      await this.updateCollaborationTask(collabId, taskId, {
        evidenceRefs,
        ...(report ? { note: `运行 ${run?.id ?? '?'}：${report.slice(0, 300)}` } : {}),
      }, { actor })
    } catch (error) {
      this.log(`collaboration run evidence task sync failed ${collabId}/${taskId}: ${this.errorText(error)}`)
    }
    try {
      await this.coordination.recordEvent(collabId, {
        kind: 'task.evidence', source: instanceId, mergeKey: `task-evidence:${String(run?.id ?? '') || ticket.id}`,
        payload: { taskId, ticketId: ticket.id, runId: run?.id ?? null, instanceId, status,
          evidenceRefs, summary: report.slice(0, 600) },
      })
      await this._maybeAutoWakeCoordinator(collabId, actor)
    } catch (error) {
      this.log(`collaboration run evidence event failed ${collabId}: ${this.errorText(error)}`)
    }
    return { collaborationId: collabId, taskId, evidenceRefs }
  }

  async coordinationDetailFresh(id) {
    let goalId = ''
    try { goalId = String(this.coordination.collaborationView(id)?.goalId ?? '') } catch { /* surfaced below */ }
    if (goalId && typeof this.coordination.refreshLedgers === 'function') await this.coordination.refreshLedgers(goalId)
    return this.coordinationDetail(id)
  }

  async staleDecisions(options = {}) {
    const filter = {}
    for (const key of ['scope', 'goalId', 'target', 'inputKind', 'requestId', 'messageId', 'status', 'versionKey', 'planId']) {
      if (options[key] !== undefined && options[key] !== null && options[key] !== '') filter[key] = String(options[key])
    }
    for (const key of ['planRevision', 'contractRevision']) {
      if (options[key] !== undefined && options[key] !== null && options[key] !== '') filter[key] = Number(options[key])
    }
    return this.goals.staleArchive.list(filter)
  }

  _coordCheckCoordinatorRole(roleId, versionNumber = undefined) {
    const role = this.roles.roleDetail(roleId)
    if (role.workType !== 'coordination') {
      throw coordinationError(409, `岗位 ${roleId} 不是协调岗（workType=coordination），不能担任协同协调者`,
        { code: 'coordination.role-not-coordinator', values: { role: roleId } })
    }
    if (role.status !== 'active') {
      const code = role.status === 'disabled' ? 'roles.role-disabled' : role.status === 'removed' ? 'roles.role-removed' : 'roles.role-not-active'
      throw roleError(409, `协调岗位 ${roleId} 当前为 ${role.status}，不能启用协调者`, { code })
    }
    if (versionNumber !== undefined && versionNumber !== null && versionNumber !== '') {
      const wanted = Number(versionNumber)
      if (!role.versions.some(version => Number(version.version) === wanted)) {
        throw roleError(409, `岗位 ${roleId} 没有版本 v${wanted}`, { code: 'roles.version-missing', values: { version: String(wanted) } })
      }
    }
    return role
  }

  async createCollaboration(payload = {}, { peer = null } = {}) {
    const actor = this._actorForPeer(peer)
    const goalId = this._coordText(payload.goalId)
    if (!goalId) throw coordinationError(400, '协同必须归属一个目标', { code: 'coordination.goal-required' })
    if (this.goals?.loaded && !this._coordGoal(goalId)) {
      throw coordinationError(404, `未知目标：${goalId}`, { code: 'coordination.goal-unknown', values: { goal: goalId } })
    }
    if (this.coordination.activeForGoal(goalId)) {
      throw coordinationError(409, `目标 ${goalId} 已有进行中的协同：同一目标同时只能有一个活跃协同`,
        { code: 'coordination.goal-busy', values: { goal: goalId } })
    }
    const existingInstanceId = this._coordText(payload.coordinatorInstanceId ?? payload.coordinator?.instanceId)
    if (existingInstanceId) {
      const instance = this.roles.allInstances().find(item => item.id === existingInstanceId)
      if (!instance) throw roleError(404, `未知 Agent 实例：${existingInstanceId}`, { code: 'roles.instance-unknown', values: { id: existingInstanceId } })
      this._coordCheckCoordinatorRole(instance.roleId, instance.roleVersion)
      if (instance.scope?.goalId && instance.scope.goalId !== goalId) {
        throw coordinationError(409, `协调实例 ${existingInstanceId} 归属目标 ${instance.scope.goalId}，与本协同目标 ${goalId} 不一致`,
          { code: 'coordination.coordinator-scope-mismatch', values: { goal: goalId, scope: String(instance.scope.goalId) } })
      }
      if (['exited', 'needs-reassignment'].includes(instance.status)) {
        throw roleError(409, `实例状态 ${instance.status} 不能担任协调者`, { code: 'roles.instance-state-invalid' })
      }
      const inUse = this.coordination.collaborations().find(collab => collab.coordinatorInstanceId === existingInstanceId
        && ['preparing', 'active', 'paused'].includes(collab.status))
      if (inUse) {
        throw coordinationError(409, `实例 ${existingInstanceId} 已是协同 ${inUse.id} 的协调者：一个实例只能负责一个活跃协同`,
          { code: 'coordination.coordinator-instance-in-use', values: { instance: existingInstanceId, collaboration: inUse.id } })
      }
    }
    const newCoordinatorRoleId = this._coordText(payload.coordinator?.roleId ?? payload.coordinatorRoleId) || 'role-builtin-coordinator'
    const wantedCoordinatorVersion = payload.coordinator?.roleVersion ?? payload.roleVersion
    let coordinatorRole = null
    if (!existingInstanceId) {
      coordinatorRole = this._coordCheckCoordinatorRole(newCoordinatorRoleId, wantedCoordinatorVersion)
    }
    let parent
    const requestedParent = payload.parent ?? (payload.parentNodeId
      ? { nodeId: payload.parentNodeId, taskRole: payload.parentTaskRole } : null)
    if (requestedParent) {
      const nodeId = this._coordText(requestedParent.nodeId)
      if (!nodeId) throw coordinationError(400, '协同父节点必须指定 nodeId', { code: 'coordination.parent-role-mismatch',
        values: { declared: '（空）', authoritative: '（无）' } })
      const workflowNode = this._workflowNodesForGoal(goalId).find(node => String(node?.id) === nodeId)
      if (!workflowNode) {
        throw coordinationError(409, `工作流节点 ${nodeId} 不在该目标的工作流配置中：不能绑定为协同父节点`,
          { code: 'coordination.parent-node-unknown', values: { node: nodeId } })
      }
      const authoritativeRole = this._coordText(workflowNode.taskRole)
      const declaredRole = this._coordText(requestedParent.taskRole)
      if (!authoritativeRole) {
        throw coordinationError(409, `工作流节点 ${nodeId} 缺少权威角色配置：不能绑定为协同父节点`,
          { code: 'coordination.parent-role-mismatch', values: { declared: declaredRole || '（空）', authoritative: '（空）' } })
      }
      if (declaredRole && declaredRole !== authoritativeRole) {
        throw coordinationError(409, `父节点角色 ${declaredRole} 与工作流权威角色 ${authoritativeRole} 不一致`,
          { code: 'coordination.parent-role-mismatch', values: { declared: declaredRole, authoritative: authoritativeRole } })
      }
      parent = { nodeId, taskRole: authoritativeRole, ...(payload.helpKey && workflowNode.assistance?.key===payload.helpKey
        && workflowNode.status==='waiting-external' ? {helpKey:payload.helpKey} : {}) }
    }
    const created = await this.coordination.createCollaboration({
      goalId,
      title: payload.title,
      objective: payload.objective,
      policy: payload.policy,
      budget: payload.budget,
      ...(parent ? { parent } : {}),
    }, { actor })
    let createdInstanceId = null
    try {
      let instanceId = existingInstanceId
      if (!instanceId && coordinatorRole) {
        const instance = await this.roles.createInstance({
          roleId: newCoordinatorRoleId,
          roleVersion: wantedCoordinatorVersion === undefined || wantedCoordinatorVersion === null || wantedCoordinatorVersion === ''
            ? coordinatorRole.currentVersion : Number(wantedCoordinatorVersion),
          goalId,
          collaborationId: created.id,
          name: this._coordText(payload.coordinator?.name) || `${coordinatorRole.name}·${created.id}`,
          backend: payload.coordinator?.backend ?? payload.backend,
          model: payload.coordinator?.model,
        }, { actor })
        await this.roles.instanceAction(instance.id, 'activate', {}, { actor })
        instanceId = instance.id
        createdInstanceId = instance.id
      }
      await this.coordination.attachCoordinator(created.id, instanceId, { actor })
      if (instanceId) {
        await this.roles.instanceAction(instanceId, 'scope.bind', { goalId, collaborationId: created.id }, { actor })
      }
    } catch (error) {
      if (createdInstanceId) {
        await this.roles.instanceAction(createdInstanceId, 'exit', { reason: '协同创建失败，协调者实例回收' }, { actor }).catch(() => {})
      }
      await this.coordination.setStatus(created.id, { status: 'closed', note: '协同创建失败回收', actor }).catch(() => {})
      throw error
    }
    let detail = this.coordinationDetail(created.id)
    if (detail.policy?.autoStart === true) {
      try {
        await this.coordination.recordEvent(created.id, {
          kind: 'coordinator.run.requested', payload: { reason: '协同自动启动' }, source: 'policy',
          mergeKey: `auto-start:${created.id}`,
        })
        await this.wakeCollaborationCoordinator(created.id, { reason: '协同自动启动', _noAutoRun: true })
        this.scheduleCoordinatorRun(created.id, '协同自动启动')
        detail = this.coordinationDetail(created.id)
      } catch (error) {
        this.log(`collaboration auto-start failed ${created.id}: ${this.errorText(error)}`)
        detail = this.coordinationDetail(created.id)
      }
    }
    return detail
  }

  _goalCollaborationSummary(raw) {
    if (!raw) return null
    // listViews() 返回当前计划在 plans 中；coordinationDetail() 另有 currentPlan。两者都要能投影任务，
    // 否则面板与协调上下文会把已采纳计划误显示成 0 个任务（P0-3）。
    const currentPlan = raw.currentPlan
      ?? (Array.isArray(raw.plans) ? raw.plans.find(plan => plan.id === raw.currentPlanId) : null)
      ?? null
    const tasks = Array.isArray(currentPlan?.tasks) ? currentPlan.tasks : []
    const openTaskCount = tasks.filter(task => !['succeeded', 'stopped', 'obsolete'].includes(String(task.status ?? ''))).length
    const instances = this.roles.allInstances()
    const coordinatorInstance = raw.coordinatorInstanceId
      ? instances.find(instance => instance.id === raw.coordinatorInstanceId) ?? null : null
    let coordinatorDetail = raw.coordinator ?? null
    if (!coordinatorDetail && raw.coordinatorInstanceId) {
      try { coordinatorDetail = this.roles.instanceDetail(raw.coordinatorInstanceId, this.roleRuntime()) } catch { coordinatorDetail = null }
    }
    const coordinator = raw.coordinatorInstanceId
      ? {
          instanceId: raw.coordinatorInstanceId,
          roleId: coordinatorInstance?.roleId ?? null,
          name: coordinatorInstance?.name ?? raw.coordinatorInstanceId,
          status: coordinatorInstance?.status ?? 'missing',
        }
      : null
    const coordinatorRuns = (Array.isArray(coordinatorDetail?.runs) ? coordinatorDetail.runs : []).slice(-5).map(run => ({
      id: run?.id ?? null,
      status: run?.status ?? null,
      action: run?.action ?? null,
      startedAt: run?.startedAt ?? null,
      finishedAt: run?.finishedAt ?? null,
      ...(run?.usage && typeof run.usage === 'object' ? { usage: run.usage } : {}),
      ...(run?.summary ? { summary: String(run.summary).slice(0, 300) } : {}),
    }))
    const latestCoordinatorRun = coordinatorRuns.slice(-1)[0] ?? null
    const budgetRaw = raw.budget && typeof raw.budget === 'object' ? raw.budget : {}
    const budget = {
      holds: (budgetRaw.reservations ?? []).filter(entry => entry.state === 'reserved' || entry.state === 'unknown').map(({ id, state }) => ({ id, state })),
      usedTokens: Math.max(0, Number(budgetRaw.usedTokens) || 0),
      usedRuns: Math.max(0, Number(budgetRaw.usedRuns) || 0),
      maxRuns: Number.isFinite(budgetRaw.maxRuns) && budgetRaw.maxRuns >= 0 ? Number(budgetRaw.maxRuns) : null,
    }
    const instanceMap = new Map(instances.map(instance => [instance.id, instance]))
    const taskSummaries = tasks.map(task => {
      const instance = task.instanceId ? instanceMap.get(task.instanceId) : null
      const ticket = task.ticketId ? this.state?.tickets?.[task.ticketId] : null
      return {
        id: task.id ?? null,
        title: task.title ?? task.id ?? '',
        status: task.status ?? null,
        roleId: task.roleId ?? null,
        roleName: task.roleName ?? task.roleId ?? null,
        nodeId: task.nodeId ?? null,
        instanceId: task.instanceId ?? null,
        instanceName: task.instanceName ?? instance?.name ?? null,
        instanceStatus: task.instanceStatus ?? instance?.status ?? null,
        ticketId: task.ticketId ?? null,
        ticketStatus: ticket?.status ?? null,
      }
    })
    const recentEvents = (Array.isArray(raw.events) ? raw.events : []).slice(-5).map(event => ({
      id: event?.id ?? null,
      kind: event?.kind ?? null,
      status: event?.status ?? null,
      at: event?.updatedAt ?? event?.createdAt ?? event?.at ?? null,
      occurrences: Math.max(1, Number(event?.occurrences) || 1),
      ...(event?.mergeKey ? { mergeKey: event.mergeKey } : {}),
    }))
    const recentConclusions = (Array.isArray(raw.conclusions) ? raw.conclusions : []).slice(-3).map(conclusion => ({
      id: conclusion?.id ?? null,
      status: conclusion?.status ?? null,
      summary: conclusion?.summary ?? '',
      at: conclusion?.decidedAt ?? conclusion?.submittedAt ?? conclusion?.at ?? null,
    }))
    const events = Array.isArray(raw.events) ? raw.events : []
    const latestEventRaw = events.slice(-1)[0] ?? null
    const latestEvent = latestEventRaw
      ? { id: latestEventRaw.id ?? null, kind: latestEventRaw.kind ?? null,
          at: latestEventRaw.at ?? latestEventRaw.createdAt ?? latestEventRaw.updatedAt ?? null }
      : null
    const conclusions = Array.isArray(raw.conclusions) ? raw.conclusions : []
    const latestConclusionRaw = conclusions.slice(-1)[0] ?? null
    const latestConclusion = latestConclusionRaw
      ? { id: latestConclusionRaw.id ?? null, status: latestConclusionRaw.status ?? null,
          at: latestConclusionRaw.at ?? latestConclusionRaw.createdAt ?? latestConclusionRaw.updatedAt
            ?? latestConclusionRaw.submittedAt ?? latestConclusionRaw.decidedAt ?? null }
      : null
    const policyRaw = raw.policy ?? {}
    const observationRaw = raw.observation && typeof raw.observation === 'object' ? raw.observation : null
    const observation = observationRaw ? observationView(observationRaw, {
      threshold: this._observationThresholdFor(raw),
      now: this.coordination.now(),
    }) : null
    return {
      id: raw.id,
      status: raw.status,
      coordinator,
      policy: {
        autoStart: policyRaw.autoStart === true,
        autoRun: policyRaw.autoRun === true,
        autoDispatch: policyRaw.autoDispatch === true,
        autoAcceptConclusion: policyRaw.autoAcceptConclusion === true,
        autoWake: policyRaw.autoWake === true,
        autoAdopt: Array.isArray(policyRaw.autoAdopt) ? policyRaw.autoAdopt.slice() : [],
      },
      taskCount: tasks.length,
      openTaskCount,
      instanceCount: instances.filter(instance => instance.scope?.collaborationId === raw.id).length,
      latestEvent,
      latestConclusion,
      budget,
      coordinatorRun: latestCoordinatorRun,
      coordinatorRuns,
      tasks: taskSummaries,
      recentEvents,
      recentConclusions,
      ...(observation ? { observation: {
        goalId: observation.goalId, changeClass: observation.changeClass,
        count: observation.count, threshold: observation.threshold, status: observation.status,
        prompt: observation.prompt ? { id: observation.prompt.id, planId: observation.prompt.planId, status: observation.prompt.status } : null,
      } } : {}),
    }
  }

  goalCollaborations() {
    const out = {}
    try {
      for (const raw of this.coordination.listViews()) {
        if (!raw?.goalId) continue
        const current = out[raw.goalId]
        const active = ['preparing', 'active', 'paused'].includes(raw.status)
        const currentActive = current ? ['preparing', 'active', 'paused'].includes(current.status) : false
        // listViews 按 updatedAt 倒序；同一目标既有活跃协同又有已关闭历史时优先展示活跃协同。
        if (!current || (active && !currentActive)) out[raw.goalId] = this._goalCollaborationSummary(raw)
      }
    } catch (error) {
      this.log(`goal collaborations summary failed: ${this.errorText(error)}`)
    }
    return out
  }

  _reusableCoordinatorInstance(goalId, collaborationId, roleId) {
    const instances = this.roles.allInstances()
    const activeCollaborations = this.coordination.collaborations()
      .filter(collab => ['preparing', 'active', 'paused'].includes(collab.status))
    const inUse = new Set(activeCollaborations.map(collab => collab.coordinatorInstanceId).filter(Boolean))
    return instances.find(instance => {
      if (inUse.has(instance.id)) return false
      if (instance.status === 'exited' || instance.status === 'needs-reassignment') return false
      if (instance.roleId !== roleId) return false
      if (instance.scope?.goalId && instance.scope.goalId !== goalId) return false
      // 跨协同复用：旧协同（如已关闭的 C-000001）绑定的协调者可以复用给同一目标的新协同，
      // 复用后由绑定步骤把 scope.collaborationId 重绑到新协同；只有归属其他目标的协同才排除。
      if (instance.scope?.collaborationId && collaborationId && instance.scope.collaborationId !== collaborationId) {
        const scopeCollab = this.coordination.collaborations().find(item => item.id === instance.scope.collaborationId)
        if (scopeCollab && scopeCollab.goalId !== goalId) return false
      }
      try {
        const role = this.roles.roleDetail(instance.roleId)
        return role.status === 'active' && role.workType === 'coordination'
      } catch { return false }
    }) ?? null
  }

  /**
   * 目标开启/推进时自动创建或复用协同与协调者（仅仓库显式启用 workflow.coordination.enabled 时生效）。
   * 幂等：同一目标只保留一个活跃协同；已有更严策略不被放宽；失败只记录诊断，不破坏目标台账。
   */
  async ensureGoalCollaboration(goal, config = this.readConfig().config, { source = 'manual', peer = null } = {}) {
    if (!goal?.id || goal.acceptanceOnly) return null
    const repo = configRepos(config ?? {}).find(item => item.id === goal.repo)
    const coordinationConfig = repo?.workflow?.coordination
    if (coordinationConfig?.enabled !== true || repo.workflow?.execution?.assistance) return null
    const actor = this._actorForPeer(peer)
    const effective = effectiveCoordinationPolicy(goal.autonomy, coordinationConfig)
    const bindScope = async (instanceId, collaborationId) => {
      const instance = this.roles.allInstances().find(item => item.id === instanceId)
      if (!instance) return false
      if (instance.scope?.goalId !== goal.id || instance.scope?.collaborationId !== collaborationId) {
        await this.roles.instanceAction(instanceId, 'scope.bind', { goalId: goal.id, collaborationId }, { actor })
      }
      return true
    }
    try {
      let active = this.coordination.activeForGoal(goal.id)
      if (!active) {
        const coordinatorRoleId = 'role-builtin-coordinator'
        const reusable = this._reusableCoordinatorInstance(goal.id, null, coordinatorRoleId)
        try {
          await this.createCollaboration({
            goalId: goal.id,
            title: goal.objective ?? goal.id,
            objective: goal.objective ?? '',
            policy: effective,
            coordinatorRoleId,
            ...(reusable ? { coordinatorInstanceId: reusable.id } : {}),
          }, { peer })
        } catch (error) {
          if (error?.i18n?.code === 'coordination.goal-busy') {
            active = this.coordination.activeForGoal(goal.id)
          } else {
            this.log(`goal ${goal.id}: collaboration attach failed (${source}): ${this.errorText(error)}`)
            return null
          }
        }
        active = active ?? this.coordination.activeForGoal(goal.id)
        if (!active) return null
      }
      // 目标自动接入的协同从 preparing 进入 active：目标已经开启/推进，协同处于可协调状态；
      // 计划是否已提出由 currentPlan 决定，不靠 preparing 卡住目标。
      if (active.status === 'preparing') {
        try {
          await this.coordination.setStatus(active.id, { status: 'active', note: '目标接入协同', actor })
          active = this.coordination.collaborationView(active.id)
        } catch (error) {
          this.log(`goal ${goal.id}: collaboration activate failed: ${this.errorText(error)}`)
        }
      }
      // 收紧策略（已有更严策略保留，不放宽）
      const currentPolicy = active.policy ?? {}
      const tightened = {
        autoStart: currentPolicy.autoStart === true && effective.autoStart === true,
        autoRun: currentPolicy.autoRun === true && effective.autoRun === true,
        autoDispatch: currentPolicy.autoDispatch === true && effective.autoDispatch === true,
        autoAcceptConclusion: currentPolicy.autoAcceptConclusion === true && effective.autoAcceptConclusion === true,
        autoWake: currentPolicy.autoWake === true && effective.autoWake === true,
        autoAdopt: (Array.isArray(currentPolicy.autoAdopt) ? currentPolicy.autoAdopt : [])
          .filter(item => effective.autoAdopt.includes(item)),
      }
      const changed = ['autoStart', 'autoRun', 'autoDispatch', 'autoAcceptConclusion', 'autoWake'].some(key => currentPolicy[key] !== tightened[key])
        || JSON.stringify(currentPolicy.autoAdopt ?? []) !== JSON.stringify(tightened.autoAdopt)
      if (changed) {
        try { await this.coordination.setPolicy(active.id, { ...tightened, actor }) } catch (error) {
          this.log(`goal ${goal.id}: coordination policy tighten failed: ${this.errorText(error)}`)
        }
      }
      // 协调者绑定与复用
      const coordinatorId = active.coordinatorInstanceId
      let coordinatorInstance = coordinatorId ? this.roles.allInstances().find(item => item.id === coordinatorId) : null
      let coordinatorUsable = false
      if (coordinatorInstance && !['exited', 'needs-reassignment', 'missing'].includes(coordinatorInstance.status)) {
        try {
          const role = this.roles.roleDetail(coordinatorInstance.roleId)
          coordinatorUsable = role.status === 'active' && role.workType === 'coordination'
        } catch { coordinatorUsable = false }
      }
      if (coordinatorUsable) {
        if (coordinatorInstance.status === 'planned') {
          await this.roles.instanceAction(coordinatorId, 'activate', {}, { actor }).catch(() => {})
        }
        await bindScope(coordinatorId, active.id).catch(() => {})
      } else {
        const roleId = coordinatorInstance?.roleId && (() => {
          try { return this.roles.roleDetail(coordinatorInstance.roleId).workType === 'coordination' ? coordinatorInstance.roleId : 'role-builtin-coordinator' }
          catch { return 'role-builtin-coordinator' }
        })() || 'role-builtin-coordinator'
        const reusable = this._reusableCoordinatorInstance(goal.id, active.id, roleId)
        let instanceId = null
        if (reusable) {
          instanceId = reusable.id
          if (reusable.status === 'planned') await this.roles.instanceAction(instanceId, 'activate', {}, { actor }).catch(() => {})
        } else {
          const role = this._coordCheckCoordinatorRole(roleId)
          const instance = await this.roles.createInstance({
            roleId,
            roleVersion: role.currentVersion,
            goalId: goal.id,
            collaborationId: active.id,
            name: `${role.name}·${active.id}`,
          }, { actor })
          await this.roles.instanceAction(instance.id, 'activate', {}, { actor })
          instanceId = instance.id
        }
        await this.coordination.attachCoordinator(active.id, instanceId, { actor })
        await bindScope(instanceId, active.id).catch(() => {})
        if (currentPolicy.autoStart === true) {
          try {
            await this.coordination.recordEvent(active.id, {
              kind: 'coordinator.run.requested', payload: { reason: '协同自动启动' }, source: 'policy',
              mergeKey: `auto-start:${active.id}`,
            })
            await this.wakeCollaborationCoordinator(active.id, { reason: '协同自动启动', _noAutoRun: true })
            this.scheduleCoordinatorRun(active.id, '协同自动启动')
          } catch (error) { this.log(`collaboration auto-start failed ${active.id}: ${this.errorText(error)}`) }
        }
      }
      const raw = this.coordination.collaborationView(active.id)
      return this._goalCollaborationSummary(this._coordView(raw))
    } catch (error) {
      this.log(`goal ${goal.id}: collaboration attach failed (${source}): ${this.errorText(error)}`)
      return null
    }
  }

  _coordTaskKey(task, index) {
    return this._coordText(task?.key) || this._coordText(task?.id) || `t${index + 1}`
  }

  async proposeCollaborationPlan(collabId, payload = {}) {
    const actor = this.goalActor()
    const rawCollab = this.coordination.collaborationView(collabId)
    if (rawCollab.status === 'closed') throw coordinationError(409, '协同已关闭，不能提出计划', { code: 'coordination.closed' })
    if (rawCollab.coordinatorUnavailable) {
      throw coordinationError(409, '协调者当前不可用：需要协调判断的新安排先等待替换或恢复协调者', { code: 'coordination.coordinator-unavailable' })
    }
    const roleMap = this._coordRoleMap()
    const rawInstances = this.roles.allInstances()
    const instanceMap = new Map(rawInstances.map(instance => [instance.id, instance]))
    const newRoleInputs = Array.isArray(payload.newRoles) ? payload.newRoles : Array.isArray(payload.roles) ? payload.roles : []
    if(rawCollab.parent?.helpKey) {
      const prior=rawCollab.plans.find(p=>p.id===rawCollab.currentPlanId)
      try { payload={...payload,tasks:bindTeamTasks(prior,payload.tasks??[])} }
      catch(error){ throw coordinationError(409,this.errorText(error)) }
      const allowed=this._localTeamRoles(rawCollab)
      const tasks=Array.isArray(payload.tasks) ? payload.tasks : []
      if(tasks.length>rawCollab.budget?.maxTasks) throw coordinationError(409,'团队任务超出额度，须保留父任务恢复和最终汇总额度')
      const investigations=tasks.filter(t=>roleMap.get(t.roleId)?.workType==='investigation')
      if(!investigations.length || investigations.some(t=>!tasks.some(r=>roleMap.get(r.roleId)?.workType==='review'
          && Array.isArray(r.dependsOn) && r.dependsOn.includes(t.key))) ||
        newRoleInputs.length || !Array.isArray(payload.tasks) || payload.tasks.length<2
        || payload.tasks.some(t=>t.nodeId || t.taskRole || t.assigneeInstanceId || t.assigneeInstance || !allowed.includes(t.roleId)
          || !['investigation','review'].includes(roleMap.get(t.roleId)?.workType) || !t.requiredOutputs?.length))
        throw coordinationError(409,'局部协同只接受已授权的独立调查与复核分工，须声明证据产物')
    }
    const createdNewRoles = []
    const roleKeyMap = new Map()
    let planStored = false
    try {
      for (const entry of newRoleInputs) {
        if (!entry || typeof entry !== 'object') continue
        const key = this._coordText(entry.key) || `role${createdNewRoles.length + 1}`
        const content = entry.content && typeof entry.content === 'object' ? entry.content : entry
        let stored = null
        const generation = payload.provenance && typeof payload.provenance === 'object' ? payload.provenance : {}
        const usage = generation.usage && typeof generation.usage === 'object' ? generation.usage : null
        const provenance = {
          source: this._coordText(generation.source) || 'coordination',
          collaborationId: collabId,
          ...(this._coordText(generation.coordinatorInstanceId) || rawCollab.coordinatorInstanceId
            ? { coordinatorInstanceId: this._coordText(generation.coordinatorInstanceId) || rawCollab.coordinatorInstanceId } : {}),
          ...(this._coordText(generation.coordinatorRunId) ? { coordinatorRunId: this._coordText(generation.coordinatorRunId) } : {}),
          reason: this._coordText(entry.reason) || this._coordText(generation.reason) || '',
          usage,
        }
        try {
          const view = await this.roles.createRole({
            content, source: 'coordination', draft: true, note: entry.reason, reuseExisting: true,
            provenance, billing: { status: 'pending', usage },
          }, { actor })
          const roleView = this.roles.roleDetail(view.id)
          const reused = view.reused === true || roleView.status === 'active'
          if (roleView.status !== 'draft' && roleView.status !== 'active') {
            const code = roleView.status === 'disabled' ? 'roles.role-disabled' : roleView.status === 'removed' ? 'roles.role-removed' : 'roles.role-not-active'
            throw roleError(409, `岗位 ${view.id} 当前为 ${roleView.status}，不能随计划复用`, { code })
          }
          stored = { key, roleId: view.id, content: roleView.draft?.content ?? roleView.current?.content ?? content,
            reason: this._coordText(entry.reason), created: !reused, ...(reused ? { reused: true } : {}),
            provenance: roleView.provenance ?? provenance, billing: roleView.billing ?? { status: 'pending', usage: usage ?? { status: 'unknown' } } }
        } catch (error) {
          // 重复内容的建岗请求按复用处理：不叠加新岗位，也不消耗额度；仍在用/草案可复用，停用或移除则提示处理。
          if (error?.i18n?.code === 'roles.duplicate-role') {
            const existingId = this._coordText(error.i18n?.values?.id)
            let existing = null
            try { existing = existingId ? this.roles.roleDetail(existingId) : null } catch { existing = null }
            if (existing && (existing.status === 'active' || existing.status === 'draft')) {
              stored = { key, roleId: existing.id, content: existing.draft?.content ?? existing.current?.content ?? content,
                reason: this._coordText(entry.reason), created: false, reused: true,
                provenance: existing.provenance ?? provenance, billing: existing.billing ?? { status: 'pending', usage: usage ?? { status: 'unknown' } } }
            } else {
              throw error
            }
          } else {
            throw error
          }
        }
        createdNewRoles.push(stored)
        roleKeyMap.set(key, stored.roleId)
        const roleView = this.roles.roleDetail(stored.roleId)
        roleMap.set(stored.roleId, roleView)
      }
      const tasks = Array.isArray(payload.tasks) ? payload.tasks : []
      const normalizedTasks = tasks.map((rawTask, index) => {
        const item = rawTask && typeof rawTask === 'object' ? rawTask : {}
        const key = this._coordTaskKey(item, index)
        const title = this._coordText(item.title)
        if (!title) {
          throw coordinationError(400, `第 ${index + 1} 个任务缺少标题`, { code: 'coordination.task-title-required', values: { index: String(index + 1) } })
        }
        const roleKey = this._coordText(item.roleKey)
        let roleId = this._coordText(item.roleId) || (roleKey ? roleKeyMap.get(roleKey) ?? '' : '')
        let assigneeInstanceId = this._coordText(item.assigneeInstanceId)
        let instance = assigneeInstanceId ? instanceMap.get(assigneeInstanceId) : null
        if (!assigneeInstanceId && item.assigneeInstanceId) {
          throw roleError(404, `未知 Agent 实例：${String(item.assigneeInstanceId)}`, { code: 'roles.instance-unknown', values: { id: String(item.assigneeInstanceId) } })
        }
        if (assigneeInstanceId && !instance) {
          throw roleError(404, `未知 Agent 实例：${assigneeInstanceId}`, { code: 'roles.instance-unknown', values: { id: assigneeInstanceId } })
        }
        if (!roleId && instance) roleId = instance.roleId
        if (!roleId) {
          throw coordinationError(400, `任务 ${key} 未指定岗位或实例`, { code: 'coordination.task-assignee-required', values: { task: key } })
        }
        let role = roleMap.get(roleId)
        if (!role) {
          try {
            role = this.roles.roleDetail(roleId)
            roleMap.set(roleId, role)
          } catch {
            throw roleError(404, `未知岗位：${roleId}`, { code: 'roles.role-unknown', values: { id: roleId } })
          }
        }
        const isNewDraft = createdNewRoles.some(entry => entry.roleId === roleId)
        if (!isNewDraft && role.status !== 'active') {
          const code = role.status === 'disabled' ? 'roles.role-disabled' : role.status === 'removed' ? 'roles.role-removed' : 'roles.role-not-active'
          throw roleError(409, `岗位 ${roleId} 当前为 ${role.status}，不能进入计划`, { code })
        }
        const versionNumber = item.roleVersion === undefined || item.roleVersion === null || item.roleVersion === ''
          ? null : Number(item.roleVersion)
        if (versionNumber !== null) {
          const exists = role.versions?.some(version => Number(version.version) === versionNumber)
            || (isNewDraft && versionNumber === 1)
          if (!Number.isInteger(versionNumber) || !exists) {
            throw roleError(409, `岗位 ${roleId} 没有版本 v${String(item.roleVersion)}`, { code: 'roles.version-missing', values: { version: String(item.roleVersion) } })
          }
        }
        const kind = this._coordText(item.kind) || 'task'
        const workType = isNewDraft ? (role.draft?.content?.workType ?? role.workType) : role.workType
        if (workType === 'coordination' && kind !== 'coordination') {
          throw coordinationError(409, `协调岗位/协调者不能承接执行任务 ${key}（职责隔离）`,
            { code: 'roles.coordinator-not-executor', values: { task: key } })
        }
        if (instance) {
          if (instance.roleId !== roleId) {
            throw coordinationError(409, `实例 ${assigneeInstanceId} 采用岗位 ${instance.roleId}，与任务岗位 ${roleId} 不一致`,
              { code: 'coordination.assignee-role-mismatch', values: { instance: assigneeInstanceId, role: roleId } })
          }
          if (instance.scope?.goalId && instance.scope.goalId !== rawCollab.goalId) {
            throw coordinationError(409, `实例 ${assigneeInstanceId} 归属目标 ${instance.scope.goalId}，与协同目标 ${rawCollab.goalId} 不一致`,
              { code: 'coordination.assignee-scope-mismatch', values: { goal: rawCollab.goalId, scope: String(instance.scope.goalId) } })
          }
          if (['exited', 'needs-reassignment'].includes(instance.status)) {
            throw roleError(409, `实例 ${assigneeInstanceId} 状态 ${instance.status} 不能承接计划任务`, { code: 'roles.instance-state-invalid' })
          }
          if (assigneeInstanceId === rawCollab.coordinatorInstanceId && kind !== 'coordination') {
            throw coordinationError(409, `协调者实例 ${assigneeInstanceId} 不能承接执行任务 ${key}（职责隔离）`,
              { code: 'roles.coordinator-not-executor', values: { task: key } })
          }
        }
        if (this._coordText(item.id)) {
          const currentPlan = rawCollab.plans.find(plan => plan.id === rawCollab.currentPlanId) ?? null
          const previousTask = currentPlan?.tasks?.find(task => task.id === this._coordText(item.id))
          if (previousTask && previousTask.roleId !== roleId) {
            throw coordinationError(409, `既有任务 ${previousTask.id} 不能直接换岗：先停止或移除旧任务，再新建任务尝试`,
              { code: 'coordination.task-role-change', values: { task: previousTask.id } })
          }
          if (previousTask && assigneeInstanceId && previousTask.assigneeInstanceId
            && previousTask.assigneeInstanceId !== assigneeInstanceId) {
            throw coordinationError(409, `既有任务 ${previousTask.id} 不能直接改派实例：先停止或移除旧任务，再新建任务尝试`,
              { code: 'coordination.task-role-change', values: { task: previousTask.id } })
          }
        }
        const proposedInstance = item.proposedInstance && typeof item.proposedInstance === 'object' ? {
          ...(this._coordText(item.proposedInstance.name) ? { name: this._coordText(item.proposedInstance.name) } : {}),
          ...(this._coordText(item.proposedInstance.backend) ? { backend: this._coordText(item.proposedInstance.backend) } : {}),
          ...(this._coordText(item.proposedInstance.model) ? { model: this._coordText(item.proposedInstance.model) } : {}),
        } : undefined
        return {
          key,
          ...(this._coordText(item.id) ? { id: this._coordText(item.id) } : {}),
          title,
          description: this._coordText(item.description),
          roleId,
          ...(versionNumber !== null ? { roleVersion: versionNumber } : {}),
          ...(assigneeInstanceId ? { assigneeInstanceId } : {}),
          ...(proposedInstance && Object.keys(proposedInstance).length ? { proposedInstance } : {}),
          dependsOn: Array.isArray(item.dependsOn)
            ? item.dependsOn.map(dep => this._coordText(typeof dep === 'string' ? dep : dep?.key ?? dep?.id ?? '')).filter(Boolean)
            : [],
          required: item.required === true,
          requiredOutputs: Array.isArray(item.requiredOutputs)
            ? item.requiredOutputs.map(output => this._coordText(typeof output === 'string' ? output : output?.text ?? '')).filter(Boolean)
            : [],
          kind,
          ...(item.inputVersion !== undefined ? { inputVersion: this._coordText(String(item.inputVersion)) } : {}),
          ...(item.priority !== undefined ? { priority: Number(item.priority) || 0 } : {}),
          ...(this._coordText(item.nodeId) ? { nodeId: this._coordText(item.nodeId) } : {}),
          ...(this._coordText(item.taskRole) ? { taskRole: this._coordText(item.taskRole) } : {}),
        }
      })
      if (!normalizedTasks.length) throw coordinationError(400, '计划至少要有一个任务', { code: 'coordination.plan-empty' })
      const previousPlan = rawCollab.plans.find(plan => plan.id === rawCollab.currentPlanId) ?? null
      const changeClass = this._classifyCoordinationPlan(previousPlan, normalizedTasks, createdNewRoles, roleMap, Boolean(rawCollab.parent?.helpKey))
      const autoAdoptBefore = Array.isArray(rawCollab.policy?.autoAdopt) ? rawCollab.policy.autoAdopt : []
      const adoptByPolicyBefore = (changeClass === 'initial' && autoAdoptBefore.includes('initial'))
        || (changeClass === 'ordinary' && autoAdoptBefore.includes('ordinary'))
      const plan = await this.coordination.proposePlan(collabId, {
        title: payload.title, summary: payload.summary, rationale: payload.rationale,
        tasks: normalizedTasks,
        newRoles: createdNewRoles.map(entry => ({ key: entry.key, roleId: entry.roleId, content: entry.content, reason: entry.reason,
          ...(entry.reused ? { reused: true } : {}), ...(entry.provenance ? { provenance: entry.provenance } : {}),
          ...(entry.billing ? { billing: entry.billing } : {}) })),
        ...(this._coordText(payload.requestId) ? { requestId: this._coordText(payload.requestId) } : {}),
        changeClass,
      }, { actor, observationThreshold: this._observationThresholdFor({ ...rawCollab, goal: this._coordGoal(rawCollab.goalId) }),
        skipObservation: adoptByPolicyBefore })
      planStored = true
      for (const entry of createdNewRoles) {
        if (!entry.created) continue
        try { await this.roles.annotateRoleProvenance(entry.roleId, { planId: plan.id }, { actor }) } catch { /* provenance plan link is best effort */ }
      }
      let autoAdopted = false
      const policy = this.coordination.collaborationView(collabId).policy ?? {}
      const autoAdopt = Array.isArray(policy.autoAdopt) ? policy.autoAdopt : []
      const adoptByPolicy = plan.status === 'proposed'
        && ((plan.changeClass === 'initial' && autoAdopt.includes('initial'))
          || (plan.changeClass === 'ordinary' && autoAdopt.includes('ordinary')))
      if (adoptByPolicy) {
        const detail = await this._adoptPlanThroughDecision(collabId, plan.id, {
          auto: true, actor,
          note: plan.changeClass === 'initial' ? '按协同策略自动采用初始计划' : '按协同策略自动采用普通只读调整',
        })
        autoAdopted = true
        return { ...detail, proposedPlan: detail.plans.find(item => item.id === plan.id) ?? null, autoAdopted }
      }
      const detail = this.coordinationDetail(collabId)
      await this.notifyPlanProposed(collabId, plan)
      return { ...detail, proposedPlan: detail.plans.find(item => item.id === plan.id) ?? null, autoAdopted }
    } catch (error) {
      if (!planStored) {
        // If failure happened before proposePlan stored anything, clean up drafts created in this call.
        for (const entry of createdNewRoles) {
          if (!entry.created) continue
          try {
            await this.roles.discardRoleDraft(entry.roleId, { actor })
          } catch { /* ignore cleanup */ }
        }
      }
      throw error
    }
  }

  _classifyCoordinationPlan(previousPlan, normalizedTasks, newRoles, roleMap, localTeam=false) {
    if (!previousPlan) return 'initial'
    if (newRoles.length) return 'protected'
    const readOnly = workType => workType === 'investigation' || workType === 'review'
    const previousById = new Map((previousPlan.tasks ?? []).map(task => [task.id, task]))
    // Dependencies may name a task by its stable id or by the key used in this proposal; resolve both before comparing.
    const keyToId = new Map()
    for (const task of normalizedTasks) {
      if (task.key) keyToId.set(task.key, task.id && previousById.has(task.id) ? task.id : (task.id ?? task.key))
    }
    const resolveDependency = dep => keyToId.get(dep) ?? (previousById.has(dep) ? dep : null)
    const keptIds = new Set()
    for (const task of normalizedTasks) {
      if (task.id && previousById.has(task.id)) {
        keptIds.add(task.id)
        const old = previousById.get(task.id)
        const assigneeChanged = (task.assigneeInstanceId ?? null) !== (old.assigneeInstanceId ?? null)
          || task.roleId !== old.roleId
          || (task.roleVersion ?? null) !== (old.roleVersion ?? null)
        const contentChanged = task.title !== old.title || task.description !== old.description
        // Exit conditions, workflow bindings, mandatory flags and existing dependency edges stay human decisions even
        // when the task's role is read-only: a revision must not add them (or drop a recorded blocker) while looking
        // like an ordinary read-only adjustment. proposePlan merges old values forward, so only additions are new here.
        if ((task.required === true && old.required !== true)
          || (task.nodeId && task.nodeId !== (old.nodeId ?? ''))
          || (task.taskRole && task.taskRole !== (old.taskRole ?? ''))
          || (task.kind || 'task') !== (old.kind || 'task')
          || (task.requiredOutputs ?? []).some(output => !(old.requiredOutputs ?? []).includes(output))
          || (old.dependsOn ?? []).some(dep => !(task.dependsOn ?? []).map(resolveDependency).includes(dep))
          || (task.roleVersion ?? null) !== (old.roleVersion ?? null)) return 'protected'
        // Unchanged execution/implementation tasks are carried forward untouched; ordinary auto-adoption only
        // governs the changed or newly added tasks.
        if (!assigneeChanged && !contentChanged) continue
        // Editing an existing task's brief can widen its scope or smuggle protected work under a read-only role.
        if (contentChanged && !localTeam) return 'protected'
        if (localTeam && (assigneeChanged || task.proposedInstance || task.inputVersion !== (old.inputVersion || undefined)
          || (task.dependsOn??[]).length !== (old.dependsOn??[]).length)) return 'protected'
        const oldWork = roleMap.get(old.roleId)?.workType ?? 'other'
        const newWork = roleMap.get(task.roleId)?.workType ?? 'other'
        if (!readOnly(oldWork) || !readOnly(newWork)) return 'protected'
        if (!['planned', 'ready'].includes(old.status)) return 'protected'
      } else {
        const role = roleMap.get(task.roleId)
        if (!readOnly(role?.workType ?? 'other')) return 'protected'
        // A read-only role does not make mandatory work or a workflow-bound task an ordinary adjustment.
        if (task.required === true || task.nodeId || task.taskRole) return 'protected'
      }
    }
    for (const old of previousPlan.tasks ?? []) {
      if (!keptIds.has(old.id)) {
        const oldRole = roleMap.get(old.roleId)
        if (!readOnly(oldRole?.workType ?? 'other')) return 'protected'
        if (!['planned', 'ready'].includes(old.status)) return 'protected'
        if (old.required === true || old.nodeId || old.taskRole || (old.requiredOutputs ?? []).length) return 'protected'
      }
    }
    return 'ordinary'
  }

  /** @param {any} collabId @param {any} planId @param {any} [options] */
  async _adoptCoordinationPlanInternal(collabId, planId, options = {}) {
    const actor = options.actor ?? this.goalActor()
    const rawCollab = this.coordination.collaborationView(collabId)
    const plan = rawCollab.plans.find(item => item.id === planId)
    if (!plan) throw coordinationError(404, `未知计划：${planId}`, { code: 'coordination.plan-unknown', values: { id: String(planId ?? '') } })
    if (rawCollab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
    if (plan.status === 'adopted' && rawCollab.currentPlanId === plan.id) return this.coordinationDetail(collabId)
    if (plan.status !== 'proposed') {
      throw coordinationError(409, `计划当前为 ${plan.status}，不能采纳`, { code: 'coordination.plan-not-proposed', values: { status: plan.status } })
    }
    const previous = rawCollab.plans.find(item => item.id === rawCollab.currentPlanId) ?? null
    checkRequiredRevision(previous, plan)
    const handoff = options.handoffTask && typeof options.handoffTask === 'object' ? options.handoffTask : null
    // Precheck removed active tasks and new-role status before making any side effects or recording the journal.
    for (const oldTask of previous?.tasks ?? []) {
      if (plan.tasks.some(task => task.id === oldTask.id)) continue
      if (!oldTask.instanceTaskId || !oldTask.instanceId) continue
      if (handoff && handoff.instanceId === oldTask.instanceId && handoff.taskId === oldTask.instanceTaskId) continue
      const instance = this.roles.instanceDetail(oldTask.instanceId, this.roleRuntime())
      const runtimeTask = instance?.tasks?.find(task => task.id === oldTask.instanceTaskId)
      if (runtimeTask && ['active', 'waiting', 'ready'].includes(runtimeTask.status)) {
        throw coordinationError(409, `任务 ${oldTask.id} 仍处于 ${runtimeTask.status}，不能从新计划中移除；先收尾或停止`,
          { code: 'coordination.task-active-removal', values: { task: oldTask.id } })
      }
    }
    const draftRoles = []
    for (const entry of plan.newRoles ?? []) {
      if (!entry.roleId) continue
      let role
      try { role = this.roles.roleDetail(entry.roleId) } catch {
        throw roleError(404, `未知岗位：${entry.roleId}`, { code: 'roles.role-unknown', values: { id: entry.roleId } })
      }
      if (role.status === 'draft') {
        const content = role.draft?.content ?? entry.content
        if (!content) throw roleError(400, `新岗位 ${entry.roleId} 缺少定义`, { code: 'roles.name-required' })
        draftRoles.push({ entry, content })
      } else if (role.status !== 'active') {
        const code = role.status === 'disabled' ? 'roles.role-disabled' : role.status === 'removed' ? 'roles.role-removed' : 'roles.role-not-active'
        throw roleError(409, `新岗位 ${entry.roleId} 当前为 ${role.status}，不能随计划采纳`, { code })
      }
    }
    // Persist an adoption journal before any cross-store side effect; recovery retries idempotently after a crash.
    await this.coordination.beginAdoption(collabId, planId, { actor, auto: options.auto === true })
    // Publish role drafts that this plan introduces; publishing is idempotent (already active means done).
    for (const { entry, content } of draftRoles) {
      const role = this.roles.roleDetail(entry.roleId)
      if (role.status === 'draft') {
        await this.roles.publishRoleVersion(entry.roleId, { content, expectedVersion: 0, note: entry.reason || '随协同计划采纳发布' }, { actor })
      } else if (role.status !== 'active') {
        const code = role.status === 'disabled' ? 'roles.role-disabled' : role.status === 'removed' ? 'roles.role-removed' : 'roles.role-not-active'
        throw roleError(409, `新岗位 ${entry.roleId} 当前为 ${role.status}，不能随计划采纳`, { code })
      }
    }
    for (const entry of plan.newRoles ?? []) {
      if (!entry.roleId) continue
      await this.roles.confirmRoleBilling(entry.roleId, { collaborationId: rawCollab.id, planId: plan.id }, { actor })
    }
    const mappings = {}
    for (const task of plan.tasks) {
      if (task.instanceTaskId) continue
      const preserved = task.id && previous ? (previous.tasks ?? []).find(old => old.id === task.id) : null
      if (preserved?.instanceTaskId) {
        if (preserved.instanceId) mappings[task.id] = {
          instanceId: preserved.instanceId, instanceTaskId: preserved.instanceTaskId,
          instanceName: preserved.instanceName, status: preserved.status,
          ...(preserved.ticketId ? { ticketId: preserved.ticketId } : {}),
        }
        continue
      }
      const role = this.roles.roleDetail(task.roleId)
      if (role.status !== 'active') {
        const code = role.status === 'disabled' ? 'roles.role-disabled' : role.status === 'removed' ? 'roles.role-removed' : 'roles.role-not-active'
        throw roleError(409, `岗位 ${task.roleId} 当前为 ${role.status}，不能创建计划实例`, { code })
      }
      let instanceId = task.assigneeInstanceId ?? null
      if (instanceId) {
        const rawInstance = this.roles.allInstances().find(item => item.id === instanceId)
        if (!rawInstance) throw roleError(404, `未知 Agent 实例：${instanceId}`, { code: 'roles.instance-unknown', values: { id: instanceId } })
        if (rawInstance.roleId !== task.roleId) {
          throw coordinationError(409, `实例 ${instanceId} 的岗位与任务岗位 ${task.roleId} 不一致`, { code: 'coordination.assignee-role-mismatch', values: { instance: instanceId, role: task.roleId } })
        }
        if (rawInstance.scope?.goalId && rawInstance.scope.goalId !== rawCollab.goalId) {
          throw coordinationError(409, `实例 ${instanceId} 归属目标 ${rawInstance.scope.goalId}，与协同目标 ${rawCollab.goalId} 不一致`, { code: 'coordination.assignee-scope-mismatch', values: { goal: rawCollab.goalId, scope: String(rawInstance.scope.goalId) } })
        }
        if (['exited', 'needs-reassignment'].includes(rawInstance.status)) {
          throw roleError(409, `实例 ${instanceId} 状态 ${rawInstance.status} 不能承接计划任务`, { code: 'roles.instance-state-invalid' })
        }
      } else {
        const versionNumber = task.roleVersion ?? role.currentVersion
        const requested = task.proposedInstance ?? {}
        const teamRepo = rawCollab.parent?.helpKey
          ? configRepos(this.readConfig().config).find(r=>r.id===this._coordGoal(rawCollab.goalId)?.repo) : null
        const profile = teamRepo && executionFor(teamRepo,{kind:'bot',taskRole:'specialist'})
        const proposed = profile ? {name:requested.name,backend:profile.backend,model:profile.model} : requested
        const name = proposed.name || `${role.name}·${task.title}`.slice(0, 60)
        const created = await this.roles.createInstance({
          roleId: task.roleId,
          roleVersion: versionNumber,
          goalId: rawCollab.goalId,
          collaborationId: rawCollab.id,
          name,
          idempotencyKey: `coord:${rawCollab.id}:${plan.id}:${task.id}:instance`,
          ...(proposed.backend ? { backend: proposed.backend } : {}),
          ...(proposed.model ? { model: proposed.model } : {}),
        }, { actor })
        await this.roles.instanceAction(created.id, 'activate', {}, { actor })
        instanceId = created.id
      }
      const taskKey = `coord:${rawCollab.id}:${plan.id}:${task.id}:task`
      const updated = await this.roles.instanceAction(instanceId, 'task.add', {
        title: task.title,
        status: task.dependsOn?.length ? 'waiting' : 'ready',
        idempotencyKey: taskKey,
      }, { actor })
      const added = updated.tasks.find(item => item.idempotencyKey === taskKey) ?? updated.tasks[updated.tasks.length - 1]
      mappings[task.id] = { instanceId, instanceTaskId: added.id, instanceName: updated.name, status: added.status }
    }
    for (const oldTask of previous?.tasks ?? []) {
      if (plan.tasks.some(task => task.id === oldTask.id)) continue
      if (!oldTask.instanceTaskId || !oldTask.instanceId) continue
      const instance = this.roles.instanceDetail(oldTask.instanceId, this.roleRuntime())
      const runtimeTask = instance?.tasks?.find(task => task.id === oldTask.instanceTaskId)
      if (runtimeTask?.status === 'obsolete') continue
      await this.roles.instanceAction(oldTask.instanceId, 'task.update', {
        taskId: oldTask.instanceTaskId, status: 'obsolete',
      }, { actor }).catch(() => {})
    }
    await this.coordination.adoptPlan(collabId, planId, {
      mappings,
      auto: options.auto === true,
      actor,
      note: options.note ?? '',
      requestId: options.requestId || `${options.auto === true ? 'auto-adopt' : 'panel-adopt'}:${collabId}:${planId}`,
      source: options.source || (options.auto === true ? 'auto-policy' : 'panel'),
      messageKey: options.messageKey, messageId: options.messageId,
      channelId: options.channelId, channelType: options.channelType,
      revision: options.revision, replyCode: options.replyCode,
      target: options.target ?? options.expectedTarget,
    })
    let detail = this.coordinationDetail(collabId)
    if (detail.policy?.autoDispatch === true) {
      await this.autoDispatchCollaborationTasks(collabId).catch(error =>
        this.log(`collaboration auto-dispatch failed ${collabId}: ${this.errorText(error)}`))
      detail = this.coordinationDetail(collabId)
    }
    return detail
  }

  async recoverCoordinatorAdoptions() {
    if (!this.coordination?.loaded) return
    for (const collab of this.coordination.collaborations()) {
      if (!collab?.adoption?.planId) continue
      const rawCollab = this.coordination.collaborationView(collab.id)
      const plan = rawCollab.plans.find(item => item.id === collab.adoption.planId)
      if (!plan || plan.status !== 'proposed') {
        await this.coordination.clearAdoption(collab.id, { reason: '计划已不在待采纳状态', actor: this.goalActor() }).catch(() => {})
        continue
      }
      try {
        await this._adoptPlanThroughDecision(collab.id, plan.id, {
          auto: collab.adoption.auto === true,
          actor: this.goalActor(),
          note: '自动恢复未完成的计划采纳',
        })
        this.log(`coordination adoption recovered: ${collab.id}/${plan.id}`)
      } catch (error) {
        this.log(`coordination adoption recovery failed: ${collab.id}/${plan.id}: ${this.errorText(error)}`)
      }
    }
  }

/** @param {any} outcome */
  _planError(outcome) {
    const error = coordinationError(outcome.status ?? 409, outcome.message ?? '计划决定未生效',
      { code: outcome.code ?? 'coordination.plan-not-proposed', ...(outcome.values ? { values: outcome.values } : {}) })
    if (outcome.decision) error.planDecision = this.coordination._publicPlanDecision(outcome.decision)
    if (outcome.plan) error.plan = { id: outcome.plan.id, status: outcome.plan.status, revision: outcome.plan.revision }
    error._planAudited = true
    return error
  }

  /** @param {any} collabId @param {any} run */
  async _withPlanLock(collabId, run) {
    if (!this._planDecisionLocks) this._planDecisionLocks = new Map()
    const previous = this._planDecisionLocks.get(collabId) ?? Promise.resolve()
    /** @type {() => void} */
    let release = () => {}
    const gate = new Promise(resolve => { release = () => resolve(undefined) })
    const tail = previous.then(() => gate)
    this._planDecisionLocks.set(collabId, tail)
    await previous
    try { return await run() } finally {
      release()
      if (this._planDecisionLocks.get(collabId) === tail) this._planDecisionLocks.delete(collabId)
    }
  }

  /**
   * 面板与群回复共用的计划决定入口：同一协同的 preflight→决定/采纳副作用在同一把锁内串行，
   * 持久化台账的原子写仍是唯一的权威边界（多进程场景需文件锁，见文档）。
   * @param {any} collabId @param {string} action @param {any} [request]
   */
  async _submitPlanDecision(collabId, action, request = {}) {
    const requestId = String(request?.requestId ?? '').trim()
    let raw
    try { raw = this.coordination.collaborationView(collabId) } catch { raw = null }
    const payload = {
      ...request,
      action,
      reason: request.reason ?? '',
      note: request.note ?? '',
      auto: request.auto === true,
    }
    try {
      const result = await guardDecision({
        stateDir: this.stateDir, goalId: raw?.goalId ?? '', action: `plan.${action}`, requestKey: requestId,
        payload, archive: this.coordination.staleArchive, scope: 'coordination',
        source: payload.source ?? 'panel', messageId: payload.messageId,
        conflictCode: 'coordination.request-conflict',
        trustedIdentityFields: ['actor', 'source', 'messageId', 'messageKey', 'channelId', 'channelType', 'actorId'],
        apply: () => this._submitPlanDecisionBody(collabId, action, payload),
        replay: existing => this._submitPlanDecisionBody(collabId, action, existing?.request ?? payload),
        reconcile: existing => this.coordination._reconcilePlanDecision(collabId, existing, payload),
      })
      const resolved = result?.replayed && result?.detail === undefined
        ? { ...result, detail: this.coordinationDetail(collabId) }
        : result
      if (resolved?.replayed) {
        await this.coordination.auditPlanReply({
          collaborationId: collabId, planId: payload.planId, revision: payload.revision ?? null,
          action, actor: payload.actor ?? null, source: payload.source ?? 'panel',
          requestId, messageKey: payload.messageKey ?? null,
          channelId: payload.channelId ?? null, messageId: payload.messageId ?? null,
          outcome: 'replayed', reasonCode: 'replayed', decisionId: resolved.decision?.id ?? null,
        }).catch(() => {})
      }
      return resolved
    } catch (error) {
      const code = error?.i18n?.code
      if (code === 'coordination.request-conflict' || code === 'decision.cross-goal' || code === 'decision.goal-mismatch') {
        await this.coordination.auditPlanReply({
          collaborationId: collabId, planId: payload.planId, revision: payload.revision ?? null,
          action, actor: payload.actor ?? null, source: payload.source ?? 'panel',
          requestId, messageKey: payload.messageKey ?? null,
          channelId: payload.channelId ?? null, messageId: payload.messageId ?? null,
          outcome: 'conflict', reasonCode: code, decisionId: null,
        }).catch(() => {})
      }
      throw error
    }
  }

  /** @param {any} collabId @param {any} action @param {any} [request] */
  async _submitPlanDecisionBody(collabId, action, request = {}) {
    return this._withPlanLock(collabId, async () => {
      const payload = { ...request, action }
      const pre = await this.coordination.preflightPlanDecision(collabId, payload)
      if (!pre.ok) {
        await this.coordination.auditPlanReply({
          collaborationId: collabId, planId: payload.planId, revision: payload.revision ?? null,
          action, actor: payload.actor ?? null, source: payload.source ?? 'panel',
          requestId: payload.requestId, messageKey: payload.messageKey ?? null,
          channelId: payload.channelId ?? null, messageId: payload.messageId ?? null,
          target: payload.target ?? payload.expectedTarget ?? null,
          outcome: pre.outcome, reasonCode: pre.reasonCode ?? pre.code ?? null,
          decisionId: pre.decision?.id ?? null,
        })
        const error = this._planError(pre)
        error.decisionNotApplied = true
        throw error
      }
      if (pre.outcome === 'replayed') {
        await this.coordination.auditPlanReply({
          collaborationId: collabId, planId: payload.planId, revision: payload.revision ?? null,
          action, actor: payload.actor ?? null, source: payload.source ?? 'panel',
          requestId: payload.requestId, messageKey: payload.messageKey ?? null,
          channelId: payload.channelId ?? null, messageId: payload.messageId ?? null,
          outcome: 'replayed', reasonCode: 'replayed', decisionId: pre.decision?.id ?? null,
        })
        return {
          outcome: 'replayed', decision: this.coordination._publicPlanDecision(pre.decision),
          receipt: pre.receipt, detail: this.coordinationDetail(collabId),
        }
      }
      if (action === 'adopt') {
        const detail = await this._adoptCoordinationPlanInternal(collabId, payload.planId, {
          actor: payload.actor ?? this.goalActor(), auto: payload.auto === true, note: payload.note ?? '',
          requestId: payload.requestId, source: payload.source ?? 'panel',
          messageKey: payload.messageKey, messageId: payload.messageId,
          channelId: payload.channelId, channelType: payload.channelType,
      revision: payload.revision, replyCode: payload.replyCode,
      target: payload.target ?? payload.expectedTarget,
      handoffTask: payload.handoffTask ?? null,
    })
        const raw = this.coordination.collaborationView(collabId)
        const decision = [...(raw.planDecisions ?? [])].reverse().find(item => item.requestId === payload.requestId) ?? null
        const receipt = decision ? (raw.planReceipts ?? []).find(item => item.id === decision.receiptId) ?? null : null
        return {
          outcome: 'applied', decision: decision ? this.coordination._publicPlanDecision(decision) : null,
          receipt, detail,
        }
      }
      const applied = await this.coordination.decidePlan(collabId, payload)
      if (!applied.ok) {
        const error = this._planError(applied)
        error.decisionNotApplied = true
        throw error
      }
      return {
        outcome: applied.outcome, decision: this.coordination._publicPlanDecision(applied.decision),
        receipt: applied.receipt, detail: this.coordinationDetail(collabId),
      }
    })
  }

  /** All adopt entry points (group/panel/auto-policy/wait/outbox/recovery) share the same lock + preflight. */
  async _adoptPlanThroughDecision(collabId, planId, options = {}) {
    const auto = options.auto === true
    const raw = this.coordination.collaborationView(collabId)
    const plan = (raw?.plans ?? []).find(item => String(item.id) === String(planId))
    const result = await this._submitPlanDecision(collabId, 'adopt', {
      planId,
      requestId: options.requestId || `${auto ? 'auto-adopt' : 'panel-adopt'}:${collabId}:${planId}`,
      actor: options.actor ?? this.goalActor(),
      source: options.source || (auto ? 'auto-policy' : 'panel'),
      note: options.note ?? '',
      auto,
      messageKey: options.messageKey, messageId: options.messageId,
      channelId: options.channelId, channelType: options.channelType,
      revision: options.revision ?? plan?.revision ?? null,
      replyCode: options.replyCode || (plan ? planReplyCodeOf(plan) : ''),
      target: options.target ?? options.expectedTarget,
      handoffTask: options.handoffTask ?? null,
    })
    return result.detail
  }

  /** Send the pending-plan command notice to the bound group; failures never block or roll back the proposal. */
  async notifyPlanProposed(collabId, plan) {
    if (!plan || plan.status !== 'proposed') return null
    const client = this.client
    if (typeof client?.sendText !== 'function') return null
    const raw = this.coordination.collaborationView(collabId)
    const goal = this._coordGoal(raw.goalId)
    if (!goal?.chatId) return null
    const config = this.safeConfig().config
    try {
      return await this.sendGuardedNotice({
        client, goal, goalId: goal.id, repoId: goal.repo,
        channelId: goal.chatId, channelType: config?.octo?.channelType,
        text: `Superagent: ${renderPlanNotice({ plan })}`, kind: 'plan-proposed',
      })
    } catch (error) {
      this.log(`plan notice failed ${collabId}/${plan.id}: ${this.errorText(error)}`)
      return null
    }
  }

  async adoptCollaborationPlan(collabId, planId, payload = {}, { peer = null } = {}) {
    const actor = this._actorForPeer(peer)
    const result = await this._submitPlanDecision(collabId, 'adopt', {
      planId, requestId: typeof payload.requestId === 'string' ? payload.requestId.trim() : '',
      actor, source: 'panel', note: payload.note ?? '',
      revision: payload.revision ?? null, replyCode: payload.replyCode ?? '',
      target: payload.target ?? payload.expectedTarget,
    })
    return { ...result.detail, planDecisionOutcome: result.outcome, planDecision: result.decision }
  }

  async reviseCollaborationPlan(collabId, planId, payload = {}, { peer = null } = {}) {
    const actor = this._actorForPeer(peer)
    const result = await this._submitPlanDecision(collabId, 'revise', {
      planId, requestId: typeof payload.requestId === 'string' ? payload.requestId.trim() : '',
      actor, source: 'panel', reason: payload.reason ?? '',
      revision: payload.revision ?? null, replyCode: payload.replyCode ?? '',
      target: payload.target ?? payload.expectedTarget,
    })
    return { ...result.detail, planDecisionOutcome: result.outcome, planDecision: result.decision }
  }

  _waitCycleBlocked(rawCollab, taskId = null) {
    const cycles = rawCollab?.waitCycles ?? []
    if (!cycles.length) return null
    if (!taskId) return cycles
    const hit = cycles.filter(cycle => (cycle.tasks ?? []).includes(taskId)
      || (cycle.edges ?? []).some(edge => edge.taskId === taskId || edge.blockerTaskId === taskId))
    return hit.length ? hit : null
  }

  async resolveCollaborationWait(collabId, payload = {}, { peer = null } = {}) {
    const raw = this.coordination.collaborationView(collabId)
    if (raw.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
    const validateReassign = async (targetId, { collab, task, collabId: cid }) => {
      const target = this.roles.allInstances().find(item => item.id === targetId)
      if (!target) throw roleError(404, `未知 Agent 实例：${targetId}`, { code: 'roles.instance-unknown', values: { id: targetId } })
      const targetDetail = this.roles.instanceDetail(targetId, this.roleRuntime())
      if (!targetDetail || targetDetail.status !== 'idle' || targetDetail.roleStatus !== 'active') {
        throw coordinationError(409, '改派目标必须为启用且空闲的实例', { code: 'coordination.wait.target-busy' })
      }
      if ((targetDetail.tasks ?? []).some(item => ['active', 'waiting', 'ready'].includes(item.status))) {
        throw coordinationError(409, '改派目标仍有未收尾任务', { code: 'coordination.wait.target-busy' })
      }
      if ((collab.budget?.reservations ?? []).some(entry => entry.instanceId === targetId && ['reserved', 'unknown'].includes(entry.state))) {
        throw coordinationError(409, '改派目标仍有在飞运行', { code: 'coordination.wait.target-busy' })
      }
      const targetGoal = target.scope?.goalId ?? target.goalId ?? null
      if (targetGoal && targetGoal !== collab.goalId) {
        throw coordinationError(409, '改派目标不属于同一目标', { code: 'coordination.wait.target-scope' })
      }
      const targetCollab = target.scope?.collaborationId ?? target.collaborationId ?? null
      if (targetCollab && targetCollab !== cid) {
        throw coordinationError(409, '改派目标属于其他协同', { code: 'coordination.wait.target-scope' })
      }
      let role = null
      try { role = target.roleId ? this.roles.roleDetail(target.roleId) : null } catch { role = null }
      if (!role || role.status !== 'active' || role.workType === 'coordination') {
        throw coordinationError(409, '改派目标岗位不可承接任务', { code: 'coordination.wait.target-role-invalid' })
      }
      if (target.roleId !== task.roleId) {
        throw coordinationError(409, '改派目标岗位与原任务岗位不一致，请走计划修订', {
          code: 'coordination.wait.target-role-mismatch', values: { role: task.roleId ?? '' },
        })
      }
    }
    // 决定与恢复执行在同一把协同锁内串行：并发解除复用同一决定，不重复执行副作用。
    const result = await withTaskLock(`wait-outbox:${collabId}`, async () => {
      const resolved = await this.coordination.resolveWait(collabId, payload, { peer, validateReassign })
      // 同 requestId 重放也要续跑未完成步骤：failed/pending 重试，done 幂等跳过，unknown 作为屏障等待核对。
      await this._runWaitOutboxLocked(resolved.decision)
      return resolved
    })
    const detail = this.coordinationDetail(collabId)
    return { ...detail, waitDecision: result.decision, waitReplay: result.replay === true, resolvedCycle: result.cycle ?? null }
  }

  async _runWaitOutbox(decision) {
    if (!decision?.id) return
    await withTaskLock(`wait-outbox:${decision.collaborationId}`, () => this._runWaitOutboxLocked(decision))
  }

  async _runWaitOutboxLocked(decision) {
    if (!decision?.id) return
    // 顺序执行：任一步骤未知/失败即停，后续步骤保持 pending，待核对或重启续跑。
    for (const listed of await this.coordination.waitOutboxForDecision(decision.id)) {
      const step = (await this.coordination.waitOutboxForDecision(decision.id)).find(item => item.key === listed.key)
      if (!step || step.status === 'done') continue
      // unknown 结果不盲重试，也不越过它推进后续步骤；待人工核对后再续跑。
      if (step.status === 'unknown') return
      const attempts = (Number(step.attempts) || 0) + 1
      try {
        const outcome = await this._executeWaitOutboxStep(step, decision)
        if (outcome?.unknown) {
          await this.coordination.updateWaitOutboxStep(step.key, {
            status: 'unknown', note: outcome.note ?? '结果未知：待人工核对', result: outcome.result ?? null, attempts,
          })
          return
        }
        await this.coordination.updateWaitOutboxStep(step.key, {
          status: 'done', note: outcome?.note ?? '', result: outcome?.result ?? null, attempts,
        })
      } catch (error) {
        if (error?.code === 'coordination.wait.task-inflight' && step.kind === 'terminate_task') {
          await this.coordination.updateWaitOutboxStep(step.key, {
            status: 'unknown', note: String(error?.message ?? error).slice(0, 500),
            result: { reason: 'inflight', code: error.code }, attempts,
          })
          return
        }
        await this.coordination.updateWaitOutboxStep(step.key, {
          status: 'failed', note: String(error?.message ?? error).slice(0, 500), attempts,
        }).catch(() => {})
        throw error
      }
    }
  }

  /** 等待解除 outbox 的 unknown 核对：核对运行已退出并记录操作者/理由后，继续推进该决定的剩余步骤。 */
  async reconcileCollaborationWait(collabId, payload = {}, { peer = null } = {}) {
    if (!peer?.id || peer.signal?.aborted) {
      throw coordinationError(403, '核对等待恢复需要已认证的操作者', { code: 'coordination.wait.forbidden' })
    }
    // 核对与恢复推进同样串行：并发核对只有一个能推进，其余看到无未知步骤 409。
    return withTaskLock(`wait-outbox:${collabId}`, async () => {
      const raw = this.coordination.collaborationView(collabId)
      if (goalAccessStatus(this.stateDir, peer, ['engine', 'goal', raw.goalId]) !== 0) {
        throw coordinationError(403, '没有该目标的核对授权', { code: 'coordination.wait.forbidden' })
      }
      const decisionId = String(payload?.decisionId ?? '').trim()
      const decision = (raw.waitDecisions ?? []).find(item => item.id === decisionId) ?? null
      if (!decision) {
        throw coordinationError(404, `未知等待解除决定：${decisionId}`, { code: 'coordination.wait.decision-unknown', values: { id: decisionId } })
      }
      const reason = String(payload?.reason ?? '').trim()
      if (!reason) throw coordinationError(400, '核对原因不能为空', { code: 'coordination.wait.reason-required' })
      const steps = await this.coordination.waitOutboxForDecision(decisionId)
      const unknownSteps = steps.filter(step => step.status === 'unknown')
      if (!unknownSteps.length) {
        throw coordinationError(409, '该决定没有待核对的未知步骤', { code: 'coordination.wait.nothing-to-reconcile', values: { id: decisionId } })
      }
      let reconciled = 0
      for (const step of unknownSteps) {
        if (step.kind !== 'terminate_task') {
          throw coordinationError(409, '该未知步骤不支持直接核对完成', { code: 'coordination.wait.reconcile-unsupported', values: { kind: step.kind } })
        }
        const ticketId = step.payload?.ticketId ?? null
        const ticket = ticketId ? this.state?.tickets?.[ticketId] ?? null : null
        const plan = raw.plans.find(item => item.id === raw.currentPlanId)
        const task = plan?.tasks?.find(item => item.id === step.payload?.taskId) ?? null
        if (ticket) {
          const terminal = ['stopped', 'dismissed', 'failed', 'deploy-failed', 'ci-failed', 'deployed', 'closed', 'done', 'accepted', 'merged'].includes(ticket.status)
            || (ticket.status === 'ready' && ticket.stop)
          if (!terminal) {
            throw coordinationError(409, `工单 ${ticketId} 仍在 ${ticket.status}，退出尚未确认，不能标记完成`, {
              code: 'coordination.wait.run-active', values: { ticket: ticketId },
            })
          }
        } else if (task?.status === 'active') {
          throw coordinationError(409, '任务仍在运行，退出尚未确认，不能标记完成', {
            code: 'coordination.wait.task-active', values: { task: step.payload?.taskId ?? '' },
          })
        }
        if (task?.instanceId) {
          await this.coordination.confirmWaitRunExit(collabId, task.instanceId, { actor: peer, reason })
        }
        await this.coordination.updateWaitOutboxStep(step.key, {
          status: 'pending', note: `已核对运行退出：${reason}`,
          reconcile: true, reconciledBy: peer.id, reconcileReason: reason,
          result: { reconciled: true, ticketId, ticketStatus: ticket?.status ?? null },
          attempts: (Number(step.attempts) || 0) + 1,
        }, { allowUnknown: true })
        reconciled += 1
      }
      await this._runWaitOutboxLocked(decision)
      const detail = this.coordinationDetail(collabId)
      return { ...detail, reconciledSteps: reconciled }
    })
  }

  async recoverWaitOutbox() {
    if (!this.coordination?.loaded || this.coordination.readProblem) return
    if (this._waitOutboxRecovering) return
    this._waitOutboxRecovering = true
    try {
      const pending = await this.coordination.pendingWaitOutbox()
      const collabIds = [...new Set(pending.map(step => step.collaborationId))]
      for (const collabId of collabIds) {
        await withTaskLock(`wait-outbox:${collabId}`, async () => {
          const raw = this.coordination.collaborationView(collabId)
          const decisions = new Map((raw.waitDecisions ?? []).map(item => [item.id, item]))
          for (const decisionId of new Set((await this.coordination.pendingWaitOutbox())
            .filter(step => step.collaborationId === collabId).map(step => step.decisionId))) {
            const decision = decisions.get(decisionId)
            if (!decision) {
              this.log(`wait outbox recovery skipped ${decisionId}: decision missing`)
              continue
            }
            try {
              await this._runWaitOutboxLocked(decision)
            } catch (error) {
              this.log(`wait outbox recovery skipped ${decisionId}: ${this.errorText(error)}`)
            }
          }
        })
      }
    } finally {
      this._waitOutboxRecovering = false
    }
  }

  async _executeWaitOutboxStep(step, decision = null) {
    const collabId = step.collaborationId
    const decisionId = decision?.id ?? step.decisionId ?? ''
    const actor = decision?.operator?.id
      ? { kind: decision.operator.kind || 'peer', id: decision.operator.id, ...(decision.operator.name ? { name: decision.operator.name } : {}) }
      : this.goalActor()
    const peer = decision?.operator?.id ? { id: decision.operator.id, kind: decision.operator.kind || 'peer' } : null
    const payload = step.payload ?? {}
    if (step.kind === 'notify_withdrawn') {
      let noticeMessageId = null
      if (payload.fromInstanceId && payload.toInstanceId) {
        const notice = await this.coordination.addMessage(collabId, {
          kind: 'note', fromInstanceId: payload.fromInstanceId, toInstanceId: payload.toInstanceId,
          body: `等待已取消：${payload.kind === 'conflict' ? '冲突请求' : '问题'}「${payload.messageBody ?? ''}」已由操作者撤回，无需继续回应。理由：${payload.reason ?? decision?.reason ?? ''}`.slice(0, 1000),
          ...(payload.taskId ? { taskId: payload.taskId } : {}),
          clientId: `wait:${decisionId}:withdrawn:${payload.messageId ?? 'none'}:notice`,
        }, { actor })
        noticeMessageId = notice?.id ?? null
      }
      if (payload.taskId) {
        const raw = this.coordination.collaborationView(collabId)
        const plan = raw.plans.find(item => item.id === raw.currentPlanId)
        const task = plan?.tasks?.find(item => item.id === payload.taskId)
        const byId = new Map((plan?.tasks ?? []).map(item => [item.id, item]))
        const depsOpen = (task?.dependsOn ?? []).some(dep => !coordinationDependencySatisfied(byId.get(dep)))
        const hasOpenTaskMessage = (this.coordination.allState().messages ?? []).some(message =>
          message.collaborationId === collabId && message.status === 'open' && message.taskId === task?.id)
        if (task && task.status === 'waiting' && !depsOpen && !hasOpenTaskMessage) {
          await this.updateCollaborationTask(collabId, task.id, {
            status: 'ready', note: '等待已撤销，恢复任务',
          }, { actor, peer })
        }
      }
      return { note: `已通知对方撤回 ${payload.messageId ?? ''}`.trim(), result: { messageId: payload.messageId ?? null, noticeMessageId } }
    }
    if (step.kind === 'reassign_task') {
      const raw = this.coordination.collaborationView(collabId)
      // 旧实例任务的 obsolete 随采用新计划在同一锁/前置校验内完成，提案或采纳失败都不留下副作用。
      const handoffTask = { instanceId: payload.fromInstanceId, taskId: payload.fromInstanceTaskId }
      const existingPlan = decisionId ? raw.plans.find(item => item.waitDecisionId === decisionId) : null
      if (existingPlan) {
        if (existingPlan.status === 'proposed') {
          await this._adoptPlanThroughDecision(collabId, existingPlan.id, {
            actor, auto: true, note: `等待解除改派：${payload.fromInstanceId ?? ''} → ${payload.targetInstanceId}`,
            handoffTask,
          })
        } else if (existingPlan.status !== 'adopted') {
          throw coordinationError(409, `改派计划当前为 ${existingPlan.status}，不能继续`, { code: 'coordination.plan-not-proposed', values: { status: existingPlan.status } })
        }
        const adopted = this.coordination.collaborationView(collabId)
        const applied = adopted.plans.find(item => item.id === existingPlan.id)
        const successor = (applied?.tasks ?? []).find(item => item.assigneeInstanceId === payload.targetInstanceId
          && item.title === payload.title)
        return { note: '改派已采用', result: {
          planId: applied?.id ?? existingPlan.id, revision: applied?.revision ?? null,
          taskId: successor?.id ?? null, fromTaskId: payload.taskId ?? null,
          instanceId: payload.targetInstanceId, instanceTaskId: successor?.instanceTaskId ?? null,
        } }
      }
      const plan = raw.plans.find(item => item.id === raw.currentPlanId)
      if (!plan || plan.id !== payload.planId) throw coordinationError(409, '改派计划的版本已失效，请刷新', { code: 'coordination.wait.cycle-stale' })
      const task = plan?.tasks?.find(item => item.id === payload.taskId)
      if (!task) throw coordinationError(409, '改派任务已不在当前计划', { code: 'coordination.wait.cycle-stale' })
      if (task.status === 'active' || task.ticketId
        || (raw.budget?.reservations ?? []).some(entry => entry.instanceId === task.instanceId && ['reserved', 'unknown'].includes(entry.state))) {
        throw coordinationError(409, '原任务有在飞/保留工单或未核对运行：不能改派', { code: 'coordination.wait.task-inflight', values: { task: task.id } })
      }
      const target = this.roles.instanceDetail(payload.targetInstanceId, this.roleRuntime())
      if (!target || target.status !== 'idle' || target.roleStatus !== 'active') {
        throw coordinationError(409, '改派目标必须为启用且空闲的实例', { code: 'coordination.wait.target-busy' })
      }
      if ((target.tasks ?? []).some(item => ['active', 'waiting', 'ready'].includes(item.status))) {
        throw coordinationError(409, '改派目标仍有未收尾任务', { code: 'coordination.wait.target-busy' })
      }
      if (target.roleId !== task.roleId) {
        throw coordinationError(409, '改派目标岗位与原任务岗位不一致，请走计划修订', {
          code: 'coordination.wait.target-role-mismatch', values: { role: task.roleId ?? '' },
        })
      }
      // 旧实例任务的 obsolete 由采用新计划时统一执行（旧任务 ID 不在新计划中），提案失败不会留下部分副作用。
      const tasks = plan.tasks.map(item => item.id === task.id ? {
        // 继任任务沿用旧 ID 作为 key 且不带 id：新建继任任务，其他任务的 dependsOn 仍重连到它。
        key: item.id,
        title: item.title, description: item.description ?? '',
        roleId: item.roleId, roleVersion: item.roleVersion ?? null,
        assigneeInstanceId: payload.targetInstanceId,
        dependsOn: [...(item.dependsOn ?? [])],
        required: false, requiredOutputs: item.requiredOutputs ?? [],
        kind: item.kind, inputVersion: item.inputVersion, priority: item.priority,
        nodeId: item.nodeId, taskRole: item.taskRole,
      } : {
        key: item.id, id: item.id, title: item.title, description: item.description ?? '',
        roleId: item.roleId, roleVersion: item.roleVersion ?? null,
        ...(item.proposedInstance ? { proposedInstance: item.proposedInstance } : {}),
        ...(item.assigneeInstanceId ? { assigneeInstanceId: item.assigneeInstanceId } : {}),
        dependsOn: [...(item.dependsOn ?? [])],
        required: item.required === true, requiredOutputs: item.requiredOutputs ?? [],
        kind: item.kind, inputVersion: item.inputVersion, priority: item.priority,
        nodeId: item.nodeId, taskRole: item.taskRole,
      })
      const proposed = await this.coordination.proposePlan(collabId, {
        title: `改派等待任务：${task.title}`,
        summary: decision?.reason ?? '',
        rationale: `等待解除改派：${task.instanceId ?? ''} → ${payload.targetInstanceId}`,
        tasks, newRoles: [], changeClass: 'protected', waitDecisionId: decisionId,
      }, { actor, skipObservation: true })
      await this._adoptPlanThroughDecision(collabId, proposed.id, {
        actor, auto: true, note: `等待解除改派：${task.instanceId ?? ''} → ${payload.targetInstanceId}`,
        handoffTask,
      })
      const adopted = this.coordination.collaborationView(collabId)
      const applied = adopted.plans.find(item => item.id === proposed.id)
      const successor = (applied?.tasks ?? []).find(item => item.assigneeInstanceId === payload.targetInstanceId
        && item.title === task.title)
      return { note: '已按新计划修订改派任务', result: {
        planId: proposed.id, revision: applied?.revision ?? proposed.revision,
        taskId: successor?.id ?? null, fromTaskId: task.id,
        instanceId: payload.targetInstanceId, instanceTaskId: successor?.instanceTaskId ?? null,
      } }
    }
    if (step.kind === 'revise_plan') {
      const raw = this.coordination.collaborationView(collabId)
      const existingPlan = decisionId ? raw.plans.find(item => item.waitDecisionId === decisionId) : null
      if (existingPlan) {
        if (existingPlan.status === 'proposed') {
          await this._adoptPlanThroughDecision(collabId, existingPlan.id, {
            actor, auto: true, note: payload.rationale ?? '',
          })
        } else if (existingPlan.status !== 'adopted') {
          throw coordinationError(409, `计划修订当前为 ${existingPlan.status}，不能继续`, { code: 'coordination.plan-not-proposed', values: { status: existingPlan.status } })
        }
        const applied = this.coordination.collaborationView(collabId).plans.find(item => item.id === existingPlan.id)
        return { note: '依赖已移除', result: {
          planId: existingPlan.id, revision: applied?.revision ?? existingPlan.revision,
          taskId: payload.taskId, removedDependency: payload.dependsOnTaskId,
        } }
      }
      const plan = raw.plans.find(item => item.id === raw.currentPlanId)
      if (!plan) throw coordinationError(409, '协同还没有已采纳计划', { code: 'coordination.no-adopted-plan' })
      if (plan.id !== payload.planId) throw coordinationError(409, '计划版本已变化，请刷新', { code: 'coordination.wait.cycle-stale' })
      const task = plan.tasks.find(item => item.id === payload.taskId)
      if (!task || !(task.dependsOn ?? []).includes(payload.dependsOnTaskId)) {
        throw coordinationError(409, '依赖关系已变化，请刷新后重试', { code: 'coordination.wait.cycle-stale' })
      }
      const tasks = plan.tasks.map(item => ({
        key: item.id, id: item.id, title: item.title, description: item.description ?? '',
        roleId: item.roleId, roleVersion: item.roleVersion,
        ...(item.proposedInstance ? { proposedInstance: item.proposedInstance } : {}),
        dependsOn: item.id === payload.taskId
          ? (item.dependsOn ?? []).filter(dep => dep !== payload.dependsOnTaskId)
          : (item.dependsOn ?? []),
        required: item.required === true, requiredOutputs: item.requiredOutputs ?? [],
        kind: item.kind, inputVersion: item.inputVersion, priority: item.priority,
        nodeId: item.nodeId, taskRole: item.taskRole,
      }))
      const proposed = await this.coordination.proposePlan(collabId, {
        title: payload.title || plan.title,
        summary: payload.rationale ?? '',
        rationale: payload.rationale ?? '',
        tasks, newRoles: [], changeClass: 'protected', waitDecisionId: decisionId,
      }, { actor, skipObservation: true })
      await this._adoptPlanThroughDecision(collabId, proposed.id, {
        actor, auto: true, note: payload.rationale ?? '',
      })
      return { result: { planId: proposed.id, revision: proposed.revision, taskId: payload.taskId, removedDependency: payload.dependsOnTaskId } }
    }
    if (step.kind === 'terminate_task') {
      const raw = this.coordination.collaborationView(collabId)
      const plan = raw.plans.find(item => item.id === raw.currentPlanId)
      const task = plan?.tasks?.find(item => item.id === payload.taskId)
      if (!task) throw coordinationError(409, '终止任务已不在当前计划', { code: 'coordination.wait.cycle-stale' })
      if (['stopped', 'obsolete'].includes(task.status)) {
        return { note: '任务已停止', result: { taskId: task.id } }
      }
      if (task.ticketId) {
        const stop = await this.requestStop(task.ticketId, {
          by: actor?.id ?? 'wait-resolve', note: payload.cancellationReason ?? decision?.reason ?? '',
        })
        if (stop?.stopping) {
          return {
            unknown: true,
            note: `工单 ${task.ticketId} 正在退出：结果未确认，不视为已停止`,
            result: { ticketId: task.ticketId, stopping: true },
          }
        }
        if (stop?.skipped) {
          return { unknown: true, note: '引擎生命周期已结束：停止请求未确认', result: { ticketId: task.ticketId } }
        }
        if (stop?.invalid || stop?.missing) {
          const currentTicket = this.state?.tickets?.[task.ticketId] ?? null
          const terminal = currentTicket && (
            ['stopped', 'dismissed', 'failed', 'deploy-failed', 'ci-failed', 'deployed', 'closed', 'done', 'accepted', 'merged'].includes(currentTicket.status)
            || (currentTicket.status === 'ready' && currentTicket.stop))
          if (!terminal) {
            throw coordinationError(409, stop?.invalid || `工单 ${task.ticketId} 不存在，无法停止`, {
              code: 'coordination.wait.stop-failed', values: { ticket: task.ticketId },
            })
          }
        }
      }
      if (payload.ticketId && this.state?.tickets?.[payload.ticketId]) {
        const ticket = this.state.tickets[payload.ticketId]
        if (['working', 'running'].includes(ticket.status)) {
          return {
            unknown: true,
            note: `工单 ${ticket.id} 仍在 ${ticket.status}：退出未确认`,
            result: { ticketId: ticket.id, stopping: true },
          }
        }
      }
      const currentTicket = payload.ticketId ? this.state?.tickets?.[payload.ticketId] ?? null : null
      const ticketSettled = currentTicket && (
        ['stopped', 'dismissed', 'failed', 'deploy-failed', 'ci-failed', 'deployed', 'closed', 'done', 'accepted', 'merged'].includes(currentTicket.status)
        || (currentTicket.status === 'ready' && currentTicket.stop))
      const stillHeld = (!ticketSettled && task.status === 'active') || (raw.budget?.reservations ?? []).some(entry =>
        entry.instanceId === task.instanceId && ['reserved', 'unknown'].includes(entry.state))
      if (stillHeld) {
        throw coordinationError(409, '任务仍有在飞或未核对运行：先停止并核对后再终止', {
          code: 'coordination.wait.task-inflight', values: { task: task.id },
        })
      }
      await this.updateCollaborationTask(collabId, task.id, {
        status: 'stopped', planId: plan.id,
        cancellationReason: payload.cancellationReason ?? decision?.reason ?? '解除等待终止任务',
        cancellationImpact: payload.cancellationImpact ?? decision?.reason ?? '等待链解除，终止任务',
      }, { actor, peer })
      return { result: { taskId: task.id, ticketId: payload.ticketId ?? null, status: 'stopped' } }
    }
    if (step.kind === 'resume') {
      const detail = this.coordinationDetail(collabId)
      if ((detail.waitCycles?.length ?? 0) > 0) {
        return { note: '仍有等待环未解除，暂不恢复推进', result: { cycleId: payload.cycleId ?? null, resumed: false } }
      }
      if (detail.policy?.autoWake === true) {
        await this._maybeAutoWakeCoordinator(collabId, { ...actor, source: 'wait-outbox' }).catch(error =>
          this.log(`wait resume auto-wake skipped ${collabId}: ${this.errorText(error)}`))
      }
      if (detail.policy?.autoDispatch === true) {
        await this.autoDispatchCollaborationTasks(collabId).catch(error =>
          this.log(`wait resume auto-dispatch skipped ${collabId}: ${this.errorText(error)}`))
      }
      return { note: '等待链解除后已按事件恢复推进', result: { cycleId: payload.cycleId ?? null, resumed: true } }
    }
    throw coordinationError(400, `未知等待恢复步骤：${step.kind}`, { code: 'coordination.wait.outbox-step-unknown' })
  }

  async rejectCollaborationPlan(collabId, planId, payload = {}) {
    const actor = this.goalActor()
    const result = await this._submitPlanDecision(collabId, 'reject', {
      planId, requestId: typeof payload.requestId === 'string' ? payload.requestId.trim() : '',
      actor, source: 'panel', reason: payload.reason ?? '',
      revision: payload.revision ?? null, replyCode: payload.replyCode ?? '',
      target: payload.target ?? payload.expectedTarget,
    })
    return { ...result.detail, planDecisionOutcome: result.outcome, planDecision: result.decision }
  }

  async updateCollaborationTask(collabId, taskId, payload = {}, options = {}) {
    const actor = options?.actor ?? this.goalActor()
    const rawCollab = this.coordination.collaborationView(collabId)
    if (rawCollab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
    if (payload.planId && payload.planId !== rawCollab.currentPlanId) {
      throw coordinationError(409, '计划版本已失效', { code: 'coordination.conclusion-stale' })
    }
    // Exhaustion blocks starts, never final reports or cancellation of work already in flight.
    if (payload.status === 'active') this.checkCollaborationStart(rawCollab)
    const plan = rawCollab.plans.find(item => item.id === rawCollab.currentPlanId)
    if (!plan) throw coordinationError(409, '协同还没有已采纳计划', { code: 'coordination.no-adopted-plan' })
    const task = plan.tasks.find(item => item.id === taskId)
    if (!task) throw coordinationError(404, `计划中没有任务：${taskId}`, { code: 'coordination.task-unknown', values: { id: String(taskId ?? '') } })
    const byId = new Map((plan.tasks ?? []).map(item => [item.id, item]))
    const depDone = id => coordinationDependencySatisfied(byId.get(id))
    // Reject an unauthorized cancellation before touching the separate role ledger.
    const cancelling = ['stopped', 'obsolete'].includes(String(payload.status ?? task.status))
    if (cancelling) await this.coordination.updateTask(collabId, taskId, payload, { actor, peer: options.peer })
    if (payload.status !== undefined) {
      const next = String(payload.status)
      if (['active', 'ready'].includes(next) && (task.dependsOn ?? []).some(dep => !depDone(dep))) {
        const open = (task.dependsOn ?? []).filter(dep => !depDone(dep))
        throw coordinationError(409, `任务 ${taskId} 的前置任务尚未完成：${open.join('、')}`,
          { code: 'coordination.task-dependencies-open', values: { task: taskId, deps: open.join(', ') } })
      }
      if (task.instanceTaskId && task.instanceId) {
        const roleStatus = next === 'planned' ? 'ready' : next
        await this.roles.instanceAction(task.instanceId, 'task.update', {
          taskId: task.instanceTaskId,
          status: roleStatus,
          ...(['succeeded','failed','stopped'].includes(next)?{waitingReason:''}:{}),
          ...(payload.waitingReason !== undefined ? { waitingReason: payload.waitingReason } : {}),
        }, { actor })
      }
    }
    if (!cancelling) await this.coordination.updateTask(collabId, taskId, payload, { actor })
    // Dependency scheduling: when a task finishes, promote waiting successors whose prerequisites are all done.
    const after = this.coordination.collaborationView(collabId)
    const updatedPlan = after.plans.find(item => item.id === after.currentPlanId)
    if (updatedPlan) {
      const afterById = new Map((updatedPlan.tasks ?? []).map(item => [item.id, item]))
      const done = id => coordinationDependencySatisfied(afterById.get(id))
      for (const candidate of updatedPlan.tasks ?? []) {
        if (candidate.status !== 'waiting') continue
        if (!(candidate.dependsOn ?? []).length) continue
        if (!(candidate.dependsOn ?? []).every(done)) continue
        if (candidate.instanceTaskId && candidate.instanceId) {
          await this.roles.instanceAction(candidate.instanceId, 'task.update', {
            taskId: candidate.instanceTaskId, status: 'ready',
          }, { actor }).catch(() => {})
        }
        await this.coordination.updateTask(collabId, candidate.id, { status: 'ready' }, { actor })
      }
    }
    if (payload.status && ['succeeded', 'failed', 'stopped'].includes(String(payload.status))) {
      await this.coordination.recordEvent(collabId, {
        kind: `task.${payload.status}`,
        payload: { taskId, title: task.title, instanceId: task.instanceId ?? null },
        source: actor?.id ?? 'local-operator',
        mergeKey: `task-terminated:${taskId}`,
      })
      await this._maybeAutoWakeCoordinator(collabId, actor)
    }
    let detail = this.coordinationDetail(collabId)
    if (detail.policy?.autoDispatch === true && payload.status
      && ['succeeded', 'stopped', 'obsolete'].includes(String(payload.status))) {
      await this.autoDispatchCollaborationTasks(collabId).catch(error =>
        this.log(`collaboration auto-dispatch failed ${collabId}: ${this.errorText(error)}`))
      detail = this.coordinationDetail(collabId)
    }
    return detail
  }

  async setCollaborationCoordinatorUnavailable(collabId, payload = {}) {
    const actor = this.goalActor()
    await this.coordination.setCoordinatorUnavailable(collabId, {
      unavailable: payload.unavailable !== false,
      reason: payload.reason ?? '',
      actor,
    })
    return this.coordinationDetail(collabId)
  }

  async replaceCollaborationCoordinator(collabId, payload = {}, { peer = null } = {}) {
    const actor = this._actorForPeer(peer)
    const rawCollab = this.coordination.collaborationView(collabId)
    if (rawCollab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
    const oldId = rawCollab.coordinatorInstanceId
    const oldInstance = oldId ? this.roles.allInstances().find(item => item.id === oldId) : null
    const roleId = this._coordText(payload.roleId) || oldInstance?.roleId || 'role-builtin-coordinator'
    const requestedVersion = payload.roleVersion
    const role = this._coordCheckCoordinatorRole(roleId, requestedVersion)
    const versionNumber = requestedVersion === undefined || requestedVersion === null || requestedVersion === ''
      ? role.currentVersion : Number(requestedVersion)
    const reason = this._coordText(payload.reason) || '协调者替换'
    const requestKey = this._coordText(payload.requestId) || this._coordText(payload.idempotencyKey)
    const requestDigest = JSON.stringify({ roleId, roleVersion: versionNumber, reason,
      name: this._coordText(payload.name), backend: this._coordText(payload.backend), model: this._coordText(payload.model),
      expected: payload.expected ?? null })
    if (requestKey && rawCollab.replaceRequestKey === requestKey && rawCollab.coordinatorInstanceId) {
      if (rawCollab.replaceRequestDigest && rawCollab.replaceRequestDigest !== requestDigest) {
        throw coordinationError(409, '同一协调者替换请求键已用于不同内容的替换', { code: 'coordination.request-conflict', values: {} })
      }
      if (rawCollab.replaceRequestDigest === requestDigest) return this.coordinationDetail(collabId)
    }
    let newInstanceId
    let handoff = null
    /** @type {any} */
    let rollback = null
    const oldSnapshot = oldInstance && typeof this.roles.snapshotInstance === 'function'
      ? this.roles.snapshotInstance(oldInstance.id) : null
    try {
      const replaceReplay = Boolean(oldInstance && oldInstance.status === 'exited' && requestKey
        && oldInstance.replaceRequestKey === requestKey && oldInstance.replacedBy)
      if (oldInstance && (oldInstance.status !== 'exited' || replaceReplay)) {
        const oldDetail = this.roles.instanceDetail(oldInstance.id, this.roleRuntime())
        const activeRuns = (oldDetail?.runs ?? []).filter(run => !run.finishedAt && !run.outcome
          && !['succeeded', 'failed', 'stopped', 'canceled', 'cancelled'].includes(String(run.status ?? '')))
        if (activeRuns.length) {
          const activeTasks = (oldDetail?.tasks ?? []).filter(task => ['active', 'waiting', 'ready'].includes(task.status)).length
          throw roleError(409, `原协调者仍有在飞 Run（${activeRuns.length} 个）：先核对/停止后再替换`,
            { code: 'roles.instance-busy', values: { tasks: String(activeTasks), runs: String(activeRuns.length) } })
        }
        const snapshot = !replaceReplay && oldSnapshot ? oldSnapshot : null
        const replaced = await this.roles.instanceAction(oldInstance.id, 'replace', {
          roleId, roleVersion: versionNumber, collaborationId: rawCollab.id,
          ...(payload.requestId ? { requestId: payload.requestId } : {}),
          ...(payload.idempotencyKey ? { idempotencyKey: payload.idempotencyKey } : {}),
          ...(payload.expected ? { expected: payload.expected } : {}),
          ...(this._coordText(payload.name) ? { name: this._coordText(payload.name) } : {}),
          ...(payload.backend ? { backend: payload.backend } : {}),
          ...(payload.model ? { model: payload.model } : {}),
          reason,
        }, { actor })
        newInstanceId = replaced.instance.id
        handoff = replaced.handoff
        if (!replaceReplay) {
          rollback = { kind: 'replace', instanceId: oldInstance.id, successorId: newInstanceId,
            packageId: replaced.handoff?.packageRef?.packageId ?? replaced.instance.handoffPackageRef?.packageId ?? null, snapshot }
        } else {
          rollback = { kind: 'replace', acceptedOnly: true, instanceId: oldInstance.id, successorId: newInstanceId,
            packageId: replaced.handoff?.packageRef?.packageId ?? replaced.instance.handoffPackageRef?.packageId ?? null, snapshot: null }
        }
        await this.roles.instanceAction(newInstanceId, 'activate', {}, { actor }).catch(() => {})
      } else {
        const createKey = requestKey ? `coord-replace:${collabId}:${requestKey}` : undefined
        const preExisting = createKey ? this.roles.allInstances().some(item => item.idempotencyKey === createKey) : false
        const created = await this.roles.createInstance({
          roleId, roleVersion: versionNumber, goalId: rawCollab.goalId, collaborationId: rawCollab.id,
          name: this._coordText(payload.name) || `${role.name}·继任`,
          ...(payload.backend ? { backend: payload.backend } : {}),
          ...(payload.model ? { model: payload.model } : {}),
          status: 'idle',
          ...(createKey ? { idempotencyKey: createKey } : {}),
        }, { actor })
        newInstanceId = created.id
        const unresolved = (rawCollab.currentPlan?.tasks ?? []).filter(task => ['ready', 'waiting', 'active'].includes(task.status))
          .map(task => ({ id: task.id, title: task.title, status: task.status }))
        const generated = await this.generateHandoffPackage({
          source: 'coordinator-replace', goalId: rawCollab.goalId, collaborationId: collabId,
          roleId, roleVersion: versionNumber,
          fromInstanceId: oldId || newInstanceId, toInstanceId: newInstanceId,
          ...(requestKey ? { requestId: requestKey } : {}),
          ...(payload.expected ? { expected: payload.expected } : {}),
          reason, allowExitedFromInstance: true,
          context: { tasks: unresolved, latestResult: null },
        })
        rollback = { kind: 'create', createKey, preExisting,
          instanceId: newInstanceId,
          packageId: generated.duplicate ? null : generated.packageRef?.packageId ?? null,
          predecessorId: oldId && oldId !== newInstanceId ? oldId : null,
          predecessorSnapshot: oldId && oldId !== newInstanceId ? oldSnapshot : null }
        if (typeof this.roles.bindHandoffPackage === 'function') {
          await this.roles.bindHandoffPackage(newInstanceId, generated.packageRef)
        }
        handoff = {
          from: oldId ?? null,
          fromName: oldInstance?.name ?? null,
          fromRoleVersion: oldInstance?.roleVersion ?? null,
          toRoleId: roleId,
          toRoleName: role.name,
          toRoleVersion: versionNumber,
          at: new Date().toISOString(),
          reason,
          oldStatus: oldInstance?.status ?? 'missing',
          tasks: [],
          latestResult: null,
          unresolved,
          evidenceRefs: [],
          inputVersion: rawCollab.currentPlanRevision ?? 0,
          source: 'coordinator-replace',
          packageRef: generated.packageRef,
          digest: generated.packageRef?.digest ?? null,
          packageVersion: generated.packageRef?.packageVersion ?? null,
        }
        await this.roles.instanceAction(newInstanceId, 'scope.bind', { goalId: rawCollab.goalId, collaborationId: collabId }, { actor }).catch(() => {})
      }
      // 接手必须真实走 acceptHandoff：核验权限/原预留、落接手回执与幂等登记；被拒绝时不得切换协调者。
      const acceptedRef = handoff?.packageRef
        ?? this.roles.allInstances().find(item => item.id === newInstanceId)?.handoffPackageRef ?? null
      const successorSnapshot = acceptedRef?.packageId && acceptedRef?.digest
        && typeof this.roles.snapshotInstance === 'function'
        ? this.roles.snapshotInstance(newInstanceId) : null
      if (acceptedRef?.packageId && acceptedRef?.digest) {
        const accepted = await this.loadHandoffPackage({
          packageId: acceptedRef.packageId, digest: acceptedRef.digest, instanceId: newInstanceId,
          ...(payload.runId ? { runId: payload.runId } : {}),
          ...(payload.bridge && typeof payload.bridge === 'object' ? { bridge: payload.bridge } : {}),
        })
        if (!rollback) rollback = { kind: 'accepted-only', acceptedOnly: true }
        rollback.accepted = {
          packageId: acceptedRef.packageId, toInstanceId: newInstanceId, digest: acceptedRef.digest,
          runId: accepted?.bridgeAcceptance?.charge?.runId ?? payload.runId ?? null,
          acceptance: accepted?.bridgeAcceptance ?? null,
          handoffReceiptCreated: accepted?.duplicate === false,
          successorSnapshot,
          predecessorSnapshot: oldId && oldId !== newInstanceId ? oldSnapshot : null,
        }
      }
      await this.coordination.replaceCoordinator(collabId, newInstanceId, { handoff, reason, actor,
        requestKey: requestKey || null, requestDigest: requestDigest || null })
      await this.roles.instanceAction(newInstanceId, 'scope.bind', { goalId: rawCollab.goalId, collaborationId: collabId }, { actor }).catch(() => {})
      return this.coordinationDetail(collabId)
    } catch (error) {
      if (rollback) {
        if (rollback.accepted) {
          const accepted = rollback.accepted
          try {
            if (accepted.handoffReceiptCreated && typeof this.handoffPackages.removeReceipt === 'function') {
              await this.handoffPackages.removeReceipt(accepted.packageId, accepted.toInstanceId, { digest: accepted.digest })
            }
            await this._rollbackBridgeHandoff(accepted.acceptance, accepted)
            if (accepted.handoffReceiptCreated && rollback.acceptedOnly
              && typeof this.roles.restoreInstances === 'function') {
              await this.roles.restoreInstances([
                ...(accepted.successorSnapshot ? [accepted.successorSnapshot] : []),
                ...(accepted.predecessorSnapshot ? [accepted.predecessorSnapshot] : []),
              ])
            }
          } catch {
            // 清理失败的残留由同 requestId 重放收敛；不吞掉原始协调错误。
          }
        }
        let rolledBack = true
        if (!rollback.acceptedOnly) {
          try {
            if (rollback.kind === 'replace') {
              await this.roles.revertReplace({ instanceId: rollback.instanceId, successorId: rollback.successorId,
                packageId: rollback.packageId, snapshot: rollback.snapshot })
            } else if (!rollback.preExisting) {
              if (rollback.predecessorId && rollback.predecessorSnapshot) {
                await this.roles.revertReplace({ instanceId: rollback.predecessorId, successorId: rollback.instanceId,
                  packageId: rollback.packageId, snapshot: rollback.predecessorSnapshot })
              } else {
                await this.roles.discardInstance(rollback.instanceId, { packageId: rollback.packageId })
              }
            }
          } catch {
            // 回滚失败不吞掉原始协调错误；保留包引用，残留由重放 requestKey 收敛。
            rolledBack = false
          }
        }
        if (!rollback.acceptedOnly && rolledBack && rollback.packageId && typeof this.handoffPackages.discard === 'function') {
          await this.handoffPackages.discard(rollback.packageId).catch(() => {})
        }
      }
      throw error
    }
  }

  checkCollaborationStart(raw, { reserved = false } = {}) {
    if(raw.parent?.helpKey && !this._localTeamRoles(raw).length)
      throw coordinationError(409,'协同申请已超时或权限已变更')
    if (raw.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
    if (raw.status === 'paused') throw coordinationError(409, '协同已暂停', { code: 'coordination.paused' })
    const goal = this._coordGoal(raw.goalId)
    if (!goal || goal.stopped || goal.state !== 'active') {
      throw coordinationError(409, '协同目标当前不允许运行', { code: 'coordination.goal-inactive' })
    }
    const { config, error } = this.readConfig()
    if (error || !config) throw coordinationError(409, '无法核对协同配置', { code: 'coordination.execution-unavailable' })
    if (config.paused || config.pausedDispatch) throw coordinationError(409, '已暂停派发', { code: 'coordination.paused' })
    checkCoordinationBudget(raw.budget, { reserved })
  }

  async wakeCollaborationCoordinator(collabId, payload = {}) {
    const actor = this.goalActor()
    const rawCollab = this.coordination.collaborationView(collabId)
    const blockedCycles = this._waitCycleBlocked(rawCollab)
    if (blockedCycles?.length) {
      throw coordinationError(409, `存在未解除的等待链（${blockedCycles.length} 条）：先解除互等再唤醒协调者`,
        { code: 'coordination.wait-cycle-blocked', values: { count: String(blockedCycles.length) } })
    }
    this.checkCollaborationStart(rawCollab)
    if (rawCollab.coordinatorUnavailable) {
      throw coordinationError(409, '协调者不可用：先替换/恢复协调者，不能唤醒', { code: 'coordination.coordinator-unavailable' })
    }
    const coordinatorId = rawCollab.coordinatorInstanceId
    if (!coordinatorId) throw coordinationError(409, '协同没有协调者实例', { code: 'coordination.coordinator-missing' })
    const instance = this.roles.instanceDetail(coordinatorId, this.roleRuntime())
    if (!instance) throw roleError(404, `未知 Agent 实例：${coordinatorId}`, { code: 'roles.instance-unknown', values: { id: coordinatorId } })
    if (instance.roleStatus !== 'active') {
      const code = instance.roleStatus === 'disabled' ? 'roles.role-disabled' : instance.roleStatus === 'removed' ? 'roles.role-removed' : 'roles.role-not-active'
      throw roleError(409, `协调岗位当前为 ${instance.roleStatus}，不能唤醒协调者`, { code })
    }
    if (instance.tasks.some(task => ['active', 'waiting', 'ready'].includes(task.status))) {
      throw coordinationError(409, '协调者已有待处理/在飞任务：不允许并发唤醒或空转',
        { code: 'coordination.coordinator-busy' })
    }
    const existingWake = (rawCollab.wakeups ?? []).find(wakeup => wakeup.status === 'running')
    if (existingWake) throw coordinationError(409, '协调者正在处理上一轮事件', { code: 'coordination.coordinator-busy' })
    const wakeup = await this.coordination.wake(collabId, { reason: payload.reason ?? '', actor })
    try {
      const wakeTaskKey = `coord:wakeup:${wakeup.id}`
      const updated = await this.roles.instanceAction(coordinatorId, 'task.add', {
        title: `处理协同事件（${wakeup.eventIds.length} 项）`,
        status: 'active',
        idempotencyKey: wakeTaskKey,
      }, { actor })
      const task = updated.tasks.find(item => item.idempotencyKey === wakeTaskKey) ?? updated.tasks[updated.tasks.length - 1]
      await this.coordination.attachWakeupTask(collabId, wakeup.id, task.id)
    } catch (error) {
      await this.coordination.finishWakeup(collabId, wakeup.id, { note: '唤醒启动失败', actor }).catch(() => {})
      throw error
    }
    const detail = this.coordinationDetail(collabId)
    if (detail.policy?.autoRun === true && payload._noAutoRun !== true) {
      this.scheduleCoordinatorRun(collabId, payload.reason || '事件自动唤醒')
    }
    return detail
  }

  async finishCollaborationWakeup(collabId, wakeupId, payload = {}) {
    const actor = this.goalActor()
    const rawCollab = this.coordination.collaborationView(collabId)
    const wakeup = (rawCollab.wakeups ?? []).find(item => item.id === wakeupId)
    if (!wakeup) throw coordinationError(404, `未知唤醒：${wakeupId}`, { code: 'coordination.wakeup-unknown', values: { id: String(wakeupId ?? '') } })
    if (wakeup.status === 'done') return this.coordinationDetail(collabId)
    if (wakeup.instanceTaskId && rawCollab.coordinatorInstanceId) {
      try {
        await this.roles.instanceAction(rawCollab.coordinatorInstanceId, 'task.update', {
          taskId: wakeup.instanceTaskId,
          status: payload.status === 'failed' ? 'failed' : 'succeeded',
        }, { actor })
      } catch (error) {
        if (error?.i18n?.code !== 'roles.task-unknown' && error?.i18n?.code !== 'roles.instance-unknown') throw error
      }
    }
    await this.coordination.finishWakeup(collabId, wakeupId, { note: payload.note ?? '', actor })
    return this.coordinationDetail(collabId)
  }

  async _maybeAutoWakeCoordinator(collabId, actor = this.goalActor()) {
    if (activeQuota(this.state, 'dsh')) return null
    try {
      const raw = this.coordination.collaborationView(collabId)
      if (raw.policy?.autoWake !== true) return
      if (raw.status !== 'active' || raw.coordinatorUnavailable) return
      if ((raw.waitCycles?.length ?? 0) > 0) return
      if (!raw.events.some(event => event.status === 'pending') || deferTeamWake(raw)) return
      const budget = raw.budget ?? {}
      const maxRuns = Number(budget.maxRuns)
      if (Number.isFinite(maxRuns) && maxRuns >= 0 && Math.max(0, Number(budget.usedRuns) || 0) >= maxRuns) return
      const coordinator = raw.coordinatorInstanceId
        ? this.roles.instanceDetail(raw.coordinatorInstanceId, this.roleRuntime()) : null
      if (!coordinator || coordinator.roleStatus !== 'active') return
      if ((raw.wakeups ?? []).some(wakeup => wakeup.status === 'running')) return
      if (coordinator.tasks.some(task => ['active', 'waiting', 'ready'].includes(task.status))) return
      const pool = poolStatus({ engine: this, goalId: raw.goalId, config: this.readConfig?.()?.config, collab: raw })
      if (poolFull(pool)) return
      await this.wakeCollaborationCoordinator(collabId, { reason: '事件自动唤醒' })
    } catch { /* auto wake is best-effort: an exhausted budget or busy coordinator keeps events pending */ }
  }

  scheduleCoordinatorRun(collabId, reason = '协调者自动运行') {
    if (activeQuota(this.state, 'dsh')) return Promise.resolve(null)
    if (!this.coordinatorRuns) this.coordinatorRuns = new Map()
    if (this.coordinatorRuns.has(collabId)) return this.coordinatorRuns.get(collabId)
    const promise = Promise.resolve()
      .then(() => this.runCollaborationCoordinator(collabId, { reason, _scheduled: true }))
      .catch(error => {
        this.log(`coordinator auto run failed for ${collabId}: ${this.errorText(error)}`)
        return null
      })
      .finally(() => { this.coordinatorRuns.delete(collabId) })
    this.coordinatorRuns.set(collabId, promise)
    return promise
  }

  _collaborationTaskStatusFromTicket(ticket) {
    const status = String(ticket?.status ?? '')
    // A workflow-held implement ticket has already produced and frozen its candidate; independent review is a
    // separate workflow node. Marking the implementation task active here would make the member run look stale and
    // let auto-woken coordinator notes park the collaboration before the workflow records node success.
    if (status === 'workflow-held' && ticket?.workflowHold?.candidate?.commit) return 'succeeded'
    if (['deployed', 'closed', 'done', 'accepted', 'merged'].includes(status)) return 'succeeded'
    if (['failed', 'deploy-failed', 'ci-failed'].includes(status)) return 'failed'
    if (['stopped', 'dismissed'].includes(status)) return 'stopped'
    if (['working', 'running', 'preparing', 'mr-open', 'ci-pending', 'deploy-pending', 'gate-blocked',
      'merge-blocked', 'merge-pending', 'pushed', 'ready'].includes(status)) return 'active'
    return null
  }

  async syncCollaborationTickets() {
    if (!this.coordination?.loaded) return []
    const updates = []
    for (const raw of this.coordination.listViews()) {
      if (!['active', 'preparing', 'closed'].includes(raw.status)) continue
      const plan = raw.plans?.find(item => item.id === raw.currentPlanId)
      if (!plan) continue
      for (const task of plan.tasks ?? []) {
        if (!task.ticketId) continue
        const ticket = this.state?.tickets?.[task.ticketId]
        if (!ticket) continue
        const mapped = this._collaborationTaskStatusFromTicket(ticket)
        const link=ticket.collaboration
        if (raw.parent?.helpKey && (ticket.goalId!==raw.goalId || link?.collaborationId!==raw.id ||
          link.planId!==plan.id || link.taskId!==task.id || link.instanceId!==task.instanceId)) continue
        if (mapped===task.status && ['succeeded','failed','stopped'].includes(mapped) && raw.parent?.helpKey && task.instanceTaskId) {
          const instance=this.roles.allInstances().find(i=>i.id===task.instanceId && i.scope?.collaborationId===raw.id)
          const member=instance?.tasks?.find(t=>t.id===task.instanceTaskId && t.ticketId===ticket.id)
          if(member && (member.status!==mapped || member.waitingReason) && !['obsolete','stopped'].includes(member.status)
            && instance.status!=='exited') {
            await this.roles.instanceAction(instance.id,'task.update',{taskId:member.id,status:mapped,waitingReason:''},
              {actor:{kind:'system',id:'ticket-sync'}}).catch(error=>this.log('instance sync: '+this.errorText(error)))
          }
        }
        if (!mapped || mapped === task.status || raw.status==='closed') continue
        try {
          await this.updateCollaborationTask(raw.id, task.id, {
            status: mapped,
            note: `工单 ${ticket.id} 状态 ${ticket.status}`,
          }, { actor: { kind: 'system', id: 'ticket-sync', source: 'collaboration-sync' } })
          updates.push({ collaborationId: raw.id, taskId: task.id, status: mapped, ticketStatus: ticket.status })
        } catch (error) {
          this.log(`collaboration ticket sync skipped ${raw.id}/${task.id}: ${this.errorText(error)}`)
        }
      }
    }
    return updates
  }

  async autoDispatchCollaborationTasks(collabId) {
    const raw = this.coordination.collaborationView(collabId)
    if (!['active', 'preparing'].includes(raw.status) || raw.policy?.autoDispatch !== true) return []
    if ((raw.waitCycles?.length ?? 0) > 0) return []
    const plan = raw.plans?.find(item => item.id === raw.currentPlanId)
    if (!plan) return []
    const byId = new Map((plan.tasks ?? []).map(item => [item.id, item]))
    const dispatched = []
    for (const task of plan.tasks ?? []) {
      if (this._waitCycleBlocked(raw, task.id)) continue
      if (task.ticketId) continue
      // AC-COLLAB-GOAL-EXEC-03: a task owned by a workflow node is ticketed by workflow-run (which writes
      // workflow/workflowBrief/workflowHold under the shared task lock); auto-dispatch must never race it.
      if (this._taskWorkflowManaged(task, raw)) continue
      if (!['ready', 'planned'].includes(task.status)) continue
      if ((task.dependsOn ?? []).some(dep => !coordinationDependencySatisfied(byId.get(dep)))) continue
      const pool = poolStatus({ engine: this, goalId: raw.goalId, config: this.readConfig?.()?.config, collab: raw })
      if (poolFull(pool)) {
        this.log(`collaboration auto-dispatch waits ${collabId}/${task.id}: pool full (${pool.active}/${pool.limit})`)
        continue
      }
      try {
        const result = await this.dispatchCollaborationTask(collabId, task.id, { run: true })
        dispatched.push({
          taskId: task.id, ticketId: result.dispatchedTicket?.id ?? null,
          dispatchScheduled: result.dispatchScheduled === true,
        })
      } catch (error) {
        this.log(`collaboration auto-dispatch skipped ${collabId}/${task.id}: ${this.errorText(error)}`)
      }
    }
    return dispatched
  }

  _workflowNodesForGoal(goalId) {
    const store = this.goals?.workflowStores?.get?.(goalId)
    let state
    try { state = store?.ensureLoaded?.() ?? store?.state } catch { state = undefined }
    return Array.isArray(state?.nodes) ? state.nodes : []
  }

  _localTeamRoles(raw) {
    const goal=this._coordGoal(raw.goalId)
    const repo=configRepos(this.readConfig().config).find(r=>r.id===goal?.repo)
    const cfg=repo?.workflow?.execution?.assistance
    if(!repo?.workflow?.coordination?.enabled || cfg?.mode!=='on-demand' || goal?.state!=='active') return []
    const parent=this._workflowNodesForGoal(raw.goalId).find(n=>n.id===raw.parent?.nodeId)
    const h=parent?.assistance
    if(!h || h.deadline<=Date.now() || h.answer || parent.status!=='waiting-external' || raw.parent.helpKey!==h.key) return []
    return cfg.roles.filter(id=>h.request.roles.includes(id))
  }

  _taskWorkflowManaged(task, rawCollab) {
    if(rawCollab?.parent?.helpKey) return Boolean(task?.nodeId || task?.taskRole)
    if (!task) return false
    if (String(task.nodeId ?? '').trim() || String(task.taskRole ?? '').trim()) return true
    const nodes = this._workflowNodesForGoal(rawCollab?.goalId)
    if (!nodes.length) return false
    const config = this.readConfig?.()?.config ?? {}
    const repos = configRepos(config)
    const goal = this._coordGoal(rawCollab.goalId)
    const repo = repos.find(item => item.id === (goal?.repo ?? goal?.repoId)) ?? repos[0]
    const roles = this.roles?.rolesView?.().roles ?? []
    return taskMappedToWorkflowNode(task, { nodes, repo, roles })
  }

  async collaborationTick() {
    if (!this.coordination?.loaded) return { updated: 0, dispatched: 0, accepted: 0 }
    await this.recoverWaitOutbox().catch(error => this.log(`wait outbox recovery failed: ${this.errorText(error)}`))
    const updated = await this.syncCollaborationTickets()
    let dispatched = 0
    let accepted = 0
    for (const raw of this.coordination.collaborations()) {
      if (raw.status !== 'active') continue
      const detail = this.coordinationDetail(raw.id)
      const policy = detail.policy ?? {}
      if ((detail.waitCycles?.length ?? 0) > 0) continue
      if (policy.autoAcceptConclusion === true) {
        for (const conclusion of (detail.conclusions ?? []).filter(item => item.status === 'submitted' && item.planId === detail.currentPlanId && item.id === detail.lastConclusionId)) {
          try {
            await this.coordination.decideConclusion(raw.id, conclusion.id, {
              accept: true, note: '按协同策略自动验收', actor: this.goalActor(),
            })
            accepted += 1
          } catch (error) { this.log(`collaboration auto-accept skipped ${raw.id}/${conclusion.id}: ${this.errorText(error)}`) }
        }
      }
      if (policy.autoDispatch === true) {
        const result = await this.autoDispatchCollaborationTasks(raw.id)
          .catch(error => { this.log(`collaboration auto-dispatch failed ${raw.id}: ${this.errorText(error)}`); return [] })
        dispatched += result?.length ?? 0
      }
      const after = this.coordinationDetail(raw.id)
      if (policy.autoWake === true && !after.coordinatorUnavailable && !after.runningWakeup
        && !(after.waitCycles?.length)
        && (after.pendingEvents?.length ?? 0) > 0) {
        await this._maybeAutoWakeCoordinator(raw.id, this.goalActor())
      }
      if (policy.autoRun === true && after.runningWakeup && !this.coordinatorRuns?.has(raw.id)) {
        const pool = poolStatus({ engine: this, goalId: raw.goalId, config: this.readConfig?.()?.config, collab: after })
        if (!poolFull(pool)) this.scheduleCoordinatorRun(raw.id, '协调者自动运行')
      }
    }
    return { updated: updated.length, dispatched, accepted }
  }

  /**
   * UC-COLLAB-GOAL-SYNC: settle the goal's collaboration when the goal reaches done, is blocked, is stopped, or was
   * closed. Idempotent: repeated calls keep history intact (closed stays closed, existing events/conclusions are not
   * duplicated, paused scenes stay paused).
   */
  async inspectExecution(repoId, template, uat = false) {
    const config = this.readConfig().config
    const repo = configRepos(config).find(r=>r.id===repoId)
    if (!repo?.workflow?.execution) throw Error('未配置岗位派单')
    projectKnowledge(this.stateDir,repo)
    const roles=this.roles.rolesView().roles
    const items=[]
    for(const node of templateOf(template || repo.workflow.template,uat ? 5 : undefined).nodes.filter(n=>n.kind==='bot')) {
      const role=resolveNodeRole(node,{repo,roles})
      const profile=executionFor(repo,node)
      if (role.blocked || !role.roleId || role.workType==='coordination' ||
          (node.deliverable==='change' && !['development','implementation','change'].includes(role.workType))) {
        items.push({node:node.id,blocked:role.blocked || 'role'});continue
      }
      const brief=briefFromRoleDetail(this.roles.roleDetail(role.roleId))?.brief
      if (!brief || (brief.readOnly && node.deliverable==='change')) {
        items.push({node:node.id,blocked:'brief'});continue
      }
      const bot=instanceWorker({id:'preview-'+node.id,effectiveBrief:brief},node,profile)
      const result=await resolveNodeDispatch({ticket:{botOverride:bot.id},node,config,bots:[bot],
        options:{ctx:this.ctx,stateDir:this.stateDir,repoId,roles}})
      items.push({node:node.id,role:role.roleId,backend:profile.backend,profile:profile.id,
        blocked:result.blocked || (result.picked===bot.id ? null : 'assignment'),reason:result.because})
    }
    return {items,ready:items.length>0 && items.every(i=>!i.blocked),coordination:repo.workflow.coordination.enabled}
  }

  async archiveExecution(goal, expectedId = '') {
    if (!goal || goal.state !== 'done' || !goal.workflowRef) throw Error('仅归档已完成工作流')
    const ledger=(await this.goals.workflowFor(goal,{recoverRounds:false})).ensureLoaded()
    if (ledger.status!=='completed' || ledger.outcome!=='passed' || ledger.goalId!==goal.id) throw Error('工作流未验收')
    const all=this.roles.allInstances().filter(i=>i.scope?.goalId===goal.id && i.status!=='exited')
    const active=this.coordination.activeForGoal(goal.id)
    const view=active && this.coordination.collaborationView(active.id)
    if (expectedId && view && expectedId!==view.id) throw Error('协同已切换')
    if (all.some(i=>!['idle','planned'].includes(i.status) || i.runs?.some(runInFlight) || i.tasks?.some(t=>OPEN_TASK_STATUSES.includes(t.status)))) throw Error('仍有在途实例')
    if (Object.values(this.state.tickets??{}).some(t=>t.goalId===goal.id && ['running','queued','executing','ready','dispatching'].includes(t.status))) throw Error('仍有在途工单')
    const actor=this.goalActor()
    const reason='关联工作流已通过，归档已验证的节点和专属实例，保留结论签收状态'
    if (view) {
      if (!mirrorComplete(view,ledger)) throw Error('存在独立协同任务、分歧或未完成交接')
      await this.coordination.closeForGoal(view.id,{reason,actor,mirrorPlan:view.currentPlanId})
    }
    for (const i of all) await this.roles.instanceAction(i.id,'exit',{reason},{actor})
    return {goalId:goal.id,exited:all.map(i=>i.id),closed:view?.id}
  }

  async syncGoalCollaborationTerminal(goalOrId, { source = 'goal' } = {}) {
    const goalId = typeof goalOrId === 'string' ? goalOrId : goalOrId?.id
    if (!goalId || !this.coordination?.loaded) return null
    const goal = this.goals?.get?.(goalId) ?? (typeof goalOrId === 'object' ? goalOrId : null)
    if (!goal) return null
    const collab = this.coordination.activeForGoal(goalId)
    if (!collab) return null
    const actor = this.goalActor()
    if (goal.state === 'done') {
      if (collab.status === 'closed') return { collaborationId: collab.id, status: 'closed', noop: true }
      const before = this.coordination.collaborationView(collab.id)
      const completedKey = `goal-completed:${goalId}`
      if (!(before.events ?? []).some(event => event.kind === 'workflow.goal.completed' && event.mergeKey === completedKey)) {
        await this.coordination.recordEvent(collab.id, {
          kind: 'workflow.goal.completed',
          payload: { goalId, state: 'done', endpoint: goal.endpoint ?? null },
          source: source || 'goal', mergeKey: completedKey,
        })
      }
      let current = this.coordination.collaborationView(collab.id)
      const policy = current.policy ?? {}
      if (policy.autoAcceptConclusion === true) {
        for (const conclusion of (current.conclusions ?? []).filter(item => item.status === 'submitted' && item.planId === current.currentPlanId && item.id === current.lastConclusionId)) {
          try {
            await this.coordination.decideConclusion(collab.id, conclusion.id, {
              accept: true, note: '按协同策略自动验收', actor,
            })
          } catch (error) {
            if (error?.httpStatus === 409 && error.i18n?.code !== 'coordination.conclusion-decided') {
              return { collaborationId: collab.id, status: current.status, pending: error.i18n?.code }
            }
            if (error?.i18n?.code !== 'coordination.conclusion-decided') throw error
          }
        }
        current = this.coordination.collaborationView(collab.id)
      }
      if (current.status === 'closed') return { collaborationId: collab.id, status: 'closed' }
      const plan = (current.plans ?? []).find(item => item.id === current.currentPlanId) ?? null
      if (!plan) return { collaborationId: collab.id, status: current.status, pending: 'coordination.no-adopted-plan' }
      const openTasks = (plan.tasks ?? []).filter(task => !['succeeded', 'stopped', 'obsolete'].includes(String(task.status ?? '')))
      if (openTasks.length) return { collaborationId: collab.id, status: current.status, pending: 'coordination.conclusion-tasks-open' }
      const existing = (current.conclusions ?? []).filter(item => item.planId === plan.id)
      if (existing.some(item => ['submitted', 'accepted'].includes(item.status))) {
        return { collaborationId: collab.id, status: current.status,
          conclusionId: existing.slice(-1)[0]?.id ?? null, existing: true }
      }
      if (existing.some(item => item.status === 'rejected')) {
        return { collaborationId: collab.id, status: current.status, pending: 'coordination.conclusion-rejected' }
      }
      let conclusion
      try {
        const goalEvidence = `goal:${goal.id}`
        const evidenceRefs = new Set([goalEvidence])
        const deliverables = []
        for (const task of plan.tasks ?? []) {
          if (['stopped', 'obsolete'].includes(task.status)) continue
          for (const output of task.requiredOutputs ?? []) {
            const ticketRef = task.ticketId ? `ticket:${task.ticketId}` : ''
            const artifactRef = (task.evidenceRefs ?? []).find(ref => /^(artifact:|ticket:)/.test(String(ref))) ?? ''
            const evidenceRef = ticketRef || artifactRef
            if (!evidenceRef) continue
            evidenceRefs.add(evidenceRef)
            deliverables.push({ taskId: task.id, output, evidenceRef })
          }
        }
        conclusion = await this.coordination.submitConclusion(collab.id, {
          planId: plan.id,
          summary: `目标完成收口：${goal.objective ?? goal.id}${goal.endpoint ? `（终点 ${goal.endpoint}）` : ''}`,
          confirmed: [`目标状态 done${goal.endpoint ? `，终点 ${goal.endpoint}` : ''}`],
          verification: [`目标 ${goal.id} 已完成，协同与任务记录保留`],
          evidenceRefs: [...evidenceRefs],
          ...(deliverables.length ? { deliverables } : {}),
        }, { actor })
      } catch (error) {
        if (error?.httpStatus === 409 && error.i18n?.code) {
          return { collaborationId: collab.id, status: current.status, pending: error.i18n.code }
        }
        throw error
      }
      if (policy.autoAcceptConclusion === true) {
        try {
          await this.coordination.decideConclusion(collab.id, conclusion.id, {
            accept: true, note: '按协同策略自动验收', actor,
          })
        } catch (error) {
          if (error?.httpStatus === 409 && error.i18n?.code !== 'coordination.conclusion-decided') {
            return { collaborationId: collab.id, status: current.status, pending: error.i18n?.code }
          }
          if (error?.i18n?.code !== 'coordination.conclusion-decided') throw error
        }
        current = this.coordination.collaborationView(collab.id)
      }
      return { collaborationId: collab.id, status: current.status, conclusionId: conclusion.id }
    }
    if (goal.state === 'blocked') {
      const blockedKey = `goal-blocked:${goalId}`
      const before = this.coordination.collaborationView(collab.id)
      if (!(before.events ?? []).some(event => event.kind === 'workflow.goal.blocked' && event.mergeKey === blockedKey)) {
        await this.coordination.recordEvent(collab.id, {
          kind: 'workflow.goal.blocked',
          payload: { goalId, state: 'blocked', blockReason: goal.blockReason ?? null },
          source: source || 'goal', mergeKey: blockedKey,
        })
      }
      if (!['preparing', 'active'].includes(collab.status)) {
        return { collaborationId: collab.id, status: collab.status, noop: true }
      }
      await this.coordination.setStatus(collab.id, {
        status: 'paused', note: `目标 ${goalId} 已阻塞：协同暂停并保留现场`, actor,
      })
      return { collaborationId: collab.id, status: 'paused' }
    }
    if (goal.stopped === true) {
      if (!['preparing', 'active'].includes(collab.status)) {
        return { collaborationId: collab.id, status: collab.status, noop: true }
      }
      await this.coordination.setStatus(collab.id, {
        status: 'paused', note: `目标 ${goalId} 已停止：协同暂停并保留现场`, actor,
      })
      return { collaborationId: collab.id, status: 'paused' }
    }
    return null
  }

  async runCollaborationCoordinator(collabId, payload = {}) {
    if (this.activeCoordinatorCalls.has(collabId)) {
      throw coordinationError(409, '协调者仍在运行', { code: 'coordination.coordinator-busy' })
    }
    this.activeCoordinatorCalls.add(collabId)
    try { return await this._runCollaborationCoordinator(collabId, payload) }
    finally { this.activeCoordinatorCalls.delete(collabId) }
  }

  async _runCollaborationCoordinator(collabId, payload) {
    const actor = this.goalActor()
    let raw = this.coordination.collaborationView(collabId)
    this.checkCollaborationStart(raw)
    if (raw.coordinatorUnavailable) {
      throw coordinationError(409, '协调者不可用：先替换/恢复协调者，不能运行协调者', { code: 'coordination.coordinator-unavailable' })
    }
    if (!raw.coordinatorInstanceId) throw coordinationError(409, '协同没有协调者实例', { code: 'coordination.coordinator-missing' })
    let detail = this.coordinationDetail(collabId)
    if (!detail.runningWakeup) {
      if (!(detail.pendingEvents?.length)) {
        await this.coordination.recordEvent(collabId, {
          kind: 'coordinator.run.requested',
          payload: { reason: this._coordText(payload.reason) || '面板请求协调者模型处理' },
          source: actor?.id ?? 'local-operator',
          mergeKey: `run-request:${Date.now()}`,
        })
      }
      detail = await this.wakeCollaborationCoordinator(collabId, { reason: this._coordText(payload.reason) || '协调者模型处理', _noAutoRun: true })
    }
    const wakeup = detail.runningWakeup
    if (!wakeup) throw coordinationError(409, '没有可用的协调者唤醒任务', { code: 'coordination.no-running-wakeup' })
    const coordinator = detail.coordinator
    if (!coordinator) throw coordinationError(409, '协同没有协调者实例', { code: 'coordination.coordinator-missing' })
    if (coordinator.roleStatus !== 'active') {
      const code = coordinator.roleStatus === 'disabled' ? 'roles.role-disabled' : coordinator.roleStatus === 'removed' ? 'roles.role-removed' : 'roles.role-not-active'
      throw roleError(409, `协调岗位当前为 ${coordinator.roleStatus}，不能运行协调者`, { code })
    }
    const localTeam = Boolean(raw.parent?.helpKey)
    const backend = localTeam ? (coordinator.backend ?? 'dsh') : 'dsh'
    if (backend==='dsh' && !this.deps.runWorker && !this.ctx?.get?.('agents') && !this.ctx?.agents) {
      throw coordinationError(503, '协调者 worker 不可用：宿主 agents 服务未就绪', { code: 'coordination.worker-unavailable' })
    }
    const loaded = this.readConfig?.() ?? { config: {} }
    const config = loaded.config ?? {}
    const goal = this._coordGoal(raw.goalId)
    const repoId = this._coordText(payload.repoId) || goal?.repo || config.defaultRepo
    const repo = configRepos(config).find(item => item.id === repoId)
    const cwd = repo?.repo || this.stateDir
    const roles = [...this._coordRoleMap().values()]
    let workflowNodes = []
    if (goal?.workflowRef) {
      try {
        const store = await this.goals.workflowFor(goal)
        const workflowState = store?.ensureLoaded?.() ?? store?.state
        workflowNodes = Array.isArray(workflowState?.nodes) ? workflowState.nodes : []
      } catch { /* workflow view unavailable: coordinator still sees collaboration plan */ }
    }
    if(localTeam && detail.currentPlan) {
      detail={...detail,currentPlan:{...detail.currentPlan,tasks:detail.currentPlan.tasks.map(t=>({...t,
        report:String(this.state.tickets[t.ticketId]?.links?.report?.text??'').slice(0,2400)}))}}
    }
    const { systemPrompt, task } = buildCoordinatorRunInput({ collab: detail, goal,
      roles:localTeam ? roles.filter(r=>this._localTeamRoles(raw).includes(r.id)) : roles, workflowNodes })
    const hold = activeQuota(this.state, backend)
    if (hold && payload._scheduled) throw coordinationError(409, quotaMessage(hold), { code: 'coordination.backend-quota' })
    const worker = backend==='dsh' ? this.deps.runWorker ?? (await import('./worker.js')).runWorker
      : this.deps.runCliWorker ?? (await import('./worker-cli.js')).runCliWorker
    const coordinatorActor = { kind: 'coordinator', id: coordinator.id, name: coordinator.name, source: 'coordinator-worker' }
    const startedAt = new Date().toISOString()
    const run = {
      id: recordId('run'), kind: 'coordinator', collaborationId: collabId, taskId: wakeup.instanceTaskId ?? null,
      backend: coordinator.backend ?? null, model: coordinator.effectiveBrief?.model ?? coordinator.model ?? null,
      status: 'running', startedAt, trigger: 'collaboration', cwd,
    }
    const progressBefore = this.coordination.progressEpoch(collabId)
    let invoked = false
    await this.roles.instanceAction(coordinator.id, 'run.record', { run }, { actor: coordinatorActor })
    let result
    try {
      this.checkCollaborationStart(this.coordination.collaborationView(collabId))
      result = await withCollaborationRun(this, { collaborationId: collabId, instanceId: coordinator.id },
        'wake:' + wakeup.id, 'coordinator', () => {
        invoked = true
        return worker({
        backend, assistance:'coordinator',
        ctx: this.ctx,
        cwd,
        systemPrompt,
        task,
        ...(coordinator.effectiveBrief?.model ?? coordinator.model ? { model: coordinator.effectiveBrief?.model ?? coordinator.model } : {}),
        log: line => this.log(`coordinator ${collabId}: ${line}`),
      })
      })
    } catch (error) {
      result = { text: '', error: this.errorText(error), timedOut: false, toolCalls: [], sessionId: null }
    }
    const quota = result?.quota ?? quotaFailure(result?.error)
    if (quota) {
      result.error = quotaMessage(rememberQuota(this.state, 'dsh', quota))
    } else if (hold && invoked && !result?.error && !result?.timedOut && hold === this.state.backendQuotas?.dsh) {
      delete this.state.backendQuotas.dsh
    }
    if (quota || hold) await this.state.atomic?.(() => {})
    const text = String(result?.text ?? '')
    const failed = Boolean(result?.error) || result?.timedOut === true
    const finishedAt = new Date().toISOString()
    const usage = result?.usage && typeof result.usage === 'object' ? result.usage : undefined
    const finishedRun = {
      ...(quota ? { stopReason: 'backend_quota', quotaWait: quota } : {}),
      ...run, status: failed ? 'failed' : 'succeeded', finishedAt, endedAt:finishedAt,
      ...(result?.sessionId ? { sessionId: result.sessionId } : {}),
      ...(result?.timedOut ? { timedOut: true } : {}),
      ...(result?.error ? { error: String(result.error).slice(0, 1000) } : {}),
      ...(usage ? { usage } : {}),
      ...(Array.isArray(result?.toolCalls) ? { toolCalls: result.toolCalls.slice(0, 40) } : {}),
      summary: text.slice(0, 2000),
    }
    await this.roles.instanceAction(coordinator.id, 'run.record', { run: finishedRun }, { actor: coordinatorActor })
    if (wakeup.instanceTaskId) {
      await this.roles.instanceAction(coordinator.id, 'task.update', {
        taskId: wakeup.instanceTaskId,
        status: failed ? 'failed' : 'succeeded',
        evidenceRefs: [`run:${run.id}`],
      }, { actor: coordinatorActor }).catch(() => {})
    }
    const parsed = failed ? null : parseCoordinatorOutput(text)
    let action = parsed?.action ?? 'note'
    let planId
    let conclusionId
    let messageId
    let actionError
    let lateReason = ''
    if (failed) {
      action = 'failed'
      await this.coordination.finishWakeup(collabId, wakeup.id, {
        note: `协调者运行失败：${result?.error ?? (result?.timedOut ? '超时' : '未知错误')}`, actor: coordinatorActor,
      })
      await this.coordination.recordEvent(collabId, {
        kind: 'coordinator.run-failed',
        payload: { runId: run.id, error: result?.error ?? (result?.timedOut ? 'timeout' : 'failed') },
        source: coordinator.id,
        mergeKey: `run-failed:${wakeup.id}`,
      })
    } else {
      // A model turn can finish after the collaboration was stopped/paused, closed, or moved to another plan revision.
      // Archive the late result instead of applying it: stopping must not be undone by work that was already in flight.
      const current = this.coordination.collaborationView(collabId)
      if (current.status === 'closed') lateReason = 'closed'
      else if (parsed?.action !== 'note') {
        if (!['preparing', 'active'].includes(current.status)) lateReason = current.status === 'paused' ? 'paused' : 'inactive'
        else {
          const goalNow = this._coordGoal(current.goalId)
          if (!goalNow || goalNow.stopped || goalNow.state !== 'active') lateReason = 'goal-inactive'
          else if (Number(current.currentPlanRevision ?? 0) !== Number(detail.currentPlanRevision ?? 0)) lateReason = 'plan-changed'
        }
      }
      if (lateReason) {
        action = 'late'
        const body = `协调者运行结果到达时协同不可应用（${lateReason}）：${text.trim() || '（无文本）'}`
        if (lateReason !== 'closed') {
          const saved = await this.coordination.addMessage(collabId, {
            fromInstanceId: coordinator.id, kind: 'note', body, clientId: `coordinator-run:${run.id}:late`,
          }, { actor: coordinatorActor }).catch(() => null)
          if (saved?.id) messageId = saved.id
        }
        await this.coordination.finishWakeup(collabId, wakeup.id, {
          note: `迟到结果未应用（${lateReason}）：${text.slice(0, 500) || '协调者模型没有返回文本'}`,
          actor: coordinatorActor,
        })
      } else {
        if (parsed?.action === 'plan') {
          try {
            const proposed = await this.proposeCollaborationPlan(collabId, {
              ...parsed,
              provenance: {
                source: 'coordination', collaborationId: collabId,
                coordinatorInstanceId: coordinator.id, coordinatorRunId: run.id,
                reason: parsed.rationale || parsed.summary || '',
                usage: usage ?? null,
              },
            })
            planId = proposed?.proposedPlan?.id ?? proposed?.currentPlan?.id
          } catch (error) {
            actionError = this.errorText(error)
            const note = `协调者计划提案未被接受：${actionError}`
            const saved = await this.coordination.addMessage(collabId, {
              fromInstanceId: coordinator.id, kind: 'note', body: note, clientId: `coordinator-run:${run.id}`,
            }, { actor: coordinatorActor }).catch(() => null)
            messageId = saved?.id
          }
        } else if (parsed?.action === 'conclusion') {
          try {
            const conclusion = await this.coordination.submitConclusion(collabId, { ...teamConclusion(this,raw,parsed), planId: detail.currentPlanId }, { actor: coordinatorActor })
            conclusionId = conclusion.id
          } catch (error) {
            actionError = this.errorText(error)
            const note = `协调者结论包未被接受：${actionError}`
            const saved = await this.coordination.addMessage(collabId, {
              fromInstanceId: coordinator.id, kind: 'note', body: note, clientId: `coordinator-run:${run.id}`,
            }, { actor: coordinatorActor }).catch(() => null)
            messageId = saved?.id
          }
        } else {
          const body = parsed?.message || text.trim() || '协调者模型没有返回文本或可解析的 JSON 动作。'
          const saved = await this.coordination.addMessage(collabId, {
            fromInstanceId: coordinator.id, kind: 'note', body, clientId: `coordinator-run:${run.id}`,
          }, { actor: coordinatorActor }).catch(() => null)
          messageId = saved?.id
        }
        await this.coordination.finishWakeup(collabId, wakeup.id, {
          note: actionError ? `模型动作无效：${actionError}` : (text.slice(0, 500) || '协调者模型处理完成'),
          actor: coordinatorActor,
        })
        if(localTeam && !planId && !conclusionId && (!raw.currentPlanId || raw.plans.find(p=>p.id===raw.currentPlanId)?.tasks.every(t=>t.status==='succeeded'))) {
          const key='local-repair:'+(raw.currentPlanId??'initial')
          if(!raw.events.some(e=>e.mergeKey===key)) await this.coordination.recordEvent(collabId,{
            kind:'local.repair',mergeKey:key,source:'host',payload:{reason:actionError||'请按协议提交计划或带证据的结论'}
          })
        }
        if (conclusionId) {
          const rawNow = this.coordination.collaborationView(collabId)
          if (rawNow.policy?.autoAcceptConclusion === true) {
            await this.coordination.decideConclusion(collabId, conclusionId, {
              accept: true, note: '按协同策略自动验收', actor: coordinatorActor,
            }).catch(() => {})
          }
        }
      }
    }
    if (invoked) {
      await this.coordination.noteRunOutcome(collabId, {
        runId: run.id, kind: 'coordinator', beforeEpoch: progressBefore,
      }).catch(error => this.log(`coordination no-progress note failed ${collabId}: ${this.errorText(error)}`))
    }
    return {
      ...this.coordinationDetail(collabId),
      coordinatorRun: {
        runId: run.id, status: finishedRun.status, action: actionError ? 'invalid' : action,
        ...(lateReason ? { lateReason } : {}),
        ...(usage ? { usage } : {}),
        ...(planId ? { planId } : {}),
        ...(conclusionId ? { conclusionId } : {}),
        ...(messageId ? { messageId } : {}),
        ...(actionError ? { error: actionError } : {}),
        ...(failed ? { error: result?.error ?? (result?.timedOut ? 'timeout' : 'failed') } : {}),
      },
    }
  }

  async resolveCollaborationMessage(collabId, messageId, payload = {}) {
    const actor = this.goalActor()
    await this.coordination.resolveMessage(collabId, messageId, {
      resolutionNote: payload.resolutionNote ?? payload.note ?? '', actor, instanceId: payload.instanceId,
    })
    return this.coordinationDetail(collabId)
  }

  async _deliverTargetedMessage(collabId, messageId, instanceId, { actor = null } = {}) {
    const rawCollab = this.coordination.collaborationView(collabId)
    const message = this.coordination.state.messages.find(item => item.id === messageId && item.collaborationId === collabId)
    if (!message) throw coordinationError(404, `未知交流：${messageId}`, { code: 'coordination.message-unknown', values: { id: String(messageId ?? '') } })
    const receipt = (message.receipts ?? []).find(item => item.instanceId === instanceId)
    if (!message.toInstanceId || !receipt || instanceId !== message.toInstanceId) {
      throw coordinationError(409, '只有定向消息的接收实例可接收投递', {
        code: 'coordination.message-reader-mismatch', values: { instance: String(instanceId ?? ''), message: String(messageId ?? '') },
      })
    }
    if (receipt.deliveryStatus === 'delivered' || receipt.deliveredAt) return { changed: false, delivered: true }
    const instance = this.roles.allInstances().find(item => item.id === instanceId)
    let failure = ''
    if (!instance) failure = 'unknown-instance'
    else if (['exited', 'needs-reassignment'].includes(instance.status)) failure = `instance-${instance.status}`
    else if (instance.scope?.goalId && instance.scope.goalId !== rawCollab.goalId) failure = 'scope-mismatch'
    else if (instance.scope?.collaborationId !== collabId) failure = 'collaboration-mismatch'
    if (failure) {
      const outcome = await this.coordination.recordDeliveryOutcome(collabId, messageId, instanceId, {
        delivered: false, error: failure, actor,
      })
      return { changed: outcome.changed, delivered: false }
    }
    const outcome = await this.coordination.recordDeliveryOutcome(collabId, messageId, instanceId, {
      delivered: true, actor, at: (Number(receipt.deliveryAttempts) || 0) === 0 ? String(message.at ?? '') : '',
    })
    return { changed: outcome.changed, delivered: true }
  }

  async readCollaborationMessage(collabId, payload = {}) {
    const actor = this.goalActor()
    await this.coordination.markMessageRead(collabId, payload.messageId, { instanceId: payload.instanceId, actor })
    return this.coordinationDetail(collabId)
  }

  async retryCollaborationMessage(collabId, payload = {}) {
    const actor = this.goalActor()
    const message = this.coordination.state.messages.find(item => item.id === payload.messageId && item.collaborationId === collabId)
    if (!message) throw coordinationError(404, `未知交流：${payload.messageId}`, { code: 'coordination.message-unknown', values: { id: String(payload.messageId ?? '') } })
    const who = this._coordText(payload.instanceId)
    if (!message.toInstanceId || !who || who !== message.toInstanceId) {
      throw coordinationError(409, '只有原定向接收实例可以重试投递', {
        code: 'coordination.message-reader-mismatch', values: { instance: who, message: String(payload.messageId ?? '') },
      })
    }
    const receipt = (message.receipts ?? []).find(item => item.instanceId === who)
    if (receipt && (receipt.deliveryStatus === 'delivered' || receipt.deliveredAt)) return this.coordinationDetail(collabId)
    const outcome = await this._deliverTargetedMessage(collabId, message.id, who, { actor })
    if (outcome.delivered) await this._maybeAutoWakeCoordinator(collabId, actor)
    return this.coordinationDetail(collabId)
  }

  async listCollaborationMessages(collabId, payload = {}) {
    const detail = this.coordinationDetail(collabId)
    const instanceId = this._coordText(payload.instanceId)
    const direction = this._coordText(payload.direction) || 'all'
    if (!['all', 'sent', 'received'].includes(direction)) {
      throw coordinationError(400, `未知消息查询方向：${direction}`, { code: 'coordination.message-direction-invalid', values: { direction } })
    }
    let messages = detail.messages ?? []
    if (instanceId) {
      messages = messages.filter(item => direction === 'sent'
        ? item.fromInstanceId === instanceId
        : direction === 'received'
          ? (item.toInstanceId === instanceId || (item.receipts ?? []).some(receipt => receipt.instanceId === instanceId))
          : (item.fromInstanceId === instanceId || item.toInstanceId === instanceId))
    } else if (direction !== 'all') {
      messages = messages.filter(item => direction === 'sent' ? Boolean(item.fromInstanceId) : Boolean(item.toInstanceId))
    }
    return { ...detail, messages }
  }

  async backfillCollaborationMessages(collabId, payload = {}) {
    const backfill = await this.coordination.backfillMessages(collabId, { fromSeq: payload.fromSeq, toSeq: payload.toSeq,
      cursor: payload.cursor, limit: payload.limit })
    return { ...this.coordinationDetail(collabId), backfill }
  }

  async readCollaborationMessagePage(collabId, payload = {}) {
    return this.coordination.messagePage(collabId, { messageId: payload.messageId, cursor: payload.cursor, limit: payload.limit })
  }

  async dispatchCollaborationTask(collabId, taskId, payload = {}, { peer = null } = {}) {
    return withTaskLock(collaborationTaskLockKey(collabId, taskId),
      () => this._dispatchCollaborationTaskLocked(collabId, taskId, payload, { peer }))
  }

  async _dispatchCollaborationTaskLocked(collabId, taskId, payload = {}, { peer = null } = {}) {
    const actor = this._actorForPeer(peer)
    const rawCollab = this.coordination.collaborationView(collabId)
    this.checkCollaborationStart(rawCollab)
    const plan = rawCollab.plans.find(item => item.id === rawCollab.currentPlanId)
    if (!plan) throw coordinationError(409, '协同还没有已采纳计划', { code: 'coordination.no-adopted-plan' })
    const task = plan.tasks.find(item => item.id === taskId)
    if (!task) throw coordinationError(404, `计划中没有任务：${taskId}`, { code: 'coordination.task-unknown', values: { id: String(taskId ?? '') } })
    const blockedCycles = this._waitCycleBlocked(rawCollab, taskId)
    if (blockedCycles?.length) {
      throw coordinationError(409, `任务 ${taskId} 位于等待链上：先解除互等再派发`,
        { code: 'coordination.wait-cycle-blocked', values: { count: '1' } })
    }
    if (task.ticketId) {
      throw coordinationError(409, `任务 ${taskId} 已关联工单 ${task.ticketId}：不能重复派发`,
        { code: 'coordination.task-already-dispatched', values: { task: taskId, ticket: task.ticketId } })
    }
    if (this._taskWorkflowManaged(task, rawCollab)) {
      throw coordinationError(409, `任务 ${taskId} 归属工作流节点派发：不能单独建单，请由工作流控制器派发`,
        { code: 'coordination.task-workflow-managed', values: { task: taskId } })
    }
    if (!['ready', 'planned'].includes(task.status)) {
      throw coordinationError(409, `任务 ${taskId} 当前为 ${task.status}，只有就绪任务能派发工单`,
        { code: 'coordination.task-not-ready', values: { task: taskId, status: String(task.status) } })
    }
    const byId = new Map((plan.tasks ?? []).map(item => [item.id, item]))
    const openDeps = (task.dependsOn ?? []).filter(dep => !coordinationDependencySatisfied(byId.get(dep)))
    if (openDeps.length) {
      throw coordinationError(409, `任务 ${taskId} 的前置任务尚未完成：${openDeps.join('、')}`,
        { code: 'coordination.task-dependencies-open', values: { task: taskId, deps: openDeps.join(', ') } })
    }
    if (!task.instanceId) throw coordinationError(409, `任务 ${taskId} 还没有执行实例`, { code: 'coordination.task-assignee-required', values: { task: taskId } })
    const instance = this.roles.instanceDetail(task.instanceId, this.roleRuntime())
    if (!instance || ['exited', 'needs-reassignment'].includes(instance.status)) {
      throw roleError(409, `实例 ${task.instanceId} 当前不能承接工单执行`, { code: 'roles.instance-state-invalid' })
    }
    if (instance.roleStatus !== 'active') {
      const code = instance.roleStatus === 'disabled' ? 'roles.role-disabled' : instance.roleStatus === 'removed' ? 'roles.role-removed' : 'roles.role-not-active'
      throw roleError(409, `岗位 ${instance.roleId} 当前为 ${instance.roleStatus}，不能派发任务`, { code })
    }
    const collabDeliverable = frozenCollabDeliverable(instance)
    if(rawCollab.parent?.helpKey && (collabDeliverable!=='report'
      || !this._localTeamRoles(rawCollab).includes(instance.roleId) || instance.id===rawCollab.coordinatorInstanceId))
      throw coordinationError(409,'协同范围或授权已变化')
    const collabConstraints = [
      ...(Array.isArray(task.requiredOutputs) ? task.requiredOutputs : []),
      ...(Array.isArray(task.requiredArtifacts) ? task.requiredArtifacts : []),
    ]
    const collabInputs = {
      ...ticketGuardInputsFromTicket(task, { deliverable: collabDeliverable, constraints: collabConstraints }),
      structured: true,
    }
    const currentGuard = evaluateRoleGuard({
      ...(guardAuthorityFromInstance(instance, null) ?? {}),
      bound: true,
      ...collabInputs,
      ...(rawCollab.parent?.helpKey ? { managedRole: true, fixedRole: 'specialist' } : {}),
      decision: task.dispatchGuard?.decision && task.dispatchGuard?.snapshot?.snapshotDigest === task.dispatchGuard.decision.snapshotDigest
        ? task.dispatchGuard.decision : null,
    })
    const collabGuard = { ...currentGuard, inputs: collabInputs }
    collabGuard.inputs = collabInputs
    if (collabGuard.status !== 'allowed') {
      const prior = task.dispatchGuard
      const same = prior?.status === collabGuard.status
        && prior?.snapshot?.snapshotDigest === collabGuard.snapshot?.snapshotDigest
        && (prior?.decision?.id ?? '') === (collabGuard?.decision?.id ?? '')
      if (!same) {
        const message = guardMessage(collabGuard)
        const i18nCode = collabGuard.reasonCode ? GUARD_ERROR_I18N[collabGuard.reasonCode] : ''
        await this.coordination.updateTask(collabId, taskId, {
          status: 'waiting',
          waitingReason: message,
          dispatchGuard: collabGuard,
          roleGuardLog: [...(task.roleGuardLog ?? []), {
            at: new Date().toISOString(), kind: 'verdict', status: collabGuard.status,
            reasonCode: collabGuard.reasonCode, conflictPoints: collabGuard.conflictPoints ?? [],
            snapshot: collabGuard.snapshot, detail: message,
            ...(i18nCode ? { detailI18n: { code: i18nCode, values: guardI18nValues(collabGuard) } } : {}),
          }].slice(-20),
        }, { actor: null })
      }
      return {
        ...this.coordinationDetail(collabId),
        dispatchBlocked: collabGuard.status,
        dispatchGuard: collabGuard,
        code: collabGuard.reasonCode,
        error: guardError(collabGuard),
        dispatchScheduled: false,
      }
    }
    const loaded = this.readConfig?.() ?? { config: {} }
    const config = loaded.config ?? {}
    const goal = this._coordGoal(rawCollab.goalId)
    const repoId = this._coordText(payload.repoId) || goal?.repo || config.defaultRepo
    const brief = instance.effectiveBrief ?? {}
    const body = [
      `协同：${rawCollab.id} · 计划 ${plan.id} r${plan.revision} · 任务 ${task.id}`,
      `目标：${goal?.objective ?? rawCollab.objective ?? ''}`,
      `执行实例：${instance.name} (${instance.id}) · 岗位：${instance.role?.name ?? instance.roleId} v${instance.roleVersion}`,
      `岗位职责：${brief.responsibilities ?? ''}`,
      `任务：${task.title}`,
      rawCollab.parent?.helpKey ? '仅只读调查。每项必需产物按原名逐条给出发现和引用，引用须列入 evidenceRefs。只输出 JSON {"answer":"结论","evidenceRefs":["文件:行号"],"outputs":[{"output":"产物原名","finding":"发现","evidenceRef":"文件:行号"}]}。独立复核须另加 verdict (pass/fail) 和 checkedTickets (已核验工单ID数组)。' : '',
      ...(rawCollab.parent?.helpKey ? (task.dependsOn??[]).map(id=>byId.get(id)).map(dep=>
        '前置工单证据 '+dep.ticketId+' '+String(this.state.tickets[dep.ticketId]?.links?.report?.text??'').slice(0,3500)) : []),
      task.description ? `任务说明：${task.description}` : '',
      task.requiredOutputs?.length ? `必需产物：${task.requiredOutputs.join('；')}` : '',
      ...(task.dependsOn ?? []).map(dep => byId.get(dep)).filter(item => item.status !== 'succeeded')
        .map(item => `前置任务 ${item.id} 已取消，理由：${item.cancellationReason}；影响：${item.cancellationImpact}`),
      task.inputVersion ? `输入版本：${task.inputVersion}` : '',
      `有效执行说明边界：${brief.dataScope ?? ''}`,
    ].filter(Boolean).join('\n')
    const ticket = await injectTicket({
      engine: this,
      title: task.title.slice(0, 160),
      body,
      channelId: goal?.chatId,
      repoId,
      fromUid: 'panel',
      goalId: rawCollab.goalId,
      route: { deliverable: collabDeliverable },
    })
    const collaborationLink = {
      ...(rawCollab.parent?.helpKey ? {localTeam:true,outputProtocol:1,
        helpCheckpoint:this._workflowNodesForGoal(rawCollab.goalId).find(n=>n.id===rawCollab.parent.nodeId)?.assistance?.checkpoint} : {}),
      collaborationId: rawCollab.id, planId: plan.id, taskId: task.id,
      ...(task.instanceTaskId ? {instanceTaskId:task.instanceTaskId} : {}),
      instanceId: instance.id, roleId: instance.roleId, roleVersion: instance.roleVersion,
    }
    const transferredGuard = {
      ...collabGuard,
      inputs: collabInputs,
      ...(task.dispatchGuard?.decision && task.dispatchGuard?.snapshot?.snapshotDigest === task.dispatchGuard.decision.snapshotDigest
        ? { decision: task.dispatchGuard.decision } : {}),
      ticketDigest: guardTicketDigest(ticket, collabDeliverable, collabConstraints),
    }
    await this.state.atomic(doc => {
      const storedTicket = doc.tickets?.[ticket.id]
      if (storedTicket) {
        storedTicket.collaboration = collaborationLink
        if (collaborationLink.localTeam) storedTicket.requiredOutputs = [...collabConstraints]
        storedTicket.roleGuard = transferredGuard
        if (!storedTicket.dispatchGuard || storedTicket.dispatchGuard.status !== 'allowed') storedTicket.dispatchGuard = transferredGuard
      }
    })
    Object.assign(ticket, { collaboration: collaborationLink, roleGuard: transferredGuard,
      ...(collaborationLink.localTeam ? { requiredOutputs: [...collabConstraints] } : {}) })
    await this.coordination.updateTask(collabId, taskId, { ticketId: ticket.id }, { actor })
    if (task.instanceTaskId) {
      await this.roles.instanceAction(task.instanceId, 'task.update', {
        taskId: task.instanceTaskId, ticketId: ticket.id,
      }, { actor }).catch(() => {})
    }
    const executorEnabled = config.executor?.enabled === true
    const paused = config.paused === true || config.pausedDispatch === true
    let dispatchScheduled = false
    let dispatchSkipped
    if (payload.run !== false) {
      if (!executorEnabled) dispatchSkipped = 'executor-disabled'
      else if (paused) dispatchSkipped = 'paused'
      else if (poolFull(poolStatus({ engine: this, goalId: rawCollab.goalId, config, collab: rawCollab }))) {
        dispatchSkipped = 'pool-full'
      }
      else {
        this.dispatchQueue = this.autoExecute([ticket.id], { trigger: 'collaboration' })
          .then(async ids => {
            try { await this.collaborationTick() } catch (error) { this.log(`collaboration tick failed: ${this.errorText(error)}`) }
            return ids
          })
          .catch(error => this.log(`collaboration task ${taskId} dispatch failed: ${this.errorText(error)}`))
        dispatchScheduled = true
      }
    }
    return {
      ...this.coordinationDetail(collabId),
      dispatchedTicket: ticket,
      dispatchScheduled,
      ...(dispatchSkipped ? { dispatchSkipped } : {}),
    }
  }

  /**
   * Resolve a role-guard block: confirm a read-only task to continue under the frozen read-only brief, or reassign
   * a rejected/blocked task to an enabled writable instance. Decisions are idempotent per requestId and CAS-bound
   * to the recorded input and brief snapshot.
   */
  async resolveRoleGuardDecision(payload = {}) {
    const actor = this.goalActor()
    const rawType = String(payload.targetType ?? payload.subjectKind ?? payload.kind ?? '').trim()
    const targetType = ['ticket', 'tickets'].includes(rawType) ? 'ticket'
      : ['workflow-node', 'workflow', 'node'].includes(rawType) ? 'workflow-node'
        : ['coordination-task', 'collaboration-task', 'task'].includes(rawType) ? 'coordination-task' : ''
    const action = String(payload.action ?? '').trim()
    const reason = String(payload.reason ?? '').trim()
    const requestId = String(payload.requestId ?? '').trim()
    const targetInstanceId = String(payload.targetInstanceId ?? payload.reassignInstanceId ?? '').trim()
    if (!targetType) throw guardActionError(GUARD_CODES.decisionInvalid, '未知的守卫决定目标类型')
    if (!['confirm_readonly', 'reassign'].includes(action) && !(targetType === 'workflow-node' && action === 'recheck')) {
      throw guardActionError(GUARD_CODES.decisionInvalid, '守卫决定动作必须为 confirm_readonly、reassign 或工作流节点 recheck')
    }
    if (!reason) throw guardActionError(GUARD_CODES.decisionInvalid, '请填写决定理由')
    if (!requestId) throw guardActionError(GUARD_CODES.decisionInvalid, '缺少幂等请求编号 requestId')
    if (action === 'reassign' && !targetInstanceId) throw guardActionError(GUARD_CODES.reassignInvalid, '改派必须指定可写的目标实例')
    const ticketId = String(payload.ticketId ?? payload.id ?? payload.subjectId ?? '').trim()
    const goalId = String(payload.goalId ?? '').trim()
    const nodeId = String(payload.nodeId ?? '').trim()
    const collaborationId = String(payload.collaborationId ?? payload.collabId ?? '').trim()
    const taskId = String(payload.taskId ?? '').trim()
    const expectedSnapshot = payload.expectedSnapshot === undefined || payload.expectedSnapshot === null ? '' : String(payload.expectedSnapshot)
    const expectedRevision = payload.expectedRevision === undefined || payload.expectedRevision === null ? null : Number(payload.expectedRevision)
    const inputHash = createHash('sha256').update(JSON.stringify({
      targetType, action, reason, targetInstanceId, expectedSnapshot, expectedRevision,
      ticketId, goalId, nodeId, collaborationId, taskId,
    })).digest('hex')
    const now = () => new Date().toISOString()
    const checkExpectations = (guard, revision) => {
      if (expectedSnapshot && expectedSnapshot !== String(guard?.snapshot?.snapshotDigest ?? '')) {
        throw guardActionError(GUARD_CODES.snapshotStale, '守卫依据已变化，请刷新后重新审阅')
      }
      if (expectedRevision !== null && expectedRevision !== Number(revision ?? 0)) {
        throw guardActionError(GUARD_CODES.snapshotStale, '守卫记录修订已变化，请刷新后重新审阅', { expected: String(expectedRevision), current: String(revision ?? 0) })
      }
    }
    const priorReplay = (decisions, guard) => {
      const list = Array.isArray(decisions) ? decisions : []
      let existing = list.find(item => item?.requestId === requestId)
      if (!existing && guard?.decision?.requestId === requestId) existing = guard.decision
      if (!existing) return null
      if (existing.inputHash !== inputHash) throw guardActionError(GUARD_CODES.requestConflict, '同一 requestId 已用于不同内容的守卫决定')
      return existing
    }
    const resolveReassignTarget = (targetScope = {}) => {
      if (action !== 'reassign') return null
      const instance = this.roles?.allInstances?.().find(item => item?.id === targetInstanceId) ?? null
      if (!instance || ['exited', 'needs-reassignment'].includes(instance.status)) {
        throw guardActionError(GUARD_CODES.reassignInvalid, `改派目标实例不可用：${targetInstanceId}`)
      }
      const roleStatus = this.roles.instanceDetail ? this.roles.instanceDetail(targetInstanceId)?.roleStatus : instance.roleStatus
      if (roleStatus !== 'active') {
        throw guardActionError(GUARD_CODES.reassignInvalid, `改派目标岗位未启用：${instance.roleId}`)
      }
      if (!isWritableRoleBrief(instance.effectiveBrief)) {
        throw guardActionError(GUARD_CODES.reassignInvalid, `改派目标不是可写岗位/实例：${instance.name ?? targetInstanceId}`)
      }
      let config = null
      try { config = this.readConfig?.()?.config ?? null } catch { /* config unavailable in tests */ }
      const incompatible = guardReassignIncompatibility(instance, targetScope, config)
      if (incompatible) throw guardActionError(GUARD_CODES.reassignInvalid, incompatible)
      return { instance, authority: guardAuthorityFromInstance(instance, null) }
    }
    const decisionOf = (base, actionName, guard, extra = {}) => ({
      id: `rgd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      action: actionName,
      actor,
      reason,
      requestId,
      inputHash,
      snapshotDigest: guard?.snapshot?.snapshotDigest ?? '',
      snapshot: guard?.snapshot ?? null,
      previousSnapshotDigest: base?.snapshot?.snapshotDigest ?? '',
      at: now(),
      targetType,
      targetId: extra.targetId ?? '',
      ...extra,
    })

    if (targetType === 'ticket') {
      if (!ticketId) throw guardActionError(GUARD_CODES.targetUnknown, '缺少工单编号 ticketId')
      let result
      await this.state.atomic(doc => {
        const ticket = doc.tickets?.[ticketId]
        if (!ticket) throw guardActionError(GUARD_CODES.targetUnknown, `工单不存在：${ticketId}`)
        const guard = ticket.dispatchGuard
        const replayed = priorReplay(ticket.roleGuardDecisions, guard)
        if (replayed) {
          result = { replayed: true, decision: replayed, dispatchGuard: ticket.dispatchGuard, targetType, ticketId }
          return
        }
        if (!guard || guard.status === 'allowed') throw guardActionError(GUARD_CODES.decisionRequired, '该工单没有待处理的岗位守卫未决')
        checkExpectations(guard, ticket.roleGuardRevision ?? 0)
        const guardDeliverable = guard.snapshot?.deliverable || guard.inputs?.deliverable || ticket.deliverable || 'change'
        const guardConstraints = Array.isArray(guard.inputs?.constraints) ? guard.inputs.constraints : ticketGuardConstraints(ticket)
        const currentInputs = {
          ...ticketGuardInputsFromTicket(ticket, { deliverable: guardDeliverable, constraints: guardConstraints }),
          structured: guard.inputs?.structured === true || Boolean(ticket.workflow?.nodeId || ticket.collaboration),
        }
        const currentDigest = ticketContentDigest(currentInputs)
        if ((guard.ticketDigest && guard.ticketDigest !== currentDigest)
          || (guard.snapshot?.inputDigest && guard.snapshot.inputDigest !== currentDigest)) {
          throw guardActionError(GUARD_CODES.inputChanged, '工单输入已变化，请重新审阅守卫冲突')
        }
        let target = null
        if (action === 'reassign') {
          let goal = null
          try { goal = this.goals?.get?.(ticket.goalId) ?? null } catch { /* goal store optional */ }
          target = resolveReassignTarget({
            goalId: ticket.goalId ?? '',
            collaborationId: ticket.collaboration?.collaborationId ?? ticket.collaborationId ?? ticket.collabId ?? ticket.collaboration?.id ?? '',
            repoId: ticket.repoId ?? ticket.collaboration?.repoId ?? goal?.repo ?? '',
          })
        }
        let decision
        let newGuard
        const extraFields = {}
        if (action === 'confirm_readonly') {
          if (!guardCanConfirm(guard)) {
            throw guardActionError(GUARD_CODES.decisionInvalid, '当前守卫未决不支持确认按只读继续，只能改派可写岗位/实例')
          }
          const resolveAuthority = () => {
            const instances = typeof this.roles?.allInstances === 'function' ? this.roles.allInstances() : []
            const assignedId = ticket.roleGuardAssignment?.instanceId || ticket.assignedInstanceId || ticket.instanceId
              || ticket.collaboration?.instanceId || guard.snapshot?.instanceId || ''
            let instance = assignedId ? instances.find(item => item?.id === assignedId) : null
            const roleId = ticket.roleGuardAssignment?.roleId || ticket.roleId || guard.snapshot?.roleId || ''
            if (!instance && roleId) {
              const matches = instances.filter(item => item?.roleId === roleId)
              if (matches.length === 1) instance = matches[0]
            }
            if (instance) {
              let detail = null
              try { detail = typeof this.roles?.roleDetail === 'function' ? this.roles.roleDetail(instance.roleId) : null } catch { detail = null }
              return guardAuthorityFromInstance(instance, detail)
            }
            if (roleId) {
              let detail = null
              try { detail = typeof this.roles?.roleDetail === 'function' ? this.roles.roleDetail(roleId) : null } catch { detail = null }
              if (!detail) detail = builtinRoles().find(role => role.id === roleId) ?? null
              const normalized = detail ? briefFromRoleDetail(detail) : null
              if (normalized) return { ...normalized, instanceId: assignedId, roleName: normalized.brief?.name ?? '' }
            }
            return null
          }
          const authority = resolveAuthority()
          if (!authority || !authority.brief) {
            throw guardActionError(GUARD_CODES.snapshotStale, '岗位冻结说明已缺失或已失效，请重新审阅守卫冲突')
          }
          const fresh = evaluateRoleGuard({ ...authority, bound: true, ...currentInputs, decision: null })
          if (fresh.snapshot?.inputDigest !== guard.snapshot?.inputDigest) {
            throw guardActionError(GUARD_CODES.inputChanged, '工单输入已变化，请重新审阅守卫冲突')
          }
          if (fresh.snapshot?.briefDigest !== guard.snapshot?.briefDigest
            || fresh.snapshot?.snapshotDigest !== guard.snapshot?.snapshotDigest) {
            throw guardActionError(GUARD_CODES.snapshotStale, '岗位冻结说明已变化或快照不一致，请重新审阅守卫冲突')
          }
          if (fresh.status !== 'pending_human' || fresh.confirmable !== true || fresh.reviewRequired === true) {
            throw guardActionError(GUARD_CODES.decisionInvalid, '当前守卫未决不支持确认按只读继续，只能改派可写岗位/实例')
          }
          decision = decisionOf(guard, 'confirm_readonly', guard, { targetId: ticketId })
          newGuard = {
            ...guard, status: 'allowed', allowed: true, reasonCode: null, reviewRequired: false,
            decision, ignoredConflictPoints: guard.conflictPoints ?? [],
          }
        } else {
          const structuredDeliverable = ticket.workflow?.node?.deliverable ?? ticket.workflow?.deliverable ?? ticket.deliverable
          const targetDeliverable = structuredDeliverable === 'change' || structuredDeliverable === 'report'
            ? structuredDeliverable
            : frozenCollabDeliverable(target.instance)
          const fresh = evaluateRoleGuard({
            ...(target.authority ?? {}), bound: true, ...currentInputs, deliverable: targetDeliverable, decision: null,
          })
          if (fresh.status !== 'allowed') {
            throw guardActionError(GUARD_CODES.reassignInvalid, `改派目标仍无法通过守卫：${guardMessage(fresh)}`)
          }
          decision = decisionOf(guard, 'reassign', fresh, { targetId: ticketId, targetInstanceId, targetRoleId: target.instance.roleId, targetRoleVersion: target.instance.roleVersion })
          newGuard = { ...fresh, decision }
          extraFields.roleGuardAssignment = { instanceId: target.instance.id, roleId: target.instance.roleId, roleVersion: target.instance.roleVersion, at: decision.at, decisionId: decision.id }
          if (ticket.collaboration && typeof ticket.collaboration === 'object') {
            const collaboration = {
              ...ticket.collaboration,
              instanceId: target.instance.id,
              roleId: target.instance.roleId,
              roleVersion: target.instance.roleVersion,
            }
            delete collaboration.instanceTaskId
            ticket.collaboration = collaboration
          }
          if (ticket.assignedInstanceId || ticket.instanceId) ticket.assignedInstanceId = target.instance.id
        }
        ticket.dispatchGuard = newGuard
        ticket.roleGuardDecisions = [...(Array.isArray(ticket.roleGuardDecisions) ? ticket.roleGuardDecisions : []), decision].slice(-50)
        ticket.roleGuardRevision = Number(ticket.roleGuardRevision ?? 0) + 1
        ticket.roleGuardLog = [...(Array.isArray(ticket.roleGuardLog) ? ticket.roleGuardLog : []), {
          at: decision.at, kind: 'decision', status: 'allowed', action, decisionId: decision.id,
          actor, reason, snapshot: newGuard.snapshot, detail: `岗位守卫决定：${action}（${decision.id}）`,
        }].slice(-20)
        if (extraFields.roleGuardAssignment) ticket.roleGuardAssignment = extraFields.roleGuardAssignment
        appendActivity(ticket, {
          kind: 'role-guard', actorKind: 'user', from: ticket.status, to: ticket.status,
          detail: `岗位守卫决定：${action}（${decision.id}）${action === 'reassign' ? ` → ${target.instance.id}` : ''}`,
          refs: { decisionId: decision.id, snapshotDigest: newGuard.snapshot?.snapshotDigest },
        })
        result = { replayed: false, decision, dispatchGuard: newGuard, targetType, ticketId, ticket: { ...ticket } }
      })
      return result
    }

    if (targetType === 'coordination-task') {
      if (!collaborationId || !taskId) throw guardActionError(GUARD_CODES.targetUnknown, '缺少协同任务编号 collaborationId/taskId')
      const rawCollab = this.coordination.collaborationView(collaborationId)
      const plan = rawCollab.plans.find(item => item.id === rawCollab.currentPlanId)
      const task = plan?.tasks?.find(item => item.id === taskId)
      if (!task) throw guardActionError(GUARD_CODES.targetUnknown, `协同任务不存在：${taskId}`)
      const planId = plan.id
      return await withTaskLock(collaborationTaskLockKey(collaborationId, taskId), async () => {
        const currentTask = this.coordination.collaborationView(collaborationId).plans
          .find(item => item.id === planId)?.tasks?.find(item => item.id === taskId) ?? task
        const guard = currentTask.dispatchGuard
        const replayed = priorReplay(currentTask.roleGuardDecisions, guard)
        if (replayed) {
          return { replayed: true, decision: replayed, dispatchGuard: guard, targetType, collaborationId, taskId }
        }
        if (!guard || guard.status === 'allowed') throw guardActionError(GUARD_CODES.decisionRequired, '该协同任务没有待处理的岗位守卫未决')
        checkExpectations(guard, currentTask.roleGuardRevision ?? 0)
        const currentInstance = this.roles.allInstances().find(item => item.id === currentTask.instanceId)
        const currentRaw = {
          ...ticketGuardInputsFromTicket(currentTask, {
            deliverable: frozenCollabDeliverable(currentInstance),
            constraints: [
              ...(Array.isArray(currentTask.requiredOutputs) ? currentTask.requiredOutputs : []),
              ...(Array.isArray(currentTask.requiredArtifacts) ? currentTask.requiredArtifacts : []),
            ],
          }),
          structured: true,
        }
        if (guard.snapshot?.inputDigest && guardInputHash(currentRaw) !== guard.snapshot.inputDigest) {
          throw guardActionError(GUARD_CODES.inputChanged, '任务输入已变化，请重新审阅守卫冲突')
        }
        let target = null
        if (action === 'reassign') {
          let goal = null
          try { goal = this._coordGoal?.(rawCollab.goalId) ?? null } catch { /* goal lookup optional */ }
          target = resolveReassignTarget({
            goalId: rawCollab.goalId ?? '',
            collaborationId: rawCollab.id ?? collaborationId,
            repoId: rawCollab.repoId ?? goal?.repo ?? '',
          })
        }
        if (action === 'confirm_readonly') {
          if (!guardCanConfirm(guard)) {
            throw guardActionError(GUARD_CODES.decisionInvalid, '当前守卫未决不支持确认按只读继续，只能改派可写岗位/实例')
          }
          const authority = currentInstance ? guardAuthorityFromInstance(currentInstance, null) : null
          const fresh = evaluateRoleGuard({ ...(authority ?? {}), bound: true, ...currentRaw, decision: null })
          if (fresh.snapshot?.inputDigest !== guard.snapshot?.inputDigest) throw guardActionError(GUARD_CODES.inputChanged, '任务输入已变化，请重新审阅守卫冲突')
          if (fresh.snapshot?.briefDigest !== guard.snapshot?.briefDigest
            || fresh.snapshot?.snapshotDigest !== guard.snapshot?.snapshotDigest) throw guardActionError(GUARD_CODES.snapshotStale, '岗位冻结说明已变化，请重新审阅守卫冲突')
          if (fresh.status !== 'pending_human' || fresh.confirmable !== true || fresh.reviewRequired === true) {
            throw guardActionError(GUARD_CODES.decisionInvalid, '当前守卫未决不支持确认按只读继续，只能改派可写岗位/实例')
          }
          const decision = decisionOf(guard, 'confirm_readonly', guard, { targetId: taskId })
          const newGuard = { ...guard, status: 'allowed', allowed: true, reasonCode: null, reviewRequired: false,
            decision, ignoredConflictPoints: guard.conflictPoints ?? [] }
          await this.coordination.updateTask(collaborationId, taskId, {
            status: 'ready', waitingReason: '', dispatchGuard: newGuard,
            roleGuardDecisions: [...(Array.isArray(currentTask.roleGuardDecisions) ? currentTask.roleGuardDecisions : []), decision].slice(-50),
            roleGuardRevision: Number(currentTask.roleGuardRevision ?? 0) + 1,
            roleGuardLog: [...(Array.isArray(currentTask.roleGuardLog) ? currentTask.roleGuardLog : []), {
              at: decision.at, kind: 'decision', status: 'allowed', action, decisionId: decision.id, actor, reason,
              snapshot: newGuard.snapshot, detail: `岗位守卫决定：${action}（${decision.id}）`,
            }].slice(-20),
          }, { actor })
          return { replayed: false, decision, dispatchGuard: newGuard, targetType, collaborationId, taskId }
        }
        const targetDeliverable = currentTask.deliverable === 'change' || currentTask.deliverable === 'report'
          ? currentTask.deliverable
          : frozenCollabDeliverable(target.instance)
        const fresh = evaluateRoleGuard({
          ...(target.authority ?? {}), bound: true, ...currentRaw, deliverable: targetDeliverable, decision: null,
        })
        if (fresh.status !== 'allowed') throw guardActionError(GUARD_CODES.reassignInvalid, `改派目标仍无法通过守卫：${guardMessage(fresh)}`)
        const decision = decisionOf(guard, 'reassign', fresh, { targetId: taskId, targetInstanceId, targetRoleId: target.instance.roleId, targetRoleVersion: target.instance.roleVersion })
        const newGuard = { ...fresh, decision }
        await this.coordination.updateTask(collaborationId, taskId, {
          status: 'ready', waitingReason: '', instanceId: target.instance.id, instanceName: target.instance.name,
          dispatchGuard: newGuard,
          roleGuardDecisions: [...(Array.isArray(currentTask.roleGuardDecisions) ? currentTask.roleGuardDecisions : []), decision].slice(-50),
          roleGuardRevision: Number(currentTask.roleGuardRevision ?? 0) + 1,
          roleGuardLog: [...(Array.isArray(currentTask.roleGuardLog) ? currentTask.roleGuardLog : []), {
            at: decision.at, kind: 'decision', status: 'allowed', action, decisionId: decision.id, actor, reason,
            targetInstanceId, snapshot: newGuard.snapshot, detail: `岗位守卫决定：${action}（${decision.id}）`,
          }].slice(-20),
        }, { actor })
        return { replayed: false, decision, dispatchGuard: newGuard, targetType, collaborationId, taskId, targetInstanceId }
      })
    }

    // workflow-node
    if (!goalId || !nodeId) throw guardActionError(GUARD_CODES.targetUnknown, '缺少目标或节点编号 goalId/nodeId')
    const store = this.goals?.workflowStores?.get?.(goalId)
    if (!store) throw guardActionError(GUARD_CODES.targetUnknown, `目标工作流不存在：${goalId}`)
    const goal = this.goals.get(goalId)
    const readNode = () => {
      const st = store.ensureLoaded?.() ?? store.state
      return (Array.isArray(st?.nodes) ? st.nodes : []).find(item => item.id === nodeId) ?? null
    }
    const initialNode = readNode()
    if (!initialNode) throw guardActionError(GUARD_CODES.targetUnknown, `工作流节点不存在：${nodeId}`)
    const collabRaw = this.coordination?.activeForGoal?.(goalId) ?? null
    const collabView = collabRaw ? this.coordination.collaborationView(collabRaw.id) : null
    const plan = collabView?.plans?.find(item => item.id === collabView.currentPlanId)
    const task = plan?.tasks?.find(item => item.id === initialNode.taskId || item.nodeId === nodeId) ?? null
    const syncTask = async (patch) => {
      if (!collabView || !task) return
      try { await this.coordination.updateTask(collabView.id, task.id, patch, { actor }) } catch { /* task may be workflow-managed */ }
    }
    /** @type {any} */
    let result
    let target = null
    await store.atomic(st => {
      const node = (Array.isArray(st.nodes) ? st.nodes : []).find(item => item.id === nodeId)
      if (!node) throw guardActionError(GUARD_CODES.targetUnknown, `工作流节点不存在：${nodeId}`)
      const guard = node.dispatchGuard
      const replayed = priorReplay(node.roleGuardDecisions, guard)
      if (replayed) {
        result = { replayed: true, decision: replayed, dispatchGuard: node.dispatchGuard, targetType, goalId, nodeId }
        return
      }
      if (!guard || guard.status === 'allowed') throw guardActionError(GUARD_CODES.decisionRequired, '该工作流节点没有待处理的岗位守卫未决')
      checkExpectations(guard, node.roleGuardRevision ?? 0)
      if (action === 'reassign') {
        target = resolveReassignTarget({
          goalId,
          collaborationId: collabRaw?.id ?? '',
          repoId: goal?.repo ?? goal?.repoId ?? '',
        })
      }
      const recomputeCurrentInputs = () => {
        const collabTask = task
        return {
          title: `${String(goal?.title ?? goalId).slice(0, 120)} · ${node.lifecycleStage ?? node.id}`,
          body: `工作流节点 ${node.id}：按节点任务执行，产物与结论写进结果目录。`,
          prompt: [node.instructions, node.prompt, node.note, collabTask?.description].filter(Boolean).join('\n'),
          description: collabTask?.description ?? node.description ?? '',
          note: node.note ?? '',
          summary: '',
          deliverable: workflowGuardDeliverable(node.taskRole, node.deliverable === 'change' ? 'change' : 'report', goal?.uatPermissions),
          constraints: [...(Array.isArray(node.requiredOutputs) ? node.requiredOutputs : []),
            ...(Array.isArray(collabTask?.requiredOutputs) ? collabTask.requiredOutputs : [])],
          structured: true, managedRole:Boolean(configRepos(this.readConfig().config).find(r=>r.id===goal?.repo)?.workflow?.execution),
          fixedRole: configRepos(this.readConfig().config).find(r=>r.id===goal?.repo)?.workflow?.execution ? node.taskRole : '',
          scaffoldFields: ['title', 'body'],
          revisions: Array.isArray(collabTask?.revisions) ? collabTask.revisions : [],
          answers: Array.isArray(collabTask?.answers) ? collabTask.answers : [],
          workflowBrief: String(collabTask?.workflowBrief ?? ''),
        }
      }
      // A plan edit invalidates a blocked verdict. Requeue only for normal dispatch evaluation.
      // Never copy an approval, change the assignee or dispatch directly from this endpoint.
      if (action === 'recheck') {
        if (!expectedSnapshot || expectedRevision === null || !guard.snapshot?.inputDigest
          || node.kind !== 'bot' || node.status !== 'waiting-human' || node.ticketId
          || node.lastError?.class !== 'role-guard' || st.status !== 'active' || goal?.stopped) {
          throw guardActionError(GUARD_CODES.decisionInvalid, '仅能重新校验未派发的岗位守卫阻塞节点，需提供原快照及修订号')
        }
        if (guardInputHash(recomputeCurrentInputs()) === guard.snapshot.inputDigest) {
          throw guardActionError(GUARD_CODES.decisionInvalid, '节点输入未变化，请处理原守卫决定')
        }
        const decision = decisionOf(guard, 'recheck', guard, { targetId: nodeId })
        node.roleGuardDecisions = [...(node.roleGuardDecisions ?? []), decision].slice(-50)
        node.roleGuardRevision = Number(node.roleGuardRevision ?? 0) + 1
        node.roleGuardLog = [...(node.roleGuardLog ?? []), {
          at: decision.at, kind: 'decision', action, decisionId: decision.id, actor, reason,
          status: 'pending', snapshot: guard.snapshot, detail: '节点输入已更新，等待重新校验岗位守卫',
        }].slice(-20)
        node.dispatchGuard = null
        node.lastError = null
        node.status = 'pending'
        result = { replayed: false, decision, dispatchGuard: null, targetType, goalId, nodeId }
        return
      }
      if (action === 'confirm_readonly') {
        if (!guardCanConfirm(guard)) {
          throw guardActionError(GUARD_CODES.decisionInvalid, '当前守卫未决不支持确认按只读继续，只能改派可写岗位/实例')
        }
        const current = recomputeCurrentInputs()
        if (guardInputHash(current) !== guard.snapshot?.inputDigest) {
          throw guardActionError(GUARD_CODES.inputChanged, '节点输入已变化，请重新审阅守卫冲突')
        }
        const authority = (() => {
          const instances = typeof this.roles?.allInstances === 'function' ? this.roles.allInstances() : []
          const assignedId = node.assignedInstanceId || task?.instanceId || node.instanceId || guard.snapshot?.instanceId || ''
          let instance = assignedId ? instances.find(item => item?.id === assignedId) : null
          if (!instance && typeof this.roles?.allInstances === 'function' && guard.snapshot?.roleId && !assignedId) {
            const matches = instances.filter(item => item?.roleId === guard.snapshot.roleId)
            if (matches.length === 1) instance = matches[0]
          }
          if (instance) {
            let detail = null
            try { detail = typeof this.roles?.roleDetail === 'function' ? this.roles.roleDetail(instance.roleId) : null } catch { detail = null }
            return guardAuthorityFromInstance(instance, detail)
          }
          const rolesList = (() => { try { return this.roles?.rolesView?.().roles } catch { return undefined } })()
          const repoObject = (() => {
            try {
              const repos = configRepos(this.readConfig?.()?.config ?? {})
              return repos.find(item => item?.id === (goal?.repo ?? goal?.repoId)) ?? repos[0]
            } catch { return undefined }
          })()
          let nodeRole = null
          try { nodeRole = resolveNodeRole(node, { repo: repoObject, roles: rolesList }) } catch { nodeRole = null }
          const roleId = nodeRole?.roleId || node.roleId || guard.snapshot?.roleId || ''
          if (!roleId) return null
          let detail = null
          try { detail = typeof this.roles?.roleDetail === 'function' ? this.roles.roleDetail(roleId) : null } catch { detail = null }
          if (!detail) detail = builtinRoles().find(role => role.id === roleId) ?? null
          const normalized = detail ? briefFromRoleDetail(detail) : null
          return {
            brief: normalized?.brief ?? null,
            roleId,
            roleVersion: normalized?.roleVersion ?? null,
            roleDigest: normalized?.roleDigest ?? '',
            instanceId: assignedId,
            roleName: nodeRole?.roleName || normalized?.brief?.name || '',
          }
        })()
        if (!authority || !authority.brief) {
          throw guardActionError(GUARD_CODES.snapshotStale, '岗位冻结说明已缺失或已失效，请重新审阅守卫冲突')
        }
        const fresh = evaluateRoleGuard({ ...authority, bound: true, ...current, decision: null })
        if (fresh.snapshot?.inputDigest !== guard.snapshot?.inputDigest) {
          throw guardActionError(GUARD_CODES.inputChanged, '节点输入已变化，请重新审阅守卫冲突')
        }
        if (fresh.snapshot?.briefDigest !== guard.snapshot?.briefDigest
          || fresh.snapshot?.snapshotDigest !== guard.snapshot?.snapshotDigest) {
          throw guardActionError(GUARD_CODES.snapshotStale, '岗位冻结说明已变化或快照不一致，请重新审阅守卫冲突')
        }
        if (fresh.status !== 'pending_human' || fresh.confirmable !== true || fresh.reviewRequired === true) {
          throw guardActionError(GUARD_CODES.decisionInvalid, '当前守卫未决不支持确认按只读继续，只能改派可写岗位/实例')
        }
        const decision = decisionOf(guard, 'confirm_readonly', guard, { targetId: nodeId })
        const newGuard = { ...guard, status: 'allowed', allowed: true, reasonCode: null, reviewRequired: false,
          decision, ignoredConflictPoints: guard.conflictPoints ?? [] }
        node.dispatchGuard = newGuard
        node.status = 'pending'
        delete node.lastError
        node.roleGuardDecisions = [...(Array.isArray(node.roleGuardDecisions) ? node.roleGuardDecisions : []), decision].slice(-50)
        node.roleGuardRevision = Number(node.roleGuardRevision ?? 0) + 1
        node.roleGuardLog = [...(Array.isArray(node.roleGuardLog) ? node.roleGuardLog : []), {
          at: decision.at, kind: 'decision', status: 'allowed', action, decisionId: decision.id, actor, reason,
          snapshot: newGuard.snapshot, detail: `岗位守卫决定：${action}（${decision.id}）`,
        }].slice(-20)
        result = { replayed: false, decision, dispatchGuard: newGuard, targetType, goalId, nodeId }
        return
      }
      const current = recomputeCurrentInputs()
      if (guard.snapshot?.inputDigest && guardInputHash(current) !== guard.snapshot.inputDigest) {
        throw guardActionError(GUARD_CODES.inputChanged, '节点输入已变化，请重新审阅守卫冲突')
      }
      const fresh = evaluateRoleGuard({ ...(target.authority ?? {}), bound: true, ...current, decision: null })
      if (fresh.status !== 'allowed') throw guardActionError(GUARD_CODES.reassignInvalid, `改派目标仍无法通过守卫：${guardMessage(fresh)}`)
      const decision = decisionOf(guard, 'reassign', fresh, { targetId: nodeId, targetInstanceId, targetRoleId: target.instance.roleId, targetRoleVersion: target.instance.roleVersion })
      const newGuard = { ...fresh, decision }
      node.dispatchGuard = newGuard
      node.assignedInstanceId = target.instance.id
      node.status = 'pending'
      delete node.lastError
      node.roleGuardDecisions = [...(Array.isArray(node.roleGuardDecisions) ? node.roleGuardDecisions : []), decision].slice(-50)
      node.roleGuardRevision = Number(node.roleGuardRevision ?? 0) + 1
      node.roleGuardLog = [...(Array.isArray(node.roleGuardLog) ? node.roleGuardLog : []), {
        at: decision.at, kind: 'decision', status: 'allowed', action, decisionId: decision.id, actor, reason,
        targetInstanceId, snapshot: newGuard.snapshot, detail: `岗位守卫决定：${action}（${decision.id}）`,
      }].slice(-20)
      result = { replayed: false, decision, dispatchGuard: newGuard, targetType, goalId, nodeId, targetInstanceId, targetInstanceName: target.instance.name }
    })
    if (result && !result.replayed && task && collabView) {
      if (action === 'reassign' && result.targetInstanceId) {
        await syncTask({ status: 'ready', waitingReason: '', instanceId: result.targetInstanceId, instanceName: result.targetInstanceName, dispatchGuard: result.dispatchGuard })
      } else if (action !== 'reassign') {
        await syncTask({ status: 'ready', waitingReason: '', dispatchGuard: result.dispatchGuard })
      }
    }
    return result
  }

  /** Alias kept for the design-contract name (`resolveRoleGuard`). */
  async resolveRoleGuard(payload = {}) {
    return this.resolveRoleGuardDecision({ ...payload, targetType: payload.targetType ?? payload.subjectKind ?? payload.kind })
  }

  async addCollaborationMessage(collabId, payload = {}, { peer = null } = {}) {
    const actor = this._actorForPeer(peer)
    const rawCollab = this.coordination.collaborationView(collabId)
    if (!rawCollab) throw coordinationError(404, `协同不存在：${collabId}`, { code: 'coordination.collaboration-unknown', values: { id: String(collabId ?? '') } })
    if (rawCollab.status === 'closed') throw coordinationError(409, '协同已关闭', { code: 'coordination.closed' })
    let fromInstanceId = this._coordText(payload.fromInstanceId)
    const hasTargetField = payload.toInstanceId !== undefined && payload.toInstanceId !== null
    const toInstanceId = this._coordText(payload.toInstanceId)
    const taskId = this._coordText(payload.taskId)
    let staleRejection = false
    try {
      if (fromInstanceId) {
        const instance = this.roles.allInstances().find(item => item.id === fromInstanceId)
        if (!instance) throw roleError(404, `未知 Agent 实例：${fromInstanceId}`, { code: 'roles.instance-unknown', values: { id: fromInstanceId } })
        if (instance.scope?.goalId && instance.scope.goalId !== rawCollab.goalId) {
          throw coordinationError(409, `实例 ${fromInstanceId} 归属目标 ${instance.scope.goalId}，与协同目标 ${rawCollab.goalId} 不一致`,
            { code: 'coordination.assignee-scope-mismatch', values: { goal: rawCollab.goalId, scope: String(instance.scope.goalId) } })
        }
        if (instance.scope?.collaborationId !== rawCollab.id) {
          throw coordinationError(409, `实例 ${fromInstanceId} 不属于协同 ${rawCollab.id}，不能作为定向消息发送方`,
            { code: 'coordination.message-member-outside-collaboration',
              values: { instance: fromInstanceId, collaboration: rawCollab.id } })
        }
      }
      if (payload.goalId !== undefined && payload.goalId !== null && this._coordText(payload.goalId) !== rawCollab.goalId) {
        throw bridgeError(403, `消息目标与协同目标不符：${this._coordText(payload.goalId)} != ${rawCollab.goalId}`,
          { code: 'bridge.refused.cross-goal', values: { field: 'goalId', expected: rawCollab.goalId, actual: this._coordText(payload.goalId) } })
      }
      if (payload.collaborationId !== undefined && payload.collaborationId !== null && this._coordText(payload.collaborationId) !== collabId) {
        throw bridgeError(403, `消息协同与当前协同不符：${this._coordText(payload.collaborationId)} != ${collabId}`,
          { code: 'bridge.refused.cross-goal', values: { field: 'collaborationId', expected: collabId, actual: this._coordText(payload.collaborationId) } })
      }
      if (hasTargetField) {
        if (!toInstanceId) throw coordinationError(400, '定向消息必须指定接收实例', { code: 'coordination.message-recipient-required' })
        const target = this.roles.allInstances().find(item => item.id === toInstanceId)
        if (!target) throw roleError(404, `未知 Agent 实例：${toInstanceId}`, { code: 'roles.instance-unknown', values: { id: toInstanceId } })
        if (target.scope?.goalId && target.scope.goalId !== rawCollab.goalId) {
          throw coordinationError(409, `实例 ${toInstanceId} 归属目标 ${target.scope.goalId}，与协同目标 ${rawCollab.goalId} 不一致`,
            { code: 'coordination.assignee-scope-mismatch', values: { goal: rawCollab.goalId, scope: String(target.scope.goalId) } })
        }
        if (target.scope?.collaborationId !== rawCollab.id) {
          throw coordinationError(409, `实例 ${toInstanceId} 不属于协同 ${rawCollab.id}，不能作为定向消息接收方`,
            { code: 'coordination.message-member-outside-collaboration',
              values: { instance: toInstanceId, collaboration: rawCollab.id } })
        }
      }
      const planIdInput = this._coordText(payload.planId)
      const planRevisionRaw = payload.planRevision ?? payload.expectedRevision ?? payload.expectedPlanRevision
      const hasPlanRevision = planRevisionRaw !== undefined && planRevisionRaw !== null && planRevisionRaw !== ''
      const targetInput = this._coordText(payload.target ?? payload.expectedTarget)
      const hasVersionBinding = Boolean(planIdInput) || hasPlanRevision || Boolean(targetInput)
      if (taskId && !hasVersionBinding) {
        const currentPlan = rawCollab.plans.find(plan => plan.id === rawCollab.currentPlanId)
        if (!currentPlan || !(currentPlan.tasks ?? []).some(task => task.id === taskId)) {
          throw coordinationError(404, `计划中没有任务：${taskId}`, { code: 'coordination.task-unknown', values: { id: taskId } })
        }
      }
      let bound = null
      let packageRef = null
      const pkg = payload.taskPackage ?? null
      if (pkg !== null) {
        const verdict = validateTaskPackage(pkg)
        if (!verdict.ok) {
          const first = verdict.errors[0]
          throw bridgeError(409, `任务包校验失败：${first.field} (${first.code})`, { code: 'bridge.invalid-package', values: { field: first.field } })
        }
      }
      const declaredIdentity = payload.origin !== undefined || payload.sender !== undefined
        || payload.backend !== undefined || payload.runId !== undefined
      if (pkg) {
        const authority = await this._bridgeAuthorityOf({
          taskPackage: pkg,
          ...(fromInstanceId ? { fromInstanceId } : {}),
          ...(payload.runId !== undefined ? { runId: payload.runId } : {}),
        }, { goalId: rawCollab.goalId, collabId })
        {
          verifyOriginBinding({ sender: pkg.sender, backend: pkg.sender.backend, authoritative: authority })
          const senderInstance = this.roles.allInstances().find(item => item.id === authority.instanceId)
          this._assertInstanceActorBinding(senderInstance, actor)
          if (pkg.goalId !== rawCollab.goalId || pkg.target.goalId !== rawCollab.goalId || pkg.target.collaborationId !== rawCollab.id) {
            throw bridgeError(403, '任务包目标与协同不符', { code: 'bridge.refused.cross-goal', values: { field: pkg.target.collaborationId !== rawCollab.id ? 'target.collaborationId' : 'goalId', expected: pkg.target.collaborationId !== rawCollab.id ? rawCollab.id : rawCollab.goalId, actual: pkg.target.collaborationId !== rawCollab.id ? pkg.target.collaborationId : pkg.goalId } })
          }
          if (pkg.planId !== pkg.target.planId || pkg.planRevision !== pkg.target.planRevision
            || (rawCollab.currentPlanId && pkg.planId !== rawCollab.currentPlanId)
            || (Number(rawCollab.currentPlanRevision ?? 0) > 0 && pkg.planRevision !== Number(rawCollab.currentPlanRevision))) {
            throw bridgeError(409, `任务包计划修订已过期或不一致：${pkg.planId}@${pkg.planRevision}`,
              { code: 'bridge.refused.stale-version', values: { field: 'planRevision', expected: Number(rawCollab.currentPlanRevision ?? 0), actual: pkg.planRevision } })
          }
        }
        bound = bindMessageOrigin({ authority, input: payload, pkg,
          planRevision: pkg ? pkg.planRevision : Number(rawCollab.currentPlanRevision ?? 0) })
        if (!fromInstanceId) fromInstanceId = bound.origin.instanceId
        if (pkg) {
          packageRef = { packageId: pkg.packageId, digest: pkg.digest, planRevision: pkg.planRevision,
            taskId: pkg.taskId, taskVersion: pkg.taskVersion, goalId: pkg.goalId, backend: pkg.sender.backend }
        }
      } else if (fromInstanceId) {
        const authority = this._bridgeInstanceAuthorityOf(fromInstanceId, { goalId: rawCollab.goalId, collabId })
        const senderInstance = this.roles.allInstances().find(item => item.id === authority.instanceId)
        this._assertInstanceActorBinding(senderInstance, actor)
        bound = bindMessageOrigin({ authority, input: payload, pkg: null,
          planRevision: Number(rawCollab.currentPlanRevision ?? 0) })
      } else if (declaredIdentity) {
        throw bridgeError(403, '消息声明了来源或运行身份，但没有权威发送实例', { code: 'bridge.refused.forged-origin', values: { field: 'fromInstanceId', expected: 'authoritative-instance', actual: '' } })
      } else {
        if (actor?.kind !== 'local-operator') {
          throw bridgeError(403, '非本地认证 actor 发送协同消息必须携带其绑定的 fromInstanceId',
            { code: 'bridge.refused.forged-origin', values: { field: 'fromInstanceId', expected: 'actor-bound-instance', actual: '' } })
        }
        const operatorId = `operator:${String(actor.id ?? 'local-operator')}`
        const authority = { instanceId: operatorId, backend: 'panel', botId: '', runId: operatorId,
          roleId: 'operator', roleVersion: 0 }
        bound = bindMessageOrigin({ authority, input: payload, pkg: null,
          planRevision: Number(rawCollab.currentPlanRevision ?? 0) })
      }
      const clientKey = this._coordText(payload.clientId)
      const existingBefore = clientKey
        ? this.coordination.state.messages.find(item => item.collaborationId === collabId && item.clientId === clientKey)
        : null
      const stored = await this.coordination.addMessage(collabId, {
        fromInstanceId, toInstanceId: hasTargetField ? toInstanceId : '', kind: payload.kind, body: payload.body,
        ...(payload.claims !== undefined ? { claims: payload.claims } : {}),
        taskId, replyTo: payload.replyTo, clientId: payload.clientId,
        expectedAction: payload.expectedAction, evidenceRefs: payload.evidenceRefs,
        actionResult: payload.actionResult ?? payload.expectedActionResult, resolved: payload.resolved === true,
        planId: payload.planId, planRevision: payload.planRevision, expectedRevision: payload.expectedRevision,
        expectedPlanRevision: payload.expectedPlanRevision, target: payload.target, expectedTarget: payload.expectedTarget,
        messageId: payload.messageId,
        ...(bound ? { origin: bound.origin, senderVersion: bound.senderVersion,
          ...(bound.senderVersion.planRevision !== null ? { bridgePlanRevision: bound.senderVersion.planRevision } : {}),
          ...(packageRef ? { packageRef } : {}) } : {}),
      }, { actor })
      if (stored?.stale) {
        staleRejection = true
        const conflict = stored.conflict === true
        const code = conflict ? 'coordination.stale-archive-conflict' : 'coordination.message-stale-version'
        const error = coordinationError(409, conflict ? '同一归档键已用于不同内容，拒绝覆盖' : '迟到的协同消息版本已过期：仅归档未生效，请刷新当前计划',
          { code, values: { reasonCode: stored.reasonCode } })
        error.reasonCode = stored.reasonCode
        error.currentVersion = stored.entry?.currentVersion ?? null
        error.expectedVersion = stored.entry?.version ?? null
        throw error
      }
      if (!existingBefore) {
        if (stored?.toInstanceId) {
          await this._deliverTargetedMessage(collabId, stored.id, stored.toInstanceId, { actor })
        }
        await this._maybeAutoWakeCoordinator(collabId, actor)
      }
      return this.coordinationDetail(collabId)
    } catch (error) {
      if (!staleRejection) {
        const reasonCode = error?.i18n?.code ?? 'coordination.message-rejected'
        await this.coordination.recordEvent(collabId, {
          kind: 'member.message-rejected',
          payload: {
            reasonCode, fromInstanceId: fromInstanceId || null,
            toInstanceId: hasTargetField ? (toInstanceId || null) : null, taskId: taskId || null,
          },
          source: fromInstanceId || actor?.id || 'member', pending: false,
        }).catch(() => {})
      }
      throw error
    }
  }

  async addCollaborationSuggestion(collabId, payload = {}) {
    const actor = this.goalActor()
    const rawCollab = this.coordination.collaborationView(collabId)
    const instanceId = this._coordText(payload.instanceId)
    const targetInstanceId = this._coordText(payload.targetInstanceId)
    if (instanceId) {
      const instance = this.roles.allInstances().find(item => item.id === instanceId)
      if (!instance) throw roleError(404, `未知 Agent 实例：${instanceId}`, { code: 'roles.instance-unknown', values: { id: instanceId } })
      if (instance.scope?.goalId && instance.scope.goalId !== rawCollab.goalId) {
        throw coordinationError(409, `实例 ${instanceId} 归属目标 ${instance.scope.goalId}，与协同目标 ${rawCollab.goalId} 不一致`, { code: 'coordination.assignee-scope-mismatch', values: { goal: rawCollab.goalId, scope: String(instance.scope.goalId) } })
      }
    }
    if (targetInstanceId) {
      const target = this.roles.allInstances().find(item => item.id === targetInstanceId)
      if (!target) throw roleError(404, `未知 Agent 实例：${targetInstanceId}`, { code: 'roles.instance-unknown', values: { id: targetInstanceId } })
    }
    await this.coordination.addSuggestion(collabId, {
      instanceId, kind: payload.kind, note: payload.note ?? '', targetInstanceId,
    }, { actor })
    await this._maybeAutoWakeCoordinator(collabId, actor)
    return this.coordinationDetail(collabId)
  }

  async resolveCollaborationSuggestion(collabId, suggestionId, payload = {}) {
    const actor = this.goalActor()
    await this.coordination.resolveSuggestion(collabId, suggestionId, {
      status: payload.status, note: payload.note ?? '', actor,
    })
    return this.coordinationDetail(collabId)
  }

  async submitCollaborationConclusion(collabId, payload = {}) {
    const actor = this.goalActor()
    const conclusion = await this.coordination.submitConclusion(collabId, payload, { actor })
    return { ...this.coordinationDetail(collabId), submittedConclusion: conclusion }
  }

  async decideCollaborationConclusion(collabId, conclusionId, payload = {}) {
    const actor = this.goalActor()
    await this.coordination.decideConclusion(collabId, conclusionId, {
      accept: payload.accept === true, note: payload.note ?? '', actor,
    })
    return this.coordinationDetail(collabId)
  }

  async setCollaborationPolicy(collabId, payload = {}) {
    const actor = this.goalActor()
    await this.coordination.setPolicy(collabId, { ...payload, actor })
    return this.coordinationDetail(collabId)
  }

  async observationAction(collabId, promptId, action, { actor = null } = {}) {
    const who = actor ?? this.goalActor()
    await this.coordination.updateObservationPrompt(collabId, promptId, action, { actor: who })
    return this.coordinationDetail(collabId)
  }

  async setCollaborationStatus(collabId, payload = {}) {
    const actor = this.goalActor()
    await this.coordination.setStatus(collabId, { status: payload.status, note: payload.note ?? '', actor })
    return this.coordinationDetail(collabId)
  }

  async collaborationAction(collabId, action, payload = {}, { peer = null } = {}) {
    if (action === 'archive.completed') {
      const view=this.coordination.collaborationView(collabId)
      if (!view || view.goalId!==payload.goalId || view.currentPlanId!==payload.planId) throw Error('协同或计划不匹配')
      return this.archiveExecution(this.goals.get(view.goalId),collabId)
    }
    if (action === 'plan.propose') return this.proposeCollaborationPlan(collabId, payload)
    if (action === 'plan.adopt') return this.adoptCollaborationPlan(collabId, payload.planId, payload, { peer })
    if (action === 'plan.reject') return this.rejectCollaborationPlan(collabId, payload.planId, payload)
    if (action === 'plan.revise') return this.reviseCollaborationPlan(collabId, payload.planId, payload, { peer })
    if (action === 'observation.read') return this.observationAction(collabId, payload.promptId, 'read')
    if (action === 'observation.ignore') return this.observationAction(collabId, payload.promptId, 'ignore')
    if (action === 'task.update') {
      // Instance and ticket bindings are internal facts. Node links may be added but not erased.
      const { taskId, planId, status, note, waitingReason, cancellationReason, cancellationImpact, nodeId, taskRole } = payload
      return this.updateCollaborationTask(collabId, taskId,
        { planId, status, note, waitingReason, cancellationReason, cancellationImpact, nodeId, taskRole }, { peer })
    }
    if (action === 'task.dispatch') return this.dispatchCollaborationTask(collabId, payload.taskId, payload, { peer })
    if (action === 'coordinator.run') return this.runCollaborationCoordinator(collabId, payload)
    if (action === 'message.resolve') return this.resolveCollaborationMessage(collabId, payload.messageId, payload)
    if (action === 'message.list') return this.listCollaborationMessages(collabId, payload)
    if (action === 'message.read') return this.readCollaborationMessage(collabId, payload)
    if (action === 'message.retry') return this.retryCollaborationMessage(collabId, payload)
    if (action === 'message.backfill') return this.backfillCollaborationMessages(collabId, payload)
    if (action === 'message.page') return this.readCollaborationMessagePage(collabId, payload)
    if (action === 'coordinator.unavailable') return this.setCollaborationCoordinatorUnavailable(collabId, payload)
    if (action === 'wait.resolve') return this.resolveCollaborationWait(collabId, payload, { peer })
    if (action === 'wait.reconcile') return this.reconcileCollaborationWait(collabId, payload, { peer })
    if (action === 'coordinator.replace') return this.replaceCollaborationCoordinator(collabId, payload, { peer })
    if (action === 'coordinator.wake') return this.wakeCollaborationCoordinator(collabId, payload)
    if (action === 'wakeup.finish') return this.finishCollaborationWakeup(collabId, payload.wakeupId, payload)
    if (action === 'message.add') return this.addCollaborationMessage(collabId, payload, { peer })
    if (action === 'bridge.exchange-evidence') return this.bridgeExchangeEvidence(collabId, payload, { peer })
    if (action === 'bridge.tool-downgrade') return this.bridgeToolDowngrade(collabId, payload, { peer })
    if (action === 'bridge.state') return this.bridgeView({ goalId: this.coordination.collaborationView(collabId)?.goalId })
    if (action === 'suggestion.add') return this.addCollaborationSuggestion(collabId, payload)
    if (action === 'suggestion.resolve') return this.resolveCollaborationSuggestion(collabId, payload.suggestionId, payload)
    if (action === 'conclusion.submit') return this.submitCollaborationConclusion(collabId, payload)
    if (action === 'conclusion.decide') return this.decideCollaborationConclusion(collabId, payload.conclusionId, payload)
    if (action === 'policy.set') return this.setCollaborationPolicy(collabId, payload)
    if (action === 'status.set') return this.setCollaborationStatus(collabId, payload)
    throw coordinationError(400, `未知协同动作：${action}`, { code: 'coordination.action-unknown', values: { action: String(action ?? '') } })
  }

  /** Every backend's availability in one map — what a saved backend configuration answers with (§4). */
  async backendStates() {
    const states = {}
    for (const backend of BOT_BACKENDS) states[backend] = await this.backendStateOf(backend)
    return states
  }

  /**
   * `GET engine/bots/stats` — recent performance per bot (§5.5): the last 20 runs of each id, aggregated from
   * `run.botId` plus the `run.bot` snapshot the run carried (later edits to the store never rewrite history).
   * Also lists the `adhoc:<hash>` ids that ran at least three times and are still not saved as a Bot (§5.6).
   */
  botStatsView({ window = 20 } = {}) {
    const generatedAt = new Date().toISOString()
    const runs = (this.operations?.loaded ? this.operations.all() : [])
      .filter(run => run && typeof run === 'object' && run.id)
    /** @type {Map<string, any[]>} */
    const byBot = new Map()
    /** @type {Map<string, number>} */
    const adhocCounts = new Map()
    for (const run of runs) {
      const id = typeof run.botId === 'string' && run.botId ? run.botId : run.bot?.id
      if (typeof id !== 'string' || !id) continue
      if (!byBot.has(id)) byBot.set(id, [])
      byBot.get(id).push(run)
      if (id.startsWith('adhoc:')) adhocCounts.set(id, (adhocCounts.get(id) ?? 0) + 1)
    }
    const bots = {}
    for (const [id, list] of byBot) {
      const recent = list.slice()
        .sort((left, right) => String(right.startedAt ?? '').localeCompare(String(left.startedAt ?? '')))
        .slice(0, Math.max(1, window))
      bots[id] = summarizeBotRuns(recent)
    }
    const saved = new Set(readBots(this.stateDir, this.readConfig().config).bots.map(bot => bot.id))
    const pending = [...adhocCounts.entries()]
      .filter(([id, count]) => count >= 3 && !saved.has(id))
      .sort((left, right) => right[1] - left[1])
      .map(([id, count]) => {
        const sample = (byBot.get(id) ?? []).find(run => run.bot?.resolved)?.bot?.resolved ?? {}
        return { id, count, name: String(sample.name ?? id).slice(0, 40),
          description: String(sample.description ?? sample.whenToUse ?? '').slice(0, 200),
          whenToUse: String(sample.whenToUse ?? '').slice(0, 300),
          backend: typeof sample.backend === 'string' ? sample.backend : undefined,
          role: String(sample.prompt?.role ?? '').slice(0, 2000) }
      })
    return { bots, pending, generatedAt }
  }

  /**
   * `POST engine/bots` — validate and persist the store. Errors carry `code` (the panel shows code + message
   * inline, §13.2); a successful save returns the fresh view so the list re-renders from the same contract.
   */
  async saveBots(document) {
    const loaded = this.readConfig()
    const bots = Array.isArray(document?.bots) ? document.bots : []
    // Availability is a runtime fact (1.5.0 §4), not something a bot declares: saving only needs to know which
    // backends the operator enabled. `writeBots` validates `backendEnabled` and the preset/effort catalogues below.
    const environments = {}
    for (const backend of BOT_BACKENDS) {
      environments[backend] = { backendEnabled: enabledBackends(loaded.config).includes(backend) }
    }
    // Save-time validation must judge what the host actually offers (§4.3/§9.3), so the host's preset catalogue and
    // each model's real effort list travel with the write; when the host cannot answer, nothing is claimed.
    const presets = await hostPresetIds(this.ctx)
    const efforts = await effortTableOf(this.ctx, bots)
    // §10.2: a stage may name another bot, so every bot's environment carries the ids that exist right now —
    // built-ins included — and an unknown reference is refused instead of silently running the whole-ticket bot.
    const botIds = [...new Set([...BUILTIN_BOT_IDS, ...bots.map(bot => bot?.id).filter(id => typeof id === 'string')])]
    await writeBots(this.stateDir, loaded.config, { ...document, environments,
      botIds, ...(presets ? { presets } : {}), ...(efforts ? { efforts } : {}) })
    return this.botsView()
  }

  /**
   * What the panel calls for "核验": ask the backend again now. The CLI version answer is cached for 30 s, which
   * an explicit click must not read — otherwise the panel would report the pre-repair state (§4, verify on demand).
   */
  async verifyBackend(backend) {
    if (!BOT_BACKENDS.includes(backend)) throw Object.assign(new Error(`未知后端：${backend}`),
      { i18n: { code: 'engine.backend-unknown', values: { backend: String(backend) } } })
    clearVersionCache()
    // The button means "prove it now": a CLI is started once with a one-line prompt, and only a real answer becomes
    // evidence. It answers immediately with `checking` and finishes in the background — a model reply can take a
    // minute and the panel must not hold the request open for it. DSH needs no smoke: its preset check is local.
    if (backend !== 'dsh') void this.runSmoke(backend)
    return this.backendStateOf(backend)
  }

  /** Where a repository's own bot file would be ignored (§4.1): the store lives in the state dir, not the repo. */
  botDriftOf(ticket) {
    const loaded = this.readConfig()
    const { name } = botsFileOf(loaded.config)
    const worktree = ticket?.links?.worktree
    if (!worktree) return { storeFile: botsPath(this.stateDir, loaded.config), ignored: false }
    return {
      storeFile: botsPath(this.stateDir, loaded.config),
      worktreeFile: join(worktree, name),
      ignored: existsSync(join(worktree, name)),
    }
  }

  /**
   * List the bot's groups for the settings picker. This only reads the Octo group list: it never polls messages,
   * writes cursors, or creates Tickets.
   */
  async listGroups() {
    const loaded = this.readConfig()
    if (!loaded.exists) throw Object.assign(new Error('live.json 不存在'), { i18n: { code: 'engine.live-config-missing' } })
    if (!loaded.tokens?.octo) throw Object.assign(new Error('Octo token 未配置'), { i18n: { code: 'engine.octo-token-missing' } })
    const client = await this.ensureClient(loaded)
    if (!client) throw Object.assign(new Error('Octo token 未配置'), { i18n: { code: 'engine.octo-token-missing' } })
    const result = await client.listGroups()
    const groups = (Array.isArray(result?.groups) ? result.groups : [])
      .map(group => {
        const id = group?.groupNo ?? group?.spaceId
        if (id === undefined || id === null || String(id) === '') return undefined
        return { id: String(id), name: String(group?.name || id), ...(group?.spaceId ? { spaceId: String(group.spaceId) } : {}) }
      })
      .filter(Boolean)
    return { groups, identity: result?.identity }
  }

  /**
   * Resolve a human name to an Octo uid (or list the candidates). The token is the one configured on the source page;
   * nothing here writes state. A group id narrows the search to the people actually in that watched group.
   */
  async octoMembers({ keyword = '', chatId = '', limit = 100 } = {}) {
    const loaded = this.readConfig()
    if (!loaded.exists) throw Object.assign(new Error('live.json 不存在'), { i18n: { code: 'engine.live-config-missing' } })
    if (!loaded.tokens?.octo) throw Object.assign(new Error('Octo token 未配置'), { i18n: { code: 'engine.octo-token-missing' } })
    const client = await this.ensureClient(loaded)
    if (!client) throw Object.assign(new Error('Octo token 未配置'), { i18n: { code: 'engine.octo-token-missing' } })
    const result = chatId
      ? await client.groupMembers(String(chatId))
      : await client.spaceMembers({ keyword: String(keyword ?? ''), limit: Math.max(1, Math.min(200, Number(limit) || 100)) })
    return { members: Array.isArray(result?.members) ? result.members : [], source: chatId ? 'group' : 'space' }
  }

  /** uid → name for the configured operator list; an unknown uid resolves to undefined instead of failing the page. */
  async octoUserName(uid) {
    const loaded = this.readConfig()
    if (!loaded.tokens?.octo) return undefined
    const client = await this.ensureClient(loaded)
    if (!client) return undefined
    try {
      const result = await client.userInfo(String(uid))
      return result?.user?.name
    } catch {
      return undefined
    }
  }

  /** Saved live.json versions, newest first; entries never contain token values. */
  settingsHistory() {
    return listLiveConfigHistory(this.stateDir)
  }

  /** Count in-flight runs so impact previews can say how many running executors are shielded by snapshots. */
  previewContext() {
    const runs = Array.isArray(this.state?.runs) ? this.state.runs : []
    return { running: runs.filter(run => !run.finishedAt && !run.outcome).length }
  }

  /** Same read-only impact preview the restore confirmation shows; uses the same running count as restoreSettings. */
  previewRestoreSettings(id) {
    return previewRestoreLiveConfig(this.stateDir, id, { context: this.previewContext() })
  }

  /** Restore one saved version (the current version is snapshotted first) and reload the engine. */
  async restoreSettings(id) {
    const restored = await restoreLiveConfig(this.stateDir, id, { context: this.previewContext() })
    await this.refresh()
    return restored
  }

  /** Add one repository definition to live.json and reload the engine config. */
  async addRepo(repo, options = {}) {
    const saved = await addRepoDefinition(this.stateDir, repo, options)
    await this.refresh()
    return saved
  }

  /**
   * Edit/disable one existing repository (AC-10). The id and history stay; `enabled:false` stops new intake and
   * dispatch while history queries and runs already in flight keep working. Returns the saved repo.
   */
  async updateRepo(id, input) {
    const saved = await updateRepoDefinition(this.stateDir, id, input, { context: this.previewContext() })
    await this.refresh()
    return saved
  }

  /** Save the Octo bot token to the configured token file and rebuild the cached client on the next poll. */
  async setOctoToken(token) {
    const saved = await writeOctoToken(this.readConfig().config, token)
    this.client = undefined
    this.clientToken = undefined
    await this.refresh()
    return saved
  }

  async ensureClient(loaded) {
    const lifecycleToken = this.lifecycleToken
    if (this.disposed) return undefined
    if (!loaded.tokens.octo) {
      this.lastStatus = { phase: 'blocked', error: 'Octo token is not configured',
        errorI18n: { code: 'status.engine.octo-token-missing' } }
      return undefined
    }
    if (this.client && this.clientToken === loaded.tokens.octo) return this.client
    const factory = this.deps.createClient
      ?? (async options => { const { createOctoClient } = await import('./octo.js'); return createOctoClient(options) })
    const client = await factory({ cliPath: loaded.config.octo.cliPath, token: loaded.tokens.octo,
      warn: line => this.log(`octo: ${line}`) })
    if (this.disposed || this.lifecycleToken !== lifecycleToken) return undefined
    this.client = client
    this.clientToken = loaded.tokens.octo
    return this.client
  }

  /** Re-read live.json and start/stop the loop accordingly (used after the operator edits the file). */
  async refresh() {
    const loaded = this.readConfig()
    this.started = true
    clearTimeout(this.timer)
    this.timer = undefined
    // P2-1: Ticket automation runs on its own 15s clock; it survives enabled=false/paused (the tick decides), so a
    // settings save never leaves a due Ticket un-scheduled until the next plugin reload.
    this.scheduleAutomation()
    void this.flushPromotedSites()
    if (loaded.exists && loaded.config.enabled) {
      await this.schedule()
      await this.scheduleVerify()
      this.lastStatus = { phase: 'idle', detail: 'live.json enabled', detailI18n: { code: 'status.engine.live-enabled' },
        at: new Date().toISOString() }
      void this.goalTick()
      const repos = configRepos(loaded.config)
      return { enabled: true, pollSeconds: loaded.config.pollSeconds,
        verifySeconds: repos.length ? Math.min(...repos.map(repo => repo.gitlab.verifySeconds ?? 120)) : null }
    }
    this.lastStatus = { phase: 'disabled', detail: loaded.exists ? '引擎未启用' : '配置文件缺失',
      detailI18n: loaded.exists ? { code: 'status.engine.disabled' } : { code: 'status.engine.config-missing' } }
    return { enabled: false }
  }

  /** Start polling when live.json says enabled; otherwise the engine stays idle and only manual polls run. */
  async start() {
    // createEngine() already awaited load(); only a fresh engine or one restarted after stop() loads here.
    if (!this.loaded || this.disposed) await this.load()
    this.started = true
    void this.flushPromotedSites()
    // 1.5.0 §5.3: a version-2 store is rewritten once (backup first) so `whenToUse` has somewhere to live; a
    // store that cannot be migrated is left untouched and the engine keeps running on the built-ins. The Bot
    // store has its own file, so this runs whether or not live.json exists yet.
    try {
      const migration = await migrateBots(this.stateDir, this.readConfig())
      if (migration.migrated) {
        this.log(`engine: worker bots migrated to v3 (backup ${migration.backup})`
          + (migration.droppedKeys?.length ? `, dropped: ${migration.droppedKeys.join(', ')}` : ''))
      } else if (migration.problems?.length) {
        this.log(`engine: worker bots left at v2 (${migration.problems.join('; ')})`)
      }
    } catch (error) {
      this.log(`engine: worker bots migration failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.scheduleAutomation()
    // §4: availability is checked once at boot (and again when the backend settings are saved); the answer is a
    // process-local preset check plus a cached `--version`, so this costs nothing at runtime.
    await this.logAvailability()
    // §4: the boot check only reads cached evidence; a CLI with none (first run, or a new version) is smoked in the
    // background so the panel turns green without the operator clicking anything.
    void this.smokeCliBackends()
    const loaded = this.readConfig()
    if (!loaded.exists || !loaded.config.enabled) {
      this.lastStatus = { phase: 'disabled', detail: loaded.exists ? '引擎未启用' : '配置文件缺失',
        detailI18n: loaded.exists ? { code: 'status.engine.disabled' } : { code: 'status.engine.config-missing' } }
      this.log(`engine idle: ${this.lastStatus.detail}`)
      return
    }
    await this.schedule()
    await this.scheduleVerify()
  }

  /** Conservative restart classifier: only confirmed never-started or terminal runs release a site; all else is unknown. */
  observeSiteClaim(claim) {
    const ticket = this.state?.tickets?.[claim?.ticketId]
    if (!ticket) return 'unknown'
    if (claim.runId) {
      const runs = Array.isArray(this.state.runs) ? this.state.runs : []
      const run = (this.operations?.loaded ? this.operations.get(claim.runId) : undefined)
        ?? runs.find(entry => entry?.id === claim.runId)
      if (!run) return 'unknown'
      if (runNeedsExitVerification(run, ticket)) return 'unknown'
      if (run && ['closed', 'done', 'merged', 'failed', 'stopped', 'cancelled'].includes(String(run.status))
        && run.exitConfirmed !== false) return 'finished'
      return 'unknown'
    }
    if (['queued', 'ready'].includes(String(ticket.status))) return 'not-started'
    if (['closed', 'failed', 'merged', 'cancelled', 'stopped'].includes(String(ticket.status))) return 'finished'
    return 'unknown'
  }

  /** A queued/promoted claim may only be dispatched while its ticket still exists, is queued/ready, and not stopped. */
  siteQueueAccept(claim) {
    const ticket = this.state?.tickets?.[claim?.ticketId]
    if (!ticket) return false
    if (ticket.stop || ticket.stopRequested) return false
    return ['queued', 'ready'].includes(String(ticket.status))
  }

  enqueueSiteDispatch(ticketId) {
    if (!ticketId) return
    if (!Array.isArray(this.pendingSiteDispatches)) this.pendingSiteDispatches = []
    if (!this.pendingSiteDispatches.includes(ticketId)) this.pendingSiteDispatches.push(ticketId)
  }

  activeClaimForTicket(ticketId) {
    try {
      const view = this.sites?.view?.()
      if (!view || view.available === false) return null
      for (const item of view.items ?? []) {
        if (item?.claim?.state === 'active' && item.claim.ticketId === ticketId) return item.claim
      }
    } catch { /* ledger unreadable: never guess or release by accident */ }
    return null
  }

  async clearTicketSiteWait(ticketId, claimId) {
    const apply = doc => {
      const current = doc?.tickets?.[ticketId]
      if (!current) return
      if (!claimId || current.siteWait?.claimId === claimId) { current.siteWait = null; current.siteQueue = null }
      if (!claimId || current.site?.claimId === claimId) current.site = null
    }
    if (typeof this.state?.atomic === 'function') await this.state.atomic(apply).catch(() => {})
    else apply(this.state)
  }

  async remandActiveSite(ticketId) {
    const claim = this.activeClaimForTicket(ticketId)
    if (!claim || typeof this.sites?.remand !== 'function') return false
    try {
      await this.sites.remand({ claimId: claim.claimId, reason: '派发暂停：归属退回等待队列' })
      return true
    } catch (error) {
      this.log(`site promotion rollback ${ticketId} failed: ${this.errorText(error)}`)
      return false
    }
  }

  async releaseRefusedPromotion(ticketId, claim) {
    try {
      const settled = await this.sites.release({ claimId: claim.claimId, accept: next => this.siteQueueAccept(next) })
      if (settled?.promoted?.ticketId) this.enqueueSiteDispatch(settled.promoted.ticketId)
      await this.clearTicketSiteWait(ticketId, claim.claimId)
      return true
    } catch (error) {
      this.log(`site promotion release ${ticketId} failed: ${this.errorText(error)}`)
      return false
    }
  }

  siteDispatchPaused() {
    try {
      const config = this.readConfig()?.config ?? {}
      return config.paused === true || config.pausedDispatch === true || config.enabled === false
    } catch { return true }
  }

  /** Dispatch recovered/promoted queue heads through the normal executor once (executor deduplicates by ticket state). */
  async flushPromotedSites() {
    if (this._siteFlush) { this._siteFlushAgain = true; return this._siteFlush }
    this._siteFlush = (async () => {
      try {
        do {
          this._siteFlushAgain = false
          await this.flushPromotedSitesOnce()
        } while (this._siteFlushAgain && !this.disposed)
      } finally { this._siteFlush = undefined }
    })()
    return this._siteFlush
  }

  async flushPromotedSitesOnce() {
    if (this.disposed) return
    const sites = this.sites
    const accept = claim => this.siteQueueAccept(claim)
    if (this.siteDispatchPaused()) {
      for (const ticketId of [...new Set(this.pendingSiteDispatches ?? [])]) await this.remandActiveSite(ticketId)
      return
    }
    if (sites && typeof sites.promoteQueued === 'function') {
      try {
        const resumed = await sites.promoteQueued({ accept })
        for (const claim of resumed?.promoted ?? []) if (claim?.ticketId) this.enqueueSiteDispatch(claim.ticketId)
      } catch (error) { this.log(`site queue resume failed: ${this.errorText(error)}`) }
    }
    const attempted = new Set()
    for (;;) {
      if (this.disposed) break
      const pending = [...new Set(this.pendingSiteDispatches ?? [])]
      const ticketId = pending.find(id => id && !attempted.has(id))
      if (!ticketId) break
      attempted.add(ticketId)
      if (this.siteDispatchPaused()) { await this.remandActiveSite(ticketId); continue }
      const ticket = this.state?.tickets?.[ticketId]
      const claim = this.activeClaimForTicket(ticketId)
      const removePending = () => { this.pendingSiteDispatches = (this.pendingSiteDispatches ?? []).filter(id => id !== ticketId) }
      if (!ticket || !accept({ ticketId })) {
        if (claim && sites?.release) {
          if (!await this.releaseRefusedPromotion(ticketId, claim)) continue
        } else if (ticket) await this.clearTicketSiteWait(ticketId, null)
        removePending()
        continue
      }
      if (!claim) { removePending(); continue }
      if (typeof this.autoExecute !== 'function') {
        if (sites?.remand) { await this.remandActiveSite(ticketId); removePending() }
        continue
      }
      try {
        this.dispatchQueue = this.autoExecute([ticketId], { trigger: 'site-promotion' })
        await this.dispatchQueue
      } catch (error) {
        this.log(`site promotion dispatch ${ticketId} failed: ${this.errorText(error)}`)
      }
      if (this.siteDispatchPaused()) { await this.remandActiveSite(ticketId); continue }
      const stillActive = this.activeClaimForTicket(ticketId)
      if (stillActive) {
        const current = this.state?.tickets?.[ticketId]
        const refused = !current || current.stop || current.stopRequested
          || ['queued', 'ready'].includes(String(current.status))
        if (refused && !await this.releaseRefusedPromotion(ticketId, stillActive)) continue
      }
      removePending()
    }
  }

  /** Say once, at boot, which backends can take work — the reasons are what the operator needs when none can. */
  async logAvailability() {
    try {
      for (const backend of BOT_BACKENDS) {
        const state = await this.backendStateOf(backend)
        this.log(`engine: backend ${backend} ${state.state}${state.reason ? ` — ${state.reason}` : ''}`)
      }
    } catch (error) {
      this.log(`engine: backend availability check failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Periodically re-check open MRs: merged into dev + changed UAT fingerprint completes acceptance without a token. */
  async scheduleVerify() {
    clearTimeout(this.verifyTimer)
    this.verifyTimer = undefined
    // Same chain hazard as `schedule()`: a second `scheduleVerify()` must retire the timer that is still ticking.
    const generation = this.verifyGeneration = (this.verifyGeneration ?? 0) + 1
    const tick = async () => {
      try { await this.verifyOpenTickets() } catch (error) { this.log(`verify failed: ${error instanceof Error ? error.message : String(error)}`) }
      if (!this.started || generation !== this.verifyGeneration) return
      const config = this.readConfig().config
      if (!config.enabled) return
      // Clamped: a hand-edited verifySeconds above the ceiling would overflow setTimeout and spin the loop.
      this.verifyTimer = setTimeout(tick, Math.min(MAX_VERIFY_SECONDS, Math.max(30,
        Math.min(...configRepos(config).map(repo => repo.gitlab.verifySeconds ?? 120)))) * 1000)
      this.verifyTimer.unref?.()
    }
    this.verifyTimer = setTimeout(tick, 5_000)
    this.verifyTimer.unref?.()
  }

  /** Verify every ticket that has a pushed commit and an open/unfinished acceptance state. */
  async verifyOpenTickets() {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    const active = () => isCurrent() && this.readConfig().config.paused !== true
    const results = []
    if (!active()) return results
    try {
      const loaded = this.readConfig()
      // The operator paused the engine: keep the schedule alive but touch neither GitLab nor the tickets.
      if (loaded.config.paused === true) return []
      const verify = this.deps.verifyTicket ?? (await import('./executor.js')).verifyTicket
      if (!active()) return results
      // With a GitLab token the loop can also read MR pipelines / dev jobs; without one it stays on the token-free
      // signals (git ancestry + UAT asset/mtime + backend health) inside verifyTicket. A manual repository never
      // refreshes CI: there is nothing to observe, only the merge into its target branch matters.
      const refreshCi = this.deps.refreshTicketCi ?? (await import('./executor.js')).refreshTicketCi
      if (!active()) return results
      const config = loaded.config
      // A plugin reload can interrupt the executor after GitLab already has the branch/MR. Heal those orphaned Tickets
      // from the remote MR before the normal verification pass, otherwise they would stay failed forever.
      const reconcile = this.deps.reconcileTicketFromGitlab
        ?? (await import('./executor.js')).reconcileTicketFromGitlab
      if (!active()) return results
      const { reconcileDue } = await import('./executor.js')
      if (!active()) return results
      const orphans = Object.values(this.state.tickets).filter(ticket => ['failed', 'pushed'].includes(ticket.status)
        && ticket.links?.branch && !ticket.links?.mergeRequest?.iid && reconcileDue(ticket))
      for (const ticket of orphans) {
        if (!active()) return results
        try {
          const healed = await reconcile({ engine: this, ticketId: ticket.id })
          if (!active()) return results
          if (healed?.status) this.log(`reconciled ${ticket.id} from GitLab MR !${healed.mergeRequest?.iid}: ${ticket.status} -> ${healed.status}`)
        } catch (error) { this.log(`reconcile ${ticket.id} failed: ${error instanceof Error ? error.message : String(error)}`) }
      }
      // `merge-pending` / `merge-blocked` are in flight for the auto-merge, not rest states: only the loop can notice the
      // merge landing (possibly done by a person in GitLab). `ci-passed` joins only while it still carries a failed
      // auto-merge from before this status existed — otherwise a manually merged MR would never be observed again.
      // An accepted Ticket is done: its status can still be `merged` / `deployed`, but the loop must stop touching it
      // or every scheduled pass would refresh its updatedAt and keep a finished item looking "just now".
      const observed = ticket => ['mr-open', 'ci-pending', 'merged', 'deploy-pending', 'merge-pending',
        'merge-blocked'].includes(ticket.status)
        || (ticket.status === 'ci-passed' && ticket.workflow?.stopAtMr && ticket.workflow?.requiresMergeAuthorization)
        || (ticket.status === 'deployed' && ticket.workflow?.requiresMergeAuthorization
          && ['pending', 'running'].includes(ticket.links?.deployment?.deployJob?.status))
        || (ticket.status === 'ci-passed' && ticket.links?.autoMerge?.state === 'failed'
          && loaded.config.executor?.allowMerge === true)
      const openTickets = Object.values(this.state.tickets)
        .filter(ticket => ticket.links?.commit && observed(ticket) && ticket.links?.acceptance?.ok !== true)
      const candidates = openTickets.filter(ticket => ticketRepo(config, ticket)?.verifyMode !== 'manual')
      const manualCandidates = openTickets.filter(ticket => ticketRepo(config, ticket)?.verifyMode === 'manual')
      // P2 §2.3: a draft/WIP MR is still being written — observing it would only report a half-finished state. Record why
      // it was not checked (so the panel can explain it) and never refresh CI / verify it.
      const isDraft = ticket => ticket.links?.mergeRequest?.workInProgress === true || ticket.links?.mergeRequest?.draft === true
      const drafts = [...manualCandidates, ...candidates].filter(isDraft)
      for (const ticket of drafts) {
        if (!active()) return results
        const autoVerify = ticket.links?.autoVerify
        const headSha = this.autoVerifyHeadSha(ticket)
        results.push({ ticketId: ticket.id, skipped: 'draft' })
        try {
          await this.updateAutoVerify(ticket.id, {
            headSha,
            // A draft wake is not an attempt: keep the per-head counter (reset to 0 when the head moved).
            count: autoVerify?.headSha === headSha ? Number(autoVerify.count) || 0 : 0,
            lastAt: new Date().toISOString(),
            skipped: 'draft',
          })
        } catch (error) { this.log(`auto-verify ${ticket.id} draft record failed: ${this.errorText(error)}`) }
      }
      for (const ticket of manualCandidates) {
        if (!active()) return results
        if (isDraft(ticket)) continue
        // A manual repository observes exactly one remote fact — whether its MR got merged — so the per-head wake-up
        // budget (meant for CI/UAT observation) does not apply: capping it parked MRs that were merged after the three
        // quick checks. The open-state filter above removes the Ticket as soon as it is merged/closed, which is the
        // natural stop; keep the attempt counter only for the panel's history.
        const headSha = this.autoVerifyHeadSha(ticket)
        const previous = ticket.links?.autoVerify
        const count = previous?.headSha === headSha ? (Number(previous.count) || 0) + 1 : 1
        try {
          await this.updateAutoVerify(ticket.id, { headSha, count, lastAt: new Date().toISOString(),
            lastSkipReason: undefined, skipped: undefined })
        } catch (error) { this.log(`auto-verify ${ticket.id} manual record failed: ${this.errorText(error)}`) }
        if (!active()) return results
        try {
          const result = await verify({ engine: this, ticketId: ticket.id })
          if (!active()) return results
          results.push({ ticketId: ticket.id, status: result.status, merged: result.verification?.merged })
          if (result.status !== ticket.status) this.log(`ticket ${ticket.id}: ${ticket.status} -> ${result.status}`)
          await this.completeAcceptanceOnVerify(ticket.id, result.status)
          if (!active()) return results
        } catch (error) { this.log(`verify ${ticket.id} failed: ${error instanceof Error ? error.message : String(error)}`) }
      }
      for (const ticket of candidates) {
        if (!active()) return results
        if (isDraft(ticket)) continue
        // P2 §2.3: cap the automatic wake-ups per head commit; the attempt is persisted *before* touching GitLab.
        const attempt = await this.prepareAutoVerify(ticket)
        if (!active()) return results
        if (attempt?.skipped) { results.push({ ticketId: ticket.id, skipped: attempt.skipped }); continue }
        let ci
        if (ticket.links?.mergeRequest?.iid) {
          try { ci = await refreshCi({ engine: this, ticketId: ticket.id }) }
          catch (error) { this.log(`ci refresh ${ticket.id} failed: ${error instanceof Error ? error.message : String(error)}`) }
          if (!active()) return results
        }
        try {
          const result = await verify({ engine: this, ticketId: ticket.id })
          if (!active()) return results
          results.push({ ticketId: ticket.id, status: result.status, merged: result.verification?.merged,
            ci: ci?.status ?? ci?.skipped })
          if (result.status !== ticket.status) this.log(`ticket ${ticket.id}: ${ticket.status} -> ${result.status}`)
          await this.completeAcceptanceOnVerify(ticket.id, result.status)
          if (!active()) return results
        } catch (error) {
          if (!active()) return results
          this.log(`verify ${ticket.id} failed: ${error instanceof Error ? error.message : String(error)}`)
          // A timeout says nothing about the commit: refund the attempt so a flaky network cannot park the head with
          // 'auto-verify-limit' for good. A verdict-style failure still consumes the budget.
          if (transportFailure(error)) {
            try {
              await this.updateAutoVerify(ticket.id, { headSha: attempt.headSha,
                count: Math.max(0, (Number(attempt.count) || 1) - 1), lastAt: new Date().toISOString() })
            } catch (refundError) { this.log(`auto-verify ${ticket.id} refund failed: ${this.errorText(refundError)}`) }
          }
        }
      }
      return results
    } catch (error) {
      if (!isCurrent()) return results
      throw error
    }
  }

  /** The commit an automatic verification is watching (MR head when known, else the pushed commit). */
  autoVerifyHeadSha(ticket) {
    return ticket.links?.mergeRequest?.headSha ?? ticket.links?.commit
  }

  /** Persist one `ticket.links.autoVerify` snapshot without clobbering concurrent link fields. */
  async updateAutoVerify(ticketId, patch) {
    return this.state.atomic((doc) => {
      const ticket = doc.tickets?.[ticketId]
      if (!ticket) return undefined
      const links = { ...(ticket.links ?? {}) }
      const autoVerify = { ...(links.autoVerify ?? {}), ...patch }
      if (patch.skipped === undefined) delete autoVerify.skipped
      if (patch.lastSkipReason === undefined) delete autoVerify.lastSkipReason
      links.autoVerify = autoVerify
      ticket.links = links
      return autoVerify
    })
  }

  /**
   * P2 §2.3: decide whether this automatic verification may run. `headSha` scopes the budget; a new head commit resets
   * it (a force-push deserves fresh observations), and reaching MAX_AUTO_VERIFY parks it with a visible reason.
   * → { skipped:'auto-verify-limit' } | { headSha, count } (the attempt has been persisted either way)
   */
  async prepareAutoVerify(ticket) {
    const headSha = this.autoVerifyHeadSha(ticket)
    const previous = ticket.links?.autoVerify
    const now = new Date().toISOString()
    const parkedLongEnough = previous?.lastAt !== undefined
      && Date.now() - Date.parse(String(previous.lastAt)) >= AUTO_VERIFY_STALE_MS
    if (previous?.headSha === headSha && (Number(previous.count) || 0) >= MAX_AUTO_VERIFY && !parkedLongEnough) {
      // Park it: no refreshCi/verify call, only the reason (logged once per head so the loop stays quiet).
      if (previous.lastSkipReason !== 'auto-verify-limit') {
        this.log(`auto-verify ${ticket.id} limit reached for ${headSha ?? 'unknown head'}`)
        try {
          await this.updateAutoVerify(ticket.id, { headSha, count: Number(previous.count) || MAX_AUTO_VERIFY,
            lastAt: now, lastSkipReason: 'auto-verify-limit' })
        } catch (error) { this.log(`auto-verify ${ticket.id} limit record failed: ${this.errorText(error)}`) }
      }
      return { skipped: 'auto-verify-limit', headSha }
    }
    const count = previous?.headSha === headSha ? (Number(previous.count) || 0) + 1 : 1
    await this.updateAutoVerify(ticket.id, { headSha, count, lastAt: now })
    return { headSha, count }
  }

  /** P1 §4.2: verification reaching a delivered state completes the open acceptance round (never throws). */
  async completeAcceptanceOnVerify(ticketId, status) {
    if (!['deployed', 'merged'].includes(status)) return undefined
    try { return await this.markAcceptanceDelivered(ticketId) }
    catch (error) { this.log(`acceptance ${ticketId} delivered failed: ${this.errorText(error)}`); return undefined }
  }

  async schedule() {
    clearTimeout(this.timer)
    // A restart (`refresh()` after a settings save) used to leave the chain that was already running: its own
    // `setTimeout` landed after the new one's and each chain kept rescheduling itself, so polls multiplied with every
    // save. The generation is what the chain compares against before it reschedules; bumping it retires the old one.
    const generation = this.pollGeneration = (this.pollGeneration ?? 0) + 1
    const run = async () => {
      try {
        // Paused keeps the timer running so resuming needs no restart, but does not poll Octo.
        const polled = this.readConfig().config
        if (polled.paused !== true && polled.pausedIntake !== true) await this.pollOnce({ dryRun: false })
      } catch (error) { this.log(`engine poll failed: ${error instanceof Error ? error.message : String(error)}`) }
      if (!this.started || generation !== this.pollGeneration) return
      const config = this.readConfig().config
      this.timer = setTimeout(run, Math.min(MAX_POLL_SECONDS, Math.max(2, config.pollSeconds)) * 1000)
      this.timer.unref?.()
    }
    this.timer = setTimeout(run, 1000)
    this.timer.unref?.()
  }

  // ---------------------------------------------------------------------------
  // P2-1 Ticket automation (contract §1.2): a Ticket can run itself on a heartbeat or once a day. Configuration lives
  // on the Ticket (`ticket.automation`); this scheduler only decides when a due one may start and records why not.
  // ---------------------------------------------------------------------------

  /** Create/replace the independent schedule timer (15s, unref); tick errors never kill the timer. */
  scheduleAutomation() {
    clearTimeout(this.scheduleTimer)
    const generation = this.automationGeneration = (this.automationGeneration ?? 0) + 1
    const tick = async () => {
      try { await this.tickSchedules() }
      catch (error) { this.log(`schedule tick failed: ${this.errorText(error)}`) }
      // §13: the same tick advances open goals (linking tickets, rounds and deployments). Throttled inside goalTick.
      try { await this.goalTick() }
      catch (error) { this.log(`goal tick failed: ${this.errorText(error)}`) }
      // Goal auto-advance: with autoRun on, goal-linked Tickets move past the manual gate/CI/merge/verify/accept stops.
      try { await this.autoAdvanceGoalTickets() }
      catch (error) { this.log(`goal auto-advance failed: ${this.errorText(error)}`) }
      // Transient worker failures: continue the failed run's conversation instead of waiting for a person.
      try { await this.retryTick() }
      catch (error) { this.log(`retry tick failed: ${this.errorText(error)}`) }
      // Conflicting auto-merges: rebase/rebuild the branch and push it again, so the loop can finish the merge.
      try { await this.repairTick() }
      catch (error) { this.log(`repair tick failed: ${this.errorText(error)}`) }
      try { await this.flushPromotedSites() }
      catch (error) { this.log(`site promotion flush failed: ${this.errorText(error)}`) }
      if (!this.started || generation !== this.automationGeneration) return
      this.scheduleTimer = setTimeout(tick, SCHEDULE_TICK_MS)
      this.scheduleTimer.unref?.()
    }
    this.scheduleTimer = setTimeout(tick, SCHEDULE_TICK_MS)
    this.scheduleTimer.unref?.()
  }

  /**
   * One scheduler pass: every due Ticket either becomes a run (persisted first, then executed asynchronously) or gets
   * its `lastSkipReason` written. Skip precedence is fixed by the contract so the panel explains one reason, not five.
   * → { dispatched:[ticketId], skipped:[{ticketId, reason}], busy? }
   */
  async tickSchedules(nowMs = Date.now()) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    const stopped = () => ({ dispatched: [], skipped: [], stopped: true })
    if (!isCurrent()) return stopped()
    if (this.scheduleTicking) return { dispatched: [], skipped: [], busy: true }
    this.scheduleTicking = true
    const tickToken = {}
    this.scheduleTickToken = tickToken
    try {
      const loaded = this.readConfig()
      const config = loaded.config
      const now = new Date(nowMs).toISOString()
      const due = Object.values(this.state.tickets ?? {})
        .filter(ticket => ticket && isDue(ticket.automation, nowMs))
      const dispatched = []
      const skipped = []
      const changes = []
      for (const ticket of due) {
        const automation = ticket.automation
        const reason = this.automationSkipReason(ticket, config)
        if (reason) {
          skipped.push({ ticketId: ticket.id, reason })
          // Only persist a change: a paused engine with a due Ticket would otherwise rewrite the document every tick.
          if (automation.lastSkipReason !== reason) changes.push({ ticketId: ticket.id, before: automationKey(automation), skipReason: reason })
          continue
        }
        const nextAt = nextRunAt(automation, nowMs)
        changes.push({ ticketId: ticket.id, before: automationKey(automation), dispatch: automation.mode, nextAt, at: now })
        // Keep the pre-attempt counters so a pause that lands after this tick can put the queued Ticket back exactly
        // where it was instead of silently consuming one execution (AC-02).
        dispatched.push({ ticketId: ticket.id, mode: automation.mode, restore: {
          executions: Number(automation.executions) || 0,
          nextAt: automation.nextAt,
          lastRunAt: automation.lastRunAt,
          lastTrigger: automation.lastTrigger,
          expectedAutomation: '', activityId: '',
        } })
      }
      const planned = new Map(dispatched.map(item => [item.ticketId, item]))
      const committed = new Set()
      if (changes.length) {
        // Persist the attempt *before* executing: a crash mid-run must not let the same heartbeat fire again blindly.
        await this.state.atomic((doc) => {
          if (!isCurrent()) throw new Error('engine lifetime ended before scheduled attempt persistence')
          const currentConfig = this.readConfig().config
          for (const change of changes) {
            const ticket = doc.tickets?.[change.ticketId]
            if (!ticket) continue
            if (automationKey(ticket.automation) !== change.before) {
              skipped.push({ ticketId: ticket.id, reason: 'automation-changed' })
              continue
            }
            const automation = { ...(ticket.automation ?? {}) }
            const currentReason = change.skipReason ?? this.automationSkipReason(ticket, currentConfig)
            if (currentReason) {
              automation.lastSkipReason = currentReason
              if (!change.skipReason) skipped.push({ ticketId: ticket.id, reason: currentReason })
            } else {
              automation.executions = (Number(automation.executions) || 0) + 1
              automation.lastRunAt = change.at
              automation.lastTrigger = change.dispatch
              if (change.nextAt) automation.nextAt = change.nextAt
              else delete automation.nextAt
              delete automation.lastSkipReason
            }
            ticket.automation = automation
            if (!currentReason) {
              const activity = appendActivity(ticket, { kind: 'run', actorKind: 'system',
                detail: `定时触发（${change.dispatch}）`, refs: { trigger: change.dispatch, at: change.at } })
              const selected = planned.get(ticket.id)
              if (!selected) throw new Error('scheduled selection is unavailable')
              selected.restore.expectedAutomation = automationKey(automation)
              selected.restore.activityId = activity?.id ?? ''
              committed.add(ticket.id)
            }
          }
        })
      }
      if (!isCurrent()) return stopped()
      const ready = dispatched.filter(item => committed.has(item.ticketId))
      if (ready.length) this.queueScheduledRuns(ready)
      return { dispatched: ready.map(item => item.ticketId), skipped }
    } catch (error) {
      if (!isCurrent()) return stopped()
      throw error
    } finally {
      if (this.scheduleTickToken === tickToken) {
        this.scheduleTicking = false
        this.scheduleTickToken = undefined
      }
    }
  }

  /** Fixed skip precedence for a due automation (never throws on a partial config). */
  automationSkipReason(ticket, config, { skipDispatching = false } = {}) {
    if (config?.paused === true) return 'paused'
    // Dispatch pause keeps the queue intact, but nothing may start while it is on (including scheduled Tickets).
    if (config?.pausedDispatch === true) return 'dispatch-paused'
    if (config?.executor?.enabled !== true) return 'executor-disabled'
    if (ticket.status === 'working') return 'working'
    // Dismissing/closing a Ticket keeps its automation object, so without this a finished Ticket would be
    // dispatched again on every heartbeat (the executor guard is the second line of defence).
    if (ticket.status === 'dismissed') return 'dismissed'
    if (ticket.status === 'closed') return 'closed'
    if (ticket.status === 'gate-blocked' || ticket.status === 'awaiting-answer') return 'parked'
    if (ticket.dispatchGuard && ticket.dispatchGuard.status !== 'allowed') return 'role-guard'
    // The executor for this Ticket is still running from a previous tick: report it like any other in-flight work.
    if (!skipDispatching && this.scheduleDispatching.has(ticket.id)) return 'working'
    const maxExecutions = ticket.automation?.maxExecutions
    if (Number.isFinite(maxExecutions) && (Number(ticket.automation?.executions) || 0) >= maxExecutions) return 'max-executions'
    let repo
    try { repo = ticketRepo(config, ticket) } catch { repo = undefined }
    if (!repo) return 'no-repo'
    // A disabled repository accepts no new work: skip before the attempt is persisted or a "定时触发" activity is
    // written, instead of counting an execution that the executor will refuse.
    if (repo.enabled === false) return 'repo-disabled'
    return undefined
  }

  /** Run dispatches serially, off the tick's call stack; the in-memory set keeps one Ticket from overlapping itself. */
  queueScheduledRuns(items) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return
    const dispatching = this.scheduleDispatching
    for (const item of items) dispatching.add(item.ticketId)
    const run = async () => {
      for (const item of items) {
        if (!isCurrent()) return
        try { await this.executeScheduledTicket(item.ticketId, item.mode, item.restore) }
        finally { dispatching.delete(item.ticketId) }
      }
    }
    const chain = (this.scheduleDispatchQueue ?? Promise.resolve()).then(run, run)
    this.scheduleDispatchQueue = chain.catch(() => {})
  }

  /** Call the executor with the automation mode as its trigger; failures are logged and never bubble into the timer. */
  /**
   * Put a dispatched attempt back exactly where it was when no run actually started (paused before dispatch, or the
   * executor refused it): the persisted executions+1 / lastRunAt belong to a run that never happened, so a Ticket
   * refused as `working` used to burn one automatic slot per tick.
   */
  async restoreScheduledAttempt(ticketId, restore, reason) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return
    try {
      if (!restore?.expectedAutomation) return
      const owned = { ...restore }
      if (automationKey(this.state.tickets?.[ticketId]?.automation) !== owned.expectedAutomation) return
      await this.state.atomic((doc) => {
        if (!isCurrent()) throw new Error('engine lifetime ended before scheduled attempt refund')
        const ticket = doc.tickets?.[ticketId]
        if (!ticket) return
        if (automationKey(ticket.automation) !== owned.expectedAutomation) {
          throw Object.assign(new Error('scheduled reservation changed before refund'), { code: 'schedule-changed' })
        }
        const automation = { ...(ticket.automation ?? {}) }
        automation.executions = owned.executions
        if (owned.nextAt) automation.nextAt = owned.nextAt
        else delete automation.nextAt
        if (owned.lastRunAt) automation.lastRunAt = owned.lastRunAt
        else delete automation.lastRunAt
        if (owned.lastTrigger) automation.lastTrigger = owned.lastTrigger
        else delete automation.lastTrigger
        if (reason) automation.lastSkipReason = reason
        ticket.automation = automation
        // Remove only this unused reservation's event, wherever newer operator activity has placed it.
        if (owned.activityId && Array.isArray(ticket.activities)) {
          ticket.activities = ticket.activities.filter(item => item.id !== owned.activityId)
        }
      })
    } catch (error) {
      if (!isCurrent() || error?.code === 'schedule-changed') return
      throw error
    }
  }

  async executeScheduledTicket(ticketId, mode, restore) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return { skipped: 'stopped' }
    // Re-check the pause right before dispatch: the queue may have waited while an operator paused the panel, and a
    // due Ticket must not start just because it was already queued (review P1 AC-02).
    const config = this.readConfig?.()?.config ?? {}
    if (config.paused === true || config.pausedDispatch === true) {
      const reason = config.paused === true ? 'paused' : 'dispatch-paused'
      await this.restoreScheduledAttempt(ticketId, restore, reason)
      if (!isCurrent()) return { skipped: 'stopped' }
      this.log(`schedule ${ticketId} skipped: ${reason}`)
      return { skipped: reason }
    }
    if (this.state.tickets?.[ticketId]?.stop) {
      await this.restoreScheduledAttempt(ticketId, restore, 'stopped')
      if (!isCurrent()) return { skipped: 'stopped' }
      this.log(`schedule ${ticketId} skipped: stopped`)
      return { skipped: 'stopped' }
    }
    const execute = this.deps.executeTicket ?? (await import('./executor.js')).executeTicket
    if (!isCurrent()) return { skipped: 'stopped' }
    const current = this.state.tickets?.[ticketId]
    if (!current) return { skipped: 'missing' }
    if (restore?.expectedAutomation && automationKey(current.automation) !== restore.expectedAutomation) {
      return { skipped: 'automation-changed' }
    }
    if (current.automation?.enabled !== true || current.automation.mode !== mode) {
      await this.restoreScheduledAttempt(ticketId, restore, undefined)
      return { skipped: 'automation-changed' }
    }
    // The reservation itself is not an already-used budget slot, and this queue owns its dispatch marker.
    const candidate = { ...current, automation: { ...current.automation,
      executions: restore?.expectedAutomation ? restore.executions : current.automation.executions } }
    const reason = this.automationSkipReason(candidate, this.readConfig().config, { skipDispatching: true })
    if (reason) {
      await this.restoreScheduledAttempt(ticketId, restore, reason)
      if (!isCurrent()) return { skipped: 'stopped' }
      return { skipped: reason }
    }
    const runsBefore = () => this.state.state.runs?.length ?? 0
    const before = runsBefore()
    try {
      this.log(`schedule ticket ${ticketId} (${mode})`)
      const run = await execute({ ctx: this.ctx, engine: this, ticketId, dryRun: false, trigger: mode,
        log: line => this.log(`executor ${ticketId}: ${line}`) })
      this.log(`schedule ${ticketId}: ${run?.status ?? 'unknown'}`)
      return run
    } catch (error) {
      if (!isCurrent()) return { skipped: 'stopped' }
      this.log(`schedule ${ticketId} failed: ${this.errorText(error)}`)
      // Give the attempt back when no run exists: a dispatch refused before it started (ticket already working,
      // repository disabled, token missing) used to burn the persisted executions/lastRunAt of a run that never happened.
      if (runsBefore() === before) await this.restoreScheduledAttempt(ticketId, restore, undefined).catch(() => {})
      return undefined
    }
  }

  /**
   * `POST engine/ticket/:id/automation` — merge the operator patch onto the Ticket's automation (P2 §1.2). An invalid
   * patch is rejected without touching the stored config; a valid one is persisted with an activity row for the log.
   * → { ticket, automation } | { missing:true } | { invalid:string }
   */
  async setTicketAutomation(ticketId, patch = {}) {
    // The merge used to normalize against a snapshot taken before the critical section: a schedule tick landing in
    // between (executions+1, nextAt) was overwritten by this write, so an execution was lost and nextAt moved back to
    // a slot that had already fired. Normalizing inside the same atomic keeps both writers on one document.
    const at = new Date().toISOString()
    const outcome = /** @type {any} */ (await this.state.atomic((doc) => {
      const current = doc.tickets?.[ticketId]
      if (!current) return { missing: true }
      const { automation, error } = normalizeAutomation(patch ?? {}, current.automation ?? {}, Date.now())
      if (error) return { invalid: error }
      doc.tickets[ticketId] = { ...current, automation, updatedAt: at }
      appendActivity(doc.tickets[ticketId], {
        kind: 'status', actorKind: 'user',
        detail: `自动化：${describeAutomation(automation) || '关闭'}`,
        refs: { automation: { mode: automation.mode, enabled: automation.enabled } },
      })
      return { automation }
    }))
    if (outcome?.invalid) return { invalid: outcome.invalid }
    const saved = this.state.tickets[ticketId]
    return saved ? { ticket: saved, automation: saved.automation ?? outcome?.automation } : { missing: true }
  }

  stop() {
    this.started = false
    // D2-05: stop() used to only clear timers, so an in-flight run kept going after the plugin was disabled (the host
    // docs use disable→enable to reload the host half) and wrote its result over the document the next engine had
    // already reconciled to `interrupted`. Signalling the runs and closing the document keeps the two engines apart:
    // the in-flight run ends as stopped, and its later persists are dropped (see LiveState.close).
    this.disposed = true
    this.coordination.closeLedgers?.()
    this.polling = false
    this.pollingToken = undefined
    this.lifecycleToken = {}
    this.scheduleTicking = false
    this.scheduleTickToken = undefined
    this.scheduleDispatching = new Set()
    this.scheduleDispatchQueue = undefined
    this.goals?.invalidatePendingWrites?.()
    this.state.close?.()
    // The other ledgers outlive the engine object too: a run/signal write finishing after a plugin reload must not
    // overwrite the files the next engine has already loaded (same reasoning as LiveState.close).
    this.inbox.close?.()
    this.signals.close?.()
    this.operations.close?.()
    this.acceptance.close?.()
    void this.notify?.close?.()
    // R05: workflow ledgers are cached per goal on the GoalStore; a stopped engine must not keep writing them either.
    for (const store of this.goals?.workflowStores?.values?.() ?? []) store.close?.()
    this.goals?.workflowStores?.clear?.()
    clearTimeout(this.timer)
    clearTimeout(this.verifyTimer)
    clearTimeout(this.scheduleTimer)
    this.timer = undefined
    this.verifyTimer = undefined
    this.scheduleTimer = undefined
    this.client = undefined
    return this._siteFlush ? this._siteFlush.catch(() => {}) : Promise.resolve()
  }

  /** The host failed to start this engine after the object existed (e.g. `start()` threw): say so in `status()`.
      Without this the phase stayed `starting` — which the panel reads as "running" — while every route answered 503. */
  setStartError(error) {
    this.started = false
    this.lastStatus = { phase: 'error', error: `engine start failed: ${error}`,
      errorI18n: { code: 'status.engine.start-failed', values: { detail: `${error}` } },
      at: new Date().toISOString() }
  }

  /** One poll pass, dispatching on the configured intake mode. */
  async pollOnce({ dryRun = true } = {}) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    const loaded = this.readConfig()
    const mode = loaded.config.octo.intake === 'events' ? 'events' : 'sync'
    // The pause switches stop the live path only: a dry run never writes or acts, so it stays available for
    // diagnosis. `pausedIntake` must be checked here too — otherwise the manual poll endpoint still consumes messages
    // and advances the cursor while the UI says intake is paused (review finding AC-02).
    if (!dryRun && (loaded.config.paused === true || loaded.config.pausedIntake === true)) {
      return { error: 'paused', dryRun, mode, reason: loaded.config.paused === true ? 'paused' : 'intake' }
    }
    if (this.polling) return { skipped: 'busy', status: this.lastStatus }
    this.polling = true
    const pollingToken = {}
    this.pollingToken = pollingToken
    try {
      if (mode === 'sync') return await this.pollSync(loaded, { dryRun })
      return await this.pollEvents(loaded, { dryRun })
    } catch (error) {
      if (!isCurrent()) return { error: 'engine is stopped', dryRun, mode }
      const message = error instanceof Error ? error.message : String(error)
      this.lastStatus = { phase: 'error', mode, error: message, at: new Date().toISOString() }
      return { error: message, dryRun, mode }
    } finally {
      if (this.pollingToken === pollingToken) { this.polling = false; this.pollingToken = undefined }
      // Polls can accept tickets or record deployments, so the goal view follows them; goalTick() is throttled.
      if (!dryRun && isCurrent()) await this.goalTick()
    }
  }

  /** Earlier contextOnly messages (same thread, within 10 minutes) that a new request can absorb. */
  contextMessagesOf(threadKey, at, pendingRecords = []) {
    if (!threadKey || typeof at !== 'string') return []
    const since = new Date(Date.parse(at) - CONTEXT_WINDOW_MS).toISOString()
    const triggers = [...Object.values(this.state.triggers ?? {}), ...pendingRecords.map(record => record.trigger).filter(Boolean)]
    const decisions = new Map()
    for (const decision of [...Object.values(this.state.decisions ?? {}), ...pendingRecords.map(record => record.decision).filter(Boolean)]) {
      decisions.set(decision.id, decision)
    }
    const found = []
    for (const trigger of triggers) {
      if (!trigger || !Array.isArray(trigger.threads) || !trigger.threads.includes(threadKey)) continue
      if (trigger.at < since || trigger.at >= at) continue
      const decision = decisions.get(trigger.disposition?.decisionId)
      if (!decision || decision.kind !== 'ignore' || decision.contextUsedBy) continue
      if (!(decision.reason ?? []).some(item => item.code === 'contextOnly')) continue
      found.push({ id: trigger.id, at: trigger.at, text: String(trigger.text ?? ''), decision })
    }
    found.sort((left, right) => String(left.at).localeCompare(String(right.at)))
    return found.slice(-5)
  }

  /** Prepend earlier context to an accepted ticket and mark it used exactly once. */
  attachContext(pendingRecords, built) {
    const ticket = built.ticket
    if (!ticket) return
    const contexts = this.contextMessagesOf(built.thread?.key, built.trigger?.at, pendingRecords)
    if (!contexts.length) return
    ticket.body = `${contexts.map(context => context.text).join('\n\n')}\n\n---\n\n${ticket.body}`
    ticket.origin = { ...ticket.origin, contextTriggerIds: contexts.map(context => context.id) }
    for (const context of contexts) context.decision.contextUsedBy = ticket.id
  }

  // ---------------------------------------------------------------------------
  // Shadow decision model (eval.mode='shadow'): ask the model, store the answer, never act on it.
  // ---------------------------------------------------------------------------

  /**
   * Whether shadow mode can call the model, plus the operator-facing reason when it cannot. Pure: the status view
   * uses it on every poll, so it never creates a client or touches the network.
   */
  shadowReadiness(config, tokens) {
    const mode = config?.eval?.mode ?? 'rules'
    if (mode !== 'shadow' && mode !== 'hybrid') {
      return { enabled: false, ready: false, reason: `eval.mode=${mode}`,
        reasonI18n: { code: 'status.readiness.mode', values: { mode } } }
    }
    const decision = config?.eval?.decision
    if (!decision?.endpoint || !decision?.model) {
      return { enabled: true, ready: false, reason: 'eval.decision.endpoint / model 未配置',
        reasonI18n: { code: 'status.readiness.endpoint-missing' } }
    }
    if (!tokens?.decision) {
      return { enabled: true, ready: false, reason: 'decision token 未配置（eval.decision.tokenFile）',
        reasonI18n: { code: 'status.readiness.token-missing' } }
    }
    return { enabled: true, ready: true }
  }

  /**
   * Resolve the judge client for this configuration; no `judge` means shadow mode is off or not fully configured.
   * @returns {{ judge?: any, reason?: string, reasonI18n?: { code: string, values?: Record<string, any> } }}
   */
  judgeFor(loaded) {
    const readiness = this.shadowReadiness(loaded?.config, loaded?.tokens)
    if (!readiness.ready) return { reason: readiness.reason,
      ...(readiness.reasonI18n ? { reasonI18n: readiness.reasonI18n } : {}) }
    const decision = loaded.config.eval.decision
    try {
      const createJudge = this.deps.createJudge ?? createSystemOneJudge
      return { judge: createJudge({ endpoint: decision.endpoint, model: decision.model, token: loaded.tokens.decision,
        timeoutMs: decision.timeoutMs, fetchImpl: this.deps.fetch }) }
    } catch (error) {
      return { reason: this.errorText(error) }
    }
  }

  /**
   * `POST engine/eval/test` — one real request through the decision model, for the settings page's test button.
   * Body may override endpoint/model/token so a value can be tested before it is saved. Returns `{ ok: true, ... }`
   * or `{ ok: false, error }`; never throws, because "not reachable" is exactly what the button exists to report.
   */
  async testDecision(override = {}) {
    const loaded = this.readConfig()
    const decision = loaded?.config?.eval?.decision ?? {}
    const pick = value => (typeof value === 'string' && value.trim() ? value.trim() : undefined)
    const endpoint = pick(override.endpoint) ?? decision.endpoint
    const model = pick(override.model) ?? decision.model
    const token = pick(override.token) ?? loaded?.tokens?.decision
    try {
      const createJudge = this.deps.createJudge ?? createSystemOneJudge
      const judge = createJudge({ endpoint, model, token, timeoutMs: decision.timeoutMs, fetchImpl: this.deps.fetch })
      const result = await judge.judge({ text: '需求：给库存表新增一个视图，按日期导出数据。' })
      const answers = result?.answers ?? {}
      return { ok: true, endpoint, model: result?.model ?? model, latencyMs: result?.latencyMs,
        repoTask: answers.repoTask, category: answers.category, risk: answers.risky }
    } catch (error) {
      return { ok: false, error: this.errorText(error) }
    }
  }

  /**
   * Ask the decision model about every evaluated record's trigger and store the answer as `decision.shadow`.
   * Intake never waits for a verdict: a failed call becomes an auditable error row and the rules' own decision is
   * untouched. Budget and parallelism come from `eval.decision` so one poll cannot stall on a slow endpoint.
   * → { judged, failed, skipped, model? } (counts only)
   */
  async attachShadow(records, loaded) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    // hybrid judges before the decision; only shadow judges after it (otherwise a hybrid poll would ask twice).
    if ((loaded?.config?.eval?.mode ?? 'rules') !== 'shadow') return { judged: 0, failed: 0, skipped: 0, reason: 'shadow-mode-off' }
    const list = (Array.isArray(records) ? records : []).filter(record => record?.decision && record?.trigger)
    if (!list.length) return { judged: 0, failed: 0, skipped: 0 }
    const settings = loaded?.config?.eval?.decision ?? {}
    const { judge, reason } = this.judgeFor(loaded)
    if (!judge) {
      this.judgeStats.skipped += list.length
      // One line per reason change: a misconfigured shadow mode must not fill the host log every poll.
      if (this.judgeDisabledReason !== reason) {
        this.judgeDisabledReason = reason
        this.log(`shadow judge disabled: ${reason}`)
      }
      return { judged: 0, failed: 0, skipped: list.length, reason }
    }
    this.judgeDisabledReason = undefined
    const maxPerPoll = Number.isFinite(settings.maxPerPoll) ? Math.max(0, settings.maxPerPoll) : 10
    const concurrency = Math.max(1, Math.min(4, Number.isFinite(settings.concurrency) ? settings.concurrency : 2))
    const queue = list.slice(0, maxPerPoll)
    const skipped = list.length - queue.length
    let ok = 0
    let failed = 0
    let cursor = 0
    const worker = async () => {
      while (cursor < queue.length && isCurrent()) {
        const record = queue[cursor++]
        const at = new Date().toISOString()
        this.judgeStats.calls += 1
        try {
          // Plain message text only: the judge's state must stay a string (see judge.js JUDGE_QUESTIONS_VERSION).
          const result = await judge.judge({ text: record.trigger.text })
          record.decision.shadow = shadowOf(result, { ruleKind: record.decision.kind,
            acceptAt: settings.acceptAt, rejectAt: settings.rejectAt, at })
          ok += 1
          this.judgeStats.ok += 1
          this.judgeStats.lastAt = at
          this.judgeStats.lastLatencyMs = result.latencyMs
        } catch (error) {
          failed += 1
          this.judgeStats.errors += 1
          this.judgeStats.lastAt = at
          this.judgeStats.lastError = this.errorText(error)
          record.decision.shadow = shadowErrorOf(error, { ruleKind: record.decision.kind, at })
          this.log(`shadow judge failed: ${this.errorText(error)}`)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()))
    if (skipped) {
      this.judgeStats.skipped += skipped
      this.log(`shadow judge skipped ${skipped} candidate(s) over the per-poll budget (eval.decision.maxPerPoll=${maxPerPoll})`)
    }
    const stopped = queue.length - cursor
    if (stopped) this.judgeStats.skipped += stopped
    return { judged: ok, failed, skipped: skipped + stopped, model: judge.model }
  }

  /**
   * Intake decision for one candidate. Rules always run first and own every non-accept outcome (R2/R3 are hard gates).
   * In hybrid mode an accepted candidate is additionally gated by the model category: `repo_task` opens, `risky` is
   * blocked, everything else becomes a reviewable ignore (replay from the sources page still overrides it). A judge
   * failure or an exhausted per-poll budget falls back to the rules' accept so an outage cannot silently stop intake.
   * → { evaluation, model?, modelDecision?, fallback? }
   */
  async evaluateForIntake(candidate, config, judge, budget) {
    const ruleEvaluation = evaluate(candidate, config)
    if (ruleEvaluation.kind !== 'accept') return { evaluation: ruleEvaluation }
    if ((config.eval?.mode ?? 'rules') !== 'hybrid') return { evaluation: ruleEvaluation }
    if (!judge || !budget || budget.left <= 0) {
      return { evaluation: ruleEvaluation, fallback: judge ? 'budget' : 'judge-unavailable' }
    }
    budget.left -= 1
    const settings = config.eval?.decision ?? {}
    const at = new Date().toISOString()
    this.hybridStats.calls += 1
    this.judgeStats.calls += 1
    try {
      const result = await judge.judge({ text: candidate.text })
      const category = result.answers?.category
      const probability = result.answers?.repoTask
      const risky = result.answers?.risky
      const riskAt = Number.isFinite(settings.riskAt) ? settings.riskAt : 0.5
      const model = {
        status: 'ok',
        model: result.model,
        questions: JUDGE_QUESTIONS_VERSION,
        ...(typeof category === 'string' ? { category } : {}),
        ...(typeof probability === 'number' ? { p: probability } : {}),
        ...(typeof risky === 'number' ? { riskP: risky } : {}),
        verdict: verdictOf(probability, { acceptAt: settings.acceptAt, rejectAt: settings.rejectAt }),
        ...(Number.isFinite(result.latencyMs) ? { latencyMs: result.latencyMs } : {}),
        at,
      }
      this.judgeStats.ok += 1
      this.judgeStats.lastAt = at
      this.judgeStats.lastLatencyMs = result.latencyMs
      const confidentAccept = category === 'repo_task' && typeof probability === 'number'
        && probability >= (settings.acceptAt ?? 0.5)
      const riskyHit = category === 'risky' || (typeof risky === 'number' && risky >= riskAt)
      if (confidentAccept && !riskyHit) return { evaluation: ruleEvaluation, model, modelDecision: 'accept' }
      const code = riskyHit ? 'modelRisk'
        : typeof category === 'string' && category !== 'repo_task' ? 'modelSkip'
          : typeof probability === 'number' && probability <= (settings.rejectAt ?? 0.2) ? 'modelSkip'
            : 'modelUncertain'
      const values = {
        ...(typeof category === 'string' ? { category } : {}),
        ...(typeof probability === 'number' ? { p: Math.round(probability * 100) / 100 } : {}),
        ...(typeof risky === 'number' ? { riskP: Math.round(risky * 100) / 100 } : {}),
      }
      return { evaluation: { kind: 'ignore', reason: [{ code, values }], rules: ruleEvaluation.rules }, model, modelDecision: code }
    } catch (error) {
      this.hybridStats.fallbacks += 1
      this.judgeStats.errors += 1
      this.judgeStats.lastAt = at
      this.judgeStats.lastError = this.errorText(error)
      this.log(`hybrid judge failed, falling back to rules: ${this.errorText(error)}`)
      return { evaluation: ruleEvaluation,
        model: { status: 'error', questions: JUDGE_QUESTIONS_VERSION, error: this.errorText(error).slice(0, 300), at },
        fallback: 'judge-error' }
    }
  }

  // ---------------------------------------------------------------------------
  // Group notifications (outbox.js/notify.js): derived from the same document the desk reads, posted at most once,
  // answered with group commands. The pump is deliberately outside every status-assignment site.
  // ---------------------------------------------------------------------------

  notifySettingsOf(config) {
    const notify = config?.notify ?? {}
    const types = { ...DEFAULT_NOTIFY_TYPES }
    if (notify.types && typeof notify.types === 'object') {
      for (const type of NOTIFY_TYPES) if (typeof notify.types[type] === 'boolean') types[type] = notify.types[type]
    }
    // `review` is the one type whose switch has a pre-merge source (`review.enabled`). Resolve it here, not just in
    // `reviewSettingsOf`, or the settings page shows the default `false` while a legacy `true` keeps polls posting.
    types.review = this.reviewEnabledOf(config)
    const clock = value => (typeof value === 'string' ? value.trim() : '')
    return {
      enabled: notify.enabled === true,
      allowSenderIds: Array.isArray(notify.allowSenderIds)
        ? notify.allowSenderIds.filter(id => typeof id === 'string' && id) : [],
      types,
      silence: { from: clock(notify.silence?.from), to: clock(notify.silence?.to) },
      digest: { enabled: notify.digest?.enabled === true, time: clock(notify.digest?.time) || '09:00' },
      maxPerPump: Number.isFinite(notify.maxPerPump) ? Math.min(10, Math.max(1, Math.floor(notify.maxPerPump))) : 3,
      perTicketSeconds: Number.isFinite(notify.perTicketSeconds)
        ? Math.min(3600, Math.max(0, Math.floor(notify.perTicketSeconds))) : 60,
      // One reply window for every message that asks the operator to act; `review.expireHours` is the pre-merge key.
      expireHours: Number.isFinite(notify.expireHours) && notify.expireHours >= 1
        ? Math.min(24 * 7, Math.floor(notify.expireHours))
        : Number.isFinite(this.safeConfig().config?.review?.expireHours)
          ? Math.min(24 * 7, Math.floor(this.safeConfig().config.review.expireHours)) : 24,
    }
  }

  /** Everything the current state calls for that the ledger has not seen yet, in one list (pure derivation). */
  deriveNotifyEventsAt(config, now = new Date().toISOString()) {
    const loaded = this.safeConfig()
    const state = this.state?.state
    const inbox = deriveInboxItems({ ended: endedGoalIds(this.reminderGoals()), state, loaded, lastError: this.lastEngineError(), now, notify: this.notify?.state })
    return deriveNotifyEvents({
      state,
      inbox,
      goals: this.goals?.loaded ? this.goals.list() : [],
      types: this.notifySettingsOf(config ?? loaded.config).types,
      baselineAt: this.notify.baselineAt,
      now,
      config: loaded.config ?? config,
    })
  }

  /** `GET engine/notifications` — settings, counts and the recent ledger rows for the panel. */
  async notifyView() {
    if (!this.notify.loaded) await this.notify.load()
    const config = this.safeConfig().config
    return { ...this.notifySettingsOf(config), counts: this.notify.counts(), lastPumpAt: this.notify.state.lastPumpAt,
      lastClear: this.notify.state.lastClear ?? null, items: this.notify.latest(20) }
  }

  /**
   * One guarded group send. Resolves the single allowed destination (goal.chatId when a goal is involved),
   * refuses mismatched/unbound routes before calling the client, and records the refusal for the panel inbox.
   * @param {{client?: any, ticket?: any, record?: any, goal?: any, goalId?: any, repoId?: any, channelId?: any,
   *   channelType?: any, text?: any, kind?: string}} [input]
   */
  async sendGuardedNotice({ client, ticket, record, goal, goalId, repoId, channelId, channelType, text, kind = 'notify' } = {}) {
    const config = this.safeConfig().config ?? {}
    const targetGoalId = goalId ?? goal?.id ?? ticket?.goalId ?? record?.goalId
    const targetTicketId = ticket?.id ?? record?.ticketId
    const targetGoal = goal ?? (targetGoalId && this.goals?.loaded
      ? this.goals.list().find(item => String(item.id) === String(targetGoalId)) : undefined)
    const route = resolveNotifyRoute({
      goal: targetGoal, goalId: targetGoalId, ticket, config,
      repoId: repoId ?? ticket?.repoId ?? record?.repoId ?? targetGoal?.repo,
      channelId: channelId ?? ticket?.origin?.channelId ?? targetGoal?.chatId,
      channelType: channelType ?? ticket?.origin?.channelType,
    })
    if (!route.ok) {
      await this.recordNotifyRejection({
        kind, ticket, ticketId: targetTicketId, goalId: targetGoalId,
        repoId: repoId ?? ticket?.repoId ?? record?.repoId ?? targetGoal?.repo,
        channelId: channelId ?? ticket?.origin?.channelId ?? targetGoal?.chatId ?? '',
        code: route.code, reason: route.reason, route,
      })
      return { sent: false, rejected: true, route }
    }
    if (typeof client?.sendText !== 'function') return { sent: false, route, error: 'octo client unavailable' }
    try {
      await client.sendText({ channelId: route.channelId, channelType: route.channelType, content: text })
      if (this.notify?.loaded) {
        await this.notify.resolveRejection({ kind, ticketId: targetTicketId, goalId: targetGoalId }).catch(() => {})
      }
      return { sent: true, route }
    } catch (error) {
      this.log(`${kind} send failed: ${this.errorText(error)}`)
      return { sent: false, route, error: this.errorText(error) }
    }
  }

  /**
   * Persist one observable refusal and surface it in the panel inbox (deduped per kind/ticket/goal/code).
   * @param {{kind?: string, ticket?: any, ticketId?: any, goalId?: any, repoId?: any, channelId?: any, code?: any,
   *   reason?: any, route?: any, increment?: boolean}} [entry]
   */
  async recordNotifyRejection({ kind = 'notify', ticket, ticketId, goalId, repoId, channelId, code, reason, route, increment = true } = {}) {
    if (!this.notify.loaded) await this.notify.load().catch(() => {})
    const entry = {
      kind,
      ticketId: ticketId ?? ticket?.id,
      goalId: goalId ?? ticket?.goalId,
      repoId: repoId ?? ticket?.repoId,
      code,
      reason,
      targetChannelId: String(channelId ?? ticket?.origin?.channelId ?? ''),
      expectedChannelId: String(route?.values?.expectedChannelId ?? route?.expectedChannelId ?? ''),
    }
    this.log(`notify rejected [${kind}] ${code ?? ''}: ${reason ?? ''}`)
    try {
      await this.notify.recordRejection(entry, increment ? {} : { increment: false })
      await this.refreshInbox()
    } catch (error) { this.log(`notify rejection record failed: ${this.errorText(error)}`) }
    return entry
  }

  /**
   * Idempotent routing migration: unfinished goal-linked Tickets and pending notifications move to goal.chatId.
   * Content-compared, backed up before writing, terminal/sent history untouched; invalid routes are skipped and
   * recorded as observable rejections.
   */
  async migrateNotifyRouting() {
    const loaded = this.safeConfig()
    const config = loaded.config
    if (!config || !loaded.exists) return { ticketChanges: [], notifyChanges: [], skipped: [], changed: false, skippedReason: 'no-config' }
    if (!this.notify.loaded) await this.notify.load()
    const goals = this.goals?.loaded ? this.goals.list() : []
    const plan = planNotifyRoutingMigration({ config, goals, tickets: this.state?.state?.tickets ?? {}, notify: this.notify.state })
    const hasChanges = plan.ticketChanges.length > 0 || plan.notifyChanges.length > 0
    const recordSkipped = async () => {
      for (const skip of plan.skipped) {
        await this.recordNotifyRejection({
          kind: skip.kind === 'notify' ? 'migration' : 'migration-ticket',
          ticketId: skip.ticketId ?? (skip.kind === 'ticket' ? skip.id : undefined),
          goalId: skip.goalId, repoId: skip.repoId, channelId: skip.targetChannelId,
          code: skip.code, reason: skip.reason, route: { values: { expectedChannelId: skip.expectedChannelId } },
          increment: false,
        })
      }
    }
    if (!hasChanges) {
      await recordSkipped()
      this.notifyMigrationDone = true
      return { ...plan, changed: false }
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    try {
      if (plan.ticketChanges.length) {
        await copyFileDurable(this.state.file, `${this.state.file}.bak-notify-routing-${stamp}.json`)
      }
      if ((plan.notifyChanges.length || plan.skipped.length) && existsSync(this.notify.file)) {
        await copyFileDurable(this.notify.file, `${this.notify.file}.bak-notify-routing-${stamp}.json`)
      }
    } catch (error) {
      this.log(`notify routing migration backup failed: ${this.errorText(error)}`)
      return { ...plan, changed: false, error: this.errorText(error) }
    }
    if (plan.ticketChanges.length) {
      await this.state.atomic((doc) => {
        for (const change of plan.ticketChanges) {
          const ticket = doc.tickets?.[change.id]
          if (!ticket) continue
          ticket.origin = { ...(ticket.origin ?? {}), channelId: change.to,
            channelType: Number(ticket.origin?.channelType) || change.channelType }
        }
      })
    }
    if (plan.notifyChanges.length) {
      await this.notify.atomic((current) => {
        const next = applyNotifyRoutingMigration({ tickets: [], notify: current, plan }).notify
        current.items = next.items
        return next.items
      })
    }
    await recordSkipped()
    this.notifyMigrationDone = true
    if (plan.ticketChanges.length) await this.refreshInbox().catch(() => {})
    this.log(`notify routing migration: tickets=${plan.ticketChanges.length} notifications=${plan.notifyChanges.length} skipped=${plan.skipped.length}`)
    return { ...plan, changed: true }
  }

  /** Send one group command acknowledgement; never throws into the poll. */
  async notifyReply(client, channelId, channelType, text, context = {}) {
    if (typeof client?.sendText !== 'function' || !channelId) return
    await this.sendGuardedNotice({
      client, channelId, channelType, text: `Superagent: ${text}`,
      ticket: context.ticket, goal: context.goal, goalId: context.goalId, repoId: context.repoId,
      kind: context.kind ?? 'ack',
    })
  }

  // ---------------------------------------------------------------------------
  // §13 Goals: the cockpit read model, the draft/open/action surface and the §13.6 group commands. The store
  // (goals.js) is pure state; every decision the engine adds is about config, tickets and group replies.
  // ---------------------------------------------------------------------------

  /** Operator commands: goal commands (§13.6) come before the notify commands, and intake sees neither. */
  async handleOperatorCommand(input, config, client, { dryRun = false } = {}) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return true
    if (dryRun && this.reviewSettingsOf(config).enabled && parseReviewCommand(input?.text)) return true
    try {
      if (await this.handlePlanReplyCommand(input, config, client, { dryRun })) return true
    } catch (error) {
      this.log(`plan reply command failed: ${this.errorText(error)}`)
      return true
    }
    try {
      if (await this.handleGoalCommand(input, config, client, { dryRun })) return true
    } catch (error) {
      // A malformed command must not fail the whole poll: it is logged, and the message still never reaches intake.
      this.log(`goal command failed: ${this.errorText(error)}`)
      return true
    }
    if (!isCurrent()) return true
    return this.handleNotifyCommand(input, config, client, { dryRun })
  }

  goalContext() {
    const config = this.readConfig().config
    const bots = botOfTicketsOf(this)
    const tickets = Object.values(this.state.tickets ?? {}).map(ticket => {
      const bot = resolvedBotOf(ticket, bots)
      return bot && !ticket.bot && !ticket.botId ? { ...ticket, bot } : ticket
    })
    // `runs` carries the worker-reported `usage`, which is the only token measurement the panel actually has.
    // The projections/goals tick only read run facts: use the uncloned view so polling 89 goals does not copy the
    // whole 16MB+ operations ledger per refresh.
    return { config, tickets, deployments: this.goalDeployments(), runs: allRunsOf(this, { raw: true }), now: Date.now(),
      collaborations: this.goalCollaborations() }
  }

  allRuns() { return allRunsOf(this) }

  botOfTickets() { return botOfTicketsOf(this) }

  resolvedBot(ticket, bots = botOfTicketsOf(this)) { return resolvedBotOf(ticket, bots) }

  /**
   * Terminal evidence for goal ticks: what each linked Ticket's acceptance mode can settle (docs/quickstart.md).
   * A `merged` repository settles on the merge; a `deployed` one only on a successful deploy job for the MR merge commit.
   */
  goalDeployments() {
    return Object.values(this.state.tickets ?? {})
      .filter(ticket => ticket && (ticket.links?.deployment || ticket.links?.acceptance))
      .map(ticket => ({ ticket: ticket.id, state: String(ticket.status ?? ''),
        accepted: ticket.links?.acceptance?.ok === true,
        deployStatus: String(ticket.links?.deployment?.status ?? ticket.links?.deployment?.state ?? ''),
        matchesHead: ticket.links?.deployment?.matchesHead === true,
        href: String(ticket.links?.deployment?.webUrl ?? ticket.links?.mergeRequest?.webUrl ?? '') }))
  }

  goalView(goal, ctx = this.goalContext()) {
    if (!this.goals.loaded) return { id: goal?.id ?? '', projection: null }
    const workflow = this.workflowViewOf(goal, ctx.config)
    const checklist = goal.sourceTask && acceptanceChecklist(goal, this.goals.list(),
      other => other.id === goal.id ? workflow : this.workflowViewOf(other, ctx.config))
    return { id: goal.id, projection: this.goals.project(goal, ctx), workflow, ...(checklist ? { checklist } : {}) }
  }

  /**
   * 目标级验证投影（M1/M12）：显式启用的新目标给台账摘要；旧目标如实标 `legacy`，不补造逐 AC 记录（AC-026）。
   * `pending` 表示台账还没被本轮 tick 读过，界面应显示「读取中」而不是「没有记录」。
   */
  workflowViewOf(goal, config) {
    const repo = configRepos(config ?? {}).find(item => item.id === goal?.repo)
    const enabled = Boolean(repo?.workflow?.enabled)
    if (goal?.workflowRef) {
      const summary = this.goals.workflowView(goal)
      return summary ? { enabled: true, legacy: false, pending: false, ...summary }
        : { enabled: true, legacy: false, pending: true, template: goal.workflowRef }
    }
    return { enabled, legacy: true }
  }

  /**
   * M12 服务端 actor：面板请求以「本机操作者」身份落账。body 里的 actor 永远不被采信——伪造的实名人名不会进记录。
   */
  goalActor() {
    return { kind: 'local-operator', id: 'local-operator', source: 'panel' }
  }

  /** 认证 peer → 引擎 actor；无 peer 的内部/本地调用仍归 local-operator。 */
  _actorForPeer(peer) {
    if (peer && typeof peer === 'object' && typeof peer.id === 'string' && peer.id.trim()) {
      return { kind: 'peer', id: peer.id.trim(), source: 'peer', ...(typeof peer.name === 'string' && peer.name.trim() ? { name: peer.name.trim() } : {}) }
    }
    return this.goalActor()
  }

  /** 实例/运行必须绑定到当前认证 actor：不接受仅凭已有实例 id 自选发送者。 */
  _assertInstanceActorBinding(instance, actor, field = 'fromInstanceId') {
    if (!instance) return
    const bound = instance.createdBy && typeof instance.createdBy === 'object'
      ? { kind: String(instance.createdBy.kind ?? 'local-operator'), id: String(instance.createdBy.id ?? 'local-operator') }
      : { kind: 'local-operator', id: 'local-operator' }
    const actual = { kind: String(actor?.kind ?? ''), id: String(actor?.id ?? '') }
    if (bound.kind !== actual.kind || bound.id !== actual.id) {
      throw bridgeError(403, `实例 ${instance.id} 绑定到 ${bound.kind}:${bound.id}，与当前 actor ${actual.kind}:${actual.id} 不符`,
        { code: 'bridge.refused.forged-origin', values: { field: 'actor', expected: `${bound.kind}:${bound.id}`, actual: `${actual.kind}:${actual.id}` } })
    }
  }

  /**
   * Bind the goal's delivery chain to its current, independently verified integration candidate.
   * Re-checks the integration ledger, child validity and git objects, then retargets the held implement Ticket,
   * its Run and its worktree at the exact integration commit so publishHeld delivers the integration result rather
   * than any single child candidate. Previous candidate references are kept as audit history.
   * @param {string|any} goalOrId
   * @param {{candidateId?: string, ticketId?: string, actor?: any}} [payload]
   */
  async bindIntegrationDelivery(goalOrId, payload = {}) {
    const goal = typeof goalOrId === 'string' ? this.goals?.get?.(goalOrId) : goalOrId
    if (!goal?.id) throw goalError(404, `未知目标：${goalOrId ?? ''}`, { code: 'engine.goal-unknown', values: { goal: String(goalOrId ?? '') } })
    if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
      { code: 'engine.goal-not-workflow' })
    if (!this.goals || typeof this.goals.workflowFor !== 'function') {
      throw goalError(409, '目标工作流存储不可用，无法绑定整合候选', { code: 'engine.integration-store-missing' })
    }
    const store = await this.goals.workflowFor(goal)
    const ledger = store.ensureLoaded()
    const integration = ledger?.integrations && typeof ledger.integrations === 'object' ? ledger.integrations : null
    if (!integration) throw goalError(409, '目标还没有整合候选：先生成整合候选', { code: 'engine.integration-missing' })
    const currentId = String(integration.currentId ?? '')
    const items = Array.isArray(integration.items) ? integration.items : []
    const requestedId = String(payload?.candidateId ?? currentId)
    const item = items.find(entry => String(entry?.id ?? '') === requestedId)
    if (!item || item.supersededBy || String(item.id) !== currentId) {
      throw goalError(409, '整合候选不是当前有效候选（可能已被替代或属于历史）', { code: 'engine.integration-superseded',
        values: { candidateId: requestedId, currentId } })
    }
    const contractBaseline = ledger?.contract?.confirmedAt
      ? String(ledger.contract.target ?? '').trim().toLowerCase() : ''
    const itemBaseline = String(item.baseline ?? item.baseSha ?? '').trim().toLowerCase()
    const driftedChild = (Array.isArray(item.children) ? item.children : [])
      .find(child => String(child?.baseSha ?? '').trim().toLowerCase() !== contractBaseline)
    if (!contractBaseline || item.stale || itemBaseline !== contractBaseline || driftedChild) {
      throw goalError(409, '整合候选或子候选的基线与当前已批准基线不一致，不能绑定交付', {
        code: 'engine.delivery-integration-drift',
        values: {
          candidateId: String(item.id),
          reasons: item.stale ? String(item.staleReason ?? 'stale')
            : !contractBaseline ? 'baseline-unapproved'
              : itemBaseline !== contractBaseline ? 'baseline-mismatch'
                : `child-baseline-mismatch:${String(driftedChild?.id ?? '')}`,
        },
      })
    }
    if (item.status !== 'passed') {
      throw goalError(409, '整合候选还没有通过自身独立复验，不能绑定交付', { code: 'engine.integration-unverified',
        values: { candidateId: String(item.id), status: String(item.status ?? '') } })
    }
    const candidate = {
      schemaVersion: item.schemaVersion, kind: 'integration', id: item.id,
      baseline: item.baseline, baseSha: item.baseline ?? item.baseSha,
      children: item.children, commit: item.commit, tree: item.tree, digest: item.digest,
      files: item.files ?? [], newFiles: item.newFiles ?? [], at: item.at,
    }
    const hold = await this.goals.integrationDeliveryHold(goal, { candidate })
    if (hold) {
      throw goalError(409, hold.reason, {
        code: hold.reasonI18n?.code ?? 'engine.integration-delivery-hold',
        values: hold.reasonI18n?.values ?? {},
      })
    }
    const tickets = this.state?.tickets ?? {}
    let ticket = payload.ticketId ? tickets[String(payload.ticketId)]
      : Object.values(tickets).find(entry => entry && entry.goalId === goal.id && entry.status === 'workflow-held'
        && (entry.workflow?.taskRole === 'implement' || entry.workflow?.deliverable === 'change'))
    if (!ticket) {
      throw goalError(404, '没有可绑定的待交付实施工单', { code: 'engine.integration-no-held-ticket', values: { goal: String(goal.id) } })
    }
    if (ticket.goalId && ticket.goalId !== goal.id) {
      throw goalError(409, `工单 ${ticket.id} 不属于目标 ${goal.id}`, { code: 'engine.integration-ticket-goal-mismatch',
        values: { ticket: String(ticket.id), goal: String(goal.id) } })
    }
    const runId = ticket.workflowHold?.runId
    const run = (this.state?.runs ?? []).find(entry => entry?.id === runId)
    if (!run) {
      throw goalError(409, `待交付工单 ${ticket.id} 缺少运行记录`, { code: 'engine.integration-run-missing',
        values: { ticket: String(ticket.id) } })
    }
    const worktreePath = ticket.links?.worktree ?? run.worktree
    if (!worktreePath || !existsSync(worktreePath)) {
      throw goalError(409, `待交付工单 ${ticket.id} 的工作树不存在`, { code: 'engine.integration-worktree-missing',
        values: { ticket: String(ticket.id) } })
    }
    // The delivery worktree must hold exactly the integration commit/tree, not the child candidate it was held on.
    await git(['reset', '--hard', String(candidate.commit)], worktreePath)
    await git(['clean', '-fd'], worktreePath)
    const headTree = String(await git(['rev-parse', 'HEAD^{tree}'], worktreePath)).trim()
    if (headTree !== String(candidate.tree)) {
      throw goalError(409, '整合候选工作树与候选树不一致：请重新复验', { code: 'engine.integration-worktree-drift',
        values: { expected: String(candidate.tree), actual: headTree } })
    }
    const at = new Date().toISOString()
    const holdCandidate = {
      kind: 'integration', id: candidate.id, commit: candidate.commit, tree: candidate.tree,
      digest: candidate.digest, baseSha: candidate.baseSha, baseline: candidate.baseline, children: candidate.children,
    }
    let replayed = false
    const apply = doc => {
      const liveTicket = doc.tickets?.[ticket.id]
      const liveRun = (doc.runs ?? []).find(entry => entry?.id === runId)
      if (!liveTicket || !liveRun) {
        throw goalError(409, '待交付工单在绑定过程中发生变化', { code: 'engine.integration-bind-race',
          values: { ticket: String(ticket.id) } })
      }
      const previous = liveTicket.workflowHold?.candidate
      const alreadyBound = previous?.kind === 'integration' && String(previous.id) === String(candidate.id)
        && String(previous.commit) === String(candidate.commit) && String(previous.digest) === String(candidate.digest)
        && liveRun.candidate?.kind === 'integration' && String(liveRun.candidate.id) === String(candidate.id)
      if (alreadyBound && liveTicket.status === 'workflow-held') {
        replayed = true
        return true
      }
      if (liveTicket.status !== 'workflow-held') {
        throw goalError(409, `工单 ${liveTicket.id} 当前状态 ${liveTicket.status || '—'} 不能绑定整合候选`,
          { code: 'engine.integration-ticket-not-held',
            values: { ticket: String(liveTicket.id), status: String(liveTicket.status ?? '—') } })
      }
      if (previous && String(previous.id ?? '') !== String(candidate.id)) {
        liveTicket.integrationBindings = [...(Array.isArray(liveTicket.integrationBindings)
          ? liveTicket.integrationBindings : []), {
          at, candidateId: candidate.id, candidateKind: 'integration',
          previousCandidateId: previous.id ?? null, previousCandidateKind: previous.kind ?? null,
          previousCommit: previous.commit ?? null, previousDigest: previous.digest ?? null, runId: String(runId),
          actor: payload?.actor ?? null,
        }].slice(-20)
        liveRun.previousCandidates = [...(Array.isArray(liveRun.previousCandidates)
          ? liveRun.previousCandidates : []), previous].slice(-20)
      }
      liveTicket.workflowHold = { ...(liveTicket.workflowHold ?? {}), runId, candidate: holdCandidate }
      liveTicket.updatedAt = at
      liveRun.candidate = candidate
      liveRun.baseSha = candidate.baseSha
      liveRun.updatedAt = at
      return true
    }
    if (typeof this.state?.atomic === 'function') await this.state.atomic(apply)
    else apply(this.state)
    // The atomic write above targets the thin state index. Mirror the bound candidate into the full operation ledger,
    // otherwise the next canonical persist (publishHeldInner/createRunRecorder) would drop the integration binding.
    const canonical = this.operations?.loaded === true ? this.operations.get(runId) : undefined
    const indexedRun = (this.state?.runs ?? []).find(entry => entry?.id === runId)
    if (canonical && indexedRun) {
      const before = JSON.stringify([canonical.candidate, canonical.baseSha, canonical.updatedAt,
        canonical.previousCandidates])
      canonical.candidate = indexedRun.candidate
      canonical.baseSha = indexedRun.baseSha
      canonical.updatedAt = indexedRun.updatedAt
      if (Array.isArray(indexedRun.previousCandidates)) canonical.previousCandidates = indexedRun.previousCandidates
      const after = JSON.stringify([canonical.candidate, canonical.baseSha, canonical.updatedAt,
        canonical.previousCandidates])
      if (after !== before) await this.operations.save(canonical)
    }
    const boundTicket = this.state?.tickets?.[ticket.id] ?? ticket
    return { ok: true, replayed, candidate: holdCandidate, ticket: boundTicket,
      run: (this.state?.runs ?? []).find(entry => entry?.id === runId) }
  }

  /**
   * M04/AC-SDLC-009：交付许可核对。工作流目标只有在「被测版本已确认」且「验证结论已收口（全通过或带例外验收）」
   * 时才能交付；其它状态一律挡住，而不是让执行器照常提交/推送。
   * @param {string} ticketId
   * @returns {Promise<{reason: string, reasonI18n?: any}|null>} null 表示可以交付
   */
  async deliveryHold(ticketId, delivery = {}) {
    const ticket = this.state?.tickets?.[ticketId]
    const goal = ticket?.goalId ? this.goals?.get?.(ticket.goalId) : null
    if (!goal?.workflowRef) return null
    const view = await this.goals.refreshWorkflow(goal)
    // R06：已启用工作流的目标却没有投影/契约（损坏、阻塞、版本未知），说明状态不可判定——不可判定就是不放行。
    // 只有明确是 legacy 的目标才沿用旧路径（上面已经在 workflowRef 处分流）。
    if (!view) {
      return { reason: `目标 ${goal.id} 的验证台账不可读（可能损坏或版本未知）：先修复台账并恢复，再交付`,
        reasonI18n: { code: 'engine.delivery-ledger-unreadable', values: { goal: String(goal.id) } } }
    }
    if (view.blocked) {
      return { reason: `目标 ${goal.id} 的验证台账处于阻塞状态：先人工恢复台账，再交付`,
        reasonI18n: { code: 'engine.delivery-ledger-blocked', values: { goal: String(goal.id) } } }
    }
    if (!String(view.contract?.target ?? '').trim() || !view.contract?.confirmedAt) {
      return { reason: `目标 ${goal.id} 还没有确认被测版本：先在驾驶舱确认候选版本，再交付`,
        reasonI18n: { code: 'engine.delivery-target-unconfirmed', values: { goal: String(goal.id) } } }
    }
    // R07：许可绑定精确候选。交付一个没被验证过的版本，即使目标整体上「通过」，也不能放行。
    const candidate = delivery?.candidate
    const integrationCandidate = candidate?.kind === 'integration'
      || Boolean(candidate && (view.integration?.items ?? []).some(item => String(item?.id ?? '') === String(candidate?.id ?? '')))
    // Integration goals: only the current, independently passed integration candidate may be delivered.
    if (typeof this.goals?.integrationDeliveryHold === 'function') {
      const integrationHold = await this.goals.integrationDeliveryHold(goal, delivery)
      if (integrationHold) return integrationHold
    }
    if (candidate && !integrationCandidate) {
      const verified = String(view.contract.target).trim()
      const bound = [candidate.commit, candidate.id, candidate.tree].some(value => String(value ?? '').trim() === verified)
      if (!bound) {
        return { reason: `目标 ${goal.id} 验证的是 ${verified}，本次交付的候选是 ${candidate.commit ?? candidate.id ?? '未知'}：先确认并验证这个候选，再交付`,
          reasonI18n: { code: 'engine.delivery-candidate-mismatch', values: {
            goal: String(goal.id), verified,
            candidate: String(candidate.commit ?? candidate.id ?? '—') } } }
      }
    }
    // A current integration candidate that passed its own independent full-scope verification satisfies delivery;
    // its evidence is not keyed to the single-candidate contract target/outcome.
    const integrationCurrent = view.integration?.current ?? null
    if (candidate?.kind === 'integration' && integrationCurrent
      && String(integrationCurrent.id) === String(candidate.id) && integrationCurrent.status === 'passed') {
      return null
    }
    if (view.outcome === 'passed' || view.outcome === 'accepted-with-exceptions') return null
    return { reason: `目标 ${goal.id} 的验证还没有收口（${view.outcome}：通过 ${view.counts?.passed ?? 0}、失败 ${view.counts?.failed ?? 0}、待验 ${view.counts?.pending ?? 0}）：先补齐验证或接受例外，再交付`,
      reasonI18n: { code: 'engine.delivery-unsettled', values: {
        goal: String(goal.id), outcome: String(view.outcome ?? '—'),
        passed: view.counts?.passed ?? 0, failed: view.counts?.failed ?? 0, pending: view.counts?.pending ?? 0 } } }
  }

  /** `GET engine/goal/:id/validations`：投影背后的台账记录（M12）。旧目标返回 `legacy: true` 与空记录。
   * @param {string} id @param {{requestId?: string}} [options] */
  async workflowValidations(id, { requestId } = {}) {
    const goal = this.goals.get(String(id ?? ''))
    if (!goal) throw goalError(404, `未知目标：${id}`, { code: 'engine.goal-unknown', values: { goal: String(id) } })
    if (!goal.workflowRef) {
      return { id: goal.id, legacy: true, records: [], workflow: this.workflowViewOf(goal, this.readConfig().config) }
    }
    const snapshot = await this.goals.workflowValidationSnapshot(goal, { requestId })
    return {
      id: goal.id,
      legacy: false,
      ...snapshot,
    }
  }

  /**
   * `GET engine/goals`: every open goal's projection plus the convergence queue (non-terminal tickets, newest first,
   * at most 50). A queued item may belong to no goal (`goal: null`) — the cockpit shows those as unclaimed work.
   */
  goalsView() {
    if (!this.goals.loaded) return { goals: [], queue: [] }
    const ctx = this.goalContext()
    const terminal = new Set(['deployed', 'merged', 'closed', 'dismissed', 'superseded', 'stopped'])
    // A cancelled goal takes its identity out of the store, but the Tickets it already queued stay. Naming a goal that
    // no longer exists would give the queue row a chip that navigates into an empty cockpit; say nothing instead.
    const goals = this.goals.list()
    const known = new Set(goals.map(goal => goal.id))
    const ended = endedGoalIds(goals)
    // §13.4「按成员」: a Ticket never names its Bot (`ticket.bot` is unwritten), so the queue row resolves the Bot from
    // the Ticket's latest run — otherwise every card fell into one「未指派」lane.
    const botOfRun = botOfTicketsOf(this)
    const queue = Object.values(this.state.tickets ?? {})
      .filter(ticket => ticket && !terminal.has(ticket.status)
        && !historicalTicket(ticket, ended))
      .sort((left, right) => String(right.createdAt ?? right.updatedAt ?? '').localeCompare(String(left.createdAt ?? left.updatedAt ?? '')))
      .slice(0, 50)
      .map(ticket => ({ ticket: ticket.id, goal: ticket.goalId && known.has(ticket.goalId) ? ticket.goalId : null,
        repo: ticket.repoId ?? null,
        ...(ticket.workflow?.execution ? {instanceId:ticket.workflow.assignedInstanceId, roleId:ticket.workflow.roleId,
          backend:ticket.workflow.execution.backend} : ticket.collaboration?.localTeam ?
          {instanceId:ticket.collaboration.instanceId,roleId:ticket.collaboration.roleId} : {}),
        state: ticket.status ?? '', bot: resolvedBotOf(ticket, botOfRun), title: String(ticket.title ?? ''),
        // The cockpit reads the queue to age each card; without this a queued Ticket shows a title and no "how long".
        updatedAt: ticket.updatedAt ?? ticket.createdAt ?? null }))
    return { goals: goals.map(goal => this.goalView(goal, ctx)), queue,
      ...(this.goals.state.recovery ? { recovery: { ...this.goals.state.recovery } } : {}) }
  }

  /** HTTP polls refresh ledger originals without acquiring their writer ownership. */
  async readGoalsView({ cached = false } = {}) {
    // `cached` is the polling path: actions and ticks refresh workflowCache, so a page poll need not re-read every
    // ledger from disk. Missing entries are still loaded; the default keeps the authoritative refresh for callers/tests.
    if (this.goals.loaded) await Promise.all(this.goals.list().filter(goal => goal.workflowRef && (!cached || !this.goals.workflowSnapshots.has(goal.id)))
      .map(goal => this.goals.workflowValidationSnapshot(goal)))
    return this.goalsView()
  }

  /** `POST engine/goals/draft`: persisted as a pending draft, no id allocated, nothing opened. */
  /**
   * 自主推进启动预检：把「能不能从建目标一路跑到合入验收」所需的配置与凭据一次说清。
   * 返回值是只读材料（checks/blockers/warnings），供确认卡与开启动作共用；真正的阻断在 openGoal / goal.autonomy 里执行。
   */
  /** @param {{repoId?: string, scope?: any[], probe?: any, autonomy?: boolean, delivery?: boolean, goalLocal?: boolean, intent?: any}} [input] */
  async autonomyPreflight({ repoId, scope, probe: providedProbe, intent = {}, autonomy = false, delivery = false, goalLocal = false } = {}) {
    const loaded = this.readConfig() ?? {}
    const config = loaded.config ?? {}
    const repo = configRepos(config).find(item => item.id === repoId)
    const checks = []
    const add = (id, state, text) => checks.push({ id, state, text })
    if (!repo) {
      add('repo', 'block', `仓库 ${repoId ?? '（未选择）'} 不在 live.json 配置里`)
      return { repoId: repoId ?? '', checks, blockers: ['repo'], warnings: [], ready: false, method: null }
    }
    if (repo.enabled === false) add('repo', 'block', `仓库 ${repo.name ?? repo.id} 已停用`)
    else add('repo', 'ok', `仓库 ${repo.name ?? repo.id}`)
    const workflow = repo.workflow ?? {}
    const template = goalLocal ? workflowTemplateForGoal(repo, { goalLocal: true }) : String(workflow.template ?? 'validation-only')
    if (workflow.enabled !== true) add('workflow', 'block', '仓库未启用目标级工作流，无法无人值守推进节点')
    else if (!['change', 'converge', 'investigate-change'].includes(template)) {
      add('workflow', 'block', `工作流模板 ${template} 仍需要人工确认目标版本，不能无人值守跑完整闭环`)
    } else add('workflow', 'ok', `工作流模板 ${template}`)
    let probe = providedProbe
    if (!probe) {
      try { probe = await probeSpecRepo(repo) } catch (error) { probe = { error: { message: String(error?.message ?? error) } } }
    }
    const scoped = probe && !probe.error ? scopeAcs(probe, Array.isArray(scope) ? scope : []) : []
    if (intent.acceptanceOnly) {
      const reasons = acceptanceChecks(repo, intent, scoped)
      if (delivery || template !== 'change' || reasons.length) add('acceptance-only', 'block', reasons.join('；') || '请使用收敛型 change 工作流')
    }
    const localAcs = !delivery && Boolean(intent.uatPermissions) && template === 'change'
      ? scoped.filter(ac => intent.acceptanceOnly || ac.evidence === 'UAT').map(ac => ac.id) : []
    if (localAcs.length) {
      const check = uatPreflight({ repo, permissions: intent.uatPermissions, environment: intent.env ?? 'uat', acIds: localAcs })
      if (check.ok) add('uat', 'ok', '本地 UAT 静态预检通过，启动时重新核对。仅执行只读检查。')
      else add('uat', 'block', check.blockers.join('；'))
      if (check.warnings.length) add('uat-env', 'warn', check.warnings.join('；'))
      const rounds = Math.min(intent.maxRounds ?? 20, workflow.plan?.maxRounds ?? 20, 20)
      const tickets = Math.min(intent.maxTickets ?? 30, workflow.plan?.maxTickets ?? 30, 30)
      const limited = rounds < intent.maxRounds || tickets < intent.maxTickets
      add('uat-budget', limited ? 'warn' : 'ok', `仓库与目标共同限制为 ${rounds} 轮、共 ${tickets} 张工单。返工开新轮，重测消耗新工单。`)
      if (!intent.acceptanceOnly && !isGithubRepo(repo)) add('uat-merge', 'warn', 'MR 检查通过后需授权合并，继续核验目标环境交付。')
      for (const role of intent.acceptanceOnly ? ['local-uat'] : ['implement', 'review-code', 'local-uat']) {
        const stage = role === 'implement' ? 'development' : 'testing'
        const mapped = resolveNodeRole({ kind: 'bot', taskRole: role, lifecycleStage: stage }, { repo, roles: this.roles.rolesView().roles })
        if (mapped.blocked || !mapped.roleId) add(`uat-role-${role}`, 'block', `${role} 岗位映射不可用`)
        else add(`uat-role-${role}`, 'ok', `${role} → ${mapped.roleId}（${workflow.coordination?.enabled ? '协同岗位' : '节点岗位'}）`)
      }
    }
    if (delivery) add('spec', 'ok', goalLocal
      ? '交付型：协调 Agent 将分析需求并生成目标专属验收条件，不按现有 AC 表验收'
      : '交付型：不按 AC 表验收，按合并与部署交付')
    else if (probe?.error) add('spec', 'block', `规格解析失败：${probe.error.message ?? '未知错误'}`)
    else if (!probe || !(Number(probe.acCount) > 0)) {
      add('spec', 'warn', '仓库还没有可解析的 AC 表：目标会先走自举起草，规格合入后再接工作流')
    } else if (Array.isArray(scope) && scope.length && !scoped.length) {
      add('spec', 'block', `范围 ${scope.map(entry => entry?.uc ?? entry).join('、')} 在规格里没有对应 AC`)
    } else {
      const manual = scoped.filter(ac => String(ac?.evidence ?? '') === '人工').length
      const wholeTable = !(Array.isArray(scope) && scope.length)
      add('spec', manual > 0 || wholeTable ? 'warn' : 'ok',
        wholeTable
          ? `规格可解析：范围为空将按整张表 ${probe.acCount} 条 AC 验收，建议填写 UC/AC${manual > 0 ? `；其中 ${manual} 条人工 AC 会停下等你确认` : ''}`
          : `规格可解析：${scoped.length} 条 AC${manual > 0 ? `，其中 ${manual} 条人工 AC 将在验证阶段停下等你确认` : ''}`)
    }
    const executor = config.executor ?? {}
    if (executor.enabled !== true) add('executor', 'block', '执行器未启用（executor.enabled）')
    else if (executor.autoRun !== true) add('executor', 'block', '自动执行未开启（executor.autoRun）')
    else if (intent.acceptanceOnly) add('executor', 'ok', '仅验收 dev，无推送、合并或部署')
    else if (executor.allowPush !== true) add('executor', 'block', '允许推送未开启（executor.allowPush）')
    else if (String(repo.acceptance ?? 'deployed') === 'merged' && executor.allowMerge !== true) {
      add('executor', 'block', '仓库按合入验收，但自动合并未开启（executor.allowMerge）')
    } else add('executor', 'ok', !isGithubRepo(repo) && ['change', 'investigate-change'].includes(template)
      ? '自动执行并推送到 MR，检查通过后等待授权合并' : '执行器自动执行/推送已开启')
    if (executor.autoRetry !== true) add('retry', 'warn', '自动重试未开启（executor.autoRetry）：worker 瞬时失败会停下等人')
    else add('retry', 'ok', 'worker 瞬时失败会自动重试')
    const repoBots = Array.isArray(repo.bots) ? repo.bots.filter(Boolean) : (repo.bot ? [repo.bot] : [])
    if (workflow.execution) {
      try {
      const result=await this.inspectExecution(repoId,template,localAcs.length>0 && template==='change')
      for (const i of result.items.filter(item => !intent.acceptanceOnly || item.node === 'local-uat')) add('instance-'+i.node,i.blocked?'block':'ok',i.node+' · '+(i.blocked||i.role+' / '+i.backend))
      } catch { add('execution','block','请核对项目资料、凭据引用与岗位配置') }
    } else if (!repoBots.length) add('bots', 'block', '仓库没有可用 Bot：请先配置 repo.bots')
    else {
      const reviewBot = workflow.nodeBots?.['review-code']
      if (reviewBot && !repoBots.includes(reviewBot)) {
        add('bots', 'block', `复核节点指定的 Bot ${reviewBot} 不在仓库 Bot 列表（${repoBots.join(' / ')}）`)
      } else if (!workflow.nodeBots?.['review-code'] && !workflow.stageBots?.['testing']) {
        add('bots', 'warn', `未固定复核 Bot，将在仓库 Bot 中自动选择（${repoBots.join(' / ')}）`)
      } else add('bots', 'ok', `工作流 Bot 已配置（${repoBots.join(' / ')}）`)
    }
    if (!workflow.execution && localAcs.length) {
      for (const [layer, mapping] of [['node', workflow.nodeBots], ['stage', workflow.stageBots]]) {
        for (const [key, bot] of Object.entries(mapping ?? {})) {
          if (bot && !repoBots.includes(bot)) add(`uat-bot-${layer}-${key}`, 'block', `${key} 指定的 Bot ${bot} 不在仓库 Bot 列表`)
        }
      }
    }
    const gates = Array.isArray(repo.gates) ? repo.gates : []
    if (intent.acceptanceOnly) add('gates', 'ok', '按逐条 AC 实测结果验收')
    else if (!gates.length) add('gates', 'block', '仓库没有配置工程闸门（repo.gates）')
    else add('gates', 'ok', `工程闸门 ${gates.length} 项`)
    const gitlab = repo.gitlab ?? {}
    const needsToken = /github\.com/i.test(String(gitlab.baseUrl ?? '')) || gitlab.createMr === 'api'
    const token = repoToken(loaded, repo) || process.env.GITHUB_TOKEN || process.env.GITLAB_TOKEN
    if (intent.acceptanceOnly) add('auth', 'ok', '确认时读取 配置的候选分支')
    else if (needsToken && !token) add('auth', 'block', '没有可用的仓库令牌，无法核对远端交付')
    else add('auth', 'ok', '推送/合并凭据已配置')
    // Method preflight (§5.4/§7.1): enforce blocks incomplete spec-v1 goals, shadow only warns, legacy ac-table stays open.
    const method = methodSnapshotOf(repo, probe, effectiveMethodOf(repo))
    const specV1Incomplete = method.specKind === 'spec-v1' && method.probeLevel !== 'complete'
    const methodDetail = methodGapTextOf(probe)
    if (specV1Incomplete && method.mode === 'enforce') {
      add('method-spec', 'block', `方法预检未通过（enforce）：spec-v1 规格不完整${methodDetail ? `：${methodDetail}` : ''}`)
    } else if (specV1Incomplete && method.mode === 'shadow') {
      add('method-spec', 'warn', `方法预检告警（shadow）：spec-v1 规格不完整${methodDetail ? `：${methodDetail}` : ''}`)
    } else if (method.specKind === 'spec-v1') {
      add('method-spec', 'ok', `方法 ${method.profile}：spec-v1 规格完整`)
    } else {
      add('method-spec', 'ok', `方法 ${method.profile}：legacy ac-table（不新增拦截）`)
    }
    if (method.risk === 'H' && !method.allowHighRisk) {
      if (autonomy) add('method-risk', 'block', '高风险规格（H）：自主推进默认需要 allowHighRisk=true')
      else add('method-risk', 'ok', '高风险规格（H）：未开启自主推进，暂不阻断')
    } else if (method.risk === 'H') {
      add('method-risk', 'ok', '高风险规格（H）：已允许自主推进')
    } else {
      add('method-risk', 'ok', `规格风险等级 ${method.risk}`)
    }
    const coordinationConfig = workflow.coordination
    const assistance = workflow.execution?.assistance
    if(!intent.acceptanceOnly && assistance && assistance.mode!=='off') {
      const available=this.roles.rolesView().roles
      const valid=(assistance.mode!=='on-demand'||!coordinationConfig?.enabled||
        ['review','investigation'].every(type=>available.some(r=>assistance.roles.includes(r.id)&&r.workType===type))) &&
        assistance.roles.length && assistance.roles.every(id=>available.some(r=>r.id===id && r.status==='active'
        && ['investigation','review'].includes(r.workType)))
      add('assistance',valid?'ok':'block',valid?'专项岗位可用':'请检查专项调查岗位和白名单')
    }
    if (!intent.acceptanceOnly && coordinationConfig?.enabled === true && (!assistance||assistance.mode==='on-demand')) {
      const effective = effectiveCoordinationPolicy(autonomy ? { enabled: true } : {}, coordinationConfig)
      const policyKeys = ['autoStart', 'autoRun', 'autoDispatch', 'autoAcceptConclusion', 'autoWake']
      const policyOk = policyKeys.every(key => typeof effective[key] === 'boolean') && Array.isArray(effective.autoAdopt)
      add('coordination-policy', policyOk ? 'ok' : 'block',
        policyOk ? `协同策略有效（autoStart=${effective.autoStart}, autoRun=${effective.autoRun}, autoAdopt=${effective.autoAdopt.join('/') || '无'}）`
          : '协同策略映射非法')
      let rolesBlocked = null
      for (const [key, value] of Object.entries(workflow.nodeRoles ?? {})) {
        const mapped = resolveNodeRole({ kind: 'bot', taskRole: key }, { repo, roles: this.roles.rolesView().roles })
        if (mapped.blocked) { rolesBlocked = mapped.reason || `节点角色 ${key} 的岗位不可用`; break }
      }
      if (!rolesBlocked) {
        for (const [key, value] of Object.entries(workflow.stageRoles ?? {})) {
          const mapped = resolveNodeRole({ kind: 'bot', lifecycleStage: key }, { repo, roles: this.roles.rolesView().roles })
          if (mapped.blocked) { rolesBlocked = mapped.reason || `阶段 ${key} 的岗位不可用`; break }
        }
      }
      if (rolesBlocked) add('coordination-roles', 'block', `岗位映射预检未通过：${rolesBlocked}`)
      else add('coordination-roles', 'ok', '岗位映射有效')
      let coordinatorRole = null
      try { coordinatorRole = this.roles.roleDetail('role-builtin-coordinator') } catch { coordinatorRole = null }
      if (!coordinatorRole) add('coordination-coordinator', 'block', '内置协调岗（role-builtin-coordinator）不存在')
      else if (coordinatorRole.workType !== 'coordination') add('coordination-coordinator', 'block', '内置协调岗 workType 不是 coordination')
      else if (coordinatorRole.status !== 'active') add('coordination-coordinator', 'block', `协调岗状态为 ${coordinatorRole.status}，不能自动接入协同`)
      else {
        const versionOk = (coordinatorRole.versions ?? []).some(version => Number(version.version) === Number(coordinatorRole.currentVersion))
        if (!versionOk) add('coordination-coordinator', 'block', `协调岗当前版本 v${coordinatorRole.currentVersion} 无法解析`)
        else add('coordination-coordinator', 'ok', `内置协调岗可用（v${coordinatorRole.currentVersion}）`)
      }
      if (coordinatorRole?.status === 'active') {
        const backend = coordinatorRole.current?.content?.backend ?? 'dsh'
        let available = true
        try {
          const availability = await availabilityOf({ backend, ctx: this.ctx, config: loaded.config, stateDir: this.stateDir })
          const state = availability?.state ?? 'unavailable'
          available = state === 'available'
          if (!available) add('coordination-model', 'warn', `协调者后端 ${backend} 当前不可用（${state}）${availability?.reason ? `：${availability.reason}` : '：将等待后端可用后运行'}`)
        } catch (error) {
          available = false
          add('coordination-model', 'warn', `协调者后端探测失败（${backend}）：${this.errorText(error)}`)
        }
        if (available) add('coordination-model', 'ok', `协调者后端 ${backend} 可用`)
      }
    }
    const blockers = checks.filter(check => check.state === 'block').map(check => check.id)
    const warnings = checks.filter(check => check.state === 'warn').map(check => check.id)
    return { repoId: repo.id, template, checks, blockers, warnings, ready: blockers.length === 0,
      scope: { acCount: delivery ? 0 : scoped.length,
        manualCount: delivery ? 0 : scoped.filter(ac => String(ac?.evidence ?? '') === '人工').length },
      method }
  }

  async goalDraft(input = {}) {
    const config = this.readConfig().config
    const requested = /** @type {any} */ (input)
    let reuse
    if (requested.acceptanceOnly && requested.sourceTask &&
        (requested.remainingOnly === true || !requested.scope?.length)) {
      const repo = configRepos(config).find(r => r.id === requested.repo)
      if (!repo?.repo) throw goalError(400, '缺少目标仓库')
      const base = await acceptanceBase(repo.repo, repo.specs?.path,repo.baseBranch)
      const seed = {repo:repo.id, sourceTask: requested.sourceTask}
      reuse = remainingScope(seed, this.goals.list(), other => this.workflowViewOf(other, config), base.commit)
      const ids = reuse.scope.flatMap(s => s.acIds)
      const grant = requested.uatPermissions
      if (!grant || (grant.acIds?.length && ids.some(id => !grant.acIds.includes(id))))
        throw goalError(400, '剩余范围超出选择的 AC，请核对授权')
      input = {...requested, scope:reuse.scope, remainingTarget:base.commit,
        uatPermissions:{...grant, acIds:ids}}
    }
    /** @type {any} */
    const draft = await this.goals.addDraft(input, config)
    if (draft.expectedBody) {
      const {plan,candidate,service}=await inspectionPlan(configRepos(config).find(r=>r.id===draft.repo),draft)
      await this.goals.updateDraft(draft.key,{planDigest:plan.digest})
      return {...draft,plan,planDigest:plan.digest,workflowTemplate:plan.template,
        doneWhen:[{id:'response',title:'GET '+service.health+' · 200 = '+draft.expectedBody},{id:'release',title:'回收实例与工作树'}],
        acs:[],spec:null,candidate:candidate.commit,preflight:{ready:true,blockers:[],checks:[]}}
    }
    if (reuse) draft.reused = reuse.reused
    const repo = configRepos(config).find(item => item.id === draft.repo)
    let spec = null
    if (repo) { try { spec = await probeSpecRepo(repo) } catch (error) { this.log(`spec probe failed: ${this.errorText(error)}`) } }
    const specBroken = !spec || spec.level === 'none' || Boolean(spec.error)
    let scopeGiven = Array.isArray(draft.scope) && draft.scope.length > 0
    // 目标没写范围时不再让人先翻一遍规格：在仓库已有的 UC 标题里做一次确定性词法匹配。
    // 匹配到就把 UC 范围写回草稿（「开」沿用同一范围）；匹配不到说明现有规格大概率不覆盖这件事，
    // 按交付型处理（不冻结整张 AC 表云验收），而不是报错或让人手工查 UC。
    if (!scopeGiven && !specBroken && draft.mode === 'loop' && Array.isArray(spec?.acs) && spec.acs.length > 0) {
      const matched = matchGoalToSpec(draft.objective, spec.uses)
      if (matched.hits.length) {
        draft.scope = matched.hits.map(hit => ({ uc: hit.uc, acIds: [] }))
        draft.scopeMatch = { auto: true, hit: 'spec', hits: matched.hits }
      } else {
        draft.mode = 'delivery'
        draft.scopeMatch = { auto: true, hit: 'delivery', hits: [], queryTerms: matched.queryTerms }
      }
      await this.goals.updateDraft(draft.key, { scope: draft.scope, mode: draft.mode, scopeMatch: draft.scopeMatch })
      scopeGiven = draft.scope.length > 0
    }
    const modeForCard = specBroken ? 'delivery' : (draft.mode === 'delivery' ? 'delivery' : 'loop')
    // Explicit delivery without a scope is the new-capability path: the repository has an AC table, but none of those
    // UCs describe this objective. It must not freeze the whole table into a contract (see goals.open likewise).
    // The same path is reached when no existing UC matched the objective.
    const deliveryNoScope = modeForCard === 'delivery' && draft.mode === 'delivery' && !scopeGiven && !specBroken
    const goalLocal = Boolean(repo?.workflow?.enabled) && modeForCard === 'delivery' && draft.mode === 'delivery'
      && !scopeGiven && !specBroken && Number(spec?.acCount ?? 0) > 0
    const hideRepoTable = deliveryNoScope || goalLocal
    const conflicts = this.goals.list()
      .filter(goal => goal.repo === draft.repo && goal.state === 'active' && goal.mode === 'loop' && !goal.stopped)
      .map(goal => ({ id: goal.id, objective: goal.objective }))
    // §13.6: the confirm card lists what the group is about to confirm — the AC ids and titles, not just a count.
    // Twelve is the prototype's table size; the card says how many more there are rather than scrolling forever.
    // §5.2/§13.6: the card lists the whole table as material, but must say which rows the draft's scope actually
    // freezes — otherwise「范围 3 条 AC」above an eight-row table read as if all eight were in scope.
    const scopedIds = new Set(hideRepoTable ? [] : scopeAcs(spec, draft.scope).map(ac => String(ac?.id ?? '')))
    const allAcs = hideRepoTable ? [] : (Array.isArray(spec?.acs) ? spec.acs : [])
    const scenarios = allAcs.map(ac => {
      const id = String(ac?.id ?? '')
      const kind = scenarioKindOf(id)
      const row = { id, title: String(ac?.title ?? '') }
      if (kind) row.kind = kind
      const evidence = String(ac?.evidence ?? ac?.type ?? '')
      if (evidence) row.evidence = evidence
      return row
    }).filter(row => row.id)
    const acs = allAcs
      .map(ac => {
        const id = String(ac?.id ?? '')
        const kind = scenarioKindOf(id)
        return { id, title: String(ac?.title ?? ''), type: String(ac?.evidence ?? ''),
          ...(kind ? { kind } : {}), inScope: scopedIds.has(id) }
      })
      .filter(ac => ac.id)
      .slice(0, 12)
    // §5.2: warn before opening, not after — a UC name the spec does not carry would otherwise open into 0/0.
    const uses = hideRepoTable ? [] : (Array.isArray(spec?.uses) ? spec.uses : [])
    const scopeGaps = (Array.isArray(draft.scope) ? draft.scope : []).flatMap(entry => {
      const uc = typeof entry?.uc === 'string' ? entry.uc.trim() : ''
      if (!uc || (Array.isArray(entry?.acIds) && entry.acIds.length)) return []
      if (uses.some(item => String(item?.uc ?? '').toLowerCase() === uc.toLowerCase())) return []
      return [`范围里的 ${uc} 在规格里找不到`]
    })
    const specOut = spec ? { ...spec, gaps: hideRepoTable ? [] : [...(Array.isArray(spec.gaps) ? spec.gaps : []), ...scopeGaps],
      ...(hideRepoTable ? { acs: [], uses: [], scenarios: [] } : {}) } : spec
    // §5.3 asks a person to judge whether the drafted ACs are enough. Counting the whole table here (the `acs` above is
    // capped at the twelve the card shows) is what lets the card say how many a human must confirm vs. how many a
    // machine can settle. No verdict is invented: this is material to judge, not a pass/fail.
    const typeCount = {}
    for (const ac of allAcs) {
      const type = String(ac?.evidence ?? '').trim() || '未标类型'
      typeCount[type] = (typeCount[type] ?? 0) + 1
    }
    const scopedUcs = (Array.isArray(draft.scope) ? draft.scope : [])
      .map(entry => (typeof entry?.uc === 'string' ? entry.uc.trim() : ''))
      .filter(Boolean)
    const coveredUcs = uses.map(item => String(item?.uc ?? '')).filter(Boolean)
    const scopedManualCount = (hideRepoTable ? [] : scopeAcs(spec, draft.scope))
      .filter(ac => String(ac?.evidence ?? '').trim() === '人工').length
    const report = {
      acCount: allAcs.length,
      byType: typeCount,
      manualCount: typeCount['人工'] ?? 0,
      scopedManualCount,
      ucs: uses.map(item => ({ uc: String(item?.uc ?? ''), title: String(item?.title ?? ''),
        acCount: Array.isArray(item?.acIds) ? item.acIds.length : 0 })),
      scopeUcs: scopedUcs,
      missingUcs: scopedUcs.filter(uc => !coveredUcs.some(covered => covered.toLowerCase() === uc.toLowerCase())),
    }
    // §13.6 必含「完成条件」: the draft record itself does not compute them (they are frozen at open time), so the card
    // would show caps and no definition of done. Derive the same list `open()` will freeze, for the same mode and table.
    // §13.6「会自动触发的合并/部署有哪项列哪项」: the group should know before opening whether the executor merges on green
    // and which acceptance the repository uses, instead of learning it from the box after the fact.
    const acceptance = String(repo?.acceptance ?? 'deployed')
    // The card's condition labels follow the same acceptance mapping as the goal sheet (§5.1): a merged repo never
    // deploys, so「UAT 部署成功」on the confirmation card contradicted the sheet right after 开. A change/investigate
    // workflow stops at MR/PR ready, so its first condition is the MR/PR checks — the same list open() freezes.
    const workflowForGoal = Boolean(repo?.workflow?.enabled)
      && (goalLocal || (!specBroken && !deliveryNoScope && Number(spec?.acCount ?? 0) > 0))
    const workflowTemplate = workflowTemplateForGoal(repo, { goalLocal })
    const candidate=workflowForGoal && draft.acceptanceOnly ? (await acceptanceBase(repo.repo,repo.specs?.path,repo.baseBranch)).commit : ''
    const plan=workflowForGoal ? compilePlan({repo,draft,goalLocal,acs:goalLocal?[]:scopeAcs(spec,draft.scope),candidate}) : null
    if (plan) await this.goals.updateDraft(draft.key,{planDigest:plan.digest})
    const localUat=Boolean(plan?.local)
    const doneWhen = doneWhenForGoal(modeForCard, hideRepoTable ? 0 : (Array.isArray(spec?.acs) ? spec.acs.length : 0),
      acceptance, { repo, workflow: workflowForGoal, goalLocal, template: workflowTemplate, localUat, acceptanceOnly: draft.acceptanceOnly })
    const mrOnly = !localUat && workflowForGoal && ['change', 'investigate-change'].includes(workflowTemplate)
      && !isGithubRepo(repo)
    const auto = draft.acceptanceOnly ? { merge: false, acceptance: 'completed', deployTracked: false } : mrOnly ? { merge: false, acceptance: 'pr-ready', deployTracked: false,
      plan: repo.workflow.plan } : {
      merge: (!localUat || isGithubRepo(repo)) && config?.executor?.allowMerge === true,
      acceptance: acceptance === 'merged' ? 'merged' : 'deployed',
      deployTracked: acceptance !== 'merged',
    }
    let preflight
    if (repo) {
      try { preflight = await this.autonomyPreflight({ repoId: draft.repo, scope: draft.scope, probe: spec, intent: draft,
        autonomy: draft.autonomy === true, delivery: modeForCard === 'delivery', goalLocal }) }
      catch (error) { preflight = { repoId: draft.repo, checks: [{ id: 'preflight', state: 'block', text: String(error?.message ?? error) }],
        blockers: ['preflight'], warnings: [], ready: false, method: null } }
    }
    const method = preflight?.method ?? (repo ? methodSnapshotOf(repo, spec, effectiveMethodOf(repo)) : null)
    const specs = (Array.isArray(spec?.specs) ? spec.specs : []).map(item => ({
      specId: String(item?.specId ?? ''),
      version: String(item?.version ?? ''),
      status: String(item?.status ?? ''),
      path: String(item?.path ?? ''),
      risk: ['L', 'M', 'H'].includes(item?.risk) ? item.risk : 'L',
      acCount: Number(item?.acCount ?? 0),
      missingSections: Array.isArray(item?.missingSections) ? item.missingSections.map(String) : [],
    }))
    const taskAcceptance = draft.sourceTask ? taskCoverage({ sourceTask: draft.sourceTask,
      scopedAcs: [...scopedIds, ...(reuse?.reused ?? [])], existingGoals: this.goals.list() }) : null
    return { ...draft, conflicts, spec: specOut, acs, scenarios,
      ...(taskAcceptance ? { taskAcceptance } : {}),
      goalLocal, workflowTemplate, plan,
      method: method ? { profile: method.profile, digest: method.digest, mode: method.mode,
        specKind: method.specKind, probeLevel: method.probeLevel,
        risk: method.risk, allowHighRisk: method.allowHighRisk,
        gaps: Array.isArray(method.gaps) ? method.gaps : [],
        checks: Array.isArray(method.checks) ? method.checks : [] } : null,
      specs, risk: method?.risk ?? 'L', checks: method?.checks ?? [],
      pending: methodPendingOf(spec, specOut, allAcs),
      report, doneWhen, auto, ...(preflight ? { preflight } : {}) }
  }

  /**
   * `POST engine/goals`: open a persisted draft (`{key}`) or a fresh body — the same shapes the draft route returns.
   * @param {any} [input]
   */
  async openGoal(input = {}, { peer = null } = {}) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return { skipped: 'stopped' }
    try {
      const config = this.readConfig().config
      const body = input && typeof input === 'object' ? input : {}
      const wanted = body.draft && typeof body.draft === 'object' ? body.draft : body
      const key = typeof wanted.key === 'string' ? wanted.key : ''
      const pending = key ? this.goals.drafts().find(draft => draft.key === key) : undefined
      // A body that names a draft key means "open that draft". Falling back to addDraft would validate it as a fresh goal and
      // answer「目标描述需要 2 到 500 个字符」to a question about a key that no longer exists.
      if (key && !pending && !wanted.objective) throw goalError(404, `草稿不存在：${key}（可能已开启或已取消）`,
        { code: 'engine.goal-draft-unknown', values: { key: String(key) } })
      const draft = pending ?? await this.goals.addDraft(wanted, config)
      if (!isCurrent()) return { skipped: 'stopped', draftKey: draft.key }
      if (draft.expectedBody) {
        if (!pending || (wanted.planDigest && pending.planDigest!==wanted.planDigest)) throw Error('请重新预览只读断言')
        return this.goals.open(draft,config)
      }
      const autonomyOn = draft.autonomy === true || wanted.autonomy === true || wanted.autonomy?.enabled === true
      const repo = configRepos(config).find(item => item.id === draft.repo)
      // A goal that will run the workflow (loop mode or autonomy) is gated by the method preflight, not only autonomyOn.
      let goalLocalIntent = false
      if (repo?.workflow?.enabled === true && draft.mode === 'delivery'
        && !(Array.isArray(draft.scope) && draft.scope.length)) {
        try {
          const probe = await probeSpecRepo(repo)
          goalLocalIntent = probe.level !== 'none' && !probe.error && Number(probe.acCount ?? 0) > 0
        } catch { goalLocalIntent = false }
      }
      const workflowIntent = autonomyOn || (repo?.workflow?.enabled === true && (draft.mode !== 'delivery' || goalLocalIntent))
      let preflight
      if ((autonomyOn || workflowIntent) && repo) {
        preflight = await this.autonomyPreflight({ repoId: draft.repo, scope: draft.scope, intent: draft, autonomy: autonomyOn,
          delivery: draft.mode === 'delivery', goalLocal: goalLocalIntent })
      }
      if (workflowIntent && !goalLocalIntent && preflight?.method?.mode === 'enforce'
        && preflight.method.specKind === 'spec-v1' && preflight.method.probeLevel !== 'complete') {
        const detail = methodGapTextOf({ error: preflight.method.error, gaps: preflight.method.gaps }) || 'spec-v1 规格不完整'
        throw goalError(409, `方法预检未通过（enforce）：${detail}`,
          { code: 'engine.method-preflight-blocked', values: { detail } })
      }
      if (preflight?.blockers?.some(id => autonomyOn || draft.acceptanceOnly || id === 'uat' || id.startsWith('uat-'))) {
        const detail = preflight.checks.filter(check => check.state === 'block' && (autonomyOn || check.id.startsWith('uat'))).map(check => check.text).join('；')
        throw goalError(409, `自主推进预检未通过：${detail}`, { code: 'engine.autonomy-preflight-blocked', values: { detail } })
      }
      const goal = await this.goals.open(draft, config)
      if (!isCurrent()) return { skipped: 'stopped', id: goal.id }
      // 新目标一开就有投影：首次 tick 之前界面不该把「还没有记录」显示成结果。
      if (goal.workflowRef) await this.goals.refreshWorkflow(goal)
      if (!isCurrent()) return { skipped: 'stopped', id: goal.id }
      try { await this.ensureGoalCollaboration(goal, config, { source: 'openGoal', peer }) } catch (error) {
        this.log(`goal ${goal.id}: open collaboration failed: ${this.errorText(error)}`)
      }
      if (!isCurrent()) return { skipped: 'stopped', id: goal.id }
      // 自主推进的规格自举不需要用户再点一次「建起草工单」：开目标即自动建单并派发，合入后由同一目标接工作流。
      if (goal.autonomy?.enabled === true && goal.state === 'active' && goal.phase === 'bootstrap') {
        try {
          await this.goalAction(goal.id, 'spec.draft', {})
          if (!isCurrent()) return { skipped: 'stopped', id: goal.id }
          return this.goalView(this.goals.get(goal.id))
        } catch (error) {
          this.log(`goal ${goal.id}: autonomous spec draft failed: ${this.errorText(error)}`)
        }
      }
      return this.goalView(goal)
    } catch (error) {
      if (!isCurrent()) return { skipped: 'stopped' }
      throw error
    }
  }

  /** One cockpit action; GoalStore raises 400/404/409 errors, the route maps them to HTTP. */
  async goalAction(id, action, payload = {}, { peer = null } = {}) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    const target = String(id ?? '')
    const stoppedResult = (detail = {}) => ({ ok: false, skipped: 'stopped', id: target, ...detail })
    if (!isCurrent()) return stoppedResult()
    if (forgedIdentityFields(payload).length) {
      await guardDecision({
        stateDir: this.stateDir, goalId: target, action: normalizeDecisionAction(action),
        requestKey: String(payload?.requestId ?? '').trim(), payload,
        archive: this.goals?.staleArchive, scope: 'goal', source: 'panel',
        apply: async () => { throw goalError(409, '请求身份或来源无效，已拒绝', { code: 'decision.forged-identity' }) },
      })
    }
    const config = this.readConfig().config
    // The panel greys these buttons out for a stopped/closed goal, but a stale page or a direct API call must not open a
    // drafting Ticket (or post to the group) for a goal nobody is working on any more. `close()`/`stop()` guard the
    // ledger; these three actions work outside it, so they check here.
    const movable = () => {
      const goal = this.goals.get(target)
      if (goal.state === 'done') throw goalError(409, '目标已收口：要接着做请「沿用范围建新目标」。', { code: 'engine.goal-done' })
      if (goal.stopped) throw goalError(409, '目标已叫停：先「开」恢复，再动工单与群消息。', { code: 'engine.goal-stopped' })
      if (goal.state === 'queued') throw goalError(409, '目标还在排队：先「开」它，再动工单与群消息。', { code: 'engine.goal-queued' })
      return goal
    }
    const specBinding = (goal, repo) => JSON.stringify({
      goal: { repo: goal.repo, env: goal.env, objective: goal.objective, scope: goal.scope, mode: goal.mode,
        chatId: goal.chatId, maxRounds: goal.maxRounds, maxTickets: goal.maxTickets }, repo,
    })
    const assertSpecContext = (binding, { sent = false } = {}) => {
      try {
        const current = movable()
        const repo = configRepos(this.readConfig().config).find(item => item.id === current.repo)
        if (specBinding(current, repo) !== binding) throw goalError(409, '目标或仓库材料已变化：请重新检查当前目标后操作',
          { code: 'engine.goal-spec-changed' })
      } catch (error) {
        if (sent && error instanceof Error) {
          const detail = error.message
          error.message = `群消息已发出；原请求不再续写当前通知标记：${detail}`
          Object.assign(error, { i18n: { code: 'engine.goal-notify-sent-after-error', values: { detail } } })
        }
        throw error
      }
    }
    /** Shared draft-ticket path for `spec.draft` / `method.init`: reuse while open, revise on range change, audit on create. */
    const draftTicketFor = async ({ goal, repo, title, prefix, body, scopeLine, onCreated, onRevised = null }) => {
      // Clicking the button twice used to queue two identical drafting Tickets for the same goal (the group then saw
      // the same job twice in the queue and it ran twice). While one is still open, hand back the one already there.
      // A Ticket that already merged (or is waiting to deploy that merge) is finished drafting: reusing it would
      // append a revision to a delivered branch and leave the goal stuck without a new drafting run.
      const openDraft = Object.values(this.state.tickets ?? {})
        .find(ticket => ticket.goalId === goal.id && String(ticket.title ?? '').startsWith(prefix)
          && !DRAFTING_DONE_STATUSES.includes(String(ticket.status ?? '')))
      // Clicking「建起草工单」is the bootstrap's start button, not merely a queue insert. With autoRun on, the
      // drafting Ticket must go straight to the executor; otherwise the goal sits in bootstrap until a person finds
      //「重试执行」in a menu. Mirror the sync poll's gates and start the dispatch asynchronously like it does.
      const kickDraft = (ticketId) => {
        if (goal.autonomy !== undefined && goal.autonomy?.enabled !== true) return
        const latest = this.readConfig().config
        if (latest.executor?.enabled !== true || latest.executor?.autoRun !== true
          || latest.paused === true || latest.pausedDispatch === true) return
        if (this.state.tickets?.[ticketId]?.status !== 'queued') return
        this.dispatchQueue = this.autoExecute([ticketId])
          .catch(error => this.log(`auto-run ${ticketId} failed: ${this.errorText(error)}`))
      }
      if (openDraft) {
        // The drafting Ticket carries the range as of the day it was created. A `goal.range` since then would leave the
        // group drafting the old scope and calling it the current one, so hand the new range to the Ticket as a
        // revision (the executor reads revisions before it runs).
        const stale = !String(openDraft.body ?? '').includes(scopeLine)
        if (stale) {
          await this.addRevision(openDraft.id, `目标 ${goal.id} 的范围已调整为：${scopeLine.replace(/^- 范围：/, '')}`)
          if (!isCurrent()) return stoppedResult({ ticket: { id: openDraft.id } })
          if (onRevised) await onRevised(openDraft)
          if (!isCurrent()) return stoppedResult({ ticket: { id: openDraft.id } })
          kickDraft(openDraft.id)
          return { ok: true, reused: true, revised: true, goal: this.goalView(this.goals.get(target)),
            ticket: { id: openDraft.id } }
        }
        kickDraft(openDraft.id)
        return { ok: true, reused: true, goal: this.goalView(this.goals.get(target)), ticket: { id: openDraft.id } }
      }
      const ticket = await injectTicket({ engine: this, title, body, repoId: repo.id, fromUid: 'panel', goalId: goal.id,
        channelId: goal.chatId })
      if (!isCurrent()) return stoppedResult({ ticket: { id: ticket.id } })
      if (onCreated) await onCreated(ticket)
      if (!isCurrent()) return stoppedResult({ ticket: { id: ticket.id } })
      kickDraft(ticket.id)
      return { ok: true, goal: this.goalView(this.goals.get(target)), ticket: { id: ticket.id } }
    }
    switch (action) {
      case 'goal.open': {
        const promoted = await this.goals.promote(target, config)
        if (!isCurrent()) return stoppedResult()
        await this.resumeGoalWorkflow(target)
        if (!isCurrent()) return stoppedResult()
        try { await this.ensureGoalCollaboration(this.goals.get(target) ?? promoted, config, { source: 'goal.open', peer }) } catch (error) {
          this.log(`goal ${target}: goal.open collaboration failed: ${this.errorText(error)}`)
        }
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)) }
      }
      case 'goal.cancel': {
        const goal = this.goals.list().find(item => item.id === target)
        if (!goal) throw goalError(404, `未知目标：${target}`, { code: 'goals.goal-unknown', values: { id: target } })
        if (goal.state !== 'queued') throw goalError(409, '只有排队中的目标可以取消；进行中的目标请先停止', { code: 'goals.cancel-not-queued' })
        // D-07: cancelling a queued goal uses the same cascade cleanup as deleting it, so no orphan Tickets remain.
        await this.cascadeDeleteGoal(goal, { actor: this.goalActor(), requestId: `goal-cancel:${goal.id}`,
          requestDigest: createHash('sha256').update(`goal.cancel:${goal.id}`).digest('hex'),
          reason: '目标已取消' })
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: null, id: target }
      }
      case 'goal.resume': {
        const goal = this.goals.get(target)
        if (goal.state === 'done') throw goalError(409, '目标已收口：要接着做请「沿用范围建新目标」。', { code: 'engine.goal-done' })
        await this.goals.resume(target)
        if (!isCurrent()) return stoppedResult()
        await this.resumeGoalWorkflow(target)
        if (!isCurrent()) return stoppedResult()
        try {
          const paused = this.coordination?.loaded ? this.coordination.activeForGoal(target) : null
          if (paused?.status === 'paused') {
            await this.coordination.setStatus(paused.id, { status: 'active', note: '目标恢复，协同继续', actor: this.goalActor() })
          }
        } catch (error) { this.log(`goal ${target}: collaboration resume failed: ${this.errorText(error)}`) }
        try { await this.ensureGoalCollaboration(this.goals.get(target) ?? goal, config, { source: 'goal.resume', peer }) } catch (error) {
          this.log(`goal ${target}: goal.resume collaboration failed: ${this.errorText(error)}`)
        }
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)) }
      }
      case 'goal.stop': {
        await this.goals.stop(target, { note: payload?.note })
        if (!isCurrent()) return stoppedResult()
        // §13.5: goal.stop「请求停止子工单」. Stopping the goal alone left its running Tickets finishing their runs and
        // writing results back into a stopped goal; the request goes to the Tickets, which keep their worktree and PR.
        // D-06：queued/ready/preparing 直接落终态 stopped，workflow-held 收口为 superseded，其余非终态一并停止。
        const stoppedIds = await this.stopOpenTickets(target, { note: payload?.note })
        if (!isCurrent()) return stoppedResult()
        await this.syncGoalWorkflowStopped(target)
        if (!isCurrent()) return stoppedResult()
        // §12: a stop from the panel is still news to the group that opened the goal — say it once, with what is kept.
        const stopped = this.goals.get(target)
        try { await this.syncGoalCollaborationTerminal(stopped, { source: 'goal.stop' }) } catch (error) {
          this.log(`goal ${target}: stop collaboration sync failed: ${this.errorText(error)}`)
        }
        // §13.6 叫停清单: the group needs to know WHICH Tickets stopped and what stayed behind — a count alone leaves
        // whoever picks this up hunting the panel for ids and merge requests.
        const keptLines = stoppedIds.map(ticketId => {
          const mr = this.state.tickets?.[ticketId]?.links?.mergeRequest
          const kept = mr?.iid
            ? `MR !${mr.iid} 保留${mr.webUrl ? ` ${mr.webUrl}` : ''}`
            : 'worktree 保留；还没有 PR'
          return `- ${ticketId}（${kept}）`
        })
        await this.sendGoalMessage(stopped, stoppedIds.length
          ? `目标 ${target} 已在面板叫停，${stoppedIds.length} 张工单已停止/收口：\n${keptLines.join('\n')}\n要接着走，回「开」；改范围在面板那张目标上。`
          : `目标 ${target} 已在面板叫停：工单、worktree、PR 都保留；要接着走，回「开」；改范围在面板那张目标上。`)
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(stopped), stoppedTickets: stoppedIds }
      }
      case 'goal.delete': {
        const result = await this.deleteGoal(target, payload, { peer })
        if (!isCurrent()) return stoppedResult()
        return result
      }
      case 'goal.close': {
        // Only a first close is news to the group: a stale page clicking「收口归档」again must not put the same sentence in
        // the group twice (the store already treats the second close as a no-op).
        const before = this.goals.get(target).state
        await this.goals.close(target)
        if (!isCurrent()) return stoppedResult()
        const closed = this.goals.get(target)
        try { await retireHeldTickets(this, closed.id, { reason: 'goal-done' }) } catch (error) {
          this.log(`goal ${target}: retire held tickets failed: ${this.errorText(error)}`)
        }
        if (before !== 'done') {
          try { await this.syncGoalCollaborationTerminal(closed, { source: 'goal.close' }) } catch (error) {
            this.log(`goal ${target}: close collaboration sync failed: ${this.errorText(error)}`)
          }
        }
        if (before !== 'done') await this.sendGoalMessage(closed, this.goalPackageText(closed))
        break
      }
      case 'goal.range': {
        const goal = this.goals.get(target)
        if (payload.syncTicketLimit === true) {
          const result = await this.goals.syncTicketLimit(target, { ...payload, actor: this._actorForPeer(peer) }, config)
          if (isCurrent()) await this.resumeGoalWorkflow(target)
          return { ok: true, created: result.created, record: result.record }
        }
        if (goal.workflowRef && payload.maxRounds !== undefined) {
          const result = await this.goals.setRange(target, { ...payload, actor: this._actorForPeer(peer) }, config)
          if (!isCurrent()) return stoppedResult()
          await this.resumeGoalWorkflow(target)
          if (!isCurrent()) return stoppedResult()
          return { ok: true, goal: this.goalView(this.goals.get(target)), ...result }
        }
        await this.goals.setRange(target, payload, config)
        await this.resumeGoalWorkflow(target)
        break
      }
      case 'goal.notify': {
        if (!isCurrent()) return stoppedResult()
        const goal = this.goals.get(target)
        const beforeChat = typeof goal.chatId === 'string' ? goal.chatId : ''
        await this.goals.setNotifyChat(goal, { chatId: payload?.chatId }, config)
        const afterChat = typeof payload?.chatId === 'string' ? payload.chatId.trim() : ''
        if (beforeChat !== afterChat) {
          await this.migrateNotifyRouting().catch(error => this.log(`notify routing migration failed: ${this.errorText(error)}`))
        }
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)) }
      }
      case 'goal.autonomy': {
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流。',
          { code: 'engine.goal-not-workflow' })
        const enable = payload?.enabled === true
        if (enable) {
          const preflight = await this.autonomyPreflight({ repoId: goal.repo, scope: goal.scope, intent: goal, autonomy: true })
          if (preflight.method?.mode === 'enforce' && preflight.method.specKind === 'spec-v1'
            && preflight.method.probeLevel !== 'complete') {
            const detail = methodGapTextOf({ error: preflight.method.error, gaps: preflight.method.gaps }) || 'spec-v1 规格不完整'
            throw goalError(409, `方法预检未通过（enforce）：${detail}`,
              { code: 'engine.method-preflight-blocked', values: { detail } })
          }
          if (preflight.blockers.length) {
            const detail = preflight.checks.filter(check => check.state === 'block').map(check => check.text).join('；')
            throw goalError(409, `自主推进预检未通过：${detail}`, { code: 'engine.autonomy-preflight-blocked', values: { detail } })
          }
        }
        await this.goals.setAutonomy(goal, { enabled: enable }, this.goalActor())
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)) }
      }
      case 'correction.create': {
        const saved = await this.goals.addCorrection(target, payload)
        if (!isCurrent()) return stoppedResult()
        if (saved?.duplicate) return { ok: true, duplicate: true, goal: this.goalView(this.goals.get(target)) }
        break
      }
      case 'ac.confirm': {
        // M06/M12：人、依据、目标版本一起进记录；actor 由服务端给，不读 body。
        const record = await this.goals.confirmAc(target, { ...payload, actor: this.goalActor() })
        if (!isCurrent()) return stoppedResult()
        try { await this.syncGoalCollaborationTerminal(this.goals.get(target), { source: 'ac.confirm' }) } catch (error) {
          this.log(`goal ${target}: ac confirm collaboration sync failed: ${this.errorText(error)}`)
        }
        // UI-01: return the durable verification itself. Legacy goals have no version-bound receipt.
        return { ok: true, goal: this.goalView(this.goals.get(target)),
          receipt: record?.kind === 'verification' ? { ...record, goalId: target } : null }
      }
      case 'ac.request-evidence': {
        // UC-UI-AC-EVIDENCE：补证请求独立于判定；actor 由服务端注入，不读 body。
        const result = await this.goals.requestAcEvidence(target, { ...payload, actor: this.goalActor() })
        if (!isCurrent()) return stoppedResult()
        const goal = this.goals.get(target)
        return { ok: true, goal: this.goalView(goal), workflow: this.goals.workflowView(goal),
          receipt: result?.record?.kind === 'evidence-request'
            ? { ...result.record, goalId: target, replayed: result.replayed === true }
            : null }
      }
      case 'workflow.confirm': {
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
        { code: 'engine.goal-not-workflow' })
        const workflow = await this.goals.confirmWorkflowTarget(goal, { ...payload, actor: this.goalActor() })
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)), workflow }
      }
      case 'workflow.confirm-scope': {
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
        { code: 'engine.goal-not-workflow' })
        const workflow = await this.goals.confirmWorkflowScope(goal, { ...payload, manual: true, actor: this.goalActor() })
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)), workflow }
      }
      case 'workflow.archive-failed-uat': {
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '非本地 UAT 目标')
        const store = await this.goals.workflowFor(goal)
        const state = store.ensureLoaded()
        if (state.contract?.revision !== payload.expectedRevision || state.contract?.target !== payload.expectedTarget
          || !state.nodes.some(n => n.taskRole === 'start-local-uat' && n.status === 'waiting-external'))
          throw goalError(409, '候选或启动节点已变化')
        await archiveFailedStartup(store, payload.expectedLocalRunId, payload.expectedTarget, payload.flywayChecked)
        return { ok: true }
      }
      case 'workflow.uat-permissions': {
        const goal = movable()
        const permissions = await this.goals.setUatPermissions(goal, payload)
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)), permissions }
      }
      case 'workflow.bind-candidate': {
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
        { code: 'engine.goal-not-workflow' })
        const workflow = await this.goals.bindWorkflowCandidate(goal, { ...payload, actor: this.goalActor() })
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)), workflow }
      }
      case 'workflow.integration.create': {
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
        { code: 'engine.goal-not-workflow' })
        const created = await this.goals.createIntegrationCandidate(goal, { ...payload, actor: this.goalActor() })
        if (!isCurrent()) return stoppedResult()
        return { ok: true, ...created, goal: this.goalView(this.goals.get(target)), workflow: this.goals.workflowView(goal) }
      }
      case 'workflow.integration.verify': {
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
        { code: 'engine.goal-not-workflow' })
        const verified = await this.goals.verifyIntegrationCandidate(goal, { ...payload, actor: this.goalActor() })
        if (!isCurrent()) return stoppedResult()
        return { ok: true, ...verified, goal: this.goalView(this.goals.get(target)), workflow: this.goals.workflowView(goal) }
      }
      case 'workflow.integration.bind': {
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
        { code: 'engine.goal-not-workflow' })
        const bound = await this.bindIntegrationDelivery(goal, { ...payload, actor: this.goalActor() })
        if (!isCurrent()) return stoppedResult()
        return { ok: true, ...bound, goal: this.goalView(this.goals.get(target)), workflow: this.goals.workflowView(goal) }
      }
      case 'workflow.integration.history': {
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
        { code: 'engine.goal-not-workflow' })
        const store = typeof this.goals.workflowFor === 'function' ? await this.goals.workflowFor(goal) : null
        const workflow = await this.goals.refreshWorkflow(goal)
        const records = store ? await store.listRecords('integration-verification') : { records: [], unreadable: [] }
        return { ok: true, integration: workflow.integration, verifications: records.records, goal: this.goalView(this.goals.get(target)) }
      }
      case 'workflow.validation.import': {
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
        { code: 'engine.goal-not-workflow' })
        const imported = await this.goals.importWorkflowValidations(goal, { ...payload, actor: this.goalActor() })
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)), ...imported }
      }
      case 'workflow.decide': {
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
        { code: 'engine.goal-not-workflow' })
        const repo = configRepos(config).find(item => item.id === goal.repo)
        const decided = await this.goals.decideException(goal, { ...payload, actor: this.goalActor() },
          { nonWaivable: repo?.workflow?.nonWaivable ?? [] })
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)), ...decided }
      }
      case 'workflow.accept': {
        const goal = this.goals.get(target)
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标', { code: 'engine.goal-not-workflow-short' })
        const repo = configRepos(config).find(item => item.id === goal.repo)
        const accepted = await this.goals.acceptWorkflow(goal, { ...payload, actor: this.goalActor() },
          { nonWaivable: repo?.workflow?.nonWaivable ?? [] })
        if (!isCurrent()) return stoppedResult()
        try { await this.syncGoalCollaborationTerminal(this.goals.get(target), { source: 'workflow.accept' }) } catch (error) {
          this.log(`goal ${target}: workflow accept collaboration sync failed: ${this.errorText(error)}`)
        }
        return { ok: true, goal: this.goalView(this.goals.get(target)), ...accepted }
      }
      case 'workflow.retry':
      case 'workflow.assign': {
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
        { code: 'engine.goal-not-workflow' })
        // F06/AC-022：修订/目标版本/请求幂等必须与 ac.confirm 一样穿透到写入口，不能只在一个动作上生效。
        const result = await this.goals.workflowNodeAction(goal, { nodeId: payload?.nodeId,
          action: action === 'workflow.retry' ? 'retry' : 'assign', botId: payload?.botId,
          expectedRevision: payload?.expectedRevision, expectedTarget: payload?.expectedTarget,
          requestId: payload?.requestId, actor: this._actorForPeer(peer), expectedRetrySnapshot: payload?.expectedRetrySnapshot, preparationReview: payload?.preparationReview,
          goalId: payload?.goalId, targetGoalId: payload?.targetGoalId,
          messageId: payload?.messageId, source: payload?.source })
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)), ...result }
      }
      case 'workflow.resolve-finding': {
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
        { code: 'engine.goal-not-workflow' })
        const resolved = await this.goals.resolveWorkflowFinding(goal, { findingId: payload?.findingId,
          note: payload?.note, actor: this.goalActor(), expectedTarget: payload?.expectedTarget,
          expectedRevision: payload?.expectedRevision, expectedFindingDigest: payload?.expectedFindingDigest,
          requestId: payload?.requestId, goalId: payload?.goalId, targetGoalId: payload?.targetGoalId,
          messageId: payload?.messageId, source: payload?.source })
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)), ...resolved }
      }
      case 'workflow.reconcile-program': {
        // P0/AC-054：未知程序槽位的人工核对入口；操作者同样由服务端注入，请求体里的 actor 不被采信。
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
        { code: 'engine.goal-not-workflow' })
        const reconciled = await this.goals.reconcileWorkflowProgramSlot(goal, { slotId: payload?.slotId,
          outcome: payload?.outcome, reason: payload?.reason, requestId: payload?.requestId, actor: this.goalActor(),
          expectedRevision: payload?.expectedRevision, expectedTarget: payload?.expectedTarget,
          goalId: payload?.goalId, targetGoalId: payload?.targetGoalId })
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)), ...reconciled }
      }
      case 'workflow.reconcile-run': {
        // UC-RUN-RECONCILE：未知 worker 运行预留的人工核对入口；操作者由服务端注入，忽略请求体 actor。
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
        { code: 'engine.goal-not-workflow' })
        const reconciled = await this.goals.reconcileWorkflowRunSlot(goal, { slotId: payload?.slotId,
          outcome: payload?.outcome, reason: payload?.reason, requestId: payload?.requestId,
          expectedRevision: payload?.expectedRevision, expectedTarget: payload?.expectedTarget,
          expectedSnapshot: payload?.expectedSnapshot ?? payload?.snapshot, actor: this.goalActor() })
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)), ...reconciled }
      }
      case 'bridge.reconcile': { return await this.bridgeReconcile({ ...payload, goalId: target }) }
      case 'workflow.reconcile-site': {
        // UC-WRITE-SERIALIZATION：未知现场占用的人工核对；操作者由服务端注入，不提供覆盖/删除现场入口。
        const goal = movable()
        if (!goal.workflowRef) throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。',
        { code: 'engine.goal-not-workflow' })
        const reconciled = await this.goals.reconcileWorkflowSite(goal, { claimId: payload?.claimId,
          outcome: payload?.outcome, reason: payload?.reason, requestId: payload?.requestId,
          expectedRevision: payload?.expectedRevision,
          expectedTarget: payload?.expectedTarget, expectedSnapshot: payload?.expectedSnapshot ?? payload?.snapshot,
          actor: this.goalActor() })
        if (!isCurrent()) return stoppedResult()
        if (reconciled.replayed !== true) {
          if (Array.isArray(reconciled.promoted) && reconciled.promoted.length) {
            for (const claim of reconciled.promoted) this.enqueueSiteDispatch(claim?.ticketId)
            void this.flushPromotedSites()
          } else if (reconciled.promoted?.ticketId) {
            this.enqueueSiteDispatch(reconciled.promoted.ticketId)
            void this.flushPromotedSites()
          }
        }
        const refreshed = await this.goals.refreshWorkflow(this.goals.get(target))
        if (!isCurrent()) return stoppedResult()
        return { ok: true, goal: this.goalView(this.goals.get(target)), workflow: refreshed, ...reconciled }
      }
      case 'spec.ask': {
        // Same shape as spec.nudge: post it for real when the goal knows its group, otherwise hand the text to the panel.
        const goal = movable()
        const repo = configRepos(config).find(item => item.id === goal.repo)
        const binding = specBinding(goal, repo)
        const probe = repo ? await probeSpecRepo(repo) : null
        if (!isCurrent()) return stoppedResult()
        assertSpecContext(binding)
        const text = this.specAskText(goal, probe, repo)
        // §13.8: the same bootstrap note does not go out twice for one unchanged table. Asking and chasing keep their own
        // record — a person may want to chase after asking.
        const digest = String(probe?.digest ?? '')
        const last = goal.ask
        if (last && last.digest === digest && Date.now() / 1000 - Number(last.at ?? 0) < 24 * 60 * 60) {
          await this.goals.addActivity(target, { kind: 'ask', text: '规格还没变，群里刚发过自举说明',
            textI18n: { code: 'engine.activity.ask-throttled' } })
          if (!isCurrent()) return stoppedResult()
          return { ok: true, goal: this.goalView(goal), reply: text, sent: false, throttled: true }
        }
        const sent = await this.sendGoalMessage(goal, text)
        if (!isCurrent()) return stoppedResult({ sent })
        assertSpecContext(binding, { sent })
        // §13.8 throttles a note that「went out」: with no client nothing reached the group, so recording it as posted
        // would both silence the retry and make the next click say「刚在群里发过」about a message nobody saw.
        if (sent) await this.goals.markAsk(target, digest)
        if (!isCurrent()) return stoppedResult({ sent })
        assertSpecContext(binding, { sent })
        if (sent) await this.goals.addActivity(target, { kind: 'ask', text: '已在群里发出自举说明',
          textI18n: { code: 'engine.activity.ask-sent' } })
        if (!isCurrent()) return stoppedResult({ sent })
        assertSpecContext(binding, { sent })
        return { ok: true, goal: this.goalView(goal), reply: text, sent }
      }
      case 'spec.nudge': {
        // §13.5 催规格 MR: the goal remembers the group it was opened from (1.5.106), so when a client is at hand the
        // nudge really goes out; with no client the activity line stays honest about what happened.
        const goal = movable()
        const repo = configRepos(this.readConfig().config).find(item => item.id === goal.repo)
        const binding = specBinding(goal, repo)
        const probe = repo ? await probeSpecRepo(repo) : undefined
        if (!isCurrent()) return stoppedResult()
        assertSpecContext(binding)
        const text = `催一下规格 MR：${repo?.name ?? goal.repo} 的用例规格${
          probe?.specsPath ? `（${repoRel(repo, probe.specsPath)}）` : ''}已到合入阶段吗？合入后我这边转收敛，第 1 轮就开始。`
        // §13.8 频控: clicking again the next minute must not put the same request in the group twice. The digest is
        // what would change when the group actually edited the table; a day later the nudge is allowed again.
        const digest = String(probe?.digest ?? '')
        const last = goal.nudge
        const throttled = Boolean(last && last.digest === digest && Date.now() / 1000 - Number(last.at ?? 0) < 24 * 60 * 60)
        if (throttled) {
          await this.goals.addActivity(target, { kind: 'nudge', text: '规格还没变，群里刚催过：等合入或改动后再催',
            textI18n: { code: 'engine.activity.nudge-throttled' } })
          if (!isCurrent()) return stoppedResult()
          return { ok: true, goal: this.goalView(goal), throttled: true, reply: text }
        }
        const sent = await this.sendGoalMessage(goal, text)
        if (!isCurrent()) return stoppedResult({ sent })
        assertSpecContext(binding, { sent })
        // Same rule as spec.ask: only a nudge that really went out starts the 24h clock.
        if (sent) await this.goals.markNudge(target, digest)
        if (!isCurrent()) return stoppedResult({ sent })
        assertSpecContext(binding, { sent })
        await this.goals.addActivity(target, { kind: 'nudge',
          text: sent ? '已在群里催规格 MR' : '已记下：催规格 MR（请在群里实际发一次）',
          textI18n: sent ? { code: 'engine.activity.nudge-sent' } : { code: 'engine.activity.nudge-recorded' } })
        if (!isCurrent()) return stoppedResult({ sent })
        assertSpecContext(binding, { sent })
        // §13.6: `reply` is the sentence itself, not a claim that it went out — the panel needs it precisely when there is
        // no client (`sent: false`), otherwise the toast says「请把这句发到群里」with no sentence to copy. `sent` is what
        // says whether the group already has it.
        return { ok: true, goal: this.goalView(goal), reply: text, sent }
      }
      case 'spec.draft': {
        // §5.3: a repository without a spec table gets a delivery ticket that writes one — the bootstrap is a ticket
        // like any other, not a human hand-editing a file the plugin cannot describe.
        const goal = movable()
        const repo = configRepos(config).find(item => item.id === goal.repo)
        if (!repo) throw goalError(404, `目标的仓库不在配置里：${goal.repo}`,
          { code: 'engine.goal-repo-missing', values: { repo: String(goal.repo) } })
        const binding = specBinding(goal, repo)
        const probe = await probeSpecRepo(repo)
        if (!isCurrent()) return stoppedResult()
        assertSpecContext(binding)
        const method = effectiveMethodOf(repo)
        const specsPath = repoRel(repo, probe?.specsPath) || 'docs/specs/use-cases'
        const scope = (goal.scope ?? []).map(entry => (entry.acIds?.length ? `${entry.uc}（${entry.acIds.join(', ')}）` : entry.uc))
        const scopeLine = scope.length ? `- 范围：${scope.join('、')}` : '- 范围：按目标描述拆出用例'
        // §13.1: acIds narrow a UC to those ACs. Telling the drafting worker「规格里有的 AC 就是本轮范围」is then a lie:
        // the goal will only converge the listed ACs, and the rest of the table is out of scope this round.
        const narrowed = (goal.scope ?? []).some(entry => Array.isArray(entry?.acIds) && entry.acIds.length)
        const title = `${SPEC_DRAFT_TITLE_PREFIX}：${goal.objective}`.slice(0, 80)
        const idPattern = typeof repo.specs?.idPattern === 'string' && repo.specs.idPattern.trim()
          ? repo.specs.idPattern.trim() : DEFAULT_ID_PATTERN_SOURCE
        const gaps = Array.isArray(probe?.gaps) ? probe.gaps : []
        // §7.7: a spec-v1 repository bootstraps the whole Method Pack (sa-method.json, standards, templates, registry
        // and the SPEC skeleton); legacy ac-table repositories keep their six-column drafting instructions.
        const isSpecV1 = method?.specs?.kind === 'spec-v1' || probe?.kind === 'spec-v1'
        const body = isSpecV1
          ? methodInitBody({ goal, repo, probe, method, scopeLine, gaps: methodPendingOf(probe, probe, probe?.acs) })
          : [
            `目标 ${goal.id} 所在的仓库还没有可解析的 AC 表，先起草用例规格再进收敛。`,
            `- 规格目录：${specsPath}`,
            `- 格式：每个用例一篇 UC 文档，AC 表六列（编号｜标题｜场景｜动作｜预期｜证据类型），证据类型取 单测/契约/UAT/人工。`,
            `- 编号规则：${idPattern}`,
            '- 表头和数据行都必须是完整的六列（证据类型列不能缺）；每条 AC 编号都要符合上面的规则，不能只改表头。',
            scopeLine,
            gaps.length
              ? [`- 当前缺口（共 ${gaps.length} 条，逐条修到探测通过）：`,
                ...gaps.map((gap, index) => `  ${index + 1}. ${gap}`)].join('\n')
              : '- 当前缺口：无',
            '',
            narrowed
              ? '写好规格后合入集成分支；范围里写了 AC 编号的 UC 只验收那几个 AC，其余 UC 按整张 AC 表算。'
              : '写好规格后合入集成分支；规格里有的 AC 就是本轮范围，没写的不算。',
          ].filter(Boolean).join('\n')
        return draftTicketFor({ goal, repo, title, prefix: SPEC_DRAFT_TITLE_PREFIX, body, scopeLine,
          onCreated: ticket => this.goals.addActivity(target, { kind: 'ticket', text: `已建起草工单 ${ticket.id}`,
            textI18n: { code: 'engine.activity.draft-ticket', values: { ticket: ticket.id } } }) })
      }
      case 'method.init': {
        // §7.7: the Method Pack bootstrap is a ticket like any other; both enforce and shadow can start it because it
        // is the repair entrance. The body records the mode and its consequence, and the response carries the snapshot.
        const goal = movable()
        const repo = configRepos(config).find(item => item.id === goal.repo)
        if (!repo) throw goalError(404, `目标的仓库不在配置里：${goal.repo}`,
          { code: 'engine.goal-repo-missing', values: { repo: String(goal.repo) } })
        const binding = specBinding(goal, repo)
        const probe = await probeSpecRepo(repo)
        if (!isCurrent()) return stoppedResult()
        assertSpecContext(binding)
        const method = effectiveMethodOf(repo)
        const snapshot = methodSnapshotOf(repo, probe, method)
        if (snapshot.error && typeof snapshot.error === 'object') {
          snapshot.error = { ...snapshot.error, file: repoRel(repo, snapshot.error.file) }
        }
        const scope = (goal.scope ?? []).map(entry => (entry.acIds?.length ? `${entry.uc}（${entry.acIds.join(', ')}）` : entry.uc))
        const scopeLine = scope.length ? `- 范围：${scope.join('、')}` : '- 范围：按目标描述拆出用例'
        const gaps = methodPendingOf(probe, probe, probe?.acs)
        const title = `${METHOD_INIT_TITLE_PREFIX}：${goal.objective}`.slice(0, 80)
        const body = methodInitBody({ goal, repo, probe, method, scopeLine, gaps })
        const result = await draftTicketFor({ goal, repo, title, prefix: METHOD_INIT_TITLE_PREFIX, body, scopeLine,
          onCreated: ticket => this.goals.addActivity(target, { kind: 'ticket',
            text: `已建方法初始化工单 ${ticket.id}（${snapshot.mode}）`,
            textI18n: { code: 'engine.activity.method-init-ticket', values: { ticket: ticket.id, mode: snapshot.mode } } }),
          onRevised: ticket => this.goals.addActivity(target, { kind: 'ticket',
            text: `方法初始化工单 ${ticket.id} 已追加范围修订`,
            textI18n: { code: 'engine.activity.method-init-revised', values: { ticket: ticket.id } } }) })
        return { ...result, method: snapshot }
      }
      default:
        throw goalError(400, `未知目标动作：${action}`, { code: 'engine.goal-action-unknown', values: { action: String(action) } })
    }
    if (!isCurrent()) return stoppedResult()
    return { ok: true, goal: this.goalView(this.goals.get(target)) }
  }

  /**
   * §13.5 + D-06: stopping a goal「请求停止/收口子工单」. Both entrances — the panel's 叫停 and the group's 停 — have to do
   * it, or a running Ticket keeps writing results into a stopped goal. Every non-terminal Ticket of the goal is closed:
   *   - working/running: cooperative stop request marked terminal (executor lands it on `stopped`);
   *   - queued/ready/preparing: terminal `stopped` immediately, keeping stop metadata, activity, worktree/PR links;
   *   - awaiting-answer/gate-blocked/merge-pending/…: terminal `stopped`, parked question runs settled as abandoned;
   *   - workflow-held: retired to `superseded` (reason goal-stopped).
   * Idempotent: a second call finds no non-terminal Tickets and returns [].
   * @param {string} goalId @param {{by?: string, note?: string}} [options]
   * @returns {Promise<string[]>} affected Ticket ids
   */
  async stopOpenTickets(goalId, options = {}) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    const affected = []
    if (!isCurrent()) return affected
    const by = typeof options.by === 'string' && options.by.trim() ? options.by.trim() : 'goal-stop'
    const note = typeof options.note === 'string' && options.note.trim() ? options.note.trim() : `目标 ${goalId} 已叫停`
    const matches = ticket => ticket && (ticket.goalId === goalId || ticket.workflow?.goalId === goalId)
    const isTerminal = status => TERMINAL_TICKET_STATUSES.has(String(status ?? ''))
    // Direct stops only touch non-terminal rows that are not handled cooperatively/held; an empty pass must not
    // rewrite the whole live-state document (boot reconciliation runs this for every historical stopped goal).
    const needsDirectStop = () => Object.values(this.state.tickets ?? {}).some(ticket =>
      matches(ticket) && !isTerminal(ticket.status)
      && !['working', 'running', 'workflow-held'].includes(String(ticket.status ?? '')))
    // working/running keep the cooperative stop request; the terminal flag makes the executor land them on `stopped`.
    for (const ticket of Object.values(this.state.tickets ?? {})) {
      if (!isCurrent()) return affected
      if (!matches(ticket) || !['working', 'running'].includes(String(ticket.status ?? ''))) continue
      if (ticket.stopRequested && ticket.stopRequested.terminal === true) continue
      try {
        const result = await this.requestStop(ticket.id, { by, note, terminal: true })
        if (result?.ticket) affected.push(ticket.id)
        if (!isCurrent()) return affected
      } catch (error) {
        if (!isCurrent()) return affected
        this.log(`goal stop: could not stop ${ticket.id}: ${this.errorText(error)}`)
      }
    }
    if (!isCurrent()) return affected
    const at = new Date().toISOString()
    const direct = []
    const abandonedRuns = []
    if (needsDirectStop()) {
      await this.state.atomic(doc => {
        if (!doc?.tickets) return
        for (const ticket of Object.values(doc.tickets)) {
          if (!matches(ticket) || isTerminal(ticket.status)) continue
          if (['working', 'running', 'workflow-held'].includes(String(ticket.status ?? ''))) continue
          const from = String(ticket.status ?? '')
          if (from === 'awaiting-answer' && ticket.runId && this.operations?.get) {
            const parked = this.operations.get(ticket.runId)
            if (parked && (parked.status === 'waiting_for_human' || parked.status === 'running')) {
              abandonedRuns.push({ ...parked, status: 'failed', stopReason: 'abandoned', errorCode: 'abandoned',
                error: 'abandoned: the goal was stopped', completedAt: at, leaseAt: at,
                steps: [...(parked.steps ?? []), { name: 'abandoned', at, state: 'stopped',
                  message: '目标已停止，工单收口，执行未再继续' }] })
            }
          }
          ticket.stop = { ...(ticket.stop && typeof ticket.stop === 'object' ? ticket.stop : {}),
            at: ticket.stop?.at ?? at, by, note, confirmedAt: ticket.stop?.confirmedAt ?? at,
            mode: 'goal-stopped', terminal: true, reason: 'goal-stopped', fromStatus: from }
          delete ticket.stopRequested
          delete ticket.pendingQuestion
          delete ticket.autoRetry
          delete ticket.quotaWait
          ticket.status = 'stopped'
          ticket.stage = 'done'
          ticket.updatedAt = at
          appendActivity(ticket, { kind: 'run', actorKind: 'system', from, to: 'stopped',
            detail: `目标已停止：工单收口（goal-stopped）`, at })
          direct.push(ticket.id)
        }
      })
    }
    for (const run of abandonedRuns) {
      try { await this.operations.save(run) } catch (error) {
        this.log(`goal stop: settle abandoned run ${run.id} failed: ${this.errorText(error)}`)
      }
    }
    if (!isCurrent()) return [...new Set([...affected, ...direct])]
    let retired = []
    try {
      retired = await retireHeldTickets(this, goalId, { reason: 'goal-stopped' })
    } catch (error) { this.log(`goal stop: retire held tickets failed: ${this.errorText(error)}`) }
    if (!isCurrent()) return [...new Set([...affected, ...direct, ...retired])]
    const closed = [...new Set([...affected, ...direct, ...retired])]
    if (closed.length) {
      try {
        await this.goals.addActivity(goalId, { kind: 'stop',
          text: `已停止/收口 ${closed.length} 张工单（worktree 与 PR 保留）`,
          textI18n: { code: 'engine.activity.stop-requested', values: { count: closed.length } } })
      } catch (error) { if (isCurrent()) throw error }
    }
    return closed
  }

  /** D-06: suspend a goal's workflow ledger so no automatic advance runs while the goal is stopped. */
  async syncGoalWorkflowStopped(goalId) {
    const goal = this.goals?.list?.().find(item => item.id === goalId)
    if (!goal?.workflowRef) return null
    try {
      // Boot/inbox reconciliation runs for historical stopped goals: an already-stopped ledger from the read-only
      // preload needs neither a claim (ownership generation bump) nor a write.
      const cached = this.goals.workflowStores?.get?.(goal.id)
      const cachedCurrent = cached?.loaded && !cached.blocked && !cached.readProblem ? cached.ensureLoaded() : null
      const pendingRecovery = Boolean(cachedCurrent?.roundRecoveryPending || cachedCurrent?.budget?.roundAdjustmentPending)
      if (cachedCurrent && !pendingRecovery) {
        if (cachedCurrent.status === 'completed') return { skipped: 'completed' }
        if (cachedCurrent.status === 'stopped') {
          if (!await stopGoalLocalUat(this.stateDir, goalId)) return { status: 'stopped', localUatStopUnconfirmed: true }
          return { status: 'stopped' }
        }
      }
      const store = await this.goals.workflowFor(goal)
      if (store.blocked || store.readProblem) return { skipped: 'ledger-unavailable' }
      const current = store.ensureLoaded()
      if (current.status === 'completed') return { skipped: 'completed' }
      if (current.status !== 'stopped') {
        await store.setStatus('stopped', { reason: '目标已停止', reasonI18n: { code: 'workflow.goal-stopped' } })
      }
      if (!await stopGoalLocalUat(this.stateDir, goalId)) return { status: 'stopped', localUatStopUnconfirmed: true }
      return { status: 'stopped' }
    } catch (error) {
      this.log(`workflow ${goalId}: stop sync failed: ${this.errorText(error)}`)
      return { error: this.errorText(error) }
    }
  }

  /** D-06: an explicitly resumed active goal may continue its workflow from the stopped ledger. */
  async resumeGoalWorkflow(goalId) {
    const goal = this.goals?.list?.().find(item => item.id === goalId)
    if (!goal?.workflowRef || goal.stopped === true || goal.state !== 'active') return null
    try {
      const store = await this.goals.workflowFor(goal)
      if (store.blocked || store.readProblem) return { skipped: 'ledger-unavailable' }
      const current = store.ensureLoaded()
      if (current.status === 'stopped') {
        if (!await stopGoalLocalUat(this.stateDir, goalId)) return { blocked: 'local-uat-stop-unconfirmed' }
        await store.setStatus('active')
        return { status: 'active' }
      }
      return { status: current.status }
    } catch (error) {
      this.log(`workflow ${goalId}: resume sync failed: ${this.errorText(error)}`)
      return { error: this.errorText(error) }
    }
  }

  /**
   * D-07: delete a stopped/queued (or blocked) goal after explicit confirmation. Requires `confirm: true` and a stable
   * `requestId` (same key + same content replays the recorded result; different content conflicts). An active goal must
   * be stopped first; a goal with working/running/preparing Tickets is refused until those stop.
   */
  async deleteGoal(goalId, payload = {}, { peer = null } = {}) {
    const actor = this._actorForPeer(peer) ?? { kind: 'local-operator', id: 'local-operator' }
    const requestId = typeof payload?.requestId === 'string' ? payload.requestId.trim() : ''
    if (!requestId || requestId.length > 160) {
      throw goalError(400, '删除目标须使用稳定的 requestId（1 到 160 字）', { code: 'engine.goal-delete-request-required' })
    }
    if (payload?.confirm !== true) {
      throw goalError(400, '删除目标须显式确认（confirm: true）', { code: 'engine.goal-delete-confirm-required' })
    }
    const requestDigest = createHash('sha256')
      .update(JSON.stringify({ action: 'goal.delete', goalId, confirm: true })).digest('hex')
    const existing = this.goals.deletionFor(requestId)
    if (existing) {
      if (existing.requestDigest !== requestDigest || existing.goalId !== goalId) {
        throw goalError(409, `requestId ${requestId} 已经用在不同的目标删除请求上`,
          { code: 'engine.goal-delete-request-conflict', values: { requestId } })
      }
      return { ok: true, deleted: true, id: goalId, replayed: true, cascade: existing.cascade ?? {}, audit: existing }
    }
    const goal = this.goals.list().find(item => item.id === goalId)
    if (!goal) throw goalError(404, `未知目标：${goalId}`, { code: 'goals.goal-unknown', values: { id: goalId } })
    if (goal.state === 'done') throw goalError(409, '目标已收口归档：不能删除', { code: 'engine.goal-delete-goal-done' })
    const allowed = goal.stopped === true || ['queued', 'stopped', 'blocked'].includes(String(goal.state ?? ''))
    if (!allowed) throw goalError(409, '进行中的目标不能直接删除：先叫停它，再删除', { code: 'engine.goal-delete-active-goal' })
    return this.cascadeDeleteGoal(goal, { actor, requestId, requestDigest,
      reason: typeof payload?.reason === 'string' ? payload.reason.trim().slice(0, 500) : '' })
  }

  /** Shared goal-cleanup cascade for `goal.delete` and `goal.cancel` (queued goals). */
  async cascadeDeleteGoal(goal, { actor, requestId, requestDigest, reason = '' } = /** @type {any} */ ({})) {
    const goalId = String(goal?.id ?? '')
    if (!goalId) throw goalError(400, '缺少目标', { code: 'goals.goal-missing' })
    const matches = ticket => ticket && (ticket.goalId === goalId || ticket.workflow?.goalId === goalId)
    const allGoalTickets = Object.values(this.state.tickets ?? {}).filter(matches)
    const busy = allGoalTickets.filter(ticket => ['working', 'running', 'preparing'].includes(String(ticket.status ?? '')))
    if (busy.length) {
      const ids = busy.map(ticket => ticket.id).join('、')
      throw goalError(409, `目标 ${goalId} 仍有运行中的工单，先停止并等待完成：${ids}`,
        { code: 'engine.goal-delete-active-tickets', values: { tickets: ids } })
    }
    if (!await stopGoalLocalUat(this.stateDir, goalId)) {
      const detail = '本地 UAT 服务未能确认安全停止；先核对进程、端口和副作用'
      throw goalError(409, `删除目标中止：${detail}`,
        { code: 'engine.goal-delete-workflow-failed', values: { detail } })
    }
    const openTickets = allGoalTickets.filter(ticket => !TERMINAL_TICKET_STATUSES.has(String(ticket.status ?? '')))
    // Phase 1: local worktree/branch cleanup first — a failure aborts deletion before any state is removed.
    const cleanups = new Map()
    for (const ticket of openTickets) {
      const cleaned = await this.cleanupTicketLocalForDelete(ticket)
      if (cleaned?.cleanupFailed) {
        throw goalError(409, `删除目标中止：工单 ${ticket.id} ${cleaned.cleanupFailed}`,
          { code: 'engine.goal-delete-cleanup-failed', values: { ticket: String(ticket.id), detail: cleaned.cleanupFailed } })
      }
      if (cleaned?.cleanup) cleanups.set(ticket.id, cleaned.cleanup)
    }
    const ticketIds = allGoalTickets.map(ticket => ticket.id)
    const ticketIdSet = new Set(ticketIds)
    // Phase 1b: site ownership — unknown occupancy blocks deletion until reconciled.
    let sitesResult = { released: [], queued: 0 }
    if (this.sites && typeof this.sites.releaseForTickets === 'function') {
      try {
        sitesResult = await this.sites.releaseForTickets(ticketIds, { reason: 'goal-deleted' })
      } catch (error) {
        throw goalError(409, `删除目标中止：${error instanceof Error ? error.message : String(error)}`,
          { code: 'engine.goal-delete-site-claim', values: { detail: error instanceof Error ? error.message : String(error) } })
      }
    }
    // Phase 1c: archive the workflow ledger (releases owner/slots/holds by moving it out of workflow/).
    let workflowCascade = { archived: false }
    try { workflowCascade = await this.archiveGoalWorkflow(goalId) } catch (error) {
      throw goalError(409, `删除目标中止：归档工作流台账失败（${error instanceof Error ? error.message : String(error)}）`,
        { code: 'engine.goal-delete-workflow-failed', values: { detail: error instanceof Error ? error.message : String(error) } })
    }
    const at = new Date().toISOString()
    const abandonedRuns = []
    // Phase 2: close every open Ticket with dismissal semantics; keep goalId/links/PR metadata for audit.
    await this.state.atomic(doc => {
      for (const ticketId of openTickets.map(ticket => ticket.id)) {
        const ticket = doc.tickets?.[ticketId]
        if (!ticket) continue
        const from = String(ticket.status ?? '')
        if (from === 'awaiting-answer' && ticket.runId && this.operations?.get) {
          const parked = this.operations.get(ticket.runId)
          if (parked && (parked.status === 'waiting_for_human' || parked.status === 'running')) {
            abandonedRuns.push({ ...parked, status: 'failed', stopReason: 'abandoned', errorCode: 'abandoned',
              error: 'abandoned: the goal was deleted', completedAt: at, leaseAt: at,
              steps: [...(parked.steps ?? []), { name: 'abandoned', at, state: 'stopped', message: '目标已删除，工单收口' }] })
          }
        }
        const cleanup = cleanups.get(ticketId)
        ticket.status = 'dismissed'
        ticket.stage = 'done'
        ticket.updatedAt = at
        delete ticket.stopRequested
        delete ticket.pendingQuestion
        delete ticket.autoRetry
        delete ticket.quotaWait
        ticket.links = { ...(ticket.links ?? {}),
          dismissal: { at, note: '目标已删除', reason: 'goal-deleted' },
          ...(cleanup ? { cleanup } : {}) }
        appendActivity(ticket, { kind: 'dismiss', actorKind: 'system', from, to: 'dismissed',
          detail: '目标已删除：级联收口', at })
      }
      for (const run of abandonedRuns) {
        doc.runs = (doc.runs ?? []).map(row => row.id === run.id ? summarizeRun(run) : row)
      }
    })
    for (const run of abandonedRuns) {
      try { await this.operations.save(run) } catch (error) {
        this.log(`goal delete: settle abandoned run ${run.id} failed: ${this.errorText(error)}`)
      }
    }
    // Phase 3: close acceptance records for all Tickets of the goal.
    if (this.acceptance?.loaded) {
      for (const ticket of allGoalTickets) {
        try {
          await this.acceptance.update(ticket.id, record => {
            record.status = 'closed'
            record.closedAt = record.closedAt ?? at
            return record
          }, { requirement: typeof ticket.title === 'string' ? ticket.title.slice(0, 500) : undefined })
        } catch (error) { this.log(`goal delete: close acceptance ${ticket.id} failed: ${this.errorText(error)}`) }
      }
    }
    // Phase 4: close the goal's collaborations and stop unfinished tasks.
    let coordinationCascade = { collaborationIds: [], stoppedTasks: 0 }
    if (this.coordination?.loaded) {
      try {
        const active = this.coordination.activeForGoal(goalId)
        const views = active ? [active]
          : (typeof this.coordination.listViews === 'function' ? this.coordination.listViews(goalId) : [])
        const toClose = views.filter(collab => collab && collab.status !== 'closed')
        let stoppedTasks = 0
        for (const collab of toClose) {
          if (typeof this.coordination.closeForGoal === 'function') {
            const closed = await this.coordination.closeForGoal(collab.id, { reason: '目标已删除，级联停止任务', actor })
            stoppedTasks += Array.isArray(closed?.stoppedTasks) ? closed.stoppedTasks.length : 0
          } else {
            await this.coordination.setStatus(collab.id, { status: 'closed', note: '目标已删除', actor }).catch(() => {})
          }
        }
        coordinationCascade = { collaborationIds: toClose.map(collab => collab.id), stoppedTasks }
      } catch (error) {
        this.log(`goal delete: collaboration close failed: ${this.errorText(error)}`)
        coordinationCascade = { collaborationIds: [], stoppedTasks: 0, error: this.errorText(error) }
      }
    }
    // Phase 5: stop open instance tasks and exit instances scoped to the goal.
    let instanceCascade = { stoppedTasks: 0, exited: 0 }
    try { instanceCascade = await this.closeGoalInstances(goalId, { reason: '目标已删除', actor }) } catch (error) {
      this.log(`goal delete: instance cleanup failed: ${this.errorText(error)}`)
    }
    // Phase 6: resolve inbox items / attention pins / pending notifications referencing the goal or its Tickets.
    let inboxResolved = 0, pinsRemoved = 0, notifyDropped = 0
    try {
      if (this.inbox?.loaded) {
        const dedupeKeys = new Set()
        for (const item of Object.values(this.inbox.items ?? {})) {
          if (!item || item.resolvedAt) continue
          const refs = item.refs && typeof item.refs === 'object' ? item.refs : {}
          if (refs.goalId !== goalId && !ticketIdSet.has(String(refs.ticketId ?? ''))) continue
          if (item.dedupeKey) dedupeKeys.add(String(item.dedupeKey))
          await this.inbox.resolve(item.id, { action: 'goal-deleted' })
          inboxResolved += 1
        }
        if (this.attentionPins?.loaded && typeof this.attentionPins.set === 'function') {
          for (const key of this.attentionPins.list()) {
            const drop = key.startsWith(`attention:${goalId}:`)
              || (key.startsWith('inbox:') && dedupeKeys.has(key.slice('inbox:'.length)))
            if (!drop) continue
            const changed = await this.attentionPins.set(key, false)
            if (changed) pinsRemoved += 1
          }
        }
      }
    } catch (error) { this.log(`goal delete: inbox/pins cleanup failed: ${this.errorText(error)}`) }
    try {
      if (this.notify?.loaded) {
        const ids = (this.notify.items ?? []).filter(item => item?.status === 'pending'
          && (item.goalId === goalId || ticketIdSet.has(String(item.ticketId ?? '')))).map(item => item.id)
        if (ids.length && typeof this.notify.clearPending === 'function') {
          const cleared = /** @type {any} */ (await this.notify.clearPending({ reason: 'goal-deleted', ids,
            operator: actor?.id ?? 'local-operator' }))
          notifyDropped = Number(cleared?.dropped ?? 0)
        }
      }
    } catch (error) { this.log(`goal delete: notify cleanup failed: ${this.errorText(error)}`) }
    // Phase 7: drop in-memory dispatch/retry bookkeeping for the closed Tickets.
    if (this.scheduleDispatching instanceof Set) for (const id of ticketIds) this.scheduleDispatching.delete(id)
    if (this.retryPending instanceof Set) for (const id of ticketIds) this.retryPending.delete(id)
    // Phase 8: remove the goal record and record the deletion audit in one root transaction.
    const audit = {
      id: `gdel-${createHash('sha256').update(String(requestId ?? '')).digest('hex').slice(0, 24)}`,
      requestId: String(requestId ?? ''), requestDigest: String(requestDigest ?? ''),
      goalId, goal: { id: goal.id, objective: goal.objective ?? '', repo: goal.repo ?? '', state: goal.state ?? '',
        stopped: goal.stopped === true, createdAt: goal.createdAt ?? null },
      at, actor: actor ?? null, reason: String(reason ?? ''),
      cascade: {
        ticketsClosed: openTickets.map(ticket => ticket.id),
        ticketsKept: allGoalTickets.filter(ticket => !openTickets.includes(ticket)).map(ticket => ticket.id),
        workflow: workflowCascade, coordination: coordinationCascade, instances: instanceCascade,
        inboxResolved, pinsRemoved, notifyDropped,
        sites: { released: sitesResult.released?.length ?? 0, queued: sitesResult.queued ?? 0 },
      },
    }
    await this.goals.removeGoalWithAudit(goalId, audit)
    return { ok: true, deleted: true, id: goalId, cascade: audit.cascade, audit }
  }

  /** D-07: shared worktree/branch cleanup for one Ticket (local only; remote branch and PR are kept). */
  async cleanupTicketLocalForDelete(ticket) {
    const config = this.readConfig().config
    const repo = ticketRepo(config, ticket)
    const path = ticket.links?.worktree
    const branch = ticket.links?.branch
    if (!repo || (!path && !branch)) return {}
    const remove = this.deps.removeWorktree ?? removeWorktree
    try {
      const cleanup = await remove({ repo: repo.repo, path: path ?? (repo.worktreeRoot ? join(repo.worktreeRoot, ticket.id) : undefined),
        branch, timeoutMs: 120_000 })
      if (path && !cleanup.worktreeRemoved && existsSync(path)) {
        return { cleanupFailed: `无法删除工单工作树：${path}` }
      }
      if (branch && !cleanup.branchRemoved && !cleanup.branchKept) {
        return { cleanupFailed: `无法删除本地分支：${branch}` }
      }
      return { cleanup }
    } catch (error) {
      return { cleanupFailed: `无法清理工单的工作树/分支：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /** D-07: stop open instance tasks scoped to the goal and exit those instances. Best effort. */
  async closeGoalInstances(goalId, { reason = '目标已删除', actor = null } = {}) {
    if (!this.roles || typeof this.roles.allInstances !== 'function') return { stoppedTasks: 0, exited: 0 }
    let stoppedTasks = 0, exited = 0
    const instances = this.roles.allInstances().filter(instance => instance?.scope?.goalId === goalId)
    for (const instance of instances) {
      const open = (instance.tasks ?? []).filter(task => ['ready', 'waiting', 'active'].includes(String(task.status ?? '')))
      for (const task of open) {
        try {
          await this.roles.instanceAction(instance.id, 'task.update', { taskId: task.id, status: 'stopped' }, { actor })
          stoppedTasks += 1
        } catch (error) { this.log(`goal delete: stop instance task ${instance.id}/${task.id} failed: ${this.errorText(error)}`) }
      }
      if (!['exited', 'needs-reassignment'].includes(String(instance.status ?? ''))) {
        try { await this.roles.instanceAction(instance.id, 'exit', { reason }, { actor }); exited += 1 } catch (error) {
          this.log(`goal delete: exit instance ${instance.id} failed: ${this.errorText(error)}`)
        }
      }
    }
    return { stoppedTasks, exited }
  }

  /** D-07: move `<stateDir>/workflow/<goalId>` into `workflow-archive/` after releasing its owner. */
  async archiveGoalWorkflow(goalId) {
    const dir = join(this.stateDir, 'workflow', goalId)
    let info
    try { info = await stat(dir) } catch (error) { if (error?.code === 'ENOENT') return { archived: false }; throw error }
    if (!info.isDirectory()) return { archived: false }
    if (!await stopGoalLocalUat(this.stateDir, goalId)) {
      throw new Error('本地 UAT 服务未能确认安全停止；先核对进程、端口和副作用')
    }
    const store = this.goals?.workflowStores?.get?.(goalId)
    if (store) {
      try { if (store.loaded) await store.release() } catch (error) {
        this.log(`goal delete: release workflow ${goalId} failed: ${this.errorText(error)}`)
      }
      try { store.close?.() } catch { /* already closed */ }
    }
    const archiveRoot = join(this.stateDir, 'workflow-archive')
    await mkdir(archiveRoot, { recursive: true, mode: 0o700 })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const target = join(archiveRoot, `${goalId}-${stamp}`)
    try { await rename(dir, target) } catch (error) {
      if (error?.code === 'ENOENT') return { archived: false }
      throw error
    }
    return { archived: true, path: target }
  }

  /** One probe of a repository's AC table, used by the draft card and `POST engine/repo/:id/probe`. */
  async probeRepo(repoId) {
    const config = this.readConfig().config
    const repo = configRepos(config).find(item => item.id === repoId)
    if (!repo) throw goalError(404, `未知仓库：${repoId}`, { code: 'engine.repo-unknown', values: { repoId: String(repoId) } })
    const probe = await probeSpecRepo(repo)
    // The answer is rendered in a browser: keep the repository-relative path, not this host's checkout path.
    const root = String(repo?.repo ?? '')
    const rel = value => {
      const text = String(value ?? '')
      return root && text.startsWith(`${root}/`) ? text.slice(root.length + 1) : text
    }
    const method = methodSnapshotOf(repo, probe, effectiveMethodOf(repo))
    if (method.error && typeof method.error === 'object') {
      method.error = { ...method.error, file: rel(method.error.file) }
    }
    return {
      ...probe,
      specsPath: rel(probe.specsPath),
      error: probe.error ? { ...probe.error, file: rel(probe.error.file) } : null,
      // Additive compliance report: old probe fields stay untouched, the method projection rides alongside them.
      method,
      nextAction: this.specNextAction(probe),
    }
  }

  specNextAction(probe) {
    if (!probe) return '先确认仓库配置：没有可用仓库时无法检查用例规格。'
    if (probe.level === 'complete') return '用例规格完整：可以直接开目标，按 AC 收敛。'
    if (probe.level === 'none') return '还没有用例规格目录：先补 docs/specs/use-cases 下的 AC 表。'
    return `用例规格还不完整：${probe.gaps[0] ?? '先补齐 AC 表'}`
  }

  specAskText(goal, probe, repo) {
    if (!probe) return `目标 ${goal.id}：仓库 ${goal.repo} 没有可检查的规格。`
    if (probe.level === 'complete') return `目标 ${goal.id}：用例规格已经完整，不需要补。`
    // The message is pasted into a group chat: a repository-relative path, never this host's absolute one.
    const rel = value => repoRel(repo, value)
    const gaps = (probe.gaps ?? []).slice(0, 3).map(gap => `- ${gap}`).join('\n')
    return `目标 ${goal.id} 需要补用例规格（${rel(probe.specsPath) || 'docs/specs/use-cases'}）：\n${gaps || '- 先补 AC 表'}`
  }

  async saveNotes(input = {}) {
    return this.goals.saveNotes(input)
  }

  /** Read one Bot's standing notes (§12) so the members-page editor starts from what exists. */
  async notesFor(botId) {
    return this.goals.notesFor(botId)
  }

  /**
   * Advance every open goal once. Called by the schedule tick, by polls and by refresh — never on its own timer.
   * Throttled to one pass per 10s unless forced; never throws into the poll.
   */
  /** Posts one line into the group a goal was opened from. Returns false when there is no address or no client. */
  /**
   * §13.6 群回包 is the 成果包 — requirement, what was met, on what evidence — not the sentence「已收口归档」alone. The
   * panel's package modal reads the same projection; this is the text version the group gets when a goal is closed.
   * Only what the ledger says: unmet conditions are named, not glossed.
   */
  goalPackageText(goal) {
    const view = this.goals.project(goal, this.goalContext())
    const rows = Array.isArray(view?.progress?.conditions) ? view.progress.conditions : []
    const stateText = state => state === 'met' ? '已达成' : state === 'unmet' ? '未达成' : '待定'
    const scope = (Array.isArray(goal?.scope) ? goal.scope : [])
      .map(item => [item?.uc, ...(Array.isArray(item?.acIds) ? item.acIds : [])].filter(Boolean).join(' '))
      .filter(Boolean)
    const byType = view?.progress?.byType ?? {}
    const evidence = Object.entries(byType)
      .map(([type, pair]) => `${type} ${Array.isArray(pair) ? `${pair[0]}/${pair[1]}` : '—'}`)
      .join(' · ')
    // 「未通过」is the part a person acts on: showing five ids and stopping there reads as five failures in total.
    const failedAll = Object.entries(goal?.acResults ?? {}).filter(([, result]) => result === 'failed').map(([id]) => id)
    const failed = failedAll.slice(0, 5)
    // §8/§13.6: the package is a 要求 / 达成 / 证据 table, so the 要求 row is printed even when the goal never named a use
    // case (an empty scope = the whole table). Dropping it left a package that answered two of the three questions.
    return [
      `目标 ${goal.id} 已收口归档：${goal.objective}`,
      `- 要求：${scope.length ? scope.join('、') : '整张规格（范围没写 UC）'}`,
      `- 达成：${rows.map(row => `${row.label}=${stateText(row.state)}`).join('；')}`,
      `- 证据：${evidence}${failed.length
        ? `；未通过 ${failed.join('、')}${failedAll.length > failed.length ? `、另 ${failedAll.length - failed.length} 条` : ''}`
        : ''}`,
    ].join('\n')
  }

  async sendGoalMessage(goal, text) {
    const client = this.client
    if (typeof client?.sendText !== 'function') return false
    const config = this.safeConfig().config
    const result = await this.sendGuardedNotice({
      client, goal, goalId: goal?.id, repoId: goal?.repo, channelId: goal?.chatId,
      channelType: config?.octo?.channelType, text: `Superagent: ${text}`, kind: 'goal-message',
    })
    return result.sent === true
  }

  /**
   * §13.6 24h 播报: an active goal that has produced nothing for a day gets one sentence in its group, then stays quiet
   * for another day. It only reports what the ledger already says — no inference, no nagging while a round is running.
   */
  async goalStallReports(now = Math.floor(Date.now() / 1000)) {
    const config = this.safeConfig().config
    const due = await this.goals.stalled(now)
    if (!due.length) return 0
    const client = this.client
    if (typeof client?.sendText !== 'function') return 0
    let sent = 0
    for (const item of due) {
      const goal = item.goal
      const channelId = typeof goal.chatId === 'string' ? goal.chatId : ''
      const hours = Math.max(1, Math.floor(item.idleMs / 3_600_000))
      // §13.2: `phase` is empty outside a round (a goal that is still bootstrapping, or one whose round never started), so
      //「仍停在阶段」read as a missing word. Name the round the ledger does have, or say it never entered one.
      const stage = goal.phase
        ? `仍停在「${phaseLabel(goal.phase)}」阶段`
        : Number(goal.round) > 0 ? `仍停在「第 ${Number(goal.round)} 轮」` : '仍没有进入第 1 轮'
      const result = await this.sendGuardedNotice({
        client, goal, goalId: goal.id, repoId: goal.repo, channelId,
        channelType: config?.octo?.channelType,
        text: `Superagent: 目标 ${goal.id} ${stage}，已 ${hours} 小时无新证据；继续观察`, kind: 'goal-stall',
      })
      if (result.sent === true) {
        await this.goals.markReported(goal.id, now, item.key)
        sent += 1
      }
    }
    return sent
  }

  /**
   * §13.1 line 85 / §13.8 line 208: reaching a hard cap enters `blocked` AND says so in the group. One message per
   * block reason, naming the cap that was hit and the two real levers — 改范围 (raising the cap or narrowing the scope)
   * and 收口归档. The marker is written only after a successful send, so an offline client is retried (throttled) instead
   * of losing the transition message; the unblock branch clears it so the next block of that reason speaks again.
   */
  async goalBlockedNotices() {
    let sent = 0
    const now = Math.floor(Date.now() / 1000)
    for (const goal of this.goals.list()) {
      if (goal.state !== 'blocked') continue
      const reason = goal.blockReason ?? 'blocked'
      // A marker set by the send itself, not the pre-tick state: an offline client used to lose the transition message
      // and never try again. Only a *successful* send silences this reason; a failed one leaves a throttled retry.
      if (goal.blockNotifiedAt && goal.blockNotifiedReason === reason) continue
      const attemptAt = Number(goal.blockNotifyAttemptAt ?? 0)
      if (attemptAt > 0 && now - attemptAt < 60) continue
      if (!['rounds', 'tickets'].includes(reason)) continue
      const cap = reason === 'rounds' ? `轮次硬上限（${goal.maxRounds} 轮）`
        : `工单硬上限（${goal.maxTickets} 张）`
      const text = `目标 ${goal.id} 已停在「等你」：到${cap}仍未达标。要继续，在面板那张目标上改范围（调高上限或缩小范围）；不做了，就收口归档。`
      const result = await this.sendGuardedNotice({
        client: this.client, goal, goalId: goal.id, repoId: goal.repo, channelId: goal.chatId,
        channelType: this.safeConfig().config?.octo?.channelType, text: `Superagent: ${text}`, kind: 'goal-blocked',
      })
      // A rejected route (no chat bound, mismatched repo, chat not allowed) is recorded by the guard: nothing can
      // reach a group, so the throttle must not claim an attempt (that rewrote goals.json every 60s).
      if (result.rejected) continue
      const ok = result.sent === true
      await this.goals.noteBlockNotice(goal.id, { reason, at: now, sent: ok })
      if (ok) sent += 1
    }
    return sent
  }

  async goalTick({ force = false } = {}) {
    const now = Date.now()
    if (!force && now - (this.goalTickAt ?? 0) < 10_000) return { changed: false, skipped: 'throttled' }
    this.goalTickAt = now
    try {
      if (!this.goals.loaded) return { changed: false, skipped: 'unloaded' }
      const ctx = this.goalContext()
      const result = await this.goals.tick(ctx)
      await this.goalBlockedNotices()
      await this.goalStallReports()
      try {
        const config = ctx.config
        for (const goal of this.goals.list()) {
          if (goal.state !== 'active' || goal.stopped) continue
          const repo = configRepos(config).find(item => item.id === goal.repo)
          if (repo?.workflow?.coordination?.enabled !== true) continue
          if (this.coordination.activeForGoal(goal.id)) continue
          await this.ensureGoalCollaboration(goal, config, { source: 'goalTick' })
        }
      } catch (error) { this.log(`goal collaboration ensure failed: ${this.errorText(error)}`) }
      try {
        for (const goal of this.goals.list()) {
          if (!['done', 'blocked'].includes(goal.state) && goal.stopped !== true) continue
          if (goal.state==='done' && goal.workflowRef && configRepos(ctx.config).find(r=>r.id===goal.repo)?.workflow?.execution
            && this.roles.allInstances().some(i=>i.scope?.goalId===goal.id && i.status!=='exited' && Object.values(this.state.tickets??{}).some(t=>t.goalId===goal.id && t.workflow?.execution))) {
            try { await this.archiveExecution(goal); continue } catch(e) { this.log('archive: '+this.errorText(e)) }
          }
          if (!this.coordination.activeForGoal(goal.id)) continue
          await this.syncGoalCollaborationTerminal(goal, { source: 'goalTick' })
        }
      } catch (error) { this.log(`goal collaboration terminal sync failed: ${this.errorText(error)}`) }
      try { await this.collaborationTick() } catch (error) { this.log(`collaboration tick failed: ${this.errorText(error)}`) }
      return result
    } catch (error) {
      this.log(`goal tick failed: ${this.errorText(error)}`)
      return { changed: false, error: this.errorText(error) }
    }
  }

  /**
   * The contract identity a group message was written against: the newest confirm/bind-candidate decision at or
   * before the message time. A verdict typed before a rebind must not authorize the new version (AC-022).
   * @param {any} goal @param {string|number|undefined|null} at
   * @returns {Promise<{revision:number, target:string}|null>}
   */
  async workflowBindingAt(goal, at) {
    if (!goal?.workflowRef) return null
    if (at === undefined || at === null || at === '') return null
    let stamp = ''
    try { stamp = new Date(at).toISOString() } catch { return null }
    if (!Number.isFinite(Date.parse(stamp))) return null
    const store = await this.goals.workflowFor(goal)
    const { records } = await store.listRecords('decision')
    const relevant = records
      .filter(record => (record?.decision === 'confirm' || record?.decision === 'bind-candidate')
        && String(record.at ?? '') <= stamp)
      .sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? '')))
    const latest = relevant.at(-1)
    return latest ? { revision: Number(latest.contractRevision), target: String(latest.target ?? '') } : null
  }

  /** Group §13.6: 目标：/开/停/不对，因为/收到. Returns true when consumed (the message never becomes a candidate). */
  _planIdMatchesRef(id, ref) {
    const normalized = String(id ?? '').trim().toUpperCase()
    const wanted = String(ref ?? '').trim().toUpperCase()
    if (normalized === wanted) return true
    if (/^P-\d+$/.test(wanted)) {
      const match = /^P-0*(\d+)$/.exec(normalized)
      return Boolean(match) && Number(match[1]) === Number(wanted.slice(2))
    }
    return false
  }

  /**
   * Octo 群内计划决定回复：只接受直发命令，身份取自可信来源与当前授权配置；识别出的命令无论结果都不流入 intake。
   * 有效决定走与面板相同的 _submitPlanDecision；回执投递与决定分离（失败不回滚决定）。
   */
  async handlePlanReplyCommand(input, config, client, { dryRun = false } = {}) {
    const parsed = parsePlanReply(input?.text, {
      quoted: input?.quoted, forwarded: input?.forwarded, quote: input?.quote, forward: input?.forward,
      raw: input?.raw, payload: input?.payload, message: input?.message,
    })
    if (!parsed.recognized) return false
    if (dryRun) return true
    const chatId = String(input?.channelId ?? '').trim()
    const channelType = input?.channelType ?? config?.octo?.channelType
    const fromUid = String(input?.fromUid ?? '').trim()
    const messageId = String(input?.messageId ?? input?.eventId ?? input?.msgId ?? '').trim()
    const messageKey = messageId ? `octo:${chatId}:${messageId}` : ''
    const actor = { kind: 'octo-user', id: fromUid, source: 'octo' }
    const reply = async text => {
      await this.notifyReply(client, chatId, channelType, text, { kind: 'plan-reply' }).catch(() => {})
    }
    const audit = async entry => {
      await this.coordination.auditPlanReply({
        source: 'octo', actor, action: parsed.action ?? null,
        requestId: messageKey, messageKey, channelId: chatId, messageId: messageId || null,
        ...entry,
      }).catch(() => {})
    }
    const generic = '未执行：该计划回复未生效。'
    if (!parsed.ok) {
      await audit({ outcome: 'rejected', reasonCode: parsed.code ?? 'plan-reply-invalid', revision: parsed.revision ?? null })
      await reply(parsed.code === 'plan-reply-reason-required'
        ? '未执行：要求修改需填写理由。'
        : parsed.code === 'plan-reply-revision-required'
          ? '未执行：请按通知格式带上修订号（如 r1）直接回复。'
          : '未执行：计划回复不明确或格式无效，请按通知格式直接回复。')
      return true
    }
    const matches = []
    for (const view of this.coordination.listViews()) {
      for (const plan of view.plans ?? []) {
        const hit = parsed.refKind === 'code'
          ? planReplyCodeOf(plan) === parsed.ref
          : this._planIdMatchesRef(plan.id, parsed.ref)
        if (hit) matches.push({ view, plan })
      }
    }
    if (!matches.length) {
      await audit({ outcome: 'rejected', reasonCode: 'unknown-target', revision: parsed.revision ?? null })
      await reply('未执行：计划修订不存在或已失效。')
      return true
    }
    if (matches.length > 1) {
      await audit({ outcome: 'rejected', reasonCode: 'ambiguous-target', revision: parsed.revision ?? null })
      await reply('未执行：匹配到多个计划修订，请在面板操作。')
      return true
    }
    const { view, plan } = matches[0]
    const targetAudit = {
      collaborationId: view.id, planId: plan.id, revision: parsed.revision, action: parsed.action,
    }
    const allowed = config?.octo?.allowAnyHuman === true
      || Boolean(fromUid && (this.notifySettingsOf(config).allowSenderIds.includes(fromUid)
        || (Array.isArray(config?.octo?.allowSenderIds) && config.octo.allowSenderIds.includes(fromUid))))
    if (!fromUid || !allowed) {
      await audit({ ...targetAudit, outcome: 'rejected', reasonCode: 'unauthorized' })
      await reply(generic)
      return true
    }
    const goal = this.goals?.loaded ? this.goals.list().find(item => item.id === view.goalId) : null
    const bound = Boolean(goal && chatId && goal.chatId === chatId)
    const route = bound
      ? resolveNotifyRoute({ goal, goalId: goal.id, config, repoId: goal.repo, channelId: chatId, channelType })
      : { ok: false }
    if (!bound || !route?.ok) {
      await audit({ ...targetAudit, outcome: 'rejected', reasonCode: 'cross-group' })
      await reply(generic)
      return true
    }
    const request = {
      planId: plan.id, revision: parsed.revision,
      replyCode: parsed.refKind === 'code' ? parsed.ref : '', action: parsed.action, reason: parsed.reason ?? '',
      requestId: messageKey, messageKey, messageId: messageId || null, channelId: chatId, channelType,
      actor, source: 'octo',
    }
    try {
      const result = await this._submitPlanDecision(view.id, parsed.action, request)
      const receipt = result.receipt
      if (result.outcome === 'replayed') {
        const text = receipt?.text || planReceiptText(parsed.action, plan)
        await this.sendGuardedNotice({
          client, goal, goalId: goal.id, channelId: chatId, channelType,
          text: `Superagent: ${text}`, kind: 'plan-receipt',
        })
        return true
      }
      if (receipt?.id) {
        if (typeof client?.sendText === 'function') {
          const sent = await this.sendGuardedNotice({
            client, goal, goalId: goal.id, channelId: chatId, channelType,
            text: `Superagent: ${receipt.text}`, kind: 'plan-receipt',
          })
          await this.coordination.markPlanReceipt(view.id, receipt.id, {
            status: sent?.sent ? 'sent' : 'failed',
            error: sent?.error ?? sent?.route?.reason ?? '',
          })
        }
      } else if (receipt?.text) {
        await reply(receipt.text)
      }
      return true
    } catch (error) {
      const code = error?.i18n?.code
      let text = generic
      if (code === 'coordination.plan-already-decided' || code === 'coordination.plan-stale' || code === 'coordination.request-conflict') {
        const decision = error.planDecision
        const label = decision?.action === 'adopt' ? '已采纳'
          : decision?.action === 'revise' ? '已登记修改意见'
            : decision?.action === 'reject' ? '已记录不采纳' : '已处理'
        text = decision
          ? `已处理：该计划修订已由 ${decision.actor?.id ?? '其他入口'} ${label}（${decision.at ?? ''}）。`
          : '已处理：该计划修订已处理。'
      } else if (code === 'coordination.plan-stale-revision' || code === 'coordination.plan-stale-code') {
        text = '未执行：该计划修订已失效。'
      } else if (code === 'coordination.plan-reason-required') {
        text = '未执行：要求修改需填写理由。'
      }
      if (!error?._planAudited) {
        const conflict = code === 'coordination.plan-already-decided' || code === 'coordination.plan-stale'
          || code === 'coordination.request-conflict'
        await audit({ ...targetAudit, outcome: conflict ? 'conflict' : 'rejected', reasonCode: code ?? 'failed' })
      }
      await reply(text)
      return true
    }
  }

  async handleGoalCommand(input, config, client, { dryRun = false } = {}) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return true
    const text = String(input?.text ?? '').trim()
    if (!text) return false
    const chatId = typeof input?.channelId === 'string' ? input.channelId : ''
    const reply = (body) => isCurrent()
      ? this.notifyReply(client, input?.channelId, input?.channelType ?? config?.octo?.channelType, body) : Promise.resolve()
    const allowed = config?.octo?.allowAnyHuman === true
      || Boolean(input?.fromUid && (this.notifySettingsOf(config).allowSenderIds.includes(input.fromUid)
        || (Array.isArray(config?.octo?.allowSenderIds) && config.octo.allowSenderIds.includes(input.fromUid))))
    const authorize = () => { if (!allowed) { void reply('没有操作权限：目标命令只接受 notify.allowSenderIds 里的发送者。'); return false } return true }
    // A legacy short command has no goal identity of its own. Only the unique goal bound to its source may act;
    // the default repository or a recent draft cannot grant access to another chat (product design §3.1.1).
    const sourceGoals = (stopped = false) => this.goals.list().filter(goal => chatId && goal.chatId === chatId
      && goal.state === 'active' && Boolean(goal.stopped) === stopped
      && (!input?.repoId || goal.repo === input.repoId))
    const activeGoal = () => { const matches = sourceGoals(); return matches.length === 1 ? matches[0] : undefined }
    const ambiguous = '当前群有多个匹配目标：请在面板指定目标后操作。'
    const pendingDraft = () => chatId ? this.goals.drafts().find(draft => draft.chatId === chatId
      && (!input?.repoId || draft.repo === input.repoId)) : undefined

    const goalCommand = /^(交付(?:型)?目标|目标)\s*[：:]/.exec(text)
    if (goalCommand || text === '目标') {
      if (dryRun) return true
      if (!authorize()) return true
      const delivery = Boolean(goalCommand && /^交付/.test(goalCommand[1]))
      const body = text.replace(/^(?:交付(?:型)?目标|目标)\s*[：:]?\s*/, '').trim()
      if (!body) { await reply('目标描述不能为空：发「目标：<一句话>」，可带 UC/AC 编号限定范围；规格里没有的新能力发「交付目标：<一句话>」。'); return true }
      const scope = delivery ? [] : this.scopeFromText(body)
      let draft
      try {
        draft = await this.goalDraft({ objective: body, repo: input?.repoId ?? config.defaultRepo, env: 'uat', scope,
          mode: delivery ? 'delivery' : 'loop', chatId: chatId || undefined })
      } catch (error) {
        await reply(`目标草案没生成：${error instanceof Error ? error.message : String(error)}`)
        return true
      }
      await reply(this.goalDraftCard(draft))
      return true
    }
    if (text === '开') {
      if (dryRun) return true
      if (!authorize()) return true
      const pending = pendingDraft()
      if (!pending) {
        // A stopped goal is the other thing「开」 can mean: the stop notice says「要接着走，回「开」」.
        const matches = sourceGoals(true)
        if (matches.length > 1) { await reply(ambiguous); return true }
        const stopped = matches[0]
        if (stopped) {
          input.goalId = stopped.id
          await this.goals.resume(stopped.id)
          await reply(`目标 ${stopped.id} 已恢复：接着第 ${stopped.round} 轮继续；之前被叫停的工单保持停止，需要的话去队列重跑。`)
          return true
        }
        await reply('没有待开始的目标草案：先发「目标：<一句话>」。')
        return true
      }
      try {
        const opened = await this.openGoal({ key: pending.key })
        if (!isCurrent()) return true
        input.goalId = opened.id
        // §13.3: a delivery-mode goal starts in bootstrap, so telling the group「第 1 轮按用例规格收敛」there would be a
        // promise the loop cannot keep until a spec exists.
        const view = this.goals.get(opened.id)
        const tail = view?.specs?.goalLocal === true
          ? '交付型目标：协调 Agent 正在分析需求并生成目标专属验收条件，确认后进入组队、开发、复核、验证与交付。'
          : view?.mode === 'delivery' && view?.phase !== 'bootstrap'
          ? '交付型目标：按合并与部署验收，不逐条核对 AC。'
          : view?.mode === 'delivery' || view?.phase === 'bootstrap'
            ? '先补用例规格：起草工单与群内确认在面板自举页，规格合入后进入第 1 轮。'
            : '第 1 轮按用例规格收敛。'
        // §13.3: `open()` queues a second loop goal in the same repository, so「已开始」would promise a round that starts
        // only when the goal ahead of it finishes.
        await reply(view?.state === 'queued'
          ? `目标 ${opened.id} 已排队：同仓还有一张在收敛的目标，它结束后这张自动开始，第一轮才起算。范围变了发「不对，因为…」。`
          : `目标已开始：${opened.id}。${tail}范围变了发「不对，因为…」。`)
      } catch (error) {
        await reply(`无法开始目标：${error instanceof Error ? error.message : String(error)}`)
      }
      return true
    }
    if (text === '停') {
      if (dryRun) return true
      if (!authorize()) return true
      const active = sourceGoals(), stopped = sourceGoals(true)
      const goal = active.length === 1 ? active[0] : active.length === 0 && stopped.length === 1 ? stopped[0] : undefined
      if (!goal) { await reply(active.length > 1 || stopped.length > 1 ? ambiguous : '当前群没有进行中的目标：请在面板指定目标。'); return true }
      input.goalId = goal.id
      try {
        await this.goals.stop(goal.id, { note: '群指令停止' })
        if (!isCurrent()) return true
        // Same stop as the panel's 叫停: the child Tickets hear it too, and the group learns which ones and what stayed.
        const stoppedIds = await this.stopOpenTickets(goal.id, { note: '群指令停止' })
        if (!isCurrent()) return true
        await this.syncGoalWorkflowStopped(goal.id)
        if (!isCurrent()) return true
        const kept = stoppedIds.map(ticketId => {
          const mr = this.state.tickets?.[ticketId]?.links?.mergeRequest
          return `- ${ticketId}（${mr?.iid ? `MR !${mr.iid} 保留${mr.webUrl ? ` ${mr.webUrl}` : ''}` : 'worktree 保留；还没有 PR'}）`
        })
        await reply(kept.length
          ? `目标 ${goal.id} 已停止，${stoppedIds.length} 张工单已停止/收口：\n${kept.join('\n')}\n要接着走，回「开」；改范围在面板那张目标上。`
          : `目标 ${goal.id} 已停止：工单、worktree、PR 都保留；要接着走，回「开」；改范围在面板那张目标上。`)
      } catch (error) { await reply(`停止失败：${error instanceof Error ? error.message : String(error)}`) }
      return true
    }
    // §13.5 × §13.6: the confirmation card promises「人工 AC N 条：由人在群里确认通过或不通过」, so the group has to be
    // able to do it: `<AC id> 通过 [证据]` / `<AC id> 不通过 <看到什么>`. Without this branch the sentence fell through to
    // intake and became a work Ticket — a promise the card made and nothing kept.
    const verdict = text.match(/^(AC-[A-Za-z0-9]+-\d+)\s*(通过|不通过|未通过)\s*[，,：:]?\s*([\s\S]*)$/i)
    if (verdict) {
      if (dryRun) return true
      if (!authorize()) return true
      const goal = activeGoal()
      const acId = verdict[1].toUpperCase()
      if (!goal) { await reply(sourceGoals().length > 1 ? ambiguous : `当前群没有进行中的目标：${acId} 的判定要发给一个在跑的目标。`); return true }
      const passed = verdict[2] === '通过'
      const note = verdict[3].trim()
      // §13.10 #5: a「不通过」 without what was seen is a verdict the next round cannot act on.
      if (!passed && !note) {
        await reply(`「不通过」要带一句你看到什么：发「${acId} 不通过 <现象或期望>」。`)
        return true
      }
      input.goalId = goal.id
      try {
        // FR-SDLC-008/AC-SDLC-022：群消息绑定它写的时候看到的版本。消息在旧修订/旧候选上写的判定，不能因为
        // 处理后已经换了目标版本就落到新版本上；面板与群命令最终写的是同一种验证记录。
        const binding = await this.workflowBindingAt(goal, input?.at)
        if (!isCurrent()) return true
        const messageId = String(input?.messageId ?? input?.eventId ?? input?.msgId ?? '').trim()
        const chatId = String(input?.channelId ?? input?.chatId ?? goal.chatId ?? '')
        const messageKey = messageId
          ? `octo:${chatId}:${messageId}`
          : `octo:${chatId}:text:${createHash('sha256').update(text.trim()).digest('hex').slice(0, 24)}`
        await this.goals.confirmAc(goal.id, { acId, result: passed ? 'passed' : 'failed', evidence: note || undefined,
          actor: { kind: 'octo', id: String(input?.fromUid ?? 'local-operator') },
          expectedRevision: binding?.revision ?? 0, expectedTarget: binding?.target ?? '',
          requestId: messageKey, messageKey, messageId: messageId || null,
          channelId: chatId || null, channelType: input?.channelType, source: 'octo' })
        await reply(passed
          ? `已记录 ${acId} 通过${note ? `（证据：${note.slice(0, 120)}）` : ''}。`
          : `已记录 ${acId} 未达成：${note.slice(0, 120)}。范围不变，下一轮按这条修。`)
      } catch (error) { await reply(`AC 判定没记下：${error instanceof Error ? error.message : String(error)}`) }
      return true
    }
    const correction = text.match(/^不对\s*[，,]?\s*因为\s*(.+)$/)
    if (correction) {
      if (dryRun) return true
      if (!authorize()) return true
      const goal = activeGoal()
      // §13.3 × §13.5: a stopped goal still takes corrections — its projection advertises `correction.create` (it is how
      // 「不对，因为…」 gets read once the range is fixed) and `addCorrection` only refuses a closed goal. `activeGoal()`
      // skips stopped goals, so without this the sentence fell through to the draft branch and, with no draft pending,
      // became a work Ticket instead of a correction.
      const stoppedMatches = goal ? [] : sourceGoals(true)
      if (sourceGoals().length > 1 || stoppedMatches.length > 1) { await reply(ambiguous); return true }
      const stoppedGoal = stoppedMatches[0]
      // §13.3: before 开 there is no goal yet, but there is a pending card — the correction refines the card and it waits
      // for another 开. Falling through to intake here used to turn「不对，因为…」into a work Ticket.
      if (!goal && !stoppedGoal) {
        const pending = pendingDraft()
        if (!pending) { await reply('当前群没有可纠偏的目标或草案：请先发「目标：<一句话>」或到面板指定目标。'); return true }
        try {
          const updated = await this.goals.noteDraftCorrection(pending.key, correction[1].trim())
          if (!isCurrent()) return true
          const draft = await this.goalDraft({ objective: updated.objective, repo: updated.repo, env: updated.env,
            scope: updated.scope, mode: updated.mode, maxRounds: updated.maxRounds, maxTickets: updated.maxTickets,
            chatId: updated.chatId, corrections: updated.corrections })
          await reply(this.goalDraftCard(draft))
        } catch (error) { await reply(`纠偏失败：${error instanceof Error ? error.message : String(error)}`) }
        return true
      }
      const target = goal ?? stoppedGoal
      input.goalId = target.id
      try {
        const saved = await this.goals.addCorrection(target.id, { text: correction[1].trim(), kind: 'negate' })
        // §13.3: a stopped goal takes corrections, but it has no next round until someone resumes it — promising
        //「下一轮按这个边界收敛」to a stopped goal is the sentence that never happens.
        const tail = target.stopped
          // §13.6 has no「改范围」command: 「开」 is the group's resume, and a range edit is a panel form.
          ? '目标现在没在跑：回「开」恢复，或在面板改范围；之后下一轮按这个边界收敛。'
          : '下一轮按这个边界收敛。'
        await reply(saved?.duplicate
          ? `这条刚才已经记下了：${correction[1].trim().slice(0, 120)}。`
          : `已记下纠偏：${correction[1].trim().slice(0, 120)}。${tail}`)
      } catch (error) { await reply(`纠偏失败：${error instanceof Error ? error.message : String(error)}`) }
      return true
    }
    if (text === '收到') {
      if (dryRun) return true
      // §13.6 收到 acknowledges the confirm card, so it only means something while a goal is running — and only from a
      // sender the group trusts. Otherwise the message is ordinary work chatter and must still reach intake.
      if (sourceGoals().length > 1) { if (authorize()) await reply(ambiguous); return true }
      const goal = activeGoal()
      if (!goal || !authorize()) return false
      input.goalId = goal.id
      await this.goals.addActivity(goal.id, { kind: 'ack', text: '群里已确认收到',
        textI18n: { code: 'engine.activity.ack' } })
      return true
    }
    return false
  }

  /** UC/AC ids typed inside a 目标： message become the draft scope; otherwise goalDraft infers a scope or selects delivery. */
  scopeFromText(text) {
    const acs = [...String(text).matchAll(/\b(AC-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*-\d+)\b/g)].map(match => match[1].toUpperCase())
    const ucs = [...String(text).matchAll(/\b(UC-[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*)\b/g)].map(match => match[1].toUpperCase())
    if (acs.length) return [{ uc: ucs[0] ?? '', acIds: [...new Set(acs)] }]
    return [...new Set(ucs)].map(uc => ({ uc, acIds: [] }))
  }

  /** The confirmation card §13.6 requires: repo/env, UC+AC summary (first 3 + 共N), done conditions, rounds. */
  goalDraftCard(draft) {
    const spec = draft.spec
    const goalLocal = draft.goalLocal === true
    const deliveryNoScope = draft.mode === 'delivery' && !(Array.isArray(draft.scope) && draft.scope.length)
      && Boolean(spec) && spec.level !== 'none' && !spec.error
    const hideRepoTable = deliveryNoScope || goalLocal
    const allAcs = hideRepoTable ? [] : (Array.isArray(spec?.acs) ? spec.acs : [])
    const uses = hideRepoTable ? [] : (Array.isArray(spec?.uses) ? spec.uses : [])
    // The card must describe the drafted scope, not the whole spec file: a message naming one AC opens one AC.
    const wanted = new Set((Array.isArray(draft.scope) ? draft.scope : []).flatMap(entry => entry?.acIds ?? []))
    const scopedRows = Array.isArray(draft.scope) && draft.scope.length ? scopeAcs(spec, draft.scope) : []
    const scopedIds = new Set(scopedRows.map(ac => String(ac?.id ?? '')))
    const acs = wanted.size ? allAcs.filter(ac => wanted.has(ac.id))
      : scopedIds.size ? allAcs.filter(ac => scopedIds.has(String(ac?.id ?? ''))) : allAcs
    const firstThree = acs.slice(0, 3).map(ac => `${ac.id} ${ac.title}`.trim()).join('；')
    // §13.6 必含「UC 名称」: the id alone does not say what the group is agreeing to, and the heading carries the name.
    const ucName = uc => {
      const matched = uses.find(item => String(item?.uc ?? '').toLowerCase() === String(uc).toLowerCase())
      return matched?.title ? `${uc} ${matched.title}` : String(uc)
    }
    const scopedUcs = Array.isArray(draft.scope) && draft.scope.length
      ? draft.scope.map(entry => entry?.uc).filter(Boolean).map(ucName)
      : (Array.isArray(draft.report?.ucs) ? draft.report.ucs.map(item => ucName(item?.uc)) : [])
    const scopeLine = goalLocal
      ? '范围：交付型，不限定现有 UC/AC；协调 Agent 生成目标专属验收条件，现有规格不计入本目标'
      : deliveryNoScope
      ? '范围：交付型，不限定 UC/AC；现有规格不计入本目标，按合并与部署验收'
      : acs.length
        ? `范围：${scopedUcs.length ? `${scopedUcs.slice(0, 3).join('、')} · ` : ''}${firstThree}${acs.length > 3 ? ` 等，共 ${acs.length} 条 AC` : `，共 ${acs.length} 条 AC`}`
        : `范围：${scopedUcs.slice(0, 3).join('、') || '未指定（补齐规格后按整份 AC 表）'}`
    const match = draft.scopeMatch
    const matchLine = !match?.auto ? ''
      : match.hits?.length
        ? `规格匹配：按目标描述选出 ${match.hits.map(hit => `${hit.uc}${hit.title ? ` ${hit.title}` : ''}`).join('、')}。如不沿用这些规格，请在回复「开」前重发「交付目标：原需求」替换草案。`
        : '规格匹配：未找到足够匹配的 UC，按交付型处理（现有 AC 不计入本目标）。如要沿用已有规格，请在回复「开」前重发「目标：UC-编号 原需求」替换草案。'
    const level = hideRepoTable ? '' : spec?.error
      ? `规格解析失败：${spec.error.file} 第 ${spec.error.line} 行 ${spec.error.message}（先自举补规格）`
      : spec?.level === 'complete' ? '规格完整' : `规格待补：${(spec?.gaps ?? []).slice(0, 2).join('；') || '尚未检查'}`
    const conflict = draft.conflicts?.length ? `注意：同仓已有收敛目标 ${draft.conflicts.map(item => item.id).join('、')}，本目标会排队。` : ''
    const methodLine = draft.method
      ? `方法：${draft.method.profile}（${draft.method.mode}）· 风险：${draft.method.risk}${
        draft.method.digest ? ` · digest ${String(draft.method.digest).slice(0, 12)}` : ''}${
        draft.method.allowHighRisk ? ' · 允许高风险自主推进' : ''}`
      : ''
    const specList = Array.isArray(draft.specs) ? draft.specs : []
    const specsLine = specList.length
      ? `SPEC：${specList.slice(0, 3).map(item => `${item.path || item.specId || '未命名'} v${item.version || '-'} ${item.status || '?'} 风险${item.risk || 'L'}`).join('；')}${specList.length > 3 ? ` 等，共 ${specList.length} 份` : ''}`
      : ''
    const checksLine = Array.isArray(draft.checks) && draft.checks.length
      ? `适用检查：${draft.checks.map(item => item.title || item.id || item).join('、')}`
      : ''
    const pendingList = Array.isArray(draft.pending) ? draft.pending : []
    const pendingLine = pendingList.length
      ? `未决/缺口：${pendingList.slice(0, 3).join('；')}${pendingList.length > 3 ? '…' : ''}`
      : ''
    // §13.6: a bootstrap card is not just「规格待补」— it says what happens next, because the group confirms that too:
    // one drafting ticket fills the missing table, the first 12 ACs come back for confirmation, and the same goal
    // starts converging after the merge (a new goal would split the evidence in two).
    const bootstrap = !goalLocal && (spec?.error || spec?.level !== 'complete')
      ? '自举：缺的 AC 表由起草工单补；写出后群里先确认前 12 条 AC，规格合入集成分支后同一目标转收敛（第 1 轮开始，不新建目标）。'
      : ''
    const corrections = Array.isArray(draft.corrections) ? draft.corrections.filter(item => item?.text) : []
    // §13.6: the group card and the panel card are the same confirmation, so they read the same record — the conditions
    // frozen at open, how much a person must confirm, and the automation the executor will run.
    const conditions = (Array.isArray(draft.doneWhen) ? draft.doneWhen : [])
      .filter(item => item?.state !== 'unknown').map(item => item?.label).filter(Boolean)
    const deliveryLine = goalLocal
      ? '交付型：由协调 Agent 分析需求并生成目标专属验收条件，再进入组队、开发、复核、验证与交付'
      : draft.mode === 'delivery' ? '交付型：不逐条核对 AC，按合并与部署验收' : ''
    const manual = hideRepoTable ? 0 : Number(draft.report?.scopedManualCount ?? draft.report?.manualCount ?? 0)
    const auto = draft.auto
    const autoLine = auto?.acceptance === 'pr-ready' ? '合入：人工合并 · 终点：MR 检查通过' : auto ? `合入：${auto.merge ? '执行器绿灯自动合并' : '人工合并'} · 验收：${auto.acceptance === 'merged' ? '合入即算过' : '部署 UAT 后算过'}` : ''
    return [
      `目标草案 ${draft.key}`,
      `仓库：${draft.repoName ?? draft.repo} 环境：${draft.env}`,
      scopeLine,
      matchLine,
      draft.from ? `沿用 ${draft.from} 的范围：那次的证据可参考，结论不继承。` : '',
      conditions.length ? `完成条件：${conditions.join('；')}` : '',
      deliveryLine,
      manual > 0 ? `人工 AC ${manual} 条：由人在群里确认通过或不通过` : '',
      autoLine,
      `预计轮次：${draft.maxRounds} 轮（硬上限），目标共最多 ${draft.maxTickets} 张单`,
      level,
      methodLine,
      specsLine,
      checksLine,
      pendingLine,
      bootstrap,
      conflict,
      corrections.length ? `已记下纠偏：${corrections.map(item => item.text).slice(-3).join('；')}` : '',
      `确认后回复「开」开始；范围不对回复「不对，因为<原因>」。`,
    ].filter(Boolean).join('\n')
  }

  /**
   * Whether the newest action-asking notice for a Ticket has aged past `notify.expireHours`. Past it, group replies
   * would answer a conversation nobody is watching any more, so they are refused with a pointer to the panel. A
   * Ticket with no notice yet (or no expiry stamped) stays answerable.
   */
  expiredNotice(ticketId) {
    const items = this.notify.items.filter(item => item.ticketId === ticketId && item.expiresAt)
    if (!items.length) return undefined
    const newest = items.sort((left, right) => String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')))[0]
    const expires = Date.parse(newest.expiresAt ?? '')
    return Number.isFinite(expires) && expires <= Date.now() ? newest : undefined
  }

  /**
   * One pump: derive, enqueue, claim, post, record. At-most-once is the contract: a send that times out is `unknown`,
   * not retried; a duplicate in the group is never risked automatically. Quiet hours and the per-Ticket gap put a row
   * back to `pending` with a `holdUntil`, so it is posted later rather than dropped.
   */
  async pumpNotifications(options = {}) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    const { config, client, now = new Date() } = /** @type {any} */ (options)
    if (!isCurrent()) return { skipped: 'stopped' }
    const loaded = this.safeConfig()
    const effective = config ?? loaded.config
    if (!effective || !loaded.exists) return { skipped: 'no-config' }
    if (!this.notifyMigrationDone) {
      await this.migrateNotifyRouting().catch(error => this.log(`notify routing migration failed: ${this.errorText(error)}`))
    }
    const settings = this.notifySettingsOf(effective)
    if (!settings.enabled) return { skipped: 'disabled' }
    if (!this.notify.loaded) await this.notify.load()
    if (!isCurrent()) return { skipped: 'stopped' }
    const send = client ?? (await this.ensureClient(loaded).catch(() => undefined))
    if (!isCurrent()) return { skipped: 'stopped' }
    if (typeof send?.sendText !== 'function') return { skipped: 'no-client' }
    const at = now.toISOString()
    const events = this.deriveNotifyEventsAt(effective, at)
    if (!this.notify.baselineAt) {
      // First enable: history is not news. Record the current state as the baseline and post nothing.
      await this.notify.recoverStale(now.getTime())
      if (!isCurrent()) return { skipped: 'stopped' }
      await this.notify.seed(events, { now: at })
      if (!isCurrent()) return { skipped: 'stopped' }
      this.log(`notify: baseline seeded with ${events.length} current state(s), nothing posted`)
      return { seeded: events.length }
    }
    if (!this.notify.dedupeMigrated) {
      // A pre-`seenKeys` file with a baseline: absorb the full derived key set (including history already trimmed from
      // the 500-row ledger) before anything else can save or enqueue, then enqueue sees those keys as known.
      const absorbed = await this.notify.absorbSeen(events, { now: at })
      if (!isCurrent()) return { skipped: 'stopped' }
      this.log(`notify: migrated legacy dedupe baseline with ${absorbed} key(s)`)
    }
    await this.notify.recoverStale(now.getTime())
    if (!isCurrent()) return { skipped: 'stopped' }
    const planned = mergeReminderEvents(events, { seenKeys: this.notify.state.seenKeys,
      seenDecisionKeys: this.notify.state.seenDecisionKeys, types: settings.types })
    await this.notify.enqueue(planned, { types: settings.types, now: at, expireHours: settings.expireHours })
    if (!isCurrent()) return { skipped: 'stopped' }
    const gaps = new Map()
    for (const item of this.notify.items.slice().reverse()) {
      if (item.status !== 'sent' || !item.ticketId || gaps.has(item.ticketId)) continue
      gaps.set(item.ticketId, item.sentAt ?? item.updatedAt)
    }
    const claimed = await this.notify.claimPending({ limit: settings.maxPerPump, now: at })
    let sent = 0
    let failed = 0
    let unknown = 0
    let held = 0
    let rejected = 0
    for (const item of claimed) {
      if (!isCurrent()) return { skipped: 'stopped', sent, failed, unknown, held, rejected }
      if (item.priority !== 'urgent' && item.priority !== 'high' && inQuietHours(settings.silence, now)) {
        await this.notify.hold(item.id, new Date(now.getTime() + 10 * 60_000).toISOString(), { now: at })
        held += 1
        continue
      }
      const lastSent = gaps.get(item.ticketId)
      if (item.ticketId && settings.perTicketSeconds > 0 && lastSent) {
        const readyAt = Date.parse(lastSent) + settings.perTicketSeconds * 1000
        if (Number.isFinite(readyAt) && readyAt > now.getTime()) {
          await this.notify.hold(item.id, new Date(readyAt).toISOString(), { now: at })
          held += 1
          continue
        }
      }
      const ticket = item.ticketId ? this.state.state.tickets?.[item.ticketId] : undefined
      const goal = item.goalId && this.goals?.loaded
        ? this.goals.list().find(entry => String(entry.id) === String(item.goalId)) : undefined
      const route = resolveNotifyRoute({
        goal, goalId: item.goalId, ticket, config: effective,
        repoId: item.repoId ?? ticket?.repoId, channelId: item.channelId, channelType: item.channelType,
      })
      if (!route.ok) {
        await this.notify.markRejected(item.id, { code: route.code, reason: route.reason, ...route.values, at }, { now: at })
        await this.recordNotifyRejection({
          kind: 'notify', ticketId: item.ticketId, goalId: item.goalId,
          repoId: item.repoId ?? ticket?.repoId, channelId: item.channelId,
          code: route.code, reason: route.reason, route,
        })
        rejected += 1
        continue
      }
      try {
        await send.sendText({ channelId: route.channelId, channelType: route.channelType,
          content: renderNotification(item, { lang: resolveNotificationLang(effective), config: effective }) })
      } catch (error) {
        if (!isCurrent()) return { skipped: 'stopped', sent, failed, unknown, held, rejected }
        const message = this.errorText(error)
        // A timeout may or may not have posted; retrying would duplicate it. Only a definitive failure is retryable.
        if (/timeout|timed out|ETIMEDOUT/i.test(message)) {
          await this.notify.markUnknown(item.id, message, { now: at })
          unknown += 1
        } else {
          await this.notify.markFailed(item.id, message, { now: at })
          failed += 1
        }
        continue
      }
      if (!isCurrent()) return { skipped: 'stopped', sent, failed, unknown, held, rejected }
      // A successful external send followed by a failed ledger write is not a definitive send failure. Leave the
      // durable claim as sending/unknown and surface the IO error, rather than inviting a duplicate manual resend.
      await this.notify.markSent(item.id, { now: at })
      sent += 1
    }
    if (!isCurrent()) return { skipped: 'stopped', sent, failed, unknown, held, rejected }
    await this.notify.atomic(state => { state.lastPumpAt = at })
    if (!isCurrent()) return { skipped: 'stopped', sent, failed, unknown, held, rejected }
    this.notifyPumpedAt = now.getTime()
    if (sent || failed || unknown || rejected) {
      this.log(`notify: sent ${sent}, failed ${failed}, unknown ${unknown}, held ${held}, rejected ${rejected}`)
    }
    return { sent, failed, unknown, held, rejected }
  }

  /** Fire-and-forget pump, throttled so a burst of actions posts in one batch instead of racing the poll. */
  kickNotifications() {
    const now = Date.now()
    if (now - this.notifyPumpedAt < 3000) return this.notifyPumpQueue
    this.notifyPumpedAt = now
    this.notifyPumpQueue = this.pumpNotifications().catch(error => {
      this.log(`notify pump failed: ${this.errorText(error)}`)
    })
    return this.notifyPumpQueue
  }

  /** Re-open one failed/unknown row for a manual re-send (the only path that retries a post). */
  async resendNotification(id) {
    if (!this.notify.loaded) await this.notify.load()
    if (!this.notify.find(id)) return undefined
    const changed = await this.notify.resend(id)
    if (changed) this.kickNotifications()
    return changed
  }

  /**
   * Operator bulk cleanup of pending historical notifications (backup + audit; sent/failed untouched).
   * @param {{reason?: string, ids?: string[], operator?: string|null, now?: string}} [input]
   */
  async clearPendingNotifications({ reason, ids, operator, now } = {}) {
    if (!this.notify.loaded) await this.notify.load()
    return this.notify.clearPending({ reason, ids, operator, now })
  }

  /**
   * Consume one group command (`知道了/回答/重试/停止/发布/验收/拒绝/重发 T-XXXXX`). Runs before intake and before the
   * review parser, so a command-shaped message never becomes a new requirement. Unknown codes and forbidden senders
   * still get a reply and are consumed — silence would read as "the bot is down".
   */
  async handleNotifyCommand(input, config, client, { dryRun = false } = {}) {
    const settings = this.notifySettingsOf(config)
    if (!settings.enabled) return false
    const command = parseNotifyCommand(input?.text)
    if (!command) return false
    if (dryRun) return true
    const chatId = String(input?.channelId ?? '')
    const channelType = input?.channelType ?? config.octo?.channelType
    const fromUid = input?.fromUid
    if (!fromUid || !settings.allowSenderIds.includes(fromUid)) {
      await this.notifyReply(client, chatId, channelType, '没有操作权限：请联系管理员把你加入通知操作人。')
      return true
    }
    const resolved = resolveTicketCode(this.state.tickets, command.code)
    if (resolved.invalid) { await this.notifyReply(client, chatId, channelType, '工单号格式不对，应形如 T-ABC23。'); return true }
    if (resolved.missing) {
      await this.notifyReply(client, chatId, channelType, `没找到工单 T-${command.code}（可能已被清理）。`)
      return true
    }
    if (resolved.ambiguous) {
      await this.notifyReply(client, chatId, channelType, `T-${command.code} 对应多张工单，请到面板操作。`)
      return true
    }
    const ticket = resolved.ticket
    const id = ticket.id
    const reply = (body) => this.notifyReply(client, chatId, channelType, body, { ticket, kind: 'ack' })
    try {
      if (command.kind !== 'ack' && command.kind !== 'resend') {
        const stale = this.expiredNotice(id)
        if (stale) {
          const hours = this.notifySettingsOf(config).expireHours
          await reply(
            `T-${command.code} 的通知已超过 ${hours} 小时回复有效期，请到面板处理。`)
          return true
        }
      }
      if (command.kind === 'ack') {
        // Silent this Ticket's derived nags; a fresh run/MR gets a fresh key and will speak again.
        await this.notify.atomic(state => {
          for (const item of state.items) {
            if (item.ticketId === id && item.status === 'pending') item.status = 'dropped'
          }
        })
        await reply( `已确认 T-${command.code}。`)
        return true
      }
      if (command.kind === 'answer') {
        if (ticket.status !== 'awaiting-answer') {
          await reply( `T-${command.code} 当前没有待回答的问题。`)
          return true
        }
        await answerTicket({ engine: this, ticketId: id, answer: command.text, log: this.log, deps: this.deps })
        await reply( `回答已收到，T-${command.code} 继续执行。`)
        this.kickNotifications()
        return true
      }
      if (command.kind === 'retry') {
        if (ticket.status === 'gate-blocked') {
          await resumeTicket({ engine: this, ticketId: id, action: 'retry', note: '群内重试', log: this.log, deps: this.deps })
        } else {
          await resumeInterruptedTicket({ engine: this, ticketId: id, log: this.log, deps: this.deps })
        }
        await reply( `已重新执行 T-${command.code}。`)
        this.kickNotifications()
        return true
      }
      if (command.kind === 'stop') {
        const outcome = await this.requestStop(id, { by: 'group', note: '群内停止' })
        if (outcome?.invalid) await reply( outcome.invalid)
        else await reply( `已请求停止 T-${command.code}。`)
        return true
      }
      if (command.kind === 'publish') {
        await publishTicket({ ctx: this.ctx, engine: this, ticketId: id, commitMessage: `群内发布 ${command.code}`,
          log: this.log, deps: this.deps })
        await reply( `已发布 T-${command.code}。`)
        this.kickNotifications()
        return true
      }
      if (command.kind === 'accept' || command.kind === 'reject') {
        const outcome = await this.acceptTicket({ ticketId: id, ok: command.kind === 'accept',
          note: command.kind === 'accept' ? '群内验收' : command.text })
        if (outcome?.missing) await reply( `没找到工单 T-${command.code}。`)
        else if (outcome?.invalid) await reply( outcome.invalid)
        else await reply( command.kind === 'accept'
          ? `已验收 T-${command.code}。` : `已记录验收不通过：T-${command.code}。`)
        this.kickNotifications()
        return true
      }
      if (command.kind === 'resend') {
        const failedRow = this.notify.items.filter(item => item.ticketId === id
          && ['failed', 'unknown', 'dropped'].includes(item.status)).at(-1)
        if (!failedRow) {
          await reply( `T-${command.code} 没有可重发的通知。`)
          return true
        }
        await this.notify.resend(failedRow.id)
        await reply( `已重发 T-${command.code} 的通知。`)
        this.kickNotifications()
        return true
      }
    } catch (error) {
      await reply( `操作失败：${this.errorText(error).slice(0, 300)}`)
    }
    return true
  }

  // ---------------------------------------------------------------------------
  // Evaluation review prompts (group confirmation loop). Pure text/label helpers live in reviews.js.
  // ---------------------------------------------------------------------------

  /**
   * The single truth for the review switch: an explicit `notify.types.review` wins, otherwise the legacy
   * `review.enabled`. The settings payload and the poll both read it here so they cannot disagree (1.5.26).
   */
  reviewEnabledOf(config) {
    const types = config?.notify?.types
    return types && typeof types.review === 'boolean' ? types.review : config?.review?.enabled === true
  }

  reviewSettingsOf(config) {
    const review = config?.review ?? {}
    return {
      enabled: this.reviewEnabledOf(config),
      allowSenderIds: Array.isArray(review.allowSenderIds)
        ? review.allowSenderIds.filter(id => typeof id === 'string' && id) : [],
      expireHours: this.notifySettingsOf(config).expireHours,
    }
  }

  /** Review counts for the status surface (derived from the persisted review rows). */
  reviewCounts(state = this.state?.state) {
    const reviews = Object.values(state?.reviews ?? {})
    const counts = { total: reviews.length, pending: 0, sent: 0, answered: 0, expired: 0, failed: 0 }
    for (const review of reviews) if (counts[review.status] !== undefined) counts[review.status] += 1
    return counts
  }

  /** One review row for an evaluated decision (undefined when the scope skips it). */
  reviewRecordOf(built, config, settings, code, now = new Date()) {
    const decision = built?.decision
    const trigger = built?.trigger
    if (!decision || !trigger) return undefined
    const reasonCodes = (Array.isArray(decision.reason) ? decision.reason : []).map(item => item?.code).filter(Boolean)
    const record = {
      id: recordId('rev'),
      code,
      status: 'pending',
      decisionId: decision.id,
      signalId: decision.signalId ?? trigger.signalId,
      triggerId: trigger.id,
      ...(decision.ticketId ? { ticketId: decision.ticketId } : {}),
      chatId: trigger.channel?.address?.channelId ?? '',
      channelType: trigger.channel?.address?.channelType ?? config.octo?.channelType,
      textPreview: preview(trigger.text ?? '', 90),
      ruleKind: decision.kind,
      ruleCodes: reasonCodes,
      ...(decision.model ? { model: decision.model } : {}),
      ...(decision.model?.verdict ? { modelVerdict: decision.model.verdict } : {}),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + settings.expireHours * 3600_000).toISOString(),
    }
    if (!record.chatId) return undefined
    return record
  }

  /** Persist new reviews and expire stale ones inside the poll's atomic write. */
  queueReviews(doc, records, now = new Date()) {
    if (!Array.isArray(records) || !records.length) return
    doc.reviews = doc.reviews ?? {}
    for (const record of records) doc.reviews[record.id] = record
    const nowMs = now.getTime()
    for (const review of Object.values(doc.reviews)) {
      if (review.status !== 'pending' && review.status !== 'sent') continue
      const expires = Date.parse(review.expiresAt ?? '')
      if (Number.isFinite(expires) && expires <= nowMs) review.status = 'expired'
    }
  }

  /** Send one prompt per review and persist sent/failed; never throws into the poll. */
  async sendReviewPrompts(records, client, config) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    const updates = []
    const counts = () => ({ sent: updates.filter(update => update.status === 'sent').length,
      failed: updates.filter(update => update.status === 'failed').length })
    const stopped = () => ({ ...counts(), stopped: true })
    if (!isCurrent()) return stopped()
    if (!Array.isArray(records) || !records.length) return { sent: 0, failed: 0 }
    if (typeof client?.sendText !== 'function') {
      let failed = 0
      try {
        await this.state.atomic((doc) => {
          if (!isCurrent()) throw new Error('engine is stopped')
          doc.reviews = doc.reviews ?? {}
          for (const record of records) if (doc.reviews[record.id] && !['answered', 'expired'].includes(doc.reviews[record.id].status)) {
            doc.reviews[record.id] = { ...doc.reviews[record.id], status: 'failed', error: 'octo client unavailable' }
            failed++
          }
        })
      } catch (error) { if (!isCurrent()) return stopped(); throw error }
      return isCurrent() ? { sent: 0, failed } : stopped()
    }
    for (const record of records) {
      if (!isCurrent()) return stopped()
      if (['answered', 'expired'].includes(this.state.state.reviews?.[record.id]?.status)) continue
      const ticket = record.ticketId ? this.state.state.tickets?.[record.ticketId] : undefined
      const result = await this.sendGuardedNotice({
        client, record, ticket, goalId: ticket?.goalId ?? record.goalId, repoId: ticket?.repoId,
        channelId: record.chatId, channelType: record.channelType ?? config.octo?.channelType,
        text: reviewNotification(record, config), kind: 'review',
      })
      if (result.sent) {
        updates.push({ id: record.id, status: 'sent', sentAt: new Date().toISOString() })
      } else {
        updates.push({ id: record.id, status: 'failed',
          error: String(result.route?.reason ?? result.error ?? 'send rejected').slice(0, 300) })
        this.log(`review ${record.code} send failed: ${result.route?.reason ?? result.error ?? 'rejected'}`)
      }
      if (!isCurrent()) return stopped()
    }
    try {
      await this.state.atomic((doc) => {
        if (!isCurrent()) throw new Error('engine is stopped')
        doc.reviews = doc.reviews ?? {}
        for (const update of updates) {
          if (doc.reviews[update.id] && !['answered', 'expired'].includes(doc.reviews[update.id].status)) {
            doc.reviews[update.id] = { ...doc.reviews[update.id], ...update }
          }
        }
      })
    } catch (error) { if (!isCurrent()) return stopped(); throw error }
    return isCurrent() ? counts() : stopped()
  }

  /** One short confirmation message back to the group; failures are only logged. */
  async sendReviewAck(record, answer, outcome, client, config) {
    if (this.disposed) return
    if (typeof client?.sendText !== 'function') return
    const ticket = record.ticketId ? this.state.state.tickets?.[record.ticketId] : undefined
    await this.sendGuardedNotice({
      client, ticket, goalId: ticket?.goalId ?? record.goalId, repoId: ticket?.repoId,
      channelId: record.chatId, channelType: record.channelType ?? config.octo?.channelType,
      text: reviewAck(record, answer, outcome), kind: 'review-ack',
    })
  }

  /**
   * Match one incoming message as an operator answer. A command-shaped message is always consumed (answered or
   * denied) so it can never become a new candidate/Ticket. → true when consumed.
   */
  async handleReviewCommand(input, config, client) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return true
    const settings = this.reviewSettingsOf(config)
    if (!settings.enabled) return false
    const command = parseReviewCommand(input?.text)
    if (!command) return false
    const chatId = String(input?.channelId ?? '')
    const fromUid = input?.fromUid
    const record = Object.values(this.state.state.reviews ?? {}).find(review => review.code === command.code
      && review.chatId === chatId && review.status !== 'answered' && review.status !== 'expired')
    if (!fromUid || !settings.allowSenderIds.includes(fromUid)) {
      if (record) await this.sendReviewAck(record, command.answer, { blocked: 'not-allowed' }, client, config)
      return true
    }
    if (!record) {
      // Unknown/foreign code: still consume the message, but tell the operator instead of staying silent.
      if (typeof client?.sendText === 'function') {
        await this.sendGuardedNotice({ client, channelId: chatId, channelType: config.octo?.channelType,
          text: `Superagent: 没找到可回复的评估 #${command.code}（可能已过期或不属于本群）`, kind: 'review-ack' })
      }
      return true
    }
    if (!reviewAnswerable(record)) {
      await this.sendReviewAck(record, command.answer, { blocked: 'expired' }, client, config)
      return true
    }
    const outcome = await this.applyReviewAnswer(record, command.answer, fromUid, config)
    if (!isCurrent() || outcome?.skipped) return true
    const fresh = this.safeConfig()
    const currentSettings = this.reviewSettingsOf(fresh.config)
    if (!fresh.exists || fresh.error || !currentSettings.enabled || !currentSettings.allowSenderIds.includes(fromUid)) return true
    await this.sendReviewAck(record, command.answer, outcome, client, fresh.config)
    return true
  }

  /** Apply one operator answer: replay a vetoed signal, start/dismiss a queued Ticket, record the signal label. */
  async applyReviewAnswer(record, answer, by, config) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return { skipped: 'stopped' }
    try {
      const reviewId = record.id
      const identityOf = row => JSON.stringify([row?.id, row?.code, row?.chatId, row?.channelType,
        row?.decisionId, row?.signalId, row?.ticketId])
      const identity = identityOf(record)
      let ownAnswerAt
      const currentReview = () => {
        const current = this.state.state.reviews?.[reviewId]
        const ownAnswer = ownAnswerAt && current?.status === 'answered' && current.answerAt === ownAnswerAt
          && current.answer === answer && current.answeredBy === by
        if (identityOf(current) !== identity || (!ownAnswer && !reviewAnswerable(current))) return null
        const fresh = this.safeConfig()
        const settings = this.reviewSettingsOf(fresh.config)
        if (!fresh.exists || fresh.error || !settings.enabled || !settings.allowSenderIds.includes(by)) return null
        return fresh.config
      }
      const changed = () => ({ skipped: 'review-changed' })
      if (!currentReview()) return changed()
      const decision = this.state.decisions?.[record.decisionId]
      const ticket = record.ticketId ? this.state.tickets?.[record.ticketId] : undefined
      /** @type {any} */
      const outcome = { ...(record.ticketId ? { ticketId: record.ticketId } : {}) }
      let label
      if (decision) {
        if (answer === 'accept') {
          if (decision.kind === 'ignore') {
            // Rules-only replay is the manual override for a model veto; a rule hard gate still blocks (safety first).
            const replay = /** @type {any} */ (record.signalId ? await this.replaySignal(record.signalId) : undefined)
            if (!isCurrent()) return { skipped: 'stopped' }
            if (!currentReview()) return changed()
            if (replay?.decision?.kind === 'accept' && replay.ticket) {
              outcome.ticketId = replay.ticket.id
              // The replay is rules-only, so an accept means the high-risk hard gate passed. The operator's explicit
              // 接单 starts the rebuilt Ticket the same way accepting a queued one does: executor.enabled is the gate,
              // autoRun is not (that only controls automatic dispatch of new Tickets).
              if (['queued', 'ready'].includes(replay.ticket.status) && currentReview()?.executor?.enabled === true) {
                outcome.started = true
                void this.autoExecute([replay.ticket.id]).catch(error =>
                  this.log(`review replay run ${replay.ticket.id} failed: ${this.errorText(error)}`))
              } else outcome.started = false
            } else outcome.blocked = 'high-risk'
          } else if (ticket) {
            if (['queued', 'ready'].includes(ticket.status) && currentReview()?.executor?.enabled === true) {
              outcome.started = true
              // The operator explicitly accepted: run it now even though executor.autoRun is off (that is the gate).
              void this.autoExecute([ticket.id]).catch(error => this.log(`review run ${ticket.id} failed: ${this.errorText(error)}`))
            } else outcome.recordedOnly = true
          } else outcome.recordedOnly = true
        } else if (ticket && ['queued', 'ready', 'failed', 'ci-failed', 'deploy-failed'].includes(ticket.status)) {
          const dismissed = await this.dismissTicket({ ticketId: ticket.id, note: `operated by review ${record.code}` })
          if (!isCurrent()) return { skipped: 'stopped' }
          if (!currentReview()) return changed()
          if (dismissed?.cleanupFailed) outcome.blocked = 'cleanup'
          else outcome.dismissed = true
        } else if (ticket) outcome.blocked = 'running'
        else outcome.recordedOnly = true
        label = reviewLabelOf(decision.kind, answer)
      }
      const at = new Date().toISOString()
      const humanOutcome = outcome.blocked ?? (outcome.started ? 'started' : outcome.dismissed ? 'dismissed' : 'recorded')
      await this.state.atomic((doc) => {
        if (!isCurrent()) throw new Error('engine lifetime ended before action persistence')
        if (!currentReview()) throw Object.assign(new Error('review changed before answer persistence'), { code: 'review-changed' })
        doc.reviews = doc.reviews ?? {}
        if (doc.reviews[record.id]) {
          doc.reviews[record.id] = { ...doc.reviews[record.id], status: 'answered', answer, answerAt: at,
            answeredBy: by, outcome: { ...outcome, kind: humanOutcome } }
        }
        if (doc.decisions?.[record.decisionId]) {
          doc.decisions[record.decisionId] = { ...doc.decisions[record.decisionId],
            humanReview: { code: record.code, answer, by, at, outcome: humanOutcome, ...(label ? { label } : {}) } }
        }
      })
      if (!isCurrent()) return { skipped: 'stopped' }
      ownAnswerAt = at
      if (!currentReview()) return changed()
      if (label && record.signalId) {
        try { await this.labelSignal(record.signalId, { label, note: `review ${record.code}: ${answer}` }) }
        catch (error) { this.log(`review label failed: ${this.errorText(error)}`) }
        if (!isCurrent()) return { skipped: 'stopped' }
        if (!currentReview()) return changed()
        outcome.reviewed = label
      }
      try { await this.refreshInbox() } catch { /* best effort */ }
      if (!isCurrent()) return { skipped: 'stopped' }
      if (!currentReview()) return changed()
      return outcome
    } catch (error) {
      if (!isCurrent()) return { skipped: 'stopped' }
      if (error?.code === 'review-changed') return { skipped: 'review-changed' }
      throw error
    }
  }

  /**
   * Close the hole between the stored cursor and the oldest message of a "newest window" batch.
   *
   * `message sync` has no cursor of its own: it answers with the newest `limit` messages, so a channel that gained more
   * than `limit` messages since the last poll (an overnight mention storm, a poll gap after a long shutdown) would be
   * jumped over when the engine stored `maxSeq` as the new cursor — every skipped message silently never read. The CLI
   * accepts an explicit sequence window, so the missing range is read in one extra call; when that call still comes
   * back full (more than `limit` messages missing) or fails, the gap is returned for the caller to report.
   * → { messages, gap?: { chatId, from, to, reason? } }
   */
  async fillSyncGap({ client, chatId, config, messages, baseline, previous }) {
    const limit = config.octo.syncLimit
    const oldest = messages.length ? messages[0].messageSeq : undefined
    // Only a full batch can hide older messages, and the cursor has to exist before there is anything to miss.
    if (previous === undefined || oldest === undefined || messages.length < limit) return { messages }
    const from = baseline + 1
    const to = oldest - 1
    if (to < from) return { messages }
    let filled = []
    try {
      const batch = await client.syncMessages({ channelId: chatId, channelType: config.octo.channelType, limit,
        fromSeq: from, toSeq: to })
      filled = (batch.messages ?? []).filter(message => Number.isFinite(message.messageSeq)
        && message.messageSeq >= from && message.messageSeq <= to)
        .sort((left, right) => left.messageSeq - right.messageSeq)
    } catch (error) {
      return { messages, gap: { chatId, from, to,
        reason: `range read failed: ${error instanceof Error ? error.message : String(error)}` } }
    }
    const seen = new Set()
    const merged = [...filled, ...messages].filter(message => seen.has(message.messageSeq) ? false : seen.add(message.messageSeq))
    merged.sort((left, right) => left.messageSeq - right.messageSeq)
    // Still full at the far end: more than one batch was waiting, so the rest stays unread and must be said out loud
    // rather than counted as a clean poll.
    if (filled.length >= limit && merged[0].messageSeq > from) {
      return { messages: merged, filled: filled.length, gap: { chatId, from, to: merged[0].messageSeq - 1 } }
    }
    return { messages: merged, filled: filled.length }
  }

  /** Group message-sync intake: newest window per watched chat, deduped by message_seq. */
  async pollSync(loaded, { dryRun = false } = {}) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    /** @type {any} */
    let result
    let persisted = false
    const stopped = () => ({ mode: 'sync', dryRun, ...result, error: 'engine is stopped',
      ...(!persisted ? { accepted: [], ignored: [], acked: 0 } : {}) })
    // A stopped engine (plugin reload) must not poll: its stores are closed, so the round could only compete with the
    // engine that replaced it while producing results nothing will persist.
    if (this.disposed) return { error: 'engine is stopped', dryRun, mode: 'sync' }
    const config = loaded.config
    if (!loaded.exists) return { error: 'live.json not found', dryRun, mode: 'sync' }
    if (!dryRun && !config.enabled) return { error: 'live.json enabled=false', dryRun, mode: 'sync' }
    // The same guard runs for dry runs: "Check for new messages" must not report a healthy intake while a live
    // poll would be refused for the same configuration.
    if (config.octo.allowSenderIds.length === 0 && config.octo.allowAnyHuman !== true) {
      return { error: 'octo.allowSenderIds must list the humans allowed to trigger work, or octo.allowAnyHuman must be true', dryRun, mode: 'sync' }
    }
    const client = await this.ensureClient(loaded)
    if (!isCurrent()) return stopped()
    if (!client) return { error: 'Octo token is not configured', dryRun, mode: 'sync' }

    result = { mode: 'sync', dryRun, fetched: 0, accepted: [], ignored: [], skipped: [], initialized: [],
      cursors: {}, gaps: [] }
    const records = []
    const signalOutcomes = []
    const mode = config.eval?.mode ?? 'rules'
    const hybrid = mode === 'hybrid'
    const judgeInfo = hybrid ? this.judgeFor(loaded) : {}
    if (hybrid && !judgeInfo.judge && this.judgeDisabledReason !== judgeInfo.reason) {
      this.judgeDisabledReason = judgeInfo.reason
      this.log(`hybrid judge disabled, falling back to rules: ${judgeInfo.reason}`)
    }
    const budget = { left: hybrid ? (Number.isFinite(config.eval?.decision?.maxPerPoll)
      ? Math.max(0, config.eval.decision.maxPerPoll) : 10) : 0 }
    const hybridResult = { judged: 0, ignored: 0, fallbacks: 0 }
    const reviewSettings = this.reviewSettingsOf(config)
    const reviewMode = reviewSettings.enabled && !dryRun
    const reviewQueue = []
    const reviewResult = { asked: 0, sent: 0, failed: 0, answered: 0 }
    const cursors = { ...(this.state.state.channelCursors ?? {}) }
    for (const chatId of config.octo.watchChatIds) {
      if (!isCurrent()) return stopped()
      let batch
      try { batch = await client.syncMessages({ channelId: chatId, channelType: config.octo.channelType, limit: config.octo.syncLimit }) }
      catch (error) {
        result.error = error instanceof Error ? error.message : String(error)
        this.log(`sync ${chatId} failed: ${result.error}`)
        continue
      }
      if (!isCurrent()) return stopped()
      let messages = (batch.messages ?? []).filter(message => Number.isFinite(message.messageSeq))
        .sort((left, right) => left.messageSeq - right.messageSeq)
      result.fetched += messages.length
      const maxSeq = messages.length ? messages.at(-1).messageSeq : undefined
      const previous = cursors[chatId]
      if (previous === undefined && !config.octo.backfill) {
        // First sight of this chat: remember where it is now instead of replaying its history.
        if (maxSeq !== undefined) cursors[chatId] = maxSeq
        result.initialized.push({ chatId, cursor: maxSeq ?? 0 })
        result.cursors[chatId] = cursors[chatId] ?? 0
        continue
      }
      const baseline = previous ?? 0
      // A full batch is the backend saying "this is only the newest window": the range between our cursor and the
      // oldest message in it was never read by this engine. Fetch that range explicitly before the cursor jumps over
      // it, and report whatever still cannot be read instead of letting the messages vanish (see fillSyncGap).
      const closed = await this.fillSyncGap({ client, chatId, config, messages, baseline, previous })
      if (!isCurrent()) return stopped()
      messages = closed.messages
      result.fetched += closed.filled ?? 0
      if (closed.gap) {
        result.gaps.push(closed.gap)
        this.log(`sync ${chatId} gap ${closed.gap.from}-${closed.gap.to}${closed.gap.reason ? ` (${closed.gap.reason})` : ''}`)
      }
      // The cursor may only advance past messages that were actually evaluated: a failed judgement or a backfill
      // that could not close the hole leaves the next poll re-reading from there instead of dropping them forever.
      let firstFailed
      for (const message of messages) {
        if (!isCurrent()) return stopped()
        if (message.messageSeq <= baseline) continue
        const candidate = /** @type {any} */ (candidateOfSync(message, config))
        // A consumed command stays consumed: a cursor held back by a later failure re-reads this message, and running
        // 收到/目标： twice would double the activity the group already saw.
        const consumed = dryRun ? undefined : await this.existingSignalFor(candidate, message)
        if (!isCurrent()) return stopped()
        if (consumed && TERMINAL_SIGNAL_STATUSES.includes(consumed.status)) {
          result.skipped.push({ seq: message.messageSeq, reason: 'already-processed' })
          continue
        }
        // Operator answers are consumed before intake: a command-shaped message must never become a candidate/Ticket.
        // Notification commands go first: `T-` codes are not review codes, and a consumed message must not fall through.
        if (!candidate.skip && await this.handleOperatorCommand(candidate, config, client, { dryRun })) {
          if (!isCurrent()) return stopped()
          if (!dryRun) await this.recordCommandSignal(candidate, 'sync', message)
          else result.skipped.push({ seq: message.messageSeq, reason: 'command-preview' })
          continue
        }
        if (!isCurrent()) return stopped()
        if (reviewMode && !candidate.skip) {
          const answered = await this.handleReviewCommand(candidate, config, client)
          if (answered) {
            reviewResult.answered += 1
            if (!isCurrent()) return stopped()
            if (!dryRun) await this.recordCommandSignal(candidate, 'sync', message)
            continue
          }
        }
        // P1 §2.2: every candidate is recorded first — including the ones the filters are about to drop.
        const signal = dryRun ? undefined : await this.recordSignalSafely(candidate, 'sync', message)
        if (!isCurrent()) return stopped()
        // The cursor stops at a failed message, so everything after it is fetched again next poll. Those messages were
        // already judged and stored: re-judging one built a second Ticket, so a terminal signal is reused as is.
        if (signal && TERMINAL_SIGNAL_STATUSES.includes(signal.status)) {
          result.skipped.push({ seq: message.messageSeq, reason: 'already-processed' })
          continue
        }
        if (candidate.skip) { result.skipped.push({ seq: message.messageSeq, reason: candidate.skip }); continue }
        if (signal) candidate.signalId = signal.id
        let evaluation
        /** @type {any} */
        let built
        try {
          const outcome = await this.evaluateForIntake(candidate, config, judgeInfo.judge, budget)
          if (!isCurrent()) return stopped()
          evaluation = outcome.evaluation
          built = buildRecords(candidate, evaluation, config, candidate.threadTitle)
          if (outcome.model) {
            built.decision = { ...built.decision, model: outcome.model, evalMode: 'hybrid',
              ...(outcome.model.status === 'ok' ? { actorKind: 'hybrid' } : {}) }
            if (outcome.model.status === 'ok') hybridResult.judged += 1
            if (outcome.modelDecision && outcome.modelDecision !== 'accept') hybridResult.ignored += 1
            if (outcome.fallback) hybridResult.fallbacks += 1
          } else if (outcome.fallback) hybridResult.fallbacks += 1
        } catch (error) {
          if (!isCurrent()) return stopped()
          if (!dryRun) await this.failSignalSafely(signal, error)
          if (firstFailed === undefined) firstFailed = message.messageSeq
          result.failed = [...(result.failed ?? []), { seq: message.messageSeq, error: error instanceof Error ? error.message : String(error) }]
          this.log(`sync ${chatId} message ${message.messageSeq} failed: ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        if (reviewMode) {
          const taken = new Set(Object.values(this.state.state.reviews ?? {}).map(item => item.code))
          for (const queued of reviewQueue) taken.add(queued.code)
          const record = this.reviewRecordOf(built, config, reviewSettings, newReviewCode(taken))
          if (record) reviewQueue.push(record)
        }
        records.push(built)
        if (signal) signalOutcomes.push({ signal, evaluation, built })
        if (evaluation.kind === 'accept') {
          result.accepted.push({ seq: message.messageSeq, sender: candidate.fromUid, title: candidate.text.slice(0, 80),
            ticketId: built.ticket?.id })
        } else result.ignored.push({ seq: message.messageSeq, sender: candidate.fromUid, reason: evaluation.reason })
      }
      let next = maxSeq
      if (closed.gap) next = Math.min(next ?? closed.gap.from - 1, closed.gap.from - 1)
      if (firstFailed !== undefined) next = Math.min(next ?? firstFailed - 1, firstFailed - 1)
      if (next !== undefined) cursors[chatId] = Math.max(baseline, next)
      result.cursors[chatId] = cursors[chatId] ?? baseline
    }

    // Shadow mode asks the decision model only after the rules have finished judging every message of this poll;
    // hybrid mode already asked per accepted candidate inside the loop (attachShadow is a no-op there).
    if (!isCurrent()) return stopped()
    const shadow = dryRun ? { judged: 0, failed: 0, skipped: 0, reason: 'dry-run' } : await this.attachShadow(records, loaded)
    if (!isCurrent()) return stopped()
    result.shadow = shadow
    if (hybrid) result.hybrid = hybridResult

    if (dryRun) {
      this.lastStatus = { phase: 'dry-run', mode: 'sync', at: new Date().toISOString(), ...syncCounts(result), shadow: shadow.judged,
        ...(hybrid ? { hybrid: hybridResult.judged } : {}) }
      return result
    }
    // Context-only messages are consumed by the accepted Ticket. This must run on the persisting path only: doing it
    // before the dry-run return marked decisions as used in memory without writing any Ticket, so a later real poll in
    // the same process silently lost that context.
    for (const record of records) {
      if (record.ticket && repoAcceptsWork(config, record.ticket.repoId)) this.attachContext(records, record)
    }
    if (!isCurrent()) return stopped()
    await this.state.atomic((doc) => {
      if (!isCurrent()) throw new Error('engine is stopped')
      // Drop cursors of chats that are no longer watched, so switching groups does not leave stale cursors behind.
      doc.channelCursors = Object.fromEntries(Object.entries({ ...(doc.channelCursors ?? {}), ...cursors })
        .filter(([chat]) => config.octo.watchChatIds.includes(chat)))
      absorb(doc, records.filter(record => !record.ticket || repoAcceptsWork(config, record.ticket.repoId)))
      this.queueReviews(doc, reviewQueue)
      doc.lastPollAt = new Date().toISOString()
      doc.lastError = undefined
      // Count only messages newer than the cursor; `fetched` repeats the newest window on every poll.
      // A cursor hold re-fetches the same messages, and they come back as "already-processed" skips; counting them as
    // received inflated the counter on every retry of a failed message (review H23).
    doc.events.received += result.accepted.length + result.ignored.length
      + result.skipped.length - refetchedCount(result.skipped)
      doc.events.accepted += result.accepted.length
      doc.events.ignored += result.ignored.length
      doc.sources.octo = { state: result.error ? 'error' : 'ready', ...(result.error ? { detail: result.error } : {}),
        at: doc.lastPollAt }
    })
    persisted = true
    if (!isCurrent()) return stopped()
    // Publish signal receipts only after the Ticket/cursor is confirmed. A failed receipt can be deduped from Root.
    for (const { signal, evaluation, built } of signalOutcomes) {
      if (!isCurrent()) return stopped()
      await this.recordSignalOutcomeSafely(signal, evaluation, built)
    }
    if (!isCurrent()) return stopped()
    if (reviewMode && reviewQueue.length) {
      const notice = await this.sendReviewPrompts(reviewQueue, client, config)
      if (!isCurrent()) return stopped()
      reviewResult.asked = reviewQueue.length
      reviewResult.sent = notice.sent
      reviewResult.failed = notice.failed
    }
    if (reviewMode) result.reviews = reviewResult
    // Derive and post after the poll's own atomic write, so a notification never describes a half-saved document.
    if (this.notifySettingsOf(config).enabled) this.kickNotifications()
    this.lastStatus = { phase: result.error ? 'error' : 'ok', mode: 'sync', at: new Date().toISOString(), ...syncCounts(result),
      ...(result.gaps.length ? { gaps: result.gaps.length } : {}),
      shadow: shadow.judged, ...(shadow.skipped ? { shadowSkipped: shadow.skipped } : {}),
      ...(hybrid ? { hybrid: hybridResult.judged, hybridIgnored: hybridResult.ignored } : {}),
      ...(reviewMode ? { reviews: reviewResult.asked } : {}) }
    if (result.accepted.length || result.ignored.length) {
      this.log(`sync poll: fetched ${result.fetched}, accepted ${result.accepted.length}, ignored ${result.ignored.length}`)
    }
    if (config.executor.enabled && config.executor.autoRun && config.paused !== true && config.pausedDispatch !== true) {
      const ids = result.accepted.map(item => item.ticketId).filter(Boolean)
      // `autoExecute` catches per-Ticket, but reading the config or importing the executor can still throw: an
      // unhandled rejection here would take the whole host process down, so the queue value must always be handled.
      if (ids.length) this.dispatchQueue = this.autoExecute(ids)
        .catch(error => this.log(`auto-run batch failed: ${this.errorText(error)}`))
    }
    return result
  }

  /** Bot event-queue intake (kept for deployments whose events carry channel fields). */
  async pollEvents(loaded, { dryRun = false } = {}) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    /** @type {any} */
    let result
    let persisted = false
    const stopped = () => ({ mode: 'events', dryRun, ...result, error: 'engine is stopped',
      ...(!persisted ? { accepted: [], ignored: [], acked: 0 } : {}) })
    if (this.disposed) return this.finish({ error: 'engine is stopped', dryRun, mode: 'events' })
    const config = loaded.config
    if (!loaded.exists) return this.finish({ error: 'live.json not found', dryRun, mode: 'events' })
    if (!dryRun && !config.enabled) return this.finish({ error: 'live.json enabled=false', dryRun, mode: 'events' })
    const client = await this.ensureClient(loaded)
    if (!isCurrent()) return stopped()
    if (!client) return this.finish({ error: 'Octo token is not configured', dryRun, mode: 'events' })
    const cursor = this.state.cursor
    const batch = await client.pollEvents({ cursor, limit: MAX_EVENTS })
    if (!isCurrent()) return stopped()
    const events = Array.isArray(batch.events) ? batch.events : []
    result = { mode: 'events', dryRun, cursor, fetched: events.length, accepted: [], ignored: [], skipped: [], acked: 0, nextCursor: cursor }
    // A failed event keeps its cursor, so the next poll re-fetches it — and, with an opaque (non-numeric) id, everything
    // after it too. Remembering what was already judged keeps one bad event from re-judging the whole window each tick.
    const handledList = Array.isArray(this.state.state?.handledEvents) ? this.state.state.handledEvents : []
    const handled = new Set(handledList.map(String))
    const records = []
    const signalOutcomes = []
    const mode = config.eval?.mode ?? 'rules'
    const hybrid = mode === 'hybrid'
    const judgeInfo = hybrid ? this.judgeFor(loaded) : {}
    if (hybrid && !judgeInfo.judge && this.judgeDisabledReason !== judgeInfo.reason) {
      this.judgeDisabledReason = judgeInfo.reason
      this.log(`hybrid judge disabled, falling back to rules: ${judgeInfo.reason}`)
    }
    const budget = { left: hybrid ? (Number.isFinite(config.eval?.decision?.maxPerPoll)
      ? Math.max(0, config.eval.decision.maxPerPoll) : 10) : 0 }
    const hybridResult = { judged: 0, ignored: 0, fallbacks: 0 }
    const reviewSettings = this.reviewSettingsOf(config)
    const reviewMode = reviewSettings.enabled && !dryRun
    const reviewQueue = []
    const reviewResult = { asked: 0, sent: 0, failed: 0, answered: 0 }
    let nextCursor = cursor
    let failedSeen = false
    // Once an event failed, the high-water cursor may not move again in this poll: advancing past the hole would make
    // the retry impossible after a reload. Later events are still judged/acked and remembered in `handledEvents`.
    const advanceCursor = id => {
      if (failedSeen || id === undefined) return
      nextCursor = Math.max(nextCursor, id)
    }
    const ackedEvents = []
    for (const event of events) {
      if (!isCurrent()) return stopped()
      // `eventId` is a cursor only while it is numeric; a UUID event still has to be acked, but it must never make
      // the numeric cursor jump to 0 (Math.max(cursor, NaN) → NaN) and silently restart the stream.
      const numericId = Number(event.eventId)
      const cursorId = Number.isFinite(numericId) && numericId > 0 ? numericId : undefined
      if (event.eventId !== undefined && event.eventId !== null && handled.has(String(event.eventId))) {
        if (!dryRun) await this.existingSignalFor({}, event)
        if (!isCurrent()) return stopped()
        result.skipped.push({ eventId: event.eventId, reason: 'already-handled' })
        ackedEvents.push(event)
        advanceCursor(cursorId)
        continue
      }
      const candidate = /** @type {any} */ (candidateOf(event, config))
      // A consumed command stays consumed (see the sync path): re-running 收到/目标： would double its activity.
      const already = dryRun ? undefined : await this.existingSignalFor(candidate, event)
      if (!isCurrent()) return stopped()
      if (already && TERMINAL_SIGNAL_STATUSES.includes(already.status)) {
        result.skipped.push({ eventId: event.eventId, reason: 'already-processed' })
        if (event.eventId !== undefined) handled.add(String(event.eventId))
        ackedEvents.push(event)
        advanceCursor(cursorId)
        continue
      }
      // Operator answers are consumed before intake: a command-shaped message must never become a candidate/Ticket.
      if (!candidate.skip && await this.handleOperatorCommand(candidate, config, client, { dryRun })) {
        if (!isCurrent()) return stopped()
        if (!dryRun) await this.recordCommandSignal(candidate, 'events', event)
        else result.skipped.push({ eventId: event.eventId, reason: 'command-preview' })
        if (event.eventId !== undefined) handled.add(String(event.eventId))
        ackedEvents.push(event)
        advanceCursor(cursorId)
        continue
      }
      if (!isCurrent()) return stopped()
      if (reviewMode && !candidate.skip) {
        const answered = await this.handleReviewCommand(candidate, config, client)
        if (answered) {
          reviewResult.answered += 1
          if (!isCurrent()) return stopped()
          if (!dryRun) await this.recordCommandSignal(candidate, 'events', event)
          if (event.eventId !== undefined) handled.add(String(event.eventId))
          ackedEvents.push(event)
          advanceCursor(cursorId)
          continue
        }
      }
      // P1 §2.2: record the raw event before judging it; filtered events stay replayable.
      const signal = dryRun ? undefined : await this.recordSignalSafely(candidate, 'events', event)
      if (!isCurrent()) return stopped()
      // Same as the sync path: an already-judged event (cursor held back by a failure) must not produce a second Ticket.
      if (signal && TERMINAL_SIGNAL_STATUSES.includes(signal.status)) {
        result.skipped.push({ eventId: event.eventId, reason: 'already-processed' })
        if (event.eventId !== undefined) handled.add(String(event.eventId))
        ackedEvents.push(event)
        advanceCursor(cursorId)
        continue
      }
      if (candidate.skip) {
        result.skipped.push({ eventId: event.eventId, reason: candidate.skip })
        if (event.eventId !== undefined) handled.add(String(event.eventId))
        ackedEvents.push(event)
        advanceCursor(cursorId)
        continue
      }
      if (signal) candidate.signalId = signal.id
      let evaluation
      /** @type {any} */
      let built
      try {
        const outcome = await this.evaluateForIntake(candidate, config, judgeInfo.judge, budget)
        if (!isCurrent()) return stopped()
        evaluation = outcome.evaluation
        // Ignored candidates keep their trigger and decision so the panel can explain why nothing was done.
        built = buildRecords(candidate, evaluation, config, candidate.threadTitle)
        if (outcome.model) {
          built.decision = { ...built.decision, model: outcome.model, evalMode: 'hybrid',
            ...(outcome.model.status === 'ok' ? { actorKind: 'hybrid' } : {}) }
          if (outcome.model.status === 'ok') hybridResult.judged += 1
          if (outcome.modelDecision && outcome.modelDecision !== 'accept') hybridResult.ignored += 1
          if (outcome.fallback) hybridResult.fallbacks += 1
        } else if (outcome.fallback) hybridResult.fallbacks += 1
      } catch (error) {
        if (!isCurrent()) return stopped()
        await this.failSignalSafely(signal, error)
        result.failed = [...(result.failed ?? []), { eventId: event.eventId, error: this.errorText(error) }]
        // The cursor stops just before the failed event, not at the pre-poll value: everything judged before it was
        // acked and stored, and rolling the high-water mark over them re-fetched (and re-judged) that whole prefix.
        failedSeen = true
        if (cursorId !== undefined) nextCursor = Math.min(nextCursor, cursorId - 1)
        this.log(`event ${event.eventId} failed: ${this.errorText(error)}`)
        continue
      }
      if (evaluation.kind === 'accept') result.accepted.push({ eventId: event.eventId, messageId: candidate.messageId, title: candidate.text.slice(0, 80) })
      else result.ignored.push({ eventId: event.eventId, messageId: candidate.messageId, reason: evaluation.reason })
      if (reviewMode) {
        const taken = new Set(Object.values(this.state.state.reviews ?? {}).map(item => item.code))
        for (const queued of reviewQueue) taken.add(queued.code)
        const record = this.reviewRecordOf(built, config, reviewSettings, newReviewCode(taken))
        if (record) reviewQueue.push(record)
      }
      records.push(built)
      if (signal) signalOutcomes.push({ signal, evaluation, built })
      if (event.eventId !== undefined) handled.add(String(event.eventId))
      ackedEvents.push(event)
      advanceCursor(cursorId)
    }
    result.nextCursor = nextCursor
    // Shadow mode: same contract as the sync path — the rules decided already, the model's answer is only recorded.
    if (!isCurrent()) return stopped()
    const shadow = dryRun ? { judged: 0, failed: 0, skipped: 0, reason: 'dry-run' } : await this.attachShadow(records, loaded)
    if (!isCurrent()) return stopped()
    result.shadow = shadow
    if (hybrid) result.hybrid = hybridResult
    if (dryRun) {
      this.lastStatus = { phase: 'dry-run', mode: 'events', at: new Date().toISOString(), ...eventCounts(result), cursor,
        shadow: shadow.judged, ...(hybrid ? { hybrid: hybridResult.judged } : {}) }
      return result
    }
    for (const record of records) {
      if (record.ticket && repoAcceptsWork(config, record.ticket.repoId)) this.attachContext(records, record)
    }
    try {
      if (!isCurrent()) return stopped()
      await this.state.atomic((doc) => {
        if (!isCurrent()) throw new Error('engine is stopped')
        absorb(doc, records.filter(record => !record.ticket || repoAcceptsWork(config, record.ticket.repoId)))
        this.queueReviews(doc, reviewQueue)
        doc.cursor = nextCursor
        doc.handledEvents = [...handled].slice(-MAX_HANDLED_EVENT_IDS)
        doc.lastPollAt = new Date().toISOString()
        doc.lastError = undefined
        // The event feed re-delivers already-handled events on a held cursor: only the new ones count as received.
        doc.events.received += events.length - refetchedCount(result.skipped)
        doc.events.accepted += result.accepted.length
        doc.events.ignored += result.ignored.length
        doc.sources.octo = { state: 'ready', detail: `event cursor ${nextCursor}`, at: doc.lastPollAt }
      })
    } catch (error) {
      if (!this.state.closed && isCurrent()) throw error
      this.log(`ack skipped: engine stopped before ${ackedEvents.length} recorded events were persisted`)
      return stopped()
    }
    persisted = true
    if (!isCurrent()) return stopped()
    // Publish signal receipts only after the Ticket/cursor is confirmed. A failed receipt can be deduped from Root.
    for (const { signal, evaluation, built } of signalOutcomes) {
      if (!isCurrent()) return stopped()
      await this.recordSignalOutcomeSafely(signal, evaluation, built)
    }
    if (!isCurrent()) return stopped()
    // Ack only what was actually consumed: a failed event stays in the queue (and keeps the cursor) so the next poll
    // retries it instead of dropping it after a single error.
    // The ack is also the irreversible step, so it waits for a document that can still write: `stop()` closes the
    // state while a poll is in flight, and acking then would drop events whose cursor was
    // never persisted — the next engine would never see them and the message would be gone for good.
    if (this.state.closed) {
      this.log(`ack skipped: engine stopped before ${ackedEvents.length} recorded events were persisted`)
    } else for (const event of ackedEvents) {
      if (!isCurrent()) return stopped()
      try { await client.ack(event.eventId); result.acked += 1 }
      catch (error) { this.log(`ack ${event.eventId} failed: ${error instanceof Error ? error.message : String(error)}`) }
    }
    if (!isCurrent()) return stopped()
    if (reviewMode && reviewQueue.length) {
      const notice = await this.sendReviewPrompts(reviewQueue, client, config)
      if (!isCurrent()) return stopped()
      reviewResult.asked = reviewQueue.length
      reviewResult.sent = notice.sent
      reviewResult.failed = notice.failed
    }
    if (reviewMode) result.reviews = reviewResult
    if (this.notifySettingsOf(config).enabled) this.kickNotifications()
    this.lastStatus = { phase: 'ok', mode: 'events', at: new Date().toISOString(), ...eventCounts(result), cursor: nextCursor,
      shadow: shadow.judged, ...(shadow.skipped ? { shadowSkipped: shadow.skipped } : {}),
      ...(hybrid ? { hybrid: hybridResult.judged, hybridIgnored: hybridResult.ignored } : {}),
      ...(reviewMode ? { reviews: reviewResult.asked } : {}) }
    this.log(`event poll: fetched ${events.length}, accepted ${result.accepted.length}, ignored ${result.ignored.length}, cursor ${nextCursor}`)
    return result
  }

  /** Run newly accepted tickets through the executor, one at a time (worker → gates → publish when allowPush). */
  async autoExecute(ticketIds, { resumeFromOf, trigger = 'auto' } = /** @type {{ resumeFromOf?: (ticketId: string) => any, trigger?: string }} */ ({})) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return []
    // `paused` is the legacy total switch (intake + dispatch). `pausedDispatch` keeps the queue but dispatches nothing,
    // and a pause that lands mid-queue stops the remaining tickets without touching the one already running.
    const dispatchPaused = () => { const now = this.readConfig().config
      return now.paused === true || now.pausedDispatch === true }
    if (dispatchPaused()) { this.log('auto-run skipped: dispatch paused'); return [] }
    const execute = this.deps.executeTicket ?? (await import('./executor.js')).executeTicket
    const dispatched = []
    for (const ticketId of ticketIds) {
      // A batch belongs to the lifetime that selected it, even if the same Engine has since loaded again.
      if (!isCurrent()) break
      if (dispatchPaused()) { this.log(`auto-run ${ticketId} skipped: dispatch paused`); break }
      const queued = this.state.tickets[ticketId]
      if (queued?.stop) { this.log(`auto-run ${ticketId} skipped: stopped`); continue }
      if (!repoAcceptsWork(this.readConfig().config, queued?.repoId)) {
        this.log(`auto-run ${ticketId} skipped: repository disabled`); continue
      }
      try {
        this.log(`auto-run ticket ${ticketId}`)
        const run = await execute({ ctx: this.ctx, engine: this, ticketId, dryRun: false, trigger,
          ...(resumeFromOf ? { resumeFrom: resumeFromOf(ticketId) } : {}),
          log: line => this.log(`executor ${ticketId}: ${line}`) })
        this.log(`auto-run ${ticketId}: ${run?.status ?? 'unknown'}`)
        dispatched.push(ticketId)
      } catch (error) {
        this.log(`auto-run ${ticketId} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return dispatched
  }

  /**
   * Goal auto-advance. With `executor.autoRun` on, a Ticket that belongs to an active goal is carried past the manual
   * decision points that otherwise each need a click: a failed gate is released (bounded), a CI failure starts a
   * repair run with the failed checks as a revision (bounded), a parked automatic verification is refreshed past its
   * budget, and a delivered Ticket is accepted. Every automatic step is recorded on the Ticket (`ticket.autoAdvance`)
   * so a stubborn failure still parks for a person instead of looping forever.
   */
  async autoAdvanceGoalTickets() {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return { acted: [] }
    const config = this.readConfig().config
    if (config.executor?.enabled !== true || config.executor?.autoRun !== true
      || config.paused === true || config.pausedDispatch === true) return { acted: [] }
    if (!this.goals?.loaded) return { acted: [] }
    this.advancePending = this.advancePending ?? new Set()
    this.verifyAdvanceAt = this.verifyAdvanceAt ?? new Map()
    const goals = new Map(this.goals.list().map(goal => [goal.id, goal]))
    const acted = []
    const track = (kind, ticketId, work) => {
      const key = `${kind}:${ticketId}`
      if (this.advancePending.has(key)) return false
      this.advancePending.add(key)
      const entry = Promise.resolve().then(work)
        .then(result => { acted.push({ kind, ticketId }); return result })
        .catch(error => { this.log(`auto-advance ${kind} ${ticketId} failed: ${this.errorText(error)}`); return undefined })
        .finally(() => { this.advancePending.delete(key) })
      this.advanceQueue = Promise.all([this.advanceQueue, entry]).then(() => undefined)
      return true
    }
    const patchAdvance = async (ticketId, patch) => {
      try {
        await this.state.atomic(doc => {
          const live = doc.tickets?.[ticketId]
          if (!live) return
          live.autoAdvance = { ...(live.autoAdvance ?? {}), ...patch }
        })
      } catch (error) { this.log(`auto-advance state ${ticketId} failed: ${this.errorText(error)}`) }
    }
    for (const ticket of Object.values(this.state.tickets ?? {})) {
      if (!isCurrent()) break
      if (!ticket?.goalId) continue
      const goal = goals.get(ticket.goalId)
      if (!goal || goal.stopped || goal.state === 'stopped') continue
      // 新建目标显式记录自主推进开关；暂停自主推进的目标不再自动放行/修复/验收/合并。旧目标没有该字段，保持原行为。
      if (goal.autonomy !== undefined && goal.autonomy?.enabled !== true) continue
      if (ticket.stop || ticket.stopRequested) continue
      const repo = ticketRepo(config, ticket)
      if (!repo || repo.enabled === false) continue
      const advance = ticket.autoAdvance ?? {}
      const accepted = ticket.links?.acceptance?.ok === true
      const delivered = repo.acceptance === 'merged' ? ticket.status === 'merged' : ticket.status === 'deployed'
      if (delivered && !accepted) {
        track('accept', ticket.id, async () => {
          if (!isCurrent()) return
          const result = await this.acceptTicket({ ticketId: ticket.id, ok: true, note: '自动推进：验收通过' })
          if (result?.invalid) this.log(`auto-advance accept ${ticket.id}: ${result.invalid}`)
          return result
        })
        continue
      }
      // The remaining steps belong to a goal still making progress; a finished goal's tickets only need sign-off.
      if (goal.state === 'done') continue
      if (ticket.status === 'gate-blocked') {
        if (config.executor?.allowPush !== true) continue
        if (ticket.pendingGate?.timedOut === true) continue
        const releases = Number(advance.gateReleases ?? 0)
        if (releases >= AUTO_ADVANCE_GATE_RELEASES) continue
        track('gate-release', ticket.id, async () => {
          await patchAdvance(ticket.id, { gateReleases: releases + 1, lastAction: 'gate-release',
            at: new Date().toISOString() })
          if (!isCurrent()) return
          const resume = this.deps.resumeTicket ?? resumeTicket
          return resume({ engine: this, ticketId: ticket.id, action: 'release',
            note: '自动推进：放行未通过的闸门', log: this.log, deps: this.deps })
        })
        continue
      }
      if (ticket.status === 'ci-failed') {
        if (config.executor?.allowPush !== true) continue
        const head = ticket.links?.mergeRequest?.headSha ?? ticket.links?.commit ?? ''
        const previous = advance.ciRepair && advance.ciRepair.head === head
          ? advance.ciRepair : { head, attempts: 0 }
        const totalRepairs = Number(advance.ciRepair?.total ?? advance.ciRepair?.attempts ?? 0)
        if (Number(previous.attempts ?? 0) >= AUTO_ADVANCE_CI_REPAIRS
          || totalRepairs >= AUTO_ADVANCE_CI_REPAIRS_TOTAL) continue
        track('ci-repair', ticket.id, async () => {
          const failed = Array.isArray(ticket.links?.pipeline?.failed) ? ticket.links.pipeline.failed.join('、') : ''
          const url = ticket.links?.pipeline?.webUrl ?? ticket.links?.mergeRequest?.webUrl ?? ''
          const detail = `CI 失败${failed ? `（${failed}）` : ''}${url ? `：${url}` : ''}。请修复 CI，保持既有改动并让闸门通过。`
          await patchAdvance(ticket.id, { ciRepair: { head, attempts: Number(previous.attempts ?? 0) + 1,
            total: totalRepairs + 1, at: new Date().toISOString() }, lastAction: 'ci-repair' })
          const revision = await this.addRevision(ticket.id, `自动推进：${detail}`)
          if (revision?.invalid || !isCurrent()) return
          const execute = this.deps.executeTicket ?? executeTicket
          return execute({ ctx: this.ctx, engine: this, ticketId: ticket.id, dryRun: false, trigger: 'revise',
            log: line => this.log(`auto-advance ${ticket.id}: ${line}`), deps: this.deps })
        })
        continue
      }
      const observed = ['mr-open', 'ci-pending', 'ci-passed', 'merge-pending', 'merged', 'deploy-pending']
      const verifyDue = ticket.links?.autoVerify?.lastSkipReason === 'auto-verify-limit'
        || config.executor?.allowMerge === true || ticket.status === 'ci-passed'
      if (observed.includes(ticket.status) && verifyDue) {
        const nowMs = Date.now()
        const lastAt = Number(this.verifyAdvanceAt.get(ticket.id) ?? 0)
        if (nowMs - lastAt < AUTO_ADVANCE_VERIFY_MS) continue
        this.verifyAdvanceAt.set(ticket.id, nowMs)
        const repoCi = repo.verifyMode !== 'manual' && repo.gitlab?.ci !== false
        track('verify', ticket.id, async () => {
          await this.updateAutoVerify(ticket.id, { headSha: ticket.links?.autoVerify?.headSha,
            count: 0, lastAt: new Date().toISOString() })
          if (!isCurrent()) return
          const refreshCi = this.deps.refreshTicketCi ?? refreshTicketCi
          if (repoCi && ticket.links?.mergeRequest?.iid) {
            await refreshCi({ engine: this, ticketId: ticket.id })
            if (!isCurrent()) return
          }
          const verify = this.deps.verifyTicket ?? verifyTicket
          const result = await verify({ engine: this, ticketId: ticket.id })
          if (result?.status === 'deployed' || result?.status === 'merged') await this.markAcceptanceDelivered(ticket.id)
          return result
        })
      }
    }
    return { acted }
  }

  /**
   * Transient worker failures leave a `ready` Ticket with `ticket.autoRetry` (see executor failRun). This pass resumes
   * such a Ticket on its newest failed run's conversation — the branch and worktree are still there, so the retry
   * continues instead of redoing the work. Opt-in via `executor.autoRetry`; the marker caps attempts at `autoRetryMax`.
   */
  async retryTick() {
    const lifecycleToken = this.lifecycleToken
    if (this.disposed || this.lifecycleToken !== lifecycleToken) return { dispatched: [] }
    const config = this.readConfig().config
    if (config.executor?.enabled !== true) return { dispatched: [] }
    if (config.paused === true || config.pausedDispatch === true) return { dispatched: [] }
    this.retryPending = this.retryPending ?? new Set()
    const ledgerRuns = this.operations?.loaded && typeof this.operations.all === 'function'
      ? this.operations.all() : []
    const runs = mergeRunLedgers(ledgerRuns, this.state.runs)
    const blockedByUnverifiedExit = ticket => runs.some(run => run?.ticketId === ticket.id
      && runNeedsExitVerification(run, ticket) && !ticket.links?.runChecks?.[run.id])
    // Resume only under the existing automatic dispatch policy, never from an inferred reset time.
    if (config.executor.autoRun === true) {
      const due = Object.values(this.state.tickets ?? {}).filter(ticket => ticket?.quotaWait?.autoResume && !ticket.stop && !ticket.stopRequested
        && ['ready', 'queued'].includes(ticket.status) && !this.retryPending.has(ticket.id)
        && !activeQuota(this.state, ticket.quotaWait.backend)
        && !ticket.workflow && !ticket.collaboration && !ticket.goalId && !blockedByUnverifiedExit(ticket))
      if (due.length) {
        const ids = due.map(ticket => ticket.id)
        for (const id of ids) this.retryPending.add(id)
        void this.autoExecute(ids, { resumeFromOf: id => runs.find(run =>
          run.ticketId === id && run.id === this.state.tickets[id]?.runId && run.stopReason === 'backend_quota') })
          .catch(error => this.log(`quota recovery failed: ${this.errorText(error)}`))
          .finally(() => { for (const id of ids) this.retryPending.delete(id) })
      }
    }
    if (config.executor.autoRetry !== true) return { dispatched: [] }
    // A retry that never became a run (repo disabled, dispatch threw) still consumed its budget at dispatch time:
    // parking the Ticket as failed is what stops the scheduler from retrying it forever.
    for (const ticket of Object.values(this.state.tickets ?? {})) {
      if (ticket?.status !== 'ready' || !ticket.autoRetry || ticket.stop) continue
      if (blockedByUnverifiedExit(ticket)) continue
      if (Number(ticket.autoRetry.attempts ?? 0) < Number(ticket.autoRetry.max ?? 0)) continue
      ticket.status = 'failed'
      ticket.updatedAt = new Date().toISOString()
      ticket.activity = [...(ticket.activity ?? []), { kind: 'status', actorKind: 'system', from: 'ready', to: 'failed',
        detail: '自动重试已用尽：不再自动重跑，需人工处理', at: ticket.updatedAt }].slice(-20)
      this.log(`auto-retry exhausted for ${ticket.id}`)
    }
    const due = Object.values(this.state.tickets ?? {}).filter(ticket => ticket
      && ticket.status === 'ready' && ticket.autoRetry && !ticket.stop && !this.retryPending.has(ticket.id)
      && !blockedByUnverifiedExit(ticket)
      && Number(ticket.autoRetry.attempts ?? 0) < Number(ticket.autoRetry.max ?? 0))
    if (!due.length) return { dispatched: [] }
    const ids = due.map(ticket => ticket.id)
    for (const ticket of due) {
      this.retryPending.add(ticket.id)
      // Count the retry now: a dispatch that dies before failRun must not become an unbounded retry loop.
      ticket.autoRetry = { ...ticket.autoRetry, attempts: Number(ticket.autoRetry.attempts ?? 0) + 1,
        lastDispatchedAt: new Date().toISOString() }
    }
    // The full ledger overrides its thin index row; the newest failed run is the one the retry continues from.
    const resumeFromOf = id => runs.filter(run => run?.ticketId === id && run?.status === 'failed')
      .sort((left, right) => String(right.startedAt ?? '').localeCompare(String(left.startedAt ?? '')))[0]
    this.log(`auto-retry: ${ids.length} retryable ticket(s)`)
    void this.autoExecute(ids, { resumeFromOf })
      .catch(error => this.log(`auto-retry failed: ${this.errorText(error)}`))
      .finally(() => { for (const id of ids) this.retryPending.delete(id) })
    return { dispatched: ids }
  }

  /**
   * A GitHub/GitLab auto-merge refused for a conflict leaves the Ticket `merge-blocked` with `reason=conflict` (see the
   * verify loop and workflow pr-ready). This pass repairs the branch — rebase onto the base; a conflicting rebase is
   * rebuilt on the new base by the worker — and the verify loop then merges the new head. Opt-in through `allowMerge`
   * (the unattended path), capped per Ticket so one stubborn conflict cannot loop forever.
   */
  async repairTick() {
    const lifecycleToken = this.lifecycleToken
    if (this.disposed || this.lifecycleToken !== lifecycleToken) return { dispatched: [] }
    const config = this.readConfig().config
    if (config.executor?.enabled !== true || config.executor?.allowMerge !== true) return { dispatched: [] }
    if (config.paused === true || config.pausedDispatch === true) return { dispatched: [] }
    this.repairPending = this.repairPending ?? new Set()
    const due = Object.values(this.state.tickets ?? {}).filter(ticket => ticket
      && ticket.status === 'merge-blocked'
      && (ticket.links?.autoMerge?.state === 'failed' || ticket.links?.autoMerge?.state === 'blocked')
      && ticket.links?.autoMerge?.reason === 'conflict' && !ticket.stop && !this.repairPending.has(ticket.id)
      && Number(ticket.autoRepair?.attempts ?? 0) < AUTO_REPAIR_LIMIT)
    if (!due.length) return { dispatched: [] }
    const ids = due.map(ticket => ticket.id)
    for (const ticket of due) {
      this.repairPending.add(ticket.id)
      // Count the repair now: a dispatch that dies before the run starts must not become an unbounded repair loop.
      ticket.autoRepair = { ...ticket.autoRepair, attempts: Number(ticket.autoRepair?.attempts ?? 0) + 1,
        at: Number(ticket.autoRepair?.attempts ?? 0) === 0 ? new Date().toISOString() : ticket.autoRepair.at }
    }
    this.log(`auto-repair: ${ids.length} conflicting ticket(s)`)
    void this.autoExecute(ids, { trigger: 'merge-repair' })
      .catch(error => this.log(`auto-repair failed: ${this.errorText(error)}`))
      .finally(() => { for (const id of ids) this.repairPending.delete(id) })
    return { dispatched: ids }
  }

  finish(result) {
    this.lastStatus = { phase: result.error ? 'error' : 'idle', ...(result.mode ? { mode: result.mode } : {}), ...(result.error ? { error: result.error } : {}) }
    return result
  }

  status() {
    const loaded = this.readConfig()
    const mode = loaded.config.octo.intake === 'events' ? 'events' : 'sync'
    const paused = loaded.config.paused === true
    const pausedIntake = paused || loaded.config.pausedIntake === true
    const pausedDispatch = paused || loaded.config.pausedDispatch === true
    const windowStart = new Date(Date.now() - DAY_MS).toISOString()
    const flow24h = flowOf(this.state.state, windowStart)
    // Runs that failed inside the 24h window: a run-level number, deliberately separate from the Ticket-stage count.
    const runs24hFailed = (this.state.runs ?? []).filter(run => run.startedAt && run.startedAt >= windowStart
      && runCategoryOf(run) === 'failed').length
    const config = loaded.config
    const tickets = Object.values(this.state.tickets)
    const ended = endedGoalIds(this.reminderGoals())
    const stageCounts = { queued: 0, working: 0, waiting: 0, failed: 0, done: 0 }
    // Accepted tickets are done; manual repositories treat `merged` as waiting for a person (see ticketStageOf).
    for (const ticket of tickets) stageCounts[ticketStageOf(config, ticket, ended)] += 1
    const waitingHuman = stageCounts.waiting
    const latest = latestTicketOf(this.state.state)
    const repos = configRepos(config)
    const verifySeconds = repos.length ? Math.min(...repos.map(repo => repo.gitlab.verifySeconds ?? 120)) : null
    const shadow = this.shadowReadiness(config, loaded.tokens)
    const lastError = this.state.state.lastError ?? this.lastStatus.error
    const lastErrorI18n = this.state.state.lastError ? undefined : this.lastStatus.errorI18n
    return {
      engine: {
        phase: this.lastStatus.phase,
        mode,
        running: this.started,
        paused,
        pausedIntake,
        pausedDispatch,
        dryRunAvailable: true,
        cursor: this.state.cursor,
        channelCursors: this.state.state.channelCursors ?? {},
        lastPollAt: this.state.state.lastPollAt,
        lastError,
        ...(lastErrorI18n ? { lastErrorI18n } : {}),
        autoVerifySeconds: verifySeconds,
        events: this.state.events,
        last: this.lastStatus,
      },
      config: redactedLiveConfig(loaded),
      counts: {
        threads: Object.keys(this.state.threads).length,
        triggers: Object.keys(this.state.triggers).length,
        decisions: Object.keys(this.state.decisions).length,
        tickets: tickets.length,
        runs: this.state.runs.length,
        // Tickets a human has to look at: deployed/mr-open/ci-passed (waiting) and failed states; a Ticket the
        // person already accepted on UAT is excluded from the waiting half.
        needsHuman: waitingHuman + stageCounts.failed,
        open: tickets.length - stageCounts.done,
      },
      // P0-5: the actionable inbox counts the new client prefers; `counts.needsHuman` keeps its old meaning for
      // older clients (contract §1.5).
      inbox: this.inboxCounts(),
      paused,
      load: { running: stageCounts.working, activeRuns: this.previewContext().running,
        queued: stageCounts.queued, waiting: waitingHuman,
        failed: stageCounts.failed, paused, pausedIntake, pausedDispatch },
      flow24h,
      runs24hFailed,
      rules24h: rules24hOf(this.state.state, windowStart),
      sources: sourceStatuses(loaded, this.state.state, flow24h),
      repos: repos.map(repo => repoSummary(loaded, repo)),
      defaultRepo: config.defaultRepo,
      eval: {
        mode: config.eval?.mode ?? 'rules',
        rules: EVAL_RULES.map(rule => ({ ...rule })),
        // Shadow-mode judge (judge.js): configuration readiness + in-memory call counters. No secret is exposed.
        decision: {
          enabled: shadow.enabled,
          ready: shadow.ready,
          ...(shadow.reason ? { disabledReason: shadow.reason } : {}),
          ...(shadow.reasonI18n ? { disabledReasonI18n: shadow.reasonI18n } : {}),
          endpointConfigured: !!config.eval?.decision?.endpoint,
          model: config.eval?.decision?.model ?? '',
          tokenConfigured: !!loaded.tokens?.decision,
          tokenSource: loaded.tokens?.decisionSource ?? null,
          timeoutMs: config.eval?.decision?.timeoutMs ?? 6000,
          acceptAt: config.eval?.decision?.acceptAt ?? 0.5,
          rejectAt: config.eval?.decision?.rejectAt ?? 0.2,
          riskAt: config.eval?.decision?.riskAt ?? 0.5,
          maxPerPoll: config.eval?.decision?.maxPerPoll ?? 10,
          questions: JUDGE_QUESTIONS_VERSION,
        },
        judge: { ...this.judgeStats },
        hybrid: { ...this.hybridStats },
      },
      // Group confirmation loop: settings + persisted row counts (pending/sent/answered/expired/failed).
      review: { ...this.reviewSettingsOf(config), counts: this.reviewCounts() },
      notify: { ...this.notifySettingsOf(config), counts: this.notify.counts(), lastPumpAt: this.notify.state.lastPumpAt,
        lastClear: this.notify.state.lastClear ?? null, recent: this.notify.latest(10) },
      prompts: {
        workerBrief: latest ? workerBrief(latest, config, ticketRepo(config, latest)) : '',
        note: '内置提示词，随代码版本',
      },
      tickets: this.state.state.ticketOrder.slice(-20).reverse().map(id => this.state.tickets[id]).filter(Boolean)
        .map(ticket => panelTicketOf(config, ticket, null, ended)),
      runs: (this.state.runs ?? []).slice(0, 10),
      // The Sessions page lists CLI-worker conversations, and those can be older than the ten rows above (only one run
      // in a hundred is a `claude` run on this machine). Read them from the ledger instead of the capped index, in the
      // same row shape, so a run from last week is still reachable from its own page.
      sessions: this.operations?.loaded
        ? this.operations.summaries()
          .filter(run => run.worker?.backend && run.worker.backend !== 'dsh')
          .sort((left, right) => String(right.startedAt ?? '').localeCompare(String(left.startedAt ?? '')))
          .slice(0, 30)
          .map(summarizeRun)
        : [],
      triggers: Object.values(this.state.triggers).sort((left, right) => (right.at ?? '').localeCompare(left.at ?? ''))
        .slice(0, 10).map(trigger => ({ id: trigger.id, at: trigger.at, text: trigger.text, seq: trigger.seq,
          channelId: trigger.channel?.address?.channelId ?? trigger.threads?.[0], actor: trigger.actor?.id,
          decision: trigger.disposition?.decisionId })),
      threads: Object.values(this.state.threads).sort((left, right) => (right.lastAt ?? '').localeCompare(left.lastAt ?? ''))
        .slice(0, 10).map(thread => ({ key: thread.key, title: thread.title, lastAt: thread.lastAt })),
      decisions: Object.values(this.state.decisions).sort((left, right) => (right.at ?? '').localeCompare(left.at ?? ''))
        .slice(0, 20).map(decision => ({ id: decision.id, at: decision.at, kind: decision.kind, strength: decision.strength,
          rules: decision.rules, reason: decision.reason, ticketId: decision.ticketId, threadKey: decision.threadKey,
          // §13.4: an accepted decision belongs to the goal its Ticket was cut for; without this the flow's 关联目标 column
          // shows「—」even though「接受」created that goal's work.
          ...(this.state.tickets?.[decision.ticketId]?.goalId ? { goalId: this.state.tickets[decision.ticketId].goalId } : {}) })),
    }
  }

  /** Ticket ids in creation order without duplicates; ids missing from the document are skipped. */
  ticketIdsInOrder() {
    const seen = new Set()
    const ids = []
    for (const id of this.state.state.ticketOrder ?? []) {
      if (seen.has(id) || !this.state.tickets[id]) continue
      seen.add(id)
      ids.push(id)
    }
    // Tickets written outside ticketOrder (defensive) stay visible at the end.
    for (const id of Object.keys(this.state.tickets)) {
      if (seen.has(id)) continue
      seen.add(id)
      ids.push(id)
    }
    return ids
  }

  /** `GET engine/tickets?stage=` — raw tickets newest first plus per-stage counts (contract §4). */
  ticketsView({ stage = 'all' } = {}) {
    const loaded = this.readConfig()
    const config = loaded.config
    const tickets = this.ticketIdsInOrder().map(id => this.state.tickets[id]).reverse()
    const bots = this.botOfTickets()
    const ended = endedGoalIds(this.reminderGoals())
    const counts = { all: tickets.length, queued: 0, working: 0, waiting: 0, failed: 0, done: 0 }
    for (const ticket of tickets) counts[ticketStageOf(config, ticket, ended)] += 1
    const items = (STAGES.includes(stage) ? tickets.filter(ticket => ticketStageOf(config, ticket, ended) === stage) : tickets)
      .map(ticket => panelTicketOf(config, ticket, this.resolvedBot(ticket, bots), ended))
    return { items, counts, paused: config.paused === true,
      pausedIntake: config.pausedIntake === true, pausedDispatch: config.pausedDispatch === true }
  }

  /**
   * `POST engine/route` — preview routing for a draft Ticket without creating anything. The creation form calls this
   * while the operator types: it shows the automatic work type/deliverable/capabilities/backend and lets them override
   * the deliverable or backend. The same resolver runs again at execution time, so preview and run agree.
   * @param {any} [options]
   */
  routePreview({ title = '', body = '', selection } = {}) {
    return routePreviewOf({ title, body, config: this.readConfig().config, selection })
  }

  /**
   * `GET engine/ticket/:id` — the ticket with its full runs (newest first, from the operation ledger; the thin
   * `doc.runs` index is the fallback for pre-P1 data), the trigger/decision that made it, its thread, its latest
   * acceptance record and its activity log (P1 §3.2/§4.2/§5).
   */
  ticketView(id) {
    const ticket = this.state.tickets?.[id]
    if (!ticket) return undefined
    const operationRuns = this.operations?.loaded ? this.operations.list({ ticketId: id, limit: 50 }) : []
    const runs = operationRuns.length
      ? operationRuns
      : (this.state.runs ?? []).filter(run => run.ticketId === id)
        .sort((left, right) => String(right.startedAt ?? '').localeCompare(String(left.startedAt ?? '')))
    const decision = this.decisionOfTicket(ticket)
    const trigger = this.triggerOfTicket(ticket, decision)
    const threadKey = ticket.origin?.threadKey ?? trigger?.threads?.[0] ?? decision?.threadKey
    const thread = threadKey ? this.state.threads?.[threadKey] ?? null : null
    const config = this.readConfig().config
    let compliance = null
    let goal = null
    if (ticket.goalId && this.goals?.loaded) {
      try {
        goal = this.goals.list().find(item => item.id === ticket.goalId) ?? null
        if (goal) compliance = this.goals.project(goal, this.goalContext()).compliance ?? null
      } catch { compliance = null }
    }
    // Before the next run the panel can show who routing would pick (and with which bot); after a run the Ticket
    // carries the executed route instead. Terminal Tickets have nothing to preview.
    const terminal = ['closed', 'dismissed', 'deployed', 'merged', 'superseded', 'stopped'].includes(ticket.status)
    const selection = ticket.routeSelection && typeof ticket.routeSelection === 'object' ? ticket.routeSelection : {}
    const preview = terminal ? null : resolveRoute({ ticket, config, override: selection.backend,
      deliverableOverride: selection.deliverable })
    return {
      ticket: panelTicketOf(config, ticket, this.resolvedBot(ticket), endedGoalIds(this.reminderGoals())), runs, trigger: trigger ?? null, decision: decision ?? null, thread,
      goalTitle: goal?.objective ?? null,
      acceptance: this.acceptance?.loaded ? this.acceptance.get(id) ?? null : null,
      activities: activitiesOf(ticket),
      delivery: deliverySummary(ticket),
      evidence: this.evidence?.get(id) ? { rounds: this.evidence.get(id).rounds.length,
        latest: this.evidence.get(id).rounds.at(-1)?.id } : null,
      route: ticket.route ?? null,
      // §13.1: a repository's own bot file is ignored — the store lives in the state dir — and the panel must say
      // so instead of letting an operator believe the repo's file took effect.
      botDrift: this.botDriftOf(ticket),
      // The detail page may rerun this Ticket under another bot (§7.6) or offer "save as bot" (§8.4).
      botChoices: readBots(this.stateDir, config).bots.map(bot => bot.id),
      routeSelection: Object.keys(selection).length ? selection : null,
      ...(compliance ? { compliance } : {}),
      routePreview: preview
        ? { workType: preview.workType, bot: preview.bot, backend: preview.backend,
          deliverable: preview.deliverable, capabilities: preview.capabilities, mode: preview.mode,
          applied: preview.applied, reason: preview.reason, enabled: preview.enabled,
          deliverables: DELIVERABLES }
        : null,
    }
  }

  /**
   * Read an exact Run's frozen candidate diff (AC-SDLC-039). An unpinned Ticket request can also view its live
   * worktree or saved delivery patch when the selected Run has no candidate.
   * @param {string} ticketId
   * @param {{ runId?: string, path?: string, candidateId?: string }} [options]
   */
  async ticketDiff(ticketId, { runId, path, candidateId } = {}) {
    const ticket = this.state.tickets?.[ticketId]
    if (!ticket) return undefined
    let run
    if (runId !== undefined) {
      const operation = this.operations?.loaded ? this.operations.get(runId) : undefined
      run = operation ?? (this.state.runs ?? []).find(item => item.id === runId && item.ticketId === ticketId)
      if (run?.id !== runId || run.ticketId !== ticketId) {
        return { ticketId, runId, available: false, reason: 'run-not-found' }
      }
    } else {
      const operationRuns = this.operations?.loaded ? this.operations.list({ ticketId, limit: 50 }) : []
      const runs = operationRuns.length
        ? operationRuns
        : (this.state.runs ?? []).filter(run => run.ticketId === ticketId)
          .sort((left, right) => String(right.startedAt ?? '').localeCompare(String(left.startedAt ?? '')))
      run = runs.find(item => typeof item.worktree === 'string' && item.worktree) ?? runs[0]
    }
    const worktree = (typeof run?.worktree === 'string' && run.worktree) || ticket.links?.worktree
    const head = { ticketId, ...(run?.id ? { runId: run.id } : {}) }
    const candidate = run?.candidate
    const identity = candidate ? { candidate: candidate.id, candidateCommit: candidate.commit } : {}
    if (candidateId !== undefined && candidateId !== candidate?.id) {
      return { ...head, ...identity, available: false, reason: 'candidate-mismatch' }
    }
    if (candidate) {
      const { baseSha, commit } = candidate
      const unavailable = { ...head, ...identity, available: false, reason: 'candidate-unavailable' }
      const objectId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
      if (!worktree || !objectId.test(baseSha) || !objectId.test(commit)) return unavailable
      try {
        // The trailing `--` requires both arguments to resolve as revisions, even when a worktree file has the same name.
        const patch = await git(['--no-replace-objects', '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
          `${baseSha}^{commit}`, `${commit}^{commit}`, '--'], worktree, { trim: false })
        const maxChars = 200_000
        const parsed = patchDiff({ text: patch.slice(0, maxChars), path, baseSha })
        return { ...head, ...parsed, ...identity, source: 'candidate',
          truncated: ('truncated' in parsed && parsed.truncated) || patch.length > maxChars }
      } catch { return unavailable }
    }
    if (runId !== undefined) return { ...head, available: false, reason: 'no-frozen-candidate' }
    const baseSha = run?.baseSha ?? ticket.links?.commit
    const result = await worktreeDiff({ worktree, baseSha, path })
    if (result.available) return { ...head, ...result }
    return { ...head, ...((await this.savedPatch(ticketId, { path, baseSha })) ?? result) }
  }

  /** Where the patch frozen at delivery for one Ticket lives (see `savePatch` in executor.js). */
  patchFileOf(ticketId) {
    return join(this.stateDir, 'patches', `${String(ticketId).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120)}.patch`)
  }

  /**
   * Best-effort read of that patch, rendered like a live diff. A missing or garbled file is simply no answer.
   * @param {string} ticketId
   * @param {{ path?: string, baseSha?: string }} [options]
   */
  async savedPatch(ticketId, { path, baseSha } = {}) {
    try {
      return patchDiff({ text: await readFile(this.patchFileOf(ticketId), 'utf8'), path, baseSha })
    } catch { return undefined }
  }

  // ---------------------------------------------------------------------------
  // P1-1 signal views and replay (contract §2.2). Missing stores/fields degrade to empty views; nothing throws.
  // ---------------------------------------------------------------------------

  /**
   * `GET engine/signals?status&source&q&repo&reason&from&to&limit&offset` — newest-first raw facts plus counts.
   * @param {any} [options]
   */
  signalsView({ status, source, q = '', repoId = '', reason = '', from = '', to = '', limit = 20, offset = 0 } = {}) {
    const all = this.signals?.loaded ? this.signals.all() : []
    // One config read for the whole page: the repo filter and every row used to re-read live.json (once per signal,
    // twice in signalRow), which made a 20-row page parse the file ~60 times.
    const config = this.readConfig().config
    const query = String(q ?? '').trim().toLowerCase()
    // The message body lives in `candidate.text`/`payload.text`; `textPreview` is only a derived row field, so searching
    // it alone made body-text queries return zero rows (review P2 AC-06).
    const searchable = signal => [signal.candidate?.text, signal.payload?.text, signal.textPreview,
      signal.candidate?.threadTitle, signal.source, signal.reason, signal.skipReason, signal.error]
      .map(value => (typeof value === 'string' ? value
        : value === undefined || value === null ? '' : JSON.stringify(value)))
      .join(' ').toLowerCase()
    const reasonQuery = String(reason ?? '').trim().toLowerCase()
    // AC-06: repository, reason and time range are applied with the text filters before counts and pagination, so the
    // page boundaries and `total` describe one intersection. A signal belongs to a repository through its Ticket.
    const scoped = (source ? all.filter(signal => signal.source === source) : all)
      .filter(signal => !from || String(signal.receivedAt ?? signal.occurredAt ?? '') >= String(from))
      .filter(signal => !to || String(signal.receivedAt ?? signal.occurredAt ?? '') <= String(to))
      .filter(signal => !repoId || this.repoIdOfSignal(signal, config) === repoId)
      .filter(signal => !reasonQuery || [signal.reason, signal.skipReason, signal.error]
        .some(value => JSON.stringify(value ?? '').toLowerCase().includes(reasonQuery)))
      .filter(signal => !query || searchable(signal).includes(query))
      .sort((left, right) => String(right.receivedAt ?? '').localeCompare(String(left.receivedAt ?? '')))
    const counts = { all: 0, pending: 0, processed: 0, ignored: 0, skipped: 0, failed: 0 }
    for (const signal of scoped) {
      counts.all += 1
      if (Object.hasOwn(counts, signal.status)) counts[signal.status] += 1
    }
    // P2 §3.1: quality labels on the most recent signals — the panel's "correct/false wake/missed wake" header.
    counts.labels = this.labelCounts(all)
    const filtered = SIGNAL_STATUSES.includes(status) ? scoped.filter(signal => signal.status === status) : scoped
    const start = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0
    const size = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 100) : 20
    return {
      items: filtered.slice(start, start + size).map(signal => this.signalRow(signal, config)),
      total: filtered.length,
      counts,
      filters: { q: String(q ?? ''), source: String(source ?? ''), repoId: String(repoId ?? ''),
        reason: String(reason ?? ''), from: String(from ?? ''), to: String(to ?? ''), status: status ?? 'all' },
    }
  }

  /** The configured repository a decision belongs to: its own repoId first (ignored rows have no Ticket), then Ticket. */
  repoIdOfDecision(decision, config = this.readConfig().config) {
    return repoIdOfDecision(this.state, config, decision)
  }

  /** The configured repository a raw signal belongs to, via the Ticket its decision/trigger produced. */
  repoIdOfSignal(signal, config = this.readConfig().config) {
    const ticketId = this.ticketIdOfSignal(signal)
    const ticket = ticketId ? this.state.tickets?.[ticketId] : undefined
    if (!ticket) return undefined
    try { return ticketRepo(config, ticket).id } catch { return ticket.repoId }
  }

  /** Label histogram over the newest signals (all sources; only labeled rows count). */
  labelCounts(signals) {
    const labels = { correct: 0, false_wake: 0, missed_wake: 0, cleared: 0 }
    const recent = [...signals]
      .sort((left, right) => String(right.receivedAt ?? '').localeCompare(String(left.receivedAt ?? '')))
      .slice(0, LABEL_COUNTS_WINDOW)
    for (const signal of recent) {
      const rows = Array.isArray(signal.labels) ? signal.labels : []
      for (const row of rows) if (Object.hasOwn(labels, row?.label)) labels[row.label] += 1
    }
    return labels
  }

  /**
   * `POST engine/signal/:id/label` (P2 §3.1) — append one human quality label to a raw signal. Labels are append-only
   * and bounded; they never change the signal's classification, so a mislabel is corrected by adding another row.
   * → { signal } | { missing:true } | { invalid:string }
   * @param {string} signalId
   * @param {any} [options]
   */
  async labelSignal(signalId, { label, note } = {}) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return { skipped: 'stopped' }
    try {
      if (!this.signals?.loaded) await this.signals.load()
      if (!isCurrent()) return { skipped: 'stopped' }
      if (!this.signals.get(signalId)) return { missing: true }
      if (!SIGNAL_LABELS.includes(label)) return { invalid: `标注必须是 ${SIGNAL_LABELS.join(' / ')} 之一`,
        invalidI18n: { code: 'engine.signal-label-invalid', values: { labels: SIGNAL_LABELS.join(' / ') } } }
      const entry = { id: recordId('lbl'), label, at: new Date().toISOString(), actorKind: 'user' }
      if (typeof note === 'string' && note.trim()) entry.note = note.trim().slice(0, SIGNAL_NOTE_MAX)
      // Append inside the log's own critical section: reading `labels` before the commit lost one of two labels added
      // in the same tick (the second write began from the array it had read before the first one landed).
      const updated = await this.signals.commit((state) => {
        if (!isCurrent()) throw new Error('engine lifetime ended before action persistence')
        const row = state.items[signalId]
        if (!row) return undefined
        const labels = [...(Array.isArray(row.labels) ? row.labels : []), entry].slice(-MAX_SIGNAL_LABELS)
        Object.assign(row, { labels, updatedAt: new Date().toISOString() })
        return row
      })
      if (!isCurrent()) return { skipped: 'stopped' }
      if (!updated) return { missing: true }
      return { signal: updated }
    } catch (error) {
      if (!isCurrent()) return { skipped: 'stopped' }
      throw error
    }
  }

  /** One signal row for the sources page: preview text and the Ticket it did (or did not) become. */
  signalRow(signal, config = this.readConfig().config) {
    const ticketId = this.ticketIdOfSignal(signal)
    const goalId = signal.goalId ?? (ticketId ? this.state.tickets?.[ticketId]?.goalId : undefined)
    const repoId = this.repoIdOfSignal(signal, config)
    const body = String(signal.candidate?.text ?? signal.payload?.text ?? '')
    return {
      id: signal.id,
      source: signal.source,
      type: signal.type,
      status: signal.status,
      ...(signal.skipReason ? { skipReason: signal.skipReason } : {}),
      ...(signal.skipTopic ? { skipTopic: signal.skipTopic } : {}),
      ...(signal.occurredAt ? { occurredAt: signal.occurredAt } : {}),
      receivedAt: signal.receivedAt,
      textPreview: preview(body, 160),
      // U-05: the preview alone can never be read in full. Send the body only when the preview shortened it, capped so
      // one page of 20 rows stays small; the client expands it in place instead of opening a modal.
      ...(body.length > SIGNAL_ROW_TEXT_PREVIEW ? { text: body.slice(0, SIGNAL_ROW_TEXT_MAX) } : {}),
      ...(repoId ? { repoId } : {}),
      ...(signal.decisionId ? { decisionId: signal.decisionId } : {}),
      ...(ticketId ? { ticketId } : {}),
      // §13.4: the source ledger is where the facts enter a goal, so a row knows which goal it ended up in (a command
      // wrote it down when it acted, an accepted signal inherits its Ticket's goal).
      ...(goalId ? { goalId } : {}),
      labels: Array.isArray(signal.labels) ? signal.labels : [],
    }
  }

  /** The Ticket a signal is evidence of, if any (through its decision, else through the trigger it created). */
  ticketIdOfSignal(signal) {
    const decision = signal?.decisionId ? this.state.decisions?.[signal.decisionId] : undefined
    if (decision?.ticketId && this.state.tickets?.[decision.ticketId]) return decision.ticketId
    const triggerId = signal?.triggerId ?? decision?.triggerIds?.[0]
    if (!triggerId) return undefined
    const ticket = Object.values(this.state.tickets ?? {}).find(item => item.origin?.triggerId === triggerId)
    return ticket?.id
  }

  /** `GET engine/signal/:id` — the raw fact plus the decision/trigger/ticket it produced (each null when absent). */
  signalView(id) {
    const signal = this.signals?.loaded ? this.signals.get(id) : undefined
    if (!signal) return undefined
    const decision = signal.decisionId ? this.state.decisions?.[signal.decisionId] : undefined
    const triggerId = signal.triggerId ?? decision?.triggerIds?.[0]
    const trigger = triggerId ? this.state.triggers?.[triggerId] : undefined
    const ticketId = decision?.ticketId ?? this.ticketIdOfSignal(signal)
    const ticket = ticketId ? this.state.tickets?.[ticketId] : undefined
    return { signal, decision: decision ?? null, trigger: trigger ?? null, ticket: ticket ?? null }
  }

  /**
   * Finish signal bookkeeping from a confirmed intake or replay Decision. Every replay path that
   * finds the Decision already persisted calls this, so a crash between that write and the signal write cannot leave
   * a replay that reads as filtered forever.
   */
  async markReplayedSignal(signal, decision) {
    if (!signal?.id || !decision) return signal
    const status = decision.kind === 'accept' ? 'processed' : 'ignored'
    if (signal.status === status && signal.decisionId === decision.id) return signal
    return this.markSignal(signal, {
      status,
      attempts: (signal.attempts ?? 0) + 1,
      decisionId: decision.id,
      ...(decision.triggerIds?.[0] ? { triggerId: decision.triggerIds[0] } : {}),
      ...(status === 'ignored' ? { skipReason: decisionCodeOf(decision) } : {}),
      error: undefined,
    })
  }

  /**
   * `POST engine/signal/:id/replay` — re-judge a skipped/ignored/failed signal with the *current* rules (P1 §2.2).
   * Only those three states are replayable; a replay that accepts creates the Ticket the first pass filtered out.
   * Idempotent per pipeline version: replaying the same signal twice returns the first replayed Decision instead of
   * building a second Ticket.
   * → { signal, decision, ticket? } | { missing:true } | { invalid:string }
   */
  async replaySignal(id) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return { skipped: 'stopped' }
    try {
      if (!this.signals?.loaded) await this.signals.load()
      if (!isCurrent()) return { skipped: 'stopped' }
      const signal = this.signals.get(id)
      if (!signal) return { missing: true }
      const version = pipelineVersion()
      // Idempotency first: a signal already re-judged by this pipeline returns that Decision (and Ticket), wherever its
      // status has since moved — so a double click can never build a second Ticket.
      const previous = Object.values(this.state.decisions ?? {})
        .find(decision => decision.actorKind === 'replay' && decision.signalId === id && decision.pipelineVersion === version)
      if (previous) {
        const ticket = previous.ticketId ? this.state.tickets?.[previous.ticketId] : undefined
        // The stored Decision is the replay's durable placeholder; a crash between absorbing it and writing the signal
        // left the signal reading `ignored`, so the retry completes that write instead of returning the Decision alone.
        const healed = await this.markReplayedSignal(signal, previous)
        if (!isCurrent()) return { skipped: 'stopped' }
        return { signal: healed ?? signal, decision: previous, ...(ticket ? { ticket } : {}) }
      }
      if (!REPLAYABLE_SIGNAL_STATUSES.includes(signal.status)) {
        return { invalid: `信号 ${id} 当前状态是 ${signal.status}，只有被过滤/忽略/失败的信号可以重放`,
          invalidI18n: { code: 'engine.signal-replay-status', values: { signal: String(id), status: String(signal.status) } } }
      }
      const loaded = this.safeConfig()
      const config = loaded.config
      if (!config) return { invalid: 'live.json 不可用，无法重放信号',
        invalidI18n: { code: 'engine.signal-replay-config-unavailable' } }
      const candidate = /** @type {any} */ (this.candidateOfSignal(signal, config))
      // The replay is a *new* judgement: it happens now (the original event time survives on the signal itself).
      candidate.at = new Date().toISOString()
      let evaluation
      /** @type {any} */
      let built
      try {
        evaluation = evaluate(candidate, config)
        built = buildRecords(candidate, evaluation, config, candidate.threadTitle)
      } catch (error) {
        await this.failSignalSafely(signal, error)
        if (!isCurrent()) return { skipped: 'stopped' }
        return { invalid: `重放信号 ${id} 失败：${this.errorText(error)}`,
          invalidI18n: { code: 'engine.signal-replay-failed', values: { signal: String(id), detail: this.errorText(error) } } }
      }
      // The replay is a distinct actor from the automatic rules: same rules, but a human asked for this judgement.
      built.decision = { ...built.decision, actorKind: 'replay', signalId: signal.id, pipelineVersion: version,
        replayedAt: new Date().toISOString() }
      built.trigger = { ...built.trigger, evidenceEntryPoint: 'manual' }
      // A replayed accept must not create a second Ticket for a trigger that already produced one.
      const ownedTicket = signal.triggerId
        ? Object.values(this.state.tickets ?? {}).find(ticket => ticket.origin?.triggerId === signal.triggerId)
        : undefined
      if (evaluation.kind === 'accept' && ownedTicket) {
        built.decision = { ...built.decision, ticketId: ownedTicket.id }
        built.ticket = undefined
      }
      // A disabled repository receives no new work, so the replay must not claim a Decision it will never persist:
      // the panel would link to an id that a reload cannot find.
      if (!repoAcceptsWork(config, built.ticket?.repoId ?? ownedTicket?.repoId)) {
        return { invalid: `信号 ${id} 所属仓库已停用，重放不会写入判定`,
          invalidI18n: { code: 'engine.signal-replay-repo-disabled', values: { signal: String(id) } } }
      }
      // The idempotency read above happens before anything is written, so two overlapping replays both got past it and
      // each absorbed its own Ticket. Re-check inside the write: the second one returns the Decision the first one stored.
      // The Decision is also the replay's durable placeholder: it lands before the (billed) judge call, so a crash in
      // between leaves a retry that finds the stored replay instead of a judgement nothing links to.
      const duplicate = await this.state.atomic((doc) => {
        if (!isCurrent()) throw new Error('engine lifetime ended before action persistence')
        const raced = Object.values(doc.decisions ?? {})
          .find(decision => decision.actorKind === 'replay' && decision.signalId === id
            && decision.pipelineVersion === version)
        if (raced) return raced
        // The repository check above already refused a disabled repo, so the record is always persisted here.
        absorb(doc, [built])
        const ticketId = built.ticket?.id ?? ownedTicket?.id
        const ticket = ticketId ? doc.tickets?.[ticketId] : undefined
        if (ticket) {
          appendActivity(ticket, {
            kind: 'trigger', actorKind: 'user', from: signal.status, to: evaluation.kind,
            detail: `重放原始信号 ${signal.id}（${version}）`,
            refs: { signalId: signal.id, decisionId: built.decision.id },
          })
        }
        return undefined
      })
      if (!isCurrent()) return { skipped: 'stopped' }
      if (duplicate) {
        const ticket = duplicate.ticketId ? this.state.tickets?.[duplicate.ticketId] : undefined
        const healed = await this.markReplayedSignal(this.signals.get(id) ?? signal, duplicate)
        if (!isCurrent()) return { skipped: 'stopped' }
        return { signal: healed ?? signal, decision: duplicate, ...(ticket ? { ticket } : {}) }
      }
      // Shadow mode records the model's opinion on the re-judged signal too; the replay itself still follows the rules.
      // It runs only now that the Decision is durable: a crash here loses the model opinion (and a retry skips the judge
      // because the Decision exists), never the other way round.
      const shadowRecord = { ...built, decision: { ...built.decision } }
      const shadow = await this.attachShadow([shadowRecord], loaded)
      if (!isCurrent()) return { skipped: 'stopped' }
      if (shadow.judged > 0 || shadow.failed > 0) {
        await this.state.atomic((doc) => {
          if (!isCurrent()) throw new Error('engine lifetime ended before action persistence')
          const row = doc.decisions?.[built.decision.id]
          if (row && shadowRecord.decision.shadow) row.shadow = shadowRecord.decision.shadow
        })
      }
      if (!isCurrent()) return { skipped: 'stopped' }
      const updated = await this.markSignal(signal, {
        status: evaluation.kind === 'accept' ? 'processed' : 'ignored',
        attempts: (signal.attempts ?? 0) + 1,
        decisionId: built.decision.id,
        triggerId: built.trigger.id,
        ...(evaluation.kind === 'accept' ? {} : { skipReason: decisionCodeOf(built.decision) }),
        error: undefined,
      })
      if (!isCurrent()) return { skipped: 'stopped' }
      const ticketId = built.ticket?.id ?? ownedTicket?.id
      const ticket = ticketId ? this.state.tickets?.[ticketId] : undefined
      return { signal: updated ?? signal, decision: built.decision, ...(ticket ? { ticket } : {}) }
    } catch (error) {
      if (!isCurrent()) return { skipped: 'stopped' }
      throw error
    }
  }

  /**
   * `POST engine/signal/:id/accept` — 接单: file a Ticket from one raw signal, skipping the rules.
   *
   * `replaySignal` re-runs R1–R3, so it can never rescue a message those rules keep rejecting (a 高风险 word or a
   * context-only verdict). This is the operator's override for exactly that case: the candidate goes straight to a
   * Ticket, and the Decision records `actorKind: 'human'` so the ledger shows a person, not the rules, filed it.
   */
  async acceptSignal(id) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return { skipped: 'stopped' }
    try {
      if (!this.signals?.loaded) await this.signals.load()
      if (!isCurrent()) return { skipped: 'stopped' }
      const signal = this.signals.get(id)
      if (!signal) return { missing: true }
      // A group instruction is a fact, not a candidate: 目标：/收到/不对… never becomes a Ticket, not even by 接单.
      if (signal.status === 'command') return { invalid: `信号 ${id} 是一条群指令（目标：/收到/不对…），不会被接单；要开工请从目标页发起`,
        invalidI18n: { code: 'engine.signal-accept-is-command', values: { signal: String(id) } } }
      const version = pipelineVersion()
      // Idempotent: one operator-accepted Ticket per signal, wherever the signal's status has moved since.
      const previous = Object.values(this.state.decisions ?? {})
        .find(decision => decision.actorKind === 'human' && decision.signalId === id)
      if (previous) {
        const ticket = previous.ticketId ? this.state.tickets?.[previous.ticketId] : undefined
        return { signal, decision: previous, ...(ticket ? { ticket } : {}) }
      }
      const config = this.safeConfig().config
      if (!config) return { invalid: 'live.json 不可用，无法接单',
        invalidI18n: { code: 'engine.signal-accept-config-unavailable' } }
      const candidate = /** @type {any} */ (this.candidateOfSignal(signal, config))
      candidate.at = new Date().toISOString()
      // The rules are what got it wrong, so the operator's accept *is* the evaluation: nothing is re-judged here.
      const evaluation = { kind: 'accept', reason: [{ code: 'operatorAccept' }], rules: [] }
      const built = /** @type {any} */ (buildRecords(candidate, evaluation, config, candidate.threadTitle))
      built.decision = { ...built.decision, actorKind: 'human', signalId: signal.id, pipelineVersion: version,
        acceptedAt: new Date().toISOString() }
      built.trigger = { ...built.trigger, evidenceEntryPoint: 'manual' }
      // A disabled repository receives no new work, so the accept must not claim a Ticket it will never show.
      if (!repoAcceptsWork(config, built.ticket?.repoId)) {
        return { invalid: `信号 ${id} 所属仓库已停用，无法接单`,
          invalidI18n: { code: 'engine.signal-accept-repo-disabled', values: { signal: String(id) } } }
      }
      // 一步到位: filing and starting are one action for the operator — they clicked 接单, not 接单 then 干跑执行. The gate
      // is executor.enabled (autoRun only governs automatic dispatch of new Tickets), exactly like the 接单 short code.
      const kick = (ticket) => {
        if (!isCurrent() || !ticket || !['queued', 'ready'].includes(ticket.status) || this.readConfig().config.executor?.enabled !== true) return false
        void this.autoExecute([ticket.id]).catch(error =>
          this.log(`signal accept run ${ticket.id} failed: ${this.errorText(error)}`))
        return true
      }
      const duplicate = await this.state.atomic((doc) => {
        if (!isCurrent()) throw new Error('engine lifetime ended before action persistence')
        const raced = Object.values(doc.decisions ?? {})
          .find(decision => decision.actorKind === 'human' && decision.signalId === id)
        if (raced) return raced
        absorb(doc, [built])
        const ticket = built.ticket?.id ? doc.tickets?.[built.ticket.id] : undefined
        if (ticket) {
          appendActivity(ticket, {
            kind: 'trigger', actorKind: 'user', from: signal.status, to: 'accept',
            detail: `人工接单：跳过规则判定（信号 ${signal.id}）`,
            refs: { signalId: signal.id, decisionId: built.decision.id },
          })
        }
        return undefined
      })
      if (!isCurrent()) return { skipped: 'stopped' }
      const decision = duplicate ?? built.decision
      if (duplicate) {
        const healed = await this.markSignal(this.signals.get(id) ?? signal, {
          status: 'processed', attempts: (signal.attempts ?? 0) + 1, decisionId: duplicate.id,
          ...(duplicate.ticketId ? { ticketId: duplicate.ticketId } : {}),
          skipReason: undefined, skipTopic: undefined, error: undefined,
        })
        if (!isCurrent()) return { skipped: 'stopped' }
        const ticket = duplicate.ticketId ? this.state.tickets?.[duplicate.ticketId] : undefined
        return { signal: healed ?? signal, decision: duplicate, ...(ticket ? { ticket } : {}), started: kick(ticket) }
      }
      const updated = await this.markSignal(signal, {
        status: 'processed',
        attempts: (signal.attempts ?? 0) + 1,
        decisionId: built.decision.id,
        triggerId: built.trigger.id,
        skipReason: undefined,
        skipTopic: undefined,
        error: undefined,
      })
      if (!isCurrent()) return { skipped: 'stopped' }
      const ticket = decision.ticketId ? this.state.tickets?.[decision.ticketId] : undefined
      return { signal: updated ?? signal, decision, ...(ticket ? { ticket } : {}), started: kick(ticket) }
    } catch (error) {
      if (!isCurrent()) return { skipped: 'stopped' }
      throw error
    }
  }

  /**
   * `GET engine/operations?ticketId&limit` — full operation records, newest first (the status view stays light).
   * @param {any} [options]
   */
  operationsView({ ticketId, status, limit = 20 } = {}) {
    if (!this.operations?.loaded) return { items: [] }
    return { items: this.operations.list({ ticketId, status, limit }) }
  }

  /** `GET engine/evidence/:ticketId` — durable delivery rounds (AC-08); survives worktree cleanup and ledger trimming. */
  evidenceView(ticketId) {
    return this.evidence?.get(ticketId) ?? undefined
  }

  /** `GET engine/evidence/:ticketId/compare?from=&to=` — file/gate/acceptance changes between two rounds (AC-09). */
  evidenceCompare(ticketId, from, to) {
    return this.evidence?.compare(ticketId, from, to) ?? undefined
  }

  /** `GET engine/operation/:id` — one full operation record (missing ids map to 404 in the entry point). */
  operationView(id) {
    const operation = this.operations?.loaded ? this.operations.get(id) : undefined
    return operation ? { operation } : undefined
  }

  // ---------------------------------------------------------------------------
  // P2-9 run-quality rollup (p2c §1): one snapshot over the operation/acceptance/signal ledgers for 24h/7d/all.
  // Token/cost data is not available from the host yet, so `cost` is a fixed "unavailable" placeholder.
  // ---------------------------------------------------------------------------

  /**
   * `GET engine/metrics?window=` — aggregate run quality over one window. Tolerates empty/missing ledgers and old
   * records (a run without `stopReason` falls back to its status), so the overview card can render before any data.
   * @param {{window?: '24h'|'7d'|'all'}} [options]
   */
  metricsView({ window = '24h' } = {}) {
    const selected = Object.hasOwn(METRICS_WINDOWS, window) || window === 'all' ? window : '24h'
    const windowMs = METRICS_WINDOWS[selected]
    const generatedAt = new Date().toISOString()
    const windowStart = windowMs === undefined ? undefined : new Date(Date.now() - windowMs).toISOString()
    const inWindow = value => !windowStart || (typeof value === 'string' && value !== '' && value >= windowStart)

    const tickets = this.state?.tickets ?? {}
    const runMap = new Map()
    for (const run of this.operations?.loaded ? this.operations.all() : []) {
      if (run && typeof run === 'object' && run.id) runMap.set(run.id, run)
    }
    const runs = [...runMap.values()].filter(run => inWindow(run.startedAt || run.completedAt))

    // --- runs: classification + trigger/stop-reason histograms ---------------------------------------------
    const runCounts = { total: runs.length, succeeded: 0, failed: 0, stopped: 0, interrupted: 0, parked: 0,
      running: 0, repaired: 0, repairSucceeded: 0, repairExhausted: 0 }
    const triggers = {}
    const stopReasons = {}
    const failures = new Map()
    const durationsByRepo = new Map()
    const durations = []
    const repoRows = new Map()
    for (const run of runs) {
      const category = runCategoryOf(run)
      runCounts[category] += 1
      const trigger = typeof run.trigger === 'string' && run.trigger ? run.trigger : 'manual'
      triggers[trigger] = (triggers[trigger] ?? 0) + 1
      const stopReason = typeof run.stopReason === 'string' && run.stopReason ? run.stopReason : 'unknown'
      stopReasons[stopReason] = (stopReasons[stopReason] ?? 0) + 1
      if (Number(run.repair?.attempts) > 0) runCounts.repaired += 1
      if (run.repair?.status === 'succeeded') runCounts.repairSucceeded += 1
      if (run.repair?.status === 'exhausted') runCounts.repairExhausted += 1
      // Failure modes: the error text of failed/stopped runs, grouped after whitespace collapse + clip 120.
      if (category === 'failed' || category === 'stopped') {
        const reason = clipReason(run.error) || (typeof run.stopReason === 'string' && run.stopReason) || 'unknown'
        const at = typeof run.completedAt === 'string' ? run.completedAt : run.startedAt
        const entry = failures.get(reason) ?? { reason, count: 0, lastAt: undefined }
        entry.count += 1
        if (typeof at === 'string' && (!entry.lastAt || at > entry.lastAt)) entry.lastAt = at
        failures.set(reason, entry)
      }
      // Duration only for runs that actually ended (parked/running have no meaningful elapsed time yet).
      let durationMs
      if (run.status !== 'running' && run.status !== 'waiting_for_human' && typeof run.completedAt === 'string') {
        const start = Date.parse(run.startedAt ?? '')
        const end = Date.parse(run.completedAt)
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) durationMs = end - start
      }
      if (durationMs !== undefined) durations.push(durationMs)
      // Per-repository rollup (the ticket owns repoId; a run whose ticket is gone counts as `default`).
      const ticket = run.ticketId ? tickets[run.ticketId] : undefined
      const repoId = typeof ticket?.repoId === 'string' && ticket.repoId ? ticket.repoId : 'default'
      const repo = repoRows.get(repoId) ?? { repoId, total: 0, failed: 0 }
      repo.total += 1
      if (category === 'failed') repo.failed += 1
      repoRows.set(repoId, repo)
      if (durationMs !== undefined) {
        if (!durationsByRepo.has(repoId)) durationsByRepo.set(repoId, [])
        durationsByRepo.get(repoId).push(durationMs)
      }
    }
    durations.sort((left, right) => left - right)
    const totalMs = durations.reduce((sum, value) => sum + value, 0)
    const duration = {
      avgMs: durations.length ? Math.round(totalMs / durations.length) : 0,
      p50Ms: percentileOf(durations, 0.5),
      p95Ms: percentileOf(durations, 0.95),
      totalMs,
    }
    const failureReasons = [...failures.values()]
      .sort((left, right) => right.count - left.count
        || String(right.lastAt ?? '').localeCompare(String(left.lastAt ?? ''))
        || String(left.reason).localeCompare(String(right.reason)))
      .slice(0, METRICS_FAILURE_LIMIT)
    const byRepo = [...repoRows.values()].map((row) => {
      const repoDurations = durationsByRepo.get(row.repoId) ?? []
      const rowTotal = repoDurations.reduce((sum, value) => sum + value, 0)
      return { ...row, ...(repoDurations.length ? { avgMs: Math.round(rowTotal / repoDurations.length) } : {}) }
    }).sort((left, right) => right.total - left.total || String(left.repoId).localeCompare(String(right.repoId)))

    // --- acceptance: rounds started in the window, then the human outcome -----------------------------------
    const acceptance = { rounds: 0, delivered: 0, failed: 0, errored: 0, accepted: 0, rejected: 0, avgRoundsToAccept: 0 }
    const acceptedRoundCounts = []
    for (const record of this.acceptance?.loaded ? this.acceptance.all() : []) {
      const rounds = Array.isArray(record?.rounds) ? record.rounds : []
      const windowRounds = rounds.filter(round => inWindow(round?.startedAt))
      acceptance.rounds += windowRounds.length
      for (const round of windowRounds) {
        if (round.status === 'delivered') acceptance.delivered += 1
        else if (round.status === 'failed') acceptance.failed += 1
        else if (round.status === 'errored') acceptance.errored += 1
      }
      // A human decision is a record-level fact (acceptedAt/rejectedAt); legacy records may only carry it on a round.
      const roundDecision = decision => rounds.some(round => round?.userDecision?.decision === decision && inWindow(round.startedAt))
      if (record?.status === 'accepted' && (!windowStart || inWindow(record.acceptedAt) || roundDecision('accepted'))) {
        acceptance.accepted += 1
        let acceptedRound = 0
        for (let index = rounds.length - 1; index >= 0; index -= 1) {
          if (rounds[index]?.userDecision?.decision === 'accepted') { acceptedRound = index + 1; break }
          if (index === 0 && !acceptedRound) acceptedRound = rounds.length || 1
        }
        acceptedRoundCounts.push(acceptedRound || 1)
      }
      if (record?.status === 'rejected' && (!windowStart || inWindow(record.rejectedAt) || roundDecision('rejected'))) {
        acceptance.rejected += 1
      }
    }
    if (acceptedRoundCounts.length) {
      const sum = acceptedRoundCounts.reduce((total, value) => total + value, 0)
      acceptance.avgRoundsToAccept = Math.round((sum / acceptedRoundCounts.length) * 100) / 100
    }

    // --- signals: raw facts plus their human quality labels ------------------------------------------------
    const signals = { total: 0, processed: 0, ignored: 0, skipped: 0, failed: 0,
      labels: { correct: 0, false_wake: 0, missed_wake: 0, cleared: 0 } }
    for (const signal of this.signals?.loaded ? this.signals.all() : []) {
      if (!inWindow(signal?.receivedAt)) continue
      signals.total += 1
      if (['processed', 'ignored', 'skipped', 'failed'].includes(signal.status)) signals[signal.status] += 1
      for (const label of Array.isArray(signal.labels) ? signal.labels : []) {
        if (Object.hasOwn(signals.labels, label?.label)) signals.labels[label.label] += 1
      }
    }

    // --- human actions / lead time / rework: the goal ledger is where people actually stepped in ----------------
    const humanEvents = { total: 0, byKind: {} }
    const humanGoals = { opened: 0, closed: 0, avgLeadMs: 0, p50LeadMs: 0 }
    let humanCorrections = 0
    const correctedGoalIds = new Set()
    const leadTimes = []
    const atMs = (value) => {
      const numeric = Number(value)
      if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric
      const parsed = Date.parse(value ?? '')
      return Number.isFinite(parsed) ? parsed : undefined
    }
    const startMs = windowStart ? Date.parse(windowStart) : undefined
    const inWindowAt = (value) => {
      const when = atMs(value)
      return when !== undefined && (startMs === undefined || when >= startMs)
    }
    for (const goal of this.goals?.loaded ? this.goals.list() : []) {
      if (inWindowAt(goal?.createdAt)) humanGoals.opened += 1
      if (goal?.state === 'done') {
        const closedAt = atMs(goal.updatedAt) ?? (Array.isArray(goal.activity) ? goal.activity.map(entry => atMs(entry?.at)).filter(Boolean).at(-1) : undefined)
        if (closedAt !== undefined && (startMs === undefined || closedAt >= startMs)) {
          humanGoals.closed += 1
          const openedAt = atMs(goal.createdAt)
          if (openedAt !== undefined && closedAt >= openedAt) leadTimes.push(closedAt - openedAt)
        }
      }
      for (const entry of Array.isArray(goal?.activity) ? goal.activity : []) {
        const kind = String(entry?.kind ?? '')
        if (!METRICS_HUMAN_EVENT_KINDS.has(kind) || !inWindowAt(entry?.at)) continue
        humanEvents.total += 1
        humanEvents.byKind[kind] = (humanEvents.byKind[kind] ?? 0) + 1
        if (kind === 'correction') {
          humanCorrections += 1
          correctedGoalIds.add(goal.id)
        }
      }
    }
    leadTimes.sort((left, right) => left - right)
    if (leadTimes.length) {
      humanGoals.avgLeadMs = Math.round(leadTimes.reduce((sum, value) => sum + value, 0) / leadTimes.length)
      humanGoals.p50LeadMs = percentileOf(leadTimes, 0.5)
    }

    // --- workflow decisions and waits (AC-033): persisted on the goal ledger, so the 500-run / 200-activity windows
    // cannot hide them. A decision is human labour; a waiting interval is blocked time and is reported apart.
    const workflowEvents = { total: 0, byKind: {} }
    const workflowDecisions = { total: 0, byDecision: {} }
    const workflowByGoal = []
    const workflowWaits = { count: 0, totalMs: 0 }
    const workflowStores = this.goals?.workflowStores
    if (workflowStores && typeof workflowStores.values === 'function') {
      for (const store of workflowStores.values()) {
        let ledger
        try { ledger = store?.loaded ? store.ensureLoaded() : undefined } catch { ledger = undefined }
        if (!ledger) continue
        let goalEvents = 0
        let goalWaitMs = 0
        let goalWaits = 0
        const participants = new Set()
        for (const ref of Array.isArray(ledger.recordRefs) ? ledger.recordRefs : []) {
          if (ref?.kind !== 'decision' || !inWindowAt(ref.at)) continue
          const decision = String(ref.decision ?? 'decision')
          const kind = `workflow-${decision}`
          workflowDecisions.total += 1
          workflowDecisions.byDecision[decision] = (workflowDecisions.byDecision[decision] ?? 0) + 1
          humanEvents.total += 1
          humanEvents.byKind[kind] = (humanEvents.byKind[kind] ?? 0) + 1
          workflowEvents.total += 1
          workflowEvents.byKind[kind] = (workflowEvents.byKind[kind] ?? 0) + 1
          goalEvents += 1
          if (ref.actor?.id) participants.add(String(ref.actor.id))
        }
        const counted = (fromValue, toValue) => {
          const to = atMs(toValue)
          if (to === undefined || (startMs !== undefined && to < startMs)) return 0
          const from = Math.max(atMs(fromValue) ?? to, startMs ?? Number.NEGATIVE_INFINITY)
          return Math.max(0, to - from)
        }
        // R06：window=all 直接读持久累计；明细可能已被折叠/裁剪，不能用它代表终身总额。
        const totals = ledger.waitTotals
        if (selected === 'all' && totals && Number.isFinite(Number(totals.ms))) {
          goalWaits += Number(totals.count ?? 0)
          goalWaitMs += Number(totals.ms ?? 0)
        } else {
          for (const wait of Array.isArray(ledger.waits) ? ledger.waits : []) {
            const ms = counted(wait?.from, wait?.to)
            if (!ms) continue
            goalWaits += Number(wait?.count ?? 1)
            goalWaitMs += ms
          }
        }
        // A node still parked when the snapshot is taken has not finished its wait yet: count the elapsed part.
        const nowMs = Date.now()
        for (const node of Array.isArray(ledger.nodes) ? ledger.nodes : []) {
          if (!['waiting-human', 'waiting-external'].includes(String(node?.status)) || !node.waitingSince) continue
          const from = atMs(node.waitingSince)
          if (from === undefined) continue
          const start = Math.max(from, startMs ?? Number.NEGATIVE_INFINITY)
          if (nowMs <= start) continue
          goalWaits += 1
          goalWaitMs += nowMs - start
        }
        if (goalEvents || goalWaits || participants.size) {
          workflowByGoal.push({ goalId: String(ledger.goalId ?? store.goalId ?? ''),
            events: goalEvents, waits: goalWaits, waitMs: goalWaitMs, participants: [...participants].sort() })
        }
        workflowWaits.count += goalWaits
        workflowWaits.totalMs += goalWaitMs
      }
    }

    // --- usage coverage: only what workers reported; a missing figure is not zero --------------------------------
    let usageReported = 0
    for (const run of runs) {
      const usage = run?.usage && typeof run.usage === 'object' ? run.usage : undefined
      if (!usage) continue
      const known = ['total_tokens', 'totalTokens', 'input_tokens', 'inputTokens', 'output_tokens', 'outputTokens']
        .some(key => Number.isFinite(Number(usage[key])))
      if (known) usageReported += 1
    }

    return {
      window: selected,
      ...(windowStart ? { windowStart } : {}),
      generatedAt,
      runs: runCounts,
      duration,
      triggers,
      stopReasons,
      failureReasons,
      byRepo,
      acceptance,
      signals,
      human: {
        events: humanEvents,
        goals: humanGoals,
        rework: { repairedRuns: runCounts.repaired, corrections: humanCorrections,
          correctedGoals: correctedGoalIds.size },
        // AC-033：工作流决定（确认/绑定/处理 finding/重试/改派）与等待分开统计；等待不是人工劳动。
        workflow: {
          events: workflowEvents,
          decisions: workflowDecisions,
          waits: workflowWaits,
          byGoal: workflowByGoal,
        },
      },
      usage: {
        runs: runs.length,
        reported: usageReported,
        coverage: runs.length ? Math.round((usageReported / runs.length) * 100) : 0,
        note: METRICS_USAGE_NOTE,
      },
      cost: { available: false, note: METRICS_COST_NOTE },
    }
  }

  // ---------------------------------------------------------------------------
  // P1-3 acceptance rounds: the engine owns the human side (accept/reject/close/verify) of the ledger the executor
  // fills round by round; `ticketView.acceptance` is what the panel renders.
  // ---------------------------------------------------------------------------

  /**
   * Mirror a human accept/reject onto the latest acceptance round (creating the record when the executor made none).
   * @param {string} ticketId
   * @param {any} [options]
   */
  async recordAcceptanceDecision(ticketId, { ok = true, note, intents = [], at } = {}) {
    if (!this.acceptance?.loaded) return undefined
    const ticket = this.state.tickets?.[ticketId]
    const decision = ok ? 'accepted' : 'rejected'
    const when = typeof at === 'string' && at ? at : new Date().toISOString()
    const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 500) : undefined
    const cleanIntents = (Array.isArray(intents) ? intents : []).filter(value => ACCEPTANCE_INTENTS.includes(value)).slice(0, 5)
    return this.acceptance.update(ticketId, (record) => {
      record.status = decision
      if (ok) record.acceptedAt = when
      else record.rejectedAt = when
      const latest = Array.isArray(record.rounds) ? record.rounds.at(-1) : undefined
      if (latest) {
        latest.userDecision = {
          decision,
          at: when,
          ...(cleanNote ? { note: cleanNote } : {}),
          ...(cleanIntents.length ? { intents: cleanIntents } : {}),
        }
      }
      return record
    }, { requirement: typeof ticket?.title === 'string' ? ticket.title.slice(0, 500) : undefined })
  }

  /**
   * P1 §4.2: a successful verification (deployed/merged) completes the latest round. Guarded by `verifying`, so it is
   * idempotent no matter how many verification passes observe the same deployment.
   */
  async markAcceptanceDelivered(ticketId) {
    if (!this.acceptance?.loaded) return undefined
    const record = this.acceptance.get(ticketId)
    if (!record) return undefined
    let changed = false
    return this.acceptance.update(ticketId, (current) => {
      const round = Array.isArray(current.rounds) ? current.rounds.at(-1) : undefined
      if (round && round.status === 'verifying') {
        round.status = 'delivered'
        round.completedAt = round.completedAt ?? new Date().toISOString()
        changed = true
      }
      return current
    }, { persistIf: () => changed })
  }

  /** `GET engine/search?q=` — cross-record lookup over the live state (tickets, threads, message text). */
  searchView(query = '') {
    const q = String(query ?? '').trim().toLowerCase()
    if (!q) return { query: '', tickets: [], threads: [], triggers: [], total: 0 }
    const match = value => String(value ?? '').toLowerCase().includes(q)
    const config = this.readConfig().config
    const tickets = this.ticketIdsInOrder().map(id => this.state.tickets[id]).filter(Boolean)
      .filter(ticket => match(ticket.title) || match(ticket.body))
      .sort((left, right) => String(right.updatedAt ?? right.createdAt ?? '').localeCompare(String(left.updatedAt ?? left.createdAt ?? '')))
      .slice(0, 6)
      .map(ticket => ({ id: ticket.id, title: ticket.title ?? '', status: ticket.status ?? '',
        repoId: ticketRepo(config, ticket)?.id, updatedAt: ticket.updatedAt ?? ticket.createdAt }))
    const threads = Object.values(this.state.threads ?? {}).filter(thread => match(thread.title))
      .sort((left, right) => String(right.lastAt ?? '').localeCompare(String(left.lastAt ?? ''))).slice(0, 6)
      .map(thread => ({ key: thread.key, title: thread.title ?? thread.key,
        source: thread.source ?? String(thread.key ?? '').split(':')[0], lastAt: thread.lastAt }))
    const triggers = Object.values(this.state.triggers ?? {}).filter(trigger => match(trigger.text))
      .sort((left, right) => String(right.at ?? '').localeCompare(String(left.at ?? ''))).slice(0, 8)
      .map(trigger => ({ id: trigger.id, text: preview(trigger.text ?? '', 120), at: trigger.at,
        threadKey: trigger.threads?.[0], channelId: trigger.channel?.address?.channelId }))
    return { query: String(query), tickets, threads, triggers, total: tickets.length + threads.length + triggers.length }
  }

  /**
   * Ask one active Ticket to stop (P2 review §2): the flag is durable, the executor checks it at every stage boundary,
   * and the run/ticket keep what happened so far. Repeated requests are idempotent, and nothing after the check
   * (gates/commit/push/MR) runs for a stopped Ticket.
   * @param {string} ticketId
   * @param {any} [options]
   */
  async requestStop(ticketId, { by, note, terminal = false } = {}) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return { skipped: 'stopped' }
    const inspect = ticket => {
      if (!ticket) return { missing: true }
      const active = ['working', 'running', 'queued', 'preparing'].includes(ticket.status)
      if (!active) {
        if (ticket.status === 'ready' && ticket.stop) return { stopping: false, status: 'ready', ticket, alreadyStopped: true }
        if (ticket.status === 'awaiting-answer') {
          return { invalid: '工单正在等 worker 的提问：请先在详情页回答；如果不需要这次改动，可以忽略这张工单。',
            invalidI18n: { code: 'engine.stop-awaiting-answer' } }
        }
        return { invalid: `工单当前状态为 ${ticket.status}，没有可停止的执行`,
          invalidI18n: { code: 'engine.stop-no-execution', values: { status: String(ticket.status) } } }
      }
      if (ticket.status !== 'queued' && ticket.stopRequested) {
        // D-06: an existing non-terminal stop request is upgraded when the goal stop requires a terminal landing.
        if (terminal === true && ticket.stopRequested.terminal !== true) return undefined
        return { stopping: ticket.status === 'working' || ticket.status === 'running', ticket }
      }
      return undefined
    }
    const early = inspect(this.state.tickets[ticketId])
    if (early) return early
    const at = new Date().toISOString()
    try {
      const result = await this.state.atomic(doc => {
        if (!isCurrent()) throw new Error('engine lifetime ended before stop request persistence')
        const ticket = doc.tickets[ticketId]
        const current = inspect(ticket)
        if (current) return current
        const existing = ticket.stopRequested && typeof ticket.stopRequested === 'object' ? ticket.stopRequested : null
        const requested = { ...(existing ?? { at, ...(by ? { by: String(by).slice(0, 120) } : {}),
          ...(note ? { note: String(note).slice(0, 500) } : {}) }), ...(terminal === true ? { terminal: true } : {}) }
        // Both the stop flag and its activity belong to this transaction: a rejected save restores the prior graph.
        if (ticket.status === 'queued') {
          ticket.stop = { ...requested, confirmedAt: at, runId: ticket.runId ?? null,
            mode: terminal === true ? 'goal-stopped' : 'queued' }
          delete ticket.stopRequested
          ticket.status = terminal === true ? 'stopped' : 'ready'
          if (terminal === true) ticket.stage = 'done'
          ticket.updatedAt = at
          appendActivity(ticket, { kind: 'run', actorKind: 'user',
            detail: terminal === true ? '目标已停止：排队工单收口' : '已停止排队中的工单', at,
            ...(ticket.runId ? { refs: { runId: ticket.runId } } : {}) })
          return { stopping: false, status: ticket.status, ticket }
        }
        ticket.stopRequested = requested
        ticket.updatedAt = at
        appendActivity(ticket, { kind: 'run', actorKind: 'user', detail: '请求停止执行', at,
          refs: { runId: ticket.runId } })
        return { stopping: ticket.status === 'working' || ticket.status === 'running', ticket }
      })
      if (!isCurrent()) return { skipped: 'stopped' }
      if (result.ticket) this.log(result.status === 'stopped' || result.status === 'ready'
        ? `stop confirmed for queued ${ticketId}`
        : `stop requested for ${ticketId}${result.stopping ? ' (running)' : ''}`)
      return result
    } catch (error) {
      if (!isCurrent()) return { skipped: 'stopped' }
      throw error
    }
  }

  /**
   * AC-FIX-RUNTIME-02：核对一次已中断且不可恢复的运行，记录核对者/原因/时间并放行启动新运行。
   * 旧 run 的 status/interruption/steps 保持不变；同一 run 重复核对幂等返回首次记录。
   * @param {string} ticketId
   * @param {{runId?: string, reason?: string, by?: string}} [options]
   */
  async acknowledgeInterruptedRun(ticketId, { runId, reason, by } = {}) {
    const lifecycleToken = this.lifecycleToken
    const isCurrent = () => !this.disposed && this.lifecycleToken === lifecycleToken
    if (!isCurrent()) return { skipped: 'stopped' }
    if (typeof runId !== 'string' || !runId.trim()) {
      return { invalid: '缺少待核对的运行 ID',
        invalidI18n: { code: 'routes.acknowledge-run-id-required' } }
    }
    const cleanReason = typeof reason === 'string' ? reason.trim() : ''
    if (!cleanReason || cleanReason.length > 500) {
      return { invalid: '核对原因不能为空且不超过 500 字',
        invalidI18n: { code: 'routes.acknowledge-reason-required' } }
    }
    const id = runId.trim()
    const cleanBy = typeof by === 'string' && by.trim() ? by.trim().slice(0, 120) : 'local-operator'
    const inspectRun = ticket => {
      if (!ticket) return { missing: true }
      const run = (this.operations?.loaded ? this.operations.get(id) : undefined)
        ?? (Array.isArray(this.state.runs) ? this.state.runs.find(item => item?.id === id) : undefined)
      if (!run) {
        if (ticket.runId !== id) {
          return { invalid: '待核对的运行已变化，请刷新后重试',
            invalidI18n: { code: 'executor.run-changed' } }
        }
        return { invalid: '当前运行不是待核对的中断运行',
          invalidI18n: { code: 'executor.run-not-unverified' } }
      }
      if (run.ticketId !== ticket.id || (ticket.runId && ticket.runId !== id)) {
        return { invalid: '待核对的运行已变化，请刷新后重试',
          invalidI18n: { code: 'executor.run-changed' } }
      }
      const interruptedUnverified = run.status === 'interrupted' && run.interruption?.canResume === false
      if (!interruptedUnverified && !runNeedsExitVerification(run, ticket)) {
        return { invalid: '当前运行不是待核对的中断运行',
          invalidI18n: { code: 'executor.run-not-unverified' } }
      }
      if (ticket.links?.runChecks?.[id]) {
        return { already: true, ticket, acknowledgement: ticket.links.runChecks[id] }
      }
      return undefined
    }
    const early = inspectRun(this.state.tickets?.[ticketId])
    if (early) return early
    const at = new Date().toISOString()
    try {
      const result = await this.state.atomic(doc => {
        if (!isCurrent()) throw new Error('engine lifetime ended before run acknowledgement persistence')
        const ticket = doc.tickets[ticketId]
        const current = inspectRun(ticket)
        if (current) return current
        const acknowledgement = { runId: id, by: cleanBy, reason: cleanReason, at }
        ticket.links = { ...(ticket.links ?? {}), runChecks: { ...(ticket.links?.runChecks ?? {}), [id]: acknowledgement } }
        ticket.updatedAt = at
        appendActivity(ticket, { kind: 'run-check', actorKind: 'user',
          detail: `已核对中断运行并放行新运行：${cleanReason}`, at, refs: { runId: id } })
        return { ticket, acknowledgement, already: false }
      })
      if (!isCurrent()) return { skipped: 'stopped' }
      if (result.ticket && !result.already) this.log(`run ${id} acknowledged for ${ticketId}`)
      return result
    } catch (error) {
      if (!isCurrent()) return { skipped: 'stopped' }
      throw error
    }
  }

  /** Remove a pending stop request before retrying/resuming; a no-op when none exists. */
  clearStopRequest(ticketId) {
    const ticket = this.state.tickets[ticketId]
    if (!ticket || !ticket.stopRequested) return false
    delete ticket.stopRequested
    ticket.updatedAt = new Date().toISOString()
    return true
  }

  isStopRequested(ticketId) { return Boolean(this.state.tickets[ticketId]?.stopRequested) }

  /**
   * What the executor polls: an explicit stop request, or the engine itself going away (plugin disabled/reloaded).
   * Exposed separately from `isStopRequested` so stop bookkeeping (`confirmStopOnAuthoritative`) still records only
   * the human's request.
   */
  runStopRequested(ticketId) {
    if (this.disposed) return true
    return this.isStopRequested(ticketId)
  }

  /**
   * Record a human acceptance decision for a deployed Ticket (`POST engine/ticket/:id/accept`, contract §4 extension).
   * The deploy status and all its evidence stay untouched; `links.acceptance` is added, and an accepted Ticket also
   * best-effort removes its local worktree/feature branch, plus the remote feature branch once verify proved it merged
   * (`links.cleanup`; rejection keeps them for the next fix).
   * → { ticket, cleanup? } | { missing: true } | { invalid: string }
   * @param {any} [options]
   */
  async acceptTicket({ ticketId, ok = true, note, intents } = {}) {
    const ticket = this.state.tickets?.[ticketId]
    if (!ticket) return { missing: true }
    const config = this.readConfig().config
    const repo = ticketRepo(config, ticket)
    const mode = repo?.acceptance ?? 'deployed'
    if (mode === 'merged') {
      const merged = ticket.status === 'merged' || ticket.links?.verification?.merged === true
      if (!merged) {
        return { invalid: `工单 ${ticketId} 当前状态是 ${ticket.status}，${repo?.name ?? '该仓库'} 需要 MR 合入 ${repo?.gitlab.targetBranch ?? '目标分支'} 后才能验收`,
          invalidI18n: { code: 'engine.accept-needs-merge', values: {
            ticket: String(ticketId), status: String(ticket.status), repo: String(repo?.name ?? '—'),
            target: String(repo?.gitlab.targetBranch ?? '—') } } }
      }
    } else if (ticket.status !== 'deployed') {
      return { invalid: `工单 ${ticketId} 当前状态是 ${ticket.status}，只有已部署 UAT 的工单可以验收`,
        invalidI18n: { code: 'engine.accept-needs-deployed', values: { ticket: String(ticketId), status: String(ticket.status) } } }
    }
    const acceptance = {
      ok: ok !== false,
      at: new Date().toISOString(),
      ...ticket.links?.verification?.at ? { verificationAt: ticket.links.verification.at } : {},
      ...typeof note === 'string' && note.trim() ? { note: note.trim().slice(0, 500) } : {},
    }
    const cleanIntents = Array.isArray(intents)
      ? intents.filter(value => ACCEPTANCE_INTENTS.includes(value)).slice(0, 5) : []
    // Acceptance is terminal for the local workspace: record the sign-off first, then best-effort clean the
    // worktree/branch. A cleanup failure must not roll back the human decision, so it is reported separately.
    await this.state.atomic((doc) => {
      const current = doc.tickets[ticketId]
      doc.tickets[ticketId] = { ...current, links: { ...current.links, acceptance } }
      appendActivity(doc.tickets[ticketId], {
        kind: 'acceptance', actorKind: 'user', from: current.status,
        to: acceptance.ok ? 'accepted' : 'rejected',
        detail: [acceptance.note, cleanIntents.length ? `intents: ${cleanIntents.join('/')}` : undefined].filter(Boolean).join(' · '),
        refs: { acceptanceAt: acceptance.at, ...(cleanIntents.length ? { intents: cleanIntents } : {}) },
      })
    })
    // P1 §4.2: mirror the human decision onto the acceptance round (the legacy `links.acceptance` above stays).
    await this.recordAcceptanceDecision(ticketId, { ok: acceptance.ok, note: acceptance.note, intents: cleanIntents,
      at: acceptance.at }).catch(error => this.log(`record acceptance ${ticketId} failed: ${this.errorText(error)}`))
    // AC-05/08: the human decision is its own evidence entry; the delivery round keeps its own gate/files facts.
    await this.evidence?.updateLatest(ticketId, {
      human: { decision: acceptance.ok ? 'accept' : 'reject', note: acceptance.note ?? '', at: acceptance.at },
      platform: { accepted: acceptance.ok === true },
    }).catch(error => this.log(`record evidence acceptance ${ticketId} failed: ${this.errorText(error)}`))
    let cleanup
    if (acceptance.ok) {
      const path = ticket.links?.worktree
      const branch = ticket.links?.branch
      if (repo && (path || branch)) {
        const remove = this.deps.removeWorktree ?? removeWorktree
        try {
          const result = await remove({ repo: repo.repo,
            path: path ?? (repo.worktreeRoot ? join(repo.worktreeRoot, ticketId) : undefined),
            branch, timeoutMs: 120_000 })
          cleanup = { ...result, at: acceptance.at }
          if (path && !result.worktreeRemoved && existsSync(path)) {
            cleanup.failed = `无法删除工作树：${path}`
            cleanup.failedI18n = { code: 'engine.cleanup-worktree-failed', values: { path: String(path) } }
          } else if (branch && !result.branchRemoved && !result.branchKept) {
            cleanup.failed = `无法删除本地分支：${branch}`
            cleanup.failedI18n = { code: 'engine.cleanup-branch-failed', values: { branch: String(branch) } }
          }
        } catch (error) {
          cleanup = { failed: error instanceof Error ? error.message : String(error), at: acceptance.at }
        }
        // A merged feature branch is dead weight on origin (GitHub's auto-pr workflow already landed it). Deletion is
        // best-effort: a failure is recorded and logged, but never rolls back the human acceptance. Only this Ticket's
        // own branch qualifies: a bare `feature/` prefix test also deleted a branch the operator had pointed the Ticket
        // at, and missed every repository whose `featurePrefix` is not the default.
        const ownBranch = `${repo?.featurePrefix ?? 'feature/'}${ticketId}`
        if (repo?.repo && cleanup && ticket.links?.verification?.merged === true
          && typeof branch === 'string' && branch === ownBranch) {
          const removeRemote = this.deps.deleteRemoteBranch ?? deleteRemoteBranch
          try {
            const remote = await removeRemote({ repo: repo.repo, branch, timeoutMs: 120_000 })
            cleanup.remoteBranchDeleted = remote?.deleted === true
          } catch (error) {
            cleanup.remoteBranchError = this.errorText(error)
            this.log(`cleanup remote branch ${branch} failed: ${cleanup.remoteBranchError}`)
          }
        }
        await this.state.atomic((doc) => {
          const current = doc.tickets[ticketId]
          doc.tickets[ticketId] = { ...current, links: { ...current.links, cleanup } }
        })
      }
    }
    const current = this.state.tickets[ticketId]
    return { ticket: current ?? { ...ticket, links: { ...ticket.links, acceptance } }, cleanup }
  }

  /**
   * Human decision to stop chasing a failed/unused Ticket: hide it from "needs you" and remove its local worktree/branch.
   * @param {any} [options]
   */
  async dismissTicket({ ticketId, note } = {}) {
    const ticket = this.state.tickets?.[ticketId]
    if (!ticket) return { missing: true }
    // D2-04: `awaiting-answer` is included on purpose. A question the operator will not answer used to leave the
    // Ticket parked forever (stop/answer/revision all refused), with its worktree and branch left on disk.
    const dismissable = ['failed', 'ci-failed', 'deploy-failed', 'queued', 'ready', 'awaiting-answer']
    if (!dismissable.includes(ticket.status)) {
      return { invalid: `工单 ${ticketId} 当前状态是 ${ticket.status}，只有失败、等待回答或尚未开始的工单可以忽略`,
        invalidI18n: { code: 'engine.dismiss-wrong-status', values: { ticket: String(ticketId), status: String(ticket.status) } } }
    }
    const dismissed = { at: new Date().toISOString(), ...typeof note === 'string' && note.trim() ? { note: note.trim().slice(0, 500) } : {} }
    // A dismissed Ticket has no further purpose: remove its local worktree and feature branch (the remote branch is
    // left alone — failed tickets normally never pushed). Cleanup failure aborts the dismissal so nothing is hidden
    // while its files linger on disk.
    const config = this.readConfig().config
    const repo = ticketRepo(config, ticket)
    let cleanup
    const path = ticket.links?.worktree
    const branch = ticket.links?.branch
    if (repo && (path || branch)) {
      const remove = this.deps.removeWorktree ?? removeWorktree
      try {
        cleanup = await remove({ repo: repo.repo, path: path ?? (repo.worktreeRoot ? join(repo.worktreeRoot, ticketId) : undefined),
          branch, timeoutMs: 120_000 })
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return { cleanupFailed: `无法清理工单的工作树/分支：${detail}`,
          cleanupFailedI18n: { code: 'engine.cleanup-failed', values: { detail } } }
      }
      if (path && !cleanup.worktreeRemoved && existsSync(path)) {
        return { cleanupFailed: `无法删除工单工作树：${path}`,
          cleanupFailedI18n: { code: 'engine.cleanup-remove-worktree-failed', values: { path: String(path) } } }
      }
      if (branch && !cleanup.branchRemoved && !cleanup.branchKept) {
        return { cleanupFailed: `无法删除本地分支：${branch}`,
          cleanupFailedI18n: { code: 'engine.cleanup-remove-branch-failed', values: { branch: String(branch) } } }
      }
    }
    // The parked run of an abandoned question never reached a terminal state; settle it so the panel does not keep
    // showing a run that is "waiting on you" for a Ticket that no longer exists in the queue.
    let abandonedRun
    if (ticket.status === 'awaiting-answer' && ticket.runId && this.operations?.loaded) {
      const parked = this.operations.get(ticket.runId)
      if (parked && (parked.status === 'waiting_for_human' || parked.status === 'running')) {
        const at = dismissed.at
        abandonedRun = { ...parked, status: 'failed', stopReason: 'abandoned', errorCode: 'abandoned',
          error: 'abandoned by human: the question was never answered', completedAt: at, leaseAt: at,
          steps: [...(parked.steps ?? []), { name: 'abandoned', at, state: 'stopped',
            message: '工单被忽略，执行未再继续' }] }
        try {
          await this.operations.save(abandonedRun)
        } catch (error) {
          this.log(`settle abandoned run ${ticket.runId} failed: ${this.errorText(error)}`)
        }
      }
    }
    await this.state.atomic((doc) => {
      const current = doc.tickets[ticketId]
      doc.tickets[ticketId] = { ...current, status: 'dismissed', stage: 'done', updatedAt: dismissed.at,
        ...current.pendingQuestion !== undefined ? { pendingQuestion: undefined } : {},
        ...current.stopRequested !== undefined ? { stopRequested: undefined } : {},
        links: { ...current.links, dismissed, ...cleanup ? { cleanup } : {} } }
      if (abandonedRun) {
        doc.runs = (doc.runs ?? []).map(run => run.id === abandonedRun.id ? summarizeRun(abandonedRun) : run)
      }
      appendActivity(doc.tickets[ticketId], {
        kind: 'dismiss', actorKind: 'user', from: current.status, to: 'dismissed',
        detail: dismissed.note ?? (current.status === 'awaiting-answer' ? '放弃等待中的提问' : undefined),
        refs: { dismissedAt: dismissed.at, ...abandonedRun ? { abandonedRunId: abandonedRun.id } : {} },
      })
    })
    // P1 §4.2: a dismissed Ticket closes its acceptance record (an absent record is created closed, so the panel can
    // still show "this delivery was abandoned" rather than a hole in the ledger).
    if (this.acceptance?.loaded) {
      await this.acceptance.update(ticketId, (record) => {
        record.status = 'closed'
        record.closedAt = record.closedAt ?? dismissed.at
        return record
      }, { requirement: typeof ticket.title === 'string' ? ticket.title.slice(0, 500) : undefined })
        .catch(error => this.log(`close acceptance ${ticketId} failed: ${this.errorText(error)}`))
    }
    return { ticket: this.state.tickets[ticketId], cleanup }
  }

  /**
   * Record a late failure of an asynchronous action on the Ticket timeline. The publish/revision routes answer before
   * the work finishes, so without this the only trace of a refused publish was a warning in the host log.
   */
  async noteTicketProblem(ticketId, detail) {
    const text = typeof detail === 'string' ? detail.trim() : ''
    if (!ticketId || !text) return
    try {
      await this.state.atomic((doc) => {
        const ticket = doc.tickets?.[ticketId]
        if (!ticket) return
        appendActivity(ticket, { kind: 'status', actorKind: 'system', detail: text })
        ticket.updatedAt = new Date().toISOString()
      })
    } catch { /* best effort: the host log already has the failure */ }
  }

  /**
   * Append one human requirement revision to a Ticket. The caller (the revision route) reruns the Ticket after this;
   * keeping revisions instead of rewriting `body` preserves the original request and hands the worker the new rules in
   * order. A Ticket that is running, parked on a question, ended or accepted has no revision slot.
   * → { ticket, revision } | { missing:true } | { invalid:string }
   */
  async addRevision(ticketId, text) {
    const ticket = this.state.tickets?.[ticketId]
    if (!ticket) return { missing: true }
    const value = typeof text === 'string' ? text.trim() : ''
    if (!value) return { invalid: '追加要求不能为空', invalidI18n: { code: 'engine.revision-empty' } }
    if (value.length > REVISION_MAX) return { invalid: `追加要求不能超过 ${REVISION_MAX} 个字符`,
      invalidI18n: { code: 'engine.revision-too-long', values: { limit: REVISION_MAX } } }
    if (ticket.status === 'working') return { invalid: '工单正在执行，等这一轮结束后再追加要求',
      invalidI18n: { code: 'engine.revision-while-working' } }
    if (ticket.status === 'awaiting-answer') return { invalid: '工单在等你回答 worker 的问题，请先用「回答」',
      invalidI18n: { code: 'engine.revision-awaiting-answer' } }
    if (['dismissed', 'closed'].includes(ticket.status)) return { invalid: '工单已结束，不能再追加要求',
      invalidI18n: { code: 'engine.revision-ended' } }
    if (ticket.links?.acceptance?.ok === true) return { invalid: '工单已验收，不能再追加要求',
      invalidI18n: { code: 'engine.revision-accepted' } }
    const at = new Date().toISOString()
    const revision = { id: recordId('rev'), at, text: value, actorKind: 'user' }
    await this.state.atomic((doc) => {
      const current = doc.tickets?.[ticketId]
      if (!current) return
      const next = { ...current,
        revisions: [...(Array.isArray(current.revisions) ? current.revisions : []), revision], updatedAt: at }
      appendActivity(next, { kind: 'revision', actorKind: 'user', from: current.status, to: current.status,
        detail: value, at, refs: { revisionId: revision.id } })
      doc.tickets[ticketId] = next
    })
    return { ticket: this.state.tickets[ticketId] ?? ticket, revision }
  }

  /** `GET engine/threads?filter=` — thread rows with trigger/decision/ticket counts (contract §4). */
  threadsView({ filter = 'all', q = '', repoId = '', reason = '', from = '', to = '', limit = 50, offset = 0 } = {}) {
    const windowStart = new Date(Date.now() - DAY_MS).toISOString()
    const query = String(q ?? '').trim().toLowerCase()
    const reasonQuery = String(reason ?? '').trim().toLowerCase()
    // AC-06: the Thread list filters by repository (through its Tickets), the latest decision's reason and the last
    // activity time before pagination, matching the Source and Eval pages.
    const threads = Object.values(this.state.threads ?? {})
      .filter(thread => !from || String(thread.lastAt ?? '') >= String(from))
      .filter(thread => !to || String(thread.lastAt ?? '') <= String(to))
      .sort((left, right) => String(right.lastAt ?? '').localeCompare(String(left.lastAt ?? '')))
    const counts = { all: 0, subscribed: 0, recent: 0, new: 0 }
    const config = this.readConfig?.()?.config
    const entries = []
    for (const thread of threads) {
      const triggers = this.triggersOfThread(thread.key)
      const decisions = this.decisionsOfThread(thread.key)
      const ticketIds = this.ticketIdsOfThread(thread.key)
      const latest = [...decisions].sort((left, right) => String(right.at ?? '').localeCompare(String(left.at ?? '')))[0]
      const reasonText = decisions.map(decision => JSON.stringify(decision.reason ?? '')).join(' ').toLowerCase()
      const repoIds = [...new Set(ticketIds.map(id => {
        const ticket = this.state.tickets?.[id]
        if (!ticket) return undefined
        try { return ticketRepo(config, ticket).id } catch { return ticket.repoId }
      }).filter(Boolean))]
      if (repoId && !repoIds.includes(repoId)) continue
      if (reasonQuery && !reasonText.includes(reasonQuery)) continue
      if (query && ![thread.title, thread.key, thread.source, reasonText]
        .some(value => String(value ?? '').toLowerCase().includes(query))) continue
      const subscribed = ticketIds.length > 0
      const recent = triggers.some(trigger => inWindow(trigger.at, windowStart))
      counts.all += 1
      if (subscribed) counts.subscribed += 1
      if (recent) { counts.recent += 1; counts.new += 1 }
      entries.push({
        subscribed,
        recent,
        row: {
          key: thread.key,
          title: thread.title,
          source: thread.source ?? thread.key.split(':')[0],
          lastAt: thread.lastAt,
          createdAt: thread.createdAt,
          triggerCount: triggers.length,
          decisionKind: latest?.kind ?? null,
          ...(repoIds.length ? { repoId: repoIds[0], repoIds } : {}),
          // Flow facts show which goal an operation belongs to; a Thread knows it only through its Tickets, and the
          // flow projection asked for it while the row never carried it (the column read `—` while the Ticket knew).
          ...(() => {
            const goalIds = [...new Set(ticketIds.map(id => this.state.tickets?.[id]?.goalId).filter(Boolean))]
            return goalIds.length ? { goalId: goalIds[0], goalIds } : {}
          })(),
          ...(latest?.reason ? { reason: latest.reason } : {}),
          ticketIds,
          state: subscribed ? 'subscribed' : recent ? 'recent' : 'idle',
        },
      })
    }
    // `recent` and `new` are the same 24h set (contract §4); they stay two names for the two client tabs.
    const filtered = entries.filter(entry => filter === 'subscribed' ? entry.subscribed
      : filter === 'recent' || filter === 'new' ? entry.recent
        : true).map(entry => entry.row)
    const start = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0
    const size = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 50
    return { items: filtered.slice(start, start + size), total: filtered.length, counts,
      filters: { q: String(q ?? ''), repoId: String(repoId ?? ''), reason: String(reason ?? ''),
        from: String(from ?? ''), to: String(to ?? ''), filter } }
  }

  /** `GET engine/thread/:key` — thread facts plus triggers (asc), decisions (desc) and tickets (newest first). */
  threadView(key) {
    const thread = this.state.threads?.[key]
    if (!thread) return undefined
    const triggers = this.triggersOfThread(key)
      .sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? '')))
    const decisions = this.decisionsOfThread(key)
      .sort((left, right) => String(right.at ?? '').localeCompare(String(left.at ?? '')))
    const tickets = this.ticketIdsOfThread(key).map(id => this.state.tickets[id]).filter(Boolean)
      .sort((left, right) => String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')))
    const last = decisions[0]
    const channelId = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key
    const facts = {
      source: thread.source ?? key.split(':')[0],
      key,
      channelId,
      title: thread.title,
      createdAt: thread.createdAt,
      lastAt: thread.lastAt,
      triggerCount: triggers.length,
      decisionCount: decisions.length,
      ticketCount: tickets.length,
      ...(last ? { lastDecision: { id: last.id, kind: last.kind, at: last.at } } : {}),
    }
    return { thread, triggers, decisions, tickets, facts }
  }

  /** `GET engine/decisions?kind=&window=&offset=&limit=` — decision history; counts ignore `kind` so tabs stay stable. */
  decisionsView({ kind = 'all', window = 'all', offset = 0, limit = 50,
    q = '', repoId = '', reason = '', from = '', to = '', threadKey = '', view = 'all' } = {}) {
    // A named window is a real bound: '7d' used to fall through to '' and mean "all time".
    const span = METRICS_WINDOWS[window]
    const since = span === undefined ? '' : new Date(Date.now() - span).toISOString()
    const query = String(q ?? '').trim().toLowerCase()
    const reasonQuery = String(reason ?? '').trim().toLowerCase()
    // One Thread's records (the Trigger detail links here); an empty key filters nothing.
    const threadFilter = String(threadKey ?? '').trim()
    const humanView = VIEW_FILTERS.includes(view) ? view : 'all'
    const config = this.readConfig().config
    // AC-06: every filter runs before slicing, so `total` and the page boundaries describe the same intersection.
    const history = Object.values(this.state.decisions ?? {})
      .filter(decision => !since || inWindow(decision.at, since))
      .filter(decision => !from || String(decision.at ?? '') >= String(from))
      .filter(decision => !to || String(decision.at ?? '') <= String(to))
      // AC-06: an ignored decision has no Ticket, so the record's own repoId must win; only legacy records fall back
      // to the Ticket (and then the Ticket's repoId) instead of all being attributed to the default repository.
      .filter(decision => !repoId || repoIdOfDecision(this.state, config, decision) === repoId)
      .filter(decision => !query || decisionSearchText(this.state, decision).includes(query))
      .filter(decision => !reasonQuery || decisionReasonText(decision).includes(reasonQuery))
      .filter(decision => !threadFilter || decision.threadKey === threadFilter)
      .sort((left, right) => String(right.at ?? '').localeCompare(String(left.at ?? '')) ||
        String(left.id ?? '').localeCompare(String(right.id ?? '')))
    // Counts describe the history the filters still allow, but not the two knobs that are views of it (`kind`, the
    // human `view`): a view that matches nothing must not make the page claim there is no history at all (U-07).
    const counts = { all: history.length, accept: 0, reopen: 0, stop: 0, ignore: 0, unavailable: 0 }
    for (const decision of history) if (Object.hasOwn(counts, decision.kind)) counts[decision.kind] += 1
    // AC-06: divergence is a real rule/model disagreement (a failed model call is not one); override is a human
    // decision that actually changed the outcome, not a reply that was merely recorded.
    const all = history.filter(decision => humanView === 'divergence' ? decisionModelConflict(decision)
      : humanView === 'override' ? decisionHumanOverride(decision) : true)
    const filtered = DECISION_KINDS.includes(kind) ? all.filter(decision => decision.kind === kind) : all
    const start = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0
    const size = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 100) : 50
    // A decision row must show the message it judged, not only the outcome: resolve the trigger texts here so every
    // consumer of this endpoint (the Eval page) gets one line of context without a second request per row.
    const items = filtered.slice(start, start + size).map(decision => ({
      ...decision,
      // A decision record has no goal of its own; its Tickets do (or, for an ignored candidate, only the lead's record
      // does). Exposing it lets the flow facts name the goal instead of a bare `—` (goal-cockpit B13).
      ...(() => {
        const goalId = decision.goalId ?? [decision.ticketId, ...(Array.isArray(decision.ticketIds) ? decision.ticketIds : [])]
          .filter(Boolean).map(ticketId => this.state.tickets?.[ticketId]?.goalId).find(Boolean)
        return goalId ? { goalId } : {}
      })(),
      preview: (Array.isArray(decision.triggerIds) ? decision.triggerIds : [])
        .map(triggerId => this.state.triggers?.[triggerId])
        .filter(Boolean)
        .map(trigger => preview(trigger.text ?? '', 140))
        .filter(Boolean)
        .join(' / '),
      // AC-07: an Eval row links to the run it caused, not only to the Ticket. The run index is newest-first, so the
      // first match per Ticket is the run to open.
      runs: [...new Set([decision.ticketId, ...(Array.isArray(decision.ticketIds) ? decision.ticketIds : [])]
        .filter(Boolean))].map(ticketId => {
          const run = (this.state.runs ?? []).find(candidate => candidate.ticketId === ticketId)
          return run ? { ticketId, runId: run.id, status: run.status, at: run.startedAt } : { ticketId }
        }),
    }))
    return { items, total: filtered.length, counts, filters: { q: String(q ?? ''), repoId: String(repoId ?? ''),
      reason: String(reason ?? ''), from: String(from ?? ''), to: String(to ?? ''), threadKey: threadFilter,
      kind, window, view: humanView } }
  }

  triggersOfThread(threadKey) {
    return Object.values(this.state.triggers ?? {}).filter(trigger => (trigger.threads ?? []).includes(threadKey))
  }

  decisionsOfThread(threadKey) {
    return Object.values(this.state.decisions ?? {}).filter(decision => decision.threadKey === threadKey)
  }

  ticketIdsOfThread(threadKey) {
    const ids = []
    for (const ticket of Object.values(this.state.tickets ?? {})) {
      if (ticket.origin?.threadKey === threadKey) ids.push(ticket.id)
    }
    for (const decision of Object.values(this.state.decisions ?? {})) {
      if (decision.threadKey === threadKey && this.state.tickets?.[decision.ticketId]) ids.push(decision.ticketId)
    }
    return [...new Set(ids)]
  }

  decisionOfTicket(ticket) {
    const direct = ticket.origin?.decisionId ? this.state.decisions?.[ticket.origin.decisionId] : undefined
    if (direct) return direct
    return Object.values(this.state.decisions ?? {}).find(decision => decision.ticketId === ticket.id)
  }

  triggerOfTicket(ticket, decision) {
    const direct = ticket.origin?.triggerId ? this.state.triggers?.[ticket.origin.triggerId] : undefined
    if (direct) return direct
    const fromDecision = decision?.triggerIds?.[0] ? this.state.triggers?.[decision.triggerIds[0]] : undefined
    if (fromDecision) return fromDecision
    return Object.values(this.state.triggers ?? {}).find(trigger => trigger.disposition?.fanout?.includes(ticket.id))
  }
}

function eventCounts(result) {
  return { fetched: result.fetched, accepted: result.accepted.length, ignored: result.ignored.length, skipped: result.skipped.length, acked: result.acked }
}
/** Skips that are re-reads rather than new messages: a held cursor fetches them again on the next poll. */
function refetchedCount(skipped) {
  return (Array.isArray(skipped) ? skipped : [])
    .filter(item => item?.reason === 'already-processed' || item?.reason === 'already-handled').length
}

function syncCounts(result) {
  return { fetched: result.fetched, accepted: result.accepted.length, ignored: result.ignored.length, skipped: result.skipped.length,
    initialized: result.initialized.length, cursors: result.cursors }
}

/** Create and load one engine instance; callers own start/stop. */
export async function createEngine(options) {
  const engine = new Engine(options)
  await engine.load()
  return engine
}/** Eval views that need more than a field filter; unknown values fall back to `all`. */
const VIEW_FILTERS = ['all', 'divergence', 'override']

/** The model opinion that actually ran, if it succeeded. A failed/absent model is never a divergence. */
function decisionModel(decision) {
  for (const model of [decision?.shadow, decision?.model]) {
    if (model && typeof model === 'object' && model.status === 'ok' && typeof model.verdict === 'string') return model
  }
  return undefined
}

/** True only when a successful model verdict clearly disagrees with the rule outcome. `uncertain` is not a conflict. */
function decisionModelConflict(decision) {
  const model = decisionModel(decision)
  if (!model || model.verdict === 'uncertain') return false
  const ruleAccept = decision.kind === 'accept'
  return (model.verdict === 'accept') !== ruleAccept
}

/** A human reply that changed the outcome (`started`/`dismissed`), not one kept as a record (`recorded`/blocked). */
function decisionHumanOverride(decision) {
  const review = decision?.humanReview
  return Boolean(review && (review.outcome === 'started' || review.outcome === 'dismissed'))
}

/**
 * AC-05: one place that separates what is actually known about delivery. A push-mode GitHub branch gives a create-PR
 * link, not a Pull Request; only an iid (or a platform refresh) proves one exists. Merge, deployment and the human
 * acceptance decision stay independent so a later stage can never overwrite an earlier one.
 */
function deliverySummary(ticket) {
  const links = ticket?.links ?? {}
  const mr = links.mergeRequest ?? {}
  const acceptance = links.acceptance?.ok === true
  // A local commit is not a push. `links.push` is written only after `git push` succeeded; a legacy Ticket that
  // already reached a pushed-or-later status is treated as pushed because its status proves the remote accepted it.
  const pushedStatuses = new Set(['pushed', 'mr-open', 'ci-pending', 'ci-passed', 'ci-failed', 'deploy-pending',
    'deployed', 'deploy-failed', 'merged', 'accepted', 'closed', 'merge-pending', 'merge-blocked'])
  const push = links.push && typeof links.push === 'object' ? links.push : undefined
  const pushed = Boolean(push?.sha) || (Boolean(links.commit) && pushedStatuses.has(ticket?.status))
  const merged = ticket?.status === 'merged' || Boolean(links.mergedAt ?? ticket?.mergedAt) ||
    (mr.state === 'merged')
  // An explicit platform state (including `closed`) wins over the mere existence of an iid. Any `webUrl` without an
  // iid is only a create-PR entry (a `/pull/new/` link from a push), including legacy records that predate `mode`:
  // treating those as "PR created" was the original AC-05 symptom.
  const prState = merged || mr.state === 'merged' ? 'merged'
    : mr.state === 'closed' ? 'closed'
      : mr.iid ? 'open'
        : mr.webUrl ? 'waiting' : 'none'
  const deployment = links.deployment && typeof links.deployment === 'object' ? links.deployment : undefined
  const head = links.commit ?? mr.headSha ?? null
  // The recorded comparison wins: the deployment commit is the MR merge commit, while `head` is the feature branch.
  // Only a legacy record without the recorded boolean is compared through the pipeline's own branch sha.
  const matchesHead = typeof deployment?.matchesHead === 'boolean' ? deployment.matchesHead
    : Boolean(deployment?.commit && (deployment?.sha
      ? deployment.sha === deployment.commit
      : head && deployment.commit === head))
  // AC-05: a pipeline id is not a deployment. refreshTicketCi records the pipeline id for pending/failed pipelines too,
  // so only a successful pipeline tied to this exact commit may claim `deployed`; an unverified legacy record stays false.
  const deployedEvidence = Boolean(
    (deployment?.status === 'success' && matchesHead === true)
    || links.verification?.deployedAt
    || ticket?.status === 'deployed')
  return {
    pushed,
    pushedAt: push?.at ?? null,
    branch: links.branch ?? null,
    commit: links.commit ?? mr.headSha ?? null,
    pr: { state: prState, iid: mr.iid ?? null, webUrl: mr.webUrl ?? null, headSha: mr.headSha ?? null,
      pending: prState === 'waiting' },
    merged,
    deployed: deployedEvidence,
    deployment: deployment ? { pipelineId: deployment.pipelineId ?? deployment.id ?? null,
      status: deployment.status ?? deployment.state ?? null,
      commit: deployment.commit ?? null,
      matchesHead } : null,
    accepted: acceptance,
  }
}

function decisionReasonText(decision) {
  const parts = []
  const list = Array.isArray(decision?.reason) ? decision.reason : []
  for (const item of list) {
    if (typeof item === 'string') parts.push(item)
    else if (item && typeof item === 'object') {
      if (item.code) parts.push(String(item.code))
      if (item.label) parts.push(String(item.label))
      if (item.values) parts.push(Object.values(item.values).join(' '))
    }
  }
  return parts.join(' ').toLowerCase()
}

function decisionSearchText(state, decision) {
  const ticket = decision?.ticketId ? state.tickets?.[decision.ticketId] : undefined
  return [decision?.kind, decision?.reason ? decisionReasonText(decision) : '', ticket?.title, ticket?.repoId,
    ...(Array.isArray(decision?.triggerIds) ? decision.triggerIds.map(id => state.triggers?.[id]?.text ?? '') : [])]
    .filter(Boolean).join(' ').toLowerCase()
}

/**
 * AC-06: which configured repository a decision belongs to. The record's own `repoId` is authoritative — ignored
 * decisions have no Ticket, so resolving only through the Ticket would attribute every one of them to the default
 * repository. Legacy records without `repoId` still resolve through the Ticket (or its raw `repoId`).
 */
function repoIdOfDecision(state, config, decision) {
  if (decision?.repoId) return decision.repoId
  const ticket = decision?.ticketId ? state.tickets?.[decision.ticketId] : undefined
  if (!ticket) return undefined
  try { return ticketRepo(config, ticket).id } catch { return ticket.repoId }
}
