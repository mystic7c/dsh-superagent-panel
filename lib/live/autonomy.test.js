import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { GoalStore } from './goals.js'
import { Engine } from './engine.js'
import { WorkflowStore } from './workflow-store.js'
import { buildContract, evaluateAcs } from './verification.js'
import { inputDigestsOf, advanceWorkflow } from './workflow-run.js'
import { instantiateNodes, templateOf } from './workflow.js'
import { deploymentBindingOf } from './deployment.js'
import { installLegacyDecisionDefaults } from './legacy-decision-defaults.js'

installLegacyDecisionDefaults()

const SPEC = [
  '## UC-AUTO 自主推进',
  'AC-AUTO-001 AC-AUTO-002',
  '',
  '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| AC-AUTO-001 | 自动确认 | 开启自主推进 | 推进工作流 | 契约范围自动确认并留下记录 | 单测 |',
  '| AC-AUTO-002 | 自动验证 | 复核与闸门通过 | 推进工作流 | 非人工 AC 写入验证记录 | 单测 |',
].join('\n')

const MANUAL_SPEC = SPEC.replace('| AC-AUTO-002 | 自动验证 | 复核与闸门通过 | 推进工作流 | 非人工 AC 写入验证记录 | 单测 |',
  '| AC-AUTO-002 | 人工验收 | 人工确认 | 验收 | 通过 | 人工 |')

async function goalFixture({ spec = SPEC, workflow = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'autonomy-goals-'))
  if (spec) {
    await mkdir(join(root, 'docs/specs/use-cases'), { recursive: true })
    await writeFile(join(root, 'docs/specs/use-cases/auto.md'), spec)
  }
  const store = new GoalStore({ stateDir: join(root, 'state') })
  await store.load()
  const config = { executor: { allowMerge: true }, repos: [{ id: 'web', name: 'Web', repo: root, bots: ['bot1'],
    workflow: workflow ? { enabled: true, template: 'change', templateVersion: 4, nodeBots: { 'review-code': 'bot1' } } : {} }],
  defaultRepo: 'web' }
  return { root, store, config, cleanup: () => rm(root, { recursive: true, force: true }) }
}

test('自主推进：契约范围自动确认写入带审计的决定，不伪造 target', async t => {
  const f = await goalFixture()
  t.after(() => f.cleanup())
  const goal = await f.store.open(await f.store.addDraft({
    objective: '让自主推进跑通', repo: 'web', env: 'uat', scope: [], autonomy: true,
  }, f.config), f.config)
  assert.equal(goal.workflowRef.template, 'change')
  assert.equal(goal.autonomy.enabled, true)
  const view = await f.store.confirmWorkflowScope(goal, { actor: { kind: 'program', id: 'goal-autonomy', source: 'autonomy' } })
  assert.ok(view.contract.confirmedAt)
  assert.equal(view.contract.target, '')
  const records = await f.store.workflowStore(goal).listRecords('decision')
  const confirm = records.records.find(record => record.decision === 'confirm')
  assert.equal(confirm.auto, true)
  assert.equal(confirm.actor.id, 'goal-autonomy')
  assert.equal(confirm.target, '')
  assert.ok((f.store.get(goal.id).activity ?? []).some(entry => entry.textI18n?.code === 'goals.activity.auto-confirm'))
})

test('自主推进：规格漂移时拒绝自动确认，保持等待人工', async t => {
  const f = await goalFixture()
  t.after(() => f.cleanup())
  const goal = await f.store.open(await f.store.addDraft({
    objective: '规格变化后停下', repo: 'web', env: 'uat', scope: [], autonomy: true,
  }, f.config), f.config)
  await writeFile(join(f.root, 'docs/specs/use-cases/auto.md'), SPEC.replace('契约范围自动确认并留下记录', '契约范围自动确认、留下记录并冻结 AC'))
  await f.store.refreshSpecs(f.config, { force: true })
  await assert.rejects(() => f.store.confirmWorkflowScope(goal, { actor: { kind: 'program', id: 'goal-autonomy' } }),
    error => error.code === 'goals.contract-scope-spec-drift' || /规格已变/.test(error.message))
  assert.equal(f.store.workflowView(goal).contract.confirmedAt, null)
})

test('自主推进：绑定候选追加 auto 决定且不递增契约修订（不重开已完成节点）', async t => {
  const f = await goalFixture()
  t.after(() => f.cleanup())
  const goal = await f.store.open(await f.store.addDraft({
    objective: '自动绑定候选', repo: 'web', env: 'uat', scope: [], autonomy: true,
  }, f.config), f.config)
  await f.store.confirmWorkflowScope(goal)
  const before = f.store.workflowView(goal).contract.revision
  const view = await f.store.bindWorkflowCandidate(goal, { candidate: 'abc1234', auto: true, reason: 'goal-autonomy',
    actor: { kind: 'program', id: 'goal-autonomy', source: 'autonomy' } })
  assert.equal(view.contract.target, 'abc1234')
  assert.equal(view.contract.revision, before, 'D-15：候选切换只更新 target，不递增 revision')
  const bind = (await f.store.workflowStore(goal).listRecords('decision')).records.find(record => record.decision === 'bind-candidate')
  assert.equal(bind.auto, true)
  assert.equal(bind.reason, 'goal-autonomy')
  assert.equal(bind.contractRevision, before)
})

test('D-14：候选绑定 requestId 幂等、同键冲突拒绝，expected 不匹配不落账', async t => {
  const f = await goalFixture()
  t.after(() => f.cleanup())
  const goal = await f.store.open(await f.store.addDraft({
    objective: '自动绑定候选', repo: 'web', env: 'uat', scope: [], autonomy: true,
  }, f.config), f.config)
  const confirmed = await f.store.confirmWorkflowScope(goal)
  const revision = confirmed.contract.revision
  const request = { candidate: 'abc1234', expectedRevision: revision, expectedTarget: '',
    requestId: 'auto-bind-1', auto: true, reason: 'goal-autonomy',
    actor: { kind: 'program', id: 'goal-autonomy', source: 'autonomy' } }
  const first = await f.store.bindWorkflowCandidate(goal, request)
  assert.equal(first.contract.target, 'abc1234')
  await f.store.bindWorkflowCandidate(goal, request)
  const ledger = f.store.workflowStore(f.store.get(goal.id))
  let binds = (await ledger.listRecords('decision')).records.filter(record => record.decision === 'bind-candidate')
  assert.equal(binds.length, 1, '同 requestId 同 payload 重放不得追加第二条决定')
  assert.deepEqual(binds[0].request, { candidate: 'abc1234', expectedRevision: revision, expectedTarget: '' })
  assert.equal(binds[0].id.startsWith('bindreq-'), true)
  await assert.rejects(() => f.store.bindWorkflowCandidate(f.store.get(goal.id), { ...request, candidate: 'def5678' }),
    error => error.code === 'goals.bind-request-conflict' || /请求内容不同/.test(error.message))
  await assert.rejects(() => f.store.bindWorkflowCandidate(f.store.get(goal.id), {
    candidate: 'def5678', expectedRevision: revision, expectedTarget: '', requestId: 'auto-bind-2',
  }), error => error.code === 'goals.candidate-changed-bind' || /候选已变/.test(error.message))
  await assert.rejects(() => f.store.bindWorkflowCandidate(f.store.get(goal.id), {
    candidate: 'def5678', expectedRevision: revision + 1, expectedTarget: 'abc1234', requestId: 'auto-bind-3',
  }), error => error.code === 'goals.contract-revision-changed-bind' || /契约修订已变/.test(error.message))
  const finalView = f.store.workflowView(f.store.get(goal.id))
  assert.equal(finalView.contract.target, 'abc1234')
  assert.equal(finalView.contract.revision, revision)
  binds = (await ledger.listRecords('decision')).records.filter(record => record.decision === 'bind-candidate')
  assert.equal(binds.length, 1, '过期 expected 不得覆盖已绑定候选')
})

test('自主推进：自举规格合入后同一目标自动挂接工作流', async t => {
  const f = await goalFixture({ spec: '' })
  t.after(() => f.cleanup())
  const goal = await f.store.open(await f.store.addDraft({
    objective: '补齐规格后接工作流', repo: 'web', env: 'uat', scope: [], autonomy: true,
  }, f.config), f.config)
  assert.equal(goal.workflowRef, undefined)
  assert.equal(goal.phase, 'bootstrap')
  await mkdir(join(f.root, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(f.root, 'docs/specs/use-cases/auto.md'), SPEC)
  await f.store.refreshSpecs(f.config, { force: true })
  await f.store.tick({ config: f.config, tickets: [], deployments: [], runs: [] })
  const live = f.store.get(goal.id)
  assert.equal(live.workflowRef?.template, 'change')
  assert.equal(live.phase, 'testing')
  assert.equal(live.workflowAttachPending, undefined)
  assert.ok(await readFile(join(f.store.stateDir, 'workflow', goal.id, 'state.json'), 'utf8'))
})

test('自主推进：工作流控制器自动确认契约范围并派发设计节点', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'autonomy-advance-'))
  try {
    const store = new WorkflowStore({ stateDir: dir, goalId: 'g-auto' })
    await store.load()
    await store.claim('test-instance')
    const template = templateOf('change', 4)
    const contract = buildContract({ revision: 1, specDigest: 'spec-1', acs: [{ id: 'AC-1', title: 't', evidence: '单测' }] })
    await store.atomic(state => {
      state.template = { id: template.id, version: template.version, digest: template.digest }
      state.nodes = instantiateNodes(template)
      state.contract = { ...contract, target: '', environment: 'test', confirmedAt: null, confirmationRef: '' }
      state.status = 'active'
      return state
    })
    const created = []
    let confirmCalls = 0
    const engine = {
      stateDir: dir, state: { tickets: {}, runs: [] }, ctx: {},
      goals: {
        addActivity: async () => {},
        refreshWorkflow: async () => ({ outcome: 'pending', counts: { passed: 0, failed: 0, pending: 1 } }),
        confirmWorkflowScope: async (goal, payload) => {
          confirmCalls += 1
          assert.equal(payload.actor.kind, 'program')
          await store.atomic(state => {
            state.contract = { ...state.contract, confirmedAt: new Date().toISOString(), confirmationRef: 'dec-auto',
              confirmedBy: payload.actor }
            return state
          })
          return { contract: store.ensureLoaded().contract }
        },
      },
    }
    const goal = { id: 'g-auto', title: '自动推进', repo: 'r1', autonomy: { enabled: true },
      workflowRef: { contractRevision: 1, template: 'change', templateVersion: 4 }, state: 'active', mode: 'loop' }
    const createTicket = async ({ engine: eng, workflow }) => {
      const ticket = { id: `tkt-${created.length + 1}`, status: 'queued', workflow, links: {} }
      eng.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    await advanceWorkflow({ engine, goal, store, deps: { createTicket, execute: async () => {} } })
    assert.equal(created[0].workflow.nodeId, 'draft-requirements')
    created[0].status = 'closed'
    created[0].links.report = { text: '需求已在 docs/specs 中覆盖：AC-1\n```json\n{"scope":"范围","acIds":["AC-1"],"uxd":{"flows":["f"],"states":["s"],"copy":["c"],"accessibility":["a"]},"ddd":{"contexts":["c"],"invariants":["i"],"transactions":["t"],"crossDomain":["x"]},"layers":{"host":["lib/a.js"],"client":[]},"riskLevel":"M","risks":[],"steps":["实现"],"verification":["AC-1 单测"],"openQuestions":[]}\n```' }
    engine.state.runs.push({ id: 'run-draft', ticketId: created[0].id, worker: { usage: { total_tokens: 0 } } })
    await advanceWorkflow({ engine, goal, store, deps: { createTicket, execute: async () => {} } })
    assert.equal(confirmCalls, 1)
    const state = store.ensureLoaded()
    assert.equal(state.nodes.find(node => node.id === 'confirm-contract').status, 'succeeded')
    assert.equal(state.nodes.find(node => node.id === 'confirm-contract').summary, '已确认契约范围')
    assert.equal(created[1]?.workflow.nodeId, 'design-solution')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('自主推进：复核与闸门通过后自动写入非人工 AC 验证记录并推进验证节点', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'autonomy-verify-'))
  try {
    for (const [spec, expectRecords, expectState] of [[SPEC, 2, 'succeeded'], [MANUAL_SPEC, 1, 'waiting-human']]) {
      const store = new WorkflowStore({ stateDir: dir, goalId: `g-verify-${expectRecords}` })
      await store.listRecords // keep import path simple
      await store.load?.()
      // Recreate each iteration cleanly in a unique subdirectory.
      const sub = join(dir, `run-${expectRecords}`)
      const inner = new WorkflowStore({ stateDir: sub, goalId: `g-verify-${expectRecords}` })
      await inner.load()
      await inner.claim('test-instance')
      const template = templateOf('change', 4)
      const acs = spec === SPEC
        ? [{ id: 'AC-AUTO-001', title: '自动确认', evidence: '单测', kind: 'E' },
            { id: 'AC-AUTO-002', title: '自动验证', evidence: '单测', kind: 'E' }]
        : [{ id: 'AC-AUTO-001', title: '自动确认', evidence: '单测', kind: 'E' },
            { id: 'AC-AUTO-002', title: '人工验收', evidence: '人工', kind: 'E' }]
      const contract = buildContract({ revision: 1, specDigest: 'spec-1', acs })
      const target = 'a'.repeat(40)
      const candidate = { id: 'cand-1', commit: target, tree: 'b'.repeat(40), digest: 'c'.repeat(64), baseSha: 'd'.repeat(40) }
      await inner.atomic(state => {
        state.template = { id: template.id, version: template.version, digest: template.digest }
        state.nodes = instantiateNodes(template)
        state.contract = { ...contract, target, environment: 'test', confirmedAt: '2026-01-01T00:00:00Z', confirmationRef: 'dec-1' }
        state.status = 'active'
        for (const node of state.nodes) {
          if (['draft-requirements', 'confirm-contract', 'design-solution', 'design-solution', 'implement', 'gates', 'review'].includes(node.id)) {
            node.status = 'succeeded'
            node.attempt = 1
            node.inputDigest = ''
            node.outputDigest = `out-${node.id}`
          }
        }
        const confirm = state.nodes.find(node => node.id === 'confirm-contract')
        confirm.outputDigest = target
        confirm.outputRefs = ['dec-1']
        const implement = state.nodes.find(node => node.id === 'implement')
        implement.outputs = { candidate }
        implement.ticketId = 'tkt-impl'
        const gates = state.nodes.find(node => node.id === 'gates')
        gates.outputs = { candidate }
        gates.ticketId = 'tkt-gates'
        const review = state.nodes.find(node => node.id === 'review')
        const reviewJson = { verdict: 'pass', evidenceRefs: ['review.log'],
          dimensions: {
            architecture: { verdict: 'pass', findings: [] }, contract: { verdict: 'pass', findings: [] },
            ux: { verdict: 'pass', findings: [] }, dataEffects: { verdict: 'pass', findings: [] },
          },
          scenarios: acs.map(ac => ac.id) }
        review.outputs = { report: `独立复核通过\n\`\`\`json\n${JSON.stringify(reviewJson)}\n\`\`\``, candidate }
        review.ticketId = 'tkt-review'
        review.outputDigest = 'review-digest-1'
        const digests = inputDigestsOf({ nodes: state.nodes, contract: state.contract, revision: state.revision })
        for (const node of state.nodes) {
          if (node.status === 'succeeded') node.inputDigest = digests[node.id]
        }
        return state
      })
      const ticket = { id: 'tkt-impl', goalId: `g-verify-${expectRecords}`, status: 'workflow-held',
        workflow: { goalId: `g-verify-${expectRecords}`, nodeId: 'implement' }, workflowHold: { candidate }, links: {} }
      const viewPassed = spec === SPEC
      const engine = {
        stateDir: sub, state: { tickets: { 'tkt-impl': ticket },
          runs: [{ id: 'run-gates-1', ticketId: 'tkt-gates', status: 'succeeded', startedAt: '2026-01-01T00:00:00Z' }] },
        operations: { loaded: true, list: () => [{ id: 'run-gates-1', ticketId: 'tkt-gates', status: 'succeeded',
          startedAt: '2026-01-01T00:00:00Z', gates: [{ name: 'method:trace', check: 'builtin:trace',
            command: 'builtin:trace', state: 'passed', exitCode: 0, at: '2026-01-01T00:00:01Z' }] }] },
        ctx: {},
        goals: {
          addActivity: async () => {},
          refreshWorkflow: async () => viewPassed
            ? { outcome: 'passed', counts: { passed: 2, failed: 0, pending: 0, acceptedWithExceptions: 0 } }
            : { outcome: 'incomplete', counts: { passed: 1, failed: 0, pending: 1, acceptedWithExceptions: 0 } },
        },
      }
      const goal = { id: `g-verify-${expectRecords}`, title: '自动验证', repo: 'r1', env: 'test',
        autonomy: { enabled: true }, workflowRef: { contractRevision: 1, template: 'change', templateVersion: 4 },
        state: 'active', mode: 'loop' }
      const result = await advanceWorkflow({ engine, goal, store: inner,
        view: spec === SPEC ? { outcome: 'incomplete', counts: { passed: 0, failed: 0, pending: 2 } }
          : { outcome: 'incomplete', counts: { passed: 0, failed: 0, pending: 2 } },
        deps: { createTicket: async ({ workflow }) => { throw new Error('unexpected ticket for ' + workflow.nodeId) }, execute: async () => {} } })
      const records = (await inner.listRecords('verification')).records
      assert.equal(records.length, expectRecords, JSON.stringify({ spec: expectRecords, records }))
      assert.ok(records.every(record => record.verifier.kind === 'judge' && record.target === target
        && record.evidenceRefs.length === 1))
      assert.ok(records.every(record => record.acId !== 'AC-AUTO-002' || spec === SPEC))
      const evaluation = evaluateAcs({ contract: inner.ensureLoaded().contract, records, target,
        evidenceAvailable: ref => existsSync(join(sub, 'artifacts', ref)) })
      assert.equal(evaluation.outcome, spec === SPEC ? 'passed' : 'incomplete', JSON.stringify(evaluation))
      const node = inner.ensureLoaded().nodes.find(entry => entry.id === 'validate-acs')
      assert.equal(node.status, expectState, JSON.stringify({ result, node }))
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('自主推进预检：缺执行器/合并/令牌时阻断，配置齐全时通过并可开启', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'preflight-'))
  const previous = process.env.GITHUB_TOKEN
  try {
    const repoDir = join(dir, 'repo')
    await mkdir(join(repoDir, 'docs/specs/use-cases'), { recursive: true })
    await writeFile(join(repoDir, 'docs/specs/use-cases/auto.md'), SPEC)
    const writeConfig = async overrides => writeFile(join(dir, 'live.json'), JSON.stringify({
      enabled: false,
      executor: { enabled: true, autoRun: true, allowPush: true, allowMerge: true, autoRetry: true, ...overrides.executor },
      repos: [{ id: 'web', name: 'Web', repo: repoDir, enabled: true, acceptance: 'merged', bots: ['bot1'],
        gates: [{ name: 'syntax', command: 'node --check index.js' }],
        gitlab: { baseUrl: 'https://github.com', project: 'owner/repo', targetBranch: 'develop', createMr: 'push' },
        workflow: { enabled: true, template: 'change', nodeBots: { 'review-code': 'bot1' } } }],
    }, null, 2))
    await writeConfig({ executor: { allowMerge: false } })
    delete process.env.GITHUB_TOKEN
    const broken = new Engine({ stateDir: dir, log: () => {} })
    await broken.load()
    const pre = await broken.autonomyPreflight({ repoId: 'web', scope: [] })
    assert.ok(pre.blockers.includes('executor'))
    assert.ok(pre.blockers.includes('auth'))
    await assert.rejects(() => broken.openGoal({ objective: '自主推进受阻', repo: 'web', env: 'uat', autonomy: true }),
      error => error.i18n?.code === 'engine.autonomy-preflight-blocked')

    await writeConfig({})
    process.env.GITHUB_TOKEN = 'test-token'
    const good = new Engine({ stateDir: dir, log: () => {} })
    await good.load()
    const preflight = await good.autonomyPreflight({ repoId: 'web', scope: [] })
    assert.equal(preflight.ready, true, JSON.stringify(preflight))
    const draft = await good.goalDraft({ objective: '自主推进通过预检', repo: 'web', env: 'uat', scope: ['UC-AUTO'], autonomy: true })
    assert.equal(draft.preflight.ready, true)
    assert.equal(draft.autonomy, true)
    const opened = await good.openGoal({ draft })
    assert.equal(opened.projection.autonomy.enabled, true)
    const toggled = await good.goalAction(opened.id, 'goal.autonomy', { enabled: false })
    assert.equal(toggled.goal.projection.autonomy.enabled, false)
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('自主推进：实施冻结候选后控制器自动绑定 target，复核按已确认候选派发', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'autonomy-bind-'))
  try {
    const store = new WorkflowStore({ stateDir: dir, goalId: 'g-bind' })
    await store.load()
    await store.claim('test-instance')
    const template = templateOf('change', 4)
    const contract = buildContract({ revision: 1, specDigest: 'spec-1', acs: [{ id: 'AC-1', title: 't', evidence: '单测' }] })
    const target = 'b'.repeat(40)
    const candidate = { commit: target, id: 'cand-1', digest: 'cd-1' }
    await store.atomic(state => {
      state.template = { id: template.id, version: template.version, digest: template.digest }
      state.nodes = instantiateNodes(template)
      state.contract = { ...contract, target: '', environment: 'test', confirmedAt: '2026-01-01T00:00:00Z', confirmationRef: 'dec-1' }
      state.status = 'active'
      for (const node of state.nodes) {
        if (['draft-requirements', 'confirm-contract', 'design-solution', 'design-solution', 'implement'].includes(node.id)) {
          node.status = 'succeeded'
          node.attempt = 1
          node.outputDigest = `out-${node.id}`
        }
      }
      const confirm = state.nodes.find(node => node.id === 'confirm-contract')
      confirm.outputDigest = ''
      confirm.outputRefs = ['dec-1']
      const implement = state.nodes.find(node => node.id === 'implement')
      implement.outputs = { candidate }
      implement.ticketId = 'tkt-impl'
      const digests = inputDigestsOf({ nodes: state.nodes, contract: state.contract, revision: state.revision })
      for (const node of state.nodes) {
        if (node.status === 'succeeded') node.inputDigest = digests[node.id]
      }
      return state
    })
    let bindCalls = 0
    const created = []
    const implementTicket = { id: 'tkt-impl', status: 'workflow-held', workflow: {}, workflowHold: { candidate }, links: {} }
    const engine = {
      stateDir: dir, state: { tickets: { 'tkt-impl': implementTicket }, runs: [] }, ctx: {},
      goals: {
        addActivity: async () => {},
        refreshWorkflow: async () => ({ outcome: 'incomplete', counts: { passed: 0, failed: 0, pending: 1 } }),
        bindWorkflowCandidate: async (goal, payload) => {
          bindCalls += 1
          assert.equal(payload.auto, true)
          assert.equal(payload.actor.kind, 'program')
          await store.atomic(state => { state.contract = { ...state.contract, target: payload.candidate }; return state })
          return { contract: store.ensureLoaded().contract }
        },
      },
    }
    const goal = { id: 'g-bind', title: '自动绑定', repo: 'r1', env: 'test', autonomy: { enabled: true },
      workflowRef: { contractRevision: 1, template: 'change', templateVersion: 4 }, state: 'active', mode: 'loop' }
    const createTicket = async ({ engine: eng, workflow }) => {
      const ticket = { id: 'tkt-review', status: 'queued', workflow, links: {} }
      eng.state.tickets[ticket.id] = ticket
      created.push(ticket)
      return ticket
    }
    await advanceWorkflow({ engine, goal, store, deps: { createTicket, execute: async () => {} } })
    assert.equal(bindCalls, 1)
    assert.equal(store.ensureLoaded().contract.target, target)
    const gates = store.ensureLoaded().nodes.find(node => node.id === 'gates')
    assert.equal(gates.status, 'succeeded')
    await advanceWorkflow({ engine, goal, store, deps: { createTicket, execute: async () => {} } })
    assert.equal(created.length, 1)
    assert.equal(created[0].workflow.nodeId, 'review')
    assert.equal(created[0].workflow.candidate.commit, target)
    assert.match(created[0].workflow.brief, new RegExp(target))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('自主推进：自举目标开目标即建起草工单；停止目标可恢复', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'autonomy-bootstrap-open-'))
  const previous = process.env.GITHUB_TOKEN
  try {
    process.env.GITHUB_TOKEN = 'test-token'
    const repoDir = join(dir, 'repo')
    await mkdir(repoDir, { recursive: true })
    await writeFile(join(dir, 'live.json'), JSON.stringify({
      enabled: false,
      executor: { enabled: true, autoRun: true, allowPush: true, allowMerge: true, autoRetry: true },
      repos: [{ id: 'web', name: 'Web', repo: repoDir, enabled: true, acceptance: 'merged', bots: ['bot1'],
        gates: [{ name: 'syntax', command: 'node --check index.js' }],
        gitlab: { baseUrl: 'https://github.com', project: 'owner/repo', targetBranch: 'develop', createMr: 'push' },
        workflow: { enabled: true, template: 'change', nodeBots: { 'review-code': 'bot1' } } }],
    }, null, 2))
    const engine = new Engine({ stateDir: dir, log: () => {}, deps: { executeTicket: async () => {} } })
    await engine.load()
    const opened = await engine.openGoal({ objective: '自举目标自动起草', repo: 'web', env: 'uat', autonomy: true })
    assert.equal(opened.projection.autonomy.enabled, true)
    const draftTicket = Object.values(engine.state.tickets ?? {}).find(ticket => String(ticket.title ?? '').startsWith('起草用例规格'))
    assert.ok(draftTicket, JSON.stringify(Object.keys(engine.state.tickets ?? {})))
    const stopped = await engine.goalAction(opened.id, 'goal.stop', {})
    assert.equal(stopped.goal.projection.stopped, true)
    const resumed = await engine.goalAction(opened.id, 'goal.resume', {})
    assert.equal(resumed.goal.projection.stopped, false)
    engine.dispose?.()
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = previous
    await rm(dir, { recursive: true, force: true })
  }
})

// --- UC-METHOD-VERIFY (S3): 自动推进边界 ---

const DEFAULT_DIMS = {
  architecture: { verdict: 'pass', findings: [] }, contract: { verdict: 'pass', findings: [] },
  ux: { verdict: 'pass', findings: [] }, dataEffects: { verdict: 'pass', findings: [] },
}
const passingReview = acs => `独立复核通过\n\`\`\`json\n${JSON.stringify({ verdict: 'pass',
  evidenceRefs: ['review.log'], dimensions: DEFAULT_DIMS, scenarios: acs.map(ac => ac.id) })}\n\`\`\``

async function autoVerifySetup(t, {
  acs = [{ id: 'AC-EDGE-E01', title: '边界', evidence: '单测', kind: 'E' }],
  report,
  traceGates,
  reviewJson,
  repoAutonomy,
  ticket = {},
  fullVerify = null,
  fullArtifactBody = '',
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'autonomy-edge-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sub = join(dir, 'run')
  const store = new WorkflowStore({ stateDir: sub, goalId: 'g-edge' })
  await store.load()
  await store.claim('test-instance')
  const template = templateOf('change', 4)
  const contract = buildContract({ revision: 1, specDigest: 'spec-1', acs })
  const target = 'a'.repeat(40)
  const candidate = { id: 'cand-1', commit: target, tree: 'b'.repeat(40), digest: 'c'.repeat(64), baseSha: 'd'.repeat(40) }
  const gatesList = traceGates === undefined
    ? [{ name: 'method:trace', check: 'builtin:trace', command: 'builtin:trace', state: 'passed', exitCode: 0, at: '2026-01-01T00:00:01Z' }]
    : traceGates
  const reviewText = report ?? (reviewJson ? `复核\n\`\`\`json\n${JSON.stringify(reviewJson)}\n\`\`\`` : passingReview(acs))
  await store.atomic(state => {
    state.template = { id: template.id, version: template.version, digest: template.digest }
    state.nodes = instantiateNodes(template)
    state.contract = { ...contract, target, environment: 'test', confirmedAt: '2026-01-01T00:00:00Z', confirmationRef: 'dec-1' }
    state.status = 'active'
    for (const node of state.nodes) {
      if (['draft-requirements', 'confirm-contract', 'design-solution', 'design-solution', 'implement', 'gates', 'review'].includes(node.id)) {
        node.status = 'succeeded'; node.attempt = 1; node.inputDigest = ''; node.outputDigest = `out-${node.id}`
      }
    }
    const confirm = state.nodes.find(node => node.id === 'confirm-contract')
    confirm.outputDigest = target
    confirm.outputRefs = ['dec-1']
    const implement = state.nodes.find(node => node.id === 'implement')
    implement.outputs = { candidate }
    implement.ticketId = 'tkt-impl'
    const gates = state.nodes.find(node => node.id === 'gates')
    gates.outputs = { candidate }
    gates.ticketId = 'tkt-gates'
    const review = state.nodes.find(node => node.id === 'review')
    review.outputs = { report: reviewText, candidate }
    review.ticketId = 'tkt-review'
    review.outputDigest = 'review-digest-1'
    if (fullVerify) state.nodes.push({ id: 'full-verify', taskRole: 'full-verify', status: 'succeeded',
      attempt: 1, outputDigest: 'full-out', ...fullVerify })
    const digests = inputDigestsOf({ nodes: state.nodes, contract: state.contract, revision: state.revision })
    for (const node of state.nodes) if (node.status === 'succeeded') node.inputDigest = digests[node.id]
    return state
  })
  if (fullArtifactBody) {
    await mkdir(join(sub, 'artifacts'), { recursive: true })
    const sha = createHash('sha256').update(fullArtifactBody).digest('hex')
    const name = `full-uat-${target.slice(0, 12)}-${sha.slice(0, 8)}-${sha}.log`
    await writeFile(join(sub, 'artifacts', name), fullArtifactBody)
  }
  const implTicket = { id: 'tkt-impl', goalId: 'g-edge', status: 'workflow-held',
    workflow: { goalId: 'g-edge', nodeId: 'implement' }, workflowHold: { candidate }, links: {}, ...ticket }
  const run = { id: 'run-gates-1', ticketId: 'tkt-gates', status: 'succeeded', startedAt: '2026-01-01T00:00:00Z', gates: gatesList }
  const engine = {
    stateDir: sub,
    state: { tickets: { 'tkt-impl': implTicket },
      runs: [{ id: 'run-gates-1', ticketId: 'tkt-gates', status: 'succeeded', startedAt: '2026-01-01T00:00:00Z' }] },
    operations: { loaded: true, list: () => [run] },
    ctx: {},
    readConfig: () => ({ config: { repos: [{ id: 'r1', repo: dir, ...(repoAutonomy ? { method: { autonomy: repoAutonomy } } : {}) }] } }),
    goals: { addActivity: async () => {}, refreshWorkflow: async () => ({ outcome: 'incomplete', counts: {} }) },
  }
  const goal = { id: 'g-edge', title: '边界', repo: 'r1', env: 'test', autonomy: { enabled: true },
    workflowRef: { contractRevision: 1, template: 'change', templateVersion: 4 }, state: 'active', mode: 'loop' }
  await advanceWorkflow({ engine, goal, store,
    view: { outcome: 'incomplete', counts: { passed: 0, failed: 0, pending: acs.length } },
    deps: { createTicket: async ({ workflow }) => { throw new Error('unexpected ticket for ' + workflow.nodeId) }, execute: async () => {} } })
  const records = (await store.listRecords('verification')).records
  return { store, records, target, contract: store.ensureLoaded().contract, sub, engine, goal }
}

test('UC-METHOD-VERIFY-02: trace 门禁缺失/失败/跳过/仅摘要或覆盖 builtin 时保持等待不写记录', async t => {
  const cases = [
    [[], 'missing'],
    [[{ name: 'method:trace', check: 'builtin:trace', command: 'builtin:trace', state: 'failed', exitCode: 1, at: 'x' }], 'failed'],
    [[{ name: 'method:trace', check: 'builtin:trace', command: 'builtin:trace', state: 'skipped', exitCode: 0, skipped: true, at: 'x' }], 'skipped'],
    [[{ name: 'method:trace', check: 'custom', command: 'node scripts/trace.mjs', state: 'passed', exitCode: 0, at: 'x' }], 'custom-no-builtin'],
    [[{ name: 'method:trace', check: 'builtin:trace', command: 'builtin:trace', state: 'passed', exitCode: 0, shadow: true, at: 'x' }], 'shadow'],
  ]
  for (const [traceGates, label] of cases) {
    const res = await autoVerifySetup(t, { traceGates })
    assert.equal(res.records.length, 0, label)
  }
  // 只有 state.runs 摘要（无 gates 明细）时缺数据等待，不能凭空通过
  const res = await autoVerifySetup(t)
  res.engine.operations = undefined
  // 重新推进一个同目标场景：无 ops 完整 run 时仍能从 state 摘要看到 run，但没有 gates
  const dir = await mkdtemp(join(tmpdir(), 'autonomy-summary-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await res.store.atomic(state => {
    state.nodes.find(node => node.id === 'validate-acs').status = 'pending'
    return state
  })
  await advanceWorkflow({ engine: res.engine, goal: res.goal, store: res.store,
    view: { outcome: 'incomplete', counts: {} },
    deps: { createTicket: async () => { throw new Error('unexpected') }, execute: async () => {} } })
  assert.equal((await res.store.listRecords('verification')).records.length, 1)
})

test('UC-METHOD-VERIFY-02: 四维评审不通过或缺少维度时不自动写记录', async t => {
  const acs = [{ id: 'AC-EDGE-E01', title: '边界', evidence: '单测', kind: 'E' }]
  const failDim = { verdict: 'pass', evidenceRefs: ['review.log'], scenarios: ['AC-EDGE-E01'],
    dimensions: { ...DEFAULT_DIMS, ux: { verdict: 'fail', findings: ['未覆盖窄屏'] } } }
  assert.equal((await autoVerifySetup(t, { acs, reviewJson: failDim })).records.length, 0)
  const missingDim = { verdict: 'pass', evidenceRefs: ['review.log'], scenarios: ['AC-EDGE-E01'],
    dimensions: { architecture: { verdict: 'pass', findings: [] } } }
  assert.equal((await autoVerifySetup(t, { acs, reviewJson: missingDim })).records.length, 0)
  assert.equal((await autoVerifySetup(t, { acs, report: '只有一段文字，没有四维 JSON' })).records.length, 0)
  const blocked = { ...failDim, dimensions: DEFAULT_DIMS, verdict: 'fail', blocking: ['风险'] }
  assert.equal((await autoVerifySetup(t, { acs, reviewJson: blocked })).records.length, 0)
})

test('UC-METHOD-VERIFY-02: 人工 AC 永不自动通过，UAT 默认关闭', async t => {
  const acs = [{ id: 'AC-EDGE-M01', title: '人工', evidence: '人工', kind: 'E' }]
  const manual = await autoVerifySetup(t, { acs })
  assert.equal(manual.records.length, 0)
  const uatAcs = [{ id: 'AC-EDGE-U01', title: 'UAT', evidence: 'UAT', kind: 'E' }]
  assert.equal((await autoVerifySetup(t, { acs: uatAcs })).records.length, 0)
  // 打开 allowUatAutoVerify 但工单未部署/无真实环境证据：仍等待
  assert.equal((await autoVerifySetup(t, { acs: uatAcs, repoAutonomy: { allowUatAutoVerify: true } })).records.length, 0)
})

test('UC-METHOD-VERIFY-02: allowUatAutoVerify 开启且有真实部署绑定与 full-verify 工件才自动通过', async t => {
  const acs = [{ id: 'AC-EDGE-U01', title: 'UAT', evidence: 'UAT', kind: 'E' }]
  const target = 'a'.repeat(40)
  const deployment = { state: 'success', commit: target, environment: 'test', deploymentId: 'd-7',
    completedAt: '2026-12-01T00:00:00Z' }
  const binding = deploymentBindingOf(deployment)
  const body = `target: ${target}\ndeploymentKey: ${binding.key}\nUAT 部署验证通过\n`
  const res = await autoVerifySetup(t, {
    acs, repoAutonomy: { allowUatAutoVerify: true },
    ticket: { status: 'deployed', links: { deployment } },
    fullVerify: { taskRole: 'full-verify', outputs: { deploymentKey: binding.key } },
    fullArtifactBody: body,
  })
  assert.equal(res.records.length, 1, JSON.stringify(res.records))
  const record = res.records[0]
  assert.equal(record.deploymentKey, binding.key)
  assert.equal(record.deploymentCommit, target)
  assert.equal(record.deploymentEnvironment, 'test')
  assert.ok(record.evidenceRefs.some(ref => /(?:^|\/)full-[^/]+\.log$/.test(ref)))
  const evaluation = evaluateAcs({ contract: res.contract, records: res.records, target,
    evidenceAvailable: ref => existsSync(join(res.sub, 'artifacts', ref)) })
  assert.equal(evaluation.outcome, 'passed')
})

test('UC-METHOD-VERIFY-02: H 风险默认不自动通过，显式允许且带程序证据才通过', async t => {
  const acs = [{ id: 'AC-EDGE-H01', title: '高风险', evidence: '单测', kind: 'H' }]
  assert.equal((await autoVerifySetup(t, { acs })).records.length, 0)
  // 显式允许但仍没有 gate acResults/full-verify 证据：等待
  const traces = [{ name: 'method:trace', check: 'builtin:trace', command: 'builtin:trace', state: 'passed', exitCode: 0, at: 't' }]
  assert.equal((await autoVerifySetup(t, { acs, repoAutonomy: { allowHighRisk: true }, traceGates: traces })).records.length, 0)
  // allowHighRisk + 闸门 acResults 工件 + trace：通过
  const gateOutput = ['npm test', '```json', JSON.stringify({ acResults: [{ acId: 'AC-EDGE-H01', result: 'passed' }] }), '```'].join('\n')
  const res = await autoVerifySetup(t, {
    acs, repoAutonomy: { allowHighRisk: true },
    traceGates: [{ name: 'unit', command: 'npm test', state: 'passed', exitCode: 0, at: 't', output: gateOutput }, ...traces],
  })
  assert.equal(res.records.length, 1, JSON.stringify(res.records))
  const record = res.records[0]
  assert.equal(record.traceRef, 'method:trace#AC-EDGE-H01')
  assert.ok(record.evidenceRefs.some(ref => /(?:^|\/)gate-[^/]+\.log$/.test(ref)))
  assert.ok(res.records.every(entry => entry.verifier.kind === 'judge'))
  const evaluation = evaluateAcs({ contract: res.contract, records: res.records, target: res.target,
    evidenceAvailable: ref => existsSync(join(res.sub, 'artifacts', ref)) })
  assert.equal(evaluation.outcome, 'passed', JSON.stringify(evaluation))
})

test('UC-METHOD-VERIFY-02: 自动记录随真实引擎摘要路径仍可读取完整 run.gates 并落盘验证记录', async t => {
  // 回归：engine.state.runs 经 summarizeRun 不保留 gates；完整 run 必须从 operations 读取。
  const res = await autoVerifySetup(t)
  assert.equal(res.records.length, 1)
  const record = res.records[0]
  assert.equal(record.acKind, 'E')
  assert.equal(record.target, res.target)
  assert.equal(record.traceRef, 'method:trace#AC-EDGE-E01')
  assert.equal(record.evidenceRefs.length, 1)
  assert.equal(record.evidenceSha256.length, 64)
  const evaluation = evaluateAcs({ contract: res.contract, records: res.records, target: res.target,
    evidenceAvailable: ref => existsSync(join(res.sub, 'artifacts', ref)),
    evidenceDigest: undefined })
  assert.equal(evaluation.outcome, 'passed', JSON.stringify(evaluation))
})

test('example UAT preflight reads only selected UAT grants and displays the effective ticket cap', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'preflight-example-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'scripts'))
  await writeFile(join(dir, 'scripts/dev.sh'), 'exit 1')
  const engine = new Engine({ stateDir: dir, log: () => {} })
  await engine.load()
  const repo = { id: 'example', repo: dir, bots: ['bot1'], workflow: { enabled: true, template: 'change',
    execution:{service:{start:["node","app.js"],port:3101}}, plan: { maxTickets: 8, maxRounds: 3 }, nodeBots: { 'local-uat': 'bot1' } } }
  engine.readConfig = () => ({ config: { repos: [repo], defaultRepo: repo.id } })
  const input = { intent:{uatPermissions:{}}, repoId: repo.id, probe: { acCount: 2, acs: [
    { id: 'AC-UAT-001', evidence: 'UAT' }, { id: 'AC-UNIT-001', evidence: '单测' }] } }
  const pre = await engine.autonomyPreflight(input)
  assert.ok(pre.blockers.includes('uat'))
  const result = await engine.autonomyPreflight({ ...input, intent: { maxTickets: 20, maxRounds: 4, env: 'uat',
    uatPermissions: { enabled: true, environment: 'uat', acIds: ['AC-UAT-001'], accountRefs: [],allowedActions:['read-only-verification'], testDataRef: 'isolated' } } })
  assert.deepEqual(result.blockers.filter(key => key.startsWith('uat')), [])
  assert.match(result.checks.find(check => check.id === 'uat-budget').text, /3 轮、共 8 张/)
  delete repo.workflow.execution
  repo.workflow.nodeBots['local-uat'] = 'unknown'
  assert.ok((await engine.autonomyPreflight(input)).blockers.includes('uat-bot-node-local-uat'))
})
