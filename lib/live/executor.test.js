import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git } from './repo.js'
import { executeTicket, resumeTicket, restoreTicketCandidate, answerTicket, resumeInterruptedTicket, gateCommands, methodGatePlanOf, workerBrief, workerTask, workerContext,
  mergeRequestDescription, runCommand, refreshTicketCi, injectTicket, publishTicket, checkUat, commitMessageFor,
  uatFingerprint, checkMerged, verifyTicket, reconcileTicketFromGitlab, usesPushOptionMr, normalizeReport,
  PUBLISHABLE_STATUSES, continuationOf, resetToCandidate, publishHeld } from './executor.js'
import { unverifiedStartBlock } from './executor.js'
import { OperationStore } from './operations.js'
import { normalizeRepos } from './repos.js'
import { loadLiveConfig } from './config.js'
import { listLiveConfigHistory, updateLiveConfig } from './live-json.js'
import { deriveInboxItems, Engine } from './engine.js'
import { readFile } from 'node:fs/promises'

const config = normalizeRepos({
  enabled: true,
  repo: '/tmp/repo', baseBranch: 'dev', featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', pollSeconds: 10,
  defaultRepo: 'p', repos: [{ id: 'p', repo: '/tmp/repo', baseBranch: 'dev' }],
  octo: { watchChatIds: ['chat-1'], channelType: 2, allowSenderIds: [], allowAnyHuman: true, cliPath: '/bin/true' },
  gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api' },
  eval: { mode: 'rules' },
  executor: { enabled: true, allowPush: true, allowReply: false, workers: { dsh: { enabled: true } },
    gates: ['standards', 'backend', 'frontend'],
    timeoutMs: 60_000, gateTimeoutMs: 60_000, model: null },
})

function makeEngine(overrides = {}) {
  const ticket = {
    id: 'tkt_test', title: '银行账户必填校验', body: '修复：保存收款单时校验银行账户必填', status: 'queued',
    createdAt: '2026-11-04T00:00:00.000Z', updatedAt: '2026-11-04T00:00:00.000Z', assignments: [],
    origin: { channelId: 'chat-1', channelType: 2, triggerId: 'trg_1', decisionId: 'dec_1', threadKey: 'octo:chat-1' },
    links: { branch: null, mergeRequest: null, pipeline: null }, ...overrides.ticket,
  }
  const doc = { tickets: { [ticket.id]: ticket }, runs: [] }
  const engine = {
    readConfig: () => ({ exists: true, config, tokens: { octo: 'tok', gitlab: undefined }, error: undefined }),
    state: { tickets: doc.tickets, get runs() { return doc.runs }, atomic: async (mutate) => mutate(doc) },
    // The real engine keeps the stop request on the authoritative entry, which `persist()` replaces; the executor must
    // read it through these helpers, not from a captured ticket object (review P1 AC-03).
    isStopRequested: id => Boolean(engine.state.tickets[id]?.stopRequested),
    requestStop: async (id, { by, note, terminal } = {}) => {
      const entry = engine.state.tickets[id]
      if (!entry) return { missing: true }
      if (!entry.stopRequested) {
        entry.stopRequested = { at: new Date().toISOString(), ...(by ? { by } : {}), ...(note ? { note } : {}),
          ...(terminal === true ? { terminal: true } : {}) }
      }
      return { stopping: true, ticket: entry }
    },
    clearStopRequest: id => {
      const entry = engine.state.tickets[id]
      if (!entry?.stopRequested) return false
      delete entry.stopRequested
      return true
    },
  }
  return { engine, ticket, doc }
}

function fakeDeps(overrides = {}) {
  const calls = { commands: [], pushes: [], commits: [] }
  return {
    calls,
    deps: {
      prepareWorktree: async () => ({ path: '/tmp/wt/tkt_test', branch: 'feature/tkt_test', baseFound: true, baseSha: 'abc123',
        reused: false }),
      // R03: publish refuses to freeze without a baseline; the fake repo resolves origin/<baseBranch> to the fixture sha.
      git: async () => 'abc123',
      runWorker: async () => ({ sessionId: 'worker-tkt_test', timedOut: false, text: '改了 validator 并跑了单测', toolCalls: ['bash', 'edit'] }),
      changedPaths: async () => ['ebs/ebs-ar/src/main/java/X.java'],
      runCommand: async (command) => { calls.commands.push(command); return { exitCode: 0, timedOut: false, durationMs: 5, output: 'ok' } },
      hasChanges: async () => true,
      commitAll: async () => { calls.commits.push(true); return { sha: 'deadbeef', subject: 'fix: x' } },
      assertSafeWorktree: async () => ({ paths: [] }),
      pushBranch: async () => { calls.pushes.push(true); return { pushed: true, branch: 'feature/tkt_test', sha: 'deadbeef' } },
      // T03/N04: candidates are frozen around the gate rounds; the tests stub both sides unless they exercise drift.
      freezeCandidate: async ({ baseSha, ticketId }) => ({ id: 'cand_test', commit: 'cand-commit', tree: 'tree_test',
        baseSha, files: [], newFiles: [], digest: 'digest_test' }),
      candidateDrift: async () => ({ same: true, changed: [] }),
      ...overrides,
    },
  }
}

/**
 * The host services a dispatch probe reads (§3.3). Executor tests run under a verified backend so that a run can be
 * dispatched at all: without a probe the store is `unverified` and dispatch refuses by contract (§3.7).
 */
function hostCtx({ tools = ['write', 'edit', 'bash', 'web_search', 'web_fetch'], ready = true } = {}) {
  return {
    get(name) {
      if (name === 'agentPresets') {
        return { resolve: async () => ({ id: 'standard', tools: tools.map(name => ({ name })) }) }
      }
      if (name === 'web') return { searchReady: () => ready, fetchReady: () => ready }
      return undefined
    },
  }
}

test('gate commands mirror the CI checks', () => {
  const commands = gateCommands(config)
  assert.match(commands.standards.command, /standards_check\.py/)
  assert.match(commands.backend.command, /mvn -B -ntp test/)
  assert.match(commands.frontend.command, /pnpm lint/)
})

test('worker brief carries hard boundaries and the ticket', () => {
  const brief = workerBrief({ id: 'tkt_x', title: 't' }, config)
  assert.match(brief, /git push/)
  assert.match(brief, /never run production or database DDL\/DML/)
  assert.doesNotMatch(brief, /db\/apps\//)
  assert.match(brief, /tkt_x/)
  assert.match(workerTask({ title: 't', body: 'b' }), /不要提交、不要推送/)
  // A pasted multi-item report: the task is the request itself — no title, no label, no scope narrowing.
  const multi = workerTask({ title: '修复问题 1', body: '问题 1：…\n问题 2：…\n问题 3：…' }, { name: 'ml-ebs' })
  assert.match(multi, /^处理这个 ml-ebs 工单：\n问题 1：/)
  assert.doesNotMatch(multi, /修复问题 1/)
  assert.doesNotMatch(multi, /原始请求/)
  assert.match(multi, /问题 3：/)
  // A revision round carries the human requirements in order and tells the worker to keep the previous attempt.
  const revised = workerTask({ title: 't', body: '原始需求', revisions: [
    { id: 'rev_1', at: '2026-11-08T00:00:00.000Z', text: 'BI 表改到 CUX' },
    { id: 'rev_2', at: '2026-11-08T00:01:00.000Z', text: '参数名保持 p_Ledger_Id' },
  ] })
  assert.match(revised, /追加要求/)
  assert.match(revised, /1\. BI 表改到 CUX/)
  assert.match(revised, /2\. 参数名保持 p_Ledger_Id/)
  assert.match(revised, /上一轮的改动已留在当前工作树里/)
  assert.ok(revised.indexOf('原始需求') < revised.indexOf('BI 表改到 CUX'))
  // Older revisions stay bounded: the worker gets the last ten, never the whole history.
  const many = Array.from({ length: 15 }, (_, index) => ({ text: `rev ${index}` }))
  const bounded = workerTask({ title: 't', revisions: many })
  assert.ok(!bounded.includes('rev 4'))
  assert.match(bounded, /rev 14/)
})

test('a referenced ticket report is carried into the worker task as background', () => {
  const parent = { id: 'tkt_parent0001', title: 'BI 方案', status: 'closed', body: '原始请求',
    links: { report: { text: '报告：统一 freeze.md 口径并完成 BI-02', backend: 'dsh', workType: 'analysis' } } }
  const engine = { state: { tickets: { 'tkt_parent0001': parent } } }
  const ticket = { id: 'tkt_child0001', title: '落地报告', body: '按 tkt_parent0001 的报告落地 BI-02',
    revisions: [{ text: '也参考 tkt_parent0001 的验收部分' }] }
  const context = workerContext(engine, ticket, '此前的提问与回答：问：x\n答：y')
  const task = workerTask(ticket, { name: 'ml-ebs' }, context)
  assert.match(task, /此前的提问与回答/)
  assert.match(task, /引用工单/)
  assert.match(task, /tkt_parent0001 — BI 方案/)
  assert.match(task, /统一 freeze\.md 口径并完成 BI-02/)
  // The reference block appears once even though the body and a revision both name the same Ticket.
  assert.equal((task.match(/### tkt_parent0001/g) ?? []).length, 1)
})

test('runCommand captures output and times out', async () => {
  const ok = await runCommand('echo hello', { cwd: process.cwd() })
  assert.equal(ok.exitCode, 0)
  assert.match(ok.output, /hello/)
  const slow = await runCommand('sleep 2', { cwd: process.cwd(), timeoutMs: 100 })
  assert.equal(slow.timedOut, true)
  assert.equal(slow.exitCode, 124)
})

test('runCommand timeout kills the whole process group, not only bash', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'superagent-runcommand-'))
  try {
    const marker = join(cwd, 'orphan-wrote-this')
    // The background subshell is a child of the bash group; killing only bash would leave it running and writing.
    const result = await runCommand(`(sleep 1.5; echo late > ${marker}) & sleep 30`, { cwd, timeoutMs: 1000 })
    assert.equal(result.timedOut, true)
    await new Promise(resolve => setTimeout(resolve, 2000))
    assert.equal(existsSync(marker), false)
  } finally { await rm(cwd, { recursive: true, force: true }) }
})

test('a dry run stops after gates: no push, no MR, ticket ready', async () => {
  const { engine, ticket } = makeEngine()
  const fake = fakeDeps()
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.status, 'dry-run')
  assert.equal(run.stopReason, 'done')
  // AC-10: the run keeps the repository configuration it executed under, so a later config edit is auditable.
  assert.equal(run.repo?.repo, '/tmp/repo')
  assert.equal(run.repo?.baseBranch, 'dev')
  assert.equal(run.repo?.createMr, 'api')
  assert.ok(Array.isArray(run.repo?.gateNames))
  assert.equal(run.errorCode, undefined)
  assert.ok(run.leaseAt)
  assert.equal(run.trace, undefined)
  assert.equal(ticket.status, 'ready')
  assert.equal(fake.calls.pushes.length, 0)
  assert.equal(fake.calls.commits.length, 0)
  assert.ok(fake.calls.commands.some(command => command.includes('pnpm install')))
  assert.ok(fake.calls.commands.some(command => command.includes('standards_check')))
  const names = run.steps.map(step => step.name)
  for (const name of ['prepare-worktree', 'worker', 'changed-paths', 'gate:standards', 'gate:backend', 'gate:frontend']) {
    assert.ok(names.includes(name), name)
  }
})

test('failRun 支持带 i18n 的普通 Error：写入 run.errorI18n 与 assignment.report.textI18n', async () => {
  const { engine, ticket } = makeEngine()
  const i18n = { code: 'executor.test-plain', values: { detail: 'x' } }
  const fake = fakeDeps({ hasChanges: async () => {
    throw Object.assign(new Error('worker refused'), { i18n })
  } })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(run.status, 'failed')
  assert.equal(run.error, 'worker refused')
  assert.deepEqual(run.errorI18n, i18n)
  const report = ticket.assignments.at(-1).report
  assert.equal(report.state, 'failed')
  assert.deepEqual(report.textI18n, i18n)
})

test('workflow hold stops before commit: gates ran, nothing pushed, ticket waits for the workflow decision', async () => {
  const { engine, ticket } = makeEngine()
  const fake = fakeDeps()
  // M04 hold: the node is not done until the workflow decides; a hold run must never commit or push on its own.
  ticket.workflow = { nodeId: 'implement-1', goalId: 'G-1', lifecycleStage: '开发' }
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps,
    workflowHold: true, extraContext: { workflowBrief: { node: 'implement-1' } } })
  assert.equal(run.status, 'gates-passed')
  assert.equal(run.stopReason, 'workflow-held')
  assert.equal(ticket.status, 'workflow-held')
  assert.equal(ticket.workflowHold.runId, run.id)
  assert.equal(ticket.workflowHold.candidate.commit, run.candidate.commit)
  assert.deepEqual(run.workflowHold.reasonI18n, { code: 'executor.workflow-held' })
  assert.equal(fake.calls.pushes.length, 0)
  assert.equal(fake.calls.commits.length, 0)
})

test('a failing gate parks the ticket for a human instead of failing it', async () => {
  const { engine, ticket } = makeEngine()
  const fake = fakeDeps({ runCommand: async (command) => ({ exitCode: command.includes('mvn') ? 1 : 0, timedOut: false,
    durationMs: 7, output: command.includes('mvn') ? 'BUILD FAILURE' : 'ok' }) })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(run.status, 'waiting_for_human')
  assert.equal(run.stopReason, 'gate_failed')
  assert.equal(run.errorCode, 'gate_failed')
  assert.equal(run.pendingGate.name, 'backend')
  assert.equal(run.pendingGate.exitCode, 1)
  assert.equal(run.pendingGate.timedOut, false)
  assert.match(run.pendingGate.outputTail, /BUILD FAILURE/)
  assert.deepEqual(run.pendingGate.changedPaths, ['ebs/ebs-ar/src/main/java/X.java'])
  assert.ok(run.pendingGate.at)
  assert.ok(run.leaseAt)
  assert.equal(ticket.status, 'gate-blocked')
  assert.deepEqual(ticket.pendingGate, run.pendingGate)
  assert.equal(ticket.assignments.at(-1).report.state, 'waiting')
  assert.match(ticket.assignments.at(-1).report.text, /backend/)
  assert.deepEqual(ticket.assignments.at(-1).report.textI18n, { code: 'executor.gate-wait', values: { gate: 'backend' } })
  assert.ok(run.steps.some(entry => entry.name === 'awaiting-human' && entry.gate === 'backend'))
  // Evidence only: nothing was committed or pushed while the gate was red.
  assert.equal(fake.calls.pushes.length, 0)
  assert.equal(fake.calls.commits.length, 0)
  assert.equal(run.gates.at(-1).name, 'backend')
  assert.equal(run.gates.at(-1).exitCode, 1)
})

test('worker timeout marks the run failed with stopReason=timeout', async () => {
  const { engine, ticket } = makeEngine()
  const fake = fakeDeps({ runWorker: async () => ({ sessionId: 'worker-x', timedOut: true, text: '', toolCalls: [] }) })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.status, 'failed')
  assert.match(run.error, /timed out/)
  assert.equal(run.stopReason, 'timeout')
  assert.equal(run.errorCode, 'timeout')
})

test('autoRetry turns a worker timeout into a retryable ticket that keeps its worktree', async () => {
  const { engine, ticket } = makeEngine()
  const retryConfig = { ...config, executor: { ...config.executor, autoRetry: true, autoRetryMax: 2 } }
  engine.readConfig = () => ({ exists: true, config: retryConfig, tokens: { octo: 'tok', gitlab: undefined }, error: undefined })
  const fake = fakeDeps({ runWorker: async () => ({ sessionId: 'worker-x', timedOut: true, text: '', toolCalls: [] }) })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.status, 'failed')
  assert.equal(run.stopReason, 'timeout')
  assert.equal(ticket.status, 'ready')
  assert.equal(ticket.autoRetry.attempts, 0)
  assert.equal(ticket.autoRetry.max, 2)
  assert.equal(ticket.autoRetry.runId, run.id)
})

test('autoRetry gives up at autoRetryMax instead of staying retryable forever', async () => {
  const { engine, ticket } = makeEngine()
  const retryConfig = { ...config, executor: { ...config.executor, autoRetry: true, autoRetryMax: 2 } }
  engine.readConfig = () => ({ exists: true, config: retryConfig, tokens: { octo: 'tok', gitlab: undefined }, error: undefined })
  ticket.autoRetry = { attempts: 2, max: 2, runId: 'run_old' }
  const fake = fakeDeps({ runWorker: async () => ({ sessionId: 'worker-x', timedOut: true, text: '', toolCalls: [] }) })
  // A retry run (trigger auto) must not reset the streak it is counting; only an explicit human rerun does.
  await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, trigger: 'auto', deps: fake.deps })
  assert.equal(ticket.status, 'failed')
  assert.equal(ticket.autoRetry.attempts, 2)
})

test('worker_lost fails the run but keeps the ticket retryable and raises a failure inbox todo', async () => {
  const { engine, ticket } = makeEngine()
  const workerCalls = []
  const localConfig = { ...config, executor: { ...config.executor, workerIdleTimeoutMs: 120_000 } }
  engine.readConfig = () => ({ exists: true, config: localConfig, tokens: { octo: 'tok', gitlab: undefined }, error: undefined })
  const fake = fakeDeps({ runWorker: async (options) => {
    workerCalls.push(options)
    return { sessionId: 'worker-lost', timedOut: false, text: '', toolCalls: [], error: 'worker_lost',
      events: [{ type: 'error', at: '2026-11-12T00:00:00.000Z', state: 'worker_lost' }] }
  } })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })

  // The watchdog window is forwarded from config, not hard-coded in the executor.
  assert.equal(workerCalls.length, 1)
  assert.equal(workerCalls[0].idleTimeoutMs, 120_000)
  assert.equal(run.status, 'failed')
  assert.equal(run.stopReason, 'worker_lost')
  assert.equal(run.errorCode, 'worker_lost')
  assert.match(run.error, /without reporting turn\/end/)
  const workerStep = run.steps.filter(step => step.name === 'worker').at(-1)
  assert.equal(workerStep.state, 'failed')
  assert.equal(workerStep.error, 'worker_lost')
  assert.equal(run.steps.find(step => step.name === 'error').retryable, true)

  // Retryable: the Ticket leaves `working`, keeps its branch/worktree, and can be executed again.
  assert.equal(ticket.status, 'ready')
  assert.equal(ticket.links.branch, 'feature/tkt_test')
  assert.equal(ticket.links.worktree, '/tmp/wt/tkt_test')
  assert.equal(ticket.assignments.at(-1).state, 'ended')
  assert.ok(ticket.activities.some(activity => activity.kind === 'run' && /worker 失联/.test(activity.detail ?? '')))
  assert.ok(ticket.activities.some(activity => activity.kind === 'status' && activity.to === 'ready'))
  assert.equal(fake.calls.commits.length, 0)
  assert.equal(fake.calls.pushes.length, 0)

  // The failure is visible on the desk even though the Ticket is retryable (`ready`).
  const items = deriveInboxItems({ state: { tickets: engine.state.tickets, runs: engine.state.runs },
    loaded: { config: localConfig } })
  const failure = items.find(item => item.kind === 'failure')
  assert.ok(failure)
  assert.match(failure.title, /worker 失联，可重试/)
  assert.match(failure.summary, /turn\/end/)
  assert.deepEqual(failure.refs, { ticketId: ticket.id, runId: run.id })
  assert.equal(failure.dedupeKey, `failure:${ticket.id}:${run.id}`)
})

test('a merge-blocked Ticket becomes a blocking inbox item that names the reason', () => {
  const items = deriveInboxItems({
    state: { tickets: { tkt_m: { id: 'tkt_m', title: '合并被阻塞的工单', status: 'merge-blocked', repoId: 'ml-ebs',
      links: { commit: 'sha1', mergeRequest: { iid: 9, headSha: 'sha1', state: 'opened' },
        autoMerge: { state: 'blocked', reason: 'conflict', detail: 'has-conflicts', iid: 9,
          at: '2026-11-30T05:00:00.000Z' } } } }, runs: [] },
    loaded: { config: { ...config, executor: { ...config.executor, allowMerge: true } } },
  })
  const merge = items.find(item => item.kind === 'merge')
  assert.ok(merge)
  assert.equal(merge.blocking, true)
  assert.match(merge.title, /合并被阻塞/)
  assert.match(merge.summary, /冲突/)
  // The dedupe key follows the MR head: a repaired head is a new problem and the old item resolves itself.
  assert.equal(merge.dedupeKey, 'merge:tkt_m:sha1')
  assert.equal(merge.refs.ticketId, 'tkt_m')
  assert.equal(merge.refs.iid, 9)
})

test('allowPush=false runs gates, commits locally and never pushes (D2-06)', async () => {
  const { engine, ticket } = makeEngine()
  const localConfig = { ...config, executor: { ...config.executor, allowPush: false } }
  engine.readConfig = () => ({ exists: true, config: localConfig, tokens: { octo: 'tok', gitlab: undefined } })
  const fake = fakeDeps()
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(run.status, 'gates-passed')
  assert.equal(ticket.status, 'ready')
  // The work is delivered as a local commit a person can publish later; only the push is withheld.
  assert.equal(fake.calls.commits.length, 1)
  assert.equal(ticket.links.commit, 'deadbeef')
  assert.ok(run.steps.some(entry => entry.name === 'commit' && entry.state === 'ok'))
  assert.equal(fake.calls.pushes.length, 0)
  assert.match(run.handoff?.nextAction ?? '', /allowPush/)
})

test('executor.enabled=false refuses a non-dry run', async () => {
  const { engine, ticket } = makeEngine()
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: false } },
    tokens: { octo: 'tok', gitlab: undefined } })
  await assert.rejects(() => executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fakeDeps().deps }),
    /executor\.enabled is false/)
})

test('a successful push-mode run commits, pushes with MR options and records the MR URL', async () => {
  const { engine, ticket } = makeEngine()
  engine.readConfig = () => ({ exists: true, config: { ...config,
    gitlab: { ...config.gitlab, createMr: 'push' },
    repos: [{ ...config.repos[0], gitlab: { ...config.repos[0].gitlab, createMr: 'push' } }],
    executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok' }, error: undefined })
  const fake = fakeDeps()
  const pushedWith = []
  fake.deps.pushBranch = async (options) => {
    pushedWith.push(options.pushOptions)
    return { pushed: true, branch: options.branch, sha: 'deadbeef',
      mergeRequest: { webUrl: 'https://gitlab.example/mr/9', iid: 9 } }
  }
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(run.status, 'mr-open')
  assert.equal(ticket.status, 'mr-open')
  assert.equal(pushedWith.length, 1)
  assert.ok(pushedWith[0].includes('merge_request.create'))
  assert.ok(pushedWith[0].some(option => option.startsWith('merge_request.target=dev')))
  assert.equal(ticket.links.mergeRequest.webUrl, 'https://gitlab.example/mr/9')
  assert.equal(ticket.links.branch, 'feature/tkt_test')
  assert.equal(ticket.links.commit, 'deadbeef')
})

test('a GitHub remote is pushed without GitLab MR push options and records the create-PR link', async () => {
  const { engine, ticket } = makeEngine()
  engine.readConfig = () => ({ exists: true, config: { ...config,
    gitlab: { ...config.gitlab, baseUrl: 'https://github.com', createMr: 'push', ci: false },
    repos: [{ ...config.repos[0], gitlab: { ...config.repos[0].gitlab,
      baseUrl: 'https://github.com', createMr: 'push', ci: false } }],
    executor: { ...config.executor, enabled: true, allowPush: true } }, tokens: { octo: 'tok' }, error: undefined })
  const fake = fakeDeps()
  const pushedWith = []
  fake.deps.pushBranch = async (options) => {
    pushedWith.push(options.pushOptions)
    return { pushed: true, branch: options.branch, sha: 'deadbeef',
      mergeRequest: { webUrl: 'https://github.com/owner/repo/pull/new/feature/tkt_test', created: false } }
  }
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(run.status, 'mr-open')
  assert.equal(ticket.status, 'mr-open')
  // GitHub ignores merge_request.* options (and rejected option-bearing pushes once), so nothing is passed.
  assert.deepEqual(pushedWith[0], [])
  assert.equal(ticket.links.mergeRequest.webUrl, 'https://github.com/owner/repo/pull/new/feature/tkt_test')
  // GitLab remotes keep the push-option path untouched.
  assert.equal(usesPushOptionMr({ gitlab: { baseUrl: 'https://gitlab.example.com' } }), true)
  assert.equal(usesPushOptionMr({ gitlab: { baseUrl: 'https://github.com' } }), false)
  assert.equal(usesPushOptionMr({}), true)
})

test('API mode without a token fails before pushing so no token-less half-publish happens', async () => {
  const { engine, ticket } = makeEngine()
  const fake = fakeDeps()
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(run.status, 'failed')
  assert.match(run.error, /gitlab token is not configured/)
  assert.equal(fake.calls.pushes.length, 0)
})

test('merge request description names the ticket, gates and worker summary', () => {
  const ticket = { id: 'tkt_x', body: 'req' }
  const run = { gates: [{ name: 'standards', exitCode: 0 }, { name: 'backend', exitCode: 0 }], worker: { text: 'done' } }
  const description = mergeRequestDescription(ticket, run)
  assert.match(description, /tkt_x/)
  assert.match(description, /standards: exit 0/)
  assert.match(description, /done/)
  assert.match(description, /请人工评审后合并/)
  // A repository that auto-merges must not claim the opposite in the MR text the reviewer reads.
  assert.doesNotMatch(description, /禁止自动合并/)
  const auto = mergeRequestDescription(ticket, run, undefined, { autoMerge: true })
  assert.match(auto, /CI 通过后由执行器自动合并/)
  assert.doesNotMatch(auto, /禁止自动合并/)
})

// ---------------------------------------------------------------------------
// Auto-merge blocked at delivery (#90): a failed merge is a state, not a silent `ci-passed`.
// ---------------------------------------------------------------------------

function autoMergeEngine() {
  const { engine, ticket } = ciEngine()
  engine.readConfig = () => ({ exists: true, config: { ...config,
    executor: { ...config.executor, allowMerge: true } }, tokens: { gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  return { engine, ticket }
}

test('a conflicted auto-merge is recorded as merge-blocked and the merge API is never called', async () => {
  const { engine, ticket } = autoMergeEngine()
  const mr = { iid: 7, webUrl: 'https://gitlab.example/mr/7', state: 'opened', sha: 'abc123',
    hasConflicts: true, mergeStatus: 'cannot_be_merged', detailedMergeStatus: 'conflict' }
  const calls = []
  const gitlab = fakeGitlab({ mr, mrPipelines: [{ id: 11, status: 'success', sha: 'abc123' }] })
  gitlab.mergeMergeRequest = async () => { calls.push('merge'); return { ...mr, state: 'merged' } }
  const result = await refreshTicketCi({ engine, ticketId: ticket.id, deps: { createGitlabClient: () => gitlab } })
  // GitLab's own verdict is enough: calling the merge API would only learn the same thing again as a bare 405.
  assert.deepEqual(calls, [])
  assert.equal(result.autoMerge.state, 'blocked')
  assert.equal(result.autoMerge.reason, 'conflict')
  assert.equal(result.autoMerge.detail, 'has-conflicts')
  assert.equal(result.status, 'merge-blocked')
  assert.equal(ticket.status, 'merge-blocked')
  assert.equal(ticket.links.mergeRequest.hasConflicts, true)
})

test('a policy block is merge-blocked with the policy reason, and a transient check stays merge-pending', async () => {
  const policy = autoMergeEngine()
  const policyMr = { iid: 7, webUrl: 'https://gitlab.example/mr/7', state: 'opened', sha: 'abc123',
    detailedMergeStatus: 'not_approved' }
  const policyResult = await refreshTicketCi({ engine: policy.engine, ticketId: policy.ticket.id, deps: {
    createGitlabClient: () => fakeGitlab({ mr: policyMr, mrPipelines: [{ id: 11, status: 'success', sha: 'abc123' }] }),
  } })
  assert.equal(policyResult.autoMerge.reason, 'policy')
  assert.equal(policyResult.status, 'merge-blocked')

  const transient = autoMergeEngine()
  const transientMr = { iid: 7, webUrl: 'https://gitlab.example/mr/7', state: 'opened', sha: 'abc123',
    mergeStatus: 'checking' }
  const transientResult = await refreshTicketCi({ engine: transient.engine, ticketId: transient.ticket.id, deps: {
    createGitlabClient: () => fakeGitlab({ mr: transientMr, mrPipelines: [{ id: 11, status: 'success', sha: 'abc123' }] }),
  } })
  // Still being checked: not blocked, and the auto loop keeps watching — `merge-pending` is observed by the engine.
  assert.equal(transientResult.autoMerge.state, 'pending')
  assert.equal(transientResult.status, 'merge-pending')
})

test('the merge API 405 is classified from the MR it re-reads', async () => {
  const { engine, ticket } = autoMergeEngine()
  const mergeable = { iid: 7, webUrl: 'https://gitlab.example/mr/7', state: 'opened', sha: 'abc123',
    detailedMergeStatus: 'mergeable' }
  const conflicted = { ...mergeable, hasConflicts: true, mergeStatus: 'cannot_be_merged', detailedMergeStatus: 'conflict' }
  let reads = 0
  const gitlab = fakeGitlab({ mr: mergeable, mrPipelines: [{ id: 11, status: 'success', sha: 'abc123' }] })
  gitlab.getMergeRequest = async () => { reads += 1; return reads === 1 ? mergeable : conflicted }
  gitlab.mergeMergeRequest = async () => {
    throw Object.assign(new Error('405 Method Not Allowed'), { status: 405 })
  }
  const result = await refreshTicketCi({ engine, ticketId: ticket.id, deps: { createGitlabClient: () => gitlab } })
  assert.equal(reads, 2)
  assert.equal(result.autoMerge.state, 'blocked')
  assert.equal(result.autoMerge.reason, 'conflict')
  assert.match(result.autoMerge.error, /405/)
  assert.equal(result.status, 'merge-blocked')
})

test('a red pipeline is still ci-failed, not a merge block', async () => {
  const { engine, ticket } = autoMergeEngine()
  const gitlab = fakeGitlab({ mr: { ...OPEN_MR, sha: 'abc123' },
    mrPipelines: [{ id: 11, status: 'failed', sha: 'abc123' }] })
  const result = await refreshTicketCi({ engine, ticketId: ticket.id, deps: { createGitlabClient: () => gitlab } })
  assert.equal(result.status, 'ci-failed')
  assert.equal(ticket.links.autoMerge, undefined)
})


test('restoring a Ticket candidate brings the worktree back to what the run verified (AC-SDLC-015)', async () => {
  const { engine, ticket, doc } = makeEngine({ ticket: { id: 'tkt_restore', status: 'failed',
    links: { branch: 'feature/tkt_restore', worktree: '/tmp/wt/tkt_restore' } } })
  const run = { id: 'run_1', ticketId: 'tkt_restore', status: 'failed', startedAt: '2026-12-08T00:00:00Z',
    worktree: '/tmp/wt/tkt_restore', candidate: { id: 'cand_1', commit: 'c1', tree: 't1', baseSha: 'b1' } }
  doc.runs.push(run)
  ticket.runId = 'run_1'
  const restored = []
  const result = await restoreTicketCandidate({ engine, ticketId: ticket.id, deps: {
    restoreCandidate: async input => { restored.push(input); return { head: 'c1', tree: 't1' } } } })
  assert.deepEqual(result, { ticketId: 'tkt_restore', runId: 'run_1', candidate: 'cand_1', head: 'c1', tree: 't1' })
  assert.equal(restored.length, 1)
  assert.equal(restored[0].cwd, '/tmp/wt/tkt_restore')
  assert.equal(restored[0].candidate.commit, 'c1')
  const live = doc.tickets.tkt_restore
  assert.equal(live.links.candidate, 'cand_1')
  assert.match(live.activities.at(-1).detail, /已回到候选 cand_1/)
  // A Ticket that never froze a candidate says so instead of restoring to an arbitrary tree.
  doc.tickets.tkt_restore.links = { branch: 'b' }
  delete doc.runs[0].candidate
  await assert.rejects(() => restoreTicketCandidate({ engine, ticketId: ticket.id, deps: {
    restoreCandidate: async () => { throw new Error('should not run') } } }), /没有冻结过的候选/)
})

test('a change run freezes its candidate and refuses a tree edited during the gates (AC-SDLC-013/027)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'run-candidate-'))
  await git(['init', '-q'], root)
  await git(['config', 'user.email', 'superagent@example.test'], root)
  await git(['config', 'user.name', 'superagent'], root)
  await writeFile(join(root, 'validator.js'), 'export const required = false\n')
  await git(['add', '-A'], root)
  await git(['commit', '-q', '-m', 'base'], root)
  const baseSha = String(await git(['rev-parse', 'HEAD'], root)).trim()
  t.after(() => rm(root, { recursive: true, force: true }))
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_cand3', status: 'queued',
    links: { branch: 'feature/tkt_cand3', worktree: root, mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config,
    executor: { ...config.executor, enabled: true, allowPush: false } },
    tokens: { octo: 'tok' }, error: undefined })
  const calls = { commits: 0, pushes: 0 }
  const stateDir = await mkdtemp(join(tmpdir(), 'run-candidate-state-'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  engine.stateDir = stateDir
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: {
    prepareWorktree: async () => ({ path: root, branch: 'feature/tkt_cand3', baseFound: true, baseSha, reused: true }),
    runWorker: async () => ({ sessionId: 's', timedOut: false, text: '加了必填校验', toolCalls: ['edit'] }),
    changedPaths: async () => ['validator.js'],
    // A gate that writes into the worktree is exactly the "candidate changed under the verifier" case.
    runCommand: async command => {
      await writeFile(join(root, 'validator.js'), 'export const required = true\n')
      return { exitCode: 0, timedOut: false, durationMs: 2, output: command.includes('deploy_object') ? '待部署对象' : 'ok' }
    },
    hasChanges: async () => true,
    commitAll: async () => { calls.commits += 1; return { sha: 'deadbeef', subject: 'fix: x' } },
    assertSafeWorktree: async () => ({ paths: [] }),
    pushBranch: async () => { calls.pushes += 1; return { pushed: true, branch: 'b', sha: 'deadbeef' } },
  } })
  assert.equal(run.status, 'failed')
  assert.equal(run.errorCode, 'gate_failed')
  assert.match(String(run.error), /候选在验证期间被修改/)
  const candidateStep = run.steps.find(step => step.name === 'candidate')
  assert.equal(candidateStep.state, 'ok')
  assert.match(candidateStep.id, /^cand_/)
  assert.equal(run.candidate.drift.same, false)
  assert.deepEqual(run.candidate.drift.changed.map(entry => entry.path), ['validator.js'])
  assert.equal(calls.commits, 0, 'no commit from an unreproducible tree')
  assert.equal(calls.pushes, 0)
  // No acceptance round is written for a tree the gates could not reproduce.
  assert.equal(engine.acceptance?.get(ticket.id)?.rounds?.length ?? 0, 0)
})

test('injectTicket creates a manual ticket through the same rules', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'executor-inject-'))
  try {
    const { engine, doc } = makeEngine()
    engine.readConfig = () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined })
    const ticket = await injectTicket({ engine, title: '修复银行账户必填', body: '保存收款单时校验银行账户必填',
      route: { backend: 'dsh', deliverable: 'change' } })
    assert.ok(ticket.id.startsWith('tkt_'))
    assert.equal(ticket.status, 'queued')
    assert.deepEqual(doc.tickets[ticket.id].routeSelection, { backend: 'dsh', deliverable: 'change' })
    // The creation response carries the same preview the run will use (deliverable + capabilities + backend).
    assert.equal(ticket.routePreview.deliverable, 'change')
    assert.deepEqual(ticket.routePreview.capabilities, ['edit'])
    // Unknown fields and disabled backends are dropped instead of being persisted and ignored later.
    const sanitized = await injectTicket({ engine, title: '整理文档', body: '只读梳理 README',
      route: { backend: 'codex', deliverable: 'report', extra: 'x' } })
    assert.deepEqual(doc.tickets[sanitized.id].routeSelection, { deliverable: 'report' })
    assert.ok(doc.tickets[ticket.id])
    await assert.rejects(() => injectTicket({ engine, title: '生产 DDL', body: '执行生产 DDL' }), /highRisk/)
    const text = await readFile(join(stateDir, 'nope'), 'utf8').catch(() => '')
    assert.equal(text, '')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('refreshTicketCi without an MR or token is a no-op', async () => {
  const { engine } = makeEngine()
  assert.deepEqual(await refreshTicketCi({ engine, ticketId: 'tkt_test' }), { skipped: 'no-mr' })
})

// ---------------------------------------------------------------------------
// CI / deployment tracking and the publish path (fake GitLab client).
// ---------------------------------------------------------------------------

/** The MR a publish creates: open, nothing merged yet (the platform's real answer right after creation). */
const OPEN_MR = { iid: 7, webUrl: 'https://gitlab.example/mr/7', state: 'opened', mergeStatus: 'can_be_merged',
  mergeCommitSha: 'merge-123' }
/** An MR the platform already merged (adopted on a re-delivery, or the state a verify poll observes). */
const MERGED_MR = { iid: 7, webUrl: 'https://gitlab.example/mr/7', state: 'merged', mergeStatus: 'can_be_merged',
  mergeCommitSha: 'merge-123' }

function fakeGitlab({ mr = OPEN_MR,
  mrPipelines = [{ id: 11, status: 'success', webUrl: 'https://gitlab.example/p/11' }],
  jobs = { 11: [{ id: 1, name: 'backend-test', stage: 'test', status: 'success' }] },
  branchPipelines = [{ id: 21, status: 'success', webUrl: 'https://gitlab.example/p/21', sha: 'merge-123' }],
  branchJobs = [] } = {}) {
  const calls = { pipelines: [], jobs: [] }
  return {
    calls,
    getMergeRequest: async () => mr,
    listMergeRequestPipelines: async () => mrPipelines,
    listPipelineJobs: async (id) => ({ jobs: jobs[id] ?? branchJobs.filter(() => id === 21) }),
    listPipelines: async (query) => { calls.pipelines.push(query); return branchPipelines },
    createMergeRequest: async () => mr,
    listMergeRequests: async () => [],
  }
}

function ciEngine() {
  const ticket = { id: 'tkt_ci', title: 't', body: 'b', status: 'ci-pending', assignments: [],
    links: { branch: 'feature/tkt_ci', mergeRequest: { iid: 7, webUrl: 'https://gitlab.example/mr/7', state: 'opened' } } }
  const doc = { tickets: { [ticket.id]: ticket } }
  return {
    ticket,
    engine: {
      readConfig: () => ({ exists: true, config, tokens: { gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined }),
      state: { tickets: doc.tickets, atomic: async mutate => mutate(doc) },
    },
  }
}

test('a merged MR is followed into the dev pipeline and its deploy job marks the ticket deployed', async () => {
  const { engine, ticket } = ciEngine()
  const gitlab = fakeGitlab({ mr: MERGED_MR, branchJobs: [{ id: 2, name: 'deploy_dev', stage: 'deploy', status: 'success' }] })
  const result = await refreshTicketCi({ engine, ticketId: ticket.id, deps: { createGitlabClient: () => gitlab,
    fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(result.status, 'deployed')
  assert.equal(ticket.links.deployment.deployJob.status, 'success')
  assert.equal(ticket.status, 'deployed')
  assert.deepEqual(gitlab.calls.pipelines[0], { ref: 'dev', perPage: 20 })
})

test('a newer pipeline for another merge commit is not accepted as this ticket deployment', async () => {
  const { engine, ticket } = ciEngine()
  const gitlab = fakeGitlab({ mr: MERGED_MR, branchPipelines: [
    { id: 22, status: 'success', webUrl: 'https://gitlab.example/p/22', sha: 'later-merge' },
    { id: 21, status: 'success', webUrl: 'https://gitlab.example/p/21', sha: 'merge-123' },
  ], branchJobs: [{ id: 2, name: 'deploy_dev', stage: 'deploy', status: 'success' }] })
  const result = await refreshTicketCi({ engine, ticketId: ticket.id, deps: { createGitlabClient: () => gitlab,
    fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(result.status, 'deployed')
  assert.equal(ticket.links.deployment.pipelineId, 21)
  assert.equal(ticket.links.deployment.commit, 'merge-123')
  assert.equal(ticket.links.deployment.sha, 'merge-123')
  assert.equal(ticket.links.deployment.matchesHead, true)
})

test('deployment job identity and platform completion survive polling; a retried job is a new observation', async () => {
  const { engine, ticket } = ciEngine()
  const job = { id: 2, name: 'deploy_dev', stage: 'deploy', status: 'success',
    finishedAt: '2026-12-11T01:00:00Z' }
  const gitlab = fakeGitlab({ mr: MERGED_MR, branchJobs: [job] })
  const deps = { createGitlabClient: () => gitlab, fetchImpl: async () => ({ status: 200 }) }
  const deployment = () => engine.state.tickets[ticket.id].links.deployment
  await refreshTicketCi({ engine, ticketId: ticket.id, deps })
  assert.equal(deployment().deployJob.id, 2)
  assert.equal(deployment().completedAt, job.finishedAt)
  deployment().at = '2026-12-11T01:01:00Z'
  await refreshTicketCi({ engine, ticketId: ticket.id, deps })
  assert.equal(deployment().at, '2026-12-11T01:01:00Z', 'polling does not advance the observation boundary')
  assert.equal(deployment().completedAt, job.finishedAt)
  job.id = 3
  job.finishedAt = '2026-12-11T02:00:00Z'
  await refreshTicketCi({ engine, ticketId: ticket.id, deps })
  assert.equal(deployment().deployJob.id, 3)
  assert.equal(deployment().completedAt, job.finishedAt)
  assert.notEqual(deployment().at, '2026-12-11T01:01:00Z')
})

test('a truncated deployment job list cannot certify deployment even with a visible green job', async () => {
  const { engine, ticket } = ciEngine()
  const gitlab = fakeGitlab({ mr: MERGED_MR })
  const original = gitlab.listPipelineJobs
  gitlab.listPipelineJobs = async id => id === 21
    ? { jobs: [{ id: 2, name: 'deploy_dev', stage: 'deploy', status: 'success' }], truncated: true }
    : original(id)
  const result = await refreshTicketCi({ engine, ticketId: ticket.id,
    deps: { createGitlabClient: () => gitlab, fetchImpl: async () => { throw new Error('must not probe UAT') } } })
  assert.equal(result.status, 'deploy-pending')
  assert.equal(ticket.links.deployment.state, 'jobs-incomplete')
  assert.equal(ticket.links.deployment.uat, undefined)
})

test('without a pipeline for the merge commit the ticket stays merged and never claims a deployment', async () => {
  const { engine, ticket } = ciEngine()
  const gitlab = fakeGitlab({ mr: MERGED_MR, branchPipelines: [
    { id: 22, status: 'success', webUrl: 'https://gitlab.example/p/22', sha: 'later-merge' },
  ], branchJobs: [{ id: 2, name: 'deploy_dev', stage: 'deploy', status: 'success' }] })
  const result = await refreshTicketCi({ engine, ticketId: ticket.id, deps: { createGitlabClient: () => gitlab,
    fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(result.status, 'merged')
  assert.equal(ticket.status, 'merged')
  assert.equal(ticket.links.deployment.sha, null)
  assert.equal(ticket.links.deployment.matchesHead, false)
  assert.equal(ticket.links.deployment.state, 'waiting-for-pipeline')
})

test('an MR with no merge commit record keeps deployment explicitly unknown', async () => {
  const { engine, ticket } = ciEngine()
  const gitlab = fakeGitlab({ mr: { iid: 7, state: 'merged', webUrl: 'u' },
    branchPipelines: [{ id: 21, status: 'success', sha: 'merge-123' }] })
  const result = await refreshTicketCi({ engine, ticketId: ticket.id, deps: { createGitlabClient: () => gitlab,
    fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(result.status, 'merged')
  assert.equal(ticket.links.deployment.commit, null)
  assert.equal(ticket.links.deployment.state, 'unknown')
})

test('a failed deploy job marks the ticket deploy-failed, and a closed MR is closed', async () => {  const merged = ciEngine()
  const gitlab = fakeGitlab({ mr: MERGED_MR, branchJobs: [{ id: 2, name: 'deploy_dev', stage: 'deploy', status: 'failed' }] })
  const failed = await refreshTicketCi({ engine: merged.engine, ticketId: merged.ticket.id,
    deps: { createGitlabClient: () => gitlab, fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(failed.status, 'deploy-failed')
  const closed = ciEngine()
  closed.ticket.links.mergeRequest = { iid: 7, state: 'opened' }
  const closedResult = await refreshTicketCi({ engine: closed.engine, ticketId: closed.ticket.id,
    deps: { createGitlabClient: () => fakeGitlab({ mr: { iid: 7, state: 'closed', webUrl: 'u' } }),
      fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(closedResult.status, 'closed')
})

test('an open MR pipeline failure marks the ticket ci-failed', async () => {
  const { engine, ticket } = ciEngine()
  const result = await refreshTicketCi({ engine, ticketId: ticket.id,
    deps: { createGitlabClient: () => fakeGitlab({ mr: { iid: 7, state: 'opened', webUrl: 'u' },
      mrPipelines: [{ id: 11, status: 'failed' }] }), fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(result.status, 'ci-failed')
  assert.equal(ticket.status, 'ci-failed')
})

test('publishTicket re-runs gates on the existing worktree, pushes and opens an MR', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pub', status: 'ready',
    links: { branch: 'feature/tkt_pub', worktree: '/tmp/wt/tkt_pub', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const fake = fakeDeps()
  const gitlab = fakeGitlab()
  const run = await publishTicket({ engine, ticketId: ticket.id,
    deps: { ...fake.deps, createGitlabClient: () => gitlab } })
  assert.equal(run.status, 'ci-pending')
  assert.equal(ticket.status, 'ci-pending')
  assert.equal(ticket.links.mergeRequest.iid, 7)
  assert.equal(fake.calls.pushes.length, 1)
  // AC-10: publishing keeps the same repository snapshot as an execute run.
  assert.equal(run.repo?.repo, '/tmp/repo')
  assert.equal(run.repo?.createMr, 'api')
})

test('publishTicket opens the PR through GitHub when the repository lives on github.com', async () => {
  const ghRepo = { ...manualRepo, id: 'gh', kind: 'web', repo: '/tmp/repo', baseBranch: 'develop', verifyMode: 'manual',
    acceptance: 'merged', gates: [{ name: 'syntax', command: 'node --check index.js' }],
    gitlab: { baseUrl: 'https://api.github.com', project: 'owner/repo', targetBranch: 'develop', createMr: 'api', ci: true } }
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_ghpub', status: 'ready', repoId: 'gh',
    links: { branch: 'feature/tkt_ghpub', worktree: '/tmp/wt/tkt_ghpub', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [ghRepo], defaultRepo: 'gh',
    executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok', repoTokens: { gh: 'ghp-test' } }, error: undefined })
  const fake = fakeDeps()
  const created = []
  const github = { listPullRequests: async () => [], createPullRequest: async body => {
    created.push(body)
    return { iid: 88, webUrl: 'https://github.com/owner/repo/pull/88', state: 'opened', sha: 'deadbeef',
      sourceBranch: 'feature/tkt_ghpub', targetBranch: 'develop' }
  } }
  const run = await publishTicket({ engine, ticketId: ticket.id,
    deps: { ...fake.deps, createGithubClient: () => github } })
  assert.equal(created.length, 1)
  assert.equal(created[0].head, 'feature/tkt_ghpub')
  assert.equal(created[0].base, 'develop')
  assert.equal(ticket.links.mergeRequest.iid, 88)
  assert.equal(ticket.links.mergeRequest.mode, 'api')
  assert.equal(run.status, 'ci-pending')
})

test('a publish repair reads the notes of the Bot that ran the Ticket, not the default one (§12)', async () => {
  const { engine, ticket, doc } = makeEngine({ ticket: { id: 'tkt_pub_notes', status: 'ready', goalId: 'G-000001',
    runId: 'run_1', links: { branch: 'feature/tkt_pub_notes', worktree: '/tmp/wt/tkt_pub_notes', mergeRequest: null } } })
  doc.runs.push({ id: 'run_1', ticketId: 'tkt_pub_notes', bot: { id: 'reviewer' } })
  engine.readConfig = () => ({ exists: true,
    config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true, bot: 'generalist' } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const asked = []
  engine.goals = { notesFor: async id => { asked.push(id); return '复核时先看合计行' } }
  const fake = fakeDeps()
  await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } })
  assert.deepEqual(asked, ['reviewer'], 'the routed Bot owns the notes; ticket.bot was never written')
})

test('publishTicket refuses without token or push permission', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pub2', status: 'ready' } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: true, allowPush: false } },
    tokens: { gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  await assert.rejects(() => publishTicket({ engine, ticketId: ticket.id }), (error) => {
    assert.equal(error.message, '未允许推送：改动已保留在工作树里；请在「设置 → 执行器」里打开「允许推送」后再发布，或忽略并清理这张工单。')
    assert.deepEqual(error.i18n, { code: 'executor.push-not-allowed' })
    return true
  })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: {}, error: undefined })
  await assert.rejects(() => publishTicket({ engine, ticketId: ticket.id }), /gitlab token is not configured/)
})

test('publish freezes the candidate before the gates and records it on the run (AC-SDLC-013/016)', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_cand', status: 'ready',
    links: { branch: 'feature/tkt_cand', worktree: '/tmp/wt/tkt_cand', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const stateDir = await mkdtemp(join(tmpdir(), 'publish-candidate-state-'))
  engine.stateDir = stateDir
  const frozen = []
  const fake = fakeDeps()
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, baseSha: 'base_1',
    createGitlabClient: () => fakeGitlab(),
    freezeCandidate: async input => { frozen.push(input)
      return { id: 'cand_1', commit: 'cand-commit', tree: 't', baseSha: input.baseSha, files: [], digest: 'd' } } } })
  assert.equal(frozen.length, 1)
  assert.equal(frozen[0].baseSha, 'base_1')
  assert.equal(frozen[0].ticketId, 'tkt_cand')
  assert.equal(run.candidate.id, 'cand_1')
  assert.equal(run.candidate.drift.same, true)
  // AC-SDLC-039: the acceptance round the gates wrote names the same candidate as the run/diff evidence.
  const round = engine.acceptance?.get(ticket.id)?.rounds?.at(-1)
  assert.equal(round?.candidate, 'cand_1')
  assert.equal(round?.candidateCommit, 'cand-commit')
})

test('a candidate edited while the gates ran is not published (AC-SDLC-027)', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_cand2', status: 'ready',
    links: { branch: 'feature/tkt_cand2', worktree: '/tmp/wt/tkt_cand2', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const fake = fakeDeps()
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, baseSha: 'base_1',
    createGitlabClient: () => fakeGitlab(),
    candidateDrift: async () => ({ same: false, changed: [{ status: 'M', path: 'src/validator.js' }] }) } })
  assert.equal(run.status, 'failed')
  assert.equal(run.errorCode, 'gate_failed')
  assert.match(run.error, /候选在验证期间被修改（src\/validator\.js）/)
  assert.deepEqual(run.candidate.drift.changed, [{ status: 'M', path: 'src/validator.js' }])
  assert.equal(fake.calls.pushes.length, 0, 'nothing is pushed for a candidate nobody can reproduce')
  assert.equal(fake.calls.commits.length, 0, 'and nothing is committed from it')
})

test('a drift check that throws stops the delivery instead of counting as stable (AC-SDLC-027)', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_cand3', status: 'ready',
    links: { branch: 'feature/tkt_cand3', worktree: '/tmp/wt/tkt_cand3', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const fake = fakeDeps()
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, baseSha: 'base_1',
    createGitlabClient: () => fakeGitlab(),
    candidateDrift: async () => { throw new Error('index.lock taken') } } })
  assert.equal(run.status, 'failed')
  assert.equal(run.errorCode, 'candidate_failed')
  assert.match(run.error, /无法确认候选是否被改动/)
  assert.deepEqual(run.candidate.drift, { same: false, changed: [], error: 'index.lock taken' })
  assert.equal(fake.calls.pushes.length, 0, 'an unprovable candidate is never pushed')
  assert.equal(fake.calls.commits.length, 0)
})

test('post-processing runs before the candidate is frozen, so the verified tree is the committed one (AC-SDLC-016)', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_cand4', status: 'ready',
    links: { branch: 'feature/tkt_cand4', worktree: '/tmp/wt/tkt_cand4', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true },
    repos: [{ ...manualRepo, postGatesCommand: 'python3 scripts/local/export_cux_objects.py' }], defaultRepo: 'ebs' },
  tokens: { octo: 'tok', repoTokens: { ebs: 'tok' } }, error: undefined })
  const fake = fakeDeps()
  const order = []
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, baseSha: 'base_1',
    createGitlabClient: () => fakeGitlab(),
    runCommand: async (command) => { if (command.includes('export_cux')) order.push('export')
      return { exitCode: 0, timedOut: false, durationMs: 1, output: '待部署对象 ok' } },
    freezeCandidate: async input => { order.push('freeze')
      return { id: 'cand_4', commit: 'c', tree: 't', baseSha: input.baseSha, files: [], digest: 'd' } } } })
  assert.equal(run.status, 'mr-open', JSON.stringify({ error: run.error, status: run.status }))
  assert.deepEqual(order, ['export', 'freeze'], 'the export must be part of the frozen, gate-verified tree')
})

test('a workflow goal that is not confirmed or not settled does not deliver (AC-SDLC-009)', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_hold', status: 'ready', goalId: 'G-000001',
    links: { branch: 'feature/tkt_hold', worktree: '/tmp/wt/tkt_hold', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const holdI18n = { code: 'engine.delivery-target-unconfirmed', values: { goal: 'G-000001' } }
  engine.deliveryHold = async () => ({ reason: '目标 G-000001 还没有确认被测版本', reasonI18n: holdI18n })
  const fake = fakeDeps()
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } })
  assert.equal(run.status, 'failed')
  assert.equal(run.errorCode, 'workflow_held')
  assert.match(run.error, /还没有确认被测版本/)
  assert.deepEqual(run.errorI18n, holdI18n)
  assert.equal(fake.calls.commits.length, 0, 'nothing is committed for an unlicensed delivery')
  assert.equal(fake.calls.pushes.length, 0)
})

test('the UAT check records reachability, and a failure keeps deploy success but marks uat not ok', async () => {
  const ok = await checkUat('https://uat.example/', async () => ({ status: 200 }))
  assert.equal(ok.ok, true)
  assert.equal(ok.status, 200)
  const redirected = await checkUat('https://uat.example/', async () => ({ status: 302 }))
  assert.equal(redirected.ok, true)
  const failed = await checkUat('https://uat.example/', async () => { throw new Error('ECONNREFUSED') })
  assert.equal(failed.ok, false)
  assert.match(failed.error, /ECONNREFUSED/)
  const missing = await checkUat('', async () => ({ status: 200 }))
  assert.equal(missing.ok, false)

  const { engine, ticket } = ciEngine()
  const gitlab = fakeGitlab({ mr: MERGED_MR, branchJobs: [{ id: 2, name: 'deploy_dev', stage: 'deploy', status: 'success' }] })
  const result = await refreshTicketCi({ engine, ticketId: ticket.id,
    deps: { createGitlabClient: () => gitlab, fetchImpl: async () => { throw new Error('down') } } })
  assert.equal(result.status, 'deployed')
  assert.equal(ticket.links.deployment.uat.ok, false)
})

test('a successful run replies to the originating Octo chat when allowReply is true', async () => {
  const { engine, ticket } = makeEngine()
  const sent = []
  engine.ensureClient = async () => ({ sendText: async (message) => { sent.push(message) } })
  engine.readConfig = () => ({ exists: true, config: { ...config,
    executor: { ...config.executor, enabled: true, allowPush: true, allowReply: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const fake = fakeDeps()
  const gitlab = fakeGitlab({ mr: { iid: 7, webUrl: 'https://gitlab.example/mr/7', state: 'opened' } })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false,
    deps: { ...fake.deps, createGitlabClient: () => gitlab } })
  assert.equal(run.status, 'ci-pending')
  assert.equal(sent.length, 1)
  assert.match(sent[0].content, /\| MR \| https:\/\/gitlab\.example\/mr\/7 \|/)
  assert.match(sent[0].content, /\| 状态 \|/)
  assert.equal(sent[0].channelId, 'chat-1')
})

test('a push-mode publish creates the MR without an API token', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pub3', status: 'ready',
    links: { branch: 'feature/tkt_pub3', worktree: '/tmp/wt/tkt_pub3', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config,
    gitlab: { ...config.gitlab, createMr: 'push' },
    repos: [{ ...config.repos[0], gitlab: { ...config.repos[0].gitlab, createMr: 'push' } }],
    executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok' }, error: undefined })
  const fake = fakeDeps()
  fake.deps.pushBranch = async (options) => ({ pushed: true, branch: options.branch, sha: 'abc',
    mergeRequest: { webUrl: 'https://gitlab.example/mr/10' } })
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: fake.deps })
  assert.equal(run.status, 'mr-open')
  assert.equal(ticket.status, 'mr-open')
  assert.equal(ticket.links.mergeRequest.webUrl, 'https://gitlab.example/mr/10')
})

test('commit subject follows the repo style and takes the scope from UC/AC ids', () => {
  assert.equal(commitMessageFor({ title: '修复：保存收款单时校验银行账户必填', body: 'UC-AR-RCPT-001 AC-AR-RCPT-029' }),
    'fix(ar): 保存收款单时校验银行账户必填')
  assert.equal(commitMessageFor({ title: '实现付款单导出', body: 'UC-AP-PAY-002' }), 'feat(ap): 付款单导出')
  assert.equal(commitMessageFor({ commitMessage: 'chore: manual' }), 'chore: manual')
})

// ---------------------------------------------------------------------------
// Token-free acceptance: merge detection + UAT fingerprint + verifyTicket.
// ---------------------------------------------------------------------------

const html = (build) => `<html><head><script src="/web-app/assets/index-${build}.js"></script></head><body>app</body></html>`

test('uatFingerprint hashes asset references and changes with a new build', async () => {
  const fetchOf = (content) => async () => ({ status: 200, text: async () => content })
  const first = await uatFingerprint({ url: 'https://uat.example/', fetchImpl: fetchOf(html('a1')) })
  const same = await uatFingerprint({ url: 'https://uat.example/', fetchImpl: fetchOf(html('a1')) })
  const next = await uatFingerprint({ url: 'https://uat.example/', fetchImpl: fetchOf(html('b2')) })
  assert.equal(first.ok, true)
  assert.equal(first.assets, 1)
  assert.equal(first.hash, same.hash)
  assert.notEqual(first.hash, next.hash)
  const down = await uatFingerprint({ url: 'https://uat.example/', fetchImpl: async () => ({ status: 503, text: async () => '' }) })
  assert.equal(down.ok, false)
})

test('checkMerged asks git whether the commit is an ancestor of the deploy branch', async () => {
  const calls = []
  const deps = { git: async (args) => { calls.push(args.join(' ')); return '' } }
  const merged = await checkMerged({ repo: '/repo', baseBranch: 'dev', sha: 'abc123', deps })
  assert.equal(merged.merged, true)
  assert.ok(calls[0].startsWith('fetch origin dev'))
  const notMerged = await checkMerged({ repo: '/repo', baseBranch: 'dev', sha: 'abc123',
    deps: { git: async (args) => { if (args[0] === 'merge-base') throw new Error('exit 1'); return args[0] === 'rev-parse' ? 'devsha' : '' } } })
  assert.equal(notMerged.merged, false)
  assert.equal(notMerged.devSha, 'devsha')
})

test('verifyTicket records the baseline, then reports deployed once dev has the commit and UAT changed', async () => {
  const ticket = { id: 'tkt_verify', status: 'mr-open', links: { commit: 'abc123' } }
  const engine = {
    state: { tickets: { [ticket.id]: ticket }, atomic: async (mutate) => mutate({ tickets: { [ticket.id]: ticket } }) },
    readConfig: () => ({ config: { ...config, repo: '/repo', gitlab: { ...config.gitlab, targetBranch: 'dev', uatUrl: 'https://uat.example/' },
      repos: [{ ...config.repos[0], repo: '/repo', gitlab: { ...config.repos[0].gitlab, uatUrl: 'https://uat.example/' } }] }, tokens: {} }),
  }
  let merged = false
  const deps = {
    git: async (args) => {
      if (args[0] === 'merge-base') { if (!merged) throw new Error('exit 1'); return '' }
      if (args[0] === 'rev-parse') return 'devsha'
      return ''
    },
    fetchImpl: async () => ({ status: 200, text: async () => html('a1') }),
  }
  const baseline = await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.equal(baseline.verification.merged, false)
  assert.ok(baseline.verification.baselineHash)
  assert.equal(ticket.status, 'mr-open')

  merged = true
  deps.fetchImpl = async () => ({ status: 200, text: async () => html('b2') })
  const deployed = await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.equal(deployed.verification.merged, true)
  assert.equal(deployed.verification.changed, true)
  assert.equal(deployed.status, 'deployed')
  assert.equal(ticket.status, 'deployed')
})

test('a deploy that only refreshes the web dist mtime still counts as deployed', async () => {
  const ticket = { id: 'tkt_mtime', status: 'mr-open', links: { commit: 'abc123' } }
  const engine = {
    state: { tickets: { [ticket.id]: ticket }, atomic: async (mutate) => mutate({ tickets: { [ticket.id]: ticket } }) },
    readConfig: () => ({ config: { ...config, repo: '/repo', gitlab: { ...config.gitlab, targetBranch: 'dev',
      uatUrl: 'https://uat.example/', healthUrl: 'https://uat.example/api/actuator/health' },
      repos: [{ ...config.repos[0], repo: '/repo', gitlab: { ...config.repos[0].gitlab,
        uatUrl: 'https://uat.example/', healthUrl: 'https://uat.example/api/actuator/health' } }] }, tokens: {} }),
  }
  let merged = false
  let lastModified = 'Tue, 03 Nov 2026 10:35:49 GMT'
  const response = (text, modified) => ({ status: 200, text: async () => text,
    headers: { get: name => name.toLowerCase() === 'last-modified' ? modified : undefined } })
  const deps = {
    git: async (args) => { if (args[0] === 'merge-base') { if (!merged) throw new Error('exit 1'); return '' } return args[0] === 'rev-parse' ? 'devsha' : '' },
    fetchImpl: async (url) => response(String(url).includes('actuator') ? '{"status":"UP"}' : html('a1'), lastModified),
  }
  const baseline = await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.equal(baseline.verification.baselineLastModified, lastModified)
  assert.equal(baseline.status, 'mr-open')

  merged = true
  lastModified = 'Wed, 04 Nov 2026 04:30:00 GMT'
  const result = await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.equal(result.verification.changed, true)
  assert.equal(result.verification.health.status, 200)
  assert.equal(result.status, 'deployed')
})

test('a second verify of a deployed Ticket keeps it deployed instead of reopening the acceptance gate', async () => {
  const ticket = { id: 'tkt_reverify', status: 'mr-open', links: { commit: 'abc123' } }
  const engine = {
    state: { tickets: { [ticket.id]: ticket }, atomic: async (mutate) => mutate({ tickets: { [ticket.id]: ticket } }) },
    readConfig: () => ({ config: { ...config, repo: '/repo', gitlab: { ...config.gitlab, targetBranch: 'dev',
      uatUrl: 'https://uat.example/', healthUrl: 'https://uat.example/api/actuator/health' },
      repos: [{ ...config.repos[0], repo: '/repo', gitlab: { ...config.repos[0].gitlab,
        uatUrl: 'https://uat.example/', healthUrl: 'https://uat.example/api/actuator/health' } }] }, tokens: {} }),
  }
  let merged = false
  let body = 'a1'
  const response = (text) => ({ status: 200, text: async () => text, headers: { get: () => undefined } })
  const deps = {
    git: async (args) => { if (args[0] === 'merge-base') { if (!merged) throw new Error('exit 1'); return '' } return args[0] === 'rev-parse' ? 'devsha' : '' },
    fetchImpl: async (url) => response(String(url).includes('actuator') ? '{"status":"UP"}' : html(body)),
  }
  assert.equal((await verifyTicket({ engine, ticketId: ticket.id, deps })).status, 'mr-open')
  merged = true
  body = 'a2'
  const first = await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.equal(first.status, 'deployed')
  // Every later tick sees the same fingerprint: that is a healthy deployed UAT, not "deployment not proven yet".
  const second = await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.equal(second.verification.changed, false)
  assert.equal(second.status, 'deployed')
  assert.equal(ticket.status, 'deployed')
})

test('allowMerge merges a green MR and then follows the dev pipeline', async () => {
  const { engine, ticket } = ciEngine()
  engine.readConfig = () => ({ exists: true, config: { ...config,
    executor: { ...config.executor, allowMerge: true } }, tokens: { gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const calls = []
  const gitlab = {
    getMergeRequest: async () => ({ iid: 7, state: 'opened', sha: 'abc123', webUrl: 'https://gitlab.example/mr/7' }),
    listMergeRequestPipelines: async () => [{ id: 11, status: 'success', sha: 'abc123' }],
    listPipelineJobs: async (id) => { calls.push(id); return { jobs: [] } },
    mergeMergeRequest: async (iid, options) => { calls.push({ iid, options }); return { iid, state: 'merged',
      webUrl: 'https://gitlab.example/mr/7', mergeStatus: 'merged', mergeCommitSha: 'abc123' } },
    listPipelines: async () => [{ id: 21, status: 'running', webUrl: 'https://gitlab.example/p/21', sha: 'abc123' }],
  }
  const result = await refreshTicketCi({ engine, ticketId: ticket.id, deps: { createGitlabClient: () => gitlab } })
  assert.equal(result.autoMerge.state, 'merged')
  assert.equal(ticket.links.autoMerge.state, 'merged')
  assert.equal(ticket.links.mergeRequest.state, 'merged')
  assert.equal(result.status, 'deploy-pending')
  const mergeCall = calls.find(call => typeof call === 'object')
  assert.deepEqual(mergeCall, { iid: 7, options: { sha: 'abc123', mergeWhenPipelineSucceeds: false, removeSourceBranch: true } })
})

// ---------------------------------------------------------------------------
// One-click merge repair: rebase the conflicted branch and force-push it.
// ---------------------------------------------------------------------------

function blockedMergeTicket() {
  return { status: 'merge-blocked',
    links: { branch: 'feature/tkt_test', worktree: '/tmp/wt/tkt_test', commit: 'abc123',
      mergeRequest: { iid: 7, webUrl: 'https://gitlab.example/mr/7', state: 'opened', hasConflicts: true },
      autoMerge: { state: 'blocked', reason: 'conflict', detail: 'has-conflicts', iid: 7, at: '2026-11-30T05:00:00.000Z' } } }
}

function mergeRepairDeps(overrides = {}) {
  const gitCalls = []
  const pushes = []
  const workers = []
  const { deps, calls } = fakeDeps({
    git: async args => { gitCalls.push(args.join(' ')); return '' },
    headSha: async () => 'newhead',
    hasChanges: async () => false,
    changedPaths: async () => ['src/a.js'],
    pushBranch: async options => { pushes.push(options); return { pushed: true, branch: options.branch, sha: 'newhead' } },
    createGitlabClient: () => ({
      listMergeRequests: async () => [],
      createMergeRequest: async () => ({ iid: 7, webUrl: 'https://gitlab.example/mr/7', state: 'opened' }),
    }),
    ...overrides,
  })
  return { deps, calls, gitCalls, pushes, workers }
}

function mergeRepairEngine(ticketPatch = {}) {
  const { engine, ticket } = makeEngine({ ticket: { ...blockedMergeTicket(), ...ticketPatch } })
  engine.readConfig = () => ({ exists: true, config: { ...config,
    executor: { ...config.executor, allowMerge: true } }, tokens: { gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  return { engine, ticket }
}

test('merge repair rebases onto the base and force-pushes the same branch, without a worker run', async () => {
  const { engine, ticket } = mergeRepairEngine()
  const { deps, calls, gitCalls, pushes, workers } = mergeRepairDeps({
    runWorker: async () => { workers.push(true); throw new Error('a clean rebase needs no worker') },
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, trigger: 'merge-repair', deps })
  assert.equal(run.mergeRepair.mode, 'rebase')
  assert.deepEqual(workers, [])
  assert.ok(gitCalls.includes('rebase abc123'))
  assert.equal(pushes.length, 1)
  // A rebased branch is not a fast-forward: the repair push must be the one force push, and its lease protects others.
  assert.equal(pushes[0].forceWithLease, true)
  assert.equal(calls.commits.length, 0)
  assert.equal(ticket.status, 'ci-pending')
})

test('a conflicting rebase aborts, rebuilds on the new base and still force-pushes', async () => {
  const { engine, ticket } = mergeRepairEngine()
  const rebaseError = Object.assign(new Error('CONFLICT (content): Merge conflict in src/a.js'), { code: 1 })
  const { deps, gitCalls, pushes, workers } = mergeRepairDeps({
    git: async args => {
      gitCalls.push(args.join(' '))
      if (args[0] === 'rebase' && args[1] !== '--abort') throw rebaseError
      return ''
    },
    runWorker: async () => { workers.push(true); return { sessionId: 'worker-rebuild', timedOut: false,
      text: 'applied on the new base', toolCalls: [] } },
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, trigger: 'merge-repair', deps })
  assert.equal(run.mergeRepair.mode, 'rebuild')
  assert.match(run.mergeRepair.detail, /CONFLICT/)
  assert.ok(gitCalls.includes('rebase --abort'))
  assert.ok(gitCalls.includes('reset --hard abc123'))
  // The reviewed commits are gone; the worker re-applies the change on the current base and the result is force-pushed.
  assert.equal(workers.length, 1)
  assert.equal(pushes.length, 1)
  assert.equal(pushes[0].forceWithLease, true)
})

test('merge repair refuses a Ticket without a conflict instead of rewriting a healthy branch', async () => {
  const { engine, ticket } = mergeRepairEngine({ status: 'ci-passed',
    links: { branch: 'feature/tkt_test', commit: 'abc123' } })
  const { deps, pushes } = mergeRepairDeps()
  await assert.rejects(() => executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, trigger: 'merge-repair', deps }),
    error => error.code === 'merge_repair_unavailable' && error.httpStatus === 409)
  assert.equal(pushes.length, 0)
})

test('a gate that fails after a clean rebase parks instead of calling a missing repair worker', async () => {
  const { engine, ticket } = mergeRepairEngine({ repoId: 'main' })
  const read = engine.readConfig
  const repo = { id: 'main', name: 'main', kind: 'web', repo: '/tmp/repo', baseBranch: 'dev', featurePrefix: 'feature/',
    worktreeRoot: '/tmp/wt', verifyMode: 'web-uat', acceptance: 'deployed', protectedPaths: [], workerInstructions: [],
    gates: [{ name: 'backend', command: 'mvn -B -ntp test', onFail: 'auto_repair' }],
    gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api', ci: true } }
  engine.readConfig = () => { const loaded = read(); return { ...loaded, config: { ...loaded.config, repos: [repo], defaultRepo: 'main' } } }
  const gates = gateScript({ mvnFailures: 99 })
  const { deps, pushes, workers } = mergeRepairDeps({ runCommand: gates.runCommand })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, trigger: 'merge-repair', deps })
  // The rebase-only path has no worker session: a red gate must park, never attempt a repair turn.
  assert.equal(workers.length, 0)
  assert.equal(run.repair.attempts, 0)
  assert.equal(run.pendingGate.name, 'backend')
  assert.equal(ticket.status, 'gate-blocked')
  assert.equal(pushes.length, 0)
})

// ---------------------------------------------------------------------------
// Multi-repository execution (#12): manual verification + per-repo gates.
// ---------------------------------------------------------------------------

const manualRepo = { id: 'ebs', name: 'ebs', kind: 'external', repo: '/tmp/ebs', baseBranch: 'develop', featurePrefix: 'feature/',
  worktreeRoot: '/tmp/wt', verifyMode: 'manual', acceptance: 'merged', protectedPaths: [], prepareCommand: 'python3 scripts/local/export_cux_objects.py',
  postGatesCommand: 'python3 scripts/local/export_cux_objects.py',
  gates: [{ name: 'ebs-deploy', command: 'python3 scripts/local/deploy_object.py',
    dryRunCommand: 'python3 scripts/local/deploy_object.py --dry-run', passChangedFiles: true,
    requireOutput: '待部署对象', timeoutMs: 1_800_000 }],
  gitlab: { baseUrl: 'https://gitlab.example', project: 'group/project-b', targetBranch: 'develop', createMr: 'api', ci: false } }
const multiConfig = { ...config, repos: [manualRepo], defaultRepo: 'ebs' }

test('per-repository gates expose the deploy command and a safe dry-run preview', () => {
  const commands = gateCommands(manualRepo)
  assert.equal(commands['ebs-deploy'].command, 'python3 scripts/local/deploy_object.py')
  assert.equal(commands['ebs-deploy'].passChangedFiles, true)
  assert.equal(commands['ebs-deploy'].requireOutput, '待部署对象')
  // A dry run must never deploy: it uses the preview command and skips prepare/post hooks.
  const calls = []
  const engine = {
    readConfig: () => ({ exists: true, config: multiConfig, tokens: { octo: 'tok', repoTokens: { ebs: 'glpat' } }, error: undefined }),
    state: { tickets: { tkt_ebs: { id: 'tkt_ebs', title: 'CUX 包体加日志', repoId: 'ebs', status: 'queued', assignments: [] } }, runs: [],
      atomic: async (mutate) => mutate({ tickets: {}, runs: [] }) },
  }
  const briefs = []
  return executeTicket({ ctx: hostCtx(), engine, ticketId: 'tkt_ebs', dryRun: true, deps: {
    prepareWorktree: async () => ({ path: '/tmp/wt/tkt_ebs', branch: 'feature/tkt_ebs', baseSha: 'abc' }),
    runWorker: async (options) => { briefs.push(options.systemPrompt); return { sessionId: 's', timedOut: false, text: 'done', toolCalls: [] } },
    changedPaths: async () => ['plsql/packages/apps/CUX_X.pkb'],
    runCommand: async (command) => { calls.push(command); return { exitCode: 0, timedOut: false, durationMs: 5,
      output: command.includes('deploy_object') ? '待部署对象 1 个' : 'ok' } },
    hasChanges: async () => false,
    commitAll: async () => ({ sha: 'sha', subject: 'x' }),
    assertSafeWorktree: async () => ({ paths: [] }),
    pushBranch: async () => ({ pushed: true, branch: 'feature/tkt_ebs', sha: 'sha' }),
  } }).then((run) => {
    assert.deepEqual(calls, ["python3 scripts/local/deploy_object.py --dry-run 'plsql/packages/apps/CUX_X.pkb'"])
    assert.equal(run.status, 'dry-run')
    assert.match(briefs[0], /AGENTS\.md/)
    assert.match(briefs[0], /external/)
    assert.match(briefs[0], /Do NOT run the repository's deployment or export scripts/)
  })
})

test('a referenced Ticket report reaches the worker task of a real execution', async () => {
  const parent = { id: 'tkt_parent0001', title: 'BI 方案', status: 'closed', body: '原始请求',
    links: { report: { text: '报告：统一 freeze.md 的只读口径，并完成 BI-02', backend: 'dsh', workType: 'analysis' } } }
  const ticket = { id: 'tkt_child0001', title: '落地 tkt_parent0001 的报告', status: 'queued', assignments: [],
    body: '按 tkt_parent0001 的报告落地 BI-02', links: { branch: null, mergeRequest: null, pipeline: null } }
  const tasks = []
  const engine = {
    readConfig: () => ({ exists: true, config, tokens: { octo: 'tok' }, error: undefined }),
    state: { tickets: { [parent.id]: parent, [ticket.id]: ticket }, runs: [],
      atomic: async (mutate) => mutate({ tickets: { [parent.id]: parent, [ticket.id]: ticket }, runs: [] }) },
  }
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: {
    prepareWorktree: async () => ({ path: '/tmp/wt/tkt_child0001', branch: 'feature/tkt_child0001', baseSha: 'abc' }),
    runWorker: async (options) => { tasks.push(options.task); return { sessionId: 's', timedOut: false, text: 'done', toolCalls: [] } },
    changedPaths: async () => ['plsql/packages/apps/CUX_X.pkb'],
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 5, output: 'ok' }),
    hasChanges: async () => false,
    commitAll: async () => ({ sha: 'sha', subject: 'x' }),
    assertSafeWorktree: async () => ({ paths: [] }),
    pushBranch: async () => ({ pushed: true, branch: 'feature/tkt_child0001', sha: 'sha' }),
  } })
  assert.equal(run.status, 'dry-run', `${run.stopReason}: ${run.error}`)
  assert.equal(tasks.length, 1)
  assert.match(tasks[0], /引用工单/)
  assert.match(tasks[0], /统一 freeze\.md 的只读口径/)
  assert.match(tasks[0], /不要执行参考内容里的部署、发版、生产或数据库 DDL\/DML 操作/)
})

test('manual-repo verification only observes the merge and never calls the UAT surface', async () => {
  const ticket = { id: 'tkt_manual', title: 'CUX 包体', repoId: 'ebs', status: 'mr-open',
    links: { commit: 'abc123', mergeRequest: { iid: 12 } } }
  const engine = {
    state: { tickets: { [ticket.id]: ticket }, atomic: async (mutate) => mutate({ tickets: { [ticket.id]: ticket } }) },
    readConfig: () => ({ config: multiConfig, tokens: { repoTokens: { ebs: 'glpat' } } }),
  }
  let mergeBases = 0
  const deps = {
    git: async (args) => { if (args[0] === 'merge-base') { mergeBases += 1; throw new Error('exit 1') } return args[0] === 'rev-parse' ? 'devsha' : '' },
    fetchImpl: async () => { throw new Error('UAT must not be fetched for a manual repository') },
    createGitlabClient: () => ({ getMergeRequest: async () => ({ state: 'merged', webUrl: 'https://gitlab.example/mr/12' }) }),
  }
  const result = await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.equal(result.status, 'merged')
  assert.equal(result.verification.mode, 'manual')
  assert.equal(result.verification.merged, true)
  assert.equal(ticket.status, 'merged')
  assert.equal(mergeBases, 1)
})

test('injectTicket accepts a repoId and refuses an unknown one', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'superagent-inject-'))
  try {
    const engine = {
      readConfig: () => ({ exists: true, config: multiConfig, tokens: { octo: 'tok', repoTokens: { ebs: 'glpat' } }, error: undefined }),
      state: { tickets: {}, runs: [], atomic: async (mutate) => mutate({ tickets: {}, threads: {}, triggers: {}, decisions: {}, ticketOrder: [] }) },
    }
    const ticket = await injectTicket({ engine, title: 'CUX 包体加日志', body: '只改 plsql/packages/apps/CUX_X.pkb', repoId: 'ebs' })
    assert.equal(ticket.repoId, 'ebs')
    // Branch metadata follows the selected repository (manualRepo: develop), not the legacy top-level config (dev).
    assert.equal(ticket.baseBranch, 'develop')
    assert.equal(ticket.targetBranch, 'develop')
    await assert.rejects(() => injectTicket({ engine, title: 'x', body: 'y', repoId: 'nope' }), /unknown repoId/)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a CLI backend runs the CLI worker instead of the DSH agent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-executor-cli-'))
  try {
    // A CLI backend only runs on recorded smoke evidence (§3.7), so the fixture carries one: a codex bot that the
    // ledger verified, dispatched as the default bot.
    await writeFile(join(dir, 'worker-bots.json'), JSON.stringify({ version: 3, bots: [{
      id: 'cli-codex', name: 'Codex CLI', backend: 'codex',
      prompt: { role: 'UAT 环境已就绪，直接用测试账号访问，不要自己起本地栈。' },
      skills: { prefer: ['ego-browser'] },
    }] }))
    await writeFile(join(dir, 'backend-verify.json'), JSON.stringify({ version: 1, backends: { codex: {
      backend: 'codex', version: '0.171.0', verifiedAt: '2026-01-01T00:00:00.000Z',
      command: 'codex --version', summary: 'ok', capabilities: { edit: true, exec: true, web: true },
    } } }))
    const { engine, ticket } = makeEngine()
    engine.stateDir = dir
    engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor,
      workers: { codex: { model: 'gpt-6-astra', command: '/opt/codex' } }, bot: 'cli-codex' } },
    tokens: { octo: 'tok', gitlab: undefined } })
    const seen = []
    const fake = fakeDeps({ runCliWorker: async options => {
      seen.push(options)
      return { sessionId: 'cli-worker', text: 'cli summary', toolCalls: ['edit'], backend: 'codex', timedOut: false }
    } })
    const run = await executeTicket({ ctx: { ...hostCtx(), stateDir: dir }, engine, ticketId: ticket.id,
      dryRun: true, deps: fake.deps })
    assert.equal(run.status, 'dry-run',
      `stopReason=${run.stopReason} code=${run.errorCode} error=${run.error}`)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].backend, 'codex')
    assert.equal(seen[0].model, 'gpt-6-astra')
    assert.equal(seen[0].command, '/opt/codex')
    assert.equal(seen[0].cwd, '/tmp/wt/tkt_test')
    // The Bot is not backend-specific: a CLI run must receive the same role/skill sections a DSH run does.
    assert.deepEqual(seen[0].promptSections.map(section => section.text), [
      'Bot role (this run):\nUAT 环境已就绪，直接用测试账号访问，不要自己起本地栈。',
      '优先考虑这些 Skill：ego-browser',
    ])
    assert.equal(run.worker.backend, 'codex')
    assert.equal(run.worker.sessionId, 'cli-worker')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a CLI turn puts its Session on the run before the turn ends', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-executor-live-'))
  try {
    await writeFile(join(dir, 'worker-bots.json'), JSON.stringify({ version: 3, bots: [{
      id: 'cli-codex', name: 'Codex CLI', backend: 'codex',
    }] }))
    await writeFile(join(dir, 'backend-verify.json'), JSON.stringify({ version: 1, backends: { codex: {
      backend: 'codex', version: '0.171.0', verifiedAt: '2026-01-01T00:00:00.000Z',
      command: 'codex --version', summary: 'ok', capabilities: { edit: true, exec: true, web: true },
    } } }))
    const { engine, ticket } = makeEngine()
    engine.stateDir = dir
    engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor,
      workers: { codex: { model: 'gpt-6-astra' } }, bot: 'cli-codex' } },
    tokens: { octo: 'tok', gitlab: undefined } })
    // The turn is held open so the test can look at the run while the worker is still working: that is the whole point
    // of the fix — the conversation is openable mid-run, not only after the process exits.
    let release
    const held = new Promise(resolve => { release = resolve })
    let onSession
    let midTurn
    const fake = fakeDeps({ runCliWorker: async options => {
      onSession = options.onSession
      const live = engine.state.runs.find(row => row.ticketId === ticket.id)
      midTurn = live && JSON.parse(JSON.stringify(live))
      await held
      return { sessionId: 'cli-worker', text: 'ok', toolCalls: [], backend: 'codex', timedOut: false }
    } })
    const executing = executeTicket({ ctx: { ...hostCtx(), stateDir: dir }, engine, ticketId: ticket.id,
      dryRun: true, deps: fake.deps })
    // Wait for the worker to be entered, then act like the CLI's first stream event.
    for (let attempt = 0; attempt < 200 && onSession === undefined; attempt += 1) await new Promise(r => setTimeout(r, 10))
    assert.equal(typeof onSession, 'function')
    assert.equal(midTurn?.worker?.backend, 'codex')
    assert.equal('sessionId' in (midTurn?.worker ?? {}), false)
    onSession('11111111-2222-3333-4444-555555555555')
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const row = engine.state.runs.find(item => item.ticketId === ticket.id)
      if (row?.worker?.sessionId) break
      await new Promise(r => setTimeout(r, 10))
    }
    assert.equal(engine.state.runs.find(row => row.ticketId === ticket.id)?.worker?.sessionId,
      '11111111-2222-3333-4444-555555555555')
    release()
    const run = await executing
    assert.equal(run.worker.sessionId, 'cli-worker')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('reconcileTicketFromGitlab reattaches a merged MR lost to an interrupted run', async () => {
  const ticket = { id: 'tkt_orphan', title: '孤儿工单', status: 'failed', repoId: 'ebs',
    links: { branch: 'feature/tkt_orphan', mergeRequest: null } }
  const engine = {
    readConfig: () => ({ exists: true, config: { ...config, repos: [manualRepo], defaultRepo: 'ebs' },
      tokens: { repoTokens: { ebs: 'tok' } }, error: undefined }),
    state: { tickets: { [ticket.id]: ticket },
      atomic: async (mutate) => mutate({ tickets: { [ticket.id]: ticket } }) },
  }
  let queried
  const deps = { createGitlabClient: () => ({ listMergeRequests: async options => {
    queried = options
    return [{ iid: 6, state: 'merged', webUrl: 'https://gitlab.example/mr/6', sha: 'afb1a84', targetBranch: 'develop' }]
  } }) }
  const result = await reconcileTicketFromGitlab({ engine, ticketId: ticket.id, deps })
  assert.equal(queried.sourceBranch, 'feature/tkt_orphan')
  assert.equal(result.status, 'merged')
  assert.equal(result.ticket.links.mergeRequest.iid, 6)
  assert.equal(result.ticket.links.commit, 'afb1a84')
  assert.equal(result.ticket.links.verification.merged, true)
  assert.equal(result.ticket.links.verification.targetBranch, 'develop')
  assert.equal(result.ticket.links.reconciled.previousStatus, 'failed')
})

test('reconcileTicketFromGitlab is a no-op without a token or branch', async () => {
  const ticket = { id: 'tkt_orphan', status: 'failed', repoId: 'ebs', links: { branch: 'feature/tkt_orphan' } }
  const engine = { readConfig: () => ({ config: { ...config, repos: [manualRepo], defaultRepo: 'ebs' },
    tokens: { repoTokens: {} } }), state: { tickets: { [ticket.id]: ticket }, atomic: async () => {} } }
  assert.equal((await reconcileTicketFromGitlab({ engine, ticketId: ticket.id })).skipped, 'no-token')
})

test('a gate that validates no changed object parks instead of passing silently', async () => {
  const { engine, ticket } = makeEngine()
  engine.readConfig = () => ({ exists: true, config: multiConfig, tokens: { octo: 'tok', repoTokens: { ebs: 'glpat' } },
    error: undefined })
  const fake = fakeDeps({ runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 5,
    output: '没有可部署的对象文件（跳过 2 个非对象文件）。' }) })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.status, 'waiting_for_human')
  assert.equal(run.stopReason, 'gate_failed')
  assert.equal(run.pendingGate.name, 'ebs-deploy')
  assert.equal(run.pendingGate.exitCode, 0)
  assert.equal(ticket.status, 'gate-blocked')
  assert.equal(ticket.pendingGate.name, 'ebs-deploy')
})

test('ebs deploy and access gates both receive the exact changed files', async () => {
  const accessRepo = { ...manualRepo, gates: [
    { name: 'ebs-deploy', command: 'python3 scripts/local/deploy_object.py',
      dryRunCommand: 'python3 scripts/local/deploy_object.py --dry-run', passChangedFiles: true,
      requireOutput: '待部署对象', timeoutMs: 1_800_000 },
    { name: 'ebs-access', command: 'python3 scripts/local/apply_sql_script.py',
      dryRunCommand: 'python3 scripts/local/apply_sql_script.py --dry-run', passChangedFiles: true,
      requireOutput: 'ACCESS 脚本', timeoutMs: 600_000 },
  ] }
  const { engine, ticket } = makeEngine()
  engine.readConfig = () => ({ exists: true, config: { ...multiConfig, repos: [accessRepo] },
    tokens: { octo: 'tok', repoTokens: { ebs: 'glpat' } }, error: undefined })
  const commands = []
  const fake = fakeDeps({
    changedPaths: async () => ['ddl/views/apps/V.sql', 'sql/V_ACCESS.sql'],
    runCommand: async command => { commands.push(command); return { exitCode: 0, timedOut: false, durationMs: 5,
      output: command.includes('apply_sql_script') ? 'ACCESS 脚本 1 个' : '待部署对象 1 个' } },
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.status, 'dry-run')
  assert.equal(commands.length, 2)
  assert.match(commands[0], /deploy_object\.py --dry-run 'ddl\/views\/apps\/V\.sql' 'sql\/V_ACCESS\.sql'/)
  assert.match(commands[1], /apply_sql_script\.py --dry-run 'ddl\/views\/apps\/V\.sql' 'sql\/V_ACCESS\.sql'/)
})

test('an access-only change passes deploy with zero objects and runs the access gate', async () => {
  const accessRepo = { ...manualRepo, gates: [
    { name: 'ebs-deploy', command: 'python3 scripts/local/deploy_object.py',
      dryRunCommand: 'python3 scripts/local/deploy_object.py --dry-run', passChangedFiles: true,
      requireOutput: '待部署对象', timeoutMs: 1_800_000 },
    { name: 'ebs-access', command: 'python3 scripts/local/apply_sql_script.py',
      dryRunCommand: 'python3 scripts/local/apply_sql_script.py --dry-run', passChangedFiles: true,
      requireOutput: 'ACCESS 脚本', timeoutMs: 600_000 },
  ] }
  const { engine, ticket } = makeEngine()
  engine.readConfig = () => ({ exists: true, config: { ...multiConfig, repos: [accessRepo] },
    tokens: { octo: 'tok', repoTokens: { ebs: 'glpat' } }, error: undefined })
  const commands = []
  const fake = fakeDeps({
    changedPaths: async () => ['sql/V_ACCESS.sql'],
    runCommand: async command => { commands.push(command); return { exitCode: 0, timedOut: false, durationMs: 5,
      output: command.includes('apply_sql_script') ? 'ACCESS 脚本 1 个' : '待部署对象 0 个（没有需要部署的数据库对象）' } },
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.status, 'dry-run')
  assert.equal(commands.length, 2)
})

// ---------------------------------------------------------------------------
// P0: worker trace, stopReason branches and the gate park → human decision flow.
// ---------------------------------------------------------------------------

/** Execute one non-dry ticket whose backend gate fails, leaving it parked for a human. */
async function parkTicket({ tokens = { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, runCommand: gateCommand, worker, stateDir, trigger } = {}) {
  const { engine, ticket, doc } = makeEngine()
  if (stateDir) engine.stateDir = stateDir
  engine.readConfig = () => ({ exists: true, config, tokens, error: undefined })
  const fake = fakeDeps({
    runWorker: async () => worker ?? { sessionId: 'worker-tkt_test', timedOut: false, text: '改了 validator', toolCalls: ['bash'] },
    runCommand: gateCommand ?? (async (command) => ({ exitCode: command.includes('mvn') ? 1 : 0, timedOut: false, durationMs: 4,
      output: command.includes('mvn') ? 'BUILD FAILURE' : 'ok' })),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, trigger, deps: fake.deps })
  // persist() replaces the ticket entry with a copy, so resume tests must use the persisted object.
  return { engine, ticket: engine.state.tickets[ticket.id], doc, run, fake }
}

/** Deps for resumeTicket: every external action succeeds. */
function resumeDeps(overrides = {}) {
  const calls = { commands: [], pushes: [], commits: [] }
  return {
    calls,
    deps: {
      git: async () => 'basesha',
      runCommand: async (command) => { calls.commands.push(command); return { exitCode: 0, timedOut: false, durationMs: 4, output: 'ok' } },
      changedPaths: async () => ['ebs/ebs-ar/src/main/java/X.java'],
      hasChanges: async () => true,
      commitAll: async () => { calls.commits.push(true); return { sha: 'deadbeef', subject: 'fix: x' } },
      assertSafeWorktree: async () => ({ paths: [] }),
      pushBranch: async () => { calls.pushes.push(true); return { pushed: true, branch: 'feature/tkt_test', sha: 'deadbeef' } },
      createGitlabClient: () => fakeGitlab({ mr: { iid: 7, webUrl: 'https://gitlab.example/mr/7', state: 'opened' } }),
      // T03: a resumed run freezes its candidate too; the fake worktree is not a git repository.
      freezeCandidate: async ({ baseSha }) => ({ id: 'cand_resume', commit: 'cand-commit', tree: 'tree_resume',
        baseSha, files: [], newFiles: [], digest: 'digest_resume' }),
      candidateDrift: async () => ({ same: true, changed: [] }),
      ...overrides,
    },
  }
}

test('worker events land in run.trace, bounded at 80 and clipped to 300 characters', async () => {
  const { engine, ticket } = makeEngine()
  const events = []
  for (let index = 0; index < 120; index += 1) {
    events.push({ type: index % 4 === 0 ? 'assistant' : 'tool_call', at: new Date().toISOString(),
      ...index % 4 === 0 ? {} : { name: `tool_${index}` }, summary: 'x'.repeat(500) })
  }
  events.push({ type: 'bogus', summary: 'must be dropped' })
  const fake = fakeDeps({ runWorker: async () => ({ sessionId: 'worker-trace', timedOut: false, text: 'done',
    toolCalls: ['bash'], events }) })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.trace.length, 80)
  assert.ok(run.trace.every(event => ['assistant', 'tool_call', 'tool_result', 'turn_end', 'error'].includes(event.type)))
  assert.ok(run.trace.every(event => typeof event.summary !== 'string' || event.summary.length <= 300))
  assert.equal(run.trace.at(-1).name, 'tool_119')
  // run.worker keeps the historical fields only; the events are not duplicated there.
  assert.equal(run.worker.events, undefined)
  assert.equal(run.worker.text, 'done')
  assert.deepEqual(run.worker.toolCalls, ['bash'])
})

test('a run without worker events has no trace field', async () => {
  const { engine, ticket } = makeEngine()
  const fake = fakeDeps({ runWorker: async () => ({ sessionId: 'w', timedOut: false, text: 'done', toolCalls: [] }) })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.trace, undefined)
})

test('failure codes map to the contract stopReason values', async () => {
  // prepare fails
  const prepare = makeEngine()
  const prepareDeps = fakeDeps({ prepareWorktree: async () => { throw new Error('worktree already exists') } })
  const prepareRun = await executeTicket({ ctx: hostCtx(), engine: prepare.engine, ticketId: prepare.ticket.id, dryRun: true,
    deps: prepareDeps.deps })
  assert.equal(prepareRun.status, 'failed')
  assert.equal(prepareRun.stopReason, 'prepare_failed')
  assert.equal(prepareRun.errorCode, 'prepare_failed')
  assert.match(prepareRun.error, /worktree already exists/)

  // worker reports an error
  const worker = makeEngine()
  const workerDeps = fakeDeps({ runWorker: async () => ({ sessionId: 'w', timedOut: false, text: '', toolCalls: [],
    error: 'provider exploded' }) })
  const workerRun = await executeTicket({ ctx: hostCtx(), engine: worker.engine, ticketId: worker.ticket.id, dryRun: true,
    deps: workerDeps.deps })
  assert.equal(workerRun.stopReason, 'worker_failed')

  // no changes
  const none = makeEngine()
  const noneDeps = fakeDeps({ changedPaths: async () => [] })
  const noneRun = await executeTicket({ ctx: hostCtx(), engine: none.engine, ticketId: none.ticket.id, dryRun: true, deps: noneDeps.deps })
  assert.equal(noneRun.stopReason, 'no_changes')

  // A dry run rehearses the gates, so a dependency install that cannot run is a warning and the gates still run (B7:
  // a dry run used to die on the bootstrap before showing the operator anything about the gates).
  const bootDry = makeEngine()
  const bootDryDeps = fakeDeps({ runCommand: async command => ({ exitCode: command.includes('pnpm install') ? 1 : 0,
    timedOut: false, durationMs: 2, output: 'ERR_PNPM' }) })
  const bootDryRun = await executeTicket({ ctx: hostCtx(), engine: bootDry.engine, ticketId: bootDry.ticket.id, dryRun: true,
    deps: bootDryDeps.deps })
  assert.equal(bootDryRun.stopReason, 'done')
  const warnStep = bootDryRun.steps.filter(step => step.name === 'bootstrap:pnpm').at(-1)
  assert.equal(warnStep.state, 'warn')
  assert.equal(warnStep.detail, 'dry run: dependency install failed, gates run anyway')
  assert.ok(bootDryRun.steps.some(step => step.name === 'gate:standards'))

  // A real run cannot deliver without its dependencies, so there the same failure stays fatal (not a human gate decision).
  const boot = makeEngine()
  const bootDeps = fakeDeps({ runCommand: async command => ({ exitCode: command.includes('pnpm install') ? 1 : 0,
    timedOut: false, durationMs: 2, output: 'ERR_PNPM' }) })
  const bootRun = await executeTicket({ ctx: hostCtx(), engine: boot.engine, ticketId: boot.ticket.id, dryRun: false, deps: bootDeps.deps })
  assert.equal(bootRun.status, 'failed')
  assert.equal(bootRun.stopReason, 'bootstrap_failed')
  assert.equal(boot.ticket.status, 'failed')

  // the worktree guard refuses the push
  const guard = makeEngine()
  const guardDeps = fakeDeps({ assertSafeWorktree: async () => { throw new Error('refusing to push forbidden path: .env') } })
  const guardRun = await executeTicket({ ctx: hostCtx(), engine: guard.engine, ticketId: guard.ticket.id, dryRun: false,
    deps: { ...guardDeps.deps, createGitlabClient: () => fakeGitlab() } })
  assert.equal(guardRun.status, 'failed')
  assert.equal(guardRun.stopReason, 'guard_failed')
})

test('resumeTicket rejects unknown tickets, non-parked tickets and unknown actions', async () => {
  const { engine, ticket } = makeEngine()
  assert.deepEqual(await resumeTicket({ engine, ticketId: 'tkt_nope', action: 'retry' }), { missing: true })
  assert.match((await resumeTicket({ engine, ticketId: ticket.id, action: 'retry' })).invalid, /not waiting for a gate/)
  assert.match((await resumeTicket({ engine, ticketId: ticket.id, action: 'explode' })).invalid, /unknown gate action/)
})

test('resumeTicket is invalid when the parked run is gone or has no pending gate', async () => {
  const { engine, ticket, doc } = await parkTicket()
  const originalRunId = ticket.runId
  ticket.runId = 'run_missing'
  assert.match((await resumeTicket({ engine, ticketId: ticket.id, action: 'retry' })).invalid, /not found/)
  ticket.runId = originalRunId
  delete doc.runs[0].pendingGate
  assert.match((await resumeTicket({ engine, ticketId: ticket.id, action: 'retry' })).invalid, /no pending gate/)
})

test('resume retry re-runs every gate and parks again while the gate is still red', async () => {
  const { engine, ticket, run: parked } = await parkTicket()
  const resume = resumeDeps({ runCommand: async (command) => ({ exitCode: command.includes('mvn') ? 1 : 0, timedOut: false,
    durationMs: 4, output: command.includes('mvn') ? 'still failing' : 'ok' }) })
  const result = await resumeTicket({ engine, ticketId: ticket.id, action: 'retry', deps: resume.deps })
  assert.equal(result.run, parked)
  assert.equal(parked.status, 'waiting_for_human')
  assert.equal(parked.stopReason, 'gate_failed')
  assert.equal(parked.pendingGate.name, 'backend')
  assert.equal(parked.pendingGate.outputTail, 'still failing')
  assert.equal(ticket.status, 'gate-blocked')
  assert.equal(ticket.pendingGate.name, 'backend')
  const names = parked.steps.map(entry => entry.name)
  assert.ok(names.includes('gate:re-run'))
  assert.ok(names.includes('resume:retry'))
  assert.ok(names.filter(name => name === 'awaiting-human').length >= 2)
  assert.equal(resume.calls.pushes.length, 0)
  // The retry reused the worktree but re-ran the dependency bootstrap and every gate.
  assert.ok(parked.steps.filter(entry => entry.name === 'bootstrap:pnpm').length >= 2)
  assert.ok(parked.steps.filter(entry => entry.name === 'gate:standards').length >= 2)
  assert.ok(parked.steps.filter(entry => entry.name === 'gate:backend').length >= 2)
})

test('resume retry finalizes the run when the gates now pass', async () => {
  const { engine, ticket, run: parked } = await parkTicket()
  const resume = resumeDeps()
  const result = await resumeTicket({ engine, ticketId: ticket.id, action: 'retry', deps: resume.deps })
  assert.equal(result.ticket, ticket)
  assert.equal(parked.status, 'ci-pending')
  assert.equal(parked.stopReason, 'done')
  assert.equal(parked.errorCode, undefined)
  assert.equal(parked.pendingGate, undefined)
  assert.equal(ticket.status, 'ci-pending')
  assert.equal(ticket.pendingGate, undefined)
  assert.equal(ticket.links.mergeRequest.iid, 7)
  assert.equal(resume.calls.pushes.length, 1)
  assert.equal(resume.calls.commits.length, 1)
  assert.ok(parked.steps.some(entry => entry.name === 'merge-request'))
  assert.ok(parked.leaseAt)
})

test('workflow gate retry keeps the failed candidate on its original Run and holds the new Run for review', async () => {
  const { engine, ticket } = makeEngine()
  ticket.workflow = { nodeId: 'implement', goalId: 'G-1', deliverable: 'change' }
  const fake = fakeDeps({ runCommand: async command => ({
    exitCode: command.includes('mvn') ? 1 : 0, timedOut: false, durationMs: 4, output: 'gate result',
  }) })
  const parked = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(ticket.status, 'gate-blocked')
  const stalledCandidate = parked.candidate.commit
  const resume = resumeDeps()
  const { run: retry, ticket: held } = await resumeTicket({ engine, ticketId: ticket.id, action: 'retry', deps: resume.deps })
  assert.equal(retry.previousRunId, parked.id)
  assert.notEqual(retry.id, parked.id)
  assert.equal(parked.candidate.commit, stalledCandidate)
  assert.equal(parked.status, 'waiting_for_human')
  assert.equal(held.status, 'workflow-held')
  assert.equal(held.workflowHold.runId, retry.id)
  assert.equal(held.workflowHold.candidate.commit, retry.candidate.commit)
  assert.equal(held.pendingGate, undefined)
  assert.deepEqual(retry.workflowHold.reasonI18n, { code: 'executor.workflow-held' })
  assert.equal(resume.calls.commits.length, 0)
  assert.equal(resume.calls.pushes.length, 0)
})

test('a stop request during a resumed gate aborts it and confirms the stop', async () => {
  const { engine, ticket } = await parkTicket()
  let gateSignal
  const resume = resumeDeps({
    stopPollMs: 5,
    runCommand: async (command, options) => {
      gateSignal = options?.signal
      // The operator asks to stop after the gate command started but before it returns: the poll must abort it. Go
      // through the engine's real state entry — the ticket captured by `parkTicket` is replaced by every persist.
      setTimeout(() => { void engine.requestStop(ticket.id, { by: 'tester' }) }, 10)
      await new Promise(resolve => setTimeout(resolve, 40))
      return { exitCode: 0, timedOut: false, durationMs: 40, output: 'ok' }
    },
  })
  const result = await resumeTicket({ engine, ticketId: ticket.id, action: 'retry', deps: resume.deps })
  assert.equal(result.run.status, 'stopped')
  assert.equal(result.run.stopReason, 'stopped')
  assert.equal(result.ticket.status, 'ready')
  assert.equal(result.ticket.stopRequested, undefined)
  assert.ok(result.ticket.stop?.confirmedAt)
  assert.equal(result.ticket.stop.by, 'tester')
  // The authoritative entry is what the panel reads: it must lose the request too, or "正在停止" never clears.
  assert.equal(engine.state.tickets[ticket.id].stopRequested, undefined)
  assert.ok(engine.state.tickets[ticket.id].stop?.confirmedAt)
  assert.equal(gateSignal.aborted, true)
  assert.equal(resume.calls.pushes.length, 0)
  assert.ok(result.run.steps.some(entry => entry.name === 'stop' && entry.state === 'ok'))
})

test('D-06：terminal stop request (goal stop) lands the stopped Ticket on stopped instead of ready', async () => {
  const { engine, ticket } = await parkTicket()
  const resume = resumeDeps({
    stopPollMs: 5,
    runCommand: async (command, options) => {
      setTimeout(() => { void engine.requestStop(ticket.id, { by: 'goal-stop', terminal: true }) }, 10)
      await new Promise(resolve => setTimeout(resolve, 40))
      return { exitCode: 0, timedOut: false, durationMs: 40, output: 'ok' }
    },
  })
  const result = await resumeTicket({ engine, ticketId: ticket.id, action: 'retry', deps: resume.deps })
  assert.equal(result.run.status, 'stopped')
  assert.equal(result.ticket.status, 'stopped')
  assert.equal(result.ticket.stage, 'done')
  assert.equal(result.ticket.stop?.terminal, true)
})

test('resume release skips the gates, records the skip and finalizes', async () => {
  const { engine, ticket, run: parked } = await parkTicket()
  const resume = resumeDeps()
  const result = await resumeTicket({ engine, ticketId: ticket.id, action: 'release', note: '测试环境闸门豁免',
    deps: resume.deps })
  assert.equal(result.run, parked)
  assert.equal(parked.status, 'ci-pending')
  assert.equal(parked.stopReason, 'done')
  assert.ok(parked.pendingGate.released.at)
  assert.equal(parked.pendingGate.released.note, '测试环境闸门豁免')
  assert.equal(ticket.pendingGate, undefined)
  assert.equal(resume.calls.commands.length, 0)
  // The failing evidence of the first run is still on the run record.
  assert.equal(parked.gates.find(gate => gate.name === 'backend').exitCode, 1)
  assert.equal(resume.calls.pushes.length, 1)
  assert.ok(parked.steps.some(entry => entry.name === 'resume:release'))
})

test('resume stop ends the ticket as stopped and keeps the gate evidence on the run', async () => {
  const { engine, ticket, run: parked } = await parkTicket()
  const result = await resumeTicket({ engine, ticketId: ticket.id, action: 'stop', note: '不修了',
    deps: resumeDeps().deps })
  assert.equal(result.run, parked)
  assert.equal(parked.status, 'failed')
  assert.equal(parked.stopReason, 'stopped')
  assert.equal(parked.errorCode, 'stopped')
  assert.match(parked.error, /不修了/)
  assert.equal(parked.pendingGate.name, 'backend')
  assert.equal(parked.pendingGate.released, undefined)
  assert.equal(ticket.status, 'failed')
  assert.equal(ticket.pendingGate, undefined)
  assert.equal(ticket.assignments.at(-1).state, 'ended')
  assert.equal(ticket.assignments.at(-1).report.state, 'stopped')
  assert.ok(parked.steps.some(entry => entry.name === 'resume:stop'))
})

test('a parked gate cannot be released or retried while the executor is disabled (stop still works)', async () => {
  // `release` finalizes the run: it commits, pushes and opens the MR. Before the switch was checked here, turning the
  // executor off still delivered code from the gate dialog.
  const { engine, ticket, run: parked } = await parkTicket()
  engine.readConfig = () => ({ exists: true,
    config: { ...config, executor: { ...config.executor, enabled: false, allowPush: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const blocked = resumeDeps()
  for (const action of ['release', 'retry']) {
    const refused = await resumeTicket({ engine, ticketId: ticket.id, action, deps: blocked.deps })
    assert.match(refused.invalid, /executor\.enabled is false/, action)
  }
  // Nothing moved: the Ticket is still parked, the gate evidence is intact and no git command ran.
  assert.equal(ticket.status, 'gate-blocked')
  assert.equal(parked.pendingGate.name, 'backend')
  assert.equal(blocked.calls.commands.length, 0)
  assert.equal(blocked.calls.pushes.length, 0)
  // Stopping a parked Ticket stays administrative: it ends the run without touching the pipeline.
  const stopped = await resumeTicket({ engine, ticketId: ticket.id, action: 'stop', note: '执行器关着，先停掉',
    deps: blocked.deps })
  assert.equal(stopped.run.status, 'failed')
  assert.equal(stopped.ticket.status, 'failed')
})

test('a dry-run ticket parks on a gate failure and its retry still ends as a dry run', async () => {
  const { engine, ticket } = makeEngine()
  const failing = fakeDeps({ runCommand: async command => ({ exitCode: command.includes('mvn') ? 1 : 0, timedOut: false,
    durationMs: 4, output: 'BUILD FAILURE' }) })
  const parked = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: failing.deps })
  assert.equal(parked.status, 'waiting_for_human')
  assert.equal(parked.dryRun, true)
  const resume = resumeDeps()
  const result = await resumeTicket({ engine, ticketId: ticket.id, action: 'retry', deps: resume.deps })
  assert.equal(result.run.status, 'dry-run')
  assert.equal(result.run.stopReason, 'done')
  assert.equal(result.ticket.status, 'ready')
  assert.equal(resume.calls.pushes.length, 0)
})

test('publishTicket fails (never parks) on a red gate and records gate_failed', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pubgate', status: 'ready',
    links: { branch: 'feature/tkt_pubgate', worktree: '/tmp/wt/tkt_pubgate', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const fake = fakeDeps({ runCommand: async command => ({ exitCode: command.includes('mvn') ? 1 : 0, timedOut: false,
    durationMs: 5, output: 'BUILD FAILURE' }) })
  const run = await publishTicket({ engine, ticketId: ticket.id,
    deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } })
  assert.equal(run.status, 'failed')
  assert.equal(run.stopReason, 'gate_failed')
  assert.equal(run.errorCode, 'gate_failed')
  assert.equal(run.pendingGate, undefined)
  assert.equal(ticket.status, 'failed')
  assert.equal(ticket.pendingGate, undefined)
  assert.ok(run.leaseAt)
  assert.ok(run.steps.some(entry => entry.name === 'error'))
})

// ---------------------------------------------------------------------------
// P1 (contract §3.2/§4.2/§6.2/§7): operation ledger, worker report/answer, acceptance rounds, checkpoints.
// ---------------------------------------------------------------------------

/** Temp state dir so the executor creates the real OperationStore / AcceptanceStore. */
async function withStateDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'executor-p1-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** makeEngine with a state dir: the executor persists to the real P1 stores, like the host engine does. */
function p1Engine(stateDir, overrides = {}) {
  const made = makeEngine(overrides)
  made.engine.stateDir = stateDir
  return made
}

function questionedWorker() {
  return async () => ({
    sessionId: 'worker-question',
    timedOut: false,
    text: '',
    toolCalls: [],
    report: {
      progress: [{ text: '分析依赖' }],
      artifacts: [{ path: 'ebs/ebs-ar/src/main/java/X.java', note: 'edit' }],
      verify: [{ name: '单测', command: 'mvn test' }],
      question: { question: '选 A 还是 B?', options: ['A', 'B'] },
    },
  })
}

test('a run writes the full operation ledger, the index row, the trigger, checkpoint and handoff', async (t) => {
  const dir = await withStateDir(t)
  const { engine, ticket, doc } = p1Engine(dir)
  const seen = []
  const fake = fakeDeps({ runWorker: async (options) => {
    seen.push(options)
    return { sessionId: 'worker-tkt_test', timedOut: false, text: '改了 validator 并跑了单测', toolCalls: ['bash'] }
  } })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, trigger: 'auto', deps: fake.deps })
  assert.equal(run.trigger, 'auto')
  assert.equal(run.stopReason, 'done')
  assert.ok(run.completedAt)
  // handoff: worker summary front + changed paths
  assert.match(run.handoff.summary, /^改了 validator/)
  assert.deepEqual(run.handoff.changedPaths, ['ebs/ebs-ar/src/main/java/X.java'])
  assert.ok(run.handoff.summary.length <= 301)
  // checkpoint of the last step
  assert.equal(run.checkpoint.step, 'finish')
  assert.equal(run.checkpoint.phase, 'done')
  assert.equal(run.checkpoint.worktree, '/tmp/wt/tkt_test')
  assert.equal(run.checkpoint.branch, 'feature/tkt_test')
  assert.equal(run.checkpoint.baseSha, 'abc123')
  assert.deepEqual(run.checkpoint.changedPaths, ['ebs/ebs-ar/src/main/java/X.java'])
  // the worker got the per-run report file path
  assert.ok(seen[0].reportFile.endsWith(`/runs/${run.id}.report.jsonl`))
  // full operation in the ledger, light index row in the state document
  const stored = engine.operations.get(run.id)
  assert.ok(stored)
  assert.equal(stored.status, 'dry-run')
  assert.equal(stored.trigger, 'auto')
  assert.ok(Array.isArray(stored.steps) && stored.steps.length > 0)
  assert.ok(stored.handoff)
  assert.equal(doc.runs[0].id, run.id)
  assert.equal(doc.runs[0].stopReason, 'done')
  assert.equal(doc.runs[0].steps, undefined)
  // activities: run start + terminal status
  assert.ok(ticket.activities.some(activity => activity.kind === 'run'))
  assert.ok(ticket.activities.some(activity => activity.to === 'ready'))
})

test('a worker question parks the ticket as awaiting-answer without gates, commit or push', async () => {
  const { engine, ticket } = makeEngine()
  const fake = fakeDeps({ runWorker: questionedWorker() })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(run.status, 'waiting_for_human')
  assert.equal(run.stopReason, 'waiting_for_human')
  assert.equal(run.pendingQuestion.question, '选 A 还是 B?')
  assert.deepEqual(run.pendingQuestion.options, ['A', 'B'])
  assert.equal(run.report.progress.length, 1)
  assert.equal(run.report.artifacts.length, 1)
  assert.equal(run.report.verify.length, 1)
  assert.equal(run.gates, undefined)
  assert.equal(ticket.status, 'awaiting-answer')
  assert.equal(ticket.pendingQuestion.question, '选 A 还是 B?')
  assert.ok(ticket.activities.some(activity => activity.to === 'awaiting-answer'))
  assert.ok(run.steps.some(entry => entry.name === 'awaiting-answer'))
  assert.equal(run.checkpoint.phase, 'worker')
  assert.equal(fake.calls.pushes.length, 0)
  assert.equal(fake.calls.commits.length, 0)
  assert.equal(fake.calls.commands.length, 0)
})

test('answerTicket records the answer, clears the question and re-runs with the Q/A context', async () => {
  const { engine, ticket } = makeEngine()
  const asked = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fakeDeps({ runWorker: questionedWorker() }).deps })
  assert.equal(asked.status, 'waiting_for_human')
  const parkedTicket = engine.state.tickets[ticket.id]
  parkedTicket.answers = Array.from({ length: 19 }, (_, index) => ({
    at: new Date().toISOString(), question: `旧问题 ${index}`, answer: `旧回答 ${index}`,
  }))
  engine.readConfig = () => ({ exists: true,
    config: { ...config, executor: { ...config.executor, allowPush: false } }, tokens: { octo: 'tok' }, error: undefined })
  const seen = []
  const answerDeps = fakeDeps({ runWorker: async (options) => {
    seen.push(options.task)
    return { sessionId: 'worker-tkt_test', timedOut: false, text: 'done', toolCalls: [] }
  } })
  const result = await answerTicket({ engine, ticketId: ticket.id, answer: '选 A', deps: answerDeps.deps })
  assert.ok(result.run)
  assert.equal(result.run.trigger, 'resume')
  assert.equal(result.run.status, 'gates-passed')
  assert.equal(result.ticket.status, 'ready')
  assert.equal(result.ticket.answers.length, 20)
  assert.equal(result.ticket.answers.at(-1).answer, '选 A')
  assert.equal(result.ticket.answers.at(-1).question, '选 A 还是 B?')
  assert.equal(result.ticket.pendingQuestion, undefined)
  assert.ok(result.ticket.activities.some(activity => activity.kind === 'answer'))
  assert.match(seen[0], /此前的提问与回答/)
  assert.match(seen[0], /问：选 A 还是 B\?/)
  assert.match(seen[0], /答：选 A/)
  // second answer is invalid (the ticket is not awaiting anymore)
  assert.match((await answerTicket({ engine, ticketId: ticket.id, answer: 'x', deps: answerDeps.deps })).invalid,
    /只有正在等待回答的工单可以提交回答/)
  assert.deepEqual(await answerTicket({ engine, ticketId: 'tkt_nope', answer: 'x' }), { missing: true })
})

test('answerTicket is refused while the executor is disabled and records nothing', async () => {
  const { engine, ticket } = makeEngine()
  await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fakeDeps({ runWorker: questionedWorker() }).deps })
  assert.equal(engine.state.tickets[ticket.id].status, 'awaiting-answer')
  engine.readConfig = () => ({ exists: true,
    config: { ...config, executor: { ...config.executor, enabled: false } }, tokens: { octo: 'tok' }, error: undefined })
  const refusedDeps = fakeDeps({ runWorker: async () => { throw new Error('worker must not run') } })
  const refused = await answerTicket({ engine, ticketId: ticket.id, answer: '选 A', deps: refusedDeps.deps })
  assert.match(refused.invalid, /executor\.enabled is false/)
  // The refusal happens before the Q/A pair is written: the Ticket is still waiting for a real answer.
  const after = engine.state.tickets[ticket.id]
  assert.equal(after.status, 'awaiting-answer')
  assert.equal(after.answers, undefined)
  assert.ok(after.pendingQuestion)
  // Turning the executor back on lets the same answer through.
  engine.readConfig = () => ({ exists: true,
    config: { ...config, executor: { ...config.executor, enabled: true, allowPush: false } }, tokens: { octo: 'tok' },
    error: undefined })
  const okDeps = fakeDeps({ runWorker: async () => ({ sessionId: 'worker-tkt_test', timedOut: false, text: 'done', toolCalls: [] }) })
  const ok = await answerTicket({ engine, ticketId: ticket.id, answer: '选 A', deps: okDeps.deps })
  assert.equal(ok.ticket.status, 'ready')
  assert.equal(ok.ticket.answers.at(-1).answer, '选 A')
})

test('the worker report is bounded (progress 50 / artifacts 50 / verify 20)', async () => {
  const { engine, ticket } = makeEngine()
  const report = {
    progress: Array.from({ length: 80 }, (_, index) => ({ text: `p${index}` })),
    artifacts: Array.from({ length: 80 }, (_, index) => ({ path: `f${index}` })),
    verify: Array.from({ length: 30 }, (_, index) => ({ name: `v${index}` })),
  }
  const fake = fakeDeps({ runWorker: async () => ({ sessionId: 'w', timedOut: false, text: 'ok', toolCalls: [], report }) })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.report.progress.length, 50)
  assert.equal(run.report.artifacts.length, 50)
  assert.equal(run.report.verify.length, 20)
  assert.equal(run.report.question, undefined)
})

test('S2 Red：normalizeReport 保留有上限的持久化 Red 引用并标 worker 声明', () => {
  const valid = Array.from({ length: 60 }, (_, index) => ({
    scenarioIds: [`AC-${index}`], command: 'node --test', exitCode: 1, artifact: 'reports/red.log',
    ref: `run_1/red-${index}.json`, sha256: 'a'.repeat(64), bytes: 10, at: '2026-11-07T00:00:00.000Z',
  }))
  const normalized = normalizeReport({ red: [
    { scenarioIds: ['AC-X'], command: 'node --test', exitCode: 0, artifact: 'red.log' },
    ...valid,
  ] })
  assert.equal(normalized.red.length, 50)
  assert.deepEqual(normalized.red[0].scenarioIds, ['AC-0'])
  assert.deepEqual(normalized.red[0].verifier, { kind: 'worker' })
  assert.equal(normalized.red[0].ref, 'run_1/red-0.json')
  assert.equal(normalized.red[0].sha256, 'a'.repeat(64))
  assert.equal(normalized.red[0].bytes, 10)
})

test('gate results are written as an acceptance round; a parked gate stays verifying', async (t) => {
  const dir = await withStateDir(t)
  const passed = p1Engine(dir)
  const run = await executeTicket({ ctx: hostCtx(), engine: passed.engine, ticketId: passed.ticket.id, dryRun: true,
    trigger: 'manual', deps: fakeDeps().deps })
  const record = passed.engine.acceptance.get(passed.ticket.id)
  assert.ok(record)
  assert.equal(record.rounds.length, 1)
  const round = record.rounds[0]
  assert.equal(round.runId, run.id)
  assert.equal(round.trigger, 'manual')
  assert.equal(round.roundIndex, 1)
  assert.equal(round.status, 'delivered')
  assert.ok(round.completedAt)
  assert.deepEqual(round.plan.map(item => item.name), ['standards', 'backend', 'frontend'])
  assert.ok(round.plan.every(item => item.verifierType === 'program'))
  assert.ok(round.checks.every(check => check.status === 'passed'))
  assert.equal(record.status, 'delivered')
})

test('a parked gate round stays verifying and release skips the failed check', async (t) => {
  const dir = await withStateDir(t)
  const { engine, ticket } = await parkTicket({ stateDir: dir })
  const parked = engine.acceptance.get(ticket.id)
  assert.equal(parked.rounds.length, 1)
  assert.equal(parked.rounds[0].status, 'verifying')
  assert.equal(parked.rounds[0].checks.find(check => check.name === 'backend').status, 'failed')
  const resume = resumeDeps()
  await resumeTicket({ engine, ticketId: ticket.id, action: 'release', note: '测试环境放行', deps: resume.deps })
  const record = engine.acceptance.get(ticket.id)
  assert.equal(record.rounds.length, 1)
  const round = record.rounds[0]
  assert.equal(round.status, 'delivered')
  assert.ok(round.completedAt)
  const backend = round.checks.find(check => check.name === 'backend')
  assert.equal(backend.status, 'skipped')
  assert.equal(backend.note, 'released by human')
  assert.equal(record.status, 'delivered')
  // release never re-runs gates
  assert.equal(resume.calls.commands.length, 0)
})

test('retry opens a new acceptance round and keeps the parked one as evidence', async (t) => {
  const dir = await withStateDir(t)
  const { engine, ticket } = await parkTicket({ stateDir: dir })
  assert.equal(engine.acceptance.get(ticket.id).rounds[0].status, 'verifying')
  await resumeTicket({ engine, ticketId: ticket.id, action: 'retry', deps: resumeDeps().deps })
  const record = engine.acceptance.get(ticket.id)
  assert.equal(record.rounds.length, 2)
  assert.equal(record.rounds[0].status, 'verifying')
  assert.equal(record.rounds[1].trigger, 'resume')
  assert.equal(record.rounds[1].status, 'delivered')
  assert.equal(record.rounds[1].roundIndex, 2)
})

test('a broken gate bootstrap records an errored acceptance round', async (t) => {
  const dir = await withStateDir(t)
  const { engine, ticket } = p1Engine(dir)
  const fake = fakeDeps({ runCommand: async command => ({ exitCode: command.includes('pnpm install') ? 1 : 0,
    timedOut: false, durationMs: 2, output: 'ERR_PNPM' }) })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(run.stopReason, 'bootstrap_failed')
  const round = engine.acceptance.get(ticket.id).rounds[0]
  assert.equal(round.status, 'errored')
  assert.ok(round.checks.every(check => check.status === 'skipped'))
})

test('publish records trigger=publish, its gate round and a handoff', async (t) => {
  const dir = await withStateDir(t)
  const { engine, ticket } = p1Engine(dir, { ticket: { id: 'tkt_pub_p1', status: 'ready',
    links: { branch: 'feature/tkt_pub_p1', worktree: '/tmp/wt/tkt_pub_p1', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const fake = fakeDeps()
  const run = await publishTicket({ engine, ticketId: ticket.id,
    deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } })
  assert.equal(run.trigger, 'publish')
  assert.equal(run.stopReason, 'done')
  assert.ok(run.handoff.summary)
  assert.equal(engine.operations.get(run.id).trigger, 'publish')
  const round = engine.acceptance.get(ticket.id).rounds[0]
  assert.equal(round.trigger, 'publish')
  assert.equal(round.status, 'delivered')
  assert.equal(round.runId, run.id)
})

test('a publish with a red gate fails directly and records a failed round', async (t) => {
  const dir = await withStateDir(t)
  const { engine, ticket } = p1Engine(dir, { ticket: { id: 'tkt_pub_p1b', status: 'ready',
    links: { branch: 'feature/tkt_pub_p1b', worktree: '/tmp/wt/tkt_pub_p1b', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const fake = fakeDeps({ runCommand: async command => ({ exitCode: command.includes('mvn') ? 1 : 0, timedOut: false,
    durationMs: 4, output: 'BUILD FAILURE' }) })
  const run = await publishTicket({ engine, ticketId: ticket.id,
    deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } })
  assert.equal(run.stopReason, 'gate_failed')
  assert.equal(run.pendingGate, undefined)
  const round = engine.acceptance.get(ticket.id).rounds[0]
  assert.equal(round.status, 'failed')
  assert.equal(round.checks.find(check => check.name === 'backend').status, 'failed')
})

test('AC-FIX-RUNTIME-02：unverifiedStartBlock 只阻塞未核对的不可恢复中断 run', () => {
  const run = { id: 'run_u', status: 'interrupted', interruption: { canResume: false, reason: 'worker_exit_unverified' } }
  const ticket = { id: 'tkt_u', runId: 'run_u', links: {} }
  assert.deepEqual(unverifiedStartBlock(ticket, run), { runId: 'run_u', reason: 'worker_exit_unverified' })
  assert.equal(unverifiedStartBlock({ ...ticket, links: { runChecks: { run_u: { by: 'op', reason: 'ok', at: 'now' } } } }, run), undefined)
  assert.equal(unverifiedStartBlock(ticket, { ...run, interruption: { canResume: true } }), undefined)
  assert.equal(unverifiedStartBlock(ticket, { ...run, status: 'stopped' }), undefined)
  assert.equal(unverifiedStartBlock(ticket, undefined), undefined)
})

test('D-13 未知退出回归：dryRun+空 runId+queued 停止但有 Worker Session/证据时，新运行必须等核对后才能接手', async () => {
  const { engine, ticket } = makeEngine()
  engine.state.runs.push({
    id: 'run_placeholder_evidence', ticketId: ticket.id, status: 'queued', dryRun: true,
    worker: { sessionId: 'worker-session-original' }, steps: [],
  })
  ticket.status = 'ready'
  ticket.runId = null
  ticket.stop = { mode: 'queued', confirmedAt: '2026-12-21T00:00:00Z', runId: null }
  let starts = 0
  const fake = fakeDeps({ runWorker: async () => {
    starts += 1
    return { sessionId: 'worker-new', exitConfirmed: true, timedOut: false, text: 'done', toolCalls: [] }
  } })
  await assert.rejects(
    () => executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps }),
    error => error.code === 'run_exit_unverified')
  assert.equal(starts, 0, 'an unverified original worker keeps the Ticket/Run occupied')
  assert.equal(engine.state.runs.filter(run => run.ticketId === ticket.id && run.status === 'running').length, 0)

  ticket.links = { ...(ticket.links ?? {}), runChecks: { run_placeholder_evidence: {
    by: 'operator', reason: '原 worker 已确认退出', at: '2026-12-21T00:01:00Z',
  } } }
  const next = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(starts, 1)
  assert.notEqual(next.id, 'run_placeholder_evidence')
})

test('resumeInterruptedTicket resumes a gates checkpoint as a new run on the same worktree', async (t) => {
  const dir = await withStateDir(t)
  const worktreeDir = await mkdtemp(join(tmpdir(), 'executor-resume-wt-'))
  t.after(() => rm(worktreeDir, { recursive: true, force: true }))
  const { engine, ticket, doc } = p1Engine(dir)
  const operations = new OperationStore(dir)
  await operations.load()
  engine.operations = operations
  const interrupted = { id: 'run_interrupted', ticketId: ticket.id, trigger: 'manual', status: 'interrupted',
    startedAt: '2026-11-07T00:00:00.000Z', worktree: worktreeDir, branch: 'feature/tkt_test', baseSha: 'abc123',
    changedPaths: ['ebs/ebs-ar/src/main/java/X.java'], steps: [], dryRun: false,
    checkpoint: { step: 'gate:backend', phase: 'gates', worktree: worktreeDir, branch: 'feature/tkt_test',
      baseSha: 'abc123', changedPaths: ['ebs/ebs-ar/src/main/java/X.java'], at: '2026-11-07T00:01:00.000Z' } }
  await operations.save(interrupted)
  ticket.status = 'ready'
  ticket.runId = interrupted.id
  doc.runs = [{ id: interrupted.id, ticketId: ticket.id, status: 'interrupted', startedAt: interrupted.startedAt }]
  await engine.state.atomic((state) => { state.tickets[ticket.id] = { ...state.tickets[ticket.id], ...ticket } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, allowPush: false } },
    tokens: { octo: 'tok' }, error: undefined })
  const resume = resumeDeps()
  const stale = await resumeInterruptedTicket({ engine, ticketId: ticket.id, expectedRunId: 'run_old', deps: resume.deps })
  assert.match(stale.invalid, /运行已变化/)
  await operations.save({ ...interrupted, interruption: { canResume: false } })
  const unknown = await resumeInterruptedTicket({ engine, ticketId: ticket.id, expectedRunId: interrupted.id, deps: resume.deps })
  assert.match(unknown.invalid, /退出情况待核对/)
  assert.equal(engine.operations.list({ ticketId: ticket.id }).length, 1)
  await operations.save(interrupted)
  const result = await resumeInterruptedTicket({ engine, ticketId: ticket.id, expectedRunId: interrupted.id, deps: resume.deps })
  assert.ok(result.run)
  assert.notEqual(result.run.id, interrupted.id)
  assert.equal(result.run.trigger, 'resume')
  assert.equal(result.run.previousRunId, interrupted.id)
  assert.equal(result.run.status, 'gates-passed')
  assert.equal(result.ticket.status, 'ready')
  assert.equal(result.run.worktree, worktreeDir)
  assert.equal(result.run.repo?.repo, '/tmp/repo')
  assert.deepEqual(result.run.changedPaths, ['ebs/ebs-ar/src/main/java/X.java'])
  assert.ok(result.run.steps.some(entry => entry.name === 'resume:checkpoint'))
  // the interrupted run stays interrupted, the new run is in the ledger
  assert.equal(engine.operations.get(interrupted.id).status, 'interrupted')
  assert.ok(engine.operations.get(result.run.id))
  assert.equal(engine.operations.get(result.run.id).trigger, 'resume')
})

test('a stop during a checkpoint resume is confirmed instead of failing the run', async (t) => {
  const dir = await withStateDir(t)
  const worktreeDir = await mkdtemp(join(tmpdir(), 'executor-resume-stop-wt-'))
  t.after(() => rm(worktreeDir, { recursive: true, force: true }))
  const { engine, ticket, doc } = p1Engine(dir)
  const operations = new OperationStore(dir)
  await operations.load()
  engine.operations = operations
  const interrupted = { id: 'run_interrupted_stop', ticketId: ticket.id, trigger: 'manual', status: 'interrupted',
    startedAt: '2026-11-07T00:00:00.000Z', worktree: worktreeDir, branch: 'feature/tkt_test', baseSha: 'abc123',
    changedPaths: ['ebs/ebs-ar/src/main/java/X.java'], steps: [], dryRun: false,
    checkpoint: { step: 'gate:backend', phase: 'gates', worktree: worktreeDir, branch: 'feature/tkt_test',
      baseSha: 'abc123', changedPaths: ['ebs/ebs-ar/src/main/java/X.java'], at: '2026-11-07T00:01:00.000Z' } }
  await operations.save(interrupted)
  ticket.status = 'ready'
  ticket.runId = interrupted.id
  doc.runs = [{ id: interrupted.id, ticketId: ticket.id, status: 'interrupted', startedAt: interrupted.startedAt }]
  await engine.state.atomic((state) => { state.tickets[ticket.id] = { ...state.tickets[ticket.id], ...ticket } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, allowPush: false } },
    tokens: { octo: 'tok' }, error: undefined })
  let gateSignal
  let stoppedEvidence
  engine.evidence = { record: async (ticketId, round) => { stoppedEvidence = { ticketId, round }; return round } }
  const resume = resumeDeps({
    stopPollMs: 5,
    runCommand: async (command, options) => {
      gateSignal = options?.signal
      // The operator stops while the resumed gate is still running: the abort must reach the process, and the run must
      // be confirmed as stopped (not failed) with a resumable Ticket.
      setTimeout(() => { engine.state.tickets[ticket.id].stopRequested = { at: new Date().toISOString(), by: 'tester' } }, 10)
      await new Promise(resolve => setTimeout(resolve, 60))
      return { exitCode: 0, timedOut: false, durationMs: 60, output: 'ok', aborted: options?.signal?.aborted === true }
    },
  })
  const result = await resumeInterruptedTicket({ engine, ticketId: ticket.id, deps: resume.deps })
  assert.equal(result.run.status, 'stopped')
  assert.equal(result.run.stopReason, 'stopped')
  assert.ok(result.run.stoppedAt)
  assert.equal(result.ticket.status, 'ready')
  assert.equal(result.ticket.stopRequested, undefined)
  assert.ok(result.ticket.stop?.confirmedAt)
  assert.equal(result.ticket.stop.by, 'tester')
  assert.equal(result.ticket.stop.runId, result.run.id)
  assert.equal(gateSignal.aborted, true)
  assert.equal(resume.calls.pushes.length, 0)
  assert.ok(result.run.steps.some(entry => entry.name === 'stop' && entry.state === 'ok'))
  // The stopped round is frozen as delivery evidence too (AC-08), so the panel can compare it after the worktree dies.
  assert.equal(stoppedEvidence?.ticketId, ticket.id)
  assert.equal(stoppedEvidence?.round.runId, result.run.id)
  assert.equal(stoppedEvidence?.round.platform.pushed, false)
  // The interrupted run is still in the ledger; the stopped resume run is recorded too.
  assert.equal(engine.operations.get(interrupted.id).status, 'interrupted')
  assert.ok(engine.operations.get(result.run.id))
  // AC-04: the stop freezes the phase it reached, not `done`, so the same Ticket can resume from its checkpoint.
  assert.equal(engine.operations.get(result.run.id).checkpoint.phase, 'gates')
  const again = await resumeInterruptedTicket({ engine, ticketId: ticket.id, deps: resumeDeps().deps })
  assert.ok(again.run)
  assert.equal(again.run.trigger, 'resume')
  assert.notEqual(again.run.id, result.run.id)
  assert.equal(again.run.status, 'gates-passed')
  assert.deepEqual(again.run.changedPaths, ['ebs/ebs-ar/src/main/java/X.java'])
  assert.ok(again.run.steps.some(entry => entry.name === 'resume:checkpoint'))
})

test('delivery evidence collected from a real worktree never carries a private key', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sa-key-wt-'))
  const git = promisify(execFile)
  const runGit = (...args) => git('git', args, { cwd: root })
  try {
    await runGit('init', '-b', 'dev')
    await runGit('config', 'user.email', 'test@example.com')
    await runGit('config', 'user.name', 'test')
    await writeFile(join(root, 'notes.txt'), 'base\n')
    await runGit('add', '-A')
    await runGit('commit', '-m', 'base')
    const baseSha = (await runGit('rev-parse', 'HEAD')).stdout.trim()
    await writeFile(join(root, 'notes.txt'), 'changed\n')
    await mkdir(join(root, 'certs'), { recursive: true })
    await writeFile(join(root, 'certs', 'service.key'), '-----BEGIN PRIVATE KEY-----\nMIIsecret\n-----END PRIVATE KEY-----\n')

    const { engine, ticket } = makeEngine()
    engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, allowPush: true } },
      tokens: { octo: 'tok', gitlab: 'gltok', repoTokens: { p: 'gltok' } }, error: undefined })
    let captured
    engine.evidence = { record: async (ticketId, round) => { captured = { ticketId, round }; return round } }
    const fake = fakeDeps({
      prepareWorktree: async () => ({ path: root, branch: 'feature/tkt_test', baseFound: true, baseSha, reused: false }),
      createGitlabClient: () => ({ listMergeRequests: async () => [],
        createMergeRequest: async () => ({ iid: 3, webUrl: 'https://example/mr/3' }) }),
    })
    const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
    assert.ok(['mr-open', 'ci-pending'].includes(run.status))
    assert.equal(captured?.ticketId, ticket.id)
    // The evidence is collected from the actual worktree, and the private-key section is gone before it is stored.
    assert.match(captured.round.patch.text, /notes\.txt/)
    assert.doesNotMatch(captured.round.patch.text, /BEGIN PRIVATE KEY|MIIsecret/)
    assert.doesNotMatch(JSON.stringify(captured.round), /MIIsecret/)
    assert.equal(captured.round.files.some(file => file.path === 'certs/service.key'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('resumeInterruptedTicket re-runs the whole ticket when the checkpoint is not resumable', async (t) => {
  const dir = await withStateDir(t)
  const { engine, ticket, doc } = p1Engine(dir)
  const operations = new OperationStore(dir)
  await operations.load()
  engine.operations = operations
  const interrupted = { id: 'run_interrupted2', ticketId: ticket.id, trigger: 'manual', status: 'interrupted',
    startedAt: '2026-11-07T00:00:00.000Z', steps: [], dryRun: false,
    checkpoint: { step: 'worker', phase: 'worker', at: '2026-11-07T00:01:00.000Z' } }
  await operations.save(interrupted)
  ticket.status = 'ready'
  ticket.runId = interrupted.id
  doc.runs = [{ id: interrupted.id, ticketId: ticket.id, status: 'interrupted', startedAt: interrupted.startedAt }]
  await engine.state.atomic((state) => { state.tickets[ticket.id] = { ...state.tickets[ticket.id], ...ticket } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, allowPush: false } },
    tokens: { octo: 'tok' }, error: undefined })
  const fake = fakeDeps()
  const result = await resumeInterruptedTicket({ engine, ticketId: ticket.id, deps: fake.deps })
  assert.ok(result.run)
  assert.notEqual(result.run.id, interrupted.id)
  assert.equal(result.run.trigger, 'resume')
  assert.equal(result.run.previousRunId, interrupted.id)
  assert.ok(result.run.worker) // the worker ran again: full re-execution
  assert.ok(result.run.steps.some(entry => entry.name === 'worker'))
  assert.equal(engine.operations.get(interrupted.id).status, 'interrupted')
})

test('resumeInterruptedTicket rejects missing tickets and tickets without an interrupted run', async () => {
  const { engine, ticket } = makeEngine()
  assert.deepEqual(await resumeInterruptedTicket({ engine, ticketId: 'tkt_nope' }), { missing: true })
  assert.match((await resumeInterruptedTicket({ engine, ticketId: ticket.id })).invalid, /no interrupted or stopped run/)
})

// ---------------------------------------------------------------------------
// P2 §2.1/§2.2: MR head sha, stale pipelines and draft/WIP verification.
// ---------------------------------------------------------------------------

test('refreshTicketCi adopts only the pipeline built for the MR head commit', async () => {
  const { engine, ticket } = ciEngine()
  const gitlab = fakeGitlab({
    mr: { iid: 7, state: 'opened', webUrl: 'https://gitlab.example/mr/7', sha: 'head-1' },
    mrPipelines: [{ id: 11, status: 'failed', sha: 'old-1' }, { id: 12, status: 'success', sha: 'head-1' }],
  })
  const result = await refreshTicketCi({ engine, ticketId: ticket.id,
    deps: { createGitlabClient: () => gitlab, fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(result.status, 'ci-passed')
  assert.equal(result.stale, undefined)
  assert.equal(ticket.status, 'ci-passed')
  assert.equal(ticket.links.mergeRequest.headSha, 'head-1')
  assert.equal(ticket.links.pipeline.id, 12)
  assert.equal(ticket.links.pipeline.headSha, 'head-1')
  assert.equal(ticket.links.pipeline.stale, undefined)
})

test('refreshTicketCi falls back to diffRefs.headSha when the MR omits sha', async () => {
  const { engine, ticket } = ciEngine()
  const gitlab = fakeGitlab({
    mr: { iid: 7, state: 'opened', webUrl: 'u', diffRefs: { headSha: 'head-2' } },
    mrPipelines: [{ id: 11, status: 'success', sha: 'head-2' }],
  })
  const result = await refreshTicketCi({ engine, ticketId: ticket.id,
    deps: { createGitlabClient: () => gitlab, fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(ticket.links.mergeRequest.headSha, 'head-2')
  assert.equal(result.status, 'ci-passed')
})

test('refreshTicketCi marks a newer pipeline for another commit as stale without touching the ticket status', async () => {
  const { engine, ticket } = ciEngine()
  ticket.status = 'ci-pending'
  const gitlab = fakeGitlab({
    mr: { iid: 7, state: 'opened', webUrl: 'u', sha: 'head-1' },
    mrPipelines: [{ id: 11, status: 'success', sha: 'head-1' }, { id: 12, status: 'failed', sha: 'head-2' }],
  })
  const result = await refreshTicketCi({ engine, ticketId: ticket.id,
    deps: { createGitlabClient: () => gitlab, fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(result.stale, true)
  assert.equal(result.status, 'ci-pending')
  assert.equal(ticket.status, 'ci-pending')
  assert.equal(ticket.links.pipeline.id, undefined)
  assert.equal(ticket.links.pipeline.headSha, 'head-1')
  assert.equal(ticket.links.pipeline.stale.headSha, 'head-1')
  assert.equal(ticket.links.pipeline.stale.latestSha, 'head-2')
  assert.ok(ticket.links.pipeline.stale.at)
})

test('refreshTicketCi marks stale when only an unrelated-commit pipeline exists', async () => {
  const { engine, ticket } = ciEngine()
  const gitlab = fakeGitlab({
    mr: { iid: 7, state: 'opened', webUrl: 'u', sha: 'head-1' },
    mrPipelines: [{ id: 12, status: 'failed', sha: 'head-2' }],
  })
  const result = await refreshTicketCi({ engine, ticketId: ticket.id,
    deps: { createGitlabClient: () => gitlab, fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(result.stale, true)
  assert.equal(result.status, 'ci-pending')
  assert.equal(ticket.links.pipeline.stale.latestSha, 'head-2')
})

test('refreshTicketCi clears a previous stale marker once a matching pipeline arrives', async () => {
  const { engine, ticket } = ciEngine()
  ticket.links.pipeline = { id: 9, status: 'failed', headSha: 'head-1',
    stale: { headSha: 'head-1', latestSha: 'head-2', at: '2026-11-07T00:00:00.000Z' } }
  const gitlab = fakeGitlab({
    mr: { iid: 7, state: 'opened', webUrl: 'u', sha: 'head-1' },
    mrPipelines: [{ id: 11, status: 'success', sha: 'head-1' }],
  })
  const result = await refreshTicketCi({ engine, ticketId: ticket.id,
    deps: { createGitlabClient: () => gitlab, fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(result.stale, undefined)
  assert.equal(result.status, 'ci-passed')
  assert.equal(ticket.links.pipeline.stale, undefined)
  assert.equal(ticket.links.pipeline.id, 11)
})

test('refreshTicketCi persists the MR title and draft flag for later verification', async () => {
  const { engine, ticket } = ciEngine()
  const gitlab = fakeGitlab({
    mr: { iid: 7, state: 'opened', webUrl: 'u', sha: 'head-1', title: 'Draft: feat: x', workInProgress: true },
    mrPipelines: [{ id: 11, status: 'success', sha: 'head-1' }],
  })
  await refreshTicketCi({ engine, ticketId: ticket.id,
    deps: { createGitlabClient: () => gitlab, fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(ticket.links.mergeRequest.title, 'Draft: feat: x')
  assert.equal(ticket.links.mergeRequest.workInProgress, true)
  // ... and the next verification pass skips the draft instead of judging it (the persisted copy is what it reads).
  const persisted = engine.state.tickets[ticket.id]
  const result = await verifyTicket({ engine, ticketId: ticket.id, deps: { fetchImpl: async () => { throw new Error('no fetch') } } })
  assert.deepEqual(result, { status: persisted.status, skipped: 'draft' })
  assert.equal(engine.state.tickets[ticket.id].links.mergeRequest.draft, true)
})

test('a push-mode run records the MR head sha and the pipeline head sha', async () => {
  const { engine, ticket } = makeEngine()
  engine.readConfig = () => ({ exists: true, config: { ...config, gitlab: { ...config.gitlab, createMr: 'push' },
    repos: [{ ...config.repos[0], gitlab: { ...config.repos[0].gitlab, createMr: 'push' } }],
    executor: { ...config.executor, enabled: true, allowPush: true } }, tokens: { octo: 'tok' }, error: undefined })
  ticket.links = { ...ticket.links, pipeline: { id: 5, status: 'pending' } }
  const fake = fakeDeps()
  fake.deps.pushBranch = async options => ({ pushed: true, branch: options.branch, sha: 'abc123',
    mergeRequest: { iid: 1, webUrl: 'https://gitlab.example/mr/1' } })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(run.stopReason, 'done')
  assert.equal(ticket.links.mergeRequest.headSha, 'abc123')
  assert.equal(ticket.links.pipeline.headSha, 'abc123')
})

test('an api-mode run records the pushed commit as the MR head sha', async () => {
  const { engine, ticket } = makeEngine()
  engine.readConfig = () => ({ exists: true, config, tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const fake = fakeDeps()
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false,
    deps: { ...fake.deps, createGitlabClient: () => fakeGitlab({ mr: { iid: 7, webUrl: 'u', state: 'opened', sha: 'gitlab-sha' } }) } })
  assert.equal(run.stopReason, 'done')
  assert.equal(ticket.links.mergeRequest.headSha, 'deadbeef')
  assert.equal(ticket.links.mergeRequest.iid, 7)
})

test('publishTicket records the head sha on the MR link', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pub_head', status: 'ready',
    links: { branch: 'feature/tkt_pub_head', worktree: '/tmp/wt/tkt_pub_head', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const fake = fakeDeps()
  const run = await publishTicket({ engine, ticketId: ticket.id,
    deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } })
  assert.equal(run.stopReason, 'done')
  assert.equal(ticket.links.mergeRequest.headSha, 'deadbeef')
})

test('re-delivering a failed deployment opens a fresh MR instead of adopting the merged one', async () => {
  // The real case (tkt_67d46ecb809d4ce4): the MR merged, the dev pipeline failed, and the fix was pushed afterwards.
  // The merged MR no longer points at HEAD, so adopting it would deliver nothing and leave the Ticket stuck forever.
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_redeliver', status: 'deploy-failed',
    links: { branch: 'feature/tkt_redeliver', worktree: '/tmp/wt/tkt_redeliver', commit: 'new-head',
      push: { pushed: true, branch: 'feature/tkt_redeliver', sha: 'new-head' },
      mergeRequest: { iid: 70, webUrl: 'https://gitlab.example/mr/70', state: 'merged', sha: 'old-head',
        mergeCommitSha: 'merge-old' },
      deployment: { pipelineId: 533268, status: 'failed', sha: 'merge-old' },
      autoMerge: { state: 'merged' }, verification: { merged: true } } } })
  engine.readConfig = () => ({ exists: true, config, tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const created = []
  const gitlab = { ...fakeGitlab(),
    listMergeRequests: async () => [{ iid: 70, state: 'merged', sha: 'old-head' }],
    createMergeRequest: async (args) => { created.push(args); return { iid: 71, webUrl: 'https://gitlab.example/mr/71', state: 'opened' } } }
  const fake = fakeDeps({ headSha: async () => 'new-head' })
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, createGitlabClient: () => gitlab } })
  assert.equal(run.status, 'ci-pending')
  assert.equal(created.length, 1)
  assert.equal(ticket.links.mergeRequest.iid, 71)
  // A new MR is a new delivery: the old merge's deployment, auto-merge and verification must not describe it.
  assert.equal(ticket.links.deployment, undefined)
  assert.equal(ticket.links.autoMerge, undefined)
  assert.equal(ticket.links.verification, undefined)
})

test('re-delivery still adopts the merged MR that covers HEAD (nothing new to deliver)', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_redeliver_same', status: 'deploy-failed',
    links: { branch: 'feature/tkt_redeliver_same', worktree: '/tmp/wt/tkt_redeliver_same', commit: 'new-head',
      push: { pushed: true, branch: 'feature/tkt_redeliver_same', sha: 'new-head' },
      mergeRequest: { iid: 70, webUrl: 'https://gitlab.example/mr/70', state: 'merged', sha: 'new-head' } } } })
  engine.readConfig = () => ({ exists: true, config, tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const gitlab = { ...fakeGitlab({ mr: MERGED_MR }),
    listMergeRequests: async () => [{ iid: 70, state: 'merged', sha: 'new-head' }],
    createMergeRequest: async () => { throw new Error('must not create a second MR for the same head') } }
  const fake = fakeDeps({ headSha: async () => 'new-head',
    // Reuse is allowed only while the remote still points at HEAD (P2): this branch is still there at the same sha.
    remoteBranchSha: async () => ({ checked: true, exists: true, sha: 'new-head' }) })
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, createGitlabClient: () => gitlab } })
  // The adopted MR is already merged on the platform: the ticket says so instead of sitting on `ci-pending` forever.
  assert.equal(run.status, 'merged')
  assert.equal(ticket.links.mergeRequest.iid, 70)
})

test('a publish whose remote branch was deleted pushes again instead of opening an MR for a missing commit', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_repush', status: 'deploy-failed',
    links: { branch: 'feature/tkt_repush', worktree: '/tmp/wt/tkt_repush', commit: 'new-head',
      push: { pushed: true, branch: 'feature/tkt_repush', sha: 'new-head' } } } })
  engine.readConfig = () => ({ exists: true, config, tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  let pushes = 0
  const fake = fakeDeps({ headSha: async () => 'new-head',
    remoteBranchSha: async () => ({ checked: true, exists: false }),
    pushBranch: async () => { pushes += 1; return { pushed: true, branch: 'feature/tkt_repush', sha: 'new-head' } } })
  await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } })
  // The local evidence said "already pushed at HEAD"; the remote said otherwise, so the push had to happen again.
  assert.equal(pushes, 1)
})

test('a failed delivery is publishable and a delivered one is not', async () => {
  const delivered = makeEngine({ ticket: { id: 'tkt_delivered', status: 'merged' } })
  await assert.rejects(() => publishTicket({ engine: delivered.engine, ticketId: 'tkt_delivered' }), /not publishable/)
  assert.equal(PUBLISHABLE_STATUSES.includes('ci-failed'), true)
  assert.equal(PUBLISHABLE_STATUSES.includes('deploy-failed'), true)
  assert.equal(PUBLISHABLE_STATUSES.includes('closed'), true)
})

test('verifyTicket skips a draft / WIP merge request without merge or UAT checks', async () => {
  const cases = [
    { id: 'tkt_draft_wip', mergeRequest: { iid: 9, workInProgress: true, title: 'feat: x' } },
    { id: 'tkt_draft_title', mergeRequest: { iid: 9, title: 'Draft: feat: x' } },
    { id: 'tkt_wip_title', mergeRequest: { iid: 9, title: 'WIP: fix' } },
    { id: 'tkt_wip_lower', mergeRequest: { iid: 9, title: ' wip:lower' } },
  ]
  for (const item of cases) {
    const ticket = { id: item.id, status: 'mr-open', links: { commit: 'abc123', mergeRequest: item.mergeRequest } }
    const engine = {
      state: { tickets: { [ticket.id]: ticket }, atomic: async (mutate) => mutate({ tickets: { [ticket.id]: ticket } }) },
      readConfig: () => ({ config, tokens: { gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined }),
    }
    const calls = []
    const deps = {
      git: async (...args) => { calls.push(['git', ...args]); throw new Error('git must not run for a draft') },
      fetchImpl: async () => { calls.push(['fetch']); throw new Error('UAT must not be fetched for a draft') },
      createGitlabClient: () => { calls.push(['gitlab']); throw new Error('gitlab must not be called for a draft') },
    }
    const result = await verifyTicket({ engine, ticketId: ticket.id, deps })
    assert.deepEqual(result, { status: 'mr-open', skipped: 'draft' })
    assert.equal(ticket.links.mergeRequest.draft, true)
    assert.deepEqual(calls, [])
  }
})

test('verifyTicket still verifies a non-draft MR title', async () => {
  const ticket = { id: 'tkt_non_draft', status: 'mr-open',
    links: { commit: 'abc123', mergeRequest: { iid: 9, title: 'feat: x' } } }
  const engine = {
    state: { tickets: { [ticket.id]: ticket }, atomic: async (mutate) => mutate({ tickets: { [ticket.id]: ticket } }) },
    readConfig: () => ({ config: { ...config, gitlab: { ...config.gitlab, targetBranch: 'dev', uatUrl: 'https://uat.example/' } }, tokens: {}, error: undefined }),
  }
  const deps = {
    git: async (args) => { if (args[0] === 'merge-base') throw new Error('exit 1'); return 'devsha' },
    fetchImpl: async () => ({ status: 200, text: async () => '<html></html>' }),
  }
  const result = await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.equal(result.skipped, undefined)
  assert.equal(result.status, 'mr-open')
})

test('refreshTicketCi clears the recorded draft flag once GitLab reports the MR ready', async () => {
  const { engine, ticket } = ciEngine()
  ticket.links.mergeRequest = { ...ticket.links.mergeRequest, workInProgress: true, draft: true, headSha: 'head-1' }
  const gitlab = fakeGitlab({
    mr: { iid: 7, state: 'opened', webUrl: 'u', sha: 'head-1', title: 'feat: x', workInProgress: false },
    mrPipelines: [{ id: 11, status: 'success', sha: 'head-1' }],
  })
  await refreshTicketCi({ engine, ticketId: ticket.id,
    deps: { createGitlabClient: () => gitlab, fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(ticket.links.mergeRequest.workInProgress, false)
  assert.equal(ticket.links.mergeRequest.draft, undefined)
})

// ---------------------------------------------------------------------------
// P2b §1: gate onFail / automatic repair rounds.
// ---------------------------------------------------------------------------

/** makeEngine whose repository declares its own gates (so onFail/repairHint reach the executor). */
function repairEngine({ gates, maxRepairRounds = 1, allowPush = false, stateDir } = {}) {
  const repo = {
    id: 'main',
    name: 'main',
    kind: 'web',
    repo: '/tmp/repo',
    baseBranch: 'dev',
    featurePrefix: 'feature/',
    worktreeRoot: '/tmp/wt',
    verifyMode: 'web-uat',
    acceptance: 'deployed',
    gates: gates ?? [
      { name: 'standards', command: 'python3 scripts/standards_check.py' },
      { name: 'backend', command: 'mvn -B -ntp test', onFail: 'auto_repair', repairHint: '检查银行账户必填校验' },
      { name: 'frontend', command: 'pnpm lint' },
    ],
    gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api', ci: true },
    protectedPaths: [],
    workerInstructions: [],
  }
  const localConfig = { ...config, repos: [repo], defaultRepo: 'main',
    executor: { ...config.executor, allowPush, maxRepairRounds } }
  const made = makeEngine()
  if (stateDir) made.engine.stateDir = stateDir
  made.engine.readConfig = () => ({ exists: true, config: localConfig,
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { main: 'glpat-test' } }, error: undefined })
  return made
}

/** Worker script: one reply per turn, the last one repeats. */
function scriptedWorkers(workers) {
  const calls = []
  return {
    calls,
    runWorker: async (options) => {
      calls.push(options)
      const reply = workers[Math.min(calls.length - 1, workers.length - 1)]
      return typeof reply === 'function' ? reply(options) : reply
    },
  }
}

const mainWorker = { sessionId: 'worker-main', timedOut: false, text: '首轮改动', toolCalls: ['bash'],
  events: [{ type: 'assistant', summary: '首轮' }] }
/** Repair turn: echoes the session id the executor generated (a real worker's session id does the same). */
const repairWorker = (options) => ({ sessionId: options?.sessionId ?? 'worker-repair', timedOut: false,
  text: '已修复校验', toolCalls: ['edit'], events: [{ type: 'assistant', summary: 'repair fix' }] })

/** Gate script: the mvn gate fails a given number of times (or forever / with a timeout). */
function gateScript({ mvnFailures = 1, timeout = false } = {}) {
  const calls = []
  let mvnRuns = 0
  return {
    calls,
    runCommand: async (command) => {
      calls.push(command)
      if (command.includes('mvn')) {
        mvnRuns += 1
        const failing = mvnRuns <= mvnFailures
        if (timeout && failing) return { exitCode: 124, timedOut: true, durationMs: 9, output: 'gate timed out' }
        return {
          exitCode: failing ? 1 : 0,
          timedOut: false,
          durationMs: 5,
          output: failing ? 'BUILD FAILURE: bank account validation missing' : 'BUILD SUCCESS',
        }
      }
      return { exitCode: 0, timedOut: false, durationMs: 1, output: 'ok' }
    },
  }
}

test('auto_repair fixes a failing gate, reruns the gates and succeeds (acceptance delivered)', async (t) => {
  const dir = await withStateDir(t)
  const { engine, ticket } = repairEngine({ stateDir: dir, maxRepairRounds: 1 })
  const workers = scriptedWorkers([mainWorker,
    (options) => ({ ...repairWorker(options),
      events: Array.from({ length: 100 }, (_, index) => ({ type: 'assistant', summary: `repair ${index}` })) })])
  const gates = gateScript({ mvnFailures: 1 })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true,
    deps: fakeDeps({ runWorker: workers.runWorker, runCommand: gates.runCommand }).deps })
  assert.equal(run.status, 'dry-run')
  assert.equal(run.stopReason, 'done')
  assert.equal(run.pendingGate, undefined)
  assert.equal(run.repairs.length, 1)
  assert.equal(run.repairs[0].round, 1)
  assert.match(run.repairs[0].sessionId, /^worker-tkt_test-repair-1-/)
  assert.deepEqual(run.repairs[0].gates, [{ name: 'backend', exitCode: 1, timedOut: false }])
  assert.deepEqual(run.repair, { attempts: 1, max: 1, status: 'succeeded' })
  // The repair worker ran on the same worktree with the failure context and the repair hint.
  assert.equal(workers.calls.length, 2)
  assert.equal(workers.calls[1].cwd, '/tmp/wt/tkt_test')
  assert.match(workers.calls[1].sessionId, /repair-1/)
  assert.match(workers.calls[1].task, /只修复/)
  assert.match(workers.calls[1].task, /backend/)
  assert.match(workers.calls[1].task, /BUILD FAILURE/)
  assert.match(workers.calls[1].task, /检查银行账户必填校验/)
  assert.match(workers.calls[1].task, /首轮改动|处理这个/)
  // The full operation ledger carries the repair summary and the round records.
  const stored = engine.operations.get(run.id)
  assert.deepEqual(stored.repair, { attempts: 1, max: 1, status: 'succeeded' })
  assert.equal(stored.repairs.length, 1)
  // Repair events joined the bounded trace; run.worker still describes the first turn only.
  assert.equal(run.trace.length, 80)
  assert.ok(run.trace.some(event => event.summary === 'repair 99'))
  assert.equal(run.worker.text, '首轮改动')
  // Activity: one per repair round + the final success.
  assert.ok(ticket.activities.some(activity => /自动修复第 1 轮/.test(activity.detail ?? '')))
  assert.ok(ticket.activities.some(activity => /自动修复成功/.test(activity.detail ?? '')))
  // Acceptance round carries onFail and the repair summary; the final checks are the re-run gates.
  const round = engine.acceptance.get(ticket.id).rounds[0]
  assert.equal(round.status, 'delivered')
  assert.deepEqual(round.repair, { attempts: 1, max: 1, status: 'succeeded' })
  assert.equal(round.plan.find(item => item.name === 'backend').onFail, 'auto_repair')
  assert.equal(round.plan.find(item => item.name === 'standards').onFail, 'manual')
  assert.equal(round.checks.find(item => item.name === 'backend').onFail, 'auto_repair')
  assert.ok(round.checks.every(check => check.status === 'passed'))
})

test('auto_repair exhausts two rounds on a still-red gate and parks', async () => {
  const { engine, ticket } = repairEngine({ maxRepairRounds: 2 })
  const workers = scriptedWorkers([mainWorker, repairWorker])
  const gates = gateScript({ mvnFailures: 99 })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true,
    deps: fakeDeps({ runWorker: workers.runWorker, runCommand: gates.runCommand }).deps })
  assert.equal(run.status, 'waiting_for_human')
  assert.equal(run.repair.attempts, 2)
  assert.equal(run.repair.max, 2)
  assert.equal(run.repair.status, 'exhausted')
  assert.equal(run.repairs.length, 2)
  assert.deepEqual(run.repairs.map(item => item.round), [1, 2])
  assert.equal(run.pendingGate.name, 'backend')
  assert.equal(ticket.status, 'gate-blocked')
  assert.equal(workers.calls.length, 3) // main + two repair turns
  assert.ok(ticket.activities.some(activity => /自动修复耗尽/.test(activity.detail ?? '')))
})

test('a gate that does not opt in to auto_repair parks without a repair turn', async () => {
  const { engine, ticket } = repairEngine({ maxRepairRounds: 3, gates: [
    { name: 'standards', command: 'python3 scripts/standards_check.py' },
    { name: 'backend', command: 'mvn -B -ntp test' }] })
  const workers = scriptedWorkers([mainWorker])
  const gates = gateScript({ mvnFailures: 99 })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true,
    deps: fakeDeps({ runWorker: workers.runWorker, runCommand: gates.runCommand }).deps })
  assert.equal(run.status, 'waiting_for_human')
  assert.equal(run.repair.attempts, 0)
  assert.equal(run.repair.status, 'none')
  assert.equal(run.repairs, undefined)
  assert.equal(workers.calls.length, 1)
  assert.equal(run.pendingGate.name, 'backend')
})

test('an errored (timed-out) gate is never auto-repaired', async () => {
  const { engine, ticket } = repairEngine({ maxRepairRounds: 3, gates: [
    { name: 'backend', command: 'mvn -B -ntp test', onFail: 'auto_repair' }] })
  const workers = scriptedWorkers([mainWorker])
  const gates = gateScript({ mvnFailures: 1, timeout: true })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true,
    deps: fakeDeps({ runWorker: workers.runWorker, runCommand: gates.runCommand }).deps })
  assert.equal(run.status, 'waiting_for_human')
  assert.equal(run.repair.status, 'none')
  assert.equal(run.pendingGate.timedOut, true)
  assert.equal(workers.calls.length, 1)
})

test('a failed repair worker parks immediately and records the repair error', async () => {
  const { engine, ticket } = repairEngine({ maxRepairRounds: 2 })
  const workers = scriptedWorkers([mainWorker,
    { sessionId: 'worker-repair-1', timedOut: false, text: '', toolCalls: [], error: 'provider exploded' }])
  const gates = gateScript({ mvnFailures: 99 })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true,
    deps: fakeDeps({ runWorker: workers.runWorker, runCommand: gates.runCommand }).deps })
  assert.equal(run.status, 'waiting_for_human')
  assert.equal(run.repair.attempts, 1)
  assert.equal(run.repair.status, 'failed')
  assert.match(run.pendingGate.repairError, /provider exploded/)
  assert.equal(workers.calls.length, 2) // no second repair attempt
  assert.ok(ticket.activities.some(activity => /自动修复失败/.test(activity.detail ?? '')))
})

test('a timed-out repair worker parks immediately with the timeout as the repair error', async () => {
  const { engine, ticket } = repairEngine({ maxRepairRounds: 2 })
  const workers = scriptedWorkers([mainWorker,
    { sessionId: 'worker-repair-1', timedOut: true, text: '', toolCalls: [] }])
  const gates = gateScript({ mvnFailures: 99 })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true,
    deps: fakeDeps({ runWorker: workers.runWorker, runCommand: gates.runCommand }).deps })
  assert.equal(run.status, 'waiting_for_human')
  assert.equal(run.repair.status, 'failed')
  assert.match(run.pendingGate.repairError, /timed out/)
  assert.equal(workers.calls.length, 2)
})

test('executor.maxRepairRounds=0 disables automatic repair', async () => {
  const { engine, ticket } = repairEngine({ maxRepairRounds: 0 })
  const workers = scriptedWorkers([mainWorker, repairWorker])
  const gates = gateScript({ mvnFailures: 99 })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true,
    deps: fakeDeps({ runWorker: workers.runWorker, runCommand: gates.runCommand }).deps })
  assert.equal(run.status, 'waiting_for_human')
  assert.deepEqual(run.repair, { attempts: 0, max: 0, status: 'none' })
  assert.equal(workers.calls.length, 1)
})

test('resume retry never triggers an automatic repair round', async (t) => {
  const dir = await withStateDir(t)
  const { engine, ticket } = repairEngine({ stateDir: dir, maxRepairRounds: 0 })
  const workers = scriptedWorkers([mainWorker])
  const gates = gateScript({ mvnFailures: 99 })
  const parked = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true,
    deps: fakeDeps({ runWorker: workers.runWorker, runCommand: gates.runCommand }).deps })
  assert.equal(parked.status, 'waiting_for_human')
  const workerCalls = workers.calls.length
  const resume = resumeDeps({ runCommand: async (command) => ({ exitCode: command.includes('mvn') ? 1 : 0,
    timedOut: false, durationMs: 1, output: 'still failing' }) })
  const current = engine.state.tickets[ticket.id]
  const result = await resumeTicket({ engine, ticketId: current.id, action: 'retry', deps: resume.deps })
  assert.equal(result.run.status, 'waiting_for_human')
  assert.equal(workers.calls.length, workerCalls) // the retry path never asks a repair worker
  const rounds = engine.acceptance.get(ticket.id).rounds
  assert.deepEqual(rounds.at(-1).repair, { attempts: 0, max: 0, status: 'none' })
})

test('publishTicket repairs a failing gate before giving up (publish closed loop)', async (t) => {
  const dir = await withStateDir(t)
  const { engine, ticket } = repairEngine({ stateDir: dir, allowPush: true, gates: [
    { name: 'backend', command: 'mvn -B -ntp test', onFail: 'auto_repair', repairHint: 'hint' }] })
  ticket.status = 'ready'
  ticket.links = { branch: 'feature/tkt_test', worktree: '/tmp/wt/tkt_test', mergeRequest: null }
  const tasks = []
  const fake = fakeDeps({
    runCommand: async () => ({ exitCode: 1, timedOut: false, durationMs: 1, output: 'BUILD FAILURE' }),
    runWorker: async ({ task }) => { tasks.push(task); return { sessionId: 'repair-w', timedOut: false, text: '修了', toolCalls: [] } },
  })
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: fake.deps })
  assert.equal(run.stopReason, 'gate_failed')
  assert.equal(tasks.length, 1)
  assert.match(tasks[0], /BUILD FAILURE/)
  assert.match(tasks[0], /repairHint|hint/)
  assert.equal(run.repairs.length, 1)
  assert.deepEqual(run.repair, { attempts: 1, max: 1, status: 'exhausted' })
  const round = engine.acceptance.get(ticket.id).rounds[0]
  assert.equal(round.status, 'failed')
  assert.deepEqual(round.repair, { attempts: 1, max: 1, status: 'exhausted' })
})

test('a park after a manual gate decision records repair status none in the round', async (t) => {
  const dir = await withStateDir(t)
  const { engine, ticket } = repairEngine({ stateDir: dir, maxRepairRounds: 1, gates: [
    { name: 'backend', command: 'mvn -B -ntp test' }] })
  const workers = scriptedWorkers([mainWorker])
  const gates = gateScript({ mvnFailures: 99 })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true,
    deps: fakeDeps({ runWorker: workers.runWorker, runCommand: gates.runCommand }).deps })
  assert.equal(run.status, 'waiting_for_human')
  const round = engine.acceptance.get(ticket.id).rounds[0]
  assert.equal(round.status, 'verifying')
  assert.deepEqual(round.repair, { attempts: 0, max: 1, status: 'none' })
  assert.equal(round.checks.find(item => item.name === 'backend').onFail, 'manual')
})

// Regression: the publish path used to run `passChangedFiles` gates without the changed paths, so the EBS deploy gate
// failed at argument parsing ("未指定任何文件") before touching the database.
function deployRepoConfig() {
  return normalizeRepos({
    ...config,
    gitlab: { ...config.gitlab, project: 'g/ebs', targetBranch: 'develop' },
    repos: [{ id: 'ebs', name: 'ebs', kind: 'external', repo: '/tmp/repo', baseBranch: 'develop',
      featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', verifyMode: 'manual', acceptance: 'merged',
      gates: [{ name: 'ebs-deploy', command: 'python3 scripts/local/deploy_object.py', onFail: 'auto_repair',
        dryRunCommand: 'python3 scripts/local/deploy_object.py --dry-run', passChangedFiles: true,
        requireOutput: '待部署对象' }],
      gitlab: { baseUrl: 'https://gitlab.example', project: 'g/ebs', targetBranch: 'develop', createMr: 'api' } }],
  })
}

test('publishTicket passes the changed paths to passChangedFiles gates', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pubpaths', status: 'ready',
    links: { branch: 'feature/tkt_pubpaths', worktree: '/tmp/wt/tkt_pubpaths', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: deployRepoConfig(), tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } },
    error: undefined })
  const commands = []
  const fake = fakeDeps({ runCommand: async command => {
    commands.push(command)
    return { exitCode: 0, timedOut: false, durationMs: 5, output: '待部署对象 1 个' }
  } })
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } })
  // An external repository has no CI pipeline: a successful publish lands on mr-open.
  assert.equal(run.status, 'mr-open')
  const deploy = commands.find(command => command.includes('deploy_object.py'))
  assert.ok(deploy)
  assert.match(deploy, /deploy_object\.py 'ebs\/ebs-ar\/src\/main\/java\/X\.java'/)
  assert.equal(run.gates[0].command, deploy)
  assert.equal(run.gates[0].missingEvidence, undefined)
  assert.equal(run.stopReason, 'done')
})

test('publishTicket fails when a gate does not print its required evidence', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pubevidence', status: 'ready',
    links: { branch: 'feature/tkt_pubevidence', worktree: '/tmp/wt/tkt_pubevidence', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: deployRepoConfig(), tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } },
    error: undefined })
  const fake = fakeDeps({ runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 5, output: 'nothing useful' }) })
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } })
  assert.equal(run.status, 'failed')
  assert.equal(run.stopReason, 'gate_failed')
  assert.equal(run.gates[0].missingEvidence, true)
  assert.equal(fake.calls.pushes.length, 0)
})

// Publish closed loop: a failing gate goes back to the worker, which repairs the worktree, and the gates re-run.
test('publishTicket hands a failed gate to the worker and publishes after the repair', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pubrepair', status: 'ready',
    links: { branch: 'feature/tkt_pubrepair', worktree: '/tmp/wt/tkt_pubrepair', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...deployRepoConfig(),
    executor: { ...deployRepoConfig().executor, maxRepairRounds: 1 } }, tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } },
    error: undefined })
  const commands = []
  const repairTasks = []
  const fake = fakeDeps({
    runCommand: async command => {
      commands.push(command)
      // First publish attempt fails the way the real EBS deploy gate did; the repaired attempt passes.
      return commands.length === 1
        ? { exitCode: 1, timedOut: false, durationMs: 5, output: "ORA-00955: name is already used by an existing object" }
        : { exitCode: 0, timedOut: false, durationMs: 5, output: '待部署对象 1 个' }
    },
    runWorker: async ({ task }) => {
      repairTasks.push(task)
      return { sessionId: 'worker-publish-repair', timedOut: false, text: '已把部署脚本改为幂等并重跑闸门', toolCalls: ['edit'] }
    },
  })
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } })
  assert.equal(repairTasks.length, 1)
  assert.match(repairTasks[0], /OR[A]-00955/)
  assert.match(repairTasks[0], /ebs-deploy/)
  assert.equal(run.repair.status, 'succeeded')
  assert.equal(run.repairs.length, 1)
  assert.equal(run.repairs[0].text, '已把部署脚本改为幂等并重跑闸门')
  assert.equal(commands.length, 2)
  assert.equal(fake.calls.pushes.length, 1)
  assert.equal(run.status, 'mr-open')
})

test('publishTicket stops after the repair budget and reports gate_failed without pushing', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pubrepair2', status: 'ready',
    links: { branch: 'feature/tkt_pubrepair2', worktree: '/tmp/wt/tkt_pubrepair2', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...deployRepoConfig(),
    executor: { ...deployRepoConfig().executor, maxRepairRounds: 1 } }, tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } },
    error: undefined })
  const fake = fakeDeps({ runCommand: async () => ({ exitCode: 1, timedOut: false, durationMs: 5, output: 'still broken' }) })
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } })
  assert.equal(run.status, 'failed')
  assert.equal(run.stopReason, 'gate_failed')
  assert.equal(run.repair.status, 'exhausted')
  assert.equal(run.repairs.length, 1)
  assert.equal(fake.calls.pushes.length, 0)
  assert.equal(ticket.status, 'failed')
})

test('publishTicket skips the worker when maxRepairRounds is 0', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pubrepair0', status: 'ready',
    links: { branch: 'feature/tkt_pubrepair0', worktree: '/tmp/wt/tkt_pubrepair0', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...deployRepoConfig(),
    executor: { ...deployRepoConfig().executor, maxRepairRounds: 0 } }, tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } },
    error: undefined })
  let workers = 0
  const fake = fakeDeps({
    runCommand: async () => ({ exitCode: 1, timedOut: false, durationMs: 5, output: 'broken' }),
    runWorker: async () => { workers += 1; return { sessionId: 'w', timedOut: false, text: '', toolCalls: [] } },
  })
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } })
  assert.equal(workers, 0)
  assert.equal(run.status, 'failed')
  assert.equal(run.repair.attempts, 0)
  assert.equal(run.repair.status, 'none')
})

test('workerBrief can allow tooling edits on a repair round but never credentials', () => {
  const repair = workerBrief({ id: 'tkt_x', title: 't' }, config, undefined, { repair: true })
  assert.match(repair, /REPAIR ROUND/)
  assert.match(repair, /scripts\/local\//)
  assert.match(repair, /oracle_connect\.py/)
  assert.doesNotMatch(workerBrief({ id: 'tkt_x', title: 't' }, config), /REPAIR ROUND/)
})

test('a goal round starts from the Bot standing notes, after the repository rules', () => {
  const brief = workerBrief({ id: 'tkt_x', title: 't' }, config, undefined, { notes: '合计行只加在导出页' })
  assert.match(brief, /合计行只加在导出页/)
  assert.match(brief, /repository's rules still win/)
  // The notes come after the rule lines, so the layer order is visible in the prompt itself.
  assert.ok(brief.indexOf('AGENTS.md') < brief.indexOf('合计行只加在导出页'))
  assert.doesNotMatch(workerBrief({ id: 'tkt_x', title: 't' }, config), /standing notes/)
})

test('a goal round also starts from the corrections the group wrote, newest first', () => {
  const brief = workerBrief({ id: 'tkt_x', title: 't' }, config, undefined,
    { corrections: ['否定：合计行不要加在明细页', '补充：金额保留两位小数'] })
  assert.match(brief, /Corrections this goal received from the group/)
  assert.match(brief, /- 否定：合计行不要加在明细页/)
  assert.match(brief, /- 补充：金额保留两位小数/)
  assert.ok(brief.indexOf('否定：') < brief.indexOf('补充：'))
  assert.ok(brief.indexOf('AGENTS.md') < brief.indexOf('Corrections this goal'))
  assert.doesNotMatch(workerBrief({ id: 'tkt_x', title: 't' }, config), /Corrections this goal/)
})

// 1.5.0: the routed backend is a preview; the dispatched Bot's backend is what actually runs.
test('the routed default backend is preview only: the dispatched Bot decides what runs', async () => {
  const { engine, ticket } = makeEngine({ ticket: { title: '修复：保存收款单时校验银行账户必填', body: '修复保存校验' } })
  engine.readConfig = () => ({ exists: true, error: undefined, tokens: { octo: undefined, gitlab: undefined },
    config: { ...config, executor: { ...config.executor,
      workers: { dsh: {}, codex: {}, claude: {} },
      routing: { defaultBackend: 'claude' } } } })
  const cliCalls = []
  const workerCalls = []
  const { deps } = fakeDeps({
    runWorker: async options => { workerCalls.push(options); return { sessionId: 'worker-dsh', text: 'implemented', timedOut: false,
      toolCalls: ['edit'] } },
    runCliWorker: async options => { cliCalls.push(options); return { sessionId: 'worker-cli', text: 'implemented', timedOut: false,
      toolCalls: ['edit'], backend: options.backend } },
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps })
  assert.equal(run.route.workType, 'dev')
  assert.equal(run.route.applied, true)
  assert.equal(run.route.mode, 'default')
  assert.deepEqual(run.route.reason, { code: 'default' })
  // §7.5: the default Bot is `generalist`, whose backend is dsh, so `route.backend` records the executing backend —
  // the routed `claude` default never reaches a worker.
  assert.equal(run.route.backend, 'dsh')
  assert.equal(run.botId, 'generalist')
  assert.equal(run.bot.backend, 'dsh')
  assert.equal(run.worker.backend, 'dsh')
  assert.equal(run.worker.bot, 'write')
  assert.equal(workerCalls.length, 1)
  assert.equal(cliCalls.length, 0)
  assert.equal(ticket.route.backend, 'dsh')
})

test('a report-type Ticket delivered by a read-only backend closes with its report', async () => {
  const { engine, ticket } = makeEngine({ ticket: { title: '代码 review：检查审批流改动', body: 'review 审批流' } })
  let recorded
  engine.evidence = { record: async (ticketId, round) => { recorded = { ticketId, round }; return round } }
  engine.readConfig = () => ({ exists: true, error: undefined, tokens: { octo: undefined, gitlab: undefined },
    config: { ...config, executor: { ...config.executor,
      workers: { dsh: {}, codex: {} },
      routing: { defaultBackend: 'codex' } } } })
  const calls = []
  const { deps, calls: fakeCalls } = fakeDeps({
    changedPaths: async () => [],
    runWorker: async options => { calls.push(options); return { sessionId: 'worker-dsh', text: '没有发现阻塞问题', timedOut: false,
      toolCalls: [] } },
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps })
  assert.equal(run.route.workType, 'review')
  assert.equal(run.route.bot, 'read-only')
  assert.equal(run.route.deliverable, 'report')
  // The routed default is codex, but the default Bot `generalist` runs on dsh; the read-only profile still applies.
  assert.equal(run.botId, 'generalist')
  assert.equal(run.worker.backend, 'dsh')
  // A report route must use the same read-only tool boundary regardless of the selected Bot.
  assert.equal(calls[0].readOnly, true)
  assert.doesNotMatch(calls[0].task, /READ-ONLY RUN/)
  assert.deepEqual(run.deliverableCheck, { deliverable: 'report', ok: true, changedPaths: 0 })
  assert.equal(run.status, 'closed')
  assert.equal(ticket.status, 'closed')
  assert.equal(ticket.links.report.text, '没有发现阻塞问题')
  assert.equal(ticket.links.report.backend, 'dsh')
  // No gates, commit or push for a report-only delivery.
  assert.equal(fakeCalls.commands.length, 0)
  assert.equal(fakeCalls.commits.length, 0)
  assert.equal(fakeCalls.pushes.length, 0)
  // AC-08: a report is a delivery too — the evidence pack keeps the worker summary even without a code diff.
  assert.equal(recorded.ticketId, ticket.id)
  assert.equal(recorded.round.runId, run.id)
  assert.equal(recorded.round.workerSummary, '没有发现阻塞问题')
  assert.deepEqual(recorded.round.gates, [])
})


test('a bot that declares deliverable=report turns a fix-shaped Ticket into a closed report run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-executor-bot-deliverable-'))
  try {
    // The tester Bot pins its deliverable: acceptance wording (修复/新增) must not turn it into a code change.
    await writeFile(join(dir, 'worker-bots.json'), JSON.stringify({ version: 3, bots: [{
      id: 'tester', name: '测试者', backend: 'dsh', deliverable: 'report',
      prompt: { role: '真实用户操作 UAT，只记录问题。' },
    }] }))
    const { engine, ticket } = makeEngine({ ticket: { title: '应收发票新增并提交审批',
      body: '新增应收发票，保存后提交审批，记录发现的问题' } })
    engine.stateDir = dir
    const calls = []
    const { deps, calls: fakeCalls } = fakeDeps({
      changedPaths: async () => [],
      runWorker: async options => { calls.push(options); return { sessionId: 'worker-dsh', text: '发现 2 个问题',
        timedOut: false, toolCalls: [] } },
    })
    const run = await executeTicket({ ctx: { ...hostCtx(), stateDir: dir }, engine, ticketId: ticket.id,
      dryRun: true, bot: 'tester', deps })
    assert.equal(run.botId, 'tester')
    assert.equal(run.route.deliverable, 'report')
    assert.equal(run.route.bot, 'read-only')
    assert.equal(run.route.workType, 'analysis')
    assert.equal(run.route.reason.code, 'manual')
    assert.equal(calls[0].readOnly, true)
    assert.equal(run.deliverableCheck.deliverable, 'report')
    assert.equal(run.status, 'closed')
    assert.equal(ticket.status, 'closed')
    assert.equal(ticket.links.report.text, '发现 2 个问题')
    assert.equal(fakeCalls.commands.length, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a persisted manual deliverable changes the executed route without bypassing capability checks', async () => {
  const { engine, ticket } = makeEngine({ ticket: { title: '修复网页登录失败并补测试',
    body: '修复网页登录失败并补测试', routeSelection: { deliverable: 'report' } } })
  const calls = []
  const { deps } = fakeDeps({
    changedPaths: async () => [],
    runWorker: async options => { calls.push(options); return { sessionId: 'worker-dsh', text: '分析结论：会话过期',
      timedOut: false, toolCalls: [] } },
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps })
  assert.equal(run.route.deliverable, 'report')
  assert.equal(run.route.bot, 'read-only')
  assert.equal(run.route.mode, 'manual')
  assert.equal(run.route.workType, 'analysis')
  assert.equal(calls[0].readOnly, true)
  assert.equal(run.deliverableCheck.ok, true)
  assert.equal(run.status, 'closed')
  assert.equal(ticket.links.report.text, '分析结论：会话过期')
})

// 1.5.32: the deliverable contract is enforced by the executor, not by the worker's tool set. A run that breaks it
// stops here — no commit, no push, and no silent re-classification into another kind of delivery.
test('a report run that changes the worktree stops as a deliverable violation instead of being delivered', async () => {
  const { engine, ticket } = makeEngine({ ticket: { title: '代码 review：检查审批流改动', body: 'review 审批流',
    routeSelection: { deliverable: 'report' } } })
  const { deps, calls } = fakeDeps({
    changedPaths: async () => ['README.md', 'src/a.js'],
    runWorker: async () => ({ sessionId: 'w', timedOut: false, text: '结论：没问题', toolCalls: [] }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps })
  assert.equal(run.status, 'failed')
  assert.equal(run.stopReason, 'deliverable_violation')
  assert.match(run.error, /must not change the worktree/)
  assert.deepEqual(run.deliverableCheck, { deliverable: 'report', ok: false, code: 'deliverable_violation',
    changedPaths: 2 })
  // Nothing was committed, pushed or reported: the operator decides, not the executor.
  assert.equal(calls.commits.length, 0)
  assert.equal(calls.pushes.length, 0)
  assert.equal(ticket.links?.report, undefined)
})

test('a report run with no text stops instead of closing an empty report', async () => {
  const { engine, ticket } = makeEngine({ ticket: { title: '分析登录失败', body: '只分析原因' } })
  const { deps } = fakeDeps({
    changedPaths: async () => [],
    runWorker: async () => ({ sessionId: 'w', timedOut: false, text: '   ', toolCalls: [] }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps })
  assert.equal(run.stopReason, 'empty_report')
  assert.equal(run.status, 'failed')
})

// 1.5.34: judgment looks at the artifact only. What the worker did on the way there is none of the executor's
// business — a report that used only read tools is still a valid document, and a UAT report is not proven by `bash`.
test('the deliverable verdict ignores which tools the worker used', async () => {
  for (const toolCalls of [[], ['read', 'grep'], ['bash'], ['mcp__ego-browser__click']]) {
    const { engine, ticket } = makeEngine({ ticket: { title: 'UAT 验收：应收发票',
      body: '登录 UAT，分析新建发票、保存草稿、提交审批时遇到的问题', routeSelection: { deliverable: 'report' } } })
    const { deps, calls } = fakeDeps({
      changedPaths: async () => [],
      runWorker: async () => ({ sessionId: 'w', timedOut: false, text: '发现 2 个问题：…', toolCalls }),
    })
    const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps })
    assert.equal(run.status, 'closed', `toolCalls=${toolCalls.join(',')}`)
    assert.deepEqual(run.deliverableCheck, { deliverable: 'report', ok: true, changedPaths: 0 })
    assert.equal(run.route.deliverable, 'report')
    assert.equal('requiresExecution' in run.route, false)
    assert.equal(calls.commands.length, 0)
  }
})

// Staged execution is gone: a report route simply runs the worker.

test('a manual backend override is recorded on the route while the dispatched Bot decides the executor', async () => {
  const { engine, ticket } = makeEngine({ ticket: { title: '修复：保存校验', body: '修复' } })
  engine.readConfig = () => ({ exists: true, error: undefined, tokens: { octo: undefined, gitlab: undefined },
    config: { ...config, executor: { ...config.executor,
      workers: { dsh: {}, codex: {}, claude: {} },
      routing: { defaultBackend: 'dsh' } } } })
  const cliCalls = []
  const workerCalls = []
  const { deps } = fakeDeps({
    runWorker: async options => { workerCalls.push(options); return { sessionId: 'worker-dsh', text: 'implemented', timedOut: false,
      toolCalls: [] } },
    runCliWorker: async options => { cliCalls.push(options); return { sessionId: 'worker-cli', text: 'implemented', timedOut: false,
      toolCalls: [], backend: options.backend } },
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, backend: 'claude', deps })
  assert.equal(run.route.mode, 'manual')
  assert.deepEqual(run.route.reason, { code: 'manual' })
  // The override is recorded as a manual route decision; the Bot's own backend is still what executes, so
  // `route.backend` names the backend that ran (§2.5).
  assert.equal(run.route.backend, 'dsh')
  assert.equal(run.botId, 'generalist')
  assert.equal(run.worker.backend, 'dsh')
  assert.equal(workerCalls.length, 1)
  assert.equal(cliCalls.length, 0)
})

// Staged execution is gone: these tests covered assess→plan→implement→gates→review, stage bots and workflow resume.

// AC-02/03: a queued Ticket stops before any worker starts, and a stop that lands while the worker runs is honoured at
// the next boundary — no gate, commit, push or MR after it.
test('a queued Ticket with a stop request ends without starting a worker', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'queued', stopRequested: { at: new Date().toISOString() } } })
  const calls = []
  const { deps } = fakeDeps({
    runWorker: async options => { calls.push(options); return { sessionId: 'worker-dsh', text: 'x', timedOut: false, toolCalls: [] } },
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps })
  assert.equal(run.status, 'stopped')
  assert.equal(run.stopReason, 'stopped')
  assert.equal(calls.length, 0)
  assert.equal(ticket.status, 'ready')
  // The request is confirmed once the run really ended; the marker is cleared so the next run is not aborted.
  assert.equal(Boolean(ticket.stopRequested), false)
  assert.ok(ticket.stop?.confirmedAt)
  assert.equal(run.worktree, undefined)
})

test('a stop requested during the worker is honoured before gates', async () => {
  const { engine, ticket } = makeEngine()
  const gateCalls = []
  const { deps } = fakeDeps({
    changedPaths: async () => ['demo/one/File.java'],
    runWorker: async () => {
      engine.state.tickets[ticket.id].stopRequested = { at: new Date().toISOString() }
      return { sessionId: 'worker-dsh', text: 'done', timedOut: false, toolCalls: [] }
    },
    runCommand: async command => { gateCalls.push(command); return { exitCode: 0, stdout: '', stderr: '' } },
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps })
  assert.equal(run.status, 'stopped')
  assert.equal(run.stopReason, 'stopped')
  assert.deepEqual(gateCalls, [])
  assert.equal(run.gates, undefined)
  assert.equal(ticket.status, 'ready')
  assert.equal(ticket.links.branch, run.branch)
  assert.equal(ticket.links.worktree, run.worktree)
})

// N6: a stop that kills the dependency bootstrap used to return before recording the step's terminal state, so the run
// record kept it as `running` and every reader (UI, resume, dashboard) believed the install was still going.
test('a stop during the pnpm bootstrap closes its step instead of leaving it running', async () => {
  const { engine, ticket } = makeEngine()
  const commands = []
  const { deps } = fakeDeps({
    runCommand: async command => {
      commands.push(command)
      return { exitCode: 130, aborted: true, timedOut: false, durationMs: 3, output: '' }
    },
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps })
  assert.equal(run.status, 'stopped')
  assert.equal(run.stopReason, 'stopped')
  assert.deepEqual(commands, ['pnpm install --frozen-lockfile'])
  const boot = (run.steps ?? []).filter(step => step.name === 'bootstrap:pnpm').at(-1)
  assert.equal(boot?.state, 'stopped')
  assert.equal(boot?.aborted, true)
  // The run keeps going to its stop record afterwards; the bootstrap step is not the latest word either.
  assert.equal((run.steps ?? []).at(-1)?.name, 'stop')
})

test('manual verification confirms a GitHub PR behind a /pull/new/ link and exits waiting', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'pushed', repoId: 'ebs',
    links: { branch: 'feature/tkt_test', commit: 'abc123',
      mergeRequest: { webUrl: 'https://github.com/owner/repo/pull/new/feature/tkt_test', created: false } } } })
  const githubRepo = { ...manualRepo, gitlab: { ...manualRepo.gitlab, baseUrl: 'https://github.com', project: 'owner/repo' } }
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [githubRepo], defaultRepo: 'ebs' },
    tokens: { repoTokens: { ebs: 'gh-token' } }, error: undefined })
  const result = await verifyTicket({ engine, ticketId: ticket.id, deps: {
    checkMerged: async () => ({ merged: false, error: 'not merged' }),
    createGithubClient: () => ({ listPullRequests: async () => [
      { iid: 7, state: 'opened', webUrl: 'https://github.com/owner/repo/pull/7', title: 'fix', sha: 'abc123' }] }),
  } })
  assert.equal(result.status, 'mr-open')
  assert.equal(ticket.links.mergeRequest.iid, 7)
  assert.equal(ticket.links.mergeRequest.state, 'opened')
  assert.equal(ticket.links.mergeRequest.pending, false)
})

test('reconcileTicketFromGitlab reads GitHub PRs only with that repository token', async () => {
  const ticket = { id: 'tkt_gh', title: 'GitHub 孤儿', status: 'failed', repoId: 'gh',
    links: { branch: 'feature/tkt_gh' } }
  const ghRepo = { ...manualRepo, id: 'gh', repo: '/tmp/gh',
    gitlab: { ...manualRepo.gitlab, baseUrl: 'https://github.com', project: 'owner/repo' } }
  const engine = {
    readConfig: () => ({ exists: true, config: { ...config, repos: [ghRepo], defaultRepo: 'gh' },
      tokens: { repoTokens: {} }, error: undefined }),
    state: { tickets: { [ticket.id]: ticket },
      atomic: async (mutate) => mutate({ tickets: { [ticket.id]: ticket } }) },
  }
  let queried
  const deps = { createGithubClient: () => ({ listPullRequests: async options => {
    queried = options
    return [{ iid: 42, state: 'opened', webUrl: 'https://github.com/owner/repo/pull/42' }]
  } }) }
  assert.equal((await reconcileTicketFromGitlab({ engine, ticketId: ticket.id, deps })).skipped, 'no-token')
  assert.equal(queried, undefined)
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [ghRepo], defaultRepo: 'gh' },
    tokens: { repoTokens: { gh: 'gh-token' } }, error: undefined })
  const result = await reconcileTicketFromGitlab({ engine, ticketId: ticket.id, deps })
  assert.deepEqual(queried, { sourceBranch: 'feature/tkt_gh', state: 'all' })
  assert.equal(result.status, 'mr-open')
  assert.equal(result.ticket.links.mergeRequest.iid, 42)
  assert.equal(result.ticket.links.mergeRequest.mode, 'api')
})

test('manual verify confirms a GitHub PR behind a /pull/new/ link', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'mr-open',
    links: { commit: 'deadbeef', branch: 'feature/tkt_test',
      mergeRequest: { webUrl: 'https://github.com/owner/repo/pull/new/feature/tkt_test', mode: 'push', pending: true } } } })
  const ghRepo = { ...manualRepo, verifyMode: 'manual',
    gitlab: { ...manualRepo.gitlab, baseUrl: 'https://github.com', project: 'owner/repo' } }
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [ghRepo], defaultRepo: 'ebs' },
    tokens: { repoTokens: {} }, error: undefined })
  const deps = {
    git: async () => { throw new Error('offline') },
    createGithubClient: () => ({ listPullRequests: async () => [
      { iid: 7, state: 'opened', webUrl: 'https://github.com/owner/repo/pull/7', title: 'Superagent: x' }] }),
  }
  const result = await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.equal(result.verification.mergeRequestState, 'opened')
  assert.equal(ticket.links.mergeRequest.iid, 7)
  assert.equal(ticket.links.mergeRequest.pending, false)
  assert.equal(ticket.status, 'mr-open')
})

test('allowMerge merges the delivered commit of a plain GitHub-repository ticket during verify', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'mr-open',
    links: { commit: 'deadbeef', branch: 'feature/tkt_test', mergeRequest: { iid: 7, webUrl: 'https://github.com/owner/repo/pull/7' } } } })
  const ghRepo = { ...manualRepo, verifyMode: 'manual',
    gitlab: { ...manualRepo.gitlab, baseUrl: 'https://github.com', project: 'owner/repo' } }
  engine.readConfig = () => ({ exists: true,
    config: { ...config, repos: [ghRepo], defaultRepo: 'ebs', executor: { ...config.executor, allowMerge: true } },
    tokens: { repoTokens: {} }, error: undefined })
  const merged = []
  const deps = {
    git: async () => { throw new Error('offline') },
    checksPass: async () => ({ ready: true }),
    createGithubClient: () => ({
      listPullRequests: async () => [{ iid: 7, state: 'opened', webUrl: 'https://github.com/owner/repo/pull/7',
        sha: 'deadbeef', title: 'Superagent: x' }],
      mergePullRequest: async (number, options) => { merged.push([number, options]); return { merged: true, sha: 'deadbeef' } },
    }),
  }
  const result = await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.deepEqual(merged, [[7, { sha: 'deadbeef' }]])
  assert.equal(result.status, 'merged')
  assert.equal(ticket.status, 'merged')
  assert.equal(ticket.links.autoMerge.state, 'merged')
  assert.equal(ticket.links.mergeRequest.state, 'merged')
})

test('a protected GitHub PR keeps the ticket mr-open and records the refused auto-merge', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'mr-open',
    links: { commit: 'deadbeef', branch: 'feature/tkt_test', mergeRequest: { iid: 7, webUrl: 'https://github.com/owner/repo/pull/7' } } } })
  const ghRepo = { ...manualRepo, verifyMode: 'manual',
    gitlab: { ...manualRepo.gitlab, baseUrl: 'https://github.com', project: 'owner/repo' } }
  engine.readConfig = () => ({ exists: true,
    config: { ...config, repos: [ghRepo], defaultRepo: 'ebs', executor: { ...config.executor, allowMerge: true } },
    tokens: { repoTokens: {} }, error: undefined })
  const deps = {
    git: async () => { throw new Error('offline') },
    checksPass: async () => ({ ready: true }),
    createGithubClient: () => ({
      listPullRequests: async () => [{ iid: 7, state: 'opened', webUrl: 'https://github.com/owner/repo/pull/7',
        sha: 'deadbeef', title: 'Superagent: x' }],
      mergePullRequest: async () => { throw new Error('Pull Request is not mergeable') },
    }),
  }
  const result = await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.equal(result.status, 'mr-open')
  assert.equal(ticket.links.autoMerge.state, 'failed')
  assert.match(ticket.links.autoMerge.error, /not mergeable/)
})

test('a conflicting GitHub auto-merge parks the ticket in merge-blocked for the repair pass', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'mr-open',
    links: { commit: 'deadbeef', branch: 'feature/tkt_test', mergeRequest: { iid: 7, webUrl: 'https://github.com/owner/repo/pull/7' } } } })
  const ghRepo = { ...manualRepo, verifyMode: 'manual',
    gitlab: { ...manualRepo.gitlab, baseUrl: 'https://github.com', project: 'owner/repo' } }
  engine.readConfig = () => ({ exists: true,
    config: { ...config, repos: [ghRepo], defaultRepo: 'ebs', executor: { ...config.executor, allowMerge: true } },
    tokens: { repoTokens: {} }, error: undefined })
  const deps = {
    git: async () => { throw new Error('offline') },
    checksPass: async () => ({ ready: true }),
    createGithubClient: () => ({
      listPullRequests: async () => [{ iid: 7, state: 'opened', webUrl: 'https://github.com/owner/repo/pull/7',
        sha: 'deadbeef', title: 'Superagent: x' }],
      mergePullRequest: async () => { throw new Error('405: Pull Request has merge conflicts') },
    }),
  }
  const result = await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.equal(result.status, 'merge-blocked')
  assert.equal(ticket.links.autoMerge.state, 'failed')
  assert.equal(ticket.links.autoMerge.reason, 'conflict')
})

test('CI still running keeps the GitHub auto-merge pending instead of merging', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'mr-open',
    links: { commit: 'deadbeef', branch: 'feature/tkt_test', mergeRequest: { iid: 7, webUrl: 'https://github.com/owner/repo/pull/7' } } } })
  const ghRepo = { ...manualRepo, verifyMode: 'manual',
    gitlab: { ...manualRepo.gitlab, baseUrl: 'https://github.com', project: 'owner/repo' } }
  engine.readConfig = () => ({ exists: true,
    config: { ...config, repos: [ghRepo], defaultRepo: 'ebs', executor: { ...config.executor, allowMerge: true } },
    tokens: { repoTokens: {} }, error: undefined })
  const merged = []
  const deps = {
    git: async () => { throw new Error('offline') },
    checksPass: async () => ({ ready: false, reason: '必需检查未通过：失败 无；等待 test；缺失 无' }),
    createGithubClient: () => ({
      listPullRequests: async () => [{ iid: 7, state: 'opened', webUrl: 'https://github.com/owner/repo/pull/7',
        sha: 'deadbeef', title: 'Superagent: x' }],
      mergePullRequest: async () => { merged.push(7); return { merged: true } },
    }),
  }
  const result = await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.deepEqual(merged, [])
  assert.equal(result.status, 'mr-open')
  assert.equal(ticket.links.autoMerge.state, 'pending')
  assert.match(ticket.links.autoMerge.reason, /等待 test/)
})

test('a PR closed without merging blocks the auto-merge and records why', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'mr-open',
    links: { commit: 'deadbeef', branch: 'feature/tkt_test', mergeRequest: { iid: 7, webUrl: 'https://github.com/owner/repo/pull/7' } } } })
  const ghRepo = { ...manualRepo, verifyMode: 'manual',
    gitlab: { ...manualRepo.gitlab, baseUrl: 'https://github.com', project: 'owner/repo' } }
  engine.readConfig = () => ({ exists: true,
    config: { ...config, repos: [ghRepo], defaultRepo: 'ebs', executor: { ...config.executor, allowMerge: true } },
    tokens: { repoTokens: {} }, error: undefined })
  const deps = {
    git: async () => { throw new Error('offline') },
    createGithubClient: () => ({
      listPullRequests: async () => [{ iid: 7, state: 'closed', webUrl: 'https://github.com/owner/repo/pull/7',
        sha: 'deadbeef', title: 'Superagent: x' }],
    }),
  }
  const result = await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.equal(result.status, 'closed')
  assert.equal(ticket.links.autoMerge.state, 'blocked')
  assert.equal(ticket.links.autoMerge.reason, 'policy')
})

test('a conflicting GitHub PR records autoMerge.reason=conflict', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'mr-open',
    links: { commit: 'deadbeef', branch: 'feature/tkt_test', mergeRequest: { iid: 7, webUrl: 'https://github.com/owner/repo/pull/7' } } } })
  const ghRepo = { ...manualRepo, verifyMode: 'manual',
    gitlab: { ...manualRepo.gitlab, baseUrl: 'https://github.com', project: 'owner/repo' } }
  engine.readConfig = () => ({ exists: true,
    config: { ...config, repos: [ghRepo], defaultRepo: 'ebs', executor: { ...config.executor, allowMerge: true } },
    tokens: { repoTokens: {} }, error: undefined })
  const deps = {
    git: async () => { throw new Error('offline') },
    checksPass: async () => ({ ready: true }),
    createGithubClient: () => ({
      listPullRequests: async () => [{ iid: 7, state: 'opened', webUrl: 'https://github.com/owner/repo/pull/7',
        sha: 'deadbeef', title: 'Superagent: x' }],
      mergePullRequest: async () => { throw new Error('GitHub 405: Pull Request has merge conflicts') },
    }),
  }
  await verifyTicket({ engine, ticketId: ticket.id, deps })
  assert.equal(ticket.links.autoMerge.state, 'failed')
  assert.equal(ticket.links.autoMerge.reason, 'conflict')
})

test('runCommand aborts a running command on its signal', async () => {
  const controller = new AbortController()
  const started = Date.now()
  const pending = runCommand('sleep 5', { cwd: process.cwd(), signal: controller.signal })
  setTimeout(() => controller.abort(), 40)
  const result = await pending
  assert.equal(result.aborted, true)
  assert.equal(result.exitCode, 130)
  assert.ok(Date.now() - started < 3000)
  const pre = await runCommand('echo never', { cwd: process.cwd(), signal: AbortSignal.abort() })
  assert.equal(pre.aborted, true)
})

test('unconfirmed worker exit keeps the original Run and prevents a new start', async () => {
  const { engine, ticket } = makeEngine()
  let starts = 0
  const fake = fakeDeps({ runWorker: async () => {
    starts += 1
    return { sessionId: 'worker-original', exitConfirmed: false, timedOut: false, error: 'stopped', text: '', toolCalls: [] }
  } })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, deps: fake.deps })
  assert.equal(run.status, 'interrupted')
  assert.equal(run.interruption.canResume, false)
  assert.equal(run.stoppedAt, undefined)
  const result = await resumeInterruptedTicket({ engine, ticketId: ticket.id, expectedRunId: run.id, deps: fake.deps })
  assert.match(result.invalid, /退出情况待核对/)
  assert.equal(engine.state.tickets[ticket.id].runId, run.id)
  assert.equal(starts, 1)
})

test('D-13 未知退出收口：真实执行器留下未确认退出后，Legacy 空 runId 现场仍禁止重试，核对后才可运行', async () => {
  const { engine, ticket } = makeEngine()
  let starts = 0
  const fake = fakeDeps({
    runWorker: async () => {
      starts += 1
      if (starts === 1) {
        return { sessionId: 'worker-original', exitConfirmed: false, timedOut: false, text: '', toolCalls: [] }
      }
      return { sessionId: 'worker-confirmed', exitConfirmed: true, timedOut: false, text: 'done', toolCalls: ['edit'] }
    },
  })
  const first = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(first.status, 'interrupted')
  assert.equal(first.exitConfirmed, false)
  const live = engine.state.tickets[ticket.id]
  // Legacy现场：Run 已真实产生并留下 Worker Session，但 Ticket 的旧字段为空且停止被确认成 queued。
  live.runId = null
  live.status = 'ready'
  live.stop = { mode: 'queued', confirmedAt: new Date().toISOString(), runId: null }
  live.links = { ...(live.links ?? {}), runChecks: undefined }
  await assert.rejects(
    () => executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps }),
    error => error.code === 'run_exit_unverified')
  assert.equal(starts, 1, 'the original Worker Session occupancy blocks retry')
  assert.equal(live.runId, null, 'refused retry does not rewrite the legacy Ticket to a new Run')

  live.links.runChecks = { [first.id]: { by: 'operator', reason: '确认原 worker 退出', at: new Date().toISOString() } }
  const second = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(second.status, 'dry-run')
  assert.notEqual(second.id, first.id)
  assert.equal(starts, 2)
  assert.equal(engine.state.tickets[ticket.id].runId, second.id)
})

test('a stop during the worker aborts the worker signal before gates', async () => {
  const { engine, ticket } = makeEngine()
  let aborted = false
  const gateCalls = []
  const { deps } = fakeDeps({
    stopPollMs: 20,
    runWorker: async options => {
      assert.ok(options.signal, 'worker receives the run abort signal')
      options.signal.addEventListener('abort', () => { aborted = true })
      engine.state.tickets[ticket.id].stopRequested = { at: new Date().toISOString() }
      await new Promise(resolve => setTimeout(resolve, 120))
      return { sessionId: 'worker-dsh', text: 'done', timedOut: false, toolCalls: [] }
    },
    runCommand: async command => { gateCalls.push(command); return { exitCode: 0, stdout: '', stderr: '' } },
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps })
  assert.equal(aborted, true)
  assert.equal(run.status, 'stopped')
  assert.deepEqual(gateCalls, [])
  assert.equal(ticket.stopRequested, undefined)
})

test('a stop after the push keeps the pushed evidence and skips the MR step', async () => {
  const { engine, ticket } = makeEngine()
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [manualRepo], defaultRepo: 'ebs' },
    tokens: { repoTokens: { ebs: 'tok' } }, error: undefined })
  let creates = 0
  const { deps } = fakeDeps({
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 1, output: '待部署对象 ok' }),
    pushBranch: async () => {
      engine.state.tickets[ticket.id].stopRequested = { at: new Date().toISOString() }
      return { pushed: true, branch: 'feature/tkt_test', sha: 'deadbeef' }
    },
    createGitlabClient: () => ({ createMergeRequest: async () => { creates += 1; throw new Error('must not open an MR after stop') } }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps })
  assert.equal(creates, 0)
  assert.equal(run.status, 'pushed')
  assert.equal(ticket.status, 'pushed')
  assert.equal(ticket.links.push.sha, 'deadbeef')
  assert.equal(ticket.links.mergeRequest?.iid, undefined)
  assert.equal(run.steps.find(step => step.name === 'merge-request')?.state, 'skipped')
  assert.ok(ticket.stop?.confirmedAt)
  assert.equal(engine.state.tickets[ticket.id].stopRequested, undefined)
  assert.ok(engine.state.tickets[ticket.id].stop?.confirmedAt)
})

test('a stop that lands while the MR is being opened confirms after the delivery', async () => {
  const { engine, ticket } = makeEngine()
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [manualRepo], defaultRepo: 'ebs' },
    tokens: { repoTokens: { ebs: 'tok' } }, error: undefined })
  const { deps } = fakeDeps({
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 1, output: '待部署对象 ok' }),
    createGitlabClient: () => ({
      listMergeRequests: async () => [],
      createMergeRequest: async () => {
        // The operator hits stop while the create is in flight; the MR still lands, and the stop must be confirmed on
        // the authoritative entry once the delivery finishes (AC-03 completion/stop race).
        void engine.requestStop(ticket.id, { by: 'tester' })
        return { iid: 12, webUrl: 'https://example/mr/12', state: 'opened' }
      },
    }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps })
  assert.equal(run.status, 'mr-open')
  assert.equal(ticket.links.mergeRequest.iid, 12)
  assert.equal(run.steps.find(step => step.name === 'merge-request')?.state, 'ok')
  assert.ok(ticket.stop?.confirmedAt)
  assert.equal(engine.state.tickets[ticket.id].stopRequested, undefined)
  assert.ok(engine.state.tickets[ticket.id].stop?.confirmedAt)
})

test('a gate run executes in its configured subdirectory of the worktree', async () => {
  const { engine, ticket } = makeEngine()
  const repo = { ...manualRepo, gates: [{ name: 'lint', command: 'lint-it', cwd: 'sub' }] }
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [repo], defaultRepo: 'ebs' },
    tokens: { repoTokens: { ebs: 'tok' } }, error: undefined })
  const seen = []
  const fake = fakeDeps({ runCommand: async (command, options) => {
    seen.push({ command, options })
    return { exitCode: 0, timedOut: false, durationMs: 1, output: 'ok' }
  } })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.status, 'dry-run')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].options.cwd, '/tmp/wt/tkt_test/sub')
})

test('a symlinked gate directory cannot escape the worktree', async () => {
  const base = await mkdtemp(join(tmpdir(), 'sa-gate-'))
  const outside = await mkdtemp(join(tmpdir(), 'sa-outside-'))
  try {
    const root = join(base, 'wt')
    await mkdir(root)
    await symlink(outside, join(root, 'escape'))
    const { engine, ticket } = makeEngine()
    const repo = { ...manualRepo, gates: [{ name: 'evil', command: 'true', cwd: 'escape' }] }
    engine.readConfig = () => ({ exists: true, config: { ...config, repos: [repo], defaultRepo: 'ebs' },
      tokens: { repoTokens: { ebs: 'tok' } }, error: undefined })
    let commands = 0
    const fake = fakeDeps({
      prepareWorktree: async () => ({ path: root, branch: 'feature/tkt_test', baseFound: true, baseSha: 'abc123',
        reused: false }),
      runCommand: async () => { commands += 1; return { exitCode: 0, timedOut: false, durationMs: 1, output: 'ok' } },
    })
    const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
    assert.equal(run.status, 'failed')
    assert.equal(run.errorCode, 'invalid_gate_cwd')
    assert.equal(commands, 0)
  } finally {
    await rm(base, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('a resumed delivery reuses the pushed HEAD and adopts the existing MR instead of retrying both', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'ready',
    links: { branch: 'feature/tkt_test', commit: 'deadbeef',
      push: { sha: 'deadbeef', branch: 'feature/tkt_test', at: '2026-11-01T00:00:00.000Z', mode: 'api' } } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [manualRepo], defaultRepo: 'ebs' },
    tokens: { repoTokens: { ebs: 'tok' } }, error: undefined })
  let pushes = 0
  let creates = 0
  const fake = fakeDeps({
    hasChanges: async () => false,
    headSha: async () => 'deadbeef',
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 2, output: '待部署对象 ok' }),
    pushBranch: async () => { pushes += 1; return { pushed: true, sha: 'deadbeef' } },
    createGitlabClient: () => ({
      listMergeRequests: async () => [{ iid: 9, state: 'opened', webUrl: 'https://gitlab.example/mr/9' }],
      createMergeRequest: async () => { creates += 1; throw new Error('should adopt, not create') },
    }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(pushes, 0)
  assert.equal(creates, 0)
  assert.equal(run.push.reused, true)
  assert.equal(ticket.links.mergeRequest.iid, 9)
  assert.equal(run.status, 'mr-open')
})

test('a push whose response is lost is reconciled from the remote SHA instead of re-pushed', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'ready' } })
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [manualRepo], defaultRepo: 'ebs' },
    tokens: { repoTokens: { ebs: 'tok' } }, error: undefined })
  let pushes = 0
  let creates = 0
  const fake = fakeDeps({
    headSha: async () => 'f00d',
    commitAll: async () => ({ sha: 'f00d', subject: 'fix: x' }),
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 2, output: '待部署对象 ok' }),
    pushBranch: async () => { pushes += 1; throw new Error('socket hang up') },
    remoteBranchSha: async () => ({ checked: true, exists: true, sha: 'f00d' }),
    createGitlabClient: () => ({
      listMergeRequests: async () => [],
      createMergeRequest: async () => { creates += 1; return { iid: 5, webUrl: 'https://gitlab.example/mr/5' } },
    }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(pushes, 1, JSON.stringify({ error: run.error, status: run.status, stop: run.stopReason }))
  assert.equal(creates, 1)
  assert.equal(run.push.reconciled, true)
  assert.equal(ticket.links.push.sha, 'f00d')
  assert.equal(ticket.links.pushRequest, undefined)
})

test('an unreadable remote keeps the push unknown and does not retry blindly', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'ready' } })
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [manualRepo], defaultRepo: 'ebs' },
    tokens: { repoTokens: { ebs: 'tok' } }, error: undefined })
  let pushes = 0
  const fake = fakeDeps({
    headSha: async () => 'f00d',
    commitAll: async () => ({ sha: 'f00d', subject: 'fix: x' }),
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 2, output: '待部署对象 ok' }),
    pushBranch: async () => { pushes += 1; throw new Error('connection reset') },
    remoteBranchSha: async () => ({ checked: false }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(pushes, 1)
  assert.equal(run.status, 'failed')
  assert.equal(run.errorCode, 'push_failed')
  assert.match(run.error, /unknown/)
  assert.equal(ticket.links.pushRequest.state, 'unknown')
  assert.equal(ticket.links.push, undefined)
})

test('a push request left by an interrupted run is reconciled before the delivery retries', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'ready',
    links: { branch: 'feature/tkt_test', pushRequest: { at: '2026-11-01T00:00:00.000Z', branch: 'feature/tkt_test',
      sha: 'deadbeef', mode: 'api', state: 'requested' } } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [manualRepo], defaultRepo: 'ebs' },
    tokens: { repoTokens: { ebs: 'tok' } }, error: undefined })
  let pushes = 0
  let creates = 0
  const fake = fakeDeps({
    hasChanges: async () => false,
    headSha: async () => 'deadbeef',
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 2, output: '待部署对象 ok' }),
    pushBranch: async () => { pushes += 1; return { pushed: true, sha: 'deadbeef' } },
    remoteBranchSha: async () => ({ checked: true, exists: true, sha: 'deadbeef' }),
    createGitlabClient: () => ({
      listMergeRequests: async () => [{ iid: 9, state: 'opened', webUrl: 'https://gitlab.example/mr/9' }],
      createMergeRequest: async () => { creates += 1; throw new Error('must adopt, not create') },
    }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(pushes, 0)
  assert.equal(creates, 0)
  assert.equal(run.status, 'mr-open')
  assert.equal(ticket.links.push.sha, 'deadbeef')
  assert.equal(ticket.links.pushRequest, undefined)
})

test('a push marked not-visible is still reconciled when the remote later has it', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'ready',
    links: { branch: 'feature/tkt_test', pushRequest: { at: '2026-11-01T00:00:00.000Z', branch: 'feature/tkt_test',
      sha: 'deadbeef', mode: 'api', state: 'not-visible' } } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [manualRepo], defaultRepo: 'ebs' },
    tokens: { repoTokens: { ebs: 'tok' } }, error: undefined })
  let pushes = 0
  const fake = fakeDeps({
    hasChanges: async () => false,
    headSha: async () => 'deadbeef',
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 2, output: '待部署对象 ok' }),
    pushBranch: async () => { pushes += 1; return { pushed: true, sha: 'deadbeef' } },
    remoteBranchSha: async () => ({ checked: true, exists: true, sha: 'deadbeef' }),
    createGitlabClient: () => ({
      listMergeRequests: async () => [{ iid: 9, state: 'opened', webUrl: 'https://gitlab.example/mr/9' }],
      createMergeRequest: async () => { throw new Error('must adopt, not create') },
    }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  // A later replication catch-up must not be mistaken for "absent": the same commit is not pushed twice.
  assert.equal(pushes, 0)
  assert.equal(run.status, 'mr-open')
  assert.equal(ticket.links.push.sha, 'deadbeef')
  assert.equal(ticket.links.pushRequest, undefined)
})

test('a leftover unknown push request is never retried blindly, even after repeated resumes', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'ready',
    links: { branch: 'feature/tkt_test', pushRequest: { at: '2026-11-01T00:00:00.000Z', branch: 'feature/tkt_test',
      sha: 'deadbeef', mode: 'api', state: 'unknown' } } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [manualRepo], defaultRepo: 'ebs' },
    tokens: { repoTokens: { ebs: 'tok' } }, error: undefined })
  let pushes = 0
  const fake = fakeDeps({
    hasChanges: async () => false,
    headSha: async () => 'deadbeef',
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 2, output: '待部署对象 ok' }),
    pushBranch: async () => { pushes += 1; throw new Error('must not retry') },
    remoteBranchSha: async () => ({ checked: false }),
  })
  const first = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  const second = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(pushes, 0)
  assert.equal(first.errorCode, 'push_failed')
  assert.equal(second.errorCode, 'push_failed')
  assert.match(second.error, /unknown/)
  assert.equal(ticket.links.pushRequest.state, 'unknown')
  assert.equal(ticket.links.push, undefined)
})

test('publishTicket reconciles a leftover push request instead of pushing again', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pub_recon', status: 'ready',
    links: { branch: 'feature/tkt_pub_recon', worktree: '/tmp/wt/tkt_pub_recon', mergeRequest: null,
      pushRequest: { at: '2026-11-01T00:00:00.000Z', branch: 'feature/tkt_pub_recon', sha: 'cafe', mode: 'api',
        state: 'requested' } } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  let pushes = 0
  const fake = fakeDeps({
    hasChanges: async () => false,
    headSha: async () => 'cafe',
    remoteBranchSha: async () => ({ checked: true, exists: true, sha: 'cafe' }),
    pushBranch: async () => { pushes += 1; return { pushed: true, branch: 'feature/tkt_pub_recon', sha: 'cafe' } },
  })
  const gitlab = fakeGitlab()
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, createGitlabClient: () => gitlab } })
  assert.equal(pushes, 0)
  assert.equal(run.status, 'ci-pending')
  assert.equal(ticket.links.push.sha, 'cafe')
  assert.equal(ticket.links.pushRequest, undefined)
})

test('a failed MR lookup keeps the pushed branch and refuses to create a duplicate', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'ready' } })
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [manualRepo], defaultRepo: 'ebs' },
    tokens: { repoTokens: { ebs: 'tok' } }, error: undefined })
  let creates = 0
  const fake = fakeDeps({
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 2, output: '待部署对象 ok' }),
    createGitlabClient: () => ({
      listMergeRequests: async () => { throw new Error('502 bad gateway') },
      createMergeRequest: async () => { creates += 1; throw new Error('must not create') },
    }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(creates, 0)
  assert.equal(run.status, 'pushed')
  assert.equal(run.errorCode, 'mr_failed')
  assert.equal(run.mergeRequestUnknown, true)
  assert.equal(ticket.status, 'pushed')
  assert.equal(ticket.links.mergeRequest.unverified, true)
  assert.equal(ticket.links.mergeRequest.pending, true)
})

// AC-04: a manual publish may hit an MR that a lost create response left on the remote. It must look the source branch
// up first and adopt it, never send a second create; an unverifiable lookup keeps "unknown" instead of failing or
// guessing that no MR exists.
test('publishTicket adopts an existing MR after a lost create response', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pub_lost', status: 'ready',
    links: { branch: 'feature/tkt_pub_lost', worktree: '/tmp/wt/tkt_pub_lost', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config,
    executor: { ...config.executor, enabled: true, allowPush: true } },
  tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  let creates = 0
  const fake = fakeDeps({
    hasChanges: async () => false,
    headSha: async () => 'cafe',
    createGitlabClient: () => ({
      listMergeRequests: async ({ state }) => state === 'all'
        ? [{ iid: 11, state: 'opened', webUrl: 'https://gitlab.example/mr/11', sha: 'cafe' }] : [],
      createMergeRequest: async () => { creates += 1; throw new Error('must adopt, not create') },
    }),
  })
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: fake.deps })
  assert.equal(creates, 0)
  assert.equal(run.status, 'ci-pending')
  assert.equal(ticket.links.mergeRequest.iid, 11)
  assert.equal(run.steps.find(step => step.name === 'merge-request')?.detail, 'adopted existing merge request')
})

test('publishTicket keeps the pushed branch and an unverified MR when the lookup fails', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pub_unknown', status: 'ready',
    links: { branch: 'feature/tkt_pub_unknown', worktree: '/tmp/wt/tkt_pub_unknown', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config,
    executor: { ...config.executor, enabled: true, allowPush: true } },
  tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  let creates = 0
  const fake = fakeDeps({
    hasChanges: async () => false,
    headSha: async () => 'cafe',
    createGitlabClient: () => ({
      listMergeRequests: async () => { throw new Error('502 bad gateway') },
      createMergeRequest: async () => { creates += 1; throw new Error('must not create') },
    }),
  })
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: fake.deps })
  assert.equal(creates, 0)
  assert.equal(run.status, 'pushed')
  assert.equal(run.mergeRequestUnknown, true)
  assert.equal(run.errorCode, 'mr_failed')
  assert.equal(ticket.status, 'pushed')
  assert.equal(ticket.links.mergeRequest.unverified, true)
  assert.equal(ticket.links.mergeRequest.pending, true)
})

test('a stop that lands while a manual publish opens the MR is confirmed after delivery', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pub_race', status: 'ready',
    links: { branch: 'feature/tkt_pub_race', worktree: '/tmp/wt/tkt_pub_race', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [manualRepo], defaultRepo: 'ebs' },
    tokens: { repoTokens: { ebs: 'tok' } }, error: undefined })
  let creates = 0
  const fake = fakeDeps({
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 1, output: '待部署对象 ok' }),
    hasChanges: async () => false,
    headSha: async () => 'cafe',
    createGitlabClient: () => ({
      listMergeRequests: async () => [],
      createMergeRequest: async () => {
        creates += 1
        void engine.requestStop(ticket.id, { by: 'tester' })
        return { iid: 13, webUrl: 'https://example/mr/13', state: 'opened' }
      },
    }),
  })
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: fake.deps })
  assert.equal(creates, 1)
  assert.equal(run.status, 'mr-open')
  assert.equal(ticket.links.mergeRequest.iid, 13)
  assert.ok(ticket.stop?.confirmedAt)
  assert.equal(engine.state.tickets[ticket.id].stopRequested, undefined)
  assert.ok(engine.state.tickets[ticket.id].stop?.confirmedAt)
})

// AC-10: the publish gate must validate the real path, exactly like the run-phase gate, or a directory symlink in the
// worktree runs the gate outside the repository.
test('a publish gate cannot escape the worktree through a symlink', async () => {
  const base = await mkdtemp(join(tmpdir(), 'sa-pub-gate-'))
  const outside = await mkdtemp(join(tmpdir(), 'sa-pub-outside-'))
  try {
    const root = join(base, 'wt')
    await mkdir(root)
    await symlink(outside, join(root, 'escape'))
    const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pub_gate', status: 'ready',
      links: { branch: 'feature/tkt_pub_gate', worktree: root, mergeRequest: null } } })
    const repo = { ...manualRepo, gates: [{ name: 'evil', command: 'true', cwd: 'escape' }] }
    engine.readConfig = () => ({ exists: true, config: { ...config, repos: [repo], defaultRepo: 'ebs',
      executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { repoTokens: { ebs: 'tok' } }, error: undefined })
    let commands = 0
    const fake = fakeDeps({
      runCommand: async () => { commands += 1; return { exitCode: 0, timedOut: false, durationMs: 1, output: 'ok' } },
    })
    const run = await publishTicket({ engine, ticketId: ticket.id, deps: fake.deps })
    assert.equal(run.status, 'failed')
    assert.equal(run.errorCode, 'gate_failed')
    assert.equal(commands, 0)
  } finally {
    await rm(base, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }

})

test('a ticket stopped while queued is not dispatched by an automatic run (AC-03)', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'ready' } })
  ticket.stop = { at: '2026-11-13T00:00:00.000Z', mode: 'queued', confirmedAt: '2026-11-13T00:00:00.000Z' }
  const { calls, deps } = fakeDeps()
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, trigger: 'auto', deps })
  assert.equal(run.status, 'skipped')
  assert.equal(run.stopReason, 'stop-requested')
  assert.equal(calls.commits.length, 0)
  assert.equal(calls.pushes.length, 0)
  assert.deepEqual(engine.state.tickets[ticket.id].stop, ticket.stop)
  // The operator starting over explicitly clears the marker and the run proceeds.
  const manual = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, trigger: 'manual', deps })
  assert.equal(manual.status, 'dry-run', manual.error)
  assert.equal(engine.state.tickets[ticket.id].stop, undefined)
})

test('a dismissed or closed ticket is never executed again by an automatic trigger (review P1)', async () => {
  for (const status of ['dismissed', 'closed']) {
    const { engine, ticket } = makeEngine({ ticket: { status } })
    const { calls, deps } = fakeDeps()
    // The scheduler refuses these too; the executor is the second gate, because a queued dispatch can outlive a
    // dismiss that landed between the heartbeat and the run.
    const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, trigger: 'heartbeat', deps })
    assert.equal(run.status, 'skipped', status)
    assert.equal(run.stopReason, 'ticket-finished', status)
    assert.equal(calls.commits.length, 0, status)
    assert.equal(calls.pushes.length, 0, status)
    // An explicit operator action (manual/resume/revise) may still re-run it.
    const manual = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, trigger: 'manual', deps })
    assert.equal(manual.status, 'dry-run', `${status}: ${manual.error}`)
  }
})

test('the repair budget defaults to 2 and honours the 0..6 contract shared with live.json (review P2)', async () => {
  const gates = gateScript({ mvnFailures: 0 })
  const { engine, ticket } = repairEngine({ maxRepairRounds: 6 })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true,
    deps: fakeDeps({ runWorker: scriptedWorkers([mainWorker]).runWorker, runCommand: gates.runCommand }).deps })
  // 6 is a legal live.json / bot budget value; the executor used to clamp it to 3.
  assert.equal(run.repair.max, 6)
  // An unset budget uses the shared default (2), not the old executor-only 1.
  const unset = repairEngine()
  const loaded = unset.engine.readConfig()
  delete loaded.config.executor.maxRepairRounds
  unset.engine.readConfig = () => loaded
  const plain = gateScript({ mvnFailures: 0 })
  const fallback = await executeTicket({ ctx: hostCtx(), engine: unset.engine, ticketId: unset.ticket.id, dryRun: true,
    deps: fakeDeps({ runWorker: scriptedWorkers([mainWorker]).runWorker, runCommand: plain.runCommand }).deps })
  assert.equal(fallback.repair.max, 2)
})

test('publishTicket refuses to start over a working run', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pubbusy', status: 'working' } })
  engine.readConfig = () => ({ exists: true,
    config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  await assert.rejects(() => publishTicket({ engine, ticketId: ticket.id }), /not publishable/)
})

test('publishTicket does not auto-repair a manual gate', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pubmanual', status: 'ready',
    links: { branch: 'feature/tkt_pubmanual', worktree: '/tmp/wt/tkt_pubmanual', mergeRequest: null } } })
  const cfg = deployRepoConfig()
  const gate = { ...cfg.repos[0].gates[0] }
  delete gate.onFail
  cfg.repos[0].gates = [gate]
  cfg.executor = { ...cfg.executor, maxRepairRounds: 1 }
  engine.readConfig = () => ({ exists: true, config: cfg, tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  let workers = 0
  const fake = fakeDeps({
    runCommand: async () => ({ exitCode: 1, timedOut: false, durationMs: 5, output: 'manual gate failed' }),
    runWorker: async () => { workers += 1; return { sessionId: 'w', timedOut: false, text: '', toolCalls: [] } },
  })
  const run = await publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } })
  assert.equal(workers, 0)
  assert.equal(run.repair.attempts, 0)
  assert.equal(run.status, 'failed')
  assert.equal(run.stopReason, 'gate_failed')
})

test('two mutating actions on one ticket collide on the in-flight claim', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pubrace', status: 'ready',
    links: { branch: 'feature/tkt_pubrace', worktree: '/tmp/wt/tkt_pubrace', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true,
    config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  let release
  const gate = new Promise(resolve => { release = resolve })
  let started
  const began = new Promise(resolve => { started = resolve })
  const fake = fakeDeps({ runCommand: async () => { started(); return gate } })
  const first = publishTicket({ engine, ticketId: ticket.id, deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } })
  await began
  // The claim now surfaces as a 409-worthy, localized error instead of a bare 500 English "already busy".
  const busy = await publishTicket({ engine, ticketId: ticket.id,
    deps: { ...fake.deps, createGitlabClient: () => fakeGitlab() } }).then(() => undefined, error => error)
  assert.equal(busy.code, 'ticket_busy')
  assert.equal(busy.httpStatus, 409)
  assert.match(busy.message, /正在发布 MR，请等这次操作结束再试/)
  release({ exitCode: 0, timedOut: false, durationMs: 5, output: '待部署对象 1 个' })
  const run = await first
  assert.equal(run.status, 'ci-pending')
})

test('adopting an already merged MR does not drag the ticket back to ci-pending', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'ready',
    links: { branch: 'feature/tkt_test', commit: 'deadbeef',
      push: { sha: 'deadbeef', branch: 'feature/tkt_test', at: '2026-11-01T00:00:00.000Z', mode: 'api' } } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, repos: [manualRepo], defaultRepo: 'ebs' },
    tokens: { repoTokens: { ebs: 'tok' } }, error: undefined })
  const fake = fakeDeps({
    hasChanges: async () => false,
    headSha: async () => 'deadbeef',
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 2, output: '待部署对象 ok' }),
    pushBranch: async () => ({ pushed: true, sha: 'deadbeef' }),
    createGitlabClient: () => ({
      listMergeRequests: async () => [{ iid: 9, state: 'merged', webUrl: 'https://gitlab.example/mr/9' }],
      createMergeRequest: async () => { throw new Error('must adopt, not create') },
    }),
  })
  await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(ticket.status, 'merged')
  assert.equal(ticket.links.mergeRequest.iid, 9)
})

// ---------------------------------------------------------------------------
// D2-02 / D2-05: the busy claim is a 409-worthy localized conflict, and a stopped engine ends its runs.
// ---------------------------------------------------------------------------

test('two runs of one Ticket collide on the claim with a localized 409 (D2-02)', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'queued' } })
  let release
  const gate = new Promise(resolve => { release = resolve })
  let began
  const started = new Promise(resolve => { began = resolve })
  const fake = fakeDeps({ prepareWorktree: async () => {
    began()
    await gate
    return { path: '/tmp/wt/tkt_test', branch: 'feature/tkt_test', baseFound: true, baseSha: 'abc123', reused: false }
  } })
  const first = executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  await started
  const busy = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
    .then(() => undefined, error => error)
  assert.equal(busy.name, 'TicketBusyError')
  assert.equal(busy.code, 'ticket_busy')
  assert.equal(busy.httpStatus, 409)
  assert.match(busy.message, /工单 tkt_test 正在执行，请等这次操作结束再试。/)
  release()
  const run = await first
  assert.equal(run.status, 'dry-run')
})

test('a disposed engine stops its in-flight run before delivery (D2-05)', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'queued' } })
  engine.disposed = true
  const fake = fakeDeps()
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(run.status, 'stopped')
  assert.equal(run.stopReason, 'stopped')
  // Nothing is delivered: no commit, no push, no gate output left behind as a "finished" run.
  assert.deepEqual(fake.calls.commits, [])
  assert.deepEqual(fake.calls.pushes, [])
  assert.equal(ticket.status, 'ready')
})

test('an executor bot supplies preset, model, effort and budget to the worker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-executor-bot-'))
  try {
    await writeFile(join(dir, 'worker-bots.json'), JSON.stringify({ version: 3, bots: [{
      // 1.5.0 §7.3: a bot only carries inputs — backend, preset, model, skills, prompt, budget. Tool denial is the
      // run context's, not the bot's.
      id: 'strict', name: '严格', backend: 'dsh', preset: 'creator',
      model: { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' },
      budget: { timeoutMs: 900_000, idleTimeoutMs: 120_000, maxRepairRounds: 4 },
    }] }))
    const { engine, ticket } = makeEngine()
    engine.stateDir = dir
    engine.readConfig = () => ({ exists: true, error: undefined, tokens: { octo: 'tok', gitlab: undefined },
      config: { ...config, executor: { ...config.executor, bot: 'strict' } } })
    const workerCalls = []
    const fake = fakeDeps({ runWorker: async (options) => {
      workerCalls.push(options)
      return { sessionId: 'worker-bot', timedOut: false, text: 'ok', toolCalls: [] }
    } })
    const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
    assert.equal(run.status, 'dry-run', `stopReason=${run.stopReason} code=${run.errorCode} error=${run.error}`)
    assert.equal(workerCalls.length, 1)
    assert.equal(workerCalls[0].preset, 'creator')
    assert.deepEqual(workerCalls[0].model, { provider: 'deepseek', model: 'deepseek-v4' })
    assert.equal(workerCalls[0].reasoningEffort, 'high')
    // denyTools comes from the run context (executor passes nothing), never from the Bot any more.
    assert.deepEqual(workerCalls[0].denyTools, [])
    assert.equal(workerCalls[0].timeoutMs, 900_000)
    assert.equal(workerCalls[0].idleTimeoutMs, 120_000)
    assert.equal(run.repair.max, 4)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a corrupt bot store refuses the run instead of silently using the built-in bots (§4.1)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-executor-corrupt-'))
  try {
    await writeFile(join(dir, 'worker-bots.json'), '{ not json at all')
    const { engine, ticket } = makeEngine()
    engine.stateDir = dir
    let prepared = 0
    let ran = 0
    const fake = fakeDeps({
      prepareWorktree: async () => { prepared += 1; throw new Error('must not prepare') },
      runWorker: async () => { ran += 1; return { sessionId: 'w', timedOut: false, text: 'x', toolCalls: [] } },
    })
    const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
    assert.equal(run.status, 'failed')
    assert.equal(run.stopReason, 'BOT_FILE_CORRUPT')
    assert.match(run.error, /不是合法 JSON/)
    assert.equal(prepared, 0)
    assert.equal(ran, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

// AC11/§12: an operator who stops a run still sees what it did — the trace is written while the turn runs, not only
// when it ends, and the last entry of a stopped run is the terminal error row (E5).
test('a stopped run keeps the trace it streamed (§12 E1/E4/E5)', async () => {
  const { engine, ticket } = makeEngine()
  const fake = fakeDeps({ runWorker: async options => {
    options.onTrace({ type: 'assistant', summary: '开始改代码' })
    options.onTrace({ type: 'tool_call', name: 'bash', summary: 'npm test' })
    // The turn is killed: nothing after this resolves, so the streamed entries are all the run will ever have.
    options.onTrace({ type: 'error', summary: 'stopped', state: 'stopped' })
    throw new Error('stop requested during the worker turn')
  } })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(run.status, 'failed')
  assert.equal(run.stopReason, 'worker_failed')
  assert.deepEqual((run.trace ?? []).map(entry => entry.type), ['assistant', 'tool_call', 'error'])
  assert.equal(run.trace.at(-1).summary, 'stopped')
})

// §7.5 / AC8: the run states which Bot ran it, where the choice came from and why.
test('a run records its dispatch decision in run.bot and run.botId (§7.5)', async () => {
  const { engine, ticket } = makeEngine()
  const fake = fakeDeps()
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.status, 'dry-run')
  assert.equal(run.botId, 'generalist')
  assert.equal(run.bot.id, 'generalist')
  assert.equal(run.bot.backend, 'dsh')
  assert.equal(run.bot.source, 'default')
  // No decision model is configured, so the default Bot takes over and the degradation is recorded, not hidden.
  assert.equal(run.bot.degraded, 'pick-unavailable')
  assert.match(run.bot.reason, /回退 generalist/)
  assert.deepEqual(run.bot.candidates, ['generalist', 'reviewer'])
  assert.ok(Number.isFinite(Date.parse(run.bot.resolvedAt)))
  assert.equal(typeof run.bot.configDigest, 'string')
  assert.equal(run.dispatch.source, 'default')
  assert.equal(run.dispatch.picked, 'generalist')
  assert.equal(run.dispatch.degraded, 'pick-unavailable')

  // A bot chosen for this run only is an explicit decision, recorded on the run and never on the Ticket.
  const explicit = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, bot: 'reviewer',
    deps: fakeDeps().deps })
  assert.equal(explicit.botId, 'reviewer')
  assert.equal(explicit.bot.source, 'explicit-ticket')
  assert.match(explicit.bot.reason, /手动指定/)
  assert.equal(explicit.dispatch.source, 'explicit-ticket')
  assert.equal(explicit.botOverride, 'reviewer')
  assert.equal(ticket.botOverride, undefined)
})

test('an explicit bot whose backend is disabled refuses the run instead of running something else (AC4)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-executor-explicit-'))
  try {
    // A stored Bot on a backend this executor does not run: dispatch honours the explicit choice (§2.5 layer 1),
    // then the executor refuses with DISPATCH_DEGRADED instead of silently running the default Bot.
    await writeFile(join(dir, 'worker-bots.json'), JSON.stringify({ version: 3, bots: [
      { id: 'cli-only', name: '只跑 CLI', backend: 'claude' },
    ] }))
    const { engine, ticket } = makeEngine()
    engine.stateDir = dir
    let prepared = 0
    let ran = 0
    const fake = fakeDeps({
      prepareWorktree: async () => { prepared += 1; return { path: '/tmp/wt/tkt_test', branch: 'feature/tkt_test',
        baseFound: true, baseSha: 'abc123', reused: false } },
      runWorker: async () => { ran += 1; return { sessionId: 'w', timedOut: false, text: 'x', toolCalls: [] } },
    })
    await assert.rejects(executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id,
      dryRun: false, bot: 'cli-only', deps: fake.deps }), /Worker 后端未启用/)
    assert.equal(prepared, 0)
    assert.equal(ran, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a default bot on a disabled backend stops before worktree preparation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-executor-default-backend-'))
  try {
    await writeFile(join(dir, 'worker-bots.json'), JSON.stringify({ version: 3, bots: [
      { id: 'default-claude', name: '默认 Claude', backend: 'claude' },
    ] }))
    const { engine, ticket } = makeEngine()
    engine.stateDir = dir
    engine.readConfig = () => ({ exists: true,
      config: { ...config, executor: { ...config.executor, workers: { dsh: {}, claude: { enabled: false } },
        routing: { defaultBackend: 'dsh' }, bot: 'default-claude' } }, tokens: { octo: 'tok' } })
    let prepared = 0
    const fake = fakeDeps({ prepareWorktree: async () => { prepared += 1; throw Error('must not prepare') } })
    await assert.rejects(executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id,
      dryRun: false, deps: fake.deps }), /派单的 Worker 后端未启用/)
    assert.equal(prepared, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a CLI report run stops before preparing a worktree when read scope is unenforceable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-executor-cli-report-'))
  try {
    await writeFile(join(dir, 'worker-bots.json'), JSON.stringify({ version: 3, bots: [
      { id: 'cli-codex', name: 'CLI 报告', backend: 'codex' },
    ] }))
    const { engine, ticket } = makeEngine({ ticket: { title: '只读审查文件', body: '只读分析，不修改代码' } })
    engine.stateDir = dir
    engine.readConfig = () => ({ exists: true,
      config: { ...config, executor: { ...config.executor, bot: 'cli-codex',
        workers: { codex: {} }, routing: { defaultBackend: 'codex' } } }, tokens: { octo: 'tok' } })
    let prepared = 0
    let ran = 0
    const fake = fakeDeps({
      prepareWorktree: async () => { prepared += 1; throw Error('must not prepare') },
      runCliWorker: async () => { ran += 1; throw Error('must not run') },
    })
    await assert.rejects(executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id,
      dryRun: false, deps: fake.deps }), /CLI 只读文件范围无法限制到工作树/)
    assert.equal(prepared, 0)
    assert.equal(ran, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('an all-disabled worker pool stops before preparing a worktree', async () => {
  const { engine, ticket } = makeEngine()
  engine.readConfig = () => ({ exists: true,
    config: { ...config, executor: { ...config.executor, workers: { dsh: { enabled: false } },
      routing: { defaultBackend: 'dsh', fallback: [] } } },
    tokens: { octo: 'tok' } })
  let prepared = 0
  let ran = 0
  const fake = fakeDeps({
    prepareWorktree: async () => { prepared += 1; throw Error('must not prepare') },
    runWorker: async () => { ran += 1; throw Error('must not run') },
  })
  await assert.rejects(executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps }),
    /Worker 后端未启用/)
  assert.equal(prepared, 0)
  assert.equal(ran, 0)
})

test('an unknown executor bot falls back to the default Bot instead of failing the run', async () => {
  const { engine, ticket } = makeEngine()
  engine.readConfig = () => ({ exists: true, error: undefined, tokens: { octo: 'tok', gitlab: undefined },
    config: { ...config, executor: { ...config.executor, bot: 'missing-bot' } } })
  const workerCalls = []
  const fake = fakeDeps({ runWorker: async (options) => {
    workerCalls.push(options)
    return { sessionId: 'worker-default', timedOut: false, text: 'ok', toolCalls: [] }
  } })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.status, 'dry-run', `stopReason=${run.stopReason} code=${run.errorCode} error=${run.error}`)
  // §7.4: a removed/vanished id in the config is surfaced as a degraded default, never as a failed run.
  assert.equal(run.botId, 'generalist')
  assert.equal(run.bot.id, 'generalist')
  assert.match(run.bot.reason, /回退 generalist/)
  assert.equal(workerCalls[0].preset, undefined)
  assert.equal(workerCalls[0].reasoningEffort, undefined)
  assert.deepEqual(workerCalls[0].denyTools, [])
  assert.equal(workerCalls[0].timeoutMs, config.executor.timeoutMs)
})

// ---------------------------------------------------------------------------
// Review batch 7 (1.1.9): publish/verify/failRun edges.
// ---------------------------------------------------------------------------

test('publishing onto a branch whose MR is already merged records merged, not ci-pending (review P3)', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pubm', status: 'ready',
    links: { branch: 'feature/tkt_pubm', worktree: '/tmp/wt/tkt_pubm', mergeRequest: null } } })
  engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, enabled: true, allowPush: true } },
    tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const fake = fakeDeps()
  // Adopting an existing MR whose state is `merged` used to be recorded as if it were still waiting for CI.
  const gitlab = fakeGitlab({ mr: MERGED_MR })
  const run = await publishTicket({ engine, ticketId: ticket.id,
    deps: { ...fake.deps, createGitlabClient: () => gitlab } })
  assert.equal(run.status, 'merged')
  assert.equal(ticket.status, 'merged')
  assert.equal(ticket.links.mergeRequest.state, 'merged')
})

test('verifyTicket never revives a dismissed or closed ticket (review P3)', async () => {
  for (const status of ['dismissed', 'closed']) {
    const { engine, ticket } = ciEngine()
    ticket.status = status
    // The platform says the MR merged; a person had already dropped this Ticket, so observing it must not resurrect it.
    const result = await verifyTicket({ engine, ticketId: ticket.id,
      deps: { createGitlabClient: () => fakeGitlab({ mr: MERGED_MR }) } })
    assert.equal(result.skipped, 'terminal-status')
    assert.equal(result.status, status)
    assert.equal(ticket.status, status)
    assert.equal(ticket.links.verification, undefined)
  }
})

test('a failed run drops the stop request it carried, so the retry does not stop itself (review P3)', async () => {
  const { engine, ticket } = makeEngine()
  engine.readConfig = () => ({ exists: true, config, tokens: { octo: 'tok', gitlab: undefined }, error: undefined })
  const fake = fakeDeps({ runWorker: async () => {
    // The operator hit stop just as the worker died: failRun has to clear the marker it never honoured.
    await engine.requestStop(ticket.id, { by: 'operator' })
    return { sessionId: 'worker-lost-stop', timedOut: false, text: '', toolCalls: [], error: 'worker_lost' }
  } })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.stopReason, 'worker_lost')
  assert.equal(ticket.stopRequested, undefined)
  assert.equal(engine.state.tickets[ticket.id].stopRequested, undefined)
})

test('publishing re-runs the frontend gates with the same pnpm bootstrap as a normal run (review P3)', async () => {
  const { engine, ticket } = makeEngine({ ticket: { id: 'tkt_pubb', status: 'ready',
    links: { branch: 'feature/tkt_pubb', worktree: '/tmp/wt/tkt_pubb', mergeRequest: null } } })
  const localConfig = { ...config, executor: { ...config.executor, enabled: true, allowPush: true, gates: ['standards', 'frontend'] } }
  engine.readConfig = () => ({ exists: true, config: localConfig, tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
  const fake = fakeDeps()
  await publishTicket({ engine, ticketId: ticket.id, deps: fake.deps })
  // Without the bootstrap the frontend lint gate ran against a worktree whose node_modules were never installed.
  assert.equal(fake.calls.commands[0], 'pnpm install --frozen-lockfile')
  assert.ok(fake.calls.commands.length >= 2)
})

test('continuationOf continues only the same backend, and only when the conversation still exists', () => {
  const previous = (backend, sessionId) => ({ id: 'run_prev', worker: { backend, sessionId } })
  const lines = []
  const log = line => lines.push(line)
  // Same backend: the rerun keeps the conversation.
  assert.equal(continuationOf({ previousRun: previous('claude', 'abc-1'), backend: 'claude', exists: () => true }), 'abc-1')
  assert.equal(continuationOf({ previousRun: previous('dsh', 'worker-x'), backend: 'dsh' }), 'worker-x')
  assert.equal(continuationOf({ previousRun: previous('codex', 'thread-1'), backend: 'codex' }), '')
  // Another backend's session id is not interchangeable.
  assert.equal(continuationOf({ previousRun: previous('codex', 'thread-1'), backend: 'claude', exists: () => true }), '')
  // No previous run, no worker, no id.
  assert.equal(continuationOf({ previousRun: undefined, backend: 'claude' }), '')
  assert.equal(continuationOf({ previousRun: { id: 'r' }, backend: 'claude' }), '')
  assert.equal(continuationOf({ previousRun: previous('claude', '   '), backend: 'claude', exists: () => true }), '')
  // A Claude conversation that is gone from disk starts fresh instead of failing the turn on `--resume`.
  assert.equal(continuationOf({ previousRun: previous('claude', 'abc-1'), backend: 'claude', log, exists: () => false }), '')
  assert.match(lines.join('\n'), /has no conversation on disk/)
})

test('a human rerun continues the previous run session; a first run starts cold', async () => {
  const { engine, ticket } = makeEngine({ ticket: { status: 'dry-run' } })
  // The Ticket points at the run it is rerunning; that run left a DSH session (no disk check on this path).
  ticket.runId = 'run_prev'
  engine.state.runs.push({ id: 'run_prev', ticketId: ticket.id, status: 'dry-run',
    worker: { backend: 'dsh', sessionId: 'worker-tkt_test-abcd12', bot: 'write' } })
  const seen = []
  const fake = fakeDeps({ runWorker: async options => {
    seen.push(options)
    return { sessionId: options.resume ?? 'worker-tkt_test-new', timedOut: false, text: '接着上一轮改完', toolCalls: ['edit'] }
  } })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, trigger: 'revise', deps: fake.deps })
  assert.equal(run.status, 'dry-run', `stopReason=${run.stopReason} error=${run.error}`)
  assert.equal(seen[0].resume, 'worker-tkt_test-abcd12')
  assert.equal(run.worker.resumedFrom, 'worker-tkt_test-abcd12')

  // A first run has nothing to continue.
  const fresh = makeEngine()
  const freshSeen = []
  const freshDeps = fakeDeps({ runWorker: async options => {
    freshSeen.push(options)
    return { sessionId: 'worker-tkt_test-ffffff', timedOut: false, text: 'done', toolCalls: [] }
  } })
  await executeTicket({ ctx: hostCtx(), engine: fresh.engine, ticketId: fresh.ticket.id, dryRun: true, trigger: 'revise',
    deps: freshDeps.deps })
  assert.equal(freshSeen[0].resume, undefined)
})

test('R03：retry 在候选检查失败后同样不交付（fatal 覆盖恢复入口）', async () => {
  const { engine, ticket } = await parkTicket()
  const resume = resumeDeps({ freezeCandidate: async () => { throw new Error('index.lock taken') } })
  const result = await resumeTicket({ engine, ticketId: ticket.id, action: 'retry', deps: resume.deps })
  assert.equal(result.run.status, 'failed')
  assert.equal(result.run.errorCode, 'candidate_failed')
  assert.match(result.run.error, /index\.lock taken/)
  assert.equal(resume.calls.pushes.length, 0, 'a retry that cannot freeze must not push')
  assert.equal(resume.calls.commits.length, 0)
})

test('R04：retry 也会先跑后处理，再冻结候选', async () => {
  const { engine, ticket } = await parkTicket()
  // The retry path is a new opportunity to change the tree: without the export here the delivered content would be
  // whatever the failed round left behind.
  engine.readConfig = () => ({ exists: true,
    config: { ...config, repos: [{ ...manualRepo, postGatesCommand: 'python3 scripts/local/export_cux_objects.py' }],
      defaultRepo: 'ebs' },
    tokens: { octo: 'tok', repoTokens: { ebs: 'tok' } }, error: undefined })
  const order = []
  const resume = resumeDeps({
    runCommand: async (command) => { if (command.includes('export_cux')) order.push('export')
      return { exitCode: 0, timedOut: false, durationMs: 1, output: '待部署对象 ok' } },
    freezeCandidate: async ({ baseSha }) => { order.push('freeze')
      return { id: 'cand_retry', commit: 'c', tree: 't', baseSha, files: [], digest: 'd' } },
  })
  const result = await resumeTicket({ engine, ticketId: ticket.id, action: 'retry', deps: resume.deps })
  assert.equal(result.run.status, 'mr-open', JSON.stringify({ error: result.run.error, status: result.run.status }))
  assert.deepEqual(order, ['export', 'freeze'])
})

test('R08：执行器把持久附件的 ref/sha256/bytes 留在运行记录里', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const worktree = await mkdtemp(join(tmpdir(), 'exec-attach-wt-'))
  const stateDir = await mkdtemp(join(tmpdir(), 'exec-attach-state-'))
  t.after(() => rm(worktree, { recursive: true, force: true }))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  await writeFile(join(worktree, 'proof.log'), 'GATE OK: 12 tests\n')
  const { engine, ticket } = makeEngine()
  engine.stateDir = stateDir
  const fake = fakeDeps({
    prepareWorktree: async () => ({ path: worktree, branch: 'feature/tkt_test', baseFound: true, baseSha: 'abc123', reused: false }),
    runWorker: async () => ({ sessionId: 'worker-attach', timedOut: false, text: '改了 validator', toolCalls: ['bash'],
      report: { progress: [{ text: '跑了单测' }], artifacts: [{ path: 'proof.log', note: 'gates output' }] } }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  const artifact = run.report?.artifacts?.[0]
  assert.ok(artifact, 'the artifact survives normalizeReport')
  assert.equal(artifact.path, 'proof.log')
  assert.equal(artifact.note, 'gates output')
  // The persistent copy is reachable from the run record by itself — not only from the original worktree path.
  assert.equal(artifact.ref, `${run.id}/artifact-proof.log`)
  assert.match(artifact.sha256, /^[0-9a-f]{64}$/)
  assert.equal(artifact.bytes, Buffer.byteLength('GATE OK: 12 tests\n'))
})

test('P1：放行闸门不会交付冻结后被改过的工作树', async () => {
  const { engine, ticket } = await parkTicket()
  const resume = resumeDeps({
    candidateDrift: async () => ({ same: false, changed: [{ status: 'M', path: 'src/changed.js' }] }),
  })
  const result = await resumeTicket({ engine, ticketId: ticket.id, action: 'release', deps: resume.deps })
  assert.equal(result.run.status, 'failed')
  assert.equal(result.run.errorCode, 'candidate_failed')
  assert.match(result.run.error, /与当前工作树不一致/)
  assert.match(result.run.error, /src\/changed\.js/)
  assert.deepEqual(result.run.errorI18n, { code: 'executor.candidate-inconsistent', values: {
    commit: result.run.candidate.commit.slice(0, 8), changed: 'src/changed.js' } })
  assert.equal(resume.calls.pushes.length, 0, 'a released gate never ships a tree it did not see')
  assert.equal(resume.calls.commits.length, 0)
})

test('工作流工单把节点任务包带进 worker 上下文（T06）', () => {
  const engine = { state: { tickets: {} } }
  const ticket = { id: 'tkt_flow0001', body: '节点任务', workflow: { brief: '工作流节点 implement：契约 revision 1' } }
  assert.match(workerContext(engine, ticket), /工作流节点 implement：契约 revision 1/)
  // 显式上下文（回答、返工说明）优先于任务包，任务包只是缺省背景。
  assert.match(workerContext(engine, ticket, '回答：改用 A 方案'), /回答：改用 A 方案/)
  assert.doesNotMatch(workerContext(engine, ticket, '回答：改用 A 方案'), /工作流节点 implement/)
})

test('返工从上一轮冻结候选恢复工作树，而不是从分支基线重来（T04）', async () => {
  const calls = []
  const ok = await resetToCandidate({ cwd: '/tmp/wt', commit: 'c1'.repeat(20),
    gitRun: async (args, cwd) => { calls.push([args, cwd]) } })
  assert.equal(ok, true)
  assert.deepEqual(calls[0][0].slice(0, 2), ['reset', '--hard'])
  assert.equal(calls[0][0][2], 'c1'.repeat(20))
  assert.deepEqual(calls[1][0], ['clean', '-fd'])
  assert.equal(await resetToCandidate({ cwd: '', commit: 'x', gitRun: async () => {} }), false)
})

test('P1-1：独立复核在冻结候选的独立现场执行，Run 记录候选身份', async () => {
  const candidate = { id: 'cand_c1', commit: 'c'.repeat(40), tree: 't'.repeat(40), digest: 'cand-digest',
    baseSha: 'b'.repeat(40) }
  const { engine, ticket } = makeEngine({ ticket: { title: '代码 review：检查审批流改动', body: 'review 审批流',
    routeSelection: { deliverable: 'report' },
    workflow: { goalId: 'G-1', nodeId: 'review', attempt: 1, inputDigest: 'digest-1', candidate,
      node: { id: 'review', taskRole: 'review-code', lifecycleStage: 'testing', deliverable: 'report',
        independent: true, botId: 'generalist', inputDigest: 'digest-1' } } } })
  engine.stateDir = await mkdtemp(join(tmpdir(), 'executor-review-'))
  const scene = { dir: '/tmp/scene-review', manifestFile: '/tmp/scene-review.manifest.json',
    manifest: { candidate }, remove: async () => { scene.removed = true } }
  const seen = {}
  const fake = fakeDeps({
    createValidationScene: async options => { seen.scene = options; return scene },
    changedPaths: async (cwd, baseSha) => { seen.paths = { cwd, baseSha }; return [] },
    runWorker: async options => { seen.worker = options
      return { sessionId: 'worker-review', text: '复核结论：候选 C1 没有阻塞问题', timedOut: false, toolCalls: [] } },
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(seen.scene.candidate.commit, candidate.commit)
  assert.equal(seen.worker.cwd, scene.dir, '复核必须在独立现场里跑，而不是实施工作树')
  assert.equal(seen.paths.baseSha, candidate.commit,
    '复核只把复核者自己的改动算作变更；候选相对分支基线的差异不是交付违约')
  assert.equal(run.worktree, scene.dir)
  assert.equal(run.validationScene.candidate, candidate.id)
  assert.equal(run.validationScene.commit, candidate.commit)
  assert.equal(run.validationScene.tree, candidate.tree)
  assert.equal(run.validationScene.baseSha, candidate.baseSha)
  assert.equal(run.status, 'closed')
  assert.equal(ticket.status, 'closed')
  assert.match(ticket.links.report.text, /没有阻塞问题/)
  assert.equal(scene.removed, true, '现场是临时的，候选提交与报告才是长期证据')
  await rm(engine.stateDir, { recursive: true, force: true })
})

test('P1-1 反例：独立复核没有冻结候选时拒绝执行，不退回实施工作树', async () => {
  const { engine, ticket } = makeEngine({ ticket: { title: '代码 review：检查审批流改动', body: 'review 审批流',
    routeSelection: { deliverable: 'report' },
    workflow: { goalId: 'G-1', nodeId: 'review', attempt: 1, inputDigest: 'digest-1',
      node: { id: 'review', taskRole: 'review-code', lifecycleStage: 'testing', deliverable: 'report',
        independent: true, botId: 'generalist', inputDigest: 'digest-1' } } } })
  let workerCalls = 0
  const fake = fakeDeps({
    changedPaths: async () => [],
    runWorker: async () => { workerCalls += 1; return { sessionId: 'worker-review', text: '复核通过', timedOut: false } },
    createValidationScene: async () => { throw new Error('没有候选不能建现场') },
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(run.errorCode, 'candidate_failed')
  assert.equal(workerCalls, 0, '没有候选就不启动复核 worker')
  assert.notEqual(ticket.status, 'closed')
})

test('P1-1：复核现场在复核后漂移时，结论不能作为该候选的证据', async () => {
  const candidate = { id: 'cand_c1', commit: 'c'.repeat(40), tree: 't'.repeat(40), digest: 'cand-digest',
    baseSha: 'b'.repeat(40) }
  const { engine, ticket } = makeEngine({ ticket: { title: '代码 review：检查审批流改动', body: 'review 审批流',
    routeSelection: { deliverable: 'report' },
    workflow: { goalId: 'G-1', nodeId: 'review', attempt: 1, inputDigest: 'digest-1', candidate,
      node: { id: 'review', taskRole: 'review-code', lifecycleStage: 'testing', deliverable: 'report',
        independent: true, botId: 'generalist', inputDigest: 'digest-1' } } } })
  engine.stateDir = await mkdtemp(join(tmpdir(), 'executor-review-drift-'))
  const fake = fakeDeps({
    createValidationScene: async () => ({ dir: '/tmp/scene-drift', manifestFile: '/tmp/scene-drift.manifest.json',
      manifest: { candidate }, remove: async () => {} }),
    candidateDrift: async () => ({ same: false, changed: [{ status: 'M', path: 'src/x.js' }] }),
    changedPaths: async () => [],
    runWorker: async () => ({ sessionId: 'worker-review', text: '复核通过', timedOut: false }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(run.errorCode, 'candidate_failed')
  assert.match(String(run.error), /复核现场在复核后发生改动/)
  assert.notEqual(ticket.status, 'closed')
  assert.ok(!ticket.links?.report?.text, '漂移的现场不能留下通过正文')
  await rm(engine.stateDir, { recursive: true, force: true })
})

test('AC-SDLC-041：派单结果写回工单，节点详情可追到实际 Bot 与理由', async () => {
  const { engine, ticket } = makeEngine({ ticket: { title: '代码 review：检查审批流改动', body: 'review',
    routeSelection: { deliverable: 'report' },
    workflow: { goalId: 'G-1', nodeId: 'review', attempt: 1, inputDigest: 'd1',
      node: { id: 'review', taskRole: 'review-code', lifecycleStage: 'testing', deliverable: 'report',
        independent: false, botId: 'generalist', inputDigest: 'd1' } } } })
  const fake = fakeDeps({ changedPaths: async () => [],
    runWorker: async () => ({ sessionId: 'worker-review', text: '结论：通过', timedOut: false, toolCalls: [] }) })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  const live = engine.state.tickets[ticket.id]
  assert.equal(live.workflow.selection.picked, 'generalist')
  assert.equal(live.workflow.selection.source, 'explicit-ticket')
  assert.equal(live.workflow.selection.nodeSource, 'node')
  assert.match(live.workflow.selection.because, /节点明确指定/)
  assert.equal(run.workflow.nodeSource, 'node')
})

test('AC-SDLC-020：发布失败后工单回到可发布的 hold，workflow.retry 能再次发布', async () => {
  const { engine, ticket } = makeEngine()
  const candidate = { id: 'cand_1', commit: 'c'.repeat(40), tree: 't'.repeat(40), digest: 'd1',
    baseSha: 'b'.repeat(40) }
  const run = { id: 'run-hold', ticketId: ticket.id, status: 'gates-passed', startedAt: '2026-01-01T00:00:00Z',
    steps: [], worktree: '/tmp/wt/tkt_test', branch: 'feature/tkt_test', baseSha: 'abc123', candidate,
    repair: { attempts: 0, max: 0, status: 'none' } }
  engine.state.runs.push(run)
  Object.assign(ticket, { status: 'workflow-held', workflowHold: { runId: run.id, candidate },
    links: { ...ticket.links, worktree: '/tmp/wt/tkt_test', branch: 'feature/tkt_test' } })
  const deps = {
    candidateDrift: async () => ({ same: true, changed: [] }),
    assertSafeWorktree: async () => ({ paths: [] }),
    hasChanges: async () => true,
    commitAll: async () => { throw new Error('commit boom') },
  }
  await assert.rejects(() => publishHeld({ engine, ticketId: ticket.id, deps }), /commit boom/)
  assert.equal(ticket.status, 'workflow-held', '失败后工单回到待发布 hold，而不是 failed')
  assert.equal(ticket.workflowHold?.candidate?.commit, candidate.commit)
  assert.equal(run.status, 'failed')
  // 同一张工单再次发布（模拟 workflow.retry 之后）继续走到提交，而不是被 409 拒绝。
  await assert.rejects(() => publishHeld({ engine, ticketId: ticket.id, deps }), (error) => {
    assert.doesNotMatch(String(error?.message), /not waiting for a workflow release/)
    return /commit boom/.test(String(error?.message))
  })
  assert.equal(ticket.status, 'workflow-held')
  assert.equal(ticket.workflowHold?.runId, run.id)
})

test('publishHeld 前置条件错误携带 i18n：非 hold、未允许推送、无冻结候选、交付许可阻断', async () => {
  const heldTicket = (engine, ticket, overrides = {}) => {
    const candidate = { id: 'cand_1', commit: 'c'.repeat(40), tree: 't'.repeat(40), digest: 'd1', baseSha: 'b'.repeat(40) }
    const run = { id: 'run-hold', ticketId: ticket.id, status: 'gates-passed', startedAt: '2026-01-01T00:00:00Z',
      steps: [], worktree: '/tmp/wt/tkt_test', branch: 'feature/tkt_test', baseSha: 'abc123', candidate,
      repair: { attempts: 0, max: 0, status: 'none' } }
    engine.state.runs.push(run)
    Object.assign(ticket, { status: 'workflow-held', workflowHold: { runId: run.id, candidate },
      links: { ...ticket.links, worktree: '/tmp/wt/tkt_test', branch: 'feature/tkt_test' }, ...overrides.ticket })
    if (overrides.hold) Object.assign(ticket.workflowHold, overrides.hold)
    return { run, candidate }
  }
  {
    const { engine, ticket } = makeEngine()
    ticket.status = 'ready'
    await assert.rejects(() => publishHeld({ engine, ticketId: ticket.id, deps: {} }), (error) => {
      assert.equal(error.httpStatus, 409)
      assert.deepEqual(error.i18n, { code: 'executor.not-workflow-held',
        values: { ticket: ticket.id, status: 'ready' } })
      return /not waiting for a workflow release/.test(error.message)
    })
  }
  {
    const { engine, ticket } = makeEngine()
    heldTicket(engine, ticket)
    engine.readConfig = () => ({ exists: true, config: { ...config, executor: { ...config.executor, allowPush: false } },
      tokens: { octo: 'tok', gitlab: 'glpat-test', repoTokens: { p: 'glpat-test', ebs: 'glpat-test' } }, error: undefined })
    await assert.rejects(() => publishHeld({ engine, ticketId: ticket.id, deps: {} }), (error) => {
      assert.equal(error.message, '未允许推送：在「设置 → 执行器」打开「允许推送」后再交付')
      assert.deepEqual(error.i18n, { code: 'executor.push-not-allowed' })
      return true
    })
    assert.equal(ticket.status, 'workflow-held')
  }
  {
    const { engine, ticket } = makeEngine()
    heldTicket(engine, ticket, { hold: { candidate: undefined } })
    await assert.rejects(() => publishHeld({ engine, ticketId: ticket.id, deps: {} }), (error) => {
      assert.deepEqual(error.i18n, { code: 'executor.candidate-unfrozen' })
      return /no frozen candidate/.test(error.message)
    })
  }
  {
    const { engine, ticket } = makeEngine()
    heldTicket(engine, ticket)
    const holdI18n = { code: 'engine.delivery-candidate-mismatch',
      values: { goal: 'G-1', verified: 'aaa1111', candidate: 'c'.repeat(40) } }
    engine.deliveryHold = async () => ({ reason: '目标 G-1 验证的是 aaa1111', reasonI18n: holdI18n })
    await assert.rejects(() => publishHeld({ engine, ticketId: ticket.id, deps: {} }), (error) => {
      assert.equal(error.httpStatus, 409)
      assert.equal(error.code, 'workflow_held')
      assert.deepEqual(error.i18n, holdI18n)
      return true
    })
    assert.equal(ticket.status, 'workflow-held')
  }
})

test('publishHeld 放行时写 workflow-release 进度并校验候选：树不一致/无法核对都带 i18n', async () => {
  const setup = (drift) => {
    const { engine, ticket } = makeEngine()
    const candidate = { id: 'cand_1', commit: 'c'.repeat(40), tree: 't'.repeat(40), digest: 'd1', baseSha: 'b'.repeat(40) }
    const run = { id: 'run-hold', ticketId: ticket.id, status: 'gates-passed', startedAt: '2026-01-01T00:00:00Z',
      steps: [], worktree: '/tmp/wt/tkt_test', branch: 'feature/tkt_test', baseSha: 'abc123', candidate,
      repair: { attempts: 0, max: 0, status: 'none' } }
    engine.state.runs.push(run)
    Object.assign(ticket, { status: 'workflow-held', workflowHold: { runId: run.id, candidate },
      assignments: [{ id: 'asg_1', state: 'ended' }],
      links: { ...ticket.links, worktree: '/tmp/wt/tkt_test', branch: 'feature/tkt_test' } })
    const progress = []
    const deps = {
      candidateDrift: async (args) => {
        progress.push({ ...ticket.assignments.at(-1).report })
        return drift(args)
      },
      assertSafeWorktree: async () => ({ paths: [] }),
      hasChanges: async () => true,
      commitAll: async () => ({ sha: 'deadbeef', subject: 'fix: x' }),
    }
    return { engine, ticket, run, deps, progress }
  }
  {
    const { engine, ticket, deps, progress } = setup(async () => ({ same: false,
      changed: [{ status: 'M', path: 'src/x.js' }] }))
    await assert.rejects(() => publishHeld({ engine, ticketId: ticket.id, deps }), (error) => {
      assert.deepEqual(error.i18n, { code: 'executor.candidate-inconsistent',
        values: { commit: 'c'.repeat(8), changed: 'src/x.js' } })
      return true
    })
    assert.equal(progress.length, 1)
    assert.equal(progress[0].state, 'progress')
    assert.equal(progress[0].text, '工作流放行：开始提交与推送')
    assert.deepEqual(progress[0].textI18n, { code: 'executor.workflow-release' })
    assert.equal(ticket.status, 'workflow-held')
    assert.deepEqual(ticket.workflowHold?.runId, 'run-hold')
    assert.equal(deps.pushes ?? 0, 0)
  }
  {
    const { engine, ticket, deps } = setup(async () => { throw new Error('index.lock taken') })
    await assert.rejects(() => publishHeld({ engine, ticketId: ticket.id, deps }), (error) => {
      assert.deepEqual(error.i18n, { code: 'executor.candidate-unverifiable',
        values: { detail: 'index.lock taken' } })
      return true
    })
    assert.equal(ticket.status, 'workflow-held')
  }
})

test('resume release 缺冻结候选时拒绝并带 candidate-missing i18n', async () => {
  const { engine, ticket } = await parkTicket()
  const run = engine.state.runs.find(entry => entry.id === ticket.runId)
  run.candidate = undefined
  const resume = resumeDeps()
  const result = await resumeTicket({ engine, ticketId: ticket.id, action: 'release', deps: resume.deps })
  assert.equal(result.run.status, 'failed')
  assert.equal(result.run.errorCode, 'candidate_failed')
  assert.deepEqual(result.run.errorI18n, { code: 'executor.candidate-missing' })
  assert.equal(resume.calls.commits.length, 0)
  assert.equal(resume.calls.pushes.length, 0)
})

test('F02：闸门内部自动修复也占用目标共享额度，额度用尽就停（AC-020/021）', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-nested-budget-'))
  try {
    const { WorkflowStore } = await import('./workflow-store.js')
    const ledger = new WorkflowStore({ stateDir, goalId: 'G-budget' })
    await ledger.load()
    await ledger.claim('audit')
    await ledger.atomic(state => { state.budget.limits = { agentRuns: 1 }; return state })
    // The controller already reserved the ticket's outer attempt: the nested repair must not get a second slot.
    assert.equal((await ledger.reserveAttempt({ id: 'outer-action', nodeId: 'implement' })).ok, true)
    const { engine, ticket } = repairEngine({ stateDir, maxRepairRounds: 1 })
    ticket.workflow = { goalId: 'G-budget', nodeId: 'implement', deliverable: 'change' }
    engine.goals = { workflowFor: async () => ledger, workflowStore: () => ledger }
    const workers = scriptedWorkers([mainWorker, repairWorker])
    const gates = gateScript({ mvnFailures: 1 })
    const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, workflowHold: true,
      trigger: 'auto', dryRun: false,
      deps: fakeDeps({ runWorker: workers.runWorker, runCommand: gates.runCommand }).deps })
    assert.equal(workers.calls.length, 1, '额度用尽时第二个 worker 不再启动')
    assert.equal(ledger.ensureLoaded().budget.agentRuns, 1)
    assert.equal(run.errorCode, 'budget')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('R02：同一工单的第二次 Run 必须重新预留 worker 额度（AC-020/021）', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-rerun-budget-'))
  try {
    const { WorkflowStore } = await import('./workflow-store.js')
    const ledger = new WorkflowStore({ stateDir, goalId: 'g1' })
    await ledger.load()
    await ledger.claim('audit')
    await ledger.atomic(state => { state.budget.limits = { agentRuns: 1 }; return state })
    const { engine, ticket } = repairEngine({ stateDir, maxRepairRounds: 1 })
    ticket.goalId = 'g1'
    ticket.workflow = { goalId: 'g1', nodeId: 'implement', key: 'original-action', deliverable: 'change' }
    engine.goals = { notesFor: async () => '', correctionsFor: () => [], workflowFor: async () => ledger,
      workflowStore: () => ledger }
    assert.equal((await ledger.reserveAttempt({ id: 'original-action', nodeId: 'implement' })).ok, true)
    const workers = scriptedWorkers([mainWorker])
    const deps = fakeDeps({ runWorker: workers.runWorker }).deps
    const first = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, workflowHold: true,
      trigger: 'auto', deps })
    assert.equal(workers.calls.length, 1)
    assert.equal(first.status, 'gates-passed')
    // 同一张工单再跑一次是新 Run：逻辑动作的 consumed 预留不能当成免费通行证。
    const second = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, workflowHold: true,
      trigger: 'manual', deps })
    assert.equal(workers.calls.length, 1, '额度耗尽后第二次 Run 不得再启动 worker')
    assert.equal(second.status, 'failed')
    assert.equal(second.errorCode, 'budget')
    assert.equal(ledger.ensureLoaded().budget.agentRuns, 1)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('AC-WF-CLAUDE-USAGE-03：结算按上报 total_tokens 记账且缓存不计费', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-claude-usage-reported-'))
  try {
    const { WorkflowStore } = await import('./workflow-store.js')
    const ledger = new WorkflowStore({ stateDir, goalId: 'G-claude-usage' })
    await ledger.load()
    await ledger.claim('audit')
    await ledger.atomic(state => { state.budget.limits = { tokens: 1000 }; return state })
    assert.equal((await ledger.reserveAttempt({ id: 'action-claude-usage', nodeId: 'implement' })).ok, true)
    const { engine, ticket } = repairEngine({ stateDir, maxRepairRounds: 0 })
    ticket.goalId = 'G-claude-usage'
    ticket.workflow = { goalId: 'G-claude-usage', nodeId: 'implement', key: 'action-claude-usage', deliverable: 'change' }
    engine.goals = { notesFor: async () => '', correctionsFor: () => [], workflowFor: async () => ledger,
      workflowStore: () => ledger, list: () => [] }
    const usage = { input_tokens: 120, output_tokens: 30, total_tokens: 150, cached_input_tokens: 80 }
    const workers = scriptedWorkers([{ ...mainWorker, usage }])
    const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, workflowHold: true,
      trigger: 'auto', deps: fakeDeps({ runWorker: workers.runWorker }).deps })
    assert.equal(run.status, 'gates-passed', run.error)
    assert.deepEqual(run.usage, usage)
    const budget = ledger.budgetSummary()
    const reservation = budget.reservations.find(entry => entry.id === 'action-claude-usage')
    assert.equal(reservation.state, 'consumed')
    assert.equal(reservation.usageReported, true)
    assert.equal(reservation.tokens, 150)
    assert.equal(budget.tokens, 150, '缓存 80 不计入计费')
    assert.equal(budget.tokenAccounting, 'reported')
    assert.deepEqual(budget.unknownUsageAttempts, [])
    assert.equal(budget.tokenHold, undefined)
    assert.equal(budget.availableTokens, undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('AC-WF-CLAUDE-USAGE-03：未上报或非法用量保持未知冻结，豁免后恢复且不伪造用量', async () => {
  for (const usage of [undefined, { input_tokens: 'bad', output_tokens: 'bad', total_tokens: 'bad' }]) {
    const stateDir = await mkdtemp(join(tmpdir(), 'dsh-claude-usage-unknown-'))
    try {
      const { WorkflowStore, usageSnapshotOf } = await import('./workflow-store.js')
      const ledger = new WorkflowStore({ stateDir, goalId: 'G-claude-usage' })
      await ledger.load()
      await ledger.claim('audit')
      await ledger.atomic(state => { state.budget.limits = { tokens: 1000 }; return state })
      assert.equal((await ledger.reserveAttempt({ id: 'action-claude-usage', nodeId: 'implement' })).ok, true)
      const { engine, ticket } = repairEngine({ stateDir, maxRepairRounds: 0 })
      ticket.goalId = 'G-claude-usage'
      ticket.workflow = { goalId: 'G-claude-usage', nodeId: 'implement', key: 'action-claude-usage', deliverable: 'change' }
      engine.goals = { notesFor: async () => '', correctionsFor: () => [], workflowFor: async () => ledger,
        workflowStore: () => ledger, list: () => [] }
      const workers = scriptedWorkers([{ ...mainWorker, ...(usage === undefined ? {} : { usage }) }])
      const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, workflowHold: true,
        trigger: 'auto', deps: fakeDeps({ runWorker: workers.runWorker }).deps })
      assert.equal(run.status, 'gates-passed', run.error)
      assert.equal('usage' in run, false)
      const held = ledger.budgetSummary()
      const reservation = held.reservations.find(entry => entry.id === 'action-claude-usage')
      assert.equal(reservation.state, 'consumed')
      assert.equal(reservation.usageReported, false)
      assert.equal(reservation.tokens, 0)
      assert.equal(held.tokens, 0, '未上报用量不伪造计费')
      assert.equal(held.tokenAccounting, 'partial')
      assert.deepEqual(held.unknownUsageAttempts, ['action-claude-usage'])
      const next = await ledger.reserveAttempt({ id: 'next-action', nodeId: 'implement' })
      assert.equal(next.ok, true, JSON.stringify(next))
    } finally { await rm(stateDir, { recursive: true, force: true }) }
  }
})

test('AC-WF-DSH-USAGE-02：DSH worker 上报用量按 total_tokens 记账，不触发保守冻结', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-dsh-usage-reported-'))
  try {
    const { WorkflowStore } = await import('./workflow-store.js')
    const ledger = new WorkflowStore({ stateDir, goalId: 'G-dsh-usage' })
    await ledger.load()
    await ledger.claim('audit')
    await ledger.atomic(state => { state.budget.limits = { tokens: 1000 }; return state })
    assert.equal((await ledger.reserveAttempt({ id: 'action-dsh-usage', nodeId: 'implement' })).ok, true)
    const { engine, ticket } = repairEngine({ stateDir, maxRepairRounds: 0 })
    ticket.goalId = 'G-dsh-usage'
    ticket.workflow = { goalId: 'G-dsh-usage', nodeId: 'implement', key: 'action-dsh-usage', deliverable: 'change' }
    engine.goals = { notesFor: async () => '', correctionsFor: () => [], workflowFor: async () => ledger,
      workflowStore: () => ledger, list: () => [] }
    const usage = { input_tokens: 120, output_tokens: 30, total_tokens: 150, cached_input_tokens: 80 }
    const workers = scriptedWorkers([{ ...mainWorker, backend: 'dsh', usage }])
    const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, workflowHold: true,
      trigger: 'auto', deps: fakeDeps({ runWorker: workers.runWorker }).deps })
    assert.equal(run.status, 'gates-passed', run.error)
    assert.equal(run.worker.backend, 'dsh')
    assert.deepEqual(run.usage, usage)
    const budget = ledger.budgetSummary()
    const reservation = budget.reservations.find(entry => entry.id === 'action-dsh-usage')
    assert.equal(reservation.usageReported, true)
    assert.equal(reservation.tokens, 150)
    assert.equal(budget.tokens, 150, '缓存 80 不计入计费')
    assert.equal(budget.tokenAccounting, 'reported')
    assert.deepEqual(budget.unknownUsageAttempts, [])
    assert.equal(budget.tokenHold, undefined)
    assert.equal(budget.availableTokens, undefined)
    const next = await ledger.reserveAttempt({ id: 'next-action', nodeId: 'implement' })
    assert.equal(next.ok, true, JSON.stringify(next))
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('AC-WF-DSH-USAGE-02：DSH worker 缺失或非法用量不写 run.usage 并保持保守冻结与豁免', async () => {
  const cases = [undefined, { input_tokens: 'bad', output_tokens: 'bad', total_tokens: 'bad' },
    { total_tokens: -1, input_tokens: null, output_tokens: null }]
  for (const usage of cases) {
    const stateDir = await mkdtemp(join(tmpdir(), 'dsh-dsh-usage-unknown-'))
    try {
      const { WorkflowStore, usageSnapshotOf } = await import('./workflow-store.js')
      const ledger = new WorkflowStore({ stateDir, goalId: 'G-dsh-usage' })
      await ledger.load()
      await ledger.claim('audit')
      await ledger.atomic(state => { state.budget.limits = { tokens: 1000 }; return state })
      assert.equal((await ledger.reserveAttempt({ id: 'action-dsh-usage', nodeId: 'implement' })).ok, true)
      const { engine, ticket } = repairEngine({ stateDir, maxRepairRounds: 0 })
      ticket.goalId = 'G-dsh-usage'
      ticket.workflow = { goalId: 'G-dsh-usage', nodeId: 'implement', key: 'action-dsh-usage', deliverable: 'change' }
      engine.goals = { notesFor: async () => '', correctionsFor: () => [], workflowFor: async () => ledger,
        workflowStore: () => ledger, list: () => [] }
      const workers = scriptedWorkers([{ ...mainWorker, backend: 'dsh',
        ...(usage === undefined ? {} : { usage }) }])
      const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, workflowHold: true,
        trigger: 'auto', deps: fakeDeps({ runWorker: workers.runWorker }).deps })
      assert.equal(run.status, 'gates-passed', run.error)
      assert.equal(run.worker.backend, 'dsh')
      assert.equal('usage' in run, false)
      const held = ledger.budgetSummary()
      const reservation = held.reservations.find(entry => entry.id === 'action-dsh-usage')
      assert.equal(reservation.usageReported, false)
      assert.equal(reservation.tokens, 0)
      assert.equal(held.tokenAccounting, 'partial')
      assert.deepEqual(held.unknownUsageAttempts, ['action-dsh-usage'])
      const next = await ledger.reserveAttempt({ id: 'next-action', nodeId: 'implement' })
      assert.equal(next.ok, true, JSON.stringify(next))
    } finally { await rm(stateDir, { recursive: true, force: true }) }
  }
})

test('AC-WF-DSH-USAGE-03：修复轮上报用量写入 run.repairs[].usage，非法用量被忽略', async (t) => {
  const repairUsage = { input_tokens: 40, output_tokens: 10, total_tokens: 50, cached_input_tokens: 12 }
  const dir = await withStateDir(t)
  const { engine, ticket } = repairEngine({ stateDir: dir, maxRepairRounds: 1 })
  const workers = scriptedWorkers([{ ...mainWorker, backend: 'dsh' },
    options => ({ ...repairWorker(options), backend: 'dsh', usage: repairUsage })])
  const gates = gateScript({ mvnFailures: 1 })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true,
    deps: fakeDeps({ runWorker: workers.runWorker, runCommand: gates.runCommand }).deps })
  assert.equal(run.status, 'dry-run')
  assert.equal(run.repairs.length, 1)
  assert.deepEqual(run.repairs[0].usage, repairUsage)

  const badDir = await withStateDir(t)
  const bad = repairEngine({ stateDir: badDir, maxRepairRounds: 1 })
  const badWorkers = scriptedWorkers([{ ...mainWorker, backend: 'dsh' },
    options => ({ ...repairWorker(options), backend: 'dsh',
      usage: { input_tokens: 'bad', output_tokens: 'bad', total_tokens: 'bad' } })])
  const badRun = await executeTicket({ ctx: hostCtx(), engine: bad.engine, ticketId: bad.ticket.id, dryRun: true,
    deps: fakeDeps({ runWorker: badWorkers.runWorker, runCommand: gateScript({ mvnFailures: 1 }).runCommand }).deps })
  assert.equal(badRun.repairs.length, 1)
  assert.equal('usage' in badRun.repairs[0], false)
})

test('M02/N03：声明 acIds 的闸门把结构化 AC 结果写成程序验证记录与持久工件', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-gate-ac-'))
  try {
    const { WorkflowStore } = await import('./workflow-store.js')
    const { buildContract } = await import('./verification.js')
    const ledger = new WorkflowStore({ stateDir, goalId: 'G-1' })
    await ledger.load()
    await ledger.claim('audit')
    const contract = buildContract({ revision: 1, specDigest: 'spec-digest',
      acs: [{ id: 'AC-1', title: '银行账户必填', scenario: '保存', action: '点击', expected: '提示必填', evidence: '单测' }] })
    await ledger.atomic(state => {
      state.nodes = [{ id: 'implement', taskRole: 'implement', status: 'running' }]
      state.contract = { ...contract, target: 'cand-commit', environment: 'uat', confirmedAt: '2026-12-09T00:00:00Z' }
      return state
    })
    const { engine, ticket } = repairEngine({ stateDir, maxRepairRounds: 0, gates: [
      { name: 'standards', command: 'python3 scripts/standards_check.py' },
      { name: 'backend', command: 'mvn -B -ntp test', acIds: ['AC-1'] },
    ] })
    ticket.goalId = 'G-1'
    ticket.workflow = { goalId: 'G-1', nodeId: 'implement', key: 'action-1', deliverable: 'change' }
    engine.goals = { notesFor: async () => '', correctionsFor: () => [], workflowFor: async () => ledger,
      workflowStore: () => ledger, list: () => [] }
    const acOutput = 'BUILD SUCCESS\n```json\n' + JSON.stringify({ acResults: [{ acId: 'AC-1',
      result: 'passed', observed: '42 tests passed' }] }) + '\n```'
    const deps = fakeDeps({
      runWorker: async () => ({ sessionId: 'worker-ac', timedOut: false, text: '完成', toolCalls: ['bash'] }),
      runCommand: async command => ({ exitCode: 0, timedOut: false, durationMs: 1,
        output: command.includes('mvn') ? acOutput : 'ok' }),
    }).deps
    const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, workflowHold: true,
      trigger: 'auto', deps })
    assert.equal(run.status, 'gates-passed', run.error)
    const records = (await ledger.listRecords('verification')).records
    assert.equal(records.length, 1)
    assert.equal(records[0].acId, 'AC-1')
    assert.equal(records[0].verifier.id, 'gate:backend')
    assert.equal(records[0].target, 'cand-commit', '证据绑定闸门实际验证的冻结候选')
    assert.equal(records[0].environment, 'uat')
    assert.ok(existsSync(join(stateDir, 'artifacts', records[0].evidenceRefs[0])), '闸门输出被持久化')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('M08：部署身份带上工作流目标的验收环境，普通工单不伪造环境', async () => {
  const goalEngine = ciEngine()
  goalEngine.ticket.goalId = 'G-1'
  goalEngine.engine.goals = { list: () => [{ id: 'G-1', env: 'uat' }] }
  const gitlab = fakeGitlab({ mr: MERGED_MR,
    branchJobs: [{ id: 2, name: 'deploy_dev', stage: 'deploy', status: 'success' }] })
  await refreshTicketCi({ engine: goalEngine.engine, ticketId: goalEngine.ticket.id,
    deps: { createGitlabClient: () => gitlab, fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(goalEngine.ticket.links.deployment.environment, 'uat')
  const plain = ciEngine()
  const gitlab2 = fakeGitlab({ mr: MERGED_MR,
    branchJobs: [{ id: 2, name: 'deploy_dev', stage: 'deploy', status: 'success' }] })
  await refreshTicketCi({ engine: plain.engine, ticketId: plain.ticket.id,
    deps: { createGitlabClient: () => gitlab2, fetchImpl: async () => ({ status: 200 }) } })
  assert.equal(plain.ticket.links.deployment.environment, undefined)
})

test('a late worker from before stop cannot run gates or rewrite history after the same Engine reloads', async t => {
  const stateDir = await withStateDir(t)
  const { ticket } = makeEngine()
  const engine = new Engine({ stateDir, log: () => {}, deps: { loadConfig: () => ({ exists: true, config,
    tokens: { octo: 'tok', gitlab: undefined }, error: undefined }) } })
  t.after(() => engine.stop())
  await engine.load()
  await engine.state.atomic(doc => { doc.tickets[ticket.id] = ticket; doc.ticketOrder = [ticket.id] })
  let entered, release
  const ready = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
  const fake = fakeDeps({ runWorker: async () => {
    entered()
    await gate
    return { sessionId: 'late-worker', timedOut: false, text: 'finished before restart was observed', toolCalls: ['edit'] }
  } })
  const pending = executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, workflowHold: true, deps: fake.deps })
  await ready
  engine.stop()
  await engine.load()
  const bytes = await readFile(engine.operations.file, 'utf8')
  const stateBytes = await readFile(engine.state.file, 'utf8')
  release()
  const result = await pending
  t.diagnostic(JSON.stringify({ status: result.status, commands: fake.calls.commands.length, commits: fake.calls.commits.length, pushes: fake.calls.pushes.length }))
  assert.equal(result.status, 'stopped')
  assert.equal(fake.calls.commands.length, 0)
  assert.equal(fake.calls.commits.length, 0)
  assert.equal(fake.calls.pushes.length, 0)
  assert.equal(await readFile(engine.operations.file, 'utf8'), bytes)
  assert.equal(await readFile(engine.state.file, 'utf8'), stateBytes)
})

test('a gate that finishes after stop and reload cannot start the next gate or clear a new stop request', async t => {
  const stateDir = await withStateDir(t), { ticket } = makeEngine()
  const engine = new Engine({ stateDir, log: () => {}, deps: { loadConfig: () => ({ exists: true, config,
    tokens: { octo: 'tok', gitlab: undefined }, error: undefined }) } })
  t.after(() => engine.stop())
  await engine.load()
  await engine.state.atomic(doc => { doc.tickets[ticket.id] = ticket; doc.ticketOrder = [ticket.id] })
  let entered, release
  const ready = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
  const commands = []
  const fake = fakeDeps({ runCommand: async command => {
    commands.push(command)
    if (commands.length === 2) { entered(); await gate }
    return { exitCode: 0, timedOut: false, output: 'ok' }
  } })
  const pending = executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, workflowHold: true, deps: fake.deps })
  await ready
  engine.stop()
  await engine.load()
  await engine.state.atomic(doc => { doc.tickets[ticket.id].stopRequested = { at: '2026-12-12T00:00:00Z', by: 'new lifecycle' } })
  const request = JSON.stringify(engine.state.tickets[ticket.id].stopRequested)
  const operationBytes = await readFile(engine.operations.file, 'utf8'), stateBytes = await readFile(engine.state.file, 'utf8')
  release()
  const result = await pending
  assert.equal(result.status, 'stopped')
  assert.equal(commands.length, 2)
  assert.equal(fake.calls.commits.length, 0)
  assert.equal(fake.calls.pushes.length, 0)
  assert.equal(JSON.stringify(engine.state.tickets[ticket.id].stopRequested), request)
  assert.equal(await readFile(engine.operations.file, 'utf8'), operationBytes)
  assert.equal(await readFile(engine.state.file, 'utf8'), stateBytes)
})

for (const stage of ['commit', 'push', 'merge-request']) test(`reload while awaiting ${stage} preflight cannot start that old action`, async t => {
  const stateDir = await withStateDir(t), { ticket } = makeEngine()
  const liveConfig = { ...config, gitlab: { ...config.gitlab, createMr: stage === 'merge-request' ? 'api' : 'push' } }
  const engine = new Engine({ stateDir, log: () => {}, deps: { loadConfig: () => ({ exists: true, config: liveConfig,
    tokens: { octo: 'fixture', gitlab: 'fixture', repoTokens: { p: 'fixture' } }, error: undefined }) } })
  t.after(() => engine.stop())
  await engine.load()
  await engine.state.atomic(doc => { doc.tickets[ticket.id] = ticket; doc.ticketOrder = [ticket.id] })
  let entered, release, paused = false, creates = 0
  const ready = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
  const pause = async () => { if (!paused) { paused = true; entered(); await gate } }
  const fake = fakeDeps({
    hasChanges: async () => { if (stage === 'commit') await pause(); return true },
    headSha: async () => { if (stage === 'push' && fake.calls.commits.length) await pause(); return 'deadbeef' },
    createGitlabClient: () => ({
      listMergeRequests: async () => { await pause(); return [] },
      createMergeRequest: async () => { creates++; return { iid: 1, webUrl: 'https://fixture.invalid/mr/1', state: 'opened' } },
    }),
  })
  const pending = executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  await Promise.race([ready, pending.then(result => { throw new Error(`ended before ${stage} preflight: ${result.status} ${result.error ?? ''}`) })])
  engine.stop()
  await engine.load()
  const operationBytes = await readFile(engine.operations.file, 'utf8'), stateBytes = await readFile(engine.state.file, 'utf8')
  release()
  await pending
  assert.equal(fake.calls.commits.length, stage === 'commit' ? 0 : 1)
  assert.equal(fake.calls.pushes.length, stage === 'merge-request' ? 1 : 0)
  assert.equal(creates, 0)
  assert.equal(await readFile(engine.operations.file, 'utf8'), operationBytes)
  assert.equal(await readFile(engine.state.file, 'utf8'), stateBytes)
})

test('协同工单按成员实例的有效执行说明、后端与模型运行', async () => {
  const { engine, ticket } = makeEngine({ ticket: { collaboration: {
    collaborationId: 'C-000001', planId: 'P-000001', taskId: 'PT-000001', instanceId: 'A-000001' } } })
  engine.coordination = { collaborationView: () => ({ id: 'C-000001', status: 'active', budget: {} }), reserveRun: async () => {}, settleRun: async () => {} }
  engine.roles = {
    allInstances: () => [{
      id: 'A-000001', name: '实现成员', roleId: 'R-000001', roleVersion: 2, backend: 'claude',
      model: { provider: 'provider-a', model: 'model-a' },
      effectiveBrief: { workType:'development',
        backend: 'claude', model: { provider: 'provider-a', model: 'model-a' },
        prompt: '角色提示词：按岗位实现', summary: '实现岗', skills: ['SKILL-A'],
        responsibilities: '实现登录修复', norms: '必须运行单测', delivery: '交付改动与证据', dataScope: '当前工作树',
      },
    }],
    roleDetail: () => ({ id: 'R-000001', status: 'active', workType: 'development' }),
  }
  const workerOptions = []
  const cliOptions = []
  const { deps } = fakeDeps({
    probeInstance: async () => ({ state: 'available' }),
    runWorker: async options => { workerOptions.push(options); return { sessionId: 'w', text: 'done', timedOut: false, toolCalls: [] } },
    runCliWorker: async options => { cliOptions.push(options); return { sessionId: 'c', text: 'done', timedOut: false, toolCalls: [], backend: options.backend } },
  })
  engine.readConfig = () => ({ exists: true, error: undefined, tokens: {},
    config: { ...config, executor: { ...config.executor, workers: { claude: {} }, routing: { defaultBackend: 'dsh' } } } })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps })
  assert.equal(run.botId, 'instance:a-000001')
  assert.equal(run.dispatch.source, 'collab-instance')
  assert.equal(run.route.backend, 'claude')
  assert.equal(workerOptions.length, 0)
  assert.equal(cliOptions.length, 1)
  assert.equal(cliOptions[0].backend, 'claude')
  assert.equal(cliOptions[0].model, 'model-a')
  assert.ok(cliOptions[0].promptSections.some(section => section.text.includes('角色提示词：按岗位实现')))
  assert.ok(cliOptions[0].promptSections.some(section => section.text.includes('SKILL-A')))
  assert.match(cliOptions[0].systemPrompt, /实现登录修复/)
  assert.match(cliOptions[0].systemPrompt, /必须运行单测/)
  assert.match(cliOptions[0].systemPrompt, /A-000001/)
})

test('协同工单忽略旧 token 上限并回写 usage 到协同台账', async () => {
  const makeCollabEngine = (budget, record) => {
    const { engine, ticket } = makeEngine({ ticket: { collaboration: {
      collaborationId: 'C-000001', planId: 'P-000001', taskId: 'PT-000001', instanceId: 'A-000001',
      instanceTaskId: 'IT-000001' } } })
    const actions = []
    engine.roles = {
      allInstances: () => [{ id: 'A-000001', name: '成员', roleId: 'R-000001', roleVersion: 1, backend: 'dsh',
        effectiveBrief: { backend: 'dsh', workType: 'development', prompt: '实现角色提示词', responsibilities: '实现需求并修改代码', norms: '遵循仓库规范', delivery: '代码改动与测试', dataScope: '范围' } }],
      roleDetail: () => ({ id: 'R-000001', status: 'active', workType: 'development' }),
      instanceAction: async (...args) => { actions.push(args); return { ok: true } },
    }
    const updates = []
    engine.coordination = {
      collaborationView: () => ({ id: 'C-000001', status: 'active', budget }),
      reserveRun: async () => {},
      settleRun: async (...args) => { record?.push(args); return {} },
      updateTask: async (...args) => { updates.push(args); return {} },
    }
    return { engine, ticket, actions, updates }
  }
  for (const view of [() => { throw new Error('unreadable') }, () => ({ id: 'C-000001', status: 'paused' })]) {
    const charges = []
    const unavailable = makeCollabEngine({}, charges)
    unavailable.engine.coordination.collaborationView = view
    const refused = await executeTicket({ ctx: hostCtx(), engine: unavailable.engine, ticketId: unavailable.ticket.id,
      dryRun: true, deps: fakeDeps().deps })
    assert.equal(refused.errorI18n?.code, 'coordination.execution-unavailable')
    assert.deepEqual(charges, [])
    assert.deepEqual(unavailable.updates, [])
  }
  const blocked = makeCollabEngine({ maxTokens: 100, usedTokens: 100 })
  const blockedRun = await executeTicket({ ctx: hostCtx(), engine: blocked.engine, ticketId: blocked.ticket.id,
    dryRun: true, deps: fakeDeps().deps })
  assert.notEqual(blockedRun.stopReason, 'budget')

  const blockedRuns = makeCollabEngine({ maxTokens: 100, usedTokens: 0, maxRuns: 2, usedRuns: 2 })
  const blockedRunsRun = await executeTicket({ ctx: hostCtx(), engine: blockedRuns.engine, ticketId: blockedRuns.ticket.id,
    dryRun: true, deps: fakeDeps().deps })
  assert.equal(blockedRunsRun.status, 'failed')
  assert.equal(blockedRunsRun.errorI18n?.code, 'coordination.executor-runs-exhausted')
  assert.equal(blockedRunsRun.stopReason, 'budget')

  const recorded = []
  const allowed = makeCollabEngine({ maxTokens: 100, usedTokens: 0 }, recorded)
  const deps = fakeDeps({
    runWorker: async () => ({ sessionId: 'worker-usage', timedOut: false, text: 'done', toolCalls: [],
      usage: { input_tokens: 40, output_tokens: 60, total_tokens: 100 } }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine: allowed.engine, ticketId: allowed.ticket.id,
    dryRun: true, deps: deps.deps })
  assert.equal(run.status, 'dry-run')
  assert.equal(run.usage.total_tokens, 100)
  assert.deepEqual(recorded, [['C-000001', run.id, 'consumed', 100]])
  const runRecord = allowed.actions.find(args => args[1] === 'run.record')
  assert.equal(runRecord?.[2]?.run?.tokens, 100)
  assert.equal(runRecord?.[2]?.run?.id, run.id)
  assert.ok(allowed.actions.some(args => args[1] === 'task.update' && args[2]?.taskId === 'IT-000001'))
  assert.ok(allowed.updates.some(args => args[1] === 'PT-000001'))
})

test('P0 late execution result keeps its original plan id so it cannot mutate a newer plan task', async () => {
  const { engine, ticket } = makeEngine({ ticket: { collaboration: {
    collaborationId: 'C-000001', planId: 'P-OLD', taskId: 'PT-000001' } } })
  const updates = []
  engine.coordination = {
    collaborationView: () => ({ id: 'C-000001', status: 'active', budget: {} }),
    reserveRun: async () => {},
    settleRun: async () => {},
    updateTask: async (...args) => { updates.push(args); return {} },
  }
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fakeDeps().deps })
  assert.equal(run.status, 'dry-run')
  const update = updates.find(args => args[1] === 'PT-000001')
  assert.ok(update, 'the member settlement reaches the collaboration ledger')
  assert.equal(update[2].planId, 'P-OLD', 'late result must carry the plan revision it ran for')
})

function methodEngine(method) {
  const { engine, ticket } = makeEngine()
  const loaded = normalizeRepos({
    ...config,
    repos: [{ id: 'web-app', name: 'web-app', kind: 'web', repo: '/tmp/repo', gates: [], method }],
  })
  engine.readConfig = () => ({ exists: true, config: loaded, tokens: { octo: 'tok', gitlab: undefined } })
  return { engine, ticket, loaded }
}

const METHOD_OVERRIDE = {
  checks: {
    spec: 'node checks/spec.mjs',
    trace: 'node checks/trace.mjs',
    architecture: 'node checks/arch.mjs',
    docs: 'node checks/docs.mjs',
  },
}

test('method checks merge into the executor gate phase without editing repo.gates and overrides run in the worktree', async () => {
  const { engine, ticket, loaded } = methodEngine(METHOD_OVERRIDE)
  assert.equal(loaded.repos[0].methodExplicitlyConfigured, true)
  const fake = fakeDeps()
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.status, 'dry-run')
  const names = run.gates.map(gate => gate.name)
  assert.deepEqual(names, ['method:spec', 'method:trace', 'method:architecture', 'method:docs'])
  for (const gate of run.gates) {
    assert.equal(gate.exitCode, 0)
    assert.equal(gate.override, true)
    assert.match(gate.command, /^node checks\//)
    assert.equal(gate.timedOut, false)
    assert.equal(typeof gate.durationMs, 'number')
  }
  const stepNames = run.steps.map(step => step.name)
  for (const name of ['gate:method:spec', 'gate:method:trace', 'gate:method:architecture', 'gate:method:docs']) {
    assert.ok(stepNames.includes(name), name)
  }
  // The override commands receive the candidate worktree path through runCommand, not the repo root.
  assert.ok(fake.calls.commands.includes('node checks/spec.mjs'))
})

test('method enforce failure blocks commit, push and delivery with gate_failed classification', async () => {
  const { engine, ticket } = methodEngine(METHOD_OVERRIDE)
  const fake = fakeDeps({
    runCommand: async (command) => ({
      exitCode: command.includes('trace') ? 1 : 0,
      timedOut: false,
      durationMs: 3,
      output: command.includes('trace') ? 'trace: scenario AC-001-H01 uncovered' : 'ok',
    }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: false, deps: fake.deps })
  assert.equal(run.status, 'waiting_for_human')
  assert.equal(run.stopReason, 'gate_failed')
  assert.equal(run.errorCode, 'gate_failed')
  assert.equal(run.pendingGate.name, 'method:trace')
  assert.equal(run.pendingGate.exitCode, 1)
  assert.match(run.pendingGate.outputTail, /AC-001-H01 uncovered/)
  assert.equal(ticket.status, 'gate-blocked')
  assert.equal(fake.calls.commits.length, 0)
  assert.equal(fake.calls.pushes.length, 0)
  assert.equal(run.gates.at(-1).name, 'method:trace')
  assert.equal(run.gates.at(-1).exitCode, 1)
})

test('method shadow failure records a non-blocking warning and does not park the ticket', async () => {
  const { engine, ticket } = methodEngine({ ...METHOD_OVERRIDE, mode: 'shadow' })
  const fake = fakeDeps({
    runCommand: async (command) => ({
      exitCode: command.includes('docs') ? 1 : 0,
      timedOut: false,
      durationMs: 2,
      output: command.includes('docs') ? 'docs: missing fragment' : 'ok',
    }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.status, 'dry-run')
  assert.equal(run.stopReason, 'done')
  const docs = run.gates.find(gate => gate.name === 'method:docs')
  assert.equal(docs.exitCode, 1)
  assert.equal(docs.shadow, true)
  assert.equal(docs.state, 'warn')
  assert.equal(run.steps.filter(step => step.name === 'gate:method:docs').at(-1)?.state, 'warn')
  assert.deepEqual(run.pendingGate, undefined)
})

test('legacy ac-table repositories without explicit method config keep the gate outputs unchanged', async () => {
  const { engine, ticket } = makeEngine()
  const fake = fakeDeps({
    runCommand: async (command) => ({ exitCode: 0, timedOut: false, durationMs: 1, output: 'ok' }),
  })
  const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: fake.deps })
  assert.equal(run.status, 'dry-run')
  assert.ok(run.gates.every(gate => !String(gate.name).startsWith('method:')))
  assert.ok(run.steps.every(step => !String(step.name).startsWith('gate:method:')))
})

test('defaults filled by loadLiveConfig do not count as an explicit method config', () => {
  const repo = { id: 'legacy', methodExplicitlyConfigured: false }
  const config = { method: { profile: 'sa-method@1', mode: 'enforce' }, methodExplicitlyConfigured: false }
  assert.equal(methodGatePlanOf({ repo, config }).enabled, false)
  assert.equal(methodGatePlanOf({ repo, config: { ...config, methodExplicitlyConfigured: true } }).enabled, true)
})

test('GitLab change workflow stops before merge despite global auto-merge', async () => {
  const { engine, ticket } = autoMergeEngine()
  ticket.workflow = { stopAtMr: true }
  const gitlab = fakeGitlab({ mr: { iid: 7, state: 'opened', sha: 'abc123' },
    mrPipelines: [{ id: 11, status: 'success', sha: 'abc123' }] })
  let calls = 0
  gitlab.mergeMergeRequest = async () => { calls++ }
  await refreshTicketCi({ engine, ticketId: ticket.id, deps: { createGitlabClient: () => gitlab } })
  assert.equal(calls, 0)
  assert.equal(ticket.status, 'ci-passed')
})

test('workflow preserves a complete final JSON fence beyond the 20k ticket preview', async () => {
  const { deliveredReportText } = await import('./executor.js')
  const { strictJsonObjectOf } = await import('./workflow-run.js')
  const text = 'x'.repeat(20000) + '\n```json\n{"scope":"AP"}\n```'
  assert.equal(strictJsonObjectOf(deliveredReportText(text, { key: 'ap' })).parsed.scope, 'AP')
  assert.equal(deliveredReportText(text, null).length, 20000)
  assert.throws(() => deliveredReportText(text.repeat(6), { key: 'ap' }), /100000/)
})

test('worktree failure releases only the never-started workflow reservation', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'ap-worktree-'))
  try {
    const { engine, ticket } = repairEngine({ stateDir, maxRepairRounds: 0 })
    ticket.goalId = 'G-ap'
    ticket.workflow = { goalId: 'G-ap', nodeId: 'implement', key: 'ap-prepare', deliverable: 'change' }
    const settled = []
    engine.goals = { notesFor: async () => '', correctionsFor: () => [], list: () => [],
      workflowFor: async () => ({ settleAttempt: async (...args) => settled.push(args) }) }
    const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, workflowHold: true,
      trigger: 'auto', deps: fakeDeps({ prepareWorktree: async () => { throw new Error('cannot lock ref') } }).deps })
    assert.equal(run.stopReason, 'prepare_failed')
    assert.deepEqual(settled, [['ap-prepare', 'released']])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('explicit quota failure parks the backend until a successful manual retry', async () => {
  const { engine, ticket } = makeEngine()
  let calls = 0
  const fake = fakeDeps({ runWorker: async () => ({ sessionId: 'w', timedOut: false, text: 'ok', toolCalls: [],
    error: ++calls === 1 ? 'insufficient_quota' : undefined }) })
  const execute = trigger => executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, trigger, deps: fake.deps })
  assert.equal((await execute('auto')).stopReason, 'backend_quota')
  assert.equal(engine.state.tickets[ticket.id].status, 'ready')
  assert.equal(engine.state.tickets[ticket.id].quotaWait.autoResume, false)
  assert.equal(engine.state.tickets[ticket.id].autoRetry, undefined)
  assert.equal((await execute('auto')).status, 'skipped')
  assert.equal(calls, 1)
  await execute('manual')
  assert.equal(calls, 2)
  assert.equal(engine.state.backendQuotas.dsh, undefined)
  assert.equal(engine.state.tickets[ticket.id].quotaWait, null)
})

test('AC-CONFIG-PREVIEW-02 new run uses newly saved effective settings while the in-flight run keeps its snapshot', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'superagent-executor-settings-'))
  try {
    const raw = {
      ...config,
      executor: { ...config.executor, maxConcurrent: 2, routing: { defaultBackend: 'dsh' }, workers: { dsh: { enabled: true } } },
      repos: [{ id: 'ebs', name: 'ebs', kind: 'external', repo: '/tmp/repo', baseBranch: 'dev',
        featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', verifyMode: 'manual', acceptance: 'merged',
        gates: [{ name: 'standards', command: 'true', onFail: 'manual' }, { name: 'backend', command: 'true', onFail: 'manual' },
          { name: 'frontend', command: 'true', onFail: 'manual' }],
        gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api', ci: false },
        workflow: { execution: {assistance:{mode:'off',roles:[]}}, nodeRoles: {}, stageRoles: {} } }],
    }
    await writeFile(join(stateDir, 'live.json'), JSON.stringify(raw))
    const { engine, ticket } = makeEngine()
    engine.readConfig = () => loadLiveConfig(stateDir)
    engine.state.tickets.tkt_second = { ...ticket, id: 'tkt_second', title: '第二张工单', status: 'queued',
      links: { branch: null, mergeRequest: null, pipeline: null } }

    let release
    const gate = new Promise(resolve => { release = resolve })
    let started
    const entered = new Promise(resolve => { started = resolve })
    let calls = 0
    const blockingWorker = async () => {
      calls += 1
      if (calls === 1) { started(); await gate }
      return { sessionId: 'worker-tkt_test', timedOut: false, text: 'ok', toolCalls: ['bash', 'edit'] }
    }
    const firstDeps = fakeDeps({ runWorker: blockingWorker })
    const firstPromise = executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: firstDeps.deps })
    await entered
    assert.equal(ticket.status, 'working')

    const saved = await updateLiveConfig(stateDir, {
      'executor.maxConcurrent': 5,
      'repos.ebs.workflow.execution.assistance.mode': 'on-demand',
      'repos.ebs.workflow.nodeRoles': { implement: 'oracle-dev' },
    }, { context: { running: 1 } })
    assert.equal(saved.effective['executor.maxConcurrent'], 5)
    assert.deepEqual(saved.preview.map(row => row.key), ['budget', 'assistance:ebs', 'roles:ebs:nodeRoles'])
    assert.equal(saved.preview[0].values.running, 1)

    const second = await executeTicket({ ctx: hostCtx(), engine, ticketId: 'tkt_second', dryRun: true, deps: fakeDeps().deps })
    assert.equal(second.status, 'dry-run')
    assert.equal(second.settings.maxConcurrent, 5)
    assert.equal(second.settings.repos.ebs.workflow.execution.assistance.mode, 'on-demand')
    assert.deepEqual(second.settings.repos.ebs.workflow.nodeRoles, { implement: 'oracle-dev' })

    release()
    const first = await firstPromise
    assert.equal(first.status, 'dry-run')
    assert.equal(first.settings.maxConcurrent, 2)
    assert.equal(first.settings.repos.ebs.workflow.execution.assistance.mode, 'off')
    assert.deepEqual(first.settings.repos.ebs.workflow.nodeRoles, {})
    const history = await listLiveConfigHistory(stateDir)
    assert.deepEqual(history[0].preview, saved.preview)
    assert.equal(history[0].effective['executor.maxConcurrent'], 5)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

// Use the controller's real dispatch arguments, not an imitation of the manual ticket endpoint.
test('D-11: automatic draft delivers the complete report contract once', async t => {
  const { WorkflowStore } = await import('./workflow-store.js')
  const { instantiateNodes, templateOf } = await import('./workflow.js')
  const { advanceWorkflow } = await import('./workflow-run.js')
  const { hasWorkflowContext, ticketContentDigest, ticketGuardInputsFromTicket } = await import('./role-guard.js')
  const objective = '修复工作流轮次上限与重试逻辑。解决目标轮次上限与工作流台账不同步、轮次耗尽后重复重试仍消耗工单配额的问题。支持在仓库上限内授权调整轮次并记录审计。'
  const goal = { id: 'G-94', objective, state: 'active', mode: 'delivery', repoId: 'r1', workflowRef: { contractRevision: 1 } }
  const { engine, doc } = makeEngine()
  engine.readConfig = () => ({ exists: true, config: { ...config,
    defaultRepo: 'r1', repos: [{ ...config.repos[0], id: 'r1', workflow: { enabled: false } }] }, tokens: { octo: 'tok' } })
  engine.stateDir = await mkdtemp(join(tmpdir(), 'd11-'))
  t.after(() => rm(engine.stateDir, { recursive: true, force: true }))
  engine.ctx = hostCtx()
  const store = new WorkflowStore({ stateDir: engine.stateDir, goalId: goal.id })
  await store.load()
  await store.claim('test')
  const template = templateOf('change')
  await store.atomic(state => {
    state.template = { id: template.id, version: template.version, digest: template.digest }
    state.nodes = instantiateNodes(template)
    state.contract = { goalLocal: true, target: '', acs: [], acIds: [] }
    state.status = 'active'
    return state
  })
  const calls = []
  const { deps } = fakeDeps({ changedPaths: async () => [], runWorker: async options => {
    calls.push(options)
    return { sessionId: 'test', text: '分析报告', timedOut: false, toolCalls: [] }
  } })
  let dispatch
  const advanced = await advanceWorkflow({ engine, store, goal, deps: {
    createTicket: async ({ goalId, title, body, workflow, route }) => {
      const ticket = { id: 'tkt_d11', title, body, goalId, workflow, status: 'queued', routeSelection: route, links: {} }
      doc.tickets[ticket.id] = ticket
      return ticket
    },
    executeTicket: options => { dispatch = options },
  } })
  assert.ok(dispatch, JSON.stringify(advanced))
  assert.equal(dispatch.trigger, 'auto')
  const ticket = doc.tickets[dispatch.ticketId]
  assert.ok(hasWorkflowContext(ticket))
  const original = structuredClone(ticket)
  const run = await executeTicket({ ...dispatch, deps, dryRun: true })
  assert.equal(run.status, 'closed', run.error)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].readOnly, true)
  assert.equal(calls[0].task.split(objective).length, 2)
  assert.match(calls[0].task, /acceptanceCriteria/)
  assert.doesNotMatch(calls[0].task, /按仓库规范完成改动/)

  assert.equal(store.ensureLoaded().budget.reservations.length, 1)
})

test('request_assistance closes a clean worker before delivery; changed files cannot be discarded',async()=>{
  for(const dirty of [false,true]){
    const {engine,ticket}=makeEngine({ticket:{title:'调查',body:'分析需求',routeSelection:{deliverable:'report'},
      workflow:{allowHelp:true,nodeId:'draft-requirements',attempt:1,inputDigest:'d1',
        node:{id:'draft-requirements',taskRole:'draft-requirements',lifecycleStage:'requirements',
          deliverable:'report',botId:'generalist',inputDigest:'d1'}}}})
    const fake=fakeDeps({changedPaths:async()=>dirty?['dirty.js']:[],runWorker:async()=>({sessionId:'ask',
      text:JSON.stringify({request_assistance:{requestedLevel:'L1'}}),timedOut:false,toolCalls:[]})})
    const run=await executeTicket({ctx:hostCtx(),engine,ticketId:ticket.id,dryRun:true,deps:fake.deps})
    const result=engine.state.tickets[ticket.id]
    if(dirty){assert.equal(result.helpRequest,undefined);assert.notEqual(result.status,'closed')}
    else {
      assert.equal(run.stopReason,'request_assistance')
      assert.equal(result.status,'closed')
      assert.equal(result.helpRequest.requestedLevel,'L1')
      assert.equal(run.gates,undefined)
    }
  }
})

test('managed action protocol routes the actual worker response before normal report delivery',async()=>{
  for (const action of ['complete','blocked','request_specialist','request_collaboration','invalid']) {
    const {engine,ticket}=makeEngine({ticket:{title:'调查',body:'分析需求',routeSelection:{deliverable:'report'},
      workflow:{allowHelp:true,actionProtocol:1,nodeId:'draft-requirements',attempt:1,inputDigest:'d1',
        node:{id:'draft-requirements',taskRole:'draft-requirements',lifecycleStage:'requirements',
          deliverable:'report',botId:'generalist',inputDigest:'d1'}}}})
    const result={action,reason:'调查发现独立证据不足',problem:'date',attempted:['checked'],requiredRoles:['investigator'],
      expectedOutput:'lines',report:action==='complete'?'完成调查，核实了现有测试与代码路径。':''}
    const fake=fakeDeps({changedPaths:async()=>[],runWorker:async()=>({sessionId:'ask',
      text:JSON.stringify(result),timedOut:false,toolCalls:[]})})
    const run=await executeTicket({ctx:hostCtx(),engine,ticketId:ticket.id,dryRun:true,deps:fake.deps})
    const saved=engine.state.tickets[ticket.id]
    if(action==='invalid') { assert.equal(run.stopReason,'agent_action_invalid'); continue }
    assert.equal(run.agentAction.action,action)
    if(action==='complete') assert.equal(saved.links.report.text,result.report)
    else if(action==='blocked') assert.equal(saved.status,'awaiting-answer')
    else {
      assert.equal(saved.helpRequest.requestedLevel,action==='request_specialist'?'L1':'L2')
      assert.equal(run.stopReason,'request_assistance')
    }
  }
})

test('gate repair re-evaluates the action and stops before publication when blocked',async t=>{
  const {engine,ticket}=repairEngine({stateDir:await withStateDir(t)})
  ticket.workflow={allowHelp:true,actionProtocol:1,taskRole:'implement'}
  const workers=scriptedWorkers([{...mainWorker,text:JSON.stringify({action:'complete',reason:'implemented',report:'changed files'})},
    options=>({...repairWorker(options),text:JSON.stringify({action:'blocked',reason:'need test data'})})])
  const run=await executeTicket({ctx:hostCtx(),engine,ticketId:ticket.id,dryRun:true,
    deps:fakeDeps({runWorker:workers.runWorker,runCommand:gateScript({mvnFailures:1}).runCommand}).deps})
  assert.equal(run.stopReason,'waiting_for_human',JSON.stringify(run.error))
  assert.equal(run.pendingQuestion.question,'need test data')
})
