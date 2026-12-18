import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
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
