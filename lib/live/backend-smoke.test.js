import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readBackendVerify } from './backend-capability.js'
import { runBackendSmoke, smokeArgs, SMOKE_TIMEOUT_MS } from './backend-smoke.js'

/** A fake CLI process: `emit` controls stdout and the exit code, so success/failure/timeout stay deterministic. */
function fakeSpawn({ output = '', code = 0, hang = false } = {}) {
  return () => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => { child.killed = true }
    // Emit `close` only once someone is listening: under load the run may attach its listener after the timer fires,
    // and a missed event turns this fake into a hung process (the test then fails on a 3 s timeout, not on an
    // assertion). Retrying in 5 ms keeps the success path deterministic.
    setTimeout(() => {
      if (hang) return
      if (output) child.stdout.write(output)
      const fire = () => {
        if (child.listenerCount('close') === 0) return setTimeout(fire, 5)
        child.emit('close', code)
      }
      fire()
    }, 5)
    return child
  }
}

test('smokeArgs pins the read-only one-line run for each CLI', () => {
  assert.deepEqual(smokeArgs('claude'), ['-p', 'Reply with exactly: ok', '--output-format', 'text'])
  const codex = smokeArgs('codex')
  assert.equal(codex[0], 'exec')
  assert.ok(codex.includes('--skip-git-repo-check'))
  assert.ok(codex.includes('read-only'))
  assert.equal(smokeArgs('dsh'), undefined)
})

test('a CLI that answers records versioned evidence (§4)', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'smoke-state-'))
  // A non-existent path proves the real `--version` probe never runs: it would fail with CLI 不在 instead.
  const command = join(tmpdir(), 'no-such-claude-binary')
  let probedCommand
  const result = await runBackendSmoke('claude', {
    config: { executor: { workers: { claude: { command } } } }, stateDir, spawnImpl: fakeSpawn({ output: 'ok\n' }),
    probeVersion: seen => {
      probedCommand = seen
      return { missing: false, version: '2.1.329' }
    },
  })
  assert.equal(probedCommand, command)
  assert.equal(result.ok, true)
  assert.equal(result.version, '2.1.329')
  assert.equal(result.command, command)
  assert.deepEqual(result.reasonI18n, { code: 'status.backend.smoke-passed', values: { version: '2.1.329' } })
  const ledger = readBackendVerify(stateDir)
  assert.equal(ledger.backends.claude.version, '2.1.329')
  assert.equal(ledger.backends.claude.command, command)
})

test('an injected missing probe never spawns and records nothing', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'smoke-state-'))
  const command = '/opt/missing/claude'
  let spawned = 0
  const spawnImpl = () => { spawned += 1; throw new Error('must not spawn') }
  const withExe = await runBackendSmoke('claude', {
    config: { executor: { workers: { claude: { command } } } }, stateDir, spawnImpl,
    probeVersion: () => ({ missing: true, executable: '/opt/elsewhere/claude' }),
  })
  assert.equal(withExe.ok, false)
  assert.equal(withExe.reason, 'CLI 不在：/opt/elsewhere/claude')
  assert.deepEqual(withExe.reasonI18n, { code: 'status.backend.smoke-cli-missing', values: { cli: '/opt/elsewhere/claude' } })
  const withoutExe = await runBackendSmoke('claude', {
    config: { executor: { workers: { claude: { command } } } }, stateDir, spawnImpl,
    probeVersion: () => ({ missing: true }),
  })
  assert.equal(withoutExe.ok, false)
  assert.equal(withoutExe.reason, `CLI 不在：${command}`)
  assert.equal(spawned, 0)
  assert.deepEqual(readBackendVerify(stateDir).backends, {})
})

test('an injected probe that throws is an unreadable version, not a missing CLI', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'smoke-state-'))
  const command = join(tmpdir(), 'no-such-claude-binary')
  const result = await runBackendSmoke('claude', {
    config: { executor: { workers: { claude: { command } } } }, stateDir, spawnImpl: fakeSpawn({ output: 'ok\n' }),
    probeVersion: () => { throw new Error('probe failed') },
  })
  assert.equal(result.ok, true)
  assert.equal(result.version, undefined)
  assert.match(result.reason, /冒烟通过（CLI 未知）/)
  const ledger = readBackendVerify(stateDir)
  assert.equal(ledger.backends.claude.version, undefined)
  assert.equal(ledger.backends.claude.command, command)
})

test('an injected probe with missing fields keeps the unreadable-version semantics', async () => {
  const command = join(tmpdir(), 'no-such-claude-binary')
  const probes = [null, undefined, {}, { missing: false }, { version: '' }, { version: '   ' }, { version: 123 }]
  for (const probe of probes) {
    const stateDir = mkdtempSync(join(tmpdir(), 'smoke-state-'))
    const result = await runBackendSmoke('claude', {
      config: { executor: { workers: { claude: { command } } } }, stateDir, spawnImpl: fakeSpawn({ output: 'ok\n' }),
      probeVersion: () => probe,
    })
    assert.equal(result.ok, true, `probe ${JSON.stringify(probe)} should still pass`)
    assert.equal(result.version, undefined)
    assert.match(result.reason, /冒烟通过（CLI 未知）/)

    const failedStateDir = mkdtempSync(join(tmpdir(), 'smoke-state-'))
    const failed = await runBackendSmoke('claude', {
      config: { executor: { workers: { claude: { command } } } }, stateDir: failedStateDir,
      spawnImpl: fakeSpawn({ code: 1, output: 'nope' }), probeVersion: () => probe,
    })
    assert.equal(failed.ok, false)
    assert.equal(failed.version, undefined)
    assert.deepEqual(readBackendVerify(failedStateDir).backends, {})
  }
  // A non-function injection still blocks the real probe rather than falling back to it.
  const stateDir = mkdtempSync(join(tmpdir(), 'smoke-state-'))
  const result = await runBackendSmoke('claude', {
    config: { executor: { workers: { claude: { command } } } }, stateDir, spawnImpl: fakeSpawn({ output: 'ok\n' }),
    probeVersion: null,
  })
  assert.equal(result.ok, true)
  assert.equal(result.version, undefined)
  assert.match(result.reason, /冒烟通过（CLI 未知）/)
})

test('a non-zero exit is a failure and records no evidence', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'smoke-state-'))
  const command = join(tmpdir(), 'no-such-claude-binary')
  const result = await runBackendSmoke('claude', {
    config: { executor: { workers: { claude: { command } } } }, stateDir, spawnImpl: fakeSpawn({ code: 3, output: 'nope' }),
    probeVersion: () => ({ missing: false, version: '2.1.329' }),
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /退出码 3/)
  assert.deepEqual(result.reasonI18n, { code: 'status.backend.smoke-exit-output', values: { code: 3, detail: 'nope' } })
  assert.deepEqual(readBackendVerify(stateDir).backends, {})
})

test('a silent CLI is killed at the deadline, and the last line says why', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'smoke-state-'))
  const command = join(tmpdir(), 'no-such-claude-binary')
  const startedAt = Date.now()
  const result = await runBackendSmoke('claude', {
    config: { executor: { workers: { claude: { command } } } }, stateDir, spawnImpl: fakeSpawn({ hang: true }), timeoutMs: 40,
    probeVersion: () => ({ missing: false, version: '2.1.329' }),
  })
  assert.equal(result.ok, false)
  assert.ok(Date.now() - startedAt < 2000)
  assert.match(result.reason, /超过 0 秒没有回答/)
  assert.deepEqual(result.reasonI18n, { code: 'status.backend.smoke-timeout', values: { seconds: 0 } })
  assert.deepEqual(readBackendVerify(stateDir).backends, {})
  assert.equal(SMOKE_TIMEOUT_MS, 60000)
})

test('a CLI that cannot reach its backend says so, instead of only timing out', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'smoke-state-'))
  const command = join(tmpdir(), 'no-such-codex-binary')
  const output = 'ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed\nERROR: Reconnecting... 2/5\n'
  const result = await runBackendSmoke('codex', {
    config: { executor: { workers: { codex: { command } } } }, stateDir, spawnImpl: fakeSpawn({ code: 1, output }),
    probeVersion: () => ({ missing: false, version: '2.1.329' }),
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /退出码 1/)
  assert.match(result.reason, /连不上它自己的后端/)
  assert.match(result.reason, /rmcp/)
  assert.equal(result.reasonI18n.code, 'status.backend.smoke-exit-network')
  assert.equal(result.reasonI18n.values.code, 1)
  assert.match(result.reasonI18n.values.detail, /rmcp/)
  assert.deepEqual(readBackendVerify(stateDir).backends, {})
})

test('a missing CLI never spawns and records nothing', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'smoke-state-'))
  let spawned = 0
  const spawnImpl = () => { spawned += 1; throw new Error('must not spawn') }
  const result = await runBackendSmoke('codex', {
    config: { executor: { workers: { codex: { command: join(tmpdir(), 'no-such-codex-binary') } } } },
    stateDir, spawnImpl,
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /CLI 不在/)
  assert.equal(result.reasonI18n.code, 'status.backend.smoke-cli-missing')
  assert.equal(spawned, 0)
  assert.deepEqual(readBackendVerify(stateDir).backends, {})
})
