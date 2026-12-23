import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { mergeDeploymentProof } from './merge-deployment.js'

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
  nodes[1].status = 'pending'
  assert.equal(check(), null)
})
