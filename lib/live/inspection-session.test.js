import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {claimSession,previewSession} from './inspection-session.js'
test('a session is scoped to one frozen plan, owner, paths and lifetime',async t=>{
  const root=await mkdtemp(join(tmpdir(),'session-test-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const digest='a'.repeat(64)
  const goal={env:'uat',id:'test'}
  const checks=[{path:'/me',field:'name'}]
  const repo={repo:root,id:'demo',workflow:{execution:{session:'reader',resources:{credentials:['reader']}}}}
  const service={start:['node','app.js'],port:7011,frontendPort:7011,health:'/'}
  const grant={repo:'demo',directory:root,service,commit:'abc',credential:'reader',expires:Date.now()+60000,subject:'example',userKey:'name',passwordKey:'pwd',login:'/login',logout:'/logout',tokenField:'session',reads:checks}
  await mkdir(join(root,'inspections','test'),{recursive:true})
  const save=async patch=>writeFile(join(root,'session-'+createHash('sha256').update(JSON.stringify(['demo','reader'])).digest('hex')+'.json'),JSON.stringify({...grant,...patch}),{mode:0o600})
  const plan={digest,checks,proposal:{}}
  const claim=async()=>{
    await previewSession(root,{...goal,key:'draft'},plan,repo,service,'abc')
    return claimSession(root,goal,plan,repo,service)
  }
  const file=join(root,'password')
  await writeFile(file,'private',{mode:0o600})
  grant.file=file
  for(const patch of [{repo:'other'},{expires:0},{login:'//wrong'},{reads:[]},{commit:'other'},{directory:'other'},{service:{...service,port:7022}},{credential:'other'}]){
    await save(patch)
    await assert.rejects(claim())
  }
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

test('authenticated actions require matching files, scope, frozen authorization and draft identity',async t=>{
  const root=await mkdtemp(join(tmpdir(),'authorized-action-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const sha=data=>createHash('sha256').update(data).digest('hex')
  const execution={session:'r',resources:{credentials:['r']}}
  const repo={id:'case',repo:root,workflow:{execution}}
  const service={port:7890,frontendPort:7890,health:'/',start:['node','demo.js']}
  const file=join(root,'secret'),sample=join(root,'sample')
  await writeFile(file,'fake',{mode:0o600})
  await writeFile(sample,'payload',{mode:0o600})
  const checks=[{path:'/read',field:'status'}]
  const changes=[{phase:'execute',path:'/file',value:sha('payload')}]
  const grant={directory:root,repo:repo.id,service,commit:'pinned',credential:'r',subject:'fixture',
    userKey:'user',passwordKey:'password',file,login:'/start',logout:'/stop',tokenField:'token',
    reads:checks,expires:Date.now()+60000,changes,uploads:[{path:'/file',method:'POST',name:'data.csv',field:'document',file:sample}]}
  const save=patch=>writeFile(join(root,'session-'+sha(JSON.stringify([repo.id,'r']))+'.json'),JSON.stringify({...grant,...patch}),{mode:0o600})
  const goal={id:'case',key:'draft1',env:'uat',authorizeChanges:true}
  const preview=async patch=>{
    const plan={digest:'f'.repeat(64),proposal:{},checks,changes}
    await previewSession(root,{...goal,...patch},plan,repo,service,'pinned')
    return plan
  }
  await mkdir(join(root,'inspections',goal.id),{recursive:true})
  await save({})
  await assert.rejects(preview({authorizeChanges:false}))
  const plan=await preview({})
  assert.notEqual(plan.digest,(await preview({key:'draft2'})).digest)
  assert.ok(!JSON.stringify(plan).includes(root))
  await save({subject:'someone'})
  await assert.rejects(claimSession(root,goal,plan,repo,service),/changed/)
  await save({changes:[]})
  await assert.rejects(preview({}))
  await save({})
  await writeFile(sample,'changed')
  await assert.rejects(claimSession(root,goal,plan,repo,service),/digest/)
})

test('interrupted authenticated intent never falls back to an anonymous request',async t=>{
  const {recoverInspection}=await import('./inspection.js')
  const {saveLedger}=await import('./change-ledger.js')
  const root=await mkdtemp(join(tmpdir(),'interrupted-action-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const goal={id:'case',env:'uat',authorizeChanges:true,inspection:{plan:'p',result:'running'}}
  await saveLedger(root,{goal:'case',plan:'p',commit:'head',keys:[],rows:[{path:'/item',key:'original',value:'x',state:'intent'}],
    service:{},released:true,session:'closed'})
  const spy=t.mock.method(globalThis,'fetch',()=>{throw Error('unexpected request')})
  const proof=await recoverInspection(root,goal)
  assert.equal(proof.error,'authenticated-restore-unconfirmed')
  assert.equal(proof.restored,false)
  assert.equal(spy.mock.callCount(),0)
})
