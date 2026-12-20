import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { GoalStore } from './goals.js'
import { Engine } from './engine.js'
import { freezeCandidate } from './candidate.js'
import { buildIntegrationCandidate, IntegrationError } from './candidate-integration.js'
import { advanceWorkflow } from './workflow-run.js'
import { git } from './repo.js'
import { artifactPathOf } from './evidence-claims.js'
import { recordGateAcEvidence } from './gate-evidence.js'

const SPEC = [
  '## UC-INT 整合候选',
  'AC-INT-001 AC-INT-002',
  '',
  '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| AC-INT-001 | 整合生成 | 正常 | 生成 | 有绑定 | 单测 |',
  '| AC-INT-002 | 独立复验 | 正常 | 复验 | 独立证据 | 单测 |',
].join('\n')

const run = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

async function repoFixture(extraFiles = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sa-integration-'))
  const repo = join(root, 'repo')
  await mkdir(join(repo, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(repo, 'docs/specs/use-cases/int.md'), SPEC)
  for (const [path, content] of Object.entries(extraFiles)) await writeFile(join(repo, path), content)
  run(repo, ['init', '-q'])
  run(repo, ['config', 'user.email', 'test@example.com'])
  run(repo, ['config', 'user.name', 'Test'])
  run(repo, ['add', '-A'])
  run(repo, ['commit', '-q', '-m', 'baseline'])
  const baseline = run(repo, ['rev-parse', 'HEAD'])
  const stateDir = join(root, 'state')
  const store = new GoalStore({ stateDir })
  await store.load()
  const config = { repos: [{ id: 'web', name: 'Web', repo, bots: ['beta'], workflow: { enabled: true } }], defaultRepo: 'web' }
  const tickets = {}
  const baseEngine = { readConfig: () => ({ config }), state: { tickets }, stateDir, goals: store }
  let currentEngine = baseEngine
  Object.defineProperty(store, 'engine', {
    configurable: true,
    get: () => currentEngine,
    set: value => {
      currentEngine = {
        ...currentEngine, ...value,
        state: value.state ?? currentEngine.state,
        readConfig: value.readConfig ?? currentEngine.readConfig,
        goals: value.goals ?? currentEngine.goals,
        stateDir: value.stateDir ?? currentEngine.stateDir,
      }
    },
  })
  const goal = await store.open(await store.addDraft({
    objective: '整合多个子候选', repo: 'web', env: 'uat', scope: [],
  }, config), config)
  await store.confirmWorkflowTarget(goal, { target: baseline, actor: { kind: 'human', id: 'u1' }, requestId: 'confirm-int-1', expectedRevision: 1, expectedTarget: '' })
  const ledger = store.workflowStore(store.get(goal.id))
  await ledger.atomic(state => {
    state.nodes = [...(state.nodes ?? []).filter(node => node.id !== 'implement'),
      { id: 'implement', taskRole: 'implement', status: 'succeeded' }]
    return state
  })
  return { root, repo, baseline, store, config, goal, stateDir, recordRefs: new Map() }
}

async function childOf(fx, name, file = `${name}.txt`, content = `${name}\n`) {
  const dir = join(fx.root, `work-${name}`)
  await git(['worktree', 'add', '--detach', dir, fx.baseline], fx.repo)
  await writeFile(join(dir, file), content)
  const candidate = await freezeCandidate({ cwd: dir, baseSha: fx.baseline, ticketId: name, at: '2026-12-20T00:00:00.000Z' })
  await git(['worktree', 'remove', '--force', dir], fx.repo)
  Object.defineProperty(candidate, '__fx', { value: fx })
  Object.defineProperty(candidate, '__name', { value: name })
  return candidate
}

const TICKET_OF = { a: 'T-1', b: 'T-2', c1: 'T-c1', c2: 'T-c2', c: 'T-1', d: 'T-2', aFixed: 'T-1b', single: 'T-single' }
const ticketIdFor = candidate => TICKET_OF[candidate?.__name] ?? `T-${candidate?.__name ?? 'x'}`

async function ensureTicket(fx, ticketId, candidate) {
  const state = fx.store.engine.state
  state.tickets ??= {}
  state.tickets[ticketId] = {
    id: ticketId, goalId: fx.goal.id, status: 'active',
    workflow: { goalId: fx.goal.id, nodeId: 'implement' },
    workflowHold: { candidate },
  }
}

function childInput(candidate, source, verificationRef) {
  const fx = candidate?.__fx
  const rawTicketId = typeof source === 'string' ? source : String(source?.ticketId ?? source?.id ?? '')
  const normalizedSource = {
    kind: 'ticket', id: rawTicketId, ticketId: rawTicketId,
    goalId: typeof source === 'object' && source?.goalId ? String(source.goalId) : String(fx?.goal?.id ?? ''),
  }
  const logicalRef = String(verificationRef ?? '')
  const actualRef = fx?.recordRefs?.get(`${candidate.id}:${logicalRef}`) ?? logicalRef
  return {
    id: candidate.id, commit: candidate.commit, tree: candidate.tree, digest: candidate.digest,
    baseSha: candidate.baseSha, source: normalizedSource, ticketId: rawTicketId,
    ...(actualRef ? { verificationRef: actualRef } : {}),
  }
}

async function passedChildRecord(fx, candidate, id, {
  result = 'passed', acIds = ['AC-INT-001', 'AC-INT-002'], at = '2026-12-20T00:01:00.000Z', ticketId,
} = {}) {
  const resolvedTicketId = ticketId ?? ticketIdFor(candidate)
  await ensureTicket(fx, resolvedTicketId, candidate)
  const gateName = 'unit'
  const runId = `run-${id}`
  const output = ['```json', JSON.stringify({ acResults: acIds.map(acId => ({ acId, result })) }), '```'].join('\n')
  const ticket = fx.store.engine.state.tickets[resolvedTicketId]
  const ledger = fx.store.workflowStore(fx.store.get(fx.goal.id))
  const beforeIds = new Set((await ledger.listRecords('verification')).records.map(record => record.id))
  const baselineTarget = ledger.ensureLoaded().contract.target
  await ledger.atomic(state => {
    state.contract = { ...state.contract, target: candidate.commit }
    return state
  })
  let written
  try {
    written = await recordGateAcEvidence({
      engine: fx.store.engine, repo: { gates: [{ name: gateName, acIds }] },
      run: { id: runId, ticketId: resolvedTicketId, candidate },
      ticket, gates: [{ name: gateName, command: 'test', state: 'passed', exitCode: 0, at, output }],
    })
  } finally {
    await ledger.atomic(state => {
      state.contract = { ...state.contract, target: baselineTarget }
      return state
    })
  }
  assert.equal(written.ok, true, JSON.stringify(written))
  const stored = (await ledger.listRecords('verification')).records
  const fresh = stored.filter(record => !beforeIds.has(record.id))
  const latest = fresh.find(record => record.result === result) ?? fresh[fresh.length - 1]
  assert.ok(latest, `producer wrote a verification record for ${id}`)
  fx.recordRefs.set(`${candidate.id}:${id}`, latest.id)
  return latest
}

test('AC-CANDIDATE-INTEGRATION-01 integration candidate binds baseline and children with independent identity', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  await passedChildRecord(fx, a, 'ver-a')
  await passedChildRecord(fx, b, 'ver-b')
  const children = [childInput(b, { kind: 'ticket', id: 'T-2' }, 'ver-b'), childInput(a, { kind: 'ticket', id: 'T-1' }, 'ver-a')]
  const first = await fx.store.createIntegrationCandidate(fx.goal, {
    children, expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-req-1',
  })
  const candidate = first.candidate
  assert.equal(candidate.kind, 'integration')
  assert.match(candidate.id, /^intcand_[0-9a-f]{16}$/)
  assert.notEqual(candidate.id, a.id)
  assert.notEqual(candidate.digest, a.digest)
  assert.equal(candidate.baseline, fx.baseline)
  assert.equal(candidate.children.length, 2)
  assert.deepEqual(candidate.children.map(child => child.id), [a.id, b.id].sort())
  assert.equal(candidate.children.find(child => child.id === a.id).source.id, 'T-1')
  assert.equal(candidate.children.find(child => child.id === b.id).source.id, 'T-2')
  assert.match(candidate.commit, /^[0-9a-f]{40}$/)
  assert.match(candidate.tree, /^[0-9a-f]{40}$/)
  assert.ok(candidate.files.some(file => file.path === 'a.txt'))
  assert.ok(candidate.files.some(file => file.path === 'b.txt'))
  // The integration result is a real commit from the baseline containing both children's changes.
  assert.equal(run(fx.repo, ['rev-parse', `${candidate.commit}^`]), fx.baseline)
  assert.equal(run(fx.repo, ['show', `${candidate.commit}:a.txt`]), 'a')
  assert.equal(run(fx.repo, ['show', `${candidate.commit}:b.txt`]), 'b')
  // Idempotent replay returns the same candidate; conflicting payload for the same requestId is rejected.
  const replay = await fx.store.createIntegrationCandidate(fx.goal, {
    children, expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-req-1',
  })
  assert.equal(replay.candidate.id, candidate.id)
  assert.equal(replay.replayed, true)
  await assert.rejects(fx.store.createIntegrationCandidate(fx.goal, {
    children: [children[0]], expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-req-1',
  }), error => error.httpStatus === 409)

  // Conflict: two children changing the same path are refused with paths and sources, and not listed as candidates.
  const c1 = await childOf(fx, 'c1', 'shared.txt', 'one\n')
  const c2 = await childOf(fx, 'c2', 'shared.txt', 'two\n')
  await passedChildRecord(fx, c1, 'ver-c1')
  await passedChildRecord(fx, c2, 'ver-c2')
  const conflict = await fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(c1, 'T-c1', 'ver-c1'), childInput(c2, 'T-c2', 'ver-c2')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-req-conflict',
  }).then(() => null, error => error)
  assert.ok(conflict)
  assert.equal(conflict.httpStatus, 409)
  assert.equal(conflict.i18n?.code, 'integration.conflict')
  assert.ok(conflict.i18n?.values?.paths)
  // Invalid child (verification revoked) is rejected with a stable code and recorded in the rejection audit.
  const d = await childOf(fx, 'd')
  const invalid = await fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a'), childInput(d, 'T-d', 'missing-verify')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-req-invalid',
  }).then(() => null, error => error)
  assert.ok(invalid)
  assert.equal(invalid.httpStatus, 409)
  assert.equal(invalid.i18n?.code, 'integration.invalid-child')
  const view = fx.store.workflowView(fx.store.get(fx.goal.id))
  assert.equal(view.integration.items.length, 1)
  assert.equal(view.integration.currentId, candidate.id)
  const rejections = await fx.store.workflowStore(fx.store.get(fx.goal.id)).listRecords('integration-rejection')
  assert.ok(rejections.records.some(record => record.code === 'integration.invalid-child'))
  assert.ok(rejections.records.some(record => record.code === 'integration.conflict'))
})

test('AC-CANDIDATE-INTEGRATION-01 baseline and drift guards reject without producing a candidate', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  await passedChildRecord(fx, a, 'ver-a')
  await passedChildRecord(fx, b, 'ver-b')
  // A child whose declared tree does not match its commit is drift.
  const drifted = { ...childInput(a, 'T-1', 'ver-a'), tree: 'f'.repeat(40) }
  await assert.rejects(buildIntegrationCandidate({ repo: fx.repo, baseSha: fx.baseline,
    children: [drifted, childInput(b, 'T-2', 'ver-b')] }), error => error.code === 'integration.drift')
  // An unapproved/non-immutable baseline is rejected, never resolved from HEAD or worktree.
  await assert.rejects(buildIntegrationCandidate({ repo: fx.repo, baseSha: 'HEAD',
    children: [childInput(a, 'T-1', 'ver-a'), childInput(b, 'T-2', 'ver-b')] }), error => error.code === 'integration.baseline-unapproved')
  // Fewer than two distinct children is rejected.
  await assert.rejects(fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a')], expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'one',
  }), error => error.i18n?.code === 'integration.insufficient-children' || error.code === 'integration.insufficient-children')
  // Verification revoked after initial pass (later failed record) makes the child invalid.
  await passedChildRecord(fx, a, 'ver-a-revoked', { result: 'failed', at: '2026-12-20T00:02:00.000Z' })
  await assert.rejects(fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'revoked',
  }), error => {
    assert.ok(error instanceof IntegrationError || error.httpStatus === 409)
    return (error.i18n?.code ?? error.code) === 'integration.invalid-child'
  })
})

test('AC-CANDIDATE-INTEGRATION-01 superseded child ticket or superseded verification is rejected', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  await passedChildRecord(fx, a, 'ver-a')
  await passedChildRecord(fx, b, 'ver-b')
  // Source ticket was superseded by a newer attempt: child is no longer eligible.
  fx.store.engine = {
    readConfig: () => ({ config: fx.config }),
    state: { tickets: { ...fx.store.engine.state.tickets,
      'T-1': { ...fx.store.engine.state.tickets['T-1'], status: 'superseded', supersededBy: 'T-9' } } },
  }
  await assert.rejects(fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, { kind: 'ticket', id: 'T-1' }, 'ver-a'), childInput(b, { kind: 'ticket', id: 'T-2' }, 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'superseded-ticket',
  }), error => (error.i18n?.code ?? error.code) === 'integration.invalid-child'
    && error.i18n?.values?.reason === 'integration.child-superseded')
  // Verification record itself was superseded after passing.
  fx.store.engine = { readConfig: () => ({ config: fx.config }) }
  const ledger = fx.store.workflowStore(fx.store.get(fx.goal.id))
  const ticketB = ticketIdFor(b)
  await ledger.appendRecord({
    id: 'ver-b-superseded', kind: 'verification', at: '2026-12-20T00:05:00.000Z', result: 'passed',
    supersededBy: 'ver-b-next',
    target: b.commit, candidate: { id: b.id, commit: b.commit, tree: b.tree, digest: b.digest, baseSha: b.baseSha },
    ticketId: ticketB, source: { kind: 'ticket', id: ticketB, ticketId: ticketB, goalId: fx.goal.id },
    acIds: ['AC-INT-001', 'AC-INT-002'], evidenceRefs: ['ver-b-superseded.log'],
  })
  await assert.rejects(fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'superseded-verification',
  }), error => (error.i18n?.code ?? error.code) === 'integration.invalid-child')
  const view = fx.store.workflowView(fx.store.get(fx.goal.id))
  assert.equal(view.integration.items.length, 0)
  const rejections = await ledger.listRecords('integration-rejection')
  assert.ok(rejections.records.some(record => record.code === 'integration.invalid-child'))
})

test('AC-CANDIDATE-INTEGRATION-02 independent verification binds only the integration candidate', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  await passedChildRecord(fx, a, 'ver-a')
  await passedChildRecord(fx, b, 'ver-b')
  const { candidate } = await fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-1',
  })
  // Production path: creating an integration candidate creates its own pending independent review-code node bound
  // to the candidate identity (kind/id/commit/tree/digest), so the workflow loop can dispatch a real review.
  const pendingReview = fx.store.workflowStore(fx.store.get(fx.goal.id)).ensureLoaded().nodes
    .find(node => node.id === `review-integration-${candidate.id}`)
  assert.ok(pendingReview, 'pending independent review node created for integration candidate')
  assert.equal(pendingReview.taskRole, 'review-code')
  assert.equal(pendingReview.deliverable, 'report')
  assert.equal(pendingReview.status, 'pending')
  assert.equal(pendingReview.independent, true)
  assert.equal(pendingReview.bindsTarget, true)
  assert.equal(pendingReview.candidate.kind, 'integration')
  assert.equal(pendingReview.candidate.id, candidate.id)
  assert.equal(pendingReview.candidate.commit, candidate.commit)
  assert.equal(pendingReview.candidate.tree, candidate.tree)
  assert.equal(pendingReview.candidate.digest, candidate.digest)
  let seen = null
  fx.store.engine = {
    readConfig: () => ({ config: fx.config }),
    integrationVerifier: async input => {
      seen = input
      assert.equal(input.candidate.id, candidate.id)
      const manifest = JSON.parse(await readFile(input.scene.manifestFile, 'utf8'))
      assert.equal(manifest.kind, 'integration')
      assert.equal(manifest.candidate.id, candidate.id)
      assert.equal(manifest.candidate.digest, candidate.digest)
      assert.equal(run(input.scene.dir, ['rev-parse', 'HEAD^{tree}']), candidate.tree)
      assert.equal(await readFile(join(input.scene.dir, 'a.txt'), 'utf8'), 'a\n')
      assert.equal(await readFile(join(input.scene.dir, 'b.txt'), 'utf8'), 'b\n')
      return { checks: [{ id: 'integration-combined', status: 'passed', detail: 'combined checks passed',
        evidenceRefs: ['combo-pass.log'] }], evidenceRefs: ['combo-pass.log'] }
    },
  }
  const result = await fx.store.verifyIntegrationCandidate(fx.goal, { candidateId: candidate.id, requestId: 'verify-1' })
  assert.ok(seen, 'verifier ran in a fresh validation scene')
  assert.equal(result.verification.status, 'passed')
  assert.equal(result.verification.candidate.id, candidate.id)
  assert.equal(result.verification.candidate.commit, candidate.commit)
  assert.equal(result.verification.candidate.tree, candidate.tree)
  const ledger = fx.store.workflowStore(fx.store.get(fx.goal.id))
  const records = await ledger.listRecords('integration-verification')
  const record = records.records.find(entry => entry.candidate?.id === candidate.id)
  assert.ok(record)
  assert.equal(record.candidate.digest, candidate.digest)
  assert.equal(record.candidate.commit, candidate.commit)
  assert.equal(record.status, 'passed')
  assert.deepEqual(record.evidenceRefs, ['combo-pass.log'])
  // Integration verification evidence never impersonates child verification records.
  assert.ok(records.records.every(entry => entry.kind === 'integration-verification'))
  const view = fx.store.workflowView(fx.store.get(fx.goal.id))
  assert.equal(view.integration.currentId, candidate.id)
  assert.equal(view.integration.items[0].status, 'passed')
  assert.equal(await fx.store.integrationDeliveryHold(fx.store.get(fx.goal.id), { candidate }), null)
})

test('AC-CANDIDATE-INTEGRATION-02 combination failure blocks delivery, keeps evidence, and new candidate re-verifies', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  await passedChildRecord(fx, a, 'ver-a')
  await passedChildRecord(fx, b, 'ver-b')
  const { candidate } = await fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-1',
  })
  fx.store.engine = {
    readConfig: () => ({ config: fx.config }),
    integrationVerifier: async () => ({
      checks: [
        { id: 'integration-combined', status: 'failed', detail: 'a.txt and b.txt break together', evidenceRefs: ['combo-fail.log'] },
      ],
      evidenceRefs: ['combo-fail.log'],
    }),
  }
  const failed = await fx.store.verifyIntegrationCandidate(fx.goal, { candidateId: candidate.id, requestId: 'verify-fail' })
  assert.equal(failed.verification.status, 'failed')
  assert.equal(failed.verification.reasonCode, 'integration.combination-failed')
  const view = fx.store.workflowView(fx.store.get(fx.goal.id))
  const failedItem = view.integration.items.find(item => item.id === candidate.id)
  assert.equal(failedItem.status, 'failed')
  assert.deepEqual(failedItem.verification.checks.map(check => check.id), ['integration-combined'])
  assert.deepEqual(failedItem.verification.evidenceRefs, ['combo-fail.log'])
  assert.ok(failedItem.verification.recordId)
  // Delivery guard blocks the failed integration candidate and says why.
  const hold = await fx.store.integrationDeliveryHold(fx.store.get(fx.goal.id), { candidate })
  assert.ok(hold)
  assert.equal(hold.reasonI18n.code, 'engine.delivery-integration-failed')
  const engineStub = Object.create(Engine.prototype)
  engineStub.state = { tickets: { T1: { id: 'T1', goalId: fx.goal.id } } }
  engineStub.goals = fx.store
  const engineHold = await engineStub.deliveryHold('T1', { candidate })
  assert.equal(engineHold?.reasonI18n?.code, 'engine.delivery-integration-failed')

  // Fix: a new integration candidate is generated and independently re-verified; the old failed record stays.
  const aFixed = await childOf(fx, 'aFixed', 'a.txt', 'a-fixed\n')
  await passedChildRecord(fx, aFixed, 'ver-a-fixed')
  const second = await fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(aFixed, 'T-1b', 'ver-a-fixed'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-2',
  })
  assert.notEqual(second.candidate.id, candidate.id)
  assert.equal(second.candidate.supersedes, candidate.id)
  let calls = 0
  fx.store.engine = {
    readConfig: () => ({ config: fx.config }),
    integrationVerifier: async () => {
      calls += 1
      return { checks: [{ id: 'integration-combined', status: 'passed', detail: 'ok', evidenceRefs: ['combo-pass-2.log'] }],
        evidenceRefs: ['combo-pass-2.log'] }
    },
  }
  const passed = await fx.store.verifyIntegrationCandidate(fx.goal, { candidateId: second.candidate.id, requestId: 'verify-2' })
  assert.equal(calls, 1, 'new candidate is verified independently, not by reusing child verification')
  assert.equal(passed.verification.status, 'passed')
  const after = fx.store.workflowView(fx.store.get(fx.goal.id))
  assert.equal(after.integration.currentId, second.candidate.id)
  const old = after.integration.items.find(item => item.id === candidate.id)
  assert.equal(old.status, 'failed')
  assert.equal(old.supersededBy, second.candidate.id)
  assert.deepEqual(old.verification.evidenceRefs, ['combo-fail.log'])
  assert.equal(await fx.store.integrationDeliveryHold(fx.store.get(fx.goal.id), { candidate: second.candidate }), null)
  // Stale verification requests targeting the superseded candidate are refused.
  await assert.rejects(fx.store.verifyIntegrationCandidate(fx.goal, { candidateId: candidate.id, requestId: 'verify-stale' }),
    error => error.httpStatus === 409)
  // Delivering a different candidate than the current integration is refused.
  const mismatch = await fx.store.integrationDeliveryHold(fx.store.get(fx.goal.id), { candidate: a })
  assert.ok(mismatch)
})

test('AC-CANDIDATE-INTEGRATION-03 single candidate semantics and manifest stay backward compatible', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const a = await childOf(fx, 'single')
  assert.equal(a.schemaVersion, 1)
  assert.match(a.id, /^cand_[0-9a-f]{16}$/)
  assert.equal('kind' in a, false)
  assert.match(a.digest, /^[0-9a-f]{64}$/)
})

const fullVerifyCommand = results =>
  `node -e 'const f=String.fromCharCode(96).repeat(3);console.log([f+"json",JSON.stringify({acResults:${JSON.stringify(results)}}),f].join("\\n"))'`

async function seedIndependentReview(fx, candidate, verdict = 'pass') {
  const ledger = fx.store.workflowStore(fx.store.get(fx.goal.id))
  await ledger.atomic(state => {
    state.nodes = [...(state.nodes ?? []), {
      id: 'review-integration-1', taskRole: 'review-code', status: 'succeeded', bindsTarget: true,
      outputs: {
        candidate: { kind: 'integration', id: candidate.id, commit: candidate.commit, tree: candidate.tree, digest: candidate.digest },
        report: ['```json', JSON.stringify({ verdict, blocking: verdict === 'pass' ? [] : ['组合回归失败'], evidenceRefs: ['review-int.log'], dimensions: { correctness: verdict, regression: verdict } }), '```'].join('\n'),
      },
    }]
  })
}

test('AC-CANDIDATE-INTEGRATION-01 delivery guard rejects missing candidate and duplicate child inputs', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  await passedChildRecord(fx, a, 'ver-a')
  await passedChildRecord(fx, b, 'ver-b')
  await assert.rejects(fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a'), childInput(a, 'T-1', 'ver-a'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-dup',
  }), error => (error.i18n?.code ?? error.code) === 'integration.invalid-child')
  const { candidate } = await fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-1',
  })
  fx.store.engine = {
    readConfig: () => ({ config: fx.config }),
    integrationVerifier: async () => ({
      checks: [{ id: 'combo', status: 'passed', detail: 'ok', evidenceRefs: ['combo.log'] }], evidenceRefs: ['combo.log'],
    }),
  }
  await fx.store.verifyIntegrationCandidate(fx.goal, { candidateId: candidate.id, requestId: 'verify-1' })
  assert.equal(await fx.store.integrationDeliveryHold(fx.store.get(fx.goal.id), { candidate }), null)
  const missing = await fx.store.integrationDeliveryHold(fx.store.get(fx.goal.id), {})
  assert.ok(missing, 'missing delivery candidate must be blocked on an integration goal')
  assert.equal(missing.reasonI18n.code, 'engine.delivery-integration-unverified')
  const engineStub = Object.create(Engine.prototype)
  engineStub.state = { tickets: { T1: { id: 'T1', goalId: fx.goal.id } } }
  engineStub.goals = fx.store
  const engineMissing = await engineStub.deliveryHold('T1', {})
  assert.equal(engineMissing?.reasonI18n?.code, 'engine.delivery-integration-unverified')
})

test('AC-CANDIDATE-INTEGRATION-02 default verifier runs gates/fullVerify/review, persists failure evidence, and delivery rechecks child validity/drift', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  fx.config.repos[0].gates = [
    { name: 'unit', command: 'echo gate-ok' },
    { name: 'marker', command: 'echo MARKER-OK', requireOutput: 'MARKER-OK' },
    { name: 'missing-marker', command: 'echo other-output', requireOutput: 'NEEDED-MARKER' },
    { name: 'escape', command: 'echo escaped', cwd: '../outside-scene' },
    { name: 'changed', passChangedFiles: true,
      command: `node -e "const a=process.argv.slice(1);process.exit(a.includes('a.txt')&&a.includes('b.txt')?0:7)"` },
  ]
  fx.config.repos[0].workflow.fullVerify = [{ name: 'full', acIds: ['AC-INT-001', 'AC-INT-002'], command: fullVerifyCommand([
    { acId: 'AC-INT-001', result: 'failed', detail: 'combined regression' },
    { acId: 'AC-INT-002', result: 'passed', detail: 'ok' },
  ]) }]
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  await passedChildRecord(fx, a, 'ver-a')
  await passedChildRecord(fx, b, 'ver-b')
  const { candidate } = await fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-def-fail',
  })
  await seedIndependentReview(fx, candidate, 'pass')
  fx.store.engine = { readConfig: () => ({ config: fx.config }) }
  const failed = await fx.store.verifyIntegrationCandidate(fx.goal, { candidateId: candidate.id, requestId: 'verify-def-fail' })
  assert.equal(failed.verification.status, 'failed')
  assert.equal(failed.verification.reasonCode, 'integration.combination-failed')
  assert.ok(failed.verification.evidenceRefs.length > 0, 'failed default verification keeps evidenceRefs')
  assert.ok(failed.verification.checks.some(check => check.status === 'failed' && (check.evidenceRefs?.length ?? 0) > 0))
  assert.ok(failed.verification.checks.some(check => check.id === 'gate:missing-marker' && check.status === 'failed'
    && /missing evidence/.test(check.detail)))
  assert.ok(failed.verification.checks.some(check => check.id === 'gate:escape' && check.status === 'failed'
    && /越出验证现场/.test(check.detail)))
  assert.ok(failed.verification.checks.some(check => check.id === 'gate:changed' && check.status === 'passed'))
  for (const ref of failed.verification.evidenceRefs) {
    const artifact = artifactPathOf(fx.stateDir, ref)
    assert.ok(artifact, `evidence ref is durable: ${ref}`)
    await readFile(artifact, 'utf8')
  }
  const failedHold = await fx.store.integrationDeliveryHold(fx.store.get(fx.goal.id), { candidate })
  assert.equal(failedHold?.reasonI18n?.code, 'engine.delivery-integration-failed')

  // Fresh baseline fixture for the passing path + delivery rechecks.
  const ok = await repoFixture()
  t.after(() => rm(ok.root, { recursive: true, force: true }))
  ok.config.repos[0].gates = [
    { name: 'unit', command: 'echo gate-ok' },
    { name: 'marker', command: 'echo MARKER-OK', requireOutput: 'MARKER-OK' },
    { name: 'changed', passChangedFiles: true,
      command: `node -e "const a=process.argv.slice(1);process.exit(a.includes('a.txt')&&a.includes('b.txt')?0:7)"` },
  ]
  ok.config.repos[0].workflow.fullVerify = [{ name: 'full', acIds: ['AC-INT-001', 'AC-INT-002'], command: fullVerifyCommand([
    { acId: 'AC-INT-001', result: 'passed', detail: 'ok' },
    { acId: 'AC-INT-002', result: 'passed', detail: 'ok' },
  ]) }]
  const c = await childOf(ok, 'a')
  const d = await childOf(ok, 'b')
  await passedChildRecord(ok, c, 'ver-c')
  await passedChildRecord(ok, d, 'ver-d')
  const second = await ok.store.createIntegrationCandidate(ok.goal, {
    children: [childInput(c, 'T-1', 'ver-c'), childInput(d, 'T-2', 'ver-d')],
    expectedRevision: 1, expectedTarget: ok.baseline, requestId: 'int-def-pass',
  })
  await seedIndependentReview(ok, second.candidate, 'pass')
  ok.store.engine = { readConfig: () => ({ config: ok.config }) }
  const passed = await ok.store.verifyIntegrationCandidate(ok.goal, { candidateId: second.candidate.id, requestId: 'verify-def-pass' })
  assert.equal(passed.verification.status, 'passed', JSON.stringify(passed.verification.checks.map(check => [check.id, check.status, check.detail])))
  assert.ok(passed.verification.evidenceRefs.length >= 3, 'gate, fullVerify and review artifacts are persisted')
  assert.ok(passed.verification.checks.some(check => /gate|unit/.test(check.id)))
  assert.ok(passed.verification.checks.some(check => check.id === 'gate:marker' && check.status === 'passed'))
  assert.ok(passed.verification.checks.some(check => check.id === 'gate:changed' && check.status === 'passed'))
  assert.ok(passed.verification.checks.some(check => /full/.test(check.id)))
  assert.ok(passed.verification.checks.some(check => /review/.test(check.id)))
  const ledger = ok.store.workflowStore(ok.store.get(ok.goal.id))
  assert.equal(await ok.store.integrationDeliveryHold(ok.store.get(ok.goal.id), { candidate: second.candidate }), null)
  // Child verification revoked after integration passed: delivery must refuse before publishing.
  await passedChildRecord(ok, c, 'ver-c-revoked',
    { result: 'failed', acIds: ['AC-INT-001'], at: '2026-12-20T00:02:00.000Z' })
  const invalidChild = await ok.store.integrationDeliveryHold(ok.store.get(ok.goal.id), { candidate: second.candidate })
  assert.equal(invalidChild?.reasonI18n?.code, 'engine.delivery-integration-child-invalid')
  // Restore child validity, then simulate stored candidate tree drift: delivery must re-verify against git.
  await passedChildRecord(ok, c, 'ver-c-restored', { at: '2026-12-20T00:03:00.000Z' })
  assert.equal(await ok.store.integrationDeliveryHold(ok.store.get(ok.goal.id), { candidate: second.candidate }), null)
  const tamperedTree = 'f'.repeat(40)
  await ledger.atomic(state => {
    const item = state.integrations.items.find(entry => entry.id === second.candidate.id)
    item.tree = tamperedTree
  })
  const drifted = await ok.store.integrationDeliveryHold(ok.store.get(ok.goal.id), {
    candidate: { ...second.candidate, tree: tamperedTree },
  })
  assert.equal(drifted?.reasonI18n?.code, 'engine.delivery-integration-drift')
})

test('AC-CANDIDATE-INTEGRATION-02 workflow loop auto-verifies after the bound independent review node succeeds', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  fx.config.repos[0].gates = [{ name: 'unit', command: 'echo gate-ok' }]
  fx.config.repos[0].workflow.fullVerify = [{ name: 'full', acIds: ['AC-INT-001', 'AC-INT-002'], command: fullVerifyCommand([
    { acId: 'AC-INT-001', result: 'passed', detail: 'ok' },
    { acId: 'AC-INT-002', result: 'passed', detail: 'ok' },
  ]) }]
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  await passedChildRecord(fx, a, 'ver-a')
  await passedChildRecord(fx, b, 'ver-b')
  const { candidate } = await fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-loop',
  })
  fx.store.engine = { readConfig: () => ({ config: fx.config }) }
  const ledger = fx.store.workflowStore(fx.store.get(fx.goal.id))
  const reviewId = `review-integration-${candidate.id}`
  await ledger.atomic(state => {
    state.status = 'active'
    for (const node of state.nodes ?? []) {
      if (node.id === reviewId) {
        node.status = 'succeeded'
        node.inputDigest = 'review-digest'
        node.outputs = {
          candidate: { kind: 'integration', id: candidate.id, commit: candidate.commit, tree: candidate.tree, digest: candidate.digest },
          report: ['```json', JSON.stringify({
            verdict: 'pass', blocking: [], evidenceRefs: ['review-int.log'],
            dimensions: { correctness: 'pass', regression: 'pass' },
          }), '```'].join('\n'),
        }
      } else {
        // Freeze other template nodes so the planner cannot dispatch new tickets in this unit test; the automatic
        // verification step runs before planning.
        node.status = 'blocked'
        node.retry = false
      }
    }
  })
  const engineStub = {
    readConfig: () => ({ config: fx.config }),
    goals: fx.store,
    state: { tickets: {}, runs: [] },
    ctx: null,
  }
  await advanceWorkflow({
    engine: engineStub,
    goal: fx.store.get(fx.goal.id),
    store: ledger,
    view: fx.store.workflowView(fx.store.get(fx.goal.id)),
  })
  const view = fx.store.workflowView(fx.store.get(fx.goal.id))
  const item = view.integration.items.find(entry => entry.id === candidate.id)
  assert.equal(item.status, 'passed', JSON.stringify(item.verification?.checks?.map(check => [check.id, check.status, check.detail])))
  assert.equal(item.verification.reasonCode, null)
  assert.ok(item.verification.checks.some(check => check.id === 'gate:unit' && check.status === 'passed'))
  assert.ok(item.verification.checks.some(check => check.id === 'full:full' && check.status === 'passed'))
  assert.ok(item.verification.checks.some(check => check.id === 'review:independent' && check.status === 'passed'))
  assert.ok(item.verification.evidenceRefs.length >= 3)
  const records = await ledger.listRecords('integration-verification')
  assert.ok(records.records.some(record => record.candidate?.id === candidate.id && record.status === 'passed'))
})

test('AC-CANDIDATE-INTEGRATION-02 engine bind redirects the held delivery ticket, run and worktree to the verified integration candidate', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  await passedChildRecord(fx, a, 'ver-a')
  await passedChildRecord(fx, b, 'ver-b')
  const { candidate } = await fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-bind',
  })
  fx.store.engine = {
    readConfig: () => ({ config: fx.config }),
    integrationVerifier: async () => ({
      checks: [{ id: 'integration-combined', status: 'passed', detail: 'ok', evidenceRefs: ['combo-bind.log'] }],
      evidenceRefs: ['combo-bind.log'],
    }),
  }
  await fx.store.verifyIntegrationCandidate(fx.goal, { candidateId: candidate.id, requestId: 'verify-bind' })
  const deliverDir = join(fx.root, 'deliver-work')
  await git(['worktree', 'add', '-b', 'feature/int-deliver', deliverDir, fx.baseline], fx.repo)
  const state = {
    tickets: {
      'T-deliver': {
        id: 'T-deliver', goalId: fx.goal.id, status: 'workflow-held',
        workflow: { taskRole: 'implement', deliverable: 'change' },
        workflowHold: { runId: 'R-deliver', candidate: a },
        links: { worktree: deliverDir, branch: 'feature/int-deliver' },
      },
    },
    runs: [{
      id: 'R-deliver', ticketId: 'T-deliver', goalId: fx.goal.id,
      worktree: deliverDir, branch: 'feature/int-deliver', candidate: a, baseSha: fx.baseline,
    }],
  }
  state.atomic = async apply => apply(state)
  const engine = Object.create(Engine.prototype)
  engine.goals = fx.store
  engine.state = state
  engine.readConfig = () => ({ config: fx.config })
  // Unknown / unverified candidates cannot be bound.
  await assert.rejects(engine.bindIntegrationDelivery(fx.goal, { candidateId: 'intcand_missing' }),
    error => (error.i18n?.code ?? error.code) === 'engine.integration-superseded')
  const bound = await engine.bindIntegrationDelivery(fx.goal, { candidateId: candidate.id })
  assert.equal(bound.ok, true)
  assert.equal(bound.replayed, false)
  assert.equal(bound.candidate.kind, 'integration')
  assert.equal(bound.candidate.id, candidate.id)
  const ticket = state.tickets['T-deliver']
  const runRecord = state.runs[0]
  assert.equal(ticket.workflowHold.candidate.kind, 'integration')
  assert.equal(ticket.workflowHold.candidate.id, candidate.id)
  assert.equal(ticket.workflowHold.candidate.commit, candidate.commit)
  assert.equal(ticket.workflowHold.candidate.tree, candidate.tree)
  assert.equal(ticket.workflowHold.candidate.digest, candidate.digest)
  assert.equal(runRecord.candidate.kind, 'integration')
  assert.equal(runRecord.candidate.id, candidate.id)
  assert.equal(runRecord.baseSha, fx.baseline)
  assert.equal(ticket.integrationBindings.length, 1)
  assert.equal(ticket.integrationBindings[0].previousCandidateId, a.id)
  assert.equal(runRecord.previousCandidates[0].id, a.id)
  // The delivery worktree now holds exactly the integration commit/tree.
  assert.equal(run(deliverDir, ['rev-parse', 'HEAD']), candidate.commit)
  assert.equal(run(deliverDir, ['rev-parse', 'HEAD^{tree}']), candidate.tree)
  assert.equal(await readFile(join(deliverDir, 'a.txt'), 'utf8'), 'a\n')
  assert.equal(await readFile(join(deliverDir, 'b.txt'), 'utf8'), 'b\n')
  assert.equal(await engine.deliveryHold('T-deliver', { candidate: ticket.workflowHold.candidate }), null)
  // Same binding replay is idempotent and does not duplicate audit history.
  const replay = await engine.bindIntegrationDelivery(fx.goal, { candidateId: candidate.id })
  assert.equal(replay.replayed, true)
  assert.equal(ticket.integrationBindings.length, 1)
})

test('AC-CANDIDATE-INTEGRATION-01 partial AC pass record cannot mask an earlier failed AC verification', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  const ledger = fx.store.workflowStore(fx.store.get(fx.goal.id))
  await passedChildRecord(fx, a, 'ver-a-all-failed',
    { result: 'failed', at: '2026-12-20T00:01:00.000Z' })
  await passedChildRecord(fx, a, 'ver-a-partial-pass',
    { result: 'passed', acIds: ['AC-INT-001'], at: '2026-12-20T00:02:00.000Z' })
  await passedChildRecord(fx, b, 'ver-b')
  await assert.rejects(fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a-partial-pass'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'partial-ac-mask',
  }), error => (error.i18n?.code ?? error.code) === 'integration.invalid-child'
    && error.i18n?.values?.reason === 'integration.child-verification-revoked')
  const view = fx.store.workflowView(fx.store.get(fx.goal.id))
  assert.equal(view.integration.items.length, 0)
})

test('AC-CANDIDATE-INTEGRATION-02 default verifier runs executor dependency bootstrap before frontend gate', async t => {
  const fx = await repoFixture({
    '.gitignore': 'node_modules\n',
    'package.json': JSON.stringify({ name: 'fixture', private: true, version: '1.0.0' }),
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n",
  })
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  // Self-contained pnpm shim: CI runners have no pnpm, and a login shell may reorder PATH, so BASH_ENV puts the shim
  // ahead of any host pnpm after profiles run. The marker proves the executor invoked this shim, not a host binary.
  const binDir = join(fx.root, 'shim-bin')
  const marker = join(fx.root, 'pnpm-shim.log')
  await mkdir(binDir, { recursive: true })
  await writeFile(join(binDir, 'pnpm'),
    `#!/bin/sh\nprintf '%s\\n' "$*" > ${JSON.stringify(marker)}\nmkdir -p node_modules\nexit 0\n`)
  await chmod(join(binDir, 'pnpm'), 0o755)
  const bashEnv = join(fx.root, 'shim-path.sh')
  // Keep the running Node binary reachable too: login profiles may reset PATH (dropping both the host pnpm and the
  // setup-node directory), which would otherwise turn the frontend gate command `node -e ...` into exit 127.
  const nodeBinDir = dirname(process.execPath)
  await writeFile(bashEnv, `export PATH=${JSON.stringify(`${binDir}:${nodeBinDir}:$PATH`)}\n`)
  const priorPath = process.env.PATH
  const priorBashEnv = process.env.BASH_ENV
  process.env.PATH = `${binDir}:${priorPath ?? ''}`
  process.env.BASH_ENV = bashEnv
  t.after(() => {
    if (priorPath === undefined) delete process.env.PATH
    else process.env.PATH = priorPath
    if (priorBashEnv === undefined) delete process.env.BASH_ENV
    else process.env.BASH_ENV = priorBashEnv
  })
  fx.config.executor = { gateTimeoutMs: 30000 }
  fx.config.repos[0].gates = [
    { name: 'frontend', command: `node -e "const fs=require('fs');process.exit(fs.existsSync('node_modules')?0:9)"` },
  ]
  fx.config.repos[0].workflow.fullVerify = [{ name: 'full', acIds: ['AC-INT-001', 'AC-INT-002'], command: fullVerifyCommand([
    { acId: 'AC-INT-001', result: 'passed', detail: 'ok' },
    { acId: 'AC-INT-002', result: 'passed', detail: 'ok' },
  ]) }]
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  await passedChildRecord(fx, a, 'ver-a')
  await passedChildRecord(fx, b, 'ver-b')
  const { candidate } = await fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-bootstrap',
  })
  await seedIndependentReview(fx, candidate, 'pass')
  fx.store.engine = { readConfig: () => ({ config: fx.config }) }
  const result = await fx.store.verifyIntegrationCandidate(fx.goal, { candidateId: candidate.id, requestId: 'verify-bootstrap' })
  assert.equal(result.verification.status, 'passed', JSON.stringify(result.verification.checks.map(check => [check.id, check.status, check.detail])))
  assert.ok(result.verification.checks.some(check => check.id === 'bootstrap:pnpm' && check.status === 'passed'))
  assert.ok(result.verification.checks.some(check => check.id === 'gate:frontend' && check.status === 'passed'))
  assert.equal(await readFile(marker, 'utf8'), 'install --frozen-lockfile\n')
})

test('AC-CANDIDATE-INTEGRATION-01/02 rebinding the contract baseline invalidates old integration candidates for verification, binding and delivery', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  await passedChildRecord(fx, a, 'ver-a')
  await passedChildRecord(fx, b, 'ver-b')
  const { candidate } = await fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-rebind',
  })
  fx.store.engine = {
    readConfig: () => ({ config: fx.config }),
    integrationVerifier: async () => ({
      checks: [{ id: 'integration-combined', status: 'passed', detail: 'ok', evidenceRefs: ['combo-rebind.log'] }],
      evidenceRefs: ['combo-rebind.log'],
    }),
  }
  await fx.store.verifyIntegrationCandidate(fx.goal, { candidateId: candidate.id, requestId: 'verify-rebind' })
  assert.equal(await fx.store.integrationDeliveryHold(fx.store.get(fx.goal.id), { candidate }), null)

  await writeFile(join(fx.repo, 'next-baseline.txt'), 'next\n')
  run(fx.repo, ['add', '-A'])
  run(fx.repo, ['commit', '-q', '-m', 'next baseline'])
  const nextBaseline = run(fx.repo, ['rev-parse', 'HEAD'])
  await fx.store.confirmWorkflowTarget(fx.goal, {
    target: nextBaseline, actor: { kind: 'human', id: 'u1' }, requestId: 'confirm-int-2',
    expectedRevision: 1, expectedTarget: fx.baseline,
  })

  // The old candidate is no longer projected as a current passed candidate after the baseline rebind.
  const view = fx.store.workflowView(fx.store.get(fx.goal.id))
  const viewItem = view.integration.items.find(entry => entry.id === candidate.id)
  assert.equal(viewItem?.status, 'stale')
  assert.equal(viewItem?.stale, true)
  assert.equal(viewItem?.staleReason, 'integration.baseline-drift')

  // Old baseline candidate cannot be re-verified against the new contract baseline.
  let verifierCalls = 0
  fx.store.engine = {
    readConfig: () => ({ config: fx.config }),
    integrationVerifier: async () => { verifierCalls += 1; return { checks: [{ id: 'combo', status: 'passed', detail: 'ok' }] } },
  }
  await assert.rejects(fx.store.verifyIntegrationCandidate(fx.goal, { candidateId: candidate.id, requestId: 'verify-rebind-old' }),
    error => error.httpStatus === 409 && error.i18n?.code === 'integration.baseline-drift')
  assert.equal(verifierCalls, 0)
  await assert.rejects(fx.store.verifyIntegrationCandidate(fx.goal, { candidateId: candidate.id, requestId: 'verify-rebind' }),
    error => error.httpStatus === 409 && error.i18n?.code === 'integration.baseline-drift')

  // Old candidate cannot be delivered or bound into a delivery worktree.
  const hold = await fx.store.integrationDeliveryHold(fx.store.get(fx.goal.id), { candidate })
  assert.equal(hold?.reasonI18n?.code, 'engine.delivery-integration-drift')
  const deliverDir = join(fx.root, 'deliver-work-rebind')
  await git(['worktree', 'add', '-b', 'feature/int-deliver-rebind', deliverDir, nextBaseline], fx.repo)
  const state = {
    tickets: {
      'T-deliver-rebind': {
        id: 'T-deliver-rebind', goalId: fx.goal.id, status: 'workflow-held',
        workflow: { taskRole: 'implement', deliverable: 'change' },
        workflowHold: { runId: 'R-deliver-rebind', candidate: a },
        links: { worktree: deliverDir, branch: 'feature/int-deliver-rebind' },
      },
    },
    runs: [{
      id: 'R-deliver-rebind', ticketId: 'T-deliver-rebind', goalId: fx.goal.id,
      worktree: deliverDir, branch: 'feature/int-deliver-rebind', candidate: a, baseSha: fx.baseline,
    }],
  }
  state.atomic = async apply => apply(state)
  const engine = Object.create(Engine.prototype)
  engine.goals = fx.store
  engine.state = state
  engine.readConfig = () => ({ config: fx.config })
  await assert.rejects(engine.bindIntegrationDelivery(fx.goal, { candidateId: candidate.id }),
    error => error.httpStatus === 409 && (error.i18n?.code ?? error.code) === 'engine.delivery-integration-drift')
  assert.equal(run(deliverDir, ['rev-parse', 'HEAD']), nextBaseline)
  assert.equal(state.tickets['T-deliver-rebind'].workflowHold.candidate.id, a.id)
  assert.equal(state.tickets['T-deliver-rebind'].integrationBindings, undefined)

  // Child bindings from the old baseline are rejected by child validity checks after the rebind.
  const itemsBefore = fx.store.workflowView(fx.store.get(fx.goal.id)).integration.items.length
  await assert.rejects(fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 2, expectedTarget: nextBaseline, requestId: 'int-rebind-old-children',
  }), error => error.httpStatus === 409
    && ['integration.baseline-drift', 'integration.invalid-child'].includes(error.i18n?.code ?? error.code))
  assert.equal(fx.store.workflowView(fx.store.get(fx.goal.id)).integration.items.length, itemsBefore)
})

test('AC-CANDIDATE-INTEGRATION-02 baseline change during independent verification records a failure instead of passing', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  await passedChildRecord(fx, a, 'ver-a')
  await passedChildRecord(fx, b, 'ver-b')
  const { candidate } = await fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(a, 'T-1', 'ver-a'), childInput(b, 'T-2', 'ver-b')],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-race',
  })
  await writeFile(join(fx.repo, 'next-baseline.txt'), 'next\n')
  run(fx.repo, ['add', '-A'])
  run(fx.repo, ['commit', '-q', '-m', 'next baseline'])
  const nextBaseline = run(fx.repo, ['rev-parse', 'HEAD'])
  fx.store.engine = {
    readConfig: () => ({ config: fx.config }),
    integrationVerifier: async () => {
      const ledger = fx.store.workflowStore(fx.store.get(fx.goal.id))
      await ledger.atomic(next => {
        next.contract = { ...next.contract, target: nextBaseline, revision: Number(next.contract.revision) + 1 }
      })
      return { checks: [{ id: 'integration-combined', status: 'passed', detail: 'ok', evidenceRefs: ['combo-race.log'] }],
        evidenceRefs: ['combo-race.log'] }
    },
  }
  const result = await fx.store.verifyIntegrationCandidate(fx.goal, { candidateId: candidate.id, requestId: 'verify-race' })
  assert.equal(result.verification.status, 'failed')
  assert.equal(result.verification.reasonCode, 'integration.baseline-drift')
  assert.ok(result.verification.failedChecks.length > 0)
  assert.ok(result.verification.evidenceRefs.length > 0)
  const item = result.candidate
  assert.equal(item.status, 'failed')
  const hold = await fx.store.integrationDeliveryHold(fx.store.get(fx.goal.id), { candidate })
  assert.ok(hold)
  assert.equal(hold.reasonI18n.code, 'engine.delivery-integration-drift')
})
