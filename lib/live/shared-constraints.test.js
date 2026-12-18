/**
 * Shared business-constraint regressions across the embedded Engine workflow path and the independent kernel
 * compatibility path. Each scenario drives the same ledger shape and assertions through both implementations:
 * normal success, refusal, restart/reload persistence and idempotent replay.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openKernelStore } from '../orchestration/store.js'
import { KernelControl } from '../orchestration/service.js'
import { goalAccessStatus } from './goal-access.js'
import { WorkflowStore } from './workflow-store.js'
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

function makeLedger({ templateId = 'change', templateVersion = 2, contract = CONTRACT, limits = {},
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
  if (coordination) await coordination.load()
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

async function readRuntimeLive(target) {
  return JSON.parse(await readFile(join(target, 'legacy/runtime/state/live-state.json'), 'utf8'))
}

test('shared budget: agentRuns=0 and tokens=0 block dispatch in embedded and independent workflows', async t => {
  const cases = [
    { limits: { agentRuns: 0, tokens: 0 }, limit: 'agentRuns' },
    { limits: { tokens: 0 }, limit: 'tokens' },
    { limits: {}, reservations: [{ id: 'prior-unreported', kind: 'worker', state: 'consumed', tokens: 0,
      at: AT, settledAt: AT, usageReported: false }], limit: 'tokens' },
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
  JSON.stringify({ problems: ['根因'], options: ['方案 A', '方案 B'], evidenceRefs: ['report.md'] }),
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
  return makeLedger({ templateId: 'investigate-change', templateVersion: 1, prepare: nodes => {
    const draft = nodes.find(node => node.id === 'draft-requirements')
    draft.status = 'succeeded'; draft.outputDigest = 'draft-digest'
    const investigate = nodes.find(node => node.id === 'investigate')
    investigate.status = 'dispatching'; investigate.ticketId = 'TK-INV'; investigate.attempt = 1; investigate.iteration = 1
    if (prepareExtra) prepareExtra(nodes)
  } })
}

async function embeddedHandoffFixture(t, coordinationText) {
  const ledger = investigateLedger()
  const ticket = { id: 'TK-INV', status: 'closed', links: { report: { text: INVESTIGATE_REPORT } },
    workflow: { goalId: 'G-000001', nodeId: 'investigate' } }
  return embeddedFixture(t, { ledger, goalId: 'G-000001', goal: { id: 'G-000001', mode: 'delivery' },
    tickets: { 'TK-INV': ticket }, coordinationText })
}

async function independentHandoffFixture(t, coordinationText) {
  const ledger = investigateLedger()
  return migrateFiles(t, {
    'live-state.json': { schemaVersion: 1, cursor: 0, channelCursors: {},
      tickets: { 'TK-INV': { id: 'TK-INV', status: 'closed', links: { report: { text: INVESTIGATE_REPORT } },
        workflow: { goalId: 'G-000001', nodeId: 'investigate' } } }, runs: [] },
    'goals.json': { version: 1, next: 2, goals: [{
      id: 'G-000001', objective: '父节点交接', repo: 'web', state: 'active', phase: 'testing', round: 1,
      workflowRef: { template: 'investigate-change', contractRevision: 1 }, activity: [],
    }], pending: {} },
    'workflow/G-000001/state.json': ledger,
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
    assert.equal(node.status, 'succeeded')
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
      for (const id of ['draft-requirements', 'confirm-contract', 'implement', 'gates', 'review', 'validate-acs']) {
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
      templateId: 'change', templateVersion: 2,
      contract: { ...CONTRACT, target: 'a'.repeat(40), confirmedAt: AT },
      prepare: nodes => {
        for (const id of ['draft-requirements', 'confirm-contract', 'implement', 'gates', 'review', 'validate-acs']) {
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
