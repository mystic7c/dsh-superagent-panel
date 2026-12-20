// Contract load-replay verification: repeatable fixture load, p95 metrics, and the replay/fault/access/backend suite.
// Pure measurement helpers live here; the CLI lives in scripts/load-replay.mjs. No external model or platform is called.
import { mkdtemp, rm } from 'node:fs/promises'
import { readFileSync as readJsonSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Engine, percentileOf } from './engine.js'
import { CoordinationStore } from './coordination.js'
import { WorkflowStore, runUsageTokensOf, runExitUnconfirmed, settlementOutcomeOfTicket } from './workflow-store.js'
import { guardDecision } from './decision-request.js'
import { StaleDecisionArchive } from './stale-decision.js'
import { evaluateRoleGuard, GUARD_CODES } from './role-guard.js'
import { availabilityOf } from './backend-capability.js'
import { poolStatus, poolFull } from './concurrency.js'

export const LOAD_PROFILE = Object.freeze({
  targetGoals: 100,
  activeGoals: 10,
  maxMembersPerCollab: 4,
  dynamicTasks: 12,
  proactiveMessages: 40,
  maxConcurrent: 2,
})

export const SCENARIO_ORDER = Object.freeze(['replay', 'fault', 'access', 'backend'])
export const DEFAULT_THRESHOLD_MS = 1000
export const DEFAULT_SAMPLES = 30
export const DEFAULT_WARMUP = 3
export const DEFAULT_EXIT_DELAY_MS = 20

const FAILURE_CODES = Object.freeze({
  thresholdExceeded: 'load.threshold-exceeded',
  insufficientSamples: 'load.insufficient-samples',
  nonFiniteSample: 'load.non-finite-sample',
  thresholdInvalid: 'load.threshold-invalid',
})
const LOAD_SCENARIO_ID = 'AC-LOAD-REPLAY-01'
const SUITE_SCENARIO_ID = 'AC-LOAD-REPLAY-02'
const FIXTURE_ACTOR = Object.freeze({ id: 'load-replay-fixture', kind: 'system' })
const BUILTIN_ROLE_IDS = Object.freeze([
  'role-builtin-coordinator',
  'role-builtin-investigator',
  'role-builtin-implementer',
  'role-builtin-reviewer',
])

function packageInfo() {
  try {
    const parsed = JSON.parse(readJsonSync(new URL('../../package.json', import.meta.url), 'utf8'))
    return { name: String(parsed.name ?? 'dsh-superagent-panel'), version: String(parsed.version ?? 'unknown') }
  } catch {
    return { name: 'dsh-superagent-panel', version: 'unknown' }
  }
}

function roundMs(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1000) / 1000 : value
}

function envInfo(stateDirIsolated) {
  const pkg = packageInfo()
  return {
    target: { name: pkg.name, version: pkg.version, confirmed: false, contractRevision: 1, note: '被测版本未确认（契约 revision 1）' },
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      fixture: true,
      stateDirIsolated: stateDirIsolated === true,
      generatedAt: new Date().toISOString(),
    },
  }
}

function expect(condition, code, message) {
  if (!condition) throw Object.assign(new Error(message), { code })
}

/**
 * Summarize a latency sample set. p95 uses the repository's existing nearest-rank percentileOf over sorted samples.
 * A metric fails on insufficient/invalid samples or when p95 exceeds the threshold.
 */
export function summarizeMetric({ metric, scenarioId, samplesMs, thresholdMs, limit } = /** @type {any} */ ({})) {
  const samples = Array.isArray(samplesMs) ? samplesMs.slice() : []
  const sampleCount = samples.length
  const base = { metric, scenarioId, sampleCount, samplesMs: samples, distribution: null, p95Ms: null, thresholdMs }
  const failed = (code, message, observedP95Ms = null) => ({
    ...base,
    p95Ms: observedP95Ms,
    verdict: 'fail',
    failure: { metric, observedP95Ms, thresholdMs, sampleCount, scenarioId, code, message },
  })
  if (!Number.isFinite(thresholdMs) || thresholdMs <= 0) {
    return failed(FAILURE_CODES.thresholdInvalid, `${metric} 阈值无效：${String(thresholdMs)}（场景 ${scenarioId}）`)
  }
  if (!sampleCount) {
    return failed(FAILURE_CODES.insufficientSamples, `${metric} 样本不足：0 个样本，阈值 ${thresholdMs}ms（场景 ${scenarioId}）`)
  }
  if (samples.some(value => typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
    return failed(FAILURE_CODES.nonFiniteSample, `${metric} 样本含非有限或负值，无法判定阈值 ${thresholdMs}ms（样本量 ${sampleCount}，场景 ${scenarioId}）`)
  }
  if (Number.isFinite(limit) && sampleCount < limit) {
    return failed(FAILURE_CODES.insufficientSamples, `${metric} 样本不足：${sampleCount}/${limit}，阈值 ${thresholdMs}ms（场景 ${scenarioId}）`)
  }
  const sorted = samples.slice().sort((a, b) => a - b)
  const p95Ms = percentileOf(sorted, 0.95)
  const distribution = {
    min: sorted[0],
    p50: percentileOf(sorted, 0.5),
    p90: percentileOf(sorted, 0.9),
    p95: p95Ms,
    p99: percentileOf(sorted, 0.99),
    max: sorted[sorted.length - 1],
    mean: sorted.reduce((sum, value) => sum + value, 0) / sampleCount,
  }
  if (p95Ms > thresholdMs) {
    return {
      ...base,
      distribution,
      p95Ms,
      verdict: 'fail',
      failure: {
        metric, observedP95Ms: p95Ms, thresholdMs, sampleCount, scenarioId,
        code: FAILURE_CODES.thresholdExceeded,
        message: `${metric} p95=${p95Ms}ms 超过阈值 ${thresholdMs}ms（样本量 ${sampleCount}，场景 ${scenarioId}）`,
      },
    }
  }
  return { ...base, distribution, p95Ms, verdict: 'pass', failure: null }
}

function baseGoal({ id, objective, state, nowMs }) {
  const at = Math.floor(nowMs / 1000)
  return {
    id,
    objective,
    repo: 'load',
    env: 'uat',
    mode: 'delivery',
    state,
    phase: 'testing',
    round: 0,
    maxRounds: 3,
    maxTickets: 5,
    policy: { mode: 'delivery', maxRounds: 3, maxTickets: 5 },
    scope: [],
    participants: [],
    doneWhen: [],
    specs: { path: 'docs/specs/use-cases', digest: '', acCount: 0, acIds: [] },
    issues: [],
    acResults: {},
    corrections: [],
    activity: [{ at: new Date(nowMs).toISOString(), kind: 'open', text: '目标已创建' }],
    stopped: false,
    createdAt: at,
    updatedAt: at,
  }
}

async function seedLoadFixture(engine, stateDir) {
  const nowMs = Date.now()
  await engine.goals.atomic(state => {
    state.goals = []
    state.next = LOAD_PROFILE.targetGoals + 1
    for (let index = 0; index < LOAD_PROFILE.targetGoals; index += 1) {
      const id = `G-${String(index + 1).padStart(6, '0')}`
      const active = index < LOAD_PROFILE.activeGoals
      state.goals.push(baseGoal({
        id,
        objective: `约定负载目标 ${index + 1}`,
        state: active ? 'active' : 'done',
        nowMs,
      }))
    }
    return state.goals
  })

  const activeGoals = engine.goals.list().filter(goal => goal.state === 'active').slice(0, LOAD_PROFILE.activeGoals)
  const collabs = []
  const totalTasks = LOAD_PROFILE.dynamicTasks
  const baseTasks = Math.floor(totalTasks / Math.max(1, activeGoals.length))
  const extraTasks = totalTasks - baseTasks * Math.max(1, activeGoals.length)
  let taskNumber = 0
  for (let ci = 0; ci < activeGoals.length; ci += 1) {
    const goal = activeGoals[ci]
    const collab = await engine.coordination.createCollaboration({
      goalId: goal.id,
      title: `负载协同 ${ci + 1}`,
      objective: '约定负载下的协同成员、动态任务与主动消息',
    }, { actor: FIXTURE_ACTOR })
    collabs.push(collab)
    const members = []
    for (let mi = 0; mi < LOAD_PROFILE.maxMembersPerCollab; mi += 1) {
      const instance = await engine.roles.createInstance({
        roleId: BUILTIN_ROLE_IDS[mi % BUILTIN_ROLE_IDS.length],
        goalId: goal.id,
        collaborationId: collab.id,
        name: `负载成员 ${ci + 1}-${mi + 1}`,
        status: 'idle',
        idempotencyKey: `load-${collab.id}-member-${mi + 1}`,
      }, { actor: FIXTURE_ACTOR })
      members.push(instance)
    }
    const taskCount = baseTasks + (ci < extraTasks ? 1 : 0)
    if (taskCount > 0) {
      const tasks = Array.from({ length: taskCount }, (_, ti) => {
        taskNumber += 1
        const member = members[ti % members.length]
        return {
          key: `task-${taskNumber}`,
          title: `动态任务 ${taskNumber}`,
          description: `约定负载动态任务 ${taskNumber}`,
          assigneeInstanceId: member.id,
          roleId: member.roleId,
        }
      })
      await engine.coordination.proposePlan(collab.id, {
        goalId: goal.id,
        title: `负载计划 ${ci + 1}`,
        tasks,
      }, { actor: FIXTURE_ACTOR })
    }
    for (let msgIndex = 0; msgIndex < LOAD_PROFILE.proactiveMessages / LOAD_PROFILE.activeGoals; msgIndex += 1) {
      const from = members[msgIndex % members.length]
      const to = members[(msgIndex + 1) % members.length]
      await engine.coordination.addMessage(collab.id, {
        fromInstanceId: from.id,
        toInstanceId: to.id,
        kind: 'note',
        body: `主动消息 ${ci + 1}-${msgIndex + 1}`,
        clientId: `load-msg-${ci + 1}-${msgIndex + 1}`,
      }, { actor: FIXTURE_ACTOR })
    }
  }
  // Occupy both shared pool slots (maxConcurrent=2) on the first collaboration.
  const firstCollab = collabs[0]
  const firstInstances = engine.roles.allInstances().filter(instance => instance.scope?.collaborationId === firstCollab.id)
  for (let runIndex = 0; runIndex < LOAD_PROFILE.maxConcurrent; runIndex += 1) {
    await engine.coordination.reserveRun(firstCollab.id, `load-replay:run:${runIndex + 1}`, 'worker', firstInstances[runIndex].id, {})
  }
  return { activeGoals, collabs }
}

function observeLoad(engine, config) {
  const cstate = engine.coordination.allState()
  const goalList = engine.goals.list()
  const activeGoals = goalList.filter(goal => goal.state === 'active')
  const collabList = cstate.collaborations
  const instances = engine.roles.allInstances()
  const memberCounts = collabList.map(collab => instances.filter(instance => instance.scope?.collaborationId === collab.id).length)
  const dynamicTasks = cstate.plans.reduce((sum, plan) => sum + (Array.isArray(plan.tasks) ? plan.tasks.length : 0), 0)
  const proactiveMessages = cstate.messages.length
  const concurrentRuns = collabList.reduce((sum, collab) => sum
    + (collab.budget?.reservations ?? []).filter(entry => entry?.state === 'reserved').length, 0)
  const pool = poolStatus({ engine, goalId: activeGoals[0]?.id ?? '', config })
  return {
    goals: goalList.length,
    activeGoals: activeGoals.length,
    collaborations: collabList.length,
    maxMembersPerCollab: memberCounts.length ? Math.max(...memberCounts) : 0,
    dynamicTasks,
    proactiveMessages,
    concurrentRuns,
    poolLimit: pool.limit,
    poolFull: poolFull(pool),
  }
}

function fixtureConfig(stateDir) {
  return {
    enabled: false,
    repos: [{ id: 'load', name: 'Load fixture', repo: stateDir }],
    defaultRepo: 'load',
    executor: { maxConcurrent: LOAD_PROFILE.maxConcurrent },
  }
}

/**
 * Run the contract load fixture in an isolated temp state dir, sample read paths and stop acceptance, and report the
 * fixture backend exit separately (never treated as a real model/backend exit).
 */
export async function runLoad(options = {}) {
  const {
    samples = DEFAULT_SAMPLES,
    warmup = DEFAULT_WARMUP,
    thresholdMs = DEFAULT_THRESHOLD_MS,
    exitDelayMs = DEFAULT_EXIT_DELAY_MS,
    exitConfirmed = true,
    clock = () => performance.now(),
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  } = options
  if (!Number.isInteger(samples) || samples < 1) throw new Error(`samples 必须为正整数：${String(samples)}`)
  if (!Number.isInteger(warmup) || warmup < 0) throw new Error(`warmup 必须为非负整数：${String(warmup)}`)
  if (!Number.isFinite(thresholdMs) || thresholdMs <= 0) throw new Error(`threshold-ms 必须为正数：${String(thresholdMs)}`)
  if (!Number.isFinite(exitDelayMs) || exitDelayMs < 0) throw new Error(`exit-delay-ms 必须为非负数：${String(exitDelayMs)}`)

  const stateDir = await mkdtemp(join(tmpdir(), 'load-replay-load-'))
  const config = fixtureConfig(stateDir)
  const engine = new Engine({
    stateDir,
    log: () => {},
    deps: { loadConfig: () => ({ exists: true, config, tokens: {} }) },
  })
  try {
    await engine.load()
    const { activeGoals, collabs } = await seedLoadFixture(engine, stateDir)
    const observed = observeLoad(engine, config)

    const stateReadSamples = []
    for (let i = 0; i < warmup; i += 1) await engine.readGoalsView()
    for (let i = 0; i < samples; i += 1) {
      const startedAt = clock()
      const view = await engine.readGoalsView()
      const elapsed = clock() - startedAt
      expect(view && Array.isArray(view.goals) && view.goals.length === LOAD_PROFILE.targetGoals,
        'load.fixture-state', `状态读取返回 ${view?.goals?.length ?? '无'} 个目标`)
      stateReadSamples.push(elapsed)
    }

    const detailSamples = []
    const detailGoalId = activeGoals[0].id
    const detailGoal = engine.goals.get(detailGoalId)
    const detailCollabId = collabs[0].id
    const readDetail = () => {
      engine.goalView(engine.goals.get(detailGoalId))
      engine.goals.workflowView(detailGoal)
      engine.coordination.collaborationView(detailCollabId)
    }
    for (let i = 0; i < warmup; i += 1) readDetail()
    for (let i = 0; i < samples; i += 1) {
      const startedAt = clock()
      readDetail()
      detailSamples.push(clock() - startedAt)
    }

    const stopSamples = []
    const exitStartedAt = clock()
    for (const goal of activeGoals) {
      const startedAt = clock()
      await engine.goals.stop(goal.id, { note: '约定负载停止受理采样' })
      const elapsed = clock() - startedAt
      expect(engine.goals.get(goal.id)?.stopped === true, 'load.stop-not-persisted',
        `目标 ${goal.id} 停止受理后未持久化 stopped=true`)
      stopSamples.push(elapsed)
    }
    const stopElapsed = clock() - exitStartedAt
    if (exitDelayMs > stopElapsed) await sleep(exitDelayMs - stopElapsed)
    const exitMs = exitConfirmed === false ? null : roundMs(clock() - exitStartedAt)

    const metrics = {
      stateRead: summarizeMetric({ metric: 'stateRead', scenarioId: LOAD_SCENARIO_ID, samplesMs: stateReadSamples, thresholdMs }),
      detailRead: summarizeMetric({ metric: 'detailRead', scenarioId: LOAD_SCENARIO_ID, samplesMs: detailSamples, thresholdMs }),
    }
    const stopAccepted = summarizeMetric({ metric: 'stopAccepted', scenarioId: LOAD_SCENARIO_ID, samplesMs: stopSamples, thresholdMs })
    const exit = {
      exitMs,
      exitConfirmed: exitConfirmed !== false,
      backend: 'fixture',
      fixture: true,
      status: exitConfirmed === false ? 'unconfirmed' : 'exited',
      exitDelayMs,
      note: '夹具后端模拟退出；真实后端退出耗时未实测。停止已受理≠后台已退出。',
    }
    const failures = [metrics.stateRead.failure, metrics.detailRead.failure, stopAccepted.failure].filter(Boolean)
    const info = envInfo(true)
    return {
      schemaVersion: 1,
      kind: 'load',
      scenarioId: LOAD_SCENARIO_ID,
      ...info,
      load: { profile: LOAD_PROFILE, observed },
      metrics,
      stop: { stopAccepted, exit },
      failures,
      verdict: failures.length ? 'fail' : 'pass',
    }
  } finally {
    try { engine.stop() } catch {}
    await rm(stateDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function replayScenario({ stateDir, step, expect: ensure }) {
  let applied = 0
  await step('decision-replay', async () => {
    const call = key => guardDecision({
      stateDir: join(stateDir, 'decisions'),
      goalId: 'G-REPLAY-1',
      action: 'goal.load-replay',
      payload: { note: 'replay-fixture' },
      snapshot: { fixture: 'replay', requestKey: key },
      requestKey: key,
      apply: async () => {
        applied += 1
        return { ok: true, applied }
      },
    })
    const first = await call('replay-key-1')
    const second = await call('replay-key-1')
    ensure(first?.replayed !== true, 'replay.first-not-replayed', '首次请求不应标记 replayed')
    ensure(second?.replayed === true, 'replay.second-replayed', '同键第二次请求应标记 replayed')
    ensure(applied === 1, 'replay.apply-once', `同键重放只能执行一次副作用，实际 ${applied} 次`)
    ensure(second?.ok === true && second?.applied === 1, 'replay.same-result', '重放应返回首次提交的结果')
    return { requestKey: 'replay-key-1', appliedCount: applied, secondReplayed: true, resultApplied: second.applied }
  })
  await step('message-replay', async () => {
    const store = new CoordinationStore({ stateDir: join(stateDir, 'coordination'), log: () => {} })
    await store.load()
    const collab = await store.createCollaboration({ goalId: 'G-REPLAY-1', title: '消息重放协同' }, { actor: FIXTURE_ACTOR })
    const input = { fromInstanceId: 'A-REPLAY-1', kind: 'note', body: '同键消息只落一次', clientId: 'replay-msg-1' }
    const first = await store.addMessage(collab.id, input, { actor: FIXTURE_ACTOR })
    const second = await store.addMessage(collab.id, input, { actor: FIXTURE_ACTOR })
    const count = store.collaborationView(collab.id).messages.length
    ensure(first.id === second.id, 'replay.message-same-id', `同 clientId 应返回同一条消息：${first.id} vs ${second.id}`)
    ensure(count === 1, 'replay.message-once', `同 clientId 只能落一条消息，实际 ${count}`)
    return { messageId: first.id, messageCount: count }
  })
}

async function faultScenario({ stateDir, step, expect: ensure }) {
  await step('crash-reservation', async () => {
    const wfDir = join(stateDir, 'workflow')
    const goalId = 'G-FAULT-1'
    const first = new WorkflowStore({ stateDir: wfDir, goalId })
    await first.load()
    const claimed = await first.claim('fault-crash-owner')
    ensure(claimed?.ok === true, 'fault.crash.claim', '首次工作流所有权认领失败')
    const reserved = await first.reserveAttempt({ id: 'collaboration:crash-run-1', goalId, kind: 'worker' })
    ensure(reserved?.ok === true, 'fault.crash.reserve', '崩溃前运行预留失败')
    const restarted = new WorkflowStore({ stateDir: wfDir, goalId, isAlive: () => false, pid: process.pid })
    try {
      await restarted.load()
      const reclaimed = await restarted.claim('fault-crash-owner-restarted')
      ensure(reclaimed?.ok === true, 'fault.crash.reclaim', '重启后工作流所有权接管失败')
      const summary = restarted.budgetSummary()
      const entry = summary.reservations.find(item => item.id === 'collaboration:crash-run-1')
      ensure(entry?.state === 'unknown', 'fault.crash.reservation-unknown',
        `崩溃重启后预留应保留为 unknown，实际 ${entry?.state ?? '缺失'}`)
      ensure(entry?.usageReported === false, 'fault.crash.usage-unknown', '崩溃预留的用量必须记为未知而非 0')
      ensure(summary.tokens === 0, 'fault.crash.no-charge', `未知退出不应计入已确认用量，实际 ${summary.tokens}`)
      return { reservationId: entry.id, state: entry.state, usageReported: entry.usageReported, chargedTokens: summary.tokens }
    } finally {
      first.close()
      restarted.close()
    }
  })
  await step('unknown-exit', async () => {
    const unconfirmed = runExitUnconfirmed({ exitConfirmed: false })
    const confirmed = runExitUnconfirmed({ exitConfirmed: true })
    ensure(unconfirmed === true, 'fault.unknown.unconfirmed-flag', 'exitConfirmed=false 必须判为未确认退出')
    ensure(confirmed === false, 'fault.unknown.confirmed-flag', 'exitConfirmed=true 不应判为未确认退出')
    const unknownOutcome = settlementOutcomeOfTicket({ status: 'working', run: { id: 'run-unknown', exitConfirmed: false } })
    const consumedOutcome = settlementOutcomeOfTicket({ status: 'working', run: { id: 'run-confirmed', exitConfirmed: true } })
    ensure(unknownOutcome.outcome === 'unknown', 'fault.unknown.settlement', `未确认退出应结算为 unknown，实际 ${unknownOutcome.outcome}`)
    ensure(consumedOutcome.outcome === 'consumed', 'fault.unknown.consumed', `确认退出应结算为 consumed，实际 ${consumedOutcome.outcome}`)
    return { unconfirmedOutcome: unknownOutcome.outcome, reason: unknownOutcome.reason, confirmedOutcome: consumedOutcome.outcome }
  })
  await step('lost-receipt', async () => {
    const store = new CoordinationStore({ stateDir: join(stateDir, 'coordination'), log: () => {} })
    await store.load()
    const collab = await store.createCollaboration({ goalId: 'G-FAULT-2', title: '丢回执协同' }, { actor: FIXTURE_ACTOR })
    const message = await store.addMessage(collab.id, {
      fromInstanceId: 'A-SENDER', toInstanceId: 'A-RECEIVER', kind: 'note', body: '需要回执的消息', clientId: 'receipt-msg-1',
    }, { actor: FIXTURE_ACTOR })
    const lost = await store.recordDeliveryOutcome(collab.id, message.id, 'A-RECEIVER', { delivered: false, error: 'receipt lost' })
    const lostReceipt = lost.message.receipts.find(item => item.instanceId === 'A-RECEIVER')
    ensure(lost.changed === true && lostReceipt?.deliveryStatus === 'failed', 'fault.receipt.lost',
      `丢回执应记录 failed，实际 ${lostReceipt?.deliveryStatus ?? '缺失'}`)
    ensure(lostReceipt?.retryable === true && lostReceipt?.deliveryAttempts === 1, 'fault.receipt.retryable',
      '丢回执后应可重试且记录首次投递尝试')
    const retried = await store.recordDeliveryOutcome(collab.id, message.id, 'A-RECEIVER', { delivered: true })
    const deliveredReceipt = retried.message.receipts.find(item => item.instanceId === 'A-RECEIVER')
    ensure(deliveredReceipt?.deliveryStatus === 'delivered' && deliveredReceipt?.deliveryAttempts === 2, 'fault.receipt.retry-delivered',
      `重试后应 confirmed delivered 且尝试 2 次，实际 ${deliveredReceipt?.deliveryStatus} / ${deliveredReceipt?.deliveryAttempts}`)
    return { messageId: message.id, lost: lostReceipt.deliveryStatus, delivered: deliveredReceipt.deliveryStatus, attempts: deliveredReceipt.deliveryAttempts }
  })
}

async function accessScenario({ stateDir, step, expect: ensure }) {
  await step('forged-identity', async () => {
    const guardDir = join(stateDir, 'guard')
    let error
    try {
      await guardDecision({
        stateDir: guardDir,
        goalId: 'G-ACCESS-1',
        action: 'goal.load-replay',
        requestKey: 'forged-key-1',
        snapshot: { fixture: 'forged-identity' },
        payload: { note: '伪造身份', actor: { kind: 'human', id: 'spoofed-user' } },
        apply: async () => ({ ok: true, applied: 1 }),
      })
    } catch (caught) { error = caught }
    ensure(error?.code === 'decision.forged-identity', 'access.forged.rejected',
      `伪造身份应被以 decision.forged-identity 拒绝，实际 ${error?.code ?? '未拒绝'}`)
    const rows = await new StaleDecisionArchive({ stateDir: guardDir }).list({
      scope: 'goal', goalId: 'G-ACCESS-1', reasonCode: 'forged-identity',
    })
    ensure(rows.length >= 1, 'access.forged.archived', '伪造身份拒绝必须归档留痕')
    return { rejected: true, code: error.code, archived: rows.length, reasonCode: rows[0].reasonCode }
  })
  await step('cross-goal', async () => {
    const guardDir = join(stateDir, 'guard')
    let appliedB = 0
    await guardDecision({
      stateDir: guardDir, goalId: 'G-ACCESS-A', action: 'goal.load-replay', requestKey: 'cross-goal-key',
      snapshot: { fixture: 'cross-goal' }, payload: { note: '跨目标重放' }, apply: async () => ({ ok: true, goal: 'G-ACCESS-A' }),
    })
    let error
    try {
      await guardDecision({
        stateDir: guardDir, goalId: 'G-ACCESS-B', action: 'goal.load-replay', requestKey: 'cross-goal-key',
        snapshot: { fixture: 'cross-goal' }, payload: { note: '跨目标重放' }, apply: async () => { appliedB += 1; return { ok: true, goal: 'G-ACCESS-B' } },
      })
    } catch (caught) { error = caught }
    ensure(error?.code === 'decision.cross-goal', 'access.cross-goal.rejected',
      `跨目标重放应被以 decision.cross-goal 拒绝，实际 ${error?.code ?? '未拒绝'}`)
    ensure(appliedB === 0, 'access.cross-goal.no-apply', `跨目标请求不得执行副作用，实际执行 ${appliedB} 次`)
    const rows = await new StaleDecisionArchive({ stateDir: guardDir }).list({
      scope: 'goal', goalId: 'G-ACCESS-B', reasonCode: 'cross-goal',
    })
    ensure(rows.length >= 1, 'access.cross-goal.archived', '跨目标拒绝必须归档留痕')
    return { rejected: true, code: error.code, appliedB, archived: rows.length, reasonCode: rows[0].reasonCode }
  })
  await step('expired-request', async () => {
    const store = new CoordinationStore({ stateDir: join(stateDir, 'coordination'), log: () => {} })
    await store.load()
    const collab = await store.createCollaboration({ goalId: 'G-ACCESS-C', title: '过期请求协同' }, { actor: FIXTURE_ACTOR })
    const result = await store.addMessage(collab.id, {
      kind: 'note', body: '引用旧计划版本的过期请求', clientId: 'expired-msg-1', planId: 'P-000001', planRevision: 0,
    }, { actor: FIXTURE_ACTOR })
    ensure(result?.stale === true && result?.archived === true && result?.status === 409, 'access.expired.rejected',
      `过期请求应被拒绝并归档，实际 stale=${result?.stale} archived=${result?.archived} status=${result?.status}`)
    const rows = await store.staleArchive.list({ scope: 'coordination', goalId: 'G-ACCESS-C' })
    ensure(rows.some(row => row.reasonCode === 'plan-revision-changed'), 'access.expired.archived',
      '过期请求必须归档且原因可定位')
    const count = store.collaborationView(collab.id).messages.length
    ensure(count === 0, 'access.expired.no-message', `过期请求不得落成消息，实际 ${count}`)
    return { rejected: true, status: result.status, reasonCode: result.reasonCode, archived: rows.length, messageCount: count }
  })
}

async function backendScenario({ stateDir, step, expect: ensure }) {
  await step('missing-capability', async () => {
    const preset = 'load-replay-missing-preset'
    const availability = await availabilityOf({
      backend: 'dsh',
      preset,
      ctx: { get: name => (name === 'agentPresets' ? { list: async () => ['default'] } : undefined) },
    })
    ensure(availability.state === 'missing', 'backend.capability.missing-state',
      `缺失预设应判为 missing，实际 ${availability.state}`)
    ensure(availability.reasonI18n?.code === 'status.backend.dsh-preset-missing', 'backend.capability.reason',
      `缺失预设原因应可定位，实际 ${availability.reasonI18n?.code ?? '无'}`)
    const decision = availability.state === 'available' ? 'dispatch' : 'blocked'
    ensure(decision === 'blocked', 'backend.capability.blocked', '缺失能力的后端必须被阻塞而非派发')
    return { backend: availability.backend, preset, state: availability.state, reasonCode: availability.reasonI18n.code, decision }
  })
  await step('readonly-constraint', async () => {
    const brief = {
      name: '调查员',
      workType: 'investigation',
      readOnly: true,
      responsibilities: '只读调查与定位问题',
      norms: '不得修改代码或工作树',
      delivery: '只读报告',
      dataScope: '当前仓库',
      prompt: '只读调查',
    }
    const result = evaluateRoleGuard({
      brief,
      roleId: 'role-fixture-readonly',
      roleVersion: 1,
      roleDigest: 'digest-fixture-readonly-v1',
      roleName: brief.name,
      instanceId: 'A-READONLY-1',
      bound: true,
      title: '实现订单接口',
      body: '修改代码并提交 PR',
      deliverable: 'change',
      constraints: ['需要提交代码'],
    })
    ensure(result.status === 'rejected' && result.allowed === false, 'backend.readonly.rejected',
      `只读岗位承接写任务应被拒绝，实际 status=${result.status} allowed=${result.allowed}`)
    ensure(result.reasonCode === GUARD_CODES.readonlyWrite, 'backend.readonly.reason',
      `只读拒绝原因应为 ${GUARD_CODES.readonlyWrite}，实际 ${result.reasonCode}`)
    const decision = result.allowed === true ? 'dispatch' : 'blocked'
    ensure(decision === 'blocked', 'backend.readonly.blocked', '只读约束冲突必须阻断派发')
    return { status: result.status, allowed: result.allowed, reasonCode: result.reasonCode, decision }
  })
  await step('missing-usage', async () => {
    const missing = runUsageTokensOf({ id: 'run-missing-usage', exitConfirmed: true, worker: { usage: null } })
    const reported = runUsageTokensOf({ id: 'run-reported-usage', exitConfirmed: true, worker: { usage: { total_tokens: 42 } } })
    ensure(missing === undefined, 'backend.usage.missing-unknown', `缺失 usage 必须为 undefined（未知），实际 ${String(missing)}`)
    ensure(reported === 42, 'backend.usage.reported', `已报告 usage 应解析为 42，实际 ${String(reported)}`)
    const wfDir = join(stateDir, 'workflow')
    const goalId = 'G-BACKEND-1'
    const store = new WorkflowStore({ stateDir: wfDir, goalId })
    await store.load()
    try {
      await store.claim('backend-usage-owner')
      const reserved = await store.reserveAttempt({ id: 'run-missing-usage', goalId, kind: 'worker' })
      ensure(reserved?.ok === true, 'backend.usage.reserve', '用量校验前的预留失败')
      const settled = await store.settleAttempt('run-missing-usage', 'consumed', undefined, { goalId })
      ensure(settled?.ok === true, 'backend.usage.settled', '缺失用量的结算失败')
      const summary = store.budgetSummary()
      const entry = summary.reservations.find(item => item.id === 'run-missing-usage')
      ensure(entry?.usageReported === false, 'backend.usage.unknown-not-zero',
        '缺失用量必须保持 usageReported=false（未知），不能记作已报告 0')
      ensure(summary.tokens === 0, 'backend.usage.no-charge', `缺失用量不应计入已确认 token，实际 ${summary.tokens}`)
      return { missingUsage: null, reportedTokens: reported, usageReported: entry.usageReported, chargedTokens: summary.tokens }
    } finally {
      store.close()
    }
  })
}

const DEFAULT_HANDLERS = Object.freeze({
  replay: replayScenario,
  fault: faultScenario,
  access: accessScenario,
  backend: backendScenario,
})

async function runScenario({ name, scenarioId, handler, clock }) {
  const stateDir = await mkdtemp(join(tmpdir(), `load-replay-${name}-`))
  const steps = []
  let failure = null
  let status = 'passed'
  const step = async (stepName, run) => {
    const startedAt = clock()
    try {
      const detail = await run()
      steps.push({ step: stepName, status: 'passed', durationMs: roundMs(clock() - startedAt), detail: detail ?? null })
      return detail
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'scenario.assertion-failed'
      const message = error instanceof Error ? error.message : String(error)
      const elapsed = roundMs(clock() - startedAt)
      steps.push({ step: stepName, status: 'failed', durationMs: elapsed, error: { code, message } })
      failure = { scenarioId, scenario: name, step: stepName, code, message }
      throw error
    }
  }
  try {
    await handler({ scenarioId, name, stateDir, step, expect })
    if (failure) status = 'failed'
  } catch (error) {
    if (failure) status = 'failed'
    else {
      status = 'error'
      const code = typeof error?.code === 'string' ? error.code : 'scenario.error'
      const message = error instanceof Error ? error.message : String(error)
      steps.push({ step: 'scenario', status: 'error', durationMs: 0, error: { code, message } })
      failure = { scenarioId, scenario: name, step: 'scenario', code, message }
    }
  } finally {
    await rm(stateDir, { recursive: true, force: true }).catch(() => {})
  }
  return { name, scenarioId, status, steps, failure }
}

/**
 * Run the combined suite in fixed order replay→fault→access→backend, each in its own isolated temp state dir, and
 * include the load metrics (stop acceptance and fixture exit reported separately). A failed/error scenario is kept in
 * the summary and never discards the other scenario results.
 */
export async function runSuite(options = {}) {
  const {
    samples = DEFAULT_SAMPLES,
    warmup = DEFAULT_WARMUP,
    thresholdMs = DEFAULT_THRESHOLD_MS,
    exitDelayMs = DEFAULT_EXIT_DELAY_MS,
    exitConfirmed = true,
    clock = () => performance.now(),
    handlers = {},
  } = options
  const load = await runLoad({ samples, warmup, thresholdMs, exitDelayMs, exitConfirmed, clock })
  const scenarios = []
  for (const name of SCENARIO_ORDER) {
    const handler = typeof handlers[name] === 'function' ? handlers[name] : DEFAULT_HANDLERS[name]
    scenarios.push(await runScenario({ name, scenarioId: SUITE_SCENARIO_ID, handler, clock }))
  }
  const failures = scenarios.map(item => item.failure).filter(Boolean)
  const passed = scenarios.filter(item => item.status === 'passed').length
  const failed = scenarios.filter(item => item.status === 'failed').length
  const error = scenarios.filter(item => item.status === 'error').length
  const verdict = load.verdict === 'pass' && failures.length === 0 && scenarios.length === SCENARIO_ORDER.length ? 'pass' : 'fail'
  const info = envInfo(true)
  return {
    schemaVersion: 1,
    kind: 'suite',
    scenarioId: SUITE_SCENARIO_ID,
    ...info,
    load,
    scenarios,
    summary: {
      total: scenarios.length,
      passed,
      failed,
      error,
      verdict,
      failures,
      stop: load.stop,
      loadVerdict: load.verdict,
    },
    verdict,
  }
}

function metricLine(metric) {
  const dist = metric.distribution
  const distribution = dist
    ? `min=${dist.min} p50=${dist.p50} p90=${dist.p90} p95=${dist.p95} p99=${dist.p99} max=${dist.max} mean=${roundMs(dist.mean)}`
    : 'distribution=unavailable'
  return `${metric.metric}: p95=${metric.p95Ms ?? 'null'}ms threshold=${metric.thresholdMs}ms samples=${metric.sampleCount} verdict=${metric.verdict} (${distribution})`
}

function stopLine(stop) {
  const exit = stop.exit
  return `停止已受理≠后台已退出 stopAccepted p95=${stop.stopAccepted.p95Ms ?? 'null'}ms samples=${stop.stopAccepted.sampleCount}; exit backend=${exit.backend} fixture=${exit.fixture} exitConfirmed=${exit.exitConfirmed} exitMs=${exit.exitMs ?? '未确认(unconfirmed)'} status=${exit.status}`
}

function failureLine(failure) {
  return `失败 [scenario=${failure.scenarioId}${failure.scenario ? `/${failure.scenario}` : ''}${failure.step ? ` step=${failure.step}` : ''} metric=${failure.metric ?? '-'} observedP95Ms=${failure.observedP95Ms ?? '-'} thresholdMs=${failure.thresholdMs ?? '-'} samples=${failure.sampleCount ?? '-'} code=${failure.code}] ${failure.message}`
}

export function formatLoadText(result) {
  const observed = result.load.observed
  const lines = [
    `契约负载验证结果: ${result.verdict.toUpperCase()} (scenario=${result.scenarioId})`,
    `负载: 目标=${observed.goals} 活动=${observed.activeGoals} 协同=${observed.collaborations} 每协同成员≤${observed.maxMembersPerCollab} 动态任务=${observed.dynamicTasks} 主动消息=${observed.proactiveMessages} 同时执行=${observed.concurrentRuns}/${observed.poolLimit} 池满=${observed.poolFull}`,
    metricLine(result.metrics.stateRead),
    metricLine(result.metrics.detailRead),
    metricLine(result.stop.stopAccepted),
    stopLine(result.stop),
  ]
  for (const failure of result.failures) lines.push(failureLine(failure))
  return lines.join('\n')
}

export function formatSuiteText(result) {
  const lines = [`组合验证结果: ${result.verdict.toUpperCase()} (scenario=${result.scenarioId})`]
  result.scenarios.forEach((scenario, index) => {
    lines.push(`${index + 1}. ${scenario.name} [${scenario.scenarioId}] ${scenario.status} steps=${scenario.steps.map(step => `${step.step}:${step.status}`).join(',')}`)
  })
  const { summary } = result
  lines.push(`汇总: total=${summary.total} passed=${summary.passed} failed=${summary.failed} error=${summary.error} loadVerdict=${summary.loadVerdict} verdict=${summary.verdict}`)
  lines.push(metricLine(result.load.metrics.stateRead))
  lines.push(metricLine(result.load.metrics.detailRead))
  lines.push(metricLine(result.load.stop.stopAccepted))
  lines.push(stopLine(summary.stop))
  for (const failure of summary.failures) lines.push(failureLine(failure))
  return lines.join('\n')
}
