/**
 * Route-level tests for the redesigned panel data contract (spec/impl-contract-2026-11.md §4).
 *
 * The routes live in the plugin entry (`index.js`), so these tests mount the real handler against a temporary state
 * directory: a seeded `live-state.json`, a disabled `live.json`, and fake request/response objects. That covers the
 * dispatch, status codes and 404 bodies that the unit tests on `Engine` methods cannot.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { apply } from '../../index.js'
import { ticketBusyAction } from './executor.js'
import { emptyLiveState } from './state.js'

const run = promisify(execFile)

const HOUR_MS = 3_600_000
const hoursAgo = (hours) => new Date(Date.now() - Math.round(hours * HOUR_MS)).toISOString()
const API = '/superagent/api'

test('API draft and open share the plan for a no-spec read-only release branch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'superagent-api-readonly-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'note.txt'), 'sample\n')
  const git = async (...args) => (await run('git', args, { cwd: root })).stdout.trim()
  await git('init', '-qb', 'release/next')
  await git('add', '.')
  await git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'fixture')
  await git('remote', 'add', 'origin', root)
  const api = await startApi(t, undefined, {}, { repos: [{ id: 'independent', repo: root,
    baseBranch: 'release/next', workflow: { enabled: true } }] })
  const payload = { repo: 'independent', objective: '核对当前文件内容', acceptanceOnly: true, env: 'test' }
  const preview = await call(api.handler, 'POST', API + '/engine/goals/draft', payload)
  assert.equal(preview.status, 200, JSON.stringify(preview.json))
  const card = preview.json.draft
  assert.equal(card.plan.template, 'acceptance-only')
  assert.equal(card.goalLocal, true)
  assert.equal(card.auto.acceptance, 'completed')
  assert.equal(card.auto.deployTracked, false)
  assert.equal(card.preflight.checks.find(check => check.id === 'spec')?.state, 'ok')
  assert.match(card.preflight.checks.find(check => check.id === 'spec')?.text ?? '', /仅验收目标/)
  const opened = await call(api.handler, 'POST', API + '/engine/goals', { draft: card })
  assert.equal(opened.status, 200, JSON.stringify(opened.json))
  const goalId = opened.json.goal.id
  const saved = JSON.parse(await readFile(join(api.stateDir, 'goals.json'), 'utf8')).goals.find(goal => goal.id === goalId)
  const workflow = JSON.parse(await readFile(join(api.stateDir, 'workflow', goalId, 'state.json'), 'utf8'))
  assert.equal(saved.workflowRef.planDigest, card.plan.digest)
  assert.deepEqual(workflow.nodes.map(node => node.id), card.plan.nodes.map(node => node.id))
  assert.equal(await git('status', '--porcelain'), '')
  assert.equal((await git('worktree', 'list')).split('\n').length, 1)
})

test('the retired role-guard decision endpoint cannot override structured permissions', async t => {
  const api = await startApi(t)
  const response = await call(api.handler, 'POST', API + '/engine/role-guard/decision', {
    targetType: 'ticket', ticketId: 'tkt_wait', action: 'reassign', targetInstanceId: 'other',
  })
  assert.equal(response.status, 404)
  assert.ok(response.json.error)
})

test('standard ticket run rejects a missing replacement instance before returning started', async t => {
  const api = await startApi(t)
  const response = await call(api.handler, 'POST', API + '/engine/ticket/tkt_wait/run',
    { dryRun: true, instanceId: 'missing-instance' })
  assert.equal(response.status, 409)
  assert.equal(response.json.code, 'ticket_instance_invalid')
  const mixed = await call(api.handler, 'POST', API + '/engine/ticket/tkt_wait/run',
    { dryRun: true, instanceId: 'missing-instance', bot: 'generalist' })
  assert.equal(mixed.status, 400)
  const oldDispatch = await call(api.handler, 'POST', API + '/engine/ticket/tkt_wait/run',
    { dryRun: true, bot: 'generalist' })
  assert.equal(oldDispatch.status, 400)
  assert.match(oldDispatch.json.error, /岗位实例/)
})

/** One thread pair, three trigger/decision pairs, and tickets across waiting/working/done. */
function seedState(state) {
  const first = { key: 'octo:chat-1', source: 'octo', title: 'SuperAgent', createdAt: hoursAgo(3), lastAt: hoursAgo(1) }
  const second = { key: 'octo:chat-2', source: 'octo', title: '其他群', createdAt: hoursAgo(31), lastAt: hoursAgo(30) }
  state.threads = { [first.key]: first, [second.key]: second }
  state.triggers = {
    trg_ok: { id: 'trg_ok', source: 'octo', at: hoursAgo(1), threads: [first.key], human: true, text: '修复：应收发票列表列顺序',
      disposition: { decisionId: 'dec_ok', fanout: ['tkt_wait'] } },
    trg_risk: { id: 'trg_risk', source: 'octo', at: hoursAgo(2), threads: [first.key], human: true, text: '生产库执行 DDL 并合并到 dev',
      disposition: { decisionId: 'dec_risk', fanout: [] } },
    trg_old: { id: 'trg_old', source: 'octo', at: hoursAgo(30), threads: [second.key], human: true, text: '旧消息',
      disposition: { decisionId: 'dec_old', fanout: ['tkt_done'] } },
  }
  state.decisions = {
    dec_ok: { id: 'dec_ok', triggerIds: ['trg_ok'], threadKey: first.key, at: hoursAgo(1), kind: 'accept', strength: 'explicit',
      rules: [], ticketId: 'tkt_wait' },
    dec_risk: { id: 'dec_risk', triggerIds: ['trg_risk'], threadKey: first.key, at: hoursAgo(2), kind: 'ignore', strength: 'explicit',
      rules: [], reason: [{ code: 'highRisk' }], repoId: 'web-app' },
    dec_old: { id: 'dec_old', triggerIds: ['trg_old'], threadKey: second.key, at: hoursAgo(30), kind: 'accept', strength: 'explicit',
      rules: [], ticketId: 'tkt_done' },
  }
  state.tickets = {
    tkt_wait: { id: 'tkt_wait', title: '修复：应收发票列表列顺序', status: 'deployed', createdAt: hoursAgo(1), updatedAt: hoursAgo(0.5),
      origin: { threadKey: first.key, triggerId: 'trg_ok', decisionId: 'dec_ok' }, links: { verification: { at: hoursAgo(0.5) } } },
    tkt_run: { id: 'tkt_run', title: '处理中的需求', status: 'ci-pending', createdAt: hoursAgo(2), updatedAt: hoursAgo(2),
      origin: { threadKey: first.key } },
    tkt_done: { id: 'tkt_done', title: '已关闭工单', status: 'closed', createdAt: hoursAgo(30), updatedAt: hoursAgo(30),
      origin: { threadKey: second.key, triggerId: 'trg_old', decisionId: 'dec_old' } },
  }
  state.ticketOrder = ['tkt_done', 'tkt_run', 'tkt_wait']
  state.runs = [{ id: 'run_reply', ticketId: 'tkt_wait', status: 'mr-open', startedAt: hoursAgo(0.4) }]
  state.sources = { octo: { state: 'ready', at: hoursAgo(0.1) }, gitlab: { state: 'idle' } }
}

function fakeContext() {
  const disposers = []
  const context = {
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    webServer: {
      register(route) {
        context.handler = route.handler
        return () => { context.handler = undefined }
      },
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    handler: undefined,
  }
  return { context, disposers }
}

/** Mount the real plugin handler over a temporary state directory seeded with the panel fixture. `extra` may add
 * records to the seeded live document before the engine loads (P0 inbox/gate fixtures). */
async function startApi(t, extra, extraFiles = {}, livePatch) {
  const stateDir = await mkdtemp(join(tmpdir(), 'superagent-api-'))
  await writeFile(join(stateDir, 'octo.token'), 'bf_test\n')
  await writeFile(join(stateDir, 'gitlab.token'), 'glpat-test\n')
  const fakeCli = join(stateDir, 'fake-octo-cli')
  await writeFile(fakeCli, '#!/bin/sh\nprintf \'%s\\n\' \'{"ok":true,"data":[{"group_no":"chat-1","name":"SuperAgent"},{"group_no":"chat-2","name":"EBS"}]}\'\n')
  await chmod(fakeCli, 0o755)
  const live = { enabled: false, paused: false,
    octo: { watchChatIds: [], allowAnyHuman: true, cliPath: fakeCli }, executor: { enabled: true },
    // Declare the repository explicitly so the fixture never depends on the default project setting.
    repos: [{ id: 'web-app', name: 'web-app', kind: 'web', repo: '/tmp/web-app',
      gitlab: { tokenFile: join(stateDir, 'gitlab.token') } }] }
  // A test that needs a real repository (a run that stays in flight) replaces only what it must.
  if (livePatch && typeof livePatch === 'object') Object.assign(live, livePatch)
  live.repos = live.repos.map(repo => repo.id === 'web-app'
    ? { ...repo, gitlab: { tokenFile: join(stateDir, 'gitlab.token'), ...repo.gitlab } } : repo)
  await writeFile(join(stateDir, 'live.json'), JSON.stringify(live))
  const state = emptyLiveState()
  seedState(state)
  if (typeof extra === 'function') extra(state)
  await writeFile(join(stateDir, 'live-state.json'), JSON.stringify(state))
  for (const [name, value] of Object.entries(extraFiles)) await writeFile(join(stateDir, name), JSON.stringify(value))
  const { context, disposers } = fakeContext()
  await apply(context, { stateDir })
  assert.equal(typeof context.handler, 'function')
  t.after(async () => {
    for (const dispose of disposers.reverse()) { try { dispose() } catch { /* already disposed */ } }
    // An in-flight route (a real run that is still starting) may create a file between dispose and rm: retry the
    // cleanup instead of failing the test on ENOTEMPTY.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const failure = await rm(stateDir, { recursive: true, force: true }).then(() => undefined, error => error)
      if (!failure) return
      if (failure.code !== 'ENOTEMPTY' && failure.code !== 'EBUSY') throw failure
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  })
  return { handler: context.handler, stateDir }
}

async function call(handler, method, path, body, headers = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const out = { status: 0, json: undefined, raw: '' }
  const req = {
    method,
    url: path,
    headers: { host: '127.0.0.1:56897', 'x-superagent-request': '1', ...headers },
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
  }
  const res = {
    writeHead(status) { out.status = status },
    end(text) {
      out.raw = text === undefined ? '' : String(text)
      try { out.json = JSON.parse(out.raw) } catch { out.json = undefined }
    },
  }
  await handler(req, res)
  return out
}

/** Send a raw request body (malformed JSON / oversized payloads) through the real handler. */
async function callRaw(handler, method, path, payload) {
  const chunks = payload === undefined ? [] : [Buffer.from(payload)]
  const out = { status: 0, json: undefined, raw: '' }
  const req = {
    method,
    url: path,
    headers: { host: '127.0.0.1:56897', 'x-superagent-request': '1' },
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
  }
  const res = {
    writeHead(status) { out.status = status },
    end(text) {
      out.raw = text === undefined ? '' : String(text)
      try { out.json = JSON.parse(out.raw) } catch { out.json = undefined }
    },
  }
  await handler(req, res)
  return out
}

test('GET engine/status serves the contract §4 increments', async (t) => {
  const { handler } = await startApi(t)
  const response = await call(handler, 'GET', `${API}/engine/status`)
  assert.equal(response.status, 200)
  const status = response.json
  assert.equal(status.paused, false)
  assert.equal(status.engine.paused, false)
  assert.equal(status.config.paused, false)
  assert.deepEqual(status.counts, { threads: 2, triggers: 3, decisions: 3, tickets: 3, runs: 1, needsHuman: 1, open: 2 })
  // P0-5: the fixture's deployed ticket is the only blocking inbox item; nothing is broken yet.
  assert.deepEqual(status.inbox, { blocking: 1, system: 0, unread: 1 })
  assert.deepEqual(status.load, { running: 1, activeRuns: 1, queued: 0, waiting: 1, failed: 0, paused: false,
    pausedIntake: false, pausedDispatch: false })
  const { windowStart, ...flow } = status.flow24h
  assert.ok(Number.isFinite(Date.parse(windowStart)))
  assert.deepEqual(flow, { received: 2, filtered: 1, judged: 2, accepted: 1, tickets: 2, dropped: 0, delivered: 0 })
  // The fixture's deployed Ticket predates the deployment-record contract (it carries links.verification, not
  // links.deployment), and 今日已交付 counts the deployment record's own timestamp — see engine.test for that path.
  // Run-level failures are counted separately from Ticket stages; the fixture's only run is mr-open.
  assert.equal(status.runs24hFailed, 0)
  // The overview's policy ledger comes from the full decision store, not the 20-decision status payload.
  assert.equal(status.rules24h.judged, 2)
  assert.ok(Array.isArray(status.rules24h.rules))
  for (const rule of status.rules24h.rules) {
    assert.equal(typeof rule.name, 'string')
    assert.equal(typeof rule.hits, 'number')
    assert.equal(typeof rule.blocked, 'number')
  }
  // live.json is disabled here, so the intake is off while the GitLab surface (token + executor) is ready.
  assert.deepEqual(status.sources.map(source => source.id), ['octo', 'gitlab:web-app'])
  assert.equal(status.defaultRepo, 'web-app')
  assert.equal(status.repos.length, 1)
  assert.equal(status.repos[0].id, 'web-app')
  assert.equal(status.repos[0].verifyMode, 'web-uat')
  const [octo, gitlab] = status.sources
  assert.equal(octo.kind, 'source')
  assert.equal(octo.state, 'off')
  assert.equal(octo.enabled, false)
  assert.deepEqual(octo.stats, { received: 2, filtered: 1, accepted: 1 })
  assert.equal(octo.filtered.length, 1)
  assert.equal(octo.filtered[0].id, 'trg_risk')
  assert.equal(octo.filtered[0].reasonCode, 'highRisk')
  assert.equal(gitlab.kind, 'execution')
  assert.equal(gitlab.repoId, 'web-app')
  assert.equal(gitlab.state, 'ready')
  assert.equal(gitlab.enabled, true)
  assert.deepEqual(gitlab.stats, { tickets: 3, mrOpen: 1, deployed: 1, failed: 0 })
  assert.equal(gitlab.config.tokenConfigured, true)
  assert.equal(status.eval.mode, 'rules')
  assert.deepEqual(status.eval.rules.map(rule => rule.id), ['R1', 'R2', 'R3'])
  assert.match(status.prompts.workerBrief, /tkt_wait/)
  assert.equal(status.prompts.note, '内置提示词，随代码版本')
})

test('GET engine/search finds tickets and threads in the live state', async (t) => {
  const { handler } = await startApi(t)
  const tickets = await call(handler, 'GET', `${API}/engine/search?q=${encodeURIComponent('发票')}`)
  assert.equal(tickets.status, 200)
  assert.ok(tickets.json.tickets.some(ticket => ticket.id === 'tkt_wait'), JSON.stringify(tickets.json))
  assert.equal(tickets.json.total, tickets.json.tickets.length + tickets.json.threads.length + tickets.json.triggers.length)
  const threads = await call(handler, 'GET', `${API}/engine/search?q=${encodeURIComponent('SuperAgent')}`)
  assert.ok(threads.json.threads.some(thread => thread.key === 'octo:chat-1'), JSON.stringify(threads.json))
  const empty = await call(handler, 'GET', `${API}/engine/search?q=`)
  assert.deepEqual(empty.json, { query: '', tickets: [], threads: [], triggers: [], total: 0 })
})

test('GET engine/tickets returns raw tickets and filters by stage', async (t) => {
  const { handler } = await startApi(t)
  const all = await call(handler, 'GET', `${API}/engine/tickets`)
  assert.equal(all.status, 200)
  assert.deepEqual(all.json.counts, { all: 3, queued: 0, working: 1, waiting: 1, failed: 0, done: 1 })
  assert.deepEqual(all.json.items.map(ticket => ticket.id), ['tkt_wait', 'tkt_run', 'tkt_done'])
  assert.equal(all.json.items[0].title, '修复：应收发票列表列顺序')
  assert.equal(all.json.paused, false)
  const waiting = await call(handler, 'GET', `${API}/engine/tickets?stage=waiting`)
  assert.equal(waiting.status, 200)
  assert.deepEqual(waiting.json.items.map(ticket => ticket.id), ['tkt_wait'])
  const failed = await call(handler, 'GET', `${API}/engine/tickets?stage=failed`)
  assert.deepEqual(failed.json.items, [])
})

test('worker bot routes: read the store with backend state, save only contract fields, publish stats (AC-B1)', async (t) => {
  const { handler } = await startApi(t)
  const view = await call(handler, 'GET', `${API}/engine/bots`)
  assert.equal(view.status, 200)
  // 1.5.0: only `generalist` and `reviewer` are built in; `surgical` is a removed id.
  assert.deepEqual(view.json.bots.map(bot => bot.id), ['generalist', 'reviewer'])
  assert.match(view.json.file, /worker-bots\.json$/)
  assert.equal(view.json.exists, false)
  // The API fixture has no host services, so the DSH probe cannot verify anything: the panel must see `unverified`.
  assert.equal(view.json.backends.dsh.state, 'unverified')
  assert.equal('source' in view.json.backends.dsh, false)
  assert.equal('capabilities' in view.json.backends.dsh, false)
  assert.deepEqual(view.json.enabledBackends, ['dsh'])

  // 1.5.0 §7.3: a save is refused for contract violations (unknown fields), no longer for an unverified backend —
  // availability is a runtime fact that `engine/bots/verify` re-checks.
  const save = await call(handler, 'POST', `${API}/engine/bots`, { bots: [{ id: 'mine', name: '我的 Bot',
    backend: 'dsh', requires: ['edit'] }] })
  assert.equal(save.status, 400)
  assert.match(save.json.error, /未知字段：requires/)
  assert.equal(save.json.code, 'BOT_SCHEMA_INVALID')
  assert.deepEqual(save.json.problems, ['未知字段：requires'])

  const saved = await call(handler, 'POST', `${API}/engine/bots`, { bots: [{ id: 'mine', name: '我的 Bot',
    backend: 'dsh' }] })
  assert.equal(saved.status, 200)
  assert.ok(saved.json.bots.some(bot => bot.id === 'mine'))
  assert.equal(saved.json.backends.dsh.state, 'unverified')

  const verify = await call(handler, 'POST', `${API}/engine/bots/verify`, { backend: 'dsh' })
  assert.equal(verify.status, 200)
  assert.equal(verify.json.backend, 'dsh')
  assert.equal(verify.json.state, 'unverified')

  const unknown = await call(handler, 'POST', `${API}/engine/bots/verify`, { backend: 'nope' })
  assert.equal(unknown.status, 400)

  // New in 1.5.0: the Bot stats endpoint behind the panel's Bot page.
  const stats = await call(handler, 'GET', `${API}/engine/bots/stats`)
  assert.equal(stats.status, 200)
  assert.ok(stats.json.bots && typeof stats.json.bots === 'object')
  assert.ok(Array.isArray(stats.json.pending))
  assert.equal(typeof stats.json.generatedAt, 'string')
})

test('GET engine/ticket/:id returns the detail object and 404 for unknown ids', async (t) => {
  const { handler } = await startApi(t)
  const response = await call(handler, 'GET', `${API}/engine/ticket/tkt_wait`)
  assert.equal(response.status, 200)
  assert.deepEqual(Object.keys(response.json).sort(),
    ['acceptance', 'activities', 'botChoices', 'botDrift', 'decision', 'delivery', 'evidence', 'goalTitle', 'route',
      'routePreview', 'routeSelection', 'runs', 'thread', 'ticket', 'trigger'])
  // The detail page offers "rerun under another bot" (§7.6) and "save as bot" (§8.4) from this list.
  assert.ok(response.json.botChoices.includes('generalist'))
  // §13.1: the panel must be able to say the repository's own bot file is ignored.
  assert.equal(response.json.botDrift.ignored, false)
  assert.equal(response.json.ticket.id, 'tkt_wait')
  // Multi-backend routing: a terminal Ticket has no executed route and nothing to preview.
  assert.equal(response.json.route, null)
  assert.equal(response.json.routePreview, null)
  const active = await call(handler, 'GET', `${API}/engine/ticket/tkt_run`)
  assert.equal(active.status, 200)
  assert.equal(active.json.route, null)
  assert.equal(typeof active.json.routePreview.backend, 'string')
  assert.equal(typeof active.json.routePreview.workType, 'string')
  assert.deepEqual(response.json.runs.map(run => run.id), ['run_reply'])
  assert.equal(response.json.trigger.id, 'trg_ok')
  assert.equal(response.json.decision.id, 'dec_ok')
  assert.equal(response.json.thread.key, 'octo:chat-1')
  const missing = await call(handler, 'GET', `${API}/engine/ticket/tkt_missing`)
  assert.equal(missing.status, 404)
  assert.match(missing.json.error, /未知工单/)
})

test('GET engine/threads lists threads and filters subscribed/recent', async (t) => {
  const { handler } = await startApi(t)
  const all = await call(handler, 'GET', `${API}/engine/threads`)
  assert.equal(all.status, 200)
  assert.deepEqual(all.json.counts, { all: 2, subscribed: 2, recent: 1, new: 1 })
  assert.deepEqual(all.json.items.map(row => row.key), ['octo:chat-1', 'octo:chat-2'])
  assert.equal(all.json.items[0].triggerCount, 2)
  assert.equal(all.json.items[0].decisionKind, 'accept')
  assert.deepEqual([...all.json.items[0].ticketIds].sort(), ['tkt_run', 'tkt_wait'])
  const recent = await call(handler, 'GET', `${API}/engine/threads?filter=recent`)
  assert.deepEqual(recent.json.items.map(row => row.key), ['octo:chat-1'])
  const subscribed = await call(handler, 'GET', `${API}/engine/threads?filter=subscribed`)
  assert.equal(subscribed.json.items.length, 2)
})

test('GET engine/thread/:key returns facts/timeline and 404 for unknown keys', async (t) => {
  const { handler } = await startApi(t)
  const key = encodeURIComponent('octo:chat-1')
  const response = await call(handler, 'GET', `${API}/engine/thread/${key}`)
  assert.equal(response.status, 200)
  assert.deepEqual(Object.keys(response.json).sort(), ['decisions', 'facts', 'thread', 'tickets', 'triggers'])
  assert.equal(response.json.thread.key, 'octo:chat-1')
  assert.deepEqual(response.json.triggers.map(trigger => trigger.id), ['trg_risk', 'trg_ok'])
  assert.deepEqual(response.json.decisions.map(decision => decision.id), ['dec_ok', 'dec_risk'])
  assert.deepEqual(response.json.tickets.map(ticket => ticket.id), ['tkt_wait', 'tkt_run'])
  assert.equal(response.json.facts.channelId, 'chat-1')
  assert.equal(response.json.facts.triggerCount, 2)
  const missing = await call(handler, 'GET', `${API}/engine/thread/${encodeURIComponent('octo:missing')}`)
  assert.equal(missing.status, 404)
  assert.match(missing.json.error, /未知线程/)
})

test('GET engine/signals filters by repository, reason and time range before paging', async (t) => {
  const { handler } = await startApi(t, undefined, { 'signal-log.json': seedSignalLog() })
  const repo = await call(handler, 'GET', `${API}/engine/signals?repo=web-app`)
  assert.deepEqual(repo.json.items.map(item => item.id), ['sig_2'])
  assert.equal(repo.json.total, 1)
  const foreign = await call(handler, 'GET', `${API}/engine/signals?repo=other`)
  assert.equal(foreign.json.total, 0)
  const reason = await call(handler, 'GET', `${API}/engine/signals?reason=explicit`)
  assert.deepEqual(reason.json.items.map(item => item.id), ['sig_2'])
  const early = await call(handler, 'GET', `${API}/engine/signals?from=${encodeURIComponent(hoursAgo(20))}`)
  assert.deepEqual(early.json.items.map(item => item.id), ['sig_1'])
  const late = await call(handler, 'GET', `${API}/engine/signals?to=${encodeURIComponent(hoursAgo(20))}`)
  assert.deepEqual(late.json.items.map(item => item.id), ['sig_2'])
  assert.equal(repo.json.filters.repoId, 'web-app')
  const page = await call(handler, 'GET', `${API}/engine/signals?limit=1&offset=1`)
  assert.equal(page.json.total, 2)
  assert.deepEqual(page.json.items.map(item => item.id), ['sig_2'])
})

test('GET engine/threads filters by repository, reason and time range before paging', async (t) => {
  const { handler } = await startApi(t)
  const repo = await call(handler, 'GET', `${API}/engine/threads?repo=web-app`)
  assert.equal(repo.json.total, 2)
  const foreign = await call(handler, 'GET', `${API}/engine/threads?repo=other`)
  assert.equal(foreign.json.total, 0)
  const reason = await call(handler, 'GET', `${API}/engine/threads?reason=highRisk`)
  assert.deepEqual(reason.json.items.map(row => row.key), ['octo:chat-1'])
  const early = await call(handler, 'GET', `${API}/engine/threads?from=${encodeURIComponent(hoursAgo(20))}`)
  assert.deepEqual(early.json.items.map(row => row.key), ['octo:chat-1'])
  const late = await call(handler, 'GET', `${API}/engine/threads?to=${encodeURIComponent(hoursAgo(20))}`)
  assert.deepEqual(late.json.items.map(row => row.key), ['octo:chat-2'])
  assert.equal(repo.json.filters.repoId, 'web-app')
})

test('GET engine/decisions filters by kind/window and paginates', async (t) => {
  const { handler } = await startApi(t)
  const all = await call(handler, 'GET', `${API}/engine/decisions`)
  assert.equal(all.status, 200)
  assert.deepEqual(all.json.counts, { all: 3, accept: 2, reopen: 0, stop: 0, ignore: 1, unavailable: 0 })
  assert.equal(all.json.total, 3)
  assert.deepEqual(all.json.items.map(decision => decision.id), ['dec_ok', 'dec_risk', 'dec_old'])
  const ignored = await call(handler, 'GET', `${API}/engine/decisions?kind=ignore`)
  assert.equal(ignored.json.total, 1)
  assert.deepEqual(ignored.json.items.map(decision => decision.id), ['dec_risk'])
  const recent = await call(handler, 'GET', `${API}/engine/decisions?window=24h`)
  assert.equal(recent.json.total, 2)
  assert.deepEqual(recent.json.items.map(decision => decision.id), ['dec_ok', 'dec_risk'])
  const page = await call(handler, 'GET', `${API}/engine/decisions?offset=1&limit=1`)
  assert.deepEqual(page.json.items.map(decision => decision.id), ['dec_risk'])
  assert.equal(page.json.total, 3)
})

test('POST engine/ticket/:id/accept records human sign-off and clears the human queue', async (t) => {
  const { handler } = await startApi(t)
  const before = await call(handler, 'GET', `${API}/engine/status`)
  assert.equal(before.json.counts.needsHuman, 1)
  assert.equal(before.json.load.waiting, 1)

  const accepted = await call(handler, 'POST', `${API}/engine/ticket/tkt_wait/accept`, { ok: true, note: 'UAT 验收通过' })
  assert.equal(accepted.status, 200)
  const acceptance = accepted.json.ticket.links.acceptance
  assert.equal(acceptance.ok, true)
  assert.ok(Number.isFinite(Date.parse(acceptance.at)))
  assert.equal(acceptance.verificationAt, before.json.tickets.find(ticket => ticket.id === 'tkt_wait').links.verification.at)
  assert.equal(acceptance.note, 'UAT 验收通过')

  const after = await call(handler, 'GET', `${API}/engine/status`)
  assert.equal(after.json.counts.needsHuman, 0)
  assert.equal(after.json.load.waiting, 0)
  // Accepting settles the derived blocking item: the inbox is part of the status poll, not a separate cache.
  assert.equal(after.json.inbox.blocking, 0)
  const detail = await call(handler, 'GET', `${API}/engine/ticket/tkt_wait`)
  assert.equal(detail.json.ticket.links.acceptance.ok, true)
  // The deployment record itself is untouched: a person signed off, nothing was re-deployed.
  assert.equal(detail.json.ticket.status, 'deployed')
  assert.equal(detail.json.ticket.links.verification.merged, undefined)
})

test('POST engine/ticket/:id/accept rejects non-deployed tickets and unknown ids', async (t) => {
  const { handler } = await startApi(t)
  const notDeployed = await call(handler, 'POST', `${API}/engine/ticket/tkt_run/accept`, { ok: true })
  assert.equal(notDeployed.status, 409)
  assert.match(notDeployed.json.error, /只有已部署 UAT 的工单可以验收/)
  const missing = await call(handler, 'POST', `${API}/engine/ticket/tkt_missing/accept`, { ok: true })
  assert.equal(missing.status, 404)
  assert.match(missing.json.error, /未知工单/)
})

test('a rejected acceptance keeps the ticket in the human queue', async (t) => {
  const { handler } = await startApi(t)
  const rejected = await call(handler, 'POST', `${API}/engine/ticket/tkt_wait/accept`, { ok: false })
  assert.equal(rejected.status, 200)
  assert.equal(rejected.json.ticket.links.acceptance.ok, false)
  const status = await call(handler, 'GET', `${API}/engine/status`)
  assert.equal(status.json.counts.needsHuman, 1)
  assert.equal(status.json.load.waiting, 1)
})

test('POST engine/settings persists paused and every read reflects it immediately', async (t) => {
  const { handler, stateDir } = await startApi(t)
  const saved = await call(handler, 'POST', `${API}/engine/settings`, { paused: true })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.json.applied, ['paused'])
  assert.equal(saved.json.config.paused, true)
  assert.equal(JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8')).paused, true)

  const status = await call(handler, 'GET', `${API}/engine/status`)
  assert.equal(status.json.paused, true)
  assert.equal(status.json.engine.paused, true)
  assert.equal(status.json.load.paused, true)
  assert.equal(status.json.config.paused, true)
  assert.equal((await call(handler, 'GET', `${API}/engine/tickets`)).json.paused, true)

  const poll = await call(handler, 'POST', `${API}/engine/poll`, { dryRun: false })
  assert.equal(poll.status, 200)
  assert.equal(poll.json.error, 'paused')
})

test('POST engine/settings persists intake and dispatch pauses separately', async (t) => {
  const { handler, stateDir } = await startApi(t)
  const saved = await call(handler, 'POST', `${API}/engine/settings`, { pausedIntake: true, pausedDispatch: true })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.json.applied.sort(), ['pausedDispatch', 'pausedIntake'])
  assert.equal(saved.json.config.pausedIntake, true)
  assert.equal(saved.json.config.pausedDispatch, true)
  assert.equal(saved.json.config.paused, false)
  const written = JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8'))
  assert.equal(written.pausedIntake, true)
  assert.equal(written.pausedDispatch, true)
  const status = await call(handler, 'GET', `${API}/engine/status`)
  assert.equal(status.json.config.pausedIntake, true)
  assert.equal(status.json.config.pausedDispatch, true)
  const tickets = await call(handler, 'GET', `${API}/engine/tickets`)
  assert.equal(tickets.json.pausedIntake, true)
  assert.equal(tickets.json.pausedDispatch, true)
  // Turning one off must not touch the other (legacy `paused` stays the overall switch).
  const resumed = await call(handler, 'POST', `${API}/engine/settings`, { pausedIntake: false })
  assert.equal(resumed.json.config.pausedIntake, false)
  assert.equal(resumed.json.config.pausedDispatch, true)
})

test('POST engine/repo/:id/token stores and clears a repository token without returning it', async (t) => {
  const { handler, stateDir } = await startApi(t)
  const file = join(stateDir, 'gitlab.token')
  const saved = await call(handler, 'POST', `${API}/engine/repo/web-app/token`, { token: 'new-token-123' })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.repo.tokenConfigured, true)
  assert.equal(JSON.stringify(saved.json).includes('new-token-123'), false)
  assert.equal((await readFile(file, 'utf8')).trim(), 'new-token-123')
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  const status = await call(handler, 'GET', `${API}/engine/status`)
  assert.equal(status.json.repos[0].tokenConfigured, true)
  assert.equal(status.json.sources.find(source => source.repoId === 'web-app').config.tokenConfigured, true)

  const unknown = await call(handler, 'POST', `${API}/engine/repo/nope/token`, { token: 'x' })
  assert.equal(unknown.status, 404)
  assert.match(unknown.json.error, /未知仓库/)

  const cleared = await call(handler, 'POST', `${API}/engine/repo/web-app/token`, { token: '' })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.json.repo.tokenConfigured, false)
  await assert.rejects(() => stat(file))
})

test('POST engine/repo/:id/token refuses a non-string token instead of deleting the stored one', async (t) => {
  const { handler, stateDir } = await startApi(t)
  const file = join(stateDir, 'gitlab.token')
  const saved = await call(handler, 'POST', `${API}/engine/repo/web-app/token`, { token: 'keep-me' })
  assert.equal(saved.status, 200)
  // saveTokenFile treats a non-string as '' and `''` means "disconnect": a malformed body silently wiped a working
  // credential, and the panel then showed "not configured" as if nobody had filled it in.
  for (const body of [{ token: 123 }, { token: null }, { token: ['a'] }, {}]) {
    const refused = await call(handler, 'POST', `${API}/engine/repo/web-app/token`, body)
    assert.equal(refused.status, 400, JSON.stringify(body))
    assert.match(refused.json.error, /token 必须是字符串/)
  }
  assert.equal((await readFile(file, 'utf8')).trim(), 'keep-me')
  // An explicit empty string is still the documented disconnect.
  const cleared = await call(handler, 'POST', `${API}/engine/repo/web-app/token`, { token: '' })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.json.repo.tokenConfigured, false)
})

test('gate/resume/answer refuse with 403 while the executor is disabled', async (t) => {
  const { handler } = await startApi(t, seedGateAndFailure)
  const disabled = await call(handler, 'POST', `${API}/engine/settings`, { 'executor.enabled': false })
  assert.equal(disabled.status, 200)
  // Releasing a parked gate finalizes the run (commit + push + MR), and answering restarts the ticket end to end.
  // None of the routes checked the switch, so the dialog kept delivering code with the executor off.
  const routes = [
    [`${API}/engine/ticket/tkt_gate/gate`, { action: 'release' }],
    [`${API}/engine/ticket/tkt_gate/gate`, { action: 'retry' }],
    [`${API}/engine/ticket/tkt_run/resume`, {}],
    [`${API}/engine/ticket/tkt_run/answer`, { answer: '选 A' }],
  ]
  for (const [url, body] of routes) {
    const refused = await call(handler, 'POST', url, body)
    assert.equal(refused.status, 403, url)
    assert.match(refused.json.error, /执行器未启用/, url)
  }
  // `stop` stays available with the executor off: refusing it left the operator unable to fail the Ticket at all, and
  // turning the switch off is exactly when they reach for it (release/retry still need the executor, stop does not).
  const stopped = await call(handler, 'POST', `${API}/engine/ticket/tkt_gate/gate`, { action: 'stop' })
  assert.notEqual(stopped.status, 403)
  // The untouched Ticket keeps its seeded status: no half-started run recorded a ticket problem.
  assert.equal((await call(handler, 'GET', `${API}/engine/ticket/tkt_run`)).json.ticket.status, 'ci-pending')
})

test('POST engine/settings persists group→repository bindings and rejects inconsistent ones', async (t) => {
  const { handler, stateDir } = await startApi(t)
  const applied = await call(handler, 'POST', `${API}/engine/settings`, {
    'octo.watchChatIds': ['chat-a'], 'octo.chatTitles': { 'chat-a': 'EBS 群' }, 'octo.chatRepos': { 'chat-a': 'web-app' },
  })
  assert.equal(applied.status, 200)
  assert.deepEqual(applied.json.config.octo.watchChatIds, ['chat-a'])
  assert.deepEqual(applied.json.config.octo.chatRepos, { 'chat-a': 'web-app' })
  const written = JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8'))
  assert.deepEqual(written.octo.chatRepos, { 'chat-a': 'web-app' })
  assert.deepEqual(written.octo.chatTitles, { 'chat-a': 'EBS 群' })

  const unknownRepo = await call(handler, 'POST', `${API}/engine/settings`, {
    'octo.watchChatIds': ['chat-a'], 'octo.chatRepos': { 'chat-a': 'nope' },
  })
  assert.equal(unknownRepo.status, 400)
  assert.match(unknownRepo.json.error, /未知仓库/)

  const unwatched = await call(handler, 'POST', `${API}/engine/settings`, { 'octo.chatRepos': { 'chat-b': 'web-app' } })
  assert.equal(unwatched.status, 400)
  assert.match(unwatched.json.error, /不在监听列表/)

  // A malformed value used to crash the consistency cross-check (`new Set` on a string, `Object.values` on null) and
  // answer 500; a bad request is a 400, the same verdict live.json itself gives it.
  for (const [patch, message] of [
    [{ 'octo.watchChatIds': 'chat-a' }, /octo\.watchChatIds 必须是非空字符串数组/],
    [{ 'octo.watchChatIds': ['chat-a', ''] }, /octo\.watchChatIds 必须是非空字符串数组/],
    [{ 'octo.chatRepos': ['chat-a'] }, /octo\.chatRepos 必须是从非空字符串到非空字符串的映射/],
    [{ 'octo.chatRepos': null }, /octo\.chatRepos 必须是从非空字符串到非空字符串的映射/],
    [{ 'octo.chatRepos': { 'chat-a': 3 } }, /octo\.chatRepos 必须是从非空字符串到非空字符串的映射/],
  ]) {
    const bad = await call(handler, 'POST', `${API}/engine/settings`, patch)
    assert.equal(bad.status, 400, JSON.stringify(patch))
    assert.match(bad.json.error, message)
  }
})

test('unknown engine routes answer 404 with an error object', async (t) => {
  const { handler } = await startApi(t)
  const response = await call(handler, 'GET', `${API}/engine/nope`)
  assert.equal(response.status, 404)
  assert.ok(response.json.error)
})


test('GET engine/octo/groups lists groups through the configured CLI', async (t) => {
  const { handler } = await startApi(t)
  const response = await call(handler, 'GET', `${API}/engine/octo/groups`)
  assert.equal(response.status, 200)
  assert.deepEqual(response.json.groups.map(group => group.id), ['chat-1', 'chat-2'])
  assert.deepEqual(response.json.groups.map(group => group.name), ['SuperAgent', 'EBS'])
})

test('POST engine/octo/token stores and clears the Octo token file', async (t) => {
  const { handler, stateDir } = await startApi(t)
  const saved = await call(handler, 'POST', `${API}/engine/octo/token`, { token: 'new-token' })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.octo.tokenConfigured, true)
  assert.equal((await readFile(join(stateDir, 'octo.token'), 'utf8')).trim(), 'new-token')
  assert.equal((await stat(join(stateDir, 'octo.token'))).mode & 0o777, 0o600)
  const status = await call(handler, 'GET', `${API}/engine/status`)
  assert.equal(status.json.config.octo.tokenSource, 'file')
  const cleared = await call(handler, 'POST', `${API}/engine/octo/token`, { token: '' })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.json.octo.tokenConfigured, false)
  await assert.rejects(() => readFile(join(stateDir, 'octo.token')))
})


test('POST engine/eval/token stores and clears the decision-model token file', async (t) => {
  const { handler, stateDir } = await startApi(t)
  const saved = await call(handler, 'POST', `${API}/engine/eval/token`, { token: 'sk-decision' })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.eval.decision.tokenConfigured, true)
  assert.equal(saved.json.eval.decision.tokenSource, 'file')
  assert.equal((await readFile(join(stateDir, 'decision.token'), 'utf8')).trim(), 'sk-decision')
  assert.equal((await stat(join(stateDir, 'decision.token'))).mode & 0o777, 0o600)
  // The redacted status reports readiness but never the token or its path.
  const status = await call(handler, 'GET', `${API}/engine/status`)
  assert.equal(status.json.eval.decision.tokenConfigured, true)
  assert.equal('tokenFile' in status.json.eval.decision, false)
  assert.equal(JSON.stringify(status.json).includes('sk-decision'), false)
  const cleared = await call(handler, 'POST', `${API}/engine/eval/token`, { token: '' })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.json.eval.decision.tokenConfigured, false)
  await assert.rejects(() => readFile(join(stateDir, 'decision.token')))
})

test('POST engine/repos adds a repository, derives its token file and validates input', async (t) => {
  const { handler, stateDir } = await startApi(t)
  const local = await mkdtemp(join(tmpdir(), 'superagent-repo-'))
  t.after(() => rm(local, { recursive: true, force: true }))
  const created = await call(handler, 'POST', `${API}/engine/repos`, { repo: {
    id: 'new-repo', name: 'New Repo', kind: 'web', repo: local, baseBranch: 'dev',
    verifyMode: 'web-uat', acceptance: 'deployed',
    gitlab: { baseUrl: 'https://gitlab.example.com', project: 'group/new-repo', targetBranch: 'dev' },
  } })
  assert.equal(created.status, 200)
  assert.equal(created.json.repo.id, 'new-repo')
  assert.match(created.json.repo.gitlab.tokenFile, /gitlab-new-repo\.token$/)
  const status = await call(handler, 'GET', `${API}/engine/status`)
  assert.ok(status.json.config.repos.some(repo => repo.id === 'new-repo'))
  assert.equal(status.json.config.defaultRepo, 'web-app')
  const duplicate = await call(handler, 'POST', `${API}/engine/repos`, { repo: {
    id: 'new-repo', repo: local, gitlab: { baseUrl: 'https://gitlab.example.com', project: 'g/x', targetBranch: 'dev' },
  } })
  assert.equal(duplicate.status, 400)
  const badPath = await call(handler, 'POST', `${API}/engine/repos`, { repo: {
    id: 'bad-path', repo: '/definitely/missing/repo', gitlab: { baseUrl: 'https://gitlab.example.com', project: 'g/x', targetBranch: 'dev' },
  } })
  assert.equal(badPath.status, 400)
  assert.match(badPath.json.error, /本地路径/)
})

test('POST engine/repo/:id edits one repository and refuses an invalid patch', async (t) => {
  const { handler } = await startApi(t)
  const updated = await call(handler, 'POST', `${API}/engine/repo/web-app`, { patch: {
    name: 'Web App', gates: [{ name: 'lint', command: 'pnpm lint', onFail: 'auto_repair' }] } })
  assert.equal(updated.status, 200)
  assert.equal(updated.json.repo.name, 'Web App')
  // AC-10: the settings page clones gates as objects and edits one field at a time, so the API must return them whole.
  assert.equal(updated.json.repo.gates[0].command, 'pnpm lint')
  assert.equal(updated.json.repo.gates[0].onFail, 'auto_repair')
  const status = await call(handler, 'GET', `${API}/engine/status`)
  assert.equal(status.json.config.repos.find(item => item.id === 'web-app').gates[0].command, 'pnpm lint')
  // A gate directory that escapes the repository is refused without touching the saved definition.
  const escaped = await call(handler, 'POST', `${API}/engine/repo/web-app`, { patch: {
    gates: [{ name: 'lint', command: 'pnpm lint', cwd: '../../etc' }] } })
  assert.equal(escaped.status, 400)
  assert.match(escaped.json.error, /保存仓库失败/)
  // live-json: onFail only accepts manual / auto_repair.
  const bogus = await call(handler, 'POST', `${API}/engine/repo/web-app`, { patch: {
    gates: [{ name: 'lint', command: 'pnpm lint', onFail: 'panic' }] } })
  assert.equal(bogus.status, 400)
  const after = await call(handler, 'GET', `${API}/engine/status`)
  assert.deepEqual(after.json.config.repos.find(item => item.id === 'web-app').gates.map(gate => gate.name), ['lint'])
})

test('POST engine/config/test runs the read-only probe and never substitutes the default repository', async (t) => {
  const { handler } = await startApi(t)
  const response = await call(handler, 'POST', `${API}/engine/config/test`, { repoId: 'web-app' })
  assert.equal(response.status, 200)
  const ids = response.json.checks.map(check => check.id)
  for (const id of ['config', 'node', 'repo', 'token', 'enabled']) assert.ok(ids.includes(id), `missing ${id}`)
  // It is a probe: the fixture repository path does not exist, so the result reports it instead of throwing.
  assert.equal(response.json.repoId, 'web-app')
  assert.equal(typeof response.json.ok, 'boolean')
  const unknown = await call(handler, 'POST', `${API}/engine/config/test`, { repoId: 'nope' })
  assert.equal(unknown.status, 200)
  assert.equal(unknown.json.ok, false)
  assert.match(unknown.json.error, /未知仓库/)
})


test('GET engine/settings/history lists versions and POST restore rolls one back', async (t) => {
  const { handler } = await startApi(t)
  const saved = await call(handler, 'POST', `${API}/engine/settings`, { enabled: true })
  assert.equal(saved.status, 200)
  const history = await call(handler, 'GET', `${API}/engine/settings/history`)
  assert.equal(history.status, 200)
  assert.ok(history.json.entries.length >= 1)
  assert.match(history.json.entries[0].label, /settings:/)
  const restored = await call(handler, 'POST', `${API}/engine/settings/history/${encodeURIComponent(history.json.entries[0].id)}/restore`)
  assert.equal(restored.status, 200)
  const status = await call(handler, 'GET', `${API}/engine/status`)
  assert.equal(status.json.config.enabled, false)
})

/** Add one parked gate ticket + one failed ticket + an engine error to the base fixture (P0 inbox/gate tests). */
function seedGateAndFailure(state) {
  const at = hoursAgo(0.2)
  const pendingGate = { name: 'backend', command: 'mvn test', exitCode: 1, timedOut: false, durationMs: 1200,
    outputTail: 'Tests run: 3\nBUILD FAILURE', changedPaths: ['src/A.java'], at }
  state.tickets.tkt_gate = { id: 'tkt_gate', title: '闸门工单', status: 'gate-blocked', createdAt: at, updatedAt: at,
    runId: 'run_gate', pendingGate, links: { branch: 'feature/g', worktree: '/tmp/g' } }
  state.ticketOrder.push('tkt_gate')
  state.runs.push({ id: 'run_gate', ticketId: 'tkt_gate', status: 'waiting_for_human', startedAt: at,
    stopReason: 'gate_failed', pendingGate })
  state.tickets.tkt_fail = { id: 'tkt_fail', title: '失败工单', status: 'failed', createdAt: at, updatedAt: at, runId: 'run_fail' }
  state.ticketOrder.push('tkt_fail')
  state.runs.push({ id: 'run_fail', ticketId: 'tkt_fail', status: 'failed', startedAt: at, stopReason: 'worker_failed',
    error: 'worker failed: timeout' })
  state.lastError = 'octo poll failed'
}

test('GET engine/inbox derives the five kinds and supports read/resolve with blocking guard', async (t) => {
  const { handler } = await startApi(t, seedGateAndFailure)
  const status = await call(handler, 'GET', `${API}/engine/status`)
  assert.deepEqual(status.json.inbox, { blocking: 2, system: 2, unread: 4 })
  const inbox = await call(handler, 'GET', `${API}/engine/inbox`)
  assert.equal(inbox.status, 200)
  assert.deepEqual(inbox.json.counts, { blocking: 2, system: 2, unread: 4 })
  // Blocking first (gate urgent before accept normal), then system by priority (engine high before failure normal).
  assert.deepEqual(inbox.json.items.map(item => item.kind), ['gate', 'accept', 'engine', 'failure'])
  const gate = inbox.json.items[0]
  assert.equal(gate.title, '闸门 backend 未通过，等待你处理')
  assert.match(gate.summary, /BUILD FAILURE/)
  assert.deepEqual(gate.refs, { ticketId: 'tkt_gate', runId: 'run_gate' })

  const read = await call(handler, 'POST', `${API}/engine/inbox/${gate.id}/read`)
  assert.equal(read.status, 200)
  assert.ok(Number.isFinite(Date.parse(read.json.item.readAt)))
  const readAgain = await call(handler, 'POST', `${API}/engine/inbox/${gate.id}/read`)
  assert.equal(readAgain.status, 200)
  assert.equal(readAgain.json.item.readAt, read.json.item.readAt)

  const blocked = await call(handler, 'POST', `${API}/engine/inbox/${gate.id}/resolve`, { action: 'manual' })
  assert.equal(blocked.status, 409)
  const failure = inbox.json.items.find(item => item.kind === 'failure')
  const resolved = await call(handler, 'POST', `${API}/engine/inbox/${failure.id}/resolve`, { action: 'manual', note: 'seen' })
  assert.equal(resolved.status, 200)
  assert.ok(Number.isFinite(Date.parse(resolved.json.item.resolvedAt)))
  assert.equal(resolved.json.item.resolvedAction, 'manual')

  const after = await call(handler, 'GET', `${API}/engine/inbox`)
  assert.deepEqual(after.json.items.map(item => item.kind), ['gate', 'accept', 'engine'])
  assert.deepEqual(after.json.counts, { blocking: 2, system: 1, unread: 2 })
  // Read state survives a refresh: the derived item is upserted, not recreated.
  assert.ok(after.json.items.find(item => item.kind === 'gate').readAt)
  const missing = await call(handler, 'POST', `${API}/engine/inbox/nope/read`)
  assert.equal(missing.status, 404)
})

test('GET engine/inbox carries goalId on ticket refs for cockpit grouping', async (t) => {
  const { handler } = await startApi(t, state => {
    state.tickets.tkt_goal = { id: 'tkt_goal', title: '目标里的闸门工单', status: 'gate-blocked', goalId: 'G-000001',
      createdAt: hoursAgo(0.2), updatedAt: hoursAgo(0.2),
      pendingGate: { name: 'backend', command: 'mvn test', exitCode: 1, timedOut: false, durationMs: 1200,
        outputTail: 'BUILD FAILURE', at: hoursAgo(0.2) } }
    state.ticketOrder.push('tkt_goal')
  })
  const inbox = await call(handler, 'GET', `${API}/engine/inbox`)
  assert.equal(inbox.status, 200)
  const item = inbox.json.items.find(row => row.refs?.ticketId === 'tkt_goal')
  assert.ok(item, JSON.stringify(inbox.json.items))
  assert.equal(item.kind, 'gate')
  assert.equal(item.refs.goalId, 'G-000001')
})

test('POST engine/ticket/:id/gate validates the action and stops a parked gate', async (t) => {
  const { handler } = await startApi(t, seedGateAndFailure)
  // A parked gate is an attention state: the host stage counters must agree with the client's waiting group.
  const waiting = await call(handler, 'GET', `${API}/engine/tickets?stage=waiting`)
  assert.ok(waiting.json.items.some(ticket => ticket.id === 'tkt_gate'), JSON.stringify(waiting.json.items.map(ticket => ticket.id)))
  const invalid = await call(handler, 'POST', `${API}/engine/ticket/tkt_gate/gate`, { action: 'nope' })
  assert.equal(invalid.status, 400)
  const notParked = await call(handler, 'POST', `${API}/engine/ticket/tkt_wait/gate`, { action: 'release' })
  assert.equal(notParked.status, 409)
  assert.match(notParked.json.error, /not waiting for a gate decision/)
  const missing = await call(handler, 'POST', `${API}/engine/ticket/tkt_missing/gate`, { action: 'stop' })
  assert.equal(missing.status, 404)

  // `wait:true` keeps the synchronous form this test needs to read the run it produced (the default is 202; see the
  // background-gate test below).
  const stopped = await call(handler, 'POST', `${API}/engine/ticket/tkt_gate/gate`, { action: 'stop', note: 'abandon', wait: true })
  assert.equal(stopped.status, 200)
  assert.equal(stopped.json.run.stopReason, 'stopped')
  assert.equal(stopped.json.ticket.status, 'failed')
  const detail = await call(handler, 'GET', `${API}/engine/ticket/tkt_gate`)
  assert.equal(detail.json.ticket.status, 'failed')
  assert.equal(detail.json.runs[0].stopReason, 'stopped')
  assert.equal(detail.json.ticket.pendingGate, undefined)
  // The gate item is auto-resolved; the failed run becomes a non-blocking system item on the next poll.
  const status = await call(handler, 'GET', `${API}/engine/status`)
  assert.equal(status.json.inbox.blocking, 1)
})

test('a gate decision answers 202 and finishes in the background', async (t) => {
  const { handler } = await startApi(t, seedGateAndFailure)
  // `release` runs the whole post-gate delivery (commit, push, MR), so the request must not wait for it: the panel
  // polls the Ticket like it does after `/run` and `/publish`.
  const started = await call(handler, 'POST', `${API}/engine/ticket/tkt_gate/gate`, { action: 'stop', note: 'abandon' })
  assert.equal(started.status, 202)
  assert.deepEqual(started.json, { started: true, ticketId: 'tkt_gate', action: 'stop' })
})

// ---------------------------------------------------------------------------
// P1: signals, operation ledger, checkpoint resume and worker questions.
// ---------------------------------------------------------------------------

function seedSignalLog() {
  const at = hoursAgo(1)
  return {
    schemaVersion: 1,
    items: {
      sig_1: { id: 'sig_1', source: 'octo', type: 'message.received', externalId: 'chat-1:msg-1', scopeKey: 'octo:chat-1',
        entryPoint: 'sync', address: { channelId: 'chat-1', messageId: 'msg-1' }, occurredAt: at, receivedAt: at,
        candidate: { channelId: 'chat-1', fromUid: 'u1', text: '生产库执行 DDL', messageId: 'msg-1', seq: 1 },
        payload: { text: '生产库执行 DDL' }, status: 'skipped', skipReason: 'senderNotAllowed', attempts: 1, createdAt: at },
      sig_2: { id: 'sig_2', source: 'octo', type: 'message.received', externalId: 'chat-1:msg-2', scopeKey: 'octo:chat-1',
        entryPoint: 'sync', address: { channelId: 'chat-1', messageId: 'msg-2' }, occurredAt: hoursAgo(30), receivedAt: hoursAgo(30),
        candidate: { channelId: 'chat-1', fromUid: 'u1', text: '旧信号', messageId: 'msg-2', seq: 2 },
        payload: { text: '旧信号' }, status: 'processed', decisionId: 'dec_ok', reason: [{ code: 'explicit' }],
        attempts: 1, createdAt: hoursAgo(30) },
    },
    byKey: { 'octo|chat-1:msg-1': 'sig_1' },
  }
}

function seedOperations() {
  return {
    schemaVersion: 1,
    items: {
      op_1: { id: 'op_1', ticketId: 'tkt_wait', status: 'deployed', trigger: 'manual', startedAt: hoursAgo(0.5),
        steps: [{ name: 'worker', state: 'ok' }], trace: [{ type: 'tool_call', name: 'bash' }],
        handoff: { summary: '修复完成' }, checkpoint: { step: 'finish', phase: 'done' } },
    },
    order: ['op_1'],
  }
}

test('GET engine/signals reads the raw log and GET engine/signal/:id returns one fact', async (t) => {
  const { handler } = await startApi(t, undefined, { 'signal-log.json': seedSignalLog() })
  const list = await call(handler, 'GET', `${API}/engine/signals?status=skipped`)
  assert.equal(list.status, 200)
  assert.equal(list.json.items.length, 1)
  assert.equal(list.json.items[0].id, 'sig_1')
  assert.equal(list.json.items[0].skipReason, 'senderNotAllowed')
  const one = await call(handler, 'GET', `${API}/engine/signal/sig_1`)
  assert.equal(one.status, 200)
  assert.equal(one.json.signal.id, 'sig_1')
  assert.equal(one.json.decision, null)
  const missing = await call(handler, 'GET', `${API}/engine/signal/nope`)
  assert.equal(missing.status, 404)
})

test('POST engine/signal/:id/replay re-judges a skipped signal and records a decision', async (t) => {
  const { handler } = await startApi(t, undefined, { 'signal-log.json': seedSignalLog() })
  const replay = await call(handler, 'POST', `${API}/engine/signal/sig_1/replay`, {})
  assert.equal(replay.status, 200)
  assert.ok(replay.json.decision?.id)
  assert.ok(replay.json.decision?.pipelineVersion)
  assert.equal(replay.json.signal.decisionId, replay.json.decision.id)
  const missing = await call(handler, 'POST', `${API}/engine/signal/nope/replay`, {})
  assert.equal(missing.status, 404)
})

test('GET engine/operations exposes the full ledger and one operation', async (t) => {
  const { handler } = await startApi(t, undefined, { 'operations.json': seedOperations() })
  const list = await call(handler, 'GET', `${API}/engine/operations?ticketId=tkt_wait`)
  assert.equal(list.status, 200)
  assert.deepEqual(list.json.items.map(run => run.id), ['op_1'])
  const one = await call(handler, 'GET', `${API}/engine/operation/op_1`)
  assert.equal(one.status, 200)
  assert.equal(one.json.operation.trace[0].name, 'bash')
  const missing = await call(handler, 'GET', `${API}/engine/operation/nope`)
  assert.equal(missing.status, 404)
})

test('resume/answer validate state and accept intents passes through', async (t) => {
  const { handler } = await startApi(t)
  const resume = await call(handler, 'POST', `${API}/engine/ticket/tkt_wait/resume`, {})
  assert.equal(resume.status, 409)
  const answerMissing = await call(handler, 'POST', `${API}/engine/ticket/tkt_missing/answer`, { answer: 'A' })
  assert.equal(answerMissing.status, 404)
  const empty = await call(handler, 'POST', `${API}/engine/ticket/tkt_wait/answer`, { answer: '  ' })
  assert.equal(empty.status, 400)
  const rejected = await call(handler, 'POST', `${API}/engine/ticket/tkt_wait/accept`, { ok: false, note: '缺证据',
    intents: ['no-evidence', 'bogus'] })
  assert.equal(rejected.status, 200)
  assert.equal(rejected.json.ticket.links.acceptance.ok, false)
})

// ---------------------------------------------------------------------------
// P2: per-Ticket automation and signal quality labels.
// ---------------------------------------------------------------------------

test('POST engine/ticket/:id/automation normalizes and validates the schedule', async (t) => {
  const { handler } = await startApi(t)
  const saved = await call(handler, 'POST', `${API}/engine/ticket/tkt_wait/automation`, {
    mode: 'heartbeat', enabled: true, intervalMinutes: 30, maxExecutions: 3,
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.automation.mode, 'heartbeat')
  assert.equal(saved.json.automation.enabled, true)
  assert.equal(saved.json.automation.intervalMinutes, 30)
  assert.equal(saved.json.automation.maxExecutions, 3)
  assert.ok(Number.isFinite(Date.parse(saved.json.automation.nextAt)))
  assert.ok(Array.isArray(saved.json.ticket.activities))
  assert.ok(saved.json.ticket.activities.some(activity => /自动化/.test(activity.detail ?? '')))
  const invalid = await call(handler, 'POST', `${API}/engine/ticket/tkt_wait/automation`, { mode: 'schedule', enabled: true, at: '25:99' })
  assert.equal(invalid.status, 409)
  const missing = await call(handler, 'POST', `${API}/engine/ticket/tkt_missing/automation`, { mode: 'off' })
  assert.equal(missing.status, 404)
})

test('POST engine/signal/:id/label appends a quality label and counts it', async (t) => {
  const { handler } = await startApi(t, undefined, { 'signal-log.json': seedSignalLog() })
  const labeled = await call(handler, 'POST', `${API}/engine/signal/sig_1/label`, { label: 'false_wake', note: '不是给 agent 的活' })
  assert.equal(labeled.status, 200)
  assert.equal(labeled.json.signal.labels.length, 1)
  assert.equal(labeled.json.signal.labels[0].label, 'false_wake')
  assert.equal(labeled.json.signal.labels[0].note, '不是给 agent 的活')
  const list = await call(handler, 'GET', `${API}/engine/signals`)
  assert.equal(list.json.counts.labels.false_wake, 1)
  assert.equal(list.json.counts.labels.correct, 0)
  assert.equal(list.json.items[0].labels.length, 1)
  const invalid = await call(handler, 'POST', `${API}/engine/signal/sig_1/label`, { label: 'nope' })
  assert.equal(invalid.status, 409)
  const missing = await call(handler, 'POST', `${API}/engine/signal/nope/label`, { label: 'correct' })
  assert.equal(missing.status, 404)
})

// ---------------------------------------------------------------------------
// P2-9: run-quality metrics endpoint.
// ---------------------------------------------------------------------------

function seedMetricsOperations() {
  return {
    schemaVersion: 1,
    items: {
      op_ok: { id: 'op_ok', ticketId: 'tkt_wait', status: 'deployed', trigger: 'manual', startedAt: hoursAgo(2),
        completedAt: hoursAgo(1.9), stopReason: 'done' },
      op_fail: { id: 'op_fail', ticketId: 'tkt_run', status: 'failed', trigger: 'auto', startedAt: hoursAgo(1),
        completedAt: hoursAgo(0.95), stopReason: 'gate_failed', error: 'backend gate failed (exit 1)',
        repair: { attempts: 1, max: 1, status: 'exhausted' } },
    },
    order: ['op_ok', 'op_fail'],
  }
}

test('GET engine/metrics aggregates runs and rejects an unknown window', async (t) => {
  const { handler } = await startApi(t, undefined, { 'operations.json': seedMetricsOperations() })
  const metrics = await call(handler, 'GET', `${API}/engine/metrics?window=24h`)
  assert.equal(metrics.status, 200)
  assert.equal(metrics.json.window, '24h')
  assert.equal(metrics.json.runs.total, 2)
  assert.equal(metrics.json.runs.succeeded, 1)
  assert.equal(metrics.json.runs.failed, 1)
  assert.equal(metrics.json.runs.repaired, 1)
  assert.equal(metrics.json.runs.repairExhausted, 1)
  assert.equal(metrics.json.triggers.manual, 1)
  assert.equal(metrics.json.triggers.auto, 1)
  assert.equal(metrics.json.stopReasons.done, 1)
  assert.equal(metrics.json.failureReasons.length, 1)
  assert.match(metrics.json.failureReasons[0].reason, /backend gate failed/)
  assert.equal(metrics.json.cost.available, false)
  assert.ok(Number.isFinite(metrics.json.duration.avgMs))
  const all = await call(handler, 'GET', `${API}/engine/metrics?window=all`)
  assert.equal(all.status, 200)
  assert.equal(all.json.windowStart, undefined)
  const invalid = await call(handler, 'GET', `${API}/engine/metrics?window=bad`)
  assert.equal(invalid.status, 400)
})

// P1 §3.2: the on-demand diff behind the Ticket's "what changed" view.
// ---------------------------------------------------------------------------

test('GET engine/evidence/:id serves an empty round list for a ticket without evidence, 404 for unknown ids', async (t) => {
  const { handler } = await startApi(t)
  // A ticket that exists but never delivered anything is not a read failure: the detail page turns an empty
  // round list into its "no persisted evidence yet" hint, while a 404 would surface as the retry error state.
  const empty = await call(handler, 'GET', `${API}/engine/evidence/tkt_wait`)
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.json, { ticketId: 'tkt_wait', rounds: [] })
  const unknown = await call(handler, 'GET', `${API}/engine/evidence/tkt_missing`)
  assert.equal(unknown.status, 404)
  assert.match(unknown.json.error, /没有这段交付证据/)
})

test('GET engine/ticket/:id/diff reads the run worktree diff and 404s an unknown Ticket', async (t) => {
  const repo = await mkdtemp(join(tmpdir(), 'superagent-diff-route-'))
  const git = (...args) => run('git', args, { cwd: repo }).then(result => String(result.stdout).trim())
  t.after(async () => { await rm(repo, { recursive: true, force: true }) })
  await git('init', '-b', 'dev')
  await git('config', 'user.name', 'Test')
  await git('config', 'user.email', 'test@example.com')
  await writeFile(join(repo, 'a.txt'), 'one\n')
  await git('add', '-A')
  await git('commit', '-m', 'init')
  const baseSha = await git('rev-parse', 'HEAD')
  await writeFile(join(repo, 'a.txt'), 'one\ntwo\n')
  await writeFile(join(repo, 'b.txt'), 'new file\n')

  const { handler } = await startApi(t, (state) => {
    state.tickets.tkt_diff = { id: 'tkt_diff', title: 'diff 工单', status: 'ready', createdAt: hoursAgo(1),
      updatedAt: hoursAgo(1), origin: {} }
    state.ticketOrder = [...(state.ticketOrder ?? []), 'tkt_diff']
    state.runs = [
      { id: 'run_gone', ticketId: 'tkt_diff', status: 'dry-run', dryRun: true, startedAt: hoursAgo(2),
        worktree: `${repo}-cleaned`, baseSha, changedPaths: [] },
      { id: 'run_diff', ticketId: 'tkt_diff', status: 'dry-run', dryRun: true, startedAt: hoursAgo(1),
        worktree: repo, baseSha, changedPaths: ['a.txt', 'b.txt'] },
      ...(state.runs ?? [])]
  })

  const res = await call(handler, 'GET', `${API}/engine/ticket/tkt_diff/diff`)
  assert.equal(res.status, 200)
  assert.equal(res.json.available, true)
  assert.equal(res.json.runId, 'run_diff')
  assert.equal(res.json.baseSha, baseSha)
  assert.match(res.json.diff, /^\+two$/m)
  assert.match(res.json.diff, /b\/b\.txt/)
  assert.deepEqual(res.json.files.map(file => file.path).sort(), ['a.txt', 'b.txt'])

  // `?path=` narrows the response to the one file the panel's file row asked for.
  const one = await call(handler, 'GET', `${API}/engine/ticket/tkt_diff/diff?path=a.txt`)
  assert.equal(one.status, 200)
  assert.equal(one.json.path, 'a.txt')
  assert.deepEqual(one.json.files.map(file => file.path), ['a.txt'])
  assert.ok(!one.json.diff.includes('b/b.txt'))

  // A pinned run does not borrow the current worktree or a later delivery patch.
  const unavailable = await call(handler, 'GET', `${API}/engine/ticket/tkt_diff/diff?runId=run_gone`)
  assert.equal(unavailable.status, 200)
  assert.equal(unavailable.json.available, false)
  assert.equal(unavailable.json.reason, 'no-frozen-candidate')
  assert.equal(unavailable.json.runId, 'run_gone')
  assert.equal(unavailable.json.diff, undefined)
  const mismatch = await call(handler, 'GET', `${API}/engine/ticket/tkt_diff/diff?runId=run_diff&candidateId=cand_wrong`)
  assert.equal(mismatch.status, 200)
  assert.equal(mismatch.json.reason, 'candidate-mismatch')
  assert.equal(mismatch.json.diff, undefined)

  const missing = await call(handler, 'GET', `${API}/engine/ticket/tkt_missing/diff`)
  assert.equal(missing.status, 404)
})

// P2: "add a requirement and rerun" — the route validates the Ticket state before any run starts.
// ---------------------------------------------------------------------------

test('POST engine/ticket/:id/revision 404s an unknown Ticket and 409s a Ticket without a revision slot', async (t) => {
  const { handler } = await startApi(t, (state) => {
    // A parked question owns the Ticket: no revision slot (the answer flow is the way in).
    state.tickets.tkt_answer = { id: 'tkt_answer', title: '等待回答的工单', status: 'awaiting-answer',
      createdAt: hoursAgo(1), updatedAt: hoursAgo(1), origin: {} }
  })
  const missing = await call(handler, 'POST', `${API}/engine/ticket/tkt_missing/revision`, { text: '再改' })
  assert.equal(missing.status, 404)
  const empty = await call(handler, 'POST', `${API}/engine/ticket/tkt_wait/revision`, { text: '   ' })
  assert.equal(empty.status, 409)
  assert.match(empty.json.error, /不能为空/)
  // Validation fails before executeTicket is ever called for a Ticket that has no revision slot.
  const parked = await call(handler, 'POST', `${API}/engine/ticket/tkt_answer/revision`, { text: '再改' })
  assert.equal(parked.status, 409)
  assert.match(parked.json.error, /回答/)
})

// AC-01: routing is a three-part decision (deliverable / capabilities / backend). The creation form previews it and a
// manual choice is persisted, but the Host refuses choices it cannot honour instead of silently ignoring them.
test('engine/route previews routing without creating anything', async t => {
  const { handler, stateDir } = await startApi(t)
  const before = await readFile(join(stateDir, 'live-state.json'), 'utf8')
  const preview = await call(handler, 'POST', `${API}/engine/route`, {
    title: '修复网页登录失败并补测试', body: '需要联网查文档' })
  assert.equal(preview.status, 200)
  assert.equal(preview.json.route.deliverable, 'change')
  assert.equal(preview.json.route.bot, 'write')
  assert.deepEqual(preview.json.route.capabilities, ['edit', 'exec', 'web'])
  assert.equal(preview.json.route.backend, 'dsh')
  assert.deepEqual(preview.json.options.deliverables, ['change', 'report'])
  // Preview is read-only: no Ticket, no run, no state write.
  assert.equal(await readFile(join(stateDir, 'live-state.json'), 'utf8'), before)

  const readOnly = await call(handler, 'POST', `${API}/engine/route`, {
    title: '分析登录失败', body: '只分析原因，不要修改代码' })
  assert.equal(readOnly.json.route.deliverable, 'report')
  assert.equal(readOnly.json.route.bot, 'read-only')
  // The route always applies now: the old single/suggest/auto mode is gone, so a non-manual choice reads `default`.
  assert.equal(readOnly.json.route.mode, 'default')
  assert.equal(readOnly.json.route.applied, true)
})

test('engine/ticket validates and persists a manual routing choice', async t => {
  // Manual creation still goes through the intake rules, which know the watched source; the shared fixture watches none.
  const live = { enabled: false, paused: false,
    octo: { watchChatIds: ['chat-1'], allowAnyHuman: true, cliPath: '/bin/true' },
    executor: { enabled: true },
    repos: [{ id: 'web-app', name: 'web-app', kind: 'web', repo: '/tmp/web-app' }] }
  const { handler, stateDir } = await startApi(t, undefined, { 'live.json': live })
  const created = await call(handler, 'POST', `${API}/engine/ticket`, {
    title: '修复银行账户必填', body: '保存收款单时校验银行账户必填', route: { deliverable: 'report' } })
  assert.equal(created.status, 200, created.raw)
  assert.equal(created.json.route.deliverable, 'report')
  assert.equal(created.json.route.bot, 'read-only')
  const id = created.json.ticket.id
  const state = JSON.parse(await readFile(join(stateDir, 'live-state.json'), 'utf8'))
  assert.deepEqual(state.tickets[id].routeSelection, { deliverable: 'report' })
  // The detail preview uses the saved selection, so reopening the Ticket does not show a different route.
  const detail = await call(handler, 'GET', `${API}/engine/ticket/${id}`)
  assert.equal(detail.status, 200)
  assert.deepEqual(detail.json.routeSelection, { deliverable: 'report' })
  assert.equal(detail.json.routePreview.deliverable, 'report')

  const badDeliverable = await call(handler, 'POST', `${API}/engine/ticket`,
    { title: 'x', body: 'y', route: { deliverable: 'someday' } })
  assert.equal(badDeliverable.status, 400)
  const badBackend = await call(handler, 'POST', `${API}/engine/ticket`,
    { title: 'x', body: 'y', route: { backend: 'codex' } })
  assert.equal(badBackend.status, 400)
  const badShape = await call(handler, 'POST', `${API}/engine/ticket`, { title: 'x', body: 'y', route: ['dsh'] })
  assert.equal(badShape.status, 400)
  const stateAfter = JSON.parse(await readFile(join(stateDir, 'live-state.json'), 'utf8'))
  assert.equal(stateAfter.tickets[id] !== undefined, true)
  assert.equal(Object.keys(stateAfter.tickets).length, Object.keys(state.tickets).length)
})

// AC-02/03: stop is a durable, idempotent request; the host never reports "stopped" before the executor has ended the
// run, and a Ticket with nothing active refuses the request.
test('POST engine/ticket/:id/stop records a durable stop request', async t => {
  const live = { enabled: false, paused: false,
    octo: { watchChatIds: ['chat-1'], allowAnyHuman: true, cliPath: '/bin/true' },
    executor: { enabled: true },
    repos: [{ id: 'web-app', name: 'web-app', kind: 'web', repo: '/tmp/web-app' }] }
  const { handler } = await startApi(t, undefined, { 'live.json': live })
  const created = await call(handler, 'POST', `${API}/engine/ticket`,
    { title: '修复排队中的问题', body: '修复保存校验' })
  assert.equal(created.status, 200)
  const id = created.json.ticket.id
  const stopped = await call(handler, 'POST', `${API}/engine/ticket/${id}/stop`, { note: '不需要了' })
  assert.equal(stopped.status, 200)
  assert.equal(stopped.json.stopping, false)
  // A queued Ticket has no worker to abort: the request ends that queue entry and records the confirmation, so the
  // panel never keeps showing "正在停止" for something that will never run (AC-03).
  assert.equal(stopped.json.ticket.status, 'ready')
  assert.equal(stopped.json.ticket.stopRequested, undefined)
  assert.equal(stopped.json.ticket.stop.note, '不需要了')
  assert.ok(stopped.json.ticket.stop.confirmedAt)
  const again = await call(handler, 'POST', `${API}/engine/ticket/${id}/stop`, {})
  assert.equal(again.status, 200)
  assert.equal(again.json.stopping, false)
  assert.equal(again.json.ticket.status, 'ready')
  const detail = await call(handler, 'GET', `${API}/engine/ticket/${id}`)
  assert.equal(detail.json.ticket.status, 'ready')
  assert.equal(detail.json.ticket.stopRequested, undefined)
  assert.equal(detail.json.activities.some(item => item.detail === '已停止排队中的工单'), true)
  const closed = await call(handler, 'POST', `${API}/engine/ticket/tkt_done/stop`, {})
  assert.equal(closed.status, 409)
  const missing = await call(handler, 'POST', `${API}/engine/ticket/nope/stop`, {})
  assert.equal(missing.status, 404)
})

test('engine/ticket rejects a manual backend it cannot honour instead of silently switching', async t => {
  const live = { enabled: false, paused: false,
    octo: { watchChatIds: ['chat-1'], allowAnyHuman: true, cliPath: '/bin/true' },
    executor: { enabled: true, workers: { dsh: {}, claude: {} },
      routing: { mode: 'auto', defaultBackend: 'dsh', preferences: [] } },
    repos: [{ id: 'web-app', name: 'web-app', kind: 'web', repo: '/tmp/web-app' }] }
  const { handler, stateDir } = await startApi(t, undefined, { 'live.json': live })
  const before = JSON.parse(await readFile(join(stateDir, 'live-state.json'), 'utf8'))
  const ticketsBefore = Object.keys(before.tickets ?? {}).length
  // A backend that is not enabled here cannot be honoured: refused at creation, never quietly swapped for the default.
  const rejected = await call(handler, 'POST', `${API}/engine/ticket`, {
    title: '修复网页登录问题，需要联网查文档', body: '修复网页登录问题，需要联网查文档',
    route: { backend: 'codex' } })
  assert.equal(rejected.status, 400)
  assert.match(rejected.json.error, /后端未启用：codex/)
  const afterReject = JSON.parse(await readFile(join(stateDir, 'live-state.json'), 'utf8'))
  assert.equal(Object.keys(afterReject.tickets ?? {}).length, ticketsBefore)

  // A manual choice that can be honoured stands: Claude runs with its own full toolset, so a web-carrying Ticket is
  // its own run, not the default backend's.
  const accepted = await call(handler, 'POST', `${API}/engine/ticket`, {
    title: '修复网页登录问题，需要联网查文档', body: '修复网页登录问题，需要联网查文档',
    route: { backend: 'claude' } })
  assert.equal(accepted.status, 200)
  assert.equal(accepted.json.ticket.routePreview.backend, 'claude')
  assert.equal(accepted.json.ticket.routePreview.applied, true)
})

// AC-06: eval filters intersect before paging; counts stay for the filtered set and the row still names its trigger.
test('GET engine/decisions filters by text, repository, reason and time range', async t => {
  const { handler } = await startApi(t)
  const all = await call(handler, 'GET', `${API}/engine/decisions?limit=1`)
  assert.equal(all.status, 200)
  assert.equal(all.json.total, 3)
  assert.equal(all.json.items.length, 1)
  const page2 = await call(handler, 'GET', `${API}/engine/decisions?limit=1&offset=1`)
  assert.notEqual(page2.json.items[0].id, all.json.items[0].id)
  const text = await call(handler, 'GET', `${API}/engine/decisions?q=${encodeURIComponent('DDL')}`)
  assert.deepEqual(text.json.items.map(item => item.id), ['dec_risk'])
  const reason = await call(handler, 'GET', `${API}/engine/decisions?reason=highRisk`)
  assert.deepEqual(reason.json.items.map(item => item.id), ['dec_risk'])
  const repo = await call(handler, 'GET', `${API}/engine/decisions?repo=web-app`)
  assert.equal(repo.json.total, 3)
  const foreign = await call(handler, 'GET', `${API}/engine/decisions?repo=other`)
  assert.equal(foreign.json.total, 0)
  const early = await call(handler, 'GET', `${API}/engine/decisions?from=${encodeURIComponent(hoursAgo(20))}`)
  assert.deepEqual(early.json.items.map(item => item.id), ['dec_ok', 'dec_risk'])
  const late = await call(handler, 'GET', `${API}/engine/decisions?to=${encodeURIComponent(hoursAgo(20))}`)
  assert.deepEqual(late.json.items.map(item => item.id), ['dec_old'])
  const none = await call(handler, 'GET', `${API}/engine/decisions?q=${encodeURIComponent('不存在')}`)
  assert.deepEqual(none.json.items, [])
  assert.equal(none.json.total, 0)
  assert.equal(await page2.json.counts.all, 3)
  assert.equal(none.json.filters.q, '不存在')
})

test('same-origin guard compares hosts so an HTTPS proxy origin is accepted', async (t) => {
  const { handler } = await startApi(t)
  const ok = await call(handler, 'GET', `${API}/engine/status`, undefined, { origin: 'https://127.0.0.1:56897' })
  assert.equal(ok.status, 200)
  const bad = await call(handler, 'GET', `${API}/engine/status`, undefined, { origin: 'https://evil.example' })
  assert.equal(bad.status, 403)
})

test('a malformed path escape is a 400, not a 500', async (t) => {
  const { handler } = await startApi(t)
  const response = await call(handler, 'GET', `${API}/engine/tickets/%E0%A4%A`)
  assert.equal(response.status, 400)
  assert.match(response.json.error, /URL encoding/)
})

// ---------------------------------------------------------------------------
// D2-01 / D2-03 / D2-08: concurrent settings saves, the publish preflight and the accept cleanup status.
// ---------------------------------------------------------------------------

test('two concurrent settings saves both answer 200 and both land in live.json (D2-01)', async (t) => {
  const { handler, stateDir } = await startApi(t)
  const [first, second] = await Promise.all([
    call(handler, 'POST', `${API}/engine/settings`, { 'executor.timeoutMs': 900_000 }),
    call(handler, 'POST', `${API}/engine/settings`, { 'executor.maxRepairRounds': 3 }),
  ])
  assert.equal(first.status, 200, first.raw)
  assert.equal(second.status, 200, second.raw)
  const saved = JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8'))
  assert.equal(saved.executor.timeoutMs, 900_000)
  assert.equal(saved.executor.maxRepairRounds, 3)
})

test('AC-FIX-RUNTIME-02：未核对的退出同步拒绝启动，核对后放行且旧 run 保留（API）', async (t) => {
  const { handler } = await startApi(t, (state) => {
    state.tickets.tkt_unverified = { id: 'tkt_unverified', title: '待核对退出', status: 'ready',
      createdAt: hoursAgo(1), updatedAt: hoursAgo(0.2), repoId: 'web-app', runId: 'run_unverified', links: {} }
    state.ticketOrder.push('tkt_unverified')
    state.runs.push({ id: 'run_unverified', ticketId: 'tkt_unverified', status: 'interrupted',
      startedAt: hoursAgo(0.2), interruption: { canResume: false, reason: 'worker_exit_unverified' } })
  })
  const rejected = await call(handler, 'POST', `${API}/engine/ticket/tkt_unverified/run`, { dryRun: false, wait: true })
  assert.equal(rejected.status, 409, rejected.raw)
  assert.equal(rejected.json.code, 'run_exit_unverified')
  assert.equal(rejected.json.runId, 'run_unverified')
  assert.equal(rejected.json.errorI18n.code, 'executor.run-exit-unverified-start')
  assert.equal(rejected.json.started, undefined)
  const missing = await call(handler, 'POST', `${API}/engine/ticket/tkt_unverified/acknowledge-run`,
    { runId: 'run_unverified', reason: '   ' })
  assert.equal(missing.status, 400, missing.raw)
  assert.equal(missing.json.errorI18n.code, 'routes.acknowledge-reason-required')
  const stale = await call(handler, 'POST', `${API}/engine/ticket/tkt_unverified/acknowledge-run`,
    { runId: 'run_other', reason: '核对' })
  assert.equal(stale.status, 409, stale.raw)
  const acked = await call(handler, 'POST', `${API}/engine/ticket/tkt_unverified/acknowledge-run`,
    { runId: 'run_unverified', reason: '确认原 worker 已退出', by: 'operator-a' })
  assert.equal(acked.status, 200, acked.raw)
  assert.equal(acked.json.already, false)
  assert.equal(acked.json.acknowledgement.runId, 'run_unverified')
  assert.equal(acked.json.acknowledgement.by, 'operator-a')
  assert.equal(acked.json.acknowledgement.reason, '确认原 worker 已退出')
  assert.ok(acked.json.acknowledgement.at)
  assert.equal(acked.json.ticket.links.runChecks.run_unverified.by, 'operator-a')
  const again = await call(handler, 'POST', `${API}/engine/ticket/tkt_unverified/acknowledge-run`,
    { runId: 'run_unverified', reason: '再次核对', by: 'operator-b' })
  assert.equal(again.status, 200, again.raw)
  assert.equal(again.json.already, true)
  assert.equal(again.json.acknowledgement.by, 'operator-a')
  const started = await call(handler, 'POST', `${API}/engine/ticket/tkt_unverified/run`, { dryRun: true, wait: true })
  assert.notEqual(started.status, 409, started.raw)
  assert.ok([200, 202].includes(started.status), started.raw)
})

test('a second concurrent run of one Ticket answers 409 in Chinese, not a 500 (D2-02)', async (t) => {
  // A real work tree keeps the first run in flight long enough for the second request to meet the claim; the slow
  // prepare command widens that window instead of racing two near-instant failures.
  const repoDir = await mkdtemp(join(tmpdir(), 'superagent-run-repo-'))
  t.after(() => rm(repoDir, { recursive: true, force: true }))
  await run('git', ['init', '-q', '-b', 'main', repoDir])
  await writeFile(join(repoDir, 'README.md'), 'seed\n')
  await run('git', ['-C', repoDir, 'add', '-A'])
  await run('git', ['-C', repoDir, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', 'seed'])
  const { handler } = await startApi(t, (state) => {
    state.tickets.tkt_busy = { id: 'tkt_busy', title: '并发触发', status: 'ready', createdAt: hoursAgo(1),
      updatedAt: hoursAgo(1), repoId: 'web-app', links: {} }
    state.ticketOrder.push('tkt_busy')
  }, {}, { executor: { enabled: true, allowPush: true },
    repos: [{ id: 'web-app', name: 'web-app', kind: 'web', repo: repoDir, baseBranch: 'main',
      prepareCommand: 'sleep 0.6', gates: [{ name: 'standards', command: 'true' }] }] })
  // Both requests are dispatched in the same tick, so the second one meets the in-flight claim. Before the fix the
  // claim threw a plain Error, the Host mapped it to 500, and the toast showed the internal English phrase.
  const [first, second] = await Promise.all([
    call(handler, 'POST', `${API}/engine/ticket/tkt_busy/run`, { dryRun: false, wait: true }),
    call(handler, 'POST', `${API}/engine/ticket/tkt_busy/run`, { dryRun: false, wait: true }),
  ])
  const busy = first.status === 409 ? first : second
  const started = first === busy ? second : first
  assert.equal(busy.status, 409, busy.raw)
  assert.match(busy.json.error, /工单 tkt_busy 正在执行，请等这次操作结束再试。/)
  assert.ok([200, 202].includes(started.status), started.raw)
})

test('publish refuses unknown, unpublishable and unconfigured Tickets before answering (D2-03)', async (t) => {
  const { handler } = await startApi(t, (state) => {
    state.tickets.tkt_ready = { id: 'tkt_ready', title: '待发布', status: 'ready', createdAt: hoursAgo(1),
      updatedAt: hoursAgo(1), repoId: 'web-app', links: {} }
    state.ticketOrder.push('tkt_ready')
  })
  // `wait:true` must stay JSON even when the run never starts.
  const missing = await call(handler, 'POST', `${API}/engine/ticket/tkt_missing/publish`, { wait: true })
  assert.equal(missing.status, 404)
  assert.match(missing.json.error, /未知工单/)
  const notPublishable = await call(handler, 'POST', `${API}/engine/ticket/tkt_wait/publish`, {})
  assert.equal(notPublishable.status, 409)
  // A delivery that failed after the push (`ci-failed` / `deploy-failed` / `closed`) is publishable, so only a Ticket
  // that is still moving — or already delivered — is refused here.
  assert.match(notPublishable.json.error, /只有待执行、交付失败或已推送的工单可以发布 MR/)
  // The fixture enables the executor but never sets allowPush: publishing still pushes, so it is refused with a way
  // out (enable push, or dismiss and clean up) instead of starting a run that could only fail (D2-06).
  const noPush = await call(handler, 'POST', `${API}/engine/ticket/tkt_ready/publish`, {})
  assert.equal(noPush.status, 409)
  assert.match(noPush.json.error, /未允许推送/)
  assert.match(noPush.json.error, /忽略并清理/)
  const disabled = await call(handler, 'POST', `${API}/engine/settings`, { 'executor.enabled': false })
  assert.equal(disabled.status, 200)
  const noExecutor = await call(handler, 'POST', `${API}/engine/ticket/tkt_ready/publish`, {})
  assert.equal(noExecutor.status, 403)
  assert.match(noExecutor.json.error, /执行器未启用/)
  // The Ticket is untouched: the old behaviour answered 202 and left it `ready` with only a host log line.
  assert.equal((await call(handler, 'GET', `${API}/engine/ticket/tkt_ready`)).json.ticket.status, 'ready')
})

test('a real run is allowed with allowPush=false; publish explains the missing push instead (D2-06)', async (t) => {
  const { handler } = await startApi(t, (state) => {
    state.tickets.tkt_local = { id: 'tkt_local', title: '只本地', status: 'ready', createdAt: hoursAgo(1),
      updatedAt: hoursAgo(1), repoId: 'web-app', links: {} }
    state.ticketOrder.push('tkt_local')
  })
  // `allowPush` decides whether the finished work is pushed, not whether the run happens: the route accepts it and
  // answers 202 like any other asynchronous run (it used to answer 403 and start nothing).
  const run = await call(handler, 'POST', `${API}/engine/ticket/tkt_local/run`, { dryRun: false })
  assert.equal(run.status, 202)
  assert.equal(run.json.started, true)
  // Publishing is the push-only step: it refuses up front, in Chinese, naming both exits.
  const publish = await call(handler, 'POST', `${API}/engine/ticket/tkt_local/publish`, {})
  assert.equal(publish.status, 409)
  assert.match(publish.json.error, /允许推送/)
  assert.match(publish.json.error, /忽略并清理/)
})

test('a refused setting answers 400 in Chinese instead of 500 (N2-02)', async (t) => {
  const { handler } = await startApi(t)
  const outOfRange = await call(handler, 'POST', `${API}/engine/settings`, { 'executor.timeoutMs': 1000 })
  assert.equal(outOfRange.status, 400)
  assert.match(outOfRange.json.error, /timeoutMs/)
  assert.match(outOfRange.json.error, /毫秒/)
  const unknown = await call(handler, 'POST', `${API}/engine/settings`, { 'repo.backend': 'x' })
  assert.equal(unknown.status, 400)
  assert.match(unknown.json.error, /不支持的设置项/)
})

test('accepting reports a cleanup failure as 409 instead of a silent 200 (D2-08)', async (t) => {
  const { handler } = await startApi(t, (state) => {
    state.tickets.tkt_acc = { id: 'tkt_acc', title: '已部署', status: 'deployed', createdAt: hoursAgo(1),
      updatedAt: hoursAgo(0.5), repoId: 'web-app',
      links: { branch: 'feature/tkt_acc', worktree: '/tmp/wt/tkt_acc' } }
    state.ticketOrder.push('tkt_acc')
  })
  const accepted = await call(handler, 'POST', `${API}/engine/ticket/tkt_acc/accept`, { ok: true })
  // The fake repository is not a git work tree, so cleanup fails; the acceptance itself is recorded and the failure
  // is surfaced (the route used to look for a `cleanupFailed` key the engine never returned).
  assert.equal(accepted.status, 409)
  assert.equal(typeof accepted.json.error, 'string')
  assert.ok(accepted.json.error.length > 0)
  const ticket = (await call(handler, 'GET', `${API}/engine/ticket/tkt_acc`)).json.ticket
  assert.equal(ticket.links.acceptance.ok, true)
})

// ---------------------------------------------------------------------------
// Review batch 7 (1.1.9): Host preflights and best-effort routes.
// ---------------------------------------------------------------------------

test('revision refuses a Ticket another executor action is already processing (review P1)', async (t) => {
  // A slow gate keeps the publish claim in flight; the Ticket status is still `ready`, so only the claim check can
  // tell the caller to wait. Before the fix the route appended a revision and launched a run that failed with
  // ticket_busy, visible only in the host log.
  const repoDir = await mkdtemp(join(tmpdir(), 'superagent-rev-repo-'))
  t.after(() => rm(repoDir, { recursive: true, force: true }))
  await run('git', ['init', '-q', '-b', 'main', repoDir])
  await writeFile(join(repoDir, 'README.md'), 'seed\n')
  await run('git', ['-C', repoDir, 'add', '-A'])
  await run('git', ['-C', repoDir, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', 'seed'])
  // Publishing resolves origin/<base> and freezes the candidate with `git commit-tree`, so the repository needs a base
  // ref and a committer identity. CI has neither a remote nor a global git identity: without these the publish aborted
  // before the slow gate and the claim was already gone when the second request arrived, so the fixed 120 ms sleep only
  // passed on machines slow enough to hide it (both matrix jobs went red on the T06 run).
  await run('git', ['-C', repoDir, 'config', 'user.name', 'test'])
  await run('git', ['-C', repoDir, 'config', 'user.email', 'test@local'])
  await run('git', ['-C', repoDir, 'update-ref', 'refs/remotes/origin/main', 'HEAD'])
  const { handler } = await startApi(t, (state) => {
    state.tickets.tkt_rev = { id: 'tkt_rev', title: '追加要求并发', status: 'ready', createdAt: hoursAgo(1),
      updatedAt: hoursAgo(1), repoId: 'web-app', links: { branch: 'feature/tkt_rev', worktree: repoDir } }
    state.ticketOrder.push('tkt_rev')
  }, {}, { executor: { enabled: true, allowPush: true },
    repos: [{ id: 'web-app', name: 'web-app', kind: 'web', repo: repoDir, baseBranch: 'main',
      gates: [{ name: 'standards', command: 'sleep 0.7' }] }] })
  const publishing = call(handler, 'POST', `${API}/engine/ticket/tkt_rev/publish`, {})
  // Wait for the claim itself instead of guessing with a fixed sleep: once `publishing` is on the Ticket the slow gate
  // keeps it there, so the revision below is refused deterministically.
  for (let attempt = 0; attempt < 300 && ticketBusyAction('tkt_rev') === undefined; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(ticketBusyAction('tkt_rev'), 'publishing')
  const busy = await call(handler, 'POST', `${API}/engine/ticket/tkt_rev/revision`, { text: '再改一下' })
  assert.equal(busy.status, 409)
  assert.match(busy.json.error, /请等这次操作结束/)
  // The revision never landed: the Ticket still has no revision slot filled by a request that could not run.
  await publishing
  // Settle the background publish before teardown (the gate is still running when the 409 comes back).
  for (let attempt = 0; attempt < 300 && ticketBusyAction('tkt_rev') !== undefined; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
})

test('POST engine/ticket/:id/run refuses a backend the operator switched off (review P3)', async (t) => {
  const { handler } = await startApi(t, undefined, {}, { executor: { enabled: true,
    workers: { dsh: { enabled: true }, cli: { enabled: false } } } })
  // Same rule as creating a Ticket: the run may not target a switched-off backend, or the only trace is a failed run.
  const refused = await call(handler, 'POST', `${API}/engine/ticket/tkt_run/run`, { dryRun: false, backend: 'cli' })
  assert.equal(refused.status, 400)
  assert.match(refused.json.error, /后端未启用：cli/)
  const enabled = await call(handler, 'POST', `${API}/engine/ticket/tkt_run/run`, { dryRun: false, backend: 'dsh', wait: true })
  assert.notEqual(enabled.status, 400, enabled.raw)
})

test('GET engine/inbox answers with the last snapshot when the refresh cannot persist (review P3)', async (t) => {
  const { handler, stateDir } = await startApi(t)
  // The panel polls the inbox as its clock: a read-only state directory made the refresh throw and the route answered
  // 500, which the UI showed as a retry error instead of stale data.
  await rm(join(stateDir, 'inbox.json'), { force: true })
  await chmod(stateDir, 0o500)
  try {
    const response = await call(handler, 'GET', `${API}/engine/inbox`)
    assert.equal(response.status, 200, response.raw)
    assert.ok(Array.isArray(response.json.items), response.raw)
    assert.equal(typeof response.json.counts, 'object')
  } finally {
    // Restore before the teardown removes the directory.
    await chmod(stateDir, 0o700)
  }
})

const WORKFLOW_SPEC = [
  '## UC-ORD 下单',
  'AC-ORD-001 AC-ORD-002 AC-ORD-003 AC-ORD-004 AC-ORD-005',
  '',
  '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| AC-ORD-001 | 提交订单 | 正常 | 点击 | 生成订单 | 单测 |',
  '| AC-ORD-002 | 库存校验 | 缺货 | 点击 | 提示缺货 | 单测 |',
  '| AC-ORD-003 | 接口签名 | 接口 | 调用 | 返回 200 | 契约 |',
  '| AC-ORD-004 | UAT 走查 | 环境 | 操作 | 可用 | UAT |',
  '| AC-ORD-005 | 人工确认 | 现场 | 验收 | 通过 | 人工 |',
].join('\n')

test('cockpit polling reloads ledger originals read-only and recovers without a validations request', async t => {
  const repoRoot = await mkdtemp(join(tmpdir(), 'superagent-api-readonly-'))
  t.after(() => rm(repoRoot, { recursive: true, force: true }))
  await mkdir(join(repoRoot, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(repoRoot, 'docs/specs/use-cases/orders.md'), WORKFLOW_SPEC)
  const { handler, stateDir } = await startApi(t, undefined, undefined, {
    repos: [{ id: 'wf', repo: repoRoot, workflow: { enabled: true } }],
  })
  const opened = await call(handler, 'POST', `${API}/engine/goals`, { draft: { objective: '只读恢复', repo: 'wf' } })
  assert.equal(opened.status, 200, opened.raw)
  const id = opened.json.goal.id
  await call(handler, 'POST', `${API}/engine/goal/${id}/action`, { action: 'goal.stop', payload: { reason: '只读故障实验' } })
  const file = join(stateDir, 'workflow', id, 'state.json')
  const original = await readFile(file, 'utf8')
  for (const broken of [null, '{invalid']) {
    if (broken === null) await rm(file)
    else await writeFile(file, broken)
    const blocked = await call(handler, 'GET', `${API}/engine/goals`)
    assert.equal(blocked.status, 200, blocked.raw)
    const row = blocked.json.goals.find(entry => entry.id === id)
    assert.ok(row.workflow.readProblem)
    assert.ok(row.projection.progress.readProblem)
    assert.ok(row.projection.progress.conditions.every(entry => entry.state === 'unknown'))
    if (broken === null) await assert.rejects(readFile(file), { code: 'ENOENT' })
    else assert.equal(await readFile(file, 'utf8'), broken)
    await writeFile(file, original)
    const recovered = await call(handler, 'GET', `${API}/engine/goals`)
    assert.equal(recovered.status, 200, recovered.raw)
    const restored = recovered.json.goals.find(entry => entry.id === id)
    assert.equal(restored.workflow.readProblem, undefined)
    assert.equal(restored.projection.progress.readProblem, undefined)
    assert.equal(await readFile(file, 'utf8'), original)
  }
  const brokenRecord = join(stateDir, 'workflow', id, 'records', 'ver_broken-shape.json')
  try {
    for (const value of ['null', '[]', '{invalid']) {
      await writeFile(brokenRecord, value)
      const response = await call(handler, 'GET', `${API}/engine/goals`)
      assert.equal(response.status, 200, response.raw)
      const row = response.json.goals.find(entry => entry.id === id)
      assert.equal(row.workflow.records.unreadable, 1)
      assert.ok(row.workflow.readProblem)
      const records = await call(handler, 'GET', `${API}/engine/goal/${id}/validations`)
      assert.equal(records.status, 200, records.raw)
      assert.equal(records.json.unreadable, 1)
      assert.equal(await readFile(brokenRecord, 'utf8'), value)
      assert.equal(await readFile(file, 'utf8'), original)
    }
  } finally { await rm(brokenRecord, { force: true }) }
  const healthy = await call(handler, 'GET', `${API}/engine/goals`)
  assert.equal(healthy.json.goals.find(entry => entry.id === id).workflow.readProblem, undefined)
})

test('M12：workflow 目标的确认/导入/人工确认/例外经面板路由落账，硬规则被拒', async (t) => {
  const repoRoot = await mkdtemp(join(tmpdir(), 'superagent-api-wf-'))
  await mkdir(join(repoRoot, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(repoRoot, 'docs/specs/use-cases/orders.md'), WORKFLOW_SPEC)
  t.after(() => rm(repoRoot, { recursive: true, force: true }))
  const { handler, stateDir } = await startApi(t, undefined, undefined, {
    repos: [{ id: 'wf', name: 'wf', kind: 'web', repo: repoRoot, verifyMode: 'manual', acceptance: 'merged',
      workflow: { enabled: true, nonWaivable: ['AC-ORD-003'] } }],
  })
  // 证据必须真的可读：AC-SDLC-010 要求引用能落到窗口内的文件上。
  await mkdir(join(stateDir, 'artifacts'), { recursive: true })
  const gateRef = `gate-fixture-00000000-${'0'.repeat(64)}.log`
  await writeFile(join(stateDir, 'artifacts', gateRef), 'ALL PASS\n')
  const opened = await call(handler, 'POST', `${API}/engine/goals`, { draft: { objective: '把下单流程收敛到可部署', repo: 'wf' } })
  assert.equal(opened.status, 200)
  assert.equal(opened.json.goal.workflow.legacy, false)
  assert.equal(opened.json.goal.workflow.pending, false)
  assert.equal(opened.json.goal.workflow.acs.length, 5)
  assert.equal(opened.json.goal.workflow.acs[0].state, 'unverified')
  const id = opened.json.goal.id
  // 还没有确认目标版本：导入被拒（M1 validation-only 只验已确认的提交/部署）。
  const early = await call(handler, 'POST', `${API}/engine/goal/${id}/action`,
    { action: 'workflow.validation.import', payload: { records: [] } })
  assert.equal(early.status, 400)
  const confirmed = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, { action: 'workflow.confirm',
    payload: { target: 'abc1234', expectedRevision: 1, expectedTarget: '', requestId: 'req-confirm' } })
  assert.equal(confirmed.status, 200)
  assert.equal(confirmed.json.workflow.contract.target, 'abc1234')
  // R01：外部导入必须自带被测身份；这里从确认后的投影取绑定值，模拟外部方按契约填写。
  const bound = confirmed.json.workflow
  const record = (acId, over = {}) => ({
    acId, acDigest: (bound.acs.find(ac => ac.id === acId) || {}).digest,
    contractRevision: bound.contract.revision, specDigest: bound.contract.specDigest, target: bound.contract.target,
    verifier: { kind: 'program', id: 'gates' }, method: 'npm run verify',
    observed: 'ok', result: 'passed', evidenceRefs: [gateRef],
    ...(acId === 'AC-ORD-004' ? { deployment: { state: 'success', commit: bound.contract.target,
      environment: bound.contract.environment, deploymentId: 'dep-fixture' } } : {}),
    ...over })
  const imported = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, { action: 'workflow.validation.import',
    payload: { requestId: 'req-a', expectedRevision: bound.contract.revision, expectedTarget: bound.contract.target,
      records: [record('AC-ORD-001'), record('AC-ORD-002'), record('AC-ORD-003'), record('AC-ORD-004')] } })
  assert.equal(imported.status, 200)
  assert.equal(imported.json.created, 4)
  const replay = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, { action: 'workflow.validation.import',
    payload: { requestId: 'req-a', expectedRevision: bound.contract.revision, expectedTarget: bound.contract.target,
      records: [record('AC-ORD-001'), record('AC-ORD-002'), record('AC-ORD-003'), record('AC-ORD-004')] } })
  assert.equal(replay.status, 200)
  assert.equal(replay.json.created, 0)
  // 人工 AC 由人确认；程序记录替不了人的判断（AC-006）
  const humanRejected = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, { action: 'workflow.validation.import',
    payload: { requestId: 'human-rejected-1', expectedRevision: bound.contract.revision,
      expectedTarget: bound.contract.target, records: [record('AC-ORD-005')] } })
  assert.equal(humanRejected.status, 400)
  const human = await call(handler, 'POST', `${API}/engine/goal/${id}/action`,
    { action: 'ac.confirm', payload: { acId: 'AC-ORD-005', result: 'passed', evidence: '现场走过',
      expectedRevision: bound.contract.revision, expectedTarget: bound.contract.target,
      requestId: 'ui-01-api-receipt' } })
  assert.equal(human.status, 200)
  assert.equal(human.json.receipt.kind, 'verification')
  assert.equal(human.json.receipt.goalId, id)
  assert.equal(human.json.receipt.target, bound.contract.target)
  assert.equal(human.json.receipt.contractRevision, bound.contract.revision)
  assert.equal(human.json.receipt.by.id, 'local-operator', 'receipt uses server identity')
  const receiptRead = await call(handler, 'GET', `${API}/engine/goal/${id}/validations`)
  assert.ok(receiptRead.json.records.some(row => row.id === human.json.receipt.id
    && row.attempt === 'req-ui-01-api-receipt'))
  const replayHuman = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, {
    action: 'ac.confirm', payload: { acId: 'AC-ORD-005', result: 'passed', evidence: '现场走过',
      expectedRevision: bound.contract.revision, expectedTarget: bound.contract.target, requestId: 'ui-01-api-receipt' } })
  assert.equal(replayHuman.json.receipt.id, human.json.receipt.id)
  // UAT 项失败 → 有权的人接受风险 → 带例外验收，而不是全部通过（AC-008）
  const failureImported = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, { action: 'workflow.validation.import',
    payload: { requestId: 'import-failure-1', expectedRevision: bound.contract.revision,
      expectedTarget: bound.contract.target,
      records: [record('AC-ORD-004', { result: 'failed', observed: '导出按钮偶发无响应', evidenceRefs: [] })] } })
  const failureSnapshot = failureImported.json.workflow.acs.find(ac => ac.id === 'AC-ORD-004')
  const decisionPayload = { acId: 'AC-ORD-004', reason: '已知缺陷，排下一版修',
    expectedFailureDigest: failureSnapshot.failureDigest, expectedRevision: bound.contract.revision,
    expectedTarget: bound.contract.target, requestId: 'decision-1' }
  const decided = await call(handler, 'POST', `${API}/engine/goal/${id}/action`,
    { action: 'workflow.decide', payload: decisionPayload })
  assert.equal(decided.status, 200)
  assert.equal(decided.json.workflow.outcome, 'accepted-with-exceptions')
  const failedAc = decided.json.workflow.acs.find(ac => ac.id === 'AC-ORD-004')
  assert.equal(failedAc.state, 'failed')
  assert.equal(failedAc.excepted, true)
  // 硬规则不可豁免（AC-009）
  const hard = await call(handler, 'POST', `${API}/engine/goal/${id}/action`,
    { action: 'workflow.decide', payload: { acId: 'AC-ORD-003', reason: '赶发布',
      expectedRevision: bound.contract.revision, expectedTarget: bound.contract.target,
      expectedFailureDigest: 'hard-rule-fixture', requestId: 'decision-hard-1' } })
  assert.equal(hard.status, 409)
  assert.match(hard.json.error, /不可豁免/)
  // 台账可查（M12）
  const ledger = await call(handler, 'GET', `${API}/engine/goal/${id}/validations`)
  assert.equal(ledger.status, 200)
  assert.equal(ledger.json.legacy, false)
  assert.equal(ledger.json.records.length, 7)
  assert.equal(ledger.json.unreadable, 0)
  const nextFailure = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, {
    action: 'workflow.validation.import', payload: { requestId: 'next-failure',
      expectedRevision: bound.contract.revision, expectedTarget: bound.contract.target,
      records: [record('AC-ORD-004', { result: 'failed', observed: '同版本再次失败', evidenceRefs: [] })] } })
  assert.equal(nextFailure.status, 200)
  assert.equal(nextFailure.json.workflow.acs.find(ac => ac.id === 'AC-ORD-004').excepted, undefined)
  const staleDecision = await call(handler, 'POST', `${API}/engine/goal/${id}/action`,
    { action: 'workflow.decide', payload: { ...decisionPayload, requestId: 'decision-stale' } })
  assert.equal(staleDecision.status, 409)
  assert.match(staleDecision.json.error, /失败记录已变/)
  const missingIdentity = await call(handler, 'POST', `${API}/engine/goal/${id}/action`,
    { action: 'workflow.decide', payload: { acId: 'AC-ORD-004', reason: '没有失败身份' } })
  assert.equal(missingIdentity.status, 409)
  const freshDecision = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, {
    action: 'workflow.decide', payload: { ...decisionPayload,
      requestId: 'decision-2',
      expectedFailureDigest: nextFailure.json.workflow.acs.find(ac => ac.id === 'AC-ORD-004').failureDigest } })
  assert.equal(freshDecision.status, 200)
  assert.equal(freshDecision.json.workflow.outcome, 'accepted-with-exceptions')
  // P0：未知程序槽位核对动作经同一目标动作路由可达；输入校验与不存在槽位返回带双语 code 的 4xx。
  const badOutcome = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, {
    action: 'workflow.reconcile-program', payload: { slotId: 'program:deliver', outcome: 'maybe', reason: '依据',
      expectedRevision: bound.contract.revision, expectedTarget: bound.contract.target,
      requestId: 'reconcile-program-bad' } })
  assert.equal(badOutcome.status, 400)
  assert.equal(badOutcome.json.errorI18n?.code, 'goals.program-slot-outcome-invalid')
  const missingSlot = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, {
    action: 'workflow.reconcile-program', payload: { slotId: 'program:deliver', outcome: 'released', reason: '依据',
      expectedRevision: bound.contract.revision, expectedTarget: bound.contract.target,
      requestId: 'reconcile-program-missing' } })
  assert.equal(missingSlot.status, 404)
  assert.equal(missingSlot.json.errorI18n?.code, 'goals.program-slot-unknown')
  // 未确认 worker 运行预留的人工核对动作同样经目标动作路由可达，4xx 带双语 code。
  const badRunOutcome = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, {
    action: 'workflow.reconcile-run', payload: { slotId: 'run-action-1', outcome: 'maybe', reason: '依据',
      expectedRevision: bound.contract.revision, expectedTarget: bound.contract.target,
      expectedSnapshot: {}, requestId: 'reconcile-run-bad' } })
  assert.equal(badRunOutcome.status, 400)
  assert.equal(badRunOutcome.json.errorI18n?.code, 'goals.run-slot-outcome-invalid')
  const missingRunSlot = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, {
    action: 'workflow.reconcile-run', payload: { slotId: 'run-action-1', outcome: 'released', reason: '依据',
      expectedRevision: bound.contract.revision, expectedTarget: bound.contract.target,
      expectedSnapshot: {}, requestId: 'reconcile-run-missing' } })
  assert.equal(missingRunSlot.status, 404)
  assert.equal(missingRunSlot.json.errorI18n?.code, 'goals.run-slot-unknown')
})

test('method.init 动作与 probe 的 method 合规报告经 HTTP 路由可用且幂等', async (t) => {
  const repoRoot = await mkdtemp(join(tmpdir(), 'superagent-api-method-'))
  await mkdir(join(repoRoot, 'docs/specs'), { recursive: true })
  t.after(() => rm(repoRoot, { recursive: true, force: true }))
  const { handler, stateDir } = await startApi(t, undefined, undefined, {
    repos: [{ id: 'wf', name: 'wf', kind: 'web', repo: repoRoot, verifyMode: 'manual', acceptance: 'merged',
      specs: { kind: 'spec-v1' }, workflow: { enabled: true } }],
  })
  const opened = await call(handler, 'POST', `${API}/engine/goals`, {
    draft: { objective: '初始化方法包', repo: 'wf', env: 'uat', mode: 'delivery', scope: ['UC-IMPACT'] },
  })
  assert.equal(opened.status, 200)
  const id = opened.json.goal.id
  assert.equal(opened.json.goal.projection.phase, 'bootstrap')
  assert.ok(opened.json.goal.projection.actions.includes('method.init'))

  const first = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, { action: 'method.init' })
  assert.equal(first.status, 200)
  assert.equal(first.json.ok, true)
  assert.ok(first.json.ticket?.id)
  assert.equal(first.json.method.profile, 'sa-method@1')
  assert.equal(first.json.method.specKind, 'spec-v1')
  assert.equal(first.json.method.mode, 'enforce')
  const replay = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, { action: 'method.init' })
  assert.equal(replay.status, 200)
  assert.equal(replay.json.reused, true)
  assert.equal(replay.json.ticket.id, first.json.ticket.id)

  const probe = await call(handler, 'POST', `${API}/engine/repo/wf/probe`)
  assert.equal(probe.status, 200)
  assert.equal(typeof probe.json.level, 'string', 'legacy probe fields stay present')
  assert.equal(typeof probe.json.specsPath, 'string')
  assert.ok(Array.isArray(probe.json.gaps))
  assert.ok(Array.isArray(probe.json.acs))
  assert.equal(probe.json.method.profile, 'sa-method@1')
  assert.equal(probe.json.method.specKind, 'spec-v1')
  assert.equal(probe.json.method.probeLevel, probe.json.level)
  assert.match(probe.json.method.digest, /^[a-f0-9]{64}$/)
  assert.ok(Array.isArray(probe.json.method.checks))

  // A goal whose repo left the config still answers with a stable error twin and the verbatim message.
  await writeFile(join(stateDir, 'live.json'), JSON.stringify({
    enabled: false, paused: false, octo: { watchChatIds: [], allowAnyHuman: true, cliPath: join(stateDir, 'fake-octo-cli') },
    executor: { enabled: true }, repos: [{ id: 'other', name: 'other', kind: 'web', repo: repoRoot, specs: { kind: 'spec-v1' } }],
  }))
  const missing = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, { action: 'method.init' })
  assert.equal(missing.status, 404)
  assert.equal(missing.json.error, '目标的仓库不在配置里：wf')
  assert.deepEqual(missing.json.errorI18n, { code: 'engine.goal-repo-missing', values: { repo: 'wf' } })
})

test('UC-METHOD-UI-01 goals HTTP projection and ticket detail expose method compliance and attention', async t => {
  const repoRoot = await mkdtemp(join(tmpdir(), 'superagent-api-compliance-'))
  await mkdir(join(repoRoot, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(repoRoot, 'docs/specs/use-cases/orders.md'), WORKFLOW_SPEC)
  t.after(() => rm(repoRoot, { recursive: true, force: true }))
  const { handler } = await startApi(t, undefined, undefined, {
    repos: [{ id: 'wf', name: 'wf', kind: 'web', repo: repoRoot, verifyMode: 'manual', acceptance: 'merged',
      method: { mode: 'shadow' }, workflow: { enabled: true } }],
  })
  const opened = await call(handler, 'POST', `${API}/engine/goals`, {
    draft: { objective: '合规投影接口', repo: 'wf', env: 'uat', mode: 'delivery', scope: ['UC-ORD'] },
  })
  assert.equal(opened.status, 200)
  const id = opened.json.goal.id
  const projection = opened.json.goal.projection
  assert.equal(projection.compliance?.baseline?.methodProfile, 'sa-method@1')
  assert.equal(projection.compliance?.baseline?.mode, 'shadow')
  assert.equal(projection.compliance?.scenarios?.total, 5)
  assert.deepEqual(Object.keys(projection.compliance?.scenarios?.kinds ?? {}).sort(), ['E', 'H', 'INV'])
  assert.ok(projection.compliance?.scenarios?.items?.every(item => typeof item.evidence === 'string' && item.evidence))
  assert.equal(projection.compliance?.review?.verdict, 'missing')
  assert.ok(projection.compliance?.gaps?.length > 0)
  const attention = projection.attention.filter(item => item.kind === 'compliance')
  assert.ok(attention.length > 0, '不合规/缺失项进入 attention')
  assert.ok(attention.every(item => item.severity === 'warn' && item.blocking === false), 'shadow 只告警不阻断')
  assert.notEqual(projection.needsHumanKind, 'compliance')

  const listed = await call(handler, 'GET', `${API}/engine/goals`)
  assert.equal(listed.status, 200)
  assert.equal(listed.json.goals.find(goal => goal.id === id)?.projection?.compliance?.baseline?.methodProfile, 'sa-method@1')

  const drafted = await call(handler, 'POST', `${API}/engine/goal/${id}/action`, { action: 'spec.draft' })
  assert.equal(drafted.status, 200)
  assert.ok(drafted.json.ticket?.id)
  const detail = await call(handler, 'GET', `${API}/engine/ticket/${drafted.json.ticket.id}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.json.compliance?.baseline?.methodProfile, 'sa-method@1')
  assert.equal(detail.json.compliance?.scenarios?.total, 5)
  assert.ok(detail.json.compliance?.gaps?.length > 0)
})

test('goal read grants revoke an existing Peer across detail, old links and aggregate surfaces', async t => {
  const { handler, stateDir } = await startApi(t, state => {
    state.tickets.tkt_wait.goalId = 'G-private'
    state.tickets.tkt_run.goalId = 'G-public'
  })
  const peer = { id: 'host-admitted-peer', signal: new AbortController().signal }
  const session = (req, res) => handler(req, res, peer)
  const policyPath = join(stateDir, 'goal-access.json')
  const policy = readers => writeFile(policyPath, JSON.stringify({ version: 1, goals: { 'G-private': readers } }))
  await policy([peer.id])
  const oldLinks = ['ticket/tkt_wait', 'ticket/tkt_wait/diff', 'evidence/tkt_wait',
    'evidence/tkt_wait/compare', 'operation/run_reply', 'goal/G-private/validations']
  assert.equal((await call(session, 'GET', `${API}/engine/ticket/tkt_wait`)).status, 200)
  await policy([])
  // The authenticated identity remains the same and can still read an unrelated goal's ticket.
  assert.equal((await call(session, 'GET', `${API}/engine/access`)).json.peerId, peer.id)
  assert.equal((await call(session, 'GET', `${API}/engine/ticket/tkt_run`)).status, 200)
  for (const link of oldLinks) {
    const response = await call(session, 'GET', `${API}/engine/${link}`)
    assert.equal(response.status, 404, link)
    assert.deepEqual(response.json, { error: 'not found' })
  }
  for (const route of ['goals', 'tickets', 'operations?ticketId=tkt_wait', 'status', 'search?q=发票',
    'notes/G-private', 'workers/transcript?ticketId=tkt_wait', 'threads', 'metrics', 'notifications']) {
    assert.equal((await call(session, 'GET', `${API}/engine/${route}`)).status, 403, route)
  }
  assert.equal((await call(session, 'POST', `${API}/engine/ticket/tkt_wait/resume`, {})).status, 404)
  assert.equal((await call(session, 'GET', `${API}/engine/ticket/tkt_wait`, undefined,
    { 'x-peer-id': peer.id, 'x-goal-access': 'owner' })).status, 404)
  assert.equal((await call(handler, 'GET', `${API}/engine/ticket/tkt_wait`)).status, 403)
  await writeFile(policyPath, '{')
  assert.equal((await call(session, 'GET', `${API}/engine/ticket/tkt_run`)).status, 503)
  await writeFile(policyPath, JSON.stringify({ version: 1, goals: { 'G-private': 'invalid' } }))
  assert.equal((await call(session, 'GET', `${API}/engine/ticket/tkt_run`)).status, 503)
  await policy([peer.id])
  assert.equal((await call(session, 'GET', `${API}/engine/ticket/tkt_wait`)).status, 200)
  const otherSession = (req, res) => handler(req, res, { id: 'different-peer' })
  assert.equal((await call(otherSession, 'GET', `${API}/engine/ticket/tkt_wait`)).status, 404)
})

test('revocation while reading a request body is checked again before dispatch', async t => {
  const { handler, stateDir } = await startApi(t, state => { state.tickets.tkt_wait.goalId = 'G-private' })
  const peer = { id: 'old-peer' }
  const policyPath = join(stateDir, 'goal-access.json')
  await writeFile(policyPath, JSON.stringify({ version: 1, goals: { 'G-private': [peer.id] } }))
  // Hold request-body parsing across a real policy edit. Dispatch must not return protected data afterward.
  const req = {
    method: 'POST', url: `${API}/engine/goal/G-private/action`,
    headers: { 'x-superagent-request': '1' },
    async *[Symbol.asyncIterator]() {
      await writeFile(policyPath, JSON.stringify({ version: 1, goals: { 'G-private': [] } }))
      yield Buffer.from('{}')
    },
  }
  let responseStatus
  let responseBody
  await handler(req, { writeHead: code => { responseStatus = code }, end: body => { responseBody = body } }, peer)
  assert.equal(responseStatus, 404)
  assert.equal(JSON.parse(responseBody).error, 'not found')
})
for (const kind of ['open', 'action', 'sent']) test(`stopped goal commands return conflict instead of client success: ${kind}`, async t => {
  const { Engine } = await import('./engine.js')
  const method = kind === 'open' ? 'openGoal' : 'goalAction', original = Engine.prototype[method]
  Engine.prototype[method] = async () => ({ skipped: 'stopped', ...(kind === 'sent' ? { sent: true } : {}) })
  t.after(() => { Engine.prototype[method] = original })
  const api = await startApi(t)
  const result = await call(api.handler, 'POST', kind === 'open' ? '/superagent/api/engine/goals' : '/superagent/api/engine/goal/G-000001/action', kind === 'open' ? { draft: {} } : { action: 'goal.stop' })
  assert.equal(result.status, 409)
  assert.equal(result.json.skipped, 'stopped')
  assert.match(result.json.error, /刷新当前目标/)
  assert.deepEqual(result.json.errorI18n, {
    code: kind === 'sent' ? 'routes.engine-stopped-reload-sent' : 'routes.engine-stopped-reload' })
  if (kind === 'sent') { assert.equal(result.json.sent, true); assert.match(result.json.error, /群消息已发出/) }
})

test('goal route errors pass goals.* twins through errorI18n without changing status or message', async t => {
  const { handler } = await startApi(t)
  const missing = await call(handler, 'POST', `${API}/engine/goal/G-999999/action`, { action: 'goal.stop' })
  assert.equal(missing.status, 404)
  assert.equal(missing.json.error, '未知目标：G-999999')
  assert.deepEqual(missing.json.errorI18n, { code: 'goals.goal-unknown', values: { id: 'G-999999' } })

  const repoRoot = await mkdtemp(join(tmpdir(), 'superagent-api-goals-i18n-'))
  await mkdir(join(repoRoot, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(repoRoot, 'docs/specs/use-cases/orders.md'), WORKFLOW_SPEC)
  t.after(() => rm(repoRoot, { recursive: true, force: true }))
  const api = await startApi(t, undefined, undefined, {
    repos: [{ id: 'wf', name: 'wf', repo: repoRoot, workflow: { enabled: true } }],
  })
  await writeFile(join(api.stateDir, 'workflow'), 'not a directory')
  const failed = await call(api.handler, 'POST', `${API}/engine/goals`, { draft: { objective: '把下单流程收敛到可部署', repo: 'wf' } })
  assert.equal(failed.status, 500)
  assert.equal(failed.json.errorI18n?.code, 'goals.ledger-init-failed')
  assert.ok(failed.json.errorI18n.values.detail.length > 0)
  assert.equal(failed.json.error, `目标的验证台账建立失败：${failed.json.errorI18n.values.detail}`)
})

test('route inline program errors keep Chinese verbatim and expose stable routes.* twins', async t => {
  // Executor preflight refusal.
  const off = await startApi(t, undefined, undefined, { executor: { enabled: false } })
  const disabled = await call(off.handler, 'POST', `${API}/engine/ticket/tkt_wait/run`, {})
  assert.equal(disabled.status, 403)
  assert.equal(disabled.json.error,
    '执行器未启用：请在「设置 → 执行器」里打开后再试；只做检查可以用干跑。')
  assert.deepEqual(disabled.json.errorI18n, { code: 'routes.executor-disabled' })

  // Request-body validation: malformed JSON and oversized bodies.
  const badJson = await callRaw(off.handler, 'POST', `${API}/engine/config/test`, '{')
  assert.equal(badJson.status, 400)
  assert.equal(badJson.json.error, '请求体不是 JSON')
  assert.deepEqual(badJson.json.errorI18n, { code: 'routes.body-not-json' })
  const tooLarge = await callRaw(off.handler, 'POST', `${API}/engine/config/test`, 'x'.repeat(129 * 1024))
  assert.equal(tooLarge.status, 413)
  assert.equal(tooLarge.json.error, '请求体过大')
  assert.deepEqual(tooLarge.json.errorI18n, { code: 'routes.body-too-large' })

  // Unknown entities, route validation, and push preflight.
  const api = await startApi(t, seedGateAndFailure)
  const inbox = await call(api.handler, 'POST', `${API}/engine/inbox/nope/read`)
  assert.equal(inbox.status, 404)
  assert.equal(inbox.json.error, '未知待办：nope')
  assert.deepEqual(inbox.json.errorI18n, { code: 'routes.inbox-unknown', values: { id: 'nope' } })
  const inboxView = await call(api.handler, 'GET', `${API}/engine/inbox`)
  const blocked = await call(api.handler, 'POST', `${API}/engine/inbox/${inboxView.json.items[0].id}/resolve`, { action: 'manual' })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.json.error, '这是必须由动作解决的待办：请处理对应闸门或验收')
  assert.deepEqual(blocked.json.errorI18n, { code: 'routes.inbox-blocking' })
  const notification = await call(api.handler, 'POST', `${API}/engine/notification/nope/resend`)
  assert.equal(notification.status, 404)
  assert.equal(notification.json.error, '未知通知：nope')
  assert.deepEqual(notification.json.errorI18n, { code: 'routes.notification-unknown', values: { id: 'nope' } })
  const signal = await call(api.handler, 'GET', `${API}/engine/signal/nope`)
  assert.equal(signal.status, 404)
  assert.equal(signal.json.error, '未知信号：nope')
  assert.deepEqual(signal.json.errorI18n, { code: 'routes.signal-unknown', values: { id: 'nope' } })
  const operation = await call(api.handler, 'GET', `${API}/engine/operation/nope`)
  assert.equal(operation.status, 404)
  assert.equal(operation.json.error, '未知运行：nope')
  assert.deepEqual(operation.json.errorI18n, { code: 'routes.operation-unknown', values: { id: 'nope' } })
  const ticket = await call(api.handler, 'POST', `${API}/engine/ticket/tkt_missing/gate`, { action: 'stop' })
  assert.equal(ticket.status, 404)
  assert.equal(ticket.json.error, '未知工单：tkt_missing')
  assert.deepEqual(ticket.json.errorI18n, { code: 'routes.ticket-unknown', values: { ticket: 'tkt_missing' } })
  const thread = await call(api.handler, 'GET', `${API}/engine/thread/nope`)
  assert.equal(thread.status, 404)
  assert.deepEqual(thread.json.errorI18n, { code: 'routes.thread-unknown', values: { thread: 'nope' } })
  const metrics = await call(api.handler, 'GET', `${API}/engine/metrics?window=bad`)
  assert.equal(metrics.status, 400)
  assert.equal(metrics.json.error, 'window 必须是 24h / 7d / all')
  assert.deepEqual(metrics.json.errorI18n, { code: 'routes.metrics-window-invalid' })
  const unknownEngine = await call(api.handler, 'GET', `${API}/engine/nope/path`)
  assert.equal(unknownEngine.status, 404)
  assert.equal(unknownEngine.json.error, '未知引擎接口：GET nope/path')
  assert.deepEqual(unknownEngine.json.errorI18n,
    { code: 'routes.engine-endpoint-unknown', values: { method: 'GET', path: 'nope/path' } })
  const unknownApi = await call(api.handler, 'GET', `${API}/nope/path`)
  assert.equal(unknownApi.status, 404)
  assert.equal(unknownApi.json.error, '未知接口：GET nope/path')
  assert.deepEqual(unknownApi.json.errorI18n,
    { code: 'routes.api-unknown', values: { method: 'GET', path: 'nope/path' } })
  const push = await call(api.handler, 'POST', `${API}/engine/ticket/tkt_gate/gate`, { action: 'release' })
  assert.equal(push.status, 409)
  assert.equal(push.json.error, '未允许推送：这次发布需要推送远端，而「设置 → 执行器」里「允许推送」是关闭的。'
    + '改动已保留在工作树里：可打开「允许推送」后再发布，或忽略并清理这张工单。')
  assert.deepEqual(push.json.errorI18n, { code: 'routes.push-not-allowed' })
})

test('route wrapper and settings errors put external detail in values without translating it', async t => {
  const api = await startApi(t, seedGateAndFailure, {}, { eval: { decision: { tokenFile: '/' } } })
  const { Engine } = await import('./engine.js')
  const listGroups = Engine.prototype.listGroups
  Engine.prototype.listGroups = async () => { throw new Error('octo down') }
  t.after(() => { Engine.prototype.listGroups = listGroups })
  const groups = await call(api.handler, 'GET', `${API}/engine/octo/groups`)
  assert.equal(groups.status, 400)
  assert.equal(groups.json.error, '无法读取 Octo 群列表：octo down')
  assert.deepEqual(groups.json.errorI18n,
    { code: 'routes.octo-groups-read-failed', values: { detail: 'octo down' } })
  Engine.prototype.listGroups = listGroups

  const members = Engine.prototype.octoMembers
  Engine.prototype.octoMembers = async () => { throw new Error('members down') }
  t.after(() => { Engine.prototype.octoMembers = members })
  const memberRes = await call(api.handler, 'GET', `${API}/engine/octo/members`)
  assert.equal(memberRes.status, 400)
  assert.equal(memberRes.json.error, '无法读取 Octo 成员：members down')
  assert.deepEqual(memberRes.json.errorI18n,
    { code: 'routes.octo-members-read-failed', values: { detail: 'members down' } })
  Engine.prototype.octoMembers = members

  const user = await call(api.handler, 'GET', `${API}/engine/octo/user`)
  assert.equal(user.status, 400)
  assert.equal(user.json.error, 'uid 不能为空')
  assert.deepEqual(user.json.errorI18n, { code: 'routes.uid-required' })
  const userName = Engine.prototype.octoUserName
  Engine.prototype.octoUserName = async () => { throw new Error('user down') }
  t.after(() => { Engine.prototype.octoUserName = userName })
  const userNameRes = await call(api.handler, 'GET', `${API}/engine/octo/user?uid=u1`)
  assert.equal(userNameRes.status, 400)
  assert.deepEqual(userNameRes.json.errorI18n,
    { code: 'routes.octo-user-read-failed', values: { detail: 'user down' } })
  Engine.prototype.octoUserName = userName

  const settings = async (patch, status, code, values) => {
    const response = await call(api.handler, 'POST', `${API}/engine/settings`, patch)
    assert.equal(response.status, status, JSON.stringify(patch))
    assert.equal(response.json.errorI18n?.code, code, JSON.stringify(response.json))
    if (values) assert.deepEqual(response.json.errorI18n.values, values)
    return response
  }
  await settings({ 'octo.watchChatIds': 'nope' }, 400, 'routes.settings-watch-chats-invalid')
  await settings({ 'octo.chatRepos': [] }, 400, 'routes.settings-chat-repos-invalid')
  await settings({ 'octo.chatRepos': { 'chat-1': 'missing-repo' } }, 400, 'routes.repo-unknown',
    { repo: 'missing-repo' })
  await settings({ 'octo.chatRepos': { 'chat-9': 'web-app' } }, 400, 'routes.settings-chat-not-watched',
    { chat: 'chat-9' })

  const uatUnknown = await call(api.handler, 'POST', `${API}/engine/uat-check`, { repoId: 'nope' })
  assert.equal(uatUnknown.status, 404)
  assert.equal(uatUnknown.json.error, '仓库不存在：nope')
  assert.deepEqual(uatUnknown.json.errorI18n, { code: 'routes.repo-not-found', values: { repo: 'nope' } })
  const uatMissing = await call(api.handler, 'POST', `${API}/engine/uat-check`, {})
  assert.equal(uatMissing.status, 400)
  assert.equal(uatMissing.json.error, 'web-app 没有配置 UAT 地址')
  assert.deepEqual(uatMissing.json.errorI18n,
    { code: 'routes.repo-uat-url-missing', values: { repo: 'web-app' } })

  // The combined eval-token code is used when the inner CodedError reports the missing token file.
  const readConfig = Engine.prototype.readConfig
  Engine.prototype.readConfig = function () {
    const loaded = readConfig.call(this)
    loaded.config = { ...loaded.config, eval: { ...loaded.config.eval,
      decision: { ...loaded.config.eval.decision, tokenFile: '' } } }
    return loaded
  }
  t.after(() => { Engine.prototype.readConfig = readConfig })
  const evalMissing = await call(api.handler, 'POST', `${API}/engine/eval/token`, { token: 'sk-x' })
  assert.equal(evalMissing.status, 400)
  assert.equal(evalMissing.json.error, '保存 decision token 失败：eval.decision.tokenFile 未配置')
  assert.deepEqual(evalMissing.json.errorI18n, { code: 'routes.eval-token-save-failed-missing-file' })
  Engine.prototype.readConfig = readConfig

  // A token-file write failure keeps the external filesystem detail opaque.
  const evalFailed = await call(api.handler, 'POST', `${API}/engine/eval/token`, { token: 'sk-x' })
  assert.equal(evalFailed.status, 400)
  assert.equal(evalFailed.json.errorI18n?.code, 'routes.eval-token-save-failed')
  assert.ok(evalFailed.json.errorI18n.values.detail.length > 0)
  assert.equal(evalFailed.json.error,
    `保存 decision token 失败：${evalFailed.json.errorI18n.values.detail}`)
})

test('role and instance routes expose versioned roles, impacts and instance lifecycle', async t => {
  const api = await startApi(t)
  const content = { name: '前端开发岗', summary: '实现界面', workType: 'development', responsibilities: '实现页面',
    skills: ['React'], delivery: '交付改动', backend: 'dsh' }
  const initial = await call(api.handler, 'GET', `${API}/engine/roles`)
  assert.equal(initial.status, 200)
  assert.equal(initial.json.roles.filter(role => role.source === 'builtin').length, 5)
  const created = await call(api.handler, 'POST', `${API}/engine/roles`, { content })
  assert.equal(created.status, 200)
  assert.equal(created.json.currentVersion, 1)
  const roleId = created.json.id
  const v2 = await call(api.handler, 'POST', `${API}/engine/role/${roleId}/version`, {
    expectedVersion: 1, content: { ...content, responsibilities: '实现页面与交互' },
  })
  assert.equal(v2.status, 200)
  assert.equal(v2.json.currentVersion, 2)
  const conflict = await call(api.handler, 'POST', `${API}/engine/role/${roleId}/version`, {
    expectedVersion: 1, content: { ...content, responsibilities: '旧版覆盖' },
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.json.errorI18n?.code, 'roles.version-conflict')
  const preview = await call(api.handler, 'POST', `${API}/engine/role/${roleId}/preview`, {
    baseVersion: 2, content: { ...content, responsibilities: '实现页面、交互与可访问性' },
  })
  assert.equal(preview.status, 200)
  assert.ok(preview.json.diff.some(item => item.field === 'responsibilities'))
  const builtin = await call(api.handler, 'POST', `${API}/engine/role/role-builtin-reviewer/version`, {
    expectedVersion: 1, content,
  })
  assert.equal(builtin.status, 409)
  assert.equal(builtin.json.errorI18n?.code, 'roles.builtin-readonly')

  const instance = await call(api.handler, 'POST', `${API}/engine/instances`, {
    roleId, roleVersion: 1, collaborationId: 'C-1', name: '成员 A',
  })
  assert.equal(instance.status, 200)
  assert.equal(instance.json.roleVersion, 1)
  assert.equal(instance.json.role.currentVersion, 2)
  const instanceId = instance.json.id
  const task = await call(api.handler, 'POST', `${API}/engine/instance/${instanceId}/action`, {
    action: 'task.add', payload: { title: '实现页面', status: 'active' },
  })
  assert.equal(task.status, 200)
  assert.equal(task.json.tasks.length, 1)
  assert.equal(task.json.status, 'running')
  const list = await call(api.handler, 'GET', `${API}/engine/instances?collaborationId=C-1`)
  assert.equal(list.status, 200)
  assert.equal(list.json.instances.length, 1)
  const impact = await call(api.handler, 'GET', `${API}/engine/role/${roleId}/impact?action=disable`)
  assert.equal(impact.status, 200)
  assert.equal(impact.json.counts.activeInstances, 1)
  assert.equal(impact.json.counts.inFlightTasks, 1)
  const disabled = await call(api.handler, 'POST', `${API}/engine/role/${roleId}/disable`, { confirm: true })
  assert.equal(disabled.status, 200)
  assert.equal(disabled.json.status, 'disabled')
  const blocked = await call(api.handler, 'POST', `${API}/engine/instances`, { roleId, collaborationId: 'C-1' })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.json.errorI18n?.code, 'roles.role-disabled')
  const removed = await call(api.handler, 'POST', `${API}/engine/role/${roleId}/remove`, { confirm: true })
  assert.equal(removed.status, 200)
  const detail = await call(api.handler, 'GET', `${API}/engine/instance/${instanceId}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.json.status, 'needs-reassignment')
})

test('collaboration routes drive coordinator, plan adoption, wakeups, replacement and conclusion', async t => {
  const api = await startApi(t)
  const opened = await call(api.handler, 'POST', `${API}/engine/goals`, { draft: { objective: '协同路由目标', repo: 'web-app' } })
  assert.equal(opened.status, 200, JSON.stringify(opened.json))
  const goalId = opened.json.goal?.id ?? opened.json.id
  const initial = await call(api.handler, 'GET', `${API}/engine/collaborations?goal=${goalId}`)
  assert.equal(initial.status, 200)
  assert.deepEqual(initial.json.collaborations, [])
  assert.ok(Array.isArray(initial.json.goals))
  assert.ok(initial.json.roles.some(role => role.id === 'role-builtin-coordinator' && role.workType === 'coordination'))

  const created = await call(api.handler, 'POST', `${API}/engine/collaborations`, {
    goalId, title: '路由协同', objective: '验证协调者接口',
  })
  assert.equal(created.status, 200, JSON.stringify(created.json))
  const collaborationId = created.json.id
  assert.equal(created.json.status, 'preparing')
  assert.equal(created.json.coordinator.role.workType, 'coordination')
  assert.equal(created.json.coordinator.scope.collaborationId, collaborationId)

  const proposed = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'plan.propose',
    payload: {
      title: '初始计划',
      tasks: [{ key: 'investigate', title: '调查路由契约', roleId: 'role-builtin-investigator', proposedInstance: { name: '调查员' } }],
    },
  })
  assert.equal(proposed.status, 200, JSON.stringify(proposed.json))
  const planId = proposed.json.proposedPlan.id
  const adopted = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'plan.adopt', payload: { planId, revision: proposed.json.proposedPlan.revision, requestId: 'route-adopt-1' },
  })
  assert.equal(adopted.status, 200)
  assert.equal(adopted.json.status, 'active')
  const taskId = adopted.json.currentPlan.tasks[0].id
  const dispatched = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'task.dispatch', payload: { taskId, run: false },
  })
  assert.equal(dispatched.status, 200, JSON.stringify(dispatched.json))
  assert.ok(dispatched.json.dispatchedTicket?.id)
  assert.equal(dispatched.json.currentPlan.tasks[0].ticketId, dispatched.json.dispatchedTicket.id)
  const done = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'task.update', payload: { taskId, status: 'succeeded' },
  })
  assert.equal(done.status, 200)
  assert.equal(done.json.pendingEvents.length, 1)
  const woken = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'coordinator.wake', payload: { reason: '路由测试' },
  })
  assert.equal(woken.status, 200)
  const wakeupId = woken.json.runningWakeup.id
  const finished = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'wakeup.finish', payload: { wakeupId, note: '已处理' },
  })
  assert.equal(finished.status, 200)
  assert.equal(finished.json.runningWakeup, null)

  const msg = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'message.add', payload: { fromInstanceId: adopted.json.currentPlan.tasks[0].instanceId,
      kind: 'observation', taskId, body: '调查完成，观察到两项约束' },
  })
  assert.equal(msg.status, 200)
  assert.equal(msg.json.messages.at(-1).bodyPreview, '调查完成，观察到两项约束')
  assert.equal(msg.json.messages.at(-1).truncated, false)
  assert.equal(msg.json.messages.at(-1).body, undefined)
  const question = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'message.add', payload: { fromInstanceId: adopted.json.currentPlan.tasks[0].instanceId,
      kind: 'question', taskId, body: '需要确认基准版本吗？' },
  })
  assert.equal(question.status, 200)
  const questionId = question.json.messages.at(-1).id
  for (const [binding, expected] of [[{}, 'coordination.conclusion-stale'],
    [{ planId: 'P-old' }, 'coordination.conclusion-stale'], [{ planId }, 'coordination.conclusion-blocked']]) {
    const refused = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
      action: 'conclusion.submit', payload: { ...binding, summary: '不能提前通过' },
    })
    assert.equal(refused.status, 409)
    assert.equal(refused.json.errorI18n?.code, expected)
  }
  const resolvedMessage = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'message.resolve', payload: { messageId: questionId, resolutionNote: '已确认' },
  })
  assert.equal(resolvedMessage.status, 200)
  assert.equal(resolvedMessage.json.messages.find(item => item.id === questionId).status, 'resolved')
  const paused = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'status.set', payload: { status: 'paused' },
  })
  assert.equal(paused.status, 200)
  assert.equal(paused.json.status, 'paused')
  const wakePaused = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'coordinator.wake', payload: {},
  })
  assert.equal(wakePaused.status, 409)
  assert.equal(wakePaused.json.errorI18n?.code, 'coordination.paused')
  const resumed = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'status.set', payload: { status: 'active' },
  })
  assert.equal(resumed.status, 200)
  assert.equal(resumed.json.status, 'active')

  const unavailable = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'coordinator.unavailable', payload: { unavailable: true, reason: '路由测试离线' },
  })
  assert.equal(unavailable.status, 200)
  const blocked = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'plan.propose', payload: { tasks: [{ key: 'x', title: '阻塞计划', roleId: 'role-builtin-investigator' }] },
  })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.json.errorI18n?.code, 'coordination.coordinator-unavailable')
  const replaced = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'coordinator.replace', payload: { reason: '路由测试替换' },
  })
  assert.equal(replaced.status, 200)
  assert.equal(replaced.json.coordinatorUnavailable, false)
  assert.equal(replaced.json.coordinator.handoff.from, created.json.coordinator.id)

  const submitted = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'conclusion.submit', payload: { planId, summary: '路由协同完成', confirmed: ['调查完成'], evidenceRefs: ['api.test.js'],
      claims: [{ id: 'OBS-1', kind: 'observation', text: '调查完成', verifierRole: '独立验证方' }] },
  })
  assert.equal(submitted.status, 200)
  assert.equal(submitted.json.submittedConclusion.status, 'submitted')
  const accepted = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, {
    action: 'conclusion.decide', payload: { conclusionId: submitted.json.submittedConclusion.id, accept: true },
  })
  assert.equal(accepted.status, 200)
  // Without an independent verification ledger the consensus stays pending/suggestion and never closes.
  assert.equal(accepted.json.status, 'active')
  assert.ok(['pending', 'suggestion'].includes(accepted.json.latestConclusion?.status ?? accepted.json.status))
  const detail = await call(api.handler, 'GET', `${API}/engine/collaboration/${collaborationId}`)
  assert.equal(detail.status, 200)
  assert.notEqual(detail.json.latestConclusion.status, 'accepted')
  assert.equal(detail.json.status, 'active')
  const unknown = await call(api.handler, 'GET', `${API}/engine/collaboration/C-999999`)
  assert.equal(unknown.status, 404)
  assert.equal(unknown.json.errorI18n?.code, 'coordination.collaboration-unknown')
  const badAction = await call(api.handler, 'POST', `${API}/engine/collaboration/${collaborationId}/action`, { action: 'nope' })
  assert.equal(badAction.status, 400)
  assert.equal(badAction.json.errorI18n?.code, 'coordination.action-unknown')
})


test('notification clear-pending route backs up, audits the peer operator, is idempotent and keeps sent/failed', async t => {
  const now = new Date().toISOString()
  const row = (id, status, extra = {}) => ({
    id, key: `k-${id}`, type: 'intake', status, channelId: 'chat-1', channelType: 2, priority: 'normal',
    createdAt: now, updatedAt: now, ...extra,
  })
  const notify = { schemaVersion: 1, createdAt: now, baselineAt: now, seenKeys: ['k-ntf_pending', 'k-ntf_sent', 'k-ntf_failed'],
    dedupeMigrated: true, items: [row('ntf_pending', 'pending'), row('ntf_sent', 'sent', { sentAt: now }),
      row('ntf_failed', 'failed', { error: 'boom' })], rejections: [] }
  const { handler, stateDir } = await startApi(t, undefined, { 'notify.json': notify })
  const session = (req, res) => handler(req, res, { id: 'peer-ops' })
  const path = `${API}/engine/notifications/clear-pending`
  const before = await call(session, 'GET', `${API}/engine/notifications`)
  assert.equal(before.status, 200)
  assert.deepEqual([before.json.counts.pending, before.json.counts.sent, before.json.counts.failed], [1, 1, 1])

  const forbidden = await call(session, 'POST', path, {}, { 'x-superagent-request': '0' })
  assert.equal(forbidden.status, 403)
  const badReason = await call(session, 'POST', path, { reason: 123 })
  assert.equal(badReason.status, 400)
  assert.equal(badReason.json.errorI18n?.code, 'routes.notification-clear-reason-invalid')
  const badIds = await call(session, 'POST', path, { ids: ['ok', 2] })
  assert.equal(badIds.status, 400)
  assert.equal(badIds.json.errorI18n?.code, 'routes.notification-clear-ids-invalid')

  const cleared = await call(session, 'POST', path, {
    reason: '  清理历史  ', operator: 'spoofed', ids: ['ntf_pending', 'ntf_ghost', 'ntf_sent'],
  })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.json.ok, true)
  assert.equal(cleared.json.dropped, 1)
  assert.equal(cleared.json.ignored, 2)
  assert.ok(cleared.json.backup?.includes('notify.json.bak-'))
  assert.deepEqual([cleared.json.counts.pending, cleared.json.counts.sent, cleared.json.counts.failed,
    cleared.json.counts.dropped], [0, 1, 1, 1])
  assert.match(await readFile(cleared.json.backup, 'utf8'), /"status":"pending"/)

  const after = await call(session, 'GET', `${API}/engine/notifications`)
  assert.deepEqual([after.json.counts.sent, after.json.counts.failed, after.json.counts.dropped], [1, 1, 1])
  assert.equal(after.json.lastClear.operator, 'peer-ops')
  assert.equal(after.json.lastClear.reason, '清理历史')
  assert.equal(after.json.lastClear.dropped, 1)
  assert.equal(after.json.lastClear.backup, cleared.json.backup)
  const dropped = after.json.items.find(item => item.id === 'ntf_pending')
  assert.equal(dropped.status, 'dropped')
  assert.equal(dropped.droppedBy, 'peer-ops')
  assert.equal(dropped.dropReason, '清理历史')
  assert.equal(after.json.items.find(item => item.id === 'ntf_sent').status, 'sent')
  assert.equal(after.json.items.find(item => item.id === 'ntf_failed').status, 'failed')

  const again = await call(session, 'POST', path, {})
  assert.equal(again.status, 200)
  assert.equal(again.json.dropped, 0)
  assert.equal(again.json.backup, null)
  const unknown = await call(session, 'POST', path, { ids: ['nope'] })
  assert.equal(unknown.status, 200)
  assert.equal(unknown.json.dropped, 0)
  assert.equal(unknown.json.ignored, 1)
  assert.equal((await readdir(stateDir)).filter(name => name.startsWith('notify.json.bak-')).length, 1)
})

test('P0 required cancellation needs explicit goal grant and authenticated peer, cannot bypass hard nodes', async t => {
  const api = await startApi(t)
  const opened = await call(api.handler, 'POST', API + '/engine/goals', { draft: { objective: '取消权限', repo: 'web-app' } })
  const goalId = opened.json.goal?.id ?? opened.json.id
  const created = await call(api.handler, 'POST', API + '/engine/collaborations', { goalId, title: '取消权限' })
  const path = API + '/engine/collaboration/' + created.json.id + '/action'
  const action = (name, payload, peerId = 'reader') => call((req, res) => api.handler(req, res, { id: peerId }),
    'POST', path, { action: name, payload })
  const plan = await action('plan.propose', { tasks: [
    { key: 'a', title: '调查', roleId: 'role-builtin-investigator', requiredOutputs: ['调查报告'] },
    { key: 'b', title: '门禁', roleId: 'role-builtin-reviewer', nodeId: 'review' },
  ] })
  const planId = plan.json.proposedPlan.id
  const adopted = await action('plan.adopt', { planId, revision: plan.json.proposedPlan.revision, requestId: 'p0-adopt-1' })
  const [first, gate] = adopted.json.currentPlan.tasks
  const payload = { taskId: first.id, planId, status: 'stopped', cancellationReason: '重复', cancellationImpact: '另有证据',
    approved: true }
  const policy = ids => writeFile(join(api.stateDir, 'goal-access.json'), JSON.stringify({ version: 1,
    goals: { [goalId]: ['reader', 'owner'] }, requiredTaskCancellers: { [goalId]: ids } }))
  const forged = await action('task.update', { ...payload, actor: { id: 'owner' } }, 'owner')
  assert.equal(forged.status, 409, JSON.stringify(forged.json))
  assert.equal(forged.json.errorI18n?.code, 'decision.forged-identity')
  assert.equal((await action('task.update', payload)).status, 403)
  await policy(['owner'])
  assert.equal((await action('task.update', payload)).status, 403)
  assert.equal((await action('task.update', { ...payload, taskId: gate.id }, 'owner')).status, 409)
  assert.equal((await action('task.update', { ...payload, planId: 'old' }, 'owner')).status, 409)
  const cancelled = await action('task.update', payload, 'owner')
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json))
  assert.equal(cancelled.json.currentPlan.tasks[0].cancellationApproval.peerId, 'owner')
  await policy([])
  assert.equal((await action('task.update', { ...payload, cancellationImpact: '修改' }, 'owner')).status, 403)
})

test('targeted collaboration message routes: delivery receipts, rejection trace, backfill, idempotent retry and reply linkage', async t => {
  const api = await startApi(t)
  const opened = await call(api.handler, 'POST', `${API}/engine/goals`, { draft: { objective: '定向消息路由', repo: 'web-app' } })
  assert.equal(opened.status, 200, JSON.stringify(opened.json))
  const goalId = opened.json.goal?.id ?? opened.json.id
  const created = await call(api.handler, 'POST', `${API}/engine/collaborations`, { goalId, title: '定向路由协同' })
  assert.equal(created.status, 200, JSON.stringify(created.json))
  const collabId = created.json.id
  const action = async (name, payload) => call(api.handler, 'POST', `${API}/engine/collaboration/${collabId}/action`, { action: name, payload })
  const proposed = await action('plan.propose', {
    title: '定向路由计划',
    tasks: [
      { key: 'a', title: '发送任务', roleId: 'role-builtin-investigator', proposedInstance: { name: '发送者' } },
      { key: 'b', title: '接收任务', roleId: 'role-builtin-investigator', proposedInstance: { name: '接收者' } },
    ],
  })
  assert.equal(proposed.status, 200, JSON.stringify(proposed.json))
  const adopted = await action('plan.adopt', { planId: proposed.json.proposedPlan.id,
    revision: proposed.json.proposedPlan.revision, requestId: 'targeted-adopt-1' })
  assert.equal(adopted.status, 200, JSON.stringify(adopted.json))
  const [taskA, taskB] = adopted.json.currentPlan.tasks
  const sender = taskA.instanceId
  const receiver = taskB.instanceId

  const emptyTarget = await action('message.add', {
    fromInstanceId: sender, toInstanceId: '', kind: 'question', body: '缺少接收者 secret-route-body',
  })
  assert.equal(emptyTarget.status, 400)
  assert.equal(emptyTarget.json.errorI18n?.code, 'coordination.message-recipient-required')

  const sent = await action('message.add', {
    fromInstanceId: sender, toInstanceId: receiver, taskId: taskA.id, kind: 'question',
    expectedAction: '确认基准', evidenceRefs: ['artifact:design.md'], body: '请确认基准并回传证据', clientId: 'route-1',
  })
  assert.equal(sent.status, 200, JSON.stringify(sent.json))
  const msg = sent.json.messages.find(item => item.clientId === 'route-1')
  assert.equal(msg.toInstanceId, receiver)
  assert.equal(msg.snapshot.planRevision, adopted.json.currentPlan.revision)
  const receipt = msg.receipts.find(item => item.instanceId === receiver)
  assert.equal(receipt.deliveryStatus, 'delivered')
  assert.ok(sent.json.events.some(event => event.kind === 'member.message-rejected'
    && event.payload.reasonCode === 'coordination.message-recipient-required'))
  assert.equal(/secret-route-body/.test(JSON.stringify(sent.json.events)), false, '拒绝留痕不泄露消息正文')

  const conflict = await action('message.add', {
    fromInstanceId: sender, toInstanceId: receiver, taskId: taskA.id, kind: 'question',
    expectedAction: '确认基准', evidenceRefs: ['artifact:design.md'], body: '不同载荷', clientId: 'route-1',
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.json.errorI18n?.code, 'coordination.message-client-conflict')

  const read = await action('message.read', { messageId: msg.id, instanceId: receiver })
  assert.equal(read.status, 200, JSON.stringify(read.json))
  assert.ok(read.json.messages.find(item => item.id === msg.id).receipts[0].readAt)
  const wrongReader = await action('message.read', { messageId: msg.id, instanceId: sender })
  assert.equal(wrongReader.status, 409)
  assert.equal(wrongReader.json.errorI18n?.code, 'coordination.message-reader-mismatch')
  const deliveredAt = receipt.deliveredAt
  const retried = await action('message.retry', { messageId: msg.id, instanceId: receiver })
  assert.equal(retried.status, 200, JSON.stringify(retried.json))
  const afterRetry = retried.json.messages.filter(item => item.id === msg.id)
  assert.equal(afterRetry.length, 1)
  assert.equal(afterRetry[0].receipts.find(item => item.instanceId === receiver).deliveredAt, deliveredAt)

  const inbox = await action('message.list', { instanceId: receiver, direction: 'received' })
  assert.equal(inbox.status, 200)
  assert.ok(inbox.json.messages.some(item => item.id === msg.id))
  const backfill = await action('message.backfill', { fromSeq: 1, toSeq: msg.seq })
  assert.equal(backfill.status, 200, JSON.stringify(backfill.json))
  assert.equal(backfill.json.backfill.messages.length, 1)
  assert.deepEqual(backfill.json.backfill.messages.map(item => item.seq), [msg.seq])
  const badRange = await action('message.backfill', { fromSeq: 3, toSeq: 1 })
  assert.equal(badRange.status, 400)
  assert.equal(badRange.json.errorI18n?.code, 'coordination.message-backfill-range-invalid')

  const noEvidence = await action('message.add', {
    fromInstanceId: receiver, kind: 'answer', replyTo: msg.id, body: '缺少证据', actionResult: 'done',
  })
  assert.equal(noEvidence.status, 400)
  assert.equal(noEvidence.json.errorI18n?.code, 'coordination.message-reply-evidence-required')
  const replied = await action('message.add', {
    fromInstanceId: receiver, kind: 'answer', replyTo: msg.id, body: '已完成并附证据',
    evidenceRefs: ['artifact:reply.md'], actionResult: 'completed', resolved: true,
  })
  assert.equal(replied.status, 200, JSON.stringify(replied.json))
  const orig = replied.json.messages.find(item => item.id === msg.id)
  assert.equal(orig.status, 'resolved')
  const origReceipt = orig.receipts.find(item => item.instanceId === receiver)
  assert.ok(origReceipt.repliedAt && origReceipt.resolvedAt)
  assert.ok(orig.replyIds.some(id => id === replied.json.messages.at(-1).id))
  const reply = replied.json.messages.at(-1)
  assert.equal(reply.replyTo, msg.id)
  assert.equal(reply.actionResult, 'completed')

  const detail = await call(api.handler, 'GET', `${API}/engine/collaboration/${collabId}`)
  assert.equal(detail.status, 200)
  assert.ok(detail.json.messages.some(item => item.id === msg.id && item.toInstanceId === receiver))
})
