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

export async function inspectService({stateDir,goal,repo,plan,service,candidate}) {
  const store={dir:join(stateDir,'inspections',goal.id)}
  await mkdir(store.dir,{recursive:true,mode:0o700})
  let run
  const evidence={commit:candidate.commit,plan:plan.digest,result:'blocked',released:false}
  try {
    run=await startLocalUat({store,service,candidate,environment:goal.env,acDigest:plan.digest,
      worktree:repo.repo,repoRoot:repo.repo})
    if(!localUatCurrent(run)) throw Error('服务身份已变化')
    const response=await fetch('http://127.0.0.1:'+run.port+service.health,
      {redirect:'error',signal:AbortSignal.timeout(5000)})
    const bytes=Buffer.from(await response.arrayBuffer())
    if(!localUatCurrent(run)) throw Error('服务身份已变化')
    evidence.status=response.status
    evidence.sha256=createHash('sha256').update(bytes).digest('hex')
    evidence.result=response.status===200 && bytes.toString('utf8')===goal.expectedBody?'passed':'failed'
  } catch { evidence.result='blocked' }
  finally {
    if(run) evidence.released=await stopLocalUat(store).catch(()=>false)
  }
  return evidence
}
