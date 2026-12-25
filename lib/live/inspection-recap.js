import {requiredStatus} from './observation-status.js'
// Derive every view from the current proof. Never persist a second verdict.
export function inspectionRecap(goal){
  const proof=goal.inspection
  if(!proof)return null
  const checks=proof.proposal?.answer?.checks
  const rows=proof.observations??[]
  const count=checks?.length??Math.max(1,rows.length)
  const conditions=Array.from({length:count},(_,index)=>{
    const row=rows[index]
    const ref=checks?proof.manifest?.[index]:row?.sha256
    const observed=proof.error!=='evidence-invalid'&&row&&/^[a-f0-9]{64}$/.test(ref??'')&&Number.isInteger(row.status)
    const passed=observed&&row.passed===true&&row.status===requiredStatus(row.field)&&row.sha256===row.expected&&(!row.agent||row.agent.result==='passed')
    return {index,ref:observed?ref:null,state:!observed?'unverified':passed?'passed':'failed'}
  })
  const complete=goal.state==='done'&&!goal.cancelInspection&&!proof.error&&proof.result==='passed'&&
    proof.restored===true&&proof.released===true&&conditions.every(c=>c.state==='passed')
  return {goalId:goal.id,commit:proof.commit,plan:proof.plan,scope:'inspection',complete,
    verified:conditions.filter(c=>c.state==='passed').length,conditions,stage:proof.stage,
    error:proof.error,restored:proof.restored===true,released:proof.released===true,
    changes:(proof.changes??[]).map(({phase,state,retainReason,uncertain})=>({phase,state,retainReason,uncertain})),
    assistance:proof.help?.level??'off'}
}
