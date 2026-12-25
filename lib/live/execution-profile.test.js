import test from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from './engine.js'
import { normalizeRepos } from './repos.js'
import { builtinRoles } from './roles.js'
import { executionProfile, mirrorComplete, instanceWorker } from './execution-profile.js'
import { resolveNodeDispatch } from './dispatch.js'
import { templateOf } from './workflow.js'

const execution = {profiles:{default:{backend:'dsh'},review:{backend:'dsh',model:{model:'audit'}}},bindings:{'review-code':'review'}}
const config=normalizeRepos({repos:[{id:'ml-ebs',repo:process.cwd(),workflow:{enabled:true,template:'change',execution}}],executor:{workers:{dsh:{enabled:true}}}})
test('all five change nodes can resolve directly without a worker bot or collaboration',async()=>{
  const roles=builtinRoles()
  const fixture={readConfig:()=>({config}),roles:{rolesView:()=>({roles}),roleDetail:id=>roles.find(r=>r.id===id)},ctx:{get:()=>({})}}
  const result=await Engine.prototype.inspectExecution.call(fixture,'ml-ebs','change',true)
  assert.equal(result.ready,true,JSON.stringify(result))
  assert.equal(result.items.length,5)
  assert.equal(result.coordination,false)
  assert.equal(result.items[3].profile,'review')
  for(const node of templateOf('change', { localUat: true }).nodes.filter(n=>n.kind==='bot')){
    const bot=instanceWorker({id:'A-100',effectiveBrief:{}},node,execution.profiles.default)
    const d=await resolveNodeDispatch({ticket:{botOverride:bot.id},node,config,bots:[bot],options:{repoId:'ml-ebs',roles,probe:async()=>({state:'available'})}})
    assert.equal(d.picked,bot.id)
    assert.equal(bot.deliverable,node.deliverable)
  }
})
test('reject unknown bindings and inline secret fields',()=>{
  assert.throws(()=>executionProfile({...execution,bindings:{implement:'unknown'}}))
  assert.throws(()=>executionProfile({...execution,resources:{password:'invalid'}}))
})
test('only exact completed workflow mirrors can be archived without conclusion acceptance',()=>{
  const node={id:'dev',ticketId:'t1',taskRole:'implement',status:'succeeded'}
  const ledger={goalId:'g',status:'completed',outcome:'passed',nodes:[node]}
  const view={goalId:'g',status:'active',currentPlan:{tasks:[{...node,nodeId:node.id}]}}
  assert.equal(mirrorComplete(view,ledger),true)
  const raw={...view,currentPlan:undefined,currentPlanId:'p1',plans:[{id:'p1',...view.currentPlan}]}
  assert.equal(mirrorComplete(raw,ledger),true)
  assert.equal(mirrorComplete({...raw,currentPlanId:'p2'},ledger),false)
  for(const patch of [{parent:{nodeId:'dev'}},{messages:[{status:'open',kind:'conflict'}]},
    {plans:[{status:'proposed'}]},{currentPlan:{tasks:[{...node,nodeId:'dev',ticketId:'other'}]}}]){
    assert.equal(mirrorComplete({...view,...patch},ledger),false)
  }
})
