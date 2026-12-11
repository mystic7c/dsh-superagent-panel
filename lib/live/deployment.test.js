import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deploymentBindingOf } from './deployment.js'

test('deployment binding ignores polling but distinguishes retried jobs and same-build redeployment', () => {
  const deployment = { commit: 'build-a', environment: 'uat', pipelineId: 21,
    deployJob: { id: 1, status: 'success' }, completedAt: '2026-12-11T01:00:00Z' }
  const original = deploymentBindingOf(deployment)
  assert.ok(original?.key)
  assert.equal(deploymentBindingOf({ ...deployment, at: 'later', checkedAt: 'later', uat: { ok: true } }).key, original.key)
  assert.notEqual(deploymentBindingOf({ ...deployment, deployJob: { id: 2, status: 'success' } }).key, original.key)
  assert.notEqual(deploymentBindingOf({ ...deployment, completedAt: '2026-12-11T02:00:00Z' }).key, original.key)
  assert.notEqual(deploymentBindingOf({ ...deployment, environment: 'prod' }).key, original.key)
})

test('a platform completion record can bind a deployment, but polling timestamps and a URL cannot', () => {
  const deployment = { commit: 'build-a', environment: 'uat' }
  assert.equal(deploymentBindingOf({ ...deployment, at: '2026-12-11T01:00:00Z', webUrl: 'https://uat.invalid' }), null)
  assert.equal(deploymentBindingOf({ ...deployment, completedAt: 'invalid' }), null)
  assert.ok(deploymentBindingOf({ ...deployment, completedAt: '2026-12-11T01:00:00Z' }))
  assert.ok(deploymentBindingOf({ ...deployment, deploymentId: 'deploy-1' }))
  assert.equal(deploymentBindingOf({ ...deployment, pipelineId: 21 }), null)
  assert.equal(deploymentBindingOf({ ...deployment, pipelineId: 21, deployJob: { id: 1, status: 'running' } }), null)
  assert.equal(deploymentBindingOf({ ...deployment, deploymentId: 'deploy-1', state: 'jobs-incomplete' }), null)
  assert.equal(deploymentBindingOf({ ...deployment, deploymentId: 'deploy-1', state: 'unknown' }), null)
  assert.equal(deploymentBindingOf({ ...deployment, deploymentId: 'deploy-1', matchesHead: false }), null)
})
