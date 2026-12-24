import test from 'node:test'
import assert from 'node:assert/strict'
import {inspectHelp} from './inspection-help.js'
import {diagnosticRequest} from './assistance.js'
const roles=['investigation','review'].map(workType=>({workType,id:workType,status:'active'}))
const cfg={mode:'on-demand',roles:roles.map(r=>r.id),approval:'policy',timeoutMinutes:1}
function fixture(){
  const proof={proposal:{answer:{checks:[{index:0},{index:1}]}},observations:[0,1].map(()=>({status:200,expected:'x',sha256:'x'})),manifest:['a','b']}
  const calls=[]
  const ask=async prompt=>{
    calls.push(prompt)
    const data=JSON.parse(prompt.split(' Data: ')[1])
    return {model:'test',answer:data.checks?{indexes:[0,1],synthesis:true}:data.index!=null?{index:data.index,passed:true}:{indexes:[0,1],passed:true}}
  }
  return {proof,roles,cfg,goal:{objective:'SECRET OBJECTIVE',maxTickets:5},active:()=>true,save:async()=>{},calls,ask}
}
test('only scoped branches, coordinator then parent, no nested tools',async()=>{
  const f=fixture()
  await inspectHelp(f)
  assert.equal(f.calls.length,5)
  assert.ok(f.calls.slice(1).every(s=>!s.includes('SECRET OBJECTIVE')))
  assert.equal(f.proof.help.state,'returned')
  assert.equal(f.proof.help.coordinator.state,'returned')
  assert.deepEqual(f.proof.help.answer.indexes,[0,1])
})
test('refuse duplicates, insufficient scope, budget and incomplete results',async()=>{
  for(const indexes of [[0,0],[0,2],[0]]){
    await assert.rejects(inspectHelp({...fixture(),ask:async()=>({model:'test',answer:{indexes,synthesis:true}})}))
  }
  for(const patch of [{roles:[]},{goal:{maxTickets:3}},{cfg:{...cfg,mode:'specialist'}},{active:()=>false}]){
    await assert.rejects(inspectHelp({...fixture(),...patch}))
  }
  const f=fixture()
  f.proof.observations[1].status=404
  await assert.rejects(inspectHelp(f))
  assert.equal(f.proof.help.state,'interrupted')
  assert.ok(f.proof.help.members.every(m=>m.state!=='running'))
})
test('no assistance when off, one timeout diagnostic only on confirmed read-only exit',async()=>{
  const f=fixture()
  await inspectHelp({...f,cfg:{mode:'off'}})
  assert.equal(f.calls.length,0)
  const repo={workflow:{execution:{assistance:cfg}}}
  const node={taskRole:'investigate'}, ticket={status:'failed',workflow:{allowHelp:true,deliverable:'report'}}
  const run={status:'failed',exitConfirmed:true,stopReason:'timeout'}
  const request=()=>diagnosticRequest(node,ticket,run,repo,roles)
  assert.equal(request().requestedLevel,'L1')
  run.exitConfirmed=false
  assert.equal(request(),undefined)
  run.exitConfirmed=true
  node.assistance={answer:{}}
  assert.equal(request(),undefined)
})
