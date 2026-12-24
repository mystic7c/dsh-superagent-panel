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
