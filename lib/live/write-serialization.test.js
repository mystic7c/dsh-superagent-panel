import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeTicket } from './executor.js'
import { SiteOwnershipStore } from './site-ownership.js'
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
    updatedAt: '2026-01-01T00:00:00.000Z', assignments: [], links: { branch: null, mergeRequest: null, pipeline: null } }
  const doc = { tickets: { [id]: ticket }, runs: [] }
  const config = { enabled: true, repo: repo.repo, baseBranch: 'dev', featurePrefix: 'feature/', worktreeRoot: repo.worktreeRoot,
    pollSeconds: 10, gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api' },
    eval: { mode: 'rules' }, executor: { enabled: true, allowPush: false, allowReply: false, gates: ['standards'],
      timeoutMs: 60_000, gateTimeoutMs: 60_000, model: null } }
  const engine = {
    readConfig: () => ({ exists: true, config, tokens: { octo: 'tok', gitlab: undefined }, error: undefined }),
    state: { tickets: doc.tickets, get runs() { return doc.runs }, atomic: async mutate => mutate(doc) },
    isStopRequested: ticketId => Boolean(engine.state.tickets[ticketId]?.stopRequested),
    requestStop: async () => ({ stopping: true }),
    clearStopRequest: () => true,
    pendingSiteDispatches: [], flushed: 0,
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
  const ctx = { get: () => undefined }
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
