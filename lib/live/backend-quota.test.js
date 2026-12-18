import { test } from 'node:test'
import assert from 'node:assert/strict'
import { activeQuota, rememberQuota, cliQuotaFailure, quotaFailure } from './backend-quota.js'
import { Engine } from './engine.js'
import { runModelProbe } from '../orchestration/model-probe.js'
import { legacyNodeOutcome } from '../orchestration/legacy-runtime.js'
import { nodeOutcomeOf } from './workflow-run.js'

test('provider quota requires a specific failure, never a generic 429 or quoted transcript', () => {
  for (const error of ['429 Too Many Requests', 'rate_limit_exceeded', '401 unauthorized', 'ECONNRESET',
    'context_length_exceeded', 'timeout', 'max_tokens']) assert.equal(quotaFailure(error), null)
  for (const error of ["You've hit your usage limit", '额度不足', 'Credit balance is too low', { error: { code: 'insufficient_quota' } }]) {
    assert.deepEqual(quotaFailure(error), { resetAt: null })
  }
  assert.equal(cliQuotaFailure({ stdout: '{"type":"item.completed","message":"insufficient_quota"}' }), null)
  assert.equal(cliQuotaFailure({ stderr: 'insufficient_quota', exitConfirmed: false }), null)
  assert.deepEqual(cliQuotaFailure({ stdout: JSON.stringify({ type: 'rate_limit_event',
    rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 4102444800 } }) }),
  { resetAt: '2100-01-01T00:00:00.000Z' })
})

test('independent probe retains the provider stop reason and machine readable reset', async () => {
  const result = await runModelProbe({ run: options => options.args[0] === '--version'
    ? { code: 0, stdout: 'codex-cli 1.2.3' }
    : { code: 1, stdout: '{"type":"turn.failed","error":{"code":"usage_limit_reached","resets_at":4102444800}}' } })
  assert.equal(result.error, 'backend_quota')
  assert.equal(result.quota.resetAt, '2100-01-01T00:00:00.000Z')
  assert.equal(result.tokens, null)
})

test('both modes wait on quota and keep unconfirmed exit precedence', () => {
  const ticket = { id: 't', status: 'failed', quotaWait: { backend: 'codex' } }
  for (const outcome of [run => nodeOutcomeOf({ node: {}, ticket, run }), run => legacyNodeOutcome({}, ticket, run)]) {
    assert.equal(outcome({ id: 'r' }).reasonI18n.code, 'workflow.backend-quota')
    assert.equal(outcome({ id: 'r', exitConfirmed: false }).reasonI18n.code, 'workflow.ticket-run-interrupted-waiting')
  }
})

test('quota retry observes backend, reset time, autoRun, ownership and stop', async () => {
  const state = { tickets: {} }
  const wait = rememberQuota(state, 'codex', { resetAt: new Date(1000).toISOString() })
  assert.equal(activeQuota(state, 'codex', 999), wait)
  assert.equal(activeQuota(state, 'codex', 1000), null)
  assert.equal(activeQuota(state, 'claude', 999), null)
  rememberQuota(state, 'claude', { resetAt: null })
  const tickets = [{}, { stop: {} }, { goalId: 'g' }, { workflow: {} }, { collaboration: {} }, { status: 'closed' },
    { quotaWait: { backend: 'claude', autoResume: true } }, { quotaWait: wait }]
  tickets.forEach((ticket, id) => { state.tickets[id] = { id, status: 'ready', quotaWait: { ...wait, autoResume: true }, ...ticket } })
  const calls = []
  const executor = { enabled: true, autoRun: false }
  const engine = { state, readConfig: () => ({ config: { executor } }), autoExecute: async ids => calls.push(ids) }
  await Engine.prototype.retryTick.call(engine)
  assert.deepEqual(calls, [])
  executor.autoRun = true
  await Engine.prototype.retryTick.call(engine)
  assert.deepEqual(calls, [[0]])
})

test('lightweight run index preserves exit evidence and only numeric usage for recovery', async () => {
  const { summarizeRun } = await import('./operations.js')
  const row = summarizeRun({ id: 'r', exitConfirmed: true, worker: { exitConfirmed: false },
    usage: { total_tokens: 45, privateDetail: 'ignore' } })
  assert.equal(row.exitConfirmed, true)
  assert.equal(row.worker.exitConfirmed, false)
  assert.deepEqual(row.usage, { total_tokens: 45 })
})
