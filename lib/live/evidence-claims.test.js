import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoordinationStore } from './coordination.js'
import { normalizeClaims, evaluateConsensus, deriveClaims, validateReportClaims } from './evidence-claims.js'
import { acceptedConclusionOf } from './collab-handoff.js'

const sha256 = content => createHash('sha256').update(content).digest('hex')

async function artifactFixture(t, name = 'experiment.log', content = 'experiment result: 42\n') {
  const dir = await mkdtemp(join(tmpdir(), 'claims-'))
  await mkdir(join(dir, 'artifacts'), { recursive: true })
  await writeFile(join(dir, 'artifacts', name), content)
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, name, content, bytes: Buffer.byteLength(content), sha256: sha256(content) }
}

async function storeFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'claims-coord-'))
  const store = new CoordinationStore({ stateDir: dir })
  await store.load()
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, store }
}

async function readyCollaboration(store) {
  const { id } = await store.createCollaboration({ goalId: 'G-CLAIMS', title: '证据共识' })
  const plan = await store.proposePlan(id, { tasks: [{ key: 'exp', title: '实验', roleId: 'R-000001' }] })
  await store.adoptPlan(id, plan.id)
  await store.updateTask(id, plan.tasks[0].id, { status: 'succeeded' })
  return { id, plan, taskId: plan.tasks[0].id }
}

const passedLedger = (goalId, input = {}) => ({
  outcome: 'passed', goalId, planId: String(input?.planId ?? ''), planRevision: Number(input?.planRevision ?? 0),
  target: String(input?.target ?? ''),
  acs: [{ acId: 'AC-EVIDENCE-CONSENSUS-01', state: 'passed', validity: 'current', evidenceRefs: ['artifact:experiment.log'] }],
})
const claimEvidence = (fixture, over = {}) => ({
  ref: `artifact:${fixture.name}`, sha256: fixture.sha256, bytes: fixture.bytes,
  recordedAt: '2026-12-20T00:00:00.000Z', goalId: 'G-CLAIMS', verifierRole: 'verifier-b', ...over,
})

test('AC-EVIDENCE-CONSENSUS-01 hypothesis and counter-evidence keep both sources and artifact binding', async t => {
  const fixture = await artifactFixture(t)
  const actor = { kind: 'member', id: 'inst-a' }
  const pack = normalizeClaims([
    { id: 'H1', kind: 'hypothesis', text: '缓存能把延迟降一半', target: 'G-CLAIMS', verifierRole: 'verifier-b',
      evidence: [{ ref: `artifact:${fixture.name}`, sha256: fixture.sha256, bytes: fixture.bytes, recordedAt: '2026-12-20T00:00:00.000Z', goalId: 'G-CLAIMS' }] },
    { id: 'CE1', kind: 'counter-evidence', text: '压测显示尾延迟未下降', relatedIds: ['H1'], target: 'G-CLAIMS',
      verifierRole: 'verifier-c', evidence: [claimEvidence(fixture, { verifierRole: 'verifier-c' })],
      sources: [{ kind: 'counter', instanceId: 'inst-b', at: '2026-12-20T00:00:00.000Z' }] },
  ], { now: '2026-12-20T00:00:00.000Z', actor, goalId: 'G-CLAIMS', planId: 'P1', planRevision: 1, stateDir: fixture.dir })
  assert.equal(pack.ok, true)
  assert.equal(pack.claims.length, 2)
  assert.equal(pack.claims[0].kind, 'hypothesis')
  assert.equal(pack.claims[1].kind, 'counter-evidence')
  assert.equal(pack.claims[0].target, 'G-CLAIMS')
  assert.equal(pack.claims[0].verifierRole, 'verifier-b')
  assert.equal(pack.claims[0].submittedBy.id, 'inst-a')
  assert.ok(pack.claims[0].sources.some(source => source.instanceId === 'inst-a'))
  assert.ok(pack.claims[1].sources.some(source => source.instanceId === 'inst-b'))
  const binding = pack.evidenceBindings[0]
  assert.equal(binding.sha256, fixture.sha256)
  assert.equal(binding.bytes, fixture.bytes)
  assert.equal(binding.recordedAt, '2026-12-20T00:00:00.000Z')
  assert.equal(binding.goalId, 'G-CLAIMS')
  assert.equal(binding.planId, 'P1')
  assert.equal(binding.planRevision, 1)
  assert.equal(binding.verifierRole, 'verifier-b')
  assert.equal(binding.submittedBy.id, 'inst-a')
  assert.equal(binding.target, 'G-CLAIMS')
  assert.equal(pack.claims[0].evidence.length, 1)
  assert.equal(pack.claims[1].evidence.length, 1)

  const spoof = normalizeClaims([{ kind: 'hypothesis', text: '伪造实例', fromInstanceId: 'inst-evil',
    target: 'G-CLAIMS', verifierRole: 'v', evidence: [{ ref: `artifact:${fixture.name}` }] }],
  { actor, goalId: 'G-CLAIMS', stateDir: fixture.dir })
  assert.equal(spoof.ok, false)
  assert.ok(spoof.errors.some(error => error.code === 'evidence.identity-mismatch'))

  const emptyCounter = normalizeClaims([{ kind: 'counter-evidence', text: '空反证', target: 'G-CLAIMS', verifierRole: 'v', evidence: [] }],
    { actor, goalId: 'G-CLAIMS', stateDir: fixture.dir })
  assert.equal(emptyCounter.ok, false)
  assert.ok(emptyCounter.errors.some(error => error.code === 'evidence.claim-evidence-required'))

  const noTarget = normalizeClaims([{ kind: 'hypothesis', text: '缺目标', verifierRole: 'v',
    evidence: [{ ref: `artifact:${fixture.name}` }] }], { actor, stateDir: fixture.dir })
  assert.equal(noTarget.ok, false)
  assert.ok(noTarget.errors.some(error => error.code === 'evidence.target-required'))

  const wrongTarget = normalizeClaims([{ kind: 'hypothesis', text: '错目标', target: 'G-OTHER', verifierRole: 'v',
    evidence: [{ ref: `artifact:${fixture.name}` }] }], { actor, goalId: 'G-CLAIMS', stateDir: fixture.dir })
  assert.equal(wrongTarget.ok, false)
  assert.ok(wrongTarget.errors.some(error => error.code === 'evidence.binding-mismatch'))

  const noVerifier = normalizeClaims([{ kind: 'hypothesis', text: '缺责任方', target: 'G-CLAIMS',
    evidence: [{ ref: `artifact:${fixture.name}` }] }], { actor, goalId: 'G-CLAIMS', stateDir: fixture.dir })
  assert.equal(noVerifier.ok, false)
  assert.ok(noVerifier.errors.some(error => error.code === 'evidence.verifier-required'))

  const missingArtifact = normalizeClaims([{ kind: 'counter-evidence', text: '缺原件', target: 'G-CLAIMS', verifierRole: 'v',
    evidence: [claimEvidence(fixture, { ref: 'artifact:not-there.log' })] }], { actor, goalId: 'G-CLAIMS', stateDir: fixture.dir })
  assert.equal(missingArtifact.ok, false)
  assert.ok(missingArtifact.errors.some(error => error.code === 'evidence.artifact-missing'))

  const tampered = normalizeClaims([{ kind: 'verified', text: '被改的原件', target: 'G-CLAIMS', verifierRole: 'v',
    evidence: [claimEvidence(fixture, { sha256: '0'.repeat(64) })] }],
  { actor, goalId: 'G-CLAIMS', stateDir: fixture.dir })
  assert.equal(tampered.ok, false)
  assert.ok(tampered.errors.some(error => error.code === 'evidence.digest-mismatch'))

  assert.equal(deriveClaims(pack.claims, fixture.dir)[0].bindingStatus, 'valid')
  await writeFile(join(fixture.dir, 'artifacts', fixture.name), 'tampered\n')
  const stale = evaluateConsensus({ claims: pack.claims, stateDir: fixture.dir, ledger: passedLedger('G-CLAIMS', { planId: 'P1', planRevision: 1 }), goalId: 'G-CLAIMS', planId: 'P1', planRevision: 1 })
  assert.equal(stale.ready, false)
  assert.equal(stale.status, 'pending')
  assert.ok(stale.blockers.some(blocker => blocker.code === 'evidence.stale'))
  await rm(join(fixture.dir, 'artifacts', fixture.name))
  const missing = evaluateConsensus({ claims: pack.claims, stateDir: fixture.dir, ledger: passedLedger('G-CLAIMS', { planId: 'P1', planRevision: 1 }), goalId: 'G-CLAIMS', planId: 'P1', planRevision: 1 })
  assert.equal(missing.ready, false)
  assert.ok(missing.blockers.some(blocker => blocker.code === 'evidence.missing'))

  // Old plan/revision/target bindings and ledger mismatches never pass.
  const planStale = evaluateConsensus({ claims: pack.claims, stateDir: fixture.dir, ledger: passedLedger('G-CLAIMS', { planId: 'P2', planRevision: 2 }),
    goalId: 'G-CLAIMS', planId: 'P2', planRevision: 2 })
  assert.equal(planStale.ready, false)
  assert.ok(planStale.blockers.some(blocker => blocker.code === 'consensus.claim-plan-mismatch'))
  const ledgerPlan = evaluateConsensus({ claims: [], stateDir: fixture.dir,
    ledger: { outcome: 'passed', goalId: 'G-CLAIMS', acs: passedLedger('G-CLAIMS').acs }, goalId: 'G-CLAIMS', planId: 'P1', planRevision: 1 })
  assert.ok(ledgerPlan.blockers.some(blocker => blocker.code === 'consensus.ledger-plan-mismatch'))
  const ledgerTarget = evaluateConsensus({ claims: [], stateDir: fixture.dir,
    ledger: { ...passedLedger('G-CLAIMS', { planId: 'P1', planRevision: 1, target: 'old-target' }) }, goalId: 'G-CLAIMS', planId: 'P1', planRevision: 1, target: 'new-target' })
  assert.ok(ledgerTarget.blockers.some(blocker => blocker.code === 'consensus.ledger-target-mismatch'))
})

test('AC-EVIDENCE-CONSENSUS-01 coordination messages bind claims to authenticated actor and stored artifact', async t => {
  const fixture = await artifactFixture(t)
  const { dir, store } = await storeFixture(t)
  await mkdir(join(dir, 'artifacts'), { recursive: true })
  await writeFile(join(dir, 'artifacts', fixture.name), fixture.content)
  const { id } = await readyCollaboration(store)
  const message = await store.addMessage(id, {
    fromInstanceId: 'inst-a', kind: 'observation', body: '提交假设与反证',
    claims: [
      { id: 'H1', kind: 'hypothesis', text: '假设 A', target: 'G-CLAIMS', verifierRole: 'independent',
        evidence: [claimEvidence(fixture, { verifierRole: 'independent' })] },
      { id: 'CE1', kind: 'counter-evidence', text: '反证 B', target: 'G-CLAIMS', relatedIds: ['H1'], verifierRole: 'independent',
        evidence: [claimEvidence(fixture, { verifierRole: 'independent' })], sources: [{ kind: 'counter', instanceId: 'inst-b' }] },
    ],
  }, { actor: { kind: 'member', id: 'inst-a' } })
  assert.equal(message.claims.length, 2)
  const stored = message.evidenceBindings.find(binding => binding.ref === `artifact:${fixture.name}`)
  assert.ok(stored)
  assert.equal(stored.sha256, fixture.sha256)
  assert.equal(stored.bytes, fixture.bytes)
  assert.equal(stored.recordedAt, '2026-12-20T00:00:00.000Z')
  assert.equal(stored.submittedBy.id, 'inst-a')
  assert.equal(stored.goalId, 'G-CLAIMS')
  assert.equal(stored.verifierRole, 'independent')
  assert.equal(stored.planId, store.collaborationView(id).currentPlanId)
  assert.equal(stored.planRevision, 1)
  assert.equal(message.claims[0].target, 'G-CLAIMS')
  const view = store.collaborationView(id)
  const shown = view.messages.find(item => item.id === message.id)
  assert.equal(shown.claims[0].bindingStatus, 'valid')
  await assert.rejects(() => store.addMessage(id, {
    fromInstanceId: 'inst-a', kind: 'note', body: '空反证',
    claims: [{ kind: 'counter-evidence', text: '无原件反证', target: 'G-CLAIMS', verifierRole: 'independent' }],
  }, { actor: { kind: 'member', id: 'inst-a' } }), error => error.i18n?.code === 'coordination.claim-invalid')
  await assert.rejects(() => store.addMessage(id, {
    fromInstanceId: 'inst-evil', kind: 'note', body: '冒用身份',
    claims: [{ kind: 'hypothesis', text: '伪造', fromInstanceId: 'inst-other', target: 'G-CLAIMS',
      verifierRole: 'independent', evidence: [{ ref: `artifact:${fixture.name}` }] }],
  }, { actor: { kind: 'member', id: 'inst-a' } }), error => error.httpStatus === 400)
})

test('AC-EVIDENCE-CONSENSUS-02 consensus without experiment or ledger evidence stays pending/suggestion and never closes', async t => {
  const fixture = await artifactFixture(t)
  const { dir, store } = await storeFixture(t)
  await mkdir(join(dir, 'artifacts'), { recursive: true })
  await writeFile(join(dir, 'artifacts', fixture.name), fixture.content)
  const { id } = await readyCollaboration(store)
  const planId = store.collaborationView(id).currentPlanId

  // No experiment support: old-style conclusion without claims must not be accepted or close the collaboration.
  const actor = { kind: 'member', id: 'inst-a' }
  const bare = await store.submitConclusion(id, { planId, summary: '无实验共识' }, { actor })
  const refused = await store.decideConclusion(id, bare.id, { accept: true })
  assert.notEqual(refused.status, 'accepted')
  assert.ok(['pending', 'suggestion'].includes(refused.status))
  assert.equal(store.collaborationView(id).status, 'active')
  assert.ok(refused.evaluation.suggestions.length > 0)
  const suggestion = refused.evaluation.suggestions[0]
  assert.ok(suggestion.hypothesis && suggestion.experiment && suggestion.expected && suggestion.owner)
  assert.equal(store.collaborationView(id).events.some(event => event.kind === 'conclusion.accepted'), false)

  // A conclusion with claims but a failing ledger stays suggestion with distinguishable experiment advice.
  store.evaluateEvidence = input => ({ outcome: 'failed', goalId: 'G-CLAIMS',
    planId: String(input?.planId ?? ''), planRevision: Number(input?.planRevision ?? 0), target: String(input?.target ?? ''),
    acs: [{ acId: 'AC-EVIDENCE-CONSENSUS-02', state: 'failed', validity: 'current', evidenceRefs: [] }] })
  const withClaims = await store.submitConclusion(id, {
    planId, summary: '带假设结论',
    claims: [{ id: 'H1', kind: 'hypothesis', text: '缩短等待能提升吞吐', target: 'G-CLAIMS', verifierRole: 'verifier-b',
      evidence: [claimEvidence(fixture)] }],
  }, { actor })
  const notReady = await store.decideConclusion(id, withClaims.id, { accept: true })
  assert.notEqual(notReady.status, 'accepted')
  assert.equal(notReady.status, 'suggestion')
  assert.equal(store.collaborationView(id).status, 'active')
  assert.ok(notReady.evaluation.suggestions.some(item => item.hypothesis === '缩短等待能提升吞吐'))
  assert.ok(notReady.evaluation.suggestions.some(item => item.acIds.includes('AC-EVIDENCE-CONSENSUS-02')))

  // Valid claims + passing ledger: only then accepted and closed.
  store.evaluateEvidence = input => passedLedger('G-CLAIMS', input)
  const valid = await store.submitConclusion(id, {
    planId, summary: '实验支撑的结论',
    claims: [
      { id: 'V1', kind: 'verified', text: '缓存降延迟', target: 'G-CLAIMS', verifierRole: 'verifier-b',
        evidence: [claimEvidence(fixture)] },
      { id: 'CE1', kind: 'counter-evidence', text: '尾延迟未降', target: 'G-CLAIMS', relatedIds: ['V1'], verifierRole: 'verifier-c',
        evidence: [claimEvidence(fixture, { verifierRole: 'verifier-c' })] },
    ],
  }, { actor })
  await rm(join(dir, 'artifacts', fixture.name))
  // Original artifact removed after submit: stored binding becomes missing and blocks acceptance.
  const missing = await store.decideConclusion(id, valid.id, { accept: true })
  assert.notEqual(missing.status, 'accepted')
  assert.equal(store.collaborationView(id).status, 'active')
  assert.ok(missing.evaluation.blockers.some(blocker => blocker.code === 'evidence.missing'))

  await writeFile(join(dir, 'artifacts', fixture.name), fixture.content)
  const accepted = await store.decideConclusion(id, valid.id, { accept: true })
  assert.equal(accepted.status, 'accepted')
  assert.equal(store.collaborationView(id).status, 'closed')

  // Accepted conclusions are re-evaluated against current artifacts/plan/target when read or handed off.
  await writeFile(join(dir, 'artifacts', fixture.name), 'tampered after accept\n')
  const reread = store.collaborationView(id)
  const acceptedView = reread.conclusions.find(item => item.id === valid.id)
  assert.equal(acceptedView.evaluation.ready, false)
  assert.ok(acceptedView.evaluation.blockers.some(blocker => blocker.code === 'evidence.stale'))
  assert.equal(await acceptedConclusionOf(reread, { stateDir: dir, evaluateEvidence: store.evaluateEvidence }), null)
  await writeFile(join(dir, 'artifacts', fixture.name), fixture.content)
  assert.ok(await acceptedConclusionOf(store.collaborationView(id), { stateDir: dir, evaluateEvidence: store.evaluateEvidence }))
})

test('AC-EVIDENCE-CONSENSUS-02 valid experiment and passing ledger permits acceptance and closure', async t => {
  const fixture = await artifactFixture(t)
  const { dir, store } = await storeFixture(t)
  await mkdir(join(dir, 'artifacts'), { recursive: true })
  await writeFile(join(dir, 'artifacts', fixture.name), fixture.content)
  store.evaluateEvidence = input => passedLedger('G-CLAIMS', input)
  const { id } = await readyCollaboration(store)
  const planId = store.collaborationView(id).currentPlanId
  const conclusion = await store.submitConclusion(id, {
    planId, summary: '实验支撑的结论',
    claims: [{ id: 'V1', kind: 'verified', text: '缓存降延迟', target: 'G-CLAIMS', verifierRole: 'verifier-b',
      evidence: [claimEvidence(fixture)] }],
  }, { actor: { kind: 'member', id: 'inst-a' } })
  const accepted = await store.decideConclusion(id, conclusion.id, { accept: true })
  assert.equal(accepted.status, 'accepted')
  assert.equal(store.collaborationView(id).status, 'closed')
})

test('AC-EVIDENCE-CONSENSUS-02 report claims without valid evidence are rejected and handoff stays blocked', async t => {
  const fixture = await artifactFixture(t)
  const report = { scope: 'x', goalId: 'G-CLAIMS', claims: [{ id: 'V1', kind: 'verified', text: '已证实',
    fromInstanceId: 'inst-a', target: 'G-CLAIMS', verifierRole: 'independent',
    sources: [{ kind: 'member', instanceId: 'inst-a' }],
    evidence: [claimEvidence(fixture, { verifierRole: 'independent' })] }] }
  const trust = { stateDir: fixture.dir, actorId: 'inst-a', goalId: 'G-CLAIMS', planId: 'P1', planRevision: 1, target: 'G-CLAIMS' }
  const valid = validateReportClaims(report, trust)
  assert.deepEqual(valid, [])
  const unbound = validateReportClaims({ ...report, claims: [{ ...report.claims[0], evidence: [{ ref: `artifact:${fixture.name}` }] }] }, trust)
  assert.ok(unbound.length > 0)
  const emptyCounter = validateReportClaims({ ...report, claims: [{ ...report.claims[0], kind: 'counter-evidence', evidence: [] }] }, trust)
  assert.ok(emptyCounter.length > 0)
  const missingBinding = validateReportClaims({ ...report, claims: [{ ...report.claims[0], fromInstanceId: '', target: '', sources: [] }] }, trust)
  assert.ok(missingBinding.length > 0)
  const hypothesisNoEvidence = validateReportClaims({ ...report, claims: [{ ...report.claims[0], kind: 'hypothesis', evidence: [] }] }, trust)
  assert.ok(hypothesisNoEvidence.length > 0)
  const missingDigest = validateReportClaims({ ...report, claims: [{ ...report.claims[0], evidence: [{ ref: `artifact:${fixture.name}`, bytes: fixture.bytes }] }] }, trust)
  assert.ok(missingDigest.length > 0)
  const observation = validateReportClaims({ ...report, claims: [{ id: 'OBS-1', kind: 'observation', text: '观察', fromInstanceId: 'inst-a',
    target: 'G-CLAIMS', verifierRole: 'independent', sources: [{ kind: 'member', instanceId: 'inst-a' }] }] }, trust)
  assert.deepEqual(observation, [])
  await writeFile(join(fixture.dir, 'artifacts', fixture.name), 'changed')
  const invalid = validateReportClaims(report, trust)
  assert.ok(invalid.length > 0)
  const badKind = validateReportClaims({ claims: [{ kind: 'fact', text: '不合法分类' }] }, trust)
  assert.ok(badKind.length > 0)
})

test('AC-EVIDENCE-CONSENSUS-01 report claims are bound to authenticated actor, workflow goal and plan revision', async t => {
  const fixture = await artifactFixture(t)
  const report = { scope: 'x', goalId: 'G-CLAIMS', claims: [{ id: 'V1', kind: 'verified', text: '已证实',
    fromInstanceId: 'inst-a', target: 'G-CLAIMS', verifierRole: 'independent',
    sources: [{ kind: 'member', instanceId: 'inst-a' }],
    evidence: [claimEvidence(fixture, { verifierRole: 'independent', planId: 'P1', planRevision: 1, target: 'G-CLAIMS' })] }] }
  const trust = { stateDir: fixture.dir, actorId: 'inst-a', goalId: 'G-CLAIMS', planId: 'P1', planRevision: 1, target: 'G-CLAIMS' }
  assert.deepEqual(validateReportClaims(report, trust), [])
  // No trusted actor/goal supplied: self-declared identity is never accepted.
  assert.ok(validateReportClaims(report, { stateDir: fixture.dir }).some(item => /identity/.test(item)))
  assert.ok(validateReportClaims(report, { stateDir: fixture.dir, actorId: 'inst-a' }).some(item => /target/.test(item)))
  const forgedActor = validateReportClaims({ ...report, claims: [{ ...report.claims[0], fromInstanceId: 'inst-evil' }] }, trust)
  assert.ok(forgedActor.some(item => /identity/.test(item)), JSON.stringify(forgedActor))
  const forgedGoal = validateReportClaims({ ...report, goalId: 'G-FAKE', claims: [{ ...report.claims[0], target: 'G-FAKE',
    evidence: [{ ...report.claims[0].evidence[0], goalId: 'G-FAKE' }] }] }, trust)
  assert.ok(forgedGoal.some(item => /target|binding/.test(item)), JSON.stringify(forgedGoal))
  const forgedPlan = validateReportClaims({ ...report, claims: [{ ...report.claims[0],
    evidence: [{ ...report.claims[0].evidence[0], planId: 'P-OTHER' }] }] }, trust)
  assert.ok(forgedPlan.some(item => /claims/.test(item)))
  const forgedRevision = validateReportClaims({ ...report, claims: [{ ...report.claims[0],
    evidence: [{ ...report.claims[0].evidence[0], planRevision: 9 }] }] }, trust)
  assert.ok(forgedRevision.some(item => /claims/.test(item)))
})

test('AC-EVIDENCE-CONSENSUS-02 listViews requeries independent ledger and invalidates accepted conclusion', async t => {
  const fixture = await artifactFixture(t)
  const { dir, store } = await storeFixture(t)
  await mkdir(join(dir, 'artifacts'), { recursive: true })
  await writeFile(join(dir, 'artifacts', fixture.name), fixture.content)
  store.evaluateEvidence = input => passedLedger('G-CLAIMS', input)
  const { id } = await readyCollaboration(store)
  const planId = store.collaborationView(id).currentPlanId
  const conclusion = await store.submitConclusion(id, {
    planId, summary: '实验支撑的结论',
    claims: [{ id: 'V1', kind: 'verified', text: '缓存降延迟', target: 'G-CLAIMS', verifierRole: 'verifier-b',
      evidence: [claimEvidence(fixture)] }],
  }, { actor: { kind: 'member', id: 'inst-a' } })
  const accepted = await store.decideConclusion(id, conclusion.id, { accept: true })
  assert.equal(accepted.status, 'accepted')
  assert.equal(store.listViews('G-CLAIMS')[0].conclusions.find(item => item.id === conclusion.id).evaluation.ready, true)
  // Ledger invalidated after acceptance: listViews must requery, not serve the stored ready evaluation.
  store.evaluateEvidence = input => ({ outcome: 'conflict', goalId: 'G-CLAIMS',
    planId: String(input?.planId ?? ''), planRevision: Number(input?.planRevision ?? 0), target: String(input?.target ?? ''),
    acs: [{ acId: 'AC-EVIDENCE-CONSENSUS-01', state: 'failed', validity: 'stale', evidenceRefs: [] }] })
  const reread = store.listViews('G-CLAIMS')[0]
  const rereadConclusion = reread.conclusions.find(item => item.id === conclusion.id)
  assert.equal(rereadConclusion.evaluation.ready, false)
  assert.ok(rereadConclusion.evaluation.blockers.some(blocker => /ledger|ac-not-verified/.test(blocker.code)))
  assert.equal(await acceptedConclusionOf(reread, { stateDir: dir, evaluateEvidence: store.evaluateEvidence }), null)
  store.evaluateEvidence = input => passedLedger('G-CLAIMS', input)
  assert.ok(await acceptedConclusionOf(store.listViews('G-CLAIMS')[0], { stateDir: dir, evaluateEvidence: store.evaluateEvidence }))
})
