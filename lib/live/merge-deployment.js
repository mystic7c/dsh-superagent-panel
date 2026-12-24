import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { execFileSync } from 'node:child_process'

// A clean GitLab merge can have a distinct SHA from both the frozen candidate and its published copy.
// Require the exact tested snapshot and base on both sides, never just ancestry or a green pipeline.
export function mergeDeploymentProof(repo, links, contract, nodes, goalId = "") {
  const { mergeRequest: mr, deployment: dep, pipeline, commit: head } = links ?? {}
  const run = nodes.find(n => n.taskRole === 'start-local-uat' && n.status === 'succeeded')?.outputs?.localRun
  if (repo?.id !== 'ml-ebs' || repo.acceptance !== 'deployed' || !repo.repo || !run?.trusted || !run.ready
    || !['local-uat', 'validate-acs', 'pr-ready'].every(role => nodes.some(n => n.taskRole === role && n.status === 'succeeded'))
    || contract.environment !== 'uat' || run.environment !== contract.environment || run.acDigest !== contract.specDigest
    || run.candidateCommit !== contract.target || mr?.state !== 'merged' || mr.sha !== head || mr.headSha !== head
    || mr.targetBranch !== (repo.gitlab?.targetBranch || repo.baseBranch) || mr.sourceBranch !== links.branch
    || pipeline?.status !== 'success' || pipeline.headSha !== head || dep?.status !== 'success'
    || dep.environment !== contract.environment || dep.matchesHead !== true || dep.deployJob?.status !== 'success'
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
    const [, mergedTree, parent] = merge.split(' ')
    if (!goalId || !contract.specDigest || !mr.iid || parent === base || parent !== mr.diffRefs.startSha
      || merge !== `${dep.commit} ${mergedTree} ${parent} ${head}`) return null
    const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args],
      { cwd: repo.repo, encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    git('merge-base', '--is-ancestor', base, parent)
    if (git('merge-tree', '--write-tree', parent, head) !== mergedTree) return null
    const identity = { goalId, target: contract.target, spec: contract.specDigest, environment: contract.environment,
      iid: mr.iid, head, base, parent, mergedTree, merge: dep.commit, pipeline: dep.pipelineId, job: dep.deployJob.id }
    const file = receiptPath(identity)
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 16384) return null
    const receipt = JSON.parse(readFileSync(file, 'utf8'))
    if (!isDeepStrictEqual(receipt.identity, identity) || receipt.check !== 'receipts' || !receipt.checkedAt ||
      !(receipt.rows > 0 && receipt.checked > 0 && receipt.linked > 0 && receipt.pagination === true && receipt.combined === true)) return null
    return { ...proof, parent, mergedTree, supplemental: receipt }
  } catch { return null }
}

export function receiptPath(identity) {
  const digest = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  return join(homedir(), '.dsh', 'superagent-evidence', digest + '.json')
}
