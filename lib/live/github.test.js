import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGithubClient, mapGithubPull, isGithubRepo } from './github.js'

const pull = { number: 12, html_url: 'https://github.com/o/r/pull/12', state: 'open', title: 'Superagent: x',
  head: { sha: 'abc123', ref: 'feature/x' }, base: { ref: 'develop' }, draft: false, merge_commit_sha: null }

test('mapGithubPull keeps the closed/open/merged distinction', () => {
  assert.deepEqual(mapGithubPull(pull), { iid: 12, webUrl: pull.html_url, state: 'opened', sha: 'abc123',
    sourceBranch: 'feature/x', targetBranch: 'develop', title: 'Superagent: x', draft: false, mergeCommitSha: undefined })
  assert.equal(mapGithubPull({ ...pull, state: 'closed' }).state, 'closed')
  assert.equal(mapGithubPull({ ...pull, state: 'closed', merged_at: '2026-11-12T00:00:00Z' }).state, 'merged')
  assert.equal(mapGithubPull({ ...pull, number: 0 }), undefined)
})

test('listPullRequests asks by owner-qualified head and never writes', async () => {
  const calls = []
  const client = createGithubClient({ repo: 'owner/repo', token: 'ghp_x', fetchImpl: async (url, options) => {
    calls.push({ url, options })
    return { ok: true, json: async () => [pull] }
  } })
  const items = await client.listPullRequests({ sourceBranch: 'feature/tkt_1', state: 'all' })
  assert.equal(items[0].iid, 12)
  const url = new URL(calls[0].url)
  assert.equal(url.pathname, '/repos/owner/repo/pulls')
  assert.equal(url.searchParams.get('head'), 'owner:feature/tkt_1')
  assert.equal(url.searchParams.get('state'), 'all')
  assert.equal(calls[0].options.headers.authorization, 'Bearer ghp_x')
  assert.equal(calls[0].options.method, undefined)
})

test('a GitHub query failure is an error, not a fabricated empty/confirmed state', async () => {
  const client = createGithubClient({ repo: 'owner/repo', token: undefined, fetchImpl: async () => ({
    ok: false, status: 502, text: async () => 'bad gateway' }) })
  await assert.rejects(() => client.listPullRequests({ sourceBranch: 'feature/x' }), /GitHub 502: bad gateway/)
})

test('isGithubRepo only matches a github.com target', () => {
  assert.equal(isGithubRepo({ gitlab: { baseUrl: 'https://github.com' } }), true)
  assert.equal(isGithubRepo({ gitlab: { baseUrl: 'https://gitlab.example' } }), false)
  assert.equal(isGithubRepo({ repo: 'git@github.com:o/r.git' }), true)
})

test('a transient 503 is retried instead of failing the run (P3)', async () => {
  let calls = 0
  const client = createGithubClient({ repo: 'owner/repo', retry: { attempts: 3, baseDelayMs: 0 }, fetchImpl: async () => {
    calls += 1
    return calls === 1
      ? new Response('unavailable', { status: 503 })
      : new Response(JSON.stringify([pull]), { status: 200, headers: { 'content-type': 'application/json' } })
  } })
  const items = await client.listPullRequests({ sourceBranch: 'feature/tkt_1' })
  assert.equal(items[0].iid, 12)
  assert.equal(calls, 2)
})

test('a 200 HTML page is reported as expired auth, not as a parse error (P3)', async () => {
  const client = createGithubClient({ repo: 'owner/repo', retry: { attempts: 2, baseDelayMs: 0 }, fetchImpl: async () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } }) })
  await assert.rejects(client.listPullRequests({ sourceBranch: 'feature/tkt_1' }), /HTML page instead of JSON/)
})

test('mergePullRequest merges the verified head at exactly that sha', async () => {
  const calls = []
  const client = createGithubClient({ repo: 'owner/repo', token: 'ghp_x', fetchImpl: async (url, options) => {
    calls.push({ url, options })
    return { ok: true, json: async () => ({ sha: 'c'.repeat(40), merged: true, message: 'Pull Request successfully merged' }) }
  } })
  const merged = await client.mergePullRequest(12, { sha: 'a'.repeat(40) })
  assert.equal(merged.merged, true)
  const url = new URL(calls[0].url)
  assert.equal(url.pathname, '/repos/owner/repo/pulls/12/merge')
  assert.equal(calls[0].options.method, 'PUT')
  assert.equal(JSON.parse(calls[0].options.body).sha, 'a'.repeat(40))
  assert.equal(JSON.parse(calls[0].options.body).merge_method, 'merge')
})

test('mergePullRequest surfaces a 405 (already merged or head moved) instead of claiming success', async () => {
  const client = createGithubClient({ repo: 'owner/repo', fetchImpl: async () => ({
    ok: false, status: 405, text: async () => 'Pull Request is not mergeable' }) })
  await assert.rejects(() => client.mergePullRequest(12), /GitHub 405/)
})

test('createPullRequest posts the pushed branch and returns the PR number', async () => {
  const calls = []
  const client = createGithubClient({ repo: 'owner/repo', token: 'ghp_x', fetchImpl: async (url, options) => {
    calls.push({ url, options })
    return { ok: true, json: async () => ({ number: 9, html_url: 'https://github.com/owner/repo/pull/9',
      state: 'open', head: { sha: 'd'.repeat(40), ref: 'feature/tkt_9' }, base: { ref: 'develop' }, title: 'Superagent: x' }) }
  } })
  const pr = await client.createPullRequest({ title: 'Superagent: x', head: 'feature/tkt_9', base: 'develop', body: 'why' })
  assert.equal(pr.iid, 9)
  assert.equal(pr.state, 'opened')
  assert.equal(pr.sourceBranch, 'feature/tkt_9')
  const url = new URL(calls[0].url)
  assert.equal(url.pathname, '/repos/owner/repo/pulls')
  assert.equal(calls[0].options.method, 'POST')
  assert.deepEqual(JSON.parse(calls[0].options.body), { title: 'Superagent: x', head: 'feature/tkt_9', base: 'develop', body: 'why' })
})
