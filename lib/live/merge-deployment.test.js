import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { mergeDeploymentProof, receiptPath } from './merge-deployment.js'

test('ml-ebs requires identical trees and exact parents for a distinct deployment commit', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'merge-proof-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (input, ...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
    { cwd, input, encoding: 'utf8' }).trim()
  git('', 'init', '-q')
  const empty = git('', 'mktree')
  const blob = git('test', 'hash-object', '-w', '--stdin')
  const tree = git(`100644 blob ${blob}\tfile\n`, 'mktree')
  const base = git('base', 'commit-tree', empty)
  const target = git('candidate', 'commit-tree', tree, '-p', base)
  const head = git('published', 'commit-tree', tree, '-p', base)
  const merge = git('merge', 'commit-tree', tree, '-p', base, '-p', head)
  const repo = { id: 'ml-ebs', repo: cwd, acceptance: 'deployed', baseBranch: 'dev' }
  const contract = { environment: 'uat', target, specDigest: 'spec' }
  const nodes = ['start-local-uat', 'local-uat', 'validate-acs', 'pr-ready'].map(taskRole => ({ taskRole, status: 'succeeded',
    outputs: { localRun: { ready: true, trusted: true, candidateTree: tree, candidateCommit: target, acDigest: 'spec', environment: 'uat' } } }))
  const links = { branch: 'feature/t', commit: head, mergeRequest: { state: 'merged', sha: head, headSha: head,
    targetBranch: 'dev', sourceBranch: 'feature/t', diffRefs: { baseSha: base } }, pipeline: { status: 'success', headSha: head },
    deployment: { status: 'success', deployJob: { id: 1, status: 'success' }, pipelineId: 2, environment: 'uat', matchesHead: true, sha: merge, commit: merge } }
  const check = (patch = {}) => mergeDeploymentProof(repo, { ...links, deployment: { ...links.deployment, ...patch } }, contract, nodes)
  assert.equal(check()?.merge, merge)
  for (const bad of [git('changed', 'commit-tree', empty, '-p', base, '-p', head),
    git('foreign', 'commit-tree', tree, '-p', base, '-p', target), 'a'.repeat(40)]) {
    assert.equal(check({ commit: bad, sha: bad }), null)
  }
  for (const patch of [{ environment: 'prod' }, { matchesHead: false }, { deployJob: { id: 1, status: 'running' } }]) assert.equal(check(patch), null)
  const oldHome = process.env.HOME
  process.env.HOME = cwd
  t.after(() => { process.env.HOME = oldHome })
  const other = git(`100644 blob ${blob}\tother\n`, 'mktree')
  const parent = git('ahead', 'commit-tree', other, '-p', base)
  const mergedTree = git('', 'merge-tree', '--write-tree', parent, head)
  const advanced = git('merged', 'commit-tree', mergedTree, '-p', parent, '-p', head)
  links.mergeRequest.iid = 5
  links.mergeRequest.diffRefs.startSha = parent
  links.deployment.commit = links.deployment.sha = advanced
  const identity = { goalId: 'G-1', target, spec: 'spec', environment: 'uat', iid: 5, head, base, parent,
    mergedTree, merge: advanced, pipeline: 2, job: 1 }
  const verify = () => mergeDeploymentProof(repo, links, contract, nodes, 'G-1')
  assert.equal(verify(), null)
  mkdirSync(join(cwd, '.dsh', 'superagent-evidence'), { recursive: true })
  writeFileSync(receiptPath(identity), JSON.stringify({ identity, check: 'receipts', checkedAt: new Date().toISOString(),
    rows: 26, checked: 16, linked: 3, pagination: true, combined: true }), { mode: 0o600 })
  assert.equal(verify()?.mergedTree, mergedTree)
  links.deployment.pipelineId++
  assert.equal(verify(), null)
  links.deployment.pipelineId--
  links.deployment.commit = links.deployment.sha = merge
  nodes[1].status = 'pending'
  assert.equal(check(), null)
})
