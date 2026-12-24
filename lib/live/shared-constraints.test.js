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
import { openKernelStore } from '../orchestration/store.js'
import { KernelControl } from '../orchestration/service.js'
import { goalAccessStatus } from './goal-access.js'
import { reconcileAttemptInState, reconcileProgramSlotInState, recordDigest, reserveProgramSlotInState,
  usageSnapshotOf, WorkflowStore } from './workflow-store.js'
import { advanceWorkflow, inputDigestsOf } from './workflow-run.js'
import { CoordinationStore } from './coordination.js'
import { legacyGoalAction, legacyRetrySnapshot, stopLegacyTicket } from '../orchestration/legacy-runtime.js'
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

function makeLedger({ templateId = 'change', templateVersion = 4, contract = CONTRACT, limits = {},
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

async function migrateFiles(t, files, { live } = {}) {
  const source = await tempRoot(t, 'shared-constraint-source-')
  const target = await tempRoot(t, 'shared-constraint-target-')
  const base = {
    'live.json': { enabled: false, paused: false, repos: [{ id: 'web', name: 'Web', baseBranch: 'dev',
      gitlab: { targetBranch: 'dev' } }], octo: { watchChatIds: [] } },
    'live-state.json': { schemaVersion: 1, cursor: 0, channelCursors: {}, tickets: {}, runs: [] },
    'goals.json': { version: 1, next: 1, goals: [], pending: {} },
    ...files,
  }
  await writeTree(source, { ...base, ...(live ? { 'live.json': live } : {}) })
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  const control = new KernelControl(store)
  const migrated = await control.migrateLegacy(source)
  assert.equal(migrated.ok, true, JSON.stringify(migrated))
  return { source, target, store, control }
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
  const migrated = await migrateFiles(t, files)
  // Seed the runtime working copy so the independent path reads the runtime copy (not only the immutable snapshot).
  await migrated.control.legacyTicket('access-seed', { title: 'seed', repoId: 'web' })
  migrated.store.close()
  return { embeddedDir, embeddedEngine, independentDir: migrated.target }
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

test('shared goal access: embedded and independent directories enforce the same peer read grants', async t => {
  const policy = JSON.stringify({ version: 1, goals: { 'G-priv': ['owner'] } })
  const dirs = await accessDirs(t, policy)
  const modes = [
    ['embedded', dirs.embeddedDir, dirs.embeddedEngine],
    ['independent', dirs.independentDir, undefined],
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
  // Independent kernel restart: reopening the store keeps the same enforcement (no in-memory grant cache).
  const reopened = await openKernelStore({ root: dirs.independentDir, mode: 'independent' })
  try {
    assert.equal(goalAccessStatus(dirs.independentDir, { id: 'reader' }, ['engine', 'goal', 'G-priv'], undefined), 404)
  } finally { reopened.close() }
})

// ---------------------------------------------------------------------------
// 2. Workflow budget constraints: agentRuns / tokens / unknown usage.
// ---------------------------------------------------------------------------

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

async function independentBudgetCase(t, { limits, reservations = [], prepare, expectedNode = 'draft-requirements' } = {}) {
  const ledger = makeLedger({ limits, reservations, prepare })
  const template = templateOf(ledger.template.id, ledger.template.version)
  const migrated = await migrateFiles(t, {
    'goals.json': { version: 1, next: 2, goals: [{
      id: 'G-000001', objective: '共享预算约束', repo: 'web', state: 'active', phase: 'testing', round: 1,
      workflowRef: { template: ledger.template.id, contractRevision: 1 }, activity: [],
    }], pending: {} },
    'live-state.json': { schemaVersion: 1, cursor: 0, channelCursors: {},
      tickets: { tkt_old: { id: 'tkt_old', title: '旧工单', status: 'merged' } }, runs: [] },
    'workflow/G-000001/state.json': ledger,
  })
  assert.equal(template.id, ledger.template.id)
  return { ...migrated, ledger }
}

async function readRuntimeLedger(target, goalId = 'G-000001') {
  return JSON.parse(await readFile(join(target, 'legacy/runtime/state/workflow', goalId, 'state.json'), 'utf8'))
}

async function writeRuntimeLedger(target, ledger, goalId = 'G-000001') {
  await writeFile(join(target, 'legacy/runtime/state/workflow', goalId, 'state.json'),
    `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 })
}

async function readRuntimeLive(target) {
  return JSON.parse(await readFile(join(target, 'legacy/runtime/state/live-state.json'), 'utf8'))
}

test('shared budget: agentRuns=0 continues to block dispatch in embedded and independent workflows', async t => {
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

    const independent = await independentBudgetCase(t, item)
    try {
      const result = await independent.control.advanceLegacy()
      const report = result.goals[0]
      const runtimeLedger = await readRuntimeLedger(independent.target)
      const runtimeLive = await readRuntimeLive(independent.target)
      assert.equal(report.dispatched.length, 0, `independent ${JSON.stringify(item)}`)
      assert.equal(report.waitingNodeId, 'draft-requirements')
      assert.match(String(report.waiting), /预算用尽/)
      assert.match(String(report.waiting), new RegExp(item.limit))
      assert.equal(runtimeLedger.status, 'waiting')
      assert.equal(runtimeLedger.reasonI18n.code, 'workflow.budget-exhausted')
      assert.equal(runtimeLedger.reasonI18n.values.limit, item.limit)
      assert.equal(runtimeLedger.nodes.find(node => node.id === 'draft-requirements').status, 'pending')
      assert.equal(runtimeLedger.budget.agentRuns, 0)
      assert.equal(runtimeLedger.budget.tickets, 1,
        'the planned intention counts one ticket before the shared attempt constraint refuses the start')
      assert.deepEqual(Object.keys(runtimeLive.tickets), ['tkt_old'],
        'independent compatibility path must not create a ticket when the budget refuses the attempt')
    } finally { independent.store.close() }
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

  const prepareLegacy = async (t, { reservations = [] } = {}) => {
    const clean = readyDeliverLedger()
    const slotId = actionKeyOf({
      goalId: 'G-000001', contractRevision: 1, nodeId: 'deliver',
      iteration: Number(clean.nodes.find(node => node.id === 'deliver').iteration ?? 0),
      attempt: Number(clean.nodes.find(node => node.id === 'deliver').attempt ?? 0) + 1,
      actionKind: 'run-program-node', inputDigest: clean.nodes.find(node => node.id === 'deliver').inputDigest,
    })
    const programSlot = `program:${slotId}`
    const run = await migrateFiles(t, deliverWorkflowFiles(clean))
    await run.control.legacyTicket('seed-shared-reconcile', { title: 'seed', repoId: 'web' })
    const prepared = JSON.parse(JSON.stringify(clean))
    prepared.status = 'waiting'
    prepared.updatedAt = AT
    const deliver = prepared.nodes.find(node => node.id === 'deliver')
    deliver.status = 'waiting-external'
    deliver.lastError = { class: 'environment', reason: '上一轮程序活动结果未知',
      reasonI18n: { code: 'workflow.program-reconcile' } }
    prepared.budget.reservations = [
      { id: programSlot, nodeId: 'deliver', kind: 'program', state: 'unknown', tokens: 0, at: AT },
      ...reservations.map(entry => ({ tokens: 0, at: AT, ...entry })),
    ]
    await writeRuntimeLedger(run.target, prepared)
    return { ...run, slotId: programSlot, prepared, clean }
  }
  const expectedTarget = 'a'.repeat(40)

  // Embedded path: unknown -> released returns the node to pending, replays across restart, re-arms and completes.
  {
    const fixture = await embeddedProgramReady(t)
    const before = fixture.store.ensureLoaded().nodes.find(node => node.id === 'deliver')
    const key = actionKeyOf({
      goalId: 'g1', contractRevision: 1, nodeId: 'deliver', iteration: Number(before.iteration ?? 1),
      attempt: Number(before.attempt ?? 0) + 1, actionKind: 'run-program-node', inputDigest: before.inputDigest,
    })
    const slotId = `program:${key}`
    assert.equal((await fixture.store.reserveProgramSlot({ id: slotId, nodeId: 'deliver' })).ok, true)
    const reserved = await fixture.store.reconcileProgramSlot({
      id: slotId, outcome: 'released', decisionRef: 'dec-emb-reserved', actor: operator, reason: '未结算',
    })
    assert.equal(reserved.ok, false)
    assert.equal(reserved.reason, 'reserved')
    await fixture.store.atomic(state => {
      const slot = state.budget.reservations.find(entry => entry.id === slotId)
      slot.state = 'unknown'
      state.status = 'waiting'
      Object.assign(state.nodes.find(node => node.id === 'deliver'), {
        status: 'waiting-external',
        lastError: { class: 'environment', reason: '上一轮程序活动结果未知',
          reasonI18n: { code: 'workflow.program-reconcile' } },
      })
      return state
    })
    const snapshot = usageSnapshotOf(fixture.store.ensureLoaded().budget.reservations.find(entry => entry.id === slotId))
    assert.equal((await fixture.store.reconcileProgramSlot({
      id: slotId, outcome: 'released', decisionRef: 'dec-emb-released', actor: operator, reason: '确认未发生',
      expected: { ...snapshot, state: 'reserved' },
    })).reason, 'changed')
    const released = await fixture.store.reconcileProgramSlot({
      id: slotId, outcome: 'released', decisionRef: 'dec-emb-released', actor: operator, reason: '确认未发生',
      expected: snapshot,
    })
    assert.equal(released.ok, true)
    assert.equal(released.created, true)
    assert.equal(fixture.store.ensureLoaded().nodes.find(node => node.id === 'deliver').status, 'pending')
    assert.equal(fixture.store.ensureLoaded().status, 'active')
    assert.equal((await fixture.store.reconcileProgramSlot({
      id: slotId, outcome: 'released', decisionRef: 'dec-emb-released', actor: operator, reason: '确认未发生',
    })).created, false)
    await fixture.store.release()
    const reopened = new WorkflowStore({ stateDir: fixture.dir, goalId: 'g1' })
    await reopened.load()
    await reopened.claim('shared-reconcile-restarted')
    try {
      assert.equal((await reopened.reconcileProgramSlot({
        id: slotId, outcome: 'released', decisionRef: 'dec-emb-released', actor: operator, reason: '确认未发生',
      })).created, false, 'embedded reconciliation replays across restart')
      let publishCalls = 0
      const deps = {
        createTicket: async () => { throw new Error('deliver must not create a ticket') },
        execute: async () => {},
        publish: async ticketId => {
          publishCalls += 1
          const ticket = fixture.engine.state.tickets[ticketId]
          Object.assign(ticket, { status: 'pushed', links: { ...(ticket.links ?? {}), commit: 'c'.repeat(40) } })
          return { ticket }
        },
      }
      const advanced = await advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: reopened, deps })
      assert.equal(advanced.program, 'deliver')
      assert.equal(advanced.state, 'succeeded')
      assert.equal(publishCalls, 1)
      const settled = reopened.ensureLoaded().budget.reservations.find(entry => entry.id === slotId)
      assert.equal(settled.state, 'consumed')
      assert.equal(settled.programReconciliation, undefined)
    } finally { reopened.close() }
  }
  // Embedded consumed: cannot re-arm, parks the node and stays parked across restart.
  {
    const fixture = await embeddedProgramReady(t)
    const before = fixture.store.ensureLoaded().nodes.find(node => node.id === 'deliver')
    const key = actionKeyOf({
      goalId: 'g1', contractRevision: 1, nodeId: 'deliver', iteration: Number(before.iteration ?? 1),
      attempt: Number(before.attempt ?? 0) + 1, actionKind: 'run-program-node', inputDigest: before.inputDigest,
    })
    const slotId = `program:${key}`
    await fixture.store.reserveProgramSlot({ id: slotId, nodeId: 'deliver' })
    await fixture.store.atomic(state => {
      state.budget.reservations.find(entry => entry.id === slotId).state = 'unknown'
      state.status = 'waiting'
      Object.assign(state.nodes.find(node => node.id === 'deliver'), {
        status: 'waiting-external',
        lastError: { class: 'environment', reason: '上一轮程序活动结果未知',
          reasonI18n: { code: 'workflow.program-reconcile' } },
      })
      return state
    })
    const consumed = await fixture.store.reconcileProgramSlot({
      id: slotId, outcome: 'consumed', decisionRef: 'dec-emb-consumed', actor: operator, reason: '确认已发生',
    })
    assert.equal(consumed.ok, true)
    assert.equal(consumed.reservation.usageReported, true)
    let publishCalls = 0
    const deps = {
      createTicket: async () => { throw new Error('deliver must not create a ticket') },
      execute: async () => {},
      publish: async () => { publishCalls += 1; throw new Error('consumed slot must not publish') },
    }
    const blocked = await advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: fixture.store, deps })
    assert.equal(blocked.waiting, 'program-consumed')
    assert.equal(publishCalls, 0)
    let node = fixture.store.ensureLoaded().nodes.find(entry => entry.id === 'deliver')
    assert.equal(node.status, 'waiting-human')
    assert.equal(node.lastError.reasonI18n.code, 'workflow.program-consumed')
    await advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: fixture.store, deps })
    assert.equal(publishCalls, 0)
    await fixture.store.release()
    const reopened = new WorkflowStore({ stateDir: fixture.dir, goalId: 'g1' })
    await reopened.load()
    await reopened.claim('shared-consumed-restarted')
    try {
      assert.equal((await reopened.reserveProgramSlot({ id: slotId, nodeId: 'deliver' })).reason, 'consumed')
      await advanceWorkflow({ engine: fixture.engine, goal: fixture.goal, store: reopened, deps })
      assert.equal(publishCalls, 0)
      node = reopened.ensureLoaded().nodes.find(entry => entry.id === 'deliver')
      assert.equal(node.status, 'waiting-human')
    } finally { reopened.close() }
  }

  // Independent compatibility path: released reconciliation clears the marker, completes, replays and repairs index.
  {
    const independent = await prepareLegacy(t)
    try {
      const action = payload => legacyGoalAction({
        store: independent.store, goalId: 'G-000001', action: 'workflow.reconcile-program',
        actor: { kind: 'operator', id: 'peer-op' },
        payload: {
          slotId: independent.slotId, outcome: 'released', reason: '确认未发生', expectedRevision: 1,
          expectedTarget, requestId: 'legacy-released-1', ...payload,
        },
      })
      const released = await action()
      assert.equal(released.ok, true)
      assert.equal(released.replayed, false)
      assert.match(released.receipt.recordId, /^progreconcile-/)
      assert.deepEqual(released.receipt.actor, { kind: 'operator', id: 'peer-op' })
      assert.equal(released.receipt.slotSnapshot.state, 'unknown')
      assert.equal(released.receipt.contractRevision, 1)
      assert.equal(released.receipt.target, expectedTarget)
      assert.equal(released.record.decision, 'program-slot-reconcile')
      const recordsDir = join(independent.target, 'legacy/runtime/state/workflow/G-000001/records')
      assert.equal((await readdir(recordsDir)).length, 1)
      const stored = JSON.parse(await readFile(join(recordsDir, `${released.receipt.recordId}.json`), 'utf8'))
      assert.deepEqual(stored, released.record)
      let ledger = await readRuntimeLedger(independent.target)
      assert.equal(ledger.nodes.find(entry => entry.id === 'deliver').status, 'pending')
      assert.equal(ledger.status, 'active')
      const slot = ledger.budget.reservations.find(entry => entry.id === independent.slotId)
      assert.equal(slot.state, 'released')
      assert.equal(slot.programReconciliation.decisionRef, released.receipt.recordId)
      assert.ok(ledger.recordRefs.some(ref => ref.id === released.receipt.recordId
        && ref.digest === recordDigest(released.record)))
      const replay = await action()
      assert.equal(replay.replayed, true)
      assert.equal(replay.receipt.recordId, released.receipt.recordId)
      await assert.rejects(() => action({ reason: '不同依据' }),
        error => error.httpStatus === 409 && error.code === 'KERNEL_LEGACY_RECORD_CONFLICT')
      await assert.rejects(() => action({ requestId: 'legacy-released-other' }),
        error => error.httpStatus === 409 && error.code === 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED')
    } finally { independent.store.close() }
    // Restart: reopening keeps the decision, the index and idempotent replay; a missing index is repaired.
    const reopened = await openKernelStore({ root: independent.target, mode: 'independent' })
    try {
      const control = new KernelControl(reopened)
      const replay = await legacyGoalAction({
        store: reopened, goalId: 'G-000001', action: 'workflow.reconcile-program',
        actor: { kind: 'operator', id: 'peer-op' },
        payload: { slotId: independent.slotId, outcome: 'released', reason: '确认未发生', expectedRevision: 1,
          expectedTarget, requestId: 'legacy-released-1' },
      })
      assert.equal(replay.replayed, true)
      let ledger = await readRuntimeLedger(independent.target)
      const recordRefs = ledger.recordRefs
      ledger.recordRefs = []
      await writeRuntimeLedger(independent.target, ledger)
      const repaired = await legacyGoalAction({
        store: reopened, goalId: 'G-000001', action: 'workflow.reconcile-program',
        actor: { kind: 'operator', id: 'peer-op' },
        payload: { slotId: independent.slotId, outcome: 'released', reason: '确认未发生', expectedRevision: 1,
          expectedTarget, requestId: 'legacy-released-1' },
      })
      assert.equal(repaired.replayed, true)
      ledger = await readRuntimeLedger(independent.target)
      assert.equal(ledger.recordRefs.length, recordRefs.length)
      assert.equal(ledger.recordRefs[0].id, replay.receipt.recordId)
      // Crash between the immutable record write and state.json: replay restores the constraint and the index once.
      const crashLedger = JSON.parse(JSON.stringify(independent.prepared))
      crashLedger.recordRefs = []
      await writeRuntimeLedger(independent.target, crashLedger)
      const recovered = await legacyGoalAction({
        store: reopened, goalId: 'G-000001', action: 'workflow.reconcile-program',
        actor: { kind: 'operator', id: 'peer-op' },
        payload: { slotId: independent.slotId, outcome: 'released', reason: '确认未发生', expectedRevision: 1,
          expectedTarget, requestId: 'legacy-released-1' },
      })
      assert.equal(recovered.replayed, true)
      ledger = await readRuntimeLedger(independent.target)
      assert.equal(ledger.budget.reservations.find(entry => entry.id === independent.slotId).state, 'released')
      assert.equal(ledger.nodes.find(entry => entry.id === 'deliver').status, 'pending')
      assert.equal(ledger.recordRefs.length, 1)
      assert.equal((await readdir(join(independent.target,
        'legacy/runtime/state/workflow/G-000001/records'))).length, 1)
      let publishCalls = 0
      const advanced = await control.advanceLegacy({ programDeps: {
        publish: async () => { publishCalls += 1; return { status: 'pushed' } },
      } })
      assert.equal(advanced.ok, true)
      assert.equal(publishCalls, 1)
      ledger = await readRuntimeLedger(independent.target)
      assert.equal(ledger.nodes.find(entry => entry.id === 'deliver').status, 'succeeded')
      const settled = ledger.budget.reservations.find(entry => entry.id === independent.slotId)
      assert.equal(settled.state, 'consumed')
      assert.equal(settled.programReconciliation, undefined, 're-arming clears the previous reconciliation mark')
    } finally { reopened.close() }
  }

  // Independent consumed: replay works, re-arming is refused, and the node stays parked across restart.
  {
    const independent = await prepareLegacy(t)
    try {
      const action = payload => legacyGoalAction({
        store: independent.store, goalId: 'G-000001', action: 'workflow.reconcile-program',
        actor: { kind: 'operator', id: 'peer-op' },
        payload: { slotId: independent.slotId, outcome: 'consumed', reason: '确认已发生', expectedRevision: 1,
          expectedTarget, requestId: 'legacy-consumed-1', ...payload },
      })
      const consumed = await action()
      assert.equal(consumed.ok, true)
      let ledger = await readRuntimeLedger(independent.target)
      const slot = ledger.budget.reservations.find(entry => entry.id === independent.slotId)
      assert.equal(slot.state, 'consumed')
      assert.equal(slot.usageReported, true)
      assert.equal(slot.tokens, 0)
      const replay = await action()
      assert.equal(replay.replayed, true)
      await assert.rejects(() => action({ reason: '不同依据' }),
        error => error.httpStatus === 409 && error.code === 'KERNEL_LEGACY_RECORD_CONFLICT')
      let publishCalls = 0
      const advanced = await independent.control.advanceLegacy({ programDeps: {
        publish: async () => { publishCalls += 1; return { status: 'pushed' } },
      } })
      assert.equal(advanced.ok, true)
      assert.equal(publishCalls, 0)
      ledger = await readRuntimeLedger(independent.target)
      let deliver = ledger.nodes.find(entry => entry.id === 'deliver')
      assert.equal(deliver.status, 'waiting-human')
      assert.equal(deliver.lastError.reasonI18n.code, 'workflow.program-consumed')
      assert.equal(ledger.budget.reservations.find(entry => entry.id === independent.slotId).state, 'consumed')
    } finally { independent.store.close() }
    const reopened = await openKernelStore({ root: independent.target, mode: 'independent' })
    try {
      let publishCalls = 0
      await new KernelControl(reopened).advanceLegacy({ programDeps: {
        publish: async () => { publishCalls += 1; return { status: 'pushed' } },
      } })
      assert.equal(publishCalls, 0)
      const ledger = await readRuntimeLedger(independent.target)
      const deliver = ledger.nodes.find(entry => entry.id === 'deliver')
      assert.equal(deliver.status, 'waiting-human')
      assert.equal(ledger.budget.reservations.find(entry => entry.id === independent.slotId).state, 'consumed')
    } finally { reopened.close() }
  }

  // Independent guards: reserved/non-program/wrong owner/missing/stale reject without writing records.
  {
    const independent = await prepareLegacy(t, { reservations: [
      { id: 'program:reserved-extra', nodeId: 'deliver', kind: 'program', state: 'reserved' },
      { id: 'worker-slot', nodeId: 'deliver', kind: 'worker', state: 'unknown' },
      { id: 'program:bot-owner', nodeId: 'implement', kind: 'program', state: 'unknown' },
    ] })
    try {
      const action = payload => legacyGoalAction({
        store: independent.store, goalId: 'G-000001', action: 'workflow.reconcile-program',
        actor: { kind: 'operator', id: 'peer-op' },
        payload: { slotId: independent.slotId, outcome: 'released', reason: '确认未发生', expectedRevision: 1,
          expectedTarget, requestId: 'legacy-reject-1', ...payload },
      })
      await assert.rejects(() => action({ slotId: 'program:reserved-extra', requestId: 'legacy-reject-reserved' }),
        error => error.httpStatus === 409 && error.code === 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED')
      await assert.rejects(() => action({ slotId: 'worker-slot', requestId: 'legacy-reject-worker' }),
        error => error.httpStatus === 404)
      await assert.rejects(() => action({ slotId: 'program:bot-owner', requestId: 'legacy-reject-owner' }),
        error => error.httpStatus === 409)
      await assert.rejects(() => action({ slotId: 'missing-slot', requestId: 'legacy-reject-missing' }),
        error => error.httpStatus === 404)
      await assert.rejects(() => action({ expectedRevision: 2, requestId: 'legacy-reject-rev' }),
        error => error.httpStatus === 409 && error.code === 'KERNEL_COMPAT_GOAL_ACTION_BLOCKED')
      await assert.rejects(() => action({ expectedRevision: undefined, requestId: 'legacy-reject-norev' }),
        error => error.httpStatus === 409)
      await assert.rejects(() => action({ expectedTarget: 'other-target', requestId: 'legacy-reject-target' }),
        error => error.httpStatus === 409)
      await assert.rejects(() => action({ requestId: undefined }),
        error => error.httpStatus === 400 && error.code === 'KERNEL_COMPAT_WRITE_INVALID')
      await assert.rejects(() => action({ outcome: 'maybe', requestId: 'legacy-reject-outcome' }),
        error => error.httpStatus === 400)
      await assert.rejects(() => action({ reason: '   ', requestId: 'legacy-reject-reason' }),
        error => error.httpStatus === 400)
      assert.equal((await readdir(join(independent.target,
        'legacy/runtime/state/workflow/G-000001/records')).catch(() => [])).length, 0)
      assert.equal((await readRuntimeLedger(independent.target)).budget.reservations
        .find(entry => entry.id === independent.slotId).state, 'unknown')
    } finally { independent.store.close() }
  }

  // Independent concurrency: locked reconciliations let exactly one decision win.
  {
    const independent = await prepareLegacy(t)
    try {
      const results = await Promise.allSettled([
        legacyGoalAction({ store: independent.store, goalId: 'G-000001', action: 'workflow.reconcile-program',
          payload: { slotId: independent.slotId, outcome: 'released', reason: '并发一', expectedRevision: 1,
            expectedTarget, requestId: 'legacy-concurrent-1' } }),
        legacyGoalAction({ store: independent.store, goalId: 'G-000001', action: 'workflow.reconcile-program',
          payload: { slotId: independent.slotId, outcome: 'released', reason: '并发二', expectedRevision: 1,
            expectedTarget, requestId: 'legacy-concurrent-2' } }),
      ])
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
      assert.equal(results.filter(result => result.status === 'rejected').length, 1)
      const rejected = results.find(result => result.status === 'rejected')
      assert.equal(rejected.reason.httpStatus, 409)
      assert.equal((await readdir(join(independent.target,
        'legacy/runtime/state/workflow/G-000001/records'))).length, 1)
    } finally { independent.store.close() }
  }
})

test('shared usage: neither legacy token caps nor a missing report prevent new work', async t => {
  for (const item of [{ limits: { tokens: 0 } }, { limits: { tokens: 10 }, reservations: [
    { id: 'prior', kind: 'worker', state: 'consumed', tokens: 0, usageReported: false, at: AT, settledAt: AT },
  ] }]) {
    const embedded = await embeddedBudgetCase(t, item)
    assert.equal(embedded.created.length, 1)
    const independent = await independentBudgetCase(t, item)
    try {
      const result = await independent.control.advanceLegacy()
      assert.equal(result.goals[0].dispatched.length, 1)
    } finally { independent.store.close() }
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
  const independent = await independentBudgetCase(t, { limits })
  try {
    const result = await independent.control.advanceLegacy()
    assert.equal(result.goals[0].dispatched.length, 1)
    assert.equal(result.goals[0].dispatched[0].nodeId, 'draft-requirements')
    const runtimeLedger = await readRuntimeLedger(independent.target)
    assert.equal(runtimeLedger.budget.agentRuns, 1)
    assert.equal(runtimeLedger.budget.tickets, 1)
    assert.equal(runtimeLedger.budget.limits.agentRuns, 1)
    assert.equal(runtimeLedger.budget.reservations.length, 1)
    assert.equal(runtimeLedger.budget.reservations[0].state, 'reserved')
    const ticketId = result.goals[0].dispatched[0].ticketId
    assert.ok((await readRuntimeLive(independent.target)).tickets[ticketId])
    const again = await independent.control.advanceLegacy()
    assert.equal(again.goals[0].dispatched.length, 0)
    assert.equal(Object.keys((await readRuntimeLive(independent.target)).tickets).length, 2)
    assert.equal((await readRuntimeLedger(independent.target)).budget.agentRuns, 1)
  } finally { independent.store.close() }

  const restartedStore = await openKernelStore({ root: independent.target, mode: 'independent' })
  try {
    const restarted = new KernelControl(restartedStore)
    const replay = await restarted.advanceLegacy()
    assert.equal(replay.goals[0].dispatched.length, 0)
    assert.equal(Object.keys((await readRuntimeLive(independent.target)).tickets).length, 2)
    const after = await readRuntimeLedger(independent.target)
    assert.equal(after.budget.agentRuns, 1)
    assert.equal(after.budget.tickets, 1)
    assert.equal(after.budget.reservations[0].state, 'reserved')
  } finally { restartedStore.close() }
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
  const ledger = makeLedger({ templateId: 'investigate-change', templateVersion: 2, contract, prepare: nodes => {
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

async function independentHandoffFixture(t, coordinationText) {
  const { ledger, record } = investigateLedger()
  return migrateFiles(t, {
    'live-state.json': { schemaVersion: 1, cursor: 0, channelCursors: {},
      tickets: { 'TK-INV': { id: 'TK-INV', status: 'closed', links: { report: { text: INVESTIGATE_REPORT } },
        workflow: { goalId: 'G-000001', nodeId: 'investigate' } } }, runs: [] },
    'goals.json': { version: 1, next: 2, goals: [{
      id: 'G-000001', objective: '父节点交接', repo: 'web', state: 'active', phase: 'testing', round: 1,
      workflowRef: { template: 'investigate-change', contractRevision: 1 }, activity: [],
    }], pending: {} },
    'workflow/G-000001/state.json': ledger,
    'workflow/G-000001/records/ver-handoff-1.json': record,
    'coordination.json': coordinationText === undefined ? coordinationState() : JSON.parse(coordinationText),
  })
}

test('shared parent handoff: child collaboration must be accepted before the parent node succeeds in both modes', async t => {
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
  const independent = await independentHandoffFixture(t, pendingText)
  try {
    const blocked = await independent.control.advanceLegacy()
    let runtimeLedger = await readRuntimeLedger(independent.target)
    node = runtimeLedger.nodes.find(entry => entry.id === 'investigate')
    assert.equal(blocked.goals[0].completedNodes.includes('investigate'), false)
    assert.equal(node.status, 'waiting-external')
    assert.equal(node.lastError.reasonI18n.code, 'workflow.collab-handoff-pending')
    assert.equal(runtimeLedger.nodes.find(entry => entry.id === 'confirm-contract').status, 'pending')
    // Repeated tick while pending is idempotent and does not complete the node.
    const repeated = await independent.control.advanceLegacy()
    assert.equal(repeated.goals[0].completedNodes.includes('investigate'), false)
    assert.equal((await readRuntimeLedger(independent.target)).nodes.find(entry => entry.id === 'investigate').status,
      'waiting-external')
    // Corrupt runtime coordination ledger blocks progression instead of treating it as unbound.
    const runtimeCoordPath = join(independent.target, 'legacy/runtime/state/coordination.json')
    const saved = await readFile(runtimeCoordPath, 'utf8')
    await writeFile(runtimeCoordPath, '{', { mode: 0o600 })
    const corrupt = await independent.control.advanceLegacy()
    runtimeLedger = await readRuntimeLedger(independent.target)
    assert.equal(corrupt.goals[0].completedNodes.includes('investigate'), false)
    assert.equal(runtimeLedger.nodes.find(entry => entry.id === 'investigate').lastError.reasonI18n.code,
      'workflow.collab-handoff-unreadable')
    await writeFile(runtimeCoordPath, acceptedText, { mode: 0o600 })
    void saved
    const done = await independent.control.advanceLegacy()
    runtimeLedger = await readRuntimeLedger(independent.target)
    node = runtimeLedger.nodes.find(entry => entry.id === 'investigate')
    const handoffNode = done.goals[0].completedNodes.includes('investigate')
      ? node
      : runtimeLedger.nodes.find(entry => entry.id === 'investigate')
    assert.equal(node.status, 'succeeded', JSON.stringify(node.lastError))
    assert.equal(handoffNode.outputs.collaborationHandoff.collaborationId, 'C-000001')
    assert.equal(handoffNode.outputs.collaborationHandoff.conclusionId, 'CN-000001')
    assert.equal(handoffNode.outputs.collaborationHandoff.problems[0], '根因')
  } finally { independent.store.close() }

  // Restart: a reopened kernel store keeps the accepted handoff result without re-running the node.
  const reopened = await openKernelStore({ root: independent.target, mode: 'independent' })
  try {
    const control = new KernelControl(reopened)
    const replay = await control.advanceLegacy()
    assert.equal(replay.goals[0].completedNodes.includes('investigate'), false)
    const ledger = await readRuntimeLedger(independent.target)
    const nodeAfter = ledger.nodes.find(entry => entry.id === 'investigate')
    assert.equal(nodeAfter.status, 'succeeded')
    assert.equal(nodeAfter.outputs.collaborationHandoff.collaborationId, 'C-000001')
  } finally { reopened.close() }
})

// ---------------------------------------------------------------------------
// 4. Program slot reconciliation: consumed cannot re-arm the same action key.
// ---------------------------------------------------------------------------

test('shared program slot: consumed reconciliation blocks the same action key in embedded and independent workflows', async t => {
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
      templateId: 'change', templateVersion: 4,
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
  const consumedRun = await migrateFiles(t, deliverFiles(consumedDeliver.ledger))
  let legacyPublishCalls = 0
  const legacyDeps = {
    publish: async () => { legacyPublishCalls += 1; throw new Error('consumed slot must not publish') },
  }
  try {
    const result = await consumedRun.control.advanceLegacy({ programDeps: legacyDeps })
    let runtimeLedger = await readRuntimeLedger(consumedRun.target)
    const deliverNode = runtimeLedger.nodes.find(entry => entry.id === 'deliver')
    assert.equal(result.goals[0].completedNodes.includes('deliver'), false)
    assert.equal(deliverNode.status, 'waiting-human')
    assert.equal(deliverNode.lastError.reasonI18n.code, 'workflow.program-consumed')
    assert.equal(legacyPublishCalls, 0)
    const kept = runtimeLedger.budget.reservations.find(entry => entry.id === consumedDeliver.slotId)
    assert.equal(kept.state, 'consumed')
    assert.equal(kept.programReconciliation.decisionRef, 'dec-consumed')
    assert.equal((await readRuntimeLive(consumedRun.target)).tickets['tkt-held'].status, 'workflow-held')
    const replay = await consumedRun.control.advanceLegacy({ programDeps: legacyDeps })
    assert.equal(replay.goals[0].completedNodes.includes('deliver'), false)
    assert.equal(legacyPublishCalls, 0)
    runtimeLedger = await readRuntimeLedger(consumedRun.target)
    assert.equal(runtimeLedger.nodes.find(entry => entry.id === 'deliver').status, 'waiting-human')
  } finally { consumedRun.store.close() }
  const reopenedConsumed = await openKernelStore({ root: consumedRun.target, mode: 'independent' })
  try {
    const replay = await new KernelControl(reopenedConsumed).advanceLegacy({ programDeps: legacyDeps })
    assert.equal(replay.goals[0].completedNodes.includes('deliver'), false)
    assert.equal(legacyPublishCalls, 0)
    const runtimeLedger = await readRuntimeLedger(consumedRun.target)
    assert.equal(runtimeLedger.nodes.find(entry => entry.id === 'deliver').status, 'waiting-human')
  } finally { reopenedConsumed.close() }

  // Normal independent path: a fresh program slot runs deliver, settles consumed, and replay does not re-run.
  const normalDeliver = deliverLedger()
  const normalRun = await migrateFiles(t, deliverFiles(normalDeliver.ledger))
  let normalPublishCalls = 0
  const normalDeps = {
    publish: async () => { normalPublishCalls += 1; return { status: 'pushed' } },
  }
  try {
    const first = await normalRun.control.advanceLegacy({ programDeps: normalDeps })
    assert.equal(first.goals[0].completedNodes.includes('deliver'), true)
    assert.equal(normalPublishCalls, 1)
    const runtimeLedger = await readRuntimeLedger(normalRun.target)
    const deliverSlot = runtimeLedger.budget.reservations.find(entry => entry.nodeId === 'deliver'
      && String(entry.id).startsWith('program:') && entry.kind === 'program')
    assert.ok(deliverSlot, 'deliver must reserve a program slot')
    assert.equal(deliverSlot.state, 'consumed')
    assert.equal(deliverSlot.programReconciliation, undefined)
    const second = await normalRun.control.advanceLegacy({ programDeps: normalDeps })
    assert.equal(second.goals[0].completedNodes.includes('deliver'), false)
    assert.equal(normalPublishCalls, 1)
  } finally { normalRun.store.close() }
  const reopenedNormal = await openKernelStore({ root: normalRun.target, mode: 'independent' })
  try {
    const replay = await new KernelControl(reopenedNormal).advanceLegacy({ programDeps: normalDeps })
    assert.equal(replay.goals[0].completedNodes.includes('deliver'), false)
    assert.equal(normalPublishCalls, 1)
  } finally { reopenedNormal.close() }
})

// ---------------------------------------------------------------------------
// 5. Concurrent advance: durable pre-execution reservation, mutex, restart.
// ---------------------------------------------------------------------------

const SETTLEMENT_REPORT = '需求已在 docs/specs 中覆盖：AC-1\n```json\n{"scope":"范围","acIds":["AC-1"],"uxd":{"flows":["f"],"states":["s"],"copy":["c"],"accessibility":["a"]},"ddd":{"contexts":["c"],"invariants":["i"],"transactions":["t"],"crossDomain":["x"]},"layers":{"host":["lib/a.js"],"client":[]},"riskLevel":"M","risks":[],"steps":["实现"],"verification":["AC-1 单测"],"openQuestions":[]}\n```'

function readyDeliverLedger() {
  return makeLedger({
    templateId: 'change', templateVersion: 4,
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
  const independent = await migrateFiles(t, deliverWorkflowFiles(readyDeliverLedger()))
  await independent.control.legacyTicket('seed-concurrent', { title: 'seed', repoId: 'web' })
  try {
    let legacyPublish = 0
    const legacyDuring = []
    const legacyDeps = {
      publish: async () => {
        legacyPublish += 1
        const snapshot = await readRuntimeLedger(independent.target)
        legacyDuring.push({
          slot: snapshot.budget.reservations.find(entry => entry.kind === 'program')?.state ?? null,
          node: snapshot.nodes.find(node => node.id === 'deliver')?.status ?? null,
          intention: (snapshot.intentions ?? []).some(entry => entry.nodeId === 'deliver'
            && entry.actionKind === 'run-program-node'),
        })
        await new Promise(resolve => setTimeout(resolve, 30))
        return { status: 'pushed' }
      },
    }
    await Promise.all([
      independent.control.advanceLegacy({ programDeps: legacyDeps }),
      independent.control.advanceLegacy({ programDeps: legacyDeps }),
    ])
    assert.equal(legacyPublish, 1, 'concurrent advanceLegacy publishes one program action once')
    assert.deepEqual(legacyDuring, [{ slot: 'reserved', node: 'running', intention: true }],
      'legacy reservation and node attempt are persisted before the external publish starts')
    const runtimeLedger = await readRuntimeLedger(independent.target)
    assert.equal(runtimeLedger.nodes.find(node => node.id === 'deliver').status, 'succeeded')
    assert.equal(runtimeLedger.budget.reservations.find(entry => entry.kind === 'program'
      && entry.nodeId === 'deliver').state, 'consumed')
    assert.equal(runtimeLedger.intentions.find(entry => entry.nodeId === 'deliver'
      && entry.actionKind === 'run-program-node').status, 'finished')
  } finally { independent.store.close() }
  const reopenedIndependent = await openKernelStore({ root: independent.target, mode: 'independent' })
  try {
    let restartPublish = 0
    await new KernelControl(reopenedIndependent).advanceLegacy({
      programDeps: { publish: async () => { restartPublish += 1; return { status: 'pushed' } } },
    })
    assert.equal(restartPublish, 0, 'restart after completion must not publish the same action again')
    const runtimeLedger = await readRuntimeLedger(independent.target)
    assert.equal(runtimeLedger.nodes.find(node => node.id === 'deliver').status, 'succeeded')
  } finally { reopenedIndependent.close() }
  // Crash recovery: a persisted running program node with a reserved slot becomes unknown and is not replayed.
  const crashLedger = readyDeliverLedger()
  const crashRun = await migrateFiles(t, deliverWorkflowFiles(crashLedger))
  await crashRun.control.legacyTicket('seed-crash', { title: 'seed', repoId: 'web' })
  await crashRun.store.close()
  const prepared = JSON.parse(JSON.stringify(crashLedger))
  const running = prepared.nodes.find(node => node.id === 'deliver')
  running.status = 'running'
  running.attempt = 1
  const legacyCrashKey = actionKeyOf({ goalId: 'G-000001', contractRevision: 1, nodeId: 'deliver',
    iteration: Number(running.iteration ?? 0), attempt: 1, actionKind: 'run-program-node',
    inputDigest: running.inputDigest })
  prepared.budget.reservations = [{ id: `program:${legacyCrashKey}`, nodeId: 'deliver', kind: 'program',
    state: 'reserved', tokens: 0, at: AT }]
  prepared.intentions = [{ key: legacyCrashKey, nodeId: 'deliver', actionKind: 'run-program-node',
    inputDigest: running.inputDigest, params: { attempt: 1, taskRole: 'deliver' }, status: 'running',
    ticketId: null, runId: null, outputRefs: [], decisionRefs: [], createdAt: AT, updatedAt: AT }]
  await writeFile(join(crashRun.target, 'legacy/runtime/state/workflow/G-000001/state.json'),
    `${JSON.stringify(prepared, null, 2)}\n`, { mode: 0o600 })
  const crashReopened = await openKernelStore({ root: crashRun.target, mode: 'independent' })
  try {
    let legacyCrashPublish = 0
    const crashDeps = { publish: async () => { legacyCrashPublish += 1; return { status: 'pushed' } } }
    const control = new KernelControl(crashReopened)
    const result = await control.advanceLegacy({ programDeps: crashDeps })
    assert.equal(legacyCrashPublish, 0, 'restart must not replay a reserved external program action')
    assert.equal(result.goals[0].completedNodes.includes('deliver'), false)
    const runtimeLedger = await readRuntimeLedger(crashRun.target)
    const deliver = runtimeLedger.nodes.find(node => node.id === 'deliver')
    assert.equal(deliver.status, 'waiting-external')
    assert.equal(deliver.lastError.reasonI18n.code, 'workflow.program-reconcile')
    assert.equal(runtimeLedger.budget.reservations.find(entry => entry.kind === 'program').state, 'unknown')
    await control.advanceLegacy({ programDeps: crashDeps })
    assert.equal(legacyCrashPublish, 0, 'repeated advance after crash recovery stays parked')
  } finally { crashReopened.close() }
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

async function independentDispatchFixture(t, limits = {}) {
  const ledger = makeLedger({ limits })
  const migrated = await migrateFiles(t, {
    'goals.json': { version: 1, next: 2, goals: [{
      id: 'G-000001', objective: '共享结算约束', repo: 'web', state: 'active', phase: 'testing', round: 1,
      workflowRef: { template: ledger.template.id, contractRevision: 1 }, activity: [],
    }], pending: {} },
    'live-state.json': { schemaVersion: 1, cursor: 0, channelCursors: {},
      tickets: { tkt_old: { id: 'tkt_old', title: '旧工单', status: 'merged' } }, runs: [] },
    'workflow/G-000001/state.json': ledger,
  })
  const result = await migrated.control.advanceLegacy()
  const ticketId = result.goals[0]?.dispatched?.[0]?.ticketId
  assert.ok(ticketId, `expected one legacy dispatch: ${JSON.stringify(result)}`)
  return { ...migrated, ledger, ticketId, result }
}

async function patchRuntimeLiveFile(target, mutate) {
  const path = join(target, 'legacy/runtime/state/live-state.json')
  const live = JSON.parse(await readFile(path, 'utf8'))
  mutate(live)
  await writeFile(path, `${JSON.stringify(live, null, 2)}\n`, { mode: 0o600 })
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
  const independent = await independentDispatchFixture(t, limits)
  try {
    await independent.control.settleLegacyTicket(independent.ticketId,
      { status: 'closed', report: SETTLEMENT_REPORT, runId: 'run-owned' })
    await patchRuntimeLiveFile(independent.target, live => {
      live.runs = [{ id: 'run-owned', ticketId: independent.ticketId, status: 'closed',
        worker: { usage: { total_tokens: 40 } } }]
    })
    await independent.control.advanceLegacy()
    const runtimeLedger = await readRuntimeLedger(independent.target)
    reservation = reservationOfNode(runtimeLedger, 'draft-requirements')
    assert.equal(reservation.state, 'consumed')
    assert.equal(reservation.usageReported, true)
    assert.equal(reservation.tokens, 40)
    assert.equal(reservation.runId, 'run-owned')
    assert.equal(runtimeLedger.budget.tokens, 40)
    assert.equal(runtimeLedger.nodes.find(node => node.id === 'draft-requirements').status, 'succeeded')
    await independent.control.advanceLegacy()
    assert.equal((await readRuntimeLedger(independent.target)).budget.tokens, 40,
      'replaying advanceLegacy must not meter the same run twice')
  } finally { independent.store.close() }
  const reopenedIndependent = await openKernelStore({ root: independent.target, mode: 'independent' })
  try {
    await new KernelControl(reopenedIndependent).advanceLegacy()
    const runtimeLedger = await readRuntimeLedger(independent.target)
    assert.equal(runtimeLedger.budget.tokens, 40, 'restart keeps one metered run')
    assert.equal(reservationOfNode(runtimeLedger, 'draft-requirements').tokens, 40)
  } finally { reopenedIndependent.close() }

  // Ownership mismatches: foreign run/ticket/goal/node never contributes tokens and parks for reconciliation.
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

    const ownIndependent = await independentDispatchFixture(t, limits)
    try {
      const legacySpec = build(ownIndependent.ticketId)
      await ownIndependent.control.settleLegacyTicket(ownIndependent.ticketId,
        { status: 'closed', report: SETTLEMENT_REPORT, runId: legacySpec.ticketRunId })
      await patchRuntimeLiveFile(ownIndependent.target, live => {
        if (legacySpec.ticketGoal) live.tickets[ownIndependent.ticketId].goalId = legacySpec.ticketGoal
        live.runs = [JSON.parse(JSON.stringify(legacySpec.run))]
      })
      const result = await ownIndependent.control.advanceLegacy()
      const runtimeLedger = await readRuntimeLedger(ownIndependent.target)
      reservation = reservationOfNode(runtimeLedger, 'draft-requirements')
      assert.equal(runtimeLedger.budget.tokens, 0, `${name}: independent must not charge foreign usage`)
      assert.equal(reservation.state, 'unknown', `${name}: independent reservation settles unknown`)
      assert.equal(reservation.tokens, 0, `${name}: independent reservation tokens stay zero`)
      assert.equal(runtimeLedger.nodes.find(node => node.id === 'draft-requirements').status, 'waiting-external',
        `${name}: independent node waits for ownership reconciliation`)
      assert.match(String(result.goals[0].waiting ?? ''), /归属/)
      await ownIndependent.control.advanceLegacy()
      assert.equal((await readRuntimeLedger(ownIndependent.target)).budget.tokens, 0,
        `${name}: repeating advance must not charge foreign usage`)
    } finally { ownIndependent.store.close() }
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
      independent: async ({ control, target, ticketId }) => {
        await control.settleLegacyTicket(ticketId, { status: 'closed', report: SETTLEMENT_REPORT, runId: 'run-ok' })
        await patchRuntimeLiveFile(target, live => {
          live.runs = [{ id: 'run-ok', ticketId, status: 'closed', worker: { usage: { total_tokens: 11 } } }]
        })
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
      independent: async ({ control, target, ticketId }) => {
        await control.settleLegacyTicket(ticketId, { status: 'failed', error: 'timeout', runId: 'run-fail' })
        await patchRuntimeLiveFile(target, live => {
          live.runs = [{ id: 'run-fail', ticketId, status: 'failed', errorCode: 'timeout',
            worker: { usage: { total_tokens: 7 } } }]
        })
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
      independent: async ({ control, ticketId }) => {
        await control.settleLegacyTicket(ticketId, { status: 'failed', error: 'timeout' })
      },
    },
    {
      name: 'confirmed not started',
      expect: { state: 'released', usageReported: undefined, tokens: 0, agentRuns: 0, tokenBudget: 0 },
      embedded: ({ ticket }) => {
        Object.assign(ticket, { status: 'ready', stop: { mode: 'queued', confirmedAt: AT, runId: null } })
      },
      independent: async ({ store, ticketId }) => {
        await stopLegacyTicket({ store, ticketId, note: '排队取消' })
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
      independent: async ({ control, target, ticketId }) => {
        await control.settleLegacyTicket(ticketId, { status: 'failed', error: 'timeout', runId: 'run-unknown' })
        await patchRuntimeLiveFile(target, live => {
          live.runs = [{ id: 'run-unknown', ticketId, status: 'failed', errorCode: 'timeout',
            worker: { exitConfirmed: false } }]
        })
      },
    },
  ]
  const limits = { agentRuns: 1, tokens: 100 }
  for (const item of cases) {
    const embedded = await embeddedDispatchFixture(t, limits)
    item.embedded({ fixture: embedded, ticket: embedded.ticket })
    await advanceWorkflow({ engine: embedded.engine, goal: embedded.goal, store: embedded.store, deps: embedded.deps })
    const embeddedReservation = reservationOfNode(embedded.store.ensureLoaded(), 'draft-requirements')

    const independent = await independentDispatchFixture(t, limits)
    try {
      await item.independent({ ...independent, store: independent.store })
      await independent.control.advanceLegacy()
      const runtimeLedger = await readRuntimeLedger(independent.target)
      const independentReservation = reservationOfNode(runtimeLedger, 'draft-requirements')
      for (const [mode, reservation, agentRuns, tokens] of [
        ['embedded', embeddedReservation, embedded.store.ensureLoaded().budget.agentRuns,
          embedded.store.ensureLoaded().budget.tokens],
        ['independent', independentReservation, runtimeLedger.budget.agentRuns, runtimeLedger.budget.tokens],
      ]) {
        assert.equal(reservation.state, item.expect.state, `${item.name} ${mode} reservation state`)
        assert.equal(reservation.usageReported, item.expect.usageReported, `${item.name} ${mode} usageReported`)
        assert.equal(reservation.tokens, item.expect.tokens, `${item.name} ${mode} reservation tokens`)
        assert.equal(agentRuns, item.expect.agentRuns, `${item.name} ${mode} agentRuns`)
        assert.equal(tokens, item.expect.tokenBudget, `${item.name} ${mode} tokens`)
      }
    } finally { independent.store.close() }
  }
})

test('AC-LEGACY-EXECUTOR-USAGE-02 legacy-settle reported usage meters once across replay, restart, unknown exit and ownership mismatch', async t => {
  const successLimits = { tokens: 100, agentRuns: 5 }
  const success = await independentDispatchFixture(t, successLimits)
  const successTarget = success.target
  try {
    await success.control.settleLegacyTicket(success.ticketId, {
      status: 'closed', report: SETTLEMENT_REPORT, runId: 'run-settle-ok',
      usage: { input_tokens: 4, output_tokens: 7 },
    })
    const live = await readRuntimeLive(success.target)
    const run = live.runs.find(entry => entry.id === 'run-settle-ok')
    assert.equal(run.ticketId, success.ticketId)
    assert.equal(run.goalId, 'G-000001')
    assert.equal(run.nodeId, 'draft-requirements')
    assert.equal(run.status, 'closed')
    assert.deepEqual(run.worker.usage, { input_tokens: 4, output_tokens: 7 })
    await success.control.advanceLegacy()
    let ledger = await readRuntimeLedger(success.target)
    let reservation = reservationOfNode(ledger, 'draft-requirements')
    assert.equal(reservation.state, 'consumed')
    assert.equal(reservation.usageReported, true)
    assert.equal(reservation.tokens, 11)
    assert.equal(reservation.runId, 'run-settle-ok')
    assert.equal(ledger.budget.tokens, 11)
    assert.equal(ledger.nodes.find(node => node.id === 'draft-requirements').status, 'succeeded')
    await success.control.advanceLegacy()
    assert.equal((await readRuntimeLedger(success.target)).budget.tokens, 11,
      'replaying advanceLegacy must not meter reported legacy usage twice')
  } finally { success.store.close() }
  const reopened = await openKernelStore({ root: successTarget, mode: 'independent' })
  try {
    await new KernelControl(reopened).advanceLegacy()
    const ledger = await readRuntimeLedger(successTarget)
    assert.equal(ledger.budget.tokens, 11)
    assert.equal(reservationOfNode(ledger, 'draft-requirements').tokens, 11)
  } finally { reopened.close() }

  const settlementCases = [
    {
      name: 'failure with reported usage',
      outcome: { status: 'failed', error: 'timeout', runId: 'run-fail-usage', usage: { totalTokens: 7 } },
      expected: { state: 'consumed', usageReported: true, tokens: 7, tokenBudget: 7, usage: { total_tokens: 7 } },
    },
    {
      name: 'failure without reported usage',
      outcome: { status: 'failed', error: 'timeout', runId: 'run-fail-no-usage' },
      expected: { state: 'consumed', usageReported: false, tokens: 0, tokenBudget: 0, usage: undefined },
    },
  ]
  for (const item of settlementCases) {
    const fixture = await independentDispatchFixture(t, successLimits)
    try {
      await fixture.control.settleLegacyTicket(fixture.ticketId, item.outcome)
      const live = await readRuntimeLive(fixture.target)
      const run = live.runs.find(entry => entry.id === item.outcome.runId)
      assert.ok(run, `${item.name}: run created on settlement`)
      assert.equal(run.ticketId, fixture.ticketId)
      assert.equal(run.status, 'failed')
      if (item.expected.usage) assert.deepEqual(run.worker.usage, item.expected.usage)
      else assert.equal(run.worker, undefined, `${item.name}: missing usage is not coerced to zero`)
      await fixture.control.advanceLegacy()
      const ledger = await readRuntimeLedger(fixture.target)
      const reservation = reservationOfNode(ledger, 'draft-requirements')
      assert.equal(reservation.state, item.expected.state, item.name)
      assert.equal(reservation.usageReported, item.expected.usageReported, item.name)
      assert.equal(reservation.tokens, item.expected.tokens, item.name)
      assert.equal(ledger.budget.tokens, item.expected.tokenBudget, item.name)
      await fixture.control.advanceLegacy()
      assert.equal((await readRuntimeLedger(fixture.target)).budget.tokens, item.expected.tokenBudget,
        `${item.name}: replay keeps single meter`)
    } finally { fixture.store.close() }
  }

  // Exit unconfirmed keeps the budget unknown but records reported usage once; late confirmation adds only the delta.
  const unknown = await independentDispatchFixture(t, successLimits)
  try {
    await unknown.control.settleLegacyTicket(unknown.ticketId, {
      status: 'closed', report: SETTLEMENT_REPORT, runId: 'run-exit-unknown', usage: { total_tokens: 9 },
    })
    await patchRuntimeLiveFile(unknown.target, live => {
      const run = live.runs.find(entry => entry.id === 'run-exit-unknown')
      run.worker = { ...run.worker, exitConfirmed: false }
    })
    await unknown.control.advanceLegacy()
    let ledger = await readRuntimeLedger(unknown.target)
    let reservation = reservationOfNode(ledger, 'draft-requirements')
    assert.equal(reservation.state, 'unknown')
    assert.equal(reservation.usageReported, true)
    assert.equal(reservation.tokens, 9)
    assert.equal(ledger.budget.tokens, 9)
    assert.equal(ledger.budget.agentRuns, 1)
    assert.equal(ledger.nodes.find(node => node.id === 'draft-requirements').status, 'waiting-external')
    await unknown.control.advanceLegacy()
    assert.equal((await readRuntimeLedger(unknown.target)).budget.tokens, 9)
    await patchRuntimeLiveFile(unknown.target, live => {
      const run = live.runs.find(entry => entry.id === 'run-exit-unknown')
      run.worker.exitConfirmed = true
      run.status = 'closed'
    })
    await unknown.control.advanceLegacy()
    ledger = await readRuntimeLedger(unknown.target)
    reservation = reservationOfNode(ledger, 'draft-requirements')
    assert.equal(reservation.state, 'consumed')
    assert.equal(reservation.reconciledFrom, 'unknown')
    assert.equal(reservation.usageReported, true)
    assert.equal(reservation.tokens, 9)
    assert.equal(ledger.budget.tokens, 9)
    assert.equal(ledger.nodes.find(node => node.id === 'draft-requirements').status, 'succeeded')
  } finally { unknown.store.close() }

  // Missing run rows and foreign ownership never adopt reported usage and park with run-owner-mismatch.
  const mismatches = [
    {
      name: 'missing referenced run',
      settle: { status: 'closed', report: SETTLEMENT_REPORT, runId: 'run-missing-row' },
      mutate: live => { live.runs = (live.runs ?? []).filter(entry => entry.id !== 'run-missing-row') },
    },
    {
      name: 'foreign run ticket',
      settle: { status: 'closed', report: SETTLEMENT_REPORT, runId: 'run-foreign-settle',
        usage: { total_tokens: 80 } },
      mutate: live => { live.runs.find(entry => entry.id === 'run-foreign-settle').ticketId = 'tkt-other' },
    },
  ]
  for (const item of mismatches) {
    const fixture = await independentDispatchFixture(t, successLimits)
    try {
      await fixture.control.settleLegacyTicket(fixture.ticketId, item.settle)
      await patchRuntimeLiveFile(fixture.target, item.mutate)
      const result = await fixture.control.advanceLegacy()
      const ledger = await readRuntimeLedger(fixture.target)
      const reservation = reservationOfNode(ledger, 'draft-requirements')
      assert.equal(reservation.state, 'unknown', item.name)
      assert.equal(reservation.usageReported, false, item.name)
      assert.equal(reservation.tokens, 0, item.name)
      assert.equal(ledger.budget.tokens, 0, `${item.name}: foreign or missing usage is not adopted`)
      assert.equal(ledger.budget.agentRuns, 1, item.name)
      const node = ledger.nodes.find(entry => entry.id === 'draft-requirements')
      assert.equal(node.status, 'waiting-external', item.name)
      assert.equal(node.lastError?.code, 'run-owner-mismatch', item.name)
      assert.match(String(result.goals[0].waiting ?? ''), /归属/)
      await fixture.control.advanceLegacy()
      assert.equal((await readRuntimeLedger(fixture.target)).budget.tokens, 0,
        `${item.name}: replay keeps external usage rejected`)
    } finally { fixture.store.close() }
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
  const independent = await migrateFiles(t, deliverWorkflowFiles(readyDeliverLedger()))
  try {
    let legacyPublish = 0
    const legacyDeps = { publish: async () => { legacyPublish += 1; throw new Error('远端拒绝') } }
    await independent.control.advanceLegacy({ programDeps: legacyDeps })
    await independent.control.advanceLegacy({ programDeps: legacyDeps })
    assert.equal(legacyPublish, 1, 'legacy publish exception parks instead of retrying')
    let runtimeLedger = await readRuntimeLedger(independent.target)
    deliver = runtimeLedger.nodes.find(node => node.id === 'deliver')
    assert.equal(deliver.status, 'waiting-external')
    assert.equal(deliver.lastError.code, 'publish-failed')
    assert.equal(runtimeLedger.budget.reservations.find(entry => entry.nodeId === 'deliver'
      && entry.kind === 'program').state, 'consumed')
  } finally { independent.store.close() }
  const reopenedIndependent = await openKernelStore({ root: independent.target, mode: 'independent' })
  try {
    let replayPublish = 0
    await new KernelControl(reopenedIndependent).advanceLegacy({
      programDeps: { publish: async () => { replayPublish += 1; throw new Error('must not publish') } },
    })
    assert.equal(replayPublish, 0, 'legacy restart must not replay a failed publish')
  } finally { reopenedIndependent.close() }

  // Independent legacy executor exception: start/exit is unknown, the reservation stays occupied as unknown and repeats
  // or restart never invoke the executor again.
  const botLedger = makeLedger({ limits: { agentRuns: 1, tokens: 100 } })
  const botRun = await migrateFiles(t, {
    'goals.json': { version: 1, next: 2, goals: [{
      id: 'G-000001', objective: '异常结算', repo: 'web', state: 'active', phase: 'testing', round: 1,
      workflowRef: { template: botLedger.template.id, contractRevision: 1 }, activity: [],
    }], pending: {} },
    'live-state.json': { schemaVersion: 1, cursor: 0, channelCursors: {}, tickets: {}, runs: [] },
    'workflow/G-000001/state.json': botLedger,
  })
  try {
    let calls = 0
    await botRun.control.advanceLegacy({
      execute: async () => { calls += 1; throw new Error('executor crashed') },
    })
    assert.equal(calls, 1)
    const runtimeLedger = await readRuntimeLedger(botRun.target)
    const node = runtimeLedger.nodes.find(entry => entry.id === 'draft-requirements')
    assert.equal(node.status, 'waiting-external')
    assert.equal(node.lastError.code, 'legacy-executor-unconfirmed')
    const reservation = reservationOfNode(runtimeLedger, 'draft-requirements')
    assert.equal(reservation.state, 'unknown')
    assert.equal(reservation.tokens, 0)
    assert.equal(runtimeLedger.budget.agentRuns, 1)
    await botRun.control.advanceLegacy({
      execute: async () => { calls += 1; return { status: 'succeeded', report: 'must not rerun' } },
    })
    assert.equal(calls, 1, 'executor exception must not retry on the next advance')
  } finally { botRun.store.close() }
  const reopenedBot = await openKernelStore({ root: botRun.target, mode: 'independent' })
  try {
    let restartCalls = 0
    await new KernelControl(reopenedBot).advanceLegacy({
      execute: async () => { restartCalls += 1; return { status: 'succeeded', report: 'must not rerun' } },
    })
    assert.equal(restartCalls, 0, 'executor exception must not retry after restart')
    const runtimeLedger = await readRuntimeLedger(botRun.target)
    assert.equal(reservationOfNode(runtimeLedger, 'draft-requirements').state, 'unknown')
  } finally { reopenedBot.close() }
})

// ---------------------------------------------------------------------------
// 9. Unconfirmed Run exit blocks node success, successor progress and replay.
// ---------------------------------------------------------------------------

test('shared exit confirmation: unconfirmed run exit blocks node success, successors and budget release', async t => {
  const limits = { agentRuns: 3, tokens: 100 }
  // Normal confirmed completion still succeeds and advances the successor in both modes.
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
    const independent = await independentDispatchFixture(t, limits)
    try {
      await independent.control.settleLegacyTicket(independent.ticketId,
        { status: 'closed', report: SETTLEMENT_REPORT, runId: 'run-ok' })
      await patchRuntimeLiveFile(independent.target, live => {
        live.runs = [{ id: 'run-ok', ticketId: independent.ticketId, status: 'closed',
          worker: { exitConfirmed: true, usage: { total_tokens: 10 } } }]
      })
      await independent.control.advanceLegacy()
      const ledger = await readRuntimeLedger(independent.target)
      assert.equal(ledger.nodes.find(node => node.id === 'draft-requirements').status, 'succeeded')
      assert.equal(ledger.nodes.find(node => node.id === 'confirm-contract').status, 'waiting-human')
      const reservation = reservationOfNode(ledger, 'draft-requirements')
      assert.equal(reservation.state, 'consumed')
      assert.equal(reservation.tokens, 10)
      assert.equal(ledger.budget.tokens, 10)
    } finally { independent.store.close() }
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
  const independent = await independentDispatchFixture(t, limits)
  try {
    await independent.control.settleLegacyTicket(independent.ticketId,
      { status: 'closed', report: SETTLEMENT_REPORT, runId: 'run-unconfirmed' })
    await patchRuntimeLiveFile(independent.target, live => {
      live.runs = [{ id: 'run-unconfirmed', ticketId: independent.ticketId, status: 'closed',
        exitConfirmed: false, worker: { usage: { total_tokens: 30 } } }]
    })
    await independent.control.advanceLegacy()
    let ledger = await readRuntimeLedger(independent.target)
    node = ledger.nodes.find(entry => entry.id === 'draft-requirements')
    assert.equal(node.status, 'waiting-external')
    assert.equal(node.lastError.code, 'run-interrupted')
    assert.match(node.lastError.reason, /退出未确认/)
    assert.equal(ledger.nodes.find(entry => entry.id === 'confirm-contract').status, 'pending',
      'independent successor must not advance while exit is unconfirmed')
    assert.equal(Object.keys((await readRuntimeLive(independent.target)).tickets).length, 2,
      'independent must not replay a new attempt ticket')
    reservation = reservationOfNode(ledger, 'draft-requirements')
    assert.equal(reservation.state, 'unknown')
    assert.equal(reservation.tokens, 30)
    assert.equal(ledger.budget.agentRuns, 1)
    assert.equal(ledger.budget.tokens, 30)
    await independent.control.advanceLegacy()
    ledger = await readRuntimeLedger(independent.target)
    assert.equal(ledger.nodes.find(entry => entry.id === 'draft-requirements').status, 'waiting-external')
    assert.equal(reservationOfNode(ledger, 'draft-requirements').state, 'unknown')
    assert.equal(ledger.budget.tokens, 30, 'repeating advanceLegacy must not charge the unconfirmed run twice')
    assert.equal(Object.keys((await readRuntimeLive(independent.target)).tickets).length, 2)
  } finally { independent.store.close() }
})

// ---------------------------------------------------------------------------
// 10. Late exit confirmation recovers safely across restart and is idempotent.
// ---------------------------------------------------------------------------

test('shared exit confirmation: late confirmation after restart safely recovers once in both modes', async t => {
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
  const independent = await independentDispatchFixture(t, limits)
  try {
    await independent.control.settleLegacyTicket(independent.ticketId,
      { status: 'closed', report: SETTLEMENT_REPORT, runId: 'run-late' })
    await patchRuntimeLiveFile(independent.target, live => {
      live.runs = [{ id: 'run-late', ticketId: independent.ticketId, status: 'closed',
        exitConfirmed: false, worker: { usage: { total_tokens: 30 } } }]
    })
    await independent.control.advanceLegacy()
    let ledger = await readRuntimeLedger(independent.target)
    assert.equal(ledger.nodes.find(node => node.id === 'draft-requirements').status, 'waiting-external')
    assert.equal(reservationOfNode(ledger, 'draft-requirements').state, 'unknown')
  } finally { independent.store.close() }
  const reopenedIndependent = await openKernelStore({ root: independent.target, mode: 'independent' })
  try {
    const control = new KernelControl(reopenedIndependent)
    // Restart while still unconfirmed: parked state persists, no replay or successor advancement.
    await control.advanceLegacy()
    let ledger = await readRuntimeLedger(independent.target)
    assert.equal(ledger.nodes.find(node => node.id === 'draft-requirements').status, 'waiting-external')
    assert.equal(ledger.nodes.find(node => node.id === 'confirm-contract').status, 'pending')
    assert.equal(reservationOfNode(ledger, 'draft-requirements').state, 'unknown')
    assert.equal(ledger.budget.tokens, 30)
    assert.equal(Object.keys((await readRuntimeLive(independent.target)).tickets).length, 2)
    // Late confirmation recovers the same attempt once, settles budget and advances the successor.
    await patchRuntimeLiveFile(independent.target, live => { delete live.runs[0].exitConfirmed })
    await control.advanceLegacy()
    assert.equal((await readRuntimeLedger(independent.target)).nodes[0].status, 'waiting-external')
    await patchRuntimeLiveFile(independent.target, live => {
      live.runs = live.runs.map(run => run.id === 'run-late'
        ? { ...run, exitConfirmed: true, worker: { ...run.worker, exitConfirmed: true, usage: { total_tokens: 45 } } } : run)
    })
    await control.advanceLegacy()
    ledger = await readRuntimeLedger(independent.target)
    assert.equal(ledger.nodes.find(node => node.id === 'draft-requirements').status, 'succeeded')
    assert.equal(ledger.nodes.find(node => node.id === 'confirm-contract').status, 'waiting-human')
    const reservation = reservationOfNode(ledger, 'draft-requirements')
    assert.equal(reservation.state, 'consumed')
    assert.equal(reservation.reconciledFrom, 'unknown')
    assert.equal(reservation.tokens, 45)
    assert.equal(ledger.budget.tokens, 45, 'late confirmation must not charge the same usage twice')
    await control.advanceLegacy()
    ledger = await readRuntimeLedger(independent.target)
    assert.equal(reservationOfNode(ledger, 'draft-requirements').state, 'consumed')
    assert.equal(ledger.budget.tokens, 45)
    assert.equal(Object.keys((await readRuntimeLive(independent.target)).tickets).length, 2,
      'late confirmation must not create a new attempt ticket')
  } finally { reopenedIndependent.close() }
  const recoveredIndependent = await openKernelStore({ root: independent.target, mode: 'independent' })
  try {
    await new KernelControl(recoveredIndependent).advanceLegacy()
    const ledger = await readRuntimeLedger(independent.target)
    assert.equal(reservationOfNode(ledger, 'draft-requirements').state, 'consumed')
    assert.equal(ledger.budget.tokens, 45)
    assert.equal(ledger.nodes.find(node => node.id === 'draft-requirements').status, 'succeeded')
  } finally { recoveredIndependent.close() }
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
  // Independent: the shared pure constraint settles the runtime ledger the same way.
  {
    const independent = await independentDispatchFixture(t, limits)
    try {
      await independent.control.settleLegacyTicket(independent.ticketId,
        { status: 'closed', report: SETTLEMENT_REPORT, runId: 'run-legacy-rel' })
      await patchRuntimeLiveFile(independent.target, live => {
        live.runs = [{ id: 'run-legacy-rel', ticketId: independent.ticketId, status: 'closed',
          exitConfirmed: false, worker: { usage: { total_tokens: 30 } } }]
      })
      await independent.control.advanceLegacy()
      let ledger = await readRuntimeLedger(independent.target)
      assert.equal(ledger.nodes.find(entry => entry.id === 'draft-requirements').status, 'waiting-external')
      const reservation = reservationOfNode(ledger, 'draft-requirements')
      assert.equal(reservation.state, 'unknown')
      assert.equal(ledger.budget.agentRuns, 1)
      assert.equal(ledger.budget.tokens, 30)
      const outcome = reconcileAttemptInState(ledger, { id: reservation.id, outcome: 'released',
        decisionRef: 'dec-legacy-rel', actor: operator, reason: '确认未启动', now: '2026-01-02T00:00:00.000Z' })
      assert.equal(outcome.ok, true)
      assert.equal(ledger.nodes.find(entry => entry.id === 'draft-requirements').status, 'pending')
      assert.equal(ledger.budget.agentRuns, 0)
      assert.equal(ledger.budget.tokens, 0)
      await writeRuntimeLedger(independent.target, ledger)
      const ticketsBefore = Object.keys((await readRuntimeLive(independent.target)).tickets).length
      await independent.control.advanceLegacy()
      ledger = await readRuntimeLedger(independent.target)
      assert.equal(Object.keys((await readRuntimeLive(independent.target)).tickets).length, ticketsBefore + 1)
      const reworked = ledger.nodes.find(entry => entry.id === 'draft-requirements')
      assert.equal(reworked.attempt, 2)
      assert.equal(reworked.status, 'dispatching')
      assert.equal(ledger.budget.agentRuns, 1)
    } finally { independent.store.close() }
  }
  {
    const independent = await independentDispatchFixture(t, limits)
    try {
      await independent.control.settleLegacyTicket(independent.ticketId,
        { status: 'closed', report: SETTLEMENT_REPORT, runId: 'run-legacy-con' })
      await patchRuntimeLiveFile(independent.target, live => {
        live.runs = [{ id: 'run-legacy-con', ticketId: independent.ticketId, status: 'closed',
          exitConfirmed: false, worker: { usage: { total_tokens: 30 } } }]
      })
      await independent.control.advanceLegacy()
      let ledger = await readRuntimeLedger(independent.target)
      const reservation = reservationOfNode(ledger, 'draft-requirements')
      assert.equal(reservation.state, 'unknown')
      const outcome = reconcileAttemptInState(ledger, { id: reservation.id, outcome: 'consumed',
        decisionRef: 'dec-legacy-con', actor: operator, reason: '确认已退出', now: '2026-01-02T00:00:00.000Z' })
      assert.equal(outcome.ok, true)
      assert.equal(ledger.nodes.find(entry => entry.id === 'draft-requirements').status, 'pending')
      assert.equal(ledger.budget.agentRuns, 1)
      assert.equal(ledger.budget.tokens, 30)
      await writeRuntimeLedger(independent.target, ledger)
      const ticketsBefore = Object.keys((await readRuntimeLive(independent.target)).tickets).length
      await independent.control.advanceLegacy()
      ledger = await readRuntimeLedger(independent.target)
      assert.equal(Object.keys((await readRuntimeLive(independent.target)).tickets).length, ticketsBefore,
        'legacy consumed run must not auto-replay')
      const parked = ledger.nodes.find(entry => entry.id === 'draft-requirements')
      assert.equal(parked.status, 'waiting-external')
      assert.equal(parked.lastError.code, 'run-interrupted')
      assert.equal(ledger.budget.agentRuns, 1)
      assert.equal(ledger.budget.tokens, 30)
    } finally { independent.store.close() }
    const reopened = await openKernelStore({ root: independent.target, mode: 'independent' })
    try {
      const ticketsBefore = Object.keys((await readRuntimeLive(independent.target)).tickets).length
      await new KernelControl(reopened).advanceLegacy()
      const ledger = await readRuntimeLedger(independent.target)
      assert.equal(Object.keys((await readRuntimeLive(independent.target)).tickets).length, ticketsBefore)
      assert.equal(reservationOfNode(ledger, 'draft-requirements').state, 'consumed')
      assert.equal(ledger.budget.tokens, 30)
      assert.equal(ledger.nodes.find(entry => entry.id === 'draft-requirements').status, 'waiting-external')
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
    const independent = await independentDispatchFixture(t, limits)
    try {
      await independent.control.settleLegacyTicket(independent.ticketId,
        { status: 'closed', report: SETTLEMENT_REPORT, runId: 'run-once-legacy' })
      await patchRuntimeLiveFile(independent.target, live => {
        live.runs = [{ id: 'run-once-legacy', ticketId: independent.ticketId, status: 'closed',
          exitConfirmed: false, worker: { usage: { total_tokens: 30 } } }]
      })
      await independent.control.advanceLegacy()
      let ledger = await readRuntimeLedger(independent.target)
      const reservation = reservationOfNode(ledger, 'draft-requirements')
      assert.equal(reservation.state, 'unknown')
      const outcome = reconcileAttemptInState(ledger, { id: reservation.id, outcome: 'consumed',
        decisionRef: 'dec-legacy-once', actor: operator, reason: '确认已退出', now: '2026-01-02T00:00:00.000Z' })
      assert.equal(outcome.ok, true)
      await writeRuntimeLedger(independent.target, ledger)
      await independent.control.advanceLegacy()
      ledger = await readRuntimeLedger(independent.target)
      const parked = ledger.nodes.find(entry => entry.id === 'draft-requirements')
      assert.equal(parked.status, 'waiting-external')
      assert.equal(parked.runReconcilePending ?? null, null, 'the legacy one-shot pending marker is consumed')
      const runtimeGoals = JSON.parse(await readFile(join(independent.target, 'legacy/runtime/state/goals.json'), 'utf8'))
      const runtimeGoal = runtimeGoals.goals.find(goal => goal.id === 'G-000001')
      const retryLedger = await readRuntimeLedger(independent.target)
      const retrySnapshot = await legacyRetrySnapshot(join(independent.target, 'legacy/runtime/state'),
        runtimeGoal, retryLedger, 'draft-requirements')
      const retried = await legacyGoalAction({ store: independent.store, goalId: 'G-000001',
        action: 'workflow.retry', payload: { nodeId: 'draft-requirements', expectedRevision: 1, expectedTarget: '',
          expectedRetrySnapshot: retrySnapshot, requestId: 'legacy-retry-consumed-1' } })
      assert.equal(retried.ok, true)
      const ticketsBefore = Object.keys((await readRuntimeLive(independent.target)).tickets).length
      await independent.control.advanceLegacy()
      ledger = await readRuntimeLedger(independent.target)
      assert.equal(Object.keys((await readRuntimeLive(independent.target)).tickets).length, ticketsBefore + 1,
        'legacy explicit retry after consumed reconciliation starts a fresh attempt')
      const reworked = ledger.nodes.find(entry => entry.id === 'draft-requirements')
      assert.equal(reworked.attempt, 2)
      assert.equal(reworked.status, 'dispatching')
    } finally { independent.store.close() }
  }
})
