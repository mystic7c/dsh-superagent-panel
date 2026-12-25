import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeTicket } from './executor.js'
import { OperationStore } from './operations.js'
import { Engine } from './engine.js'
import { SiteOwnershipError, SiteOwnershipStore } from './site-ownership.js'
import { createReadonlySite } from './candidate.js'
import { git } from './repo.js'

const exec = promisify(execFile)

async function makeRepo(t) {
  const root = await mkdtemp(join(tmpdir(), 'tkt-bbaa-site-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  await mkdir(repo, { recursive: true })
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }
  await exec('git', ['init', '-q', '-b', 'dev'], { cwd: repo, env })
  await writeFile(join(repo, 'a.txt'), 'base\n')
  await exec('git', ['add', 'a.txt'], { cwd: repo, env })
  await exec('git', ['commit', '-q', '-m', 'base'], { cwd: repo, env })
  const baseSha = String(await git(['rev-parse', 'HEAD'], repo)).trim()
  return { root, repo, baseSha, worktreeRoot: join(root, 'wt'), stateDir: join(root, 'state'), env }
}

function makeEngine(repo, baseSha, id) {
  const ticket = { id, title: 'tkt', body: '改代码', status: 'queued', createdAt: '2026-01-01T00:00:00.000Z',
    repoId: 'repo-a', instanceId: 'inst-default', updatedAt: '2026-01-01T00:00:00.000Z', assignments: [],
    links: { branch: null, mergeRequest: null, pipeline: null } }
  const doc = { tickets: { [id]: ticket }, runs: [] }
  const config = { enabled: true, repo: repo.repo, baseBranch: 'dev', featurePrefix: 'feature/', worktreeRoot: repo.worktreeRoot,
    pollSeconds: 10, gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api' },
    defaultRepo: 'repo-a', repos: [{ id: 'repo-a', repo: repo.repo, baseBranch: 'dev',
      featurePrefix: 'feature/', worktreeRoot: repo.worktreeRoot, gates: ['standards'],
      gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api' } }],
    eval: { mode: 'rules' }, executor: { enabled: true, allowPush: false, allowReply: false, workers: { dsh: {} }, gates: ['standards'],
      timeoutMs: 60_000, gateTimeoutMs: 60_000, model: null } }
  const engine = {
    stateDir: repo.stateDir,
    readConfig: () => ({ exists: true, config, tokens: { octo: 'tok', gitlab: undefined }, error: undefined }),
    state: { tickets: doc.tickets, get runs() { return doc.runs }, atomic: async mutate => mutate(doc) },
    isStopRequested: ticketId => Boolean(engine.state.tickets[ticketId]?.stopRequested),
    requestStop: async () => ({ stopping: true }),
    clearStopRequest: () => true,
    pendingSiteDispatches: [], flushed: 0,
    roles: {
      allInstances: () => [{
        id: 'inst-default', name: '实现', roleId: 'R-write', roleVersion: 1, backend: 'dsh',
        effectiveBrief: { backend: 'dsh', workType: 'development', prompt: '实现', summary: '实现',
          responsibilities: '实现需求并修改代码', norms: '遵守规范', delivery: '代码改动与测试', dataScope: '当前工作树' },
      }, {
        id: 'inst-ro', name: '分析', roleId: 'R-ro', roleVersion: 1, backend: 'dsh',
        effectiveBrief: { backend: 'dsh', workType: 'analysis', prompt: '只读分析', summary: '只读分析',
          responsibilities: '只读分析并交付报告', norms: '不得修改代码', delivery: '分析报告', dataScope: '现场' },
      }],
      roleDetail: roleId => ({ id: roleId, status: 'active', workType: roleId === 'R-ro' ? 'analysis' : 'development' }),
    },
    async flushPromotedSites() { this.flushed += 1; this.pendingSiteDispatches.splice(0) },
  }
  return { engine, ticket, doc, config }
}

function depsFor(repo, wtPath, baseSha, overrides = {}) {
  return {
    prepareWorktree: async () => ({ path: wtPath, branch: 'feature/tkt_second', baseFound: true, baseSha, reused: false }),
    git: async () => baseSha,
    runWorker: async () => ({ sessionId: 'worker-tkt', timedOut: false, text: 'done', toolCalls: ['edit'] }),
    changedPaths: async () => ['src/a.js'],
    runCommand: async () => ({ exitCode: 0, timedOut: false, durationMs: 1, output: 'ok' }),
    hasChanges: async () => true,
    commitAll: async () => ({ sha: baseSha, subject: 'fix: x' }),
    assertSafeWorktree: async () => ({ paths: [] }),
    pushBranch: async () => ({ pushed: false }),
    freezeCandidate: async () => ({ id: 'cand_1', commit: 'c', tree: 't', baseSha, files: [], newFiles: [], digest: 'd' }),
    candidateDrift: async () => ({ same: true, changed: [] }),
    ...overrides,
  }
}

test('AC-WRITE-SERIALIZATION-01/02: executor queues a write on an occupied site, then claims after promotion', async t => {
  const repo = await makeRepo(t)
  await mkdir(repo.worktreeRoot, { recursive: true })
  const wtPath = join(await realpath(repo.worktreeRoot), 'tkt_second')
  const { engine, ticket } = makeEngine(repo, repo.baseSha, 'tkt_second')
  const store = new SiteOwnershipStore({ stateDir: repo.stateDir })
  await store.load()
  const seeded = await store.claim({ claimId: 'c1', ticketId: 'tkt_first', instanceId: 'inst-1', branch: 'feature/tkt_first',
    baseSha: repo.baseSha, mode: 'write', attemptId: 'a1', repo: repo.repo, path: wtPath, runId: 'r1' })
  assert.equal(seeded.claim.state, 'active')
  engine.sites = store
  const deps = depsFor(repo, wtPath, repo.baseSha)
  const ctx = { get: name => name === 'agentPresets' ? {} : undefined }
  const queued = await executeTicket({ ctx, engine, ticketId: ticket.id, dryRun: true, deps })
  assert.equal(queued.status, 'queued', JSON.stringify({ error: queued.error, errorCode: queued.errorCode, steps: queued.steps }))
  assert.equal(queued.site.state, 'queued')
  assert.equal(ticket.status, 'queued')
  assert.equal(ticket.site.state, 'queued')
  const wait = ticket.siteWait
  assert.equal(wait.ticketId, ticket.id)
  assert.equal(wait.baseSha, repo.baseSha)
  assert.equal(wait.branch, 'feature/tkt_second')
  const before = store.view()
  assert.equal(before.items.length, 1)
  assert.equal(before.items[0].claim.ticketId, 'tkt_first')
  assert.equal(before.items[0].queue.length, 1)
  assert.equal(before.items[0].queue[0].position, 1)
  assert.equal(before.items[0].queue[0].ticketId, ticket.id)
  // Releasing the occupied site promotes exactly the queued head; nothing starts until the dispatcher runs it.
  const released = await store.release({ claimId: 'c1' })
  assert.equal(released.promoted.claimId, wait.claimId)
  assert.equal(store.view().items[0].claim.ticketId, ticket.id)
  assert.equal(store.view().items[0].queue.length, 0)
  const run = await executeTicket({ ctx, engine, ticketId: ticket.id, dryRun: true, deps })
  assert.equal(run.status, 'dry-run', run.error || run.stopReason)
  assert.equal(run.site.claimId, wait.claimId)
  const live = engine.state.tickets[ticket.id]
  assert.equal(live.status, 'ready')
  assert.equal(live.site, null)
  const after = store.view()
  assert.equal(after.items[0].claim, null)
  assert.equal(after.items[0].state, 'idle')
  assert.ok(after.history.some(entry => entry.claimId === wait.claimId))
})

test('D-13: real executor settles Ticket, Run, Operations and assignment when site claim fails after Run creation', async t => {
  const repo = await makeRepo(t)
  const { engine, ticket, doc } = makeEngine(repo, repo.baseSha, 'tkt_claim_failed')
  const operations = new OperationStore(repo.stateDir)
  await operations.load()
  engine.operations = operations
  const store = new SiteOwnershipStore({ stateDir: repo.stateDir })
  await store.load()
  engine.sites = store
  // The real bridge records the task package and persists the Run before site ownership is requested.
  engine.bridge = { recordAttempt: async () => ({}), createTaskPackage: async () => ({}) }
  let createdRun = null
  store.claim = async input => {
    createdRun = operations.get(input.runId)
    assert.equal(createdRun?.status, 'running', 'Run must already be durably created before the ownership claim')
    throw new SiteOwnershipError(409, '现场归属在 Run 创建后被拒绝', 'site.claim-conflict')
  }
  await assert.rejects(() => executeTicket({ ctx: { get: name => name === 'agentPresets' ? {} : undefined }, engine, ticketId: ticket.id, dryRun: false,
    deps: depsFor(repo, join(repo.worktreeRoot, ticket.id), repo.baseSha) }),
  error => error.code === 'dispatch_blocked' && error.i18n?.code === 'site.claim-conflict')
  assert.ok(createdRun, 'the failing run reached the real site claim path')
  const durable = await operations.get(createdRun.id)
  assert.equal(durable.status, 'failed')
  assert.equal(durable.errorCode, 'dispatch_blocked')
  assert.equal(durable.dispatchFailure?.stage, 'dispatch')
  assert.equal(durable.steps.some(step => step.name === 'error'), true)
  assert.equal(durable.completedAt !== undefined, true)
  assert.equal(createdRun.id, durable.id)
  const run = durable
  assert.equal(run.status, 'failed')
  assert.equal(durable.status, 'failed')
  const live = engine.state.tickets[ticket.id]
  assert.equal(live.status, 'failed')
  assert.equal(live.runId, run.id)
  assert.equal(live.stopReason, 'dispatch_failed')
  assert.equal(live.error, '现场归属校验失败：现场归属在 Run 创建后被拒绝')
  const assignment = live.assignments.find(item => item.id === run.id)
  assert.ok(assignment, 'the failed dispatch run is recorded on the ticket assignment history')
  assert.equal(assignment.state, 'ended')
  assert.equal(assignment.report.state, 'failed')
  assert.equal(doc.runs.filter(item => item.ticketId === ticket.id && item.status === 'running').length, 0)
  assert.equal(doc.runs.find(item => item.id === run.id)?.run, undefined)
  assert.equal(store.view().items.length, 0, 'no active or queued site claim survives the failed dispatch')
})

test('AC-WRITE-SERIALIZATION-01: readonly sites are independent detached worktrees and never overwrite an existing path', async t => {
  const repo = await makeRepo(t)
  const baseDir = join(repo.root, 'readonly')
  const a = await createReadonlySite({ repo: repo.repo, dir: join(baseDir, 'a'), commit: repo.baseSha, ticketId: 'tA' })
  const b = await createReadonlySite({ repo: repo.repo, dir: join(baseDir, 'b'), commit: repo.baseSha, ticketId: 'tB' })
  assert.notEqual(a.dir, b.dir)
  assert.equal(a.manifest.kind, 'readonly-site')
  assert.equal(a.manifest.site.head, repo.baseSha)
  assert.equal(String(await git(['rev-parse', 'HEAD'], a.dir)).trim(), repo.baseSha)
  assert.equal(String(await git(['symbolic-ref', '-q', 'HEAD'], a.dir).catch(() => '')).trim(), '')
  await a.remove()
  assert.equal(await readFile(join(b.dir, 'a.txt'), 'utf8'), 'base\n')
  await assert.rejects(() => createReadonlySite({ repo: repo.repo, dir: join(baseDir, 'b'), commit: repo.baseSha }), /已存在/)
  await b.remove()
})

test('AC-WRITE-SERIALIZATION-02: site reconciliation rejects a stale expectedTarget before touching the ledger', async () => {
  const { GoalStore } = await import('./goals.js')
  let touched = false
  const goals = Object.create(GoalStore.prototype)
  goals.engine = { sites: { reconcile: async () => {
    touched = true
    return { claim: { claimId: 'claim-1', state: 'released' }, decision: { at: '2026-01-01T00:00:00.000Z' }, decisionRef: 'dec-1' }
  } } }
  goals.workflowFor = async () => ({ ensureLoaded: () => ({ contract: { revision: 2, target: 'b'.repeat(40) } }) })
  goals.refreshWorkflow = async () => {}
  const goal = { id: 'G-1', workflowRef: { template: 'change', contractRevision: 2 } }
  await assert.rejects(() => goals.reconcileWorkflowSite(goal, {
    claimId: 'claim-1', outcome: 'released', reason: '确认未启动', expectedRevision: 7,
    expectedTarget: 'a'.repeat(40), expectedSnapshot: { claimId: 'claim-1', state: 'unknown' },
    requestId: 'req-1', actor: { kind: 'operator', id: 'u1' },
  }), error => error.httpStatus === 409 && error.i18n?.code === 'goals.site-reconcile-target-changed')
  assert.equal(touched, false, 'stale expectedTarget must reject before the site ledger reconciles')
})

function reportTicket(engine, id, instanceId) {
  const ticket = engine.state.tickets[id]
  ticket.title = '分析报告'
  ticket.body = '只读分析需求并输出报告'
  ticket.routeSelection = { deliverable: 'report' }
  if (instanceId) ticket.instanceId = instanceId
  else delete ticket.instanceId
  return ticket
}

test('AC-WRITE-SERIALIZATION-01: every report run uses its own readonly site bound to a real instance', async t => {
  const repo = await makeRepo(t)
  const { engine, ticket } = makeEngine(repo, repo.baseSha, 'tkt_report')
  const store = new SiteOwnershipStore({ stateDir: repo.stateDir })
  await store.load()
  engine.sites = store
  reportTicket(engine, ticket.id, 'inst-ro')
  let prepared = 0
  let removed = 0
  const deps = depsFor(repo, join(repo.worktreeRoot, ticket.id), repo.baseSha, {
    prepareWorktree: async () => { prepared += 1; throw new Error('report must not touch the write worktree') },
    createReadonlySite: async ({ dir }) => ({ dir, manifestFile: join(dir, 'manifest.json'), remove: async () => { removed += 1 } }),
    runWorker: async () => ({ sessionId: 'worker-ro', timedOut: false, text: 'report', toolCalls: [] }),
    changedPaths: async () => [],
    hasChanges: async () => false,
  })
  const run = await executeTicket({ ctx: { get: name => name === 'agentPresets' ? {} : undefined }, engine, ticketId: ticket.id, dryRun: true, deps })
  assert.equal(run.status, 'closed', JSON.stringify({ error: run.error, errorCode: run.errorCode, steps: run.steps }))
  assert.equal(prepared, 0)
  assert.equal(removed, 1)
  const history = store.view().history
  const settled = history.find(entry => entry.ticketId === ticket.id)
  assert.equal(settled.mode, 'readonly')
  assert.equal(settled.instanceId, 'inst-ro')
  assert.equal(settled.branch, 'detached')
  assert.match(settled.path, /readonly-sites/)
  assert.equal(settled.baseSha, repo.baseSha)
})

test('AC-WRITE-SERIALIZATION-01: a report without a bound instance is refused instead of guessing one', async t => {
  const repo = await makeRepo(t)
  const { engine, ticket } = makeEngine(repo, repo.baseSha, 'tkt_report_noinst')
  const store = new SiteOwnershipStore({ stateDir: repo.stateDir })
  await store.load()
  engine.sites = store
  reportTicket(engine, ticket.id)
  let prepared = 0
  let readonly = 0
  const deps = depsFor(repo, join(repo.worktreeRoot, ticket.id), repo.baseSha, {
    prepareWorktree: async () => { prepared += 1; throw new Error('must not prepare') },
    createReadonlySite: async () => { readonly += 1; throw new Error('must not create') },
  })
  await assert.rejects(() => executeTicket({ ctx: { get: name => name === 'agentPresets' ? {} : undefined }, engine, ticketId: ticket.id, dryRun: true, deps }),
    error => error.code === 'dispatch_blocked' && error.i18n?.code === 'executor.site-instance-missing')
  assert.equal(prepared, 0)
  assert.equal(readonly, 0)
  assert.equal(store.view().items.length, 0)
})

test('AC-WRITE-SERIALIZATION-02: failed release retains the readonly site and turns the claim unknown', async t => {
  const repo = await makeRepo(t)
  const { engine, ticket } = makeEngine(repo, repo.baseSha, 'tkt_report_release')
  const store = new SiteOwnershipStore({ stateDir: repo.stateDir })
  await store.load()
  engine.sites = store
  reportTicket(engine, ticket.id, 'inst-ro')
  let removed = 0
  const deps = depsFor(repo, join(repo.worktreeRoot, ticket.id), repo.baseSha, {
    createReadonlySite: async ({ dir }) => ({ dir, manifestFile: join(dir, 'manifest.json'), remove: async () => { removed += 1 } }),
    runWorker: async () => ({ sessionId: 'worker-ro', timedOut: false, text: 'report', toolCalls: [] }),
    changedPaths: async () => [],
    hasChanges: async () => false,
  })
  store.release = async () => { throw new Error('disk full') }
  const run = await executeTicket({ ctx: { get: name => name === 'agentPresets' ? {} : undefined }, engine, ticketId: ticket.id, dryRun: true, deps })
  assert.equal(run.status, 'closed', run.error || run.stopReason)
  assert.equal(removed, 0, 'readonly site must be retained when release is not confirmed')
  const view = store.view()
  assert.equal(view.items.length, 1)
  assert.equal(view.items[0].claim.state, 'unknown')
  assert.equal(view.items[0].retained, true)
  assert.equal(engine.state.tickets[ticket.id].site?.state, 'unknown')
})

function flushEngine(store, tickets) {
  const engine = Object.create(Engine.prototype)
  const doc = { tickets, runs: [] }
  engine.disposed = false
  engine.stateDir = '/tmp/unused'
  engine.state = { tickets: doc.tickets, get runs() { return doc.runs }, atomic: async mutate => mutate(doc) }
  engine.sites = store
  engine.pendingSiteDispatches = []
  engine.pausedDispatch = false
  engine.autoCalls = []
  engine.readConfig = () => ({ exists: true, config: { enabled: true, paused: false, pausedDispatch: engine.pausedDispatch } })
  engine.log = () => {}
  engine.errorText = error => error?.message ?? String(error)
  engine.autoExecute = async ids => {
    engine.autoCalls.push([...ids])
    for (const id of ids) {
      const item = store.view().items.find(entry => entry.claim?.state === 'active' && entry.claim.ticketId === id)
      if (item) await store.release({ claimId: item.claim.claimId })
    }
    return ids
  }
  return engine
}

test('AC-WRITE-SERIALIZATION-01/02: paused promotion rolls back to the queue and resumes exactly once', async t => {
  const repo = await makeRepo(t)
  const store = new SiteOwnershipStore({ stateDir: repo.stateDir })
  await store.load()
  await store.claim({ claimId: 'c1', ticketId: 'tkt_1', instanceId: 'inst-1', branch: 'feature/tkt_1',
    baseSha: repo.baseSha, mode: 'write', attemptId: 'a1', repo: repo.repo, path: join(repo.root, 'w1'), runId: 'r1' })
  await store.claim({ claimId: 'c2', ticketId: 'tkt_2', instanceId: 'inst-2', branch: 'feature/tkt_2',
    baseSha: repo.baseSha, mode: 'write', attemptId: 'a2', repo: repo.repo, path: join(repo.root, 'w1'), runId: 'r2' })
  await store.release({ claimId: 'c1' })
  assert.equal(store.view().items[0].claim.claimId, 'c2')
  const engine = flushEngine(store, { tkt_2: { id: 'tkt_2', status: 'queued' } })
  engine.pendingSiteDispatches = ['tkt_2']
  engine.pausedDispatch = true
  await engine.flushPromotedSites()
  assert.equal(engine.autoCalls.length, 0)
  assert.equal(store.view().items[0].claim, null)
  assert.equal(store.view().items[0].queue[0].claimId, 'c2')
  assert.deepEqual(engine.pendingSiteDispatches, ['tkt_2'])
  engine.pausedDispatch = false
  await engine.flushPromotedSites()
  assert.deepEqual(engine.autoCalls, [['tkt_2']])
  assert.equal(store.view().items[0].claim, null)
  assert.deepEqual(engine.pendingSiteDispatches, [])
  await engine.flushPromotedSites()
  assert.equal(engine.autoCalls.length, 1)
})

test('AC-WRITE-SERIALIZATION-01/02: stopped promotions are skipped and refused dispatches release the claim', async t => {
  const repo = await makeRepo(t)
  const store = new SiteOwnershipStore({ stateDir: repo.stateDir })
  await store.load()
  const site = join(repo.root, 'shared')
  await store.claim({ claimId: 'bad', ticketId: 'tkt_bad', instanceId: 'inst-1', branch: 'feature/tkt_bad',
    baseSha: repo.baseSha, mode: 'write', attemptId: 'a1', repo: repo.repo, path: site, runId: 'r1' })
  await store.claim({ claimId: 'ok', ticketId: 'tkt_ok', instanceId: 'inst-2', branch: 'feature/tkt_ok',
    baseSha: repo.baseSha, mode: 'write', attemptId: 'a2', repo: repo.repo, path: site, runId: 'r2' })
  const engine = flushEngine(store, {
    tkt_bad: { id: 'tkt_bad', status: 'queued', stop: true, siteWait: { claimId: 'bad', path: site }, site: { claimId: 'bad' } },
    tkt_ok: { id: 'tkt_ok', status: 'queued' },
  })
  engine.pendingSiteDispatches = ['tkt_bad']
  await engine.flushPromotedSites()
  assert.deepEqual(engine.autoCalls, [['tkt_ok']])
  assert.equal(store.view().history.some(entry => entry.claimId === 'bad' && entry.state === 'released'), true)
  assert.equal(engine.state.tickets.tkt_bad.siteWait, null)
  assert.equal(engine.state.tickets.tkt_bad.site, null)

  // A dispatch that returns without running the ticket must not leave the promoted claim active.
  const store2 = new SiteOwnershipStore({ stateDir: join(repo.root, 'state2') })
  await store2.load()
  await store2.claim({ claimId: 'skip', ticketId: 'tkt_skip', instanceId: 'inst-3', branch: 'feature/tkt_skip',
    baseSha: repo.baseSha, mode: 'write', attemptId: 'a3', repo: repo.repo, path: site, runId: 'r3' })
  const engine2 = flushEngine(store2, { tkt_skip: { id: 'tkt_skip', status: 'queued', siteWait: { claimId: 'skip', path: site }, site: { claimId: 'skip' } } })
  engine2.autoExecute = async ids => { engine2.autoCalls.push([...ids]); return [] }
  engine2.pendingSiteDispatches = ['tkt_skip']
  await engine2.flushPromotedSites()
  assert.equal(engine2.autoCalls.length, 1)
  assert.equal(store2.view().items[0].claim, null)
  assert.equal(engine2.state.tickets.tkt_skip.siteWait, null)
  await engine2.flushPromotedSites()
  assert.equal(engine2.autoCalls.length, 1)
})

test('AC-WRITE-SERIALIZATION-02: replayed site reconcile projects promoted null', async () => {
  const { GoalStore } = await import('./goals.js')
  const goals = Object.create(GoalStore.prototype)
  let seenOptions = null
  goals.engine = { sites: { reconcile: async options => {
    seenOptions = options
    return { claim: { claimId: 'claim-1', state: 'released' }, promoted: { claimId: 'claim-2', ticketId: 'tkt_2' },
      decision: { at: '2026-01-01T00:00:00.000Z' }, decisionRef: 'dec-1', replayed: true }
  } } }
  goals.workflowFor = async () => ({ ensureLoaded: () => ({ contract: { revision: 1, target: 'b'.repeat(40) } }) })
  goals.refreshWorkflow = async () => {}
  const result = await goals.reconcileWorkflowSite({ id: 'G-1', workflowRef: { template: 'change', contractRevision: 1 } }, {
    claimId: 'claim-1', outcome: 'released', reason: 'confirmed', expectedRevision: 1,
    expectedTarget: 'b'.repeat(40), requestId: 'req-replay', actor: { kind: 'operator', id: 'u1' },
  })
  assert.equal(result.replayed, true)
  assert.equal(result.promoted, null)
  assert.equal(seenOptions.requestId, 'req-replay')
})
