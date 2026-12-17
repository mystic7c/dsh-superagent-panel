import test from 'node:test'
import assert from 'node:assert/strict'
import { gitlabReady } from './gitlab-ready.js'

const input = { iid: 7, head: 'abc', source: 'feature/t', target: 'dev', required: ['backend'] }
const mr = { iid: 7, sha: 'abc', sourceBranch: 'feature/t', targetBranch: 'dev', state: 'opened' }
const pipeline = { id: 11, sha: 'abc', status: 'success' }
const jobs = [{ name: 'backend', status: 'success' }]
for (const [name, overrides, expected] of [
  ['green', {}, 'succeeded'],
  ['old head', { sha: 'old' }, 'wait'],
  ['closed', { state: 'closed' }, 'wait'],
  ['target changed', { targetBranch: 'main' }, 'wait'],
  ['source changed', { sourceBranch: 'other' }, 'wait'],
  ['conflict', { hasConflicts: true }, 'wait'],
  ['truncated', { truncated: true }, 'wait'],
  ['missing check', { jobs: [{ name: 'other', status: 'success' }] }, 'wait'],
  ['failed check', { jobs: [{ name: 'backend', status: 'failed' }] }, 'failed'],
  ['newer pipeline', { newer: true }, 'wait'],
  ['MR drift', { drift: true }, 'wait'],
]) {
  test('GitLab MR readiness: ' + name, async () => {
    let reads = 0, lists = 0
    const client = {
      getMergeRequest: async () => ++reads > 1 && overrides.drift ? { ...mr, sha: 'other' } : { ...mr, ...overrides },
      listMergeRequestPipelines: async () => ++lists > 1 && overrides.newer ? [pipeline, { ...pipeline, id: 13 }] : [pipeline],
      listPipelineJobs: async () => ({ jobs, ...overrides }),
    }
    assert.equal((await gitlabReady(client, input)).state, expected)
  })
}
