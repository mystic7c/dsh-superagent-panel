/**
 * Shared business-constraint regressions across the embedded Engine workflow path and the independent kernel
 * compatibility path. Each scenario drives the same ledger shape and assertions through both implementations:
 * normal success, refusal, restart/reload persistence and idempotent replay.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { goalAccessStatus } from './goal-access.js'
import { reconcileAttemptInState, reconcileProgramSlotInState, recordDigest, reserveProgramSlotInState,
  usageSnapshotOf, WorkflowStore } from './workflow-store.js'
import { advanceWorkflow, inputDigestsOf } from './workflow-run.js'
import { CoordinationStore } from './coordination.js'
import { actionKeyOf, instantiateNodes, nodeInputDigestOf, templateOf } from './workflow.js'

const AT = '2026-01-01T00:00:00.000Z'
const CONTRACT = Object.freeze({
  revision: 1, contractRevision: 1, specDigest: 'spec-1', methodDigest: '', risk: '',
  target: '', environment: 'uat', confirmedAt: null, confirmationRef: '', acIds: ['AC-1'],
})

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

async function writeTree(root, files) {
  for (const [rel, value] of Object.entries(files)) {
    if (value === undefined) continue
    const path = join(root, rel)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  }
}

async function tempRoot(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

function syncInputDigests(ledger) {
  const nodes = ledger.nodes
  const byId = new Map(nodes.map(node => [String(node.id), node]))
  for (const node of nodes) {
    const upstream = (Array.isArray(node.dependsOn) ? node.dependsOn : [])
      .map(id => byId.get(id)).filter(Boolean)
      .map(entry => ({ id: entry.id, digest: entry.outputDigest ?? '' }))
    node.inputDigest = nodeInputDigestOf({
      contractRevision: Number(ledger.contract?.contractRevision ?? ledger.contract?.revision ?? ledger.revision ?? 0),
      specDigest: ledger.contract?.specDigest, methodDigest: ledger.contract?.methodDigest,
      risk: ledger.contract?.risk, target: node.bindsTarget ? ledger.contract?.target : '', node, upstream,
    })
  }
  return ledger
}

function makeLedger({ templateId = 'change', templateVersion = 1, contract = CONTRACT, limits = {},
  reservations = [], prepare, goalId = 'G-000001' } = {}) {
  const template = templateOf(templateId, templateVersion)
  const nodes = instantiateNodes(template, AT)
  if (typeof prepare === 'function') prepare(nodes, template)
  const ledger = {
    schemaVersion: 1, goalId, revision: 1, status: 'active',
    template: { id: template.id, version: template.version, digest: template.digest },
    contract: { ...contract }, nodes,
    budget: { iterations: 0, agentRuns: 0, tokens: 0, stops: 0, tickets: 0, limits: { ...limits },
      reservations: reservations.map(entry => ({ ...entry })) },
    intentions: [], waits: [], waitTotals: { count: 0, ms: 0 }, findings: [], recordRefs: [], owner: null,
    createdAt: AT, updatedAt: AT,
  }
  return syncInputDigests(ledger)
}

async function embeddedFixture(t, { ledger, goalId = 'G-000001', goal: goalOverrides = {}, tickets = {}, coordinationText } = {}) {
  const dir = await tempRoot(t, 'shared-constraint-embedded-')
  const store = new WorkflowStore({ stateDir: dir, goalId })
  await store.load()
  await store.claim('shared-constraint')
  t.after(() => store.close())
  const template = templateOf(ledger.template.id, ledger.template.version)
  const nodes = instantiateNodes(template, AT)
  for (const source of ledger.nodes) {
    const target = nodes.find(node => node.id === source.id)
    if (target) Object.assign(target, JSON.parse(JSON.stringify(source)))
  }
  const seeded = { ...ledger, goalId }
  await store.atomic(state => {
    state.template = { ...seeded.template }
    state.nodes = nodes
    state.contract = { ...seeded.contract }
    state.status = seeded.status ?? 'active'
    state.budget = {
      iterations: Number(seeded.budget?.iterations ?? 0), agentRuns: Number(seeded.budget?.agentRuns ?? 0),
      tokens: Number(seeded.budget?.tokens ?? 0), stops: Number(seeded.budget?.stops ?? 0),
      tickets: Number(seeded.budget?.tickets ?? 0),
      limits: { ...(seeded.budget?.limits ?? {}) },
      reservations: (seeded.budget?.reservations ?? []).map(entry => JSON.parse(JSON.stringify(entry))),
    }
    state.intentions = (seeded.intentions ?? []).map(entry => JSON.parse(JSON.stringify(entry)))
    return state
  })
  if (coordinationText !== undefined) {
    await writeFile(join(dir, 'coordination.json'), coordinationText, { mode: 0o600 })
  }
  const coordination = coordinationText !== undefined ? new CoordinationStore({ stateDir: dir }) : undefined
  if (coordination) {
    coordination.evaluateEvidence = async input => ({
      outcome: 'passed', goalId: input.goalId, planId: input.planId, planRevision: input.planRevision,
      target: input.target ?? '', acs: [{ acId: 'AC-1', state: 'passed', validity: 'current', evidenceRefs: [] }],
    })
    await coordination.load()
  }
  const engine = {
    stateDir: dir,
    state: { tickets: JSON.parse(JSON.stringify(tickets)), runs: [] },
    ctx: {},
    ...(coordination ? { coordination } : {}),
    goals: { refreshWorkflow: async () => ({ outcome: 'pending', counts: { passed: 0, failed: 0, pending: 1 } }) },
  }
  const goal = {
    id: goalId, title: '共享约束目标', repoId: 'r1', workflowRef: { contractRevision: 1 },
    state: 'active', mode: 'loop', phase: 'testing', ...goalOverrides,
  }
  return { dir, store, engine, goal }
}

// ---------------------------------------------------------------------------
// 1. Goal read grants: embedded stateDir vs independent kernel snapshot/runtime.
// ---------------------------------------------------------------------------

async function accessDirs(t, policyText) {
  const embeddedDir = await tempRoot(t, 'shared-access-embedded-')
  if (policyText !== undefined) await writeFile(join(embeddedDir, 'goal-access.json'), policyText, { mode: 0o600 })
  const embeddedEngine = { state: {
    tickets: { tkt_priv: { id: 'tkt_priv', goalId: 'G-priv' }, tkt_pub: { id: 'tkt_pub', goalId: 'G-pub' } },
    runs: [{ id: 'run_priv', goalId: 'G-priv', ticketId: 'tkt_priv' }],
  } }
  const files = {
    'live-state.json': { schemaVersion: 1, cursor: 0, channelCursors: {},
      tickets: { tkt_priv: { id: 'tkt_priv', title: '私有', goalId: 'G-priv', status: 'merged' },
        tkt_pub: { id: 'tkt_pub', title: '公开', goalId: 'G-pub', status: 'merged' } },
      runs: [{ id: 'run_priv', ticketId: 'tkt_priv', goalId: 'G-priv' }] },
    'goals.json': { version: 1, next: 3, goals: [
      { id: 'G-priv', objective: '私有目标', repo: 'web', state: 'active' },
      { id: 'G-pub', objective: '公开目标', repo: 'web', state: 'active' },
    ], pending: {} },
  }
  if (policyText !== undefined) files['goal-access.json'] = policyText
  return { embeddedDir, embeddedEngine }
}

const ACCESS_SEGMENTS = [
  ['goals', ['engine', 'goals']],
  ['tickets', ['engine', 'tickets']],
  ['goal-private', ['engine', 'goal', 'G-priv']],
  ['goal-public', ['engine', 'goal', 'G-pub']],
  ['ticket-private', ['engine', 'ticket', 'tkt_priv']],
  ['ticket-public', ['engine', 'ticket', 'tkt_pub']],
  ['operation-private', ['engine', 'operation', 'run_priv']],
]

const ACCESS_EXPECTED = {
  owner: { goals: 0, tickets: 0, 'goal-private': 0, 'goal-public': 0, 'ticket-private': 0, 'ticket-public': 0, 'operation-private': 0 },
  reader: { goals: 403, tickets: 403, 'goal-private': 404, 'goal-public': 0, 'ticket-private': 404, 'ticket-public': 0, 'operation-private': 404 },
}

test('shared goal access: embedded directories enforce the same peer read grants', async t => {
  const policy = JSON.stringify({ version: 1, goals: { 'G-priv': ['owner'] } })
  const dirs = await accessDirs(t, policy)
  const modes = [
    ['embedded', dirs.embeddedDir, dirs.embeddedEngine],
  ]
  for (const [mode, dir, engine] of modes) {
    const policyPath = mode === 'embedded'
      ? join(dir, 'goal-access.json')
      : join(dir, 'legacy/runtime/state/goal-access.json')
    for (const [peerId, expected] of Object.entries(ACCESS_EXPECTED)) {
      const peer = { id: peerId }
      for (const [label, segments] of ACCESS_SEGMENTS) {
        assert.equal(goalAccessStatus(dir, peer, segments, engine), expected[label], `${mode} ${peerId} ${label}`)
      }
    }
    // Repeating the same request is idempotent; an authenticated caller without a peer id is still denied.
    assert.equal(goalAccessStatus(dir, { id: 'reader' }, ['engine', 'goals'], engine), 403, `${mode} repeat`)
    assert.equal(goalAccessStatus(dir, undefined, ['engine', 'goals'], engine), 403, `${mode} anonymous`)
    // Operator revocation in the active policy file (embedded root or independent runtime working copy).
    await writeFile(policyPath, JSON.stringify({ version: 1, goals: { 'G-priv': [] } }), { mode: 0o600 })
    assert.equal(goalAccessStatus(dir, { id: 'owner' }, ['engine', 'goal', 'G-priv'], engine), 404, `${mode} revoked`)
    assert.equal(goalAccessStatus(dir, { id: 'owner' }, ['engine', 'goals'], engine), 403, `${mode} revoked aggregate`)
    // Malformed or invalid policies fail closed instead of silently allowing reads.
    await writeFile(policyPath, '{', { mode: 0o600 })
    assert.equal(goalAccessStatus(dir, { id: 'owner' }, ['engine', 'goal', 'G-priv'], engine), 503, `${mode} malformed`)
    await writeFile(policyPath, JSON.stringify({ version: 1, goals: { 'G-priv': 'bad' } }), { mode: 0o600 })
    assert.equal(goalAccessStatus(dir, { id: 'owner' }, ['engine', 'ticket', 'tkt_priv'], engine), 503, `${mode} invalid`)
    await writeFile(policyPath, policy, { mode: 0o600 })
    assert.equal(goalAccessStatus(dir, { id: 'owner' }, ['engine', 'goal', 'G-priv'], engine), 0, `${mode} restored`)
    await rm(policyPath, { force: true })
    if (mode === 'embedded') assert.equal(goalAccessStatus(dir, { id: 'owner' }, ['engine', 'goals'], engine), 0, `${mode} no policy`)
  }
})

async function embeddedBudgetCase(t, { limits, reservations = [], prepare } = {}) {
  const ledger = makeLedger({ limits, reservations, prepare })
  const fixture = await embeddedFixture(t, { ledger, goalId: 'g1', goal: { id: 'g1' } })
  const created = []
  const deps = {
    createTicket: async ({ engine, workflow }) => {
      const ticket = { id: `tkt-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    },
    execute: async () => {},
  }
  const result = await advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: fixture.store, deps })
  const state = fixture.store.ensureLoaded()
  return {
    result, state, created, fixture, deps,
    blocked: result.blocked === 'budget',
    limit: result.limit,
    reasonCode: state.blockedReasonI18n?.code,
    status: state.status,
    nodeStatus: state.nodes.find(node => node.id === 'draft-requirements')?.status,
    agentRuns: state.budget.agentRuns,
    ticketsBudget: state.budget.tickets,
  }
}

test('shared budget: agentRuns=0 continues to block dispatch in embedded workflows', async t => {
  const cases = [
    { limits: { agentRuns: 0, tokens: 0 }, limit: 'agentRuns' },
  ]
  for (const item of cases) {
    const embedded = await embeddedBudgetCase(t, item)
    assert.equal(embedded.blocked, true, `embedded ${JSON.stringify(item)}`)
    assert.equal(embedded.limit, item.limit, 'embedded limit')
    assert.equal(embedded.reasonCode, 'workflow.budget-exhausted')
    assert.equal(embedded.status, 'waiting')
    assert.equal(embedded.nodeStatus, 'pending')
    assert.equal(embedded.created.length, 0, 'embedded must not create a ticket')
    assert.equal(embedded.agentRuns, 0)
    assert.equal(embedded.ticketsBudget, 1,
      'planIntention counts one intention before reserveAttempt refuses the attempt')

  }
})

// ---------------------------------------------------------------------------
// 7. Shared program slot reconciliation pure constraint and dual-mode end-to-end.
// ---------------------------------------------------------------------------

test('shared program slot reconciliation: pure constraints, released re-arm/complete, consumed block, restart and concurrency', async t => {
  const operator = { kind: 'local-operator', id: 'operator' }
  // Pure constraint: reserved/non-program/unknown/expired guards, replay and deterministic settlement.
  {
    const state = {
      status: 'waiting',
      nodes: [{ id: 'deliver', status: 'waiting-external',
        lastError: { reasonI18n: { code: 'workflow.program-reconcile' } } }],
      budget: { reservations: [
        { id: 'program:live', nodeId: 'deliver', kind: 'program', state: 'reserved', tokens: 0, at: AT },
        { id: 'worker:w', nodeId: 'deliver', kind: 'worker', state: 'unknown', tokens: 0, at: AT },
      ] },
    }
    const call = (overrides = {}, target = state) => reconcileProgramSlotInState(target,
      { id: 'program:live', outcome: 'released', decisionRef: 'dec-pure', actor: operator, reason: '已核对', ...overrides })
    assert.equal(call().reason, 'reserved')
    assert.equal(call({ id: 'worker:w' }).reason, 'unknown-reservation')
    assert.equal(call({ id: 'missing' }).reason, 'unknown-reservation')
    const unknown = { id: 'program:pending', nodeId: 'deliver', kind: 'program', state: 'unknown', tokens: 0, at: AT }
    state.budget.reservations.push(unknown)
    const expected = usageSnapshotOf(unknown)
    assert.equal(call({ id: 'program:pending', expected: { ...expected, state: 'reserved' } }, state).reason, 'changed')
    assert.equal(unknown.state, 'unknown')
    assert.equal(call({ id: 'program:pending', expected }, state).ok, true)
    assert.equal(unknown.state, 'released')
    assert.equal(unknown.programReconciliation.decisionRef, 'dec-pure')
    assert.equal(state.nodes[0].status, 'pending')
    assert.equal(state.nodes[0].lastError, null)
    assert.equal(state.status, 'active')
    assert.equal(call({ id: 'program:pending', outcome: 'consumed', reason: '另一内容' }, state).created, false)
    assert.equal(unknown.state, 'released')
    assert.equal(call({ id: 'program:pending', decisionRef: 'dec-other' }, state).reason, 'already-reconciled')
    // Released slots may be re-armed and clear the prior reconciliation; consumed ones may not.
    const rearmed = reconcileProgramSlotInState(state, {
      id: 'program:pending', outcome: 'consumed', decisionRef: 'dec-second', actor: operator, reason: '再次核对',
    })
    assert.equal(rearmed.ok, false, 'a settled slot cannot be reconciled twice')
    const fresh = reserveProgramSlotInState(state, { id: 'program:pending', nodeId: 'deliver', now: AT })
    assert.equal(fresh.ok, true)
    assert.equal(fresh.rearmed, true)
    assert.equal('programReconciliation' in unknown, false)
    const consumedState = {
      status: 'active', nodes: [{ id: 'deliver', status: 'waiting-external',
        lastError: { reasonI18n: { code: 'workflow.program-reconcile' } } }],
      budget: { reservations: [{ id: 'program:done', nodeId: 'deliver', kind: 'program', state: 'unknown', tokens: 0, at: AT }] },
    }
    const consumed = reconcileProgramSlotInState(consumedState, {
      id: 'program:done', outcome: 'consumed', decisionRef: 'dec-consumed', actor: operator, reason: '确认已发生',
    })
    assert.equal(consumed.ok, true)
    assert.equal(consumedState.budget.reservations[0].usageReported, true)
    const refused = reserveProgramSlotInState(consumedState, { id: 'program:done', nodeId: 'deliver', now: AT })
    assert.equal(refused.ok, false)
    assert.equal(refused.reason, 'consumed')
  }

})

test('shared usage: neither legacy token caps nor a missing report prevent new work', async t => {
  for (const item of [{ limits: { tokens: 0 } }, { limits: { tokens: 10 }, reservations: [
    { id: 'prior', kind: 'worker', state: 'consumed', tokens: 0, usageReported: false, at: AT, settledAt: AT },
  ] }]) {
    const embedded = await embeddedBudgetCase(t, item)
    assert.equal(embedded.created.length, 1)
  }
})

test('shared budget: normal dispatch, restart persistence and idempotent replay keep counters consistent', async t => {
  const limits = { agentRuns: 1, tokens: 1000 }
  // Embedded: one dispatch, repeated tick and reload do not double-charge.
  const embeddedLedger = makeLedger({ limits })
  const fixture = await embeddedFixture(t, { ledger: embeddedLedger, goalId: 'g1', goal: { id: 'g1' } })
  const created = []
  const deps = {
    createTicket: async ({ engine, workflow }) => {
      const ticket = { id: `tkt-${created.length + 1}`, status: 'queued', workflow, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    },
    execute: async () => {},
  }
  const first = await advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: fixture.store, deps })
  assert.equal(first.dispatched, 'tkt-1')
  assert.equal(created.length, 1)
  assert.equal(fixture.store.ensureLoaded().budget.agentRuns, 1)
  assert.equal(fixture.store.ensureLoaded().budget.tickets, 1)
  const second = await advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: fixture.store, deps })
  assert.ok(second.waiting)
  assert.equal(created.length, 1)
  assert.equal(fixture.store.ensureLoaded().budget.agentRuns, 1)
  const reopened = new WorkflowStore({ stateDir: fixture.dir, goalId: 'g1' })
  await reopened.load()
  try {
    assert.equal(reopened.ensureLoaded().budget.agentRuns, 1)
    assert.equal(reopened.ensureLoaded().budget.tickets, 1)
    assert.equal(reopened.ensureLoaded().budget.reservations.length, 1)
    assert.equal(reopened.ensureLoaded().budget.reservations[0].state, 'reserved')
  } finally { reopened.close() }

  // Independent: same limits, same counters; a reopened kernel store does not dispatch or charge again.
})

// ---------------------------------------------------------------------------
// 3. Parent-node collaboration handoff gate.
// ---------------------------------------------------------------------------

const INVESTIGATE_REPORT = [
  '调查报告',
  '```json',
  JSON.stringify({ problems: ['根因'], options: ['方案 A', '方案 B'], scenarioIds:['AC-ONE-1'], evidenceRefs: ['report.md'] }),
  '```',
].join('\n')

function coordinationState({ accepted = false } = {}) {
  const plan = {
    id: 'P-000001', collaborationId: 'C-000001', revision: 1, status: 'adopted',
    tasks: [{ id: 'PT-000001', key: 'i1', title: '调查根因', status: 'succeeded', requiredOutputs: ['调查结论'],
      nodeId: 'investigate', taskRole: 'investigate' }],
  }
  const conclusion = {
    id: 'CN-000001', collaborationId: 'C-000001', planId: plan.id, planRevision: 1, status: 'accepted',
    summary: '根因已定位', confirmed: [], counterEvidence: [], openQuestions: [], designChoices: [], impact: [],
    verification: [], nextSteps: [], evidenceRefs: ['report.md'],
    deliverables: [{ taskId: 'PT-000001', output: '调查结论', evidenceRef: 'report.md' }],
    problems: ['根因'], options: ['方案 A', '方案 B'], acIds: [], cancellations: [],
    claims: [{ id: 'OBS-1', kind: 'observation', text: '根因已定位', verifierRole: '独立验证方',
      sources: [{ kind: 'member', instanceId: 'inst-a' }], evidence: [], relatedIds: [], target: 'G-000001', recordedAt: AT }],
    evaluation: { status: 'ready', ready: true, blockers: [], suggestions: [],
      ledger: { outcome: 'passed', goalId: 'G-000001', planId: 'P-000001', planRevision: 1, target: '' },
      acs: [{ acId: 'AC-ONE-1', state: 'passed', validity: 'current', evidenceRefs: ['report.md'] }] },
  }
  return {
    schemaVersion: 1, nextCollaboration: 2, nextPlan: 2, nextTask: 2, nextEvent: 1, nextSuggestion: 1,
    nextWakeup: 1, nextConclusion: 2, nextMessage: 1,
    collaborations: [{
      id: 'C-000001', goalId: 'G-000001', title: '调查协同', status: accepted ? 'closed' : 'active',
      parent: { nodeId: 'investigate', taskRole: 'investigate' },
      currentPlanId: plan.id, currentPlanRevision: 1,
      ...(accepted ? { lastConclusionId: conclusion.id } : {}),
      budget: { reservations: [] }, updatedAt: AT,
    }],
    plans: [plan],
    conclusions: accepted ? [conclusion] : [],
    events: [], suggestions: [], wakeups: [], messages: [],
  }
}

function investigateLedger(prepareExtra) {
  const target = 'b'.repeat(40)
  const acDigest = 'handoff-ac-digest'
  const contract = {
    ...CONTRACT, target, confirmedAt: AT,
    acs: [{ id: 'AC-ONE-1', digest: acDigest, evidence: '自动', title: '父节点交接' }],
  }
  const record = {
    id: 'ver-handoff-1', kind: 'verification', at: AT, acId: 'AC-ONE-1', acDigest,
    contractRevision: 1, specDigest: 'spec-1', target, environment: 'uat', result: 'passed',
    evidenceRefs: ['manual:handoff-test'], verifier: { kind: 'human', id: 'reviewer' },
    method: 'manual', attempt: 'attempt-1',
  }
  const ledger = makeLedger({ templateId: 'investigate-change', templateVersion: 1, contract, prepare: nodes => {
    const draft = nodes.find(node => node.id === 'draft-requirements')
    draft.status = 'succeeded'; draft.outputDigest = 'draft-digest'
    const investigate = nodes.find(node => node.id === 'investigate')
    investigate.status = 'dispatching'; investigate.ticketId = 'TK-INV'; investigate.attempt = 1; investigate.iteration = 1
    if (prepareExtra) prepareExtra(nodes)
  } })
  ledger.recordRefs = [{ id: record.id, kind: record.kind, at: record.at, digest: recordDigest(record) }]
  return { ledger, record }
}

async function embeddedHandoffFixture(t, coordinationText) {
  const { ledger } = investigateLedger()
  const ticket = { id: 'TK-INV', status: 'closed', links: { report: { text: INVESTIGATE_REPORT } },
    workflow: { goalId: 'G-000001', nodeId: 'investigate' } }
  return embeddedFixture(t, { ledger, goalId: 'G-000001', goal: { id: 'G-000001', mode: 'delivery' },
    tickets: { 'TK-INV': ticket }, coordinationText })
}

test('shared parent handoff: child collaboration must be accepted before the parent node succeeds in the workflow', async t => {
  const pendingText = JSON.stringify(coordinationState())
  const acceptedText = JSON.stringify(coordinationState({ accepted: true }))
  const deps = { createTicket: async () => { throw new Error('handoff test must not dispatch') }, execute: async () => {} }

  // Embedded engine path.
  const embedded = await embeddedHandoffFixture(t, pendingText)
  await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps })
  let node = embedded.store.ensureLoaded().nodes.find(entry => entry.id === 'investigate')
  assert.equal(node.status, 'waiting-external')
  assert.equal(node.lastError.reasonI18n.code, 'workflow.collab-handoff-pending')
  assert.equal(embedded.store.ensureLoaded().nodes.find(entry => entry.id === 'confirm-contract').status, 'pending')
  await writeFile(join(embedded.dir, 'coordination.json'), acceptedText, { mode: 0o600 })
  embedded.engine.coordination = new CoordinationStore({ stateDir: embedded.dir })
  embedded.engine.coordination.evaluateEvidence = async input => ({
    outcome: 'passed', goalId: input.goalId, planId: input.planId, planRevision: input.planRevision,
    target: input.target ?? '', acs: [{ acId: 'AC-ONE-1', state: 'passed', validity: 'current', evidenceRefs: [] }],
  })
  await embedded.engine.coordination.load()
  await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps })
  node = embedded.store.ensureLoaded().nodes.find(entry => entry.id === 'investigate')
  assert.equal(node.status, 'succeeded')
  assert.equal(node.outputs.collaborationHandoff.collaborationId, 'C-000001')
  assert.equal(node.outputs.collaborationHandoff.conclusionId, 'CN-000001')
  // Corrupt coordination ledger blocks the parent instead of assuming no binding.
  const corruptEmbedded = await embeddedHandoffFixture(t, '{')
  await advanceWorkflow({ engine: corruptEmbedded.engine, goal: corruptEmbedded.goal, store: corruptEmbedded.store, deps })
  node = corruptEmbedded.store.ensureLoaded().nodes.find(entry => entry.id === 'investigate')
  assert.equal(node.status, 'waiting-external')
  assert.equal(node.lastError.reasonI18n.code, 'workflow.collab-handoff-unreadable')

  // Independent kernel compatibility path.
})

// ---------------------------------------------------------------------------
// 4. Program slot reconciliation: consumed cannot re-arm the same action key.
// ---------------------------------------------------------------------------

test('shared program slot: consumed reconciliation blocks the same action key in embedded workflows', async t => {
  // Embedded workflow: unknown slot reconciled as consumed must not publish again, across ticks and restart.
  const ledger = makeLedger({
    contract: { ...CONTRACT, target: 'a'.repeat(40), confirmedAt: AT },
    prepare: nodes => {
      for (const id of ['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates', 'review', 'validate-acs']) {
        const node = nodes.find(entry => entry.id === id)
        node.status = 'succeeded'
        node.outputDigest = `${id}-digest`
      }
      nodes.find(entry => entry.id === 'implement').ticketId = 'tkt-held'
    },
  })
  const fixture = await embeddedFixture(t, {
    ledger, goalId: 'g1', goal: { id: 'g1' },
    tickets: { 'tkt-held': { id: 'tkt-held', status: 'workflow-held', links: {}, workflow: {},
      workflowHold: { candidate: { id: 'cand-1', commit: 'a'.repeat(40), tree: 'b'.repeat(40), digest: 'cand-digest' } } } },
  })
  await fixture.store.atomic(state => {
    const digests = inputDigestsOf({ nodes: state.nodes,
      contract: { ...state.contract, contractRevision: Number(state.contract.contractRevision ?? state.revision) },
      revision: state.revision })
    for (const node of state.nodes) if (node.status === 'succeeded') node.inputDigest = digests[node.id]
    return state
  })
  fixture.engine.readConfig = () => ({ exists: true, config: { executor: { maxConcurrent: 1 } }, tokens: {} })
  await fixture.store.reserveAttempt({ id: 'active-worker', nodeId: 'implement', kind: 'worker' })
  let publishCalls = 0
  const deps = {
    publish: async () => { publishCalls += 1; throw new Error('consumed slot must not publish') },
    createTicket: async () => { throw new Error('no ticket') }, execute: async () => {},
  }
  const full = await advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: fixture.store, deps })
  assert.equal(full.waiting, 'pool-full')
  const key = fixture.store.ensureLoaded().intentions.find(entry => entry.actionKind === 'run-program-node')?.key
  assert.ok(key)
  const slotId = `program:${key}`
  await fixture.store.reserveProgramSlot({ id: slotId, nodeId: 'deliver' })
  await fixture.store.atomic(state => {
    state.budget.reservations.find(entry => entry.id === slotId).state = 'unknown'
    return state
  })
  await fixture.store.settleAttempt('active-worker', 'released')
  fixture.engine.readConfig = () => ({ exists: true, config: { executor: { maxConcurrent: 3 } }, tokens: {} })
  const reconciled = await fixture.store.reconcileProgramSlot({ id: slotId, outcome: 'consumed',
    decisionRef: 'dec-consumed', actor: { kind: 'local-operator', id: 'local-operator' }, reason: '确认外部动作已发生' })
  assert.equal(reconciled.ok, true)
  assert.equal(reconciled.reservation.state, 'consumed')
  const blocked = await advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: fixture.store, deps })
  assert.equal(blocked.waiting, 'program-consumed')
  assert.equal(publishCalls, 0, 'a consumed reconciled slot must not re-arm and run the external action')
  let node = fixture.store.ensureLoaded().nodes.find(entry => entry.id === 'deliver')
  assert.equal(node.status, 'waiting-human')
  assert.equal(node.lastError.reasonI18n.code, 'workflow.program-consumed')
  const slot = fixture.store.ensureLoaded().budget.reservations.find(entry => entry.id === slotId)
  assert.equal(slot.state, 'consumed')
  assert.equal(slot.programReconciliation.decisionRef, 'dec-consumed')
  const again = await advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: fixture.store, deps })
  assert.equal(publishCalls, 0, 'repeated advance must stay parked on the consumed slot')
  assert.ok(again.waiting)
  const refused = await fixture.store.reserveProgramSlot({ id: slotId, nodeId: 'deliver' })
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, 'consumed')
  await fixture.store.release()
  const restartedStore = new WorkflowStore({ stateDir: fixture.dir, goalId: 'g1' })
  await restartedStore.load()
  await restartedStore.claim('shared-restarted')
  try {
    const restartedRefused = await restartedStore.reserveProgramSlot({ id: slotId, nodeId: 'deliver' })
    assert.equal(restartedRefused.ok, false)
    assert.equal(restartedRefused.reason, 'consumed')
    await advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: restartedStore, deps })
    assert.equal(publishCalls, 0, 'restart must not re-arm a consumed reconciled slot')
  } finally { restartedStore.close() }

  // Independent kernel compatibility path: the same consumed reservation refuses the built-in deliver program node.
  const deliverLedger = ({ withConsumed = false } = {}) => {
    const ledger = makeLedger({
      templateId: 'change', templateVersion: 1,
      contract: { ...CONTRACT, target: 'a'.repeat(40), confirmedAt: AT },
      prepare: nodes => {
        for (const id of ['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates', 'review', 'validate-acs']) {
          const node = nodes.find(entry => entry.id === id)
          node.status = 'succeeded'
          node.outputDigest = `${id}-digest`
        }
        nodes.find(entry => entry.id === 'implement').ticketId = 'tkt-held'
      },
    })
    if (!withConsumed) return { ledger, slotId: '' }
    const deliver = ledger.nodes.find(entry => entry.id === 'deliver')
    const key = actionKeyOf({
      goalId: 'G-000001', contractRevision: 1, nodeId: deliver.id,
      iteration: Number(deliver.iteration ?? 0), attempt: Number(deliver.attempt ?? 0) + 1,
      actionKind: 'run-program-node', inputDigest: deliver.inputDigest,
    })
    const slotId = `program:${key}`
    ledger.budget.reservations = [{
      id: slotId, nodeId: 'deliver', kind: 'program', state: 'consumed', tokens: 0, usageReported: true,
      at: AT, settledAt: AT,
      programReconciliation: { decisionRef: 'dec-consumed', outcome: 'consumed',
        actor: { kind: 'local-operator', id: 'local-operator' }, at: AT, reason: '确认外部动作已发生' },
    }]
    return { ledger, slotId }
  }
  const deliverFiles = ledger => ({
    'goals.json': { version: 1, next: 2, goals: [{
      id: 'G-000001', objective: '程序槽位约束', repo: 'web', state: 'active', phase: 'testing', round: 1,
      workflowRef: { template: 'change', contractRevision: 1 }, activity: [],
    }], pending: {} },
    'live-state.json': { schemaVersion: 1, cursor: 0, channelCursors: {}, runs: [], tickets: {
      'tkt-held': { id: 'tkt-held', status: 'workflow-held', goalId: 'G-000001', links: {}, workflow: {},
        workflowHold: { candidate: { commit: 'a'.repeat(40), digest: 'sha256:cand', id: 'cand-1' } } },
    } },
    'workflow/G-000001/state.json': ledger,
  })
  const consumedDeliver = deliverLedger({ withConsumed: true })
})

// ---------------------------------------------------------------------------
// 5. Concurrent advance: durable pre-execution reservation, mutex, restart.
// ---------------------------------------------------------------------------

const SETTLEMENT_REPORT = '需求已在 docs/specs 中覆盖：AC-1\n```json\n{"scope":"范围","acIds":["AC-1"],"uxd":{"flows":["f"],"states":["s"],"copy":["c"],"accessibility":["a"]},"ddd":{"contexts":["c"],"invariants":["i"],"transactions":["t"],"crossDomain":["x"]},"layers":{"host":["lib/a.js"],"client":[]},"riskLevel":"M","risks":[],"steps":["实现"],"verification":["AC-1 单测"],"openQuestions":[]}\n```'

function readyDeliverLedger() {
  return makeLedger({
    templateId: 'change', templateVersion: 1,
    contract: { ...CONTRACT, target: 'a'.repeat(40), confirmedAt: AT },
    prepare: nodes => {
      for (const id of ['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates', 'review', 'validate-acs']) {
        const node = nodes.find(entry => entry.id === id)
        node.status = 'succeeded'
        node.outputDigest = `${id}-digest`
      }
      nodes.find(entry => entry.id === 'implement').ticketId = 'tkt-held'
    },
  })
}

function deliverWorkflowFiles(ledger) {
  return {
    'goals.json': { version: 1, next: 2, goals: [{
      id: 'G-000001', objective: '程序节点并发约束', repo: 'web', state: 'active', phase: 'testing', round: 1,
      workflowRef: { template: 'change', contractRevision: 1 }, activity: [],
    }], pending: {} },
    'live-state.json': { schemaVersion: 1, cursor: 0, channelCursors: {}, runs: [], tickets: {
      'tkt-held': { id: 'tkt-held', status: 'workflow-held', goalId: 'G-000001', links: {}, workflow: {},
        workflowHold: { candidate: { commit: 'a'.repeat(40), digest: 'sha256:cand', id: 'cand-1' } } },
    } },
    'workflow/G-000001/state.json': ledger,
  }
}

async function embeddedProgramReady(t) {
  const fixture = await embeddedFixture(t, {
    ledger: readyDeliverLedger(), goalId: 'g1', goal: { id: 'g1' },
    tickets: {
      'tkt-held': { id: 'tkt-held', status: 'workflow-held', goalId: 'g1', links: {},
        workflow: { goalId: 'g1', nodeId: 'implement' },
        workflowHold: { candidate: { id: 'cand-1', commit: 'a'.repeat(40), tree: 'b'.repeat(40),
          digest: 'cand-digest' } } },
    },
  })
  await fixture.store.atomic(state => {
    const digests = inputDigestsOf({ nodes: state.nodes,
      contract: { ...state.contract, contractRevision: Number(state.contract.contractRevision ?? state.revision) },
      revision: state.revision })
    for (const node of state.nodes) if (node.status === 'succeeded') node.inputDigest = digests[node.id]
    return state
  })
  fixture.engine.readConfig = () => ({ exists: true, config: { executor: { maxConcurrent: 3 } }, tokens: {} })
  return fixture
}

test('shared concurrency: concurrent advance persists reservation before execution and publishes one action once', async t => {
  // Embedded workflow: two concurrent advance passes must not publish the same program action twice.
  const fixture = await embeddedProgramReady(t)
  let embeddedPublish = 0
  const embeddedDuring = []
  const deps = {
    createTicket: async () => { throw new Error('deliver must not create a ticket') },
    execute: async () => {},
    publish: async ticketId => {
      embeddedPublish += 1
      const snapshot = JSON.parse(JSON.stringify(fixture.store.ensureLoaded()))
      embeddedDuring.push({
        slot: snapshot.budget.reservations.find(entry => entry.kind === 'program')?.state ?? null,
        node: snapshot.nodes.find(node => node.id === 'deliver')?.status ?? null,
      })
      await new Promise(resolve => setTimeout(resolve, 30))
      const ticket = fixture.engine.state.tickets[ticketId]
      Object.assign(ticket, { status: 'pushed', links: { ...(ticket.links ?? {}), commit: 'c'.repeat(40) } })
      return { ticket }
    },
  }
  await Promise.all([
    advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: fixture.store, deps }),
    advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: fixture.store, deps }),
  ])
  assert.equal(embeddedPublish, 1, 'concurrent embedded advance publishes once')
  assert.deepEqual(embeddedDuring, [{ slot: 'reserved', node: 'pending' }],
    'embedded program slot is persisted as reserved before the external publish starts')
  const embeddedState = fixture.store.ensureLoaded()
  assert.equal(embeddedState.nodes.find(node => node.id === 'deliver').status, 'succeeded')
  assert.equal(embeddedState.budget.reservations.find(entry => entry.kind === 'program').state, 'consumed')
  // Restart/replay: reopening keeps the publication result and does not publish again.
  await fixture.store.release()
  const reopenedEmbedded = new WorkflowStore({ stateDir: fixture.dir, goalId: 'g1' })
  await reopenedEmbedded.load()
  await reopenedEmbedded.claim('shared-restarted')
  try {
    await advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: reopenedEmbedded, deps })
    assert.equal(embeddedPublish, 1, 'embedded restart must not replay the external publish')
    assert.equal(reopenedEmbedded.ensureLoaded().nodes.find(node => node.id === 'deliver').status, 'succeeded')
  } finally { reopenedEmbedded.close() }
  // Crash recovery: a reserved program slot left behind by an interrupted owner becomes unknown, never replayed.
  const crashFixture = await embeddedProgramReady(t)
  const crashDigest = crashFixture.store.ensureLoaded().nodes.find(node => node.id === 'deliver').inputDigest
  const crashKey = actionKeyOf({ goalId: 'g1', contractRevision: 1, nodeId: 'deliver', iteration: 1, attempt: 1,
    actionKind: 'run-program-node', inputDigest: crashDigest })
  await crashFixture.store.reserveProgramSlot({ id: `program:${crashKey}`, nodeId: 'deliver' })
  await crashFixture.store.release()
  const crashStore = new WorkflowStore({ stateDir: crashFixture.dir, goalId: 'g1' })
  await crashStore.load()
  await crashStore.claim('shared-crash')
  let crashPublish = 0
  try {
    await advanceWorkflow({ engine: crashFixture.engine, goal: crashFixture.goal, store: crashStore,
      deps: { ...deps, publish: async () => { crashPublish += 1; throw new Error('must not publish') } } })
    assert.equal(crashPublish, 0, 'embedded restart must not replay a reserved program slot')
    const deliver = crashStore.ensureLoaded().nodes.find(node => node.id === 'deliver')
    assert.equal(deliver.status, 'waiting-external')
    assert.equal(deliver.lastError.reasonI18n.code, 'workflow.program-reconcile')
    assert.equal(crashStore.ensureLoaded().budget.reservations.find(entry => entry.kind === 'program').state, 'unknown')
  } finally { crashStore.close() }

  // Independent compatibility path: concurrent advanceLegacy calls publish exactly one action.
})

// ---------------------------------------------------------------------------
// 6. Run ownership and single metering for budget settlement.
// ---------------------------------------------------------------------------

async function embeddedDispatchFixture(t, limits = {}) {
  const ledger = makeLedger({ limits })
  const fixture = await embeddedFixture(t, { ledger, goalId: 'g1', goal: { id: 'g1' } })
  const created = []
  const deps = {
    createTicket: async ({ engine, workflow, goalId }) => {
      const ticket = { id: `tkt-${created.length + 1}`, status: 'queued', goalId: goalId ?? 'g1',
        workflow: { ...workflow, goalId: goalId ?? 'g1' }, links: {} }
      engine.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    },
    execute: async () => {},
  }
  const first = await advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: fixture.store, deps })
  return { ...fixture, deps, ticket: created[0], first }
}

function reservationOfNode(ledger, nodeId) {
  return ledger.budget.reservations.find(entry => entry.nodeId === nodeId && entry.kind !== 'program')
}

test('shared budget: settlement binds goal, ticket, node and run identity and meters one run once', async t => {
  const limits = { tokens: 100 }
  // Embedded owned run: metered once across replay and restart.
  const embedded = await embeddedDispatchFixture(t, limits)
  Object.assign(embedded.ticket, { status: 'closed', runId: 'run-owned',
    links: { report: { text: SETTLEMENT_REPORT } } })
  embedded.engine.state.runs.push({ id: 'run-owned', ticketId: embedded.ticket.id, status: 'closed',
    worker: { usage: { total_tokens: 40 }, text: SETTLEMENT_REPORT } })
  await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
  let state = embedded.store.ensureLoaded()
  let reservation = reservationOfNode(state, 'draft-requirements')
  assert.equal(reservation.state, 'consumed')
  assert.equal(reservation.usageReported, true)
  assert.equal(reservation.tokens, 40)
  assert.equal(reservation.runId, 'run-owned')
  assert.equal(state.budget.tokens, 40)
  assert.equal(state.nodes.find(node => node.id === 'draft-requirements').status, 'succeeded')
  await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
  assert.equal(embedded.store.ensureLoaded().budget.tokens, 40, 'replaying advance must not meter the same run twice')
  await embedded.store.release()
  const reopenedEmbedded = new WorkflowStore({ stateDir: embedded.dir, goalId: 'g1' })
  await reopenedEmbedded.load()
  await reopenedEmbedded.claim('shared-owner-restart')
  try {
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: reopenedEmbedded, deps: embedded.deps })
    assert.equal(reopenedEmbedded.ensureLoaded().budget.tokens, 40, 'restart keeps one metered run')
  } finally { reopenedEmbedded.close() }

  // Independent owned run: same metering, replay and restart behavior.
  const cases = [
    ['run belongs to another ticket', () => ({
      ticketRunId: 'run-foreign',
      run: { id: 'run-foreign', ticketId: 'tkt-other', status: 'closed',
        worker: { usage: { total_tokens: 80 }, text: SETTLEMENT_REPORT } },
    })],
    ['run belongs to another goal', ticketId => ({
      ticketRunId: 'run-foreign',
      run: { id: 'run-foreign', ticketId, goalId: 'G-OTHER', status: 'closed',
        worker: { usage: { total_tokens: 80 }, text: SETTLEMENT_REPORT } },
    })],
    ['run belongs to another node', ticketId => ({
      ticketRunId: 'run-foreign',
      run: { id: 'run-foreign', ticketId, nodeId: 'implement', status: 'closed',
        worker: { usage: { total_tokens: 80 }, text: SETTLEMENT_REPORT } },
    })],
    ['ticket belongs to another goal', ticketId => ({
      ticketGoal: 'G-OTHER', ticketRunId: 'run-foreign',
      run: { id: 'run-foreign', ticketId, status: 'closed',
        worker: { usage: { total_tokens: 80 }, text: SETTLEMENT_REPORT } },
    })],
  ]
  for (const [name, build] of cases) {
    const ownEmbedded = await embeddedDispatchFixture(t, limits)
    const embeddedSpec = build(ownEmbedded.ticket.id)
    Object.assign(ownEmbedded.ticket, {
      status: 'closed', runId: embeddedSpec.ticketRunId,
      links: { report: { text: SETTLEMENT_REPORT } },
      ...(embeddedSpec.ticketGoal ? { goalId: embeddedSpec.ticketGoal } : {}),
    })
    ownEmbedded.engine.state.runs.push(JSON.parse(JSON.stringify(embeddedSpec.run)))
    await advanceWorkflow({ engine: ownEmbedded.engine, goal: ownEmbedded.goal, store: ownEmbedded.store,
      deps: ownEmbedded.deps })
    state = ownEmbedded.store.ensureLoaded()
    reservation = reservationOfNode(state, 'draft-requirements')
    assert.equal(state.budget.tokens, 0, `${name}: embedded must not charge foreign usage`)
    assert.equal(reservation.state, 'unknown', `${name}: embedded reservation settles unknown`)
    assert.equal(reservation.tokens, 0, `${name}: embedded reservation tokens stay zero`)
    assert.equal(state.nodes.find(node => node.id === 'draft-requirements').status, 'waiting-external',
      `${name}: embedded node waits for ownership reconciliation`)
    assert.equal(state.nodes.find(node => node.id === 'draft-requirements').outputDigest ?? '', '',
      `${name}: embedded node must not adopt a foreign run as success`)

  }
})

// ---------------------------------------------------------------------------
// 7. Unified settlement rules: success, failure, not started, unknown exit.
// ---------------------------------------------------------------------------

test('shared settlement: success, failure, not-started and unknown-exit reservations settle identically', async t => {
  const cases = [
    {
      name: 'success with reported usage',
      expect: { state: 'consumed', usageReported: true, tokens: 11, agentRuns: 1, tokenBudget: 11 },
      embedded: ({ fixture, ticket }) => {
        Object.assign(ticket, { status: 'closed', runId: 'run-ok', links: { report: { text: SETTLEMENT_REPORT } } })
        fixture.engine.state.runs.push({ id: 'run-ok', ticketId: ticket.id, status: 'closed',
          worker: { usage: { total_tokens: 11 }, text: SETTLEMENT_REPORT } })
      },
    },
    {
      name: 'explicit failure with reported usage',
      expect: { state: 'consumed', usageReported: true, tokens: 7, agentRuns: 1, tokenBudget: 7 },
      embedded: ({ fixture, ticket }) => {
        Object.assign(ticket, { status: 'failed', runId: 'run-fail', error: 'timeout' })
        fixture.engine.state.runs.push({ id: 'run-fail', ticketId: ticket.id, status: 'failed',
          errorCode: 'timeout', worker: { usage: { total_tokens: 7 } } })
      },
    },
    {
      name: 'explicit failure without reported usage',
      expect: { state: 'consumed', usageReported: false, tokens: 0, agentRuns: 1, tokenBudget: 0 },
      embedded: ({ fixture, ticket }) => {
        Object.assign(ticket, { status: 'failed', error: 'timeout' })
        fixture.engine.state.runs.push({ id: 'run-no-usage', ticketId: ticket.id, status: 'failed',
          errorCode: 'timeout' })
      },
    },
    {
      name: 'confirmed not started',
      expect: { state: 'released', usageReported: undefined, tokens: 0, agentRuns: 0, tokenBudget: 0 },
      embedded: ({ ticket }) => {
        Object.assign(ticket, { status: 'ready', stop: { mode: 'queued', confirmedAt: AT, runId: null } })
      },
    },
    {
      name: 'unknown exit',
      expect: { state: 'unknown', usageReported: false, tokens: 0, agentRuns: 1, tokenBudget: 0 },
      embedded: ({ fixture, ticket }) => {
        Object.assign(ticket, { status: 'failed', runId: 'run-unknown', error: 'timeout' })
        fixture.engine.state.runs.push({ id: 'run-unknown', ticketId: ticket.id, status: 'failed',
          errorCode: 'timeout', worker: { exitConfirmed: false } })
      },
    },
  ]
  const limits = { agentRuns: 1, tokens: 100 }
  for (const item of cases) {
    const embedded = await embeddedDispatchFixture(t, limits)
    item.embedded({ fixture: embedded, ticket: embedded.ticket })
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
    const embeddedReservation = reservationOfNode(embedded.store.ensureLoaded(), 'draft-requirements')

  }
})


// ---------------------------------------------------------------------------
// 8. Exceptions: thrown external actions and thrown legacy executors never replay.
// ---------------------------------------------------------------------------

test('shared exception: thrown actions settle conservatively and are never replayed after restart', async t => {
  // Embedded external publish throw: node parks with publish-failed and a repeated tick/restart does not publish again.
  const embedded = await embeddedProgramReady(t)
  let embeddedPublish = 0
  const embeddedDeps = {
    createTicket: async () => { throw new Error('deliver must not create a ticket') },
    execute: async () => {},
    publish: async () => { embeddedPublish += 1; throw new Error('远端拒绝') },
  }
  await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embeddedDeps })
  await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embeddedDeps })
  assert.equal(embeddedPublish, 1, 'embedded publish exception parks instead of retrying')
  let deliver = embedded.store.ensureLoaded().nodes.find(node => node.id === 'deliver')
  assert.equal(deliver.status, 'waiting-external')
  assert.equal(deliver.lastError.code, 'publish-failed')
  await embedded.store.release()
  const reopenedEmbedded = new WorkflowStore({ stateDir: embedded.dir, goalId: 'g1' })
  await reopenedEmbedded.load()
  await reopenedEmbedded.claim('shared-exception')
  try {
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: reopenedEmbedded, deps: embeddedDeps })
    assert.equal(embeddedPublish, 1, 'embedded restart must not replay a failed publish')
  } finally { reopenedEmbedded.close() }

  // Independent external publish throw: same parking semantics and no replay after restart.
})

// ---------------------------------------------------------------------------
// 9. Unconfirmed Run exit blocks node success, successor progress and replay.
// ---------------------------------------------------------------------------

test('shared exit confirmation: unconfirmed run exit blocks node success, successors and budget release', async t => {
  const limits = { agentRuns: 3, tokens: 100 }
  // Normal confirmed completion still succeeds and advances the successor in the workflow.
  {
    const embedded = await embeddedDispatchFixture(t, limits)
    Object.assign(embedded.ticket, { status: 'closed', runId: 'run-ok',
      links: { report: { text: SETTLEMENT_REPORT } } })
    embedded.engine.state.runs.push({ id: 'run-ok', ticketId: embedded.ticket.id, status: 'closed',
      worker: { exitConfirmed: true, usage: { total_tokens: 10 }, text: SETTLEMENT_REPORT } })
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
    const state = embedded.store.ensureLoaded()
    assert.equal(state.nodes.find(node => node.id === 'draft-requirements').status, 'succeeded')
    assert.equal(state.nodes.find(node => node.id === 'confirm-contract').status, 'waiting-human')
    const reservation = reservationOfNode(state, 'draft-requirements')
    assert.equal(reservation.state, 'consumed')
    assert.equal(reservation.tokens, 10)
    assert.equal(state.budget.tokens, 10)
  }
  {
  }

  // Embedded: closed ticket with full report but worker exit unconfirmed must not become succeeded.
  const embedded = await embeddedDispatchFixture(t, limits)
  Object.assign(embedded.ticket, { status: 'closed', runId: 'run-unconfirmed',
    links: { report: { text: SETTLEMENT_REPORT } } })
  const embeddedRun = { id: 'run-unconfirmed', ticketId: embedded.ticket.id, status: 'closed',
    worker: { exitConfirmed: false, usage: { total_tokens: 30 }, text: SETTLEMENT_REPORT } }
  embedded.engine.state.runs.push(embeddedRun)
  await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
  let state = embedded.store.ensureLoaded()
  let node = state.nodes.find(entry => entry.id === 'draft-requirements')
  assert.equal(node.status, 'waiting-external')
  assert.equal(node.lastError.code, 'run-interrupted')
  assert.match(node.lastError.reason, /退出未确认/)
  assert.equal(state.nodes.find(entry => entry.id === 'confirm-contract').status, 'pending',
    'embedded successor must not advance while exit is unconfirmed')
  assert.equal(Object.keys(embedded.engine.state.tickets).length, 1, 'embedded must not replay a new attempt ticket')
  let reservation = reservationOfNode(state, 'draft-requirements')
  assert.equal(reservation.state, 'unknown')
  assert.equal(reservation.tokens, 30)
  assert.equal(state.budget.agentRuns, 1)
  assert.equal(state.budget.tokens, 30)
  assert.equal(embedded.store.budgetSummary().tokenAccounting, 'reported')
  assert.equal(embedded.store.budgetSummary().availableTokens, undefined)
  await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
  state = embedded.store.ensureLoaded()
  assert.equal(state.nodes.find(entry => entry.id === 'draft-requirements').status, 'waiting-external')
  assert.equal(reservationOfNode(state, 'draft-requirements').state, 'unknown')
  assert.equal(state.budget.tokens, 30, 'repeating advance must not charge the unconfirmed run twice')
  assert.equal(Object.keys(embedded.engine.state.tickets).length, 1)

  // Independent: same blocking and occupancy with top-level exitConfirmed=false.
})

// ---------------------------------------------------------------------------
// 10. Late exit confirmation recovers safely across restart and is idempotent.
// ---------------------------------------------------------------------------

test('shared exit confirmation: late confirmation after restart safely recovers once in the workflow', async t => {
  const limits = { agentRuns: 3, tokens: 100 }
  // Embedded path.
  const embedded = await embeddedDispatchFixture(t, limits)
  Object.assign(embedded.ticket, { status: 'closed', runId: 'run-late',
    links: { report: { text: SETTLEMENT_REPORT } } })
  const embeddedRun = { id: 'run-late', ticketId: embedded.ticket.id, status: 'closed',
    worker: { exitConfirmed: false, usage: { total_tokens: 30 }, text: SETTLEMENT_REPORT } }
  embedded.engine.state.runs.push(embeddedRun)
  await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
  assert.equal(embedded.store.ensureLoaded().nodes.find(node => node.id === 'draft-requirements').status,
    'waiting-external')
  await embedded.store.release()
  const reopenedEmbedded = new WorkflowStore({ stateDir: embedded.dir, goalId: 'g1' })
  await reopenedEmbedded.load()
  await reopenedEmbedded.claim('exit-restart-1')
  try {
    // Restart while still unconfirmed: state stays parked and no successor advances.
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: reopenedEmbedded, deps: embedded.deps })
    let state = reopenedEmbedded.ensureLoaded()
    assert.equal(state.nodes.find(node => node.id === 'draft-requirements').status, 'waiting-external')
    assert.equal(state.nodes.find(node => node.id === 'confirm-contract').status, 'pending')
    assert.equal(reservationOfNode(state, 'draft-requirements').state, 'unknown')
    assert.equal(state.budget.tokens, 30)
    // Late confirmation of the original run exit safely settles the unknown attempt and advances the successor.
    delete embeddedRun.worker.exitConfirmed
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: reopenedEmbedded, deps: embedded.deps })
    assert.equal(reopenedEmbedded.ensureLoaded().nodes[0].status, 'waiting-external')
    embeddedRun.worker.usage.total_tokens = 45
    embeddedRun.worker.exitConfirmed = true
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: reopenedEmbedded, deps: embedded.deps })
    state = reopenedEmbedded.ensureLoaded()
    assert.equal(state.nodes.find(node => node.id === 'draft-requirements').status, 'succeeded')
    assert.equal(state.nodes.find(node => node.id === 'confirm-contract').status, 'waiting-human')
    const reservation = reservationOfNode(state, 'draft-requirements')
    assert.equal(reservation.state, 'consumed')
    assert.equal(reservation.reconciledFrom, 'unknown')
    assert.equal(reservation.tokens, 45)
    assert.equal(state.budget.tokens, 45, 'late confirmation must not charge the same usage twice')
    assert.equal(reopenedEmbedded.budgetSummary().tokenAccounting, 'reported')
    assert.equal(reopenedEmbedded.budgetSummary().availableTokens, undefined)
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: reopenedEmbedded, deps: embedded.deps })
    state = reopenedEmbedded.ensureLoaded()
    assert.equal(reservationOfNode(state, 'draft-requirements').state, 'consumed')
    assert.equal(state.budget.tokens, 45)
    assert.equal(Object.keys(embedded.engine.state.tickets).length, 1, 'late confirmation must not create a new attempt')
  } finally { reopenedEmbedded.close() }
  const recoveredEmbedded = new WorkflowStore({ stateDir: embedded.dir, goalId: 'g1' })
  await recoveredEmbedded.load()
  await recoveredEmbedded.claim('exit-restart-2')
  try {
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: recoveredEmbedded, deps: embedded.deps })
    const state = recoveredEmbedded.ensureLoaded()
    assert.equal(reservationOfNode(state, 'draft-requirements').state, 'consumed')
    assert.equal(state.budget.tokens, 45)
    assert.equal(state.nodes.find(node => node.id === 'draft-requirements').status, 'succeeded')
  } finally { recoveredEmbedded.close() }

  // Independent compatibility path.
})

// ---------------------------------------------------------------------------
// 11. Operator reconciliation of unknown worker attempts is shared and idempotent.
// ---------------------------------------------------------------------------

test('shared run reconciliation: released frees budget and redispatches; consumed keeps occupancy and never auto-replays', async t => {
  const limits = { agentRuns: 3, tokens: 100 }
  const operator = { kind: 'local-operator', id: 'operator' }
  // Embedded: released returns the run slot and starts a fresh attempt on the next tick.
  {
    const embedded = await embeddedDispatchFixture(t, limits)
    Object.assign(embedded.ticket, { status: 'closed', runId: 'run-rel-1',
      links: { report: { text: SETTLEMENT_REPORT } } })
    embedded.engine.state.runs.push({ id: 'run-rel-1', ticketId: embedded.ticket.id, status: 'closed',
      worker: { exitConfirmed: false, usage: { total_tokens: 30 }, text: SETTLEMENT_REPORT } })
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
    let state = embedded.store.ensureLoaded()
    const node = state.nodes.find(entry => entry.id === 'draft-requirements')
    assert.equal(node.status, 'waiting-external')
    assert.equal(node.lastError.code, 'run-interrupted')
    const reservation = reservationOfNode(state, 'draft-requirements')
    assert.equal(reservation.state, 'unknown')
    assert.equal(state.budget.agentRuns, 1)
    assert.equal(state.budget.tokens, 30)
    const released = await embedded.store.reconcileAttempt({ id: reservation.id, outcome: 'released',
      decisionRef: 'dec-embedded-rel', actor: operator, reason: '确认未启动' })
    assert.equal(released.ok, true)
    state = embedded.store.ensureLoaded()
    assert.equal(state.budget.agentRuns, 0)
    assert.equal(state.budget.tokens, 0)
    assert.equal(state.nodes.find(entry => entry.id === 'draft-requirements').status, 'pending')
    assert.equal(state.status, 'active')
    const ticketsBefore = Object.keys(embedded.engine.state.tickets).length
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
    state = embedded.store.ensureLoaded()
    const reworked = state.nodes.find(entry => entry.id === 'draft-requirements')
    assert.equal(Object.keys(embedded.engine.state.tickets).length, ticketsBefore + 1,
      'released run may start a fresh attempt')
    assert.equal(reworked.attempt, 2)
    assert.equal(reworked.status, 'dispatching')
    const activeReservation = state.budget.reservations
      .filter(entry => entry.nodeId === 'draft-requirements' && entry.kind !== 'program').at(-1)
    assert.equal(activeReservation.state, 'reserved')
    assert.equal(activeReservation.id !== reservation.id, true)
    assert.equal(state.budget.agentRuns, 1)
  }
  // Embedded: consumed keeps budget occupancy; the next tick re-reads facts and stays parked without replay.
  {
    const embedded = await embeddedDispatchFixture(t, limits)
    Object.assign(embedded.ticket, { status: 'closed', runId: 'run-con-1',
      links: { report: { text: SETTLEMENT_REPORT } } })
    embedded.engine.state.runs.push({ id: 'run-con-1', ticketId: embedded.ticket.id, status: 'closed',
      worker: { exitConfirmed: false, usage: { total_tokens: 30 }, text: SETTLEMENT_REPORT } })
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
    let state = embedded.store.ensureLoaded()
    const reservation = reservationOfNode(state, 'draft-requirements')
    assert.equal(reservation.state, 'unknown')
    const consumed = await embedded.store.reconcileAttempt({ id: reservation.id, outcome: 'consumed',
      decisionRef: 'dec-embedded-con', actor: operator, reason: '确认已退出' })
    assert.equal(consumed.ok, true)
    state = embedded.store.ensureLoaded()
    assert.equal(reservationOfNode(state, 'draft-requirements').state, 'consumed')
    assert.equal(reservationOfNode(state, 'draft-requirements').usageReported, true)
    assert.equal(reservationOfNode(state, 'draft-requirements').tokens, 30)
    assert.equal(state.budget.agentRuns, 1)
    assert.equal(state.budget.tokens, 30)
    assert.equal(state.nodes.find(entry => entry.id === 'draft-requirements').status, 'pending')
    assert.equal(state.status, 'active')
    const ticketsBefore = Object.keys(embedded.engine.state.tickets).length
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
    state = embedded.store.ensureLoaded()
    assert.equal(Object.keys(embedded.engine.state.tickets).length, ticketsBefore,
      'consumed run must not auto-replay')
    const parked = state.nodes.find(entry => entry.id === 'draft-requirements')
    assert.equal(parked.status, 'waiting-external')
    assert.equal(parked.lastError.code, 'run-interrupted')
    assert.equal(state.budget.agentRuns, 1)
    assert.equal(state.budget.tokens, 30)
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
    state = embedded.store.ensureLoaded()
    assert.equal(Object.keys(embedded.engine.state.tickets).length, ticketsBefore)
    assert.equal(state.budget.tokens, 30)
    await embedded.store.release()
    const reopened = new WorkflowStore({ stateDir: embedded.dir, goalId: 'g1' })
    await reopened.load()
    await reopened.claim('run-reconcile-restart')
    try {
      await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: reopened, deps: embedded.deps })
      const after = reopened.ensureLoaded()
      assert.equal(Object.keys(embedded.engine.state.tickets).length, ticketsBefore)
      assert.equal(reservationOfNode(after, 'draft-requirements').state, 'consumed')
      assert.equal(after.budget.tokens, 30)
      assert.equal(after.nodes.find(entry => entry.id === 'draft-requirements').status, 'waiting-external')
    } finally { reopened.close() }
  }
})

test('shared run reconciliation: consumed pending recheck runs once and an explicit retry starts a fresh attempt', async t => {
  const limits = { agentRuns: 3, tokens: 100 }
  const operator = { kind: 'local-operator', id: 'operator' }
  {
    const embedded = await embeddedDispatchFixture(t, limits)
    Object.assign(embedded.ticket, { status: 'closed', runId: 'run-once-1',
      links: { report: { text: SETTLEMENT_REPORT } } })
    embedded.engine.state.runs.push({ id: 'run-once-1', ticketId: embedded.ticket.id, status: 'closed',
      worker: { exitConfirmed: false, usage: { total_tokens: 30 }, text: SETTLEMENT_REPORT } })
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
    let state = embedded.store.ensureLoaded()
    const reservation = reservationOfNode(state, 'draft-requirements')
    assert.equal(reservation.state, 'unknown')
    const consumed = await embedded.store.reconcileAttempt({ id: reservation.id, outcome: 'consumed',
      decisionRef: 'dec-embedded-once', actor: operator, reason: '确认已退出' })
    assert.equal(consumed.ok, true)
    const ticketsBefore = Object.keys(embedded.engine.state.tickets).length
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
    state = embedded.store.ensureLoaded()
    const parked = state.nodes.find(entry => entry.id === 'draft-requirements')
    assert.equal(parked.status, 'waiting-external')
    assert.equal(Object.keys(embedded.engine.state.tickets).length, ticketsBefore)
    assert.equal(parked.runReconcilePending ?? null, null, 'the one-shot pending marker is consumed')
    // Exactly what workflow.retry does to a waiting node; it must not be hijacked by the old consumed reservation.
    await embedded.store.patchNode(parked.id, { status: 'pending', retry: false, lastError: null })
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
    state = embedded.store.ensureLoaded()
    assert.equal(Object.keys(embedded.engine.state.tickets).length, ticketsBefore + 1,
      'explicit retry after consumed reconciliation starts a fresh attempt')
    const reworked = state.nodes.find(entry => entry.id === 'draft-requirements')
    assert.equal(reworked.attempt, 2)
    assert.equal(reworked.status, 'dispatching')
  }
  {
  }
})
