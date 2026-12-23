import test from 'node:test'
import assert from 'node:assert/strict'
import {bindTeamTasks, deferTeamWake, teamConclusion} from './assistance.js'

const task={key:'a',id:'PT1',requiredOutputs:['x','y']}
test('local revision binds by stable key without dropping required outputs',()=>{
  const plan={tasks:[task]}
  assert.deepEqual(bindTeamTasks(plan,[{key:'a',requiredOutputs:['y']}]),[task])
  for(const input of [[],[{key:'a',id:'unknown'}],[task,task]]) assert.throws(()=>bindTeamTasks(plan,input))
  assert.throws(()=>bindTeamTasks({tasks:[{...task,ticketId:'a'}]},[task]))
})

test('team batches progress, reserves final wake and never invents a missing output',()=>{
  const row={...task,ticketId:'t',instanceId:'i',status:'active'}
  const raw={id:'c',parent:{helpKey:'h'},goalId:'g',plans:[{id:'p',tasks:[row]}],currentPlanId:'p',events:[],budget:{maxRuns:8,usedRuns:7}}
  assert.ok(deferTeamWake(raw))
  row.status='blocked'
  assert.ok(deferTeamWake(raw))
  raw.budget.usedRuns--
  assert.equal(deferTeamWake(raw),false)
  row.status='succeeded'
  assert.equal(deferTeamWake(raw),false)
  const ticket={id:'t',status:'closed',goalId:'g',collaboration:{collaborationId:'c',taskId:'PT1',instanceId:'i',planId:'p'},
    links:{report:{text:JSON.stringify({answer:'ok',evidenceRefs:['src:1'],outputs:[
      {output:'x',finding:'found',evidenceRef:'src:1'},{output:'y',finding:'missing',evidenceRef:'other'}]})}}}
  const assemble=(doc={})=>teamConclusion({state:{tickets:{t:ticket}}},raw,doc)
  assert.deepEqual(assemble(),{deliverables:[{taskId:'PT1',output:'x',evidenceRef:'ticket:t'}],evidenceRefs:['ticket:t']})
  assert.deepEqual(assemble(assemble()),assemble())
  ticket.collaboration.planId='stale'
  assert.deepEqual(assemble().deliverables,[])
})

test('member evidence requires each named finding and a matching citation',async()=>{
  const {validMemberOutputs}=await import('./assistance.js')
  const text=JSON.stringify({answer:'a',evidenceRefs:['file:1'],outputs:[{output:'x',finding:'ok',evidenceRef:'file:1'}]})
  assert.ok(validMemberOutputs(text,['x']))
  assert.equal(validMemberOutputs(text,['x','y']),false)
  assert.equal(validMemberOutputs('invalid',['x']),false)
})
