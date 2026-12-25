import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bindLiveReport, observationBrief, observationScope, observationReader, readObservation, verifyDiscovery, checkedObservationPlan } from './live-observation.js'
import { archiveReadonlyEvidence } from './readonly-evidence.js'

async function fixture(t, taskRole = 'verify-readonly') {
  const root = await mkdtemp(join(tmpdir(), 'sa-observe-'))
  const repo = { id: 'example', workflow: { execution: { resources: { observation: 'sample' } } } }
  const dir = join(root, 'observation-resources', repo.id)
  const file = join(dir, 'sample.json')
  await mkdir(dir, { recursive: true })
  const secret = 'private-example'
  const server = createServer((req, res) => {
    assert.equal(req.method, 'GET')
    assert.equal(req.headers['x-test'], secret)
    if (req.url === '/data/redirect') res.writeHead(302, { location: '/other' })
    res.end(req.url === '/data/index' ? '/data/sample' : req.url === '/data/leak' ? secret : 'wrong object')
  })
  t.after(async () => {
    server.close()
    await rm(root, { recursive: true, force: true })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const access = { origin: 'http://127.0.0.1:' + server.address().port, env: 'test', secret,
    header: 'X-Test', entry: '/data/index', prefix: '/data' }
  await writeFile(file, JSON.stringify(access), { mode: 0o600 })
  assert.throws(() => observationScope(root, repo, 'another'))
  const scope = { ...observationScope(root, repo, 'test'), planDigest: 'a'.repeat(64),
    paths: ['/data/index', '/data/sample', '/data/leak', '/data/redirect', '/other'] }
  const candidate = { commit: 'b'.repeat(40), tree: 'tree' }
  const ticket = { goalId: 'goal', id: 'ticket', assignedInstanceId: 'agent', workflow: { observation: scope, taskRole, candidate } }
  const binding = { root, goalId: ticket.goalId, ticketId: ticket.id, instanceId: 'agent', runId: 'run', candidate, scope, taskRole }
  let active = true
  const observe = observationReader({ ...binding, repo, ticket, active: () => active })
  return { observe, binding, file, stop: () => { active = false } }
}

test('observe restricts paths, redirects, credentials, revocation and stopped runs', async t => {
  const { observe, stop, file } = await fixture(t)
  for (const path of ['/other', '/data/../other', '/data/unplanned', '/data/redirect', '/data/leak'])
    await assert.rejects(observe(path))
  await rm(file)
  await assert.rejects(observe('/data/sample'))
  stop()
  await assert.rejects(observe('/data/sample'), /未授权/)
})

test('discovery needs a successful entry read and an advertised sample bound to a check', async t => {
  const { observe, binding } = await fixture(t, 'plan-freeze')
  const plan = { actions: [{ resource: '/data/sample', effect: 'read-only-verification' }],
    checks: [{ capabilities: ['observe'], path: '/data/sample', expected: ['correct'] }] }
  await assert.rejects(observe('/data/sample'))
  await assert.rejects(verifyDiscovery(binding, plan))
  checkedObservationPlan(plan, binding.scope)
  const { ref } = JSON.parse(await observe('/data/index'))
  assert.equal(await verifyDiscovery(binding, plan), ref)
  plan.actions[0].resource = '/data/other'
  assert.throws(() => checkedObservationPlan(plan, binding.scope))
  await assert.rejects(verifyDiscovery(binding, plan))
})

test('a 200 with a different object cannot pass, proofs cannot cross runs, plans, candidates or reviewers', async t => {
  const { observe, binding } = await fixture(t)
  const { ref, status } = JSON.parse(await observe('/data/sample'))
  assert.equal(status, 200)
  const { root, scope, candidate, goalId, ticketId, instanceId, runId, taskRole } = binding
  for (const change of [{ goalId: 'other' }, { runId: 'other' }, { instanceId: 'other' }, { taskRole: 'review-evidence' },
    { candidate: { ...candidate, tree: 'other' } }, { scope: { ...scope, planDigest: 'other' } }])
    await assert.rejects(readObservation({ ...binding, ref, ...change }))
  const plan = { digest: scope.planDigest, checks: [{ acId: 'a', id: 'c', expected: ['correct'], path: '/data/sample' }] }
  const rows = [{ acId: 'a', result: 'passed', evidenceRefs: ['README.md:1', ref], checks: [{ checkId: 'c', evidenceRefs: [ref] }] }]
  await assert.rejects(archiveReadonlyEvidence({ stateDir: root, repo: root, goalId, ticketId, instanceId, candidate, plan,
    rows, environment: 'test', toolCalls: ['read', 'observe'], observation: { scope, runId, taskRole } }), /原文与冻结预期不符/)
  const dir = join(root, 'workflow', goalId, 'observations', ticketId, runId)
  await writeFile(join(dir, (await readdir(dir))[0]), '{}')
  await assert.rejects(readObservation({ ...binding, ref }), /摘要/)
})

test('review correlation binds the original report digest, target and plan without copying hashes', () => {
  const scope = { planDigest: 'a'.repeat(64), verificationDigest: 'b'.repeat(64) }
  const brief = observationBrief('review-evidence', { observation: scope, target: 'commit', frozenPlan: { digest: scope.planDigest } })
  const report = { binding: brief.match(/"binding":"(bind-[a-f0-9]+)"/)[1] }
  assert.equal(bindLiveReport(report, scope, 'commit').verificationDigest, scope.verificationDigest)
  assert.throws(() => bindLiveReport(report, scope, 'other'))
  assert.throws(() => bindLiveReport(report, { ...scope, verificationDigest: 'changed' }, 'commit'))
  assert.throws(() => bindLiveReport(report, { ...scope, planDigest: 'changed' }, 'commit'))
  assert.throws(() => bindLiveReport({ ...report, target: 'other' }, scope, 'commit'))
})
