import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink, link } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { GoalStore } from './goals.js'
import { archiveUatEvidence, uatReviewOriginals } from './uat-artifacts.js'

test('archive binds nested and top-level UAT references and detects changed content', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'uat-proof-'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const store = { dir: join(stateDir, 'workflow/G-1') }
  const instanceId = randomUUID()
  const evidenceDir = join(store.dir, 'uat-evidence', instanceId)
  await mkdir(evidenceDir, { recursive: true })
  const run = { instanceId, evidenceDir, port: 8080, pid: 42, candidateCommit: 'commit', candidateTree: 'tree',
    acDigest: 'spec', environment: 'uat', ready: true, trusted: true }
  await writeFile(join(store.dir, 'local-uat.json'), JSON.stringify(run))
  const put = (name, data) => writeFile(join(evidenceDir, name), data)
  await put('first.json', '{}')
  await put('second.txt', 'observed')
  const archive = (ref, context = run) => archiveUatEvidence({ store, stateDir, run: context,
    rows: [{ evidenceRefs: [ref], checks: [{ evidenceRefs: ['second.txt'] }] }] })
  const [entry] = await archive('first.json')
  assert.deepEqual(await archive('first.json'), [entry])
  const inspect = ref => GoalStore.prototype.inspectEvidenceAvailable.call({ stateDir }, ref)
  for (const ref of [...entry.evidenceRefs, ...entry.checks[0].evidenceRefs]) {
    assert.ok(ref.startsWith('uat/' + instanceId + '/'))
    assert.ok(inspect(ref).ok)
  }
  assert.deepEqual((await uatReviewOriginals(stateDir, [entry])).map(item => item.raw), ['{}', 'observed'])
  await writeFile(join(stateDir, 'artifacts', entry.evidenceRefs[0]), 'tampered')
  await assert.rejects(uatReviewOriginals(stateDir, [entry]), /摘要/)
  assert.equal(inspect(entry.evidenceRefs[0]).reasonCode, 'evidence.digest-mismatch')
  await assert.rejects(archive('first.json'), /摘要/)
  await assert.rejects(archive('second.txt', { ...run, candidateTree: 'other' }), /实例/)
  await put('token.txt', 'Authorization: Bearer example')
  await put('empty.txt', '')
  await symlink(join(evidenceDir, 'second.txt'), join(evidenceDir, 'symbolic.txt'))
  await link(join(evidenceDir, 'first.json'), join(evidenceDir, 'hard.txt'))
  for (const name of ['../other.txt', '/tmp/file.txt', 'token.txt', 'empty.txt', 'symbolic.txt', 'hard.txt', 'missing.txt'])
    await assert.rejects(archive(name))
})
