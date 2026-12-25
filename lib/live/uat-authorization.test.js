import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { previewUatAuthorization, issueUatAuthorization, consumeUatAuthorization, revokeUatAuthorization } from './uat-authorization.js'

const scope = () => ({ goalId: 'g1', repoId: 'demo', target: 'commit-a', tree: 'tree-a', revision: 2,
  environment: 'uat', service: { origin: 'http://127.0.0.1:7011', health: '/ready' },
  acIds: ['AC-1'], leaseNonce: 'lease-a', leaseKeys: ['port:7011'],
  permissions: { enabled: true, environment: 'uat', acIds: ['AC-1'],
    accountRefs: [], allowedActions: ['read-only-verification'], testDataRef: 'fixture' } })

test('Host authorization binds target, scope and lease, consumes once, and revokes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'uat-grant-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const input = scope()
  input.repoId = 'demo.service'
  const preview = previewUatAuthorization(input)
  const issued = await issueUatAuthorization(root, input, { now: 1000, ttlMs: 1000 })
  assert.equal(issued.binding, preview.binding)
  const file = join(root, 'workflow', input.goalId, 'authorizations', issued.id + '.json')
  assert.equal((await stat(file)).mode & 0o077, 0)
  for (const change of [{ goalId: 'other' }, { repoId: 'other' }, { target: 'commit-b' }, { tree: 'tree-b' },
    { revision: 3 }, { environment: 'pre' }, { leaseNonce: 'lease-b' }, { leaseKeys: ['port:7022'] },
    { acIds: ['AC-2'] }, { permissions: { ...input.permissions, accountRefs: ['different-account'] } },
    { permissions: { ...input.permissions, allowedActions: ['prepare-samples'] } },
    { service: { origin: 'http://127.0.0.1:7022', health: '/ready' } }]) {
    const next = await issueUatAuthorization(root, input, { now: 1000, ttlMs: 1000 })
    await assert.rejects(consumeUatAuthorization(root, input.goalId, next.id, { ...input, ...change }, { now: 1100 }))
    await revokeUatAuthorization(root, input.goalId, next.id)
  }
  assert.deepEqual(await consumeUatAuthorization(root, input.goalId, issued.id, input, { now: 1100 }), issued)
  await assert.rejects(consumeUatAuthorization(root, input.goalId, issued.id, input, { now: 1100 }), { code: 'ENOENT' })
  await revokeUatAuthorization(root, input.goalId, issued.id)
  await assert.rejects(stat(join(root, 'workflow', input.goalId, 'authorizations', issued.id + '.consumed.json')), { code: 'ENOENT' })
})

test('expired authorization fails closed without a second attempt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'uat-grant-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const input = scope()
  const grant = await issueUatAuthorization(root, input, { now: 1000, ttlMs: 100 })
  await assert.rejects(consumeUatAuthorization(root, input.goalId, grant.id, input, { now: 1100 }), /过期/)
  await assert.rejects(consumeUatAuthorization(root, input.goalId, grant.id, input, { now: 1050 }), { code: 'ENOENT' })
  await revokeUatAuthorization(root, input.goalId, grant.id)
})

test('authorization rejects unsafe expiry and a revoked grant cannot be consumed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'uat-grant-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const input = scope()
  await assert.rejects(issueUatAuthorization(root, input, { now: Number.MAX_SAFE_INTEGER, ttlMs: 1 }), /期限/)
  const grant = await issueUatAuthorization(root, input, { now: 1000, ttlMs: 100 })
  await revokeUatAuthorization(root, input.goalId, grant.id)
  await assert.rejects(consumeUatAuthorization(root, input.goalId, grant.id, input, { now: 1050 }), { code: 'ENOENT' })
})
