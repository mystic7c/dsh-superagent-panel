import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { Engine } from './engine.js'
import { normalizeRepos } from './repos.js'
import { injectTicket, executeTicket, publishHeld } from './executor.js'
import { advanceWorkflow } from './workflow-run.js'
import { SiteOwnershipError } from './site-ownership.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function hostCtx() {
  return {
    get(name) {
      if (name === 'agentPresets') {
        return { resolve: async () => ({ id: 'standard',
          tools: ['write', 'edit', 'bash', 'web_search', 'web_fetch'].map(item => ({ name: item })) }) }
      }
      if (name === 'web') return { searchReady: () => true, fetchReady: () => true }
      return undefined
    },
  }
}

const draftReport = {
  scope: '目标专属',
  acceptanceCriteria: [{ id: 'AC-GOAL-001', title: '交付文档生成', scenario: '用户请求生成交付文档',
    action: '执行生成命令', expected: '输出 target.md 且包含期望内容', evidence: '单测' }],
  acIds: ['AC-GOAL-001'],
  uxd: { flows: ['提交请求后生成文件'], states: ['空白', '已生成'], copy: ['成功提示'], accessibility: [] },
  ddd: { contexts: ['交付上下文'], invariants: ['生成内容确定'], transactions: [], crossDomain: [] },
  layers: { host: ['交付生成'], client: [] },
  riskLevel: 'L', risks: ['文件覆盖'], steps: ['读取请求', '写出 target.md'],
  verification: ['AC-GOAL-001 运行生成命令并断言 target.md 内容'], openQuestions: [],
}

const designReport = {
  scope: '目标专属',
  acIds: ['AC-GOAL-001'],
  uxd: { flows: ['提交请求后生成文件'], states: ['空白', '已生成'], copy: ['成功提示'], accessibility: [] },
  ddd: { contexts: ['交付上下文'], invariants: ['生成内容确定'], transactions: [], crossDomain: [] },
  layers: { host: ['交付生成'], client: [] },
  riskLevel: 'L', risks: ['文件覆盖'], steps: ['读取请求', '写出 target.md'],
  verification: ['AC-GOAL-001 运行生成命令并断言 target.md 内容'], openQuestions: [],
}

const implementReport = {
  changes: ['新增交付文档生成脚本'],
  scenarioIds: ['AC-GOAL-001'],
  redEvidence: ['node make-target.mjs 在实现前失败：target.md 不存在'],
  commands: [{ command: 'node make-target.mjs', result: '生成 target.md 并通过断言' }],
}

const reviewReport = {
  verdict: 'pass',
  dimensions: {
    architecture: { verdict: 'pass', findings: [] },
    contract: { verdict: 'pass', findings: [] },
    ux: { verdict: 'pass', findings: [] },
    dataEffects: { verdict: 'pass', findings: [] },
  },
  blocking: [],
  scenarios: ['AC-GOAL-001'],
  evidenceRefs: ['evidence:review'],
}

async function setupFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-workflow-e2e-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  const remote = join(root, 'remote.git')
  const worktrees = join(root, 'worktrees')
  const stateDir = join(root, 'state')
  await mkdir(join(repo, 'docs/specs/use-cases'), { recursive: true })
  await mkdir(worktrees, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(repo, 'README.md'), '# fixture\n')
  await writeFile(join(repo, 'docs/specs/use-cases/base.md'), [
    '## UC-EXIST 既有规格',
    'AC-EXIST-001',
    '',
    '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
    '| --- | --- | --- | --- | --- | --- |',
    '| AC-EXIST-001 | 既有功能可用 | 打开页面 | 点击按钮 | 正常响应 | 单测 |',
    '',
  ].join('\n'))
  await writeFile(join(repo, 'verify-gate.mjs'), [
    'console.log("```json")',
    'console.log(JSON.stringify({ acResults: [{ acId: "AC-GOAL-001", result: "passed" }] }))',
    'console.log("```")',
    '',
  ].join('\n'))
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  git(repo, ['config', 'user.name', 'Test'])
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'fixture'])
  execFileSync('git', ['init', '--bare', remote], { encoding: 'utf8' })
  git(repo, ['remote', 'add', 'origin', remote])
  git(repo, ['push', '-u', 'origin', 'main'])
  git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  const config = normalizeRepos({
    defaultRepo: 'web',
    executor: { enabled: true, autoRun: true, allowPush: true, allowMerge: false, workers: { dsh: {} } },
    repos: [{
      id: 'web', name: 'Web', repo, baseBranch: 'main', featurePrefix: 'feature/', worktreeRoot: worktrees,
      acceptance: 'deployed', bots: ['generalist', 'reviewer'],
      gitlab: { baseUrl: 'http://local', project: 'local/web', targetBranch: 'main', createMr: 'api', ci: false },
      gates: [{ name: 'unit', command: `${ JSON.stringify(process.execPath) } verify-gate.mjs`, acIds: ['AC-GOAL-001'] }],
      workflow: {
        enabled: true, template: 'change',
        execution:{assistance:{mode:'on-demand',roles:['role-builtin-reviewer','role-builtin-investigator']}},coordination: { policy: {
          autoStart: true, autoRun: true, autoDispatch: true, autoAcceptConclusion: false,
          autoWake: true, autoAdopt: ['initial', 'ordinary'],
        } },
      },
    }],
  })
  return { root, repo, remote, worktrees, stateDir, config }
}

function workerFor(events) {
  return async ({ systemPrompt, task, cwd, nodeId }) => {
    const prompt = String(systemPrompt ?? '')
    const body = String(task ?? '')
    let report
    let id = nodeId
    if (!id) {
      if (prompt.includes('可用动作') && prompt.includes('只输出一个 JSON 对象')) {
        events.push('coordinator')
        if (body.includes('当前计划：无')) {
          return { sessionId: 'coord-1', timedOut: false, toolCalls: [], exitConfirmed: true, events: [],
            text: JSON.stringify({ action: 'plan', title: '目标交付协同计划', summary: '四岗协作',
              rationale: '按工作流节点分工', newRoles: [],
              tasks: [
                { key: 'draft', title: '需求分析', description: '只读分析目标并生成目标专属验收条件，不修改工作树',
                  roleId: 'role-builtin-investigator', nodeId: 'draft-requirements', taskRole: 'draft-requirements',
                  dependsOn: [], requiredOutputs: ['需求与目标专属验收条件'], proposedInstance: { name: '需求分析 Agent' } },
                { key: 'design', title: '方案设计', description: '只读分析需求并产出设计方案，不修改工作树',
                  roleId: 'role-builtin-investigator', nodeId: 'design-solution', taskRole: 'design-solution',
                  dependsOn: ['draft'], requiredOutputs: ['设计方案'], proposedInstance: { name: '方案设计 Agent' } },
                { key: 'impl', title: '实施变更', description: '实现并提交工作树变更',
                  roleId: 'role-builtin-implementer', nodeId: 'implement', taskRole: 'implement',
                  dependsOn: ['design'], requiredOutputs: ['变更'], proposedInstance: { name: '实施 Agent' } },
                { key: 'review', title: '独立复核', description: '只读独立复核冻结候选并输出结论，不修改工作树',
                  roleId: 'role-builtin-reviewer', nodeId: 'review', taskRole: 'review-code',
                  dependsOn: ['impl'], requiredOutputs: ['复核报告'], proposedInstance: { name: '独立复核 Agent' } },
              ] }),
          }
        }
        return { sessionId: 'coord-2', timedOut: false, toolCalls: [], exitConfirmed: true, events: [],
          text: JSON.stringify({ action: 'note', message: '计划已采纳，按工作流继续' }) }
      }
      const match = /# 工作流节点：([\w-]+)/.exec(body)
      id = match?.[1]
    }
    events.push(`worker:${id ?? 'unknown'}`)
    if (id === 'draft-requirements') report = draftReport
    else if (id === 'design-solution') report = designReport
    else if (id === 'implement') {
      await writeFile(join(cwd, 'make-target.mjs'), "import { readFileSync } from 'node:fs'\nconsole.log('generate')\n")
      await writeFile(join(cwd, 'target.md'), '# Delivered\n')
      report = implementReport
    } else if (id === 'review' || id === 'review-code') report = reviewReport
    else throw new Error(`unexpected worker node ${id ?? 'unknown'}`)
    return { sessionId: `sess-${id}`, timedOut: false, toolCalls: [], exitConfirmed: true, events: [],
      report, text: `\`\`\`json\n${JSON.stringify(report)}\n\`\`\`` }
  }
}

function fakeGitlab(engine) {
  let seq = 0
  return () => ({
    async listMergeRequests({ sourceBranch }) {
      const ticket = Object.values(engine.state.tickets ?? {}).find(item => item.links?.branch === sourceBranch)
      if (!ticket) return []
      return [{ iid: 1, state: 'opened', webUrl: 'http://local/mr/1', sha: ticket.links?.commit,
        sourceBranch, targetBranch: 'main' }]
    },
    async createMergeRequest({ sourceBranch }) {
      const ticket = Object.values(engine.state.tickets ?? {}).find(item => item.links?.branch === sourceBranch)
      seq += 1
      return { iid: seq, state: 'opened', webUrl: `http://local/mr/${seq}`, sha: ticket?.links?.commit,
        sourceBranch, targetBranch: 'main' }
    },
    async getMergeRequest(iid) {
      const ticket = Object.values(engine.state.tickets ?? {}).find(item => Number(item.links?.mergeRequest?.iid) === iid)
      return { iid, state: 'opened', sha: ticket?.links?.commit, sourceBranch: ticket?.links?.branch,
        targetBranch: 'main', hasConflicts: false }
    },
    async listMergeRequestPipelines(iid) {
      const mr = await this.getMergeRequest(iid)
      return [{ id: 7, sha: mr.sha, status: 'success' }]
    },
    async listPipelineJobs() {
      return { jobs: [{ id: 1, name: 'unit', status: 'success', allowFailure: false }], truncated: false }
    },
  })
}

async function settle(engine) {
  for (let i = 0; i < 50; i += 1) {
    const pending = [...(engine.coordinatorRuns?.values?.() ?? [])]
    if (!pending.length) return
    await Promise.allSettled(pending)
  }
}

function createDriver(engine, goalId, fakeWorker) {
  const inflight = new Set()
  const track = promise => {
    inflight.add(promise)
    void promise.finally(() => inflight.delete(promise)).catch(() => {})
    return promise
  }
  const deps = {
    createGitlabClient: fakeGitlab(engine),
    createTicket: injectTicket,
    execute: ticket => track(executeTicket({
      ctx: engine.ctx, engine, ticketId: ticket.id, dryRun: false, trigger: 'auto',
      workflowHold: ticket.workflow?.deliverable === 'change',
      deps: { runWorker: fakeWorker, createGitlabClient: fakeGitlab(engine) },
    })),
    publish: ticketId => track(publishHeld({
      engine, ticketId, deps: { createGitlabClient: fakeGitlab(engine) },
    })),
  }
  async function step() {
    const goal = engine.goals.get(goalId)
    const store = await engine.goals.workflowFor(goal)
    const view = await engine.goals.refreshWorkflow(goal)
    const result = await advanceWorkflow({ engine, goal, store, view, deps })
    await Promise.allSettled([...inflight])
    await settle(engine)
    return { result, state: store.ensureLoaded(), goal: engine.goals.get(goalId) }
  }
  return { deps, step }
}

async function drive(engine, goalId, fakeWorker, { max = 60 } = {}) {
  const driver = createDriver(engine, goalId, fakeWorker)
  const trace = []
  for (let i = 0; i < max; i += 1) {
    const { result, state, goal: goalNow } = await driver.step()
    trace.push(`${i}:${result?.skipped ?? result?.dispatched ?? result?.action ?? 'tick'} ` +
      state.nodes.map(node => `${node.id}=${node.status}${node.lastError?.reason ? `(${node.lastError.reason})` : ''}`).join(','))
    const finalNode = state.nodes.find(node => node.taskRole === 'pr-ready')
    if (goalNow.state === 'done' || finalNode?.status === 'succeeded' || state.status === 'accepted') break
    if (state.nodes.some(node => ['blocked', 'failed'].includes(node.status))) break
  }
  return { deps: driver.deps, trace }
}

function assertCollaborativePlan(engine, goalId) {
  const row = engine.coordination.collaborations().find(item => item.goalId === goalId)
  assert.ok(row, 'goal has a collaboration')
  const detail = engine.coordinationDetail(row.id)
  const tasks = detail.currentPlan?.tasks ?? []
  const nodeIds = ['draft-requirements', 'design-solution', 'implement', 'review']
  assert.deepEqual(tasks.map(task => task.nodeId).sort(), [...nodeIds].sort())
  assert.equal(new Set(tasks.map(task => task.instanceId)).size, tasks.length, 'each node runs on its own teammate instance')
  for (const task of tasks) {
    assert.equal(task.status, 'succeeded', `task ${task.nodeId} succeeded`)
    const ticket = Object.values(engine.state.tickets ?? {}).find(item => item.collaboration?.taskId === task.id)
    assert.ok(ticket, `task ${task.nodeId} dispatched a workflow ticket`)
    const bound = ticket.assignedInstanceId || ticket.instanceId
    assert.equal(bound, task.instanceId, `ticket ${task.nodeId} binds the planned instance`)
    assert.equal(ticket.workflow?.selection?.source, 'explicit-ticket')
    assert.equal(ticket.workflow?.selection?.picked, `instance:${task.instanceId.toLowerCase()}`)
  }
  const coordinator = engine.roles.allInstances().find(item => item.roleId === 'role-builtin-coordinator')
  assert.ok(coordinator, 'coordinator instance exists')
  return { row, detail, tasks, coordinator }
}

async function attach(engine,goalId,config,manual=false){
  const goal=engine.goals.get(goalId)
  const detail=await engine.createCollaboration({goalId,title:goal.objective,objective:goal.objective,policy:{...config.repos[0].workflow.coordination.policy,...(manual?{autoStart:false,autoRun:false,autoAdopt:[]}:{} )},coordinatorRoleId:'role-builtin-coordinator'})
  if(detail.status==='preparing')await engine.coordination.setStatus(detail.id,{status:'active',actor:engine.goalActor()})
}
test('E2E：新目标经真实 Engine/归属/工作流完成多 Agent 协同与 PR 交付', async (t) => {
  const { root, stateDir, config } = await setupFixture(t)
  const events = []
  const fakeWorker = workerFor(events)
  const engine = new Engine({
    stateDir, ctx: hostCtx(),
    deps: { loadConfig: () => ({ exists: true, config, tokens: { repoTokens: { web: 'fake-token' } } }), runWorker: fakeWorker },
  })
  t.after(() => engine.dispose?.())
  await engine.load()
  const opened = await engine.openGoal({ objective: '为夹具项目生成目标交付文档', repo: 'web', env: 'uat',
    mode: 'delivery', scope: [], autonomy: true }, {})
  await attach(engine,opened.id,config)
  await settle(engine)
  const goal = engine.goals.get(opened.id)
  assert.equal(goal.specs.goalLocal, true)
  assert.equal(goal.specs.acCount, 0, '无规格目标不得加载仓库既有 AC')
  assert.deepEqual(goal.specs.acIds, [])
  assert.equal(goal.workflowRef?.template, 'change')
  events.push(`goal:${goal.id}`)
  const noteOutcome = engine.coordination.noteRunOutcome.bind(engine.coordination)
  const outcomes = []
  engine.coordination.noteRunOutcome = async (collabId, input) => {
    const result = await noteOutcome(collabId, input)
    outcomes.push({ ...input, ...result })
    return result
  }
  const { trace } = await drive(engine, goal.id, fakeWorker)
  const store = await engine.goals.workflowFor(engine.goals.get(goal.id))
  const state = store.ensureLoaded()
  assert.equal(state.nodes.find(node => node.taskRole === 'pr-ready')?.status, 'succeeded')
  assert.ok(trace.length > 0)
  const byNode = new Map()
  for (const ticket of Object.values(engine.state.tickets)) {
    const nodeId = ticket.workflow?.nodeId
    if (!nodeId) continue
    byNode.set(nodeId, [...(byNode.get(nodeId) ?? []), ticket])
  }
  for (const [nodeId, list] of byNode) {
    assert.equal(list.length, 1, `D-15：节点 ${nodeId} 的工单在候选绑定后不得重开/重复派发`)
  }
  const bindDecisions = (await store.listRecords('decision')).records.filter(record => record.decision === 'bind-candidate')
  assert.ok(bindDecisions.length >= 1)
  for (const decision of bindDecisions) {
    assert.equal(decision.auto, true)
    assert.equal(decision.id.startsWith('bindreq-'), true)
    assert.equal(decision.target, decision.request.candidate)
    assert.equal(decision.request.expectedRevision, decision.contractRevision)
    assert.equal(typeof decision.request.expectedTarget, 'string')
    assert.equal(decision.contractRevision, state.contract.revision)
  }
  const goalView = engine.goalView(engine.goals.get(goal.id))
  const { tasks } = assertCollaborativePlan(engine, goal.id)
  assert.equal(tasks.find(task => task.nodeId === 'review').status, 'succeeded')
  const reviewNode = state.nodes.find(node => node.id === 'review')
  assert.equal(reviewNode.executorSelection?.picked, `instance:${tasks.find(task => task.nodeId === 'review').instanceId.toLowerCase()}`)
  assert.equal(reviewNode.outputs?.review?.verdict, 'pass')
  assert.equal(reviewNode.outputs?.candidate?.commit, Object.values(engine.state.tickets)
    .find(ticket => ticket.workflow?.nodeId === 'implement')?.workflowHold?.candidate?.commit)
  const workerOutcomes = outcomes.filter(outcome => outcome.kind === 'worker')
  assert.equal(workerOutcomes.length, 4)
  assert.ok(workerOutcomes.every(outcome => outcome.progressed === true && outcome.staleRuns === 0 && outcome.parked === false),
    'every workflow worker completion counts as real collaboration progress')
  const reviewTicket = Object.values(engine.state.tickets).find(ticket => ticket.workflow?.nodeId === 'review')
  assert.equal(reviewTicket.workflow?.selection?.picked, `instance:${tasks.find(task => task.nodeId === 'review').instanceId.toLowerCase()}`)
  const collab = goalView.projection?.collaboration ?? engine.coordination.collaborations().find(item => item.goalId === goal.id)
  assert.ok(collab, 'goal projection exposes collaboration')
})

test('E2E：G-000094 型存量现场经真实操作恢复并完成协同与 PR 交付', async (t) => {
  const { stateDir, config } = await setupFixture(t)
  const seedConfig = {
    ...config,
    repos: config.repos.map(repo => ({ ...repo, workflow: {
      ...repo.workflow, execution:{assistance:{mode:'off',roles:[]}},
    } })),
  }
  const seed = new Engine({
    stateDir, ctx: hostCtx(),
    deps: { loadConfig: () => ({ exists: true, config: seedConfig, tokens: { repoTokens: { web: 'fake-token' } } }) },
  })
  await seed.load()
  const opened = await seed.openGoal({ objective: '恢复存量自开发目标并完成交付', repo: 'web', env: 'uat',
    mode: 'delivery', scope: [], autonomy: false }, {})
  await seed.dispose?.()
  const goalId = opened.id
  const stockTicket = 'tkt_stock_queued_1'
  const stockRun = 'run_stock_dryrun_1'
  const reservationId = 'a'.repeat(64)
  const now = new Date().toISOString()
  const ledgerPath = join(stateDir, 'workflow', goalId, 'state.json')
  const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
  const draftNode = ledger.nodes.find(node => node.id === 'draft-requirements')
  draftNode.status = 'dispatching'
  draftNode.ticketId = stockTicket
  draftNode.attempt = 1
  draftNode.runIds = []
  draftNode.lastError = null
  draftNode.updatedAt = now
  ledger.budget.agentRuns = 1
  ledger.budget.tickets = 1
  ledger.budget.reservations = [{
    id: reservationId, nodeId: draftNode.id, kind: 'worker', state: 'reserved', tokens: 0,
    at: now, goalId, ticketId: stockTicket, identityBoundAt: now,
  }]
  ledger.intentions = [{
    key: reservationId, nodeId: draftNode.id, actionKind: 'dispatch-node',
    inputDigest: draftNode.inputDigest ?? '', params: { attempt: 1, taskRole: draftNode.taskRole },
    status: 'created', ticketId: stockTicket, runId: null, outputRefs: [], decisionRefs: [],
    createdAt: now, updatedAt: now, goalId,
  }]
  await writeFile(ledgerPath, JSON.stringify(ledger, null, 2))
  const livePath = join(stateDir, 'live-state.json')
  const live = JSON.parse(await readFile(livePath, 'utf8'))
  live.tickets = live.tickets ?? {}
  live.tickets[stockTicket] = {
    id: stockTicket, repoId: 'web', title: `${goalId} · requirements`, body: 'queued stock dispatch',
    createdAt: now, updatedAt: now, source: 'goal', status: 'queued', stage: 'queued', scope: [],
    baseBranch: 'main', targetBranch: null, links: { branch: null, mergeRequest: null, pipeline: null },
    goalId, workflow: {
      key: reservationId, nodeId: 'draft-requirements', attempt: 1, inputDigest: draftNode.inputDigest ?? '',
      node: { id: 'draft-requirements', taskRole: 'draft-requirements', lifecycleStage: 'requirements',
        deliverable: 'report', independent: false, inheritBot: true, reportSchema: 'method@1',
        botId: null, inputDigest: draftNode.inputDigest ?? '' },
      selection: { source: 'pick', picked: 'dsh-plugin-ui' },
    },
  }
  live.runs = Array.isArray(live.runs) ? live.runs : []
  live.runs.push({ id: stockRun, ticketId: stockTicket, status: 'running', dryRun: true, startedAt: now })
  await writeFile(livePath, JSON.stringify(live, null, 2))
  // G-000094 型现场：完整台账里有一次已开始但退出未确认的 Run；live-state 只保留缺少 interruption 的精简索引。
  await writeFile(join(stateDir, 'operations.json'), JSON.stringify({
    schemaVersion: 1,
    items: { [stockRun]: {
      id: stockRun, ticketId: stockTicket, dryRun: true, trigger: 'manual', status: 'running',
      startedAt: now, leaseAt: now, steps: [], repo: 'web', settings: {}, route: {},
      instanceId: `ticket:${stockTicket}`,
    } },
    order: [stockRun],
  }, null, 2))
  await writeFile(join(stateDir, 'roles.json'), JSON.stringify({
    schemaVersion: 1, nextRole: 0, nextInstance: 0, nextTask: 0, roles: [], instances: [],
  }))

  const events = []
  const fakeWorker = workerFor(events)
  const makeEngine = () => new Engine({
    stateDir, ctx: hostCtx(),
    deps: { loadConfig: () => ({ exists: true, config, tokens: { repoTokens: { web: 'fake-token' } } }),
      runWorker: fakeWorker },
  })
  let engine = makeEngine()
  t.after(() => engine.dispose?.())
  await engine.load()
  const seeded = engine.goals.get(goalId)
  assert.equal(seeded.specs.goalLocal, true)
  assert.equal(seeded.workflowRef?.template, 'change')
  assert.equal(engine.state.tickets[stockTicket]?.runId, undefined)
  const interruptedFull = engine.operations.get(stockRun)
  assert.equal(interruptedFull.status, 'interrupted')
  assert.equal(interruptedFull.interruption?.canResume, false)
  const thinIndex = engine.state.runs.find(run => run.id === stockRun)
  assert.equal(thinIndex.status, 'interrupted')
  assert.equal('interruption' in thinIndex, false, 'the thin index does not carry interruption.canResume')

  await engine.requestStop(stockTicket, { by: 'local-operator', note: '恢复前停止旧排队工单' })
  let driver = createDriver(engine, goalId, fakeWorker)
  let step = await driver.step()
  let draft = step.state.nodes.find(node => node.id === 'draft-requirements')
  assert.equal(draft.status, 'waiting-external')
  assert.equal(draft.lastError?.code, 'run-interrupted')
  // The interrupted placeholder Run has no worker session/evidence, and its thin index lost canResume: the full
  // ledger must still retain the budget reservation and refuse automatic takeover until an operator confirms exit.
  assert.equal(step.state.budget.reservations.find(item => item.id === reservationId)?.state, 'unknown')
  assert.equal(engine.state.tickets[stockTicket]?.status, 'ready')
  assert.equal(engine.state.tickets[stockTicket]?.runId, undefined)
  assert.equal(engine.operations.list({ ticketId: stockTicket }).length, 1)
  assert.equal(events.filter(event => event.startsWith('worker:')).length, 0)
  const explicitRun = () => executeTicket({
    ctx: engine.ctx, engine, ticketId: stockTicket, dryRun: false, trigger: 'manual',
    deps: { runWorker: fakeWorker, createGitlabClient: fakeGitlab(engine) },
  })
  const assertStillHeld = async (label) => {
    for (let i = 0; i < 2; i += 1) {
      const repeat = await driver.step()
      const node = repeat.state.nodes.find(item => item.id === 'draft-requirements')
      assert.equal(node.status, 'waiting-external', `${label}: node remains parked`)
      assert.equal(node.lastError?.code, 'run-interrupted', `${label}: reason remains unconfirmed exit`)
      assert.equal(repeat.state.budget.reservations.find(item => item.id === reservationId)?.state, 'unknown',
        `${label}: budget occupancy is retained`)
    }
    await assert.rejects(explicitRun(), error => error?.code === 'run_exit_unverified')
    assert.equal(engine.operations.list({ ticketId: stockTicket }).length, 1, `${label}: no new Run started`)
    assert.equal(Object.keys(engine.state.tickets).length, 1, `${label}: no new Ticket created`)
    assert.equal(events.filter(event => event.startsWith('worker:')).length, 0)
  }
  await assertStillHeld('before restart')

  // Reload from disk: the unknown exit, full-ledger evidence and thin-index gap must survive the restart.
  await engine.dispose?.()
  engine = makeEngine()
  await engine.load()
  assert.equal(engine.state.tickets[stockTicket]?.runId, undefined)
  assert.equal(engine.operations.get(stockRun).interruption?.canResume, false)
  assert.equal('interruption' in engine.state.runs.find(run => run.id === stockRun), false)
  const reloadedStore = await engine.goals.workflowFor(engine.goals.get(goalId))
  const reloadedState = reloadedStore.ensureLoaded()
  assert.equal(reloadedState.nodes.find(node => node.id === 'draft-requirements').status, 'waiting-external')
  assert.equal(reloadedState.budget.reservations.find(item => item.id === reservationId)?.state, 'unknown')
  driver = createDriver(engine, goalId, fakeWorker)
  await assertStillHeld('after restart')
  const before = await engine.readGoalsView()
  const pending = before.goals.find(item => item.id === goalId).workflow.unknownRunSlots.find(item => item.id === reservationId)
  const version = { expectedRevision: reloadedState.contract.revision, expectedTarget: reloadedState.contract.target ?? '' }
  const rejectRestart = async phase => {
    for (const action of ['workflow.retry', 'workflow.assign']) {
      await assert.rejects(engine.goalAction(goalId, action, {
        ...version, requestId: phase + '-' + action, nodeId: draft.id, botId: 'dsh-plugin-ui',
      }), error => error.httpStatus === 409 && error.i18n?.code === 'goals.node-run-slot-pending')
    }
    const current = reloadedStore.ensureLoaded()
    assert.equal(current.nodes.find(item => item.id === draft.id).status, 'waiting-external')
    assert.equal(current.budget.reservations.find(item => item.id === reservationId).state, 'unknown')
    assert.equal(Object.keys(engine.state.tickets).length, 1)
  }
  for (const outcome of ['released', 'consumed']) {
    await assert.rejects(engine.goalAction(goalId, 'workflow.reconcile-run', {
      ...version, slotId: reservationId, outcome, reason: '跳过退出确认', requestId: 'premature-' + outcome,
      expectedSnapshot: pending.snapshot,
    }), error => error.httpStatus === 409 && error.i18n?.code === 'goals.run-slot-exit-pending')
  }
  await rejectRestart('before-ack')
  await assertStillHeld('after rejected actions')

  const acknowledged = await engine.acknowledgeInterruptedRun(stockTicket, {
    runId: stockRun, reason: '确认旧占位运行已随插件重载退出', by: 'local-operator',
  })
  assert.equal(acknowledged.already, false)
  assert.ok(acknowledged.acknowledgement?.at)
  await rejectRestart('after-ack')
  await assert.rejects(explicitRun(), error => error?.code === 'run_slot_pending')
  assert.equal(engine.operations.list({ ticketId: stockTicket }).length, 1)

  const contract = step.state.contract
  const goalsView = await engine.readGoalsView()
  const slot = goalsView.goals.find(item => item.id === goalId)?.workflow?.unknownRunSlots?.find(item => item.id === reservationId)
  assert.ok(slot, 'the unconfirmed occupancy is exposed for operator reconciliation')
  const reconciled = await engine.goalAction(goalId, 'workflow.reconcile-run', {
    slotId: reservationId, outcome: 'released', reason: '确认旧占位运行未启动，释放占用',
    requestId: 'stock-reconcile-slot-1',
    expectedRevision: contract.revision, expectedTarget: contract.target ?? '',
    expectedSnapshot: slot.snapshot,
  })
  assert.equal(reconciled.ok, true)
  assert.equal(reconciled.receipt.outcome, 'released')
  assert.equal(reconciled.reservation?.state, 'released')
  await attach(engine,goalId,config,true)
  await settle(engine)
  const collab = engine.coordination.collaborations().find(item => item.goalId === goalId)
  assert.ok(collab, 'manual recovery attaches a collaboration')
  const proposed = await engine.collaborationAction(collab.id, 'coordinator.run', { reason: '存量目标恢复组队' })
  assert.equal(proposed.coordinatorRun.action, 'plan')
  const plan = proposed.proposedPlans.find(item => item.id === proposed.coordinatorRun.planId)
  const adopted = await engine.collaborationAction(collab.id, 'plan.adopt', {
    planId: proposed.coordinatorRun.planId, revision: plan.revision, requestId: 'stock-adopt-plan-1',
  })
  assert.ok(adopted.currentPlan?.tasks?.length >= 4)

  for (let i = 0; i < 6; i += 1) {
    step = await driver.step()
    draft = step.state.nodes.find(node => node.id === 'draft-requirements')
    if (draft.status === 'succeeded' || step.state.nodes.some(node => ['failed', 'blocked'].includes(node.status))) break
  }
  assert.equal(draft.status, 'succeeded')
  const goalAfterDraft = engine.goals.get(goalId)
  assert.equal(goalAfterDraft.specs.acCount, 1)
  assert.equal(goalAfterDraft.specs.acs[0].id, 'AC-GOAL-001')
  const confirmed = await engine.goalAction(goalId, 'workflow.confirm-scope', {
    requestId: 'stock-confirm-scope-1', expectedRevision: goalAfterDraft.workflowRef.contractRevision,
    expectedTarget: step.state.contract.target ?? '',
  })
  assert.equal(confirmed.ok, true)

  for (let i = 0; i < 60; i += 1) {
    step = await driver.step()
    const finalNode = step.state.nodes.find(node => node.taskRole === 'pr-ready')
    if (finalNode?.status === 'succeeded') break
    if (step.state.nodes.some(node => ['failed', 'blocked'].includes(node.status))) break
  }
  const state = step.state
  const prReady = state.nodes.find(node => node.taskRole === 'pr-ready')
  assert.equal(prReady?.status, 'succeeded', JSON.stringify(state.nodes.map(node => ({
    id: node.id, status: node.status, error: node.lastError, outputs: node.outputs,
  })), null, 2))
  assert.equal(goalAfterDraft.specs.goalLocal, true)
  assertCollaborativePlan(engine, goalId)
})

test('E2E D-13：真实执行器创建 Run 后归属申请失败，现场/预算/节点一致收口且重启后不重派', async (t) => {
  const { stateDir, config } = await setupFixture(t)
  const events = []
  const fakeWorker = workerFor(events)
  const makeEngine = () => new Engine({
    stateDir, ctx: hostCtx(),
    deps: { loadConfig: () => ({ exists: true, config, tokens: { repoTokens: { web: 'fake-token' } } }), runWorker: fakeWorker },
  })
  const engine = makeEngine()
  await engine.load()
  const opened = await engine.openGoal({ objective: '验证创建 Run 后现场归属申请失败的收口', repo: 'web', env: 'uat',
    mode: 'delivery', scope: [], autonomy: true }, {})
  await attach(engine,opened.id,config)
  await settle(engine)
  const goalId = opened.id
  const originalClaim = engine.sites.claim.bind(engine.sites)
  let claimCalls = 0
  let createdRun = null
  engine.sites.claim = async input => {
    claimCalls += 1
    if (claimCalls === 1) {
      createdRun = engine.operations.get(input.runId)
      throw new SiteOwnershipError(409, '现场归属在 Run 创建后拒绝', 'site.claim-conflict')
    }
    return originalClaim(input)
  }
  const driver = createDriver(engine, goalId, fakeWorker)
  const first = await driver.step()
  const ticketId = first.result.dispatched
  assert.ok(ticketId, 'the workflow dispatched its first Ticket')
  assert.equal(claimCalls, 1)
  assert.equal(createdRun?.status, 'running', 'the realistic bridge path persisted the Run before the ownership request')
  const ticket = engine.state.tickets[ticketId]
  assert.equal(ticket.status, 'failed')
  assert.equal(ticket.stopReason, 'dispatch_failed')
  assert.match(ticket.error, /现场归属校验失败.*现场归属在 Run 创建后拒绝/)
  assert.equal(ticket.runId, createdRun.id)
  assert.equal(ticket.assignments.at(-1).id, createdRun.id)
  assert.equal(ticket.assignments.at(-1).state, 'ended')
  assert.equal(ticket.assignments.at(-1).report.state, 'failed')
  const failedRun = engine.operations.get(createdRun.id)
  assert.equal(failedRun.status, 'failed')
  assert.equal(failedRun.errorCode, 'dispatch_blocked')
  assert.equal(failedRun.dispatchFailure?.stage, 'dispatch')
  assert.equal(failedRun.completedAt !== undefined, true)
  assert.equal(failedRun.steps.some(item => item.name === 'error'), true)
  assert.equal(engine.operations.list({ ticketId }).length, 1)
  assert.equal(engine.sites.view().items.filter(item => item.claim && ['active', 'queued', 'unknown'].includes(item.claim.state)).length, 0)
  const stateAfterFailure = (await engine.goals.workflowFor(engine.goals.get(goalId))).ensureLoaded()
  const draft = stateAfterFailure.nodes.find(node => node.id === 'draft-requirements')
  assert.equal(draft.retry, false)
  assert.equal(draft.lastError?.reasonI18n?.code, 'workflow.node-dispatch-failed')
  assert.equal(stateAfterFailure.intentions[0].status, 'released')
  const releasedAttempt = stateAfterFailure.budget.reservations.find(item => item.kind !== 'program' && item.nodeId === 'draft-requirements')
  assert.ok(releasedAttempt, JSON.stringify(stateAfterFailure.budget.reservations))
  assert.equal(releasedAttempt.state, 'released')
  assert.equal(events.filter(item => item.startsWith('worker:')).length, 0, 'no worker started for the failed dispatch')

  // Repeated ticks after the real failure must not create another Run/Ticket; restore the claim method to prove it is
  // the workflow/ticket state (not the injected failure) that stops any retry.
  await driver.step()
  await driver.step()
  assert.equal(claimCalls, 1)
  assert.equal(engine.operations.list({ ticketId }).length, 1)
  assert.equal(Object.keys(engine.state.tickets).length, 1)
  await engine.dispose?.()

  // A fresh Engine over the same state directory represents a plugin restart. The failed node, released budget and
  // absent site occupancy must survive reload, and ticks must still not auto-redispatch it.
  const restarted = makeEngine()
  t.after(() => restarted.dispose?.())
  await restarted.load()
  const restartedStore = await restarted.goals.workflowFor(restarted.goals.get(goalId))
  const restartedState = restartedStore.ensureLoaded()
  assert.equal(restartedState.nodes.find(node => node.id === 'draft-requirements').retry, false)
  assert.equal(restartedState.intentions[0].status, 'released')
  assert.equal(restartedState.budget.reservations.find(item => item.kind !== 'program' && item.nodeId === 'draft-requirements')?.state, 'released')
  assert.equal(restarted.operations.list({ ticketId, status: 'running' }).length, 0)
  assert.equal(restarted.operations.list({ ticketId }).length, 1)
  assert.equal(restarted.sites.view().items.filter(item => item.claim && ['active', 'queued', 'unknown'].includes(item.claim.state)).length, 0)
  const restartedDriver = createDriver(restarted, goalId, fakeWorker)
  await restartedDriver.step()
  await restartedDriver.step()
  assert.equal(restarted.operations.list({ ticketId }).length, 1)
  assert.equal(Object.keys(restarted.state.tickets).length, 1)
  assert.equal(restarted.goals.get(goalId).state === 'done', false)
})
