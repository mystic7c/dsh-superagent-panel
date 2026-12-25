import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { normalizeRepos } from './repos.js'
async function fixture(t, stage = 'ci') {
  const stateDir = await mkdtemp(join(tmpdir(), 'verify-lifecycle-'))
  const config = normalizeRepos({ enabled: false, repo: '/tmp/repo', octo: { watchChatIds: [] },
    defaultRepo: 'fixture', repos: [{ id: 'fixture', repo: '/tmp/repo', baseBranch: 'dev',
      gitlab: { project: 'fixture/project', baseUrl: 'https://fixture.invalid', ci: true } }],
    gitlab: { project: 'fixture/project', baseUrl: 'https://fixture.invalid', ci: true }, executor: { enabled: false } })
  if (stage === 'manual') config.repos[0].verifyMode = 'manual'
  let enter, release, paused = false
  const ready = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
  const calls = []
  const step = async (name, ticketId) => {
    calls.push(`${name}:${ticketId}`)
    if (!paused && name === (stage === 'manual' ? 'verify' : stage)) { paused = true; enter(); await gate }
  }
  const engine = new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config, tokens: { gitlab: 'fixture' } }),
    refreshTicketCi: async ({ ticketId }) => { await step('ci', ticketId); return { status: 'ci-passed' } },
    verifyTicket: async ({ ticketId }) => { await step('verify', ticketId); return { status: 'ci-passed', verification: { merged: false } } },
    reconcileTicketFromGitlab: async ({ ticketId }) => { await step('reconcile', ticketId); return { status: 'ci-pending', mergeRequest: { iid: 7 } } },
  } })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  await engine.state.atomic(doc => { for (const [i, id] of ['one', 'two'].entries()) doc.tickets[id] = {
    id, repoId: config.defaultRepo, status: stage === 'reconcile' ? 'failed' : 'ci-pending',
    links: { commit: `head-${id}`, branch: `feature/${id}`, ...(stage === 'reconcile' ? {} : { mergeRequest: { iid: i + 7 } }) },
  } })
  return { engine, config, ready, release, calls }
}
for (const stage of ['ci', 'verify', 'manual', 'reconcile']) test(`a verification loop waiting on ${stage} stops after Engine reload`, async t => {
  const f = await fixture(t, stage), pending = f.engine.verifyOpenTickets()
  await Promise.race([f.ready, pending.then(value => { throw new Error(`ended before ${stage}: ${JSON.stringify(value)}`) })])
  f.engine.stop(); await f.engine.load()
  const before = await readFile(f.engine.state.file, 'utf8'), count = f.calls.length
  f.release(); await pending
  assert.equal(f.calls.length, count)
  assert.equal(await readFile(f.engine.state.file, 'utf8'), before)
  await f.engine.verifyOpenTickets()
  assert.ok(f.calls.length > count)
})
test('a stopped verification loop starts no platform or verifier calls', async t => {
  const f = await fixture(t)
  f.engine.stop()
  f.release()
  assert.deepEqual(await f.engine.verifyOpenTickets(), [])
  assert.deepEqual(f.calls, [])
})
test('a stop while loading verifier modules prevents the old loop from starting its first ticket', async t => {
  const f = await fixture(t)
  const pending = f.engine.verifyOpenTickets()
  f.engine.stop(); await f.engine.load()
  const before = await readFile(f.engine.state.file, 'utf8')
  f.release(); await pending
  assert.deepEqual(f.calls, [])
  assert.equal(await readFile(f.engine.state.file, 'utf8'), before)
})

for (const stage of ['ci', 'verify']) test(`a verification loop paused during ${stage} starts no subsequent stage`, async t => {
  const f = await fixture(t, stage), pending = f.engine.verifyOpenTickets()
  await Promise.race([f.ready, pending.then(() => { throw new Error('ended before pause') })])
  f.config.paused = true
  const count = f.calls.length, before = await readFile(f.engine.state.file, 'utf8')
  f.release(); await pending
  assert.equal(f.calls.length, count)
  assert.equal(await readFile(f.engine.state.file, 'utf8'), before)
  f.config.paused = false
  await f.engine.verifyOpenTickets()
  assert.ok(f.calls.length > count)
})
