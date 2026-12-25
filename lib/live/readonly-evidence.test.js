import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { archiveReadonlyEvidence } from './readonly-evidence.js'

test('read-only evidence archives exact candidate bytes and rejects invented or linked paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sa-readonly-proof-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  await mkdir(repo)
  execFileSync('git', ['init', '-q', repo])
  await writeFile(join(repo, 'object.json'), '{"object":{"state":"settled"}}\n')
  await symlink('object.json', join(repo, 'alias.json'))
  execFileSync('git', ['add', 'object.json', 'alias.json'], { cwd: repo })
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture'], { cwd: repo })
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
  const context = { stateDir: root, repo, candidate: { commit, tree: 'tree' }, plan: { digest: 'a'.repeat(64) },
    goalId: 'G-1', ticketId: 'tkt-1', instanceId: 'a-1', environment: 'test', toolCalls: ['read'] }
  const row = { acId: 'AC-1', result: 'passed', evidenceRefs: ['object.json:1'],
    checks: [{ checkId: 'check-1', result: 'passed', evidenceRefs: ['object.json:1'] }] }
  const [archived] = await archiveReadonlyEvidence({ ...context, rows: [row] })
  assert.match(archived.evidenceRefs[0], /^readonly-/)
  assert.deepEqual(archived.checks[0].evidenceRefs, archived.evidenceRefs)
  const raw = await readFile(join(root, 'artifacts', archived.evidenceRefs[0]), 'utf8')
  assert.equal(Buffer.byteLength(raw), archived.evidenceBytes)
  const proof = JSON.parse(raw)
  assert.equal(proof.files[0].raw, '{"object":{"state":"settled"}}\n')
  assert.equal(proof.binding.target, commit)
  await assert.rejects(archiveReadonlyEvidence({ ...context, toolCalls: [], rows: [row] }), /没有实际文件读取/)
  await assert.rejects(archiveReadonlyEvidence({ ...context, rows: [{ ...row, evidenceRefs: ['missing.json:1'] }] }))
  await assert.rejects(archiveReadonlyEvidence({ ...context, rows: [{ ...row, evidenceRefs: ['../object.json:1'] }] }), /相对路径/)
  await assert.rejects(archiveReadonlyEvidence({ ...context, rows: [{ ...row, evidenceRefs: ['alias.json:1'] }] }), /普通文件/)
})
