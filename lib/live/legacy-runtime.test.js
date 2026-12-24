import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { openKernelStore } from '../orchestration/store.js'
import { KernelControl } from '../orchestration/service.js'
import { legacyTicketIdOf } from '../orchestration/legacy-compat.js'
import { acceptLegacyTicket, legacyNodeOutcome, legacyWorkflowTicketIdOf } from '../orchestration/legacy-runtime.js'
import { actionKeyOf, instantiateNodes, nodeInputDigestOf, templateOf } from './workflow.js'

const isCode = code => error => error?.code === code
const cli = fileURLToPath(new URL('../../scripts/kernel-control.mjs', import.meta.url))
const AT = '2026-01-01T00:00:00.000Z'
const TICKET_INPUT = { title: '旧工单恢复', body: '内核兼容入口派发', repoId: 'web' }

function syncInputDigests(ledger) {
  const nodes = ledger.nodes
  const byId = new Map(nodes.map(node => [String(node.id), node]))
  for (const node of nodes) {
    const upstream = (Array.isArray(node.dependsOn) ? node.dependsOn : [])
      .map(id => byId.get(String(id))).filter(Boolean)
      .map(entry => ({ id: entry.id, digest: entry.outputDigest ?? '' }))
    node.inputDigest = nodeInputDigestOf({
      contractRevision: Number(ledger.contract?.contractRevision ?? ledger.revision ?? 0),
      specDigest: ledger.contract?.specDigest, methodDigest: ledger.contract?.methodDigest,
      risk: ledger.contract?.risk, target: node.bindsTarget ? ledger.contract?.target : '', node, upstream,
    })
  }
  return ledger
}

function makeLedger(templateId, version, options = {}) {
  const template = templateOf(templateId, version)
  const nodes = instantiateNodes(template, AT)
  if (typeof options.prepare === 'function') options.prepare(nodes, template)
  const ledger = {
    schemaVersion: 1, goalId: 'G-000001', revision: 1, status: 'active',
    template: { id: template.id, version: template.version, digest: template.digest },
    contract: { contractRevision: 1, specDigest: 'spec-1', methodDigest: '', risk: '', target: '' },
    nodes,
    budget: { iterations: 0, agentRuns: 0, tokens: 0, stops: 0, tickets: 0, limits: options.limits ?? {}, reservations: [] },
    intentions: [], waits: [], waitTotals: { count: 0, ms: 0 }, findings: [], recordRefs: [], owner: null,
    createdAt: AT, updatedAt: AT,
  }
  return syncInputDigests(ledger)
}

async function legacySource(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'legacy-runtime-source-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const write = async (rel, value) => {
    const path = join(root, rel)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  }
  const live = {
    enabled: false, paused: false,
    repos: [{ id: 'web', name: 'Web', baseBranch: 'dev', gitlab: { targetBranch: 'dev' } }],
    octo: { watchChatIds: ['chat-1'] },
    executor: { enabled: false, autoRun: false },
    ...(options.live ?? {}),
  }
  const templateId = options.templateId ?? 'investigate-change'
  const ledger = options.ledger ?? makeLedger(templateId, options.templateVersion ?? undefined, { prepare: options.prepare })
  const files = {
    'live.json': live,
    'live-state.json': { schemaVersion: 1, cursor: 1, channelCursors: {}, tickets: {
      tkt_old: { id: 'tkt_old', title: '旧工单', status: 'merged' },
    }, runs: [] },
    'goals.json': { version: 1, next: 2, goals: [{
      id: 'G-000001', objective: '旧目标推进', repo: 'web', state: 'active', phase: 'testing', round: 1,
      workflowRef: { template: templateId, contractRevision: 1 }, activity: [],
    }], pending: {} },
    'workflow/G-000001/state.json': ledger,
    ...(options.files ?? {}),
  }
  for (const [rel, value] of Object.entries(files)) await write(rel, value)
  return { root, write }
}

async function kernelTarget(t) {
  const root = await mkdtemp(join(tmpdir(), 'kernel-runtime-target-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function legacyGoalSource(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'legacy-goal-source-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const goals = options.goals ?? [{
    id: 'G-000001', objective: '旧收敛目标', repo: 'web', state: 'active', phase: 'testing', mode: 'loop', round: 1,
    maxRounds: options.maxRounds ?? 3, maxTickets: options.maxTickets ?? 3,
    policy: { mode: 'loop', maxRounds: options.maxRounds ?? 3, maxTickets: options.maxTickets ?? 3,
      budgetTokens: options.budgetTokens ?? null },
    specs: { path: 'docs/specs/use-cases/x.md', digest: 'digest-1',
      acCount: (options.acIds ?? ['AC-1', 'AC-2']).length, acIds: options.acIds ?? ['AC-1', 'AC-2'] },
    doneWhen: [
      { id: 'uat_deployed_ok', label: 'UAT 部署成功', state: 'waiting' },
      { id: 'all_acs_verified', label: '范围内 AC 全部有通过证据', state: 'waiting' },
    ],
    acResults: options.acResults ?? {}, issues: [], activity: [],
  }]
  const repo = { id: 'web', name: 'Web', baseBranch: 'dev', gitlab: { targetBranch: 'dev' },
    ...(options.acceptance ? { acceptance: options.acceptance } : {}) }
  await writeFile(join(root, 'live.json'), `${JSON.stringify({ enabled: false, paused: false, repos: [repo],
    octo: { watchChatIds: [] } }, null, 2)}\n`, { mode: 0o600 })
  await writeFile(join(root, 'live-state.json'), `${JSON.stringify({ schemaVersion: 1, cursor: 0, channelCursors: {},
    tickets: options.tickets ?? {}, runs: options.runs ?? [] }, null, 2)}\n`, { mode: 0o600 })
  await writeFile(join(root, 'goals.json'), `${JSON.stringify({ version: 1, next: goals.length + 1, goals,
    pending: {} }, null, 2)}\n`, { mode: 0o600 })
  return { root }
}

/** Simulate the old executor reporting a completed Run with zero model usage so the next worker attempt can start. */
async function recordRuntimeUsage(target, ticketId, tokens = 0) {
  const path = join(target, 'legacy/runtime/state/live-state.json')
  const live = JSON.parse(await readFile(path, 'utf8'))
  const runId = `run_${ticketId}`
  live.runs = [...(Array.isArray(live.runs) ? live.runs : []),
    { id: runId, ticketId, status: 'succeeded', worker: { usage: { total_tokens: tokens } } }]
  if (live.tickets?.[ticketId]) live.tickets[ticketId].runId = runId
  await writeFile(path, `${JSON.stringify(live, null, 2)}\n`, { mode: 0o600 })
}

async function patchRuntimeFile(path, mutate) {
  const value = JSON.parse(await readFile(path, 'utf8'))
  mutate(value)
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

async function migrated(t, options = {}) {
  const source = options.source ?? await legacySource(t, options)
  const target = options.target ?? await kernelTarget(t)
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  const control = new KernelControl(store)
  const result = await control.migrateLegacy(source.root)
  assert.equal(result.ok, true)
  return { source, target, store, control }
}

test('A0-A kernel legacy runtime seeds a private working copy once and dispatches deterministic tickets', async t => {
  const { source, target, store, control } = await migrated(t)
  try {
    const before = await readFile(join(source.root, 'live-state.json'))
    const snapshotBefore = await readFile(join(target, 'legacy/state/live-state.json'))
    assert.equal(existsSync(join(target, 'legacy/runtime')), false)
    assert.equal((await control.legacyState()).source, 'snapshot')

    const dispatched = await control.legacyTicket('act-1', TICKET_INPUT)
    assert.equal(dispatched.ok, true)
    assert.equal(dispatched.action.state, 'completed')
    assert.equal(dispatched.ticketId, legacyTicketIdOf('act-1', TICKET_INPUT))
    assert.equal(dispatched.ticket.status, 'queued')
    const view = await control.legacyState()
    assert.equal(view.source, 'runtime')
    const runtimeTicket = view.tickets.find(ticket => ticket.id === dispatched.ticketId)
    assert.equal(runtimeTicket.status, 'queued')
    assert.equal(runtimeTicket.title, TICKET_INPUT.title)
    const runtimeLive = JSON.parse(await readFile(join(target, 'legacy/runtime/state/live-state.json'), 'utf8'))
    assert.equal(runtimeLive.tickets[dispatched.ticketId].origin.actionId, 'act-1')
    assert.equal(runtimeLive.tickets[dispatched.ticketId].routeSelection.deliverable, 'change')
    assert.deepEqual(runtimeLive.ticketOrder.at(-1), dispatched.ticketId)
    const marker = JSON.parse(await readFile(join(target, 'legacy/runtime/runtime.json'), 'utf8'))
    assert.equal(marker.schema, 'kernel-legacy-runtime.v1')
    assert.equal(marker.snapshotDigest, control.migration().snapshotDigest)
    assert.equal((await stat(join(target, 'legacy/runtime/state'))).mode & 0o077, 0)
    assert.equal((await stat(join(target, 'legacy/runtime/state/live-state.json'))).mode & 0o077, 0)
    // The snapshot stays immutable evidence and the old source is never touched.
    assert.deepEqual(await readFile(join(target, 'legacy/state/live-state.json')), snapshotBefore)
    assert.deepEqual(await readFile(join(source.root, 'live-state.json')), before)
    assert.equal((await control.verifyMigration()).ok, true)
    // The deterministic ticket already exists in the runtime: a replay adopts it without a second ticket.
    const replay = await control.legacyTicket('act-1', TICKET_INPUT)
    assert.equal(replay.existing, true)
    assert.equal(replay.ticketId, dispatched.ticketId)
    const count = Object.keys(JSON.parse(await readFile(
      join(target, 'legacy/runtime/state/live-state.json'), 'utf8')).tickets).length
    assert.equal(count, 2)
    // Runtime facts also block rollback.
    assert.throws(() => control.rollbackMigration('有运行时副本后回滚'), isCode('KERNEL_ROLLBACK_BLOCKED'))
  } finally { store.close() }
  // A tampered private mode on the runtime copy is rejected when the kernel store is reopened.
  await chmod(join(target, 'legacy/runtime'), 0o777)
  await assert.rejects(() => openKernelStore({ root: target, mode: 'independent' }), isCode('KERNEL_FILE_UNSAFE'))
})

test('A0-A kernel legacy ticket recovery reconciles against tickets written in the runtime copy', async t => {
  const { store, control } = await migrated(t)
  try {
    const dispatched = await control.legacyTicket('act-recover', TICKET_INPUT)
    assert.equal(dispatched.action.state, 'completed')
    // Simulate an interrupted settlement whose action row reverted to unknown/planned while the runtime ticket exists.
    store.transaction(q => {
      q.run("UPDATE kernel_legacy_actions SET state = 'unknown', owner_epoch = 0 WHERE action_id = 'act-recover'")
      q.run(`INSERT INTO kernel_legacy_actions (action_id, action_kind, ticket_id, request_digest, request_json, state,
        owner_epoch, created_at) VALUES ('act-missing', 'legacy-ticket', 'tkt_missing', 'sha256:x', '{}', 'planned', 0, ?)`, AT)
    })
    const reconciled = await control.reconcileLegacy()
    assert.equal(reconciled.ok, false)
    assert.deepEqual(reconciled.reconciled.map(item => item.actionId), ['act-recover'])
    assert.equal(reconciled.reconciled[0].ticketId, dispatched.ticketId)
    assert.deepEqual(reconciled.unresolved, [{ actionId: 'act-missing', ticketId: 'tkt_missing', state: 'unknown' }])
    const states = new Map(control.legacyActions().actions.map(item => [item.actionId, item.state]))
    assert.equal(states.get('act-recover'), 'completed')
    assert.equal(states.get('act-missing'), 'unknown')
  } finally { store.close() }
})

test('A0-A legacy workflow advance dispatches one deterministic ticket at a time and settles from reported results', async t => {
  const { store, control } = await migrated(t)
  try {
    const first = await control.advanceLegacy()
    assert.equal(first.ok, true)
    assert.equal(first.paused, false)
    assert.equal(first.goals.length, 1)
    const goal = first.goals[0]
    assert.equal(goal.goalId, 'G-000001')
    assert.equal(goal.dispatched.length, 1)
    assert.equal(goal.dispatched[0].nodeId, 'draft-requirements')
    assert.equal(goal.dispatched[0].attempt, 1)
    assert.match(goal.dispatched[0].ticketId, /^tkt_[0-9a-f]{16}$/)
    assert.equal(goal.dispatched[0].ticketId, legacyWorkflowTicketIdOf(goal.dispatched[0].actionKey))
    assert.match(goal.waiting, /queued/)
    const ticketId = goal.dispatched[0].ticketId
    const runtimeView = await control.legacyState()
    assert.equal(runtimeView.source, 'runtime')
    assert.equal(runtimeView.counts.tickets, 2)
    assert.equal(runtimeView.workflows[0].nodes.find(node => node.id === 'draft-requirements').status, 'dispatching')
    // A second advance without a finished ticket does not dispatch another attempt or a second ticket.
    const again = await control.advanceLegacy()
    assert.equal(again.goals[0].dispatched.length, 0)
    assert.equal(again.goals[0].waitingNodeId, 'draft-requirements')
    assert.match(again.goals[0].waiting, /处理中/)
    assert.equal((await control.legacyState()).counts.tickets, 2)

    await assert.rejects(() => control.settleLegacyTicket(ticketId, null), isCode('KERNEL_LEGACY_TICKET_INVALID'))
    for (const bad of [{}, { status: 'mystery' }, { status: 'succeeded', report: 5 }, { status: 'succeeded', extra: 1 },
      { status: 'succeeded', candidate: { commit: '' } }, { status: 'succeeded', candidate: { commit: 'c', x: 1 } }]) {
      await assert.rejects(() => control.settleLegacyTicket(ticketId, bad), isCode('KERNEL_LEGACY_TICKET_INVALID'))
    }
    await assert.rejects(() => control.settleLegacyTicket('tkt_nope', { status: 'succeeded' }),
      isCode('KERNEL_LEGACY_TICKET_UNKNOWN'))
    const settled = await control.settleLegacyTicket(ticketId, { status: 'succeeded', report: '调研报告正文' })
    assert.equal(settled.ok, true)
    assert.equal(settled.ticket.status, 'succeeded')
    assert.equal(settled.ticket.links.report.text, '调研报告正文')
    const repeated = await control.settleLegacyTicket(ticketId, { status: 'succeeded', report: '调研报告正文' })
    assert.equal(repeated.unchanged, true)
    await assert.rejects(() => control.settleLegacyTicket(ticketId, { status: 'failed', error: '改判' }),
      isCode('KERNEL_LEGACY_TICKET_CONFLICT'))
    await assert.rejects(() => control.settleLegacyTicket(ticketId, { status: 'succeeded', report: '改了正文' }),
      isCode('KERNEL_LEGACY_TICKET_CONFLICT'))
    await recordRuntimeUsage(store.root, ticketId)

    const second = await control.advanceLegacy()
    const secondGoal = second.goals[0]
    assert.deepEqual(secondGoal.completedNodes, ['draft-requirements'])
    assert.equal(secondGoal.dispatched.length, 1)
    assert.equal(secondGoal.dispatched[0].nodeId, 'investigate')
    const investigateId = secondGoal.dispatched[0].ticketId
    assert.notEqual(investigateId, ticketId)
    const afterDraft = await control.legacyState()
    const draftNode = afterDraft.workflows[0].nodes.find(node => node.id === 'draft-requirements')
    assert.equal(draftNode.status, 'succeeded')
    assert.equal(afterDraft.workflows[0].nodes.find(node => node.id === 'investigate').status, 'dispatching')
    const live = JSON.parse(await readFile(join(store.root, 'legacy/runtime/state/live-state.json'), 'utf8'))
    assert.equal(live.tickets[ticketId].status, 'succeeded')
    assert.equal(live.tickets[investigateId].workflow.nodeId, 'investigate')
    const ledgerState = JSON.parse(await readFile(join(store.root, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    assert.equal(ledgerState.nodes.find(node => node.id === 'draft-requirements').outputs.report, '调研报告正文')
    assert.equal(ledgerState.budget.tickets, 2)
    assert.equal(ledgerState.intentions.length, 2)
    assert.equal(ledgerState.intentions[0].status, 'finished')
    assert.equal(ledgerState.intentions[1].status, 'created')

    await control.settleLegacyTicket(investigateId, { status: 'succeeded', report: '调查完成：无阻断问题' })
    await recordRuntimeUsage(store.root, investigateId)
    const third = await control.advanceLegacy()
    const thirdGoal = third.goals[0]
    assert.deepEqual(thirdGoal.completedNodes, ['investigate'])
    assert.equal(thirdGoal.dispatched.length, 0)
    assert.equal(thirdGoal.waitingNodeId, 'confirm-contract')
    assert.equal((await control.legacyState()).workflows[0].nodes.find(node => node.id === 'confirm-contract').status, 'waiting-human')
    assert.equal((await control.legacyState()).counts.tickets, 3)
    const fourth = await control.advanceLegacy()
    assert.equal(fourth.goals[0].dispatched.length, 0)
    assert.equal(fourth.goals[0].waitingNodeId, 'confirm-contract')
    assert.equal((await control.legacyActions()).actions.length, 0)
  } finally { store.close() }
})

test('A0-A legacy workflow advance honors the paused switch and an injected legacy executor advances in one call', async t => {
  const pausedRun = await migrated(t, { live: { paused: true } })
  try {
    let calls = 0
    const result = await pausedRun.control.advanceLegacy({ execute: async () => { calls += 1; return { status: 'succeeded', report: 'x' } } })
    assert.equal(result.paused, true)
    assert.equal(result.goals[0].paused, true)
    assert.equal(result.goals[0].dispatched.length, 0)
    assert.equal(calls, 0)
    assert.equal((await pausedRun.control.legacyState()).counts.tickets, 1)
  } finally { pausedRun.store.close() }

  const seedLedger = makeLedger('investigate-change', 2)
  const draftNode = seedLedger.nodes.find(node => node.id === 'draft-requirements')
  const draftTicket = legacyWorkflowTicketIdOf(actionKeyOf({
    goalId: 'G-000001', contractRevision: 1, nodeId: 'draft-requirements',
    iteration: Number(draftNode.iteration ?? 0), attempt: 1, actionKind: 'dispatch-node', inputDigest: draftNode.inputDigest,
  }))
  const draftOutcome = legacyNodeOutcome(draftNode, { status: 'succeeded',
    links: { report: { text: '节点 draft-requirements 的报告' } } })
  const investigateNode = seedLedger.nodes.find(node => node.id === 'investigate')
  const investigateDigest = nodeInputDigestOf({
    contractRevision: 1, specDigest: seedLedger.contract.specDigest, methodDigest: seedLedger.contract.methodDigest,
    risk: seedLedger.contract.risk, target: investigateNode.bindsTarget ? seedLedger.contract.target : '',
    node: investigateNode, upstream: [{ id: 'draft-requirements', digest: draftOutcome.outputDigest }],
  })
  const investigateTicket = legacyWorkflowTicketIdOf(actionKeyOf({
    goalId: 'G-000001', contractRevision: 1, nodeId: 'investigate',
    iteration: Number(investigateNode.iteration ?? 0), attempt: 1, actionKind: 'dispatch-node',
    inputDigest: investigateDigest,
  }))
  const source = await legacySource(t, { files: { 'live-state.json': {
    schemaVersion: 1, cursor: 1, channelCursors: {},
    tickets: { tkt_old: { id: 'tkt_old', title: '旧工单', status: 'merged' } },
    runs: [
      { id: 'run_draft', ticketId: draftTicket, worker: { usage: { total_tokens: 0 } } },
      { id: 'run_investigate', ticketId: investigateTicket, worker: { usage: { total_tokens: 0 } } },
    ],
  } } })
  const liveRun = await migrated(t, { source })
  try {
    const calls = []
    const result = await liveRun.control.advanceLegacy({
      execute: async ({ ticket, node, actionKey }) => {
        calls.push({ ticketId: ticket.id, nodeId: node.id, actionKey })
        return { status: 'succeeded', report: `节点 ${node.id} 的报告` }
      },
    })
    assert.equal(calls.length, 2)
    const goal = result.goals[0]
    assert.equal(goal.dispatched.length, 2)
    assert.deepEqual(goal.dispatched.map(item => item.nodeId), ['draft-requirements', 'investigate'])
    assert.ok(goal.dispatched.every(item => item.executed === true && item.status === 'succeeded'))
    assert.deepEqual(goal.completedNodes, ['draft-requirements', 'investigate'])
    assert.equal(goal.waitingNodeId, 'confirm-contract')
    assert.equal(result.counts.dispatched, 2)
    assert.equal(result.counts.completedNodes, 2)
    const view = await liveRun.control.legacyState()
    assert.equal(view.counts.tickets, 3)
    assert.equal(view.workflows[0].nodes.find(node => node.id === 'investigate').status, 'succeeded')
    assert.equal(view.workflows[0].nodes.find(node => node.id === 'confirm-contract').status, 'waiting-human')
    // Re-running after the human gate does not dispatch again or re-invoke the executor.
    const again = await liveRun.control.advanceLegacy({ execute: async () => { calls.push('again'); return { status: 'succeeded', report: 'x' } } })
    assert.equal(calls.length, 2)
    assert.equal(again.goals[0].waitingNodeId, 'confirm-contract')
  } finally { liveRun.store.close() }
})

test('A0-A legacy workflow advance maps change candidates, report evidence and failure parking', async t => {
  const change = await migrated(t, {
    templateId: 'change', templateVersion: 4,
    prepare: nodes => {
      for (const id of ['draft-requirements', 'confirm-contract', 'design-solution']) {
        Object.assign(nodes.find(node => node.id === id), { status: 'succeeded', outputDigest: `sha256:${id}`,
          outputs: id === 'draft-requirements' ? { report: '需求已明确' } : {}, summary: id })
      }
    },
  })
  try {
    const first = await change.control.advanceLegacy()
    assert.equal(first.goals[0].dispatched.length, 1)
    assert.equal(first.goals[0].dispatched[0].nodeId, 'implement')
    const implementTicket = first.goals[0].dispatched[0].ticketId
    // A change node cannot succeed without a frozen candidate.
    const settledNoCandidate = await change.control.settleLegacyTicket(implementTicket, { status: 'succeeded' })
    assert.equal(settledNoCandidate.ticket.status, 'succeeded')
    const failed = await change.control.advanceLegacy()
    assert.equal(failed.goals[0].failedNodes.length, 1)
    assert.match(failed.goals[0].failedNodes[0].reason, /冻结候选/)
    assert.equal(failed.goals[0].status, 'waiting')
  } finally { change.store.close() }

  const withCandidate = await migrated(t, {
    templateId: 'change', templateVersion: 4,
    prepare: nodes => {
      for (const id of ['draft-requirements', 'confirm-contract', 'design-solution']) {
        Object.assign(nodes.find(node => node.id === id), { status: 'succeeded', outputDigest: `sha256:${id}`,
          outputs: id === 'draft-requirements' ? { report: '需求已明确' } : {}, summary: id })
      }
    },
  })
  try {
    const first = await withCandidate.control.advanceLegacy()
    const implementTicket = first.goals[0].dispatched[0].ticketId
    await withCandidate.control.settleLegacyTicket(implementTicket, { status: 'closed',
      candidate: { commit: 'abc123def', digest: 'sha256:candle', id: 'cand_1' } })
    await recordRuntimeUsage(withCandidate.target, implementTicket)
    const second = await withCandidate.control.advanceLegacy()
    assert.deepEqual(second.goals[0].completedNodes, ['implement', 'gates'])
    assert.equal(second.goals[0].dispatched.length, 1)
    assert.equal(second.goals[0].dispatched[0].nodeId, 'review')
    const ledger = JSON.parse(await readFile(join(withCandidate.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    const implementNode = ledger.nodes.find(node => node.id === 'implement')
    assert.equal(implementNode.status, 'succeeded')
    assert.match(implementNode.inputDigest, /^[0-9a-f]{64}$/)
    assert.deepEqual(implementNode.outputs.candidate, { commit: 'abc123def', digest: 'sha256:candle', id: 'cand_1' })
    assert.equal(implementNode.outputDigest, 'sha256:candle')
    const gatesNode = ledger.nodes.find(node => node.id === 'gates')
    assert.equal(gatesNode.status, 'succeeded')
    assert.equal(gatesNode.outputDigest, 'sha256:candle')
    assert.deepEqual(gatesNode.outputs.candidate, implementNode.outputs.candidate)
    assert.equal(ledger.nodes.find(node => node.id === 'review').status, 'dispatching')
    const third = await withCandidate.control.advanceLegacy()
    assert.equal(third.goals[0].waitingNodeId, 'review')
    assert.equal(third.goals[0].dispatched.length, 0)
  } finally { withCandidate.store.close() }

  const report = await migrated(t)
  try {
    const first = await report.control.advanceLegacy()
    const ticketId = first.goals[0].dispatched[0].ticketId
    await report.control.settleLegacyTicket(ticketId, { status: 'succeeded' })
    const failed = await report.control.advanceLegacy()
    assert.equal(failed.goals[0].failedNodes.length, 1)
    assert.match(failed.goals[0].failedNodes[0].reason, /结论正文/)
    assert.equal(failed.goals[0].status, 'waiting')
    const skipped = await report.control.advanceLegacy()
    assert.equal(skipped.goals[0].skipped, true)
  } finally { report.store.close() }

  const crashed = await migrated(t)
  try {
    const first = await crashed.control.advanceLegacy()
    const ticketId = first.goals[0].dispatched[0].ticketId
    await crashed.control.settleLegacyTicket(ticketId, { status: 'failed', error: 'worker lost' })
    const failed = await crashed.control.advanceLegacy()
    assert.equal(failed.goals[0].failedNodes[0].reason, 'worker lost')
    const ledger = JSON.parse(await readFile(join(crashed.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    assert.equal(ledger.nodes.find(node => node.id === 'draft-requirements').retry, false)
    assert.equal(ledger.status, 'waiting')
  } finally { crashed.store.close() }
})

test('A0-A legacy workflow advance completes the ledger and goal when every node succeeded', async t => {
  const ledger = makeLedger('validation-only', 2, {
    prepare: nodes => {
      for (const node of nodes) Object.assign(node, { status: 'succeeded', outputs: {}, outputDigest: `sha256:${node.id}` })
    },
  })
  const { target, store, control } = await migrated(t, { templateId: 'validation-only', templateVersion: 2, ledger })
  try {
    const result = await control.advanceLegacy()
    assert.equal(result.goals[0].completed, true)
    assert.equal(result.goals[0].endpoint, 'completed')
    assert.equal(result.goals[0].status, 'completed')
    assert.equal(result.counts.completed, 1)
    const runtimeLedger = JSON.parse(await readFile(join(target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    assert.equal(runtimeLedger.status, 'completed')
    assert.equal(runtimeLedger.endpoint, 'completed')
    const runtimeGoals = JSON.parse(await readFile(join(target, 'legacy/runtime/state/goals.json'), 'utf8'))
    assert.equal(runtimeGoals.goals[0].state, 'done')
    assert.equal(runtimeGoals.goals[0].phase, 'verdict')
    assert.equal(runtimeGoals.goals[0].endpoint, 'completed')
    assert.ok(runtimeGoals.goals[0].activity.some(entry => String(entry.text).includes('目标完成')))
    const view = await control.legacyState()
    assert.equal(view.goals[0].state, 'done')
    assert.equal(view.counts.openGoals, 0)
    const again = await control.advanceLegacy()
    assert.deepEqual(again.goals, [])
  } finally { store.close() }
})

test('A0-A kernel-control CLI dispatches, settles and advances legacy workflow tickets', async t => {
  const source = await legacySource(t)
  const base = await kernelTarget(t)
  const target = join(base, 'state')
  const outcomes = await kernelTarget(t)
  const outcomeFile = join(outcomes, 'draft.json')
  const outcome2File = join(outcomes, 'investigate.json')
  const conflictFile = join(outcomes, 'conflict.json')
  await writeFile(outcomeFile, JSON.stringify({ status: 'succeeded', report: 'CLI 报告正文' }), { mode: 0o600 })
  await writeFile(outcome2File, JSON.stringify({ status: 'succeeded', report: 'CLI 第二份报告' }), { mode: 0o600 })
  await writeFile(conflictFile, JSON.stringify({ status: 'failed', error: '改判' }), { mode: 0o600 })
  const invoke = (...args) => spawnSync(process.execPath, [cli, target, ...args], { encoding: 'utf8', timeout: 20000 })
  assert.equal(invoke('init').status, 0)
  const migratedResult = invoke('migrate-legacy', source.root)
  assert.equal(migratedResult.status, 0, migratedResult.stderr)
  const advance1 = invoke('advance-legacy')
  assert.equal(advance1.status, 0, advance1.stderr)
  const first = JSON.parse(advance1.stdout)
  assert.equal(first.ok, true)
  assert.equal(first.goals[0].dispatched[0].nodeId, 'draft-requirements')
  const ticketId = first.goals[0].dispatched[0].ticketId
  const settled = invoke('legacy-settle', ticketId, outcomeFile)
  assert.equal(settled.status, 0, settled.stderr)
  assert.equal(JSON.parse(settled.stdout).ticket.status, 'succeeded')
  assert.equal(JSON.parse(settled.stdout).ticket.links.report.text, 'CLI 报告正文')
  await recordRuntimeUsage(target, ticketId)
  const advance2 = invoke('advance-legacy')
  assert.equal(advance2.status, 0, advance2.stderr)
  const second = JSON.parse(advance2.stdout)
  assert.deepEqual(second.goals[0].completedNodes, ['draft-requirements'])
  assert.equal(second.goals[0].dispatched[0].nodeId, 'investigate')
  const investigateId = second.goals[0].dispatched[0].ticketId
  const conflict = invoke('legacy-settle', investigateId, conflictFile)
  assert.equal(conflict.status, 0, conflict.stderr)
  // The failed settle parks the node on the next advance instead of dispatching further work.
  const advance3 = invoke('advance-legacy')
  assert.equal(advance3.status, 0, advance3.stderr)
  const third = JSON.parse(advance3.stdout)
  assert.equal(third.goals[0].failedNodes[0].reason, '改判')
  assert.equal(third.goals[0].status, 'waiting')
  const terminalConflict = invoke('legacy-settle', investigateId, outcome2File)
  assert.equal(terminalConflict.status, 1)
  assert.match(terminalConflict.stderr, /KERNEL_LEGACY_TICKET_CONFLICT/)
  const runtimeState = JSON.parse(invoke('legacy-state').stdout)
  assert.equal(runtimeState.source, 'runtime')
  assert.equal(runtimeState.counts.tickets, 3)
})

test('A0-A legacy non-workflow goal tick advances rounds, blocks on caps and unblocks when raised', async t => {
  const source = await legacyGoalSource(t, { maxRounds: 2, maxTickets: 3, acIds: ['AC-1', 'AC-2'], tickets: {
    tkt_r1: { id: 'tkt_r1', title: '修复 AC-1', body: '第一轮', status: 'queued', goalId: 'G-000001', round: 1, links: {} },
    tkt_r2: { id: 'tkt_r2', title: '修复 AC-2', body: '第二轮', status: 'queued', goalId: 'G-000001', round: 2, links: {} },
  } })
  const { target, store, control } = await migrated(t, { source })
  try {
    const goalsFile = join(target, 'legacy/runtime/state/goals.json')
    const first = await control.advanceLegacy()
    const g1 = first.goals.find(item => item.goalId === 'G-000001')
    assert.equal(g1.kind, 'legacy-goal')
    assert.equal(g1.round, 1)
    assert.equal(g1.state, 'active')
    assert.equal(g1.phase, 'testing')
    assert.equal(g1.changed, true)
    const afterFirst = JSON.parse(await readFile(goalsFile, 'utf8')).goals[0]
    assert.ok(afterFirst.activity.some(entry => entry.kind === 'ticket' && entry.ref === 'tkt_r1'))
    assert.ok(afterFirst.activity.some(entry => entry.kind === 'ticket' && entry.ref === 'tkt_r2'))

    await control.settleLegacyTicket('tkt_r1', { status: 'merged' })
    const second = await control.advanceLegacy()
    const g2 = second.goals.find(item => item.goalId === 'G-000001')
    assert.equal(g2.round, 2)
    assert.equal(g2.phase, 'waiting-deploy')
    assert.equal(g2.state, 'active')

    await control.settleLegacyTicket('tkt_r2', { status: 'merged' })
    const third = await control.advanceLegacy()
    const g3 = third.goals.find(item => item.goalId === 'G-000001')
    assert.equal(g3.state, 'blocked')
    assert.equal(g3.blockReason, 'rounds')
    assert.equal(g3.round, 2)
    const blocked = JSON.parse(await readFile(goalsFile, 'utf8')).goals[0]
    assert.ok(blocked.activity.some(entry => entry.kind === 'round-limit'
      && entry.textI18n?.code === 'goals.activity.round-limit'))
    const activityCount = blocked.activity.length
    await control.advanceLegacy()
    assert.equal(JSON.parse(await readFile(goalsFile, 'utf8')).goals[0].activity.length, activityCount,
      'repeating a block does not append a duplicate activity')

    await patchRuntimeFile(goalsFile, doc => {
      doc.goals[0].maxRounds = 5
      doc.goals[0].policy.maxRounds = 5
    })
    const fourth = await control.advanceLegacy()
    const g4 = fourth.goals.find(item => item.goalId === 'G-000001')
    assert.equal(g4.state, 'active')
    assert.equal(g4.blockReason, null)
    assert.equal(g4.round, 3)
    const unblocked = JSON.parse(await readFile(goalsFile, 'utf8')).goals[0]
    assert.ok(unblocked.activity.some(entry => entry.kind === 'unblock'
      && entry.textI18n?.code === 'goals.activity.unblocked'))
  } finally { store.close() }
})

test('A0-A legacy non-workflow goal completes from merged acceptance and explicit ticket AC ids', async t => {
  const source = await legacyGoalSource(t, { acceptance: 'merged', acIds: ['AC-1'], maxRounds: 3, maxTickets: 3,
    tickets: {
      tkt_m: { id: 'tkt_m', title: '合并工单', body: '覆盖 AC-1', status: 'merged', goalId: 'G-000001', round: 1,
        acIds: ['AC-1'], links: {} },
    } })
  const { target, store, control } = await migrated(t, { source })
  try {
    const goalsFile = join(target, 'legacy/runtime/state/goals.json')
    const first = await control.advanceLegacy()
    const g1 = first.goals.find(item => item.goalId === 'G-000001')
    assert.equal(g1.phase, 'verifying')
    assert.equal(g1.state, 'active')
    const afterFirst = JSON.parse(await readFile(goalsFile, 'utf8')).goals[0]
    assert.equal(afterFirst.doneWhen.find(condition => condition.id === 'uat_deployed_ok').state, 'met')
    assert.equal(afterFirst.doneWhen.find(condition => condition.id === 'all_acs_verified').state, 'waiting')
    // A ticket that only mentions an AC in its title/body does not auto-pass it; explicit acIds are needed.
    const accepted = await acceptLegacyTicket({ store, ticketId: 'tkt_m', ok: true, note: '人工验收通过' })
    assert.equal(accepted.ok, true)
    assert.equal(accepted.ticket.links.acceptance.ok, true)
    const second = await control.advanceLegacy()
    const g2 = second.goals.find(item => item.goalId === 'G-000001')
    assert.equal(g2.state, 'done')
    assert.equal(g2.phase, 'verdict')
    const done = JSON.parse(await readFile(goalsFile, 'utf8')).goals[0]
    assert.equal(done.acResults['AC-1'], 'passed')
    assert.equal(done.acSources['AC-1'].kind, 'ticket')
    assert.equal(done.acSources['AC-1'].ticket, 'tkt_m')
    assert.ok(done.activity.some(entry => entry.kind === 'verdict'
      && entry.textI18n?.code === 'goals.activity.verdict'))
    const view = await control.legacyState()
    assert.equal(view.goals.find(goal => goal.id === 'G-000001').state, 'done')
    const third = await control.advanceLegacy()
    assert.equal(third.goals.some(item => item.goalId === 'G-000001'), false)
  } finally { store.close() }
})

test('A0-A legacy non-workflow goal tick records issues, downgrades on code defects and blocks on ticket/budget caps', async t => {
  const failSource = await legacyGoalSource(t, { acIds: ['AC-1'], acResults: { 'AC-1': 'passed' }, maxRounds: 5, maxTickets: 5,
    tickets: {
      tkt_env: { id: 'tkt_env', title: '环境失败', body: '同现象', status: 'failed', goalId: 'G-000001', round: 1,
        acIds: ['AC-1'], links: {} },
      tkt_bug: { id: 'tkt_bug', title: '代码失败', body: '回归', status: 'failed', goalId: 'G-000001', round: 1,
        acIds: ['AC-1'], links: {} },
      tkt_bug2: { id: 'tkt_bug2', title: '代码失败', body: '回归', status: 'failed', goalId: 'G-000001', round: 1,
        acIds: ['AC-1'], links: {} },
    },
    runs: [
      { id: 'r1', ticketId: 'tkt_env', status: 'failed', errorCode: 'timeout', startedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'r2', ticketId: 'tkt_bug', status: 'failed', errorCode: 'tests_failed', startedAt: '2026-01-01T00:00:01.000Z' },
      { id: 'r3', ticketId: 'tkt_bug2', status: 'failed', errorCode: 'tests_failed', startedAt: '2026-01-01T00:00:02.000Z' },
    ] })
  const failRun = await migrated(t, { source: failSource })
  try {
    const result = await failRun.control.advanceLegacy()
    const report = result.goals.find(item => item.goalId === 'G-000001')
    assert.equal(report.state, 'active')
    assert.equal(report.phase, 'fixing')
    assert.equal(report.round, 2)
    const goal = JSON.parse(await readFile(join(failRun.target, 'legacy/runtime/state/goals.json'), 'utf8')).goals[0]
    assert.equal(goal.acResults['AC-1'], 'failed')
    assert.equal(goal.issues.length, 2)
    assert.equal(goal.issues.find(issue => issue.category === 'environment').occurrences, 1)
    assert.equal(goal.issues.find(issue => issue.category === 'code-defect').occurrences, 2)
    assert.equal(goal.doneWhen.find(condition => condition.id === 'all_acs_verified').state, 'unmet')
  } finally { failRun.store.close() }

  const capSource = await legacyGoalSource(t, { maxRounds: 5, maxTickets: 1, acIds: ['AC-1'], tickets: {
    tkt_q: { id: 'tkt_q', title: '排队', body: '', status: 'queued', goalId: 'G-000001', round: 1, links: {} },
  } })
  const capRun = await migrated(t, { source: capSource })
  try {
    const first = await capRun.control.advanceLegacy()
    const blocked = first.goals.find(item => item.goalId === 'G-000001')
    assert.equal(blocked.state, 'blocked')
    assert.equal(blocked.blockReason, 'tickets')
    const goalsFile = join(capRun.target, 'legacy/runtime/state/goals.json')
    assert.ok(JSON.parse(await readFile(goalsFile, 'utf8')).goals[0].activity
      .some(entry => entry.kind === 'ticket-limit' && entry.textI18n?.code === 'goals.activity.ticket-limit'))
    await patchRuntimeFile(goalsFile, doc => { doc.goals[0].maxTickets = 2; doc.goals[0].policy.maxTickets = 2 })
    const second = await capRun.control.advanceLegacy()
    const unblocked = second.goals.find(item => item.goalId === 'G-000001')
    assert.equal(unblocked.state, 'active')
    assert.equal(unblocked.blockReason, null)
  } finally { capRun.store.close() }

  const budgetSource = await legacyGoalSource(t, { maxRounds: 5, maxTickets: 5, budgetTokens: 100, acIds: ['AC-1'], tickets: {
    tkt_q: { id: 'tkt_q', title: '排队', body: '', status: 'queued', goalId: 'G-000001', round: 1, links: {} },
  }, runs: [{ id: 'r1', ticketId: 'tkt_q', usage: { total_tokens: 120 } }] })
  const budgetRun = await migrated(t, { source: budgetSource })
  try {
    const result = await budgetRun.control.advanceLegacy()
    const report = result.goals.find(item => item.goalId === 'G-000001')
    assert.notEqual(report.blockReason, 'budget')
    const goal = JSON.parse(await readFile(join(budgetRun.target, 'legacy/runtime/state/goals.json'), 'utf8')).goals[0]
    assert.ok(!goal.activity.some(entry => entry.kind === 'budget-limit'))
  } finally { budgetRun.store.close() }
})

test('A0-A legacy queued goals promote once no active loop goal blocks the repository', async t => {
  const base = {
    repo: 'web', mode: 'loop', maxRounds: 3, maxTickets: 3,
    policy: { mode: 'loop', maxRounds: 3, maxTickets: 3, budgetTokens: null },
    doneWhen: [{ id: 'uat_deployed_ok', state: 'waiting' }, { id: 'all_acs_verified', state: 'waiting' }],
    acResults: {}, activity: [],
  }
  const goals = [
    { ...base, id: 'G-000001', objective: '进行中的收敛目标', state: 'active', phase: 'testing', round: 1,
      specs: { path: 'x', digest: 'd1', acCount: 1, acIds: ['AC-1'] } },
    { ...base, id: 'G-000002', objective: '排队的收敛目标', state: 'queued', phase: '', round: 0,
      specs: { path: 'y', digest: 'd2', acCount: 1, acIds: ['AC-2'] } },
  ]
  const source = await legacyGoalSource(t, { goals })
  const { target, store, control } = await migrated(t, { source })
  try {
    const goalsFile = join(target, 'legacy/runtime/state/goals.json')
    const first = await control.advanceLegacy()
    assert.equal(first.goals.some(item => item.promoted), false)
    assert.equal(JSON.parse(await readFile(goalsFile, 'utf8')).goals[1].state, 'queued')
    await patchRuntimeFile(goalsFile, doc => { doc.goals[0].state = 'done' })
    const second = await control.advanceLegacy()
    const promoted = second.goals.find(item => item.goalId === 'G-000002')
    assert.equal(promoted.promoted, true)
    assert.equal(promoted.state, 'active')
    const runtime = JSON.parse(await readFile(goalsFile, 'utf8'))
    assert.equal(runtime.goals[1].state, 'active')
    assert.equal(runtime.goals[1].phase, 'testing')
    assert.equal(runtime.goals[1].round, 1)
    assert.ok(runtime.goals[1].activity.some(entry => entry.textI18n?.code === 'goals.activity.promoted'))
  } finally { store.close() }
})

test('AC-LEGACY-EXECUTOR-USAGE-01 legacy-settle records valid usage and run ownership once across replay and restart', async t => {
  const run = await migrated(t)
  let target = run.target
  try {
    const first = await run.control.advanceLegacy()
    const ticketId = first.goals[0].dispatched[0].ticketId
    const livePath = join(target, 'legacy/runtime/state/live-state.json')
    const ledgerPath = join(target, 'legacy/runtime/state/workflow/G-000001/state.json')

    for (const bad of [
      { usage: null },
      { usage: [] },
      { usage: { total_tokens: -1 } },
      { usage: { total_tokens: Number.MAX_SAFE_INTEGER + 1 } },
      { usage: { input_tokens: 1.5 } },
      { usage: { input_tokens: '10' } },
      { usage: { output_tokens: true } },
      { usage: { total_tokens: 1, extra: 2 } },
      { usage: { input_tokens: 2, inputTokens: 3 } },
      { usage: { total_tokens: 2 }, worker: { usage: { total_tokens: 3 } } },
      { worker: { usage: { total_tokens: 2 }, extra: true } },
      { worker: null },
      { worker: { usage: { output_tokens: null } } },
    ]) {
      await assert.rejects(() => run.control.settleLegacyTicket(ticketId,
        { status: 'succeeded', report: '非法用例', runId: 'run_bad', ...bad }),
      isCode('KERNEL_LEGACY_TICKET_INVALID'))
    }
    await assert.rejects(() => run.control.settleLegacyTicket(ticketId,
      { status: 'succeeded', report: '缺运行标识', usage: { total_tokens: 5 } }),
    isCode('KERNEL_LEGACY_TICKET_INVALID'))
    const untouched = JSON.parse(await readFile(livePath, 'utf8'))
    assert.equal(untouched.tickets[ticketId].status, 'queued')
    assert.deepEqual(untouched.runs ?? [], [])

    const outcome = {
      status: 'succeeded', report: '需求报告', runId: 'run_draft',
      usage: { inputTokens: 10, output_tokens: 5 },
      worker: { usage: { input_tokens: 10, output_tokens: 5 } },
    }
    const settled = await run.control.settleLegacyTicket(ticketId, outcome)
    assert.equal(settled.ok, true)
    assert.equal(settled.ticket.status, 'succeeded')
    assert.equal(settled.ticket.runId, 'run_draft')
    let live = JSON.parse(await readFile(livePath, 'utf8'))
    assert.equal(live.runs.length, 1)
    const draftRun = live.runs[0]
    assert.equal(draftRun.id, 'run_draft')
    assert.equal(draftRun.ticketId, ticketId)
    assert.equal(draftRun.goalId, 'G-000001')
    assert.equal(draftRun.nodeId, 'draft-requirements')
    assert.equal(draftRun.status, 'succeeded')
    assert.deepEqual(draftRun.worker.usage, { input_tokens: 10, output_tokens: 5 })

    const repeated = await run.control.settleLegacyTicket(ticketId, outcome)
    assert.equal(repeated.unchanged, true)
    assert.equal(JSON.parse(await readFile(livePath, 'utf8')).runs.length, 1)
    await assert.rejects(() => run.control.settleLegacyTicket(ticketId,
      { status: 'succeeded', report: '需求报告', runId: 'run_draft', usage: { total_tokens: 99 } }),
    isCode('KERNEL_LEGACY_TICKET_CONFLICT'))

    const second = await run.control.advanceLegacy()
    assert.deepEqual(second.goals[0].completedNodes, ['draft-requirements'])
    assert.equal(second.goals[0].dispatched[0].nodeId, 'investigate')
    const investigateId = second.goals[0].dispatched[0].ticketId
    let ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
    let reservation = ledger.budget.reservations.find(entry => entry.nodeId === 'draft-requirements' && entry.kind !== 'program')
    assert.equal(reservation.state, 'consumed')
    assert.equal(reservation.usageReported, true)
    assert.equal(reservation.tokens, 15)
    assert.equal(ledger.budget.tokens, 15)

    await run.control.settleLegacyTicket(investigateId, {
      status: 'succeeded', report: '调查报告', runId: 'run_inv',
      worker: { usage: { inputTokens: 3, outputTokens: 4, totalTokens: 8 } },
    })
    live = JSON.parse(await readFile(livePath, 'utf8'))
    const investigateRun = live.runs.find(entry => entry.id === 'run_inv')
    assert.equal(investigateRun.nodeId, 'investigate')
    assert.deepEqual(investigateRun.worker.usage, { input_tokens: 3, output_tokens: 4, total_tokens: 8 })
    const third = await run.control.advanceLegacy()
    assert.deepEqual(third.goals[0].completedNodes, ['investigate'])
    assert.equal(third.goals[0].waitingNodeId, 'confirm-contract')
    ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
    reservation = ledger.budget.reservations.find(entry => entry.nodeId === 'investigate' && entry.kind !== 'program')
    assert.equal(reservation.usageReported, true)
    assert.equal(reservation.tokens, 8)
    assert.equal(ledger.budget.tokens, 23)
    await run.control.advanceLegacy()
    assert.equal(JSON.parse(await readFile(ledgerPath, 'utf8')).budget.tokens, 23)
  } finally { run.store.close() }
  const reopened = await openKernelStore({ root: target, mode: 'independent' })
  try {
    await new KernelControl(reopened).advanceLegacy()
    const live = JSON.parse(await readFile(join(target, 'legacy/runtime/state/live-state.json'), 'utf8'))
    assert.equal(live.runs.length, 2)
    const ledger = JSON.parse(await readFile(join(target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    assert.equal(ledger.budget.tokens, 23)
  } finally { reopened.close() }
})

test('AC-LEGACY-EXECUTOR-USAGE-01 legacy-settle keeps missing usage unknown, merges only matching run ownership and resolves holds', async t => {
  const missing = await migrated(t)
  try {
    const first = await missing.control.advanceLegacy()
    const ticketId = first.goals[0].dispatched[0].ticketId
    await missing.control.settleLegacyTicket(ticketId, { status: 'succeeded', report: '无用量报告', runId: 'run_no_usage' })
    const livePath = join(missing.target, 'legacy/runtime/state/live-state.json')
    let live = JSON.parse(await readFile(livePath, 'utf8'))
    const created = live.runs.find(entry => entry.id === 'run_no_usage')
    assert.equal(created.ticketId, ticketId)
    assert.equal(created.goalId, 'G-000001')
    assert.equal(created.nodeId, 'draft-requirements')
    assert.equal(created.status, 'succeeded')
    assert.equal(created.worker, undefined, 'missing usage stays unknown instead of zero')
    await missing.control.advanceLegacy()
    const ledger = JSON.parse(await readFile(join(missing.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    const reservation = ledger.budget.reservations.find(entry => entry.nodeId === 'draft-requirements' && entry.kind !== 'program')
    assert.equal(reservation.state, 'consumed')
    assert.equal(reservation.usageReported, false)
    assert.equal(reservation.tokens, 0)
    assert.equal(ledger.budget.tokens, 0)
    assert.equal(ledger.nodes.find(node => node.id === 'draft-requirements').status, 'succeeded')
    assert.equal(ledger.nodes.find(node => node.id === 'investigate').status, 'dispatching')

    const existing = await migrated(t)
    try {
      const held = await existing.control.advanceLegacy()
      const heldTicketId = held.goals[0].dispatched[0].ticketId
      const heldLivePath = join(existing.target, 'legacy/runtime/state/live-state.json')
      await patchRuntimeFile(heldLivePath, doc => {
        doc.tickets[heldTicketId].runId = 'run_existing'
        doc.runs = [
          { id: 'run_existing', status: 'running', worker: { exitConfirmed: true, note: 'keep' } },
          { id: 'run_foreign', ticketId: 'tkt_other', status: 'running' },
          { id: 'run_wrong_goal', ticketId: heldTicketId, goalId: 'G-OTHER', status: 'running' },
          { id: 'run_wrong_node', ticketId: heldTicketId, nodeId: 'implement', status: 'running' },
        ]
      })
      for (const runId of ['run_foreign', 'run_wrong_goal', 'run_wrong_node']) {
        await assert.rejects(() => existing.control.settleLegacyTicket(heldTicketId,
          { status: 'succeeded', report: '冲突', runId, usage: { total_tokens: 4 } }),
        isCode('KERNEL_LEGACY_TICKET_CONFLICT'))
      }
      live = JSON.parse(await readFile(heldLivePath, 'utf8'))
      assert.equal(live.tickets[heldTicketId].status, 'queued')
      assert.ok(live.runs.every(entry => !entry.worker?.usage), 'conflicts leave runs untouched')
      await existing.control.settleLegacyTicket(heldTicketId,
        { status: 'succeeded', report: '补写归属', usage: { totalTokens: 6 } })
      live = JSON.parse(await readFile(heldLivePath, 'utf8'))
      const merged = live.runs.find(entry => entry.id === 'run_existing')
      assert.equal(merged.ticketId, heldTicketId)
      assert.equal(merged.worker.exitConfirmed, true)
      assert.equal(merged.worker.note, 'keep')
      assert.deepEqual(merged.worker.usage, { total_tokens: 6 })
      await existing.control.advanceLegacy()
      const heldLedger = JSON.parse(await readFile(
        join(existing.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
      const heldReservation = heldLedger.budget.reservations
        .find(entry => entry.nodeId === 'draft-requirements' && entry.kind !== 'program')
      assert.equal(heldReservation.state, 'consumed')
      assert.equal(heldReservation.usageReported, true)
      assert.equal(heldReservation.tokens, 6)
      assert.equal(heldLedger.budget.tokens, 6)
    } finally { existing.store.close() }

    const heldSource = await migrated(t)
    try {
      const heldFirst = await heldSource.control.advanceLegacy()
      const holdTicketId = heldFirst.goals[0].dispatched[0].ticketId
      const holdLivePath = join(heldSource.target, 'legacy/runtime/state/live-state.json')
      await patchRuntimeFile(holdLivePath, doc => {
        delete doc.tickets[holdTicketId].runId
        doc.tickets[holdTicketId].workflowHold = { ...(doc.tickets[holdTicketId].workflowHold ?? {}), runId: 'run_hold' }
      })
      await heldSource.control.settleLegacyTicket(holdTicketId,
        { status: 'succeeded', report: '持有运行为准', usage: { input_tokens: 2 } })
      const holdLive = JSON.parse(await readFile(holdLivePath, 'utf8'))
      const holdRun = holdLive.runs.find(entry => entry.id === 'run_hold')
      assert.equal(holdRun.ticketId, holdTicketId)
      assert.deepEqual(holdRun.worker.usage, { input_tokens: 2 })
      await heldSource.control.advanceLegacy()
      const holdLedger = JSON.parse(await readFile(
        join(heldSource.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
      const holdReservation = holdLedger.budget.reservations
        .find(entry => entry.nodeId === 'draft-requirements' && entry.kind !== 'program')
      assert.equal(holdReservation.state, 'consumed')
      assert.equal(holdReservation.usageReported, true)
      assert.equal(holdReservation.tokens, 2)
      assert.equal(holdLedger.budget.tokens, 2)
    } finally { heldSource.store.close() }
  } finally { missing.store.close() }
})

test('AC-LEGACY-EXECUTOR-USAGE-02 injected legacy executor usage is recorded on its run and settled once', async t => {
  const injected = await migrated(t)
  try {
    const result = await injected.control.advanceLegacy({
      execute: async ({ node }) => ({
        status: 'succeeded', report: `节点 ${node.id} 的报告`, runId: `run_${node.id}`,
        usage: { input_tokens: 4, output_tokens: 6 },
      }),
    })
    assert.equal(result.ok, true)
    assert.equal(result.goals[0].waitingNodeId, 'confirm-contract')
    const live = JSON.parse(await readFile(join(injected.target, 'legacy/runtime/state/live-state.json'), 'utf8'))
    for (const nodeId of ['draft-requirements', 'investigate']) {
      const recorded = live.runs.find(entry => entry.id === `run_${nodeId}`)
      assert.ok(recorded, `run for ${nodeId} is recorded`)
      assert.equal(recorded.nodeId, nodeId)
      assert.deepEqual(recorded.worker.usage, { input_tokens: 4, output_tokens: 6 })
    }
    const ledger = JSON.parse(await readFile(
      join(injected.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    for (const nodeId of ['draft-requirements', 'investigate']) {
      const reservation = ledger.budget.reservations.find(entry => entry.nodeId === nodeId && entry.kind !== 'program')
      assert.equal(reservation.state, 'consumed')
      assert.equal(reservation.usageReported, true)
      assert.equal(reservation.tokens, 10)
    }
    assert.equal(ledger.budget.tokens, 20)
  } finally { injected.store.close() }
})
