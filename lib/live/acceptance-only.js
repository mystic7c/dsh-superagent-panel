import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { taskCoverage } from './task-intake.js'
import { canonicalJson } from './workflow-store.js'
import { uatPreflight, safeUatRefs, serviceDeclaration } from './uat-preflight.js'

// Pin a remote commit without checking it out or changing the user's branch.
export async function acceptanceBase(root, specPath, branch = 'HEAD') {
  const git=async (...args)=>(await promisify(execFile)('git',args,{cwd:root,timeout:45000,
    env:{...process.env,GIT_TERMINAL_PROMPT:'0'}})).stdout.trim()
  if (branch !== 'HEAD') await git('check-ref-format','refs/heads/'+branch)
  if (branch !== 'HEAD') await git('fetch','--no-tags','--no-write-fetch-head','origin','refs/heads/'+branch+':refs/remotes/origin/'+branch)
  const commit=await git('rev-parse','--verify',(branch==='HEAD'?'HEAD':'refs/remotes/origin/'+branch)+'^{commit}')
  const tree=await git('rev-parse',commit+'^{tree}')
  if(![commit,tree].every(x=>/^[0-9a-f]{40}$/.test(x))) throw Error('分支快照无效')
  const paths = [specPath]
  if (specPath && (await git('diff', '--name-only', commit, '--', ...paths) ||
      await git('ls-files', '--others', '--exclude-standard', '--', ...paths))) {
    throw Error('当前工作区规格与 冻结分支 不一致，请先同步规格')
  }
  const digest=createHash('sha256').update(canonicalJson({baseSha:commit,tree,files:[]})).digest('hex')
  return {id:'cand_'+digest.slice(0,16),commit,tree,baseSha:commit,digest,files:[]}
}

export function acceptanceChecks(repo,draft,acs,{specBroken=false}={}) {
  const permissions=draft.uatPermissions
  const ids=acs.map(a=>a.id)
  const source = draft.sourceTask
  if (specBroken && !draft.scope?.length && !source) {
    const blockers=[]
    if (!repo?.repo || !repo.workflow?.enabled || !draft.env) {
      blockers.push('无规格只读纯验收需要启用工作流的仓库与运行环境')
    }
    if (repo?.workflow?.execution?.service !== undefined) {
      try { serviceDeclaration(repo.workflow.execution.service) }
      catch (error) { blockers.push(error.message) }
    }
    if (permissions && (!safeUatRefs(permissions) || permissions.environment !== draft.env)) {
      blockers.push('需要同环境的只读授权')
    }
    return blockers
  }
  const {blockers}=uatPreflight({repo,permissions,environment:draft.env,acIds:ids})
  if (source) {
    const mapped = Array.isArray(source.slices) ? source.slices.flatMap(s => Array.isArray(s?.acIds) ? s.acIds : []) : []
    if (!Array.isArray(source.slices) || source.slices.some(s => !s?.uc || !Array.isArray(s.acIds) ||
      s.acIds.some(id => typeof id !== 'string' || !/^AC-[A-Z0-9_-]+$/.test(id))) ||
      ids.some(id => !mapped.includes(id)) ||
      taskCoverage({sourceTask: source, scopedAcs: mapped}).blockers.some(code => code !== 'source-currentness-unverified')) {
      blockers.push('请核对来源任务版本、摘要、UC 和 AC 清单')
    }
  }
  if(!repo?.repo||
    !repo.workflow.enabled||draft.mode!=='loop'||!draft.scope?.length||!ids.length||!draft.env||
    draft.scope.some(entry => entry.acIds?.some(id => !ids.includes(id))) ||
    acs.some(ac=>!['单测','契约','UAT'].includes(ac.evidence))||permissions?.acIds?.some(id=>!ids.includes(id))||
    !permissions?.allowedActions?.length) blockers.push('纯验收需要实例工作流、明确 AC 范围和等范围 UAT 授权，不能替代人工签收')
  return blockers
}

export function asAcceptance(contract) {
  return {...contract,acs:contract.acs.map(a=>({...a,sourceEvidence:a.evidence}))}
}
