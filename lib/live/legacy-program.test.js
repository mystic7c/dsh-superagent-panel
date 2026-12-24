import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openKernelStore } from '../orchestration/store.js'
import { KernelControl } from '../orchestration/service.js'
import { buildContract } from './verification.js'
import { deploymentBindingOf } from './deployment.js'
import { instantiateNodes, nodeInputDigestOf, templateOf } from './workflow.js'
import { recordDigest } from './workflow-store.js'

const AT = '2026-01-01T00:00:00.000Z'
const recordRefOf = record => ({ id: record.id, kind: record.kind, at: record.at, digest: recordDigest(record) })

function syncInputDigests(ledger) {
  const nodes = ledger.nodes
  const byId = new Map(nodes.map(node => [String(node.id), node]))
  for (const node of nodes) {
    const upstream = (Array.isArray(node.dependsOn) ? node.dependsOn : [])
      .map(id => byId.get(String(id))).filter(Boolean)
      .map(entry => ({ id: entry.id, digest: entry.outputDigest ?? '' }))
    node.inputDigest = nodeInputDigestOf({
      contractRevision: Number(ledger.contract?.contractRevision ?? ledger.contract?.revision ?? ledger.revision ?? 0),
      specDigest: ledger.contract?.specDigest, methodDigest: ledger.contract?.methodDigest,
      risk: ledger.contract?.risk, target: node.bindsTarget ? ledger.contract?.target : '', node, upstream,
    })
  }
  return ledger
}

function contractOf({ acs = [{ id: 'AC-1', title: '登录成功', scenario: '登录', action: '提交', expected: '成功', evidence: '单测' }],
  target = 'target-1', environment = 'uat', revision = 1, specDigest = 'spec-1' } = {}) {
  return {
    ...buildContract({ revision, specDigest, acs }), target, environment,
    confirmedAt: AT, confirmationRef: 'conf-1', endpoint: 'merged', authority: {},
  }
}

function makeLedger(templateId, version, options = {}) {
  const template = templateOf(templateId, version)
  const nodes = instantiateNodes(template, AT)
  if (typeof options.prepare === 'function') options.prepare(nodes, template)
  const ledger = {
    schemaVersion: 1, goalId: 'G-000001', revision: 1, status: 'active',
    template: { id: template.id, version: template.version, digest: template.digest },
    contract: options.contract ?? contractOf(),
    nodes,
    budget: { iterations: 0, agentRuns: 0, tokens: 0, stops: 0, tickets: 0, limits: {}, reservations: [] },
    intentions: [], findings: options.findings ?? [], recordRefs: options.recordRefs ?? [],
    waits: [], waitTotals: { count: 0, ms: 0 }, owner: null, createdAt: AT, updatedAt: AT,
  }
  return syncInputDigests(ledger)
}

function succeeded(nodes, ids, outputs = {}) {
  for (const id of ids) {
    const node = nodes.find(entry => entry.id === id)
    if (!node) continue
    Object.assign(node, { status: 'succeeded', outputDigest: `sha256:${id}`, outputs: outputs[id] ?? {}, summary: id })
  }
}

async function migrated(t, options) {
  const source = await mkdtemp(join(tmpdir(), 'legacy-program-source-'))
  const target = await mkdtemp(join(tmpdir(), 'legacy-program-target-'))
  t.after(async () => {
    await rm(source, { recursive: true, force: true })
    await rm(target, { recursive: true, force: true })
  })
  const write = async (rel, value) => {
    const path = join(source, rel)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  }
  const files = {
    'live.json': { enabled: false, paused: false,
      repos: [{ id: 'web', name: 'Web', baseBranch: 'dev', gitlab: { targetBranch: 'dev' } }],
      octo: { watchChatIds: [] }, executor: { enabled: false, autoRun: false } },
    'live-state.json': { schemaVersion: 1, cursor: 0, channelCursors: {}, tickets: options.tickets ?? {}, runs: [] },
    'goals.json': { version: 1, next: 2, goals: [{
      id: 'G-000001', objective: '旧流程目标', repo: 'web', state: 'active', phase: 'testing', round: 1,
      workflowRef: { template: options.templateId, contractRevision: 1 }, activity: [],
    }], pending: {} },
    'workflow/G-000001/state.json': options.ledger,
    ...(options.files ?? {}),
  }
  for (const [rel, value] of Object.entries(files)) await write(rel, value)
  const store = await openKernelStore({ root: target, mode: 'independent', initialize: true })
  const control = new KernelControl(store)
  const result = await control.migrateLegacy(source)
  assert.equal(result.ok, true)
  return { source, target, store, control }
}

const AC = { id: 'AC-1', title: '登录成功', scenario: '登录', action: '提交', expected: '成功', evidence: '单测' }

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

test('A0-A program nodes gates and validate-acs run real checks over candidates and ledger records', async t => {
  const contract = contractOf({ acs: [AC] })
  const record = {
    id: 'ver_1', kind: 'verification', acId: 'AC-1', result: 'passed', contractRevision: 1, specDigest: 'spec-1',
    acDigest: contract.acs[0].digest, target: 'target-1', environment: 'uat', evidenceRefs: ['evidence-1.txt'],
    verifier: { kind: 'program', id: 'unit' }, at: '2026-01-02T00:00:00.000Z', attempt: 'a1',
  }
  const ledger = makeLedger('change', 4, {
    contract, recordRefs: [recordRefOf(record)],
    prepare: nodes => succeeded(nodes, ['draft-requirements', 'confirm-contract', 'design-solution'],
      { 'draft-requirements': { report: '需求已明确' } }),
  })
  const run = await migrated(t, { templateId: 'change', ledger, files: {
    'workflow/G-000001/records/ver_1.json': record,
    'artifacts/evidence-1.txt': 'test passed\n',
  } })
  try {
    const first = await run.control.advanceLegacy()
    const implementTicket = first.goals[0].dispatched[0].ticketId
    await run.control.settleLegacyTicket(implementTicket, { status: 'closed',
      candidate: { commit: 'target-1', digest: 'sha256:cand', id: 'cand_1' } })
    await recordRuntimeUsage(run.target, implementTicket)
    const second = await run.control.advanceLegacy()
    assert.deepEqual(second.goals[0].completedNodes, ['implement', 'gates'])
    assert.equal(second.goals[0].dispatched[0].nodeId, 'review')
    const reviewTicket = second.goals[0].dispatched[0].ticketId
    await run.control.settleLegacyTicket(reviewTicket, { status: 'closed', report: '复核通过' })
    await recordRuntimeUsage(run.target, reviewTicket)
    const third = await run.control.advanceLegacy()
    assert.deepEqual(third.goals[0].completedNodes, ['review', 'validate-acs'])
    assert.equal(third.goals[0].waitingNodeId, 'deliver')
    assert.match(third.goals[0].waiting, /closed/)
    const runtimeLedger = JSON.parse(await readFile(
      join(run.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    const gatesNode = runtimeLedger.nodes.find(node => node.id === 'gates')
    assert.equal(gatesNode.status, 'succeeded')
    assert.equal(gatesNode.outputDigest, 'sha256:cand')
    assert.deepEqual(gatesNode.outputs.candidate, { commit: 'target-1', digest: 'sha256:cand', id: 'cand_1' })
    const validateNode = runtimeLedger.nodes.find(node => node.id === 'validate-acs')
    assert.equal(validateNode.status, 'succeeded')
    assert.equal(validateNode.summary, 'AC 通过 1、例外 0')
    assert.deepEqual(validateNode.outputs.counts, { passed: 1, acceptedWithExceptions: 0, failed: 0, pending: 0, total: 1 })
    assert.match(validateNode.outputDigest, /^[0-9a-f]{64}$/)
    const deliverNode = runtimeLedger.nodes.find(node => node.id === 'deliver')
    assert.equal(deliverNode.status, 'pending')
    assert.match(deliverNode.lastError.reason, /closed/)
  } finally { run.store.close() }

  const failedRun = await migrated(t, {
    templateId: 'change',
    ledger: makeLedger('change', 4, {
      contract, recordRefs: [recordRefOf({ ...record, result: 'failed' })],
      prepare: nodes => succeeded(nodes, ['draft-requirements', 'confirm-contract', 'design-solution'],
        { 'draft-requirements': { report: '需求已明确' } }),
    }),
    files: {
      'workflow/G-000001/records/ver_1.json': { ...record, result: 'failed' },
      'artifacts/evidence-1.txt': 'test failed\n',
    },
  })
  try {
    const first = await failedRun.control.advanceLegacy()
    await failedRun.control.settleLegacyTicket(first.goals[0].dispatched[0].ticketId, { status: 'closed',
      candidate: { commit: 'target-1', digest: 'sha256:cand', id: 'cand_1' } })
    await recordRuntimeUsage(failedRun.target, first.goals[0].dispatched[0].ticketId)
    const second = await failedRun.control.advanceLegacy()
    await failedRun.control.settleLegacyTicket(second.goals[0].dispatched[0].ticketId, { status: 'closed', report: '复核通过' })
    await recordRuntimeUsage(failedRun.target, second.goals[0].dispatched[0].ticketId)
    const third = await failedRun.control.advanceLegacy()
    assert.deepEqual(third.goals[0].completedNodes, ['review'])
    assert.equal(third.goals[0].failedNodes.length, 1)
    assert.equal(third.goals[0].failedNodes[0].nodeId, 'validate-acs')
    assert.match(third.goals[0].failedNodes[0].reason, /AC 验证失败（失败 1、未收口 0）/)
    assert.equal(third.goals[0].status, 'waiting')
  } finally { failedRun.store.close() }

  const staleRun = await migrated(t, {
    templateId: 'change',
    ledger: makeLedger('change', 4, {
      contract, recordRefs: [recordRefOf({ ...record, target: 'old-target' })],
      prepare: nodes => succeeded(nodes, ['draft-requirements', 'confirm-contract', 'design-solution'],
        { 'draft-requirements': { report: '需求已明确' } }),
    }),
    files: {
      'workflow/G-000001/records/ver_1.json': { ...record, target: 'old-target' },
      'artifacts/evidence-1.txt': 'old evidence\n',
    },
  })
  try {
    const first = await staleRun.control.advanceLegacy()
    await staleRun.control.settleLegacyTicket(first.goals[0].dispatched[0].ticketId, { status: 'closed',
      candidate: { commit: 'target-1', digest: 'sha256:cand', id: 'cand_1' } })
    await recordRuntimeUsage(staleRun.target, first.goals[0].dispatched[0].ticketId)
    const second = await staleRun.control.advanceLegacy()
    await staleRun.control.settleLegacyTicket(second.goals[0].dispatched[0].ticketId, { status: 'closed', report: '复核通过' })
    await recordRuntimeUsage(staleRun.target, second.goals[0].dispatched[0].ticketId)
    const third = await staleRun.control.advanceLegacy()
    assert.equal(third.goals[0].waitingNodeId, 'validate-acs')
    assert.match(third.goals[0].waiting, /AC 验证还没有收口（incomplete）/)
    const runtimeLedger = JSON.parse(await readFile(
      join(staleRun.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    assert.equal(runtimeLedger.nodes.find(node => node.id === 'validate-acs').status, 'waiting-human')
    assert.equal(runtimeLedger.status, 'active')
  } finally { staleRun.store.close() }
})

test('A0-A program nodes merge-findings and await-deploy run over reports and deployment identity', async t => {
  const contract = contractOf({ acs: [AC] })
  const report = '```json\n' + JSON.stringify({ target: 'target-1', environment: 'uat',
    findings: [{ category: 'code-defect', summary: '登录超时', acIds: ['AC-1'] }] }) + '\n```'
  const mergeRun = await migrated(t, {
    templateId: 'converge',
    ledger: makeLedger('converge', 3, { contract,
      prepare: nodes => {
        succeeded(nodes, ['confirm-scope', 'test'])
        nodes.find(node => node.id === 'test').ticketId = 'tkt_test'
      } }),
    tickets: { tkt_test: { id: 'tkt_test', status: 'closed', goalId: 'G-000001',
      links: { report: { text: report } } } },
  })
  try {
    const result = await mergeRun.control.advanceLegacy()
    assert.deepEqual(result.goals[0].completedNodes, ['merge-findings'])
    assert.equal(result.goals[0].dispatched[0].nodeId, 'implement')
    const runtimeLedger = JSON.parse(await readFile(
      join(mergeRun.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    assert.equal(runtimeLedger.findings.length, 1)
    assert.equal(runtimeLedger.findings[0].category, 'code-defect')
    assert.equal(runtimeLedger.findings[0].state, 'open')
    assert.equal(runtimeLedger.findings[0].source, 'tkt_test')
    const mergeNode = runtimeLedger.nodes.find(node => node.id === 'merge-findings')
    assert.equal(mergeNode.status, 'succeeded')
    assert.equal(mergeNode.outputs.findings.length, 1)
    assert.equal(mergeNode.outputs.counts.open, 1)
    assert.match(mergeNode.summary, /发现 1 项代码缺陷（新增 1 \/ 复用 0）/)
  } finally { mergeRun.store.close() }

  const retestRun = await migrated(t, {
    templateId: 'converge',
    ledger: makeLedger('converge', 3, { contract,
      prepare: nodes => {
        succeeded(nodes, ['confirm-scope', 'test'])
        nodes.find(node => node.id === 'test').ticketId = 'tkt_test'
      } }),
    tickets: { tkt_test: { id: 'tkt_test', status: 'closed', goalId: 'G-000001',
      links: { report: { text: '没有任何结构化 findings 的报告' } } } },
  })
  try {
    const result = await retestRun.control.advanceLegacy()
    assert.equal(result.goals[0].waitingNodeId, 'test')
    assert.match(result.goals[0].waiting, /findings 契约/)
    const runtimeLedger = JSON.parse(await readFile(
      join(retestRun.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    const testNode = runtimeLedger.nodes.find(node => node.id === 'test')
    assert.equal(testNode.status, 'pending')
    assert.equal(testNode.ticketId, null)
    assert.equal(testNode.lastError.code, 'report-invalid')
    assert.equal(runtimeLedger.status, 'active')
  } finally { retestRun.store.close() }

  const deployedTicket = { id: 'tkt_imp', status: 'deployed', goalId: 'G-000001',
    links: { commit: 'target-1', deployment: { state: 'success', commit: 'target-1', environment: 'uat',
      deploymentId: 'dep-1', completedAt: '2026-01-02T00:00:00.000Z' } } }
  const deployRun = await migrated(t, {
    templateId: 'converge',
    ledger: makeLedger('converge', 3, { contract,
      findings: [{ id: 'fnd_1', fingerprint: 'fp1', category: 'code-defect', state: 'open', summary: 'bug', acIds: ['AC-1'] }],
      prepare: nodes => {
        succeeded(nodes, ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs', 'deliver'])
        nodes.find(node => node.id === 'implement').ticketId = 'tkt_imp'
      } }),
    tickets: { tkt_imp: deployedTicket },
  })
  try {
    const result = await deployRun.control.advanceLegacy()
    assert.deepEqual(result.goals[0].completedNodes, ['await-deploy'])
    assert.equal(result.goals[0].dispatched[0].nodeId, 're-verify')
    const runtimeLedger = JSON.parse(await readFile(
      join(deployRun.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    assert.equal(runtimeLedger.findings[0].state, 'fixed')
    const awaitNode = runtimeLedger.nodes.find(node => node.id === 'await-deploy')
    assert.equal(awaitNode.status, 'succeeded')
    assert.equal(awaitNode.outputs.endpoint, 'deployed')
    assert.equal(awaitNode.outputs.deployment.commit, 'target-1')
  } finally { deployRun.store.close() }

  const mismatchRun = await migrated(t, {
    templateId: 'converge',
    ledger: makeLedger('converge', 3, { contract,
      findings: [{ id: 'fnd_1', fingerprint: 'fp1', category: 'code-defect', state: 'open', summary: 'bug', acIds: ['AC-1'] }],
      prepare: nodes => {
        succeeded(nodes, ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs', 'deliver'])
        nodes.find(node => node.id === 'implement').ticketId = 'tkt_imp'
      } }),
    tickets: { tkt_imp: { ...deployedTicket, links: { ...deployedTicket.links,
      deployment: { ...deployedTicket.links.deployment, commit: 'other-commit' } } } },
  })
  try {
    const result = await mismatchRun.control.advanceLegacy()
    assert.equal(result.goals[0].waitingNodeId, 'await-deploy')
    assert.match(result.goals[0].waiting, /部署版本 other-commit 与契约 target-1 不一致/)
    const runtimeLedger = JSON.parse(await readFile(
      join(mismatchRun.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    assert.equal(runtimeLedger.nodes.find(node => node.id === 'await-deploy').status, 'waiting-external')
    assert.equal(runtimeLedger.findings[0].state, 'open')
  } finally { mismatchRun.store.close() }
})

test('A0-A program nodes deliver and pr-ready inspect local status and use injected external hooks', async t => {
  const contract = contractOf({ acs: [AC] })
  const prepare = nodes => {
    succeeded(nodes, ['draft-requirements', 'confirm-contract', 'design-solution', 'implement', 'gates', 'review', 'validate-acs'],
      { 'draft-requirements': { report: '需求已明确' }, 'validate-acs': { counts: { passed: 1 } } })
    nodes.find(node => node.id === 'implement').ticketId = 'tkt_impl'
  }
  const baseTicket = { id: 'tkt_impl', status: 'workflow-held', goalId: 'G-000001',
    links: { commit: 'c1', branch: 'feature/G-000001' }, workflowHold: { candidate: { commit: 'c1', digest: 'sha256:c1', id: 'cand_1' } } }

  const localRun = await migrated(t, { templateId: 'change',
    ledger: makeLedger('change', 4, { contract, prepare }), tickets: { tkt_impl: { ...baseTicket } } })
  try {
    const waiting = await localRun.control.advanceLegacy()
    assert.equal(waiting.goals[0].waitingNodeId, 'deliver')
    assert.match(waiting.goals[0].waiting, /deps\.publish/)
    assert.deepEqual(waiting.goals[0].completedNodes, [])
    const ticket = JSON.parse(await readFile(join(localRun.target, 'legacy/runtime/state/live-state.json'), 'utf8')).tickets.tkt_impl
    assert.equal(ticket.status, 'workflow-held')
  } finally { localRun.store.close() }

  const hookRun = await migrated(t, { templateId: 'change',
    ledger: makeLedger('change', 4, { contract, prepare }), tickets: { tkt_impl: { ...baseTicket } } })
  try {
    const calls = { publish: 0, prReady: 0 }
    const result = await hookRun.control.advanceLegacy({ programDeps: {
      publish: async ({ ticket }) => {
        calls.publish += 1
        assert.equal(ticket.id, 'tkt_impl')
        return { ticket: { status: 'pushed', links: { commit: 'c1', branch: 'feature/G-000001' } } }
      },
      prReady: async ({ ticket }) => {
        calls.prReady += 1
        assert.equal(ticket.status, 'pushed')
        return { state: 'succeeded', outputDigest: 'sha256:pr', outputs: { endpoint: 'pr-ready' }, summary: 'PR 就绪' }
      },
    } })
    assert.deepEqual(result.goals[0].completedNodes, ['deliver', 'pr-ready'])
    assert.equal(result.goals[0].completed, true)
    assert.equal(result.goals[0].endpoint, 'pr-ready')
    assert.equal(calls.publish, 1)
    assert.equal(calls.prReady, 1)
    const runtimeLive = JSON.parse(await readFile(join(hookRun.target, 'legacy/runtime/state/live-state.json'), 'utf8'))
    assert.equal(runtimeLive.tickets.tkt_impl.status, 'pushed')
    const runtimeLedger = JSON.parse(await readFile(
      join(hookRun.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    assert.equal(runtimeLedger.status, 'completed')
    assert.equal(runtimeLedger.endpoint, 'pr-ready')
    assert.deepEqual(runtimeLedger.nodes.find(node => node.id === 'deliver').outputs, { delivery: 'pushed' })
    assert.deepEqual(runtimeLedger.nodes.find(node => node.id === 'pr-ready').outputs, { endpoint: 'pr-ready' })
  } finally { hookRun.store.close() }

  const failRun = await migrated(t, { templateId: 'change',
    ledger: makeLedger('change', 4, { contract, prepare }), tickets: { tkt_impl: { ...baseTicket } } })
  try {
    let publishCalls = 0
    const failing = { publish: async () => { publishCalls += 1; throw new Error('remote protected') } }
    const failed = await failRun.control.advanceLegacy({ programDeps: failing })
    assert.equal(failed.goals[0].waitingNodeId, 'deliver')
    assert.match(failed.goals[0].waiting, /发布失败：remote protected/)
    const runtimeLedger = JSON.parse(await readFile(
      join(failRun.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    const deliverNode = runtimeLedger.nodes.find(node => node.id === 'deliver')
    assert.equal(deliverNode.status, 'waiting-external')
    assert.equal(deliverNode.lastError.code, 'publish-failed')
    assert.equal(runtimeLedger.status, 'active')
    const again = await failRun.control.advanceLegacy({ programDeps: failing })
    assert.equal(publishCalls, 1, 'a publish failure parks the node instead of retrying the remote side effect')
    assert.match(again.goals[0].waiting, /在等外部结果/)
  } finally { failRun.store.close() }

  const mergedRun = await migrated(t, { templateId: 'change',
    ledger: makeLedger('change', 4, { contract, prepare }),
    tickets: { tkt_impl: { ...baseTicket, status: 'merged' } } })
  try {
    const result = await mergedRun.control.advanceLegacy()
    assert.deepEqual(result.goals[0].completedNodes, ['deliver', 'pr-ready'])
    assert.equal(result.goals[0].completed, true)
    assert.equal(result.goals[0].endpoint, 'merged')
    const runtimeLedger = JSON.parse(await readFile(
      join(mergedRun.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    assert.equal(runtimeLedger.nodes.find(node => node.id === 'pr-ready').outputs.endpoint, 'merged')
  } finally { mergedRun.store.close() }
})

test('A0-A program node final-check uses its injected hook and completes the converge workflow', async t => {
  const contract = contractOf({ acs: [AC] })
  const prepare = nodes => {
    succeeded(nodes, ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs',
      'deliver', 'await-deploy', 're-verify','full-verify'], { deliver: { delivery: 'deployed' } })
    nodes.find(node => node.id === 'implement').ticketId = 'tkt_imp'
    nodes.find(node => node.id === 're-verify').ticketId = 'tkt_rev'
  }
  const run = await migrated(t, {
    templateId: 'converge',
    ledger: makeLedger('converge', 3, { contract, prepare }),
    tickets: {
      tkt_imp: { id: 'tkt_imp', status: 'deployed', goalId: 'G-000001', links: { commit: 'target-1' } },
      tkt_rev: { id: 'tkt_rev', status: 'closed', goalId: 'G-000001', links: { report: { text: '复验完成' } } },
    },
  })
  try {
    const done = await run.control.advanceLegacy({ programDeps: {
      finalCheck: async () => ({ state: 'succeeded', outputDigest: 'sha256:final',
        outputs: { findings: { total: 1, verified: 1 }, endpoint: 'deployed' }, summary: '全范围终检通过：1/1 项已验证' }),
    } })
    assert.deepEqual(done.goals[0].completedNodes, ['final-check'])
    assert.equal(done.goals[0].completed, true)
    assert.equal(done.goals[0].endpoint, 'deployed')
    const runtimeLedger = JSON.parse(await readFile(
      join(run.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    const finalNode = runtimeLedger.nodes.find(node => node.id === 'final-check')
    assert.equal(finalNode.status, 'succeeded')
    assert.equal(finalNode.summary, '全范围终检通过：1/1 项已验证')
    assert.equal(runtimeLedger.status, 'completed')
  } finally { run.store.close() }
})

test('A0-A full-verify runs configured commands and final-check closes converge@2 on fresh evidence', async t => {
  const contract = contractOf({ acs: [AC] })
  const repoDir = await mkdtemp(join(tmpdir(), 'legacy-program-repo-'))
  t.after(() => rm(repoDir, { recursive: true, force: true }))
  const deployment = { state: 'success', commit: 'target-1', environment: 'uat',
    deploymentId: 'dep-1', completedAt: AT }
  const binding = deploymentBindingOf(deployment)
  const verifyCommand = `printf '%s\\n' '\`\`\`json' '{"acResults":[{"acId":"AC-1","result":"passed","observed":"命令通过"}]}' '\`\`\`'`
  const live = {
    enabled: false, paused: false,
    repos: [{ id: 'web', name: 'Web', baseBranch: 'dev', repo: repoDir, gitlab: { targetBranch: 'dev' },
      workflow: { fullVerify: [{ name: 'uat-ac', command: verifyCommand, acIds: ['AC-1'] }] } }],
    octo: { watchChatIds: [] }, executor: { enabled: false, autoRun: false, timeoutMs: 10000 },
  }
  const report = '复验完成\n```json\n' + JSON.stringify({
    target: 'target-1', environment: 'uat', checked: ['fnd_1'], findings: [],
  }) + '\n```'
  const prepare = nodes => {
    succeeded(nodes, ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs',
      'deliver', 'await-deploy', 're-verify'], { deliver: { delivery: 'deployed' },
      're-verify': { report: '复验完成', deploymentKey: binding.key } })
    nodes.find(node => node.id === 'implement').ticketId = 'tkt_imp'
    nodes.find(node => node.id === 're-verify').ticketId = 'tkt_rev'
  }
  const ledger = makeLedger('converge', 3, { contract, prepare,
    findings: [{ id: 'fnd_1', fingerprint: 'fp1', category: 'code-defect', state: 'fixed', summary: 'bug',
      acIds: ['AC-1'], target: 'target-1', verifiedTarget: '' }] })
  const run = await migrated(t, {
    templateId: 'converge', ledger,
    files: {
      'live.json': live,
      'live-state.json': { schemaVersion: 1, cursor: 0, channelCursors: {}, runs: [], tickets: {
        tkt_imp: { id: 'tkt_imp', status: 'deployed', goalId: 'G-000001', links: { commit: 'target-1', deployment } },
        tkt_rev: { id: 'tkt_rev', status: 'closed', goalId: 'G-000001', completedAt: AT,
          links: { report: { text: report, at: AT } } },
      } },
    },
  })
  try {
    const result = await run.control.advanceLegacy()
    assert.deepEqual(result.goals[0].completedNodes, ['full-verify', 'final-check'])
    assert.equal(result.goals[0].completed, true)
    assert.equal(result.goals[0].endpoint, 'deployed')
    const runtimeLedger = JSON.parse(await readFile(
      join(run.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    const fullNode = runtimeLedger.nodes.find(node => node.id === 'full-verify')
    assert.equal(fullNode.status, 'succeeded')
    assert.equal(fullNode.outputs.deploymentKey, binding.key)
    assert.deepEqual(fullNode.outputs.acs, { total: 1, program: 1 })
    assert.match(fullNode.summary, /部署后全范围验证通过 1 项（1 条命令）/)
    const finalNode = runtimeLedger.nodes.find(node => node.id === 'final-check')
    assert.equal(finalNode.status, 'succeeded')
    assert.equal(finalNode.outputs.endpoint, 'deployed')
    assert.equal(finalNode.outputs.findings.verified, 1)
    assert.equal(runtimeLedger.findings[0].state, 'verified')
    assert.equal(runtimeLedger.findings[0].verifiedTarget, 'target-1')
    const refs = runtimeLedger.recordRefs.filter(ref => ref.kind === 'verification' && /^acfull-/.test(ref.id))
    assert.equal(refs.length, 1)
    const record = JSON.parse(await readFile(
      join(run.target, 'legacy/runtime/state/workflow/G-000001/records', `${refs[0].id}.json`), 'utf8'))
    assert.equal(record.acId, 'AC-1')
    assert.equal(record.result, 'passed')
    assert.equal(record.verifier.id, 'full-verify:uat-ac')
    assert.equal(record.deploymentKey, binding.key)
    assert.match(record.evidenceRefs[0], /^full-uat-ac-/)
    const artifact = await readFile(join(run.target, 'legacy/runtime/state/artifacts', record.evidenceRefs[0]), 'utf8')
    assert.match(artifact, /acResults/)
    assert.equal(runtimeLedger.status, 'completed')
  } finally { run.store.close() }
})

test('A0-A full-verify waits without configured commands, fails on bad command and final-check reopens bad re-verify report', async t => {
  const contract = contractOf({ acs: [AC] })
  const deployment = { state: 'success', commit: 'target-1', environment: 'uat',
    deploymentId: 'dep-1', completedAt: AT }
  const binding = deploymentBindingOf(deployment)
  const prepareFull = nodes => {
    succeeded(nodes, ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs',
      'deliver', 'await-deploy', 're-verify'], { deliver: { delivery: 'deployed' },
      're-verify': { report: '复验完成', deploymentKey: binding.key } })
    nodes.find(node => node.id === 'implement').ticketId = 'tkt_imp'
    nodes.find(node => node.id === 're-verify').ticketId = 'tkt_rev'
  }
  const baseTickets = {
    tkt_imp: { id: 'tkt_imp', status: 'deployed', goalId: 'G-000001', links: { commit: 'target-1', deployment } },
    tkt_rev: { id: 'tkt_rev', status: 'closed', goalId: 'G-000001', completedAt: AT,
      links: { report: { text: '复验完成', at: AT } } },
  }
  const missingConfig = await migrated(t, {
    templateId: 'converge', ledger: makeLedger('converge', 3, { contract, prepare: prepareFull }),
    tickets: baseTickets,
  })
  try {
    const result = await missingConfig.control.advanceLegacy()
    assert.equal(result.goals[0].waitingNodeId, 'full-verify')
    assert.match(result.goals[0].waiting, /没有配置部署后全范围验证命令/)
    const ledger = JSON.parse(await readFile(
      join(missingConfig.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    assert.equal(ledger.nodes.find(node => node.id === 'full-verify').status, 'waiting-human')
  } finally { missingConfig.store.close() }

  const repoDir = await mkdtemp(join(tmpdir(), 'legacy-program-repo-fail-'))
  t.after(() => rm(repoDir, { recursive: true, force: true }))
  const failing = await migrated(t, {
    templateId: 'converge', ledger: makeLedger('converge', 3, { contract, prepare: prepareFull }),
    files: {
      'live.json': { enabled: false, paused: false,
        repos: [{ id: 'web', name: 'Web', baseBranch: 'dev', repo: repoDir,
          gitlab: { targetBranch: 'dev' },
          workflow: { fullVerify: [{ name: 'bad', command: 'exit 7', acIds: ['AC-1'] }] } }],
        octo: { watchChatIds: [] }, executor: { enabled: false, autoRun: false, timeoutMs: 5000 } },
      'live-state.json': { schemaVersion: 1, cursor: 0, channelCursors: {}, runs: [], tickets: baseTickets },
    },
  })
  try {
    const result = await failing.control.advanceLegacy()
    assert.equal(result.goals[0].waitingNodeId, 'full-verify')
    assert.match(result.goals[0].waiting, /fullVerify bad 未正常完成（退出码 7）/)
    const ledger = JSON.parse(await readFile(
      join(failing.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    assert.equal(ledger.nodes.find(node => node.id === 'full-verify').status, 'waiting-external')
    assert.equal(ledger.status, 'active')
  } finally { failing.store.close() }

  const badReportText = '```json\n' + JSON.stringify({ environment: 'uat', findings: [], checked: [] }) + '\n```'
  const badReport = await migrated(t, {
    templateId: 'converge', ledger: makeLedger('converge', 3, { contract,
      prepare: nodes => {
        succeeded(nodes, ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs',
          'deliver', 'await-deploy', 're-verify','full-verify'], {'full-verify':{deploymentKey:binding.key}, deliver: { delivery: 'deployed' } })
        nodes.find(node => node.id === 'implement').ticketId = 'tkt_imp'
        nodes.find(node => node.id === 're-verify').ticketId = 'tkt_rev'
      } }),
    tickets: {
      ...baseTickets,
      tkt_rev: { id: 'tkt_rev', status: 'closed', goalId: 'G-000001', completedAt: AT,
        links: { report: { text: badReportText, at: AT } } },
    },
  })
  try {
    const result = await badReport.control.advanceLegacy()
    assert.equal(result.goals[0].waitingNodeId, 'final-check')
    assert.match(result.goals[0].waiting, /定向复验报告缺少 target/)
    const ledger = JSON.parse(await readFile(
      join(badReport.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    const reverify = ledger.nodes.find(node => node.id === 're-verify')
    assert.equal(reverify.status, 'pending')
    assert.equal(reverify.lastError.code, 'report-invalid')
    const finalNode = ledger.nodes.find(node => node.id === 'final-check')
    assert.equal(finalNode.status, 'waiting-external')
  } finally { badReport.store.close() }

  const noKey = await migrated(t, {
    templateId: 'converge', ledger: makeLedger('converge', 3, { contract,
      prepare: nodes => {
        succeeded(nodes, ['confirm-scope', 'test', 'merge-findings', 'implement', 'gates', 'review', 'validate-acs',
          'deliver', 'await-deploy', 're-verify'], { deliver: { delivery: 'deployed' },
          're-verify': { report: '复验完成' } })
        nodes.find(node => node.id === 'implement').ticketId = 'tkt_imp'
        nodes.find(node => node.id === 're-verify').ticketId = 'tkt_rev'
      } }),
    tickets: baseTickets,
  })
  try {
    const result = await noKey.control.advanceLegacy()
    assert.equal(result.goals[0].waitingNodeId, 'full-verify')
    assert.match(result.goals[0].waiting, /部署批次已变或身份未知/)
    const ledger = JSON.parse(await readFile(
      join(noKey.target, 'legacy/runtime/state/workflow/G-000001/state.json'), 'utf8'))
    for (const id of ['re-verify', 'full-verify']) {
      const node = ledger.nodes.find(entry => entry.id === id)
      assert.equal(node.status, 'pending')
      assert.equal(node.outputDigest, '')
      assert.match(node.lastError.reason, /部署批次已变或身份未知/)
    }
    assert.equal(ledger.nodes.find(entry => entry.id === 're-verify').ticketId, null)
  } finally { noKey.store.close() }
})
