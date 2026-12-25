import {inspectionRecap} from './inspection-recap.js'
import {reconcileReport} from './inspection-evidence.js'
import {inspectionPlan,inspectService,recoverInspection} from './inspection.js'
import { recoveryPlan, reviewedPaths, syncValidation } from './acceptance-recovery.js'
import { acceptanceBase, acceptanceChecks, asAcceptance } from './acceptance-only.js'
/**
 * Goals: the durable convergence loop record (`goals.json`) beside `live-state.json`.
 *
 * A Goal is a person's objective plus the contract it is judged against: scope (use cases + AC ids), participants,
 * completion conditions, rounds and issues. It owns no timers — the engine's existing schedule tick calls `tick()`,
 * and `project()` turns the record into the read model the cockpit page renders (docs/reference/goal-contract.md).
 *
 * Three rules shape this file:
 * - ids are allocated only when a Goal opens, so a cancelled draft never burns one;
 * - a missing/broken AC table turns the SAME goal into bootstrap/delivery instead of spawning a second goal;
 * - a truncated/damaged goals.json is reset only after a durable backup; backup failures preserve the original.
 */
import { createHash, randomBytes } from 'node:crypto'
import { taskCoverage } from './task-intake.js'
import { safeUatRefs } from './uat-preflight.js'
import { executionSummary } from './workflow-summary.js'
import { readLocalUat } from './local-uat.js'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { copyFileDurable, renameDurable, writeFileDurable } from './durable.js'
import { serial } from '../util.js'
import { captureRollback } from './rollback.js'
import { isDeepStrictEqual } from 'node:util'
import { recordId } from './state.js'
import { EVIDENCE_TYPES, methodDigestOf, parseSpecDoc, probeSpecRepo, scenarioKindOf, unifiedLineDiff } from './specs.js'
import { buildCompliance, complianceAttentionOf } from './compliance.js'
import { METHOD_PROFILE, resolveEffectiveMethod } from '../method/sa-method.v1.js'
import { git } from './repo.js'
import { WorkflowStore, budgetOf as workflowBudgetOf, canonicalJson, recordDigest, limitOf as workflowLimitOf,
  runReconcileSnapshotOf, usageSnapshotOf, attemptOwnerProblem, runOwnershipProblem, runNeedsExitVerification, hasUnknownNodeRun,
  roundLimitsOf, roundCandidateOf, retryEligibilityOf, pendingReworkOf } from './workflow-store.js'
import { mergeRunLedgers } from './operations.js'
import { prepareRoundAdjustment, recoverRoundAdjustment, readRoundJournal, writeRoundJournal, roundRecordId,
  roundReceiptOf, roundError } from './goal-rounds.js'
import { acceptanceSnapshotOf } from './acceptance-snapshot.js'
import { readAppliedAcceptance } from './acceptance-signature.js'
import { artifactPathOf } from './evidence-claims.js'
import { declaredEndpointOf, effectiveBudgetLimits, instantiateNodes, compilePlan, templateOf, workflowAuthorityOf, workflowTemplateForGoal } from './workflow.js'
import { advanceWorkflow, goalLocalCriteriaDigest, normalizeGoalLocalCriteria, reviewVerdictOf, reworkPatch } from './workflow-run.js'
import { parseGateAcResults, writeEvidenceArtifactWithIntegrity } from './gate-evidence.js'
import { configRepos } from './repos.js'
import { evidenceMissing, gateCommandFor, gateCommands, insideRealRoot, methodGatePlanOf, runCommand, runGateBootstrap } from './executor.js'
import { checkSpec, checkTrace, checkArchitecture, checkDocs } from '../method/check.js'
import { buildContract, evaluateAcs, importVerifications, validateException, candidateBindingOf, sameCandidateBinding,
  verificationBindingState } from './verification.js'
import { findingCategoryOfRun, findingSnapshotOf, findingsCounts } from './findings.js'
import { findingResolutionProblem, readFindingResolutions } from './finding-resolution.js'
import { guardDecision, currentDecisionContext, decisionRequestStatus } from './decision-request.js'
import { buildIntegrationCandidate, childBindingDrift, integrationDrift, IntegrationError } from './candidate-integration.js'
import { candidateDrift, createValidationScene, removeValidationScene } from './candidate.js'

/** Identity fields injected by the trusted server boundary; external request bodies are rejected if they carry them. */
const TRUSTED_IDENTITY_FIELDS = ['actor', 'source', 'messageId', 'messageKey', 'channelId', 'channelType']
import { resolveNotifyRoute } from './notify.js'
import { isGithubRepo } from './github.js'
import { StaleDecisionArchive, invalidationFacts, mergeInvalidations, staleReasonText, staleDigest } from './stale-decision.js'

/** §13.10 #1: every `needsHumanKind` the projection may emit. The doc lists the same set and `check-states.mjs` compares
 * the two, so a new branch cannot ship with a reason code the page has no sentence for. */
export const NEEDS_HUMAN_KINDS = Object.freeze([
  'none', 'stopped', 'repo-missing', 'spec-missing', 'spec-incomplete', 'spec-parse-error',
  'round-limit', 'ticket-limit', 'spec-drift', 'ac-confirm', 'ac-unknown',
  // A workflow node that waits for a person (confirm the candidate, accept the result) is the same kind of blocker as an
  // AC confirmation: without it the goal reads「进行中」and never reaches the「需要你」filter (AC-029/AC-041).
  'workflow-human',
])

const SCHEMA_VERSION = 1
const DAY_MS = 24 * 60 * 60 * 1000

/** The phases the cockpit draws, in words a group message can use (§13.3). */
const PHASE_LABELS = {
  bootstrap: '自举',
  testing: '测试',
  triage: '拆单',
  fixing: '修复',
  'waiting-deploy': '等部署',
  verifying: '复验',
  verdict: '判定',
}

/** The label a Chinese sentence can drop straight into; an unknown phase falls back to the raw id. */
export function phaseLabel(phase) {
  return PHASE_LABELS[String(phase ?? '')] ?? String(phase ?? '')
}

/** The phase a "still stalled" notice speaks about: when it moves, the old notice no longer describes the goal. */
function stallKey(goal) {
  return [goal.id, goal.state, goal.phase ?? '', goal.round ?? 0, goal.stopped ? 'stopped' : ''].join('|')
}

/**
 * UI-03: the effective-progress clock a stall is judged by — the newest recorded activity, else the goal's own update.
 * Unknown (missing, non-finite, epoch 0) stays `null`: a read must not turn「no reliable clock」into「stalled for a day」.
 */
export function lastProgressOf(goal) {
  const activity = Array.isArray(goal?.activity) ? goal.activity : []
  const at = Number(activity.at(-1)?.at ?? goal?.updatedAt ?? 0)
  return Number.isFinite(at) && at > 0 ? at : null
}

/** The stage a stalled goal is stuck in. A workflow goal names the first node that has not succeeded (the last node
 *  when the template is done); other goals fall back to `goal.phase`. No stage is invented when neither says one. */
function stallStageOf(goal, workflow) {
  const nodes = Array.isArray(workflow?.nodes) ? workflow.nodes.filter(node => node && typeof node === 'object') : []
  if (nodes.length) {
    const node = nodes.find(item => String(item.status ?? '') !== 'succeeded') ?? nodes.at(-1)
    const stage = String(node?.lifecycleStage ?? '')
    if (stage) return stage
  }
  return String(goal?.phase ?? '')
}

/**
 * UI-03: the read-only stall flag on `GET engine/goals`. Same effective-progress clock and 24h threshold as `stalled()`,
 * but it never reads or writes the group-notification throttle (`lastReportAt`/`lastStallKey`) and never persists: a
 * re-read of unchanged goal data produces an identical object. `stage` is a machine id the client translates; `since`
 * is the clock the flag was computed from (epoch seconds), not when the panel read it.
 */
export function stallProjection(goal, workflow, nowMs, windowMs = DAY_MS) {
  const since = lastProgressOf(goal)
  const eligible = goal?.state === 'active' && goal?.stopped !== true && since !== null
  const idleMs = eligible ? Number(nowMs) - since * 1000 : Number.NaN
  const active = eligible && Number.isFinite(idleMs) && idleMs >= windowMs
  return { active, stage: active ? stallStageOf(goal, workflow) : '', since }
}

/** `ctx.now` is the engine's `Date.now()` (ms); an absent/invalid clock falls back to the wall clock. */
function projectNowMs(ctx) {
  const value = Number(ctx?.now)
  return Number.isFinite(value) && value > 0 ? value : Date.now()
}
const DEFAULT_MAX_ROUNDS = 5
const DEFAULT_MAX_TICKETS = 8
const NOTES_MAX = 8000
const ACTIVITY_MAX = 200
// Everything a person writes into a goal is capped, not just per entry: activity was already bounded, but a goal that
// lives for weeks could still grow corrections and manual-AC evidence without limit inside `goals.json`.
const CORRECTIONS_MAX = 20
const AC_EVIDENCE_MAX = 12
const SPEC_CACHE_MS = 5_000
const GOAL_ID = /^G-\d{6}$/

const seconds = () => Math.floor(Date.now() / 1000)
const normalizeIntegrationBaseline = value => String(value ?? '').trim().toLowerCase()

function integrationBaselineMismatch(contract, item) {
  const expected = contract?.confirmedAt ? normalizeIntegrationBaseline(contract.target) : ''
  const baseline = normalizeIntegrationBaseline(item?.baseline ?? item?.baseSha)
  if (!expected || baseline !== expected) {
    return { baseline, contractTarget: String(contract?.target ?? ''), childId: '' }
  }
  for (const child of Array.isArray(item?.children) ? item.children : []) {
    if (normalizeIntegrationBaseline(child?.baseSha) !== expected) {
      return { baseline, contractTarget: String(contract?.target ?? ''), childId: String(child?.id ?? '') }
    }
  }
  return null
}

/** An error the API renders with its own status (400 bad input, 404 unknown goal, 409 wrong state). */
/** One goal action failing in a way the route must turn into an HTTP status (§13.5). */
/** A passing verdict must carry evidence: only `passed` needs a reference to stay a pass. */
const verdictNeedsRefs = result => result === 'passed'

export function goalError(status, message, i18n) {
  const error = /** @type {any} */ (new Error(message))
  error.httpStatus = status
  if (i18n?.code) error.i18n = i18n
  return error
}

/** A malformed repository setting must not create a confirmation card or consume an existing draft. */
function assertNewGoalTemplate(repo) {
  if (repo?.workflow?.enabled !== true) return
  try { templateOf(repo.workflow.template === undefined ? 'validation-only' : repo.workflow.template) }
  catch (error) { throw goalError(400, `仓库 ${repo.id}：${error instanceof Error ? error.message : String(error)}`, { code: 'goals.repo-template-invalid', values: { repo: repo.id, detail: error instanceof Error ? error.message : String(error) } }) }
}

/** Stable fingerprint of one failure (same Ticket text → same issue, no duplicate rows). */
export function fingerprintOf(text) {
  return createHash('sha256').update(String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex').slice(0, 12)
}

/** ACs a scope selects: empty scope = all ACs; an empty `acIds` = every AC of that use case. */
export function scopeAcs(spec, scope) {
  const acs = Array.isArray(spec?.acs) ? spec.acs : []
  const uses = Array.isArray(spec?.uses) ? spec.uses : []
  if (!Array.isArray(scope) || !scope.length) return acs.slice()
  const wanted = new Set()
  for (const entry of scope) {
    const uc = typeof entry?.uc === 'string' ? entry.uc.trim() : ''
    const listed = Array.isArray(entry?.acIds) ? entry.acIds.filter(value => typeof value === 'string' && value) : []
    if (listed.length) {
      for (const id of listed) wanted.add(id)
      continue
    }
    const use = uc ? uses.find(item => String(item?.uc ?? '').toLowerCase() === uc.toLowerCase()) : undefined
    if (use) for (const id of use.acIds ?? []) wanted.add(id)
  }
  return acs.filter(ac => wanted.has(ac.id))
}

function uatPermissionsOf(input) {
  if (!input || typeof input !== 'object') return null
  if (!safeUatRefs(input)) throw goalError(400, '请核对 UAT 环境、AC 范围、角色账号、允许操作和脱敏测试数据引用', { code: 'goals.local-uat-grant-invalid' })
  const strings = value => Array.isArray(value) ? value.filter(item => typeof item === 'string')
    .map(item => item.trim()).filter(Boolean).slice(0, 30) : []
  return { enabled: input.enabled === true, environment: String(input.environment ?? '').trim(),
    ...(input.testIds?.length ? { testIds: strings(input.testIds) } : {}),
    acIds: [...new Set(input.acIds ?? [])], accountRefs: strings(input.accountRefs),
    testDataRef: String(input.testDataRef ?? '').trim().slice(0, 200), allowedActions: strings(input.allowedActions) }
}

function endpointForWorkflow(ref, repo) {
  if(ref?.template==='change' && ref.templateVersion===6) return 'completed'
  if (ref?.template === 'change' && Number(ref.templateVersion) >= 5)
    return repo?.acceptance === 'deployed' ? 'deployed' : repo?.acceptance === 'merged' ? 'merged' : 'pr-ready'
  return declaredEndpointOf(ref?.template, repo ?? {})
}

/** Passed/total per evidence type; a type with no AC still appears with a zero pair. */
export function groupByType(acs, results = {}) {
  const out = {}
  for (const type of EVIDENCE_TYPES) out[type] = { passed: 0, total: 0 }
  for (const ac of Array.isArray(acs) ? acs : []) {
    const type = EVIDENCE_TYPES.includes(ac?.evidence) ? ac.evidence : '人工'
    out[type].total += 1
    if (results?.[ac.id] === 'passed') out[type].passed += 1
  }
  return out
}

const byTypePairs = grouped => Object.fromEntries(EVIDENCE_TYPES.map(type => [type, [grouped[type].passed, grouped[type].total]]))

function emptyState() {
  return { version: SCHEMA_VERSION, next: 1, goals: [], pending: {}, deletions: [] }
}

/** Operational notice stays with a rebuilt index until an operator restores a verified index without the marker. */
function indexRecoveryOf(value) {
  if (!value || !['corrupt-index', 'missing-index'].includes(value.kind)) return undefined
  return { kind: value.kind, at: String(value.at ?? ''),
    backup: typeof value.backup === 'string' && /^goals\.corrupt-\d+\.json$/.test(value.backup) ? value.backup : null }
}

function normalizeScope(scope) {
  // A caller who types the range as one string (`"UC-EXP-001, AC-EXP-003"`) should get the same fence as one who sends an
  // array. Silently dropping it was the worst of both: the goal opened with an empty range and no explanation.
  const list = typeof scope === 'string' ? scope.split(/[,，、\s]+/).filter(Boolean) : scope
  if (!Array.isArray(list)) return []
  return list
    .map(entry => {
      // A bare string is what a person types or an API caller sends (`"UC-EXPORT-001"`, `"AC-EXPORT-001"`).
      if (typeof entry === 'string') {
        const text = entry.trim()
        if (!text) return undefined
        return /^AC-/i.test(text) ? { uc: '', acIds: [text.toUpperCase()] } : { uc: text.toUpperCase(), acIds: [] }
      }
      return {
        uc: typeof entry?.uc === 'string' ? entry.uc.trim() : '',
        acIds: Array.isArray(entry?.acIds) ? entry.acIds.filter(value => typeof value === 'string' && value.trim()) : [],
      }
    })
    .filter(entry => entry && (entry.uc || entry.acIds.length))
}

const METHOD_RISK_RANK = { L: 0, M: 1, H: 2 }

/** The repo's effective method; normalized repos carry it, raw test objects fall back to the same resolver. */
function effectiveMethodOfRepo(repo) {
  if (repo && typeof repo === 'object' && repo.effectiveMethod && typeof repo.effectiveMethod === 'object') {
    return repo.effectiveMethod
  }
  return resolveEffectiveMethod({ repo: repo?.method, specs: repo?.specs })
}

/** Highest risk level among a probe's spec records (`H > M > L`); ac-table and missing specs fall back to L. */
function riskOfProbe(probe) {
  let highest = 'L'
  for (const spec of Array.isArray(probe?.specs) ? probe.specs : []) {
    const risk = String(spec?.risk ?? '').toUpperCase()
    if (METHOD_RISK_RANK[risk] !== undefined && METHOD_RISK_RANK[risk] > METHOD_RISK_RANK[highest]) highest = risk
  }
  return highest
}

function boundedInt(value, fallback, min, max) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.floor(number))) : fallback
}

/** 合规投影只在仓库/全局显式启用 method 或使用 spec-v1 规格时出现；旧 ac-table 目标保持 null。 */
function methodComplianceActiveOf(repo, probe, config) {
  return Boolean(
    repo?.methodExplicitlyConfigured === true
    || repo?.method != null
    || config?.methodExplicitlyConfigured === true
    || repo?.specs?.kind === 'spec-v1'
    || probe?.kind === 'spec-v1'
  )
}

const repoById = (config, id) => {
  const repos = Array.isArray(config?.repos) ? config.repos : []
  return repos.find(repo => repo?.id === id)
}

/** Read-only site ownership projection; unreadable ledgers say so instead of inventing occupancy. */
export function workflowSitesProjection(engine, goal) {
  if (!engine?.sites?.view) return { available: false, readProblem: '现场归属暂不可用', readProblemI18n: { code: 'goals.sites-unavailable' }, revision: 0, items: [], history: [], decisions: [] }
  try {
    const view = engine.sites.view()
    if (view?.available === false || view?.readProblem) {
      return { available: false, readProblem: view.readProblem || '现场归属暂不可用',
        readProblemI18n: { code: 'goals.sites-unreadable' },
        revision: 0, items: [], history: [], decisions: [] }
    }
    const belongs = item => {
      const entries = [item.claim, ...(item.queue ?? [])].filter(Boolean)
      return !entries.some(entry => entry.goalId) || entries.some(entry => entry.goalId === goal?.id)
    }
    return { available: true, revision: Number(view.revision) || 0,
      items: (view.items ?? []).filter(belongs), history: (view.history ?? []).filter(belongs), decisions: view.decisions ?? [] }
  } catch (error) {
    return { available: false, readProblem: `现场归属暂不可用：${error instanceof Error ? error.message : String(error)}`,
      readProblemI18n: { code: 'goals.sites-unreadable' }, revision: 0, items: [], history: [], decisions: [] }
  }
}

const ticketStage = status => ['deployed', 'merged', 'closed', 'dismissed'].includes(status) ? 'done'
  : ['failed', 'ci-failed', 'deploy-failed'].includes(status) ? 'failed'
    : status === 'gate-blocked' || status === 'awaiting-answer' ? 'parked' : 'open'

/**
 * M02/AC-005：确认时把规格原文按固定 commit/path 冻结成台账工件。优先从确认时的 HEAD 读取（工作区未提交改动
 * 不能悄悄进入「已确认规格」）；读不到 commit 时才退回工作区文件，并如实记录 commit 为空。
 */
async function freezeSpecRef({ store, probe, repo, at }) {
  const specsPath = String(probe?.specsPath ?? '')
  const names = Array.isArray(probe?.files) ? probe.files : []
  let commit = ''
  try { commit = repo?.repo ? await git(['rev-parse', 'HEAD'], repo.repo) : '' } catch { commit = '' }
  const root = String(repo?.repo ?? '')
  const relDir = specsPath && root && specsPath.startsWith(root)
    ? specsPath.slice(root.length).replace(/\\/g, '/').replace(/^\/+/, '') : ''
  const dir = join(store.dir, 'artifacts')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const files = []
  for (const name of names) {
    const relPath = relDir ? `${relDir}/${name}` : String(name)
    let text
    if (commit && root) {
      try { text = await git(['show', `${commit}:${relPath}`], root, { trim: false }) } catch { text = undefined }
    }
    if (text === undefined) {
      try { text = await readFile(join(specsPath, name), 'utf8') } catch { continue }
    }
    const sha256 = createHash('sha256').update(text).digest('hex')
    const artifactRef = `spec-${String(name).replace(/[^A-Za-z0-9._-]+/g, '-')}-${sha256.slice(0, 12)}.md`
    await writeFileDurable(join(dir, artifactRef), text, { mode: 0o600 })
    const parsed = parseSpecDoc(text)
    const sections = parsed.ok
      ? Object.values(parsed.sections).map(section => `${section.number}. ${section.title}`)
      : undefined
    files.push({ path: relPath, sha256, bytes: Buffer.byteLength(text, 'utf8'), artifactRef,
      ...(sections?.length ? { sections } : {}) })
  }
  return { commit, path: relDir, digest: String(probe?.digest ?? ''), capturedAt: at, files }
}

/**
 * Goal-local delivery goals have no repository spec document to point at. Freeze the criteria generated by the
 * requirements node as an immutable ledger artifact so later confirmation and drift checks judge the same rows.
 */
async function freezeGoalLocalCriteria({ store, goal, contract, at }) {
  const entries = (Array.isArray(contract?.acs) ? contract.acs : []).map(entry => ({
    id: entry.id, title: entry.title ?? '', digest: entry.digest ?? '', evidence: entry.evidence ?? '人工',
    ...(entry.scenario ? { scenario: entry.scenario } : {}),
    ...(entry.action ? { action: entry.action } : {}),
    ...(entry.expected ? { expected: entry.expected } : {}),
    ...(entry.kind ? { kind: entry.kind } : {}),
  }))
  const text = JSON.stringify({ goalId: goal.id, objective: goal.objective ?? '', acceptanceCriteria: entries }, null, 2)
  const sha256 = createHash('sha256').update(text).digest('hex')
  const artifactRef = `goal-local-ac-${sha256.slice(0, 12)}.json`
  const dir = join(store.dir, 'artifacts')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFileDurable(join(dir, artifactRef), text, { mode: 0o600 })
  return { commit: '', path: `goal://${goal.id}/acceptance-criteria`, digest: String(contract?.specDigest ?? ''), capturedAt: at,
    files: [{ path: artifactRef, sha256, bytes: Buffer.byteLength(text, 'utf8'), artifactRef }] }
}

/** M02/AC-005：漂移时把冻结原文与当前文件比出可审阅的行级差异；读不到的一侧如实标出，不猜。 */
async function specDiffOf({ store, contract, probe }) {
  const refs = Array.isArray(contract?.specRef?.files) ? contract.specRef.files : []
  const specsPath = String(probe?.specsPath ?? '')
  if (!refs.length || !specsPath) return undefined
  const files = []
  for (const file of refs) {
    if (!file?.artifactRef || !file?.path) continue
    let frozen
    try { frozen = await readFile(join(store.dir, 'artifacts', file.artifactRef), 'utf8') } catch { continue }
    const name = String(file.path).split('/').at(-1)
    let live
    try { live = await readFile(join(specsPath, name), 'utf8') } catch { live = undefined }
    if (live === undefined) {
      files.push({ path: file.path, artifactRef: file.artifactRef, frozenSha256: file.sha256,
        liveSha256: '', missing: true, added: 0, removed: 0, truncated: false, lines: [] })
      continue
    }
    const liveSha256 = createHash('sha256').update(live).digest('hex')
    if (liveSha256 === file.sha256) continue
    const diff = unifiedLineDiff(frozen, live, { limit: 200 })
    files.push({ path: file.path, artifactRef: file.artifactRef, frozenSha256: file.sha256,
      liveSha256, added: diff.added, removed: diff.removed, truncated: diff.truncated, lines: diff.lines })
  }
  return files.length ? { files } : undefined
}

/**
 * The frozen change candidate a workflow ledger can hand to a person confirming the target version. The implement
 * node's persisted outputs win; a node parked before writing them falls back to the held Ticket's frozen candidate
 * (the exact case after an environment failure was recovered by re-running the same Ticket). Only the identity a
 * confirmation needs is exposed — never file lists or diffs.
 * @param {any[]} nodes
 * @param {any} engine
 */
function frozenCandidateViewOf(nodes, engine) {
  const list = Array.isArray(nodes) ? nodes : []
  const ordered = [...list.filter(node => node?.taskRole === 'implement'),
    ...list.filter(node => node?.taskRole !== 'implement' && node?.deliverable === 'change')]
  for (const node of ordered) {
    const ticket = node?.ticketId ? engine?.state?.tickets?.[node.ticketId] : undefined
    const candidate = node?.outputs?.candidate ?? ticket?.workflowHold?.candidate
    const commit = typeof candidate?.commit === 'string' ? candidate.commit.trim() : ''
    if (!/^[0-9a-f]{7,64}$/i.test(commit)) continue
    return {
      id: typeof candidate.id === 'string' ? candidate.id : '',
      commit,
      ...(typeof candidate.tree === 'string' && candidate.tree ? { tree: candidate.tree } : {}),
      ...(typeof candidate.digest === 'string' && candidate.digest ? { digest: candidate.digest } : {}),
      ...(typeof candidate.baseSha === 'string' && candidate.baseSha ? { baseSha: candidate.baseSha } : {}),
      nodeId: String(node.id ?? ''),
      ...(ticket?.id ? { ticketId: String(ticket.id) } : {}),
    }
  }
  return null
}

export class GoalStore {
  /** Live engine (set by Engine after construction); the workflow controller reads tickets/runs through it. */
  engine = undefined
  /** @param {{stateDir: string, log?: (line:string)=>void}} options */
  constructor({ stateDir, log }) {
    this.stateDir = stateDir
    this.file = join(stateDir, 'goals.json')
    this.log = log ?? (() => {})
    this.state = undefined
    this.writeBlocked = false
    this.writerToken = {}
    this.queue = serial()
    /** @type {Map<string, {at:number, probe:any}>} last spec probe per repository id */
    this.specCache = new Map()
    /** @type {Map<string, any[]>} tickets linked by the last tick, used for projection evidence hrefs */
    this.linked = new Map()
    /** @type {Map<string, import('./workflow-store.js').WorkflowStore>} one ledger per goal id (single writer, F7) */
    this.workflowStores = new Map()
    /** @type {Map<string, any>} last workflow projection per goal id (kept in step by refreshWorkflow) */
    this.workflowCache = new Map()
    /** Goals whose workflowCache came from an authoritative read-only snapshot (safe for terminal read models). */
    this.workflowSnapshots = new Set()
    /** @type {Map<string, [any, any, any?]>} authoritative verification/exception/evidence-request originals for terminal rechecks */
    this.workflowRecords = new Map()
    this.staleArchive = new StaleDecisionArchive({ stateDir })
  }

  /**
   * Record a stale write request (with its original version and reason) in the append-only archive before 409.
   * @param {any} goal
   * @param {{inputKind: string, requestId?: string, messageId?: string, payload?: any, currentVersion: any,
   *   expected?: any, reasonCode: string, source?: string}} input
   */
  async staleReject(goal, { inputKind, requestId, messageId, payload, currentVersion, expected = {}, reasonCode, source = 'guard' }) {
    const decision = currentDecisionContext()
    const reqId = String(requestId ?? '').trim()
      || `req-${staleDigest({ inputKind, expected, payload }).slice(0, 20)}`
    const current = { contractRevision: Number(currentVersion?.contractRevision ?? 0),
      target: String(currentVersion?.target ?? '') }
    const version = {
      contractRevision: expected.contractRevision ?? Number(current?.contractRevision),
      target: expected.target ?? String(current?.target ?? ''),
    }
    const target = expected.target !== undefined && expected.target !== null ? String(expected.target) : String(current.target ?? '')
    await this.staleArchive.append({
      scope: 'goal', goalId: goal?.id ?? '', target, version, currentVersion: current,
      inputKind, requestId: reqId, messageId: messageId ?? '', payload: payload ?? {},
      requestKey: decision?.identity?.requestKey ?? reqId,
      action: decision?.identity?.action ?? '',
      contentDigest: decision?.identity?.contentDigest ?? '',
      reasonCode, reason: staleReasonText(reasonCode), source, arrivedAt: new Date().toISOString(),
    })
  }

  /** Invalidation facts for a workflow contract revision/target change (approvals, responses, verifications, task refs). */
  workflowInvalidationFacts(goal, state, from, to, reasonCode) {
    const inputs = [
      { inputKind: 'approval', inputId: goal.id },
      { inputKind: 'response', inputId: goal.id },
      { inputKind: 'verification', inputId: goal.id },
    ]
    const taskRefs = new Map()
    for (const node of state.nodes ?? []) {
      if (node?.ticketId) {
        const ticketId = String(node.ticketId)
        taskRefs.set(ticketId, { inputKind: 'task-reference', inputId: ticketId, taskId: ticketId, ticketId })
      }
    }
    if (!taskRefs.size) taskRefs.set(goal.id, { inputKind: 'task-reference', inputId: goal.id })
    return invalidationFacts({
      scope: 'goal', goalId: goal.id, from, to, reasonCode, reason: staleReasonText(reasonCode),
      at: state.updatedAt ?? new Date().toISOString(),
      inputs: [...inputs, ...taskRefs.values()],
    })
  }

  rechecking=new Set()
  async reconcileInspection(id){
    const goal=this.get(id)
    if(!goal?.inspection||goal.inspection.result==='running'||this.rechecking.has(id))throw Error('验收未结束或复核中')
    this.rechecking.add(id)
    try{
      let proof=structuredClone(goal.inspection)
      if(!proof.restored||!proof.released)proof=await recoverInspection(this.stateDir,structuredClone(goal))
      if(!proof.restored||!proof.released)proof.error='recovery-unconfirmed'
      else if(proof.proposal){
        try{
          if(['browser-unconfirmed','logout-unconfirmed','authenticated-restore-unconfirmed'].includes(proof.error))throw Error('会话退出未确认')
          const report=await reconcileReport(this.stateDir,goal,proof)
          proof.observations=report.observations
          proof.result=report.result
          delete proof.error
        }catch{if(!['browser-unconfirmed','logout-unconfirmed','authenticated-restore-unconfirmed'].includes(proof.error))proof.error='evidence-invalid';proof.result='blocked'}
      }
      return await this.atomic(state=>{
        const item=state.goals.find(g=>g.id===id)
        if(!item||item.inspection.plan!==proof.plan||item.inspection.result==='running')throw Error('目标已变化')
        const passed=!item.cancelInspection&&proof.result==='passed'&&proof.restored&&proof.released&&!proof.error
        item.inspection=proof
        item.state=passed?'done':'blocked'
        item.stopped=!passed
        item.phase=passed?'verdict':'testing'
        const met={response:proof.result==='passed',restore:proof.restored,release:proof.released}
        item.doneWhen=item.doneWhen.map(c=>({...c,state:met[c.id]?'met':'unmet'}))
        item.updatedAt=seconds()
        item.activity??=[]
        item.activity.push({at:item.updatedAt,kind:'inspection',text:'复核 · '+(proof.error??proof.result)})
        return item
      })
    }finally{this.rechecking.delete(id)}
  }

  async load() {
    const writerToken = this.writerToken
    const loaded=await this.queue(() => this.loadFromDisk({ writerToken }))
    if(!this.writeBlocked)for(const goal of this.state.goals.filter(g=>g.inspection?.result==='running'||g.inspection?.restored===false)){
      const proof=await recoverInspection(this.stateDir,goal)
      let verified=false
      if(proof?.proposal&&proof.reviewComplete===true&&proof.result==='passed'&&proof.restored&&proof.released&&!proof.error&&!goal.cancelInspection){
        try{verified=(await reconcileReport(this.stateDir,goal,proof)).result==='passed'}catch{}
      }
      if(proof)await this.atomic(state=>{
        const item=state.goals.find(g=>g.id===goal.id)
        item.inspection=proof
        item.stopped=!verified
        item.state=verified?'done':'blocked'
        if(verified){
          item.phase='verdict'
          item.doneWhen=item.doneWhen.map(c=>({...c,state:'met'}))
        }
        item.activity.push({at:seconds(),kind:'inspection',text:'重启对账 · restored='+proof.restored})
      })
    }
    if(!this.writeBlocked)for(const goal of this.state.goals.filter(g=>g.inspection?.proposal && g.state==='done')){
      try{
        const report=await reconcileReport(this.stateDir,goal,goal.inspection)
        if(report.result!=='passed')throw Error('验收未通过')
      }catch{
        await this.atomic(state=>{
          const item=state.goals.find(g=>g.id===goal.id)
          item.state='blocked'
          item.stopped=true
          item.inspection.result='blocked'
          item.inspection.error='evidence-invalid'
          item.doneWhen=item.doneWhen.map(c=>c.id==='response'?{...c,state:'unmet'}:c)
        })
      }
    }
    return loaded
  }

  /** Called within the same queue as root mutations, so a reload cannot replace an in-flight state. */
  async loadFromDisk({ writerToken = this.writerToken } = {}) {
    this.assertActiveWriter({ writerToken, allowUncertain: true })
    if (!this.writeBlocked) await mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'))
      this.assertActiveWriter({ writerToken, allowUncertain: true })
      if (!parsed || typeof parsed !== 'object' || parsed.version !== SCHEMA_VERSION
        || !Array.isArray(parsed.goals)) throw new Error('unexpected goals document')
      this.state = {
        version: SCHEMA_VERSION,
        next: Number.isFinite(parsed.next) && parsed.next > 0 ? Math.floor(parsed.next) : 1,
        goals: parsed.goals.filter(goal => goal && typeof goal.id === 'string'),
        pending: parsed.pending && typeof parsed.pending === 'object' && !Array.isArray(parsed.pending) ? parsed.pending : {},
        // D-07: append-only deletion audit (goal summary + cascade counts); bounded to the latest 100 entries.
        deletions: Array.isArray(parsed.deletions)
          ? parsed.deletions.filter(entry => entry && typeof entry === 'object' && typeof entry.requestId === 'string').slice(-100)
          : [],
        ...(indexRecoveryOf(parsed.recovery) ? { recovery: indexRecoveryOf(parsed.recovery) } : {}),
      }
      this.writeBlocked = false
      // R06：指标要读历史（包括已完成/已关闭的目标），不能依赖本轮 tick 是否恰好加载过台账。
      await this.preloadWorkflowStores()
      return { created: false }
    } catch (error) {
      if (this.writeBlocked || error?.httpStatus) throw error
      if (error && typeof error.code === 'string' && error.code !== 'ENOENT') throw error
      const corrupt = Boolean(error && error.code !== 'ENOENT')
      const backup = corrupt ? `goals.corrupt-${Date.now()}.json` : null
      if (corrupt) {
        await copyFileDurable(this.file, join(this.stateDir, backup))
        this.log('goals.json unreadable: backed up and reset to empty')
      }
      const retained = await readdir(join(this.stateDir, 'workflow'), { withFileTypes: true }).then(
        entries => entries.some(entry => entry.isDirectory() && /^[A-Za-z0-9._-]+$/.test(entry.name)),
        error => { if (error?.code === 'ENOENT') return false; throw error })
      this.state = emptyState()
      if (corrupt || retained) this.state.recovery = { kind: corrupt ? 'corrupt-index' : 'missing-index',
        at: new Date().toISOString(), backup }
      await this.save()
      await this.preloadWorkflowStores()
      return { created: true, corrupt }
    }
  }

  /**
   * R06/AC-033：把状态目录里已有的工作流台账读进内存缓存（不 claim、不写）。完成/关闭的目标会被 tick 跳过，
   * 指标若只看「本轮 tick 碰过的台账」就会在冷启动后把历史决定和等待算成 0。
   * @returns {Promise<void>}
   */
  async preloadWorkflowStores() {
    let entries = []
    try { entries = await readdir(join(this.stateDir, 'workflow'), { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory() || this.workflowStores.has(entry.name)) continue
      try {
        const store = new WorkflowStore({ stateDir: this.stateDir, goalId: entry.name })
        await store.load({ readOnly: true })
        this.workflowStores.set(entry.name, store)
      } catch { /* 损坏的台账在控制器真正接管时再报错；预加载不能把启动变成 500 */ }
    }
    for (const goal of this.state?.goals ?? []) {
      if (!goal.workflowRef) continue
      try { await this.refreshWorkflow(goal, { snapshotOnly: true }) }
      catch (error) { this.log(`workflow ${goal.id} read model unavailable: ${error?.message ?? error}`) }
    }
  }

  get loaded() { return Boolean(this.state) }

  ensureLoaded() {
    if (!this.state) throw goalError(503, 'goals 尚未加载', { code: 'goals.goals-not-loaded' })
  }

  /** Standalone stores remain usable; an Engine-bound service can never resume writes after that Engine stopped. */
  invalidatePendingWrites() { this.writerToken = {} }

  assertActiveWriter({ allowUncertain = false, writerToken = this.writerToken } = {}) {
    if (writerToken !== this.writerToken) throw goalError(409, '目标写入属于已停止的生命周期：旧动作不能在重新加载后继续', { code: 'goals.writer-stopped-lifecycle' })
    if (this.engine?.disposed === true) throw goalError(409, '引擎已停止：旧实例不能再写入目标台账或笔记', { code: 'goals.engine-disposed' })
    if (this.writeBlocked && !allowUncertain) throw goalError(503, '目标索引写入结果不可核对：恢复经核对的原件并重新加载后才能继续', { code: 'goals.write-unverified' })
  }

  async save() {
    const writerToken = this.writerToken
    this.assertActiveWriter({ writerToken })
    const tmp = join(this.stateDir, `.goals-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.json`)
    try {
      await writeFileDurable(tmp, `${JSON.stringify(this.state, undefined, 2)}\n`, { mode: 0o600 })
      this.assertActiveWriter({ writerToken })
      await renameDurable(tmp, this.file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }

  /** One serialized read-modify-write; the mutation's return value is passed through.
   * @param {(state:any) => any} mutate @param {{persistIf?: (result:any) => boolean}} [options] */
  async atomic(mutate, { persistIf = () => true } = {}) {
    const writerToken = this.writerToken
    this.ensureLoaded()
    this.assertActiveWriter({ writerToken })
    return this.queue(async () => {
      this.assertActiveWriter({ writerToken })
      const current = this.state, rollback = captureRollback(current)
      let persisting = false
      try {
        const result = await mutate(current)
        this.assertActiveWriter({ writerToken })
        if (persistIf(result)) { persisting = true; await this.save() }
        return result
      } catch (error) {
        let persisted, readable = false
        if (persisting) {
          try { persisted = JSON.parse(await readFile(this.file, 'utf8')); readable = true } catch {}
          let attempted
          try { attempted = JSON.parse(JSON.stringify(current)) } catch {}
          if (readable && attempted !== undefined && isDeepStrictEqual(persisted, attempted)) throw error
        }
        this.state = current
        rollback()
        if (persisting && (!readable || !isDeepStrictEqual(persisted, JSON.parse(JSON.stringify(current))))) this.writeBlocked = true
        throw error
      }
    })
  }

  list() { this.ensureLoaded(); return this.state.goals.slice() }

  get(id) {
    this.ensureLoaded()
    const value = this.state.goals.find(goal => goal.id === id)
    if (!value) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
    return value
  }

  /** Every goal view plus the projection; `ctx` is the tick context the engine builds. */
  views(ctx = {}) {
    return this.list().map(goal => ({ id: goal.id, projection: this.project(goal, ctx) }))
  }

  drafts() { this.ensureLoaded(); return Object.values(this.state.pending ?? {}) }

  async addDraft(input = {}, config) {
    if (input.expectedBody!==undefined && (typeof input.expectedBody!=='string'|| !/^[\p{L}\p{N} _.-]{1,128}$/u.test(input.expectedBody))) throw Error('请输入非敏感的预期响应文本')
    this.ensureLoaded()
    const objective = typeof input?.objective === 'string' ? input.objective.trim() : ''
    if (objective.length < 2 || objective.length > 500) throw goalError(400, '目标描述需要 2 到 500 个字符', { code: 'goals.objective-length' })
    const repoId = typeof input?.repo === 'object' && input.repo ? String(input.repo.id ?? '') : String(input?.repo ?? '').trim()
    const live = config ?? input?.config
    const repo = live ? repoById(live, repoId) : undefined
    if (live && !repo) throw goalError(400, `未知仓库：${repoId}`, { code: 'goals.repo-unknown', values: { repo: repoId } })
    assertNewGoalTemplate(repo)
    if (input?.uatPermissions && !safeUatRefs(input.uatPermissions))
      throw goalError(400, '请核对 UAT 环境、AC 范围、角色账号、允许操作和脱敏测试数据引用', { code: 'goals.local-uat-grant-invalid' })
    const draft = {
      key: typeof input?.draftKey === 'string' && input.draftKey.trim() ? input.draftKey.trim()
        : typeof input?.chatId === 'string' && input.chatId.trim() ? input.chatId.trim() : `draft_${Date.now().toString(36)}`,
      objective,
      repo: repoId,
      env: typeof input?.env === 'string' && input.env.trim() ? input.env.trim() : 'uat',
      ...(input.planWithAgent===true?{planWithAgent:true,authorizeChanges:input.authorizeChanges===true}:
        input.expectedBody?{expectedBody:input.expectedBody,authorizeChanges:input.authorizeChanges===true}:{}),
      mode: input?.mode === 'delivery' ? 'delivery' : 'loop',
      scope: normalizeScope(input?.scope),
      ...(input?.acceptanceOnly && input.remainingTarget ? {remainingTarget: input.remainingTarget} : {}),
      ...(input?.acceptanceOnly===true ? {acceptanceOnly:true} : {}),
      ...(input?.sourceTask && typeof input.sourceTask === 'object'
        ? { sourceTask: structuredClone(input.sourceTask) } : {}),
      ...(input?.uatPermissions ? { uatPermissions: uatPermissionsOf(input.uatPermissions) } : {}),
      maxRounds: boundedInt(input?.maxRounds, DEFAULT_MAX_ROUNDS, 1, 20),
      maxTickets: boundedInt(input?.maxTickets, DEFAULT_MAX_TICKETS, 1, 30),
      // 目标自主推进是逐目标的显式选择；省略字段表示旧调用方（沿用旧的目标自动推进行为）。
      ...(input?.autonomy !== undefined
        ? { autonomy: input.autonomy === true || input.autonomy?.enabled === true } : {}),
      // §13.3: 「沿用范围建新目标」 cuts a new goal from an old one; the card has to say which, or the evidence it points
      // at is unreachable prose.
      ...(typeof input?.from === 'string' && /^G-\d{6}$/.test(input.from.trim()) ? { from: input.from.trim() } : {}),
      ...(typeof input?.chatId === 'string' && input.chatId.trim() ? { chatId: input.chatId.trim() } : {}),
      ...(repo ? { repoName: repo.name ?? repo.id } : {}),
      // §13.3: re-posting a corrected card must not forget the corrections already on the draft.
      ...(Array.isArray(input?.corrections) && input.corrections.length
        ? { corrections: input.corrections.slice(-CORRECTIONS_MAX).map(entry => ({ ...entry })) } : {}),
    }
    await this.atomic(state => { state.pending[draft.key] = draft })
    return draft
  }

  /**
   * §13.3: before 开, a correction refines the confirmation card and the card waits again. It is recorded on the draft so
   * the opened goal carries the boundary that was agreed with it.
   */
  async noteDraftCorrection(key, text) {
    this.ensureLoaded()
    const body = typeof text === 'string' ? text.trim().slice(0, 2000) : ''
    if (!body) throw goalError(400, '纠偏内容不能为空', { code: 'goals.correction-empty' })
    return this.atomic(state => {
      const draft = state.pending?.[key]
      if (!draft) throw goalError(404, `未知目标草案：${key}`, { code: 'goals.draft-unknown', values: { key } })
      draft.corrections = [...(Array.isArray(draft.corrections) ? draft.corrections : []),
        { text: body, kind: 'negate', at: seconds() }].slice(-CORRECTIONS_MAX)
      return draft
    })
  }

  async removeDraft(key) {
    this.ensureLoaded()
    return this.atomic(state => {
      const existed = Object.prototype.hasOwnProperty.call(state.pending, key)
      delete state.pending[key]
      return existed
    })
  }

  /**
   * Patch a pending draft after the engine has inspected the repository (auto-matched scope, fallback
   * to delivery). Only the fields the engine owns are writable; the key and objective stay fixed.
   */
  async updateDraft(key, patch = {}) {
    this.ensureLoaded()
    return this.atomic(state => {
      const draft = state.pending?.[key]
      if (!draft) throw goalError(404, `未知目标草案：${key}`, { code: 'goals.draft-unknown', values: { key } })
      if (Array.isArray(patch.scope)) draft.scope = normalizeScope(patch.scope)
      if (patch.mode === 'delivery' || patch.mode === 'loop') draft.mode = patch.mode
      if (patch.planDigest) draft.planDigest=patch.planDigest
      if(patch.proposal)draft.proposal=structuredClone(patch.proposal)
      if (patch.scopeMatch && typeof patch.scopeMatch === 'object') draft.scopeMatch = patch.scopeMatch
      return draft
    })
  }

  /** Explicit per-goal test grant; a running or completed service cannot be retroactively authorized. */
  async setUatPermissions(goal, payload = {}) {
    if (![5,6].includes(Number(goal.workflowRef?.templateVersion)))
      throw goalError(409, '该目标没有本地 UAT 节点', { code: 'goals.local-uat-not-enabled' })
    const store = await this.workflowFor(goal)
    const state = store.ensureLoaded()
    const start = state.nodes?.find(node => node.taskRole === 'start-local-uat')
    if (!start || !['pending', 'waiting-human', 'waiting-external'].includes(start.status))
      throw goalError(409, '本地 UAT 已启动或结束，不能改写本次测试授权', { code: 'goals.local-uat-grant-locked' })
    if (Number(payload.expectedRevision) !== Number(state.contract?.revision)
      || String(payload.expectedTarget ?? '') !== String(state.contract?.target ?? ''))
      throw goalError(409, '测试授权所依据的契约版本或候选已变化', { code: 'goals.local-uat-grant-stale' })
    const permissions = uatPermissionsOf(payload.permissions)
    if (!permissions?.enabled || permissions.environment !== state.contract.environment
      || !(state.contract.acs ?? []).filter(ac => ac.evidence === 'UAT').every(ac => permissions.acIds.includes(ac.id)))
      throw goalError(400, '请核对 UAT 环境、AC 范围、角色账号、允许操作和脱敏测试数据引用', { code: 'goals.local-uat-grant-invalid' })
    await this.atomic(root => {
      const live = root.goals.find(item => item.id === goal.id)
      if (!live || live.state === 'done' || live.stopped) throw goalError(409, '目标已停止或收口', { code: 'goals.local-uat-goal-closed' })
      live.uatPermissions = permissions
      return root
    })
    return permissions
  }

  /**
   * Open one draft: allocate the id, decide queued/active and bootstrap vs testing, record the spec fingerprint.
   * `config` is the live config (repo lookup + spec probe); a queued draft keeps its id only after this call.
   */
  async open(draft, config) {
    this.ensureLoaded()
    const writerToken = this.writerToken
    this.assertActiveWriter({ writerToken })
    if (!draft || typeof draft !== 'object') throw goalError(400, '缺少目标草稿', { code: 'goals.draft-missing' })
    const objective = typeof draft.objective === 'string' ? draft.objective.trim() : ''
    if (objective.length < 2 || objective.length > 500) throw goalError(400, '目标描述需要 2 到 500 个字符', { code: 'goals.objective-length' })
    const repoId = String(draft.repo ?? '')
    const live = config ?? draft.config
    const repo = live ? repoById(live, repoId) : undefined
    if (live && !repo) throw goalError(400, `未知仓库：${repoId}`, { code: 'goals.repo-unknown', values: { repo: repoId } })
    assertNewGoalTemplate(repo)
    const probe = repo && !draft.planWithAgent ? await probeSpecRepo(repo) : undefined
    this.assertActiveWriter({ writerToken })
    const specBroken = !probe || probe.level === 'none' || Boolean(probe.error)
    // The recorded path is repository-relative (the panel shows it); the probe's answer stays cached so the very first
    // projection after opening already counts ACs instead of showing a missing spec until the next tick.
    const specPath = typeof repo?.specs?.path === 'string' && repo.specs.path ? repo.specs.path : 'docs/specs/use-cases'
    const mode = specBroken ? 'delivery' : (draft.mode === 'delivery' ? 'delivery' : 'loop')
    const maxRounds = boundedInt(draft.maxRounds, DEFAULT_MAX_ROUNDS, 1, 20)
    const maxTickets = boundedInt(draft.maxTickets, DEFAULT_MAX_TICKETS, 1, 30)
    const contractScope = normalizeScope(draft.scope)
    // Delivery without a scope has no repository ACs to verify: it runs a goal-local workflow whose requirements node
    // drafts target-specific acceptance criteria, instead of loading the whole repository table.
    const deliveryNoScope = mode === 'delivery' && !specBroken && contractScope.length === 0
    // A delivery goal with no range uses its own acceptance criteria when the repository has a usable AC table to
    // replace access to. A missing or unparseable table keeps the existing spec-bootstrap path.
    const goalLocal = Boolean(repo?.workflow?.enabled) && mode === 'delivery' && contractScope.length === 0
      && !specBroken && (Number(probe?.acCount) || 0) > 0
    // M01/M09: only a repository that opts in carries a workflowRef. Explicit scope and loop goals still need a usable
    // AC table; a goal-local delivery goal derives its contract from its own generated criteria.
    const workflowEnabled = !draft.planWithAgent && !draft.expectedBody && Boolean(repo?.workflow?.enabled)
      && (goalLocal || (!specBroken && !deliveryNoScope && (probe?.acCount ?? 0) > 0))
    const workflowTemplate = workflowTemplateForGoal(repo, { goalLocal })
    const acceptance = String(repo?.acceptance ?? 'deployed')
    let pinned
    if(draft.acceptanceOnly){
      if(!workflowEnabled || workflowTemplate!=='change'||acceptanceChecks(repo,draft,scopeAcs(probe,contractScope)).length)
        throw goalError(400, '请核对 UAT 环境、AC 范围、角色账号、允许操作和脱敏测试数据引用', { code: 'goals.local-uat-grant-invalid' })
      pinned=await acceptanceBase(repo.repo, specPath,repo.baseBranch)
      if (draft.remainingTarget && draft.remainingTarget !== pinned.commit)
        throw goalError(409, '候选已变化，请重新计算剩余验收范围', { code: 'goals.remaining-base' })
    }
    const inspection=draft.planWithAgent||draft.expectedBody ? await inspectionPlan(repo,draft,false,this.stateDir) : null
    if(inspection && !draft.planDigest) throw Error('请先预览只读断言')
    const plan=inspection?.plan ?? (workflowEnabled ? compilePlan({repo,draft,goalLocal,acs:goalLocal?[]:scopeAcs(probe,contractScope),candidate:pinned?.commit}) : null)
    if (draft.planDigest && draft.planDigest!==plan?.digest) throw goalError(409, '执行计划已变化，请重新预览', { code: 'goals.plan-changed' })
    let consumedDraft
    const opened = await this.atomic(state => {
      this.assertActiveWriter({ writerToken })
      if (inspection && state.pending[draft.key]?.planDigest!==plan.digest) throw Error('断言已消费或已改变')
      let sequence = state.next
      if (!Number.isSafeInteger(sequence) || sequence < 1) throw goalError(503, '目标序号不可用：请核对目标索引后重试', { code: 'goals.sequence-unavailable' })
      // A reset/rolled-back goals.json must not reuse an identity whose ledger or legacy record survived.
      for (const id of [...state.goals.map(goal => goal.id), ...this.workflowStores.keys()]) {
        const match = /^G-(\d{6,})$/.exec(String(id))
        if (!match) continue
        const existing = Number(match[1])
        if (!Number.isSafeInteger(existing) || existing >= Number.MAX_SAFE_INTEGER) throw goalError(503, '目标身份超出可安全分配范围：请核对目标索引', { code: 'goals.sequence-overflow' })
        sequence = Math.max(sequence, existing + 1)
      }
      const blocking = mode === 'loop' && state.goals.find(goal => goal.repo === repoId && goal.state === 'active'
        && goal.mode === 'loop' && !goal.stopped)
      const at = seconds()
      const goal = {
        id: `G-${String(sequence).padStart(6, '0')}`,
        // §13.6: the goal remembers the group it was opened from — the 24h report and later nudges need somewhere to go.
        ...(typeof draft.chatId === 'string' && draft.chatId ? { chatId: draft.chatId } : {}),
        objective,
        repo: repoId,
        env: typeof draft.env === 'string' && draft.env.trim() ? draft.env.trim() : 'uat',
        mode,
        state: blocking ? 'queued' : 'active',
        ...(inspection?{expectedBody:draft.expectedBody,authorizeChanges:draft.authorizeChanges,inspection:{plan:plan.digest,result:'running',proposal:plan.proposal}}:{}),
        phase: inspection?'testing':blocking ? '' : specBroken && !goalLocal ? 'bootstrap' : 'testing',
        // §13.3: a loop goal starts at round 1; only delivery bootstrap is round 0 (not a round yet).
        round: !blocking && mode === 'loop' && !specBroken ? 1 : 0,
        maxRounds,
        maxTickets,
        // §13.1 policy: the flat fields above stay the engine's working copy, this is the contract object.
        policy: { mode, maxRounds, maxTickets },
        scope: normalizeScope(draft.scope),
        ...((draft.sourceTask || draft.uatPermissions || pinned) ? { sourceTask: draft.sourceTask ?? null,
          ...(pinned ? {acceptanceOnly:true,acceptanceBase:pinned} : {}),
          uatPermissions: uatPermissionsOf(draft.uatPermissions),
          taskAcceptance: taskCoverage({ sourceTask: draft.sourceTask, scopedAcs: scopeAcs(probe, contractScope).map(ac => ac.id),
            existingGoals: state.goals }) } : {}),
        ...(draft.autonomy !== undefined ? { autonomy: { enabled: draft.autonomy === true,
          ...(draft.autonomy === true ? { enabledAt: at } : {}) } } : {}),
        participants: (Array.isArray(repo?.bots) && repo.bots.length ? repo.bots : repo?.bot ? [repo.bot] : [])
          .map(bot => ({ bot, role: 'worker' })),
        doneWhen: doneWhenForGoal(mode, goalLocal || specBroken || deliveryNoScope ? 0 : (probe?.acCount ?? 0), acceptance,
          { repo, workflow: workflowEnabled, goalLocal, template: workflowTemplate,acceptanceOnly:Boolean(pinned),
            localUat: Boolean(draft.uatPermissions) && workflowTemplate === 'change'
              && scopeAcs(probe, contractScope).some(ac => ac.evidence === 'UAT') }),
        // §12「范围确认后不自动扩张」: the AC ids the goal was opened against are part of the ledger, so a later spec
        // edit cannot silently grow what is being verified (a `goal.range` re-freezes them).
        specs: draft.planWithAgent ? {path:'',digest:plan.proposal.binding,acCount:0,acIds:[]} : goalLocal
          ? { path: '目标专属验收条件', digest: '', acCount: 0, acIds: [], acs: [], goalLocal: true }
          : { path: specPath, digest: specBroken ? '' : (probe?.digest ?? ''),
              acCount: specBroken || deliveryNoScope ? 0 : (probe?.acCount ?? 0),
              acIds: specBroken || deliveryNoScope ? [] : scopeAcs(probe, contractScope).map(ac => ac.id) },
        issues: [],
        acResults: {},
        // §13.3: whatever the card recorded before 开 is the goal's first boundary, not a note thrown away with the draft.
        corrections: Array.isArray(draft.corrections) ? draft.corrections.slice(-CORRECTIONS_MAX).map(entry => ({ ...entry })) : [],
        // §13.3: a goal cut from an older one keeps the pointer, so「证据可参考原目标」names a real id.
        ...(typeof draft.from === 'string' ? { from: draft.from } : {}),
        // M01: identity stays in goals.json; the contract itself lives in the workflow ledger (workflow/<goalId>/).
        ...(workflowEnabled ? { workflowRef: { template: workflowTemplate,
          templateVersion:plan.version, planDigest:plan.digest, contractRevision: 1 } } : {}),
        activity: [{ at, kind: 'open', text: blocking ? '目标已排在同仓收敛目标之后' : '目标已创建',
          textI18n: blocking ? { code: 'goals.activity.queued' } : { code: 'goals.activity.created' } }],
        stopped: Boolean(inspection),
        createdAt: at,
        updatedAt: at,
      }
      state.next = sequence + 1
      state.goals.push(goal)
      if (draft.key && state.pending[draft.key] && canonicalJson(state.pending[draft.key]) === canonicalJson(draft)) {
        consumedDraft = state.pending[draft.key]
        delete state.pending[draft.key]
      }
      return goal
    })
    this.assertActiveWriter({ writerToken })
    if(inspection) {
      const frozen=JSON.stringify(repo.workflow.execution)
      const active=()=>{
        try{
          if(this.writerToken!==writerToken||this.engine?.disposed||this.get(opened.id).cancelInspection)return false
          if(!inspection.plan.changes?.length&&!draft.planWithAgent)return true
          const current=configRepos(this.engine.readConfig().config).find(r=>r.id===opened.repo)
          return current?.workflow?.enabled===true && current.repo===repo.repo &&
            current.baseBranch===repo.baseBranch && JSON.stringify(current.workflow.execution)===frozen
        }catch{return false}
      }
      const proof=await inspectService({stateDir:this.stateDir,goal:opened,repo,...inspection,active,
        roles:this.engine?.roles?.rolesView?.().roles??[],
        checkpoint:partial=>this.atomic(state=>{
          if(!active())throw Error('目标已停止')
          state.goals.find(g=>g.id===opened.id).inspection=partial
        })})
      return this.atomic(state=>{
        const item=state.goals.find(g=>g.id===opened.id)
        item.inspection=proof
        const passed=!item.cancelInspection && proof.result==='passed' && proof.released && proof.restored
        item.state=passed?'done':proof.restored?'active':'blocked'
        item.stopped=!passed
        item.phase=passed?'verdict':'testing'
        item.doneWhen=[{id:'response',label:'预期状态与响应断言匹配',state:proof.result==='passed'?'met':'pending'},
          {id:'restore',label:'变更已核对',state:proof.restored?'met':'pending'},
          {id:'release',label:'实例与工作树已回收',state:proof.released?'met':'pending'}]
        item.updatedAt=seconds()
        item.activity.push({at:item.updatedAt,kind:'inspection',text:proof.result+' · HTTP '+(proof.status??'—')+' · '+proof.commit+' · released='+proof.released})
        return item
      })
    }
    if (probe) this.specCache.set(repoId, { at: Date.now(), probe })
    if (workflowEnabled) {
      try {
        await this.initWorkflowGoal(opened, { probe, repo })
      } catch (error) {
        this.assertActiveWriter({ writerToken })
        // Failed workflow initialization rolls back the new goal; it never downgrades it to the legacy path.
        await this.atomic(state => {
          this.assertActiveWriter({ writerToken })
          const index = state.goals.findIndex(item => item.id === opened.id)
          if (index >= 0) state.goals.splice(index, 1)
          if (consumedDraft && !state.pending[consumedDraft.key]) state.pending[consumedDraft.key] = consumedDraft
        })
        this.log(`workflow init ${opened.id} failed: ${error instanceof Error ? error.message : String(error)}`)
        throw goalError(500, `目标的验证台账建立失败：${error instanceof Error ? error.message : String(error)}`, { code: 'goals.ledger-init-failed', values: { detail: error instanceof Error ? error.message : String(error) } })
      }
    }
    this.assertActiveWriter({ writerToken })
    return opened
  }

  /**
   * Start a queued goal now (`goal.open`). Refused while the same repository still has an active loop goal — the queue
   * exists so two convergence loops never write into one branch.
   */
  async promote(id, config = undefined) {
    this.ensureLoaded()
    return this.atomic(state => {
      const goal = state.goals.find(item => item.id === id)
      if (!goal) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
      if (goal.state !== 'queued') throw goalError(409, '只有排队中的目标可以开始', { code: 'goals.start-not-queued' })
      const blocking = state.goals.find(other => other !== goal && other.repo === goal.repo && other.state === 'active'
        && other.mode === 'loop' && !other.stopped)
      if (blocking) throw goalError(409, `同仓已有收敛中的目标 ${blocking.id}：请先停止它`, { code: 'goals.start-blocked-by-converging', values: { blocking: blocking.id } })
      const at = seconds()
      goal.state = 'active'
      goal.phase = goal.specs?.acCount > 0 ? 'testing' : 'bootstrap'
      // §13.3: a loop goal starts at round 1 here too — otherwise a queued goal promoted by hand shows 第 0 轮 forever.
      // A resumed goal that already ran rounds keeps its number: promotion starts the queue entry, it does not rewind it.
      if (goal.phase !== 'bootstrap' && goal.mode === 'loop' && !(Number(goal.round) > 0)) goal.round = 1
      goal.stopped = false
      clearBlockNotice(goal)
      // A goal queued while still delivery (no table) may have its AC table frozen by the range edit that queued it.
      // Promotion starts it, so its completion conditions must follow the table instead of keeping the no-spec sentence.
      if (goal.mode === 'loop' && Number(goal.specs?.acCount ?? 0) > 0
        && (goal.doneWhen ?? []).some(entry => entry.id === 'all_acs_verified' && entry.state === 'unknown')) {
        let liveConfig = config
        if (!liveConfig) { try { liveConfig = this.engine?.readConfig?.()?.config } catch { liveConfig = undefined } }
        const repo = repoById(liveConfig ?? {}, goal.repo)
        goal.doneWhen = doneWhenForGoal('loop', Number(goal.specs.acCount), String(repo?.acceptance ?? 'deployed'),
          { repo, workflow: Boolean(repo?.workflow?.enabled) })
      }
      goal.updatedAt = at
      goal.activity = [...(goal.activity ?? []), { at, kind: 'open', text: '排队的已开始（手动开始）',
        textI18n: { code: 'goals.activity.started' } }].slice(-ACTIVITY_MAX)
      return goal
    })
  }

  /** Same record for `spec.ask`; kept apart from the nudge so chasing and asking do not silence each other. */
  async markAsk(id, digest) {
    this.ensureLoaded()
    return this.atomic(state => {
      const goal = state.goals.find(item => item.id === id)
      if (!goal) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
      goal.ask = { digest: String(digest ?? ''), at: seconds() }
      return goal
    })
  }

  /** Remember the last nudge to the group (digest + time), so the same request is not posted twice in a day. */
  async markNudge(id, digest) {
    this.ensureLoaded()
    return this.atomic(state => {
      const goal = state.goals.find(item => item.id === id)
      if (!goal) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
      goal.nudge = { digest: String(digest ?? ''), at: seconds() }
      return goal
    })
  }

  /** Cancel a queued goal; an active one has to be stopped first (its tickets are already underway). */
  async cancel(id) {
    this.ensureLoaded()
    return this.atomic(state => {
      const index = state.goals.findIndex(goal => goal.id === id)
      if (index < 0) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
      const goal = state.goals[index]
      if (goal.state !== 'queued') throw goalError(409, '只有排队中的目标可以取消；进行中的目标请先停止', { code: 'goals.cancel-not-queued' })
      state.goals.splice(index, 1)
      return { removed: true, id }
    })
  }

  /** D-07: the recorded deletion for an idempotent requestId, or null. */
  deletionFor(requestId) {
    this.ensureLoaded()
    return (this.state.deletions ?? []).find(entry => entry?.requestId === requestId) ?? null
  }

  /** D-07: remove the goal record and append its deletion audit in one root transaction. */
  async removeGoalWithAudit(id, audit) {
    this.ensureLoaded()
    return this.atomic(state => {
      const index = state.goals.findIndex(goal => goal.id === id)
      if (index < 0) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
      state.goals.splice(index, 1)
      state.deletions = [...(state.deletions ?? []), audit].slice(-100)
      this.workflowStores.delete(id)
      this.workflowCache.delete(id)
      this.linked.delete(id)
      return { removed: true, id, audit }
    })
  }

  /** @param {{note?: string}} [options] */
  async stop(id, options = {}) {
    const { note } = options
    this.ensureLoaded()
    return this.atomic(state => {
      const goal = state.goals.find(item => item.id === id)
      if (!goal) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
      // A closed goal is a record, not a running loop: stopping it would put「已停止」on something that already ended.
      if (goal.state === 'done') throw goalError(409, '目标已收口，不能再叫停。', { code: 'goals.stop-done' })
      if(goal.inspection?.result==='running')goal.cancelInspection=true
      // Stopping twice is the same intention twice; a second「目标已停止」line in the timeline reads like two events.
      if (goal.stopped) return goal
      const at = seconds()
      const custom = typeof note === 'string' && note.trim().length > 0
      goal.stopped = true
      goal.updatedAt = at
      goal.activity = [...goal.activity, { at, kind: 'stop', text: custom ? note.trim() : '目标已停止',
        ...(custom ? {} : { textI18n: { code: 'goals.activity.stopped' } }) }].slice(-ACTIVITY_MAX)
      return goal
    })
  }

  async close(id) {
    this.ensureLoaded()
    return this.atomic(state => {
      const goal = state.goals.find(item => item.id === id)
      if (!goal) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
      if(goal.inspection && goal.state!=='done')throw goalError(409, '验收未通过或恢复未确认', { code: 'goals.inspection-unsettled' })
      // Closing an already closed goal is a no-op: the archival line must not appear twice, and the timestamps should not
      // drift every time a stale page clicks「收口归档」again.
      if (goal.state === 'done') return goal
      const at = seconds()
      goal.state = 'done'
      // Archiving is not a stop: a closed goal that keeps `stopped = true` shows「已停止」on a record that was signed off,
      // and the rail counts it as something waiting for a decision.
      goal.stopped = false
      // Closing is a person archiving the goal, not the loop reaching a judgment: writing `verdict` here made a goal
      // closed mid-testing read as if everything had been decided. The phase stays where the loop actually was (and
      // `nextAction` says it was closed with conditions still open); a goal that did reach verdict keeps it.
      goal.updatedAt = at
      goal.activity = [...goal.activity, { at, kind: 'close', text: '目标已关闭' }].slice(-ACTIVITY_MAX)
      return goal
    })
  }

  /**
   * @param {string} id
   * @param {Record<string, any>} [input]
   * @param {any} [config] live.json config, needed only for the bootstrap→loop probe below. Without it the cached
   *   probe is used, so `setRange` still works for tests and for a caller that never touched the specs.
   */
  async setRange(id, input = {}, config) {
    this.ensureLoaded()
    const before = this.get(id)
    // A workflow cap is an explicit budget authorization, not a scope edit or an implicit resume.
    if (before.workflowRef && input.maxRounds !== undefined) return this.setWorkflowRounds(id, input, config)
    // get() hands back the live record, so remember the mode before the atomic edits it below.
    const wasMode = before.mode
    // Any goal that is not already converging needs a usable AC table before switching to loop. The old check only
    // covered delivery+bootstrap, so a queued goal (phase '') accepted `mode: 'loop'` without one; the tick then only
    // converted delivery+bootstrap and the goal stayed 规格自举 forever when promoted (§13.3).
    const needsAc = input.mode === 'loop'
      && (before.mode !== 'loop' || before.state === 'queued' || before.phase === 'bootstrap')
    // A bootstrap goal switching to loop must land in the SAME state the tick would have produced: phase testing,
    // round 1, frozen ACs. A queued goal keeps phase '' — promotion recomputes it from the frozen table.
    const toLoop = needsAc && before.state !== 'queued' && before.mode !== 'loop'
    if (needsAc) {
      // The probe has to be fresh: a goal edited a second after the spec MR merged must not be rejected by a stale cache.
      try { await this.refreshSpecs(config ?? {}, { force: true }) } catch { /* cached probe below is the fallback */ }
      const probe = this.specsOf(this.get(id))
      if (!probe || probe.error || !(probe.acCount > 0)) {
        throw goalError(400, '仓库里还没有可解析的 AC 表：先把用例规格合进仓库，或保持交付型目标（规格自举）。', { code: 'goals.ac-table-missing' })
      }
    }
    return this.atomic(state => {
      const goal = state.goals.find(item => item.id === id)
      if (!goal) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
      if(goal.inspection)throw goalError(409, '验收目标的变更授权不可调整', { code: 'goals.inspection-frozen' })
      // §12「范围调整走新目标」: a finished goal is a closed record (its evidence, rounds and verdict are what a person
      // signed off on). Editing it in place would rewrite history; the panel offers「沿用范围建新目标」instead.
      if (goal.state === 'done') {
        throw goalError(409, `目标已收口：范围调整要开新目标（沿用范围建新目标），不能改这份台账。`, { code: 'goals.scope-done' })
      }
      // §13.2「群内动态」lists these rows in plain language, so the entry has to say what actually moved: a fixed
      // 「范围已调整」 turns a ledger of edits into a wall of identical lines, and a maxRounds change never touched the range.
      const changes = []
      if (input.scope !== undefined) {
        goal.scope = normalizeScope(input.scope)
        const probe = this.specsOf(goal)
        if (probe) goal.specs = { ...(goal.specs ?? {}), acIds: scopeAcs(probe, goal.scope).map(ac => ac.id) }
        const named = goal.scope.map(entry => [entry.uc, ...(entry.acIds ?? [])].filter(Boolean).join(' ')).join('、')
        changes.push(`范围 ${named || '整张规格'}`)
      }
      if (typeof input.env === 'string' && input.env.trim() && input.env.trim() !== goal.env) {
        goal.env = input.env.trim()
        changes.push(`环境 ${goal.env}`)
      }
      if ((input.mode === 'loop' || input.mode === 'delivery') && input.mode !== goal.mode) {
        goal.mode = input.mode
        changes.push(input.mode === 'loop' ? '改为收敛目标' : '改为交付目标')
      }
      if (input.maxRounds !== undefined) {
        goal.maxRounds = boundedInt(input.maxRounds, goal.maxRounds, 1, 20)
        changes.push(`轮次上限 ${goal.maxRounds}`)
      }
      if (input.maxTickets !== undefined) {
        goal.maxTickets = boundedInt(input.maxTickets, goal.maxTickets, 1, 30)
        changes.push(`工单上限 ${goal.maxTickets}`)
      }
      goal.policy = { ...(goal.policy ?? {}), mode: goal.mode, maxRounds: goal.maxRounds,
        maxTickets: goal.maxTickets }
      // A stop notice tells the group「要接着走，回「开」；改范围在面板那张目标上」 (1.5.280) — so a range change is the
      // other resume path. Without this the goal stays stopped while its numbers move, and that sentence would be false.
      const resumed = Boolean(goal.stopped)
      // Two active loop goals on one repository would both tick and cut Tickets (the same-repo guard open() applies at
      // creation). If another loop goal holds the repo now — e.g. a queued goal was promoted while this one was stopped
      // — resume into the queue instead of silently running both; promotion starts it when the holder ends.
      const holder = resumed ? state.goals.find(other => other !== goal && other.repo === goal.repo
        && other.state === 'active' && other.mode === 'loop' && !other.stopped) : null
      const acceptance = String(repoById(config ?? {}, goal.repo)?.acceptance ?? 'deployed')
      const rangeRepo = repoById(config ?? {}, goal.repo)
      // Same transition the tick performs when the repo's AC table appears (§13.3): the goal keeps its id, starts at
      // round 1 and freezes the ACs its (possibly just changed) scope selects. The probe was validated above.
      if (toLoop) {
        const probe = this.specsOf(goal)
        if (probe && !probe.error && probe.acCount > 0) {
          goal.phase = 'testing'
          goal.round = 1
          goal.specs = { path: probe.specsPath, digest: probe.digest, acCount: probe.acCount,
            acIds: scopeAcs(probe, goal.scope).map(ac => ac.id) }
          goal.doneWhen = doneWhenForGoal('loop', probe.acCount, acceptance,
            { repo: rangeRepo, workflow: Boolean(rangeRepo?.workflow?.enabled) })
          changes.push(holder
            ? `规格已就绪（${probe.acCount} 条 AC）：转为收敛目标`
            : `规格已就绪（${probe.acCount} 条 AC）：进入收敛第 1 轮`)
          // §13.3/§13.2: the ledger records the merge as its own event (the same one the tick writes), so the sheet's
          // group-activity line names what turned this goal into a loop goal. When the same edit also has to queue it,
          // the line says so up front —「第 1 轮开始」followed by「已排到它之后」claimed a round that had not begun.
          goal.activity = [...(goal.activity ?? []), { at: seconds(), kind: 'spec-merged',
            text: holder
              ? `用例规格已就绪（${probe.acCount} 条 AC）：转为收敛目标，同仓已有 ${holder.id} 在收敛，排到它之后`
              : `用例规格已就绪（${probe.acCount} 条 AC）：转为收敛目标，第 1 轮开始`,
            textI18n: holder
              ? { code: 'goals.activity.spec-ready-queued', values: { count: probe.acCount, holder: holder.id } }
              : { code: 'goals.activity.spec-ready', values: { count: probe.acCount } } }].slice(-ACTIVITY_MAX)
        }
      }
      // A queued goal starts no round here (promotion does that), but its frozen table still decides the completion
      // conditions. Without this a delivery record switched to loop kept「交付型：没有 AC 规格」on `all_acs_verified`
      // while the UC rows already listed its ACs.
      if (needsAc && !toLoop && goal.mode === 'loop' && wasMode !== 'loop') {
        const probe = this.specsOf(goal)
        if (probe && !probe.error && probe.acCount > 0) {
          goal.doneWhen = doneWhenForGoal('loop', probe.acCount, acceptance,
            { repo: rangeRepo, workflow: Boolean(rangeRepo?.workflow?.enabled) })
        }
      }
      const requeuedBySwitch = toLoop && Boolean(holder)
      if (resumed) {
        goal.stopped = false
        // Out of `stopped` — the block markers describe the chapter that ended here.
        clearBlockNotice(goal)
      }
      const at = seconds()
      goal.updatedAt = at
      const summary = changes.length ? `已调整：${changes.join('；')}` : '范围已调整'
      goal.activity = [...goal.activity, { at, kind: 'range',
        text: summary.length > 160 ? `${summary.slice(0, 159)}…` : summary }].slice(-ACTIVITY_MAX)
      if (resumed && goal.mode === 'loop' && holder) {
        goal.state = 'queued'
        goal.phase = ''
        // The switch already wrote this transition (with its requeue text) when it was the edit that caused it.
        if (!requeuedBySwitch) {
          goal.activity = [...goal.activity, { at, kind: 'resume-queued',
            text: `同仓已有 ${holder.id} 在收敛：已排到它之后，它结束后自动开始` }].slice(-ACTIVITY_MAX)
        }
      } else if (resumed) {
        goal.activity = [...goal.activity, { at, kind: 'resume',
          text: '已按新范围恢复：接着上一轮继续；之前被叫停的工单保持停止，需要的话去队列重跑' }].slice(-ACTIVITY_MAX)
      }
      return goal
    })
  }

  /** Complete facts for budget/retry decisions; the full Operations ledger wins over its thin state index. */
  workflowRoundContext(goal, config = undefined) {
    let live = config, tickets = [], runs = [], factsUnavailable = false
    try {
      if (this.engine) {
        live = this.engine.readConfig?.()?.config ?? live
        tickets = Object.values(this.engine.state?.tickets ?? {})
        // Read-only consumer: avoid cloning the whole operations ledger for every goal projection/refresh.
        const operations = this.engine.operations
        const complete = typeof operations?.readAll === 'function' ? operations.readAll()
          : operations?.all?.() ?? []
        runs = mergeRunLedgers(complete, this.engine.state?.runs ?? [])
      }
    } catch { factsUnavailable = true }
    const repo = configRepos(live ?? {}).find(entry => entry.id === (goal.repo ?? goal.repoId))
    return { goal, workflow: repo?.workflow, tickets, runs, factsUnavailable }
  }

  // Explicitly adopt an increased repository cap without changing goal scope or resetting consumption.
  async syncTicketLimit(id, input, config) {
    const goal = this.get(id)
    if (!goal.workflowRef || goal.stopped || goal.state !== 'active' || !input.actor
      || typeof input.reason !== 'string' || !input.reason.trim()
      || typeof input.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(input.requestId)) {
      throw goalError(400, '需要运行中的工作流、操作者、请求编号和续额原因', { code: 'goals.ticket-sync-invalid' })
    }
    const store = await this.workflowFor(goal)
    const recordId = 'ticket-limit-' + input.requestId
    const prior = await store.getRecord(recordId)
    return store.commitRecord({
      id: recordId, kind: 'decision', decision: 'ticket-limit', goalId: id,
      // Reopening Desktop rotates the peer ID. A replay keeps the original signer and cannot grant new capacity.
      actor: prior?.actor ?? input.actor,
      reason: input.reason.trim(), before: input.expectedLimit, after: input.maxTickets,
      revision: input.expectedRevision, target: input.expectedTarget, used: input.expectedUsed,
      ...(prior ? { at: prior.at } : {}),
    }, (state, record, created) => {
      const wait = state.blockedReasonI18n
      const ticketWait = state.status === 'waiting' && wait?.code === 'workflow.budget-exhausted'
        && wait.values?.limit === 'tickets' && Number(wait.values.allowed) === record.before
      if (!created && (!ticketWait || state.budget.limits.tickets !== record.after)) return
      const current = this.get(id)
      const { workflow, factsUnavailable } = this.workflowRoundContext(current, config)
      const budget = state.budget
      if (factsUnavailable || !workflow?.enabled || current.stopped || current.state !== 'active'
        || state.status !== 'waiting' || state.revision !== record.revision || state.contract.target !== record.target
        || budget.roundAdjustmentPending || budget.tickets !== record.used || (created && budget.limits.tickets !== record.before)
        || record.used !== record.before || !Number.isInteger(record.after) || record.after <= record.before
        || !Number.isInteger(workflow.plan?.maxTickets) || !Number.isInteger(current.maxTickets)
        || record.after > Math.min(workflow.plan.maxTickets, current.maxTickets, 30)) {
        throw goalError(409, '工作流快照已变化或工单续额超出授权范围', { code: 'goals.ticket-sync-stale' })
      }
      if (created) budget.limits.tickets = record.after
      if (ticketWait) {
        state.status = 'active'
        delete state.blockedReason
        delete state.blockedReasonI18n
      }
    })
  }

  /** D-03: same decision lock as other authorizations, then workflow owner lock, then the short root budget patch. */
  async setWorkflowRounds(id, input, config) {
    this.get(id)
    let applied = false
    const resultOf = record => ({ record, receipt: roundReceiptOf(record) })
    const reconcile = async existing => {
      const store = this.workflowStore(this.get(id))
      await store.queue(() => store.load({ readOnly: true }))
      if (store.readProblem) throw roundError('workflow.round-ledger-unavailable', '轮次台账不可核对')
      const pending = await readRoundJournal(store)
      if (pending || store.ensureLoaded().budget.roundAdjustmentPending) {
        if ((pending?.requestId ?? store.ensureLoaded().budget.roundAdjustmentPending?.requestId) !== existing.requestKey) {
          throw roundError('workflow.round-adjustment-pending', '另一轮次事务待核对：须重放它的原请求')
        }
        if (applied) return { status: 'pending' }
        const owned = await this.workflowFor(this.get(id), { recoverRounds: false })
        const recovered = await owned.exclusive(() => recoverRoundAdjustment({ goals: this, goal: this.get(id),
          store: owned, ...this.workflowRoundContext(this.get(id), config) }))
        return { status: 'committed', result: recovered }
      }
      const record = await store.getRecord(roundRecordId(existing.requestKey))
      const ref = store.ensureLoaded().recordRefs.find(entry => entry.id === record?.id)
      if (!record && !ref) return { status: 'absent' }
      if (!record || record.decision !== 'round-adjustment' || !ref || ref.digest !== recordDigest(record)
        || Number(this.get(id).roundBudgetRevision ?? 0) < record.budgetRevision) {
        throw roundError('workflow.round-adjustment-pending', '轮次审计或目标预算不可核对')
      }
      return { status: 'committed', result: resultOf(record) }
    }
    return guardDecision({
      stateDir: this.stateDir, goalId: id, action: 'goal.range', requestKey: input.requestId,
      payload: input, archive: this.staleArchive, trustedIdentityFields: TRUSTED_IDENTITY_FIELDS,
      apply: async () => {
        applied = true
        const preview = this.workflowStore(this.get(id))
        await preview.queue(() => preview.load({ readOnly: true }))
        if (preview.readProblem) throw roundError('workflow.round-ledger-unavailable', '轮次台账不可核对', true)
        prepareRoundAdjustment({ ...this.workflowRoundContext(this.get(id), config), state: preview.ensureLoaded(), input, now: preview.now() })
        const store = await this.workflowFor(this.get(id), { recoverRounds: false })
        return store.exclusive(async () => {
          if (store.ensureLoaded().roundRecoveryPending) throw roundError('workflow.round-adjustment-pending', '原轮次事务待核对：请先重放原请求')
          const context = this.workflowRoundContext(this.get(id), config)
          if (context.factsUnavailable) throw roundError('workflow.round-ledger-unavailable', '仓库或完整台账不可核对', true)
          const journal = prepareRoundAdjustment({ ...context, state: store.ensureLoaded(), input, now: store.now() })
          // The durable journal is the authority for crash recovery. An illegal request never reaches this write.
          await writeRoundJournal(store, journal)
          const result = await recoverRoundAdjustment({ goals: this, store, ...context })
          await this.refreshWorkflow(this.get(id), { snapshotOnly: true })
          return result
        })
      },
      reconcile,
      replayCommitted: true,
      replay: async existing => {
        const resolution = await reconcile(existing)
        if (resolution.status !== 'committed') throw roundError('workflow.round-adjustment-pending', '轮次回执无法核对')
        return resolution.result
      },
    })
  }

  /** @param {{text?: string, kind?: 'augment'|'negate'}} [options] */
  /**
   * The group's standing corrections for one goal, newest first: §13.5 `correction.create` promises they refine the
   * next round, so the worker brief reads them instead of leaving them on the goal page only.
   * @param {string} id
   * @param {number} [limit]
   * @returns {string[]}
   */
  correctionsFor(id, limit = 5) {
    this.ensureLoaded()
    // `get()` throws for an unknown goal; a brief builder must not take a Ticket down over a stale id.
    const goal = this.list().find(item => item.id === id)
    if (!goal) return []
    return (goal.corrections ?? []).slice(-limit).reverse()
      .map(item => `${item.kind === 'negate' ? '否定' : '补充'}：${item.text}`)
      .filter(Boolean)
  }

  async addCorrection(id, options = {}) {
    const { text, kind } = options
    this.ensureLoaded()
    const body = typeof text === 'string' ? text.trim() : ''
    if (!body) throw goalError(400, '纠偏内容不能为空', { code: 'goals.correction-empty' })
    if (!['augment', 'negate'].includes(kind)) throw goalError(400, '修正类型只能是 augment 或 negate', { code: 'goals.correction-kind-invalid' })
    return this.atomic(state => {
      const goal = state.goals.find(item => item.id === id)
      if (!goal) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
      // Same rule as setRange: a closed goal takes no new instructions — nothing will ever read them, and the record would
      // show a refinement that never applied to a round.
      if (goal.state === 'done') throw goalError(409, `目标已收口：纠偏只对进行中的轮次生效，要接着改请开新目标。`, { code: 'goals.correction-goal-done' })
      // Saying the same thing twice in a row is one instruction, not two: the worker brief would otherwise read the
      // same sentence twice and treat it as two requirements.
      const last = (goal.corrections ?? []).at(-1)
      if (last && last.kind === kind && last.text === body.slice(0, 2000)) return { ...goal, duplicate: true }
      const at = seconds()
      goal.corrections = [...goal.corrections, { text: body.slice(0, 2000), kind, at }].slice(-CORRECTIONS_MAX)
      goal.updatedAt = at
      goal.activity = [...goal.activity, { at, kind: kind === 'negate' ? 'correction-negate' : 'correction',
        text: body.slice(0, 200) }].slice(-ACTIVITY_MAX)
      return goal
    })
  }

  /** Lift a stop: the group message after a stop promises「回「开」」, so a resume path has to exist on the store. */
  async resume(id) {
    this.ensureLoaded()
    return this.atomic(state => {
      const goal = state.goals.find(item => item.id === id)
      if (!goal) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
      if (goal.state === 'done') throw goalError(409, '目标已收口：要接着做请「沿用范围建新目标」。', { code: 'goals.resume-done' })
      if(goal.inspection)throw goalError(409, '禁止重放变更', { code: 'goals.inspection-replay' })
      // A blocked goal can be stopped too (a person stops what the engine gave up on); refusing to resume it would leave
      // 「叫停」as a one-way door. Resuming only lifts the stop — whatever blocked it stays blocked until tick re-checks it.
      if (!['active', 'blocked'].includes(goal.state)) {
        throw goalError(409, `目标当前是 ${goal.state}，只有进行中或受阻的目标能恢复。`, { code: 'goals.resume-state-invalid', values: { state: goal.state } })
      }
      if (!goal.stopped) return goal
      // Same same-repo guard as setRange: never un-stop a loop goal into a repository another loop goal is converging on.
      const holder = goal.mode === 'loop' ? state.goals.find(other => other !== goal && other.repo === goal.repo
        && other.state === 'active' && other.mode === 'loop' && !other.stopped) : null
      const at = seconds()
      goal.stopped = false
      // The stop was its own chapter: if the goal blocks again (same reason included) the group must hear it again.
      clearBlockNotice(goal)
      goal.updatedAt = at
      if (holder) {
        goal.state = 'queued'
        goal.phase = ''
        goal.activity = [...goal.activity, { at, kind: 'resume-queued',
          text: `同仓已有 ${holder.id} 在收敛：已排到它之后，它结束后自动开始` }].slice(-ACTIVITY_MAX)
      } else {
        goal.activity = [...goal.activity, { at, kind: 'resume',
          text: '已恢复：接着上一轮继续；之前被叫停的工单保持停止，需要的话去队列重跑' }].slice(-ACTIVITY_MAX)
      }
      return goal
    })
  }

  /** Record one human AC verdict (passed/failed/pending) — the only path that can satisfy a 人工 AC. */
  /** @param {{acId?: string, result?: 'passed'|'failed'|'pending', evidence?: string, evidenceRefs?: string[],
   *   actor?: {kind?: string, id?: string}, expectedRevision?: number, expectedTarget?: string, requestId?: string,
   *   messageId?: string | null, messageKey?: string, channelId?: string | null, channelType?: string, source?: string}} [options] */
  async confirmAc(id, options = {}) {
    this.ensureLoaded()
    const live = this.get(id)
    if (!live) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
    // M01/M02：新目标的人工判定进台账（人作为 verifier 的一条 verification 记录），不是 acResults 的快捷写入。
    if (live.workflowRef) return this.confirmWorkflowAc(live, options)
    const requestKey = String(options?.requestId ?? '').trim()
    return guardDecision({
      stateDir: this.stateDir, goalId: live.id, action: 'ac.confirm', requestKey,
      payload: options, archive: this.staleArchive, scope: 'goal', source: 'ac-confirm',
      messageId: options.messageId, currentVersion: { contractRevision: 0, target: '' },
      trustedIdentityFields: TRUSTED_IDENTITY_FIELDS,
      apply: () => this._confirmAcBody(id, options),
      replay: existing => this._confirmAcBody(id, existing?.request ?? options),
      reconcile: async existing => {
        const request = existing?.request ?? options
        const key = String(request?.requestId ?? '').trim()
        this.ensureLoaded()
        const current = this.get(id)
        if (!key || !current?.acConfirmReceipts?.[key]) return { status: 'absent' }
        return { status: 'committed', result: current }
      },
    })
  }

  /**
   * Reconcile a pending guarded workflow decision against the authoritative workflow ledger.
   * Returns `committed` only when the domain record/state proves the decision took effect; otherwise `absent`
   * so the idempotent body can finish or re-apply the request.
   * @param {any} goal @param {any} existing @param {any} fallback
   */
  async _reconcileWorkflowDecision(goal, existing, fallback = {}) {
    const request = existing?.request ?? fallback
    const key = String(request?.requestId ?? existing?.requestKey ?? '').trim()
    if (!key) return { status: 'absent' }
    const action = String(existing?.action ?? '')
    const digest = createHash('sha256').update(key).digest('hex').slice(0, 32)
    const store = await this.workflowFor(goal)
    const read = id => store.getRecord(id).catch(() => null)
    if (action === 'ac.confirm') {
      const record = await read(`acreq-${digest}`)
      return record ? { status: 'committed', result: record } : { status: 'absent' }
    }
    if (action === 'ac.evidence') {
      const record = await read(`evr_${digest}`)
      return record ? { status: 'committed', result: { record, replayed: true } } : { status: 'absent' }
    }
    if (action === 'workflow.node') {
      const recordId = `nodereq-${digest}`
      const record = await read(recordId)
      if (record) {
        // 记录原件存在还不够：只有台账索引也收到它，才证明领域节点与记录在同一事务落盘。孤儿留给幂等重试应用。
        const indexed = (store.ensureLoaded().recordRefs ?? []).some(ref => ref?.id === recordId)
        if (!indexed) return { status: 'absent' }
        const nodeId = record.request?.nodeId ?? request.nodeId
        const node = (store.ensureLoaded().nodes ?? []).find(entry => String(entry.id) === String(nodeId))
        return { status: 'committed', result: { node, replayed: true, workflow: await this.refreshWorkflow(goal) } }
      }
      // 旧版本把节点写与记录写分开：若崩溃在两者之间，节点已在本决定之后被推进，但记录缺失。
      // 只有确认节点确由这笔待定请求改过才补写决定记录并返回已提交；否则按 absent 交回幂等应用。
      const nodeId = fallback?.nodeId ?? request?.nodeId
      const node = (store.ensureLoaded().nodes ?? []).find(entry => String(entry.id) === String(nodeId))
      const createdAt = Date.parse(existing?.createdAt ?? '')
      const nodeUpdated = Date.parse(node?.updatedAt ?? '')
      const kind = String(fallback?.action ?? request?.action ?? '')
      if (!node || !Number.isFinite(createdAt) || !Number.isFinite(nodeUpdated) || nodeUpdated <= createdAt) return { status: 'absent' }
      const wantedBot = fallback?.botId !== undefined ? fallback.botId : request?.botId
      const bot = typeof wantedBot === 'string' && wantedBot.trim() ? wantedBot.trim() : null
      const applied = kind === 'assign'
        ? node.botId === bot || (node.pendingAssign && node.pendingAssign.botId === bot)
        : kind === 'retry' && ['pending', 'dispatching', 'running', 'completed', 'skipped'].includes(String(node.status))
      if (!applied) return { status: 'absent' }
      const contract = store.ensureLoaded().contract ?? {}
      const repairRequest = {
        nodeId: node.id,
        action: kind === 'retry' ? 'node-retry' : 'node-assign',
        ...(kind === 'assign' ? { botId: bot } : {}),
        contractRevision: Number(fallback?.expectedRevision !== undefined ? fallback.expectedRevision : contract.revision ?? 0),
        target: String(fallback?.expectedTarget !== undefined ? fallback.expectedTarget : contract.target ?? ''),
      }
      await store.appendRecord({ id: recordId, kind: 'decision', decision: repairRequest.action, request: repairRequest,
        actor: fallback?.actor ?? null, contractRevision: repairRequest.contractRevision, target: repairRequest.target,
        at: store.now() })
      return { status: 'committed', result: { node: store.ensureLoaded().nodes.find(entry => entry.id === node.id),
        replayed: true, workflow: await this.refreshWorkflow(goal) } }
    }
    if (action === 'finding.resolve') {
      const record = await read(`findingreq-${digest}`)
      if (!record) return { status: 'absent' }
      const finding = (store.ensureLoaded().findings ?? [])
        .find(entry => String(entry.id) === String(record.findingId ?? request.findingId))
      if (!finding || finding.resolutionDecisionRef !== record.id) return { status: 'absent' }
      return { status: 'committed', result: { finding, replayed: true, workflow: await this.refreshWorkflow(goal) } }
    }
    if (action === 'program.reconcile' || action === 'run.reconcile') {
      const program = action === 'program.reconcile'
      const id = `${program ? 'progreconcile' : 'runreconcile'}-${digest}`
      const record = await read(id)
      if (!record) return { status: 'absent' }
      const reservation = (workflowBudgetOf(store.ensureLoaded()).reservations ?? [])
        .find(entry => entry.id === (record.slotId ?? request.slotId))
      const marker = program
        ? reservation?.programReconciliation?.decisionRef
        : reservation?.runReconciliation?.decisionRef
      if (marker !== id) return { status: 'absent' }
      const result = program
        ? await this._reconcileWorkflowProgramSlotBody(goal, request)
        : await this._reconcileWorkflowRunSlotBody(goal, request)
      return { status: 'committed', result }
    }
    if (action === 'contract.confirm') {
      const id = `contractreq-${digest}`
      const record = await read(id)
      if (!record || store.ensureLoaded().contract?.confirmationRef !== id) return { status: 'absent' }
      return { status: 'committed', result: await this.refreshWorkflow(goal) }
    }
    if (action === 'candidate.bind') {
      const record = await read(`bindreq-${digest}`)
      if (!record) return { status: 'absent' }
      const contract = store.ensureLoaded().contract ?? {}
      if (String(contract.target ?? '') !== String(record.target ?? request.candidate ?? '')) return { status: 'absent' }
      return { status: 'committed', result: await this.refreshWorkflow(goal) }
    }
    if (action === 'validation.import') {
      const inputs = Array.isArray(request?.records) ? request.records
        : Array.isArray(request?.inputs) ? request.inputs : []
      if (!inputs.length) return { status: 'absent' }
      const records = []
      for (let index = 0; index < inputs.length; index += 1) {
        const id = `req-${createHash('sha256').update(`${key}:${index}`).digest('hex').slice(0, 32)}`
        const record = await read(id)
        if (!record) return { status: 'absent' }
        records.push(record)
      }
      return { status: 'committed', result: { created: 0, records: records.length, workflow: await this.refreshWorkflow(goal) } }
    }
    if (action === 'workflow.exception') {
      const record = await read(`excreq-${digest}`)
      return record ? { status: 'committed', result: { record, workflow: await this.refreshWorkflow(goal) } } : { status: 'absent' }
    }
    if (action === 'workflow.accept') {
      const id = `accept-${digest}`
      const state = store.ensureLoaded()
      const accept = (state.nodes ?? []).find(node => node.taskRole === 'accept' && node.kind === 'human')
      if (!accept?.decisionRefs?.includes(id)) return { status: 'absent' }
      const record = await read(id)
      return record
        ? { status: 'committed', result: { record, replayed: true, workflow: await this.refreshWorkflow(goal) } }
        : { status: 'absent' }
    }
    return { status: 'absent' }
  }

  /** @param {any} id @param {any} [options] */
  async _confirmAcBody(id, options = {}) {
    const { acId, result, evidence } = options
    this.ensureLoaded()
    const key = typeof acId === 'string' ? acId.trim() : ''
    if (!key) throw goalError(400, 'acId 不能为空', { code: 'goals.ac-id-required' })
    if (!['passed', 'failed', 'pending'].includes(result)) throw goalError(400, 'result 只能是 passed / failed / pending', { code: 'goals.ac-result-invalid' })
    // §13.3: a human AC verdict carries its evidence — the judgement is worthless to the next round without what was
    // checked. Optional (an old caller still works), capped so one paste cannot bloat goals.json.
    const note = typeof evidence === 'string' ? evidence.trim().slice(0, 1000) : ''
    const live = this.get(id)
    if (!live) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
    // M01/M02：新目标的人工判定进台账（人作为 verifier 的一条 verification 记录），不是 acResults 的快捷写入。
    if (live.workflowRef) {
      return this.confirmWorkflowAc(live, { ...options, acId: key, result, evidence: note,
        evidenceRefs: Array.isArray(options.evidenceRefs) ? options.evidenceRefs : [], actor: options.actor })
    }
    return this.atomic(state => {
      const goal = state.goals.find(item => item.id === id)
      if (!goal) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
      const requestKey = String(options?.requestId ?? '').trim()
      const receipts = goal.acConfirmReceipts && typeof goal.acConfirmReceipts === 'object'
        ? { ...goal.acConfirmReceipts } : {}
      if (requestKey && receipts[requestKey]) return goal
      // §12: a closed goal is a signed record — rewriting an AC verdict after the sign-off would change what the package
      // says was accepted. A different outcome is a new goal, not an edit to this one.
      if (goal.state === 'done') throw goalError(409, `目标已收口：判定已随记录签字，要改判定请开新目标。`, { code: 'goals.ac-goal-done' })
      // A verdict for an AC this goal does not verify (stale page, typo, an AC from another repo) would sit in the ledger
      // as if a person had judged something here. Refuse it and say which id was not recognised.
      const known = new Set(this.acsOf(goal).map(ac => ac.id))
      if (!known.has(key)) throw goalError(404, `未知 AC：${key}（不在这个目标的规格范围内）`, { code: 'goals.ac-unknown-spec', values: { key } })
      goal.acResults = { ...(goal.acResults ?? {}), [key]: result }
      // The source has to follow the verdict, not only the first Ticket that carried it: a human overriding a Ticket's
      // pass with a fail would otherwise still be shown as "工单 tkt_x 证出来" in the package.
      const at = seconds()
      const sources = { ...(goal.acSources ?? {}) }
      if (result === 'pending') delete sources[key]
      else sources[key] = { kind: 'manual', at }
      goal.acSources = sources
      // `pending` takes a verdict back. Keeping the old evidence would leave the package showing「查了什么」for an AC
      // that currently has no verdict — the note belongs to the verdict it was written for.
      if (result === 'pending') {
        if (goal.acEvidence?.[key]) {
          const rest = { ...(goal.acEvidence ?? {}) }
          delete rest[key]
          goal.acEvidence = rest
        }
      } else if (note) {
        goal.acEvidence = { ...(goal.acEvidence ?? {}), [key]: { text: note, at } }
      }
      // Keep the newest verdicts only: an old, superseded 「不通过」 text would otherwise stay in the package as if it
      // were still the reason behind the AC.
      const evidenceEntries = Object.entries(goal.acEvidence ?? {})
      if (evidenceEntries.length > AC_EVIDENCE_MAX) {
        goal.acEvidence = Object.fromEntries(evidenceEntries
          .sort((left, right) => Number(left[1]?.at ?? 0) - Number(right[1]?.at ?? 0))
          .slice(-AC_EVIDENCE_MAX))
      }

      goal.updatedAt = at
      if (requestKey) {
        receipts[requestKey] = { at, acId: key, verdict: result, evidence: note }
        const keys = Object.keys(receipts)
        for (const staleKey of keys.slice(0, Math.max(0, keys.length - 50))) delete receipts[staleKey]
        goal.acConfirmReceipts = receipts
      }
      const verdict = result === 'passed' ? '通过' : result === 'failed' ? '不通过' : '待确认'
      goal.activity = [...goal.activity, { at, kind: 'ac-confirm',
        text: `${key} 人工确认：${verdict}${note ? ` · ${note.slice(0, 120)}` : ''}`, ref: key }].slice(-ACTIVITY_MAX)
      // A human verdict is evidence the loop should act on now, not at the next scheduled tick: without this the sheet
      // kept saying「有 AC 等待人工确认」and the totals stayed stale for up to a poll interval after the click.
      this.recomputeConditions(goal)
      return goal
    })
  }

  /**
   * Re-derive the AC conditions from `acResults` without a tick. Used right after a human verdict so the sheet and the
   * package agree with the click; `tick()` performs the same derivation with Ticket evidence attached.
   * @param {any} goal
   */
  recomputeConditions(goal) {
    const acs = this.acsOf(goal)
    if (!acs.length) return
    const results = goal.acResults ?? {}
    const setState = (id, state, detail) => {
      const entry = (goal.doneWhen ?? []).find(item => item.id === id)
      if (!entry) return
      if (state && entry.state !== state) entry.state = state
      if (detail && entry.detail !== detail) entry.detail = detail
    }
    const allPassed = acs.every(ac => results[ac.id] === 'passed')
    const anyFailed = acs.some(ac => results[ac.id] === 'failed')
    setState('all_acs_verified', allPassed ? 'met' : anyFailed ? 'unmet' : 'waiting',
      `${acs.filter(ac => results[ac.id] === 'passed').length}/${acs.length} 条通过`)
    const scope = Array.isArray(goal.scope) ? goal.scope : []
    if (!scope.length) return
    const probe = this.specsOf(goal)
    for (const entry of scope) {
      const groupAcs = probe ? scopeAcs(probe, [entry]) : []
      const condition = conditionFor(entry.uc || entry.acIds.join(','), groupAcs, results, () => [])
      setState(condition.id, condition.state, condition.detail)
    }
  }

  /** The Bot's standing notes (§12), read back for the editor and injected into the next round's brief by the executor. */
  async notesFor(botId) {
    const clean = String(botId ?? '').replace(/[^a-zA-Z0-9._-]/g, '').replace(/^[.\-_]+/, '')
    if (!clean) return ''
    try {
      return await readFile(join(this.stateDir, 'bot-notes', `${clean}.md`), 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return ''
      throw error
    }
  }

  /** One Bot note file; the executor injects it into the next round's brief (see notesFor). */
  /** @param {{botId?: string, text?: string}} [options] */
  async saveNotes(options = {}) {
    const writerToken = this.writerToken
    this.assertActiveWriter({ writerToken })
    const { botId, text } = options
    const clean = String(botId ?? '').replace(/[^a-zA-Z0-9._-]/g, '').replace(/^[.\-_]+/, '')
    if (!clean) throw goalError(400, 'botId 不合法', { code: 'goals.bot-id-invalid' })
    const body = typeof text === 'string' ? text.slice(0, NOTES_MAX) : ''
    const dir = join(this.stateDir, 'bot-notes')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    this.assertActiveWriter({ writerToken })
    const file = join(dir, `${clean}.md`)
    await writeFile(file, `${body}\n`, { mode: 0o600 })
    return file
  }

  /** Append one activity row (group commands that only acknowledge something). */
  /**
   * §13.1 line 85: the group line about a hard cap is only sent when the send actually succeeded. `sent: true` records
   * the reason it covered so a later block of a different kind is a new event; `sent: false` only records the attempt,
   * so the next tick retries (throttled by the engine) instead of dropping the message forever when the client was
   * offline during the transition tick.
   */
  async noteBlockNotice(id, { reason = 'blocked', at = seconds(), sent = false } = {}) {
    this.ensureLoaded()
    return this.atomic(state => {
      const goal = state.goals.find(item => item.id === id)
      if (!goal) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
      if (sent) {
        goal.blockNotifiedAt = at
        goal.blockNotifiedReason = String(reason)
        delete goal.blockNotifyAttemptAt
      } else {
        goal.blockNotifyAttemptAt = at
      }
      return goal
    })
  }

  /** §13.6: a stalled goal is reported at most once a day — the marker keeps the loop from re-sending it every tick. */
  async markReported(id, at = seconds(), key = '') {
    this.ensureLoaded()
    return this.atomic(state => {
      const goal = state.goals.find(item => item.id === id)
      if (!goal) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
      goal.lastReportAt = at
      goal.lastStallKey = key
      return goal
    })
  }

  /**
   * §13.6: 24h 播报 — active goals whose last activity is older than a day, one sentence, no new inference.
   * The sentence is "still stuck at the old phase", so it goes quiet until the goal has moved (key) or a day passed.
   */
  async stalled(now = seconds(), windowMs = DAY_MS) {
    if (!this.loaded) await this.load()
    return this.list().filter(goal => goal.state === 'active' && !goal.stopped)
      .map(goal => {
        const lastActivityAt = Number((goal.activity ?? []).at(-1)?.at ?? goal.updatedAt ?? 0)
        const idleMs = now * 1000 - lastActivityAt * 1000
        const reportedAt = Number(goal.lastReportAt ?? 0)
        const key = stallKey(goal)
        const due = idleMs >= windowMs
          && (now - reportedAt >= windowMs / 1000 || goal.lastStallKey !== key)
        return { goal, idleMs, key, due }
      })
      .filter(item => item.due)
  }

  async addActivity(id, entry = {}) {
    this.ensureLoaded()
    return this.atomic(state => {
      const goal = state.goals.find(item => item.id === id)
      if (!goal) throw goalError(404, `未知目标：${id}`, { code: 'goals.goal-unknown', values: { id } })
      const at = seconds()
      const twin = entry.textI18n && typeof entry.textI18n === 'object' && typeof entry.textI18n.code === 'string'
        ? { code: entry.textI18n.code,
          ...(entry.textI18n.values && typeof entry.textI18n.values === 'object' ? { values: entry.textI18n.values } : {}) }
        : undefined
      goal.activity = [...goal.activity, { at, kind: String(entry.kind ?? 'note'), text: String(entry.text ?? '').slice(0, 300),
        ...(twin ? { textI18n: twin } : {}), ...(entry.ref ? { ref: String(entry.ref) } : {}) }].slice(-ACTIVITY_MAX)
      goal.updatedAt = at
      return goal
    })
  }

  /**
   * Re-probe the spec for every repository a live goal points at. Cached for `SPEC_CACHE_MS`; a changed file is picked up
   * on the next tick without rescanning on every panel poll.
   */
  async refreshSpecs(config, { force = false } = {}) {
    this.ensureLoaded()
    const now = Date.now()
    for (const goal of this.state.goals) {
      const repo = repoById(config, goal.repo)
      if (!repo) continue
      const cached = this.specCache.get(goal.repo)
      if (!force && cached && now - cached.at < SPEC_CACHE_MS) continue
      try {
        const probe = await probeSpecRepo(repo)
        this.specCache.set(goal.repo, { at: now, probe })
      } catch (error) {
        this.log(`spec probe ${goal.repo} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  specsOf(goal) {
    return this.specCache.get(goal.repo)?.probe
  }

  acsOf(goal) {
    if (goal?.specs?.goalLocal === true) {
      return Array.isArray(goal.specs.acs) ? goal.specs.acs.map(entry => ({ ...entry })) : []
    }
    const probe = this.specsOf(goal)
    const scoped = probe ? scopeAcs(probe, goal.scope) : []
    const frozen = goal.specs?.acIds ?? []
    if (!frozen.length) {
      // A legacy delivery goal with no range has no acceptance contract: never borrow the repository's whole table.
      if (goal?.mode === 'delivery' && !(Array.isArray(goal.scope) && goal.scope.length)) return []
      return scoped
    }
    const known = new Map(scoped.map(ac => [ac.id, ac]))
    // An AC that disappeared from the spec still belongs to the frozen range: keep the id, title falls back to itself, and
    // the evidence type stays a person's call — defaulting to a machine-verifiable type would let a worker pass (or fail)
    // a row nobody can read any more. 「人工」 keeps it pending until someone confirms it.
    return frozen.map(id => known.get(id) ?? { id, title: id, evidence: '人工', uc: '' })
  }

  /**
   * The workflow ledger of one goal (`workflow/<goalId>/`), created on demand. Every write goes through this store — the
   * goal record only keeps `workflowRef`, which is what tells the legacy tick to stay out (M01).
   * @param {any} goal
   */
  workflowStore(goal) {
    if (!goal?.id) throw goalError(409, '缺少目标', { code: 'goals.goal-missing' })
    // F7：同一进程内每个目标只有一个台账实例，实例身份与串行队列才能跨调用保持，否则所有权围栏形同虚设。
    let store = this.workflowStores.get(goal.id)
    if (!store) {
      store = new WorkflowStore({ stateDir: this.stateDir, goalId: goal.id })
      this.workflowStores.set(goal.id, store)
    }
    return store
  }

  /**
   * P1 of the re-acceptance: an existing goal reloaded by a restarted engine must take the ledger over before it
   * writes, or every confirmation/import answers 409. `claim` is idempotent for the owner and bumps the generation for
   * anyone else; it is the one place that needs to exist for both new and reloaded goals.
   */
  async workflowFor(goal, { initialize = false, recoverRounds = true } = {}) {
    const writerToken = this.writerToken
    this.assertActiveWriter({ writerToken })
    const store = this.workflowStore(goal)
    // A reload must not replace the in-memory state while an owned mutation is awaiting its durable write.
    await store.queue(async () => {
      this.assertActiveWriter({ writerToken })
      if (initialize) {
        await mkdir(join(this.stateDir, 'workflow'), { recursive: true, mode: 0o700 })
        try { await mkdir(store.dir, { mode: 0o700 }) }
        catch (error) {
          if (error?.code === 'EEXIST') throw goalError(409, `目标台账身份 ${goal.id} 已存在：不能重新初始化`, { code: 'goals.ledger-exists', values: { goal: goal.id } })
          throw error
        }
      }
      return store.load({ readOnly: !initialize })
    })
    this.assertActiveWriter({ writerToken })
    if (store.blocked) return store
    if (store.generation === null) {
      const claimed = await store.claim(goal.id)
      if (!claimed.ok) {
        const owner = claimed.owner?.instanceId ?? claimed.owner?.pid
        if (owner !== undefined && owner !== null) {
          throw goalError(409, `验证台账由实例 ${owner} 持有：本实例不能接管`, { code: 'goals.ledger-held-by-instance', values: { owner } })
        }
        throw goalError(409, '验证台账由实例 其它实例 持有：本实例不能接管', { code: 'goals.ledger-held-by-other' })
      }
    }
    if (recoverRounds && store.ensureLoaded().roundRecoveryPending) {
      await store.exclusive(() => recoverRoundAdjustment({ goals: this, store, ...this.workflowRoundContext(goal) }))
    }
    return store
  }

  /** The frozen contract a workflow goal was opened with: the scoped ACs (or the frozen ids that vanished from the spec). */
  workflowContractOf(goal, probe, specDigest = goal.specs?.digest ?? '', repo = undefined) {
    const goalLocal = goal?.specs?.goalLocal === true
    const scoped = probe ? scopeAcs(probe, goal.scope) : []
    const frozen = goal.specs?.acIds ?? []
    const known = new Map(scoped.map(ac => [ac.id, ac]))
    const acs = goalLocal
      ? (Array.isArray(goal.specs?.acs) ? goal.specs.acs : [])
      : frozen.length ? frozen.map(id => known.get(id) ?? { id, title: id, evidence: '人工', uc: '' }) : scoped
    let sourceRepo = repo
    if (!sourceRepo) {
      try {
        const config = this.engine?.readConfig?.()?.config
        sourceRepo = Array.isArray(config?.repos) ? config.repos.find(entry => entry.id === goal.repo) : undefined
      } catch { sourceRepo = undefined }
    }
    const effectiveMethod = effectiveMethodOfRepo(sourceRepo)
    const methodProfile = String(probe?.methodProfile || effectiveMethod?.profile || METHOD_PROFILE)
    const methodDigest = String(probe?.methodDigest || methodDigestOf(effectiveMethod))
    const frozenContract=buildContract({
      revision: Number(goal.workflowRef?.contractRevision ?? 1),
      specDigest,
      methodProfile,
      methodDigest,
      risk: riskOfProbe(probe),
      acs,
      goalLocal,
    })
    if (!goal.acceptanceOnly) return frozenContract
    const accepted = asAcceptance(frozenContract)
    accepted.acs.forEach(ac => {
      ac.uc = probe?.uses?.find(use => use.acIds?.includes(ac.id))?.uc ?? known.get(ac.id)?.uc ?? ''
    })
    return accepted
  }

  /**
   * AC-SDLC-010：证据引用要么是人工口述（`manual:` 前缀，只有人验证者的口述算），要么必须指向一个**可读、未截断、
   * 内容对得上**的持久工件。文件存在但为空、是目录、或摘要与记录不符，都不算通过证据。
   * @param {string} ref @param {any} [record]
   */
  evidenceAvailable(ref, record = null) {
    return this.inspectEvidenceAvailable(ref, record).ok
  }

  /**
   * Inspect one evidence reference used by the verification ledger: existence, regular readable non-empty file,
   * declared byte size and declared sha256. Returns a stable reason code instead of a bare boolean.
   * @param {string} ref @param {any} [record]
   */
  inspectEvidenceAvailable(ref, record = null) {
    const text = String(ref ?? '').trim()
    if (!text) return { ok: false, state: 'unbound', reasonCode: 'evidence.unbound', ref: '' }
    if (text.startsWith('manual:')) {
      const ok = !record || String(record?.verifier?.kind ?? '') === 'human'
      return { ok, state: ok ? 'valid' : 'unbound', reasonCode: ok ? '' : 'evidence.unbound', ref: text }
    }
    const path = artifactPathOf(this.stateDir, text)
    if (!path) return { ok: false, state: 'unbound', reasonCode: 'evidence.unbound', ref: text }
    try {
      const info = statSync(path)
      if (!info.isFile() || info.size === 0) return { ok: false, state: 'missing', reasonCode: 'evidence.unreadable', ref: text }
      let content
      try { content = readFileSync(path) } catch { return { ok: false, state: 'missing', reasonCode: 'evidence.unreadable', ref: text } }
      if (!content.length) return { ok: false, state: 'missing', reasonCode: 'evidence.unreadable', ref: text }
      const actual = { bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') }
      // 声明了字节数就必须对得上：一份 28 字节的证据被截成 1 字节，即使没有摘要也不能算「可读」。
      const boundDigest = /^uat\/[a-f0-9-]{36}\/([a-f0-9]{64})\.[a-z]+$/.exec(text)?.[1]
        ?? /^[A-Za-z0-9_-]+\/([a-f0-9]{64})-/.exec(text)?.[1]
      if (boundDigest && actual.sha256 !== boundDigest) return { ok: false, state: 'stale',
        reasonCode: 'evidence.digest-mismatch', ref: text, expected: { sha256: boundDigest }, actual }
      const declared = Number(record?.evidenceBytes)
      if (Number.isFinite(declared) && declared > 0 && actual.bytes !== declared) {
        return { ok: false, state: 'stale', reasonCode: 'evidence.size-mismatch', ref: text,
          expected: { bytes: declared, sha256: String(record?.evidenceSha256 ?? '').trim().toLowerCase() }, actual }
      }
      const expected = String(record?.evidenceSha256 ?? '').trim().toLowerCase()
      if (expected && actual.sha256 !== expected) {
        return { ok: false, state: 'stale', reasonCode: 'evidence.digest-mismatch', ref: text,
          expected: { bytes: Number.isFinite(declared) ? declared : actual.bytes, sha256: expected }, actual }
      }
      return { ok: true, state: 'valid', reasonCode: '', ref: text, actual,
        ...(expected ? { expected: { bytes: Number.isFinite(declared) ? declared : actual.bytes, sha256: expected } } : {}) }
    } catch (error) {
      const missing = error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
      return { ok: false, state: 'missing', reasonCode: missing ? 'evidence.missing' : 'evidence.unreadable', ref: text }
    }
  }

  /**
   * Create the ledger a workflow goal is verified against. Callers remove the goal if this throws (no ledger, no
   * workflowRef), so a half-initialised contract can never be confirmed against.
   * @param {any} goal @param {{probe?: any, repo?: any}} options
   */
  async initWorkflowGoal(goal, { probe, repo } = {}) {
    const store = await this.workflowFor(goal, { initialize: true })
    const contract = this.workflowContractOf(goal, probe, goal.specs?.digest ?? '', repo)
    const claimed = await store.claim(goal.id)
    if (!claimed.ok) throw goalError(409, `目标 ${goal.id} 的验证台账已由另一个进程接管`, { code: 'goals.ledger-taken-over', values: { goal: goal.id } })
    await store.atomic(state => {
      // T04: the template is pinned and materialised once, so node attempts are durable from the first tick.
      const template = templateOf(goal.workflowRef.template, goal.workflowRef.templateVersion)
      state.template = { id: template.id, version: template.version, digest: template.digest }
      state.nodes = instantiateNodes(template)
      if(goal.acceptanceOnly) {
        const local=state.nodes.find(n=>n.taskRole==='local-uat')
        local.candidate=goal.acceptanceBase
      }
      state.contract = {
        ...contract,
        // M1（validation-only@1）：先有契约，再确认要验证的目标版本；确认前所有记录保持 unbound。
        target: goal.acceptanceBase?.commit??'', environment: goal.env ?? '', confirmedAt: null, confirmationRef: '',
        // AC-SDLC-011：启动契约要能回答「走到哪个终点、被授权做什么」。两者都从仓库配置快照而来，确认时再绑定。
        endpoint: endpointForWorkflow({ template: template.id, templateVersion: template.version }, repo),
        authority: workflowAuthorityOf({ workflow: repo?.workflow }),
      }
      // AC-SDLC-011/020/021：草案/目标上记录的预算与仓库计划取更严格值，写进台账后控制器才真的受约束。
      state.budget = { ...state.budget, limits: effectiveBudgetLimits({ goal, workflow: repo?.workflow }),
        roundRevision: 0, roundAuthorization: { source: 'goal-open', maxRounds: goal.maxRounds, revision: 0 } }
      state.status = 'active'
      return state
    })
    await this.refreshWorkflow(goal, { snapshotOnly: true })
  }

  /**
   * Drift is about the ACs this contract froze, not every file that happens to live in the spec directory.
   * A new UC file (or an AC outside the range) must not invalidate earlier verification records.
   */
  workflowSpecDrift(contract, probe, liveSpecDigest) {
    if (contract?.goalLocal === true) return false
    const frozen = Array.isArray(contract?.acs) ? contract.acs : []
    if (frozen.length && Array.isArray(probe?.acs) && !probe.error) {
      const live = new Map(probe.acs.map(ac => [String(ac?.id ?? '').toUpperCase(), ac]))
      if (frozen.some(entry => !live.has(String(entry?.id ?? '').toUpperCase()))) return true
      const fresh = buildContract({ acs: frozen.map(entry => live.get(String(entry.id).toUpperCase())) }).acs
      return frozen.some((entry, index) => {
        const current = fresh[index]
        return current.digest !== entry.digest
          || current.evidence !== (String(entry.sourceEvidence ?? entry.evidence ?? '') || '人工')
          || String(current.kind ?? '') !== String(entry.kind ?? '')
      })
    }
    return Boolean(liveSpecDigest) && String(contract?.specDigest ?? '') !== String(liveSpecDigest)
  }

  /**
   * Evaluate one workflow goal from its records and publish the projection the cockpit reads. A Ticket's acceptance is
   * never an input (M01/AC-001). Returns `null` for goals that carry no workflowRef.
   * @param {any} goal
   * @param {{snapshotOnly?: boolean, recordSnapshot?: [any, any, any?]}} [options] Read an already-loaded ledger without claiming or persisting an outcome.
   */
  async refreshWorkflow(goal, { snapshotOnly = false, recordSnapshot } = {}) {
    if (!goal?.workflowRef || !this.state) return null
    const store = snapshotOnly ? this.workflowStores.get(goal.id) : await this.workflowFor(goal)
    if (!store?.loaded) return null
    const current = store.ensureLoaded()
    const contract = current.contract
    if (!contract) {
      const summary = { status: 'blocked', outcome: 'blocked', blocked: true,
        readProblem: store.readProblem ?? '工作流契约缺失，无法核对当前验证状态',
        ...(store.readProblem ? {} : { readProblemI18n: { code: 'workflow.contract-missing' } }),
        signature: null, acs: [] }
      this.workflowCache.set(goal.id, summary)
      return summary
    }
    // 规格摘要以仓库里的最新探测为准：工作流目标的 `goal.specs` 是开目标时的快照，不会被旧 tick 改写。
    const goalLocal = contract?.goalLocal === true
    const probe = goalLocal ? null : this.specsOf(goal)
    const liveSpecDigest = goalLocal
      ? String(goal.specs?.digest ?? contract.specDigest ?? '')
      : String(probe?.digest ?? goal.specs?.digest ?? '')
    const specDrift = this.workflowSpecDrift(contract, probe, liveSpecDigest)
    // M02/AC-005：漂移时给出冻结原文与当前文件的可审阅差异（有冻结工件时才计算）。
    const specDiff = specDrift ? await specDiffOf({ store, contract, probe }) : undefined
    /** @type {[any, any, any?]} */
    const records = recordSnapshot
      ?? await Promise.all([store.listRecords('verification'), store.listRecords('exception'), store.listRecords('evidence-request')])
    if (!recordSnapshot) {
      this.workflowRecords.set(goal.id, records)
      this.workflowSnapshots.add(goal.id)
    }
    const [verifications, exceptions, evidenceRequests] = records
    const evidenceRequestRecords = evidenceRequests?.records ?? []
    const unreadable = new Set([
      ...verifications.unreadable, ...exceptions.unreadable, ...(evidenceRequests?.unreadable ?? []),
    ]).size
    if (unreadable) {
      const summary = { status: String(current.status ?? 'active'), endpoint: String(current.endpoint ?? ''),
        outcome: 'blocked', blocked: true, signature: null, acs: [],
        readProblem: `验证台账有 ${unreadable} 条原件缺失、不可读或与固定摘要不符`,
        readProblemI18n: { code: 'ledger.unreadable', values: { count: unreadable } },
        records: { verifications: verifications.records.length, exceptions: exceptions.records.length, unreadable } }
      const unreadableConfig = (() => { try { return this.engine?.readConfig?.()?.config } catch { return undefined } })()
      const unreadableRepo = repoById(unreadableConfig ?? {}, goal.repo)
      const unreadableActive = methodComplianceActiveOf(unreadableRepo, probe, unreadableConfig)
      const unreadableMethod = unreadableActive
        ? resolveEffectiveMethod({ global: unreadableConfig?.method, repo: unreadableRepo?.method, specs: unreadableRepo?.specs }) : null
      summary.compliance = unreadableActive
        ? buildCompliance({ goal, contract, probe, method: unreadableMethod, nodes: current.nodes }) : null
      this.workflowCache.set(goal.id, summary)
      return summary
    }
    const target = typeof contract.target === 'string' ? contract.target : ''
    const effectiveContract = specDrift ? { ...contract, specDigest: liveSpecDigest } : contract
    // AC-005：规格变了但人还没确认修订，旧记录不能继续支持通过——按新摘要求值，全部变 stale 并显示待确认。
    const localRun = await readLocalUat(store, contract.specDigest)
    const evaluation = evaluateAcs({
      contract: effectiveContract,
      records: verifications.records, exceptions: exceptions.records, target,
      localRun: record => localRun && ({ ...localRun, acDigest: record.acDigest }),
      // AC-SDLC-010：求值前核对证据工件真的还在；读不到的引用不能支撑通过。
      evidenceAvailable: (ref, record) => this.evidenceAvailable(ref, record),
      evidenceInspect: (ref, record) => this.inspectEvidenceAvailable(ref, record),
    })
    const acceptanceDigest = acceptanceSnapshotOf(contract, [...verifications.records, ...exceptions.records]
      .map(record => ({ id: record.id, kind: record.kind, digest: recordDigest(record) })))
    const receipt = await readAppliedAcceptance(store, current, { snapshotDigest: acceptanceDigest,
      evidenceInspector: (ref, record) => this.inspectEvidenceAvailable(ref, record) })
    const findingReceipts = await readFindingResolutions(store, current.findings ?? [], contract)
    const evidenceRequestFor = acId => {
      const valid = evidenceRequestRecords.filter(record => record?.kind === 'evidence-request'
        && String(record.acId ?? '').toUpperCase() === String(acId).toUpperCase()
        && Number(record.contractRevision) === Number(contract.revision)
        && String(record.specDigest ?? '') === String(effectiveContract.specDigest ?? '')
        && String(record.target ?? '') === target)
        .sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? ''))
          || String(left.id ?? '').localeCompare(String(right.id ?? '')))
      const latest = valid.at(-1)
      return latest ? {
        id: String(latest.id),
        note: String(latest.note ?? ''),
        at: String(latest.at ?? ''),
        actor: { kind: String(latest.actor?.kind ?? ''), id: String(latest.actor?.id ?? '') },
        contractRevision: Number(latest.contractRevision),
        target: String(latest.target ?? ''),
      } : null
    }
    const roundContext = this.workflowRoundContext(goal)
    const roundAuthorizationId = current.budget?.roundAuthorization?.recordId
    if (roundAuthorizationId) {
      let record
      try { record = await store.getRecord(roundAuthorizationId) } catch {}
      if (!record || !current.recordRefs.some(ref => ref.id === roundAuthorizationId && ref.digest === recordDigest(record))) {
        const summary = { status: 'blocked', outcome: 'blocked', blocked: true, acs: [], signature: null,
          readProblem: '轮次授权审计原件缺失或不符：先恢复原件，不能继续派发',
          readProblemI18n: { code: 'workflow.round-ledger-unavailable' } }
        this.workflowCache.set(goal.id, summary)
        return summary
      }
    }
    // D-02：复核通过时把复核报告的场景与证据引用带进待确认 AC，供确认入口预填。
    const reviewOutput = (() => {
      const review = (current.nodes ?? []).find(node => node?.taskRole === 'review-code' && node?.status === 'succeeded')
      return review?.outputs?.review && typeof review.outputs.review === 'object' ? review.outputs.review : null
    })()
    const reviewEvidenceRefs = Array.isArray(reviewOutput?.evidenceRefs)
      ? reviewOutput.evidenceRefs.map(String).filter(Boolean).slice(0, 8) : []
    const reviewScenarios = Array.isArray(reviewOutput?.scenarios)
      ? reviewOutput.scenarios.map(String).filter(Boolean).slice(0, 20) : []
    const budget = store.budgetSummary()
    const rounds = roundLimitsOf({ ...roundContext, state: current })
    /** @type {any} */
    const summary = {
      executionSummary: executionSummary({ goal, state: current, tickets: roundContext.tickets, budget, rounds }),
      template: current.template ?? { id: goal.workflowRef.template, version: 1 },
      // P1-3: the ledger's lifecycle is the single authority on completion. `endpoint` keeps the reached terminal
      // distinct (pr-ready / merged / deployed / completed) instead of collapsing all of them into「完成」.
      status: String(current.status ?? 'active'),
      endpoint: current.status === 'completed' ? String(current.endpoint ?? 'completed') : '',
      contract: {
        ...(contract.recovery && !specDrift && !probe?.error && probe?.digest===contract.specDigest &&
          contract.recovery.target===target && contract.recovery.revision===contract.revision &&
          contract.recovery.specDigest===contract.specDigest && goal.acceptanceBase?.commit===target
          ? {reviewedSource:{target:contract.recovery.source.target, specDigest:contract.recovery.source.specDigest,
              acs:buildContract({acs:(probe.acs??[]).filter(ac=>goal.taskAcceptance?.missingAcs?.includes(ac.id))}).acs}}
          : {}),
        revision: Number(contract.revision),
        specDigest: String(contract.specDigest ?? ''),
        methodProfile: String(contract.methodProfile ?? METHOD_PROFILE),
        methodDigest: String(contract.methodDigest ?? ''),
        risk: String(contract.risk ?? 'L'),
        ...(goalLocal ? { goalLocal: true } : {}),
        target,
        environment: String(contract.environment ?? goal.env ?? ''),
        confirmedAt: contract.confirmedAt ?? null,
        confirmedBy: contract.confirmedBy ?? null,
        // AC-005：确认时冻结的规格 commit/path/工件；M02 的可审阅差异由顶层 specDiff 给出。
        specRef: contract.specRef ?? null,
        // AC-SDLC-011：驾驶舱要能看到确认时绑定的终点与授权快照，而不是等结束后再猜。
        endpoint: String(contract.endpoint ?? ''),
        authority: contract.authority ?? null,
        acIds: (contract.acs ?? []).map(entry => entry.id),
        // §5.3/AC-005：规格已变但尚未确认修订时如实标出来，不静默采用新表。
        specDrift,
      },
      outcome: evaluation.outcome,
      acceptanceDigest,
      signature: receipt.signature,
      ...(receipt.problem ? { signatureProblem: receipt.problem } : {}),
      ...(specDiff ? { specDiff } : {}),
      acs: evaluation.results.map(result => {
        const ac = (contract.acs ?? []).find(entry => String(entry.id).toUpperCase() === result.acId) ?? {}
        const run = result.reviewRunId ? this.engine?.operations?.get?.(result.reviewRunId) : undefined
        const ticket = run ? this.engine?.state?.tickets?.[run.ticketId] : undefined
        const reviewRun = ticket?.goalId === goal.id && target && run?.candidate?.commit === target
          ? { ticketId: run.ticketId, runId: run.id } : undefined
        return {
          id: result.acId,
          ...(result.inheritedFrom ? {inheritedFrom:result.inheritedFrom} : {}),
          ...(ac.uc ? { uc: ac.uc } : {}),
          title: String(ac.title ?? ''),
          evidence: String(ac.evidence ?? ''),
          digest: String(ac.digest ?? ''),
          ...(ac.kind || scenarioKindOf(result.acId) ? { kind: ac.kind ?? scenarioKindOf(result.acId) } : {}),
          state: result.state,
          validity: result.validity,
          reason: result.reason,
          ...(result.reasonI18n ? { reasonI18n: result.reasonI18n } : {}),
          ...(result.failureDigest ? { failureDigest: result.failureDigest, attempt: result.attempt } : {}),
          ...(reviewRun ? { reviewRun } : {}),
          ...(result.excepted === true ? { excepted: true, exception: result.exception } : {}),
          evidenceRefs: Array.isArray(result.evidenceRefs) ? result.evidenceRefs : [],
          ...(Array.isArray(result.evidenceProblems) && result.evidenceProblems.length ? { evidenceProblems: result.evidenceProblems } : {}),
          evidenceRequest: evidenceRequestFor(result.acId),
        }
      }),
      counts: {
        passed: evaluation.results.filter(result => result.state === 'passed').length,
        failed: evaluation.results.filter(result => result.state === 'failed' && result.excepted !== true).length,
        excepted: evaluation.results.filter(result => result.excepted === true).length,
        pending: evaluation.results.filter(result => result.state !== 'passed' && result.excepted !== true).length,
      },
      records: {
        verifications: verifications.records.length,
        exceptions: exceptions.records.length,
        unreadable,
      },
      // T04：节点台账与预算进投影——驾驶舱要看到每个节点做到哪、为什么等、还剩多少额度（AC-034/041）。
      templateDetail: { digest: current.template?.digest ?? '' },
      nodes: (current.nodes ?? []).map(node => {
        // AC-SDLC-041：派单结果由执行器写在工单的 `workflow.selection` 上；投影把它带给节点详情。节点自己的
        // `executorSelection`/`botId`（改派等）优先，工单记录兜底。
        const ticket = node.ticketId ? this.engine?.state?.tickets?.[node.ticketId] : undefined
        const selection = node.executorSelection ?? ticket?.workflow?.selection ?? null
        const verifyRole = ['validate-acs', 'verify-acs', 'full-verify', 'final-check'].includes(String(node.taskRole ?? ''))
        const waiting = ['waiting-human', 'waiting-external', 'failed', 'blocked'].includes(String(node.status ?? ''))
        /** @type {any} */
        const view = {
          id: node.id, kind: node.kind, lifecycleStage: node.lifecycleStage, taskRole: node.taskRole,
          status: node.status, iteration: node.iteration, attempt: node.attempt, ticketId: node.ticketId,
          retryEligibility: retryEligibilityOf(current, node, { ...roundContext, readProblem: store.readProblem ?? '' }),
          ...(ticket?.runId ? { runId: ticket.runId } : {}),
          deliverable: node.deliverable, independent: node.independent === true,
          ...(node.assignedInstanceId ? {instanceId:node.assignedInstanceId,roleId:node.roleId,
            backend:ticket?.workflow?.execution?.backend,profile:ticket?.workflow?.execution?.id} : {}),
          botId: node.botId ?? selection?.picked ?? null,
          selection, summary: node.summary ?? '',
          ...(node.summaryI18n ? { summaryI18n: node.summaryI18n } : {}),
          // D-05：历史 lastError（如上一轮 CI 失败）只属于当时的阻塞节点；待命/已完成/运行中节点不再把它当主状态位。
          lastError: waiting ? (node.lastError ?? null) : null, outputDigest: node.outputDigest ?? '',
          ...(node.dispatchGuard ? { dispatchGuard: node.dispatchGuard } : {}),
          ...(node.roleGuardRevision !== undefined ? { roleGuardRevision: node.roleGuardRevision } : {}),
          ...(Array.isArray(node.roleGuardLog) && node.roleGuardLog.length ? { roleGuardLog: node.roleGuardLog.slice(-20) } : {}),
          updatedAt: node.updatedAt ?? '',
        }
        // D-02：验证类节点停在人工等待时，把待收口的 AC 列表、台账计数与复核证据摘要挂进节点投影。
        if (verifyRole && ['waiting-human', 'waiting-external'].includes(String(node.status ?? ''))) {
          const results = Array.isArray(evaluation?.results) ? evaluation.results : []
          const pendingAcs = results.filter(result => result.state !== 'passed' && result.excepted !== true).map(result => {
            const ac = (contract?.acs ?? []).find(entry => String(entry.id).toUpperCase() === result.acId) ?? {}
            return {
              acId: result.acId, title: String(ac.title ?? ''), evidence: String(ac.evidence ?? ''),
              state: result.state, ...(result.validity ? { validity: result.validity } : {}),
              ...(result.reason ? { reason: result.reason } : {}),
              ...(result.reasonI18n ? { reasonI18n: result.reasonI18n } : {}),
              evidenceRefs: Array.isArray(result.evidenceRefs) ? result.evidenceRefs : [],
              ...(reviewEvidenceRefs.length ? { suggestedEvidenceRefs: reviewEvidenceRefs } : {}),
              ...(reviewOutput ? { suggestedObserved: `独立复核通过${reviewScenarios.length ? `（场景 ${reviewScenarios.join('、')}）` : ''}${reviewEvidenceRefs.length ? `；证据：${reviewEvidenceRefs.join('、')}` : ''}` } : {}),
            }
          })
          view.pendingAcs = pendingAcs
          view.acCounts = {
            total: results.length,
            passed: results.filter(result => result.state === 'passed').length,
            failed: results.filter(result => result.state === 'failed' && result.excepted !== true).length,
            excepted: results.filter(result => result.excepted === true).length,
            pending: pendingAcs.length,
          }
          view.ledgerOutcome = String(evaluation?.outcome ?? '')
        }
        const block = workflowNodeBlockOf(view)
        if (block) view.block = block
        return view
      }),
      budget, rounds,
      // 未知 worker 运行预留（退出未确认）需要人工核对：投影给出身份、原因与快照供面板就地列出。
      unknownRunSlots: (workflowBudgetOf(current).reservations ?? [])
        .filter(entry => entry && entry.kind !== 'program' && entry.state === 'unknown'
          && typeof entry.id === 'string' && entry.id.trim())
        .map(entry => {
          const node = (current.nodes ?? []).find(item => String(item?.id ?? '') === String(entry.nodeId ?? ''))
          const ticketId = String(entry.ticketId ?? node?.ticketId ?? '')
          const ticket = ticketId ? this.engine?.state?.tickets?.[ticketId] : undefined
          const runId = String(entry.runId ?? ticket?.runId ?? '')
          const reason = String(node?.lastError?.reason ?? '').trim()
            || '运行退出结果未知：保留预算占用，等待核对后再推进'
          const reasonI18n = node?.lastError?.reasonI18n?.code
            ? node.lastError.reasonI18n
            : { code: 'workflow.ticket-run-interrupted-waiting',
              values: { ticket: ticketId || '—', runId: runId || '—', status: 'interrupted' } }
          return {
            id: String(entry.id),
            nodeId: String(entry.nodeId ?? ''),
            nodeLabel: String(node?.taskRole || node?.lifecycleStage || entry.nodeId || ''),
            ticketId,
            runId,
            reason,
            reasonI18n,
            snapshot: runReconcileSnapshotOf(entry),
          }
        }),
      // UC-WRITE-SERIALIZATION：现场归属、等待队列与未知占用只读投影（不触发派单/晋升/修复）。
      sites: workflowSitesProjection(this.engine, goal),
      // T07/AC-025：收敛发现进投影——每条现象有稳定 id，未修复/已修/已验证分别计数。
      findings: {
        counts: findingsCounts(findingReceipts.findings),
        items: findingReceipts.findings.slice(-20).map(finding => ({
          id: finding.id, category: finding.category, state: finding.state, summary: String(finding.summary ?? '').slice(0, 300),
          acIds: Array.isArray(finding.acIds) ? finding.acIds : [], verifiedTarget: String(finding.verifiedTarget ?? ''),
          occurrences: Number(finding.occurrences ?? 1),
          target: String(finding.target ?? ''), digest: findingSnapshotOf(finding, contract),
          ...(finding.resolutionProblem ? { resolutionProblem: finding.resolutionProblem, recordedState: finding.recordedState } : {}),
        })),
      },
      // 供「确认候选版本」展示与预填：变更节点冻结的候选（节点 outputs 优先，停在 hold 的工单兜底）。
      candidate: frozenCandidateViewOf(current.nodes, this.engine),
      integration: await this.integrationViewOf(store, current, goal),
      // F8：损坏/未知 schema 的台账处于阻塞状态，面板要看得见，不能读成一个正常工作流。
      blocked: current.status === 'blocked',
      ignored: evaluation.ignored,
      updatedAt: String(current.updatedAt ?? ''),
      invalidations: Array.isArray(current.invalidations) ? current.invalidations.slice() : [],
      staleArchive: await this.staleArchive.list({ goalId: goal.id }),
    }
    const liveConfig = (() => { try { return this.engine?.readConfig?.()?.config } catch { return undefined } })()
    const methodRepo = repoById(liveConfig ?? {}, goal.repo)
    const methodActive = methodComplianceActiveOf(methodRepo, probe, liveConfig)
    const method = methodActive ? resolveEffectiveMethod({ global: liveConfig?.method, repo: methodRepo?.method, specs: methodRepo?.specs }) : null
    summary.compliance = methodActive
      ? buildCompliance({ goal, contract, probe, method, nodes: current.nodes, acRows: summary.acs }) : null
    if (!snapshotOnly && current.outcome !== evaluation.outcome) {
      await store.atomic(next => {
        next.outcome = evaluation.outcome
        next.updatedAt = store.now()
        return next
      })
    }
    this.workflowCache.set(goal.id, summary)
    return summary
  }

  /** Read and project one serialized snapshot without claiming ownership or persisting repairs/outcomes.
   * @param {any} goal @param {{requestId?: string}} [options] */
  async workflowValidationSnapshot(goal, { requestId } = {}) {
    if (requestId !== undefined && (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 160)) {
      throw goalError(400, '回执查询 requestId 须为 1 到 160 个字符', { code: 'goals.round-request-required' })
    }
    const store = this.workflowStore(goal)
    return store.queue(async () => {
      await store.load({ readOnly: true })
      const recordSnapshot = await Promise.all([
        store.listRecords('verification'), store.listRecords('exception'), store.listRecords('evidence-request'),
      ])
      const [verifications, exceptions, evidenceRequests] = recordSnapshot
      const workflow = await this.refreshWorkflow(goal, { snapshotOnly: true, recordSnapshot })
      if (workflow) {
        this.workflowSnapshots.add(goal.id)
        this.workflowRecords.set(goal.id, recordSnapshot)
      }
      let receipt, receiptStatus
      if (requestId) {
        receiptStatus = 'unknown'
        try {
          const registry = await decisionRequestStatus(this.stateDir, goal.id, requestId)
          const id = registry.action === 'goal.range' ? roundRecordId(requestId)
            : `nodereq-${createHash('sha256').update(requestId).digest('hex').slice(0, 32)}`
          const record = await store.getRecord(id)
          const ref = store.ensureLoaded().recordRefs.find(entry => entry.id === id)
          if (!workflow?.readProblem && !workflow?.rounds?.pending && record && ref?.digest === recordDigest(record)) {
            receipt = record.decision === 'round-adjustment' ? roundReceiptOf(record)
              : { id: record.id, requestId, actor: record.actor, at: record.at, nodeId: record.request?.nodeId }
            receiptStatus = 'committed'
          } else if (!record && !ref && !workflow?.readProblem && registry.status === 'absent') receiptStatus = 'absent'
          else if (registry.status === 'pending') receiptStatus = 'pending'
        } catch { /* keep unknown; never reconstruct an audit original on a read */ }
      }
      return { workflow, ...(requestId ? { requestId, receiptStatus, receipt: receipt ?? null } : {}), records: [...verifications.records, ...exceptions.records]
        .sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? ''))),
      unreadable: new Set([
        ...verifications.unreadable, ...exceptions.unreadable, ...(evidenceRequests?.unreadable ?? []),
      ]).size }
    })
  }

  /**
   * T04 人工改派 / 重试一个节点。改派只改节点自己的 `botId`（下次派单由 resolveNodeDispatch 读到，已跑的尝试保留）；
   * 重试把节点放回 pending 并把台账从 waiting 拉回 active——失败的通过仍是失败，直到新证据出现。
   * @param {any} goal
   * @param {{nodeId?:string, action?:string, botId?:string, expectedRevision?:number, expectedTarget?:string,
   *   requestId?:string, actor?:{kind?:string, id?:string}, goalId?:string, targetGoalId?:string, expectedRetrySnapshot?:string,
   *   messageId?:string, source?:string}} options
   */
  async workflowNodeAction(goal, options = {}) {
    const requestId = String(options?.requestId ?? '').trim()
    return guardDecision({
      stateDir: this.stateDir, goalId: goal?.id, action: 'workflow.node', requestKey: requestId,
      payload: options, archive: this.staleArchive, scope: 'goal', source: 'node-action',
      messageId: /** @type {any} */ (options).messageId, currentVersion: { target: options.expectedTarget, contractRevision: options.expectedRevision },
      trustedIdentityFields: TRUSTED_IDENTITY_FIELDS,
      apply: () => this._workflowNodeActionBody(goal, options),
      replay: existing => this._workflowNodeActionBody(goal, existing?.request ?? options),
      reconcile: existing => this._reconcileWorkflowDecision(goal, existing, options),
    })
  }

  /** @param {any} goal @param {any} [options] */
  async _workflowNodeActionBody(goal, options = {}) {
    const store = await this.workflowFor(goal)
    return store.exclusive(() => this._workflowNodeActionOwned(goal, options, store))
  }

  async _workflowNodeActionOwned(goal, options, store) {
    const { nodeId, action, botId, expectedRevision, expectedTarget, requestId, actor, expectedRetrySnapshot } = options
    const state = store.ensureLoaded()
    const contract = state.contract ?? {}
    const node = (state.nodes ?? []).find(entry => String(entry.id) === String(nodeId ?? ''))
    if (!node) throw goalError(404, `目标 ${goal.id} 没有节点 ${nodeId}`, { code: 'goals.node-unknown', values: { goal: goal.id, nodeId } })
    if (action !== 'retry' && action !== 'assign') {
      throw goalError(400, `未知节点动作：${action}（只能是 retry / assign）`, { code: 'goals.node-action-invalid', values: { action } })
    }
    const id = action === 'assign' && typeof botId === 'string' && botId.trim() ? botId.trim() : null
    if (action === 'assign' && id && !/^[a-z0-9-]{2,32}$/.test(id)) throw goalError(400, `Bot id 不合法：${id}`, { code: 'goals.assign-bot-id-invalid', values: { id } })
    const requestKey = typeof requestId === 'string' ? requestId.trim() : ''
    const requestRecordId = requestKey
      ? `nodereq-${createHash('sha256').update(requestKey).digest('hex').slice(0, 32)}` : ''
    const request = {
      nodeId: node.id,
      action: action === 'retry' ? 'node-retry' : 'node-assign',
      ...(action === 'retry' ? { retrySnapshot: expectedRetrySnapshot } : {}),
      ...(action === 'assign' ? { botId: id } : {}),
      contractRevision: Number(contract.revision ?? 0),
      target: String(contract.target ?? ''),
    }
    let existingRecord
    if (requestRecordId) {
      existingRecord = await store.getRecord(requestRecordId)
      if (existingRecord) {
        // 同 requestId 同内容：重放幂等，返回当前节点（即使契约修订/候选已前进）；同 id 不同内容：拒绝。
        if (canonicalJson(existingRecord.request ?? {}) !== canonicalJson(request)) {
          throw goalError(409, `requestId ${requestKey} 已经用在不同的节点动作上`, { code: 'goals.node-request-conflict', values: { requestId: requestKey } })
        }
        // 只有索引里也有这笔记录才证明领域状态与记录在同一事务落盘；孤儿原件留给下面的幂等应用补完索引。
        const indexed = (store.ensureLoaded().recordRefs ?? []).some(ref => ref?.id === requestRecordId)
        if (indexed) {
          return { node: store.ensureLoaded().nodes.find(entry => entry.id === node.id), replayed: true,
            workflow: await this.refreshWorkflow(goal, { snapshotOnly: true }) }
        }
      }
    }
    const liveGoal = this.get(goal.id)
    if (liveGoal.state === 'done' || liveGoal.stopped || ['queued', 'stopped'].includes(liveGoal.state)) {
      throw roundError('workflow.retry-goal-inactive', '目标已收口、停止或排队：不能重试或改派', false)
    }
    // F06/AC-022：所有授权相关写动作共享与 ac.confirm 相同的迟到答复保护。旧页面带着旧修订/旧 target 的点击
    // 不能改到当前节点；缺字段保持向后兼容，但一旦提供就必须匹配。
    if (Number(expectedRevision) !== Number(contract.revision)) {
      await this.staleReject(goal, { inputKind: 'node-action', requestId, payload: { nodeId, action, botId },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(expectedRevision), target: expectedTarget ?? contract.target },
        reasonCode: 'contract-revision-changed' })
      throw goalError(409, `契约修订已变（当前 r${contract.revision}）：请刷新后再操作`, { code: 'goals.contract-revision-changed-action', values: { revision: contract.revision } })
    }
    if (String(expectedTarget ?? '') !== String(contract.target ?? '')) {
      const currentTarget = String(contract.target ?? '')
      await this.staleReject(goal, { inputKind: 'node-action', requestId, payload: { nodeId, action, botId },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(expectedRevision ?? contract.revision), target: String(expectedTarget) },
        reasonCode: 'candidate-changed' })
      if (currentTarget) throw goalError(409, `被测版本已变（当前 ${currentTarget}）：请刷新后再操作`, { code: 'goals.workflow-target-changed-action', values: { target: currentTarget } })
      throw goalError(409, '被测版本已变（当前 未确认）：请刷新后再操作', { code: 'goals.workflow-target-unconfirmed-action' })
    }
    // Both actions can detach the previous ticket. An exit acknowledgement alone does not settle its slot.
    if (hasUnknownNodeRun(state, node.id)) {
      throw goalError(409, `请先核对节点 ${node.id} 的运行预留，再重试或改派`, { code: 'goals.node-run-slot-pending', values: { nodeId: node.id } })
    }
    const context = this.workflowRoundContext(liveGoal)
    if(action==='assign' && (context.workflow?.execution || this.engine?.state?.tickets?.[node.ticketId]?.workflow?.execution))
      throw goalError(409, '实例工作流不接受旧 Bot 改派，请核对岗位和执行配置', { code: 'goals.instance-assignment' })
    let eligibility
    if (action === 'retry') {
      eligibility = retryEligibilityOf(state, node, { ...context, readProblem: store.readProblem ?? '' })
      if (!eligibility.allowed) throw Object.assign(roundError(eligibility.reasonCode, eligibility.reason, true), { i18n: eligibility.reasonI18n })
      if (typeof expectedRetrySnapshot !== 'string' || expectedRetrySnapshot !== eligibility.snapshot) {
        throw roundError('workflow.retry-snapshot-changed', '节点、失败、轮次或运行事实已变：请重新核对后重试', true)
      }
    } else if (pendingReworkOf(state) || state.budget?.roundAdjustmentPending) {
      const blockedBy = roundLimitsOf({ goal: liveGoal, state, workflow: context.workflow, tickets: context.tickets })
      throw Object.assign(roundError('workflow.iteration-limit', '返工或轮次事务待核对：改派不能绕过轮次上限', true),
        { i18n: { code: 'workflow.iteration-limit', values: { limit: String(blockedBy.effective) } } })
    }
    const retryable = status => status === 'failed' || status === 'blocked' || status === 'waiting-human' || status === 'waiting-external'
    let assignPatch = null
    if (action === 'assign') {
      // F08/AC-042：运行中改派不能只换展示字段。先请求停止旧运行并登记改派意图；待旧工单离开在飞状态后，控制器
      // 才建立新尝试（保留旧运行/原因，重新核对输入、约束与预算）。未启动的节点仍只改 Bot。
      const oldTicketId = node.ticketId
      const oldTicket = oldTicketId ? this.engine?.state?.tickets?.[oldTicketId] : undefined
      const busyTicket = oldTicket && ['queued', 'preparing', 'running', 'working', 'awaiting-answer']
        .includes(String(oldTicket.status))
      const running = ['dispatching', 'running'].includes(node.status) || busyTicket
      if (running) {
        let stop
        if (oldTicketId && typeof this.engine?.requestStop === 'function') {
          try {
            stop = await this.engine.requestStop(oldTicketId, { by: String(actor?.id ?? 'local-operator'),
              note: `改派为 ${id ?? '默认 Bot'}` })
          } catch (error) {
            throw goalError(409, `请求停止旧运行 ${oldTicketId} 失败：${error?.message ?? error}`, { code: 'goals.workflow-stop-request-failed', values: { ticket: oldTicketId, detail: error?.message ?? error } })
          }
        }
        const after = oldTicketId ? this.engine?.state?.tickets?.[oldTicketId] : undefined
        const stillBusy = after && ['queued', 'preparing', 'running', 'working', 'awaiting-answer']
          .includes(String(after.status))
        const stopRequested = Boolean(oldTicketId) && typeof this.engine?.requestStop === 'function' && !stop?.missing
        if (stillBusy && !stopRequested) {
          throw goalError(409, `旧运行 ${oldTicketId} 仍在运行且无法请求停止：先停止它再改派`, { code: 'goals.old-run-busy', values: { ticket: oldTicketId } })
        }
        if (stillBusy && stopRequested) {
          assignPatch = { status: 'waiting-external',
            pendingAssign: { botId: id, fromTicketId: oldTicketId ?? null, requestedAt: store.now(),
              by: String(actor?.id ?? 'local-operator') },
            lastError: { class: 'environment', reason: `改派：已请求停止旧运行 ${oldTicketId}，停止确认后重开尝试` } }
        } else {
          // `attempt` 保存的是「最近一次尝试」；下一次派单由 nextActionOf 在此基础上加一，不能提前自增。
          assignPatch = { status: 'pending',
            ticketId: null, previousTicketId: oldTicketId ?? node.previousTicketId ?? null,
            botId: id, retry: false,
            lastError: { class: 'environment',
              reason: `改派：旧运行 ${oldTicketId ?? '（无）'} 已停止，按新 Bot 重开尝试` } }
        }
      } else {
        assignPatch = { botId: id }
      }
    }
    const applyMutation = nextState => {
      const current = (nextState.nodes ?? []).find(entry => entry.id === node.id)
      if (!current) throw goalError(404, `目标 ${goal.id} 没有节点 ${nodeId}`, { code: 'goals.node-unknown', values: { goal: goal.id, nodeId } })
      if (action === 'retry') {
        if (!retryable(current.status)) throw goalError(409, `节点 ${current.id} 当前 ${current.status}，不能重试`, { code: 'goals.node-retry-invalid', values: { node: current.id, status: current.status } })
        const checked = retryEligibilityOf(nextState, current, { ...this.workflowRoundContext(this.get(goal.id)), readProblem: store.readProblem ?? '' })
        if (!checked.allowed) throw Object.assign(roundError(checked.reasonCode, checked.reason, true), { i18n: checked.reasonI18n })
        if (checked.snapshot !== expectedRetrySnapshot) throw roundError('workflow.retry-snapshot-changed', '重试快照已变：请重新核对', true)
        if (checked.kind === 'rework') {
          const pending = pendingReworkOf(nextState, current)
          const candidate = roundCandidateOf(nextState, context.tickets)
          for (const entry of reworkPatch(nextState.nodes, current, 'code-defect', pending.reason)) {
            if (entry.id === nextState.nodes.find(node => node.taskRole === 'implement')?.id && candidate?.commit) entry.patch.baseCandidate = candidate.commit
            store.applyNodePatch(nextState, entry.id, entry.patch)
          }
          delete nextState.rework
          if (nextState.blockedReasonI18n?.code === 'workflow.iteration-limit') {
            delete nextState.blockedReason
            delete nextState.blockedReasonI18n
          }
        } else {
          store.applyNodePatch(nextState, node.id, { status: 'pending', retry: false, lastError: null, runReconcilePending: null })
        }
        if (nextState.status === 'waiting') nextState.status = 'active'
      } else {
        store.applyNodePatch(nextState, node.id, { ...assignPatch, executorSelection: null })
      }
    }
    if (!requestRecordId) {
      await store.atomic(nextState => { applyMutation(nextState) })
      return { node: store.ensureLoaded().nodes.find(entry => entry.id === node.id), workflow: await this.refreshWorkflow(goal, { snapshotOnly: true }) }
    }
    // 节点状态与不可变决定记录在同一串行事务落盘：崩溃只会留下“都未生效”或“都有索引”，不再出现已重试却永久 409。
    const decisionInput = existingRecord ?? { id: requestRecordId, kind: 'decision', decision: request.action,
      requestId: requestKey, goalId: goal.id, request, actor: actor ?? null, contractRevision: request.contractRevision, target: request.target,
      at: store.now() }
    const committed = await store.commitRecord(decisionInput, async nextState => { applyMutation(nextState) })
    return { node: store.ensureLoaded().nodes.find(entry => entry.id === node.id),
      receipt: { id: committed.record.id, requestId: requestKey, actor: committed.record.actor, at: committed.record.at },
      workflow: await this.refreshWorkflow(goal, { snapshotOnly: true }) }
  }

  /**
   * T07/AC-025：人工记录非代码故障的处理结论。环境故障等外部条件不会靠代码修复消失，人处理完要留一条带主体、
   * 版本与说明的记录，终检才可能收口；代码缺陷只能走修复与定向复验，不能在这里手工关闭。
   * @param {any} goal @param {{findingId?: string, note?: string, actor?: any, expectedTarget?: string,
   *   expectedRevision?: number, expectedFindingDigest?: string, requestId?: string, goalId?: string,
   *   targetGoalId?: string, messageId?: string, source?: string}} [options]
   */
  async resolveWorkflowFinding(goal, options = {}) {
    const requestId = String(options?.requestId ?? '').trim()
    return guardDecision({
      stateDir: this.stateDir, goalId: goal?.id, action: 'finding.resolve', requestKey: requestId,
      payload: options, archive: this.staleArchive, scope: 'goal', source: 'finding-resolve',
      messageId: /** @type {any} */ (options).messageId, currentVersion: { target: options.expectedTarget, contractRevision: options.expectedRevision },
      trustedIdentityFields: TRUSTED_IDENTITY_FIELDS,
      apply: () => this._resolveWorkflowFindingBody(goal, options),
      replay: existing => this._resolveWorkflowFindingBody(goal, existing?.request ?? options),
      reconcile: existing => this._reconcileWorkflowDecision(goal, existing, options),
    })
  }

  /** @param {any} goal @param {any} [options] */
  async _resolveWorkflowFindingBody(goal, options = {}) {
    const { findingId, note, actor, expectedTarget, expectedRevision, expectedFindingDigest, requestId } = options
    const store = await this.workflowFor(goal)
    const state = store.ensureLoaded()
    const finding = (state.findings ?? []).find(entry => String(entry.id) === String(findingId ?? ''))
    if (!finding) throw goalError(404, `目标 ${goal.id} 没有 finding ${findingId}`, { code: 'goals.finding-unknown', values: { goal: goal.id, findingId } })
    if (finding.category === 'code-defect') {
      throw goalError(409, '代码缺陷必须走修复与定向复验，不能人工关闭', { code: 'goals.finding-code-defect-manual' })
    }
    if (!['environment', 'business-ambiguity'].includes(finding.category)) throw goalError(409, '未知类别的发现不能人工关闭', { code: 'goals.finding-category-manual' })
    const contract = state.contract
    if (!contract?.confirmedAt || !String(contract.target ?? '').trim()) {
      throw goalError(409, '还没有确认被测版本：先确认候选版本，再处理 finding', { code: 'goals.workflow-target-unconfirmed-finding' })
    }
    const target = String(contract.target)
    if (Number(expectedRevision) !== Number(contract.revision)) {
      await this.staleReject(goal, { inputKind: 'finding-resolve', requestId,
        payload: { findingId, note, expectedFindingDigest },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(expectedRevision), target: expectedTarget ?? contract.target },
        reasonCode: 'contract-revision-changed' })
      throw goalError(409, '契约修订已变：请刷新后重新处理发现', { code: 'goals.finding-contract-revision-changed' })
    }
    if (expectedTarget === undefined || expectedTarget === null || String(expectedTarget) !== target) {
      await this.staleReject(goal, { inputKind: 'finding-resolve', requestId,
        payload: { findingId, note, expectedFindingDigest },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(expectedRevision ?? contract.revision), target: String(expectedTarget) },
        reasonCode: 'candidate-changed' })
      throw goalError(409, `被测版本已变（当前 ${target}）：请刷新后再处理`, { code: 'goals.workflow-target-changed-finding', values: { target } })
    }
    const text = String(note ?? '').trim().slice(0, 1000)
    if (!text) throw goalError(400, '处理 finding 要写明结论或依据', { code: 'goals.finding-resolution-required' })
    const frame = String(expectedFindingDigest ?? '').trim()
    if (!frame) throw goalError(409, '缺少发现观察快照：请刷新后重新审阅', { code: 'goals.finding-snapshot-missing' })
    if (frame !== findingSnapshotOf(finding, contract)) throw goalError(409, '发现观察或契约已变：请刷新后重新审阅', { code: 'goals.finding-snapshot-changed' })
    if (String(finding.target ?? '') !== target) throw goalError(409, '发现来自其它被测版本：先在当前候选重新观察', { code: 'goals.finding-target-mismatch' })
    const requestKey = typeof requestId === 'string' ? requestId.trim() : ''
    const decisionId = requestKey ? `findingreq-${createHash('sha256').update(requestKey).digest('hex').slice(0, 32)}` : recordId('dec')
    const request = { findingId: finding.id, note: text, actor: actor ?? null, expectedFindingDigest: frame,
      expectedTarget: target, expectedRevision: Number(contract.revision) }
    const checkOriginal = record => {
      if (canonicalJson(record.request) !== canonicalJson(request)) throw goalError(409, '请求标识已用于不同处理内容', { code: 'goals.finding-request-conflict' })
      const ref = store.ensureLoaded().recordRefs.find(entry => entry.id === decisionId)
      if (record.kind !== 'decision' || record.decision !== 'resolve-finding' || !ref || ref.digest !== recordDigest(record)) {
        throw goalError(409, '发现处理决定原件或索引待核对', { code: 'goals.finding-decision-corrupt' })
      }
    }
    let record = await store.getRecord(decisionId)
    if (record) checkOriginal(record)
    if (finding.state !== 'open') {
      const problem = await findingResolutionProblem(store, finding, contract)
      if (!problem && record && finding.state === 'verified' && finding.resolutionDecisionRef === decisionId && finding.resolutionDigest === frame) {
        return { finding, replayed: true, workflow: await this.refreshWorkflow(goal) }
      }
      if (!problem || finding.verifiedBy !== 'human') throw goalError(409, `finding ${finding.id} 当前 ${finding.state}，不能重复处理`, { code: 'goals.finding-already-resolved', values: { finding: finding.id, state: finding.state } })
      if (requestKey && finding.resolutionRequestId === requestKey) throw goalError(409, '原处理决定原件待核对：恢复原件或用新请求重新审阅', { code: 'goals.finding-original-corrupt' })
    }
    if (!record) {
      try { record = (await store.appendRecord({
        id: decisionId, kind: 'decision', decision: 'resolve-finding', findingId: finding.id,
        category: finding.category, contractRevision: Number(contract.revision ?? 1), target,
        note: text, actor: actor ?? null, at: store.now(), findingDigest: frame, request,
      })).record }
      catch (error) {
        const concurrent = requestKey ? await store.getRecord(decisionId) : undefined
        if (!concurrent) throw error
        checkOriginal(concurrent)
        record = concurrent
      }
    }
    let replayed = false
    await store.atomic(async next => {
      const current = (next.findings ?? []).find(entry => entry.id === finding.id)
      if (!current || findingSnapshotOf(current, next.contract) !== frame) throw goalError(409, '发现观察或契约已变：处理决定未生效', { code: 'goals.finding-decision-stale' })
      const problem = await findingResolutionProblem(store, current, next.contract)
      if (current.state === 'verified' && current.resolutionDecisionRef === decisionId && current.resolutionDigest === frame) {
        if (problem) throw goalError(409, `原处理决定原件待核对：${problem}`, { code: 'goals.finding-original-problem', values: { detail: problem } })
        replayed = true
        return next
      }
      if (current.state !== 'open' && (!problem || current.verifiedBy !== 'human')) throw goalError(409, '发现已由其它决定处理：请刷新后核对', { code: 'goals.finding-resolved-by-other' })
      Object.assign(current, { state: 'verified', verifiedTarget: target, verifiedBy: 'human',
        resolution: text, resolvedBy: actor ?? null, resolvedAt: record.at,
        resolutionRequestId: requestKey || null, resolutionDecisionRef: decisionId, resolutionDigest: frame })
      const waiting = (next.nodes ?? []).filter(node => ['waiting-human', 'waiting-external'].includes(node.status)
        && String(node.lastError?.reason ?? '').includes(finding.id))
      for (const node of waiting) Object.assign(node, { status: 'pending', retry: false, lastError: null })
      if (next.status === 'waiting' && waiting.length) next.status = 'active'
      return next
    })
    await this.refreshWorkflow(goal)
    return { finding: (store.ensureLoaded().findings ?? []).find(entry => entry.id === finding.id),
      replayed, workflow: this.workflowView(goal) }
  }

  /**
   * P0/AC-054：操作者核对一条未知的程序活动槽位。程序节点（交付/PR 终点/等部署/全检）执行外部动作前占并发槽位，
   * 进程中断后槽位保留为 unknown 并阻止自动重放；本入口记录不可变决定（原因、操作者、槽位快照），按核对结论把
   * 槽位结算为 consumed（确认外部动作已发生）或 released（确认未发生、可安全重放），并把停在 program-reconcile 的
   * 节点放回 pending。同一 requestId 幂等；同 requestId 不同内容或重复核对拒绝。
   * @param {any} goal
   * @param {{slotId?: string, outcome?: string, reason?: string, requestId?: string, actor?: any,
   *   expectedRevision?: number, expectedTarget?: string, goalId?: string, targetGoalId?: string}} [options]
   */
  async reconcileWorkflowProgramSlot(goal, options = {}) {
    const requestId = String(options?.requestId ?? '').trim()
    return guardDecision({
      stateDir: this.stateDir, goalId: goal?.id, action: 'program.reconcile', requestKey: requestId,
      payload: options, archive: this.staleArchive, scope: 'goal', source: 'program-slot',
      messageId: /** @type {any} */ (options).messageId,
      currentVersion: { target: options.expectedTarget, contractRevision: options.expectedRevision },
      conflictCode: 'goals.program-slot-request-conflict',
      trustedIdentityFields: TRUSTED_IDENTITY_FIELDS,
      apply: () => this._reconcileWorkflowProgramSlotBody(goal, options),
      replay: existing => this._reconcileWorkflowProgramSlotBody(goal, existing?.request ?? options),
      reconcile: existing => this._reconcileWorkflowDecision(goal, existing, options),
      replayCommitted: true,
    })
  }

  /** @param {any} goal @param {any} [options] */
  async _reconcileWorkflowProgramSlotBody(goal, { slotId, outcome, reason, requestId, actor, expectedRevision, expectedTarget } = {}) {
    if (!goal?.workflowRef) throw goalError(409, '这个目标不是工作流目标', { code: 'goals.goal-not-workflow' })
    const id = typeof slotId === 'string' ? slotId.trim() : ''
    if (!id) throw goalError(400, 'slotId 不能为空', { code: 'goals.program-slot-id-required' })
    if (id.length > 200) throw goalError(400, 'slotId 过长（最多 200 个字符）', { code: 'goals.program-slot-id-too-long' })
    if (outcome !== 'consumed' && outcome !== 'released') {
      throw goalError(400, '核对结论只能是 consumed（确认已发生）或 released（确认未发生）', { code: 'goals.program-slot-outcome-invalid' })
    }
    const text = typeof reason === 'string' ? reason.trim() : ''
    if (!text) throw goalError(400, '核对要写明依据', { code: 'goals.program-slot-reason-required' })
    if (text.length > 500) throw goalError(400, '核对依据过长（最多 500 个字符）', { code: 'goals.program-slot-reason-too-long' })
    if (requestId !== undefined && requestId !== null
      && (typeof requestId !== 'string' || !requestId.trim() || requestId.trim().length > 160)) {
      throw goalError(400, 'requestId 须为 1 到 160 个字符', { code: 'goals.program-slot-request-id-invalid' })
    }
    const requestKey = typeof requestId === 'string' ? requestId.trim() : ''
    const actorValue = actor && typeof actor === 'object' && !Array.isArray(actor) ? { ...actor }
      : typeof actor === 'string' && actor.trim() ? { kind: 'operator', id: actor.trim() }
        : { kind: 'local-operator', id: 'local-operator' }
    const store = await this.workflowFor(goal)
    const state = store.ensureLoaded()
    const reservation = (workflowBudgetOf(state).reservations ?? []).find(entry => entry.id === id)
    if (!reservation || reservation.kind !== 'program') {
      throw goalError(404, `目标 ${goal.id} 没有程序活动槽位 ${id}`, { code: 'goals.program-slot-unknown', values: { goal: goal.id, id } })
    }
    const decisionId = requestKey
      ? `progreconcile-${createHash('sha256').update(requestKey).digest('hex').slice(0, 32)}`
      : recordId('dec')
    const request = { slotId: id, outcome, reason: text, actor: actorValue }
    const sameRequest = record => record?.kind === 'decision' && record?.decision === 'program-slot-reconcile'
      && canonicalJson(record.request ?? {}) === canonicalJson(request)
    const ensureIndexed = async record => {
      if (!sameRequest(record)) throw goalError(409, '核对决定原件与请求不符：待核对', { code: 'goals.program-slot-decision-mismatch' })
      const ref = store.ensureLoaded().recordRefs.find(entry => entry.id === decisionId)
      if (ref && ref.digest === recordDigest(record)) return record
      try { return (await store.appendRecord(record)).record }
      catch { throw goalError(409, '核对决定原件或索引待核对：恢复原件后重新核对', { code: 'goals.program-slot-decision-corrupt' }) }
    }
    let existing
    if (requestKey) {
      try { existing = await store.getRecord(decisionId) }
      catch { throw goalError(409, '核对决定原件无法解析：恢复原件后重新核对', { code: 'goals.program-slot-decision-unparseable' }) }
      if (existing && !sameRequest(existing)) throw goalError(409, `requestId ${requestKey} 已用于不同核对内容`, { code: 'goals.program-slot-request-conflict', values: { requestId: requestKey } })
    }
    if (existing && reservation.programReconciliation?.decisionRef === decisionId) {
      const record = await ensureIndexed(existing)
      await this.refreshWorkflow(goal)
      const receipt = { recordId: decisionId, slotId: id, outcome: record.outcome ?? outcome, actor: record.actor ?? actorValue,
        at: record.at ?? '', reason: record.reason ?? text, replayed: true }
      return { record, receipt, reservation, budget: store.budgetSummary(), workflow: this.workflowView(goal) }
    }
    const programContract = state.contract ?? {}
    if (Number(expectedRevision) !== Number(programContract.revision)) {
      await this.staleReject(goal, { inputKind: 'program-slot', requestId, payload: { slotId: id, outcome, reason: text },
        currentVersion: { contractRevision: programContract.revision, target: programContract.target },
        expected: { contractRevision: Number(expectedRevision), target: expectedTarget ?? programContract.target },
        reasonCode: 'contract-revision-changed' })
      throw goalError(409, `契约修订已变（当前 r${programContract.revision}）：请刷新后再核对`, { code: 'goals.program-slot-revision-changed', values: { revision: programContract.revision } })
    }
    if (String(expectedTarget ?? '') !== String(programContract.target ?? '')) {
      const currentTarget = String(programContract.target ?? '')
      await this.staleReject(goal, { inputKind: 'program-slot', requestId, payload: { slotId: id, outcome, reason: text },
        currentVersion: { contractRevision: programContract.revision, target: programContract.target },
        expected: { contractRevision: Number(expectedRevision), target: String(expectedTarget ?? '') },
        reasonCode: 'candidate-changed' })
      if (currentTarget) throw goalError(409, `被测版本已变（当前 ${currentTarget}）：请刷新后再核对`, { code: 'goals.program-slot-target-changed', values: { target: currentTarget } })
      throw goalError(409, '被测版本已变（当前 未确认）：请刷新后再核对', { code: 'goals.program-slot-target-unconfirmed' })
    }
    if (goal.state === 'done' || goal.stopped || goal.state === 'queued') {
      throw goalError(409, '目标已收口、停止或仍在排队：不能核对程序槽位', { code: 'goals.program-slot-goal-state' })
    }
    if (store.blocked || state.status === 'blocked') {
      throw goalError(409, '工作流台账已阻塞：先人工恢复台账，再核对程序槽位', { code: 'goals.program-slot-ledger-blocked' })
    }
    if (state.status === 'completed' || state.status === 'stopped') {
      throw goalError(409, `工作流台账当前 ${state.status}，不能核对程序槽位`, { code: 'goals.program-slot-ledger-state', values: { status: state.status } })
    }
    if (reservation.programReconciliation) {
      if (reservation.programReconciliation.decisionRef === decisionId) {
        throw goalError(409, `程序槽位 ${id} 的核对决定原件缺失，待核对`, { code: 'goals.program-slot-decision-missing', values: { id } })
      }
      throw goalError(409, `程序槽位 ${id} 已被操作者核对，不能重复核对`, { code: 'goals.program-slot-already-reconciled', values: { id } })
    }
    if (reservation.state === 'reserved') {
      throw goalError(409, `程序槽位 ${id} 仍在运行（reserved），不能人工核对，等原活动结算`, { code: 'goals.program-slot-reserved', values: { id } })
    }
    if (reservation.state !== 'unknown') {
      throw goalError(409, `程序槽位 ${id} 当前状态 ${reservation.state}，无需人工核对`, { code: 'goals.program-slot-not-unknown', values: { id, state: reservation.state } })
    }
    const snapshot = usageSnapshotOf(reservation)
    const expected = existing?.slotSnapshot ?? snapshot
    if (existing && canonicalJson(snapshot) !== canonicalJson(expected)) {
      throw goalError(409, `程序槽位 ${id} 自原核对决定后已变化：请刷新后重新核对`, { code: 'goals.program-slot-changed-since-decision', values: { id } })
    }
    const contract = state.contract ?? {}
    let record = existing
    if (!record) {
      try {
        record = (await store.appendRecord({
          id: decisionId, kind: 'decision', decision: 'program-slot-reconcile',
          slotId: id, outcome, nodeId: String(reservation.nodeId ?? ''), actor: actorValue, at: store.now(), reason: text,
          contractRevision: Number(contract.revision ?? 1), target: String(contract.target ?? ''),
          request, slotSnapshot: snapshot,
        })).record
      } catch (error) {
        if (!requestKey) throw error
        let concurrent
        try { concurrent = await store.getRecord(decisionId) } catch { throw error }
        if (!concurrent) throw error
        if (!sameRequest(concurrent) || canonicalJson(concurrent.slotSnapshot ?? null) !== canonicalJson(snapshot)) {
          throw goalError(409, `requestId ${requestKey} 已用于不同核对内容`, { code: 'goals.program-slot-request-conflict', values: { requestId: requestKey } })
        }
        record = await ensureIndexed(concurrent)
      }
    } else {
      record = await ensureIndexed(record)
    }
    const decided = record.outcome === 'released' ? 'released' : 'consumed'
    let outcomeResult
    try {
      outcomeResult = await store.reconcileProgramSlot({ id, outcome: decided, decisionRef: decisionId,
        actor: record.actor ?? actorValue, reason: record.reason ?? text, at: record.at, expected: record.slotSnapshot ?? snapshot })
    } catch (error) {
      const status = Number(error?.status)
      if (Number.isInteger(status) && status >= 400 && status < 500) {
        const message = String(error?.message ?? error)
        const twin = error?.i18n?.code ? error.i18n : { code: 'goals.workflow-ledger-rejected', values: { detail: message } }
        throw goalError(status, message, twin)
      }
      throw error
    }
    if (!outcomeResult.ok) {
      /** @type {Record<string, [number, string, {code: string, values?: Record<string, any>}]>} */
      const errors = {
        'unknown-reservation': [404, `目标 ${goal.id} 没有程序活动槽位 ${id}`, { code: 'goals.program-slot-unknown', values: { goal: goal.id, id } }],
        'already-reconciled': [409, `程序槽位 ${id} 已被操作者核对，不能重复核对`, { code: 'goals.program-slot-already-reconciled', values: { id } }],
        reserved: [409, `程序槽位 ${id} 仍在运行（reserved），不能人工核对，等原活动结算`, { code: 'goals.program-slot-reserved', values: { id } }],
        'not-unknown': [409, `程序槽位 ${id} 当前状态 ${reservation.state}，无需人工核对`, { code: 'goals.program-slot-not-unknown', values: { id, state: reservation.state } }],
        changed: [409, `程序槽位 ${id} 在读取后发生变化：请刷新后重新核对`, { code: 'goals.program-slot-changed', values: { id } }],
      }
      const [status, message, i18n] = errors[String(outcomeResult.reason)]
        ?? [409, `程序槽位 ${id} 不能核对：${outcomeResult.reason}`,
          { code: 'goals.program-slot-rejected', values: { id, detail: String(outcomeResult.reason) } }]
      throw goalError(status, message, i18n)
    }
    const replayed = outcomeResult.created === false
    await this.refreshWorkflow(goal)
    const latest = (workflowBudgetOf(store.ensureLoaded()).reservations ?? []).find(entry => entry.id === id)
    const receipt = { recordId: record.id, slotId: id, outcome: decided, nodeId: String(reservation.nodeId ?? ''),
      actor: record.actor ?? actorValue, at: record.at ?? outcomeResult.reservation?.programReconciliation?.at ?? '',
      reason: record.reason ?? text, replayed }
    return { record, receipt, reservation: latest ?? outcomeResult.reservation, budget: store.budgetSummary(),
      workflow: this.workflowView(goal) }
  }

  /**
   * UC-WRITE-SERIALIZATION: reconcile an unknown site occupancy. The site ledger itself enforces expectedRevision,
   * expectedSnapshot, required reason, requestId idempotency and immutable decisions; this method projects the result.
   */
  async reconcileWorkflowSite(goal, options = {}) {
    if (!goal?.workflowRef) throw goalError(409, '这个目标不是工作流目标', { code: 'goals.goal-not-workflow' })
    const sites = this.engine?.sites
    if (!sites || typeof sites.reconcile !== 'function') {
      throw goalError(409, '现场归属台账不可用，暂时不能核对', { code: 'goals.sites-unavailable' })
    }
    const store = await this.workflowFor(goal)
    const state = store.ensureLoaded()
    const contract = state.contract ?? {}
    if (String(options.expectedTarget ?? '') !== String(contract.target ?? '')) {
      const currentTarget = String(contract.target ?? '')
      throw goalError(409, currentTarget ? `被测版本已变（当前 ${currentTarget}）：请刷新后再核对` : '被测版本已变（当前 未确认）：请刷新后再核对', { code: 'goals.site-reconcile-target-changed', values: { target: currentTarget || '未确认' } })
    }
    let reconciled
    try {
      reconciled = await sites.reconcile({ claimId: options.claimId, outcome: options.outcome, reason: options.reason,
        actor: options.actor, requestId: options.requestId, expectedRevision: options.expectedRevision,
        expectedSnapshot: options.expectedSnapshot,
        accept: typeof this.engine?.siteQueueAccept === 'function' ? claim => this.engine.siteQueueAccept(claim) : undefined })
    } catch (error) {
      if (error && typeof error.code === 'string' && error.code.startsWith('site.')) {
        throw goalError(Number(error.status) || 409, `现场核对未通过：${error.message}`, { code: 'goals.site-reconcile-failed', values: { detail: error.message } })
      }
      throw error
    }
    await this.refreshWorkflow(goal)
    const decision = reconciled.decision ?? {}
    const claim = reconciled.claim ?? {}
    const at = decision.at ?? claim.reconciledAt ?? claim.releasedAt ?? new Date().toISOString()
    const receipt = {
      recordId: String(reconciled.decisionRef ?? decision.id ?? ''),
      claimId: String(claim.claimId ?? options.claimId ?? ''),
      outcome: String(claim.state ?? options.outcome ?? ''),
      at, replayed: reconciled.replayed === true,
    }
    const replayed = reconciled.replayed === true
    return {
      receipt,
      claim: reconciled.claim,
      promoted: replayed ? null : (reconciled.promoted ?? null),
      replayed,
      record: decision && Object.keys(decision).length ? { ...decision, result: undefined } : undefined,
      decision: decision && Object.keys(decision).length ? { ...decision, result: undefined } : undefined,
    }
  }

  /**
   * UC-RUN-RECONCILE：操作者核对一条未知的 worker 运行预留（运行退出未确认）。只允许核对 unknown 的 worker 预留为
   * consumed（确认已发生/已退出，保持并结算既有用量，缺失仍记未知）或 released（确认未发生，归还名额与占用）；
   * 写不可变决定记录 `run-slot-reconcile` 与索引，同一 requestId 幂等，异内容或另一决定拒绝，修订/目标/快照过期拒绝。
   * 核对本身不判成功、不推进后继；节点回到 pending 由下一拍按事实重判。
   * @param {any} goal
   * @param {{slotId?: string, outcome?: string, reason?: string, requestId?: string, actor?: any,
   *   expectedRevision?: number, expectedTarget?: string, expectedSnapshot?: any, snapshot?: any}} [options]
   */
  async reconcileWorkflowRunSlot(goal, options = {}) {
    const requestId = String(options?.requestId ?? '').trim()
    return guardDecision({
      stateDir: this.stateDir, goalId: goal?.id, action: 'run.reconcile', requestKey: requestId,
      payload: options, archive: this.staleArchive, scope: 'goal', source: 'run-slot',
      messageId: /** @type {any} */ (options).messageId,
      currentVersion: { target: options.expectedTarget, contractRevision: options.expectedRevision },
      conflictCode: 'goals.run-slot-request-conflict',
      trustedIdentityFields: TRUSTED_IDENTITY_FIELDS,
      apply: () => this._reconcileWorkflowRunSlotBody(goal, options),
      replay: existing => this._reconcileWorkflowRunSlotBody(goal, existing?.request ?? options),
      reconcile: existing => this._reconcileWorkflowDecision(goal, existing, options),
      replayCommitted: true,
    })
  }

  /** @param {any} goal @param {any} [options] */
  async _reconcileWorkflowRunSlotBody(goal, { slotId, outcome, reason, requestId, actor, expectedRevision,
    expectedTarget, expectedSnapshot, snapshot } = {}) {
    if (!goal?.workflowRef) throw goalError(409, '这个目标不是工作流目标', { code: 'goals.goal-not-workflow' })
    const id = typeof slotId === 'string' ? slotId.trim() : ''
    if (!id) throw goalError(400, 'slotId 不能为空', { code: 'goals.run-slot-id-required' })
    if (id.length > 200) throw goalError(400, 'slotId 过长（最多 200 个字符）', { code: 'goals.run-slot-id-too-long' })
    if (outcome !== 'consumed' && outcome !== 'released') {
      throw goalError(400, '核对结论只能是 consumed（确认已发生）或 released（确认未发生）', { code: 'goals.run-slot-outcome-invalid' })
    }
    const text = typeof reason === 'string' ? reason.trim() : ''
    if (!text) throw goalError(400, '核对要写明依据', { code: 'goals.run-slot-reason-required' })
    if (text.length > 500) throw goalError(400, '核对依据过长（最多 500 个字符）', { code: 'goals.run-slot-reason-too-long' })
    if (requestId !== undefined && requestId !== null
      && (typeof requestId !== 'string' || !requestId.trim() || requestId.trim().length > 160)) {
      throw goalError(400, 'requestId 须为 1 到 160 个字符', { code: 'goals.run-slot-request-id-invalid' })
    }
    const requestKey = typeof requestId === 'string' ? requestId.trim() : ''
    const actorValue = actor && typeof actor === 'object' && !Array.isArray(actor) ? { ...actor }
      : typeof actor === 'string' && actor.trim() ? { kind: 'operator', id: actor.trim() }
        : { kind: 'local-operator', id: 'local-operator' }
    const store = await this.workflowFor(goal)
    const state = store.ensureLoaded()
    const decisionId = requestKey
      ? `runreconcile-${createHash('sha256').update(requestKey).digest('hex').slice(0, 32)}`
      : recordId('dec')
    const request = { slotId: id, outcome, reason: text, actor: actorValue }
    const sameRequest = record => record?.kind === 'decision' && record?.decision === 'run-slot-reconcile'
      && canonicalJson(record.request ?? {}) === canonicalJson(request)
    const ensureIndexed = async record => {
      if (!sameRequest(record)) throw goalError(409, '核对决定原件与请求不符：待核对', { code: 'goals.run-slot-decision-mismatch' })
      const ref = store.ensureLoaded().recordRefs.find(entry => entry.id === decisionId)
      if (ref && ref.digest === recordDigest(record)) return record
      try { return (await store.appendRecord(record)).record }
      catch { throw goalError(409, '核对决定原件或索引待核对：恢复原件后重新核对', { code: 'goals.run-slot-decision-corrupt' }) }
    }
    // Read the immutable decision by requestId before any slot ownership/state/snapshot guard: after a released
    // decision the slot may have been re-armed or its node/ticket/run reassigned, and the same requestId must still
    // replay the existing decision instead of being refused as a fresh reconciliation.
    let existing
    if (requestKey) {
      try { existing = await store.getRecord(decisionId) }
      catch { throw goalError(409, '核对决定原件无法解析：恢复原件后重新核对', { code: 'goals.run-slot-decision-unparseable' }) }
      if (existing && !sameRequest(existing)) {
        throw goalError(409, `requestId ${requestKey} 已用于不同核对内容`, { code: 'goals.run-slot-request-conflict', values: { requestId: requestKey } })
      }
    }
    const reservation = (workflowBudgetOf(state).reservations ?? []).find(entry => entry.id === id)
    const replayDecision = async record => {
      const slotSnapshot = record.slotSnapshot ?? {}
      await this.refreshWorkflow(goal)
      const receipt = { recordId: record.id ?? decisionId, slotId: id, outcome: record.outcome ?? outcome,
        nodeId: String(record.nodeId ?? slotSnapshot.nodeId ?? reservation?.nodeId ?? ''),
        ticketId: String(record.ticketId ?? slotSnapshot.ticketId ?? reservation?.ticketId ?? ''),
        runId: String(record.runId ?? slotSnapshot.runId ?? reservation?.runId ?? ''),
        actor: record.actor ?? actorValue, at: record.at ?? slotSnapshot.settledAt ?? '',
        reason: record.reason ?? text, replayed: true }
      return { record, receipt, reservation, budget: store.budgetSummary(), workflow: this.workflowView(goal) }
    }
    if (existing) {
      const record = await ensureIndexed(existing)
      const reconciledBy = reservation?.runReconciliation?.decisionRef
      if (reconciledBy === decisionId) return replayDecision(record)
      if (reconciledBy) {
        throw goalError(409, `运行槽位 ${id} 已被操作者核对，不能重复核对`, { code: 'goals.run-slot-already-reconciled', values: { id } })
      }
      const worker = !reservation || reservation.kind !== 'program'
      // A crash between writing the decision original and settling the ledger leaves the slot unknown and unchanged,
      // so it does not match movedPastDecision and falls through to the guards and settlement below (not a replay).
      const slotSnapshot = record.slotSnapshot ?? {}
      const movedPastDecision = Boolean(reservation) && worker && (
        reservation.state === 'reserved'
        || String(reservation.nodeId ?? '') !== String(slotSnapshot.nodeId ?? '')
        || String(reservation.ticketId ?? '') !== String(slotSnapshot.ticketId ?? '')
        || String(reservation.runId ?? '') !== String(slotSnapshot.runId ?? ''))
      if (!reservation || movedPastDecision) return replayDecision(record)
    }
    if (!reservation) {
      throw goalError(404, `目标 ${goal.id} 没有运行预留 ${id}`, { code: 'goals.run-slot-unknown', values: { goal: goal.id, id } })
    }
    if (reservation.kind === 'program') {
      throw goalError(409, `槽位 ${id} 是程序活动槽位，不能按 worker 运行预留核对`, { code: 'goals.run-slot-not-worker', values: { id } })
    }
    // Ownership guards for a new decision (or crash recovery): the slot must bind a real node/ticket/run of this
    // goal, and the engine's ticket/run must agree with that binding. A mismatched or foreign slot is refused without
    // writing state.
    const ownershipMismatch = detail => goalError(409, `运行槽位 ${id} 归属或绑定不一致：${detail}`,
      { code: 'goals.run-slot-owner-mismatch', values: { id, detail: String(detail) } })
    const nodeId = String(reservation.nodeId ?? '').trim()
    const ticketId = String(reservation.ticketId ?? '').trim()
    const runId = String(reservation.runId ?? '').trim()
    if (!nodeId) throw ownershipMismatch('预留没有绑定节点')
    if (!ticketId) throw ownershipMismatch('预留没有绑定工单')
    if (!runId) throw ownershipMismatch('预留没有绑定 Run')
    const node = (state.nodes ?? []).find(entry => String(entry?.id ?? '') === nodeId)
    if (!node) throw ownershipMismatch(`节点 ${nodeId} 不属于本目标台账`)
    const ledgerOwner = attemptOwnerProblem(state, reservation, { goalId: goal.id, nodeId, ticketId, runId })
    if (!ledgerOwner.ok) throw ownershipMismatch(ledgerOwner.detail ?? ledgerOwner.reason)
    if (String(node.ticketId ?? '') !== ticketId) {
      throw ownershipMismatch(`节点 ${nodeId} 当前工单 ${String(node.ticketId ?? '（无）')} 与预留工单 ${ticketId} 不一致`)
    }
    if (node.runId && String(node.runId) !== runId) {
      throw ownershipMismatch(`节点 ${nodeId} 当前 Run ${String(node.runId)} 与预留 Run ${runId} 不一致`)
    }
    const tickets = this.engine?.state?.tickets
    const ticket = tickets && typeof tickets === 'object' ? tickets[ticketId] : undefined
    if (!ticket) throw ownershipMismatch(`工单 ${ticketId} 不在引擎状态中`)
    let run
    const operations = this.engine?.operations
    if (typeof operations?.get === 'function' && operations.loaded !== false) {
      try { run = operations.get(runId) } catch { run = undefined }
    }
    if (!run) {
      const runs = Array.isArray(this.engine?.state?.runs) ? this.engine.state.runs : []
      run = runs.find(entry => String(entry?.id ?? '') === runId)
    }
    if (!run) throw ownershipMismatch(`Run ${runId} 不在引擎状态中`)
    const ticketRunRef = String(ticket.runId ?? ticket.workflowHold?.runId ?? '').trim()
    if (ticketRunRef && ticketRunRef !== runId) {
      throw ownershipMismatch(`工单 ${ticketId} 当前 Run ${ticketRunRef} 与预留 Run ${runId} 不一致`)
    }
    const ticketProblem = runOwnershipProblem({ goalId: goal.id, nodeId, ticketId, ticket })
    if (ticketProblem) throw ownershipMismatch(ticketProblem.reason)
    const runProblem = runOwnershipProblem({ goalId: goal.id, nodeId, ticketId, ticket, run })
    if (runProblem) throw ownershipMismatch(runProblem.reason)
    if (goal.state === 'done' || goal.stopped || goal.state === 'queued') {
      throw goalError(409, '目标已收口、停止或仍在排队：不能核对运行槽位', { code: 'goals.run-slot-goal-state' })
    }
    if (store.blocked || state.status === 'blocked') {
      throw goalError(409, '工作流台账已阻塞：先人工恢复台账，再核对运行槽位', { code: 'goals.run-slot-ledger-blocked' })
    }
    if (state.status === 'completed' || state.status === 'stopped') {
      throw goalError(409, `工作流台账当前 ${state.status}，不能核对运行槽位`, { code: 'goals.run-slot-ledger-state', values: { status: state.status } })
    }
    const contract = state.contract ?? {}
    if (Number(expectedRevision) !== Number(contract.revision)) {
      await this.staleReject(goal, { inputKind: 'run-slot', requestId, payload: { slotId, outcome, reason },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(expectedRevision), target: expectedTarget ?? contract.target },
        reasonCode: 'contract-revision-changed' })
      throw goalError(409, `契约修订已变（当前 r${contract.revision}）：请刷新后再核对`, { code: 'goals.run-slot-revision-changed', values: { revision: contract.revision } })
    }
    if (String(expectedTarget ?? '') !== String(contract.target ?? '')) {
      const currentTarget = String(contract.target ?? '')
      await this.staleReject(goal, { inputKind: 'run-slot', requestId, payload: { slotId, outcome, reason },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(expectedRevision ?? contract.revision), target: String(expectedTarget) },
        reasonCode: 'candidate-changed' })
      if (currentTarget) {
        throw goalError(409, `被测版本已变（当前 ${currentTarget}）：请刷新后再核对`, { code: 'goals.run-slot-target-changed', values: { target: currentTarget } })
      }
      throw goalError(409, '被测版本已变（当前 未确认）：请刷新后再核对', { code: 'goals.run-slot-target-unconfirmed' })
    }
    if (reservation.runReconciliation) {
      if (reservation.runReconciliation.decisionRef === decisionId) {
        throw goalError(409, `运行槽位 ${id} 的核对决定原件缺失，待核对`, { code: 'goals.run-slot-decision-missing', values: { id } })
      }
      throw goalError(409, `运行槽位 ${id} 已被操作者核对，不能重复核对`, { code: 'goals.run-slot-already-reconciled', values: { id } })
    }
    if (reservation.state === 'reserved') {
      throw goalError(409, `运行槽位 ${id} 仍在运行（reserved），不能人工核对，等原运行结算`, { code: 'goals.run-slot-reserved', values: { id } })
    }
    if (reservation.state !== 'unknown') {
      throw goalError(409, `运行槽位 ${id} 当前状态 ${reservation.state}，无需人工核对`, { code: 'goals.run-slot-not-unknown', values: { id, state: reservation.state } })
    }
    const currentSnapshot = runReconcileSnapshotOf(reservation)
    const expectedSnap = expectedSnapshot !== undefined ? expectedSnapshot : snapshot
    if (expectedSnap !== undefined && expectedSnap !== null
      && canonicalJson(currentSnapshot) !== canonicalJson(expectedSnap)) {
      throw goalError(409, `运行槽位 ${id} 在读取后发生变化：请刷新后重新核对`, { code: 'goals.run-slot-changed', values: { id } })
    }
    if (existing) {
      const expected = existing.slotSnapshot ?? currentSnapshot
      if (canonicalJson(currentSnapshot) !== canonicalJson(expected)) {
        throw goalError(409, `运行槽位 ${id} 自原核对决定后已变化：请刷新后重新核对`, { code: 'goals.run-slot-changed-since-decision', values: { id } })
      }
    }
    // Either outcome can reopen the node. A slot decision is not proof that the previous worker exited.
    if (runNeedsExitVerification(run, ticket) && !ticket.links?.runChecks?.[runId]) {
      throw goalError(409, `请先在工单 ${ticketId} 确认运行 ${runId} 已退出，再核对运行预留`, { code: 'goals.run-slot-exit-pending', values: { ticketId, runId } })
    }
    let record = existing
    if (!record) {
      try {
        record = (await store.appendRecord({
          id: decisionId, kind: 'decision', decision: 'run-slot-reconcile',
          slotId: id, outcome, nodeId: String(reservation.nodeId ?? ''),
          ticketId: String(reservation.ticketId ?? ''), runId: String(reservation.runId ?? ''),
          actor: actorValue, at: store.now(), reason: text,
          contractRevision: Number(contract.revision ?? 1), target: String(contract.target ?? ''),
          request, slotSnapshot: currentSnapshot,
        })).record
      } catch (error) {
        if (!requestKey) throw error
        let concurrent
        try { concurrent = await store.getRecord(decisionId) } catch { throw error }
        if (!concurrent) throw error
        if (!sameRequest(concurrent) || canonicalJson(concurrent.slotSnapshot ?? null) !== canonicalJson(currentSnapshot)) {
          throw goalError(409, `requestId ${requestKey} 已用于不同核对内容`, { code: 'goals.run-slot-request-conflict', values: { requestId: requestKey } })
        }
        record = await ensureIndexed(concurrent)
      }
    } else {
      record = await ensureIndexed(record)
    }
    const decided = record.outcome === 'released' ? 'released' : 'consumed'
    let outcomeResult
    try {
      outcomeResult = await store.reconcileAttempt({ id, outcome: decided, decisionRef: decisionId,
        actor: record.actor ?? actorValue, reason: record.reason ?? text, at: record.at,
        expected: record.slotSnapshot ?? currentSnapshot })
    } catch (error) {
      const status = Number(error?.status)
      if (Number.isInteger(status) && status >= 400 && status < 500) {
        const message = String(error?.message ?? error)
        const twin = error?.i18n?.code ? error.i18n : { code: 'goals.workflow-ledger-rejected', values: { detail: message } }
        throw goalError(status, message, twin)
      }
      throw error
    }
    if (!outcomeResult.ok) {
      /** @type {Record<string, [number, string, {code: string, values?: Record<string, any>}]>} */
      const errors = {
        'unknown-reservation': [404, `目标 ${goal.id} 没有运行预留 ${id}`, { code: 'goals.run-slot-unknown', values: { goal: goal.id, id } }],
        'already-reconciled': [409, `运行槽位 ${id} 已被操作者核对，不能重复核对`, { code: 'goals.run-slot-already-reconciled', values: { id } }],
        reserved: [409, `运行槽位 ${id} 仍在运行（reserved），不能人工核对，等原运行结算`, { code: 'goals.run-slot-reserved', values: { id } }],
        'not-unknown': [409, `运行槽位 ${id} 当前状态 ${reservation.state}，无需人工核对`, { code: 'goals.run-slot-not-unknown', values: { id, state: reservation.state } }],
        changed: [409, `运行槽位 ${id} 在读取后发生变化：请刷新后重新核对`, { code: 'goals.run-slot-changed', values: { id } }],
      }
      const [status, message, i18n] = errors[String(outcomeResult.reason)]
        ?? [409, `运行槽位 ${id} 不能核对：${outcomeResult.reason}`,
          { code: 'goals.run-slot-rejected', values: { id, detail: String(outcomeResult.reason) } }]
      throw goalError(status, message, i18n)
    }
    const replayed = outcomeResult.created === false
    await this.refreshWorkflow(goal)
    const latest = (workflowBudgetOf(store.ensureLoaded()).reservations ?? []).find(entry => entry.id === id)
    const receipt = { recordId: record.id, slotId: id, outcome: decided, nodeId: String(reservation.nodeId ?? ''),
      ticketId: String(reservation.ticketId ?? ''), runId: String(reservation.runId ?? ''),
      actor: record.actor ?? actorValue, at: record.at ?? outcomeResult.reservation?.runReconciliation?.at ?? '',
      reason: record.reason ?? text, replayed }
    return { record, receipt, reservation: latest ?? outcomeResult.reservation, budget: store.budgetSummary(),
      workflow: this.workflowView(goal) }
  }

  /** The last published projection (sync; the cockpit poll fills it via refreshWorkflow). */
  workflowView(goal) {
    return goal?.workflowRef ? (this.workflowCache.get(goal.id) ?? null) : null
  }

  /**
   * Independent verification-ledger verdict for consensus gating. Collaboration never trusts a report's self-claim:
   * the workflow ledger re-evaluates the current contract/target and every AC must be passed on current evidence.
   * @param {string} goalId @param {{acIds?: string[], planId?: string, planRevision?: number, target?: string}} [options]
   */
  async evaluateEvidence(goalId, options = {}) {
    const id = String(goalId ?? '').trim()
    const planId = typeof options?.planId === 'string' ? options.planId.trim() : ''
    const planRevision = Number(options?.planRevision ?? 0)
    const base = { goalId: id, planId, planRevision }
    const goal = this.state?.goals?.find(item => item.id === id)
    if (!goal) return { ...base, outcome: 'unverified', reason: 'goal-unknown', acs: [] }
    if (!goal.workflowRef) return { ...base, target: typeof options?.target === 'string' ? options.target.trim() : '', outcome: 'unverified', reason: 'no-workflow-contract', acs: [] }
    const view = await this.refreshWorkflow(goal)
    if (!view) return { ...base, target: typeof options?.target === 'string' ? options.target.trim() : '', outcome: 'unverified', reason: 'workflow-view-unavailable', acs: [] }
    const wanted = Array.isArray(options?.acIds) && options.acIds.length
      ? new Set(options.acIds.map(item => String(item).toUpperCase())) : null
    const acs = (view.acs ?? []).filter(ac => !wanted || wanted.has(String(ac.id).toUpperCase())).map(ac => ({
      acId: String(ac.id), state: String(ac.state ?? 'unverified'), validity: String(ac.validity ?? 'unbound'),
      reason: String(ac.reason ?? ''), evidenceRefs: Array.isArray(ac.evidenceRefs) ? ac.evidenceRefs : [],
    }))
    const confirmed = Boolean(view.contract?.confirmedAt) && Boolean(String(view.contract?.target ?? '').trim())
    const outcome = view.contract?.specDrift ? 'incomplete' : !confirmed ? 'incomplete' : String(view.outcome ?? 'unverified')
    const target = String(view.contract?.target ?? '').trim()
    if (typeof options?.target === 'string' && options.target.trim() && options.target.trim() !== target) {
      return { ...base, outcome: 'incomplete', reason: 'target-mismatch', acs, contractRevision: Number(view.contract?.revision ?? 0), target }
    }
    return {
      ...base, outcome, acs,
      contractRevision: Number(view.contract?.revision ?? 0),
      target,
      ...(view.contract?.specDrift ? { reason: 'contract-spec-drift' } : {}),
      ...(!confirmed ? { reason: 'contract-unconfirmed' } : {}),
    }
  }

  /**
   * A human AC verdict inside the ledger: a verification record whose verifier is the person. 人工 AC 只收人（AC-006）；
   * 通过必须带证据引用，否则求值给出「证据不足」（AC-010）而不是一个无据通过。
   * @param {any} goal @param {{acId?: string, result?: string, evidence?: string, evidenceRefs?: string[], actor?: any,
   *   expectedRevision?: number, expectedTarget?: string, requestId?: string}} options
   */
  async confirmWorkflowAc(goal, options = {}) {
    const requestId = String(options?.requestId ?? '').trim()
    return guardDecision({
      stateDir: this.stateDir, goalId: goal?.id, action: 'ac.confirm', requestKey: requestId,
      payload: options, archive: this.staleArchive, scope: 'goal', source: 'ac-confirm',
      messageId: /** @type {any} */ (options).messageId, currentVersion: { target: options.expectedTarget, contractRevision: options.expectedRevision },
      trustedIdentityFields: TRUSTED_IDENTITY_FIELDS,
      apply: () => this._confirmWorkflowAcBody(goal, options),
      replay: existing => this._confirmWorkflowAcBody(goal, existing?.request ?? options),
      reconcile: existing => this._reconcileWorkflowDecision(goal, existing, options),
    })
  }

  /** @param {any} goal @param {any} [options] */
  async _confirmWorkflowAcBody(goal, options = {}) {
    const { acId, result, evidence, evidenceRefs = [], actor, expectedRevision, expectedTarget, requestId } = options
    const store = await this.workflowFor(goal)
    const contract = store.ensureLoaded().contract
    if (!contract) throw goalError(409, '目标还没有工作流契约', { code: 'goals.workflow-contract-missing' })
    // AC-SDLC-022 / FR-SDLC-008：迟到答复不能授权新版本。面板可带它看到的修订/候选；服务端只接受仍匹配当前
    // 契约的决定，旧页面必须在刷新后重做，而不是把旧点击落到新目标版本上。
    if (Number(expectedRevision) !== Number(contract.revision)) {
      await this.staleReject(goal, { inputKind: 'ac-confirm', requestId, payload: { acId, result, evidence, evidenceRefs },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(expectedRevision), target: expectedTarget ?? contract.target },
        reasonCode: 'contract-revision-changed' })
      throw goalError(409, `契约修订已变（当前 r${contract.revision}）：请刷新后再确认`, { code: 'goals.contract-revision-changed-confirm', values: { revision: contract.revision } })
    }
    if (String(expectedTarget ?? '') !== String(contract.target ?? '')) {
      const currentTarget = String(contract.target ?? '')
      await this.staleReject(goal, { inputKind: 'ac-confirm', requestId, payload: { acId, result, evidence, evidenceRefs },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(expectedRevision ?? contract.revision), target: String(expectedTarget) },
        reasonCode: 'candidate-changed' })
      if (currentTarget) throw goalError(409, `被测版本已变（当前 ${currentTarget}）：请刷新后再确认`, { code: 'goals.workflow-target-changed-confirm', values: { target: currentTarget } })
      throw goalError(409, '被测版本已变（当前 未确认）：请刷新后再确认', { code: 'goals.workflow-target-unconfirmed-confirm' })
    }
    if (goal.state === 'done') throw goalError(409, '目标已收口：判定已随记录签字，要改判定请开新目标。', { code: 'goals.ac-goal-done' })
    const entry = (contract.acs ?? []).find(ac => String(ac.id).toUpperCase() === acId)
    if (!entry) throw goalError(404, `未知 AC：${acId}（不在这个目标的契约范围内）`, { code: 'goals.ac-unknown-contract', values: { acId } })
    // F9/AC-SDLC-007：先确认被测版本，再记人工结论；否则一个没有被测版本的事实会被读成当前契约的通过。
    if (!String(contract.target ?? '').trim() || !contract.confirmedAt) {
      throw goalError(409, '还没有确认被测版本：先「确认候选版本」，再记录人工结论', { code: 'goals.workflow-target-unconfirmed-ac-record' })
    }
    const note = String(evidence ?? '').trim().slice(0, 1000)
    const refs = (Array.isArray(evidenceRefs) ? evidenceRefs : [])
      .map(ref => String(ref ?? '').trim()).filter(Boolean).slice(0, 8)
    // 人工确认的「证据引用」就是那条说明本身：面板没有附件可传时，凭据不能凭空缺失，否则通过会被降级成证据不足。
    if (verdictNeedsRefs(result) && !refs.length && note) refs.push(`manual:${note.slice(0, 200)}`)
    const verdict = result === 'pending' ? 'not-run' : result
    const observed = note || (verdict === 'passed' ? '人工确认通过' : verdict === 'failed' ? '人工确认不通过' : '人工撤回判定')
    const at = store.now()
    // AC-SDLC-022：同一个 requestId 的重放落到同一条记录（内容不同则拒绝），所以重复点击不会在台账里堆出多条
    // 相同的人工结论。attempt/at 这类服务端时间字段在比较时抹掉，或者由 requestId 派生。
    const requestKey = typeof requestId === 'string' ? requestId.trim() : ''
    const attempt = requestKey ? `req-${requestKey.slice(0, 48)}` : recordId('try')
    const record = {
      acId: entry.id, acDigest: entry.digest, contractRevision: Number(contract.revision),
      specDigest: String(contract.specDigest ?? ''), target: String(contract.target ?? ''),
      environment: String(contract.environment ?? goal.env ?? ''),
      verifier: { kind: 'human', id: String(actor?.id ?? 'local-operator') },
      method: '面板人工确认', observed, result: verdict,
      evidenceRefs: refs, at, attempt,
      by: { kind: String(actor?.kind ?? 'local-operator'), id: String(actor?.id ?? 'local-operator') },
    }
    const recordIdFor = requestKey
      ? `acreq-${createHash('sha256').update(requestKey).digest('hex').slice(0, 32)}`
      : recordId('ver')
    if (requestKey) {
      const existing = await store.getRecord(recordIdFor)
      if (existing) {
        const comparable = value => canonicalJson({ ...value, id: '', kind: '', at: '' })
        if (comparable(existing) !== comparable(record)) {
          throw goalError(409, `requestId ${requestKey} 已经用在不同的验证内容上`, { code: 'goals.ac-request-conflict', values: { requestId: requestKey } })
        }
        return existing
      }
    }
    const { record: stored } = await store.appendRecord({ id: recordIdFor, kind: 'verification', ...record })
    await this.refreshWorkflow(goal)
    return stored
  }

  /**
   * Request more evidence for one AC (UC-UI-AC-EVIDENCE). This is independent of a verdict: it only appends an
   * immutable `evidence-request` record and never writes a verification, exception or outcome. The actor is injected
   * by the server; stale contract revisions / targets and completed goals are rejected before requestId replay.
   * @param {any} goalOrId
   * @param {{acId?: string, note?: string, expectedRevision?: number, expectedTarget?: string, requestId?: string,
   *   actor?: {kind?: string, id?: string, source?: string}}} [payload]
   */
  async requestAcEvidence(goalOrId, payload = {}) {
    this.ensureLoaded()
    const goalId = typeof goalOrId === 'string' ? goalOrId : goalOrId?.id
    const goal = goalId ? this.get(goalId) : null
    if (!goal) throw goalError(404, `未知目标：${String(goalId ?? '')}`, { code: 'goals.goal-unknown', values: { id: String(goalId ?? '') } })
    const requestId = String(payload?.requestId ?? '').trim()
    return guardDecision({
      stateDir: this.stateDir, goalId: goal.id, action: 'ac.evidence', requestKey: requestId,
      payload, archive: this.staleArchive, scope: 'goal', source: 'ac-evidence',
      messageId: /** @type {any} */ (payload).messageId,
      currentVersion: { target: payload?.expectedTarget, contractRevision: payload?.expectedRevision },
      trustedIdentityFields: TRUSTED_IDENTITY_FIELDS,
      apply: () => this._requestAcEvidenceBody(goal, payload),
      replay: existing => this._requestAcEvidenceBody(goal, existing?.request ?? payload),
      reconcile: existing => this._reconcileWorkflowDecision(goal, existing, payload),
    })
  }

  /** @param {any} goalOrId @param {any} [payload] */
  async _requestAcEvidenceBody(goalOrId, payload = {}) {
    const rawAcId = payload?.acId
    const acId = typeof rawAcId === 'string' ? rawAcId.trim() : ''
    if (!acId) throw goalError(400, 'acId 不能为空', { code: 'goals.ac-id-required' })
    const rawNote = payload?.note
    if (typeof rawNote !== 'string' || rawNote.trim() === '') throw goalError(400, '补证说明不能为空', { code: 'goals.evidence-note-required' })
    const note = rawNote.trim()
    if (note.length > 1000) throw goalError(400, '补证说明不能超过 1000 个字符', { code: 'goals.evidence-note-too-long' })
    const rawRequestId = payload?.requestId
    if (typeof rawRequestId !== 'string' || rawRequestId.trim() === '') throw goalError(400, 'requestId 不能为空', { code: 'goals.evidence-request-id-required' })
    const requestKey = rawRequestId.trim()
    if (requestKey.length > 160) throw goalError(400, 'requestId 不能超过 160 个字符', { code: 'goals.evidence-request-id-too-long' })
    const goal = typeof goalOrId === 'string'
      ? this.get(goalOrId)
      : (goalOrId?.id ? this.get(goalOrId.id) : null)
    if (!goal) throw goalError(404, `未知目标：${String(goalOrId?.id ?? goalOrId ?? '')}`, { code: 'goals.goal-unknown', values: { id: String(goalOrId?.id ?? goalOrId ?? '') } })
    if (!goal.workflowRef) {
      throw goalError(409, '这个目标不是工作流目标：先在仓库设置里启用目标级工作流（会只对新目标生效）。', { code: 'goals.goal-not-workflow-hint' })
    }
    const store = await this.workflowFor(goal)
    const current = store.ensureLoaded()
    const contract = current.contract
    if (!contract) throw goalError(409, '目标还没有工作流契约', { code: 'goals.workflow-contract-missing' })
    if (goal.state === 'done' || current.status === 'completed') {
      throw goalError(409, '目标已完成或已收口：不能再请求补证。', { code: 'goals.evidence-goal-done' })
    }
    const expectedRevision = payload?.expectedRevision
    if (expectedRevision === undefined || expectedRevision === null || typeof expectedRevision === 'boolean'
      || !Number.isFinite(Number(expectedRevision)) || Number(expectedRevision) !== Number(contract.revision)) {
      await this.staleReject(goal, { inputKind: 'ac-evidence-request', requestId: payload?.requestId,
        payload: { acId: payload?.acId, note: payload?.note },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: expectedRevision === undefined || expectedRevision === null ? Number(contract.revision) : Number(expectedRevision), target: payload?.expectedTarget ?? contract.target },
        reasonCode: 'contract-revision-changed' })
      throw goalError(409, `契约修订已变（当前 r${contract.revision}）：请刷新后再请求补证`, { code: 'goals.contract-revision-changed-evidence', values: { revision: contract.revision } })
    }
    const expectedTarget = payload?.expectedTarget
    if (expectedTarget === undefined || expectedTarget === null
      || String(expectedTarget) !== String(contract.target ?? '')) {
      const currentTarget = String(contract.target ?? '')
      await this.staleReject(goal, { inputKind: 'ac-evidence-request', requestId: payload?.requestId,
        payload: { acId: payload?.acId, note: payload?.note },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(expectedRevision), target: expectedTarget === undefined || expectedTarget === null ? String(currentTarget) : String(expectedTarget) },
        reasonCode: 'candidate-changed' })
      if (currentTarget) throw goalError(409, `被测版本已变（当前 ${currentTarget}）：请刷新后再请求补证`, { code: 'goals.workflow-target-changed-evidence', values: { target: currentTarget } })
      throw goalError(409, '被测版本已变（当前 未确认）：请刷新后再请求补证', { code: 'goals.workflow-target-unconfirmed-evidence' })
    }
    const entry = (contract.acs ?? []).find(ac => String(ac.id).toUpperCase() === acId.toUpperCase())
    if (!entry) throw goalError(404, `未知 AC：${acId}（不在这个目标的契约范围内）`, { code: 'goals.ac-unknown-contract', values: { acId } })
    const actor = payload?.actor
    const actorValue = {
      kind: (typeof actor?.kind === 'string' && actor.kind.trim()) || 'local-operator',
      id: (typeof actor?.id === 'string' && actor.id.trim()) || 'local-operator',
      ...(typeof actor?.source === 'string' && actor.source.trim() ? { source: actor.source.trim() } : {}),
    }
    const content = {
      acId: entry.id,
      note,
      contractRevision: Number(contract.revision),
      specDigest: String(contract.specDigest ?? ''),
      target: String(contract.target ?? ''),
      actor: actorValue,
      requestId: requestKey,
    }
    const recordIdFor = `evr_${createHash('sha256').update(requestKey).digest('hex').slice(0, 32)}`
    const comparable = value => canonicalJson({ ...value, id: '', kind: '', at: '' })
    const existing = await store.getRecord(recordIdFor)
    if (existing) {
      if (comparable(existing) !== comparable(content)) {
        throw goalError(409, `requestId ${requestKey} 已经用在不同的补证请求上`, { code: 'goals.evidence-request-conflict', values: { requestId: requestKey } })
      }
      await this.refreshWorkflow(goal)
      return { record: existing, replayed: true }
    }
    const { record: stored, created } = await store.appendRecord({
      id: recordIdFor, kind: 'evidence-request', at: store.now(), ...content,
    })
    await this.refreshWorkflow(goal)
    return { record: stored, replayed: created === false }
  }

  /**
   * Bind the ledger to the target version being verified (`workflow.confirm`, M02). The confirmation names what will be
   * validated; changing it starts a new contract revision so every earlier record becomes stale (AC-004/AC-007).
   * @param {any} goal @param {{target?: string, environment?: string, expectedRevision?: number, expectedTarget?: string, actor?: any}} [payload]
   */
  /** @param {{target?: string, environment?: string, expectedRevision?: number, expectedTarget?: string, requestId?: string, actor?: {kind?: string, id?: string}}} [payload] */
  async confirmWorkflowTarget(goal, payload = {}) {
    const requestId = String(payload?.requestId ?? '').trim()
    return guardDecision({
      stateDir: this.stateDir, goalId: goal?.id, action: 'contract.confirm', requestKey: requestId,
      payload, archive: this.staleArchive, scope: 'goal', source: 'contract-confirm',
      messageId: /** @type {any} */ (payload).messageId, currentVersion: { target: payload.expectedTarget, contractRevision: payload.expectedRevision },
      trustedIdentityFields: TRUSTED_IDENTITY_FIELDS,
      apply: () => this._confirmWorkflowTargetBody(goal, payload),
      replay: existing => this._confirmWorkflowTargetBody(goal, existing?.request ?? payload),
      reconcile: existing => this._reconcileWorkflowDecision(goal, existing, payload),
    })
  }

  async _confirmWorkflowTargetBody(goal, payload = {}) {
    const store = await this.workflowFor(goal)
    const current = store.ensureLoaded()
    const contract = current.contract
    if (!contract) throw goalError(409, '目标还没有工作流契约', { code: 'goals.workflow-contract-missing' })
    const contractSnapshot = canonicalJson(contract)
    if (Number(payload.expectedRevision) !== Number(contract.revision)) {
      await this.staleReject(goal, { inputKind: 'contract-confirm', requestId: payload.requestId,
        payload: { target: payload.target, environment: payload.environment },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(payload.expectedRevision), target: payload.expectedTarget ?? contract.target },
        reasonCode: 'contract-revision-changed' })
      throw goalError(409, `契约修订已变（当前 r${contract.revision}）：请刷新后再确认`, { code: 'goals.contract-revision-changed-confirm', values: { revision: contract.revision } })
    }
    if (String(payload.expectedTarget ?? '') !== String(contract.target ?? '')) {
      await this.staleReject(goal, { inputKind: 'contract-confirm', requestId: payload.requestId,
        payload: { target: payload.target, environment: payload.environment },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(payload.expectedRevision ?? contract.revision), target: String(payload.expectedTarget) },
        reasonCode: 'candidate-changed' })
      throw goalError(409, '候选已变：请刷新后重新核对再确认', { code: 'goals.candidate-changed-confirm' })
    }
    const target = String(payload.target ?? '').trim()
    if (!target) throw goalError(400, '确认时要写明目标版本（提交 SHA 或部署标识）', { code: 'goals.target-required-confirm' })
    const environment = String(payload.environment ?? contract.environment ?? goal.env ?? '').trim()
    // AC-005：确认时一并确认当前规格快照，并按当前规格重建 AC 定义与逐项摘要，否则漂移消失、旧 AC 摘要却被继续沿用。
    const goalLocal = contract.goalLocal === true
    if (goal.acceptanceOnly && payload.recovery) {
      const selected=configRepos(this.engine.readConfig().config).find(r=>r.id===goal.repo)
      const latest=await probeSpecRepo(selected)
      if (latest.error || !latest.digest) throw goalError(409, '纯验收换版需等待节点、最新规格和补验核对记录', { code: 'goals.recovery-scope' })
      this.specCache.set(goal.repo,{at:Date.now(),probe:latest})
    }
    const probe = goalLocal ? null : this.specsOf(goal)
    const liveDigest = goalLocal
      ? String(contract.specDigest || goal.specs?.digest || '')
      : String(probe?.digest ?? goal.specs?.digest ?? contract.specDigest ?? '')
    const scopedDrift = goalLocal ? false : this.workflowSpecDrift(contract, probe, liveDigest)
    const specDigest = goalLocal
      ? String(contract.specDigest || goal.specs?.digest || '')
      : scopedDrift || !String(contract.specDigest ?? '') ? liveDigest : String(contract.specDigest)
    let liveConfig
    try { liveConfig = this.engine?.readConfig?.()?.config } catch { liveConfig = undefined }
    const repo = Array.isArray(liveConfig?.repos)
      ? liveConfig.repos.find(entry => entry.id === goal.repo) : undefined
    const sourceGoal = goalLocal
      ? { ...goal, specs: { ...goal.specs, acs: Array.isArray(goal.specs?.acs) && goal.specs.acs.length ? goal.specs.acs : (contract.acs ?? []) } }
      : goal
    const fresh = this.workflowContractOf(sourceGoal, probe, specDigest, repo)
    if (goalLocal && (!Array.isArray(fresh.acs) || !fresh.acs.length)) {
      throw goalError(409, '目标范围内没有可确认的 AC', { code: 'goals.contract-scope-no-acs' })
    }
    // F3/AC-007：环境也是被测身份的一部分；换环境与换 target 一样开始新的契约修订。
    const rebind = String(contract.target ?? '') !== '' && String(contract.target) !== target
    const envChanged = String(contract.environment ?? '') !== '' && String(contract.environment ?? '') !== environment
    const specChanged = String(contract.specDigest ?? '') !== '' && scopedDrift
    const revision = rebind || envChanged || specChanged || (goal.acceptanceOnly && payload.recovery) ? Number(contract.revision) + 1 : Number(contract.revision)
    const at = store.now()
    const requestKey = String(payload.requestId ?? '').trim()
    const decisionId = requestKey ? `contractreq-${createHash('sha256').update(requestKey).digest('hex').slice(0, 32)}` : recordId('dec')
    let recovery
    if (goal.acceptanceOnly && (revision!==contract.revision || payload.recovery)) {
      if (!payload.recovery || environment!==contract.environment || !repo?.repo ||
          !current.nodes.some(n=>n.taskRole==='local-uat' && n.status==='waiting-human') ||
          current.status!=='active' || !requestKey || !probe || !liveDigest)
        throw goalError(409, '纯验收换版需等待节点、最新规格和补验核对记录', { code: 'goals.recovery-scope' })
      const base=await acceptanceBase(repo.repo,repo.specs?.path,repo.baseBranch)
      if (base.commit!==target || goal.acceptanceBase?.commit!==contract.target) throw goalError(409, '请核对 配置的候选分支 和原候选', { code: 'goals.recovery-base' })
      const records=await store.listRecords('verification')
      if (records.unreadable?.length) throw goalError(409, '原验收台账不可读', { code: 'goals.recovery-ledger' })
      recovery=recoveryPlan({old:contract,fresh:{...fresh,environment},base,records:records.records,
        run:await readLocalUat(store,contract.specDigest),review:payload.recovery,
        paths:reviewedPaths(repo.repo,contract.target,target),inspect:(ref,r)=>this.inspectEvidenceAvailable(ref,r)})
    }
    const decisionRequest = { ...(recovery?{recovery:payload.recovery}:{}), target, environment, expectedRevision: Number(payload.expectedRevision), expectedTarget: String(payload.expectedTarget ?? '') }
    let existingDecision = null
    if (requestKey) {
      existingDecision = await store.getRecord(decisionId).catch(() => null)
      if (existingDecision && canonicalJson(existingDecision.request ?? null) !== canonicalJson(decisionRequest)) {
        throw goalError(409, `requestId ${requestKey} 已用于不同的契约确认内容`, { code: 'goals.contract-request-conflict', values: { requestId: requestKey } })
      }
    }
    // AC-SDLC-011：确认时把「走到哪个终点、被授权做什么」一起绑定；仓库配置若比启动时更严格，预算按交集收紧，
    // 放宽不会扩大已确认的授权。
    const nextLimits = effectiveBudgetLimits({ goal, workflow: repo?.workflow })
    const endpoint = repo ? endpointForWorkflow(goal.workflowRef, repo) : undefined
    const authority = repo ? workflowAuthorityOf({ workflow: repo.workflow }) : undefined
    // M02/AC-005：确认的是「某个 commit/path 上的规格原文」，不是随工作区变化的一团文本；目标专属契约冻结生成的 AC。
    const specRef = goalLocal
      ? await freezeGoalLocalCriteria({ store, goal: sourceGoal, contract: fresh, at })
      : await freezeSpecRef({ store, probe, repo, at })
    if (!existingDecision) {
      await store.appendRecord({
        id: decisionId, kind: 'decision', decision: 'confirm', contractRevision: revision,
        target, environment, specDigest, request: decisionRequest,
        requestDigest: currentDecisionContext()?.identity?.contentDigest ?? '',
        actor: payload.actor ?? null, at,
        ...(endpoint ? { endpoint } : {}),
        ...(authority ? { authorityDigest: authority.policyDigest } : {}),
        ...(specRef.commit ? { specCommit: specRef.commit } : {}),
        ...(specRef.files.length ? { specFiles: specRef.files.map(file => file.path) } : {}),
      })
    }
    await store.atomic(next => {
      if (canonicalJson(next.contract) !== contractSnapshot) throw goalError(409, '契约或候选正在变化：本次确认未生效，请刷新后重试', { code: 'goals.confirm-not-applied' })
      const budget = workflowBudgetOf(next)
      for (const [key, value] of Object.entries(nextLimits)) {
        if (typeof value !== 'number' || !Number.isFinite(value)) continue
        const current = workflowLimitOf(budget, key)
        budget.limits[key] = current === null ? value : Math.min(current, value)
      }
      if (recovery) {
        const uat=next.nodes.find(n=>n.taskRole==='local-uat')
        if (uat.status!=='waiting-human') throw goalError(409, '节点已变化', { code: 'goals.recovery-node' })
        next.recoveryHistory=[...(next.recoveryHistory??[]),{decisionId,contract:next.contract,
          ticketId:uat.ticketId,lastError:uat.lastError,operations:recovery.operations}]
        store.applyNodePatch(next,uat.id,{candidate:recovery.base,status:'pending',ticketId:null,lastError:null,
          waitingSince:null,outputs:{},summary:'',inputDigest:'',outputDigest:'',retry:true})
        Object.assign(next.nodes.find(n=>n.taskRole==='start-local-uat'),
          {status:'pending',outputs:{},summary:'',inputDigest:'',outputDigest:'',lastError:null})
      }
      next.contract = { ...next.contract, revision:recovery?recovery.revision:revision, target, environment, specDigest,
        ...(recovery?{recovery}:{}),
        methodProfile: fresh.methodProfile, methodDigest: fresh.methodDigest, risk: fresh.risk, acs: fresh.acs,
        ...(fresh.goalLocal ? { goalLocal: true } : {}),
        specRef,
        confirmedAt: at, confirmationRef: decisionId, confirmedBy: payload.actor ?? null,
        ...(endpoint ? { endpoint } : {}),
        ...(authority ? { authority } : {}) }
      if (Number(contract.revision) !== revision || (String(contract.target ?? '') !== '' && String(contract.target) !== target)) {
        const facts = this.workflowInvalidationFacts(goal, next,
          { contractRevision: Number(contract.revision), target: String(contract.target ?? '') },
          { contractRevision: revision, target },
          rebind ? 'candidate-changed' : 'contract-changed')
        next.invalidations = mergeInvalidations(next.invalidations, facts)
        next.staleOutbox = mergeInvalidations(next.staleOutbox, facts.map(fact => ({ ...fact, delivery: 'pending' })))
        const ledger = next.integrations && typeof next.integrations === 'object' ? next.integrations : null
        if (ledger && Array.isArray(ledger.items) && normalizeIntegrationBaseline(contract.target) !== normalizeIntegrationBaseline(target)) {
          next.integrations = {
            ...ledger,
            items: ledger.items.map(entry => {
              if (!entry || typeof entry !== 'object' || entry.supersededBy) return entry
              if (normalizeIntegrationBaseline(entry.baseline ?? entry.baseSha) === normalizeIntegrationBaseline(target)) return entry
              return {
                ...entry, stale: true, staleReason: 'integration.baseline-drift',
                status: ['pending', 'verifying', 'passed'].includes(String(entry.status ?? '')) ? 'stale' : entry.status,
              }
            }),
          }
        }
      }
      next.updatedAt = at
      return next
    })
    await this.atomic(state => {
      const live = state.goals.find(item => item.id === goal.id)
      if (live && recovery) {
        live.acceptanceBase=recovery.base
        live.uatPermissions={...live.uatPermissions,allowedActions:['read-only-verification'],acIds:recovery.pending}
        live.specs={...live.specs,digest:specDigest}
      }
      if (live) live.workflowRef = { ...live.workflowRef, contractRevision: revision }
    })
    await this.refreshWorkflow(goal)
    return this.workflowView(goal)
  }

  _integrationRepoPathOf(store, current, goal) {
    let found = goal
    if (!found) {
      const id = String(store?.goalId ?? current?.goalId ?? '')
      const goals = Array.isArray(this.state?.goals) ? this.state.goals
        : Array.isArray(this.engine?.state?.goals) ? this.engine.state.goals : []
      if (id) found = goals.find(entry => String(entry?.id ?? '') === id) ?? null
    }
    if (!found) return ''
    try { return this._integrationRepo(found).path } catch { return '' }
  }

  /** Project integration candidates + rejection audit for the cockpit / delivery guard (read-only). */
  async integrationViewOf(store, current, goal) {
    const value = current.integrations && typeof current.integrations === 'object' ? current.integrations : null
    const items = value && Array.isArray(value.items) ? value.items : []
    const currentId = String(value?.currentId ?? '')
    const rejections = await store.listRecords('integration-rejection').catch(() => ({ records: [] }))
    const contract = current?.contract ?? null
    const contractBaseline = contract?.confirmedAt ? normalizeIntegrationBaseline(contract.target) : ''
    const decorated = items.map(item => {
      if (!item || typeof item !== 'object') return item
      const baseline = normalizeIntegrationBaseline(item.baseline ?? item.baseSha)
      const childMismatch = Array.isArray(item.children)
        && item.children.some(child => normalizeIntegrationBaseline(child?.baseSha) !== contractBaseline)
      const stale = Boolean(item.stale) || !contractBaseline || baseline !== contractBaseline || childMismatch
      if (!stale) return item
      const staleReason = String(item.staleReason ?? 'integration.baseline-drift')
      if (item.supersededBy) return { ...item, stale: true, staleReason }
      return { ...item, stale: true, staleReason, status: item.status === 'failed' ? 'failed' : 'stale' }
    })
    const eligibleChildren = []
    if (contract?.confirmedAt && String(contract.target ?? '').trim()) {
      const records = await store.listRecords('verification').catch(() => ({ records: [] }))
      const repoPath = this._integrationRepoPathOf(store, current, goal)
      const byKey = new Map()
      for (const record of Array.isArray(records.records) ? records.records : []) {
        const raw = record?.candidate
        if (!raw || typeof raw !== 'object') continue
        if (String(raw.kind ?? '') === 'integration' || String(raw.id ?? '').startsWith('intcand_')) continue
        const bound = candidateBindingOf(raw)
        if (!bound) continue
        const key = `${bound.id}|${bound.commit}|${bound.tree}|${bound.digest}`
        let entry = byKey.get(key)
        if (!entry) { entry = { bound, records: [] }; byKey.set(key, entry) }
        entry.records.push(record)
      }
      for (const entry of [...byKey.values()].sort((a, b) =>
        a.bound.id.localeCompare(b.bound.id) || a.bound.commit.localeCompare(b.bound.commit))) {
        const ordered = entry.records.slice().sort((left, right) =>
          String(left.at ?? '').localeCompare(String(right.at ?? '')) || String(left.id ?? '').localeCompare(String(right.id ?? '')))
        const latest = ordered[ordered.length - 1]
        const child = { ...entry.bound }
        if (typeof latest?.ticketId === 'string' && latest.ticketId.trim()) child.ticketId = latest.ticketId
        if (latest?.source && typeof latest.source === 'object') child.source = latest.source
        const check = await this._integrationChildCheck(store, child, contract, { repoPath })
        if (!check.ok) continue
        eligibleChildren.push({
          id: entry.bound.id, commit: entry.bound.commit, tree: entry.bound.tree, digest: entry.bound.digest,
          baseSha: entry.bound.baseSha, source: check.source, ticketId: check.ticketId,
          ...(check.verificationRefs?.[0] ? { verificationRef: check.verificationRefs[0] } : {}),
        })
      }
    }
    return {
      currentId,
      current: decorated.find(item => String(item?.id ?? '') === currentId) ?? null,
      items: decorated,
      rejections: (Array.isArray(rejections.records) ? rejections.records : []).slice(-20).reverse(),
      eligibleChildren,
      baseline: String(contract?.target ?? ''),
      contractRevision: contract?.revision,
    }
  }

  _integrationRepo(goal) {
    const liveConfig = (() => { try { return this.engine?.readConfig?.()?.config } catch { return undefined } })()
    const raw = Array.isArray(liveConfig?.repos) ? liveConfig.repos.find(entry => entry?.id === goal.repo) : undefined
    const path = typeof raw?.repo === 'string' && raw.repo.trim() ? raw.repo.trim() : ''
    if (!path) throw goalError(409, `目标仓库 ${goal.repo} 没有本地路径，无法生成整合候选`, { code: 'goals.integration-repo-missing', values: { repo: goal.repo } })
    return { path, raw }
  }

  async _integrationRecordRejection(store, { requestId, code, reason, baseline, children, details, actor, at }) {
    const recordIdValue = `intrej-${createHash('sha256').update(canonicalJson({ requestId: requestId || '', code, baseline, children })).digest('hex').slice(0, 32)}`
    const existing = await store.getRecord(recordIdValue).catch(() => null)
    if (existing) return existing
    return store.appendRecord(JSON.parse(JSON.stringify({
      id: recordIdValue, kind: 'integration-rejection', at, code,
      reason: String(reason ?? ''), baseline: String(baseline ?? ''),
      children: Array.isArray(children) ? children : [], details: details ?? {},
      requestId: requestId || undefined, actor: actor ?? null,
    }))).catch(() => null)
  }

  async _integrationChildCheck(store, child, contract, options = {}) {
    const expectedBaseline = contract?.confirmedAt ? normalizeIntegrationBaseline(contract.target) : ''
    if (!expectedBaseline || normalizeIntegrationBaseline(child?.baseSha) !== expectedBaseline) {
      return { ok: false, reason: 'integration.baseline-drift' }
    }
    const records = (await store.listRecords('verification')).records ?? []
    const childId = String(child?.id ?? '')
    const commit = String(child?.commit ?? '')
    const tree = String(child?.tree ?? '')
    const digest = String(child?.digest ?? '')
    const atomicRecords = records.filter(record => {
      const raw = record?.candidate
      if (!raw || typeof raw !== 'object') return false
      return String(raw.kind ?? '') !== 'integration' && !String(raw.id ?? '').startsWith('intcand_')
    })
    const matching = atomicRecords.filter(record => {
      const raw = record.candidate
      return String(raw.id ?? '') === childId && String(raw.commit ?? '') === commit
        && String(raw.tree ?? '') === tree && String(raw.digest ?? '') === digest
        && String(record.target ?? '') === commit
    })
    if (!matching.length) {
      const related = atomicRecords.some(record => String(record.candidate?.id ?? '') === childId
        || String(record.candidate?.commit ?? '') === commit)
      return { ok: false, reason: related ? 'integration.child-identity-mismatch' : 'integration.child-unverified' }
    }
    // Every matching record must carry the full authoritative binding; legacy/unbound records never prove a child.
    for (const record of matching) {
      if (verificationBindingState(record) !== 'bound') return { ok: false, reason: 'integration.child-source-unbound' }
      if (String(record.ticketId ?? '') !== String(record.source?.ticketId ?? '')
        || String(record.source?.id ?? '') !== String(record.source?.ticketId ?? '')) {
        return { ok: false, reason: 'integration.child-source-forged' }
      }
    }
    const first = matching[0]
    const bound = candidateBindingOf(first.candidate)
    if (!bound) return { ok: false, reason: 'integration.child-source-unbound' }
    for (const record of matching.slice(1)) {
      const other = candidateBindingOf(record.candidate)
      if (!other || !sameCandidateBinding(other, bound)
        || String(record.ticketId) !== String(first.ticketId)
        || canonicalJson(record.source) !== canonicalJson(first.source)) {
        return { ok: false, reason: 'integration.child-source-forged' }
      }
    }
    const persistedSource = {
      kind: String(first.source.kind ?? ''), id: String(first.source.id ?? ''),
      ticketId: String(first.source.ticketId ?? ''), goalId: String(first.source.goalId ?? ''),
    }
    const requestSource = child?.source
    const requestTicketId = child?.ticketId !== undefined && child?.ticketId !== null ? String(child.ticketId).trim() : ''
    if (!requestSource || typeof requestSource !== 'object' || !requestTicketId) {
      return { ok: false, reason: 'integration.child-source-missing' }
    }
    const request = {
      kind: String(requestSource.kind ?? ''), id: String(requestSource.id ?? ''),
      ticketId: String(requestSource.ticketId ?? ''), goalId: String(requestSource.goalId ?? ''),
    }
    if (request.kind !== 'ticket' || !request.id || !request.ticketId || !request.goalId
      || request.id !== request.ticketId || request.ticketId !== requestTicketId
      || canonicalJson(request) !== canonicalJson(persistedSource)) {
      return { ok: false, reason: 'integration.child-source-forged' }
    }
    const tickets = this.engine?.state?.tickets && typeof this.engine.state.tickets === 'object'
      ? this.engine.state.tickets : {}
    const ticketId = persistedSource.ticketId
    const ticket = tickets[ticketId]
    const goalId = String(store?.goalId ?? '')
    const ledgerState = store?.ensureLoaded?.()
    const implementNode = (Array.isArray(ledgerState?.nodes) ? ledgerState.nodes : [])
      .find(node => node?.taskRole === 'implement')
    const implementNodeId = String(implementNode?.id ?? '')
    // Fail-closed: every authoritative identity field must be present and match the ledger, the implement node and
    // the persisted source. Missing fields are not "unknown but acceptable"; they are forged/incomplete evidence.
    if (!goalId || !implementNodeId
      || !ticket || typeof ticket !== 'object' || Array.isArray(ticket)
      || String(ticket.id ?? '') !== ticketId
      || String(ticket.goalId ?? '') !== goalId
      || persistedSource.goalId !== goalId
      || !ticket.workflow || typeof ticket.workflow !== 'object' || Array.isArray(ticket.workflow)
      || String(ticket.workflow.goalId ?? '') !== goalId
      || String(ticket.workflow.nodeId ?? '') !== implementNodeId) {
      return { ok: false, reason: 'integration.child-source-unknown', ticketId }
    }
    if (String(ticket.status ?? '') === 'superseded' || ticket.supersededBy
      || ticket.supersededAt || ticket.supersededReason) {
      return { ok: false, reason: 'integration.child-superseded', ticketId }
    }
    if (String(child?.id ?? '') !== bound.id || String(child?.commit ?? '') !== bound.commit
      || String(child?.tree ?? '') !== bound.tree || String(child?.digest ?? '') !== bound.digest
      || normalizeIntegrationBaseline(child?.baseSha) !== normalizeIntegrationBaseline(bound.baseSha)) {
      return { ok: false, reason: 'integration.child-identity-mismatch' }
    }
    const repoPath = options.repoPath ?? this._integrationRepoPathOf(store, store?.ensureLoaded?.(), null)
    const drift = await childBindingDrift({ repo: repoPath, child: {
      id: bound.id, commit: bound.commit, tree: bound.tree, digest: bound.digest, baseSha: bound.baseSha, source: persistedSource,
    } })
    if (!drift.ok) return { ok: false, reason: 'integration.child-drift', detail: drift.reason }
    const sorted = matching.slice().sort((left, right) =>
      String(left.at ?? '').localeCompare(String(right.at ?? '')) || String(left.id ?? '').localeCompare(String(right.id ?? '')))
    const acIds = (Array.isArray(contract?.acs) ? contract.acs : []).map(ac => String(ac?.id ?? '')).filter(Boolean)
    const latestByAc = new Map()
    const covered = new Set()
    for (const record of sorted) {
      const recordAcs = []
      if (Array.isArray(record?.acIds)) {
        for (const ac of record.acIds) recordAcs.push(String(ac))
      }
      if (record?.acId !== undefined && record?.acId !== null) {
        recordAcs.push(String(record.acId))
      }
      for (const ac of recordAcs) {
        latestByAc.set(ac, record)
        covered.add(ac)
      }
    }
    if (acIds.length) {
      const missing = acIds.filter(id => !covered.has(id))
      if (missing.length) return { ok: false, reason: 'integration.child-scope-incomplete', missing }
      for (const id of acIds) {
        const record = latestByAc.get(id)
        if (!record || String(record.result ?? '') !== 'passed' || record.supersededBy
          || String(record.status ?? '') === 'superseded') {
          return { ok: false, reason: 'integration.child-verification-revoked' }
        }
      }
    }
    if (child?.verificationRef) {
      const ref = sorted.find(record => String(record.id ?? '') === String(child.verificationRef))
      if (!ref || String(ref.result ?? '') !== 'passed') return { ok: false, reason: 'integration.child-verification-revoked' }
    }
    return {
      ok: true,
      ticketId: persistedSource.ticketId, source: persistedSource,
      verificationRefs: [...new Set(
        sorted.filter(record => String(record.result ?? '') === 'passed').map(record => String(record.id ?? '')).filter(Boolean))],
    }
  }

  /**
   * Create an integration candidate from >=2 independently verified atomic children on the confirmed baseline.
   * @param {any} goal
   * @param {{children?: any[], expectedRevision?: number, expectedTarget?: string, requestId?: string, actor?: any}} [payload]
   */
  async createIntegrationCandidate(goal, payload = {}) {
    const store = await this.workflowFor(goal)
    const result = await store.exclusive(async () => {
      const current = store.ensureLoaded()
      const contract = current.contract
      if (!contract) throw goalError(409, '目标还没有工作流契约', { code: 'goals.workflow-contract-missing' })
    const baseline = String(payload?.expectedTarget ?? contract.target ?? '').trim()
    const inputs = Array.isArray(payload?.children) ? payload.children : []
    const normalizedChildren = inputs.map(child => ({
      id: String(child?.id ?? ''), commit: String(child?.commit ?? ''), tree: String(child?.tree ?? ''),
      digest: String(child?.digest ?? ''), baseSha: String(child?.baseSha ?? ''), source: child?.source ?? null,
      ...(child?.ticketId !== undefined && child?.ticketId !== null ? { ticketId: String(child.ticketId) } : {}),
      ...(child?.verificationRef ? { verificationRef: String(child.verificationRef) } : {}),
    })).sort((left, right) => left.id.localeCompare(right.id) || left.commit.localeCompare(right.commit))
    const requestKey = String(payload?.requestId ?? '').trim()
    const request = { baseline, children: normalizedChildren }
    const requestDigest = createHash('sha256').update(canonicalJson(request)).digest('hex')
    const requestRecordId = requestKey ? `intcreq-${createHash('sha256').update(requestKey).digest('hex').slice(0, 32)}` : ''
    const at = store.now()
    const childrenForAudit = inputs.map(child => ({
      id: String(child?.id ?? ''), commit: String(child?.commit ?? ''), source: child?.source ?? null,
    }))
    const reject = async (code, message, details = {}) => {
      await this._integrationRecordRejection(store, {
        requestId: requestKey, code, reason: message, baseline, children: childrenForAudit, details,
        actor: payload?.actor ?? null, at,
      })
      return goalError(409, message, { code, values: details })
    }
    if (requestRecordId) {
      const existing = await store.getRecord(requestRecordId).catch(() => null)
      if (existing) {
        if (String(existing.requestDigest ?? '') !== requestDigest) {
          throw goalError(409, `requestId ${requestKey} 已用于不同的整合输入`, { code: 'goals.integration-request-conflict', values: { requestId: requestKey } })
        }
        const view = await this.integrationViewOf(store, current, goal)
        const item = view.items.find(entry => String(entry?.id) === String(existing.candidate?.id))
        if (item) return { candidate: item, replayed: true }
      }
    }
    try {
      if (!contract.confirmedAt) throw new IntegrationError(409, 'integration.baseline-unapproved', '基线未明确批准，拒绝整合', { baseline })
      if (Number(payload?.expectedRevision) !== Number(contract.revision)) {
        throw new IntegrationError(409, 'integration.snapshot-stale', `契约修订已变（当前 r${contract.revision}），请刷新后再整合`, { revision: contract.revision })
      }
      if (String(payload?.expectedTarget ?? contract.target ?? '') !== String(contract.target ?? '')) {
        throw new IntegrationError(409, 'integration.baseline-drift', '基线已变，请刷新后重新整合', { baseline: String(payload?.expectedTarget ?? ''), contractTarget: String(contract.target ?? '') })
      }
      if (inputs.length < 2) {
        throw new IntegrationError(409, 'integration.insufficient-children', '整合至少需要 2 个独立子候选', { count: inputs.length })
      }
      const distinct = new Set(normalizedChildren.map(child => child.id))
      if (distinct.size < 2) {
        throw new IntegrationError(409, 'integration.insufficient-children', '整合至少需要 2 个互不相同的子候选', { count: distinct.size })
      }
      if (distinct.size !== normalizedChildren.length) {
        throw new IntegrationError(409, 'integration.invalid-child', '整合被拒绝：子候选身份重复或不合法', { reason: 'duplicate-or-empty-id' })
      }
      const driftedChild = normalizedChildren.find(child => normalizeIntegrationBaseline(child.baseSha) !== normalizeIntegrationBaseline(baseline))
      if (driftedChild) {
        throw new IntegrationError(409, 'integration.baseline-drift', '整合被拒绝：子候选绑定的基线与已批准基线不一致', {
          childId: driftedChild.id, commit: driftedChild.commit, source: driftedChild.source,
          baseline: driftedChild.baseSha, contractTarget: String(contract.target ?? ''),
        })
      }
      const { path: repoPath } = this._integrationRepo(goal)
      const acceptedChildren = []
      for (const child of normalizedChildren) {
        const check = await this._integrationChildCheck(store, child, contract, { repoPath })
        if (!check.ok) {
          const message = check.reason === 'integration.child-scope-incomplete'
            ? `子候选 ${child.id} 未独立复验通过原契约全部 AC`
            : `子候选 ${child.id} 没有当前有效的独立复验通过记录`
          throw new IntegrationError(409, 'integration.invalid-child', message, {
            childId: child.id, commit: child.commit, source: child.source, reason: check.reason, missing: check.missing,
          })
        }
        acceptedChildren.push({ ...child, source: check.source, ticketId: check.ticketId,
          verificationRef: child.verificationRef || check.verificationRefs[0] })
      }
      const built = await buildIntegrationCandidate({
        repo: repoPath, baseSha: baseline, children: acceptedChildren, ticketId: goal.id,
        at, message: `integration candidate for ${goal.id} (${acceptedChildren.length} children)`,
      })
      const previousId = String(current.integrations?.currentId ?? '')
      if (previousId && previousId !== built.id) built.supersedes = previousId
      const recordIdValue = requestRecordId
        || `intcand-${createHash('sha256').update(built.digest).digest('hex').slice(0, 32)}`
      const item = { ...built, status: 'pending', verification: null, createdAt: at }
      if (!requestRecordId) {
        const existing = await store.getRecord(recordIdValue).catch(() => null)
        if (existing) return { candidate: (await this.integrationViewOf(store, current, goal)).items.find(entry => entry.id === existing.candidate?.id) ?? item, replayed: true }
      }
      await store.commitRecord(JSON.parse(JSON.stringify({
        id: recordIdValue, kind: 'integration-candidate', at,
        candidate: built, baseline, children: built.children, request, requestDigest,
        requestId: requestKey || undefined, actor: payload?.actor ?? null,
      })), next => {
        const prior = next.integrations && typeof next.integrations === 'object' ? next.integrations : { currentId: '', items: [] }
        const items = Array.isArray(prior.items) ? prior.items.map(entry => (
          String(entry?.id) !== String(built.id) && !entry?.supersededBy
            ? { ...entry, supersededBy: built.id } : entry)) : []
        items.push(item)
        next.integrations = { currentId: built.id, items }
        // Production path for the independent review: every integration candidate owns a pending review-code node
        // bound to its exact identity, so the normal workflow loop dispatches an independent review ticket.
        const priorNodes = Array.isArray(next.nodes) ? next.nodes : []
        const keptNodes = priorNodes.filter(node => !(
          String(node?.id ?? '').startsWith('review-integration-') && String(node?.status ?? '') === 'pending'))
        next.nodes = [{
          id: `review-integration-${built.id}`, kind: 'bot', executorType: 'bot',
          lifecycleStage: 'testing', taskRole: 'review-code', deliverable: 'report',
          independent: true, inheritBot: false, allowDefault: false, bindsTarget: true, reportSchema: 'method@1',
          candidate: JSON.parse(JSON.stringify(built)),
          iteration: 1, attempt: 0, dependsOn: [], status: 'pending', inputDigest: '', inputRefs: [],
          attemptIds: [], ticketId: null, runIds: [], outputRefs: [], decisionRefs: [],
          executorSelection: null, lastError: null, createdAt: at, updatedAt: at,
        }, ...keptNodes]
        next.updatedAt = at
        return built
      })
      return { candidate: item, replayed: false }
    } catch (error) {
      if (error instanceof IntegrationError) {
        const rejectionError = await reject(error.code, error.message, error.details ?? {})
        throw rejectionError
      }
      throw error
    }
    })
    await this.refreshWorkflow(goal)
    return result
  }

  async _writeIntegrationEvidence(candidate, name, header, output, at) {
    const safeName = String(name ?? 'check').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'check'
    try {
      const written = await writeEvidenceArtifactWithIntegrity({
        stateDir: this.stateDir, prefix: 'integration', runId: String(candidate?.id ?? 'candidate'),
        name: safeName, at: at ?? new Date().toISOString(), header, output: String(output ?? ''),
      })
      return { ref: written.ref, truncated: written.truncated }
    } catch {
      return { ref: '', truncated: false }
    }
  }

  async _defaultIntegrationVerifier({ goal, candidate, scene, contract, repo, store }) {
    const checks = []
    const evidenceRefs = []
    const at = store?.now?.() ?? new Date().toISOString()
    const record = async (id, status, header, output) => {
      const written = await this._writeIntegrationEvidence(candidate, id, `${header}\n`, output, at)
      const finalStatus = written.truncated && status === 'passed' ? 'failed' : status
      const detail = written.truncated ? `${header}（证据工件超出保存上限已截断）` : header
      const refs = written.ref ? [written.ref] : []
      checks.push({ id, status: finalStatus, detail: String(detail).slice(0, 1000), evidenceRefs: refs })
      if (written.ref) evidenceRefs.push(written.ref)
      return finalStatus
    }
    let liveConfig = {}
    try { liveConfig = this.engine?.readConfig?.()?.config ?? {} } catch { liveConfig = {} }
    const normalizedList = configRepos(liveConfig)
    const normalized = normalizedList.find(entry => String(entry?.id ?? '') === String(repo?.raw?.id ?? '')) ?? repo?.raw ?? {}
    const timeoutDefault = Number(liveConfig?.executor?.gateTimeoutMs) > 0 ? Number(liveConfig.executor.gateTimeoutMs) : 600_000

    // 0) Dependency bootstrap from the executor: the fresh validation scene has no node_modules for the frontend gate.
    let bootstrapFailed = false
    const hasFrontendGate = (Array.isArray(normalized?.gates) ? normalized.gates : [])
      .some(gate => String(gate?.name ?? '') === 'frontend')
    if (hasFrontendGate) {
      let bootstrapOutput = ''
      let bootstrapExitCode
      const bootstrap = await runGateBootstrap({
        repo: normalized,
        config: { ...liveConfig, executor: { ...(liveConfig?.executor ?? {}), gateTimeoutMs: timeoutDefault } },
        command: (command, options) => runCommand(command, options).then(result => {
          bootstrapOutput = result.output ?? ''
          bootstrapExitCode = result.exitCode
          return result
        }),
        cwd: resolve(scene.dir),
        dryRun: false,
        step: () => {},
        signal: undefined,
      })
      if (bootstrap.error) {
        bootstrapFailed = true
        await record('bootstrap:pnpm', 'failed', `依赖引导失败：${bootstrap.error.message}`, bootstrapOutput)
      } else {
        await record('bootstrap:pnpm', 'passed',
          `依赖引导 pnpm install --frozen-lockfile: exit=${bootstrapExitCode ?? 0}`, bootstrapOutput)
      }
    }

    // 1) Repository engineering gates from the approved configuration, run in the fresh validation scene.
    let gateMap = {}
    try { gateMap = gateCommands(normalized, liveConfig) } catch { gateMap = {} }
    for (const [name, spec] of bootstrapFailed ? [] : Object.entries(gateMap)) {
      const command = String(spec?.command ?? '').trim()
      if (!command) continue
      const baseDir = resolve(scene.dir)
      const cwd = spec.cwd ? resolve(baseDir, String(spec.cwd)) : baseDir
      if (!(await insideRealRoot(baseDir, cwd))) {
        await record(`gate:${name}`, 'failed', `gate ${name} 的 cwd 越出验证现场：${spec.cwd}`, '')
        continue
      }
      const paths = (Array.isArray(candidate?.files) ? candidate.files : [])
        .map(file => typeof file === 'string' ? file : file?.path).filter(Boolean)
      const gateCommand = gateCommandFor(spec, { paths })
      const result = await runCommand(gateCommand, {
        cwd, timeoutMs: Number(spec.timeoutMs) > 0 ? Number(spec.timeoutMs) : timeoutDefault,
        ...(spec.requireOutput ? { requireOutput: spec.requireOutput } : {}),
      })
      const missing = evidenceMissing(spec, result)
      const ok = !result.aborted && !result.timedOut && result.exitCode === 0 && !missing
      const output = result.output ?? ''
      await record(`gate:${name}`, ok ? 'passed' : 'failed',
        `gate ${name}: exit=${result.exitCode ?? 'unknown'}${result.timedOut ? ' timedOut' : ''}${result.aborted ? ' aborted' : ''}${missing ? ` missing evidence: ${spec.requireOutput}` : ''}`,
        output)
    }

    // 2) Method gates (same builtin/enforce rules as the executor, never skipped in enforce mode).
    let methodPlan = { enabled: false, mode: 'enforce', checks: [] }
    try { methodPlan = methodGatePlanOf({ repo: normalized, config: liveConfig, contract }) } catch (error) {
      await record('method:config', 'failed', `方法门禁配置无法解析：${error instanceof Error ? error.message : String(error)}`, '')
    }
    if (methodPlan.enabled) {
      const method = normalized.effectiveMethod ?? resolveEffectiveMethod({ global: liveConfig?.method, repo: normalized.method, specs: normalized.specs })
      const declaredGates = (normalized.gates ?? [])
        .filter(gate => Array.isArray(gate?.acIds) && gate.acIds.length > 0)
        .map(gate => gate.name)
      const gateResults = {}
      for (const item of methodPlan.checks ?? []) {
        let status = 'passed'
        let detail = ''
        let output = ''
        if (item.invalid) {
          status = 'failed'
          detail = `方法门禁配置非法：${item.invalid}`
          output = item.invalid
        } else if (item.kind === 'builtin') {
          const runners = { spec: checkSpec, trace: checkTrace, architecture: checkArchitecture, docs: checkDocs }
          let outcome
          try {
            outcome = await runners[item.key]({ root: resolve(scene.dir), method, gateResults, declaredGates })
          } catch (error) {
            outcome = { ok: false, diagnostics: [{ text: `方法检查 ${item.command} 执行失败：${error instanceof Error ? error.message : String(error)}` }] }
          }
          status = outcome?.ok === false ? 'failed' : 'passed'
          detail = `${item.name}: ${status}${outcome?.skipped ? ' (skipped)' : ''}`
          output = (Array.isArray(outcome?.diagnostics) ? outcome.diagnostics : [])
            .map(diagnostic => typeof diagnostic?.text === 'string' && diagnostic.text ? diagnostic.text
              : `${diagnostic?.file ?? 'live.json'}:${diagnostic?.line ?? 0}: ${diagnostic?.message ?? JSON.stringify(diagnostic)}`).join('\n')
        } else {
          const result = await runCommand(item.command, { cwd: resolve(scene.dir), timeoutMs: timeoutDefault })
          status = !result.aborted && !result.timedOut && result.exitCode === 0 ? 'passed' : 'failed'
          detail = `${item.name}: exit=${result.exitCode ?? 'unknown'}`
          output = result.output ?? ''
        }
        if (status === 'failed' && methodPlan.mode === 'shadow') {
          detail = `shadow: ${detail}`
          status = 'passed'
        }
        await record(item.name ?? `method:${item.key ?? 'check'}`, status, detail, output)
      }
    }

    // 3) Full-scope AC verification against the integration candidate's own commit, never reusing child evidence.
    const acs = Array.isArray(contract?.acs) ? contract.acs : []
    const programAcs = acs.filter(ac => String(ac?.evidence ?? '') !== '人工').map(ac => String(ac?.id ?? '').toUpperCase()).filter(Boolean)
    const manualAcs = acs.filter(ac => String(ac?.evidence ?? '') === '人工').map(ac => String(ac?.id ?? '')).filter(Boolean)
    const verifiers = Array.isArray(normalized?.workflow?.fullVerify) ? normalized.workflow.fullVerify : []
    const declaredByVerifier = new Map()
    for (const verifier of verifiers) {
      const name = String(verifier?.name ?? '').trim()
      const command = String(verifier?.command ?? '').trim()
      if (!name || !command) {
        await record('full:config', 'failed', 'fullVerify 配置不完整：每条命令需要 name 与 command', JSON.stringify(verifier ?? null, null, 2))
        continue
      }
      if (declaredByVerifier.has(name)) {
        await record(`full:${name}`, 'failed', `fullVerify 命令名称重复：${name}`, '')
        continue
      }
      const declared = (Array.isArray(verifier.acIds) ? verifier.acIds : []).map(id => String(id ?? '').toUpperCase()).filter(Boolean)
      const invalid = []
      if (!declared.length) invalid.push('缺少 acIds')
      const unknown = declared.filter(id => !programAcs.includes(id))
      if (unknown.length) invalid.push(`声明了契约外或人工 AC：${unknown.join(', ')}`)
      if (new Set(declared).size !== declared.length) invalid.push('acIds 有重复')
      const cwd = verifier.cwd ? resolve(scene.dir, String(verifier.cwd)) : resolve(scene.dir)
      if (cwd !== resolve(scene.dir) && !cwd.startsWith(`${resolve(scene.dir)}/`)) invalid.push(`cwd 越出验证现场：${verifier.cwd}`)
      if (invalid.length) {
        await record(`full:${name}`, 'failed', `fullVerify ${name} 配置非法：${invalid.join('；')}`, '')
        continue
      }
      declaredByVerifier.set(name, declared)
      if (manualAcs.length) {
        const manualConfig = declared.filter(id => manualAcs.map(value => value.toUpperCase()).includes(id))
        if (manualConfig.length) {
          await record(`full:${name}`, 'failed', `fullVerify ${name} 不能为人工 AC 提供程序证据：${manualConfig.join(', ')}`, '')
          continue
        }
      }
      const result = await runCommand(command, {
        cwd, timeoutMs: Number(verifier.timeoutMs) > 0 ? Number(verifier.timeoutMs) : timeoutDefault,
        env: {
          SUPERAGENT_AC_TARGET: String(candidate.commit ?? ''),
          SUPERAGENT_AC_ENVIRONMENT: String(contract?.environment ?? goal?.env ?? ''),
          SUPERAGENT_AC_DEPLOYMENT_KEY: `integration:${String(candidate.id ?? '')}`,
        },
      })
      const output = result.output ?? ''
      const problems = []
      if (result.aborted) problems.push('命令被停止')
      if (result.timedOut) problems.push('命令超时')
      if (result.exitCode !== 0) problems.push(`退出码 ${result.exitCode ?? '未知'}`)
      const parsed = parseGateAcResults(output)
      if (parsed.error) problems.push(parsed.error)
      const rows = new Map()
      for (const row of parsed.results ?? []) {
        const acId = String(row?.acId ?? '').trim().toUpperCase()
        if (!acId) { problems.push('有结果缺少 acId'); continue }
        if (!declared.includes(acId)) { problems.push(`报告了未声明的 AC ${acId}`); continue }
        if (rows.has(acId)) { problems.push(`对 ${acId} 报告了多条结果`); continue }
        rows.set(acId, String(row?.result ?? '').trim().toLowerCase())
      }
      for (const acId of declared) {
        const value = rows.get(acId)
        if (!value) problems.push(`缺少 ${acId} 的结果`)
        else if (value !== 'passed') problems.push(`${acId} 结果为 ${value}`)
      }
      await record(`full:${name}`, problems.length ? 'failed' : 'passed',
        `fullVerify ${name}: exit=${result.exitCode ?? 'unknown'} ${problems.length ? `问题：${problems.join('；')}` : '全部声明 AC 通过'}`,
        output)
    }
    if (programAcs.length) {
      const covered = new Set([...declaredByVerifier.values()].flat())
      const missing = programAcs.filter(id => !covered.has(id))
      if (!verifiers.length) {
        await record('full:config', 'failed', '原契约程序 AC 没有配置 workflow.fullVerify 全范围验证命令：无法完成独立复验', '')
      } else if (missing.length && verifiers.every(verifier => String(verifier?.name ?? '').trim() && String(verifier?.command ?? '').trim())) {
        await record('full:coverage', 'failed', `fullVerify 未覆盖全部契约 AC：${missing.join(', ')}`, '')
      }
    }
    // Manual ACs must carry a passed verification record bound to this integration candidate itself.
    if (manualAcs.length) {
      const records = (await store.listRecords('verification').catch(() => ({ records: [] }))).records ?? []
      const missingManual = []
      for (const acId of manualAcs) {
        const ok = records.some(recordRecord => {
          if (String(recordRecord?.result ?? '') !== 'passed') return false
          const bound = recordRecord?.candidate
          const boundHere = bound && typeof bound === 'object'
            ? String(bound.id ?? '') === String(candidate.id) && String(bound.commit ?? '') === String(candidate.commit)
            : String(recordRecord?.target ?? '') === String(candidate.commit)
          if (!boundHere) return false
          const list = Array.isArray(recordRecord?.acIds) ? recordRecord.acIds.map(String) : []
          return list.includes(acId) || String(recordRecord?.acId ?? '') === acId
        })
        if (!ok) missingManual.push(acId)
      }
      if (missingManual.length) {
        await record('manual-acs', 'failed', `人工 AC 缺少绑定当前整合候选的通过记录：${missingManual.join(', ')}`, '')
      } else {
        await record('manual-acs', 'passed', `人工 AC 已绑定当前整合候选确认：${manualAcs.join(', ')}`, '')
      }
    }

    // 4) Independent review bound to this integration candidate (kind/id/commit/tree/digest all match).
    let reviewState
    try { reviewState = store.ensureLoaded() } catch { reviewState = {} }
    const nodes = Array.isArray(reviewState?.nodes) ? reviewState.nodes : []
    const reviewNodes = nodes.filter(node => node?.taskRole === 'review-code' && node?.status === 'succeeded' && node?.bindsTarget === true)
    const reviewNode = reviewNodes.find(node => {
      const bound = node?.outputs?.candidate
      return bound && typeof bound === 'object' && bound.kind === 'integration'
        && String(bound.id ?? '') === String(candidate.id)
        && String(bound.commit ?? '') === String(candidate.commit)
        && String(bound.tree ?? '') === String(candidate.tree)
        && String(bound.digest ?? '') === String(candidate.digest)
    })
    if (!reviewNode) {
      await record('review:independent', 'failed',
        '没有绑定当前整合候选（kind=integration 且 id/commit/tree/digest 一致）的独立复核通过记录',
        `candidate=${String(candidate.id)} nodeCount=${reviewNodes.length}`)
    } else {
      const report = String(reviewNode?.outputs?.report ?? '')
      const verdict = reviewVerdictOf(report, {})
      const emitted = reviewNode?.outputs?.review && typeof reviewNode.outputs.review === 'object' ? reviewNode.outputs.review : null
      const problems = []
      if (verdict?.verdict !== 'pass') problems.push(verdict?.reason || `报告的复核结论为 ${verdict?.verdict ?? '缺失'}`)
      if (Array.isArray(verdict?.blocking) && verdict.blocking.length) problems.push(`报告仍有阻塞项：${verdict.blocking.join('；')}`)
      if (!report.trim()) problems.push('复核节点没有报告正文')
      if (emitted) {
        if (String(emitted.verdict ?? '').toLowerCase() !== 'pass') problems.push(`持久化复核结论为 ${emitted.verdict ?? '缺失'}`)
        if (Array.isArray(emitted.blocking) && emitted.blocking.length) problems.push(`持久化复核仍有阻塞项：${emitted.blocking.join('；')}`)
        const dims = emitted?.dimensions && typeof emitted.dimensions === 'object' ? emitted.dimensions : null
        if (dims) {
          const failedDims = Object.entries(dims).filter(([, value]) => {
            const v = typeof value === 'string' ? value.toLowerCase() : String(value?.verdict ?? '').toLowerCase()
            return v !== 'pass' && v !== 'passed' && v !== 'ok'
          }).map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
          if (failedDims.length) problems.push(`复核维度未通过：${failedDims.join('；')}`)
        }
      }
      await record('review:independent', problems.length ? 'failed' : 'passed',
        `独立复核 ${reviewNode.id ?? ''}: ${problems.length ? problems.join('；') : 'verdict=pass 且无阻塞项'}`, report)
    }

    const failed = checks.filter(check => check.status !== 'passed')
    return {
      checks,
      evidenceRefs: [...new Set(evidenceRefs)],
      ...(failed.length ? { status: 'failed', reasonCode: 'integration.combination-failed' } : { status: 'passed' }),
    }
  }

  /**
   * Independent re-verification of one integration candidate in a fresh validation scene, bound only to itself.
   * @param {any} goal
   * @param {{candidateId?: string, requestId?: string, attempt?: string, actor?: any}} [payload]
   */
  async verifyIntegrationCandidate(goal, payload = {}) {
    const store = await this.workflowFor(goal)
    const current = store.ensureLoaded()
    const contract = current.contract
    if (!contract) throw goalError(409, '目标还没有工作流契约', { code: 'goals.workflow-contract-missing' })
    const candidateId = String(payload?.candidateId ?? '').trim()
    const ledger = current.integrations && typeof current.integrations === 'object' ? current.integrations : null
    const items = Array.isArray(ledger?.items) ? ledger.items : []
    const item = items.find(entry => String(entry?.id ?? '') === candidateId)
    if (!item) throw goalError(404, `没有整合候选 ${candidateId}`, { code: 'goals.integration-candidate-unknown', values: { candidateId } })
    if (String(ledger?.currentId ?? '') !== candidateId || item.supersededBy) {
      throw goalError(409, `整合候选 ${candidateId} 已被替代或不再是当前候选（当前 ${ledger?.currentId ?? ''}，替代者 ${item.supersededBy ?? ''}），拒绝复验`, { code: 'goals.integration-candidate-superseded', values: { candidateId, currentId: String(ledger?.currentId ?? ''), supersededBy: String(item.supersededBy ?? '') } })
    }
    const baselineMismatch = item.stale || integrationBaselineMismatch(contract, item)
    if (baselineMismatch) {
      const rejection = goalError(409, `整合候选 ${candidateId} 的基线与当前已批准契约不一致或已过期，拒绝独立复验`, {
        code: 'integration.baseline-drift',
        values: { candidateId, baseline: String(item.baseline ?? item.baseSha ?? ''), contractTarget: String(contract?.target ?? ''), ...(baselineMismatch.childId ? { childId: baselineMismatch.childId } : {}) },
      })
      throw rejection
    }
    const requestKey = String(payload?.requestId ?? '').trim()
    const requestRecordId = requestKey ? `intver-${createHash('sha256').update(requestKey).digest('hex').slice(0, 32)}` : ''
    if (requestRecordId) {
      const existing = await store.getRecord(requestRecordId).catch(() => null)
      if (existing) {
        if (String(existing.requestCandidateId ?? '') !== candidateId) {
          throw goalError(409, `requestId ${requestKey} 已用于不同的整合输入`, { code: 'goals.integration-request-conflict', values: { requestId: requestKey } })
        }
        const fresh = store.ensureLoaded()
        const liveItem = (fresh.integrations?.items ?? []).find(entry => String(entry?.id) === candidateId)
        return { candidate: liveItem ?? item, verification: liveItem?.verification ?? existing.verification ?? {
          status: existing.status, reasonCode: existing.reasonCode, checks: existing.checks,
          evidenceRefs: existing.evidenceRefs, failedChecks: existing.failedChecks,
        }, replayed: true }
      }
    }
    const at = store.now()
    const candidate = item
    const { path: repoPath, raw: repoRaw } = this._integrationRepo(goal)
    const binding = {
      id: candidate.id, digest: candidate.digest, commit: candidate.commit, tree: candidate.tree,
      baseline: candidate.baseline ?? candidate.baseSha ?? '', kind: 'integration',
    }
    const recordIdValue = requestRecordId
      || `intver-${createHash('sha256').update(`${candidate.id}:${candidate.digest}:${at}:${Math.random()}`).digest('hex').slice(0, 32)}`
    let scene = null
    let checks = []
    let evidenceRefs = []
    let reasonCode = null
    const attempt = String(payload?.attempt ?? '').trim() || createHash('sha256').update(`${candidate.id}:${candidate.digest}:${at}`).digest('hex').slice(0, 12)
    const failureCheck = async (id, detail) => {
      const written = await this._writeIntegrationEvidence(candidate, id, `${detail}\n`, '', at)
      return { id, status: 'failed', detail, evidenceRefs: written.ref ? [written.ref] : [] }
    }
    try {
      const driftBefore = await integrationDrift({ repo: repoPath, candidate })
      if (!driftBefore.same) {
        reasonCode = 'integration.drift'
        const reasons = driftBefore.reasons.map(reason => `${reason.object}${reason.childId ? `:${reason.childId}` : ''}:${reason.reason}`).join(', ')
        checks = [await failureCheck('candidate-binding', `复验前候选漂移：${reasons}`)]
      } else {
        scene = await createValidationScene({
          repo: repoPath, candidate, baseDir: join(this.stateDir, 'integration-scenes'),
          ticketId: goal.id, attempt, at,
        })
        const verifier = typeof this.engine?.integrationVerifier === 'function'
          ? this.engine.integrationVerifier.bind(this.engine) : input => this._defaultIntegrationVerifier(input)
        const outcome = await verifier({ goal, candidate, scene, contract, repo: { path: repoPath, raw: repoRaw }, store })
        checks = Array.isArray(outcome?.checks) ? outcome.checks.map((check, index) => ({
          id: String(check?.id ?? `check-${index + 1}`),
          status: String(check?.status ?? 'failed'),
          detail: String(check?.detail ?? '').slice(0, 1000),
          evidenceRefs: Array.isArray(check?.evidenceRefs) ? check.evidenceRefs.map(String) : [],
        })) : []
        evidenceRefs = [...new Set([
          ...(Array.isArray(outcome?.evidenceRefs) ? outcome.evidenceRefs.map(String) : []),
          ...checks.flatMap(check => check.evidenceRefs),
        ])]
        const sceneDrift = await candidateDrift({ cwd: scene.dir, candidate })
        if (!sceneDrift.same) {
          checks = [...checks, await failureCheck('candidate-tree-after', '复验后验证现场与整合候选树不一致')]
        }
        const driftAfter = await integrationDrift({ repo: repoPath, candidate })
        if (!driftAfter.same) {
          const reasons = driftAfter.reasons.map(reason => `${reason.object}${reason.childId ? `:${reason.childId}` : ''}:${reason.reason}`).join(', ')
          checks = [...checks, await failureCheck('candidate-binding-after', `复验后候选漂移：${reasons}`)]
        }
        const passed = checks.length > 0 && checks.every(check => check.status === 'passed')
          && (!outcome?.status || outcome.status === 'passed')
        reasonCode = passed ? null : String(outcome?.reasonCode ?? 'integration.combination-failed')
        if (!checks.length) {
          checks = [await failureCheck('integration-combined', '独立复验没有返回任何检查结果')]
          reasonCode = 'integration.combination-failed'
        }
        if (!passed && reasonCode === 'integration.combination-failed') reasonCode = 'integration.combination-failed'
      }
    } catch (error) {
      checks = [await failureCheck('integration-scene', String(error?.message ?? error).slice(0, 500))]
      reasonCode = String(error?.code ?? 'integration.scene-failed')
    } finally {
      if (scene) await removeValidationScene({ repo: repoPath, dir: scene.dir }).catch(() => {})
    }
    const latestForBaseline = store.ensureLoaded()
    const postBaseline = latestForBaseline.contract?.confirmedAt && latestForBaseline.contract?.target
      ? integrationBaselineMismatch(latestForBaseline.contract, candidate)
      : { baseline: String(candidate.baseline ?? candidate.baseSha ?? ''), contractTarget: '', childId: '' }
    if (postBaseline) {
      const detail = `复验后契约基线已变化：候选基线 ${postBaseline.baseline || '(none)'}，当前契约基线 ${postBaseline.contractTarget || '(unapproved)'}${postBaseline.childId ? `，子候选 ${postBaseline.childId}` : ''}`
      checks = [...checks, await failureCheck('candidate-baseline-after', detail)]
      reasonCode = 'integration.baseline-drift'
    }
    // Never record a failed combination without durable evidence: attach an artifact to any failed check lacking one.
    for (let index = 0; index < checks.length; index += 1) {
      const check = checks[index]
      if (check.status === 'passed' || (Array.isArray(check.evidenceRefs) && check.evidenceRefs.length)) continue
      const written = await this._writeIntegrationEvidence(candidate, `failure-${check.id}`,
        `独立复验失败检查 ${check.id}\n`, String(check.detail ?? ''), at)
      if (written.ref) {
        check.evidenceRefs = [written.ref]
        evidenceRefs = [...new Set([...evidenceRefs, written.ref])]
      }
    }
    if (!evidenceRefs.length && checks.some(check => check.status !== 'passed')) {
      const written = await this._writeIntegrationEvidence(candidate, 'failure-summary', '独立复验失败汇总\n',
        checks.filter(check => check.status !== 'passed').map(check => `${check.id}: ${check.detail}`).join('\n'), at)
      if (written.ref) evidenceRefs = [written.ref]
    } else {
      evidenceRefs = [...new Set([...evidenceRefs, ...checks.flatMap(check => check.evidenceRefs ?? [])])]
    }
    const status = reasonCode ? 'failed' : 'passed'
    const failedChecks = checks.filter(check => check.status !== 'passed').map(check => check.id)
    const verification = {
      status, reasonCode: reasonCode ?? null, checks, evidenceRefs, failedChecks,
      candidate: binding, verifiedAt: at, recordId: recordIdValue,
      independent: true,
    }
    const record = await store.appendRecord(JSON.parse(JSON.stringify({
      id: recordIdValue, kind: 'integration-verification', at,
      candidate: binding, status, reasonCode: reasonCode ?? null, checks,
      evidenceRefs, failedChecks, verification, requestCandidateId: candidateId,
      requestId: requestKey || undefined, actor: payload?.actor ?? null,
    })))
    await store.atomic(next => {
      const prior = next.integrations && typeof next.integrations === 'object' ? next.integrations : { currentId: '', items: [] }
      const list = Array.isArray(prior.items) ? prior.items : []
      const index = list.findIndex(entry => String(entry?.id ?? '') === candidateId)
      if (index === -1) return next
      const freshItem = list[index]
      if (String(prior.currentId ?? '') !== candidateId || freshItem.supersededBy) {
        // Late result for superseded history: archive only, never change current status or grant delivery.
        freshItem.lateVerifications = [...(freshItem.lateVerifications ?? []), { ...verification, archived: true }]
        return next
      }
      list[index] = { ...freshItem, status, verification, verifiedAt: at, lastRecordId: record?.record?.id ?? null }
      next.integrations = { ...prior, items: list }
      next.updatedAt = at
      return next
    })
    await this.refreshWorkflow(goal)
    const fresh = store.ensureLoaded()
    const currentItem = (fresh.integrations?.items ?? []).find(entry => String(entry?.id ?? '') === candidateId) ?? item
    return { candidate: currentItem, verification }
  }

  /**
   * Delivery guard for integration goals: only the current, independently passed integration candidate may be
   * delivered. Rechecks candidate binding, child validity, and git drift before allowing delivery.
   * @param {any} goal
   * @param {{candidate?: any, [key: string]: any}} [delivery]
   */
  async integrationDeliveryHold(goal, delivery = {}) {
    const store = goal?.id ? this.workflowStores?.get(goal.id) : undefined
    if (!store) return null
    const current = store.ensureLoaded()
    const ledger = current?.integrations && typeof current.integrations === 'object' ? current.integrations : null
    if (!ledger) return null
    const items = Array.isArray(ledger.items) ? ledger.items : []
    const currentId = String(ledger.currentId ?? '')
    const currentItem = items.find(entry => String(entry?.id ?? '') === currentId) ?? null
    const candidate = delivery?.candidate
    const reasonI18n = (code, values = {}) => ({ reasonI18n: { code, values },
      reason: code === 'engine.delivery-integration-failed'
        ? '组合检查失败，已拒绝交付；失败证据已保留，修复后请生成新的整合候选重验。'
        : code === 'engine.delivery-integration-drift'
          ? '整合候选或子候选在交付前发生漂移：拒绝交付，请重新生成并独立复验。'
          : code === 'engine.delivery-integration-child-invalid'
            ? '子候选在交付前已失效或不再满足原范围：拒绝交付，请修复后生成新的整合候选重验。'
            : code === 'engine.delivery-integration-superseded'
              ? '整合候选已失效或被替代，只保留为历史，拒绝交付'
              : '当前交付对象不是已独立复验通过且仍匹配的整合候选',
      values })
    if (!currentItem || currentItem.supersededBy || String(currentItem.id) !== currentId) {
      return { ...reasonI18n('engine.delivery-integration-superseded', {
        candidateId: String(candidate?.id ?? ''), currentId }), reason: '整合候选已失效或被替代，拒绝交付' }
    }
    if (!candidate || typeof candidate !== 'object'
      || candidate.kind !== 'integration'
      || candidate.id === undefined || candidate.commit === undefined
      || candidate.tree === undefined || candidate.digest === undefined) {
      if (candidate && typeof candidate === 'object' && (candidate.id !== undefined || candidate.commit !== undefined)) {
        return reasonI18n('engine.delivery-candidate-mismatch', { expected: String(currentItem.id), actual: String(candidate?.id ?? candidate?.commit ?? '') })
      }
      if (currentItem.status === 'failed') return reasonI18n('engine.delivery-integration-failed', {
        candidateId: String(currentItem.id), reasonCode: String(currentItem.verification?.reasonCode ?? ''),
        evidenceRefs: currentItem.verification?.evidenceRefs ?? [],
      })
      return reasonI18n('engine.delivery-integration-unverified', { candidateId: currentId })
    }
    const bindingMismatch = String(candidate.id) !== String(currentItem.id)
      || String(candidate.digest) !== String(currentItem.digest)
      || String(candidate.commit) !== String(currentItem.commit)
      || String(candidate.tree) !== String(currentItem.tree)
    if (bindingMismatch) return reasonI18n('engine.delivery-candidate-mismatch', { expected: String(currentItem.id), actual: String(candidate?.id ?? '') })
    const deliveryBaseline = current?.contract?.confirmedAt ? normalizeIntegrationBaseline(current.contract.target) : ''
    const itemBaseline = normalizeIntegrationBaseline(currentItem.baseline ?? currentItem.baseSha)
    const baselineChild = (Array.isArray(currentItem.children) ? currentItem.children : [])
      .find(child => normalizeIntegrationBaseline(child?.baseSha) !== deliveryBaseline)
    const candidateBaselineDrift = candidate.baseline !== undefined
      && normalizeIntegrationBaseline(candidate.baseline) !== deliveryBaseline
    if (!deliveryBaseline || currentItem.stale || itemBaseline !== deliveryBaseline || baselineChild || candidateBaselineDrift) {
      return reasonI18n('engine.delivery-integration-drift', {
        candidateId: String(currentItem.id),
        reasons: !deliveryBaseline ? 'baseline-unapproved'
          : currentItem.stale ? String(currentItem.staleReason ?? 'stale')
            : itemBaseline !== deliveryBaseline ? `baseline-mismatch:${String(currentItem.baseline ?? currentItem.baseSha ?? '')}!=${String(current?.contract?.target ?? '')}`
              : baselineChild ? `child-baseline-mismatch:${String(baselineChild.id ?? '')}`
                : 'candidate-baseline-mismatch',
      })
    }
    if (currentItem.status === 'failed') return reasonI18n('engine.delivery-integration-failed', {
      candidateId: String(currentItem.id), reasonCode: String(currentItem.verification?.reasonCode ?? ''),
      evidenceRefs: currentItem.verification?.evidenceRefs ?? [],
    })
    if (currentItem.status !== 'passed') return reasonI18n('engine.delivery-integration-unverified', { candidateId: currentItem.id })
    // Re-check every bound child's current verification validity at delivery time.
    const contract = current?.contract ?? null
    const holdRepoPath = this._integrationRepoPathOf(store, current, goal)
    for (const child of Array.isArray(currentItem.children) ? currentItem.children : []) {
      const check = await this._integrationChildCheck(store, child, contract, { repoPath: holdRepoPath })
      if (!check.ok) {
        return reasonI18n('engine.delivery-integration-child-invalid', {
          candidateId: String(currentItem.id), childId: String(child?.id ?? ''), reason: String(check.reason ?? ''),
        })
      }
    }
    // Re-check candidate/child/baseline git objects, digests and trees before publishing.
    let repoPath = ''
    try { repoPath = this._integrationRepo(goal).path } catch (error) {
      return reasonI18n('engine.delivery-integration-drift', {
        candidateId: String(currentItem.id), reasons: `repo-unavailable: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
    const drift = await integrationDrift({ repo: repoPath, candidate: currentItem })
    if (!drift.same) {
      return reasonI18n('engine.delivery-integration-drift', {
        candidateId: String(currentItem.id),
        reasons: drift.reasons.map(reason => `${reason.object}${reason.childId ? `:${reason.childId}` : ''}:${reason.reason}`).join(', '),
      })
    }
    return null
  }

  /**
   * Adopt the acceptance criteria drafted by the requirements node for a goal-local delivery goal. Until the contract
   * is confirmed these rows remain editable by that node; confirmation freezes them and no later adoption is allowed.
   * @param {any} goal @param {any[]} criteria @param {{probe?: any, repo?: any}} [options]
   */
  async adoptGoalLocalCriteria(goal, criteria, { probe = null, repo = undefined } = {}) {
    if (goal?.specs?.goalLocal !== true) return null
    const normalized = normalizeGoalLocalCriteria(criteria)
    if (!normalized) {
      throw goalError(400, '目标专属验收条件格式无效', { code: 'goals.goal-local-criteria-invalid' })
    }
    const store = await this.workflowFor(goal)
    const contract = store.ensureLoaded().contract
    if (!contract?.goalLocal) return null
    const acIds = normalized.map(entry => entry.id)
    if (contract.confirmedAt) {
      const current = (contract.acs ?? []).map(entry => entry.id)
      if (canonicalJson(current) === canonicalJson(acIds)) return this.workflowView(goal)
      throw goalError(409, '契约已确认：目标专属验收条件不能再改写', { code: 'goals.goal-local-contract-confirmed' })
    }
    const digest = goalLocalCriteriaDigest(normalized)
    this.ensureLoaded()
    const live = this.state?.goals?.find(item => item.id === goal.id)
    if (!live?.specs?.goalLocal) throw goalError(404, `未知目标：${goal.id}`, { code: 'goals.goal-unknown', values: { id: goal.id } })
    let sourceRepo = repo
    if (!sourceRepo) {
      try {
        const config = this.engine?.readConfig?.()?.config
        sourceRepo = Array.isArray(config?.repos) ? config.repos.find(entry => entry.id === live.repo) : undefined
      } catch { sourceRepo = undefined }
    }
    const specs = { ...live.specs, acs: normalized, acIds, acCount: acIds.length, digest, path: '目标专属验收条件' }
    const acceptance = String(sourceRepo?.acceptance ?? 'deployed')
    const doneWhen = doneWhenForGoal(live.mode, acIds.length, acceptance, {
      repo: sourceRepo, workflow: true, goalLocal: true, template: live.workflowRef?.template,
    })
    await this.atomic(state => {
      const target = state.goals.find(item => item.id === goal.id)
      if (!target?.specs?.goalLocal) throw goalError(404, `未知目标：${goal.id}`, { code: 'goals.goal-unknown', values: { id: goal.id } })
      const previous = new Map((target.doneWhen ?? []).map(entry => [entry.id, entry]))
      target.specs = specs
      target.doneWhen = doneWhen.map(entry => ({
        ...entry,
        ...(previous.get(entry.id)?.state === 'met' || previous.get(entry.id)?.state === 'unmet'
          ? { state: previous.get(entry.id).state } : {}),
      }))
      target.updatedAt = seconds()
      target.activity = Array.isArray(target.activity) ? target.activity : []
      target.activity.push({ at: target.updatedAt, kind: 'goal-local-criteria',
        text: `协调 Agent 已生成目标专属验收条件（${acIds.length} 条）` })
    })
    const sourceGoal = { ...live, specs }
    const contractSnapshot = canonicalJson(contract)
    const fresh = this.workflowContractOf(sourceGoal, probe, digest, sourceRepo)
    await store.atomic(next => {
      if (canonicalJson(next.contract) !== contractSnapshot) {
        throw goalError(409, '契约或候选正在变化：本次验收条件未生效，请刷新后重试', { code: 'goals.goal-local-criteria-conflict' })
      }
      next.contract = {
        ...next.contract,
        revision: fresh.revision,
        specDigest: digest,
        methodProfile: fresh.methodProfile,
        methodDigest: fresh.methodDigest,
        risk: fresh.risk,
        acs: fresh.acs,
        goalLocal: true,
      }
      return next
    })
    await this.refreshWorkflow(sourceGoal)
    return this.workflowView(sourceGoal)
  }

  /**
   * 自主推进的契约范围确认：只确认当前规格快照与 AC 定义，不伪造被测版本 target。实施/闸门冻结候选后由
   * `bindWorkflowCandidate` 绑定 target。仅在目标显式开启自主推进时由工作流控制器调用；记录落账为程序决定。
   * @param {any} goal @param {{actor?: any, reason?: string, source?: string, requestId?: string,
   *   expectedRevision?: number, expectedTarget?: string, manual?: boolean}} [payload]
   */
  async confirmWorkflowScope(goal, payload = {}) {
    const store = await this.workflowFor(goal)
    const current = store.ensureLoaded()
    const contract = current.contract
    if (!contract) throw goalError(409, '目标还没有工作流契约', { code: 'goals.workflow-contract-missing' })
    const requestKey = String(payload?.requestId ?? '').trim()
    const decisionRequest = requestKey ? {
      expectedRevision: Number(payload.expectedRevision),
      expectedTarget: String(payload.expectedTarget ?? ''),
    } : null
    const scopeDecisionId = requestKey ? `scopereq-${createHash('sha256').update(requestKey).digest('hex').slice(0, 32)}` : recordId('dec')
    if (requestKey) {
      const existing = await store.getRecord(scopeDecisionId).catch(() => null)
      if (existing) {
        if (canonicalJson(existing.request ?? null) !== canonicalJson(decisionRequest)) {
          throw goalError(409, `requestId ${requestKey} 已用于不同的范围确认内容`, { code: 'goals.scope-request-conflict', values: { requestId: requestKey } })
        }
        await this.refreshWorkflow(goal)
        return this.workflowView(goal)
      }
    }
    if (contract.confirmedAt) return this.workflowView(goal)
    if (payload.expectedRevision !== undefined && Number(payload.expectedRevision) !== Number(contract.revision)) {
      await this.staleReject(goal, { inputKind: 'contract-scope', requestId: requestKey,
        payload: { expectedRevision: payload.expectedRevision, expectedTarget: payload.expectedTarget },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(payload.expectedRevision), target: String(payload.expectedTarget ?? '') },
        reasonCode: 'contract-revision-changed' })
      throw goalError(409, `契约修订已变（当前 r${contract.revision}）：请刷新后再确认范围`, { code: 'goals.contract-revision-changed-scope', values: { revision: contract.revision } })
    }
    if (payload.expectedTarget !== undefined && String(payload.expectedTarget ?? '') !== String(contract.target ?? '')) {
      await this.staleReject(goal, { inputKind: 'contract-scope', requestId: requestKey,
        payload: { expectedRevision: payload.expectedRevision, expectedTarget: payload.expectedTarget },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(payload.expectedRevision ?? contract.revision), target: String(payload.expectedTarget ?? '') },
        reasonCode: 'candidate-changed' })
      throw goalError(409, '候选已变：请刷新后重新核对再确认范围', { code: 'goals.candidate-changed-scope' })
    }
    const goalLocal = contract.goalLocal === true
    const probe = goalLocal ? null : this.specsOf(goal)
    if (!goalLocal && (!probe || probe.error || !(Number(probe.acCount) > 0))) {
      throw goalError(409, '自主推进不能确认契约范围：当前规格不可解析或没有 AC', { code: 'goals.contract-scope-spec-missing' })
    }
    const liveDigest = goalLocal ? String(contract.specDigest || goal.specs?.digest || '') : String(probe.digest ?? '')
    if (!goalLocal && String(contract.specDigest ?? '') && this.workflowSpecDrift(contract, probe, liveDigest)) {
      throw goalError(409, '规格已变，自主推进停止：请先重新确认契约范围', { code: 'goals.contract-scope-spec-drift' })
    }
    const specDigest = goalLocal
      ? String(contract.specDigest || goal.specs?.digest || '')
      : String(contract.specDigest ?? '') || liveDigest
    let liveConfig
    try { liveConfig = this.engine?.readConfig?.()?.config } catch { liveConfig = undefined }
    const repo = Array.isArray(liveConfig?.repos)
      ? liveConfig.repos.find(entry => entry.id === goal.repo) : undefined
    const sourceGoal = goalLocal
      ? { ...goal, specs: { ...goal.specs, acs: Array.isArray(goal.specs?.acs) && goal.specs.acs.length ? goal.specs.acs : (contract.acs ?? []) } }
      : goal
    const fresh = this.workflowContractOf(sourceGoal, probe, specDigest, repo)
    if (!Array.isArray(fresh.acs) || !fresh.acs.length) {
      throw goalError(409, '目标范围内没有可确认的 AC', { code: 'goals.contract-scope-no-acs' })
    }
    const contractSnapshot = canonicalJson(contract)
    const at = store.now()
    const decisionId = scopeDecisionId
    const endpoint = repo ? endpointForWorkflow(goal.workflowRef, repo) : contract.endpoint
    const authority = repo ? workflowAuthorityOf({ workflow: repo.workflow }) : contract.authority
    const specRef = goalLocal
      ? await freezeGoalLocalCriteria({ store, goal: sourceGoal, contract: fresh, at })
      : await freezeSpecRef({ store, probe, repo, at })
    const actor = payload.actor ?? { kind: 'program', id: 'goal-autonomy', source: 'autonomy' }
    const manual = payload.manual === true
    await store.appendRecord({
      id: decisionId, kind: 'decision', decision: 'confirm', contractRevision: Number(contract.revision),
      ...(decisionRequest ? { request: decisionRequest,
        requestDigest: currentDecisionContext()?.identity?.contentDigest ?? '' } : {}),
      target: String(contract.target ?? ''), environment: String(contract.environment ?? goal.env ?? ''),
      specDigest, actor, auto: !manual, reason: String(payload.reason ?? (manual ? 'manual-scope-confirm' : 'goal-autonomy')).slice(0, 200), at,
      ...(endpoint ? { endpoint } : {}),
      ...(authority ? { authorityDigest: authority.policyDigest } : {}),
      ...(specRef.commit ? { specCommit: specRef.commit } : {}),
      ...(specRef.files.length ? { specFiles: specRef.files.map(file => file.path) } : {}),
    })
    await store.atomic(next => {
      if (canonicalJson(next.contract) !== contractSnapshot) {
        throw goalError(409, '契约或候选正在变化：本次确认未生效，请刷新后重试', { code: 'goals.confirm-not-applied' })
      }
      next.contract = { ...next.contract, specDigest,
        methodProfile: fresh.methodProfile, methodDigest: fresh.methodDigest, risk: fresh.risk, acs: fresh.acs, specRef,
        ...(fresh.goalLocal ? { goalLocal: true } : {}),
        environment: String(contract.environment ?? goal.env ?? ''),
        confirmedAt: at, confirmationRef: decisionId, confirmedBy: actor,
        ...(endpoint ? { endpoint } : {}),
        ...(authority ? { authority } : {}) }
      next.updatedAt = at
      return next
    })
    await this.addActivity(goal.id, manual
      ? { kind: 'confirm-scope', text: '已独立确认契约范围与 AC 快照' }
      : { kind: 'auto-confirm', text: '自主推进：已确认契约范围与 AC 快照',
        textI18n: { code: 'goals.activity.auto-confirm', values: { revision: String(contract.revision) } } })
    await this.refreshWorkflow(goal)
    return this.workflowView(goal)
  }

  /** 开启/暂停一个工作流目标的自主推进；关闭后人工节点与自动验收立即停止，台账和现场保留。
   * @param {any} goal @param {{enabled?: boolean}} [input] @param {any} [actor] */
  async setAutonomy(goal, { enabled } = {}, actor = null) {
    this.ensureLoaded()
    const on = enabled === true
    let saved
    await this.atomic(state => {
      const live = state.goals.find(item => item.id === goal.id)
      if (!live) throw goalError(404, `未知目标：${goal.id}`, { code: 'goals.goal-unknown', values: { id: goal.id } })
      if (!live.workflowRef) throw goalError(409, '这个目标不是工作流目标', { code: 'goals.goal-not-workflow' })
      if (live.state === 'done') throw goalError(409, '目标已收口：不能再切换自主推进。', { code: 'goals.autonomy-goal-done' })
      const at = seconds()
      live.autonomy = { ...(live.autonomy ?? {}), enabled: on, updatedAt: at,
        ...(on ? { enabledAt: live.autonomy?.enabledAt ?? at, enabledBy: actor ?? null } : { disabledAt: at }) }
      live.updatedAt = at
      live.activity = [...(live.activity ?? []), { at, kind: 'autonomy',
        text: on ? '已开启自主推进：契约/验证/合入验收自动处理，异常仍会停下'
          : '已暂停自主推进：人工节点与自动验收不再自动处理',
        textI18n: on ? { code: 'goals.activity.autonomy-on' } : { code: 'goals.activity.autonomy-off' } }].slice(-ACTIVITY_MAX)
      saved = live
      return live
    })
    return saved
  }

  /**
   * Issue 01/02: explicitly bind or clear a goal's notification chat. Candidates come from the configured
   * `octo.chatRepos` route (chat → repo), and a chat bound to a different repository is rejected. Clearing
   * leaves `goal.chatId` empty so notifications stay off — never fall back to the first watched chat.
   * @param {any} goal @param {{chatId?: string}} [input] @param {any} [config]
   */
  async setNotifyChat(goal, { chatId } = {}, config = null) {
    this.ensureLoaded()
    if (this.get(goal.id).state === 'done') throw goalError(409, '目标已收口：不能再修改通知群。', { code: 'goals.notify-goal-done' })
    const octo = config?.octo && typeof config.octo === 'object' ? config.octo : {}
    const watch = Array.isArray(octo.watchChatIds) ? octo.watchChatIds.filter(id => typeof id === 'string' && id) : []
    const chatRepos = octo.chatRepos && typeof octo.chatRepos === 'object' ? octo.chatRepos : {}
    const next = typeof chatId === 'string' ? chatId.trim() : ''
    if (next) {
      const allowed = watch.includes(next) || Object.hasOwn(chatRepos, next)
      if (!allowed) throw goalError(400, `通知群 ${next} 不在允许通知的群列表中`, { code: 'goals.notify-chat-not-allowed', values: { chatId: next } })
      const mapped = Object.hasOwn(chatRepos, next) ? String(chatRepos[next] ?? '') : ''
      if (mapped && mapped !== String(goal.repo ?? '')) throw goalError(400, `通知群 ${next} 绑定的仓库 ${mapped} 与目标仓库 ${goal.repo} 不一致`, { code: 'goals.notify-repo-mismatch', values: { chatId: next, repo: mapped, expected: String(goal.repo ?? '') } })
    }
    let saved
    await this.atomic(state => {
      const live = state.goals.find(item => item.id === goal.id)
      if (!live) throw goalError(404, `未知目标：${goal.id}`, { code: 'goals.goal-unknown', values: { id: goal.id } })
      const before = typeof live.chatId === 'string' ? live.chatId : ''
      if (before === next) { saved = live; return live }
      const at = seconds()
      if (next) live.chatId = next
      else delete live.chatId
      live.updatedAt = at
      live.activity = [...(live.activity ?? []), { at, kind: 'notify',
        text: next ? `已绑定通知群：${next}` : '已清除通知群：本目标不再发送群通知',
        textI18n: next ? { code: 'goals.activity.notify-bound', values: { chatId: next } }
          : { code: 'goals.activity.notify-cleared' } }].slice(-ACTIVITY_MAX)
      saved = live
      return live
    })
    return saved
  }

  /**
   * T06: bind the candidate a change node froze as the contract's verified target.
   *
   * Deliberately does **not** bump the contract revision: confirming the scope (a decision that reopens every node) and
   * naming which frozen candidate the review/AC/delivery nodes are about are different acts. Without this, a target
   * bound before implementation would never equal the candidate deliveryHold checks, and binding afterwards would
   * reopen the implementation itself.
   * @param {any} goal @param {{candidate?: string, expectedRevision?: number, expectedTarget?: string,
   *   requestId?: string, actor?: any, auto?: boolean, reason?: string}} [payload]
   */
  async bindWorkflowCandidate(goal, payload = {}) {
    const requestId = String(payload?.requestId ?? '').trim()
    return guardDecision({
      stateDir: this.stateDir, goalId: goal?.id, action: 'candidate.bind', requestKey: requestId,
      payload, archive: this.staleArchive, scope: 'goal', source: 'bind-candidate',
      messageId: /** @type {any} */ (payload).messageId, currentVersion: { target: payload.expectedTarget, contractRevision: payload.expectedRevision },
      trustedIdentityFields: TRUSTED_IDENTITY_FIELDS,
      apply: () => this._bindWorkflowCandidateBody(goal, payload),
      replay: existing => this._bindWorkflowCandidateBody(goal, existing?.request ?? payload),
      reconcile: existing => this._reconcileWorkflowDecision(goal, existing, payload),
    })
  }

  async _bindWorkflowCandidateBody(goal, payload = {}) {
    const store = await this.workflowFor(goal)
    const current = store.ensureLoaded()
    const contract = current.contract
    if (!contract) throw goalError(409, '目标还没有工作流契约', { code: 'goals.workflow-contract-missing' })
    if (!contract.confirmedAt) throw goalError(409, '先确认契约范围，再绑定候选', { code: 'goals.bind-needs-confirm' })
    if (Number(payload.expectedRevision) !== Number(contract.revision)) {
      await this.staleReject(goal, { inputKind: 'bind-candidate', requestId: payload.requestId,
        payload: { candidate: payload.candidate },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(payload.expectedRevision), target: payload.expectedTarget ?? contract.target },
        reasonCode: 'contract-revision-changed' })
      throw goalError(409, `契约修订已变（当前 r${contract.revision}）：请刷新后再绑定`, { code: 'goals.contract-revision-changed-bind', values: { revision: contract.revision } })
    }
    if (String(payload.expectedTarget ?? '') !== String(contract.target ?? '')) {
      await this.staleReject(goal, { inputKind: 'bind-candidate', requestId: payload.requestId,
        payload: { candidate: payload.candidate },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(payload.expectedRevision ?? contract.revision), target: String(payload.expectedTarget) },
        reasonCode: 'candidate-changed' })
      throw goalError(409, '候选已变：请刷新后重新核对再绑定', { code: 'goals.candidate-changed-bind' })
    }
    const candidate = String(payload.candidate ?? '').trim()
    if (!/^[0-9a-f]{7,64}$/i.test(candidate)) throw goalError(400, '候选要写提交 SHA', { code: 'goals.candidate-sha-invalid' })
    const requestKey = String(payload.requestId ?? '').trim()
    const decisionId = requestKey ? `bindreq-${createHash('sha256').update(requestKey).digest('hex').slice(0, 32)}` : recordId('dec')
    const decisionRequest = { candidate, expectedRevision: Number(payload.expectedRevision), expectedTarget: String(payload.expectedTarget ?? '') }
    let existingDecision = null
    if (requestKey) {
      existingDecision = await store.getRecord(decisionId).catch(() => null)
      if (existingDecision && canonicalJson(existingDecision.request ?? null) !== canonicalJson(decisionRequest)) {
        throw goalError(409, `requestId ${requestKey} 已用于不同的候选绑定内容`, { code: 'goals.bind-request-conflict', values: { requestId: requestKey } })
      }
    }
    if (String(contract.target ?? '') === candidate) return this.workflowView(goal)
    const at = store.now()
    // 绑定冻结候选只改变“验证哪个提交”，不升契约修订：需求/设计/实施节点的输入不变，不能被重开；
    // review/validate/deliver 等 bindsTarget 节点仍会因 target 变化自然失效重开。
    const revision = Number(contract.revision)
    if (!existingDecision) {
      await store.appendRecord({
        id: decisionId, kind: 'decision', decision: 'bind-candidate', contractRevision: revision,
        target: candidate, previousTarget: contract.target ?? '', request: decisionRequest,
        requestDigest: currentDecisionContext()?.identity?.contentDigest ?? '',
        actor: payload.actor ?? null,
        ...(payload.auto === true ? { auto: true, reason: String(payload.reason ?? 'goal-autonomy').slice(0, 200) } : {}), at,
      })
    }
    await store.atomic(next => {
      const facts = this.workflowInvalidationFacts(goal, next,
        { contractRevision: Number(contract.revision), target: String(contract.target ?? '') },
        { contractRevision: revision, target: candidate }, 'candidate-switched')
      next.invalidations = mergeInvalidations(next.invalidations, facts)
      next.staleOutbox = mergeInvalidations(next.staleOutbox, facts.map(fact => ({ ...fact, delivery: 'pending' })))
      next.contract = { ...next.contract, target: candidate }
      next.updatedAt = at
      return next
    })
    await this.atomic(state => {
      const live = state.goals.find(item => item.id === goal.id)
      if (live) live.workflowRef = { ...live.workflowRef, contractRevision: revision }
    })
    if (payload.auto === true) {
      await this.addActivity(goal.id, { kind: 'auto-bind', text: `自主推进：已绑定候选 ${candidate.slice(0, 12)}`,
        textI18n: { code: 'goals.activity.auto-bind', values: { candidate: candidate.slice(0, 12) } } })
    }
    await this.refreshWorkflow(goal)
    return this.workflowView(goal)
  }

  /**
   * Import one batch of verification records for a workflow goal (M12 `workflow.validation.import`). Missing binding
   * fields are filled from the confirmed contract so a caller cannot assert a different revision/target; one bad entry
   * rejects the whole batch (AC-003) and the same requestId replays without duplicating records.
   * @param {any} goal
   * @param {{records?: any[], inputs?: any[], requestId?: string, attempt?: string, environment?: string,
   *   actor?: {kind?: string, id?: string}, expectedRevision?: number, expectedTarget?: string,
   *   messageId?: string, messageKey?: string}} [payload]
   */
  async importWorkflowValidations(goal, payload = {}) {
    const inputs = Array.isArray(payload?.records) ? payload.records : Array.isArray(payload?.inputs) ? payload.inputs : []
    if (!inputs.length) throw goalError(400, '没有可导入的验证记录', { code: 'goals.validation-import-empty' })
    const requestId = String(payload?.requestId ?? '').trim()
    return guardDecision({
      stateDir: this.stateDir, goalId: goal?.id, action: 'validation.import', requestKey: requestId,
      payload, archive: this.staleArchive, scope: 'goal', source: 'validation-import',
      messageId: /** @type {any} */ (payload).messageId,
      currentVersion: { target: payload?.expectedTarget, contractRevision: payload?.expectedRevision },
      trustedIdentityFields: TRUSTED_IDENTITY_FIELDS,
      apply: () => this._importWorkflowValidationsBody(goal, payload),
      // 已提交请求的重放只核对并返回首次落盘的记录，不再按当前契约修订/候选快照重跑会过期的校验。
      replay: async existing => (await this._replayImportWorkflowValidations(goal, existing?.request ?? payload))
        ?? this._importWorkflowValidationsBody(goal, existing?.request ?? payload),
      reconcile: existing => this._reconcileWorkflowDecision(goal, existing, payload),
      replayCommitted: true,
    })
  }

  /** @param {any} goal @param {any} [payload] */
  async _replayImportWorkflowValidations(goal, payload = {}) {
    const inputs = Array.isArray(payload?.records) ? payload.records : Array.isArray(payload?.inputs) ? payload.inputs : []
    const requestId = String(payload?.requestId ?? '').trim()
    if (!requestId || !inputs.length) return null
    const store = await this.workflowFor(goal)
    const records = []
    for (let index = 0; index < inputs.length; index += 1) {
      const id = `req-${createHash('sha256').update(`${requestId}:${index}`).digest('hex').slice(0, 32)}`
      const record = await store.getRecord(id).catch(() => null)
      if (!record) return null
      // 历史崩溃孤儿：记录原件已在但索引没收到；幂等重放时补回索引，不覆盖原件。
      if (!(store.ensureLoaded().recordRefs ?? []).some(ref => ref?.id === id)) await store.appendRecord(record)
      records.push(record)
    }
    await this.refreshWorkflow(goal)
    return { goal: goal.id, created: 0, records: records.length, total: records.length, workflow: this.workflowView(goal), replayed: true }
  }

  /** @param {any} goal @param {any} [payload] */
  async _importWorkflowValidationsBody(goal, payload = {}) {
    const inputs = Array.isArray(payload.records) ? payload.records : Array.isArray(payload.inputs) ? payload.inputs : []
    if (!inputs.length) throw goalError(400, '没有可导入的验证记录', { code: 'goals.validation-import-empty' })
    const store = await this.workflowFor(goal)
    const contract = store.ensureLoaded().contract
    if (!contract) throw goalError(409, '目标还没有工作流契约', { code: 'goals.workflow-contract-missing' })
    if (!String(contract.target ?? '').trim()) throw goalError(409, '还没有确认目标版本：先确认要验证哪个提交/部署', { code: 'goals.target-required-import' })
    if (Number(payload.expectedRevision) !== Number(contract.revision) || String(payload.expectedTarget ?? '') !== String(contract.target ?? '')) {
      const reasonCode = Number(payload.expectedRevision) !== Number(contract.revision) ? 'contract-revision-changed' : 'candidate-changed'
      const decision = currentDecisionContext()
      const identity = decision?.identity
      await this.staleArchive.append({
        scope: 'goal', goalId: goal.id, target: String(contract.target ?? ''),
        version: { contractRevision: Number(payload.expectedRevision), target: String(payload.expectedTarget ?? '') },
        currentVersion: { contractRevision: Number(contract.revision), target: String(contract.target ?? '') },
        inputKind: 'validation.import', requestId: decision?.requestKey ?? String(payload.requestId ?? ''),
        requestKey: identity?.requestKey ?? String(payload.requestId ?? ''),
        action: identity?.action ?? 'validation.import', contentDigest: identity?.contentDigest ?? '',
        payload: { expectedRevision: payload.expectedRevision, expectedTarget: payload.expectedTarget },
        reasonCode, reason: staleReasonText(reasonCode), source: String(payload.actor?.id ?? 'validation-import'),
        arrivedAt: new Date().toISOString(),
      })
      throw goalError(409, '验证快照已过期（契约修订或被测版本不一致）：请刷新后重新导入', { code: 'goals.validation-import-snapshot-stale' })
    }
    const known = new Map((contract.acs ?? []).map(entry => [String(entry.id).toUpperCase(), entry]))
    const given = value => value !== undefined && value !== null && String(value).trim() !== ''
    // R01/AC-SDLC-003：外部结果必须自带原始被测身份（目标版本、契约修订、规格摘要、AC 定义摘要）。服务端不补齐——
    // 补齐等于允许「没有版本的通过记录」被写进当前候选；受信内部补全只能是另一条显式路径（这里不提供）。
    const gaps = []
    const filled = inputs.map((input, index) => {
      if (!input || typeof input !== 'object') return input
      const missing = ['acDigest', 'contractRevision', 'specDigest', 'target'].filter(key => !given(input[key]))
      if (missing.length) gaps.push(`第 ${index + 1} 条缺 ${missing.join('、')}`)
      const entry = known.get(String(input.acId ?? '').trim().toUpperCase())
      return {
        ...input,
        ...(given(input.environment) || !entry ? {} : { environment: String(contract.environment ?? '') }),
        // M12：记录里留下是谁导入的（worker/工具本身仍是 verifier），不信任调用方自称的实名。
        actor: String(input.actor ?? payload.actor?.id ?? 'local-operator'),
      }
    })
    if (gaps.length) {
      throw goalError(400, `验证记录必须携带被测版本与定义摘要（服务端不会补齐）：${gaps.join('；')}`, { code: 'goals.validation-import-gaps', values: { detail: gaps.join('；') } })
    }
    const staleInputs = []
    for (const [index, input] of filled.entries()) {
      if (!input || typeof input !== 'object') continue
      const acEntry = known.get(String(input.acId ?? '').trim().toUpperCase())
      const stale = Number(input.contractRevision) !== Number(contract.revision)
        || String(input.target ?? '') !== String(contract.target ?? '')
        || (given(input.specDigest) && String(input.specDigest) !== String(contract.specDigest ?? ''))
        || (acEntry && given(input.acDigest) && String(input.acDigest) !== String(acEntry.digest))
      if (!stale) continue
      staleInputs.push({ index, input })
      const reasonCode = Number(input.contractRevision) !== Number(contract.revision) ? 'contract-revision-changed' : 'candidate-changed'
      const requestId = String(payload.requestId ? `${payload.requestId}:${index}`
        : (input.recordId ?? input.id ?? '') || `ver-${staleDigest({ input }).slice(0, 16)}`)
      const decision = currentDecisionContext()
      const identity = decision?.identity
      await this.staleArchive.append({
        scope: 'goal', goalId: goal.id, target: String(input.target ?? ''),
        version: { contractRevision: Number(input.contractRevision), target: String(input.target ?? ''),
          ...(given(input.specDigest) ? { specDigest: String(input.specDigest) } : {}) },
        currentVersion: { contractRevision: Number(contract.revision), target: String(contract.target ?? '') },
        inputKind: 'verification', requestId,
        requestKey: identity?.requestKey ?? String(payload.requestId ?? ''),
        action: identity?.action ?? 'validation.import', contentDigest: identity?.contentDigest ?? '',
        payload: { acId: input.acId, result: input.result, target: input.target, contractRevision: input.contractRevision,
          acDigest: input.acDigest, specDigest: input.specDigest },
        reasonCode, reason: staleReasonText(reasonCode),
        source: String(payload.actor?.id ?? input.actor ?? 'local-operator'), arrivedAt: new Date().toISOString(),
      })
    }
    if (staleInputs.length) {
      const first = staleInputs[0].input
      const revisionMismatch = Number(first.contractRevision) !== Number(contract.revision)
      const message = revisionMismatch
        ? `验证记录契约修订不一致（旧记录 r${first.contractRevision} ≠ 当前 r${contract.revision}）：已归档为 stale，未生效`
        : `验证记录 target 不一致（旧记录 ${String(first.target ?? '')} ≠ 当前 ${String(contract.target ?? '')}）：已归档为 stale，未生效`
      throw goalError(409, message, { code: 'goals.validation-import-stale', values: { revision: contract.revision, target: String(contract.target ?? '') } })
    }
    const localRun = await readLocalUat(store, contract.specDigest)
    const result = await importVerifications(store, {
      inputs: filled, contract, requestId: payload.requestId, attempt: payload.attempt, now: () => store.now(),
      localRun: input => localRun && ({ ...localRun, acDigest: input.acDigest }),
    })
    if (!result.ok) {
      const detail = result.errors.map(error => `${error.index === undefined ? '' : `第 ${error.index + 1} 条 `}${error.field}: ${error.message}`).join('；')
      throw goalError(400, `验证记录未通过校验：${detail}`, { code: 'goals.validation-import-invalid', values: { detail } })
    }
    const updated=await this.refreshWorkflow(goal)
    if (goal.acceptanceOnly && updated && !updated.blocked) {
      const run=await readLocalUat(store,contract.specDigest)
      if (run?.exitConfirmed && run.stoppedAt) {
        await store.atomic(state=>{syncValidation(state,updated);return state})
        await this.refreshWorkflow(goal)
      }
    }
    return { created: result.created, records: result.records.length, workflow: this.workflowView(goal) }
  }

  /**
   * Accept the risk of one failed AC as a separate exception record (M06/AC-008). Hard rules cannot be waived: the
   * refusal names the rule, and the original failure record stays untouched.
   * @param {any} goal
   * @param {{acId?: string, reason?: string, actor?: {kind?: string, id?: string}, expectedRevision?: number,
   *   expectedTarget?: string, expectedFailureDigest?: string, requestId?: string}} [payload]
   * @param {{nonWaivable?: string[]}} [options]
   */
  async decideException(goal, payload = {}, options = {}) {
    const requestId = String(payload?.requestId ?? '').trim()
    return guardDecision({
      stateDir: this.stateDir, goalId: goal?.id, action: 'workflow.exception', requestKey: requestId,
      payload, archive: this.staleArchive, scope: 'goal', source: 'exception',
      messageId: /** @type {any} */ (payload).messageId, currentVersion: { target: payload.expectedTarget, contractRevision: payload.expectedRevision },
      trustedIdentityFields: TRUSTED_IDENTITY_FIELDS,
      apply: () => this._decideExceptionBody(goal, payload, options),
      replay: existing => this._decideExceptionBody(goal, existing?.request ?? payload, options),
      reconcile: existing => this._reconcileWorkflowDecision(goal, existing, payload),
    })
  }

  /** @param {any} goal @param {any} [payload] @param {any} [options] */
  async _decideExceptionBody(goal, payload = {}, { nonWaivable = [] } = {}) {
    const store = await this.workflowFor(goal)
    const contract = store.ensureLoaded().contract
    if (!contract) throw goalError(409, '目标还没有工作流契约', { code: 'goals.workflow-contract-missing' })
    const actor = payload.actor ?? { kind: 'local-operator', id: 'local-operator' }
    const check = validateException({ acId: payload.acId, reason: payload.reason, actor }, contract, { nonWaivable })
    if (!check.ok) {
      throw goalError(409, `不能接受这个例外：${check.errors.map(error => error.message).join('；')}`, { code: 'goals.exception-rejected', values: { detail: check.errors.map(error => error.message).join('；') } })
    }
    if (goal.state === 'done') throw goalError(409, '目标已收口：不能追加风险例外，请开新目标。', { code: 'goals.exception-goal-done' })
    if (Number(payload.expectedRevision) !== Number(contract.revision)
      || String(payload.expectedTarget ?? '') !== String(contract.target ?? '')) {
      const revisionChanged = Number(payload.expectedRevision) !== Number(contract.revision)
      await this.staleReject(goal, { inputKind: 'exception', requestId: payload.requestId,
        payload: { acId: payload.acId, reason: payload.reason, expectedFailureDigest: payload.expectedFailureDigest },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(payload.expectedRevision), target: String(payload.expectedTarget ?? '') },
        reasonCode: revisionChanged ? 'contract-revision-changed' : 'candidate-changed' })
      throw goalError(409, '契约或被测版本已变：请刷新后重新审阅失败记录', { code: 'goals.exception-scene-changed' })
    }
    const workflow = await this.refreshWorkflow(goal)
    const failure = workflow?.acs?.find(ac => String(ac.id).toUpperCase() === String(payload.acId).trim().toUpperCase())
    if (workflow?.contract?.specDrift || failure?.state !== 'failed' || failure?.validity !== 'current'
      || !failure.failureDigest) throw goalError(409, '当前没有可接受例外的有效失败：请刷新验证记录', { code: 'goals.exception-no-failure' })
    if (!payload.expectedFailureDigest || payload.expectedFailureDigest !== failure.failureDigest) {
      throw goalError(409, '失败记录已变或缺少准确失败身份：请刷新后重新审阅并接受例外', { code: 'goals.exception-failure-changed' })
    }
    const entry = contract.acs.find(ac => String(ac.id).toUpperCase() === String(payload.acId).trim().toUpperCase())
    const at = store.now()
    const requestKey = String(payload.requestId ?? '').trim()
    const exceptionId = requestKey ? `excreq-${createHash('sha256').update(requestKey).digest('hex').slice(0, 32)}` : recordId('exc')
    const exceptionRequest = { acId: String(payload.acId ?? ''), reason: String(payload.reason ?? '').trim().slice(0, 1000),
      expectedRevision: Number(payload.expectedRevision), expectedTarget: String(payload.expectedTarget ?? ''),
      expectedFailureDigest: String(payload.expectedFailureDigest ?? ''),
      actor: { kind: String(actor.kind ?? 'local-operator'), id: String(actor.id ?? 'local-operator') } }
    let existingException = null
    if (requestKey) {
      existingException = await store.getRecord(exceptionId).catch(() => null)
      if (existingException && canonicalJson(existingException.request ?? null) !== canonicalJson(exceptionRequest)) {
        throw goalError(409, `requestId ${requestKey} 已用于不同的例外内容`, { code: 'goals.exception-request-conflict', values: { requestId: requestKey } })
      }
      if (existingException) {
        await this.refreshWorkflow(goal)
        return { record: existingException, replayed: true, workflow: this.workflowView(goal) }
      }
    }
    const { record: stored } = await store.appendRecord({
      id: exceptionId, kind: 'exception', request: exceptionRequest,
      requestDigest: currentDecisionContext()?.identity?.contentDigest ?? '',
      acId: entry.id, acDigest: entry.digest, contractRevision: Number(contract.revision),
      specDigest: String(contract.specDigest ?? ''), target: String(contract.target ?? ''),
      environment: String(contract.environment ?? goal.env ?? ''),
      failureDigest: failure.failureDigest, attempt: failure.attempt,
      reason: String(payload.reason).trim().slice(0, 1000),
      actor: { kind: String(actor.kind ?? 'local-operator'), id: String(actor.id ?? 'local-operator') },
      at,
    })
    await this.refreshWorkflow(goal)
    return { record: stored, workflow: this.workflowView(goal) }
  }

  /** Explicit signature for validation-only; archiving and AC verification are separate operations.
   * @param {any} goal @param {any} payload @param {{nonWaivable?: string[]}} [options] */
  async acceptWorkflow(goal, payload = {}, options = {}) {
    const requestId = String(payload?.requestId ?? '').trim()
    return guardDecision({
      stateDir: this.stateDir, goalId: goal?.id, action: 'workflow.accept', requestKey: requestId,
      payload, archive: this.staleArchive, scope: 'goal', source: 'accept',
      messageId: payload.messageId, currentVersion: { target: payload.expectedTarget, contractRevision: payload.expectedRevision },
      conflictMessage: '请求标识已用于不同签收内容',
      trustedIdentityFields: TRUSTED_IDENTITY_FIELDS,
      apply: () => this._acceptWorkflowBody(goal, payload, options),
      replay: existing => this._acceptWorkflowBody(goal, existing?.request ?? payload, options),
      reconcile: existing => this._reconcileWorkflowDecision(goal, existing, payload),
    })
  }

  async _acceptWorkflowBody(goal, payload = {}, { nonWaivable = [] } = {}) {
    const store = await this.workflowFor(goal)
    const state = store.ensureLoaded()
    const requestId = String(payload.requestId ?? '').trim()
    const note = String(payload.note ?? '').trim()
    if (!requestId || requestId.length > 160 || !note) throw goalError(400, '签收须带请求标识和实际核对说明', { code: 'goals.accept-input-required' })
    const actor = payload.actor ?? { kind: 'local-operator', id: 'local-operator' }
    const request = { expectedRevision: payload.expectedRevision, expectedTarget: payload.expectedTarget,
      expectedAcceptanceDigest: payload.expectedAcceptanceDigest, note: note.slice(0, 2000), actor }
    const id = `accept-${createHash('sha256').update(requestId).digest('hex').slice(0, 32)}`
    let existing
    try { existing = await store.getRecord(id) }
    catch { throw goalError(409, '签收决定原件无法解析：请恢复原件并重新核对', { code: 'goals.accept-decision-unparseable' }) }
    if (existing && canonicalJson(existing.request) !== canonicalJson(request)) throw goalError(409, '请求标识已用于不同签收内容', { code: 'goals.accept-request-conflict' })
    const accept = state.nodes.find(node => node.taskRole === 'accept' && node.kind === 'human')
    if (state.status === 'completed' && accept?.decisionRefs?.includes(id)) {
      const receipt = await readAppliedAcceptance(store, state, { evidenceInspector: (ref, record) => this.inspectEvidenceAvailable(ref, record) })
      if (receipt.problem || receipt.record?.id !== id) {
        if (receipt.problem) {
          throw goalError(409, `签收决定原件待核对：${receipt.problem}`, { code: 'goals.accept-receipt-problem', values: { detail: receipt.problem } })
        }
        throw goalError(409, '签收决定原件待核对：回执不一致', { code: 'goals.accept-receipt-mismatch' })
      }
      return { record: receipt.record, replayed: true, workflow: await this.refreshWorkflow(goal) }
    }
    if (goal.state === 'done' || goal.stopped || goal.state === 'queued') throw goalError(409, '目标已收口、停止或仍在排队：不能签收', { code: 'goals.accept-goal-state' })
    if (state.template?.id !== 'validation-only' || !accept) throw goalError(409, '此签收入口只适用于默认验证工作流', { code: 'goals.accept-template-invalid' })
    const contract = state.contract
    if (!contract?.confirmedAt || !contract.target) throw goalError(409, '先确认被测候选版本', { code: 'goals.accept-needs-target' })
    if (Number(payload.expectedRevision) !== Number(contract.revision) || payload.expectedTarget !== contract.target) {
      await this.staleReject(goal, { inputKind: 'accept', requestId,
        payload: { note, expectedAcceptanceDigest: payload.expectedAcceptanceDigest },
        currentVersion: { contractRevision: contract.revision, target: contract.target },
        expected: { contractRevision: Number(payload.expectedRevision ?? contract.revision), target: payload.expectedTarget ?? contract.target },
        reasonCode: Number(payload.expectedRevision) !== Number(contract.revision) ? 'contract-revision-changed' : 'candidate-changed' })
      throw goalError(409, '契约或候选已变：请刷新后重新审阅', { code: 'goals.accept-scene-changed' })
    }
    const view = await this.refreshWorkflow(goal)
    if (view?.readProblem) throw goalError(409, `${view.readProblem}：恢复原件后重新核对再签收`, { code: 'goals.accept-read-problem', values: { detail: view.readProblem } })
    if (!payload.expectedAcceptanceDigest || payload.expectedAcceptanceDigest !== view.acceptanceDigest) {
      throw goalError(409, '验证证据已变：请刷新后重新审阅并签收', { code: 'goals.accept-evidence-changed' })
    }
    if (view.contract.specDrift || !['passed', 'accepted-with-exceptions'].includes(view.outcome)) {
      throw goalError(409, '验证证据尚未收口或规格已变：不能签收', { code: 'goals.accept-evidence-unsettled' })
    }
    const hard = new Set(nonWaivable.map(value => String(value).toUpperCase()))
    if (view.acs.some(ac => ac.excepted && hard.has(ac.id))) throw goalError(409, '当前硬规则不可豁免：不能沿用旧例外签收', { code: 'goals.accept-hard-rule-not-exemptible' })
    const verification = await store.listRecords('verification'), exceptions = await store.listRecords('exception')
    const evidence = [...verification.records, ...exceptions.records]
    const digest = acceptanceSnapshotOf(contract, evidence.map(row => ({ id: row.id, kind: row.kind, digest: recordDigest(row) })))
    if (digest !== view.acceptanceDigest) throw goalError(409, '验证证据正在变化：请刷新后再签收', { code: 'goals.accept-evidence-changing' })
    const { record } = await store.commitRecord(existing ?? { id, kind: 'decision', decision: 'accept', request,
      actor, target: contract.target, contractRevision: contract.revision, acceptanceDigest: digest, at: store.now() },
    async (next, decisionRecord) => {
      if (acceptanceSnapshotOf(next.contract, next.recordRefs) !== digest) throw goalError(409, '契约或证据已变：签收未生效', { code: 'goals.accept-not-applied' })
      if (existing) {
        const original = await store.getRecord(id).catch(() => null)
        if (!original || recordDigest(original) !== recordDigest(decisionRecord)) {
          throw goalError(409, '签收决定原件已变或缺失：签收未生效', { code: 'goals.accept-original-changed' })
        }
      }
      const [currentVerification, currentExceptions] = await Promise.all([store.listRecords('verification'), store.listRecords('exception')])
      if (currentVerification.unreadable.length || currentExceptions.unreadable.length) {
        throw goalError(409, '验证原件缺失、不可读或与固定摘要不符：签收未生效', { code: 'goals.accept-original-invalid' })
      }
      const currentEvidence = [...currentVerification.records, ...currentExceptions.records]
      if (acceptanceSnapshotOf(next.contract, currentEvidence.map(row => ({ id: row.id, kind: row.kind, digest: recordDigest(row) }))) !== digest) {
        throw goalError(409, '验证证据原件已变：签收未生效', { code: 'goals.accept-evidence-original-changed' })
      }
      const node = next.nodes.find(item => item.id === accept.id)
      if (next.nodes.some(item => item.id !== node.id && item.status !== 'succeeded')
        || !(node.dependsOn ?? []).every(dep => next.nodes.find(item => item.id === dep)?.status === 'succeeded')) {
        throw goalError(409, '上游证据检查尚未完成：不能签收', { code: 'goals.accept-upstream-pending' })
      }
      const localRun = await readLocalUat(store, next.contract.specDigest)
      const checked = evaluateAcs({ contract: next.contract, records: currentVerification.records, exceptions: currentExceptions.records,
        localRun: record => localRun && ({ ...localRun, acDigest: record.acDigest }),
        target: next.contract.target, evidenceAvailable: (ref, row) => this.evidenceAvailable(ref, row),
        evidenceInspect: (ref, row) => this.inspectEvidenceAvailable(ref, row) })
      const invalidEvidence = checked.results.flatMap(result => (result.evidenceProblems ?? []).map(problem => ({ acId: result.acId, ...problem })))
      if (invalidEvidence.length) {
        const first = invalidEvidence[0]
        const detail = `${first.acId}: ${first.reasonCode}`
        throw goalError(409, `证据原件缺失、不可读、被截断或与绑定不符：签收未生效（${detail}）`, { code: 'goals.accept-evidence-original-invalid', values: { detail }, evidenceProblems: invalidEvidence })
      }
      if (!['passed', 'accepted-with-exceptions'].includes(checked.outcome)) throw goalError(409, '证据不可读或结论已失效：签收未生效', { code: 'goals.accept-outcome-invalid' })
      Object.assign(node, { status: 'succeeded', outputDigest: digest, decisionRefs: [id], lastError: null,
        outputs: { endpoint: 'report-delivered', acceptanceDigest: digest, decisionRef: id }, summary: request.note })
      next.status = 'completed'; next.endpoint = 'report-delivered'; next.outcome = checked.outcome
      next.acceptance = { decisionRef: id, acceptanceDigest: digest, actor, at: decisionRecord.at }
      return decisionRecord
    })
    await this.atomic(next => {
      const live = next.goals.find(item => item.id === goal.id)
      if (live) {
        const at = seconds()
        Object.assign(live, { state: 'done', phase: 'verdict', endpoint: 'report-delivered', updatedAt: at })
        live.doneWhen = (live.doneWhen ?? []).map(entry => entry.id === 'uat_deployed_ok'
          ? { ...entry, state: 'met', label: '验证报告已签收', detail: '本次声明终点为报告签收，未声明合并或部署' }
          : entry.id === 'all_acs_verified' ? { ...entry, state: 'met' } : entry)
        live.activity = [...(live.activity ?? []), { at, kind: 'verdict', text: '验证报告已签收，未声明合并或部署' }].slice(-ACTIVITY_MAX)
      }
    })
    return { record, replayed: false, workflow: await this.refreshWorkflow(this.get(goal.id)) }
  }

  /**
   * One convergence tick. Links this goal's Tickets, advances the round, records accepted AC evidence and dedupes
   * failures into issues; promotes a queued goal once the repository's loop goal is no longer active. Never throws and
   * persists only when something changed.
   */
  async tick(ctx = {}) {
    if (!this.state) return { skipped: 'not-loaded' }
    try {
      const config = ctx.config ?? {}
      const now = Number.isFinite(ctx.now) ? ctx.now : seconds()
      const tickets = Array.isArray(ctx.tickets) ? ctx.tickets : Object.values(ctx.tickets ?? {})
      const deployments = Array.isArray(ctx.deployments) ? ctx.deployments : []
      await this.refreshSpecs(config)
      let workflowChanged = false
      // External workflow work never holds the root queue: stop/correction must remain available while it waits.
      for (const goal of this.state.goals.filter(item => item.workflowRef)) {
        if (goal.state === 'done' || goal.state === 'queued' || goal.stopped) {
          // Completed goals still recheck artifact availability, but need not re-read every immutable record file.
          // Re-evaluate from the authoritative record snapshot; only read the ledger when no snapshot exists yet.
          if (this.workflowSnapshots.has(goal.id) && this.workflowRecords.has(goal.id)) {
            try {
              await this.refreshWorkflow(goal, { snapshotOnly: true, recordSnapshot: this.workflowRecords.get(goal.id) })
            } catch (error) { this.log(`workflow ${goal.id} read model unavailable: ${error?.message ?? error}`) }
          } else {
            try { await this.workflowValidationSnapshot(goal) }
            catch (error) { this.log(`workflow ${goal.id} read model unavailable: ${error?.message ?? error}`) }
          }
          continue
        }
        this.linked.set(goal.id, tickets.filter(ticket => ticket?.goalId === goal.id))
        const revision = Number(goal.workflowRef.contractRevision)
        const store = await this.workflowFor(goal)
        const view = await this.refreshWorkflow(goal)
        if (this.engine) {
          try { await advanceWorkflow({ engine: this.engine, goal, store, view, log: this.log }) }
          catch (error) { this.log(`workflow ${goal.id} advance failed: ${error?.message ?? error}`) }
        }
        const ledger = store.ensureLoaded()
        if (ledger.status === 'completed') {
          const endpoint = String(ledger.endpoint ?? 'completed')
          const completed = await this.atomic(state => {
            const live = state.goals.find(item => item.id === goal.id)
            if (!live || live.state === 'done' || live.state === 'queued' || live.stopped
              || Number(live.workflowRef?.contractRevision) !== revision) return false
            const at = seconds()
            Object.assign(live, { state: 'done', phase: 'verdict', endpoint, updatedAt: at })
            live.activity = [...(live.activity ?? []), { at, kind: 'verdict',
              text: `目标完成：工作流终点 ${endpoint}` }].slice(-ACTIVITY_MAX)
            return true
          }, { persistIf: result => result })
          workflowChanged ||= completed
          await this.refreshWorkflow(goal)
          if (completed) this.log(`workflow ${goal.id}: ledger completed at ${endpoint}; goal marked done`)
        }
      }
      // The legacy state machine and queue promotions are synchronous metadata work inside one root transaction.
      const legacy = await this.atomic(() => {
        let changed = false
        for (const goal of this.state.goals) {
          if (goal.workflowRef || goal.state === 'done' || goal.state === 'queued' || goal.stopped) continue
          const linked = tickets.filter(ticket => ticket?.goalId === goal.id)
          this.linked.set(goal.id, linked)
          const at = seconds()
          const push = (kind, text, ref, textI18n) => {
            goal.activity = [...(goal.activity ?? []), { at, kind, text, ...(ref ? { ref } : {}),
              ...(textI18n ? { textI18n } : {}) }].slice(-ACTIVITY_MAX)
            changed = true
          }
          const seenRefs = new Set((goal.activity ?? []).map(entry => entry.ref).filter(Boolean))

          // §13.3 self-bootstrap convergence: once the repository's AC table parses, the SAME goal turns into a loop goal
          // (the merged spec MR is what the probe observes). No second goal, no re-numbering, round 1 starts here.
          // A phase-bootstrap goal may already be `loop` (a queued goal promoted by hand, or a delivery→loop switch whose
          // table appeared afterwards). The transition is the same for both: once the table parses, testing at round 1.
          if (goal.phase === 'bootstrap') {
            const probe = this.specsOf(goal)
            // What starts convergence is "the table parses and has AC", not "the table is exemplary": the 5-AC and
            // one-manual-AC rules are advisory gaps shown next to the sheet, and a small change legitimately needs three
            // ACs. Gate on those and a ten-line spec would leave its goal in bootstrap forever.
            if (probe && !probe.error && probe.acCount > 0) {
              const wasDelivery = goal.mode === 'delivery'
              goal.mode = 'loop'
              goal.phase = 'testing'
              goal.round = 1
              goal.specs = { path: probe.specsPath, digest: probe.digest, acCount: probe.acCount,
                acIds: scopeAcs(probe, goal.scope).map(ac => ac.id) }
              const tickRepo = repoById(config, goal.repo)
              goal.doneWhen = doneWhenForGoal('loop', probe.acCount, String(tickRepo?.acceptance ?? 'deployed'),
                { repo: tickRepo, workflow: Boolean(tickRepo?.workflow?.enabled) })
              push('spec-merged', wasDelivery
                ? `用例规格已合入（${probe.acCount} 条 AC）：转为收敛目标，第 1 轮开始`
                : `用例规格已就绪（${probe.acCount} 条 AC）：进入收敛第 1 轮`, undefined,
              wasDelivery
                ? { code: 'goals.activity.spec-merged', values: { count: probe.acCount } }
                : { code: 'goals.activity.spec-ready-round', values: { count: probe.acCount } })
              // 自举完成后的同一目标要接上工作流（若仓库启用了工作流）：先记下待挂接，离开根事务后再初始化台账。
              const specRepo = repoById(config, goal.repo)
              if (specRepo?.workflow?.enabled && probe.acCount > 0) {
                goal.workflowAttachPending = { template: specRepo.workflow.template ?? 'validation-only', at }
                changed = true
              }
            }
          }
          // The AC table can be edited between rounds (contract §5.4 keeps its digest on the goal). Without this, the
          // totals move silently and nobody learns the thing being verified changed; record it and adopt the new digest.
          if (!bootstrappingNow(goal)) {
            const probe = this.specsOf(goal)
            if (goal.specs?.digest && probe?.digest && probe.digest !== goal.specs.digest) {
              goal.specs = { path: probe.specsPath ?? goal.specs.path, digest: probe.digest,
                acCount: probe.acCount ?? goal.specs.acCount, acIds: goal.specs.acIds ?? [] }
              push('spec-changed', `用例规格已更新（${probe.acCount ?? 0} 条 AC）：按新表继续本轮验收`, undefined,
                { code: 'goals.activity.spec-changed', values: { count: probe.acCount ?? 0 } })
            }
          }
          // Round: one past the highest round any linked Ticket reported, capped by the hard limit. Delivery bootstrap is
          // not a round (§13.3: 第 0 轮 · 规格自举) — the spec MR turning the same goal into a loop goal starts round 1.
          const bootstrapping = bootstrappingNow(goal)
          // A round advances when its Tickets stopped moving — landed or failed. Counting failed attempts matters: the
          // round limit is what stops a goal from spinning forever. Tickets are stamped with their round at injection
          // (nothing else wrote `ticket.round` before, so rounds never advanced past 1).
          const maxSeen = linked.reduce((max, ticket) => (ROUND_SETTLED.has(ticket?.status)
            ? Math.max(max, Number(ticket?.round) || 0) : max), 0)
          // A round ends when every Ticket stamped with it has settled, not when the first one does: advancing on the first
          // merge made a two-Ticket round show 第 2 轮 while the second Ticket was still running (and the next Ticket
          // created under the new number).
          const batch = linked.filter(ticket => Number(ticket?.round) === goal.round)
          const batchDone = batch.length > 0 && batch.every(ticket => ROUND_SETTLED.has(ticket?.status))
          const nextRound = bootstrapping ? Math.max(0, maxSeen)
            : batchDone ? Math.max(maxSeen, goal.round) + 1
              : Math.max(1, goal.round || 0)
          // Only round and Ticket limits can block a goal. A legacy token block clears on this tick.
          const roundLimitHit = !bootstrapping && maxSeen + 1 > goal.maxRounds
          // §13.8「每轮工单上限」is per round: counting every Ticket the goal ever opened blocked round 2 because round 1
          // had already used the budget, even when the current round had room.
          const ticketLimitHit = !bootstrapping
            && linked.filter(ticket => ticket?.id && Number(ticket?.round) === goal.round).length >= goal.maxTickets
          const blockedFor = roundLimitHit ? 'rounds' : ticketLimitHit ? 'tickets' : ''
          if (!blockedFor && goal.state === 'blocked' && goal.blockReason) {
            goal.state = 'active'
            goal.blockReason = ''
            // A later block of the same kind is a new event and must reach the group again (§13.6), so the marker that
            // says「已通知」 goes away with the block it described.
            clearBlockNotice(goal)
            push('unblock', '上限已放宽：目标恢复进行。', undefined, { code: 'goals.activity.unblocked' })
          }
          if (roundLimitHit) {
            // Do not rewind the round: lowering `maxRounds` below the round the goal already reached used to rewrite
            // `goal.round` to the new cap, making the ledger claim fewer rounds than the Tickets had reported. Only a
            // change of block reason is a new event worth a line.
            if (goal.state !== 'blocked' || goal.blockReason !== 'rounds') {
              goal.state = 'blocked'
              goal.blockReason = 'rounds'
              push('round-limit', `达到轮次硬上限（${goal.maxRounds} 轮）`, undefined,
                { code: 'goals.activity.round-limit', values: { max: goal.maxRounds } })
            }
          } else if (ticketLimitHit) {
            // §13.1/§7: the Ticket cap is a hard limit too. Without this it was only ever a number printed on the
            // confirmation card, and a goal could keep opening Tickets until the round limit happened to hit first.
            if (goal.state !== 'blocked' || goal.blockReason !== 'tickets') {
              goal.state = 'blocked'
              goal.blockReason = 'tickets'
              push('ticket-limit', `达到工单硬上限（${goal.maxTickets} 张）`, undefined,
                { code: 'goals.activity.ticket-limit', values: { max: goal.maxTickets } })
            }
          } else if (nextRound > goal.round) {
            goal.round = nextRound
            changed = true
          }

          for (const ticket of linked) {
            if (!ticket?.id || seenRefs.has(ticket.id)) continue
            seenRefs.add(ticket.id)
            push('ticket', `工单 ${ticket.id} 已关联`, ticket.id,
              { code: 'goals.activity.ticket', values: { ticket: ticket.id } })
            const accepted = ticket.links?.acceptance?.ok === true
            if (accepted) {
              const acs = this.acsOf(goal)
              // A later Ticket that passes the ACs an earlier failure named closes that issue. Matching on the failure's
              // own title/body only ever closed a duplicate of the same sentence — a repair Ticket is worded differently
              // by definition, so every failure used to stay「现象」forever and the count kept growing.
              const covered = new Set(acIdsOf(ticket, acs).filter(acId => acs.find(ac => ac.id === acId)?.evidence !== '人工'))
              const closed = (goal.issues ?? []).filter(issue => issue.ticket !== ticket.id
                && issue.state !== ticket.status
                && Array.isArray(issue.acIds) && issue.acIds.length
                && issue.acIds.every(acId => covered.has(acId)))
              if (closed.length) {
                goal.issues = (goal.issues ?? []).map(issue => (closed.includes(issue) ? { ...issue, state: ticket.status } : issue))
                changed = true
              }
              // §5.2: an AC whose evidence type is 人工 is settled by a person, never by a Ticket. Without this filter a
              // ticket that merely mentions the AC would satisfy it and the human queue would silently lose the row.
              const ids = acIdsOf(ticket, acs).filter(acId => acs.find(ac => ac.id === acId)?.evidence !== '人工')
              for (const acId of ids) {
                if (goal.acResults?.[acId] !== 'passed') {
                  goal.acResults = { ...(goal.acResults ?? {}), [acId]: 'passed' }
                  changed = true
                }
                // §5.4 keeps evidence per AC, not just a verdict: a pass has to say which Ticket carried it. Without
                // this the cockpit shows "通过" with nothing behind it, and nobody can re-check the judge later.
                const source = { kind: 'ticket', ticket: ticket.id, at: ticket.updatedAt ?? null }
                const previous = goal.acSources?.[acId]
                if (!previous || previous.ticket !== source.ticket || previous.kind !== source.kind) {
                  goal.acSources = { ...(goal.acSources ?? {}), [acId]: source }
                  changed = true
                }
              }
            } else if (ticketStage(ticket.status) === 'failed') {
              const acs = this.acsOf(goal)
              // AC-025：环境/外部故障不是“这条 AC 失败”。它不降级通过结论、也不进入代码修复；同一现象（同标题正文）
              // 复用同一条 finding，只累计出现次数。只有代码缺陷才按回归处理并进入 fixing。
              const latestRun = (Array.isArray(ctx.runs) ? ctx.runs : [])
                .filter(run => run?.ticketId === ticket.id)
                .sort((left, right) => String(left.startedAt ?? '').localeCompare(String(right.startedAt ?? '')))
                .at(-1)
              const category = findingCategoryOfRun(latestRun, ticket)
              if (category === 'code-defect') {
                // A failed Ticket is a regression for the ACs it names: leaving them `passed` from an earlier round would
                // let a goal converge on evidence that no longer holds (nothing else ever downgrades an AC). 人工 ACs stay
                // with their person here too.
                for (const acId of acIdsOf(ticket, acs).filter(acId => acs.find(ac => ac.id === acId)?.evidence !== '人工')) {
                  if (goal.acResults?.[acId] === 'passed') {
                    goal.acResults = { ...(goal.acResults ?? {}), [acId]: 'failed' }
                    goal.acSources = { ...(goal.acSources ?? {}), [acId]: { kind: 'ticket', ticket: ticket.id, at: ticket.updatedAt ?? null } }
                    changed = true
                  }
                }
                if (goal.phase !== 'fixing') { goal.phase = 'fixing'; changed = true }
              }
              const fingerprint = fingerprintOf(`${ticket.title ?? ''}\n${ticket.body ?? ''}`)
              const existing = (goal.issues ?? []).find(issue => issue.fingerprint === fingerprint)
              if (existing) {
                const occurrences = Number(existing.occurrences ?? 1) + (existing.ticket === ticket.id ? 0 : 1)
                if (existing.state !== ticket.status || existing.category !== category || existing.occurrences !== occurrences) {
                  existing.state = ticket.status
                  existing.category = category
                  existing.occurrences = occurrences
                  changed = true
                }
              } else {
                goal.issues = [...(goal.issues ?? []), { fingerprint, acIds: acIdsOf(ticket, acs), ticket: ticket.id,
                  state: ticket.status, category, occurrences: 1 }]
                changed = true
              }
            }
          }

          const setCondition = (id, state) => {
            const entry = (goal.doneWhen ?? []).find(item => item.id === id)
            if (entry && entry.state !== state) { entry.state = state; changed = true }
          }

          // Terminal evidence follows the repository's acceptance mode (§5.1): a `merged` repo settles on the MR merge,
          // a `deployed` repo only on a successful deploy job for that MR's merge commit. A human accept settles either.
          // A goal still bootstrapping its spec (or whose AC table currently fails to parse) cannot be closed by a
          // merged drafting ticket: its delivery condition describes the goal's own delivery, not the spec-drafting
          // work, and a broken table with 0 ACs is not "no AC contract" — it is an unresolved spec.
          const repo = repoById(config, goal.repo)
          const evidenceOf = ticket => {
            const record = deployments.find(item => item?.ticket === ticket.id) ?? {}
            return { accepted: record.accepted === true || ticket.links?.acceptance?.ok === true,
              state: record.state || String(ticket.status ?? ''),
              deployStatus: record.deployStatus ?? '', matchesHead: record.matchesHead === true }
          }
          const probeNow = this.specsOf(goal)
          const specUnparseable = Boolean(probeNow?.error)
          const canSettle = !bootstrapping && !specUnparseable
          const terminal = canSettle ? linked.find(ticket => terminalOf(evidenceOf(ticket), repo)) : undefined
          if (terminal) {
            setCondition('uat_deployed_ok', 'met')
            const evidence = evidenceOf(terminal)
            if (!seenRefs.has(`deploy:${terminal.id}`)) {
              seenRefs.add(`deploy:${terminal.id}`)
              push('deploy', `验收通过（${evidence.accepted ? '人工验收' : evidence.state}）`, terminal.id,
                evidence.accepted ? { code: 'goals.activity.deploy-accepted' }
                  : { code: 'goals.activity.deploy', values: { state: evidence.state } })
            }
          }

          // §13.1 names seven phases; without this the board could only ever light testing/fixing/verdict. A round whose
          // work is pushed — or merged, on a repository that only settles after deploy — is waiting on that deploy.
          const deployPending = repo?.acceptance === 'merged' ? [] : ['merged']
          const awaitingDeploy = linked.some(ticket => [...deployPending, 'ready', 'pushed', 'ci-pending']
            .includes(String(ticket?.status ?? '')))
          if (goal.mode === 'loop' && goal.phase !== 'verdict' && goal.phase !== 'fixing') {
            const nextPhase = awaitingDeploy ? 'waiting-deploy' : 'testing'
            if (goal.phase !== nextPhase) { goal.phase = nextPhase; changed = true }
          }

          const acs = this.acsOf(goal)
          const allPassed = acs.length > 0 && acs.every(ac => goal.acResults?.[ac.id] === 'passed')
          if (acs.length && goal.mode !== 'delivery') {
            const anyFailed = acs.some(ac => goal.acResults?.[ac.id] === 'failed')
            setCondition('all_acs_verified', allPassed ? 'met' : anyFailed ? 'unmet' : 'waiting')
          }
          // Acceptance already landed but the range is not fully verified yet (manual ACs waiting, some ACs still unmet):
          // that is verifying, not verdict. Verdict means there is nothing left to check.
          if (terminal && goal.phase !== 'verdict') {
            const nextPhase = goal.mode === 'delivery' || allPassed ? 'verdict' : 'verifying'
            if (goal.phase !== nextPhase) { goal.phase = nextPhase; changed = true }
          }

          // Done is a verdict over evidence, not a claim: every condition met (a delivery goal has no AC condition).
          // Bootstrap/spec-parse-error goals do not settle here: their drafting ticket is not the goal's own delivery.
          const metAll = canSettle && (goal.doneWhen ?? []).every(entry =>
            entry.id === 'all_acs_verified' ? goal.mode === 'delivery' || entry.state === 'met' : entry.state === 'met')
          if (metAll && goal.state !== 'done') {
            goal.state = 'done'
            goal.phase = 'verdict'
            changed = true
            const deliveryVerdict = goal.mode === 'delivery' || acs.length === 0
            push('verdict',
              deliveryVerdict ? '目标完成：交付已验收（交付型：按合并+部署判定）' : '目标完成：验收通过且范围内 AC 都有通过证据',
              undefined, deliveryVerdict
                ? { code: 'goals.activity.verdict-delivery' }
                : { code: 'goals.activity.verdict' })
          }
          if (changed) goal.updatedAt = at
        }

        // Promote queued goals in creation order once the repository has no active loop goal left.
        for (const goal of this.state.goals) {
          if (goal.state !== 'queued' || goal.stopped) continue
          const blocking = this.state.goals.find(other => other !== goal && other.repo === goal.repo
            && other.state === 'active' && other.mode === 'loop' && !other.stopped)
          if (blocking) continue
          goal.state = 'active'
          goal.phase = goal.specs?.acCount > 0 ? 'testing' : 'bootstrap'
          // A resumed goal requeued by setRange/resume keeps the round it already ran; only a fresh queue entry starts
          // at 1. Rewinding here made「排到它之后」look like the goal had never run.
          if (goal.phase !== 'bootstrap' && goal.mode === 'loop' && !(Number(goal.round) > 0)) goal.round = 1
          goal.updatedAt = seconds()
          clearBlockNotice(goal)
          goal.activity = [...(goal.activity ?? []), { at: seconds(), kind: 'open', text: '排在前面的目标已结束，本目标开始',
            textI18n: { code: 'goals.activity.promoted' } }].slice(-ACTIVITY_MAX)
          changed = true
        }
        return { changed, goals: this.state.goals.length }
      }, { persistIf: result => result.changed })
      // 自举转工作流：规格合入后同一目标挂上台账。台账初始化在根事务之外完成，失败时保留 pending 下轮重试。
      for (const goal of this.state.goals.filter(item => item.workflowAttachPending && !item.workflowRef
        && item.state !== 'done' && !item.stopped)) {
        const repo = repoById(config, goal.repo)
        if (!repo?.workflow?.enabled) continue
        const probe = this.specsOf(goal)
        if (!probe || probe.error || !(Number(probe.acCount) > 0)) continue
        const template = String(goal.workflowAttachPending.template ?? repo.workflow.template ?? 'validation-only')
        try {
          templateOf(template)
          await this.initWorkflowGoal({ ...goal, workflowRef: { template, contractRevision: 1 } }, { probe, repo })
          await this.atomic(state => {
            const live = state.goals.find(item => item.id === goal.id)
            if (!live || live.workflowRef) return false
            const at = seconds()
            live.workflowRef = { template, contractRevision: 1 }
            delete live.workflowAttachPending
            live.updatedAt = at
            live.activity = [...(live.activity ?? []), { at, kind: 'workflow-attach',
              text: '自举完成：已接入工作流，按契约节点继续',
              textI18n: { code: 'goals.activity.workflow-attached' } }].slice(-ACTIVITY_MAX)
            return true
          }, { persistIf: result => result })
          workflowChanged = true
        } catch (error) {
          this.log(`goal ${goal.id}: workflow attach failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return { changed: workflowChanged || legacy.changed, goals: legacy.goals }
    } catch (error) {
      this.log(`goal tick failed: ${error instanceof Error ? error.message : String(error)}`)
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * The read model the cockpit renders. Field names are the frozen contract (docs/reference/goal-contract.md); nothing here writes.
   */
  project(goal, ctx = {}) {
    const config = ctx.config ?? {}
    const nowMs = projectNowMs(ctx)
    const repo = repoById(config, goal.repo)
    const probe = this.specsOf(goal)
    const acs = this.acsOf(goal)
    const goalLocal = goal?.specs?.goalLocal === true
    const legacyDeliveryNoScope = !goalLocal && goal.mode === 'delivery'
      && !(Array.isArray(goal.scope) && goal.scope.length)
      && !(Array.isArray(goal.specs?.acIds) && goal.specs.acIds.length)
    // P1-3: a workflow goal's AC verdict lives in its ledger (M01 forbids the old tick from writing `acResults`). Read
    // that projection back into the same rows so the header, conditions and human queue don't claim「0/N」on a goal
    // whose ledger says every AC passed.
    const workflow = goal.workflowRef ? this.workflowView(goal) : null
    const workflowAcs = Array.isArray(workflow?.acs) ? workflow.acs : null
    const endpoint = String(workflow?.endpoint ?? (goal.workflowRef ? goal.endpoint ?? '' : ''))
    const declaredEndpoint = String(workflow?.contract?.endpoint
      || (goal.workflowRef ? endpointForWorkflow(goal.workflowRef, repo) : ''))
    const results = workflowAcs
      ? Object.fromEntries(workflowAcs.map(ac => [String(ac.id),
          ac.state === 'passed' ? 'passed' : ac.excepted === true || ac.state === 'failed' ? 'failed' : ''])
        .filter(([, state]) => state))
      : goal.acResults ?? {}
    const grouped = groupByType(acs, results)
    const passed = acs.filter(ac => results[ac.id] === 'passed').length
    const total = acs.length
    // §13.5 ac.confirm: the human queue names the 人工 ACs still waiting, so the row can post a verdict.
    // (computed before the projection object so both the human queue and the evidence list read one range)
    const inRangeAcIds = new Set(acs.map(ac => ac.id))
    const manualPending = acs
      .filter(ac => ac.evidence === '人工' && results[ac.id] !== 'passed' && results[ac.id] !== 'failed')
      .map(ac => ({ id: ac.id, title: ac.title ?? '' }))
    // Prototype's scope bar names the file, not the directory: one spec file is the common case.
    const specFiles = Array.isArray(probe?.files) ? probe.files : []
    const specShownPath = specFiles.length === 1 && probe?.specsPath ? join(probe.specsPath, specFiles[0]) : undefined
    const tickets = this.linked.get(goal.id) ?? []
    // UI-02: the executor queue is a global 50-row preview, not the goal's task collection. Include every owned
    // task, including terminal attempts, using current execution facts rather than historical issue observations.
    const latestRuns = new Map(), runsById = new Map()
    for (const run of Array.isArray(ctx.runs) ? ctx.runs : []) {
      if (!run?.ticketId) continue
      if (run.id) runsById.set(run.id, run)
      const last = latestRuns.get(run.ticketId)
      if (!last || String(run.startedAt ?? '') >= String(last.startedAt ?? '')) latestRuns.set(run.ticketId, run)
    }
    const taskRows = (Array.isArray(ctx.tickets) ? ctx.tickets : Object.values(ctx.tickets ?? {}))
      .filter(ticket => ticket?.goalId === goal.id)
      .map(ticket => {
        const activeRun = runsById.get(ticket.runId)
        const run = activeRun?.ticketId === ticket.id ? activeRun : latestRuns.get(ticket.id)
        return { id: ticket.id, title: String(ticket.title ?? ticket.id), state: String(ticket.status ?? ''),
          ...(run?.agentIdentity ?? (ticket.workflow?.execution ? {instanceId:ticket.workflow.assignedInstanceId,
            roleId:ticket.workflow.roleId,backend:ticket.workflow.execution.backend} :
            ticket.collaboration?.localTeam ? {instanceId:ticket.collaboration.instanceId,roleId:ticket.collaboration.roleId} : {})),
          bot: ticket.botId ?? ticket.bot ?? run?.bot?.id ?? null,
          updatedAt: ticket.updatedAt ?? ticket.createdAt ?? null, acIds: acIdsOf(ticket, acs),
          runId: run?.id ?? ticket.runId ?? null, candidate: run?.candidate?.commit ?? null,
          lifecycleStage: ticket.workflow?.lifecycleStage ?? ticket.workflow?.node?.lifecycleStage ?? null,
          workflowNodeId: ticket.workflow?.nodeId ?? null }
      })
    // The projection is rendered in a browser: spec paths and parser errors read repository-relative, never host-absolute.
    const root = String(repo?.repo ?? '')
    const rel = value => {
      const text = String(value ?? '')
      return root && text.startsWith(`${root}/`) ? text.slice(root.length + 1) : text
    }
    const specError = !goalLocal && probe?.error ? { ...probe.error, file: rel(probe.error.file) } : null
    const evidenceOf = ac => {
      if (results[ac.id] === 'passed' || results[ac.id] === 'failed') {
        return [{ type: ac.evidence, href: ac.evidence === '人工' ? '/superagent#/cockpit' : '',
          acId: String(ac.id), label: String(ac.id) }]
      }
      return []
    }
    // Contract values only (`ok | missing | parse-error`): `spec-missing` is the needs-human kind, not a spec state.
    // `repo.specs: null` means "解析关闭", which is still nothing to converge on — missing, with the probe's gap text.
    const specState = goalLocal ? 'ok' : probe?.error ? 'parse-error'
      : !probe || probe.level === 'none' || !repo || repo.specs === null ? 'missing' : 'ok'
    // A frozen AC whose row is gone can only be confirmed by a person (see acsOf). When *every* frozen AC is gone the
    // range and the table disagree — that is a spec drift to point at, not N rows for a human to rubber-stamp.
    const liveAcIds = new Set(goalLocal ? [] : (Array.isArray(probe?.acs) ? probe.acs : []).map(ac => ac.id))
    const frozenIds = Array.isArray(goal.specs?.acIds) ? goal.specs.acIds : []
    const vanishedAcIds = specState === 'ok' && !goalLocal ? frozenIds.filter(id => !liveAcIds.has(id)) : []
    // §5.2: a range names UC-… groups, and the spec itself decides whether those groups exist. A scope that resolves to
    // nothing must say so — 0/0 with no explanation reads like "nothing to do" rather than "the name did not match".
    const scopeGaps = (goalLocal ? [] : (Array.isArray(goal.scope) ? goal.scope : [])).flatMap(entry => {
      const uc = typeof entry?.uc === 'string' ? entry.uc.trim() : ''
      if (!uc || (Array.isArray(entry?.acIds) && entry.acIds.length)) return []
      const uses = Array.isArray(probe?.uses) ? probe.uses : []
      if (uses.some(item => String(item?.uc ?? '').toLowerCase() === uc.toLowerCase())) return []
      return [`范围里的 ${uc} 在规格里找不到`]
    })
    const missingScopeUcs = scopeGaps
      .map(gap => /范围里的 (\S+) 在规格里找不到/.exec(gap)?.[1])
      .filter(Boolean)
    const ucConditions = conditionGroups(goal, probe, acs, results, evidenceOf, total, passed)
    // A condition with no detail renders as a labelled blank: the prototype always says why it is where it is. These
    // two are derived (the goal record only stores state), so the sentence belongs here next to the state.
    const pendingManual = manualPending
    const showDetail = entry => {
      // A goal opened as delivery (no AC table) keeps「交付型：没有 AC 规格」on its record after a table lands (or after
      // a range edit froze one). With a spec the row must read the same scoped evidence the UC rows do; only a genuinely
      // empty contract keeps that sentence.
      if (entry.id === 'all_acs_verified' && entry.state === 'unknown' && Number(goal.specs?.acCount ?? 0) > 0) {
        return `${passed}/${total} 条有通过证据`
      }
      if (entry.detail) return entry.detail
      if (entry.id === 'uat_deployed_ok') {
        if (repo?.acceptance === 'merged') return '合并即验收：该仓库按 MR 合并判定'
        if (entry.state === 'met') return '已拿到一次成功部署的证据'
        return '等一次成功部署（deploy job 绿）'
      }
      if (entry.id === 'all_acs_verified') {
        return pendingManual.length
          ? `${passed}/${total} 条通过 · ${pendingManual.length} 条人工待确认`
          : `${passed}/${total} 条通过`
      }
      return ''
    }
    const doneConditions = (goal.doneWhen ?? []).map(entry => {
      const raw = entry.state === 'met' ? 'met' : entry.state === 'unmet' ? 'unmet' : entry.state === 'unknown' ? 'unknown' : 'waiting'
      // Change / investigate-change workflows stop at MR/PR ready and never deploy: their first completion condition is
      // the MR/PR required checks. New records carry id `pr-ready`; older records kept `uat_deployed_ok` with a contract
      // already declared for pr-ready. Reading it as a deployment condition marked every completed goal「未达成」.
      const prReadyCondition = entry.id === 'pr-ready'
        || (entry.id === 'uat_deployed_ok' && Boolean(goal.workflowRef) && declaredEndpoint === 'pr-ready')
      if (prReadyCondition) {
        const label = entry.id === 'pr-ready' ? entry.label : prReadyConditionLabel(repo)
        if (['pr-ready', 'merged', 'deployed'].includes(String(endpoint ?? ''))) {
          return {
            id: entry.id, state: 'met', label, evidence: [],
            detail: endpoint === 'pr-ready' ? '工作流终点：PR 可审阅（必需检查通过）'
              : endpoint === 'merged' ? '工作流终点：已合并' : '工作流终点：已部署',
          }
        }
        if (goal.state === 'done') {
          return {
            id: entry.id, state: 'unmet', label, evidence: [],
            detail: endpoint ? `工作流终点：${endpoint}（尚未到达 PR 可审阅）` : '收口时未达成：尚未到达 PR 可审阅',
          }
        }
        return {
          id: entry.id, state: raw === 'unmet' ? 'unmet' : 'waiting', label, evidence: [],
          detail: isGithubRepo(repo) ? '等 PR 必需检查通过' : '等 GitLab MR 必需检查通过',
        }
      }
      // A closed goal's unfinished condition is not "still running": nothing will move it, so say so instead of
      // 「进行中」 under 已收口 (§13.2 conditions are the record a person signs off on, not a live promise).
      // `all_acs_verified` is the same evidence the UC rows read: when the goal froze ACs, a closed goal either had
      // every one pass or it did not — leaving it `unknown` printed「证据不足，等待验收」on a record nothing waits on.
      // No scoped AC is not "still unknown" on a closed record: there was nothing to verify, so the condition is
      // vacuously silent; with ACs it is exactly the UC-row evidence (all scoped ACs passed, or 收口时未达成).
      // A workflow goal may close with accepted exceptions; that is the ledger's「带例外验收」outcome, not a failure.
      const acceptedAll = String(workflow?.outcome ?? '') === 'accepted-with-exceptions'
      const resolvedAll = goal.state === 'done' && entry.id === 'all_acs_verified'
        ? (total === 0 || passed >= total || acceptedAll ? 'met' : 'unmet') : undefined
      let state = resolvedAll ?? (goal.state === 'done' && raw === 'waiting' ? 'unmet' : raw)
      let detail = resolvedAll === 'met'
        ? (total > 0
            ? (passed >= total ? `${passed}/${total} 条通过`
              : `${passed}/${total} 条通过，${total - passed} 条带例外验收`)
            : showDetail(entry))
        : resolvedAll === 'unmet' ? `收口时未达成：范围内 ${passed}/${total} 条 AC 有通过证据`
          : goal.state === 'done' && raw === 'waiting' ? '收口时未达成：证据都留在目标里'
            : showDetail(entry)
      // P1-3: a completed workflow keeps its reached endpoint distinct.「PR 可审阅」must not read as merged or
      // deployed, and a merged endpoint on a `deployed` repository is not deployment evidence yet.
      if (goal.workflowRef && goal.state === 'done' && entry.id === 'uat_deployed_ok' && endpoint) {
        if (endpoint === 'report-delivered' && workflow?.signature) { state = 'met'; detail = '工作流终点：验证报告已签收，未声明合并或部署' }
        else if (endpoint === 'deployed') { state = 'met'; detail = '工作流终点：已部署' }
        else if (endpoint === 'merged') {
          state = repo?.acceptance === 'merged' ? 'met' : 'unmet'
          detail = repo?.acceptance === 'merged' ? '合并即验收：该仓库按 MR 合并判定' : '工作流终点：已合并，尚未部署'
        } else if (endpoint === 'pr-ready') { state = 'unmet'; detail = '工作流终点：PR 可审阅（必需检查通过），尚未合并或部署' }
        else { state = 'unmet'; detail = '工作流终点：验收完成（未声明部署）' }
      }
      const reportCondition = entry.id === 'uat_deployed_ok' && workflow?.contract?.endpoint === 'report-delivered'
        && (!endpoint || endpoint === 'report-delivered')
      const reportSigned = reportCondition && endpoint === 'report-delivered' && workflow?.status === 'completed' && Boolean(workflow?.signature)
      if (reportCondition) {
        state = reportSigned ? 'met' : goal.state === 'done' ? 'unmet' : 'waiting'
        detail = workflow?.signatureProblem ? `签收原件待核对：${workflow.signatureProblem}`
          : reportSigned ? '工作流终点：验证报告已签收，未声明合并或部署'
          : goal.state === 'done' ? '收口时未签收验证报告，未声明合并或部署'
            : '本次终点为验证报告签收，未声明合并或部署'
      }
      return {
        id: entry.id,
        state,
        // The label follows the repository's acceptance mode (§5.1): a `merged` repo never deploys, so「UAT 部署成功」
        // under its condition claimed a gate that does not exist.
        label: reportCondition ? (workflow?.signatureProblem ? '验证报告签收待核对' : reportSigned ? '验证报告已签收' : '验证报告签收')
          : entry.id === 'uat_deployed_ok' && repo?.acceptance === 'merged' ? 'MR 合并即验收' : entry.label,
        detail,
        evidence: reportCondition ? [] : deployedEvidenceFor(entry, tickets, acs, results),
      }
    })
    // §13.2: `needsHuman` is the boolean the page branches on; the kind is the reason the sentence is written from.
    // A queued goal is only openable when nothing else holds its repository (GoalStore.open's same-repo guard).
    // Only answerable when a configuration was handed in: the store alone cannot tell "no repositories configured"
    // from "this goal's repository was removed".
    const repoMissing = Boolean(config && Array.isArray(config.repos) && !repo)
    const blockedBy = goal.state === 'queued' && goal.mode === 'loop'
      ? this.list().find(item => item.id !== goal.id && item.repo === goal.repo && item.state === 'active'
        && item.mode === 'loop' && !item.stopped) ?? null
      : null
    // AC-029：工作流里的人工节点（确认候选版本、人工验收）是真正的人为阻塞；它必须进入「需要你」，而不是只显示
    // 「进行中」。多个节点同时等待时，第一条就是下一动作。
    const workflowWaiting = goal.workflowRef
      ? (workflow?.nodes ?? []).filter(node => node.status === 'waiting-human' || actionableExternal(node))
      : []
    // A workflow goal can only record a human AC verdict after the candidate under test is confirmed
    // (`confirmWorkflowAc` rejects an unbound target), and the review panel disables its buttons until then. Reporting
    // those ACs as the goal's need pointed people at disabled buttons and flooded「需要你」with unusable rows.
    const manualAcPending = acs.some(ac => ac.evidence === '人工' && results[ac.id] !== 'passed' && results[ac.id] !== 'failed')
    const manualVerdictsReady = !goal.workflowRef
      || (Boolean(workflow) && Boolean(workflow.contract?.confirmedAt)
        && Boolean(String(workflow.contract?.target ?? '').trim())
        && !workflow.contract?.specDrift && !workflow.readProblem)
    const kind = goal.state === 'done' ? 'none'
      : goal.stopped ? 'stopped'
        // Waiting its turn needs no person: the queue itself is the answer (the goal sheet says what it waits behind).
        : goal.state === 'queued' ? 'none'
        : repoMissing ? 'repo-missing'
          : workflow?.readProblem || workflowWaiting.length ? 'workflow-human'
          : specState === 'parse-error' ? 'spec-parse-error'
          : specState === 'missing' ? 'spec-missing'
          // A delivery goal whose spec exists but is still incomplete stays in bootstrap; the group is waiting on the
          // table, not on a person checking an AC, so it must not be reported as「人工 AC 待确认」.
          : goal.phase === 'bootstrap' ? 'spec-incomplete'
            : goal.state === 'blocked' && goal.blockReason !== 'budget'
              ? (goal.blockReason === 'tickets' ? 'ticket-limit' : 'round-limit')
              : vanishedAcIds.length && vanishedAcIds.length === acs.length ? 'spec-drift'
              : manualAcPending && manualVerdictsReady ? 'ac-confirm'
                : !acs.length && goal.mode === 'loop' ? 'ac-unknown' : 'none'
    const reasons = {
      stopped: '目标已停止：确认后关闭，或有新范围时改范围重开。',
      'spec-missing': '没有可解析的 AC 表：补用例规格后重试，或按交付型继续。',
      'spec-incomplete': '规格还不完整：补齐 AC 表后转收敛，本轮按交付型继续。',
      'spec-parse-error': specError
        ? `规格解析失败：${specError.file} 第 ${specError.line} 行 ${specError.message}`
        : '规格解析失败：请检查 AC 表格式。',
      // §13.8: the only things that actually lift a hard limit are a raised cap (the「改范围」dialog carries all three) or a
      // closed goal —「追加纠偏」 sat in this sentence while changing nothing about the count.
      'round-limit': `已达到 ${goal.maxRounds} 轮硬上限：在「改范围」里调高轮次上限；不做了就「叫停」再「收口归档」。`,
      'spec-drift': `范围里的 ${vanishedAcIds.length} 条 AC 已不在用例表里：确认范围，或把用例编号改回来。`,
      'ticket-limit': `已达到 ${goal.maxTickets} 张工单硬上限：在「改范围」里调高工单上限；不做了就「叫停」再「收口归档」。`,
      // Partial drift: some ACs left the table while the rest still owe a verdict. Saying only「存在待人工确认的 AC」sends
      // the person to a row they cannot find; naming the vanished ids says what to do (fix the range or the table).
      'ac-confirm': vanishedAcIds.length
        ? `${vanishedAcIds.length} 条 AC 已不在用例表里（${vanishedAcIds.slice(0, 2).join('、')}${vanishedAcIds.length > 2 ? `、另 ${vanishedAcIds.length - 2} 条` : ''}）：改范围，或在表里把编号补回来；其余待人工确认的 AC 请在证据里给出通过与未达成。`
        : '存在待人工确认的 AC：请在验收证据里点击通过或不通过。',
      'ac-unknown': '范围内没有可解析的 AC：请先绑定用例或 AC。',
      'workflow-human': '工作流节点在等人工决定：在验证台账里确认候选版本或完成人工验收，再继续。',
      'repo-missing': '目标的仓库不在配置里：改范围或恢复仓库。',
      none: '',
    }
    // UI-04: the next-step and needs sentences are shown in the goal list and workspace; ship stable code twins beside
    // the Chinese originals so the English UI can translate them without guessing text.
    const nextActionContext = { specState, need: kind, passed, total, probe, blockedBy: blockedBy?.id, doneConditions,
      tickets: tickets.length, missingScopeUcs, repoMissing, manualPending, specError, vanishedAcIds, workflowWaiting,
      deployWait: mergedAwaitingDeploy(tickets, repo) }
    const nextAction = workflow?.readProblem ? `${workflow.readProblem}：恢复台账原件后刷新核对。` : nextActionOf(goal, nextActionContext)
    const nextActionI18n = workflow?.readProblem
      ? { code: 'goals.next.ledger-unreadable', values: { problem: workflow.readProblem } }
      : nextActionI18nOf(goal, nextActionContext)
    const needsHumanReasonText = kind === 'workflow-human'
      ? workflow?.readProblem ? `${workflow.readProblem}：恢复台账原件后刷新核对。` : workflowHumanSentenceOf(workflowWaiting[0])
      : kind === 'ac-unknown' && missingScopeUcs.length
        ? `范围里的 ${missingScopeUcs.join('、')} 在规格里找不到：改范围，或先补这几条用例。`
        : reasons[kind] ?? ''
    const needsHumanReasonI18n = needReasonI18nOf(goal, { kind, workflow, workflowWaiting, specError, vanishedAcIds, missingScopeUcs })
    const methodActive = methodComplianceActiveOf(repo, probe, config)
    const complianceMethod = methodActive ? resolveEffectiveMethod({ global: config?.method, repo: repo?.method, specs: repo?.specs }) : null
    const compliance = methodActive ? (workflow?.compliance ?? buildCompliance({ goal, contract: workflow?.contract ?? {},
      probe, method: complianceMethod, acRows: acs.map(ac => ({ ...ac, state: results[ac.id] ?? '' })), nodes: [] })) : null
    const attention = [...attentionOfGoal({ goal, kind, workflow, workflowWaiting, manualPending, vanishedAcIds,
      specPath: rel(specShownPath ?? goal.specs?.path ?? probe?.specsPath ?? ''),
      specError: specError ? { file: specError.file, line: specError.line, message: specError.message } : null,
      contract: workflow?.contract }), ...complianceAttentionOf(compliance)]
    const notifyRoute = resolveNotifyRoute({ goal, config, repoId: goal.repo })
    const octo = config?.octo && typeof config.octo === 'object' ? config.octo : {}
    const chatRepos = octo.chatRepos && typeof octo.chatRepos === 'object' ? octo.chatRepos : {}
    const watchChats = Array.isArray(octo.watchChatIds) ? octo.watchChatIds.filter(id => typeof id === 'string' && id) : []
    // Candidate chats are watched chats explicitly mapped to this goal's repository. No mapping means no candidate:
    // never guess a default chat for a repository.
    const chatOptions = watchChats.filter(id => String(chatRepos[id] ?? '') === String(goal.repo ?? '')).map(id => ({
      id,
      title: typeof octo.chatTitles?.[id] === 'string' && octo.chatTitles[id] ? octo.chatTitles[id] : '',
    }))
    const notify = {
      bound: Boolean(goal.chatId),
      chatId: typeof goal.chatId === 'string' ? goal.chatId : '',
      options: chatOptions,
      status: notifyRoute.ok ? 'bound' : !goal.chatId ? 'unbound'
        : notifyRoute.code === 'notify.route.repo-mismatch' ? 'mismatch' : 'not-allowed',
      ...(notifyRoute.ok ? {} : { code: notifyRoute.code, reason: notifyRoute.reason,
        reasonI18n: notifyRoute.code === 'notify.route.goal-unbound' ? { code: 'goals.notify.unbound', values: {} }
          : { code: 'goals.notify.blocked', values: { reason: notifyRoute.reason ?? '' } } }),
    }
    return {
      title: goal.objective,
      state: goal.state,
      // 协同摘要：旧调用方没传 ctx.collaborations 时输出 null（未知不猜测），保持字段稳定。
      collaboration: ctx.collaborations?.[goal.id] ?? null,
      // P1-3: only a workflow goal carries a terminal endpoint; legacy goals keep their frozen projection shape.
      ...(goal.workflowRef ? { endpoint: endpoint || null } : {}),
      stopped: goal.inspection?.result==='running'?Boolean(goal.cancelInspection):Boolean(goal.stopped),
      ...(goal.inspection?{inspection:goal.inspection,recap:inspectionRecap(goal)}:{}),
      autonomy: { enabled: goal.autonomy?.enabled === true, ...(goal.autonomy?.updatedAt ? { updatedAt: goal.autonomy.updatedAt } : {}) },
      mode: goal.mode,
      phase: goal.phase,
      repo: goal.repo,
      env: goal.env,
      notify,
      round: goal.round,
      maxRounds: goal.maxRounds,
      maxTickets: goal.maxTickets,
      scope: goal.scope ?? [],
      // §13.1 participants: the record keeps the roles decided at open time, but a Bot that actually ran a Ticket of this
      // goal is a participant too — otherwise the collab chain shows people who were configured once and never worked,
      // and hides the one who did (a repository's Bot list can change after the goal opens).
      participants: participantsOf(goal, taskRows.length ? taskRows : tickets, Array.isArray(ctx.runs) ? ctx.runs : []),
      tickets: taskRows,
      // §5.1 + §13.2: on a `deployed` repository a merged Ticket is not evidence yet — the UAT deploy for that exact head
      // still has to land. Saying only「0/1 条通过」left a goal waiting forever with nothing naming what was missing.
      deployWait: mergedAwaitingDeploy(tickets, repo),
      doneWhen: doneConditions,
      issues: goal.issues ?? [],
      corrections: goal.corrections ?? [],
      //「本轮 N 单」has to mean this round: the issues list accumulates every round, so counting it labelled old repairs as
      // this round's work.
      roundTickets: (Array.isArray(ctx.tickets) ? ctx.tickets : [])
        .filter(ticket => ticket && ticket.goalId === goal.id && Number(ticket.round) === Number(goal.round)).length,
      // §13.5 `ac.confirm`: a human verdict may carry what the person checked. It is the evidence the package shows for
      // a manual AC, so it travels on the projection instead of sitting only in the ledger.
      // Per-AC evidence: a ticket that carried the pass (tick), or a person who confirmed it (ac.confirm).
      acSources: this.acsOf(goal).map(ac => ac.id).map(acId => {
        const ticket = goal.acSources?.[acId]
        const manual = goal.acEvidence?.[acId]
        // `result` is why this row exists at all: a failing Ticket overwrites the source (1.5.143), so without it the
        // package would present「工单 tkt_x」for a failed AC in the same words as for a passing one.
        const result = results[acId] ?? null
        if (ticket) return { acId, kind: 'ticket', ticket: ticket.ticket ?? null, at: ticket.at ?? null, result }
        if (manual) return { acId, kind: 'manual', text: String(manual.text ?? ''), at: manual.at ?? null, result }
        return null
      }).filter(Boolean),
      // Only what this goal still verifies: a note written for an AC that a later `goal.range` dropped is history, and the
      // package must not present it as evidence for the current range.
      acEvidence: Object.entries(goal.acEvidence ?? {})
        .filter(([acId]) => inRangeAcIds.has(acId))
        .map(([acId, entry]) => ({ acId, text: String(entry?.text ?? ''), at: entry?.at ?? null }))
        .filter(item => item.text)
        .sort((left, right) => String(right.at ?? '').localeCompare(String(left.at ?? ''))),
      lastActivityAt: (goal.activity ?? []).at(-1)?.at ?? goal.updatedAt,
      // Newest-first ordering in the cockpit needs the creation time; last activity is only a fallback for older hosts.
      createdAt: goal.createdAt ?? null,
      // UI-03: a Host-computed stall flag on the read model — the panel must never infer 24h from its own clock. It is
      // recomputed from the goal's timestamps on every read and carries no throttle marker, so a fresh read cannot
      // clear (or create) a stall that the goal's own history does not justify.
      stall: stallProjection(goal, workflow, nowMs),
      // §13.2「群内动态」: the ledger is written by every state change (创建/叫停/规格合并/派单/判定), and the sheet's activity
      // section reads exactly this. Leaving it out meant the section could only ever show corrections — a goal that had
      // done plenty showed「还没有动态」.
      activity: (goal.activity ?? []).slice(-8)
        .map(entry => ({ at: entry.at ?? null, kind: String(entry.kind ?? ''), text: String(entry.text ?? ''),
          ...(entry.textI18n ? { textI18n: entry.textI18n } : {}) }))
        .filter(entry => entry.text),
      specs: {
        path: goalLocal ? '目标专属验收条件' : rel(specShownPath ?? goal.specs?.path ?? probe?.specsPath ?? ''),
        acCount: goalLocal ? acs.length : legacyDeliveryNoScope ? 0 : probe ? probe.acCount : (goal.specs?.acCount ?? 0),
        // What the goal is actually verifying: the frozen range (may be narrower than the table after a spec edit).
        scopeAcCount: goalLocal ? acs.length : legacyDeliveryNoScope ? 0 : (goal.specs?.acIds ?? []).length || acs.length,
        state: specState,
        ...(goalLocal ? { goalLocal: true } : {}),
        // §13.2 lists `digest` in the projection: it is how a person can tell the table they confirmed is still the
        // table being judged, after a spec MR lands. Without it the panel shows a path that never changes.
        digest: goalLocal ? String(goal.specs?.digest ?? '') : String(probe?.digest ?? ''),
        byType: byTypePairs(grouped),
        error: specError,
        gaps: goalLocal || legacyDeliveryNoScope ? [] : [...(Array.isArray(probe?.gaps) ? probe.gaps : []), ...scopeGaps],
        // §13.6: the confirmation card lists the AC a person has to read before 开; the bootstrap sheet lists them so the
        // group knows what they are confirming. `acsOf` is the same list the progress is computed over.
        acs: acs.slice(0, 40).map(ac => ({ id: ac.id, title: ac.title ?? '', type: ac.evidence ?? '单测',
          ...(ac.scenario ? { scenario: ac.scenario } : {}), ...(ac.action ? { action: ac.action } : {}),
          ...(ac.expected ? { expected: ac.expected } : {}) })),
      },
      progress: {
        passed,
        total,
        ...(workflow?.readProblem ? { readProblem: workflow.readProblem } : {}),
        byType: byTypePairs(grouped),
        manualPending: workflow?.readProblem ? [] : manualPending,
        // A closed goal's UC rows are the same record: nothing is still running, so a waiting group is 收口时未达成.
        conditions: [...doneConditions, ...ucConditions.map(row => (goal.state === 'done' && row.state === 'waiting'
          ? { ...row, state: 'unmet', detail: row.detail ? `${row.detail}（收口时未达成）` : '收口时未达成' }
          : row))].map(row => workflow?.readProblem ? { ...row, state: 'unknown',
            label: ['uat_deployed_ok', 'pr-ready'].includes(row.id) ? '工作流终点待核对' : row.label,
            detail: workflow.readProblem, evidence: [] } : row),
      },
      policy: goal.policy ?? { mode: goal.mode, maxRounds: goal.maxRounds, maxTickets: goal.maxTickets },
      budget: budgetOf(goal, ctx),
      nextAction,
      nextActionI18n,
      needsHuman: kind !== 'none',
      needsHumanKind: kind,
      // UI-01/UI-02「需要你」工作台：把待办拆成逐项可处理的事项；不新增事实，只把 projection 已有的等待依据按稳定 id 展开。
      compliance,
      attention,
      // A goal opened with a UC the table does not contain ends at 0 AC; the generic「范围内没有 AC」would leave the
      // person hunting. Name the missing use cases when that is what happened.
      needsHumanReason: needsHumanReasonText,
      needsHumanReasonI18n,
      actions: actionsOf(goal, { need: kind, blockedBy }),
      // Which goal holds the repository and keeps this one queued — the panel shows it instead of guessing.
      blockedBy: blockedBy?.id ?? null,
      // §13.3: 「沿用范围建新目标」 keeps a pointer to the goal it came from, so the card can say whose evidence to read.
      ...(typeof goal.from === 'string' && goal.from ? { from: goal.from } : {}),
      // §13.6 收到 acknowledges the confirm card. The bootstrap sheet's second step is what that acknowledgment advances, so
      // the projection carries the last ack instead of the panel inferring it from a step it cannot see.
      ackedAt: (Array.isArray(goal.activity) ? goal.activity : []).filter(item => item?.kind === 'ack').at(-1)?.at ?? null,
    }
  }
}

/** Ticket states that end a round: landed, or failed hard enough that the next round is a fresh attempt. */
const ROUND_SETTLED = new Set(['accepted', 'ready', 'merged', 'deployed', 'failed', 'ci-failed', 'deploy-failed',
  'closed', 'dismissed', 'stopped'])

/** A delivery goal still bootstrapping its spec: round 0, and no AC table of its own yet. */
/**
 * Tokens a goal's own Tickets burned, from the runs that reported usage. A run without a total still counts its parts.
 * @param {{ id?: string }} goal
 * @param {{ tickets?: any[], runs?: any[] }} [ctx]
 */
function budgetOf(goal, ctx = {}) {
  const linked = new Set((ctx.tickets ?? [])
    .filter(ticket => String(ticket?.goalId ?? '') === String(goal?.id ?? ''))
    .map(ticket => String(ticket?.id ?? '')))
  let usedTokens = 0
  let reportedRuns = 0
  for (const run of ctx.runs ?? []) {
    if (!run || !linked.has(String(run.ticketId ?? ''))) continue
    const input = Number(run.usage?.input_tokens ?? run.usage?.inputTokens ?? 0)
    const output = Number(run.usage?.output_tokens ?? run.usage?.outputTokens ?? 0)
    const total = Number(run.usage?.total_tokens ?? run.usage?.totalTokens ?? 0)
    const value = Number.isFinite(total) && total > 0 ? total
      : (Number.isFinite(input) ? input : 0) + (Number.isFinite(output) ? output : 0)
    if (value > 0) { usedTokens += value; reportedRuns += 1 }
  }
  return { usedTokens, reportedRuns }
}

function bootstrappingNow(goal) {
  return goal.mode === 'delivery' && goal.phase === 'bootstrap'
}

/** Leaving `blocked`/`stopped` starts a new chapter: the markers describe the block they were written for. Keeping
    them made a goal stopped and resumed after a block never announce the next block of the same reason. */
function clearBlockNotice(goal) {
  delete goal.blockNotifiedAt
  delete goal.blockNotifiedReason
  delete goal.blockNotifyAttemptAt
}

export function doneWhenFor(mode, acCount, acceptance = 'deployed', { goalLocal = false } = {}) {
  const emptyContract = mode === 'delivery' || !acCount
  // §5.1: a `merged` repository never deploys, so the card must not name a UAT gate that will never run. The projection
  // repeats the same mapping for records opened before this label existed; both read one sentence.
  return [
    { id: 'uat_deployed_ok', label: acceptance === 'merged' ? 'MR 合并即验收' : 'UAT 部署成功', state: 'waiting' },
    emptyContract
      ? (goalLocal
        ? { id: 'all_acs_verified', label: '范围内 AC 全部有通过证据', state: 'waiting',
            ...(acCount ? {} : { detail: '待协调 Agent 生成目标专属验收条件' }) }
        : { id: 'all_acs_verified', label: '范围内 AC 全部有通过证据', state: 'unknown',
            detail: '交付型：不按 AC 表判定，按合并+部署判定' })
      : { id: 'all_acs_verified', label: '范围内 AC 全部有通过证据', state: 'waiting' },
  ]
}

/** Whether the repository's enabled workflow stops at a reviewable MR/PR instead of deploying (change/investigate-change). */
export function prReadyWorkflowOf(repo, template = repo?.workflow?.template) {
  if (!repo?.workflow?.enabled) return false
  return ['change', 'investigate-change'].includes(String(template ?? ''))
}

/** The review gate label for a pr-ready workflow: GitLab MRs and GitHub PRs are named in their own vocabulary. */
export function prReadyConditionLabel(repo) {
  return isGithubRepo(repo) ? 'PR 必需检查通过，等待授权合并' : 'GitLab MR 必需检查通过，等待授权合并'
}

/**
 * §13.6 完成条件：the same list `open()` freezes and the confirmation card shows. A change/investigate workflow ends at
 * MR/PR ready and never deploys, so its first condition is the MR/PR required checks (met at pr-ready or a stronger
 * endpoint), not a UAT deployment this workflow cannot perform — otherwise a completed goal would display an unmet
 * completion condition.
 * @param {string} mode @param {number} acCount @param {string} [acceptance] @param {{repo?: any, workflow?: boolean, goalLocal?: boolean, template?: string, localUat?: boolean, acceptanceOnly?: boolean}} [options]
 */
export function doneWhenForGoal(mode, acCount, acceptance = 'deployed', { repo, workflow = Boolean(repo?.workflow?.enabled), goalLocal = false, template, localUat = false, acceptanceOnly=false } = {}) {
  const list = doneWhenFor(mode, acCount, acceptance, { goalLocal })
  if(acceptanceOnly) return list.filter(item=>item.id==='all_acs_verified')
  if (localUat && ['merged', 'deployed'].includes(acceptance)) return list
  const effectiveTemplate = template ?? (goalLocal ? workflowTemplateForGoal(repo, { goalLocal: true }) : repo?.workflow?.template)
  if (workflow && (acCount > 0 || goalLocal) && prReadyWorkflowOf(repo, effectiveTemplate)) {
    list[0] = { id: 'pr-ready', label: prReadyConditionLabel(repo), state: 'waiting' }
  }
  return list
}

/** Merged Tickets on a `deployed` repository whose exact head has no successful deployment yet. */
function mergedAwaitingDeploy(tickets = [], repo) {
  const acceptance = repo?.acceptance ?? 'deployed'
  if (acceptance !== 'deployed') return []
  return tickets.filter(ticket => String(ticket?.status ?? '') === 'merged'
    && !(ticket?.links?.deployment?.status === 'success' && ticket?.links?.deployment?.matchesHead === true))
    .map(ticket => ({ ticket: ticket.id, mr: ticket?.links?.mergeRequest?.iid ?? null,
      href: String(ticket?.links?.deployment?.webUrl ?? ticket?.links?.mergeRequest?.webUrl ?? '') }))
}

/** Recorded participants plus every Bot that carried one of the goal's Tickets, each listed once. */
function participantsOf(goal, tickets = [], runs = []) {
  const list = Array.isArray(goal.participants) ? goal.participants.map(item => ({ ...item })) : []
  const known = new Set(list.map(item => item?.bot).filter(Boolean))
  for (const ticket of tickets) {
    // A Ticket records who ran it on its runs, not on the Ticket: `ticket.bot` is never written by the executor, so
    // reading only that field hid every Bot the goal actually used (§13.1 collab chain).
    const lastRun = ticket?.bot ? undefined : runs
      .filter(run => run?.ticketId === ticket?.id && run?.bot?.id)
      .sort((a, b) => String(a.startedAt ?? '').localeCompare(String(b.startedAt ?? '')))
      .at(-1)
    const bot = ticket?.bot ?? lastRun?.bot?.id
    if (!bot || known.has(bot)) continue
    known.add(bot)
    list.push({ bot, role: 'worker' })
  }
  return list
}

/** Terminal evidence for one Ticket, read through the repository's acceptance mode (docs/quickstart.md). */
function terminalOf(evidence, repo) {
  if (evidence?.accepted) return true
  const acceptance = repo?.acceptance ?? 'deployed'
  if (acceptance === 'merged') return evidence?.state === 'merged' || evidence?.state === 'deployed'
  return evidence?.state === 'deployed' || (evidence?.deployStatus === 'success' && evidence?.matchesHead === true)
}

/** AC ids a Ticket names, intersected with the goal's scope (explicit `acIds` first, then the text). */
function acIdsOf(ticket, acs) {
  const ids = Array.isArray(ticket?.acIds) ? ticket.acIds.filter(value => typeof value === 'string') : []
  const text = `${ticket?.title ?? ''} ${ticket?.body ?? ''}`
  for (const ac of acs) if (text.includes(ac.id) && !ids.includes(ac.id)) ids.push(ac.id)
  return ids
}

function deployedEvidenceFor(entry, tickets, acs, results) {
  if (entry.id === 'uat_deployed_ok') {
    return tickets.filter(ticket => ['deployed', 'merged'].includes(ticket.status))
      .map(ticket => ({ type: 'UAT', href: ticket.links?.deployment?.webUrl ?? ticket.links?.mergeRequest?.webUrl ?? '',
        label: ticket.id, ticket: ticket.id }))
  }
  if (entry.id === 'all_acs_verified') {
    return acs.filter(ac => results[ac.id] === 'passed')
      .map(ac => ({ type: ac.evidence, href: '/superagent#/cockpit', acId: String(ac.id), label: String(ac.id) }))
  }
  return []
}

/** One condition per in-scope use case (or a single all-ACs condition when the spec has no UC headings). */
function conditionGroups(goal, probe, acs, results, evidenceOf, total, passed) {
  if (goal?.specs?.goalLocal === true) {
    if (!acs.length) return []
    return [conditionFor('all-acs', acs, results, evidenceOf, `目标专属：共 ${total} 条 AC，${passed} 条有通过证据`)]
  }
  if (!probe) return []
  // §13.2: with no AC table there is nothing to group — `all_acs_verified` already says the AC set is empty, and a
  // synthetic `uc:all-acs` row would just repeat it with an id-sized label.
  if (!acs.length) return []
  const scope = Array.isArray(goal.scope) ? goal.scope : []
  const groups = []
  if (scope.length) {
    for (const entry of scope) {
      const groupAcs = scopeAcs(probe, [entry])
      groups.push(conditionFor(entry.uc || entry.acIds.join(','), groupAcs, results, evidenceOf))
    }
  } else if (Array.isArray(probe.uses) && probe.uses.length) {
    for (const use of probe.uses) groups.push(conditionFor(use.uc, scopeAcs(probe, [{ uc: use.uc, acIds: [] }]), results, evidenceOf))
  } else {
    groups.push(conditionFor('all-acs', acs, results, evidenceOf, `共 ${total} 条 AC，${passed} 条有通过证据`))
  }
  return groups
}

function conditionFor(key, acs, results, evidenceOf, detail) {
  const failed = acs.some(ac => results[ac.id] === 'failed')
  const allPassed = acs.length > 0 && acs.every(ac => results[ac.id] === 'passed')
  const pendingHuman = acs.some(ac => ac.evidence === '人工' && results[ac.id] !== 'passed' && results[ac.id] !== 'failed')
  const state = !acs.length ? 'unknown' : failed ? 'unmet' : allPassed ? 'met' : pendingHuman ? 'waiting' : 'waiting'
  return {
    id: `uc:${key}`,
    state,
    label: key === 'all-acs' ? '全部 AC 有通过证据' : `${key} 全部 AC 有通过证据`,
    detail: detail ?? `${acs.filter(ac => results[ac.id] === 'passed').length}/${acs.length} 条通过`,
    evidence: acs.flatMap(evidenceOf).slice(0, 8),
  }
}

/**
 * UI-01/UI-02「需要你」工作台：projection 已决定 needsHumanKind；这里只把同一个判断展开成带稳定 id 的待办行，
 * 列出所属 AC、等待节点或规格缺口。读取投影不写台账、不自行推导权限；旧客户端忽略此字段即可。
 * @param {any} input
 * @returns {any[]}
 */
function attentionOfGoal({ goal, kind, workflow, workflowWaiting = [], manualPending = [], vanishedAcIds = [],
  specPath, specError, contract }) {
  if (!kind || kind === 'none') return []
  const activity = Array.isArray(goal?.activity) ? goal.activity : []
  const since = activity.at(-1)?.at ?? goal?.updatedAt ?? null
  const target = String(contract?.target ?? '')
  const revision = contract?.revision !== undefined && contract?.revision !== null ? Number(contract.revision) : null
  const base = { scope: 'goal', impact: 0, since: since ?? null, ...(target ? { target } : {}), ...(revision !== null ? { revision } : {}) }
  if (kind === 'workflow-human') {
    const items = []
    if (workflow?.readProblem) items.push({ ...base, id: 'workflow-ledger', kind: 'workflow-human' })
    for (const node of workflowWaiting) {
      const block = node?.block && typeof node.block === 'object' ? node.block : workflowNodeBlockOf(node)
      items.push({ ...base, id: `node:${node.id}`, kind: 'workflow-node', scope: 'node', impact: 1,
        nodeId: String(node.id), stage: String(node.lifecycleStage ?? ''), role: String(node.taskRole ?? ''),
        since: node.updatedAt || workflow?.updatedAt || since || null,
        ...(block ? {
          title: block.title, titleI18n: block.titleI18n,
          reason: block.reason, ...(block.reasonI18n ? { reasonI18n: block.reasonI18n } : {}),
          detail: block.detail, ...(block.detailI18n ? { detailI18n: block.detailI18n } : {}),
          actions: block.actions ?? [],
          ...(block.pendingAcs ? { pendingAcs: block.pendingAcs, acCounts: block.acCounts, ledgerOutcome: block.ledgerOutcome } : {}),
        } : {}) })
    }
    return items.length ? items : [{ ...base, id: 'need:workflow-human', kind: 'workflow-human' }]
  }
  if (kind === 'ac-confirm') {
    const items = manualPending
      .filter(ac => ac && (ac.id ?? ac.acId))
      .map(ac => ({ ...base, id: `ac:${ac.id ?? ac.acId}`, kind: 'ac-confirm', acId: String(ac.id ?? ac.acId),
        title: String(ac.title ?? '') }))
    return items.length ? items : [{ ...base, id: 'need:ac-confirm', kind: 'ac-confirm' }]
  }
  if (kind === 'spec-missing' || kind === 'spec-parse-error' || kind === 'spec-incomplete') {
    return [{ ...base, id: 'spec', kind, path: specPath ?? '', ...(specError ? { error: specError } : {}) }]
  }
  if (kind === 'spec-drift') return [{ ...base, id: 'spec-drift', kind, acIds: vanishedAcIds.map(String) }]
  if (kind === 'repo-missing') return [{ ...base, id: 'repo', kind, repo: String(goal?.repo ?? '') }]
  if (kind === 'round-limit') return [{ ...base, id: 'limit', kind, max: goal?.maxRounds ?? null }]
  if (kind === 'ticket-limit') return [{ ...base, id: 'limit', kind, max: goal?.maxTickets ?? null }]
  if (kind === 'stopped') return [{ ...base, id: 'stopped', kind }]
  if (kind === 'ac-unknown') return [{ ...base, id: 'ac', kind }]
  return [{ ...base, id: `need:${kind}`, kind }]
}

const WORKFLOW_BLOCK_STATUSES = new Set(['failed', 'blocked', 'waiting-human', 'waiting-external'])
const AC_WAIT_ROLES = new Set(['validate-acs', 'verify-acs', 'full-verify', 'final-check'])
function workflowBlockAction(id) {
  switch (id) {
    case 'adjust-rounds': return { id, label: '调高轮次上限', labelI18n: { code: 'goals.action.adjust-rounds' } }
    case 'open-ledger': return { id, label: '去验证台账确认 AC', labelI18n: { code: 'goals.action.open-ledger' } }
    case 'retry': return { id, label: '重试节点', labelI18n: { code: 'goals.action.retry' } }
    case 'stop': return { id, label: '叫停目标', labelI18n: { code: 'goals.action.stop' } }
    case 'close': return { id, label: '收口归档', labelI18n: { code: 'goals.action.close' } }
    default: return { id: String(id), label: String(id), labelI18n: { code: 'goals.action.unknown' } }
  }
}

function workflowNodeErrorCode(node) {
  return String(node?.lastError?.reasonI18n?.code ?? node?.lastError?.code ?? '')
}

/** D-02：待收口 AC 列表与台账计数，供 attention/节点详情与节点行使用。 */
function workflowAcWaitOf(node) {
  const pending = Array.isArray(node?.pendingAcs) ? node.pendingAcs : []
  const counts = node?.acCounts ?? {}
  const total = Number(counts.total ?? pending.length)
  const passed = Number(counts.passed ?? 0)
  const failed = Number(counts.failed ?? 0)
  const names = pending.slice(0, 3).map(ac => `${ac.acId}${ac.title ? ` ${ac.title}` : ''}`).join('、')
  return { pending, counts, total, passed, failed, names,
    text: `待收口 AC ${pending.length}/${total} 条${names ? `：${names}${pending.length > 3 ? ' 等' : ''}` : ''}（已通过 ${passed}，失败 ${failed}）`,
    i18n: { code: 'goals.detail.workflow-ac-pending',
      values: { count: String(pending.length), total: String(total), passed: String(passed), failed: String(failed), ids: names || '—' } } }
}

/**
 * D-01：一个阻塞中的工作流节点的可读原因、详情与可用动作。nextAction、needsHumanReason 与 attention 都读这里，
 * 未知 code 回退通用人工决定文案，不崩溃也不伪造原因。
 */
function actionableExternal(node) {
  if (node.status !== 'waiting-external') return false
  const code = workflowNodeErrorCode(node)
  return node.lastError?.code === 'assistance-decision' || code === 'workflow.deploy-wait-commit-mismatch'
    || (code === 'workflow.deploy-await-status' && ['merge-blocked','ci-failed','ci-passed'].includes(node.lastError?.reasonI18n?.values?.status))
    || /等待授权合并|活跃协同尚无已采纳计划|本地 UAT 服务未就绪/.test(node.lastError?.reason || '')
}

function workflowNodeBlockOf(node) {
  if (!node || !WORKFLOW_BLOCK_STATUSES.has(String(node.status ?? ''))) return null
  const id = String(node.id ?? '?')
  const code = workflowNodeErrorCode(node)
  const reason = String(node.lastError?.reason ?? '').trim()
  const reasonI18n = node.lastError?.reasonI18n?.code ? node.lastError.reasonI18n : null
  if (node.status === 'waiting-external' && ['await-deploy','start-local-uat','pr-ready'].includes(node.taskRole) || actionableExternal(node)) {
    const detail = code === 'workflow.deploy-wait-commit-mismatch' ? '核对 MR 与部署提交，基线变化时复验合并树后重试。'
      : node.taskRole === 'start-local-uat' ? '检查启动日志、测试数据和迁移状态。'
      : /协同/.test(reason) ? '在协同中核对并采纳计划。' : '核对合并请求和流水线状态。'
    const sentence = [reason, detail].filter(Boolean).join(' ')
    return { blockCode: code, title: id, reason, reasonI18n, detail, actions: ['retry'].map(workflowBlockAction),
      nextSentence: sentence, reasonSentence: sentence, nextTwin: reasonI18n, reasonTwin: reasonI18n }
  }
  if (code === 'workflow.rework-iteration-limit') {
    const limit = String(reasonI18n?.values?.limit ?? '—')
    const next = String(reasonI18n?.values?.nextIteration ?? '—')
    return {
      blockCode: code,
      title: `工作流节点 ${id} 已达轮次硬上限`,
      titleI18n: { code: 'goals.title.workflow-iteration-limit', values: { node: id } },
      reason: reason || `达到轮次硬上限（${limit}）：不再开第 ${next} 轮`,
      reasonI18n: reasonI18n ?? { code: 'workflow.rework-iteration-limit', values: { limit, nextIteration: next } },
      detail: '调高授权轮次后可重新返工；不做了就叫停目标并收口归档。',
      detailI18n: { code: 'goals.detail.workflow-iteration-limit' },
      actions: ['adjust-rounds', 'stop', 'close'].map(workflowBlockAction),
      nextSentence: `工作流节点 ${id} 已达轮次硬上限 ${limit}（下一轮 ${next}）：调高授权轮次，或叫停/收口目标。`,
      nextTwin: { code: 'goals.next.workflow-iteration-limit', values: { node: id, limit, nextIteration: next } },
      reasonSentence: `工作流节点 ${id} 已达轮次硬上限 ${limit}（下一轮 ${next}）：调高授权轮次，或叫停/收口目标。`,
      reasonTwin: { code: 'goals.reason.workflow-iteration-limit', values: { node: id, limit, nextIteration: next } },
    }
  }
  const acWaiting = AC_WAIT_ROLES.has(String(node.taskRole ?? ''))
    && (Array.isArray(node.pendingAcs) || code === 'workflow.ac-open' || code === 'workflow.final-ac-open')
  if (acWaiting) {
    const ac = workflowAcWaitOf(node)
    const outcome = String(node.ledgerOutcome ?? reasonI18n?.values?.outcome ?? 'incomplete')
    const pendingCount = String(ac.pending.length)
    const total = String(ac.total)
    const nextSentence = `工作流节点 ${id} 的 AC 验证未收口（${outcome}，待确认 ${pendingCount}/${total} 条）：在验证台账确认 AC 后继续。`
    return {
      blockCode: 'workflow.ac-open',
      title: `工作流节点 ${id} 待确认 AC`,
      titleI18n: { code: 'goals.title.workflow-ac-open', values: { node: id } },
      reason: reason || `AC 验证还没有收口（${outcome}）`,
      reasonI18n: reasonI18n ?? { code: 'workflow.ac-open', values: { outcome } },
      detail: ac.text, detailI18n: ac.i18n,
      actions: ['open-ledger', 'stop', 'close'].map(workflowBlockAction),
      pendingAcs: ac.pending, acCounts: ac.counts, ledgerOutcome: outcome,
      nextSentence,
      nextTwin: { code: 'goals.next.workflow-ac-open', values: { node: id, outcome, pending: pendingCount, total } },
      reasonSentence: nextSentence,
      reasonTwin: { code: 'goals.reason.workflow-ac-open', values: { node: id, outcome, pending: pendingCount, total } },
    }
  }
  const invalidReport = code === 'report-invalid' || /^workflow\.(?:method|design|investigate)-report/.test(code)
    || code.startsWith('workflow.review-schema') || code === 'workflow.deliverable-contract-failed'
  if (invalidReport) {
    const sentence = `工作流节点 ${id} 的报告不符合角色契约：修正后重试节点，或叫停/收口目标。`
    const actions = [...(node.retryEligibility?.allowed !== false ? ['retry'] : []), 'stop', 'close']
    return {
      blockCode: 'report-invalid',
      title: `工作流节点 ${id} 的报告不符合角色契约`,
      titleI18n: { code: 'goals.title.workflow-report-invalid', values: { node: id } },
      reason: reason || '节点报告不符合角色契约',
      reasonI18n: reasonI18n ?? { code: 'workflow.report-invalid' },
      detail: '修正报告后重试节点；不做了就叫停目标并收口归档。',
      detailI18n: { code: 'goals.detail.workflow-report-invalid' },
      actions: actions.map(workflowBlockAction),
      nextSentence: sentence,
      nextTwin: { code: 'goals.next.workflow-report-invalid', values: { node: id } },
      reasonSentence: sentence,
      reasonTwin: { code: 'goals.reason.workflow-report-invalid', values: { node: id } },
    }
  }
  const action = workflowHumanActionOf(node)
  const sentence = `工作流节点 ${id} 在等${action}：在验证台账里处理后继续。`
  return {
    blockCode: code,
    title: `工作流节点 ${id} 等待人工决定`,
    titleI18n: { code: 'goals.title.workflow-human', values: { node: id } },
    reason: reason || sentence,
    ...(reasonI18n ? { reasonI18n } : {}),
    detail: `${action}：在验证台账里处理后继续。`,
    actions: ['open-ledger', 'stop', 'close'].map(workflowBlockAction),
    nextSentence: sentence,
    nextTwin: workflowHumanFallbackNextTwinOf(node),
    reasonSentence: sentence,
    reasonTwin: workflowHumanFallbackReasonTwinOf(node),
  }
}

/** What a person has to do for one waiting workflow node; shared by the needs reason and the next-step banner. */
function workflowHumanActionOf(node) {
  switch (String(node?.taskRole ?? '')) {
    case 'confirm-target': return '确认被测候选版本'
    case 'confirm-contract': return '确认契约范围'
    case 'accept': return '完成人工验收'
    default: return '人工决定'
  }
}

function workflowHumanFallbackNextTwinOf(node) {
  const id = String(node?.id ?? '?')
  switch (String(node?.taskRole ?? '')) {
    case 'confirm-target': return { code: 'goals.next.workflow-confirm-target', values: { node: id } }
    case 'confirm-contract': return { code: 'goals.next.workflow-confirm-contract', values: { node: id } }
    case 'accept': return { code: 'goals.next.workflow-accept', values: { node: id } }
    default: return { code: 'goals.next.workflow-human', values: { node: id } }
  }
}

function workflowHumanFallbackReasonTwinOf(node) {
  const id = String(node?.id ?? '?')
  switch (String(node?.taskRole ?? '')) {
    case 'confirm-target': return { code: 'goals.reason.workflow-confirm-target', values: { node: id } }
    case 'confirm-contract': return { code: 'goals.reason.workflow-confirm-contract', values: { node: id } }
    case 'accept': return { code: 'goals.reason.workflow-accept', values: { node: id } }
    default: return { code: 'goals.reason.workflow-human', values: { node: id } }
  }
}

function workflowHumanSentenceOf(node) {
  const block = node?.block && typeof node.block === 'object' ? node.block : workflowNodeBlockOf(node)
  return block?.nextSentence ?? `工作流节点 ${node?.id ?? '?'} 在等${workflowHumanActionOf(node)}：在验证台账里处理后继续。`
}

function workflowHumanNextTwinOf(node) {
  const block = node?.block && typeof node.block === 'object' ? node.block : workflowNodeBlockOf(node)
  return block?.nextTwin ?? workflowHumanFallbackNextTwinOf(node)
}

function workflowHumanReasonTwinOf(node) {
  const block = node?.block && typeof node.block === 'object' ? node.block : workflowNodeBlockOf(node)
  return block?.reasonTwin ?? workflowHumanFallbackReasonTwinOf(node)
}

/** Stable `<field>I18n` twin for `nextActionOf`; mirrors its branches so the English UI never falls back to Chinese. */
function nextActionI18nOf(goal, { specState, need, passed, total, blockedBy, tickets = 0, missingScopeUcs = [], doneConditions = [],
  repoMissing = false, deployWait = [], manualPending = [], specError, vanishedAcIds = [], workflowWaiting = [] }) {
  if (goal.state === 'done') {
    const unmetList = (Array.isArray(doneConditions) ? doneConditions : []).filter(entry =>
      !(entry.id === 'all_acs_verified' && (goal.mode === 'delivery' || Number(total ?? 0) === 0))
      && entry.state !== 'met')
    if (unmetList.length) {
      const names = unmetList.map(entry => entry.label || entry.id).filter(Boolean).join(', ')
      return { code: 'goals.next.done-unmet', values: { unmet: unmetList.length, names } }
    }
    if (goal.mode === 'delivery' || Number(total ?? 0) === 0) return { code: 'goals.next.done-delivery' }
    return { code: 'goals.next.done' }
  }
  if (goal.stopped) return { code: 'goals.next.stopped' }
  if (goal.state === 'queued') {
    return blockedBy
      ? { code: 'goals.next.queued-blocked', values: { blockedBy } }
      : { code: 'goals.next.queued' }
  }
  if (repoMissing) return { code: 'goals.next.repo-missing' }
  if (workflowWaiting.length) return workflowHumanNextTwinOf(workflowWaiting[0])
  if (specState === 'missing') return { code: 'goals.next.spec-missing' }
  if (specState === 'parse-error') {
    return specError?.file
      ? { code: 'goals.next.spec-parse-error',
        values: { where: `${specError.file}${specError.line ? `:${specError.line}` : ''}` } }
      : { code: 'goals.next.spec-parse-error-generic' }
  }
  if (goal.phase === 'bootstrap') return { code: 'goals.next.bootstrap' }
  if (need === 'round-limit') return { code: 'goals.next.round-limit', values: { max: goal.maxRounds } }
  if (need === 'ticket-limit') return { code: 'goals.next.ticket-limit', values: { max: goal.maxTickets } }
  if (need === 'ac-unknown' && missingScopeUcs.length) {
    return { code: 'goals.next.ac-unknown-missing-scope', values: { ucs: missingScopeUcs.join(', ') } }
  }
  if (need === 'spec-drift') return { code: 'goals.next.spec-drift' }
  if (need === 'ac-confirm' && Array.isArray(vanishedAcIds) && vanishedAcIds.length && vanishedAcIds.length < total) {
    const gone = vanishedAcIds.slice(0, 2).join(', ')
    const more = vanishedAcIds.length - 2
    return more > 0
      ? { code: 'goals.next.ac-confirm-partial-more',
        values: { count: vanishedAcIds.length, gone, more } }
      : { code: 'goals.next.ac-confirm-partial', values: { count: vanishedAcIds.length, gone } }
  }
  if (need === 'ac-confirm') {
    const ids = manualPending.slice(0, 2).map(ac => String(ac?.id ?? ac?.acId ?? '')).filter(Boolean)
    if (!ids.length) return { code: 'goals.next.ac-confirm-empty' }
    const more = manualPending.length - 2
    return more > 0
      ? { code: 'goals.next.ac-confirm-more',
        values: { count: manualPending.length, ids: ids.join(', '), more } }
      : { code: 'goals.next.ac-confirm', values: { count: manualPending.length, ids: ids.join(', ') } }
  }
  if (deployWait.length) {
    const labels = deployWait.slice(0, 2)
      .map(item => `${item.ticket}${item.mr ? ` (MR !${item.mr})` : ''}`).join(', ')
    const more = deployWait.length - 2
    return more > 0
      ? { code: 'goals.next.deploy-wait-more', values: { labels, more } }
      : { code: 'goals.next.deploy-wait', values: { labels } }
  }
  if (!tickets && goal.state === 'active' && !goal.stopped && goal.phase !== 'bootstrap') {
    return { code: 'goals.next.no-tickets', values: { round: goal.round || 1 } }
  }
  if (need === 'ac-unknown') return { code: 'goals.next.ac-unknown' }
  if (goal.phase === 'verifying') {
    const missing = Math.max(0, Number(total) - Number(passed))
    return { code: 'goals.next.verifying', values: { missing } }
  }
  return { code: 'goals.next.round', values: { round: goal.round || 1, passed, total } }
}

/** Stable `<field>I18n` twin for `needsHumanReason` (same branches as the Chinese sentences in `reasons`). */
function needReasonI18nOf(goal, { kind, workflow, workflowWaiting = [], specError, vanishedAcIds = [],
  missingScopeUcs = [] }) {
  if (kind === 'workflow-human') {
    if (workflow?.readProblem) return { code: 'goals.reason.ledger-unreadable', values: { problem: workflow.readProblem } }
    return workflowHumanReasonTwinOf(workflowWaiting[0])
  }
  if (kind === 'ac-unknown' && missingScopeUcs.length) {
    return { code: 'goals.reason.ac-unknown-missing-scope', values: { ucs: missingScopeUcs.join(', ') } }
  }
  if (kind === 'stopped') return { code: 'goals.reason.stopped' }
  if (kind === 'spec-missing') return { code: 'goals.reason.spec-missing' }
  if (kind === 'spec-incomplete') return { code: 'goals.reason.spec-incomplete' }
  if (kind === 'spec-parse-error') {
    return specError
      ? { code: 'goals.reason.spec-parse-error',
        values: { file: specError.file ?? '', line: specError.line ?? '', message: specError.message ?? '' } }
      : { code: 'goals.reason.spec-parse-error-generic' }
  }
  if (kind === 'round-limit') return { code: 'goals.reason.round-limit', values: { max: goal.maxRounds } }
  if (kind === 'spec-drift') return { code: 'goals.reason.spec-drift', values: { count: vanishedAcIds.length } }
  if (kind === 'ticket-limit') return { code: 'goals.reason.ticket-limit', values: { max: goal.maxTickets } }
  if (kind === 'ac-confirm') {
    if (vanishedAcIds.length) {
      const gone = vanishedAcIds.slice(0, 2).join(', ')
      const more = vanishedAcIds.length - 2
      return more > 0
        ? { code: 'goals.reason.ac-confirm-drift-more',
          values: { count: vanishedAcIds.length, gone, more } }
        : { code: 'goals.reason.ac-confirm-drift', values: { count: vanishedAcIds.length, gone } }
    }
    return { code: 'goals.reason.ac-confirm' }
  }
  if (kind === 'ac-unknown') return { code: 'goals.reason.ac-unknown' }
  if (kind === 'repo-missing') return { code: 'goals.reason.repo-missing' }
  return null
}

function nextActionOf(goal, { specState, need, passed, total, probe, blockedBy, tickets = 0, missingScopeUcs = [], doneConditions = [],
  repoMissing = false, deployWait = [], manualPending = [], specError, vanishedAcIds = [], workflowWaiting = [] }) {
  // A goal can be closed before its conditions are met (goal.close keeps the evidence, it does not manufacture any), so
  // "done" must not read as "verified" unless every doneWhen actually landed.
  if (goal.state === 'done') {
    const unmetList = (Array.isArray(doneConditions) ? doneConditions : []).filter(entry =>
      !(entry.id === 'all_acs_verified' && (goal.mode === 'delivery' || Number(total ?? 0) === 0))
      && entry.state !== 'met')
    if (unmetList.length) {
      const names = unmetList.map(entry => entry.label || entry.id).filter(Boolean).join('、')
      return `目标已收口：还有 ${unmetList.length} 条完成条件没有达成${names ? `（${names}）` : ''}，证据都留在目标里。`
    }
    if (goal.mode === 'delivery' || Number(total ?? 0) === 0) {
      return '目标已完成：交付已验收（交付型：按合并+部署判定）。'
    }
    return '目标已完成：验收通过，范围内 AC 都有通过证据。'
  }
  if (goal.stopped) return '目标已停止：确认后关闭，或有新范围时改范围重开。'
  if (goal.state === 'queued') {
    // Naming the goal that holds the slot is the difference between "something is running" and "wait for that one".
    return blockedBy
      ? `同仓已有 ${blockedBy} 在收敛：等它结束后本目标自动开始。`
      : '同仓已有收敛中的目标：等它结束后本目标自动开始。'
  }
  // The repository being gone is not something to fix by writing a spec table: the AC frozen on the goal still exist,
  // and the sentences about specs would send a person to edit a file that no longer belongs to any repository entry.
  if (repoMissing) return '目标的仓库不在配置里：改范围或恢复仓库，然后再继续。'
  // AC-029：人工节点的等待优先于「先去建单」；否则最显眼的下一步会把人引向错误动作。
  if (workflowWaiting.length) return workflowHumanSentenceOf(workflowWaiting[0])
  if (specState === 'missing') return '先补用例规格（AC 表）：补齐后本轮按契约判定，否则按交付型收敛。'
  if (specState === 'parse-error') {
    return specError?.file
      ? `先修 AC 表：${specError.file}${specError.line ? `:${specError.line}` : ''} 解析失败——按报错改好这张表再继续。`
      : '先修 AC 表：解析报错已经指明文件与行号。'
  }
  if (goal.phase === 'bootstrap') return '自举：先补用例规格，下一轮按规格收敛。'
  if (need === 'round-limit') return `已达 ${goal.maxRounds} 轮硬上限：改范围时调高轮次上限；不做了就「叫停」再「收口归档」。`
  if (need === 'ticket-limit') return `已达 ${goal.maxTickets} 张工单硬上限：改范围时调高工单上限；不做了就「叫停」再「收口归档」。`
  if (need === 'ac-unknown' && missingScopeUcs.length) {
    return `范围里的 ${missingScopeUcs.join('、')} 在规格里找不到：改范围，或先补这几条用例。`
  }
  // A pending human confirmation outranks「还没有工单」: both can be true at once, and the person is the blocker — telling
  // them to go create Tickets first buries the one thing only a human can do.
  if (need === 'spec-drift') {
    return '范围里的 AC 已不在用例表里：确认范围，或把用例编号改回来（编号变了要重新开目标）。'
  }
  // §5.4: name the ACs a person has to judge —「有 AC 等待人工确认」alone leaves them hunting the list, and the queue can
  // hold several rows whose ids differ only by the last digit.
  // Partial drift first: the ACs that left the table cannot be judged from evidence at all, so the sentence leads with
  // them and keeps the remaining human rows second.
  if (need === 'ac-confirm' && Array.isArray(vanishedAcIds) && vanishedAcIds.length && vanishedAcIds.length < total) {
    const gone = vanishedAcIds.slice(0, 2).join('、')
    const more = vanishedAcIds.length > 2 ? `、另 ${vanishedAcIds.length - 2} 条` : ''
    return `${vanishedAcIds.length} 条 AC 已不在用例表里（${gone}${more}）：改范围，或在表里把编号补回来；其余待人工确认的 AC 请在证据里给出通过与未达成。`
  }
  if (need === 'ac-confirm') {
    const ids = manualPending.slice(0, 2).map(ac => String(ac?.id ?? ac?.acId ?? '')).filter(Boolean)
    if (!ids.length) return '有 AC 等待人工确认：请在证据里给出通过或未达成。'
    const more = manualPending.length > 2 ? `、另 ${manualPending.length - 2} 条` : ''
    return `有 ${manualPending.length} 条 AC 等待人工确认：${ids.join('、')}${more}。请在证据里给出通过或未达成。`
  }
  // A merged Ticket on a `deployed` repository is not accepted until the deploy of that exact head succeeds; without
  // naming it the goal sits in 等部署 with只一句「0/1 条通过」and nobody knows what to wait for.
  if (deployWait.length) {
    const labels = deployWait.slice(0, 2).map(item => `${item.ticket}${item.mr ? `（MR !${item.mr}）` : ''}`)
      .concat(deployWait.length > 2 ? [`另 ${deployWait.length - 2} 张`] : [])
    return `等部署：${labels.join('、')}已合并，但还没有与合并 head 一致的成功部署——UAT 仓库按部署判定，部署不上不算过。`
  }
  // Convergence has its own round, but nothing in the panel starts the work: a loop goal with no Ticket waits forever
  // while the sheet says "0/3 条 AC 有通过证据" as if something were running.
  if (!tickets && goal.state === 'active' && !goal.stopped && goal.phase !== 'bootstrap') {
    return `第 ${goal.round || 1} 轮：范围内还没有工单——先去队列建单，本目标按规格验收；面板不会替你拆单。`
  }
  if (need === 'ac-unknown') return '范围内没有 AC：请先绑定用例或 AC。'
  // 等验收 has the same trap as 等部署: acceptance landed, the range is not fully verified, and the generic round sentence
  // reads as "still working" while only a person can move it. Say what is missing.
  if (goal.phase === 'verifying') {
    const missing = Math.max(0, Number(total) - Number(passed))
    return `已合并并验收通过，但范围内还有 ${missing} 条 AC 没有通过证据：在证据里给出判定，或改范围。`
  }
  return `第 ${goal.round || 1} 轮：${passed}/${total} 条 AC 有通过证据。`
}

function actionsOf(goal, { need, blockedBy }) {
  if(goal.inspection)return goal.inspection.result==='running'?['goal.stop']:['goal.reconcile']
  if (goal.state === 'done') return []
  if (goal.stopped) return ['goal.resume', 'goal.close', 'goal.range', 'goal.notify', 'correction.create', 'goal.delete']
  // A queued goal whose repository is held by another loop goal cannot be opened at all (goal.open returns 409), so the
  // projection must not offer that button. §13.5 gives `goal.range` the entry 「stopped/queued『沿用/改范围』」and
  // `setRange` has no queued guard, so a queued goal can still narrow its range while it waits — that is the honest move
  // the queue used to lack, next to cancel.
  if (goal.state === 'queued') {
    return blockedBy ? ['goal.range', 'goal.notify', 'goal.cancel', 'goal.delete']
      : ['goal.open', 'goal.range', 'goal.notify', 'goal.cancel', 'goal.delete']
  }
  if (goal.state === 'blocked') return ['goal.stop', 'goal.range', 'goal.notify', 'correction.create', 'goal.delete']
  // §13.5: while the repository has no AC table the only forward moves are a drafting ticket, a group nudge, a chase,
  // or a stop. §7.7 adds the Method Pack initialization entrance beside the drafting ticket.
  if (goal.phase === 'bootstrap') return ['spec.draft', 'method.init', 'spec.ask', 'spec.nudge', 'goal.stop', 'goal.notify', 'correction.create']
  // §13.4/§13.5: the active header holds at most three actions and 改范围 has its entry only while stopped, queued or
  // blocked (an active goal changes range through the blocked sheet / after a stop). Keeping it here made four.
  const actions = ['goal.stop', 'goal.notify', 'correction.create']
  if (need === 'ac-confirm') actions.push('ac.confirm')
  return actions
}

export { GOAL_ID }
