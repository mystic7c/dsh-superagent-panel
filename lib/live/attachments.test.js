import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { persistRunAttachments } from './attachments.js'

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), 'attachments-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state')
  const cwd = join(root, 'wt')
  await mkdir(join(cwd, 'reports'), { recursive: true })
  await writeFile(join(cwd, 'reports/gate.log'), 'ALL PASS\n')
  return { root, stateDir, cwd }
}

test('附件被复制进状态目录并记下可校验的摘要（AC-SDLC-004/010）', async t => {
  const { stateDir, cwd } = await scratch(t)
  const report = await persistRunAttachments({ stateDir, runId: 'run_1', cwd,
    report: { progress: [], artifacts: [{ path: 'reports/gate.log', note: '闸门日志' }], verify: [] } })
  assert.equal(report.schemaVersion, 1)
  assert.equal(report.artifacts.length, 1)
  const artifact = report.artifacts[0]
  assert.equal(artifact.ref, 'run_1/artifact-reports-gate.log')
  assert.equal(artifact.sha256, createHash('sha256').update('ALL PASS\n').digest('hex'))
  assert.equal(artifact.bytes, 9)
  assert.equal(await readFile(join(stateDir, 'artifacts/run_1/artifact-reports-gate.log'), 'utf8'), 'ALL PASS\n')
})

test('不存在的附件与越出工作树的路径都不进入报告（不给验证假证据）', async t => {
  const { stateDir, cwd } = await scratch(t)
  const report = await persistRunAttachments({ stateDir, runId: 'run_2', cwd,
    report: { artifacts: [{ path: 'reports/missing.log' }, { path: '../outside.log' }, { path: 'reports/gate.log' }] } })
  assert.deepEqual(report.artifacts.map(entry => entry.path), ['reports/gate.log'])
})

test('符号链接与空文件都不是证据（AC-SDLC-010）', async t => {
  const { root, stateDir, cwd } = await scratch(t)
  await writeFile(join(root, 'outside.log'), 'HOST SECRET\n')
  await symlink(join(root, 'outside.log'), join(cwd, 'reports/link.log'))
  await writeFile(join(cwd, 'reports/empty.log'), '')
  const report = await persistRunAttachments({ stateDir, runId: 'run_3', cwd,
    report: { artifacts: [{ path: 'reports/link.log' }, { path: 'reports/empty.log' }, { path: 'reports/gate.log' }] } })
  assert.deepEqual(report.artifacts.map(entry => entry.path), ['reports/gate.log'])
})
