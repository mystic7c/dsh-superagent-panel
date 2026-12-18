import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { openKernelStore } from '../orchestration/store.js'
import { KernelControl } from '../orchestration/service.js'
import { KernelReceipts } from '../orchestration/receipts.js'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kernel-control-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL('../../scripts/kernel-control.mjs', import.meta.url))
  const invoke = (...args) => spawnSync(process.execPath, [cli, root, ...args], { encoding: 'utf8', timeout: 20000 })
  return { root, invoke }
}

test('AC-044 explicit independent initialization, fixed CLI execution and restart replay', async t => {
  const { invoke } = await fixture(t)
  assert.match(invoke('status').stderr, /KERNEL_NOT_INITIALIZED/)
  assert.equal(JSON.parse(invoke('init').stdout).mode, 'independent')
  const run = invoke('run', 'job-1', 'check-panel')
  assert.equal(run.status, 0, run.stderr)
  assert.equal(JSON.parse(run.stdout).state, 'succeeded')
  assert.equal(invoke('show', 'job-1').stdout, run.stdout)
  assert.equal(invoke('run', 'job-1', 'check-panel').stdout, run.stdout)
  assert.match(invoke('run', 'job-1', 'codex-version').stderr, /KERNEL_REQUEST_CONFLICT/)
  assert.match(invoke('run', 'job-2', 'unknown').stderr, /KERNEL_COMMAND_INVALID/)
  assert.match(invoke('show', 'job-2').stderr, /KERNEL_NOT_FOUND/)
})

test('AC-025/043 second controller refused and interrupted claim never launched again', async t => {
  const { root, invoke } = await fixture(t)
  const store = await openKernelStore({ root, mode: 'independent', initialize: true })
  try {
    assert.equal(invoke('run', 'job', 'check-panel').status, 1)
    const context = { principalId: 'local:' + (process.getuid?.() ?? 'owner'), scope: 'local-control.claim' }
    new KernelReceipts(store).apply({ context, requestId: 'job', authorize: () => true, command: { task: 'check-panel' },
      perform: () => ({ task: 'check-panel', ownerEpoch: store.metadata().ownerEpoch }) })
  } finally { store.close() }
  const replay = invoke('run', 'job', 'check-panel')
  assert.equal(replay.status, 2)
  assert.equal(JSON.parse(replay.stdout).state, 'unknown')
})

test('AC-044 stop before launch and during a child invocation, results survive replay', async t => {
  const { root } = await fixture(t)
  const store = await openKernelStore({ root, mode: 'independent', initialize: true })
  try {
    const control = new KernelControl(store)
    for (const phase of ['before', 'during']) {
      const controller = new AbortController()
      if (phase === 'before') controller.abort()
      const result = control.run(phase, 'check-panel', { signal: controller.signal })
      controller.abort()
      assert.equal((await result).state, 'cancelled')
      assert.deepEqual(await control.run(phase, 'check-panel'), await result)
    }
  } finally { store.close() }
})

test('P0 model interruption and recovery bind the previous claim, retry once and preserve both receipts', async t => {
  const { root } = await fixture(t)
  const open = initialize => openKernelStore({ root, mode: 'independent', initialize })
  let calls = 0
  const model = async ({ signal }) => {
    calls++
    if (calls === 1) {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      return { state: 'cancelled', exitConfirmed: true, tokens: null }
    }
    return { state: 'succeeded', answer: '42', tokens: 12, exitConfirmed: true }
  }
  const first = await open(true)
  try {
    const control = new KernelControl(first, { model })
    const abort = new AbortController()
    const pending = control.run('original', 'codex-probe', { signal: abort.signal })
    abort.abort()
    assert.equal((await pending).state, 'cancelled')
    assert.equal((await control.run('original', 'codex-probe')).state, 'cancelled')
  } finally { first.close() }
  const second = await open(false)
  try {
    const control = new KernelControl(second, { model })
    const result = await control.resume('original')
    assert.equal(result.previousRunId, 'original')
    assert.notEqual(result.requestId, 'original')
    assert.equal(result.answer, '42')
    assert.equal(result.tokens, 12)
    assert.deepEqual(await control.resume('original'), result)
    assert.equal(control.show('original').state, 'cancelled')
    await assert.rejects(control.resume(result.requestId), /恢复/)
    assert.equal(calls, 2)
  } finally { second.close() }
})

test('P0 unconfirmed CLI exit blocks recovery and duplicate execution', async t => {
  const { root } = await fixture(t)
  const store = await openKernelStore({ root, mode: 'independent', initialize: true })
  try {
    let calls = 0
    const control = new KernelControl(store, { model: async () => {
      calls++
      return { state: 'cancelled', exitConfirmed: false }
    } })
    assert.equal((await control.run('a', 'codex-probe')).state, 'unknown')
    await assert.rejects(control.resume('a'), /恢复/)
    assert.equal((await control.run('a', 'codex-probe')).state, 'unknown')
    assert.equal(calls, 1)
  } finally { store.close() }
})

test('P0 model adapter interrupts an OS child and parses a fresh successor result', async t => {
  const { runModelProbe } = await import('../orchestration/model-probe.js')
  const { runProcess } = await import('./worker-cli.js')
  const { root } = await fixture(t)
  const store = await openKernelStore({ root, mode: 'independent', initialize: true })
  t.after(() => store.close())
  const abort = new AbortController()
  let calls = 0
  const run = options => {
    if (options.args[0] === '--version') return { code: 0, stdout: 'codex-cli 1.2.3' }
    const script = ++calls === 1 ? 'console.log("{}");setInterval(()=>{},1000)' : `
      console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"42"}}))
      console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:8,output_tokens:1}}))`
    return runProcess({ ...options, command: process.execPath, args: ['-e', script], timeoutMs: 5000 })
  }
  const control = new KernelControl(store, { model: options => runModelProbe({ ...options, run }) })
  const first = await control.run('original', 'codex-probe', { signal: abort.signal, onStarted: () => abort.abort() })
  assert.equal(first.state, 'cancelled')
  assert.equal(first.exitConfirmed, true)
  const next = await control.resume('original')
  assert.equal(next.state, 'succeeded')
  assert.equal(next.tokens, 9)
  assert.deepEqual(await control.resume('original'), next)
  assert.equal(calls, 2)
})

test('P0 trusted policy configuration is persisted once and restricts tasks', async t => {
  const { root, invoke } = await fixture(t)
  const configDir = await mkdtemp(join(tmpdir(), 'kernel-policy-'))
  t.after(() => rm(configDir, { recursive: true, force: true }))
  const writePolicy = async (name, value) => {
    const path = join(configDir, name)
    await writeFile(path, JSON.stringify(value), { mode: 0o600 })
    return path
  }
  assert.equal(JSON.parse(invoke('init').stdout).mode, 'independent')
  const policy = { allowedTasks: ['check-panel'], maxRuns: 1, maxTokens: null, backend: { codexVersion: null } }
  const file = await writePolicy('policy.json', policy)
  const configured = invoke('configure', file)
  assert.equal(configured.status, 0, configured.stderr)
  const first = JSON.parse(configured.stdout)
  assert.equal(first.configured, true)
  assert.equal(first.created, true)
  assert.equal(first.revision, 1)
  assert.deepEqual(first.config, policy)
  assert.match(first.digest, /^sha256:[0-9a-f]{64}$/)
  const again = JSON.parse(invoke('configure', file).stdout)
  assert.equal(again.created, false)
  assert.equal(again.digest, first.digest)
  assert.match(invoke('configure', await writePolicy('other.json', { ...policy, maxRuns: 2 })).stderr,
    /KERNEL_POLICY_CONFLICT/)
  assert.match(invoke('configure', await writePolicy('bad.json', { allowedTasks: ['unknown'] })).stderr,
    /KERNEL_POLICY_INVALID/)
  assert.match(invoke('run', 'disallowed', 'codex-version').stderr, /KERNEL_TASK_NOT_ALLOWED/)
  assert.match(invoke('show', 'disallowed').stderr, /KERNEL_NOT_FOUND/)
  const status = JSON.parse(invoke('status').stdout)
  assert.deepEqual(status.policy.config.allowedTasks, ['check-panel'])
  assert.equal(status.budget.maxRuns, 1)

  const run = invoke('run', 'allowed', 'check-panel')
  assert.equal(run.status, 0, run.stderr)
  const result = JSON.parse(run.stdout)
  assert.equal(result.state, 'succeeded')
  assert.equal(result.budget.usedRuns, 1)
  assert.equal(result.budget.availableRuns, 0)
  assert.match(result.artifact.ref, /^artifacts\/[0-9a-f]{64}\.json$/)
  const artifact = JSON.parse(invoke('artifact', 'allowed').stdout)
  assert.equal(artifact.content.task, 'check-panel')
  assert.equal(artifact.content.state, 'succeeded')
  assert.equal(artifact.sha256, result.artifact.sha256)
  assert.equal(invoke('run', 'allowed', 'check-panel').stdout, run.stdout)
  const blocked = invoke('run', 'second', 'check-panel')
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /KERNEL_BUDGET_EXHAUSTED/)
  assert.match(invoke('show', 'second').stderr, /KERNEL_NOT_FOUND/)
})

test('P0 model policy binds expected version, enforces token budget and keeps artifacts verifiable', async t => {
  const { root } = await fixture(t)
  const store = await openKernelStore({ root, mode: 'independent', initialize: true })
  t.after(() => store.close())
  const calls = []
  let tokens = 7
  const model = async options => {
    calls.push(options)
    return { state: 'succeeded', answer: '42', version: '1.0.0', tokens, exitConfirmed: true }
  }
  const control = new KernelControl(store, { model })
  control.configure({ allowedTasks: ['codex-probe'], maxRuns: 5, maxTokens: 10, backend: { codexVersion: '1.0.0' } })
  const first = await control.run('m1', 'codex-probe')
  assert.equal(first.state, 'succeeded')
  assert.equal(calls[0].expectedVersion, '1.0.0')
  assert.equal(first.budget.usedTokens, 7)
  assert.equal(first.budget.availableTokens, 3)
  const artifact = await control.artifact('m1')
  assert.equal(artifact.content.answer, '42')
  assert.equal(artifact.content.tokens, 7)
  assert.equal(artifact.sha256, first.artifact.sha256)
  const file = join(root, artifact.ref)
  const original = await readFile(file, 'utf8')
  await writeFile(file, '{"tampered":true}', { mode: 0o600 })
  await assert.rejects(() => control.artifact('m1'), error => error.code === 'KERNEL_ARTIFACT_CORRUPT')
  await writeFile(file, original, { mode: 0o600 })
  assert.equal((await control.artifact('m1')).content.answer, '42')

  tokens = 8
  const second = await control.run('m2', 'codex-probe')
  assert.equal(second.budget.usedTokens, 15)
  assert.equal(second.budget.availableTokens, 0)
  await assert.rejects(() => control.run('m3', 'codex-probe'), error => error.code === 'KERNEL_BUDGET_EXHAUSTED')
})

test('P0 missing reported usage holds token budget and a version mismatch refuses before the model call', async t => {
  const { root } = await fixture(t)
  const store = await openKernelStore({ root, mode: 'independent', initialize: true })
  t.after(() => store.close())
  const control = new KernelControl(store, { model: async () => ({ state: 'succeeded', answer: '42', exitConfirmed: true }) })
  control.configure({ allowedTasks: ['codex-probe', 'check-panel'], maxRuns: 5, maxTokens: 10 })
  const first = await control.run('missing-usage', 'codex-probe')
  assert.equal(first.budget.held, true)
  assert.equal(first.budget.unreportedRuns, 1)
  assert.equal(first.budget.availableTokens, 0)
  await assert.rejects(() => control.run('after-missing', 'codex-probe'), error => error.code === 'KERNEL_BUDGET_HELD')
  const local = await control.run('local-check', 'check-panel')
  assert.equal(local.state, 'succeeded')

  const { runModelProbe } = await import('../orchestration/model-probe.js')
  const calls = []
  const run = async options => {
    calls.push(options.args[0])
    if (options.args[0] === '--version') return { code: 0, stdout: 'codex-cli 2.0.0\n', exitConfirmed: true }
    return { code: 0, stdout: '', exitConfirmed: true }
  }
  const mismatch = await runModelProbe({ expectedVersion: '1.0.0', run })
  assert.equal(mismatch.state, 'failed')
  assert.equal(mismatch.error, 'BACKEND_VERSION_MISMATCH')
  assert.equal(mismatch.version, '2.0.0')
  assert.deepEqual(calls, ['--version'])
})

test('P0 orphaned reserved run turns unknown on takeover and keeps its budget occupied', async t => {
  const { root } = await fixture(t)
  let store = await openKernelStore({ root, mode: 'independent', initialize: true })
  const control = new KernelControl(store, { model: async () => ({ state: 'succeeded', answer: '42', tokens: 1, exitConfirmed: true }) })
  control.configure({ allowedTasks: ['codex-probe'], maxRuns: 5, maxTokens: 100 })
  const owner = store.metadata().ownerEpoch
  const digest = control.policy().digest
  store.transaction(q => {
    q.run(`INSERT INTO kernel_runs (run_id, request_id, task, kind, state, tokens, owner_epoch, policy_revision, policy_digest, created_at)
      VALUES ('orphan', 'orphan', 'codex-probe', 'model', 'reserved', NULL, ?, 1, ?, ?)`,
    owner, digest, new Date().toISOString())
  })
  store.close()
  store = await openKernelStore({ root, mode: 'independent' })
  t.after(() => store.close())
  const next = new KernelControl(store, { model: async () => ({ state: 'succeeded', answer: '42', tokens: 1, exitConfirmed: true }) })
  const budget = next.status().budget
  assert.equal(budget.unknownRuns, 1)
  assert.equal(budget.modelUnknownRuns, 1)
  assert.equal(budget.usedRuns, 1)
  assert.equal(budget.availableTokens, 0)
  await assert.rejects(() => next.run('after-orphan', 'codex-probe'), error => error.code === 'KERNEL_BUDGET_HELD')
})
