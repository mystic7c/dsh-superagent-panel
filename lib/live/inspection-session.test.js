import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {claimSession} from './inspection-session.js'
test('a session is scoped to one frozen plan, owner, paths and lifetime',async t=>{
  const root=await mkdtemp(join(tmpdir(),'session-test-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const digest='a'.repeat(64)
  const goal={env:'uat',id:'test'}
  const checks=[{path:'/me',field:'name'}]
  const repo={id:'demo',workflow:{execution:{session:'reader',resources:{credentials:['reader']}}}}
  const grant={repo:'demo',credential:'reader',plan:digest,expires:Date.now()+60000,subject:'example',userKey:'name',passwordKey:'pwd',login:'/login',logout:'/logout',tokenField:'session',reads:checks}
  await mkdir(join(root,'inspections','test'),{recursive:true})
  const save=async patch=>writeFile(join(root,'session-'+digest+'.json'),JSON.stringify({...grant,...patch}),{mode:0o600})
  const claim=()=>claimSession(root,goal,{digest,checks,proposal:{}},repo,{})
  for(const patch of [{repo:'other'},{expires:0},{login:'//wrong'},{reads:[]},{plan:'other'},{credential:'other'}]){
    await save(patch)
    await assert.rejects(claim())
  }
  const file=join(root,'password')
  await writeFile(file,'private',{mode:0o600})
  await save({file,logoutField:'ok',logoutValue:true})
  const session=await claim()
  assert.throws(()=>session.headers('/me','name'))
  await assert.rejects(claim())
  let logout=false
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(options.redirect,'error')
    if(url.endsWith('/login')){
      assert.deepEqual(JSON.parse(options.body),{name:'example',pwd:'private'})
      return Response.json({session:'test-token'})
    }
    assert.equal(options.headers.authorization,'Bearer test-token')
    return Response.json({ok:logout})
  })
  const verify=async()=>{}
  await session.login('http://localhost',verify)
  assert.throws(()=>session.headers('/other','name'))
  assert.throws(()=>session.headers('/me','password'))
  assert.equal(session.headers('/me','name').authorization,'Bearer test-token')
  await assert.rejects(session.logout('http://localhost',verify),/unconfirmed/)
  logout=true
  assert.equal(await session.logout('http://localhost',verify),true)
  assert.throws(()=>session.headers('/me','name'))
})

test('read paths bind the exact query without allowing alternate routes or repeated keys',async()=>{
  const {observationPath}=await import('./inspection-planner.js')
  assert.ok(observationPath('/items?scope=42&mode=read'))
  for(const p of ['/items?scope=2&scope=1','//remote','/a/../b','/a?x=%2F','/a?a=1?b=2','/a?x=#'])assert.equal(observationPath(p),false)
})

test('restart cannot promote complete observations while logout remains unknown',async t=>{
  const {recoverInspection}=await import('./inspection.js')
  const {saveLedger}=await import('./change-ledger.js')
  const root=await mkdtemp(join(tmpdir(),'session-recovery-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const goal={id:'check',env:'uat',inspection:{plan:'checksum',result:'running'}}
  for(const session of ['opening','active']){
    await saveLedger(root,{goal:goal.id,plan:'checksum',commit:'candidate',keys:[],rows:[],service:{},released:true,
      session,proof:{plan:'checksum',commit:'candidate',result:'passed',reviewComplete:true}})
    const proof=await recoverInspection(root,goal)
    assert.equal(proof.result,'blocked')
    assert.equal(proof.error,'logout-unconfirmed')
  }
})
