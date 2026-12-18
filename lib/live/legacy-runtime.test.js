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
import { legacyWorkflowTicketIdOf } from '../orchestration/legacy-runtime.js'
import { instantiateNodes, nodeInputDigestOf, templateOf } from './workflow.js'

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
  const ledger = options.ledger ?? makeLedger(templateId, options.templateVersion ?? 1, { prepare: options.prepare })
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

  const liveRun = await migrated(t)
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
    templateId: 'change', templateVersion: 2,
    prepare: nodes => {
      for (const id of ['draft-requirements', 'confirm-contract']) {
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
    templateId: 'change', templateVersion: 2,
    prepare: nodes => {
      for (const id of ['draft-requirements', 'confirm-contract']) {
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
    const second = await withCandidate.control.advanceLegacy()
    assert.deepEqual(second.goals[0].completedNodes, ['implement'])
    assert.equal(second.goals[0].dispatched.length, 0)
    assert.equal(second.goals[0].waitingNodeId, 'gates')
    const ledger = JSON.parse(await readFile(join(withCandidate.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    const implementNode = ledger.nodes.find(node => node.id === 'implement')
    assert.equal(implementNode.status, 'succeeded')
    assert.match(implementNode.inputDigest, /^[0-9a-f]{64}$/)
    assert.deepEqual(implementNode.outputs.candidate, { commit: 'abc123def', digest: 'sha256:candle', id: 'cand_1' })
    assert.equal(implementNode.outputDigest, 'sha256:candle')
    const gatesNode = ledger.nodes.find(node => node.id === 'gates')
    assert.equal(gatesNode.status, 'waiting-external')
    assert.match(gatesNode.lastError.reason, /程序节点/)
    const third = await withCandidate.control.advanceLegacy()
    assert.equal(third.goals[0].waitingNodeId, 'gates')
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
  const ledger = makeLedger('validation-only', 1, {
    prepare: nodes => {
      for (const node of nodes) Object.assign(node, { status: 'succeeded', outputs: {}, outputDigest: `sha256:${node.id}` })
    },
  })
  const { target, store, control } = await migrated(t, { templateId: 'validation-only', templateVersion: 1, ledger })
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
