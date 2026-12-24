import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { normalizeRepos } from './repos.js'
import { builtinRoles, resolveNodeRole } from './roles.js'
import { resolveNodeDispatch } from './dispatch.js'
import { effectiveCoordinationPolicy } from './coordination.js'
import { updateRepoDefinition } from './live-json.js'

const SPEC = [
  '## UC-COLLAB 目标接入协同',
  'AC-COLLAB-001',
  '',
  '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| AC-COLLAB-001 | 接入协同 | 开启目标 | 自动接入 | 创建协同与协调者 | 单测 |',
].join('\n')

async function fixture(t, { coordinationEnabled = true, workflowEnabled = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'goal-collab-attach-'))
  const repoRoot = join(root, 'repo')
  await mkdir(join(repoRoot, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(join(repoRoot, 'docs/specs/use-cases/collab.md'), SPEC)
  const config = normalizeRepos({
    enabled: true,
    repo: repoRoot,
    octo: { watchChatIds: [] },
    executor: { enabled: true, autoRun: true, allowPush: true, allowMerge: true },
    repos: [{
      id: 'web', name: 'Web', repo: repoRoot, bots: ['bot1'], gates: [{ name: 'test', command: 'true' }],
      workflow: {
        enabled: workflowEnabled, template: 'change', templateVersion: 4, nodeBots: { 'review-code': 'bot1' },
        coordination: {
          enabled: coordinationEnabled,
          policy: { autoStart: false, autoRun: true, autoDispatch: true, autoAcceptConclusion: false, autoWake: false,
            autoAdopt: ['ordinary'] },
        },
      },
    }],
    defaultRepo: 'web',
  })
  const stateDir = join(root, 'state')
  const engine = new Engine({ stateDir, log: () => {}, deps: { loadConfig: () => ({ exists: true, config, tokens: {} }) } })
  t.after(async () => { engine.stop(); await rm(root, { recursive: true, force: true }) })
  await engine.load()
  return { engine, config, root, repoRoot }
}

test('AC-02 resolveNodeRole 映射内置岗位、程序节点直通、显式覆盖 blocked，且不传 roles 也能用', () => {
  const implementer = resolveNodeRole({ kind: 'bot', taskRole: 'implement' })
  assert.equal(implementer.roleId, 'role-builtin-implementer')
  assert.equal(implementer.workType, 'development')
  assert.equal(implementer.blocked, null)
  assert.equal(resolveNodeRole({ kind: 'bot', taskRole: 'draft-requirements' }).roleId, 'role-builtin-investigator')
  assert.equal(resolveNodeRole({ kind: 'bot', taskRole: 'design-solution' }).roleId, 'role-builtin-investigator')
  assert.equal(resolveNodeRole({ kind: 'bot', taskRole: 'review-code' }).roleId, 'role-builtin-reviewer')
  assert.equal(resolveNodeRole({ kind: 'bot', lifecycleStage: 'development' }).roleId, 'role-builtin-implementer')
  const program = resolveNodeRole({ kind: 'program', taskRole: 'gates' })
  assert.equal(program.execution, 'program')
  assert.equal(program.roleId, null)
  assert.equal(program.blocked, null)
  assert.equal(resolveNodeRole({ kind: 'human', taskRole: 'confirm-contract' }).execution, 'human')
  const fallback = resolveNodeRole({ kind: 'bot', taskRole: 'custom-unknown' })
  assert.equal(fallback.roleId, 'role-builtin-investigator')
  assert.equal(fallback.source, 'fallback')
  assert.equal(fallback.blocked, null)

  // roles 传 builtinRoles()（对象，只有 currentVersion/versions，没有 current 字段）仍应识别内置岗位。
  const builtins = builtinRoles()
  assert.equal(builtins.length, 5)
  const withBuiltinShape = resolveNodeRole({ kind: 'bot', taskRole: 'implement' }, {
    repo: { workflow: { nodeRoles: { implement: 'role-builtin-implementer' } } }, roles: builtins,
  })
  assert.equal(withBuiltinShape.blocked, null)
  assert.equal(withBuiltinShape.roleId, 'role-builtin-implementer')
  assert.equal(withBuiltinShape.source, 'override')
  assert.equal(withBuiltinShape.workType, 'development')
  const custom = { id: 'role-custom-coord', status: 'active', currentVersion: 1,
    versions: [{ version: 1, content: { name: '自定义', workType: 'coordination' } }] }
  const withCustom = resolveNodeRole({ kind: 'bot', taskRole: 'implement' }, {
    repo: { workflow: { nodeRoles: { implement: 'role-custom-coord' } } }, roles: [custom],
  })
  assert.equal(withCustom.blocked, null)
  assert.equal(withCustom.roleId, 'role-custom-coord')
  const missing = resolveNodeRole({ kind: 'bot', taskRole: 'implement' }, {
    repo: { workflow: { nodeRoles: { implement: 'role-ghost' } } },
  })
  assert.equal(missing.blocked, 'role-missing')
  assert.equal(missing.source, 'override')
})

test('AC-02 resolveNodeDispatch 真实派单路径不传 options.roles 时显式覆盖不误报 blocked', async () => {
  const baseBots = [{ id: 'generalist', name: 'Generalist', backend: 'dsh', description: 'g', whenToUse: 'g' }]
  const ticket = { id: 't1', title: '实现', body: '做', repoId: 'web' }
  const config = {
    executor: { bot: 'generalist', dispatch: { maxPerPoll: 10 } },
    repos: [{ id: 'web', bots: ['generalist'], workflow: { nodeRoles: { implement: 'role-builtin-implementer' } } }],
  }
  const result = await resolveNodeDispatch({
    ticket, node: { id: 'implement', kind: 'bot', taskRole: 'implement' }, config, bots: baseBots,
    options: { repoId: 'web', probe: async () => ({ state: 'available' }) },
  })
  assert.equal(result.nodeRole.roleId, 'role-builtin-implementer')
  assert.equal(result.nodeRole.blocked, null)

  const custom = { id: 'role-custom-dev', status: 'active', currentVersion: 1,
    versions: [{ version: 1, content: { name: '自定义实施', workType: 'development' } }] }
  const configCustom = {
    executor: { bot: 'generalist', dispatch: { maxPerPoll: 10 } },
    repos: [{ id: 'web', bots: ['generalist'], workflow: { stageRoles: { development: 'role-custom-dev' } } }],
  }
  const customResult = await resolveNodeDispatch({
    ticket, node: { id: 'implement', kind: 'bot', lifecycleStage: 'development' }, config: configCustom, bots: baseBots,
    options: { repoId: 'web', roles: [custom], probe: async () => ({ state: 'available' }) },
  })
  assert.equal(customResult.nodeRole.roleId, 'role-custom-dev')
  assert.equal(customResult.nodeRole.blocked, null)
})

test('AC-02/AC-01 仓库协同配置归一化与 live-json 校验保持兼容', async t => {
  const config = normalizeRepos({ repos: [{ id: 'web', repo: '/tmp/x', workflow: {} }] })
  assert.deepEqual(config.repos[0].workflow.coordination, {
    enabled: false,
    observationThreshold: 3,
    policy: { autoStart: false, autoRun: false, autoDispatch: false, autoAcceptConclusion: false, autoWake: false, autoAdopt: [] },
  })
  assert.deepEqual(config.repos[0].workflow.nodeRoles, {})
  assert.deepEqual(config.repos[0].workflow.stageRoles, {})
  const raw = normalizeRepos({ repos: [{ id: 'web', repo: '/tmp/x', workflow: {
    coordination: { enabled: true, policy: { autoStart: true, autoAdopt: ['ordinary', 'initial', 'bogus', 'ordinary'] } },
    nodeRoles: { implement: 'role-builtin-implementer', bad: 'BAD ROLE' },
    stageRoles: { development: 'role-builtin-implementer' },
  } }] })
  assert.equal(raw.repos[0].workflow.coordination.enabled, true)
  assert.equal(raw.repos[0].workflow.coordination.observationThreshold, 3)
  assert.equal(raw.repos[0].workflow.coordination.policy.autoStart, true)
  const configured = normalizeRepos({ repos: [{ id: 'web', repo: '/tmp/x', workflow: { coordination: { observationThreshold: 4 } } }] })
  assert.equal(configured.repos[0].workflow.coordination.observationThreshold, 4)
  const invalid = normalizeRepos({ repos: [{ id: 'web', repo: '/tmp/x', workflow: { coordination: { observationThreshold: 0 } } }] })
  assert.equal(invalid.repos[0].workflow.coordination.observationThreshold, 3)
  assert.deepEqual(raw.repos[0].workflow.coordination.policy.autoAdopt, ['ordinary', 'initial'])
  assert.deepEqual(raw.repos[0].workflow.nodeRoles, { implement: 'role-builtin-implementer' })
  assert.deepEqual(raw.repos[0].workflow.stageRoles, { development: 'role-builtin-implementer' })

  const dir = await mkdtemp(join(tmpdir(), 'goal-collab-live-json-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'live.json'), JSON.stringify({
    defaultRepo: 'web-app',
    repos: [{ id: 'web-app', name: 'Web', kind: 'web', repo: dir, baseBranch: 'develop',
      gitlab: { project: 'group/web-app', targetBranch: 'develop' }, gates: [{ name: 'lint', command: 'true' }] }],
  }))
  const saved = await updateRepoDefinition(dir, 'web-app', { workflow: {
    coordination: { enabled: true, observationThreshold: 5, policy: { autoStart: true, autoAdopt: ['initial'] } },
    nodeRoles: { implement: 'role-builtin-implementer' },
    stageRoles: { development: 'role-builtin-implementer' },
  } })
  assert.equal(saved.repo.workflow.coordination.enabled, true)
  assert.equal(saved.repo.workflow.coordination.observationThreshold, 5)
  assert.equal(saved.repo.workflow.coordination.policy.autoStart, true)
  assert.deepEqual(saved.repo.workflow.coordination.policy.autoAdopt, ['initial'])
  assert.equal(saved.repo.workflow.nodeRoles.implement, 'role-builtin-implementer')
  assert.equal(saved.repo.workflow.stageRoles.development, 'role-builtin-implementer')
  await assert.rejects(() => updateRepoDefinition(dir, 'web-app', { workflow: { coordination: { enabled: 'yes' } } }),
    /workflow\.coordination\.enabled 必须是布尔值/)
  await assert.rejects(() => updateRepoDefinition(dir, 'web-app', { workflow: { coordination: { observationThreshold: 0 } } }),
    /workflow\.coordination\.observationThreshold 必须是正整数/)
  await assert.rejects(() => updateRepoDefinition(dir, 'web-app', { workflow: { coordination: { observationThreshold: 1.5 } } }),
    /workflow\.coordination\.observationThreshold 必须是正整数/)
  await assert.rejects(() => updateRepoDefinition(dir, 'web-app', { workflow: { coordination: { policy: { autoAdopt: ['bad'] } } } }),
    /autoAdopt 只能是 ordinary \/ initial 数组/)
  await assert.rejects(() => updateRepoDefinition(dir, 'web-app', { workflow: { nodeRoles: { implement: 'Bad Role' } } }),
    /workflow\.nodeRoles\.implement 必须是合法岗位 id/)
})

test('AC-01 有效协同策略取更严格交集', () => {
  const repo = { enabled: true, policy: { autoStart: true, autoRun: true, autoDispatch: true, autoAcceptConclusion: true,
    autoWake: true, autoAdopt: ['ordinary', 'initial'] } }
  assert.deepEqual(effectiveCoordinationPolicy(null, repo), {
    autoStart: false, autoRun: false, autoDispatch: false, autoAcceptConclusion: false, autoWake: false, autoAdopt: [],
  })
  assert.deepEqual(effectiveCoordinationPolicy(true, { enabled: true, policy: {} }), {
    autoStart: false, autoRun: false, autoDispatch: false, autoAcceptConclusion: false, autoWake: false, autoAdopt: [],
  })
  assert.deepEqual(effectiveCoordinationPolicy(true, repo), {
    autoStart: true, autoRun: true, autoDispatch: true, autoAcceptConclusion: true, autoWake: true, autoAdopt: ['ordinary', 'initial'],
  })
  assert.deepEqual(effectiveCoordinationPolicy({ enabled: true, autoRun: true, autoAdopt: ['ordinary'] }, repo), {
    autoStart: true, autoRun: true, autoDispatch: true, autoAcceptConclusion: true, autoWake: true, autoAdopt: ['ordinary'],
  })
  // 只收紧不放宽：仓库关闭某策略时即便 autonomy 请求也保持关闭。
  const strictRepo = { enabled: true, policy: { autoStart: true, autoRun: false, autoAdopt: ['initial'] } }
  const policy = effectiveCoordinationPolicy(true, strictRepo)
  assert.equal(policy.autoStart, true)
  assert.equal(policy.autoRun, false)
  assert.deepEqual(policy.autoAdopt, ['initial'])
})

test('AC-01 目标开启自动创建协同与协调者，重复/恢复幂等且跨协同复用重绑 scope 与实例计数', async t => {
  const f = await fixture(t)
  const view = await f.engine.openGoal({ objective: '接入协同', repo: 'web' })
  const first = view.projection.collaboration
  assert.ok(first, 'projection.collaboration should be present')
  assert.equal(first.status, 'active')
  assert.equal(first.coordinator.instanceId, 'A-000001')
  assert.equal(first.coordinator.roleId, 'role-builtin-coordinator')
  // 未开启 autonomy 的目标：即使仓库开启自动策略，交集后全部关闭。
  assert.equal(first.policy.autoRun, false)
  assert.equal(first.policy.autoDispatch, false)
  assert.equal(first.policy.autoStart, false)
  assert.deepEqual(first.policy.autoAdopt, [])
  assert.equal(first.instanceCount, 1)
  assert.equal(first.taskCount, 0)
  assert.ok(first.latestEvent)
  assert.equal(first.latestEvent.kind, 'collaboration.active')
  assert.match(String(first.latestEvent.at), /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(first.latestConclusion, null)
  const instance = f.engine.roles.allInstances().find(item => item.id === first.coordinator.instanceId)
  assert.equal(instance.scope.goalId, view.id)
  assert.equal(instance.scope.collaborationId, first.id)

  // 重复恢复/推进不产生第二协同或第二个实例。
  const again = await f.engine.goalAction(view.id, 'goal.resume')
  assert.equal(again.goal.projection.collaboration.id, first.id)
  assert.equal(f.engine.coordination.collaborations().length, 1)
  assert.equal(f.engine.roles.allInstances().length, 1)

  // 关闭旧协同后恢复目标：新建 C-000002 并复用协调者实例 A-000001，scope 重绑到新协同。
  await f.engine.coordination.setStatus(first.id, { status: 'closed', note: '完成' })
  const resumed = await f.engine.goalAction(view.id, 'goal.resume')
  const second = resumed.goal.projection.collaboration
  assert.notEqual(second.id, first.id)
  assert.equal(second.status, 'active')
  assert.equal(second.coordinator.instanceId, first.coordinator.instanceId)
  assert.equal(second.instanceCount, 1)
  assert.equal(f.engine.roles.allInstances().length, 1)
  const rebound = f.engine.roles.allInstances().find(item => item.id === second.coordinator.instanceId)
  assert.equal(rebound.scope.goalId, view.id)
  assert.equal(rebound.scope.collaborationId, second.id)
  assert.match(String(second.latestEvent.at), /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(f.engine.goalView(f.engine.goals.get(view.id)).projection.collaboration.id, second.id)
})

test('AC-01 自动接入按目标 autonomy 与仓库配置映射策略并只收紧不放宽', async t => {
  const f = await fixture(t, { coordinationEnabled: true, workflowEnabled: true })
  const draft = await f.engine.goals.addDraft({ objective: '自主推进策略', repo: 'web' }, f.config)
  const goal = await f.engine.goals.open(draft, f.config)
  const attached = await f.engine.ensureGoalCollaboration({ ...goal, autonomy: { enabled: true } }, f.config, { source: 'test' })
  assert.equal(attached.status, 'active')
  assert.equal(attached.policy.autoRun, true)
  assert.equal(attached.policy.autoDispatch, true)
  assert.equal(attached.policy.autoStart, false)
  assert.equal(attached.policy.autoAcceptConclusion, false)
  assert.deepEqual(attached.policy.autoAdopt, ['ordinary'])
  // 再以关闭 autonomy 的有效策略接入：只能收紧，不放宽。
  const tightened = await f.engine.ensureGoalCollaboration({ ...goal, autonomy: undefined }, f.config, { source: 'test' })
  assert.equal(tightened.policy.autoRun, false)
  assert.equal(tightened.policy.autoDispatch, false)
  assert.deepEqual(tightened.policy.autoAdopt, [])
  assert.equal(f.engine.coordination.collaborations().length, 1)
})

test('AC-01 goalTick 兜底为直接开启的目标接入协同，enabled:false 时完全不接入', async t => {
  const f = await fixture(t)
  const draft = await f.engine.goals.addDraft({ objective: 'tick 兜底', repo: 'web' }, f.config)
  const goal = await f.engine.goals.open(draft, f.config)
  assert.equal(f.engine.goalView(goal).projection.collaboration, null)
  await f.engine.goalTick({ force: true })
  const attached = f.engine.goalView(f.engine.goals.get(goal.id)).projection.collaboration
  assert.ok(attached)
  assert.equal(attached.status, 'active')
  assert.equal(attached.instanceCount, 1)

  const disabled = await fixture(t, { coordinationEnabled: false })
  const offView = await disabled.engine.openGoal({ objective: '未启用协同', repo: 'web' })
  assert.equal(offView.projection.collaboration, null)
  assert.equal(disabled.engine.coordination.collaborations().length, 0)
  assert.equal(disabled.engine.roles.allInstances().length, 0)
})

test('AC-01 预检报告协同策略/岗位映射阻断诊断', async t => {
  const f = await fixture(t, { workflowEnabled: true })
  f.config.repos[0].workflow.nodeRoles = { implement: 'role-ghost' }
  f.engine.readConfig = () => ({ exists: true, config: f.config, tokens: {} })
  const preflight = await f.engine.autonomyPreflight({ repoId: 'web', scope: [], autonomy: true })
  assert.ok(preflight.checks.some(check => check.id === 'coordination-roles' && check.state === 'block'))
  assert.ok(preflight.checks.some(check => check.id === 'coordination-policy' && check.state === 'ok'))
  assert.ok(preflight.checks.some(check => check.id === 'coordination-coordinator' && check.state === 'ok'))
})

test('AC-03 goals.project 兼容旧 ctx 且带出协同摘要', async t => {
  const f = await fixture(t)
  const view = await f.engine.openGoal({ objective: '投影字段', repo: 'web' })
  const goal = f.engine.goals.get(view.id)
  const legacy = f.engine.goals.project(goal, {})
  assert.equal(legacy.collaboration, null)
  const projected = f.engine.goals.project(goal, f.engine.goalContext())
  assert.equal(projected.collaboration.id, view.projection.collaboration.id)
  assert.equal(projected.collaboration.instanceCount, 1)
  assert.ok(projected.collaboration.latestEvent.at)
})

test('L2 starts only for a waiting parent, no fixed plan, approvals and role boundaries survive replay',async t=>{
  const f=await fixture(t,{workflowEnabled:true})
  const repo=f.config.repos[0]
  repo.workflow.coordination.policy.autoDispatch=false
  const roles=['role-builtin-investigator','role-builtin-reviewer']
  repo.workflow.execution={profiles:{default:{backend:'claude'}},bindings:{},assistance:{mode:'on-demand',roles,approval:'manual',timeoutMinutes:10}}
  const draft=await f.engine.goals.addDraft({objective:'局部调查',repo:'web'},f.config)
  const goal=await f.engine.goals.open(draft,f.config)
  goal.autonomy={enabled:true}
  assert.equal(await f.engine.ensureGoalCollaboration(goal,f.config),null)
  assert.equal(f.engine.coordination.collaborations().length,0)
  const store=await f.engine.goals.workflowFor(goal)
  const state=store.ensureLoaded()
  const node=state.nodes[0]
  const {openHelp,advanceHelp}=await import('./assistance.js')
  const ticket={id:'question',helpRequest:{requestedLevel:'L2',problem:'conflict',reason:'two areas',attempted:['compare'],requiredRoles:roles,expectedOutput:'proof',blocking:true,requestedCapabilities:['repository.read']}}
  await store.patchNode(node.id,{status:'dispatching',ticketId:ticket.id})
  const input={store,goal,engine:f.engine,repo}
  await openHelp({...input,node,ticket})
  await advanceHelp(input)
  await advanceHelp(input)
  const all=f.engine.coordination.listViews(goal.id)
  assert.equal(all.length,1,JSON.stringify(node.lastError))
  const [c]=all
  assert.equal(c.parent.nodeId,node.id)
  assert.equal(c.id,node.assistance.collaborationId)
  assert.equal(c.plans.length,0)
  assert.deepEqual(c.policy.autoAdopt,[])
  assert.equal(c.policy.autoAcceptConclusion,false)
  const tasks=roles.map((roleId,i)=>({key:'s'+i,roleId,dependsOn:i?['s0']:[],title:'调查'+i,description:'核对 InvoiceFormPage.tsx 手工修改标记，不得执行审批或 EBS 写操作',requiredOutputs:['报告'+i]}))
  await assert.rejects(f.engine.proposeCollaborationPlan(c.id,{tasks:tasks.map(x=>({...x,nodeId:node.id}))}))
  await assert.rejects(f.engine.proposeCollaborationPlan(c.id,{tasks:tasks.map(x=>({...x,roleId:'role-builtin-coordinator'}))}))
  await f.engine.proposeCollaborationPlan(c.id,{title:'局部拆分',tasks})
  const plan=f.engine.coordination.collaborationView(c.id).plans.at(-1)
  assert.equal(plan.status,'proposed')
  assert.equal(f.engine._taskWorkflowManaged(plan.tasks[0],c),false)
  assert.equal(node.status,'waiting-external')

  await f.engine.adoptCollaborationPlan(c.id,plan.id,{requestId:'approve-l2',revision:plan.revision})
  const before=store.ensureLoaded().budget.tickets
  const outputs=[]
  for(const task of plan.tasks) {
    const dispatched=await f.engine.dispatchCollaborationTask(c.id,task.id,{run:false})
    const id=dispatched.dispatchedTicket?.id
    assert.ok(id,dispatched.dispatchBlocked)
    const { localTeamConstraints } = await import('./executor.js')
    const legacy = structuredClone(f.engine.state.tickets[id])
    assert.ok(legacy.collaboration.instanceTaskId)
    assert.deepEqual(legacy.requiredOutputs,task.requiredOutputs)
    delete legacy.requiredOutputs
    assert.deepEqual(localTeamConstraints(f.engine,legacy,'report'),task.requiredOutputs)
    assert.throws(()=>localTeamConstraints(f.engine,legacy,'change'))
    assert.throws(()=>localTeamConstraints(f.engine,{...legacy,body:'changed'},'report'))
    assert.throws(()=>localTeamConstraints(f.engine,{...legacy,collaboration:{...legacy.collaboration,planId:'stale'}},'report'))
    const response={answer:'investigated',evidenceRefs:['source.md:32'],verdict:'pass',checkedTickets:outputs.map(o=>o.evidenceRef.slice(7))}
    await f.engine.state.atomic(doc=>{
      const ticket=doc.tickets[id]
      ticket.status='closed'
      ticket.links={report:{text:JSON.stringify(response)}}
    })
    await f.engine.syncCollaborationTickets()
    const link=legacy.collaboration
    await f.engine.roles.instanceAction(link.instanceId,'task.update',{taskId:link.instanceTaskId,status:'active',waitingReason:'stale'})
    await f.engine.syncCollaborationTickets()
    const member=f.engine.roles.allInstances().find(i=>i.id===link.instanceId).tasks.find(t=>t.id===link.instanceTaskId)
    assert.equal(member.status,'succeeded')
    assert.equal(member.waitingReason,'')
    outputs.push({taskId:task.id,output:task.requiredOutputs[0],evidenceRef:'ticket:'+id})
  }
  await advanceHelp(input)
  await advanceHelp(input)
  assert.equal(store.ensureLoaded().budget.tickets,before+2)
  const actor=f.engine.goalActor()
  const conclusion=await f.engine.coordination.submitConclusion(c.id,{planId:plan.id,summary:'investigation result',
    claims:[{id:'O1',kind:'observation',text:'investigated',target:goal.id,verifierRole:'reviewer'}],
    deliverables:outputs,evidenceRefs:outputs.map(o=>o.evidenceRef)},{actor})
  await advanceHelp(input)
  assert.equal(node.status,'waiting-external')
  await f.engine.coordination.decideConclusion(c.id,conclusion.id,{accept:true,note:'reviewed',actor})
  await advanceHelp(input)
  assert.equal(node.status,'pending',JSON.stringify(node.lastError))
  assert.equal(node.assistance.answer.summary,'investigation result')
  assert.equal((await store.listRecords('verification')).records.length,0)
})

test('L2 policy drives local investigation through independent review and automatic handoff',async t=>{
  const f=await fixture(t,{workflowEnabled:true})
  const repo=f.config.repos[0]
  repo.workflow.coordination.policy={autoStart:true,autoAdopt:['initial','ordinary'],autoWake:true,autoRun:true,autoDispatch:true,autoAcceptConclusion:true}
  const roles=['role-builtin-investigator','role-builtin-reviewer']
  repo.workflow.execution={profiles:{default:{backend:'dsh'}},bindings:{},assistance:{mode:'on-demand',roles,approval:'policy',timeoutMinutes:10}}
  const draft=await f.engine.goals.addDraft({objective:'局部调查',repo:'web'},f.config)
  const goal=await f.engine.goals.open(draft,f.config)
  goal.autonomy={enabled:true}
  assert.equal(await f.engine.ensureGoalCollaboration(goal,f.config),null)
  assert.equal(f.engine.coordination.collaborations().length,0)
  const store=await f.engine.goals.workflowFor(goal)
  const state=store.ensureLoaded()
  const node=state.nodes[0]
  const {openHelp,advanceHelp}=await import('./assistance.js')
  const ticket={id:'question',helpRequest:{requestedLevel:'L2',problem:'conflict',reason:'two areas',attempted:['compare'],requiredRoles:roles,expectedOutput:'proof',blocking:true,requestedCapabilities:['repository.read']}}
  await store.patchNode(node.id,{status:'dispatching',ticketId:ticket.id})
  const input={store,goal,engine:f.engine,repo}
  let wakes=0
  const executed=[]
  const usage={total_tokens:30,input_tokens:15,output_tokens:15}
  f.engine.deps.runWorker=async()=>{
    const action=++wakes===1 ? {action:'plan',title:'local',tasks:roles.map((roleId,i)=>({
      roleId,key:'s'+i,title:'调查'+i,description:'只读核查',dependsOn:i?['s0']:[],requiredOutputs:['result'+i]}))} :
      {action:'conclusion',summary:'investigated',claims:[{id:'O1',kind:'observation',text:'investigated',target:goal.id,verifierRole:'reviewer'}],
        evidenceRefs:executed.map(id=>'ticket:'+id)}
    return {text:JSON.stringify(action),usage,sessionId:'fake'+wakes,timedOut:false,toolCalls:[]}
  }
  f.engine.deps.executeTicket=async({engine,ticketId})=>{
    await engine.state.atomic(doc=>{
      const t=doc.tickets[ticketId]
      t.status='closed'
      t.links={report:{text:JSON.stringify({answer:'ok',evidenceRefs:['src:1'],verdict:'pass',checkedTickets:[...executed],
        outputs:t.requiredOutputs.map(output=>({output,finding:'ok',evidenceRef:'src:1'}))})}}
    })
    executed.push(ticketId)
    return {id:'run_'+ticketId,ticketId,status:'succeeded',usage}
  }
  await openHelp({...input,node,ticket})
  await advanceHelp(input)
  const current=()=>store.ensureLoaded().nodes.find(n=>n.id===node.id)
  const id=current().assistance.collaborationId
  assert.ok(id,JSON.stringify(current().lastError))
  for(let i=0;i<35 && !current().assistance.answer;i++){
    await f.engine.coordinatorRuns?.get(id)
    await f.engine.dispatchQueue
    await f.engine.collaborationTick()
    await advanceHelp(input)
    await new Promise(resolve=>setTimeout(resolve,20))
  }
  const detail=f.engine.coordinationDetail(id)
  assert.equal(detail.status,'closed',JSON.stringify([wakes,executed,current().lastError,detail.currentPlan?.tasks.map(t=>t.status),detail.messages?.at(-1)?.body]))
  assert.equal(wakes,2)
  assert.equal(executed.length,2)
  assert.equal(current().status,'pending')
  assert.equal(current().assistance.answer.summary,'investigated')
  assert.equal((await store.listRecords('verification')).records.length,0)
})

test('acceptance only pins dev and confirms the scoped ledger without an implementation ticket', async t => {
  const { execFileSync } = await import('node:child_process')
  const { engine, config, repoRoot } = await fixture(t, { workflowEnabled: true })
  const git = (...args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim()
  await mkdir(join(repoRoot, 'scripts'))
  await writeFile(join(repoRoot, 'scripts/dev.sh'), `#!/bin/bash\nnode -e 'const http=require("http"); for (const p of [Number(process.env.SERVER_PORT),Number(process.env.FRONTEND_PORT)]) http.createServer((q,r)=>{r.end("ok")}).listen(p,"127.0.0.1")'\n`)
  git('init', '-q', '-b', 'dev')
  git('add', '.')
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'spec')
  git('remote', 'add', 'origin', repoRoot)
  git('checkout', '-qb', 'personal')
  const repo = config.repos[0]
  repo.id = config.defaultRepo = 'ml-ebs'
  repo.baseBranch = 'dev'
  repo.workflow.execution = {service:{start:['bash','scripts/dev.sh'],port:32122}, profiles: { default: { backend: 'claude' } }, bindings: {} }
  const draft = await engine.goals.addDraft({ objective: '验收 dev', repo: 'ml-ebs', acceptanceOnly: true,
    mode: 'loop', env: 'uat', scope: [{ uc: 'UC-COLLAB', acIds: ['AC-COLLAB-001'] }],
    uatPermissions: { enabled: true, environment: 'uat', acIds: ['AC-COLLAB-001'], accountRefs: [],
      testDataRef: 'test', allowedActions: ['read-only-verification'] } }, config)
  const goal = await engine.goals.open(draft, config)
  await engine.goals.confirmWorkflowScope(goal)
  const ledger = (await engine.goals.workflowFor(goal)).ensureLoaded()
  assert.deepEqual(ledger.nodes.map(n => n.id), ['confirm-contract', 'start-local-uat', 'local-uat', 'validate-acs'])
  assert.equal(ledger.contract.target, git('rev-parse', 'dev'))
  assert.equal(ledger.nodes[2].candidate.commit, ledger.contract.target)
  assert.equal(ledger.contract.acs[0].evidence, '单测')
  assert.equal(ledger.contract.endpoint, 'completed')
  assert.equal(git('branch', '--show-current'), 'personal')
  assert.deepEqual(goal.doneWhen.map(item => item.id), ['all_acs_verified'])
  const { startLocalUat, stopLocalUat } = await import('./local-uat.js')
  const { createServer } = await import('node:net')
  const { inputDigestsOf, advanceWorkflow } = await import('./workflow-run.js')
  const port = () => new Promise(resolve => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
  const store = await engine.goals.workflowFor(goal)
  const candidate = goal.acceptanceBase
  const run = await startLocalUat({ store, worktree: repoRoot, candidate, environment: 'uat',
    acDigest: ledger.contract.specDigest, service:{start:['bash','scripts/dev.sh'],port:await port(),frontendPort:await port()} })
  try {
    await writeFile(join(run.evidenceDir, 'result.txt'), 'local test fixture')
    await store.atomic(state => {
      Object.assign(state.nodes[0], { status: 'succeeded', outputDigest: candidate.commit, outputRefs: [state.contract.confirmationRef] })
      Object.assign(state.nodes[1], { status: 'succeeded', outputDigest: 'ready', outputs: { localRun: run } })
      Object.assign(state.nodes[2], { status: 'dispatching', attempt: 1, ticketId: 'uat-ticket' })
      const digests = inputDigestsOf({ nodes: state.nodes, contract: { ...state.contract, contractRevision: 1 }, revision: state.revision })
      for (const node of state.nodes.slice(0, 3)) node.inputDigest = digests[node.id]
    })
    const acs = [{ acId: 'AC-COLLAB-001', result: 'passed', operations: 'test', observed: 'ok', traceRefs: ['test:Fixture#collab'], evidenceRefs: ['result.txt'] }]
    engine.state.tickets['uat-ticket'] = { id: 'uat-ticket', status: 'closed',
      workflow: { goalId: goal.id, nodeId: 'local-uat', candidate },
      links: { report: { text: '```json\n' + JSON.stringify({ acs }) + '\n```' } } }
    for (let i = 0; i < 4; i++) {
      const view = await engine.goals.refreshWorkflow(goal)
      await advanceWorkflow({ engine, goal, store, view })
    }
    const result = await engine.goals.refreshWorkflow(goal)
    assert.equal(result.status, 'completed', JSON.stringify([result.acs, store.ensureLoaded().nodes.map(n => [n.id, n.status, n.lastError])]))
    assert.equal(result.outcome, 'passed')
    assert.equal(result.endpoint, 'completed')
  } finally { await stopLocalUat(store) }
})

test('纯验收从来源清单生成剩余范围，预览后 dev 变化拒绝旧草稿', async t => {
  const { execFileSync } = await import('node:child_process')
  const { engine, config, repoRoot } = await fixture(t, {workflowEnabled:true})
  const git = (...args) => execFileSync('git', ['-c','user.name=test','-c','user.email=test@example.com',...args],
    {cwd:repoRoot,encoding:'utf8'}).trim()
  await mkdir(join(repoRoot,'scripts'))
  await writeFile(join(repoRoot,'scripts/dev.sh'),'#!/bin/bash\nexit 1\n')
  git('init','-q','-b','dev')
  git('add','.')
  git('commit','-qm','fixture')
  git('remote','add','origin',repoRoot)
  const repo = config.repos[0]
  repo.id = config.defaultRepo = 'ml-ebs'
  repo.baseBranch = 'dev'
  repo.workflow.execution = {service:{start:['bash','scripts/dev.sh'],port:32122},profiles:{default:{backend:'claude'}},bindings:{}}
  const sourceTask = {taskId:'TASK-261125-00322',revision:'1',digest:'b'.repeat(64),
    slices:[{id:'test',uc:'UC-COLLAB',acIds:['AC-COLLAB-001']}]}
  const card = await engine.goalDraft({objective:'核验剩余单测',repo:'ml-ebs',env:'uat',mode:'loop',
    sourceTask, acceptanceOnly:true, remainingOnly:true, uatPermissions:{enabled:true,environment:'uat',
      accountRefs:[],allowedActions:['read-only-verification'],testDataRef:'fixture'}})
  assert.deepEqual(card.uatPermissions.acIds,['AC-COLLAB-001'])
  assert.equal(card.remainingTarget,git('rev-parse','HEAD'))
  assert.deepEqual(card.scope,[{uc:'UC-COLLAB',acIds:['AC-COLLAB-001']}])
  git('commit','--allow-empty','-qm','new dev')
  await assert.rejects(engine.goals.open(engine.goals.drafts().find(d => d.key===card.key),config),/候选已变化/)
  assert.equal(engine.goals.list().length,0)
})

test('business phases archive separate evidence, recover a lost report and finish once', async t => {
  const { execFileSync } = await import('node:child_process')
  const { engine, config, repoRoot } = await fixture(t, { workflowEnabled: true })
  const git = (...args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim()
  await mkdir(join(repoRoot, 'scripts'))
  await writeFile(join(repoRoot, 'scripts/dev.sh'), `#!/bin/bash\nnode -e 'const http=require("http"); for (const p of [Number(process.env.SERVER_PORT),Number(process.env.FRONTEND_PORT)]) http.createServer((q,r)=>{r.end("ok")}).listen(p,"127.0.0.1")'\n`)
  git('init', '-q', '-b', 'dev')
  git('add', '.')
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'spec')
  git('remote', 'add', 'origin', repoRoot)
  git('checkout', '-qb', 'personal')
  const repo = config.repos[0]
  repo.id = config.defaultRepo = 'ml-ebs'
  repo.baseBranch = 'dev'
  repo.workflow.execution = {service:{start:['bash','scripts/dev.sh'],port:32122}, profiles: { default: { backend: 'claude' } }, bindings: {} }
  const draft = await engine.goals.addDraft({ objective: '验收 dev', repo: 'ml-ebs', acceptanceOnly: true,
    mode: 'loop', env: 'uat', scope: [{ uc: 'UC-COLLAB', acIds: ['AC-COLLAB-001'] }],
    uatPermissions: { enabled: true, environment: 'uat', acIds: ['AC-COLLAB-001'], accountRefs: [],
      testDataRef: 'test', allowedActions: ['read-only-verification'] } }, config)
  const goal = await engine.goals.open(draft, config)
  // Synthetic grant after opening avoids desktop credentials and the machine endpoint pin.
  goal.uatPermissions.accountRefs=['business:0001911'];goal.uatPermissions.allowedActions=['business-uat','prepare-samples']
  await engine.goals.confirmWorkflowScope(goal)
  const ledger = (await engine.goals.workflowFor(goal)).ensureLoaded()
  assert.deepEqual(ledger.nodes.map(n => n.id), ['confirm-contract', 'start-local-uat', 'local-uat', 'validate-acs'])
  assert.equal(ledger.contract.target, git('rev-parse', 'dev'))
  assert.equal(ledger.nodes[2].candidate.commit, ledger.contract.target)
  assert.equal(ledger.contract.acs[0].evidence, '单测')
  assert.equal(ledger.contract.endpoint, 'completed')
  assert.equal(git('branch', '--show-current'), 'personal')
  assert.deepEqual(goal.doneWhen.map(item => item.id), ['all_acs_verified'])
  const { startLocalUat, stopLocalUat } = await import('./local-uat.js')
  const { createServer } = await import('node:net')
  const { inputDigestsOf, advanceWorkflow } = await import('./workflow-run.js')
  const port = () => new Promise(resolve => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
  const store = await engine.goals.workflowFor(goal)
  const candidate = goal.acceptanceBase
  const acId='AC-COLLAB-001'
  const plan=[{acId,action:'sample',purpose:'fixture'}]
  const evidence={observed:'fixture observation',result:'passed',evidenceRefs:['proof.json']}
  const checks=['environment','account-scope','approval-role','dependencies','period','sample']
    .map(action=>({...evidence,action,result:action==='sample'?'missing':'passed'}))
  const phases=[
    {phase:'preflight',rows:[{acId,checks:checks.map(c=>c.action==='environment'?{...c,result:'blocked'}:c)}]},
    {phase:'preflight',plan,rows:[{acId,checks}]},
    {phase:'prepare',samples:[{...evidence,...plan[0],account:'0001911',ref:'12',externalRef:'not-posted',retention:'retain'}]},
    {phase:'verify',acs:[{...evidence,acId,traceRef:'test:Fixture#check',operations:'test',
      checks:['precondition','expected-result','side-effects'].map(action=>({...evidence,action}))}]},
  ]
  try {
    for (const [index,report] of phases.entries()) {
      const run=await startLocalUat({store,worktree:repoRoot,candidate,environment:'uat',
        acDigest:ledger.contract.specDigest,service:{start:['bash','scripts/dev.sh'],port:await port(),frontendPort:await port()}})
      const ticketId='uat-biz-'+index
      await writeFile(join(run.evidenceDir,'proof.json'),JSON.stringify({index}))
      if(index===3) await writeFile(join(run.evidenceDir,'verification.json'),JSON.stringify(report))
      await store.atomic(state=>{
        if(index===0) {
          state.nodes[2].businessPhase='preflight'
          state.contract.businessChecksRequired=true
        }
        assert.equal(state.nodes[2].businessPhase,report.phase)
        Object.assign(state.nodes[0],{status:'succeeded',outputDigest:candidate.commit,outputRefs:[state.contract.confirmationRef]})
        Object.assign(state.nodes[1],{status:'succeeded',outputDigest:'ready'+index,outputs:{localRun:run}})
        Object.assign(state.nodes[2],{status:'dispatching',attempt:index+1,ticketId})
        const digests=inputDigestsOf({nodes:state.nodes,contract:{...state.contract,contractRevision:1},revision:state.revision})
        for(const node of state.nodes.slice(0,3)) node.inputDigest=digests[node.id]
      })
      engine.state.tickets[ticketId]={id:ticketId,status:'closed',workflow:{goalId:goal.id,nodeId:'local-uat',candidate},
        links:{report:{text:index===3?'truncated':'```json\n'+JSON.stringify(report)+'\n```'}}}
      const view=await engine.goals.refreshWorkflow(goal)
      await advanceWorkflow({engine,goal,store,view})
      const state=store.ensureLoaded()
      if(index<3){
        assert.equal(state.nodes[2].businessHistory.at(-1).retry,index===0)
        assert.equal(state.nodes[2].businessHistory?.length,index+1,JSON.stringify(state.nodes[2].lastError))
        // Immediately attempts the next start and refuses our deliberately incomplete fixture grant.
        assert.equal(state.nodes[1].status,'waiting-human')
        assert.match(state.nodes[1].lastError.reason,/只读授权/)
        assert.equal((await store.listRecords('verification')).records.length,0)
      }
    }
    for(let i=0;i<4;i++) await advanceWorkflow({engine,goal,store,view:await engine.goals.refreshWorkflow(goal)})
    const final=await engine.goals.refreshWorkflow(goal)
    assert.equal(final.status,'completed',JSON.stringify(store.ensureLoaded().nodes.map(n=>[n.status,n.lastError])))
    assert.equal(final.outcome,'passed')
    assert.equal((await store.listRecords('verification')).records.length,1)
  } finally {await stopLocalUat(store)}
})
