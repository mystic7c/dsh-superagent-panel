import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,readdir,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {review,acquireResources,inference,digest} from './inspection-agent.js'

test('lease contention rolls back partial keys and cannot release a different owner',async t=>{
  const root=await mkdtemp(join(tmpdir(),'lease-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const release=await acquireResources(root,['Z','z'],'g1')
  await assert.rejects(acquireResources(root,['a','z'],'g2'),{code:'EEXIST'})
  const other=await acquireResources(root,['a'],'g3')
  await other()
  assert.deepEqual(await readdir(join(root,'leases')),[digest('z')])
  await writeFile(join(root,'leases',digest('z')),'other')
  await assert.rejects(release(),/所有者/)
})
test('only the named observation is available and a fabricated answer is rejected',async()=>{
  let reads=0
  const sha256=digest('fixture')
  const read=async()=>{reads++;return {sha256,status:200}}
  const ask=answers=>async()=>({model:'model',answer:answers.shift()})
  const action={action:'read',id:'response'}
  const report={result:'passed',status:200,observed:sha256}
  for(const bad of [{...action,url:'file:///'},{...action,id:'account'},report])
    await assert.rejects(review(ask([bad]),read,sha256))
  assert.equal(reads,0)
  await assert.rejects(review(ask([action,{...report,observed:'fake'}]),read,sha256))
  assert.equal((await review(ask([action,report]),read,sha256)).turns,2)
  for(const backend of ['dsh','claude','codex'])assert.throws(()=>inference(backend,{}))
})

import {observation} from './inspection.js'
import {serviceDeclaration} from './uat-preflight.js'
test('only a declared string field is compared, missing fields and path escapes fail closed',()=>{
  const bytes=Buffer.from('{"rows":[{"state":"ready"}]}')
  assert.equal(observation(bytes,'rows.0.state').toString(),'ready')
  for(const field of ['rows','rows.1.state','constructor'])assert.throws(()=>observation(bytes,field))
  for(const checkPath of ['//other','/../x','/a?password=1'])assert.throws(()=>serviceDeclaration({start:['node'],port:8888,checkPath}))
})

for(const backend of ['claude','codex'])test(backend+' inference exposes neither tools nor ambient secrets',async t=>{
  const reply={action:'read',id:'response'}
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(options.redirect,'error')
    assert.deepEqual(Object.keys(JSON.parse(options.body)).sort(),[backend==='claude'?'max_tokens':'max_completion_tokens','messages','model'])
    assert.ok(!options.body.includes('private-value'))
    assert.equal(options.headers.Authorization,'Bearer test-token')
    const text=JSON.stringify(reply)
    return Response.json({model:'fixture',content:[{type:'text',text}],choices:[{message:{content:text}}]})
  })
  const prefix=backend==='claude'?'ANTHROPIC':'OPENAI'
  const ask=inference(backend,{[prefix+'_MODEL']:'fixture',[prefix+'_AUTH_TOKEN']:'test-token',
    ...(backend==='codex'?{OPENAI_API_KEY:'test-token'}:{}),DB_PASSWORD:'private-value'})
  assert.deepEqual((await ask('test')).answer,reply)
})

test('transient inference failure retries only the model turn and never repeats a business read',async t=>{
  const ask=inference('claude',{ANTHROPIC_API_KEY:'fixture',ANTHROPIC_MODEL:'model'})
  let calls=0,reads=0
  const sha256=digest('result')
  t.mock.method(globalThis,'fetch',async()=>{
    calls++
    if(calls===2)return new Response('unavailable',{status:503})
    const answer=calls===1?{action:'read',id:'response'}:{result:'passed',status:200,observed:sha256}
    return Response.json({model:'model',content:[{type:'text',text:JSON.stringify(answer)}]})
  })
  await review(ask,async()=>{reads++;return {status:200,sha256}},sha256)
  assert.equal(reads,1)
  assert.equal(calls,3)
  await assert.rejects(ask('cancelled',AbortSignal.abort()))
  assert.equal(calls,3)
})
