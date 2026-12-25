import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { refreshTicketCi } from './executor.js'

async function opened(t, { stage, rejectRead = false, mergeOutcome = 'success' } = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'ci-lifecycle-'))
  const config = { enabled: false, repo: '/tmp/repo', baseBranch: 'dev', featurePrefix: 'feature/', worktreeRoot: '/tmp/wt',
    defaultRepo: 'fixture', repos: [{ id: 'fixture', repo: '/tmp/repo', baseBranch: 'dev',
      featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', verifyMode: 'web-uat',
      gitlab: { baseUrl: 'https://fixture.invalid', project: 'fixture/project', targetBranch: 'dev',
        ci: true, uatUrl: 'https://fixture.invalid/uat' } }],
    octo: { watchChatIds: [] }, gitlab: { baseUrl: 'https://fixture.invalid', project: 'fixture/project', targetBranch: 'dev',
      ci: true, uatUrl: 'https://fixture.invalid/uat' }, executor: { enabled: false, allowMerge: true } }
  const engine = new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config, tokens: { gitlab: 'fixture', repoTokens: { fixture: 'fixture' } }, error: undefined }),
  } })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  await engine.state.atomic(doc => { doc.tickets.fixture = { id: 'fixture', title: 'local fixture', status: 'ci-pending',
    links: { mergeRequest: { iid: 7, state: 'opened' } } }; doc.ticketOrder = ['fixture'] })
  let enter, release, paused = false
  const ready = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
  const wait = async point => {
    if (point !== stage || paused) return
    paused = true
    enter()
    await gate
    if (rejectRead && point !== 'merge') throw new Error('fixture late read failure')
  }
  const calls = { mr: 0, pipelines: 0, jobs: 0, merge: 0, deployment: 0, deployJobs: 0, health: 0 }
  let mr = { iid: 7, state: stage?.startsWith('deploy') || stage === 'health' ? 'merged' : 'opened', sha: 'head-fixture',
    mergeCommitSha: 'merge-fixture', hasConflicts: false, mergeStatus: 'can_be_merged', detailedMergeStatus: 'mergeable' }
  const gitlab = {
    async getMergeRequest() { calls.mr++; await wait('mr'); return mr },
    async listMergeRequestPipelines() { calls.pipelines++; await wait('pipelines'); return [{ id: 11, status: 'success', sha: 'head-fixture' }] },
    async listPipelineJobs(id) {
      if (id === 11) { calls.jobs++; await wait('jobs'); return { jobs: [{ id: 1, name: 'test', status: 'success' }], truncated: false } }
      calls.deployJobs++
      await wait('deploy-jobs')
      return { jobs: [{ id: 2, name: 'deploy', stage: 'deploy', status: 'success', finishedAt: '2026-12-12T00:00:00Z' }], truncated: false }
    },
    async mergeMergeRequest() {
      calls.merge++
      await wait('merge')
      mr = { ...mr, state: 'merged' }
      if (mergeOutcome === 'failure') throw new Error('fixture merge response lost')
      return mr
    },
    async listPipelines() { calls.deployment++; await wait('deploy-pipelines'); return [{ id: 21, status: 'success', sha: 'merge-fixture' }] },
  }
  const deps = { createGitlabClient: () => gitlab, fetchImpl: async () => { calls.health++; await wait('health'); return { status: 200 } } }
  return { engine, calls, ready, release, refresh: () => refreshTicketCi({ engine, ticketId: 'fixture', deps }) }
}

for (const stage of ['mr', 'pipelines', 'jobs', 'deploy-pipelines', 'deploy-jobs', 'health']) {
  test(`a CI refresh stopped during ${stage} cannot advance or overwrite the reloaded Root`, async t => {
    const { engine, calls, ready, release, refresh } = await opened(t, { stage })
    const pending = refresh()
    await Promise.race([ready, pending.then(result => { throw new Error(`ended before ${stage}: ${JSON.stringify(result)}`) })])
    engine.stop()
    await engine.load()
    const bytes = await readFile(engine.state.file, 'utf8')
    release()
    const result = await pending
    assert.equal(result.skipped, 'stopped')
    assert.equal(calls.merge, 0)
    if (stage === 'mr') assert.equal(calls.pipelines, 0)
    if (stage === 'pipelines') assert.equal(calls.jobs, 0)
    if (stage === 'deploy-pipelines') assert.equal(calls.deployJobs, 0)
    if (stage === 'deploy-jobs') assert.equal(calls.health, 0)
    assert.equal(await readFile(engine.state.file, 'utf8'), bytes)
    if (stage === 'jobs') {
      const fresh = await refresh()
      assert.equal(fresh.status, 'deployed')
      assert.equal(calls.merge, 1)
    }
  })
}

test('a stopped CI refresh refuses before contacting the platform', async t => {
  const { engine, calls, refresh } = await opened(t)
  engine.stop()
  const result = await refresh()
  assert.equal(result.skipped, 'stopped')
  assert.equal(Object.values(calls).reduce((sum, count) => sum + count, 0), 0)
})

test('a failed old CI read returns stopped without writing a new lifecycle error', async t => {
  const { engine, ready, release, refresh, calls } = await opened(t, { stage: 'jobs', rejectRead: true })
  const pending = refresh()
  await ready
  engine.stop()
  await engine.load()
  const bytes = await readFile(engine.state.file, 'utf8')
  release()
  const result = await pending
  assert.equal(result.skipped, 'stopped')
  assert.equal(calls.merge, 0)
  assert.equal(await readFile(engine.state.file, 'utf8'), bytes)
})

for (const mergeOutcome of ['success', 'failure']) test(`an already-started merge with late ${mergeOutcome} preserves its outcome without overwriting the new Root`, async t => {
  const { engine, ready, release, refresh, calls } = await opened(t, { stage: 'merge', mergeOutcome })
  const pending = refresh()
  await ready
  engine.stop()
  await engine.load()
  const bytes = await readFile(engine.state.file, 'utf8')
  release()
  const result = await pending
  assert.equal(result.skipped, 'stopped')
  assert.equal(calls.merge, 1)
  assert.equal(result.autoMerge.state, mergeOutcome === 'success' ? 'merged' : 'unknown')
  assert.equal(await readFile(engine.state.file, 'utf8'), bytes)
  const fresh = await refresh()
  assert.equal(fresh.status, 'deployed')
  assert.equal(calls.merge, 1, 'fresh read adopts the actual remote merge instead of merging again')
})
