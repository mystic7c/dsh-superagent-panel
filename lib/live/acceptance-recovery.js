import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { canonicalJson } from './workflow-store.js'
import { evaluateAcs, localRunBindingOf } from './verification.js'

const fingerprint = value => createHash('sha256').update(canonicalJson(value)).digest('hex')

// Only documentation and Java test changes can qualify. Never infer safety from a branch name.
export function reviewedPaths(root, before, after) {
  if (![before,after].every(x => /^[a-f0-9]{40}$/.test(x))) throw Error('无效提交')
  const git = (...args) => execFileSync('git',args,{cwd:root,encoding:'utf8',timeout:15000})
  git('merge-base','--is-ancestor',before,after)
  const paths = git('diff','--no-renames','--name-only','-z',before,after).split('\0').filter(Boolean)
  if (paths.some(p => !/^docs\/specs\/use-cases\/UC-[A-Z0-9-]+\.md$|^ebs\/[\w-]+\/src\/test\/java\/[\w/]+Test\.java$/.test(p)))
    throw Error('包含运行代码或未知变更，必须重新评估业务影响，不自动继承')
  return paths
}

export function recoveryPlan({old, fresh, run, records, review, paths, base, inspect}) {
  const binding = localRunBindingOf(run)
  if (!binding || !run.exitConfirmed || !run.stoppedAt || run.candidateCommit !== old.target ||
      old.environment !== 'uat' || old.methodDigest !== fresh.methodDigest || old.risk!==fresh.risk ||
      old.acs.length !== fresh.acs.length || !review?.reason?.trim() || !Array.isArray(review.retest) ||
      !review.retest.length || review.retest.some(id=>!old.acs.some(a=>a.id===id)) ||
      !Array.isArray(review.operations) || !review.operations.length ||
      review.operations.some(o=>!o.ref || !/^[\w.-]{1,80}$/.test(o.ref) ||
        !['confirmed','unknown','failed','not-run'].includes(o.state) || Object.keys(o).some(k=>!['ref','state'].includes(k))))
    throw Error('需核对已停止的原实例、范围、验证方法及业务操作')
  const source = {revision:old.revision,target:old.target,environment:old.environment,specDigest:old.specDigest,acs:old.acs}
  const prior = evaluateAcs({contract:source,target:source.target,records,evidenceInspect:inspect,evidenceAvailable:(ref,r)=>inspect(ref,r).ok,
    localRun:r=>({...run,acDigest:r.acDigest})})
  const links = []
  const pending = []
  for (const ac of fresh.acs) {
    const original = old.acs.find(a=>a.id===ac.id)
    if (!original || original.evidence!==ac.evidence || original.uc!==ac.uc) throw Error('验收范围发生变化')
    const row = prior.results.find(r=>r.acId===ac.id)
    const inputs = records.filter(r=>r.acId===ac.id && r.contractRevision===old.revision)
    if (review.retest.includes(ac.id) || original.digest!==ac.digest || row?.state!=='passed' ||
        !row.evidenceRefs?.length || !inputs.length || inputs.some(r=>r.target!==old.target || (ac.evidence==='UAT' ? !r.localRunKey : r.method!=='local-agent-test'||!r.traceRef))) pending.push(ac.id)
    else links.push({acId:ac.id,records:inputs.map(r=>({id:r.id,digest:fingerprint(r)}))})
  }
  return {source,base,paths,links,pending,run:binding,reason:review.reason,operations:review.operations,
    target:base.commit,specDigest:fresh.specDigest,revision:old.revision+1}
}

// Recheck the original binding and evidence on every read. Never rewrite verification records.
export function inheritedResult(contract, entry, records, inspect, available) {
  const plan=contract.recovery
  const link=plan?.links?.find(l=>l.acId===entry.id)
  if (!link || plan.target!==contract.target || plan.revision!==contract.revision ||
      plan.specDigest!==contract.specDigest || contract.environment!==plan.source.environment ||
      !plan.source.acs.some(a=>a.id===entry.id && a.digest===entry.digest)) return
  const inputs=link.records.map(ref=>records.find(r=>r.id===ref.id && fingerprint(r)===ref.digest))
  if (!inputs.length || inputs.some(r=>!r)) return
  const prior=evaluateAcs({contract:{...plan.source,acs:[entry]},target:plan.source.target,records:inputs,
    evidenceInspect:inspect,evidenceAvailable:available ?? (inspect ? (ref,r)=>inspect(ref,r).ok : undefined),localRun:r=>({...plan.run,trusted:true,ready:true,acDigest:r.acDigest})}).results[0]
  if (prior?.state==='passed' && prior.evidenceRefs?.length) return {...prior,inheritedFrom:plan.source.target}
}

export function syncValidation(state, view) {
  const node=state.nodes.find(n=>n.taskRole==='local-uat')
  if (node?.businessPhase && (node.businessPhase!=='verify'||(view?.outcome!=='passed' && node.lastError?.class!=='environment'))) return
  if (state.status!=='active'||node?.status!=='waiting-human'||!view?.acs?.length||
      view.contract?.specDrift || view.contract?.revision!==state.contract.revision ||
      view.contract?.target!==state.contract.target || view.acs.length!==state.contract.acs.length) return
  const missing=view.acs.filter(a=>a.state!=='passed'||a.validity!=='current'||!a.evidenceRefs?.length||a.excepted)
  if (missing.length) node.lastError={class:'validation',reason:'待补验：'+missing.map(a=>a.id+' '+a.state).join('、')}
  else if(view.outcome==='passed') Object.assign(node,{status:'succeeded',lastError:null,waitingSince:null,summary:'逐项证据已重新核验'})
}
