import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LiveState, emptyLiveState } from './state.js'
import { Engine } from './engine.js'
import { normalizeRepos } from './repos.js'
import { pipelineVersion } from './eval.js'
import { emptyAcceptanceRecord } from './acceptance.js'
import { summarizeRun } from './operations.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { freezeCandidate } from './candidate.js'
import { updateLiveConfig } from './live-json.js'

async function dir() { return mkdtemp(join(tmpdir(), 'superagent-engine-')) }

const baseConfig = normalizeRepos({
  enabled: true, repo: '/tmp/repo', baseBranch: 'dev', featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', pollSeconds: 10,
  defaultRepo: 'p', repos: [{ id: 'p', repo: '/tmp/repo', baseBranch: 'dev', featurePrefix: 'feature/',
    worktreeRoot: '/tmp/wt', gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api' } }],
  octo: { cliPath: '/bin/true', tokenFile: '', intake: 'events', watchChatIds: ['chat-1'], channelType: 2, allowSenderIds: [], allowAnyHuman: true,
    requireMention: false, syncLimit: 100, backfill: false, replyPrefix: 'Superagent:' },
  gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api' },
  eval: { mode: 'rules' }, executor: { enabled: false },
})

function fakeClient(events) {
  const calls = { poll: [], ack: [], send: [] }
  return {
    calls,
    async pollEvents(options) { calls.poll.push(options); return { events, identity: { bot_kind: 'user_bot' } } },
    async ack(id) { calls.ack.push(id); return { acknowledged: true } },
    async sendText(message) { calls.send.push(message); return { raw: {} } },
  }
}

const groupEvent = (over = {}) => ({ eventId: 101, eventType: 'message', messageId: 9001, seq: 3, fromUid: 'user-1',
  channelId: 'chat-1', channelType: 2, contentType: 1, text: '修复：收款单银行账户必填校验', at: '2026-11-04T03:00:00.000Z', ...over })

test('dry run reports matches without acking, writing or advancing the cursor', async () => {
  const stateDir = await dir()
  try {
    const client = fakeClient([groupEvent()])
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    const result = await engine.pollOnce({ dryRun: true })
    assert.equal(result.fetched, 1)
    assert.equal(result.accepted.length, 1)
    assert.equal(result.acked, 0)
    assert.deepEqual(client.calls.ack, [])
    assert.equal(engine.state.cursor, 0)
    assert.equal(Object.keys(engine.state.tickets).length, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a UUID event is acked but never moves the numeric cursor (review P2)', async () => {
  const stateDir = await dir()
  try {
    const client = fakeClient([groupEvent({ eventId: 'evt-2f1c-uuid' })])
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.acked, 1)
    assert.deepEqual(client.calls.ack, ['evt-2f1c-uuid'])
    assert.equal(result.nextCursor, 0)
    assert.equal(engine.state.cursor, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a failed event is not acked and holds the cursor back (review P2)', async () => {
  const stateDir = await dir()
  try {
    const client = fakeClient([groupEvent({ eventId: 201 }), groupEvent({ eventId: 202, messageId: 9002 })])
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    const original = engine.evaluateForIntake.bind(engine)
    let first = true
    engine.evaluateForIntake = async (...args) => {
      if (first) { first = false; throw new Error('judge exploded') }
      return original(...args)
    }
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.failed.length, 1)
    assert.deepEqual(client.calls.ack, [202])
    assert.equal(result.nextCursor, 0)
    assert.equal(engine.state.cursor, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('status counts every failed run category, not only status=failed (review P2)', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
    } })
    await engine.load()
    const now = new Date().toISOString()
    const old = new Date(Date.now() - 48 * 3600 * 1000).toISOString()
    engine.state.state.runs = [
      { id: 'run_gate', status: 'done', stopReason: 'gate_failed', startedAt: now },
      { id: 'run_ok', status: 'done', stopReason: 'done', startedAt: now },
      { id: 'run_stale', status: 'failed', startedAt: old },
    ]
    assert.equal(engine.status().runs24hFailed, 1)
    // 「今日已交付」counts a Ticket that reached deployed inside the window, off the deployment record's own timestamp.
    engine.state.state.tickets = {
      tkt_fresh: { id: 'tkt_fresh', status: 'deployed', createdAt: now, links: { deployment: { at: now, webUrl: 'https://ci/1' } } },
      tkt_stale: { id: 'tkt_stale', status: 'deployed', createdAt: old, links: { deployment: { at: old } } },
      tkt_merged: { id: 'tkt_merged', status: 'merged', createdAt: now },
    }
    assert.equal(engine.status().flow24h.delivered, 1)
    // The status surface reports the threshold the engine actually applies (config default 0.5, not 0.8).
    assert.equal(engine.status().eval.decision.acceptAt, 0.5)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('an accepted decision carries the goal its Ticket was cut for, so the flow can link it (§13.4)', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
    } })
    await engine.load()
    const now = new Date().toISOString()
    engine.state.state.tickets = { tkt_1: { id: 'tkt_1', status: 'running', createdAt: now, goalId: 'G-000001' } }
    engine.state.state.decisions = {
      dec_1: { id: 'dec_1', at: now, kind: 'accept', strength: 1, reason: [], ticketId: 'tkt_1' },
      dec_2: { id: 'dec_2', at: now, kind: 'ignore', strength: 0, reason: [] },
    }
    const rows = engine.status().decisions
    assert.equal(rows.find(row => row.id === 'dec_1').goalId, 'G-000001')
    // An ignored decision never made work, so it has no goal to point at.
    assert.equal(rows.find(row => row.id === 'dec_2').goalId, undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a live poll creates thread/trigger/decision/ticket, acks every event and persists the cursor', async () => {
  const stateDir = await dir()
  try {
    const client = fakeClient([groupEvent(), groupEvent({ eventId: 102, messageId: 9002, fromUid: 'bot', text: '生产 DDL 请执行' })])
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.accepted.length, 1)
    assert.equal(result.ignored.length, 1)
    assert.equal(result.acked, 2)
    assert.deepEqual(client.calls.ack, [101, 102])
    assert.equal(engine.state.cursor, 102)
    assert.equal(Object.keys(engine.state.threads).length, 1)
    assert.equal(Object.keys(engine.state.triggers).length, 2)
    assert.equal(Object.keys(engine.state.tickets).length, 1)
    const ticket = Object.values(engine.state.tickets)[0]
    assert.equal(ticket.status, 'queued')
    assert.equal(ticket.targetBranch, 'dev')
    assert.equal(ticket.origin.channelId, 'chat-1')
    const reloaded = new LiveState(stateDir)
    await reloaded.load()
    assert.equal(reloaded.cursor, 102)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('events without a channel id are skipped and acked (DM noise)', async () => {
  const stateDir = await dir()
  try {
    const client = fakeClient([groupEvent({ eventId: 103, channelId: undefined, channelType: undefined })])
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.skipped.length, 1)
    assert.equal(result.skipped[0].reason, 'channel-missing')
    assert.equal(result.acked, 1)
    assert.equal(engine.state.cursor, 103)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('disabled live.json refuses a live poll but allows a dry run', async () => {
  const stateDir = await dir()
  try {
    const client = fakeClient([groupEvent()])
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: false }, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    const refused = await engine.pollOnce({ dryRun: false })
    assert.match(refused.error, /enabled=false/)
    assert.deepEqual(client.calls.poll, [])
    const dry = await engine.pollOnce({ dryRun: true })
    assert.equal(dry.accepted.length, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('pausedIntake refuses a live poll without consuming messages or moving the cursor', async () => {
  const stateDir = await dir()
  try {
    let polls = 0
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: true, pausedIntake: true },
        tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => ({ poll: async () => { polls += 1; return { events: [groupEvent()], cursor: 999 } } }),
    } })
    await engine.load()
    const before = engine.state.cursor
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.error, 'paused')
    assert.equal(result.reason, 'intake')
    assert.equal(polls, 0)
    assert.equal(engine.state.cursor, before)
    assert.deepEqual(engine.state.tickets, {})
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('state stores an empty document and serializes atomic writes', async () => {
  const stateDir = await dir()
  try {
    const state = new LiveState(stateDir)
    await state.load()
    assert.deepEqual(Object.keys(state.tickets), [])
    await Promise.all([state.atomic(doc => { doc.cursor = 5 }), state.atomic(doc => { doc.events.received += 1 })])
    assert.equal(state.cursor, 5)
    assert.equal(state.events.received, 1)
    const text = await readFile(state.file, 'utf8')
    assert.equal(JSON.parse(text).cursor, 5)
    assert.equal(emptyLiveState().schemaVersion, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// Sync intake (group message sync) — the mode used for the DSH_BOT group.
// ---------------------------------------------------------------------------

const syncConfig = { ...baseConfig, octo: { ...baseConfig.octo, intake: 'sync', allowSenderIds: ['user-1'],
  chatTitles: { 'chat-1': 'SuperAgent' } } }

const syncedMessage = (seq, over = {}) => ({ messageSeq: seq, messageId: 8000 + seq, fromUid: 'user-1',
  channelId: 'chat-1', channelType: 2, contentType: 1, text: `修复：第 ${seq} 条请求`, at: '2026-11-04T03:00:00.000Z', ...over })

function fakeSyncClient(messages) {
  const calls = { sync: [] }
  return {
    calls,
    async syncMessages(options) { calls.sync.push(options); return { messages: messages(), identity: { bot_kind: 'user_bot' } } },
  }
}

test('sync intake initializes each watched chat instead of replaying its history', async () => {
  const stateDir = await dir()
  try {
    const client = fakeSyncClient(() => [syncedMessage(101), syncedMessage(102), syncedMessage(103)])
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: syncConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.mode, 'sync')
    assert.equal(result.initialized.length, 1)
    assert.equal(result.initialized[0].cursor, 103)
    assert.equal(result.accepted.length, 0)
    assert.deepEqual(engine.state.state.channelCursors, { 'chat-1': 103 })
    assert.equal(Object.keys(engine.state.tickets).length, 0)
    assert.deepEqual(client.calls.sync[0], { channelId: 'chat-1', channelType: 2, limit: 100 })
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('sync intake turns only messages newer than the cursor into tickets', async () => {
  const stateDir = await dir()
  try {
    let messages = [syncedMessage(101)]
    const client = fakeSyncClient(() => messages)
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: syncConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    await engine.pollOnce({ dryRun: false }) // initialize at 101
    messages = [syncedMessage(101), syncedMessage(102), syncedMessage(103)]
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.accepted.length, 2)
    assert.equal(Object.keys(engine.state.tickets).length, 2)
    assert.equal(engine.state.state.channelCursors['chat-1'], 103)
    const ticket = Object.values(engine.state.tickets)[0]
    assert.equal(ticket.origin.channelId, 'chat-1')
    assert.equal(ticket.title.startsWith('修复：第'), true)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('sync intake skips system, non-text, bot and self-reply messages', async () => {
  const stateDir = await dir()
  try {
    const messages = [
      syncedMessage(101),
      syncedMessage(102, { fromUid: '' }),
      syncedMessage(103, { contentType: 2, text: '' }),
      syncedMessage(104, { fromUid: 'bot-uid' }),
      syncedMessage(99, { fromUid: 'helper_bot' }),
      syncedMessage(105, { text: 'Superagent: 已提交 MR' }),
      syncedMessage(106, { fromUid: 'user-1' }),
    ]
    const client = fakeSyncClient(() => messages)
    const config = { ...syncConfig, octo: { ...syncConfig.octo, botUid: 'bot-uid' } }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    await engine.pollOnce({ dryRun: false }) // initialize at 106
    messages.push(syncedMessage(107))
    messages.push(syncedMessage(108, { fromUid: '' }))
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.accepted.length, 1) // only 107
    assert.equal(engine.state.state.channelCursors['chat-1'], 108)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('sync intake refuses a live poll without a sender allowlist', async () => {
  const stateDir = await dir()
  try {
    const client = fakeSyncClient(() => [syncedMessage(101)])
    const config = { ...syncConfig, octo: { ...syncConfig.octo, allowSenderIds: [], allowAnyHuman: false } }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    const refused = await engine.pollOnce({ dryRun: false })
    assert.match(refused.error, /allowSenderIds/)
    const dryRefused = await engine.pollOnce({ dryRun: true })
    assert.match(dryRefused.error, /allowSenderIds/)
    assert.deepEqual(client.calls.sync, [])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('sync dry run fetches and reports without persisting cursors', async () => {
  const stateDir = await dir()
  try {
    const client = fakeSyncClient(() => [syncedMessage(101), syncedMessage(102)])
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: syncConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    const result = await engine.pollOnce({ dryRun: true })
    assert.equal(result.dryRun, true)
    assert.equal(result.fetched, 2)
    assert.equal(result.initialized.length, 1)
    assert.deepEqual(engine.state.state.channelCursors, {})
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('refresh follows live.json without reloading the plugin', async () => {
  const stateDir = await dir()
  const previous = { enabled: false }
  let engine
  try {
    engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: previous.enabled }, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
    } })
    await engine.load()
    assert.equal((await engine.refresh()).enabled, false)
    assert.equal(engine.lastStatus.phase, 'disabled')
    previous.enabled = true
    assert.equal((await engine.refresh()).enabled, true)
    assert.ok(engine.timer)
    previous.enabled = false
    assert.equal((await engine.refresh()).enabled, false)
    assert.equal(engine.timer, undefined)
  } finally {
    await engine?.stop()
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('stop waits for an in-flight site promotion flush before resolving', async () => {
  const stateDir = await dir()
  let engine
  let release
  try {
    engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: true }, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
    } })
    await engine.load()
    const gate = new Promise(resolve => { release = resolve })
    engine.sites.promoteQueued = async () => { await gate; return { promoted: [] } }
    engine.scheduleAutomation = () => {}
    engine.schedule = async () => {}
    engine.scheduleVerify = async () => {}
    engine.goalTick = async () => {}
    await engine.refresh()
    const stopped = engine.stop()
    let settled = false
    Promise.resolve(stopped).then(() => { settled = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(settled, false)
    release()
    await stopped
    assert.equal(settled, true)
  } finally {
    release?.()
    engine?.stop()
    await engine?._siteFlush?.catch(() => {})
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('load reconciles interrupted runs gently instead of marking them failed (P0 §3.3)', async () => {
  const stateDir = await dir()
  try {
    const deps = {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: false }, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
    }
    const engine = new Engine({ stateDir, log: () => {}, deps })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.runs = [{ id: 'run_stale', ticketId: 'tkt_stale', status: 'running', steps: [] }]
      doc.tickets = { tkt_stale: { id: 'tkt_stale', status: 'working', assignments: [{ state: 'running' }] } }
    })
    const reloaded = new Engine({ stateDir, log: () => {}, deps })
    await reloaded.load()
    const run = reloaded.state.runs[0]
    assert.equal(run.status, 'interrupted')
    assert.equal(run.stopReason, 'interrupted')
    assert.match(run.error, /interrupted/)
    assert.deepEqual(run.interruption, { canResume: false, interruptedAt: run.interruption.interruptedAt, reason: 'plugin reload' })
    assert.ok(Number.isFinite(Date.parse(run.interruption.interruptedAt)))
    assert.equal(run.steps.at(-1).name, 'reconcile')
    assert.equal(run.steps.at(-1).state, 'interrupted')
    // A working Ticket goes back to ready so the operator can retry it; its assignment is closed, not failed.
    assert.equal(reloaded.state.tickets.tkt_stale.status, 'ready')
    assert.equal(reloaded.state.tickets.tkt_stale.assignments[0].state, 'ended')
    assert.equal(reloaded.state.tickets.tkt_stale.assignments[0].report.state, 'interrupted')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('reconcile keeps human-parked runs and gate-blocked tickets and reports parked count', async () => {
  const stateDir = await dir()
  try {
    const deps = {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: false }, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
    }
    const engine = new Engine({ stateDir, log: () => {}, deps })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.runs = [
        { id: 'run_live', ticketId: 'tkt_live', status: 'running', steps: [] },
        { id: 'run_parked', ticketId: 'tkt_gate', status: 'waiting_for_human', gate: 'standards', steps: [] },
      ]
      doc.tickets = {
        tkt_live: { id: 'tkt_live', title: '进行中', status: 'working', assignments: [] },
        tkt_gate: { id: 'tkt_gate', title: '闸门中', status: 'gate-blocked', runId: 'run_parked',
          pendingGate: { name: 'standards', command: 'pnpm lint', exitCode: 1, timedOut: false, outputTail: 'lint failed',
            changedPaths: ['a.js'], at: hoursAgo(1) } },
        tkt_closed: { id: 'tkt_closed', title: '已关闭', status: 'closed' },
      }
    })
    const result = await engine.reconcile()
    assert.deepEqual(result, { runs: 1, tickets: 1, parked: 1 })
    assert.equal(engine.state.runs.find(item => item.id === 'run_live').status, 'interrupted')
    assert.equal(engine.state.runs.find(item => item.id === 'run_parked').status, 'waiting_for_human')
    assert.equal(engine.state.tickets.tkt_gate.status, 'gate-blocked')
    assert.equal(engine.state.tickets.tkt_gate.pendingGate.name, 'standards')
    assert.equal(engine.state.tickets.tkt_closed.status, 'closed')
    // Nothing to reconcile on a second pass: no extra write and the parked count still reports.
    assert.deepEqual(await engine.reconcile(), { runs: 0, tickets: 0, parked: 1 })
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('verifyOpenTickets keeps watching merge states, and a legacy ci-passed that still owes a merge', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const deps = {
      loadConfig: () => ({ exists: true, tokens: { octo: 'tok' },
        config: { ...baseConfig, enabled: false, executor: { ...baseConfig.executor, allowMerge: true } }, error: undefined }),
      createClient: async () => fakeClient([]),
      verifyTicket: async ({ ticketId }) => { calls.push(ticketId); return { status: 'merge-pending' } },
    }
    const engine = new Engine({ stateDir, log: () => {}, deps })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = {
        tkt_p: { id: 'tkt_p', status: 'merge-pending', links: { commit: 'p1' } },
        tkt_b: { id: 'tkt_b', status: 'merge-blocked', links: { commit: 'b1' } },
        // Written by the version that parked a failed auto-merge on `ci-passed`: still owed by the loop.
        tkt_old: { id: 'tkt_old', status: 'ci-passed', links: { commit: 'o1', autoMerge: { state: 'failed' } } },
        // A manual repository's ci-passed has no auto-merge to watch: it stays a resting state.
        tkt_rest: { id: 'tkt_rest', status: 'ci-passed', links: { commit: 'r1' } },
      }
    })
    await engine.verifyOpenTickets()
    assert.deepEqual(calls.sort(), ['tkt_b', 'tkt_old', 'tkt_p'])
    assert.equal(engine.state.tickets.tkt_rest.status, 'ci-passed')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('verifyOpenTickets only checks tickets with a commit and an open acceptance state', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const deps = {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: false }, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
      verifyTicket: async ({ ticketId }) => { calls.push(ticketId); return { status: 'merged', verification: { merged: true } } },
    }
    const engine = new Engine({ stateDir, log: () => {}, deps })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = {
        tkt_a: { id: 'tkt_a', status: 'mr-open', links: { commit: 'aaa' } },
        tkt_b: { id: 'tkt_b', status: 'deployed', links: { commit: 'bbb' } },
        tkt_c: { id: 'tkt_c', status: 'mr-open', links: {} },
        tkt_d: { id: 'tkt_d', status: 'deploy-pending', links: { commit: 'ddd' } },
      }
    })
    const results = await engine.verifyOpenTickets()
    assert.deepEqual(calls.sort(), ['tkt_a', 'tkt_d'])
    assert.equal(results.length, 2)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('verifyOpenTickets skips accepted tickets so finished items stop refreshing', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const deps = {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: false }, tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', 'web-app': 'glpat-test' } }, error: undefined }),
      createClient: async () => fakeClient([]),
      refreshTicketCi: async ({ ticketId }) => { calls.push(`ci:${ticketId}`); return { status: 'merged' } },
      verifyTicket: async ({ ticketId }) => { calls.push(`verify:${ticketId}`); return { status: 'merged', verification: { merged: true } } },
    }
    const engine = new Engine({ stateDir, log: () => {}, deps })
    await engine.load()
    const acceptedAt = '2026-01-01T00:00:00.000Z'
    await engine.state.atomic((doc) => {
      doc.tickets = {
        tkt_done_merged: { id: 'tkt_done_merged', status: 'merged', updatedAt: acceptedAt,
          links: { commit: 'm1', mergeRequest: { iid: 11 }, acceptance: { ok: true, at: acceptedAt } } },
        tkt_done_deployed: { id: 'tkt_done_deployed', status: 'deployed', updatedAt: acceptedAt,
          links: { commit: 'm2', acceptance: { ok: true, at: acceptedAt } } },
        tkt_waiting: { id: 'tkt_waiting', status: 'merged', updatedAt: acceptedAt,
          links: { commit: 'm3', mergeRequest: { iid: 12 } } },
      }
    })
    await engine.verifyOpenTickets()
    assert.deepEqual(calls, ['ci:tkt_waiting', 'verify:tkt_waiting'])
    assert.equal(engine.state.tickets.tkt_done_merged.updatedAt, acceptedAt)
    assert.equal(engine.state.tickets.tkt_done_deployed.updatedAt, acceptedAt)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('verifyOpenTickets refreshes GitLab CI first when a token is configured', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const deps = {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: false }, tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', 'web-app': 'glpat-test' } }, error: undefined }),
      createClient: async () => fakeClient([]),
      refreshTicketCi: async ({ ticketId }) => { calls.push(`ci:${ticketId}`); return { status: 'ci-passed' } },
      verifyTicket: async ({ ticketId }) => { calls.push(`verify:${ticketId}`); return { status: 'ci-passed', verification: { merged: false } } },
    }
    const engine = new Engine({ stateDir, log: () => {}, deps })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_ci_loop: { id: 'tkt_ci_loop', status: 'ci-pending', links: { commit: 'abc', mergeRequest: { iid: 7 } } } }
    })
    await engine.verifyOpenTickets()
    assert.deepEqual(calls, ['ci:tkt_ci_loop', 'verify:tkt_ci_loop'])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('autoRun dispatches accepted tickets through the executor', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const config = { ...baseConfig, enabled: true, executor: { enabled: true, autoRun: true, allowPush: true,
      gates: [], timeoutMs: 60_000, gateTimeoutMs: 60_000 },
      octo: { ...baseConfig.octo, intake: 'sync', allowSenderIds: ['user-1'], backfill: true } }
    const client = { syncMessages: async () => ({ messages: [syncedMessage(301)], identity: { bot_kind: 'user_bot' } }) }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
      executeTicket: async ({ ticketId, dryRun }) => { calls.push({ ticketId, dryRun }); return { status: 'mr-open' } },
    } })
    await engine.load()
    await engine.pollOnce({ dryRun: false })
    await engine.dispatchQueue
    assert.equal(calls.length, 1)
    assert.equal(calls[0].dryRun, false)
    assert.equal(calls[0].ticketId, Object.keys(engine.state.tickets)[0])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// Paused switch (contract §4): live polling, verification and auto-run stop; dry runs keep working.
// ---------------------------------------------------------------------------

test('a paused engine refuses live polls but still runs dry polls', async () => {
  const stateDir = await dir()
  try {
    const client = fakeClient([groupEvent()])
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, paused: true }, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    const refused = await engine.pollOnce({ dryRun: false })
    assert.deepEqual(refused, { error: 'paused', reason: 'paused', dryRun: false, mode: 'events' })
    assert.deepEqual(client.calls.poll, [])
    const dry = await engine.pollOnce({ dryRun: true })
    assert.equal(dry.accepted.length, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a paused engine skips verifyOpenTickets and auto execution', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, paused: true,
        executor: { enabled: true, autoRun: true, allowPush: true, gates: [] } }, tokens: { octo: 'tok', gitlab: 'glpat', repoTokens: { p: 'glpat' } }, error: undefined }),
      verifyTicket: async ({ ticketId }) => { calls.push(`verify:${ticketId}`); return { status: 'deployed' } },
      refreshTicketCi: async ({ ticketId }) => { calls.push(`ci:${ticketId}`); return { status: 'deployed' } },
      executeTicket: async ({ ticketId }) => { calls.push(`run:${ticketId}`); return { status: 'mr-open' } },
    } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_paused: { id: 'tkt_paused', status: 'ci-pending', links: { commit: 'abc', mergeRequest: { iid: 7 } } } }
      doc.ticketOrder = ['tkt_paused']
    })
    assert.deepEqual(await engine.verifyOpenTickets(), [])
    assert.deepEqual(await engine.autoExecute(['tkt_paused']), [])
    assert.deepEqual(calls, [])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('pausedDispatch keeps the queue and leaves a running Ticket alone; pausedIntake keeps the source cursor', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const config = { ...baseConfig, enabled: true, pausedDispatch: true, pausedIntake: true,
      executor: { enabled: true, autoRun: true, allowPush: true, gates: [] } }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
      executeTicket: async ({ ticketId }) => { calls.push(ticketId); return { status: 'mr-open' } },
    } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_queued: { id: 'tkt_queued', status: 'queued' } }
      doc.ticketOrder = ['tkt_queued']
    })
    assert.deepEqual(await engine.autoExecute(['tkt_queued']), [])
    assert.deepEqual(calls, [])
    assert.equal(engine.state.tickets.tkt_queued.status, 'queued')
    const status = engine.status()
    assert.equal(status.paused, false)
    assert.equal(status.engine.pausedIntake, true)
    assert.equal(status.engine.pausedDispatch, true)
    assert.equal(status.load.pausedDispatch, true)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('status.sessions lists CLI-worker runs older than the capped run index', async () => {
  const stateDir = await dir()
  try {
    const base = Date.now()
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig }, tokens: {}, error: undefined }) } })
    await engine.load()
    // Twelve runs: the ten index rows are all DSH runs, and the one claude run sits below that cap — exactly the case
    // where the Sessions page used to come up empty although the conversation exists.
    const runs = Array.from({ length: 11 }, (_, index) => ({
      id: `run_dsh_${index}`, ticketId: 'tkt_a', status: 'deployed', trigger: 'manual',
      startedAt: new Date(base - index * 60_000).toISOString(), worker: { backend: 'dsh', sessionId: `sess-${index}` },
    })).concat([{ id: 'run_claude', ticketId: 'tkt_cli', status: 'deployed', trigger: 'manual',
      startedAt: new Date(base - 86_400_000).toISOString(),
      worker: { backend: 'claude', sessionId: '230a957b-5e19-49c4-8ba9-31f98045bd00' },
      worktree: '/tmp/sa-worktree-tkt_cli', endedAt: new Date(base - 86_000_000).toISOString() },
    // A run still in flight (1.5.20): no `endedAt` yet, and its Session id came from the CLI's first stream event. The
    // Sessions page has to list it while it works, not only once the Ticket is finished.
    { id: 'run_claude_live', ticketId: 'tkt_cli_live', status: 'running', trigger: 'manual',
      startedAt: new Date(base - 30_000).toISOString(),
      worker: { backend: 'claude', sessionId: '22222222-3333-4444-5555-666666666666' },
      worktree: '/tmp/sa-worktree-tkt_cli_live' }])
    await engine.operations.saveAll(runs)
    await engine.reconcile()
    const status = engine.status()
    assert.equal(status.runs.some(run => run.worker?.backend === 'claude'), false)
    assert.deepEqual(status.sessions.map(run => run.id), ['run_claude_live', 'run_claude'])
    // Loading the engine reconciles an in-flight row to `interrupted` (nobody is driving it any more); the conversation
    // is still listed, which is what a page opened after a reload needs.
    assert.equal(status.sessions[0].status, 'interrupted')
    // No `endedAt` until the turn ends: the page must not need one to list a conversation that is being written.
    assert.equal('endedAt' in status.sessions[0], false)
    assert.equal(status.sessions[1].worker.sessionId, '230a957b-5e19-49c4-8ba9-31f98045bd00')
    assert.equal(status.sessions[1].worktree, '/tmp/sa-worktree-tkt_cli')
    assert.ok(status.sessions[1].endedAt)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('requestStop is durable, idempotent and limited to active Tickets', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig }, tokens: {}, error: undefined }) } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = {
        tkt_running: { id: 'tkt_running', status: 'working', assignments: [] },
        tkt_done: { id: 'tkt_done', status: 'closed' },
      }
      doc.ticketOrder = ['tkt_running', 'tkt_done']
    })
    const first = await engine.requestStop('tkt_running', { by: 'operator', note: 'stop now' })
    assert.equal(first.stopping, true)
    assert.equal(first.ticket.status, 'working')
    assert.equal(engine.isStopRequested('tkt_running'), true)
    const at = engine.state.tickets.tkt_running.stopRequested.at
    const second = await engine.requestStop('tkt_running')
    assert.equal(second.stopping, true)
    assert.equal(engine.state.tickets.tkt_running.stopRequested.at, at)
    assert.equal(engine.state.tickets.tkt_running.stopRequested.by, 'operator')
    assert.equal(engine.state.tickets.tkt_running.stopRequested.note, 'stop now')
    assert.equal((await engine.requestStop('missing')).missing, true)
    assert.equal((await engine.requestStop('tkt_done')).invalid !== undefined, true)
    assert.equal(engine.clearStopRequest('tkt_running'), true)
    assert.equal(engine.isStopRequested('tkt_running'), false)
    assert.equal(engine.clearStopRequest('tkt_running'), false)
    // No worker survives a host restart, so reconcile confirms the pending stop instead of leaving a dangling request
    // that the panel would show as "正在停止" forever and every retry would reject (AC-03/AC-04).
    await engine.requestStop('tkt_running')
    const reloaded = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig }, tokens: {}, error: undefined }) } })
    await reloaded.load()
    const recovered = reloaded.state.tickets.tkt_running
    assert.equal(reloaded.isStopRequested('tkt_running'), false)
    assert.equal(recovered.status, 'ready')
    assert.ok(recovered.stop?.confirmedAt)
    assert.equal(recovered.stop.recovered, 'host restart')
    const retry = await reloaded.requestStop('tkt_running')
    assert.equal(retry.alreadyStopped, true)
    assert.equal(retry.stopping, false)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('requestStop ends a queued Ticket immediately instead of leaving a dangling request', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig }, tokens: {}, error: undefined }) } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_queued: { id: 'tkt_queued', status: 'queued', assignments: [] } }
      doc.ticketOrder = ['tkt_queued']
    })
    const first = await engine.requestStop('tkt_queued', { by: 'operator' })
    assert.equal(first.stopping, false)
    assert.equal(first.status, 'ready')
    const stored = engine.state.tickets.tkt_queued
    assert.equal(stored.status, 'ready')
    assert.equal(stored.stopRequested, undefined)
    assert.ok(stored.stop?.confirmedAt)
    assert.equal(stored.stop.mode, 'queued')
    assert.match(stored.activities.at(-1).detail, /排队/)
    // A second request is no longer "stopping" and cannot silently queue behind the ended entry.
    const repeat = await engine.requestStop('tkt_queued')
    assert.equal(repeat.stopping, false)
    assert.equal(repeat.alreadyStopped, true)
    assert.equal(repeat.status, 'ready')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('reconcile confirms a pending stop even when no worker was running (legacy ready + stopRequested)', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig }, tokens: {}, error: undefined }) } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_legacy_stop: { id: 'tkt_legacy_stop', status: 'ready', assignments: [],
        stopRequested: { at: new Date().toISOString(), by: 'operator' } } }
    })
    const result = await engine.reconcile()
    assert.equal(result.runs, 0)
    const stored = engine.state.tickets.tkt_legacy_stop
    assert.equal(stored.stopRequested, undefined)
    assert.ok(stored.stop?.confirmedAt)
    assert.equal(stored.stop.recovered, 'host restart')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('tickSchedules skips a disabled repository before persisting an attempt or writing a trigger activity', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const engine = scheduleEngine(stateDir, { calls, config: {
      repos: [{ id: 'ebs', name: 'EBS', enabled: false, repo: '/tmp/repo', baseBranch: 'dev' }], defaultRepo: 'ebs' } })
    await engine.load()
    await seedScheduledTicket(engine)
    const result = await engine.tickSchedules()
    assert.deepEqual(result.dispatched, [])
    assert.deepEqual(result.skipped, [{ ticketId: 'tkt_sched', reason: 'repo-disabled' }])
    await engine.scheduleDispatchQueue
    assert.equal(calls.length, 0)
    const automation = engine.state.tickets.tkt_sched.automation
    assert.equal(automation.executions, 0)
    assert.equal(automation.lastSkipReason, 'repo-disabled')
    assert.equal(engine.state.tickets.tkt_sched.activities?.length ?? 0, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('the automatic schedule skips polling while paused and keeps the timer alive', async (t) => {
  const stateDir = await dir()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const client = fakeClient([groupEvent()])
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: true, paused: true }, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    await engine.start()
    assert.ok(engine.timer)
    t.mock.timers.tick(1000)
    assert.deepEqual(client.calls.poll, [])
    assert.ok(engine.timer)
  } finally {
    t.mock.timers.reset()
    await rm(stateDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Panel data contract (contract §4): status increments and the read-only collection views.
// ---------------------------------------------------------------------------

const HOUR_MS = 3_600_000
const hoursAgo = (hours, base = Date.now()) => new Date(base - Math.round(hours * HOUR_MS)).toISOString()

const panelConfig = normalizeRepos({
  ...baseConfig,
  enabled: true,
  paused: false,
  defaultRepo: 'web-app',
  repos: [{ id: 'web-app', repo: baseConfig.repo, baseBranch: baseConfig.baseBranch,
    featurePrefix: baseConfig.featurePrefix, worktreeRoot: baseConfig.worktreeRoot,
    gitlab: { ...baseConfig.gitlab, project: 'g/p', baseUrl: 'https://gitlab.example', targetBranch: 'dev', uatUrl: 'https://uat.example' } }],
  octo: { ...baseConfig.octo, watchChatIds: ['chat-1'], chatTitles: { 'chat-1': 'SuperAgent' }, allowAnyHuman: true },
  gitlab: { ...baseConfig.gitlab, project: 'g/p', baseUrl: 'https://gitlab.example', targetBranch: 'dev', uatUrl: 'https://uat.example' },
  executor: { enabled: true, autoRun: true, allowPush: true, gates: [], timeoutMs: 60_000, gateTimeoutMs: 60_000 },
})
const panelTokens = { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', 'web-app': 'glpat-test' } }

/** Two threads, three trigger/decision pairs, and tickets across every stage group. */
async function seedPanelState(engine) {
  await engine.state.atomic((doc) => {
    const first = { key: 'octo:chat-1', source: 'octo', title: 'SuperAgent', createdAt: hoursAgo(3), lastAt: hoursAgo(1) }
    const second = { key: 'octo:chat-2', source: 'octo', title: '其他群', createdAt: hoursAgo(31), lastAt: hoursAgo(30) }
    const trigger = (id, at, threadKey, text, decisionId, fanout) => ({ id, source: 'octo', at, threads: [threadKey], human: true,
      text, disposition: { decisionId, fanout } })
    const decision = (id, triggerId, at, threadKey, kind, ticketId, code) => ({ id, triggerIds: [triggerId], threadKey, at, kind,
      strength: 'explicit', rules: [], ...(ticketId ? { ticketId } : {}), ...(code ? { reason: [{ code }] } : {}) })
    doc.threads = { [first.key]: first, [second.key]: second }
    doc.triggers = {
      trg_ok: trigger('trg_ok', hoursAgo(1), first.key, '修复：应收发票列表列顺序', 'dec_ok', ['tkt_wait']),
      trg_risk: trigger('trg_risk', hoursAgo(2), first.key, '生产库执行 DDL 并合并到 dev', 'dec_risk', []),
      trg_old: trigger('trg_old', hoursAgo(30), second.key, '旧消息', 'dec_old', ['tkt_done']),
    }
    doc.decisions = {
      dec_ok: decision('dec_ok', 'trg_ok', hoursAgo(1), first.key, 'accept', 'tkt_wait'),
      dec_risk: decision('dec_risk', 'trg_risk', hoursAgo(2), first.key, 'ignore', undefined, 'highRisk'),
      dec_old: decision('dec_old', 'trg_old', hoursAgo(30), second.key, 'accept', 'tkt_done'),
    }
    doc.tickets = {
      tkt_wait: { id: 'tkt_wait', title: '修复：应收发票列表列顺序', status: 'deployed', createdAt: hoursAgo(1), updatedAt: hoursAgo(0.5),
        origin: { threadKey: first.key, triggerId: 'trg_ok', decisionId: 'dec_ok' }, links: { verification: { at: hoursAgo(0.5) } } },
      tkt_run: { id: 'tkt_run', title: '处理中的需求', status: 'working', createdAt: hoursAgo(2), updatedAt: hoursAgo(2),
        origin: { threadKey: first.key } },
      tkt_fail: { id: 'tkt_fail', title: '失败工单', status: 'failed', createdAt: hoursAgo(41), updatedAt: hoursAgo(41),
        origin: { threadKey: second.key } },
      tkt_done: { id: 'tkt_done', title: '已关闭工单', status: 'closed', createdAt: hoursAgo(30), updatedAt: hoursAgo(30),
        origin: { threadKey: second.key, triggerId: 'trg_old', decisionId: 'dec_old' } },
    }
    doc.ticketOrder = ['tkt_fail', 'tkt_done', 'tkt_run', 'tkt_wait']
    doc.runs = [
      { id: 'run_reply', ticketId: 'tkt_wait', status: 'mr-open', startedAt: hoursAgo(0.4), replyError: 'octo send failed' },
      { id: 'run_verify', ticketId: 'tkt_wait', status: 'deployed', startedAt: hoursAgo(0.6) },
      { id: 'run_old', ticketId: 'tkt_done', status: 'deployed', startedAt: hoursAgo(30) },
    ]
    doc.sources = { octo: { state: 'ready', at: hoursAgo(0.1) }, gitlab: { state: 'idle' } }
  })
}

async function seededPanelEngine() {
  const stateDir = await dir()
  const config = { ...panelConfig }
  const engine = new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config, tokens: panelTokens, error: undefined }),
  } })
  await engine.load()
  await seedPanelState(engine)
  return { engine, stateDir, config }
}

test('status reports the contract §4 increments derived from the document', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  try {
    const status = engine.status()
    assert.equal(status.paused, false)
    assert.equal(status.engine.paused, false)
    assert.equal(status.config.paused, false)
    assert.deepEqual(status.counts, { threads: 2, triggers: 3, decisions: 3, tickets: 4, runs: 3, needsHuman: 2, open: 3 })
    assert.deepEqual(status.load, { running: 1, activeRuns: 3, queued: 0, waiting: 1, failed: 1, paused: false,
      pausedIntake: false, pausedDispatch: false })
    assert.ok(Number.isFinite(Date.parse(status.flow24h.windowStart)))
    assert.ok(status.flow24h.windowStart <= new Date().toISOString())
    const { windowStart, ...flow } = status.flow24h
    assert.deepEqual(flow, { received: 2, filtered: 1, judged: 2, accepted: 1, tickets: 2, dropped: 1, delivered: 0 })
    assert.equal(status.eval.mode, 'rules')
    assert.deepEqual(status.eval.rules.map(rule => rule.id), ['R1', 'R2', 'R3'])
    // The brief names the Ticket by id only: the title is the body's first line, so carrying it here repeats it
    // and lets one line of a multi-item request read as the whole task.
    assert.match(status.prompts.workerBrief, /Ticket: tkt_wait/)
    assert.doesNotMatch(status.prompts.workerBrief, /应收发票列表列顺序/)
    assert.equal(status.prompts.note, '内置提示词，随代码版本')
    // Existing status fields stay reachable and keep their shape.
    assert.equal(status.engine.phase, engine.lastStatus.phase)
    assert.equal(status.tickets.length, 4)
    assert.equal(status.runs.length, 3)
    assert.equal(status.triggers.length, 3)
    assert.equal(status.threads.length, 2)
    assert.equal(status.decisions.length, 3)

    assert.equal(status.sources.length, 2)
    const [octo, gitlab] = status.sources
    assert.equal(octo.id, 'octo')
    assert.equal(octo.kind, 'source')
    assert.equal(octo.state, 'ready')
    assert.equal(octo.enabled, true)
    assert.deepEqual(octo.stats, { received: 2, filtered: 1, accepted: 1 })
    assert.deepEqual(octo.config, { watchChatIds: ['chat-1'], chatTitles: { 'chat-1': 'SuperAgent' },
      allowAnyHuman: true, allowSenderIds: [], chatRepos: {}, defaultRepo: 'web-app' })
    assert.deepEqual(octo.filtered, [{ id: 'trg_risk', at: engine.state.triggers.trg_risk.at,
      text: '生产库执行 DDL 并合并到 dev', reasonCode: 'highRisk', reason: '命中高风险主题（生产 / DDL / 合并 / 密钥）',
      reasonI18n: { code: 'status.filter.high-risk-generic' },
      threadKey: 'octo:chat-1', decisionId: 'dec_risk' }])
    assert.equal(gitlab.id, 'gitlab:web-app')
    assert.equal(gitlab.repoId, 'web-app')
    assert.equal(gitlab.kind, 'execution')
    assert.equal(gitlab.state, 'ready')
    assert.equal(gitlab.enabled, true)
    assert.deepEqual(gitlab.stats, { tickets: 4, mrOpen: 0, deployed: 1, failed: 1 })
    assert.equal(gitlab.config.tokenConfigured, true)
    assert.equal(gitlab.lastAt, engine.state.tickets.tkt_wait.links.verification.at)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a Ticket parked on a question groups with the waiting tickets, not with working', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  try {
    await engine.state.atomic((doc) => {
      doc.tickets.tkt_answer = { id: 'tkt_answer', title: '等回答的工单', status: 'awaiting-answer',
        createdAt: hoursAgo(0.5), updatedAt: hoursAgo(0.5), origin: { threadKey: 'octo:chat-1' } }
      doc.ticketOrder = [...doc.ticketOrder, 'tkt_answer']
    })
    const all = engine.ticketsView()
    // live-ui.js's TICKET_VIEW already put it in `waiting`; the host's stage map left it in `working`, so the chip
    // count and the rows under it disagreed (P2, client review).
    assert.ok(all.items.find(ticket => ticket.id === 'tkt_answer'))
    assert.deepEqual(engine.ticketsView({ stage: 'waiting' }).items.map(ticket => ticket.id).includes('tkt_answer'), true)
    assert.deepEqual(engine.ticketsView({ stage: 'working' }).items.map(ticket => ticket.id).includes('tkt_answer'), false)
    assert.equal(all.counts.waiting, engine.ticketsView({ stage: 'waiting' }).items.length)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a paused config is reflected immediately by status, load and tickets', async () => {
  const stateDir = await dir()
  try {
    const holder = { paused: false }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...panelConfig, paused: holder.paused }, tokens: panelTokens, error: undefined }),
    } })
    await engine.load()
    assert.equal(engine.status().paused, false)
    assert.equal(engine.ticketsView().paused, false)
    holder.paused = true
    const paused = engine.status()
    assert.equal(paused.paused, true)
    assert.equal(paused.engine.paused, true)
    assert.equal(paused.config.paused, true)
    assert.equal(paused.load.paused, true)
    assert.equal(engine.ticketsView().paused, true)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('ticketsView groups raw tickets into the five stage groups', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  try {
    const all = engine.ticketsView()
    assert.deepEqual(all.counts, { all: 4, queued: 0, working: 1, waiting: 1, failed: 1, done: 1 })
    assert.deepEqual(all.items.map(ticket => ticket.id), ['tkt_wait', 'tkt_run', 'tkt_done', 'tkt_fail'])
    assert.deepEqual(engine.ticketsView({ stage: 'waiting' }).items.map(ticket => ticket.id), ['tkt_wait'])
    assert.deepEqual(engine.ticketsView({ stage: 'working' }).items.map(ticket => ticket.id), ['tkt_run'])
    assert.deepEqual(engine.ticketsView({ stage: 'failed' }).items.map(ticket => ticket.id), ['tkt_fail'])
    assert.deepEqual(engine.ticketsView({ stage: 'done' }).items.map(ticket => ticket.id), ['tkt_done'])
    assert.deepEqual(engine.ticketsView({ stage: 'queued' }).items, [])
    // An unknown stage is lenient and behaves like `all` instead of hiding every ticket.
    assert.equal(engine.ticketsView({ stage: 'bogus' }).items.length, 4)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('ticketView joins runs, trigger, decision and thread; unknown ids return undefined', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  try {
    const detail = engine.ticketView('tkt_wait')
    assert.equal(detail.ticket.id, 'tkt_wait')
    assert.deepEqual(detail.runs.map(run => run.id), ['run_reply', 'run_verify'])
    assert.equal(detail.trigger.id, 'trg_ok')
    assert.equal(detail.decision.id, 'dec_ok')
    assert.equal(detail.thread.key, 'octo:chat-1')
    assert.equal(engine.ticketView('tkt_missing'), undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('deliverySummary claims deployed only from a successful pipeline tied to the delivered commit', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  const withDeployment = (id, deployment) => {
    engine.state.tickets[id] = { id, title: id, status: 'deploy-pending', repoId: 'web-app',
      links: { commit: 'aaa', push: { sha: 'aaa', at: '2026-11-01T00:00:00.000Z' },
        mergeRequest: { iid: 3, state: 'merged', headSha: 'aaa' }, deployment } }
    return engine.ticketView(id)
  }
  try {
    // A pipelineId alone is not a deployment: refreshTicketCi records it for pending and failed pipelines too.
    const pending = withDeployment('tkt_deploy_pending', { pipelineId: 51, status: 'running', commit: 'aaa', matchesHead: true })
    const failed = withDeployment('tkt_deploy_failed', { pipelineId: 52, status: 'failed', commit: 'aaa', matchesHead: true })
    const success = withDeployment('tkt_deploy_ok', { pipelineId: 53, status: 'success', commit: 'aaa', matchesHead: true })
    const other = withDeployment('tkt_deploy_other', { pipelineId: 54, status: 'success', commit: 'old', matchesHead: false })
    assert.equal(pending.delivery.deployed, false)
    assert.equal(pending.delivery.deployment.pipelineId, 51)
    assert.equal(failed.delivery.deployed, false)
    assert.equal(success.delivery.deployed, true)
    assert.equal(success.delivery.deployment.status, 'success')
    // A green pipeline for a different commit must not be reported as this delivery's deployment.
    assert.equal(other.delivery.deployed, false)
    assert.equal(other.delivery.deployment.matchesHead, false)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('deliverySummary treats a bare /pull/new/ link (legacy or new) as waiting, never as a created PR', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  try {
    engine.state.tickets.tkt_old_push = { id: 'tkt_old_push', title: 'old push', status: 'mr-open', repoId: 'web-app',
      links: { commit: 'abc', mergeRequest: { webUrl: 'https://github.com/o/r/pull/new/feature/x' } } }
    const legacy = engine.ticketView('tkt_old_push').delivery
    assert.equal(legacy.pr.state, 'waiting')
    assert.equal(legacy.pr.pending, true)
    // A confirmed PR keeps its number even when the create entry is still stored.
    engine.state.tickets.tkt_real_pr = { id: 'tkt_real_pr', title: 'real pr', status: 'mr-open', repoId: 'web-app',
      links: { commit: 'abc', mergeRequest: { iid: 9, webUrl: 'https://github.com/o/r/pull/9', state: 'open' } } }
    assert.equal(engine.ticketView('tkt_real_pr').delivery.pr.state, 'open')
    assert.equal(engine.ticketView('tkt_real_pr').delivery.pr.iid, 9)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('deliverySummary keeps the recorded deployment comparison instead of re-comparing the merge commit to HEAD', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  try {
    const ticket = (id, deployment) => {
      engine.state.tickets[id] = { id, title: id, status: 'deploy-pending', repoId: 'web-app',
        links: { commit: 'head-sha', push: { sha: 'head-sha' },
          mergeRequest: { iid: 3, state: 'merged', headSha: 'head-sha' }, deployment } }
      return engine.ticketView(id).delivery
    }
    // A real merge commit differs from the feature HEAD; the recorded boolean is the authoritative comparison.
    const recorded = ticket('tkt_dep_recorded', { pipelineId: 61, status: 'success', commit: 'merge-sha',
      sha: 'head-sha', matchesHead: true })
    assert.equal(recorded.deployment.matchesHead, true)
    assert.equal(recorded.deployed, true)
    const mismatched = ticket('tkt_dep_mismatch', { pipelineId: 62, status: 'success', commit: 'merge-sha',
      sha: 'other-sha', matchesHead: false })
    assert.equal(mismatched.deployment.matchesHead, false)
    assert.equal(mismatched.deployed, false)
    // Legacy evidence has no recorded boolean: the pipeline SHA is the code version and must be compared to the merge
    // commit, not to the feature HEAD.
    const legacyOk = ticket('tkt_dep_legacy_ok', { pipelineId: 63, status: 'success', commit: 'merge-sha', sha: 'merge-sha' })
    assert.equal(legacyOk.deployment.matchesHead, true)
    assert.equal(legacyOk.deployed, true)
    const legacyUnrelated = ticket('tkt_dep_legacy_other', { pipelineId: 64, status: 'success', commit: 'merge-sha', sha: 'old-sha' })
    assert.equal(legacyUnrelated.deployment.matchesHead, false)
    assert.equal(legacyUnrelated.deployed, false)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('threadsView filters subscribed/recent threads and counts every view', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  try {
    const all = engine.threadsView()
    assert.deepEqual(all.counts, { all: 2, subscribed: 2, recent: 1, new: 1 })
    assert.deepEqual(all.items.map(row => row.key), ['octo:chat-1', 'octo:chat-2'])
    assert.deepEqual(Object.keys(all.items[0]).sort(),
      ['createdAt', 'decisionKind', 'key', 'lastAt', 'repoId', 'repoIds', 'source', 'state', 'ticketIds', 'title',
        'triggerCount'])
    assert.equal(all.items[0].triggerCount, 2)
    assert.equal(all.items[0].decisionKind, 'accept')
    assert.equal(all.items[0].state, 'subscribed')
    assert.equal(all.items[0].source, 'octo')
    assert.deepEqual([...all.items[0].ticketIds].sort(), ['tkt_run', 'tkt_wait'])
    assert.equal(all.items[1].triggerCount, 1)
    assert.deepEqual([...all.items[1].ticketIds].sort(), ['tkt_done', 'tkt_fail'])
    assert.deepEqual(engine.threadsView({ filter: 'recent' }).items.map(row => row.key), ['octo:chat-1'])
    assert.deepEqual(engine.threadsView({ filter: 'new' }).items.map(row => row.key), ['octo:chat-1'])
    assert.equal(engine.threadsView({ filter: 'subscribed' }).items.length, 2)
    const searched = engine.threadsView({ q: 'super' })
    assert.equal(searched.total, 1)
    assert.equal(searched.items[0].key, 'octo:chat-1')
    assert.equal(engine.threadsView({ q: 'missing' }).total, 0)
    assert.equal(engine.threadsView({ limit: 1 }).items.length, 1)
    assert.equal(engine.threadsView({ offset: 1, limit: 1 }).items.length, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('threadView returns facts plus ordered triggers/decisions/tickets; unknown keys return undefined', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  try {
    const detail = engine.threadView('octo:chat-1')
    assert.equal(detail.thread.title, 'SuperAgent')
    assert.deepEqual(detail.triggers.map(trigger => trigger.id), ['trg_risk', 'trg_ok'])
    assert.deepEqual(detail.decisions.map(decision => decision.id), ['dec_ok', 'dec_risk'])
    assert.deepEqual(detail.tickets.map(ticket => ticket.id), ['tkt_wait', 'tkt_run'])
    assert.equal(detail.facts.source, 'octo')
    assert.equal(detail.facts.channelId, 'chat-1')
    assert.equal(detail.facts.triggerCount, 2)
    assert.equal(detail.facts.decisionCount, 2)
    assert.equal(detail.facts.ticketCount, 2)
    assert.deepEqual(detail.facts.lastDecision, { id: 'dec_ok', kind: 'accept', at: engine.state.decisions.dec_ok.at })
    assert.equal(engine.threadView('octo:missing'), undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('decisionsView filters by kind/window and paginates while counts stay tab-stable', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  try {
    const all = engine.decisionsView()
    assert.deepEqual(all.counts, { all: 3, accept: 2, reopen: 0, stop: 0, ignore: 1, unavailable: 0 })
    assert.equal(all.total, 3)
    assert.deepEqual(all.items.map(decision => decision.id), ['dec_ok', 'dec_risk', 'dec_old'])
    const accepted = engine.decisionsView({ kind: 'accept' })
    assert.equal(accepted.total, 2)
    assert.deepEqual(accepted.items.map(decision => decision.id), ['dec_ok', 'dec_old'])
    assert.equal(accepted.counts.all, 3)
    const recent = engine.decisionsView({ window: '24h' })
    assert.equal(recent.total, 2)
    assert.deepEqual(recent.counts, { all: 2, accept: 1, reopen: 0, stop: 0, ignore: 1, unavailable: 0 })
    const page = engine.decisionsView({ offset: 1, limit: 1 })
    assert.deepEqual(page.items.map(decision => decision.id), ['dec_risk'])
    assert.equal(page.total, 3)
    assert.equal(engine.decisionsView({ kind: 'reopen' }).total, 0)
    // AC-06: divergence needs a successful model verdict that disagrees with the rule; an errored model is not one.
    engine.state.decisions.dec_ok.shadow = { status: 'ok', verdict: 'ignore' }
    engine.state.decisions.dec_risk.shadow = { status: 'error', error: 'timeout' }
    engine.state.decisions.dec_old.humanReview = { outcome: 'started', answer: 'accept' }
    engine.state.decisions.dec_risk.humanReview = { outcome: 'recorded', answer: 'accept' }
    const divergence = engine.decisionsView({ view: 'divergence' })
    assert.deepEqual(divergence.items.map(decision => decision.id), ['dec_ok'])
    assert.equal(divergence.total, 1)
    // U-07: the counts describe the history the other filters allow, not the view, so an empty divergence view still
    // says "no match" instead of "no evaluation ever".
    assert.equal(divergence.counts.all, 3)
    assert.equal(divergence.filters.view, 'divergence')
    const overrides = engine.decisionsView({ view: 'override' })
    assert.deepEqual(overrides.items.map(decision => decision.id), ['dec_old'])
    assert.equal(overrides.total, 1)
    // An unknown view falls back to all rather than silently returning an empty list.
    assert.equal(engine.decisionsView({ view: 'nope' }).total, 3)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('decisionsView 7d window is a real seven-day bound, not all time (review P3)', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  try {
    // dec_old is 30h old: inside 7 days, but outside 24h.
    assert.equal(engine.decisionsView({ window: '7d' }).total, 3)
    engine.state.decisions.dec_ancient = { id: 'dec_ancient', triggerIds: ['trg_old'], threadKey: 'octo:chat-2',
      at: hoursAgo(24 * 8), kind: 'accept', strength: 'explicit', rules: [] }
    // Eight days old falls outside '7d' (which used to mean "no bound") but still counts in all-time.
    assert.equal(engine.decisionsView({ window: '7d' }).total, 3)
    assert.equal(engine.decisionsView().total, 4)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('decisionsView filters rejected records by their own repository, not the default repo', async () => {
  const stateDir = await dir()
  try {
    const config = multiRepoConfig()
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: panelTokens, error: undefined }),
    } })
    await engine.load()
    await engine.state.atomic((doc) => {
      const decision = (id, at, repoId, extra = {}) => ({ id, triggerIds: [], at, kind: 'ignore', strength: 'explicit',
        rules: [], ...(repoId ? { repoId } : {}), ...extra })
      doc.decisions = {
        dec_web: decision('dec_web', hoursAgo(1), 'web-app'),
        dec_ebs: decision('dec_ebs', hoursAgo(2), 'ebs'),
        // Legacy record with no repoId of its own: it still resolves through its Ticket.
        dec_legacy: decision('dec_legacy', hoursAgo(3), undefined,
          { kind: 'accept', ticketId: 'tkt_legacy' }),
      }
      doc.tickets = { tkt_legacy: { id: 'tkt_legacy', title: '旧工单', status: 'ready', repoId: 'web-app',
        createdAt: hoursAgo(3), updatedAt: hoursAgo(3) } }
    })
    // An ignored record of repo `ebs` must be found under `ebs` and not under the default repo `web-app`.
    const ebs = engine.decisionsView({ repoId: 'ebs' })
    assert.equal(ebs.total, 1)
    assert.deepEqual(ebs.items.map(decision => decision.id), ['dec_ebs'])
    assert.equal(ebs.counts.all, 1)
    const web = engine.decisionsView({ repoId: 'web-app' })
    assert.equal(web.total, 2)
    assert.deepEqual(web.items.map(decision => decision.id), ['dec_web', 'dec_legacy'])
    assert.equal(engine.decisionsView({ repoId: 'missing' }).total, 0)
    // The repository filter is an intersection with kind and text, applied before pagination.
    assert.equal(engine.decisionsView({ repoId: 'web-app', kind: 'ignore' }).total, 1)
    const page = engine.decisionsView({ repoId: 'web-app', limit: 1, offset: 1 })
    assert.equal(page.total, 2)
    assert.deepEqual(page.items.map(decision => decision.id), ['dec_legacy'])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// Multi-repository execution surface (#12).
// ---------------------------------------------------------------------------

const multiRepoConfig = () => ({ ...panelConfig, defaultRepo: 'web-app',
  octo: { ...panelConfig.octo, watchChatIds: ['chat-1', 'chat-ebs'],
    chatRepos: { 'chat-1': 'web-app', 'chat-ebs': 'ebs' } },
  repos: [
    { id: 'web-app', name: 'web-app', kind: 'web', repo: '/repo/web-app', baseBranch: 'dev', featurePrefix: 'feature/',
      worktreeRoot: '/tmp/wt', verifyMode: 'web-uat', acceptance: 'deployed', gates: ['standards'],
      gitlab: { baseUrl: 'https://gitlab.example', project: 'g/web-app', targetBranch: 'dev', tokenFile: '/tmp/ml.token',
        createMr: 'api', uatUrl: 'https://uat.example/', healthUrl: 'https://uat.example/health', verifySeconds: 120 } },
    { id: 'ebs', name: 'ebs', kind: 'external', repo: '/repo/ebs', baseBranch: 'develop', featurePrefix: 'feature/',
      worktreeRoot: '/tmp/wt', verifyMode: 'manual', acceptance: 'merged',
      prepareCommand: 'python3 scripts/local/export_cux_objects.py',
      postGatesCommand: 'python3 scripts/local/export_cux_objects.py',
      gates: [{ name: 'ebs-deploy', command: 'python3 scripts/local/deploy_object.py --changed --base develop' }],
      gitlab: { baseUrl: 'https://gitlab.example', project: 'group/project-b', targetBranch: 'develop',
        tokenFile: '/tmp/ebs.token', createMr: 'api', ci: false } },
  ] })

test('multi-repo status: one execution card per repository, manual merges wait for a person, acceptance clears it', async () => {
  const stateDir = await dir()
  try {
    const config = multiRepoConfig()
    const tokens = { octo: 'tok', gitlab: 'tok-ml', repoTokens: { 'web-app': 'tok-ml', ebs: 'tok-ebs' } }
    const engine = new Engine({ stateDir, log: () => {}, deps: { loadConfig: () => ({ exists: true, config, tokens, error: undefined }) } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = {
        tkt_web: { id: 'tkt_web', title: 'web 工单', status: 'deployed', repoId: 'web-app', createdAt: hoursAgo(1), updatedAt: hoursAgo(1),
          origin: { threadKey: 'octo:chat-1' }, links: { verification: { at: hoursAgo(1), merged: true } } },
        tkt_ebs: { id: 'tkt_ebs', title: 'ebs 工单', status: 'merged', repoId: 'ebs', createdAt: hoursAgo(2), updatedAt: hoursAgo(2),
          origin: { threadKey: 'octo:chat-ebs' }, links: { verification: { at: hoursAgo(2), merged: true } } },
      }
      doc.ticketOrder = ['tkt_ebs', 'tkt_web']
      doc.threads = { 'octo:chat-1': { key: 'octo:chat-1', title: 'SuperAgent', createdAt: hoursAgo(3), lastAt: hoursAgo(1) } }
    })
    const status = engine.status()
    assert.deepEqual(status.repos.map(repo => repo.id), ['web-app', 'ebs'])
    assert.equal(status.repos[1].verifyMode, 'manual')
    assert.deepEqual(status.sources.map(source => source.id), ['octo', 'gitlab:web-app', 'gitlab:ebs'])
    // A merged manual-repo ticket still needs a person, so both tickets count as waiting.
    assert.equal(status.counts.needsHuman, 2)
    assert.equal(status.load.waiting, 2)
    assert.equal(status.tickets.find(ticket => ticket.id === 'tkt_ebs').repoName, 'ebs')
    assert.equal(status.tickets.find(ticket => ticket.id === 'tkt_ebs').repoAcceptance, 'merged')

    const accepted = await engine.acceptTicket({ ticketId: 'tkt_ebs', ok: true })
    assert.equal(accepted.ticket.links.acceptance.ok, true)
    const after = engine.status()
    assert.equal(after.counts.needsHuman, 1)
    assert.equal(after.load.waiting, 1)
    // Rejecting before the merge is over is still refused by the same rule.
    const bad = await engine.acceptTicket({ ticketId: 'tkt_web', ok: true })
    assert.equal(bad.invalid, undefined) // deployed web ticket is acceptable
    const notReady = await engine.acceptTicket({ ticketId: 'tkt_unknown', ok: true })
    assert.equal(notReady.missing, true)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('routes an Octo chat to its repository and stamps the ticket', async () => {
  const stateDir = await dir()
  try {
    const config = multiRepoConfig()
    const tokens = { octo: 'tok', gitlab: 'tok-ml', repoTokens: { 'web-app': 'tok-ml', ebs: 'tok-ebs' } }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens, error: undefined }),
      createClient: async () => ({
        syncMessages: async () => ({ messages: [
          { channelId: 'chat-ebs', messageSeq: 7, fromUid: 'u1', contentType: 1, text: 'CUX 包体加一个日志', at: hoursAgo(0.1) }] }),
      }),
    } })
    await engine.load()
    await engine.state.atomic((doc) => { doc.channelCursors = { 'chat-ebs': 6 } })
    const result = await engine.pollSync({ exists: true, config, tokens }, { dryRun: false })
    assert.equal(result.accepted.length, 1)
    const ticket = Object.values(engine.state.tickets)[0]
    assert.equal(ticket.repoId, 'ebs')
  } finally { await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('auto-run forwards the host context to the executor (worker needs it)', async () => {
  const stateDir = await dir()
  try {
    const ctx = { id: 'host-ctx', get: name => ({ name }) }
    const seen = []
    const engine = new Engine({ stateDir, ctx, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...panelConfig, paused: false, executor: { ...panelConfig.executor, enabled: true, autoRun: true } },
        tokens: panelTokens, error: undefined }),
      executeTicket: async options => { seen.push(options); return { status: 'mr-open' } },
    } })
    await engine.load()
    await engine.autoExecute(['tkt_ctx'])
    assert.equal(seen.length, 1)
    assert.equal(seen[0].ctx, ctx)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a SQL snippet is merged as context into the next explicit request', async () => {
  const stateDir = await dir()
  try {
    const messages = [
      syncedMessage(201, { at: '2026-11-04T02:58:00.000Z',
        text: 'SELECT Gcc.Segment1 公司,\n       Hou.Name 公司名称,\n       Gjh.Period_Name 期间' }),
      syncedMessage(202, { text: '依据这个SQL，写一个视图。要求：\n1、字段名用英文' }),
    ]
    const client = fakeSyncClient(() => messages)
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: syncConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    await engine.state.atomic((doc) => { doc.channelCursors = { 'chat-1': 200 } })
    const result = await engine.pollSync({ exists: true, config: syncConfig, tokens: { octo: 'tok' } }, { dryRun: false })
    assert.equal(result.accepted.length, 1)
    assert.equal(result.ignored.length, 1)
    assert.equal(result.ignored[0].reason[0].code, 'contextOnly')
    const ticket = Object.values(engine.state.tickets)[0]
    assert.match(ticket.title, /依据这个SQL/)
    assert.match(ticket.body, /SELECT Gcc\.Segment1/)
    assert.match(ticket.body, /依据这个SQL/)
    assert.ok(ticket.body.indexOf('SELECT Gcc.Segment1') < ticket.body.indexOf('依据这个SQL'))
    assert.equal(ticket.origin.contextTriggerIds.length, 1)
    const contextDecision = Object.values(engine.state.decisions).find(decision => decision.kind === 'ignore')
    assert.equal(contextDecision.contextUsedBy, ticket.id)
  } finally { await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('a failed Ticket can be dismissed from the human queue; a deployed one cannot', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  try {
    const dismissed = await engine.dismissTicket({ ticketId: 'tkt_fail', note: '重复工单' })
    assert.equal(dismissed.ticket.status, 'dismissed')
    assert.equal(dismissed.ticket.links.dismissed.note, '重复工单')
    assert.equal(engine.ticketsView({ stage: 'done' }).items.some(ticket => ticket.id === 'tkt_fail'), true)
    assert.equal(engine.ticketsView({ stage: 'failed' }).items.some(ticket => ticket.id === 'tkt_fail'), false)
    const invalid = await engine.dismissTicket({ ticketId: 'tkt_wait' })
    assert.ok(invalid.invalid)
    assert.equal((await engine.dismissTicket({ ticketId: 'nope' })).missing, true)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('dismissing a Ticket removes its worktree and local branch before hiding it', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: panelConfig, tokens: panelTokens, error: undefined }),
      removeWorktree: async options => { calls.push(options); return { worktreeRemoved: true, branchRemoved: true, branchKept: false } },
    } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_clean: { id: 'tkt_clean', title: '失败工单', status: 'failed', createdAt: hoursAgo(1), updatedAt: hoursAgo(1),
        repoId: 'web-app', origin: { threadKey: 'octo:chat-1' },
        links: { branch: 'feature/tkt_clean', worktree: '/tmp/wt/tkt_clean' } } }
      doc.ticketOrder = ['tkt_clean']
    })
    const result = await engine.dismissTicket({ ticketId: 'tkt_clean', note: '重复' })
    assert.equal(result.ticket.status, 'dismissed')
    assert.deepEqual(result.cleanup, { worktreeRemoved: true, branchRemoved: true, branchKept: false })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].path, '/tmp/wt/tkt_clean')
    assert.equal(calls[0].branch, 'feature/tkt_clean')
    assert.equal(result.ticket.links.cleanup.worktreeRemoved, true)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a cleanup failure keeps the Ticket visible instead of dismissing it silently', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: panelConfig, tokens: panelTokens, error: undefined }),
      removeWorktree: async () => ({ worktreeRemoved: false, branchRemoved: false, branchKept: false }),
    } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_clean: { id: 'tkt_clean', title: '失败工单', status: 'failed', createdAt: hoursAgo(1), updatedAt: hoursAgo(1),
        repoId: 'web-app', origin: { threadKey: 'octo:chat-1' }, links: { branch: 'feature/tkt_clean' } } }
      doc.ticketOrder = ['tkt_clean']
    })
    const result = await engine.dismissTicket({ ticketId: 'tkt_clean' })
    assert.match(result.cleanupFailed, /无法删除本地分支/)
    assert.equal(engine.state.tickets.tkt_clean.status, 'failed')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('acceptance records the sign-off then cleans the local worktree and branch', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const config = { ...baseConfig, repos: [{ id: 'web-app', name: 'web-app', repo: '/tmp/repo', baseBranch: 'dev',
      featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', verifyMode: 'web-uat', acceptance: 'deployed',
      gitlab: { ...baseConfig.gitlab } }], defaultRepo: 'web-app' }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
      removeWorktree: async args => { calls.push(args); return { worktreeRemoved: true, branchRemoved: true, branchKept: false } },
    } })
    await engine.load()
    const ticket = { id: 'tkt_accept', title: 't', status: 'deployed', repoId: 'web-app',
      links: { branch: 'feature/tkt_accept', worktree: '/tmp/wt/tkt_accept' } }
    await engine.state.atomic(doc => { doc.tickets[ticket.id] = ticket })
    const result = await engine.acceptTicket({ ticketId: ticket.id, ok: true, note: 'UAT OK' })
    assert.equal(result.ticket.links.acceptance.ok, true)
    assert.deepEqual(calls, [{ repo: '/tmp/repo', path: '/tmp/wt/tkt_accept', branch: 'feature/tkt_accept', timeoutMs: 120_000 }])
    assert.equal(result.cleanup.worktreeRemoved, true)
    assert.equal(result.ticket.links.cleanup.worktreeRemoved, true)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a rejected acceptance keeps the worktree for the next fix', async () => {
  const stateDir = await dir()
  try {
    let calls = 0
    const config = { ...baseConfig, repos: [{ id: 'web-app', name: 'web-app', repo: '/tmp/repo', baseBranch: 'dev',
      featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', verifyMode: 'web-uat', acceptance: 'deployed',
      gitlab: { ...baseConfig.gitlab } }], defaultRepo: 'web-app' }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
      removeWorktree: async () => { calls += 1; return { worktreeRemoved: true, branchRemoved: true } },
    } })
    await engine.load()
    const ticket = { id: 'tkt_reject', title: 't', status: 'deployed', repoId: 'web-app',
      links: { branch: 'feature/tkt_reject', worktree: '/tmp/wt/tkt_reject' } }
    await engine.state.atomic(doc => { doc.tickets[ticket.id] = ticket })
    const result = await engine.acceptTicket({ ticketId: ticket.id, ok: false })
    assert.equal(result.ticket.links.acceptance.ok, false)
    assert.equal(calls, 0)
    assert.equal(result.cleanup, undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('acceptance survives a cleanup failure and reports it', async () => {
  const stateDir = await dir()
  try {
    const config = { ...baseConfig, repos: [{ id: 'web-app', name: 'web-app', repo: '/tmp/repo', baseBranch: 'dev',
      featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', verifyMode: 'web-uat', acceptance: 'deployed',
      gitlab: { ...baseConfig.gitlab } }], defaultRepo: 'web-app' }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
      removeWorktree: async () => { throw new Error('worktree busy') },
    } })
    await engine.load()
    const ticket = { id: 'tkt_busy', title: 't', status: 'deployed', repoId: 'web-app',
      links: { branch: 'feature/tkt_busy', worktree: '/tmp/wt/tkt_busy' } }
    await engine.state.atomic(doc => { doc.tickets[ticket.id] = ticket })
    const result = await engine.acceptTicket({ ticketId: ticket.id, ok: true })
    assert.equal(result.ticket.links.acceptance.ok, true)
    assert.equal(result.cleanup.failed, 'worktree busy')
    assert.equal(result.ticket.links.cleanup.failed, 'worktree busy')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

const mergedAcceptConfig = () => ({ ...baseConfig, repos: [{ id: 'web-app', name: 'web-app', repo: '/tmp/repo', baseBranch: 'dev',
  featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', verifyMode: 'manual', acceptance: 'merged',
  gitlab: { ...baseConfig.gitlab } }], defaultRepo: 'web-app' })

test('accepting a merged Ticket also deletes its remote feature branch', async () => {
  const stateDir = await dir()
  try {
    const remoteCalls = []
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: mergedAcceptConfig(), tokens: { octo: 'tok' }, error: undefined }),
      removeWorktree: async () => ({ worktreeRemoved: true, branchRemoved: true, branchKept: false }),
      deleteRemoteBranch: async args => { remoteCalls.push(args); return { deleted: true } },
    } })
    await engine.load()
    const ticket = { id: 'tkt_merged', title: 't', status: 'merged', repoId: 'web-app',
      links: { branch: 'feature/tkt_merged', worktree: '/tmp/wt/tkt_merged', verification: { merged: true } } }
    await engine.state.atomic(doc => { doc.tickets[ticket.id] = ticket })
    const result = await engine.acceptTicket({ ticketId: ticket.id, ok: true })
    assert.equal(result.ticket.links.acceptance.ok, true)
    assert.deepEqual(remoteCalls, [{ repo: '/tmp/repo', branch: 'feature/tkt_merged', timeoutMs: 120_000 }])
    assert.equal(result.cleanup.remoteBranchDeleted, true)
    assert.equal(result.ticket.links.cleanup.remoteBranchDeleted, true)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('accepting a Ticket that is not merged leaves the remote feature branch alone', async () => {
  const stateDir = await dir()
  try {
    let remoteCalls = 0
    const config = { ...baseConfig, repos: [{ id: 'web-app', name: 'web-app', repo: '/tmp/repo', baseBranch: 'dev',
      featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', verifyMode: 'web-uat', acceptance: 'deployed',
      gitlab: { ...baseConfig.gitlab } }], defaultRepo: 'web-app' }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
      removeWorktree: async () => ({ worktreeRemoved: true, branchRemoved: true, branchKept: false }),
      deleteRemoteBranch: async () => { remoteCalls += 1; return { deleted: true } },
    } })
    await engine.load()
    const ticket = { id: 'tkt_deployed', title: 't', status: 'deployed', repoId: 'web-app',
      links: { branch: 'feature/tkt_deployed', worktree: '/tmp/wt/tkt_deployed', verification: { merged: false } } }
    await engine.state.atomic(doc => { doc.tickets[ticket.id] = ticket })
    const result = await engine.acceptTicket({ ticketId: ticket.id, ok: true })
    assert.equal(result.ticket.links.acceptance.ok, true)
    assert.equal(remoteCalls, 0)
    assert.equal(result.cleanup.remoteBranchDeleted, undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('accepting a merged Ticket never deletes a non-feature branch', async () => {
  const stateDir = await dir()
  try {
    let remoteCalls = 0
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: mergedAcceptConfig(), tokens: { octo: 'tok' }, error: undefined }),
      removeWorktree: async () => ({ worktreeRemoved: true, branchRemoved: true, branchKept: false }),
      deleteRemoteBranch: async () => { remoteCalls += 1; return { deleted: true } },
    } })
    await engine.load()
    const ticket = { id: 'tkt_release', title: 't', status: 'merged', repoId: 'web-app',
      links: { branch: 'release/tkt_release', worktree: '/tmp/wt/tkt_release', verification: { merged: true } } }
    await engine.state.atomic(doc => { doc.tickets[ticket.id] = ticket })
    const result = await engine.acceptTicket({ ticketId: ticket.id, ok: true })
    assert.equal(result.ticket.links.acceptance.ok, true)
    assert.equal(remoteCalls, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a remote-branch deletion failure warns but does not block acceptance', async () => {
  const stateDir = await dir()
  try {
    const logs = []
    const engine = new Engine({ stateDir, log: line => logs.push(line), deps: {
      loadConfig: () => ({ exists: true, config: mergedAcceptConfig(), tokens: { octo: 'tok' }, error: undefined }),
      removeWorktree: async () => ({ worktreeRemoved: true, branchRemoved: true, branchKept: false }),
      deleteRemoteBranch: async () => { throw new Error('remote ref locked') },
    } })
    await engine.load()
    const ticket = { id: 'tkt_remote_fail', title: 't', status: 'merged', repoId: 'web-app',
      links: { branch: 'feature/tkt_remote_fail', worktree: '/tmp/wt/tkt_remote_fail', verification: { merged: true } } }
    await engine.state.atomic(doc => { doc.tickets[ticket.id] = ticket })
    const result = await engine.acceptTicket({ ticketId: ticket.id, ok: true })
    assert.equal(result.ticket.links.acceptance.ok, true)
    assert.equal(result.cleanup.remoteBranchDeleted, undefined)
    assert.equal(result.cleanup.remoteBranchError, 'remote ref locked')
    assert.equal(result.cleanup.failed, undefined)
    assert.equal(result.ticket.links.cleanup.remoteBranchError, 'remote ref locked')
    assert.ok(logs.some(line => line.includes('cleanup remote branch feature/tkt_remote_fail failed')))
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// P0-5 actionable inbox: five derived kinds, frozen dedupe keys, read/resolve/auto-resolve.
// ---------------------------------------------------------------------------

const inboxConfig = () => normalizeRepos({
  ...panelConfig,
  enabled: true,
  paused: false,
  executor: { ...panelConfig.executor, enabled: true, autoRun: false },
  repos: [
    { id: 'web-app', name: 'web-app', kind: 'web', repo: '/repo/web-app', baseBranch: 'dev', featurePrefix: 'feature/',
      worktreeRoot: '/tmp/wt', verifyMode: 'web-uat', acceptance: 'deployed',
      gitlab: { baseUrl: 'https://gitlab.example', project: 'g/web-app', targetBranch: 'dev', createMr: 'api',
        tokenFile: '/tmp/none.token' } },
    { id: 'ebs', name: 'ebs', kind: 'external', repo: '/repo/ebs', baseBranch: 'develop', featurePrefix: 'feature/',
      worktreeRoot: '/tmp/wt', verifyMode: 'manual', acceptance: 'merged',
      gitlab: { baseUrl: 'https://gitlab.example', project: 'g/ebs', targetBranch: 'develop', createMr: 'api',
        tokenFile: '/tmp/ebs.token' } },
  ],
  defaultRepo: 'web-app',
  octo: { ...panelConfig.octo, watchChatIds: ['chat-1'], chatTitles: { 'chat-1': 'SuperAgent' } },
})

// The first repository has no token on purpose: that is the "broken source" the inbox has to surface.
const inboxTokens = { octo: 'tok', repoTokens: { ebs: 'tok-ebs' } }

async function seedInboxState(engine) {
  await engine.state.atomic((doc) => {
    const pendingGate = { name: 'standards', command: 'pnpm lint', exitCode: 1, timedOut: false, durationMs: 1200,
      outputTail: '> lint\nfirst line\n最后一行：lint 失败', changedPaths: ['src/a.js'], at: hoursAgo(1) }
    doc.tickets = {
      tkt_gate: { id: 'tkt_gate', title: '闸门工单', status: 'gate-blocked', runId: 'run_gate', createdAt: hoursAgo(1),
        updatedAt: hoursAgo(1), pendingGate, links: { acceptance: { ok: false, at: hoursAgo(2) } } },
      tkt_accept: { id: 'tkt_accept', title: '部署工单', status: 'deployed', repoId: 'web-app', createdAt: hoursAgo(2), links: {} },
      tkt_merged: { id: 'tkt_merged', title: '合并工单', status: 'merged', repoId: 'ebs', createdAt: hoursAgo(3), links: {} },
      tkt_fail: { id: 'tkt_fail', title: '失败工单', status: 'failed', repoId: 'web-app', runId: 'run_fail',
        createdAt: hoursAgo(4), links: {} },
      tkt_norun: { id: 'tkt_norun', title: '无运行失败', status: 'failed', createdAt: hoursAgo(4.5), links: {} },
      tkt_acked: { id: 'tkt_acked', title: '已验收', status: 'deployed', repoId: 'web-app', createdAt: hoursAgo(5),
        links: { acceptance: { ok: true, at: hoursAgo(5) } } },
      tkt_dismissed: { id: 'tkt_dismissed', title: '已忽略', status: 'dismissed', createdAt: hoursAgo(6), links: {} },
    }
    doc.ticketOrder = Object.keys(doc.tickets)
    doc.runs = [
      { id: 'run_gate', ticketId: 'tkt_gate', status: 'waiting_for_human', stopReason: 'gate_failed', errorCode: 'gate_failed',
        startedAt: hoursAgo(1), pendingGate },
      { id: 'run_fail', ticketId: 'tkt_fail', status: 'failed', stopReason: 'worker_failed', errorCode: 'worker_failed',
        error: 'worker crashed: exit 1', startedAt: hoursAgo(4) },
    ]
    doc.lastError = 'octo sync failed: timeout'
    doc.sources = { octo: { state: 'ready', at: hoursAgo(0.1) }, gitlab: { state: 'idle' } }
  })
}

function seededInboxEngine(config = inboxConfig(), tokens = inboxTokens) {
  const stateDir = dir()
  return stateDir.then(async (dirPath) => {
    const engine = new Engine({ stateDir: dirPath, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens, error: undefined }),
    } })
    await engine.load()
    await seedInboxState(engine)
    await engine.refreshInbox()
    return { engine, stateDir: dirPath }
  })
}

test('refreshInbox derives the five kinds with frozen dedupe keys and a stable order (P0 §1.4)', async () => {
  const { engine, stateDir } = await seededInboxEngine()
  try {
    const view = engine.inboxView()
    const byKey = new Map(view.items.map(item => [item.dedupeKey, item]))
    assert.equal(byKey.size, view.items.length)

    const gate = byKey.get('gate:tkt_gate:run_gate')
    assert.ok(gate)
    assert.equal(gate.kind, 'gate')
    assert.equal(gate.blocking, true)
    assert.equal(gate.priority, 'urgent')
    assert.equal(gate.title, '闸门 standards 未通过，等待你处理')
    assert.equal(gate.summary, '最后一行：lint 失败')
    assert.deepEqual(gate.refs, { ticketId: 'tkt_gate', runId: 'run_gate' })

    const accept = byKey.get('accept:tkt_accept')
    assert.ok(accept)
    assert.equal(accept.kind, 'accept')
    assert.equal(accept.blocking, true)
    assert.equal(accept.priority, 'normal')
    assert.equal(accept.title, '工单「部署工单」等待验收')
    assert.equal(accept.summary, 'web-app · deployed')
    assert.deepEqual(accept.refs, { ticketId: 'tkt_accept', repoId: 'web-app' })
    // A repo whose acceptance happens after the merge also waits for a person even though the MR is merged.
    assert.equal(byKey.get('accept:tkt_merged').summary, 'ebs · merged')
    // Accepted / dismissed tickets never produce an accept item.
    assert.equal(byKey.has('accept:tkt_acked'), false)
    assert.equal(byKey.has('accept:tkt_dismissed'), false)

    const failure = byKey.get('failure:tkt_fail:run_fail')
    assert.equal(failure.kind, 'failure')
    assert.equal(failure.blocking, false)
    assert.equal(failure.priority, 'normal')
    assert.equal(failure.title, '工单「失败工单」执行失败')
    assert.equal(failure.summary, 'worker crashed: exit 1')
    // No current run → the contract's `none` fallback keeps the key stable.
    assert.equal(byKey.get('failure:tkt_norun:none').summary, '')

    const source = byKey.get('source:gitlab:web-app')
    assert.equal(source.kind, 'source')
    assert.equal(source.blocking, false)
    assert.equal(source.priority, 'high')
    assert.equal(source.title, 'web-app 来源异常')
    assert.match(source.summary, /GitLab token/)
    assert.deepEqual(source.refs, { repoId: 'web-app', sourceId: 'gitlab:web-app' })

    const engineItem = byKey.get('engine:last')
    assert.equal(engineItem.kind, 'engine')
    assert.equal(engineItem.blocking, false)
    assert.equal(engineItem.priority, 'high')
    assert.equal(engineItem.title, '引擎错误')
    assert.equal(engineItem.summary, 'octo sync failed: timeout')
    assert.deepEqual(engineItem.refs, {})

    // Ordering: blocking first, then priority rank, then newest created first inside one rank.
    const firstSystem = view.items.findIndex(item => item.blocking !== true)
    assert.ok(firstSystem > 0)
    assert.equal(view.items.slice(0, firstSystem).every(item => item.blocking === true), true)
    assert.equal(view.items.slice(firstSystem).every(item => item.blocking !== true), true)
    assert.equal(view.items[0].dedupeKey, 'gate:tkt_gate:run_gate')
    const systemPriorities = view.items.slice(firstSystem).map(item => item.priority)
    assert.deepEqual([...new Set(systemPriorities)], ['high', 'normal'])
    assert.equal(view.items.at(-1).priority, 'normal') // the failure item is the lowest-ranked system row

    // Counts: blocking = gate + two acceptances, system = two failures + source + engine.
    assert.deepEqual(view.counts, { blocking: 3, system: 4, unread: 7 })
    assert.deepEqual(engine.status().inbox, view.counts)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('the inbox only offers acceptance a person can perform, and publishing for a finished push-less run (B2/B3)', async () => {
  const { engine, stateDir } = await seededInboxEngine()
  try {
    await engine.state.atomic((doc) => {
      // `mr-open` / `ci-passed` are observations the engine advances by itself: the panel's accept action refuses them
      // and a blocking inbox item cannot be resolved by hand, so they must not become "等待验收" (B2).
      doc.tickets.tkt_ci = { id: 'tkt_ci', title: 'CI 通过工单', status: 'ci-passed', repoId: 'web-app',
        createdAt: hoursAgo(1), links: {} }
      doc.tickets.tkt_mr = { id: 'tkt_mr', title: 'MR 待合并工单', status: 'mr-open', repoId: 'web-app',
        createdAt: hoursAgo(1), links: {} }
      // A real run whose push was skipped by `executor.allowPush=false` leaves delivered work waiting for a person.
      doc.tickets.tkt_unpushed = { id: 'tkt_unpushed', title: '闸门通过未推送', status: 'ready', repoId: 'web-app',
        runId: 'run_unpushed', createdAt: hoursAgo(1), links: {} }
      doc.ticketOrder = Object.keys(doc.tickets)
      // The executor writes index rows through `summarizeRun`, which omits a false `dryRun`. Seeding the raw object with
      // `dryRun: false` made this test pass while the real writer produced a row the inbox could not recognise.
      doc.runs.push(summarizeRun({ id: 'run_unpushed', ticketId: 'tkt_unpushed', dryRun: false, status: 'gates-passed',
        stopReason: 'done', startedAt: hoursAgo(1) }))
    })
    await engine.refreshInbox()
    const view = engine.inboxView()
    const byKey = new Map(view.items.map(item => [item.dedupeKey, item]))
    assert.equal(byKey.has('accept:tkt_ci'), false)
    assert.equal(byKey.has('accept:tkt_mr'), false)
    // A deploy-verified repository still asks for the human sign-off.
    assert.ok(byKey.has('accept:tkt_accept'))
    const publish = byKey.get('publish:tkt_unpushed:run_unpushed')
    assert.ok(publish)
    assert.equal(publish.blocking, true)
    // D2-06: with `allowPush=false` publishing is not one click away — the item names the skipped push and both ways
    // out (enable push, or dismiss the Ticket) instead of promising "confirm publish".
    assert.equal(publish.title, '工单「闸门通过未推送」改动已完成但未推送（allowPush=false）')
    assert.match(publish.summary, /允许推送.*再发布.*忽略并清理/)
    // Exactly one publish item, and no acceptance item for the same Ticket: the person is asked for the one action the
    // Ticket actually needs.
    assert.equal(view.items.filter(item => item.kind === 'publish').length, 1)
    assert.equal(byKey.has('accept:tkt_unpushed'), false)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('inbox read is idempotent, blocking items refuse manual resolve, refresh does not recreate resolved items', async () => {
  const { engine, stateDir } = await seededInboxEngine()
  try {
    const failure = engine.inbox.byKey('failure:tkt_fail:run_fail')
    const gate = engine.inbox.byKey('gate:tkt_gate:run_gate')
    assert.equal(await engine.readInbox('ibx_missing'), undefined)

    const read = await engine.readInbox(failure.id)
    assert.ok(read.readAt)
    const again = await engine.readInbox(failure.id)
    assert.equal(again.readAt, read.readAt) // idempotent: no second timestamp
    assert.equal(engine.inboxCounts().unread, 6)

    // Contract §2: a blocking item can only be settled by its action (index maps this error to 409).
    await assert.rejects(() => engine.resolveInbox(gate.id, { action: 'manual' }),
      error => error.code === 'inbox-blocking' && error.status === 409)
    assert.equal(engine.inbox.get(gate.id).resolvedAt, undefined)

    const resolved = await engine.resolveInbox(failure.id, { action: 'manual', note: 'seen' })
    assert.equal(resolved.resolvedAction, 'manual')
    assert.ok(resolved.resolvedAt)
    assert.equal(engine.inboxView().items.some(item => item.id === failure.id), false)
    // The condition still holds, but the manual resolve survives the next derivation.
    await engine.refreshInbox()
    const still = engine.inbox.get(failure.id)
    assert.equal(still.resolvedAt, resolved.resolvedAt)
    assert.equal(engine.inboxView().items.some(item => item.id === failure.id), false)
    assert.equal(await engine.resolveInbox('ibx_missing'), undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a cleared condition auto-resolves its item on disk and content updates keep readAt', async () => {
  const { engine, stateDir } = await seededInboxEngine()
  try {
    const accept = engine.inbox.byKey('accept:tkt_accept')
    const readAt = (await engine.readInbox(accept.id)).readAt
    await engine.state.atomic((doc) => {
      doc.tickets.tkt_accept.links = { acceptance: { ok: true, at: new Date().toISOString() } }
    })
    await engine.refreshInbox()
    const resolved = engine.inbox.get(accept.id)
    assert.ok(resolved) // auto resolve keeps the row as evidence instead of deleting it
    assert.equal(resolved.resolvedAction, 'auto')
    assert.ok(resolved.resolvedAt)
    assert.equal(resolved.readAt, readAt)
    assert.equal(engine.inboxView().items.some(item => item.dedupeKey === 'accept:tkt_accept'), false)

    const engineItem = engine.inbox.byKey('engine:last')
    const engineReadAt = (await engine.readInbox(engineItem.id)).readAt
    const id = engineItem.id
    const createdAt = engineItem.createdAt
    await engine.state.atomic((doc) => { doc.lastError = 'octo sync failed: rate limited' })
    await engine.refreshInbox()
    const updated = engine.inbox.byKey('engine:last')
    assert.equal(updated.id, id)
    assert.equal(updated.createdAt, createdAt)
    assert.equal(updated.summary, 'octo sync failed: rate limited')
    assert.equal(updated.readAt, engineReadAt)
    assert.ok(updated.updatedAt)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('refreshInbox writes nothing when the derived set is unchanged', async () => {
  const { engine, stateDir } = await seededInboxEngine()
  try {
    const saves = []
    const original = engine.inbox.save.bind(engine.inbox)
    engine.inbox.save = async () => { saves.push(1); return original() }
    const result = await engine.refreshInbox()
    assert.deepEqual(result, { changed: false, created: 0, updated: 0, resolved: 0, reopened: 0 })
    assert.deepEqual(saves, [])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('refreshInbox tolerates an empty state and a missing or unreadable config', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => { throw new Error('live.json unreadable') },
    } })
    await assert.doesNotReject(() => engine.load())
    assert.deepEqual(engine.inboxView(), { items: [], counts: { blocking: 0, system: 0, unread: 0 }, attentionPins: [], mergedReminders: [] })
    assert.deepEqual(await engine.refreshInbox(), { changed: false, created: 0, updated: 0, resolved: 0, reopened: 0 })
    assert.equal(await engine.readInbox('ibx_x'), undefined)

    // A partial config (no gitlab/repos) must not produce a source item or throw.
    const partial = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: {}, tokens: {} }),
    } })
    await partial.load()
    assert.deepEqual(partial.inboxView().items, [])
    assert.deepEqual(partial.inboxView().counts, { blocking: 0, system: 0, unread: 0 })
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// P1-1 raw signals (contract §2): every candidate is stored before/after interpretation, and can be replayed.
// ---------------------------------------------------------------------------

const signalConfig = (over = {}) => ({
  ...baseConfig, enabled: true,
  octo: { ...baseConfig.octo, watchChatIds: ['chat-1'], allowAnyHuman: true, chatTitles: { 'chat-1': 'SuperAgent' } },
  ...over,
})

async function eventsEngine(stateDir, events, over = {}) {
  const client = fakeClient(events)
  const engine = new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config: signalConfig(over), tokens: { octo: 'tok' }, error: undefined }),
    createClient: async () => client,
  } })
  await engine.load()
  return { engine, client }
}

test('every intake candidate becomes a signal — accepted, ignored and skipped (P1 §2.2)', async () => {
  const stateDir = await dir()
  try {
    const { engine } = await eventsEngine(stateDir, [
      groupEvent({ eventId: 201, messageId: 9201 }),
      groupEvent({ eventId: 202, messageId: 9202, text: '执行生产 DDL 并合并到 dev' }),
      groupEvent({ eventId: 203, messageId: 9203, channelId: undefined, channelType: undefined }),
    ])
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.accepted.length, 1)
    assert.equal(result.ignored.length, 1)
    assert.equal(result.skipped.length, 1)
    const signals = engine.signals.all()
    assert.equal(signals.length, 3)
    // Accepted: processed, with both ids, and the decision points back at the signal.
    const accepted = signals.find(signal => signal.status === 'processed')
    assert.equal(accepted.entryPoint, 'events')
    assert.equal(accepted.type, 'event')
    assert.equal(accepted.externalId, 'chat-1:9201')
    assert.equal(accepted.scopeKey, 'octo:chat-1')
    assert.equal(accepted.occurredAt, '2026-11-04T03:00:00.000Z')
    const decision = engine.state.decisions[accepted.decisionId]
    assert.equal(decision.signalId, accepted.id)
    assert.equal(decision.actorKind, 'rule')
    assert.equal(decision.pipelineVersion, pipelineVersion())
    assert.equal(decision.kind, 'accept')
    const ticket = engine.state.tickets[decision.ticketId]
    assert.ok(ticket)
    assert.equal(accepted.triggerId, ticket.origin.triggerId)
    // Ignored by the rules: still recorded, with the filter code the panel shows as the reason.
    const ignored = signals.find(signal => signal.status === 'ignored')
    assert.equal(ignored.skipReason, 'highRisk')
    assert.equal(engine.state.decisions[ignored.decisionId].kind, 'ignore')
    // Filtered before evaluation (DM with no channel): kept as a skipped fact, never evaluated.
    const skipped = signals.find(signal => signal.status === 'skipped')
    assert.equal(skipped.skipReason, 'channel-missing')
    assert.equal(skipped.decisionId, undefined)
    assert.equal(skipped.entryPoint, 'events')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('sync intake records only new messages and keeps the static skip reasons', async () => {
  const stateDir = await dir()
  try {
    let messages = [syncedMessage(101)]
    const client = fakeSyncClient(() => messages)
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...signalConfig(),
        octo: { ...signalConfig().octo, intake: 'sync', allowSenderIds: ['user-1'] } }, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    await engine.pollOnce({ dryRun: false }) // initializes chat-1 at 101, records nothing
    assert.equal(engine.signals.all().length, 0)
    messages = [syncedMessage(101), syncedMessage(102), syncedMessage(103, { fromUid: '' }), syncedMessage(104)]
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.accepted.length, 2)
    assert.equal(result.skipped.length, 1)
    const signals = engine.signals.all()
    assert.deepEqual(signals.map(signal => signal.status).sort(), ['processed', 'processed', 'skipped'])
    for (const signal of signals) {
      assert.equal(signal.entryPoint, 'sync')
      assert.equal(signal.type, 'message.received')
      assert.equal(signal.scopeKey, 'octo:chat-1')
      assert.match(signal.externalId, /^chat-1:81\d\d$/)
    }
    assert.equal(signals.find(signal => signal.status === 'skipped').skipReason, 'system-message')
    // Re-seeing the same source event reuses the row instead of duplicating it (idempotent by external id).
    const first = await engine.recordSignal({ channelId: 'chat-1', fromUid: 'user-1', contentType: 1,
      text: '同一事件', messageId: 9099, channelType: 2 }, 'sync', { channelId: 'chat-1', messageId: 9099 })
    const second = await engine.recordSignal({ channelId: 'chat-1', fromUid: 'user-1', contentType: 1,
      text: '同一事件', messageId: 9099, channelType: 2 }, 'sync', { channelId: 'chat-1', messageId: 9099 })
    assert.equal(first.id, second.id)
    assert.equal(engine.signals.byExternalId('octo', 'chat-1:9099').id, first.id)
    assert.equal(engine.signals.all().filter(signal => signal.externalId === 'chat-1:9099').length, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a consumed group command becomes a fact in the flow, and no action can turn it into work', async () => {
  // §13.4: 目标：/收到/不对… are consumed before intake, so they used to leave no trace at all — the flow page could not
  // show the instruction the group sent. Recording it as a `command` signal keeps it visible without making it a
  // candidate: 接单 and 重放 refuse it, and a re-read of the same message finds it already handled.
  const stateDir = await dir()
  try {
    const { engine } = await eventsEngine(stateDir, [])
    const candidate = { channelId: 'chat-1', fromUid: 'user-1', contentType: 1, text: '收到', messageId: 9555, channelType: 2 }
    const signal = await engine.recordCommandSignal(candidate, 'sync', { channelId: 'chat-1', messageId: 9555 })
    assert.equal(signal.status, 'command')
    assert.equal(engine.signals.all().length, 1)
    // Idempotent: the same message re-read after a cursor rollback reuses the row instead of logging it twice.
    const again = await engine.recordCommandSignal(candidate, 'sync', { channelId: 'chat-1', messageId: 9555 })
    assert.equal(again.id, signal.id)
    assert.equal(engine.signals.all().length, 1)
    assert.equal((await engine.existingSignalFor(candidate, { channelId: 'chat-1', messageId: 9555 })).id, signal.id)
    // Neither operator action may turn the instruction into a Ticket.
    assert.match((await engine.acceptSignal(signal.id)).invalid, /群指令/)
    assert.match((await engine.replaySignal(signal.id)).invalid, /只有被过滤/)
    assert.equal(Object.keys(engine.state.decisions ?? {}).length, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a dry run reports candidates without writing a single signal row', async () => {
  const stateDir = await dir()
  try {
    const { engine } = await eventsEngine(stateDir, [groupEvent()])
    const result = await engine.pollOnce({ dryRun: true })
    assert.equal(result.accepted.length, 1)
    assert.equal(engine.signals.all().length, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a long raw signal keeps its full body for the row that opens it (U-05)', async () => {
  const stateDir = await dir()
  try {
    const longText = `${'这是一条很长的群消息，'.repeat(30)}完整内容只在这里出现。`
    const shortText = '修复：收款单银行账户必填校验'
    const { engine } = await eventsEngine(stateDir, [
      groupEvent({ eventId: 401, messageId: 9401, text: longText }),
      groupEvent({ eventId: 402, messageId: 9402, text: shortText }),
    ])
    await engine.pollOnce({ dryRun: false })
    const rows = engine.signalsView({}).items
    const longRow = rows.find(row => row.id && row.text !== undefined)
    const shortRow = rows.find(row => row.id !== longRow?.id)
    // The preview stays capped for the collapsed row; the full body rides along only when it is longer than that.
    assert.equal(longRow?.textPreview.length, 160)
    assert.equal(longRow?.text, longText.slice(0, 1000))
    assert.equal(shortRow?.text, undefined)
    assert.ok(shortRow?.textPreview.startsWith(shortText))
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('signalsView filters/counts/pages and signalView joins the decision, trigger and ticket', async () => {
  const stateDir = await dir()
  try {
    const { engine } = await eventsEngine(stateDir, [
      groupEvent({ eventId: 301, messageId: 9301 }),
      groupEvent({ eventId: 302, messageId: 9302, text: '执行生产 DDL' }),
      groupEvent({ eventId: 303, messageId: 9303, channelId: undefined, channelType: undefined }),
    ])
    await engine.pollOnce({ dryRun: false })
    const view = engine.signalsView({})
    assert.equal(view.total, 3)
    assert.deepEqual(view.counts, { all: 3, pending: 0, processed: 1, ignored: 1, skipped: 1, failed: 0,
      labels: { correct: 0, false_wake: 0, missed_wake: 0, cleared: 0 } })
    assert.equal(engine.signalsView({ status: 'skipped' }).items.length, 1)
    assert.equal(engine.signalsView({ status: 'skipped' }).counts.all, 3)
    assert.equal(engine.signalsView({ source: 'other' }).total, 0)
    assert.equal(engine.signalsView({ status: 'pending' }).total, 0)
    assert.equal(engine.signalsView({ limit: 1 }).items.length, 1)
    assert.equal(engine.signalsView({ limit: 1 }).total, 3)
    assert.equal(engine.signalsView({ limit: 1, offset: 1 }).items[0].id, view.items[1].id)
    // AC-06: the message body is candidate.text/payload.text, not the derived textPreview, and must be searchable.
    assert.equal(engine.signalsView({ q: '收款单', status: 'processed' }).total, 1)
    assert.equal(engine.signalsView({ q: '执行生产 DDL' }).items[0].skipReason, 'highRisk')
    assert.equal(engine.signalsView({ q: '不存在的正文' }).total, 0)
    // A row carries the preview + the filter reason + the ticket it became.
    const ignoredRow = engine.signalsView({ status: 'ignored' }).items[0]
    assert.equal(ignoredRow.skipReason, 'highRisk')
    // Which topic blocked it, so the row can say "生产" instead of listing every rule topic.
    assert.equal(ignoredRow.skipTopic, '生产')
    assert.ok(ignoredRow.textPreview.includes('生产 DDL'))
    const acceptedRow = engine.signalsView({ status: 'processed' }).items[0]
    assert.ok(acceptedRow.ticketId)
    assert.ok(acceptedRow.decisionId)
    // §13.4: the row names the goal the fact ended up in — an accepted signal inherits its Ticket's goal.
    engine.state.tickets[acceptedRow.ticketId].goalId = 'G-000001'
    assert.equal(engine.signalsView({ status: 'processed' }).items[0].goalId, 'G-000001')
    // signalView: full join, with nulls for the parts a skipped signal never produced.
    const acceptedSignal = engine.signals.get(acceptedRow.id)
    const one = engine.signalView(acceptedRow.id)
    assert.equal(one.signal.id, acceptedRow.id)
    assert.equal(one.decision.id, acceptedRow.decisionId)
    assert.equal(one.trigger.id, acceptedSignal.triggerId)
    assert.equal(one.ticket.id, acceptedRow.ticketId)
    const skippedRow = engine.signalsView({ status: 'skipped' }).items[0]
    assert.deepEqual(engine.signalView(skippedRow.id), { signal: engine.signals.get(skippedRow.id), decision: null, trigger: null, ticket: null })
    assert.equal(engine.signalView('sig_missing'), undefined)
    // ticketView gained the acceptance record (none yet) and the activity log (creation at least).
    const detail = engine.ticketView(acceptedRow.ticketId)
    assert.equal(detail.acceptance, null)
    assert.ok(detail.activities.some(activity => activity.kind === 'created'))
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('replay re-judges a skipped signal, creates the Ticket once and is idempotent per pipeline version', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...signalConfig(), enabled: false }, tokens: { octo: 'tok' }, error: undefined }),
    } })
    await engine.load()
    const signal = await engine.recordSignal({ channelId: 'chat-1', fromUid: 'user-1', contentType: 1,
      text: '修复：重放后应建单', messageId: 'msg-r1', channelType: 2, skip: 'senderNotAllowed' }, 'sync', {})
    const replay = await engine.replaySignal(signal.id)
    assert.equal(replay.missing, undefined)
    assert.equal(replay.invalid, undefined)
    assert.equal(replay.decision.actorKind, 'replay')
    assert.equal(replay.decision.signalId, signal.id)
    assert.equal(replay.decision.pipelineVersion, pipelineVersion())
    assert.equal(replay.decision.kind, 'accept')
    assert.ok(replay.ticket)
    assert.equal(replay.ticket.title, '修复：重放后应建单')
    assert.equal(replay.ticket.origin.channelId, 'chat-1')
    const trigger = engine.state.triggers[replay.decision.triggerIds[0]]
    assert.equal(trigger.evidenceEntryPoint, 'manual')
    assert.equal(engine.signals.get(signal.id).status, 'processed')
    assert.equal(engine.signals.get(signal.id).decisionId, replay.decision.id)
    // The Ticket gets a replay activity on top of its creation row.
    const activities = engine.ticketView(replay.ticket.id).activities
    assert.ok(activities.some(activity => activity.kind === 'created'))
    assert.ok(activities.some(activity => activity.kind === 'trigger' && activity.actorKind === 'user'))
    // Idempotent: the same signal/version returns the same decision and never builds a second Ticket.
    const again = await engine.replaySignal(signal.id)
    assert.equal(again.decision.id, replay.decision.id)
    assert.equal(Object.keys(engine.state.tickets).length, 1)
    assert.equal(Object.keys(engine.state.decisions).length, 1)
    // Only skipped/ignored/failed are replayable; unknown ids are missing.
    const pending = await engine.recordSignal({ channelId: 'chat-1', fromUid: 'user-1', contentType: 1,
      text: '还在评估', messageId: 'msg-p', channelType: 2 }, 'sync', {})
    assert.match((await engine.replaySignal(pending.id)).invalid, /只有被过滤/)
    assert.deepEqual(await engine.replaySignal('sig_missing'), { missing: true })
    // A failed signal is replayable too (marking it failed must not make it a dead end).
    const failed = await engine.recordSignal({ channelId: 'chat-1', fromUid: 'user-1', contentType: 1,
      text: '修复：失败后重放', messageId: 'msg-f', channelType: 2, skip: 'not-text' }, 'sync', {})
    await engine.failSignal(failed, new Error('evaluate crashed'))
    assert.equal(engine.signals.get(failed.id).status, 'failed')
    assert.equal(engine.signals.get(failed.id).error, 'evaluate crashed')
    const recovered = await engine.replaySignal(failed.id)
    assert.equal(recovered.decision.kind, 'accept')
    assert.equal(engine.signals.get(failed.id).status, 'processed')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('接单 files a Ticket from a signal the rules keep rejecting, once', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...signalConfig(), enabled: false }, tokens: { octo: 'tok' }, error: undefined }),
    } })
    await engine.load()
    // A high-risk message: replay re-runs R3 and refuses it, which is exactly why 接单 must not run the rules.
    const signal = await engine.recordSignal({ channelId: 'chat-1', fromUid: 'user-1', contentType: 1,
      text: '执行生产 DDL 并合并到 dev', messageId: 'msg-accept', channelType: 2, skip: 'high-risk' }, 'sync', {})
    assert.equal((await engine.replaySignal(signal.id)).decision.kind, 'ignore')
    const accepted = await engine.acceptSignal(signal.id)
    assert.equal(accepted.invalid, undefined)
    assert.equal(accepted.decision.actorKind, 'human')
    assert.equal(accepted.decision.kind, 'accept')
    assert.equal(accepted.decision.signalId, signal.id)
    assert.deepEqual(accepted.decision.reason, [{ code: 'operatorAccept' }])
    assert.ok(accepted.ticket.id)
    assert.equal(accepted.ticket.status, 'queued')
    const row = engine.signals.get(signal.id)
    assert.equal(row.status, 'processed')
    assert.equal(row.skipReason, undefined)
    assert.ok(engine.ticketView(accepted.ticket.id).activities
      .some(activity => activity.kind === 'trigger' && activity.actorKind === 'user'))
    // Idempotent: a second 接单 returns the same Ticket instead of filing another.
    const again = await engine.acceptSignal(signal.id)
    assert.equal(again.decision.id, accepted.decision.id)
    assert.equal(again.ticket.id, accepted.ticket.id)
    assert.equal(Object.keys(engine.state.tickets).length, 1)
    assert.equal(accepted.started, false)
    assert.deepEqual(await engine.acceptSignal('sig_missing'), { missing: true })
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('接单 starts the Ticket right away when the executor is enabled', async () => {
  const stateDir = await dir()
  try {
    const runs = []
    const config = { ...signalConfig(), executor: { ...baseConfig.executor, enabled: true, autoRun: false } }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
      executeTicket: async (args) => { runs.push(args); return { status: 'mr-open' } },
    } })
    await engine.load()
    const signal = await engine.recordSignal({ channelId: 'chat-1', fromUid: 'user-1', contentType: 1,
      text: '执行生产 DDL 并合并到 dev', messageId: 'msg-accept-run', channelType: 2, skip: 'high-risk' }, 'sync', {})
    const accepted = await engine.acceptSignal(signal.id)
    // executor.enabled is the gate (autoRun only governs automatic dispatch), exactly like the 接单 short code.
    assert.equal(accepted.started, true)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(runs.map(run => run.ticketId), [accepted.ticket.id])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('replaying a signal whose repository is disabled writes nothing and never claims a Decision (review P2)', async () => {
  const stateDir = await dir()
  try {
    const disabled = { ...baseConfig, enabled: false, defaultRepo: 'ebs',
      repos: [{ id: 'ebs', name: 'EBS', enabled: false, repo: '/tmp/repo', baseBranch: 'dev',
        gitlab: { targetBranch: 'dev' }, featurePrefix: 'feature/',
        worktreeRoot: '/tmp/wt', verifyMode: 'manual' }],
      octo: { ...baseConfig.octo, watchChatIds: ['chat-1'], allowAnyHuman: true, chatTitles: { 'chat-1': 'SuperAgent' } } }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: disabled, tokens: { octo: 'tok' }, error: undefined }),
    } })
    await engine.load()
    const signal = await engine.recordSignal({ channelId: 'chat-1', fromUid: 'user-1', contentType: 1,
      text: '修复：停用仓库里的重放', messageId: 'msg-disabled', channelType: 2, skip: 'senderNotAllowed' }, 'sync', {})
    const replay = await engine.replaySignal(signal.id)
    // No Decision is persisted, so marking the signal processed with a decisionId would link to a 404.
    assert.match(replay.invalid, /仓库已停用/)
    assert.equal(engine.signals.get(signal.id).status, 'skipped')
    assert.equal(engine.signals.get(signal.id).decisionId, undefined)
    assert.equal(Object.values(engine.state.decisions).filter(item => item.actorKind === 'replay').length, 0)
    assert.equal(Object.keys(engine.state.tickets).length, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// P1-2 operation ledger (contract §3.2): migration on first load, views read the full run.
// ---------------------------------------------------------------------------

test('load migrates legacy runs into the operation ledger and the views read the full record', async () => {
  const stateDir = await dir()
  try {
    const state = new LiveState(stateDir)
    await state.load()
    await state.atomic((doc) => {
      doc.tickets = { tkt_ops: { id: 'tkt_ops', title: '台账工单', status: 'mr-open', createdAt: hoursAgo(1), origin: {} } }
      doc.ticketOrder = ['tkt_ops']
      doc.runs = [
        { id: 'run_old', ticketId: 'tkt_ops', status: 'mr-open', startedAt: hoursAgo(1), steps: [{ name: 'worker', state: 'ok' }],
          trace: [{ type: 'tool_call', name: 'bash' }] },
        { id: 'run_new', ticketId: 'tkt_ops', status: 'ci-pending', startedAt: hoursAgo(0.5) },
      ]
    })
    const deps = { loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: false }, tokens: { octo: 'tok' }, error: undefined }) }
    const engine = new Engine({ stateDir, log: () => {}, deps })
    await engine.load()
    assert.equal(engine.operations.all().length, 2)
    assert.equal(engine.operationView('run_old').operation.trace[0].name, 'bash')
    assert.equal(engine.operationView('nope'), undefined)
    assert.deepEqual(engine.operationsView({ ticketId: 'tkt_ops' }).items.map(run => run.id), ['run_new', 'run_old'])
    assert.equal(engine.operationsView({ limit: 1 }).items.length, 1)
    // ticketView prefers the full ledger over the thin doc.runs index.
    assert.deepEqual(engine.ticketView('tkt_ops').runs.map(run => run.id), ['run_new', 'run_old'])
    // The migration is one-shot: the ledger file now exists, a reload does not write it again.
    const reloaded = new Engine({ stateDir, log: () => {}, deps })
    await reloaded.load()
    assert.equal(reloaded.operations.all().length, 2)
    assert.equal(reloaded.operationView('run_old').operation.steps[0].name, 'worker')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('ticketView falls back to doc.runs when the ledger has no entry, and exposes acceptance + activities', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  try {
    const fallback = engine.ticketView('tkt_wait')
    assert.deepEqual(fallback.runs.map(run => run.id), ['run_reply', 'run_verify'])
    assert.equal(fallback.acceptance, null)
    assert.ok(Array.isArray(fallback.activities))
    // Once the ledger has an operation for the Ticket, that full record wins.
    await engine.operations.save({ id: 'run_op', ticketId: 'tkt_wait', status: 'deployed', trigger: 'manual',
      startedAt: hoursAgo(0.1), trace: [{ type: 'tool_call', name: 'bash' }] })
    const detail = engine.ticketView('tkt_wait')
    assert.deepEqual(detail.runs.map(run => run.id), ['run_op'])
    assert.equal(detail.runs[0].trace[0].name, 'bash')
    // Acceptance is served from its own store when the executor/engine wrote a round.
    const record = emptyAcceptanceRecord('tkt_wait', { requirement: '验收：列顺序' })
    await engine.acceptance.save(record)
    assert.equal(engine.ticketView('tkt_wait').acceptance.status, 'unverified')
    assert.equal(engine.ticketView('tkt_wait').acceptance.requirement, '验收：列顺序')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// P1-3 acceptance rounds + P1-7 activities (contract §4.2/§5) from the engine's human actions.
// ---------------------------------------------------------------------------

function deployedEngine(stateDir) {
  const config = { ...baseConfig, repos: [{ id: 'web-app', name: 'web-app', repo: '/tmp/repo', baseBranch: 'dev',
    featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', verifyMode: 'web-uat', acceptance: 'deployed',
    gitlab: { ...baseConfig.gitlab } }], defaultRepo: 'web-app' }
  return new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
    removeWorktree: async () => ({ worktreeRemoved: true, branchRemoved: true, branchKept: false }),
  } })
}

const acceptanceRound = (over = {}) => ({ id: 'rnd_1', roundIndex: 1, trigger: 'auto', status: 'delivered',
  startedAt: hoursAgo(1), completedAt: hoursAgo(0.5), plan: [], checks: [], ...over })

test('acceptTicket writes the human decision onto the latest acceptance round and into the activity log', async () => {
  const stateDir = await dir()
  try {
    const engine = deployedEngine(stateDir)
    await engine.load()
    const ticket = { id: 'tkt_acc', title: '验收工单', status: 'deployed', repoId: 'web-app', links: {} }
    await engine.state.atomic((doc) => { doc.tickets[ticket.id] = ticket; doc.ticketOrder = [ticket.id] })
    const record = emptyAcceptanceRecord(ticket.id)
    record.status = 'delivered'
    record.rounds = [acceptanceRound()]
    await engine.acceptance.save(record)
    const result = await engine.acceptTicket({ ticketId: ticket.id, ok: true, note: 'UAT 通过', intents: ['unmet', 'bogus'] })
    assert.equal(result.ticket.links.acceptance.ok, true)
    const stored = engine.acceptance.get(ticket.id)
    assert.equal(stored.status, 'accepted')
    assert.ok(Number.isFinite(Date.parse(stored.acceptedAt)))
    assert.deepEqual(stored.rounds[0].userDecision, { decision: 'accepted', at: stored.acceptedAt, note: 'UAT 通过',
      intents: ['unmet'] })
    assert.ok(engine.ticketView(ticket.id).activities.some(activity =>
      activity.kind === 'acceptance' && activity.actorKind === 'user' && activity.to === 'accepted'))
    // Rejection lands on the same record shape (and keeps the delivered round status for the counterfactual history).
    const second = { id: 'tkt_rej', title: '打回工单', status: 'deployed', repoId: 'web-app', links: {} }
    await engine.state.atomic((doc) => { doc.tickets[second.id] = second; doc.ticketOrder.push(second.id) })
    await engine.acceptance.save({ ...emptyAcceptanceRecord(second.id), status: 'delivered', rounds: [acceptanceRound()] })
    await engine.acceptTicket({ ticketId: second.id, ok: false, note: '缺证据', intents: ['no-evidence'] })
    const rejected = engine.acceptance.get(second.id)
    assert.equal(rejected.status, 'rejected')
    assert.ok(Number.isFinite(Date.parse(rejected.rejectedAt)))
    assert.equal(rejected.rounds[0].userDecision.decision, 'rejected')
    assert.deepEqual(rejected.rounds[0].userDecision.intents, ['no-evidence'])
    assert.equal(rejected.rounds[0].status, 'delivered')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('dismissTicket closes the acceptance record and appends a dismiss activity', async () => {
  const stateDir = await dir()
  try {
    const engine = deployedEngine(stateDir)
    await engine.load()
    const ticket = { id: 'tkt_close', title: '关闭工单', status: 'failed', repoId: 'web-app', links: {} }
    await engine.state.atomic((doc) => { doc.tickets[ticket.id] = ticket; doc.ticketOrder = [ticket.id] })
    await engine.acceptance.save({ ...emptyAcceptanceRecord(ticket.id), status: 'failed', rounds: [acceptanceRound({ status: 'failed' })] })
    const result = await engine.dismissTicket({ ticketId: ticket.id, note: '不修了' })
    assert.equal(result.ticket.status, 'dismissed')
    const record = engine.acceptance.get(ticket.id)
    assert.equal(record.status, 'closed')
    assert.ok(Number.isFinite(Date.parse(record.closedAt)))
    const activities = engine.ticketView(ticket.id).activities
    assert.ok(activities.some(activity => activity.kind === 'dismiss' && activity.to === 'dismissed'))
    assert.equal(activities[0].kind, 'dismiss')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a successful verification moves the latest verifying round to delivered, exactly once (P1 §4.2)', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: false }, tokens: { octo: 'tok' }, error: undefined }),
      verifyTicket: async () => ({ status: 'deployed', verification: { merged: false } }),
    } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_dep: { id: 'tkt_dep', status: 'mr-open', links: { commit: 'abc' } } }
      doc.ticketOrder = ['tkt_dep']
    })
    await engine.acceptance.save({ ...emptyAcceptanceRecord('tkt_dep'), status: 'verifying',
      rounds: [acceptanceRound({ status: 'verifying', completedAt: undefined })] })
    await engine.verifyOpenTickets()
    const stored = engine.acceptance.get('tkt_dep')
    assert.equal(stored.rounds[0].status, 'delivered')
    assert.ok(Number.isFinite(Date.parse(stored.rounds[0].completedAt)))
    const completedAt = stored.rounds[0].completedAt
    await engine.markAcceptanceDelivered('tkt_dep')
    assert.equal(engine.acceptance.get('tkt_dep').rounds[0].completedAt, completedAt)
    // A record that never had a verifying round is untouched; a missing record returns undefined.
    await engine.acceptance.save({ ...emptyAcceptanceRecord('tkt_plain'), status: 'failed', rounds: [acceptanceRound({ status: 'failed' })] })
    assert.equal(engine.acceptance.get('tkt_plain').rounds[0].status, 'failed')
    await engine.markAcceptanceDelivered('tkt_plain')
    assert.equal(engine.acceptance.get('tkt_plain').rounds[0].status, 'failed')
    assert.equal(await engine.markAcceptanceDelivered('tkt_none'), undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('auto-run dispatches with trigger auto so the ledger can tell automatic work apart', async () => {
  const stateDir = await dir()
  try {
    const triggers = []
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: false, paused: false,
        executor: { enabled: true, autoRun: true, allowPush: true, gates: [] } }, tokens: { octo: 'tok' }, error: undefined }),
      executeTicket: async (args) => { triggers.push(args.trigger); return { status: 'mr-open' } },
    } })
    await engine.load()
    await engine.autoExecute(['tkt_auto'])
    assert.deepEqual(triggers, ['auto'])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('reconcile mirrors an interrupted run into the operation ledger and keeps doc.runs as the thin index', async () => {
  const stateDir = await dir()
  try {
    const deps = { loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: false }, tokens: { octo: 'tok' }, error: undefined }) }
    const engine = new Engine({ stateDir, log: () => {}, deps })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.runs = [{ id: 'run_live', ticketId: 'tkt_live', status: 'running', steps: [] }]
      doc.tickets = { tkt_live: { id: 'tkt_live', status: 'working', assignments: [] } }
    })
    await engine.operations.save({ id: 'run_live', ticketId: 'tkt_live', status: 'running', startedAt: hoursAgo(0.2),
      trigger: 'manual', steps: [{ name: 'worker', state: 'running' }] })
    const result = await engine.reconcile()
    assert.equal(result.runs, 1)
    assert.equal(result.tickets, 1)
    const operation = engine.operations.get('run_live')
    assert.equal(operation.status, 'interrupted')
    assert.equal(operation.stopReason, 'interrupted')
    assert.equal(operation.interruption.reason, 'plugin reload')
    assert.equal(operation.steps.at(-1).name, 'reconcile')
    const index = engine.state.runs.find(run => run.id === 'run_live')
    assert.deepEqual(index, summarizeRun(operation))
    assert.equal(index.steps, undefined)
    assert.equal(engine.state.tickets.tkt_live.status, 'ready')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// P2-1 Ticket automation (contract §1.2): config on the Ticket, a 15s scheduler, fixed skip precedence.
// ---------------------------------------------------------------------------

/** A due heartbeat automation: nextAt in the past, so one tick must fire it. */
const dueAutomation = (over = {}) => ({ mode: 'heartbeat', enabled: true, intervalMinutes: 60, executions: 0,
  nextAt: hoursAgo(0.1), ...over })

function scheduleEngine(stateDir, { config = {}, calls = [], observed = [] } = {}) {
  const effective = {
    ...panelConfig, ...config,
    executor: { ...panelConfig.executor, autoRun: false, ...(config.executor ?? {}) },
  }
  const engine = new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config: effective, tokens: panelTokens, error: undefined }),
    executeTicket: async (args) => {
      calls.push(args)
      const automation = engine.state.tickets[args.ticketId]?.automation
      observed.push({ executions: automation?.executions, nextAt: automation?.nextAt })
      return { status: 'mr-open' }
    },
  } })
  return engine
}

async function seedScheduledTicket(engine, over = {}) {
  await engine.state.atomic((doc) => {
    doc.tickets = {
      tkt_sched: { id: 'tkt_sched', title: '调度工单', status: 'ready', createdAt: hoursAgo(2), updatedAt: hoursAgo(2),
        links: {}, automation: dueAutomation(), ...over },
    }
    doc.ticketOrder = ['tkt_sched']
  })
  return engine.state.tickets.tkt_sched
}

test('setTicketAutomation normalizes, persists and logs an activity (P2 §1.2)', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  try {
    const saved = await engine.setTicketAutomation('tkt_run', {
      mode: 'heartbeat', enabled: true, intervalMinutes: 30, maxExecutions: 3,
    })
    assert.equal(saved.missing, undefined)
    assert.equal(saved.invalid, undefined)
    assert.equal(saved.automation.mode, 'heartbeat')
    assert.equal(saved.automation.enabled, true)
    assert.equal(saved.automation.intervalMinutes, 30)
    assert.equal(saved.automation.maxExecutions, 3)
    assert.equal(saved.automation.executions, 0)
    assert.ok(Number.isFinite(Date.parse(saved.automation.nextAt)))
    assert.equal(saved.ticket.automation.mode, 'heartbeat')
    assert.ok(Number.isFinite(Date.parse(saved.ticket.updatedAt)))
    const activity = saved.ticket.activities.at(-1)
    assert.equal(activity.kind, 'status')
    assert.equal(activity.actorKind, 'user')
    assert.match(activity.detail, /自动化：每 30 分钟/)
    // An invalid daily time is rejected without touching the stored config.
    const before = engine.state.tickets.tkt_run.automation
    const invalid = await engine.setTicketAutomation('tkt_run', { mode: 'schedule', enabled: true, at: '25:99' })
    assert.match(invalid.invalid, /HH:mm/)
    assert.deepEqual(engine.state.tickets.tkt_run.automation, before)
    // Daily mode gets a real next occurrence; off clears it and disables.
    const daily = await engine.setTicketAutomation('tkt_run', { mode: 'schedule', enabled: true, at: '08:30' })
    assert.equal(daily.automation.at, '08:30')
    assert.ok(Number.isFinite(Date.parse(daily.automation.nextAt)))
    assert.match(daily.ticket.activities.at(-1).detail, /自动化：每天 08:30/)
    const off = await engine.setTicketAutomation('tkt_run', { mode: 'off' })
    assert.equal(off.automation.mode, 'off')
    assert.equal(off.automation.enabled, false)
    assert.equal(off.automation.nextAt, undefined)
    assert.match(off.ticket.activities.at(-1).detail, /自动化：关闭/)
    assert.deepEqual(await engine.setTicketAutomation('tkt_missing', { mode: 'off' }), { missing: true })
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('tickSchedules dispatches a due Ticket with the mode as trigger and persists the attempt first (P2 §1.2)', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const observed = []
    const engine = scheduleEngine(stateDir, { calls, observed })
    await engine.load()
    await seedScheduledTicket(engine)
    const result = await engine.tickSchedules()
    assert.deepEqual(result.dispatched, ['tkt_sched'])
    assert.deepEqual(result.skipped, [])
    await engine.scheduleDispatchQueue
    assert.equal(calls.length, 1)
    assert.equal(calls[0].ticketId, 'tkt_sched')
    assert.equal(calls[0].trigger, 'heartbeat')
    assert.equal(calls[0].dryRun, false)
    // The attempt was persisted before the executor saw it (executions already 1, nextAt already moved).
    assert.deepEqual(observed, [{ executions: 1, nextAt: engine.state.tickets.tkt_sched.automation.nextAt }])
    const automation = engine.state.tickets.tkt_sched.automation
    assert.equal(automation.executions, 1)
    assert.equal(automation.lastTrigger, 'heartbeat')
    assert.ok(Number.isFinite(Date.parse(automation.lastRunAt)))
    assert.ok(Date.parse(automation.nextAt) > Date.now())
    assert.equal(automation.lastSkipReason, undefined)
    const runActivity = engine.state.tickets.tkt_sched.activities.at(-1)
    assert.equal(runActivity.kind, 'run')
    assert.match(runActivity.detail, /定时触发（heartbeat）/)
    // Not due until nextAt: a second tick (or a rapid double tick) never re-dispatches it.
    assert.deepEqual((await engine.tickSchedules()).dispatched, [])
    await engine.scheduleDispatchQueue
    assert.equal(calls.length, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('tickSchedules is re-entrancy safe and never overlaps one Ticket with itself (P2 §1.2)', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const engine = scheduleEngine(stateDir, { calls })
    await engine.load()
    await seedScheduledTicket(engine)
    const [first, second] = await Promise.all([engine.tickSchedules(), engine.tickSchedules()])
    // One pass wins (persists + dispatches), the other reports busy instead of dispatching twice.
    const busy = [first, second].filter(result => result.busy === true)
    const active = [first, second].filter(result => result.busy !== true)
    assert.equal(busy.length, 1)
    assert.deepEqual(active[0].dispatched, ['tkt_sched'])
    await engine.scheduleDispatchQueue
    assert.equal(calls.length, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('tickSchedules applies the fixed skip precedence and records lastSkipReason (P2 §1.2)', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const engine = scheduleEngine(stateDir, { config: { paused: true }, calls })
    await engine.load()
    const original = await seedScheduledTicket(engine)
    const paused = await engine.tickSchedules()
    assert.deepEqual(paused.dispatched, [])
    assert.deepEqual(paused.skipped, [{ ticketId: 'tkt_sched', reason: 'paused' }])
    assert.equal(engine.state.tickets.tkt_sched.automation.lastSkipReason, 'paused')
    // Skip does not move nextAt, so resuming can still fire it.
    assert.equal(engine.state.tickets.tkt_sched.automation.nextAt, original.automation.nextAt)
    assert.equal(engine.state.tickets.tkt_sched.automation.executions, 0)
    await engine.scheduleDispatchQueue
    assert.equal(calls.length, 0)
    // Same reason again: nothing changed, so the skip is reported without an extra document write.
    const skipWritesBefore = await readFile(engine.state.file, 'utf8')
    await engine.tickSchedules()
    await engine.scheduleDispatchQueue
    assert.equal(await readFile(engine.state.file, 'utf8'), skipWritesBefore)

    // executor-disabled wins next.
    const disabled = scheduleEngine(stateDir, { config: { executor: { enabled: false } }, calls })
    await disabled.load()
    assert.deepEqual((await disabled.tickSchedules()).skipped, [{ ticketId: 'tkt_sched', reason: 'executor-disabled' }])

    // working / parked statuses.
    for (const [status, reason] of [['working', 'working'], ['gate-blocked', 'parked'], ['awaiting-answer', 'parked'],
      ['dismissed', 'dismissed'], ['closed', 'closed']]) {
      const statusDir = await dir()
      try {
        const statusEngine = scheduleEngine(statusDir, { calls })
        await statusEngine.load()
        await seedScheduledTicket(statusEngine, { status })
        assert.deepEqual((await statusEngine.tickSchedules()).skipped,
          [{ ticketId: 'tkt_sched', reason }], status)
      } finally { await rm(statusDir, { recursive: true, force: true }) }
    }

    // Execution cap: no further automatic runs once executions reached maxExecutions.
    const cappedDir = await dir()
    try {
      const capped = scheduleEngine(cappedDir, { calls })
      await capped.load()
      await seedScheduledTicket(capped, { automation: dueAutomation({ maxExecutions: 2, executions: 2 }) })
      assert.deepEqual((await capped.tickSchedules()).skipped, [{ ticketId: 'tkt_sched', reason: 'max-executions' }])
      assert.equal(capped.state.tickets.tkt_sched.automation.lastSkipReason, 'max-executions')
      await capped.scheduleDispatchQueue
      assert.equal(calls.length, 0)
    } finally { await rm(cappedDir, { recursive: true, force: true }) }
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('pausedDispatch blocks scheduled dispatch and a queued attempt is restored, not consumed', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const engine = scheduleEngine(stateDir, { config: { pausedDispatch: true }, calls })
    await engine.load()
    const original = await seedScheduledTicket(engine)
    const result = await engine.tickSchedules()
    assert.deepEqual(result.dispatched, [])
    assert.deepEqual(result.skipped, [{ ticketId: 'tkt_sched', reason: 'dispatch-paused' }])
    assert.equal(engine.state.tickets.tkt_sched.automation.lastSkipReason, 'dispatch-paused')
    await engine.scheduleDispatchQueue
    assert.equal(calls.length, 0)

    // A Ticket queued by an earlier tick (attempt already persisted) must not start after the pause, and the consumed
    // attempt is rolled back so resuming still runs it exactly once (review P1 AC-02).
    // Capture the baseline before mutating: `original` is the live Ticket object, not a snapshot.
    const baseline = { ...original.automation }
    await engine.state.atomic((doc) => {
      const ticket = doc.tickets.tkt_sched
      ticket.automation = { ...ticket.automation, executions: 1, lastRunAt: new Date().toISOString(),
        lastTrigger: 'heartbeat', nextAt: new Date(Date.now() + 3_600_000).toISOString(), lastSkipReason: undefined }
      ticket.activities = [{ id: 'act_fixture_attempt', kind: 'run', actorKind: 'system', detail: '定时触发（heartbeat）', refs: { trigger: 'heartbeat' } }]
    })
    const skipped = await engine.executeScheduledTicket('tkt_sched', 'heartbeat', {
      expectedAutomation: JSON.stringify(engine.state.tickets.tkt_sched.automation), activityId: 'act_fixture_attempt',
      executions: Number(baseline.executions) || 0,
      nextAt: baseline.nextAt,
      lastRunAt: baseline.lastRunAt,
      lastTrigger: baseline.lastTrigger,
    })
    assert.deepEqual(skipped, { skipped: 'dispatch-paused' })
    assert.equal(calls.length, 0)
    const automation = engine.state.tickets.tkt_sched.automation
    assert.equal(automation.executions, 0)
    assert.equal(automation.nextAt, baseline.nextAt)
    assert.equal(automation.lastSkipReason, 'dispatch-paused')
    assert.deepEqual(engine.state.tickets.tkt_sched.activities, [])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('the schedule timer lives across start/refresh and is cleared by stop (P2 §1.2)', async (t) => {
  const stateDir = await dir()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: true }, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
    } })
    await engine.start()
    assert.ok(engine.scheduleTimer)
    const scheduled = engine.scheduleTimer
    await engine.refresh()
    assert.ok(engine.scheduleTimer)
    assert.notEqual(engine.scheduleTimer, scheduled)
    await engine.stop()
    assert.equal(engine.scheduleTimer, undefined)
    assert.equal(engine.started, false)
  } finally {
    t.mock.timers.reset()
    await rm(stateDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// P2-7 automatic verification: draft MRs are left alone and the wake-ups per head are capped.
// ---------------------------------------------------------------------------

function autoVerifyEngine(stateDir, calls) {
  return new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: false, paused: false }, tokens: { octo: 'tok' }, error: undefined }),
    verifyTicket: async ({ ticketId, engine }) => {
      const autoVerify = engine.state.tickets[ticketId]?.links?.autoVerify
      calls.push({ kind: 'verify', ticketId, count: autoVerify?.count })
      return { status: 'mr-open' }
    },
    refreshTicketCi: async ({ ticketId }) => {
      calls.push({ kind: 'ci', ticketId })
      return { status: 'ci-pending' }
    },
  } })
}

test('verifyOpenTickets skips draft/WIP MRs and records why (P2 §2.3)', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const engine = autoVerifyEngine(stateDir, calls)
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = {
        tkt_draft: { id: 'tkt_draft', status: 'mr-open', links: { commit: 'aaa',
          mergeRequest: { iid: 7, headSha: 'sha-1', workInProgress: true } } },
        tkt_wip: { id: 'tkt_wip', status: 'mr-open', links: { commit: 'bbb',
          mergeRequest: { iid: 8, headSha: 'sha-2', draft: true } } },
        tkt_ok: { id: 'tkt_ok', status: 'mr-open', links: { commit: 'ccc',
          mergeRequest: { iid: 9, headSha: 'sha-3' } } },
      }
    })
    const results = await engine.verifyOpenTickets()
    // Only the ready MR is refreshed/verified; both drafts are skipped.
    assert.deepEqual(calls, [{ kind: 'ci', ticketId: 'tkt_ok' }, { kind: 'verify', ticketId: 'tkt_ok', count: 1 }])
    for (const [ticketId, headSha] of [['tkt_draft', 'sha-1'], ['tkt_wip', 'sha-2']]) {
      const autoVerify = engine.state.tickets[ticketId].links.autoVerify
      assert.equal(autoVerify.skipped, 'draft')
      assert.equal(autoVerify.headSha, headSha)
      assert.equal(autoVerify.count, 0)
      assert.ok(Number.isFinite(Date.parse(autoVerify.lastAt)))
      assert.ok(results.some(result => result.ticketId === ticketId && result.skipped === 'draft'))
    }
    // The ready Ticket's attempt is recorded before the executor observes it.
    assert.equal(engine.state.tickets.tkt_ok.links.autoVerify.count, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('automatic verification wakes at most 3 times per head and resets on a new head (P2 §2.3)', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const engine = autoVerifyEngine(stateDir, calls)
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_auto: { id: 'tkt_auto', status: 'mr-open', links: { commit: 'aaa',
        mergeRequest: { iid: 7, headSha: 'sha-1' } } } }
    })
    // Three attempts happen, each persisted with the rising counter before verification.
    for (const expected of [1, 2, 3]) {
      await engine.verifyOpenTickets()
      assert.equal(engine.state.tickets.tkt_auto.links.autoVerify.count, expected)
      assert.equal(calls.filter(call => call.kind === 'verify').at(-1).count, expected)
    }
    const attempts = calls.length
    const parked = await engine.verifyOpenTickets()
    assert.equal(calls.length, attempts) // no refreshCi and no verify after the cap
    assert.ok(parked.some(result => result.ticketId === 'tkt_auto' && result.skipped === 'auto-verify-limit'))
    const parkedVerify = engine.state.tickets.tkt_auto.links.autoVerify
    assert.equal(parkedVerify.count, 3)
    assert.equal(parkedVerify.lastSkipReason, 'auto-verify-limit')
    // A force-push (new head) is fresh evidence: the budget resets to one attempt.
    await engine.state.atomic((doc) => {
      doc.tickets.tkt_auto.links.mergeRequest = { iid: 7, headSha: 'sha-2' }
    })
    await engine.verifyOpenTickets()
    const reset = engine.state.tickets.tkt_auto.links.autoVerify
    assert.equal(reset.headSha, 'sha-2')
    assert.equal(reset.count, 1)
    assert.equal(reset.lastSkipReason, undefined)
    assert.equal(calls.at(-1).count, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a transport failure does not consume the automatic verification budget (review P3)', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const engine = autoVerifyEngine(stateDir, calls)
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_net: { id: 'tkt_net', status: 'mr-open', links: { commit: 'aaa',
        mergeRequest: { iid: 7, headSha: 'sha-1' } } } }
    })
    engine.deps.verifyTicket = async ({ ticketId }) => {
      calls.push({ kind: 'verify', ticketId })
      throw new Error('fetch failed: connect ETIMEDOUT')
    }
    // Three timeouts used to park the head at 'auto-verify-limit' permanently; the attempt is refunded instead.
    for (let attempt = 0; attempt < 4; attempt += 1) await engine.verifyOpenTickets()
    assert.equal(engine.state.tickets.tkt_net.links.autoVerify.count, 0)
    assert.equal(engine.state.tickets.tkt_net.links.autoVerify.lastSkipReason, undefined)
    // Each wake-up still asked GitLab (one refreshTicketCi + one verify per wake-up); only the budget was refunded.
    assert.equal(calls.filter(call => call.kind === 'verify').length, 4)
    // A verdict-style failure (not a network one) is real evidence and still consumes the budget.
    engine.deps.verifyTicket = async () => { throw new Error('ticket tkt_net is already working') }
    await engine.verifyOpenTickets()
    assert.equal(engine.state.tickets.tkt_net.links.autoVerify.count, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// P2-8 signal quality labels (contract §3.1): append-only human labels plus a histogram.
// ---------------------------------------------------------------------------

test('labelSignal validates, appends bounded labels and never touches the classification (P2 §3.1)', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: false }, tokens: { octo: 'tok' }, error: undefined }),
    } })
    await engine.load()
    const signal = await engine.recordSignal({ channelId: 'chat-1', fromUid: 'user-1', contentType: 1,
      text: '标注测试', messageId: 'm-label', channelType: 2 }, 'sync', {})
    const labeled = await engine.labelSignal(signal.id, { label: 'false_wake', note: '  不是给 agent 的活  ' })
    assert.equal(labeled.missing, undefined)
    assert.equal(labeled.signal.id, signal.id)
    const [first] = labeled.signal.labels
    assert.match(first.id, /^lbl_/)
    assert.equal(first.label, 'false_wake')
    assert.equal(first.note, '不是给 agent 的活')
    assert.equal(first.actorKind, 'user')
    assert.ok(Number.isFinite(Date.parse(first.at)))
    // Labels are metadata only: status/classification is untouched.
    assert.equal(labeled.signal.status, signal.status)
    // An unknown label is rejected without appending; an unknown signal is missing.
    const invalid = await engine.labelSignal(signal.id, { label: 'nope' })
    assert.match(invalid.invalid, /correct/)
    assert.equal(engine.signals.get(signal.id).labels.length, 1)
    assert.deepEqual(await engine.labelSignal('sig_missing', { label: 'correct' }), { missing: true })
    // A long note is clipped to 300 chars; the row stays append-only.
    const long = await engine.labelSignal(signal.id, { label: 'correct', note: 'x'.repeat(500) })
    assert.equal(long.signal.labels.at(-1).note.length, 300)
    assert.equal(long.signal.labels.length, 2)
    // The cap keeps the newest 50 rows.
    for (let index = 0; index < 55; index += 1) await engine.labelSignal(signal.id, { label: 'cleared' })
    assert.equal(engine.signals.get(signal.id).labels.length, 50)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('signalsView exposes per-row labels and counts quality labels over recent signals (P2 §3.1)', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: false }, tokens: { octo: 'tok' }, error: undefined }),
    } })
    await engine.load()
    const first = await engine.recordSignal({ channelId: 'chat-1', fromUid: 'user-1', contentType: 1,
      text: '第一条', messageId: 'm-1', channelType: 2 }, 'sync', {})
    const second = await engine.recordSignal({ channelId: 'chat-1', fromUid: 'user-1', contentType: 1,
      text: '第二条', messageId: 'm-2', channelType: 2 }, 'sync', {})
    await engine.labelSignal(first.id, { label: 'false_wake' })
    await engine.labelSignal(second.id, { label: 'correct' })
    await engine.labelSignal(second.id, { label: 'missed_wake' })
    const view = engine.signalsView()
    const row = view.items.find(item => item.id === second.id)
    assert.deepEqual(row.labels.map(label => label.label), ['correct', 'missed_wake'])
    assert.deepEqual(view.counts.labels, { correct: 1, false_wake: 1, missed_wake: 1, cleared: 0 })
    // The histogram counts all recent signals, independent of the status tab; unlabeled rows contribute nothing.
    assert.deepEqual(engine.signalsView({ status: 'pending' }).counts.labels,
      { correct: 1, false_wake: 1, missed_wake: 1, cleared: 0 })
    assert.ok(view.items.every(item => Array.isArray(item.labels)))
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// P2-9 run-quality rollup (p2c §1): one snapshot over the operation/acceptance/signal ledgers.
// ---------------------------------------------------------------------------

function metricsEngine(stateDir) {
  return new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config: { ...baseConfig, enabled: false }, tokens: { octo: 'tok' }, error: undefined }),
  } })
}

const daysAgo = (days, base = Date.now()) => new Date(base - Math.round(days * 24 * HOUR_MS)).toISOString()
const plusMinutes = (iso, minutes) => new Date(Date.parse(iso) + minutes * 60_000).toISOString()

async function seedMetrics(engine) {
  // Freeze one sampling instant for the whole fixture. `startedAt`/`completedAt` used to be two independent
  // Date.now() calls per run, so a tick between them turned a 600000ms span into 600001ms and the duration rollup
  // became flaky (totalMs 5280000 -> 5280001).
  const base = Date.now()
  const runs = [
    { id: 'r_done', ticketId: 'tkt_a', status: 'deployed', trigger: 'auto', stopReason: 'done',
      startedAt: hoursAgo(1, base), completedAt: plusMinutes(hoursAgo(1, base), 10),
      usage: { total_tokens: 100, input_tokens: 60, output_tokens: 40 } },
    { id: 'r_gate', ticketId: 'tkt_a', status: 'failed', trigger: 'manual', stopReason: 'gate_failed',
      error: '闸门失败: standards exit 1\n第二行', startedAt: hoursAgo(2, base), completedAt: plusMinutes(hoursAgo(2, base), 30) },
    { id: 'r_timeout1', ticketId: 'tkt_b', status: 'failed', trigger: 'retry', stopReason: 'timeout',
      error: 'worker timeout after 600000ms', startedAt: hoursAgo(3, base), completedAt: plusMinutes(hoursAgo(3, base), 6) },
    { id: 'r_timeout2', ticketId: 'tkt_b', status: 'failed', trigger: 'retry', stopReason: 'timeout',
      error: '  worker   timeout after 600000ms ', startedAt: hoursAgo(3.5, base), completedAt: plusMinutes(hoursAgo(3.5, base), 6) },
    { id: 'r_stopped', ticketId: 'tkt_a', status: 'failed', trigger: 'manual', stopReason: 'stopped',
      error: 'stopped by human', startedAt: hoursAgo(4, base), completedAt: plusMinutes(hoursAgo(4, base), 6) },
    { id: 'r_interrupted', ticketId: 'tkt_a', status: 'failed', trigger: 'resume', stopReason: 'interrupted',
      startedAt: hoursAgo(5, base) },
    { id: 'r_parked', ticketId: 'tkt_a', status: 'waiting_for_human', trigger: 'manual', stopReason: 'waiting_for_human',
      startedAt: hoursAgo(6, base) },
    { id: 'r_running', ticketId: 'tkt_a', status: 'running', trigger: 'manual', startedAt: hoursAgo(0.1, base) },
    { id: 'r_legacy_fail', ticketId: 'tkt_c', status: 'ci-failed', trigger: 'publish', error: 'legacy boom',
      startedAt: hoursAgo(7, base), completedAt: plusMinutes(hoursAgo(7, base), 6) },
    { id: 'r_legacy_fail2', ticketId: 'tkt_c', status: 'deploy-failed', trigger: 'publish', error: 'legacy boom 2',
      startedAt: hoursAgo(7.5, base), completedAt: plusMinutes(hoursAgo(7.5, base), 6) },
    { id: 'r_legacy_ok', ticketId: 'tkt_c', status: 'merged', trigger: 'publish',
      startedAt: hoursAgo(8, base), completedAt: plusMinutes(hoursAgo(8, base), 6) },
    { id: 'r_repair', ticketId: 'tkt_a', status: 'failed', trigger: 'repair', stopReason: 'worker_failed', error: 'boom 1',
      startedAt: hoursAgo(9, base), completedAt: plusMinutes(hoursAgo(9, base), 6), repair: { attempts: 2, status: 'exhausted' } },
    { id: 'r_repair_ok', ticketId: 'tkt_a', status: 'deployed', trigger: 'repair', stopReason: 'done',
      startedAt: hoursAgo(10, base), completedAt: plusMinutes(hoursAgo(10, base), 6), repair: { attempts: 1, status: 'succeeded' },
      usage: { input_tokens: 5 } },
    { id: 'r_week', ticketId: 'tkt_a', status: 'deployed', stopReason: 'done',
      startedAt: daysAgo(3, base), completedAt: plusMinutes(daysAgo(3, base), 6) },
    { id: 'r_old', ticketId: 'tkt_a', status: 'deployed', stopReason: 'done',
      startedAt: daysAgo(8, base), completedAt: plusMinutes(daysAgo(8, base), 6) },
  ]
  await engine.operations.saveAll(runs)
  await engine.state.atomic((doc) => {
    doc.tickets = {
      tkt_a: { id: 'tkt_a', repoId: 'web-app' },
      tkt_b: { id: 'tkt_b', repoId: 'ebs' },
      tkt_c: { id: 'tkt_c' },
    }
  })
  // AC-033：一条完成的目标，带一次人工纠偏和一次判定，用来核对人工事件/全链时长。
  const baseSeconds = Math.floor(base / 1000)
  await engine.goals.atomic((state) => {
    state.goals.push({ id: 'G-000001', objective: '指标目标', repo: 'web-app', env: 'uat', mode: 'loop',
      state: 'done', phase: 'verdict', createdAt: baseSeconds - 7200, updatedAt: baseSeconds - 3600,
      activity: [
        { at: baseSeconds - 7200, kind: 'open', text: '目标已创建' },
        { at: baseSeconds - 5400, kind: 'correction', text: '补充一条范围' },
        { at: baseSeconds - 3600, kind: 'verdict', text: '目标完成' },
      ] })
    state.next = 2
    return state
  })
  return runs
}

test('metricsView returns the empty shape without throwing on a fresh engine (p2c §1)', async () => {
  const stateDir = await dir()
  try {
    const engine = metricsEngine(stateDir)
    await engine.load()
    const view = engine.metricsView()
    assert.equal(view.window, '24h')
    assert.ok(Number.isFinite(Date.parse(view.windowStart)))
    assert.ok(Number.isFinite(Date.parse(view.generatedAt)))
    assert.deepEqual(view.runs, { total: 0, succeeded: 0, failed: 0, stopped: 0, interrupted: 0, parked: 0,
      running: 0, repaired: 0, repairSucceeded: 0, repairExhausted: 0 })
    assert.deepEqual(view.duration, { avgMs: 0, p50Ms: 0, p95Ms: 0, totalMs: 0 })
    assert.deepEqual(view.triggers, {})
    assert.deepEqual(view.stopReasons, {})
    assert.deepEqual(view.failureReasons, [])
    assert.deepEqual(view.byRepo, [])
    assert.deepEqual(view.acceptance, { rounds: 0, delivered: 0, failed: 0, errored: 0, accepted: 0, rejected: 0,
      avgRoundsToAccept: 0 })
    assert.deepEqual(view.signals, { total: 0, processed: 0, ignored: 0, skipped: 0, failed: 0,
      labels: { correct: 0, false_wake: 0, missed_wake: 0, cleared: 0 } })
    assert.deepEqual(view.human, { events: { total: 0, byKind: {} },
      goals: { opened: 0, closed: 0, avgLeadMs: 0, p50LeadMs: 0 },
      rework: { repairedRuns: 0, corrections: 0, correctedGoals: 0 },
      workflow: { events: { total: 0, byKind: {} }, decisions: { total: 0, byDecision: {} },
        waits: { count: 0, totalMs: 0 }, byGoal: [] } })
    assert.deepEqual(view.usage, { runs: 0, reported: 0, coverage: 0, note: '用量只统计 worker 实际回报的 run；缺失不计为 0' })
    assert.deepEqual(view.cost, { available: false, note: '宿主未提供 token/成本数据' })
    // 'all' has no windowStart; an unknown window is lenient and behaves like the default.
    assert.equal(engine.metricsView({ window: 'all' }).windowStart, undefined)
    assert.equal(engine.metricsView({ window: 'all' }).window, 'all')
    assert.equal(engine.metricsView({ window: 'bogus' }).window, '24h')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('metricsView classifies runs, windows them and rolls up durations/triggers/stop reasons (p2c §1)', async () => {
  const stateDir = await dir()
  try {
    const engine = metricsEngine(stateDir)
    await engine.load()
    const runs = await seedMetrics(engine)
    // The fixture derives both ends of every run from one sampling instant, so each span is an exact minute count;
    // a Date.now() tick can no longer inject the 1ms that drifted totalMs to 5280001.
    for (const run of runs.filter(entry => entry.completedAt)) {
      assert.equal((Date.parse(run.completedAt) - Date.parse(run.startedAt)) % 60_000, 0, `${run.id} span is not exact`)
    }
    const day = engine.metricsView({ window: '24h' })
    assert.equal(day.window, '24h')
    assert.deepEqual(day.runs, { total: 13, succeeded: 3, failed: 6, stopped: 1, interrupted: 1, parked: 1,
      running: 1, repaired: 2, repairSucceeded: 1, repairExhausted: 1 })
    // Duration: parked/interrupted/running have no completedAt and are excluded.
    assert.deepEqual(day.duration, { avgMs: 528000, p50Ms: 360000, p95Ms: 1800000, totalMs: 5280000 })
    assert.deepEqual(day.triggers, { auto: 1, manual: 4, retry: 2, resume: 1, publish: 3, repair: 2 })
    assert.deepEqual(day.stopReasons, { done: 2, gate_failed: 1, timeout: 2, stopped: 1, interrupted: 1,
      waiting_for_human: 1, unknown: 4, worker_failed: 1 })
    // Failure modes group by clipped error text (whitespace collapsed) and keep at most 5 groups.
    assert.equal(day.failureReasons.length, 5)
    const timeoutLastAt = runs.find(run => run.id === 'r_timeout1').completedAt
    assert.deepEqual(day.failureReasons[0], { reason: 'worker timeout after 600000ms', count: 2, lastAt: timeoutLastAt })
    assert.ok(day.failureReasons.every(entry => entry.count >= 1 && entry.reason.length <= 120))
    assert.equal(day.failureReasons.some(entry => entry.reason === 'boom 1'), false)
    // Per-repository rollup uses the ticket's repoId (legacy rows fall back to `default`).
    assert.deepEqual(day.byRepo, [
      { repoId: 'web-app', total: 8, failed: 2, avgMs: 696000 },
      { repoId: 'default', total: 3, failed: 2, avgMs: 360000 },
      { repoId: 'ebs', total: 2, failed: 2, avgMs: 360000 },
    ])
    // Windows: 7d adds the 3-day run, all adds the 8-day run.
    assert.equal(engine.metricsView({ window: '7d' }).runs.total, 14)
    assert.equal(engine.metricsView({ window: '7d' }).runs.succeeded, 4)
    const all = engine.metricsView({ window: 'all' })
    assert.equal(all.runs.total, 15)
    assert.equal(all.windowStart, undefined)
    // Runs without a trigger (legacy rows) default to 'manual', so the full window has two more.
    assert.equal(all.triggers.manual, 6)
    // AC-033：人工事件/领导时间/返工，以及“有上报才计入”的用量覆盖率（24h 窗口里 13 个 run，2 个带 usage）。
    assert.equal(day.human.events.total, 3)
    assert.deepEqual(day.human.events.byKind, { open: 1, correction: 1, verdict: 1 })
    assert.deepEqual(day.human.goals, { opened: 1, closed: 1, avgLeadMs: 3_600_000, p50LeadMs: 3_600_000 })
    assert.deepEqual(day.human.rework, { repairedRuns: 2, corrections: 1, correctedGoals: 1 })
    assert.deepEqual(day.usage, { runs: 13, reported: 2, coverage: 15,
      note: '用量只统计 worker 实际回报的 run；缺失不计为 0' })
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('metricsView keeps legacy runs without stopReason in the classification (p2c §1)', async () => {
  const stateDir = await dir()
  try {
    const engine = metricsEngine(stateDir)
    await engine.load()
    const base = Date.now()
    const started = minutes => new Date(base - minutes * 60_000).toISOString()
    const finished = minutes => new Date(base - minutes * 60_000 + 120_000).toISOString()
    await engine.operations.saveAll([
      { id: 'legacy_failed', ticketId: 'tkt_a', status: 'failed', startedAt: started(60), completedAt: finished(60),
        error: 'legacy failure' },
      { id: 'legacy_ci_failed', ticketId: 'tkt_a', status: 'ci-failed', startedAt: started(120), completedAt: finished(120) },
      { id: 'legacy_ok', ticketId: 'tkt_a', status: 'deployed', startedAt: started(180), completedAt: finished(180) },
      { id: 'legacy_merged', ticketId: 'tkt_a', status: 'merged', startedAt: started(240) },
    ])
    const view = engine.metricsView()
    assert.equal(view.runs.total, 4)
    assert.equal(view.runs.failed, 2)
    assert.equal(view.runs.succeeded, 2)
    assert.equal(view.stopReasons.unknown, 4)
    // No completedAt on the merged legacy run: no duration is invented for it.
    assert.equal(view.duration.totalMs, 3 * 120000)
    // A failed run without any error text is still grouped, under 'unknown'.
    assert.deepEqual(view.failureReasons.map(entry => entry.reason), ['legacy failure', 'unknown'])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('metricsView aggregates acceptance rounds and human decisions (p2c §1)', async () => {
  const stateDir = await dir()
  try {
    const engine = metricsEngine(stateDir)
    await engine.load()
    await engine.acceptance.save({ ticketId: 'tkt_a', status: 'accepted', acceptedAt: hoursAgo(1), rounds: [
      { id: 'rnd_1', roundIndex: 1, startedAt: hoursAgo(2), status: 'delivered',
        userDecision: { decision: 'accepted', at: hoursAgo(1) } },
    ] })
    await engine.acceptance.save({ ticketId: 'tkt_b', status: 'rejected', rejectedAt: hoursAgo(1.5), rounds: [
      { id: 'rnd_2', roundIndex: 1, startedAt: hoursAgo(2.5), status: 'failed',
        userDecision: { decision: 'rejected', at: hoursAgo(1.5) } },
    ] })
    await engine.acceptance.save({ ticketId: 'tkt_c', status: 'accepted', acceptedAt: hoursAgo(2), rounds: [
      { id: 'rnd_3', roundIndex: 1, startedAt: hoursAgo(5), status: 'delivered' },
      { id: 'rnd_4', roundIndex: 2, startedAt: hoursAgo(3), status: 'delivered',
        userDecision: { decision: 'accepted', at: hoursAgo(2) } },
    ] })
    await engine.acceptance.save({ ticketId: 'tkt_d', status: 'errored', rounds: [
      { id: 'rnd_5', roundIndex: 1, startedAt: hoursAgo(4), status: 'errored' },
    ] })
    await engine.acceptance.save({ ticketId: 'tkt_old', status: 'accepted', acceptedAt: daysAgo(3), rounds: [
      { id: 'rnd_6', roundIndex: 1, startedAt: daysAgo(3), status: 'delivered' },
    ] })
    const day = engine.metricsView({ window: '24h' }).acceptance
    assert.deepEqual(day, { rounds: 5, delivered: 3, failed: 1, errored: 1, accepted: 2, rejected: 1,
      avgRoundsToAccept: 1.5 })
    const week = engine.metricsView({ window: '7d' }).acceptance
    assert.deepEqual(week, { rounds: 6, delivered: 4, failed: 1, errored: 1, accepted: 3, rejected: 1,
      avgRoundsToAccept: 1.33 })
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('metricsView counts signals and their quality labels inside the window (p2c §1)', async () => {
  const stateDir = await dir()
  try {
    const engine = metricsEngine(stateDir)
    await engine.load()
    const row = (id, over) => ({ id, source: 'octo', type: 'message.received', externalId: id, scopeKey: 'octo:chat-1',
      entryPoint: 'sync', receivedAt: hoursAgo(1), createdAt: hoursAgo(1), status: 'pending', attempts: 0,
      candidate: { channelId: 'chat-1', text: id }, payload: { text: id }, ...over })
    const rows = [
      row('sig_processed', { status: 'processed', labels: [{ id: 'lbl_1', label: 'correct', at: hoursAgo(1), actorKind: 'user' }] }),
      row('sig_ignored', { status: 'ignored', labels: [{ id: 'lbl_2', label: 'false_wake', at: hoursAgo(1), actorKind: 'user' }] }),
      row('sig_skipped', { status: 'skipped', labels: [{ id: 'lbl_3', label: 'missed_wake', at: hoursAgo(1), actorKind: 'user' }] }),
      row('sig_failed', { status: 'failed', labels: [{ id: 'lbl_4', label: 'cleared', at: hoursAgo(1), actorKind: 'user' }] }),
      row('sig_old', { status: 'processed', receivedAt: daysAgo(2), createdAt: daysAgo(2),
        labels: [{ id: 'lbl_5', label: 'correct', at: daysAgo(2), actorKind: 'user' }] }),
    ]
    await engine.signals.commit((state) => {
      for (const entry of rows) {
        state.items[entry.id] = entry
        state.byKey[`octo|${entry.externalId}`] = entry.id
      }
    })
    const day = engine.metricsView({ window: '24h' }).signals
    assert.deepEqual(day, { total: 4, processed: 1, ignored: 1, skipped: 1, failed: 1,
      labels: { correct: 1, false_wake: 1, missed_wake: 1, cleared: 1 } })
    const week = engine.metricsView({ window: '7d' }).signals
    assert.equal(week.total, 5)
    assert.equal(week.labels.correct, 2)
    assert.equal(engine.metricsView({ window: 'all' }).signals.total, 5)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// Shadow decision model (eval.mode='shadow'): the model's answer is recorded on the Decision, never acted on.
// ---------------------------------------------------------------------------

function fakeJudge({ p = 0.9, riskP = 0.4, category, error } = {}) {
  const calls = []
  return {
    calls,
    model: 'fake-decision',
    async judge(input) {
      calls.push(input)
      if (error) throw new Error(error)
      return { model: 'fake-decision',
        answers: { category: category ?? (p >= 0.8 ? 'repo_task' : 'chat'), repoTask: p, risky: riskP },
        latencyMs: 7, usage: { input_tokens: 42 } }
    },
  }
}

const shadowConfig = (over = {}) => ({
  ...baseConfig,
  eval: { mode: 'shadow', decision: { endpoint: 'https://judge.example/v1/systemone', model: 'decision-model-preview',
    tokenFile: '', timeoutMs: 2000, acceptAt: 0.8, rejectAt: 0.2, maxPerPoll: 10, concurrency: 2 } },
  ...over,
})

async function shadowEngine(stateDir, events, { judge = fakeJudge(), config = shadowConfig(),
  tokens = { octo: 'tok', decision: 'dtok' } } = {}) {
  const client = fakeClient(events)
  const created = []
  const engine = new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config, tokens, error: undefined }),
    createClient: async () => client,
    createJudge: input => { created.push(input); return judge },
  } })
  await engine.load()
  return { engine, client, created, judge }
}

test('shadow mode records the model answer without changing intake', async () => {
  const stateDir = await dir()
  try {
    const { engine, created, judge } = await shadowEngine(stateDir, [groupEvent()])
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.accepted.length, 1)
    assert.equal(result.shadow.judged, 1)
    assert.equal(created.length, 1)
    assert.equal(created[0].endpoint, 'https://judge.example/v1/systemone')
    assert.equal(created[0].model, 'decision-model-preview')
    assert.equal(created[0].token, 'dtok')
    assert.equal(judge.calls.length, 1)
    assert.equal(judge.calls[0].text, '修复：收款单银行账户必填校验')
    const decision = Object.values(engine.state.decisions)[0]
    // The rules still own the decision and the Ticket.
    assert.equal(decision.kind, 'accept')
    assert.ok(engine.state.tickets[decision.ticketId])
    assert.equal(decision.shadow.status, 'ok')
    assert.equal(decision.shadow.p, 0.9)
    assert.equal(decision.shadow.riskP, 0.4)
    assert.equal(decision.shadow.ruleKind, 'accept')
    assert.equal(decision.shadow.verdict, 'accept')
    assert.equal(decision.shadow.latencyMs, 7)
    assert.equal(decision.shadow.inputTokens, 42)
    const status = engine.status()
    assert.equal(status.eval.mode, 'shadow')
    assert.equal(status.eval.decision.endpointConfigured, true)
    assert.equal(status.eval.decision.model, 'decision-model-preview')
    assert.equal(status.eval.decision.tokenConfigured, true)
    assert.equal(status.eval.decision.enabled, true)
    assert.equal(status.eval.decision.ready, true)
    assert.equal(status.eval.judge.calls, 1)
    assert.equal(status.eval.judge.ok, 1)
    // The panel reads decisions through decisionsView; the shadow row travels with it.
    assert.equal(engine.decisionsView({}).items[0].shadow.status, 'ok')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('the settings test calls the model with the typed endpoint/model/token before anything is saved', async () => {
  const stateDir = await dir()
  try {
    const { engine, created, judge } = await shadowEngine(stateDir, [])
    const result = await engine.testDecision({ endpoint: 'https://judge.example/v2/systemone',
      model: 'decision-model', token: 'typed-token' })
    assert.equal(result.ok, true)
    assert.equal(result.model, 'fake-decision')
    assert.equal(result.repoTask, 0.9)
    assert.equal(result.category, 'repo_task')
    assert.equal(result.latencyMs, 7)
    assert.equal(result.endpoint, 'https://judge.example/v2/systemone')
    assert.equal(created[0].endpoint, 'https://judge.example/v2/systemone')
    assert.equal(created[0].model, 'decision-model')
    assert.equal(created[0].token, 'typed-token')
    assert.equal(judge.calls.length, 1)
    // A test is a side effect on nobody: no poll, no decision, no judge counter.
    assert.equal(engine.status().eval.judge.calls, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('the settings test falls back to the stored connection and reports a failure instead of throwing', async () => {
  const stateDir = await dir()
  try {
    const { engine, created } = await shadowEngine(stateDir, [])
    const stored = await engine.testDecision({ endpoint: '', model: '   ', token: '' })
    assert.equal(stored.ok, true)
    assert.equal(created[0].endpoint, 'https://judge.example/v1/systemone')
    assert.equal(created[0].model, 'decision-model-preview')
    assert.equal(created[0].token, 'dtok')

    const failing = await shadowEngine(stateDir, [], { judge: fakeJudge({ error: 'HTTP 401 Unauthorized' }) })
    const result = await failing.engine.testDecision({ token: 'bad' })
    assert.equal(result.ok, false)
    assert.match(result.error, /HTTP 401/)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a model that disagrees with the rules is recorded, not obeyed', async () => {
  const stateDir = await dir()
  try {
    const { engine } = await shadowEngine(stateDir, [groupEvent()], { judge: fakeJudge({ p: 0.05 }) })
    await engine.pollOnce({ dryRun: false })
    const decision = Object.values(engine.state.decisions)[0]
    assert.equal(decision.kind, 'accept')
    assert.equal(decision.shadow.verdict, 'reject')
    assert.ok(engine.state.tickets[decision.ticketId])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a failed judge call is an auditable row and never blocks intake', async () => {
  const stateDir = await dir()
  try {
    const { engine } = await shadowEngine(stateDir, [groupEvent()], { judge: fakeJudge({ error: 'provider down' }) })
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.accepted.length, 1)
    assert.equal(result.shadow.failed, 1)
    const decision = Object.values(engine.state.decisions)[0]
    assert.equal(decision.kind, 'accept')
    assert.equal(decision.shadow.status, 'error')
    assert.match(decision.shadow.error, /provider down/)
    assert.ok(engine.state.tickets[decision.ticketId])
    assert.equal(engine.judgeStats.errors, 1)
    assert.match(engine.status().eval.judge.lastError, /provider down/)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('shadow judging stays off outside shadow mode even when the endpoint is configured', async () => {
  const stateDir = await dir()
  try {
    const config = { ...shadowConfig(), eval: { mode: 'rules', decision: shadowConfig().eval.decision } }
    const { engine, created, judge } = await shadowEngine(stateDir, [groupEvent()], { config })
    await engine.pollOnce({ dryRun: false })
    assert.equal(created.length, 0)
    assert.equal(judge.calls.length, 0)
    assert.equal(Object.values(engine.state.decisions)[0].shadow, undefined)
    assert.equal(engine.judgeStats.calls, 0)
    assert.equal(engine.status().eval.decision.enabled, false)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a dry run never calls the judge', async () => {
  const stateDir = await dir()
  try {
    const { engine, judge } = await shadowEngine(stateDir, [groupEvent()])
    const result = await engine.pollOnce({ dryRun: true })
    assert.equal(result.accepted.length, 1)
    assert.equal(result.shadow.reason, 'dry-run')
    assert.equal(judge.calls.length, 0)
    assert.equal(engine.state.decisions && Object.keys(engine.state.decisions).length, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('the per-poll budget caps judge calls and reports the skipped candidates', async () => {
  const stateDir = await dir()
  try {
    const config = shadowConfig()
    config.eval = { ...config.eval, decision: { ...config.eval.decision, maxPerPoll: 1 } }
    const { engine, judge } = await shadowEngine(stateDir, [
      groupEvent({ eventId: 501, messageId: 9501 }),
      groupEvent({ eventId: 502, messageId: 9502, text: '修复：第二条请求' }),
    ], { config })
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.accepted.length, 2)
    assert.equal(result.shadow.judged, 1)
    assert.equal(result.shadow.skipped, 1)
    assert.equal(judge.calls.length, 1)
    const shadows = Object.values(engine.state.decisions).map(decision => decision.shadow)
    assert.equal(shadows.filter(Boolean).length, 1)
    assert.equal(engine.judgeStats.skipped, 1)
    assert.equal(engine.status().eval.judge.skipped, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('shadow mode without a token is diagnosable and never calls a judge', async () => {
  const stateDir = await dir()
  try {
    const { engine, created, judge } = await shadowEngine(stateDir, [groupEvent()], { tokens: { octo: 'tok' } })
    await engine.pollOnce({ dryRun: false })
    assert.equal(created.length, 0)
    assert.equal(judge.calls.length, 0)
    const evaluation = engine.status().eval
    assert.equal(evaluation.decision.enabled, true)
    assert.equal(evaluation.decision.ready, false)
    assert.match(evaluation.decision.disabledReason, /token/)
    assert.equal(engine.judgeStats.skipped, 1)
    assert.equal(evaluation.judge.calls, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

const hybridConfig = (over = {}) => {
  const base = shadowConfig(over)
  return { ...base, eval: { ...base.eval, mode: 'hybrid' } }
}

async function hybridEngine(stateDir, events, { judge = fakeJudge(), config = hybridConfig(),
  tokens = { octo: 'tok', decision: 'dtok' } } = {}) {
  const client = fakeClient(events)
  const created = []
  const engine = new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config, tokens, error: undefined }),
    createClient: async () => client,
    createJudge: input => { created.push(input); return judge },
  } })
  await engine.load()
  return { engine, judge, created }
}

test('hybrid mode opens repo_task and records the model on the decision', async () => {
  const stateDir = await dir()
  try {
    const { engine, judge } = await hybridEngine(stateDir, [groupEvent()])
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.accepted.length, 1)
    assert.equal(result.hybrid.judged, 1)
    assert.equal(judge.calls.length, 1)
    const decision = Object.values(engine.state.decisions)[0]
    assert.equal(decision.kind, 'accept')
    assert.equal(decision.actorKind, 'hybrid')
    assert.equal(decision.evalMode, 'hybrid')
    assert.equal(decision.model.status, 'ok')
    assert.equal(decision.model.category, 'repo_task')
    assert.equal(decision.model.p, 0.9)
    assert.equal(decision.shadow, undefined)
    assert.ok(engine.state.tickets[decision.ticketId])
    const status = engine.status()
    assert.equal(status.eval.mode, 'hybrid')
    assert.equal(status.eval.decision.ready, true)
    assert.equal(status.eval.hybrid.calls, 1)
    assert.equal(status.eval.judge.ok, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('hybrid vetoes a non-repo_task message into a replayable ignore', async () => {
  const stateDir = await dir()
  try {
    const { engine, judge } = await hybridEngine(stateDir, [groupEvent()],
      { judge: fakeJudge({ category: 'chat', p: 0.05, riskP: 0.01 }) })
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.accepted.length, 0)
    assert.equal(result.ignored.length, 1)
    assert.equal(result.hybrid.ignored, 1)
    const decision = Object.values(engine.state.decisions)[0]
    assert.equal(decision.kind, 'ignore')
    assert.equal(decision.reason[0].code, 'modelSkip')
    assert.equal(decision.model.category, 'chat')
    assert.equal(Object.keys(engine.state.tickets).length, 0)
    const signal = engine.signals.all()[0]
    assert.equal(signal.status, 'ignored')
    assert.equal(signal.skipReason, 'modelSkip')
    // The operator override: replay re-runs the rules only and creates the Ticket the model vetoed.
    const replay = await engine.replaySignal(signal.id)
    assert.equal(replay.decision.kind, 'accept')
    assert.ok(replay.ticket)
    assert.equal(Object.keys(engine.state.tickets).length, 1)
    assert.equal(judge.calls.length, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('hybrid blocks a risky category without opening a ticket', async () => {
  const stateDir = await dir()
  try {
    const { engine } = await hybridEngine(stateDir, [groupEvent()],
      { judge: fakeJudge({ category: 'risky', p: 0.9, riskP: 0.97 }) })
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.accepted.length, 0)
    const decision = Object.values(engine.state.decisions)[0]
    assert.equal(decision.kind, 'ignore')
    assert.equal(decision.reason[0].code, 'modelRisk')
    assert.equal(Object.keys(engine.state.tickets).length, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('rules keep their hard gates in hybrid mode and the judge is not called for them', async () => {
  const stateDir = await dir()
  try {
    const { engine, judge } = await hybridEngine(stateDir, [groupEvent({ text: '执行生产 DDL 并合并到 dev' })])
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.accepted.length, 0)
    assert.equal(result.ignored.length, 1)
    assert.equal(judge.calls.length, 0)
    const decision = Object.values(engine.state.decisions)[0]
    assert.equal(decision.kind, 'ignore')
    assert.equal(decision.reason[0].code, 'highRisk')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a judge failure falls back to the rules accept so intake cannot silently stop', async () => {
  const stateDir = await dir()
  try {
    const { engine, judge } = await hybridEngine(stateDir, [groupEvent()], { judge: fakeJudge({ error: 'provider down' }) })
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.accepted.length, 1)
    assert.equal(result.hybrid.fallbacks, 1)
    assert.equal(judge.calls.length, 1)
    const decision = Object.values(engine.state.decisions)[0]
    assert.equal(decision.kind, 'accept')
    assert.equal(decision.actorKind, 'rule')
    assert.equal(decision.model.status, 'error')
    assert.match(decision.model.error, /provider down/)
    assert.ok(engine.state.tickets[decision.ticketId])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('the hybrid per-poll budget falls back to rules for the rest of the poll', async () => {
  const stateDir = await dir()
  try {
    const config = hybridConfig()
    config.eval = { ...config.eval, decision: { ...config.eval.decision, maxPerPoll: 1 } }
    const { engine, judge } = await hybridEngine(stateDir, [
      groupEvent({ eventId: 601, messageId: 9601 }),
      groupEvent({ eventId: 602, messageId: 9602, text: '修复：第二条请求' }),
    ], { judge: fakeJudge({ category: 'chat', p: 0.05 }), config })
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(judge.calls.length, 1)
    assert.equal(result.accepted.length, 1) // the budget fallback still follows the rules
    assert.equal(result.ignored.length, 1)
    assert.equal(result.hybrid.fallbacks, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a hybrid dry run calls the judge but writes nothing', async () => {
  const stateDir = await dir()
  try {
    const { engine, judge } = await hybridEngine(stateDir, [groupEvent()])
    const result = await engine.pollOnce({ dryRun: true })
    assert.equal(result.accepted.length, 1)
    assert.equal(judge.calls.length, 1)
    assert.equal(Object.keys(engine.state.tickets).length, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('sync intake also asks the judge in shadow mode', async () => {
  const stateDir = await dir()
  try {
    let messages = [syncedMessage(201)]
    const client = fakeSyncClient(() => messages)
    const judge = fakeJudge({ p: 0.7 })
    const config = { ...shadowConfig(), octo: { ...shadowConfig().octo, intake: 'sync', allowSenderIds: ['user-1'] } }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok', decision: 'dtok' }, error: undefined }),
      createClient: async () => client,
      createJudge: () => judge,
    } })
    await engine.load()
    await engine.pollOnce({ dryRun: false }) // initializes chat-1 at 201
    messages = [syncedMessage(201), syncedMessage(202)]
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.accepted.length, 1)
    assert.equal(result.shadow.judged, 1)
    const decision = Object.values(engine.state.decisions)[0]
    assert.equal(decision.shadow.status, 'ok')
    assert.equal(decision.shadow.p, 0.7)
    assert.equal(decision.shadow.verdict, 'uncertain')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('addRevision appends one revision, records it as an activity and rejects states without a slot', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...signalConfig(), enabled: false }, tokens: { octo: 'tok' }, error: undefined }),
    } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_rev: { id: 'tkt_rev', title: '修订工单', body: '原始需求', status: 'ready',
        createdAt: '2026-11-08T00:00:00.000Z', updatedAt: '2026-11-08T00:00:00.000Z', origin: {}, links: {} } }
      doc.ticketOrder = ['tkt_rev']
    })
    const added = await engine.addRevision('tkt_rev', '  BI 表改到 CUX，参数名保持 p_Ledger_Id  ')
    assert.equal(added.missing, undefined)
    assert.equal(added.invalid, undefined)
    assert.equal(added.revision.text, 'BI 表改到 CUX，参数名保持 p_Ledger_Id')
    assert.equal(added.revision.actorKind, 'user')
    assert.ok(added.revision.at)
    assert.equal(added.ticket.revisions.length, 1)
    assert.equal(added.ticket.revisions[0].text, 'BI 表改到 CUX，参数名保持 p_Ledger_Id')
    assert.ok(added.ticket.activities.some(activity => activity.kind === 'revision'
      && activity.actorKind === 'user' && activity.detail.includes('BI 表改到 CUX')))
    // It is persisted, not only held in memory.
    const reloaded = new LiveState(stateDir)
    await reloaded.load()
    assert.equal(reloaded.state.tickets.tkt_rev.revisions[0].text, 'BI 表改到 CUX，参数名保持 p_Ledger_Id')

    // Validation: empty, oversized, unknown id, and Tickets whose run owns them.
    assert.equal((await engine.addRevision('tkt_rev', '   ')).invalid, '追加要求不能为空')
    assert.match((await engine.addRevision('tkt_rev', 'x'.repeat(4001))).invalid, /4000/)
    assert.deepEqual(await engine.addRevision('tkt_missing', '再改'), { missing: true })
    const blocked = [
      ['working', {}], ['awaiting-answer', {}], ['closed', {}], ['dismissed', {}],
      ['deployed', { links: { acceptance: { ok: true } } }],
    ]
    for (const [status, patch] of blocked) {
      await engine.state.atomic((doc) => {
        doc.tickets.tkt_rev = { ...doc.tickets.tkt_rev, status, links: { ...doc.tickets.tkt_rev.links, ...(patch.links ?? {}) } }
      })
      assert.ok((await engine.addRevision('tkt_rev', '再改')).invalid, status)
    }
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a finished dry run becomes a blocking publish item until the Ticket moves on', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: inboxConfig(), tokens: inboxTokens, error: undefined }),
    } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = {
        tkt_publish: { id: 'tkt_publish', title: '发出商品报表', status: 'ready', repoId: 'web-app', runId: 'run_pub',
          createdAt: hoursAgo(2), updatedAt: hoursAgo(2), links: {} },
        // reconcile() also leaves an interrupted run's Ticket at ready; that one is not a finished dry run.
        tkt_interrupted: { id: 'tkt_interrupted', title: '中断工单', status: 'ready', repoId: 'web-app', runId: 'run_int',
          createdAt: hoursAgo(2), updatedAt: hoursAgo(2), links: {} },
      }
      doc.ticketOrder = ['tkt_publish', 'tkt_interrupted']
      doc.runs = [
        { id: 'run_pub', ticketId: 'tkt_publish', status: 'dry-run', dryRun: true,
          startedAt: hoursAgo(2), completedAt: hoursAgo(1.9) },
        { id: 'run_int', ticketId: 'tkt_interrupted', status: 'interrupted', dryRun: true,
          startedAt: hoursAgo(2), completedAt: hoursAgo(1.9) },
      ]
      doc.lastError = undefined
      doc.sources = { octo: { state: 'ready', at: hoursAgo(0.1) }, gitlab: { state: 'idle' } }
    })
    await engine.refreshInbox()
    const item = engine.inbox.byKey('publish:tkt_publish:run_pub')
    assert.ok(item)
    assert.equal(item.kind, 'publish')
    assert.equal(item.blocking, true)
    assert.equal(item.priority, 'normal')
    assert.equal(item.title, '工单「发出商品报表」干跑完成，等待你确认发布')
    assert.equal(item.summary, 'web-app')
    assert.deepEqual(item.refs, { ticketId: 'tkt_publish', runId: 'run_pub' })
    assert.equal(engine.inbox.byKey('publish:tkt_interrupted:run_int'), undefined)

    // Publishing (or starting anything else) clears the condition; the row stays as an auto-resolved record.
    await engine.state.atomic((doc) => { doc.tickets.tkt_publish.status = 'ci-pending' })
    await engine.refreshInbox()
    assert.equal(engine.inbox.byKey('publish:tkt_publish:run_pub').resolvedAction, 'auto')
    assert.equal(engine.inboxView().items.some(row => row.dedupeKey === 'publish:tkt_publish:run_pub'), false)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a manual repository keeps checking for the merge past the CI wake-up cap', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const config = normalizeRepos({ ...baseConfig, enabled: false, paused: false, repos: [
      { id: 'ebs', name: 'ebs', kind: 'external', repo: '/tmp/repo', baseBranch: 'develop',
        featurePrefix: 'feature/', worktreeRoot: '/tmp/wt',
        gitlab: { baseUrl: 'https://gitlab.example', project: 'g/ebs', targetBranch: 'develop', createMr: 'api' } }] })
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', 'web-app': 'glpat-test' } }, error: undefined }),
      verifyTicket: async ({ ticketId, engine }) => {
        calls.push(engine.state.tickets[ticketId]?.links?.autoVerify?.count)
        return { status: 'mr-open' }
      },
      refreshTicketCi: async () => ({ status: 'ci-pending' }),
    } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_manual: { id: 'tkt_manual', status: 'mr-open',
        links: { commit: 'aaa', mergeRequest: { iid: 7, headSha: 'sha-1' } } } }
    })
    // The web path stops after 3; a manual repository must keep watching the MR until it is merged/closed.
    for (const expected of [1, 2, 3, 4, 5]) {
      await engine.verifyOpenTickets()
      assert.equal(engine.state.tickets.tkt_manual.links.autoVerify.count, expected)
      assert.equal(calls.at(-1), expected)
    }
    assert.equal(calls.length, 5)
    assert.equal(engine.state.tickets.tkt_manual.links.autoVerify.lastSkipReason, undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// Evaluation review prompts (group-confirmation loop): every evaluated candidate is posted back and answered with
// 「接单 <code>」/「忽略 <code>」; the answer is stored on the decision and mapped onto the signal label.
// ---------------------------------------------------------------------------

const reviewConfig = (over = {}) => {
  const base = hybridConfig(over)
  return { ...base, octo: { ...base.octo, intake: 'sync' },
    review: { enabled: true, scope: 'all', allowSenderIds: ['user-1'], expireHours: 24 },
    executor: { ...base.executor, autoRun: false } }
}

const synced = (seq, over = {}) => ({ messageSeq: seq, messageId: 7000 + seq, fromUid: 'user-1',
  channelId: 'chat-1', channelType: 2, contentType: 1, text: `修复：第 ${seq} 条请求`,
  at: '2026-11-09T03:00:00.000Z', ...over })

async function reviewEngine(stateDir, initialMessages, { judge = fakeJudge({ category: 'repo_task', p: 0.95 }),
  config = reviewConfig(), tokens = { octo: 'tok', decision: 'dtok' }, executeTicket } = {}) {
  let messages = initialMessages
  const sent = []
  const client = {
    calls: { sync: [], send: sent },
    async syncMessages() { return { messages, identity: { bot_kind: 'user_bot' } } },
    async sendText(message) { sent.push(message); return { raw: {} } },
  }
  const engine = new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config, tokens, error: undefined }),
    createClient: async () => client,
    createJudge: () => judge,
    ...(executeTicket ? { executeTicket } : {}),
  } })
  await engine.load()
  return { engine, sent, setMessages: next => { messages = next } }
}

const reviewCodeOf = sent => {
  for (const message of sent) {
    const match = /#([A-Z0-9]{4})/.exec(message.content ?? '')
    if (match) return match[1]
  }
  return undefined
}

test('the notifications page and the review poll resolve the switch identically (a shown-as-off switch never posts)', async () => {
  const stateDir = await dir()
  try {
    const legacy = reviewConfig()
    const explicitOff = { ...legacy, notify: { types: { review: false } } }
    const explicitOn = { ...legacy, review: { ...legacy.review, enabled: false }, notify: { types: { review: true } } }
    for (const [name, config, expected] of [
      ['a legacy review.enabled is the same switch the page renders', legacy, true],
      ['the new toggle explicitly off beats the legacy flag', explicitOff, false],
      ['the new toggle explicitly on beats the legacy flag', explicitOn, true],
    ]) {
      const { engine } = await reviewEngine(stateDir, [], { config })
      assert.equal(engine.reviewSettingsOf(config).enabled, expected, name)
      assert.equal(engine.notifySettingsOf(config).types.review, expected, name)
    }
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('every evaluated candidate posts one review prompt (accepted and model-vetoed alike)', async () => {
  const stateDir = await dir()
  try {
    const acceptEngine = await reviewEngine(stateDir, [synced(1)])
    await acceptEngine.engine.pollOnce({ dryRun: false }) // initializes the chat cursor
    await acceptEngine.engine.pollOnce({ dryRun: false })
    assert.equal(acceptEngine.sent.length, 0) // nothing new yet
    // Now a new message arrives.
    const engine2 = acceptEngine
    const { engine } = engine2
    // Reuse the same client helper by pushing one more message through a second engine is awkward; use poll with
    // a fresh engine over a fresh state dir for clarity below.
    assert.ok(engine)

    const dirA = await dir()
    const a = await reviewEngine(dirA, [synced(1), synced(2)])
    await a.engine.pollOnce({ dryRun: false }) // initializes at seq 2
    a.setMessages([synced(1), synced(2), synced(3)])
    const result = await a.engine.pollOnce({ dryRun: false })
    assert.equal(a.sent.length, 1)
    assert.match(a.sent[0].content, /^Superagent: 评估 #[A-Z0-9]{4}/)
    assert.match(a.sent[0].content, /回复「接单 [A-Z0-9]{4}」或「忽略 [A-Z0-9]{4}」/)
    assert.match(a.sent[0].content, /规则：接单/)
    assert.match(a.sent[0].content, /已排队，等你确认后执行/)
    assert.equal(result.reviews.asked, 1)
    assert.equal(result.reviews.sent, 1)
    const reviews = Object.values(a.engine.state.state.reviews)
    assert.equal(reviews.length, 1)
    assert.equal(reviews[0].status, 'sent')
    assert.equal(a.engine.status().review.counts.sent, 1)

    // Model veto path: the prompt explains the model's category and asks for a decision.
    const dirB = await dir()
    const b = await reviewEngine(dirB, [synced(1)], { judge: fakeJudge({ category: 'chat', p: 0.1 }) })
    await b.engine.pollOnce({ dryRun: false })
    b.setMessages([synced(1), synced(2)])
    await b.engine.pollOnce({ dryRun: false })
    assert.equal(b.sent.length, 1)
    assert.match(b.sent[0].content, /规则：忽略（modelSkip）/)
    assert.match(b.sent[0].content, /模型：chat/)
    assert.equal(Object.values(b.engine.state.decisions)[0].kind, 'ignore')
    await rm(dirA, { recursive: true, force: true })
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('接单 reply on a model-vetoed evaluation replays the signal into a Ticket', async () => {
  const stateDir = await dir()
  try {
    const { engine, sent, setMessages } = await reviewEngine(stateDir, [synced(1)],
      { judge: fakeJudge({ category: 'chat', p: 0.1 }) })
    await engine.pollOnce({ dryRun: false })
    setMessages([synced(1), synced(2)])
    await engine.pollOnce({ dryRun: false })
    const code = reviewCodeOf(sent)
    assert.ok(code)
    setMessages([synced(1), synced(2), synced(3, { text: `接单 ${code}` })])
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.reviews.answered, 1)
    const decision = Object.values(engine.state.decisions)[0]
    assert.equal(decision.kind, 'ignore')
    assert.equal(decision.humanReview.answer, 'accept')
    assert.equal(Object.keys(engine.state.tickets).length, 1)
    assert.equal(Object.values(engine.state.tickets)[0].status, 'queued')
    const signal = engine.signals.all()[0]
    assert.equal(signal.status, 'processed')
    assert.ok((signal.labels ?? []).some(label => label.label === 'missed_wake'))
    assert.ok(sent.some(message => /已接单/.test(message.content)))
    assert.ok(sent.some(message => /已建单/.test(message.content)))
    const review = Object.values(engine.state.state.reviews)[0]
    assert.equal(review.status, 'answered')
    assert.equal(review.answer, 'accept')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('接单 reply on a replayed signal starts the Ticket when the executor is enabled', async () => {
  const stateDir = await dir()
  try {
    const config = reviewConfig()
    config.executor = { ...config.executor, enabled: true, autoRun: false }
    const runs = []
    const { engine, sent, setMessages } = await reviewEngine(stateDir, [synced(1)], {
      config,
      judge: fakeJudge({ category: 'chat', p: 0.1 }),
      executeTicket: async (args) => { runs.push(args); return { status: 'mr-open' } },
    })
    await engine.pollOnce({ dryRun: false })
    setMessages([synced(1), synced(2)])
    await engine.pollOnce({ dryRun: false })
    const code = reviewCodeOf(sent)
    assert.ok(code)
    setMessages([synced(1), synced(2), synced(3, { text: `接单 ${code}` })])
    await engine.pollOnce({ dryRun: false })
    const ticketId = Object.keys(engine.state.tickets)[0]
    assert.ok(ticketId)
    // The rebuild is an explicit operator accept, so it runs even though autoRun is off (executor.enabled is the gate).
    assert.deepEqual(runs.map(run => [run.ticketId, run.trigger]), [[ticketId, 'auto']])
    assert.ok(sent.some(message => /已开始执行/.test(message.content)))
    assert.ok(!sent.some(message => /已建单/.test(message.content)))
    const review = Object.values(engine.state.state.reviews)[0]
    assert.equal(review.outcome.started, true)
    assert.equal(review.outcome.kind, 'started')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('接单 reply on a rule high-risk evaluation still blocks and never executes', async () => {
  const stateDir = await dir()
  try {
    const config = reviewConfig()
    config.executor = { ...config.executor, enabled: true, autoRun: false }
    const runs = []
    const { engine, sent, setMessages } = await reviewEngine(stateDir, [synced(1)], {
      config, executeTicket: async (args) => { runs.push(args); return { status: 'mr-open' } },
    })
    await engine.pollOnce({ dryRun: false })
    setMessages([synced(1), synced(2, { text: '执行生产 DDL 并合并到 dev' })])
    await engine.pollOnce({ dryRun: false })
    const code = reviewCodeOf(sent)
    assert.ok(code)
    setMessages([synced(1), synced(2, { text: '执行生产 DDL 并合并到 dev' }), synced(3, { text: `接单 ${code}` })])
    await engine.pollOnce({ dryRun: false })
    assert.equal(Object.keys(engine.state.tickets).length, 0)
    assert.deepEqual(runs, [])
    assert.ok(sent.some(message => /规则判定高风险/.test(message.content)))
    const review = Object.values(engine.state.state.reviews)[0]
    assert.equal(review.outcome.blocked, 'high-risk')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('忽略 reply on an accepted evaluation dismisses the queued Ticket', async () => {
  const stateDir = await dir()
  try {
    const { engine, sent, setMessages } = await reviewEngine(stateDir, [synced(1)])
    await engine.pollOnce({ dryRun: false })
    setMessages([synced(1), synced(2)])
    await engine.pollOnce({ dryRun: false })
    const ticketId = Object.keys(engine.state.tickets)[0]
    assert.equal(engine.state.tickets[ticketId].status, 'queued')
    const code = reviewCodeOf(sent)
    setMessages([synced(1), synced(2), synced(3, { text: `忽略 ${code}` })])
    await engine.pollOnce({ dryRun: false })
    assert.equal(engine.state.tickets[ticketId].status, 'dismissed')
    const decision = Object.values(engine.state.decisions)[0]
    assert.equal(decision.humanReview.answer, 'ignore')
    const signal = engine.signals.all()[0]
    assert.ok((signal.labels ?? []).some(label => label.label === 'false_wake'))
    assert.ok(sent.some(message => /已忽略/.test(message.content)))
    assert.ok(sent.some(message => /已撤销/.test(message.content)))
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a review reply from a non-allowed sender is denied and changes nothing', async () => {
  const stateDir = await dir()
  try {
    const config = reviewConfig()
    config.review = { ...config.review, allowSenderIds: ['boss'] }
    const { engine, sent, setMessages } = await reviewEngine(stateDir, [synced(1)], { config })
    await engine.pollOnce({ dryRun: false })
    setMessages([synced(1), synced(2)])
    await engine.pollOnce({ dryRun: false })
    const code = reviewCodeOf(sent)
    assert.ok(code)
    setMessages([synced(1), synced(2), synced(3, { text: `忽略 ${code}` })])
    await engine.pollOnce({ dryRun: false })
    assert.equal(Object.values(engine.state.tickets)[0].status, 'queued')
    assert.equal(Object.values(engine.state.state.reviews)[0].status, 'sent')
    assert.ok(sent.some(message => /只允许指定操作人/.test(message.content)))
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('an unknown review code is answered and never becomes a candidate', async () => {
  const stateDir = await dir()
  try {
    const { engine, sent, setMessages } = await reviewEngine(stateDir, [synced(1)])
    await engine.pollOnce({ dryRun: false })
    setMessages([synced(1), synced(2, { text: '接单 ZZZZ' })])
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.reviews.answered, 1)
    assert.ok(sent.some(message => /没找到可回复的评估/.test(message.content)))
    assert.equal(Object.keys(engine.state.decisions).length, 0)
    assert.equal(Object.keys(engine.state.tickets).length, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a dry run never posts review prompts', async () => {
  const stateDir = await dir()
  try {
    const { engine, sent } = await reviewEngine(stateDir, [synced(1), synced(2)])
    await engine.pollOnce({ dryRun: true })
    assert.equal(sent.length, 0)
    assert.equal(engine.state.state.reviews, undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('the review entry in the notification list turns evaluation review on and off, with no scope filter', async () => {
  const stateDir = await dir()
  try {
    const judge = { model: 'fake', async judge() {
      return { model: 'fake', answers: { category: 'risky', repoTask: 0.1, risky: 0.95 }, latencyMs: 5 }
    } }
    const offConfig = reviewConfig()
    offConfig.notify = { ...offConfig.notify, types: { review: false } }
    offConfig.review = { ...offConfig.review, enabled: true, scope: 'uncertain' }
    const off = await reviewEngine(stateDir, [synced(1)], { config: offConfig, judge })
    await off.engine.pollOnce({ dryRun: false })
    off.setMessages([synced(1), synced(2, { text: '执行生产 DDL 并合并到 dev' })])
    await off.engine.pollOnce({ dryRun: false })
    assert.equal(off.sent.length, 0)
    assert.equal(off.engine.state.state.reviews, undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
  const onDir = await dir()
  try {
    const judge = { model: 'fake', async judge() {
      return { model: 'fake', answers: { category: 'risky', repoTask: 0.1, risky: 0.95 }, latencyMs: 5 }
    } }
    const onConfig = reviewConfig()
    onConfig.notify = { ...onConfig.notify, types: { review: true } }
    // A stale scope value in live.json must not hide anything any more.
    onConfig.review = { ...onConfig.review, enabled: false, scope: 'uncertain' }
    const on = await reviewEngine(onDir, [synced(1)], { config: onConfig, judge })
    await on.engine.pollOnce({ dryRun: false })
    on.setMessages([synced(1), synced(2, { text: '执行生产 DDL 并合并到 dev' })])
    await on.engine.pollOnce({ dryRun: false })
    assert.equal(on.sent.length, 1)
    assert.match(on.sent[0].content, /评估/)
  } finally { await rm(onDir, { recursive: true, force: true }) }
})

test('testConfig runs only the fixed read-only checks and never echoes the token', async () => {
  const stateDir = await dir()
  try {
    const repo = { id: 'ebs', name: 'ebs', enabled: true, repo: stateDir, baseBranch: 'develop',
      gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'develop' }, gates: [] }
    const calls = []
    let sideEffects = 0
    const engine = new Engine({ stateDir, deps: {
      runCommand: async () => { sideEffects += 1; throw new Error('must not run commands') },
      runWorker: async () => { sideEffects += 1; throw new Error('must not start workers') },
      fetchImpl: async (url, options) => { calls.push({ url, options }); return { ok: true, status: 200 } },
    } })
    engine.readConfig = () => ({ exists: true, error: undefined,
      config: { ...baseConfig, repos: [repo], defaultRepo: 'ebs' },
      tokens: { repoTokens: { ebs: 'secret-token' } } })
    const result = await engine.testConfig({ repoId: 'ebs' })
    assert.equal(result.ok, true)
    assert.equal(sideEffects, 0)
    assert.deepEqual(result.checks.map(check => check.id),
      ['config', 'node', 'repo', 'token', 'connection', 'enabled'])
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://gitlab.example/api/v4/projects/g%2Fp')
    assert.equal(calls[0].options.headers['PRIVATE-TOKEN'], 'secret-token')
    assert.doesNotMatch(JSON.stringify(result), /secret-token/)
    assert.equal((await engine.testConfig({ repoId: 'missing' })).ok, false)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('testConfig reports a platform timeout without creating tickets/runs or echoing the token', async () => {
  const stateDir = await dir()
  try {
    const repo = { id: 'ebs', name: 'ebs', enabled: true, repo: stateDir, baseBranch: 'develop',
      gitlab: { baseUrl: 'https://github.com', project: 'owner/repo', targetBranch: 'develop' }, gates: [] }
    let sawSignal = false
    const engine = new Engine({ stateDir, deps: {
      fetchImpl: async (url, options) => {
        sawSignal = options?.signal instanceof AbortSignal
        throw new Error('The operation was aborted due to timeout')
      },
    } })
    engine.readConfig = () => ({ exists: true, error: undefined,
      config: { ...baseConfig, repos: [repo], defaultRepo: 'ebs' },
      tokens: { repoTokens: { ebs: 'secret-token' } } })
    const result = await engine.testConfig({ repoId: 'ebs' })
    assert.equal(result.ok, false)
    assert.equal(sawSignal, true)
    const connection = result.checks.find(check => check.id === 'connection')
    assert.equal(connection.ok, false)
    assert.match(connection.detail, /timeout/)
    assert.doesNotMatch(JSON.stringify(result), /secret-token/)
    // The probe is read-only: it must not write a state ledger, ticket, run or inbox item.
    assert.deepEqual(await readdir(stateDir), [])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a dry-run poll does not consume context decisions (review P1)', async () => {
  const stateDir = await dir()
  try {
    const client = fakeClient([groupEvent()])
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    engine.state.state.triggers = { trg_ctx: { id: 'trg_ctx', at: '2026-11-04T02:55:00.000Z', text: 'SELECT 1 FROM dual',
      threads: ['octo:chat-1'], disposition: { decisionId: 'dec_ctx' } } }
    engine.state.state.decisions = { dec_ctx: { id: 'dec_ctx', kind: 'ignore', reason: [{ code: 'contextOnly' }],
      triggerIds: ['trg_ctx'] } }
    const dry = await engine.pollOnce({ dryRun: true })
    assert.equal(dry.dryRun, true)
    assert.equal(engine.state.decisions.dec_ctx.contextUsedBy, undefined)
    assert.equal(Object.keys(engine.state.tickets).length, 0)
    await engine.pollOnce({ dryRun: false })
    const ticket = Object.values(engine.state.tickets)[0]
    assert.ok(ticket)
    assert.equal(engine.state.decisions.dec_ctx.contextUsedBy, ticket.id)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// D2-04 / D2-05: the awaiting-answer exit, stop() closing the document, and the problem note.
// ---------------------------------------------------------------------------

const parkedAnswerTicket = (over = {}) => ({
  id: 'tkt_ask', title: '需要确认口径', status: 'awaiting-answer', createdAt: hoursAgo(1), updatedAt: hoursAgo(0.5),
  repoId: 'web-app', origin: { threadKey: 'octo:chat-1' }, runId: 'run_ask',
  pendingQuestion: { question: '用哪个科目？', at: hoursAgo(0.5) }, answers: [],
  links: { branch: 'feature/tkt_ask', worktree: '/tmp/wt/tkt_ask' }, ...over,
})

test('an awaiting-answer Ticket can be dismissed and its parked run is settled (D2-04)', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: panelConfig, tokens: panelTokens, error: undefined }),
      removeWorktree: async () => ({ worktreeRemoved: true, branchRemoved: true, branchKept: false }),
    } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_ask: parkedAnswerTicket() }
      doc.ticketOrder = ['tkt_ask']
      doc.runs = [{ id: 'run_ask', ticketId: 'tkt_ask', status: 'waiting_for_human', stopReason: 'waiting_for_human',
        startedAt: hoursAgo(1), leaseAt: hoursAgo(0.5), steps: [{ name: 'awaiting-answer', at: hoursAgo(0.5), state: 'waiting' }] }]
    })
    await engine.operations.save({ id: 'run_ask', ticketId: 'tkt_ask', status: 'waiting_for_human',
      stopReason: 'waiting_for_human', startedAt: hoursAgo(1), leaseAt: hoursAgo(0.5),
      steps: [{ name: 'awaiting-answer', at: hoursAgo(0.5), state: 'waiting' }] })

    const result = await engine.dismissTicket({ ticketId: 'tkt_ask', note: '不需要这次改动了' })
    assert.equal(result.cleanupFailed, undefined)
    assert.equal(result.ticket.status, 'dismissed')
    assert.equal(result.ticket.pendingQuestion, undefined)
    assert.equal(result.ticket.links.dismissed.note, '不需要这次改动了')
    assert.equal(engine.operations.get('run_ask').status, 'failed')
    assert.equal(engine.operations.get('run_ask').stopReason, 'abandoned')
    assert.equal(engine.operations.get('run_ask').errorCode, 'abandoned')
    assert.equal(engine.operations.get('run_ask').steps.at(-1).name, 'abandoned')
    assert.equal(engine.ticketsView({ stage: 'done' }).items.some(ticket => ticket.id === 'tkt_ask'), true)
    assert.equal(engine.ticketsView({ stage: 'waiting' }).items.some(ticket => ticket.id === 'tkt_ask'), false)
    const activity = result.ticket.activities.at(-1)
    assert.equal(activity.kind, 'dismiss')
    assert.equal(activity.detail, '不需要这次改动了')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('requestStop points an awaiting-answer Ticket at answer-or-dismiss instead of a dead end (D2-04)', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: panelConfig, tokens: panelTokens, error: undefined }),
    } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_ask: parkedAnswerTicket() }
      doc.ticketOrder = ['tkt_ask']
    })
    const result = await engine.requestStop('tkt_ask', { by: 'operator' })
    assert.match(result.invalid, /请先在详情页回答/)
    assert.match(result.invalid, /忽略/)
    assert.equal(engine.state.tickets.tkt_ask.status, 'awaiting-answer')
    assert.equal(engine.state.tickets.tkt_ask.pendingQuestion.question, '用哪个科目？')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('stop() closes the document: a stale run cannot write over the reloaded state (D2-05)', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: panelConfig, tokens: panelTokens, error: undefined }),
    } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_run: { id: 'tkt_run', title: '在跑', status: 'working', createdAt: hoursAgo(1), updatedAt: hoursAgo(1) } }
      doc.ticketOrder = ['tkt_run']
      doc.runs = [{ id: 'run_a', ticketId: 'tkt_run', status: 'running', startedAt: hoursAgo(1), leaseAt: hoursAgo(1) }]
    })
    const before = await readFile(join(stateDir, 'live-state.json'), 'utf8')
    assert.equal(engine.runStopRequested('tkt_run'), false)
    engine.stop()
    assert.equal(engine.disposed, true)
    assert.equal(engine.runStopRequested('tkt_run'), true)
    // The in-flight run would finish as dry-run; its persist must not reach the disk after the reload.
    await assert.rejects(engine.state.atomic((doc) => { doc.runs[0].status = 'dry-run' }), /closed/)
    const after = await readFile(join(stateDir, 'live-state.json'), 'utf8')
    assert.equal(after, before)
    assert.equal(engine.state.runs[0].status, 'running')
    // Starting the same engine again reopens the document.
    await engine.load()
    assert.equal(engine.disposed, false)
    assert.equal(engine.runStopRequested('tkt_run'), false)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('noteTicketProblem leaves an activity on the Ticket so an async failure stays observable (D2-03)', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: panelConfig, tokens: panelTokens, error: undefined }),
    } })
    await engine.load()
    await engine.state.atomic((doc) => {
      doc.tickets = { tkt_p: { id: 'tkt_p', title: '发布失败', status: 'ready', createdAt: hoursAgo(1), updatedAt: hoursAgo(1) } }
      doc.ticketOrder = ['tkt_p']
    })
    await engine.noteTicketProblem('tkt_p', '发布 MR 失败：mr_failed')
    const activity = engine.state.tickets.tkt_p.activities.at(-1)
    assert.equal(activity.kind, 'status')
    assert.equal(activity.detail, '发布 MR 失败：mr_failed')
    // Unknown Tickets are ignored rather than creating a phantom entry.
    await engine.noteTicketProblem('tkt_missing', 'x')
    assert.equal(engine.state.tickets.tkt_missing, undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('retired dispatch rules and mode are ignored, not reported (1.5.0)', async () => {
  const stateDir = await dir()
  try {
    // 1.5.0 removed the rule layer with its warning surface; an old live.json must load without a rules complaint.
    const config = { ...baseConfig, executor: { ...baseConfig.executor, dispatch: { mode: 'rules', rules: [
      { bot: 'ghost', workTypes: ['dev'] },
    ] } } }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: {} }),
    } })
    await engine.load()
    const view = await engine.botsView()
    assert.equal('ruleWarnings' in view, false)
    assert.deepEqual(view.bots.map(bot => bot.id).sort(), ['generalist', 'reviewer'])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a version-2 bot store remains untouched at start even when live.json has not been written yet (§5.3)', async () => {
  const stateDir = await dir()
  const legacy = '{"version":2,"bots":[{"id":"demo","name":"演示","description":"老文件","backend":"dsh","requires":["edit"],"tools":{"deny":["write"]},"prompt":{"role":"干活","must":["先读"]},"budget":{"timeoutMs":600000}}]}'
  try {
    await writeFile(join(stateDir, 'worker-bots.json'), legacy)
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: false, config: baseConfig, tokens: {} }),
    } })
    await engine.start()
    const saved = JSON.parse(await readFile(join(stateDir, 'worker-bots.json'), 'utf8'))
    assert.deepEqual(saved, JSON.parse(legacy))
    engine.stop()
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a repository bot file is reported as ignored, never loaded (§4.1/AC12)', async () => {
  const stateDir = await dir()
  const worktree = await mkdtemp(join(tmpdir(), 'superagent-wt-'))
  try {
    await writeFile(join(worktree, 'worker-bots.json'), '{"version":1,"bots":[]}')
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: {}, error: undefined }),
    } })
    const drift = engine.botDriftOf({ links: { worktree } })
    assert.equal(drift.ignored, true)
    assert.equal(drift.worktreeFile, join(worktree, 'worker-bots.json'))
    // The store the engine actually reads lives in the state dir; the repository copy is only reported.
    assert.equal(drift.storeFile, join(stateDir, 'worker-bots.json'))
    // No worktree (or no file in it) means nothing to warn about.
    assert.equal(engine.botDriftOf({}).ignored, false)
    assert.equal(engine.botDriftOf({ links: { worktree: stateDir } }).ignored, false)
  } finally {
    await rm(worktree, { recursive: true, force: true })
    await rm(stateDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Review batch 2: intake gaps, timer chains, ack after shutdown, dispatch rejection.
// ---------------------------------------------------------------------------

/** A sync client that behaves like the real one: the newest window by default, or the newest page inside a window. */
function windowedSyncClient(all) {
  const calls = { sync: [] }
  return {
    calls,
    async syncMessages(options) {
      calls.sync.push(options)
      const { fromSeq = 0, toSeq = 0, limit } = options
      const pool = all()
      const messages = (fromSeq || toSeq)
        ? pool.filter(message => message.messageSeq >= fromSeq && message.messageSeq <= toSeq).slice(-limit)
        : pool.slice(-limit)
      return { messages, identity: { bot_kind: 'user_bot' } }
    },
  }
}

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => syncedMessage(from + index))

test('sync intake reads the window a full batch jumped over instead of dropping it (review P1)', async () => {
  const stateDir = await dir()
  try {
    let messages = range(1, 10)
    const client = windowedSyncClient(() => messages)
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: syncConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    await engine.pollOnce({ dryRun: false }) // initialize at 10
    messages = range(1, 150) // 140 new messages, the newest window only shows 51..150
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.initialized.length, 0)
    assert.deepEqual(result.gaps, [])
    // initialize, newest window, then the explicit window that closes the hole
    assert.equal(client.calls.sync.length, 3)
    assert.equal(client.calls.sync[1].fromSeq, undefined)
    assert.equal(client.calls.sync[2].fromSeq, 11)
    assert.equal(client.calls.sync[2].toSeq, 50)
    // Every message newer than the cursor is read, not only the newest window.
    assert.equal(result.accepted.length, 140)
    assert.equal(engine.state.state.channelCursors['chat-1'], 150)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a gap too large for one backfill is reported, not silently skipped (review P1)', async () => {
  const stateDir = await dir()
  const logs = []
  try {
    let messages = range(1, 10)
    const client = windowedSyncClient(() => messages)
    const engine = new Engine({ stateDir, log: line => logs.push(line), deps: {
      loadConfig: () => ({ exists: true, config: syncConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    await engine.pollOnce({ dryRun: false })
    messages = range(1, 400) // 390 new: the newest window and one backfill page both fill up
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.gaps.length, 1)
    assert.deepEqual(result.gaps[0], { chatId: 'chat-1', from: 11, to: 200 })
    assert.equal(engine.lastStatus.gaps, 1)
    assert.ok(logs.some(line => /sync chat-1 gap 11-200/.test(line)), logs.join('\n'))
    // The cursor stops before the hole instead of jumping to the newest message: 11..200 were never evaluated, and
    // advancing past them would drop them forever (review P2). The next poll re-reads from 11.
    assert.equal(engine.state.state.channelCursors['chat-1'], 10)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a failed window read keeps the newest batch and reports the reason (review P1)', async () => {
  const stateDir = await dir()
  try {
    let messages = range(1, 10)
    const client = windowedSyncClient(() => messages)
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: syncConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    await engine.pollOnce({ dryRun: false })
    messages = range(1, 150)
    const original = client.syncMessages
    client.syncMessages = async options => {
      if (options.fromSeq) throw new Error('range unsupported')
      return original(options)
    }
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.gaps.length, 1)
    assert.match(result.gaps[0].reason, /range read failed: range unsupported/)
    assert.equal(result.accepted.length, 100) // the newest window is still processed
    // The unread range stays unread: the cursor holds at 10 so the next poll retries the range read.
    assert.equal(engine.state.state.channelCursors['chat-1'], 10)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a message that fails evaluation holds the cursor at the hole instead of dropping it (review P2)', async () => {
  const stateDir = await dir()
  try {
    let messages = range(1, 10)
    const client = windowedSyncClient(() => messages)
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: syncConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    await engine.pollOnce({ dryRun: false })
    messages = range(1, 100)
    const original = engine.evaluateForIntake.bind(engine)
    engine.evaluateForIntake = async (candidate, ...rest) => {
      if (candidate.text === syncedMessage(55).text) throw new Error('judge exploded')
      return original(candidate, ...rest)
    }
    const result = await engine.pollOnce({ dryRun: false })
    assert.equal(result.failed.length, 1)
    assert.equal(result.failed[0].seq, 55)
    // 11..54 were evaluated; 55 failed, so the cursor stops at 54 and the next poll re-reads 55 onwards.
    assert.equal(engine.state.state.channelCursors['chat-1'], 54)
    engine.evaluateForIntake = original
    const retried = await engine.pollOnce({ dryRun: false })
    assert.deepEqual(retried.failed, undefined)
    assert.equal(engine.state.state.channelCursors['chat-1'], 100)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a poll chain retired by a settings save stops rescheduling (review P1)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stateDir = await dir()
  try {
    let polls = 0
    const config = { ...syncConfig, pollSeconds: 2 }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeSyncClient(() => []),
    } })
    await engine.load()
    engine.started = true // `load()` does not start polling; the chain only reschedules while the engine runs
    engine.pollOnce = async () => { polls += 1 }
    const settle = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve() }
    await engine.schedule() // chain 1 arms at +1000ms
    t.mock.timers.tick(1000) // chain 1 runs; it is in flight when the save arrives
    await engine.schedule() // refresh() → new chain, the running one must retire
    await settle()
    t.mock.timers.tick(2000) // only the surviving chain's next hop exists (its reschedule is pollSeconds)
    await settle()
    t.mock.timers.tick(2000)
    await settle()
    // One chain: the save itself does not count, and every interval after it adds exactly one poll.
    assert.equal(polls, 3)
    engine.stop()
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('events are not acked once the engine stopped persisting (review P1)', async () => {
  const stateDir = await dir()
  const logs = []
  try {
    const client = fakeClient([groupEvent({ eventId: 301 }), groupEvent({ eventId: 302, messageId: 9002 })])
    const engine = new Engine({ stateDir, log: line => logs.push(line), deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    // `stop()` closes the state first, so a poll that is already in flight can no longer persist its cursor.
    engine.state.close()
    const result = await engine.pollEvents(engine.readConfig(), { dryRun: false })
    assert.equal(result.acked, 0)
    assert.deepEqual(client.calls.ack, [])
    assert.ok(logs.some(line => /ack skipped: engine stopped before 2 recorded events/.test(line)), logs.join('\n'))
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('an event whose id outruns the numeric cursor is not handled twice (P2)', async () => {
  const stateDir = await dir()
  try {
    const config = { ...baseConfig, enabled: true, octo: { ...baseConfig.octo, watchChatIds: ['chat-1'] } }
    // A UUID event id can never advance a numeric cursor, so the same event comes back on the next poll.
    const client = fakeClient([groupEvent({ eventId: 'evt-6f1c-uuid', messageId: 9901 })])
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    const first = await engine.pollEvents(engine.readConfig(), { dryRun: false })
    const signalsAfterFirst = engine.signals.all().length
    const second = await engine.pollEvents(engine.readConfig(), { dryRun: false })
    assert.ok(second.skipped.some(item => item.reason === 'already-handled'), JSON.stringify(second.skipped))
    assert.equal(engine.signals.all().length, signalsAfterFirst)
    // The ids are remembered, but only a bounded window of them.
    assert.ok(engine.state.state.handledEvents.includes('evt-6f1c-uuid'))
    assert.ok(engine.state.state.handledEvents.length <= 500)
    assert.ok(first.accepted.length + first.ignored.length >= 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('setting automation merges onto the document, not a snapshot a schedule tick already moved (P2)', async () => {
  const { engine, stateDir } = await seededPanelEngine()
  try {
    engine.state.tickets.tkt_wait.automation = { mode: 'heartbeat', enabled: false, intervalMinutes: 15 }
    // A schedule tick lands between the caller's read and the write it queues: the merge has to see 45, not 15.
    void engine.state.atomic(doc => {
      doc.tickets.tkt_wait.automation = { mode: 'heartbeat', enabled: false, intervalMinutes: 45 }
    })
    const result = await engine.setTicketAutomation('tkt_wait', { enabled: true })
    assert.equal(result.invalid, undefined, JSON.stringify(result))
    assert.equal(result.automation.mode, 'heartbeat')
    assert.equal(result.automation.enabled, true)
    assert.equal(result.automation.intervalMinutes, 45)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a rejected auto-run batch is logged instead of becoming an unhandled rejection (review P1)', async () => {
  const stateDir = await dir()
  const logs = []
  try {
    const config = { ...baseConfig, enabled: true, executor: { enabled: true, autoRun: true, allowPush: true,
      gates: [], timeoutMs: 60_000, gateTimeoutMs: 60_000 },
      octo: { ...baseConfig.octo, intake: 'sync', allowSenderIds: ['user-1'], backfill: true } }
    const client = { syncMessages: async () => ({ messages: [syncedMessage(301)], identity: { bot_kind: 'user_bot' } }) }
    const engine = new Engine({ stateDir, log: line => logs.push(line), deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    engine.autoExecute = async () => { throw new Error('executor import exploded') }
    await engine.pollOnce({ dryRun: false })
    assert.ok(engine.dispatchQueue) // always a handled promise, never a bare rejection
    await engine.dispatchQueue // resolves: the rejection became a log line
    assert.ok(logs.some(line => /auto-run batch failed: executor import exploded/.test(line)), logs.join('\n'))
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------------------
// Review batch 7 (1.1.9): signal/ticket ledger edge cases.
// ---------------------------------------------------------------------------

test('a re-polled message whose signal is already processed never builds a second Ticket (review P1)', async () => {
  const stateDir = await dir()
  try {
    let messages = [syncedMessage(101)]
    const client = fakeSyncClient(() => messages)
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: syncConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    await engine.pollOnce({ dryRun: false }) // initialize the chat at 101
    const original = engine.evaluateForIntake.bind(engine)
    engine.evaluateForIntake = async (candidate, ...rest) => {
      if (candidate.seq === 102) throw new Error('judge exploded')
      return original(candidate, ...rest)
    }
    messages = [syncedMessage(101), syncedMessage(102), syncedMessage(103)]
    const first = await engine.pollOnce({ dryRun: false })
    // 102 failed, so the cursor rolls back to 101 — 103 was already processed and must be skipped, not re-judged.
    assert.deepEqual(first.failed.map(item => item.seq), [102])
    assert.equal(Object.keys(engine.state.tickets).length, 1)
    const second = await engine.pollOnce({ dryRun: false })
    assert.ok(second.skipped.some(item => item.reason === 'already-processed' && item.seq === 103))
    assert.equal(Object.keys(engine.state.tickets).length, 1)
    assert.equal(Object.keys(engine.state.decisions).length, 1)
    // The signal was processed once: a re-poll must not bump its attempts or overwrite the decision link.
    const signal = engine.signals.byExternalId('octo', 'chat-1:8103')
    assert.equal(signal.status, 'processed')
    assert.equal(signal.attempts, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a poison event freezes the cursor at the failure point, not before the batch (review P3)', async () => {
  const stateDir = await dir()
  try {
    const client = fakeClient([groupEvent({ eventId: 301 }), groupEvent({ eventId: 302, messageId: 9002 }),
      groupEvent({ eventId: 303, messageId: 9003 })])
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => client,
    } })
    await engine.load()
    const original = engine.evaluateForIntake.bind(engine)
    engine.evaluateForIntake = async (candidate, ...rest) => {
      if (candidate.messageId === 9002) throw new Error('judge exploded')
      return original(candidate, ...rest)
    }
    const result = await engine.pollOnce({ dryRun: false })
    // 301 succeeded before the failure: keeping the cursor at 0 re-read it (and re-judged it) on every poll.
    assert.equal(result.nextCursor, 301)
    assert.equal(engine.state.cursor, 301)
    // The failure is still not acked; the healthy event after it is handled and acked.
    assert.equal(client.calls.ack.includes(302), false)
    assert.equal(client.calls.ack.includes(303), true)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('stop() closes every ledger, so a late write cannot overwrite the next engine snapshot (review P2)', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
    } })
    await engine.load()
    const signal = await engine.recordSignal({ channelId: 'chat-1', fromUid: 'user-1', contentType: 1,
      text: '修复：停引擎后迟到写入', messageId: 'msg-stop', channelType: 2 }, 'sync', {})
    const readFileIfAny = async file => readFile(file, 'utf8')
    const before = await readFileIfAny(engine.signals.file)
    engine.stop()
    for (const store of [engine.inbox, engine.signals, engine.operations, engine.acceptance]) {
      assert.equal(store.closed, true)
    }
    // A worker finishing after stop() still calls markSignal/persist: those writes must reject, not serialize over
    // the file a fresh engine is about to own.
    await assert.rejects(engine.markSignal(signal, { status: 'ignored' }), /closed/)
    assert.equal(await readFileIfAny(engine.signals.file), before)
    assert.equal(engine.signals.get(signal.id).status, 'pending')
    // The poll loop refuses to run on a stopped engine instead of writing into closed stores.
    assert.equal((await engine.pollOnce({ dryRun: false })).error, 'engine is stopped')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a scheduled dispatch that never started gives the persisted attempt back (review P2)', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: panelConfig, tokens: panelTokens, error: undefined }),
      executeTicket: async () => { throw new Error('ticket tkt_sched is already working') },
    } })
    await engine.load()
    const seeded = await seedScheduledTicket(engine)
    assert.equal(seeded.automation.executions, 0)
    const dispatched = await engine.tickSchedules()
    await engine.scheduleDispatchQueue
    assert.deepEqual(dispatched.dispatched, ['tkt_sched'])
    const automation = engine.state.tickets.tkt_sched.automation
    // Nothing ran, so the quota and the clock are back to the pre-attempt values and the dead activity row is gone.
    assert.equal(automation.executions, 0)
    // The clock is back to the due time it was dispatched from, so the next tick still sees it as due.
    assert.equal(automation.nextAt, seeded.automation.nextAt)
    assert.equal(automation.lastRunAt, undefined)
    assert.equal(engine.state.tickets.tkt_sched.activities?.length ?? 0, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('two labels added in the same tick both survive on the signal (review P3)', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
    } })
    await engine.load()
    const signal = await engine.recordSignal({ channelId: 'chat-1', fromUid: 'user-1', contentType: 1,
      text: '修复：并发标注', messageId: 'msg-label', channelType: 2 }, 'sync', {})
    await Promise.all([
      engine.labelSignal(signal.id, { label: 'correct' }),
      engine.labelSignal(signal.id, { label: 'cleared' }),
    ])
    // Reading `labels` outside the log's critical section lost one of the two appends.
    assert.deepEqual(engine.signals.get(signal.id).labels.map(entry => entry.label).sort(), ['cleared', 'correct'])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a replay that crashed after absorbing its Decision heals the signal status (review P3)', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...signalConfig(), enabled: false }, tokens: { octo: 'tok' }, error: undefined }),
    } })
    await engine.load()
    const signal = await engine.recordSignal({ channelId: 'chat-1', fromUid: 'user-1', contentType: 1,
      text: '修复：重放崩溃窗口', messageId: 'msg-heal', channelType: 2, skip: 'senderNotAllowed' }, 'sync', {})
    const first = await engine.replaySignal(signal.id)
    assert.equal(first.decision.kind, 'accept')
    // The old order marked the signal after the atomic absorb, so a crash in between left `ignored` next to a replay
    // Decision; the retry has to finish that write instead of returning the Decision and leaving the signal stuck.
    await engine.markSignal(engine.signals.get(signal.id), { status: 'ignored' })
    const healed = await engine.replaySignal(signal.id)
    assert.equal(healed.decision.id, first.decision.id)
    assert.equal(engine.signals.get(signal.id).status, 'processed')
    assert.equal(engine.signals.get(signal.id).decisionId, first.decision.id)
    assert.equal(Object.keys(engine.state.tickets).length, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('acceptance cleanup follows the repository featurePrefix instead of a hardcoded feature/ (review P3)', async () => {
  const stateDir = await dir()
  try {
    const remoteCalls = []
    const config = { ...baseConfig, defaultRepo: 'web-app', repos: [{ id: 'web-app', name: 'web-app', repo: '/tmp/repo',
      baseBranch: 'dev', featurePrefix: 'feat/', worktreeRoot: '/tmp/wt', verifyMode: 'manual', acceptance: 'merged',
      gitlab: { ...baseConfig.gitlab } }] }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
      removeWorktree: async () => ({ worktreeRemoved: true, branchRemoved: true, branchKept: false }),
      deleteRemoteBranch: async args => { remoteCalls.push(args); return { deleted: true } },
    } })
    await engine.load()
    await engine.state.atomic(doc => {
      doc.tickets = {
        tkt_prefixed: { id: 'tkt_prefixed', title: 't', status: 'merged', repoId: 'web-app',
          links: { branch: 'feat/tkt_prefixed', worktree: '/tmp/wt/tkt_prefixed', verification: { merged: true } } },
        tkt_foreign: { id: 'tkt_foreign', title: 't', status: 'merged', repoId: 'web-app',
          links: { branch: 'feature/tkt_foreign', worktree: '/tmp/wt/tkt_foreign', verification: { merged: true } } },
      }
    })
    await engine.acceptTicket({ ticketId: 'tkt_prefixed', ok: true })
    assert.deepEqual(remoteCalls, [{ repo: '/tmp/repo', branch: 'feat/tkt_prefixed', timeoutMs: 120_000 }])
    // A branch that merely starts with `feature/` is not this Ticket's branch on a repository using another prefix.
    await engine.acceptTicket({ ticketId: 'tkt_foreign', ok: true })
    assert.equal(remoteCalls.length, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('ticketDiff answers from the frozen candidate the run verified, not from a worktree that moved (AC-SDLC-039)', async () => {
  const stateDir = await dir()
  const worktree = await mkdtemp(join(tmpdir(), 'superagent-candidate-diff-'))
  const git = (...args) => promisify(execFile)('git', args, { cwd: worktree }).then(result => String(result.stdout).trim())
  try {
    await git('init', '-q')
    await git('config', 'user.email', 'superagent@example.test')
    await git('config', 'user.name', 'superagent')
    await writeFile(join(worktree, 'a.js'), 'export const answer = 1\n')
    await git('add', '-A')
    await git('commit', '-q', '-m', 'base')
    const baseSha = await git('rev-parse', 'HEAD')
    // The reviewer's candidate...
    await writeFile(join(worktree, 'a.js'), 'export const answer = 2\n')
    const candidate = await freezeCandidate({ cwd: worktree, baseSha, ticketId: 'tkt_cand' })
    // ...and a worktree edited afterwards: the diff must still read the candidate.
    await writeFile(join(worktree, 'a.js'), 'export const answer = 99\n')
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
    } })
    await engine.load()
    engine.state.state.tickets = { tkt_cand: { id: 'tkt_cand', status: 'failed', links: { worktree } } }
    engine.state.state.runs = [{ id: 'run_cand', ticketId: 'tkt_cand', status: 'failed', worktree,
      baseSha, candidate }]
    const diff = await engine.ticketDiff('tkt_cand')
    assert.equal(diff.available, true)
    assert.equal(diff.source, 'candidate')
    assert.equal(diff.candidate, candidate.id)
    assert.equal(diff.candidateCommit, candidate.commit)
    assert.match(diff.diff, /\+export const answer = 2/)
    assert.doesNotMatch(diff.diff, /answer = 99/)
    assert.deepEqual(diff.files.map(item => item.path), ['a.js'])
    assert.deepEqual(await engine.ticketDiff('tkt_cand', { runId: 'run_cand', candidateId: candidate.id }), diff)

    // An exact historical lookup must still resolve a Run outside the current 50-row list.
    await engine.operations.saveAll([
      engine.state.runs[0],
      ...Array.from({ length: 50 }, (_, index) => ({ id: `run_new_${index}`, ticketId: 'tkt_cand', worktree,
        startedAt: '2026-12-01T00:00:00Z' })),
      { id: 'run_other_ticket', ticketId: 'tkt_other', worktree, baseSha, candidate },
    ])
    engine.state.state.runs = []
    assert.deepEqual(await engine.ticketDiff('tkt_cand', { runId: 'run_cand', candidateId: candidate.id }), diff)
    const mismatch = await engine.ticketDiff('tkt_cand', { runId: 'run_cand', candidateId: 'cand_other' })
    assert.equal(mismatch.available, false)
    assert.equal(mismatch.reason, 'candidate-mismatch')
    assert.equal(mismatch.candidate, candidate.id)
    assert.equal(mismatch.diff, undefined)

    for (const runId of ['run_missing', 'run_other_ticket', '']) {
      assert.deepEqual(await engine.ticketDiff('tkt_cand', { runId }),
        { ticketId: 'tkt_cand', runId, available: false, reason: 'run-not-found' })
    }
  } finally {
    await rm(worktree, { recursive: true, force: true })
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('ticketDiff never substitutes a live or saved patch for missing or empty candidate evidence', async () => {
  const stateDir = await dir()
  const worktree = await mkdtemp(join(tmpdir(), 'superagent-candidate-unavailable-'))
  const git = (...args) => promisify(execFile)('git', args, { cwd: worktree }).then(result => String(result.stdout).trim())
  try {
    await git('init', '-q')
    await git('config', 'user.email', 'superagent@example.test')
    await git('config', 'user.name', 'superagent')
    const missingCommit = 'a'.repeat(40)
    await writeFile(join(worktree, missingCommit), 'base\n')
    await git('add', '-A')
    await git('commit', '-q', '-m', 'base')
    const baseSha = await git('rev-parse', 'HEAD')
    const empty = await freezeCandidate({ cwd: worktree, baseSha, ticketId: 'tkt_history' })
    await writeFile(join(worktree, 'large.txt'), 'large candidate line\n'.repeat(12_000))
    const large = await freezeCandidate({ cwd: worktree, baseSha, ticketId: 'tkt_history' })
    // Git must not interpret a missing revision as the name of this changed file.
    await writeFile(join(worktree, missingCommit), 'live edit\n')

    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
    } })
    await engine.load()
    engine.state.state.tickets = {
      tkt_history: { id: 'tkt_history', links: { worktree } },
      tkt_plain: { id: 'tkt_plain', links: { worktree } },
    }
    const missing = { ...empty, id: 'cand_missing', commit: missingCommit }
    const incomplete = { id: 'cand_incomplete', baseSha }
    await engine.operations.saveAll([
      { id: 'run_missing_candidate', ticketId: 'tkt_history', worktree, baseSha, candidate: missing,
        startedAt: '2026-12-02T00:00:00Z' },
      { id: 'run_incomplete', ticketId: 'tkt_history', worktree, baseSha, candidate: incomplete },
      { id: 'run_empty', ticketId: 'tkt_history', worktree, baseSha, candidate: empty },
      { id: 'run_large', ticketId: 'tkt_history', worktree, baseSha, candidate: large },
      { id: 'run_plain', ticketId: 'tkt_plain', worktree, baseSha },
    ])
    await mkdir(join(stateDir, 'patches'))
    const saved = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1,2 @@\n keep\n+saved edit\n'
    await writeFile(engine.patchFileOf('tkt_history'), saved)
    await writeFile(engine.patchFileOf('tkt_plain'), saved)

    for (const [options, runId, candidate, reason] of [
      [{}, 'run_missing_candidate', missing, 'candidate-unavailable'],
      [{ runId: 'run_missing_candidate' }, 'run_missing_candidate', missing, 'candidate-unavailable'],
      [{ runId: 'run_incomplete' }, 'run_incomplete', incomplete, 'candidate-unavailable'],
      [{ runId: 'run_empty' }, 'run_empty', empty, 'empty-patch'],
    ]) {
      const result = await engine.ticketDiff('tkt_history', options)
      assert.equal(result.runId, runId)
      assert.equal(result.available, false)
      assert.equal(result.reason, reason)
      assert.equal(result.candidate, candidate.id)
      assert.equal(result.candidateCommit, candidate.commit)
      assert.equal(result.diff, undefined)
    }

    const largeDiff = await engine.ticketDiff('tkt_history', { runId: 'run_large' })
    assert.equal(largeDiff.available, true)
    assert.equal(largeDiff.truncated, true)
    const clippedPath = await engine.ticketDiff('tkt_history', { runId: 'run_large', path: missingCommit })
    assert.equal(clippedPath.available, false)
    assert.equal(clippedPath.truncated, true)
    assert.equal(clippedPath.candidate, large.id)

    assert.deepEqual(await engine.ticketDiff('tkt_plain', { runId: 'run_plain' }), {
      ticketId: 'tkt_plain', runId: 'run_plain', available: false, reason: 'no-frozen-candidate',
    })
    assert.equal((await engine.ticketDiff('tkt_plain', { candidateId: empty.id })).reason, 'candidate-mismatch')
    assert.match((await engine.ticketDiff('tkt_plain')).diff, /\+live edit/)
    await rm(worktree, { recursive: true, force: true })
    assert.equal((await engine.ticketDiff('tkt_history')).reason, 'candidate-unavailable')
    const plain = await engine.ticketDiff('tkt_plain')
    assert.equal(plain.source, 'saved-patch')
    assert.match(plain.diff, /\+saved edit/)
  } finally {
    await rm(worktree, { recursive: true, force: true })
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('ticketDiff falls back to the patch frozen at delivery once the worktree is gone', async () => {
  const stateDir = await dir()
  try {
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: baseConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
    } })
    await engine.load()
    // A delivered+accepted Ticket keeps its links but no longer has a worktree: nothing left to read with git.
    engine.state.state.tickets = { tkt_saved: { id: 'tkt_saved', status: 'merged', links: { worktree: join(stateDir, 'gone') } } }
    engine.state.state.runs = []

    const before = await engine.ticketDiff('tkt_saved')
    assert.equal(before.available, false)
    assert.equal(before.reason, 'no-worktree')

    const file = engine.patchFileOf('tkt_saved')
    assert.equal(file, join(stateDir, 'patches', 'tkt_saved.patch'))
    await mkdir(join(stateDir, 'patches'), { recursive: true })
    await writeFile(file, 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1,2 @@\n keep\n+added\n')

    const after = await engine.ticketDiff('tkt_saved')
    assert.equal(after.available, true)
    assert.equal(after.source, 'saved-patch')
    assert.deepEqual(after.files.map(item => [item.path, item.additions]), [['a.js', 1]])
    assert.ok(after.diff.includes('+added'))

    // Per-file requests and unknown Tickets keep their answers.
    assert.deepEqual((await engine.ticketDiff('tkt_saved', { path: 'a.js' })).files.map(item => item.path), ['a.js'])
    assert.equal(await engine.ticketDiff('nope'), undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('AC-033：metricsView 归并工作流人工决定，并按目标累计等待（等待不算人工劳动）', async () => {
  const stateDir = await dir()
  try {
    const { WorkflowStore } = await import('./workflow-store.js')
    const ledger = new WorkflowStore({ stateDir, goalId: 'G-1' })
    await ledger.load()
    await ledger.claim('metrics-test')
    await ledger.atomic(state => {
      state.contract = { revision: 2, target: 'b', environment: 'uat', confirmedAt: '2026-12-09T00:00:00Z', acs: [] }
      state.nodes = [{ id: 'review', status: 'running', waitingSince: null, lastError: null }]
      return state
    })
    await ledger.appendRecord({ id: 'dec_1', kind: 'decision', decision: 'confirm', contractRevision: 1,
      target: 'a', actor: { kind: 'human', id: 'u1' }, at: new Date(Date.now() - 2000).toISOString() })
    await ledger.appendRecord({ id: 'dec_2', kind: 'decision', decision: 'confirm', contractRevision: 2,
      target: 'b', actor: { kind: 'human', id: 'u1' }, at: new Date(Date.now() - 1000).toISOString() })
    await ledger.appendRecord({ id: 'dec_3', kind: 'decision', decision: 'node-assign', contractRevision: 2,
      target: 'b', actor: { kind: 'human', id: 'u2' }, at: new Date().toISOString() })
    await ledger.patchNode('review', { status: 'waiting-external', lastError: { reason: 'CI 还没绿' } })
    await ledger.atomic(state => {
      state.nodes[0].waitingSince = new Date(Date.now() - 5000).toISOString()
      return state
    })
    const goals = { workflowStores: new Map([['G-1', ledger]]) }
    const metrics = Engine.prototype.metricsView.call({ state: { tickets: {} }, goals }, { window: 'all' })
    assert.equal(metrics.human.workflow.events.total, 3, 'decision 记录进入人工事件')
    assert.equal(metrics.human.workflow.decisions.byDecision.confirm, 2)
    assert.equal(metrics.human.workflow.events.byKind['workflow-confirm'], 2)
    assert.equal(metrics.human.events.byKind['workflow-node-assign'], 1)
    assert.equal(metrics.human.workflow.waits.count, 1, '当前等待区间也要计入')
    assert.ok(metrics.human.workflow.waits.totalMs >= 5000)
    assert.equal(metrics.human.workflow.byGoal[0].goalId, 'G-1')
    assert.deepEqual(metrics.human.workflow.byGoal[0].participants, ['u1', 'u2'])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('R06：冷启动后 metricsView 仍能读到已完成目标的工作流决定（AC-033）', async () => {
  const stateDir = await dir()
  try {
    const { WorkflowStore } = await import('./workflow-store.js')
    const ledger = new WorkflowStore({ stateDir, goalId: 'G-1' })
    await ledger.load()
    await ledger.claim('seed')
    await ledger.appendRecord({ id: 'dec_1', kind: 'decision', decision: 'confirm', contractRevision: 1,
      target: 'a', actor: { kind: 'human', id: 'u1' }, at: new Date().toISOString() })
    // 另一个实例冷启动：目标已完成、tick 不会再碰它，但指标仍要读到磁盘上的决定。
    const { GoalStore } = await import('./goals.js')
    const store = new GoalStore({ stateDir })
    await store.load()
    const metrics = Engine.prototype.metricsView.call({ state: { tickets: {} }, goals: store }, { window: 'all' })
    assert.equal(metrics.human.workflow.decisions.byDecision.confirm, 1)
    assert.equal(metrics.human.workflow.byGoal[0].goalId, 'G-1')
    assert.deepEqual(metrics.human.workflow.byGoal[0].participants, ['u1'])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('retryTick resumes a retryable ticket on its newest failed run instead of waiting for a person', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const retryConfig = { ...baseConfig, executor: { ...baseConfig.executor, enabled: true, autoRetry: true, autoRetryMax: 2 } }
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: retryConfig, tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
      executeTicket: async options => { calls.push(options); return { status: 'done' } },
    } })
    await engine.load()
    engine.state.state.tickets = { tkt_retry: { id: 'tkt_retry', title: 'x', status: 'ready', links: {}, assignments: [],
      autoRetry: { attempts: 1, max: 2 } } }
    engine.state.state.runs = [{ id: 'run_failed', ticketId: 'tkt_retry', status: 'failed', stopReason: 'timeout' }]
    const first = await engine.retryTick()
    assert.deepEqual(first.dispatched, ['tkt_retry'])
    // A tick that lands while the retry is being dispatched must not dispatch it a second time.
    assert.equal(engine.retryPending.has('tkt_retry'), true)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].trigger, 'auto')
    assert.equal(calls[0].resumeFrom.id, 'run_failed')
    assert.equal(engine.retryPending.has('tkt_retry'), false)
    // The retry budget is consumed at dispatch time, so this Ticket cannot be dispatched again (max 2).
    assert.equal(engine.state.tickets.tkt_retry.autoRetry.attempts, 2)
    assert.equal((await engine.retryTick()).dispatched.length, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('repairTick repairs a conflicted auto-merge by dispatching one merge-repair run per budget', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true,
        config: { ...baseConfig, executor: { ...baseConfig.executor, enabled: true, allowMerge: true } },
        tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
      executeTicket: async options => { calls.push(options); return { status: 'done' } },
    } })
    await engine.load()
    engine.state.state.tickets = { tkt_conflict: { id: 'tkt_conflict', title: 'x', status: 'merge-blocked',
      links: { autoMerge: { state: 'failed', reason: 'conflict', iid: 7 } }, assignments: [] } }
    const first = await engine.repairTick()
    assert.deepEqual(first.dispatched, ['tkt_conflict'])
    // A tick that lands while the repair is being dispatched must not dispatch it a second time.
    assert.equal(engine.repairPending.has('tkt_conflict'), true)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].trigger, 'merge-repair')
    assert.equal(calls[0].dryRun, false)
    assert.equal(engine.repairPending.has('tkt_conflict'), false)
    // The budget is consumed at dispatch time: the second run still fits, the third does not (limit 2).
    assert.equal(engine.state.tickets.tkt_conflict.autoRepair.attempts, 1)
    assert.deepEqual((await engine.repairTick()).dispatched, ['tkt_conflict'])
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(engine.state.tickets.tkt_conflict.autoRepair.attempts, 2)
    assert.deepEqual((await engine.repairTick()).dispatched, [])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('repairTick only touches conflicting auto-merges on the unattended path', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true,
        config: { ...baseConfig, executor: { ...baseConfig.executor, enabled: true, allowMerge: true } },
        tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
      executeTicket: async options => { calls.push(options); return { status: 'done' } },
    } })
    await engine.load()
    engine.state.state.tickets = {
      tkt_policy: { id: 'tkt_policy', title: 'x', status: 'merge-blocked',
        links: { autoMerge: { state: 'failed', reason: 'policy', iid: 7 } }, assignments: [] },
      tkt_open: { id: 'tkt_open', title: 'x', status: 'mr-open',
        links: { autoMerge: { state: 'failed', reason: 'conflict', iid: 8 } }, assignments: [] },
      tkt_stopped: { id: 'tkt_stopped', title: 'x', status: 'merge-blocked', stop: { at: 'now' },
        links: { autoMerge: { state: 'failed', reason: 'conflict', iid: 9 } }, assignments: [] },
    }
    assert.deepEqual((await engine.repairTick()).dispatched, [])
    assert.equal(calls.length, 0)
    // Without allowMerge the merge stops at the PR; repair is not part of that path.
    const mergeOff = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true,
        config: { ...baseConfig, executor: { ...baseConfig.executor, enabled: true, allowMerge: false } },
        tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
      executeTicket: async options => { calls.push(options); return { status: 'done' } },
    } })
    await mergeOff.load()
    mergeOff.state.state.tickets = { tkt_conflict: { id: 'tkt_conflict', title: 'x', status: 'merge-blocked',
      links: { autoMerge: { state: 'failed', reason: 'conflict', iid: 7 } }, assignments: [] } }
    assert.deepEqual((await mergeOff.repairTick()).dispatched, [])
    assert.equal(calls.length, 0)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('repairTick dispatches GitLab blocked/conflict merges and ignores other blockers', async () => {
  const stateDir = await dir()
  try {
    const calls = []
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true,
        config: { ...baseConfig, executor: { ...baseConfig.executor, enabled: true, allowMerge: true } },
        tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
      executeTicket: async options => { calls.push(options); return { status: 'done' } },
    } })
    await engine.load()
    engine.state.state.tickets = {
      tkt_gitlab_conflict: { id: 'tkt_gitlab_conflict', title: 'x', status: 'merge-blocked',
        links: { autoMerge: { state: 'blocked', reason: 'conflict', iid: 11 } }, assignments: [] },
      tkt_gitlab_policy: { id: 'tkt_gitlab_policy', title: 'x', status: 'merge-blocked',
        links: { autoMerge: { state: 'blocked', reason: 'policy', iid: 12 } }, assignments: [] },
      tkt_gitlab_transient: { id: 'tkt_gitlab_transient', title: 'x', status: 'merge-blocked',
        links: { autoMerge: { state: 'blocked', reason: 'transient', iid: 13 } }, assignments: [] },
    }
    const first = await engine.repairTick()
    assert.deepEqual(first.dispatched, ['tkt_gitlab_conflict'])
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].ticketId, 'tkt_gitlab_conflict')
    assert.equal(calls[0].trigger, 'merge-repair')
    assert.equal(engine.state.tickets.tkt_gitlab_conflict.autoRepair.attempts, 1)
    assert.equal(engine.state.tickets.tkt_gitlab_policy.autoRepair, undefined)
    assert.equal(engine.state.tickets.tkt_gitlab_transient.autoRepair, undefined)
    // Budget, stop and pause guards still apply to the GitLab path.
    assert.deepEqual((await engine.repairTick()).dispatched, ['tkt_gitlab_conflict'])
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(engine.state.tickets.tkt_gitlab_conflict.autoRepair.attempts, 2)
    assert.deepEqual((await engine.repairTick()).dispatched, [])
    const stopped = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true,
        config: { ...baseConfig, executor: { ...baseConfig.executor, enabled: true, allowMerge: true } },
        tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
      executeTicket: async options => { calls.push(options); return { status: 'done' } },
    } })
    await stopped.load()
    stopped.state.state.tickets = { tkt_gitlab_stopped: { id: 'tkt_gitlab_stopped', title: 'x',
      status: 'merge-blocked', stop: { at: 'now' },
      links: { autoMerge: { state: 'blocked', reason: 'conflict', iid: 14 } }, assignments: [] } }
    assert.deepEqual((await stopped.repairTick()).dispatched, [])
    const paused = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true,
        config: { ...baseConfig, paused: true,
          executor: { ...baseConfig.executor, enabled: true, allowMerge: true } },
        tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
      executeTicket: async options => { calls.push(options); return { status: 'done' } },
    } })
    await paused.load()
    paused.state.state.tickets = { tkt_gitlab_paused: { id: 'tkt_gitlab_paused', title: 'x',
      status: 'merge-blocked',
      links: { autoMerge: { state: 'blocked', reason: 'conflict', iid: 15 } }, assignments: [] } }
    assert.deepEqual((await paused.repairTick()).dispatched, [])
    assert.equal(calls.length, 2)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('retryTick dispatches nothing when autoRetry is off, the engine is paused or the ticket is stopped', async () => {
  const stateDir = await dir()
  try {
    const cases = [{ autoRetry: false }, { autoRetry: true, paused: true }]
    for (const patch of cases) {
      const calls = []
      const config = { ...baseConfig, ...(patch.paused ? { paused: true } : {}),
        executor: { ...baseConfig.executor, enabled: true, autoRetry: patch.autoRetry } }
      const engine = new Engine({ stateDir, log: () => {}, deps: {
        loadConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
        createClient: async () => fakeClient([]),
        executeTicket: async options => { calls.push(options); return { status: 'done' } },
      } })
      await engine.load()
      engine.state.state.tickets = { tkt_retry: { id: 'tkt_retry', title: 'x', status: 'ready', links: {}, assignments: [],
        autoRetry: { attempts: 1, max: 2 } } }
      const result = await engine.retryTick()
      assert.deepEqual(result.dispatched, [], JSON.stringify(patch))
      assert.equal(calls.length, 0)
    }
    // A stopped ticket is never resumed by the scheduler.
    const engine = new Engine({ stateDir, log: () => {}, deps: {
      loadConfig: () => ({ exists: true, config: { ...baseConfig, executor: { ...baseConfig.executor, enabled: true, autoRetry: true } },
        tokens: { octo: 'tok' }, error: undefined }),
      createClient: async () => fakeClient([]),
      executeTicket: async () => { throw new Error('must not run') },
    } })
    await engine.load()
    engine.state.state.tickets = { tkt_retry: { id: 'tkt_retry', title: 'x', status: 'ready', stop: { at: 'now' },
      links: {}, assignments: [], autoRetry: { attempts: 1, max: 2 } } }
    assert.deepEqual((await engine.retryTick()).dispatched, [])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('AC-CONFIG-PREVIEW-02 status, restore preview and restore use the same active Run count', async () => {
  const stateDir = await dir()
  try {
    const live = {
      ...baseConfig,
      executor: { enabled: true, maxConcurrent: 2, routing: { defaultBackend: 'dsh' }, workers: { dsh: { enabled: true } } },
      repos: [{ id: 'ebs', name: 'ebs', kind: 'web', repo: '/tmp/repo', baseBranch: 'develop',
        gitlab: { project: 'g/p', targetBranch: 'develop' },
        workflow: { coordination: { enabled: false }, nodeRoles: {}, stageRoles: {} } }],
    }
    await writeFile(join(stateDir, 'live.json'), JSON.stringify(live))
    const engine = new Engine({ stateDir, log: () => {} })
    await engine.load()
    engine.state.runs.push({ id: 'run_active', ticketId: 'tkt_x', status: 'running', startedAt: new Date().toISOString() })
    engine.state.runs.push({ id: 'run_done', ticketId: 'tkt_y', status: 'done', finishedAt: new Date().toISOString() })
    const status = engine.status()
    assert.equal(status.load.activeRuns, 1)
    assert.equal(status.load.running, 0)

    const saved = await updateLiveConfig(stateDir, {
      'executor.maxConcurrent': 4,
      'repos.ebs.workflow.nodeRoles': { implement: 'oracle-dev' },
    }, { context: { running: 1 } })
    const history = await engine.settingsHistory()
    assert.equal(history.length, 1)
    assert.deepEqual(history[0].preview, saved.preview)
    const preview = await engine.previewRestoreSettings(history[0].id)
    assert.deepEqual(preview.preview.map(row => row.key), ['budget', 'roles:ebs:nodeRoles'])
    assert.equal(preview.preview[0].values.running, 1)
    assert.equal(preview.preview[0].values.from, 4)
    assert.equal(preview.preview[0].values.to, 2)
    assert.equal(preview.preview[1].values.from, 'implement=oracle-dev')
    const restored = await engine.restoreSettings(history[0].id)
    assert.deepEqual(restored.preview, preview.preview)
    assert.equal(engine.status().load.activeRuns, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})
