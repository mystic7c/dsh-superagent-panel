import test from 'node:test'
import assert from 'node:assert/strict'
import { taskCoverage } from './task-intake.js'
const snapshot = { taskId: 'issue/42', revision: 'v1', digest: 'a'.repeat(64),
  slices: [{ id: 'config', acIds: ['check-015'] }, { id: 'menu', acIds: ['check-016'] }] }
test('one selected UC cannot make the whole external task ready', () => {
  const result = taskCoverage({ sourceTask: snapshot, scopedAcs: ['check-015'] })
  assert.deepEqual(result.missingAcs, ['check-016'])
  assert.ok(result.blockers.includes('scope-incomplete'))
  assert.equal(result.taskReady, false)
})
test('unknown source, malformed identifier, duplicate goal and upstream currentness park acceptance', () => {
  assert.ok(taskCoverage().blockers.includes('source-task-missing'))
  assert.ok(taskCoverage({ sourceTask: { ...snapshot, taskId: 'bad\nkey' } }).blockers.includes('source-task-missing'))
  const result = taskCoverage({ sourceTask: snapshot, scopedAcs: ['check-015', 'check-016'],
    existingGoals: [{ id: 'G-000001', sourceTask: snapshot, state: 'active' }] })
  assert.deepEqual(result.duplicateGoalIds, ['G-000001'])
  assert.ok(result.blockers.includes('source-currentness-unverified'))
})

test('cross-goal task checklist distinguishes current evidence, old versions, defects and exclusions', async () => {
  const { acceptanceChecklist } = await import('./task-intake.js')
  const sourceTask = { ...snapshot, slices: snapshot.slices.map(s => ({ ...s, uc: 'UC-CHECK' })) }
  const goals = sourceTask.slices.map((s, index) => ({ id: 'G-' + index, sourceTask, state: 'done', repo: 'sample-project',
    view: { status: 'completed', contract: { target: 'dev-a', environment: 'uat' },
      acs: [{ id: s.acIds[0], evidence: 'UAT', digest: 'abc', evidenceRefs: ['file'], state: 'passed', validity: 'current' }] } }))
  const read = () => acceptanceChecklist(goals[1], goals, g => g.view)
  assert.equal(read().readyForReview, true)
  assert.equal(read().taskReady, false)
  goals[0].view.contract.target = 'old'
  assert.equal(read().rows[0].state, 'reference')
  goals[0].view.contract.target = 'dev-a'
  goals[0].view.acs[0].state = 'failed'
  assert.equal(read().rows[0].state, 'defect')
  sourceTask.slices[0].excludedReason = 'later'
  assert.equal(read().rows[0].state, 'excluded')
  assert.equal(read().readyForReview, false)
})

test('external tools can append only verified rows once with a current scoped grant',async()=>{
  const {appendAcceptanceRecord}=await import('./task-intake.js')
  const goal={state:'done',repo:'repo'}
  const row={state:'passed',id:'random-45',history:[{matches:true,valid:true,refs:['ref'],goalId:'g',digest:'hash'}]}
  const checklist={...snapshot,target:'head',blockers:[],rows:[row,{id:'another',state:'blocked'}]}
  const engine={goals:{get:()=>goal},goalView:()=>({checklist})}
  const current={...snapshot,closed:false,scope:[row.id],receipts:[]}
  let writes=0
  const tools={read:async()=>current,authorize:async()=>true,appendIfCurrent:async input=>{
    assert.equal(input.ifMatch,snapshot.revision)
    assert.deepEqual(input.record.checks.map(c=>c.id),[row.id])
    writes++
    current.receipts.push(input.idempotencyKey)
    throw Error('lost response')
  }}
  const run=()=>appendAcceptanceRecord(engine,'g',tools)
  for(const drift of [{closed:true},{closed:undefined},{revision:'new'},{digest:'new'},{taskId:'other'},{scope:[]}]){
    await assert.rejects(appendAcceptanceRecord(engine,'g',{...tools,read:async()=>({...current,...drift})}))
  }
  await assert.rejects(appendAcceptanceRecord(engine,'g',{...tools,authorize:async()=>false}))
  await assert.rejects(appendAcceptanceRecord(engine,'g',{...tools,appendIfCurrent:undefined}))
  let reads=0
  await assert.rejects(appendAcceptanceRecord(engine,'g',{...tools,read:async()=>({...current,closed:++reads>1})}))
  assert.equal(writes,0)
  await assert.rejects(run(),/lost response/)
  assert.equal((await run()).duplicate,true)
  assert.equal(writes,1)
})

test('external conditional append rejects a race after reread and reconciles an interrupted response',async t=>{
  const {createServer}=await import('node:http')
  const {appendAcceptanceRecord}=await import('./task-intake.js')
  const row={state:'passed',id:'a',history:[{matches:true,valid:true,refs:['ref'],goalId:'g',digest:'hash'}]}
  const checklist={...snapshot,target:'head',blockers:[],rows:[row,{state:'blocked',id:'b'}]}
  const engine={goals:{get:()=>({state:'done',repo:'test'})},goalView:()=>({checklist})}
  let race=true
  const source={...snapshot,scope:['a','b'],closed:false,receipts:[]}
  const records=[]
  const server=createServer(async(req,res)=>{
    if(req.method==='GET')return res.end(JSON.stringify(source))
    if(race){race=false;source.revision='v2'}
    if(req.headers['if-match']!==JSON.stringify(source.revision))return res.writeHead(412).end()
    let body=''
    for await(const chunk of req)body+=chunk
    records.push(JSON.parse(body))
    source.receipts.push(req.headers['idempotency-key'])
    res.destroy()
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.closeAllConnections();server.close()})
  const url='http://127.0.0.1:'+server.address().port
  const run=()=>appendAcceptanceRecord(engine,'g',{
    read:async()=> (await fetch(url)).json(),authorize:async()=>true,
    appendIfCurrent:async({record,ifMatch,idempotencyKey})=>{
      const response=await fetch(url,{method:'POST',headers:{'If-Match':JSON.stringify(ifMatch),'Idempotency-Key':idempotencyKey},body:JSON.stringify(record)})
      if(!response.ok)throw Error('conflict')
      return response.json()
    }
  })
  await assert.rejects(run(),/conflict/)
  assert.equal(records.length,0)
  await assert.rejects(run(),/范围已变化/)
  checklist.revision=source.revision
  await assert.rejects(run(),/fetch failed/)
  assert.equal((await run()).duplicate,true)
  assert.equal(records.length,1)
  assert.deepEqual(records[0].checks.map(c=>c.id),['a'])
  assert.equal(source.closed,false)
})
