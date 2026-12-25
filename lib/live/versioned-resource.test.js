import test from 'node:test'
import assert from 'node:assert/strict'
import {versionedResources} from './versioned-resource.js'
import {transaction} from './change-ledger.js'

for(const scenario of ['ok','concurrent','lost','expired']){
  test('conditional JSON readback and restoration: '+scenario,async t=>{
    const row={phase:'prepare',path:'/settings',value:'true'}
    const spec={path:row.path,field:'data.enabled',type:'boolean',before:'false',
      valueKey:'enabled',version:'data.revision',versionKey:'expected'}
    let revision=1,enabled=scenario==='expired',writes=0
    t.mock.method(globalThis,'fetch',async(url,opts)=>{
      if(opts.method==='PATCH'){
        const body=JSON.parse(opts.body)
        assert.equal(body.expected,revision)
        writes++
        enabled=body.enabled
        revision++
        if(scenario==='lost')throw Error('lost acknowledgement')
      }
      return Response.json({data:{enabled,revision}})
    })
    const call=versionedResources([spec],[row],new Map()).get(row.path)
    const tx=transaction({rows:[row]},(_,write)=>call('http://localhost',{},write),async()=>{})
    if(scenario==='expired'){
      await assert.rejects(tx.preflight())
      assert.equal(writes,0)
      return
    }
    await tx.preflight()
    if(scenario==='lost')await assert.rejects(tx.apply('prepare'))
    else await tx.apply('prepare')
    if(scenario==='concurrent')revision++
    assert.equal(await tx.restore(),scenario==='ok')
    assert.equal(enabled,scenario!=='ok')
    assert.equal(writes,scenario==='ok'?2:1)
  })
}

test('selection readback preserves another user choice before restoration',async t=>{
  const {bindSelections}=await import('./versioned-resource.js')
  const row={path:'/choose',phase:'execute',value:'blue'}
  const resources=new Map()
  bindSelections(resources,[{path:row.path,read:'/current',field:'selected',before:'red',
    valueKey:'choice',successField:'code',successCode:200}],[row],new Map())
  let selected='red',writes=0
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(init.method==='POST'){selected=JSON.parse(init.body).choice;writes++}
    return Response.json({code:200,selected})
  })
  const tx=transaction({rows:[row]},(_,w)=>resources.get(row.path)('http://localhost',{},w),async()=>{})
  await tx.preflight()
  await tx.apply('execute')
  assert.equal(selected,'blue')
  selected='green'
  assert.equal(await tx.restore(),false)
  assert.equal(writes,1)
  assert.equal(selected,'green')
})
