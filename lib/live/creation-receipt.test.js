import test from 'node:test'
import assert from 'node:assert/strict'
import {validateCreation} from './creation-receipt.js'
import {transaction,transport} from './change-ledger.js'

const creation={id:'result.id',detail:'/entries/{id}',confirmId:'id',verify:[{field:'state',equals:'ready'}]}
const change={phase:'execute',path:'/entries',value:'x',retainReason:'audit'}
test('creation never replaces shared resources or accepts an unrestricted detail URL',()=>{
  const spec={method:'POST',creation}
  validateCreation(spec,change)
  assert.throws(()=>validateCreation(spec,{}))
  assert.throws(()=>validateCreation({...spec,method:'PUT'},change))
  for(const detail of ['//host/{id}','/../{id}','/path/{id}/other','/path?x={id}'])
    assert.throws(()=>validateCreation({...spec,creation:{...creation,detail}},change))
})

for(const mode of ['lost','bad-id','different','wrong-state','accepted']){
  test('retained object proof and no replay: '+mode,async t=>{
    const row={...change}
    const log=[]
    const io=transport('http://localhost',async()=>{},()=>true,{
      creates:()=>true,mutation:()=>({creation,body:new FormData(),method:'POST',headers:{}})
    })
    const tx=transaction({rows:[row]},io,async()=>log.push(structuredClone(row)))
    let writes=0
    t.mock.method(globalThis,'fetch',async(url,init)=>{
      if(init.method==='POST'){
        writes++
        assert.equal(log.at(-1).state,'intent')
        assert.equal(log.at(-1).key,init.headers['Idempotency-Key'])
        if(mode==='lost')throw Error('disconnected')
        return Response.json({result:{id:mode==='bad-id'?'../secret':'new_1'}},{status:202})
      }
      assert.equal(url,'http://localhost/entries/new_1')
      assert.equal(log.at(-1).receipt,'new_1')
      return Response.json({id:mode==='different'?'old':'new_1',state:mode==='wrong-state'?'failed':'ready'})
    })
    await tx.preflight()
    if(mode==='accepted')await tx.apply('execute')
    else await assert.rejects(tx.apply('execute'),{code:'creation-unconfirmed'})
    assert.equal(await tx.restore(),mode==='accepted')
    assert.equal(row.state,mode==='accepted'?'retained':'unresolved')
    await assert.rejects(tx.apply('execute'))
    await assert.rejects(tx.preflight())
    assert.equal(writes,1)
  })
}
