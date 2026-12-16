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

test('Red 记录持久化为带 sha256 的工件，失败输出脱敏裁剪并标 worker 声明', async t => {
  const { stateDir, cwd } = await scratch(t)
  await writeFile(join(cwd, 'reports/red.log'), 'AssertionError: expected 1 got 2\npassword=hunter2\n')
  const report = await persistRunAttachments({ stateDir, runId: 'run_red', cwd, now: '2026-11-07T00:00:03.000Z',
    report: { red: [
      { scenarioIds: ['AC-1'], command: 'node --test', exitCode: 1, artifact: 'reports/red.log', at: '2026-11-07T00:00:01.000Z' },
      { scenarioIds: ['AC-2'], command: 'node --test', exitCode: 0, artifact: 'reports/red.log' },
    ] } })
  assert.equal(report.red.length, 1)
  const record = report.red[0]
  assert.equal(record.ref, 'run_red/red-1.json')
  assert.deepEqual(record.verifier, { kind: 'worker' })
  assert.deepEqual(record.scenarioIds, ['AC-1'])
  assert.equal(record.exitCode, 1)
  const stored = await readFile(join(stateDir, 'artifacts/run_red/red-1.json'))
  assert.equal(record.sha256, createHash('sha256').update(stored).digest('hex'))
  assert.equal(record.bytes, stored.length)
  const payload = JSON.parse(stored.toString('utf8'))
  assert.match(payload.output, /AssertionError: expected 1 got 2/)
  assert.match(payload.output, /password= \[redacted\]/)
  assert.doesNotMatch(payload.output, /hunter2/)
  assert.equal(payload.truncated, false)
  assert.deepEqual(payload.verifier, { kind: 'worker' })
})

test('Red 失败输出受 24KB 上限约束，越界/缺失路径只保留引用不带内容', async t => {
  const { root, stateDir, cwd } = await scratch(t)
  await writeFile(join(cwd, 'reports/big.log'), 'x'.repeat(40_000))
  await writeFile(join(root, 'outside.log'), 'HOST SECRET\n')
  const report = await persistRunAttachments({ stateDir, runId: 'run_red2', cwd,
    report: { red: [
      { scenarioIds: ['AC-1'], command: 'big', exitCode: 1, artifact: 'reports/big.log' },
      { scenarioIds: ['AC-2'], command: 'outside', exitCode: 1, artifact: '../outside.log' },
      { scenarioIds: ['AC-3'], command: 'missing', exitCode: 1, artifact: 'reports/missing.log' },
    ] } })
  assert.equal(report.red.length, 3)
  const big = JSON.parse(await readFile(join(stateDir, 'artifacts/run_red2/red-1.json'), 'utf8'))
  assert.equal(big.truncated, true)
  assert.ok(Buffer.byteLength(big.output, 'utf8') <= 24_000)
  for (const index of [2, 3]) {
    const payload = JSON.parse(await readFile(join(stateDir, 'artifacts/run_red2/red-' + index + '.json'), 'utf8'))
    assert.equal(payload.output, undefined)
    assert.equal(payload.truncated, undefined)
  }
  assert.equal(report.red[0].output, undefined)
})
