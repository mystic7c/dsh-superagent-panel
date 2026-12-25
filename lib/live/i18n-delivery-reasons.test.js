import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { answerTicket, executeTicket, restoreTicketCandidate, resumeTicket } from './executor.js'
import { Engine } from './engine.js'

const config = {
  enabled: true,
  repo: '/tmp/repo', baseBranch: 'dev', featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', pollSeconds: 10,
  defaultRepo: 'p', repos: [{ id: 'p', repo: '/tmp/repo', baseBranch: 'dev', featurePrefix: 'feature/',
    worktreeRoot: '/tmp/wt', gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api' } }],
  octo: { watchChatIds: ['chat-1'], channelType: 2, allowSenderIds: [], allowAnyHuman: true, cliPath: '/bin/true' },
  gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api' },
  eval: { mode: 'rules' },
  executor: { enabled: true, allowPush: true, allowReply: false, workers: { dsh: {} }, gates: ['standards', 'backend', 'frontend'],
    timeoutMs: 60_000, gateTimeoutMs: 60_000, model: null },
}

function hostCtx() {
  return {
    get(name) {
      if (name === 'agentPresets') return { resolve: async () => ({ id: 'standard', tools: [] }) }
      if (name === 'web') return { searchReady: () => true, fetchReady: () => true }
      return undefined
    },
  }
}

function makeExecutorEngine({ ticketOverrides = {}, runs = [], stateDir } = {}) {
  const ticket = {
    id: 'tkt_i18n', title: 'i18n 原因双发', body: '补齐程序原因 twin', status: 'queued',
    createdAt: '2026-11-04T00:00:00.000Z', updatedAt: '2026-11-04T00:00:00.000Z', assignments: [],
    origin: { channelId: 'chat-1', channelType: 2, triggerId: 'trg_1', decisionId: 'dec_1', threadKey: 'octo:chat-1' },
    links: { branch: null, mergeRequest: null, pipeline: null }, ...ticketOverrides,
  }
  const doc = { tickets: { [ticket.id]: ticket }, runs: runs.map(entry => ({ ...entry })) }
  const engine = {
    stateDir,
    readConfig: () => ({ exists: true, config, tokens: { octo: 'tok', gitlab: undefined }, error: undefined }),
    state: { tickets: doc.tickets, get runs() { return doc.runs }, atomic: async mutate => mutate(doc) },
    isStopRequested: id => Boolean(engine.state.tickets[id]?.stopRequested),
    requestStop: async (id, { by, note } = {}) => {
      const entry = engine.state.tickets[id]
      if (!entry) return { missing: true }
      entry.stopRequested = { at: new Date().toISOString(), ...(by ? { by } : {}), ...(note ? { note } : {}) }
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

test('executor gate retry refusal carries invalidI18n and keeps the Host Chinese text verbatim', async () => {
  const run = { id: 'run_gate', workflowHoldRequested: false, pendingGate: { name: 'backend' } }
  const { engine, ticket } = makeExecutorEngine({
    ticketOverrides: { id: 'tkt_gate', status: 'gate-blocked', runId: 'run_gate',
      workflow: { deliverable: 'change' }, links: {} },
    runs: [run],
  })
  const result = await resumeTicket({ engine, ticketId: ticket.id, action: 'retry' })
  assert.equal(result.invalid, '原闸门运行没有可重试的工作树')
  assert.deepEqual(result.invalidI18n, { code: 'executor.gate-retry-no-worktree' })
})

test('executor merge-repair precondition carries an i18n twin without altering the thrown message', async () => {
  const { engine, ticket } = makeExecutorEngine({
    ticketOverrides: { id: 'tkt_merge', status: 'working', links: {} },
  })
  await assert.rejects(
    () => executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, trigger: 'merge-repair', deps: {} }),
    error => {
      assert.equal(error.message, '工单 tkt_merge 当前没有可自动修复的合并冲突（状态 working）')
      assert.equal(error.httpStatus, 409)
      assert.equal(error.code, 'merge_repair_unavailable')
      assert.deepEqual(error.i18n, { code: 'executor.merge-repair-no-conflict',
        values: { ticket: 'tkt_merge', status: 'working' } })
      return true
    })
})

test('executor corrupt bot file surfaces error/errorI18n and report/textI18n from the real executeTicket path', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'i18n-delivery-'))
  try {
    await writeFile(join(stateDir, 'worker-bots.json'), '{')
    const { engine, ticket } = makeExecutorEngine({ stateDir })
    const run = await executeTicket({ ctx: hostCtx(), engine, ticketId: ticket.id, dryRun: true, deps: {} })
    const file = join(stateDir, 'worker-bots.json')
    const twin = { code: 'executor.bot-file-corrupt', values: { detail: 'Bot 文件不是合法 JSON', file } }
    assert.equal(run.status, 'failed')
    assert.equal(run.error, `Bot 文件不是合法 JSON（${file}）`)
    assert.deepEqual(run.errorI18n, twin)
    const report = ticket.assignments.at(-1).report
    assert.equal(report.state, 'failed')
    assert.deepEqual(report.textI18n, twin)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('executor answer refusals carry invalidI18n for wrong status and empty text', async () => {
  const wrong = makeExecutorEngine({ ticketOverrides: { id: 'tkt_answer', status: 'working' } })
  const refused = await answerTicket({ engine: wrong.engine, ticketId: wrong.ticket.id, answer: '补充' })
  assert.equal(refused.invalid, '工单 tkt_answer 当前状态是 working，只有正在等待回答的工单可以提交回答')
  assert.deepEqual(refused.invalidI18n, { code: 'executor.answer-wrong-status',
    values: { ticket: 'tkt_answer', status: 'working' } })
  const blank = makeExecutorEngine({ ticketOverrides: { id: 'tkt_answer', status: 'awaiting-answer' } })
  const empty = await answerTicket({ engine: blank.engine, ticketId: blank.ticket.id, answer: '   ' })
  assert.equal(empty.invalid, '请先填写回答')
  assert.deepEqual(empty.invalidI18n, { code: 'executor.answer-empty' })
})

test('executor rework errors carry i18n twins straight from restoreTicketCandidate', async () => {
  const missing = makeExecutorEngine({ ticketOverrides: { id: 'tkt_rework' } })
  await assert.rejects(
    () => restoreTicketCandidate({ engine: missing.engine, ticketId: 'tkt_missing' }),
    error => {
      assert.equal(error.message, '未知工单：tkt_missing')
      assert.deepEqual(error.i18n, { code: 'executor.rework-unknown-ticket', values: { ticket: 'tkt_missing' } })
      return true
    })
  const bare = makeExecutorEngine({ ticketOverrides: { id: 'tkt_rework', runId: 'run_rework' },
    runs: [{ id: 'run_rework' }] })
  await assert.rejects(
    () => restoreTicketCandidate({ engine: bare.engine, ticketId: bare.ticket.id }),
    error => {
      assert.equal(error.message, '工单 tkt_rework 没有冻结过的候选：先跑一次（或在发布时）让执行器冻结候选')
      assert.deepEqual(error.i18n, { code: 'executor.rework-no-candidate', values: { ticket: 'tkt_rework' } })
      return true
    })
  const noWorktree = makeExecutorEngine({ ticketOverrides: { id: 'tkt_rework', runId: 'run_rework' },
    runs: [{ id: 'run_rework', candidate: { id: 'cand_1', commit: 'abc1234' } }] })
  await assert.rejects(
    () => restoreTicketCandidate({ engine: noWorktree.engine, ticketId: noWorktree.ticket.id }),
    error => {
      assert.equal(error.message, '工单 tkt_rework 的运行没有记录工作树')
      assert.deepEqual(error.i18n, { code: 'executor.rework-no-worktree', values: { ticket: 'tkt_rework' } })
      return true
    })
})

async function withRealEngine(acceptance, run) {
  const dir = await mkdtemp(join(tmpdir(), 'i18n-engine-'))
  try {
    const repo = join(dir, 'repo')
    await mkdir(repo, { recursive: true })
    await writeFile(join(dir, 'live.json'), JSON.stringify({
      enabled: false,
      octo: { watchChatIds: ['chat-1'], channelType: 2, allowSenderIds: ['u1'] },
      repos: [{ id: 'web', name: 'Web', repo, verifyMode: 'manual', acceptance,
        gitlab: { targetBranch: 'develop' } }],
    }, null, 2))
    const engine = new Engine({ stateDir: dir, log: () => {}, deps: {} })
    await engine.load()
    await run(engine, dir)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

test('engine acceptance refusal carries invalidI18n for deployed and merged repositories', async () => {
  await withRealEngine('deployed', async engine => {
    engine.state.tickets.tkt_acc = { id: 'tkt_acc', status: 'working', repoId: 'web' }
    const result = await engine.acceptTicket({ ticketId: 'tkt_acc' })
    assert.equal(result.invalid, '工单 tkt_acc 当前状态是 working，只有已部署 UAT 的工单可以验收')
    assert.deepEqual(result.invalidI18n, { code: 'engine.accept-needs-deployed',
      values: { ticket: 'tkt_acc', status: 'working' } })
  })
  await withRealEngine('merged', async engine => {
    engine.state.tickets.tkt_acc = { id: 'tkt_acc', status: 'working', repoId: 'web' }
    const result = await engine.acceptTicket({ ticketId: 'tkt_acc' })
    assert.equal(result.invalid, '工单 tkt_acc 当前状态是 working，Web 需要 MR 合入 develop 后才能验收')
    assert.deepEqual(result.invalidI18n, { code: 'engine.accept-needs-merge',
      values: { ticket: 'tkt_acc', status: 'working', repo: 'Web', target: 'develop' } })
  })
})

test('engine revision and stop refusals carry invalidI18n alongside the Host text', async () => {
  await withRealEngine('deployed', async engine => {
    engine.state.tickets.tkt_rev = { id: 'tkt_rev', status: 'working', repoId: 'web' }
    const blank = await engine.addRevision('tkt_rev', '   ')
    assert.equal(blank.invalid, '追加要求不能为空')
    assert.deepEqual(blank.invalidI18n, { code: 'engine.revision-empty' })
    const working = await engine.addRevision('tkt_rev', '再补一条')
    assert.equal(working.invalid, '工单正在执行，等这一轮结束后再追加要求')
    assert.deepEqual(working.invalidI18n, { code: 'engine.revision-while-working' })
    engine.state.tickets.tkt_rev.status = 'awaiting-answer'
    const waiting = await engine.addRevision('tkt_rev', '再补一条')
    assert.deepEqual(waiting.invalidI18n, { code: 'engine.revision-awaiting-answer' })
    engine.state.tickets.tkt_rev.status = 'closed'
    const ended = await engine.addRevision('tkt_rev', '再补一条')
    assert.deepEqual(ended.invalidI18n, { code: 'engine.revision-ended' })
    engine.state.tickets.tkt_stop = { id: 'tkt_stop', status: 'ready', repoId: 'web' }
    const stopped = await engine.requestStop('tkt_stop')
    assert.equal(stopped.invalid, '工单当前状态为 ready，没有可停止的执行')
    assert.deepEqual(stopped.invalidI18n, { code: 'engine.stop-no-execution',
      values: { status: 'ready' } })
  })
})

test('engine repo lookup errors expose error.i18n without changing the thrown message', async () => {
  await withRealEngine('deployed', async engine => {
    await assert.rejects(() => engine.probeRepo('nope'), error => {
      assert.equal(error.message, '未知仓库：nope')
      assert.equal(error.httpStatus, 404)
      assert.deepEqual(error.i18n, { code: 'engine.repo-unknown', values: { repoId: 'nope' } })
      return true
    })
  })
})
