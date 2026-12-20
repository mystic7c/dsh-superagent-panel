import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LOAD_PROFILE, SCENARIO_ORDER, summarizeMetric, runLoad, runSuite } from './load-replay.js'
import { percentileOf } from './engine.js'

const execFileAsync = promisify(execFile)
const root = join(dirname(fileURLToPath(import.meta.url)), '../..')

let cachedLoad
const loadFixture = () => {
  cachedLoad ??= runLoad({ samples: 4, warmup: 1, thresholdMs: 60000, exitDelayMs: 3 })
  return cachedLoad
}
let cachedSuite
const suiteFixture = () => {
  cachedSuite ??= runSuite({ samples: 2, warmup: 1, thresholdMs: 60000, exitDelayMs: 2 })
  return cachedSuite
}

test('LOAD_PROFILE pins the contract load and percentileOf stays nearest-rank', () => {
  assert.deepEqual(LOAD_PROFILE, {
    targetGoals: 100,
    activeGoals: 10,
    maxMembersPerCollab: 4,
    dynamicTasks: 12,
    proactiveMessages: 40,
    maxConcurrent: 2,
  })
  assert.deepEqual(SCENARIO_ORDER, ['replay', 'fault', 'access', 'backend'])
  const sorted = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  assert.equal(percentileOf(sorted, 0.95), 10)
  assert.equal(percentileOf(sorted, 0.5), 5)
  assert.equal(percentileOf([], 0.95), 0)
})

test('summarizeMetric reports distribution, nearest-rank p95, sampleCount and verdict', () => {
  const samples = Array.from({ length: 20 }, (_, i) => i + 1)
  const pass = summarizeMetric({ metric: 'stateRead', scenarioId: 'AC-LOAD-REPLAY-01', samplesMs: samples, thresholdMs: 19 })
  assert.equal(pass.verdict, 'pass')
  assert.equal(pass.sampleCount, 20)
  assert.equal(pass.p95Ms, 19)
  assert.equal(pass.thresholdMs, 19)
  assert.equal(pass.failure, null)
  assert.deepEqual(pass.distribution, { min: 1, p50: 10, p90: 18, p95: 19, p99: 20, max: 20, mean: 10.5 })
  assert.deepEqual(pass.samplesMs, samples)

  const fail = summarizeMetric({ metric: 'detailRead', scenarioId: 'AC-LOAD-REPLAY-01', samplesMs: samples, thresholdMs: 18 })
  assert.equal(fail.verdict, 'fail')
  assert.equal(fail.p95Ms, 19)
  assert.deepEqual(fail.failure, {
    metric: 'detailRead', observedP95Ms: 19, thresholdMs: 18, sampleCount: 20, scenarioId: 'AC-LOAD-REPLAY-01',
    code: 'load.threshold-exceeded',
    message: 'detailRead p95=19ms 超过阈值 18ms（样本量 20，场景 AC-LOAD-REPLAY-01）',
  })

  const empty = summarizeMetric({ metric: 'stateRead', scenarioId: 'AC-LOAD-REPLAY-01', samplesMs: [], thresholdMs: 1000 })
  assert.equal(empty.verdict, 'fail')
  assert.equal(empty.p95Ms, null)
  assert.equal(empty.sampleCount, 0)
  assert.equal(empty.failure.code, 'load.insufficient-samples')
  const invalid = summarizeMetric({ metric: 'stateRead', scenarioId: 'AC-LOAD-REPLAY-01', samplesMs: [1, Number.NaN], thresholdMs: 1000 })
  assert.equal(invalid.verdict, 'fail')
  assert.equal(invalid.p95Ms, null)
  assert.equal(invalid.failure.code, 'load.non-finite-sample')
})

test('runLoad builds the contract fixture and separates stop acceptance from backend exit', async () => {
  const result = await loadFixture()
  assert.equal(result.schemaVersion, 1)
  assert.equal(result.kind, 'load')
  assert.equal(result.scenarioId, 'AC-LOAD-REPLAY-01')
  assert.equal(result.verdict, 'pass')
  assert.deepEqual(result.failures, [])
  assert.deepEqual(result.load.profile, LOAD_PROFILE)
  assert.deepEqual(result.load.observed, {
    goals: 100,
    activeGoals: 10,
    collaborations: 10,
    maxMembersPerCollab: 4,
    dynamicTasks: 12,
    proactiveMessages: 40,
    concurrentRuns: 2,
    poolLimit: 2,
    poolFull: true,
  })
  assert.equal(result.environment.fixture, true)
  assert.equal(result.target.confirmed, false)
  for (const [key, metric] of Object.entries({ stateRead: result.metrics.stateRead, detailRead: result.metrics.detailRead, stopAccepted: result.stop.stopAccepted })) {
    assert.equal(metric.metric, key)
    assert.equal(metric.scenarioId, 'AC-LOAD-REPLAY-01')
    assert.equal(metric.sampleCount, metric.samplesMs.length)
    assert.ok(metric.sampleCount >= 1)
    assert.equal(typeof metric.p95Ms, 'number')
    assert.equal(typeof metric.distribution.p95, 'number')
    assert.equal(metric.thresholdMs, 60000)
    assert.equal(metric.verdict, 'pass')
  }
  assert.equal(result.metrics.stateRead.sampleCount, 4)
  assert.equal(result.metrics.detailRead.sampleCount, 4)
  assert.equal(result.stop.stopAccepted.sampleCount, 10)
  assert.equal(result.stop.exit.exitConfirmed, true)
  assert.equal(result.stop.exit.status, 'exited')
  assert.equal(result.stop.exit.backend, 'fixture')
  assert.equal(result.stop.exit.fixture, true)
  assert.equal(typeof result.stop.exit.exitMs, 'number')
  assert.ok(result.stop.exit.exitMs >= 0)
  // fixture is repeatable
  const again = await runLoad({ samples: 2, warmup: 0, thresholdMs: 60000, exitDelayMs: 1 })
  assert.deepEqual(again.load.observed, result.load.observed)
  assert.equal(again.verdict, 'pass')
})

test('runLoad keeps exitMs null and marks unconfirmed when the fixture backend exit is unconfirmed', async () => {
  const result = await runLoad({ samples: 2, warmup: 0, thresholdMs: 60000, exitDelayMs: 1, exitConfirmed: false })
  assert.equal(result.verdict, 'pass')
  assert.equal(result.stop.stopAccepted.verdict, 'pass')
  assert.equal(result.stop.exit.exitConfirmed, false)
  assert.equal(result.stop.exit.exitMs, null)
  assert.equal(result.stop.exit.status, 'unconfirmed')
})

test('runLoad fails over threshold with a locatable failure and keeps the full result shape', async () => {
  const result = await runLoad({ samples: 2, warmup: 0, thresholdMs: 0.0001, exitDelayMs: 1 })
  assert.equal(result.verdict, 'fail')
  assert.ok(result.failures.length >= 1)
  const failure = result.failures.find(item => item.metric === 'stopAccepted') ?? result.failures[0]
  assert.equal(failure.scenarioId, 'AC-LOAD-REPLAY-01')
  assert.equal(typeof failure.observedP95Ms, 'number')
  assert.equal(failure.thresholdMs, 0.0001)
  assert.ok(failure.sampleCount >= 1)
  assert.ok(failure.message.includes(failure.metric))
  assert.ok(failure.message.includes('AC-LOAD-REPLAY-01'))
  assert.equal(result.metrics.stateRead.verdict, 'fail')
})

test('runSuite runs replay, fault, access, backend in order and summarizes', async () => {
  const result = await suiteFixture()
  assert.equal(result.schemaVersion, 1)
  assert.equal(result.kind, 'suite')
  assert.equal(result.verdict, 'pass')
  assert.deepEqual(result.scenarios.map(item => item.name), ['replay', 'fault', 'access', 'backend'])
  assert.deepEqual(result.scenarios.map(item => item.scenarioId), Array(4).fill('AC-LOAD-REPLAY-02'))
  assert.deepEqual(result.scenarios.map(item => item.status), Array(4).fill('passed'))
  const steps = Object.fromEntries(result.scenarios.map(item => [item.name, item.steps.map(step => step.step)]))
  assert.deepEqual(steps.replay, ['decision-replay', 'message-replay'])
  assert.deepEqual(steps.fault, ['crash-reservation', 'unknown-exit', 'lost-receipt'])
  assert.deepEqual(steps.access, ['forged-identity', 'cross-goal', 'expired-request'])
  assert.deepEqual(steps.backend, ['missing-capability', 'readonly-constraint', 'missing-usage'])
  for (const scenario of result.scenarios) {
    assert.equal(scenario.failure, null)
    for (const step of scenario.steps) assert.equal(step.status, 'passed')
  }
  assert.equal(result.summary.total, 4)
  assert.equal(result.summary.passed, 4)
  assert.equal(result.summary.failed, 0)
  assert.equal(result.summary.error, 0)
  assert.equal(result.summary.verdict, 'pass')
  assert.deepEqual(result.summary.failures, [])
  // stop acceptance and actual exit are reported separately in the summary
  assert.equal(result.summary.stop.stopAccepted.metric, 'stopAccepted')
  assert.equal(result.summary.stop.exit.backend, 'fixture')
  assert.equal(typeof result.summary.stop.stopAccepted.p95Ms, 'number')
  assert.equal(typeof result.summary.stop.exit.exitMs, 'number')
  assert.equal(result.load.verdict, 'pass')
  // repeatable
  const again = await suiteFixture()
  assert.deepEqual(again.scenarios.map(item => [item.name, item.status]), result.scenarios.map(item => [item.name, item.status]))
})

test('runSuite isolates scenario failure and error, locates them, and keeps verdict fail', async () => {
  const result = await runSuite({
    samples: 2, warmup: 0, thresholdMs: 60000, exitDelayMs: 1,
    handlers: {
      fault: async ({ step }) => {
        await step('crash-reservation', async () => { throw Object.assign(new Error('注入的崩溃断言失败'), { code: 'fixture.crash' }) })
        await step('never-reached', async () => {})
      },
      access: async () => { throw new Error('场景执行前异常') },
    },
  })
  assert.equal(result.verdict, 'fail')
  assert.deepEqual(result.scenarios.map(item => item.name), ['replay', 'fault', 'access', 'backend'])
  assert.deepEqual(result.scenarios.map(item => item.status), ['passed', 'failed', 'error', 'passed'])
  const fault = result.scenarios[1]
  assert.deepEqual(fault.steps.map(step => step.step), ['crash-reservation'])
  assert.equal(fault.failure.scenarioId, 'AC-LOAD-REPLAY-02')
  assert.equal(fault.failure.scenario, 'fault')
  assert.equal(fault.failure.step, 'crash-reservation')
  assert.equal(fault.failure.code, 'fixture.crash')
  assert.equal(fault.failure.message, '注入的崩溃断言失败')
  const access = result.scenarios[2]
  assert.equal(access.failure.scenario, 'access')
  assert.equal(access.failure.step, 'scenario')
  assert.equal(access.failure.message, '场景执行前异常')
  assert.equal(result.summary.passed, 2)
  assert.equal(result.summary.failed, 1)
  assert.equal(result.summary.error, 1)
  assert.equal(result.summary.verdict, 'fail')
  assert.equal(result.summary.failures.length, 2)
  assert.deepEqual(result.summary.failures.map(item => [item.scenario, item.step]), [['fault', 'crash-reservation'], ['access', 'scenario']])
  // the unaffected backend scenario still produced its step details
  assert.equal(result.scenarios[3].steps.length, 3)
})

test('CLI writes JSON atomically and uses exit code for threshold verdicts without polluting the repo', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'load-replay-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const passOut = join(dir, 'mode-pass.json')
  const pass = await execFileAsync(process.execPath, ['scripts/load-replay.mjs', '--load', '--samples', '2', '--warmup', '0',
    '--threshold-ms', '60000', '--exit-delay-ms', '1', '--out', passOut], { cwd: root })
  const passResult = JSON.parse(await readFile(passOut, 'utf8'))
  assert.equal(passResult.verdict, 'pass')
  assert.match(pass.stdout, /stopAccepted/)
  assert.match(pass.stdout, /exit/)
  assert.match(pass.stdout, /已受理/)
  assert.ok(!/\u001b\[/.test(pass.stdout))

  const failOut = join(dir, 'nested/dir/mode-fail.json')
  let failed
  try {
    await execFileAsync(process.execPath, ['scripts/load-replay.mjs', '--load', '--samples', '2', '--warmup', '0',
      '--threshold-ms', '0.0001', '--exit-delay-ms', '1', '--out', failOut], { cwd: root })
  } catch (error) { failed = error }
  assert.ok(failed, 'threshold breach must exit non-zero')
  assert.equal(failed.code, 1)
  const failResult = JSON.parse(await readFile(failOut, 'utf8'))
  assert.equal(failResult.verdict, 'fail')
  assert.ok(failResult.failures.some(item => item.scenarioId === 'AC-LOAD-REPLAY-01'))
  assert.match(failed.stdout, /AC-LOAD-REPLAY-01/)
  assert.match(failed.stdout, /p95/)

  const suiteOut = join(dir, 'suite.json')
  await execFileAsync(process.execPath, ['scripts/load-replay.mjs', '--suite', '--samples', '2', '--warmup', '0',
    '--threshold-ms', '60000', '--exit-delay-ms', '1', '--out', suiteOut], { cwd: root })
  const suiteResult = JSON.parse(await readFile(suiteOut, 'utf8'))
  assert.equal(suiteResult.kind, 'suite')
  assert.equal(suiteResult.verdict, 'pass')
  assert.deepEqual(suiteResult.scenarios.map(item => item.name), ['replay', 'fault', 'access', 'backend'])
  assert.equal(suiteResult.summary.stop.stopAccepted.metric, 'stopAccepted')
  assert.equal(suiteResult.summary.stop.exit.fixture, true)
})
