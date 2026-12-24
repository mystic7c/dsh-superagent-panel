// Only the child process receives the short-lived token. No stdout containing login data.
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { credential } from '../lib/live/project-resource.js'
import { readLocalUat, localUatCurrent } from '../lib/live/local-uat.js'

async function main() {
  const [goalId,account,command,...args]=process.argv.slice(2)
  if(!/^G-\d+$/.test(goalId)||!command) throw Error()
  const home=join(homedir(),'.dsh')
  const snapshot=execFileSync(process.execPath,[join(home,'ops-tools','desk-api.mjs'),'GET','engine/goals'],
    {encoding:'utf8',maxBuffer:64000000,timeout:10000,stdio:['ignore','pipe','ignore']})
  const goal=JSON.parse(snapshot.slice(4)).goals.find(g=>g.id===goalId)
  const w=goal.workflow
  if(goal.projection.state!=='active'||goal.projection.repo!=='ml-ebs'||w.contract.environment!=='uat'
    || !w.contract.target || !w.contract.specDigest) throw Error()
  const node=w.nodes.find(n=>n.taskRole==='local-uat' && ['running','dispatching'].includes(n.status))
  if(!/^tkt_[a-z0-9]+$/i.test(node?.ticketId ?? '')) throw Error()
  const raw=execFileSync(process.execPath,[join(home,'ops-tools','desk-api.mjs'),'GET','engine/ticket/'+node.ticketId],
    {encoding:'utf8',maxBuffer:64000000,timeout:10000,stdio:['ignore','pipe','ignore']})
  if(!raw.startsWith('200 ')) throw Error()
  const {ticket,runs}=JSON.parse(raw.slice(4))
  if(ticket.id!==node.ticketId || ticket.goalId!==goalId || ticket.repoId!=='ml-ebs' || ticket.status!=='working'
    || !runs.some(r=>r.id===ticket.runId && r.ticketId===node.ticketId && r.status==='running'
      && r.repo?.id==='ml-ebs' && r.roleId==='role-builtin-local-uat')) throw Error()
  const run=await readLocalUat({dir:join(home,'superagent','workflow',goalId)},w.contract.specDigest)
  if(!run || run.stoppedAt || run.candidateCommit!==w.contract.target || !localUatCurrent(run)
    || !run.accounts?.includes(account)) throw Error()
  const base='http://127.0.0.1:'+run.port+'/api/auth/'
  const response=await fetch(base+'login',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{'Content-Type':'application/json'},body:JSON.stringify({username:account,password:credential(account)})})
  const token=(await response.json()).data?.accessToken
  if(!response.ok || !token) throw Error()
  try {
    const result=spawnSync(command,args,{stdio:'inherit',env:{...process.env,EBS_UAT_TOKEN:token},timeout:300000})
    if(result.status!==0) throw Error()
  } finally {
    if (!localUatCurrent(run)) throw Error()
    const logout=await fetch(base+'logout',{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:'{}'})
    if(!logout.ok) throw Error()
  }
}
main().catch(()=>{console.error('授权、候选服务、登录、子进程或会话清理失败，请核对后再试');process.exitCode=1})
