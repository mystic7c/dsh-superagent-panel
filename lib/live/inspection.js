import {requiredStatus} from './observation-status.js'
import {claimSession,previewSession} from './inspection-session.js'
import {inspectHelp} from './inspection-help.js'
import {archiveObservation,reconcileReport} from './inspection-evidence.js'
import {acquireResources,digest,inference,review} from './inspection-agent.js'
import {propose} from './inspection-planner.js'
import {randomUUID} from 'node:crypto'
import {changesOf,saveLedger,loadLedger,transaction,transport,summary} from './change-ledger.js'
import {readLocalUat} from './local-uat.js'
import {mkdir,readFile,unlink} from 'node:fs/promises'
import {join} from 'node:path'
import {acceptanceBase} from './acceptance-only.js'
import {startLocalUat,stopLocalUat,localUatCurrent} from './local-uat.js'
import {serviceDeclaration} from './uat-preflight.js'
import {compilePlan} from './workflow.js'

function reviewBackend(cfg){
  const profile=cfg.profiles[cfg.bindings?.review??'default']
  if(profile.preset || profile.model) throw Error('隔离推理不能使用工具预设或模型覆盖')
  return profile.backend
}

export function forbiddenResponse(bytes){
  // Only a denial envelope with no payload is acceptable.
  try{
    const body=JSON.parse(bytes.toString('utf8'))
    return Buffer.from(String(body?.code===403&&body.data==null&&
      Object.keys(body).every(k=>['code','message','msg','data','timestamp','traceId'].includes(k))))
  }catch{return Buffer.from('false')}
}

export function observation(bytes,field){
  if(!field)return bytes
  let value=JSON.parse(bytes.toString('utf8'))
  for(const key of field.split('.')){
    if(!value || typeof value!=='object'||!Object.hasOwn(value,key))throw Error('响应缺少字段')
    value=value[key]
  }
  if(typeof value==='boolean'||Number.isSafeInteger(value))return Buffer.from(String(value))
  if(typeof value!=='string')throw Error('响应字段须为字符串')
  return Buffer.from(value)
}

export async function inspectionPlan(repo,draft,preview=false,stateDir=undefined) {
  if(!repo?.workflow?.enabled || draft.autonomy || draft.sourceTask || draft.scope?.length ||
    draft.acceptanceOnly || draft.uatPermissions || draft.env!=='uat') throw Error('只读断言须独立执行，不能混入其他范围或授权')
  const service=serviceDeclaration(repo.workflow.execution?.service)
  if(repo.workflow.execution.agentReview) inference(reviewBackend(repo.workflow.execution))
  if(draft.authorizeChanges && !changesOf(repo.workflow.execution.changes).length)throw Error('未声明本次变更范围')
  const candidate=await acceptanceBase(repo.repo,repo.specs?.path,repo.baseBranch)
  const cfg=repo.workflow.execution
  if(draft.planWithAgent&&!cfg.agentReview)throw Error('请配置隔离模型和观察能力')
  const planned=draft.planWithAgent?await propose(repo,draft,candidate.commit,preview?inference(reviewBackend(cfg)):null):undefined
  const plan=compilePlan({repo,draft:{...draft,planned},candidate:candidate.commit})
  await previewSession(stateDir,draft,plan,repo,service,candidate.commit)
  return {plan,candidate,service}
}


async function readResponse(url,headers=undefined) {
  const response=await fetch(url,{headers,redirect:'error',signal:AbortSignal.timeout(30000),credentials:'omit'})
  const chunks=[]
  let size=0
  const reader=response.body?.getReader()
  while (reader) {
    const {done,value:chunk}=await reader.read()
    if(done) break
    size+=chunk.length
    if(size>65536) { await reader.cancel(); throw Error('响应过大') }
    chunks.push(chunk)
  }
  return {status:response.status,bytes:Buffer.concat(chunks)}
}

const running=new Map()
export async function inspectService(options){
  const key=join(options.stateDir,'inspections',options.goal.id)
  if(running.has(key))throw Error('重复验收')
  const promise=execute(options)
  running.set(key,promise)
  try{return await promise}finally{running.delete(key)}
}

async function execute({stateDir,goal,repo,plan,service,candidate,roles=[],checkpoint,active=()=>true}) {
  const store={dir:join(stateDir,'inspections',goal.id)}
  const cfg=repo?.workflow?.execution??{}
  let run,release,tx,session,origin,starting=false
  const book={goal:goal.id,plan:plan.digest,commit:candidate.commit,nonce:randomUUID(),service,
    rows:changesOf(plan.changes),steps:[]}
  const save=()=>saveLedger(stateDir,book)
  const step=async name=>{
    evidence.stage=name
    book.steps.push({name,at:Date.now()})
    await save()
  }
  const evidence={proposal:plan.proposal,commit:candidate.commit,plan:plan.digest,result:'blocked',restored:true,released:false,external:!!service.origin}
  const verify=async()=>{
    if(service.origin) {
      const version=await readResponse(service.origin+service.versionPath)
      if(version.status!==200 || version.bytes.toString().trim()!==candidate.commit) throw Error('版本不匹配')
    } else if(!localUatCurrent(run)) throw Error('服务身份已变化')
  }
  try {
    evidence.stage='backend'
    const ask=cfg.agentReview?inference(reviewBackend(cfg)):null
    evidence.stage='leases'
    book.keys=[
      'environment:'+(service.origin??repo.repo)+':'+goal.env,
      ...(service.origin?[]:['port:'+service.port,'port:'+(service.frontendPort??service.port),'workspace:'+repo.repo]),
      ...(cfg.resources?.credentials??[]).map(id=>'credential:'+id)
    ]
    if(book.rows.length){
      if(goal.env!=='uat'||goal.authorizeChanges!==true||!active())throw Error('缺少目标授权')
      book.authorization={goal:goal.id,environment:goal.env,digest:plan.digest,owner:book.nonce,at:Date.now()}
    }
    await save()
    evidence.stage='session-grant'
    session=await claimSession(stateDir,goal,plan,repo,service)
    evidence.stage='leases'
    release=await acquireResources(stateDir,book.keys,goal.id,book.nonce)
    evidence.stage='startup'
    if (!service.origin) {
      starting=true
      await mkdir(store.dir,{recursive:true,mode:0o700})
      run=await startLocalUat({store,service,candidate,environment:goal.env,acDigest:plan.digest,
        worktree:repo.repo,repoRoot:repo.repo})
    }
    evidence.stage='identity'
    await verify()
    origin=service.origin??'http://127.0.0.1:'+run.port
    if(session){
      book.session='opening'
      await step('login')
      if(!active())throw Error('停止')
      await session.login(origin,verify)
      book.session='active'
    }
    await step('preflight')
    if(book.rows.length){
      const io=transport(origin,verify,active,session)
      tx=transaction(book,io,save,active)
      await tx.preflight()
      for(const phase of ['prepare','execute']){
        await step(phase)
        await tx.apply(phase)
      }
    }
    evidence.observations=[]
    if(plan.proposal){
      evidence.manifest=[]
      evidence.instance=run?.instanceId??book.nonce
    }
    const checks=plan.checks??[{path:service.checkPath??service.health,field:service.field,expected:goal.expectedBody}]
    for(const [index,check] of checks.entries()){
      if(!active())throw Error('停止')
      const node=(ask?'review':'get')+(index?'-'+(index+1):'')
      await step(node)
      const required=requiredStatus(check.field)
      const record={node,path:check.path,field:check.field,expected:digest(check.expected)}
      const read=async()=>{
        if(!active())throw Error('停止')
        await verify()
        const page=await session?.observe(check.path,check.field)
        const {status,bytes}=page??await readResponse(origin+check.path,session?.headers(check.path,check.field))
        if(page)record.channel='browser'
        evidence.stage='recheck'
        await verify()
        record.status=status
        record.sha256=digest(page?bytes:required===403?forbiddenResponse(bytes):observation(bytes,check.field))
        return {status,sha256:record.sha256}
      }
      if(ask){
        record.agent=await review(ask,read,record.expected,required)
        await verify()
      }else await read()
      record.passed=record.status===required && record.sha256===record.expected && (!ask||record.agent.result==='passed')
      if(plan.proposal)evidence.manifest.push(await archiveObservation(stateDir,{
        goal:goal.id,commit:candidate.commit,environment:goal.env,plan:plan.digest,instance:evidence.instance,
        method:record.channel==='browser'?'DOM':'GET',source:plan.proposal.binding
      },index,record))
      evidence.observations.push(record)
      if(!index)Object.assign(evidence,{status:record.status,sha256:record.sha256,agent:record.agent})
      if(tx){book.observations=evidence.observations;await save()}
    }
    if(!active())throw Error('停止')
    if(ask&&plan.proposal){
      evidence.stage='assistance'
      evidence.reviewComplete=false
      await inspectHelp({cfg:cfg.assistance,goal,proof:evidence,roles,ask,active,
        save:()=>checkpoint?.(structuredClone({...evidence,result:'running'}))})
      if(!active())throw Error('停止')
      evidence.reviewComplete=true
    }
    evidence.result=plan.proposal?(await reconcileReport(stateDir,goal,evidence)).result:
      evidence.observations.every(r=>r.passed)?'passed':'failed'
    evidence.stage='complete'
  } catch(error) {
    evidence.failedStage=evidence.stage
    evidence.failureKind=error.name==='TimeoutError'?'timeout':error.name==='SyntaxError'?'invalid-json':
      ['响应过大','响应缺少字段','响应字段须为字符串','无效的验收证据','未经授权的检查'].includes(error.message)?error.message:'unconfirmed'
    evidence.error=['creation-unconfirmed','model-unavailable','browser-unconfirmed'].includes(error.code)?error.code:error.code==='EEXIST'?'resource-busy':'inspection-blocked'
  } finally {
    if(tx){
      book.verdict=evidence.result
      await step('restore').catch(()=>{})
      evidence.restored=await tx.restore().catch(()=>false)
      evidence.changes=summary(book)
    }
    if(book.session){
      try{if(await session.logout(origin,verify))book.session='closed'}catch{}
      if(book.session!=='closed'){evidence.error='logout-unconfirmed';evidence.result='blocked'}
    }
    evidence.steps=book.steps
    if(!active()&&evidence.stage!=='complete')evidence.result='blocked'
    book.steps.push({name:'release',at:Date.now()})
    const stopped=!starting || await stopLocalUat(store).catch(()=>false)
    evidence.released=stopped && (!release || await release().catch(()=>false))
    {
      book.released=evidence.released
      book.proof=evidence
      await save().catch(()=>{evidence.restored=false})
    }
  }
  return evidence
}

// A restart can reconcile and compensate but never dispatch the forward operation.
export async function recoverInspection(root,goal){
  const dir=join(root,'inspections',goal.id)
  if(running.has(dir)){
    await running.get(dir).catch(()=>{})
  }
  const proof={...goal.inspection,result:goal.inspection.result==='running'?'blocked':goal.inspection.result,released:false,restored:false,stage:'recovery'}
  const help=proof.help
  for(const item of [help,...(help?.members??[]),help?.coordinator])if(item?.state==='running')item.state='interrupted'
  try{
    const book=await loadLedger(root,goal.id)
    if(book.goal!==goal.id||book.plan!==proof.plan||(book.rows.length&&!goal.authorizeChanges)||goal.env!=='uat')return proof
    if(book.proof?.plan===proof.plan&&book.proof.commit===book.commit)Object.assign(proof,book.proof,{restored:false,released:false})
    if(book.verdict&&!book.proof)proof.result=book.verdict
    if(book.session&&book.session!=='closed'){proof.error='logout-unconfirmed';proof.result='blocked'}
    if(book.observations)proof.observations=book.observations
    const store={dir}
    const run=book.service.origin?null:await readLocalUat(store,book.plan)
    const verify=async()=>{
      if(book.service.origin){
        const response=await readResponse(book.service.origin+book.service.versionPath)
        if(response.status!==200||response.bytes.toString().trim()!==book.commit)throw Error('版本发生变化')
      }else if(!run||!localUatCurrent(run)||run.candidateCommit!==book.commit)throw Error('原服务不可用')
    }
    const pending=book.rows.some(r=>r.key&&!['restored','retained','not-applied'].includes(r.state))
    const paths=book.keys.map(k=>join(root,'leases',digest(k.normalize('NFC').toLowerCase())))
    const held=[]
    for(const path of new Set(paths)){
      const content=await readFile(path,'utf8').catch(e=>{if(e.code!=='ENOENT')throw e})
      if(content===JSON.stringify({goal:book.goal,nonce:book.nonce}))held.push(path)
      else if(pending&&!book.released)return proof
    }
    if(pending&&book.session){
      proof.error=book.session==='closed'?'authenticated-restore-unconfirmed':'logout-unconfirmed'
      proof.result='blocked'
    }else if(pending){
      const io=transport(book.service.origin??'http://127.0.0.1:'+run?.port,verify)
      const release=book.released?await acquireResources(root,book.keys,goal.id,book.nonce):null
      try{
        proof.restored=await transaction(book,io,()=>saveLedger(root,book)).restore()
      }finally{if(release)await release()}
    }else proof.restored=true
    proof.changes=summary(book)
    if(!book.service.origin && !book.released && !await stopLocalUat(store))return proof
    for(const path of held)await unlink(path)
    proof.released=book.released=true
    await saveLedger(root,book)
  }catch{proof.error??='recovery-unconfirmed'}
  return proof
}
