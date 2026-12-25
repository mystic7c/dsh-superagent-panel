import {requiredStatus} from './observation-status.js'
import {mkdir,readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {writeFileDurable,renameDurable} from './durable.js'
import {digest} from './inspection-agent.js'

function directory(root,id){
  if(!/^[\w-]+$/.test(id))throw Error('无效证据归属')
  return join(root,'inspections',id,'proof')
}

export async function archiveObservation(root,binding,index,record){
  const dir=directory(root,binding.goal)
  await mkdir(dir,{recursive:true,mode:0o700})
  const raw=JSON.stringify({binding,index,record})
  const hash=digest(raw)
  await writeFileDurable(join(dir,hash+'.json'),raw,{mode:0o600,flag:'wx'})
  return hash
}

// Rebuild only from the original per-condition observations. No service or model access.
export async function reconcileReport(root,goal,proof){
  const {manifest,proposal}=proof
  const dir=directory(root,goal.id)
  const checks=proposal.answer.checks.slice().sort((a,b)=>a.index-b.index)
  if(!checks.length||manifest.length!==checks.length||new Set(manifest).size!==checks.length)throw Error('证据数量不匹配')
  const rows=[]
  for(const [i,hash] of manifest.entries()){
    if(!/^[a-f0-9]{64}$/.test(hash))throw Error('无效证据引用')
    const raw=await readFile(join(dir,hash+'.json'),'utf8')
    if(digest(raw)!==hash)throw Error('原始证据已改变')
    const {binding:b,index,record:r}=JSON.parse(raw)
    const c=checks[i]
    if(index!==i||c.index!==i||b.goal!==goal.id||b.commit!==proof.commit||b.plan!==proof.plan||
       b.environment!==goal.env||b.instance!==proof.instance||!b.instance||b.source!==proposal.binding||
       (r.channel!==undefined&&r.channel!=='browser')||b.method!==(r.channel==='browser'?'DOM':'GET')||r.expected!==digest(c.expected)||r.node!==(i?'review-'+(i+1):'review')||
       !Number.isInteger(r.status)||!r.agent?.model||r.agent.turns!==2||!['passed','failed'].includes(r.agent.result)||
       !/^[a-f0-9]{64}$/.test(r.sha256)||r.agent.observed!==r.sha256)throw Error('条件或证据归属错误')
    const passed=r.status===requiredStatus(r.field)&&r.sha256===r.expected&&r.agent.result==='passed'
    if(r.passed!==passed)throw Error('判定与证据冲突')
    rows.push(r)
  }
  if(proof.reviewComplete===false)throw Error('未完成核查')
  const help=proof.help
  if(help){
    const indexes=help.members.map(m=>m.index)
    const team=help.level==='L2'
    const valid=answer=>answer?.passed===help.members.every(m=>m.passed) &&
      JSON.stringify(answer.indexes)===JSON.stringify(indexes)
    if(help.state!=='returned'||!valid(help.answer)||new Set(indexes).size!==indexes.length||
      (team ? indexes.length<2||help.coordinator?.state!=='returned'||!valid(help.summary)
            : help.level!=='L1'||indexes.length!==1||help.coordinator)||
      help.members.some(m=>m.state!=='returned'||!Number.isInteger(m.index)||!rows[m.index]||
        m.ref!==manifest[m.index]||m.passed!==(rows[m.index].status===requiredStatus(rows[m.index].field)&&rows[m.index].sha256===rows[m.index].expected)))
      throw Error('协助与证据不一致')
  }
  const report={plan:proof.plan,observations:rows,result:rows.every(row=>row.passed)?'passed':'failed'}
  const file=join(dir,'report.json')
  const text=JSON.stringify(report)
  if(await readFile(file,'utf8').catch(e=>{if(e.code!=='ENOENT')throw e})!==text){
    const tmp=file+'.'+randomUUID()
    await writeFileDurable(tmp,text,{mode:0o600,flag:'wx'})
    await renameDurable(tmp,file)
  }
  return report
}
