import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archiveObservation, reconcileReport } from './inspection-evidence.js'

test('ten independent raw observations rebuild a damaged report and reject missing or foreign evidence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-evidence-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const binding = { goal: 'g1', target: 'candidate-a', plan: 'plan-a', instance: 'instance-a', environment: 'uat' }
  const record = index => ({ raw: JSON.stringify({ businessId: index, state: 'ready' }), verdict: 'passed',
    reviewer: { id: 'reviewer-a', backend: 'dsh' }, evidenceRefs: [`item-${index}.json`] })
  const manifest = []
  for (let index = 0; index < 10; index += 1) manifest.push(await archiveObservation(root, binding, index, record(index)))
  const proof = { binding, manifest, expectedCount: 10, reviewComplete: true }
  const reportFile = join(root, 'workflow', binding.goal, 'evidence', 'report.json')
  await writeFile(reportFile, '{')
  assert.equal((await reconcileReport(root, proof)).result, 'passed')
  assert.equal(JSON.parse(await readFile(reportFile, 'utf8')).observations.length, 10)
  for (const patch of [{ target: 'candidate-b' }, { plan: 'plan-b' }, { instance: 'other' }, { environment: 'prod' }])
    await assert.rejects(reconcileReport(root, { ...proof, binding: { ...binding, ...patch } }))
  await assert.rejects(reconcileReport(root, { ...proof, reviewComplete: false }))
  await assert.rejects(reconcileReport(root, { ...proof, manifest: manifest.slice(1) }))
  await assert.rejects(reconcileReport(root, { ...proof, manifest: manifest.map(() => manifest[0]) }))
  const original = join(root, 'workflow', binding.goal, 'evidence', manifest[3] + '.json')
  const bytes = await readFile(original)
  await unlink(original)
  await assert.rejects(reconcileReport(root, proof), { code: 'ENOENT' })
  await writeFile(original, bytes)
  const falsePass = await archiveObservation(root, binding, 3,
    { ...record(3), raw: JSON.stringify({ businessId: 'wrong', state: 'ready' }), verdict: 'failed' })
  assert.equal((await reconcileReport(root, { ...proof, manifest: manifest.map((hash, i) => i === 3 ? falsePass : hash) })).result,
    'failed')
})
