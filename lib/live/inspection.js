// A program-only check: a frozen service must satisfy an exact HTTP assertion.
// No agent tools or account secrets are required for this capability.
import {mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {acceptanceBase} from './acceptance-only.js'
import {startLocalUat,stopLocalUat,localUatCurrent} from './local-uat.js'
import {serviceDeclaration} from './uat-preflight.js'
import {compilePlan} from './workflow.js'

export async function inspectionPlan(repo,draft) {
  if(!repo?.workflow?.enabled || draft.autonomy || draft.sourceTask || draft.scope?.length ||
    draft.acceptanceOnly || draft.uatPermissions || draft.env!=='uat') throw Error('只读断言须独立执行，不能混入其他范围或授权')
  const service=serviceDeclaration(repo.workflow.execution?.service)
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
  let run
  const evidence={commit:candidate.commit,plan:plan.digest,result:'blocked',released:false,external:!!service.origin}
  const verify=async()=>{
    if(service.origin) {
      const version=await readResponse(service.origin+service.versionPath)
      if(version.status!==200 || version.bytes.toString().trim()!==candidate.commit) throw Error('版本不匹配')
    } else if(!localUatCurrent(run)) throw Error('服务身份已变化')
  }
  try {
    if (!service.origin) {
      await mkdir(store.dir,{recursive:true,mode:0o700})
      run=await startLocalUat({store,service,candidate,environment:goal.env,acDigest:plan.digest,
        worktree:repo.repo,repoRoot:repo.repo})
    }
    evidence.stage='identity'
    await verify()
    evidence.stage='response'
    const {status,bytes}=await readResponse((service.origin??'http://127.0.0.1:'+run.port)+service.health)
    evidence.stage='recheck'
    await verify()
    evidence.status=status
    evidence.sha256=createHash('sha256').update(bytes).digest('hex')
    evidence.result=status===200 && bytes.equals(Buffer.from(goal.expectedBody))?'passed':'failed'
    evidence.stage='complete'
  } catch { evidence.stage??='startup' }
  finally {
    evidence.released=!!service.origin || (!!run && await stopLocalUat(store).catch(()=>false))
  }
  return evidence
}
