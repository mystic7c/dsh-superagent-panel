import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { GoalStore } from './goals.js'
import { freezeCandidate } from './candidate.js'
import { recordGateAcEvidence } from './gate-evidence.js'
import { validateVerification } from './verification.js'
import { git } from './repo.js'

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

async function repoFixture() {
  const root = await mkdtemp(join(tmpdir(), 'sa-evidence-'))
  const repo = join(root, 'repo')
  await mkdir(join(repo, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(repo, 'docs/specs/use-cases/int.md'), SPEC)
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
  store.engine = { readConfig: () => ({ config }), state: { tickets } }
  const goal = await store.open(await store.addDraft({
    objective: '整合多个子候选', repo: 'web', env: 'uat', scope: [],
  }, config), config)
  await store.confirmWorkflowTarget(goal, { target: baseline, actor: { kind: 'human', id: 'u1' },
    requestId: 'confirm-int-1', expectedRevision: 1, expectedTarget: '' })
  const ledger = store.workflowStore(store.get(goal.id))
  await ledger.atomic(state => {
    if (!(state.nodes ?? []).some(node => node?.taskRole === 'implement')) {
      state.nodes = [...(state.nodes ?? []), { id: 'implement', kind: 'bot', taskRole: 'implement',
        deliverable: 'change', status: 'pending', ticketId: null, outputs: {} }]
    }
    return state
  })
  return { root, repo, baseline, store, config, goal, stateDir, tickets }
}

async function childOf(fx, name, file = `${name}.txt`, content = `${name}\n`) {
  const dir = join(fx.root, `work-${name}`)
  await git(['worktree', 'add', '--detach', dir, fx.baseline], fx.repo)
  await writeFile(join(dir, file), content)
  const candidate = await freezeCandidate({ cwd: dir, baseSha: fx.baseline, ticketId: name, at: '2026-12-20T00:00:00.000Z' })
  await git(['worktree', 'remove', '--force', dir], fx.repo)
  return candidate
}

function setEngine(fx, extra = {}) {
  fx.store.engine = { readConfig: () => ({ config: fx.config }), state: { tickets: fx.tickets }, ...extra }
}

function ticketOf(fx, ticketId, candidate, overrides = {}) {
  fx.tickets[ticketId] = {
    id: ticketId, goalId: fx.goal.id, status: 'in_progress',
    workflow: { goalId: fx.goal.id, nodeId: 'implement' },
    workflowHold: { candidate: JSON.parse(JSON.stringify(candidate)) },
    links: {}, ...overrides,
  }
  return fx.tickets[ticketId]
}

async function recordChildViaGate(fx, candidate, ticketId, { rows, at } = {}) {
  if (!fx.tickets[ticketId]) ticketOf(fx, ticketId, candidate)
  const ledger = fx.store.workflowStore(fx.store.get(fx.goal.id))
  await ledger.atomic(state => {
    state.contract = { ...state.contract, target: candidate.commit }
    const impl = (state.nodes ?? []).find(node => node.taskRole === 'implement')
    if (impl) {
      impl.ticketId = ticketId
      impl.outputs = { ...(impl.outputs ?? {}), candidate: JSON.parse(JSON.stringify(candidate)) }
    }
    return state
  })
  const gate = {
    name: 'unit', command: 'test', state: 'passed', exitCode: 0, at: at ?? '2026-12-20T00:01:00.000Z',
    output: '```json\n' + JSON.stringify({ acResults: rows ?? [
      { acId: 'AC-INT-001', result: 'passed' }, { acId: 'AC-INT-002', result: 'passed' },
    ] }) + '\n```',
  }
  const repo = { gates: [{ name: 'unit', command: 'test', acIds: ['AC-INT-001', 'AC-INT-002'] }] }
  const engine = { stateDir: fx.stateDir, goals: fx.store, state: { tickets: fx.tickets }, readConfig: () => ({ config: fx.config }) }
  const result = await recordGateAcEvidence({
    engine, repo, run: { id: `run-${ticketId}`, ticketId, candidate: JSON.parse(JSON.stringify(candidate)) },
    ticket: fx.tickets[ticketId], gates: [gate],
  })
  await ledger.atomic(state => { state.contract = { ...state.contract, target: fx.baseline }; return state })
  assert.equal(result.ok, true, JSON.stringify(result))
  const records = (await ledger.listRecords('verification')).records.filter(record => record.candidate?.id === candidate.id)
  return {
    records, verificationRef: records[0]?.id, ticketId,
    source: { kind: 'ticket', id: ticketId, ticketId, goalId: fx.goal.id },
  }
}

function childInput(candidate, binding) {
  return {
    id: candidate.id, commit: candidate.commit, tree: candidate.tree, digest: candidate.digest,
    baseSha: candidate.baseSha, ticketId: binding.ticketId, source: binding.source, verificationRef: binding.verificationRef,
  }
}

async function invalidReason(fx, children, requestId) {
  const error = await fx.store.createIntegrationCandidate(fx.goal, {
    children, expectedRevision: 1, expectedTarget: fx.baseline, requestId,
  }).then(() => null, caught => caught)
  assert.ok(error, 'candidate must be rejected')
  assert.equal(error.httpStatus, 409)
  assert.equal(error.i18n?.code ?? error.code, 'integration.invalid-child')
  return error.i18n?.values?.reason
}

test('AC-INTEGRATION-EVIDENCE-01 gate evidence binds authoritative candidate and ticket source', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const a = await childOf(fx, 'a')
  ticketOf(fx, 'T-1', a)
  const binding = await recordChildViaGate(fx, a, 'T-1')
  assert.equal(binding.records.length, 2)
  for (const record of binding.records) {
    assert.deepEqual(record.candidate, {
      id: a.id, commit: a.commit, tree: a.tree, digest: a.digest, baseSha: a.baseSha,
    })
    assert.equal(record.ticketId, 'T-1')
    assert.deepEqual(record.source, { kind: 'ticket', id: 'T-1', ticketId: 'T-1', goalId: fx.goal.id })
    assert.equal(record.target, a.commit)
  }
  const legacy = validateVerification({
    acId: 'AC-INT-001', acDigest: binding.records[0].acDigest, contractRevision: 1,
    specDigest: binding.records[0].specDigest, target: a.commit, environment: 'uat',
    verifier: { kind: 'program', id: 'gate:unit' }, method: 'gate:unit', observed: 'ok',
    evidenceRefs: binding.records[0].evidenceRefs, result: 'passed', at: new Date().toISOString(), attempt: 'x',
  }, fx.store.workflowView(fx.store.get(fx.goal.id)).contract, { requireBinding: true })
  assert.equal(legacy.ok, false)
  // A missing authoritative ledger ticket rejects the whole write batch.
  const b = await childOf(fx, 'b')
  delete fx.tickets['T-1']
  fx.tickets['T-ghost'] = ticketOf(fx, 'T-ghost', b)
  const before = (await fx.store.workflowStore(fx.store.get(fx.goal.id)).listRecords('verification')).records.length
  const ledger = fx.store.workflowStore(fx.store.get(fx.goal.id))
  await ledger.atomic(state => { state.contract = { ...state.contract, target: b.commit }; return state })
  const failed = await recordGateAcEvidence({
    engine: { stateDir: fx.stateDir, goals: fx.store, state: { tickets: fx.tickets } }, repo: { gates: [{ name: 'unit', command: 'test', acIds: ['AC-INT-001', 'AC-INT-002'] }] },
    run: { id: 'run-forged', ticketId: 'T-ghost', candidate: b }, ticket: { id: 'T-ghost', goalId: fx.goal.id, workflow: { goalId: fx.goal.id, nodeId: 'implement' }, workflowHold: { candidate: b } },
    gates: [{ name: 'unit', command: 'test', state: 'passed', exitCode: 0, at: '2026-12-20T00:03:00.000Z',
      output: '```json\n' + JSON.stringify({ acResults: [{ acId: 'AC-INT-001', result: 'passed' }, { acId: 'AC-INT-002', result: 'passed' }] }) + '\n```' }],
  })
  await ledger.atomic(state => { state.contract = { ...state.contract, target: fx.baseline }; return state })
  assert.equal(failed.ok, false)
  assert.equal((await ledger.listRecords('verification')).records.length, before)
})

test('AC-INTEGRATION-EVIDENCE-02 real child evidence passes integration and child sources are copied from persisted records', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  ticketOf(fx, 'T-1', a)
  ticketOf(fx, 'T-2', b)
  const bindingA = await recordChildViaGate(fx, a, 'T-1')
  const bindingB = await recordChildViaGate(fx, b, 'T-2')
  await fx.store.refreshWorkflow(fx.goal)
  const view = fx.store.workflowView(fx.store.get(fx.goal.id))
  assert.deepEqual(view.integration.eligibleChildren.map(child => child.id).sort(), [a.id, b.id].sort())
  const eligibleA = view.integration.eligibleChildren.find(child => child.id === a.id)
  assert.equal(eligibleA.ticketId, 'T-1')
  assert.deepEqual(eligibleA.source, bindingA.source)
  assert.equal(eligibleA.verificationRef, bindingA.verificationRef)
  const created = await fx.store.createIntegrationCandidate(fx.goal, {
    children: [childInput(b, bindingB), childInput(a, bindingA)],
    expectedRevision: 1, expectedTarget: fx.baseline, requestId: 'int-evi-1',
  })
  const childA = created.candidate.children.find(child => child.id === a.id)
  assert.equal(childA.ticketId, 'T-1')
  assert.deepEqual(childA.source, bindingA.source)
})

test('AC-INTEGRATION-EVIDENCE-02 child anti-forgery matrix rejects missing/forged/unbound/unknown/superseded/identity/drift/revoked', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const a = await childOf(fx, 'a')
  const b = await childOf(fx, 'b')
  ticketOf(fx, 'T-1', a)
  ticketOf(fx, 'T-2', b)
  const bindingA = await recordChildViaGate(fx, a, 'T-1')
  const bindingB = await recordChildViaGate(fx, b, 'T-2')
  const ledger = fx.store.workflowStore(fx.store.get(fx.goal.id))

  const omitted = { ...childInput(a, bindingA), source: undefined }
  assert.equal(await invalidReason(fx, [omitted, childInput(b, bindingB)], 'ev-omitted'), 'integration.child-source-missing')
  const missingTicket = { ...childInput(a, bindingA), ticketId: undefined }
  assert.equal(await invalidReason(fx, [missingTicket, childInput(b, bindingB)], 'ev-missing-ticket'), 'integration.child-source-missing')
  const forged = { ...childInput(a, bindingA), source: { ...bindingA.source, id: 'T-9', ticketId: 'T-9' } }
  assert.equal(await invalidReason(fx, [forged, childInput(b, bindingB)], 'ev-forged'), 'integration.child-source-forged')
  const forgedTicket = { ...childInput(a, bindingA), ticketId: 'T-9', source: { ...bindingA.source, id: 'T-9', ticketId: 'T-9' } }
  assert.equal(await invalidReason(fx, [forgedTicket, childInput(b, bindingB)], 'ev-forged-ticket'), 'integration.child-source-forged')

  const treeMismatch = { ...childInput(a, bindingA), tree: 'f'.repeat(40) }
  assert.equal(await invalidReason(fx, [treeMismatch, childInput(b, bindingB)], 'ev-tree'), 'integration.child-identity-mismatch')
  const commitMismatch = { ...childInput(a, bindingA), commit: 'f'.repeat(40) }
  assert.equal(await invalidReason(fx, [commitMismatch, childInput(b, bindingB)], 'ev-commit'), 'integration.child-identity-mismatch')

  // A bound record whose candidate digest/id do not match git is drift.
  const fake = { ...a, digest: 'f'.repeat(64), id: `cand_${'f'.repeat(16)}` }
  ticketOf(fx, 'T-fake', fake)
  const bindingFake = await recordChildViaGate(fx, fake, 'T-fake')
  assert.equal(await invalidReason(fx, [childInput(fake, bindingFake), childInput(b, bindingB)], 'ev-drift'), 'integration.child-drift')

  // Unbound persisted evidence with the same candidate identity rejects.
  await ledger.appendRecord({
    id: 'ver-unbound', kind: 'verification', at: '2026-12-20T00:04:00.000Z', result: 'passed', target: a.commit,
    candidate: { id: a.id, commit: a.commit, tree: a.tree, digest: a.digest, baseSha: a.baseSha },
    acIds: ['AC-INT-001', 'AC-INT-002'], evidenceRefs: ['ver-unbound.log'],
  })
  assert.equal(await invalidReason(fx, [childInput(a, bindingA), childInput(b, bindingB)], 'ev-unbound'), 'integration.child-source-unbound')
  await rm(ledger.recordPath('ver-unbound'), { force: true })
  await ledger.atomic(state => {
    state.recordRefs = state.recordRefs.filter(ref => ref.id !== 'ver-unbound')
    return state
  })

  // Ticket superseded after the verification record was written.
  fx.tickets['T-1'].status = 'superseded'
  fx.tickets['T-1'].supersededBy = 'T-9'
  assert.equal(await invalidReason(fx, [childInput(a, bindingA), childInput(b, bindingB)], 'ev-superseded-ticket'), 'integration.child-superseded')
  delete fx.tickets['T-1'].supersededBy
  fx.tickets['T-1'].status = 'in_progress'

  // Unknown ticket in the authoritative ledger.
  const savedTicket = fx.tickets['T-1']
  delete fx.tickets['T-1']
  assert.equal(await invalidReason(fx, [childInput(a, bindingA), childInput(b, bindingB)], 'ev-unknown'), 'integration.child-source-unknown')
  fx.tickets['T-1'] = savedTicket

  // Authoritative ticket validation is fail-closed: missing or mismatched identity/workflow fields never pass.
  const malformedTicketCases = [
    ['id-missing', ticket => { delete ticket.id }],
    ['id-other', ticket => { ticket.id = 'T-other' }],
    ['goalId-missing', ticket => { delete ticket.goalId }],
    ['goalId-other', ticket => { ticket.goalId = 'G-other' }],
    ['workflow-missing', ticket => { delete ticket.workflow }],
    ['workflow-goalId-missing', ticket => { delete ticket.workflow.goalId }],
    ['workflow-goalId-other', ticket => { ticket.workflow.goalId = 'G-other' }],
    ['nodeId-missing', ticket => { delete ticket.workflow.nodeId }],
    ['nodeId-other', ticket => { ticket.workflow.nodeId = 'gates' }],
  ]
  for (const [label, mutate] of malformedTicketCases) {
    fx.tickets['T-1'] = JSON.parse(JSON.stringify(savedTicket))
    mutate(fx.tickets['T-1'])
    assert.equal(await invalidReason(fx, [childInput(a, bindingA), childInput(b, bindingB)], `ev-ticket-${label}`),
      'integration.child-source-unknown', label)
  }
  fx.tickets['T-1'] = JSON.parse(JSON.stringify(savedTicket))
  // The implement node itself must exist in the workflow ledger for the nodeId binding to be meaningful.
  await ledger.atomic(state => {
    state.nodes = (state.nodes ?? []).filter(node => node.taskRole !== 'implement')
    return state
  })
  assert.equal(await invalidReason(fx, [childInput(a, bindingA), childInput(b, bindingB)], 'ev-implement-missing'),
    'integration.child-source-unknown')
  await ledger.atomic(state => {
    state.nodes = [...(state.nodes ?? []), { id: 'implement', kind: 'bot', taskRole: 'implement',
      deliverable: 'change', status: 'succeeded', ticketId: 'T-1', outputs: { candidate: a } }]
    return state
  })

  // A later failed verification revokes the child.
  await recordChildViaGate(fx, a, 'T-1', {
    at: '2026-12-20T00:05:00.000Z',
    rows: [{ acId: 'AC-INT-001', result: 'failed', observed: 'regressed' }, { acId: 'AC-INT-002', result: 'passed' }],
  })
  assert.equal(await invalidReason(fx, [childInput(a, bindingA), childInput(b, bindingB)], 'ev-revoked'), 'integration.child-verification-revoked')
  assert.equal(fx.store.workflowView(fx.store.get(fx.goal.id)).integration.items.length, 0)
  const rejections = await ledger.listRecords('integration-rejection')
  assert.ok(rejections.records.some(record => record.details?.reason === 'integration.child-source-forged'))
})

test('AC-INTEGRATION-EVIDENCE-03 workflow store exclusive transaction and atomic batch append leave no partial records', async t => {
  const fx = await repoFixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const ledger = fx.store.workflowStore(fx.store.get(fx.goal.id))
  const base = { kind: 'verification', at: '2026-12-20T00:01:00.000Z', result: 'passed', target: fx.baseline }
  await ledger.exclusive(async () => {
    await ledger.appendRecord({ id: 'ver-exclusive', ...base, acId: 'AC-INT-001', evidenceRefs: ['x.log'] })
    await ledger.atomic(state => { state.revision = Number(state.revision); return state })
  })
  assert.ok(await ledger.getRecord('ver-exclusive'))
  await assert.rejects(ledger.appendRecords([
    { id: 'ver-batch-a', ...base, acId: 'AC-INT-001', evidenceRefs: ['a.log'] },
    { id: 'ver-batch-a', ...base, acId: 'AC-INT-002', evidenceRefs: ['b.log'] },
  ]), error => error.status === 409)
  assert.equal(await ledger.getRecord('ver-batch-a'), undefined)
})
