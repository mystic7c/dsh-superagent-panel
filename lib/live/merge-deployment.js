import { execFileSync } from 'node:child_process'

// A clean GitLab merge can have a distinct SHA from both the frozen candidate and its published copy.
// Require the exact tested snapshot and base on both sides, never just ancestry or a green pipeline.
export function mergeDeploymentProof(repo, links, contract, nodes) {
  const { mergeRequest: mr, deployment: dep, pipeline, commit: head } = links ?? {}
  const run = nodes.find(n => n.taskRole === 'start-local-uat' && n.status === 'succeeded')?.outputs?.localRun
  if (!repo || repo.acceptance !== 'deployed' || !repo.repo || !run?.trusted || !run.ready
    || !['local-uat', 'validate-acs', 'pr-ready'].every(role => nodes.some(n => n.taskRole === role && n.status === 'succeeded'))
    || !contract.environment || run.environment !== contract.environment || run.acDigest !== contract.specDigest
    || run.candidateCommit !== contract.target || mr?.state !== 'merged' || mr.sha !== head || mr.headSha !== head
    || mr.targetBranch !== (repo.gitlab?.targetBranch || repo.baseBranch) || mr.sourceBranch !== links.branch
    || pipeline?.status !== 'success' || pipeline.headSha !== head || dep?.status !== 'success'
    || dep.environment !== contract.environment || dep.matchesHead !== true || dep.deployJob?.status !== 'success'
    || (dep.deployJob?.pipelineId!=null && dep.deployJob.pipelineId!==dep.pipelineId)
    || (dep.deployJob?.sha!=null && dep.deployJob.sha!==dep.commit)
    || !dep.pipelineId || !dep.deployJob.id || dep.sha !== dep.commit) return null
  const base = mr.diffRefs?.baseSha
  const ids = [contract.target, head, dep.commit]
  if (![base, run.candidateTree, ...ids].every(id => typeof id === 'string' && /^[a-f0-9]{40}$/.test(id))) return null
  try {
    const [candidate, published, merge] = ids.map(id => execFileSync('git',
      ['--no-replace-objects', 'show', '-s', '--format=%H %T %P', id, '--'],
      { cwd: repo.repo, timeout: 4000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim())
    const tree = run.candidateTree
    if (candidate !== `${contract.target} ${tree} ${base}` || published !== `${head} ${tree} ${base}`) return null
    const proof = { candidate: contract.target, head, base, tree, merge: dep.commit, pipelineId: dep.pipelineId, jobId: dep.deployJob.id }
    if (merge === `${dep.commit} ${tree} ${base} ${head}`) return proof
    return null
  } catch {return null}
}
