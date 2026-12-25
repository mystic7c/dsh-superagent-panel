import {requiredStatus} from './observation-status.js'
import {randomUUID} from 'node:crypto'
import {allowsHelp} from './assistance.js'

// Independent, tool-free contexts. Only the parent gets the objective. Branches
// receive a single digest pair, never the project, credentials or write handles.
export async function inspectHelp({cfg,goal,proof,roles,ask,active,save}) {
  if(!cfg || cfg.mode==='off')return
  const signal=AbortSignal.timeout(cfg.timeoutMinutes*60000)
  const check=()=>{signal.throwIfAborted();if(!active())throw Error('策略已变化')}
  const call=async (prompt,data)=>{
    check()
    const response=await ask(prompt+' Return only raw JSON. Data: '+JSON.stringify(data),signal)
    check()
    if(!response.model||!response.answer)throw Error('缺少协助报告')
    return response.answer
  }
  const {indexes,synthesis}=await call('As parent decide whether extra independent verification is needed. Default {"indexes":[],"synthesis":false}. For a single independent check select its index. Only when multiple independent checks need a joint conclusion select their indexes and synthesis true. No other fields.',{
    mode:cfg.mode,objective:goal.objective,checks:proof.proposal.answer.checks.map(({condition,index})=>({condition,index}))})
  if(!Array.isArray(indexes)||typeof synthesis!=='boolean'||synthesis!==(indexes.length>1) ||
    indexes.length>6||new Set(indexes).size!==indexes.length||
    indexes.some(i=>!Number.isInteger(i)||!proof.observations[i]||!proof.manifest[i]))throw Error('协助范围无效')
  if(!indexes.length)return
  const level=synthesis?'L2':'L1'
  const role=type=>roles.find(r=>r.status==='active'&&r.workType===type&&cfg.roles.includes(r.id))?.id
  const reviewer=role('review'), investigator=role('investigation')
  if(!allowsHelp(cfg,level)||cfg.approval!=='policy'||!(reviewer||investigator)||
    (synthesis&&!(reviewer&&investigator))||!(goal.maxTickets>=proof.observations.length+indexes.length+Number(synthesis)))throw Error('协助授权或预算不足')
  const help=proof.help={level,coordinator:null,summary:null,answer:null,state:'running',members:indexes.map(index=>({
    passed:null,id:randomUUID(),index,role:synthesis?investigator:reviewer||investigator,ref:proof.manifest[index],state:'running'
  }))}
  try{
    await save()
    const outcomes=await Promise.allSettled(help.members.map(async member=>{
      const {status,expected,sha256,field}=proof.observations[member.index]
      const required=requiredStatus(field)
      const reply=await call('Independently check HTTP status '+required+' and equal hashes. Reply {"index":number,"passed":boolean}.',{index:member.index,status,expected,sha256})
      if(reply.index!==member.index||reply.passed!==(status===required&&expected===sha256))throw Error('调查与证据冲突')
      member.passed=reply.passed
      member.state='returned'
    }))
    if(outcomes.some(r=>r.status==='rejected'))throw Error('分支未完整返回')
    const rows=help.members.map(({index,passed,ref})=>({index,passed,ref}))
    const accept=async (action,data)=>{
      const answer=await call(action+' Return {"indexes":[all reviewed numeric indexes in input order],"passed":true only if every row passed, otherwise false}.',data)
      if(JSON.stringify(answer.indexes)!==JSON.stringify(indexes)||answer.passed!==rows.every(r=>r.passed))throw Error('协助汇总不一致')
      return {indexes,passed:answer.passed}
    }
    if(synthesis){
      help.coordinator={id:randomUUID(),role:reviewer,state:'running'}
      await save()
      help.summary=await accept('Coordinate and synthesize the independent results.',rows)
      help.coordinator.state='returned'
    }
    help.answer=await accept('As original parent reconcile the returned findings with the evidence references.',{rows,summary:help.summary})
    help.state='returned'
  } finally {
    for(const item of [help,...help.members,help.coordinator])if(item?.state==='running')item.state='interrupted'
    await save()
  }
}
