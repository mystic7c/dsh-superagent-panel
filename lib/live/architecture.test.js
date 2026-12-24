import test from 'node:test'
import assert from 'node:assert/strict'
import {cliInvocation,inspectionEnv} from './worker-cli.js'
import {compilePlan} from './workflow.js'
import {executionProfile} from './execution-profile.js'
test('plan identity follows authority and material, independent of project name',()=>{
 const repo={id:'one',workflow:{template:'change',execution:executionProfile({})}}
 const draft={scope:['A'],acceptanceOnly:true,uatPermissions:{allowedActions:['read-only-verification']}}
 const plan=compilePlan({repo,draft})
 assert.equal(plan.version,6)
 assert.deepEqual(compilePlan({repo:{...repo,id:'two'},draft}),plan)
 for(const x of [{candidate:'commit'},{draft:{...draft,scope:['B']}},{draft:{...draft,uatPermissions:null}},{capabilities:{read:false}}])
   assert.notEqual(compilePlan({repo,draft,...x}).digest,plan.digest)
 assert.throws(()=>executionProfile({password:'unsafe'}))
})
for(const backend of ['claude','codex']) test(backend+' inspection CLI refuses ambient credentials and write mode',()=>{
 const args=cliInvocation(backend,{cwd:'/scratch',task:'inspect',assistance:'inspection',lastFile:'result'})
 assert(!args.includes('bypassPermissions')&&!args.includes('workspace-write'))
 if(backend==='claude') {
   assert(args.includes('--strict-mcp-config')&&args.includes('dontAsk'))
   assert.equal(args[args.indexOf('--tools')+1],'')
 } else assert.equal(args[args.indexOf('-s')+1],'read-only')
 const env=inspectionEnv({HOME:'/daily',DATABASE_URL:'secret',AWS_SECRET_ACCESS_KEY:'secret',NODE_OPTIONS:'unsafe'},'/scratch')
 assert.equal(env.HOME,'/scratch')
 assert.deepEqual(Object.keys(env).sort(),['HOME','LANG','PATH','TMPDIR'])
})

import { Engine } from './engine.js'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp,mkdir,writeFile,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
test('no-spec release branch: freeze, admit once, check real response, recover worktree',async t=>{
 const root=await mkdtemp(join(tmpdir(),'panel-inspect-'))
 t.after(()=>rm(root,{recursive:true,force:true}))
 const repo=join(root,'fixture')
 await mkdir(repo)
 const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim()
 git('init','-qb','release/next')
 await writeFile(join(repo,'server.cjs'),"require('http').createServer((q,r)=>r.end('hello')).listen(+process.env.SERVER_PORT,'127.0.0.1')")
 git('add','.')
 const commit=()=>git('-c','user.name=test','-c','user.email=test@example.org','commit','--allow-empty','-qm','fixture')
 commit()
 git('remote','add','origin',repo)
 const port=await new Promise(resolve=>{const s=createServer();s.listen(0,'127.0.0.1',()=>{const n=s.address().port;s.close(()=>resolve(n))})})
 const config={repos:[{id:'fixture',repo,baseBranch:'release/next',workflow:{enabled:true,execution:executionProfile({service:{start:['node','server.cjs'],port}})}}]}
 const engine=new Engine({stateDir:join(root,'state'),log:()=>{}})
 await engine.load()
 engine.readConfig=()=>({config})
 const input={repo:'fixture',objective:'核对服务响应',env:'uat',expectedBody:'hello'}
 const stale=await engine.goalDraft(input)
 commit()
 await assert.rejects(engine.openGoal({draft:stale}),/重新预览/)
 const draft=await engine.goalDraft(input)
 const results=await Promise.allSettled([engine.openGoal({draft}),engine.openGoal({draft})])
 const goal=results.find(x=>x.status==='fulfilled')?.value
 assert.equal(goal?.state,'done',JSON.stringify(results,(k,v)=>v instanceof Error?v.message:v))
 assert.equal(goal.inspection.plan,draft.plan.digest)
 assert.equal(goal.inspection.released,true)
 assert.equal(engine.goals.list().length,1)
 const bad=await engine.openGoal({draft:await engine.goalDraft({...input,expectedBody:'wrong'})})
 assert.equal(bad.inspection.result,'failed')
 assert.equal(bad.stopped,true)
 assert.equal(bad.inspection.released,true)
 assert.equal(git('worktree','list').split('\n').length,1)
 assert.equal(git('status','--porcelain'),'')
})

import {inspectService} from './inspection.js'
import {serviceDeclaration} from './uat-preflight.js'
test('external service stays owned by operator and must remain on the frozen commit',async t=>{
 let version='abc'
 let change=false
 const server=createServer((req,res)=>{
   if(req.url==='/version') return res.end(version)
   if(change) version='next'
   res.end('ok')
 })
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 t.after(()=>server.close())
 const service=serviceDeclaration({origin:'http://127.0.0.1:'+server.address().port,versionPath:'/version',health:'/ready'})
 const inspect=()=>inspectService({stateDir:tmpdir(),goal:{id:'test',expectedBody:'ok'},service,candidate:{commit:'abc'},plan:{digest:'plan'}})
 assert.equal((await inspect()).result,'passed')
 change=true
 assert.equal((await inspect()).stage,'recheck')
 assert.equal((await inspect()).result,'blocked')
 assert.equal(server.listening,true)
 assert.throws(()=>serviceDeclaration({...service,origin:'http://127.0.0.1:8080/path'}))
 assert.throws(()=>serviceDeclaration({...service,start:['unexpected']}))
})
