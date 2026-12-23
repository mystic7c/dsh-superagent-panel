import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { uatPreflight } from './uat-preflight.js'

test('UAT intake checks four references, target scope and explicit write grant without reading secrets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'uat-static-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const repo = { id: 'ml-ebs', repo: dir }
  await mkdir(join(dir, 'scripts'))
  await writeFile(join(dir, 'scripts/dev.sh'), 'exit 1')
  const acIds = ['AC-IMPORT-016']
  const permissions = { enabled: true, environment: 'uat', acIds, testDataRef: 'private-fixture',
    accountRefs: ['audit:admin', 'admin:admin', 'business:0001911', 'unauthorized:0001911'], allowedActions: ['cux-test-write'] }
  const check = patch => uatPreflight({ repo, acIds, environment: 'uat', permissions: { ...permissions, ...patch } })
  assert.ok(check({}).ok)
  for (const path of ['', 'relative', join(dir, 'missing')]) {
    assert.equal(uatPreflight({ repo: { ...repo, repo: path }, permissions, environment: 'uat', acIds }).ok, false)
  }
  for (const bad of [{ enabled: false }, { environment: 'prod' }, { acIds: [] }, { accountRefs: ['audit:'] },
    { testDataRef: '<待填>' }, { allowedActions: [] }]) assert.equal(check(bad).ok, false)
  assert.ok(uatPreflight({ repo, acIds: [] }).ok)
})
