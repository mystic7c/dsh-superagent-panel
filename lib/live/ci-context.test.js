import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { normalizeRepos } from './repos.js'
import { refreshTicketCi } from './executor.js'

async function opened(t, { pauseAt = 'jobs', stale = false } = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'ci-context-'))
  let loaded = { exists: true, config: normalizeRepos({ enabled: false, repo: '/tmp/repo', baseBranch: 'dev',
    featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', octo: { watchChatIds: [] },
    defaultRepo: 'fixture', repos: [{ id: 'fixture', repo: '/tmp/repo', baseBranch: 'dev',
      featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', verifyMode: 'web-uat',
      gitlab: { baseUrl: 'https://fixture.invalid', project: 'fixture/project', targetBranch: 'dev', ci: true,
        uatUrl: 'https://fixture.invalid/uat' } }],
    gitlab: { baseUrl: 'https://fixture.invalid', project: 'fixture/project', targetBranch: 'dev', ci: true,
      uatUrl: 'https://fixture.invalid/uat' }, executor: { enabled: false, allowMerge: true } }),
    tokens: { gitlab: 'fixture', repoTokens: { fixture: 'fixture' } } }
  const engine = new Engine({ stateDir, log: () => {}, deps: { loadConfig: () => loaded } })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  await engine.state.atomic(doc => { doc.tickets.fixture = { id: 'fixture', title: 'original title', repoId: loaded.config.defaultRepo,
    status: 'ci-pending', links: { mergeRequest: { iid: 7, state: 'opened', headSha: 'head-fixture' } } }; doc.ticketOrder = ['fixture'] })
  let enter, release, paused = false, merges = 0
  const ready = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
  const pause = async stage => { if (!paused && stage === pauseAt) { paused = true; enter(); await gate } }
  let mr = { iid: 7, state: 'opened', sha: 'head-fixture', mergeCommitSha: 'merge-fixture', hasConflicts: false,
    mergeStatus: 'can_be_merged', detailedMergeStatus: 'mergeable' }
  const gitlab = {
    async getMergeRequest() { await pause('mr'); return mr },
    async listMergeRequestPipelines() { await pause('pipelines'); return [{ id: 11, status: 'success', sha: 'head-fixture' },
      ...(stale ? [{ id: 12, status: 'success', sha: 'unrelated' }] : [])] },
    async listPipelineJobs(id) {
      if (id === 11) { await pause('jobs'); return { jobs: [{ name: 'test', status: 'success' }] } }
      await pause('deploy-jobs')
      return { jobs: [{ id: 2, name: 'deploy', stage: 'deploy', status: 'success', finishedAt: '2026-12-13T00:00:00Z' }] }
    },
    async mergeMergeRequest() { merges++; mr = { ...mr, state: 'merged' }; await pause('merge'); return mr },
    async listPipelines() { await pause('deploy-pipelines'); return [{ id: 21, status: 'success', sha: 'merge-fixture' }] },
  }
  const refresh = () => refreshTicketCi({ engine, ticketId: 'fixture', deps: { createGitlabClient: () => gitlab,
    fetchImpl: async () => { await pause('health'); return { status: 200 } } } })
  return { engine, ready, release, refresh, merges: () => merges,
    change: mutate => { const next = structuredClone(loaded); mutate(next); loaded = next } }
}

const changes = [
  ['merge permission revoked', value => { value.config.executor.allowMerge = false }],
  ['configuration unavailable', value => { value.exists = false }],
  ['repository disabled', value => { value.config.repos[0].enabled = false }],
  ['manual verification selected', value => { value.config.repos[0].verifyMode = 'manual' }],
  ['CI tracking disabled', value => { value.config.repos[0].gitlab.ci = false }],
  ['platform server changed', value => { value.config.repos[0].gitlab.baseUrl = 'https://other.invalid' }],
  ['project changed', value => { value.config.repos[0].gitlab.project = 'fixture/other' }],
  ['target branch changed', value => { value.config.repos[0].gitlab.targetBranch = 'other' }],
  ['credential changed', value => { value.tokens.repoTokens.fixture = 'new-fixture' }],
]
for (const [name, mutate] of changes) test(`CI waiting on jobs respects ${name} before starting merge`, async t => {
  const f = await opened(t), pending = f.refresh()
  await f.ready
  f.change(mutate)
  const before = await readFile(f.engine.state.file, 'utf8')
  f.release()
  await pending
  assert.equal(f.merges(), 0)
  if (name !== 'merge permission revoked') assert.equal(await readFile(f.engine.state.file, 'utf8'), before)
})

for (const change of ['MR identity', 'head commit', 'closed', 'dismissed']) test(`an old CI observation cannot replace a changed Ticket ${change}`, async t => {
  const f = await opened(t), pending = f.refresh()
  await f.ready
  await f.engine.state.atomic(doc => {
    const row = doc.tickets.fixture
    if (change === 'MR identity') row.links.mergeRequest = { ...row.links.mergeRequest, iid: 8 }
    else if (change === 'head commit') row.links.mergeRequest = { ...row.links.mergeRequest, headSha: 'new-head' }
    else row.status = change
  })
  const before = await readFile(f.engine.state.file, 'utf8')
  f.release()
  await pending
  assert.equal(f.merges(), 0)
  assert.equal(await readFile(f.engine.state.file, 'utf8'), before)
})

test('CI updates preserve concurrent title, automation and operator links when the MR stays the same', async t => {
  const f = await opened(t), pending = f.refresh()
  await f.ready
  await f.engine.state.atomic(doc => { doc.tickets.fixture = { ...doc.tickets.fixture, title: 'edited title',
    automation: { enabled: false, note: 'operator edit' }, links: { ...doc.tickets.fixture.links, operatorNote: 'keep',
      mergeRequest: { ...doc.tickets.fixture.links.mergeRequest, operatorNote: 'keep MR note' } } } })
  f.release()
  const result = await pending
  assert.equal(result.status, 'deployed')
  assert.equal(f.merges(), 1)
  const row = f.engine.state.tickets.fixture
  assert.equal(row.title, 'edited title')
  assert.deepEqual(row.automation, { enabled: false, note: 'operator edit' })
  assert.equal(row.links.operatorNote, 'keep')
  assert.equal(row.links.mergeRequest.operatorNote, 'keep MR note')
})

test('a failed read-only CI Root write restores the prior status and links before retry', async t => {
  const f = await opened(t)
  f.change(value => { value.config.executor.allowMerge = false })
  const row = f.engine.state.tickets.fixture, links = row.links, bytes = await readFile(f.engine.state.file, 'utf8')
  const save = f.engine.state.save.bind(f.engine.state)
  f.engine.state.save = async () => { throw new Error('fixture Root failure') }
  const pending = f.refresh()
  await f.ready
  f.release()
  await assert.rejects(pending, /fixture Root failure/)
  assert.equal(f.engine.state.tickets.fixture, row)
  assert.equal(row.status, 'ci-pending')
  assert.equal(row.links, links)
  assert.equal(row.links.pipeline, undefined)
  assert.equal(await readFile(f.engine.state.file, 'utf8'), bytes)
  f.engine.state.save = save
  assert.equal((await f.refresh()).status, 'ci-passed')
  assert.equal(f.merges(), 0)
})

test('a lost CI Root acknowledgement retains the actual merge and a retry does not merge twice', async t => {
  const f = await opened(t), save = f.engine.state.save.bind(f.engine.state)
  f.engine.state.save = async () => { await save(); throw new Error('fixture Root acknowledgement lost') }
  const pending = f.refresh()
  await f.ready
  f.release()
  await assert.rejects(pending, /fixture Root acknowledgement lost/)
  assert.equal(f.merges(), 1)
  assert.equal(f.engine.state.tickets.fixture.status, 'deployed')
  assert.equal(JSON.parse(await readFile(f.engine.state.file, 'utf8')).tickets.fixture.status, 'deployed')
  f.engine.state.save = save
  assert.equal((await f.refresh()).status, 'deployed')
  assert.equal(f.merges(), 1)
})

for (const pauseAt of ['mr', 'pipelines', 'deploy-pipelines', 'deploy-jobs', 'health']) {
  test(`changing CI source during ${pauseAt} preserves the current Root and any actual merge`, async t => {
    const f = await opened(t, { pauseAt }), pending = f.refresh()
    await f.ready
    f.change(value => { value.config.repos[0].gitlab.project = 'fixture/replaced' })
    const before = await readFile(f.engine.state.file, 'utf8')
    f.release()
    const result = await pending
    assert.equal(result.skipped, 'context-changed')
    assert.equal(await readFile(f.engine.state.file, 'utf8'), before)
    assert.equal(f.merges(), pauseAt.startsWith('deploy') || pauseAt === 'health' ? 1 : 0)
    if (f.merges()) assert.equal(result.mergeRequest.state, 'merged')
  })
}

test('revoking permission after merge starts preserves its actual result without pretending cancellation', async t => {
  const f = await opened(t, { pauseAt: 'merge' }), pending = f.refresh()
  await f.ready
  f.change(value => { value.config.executor.allowMerge = false })
  f.release()
  assert.equal((await pending).status, 'deployed')
  assert.equal(f.merges(), 1)
  assert.equal((await f.refresh()).status, 'deployed')
  assert.equal(f.merges(), 1)
})

for (const stale of [false, true]) test(`queued ${stale ? 'stale-head' : 'merged'} CI persistence rechecks Ticket identity`, async t => {
  const f = await opened(t, { pauseAt: stale ? 'pipelines' : 'jobs', stale }), pending = f.refresh()
  await f.ready
  let unblock, entered
  const gate = new Promise(resolve => { unblock = resolve }), queued = new Promise(resolve => { entered = resolve })
  const atomic = f.engine.state.atomic.bind(f.engine.state)
  const blocking = atomic(async doc => { await gate; doc.tickets.fixture.links.mergeRequest = { iid: 8, headSha: 'other' } })
  f.engine.state.atomic = mutate => { entered(); return atomic(mutate) }
  f.release()
  await queued
  unblock()
  await blocking
  const before = await readFile(f.engine.state.file, 'utf8')
  const result = await pending
  assert.equal(result.skipped, 'context-changed')
  assert.equal(f.merges(), stale ? 0 : 1)
  if (!stale) assert.equal(result.mergeRequest.state, 'merged')
  assert.equal(await readFile(f.engine.state.file, 'utf8'), before)
})

test('a failed stale-head Root write restores the original row and links', async t => {
  const f = await opened(t, { pauseAt: 'pipelines', stale: true }), row = f.engine.state.tickets.fixture, links = row.links
  const before = await readFile(f.engine.state.file, 'utf8')
  f.engine.state.save = async () => { throw new Error('fixture stale write failure') }
  const pending = f.refresh()
  await f.ready
  f.release()
  await assert.rejects(pending, /fixture stale write failure/)
  assert.equal(f.engine.state.tickets.fixture, row)
  assert.equal(row.links, links)
  assert.equal(row.links.pipeline, undefined)
  assert.equal(await readFile(f.engine.state.file, 'utf8'), before)
  assert.equal(f.merges(), 0)
})
