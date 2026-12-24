import {acquireResources,digest,inference,review} from './inspection-agent.js'
import {mkdir} from 'node:fs/promises'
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

export function observation(bytes,field){
  if(!field)return bytes
  let value=JSON.parse(bytes.toString('utf8'))
  for(const key of field.split('.')){
    if(!value || typeof value!=='object'||!Object.hasOwn(value,key))throw Error('响应缺少字段')
    value=value[key]
  }
  if(typeof value!=='string')throw Error('响应字段须为字符串')
  return Buffer.from(value)
}

export async function inspectionPlan(repo,draft) {
  if(!repo?.workflow?.enabled || draft.autonomy || draft.sourceTask || draft.scope?.length ||
    draft.acceptanceOnly || draft.uatPermissions || draft.env!=='uat') throw Error('只读断言须独立执行，不能混入其他范围或授权')
  const service=serviceDeclaration(repo.workflow.execution?.service)
  if(repo.workflow.execution.agentReview) inference(reviewBackend(repo.workflow.execution))
  const candidate=await acceptanceBase(repo.repo,repo.specs?.path,repo.baseBranch)
  const plan=compilePlan({repo,draft,candidate:candidate.commit})
  return {plan,candidate,service}
}


async function readResponse(url) {
  const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(5000),credentials:'omit'})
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

export async function inspectService({stateDir,goal,repo,plan,service,candidate}) {
  const store={dir:join(stateDir,'inspections',goal.id)}
  const cfg=repo?.workflow?.execution??{}
  let run,release,starting=false
  const evidence={commit:candidate.commit,plan:plan.digest,result:'blocked',released:false,external:!!service.origin}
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
    release=await acquireResources(stateDir,[
      'environment:'+(service.origin??repo.repo)+':'+goal.env,
      ...(service.origin?[]:['port:'+service.port,'port:'+(service.frontendPort??service.port),'workspace:'+repo.repo]),
      ...(cfg.resources?.credentials??[]).map(id=>'credential:'+id)
    ],goal.id)
    evidence.stage='startup'
    if (!service.origin) {
      starting=true
      await mkdir(store.dir,{recursive:true,mode:0o700})
      run=await startLocalUat({store,service,candidate,environment:goal.env,acDigest:plan.digest,
        worktree:repo.repo,repoRoot:repo.repo})
    }
    evidence.stage='identity'
    await verify()
    const read=async()=>{
      evidence.stage='response'
      await verify()
      const {status,bytes}=await readResponse((service.origin??'http://127.0.0.1:'+run.port)+(service.checkPath??service.health))
      evidence.stage="recheck"
      await verify()
      evidence.status=status
      evidence.sha256=digest(observation(bytes,service.field))
      return {status,sha256:evidence.sha256}
    }
    const expected=digest(goal.expectedBody)
    if(ask){
      evidence.stage='agent'
      evidence.agent=await review(ask,read,expected)
      await verify()
    } else await read()
    const ok=evidence.status===200 && evidence.sha256===expected
    evidence.result=ok && (!ask || evidence.agent.result==='passed')?'passed':'failed'
    evidence.stage='complete'
  } catch(error) {
    evidence.error=error.code==='EEXIST'?'resource-busy':'inspection-blocked'
  } finally {
    const stopped=!starting || await stopLocalUat(store).catch(()=>false)
    evidence.released=stopped && (!release || await release().catch(()=>false))
  }
  return evidence
}
