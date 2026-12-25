/**
 * One real smoke run for a CLI backend: start the CLI non-interactively with a trivial prompt, wait for it to answer,
 * and only then record evidence. Availability without evidence is a guess; this is the one place the guess is tested.
 *
 * The run is read-only and cheap (a single short reply), but it does spend a model call — so it happens once per CLI
 * version, on 核验 or when the engine starts with a CLI backend enabled and no valid evidence.
 */
import { spawn as defaultSpawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cliVersionOf } from './backend-capability.js'
import { resolveCliCommand, workerEnv } from './worker-cli.js'

/** A CLI answering this is the evidence; "ok" anywhere is enough, models add words around it. */
const SMOKE_PROMPT = 'Reply with exactly: ok'
export const SMOKE_TIMEOUT_MS = 60_000

/**
 * Lines a CLI prints when it cannot reach its own backend — Codex retries its MCP/websocket channel and never says
 * "offline", so a plain timeout used to read as "the CLI is broken" when the real cause was DNS or a proxy. Naming it
 * saves the operator from chasing `rmcp::transport` noise.
 */
const NETWORK_NOISE = /rmcp::transport|workspace routing|ps\/mcp|failed to refresh available models|error sending request|connect(ion)? (refused|timed out)|dns/i

/** The one-line diagnosis for a failed smoke run: the network story when the CLI printed one, else the tail. */
function failureHintParts(output) {
  const lines = output.trim().split('\n').map(line => line.trim()).filter(Boolean)
  const network = [...lines].reverse().find(line => NETWORK_NOISE.test(line))
  if (network) {
    const detail = network.slice(0, 160)
    return { kind: 'network', detail, text: `CLI 连不上它自己的后端（网络 / DNS / 代理不通）：${detail}` }
  }
  const tail = lines.slice(-1)[0] ?? ''
  if (!tail) return { kind: 'none', detail: '', text: '' }
  const detail = tail.slice(0, 160)
  return { kind: 'output', detail, text: `：${detail}` }
}
/** Argv that proves this backend can run without touching a repository. Exported so tests pin the shape. */
export function smokeArgs(backend) {
  if (backend === 'claude') return ['-p', SMOKE_PROMPT, '--output-format', 'text']
  if (backend === 'codex') return ['exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only',
    '-c', 'approval_policy="never"', SMOKE_PROMPT]
  return undefined
}

/** Run one CLI to completion with a deadline; capture stdout+stderr and whether it had to be killed. */
function runOnce(command, args, { spawnImpl, env, cwd, timeoutMs }) {
  return new Promise(resolve => {
    let child
    try {
      child = spawnImpl(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ code: null, timedOut: false, output: '', error })
      return
    }
    let output = ''
    let settled = false
    const done = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value) } }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      done({ code: null, timedOut: true, output })
    }, timeoutMs)
    child.stdout?.on('data', chunk => { output += String(chunk) })
    child.stderr?.on('data', chunk => { output += String(chunk) })
    child.on('error', error => done({ code: null, timedOut: false, output, error }))
    child.on('close', code => done({ code: typeof code === 'number' ? code : null, timedOut: false, output }))
  })
}

/** Shape a probe result as the two fields runBackendSmoke consumes, matching cliVersionOf's unreadable semantics. */
function normalizeProbe(probe) {
  if (!probe || typeof probe !== 'object') return { missing: false, version: undefined, executable: undefined }
  const executable = typeof probe.executable === 'string' && probe.executable ? probe.executable : undefined
  if (probe.missing === true) return { missing: true, version: undefined, executable }
  const version = typeof probe.version === 'string' && probe.version.trim() !== '' ? probe.version : undefined
  return { missing: false, version, executable }
}

/**
 * Resolve the CLI version through the injected synchronous probe when given, else the real `cliVersionOf`.
 * An injected probe never falls back to the real one: a throw or missing fields mean "unreadable version".
 */
function probeCliVersion(probeVersion, command) {
  if (probeVersion === undefined) return normalizeProbe(cliVersionOf(command, { cache: false }))
  let probe
  try {
    probe = typeof probeVersion === 'function' ? probeVersion(command) : undefined
  } catch {
    probe = undefined
  }
  return normalizeProbe(probe)
}

/**
 * Probe one CLI backend and, on success, persist the evidence for the version that answered.
 *
 * @param {'claude'|'codex'} backend
 * @param {{ config?: any, stateDir?: string, timeoutMs?: number, spawnImpl?: Function, env?: any, cwd?: string,
 *   probeVersion?: (command: string) => { missing?: boolean, version?: string, executable?: string } }} [options]
 *   `probeVersion` is a synchronous probe over `cliVersionOf`'s result shape. It is only a test seam: when omitted the
 *   real `cliVersionOf(command, { cache: false })` runs; when given, it is the only probe called and a throw or missing
 *   fields are treated as an unreadable version, never falling back to the real probe.
 * @returns {Promise<{ ok: boolean, reason: string, reasonI18n?: { code: string, values?: Record<string, any> },
 *   version?: string, command?: string, summary?: string }>}
 */
export async function runBackendSmoke(backend, { config, stateDir, timeoutMs = SMOKE_TIMEOUT_MS,
  spawnImpl = defaultSpawn, env = process.env, cwd = tmpdir(), probeVersion } = {}) {
  const args = smokeArgs(backend)
  if (!args) return { ok: false, reason: `后端 ${backend} 没有冒烟命令`,
    reasonI18n: { code: 'status.backend.smoke-no-command', values: { backend } } }
  const command = resolveCliCommand(backend, config?.executor?.workers?.[backend]?.command)
  const version = probeCliVersion(probeVersion, command)
  if (version.missing) return { ok: false, reason: `CLI 不在：${version.executable || command}`,
    reasonI18n: { code: 'status.backend.smoke-cli-missing', values: { cli: version.executable || command } } }
  const startedAt = Date.now()
  const isolatedHome = mkdtempSync(join(tmpdir(), 'superagent-smoke-'))
  let run
  try {
    run = await runOnce(command, args, { spawnImpl,
      env: workerEnv(env, { backend, isolatedHome }), cwd, timeoutMs })
  } finally {
    rmSync(isolatedHome, { recursive: true, force: true })
  }
  if (run.timedOut) {
    const seconds = Math.round(timeoutMs / 1000)
    const hint = failureHintParts(run.output)
    return { ok: false, version: version.version,
      reason: `CLI 超过 ${seconds} 秒没有回答${hint.text}`,
      reasonI18n: hint.kind === 'network'
        ? { code: 'status.backend.smoke-timeout-network', values: { seconds, detail: hint.detail } }
        : hint.kind === 'output'
          ? { code: 'status.backend.smoke-timeout-output', values: { seconds, detail: hint.detail } }
          : { code: 'status.backend.smoke-timeout', values: { seconds } } }
  }
  if (run.error) return { ok: false, reason: `CLI 无法启动：${run.error.message}`, version: version.version,
    reasonI18n: { code: 'status.backend.smoke-spawn-failed', values: { detail: run.error.message } } }
  if (run.code !== 0) {
    const hint = failureHintParts(run.output)
    return { ok: false, reason: `CLI 退出码 ${run.code}${hint.text}`, version: version.version,
      reasonI18n: hint.kind === 'network'
        ? { code: 'status.backend.smoke-exit-network', values: { code: run.code, detail: hint.detail } }
        : hint.kind === 'output'
          ? { code: 'status.backend.smoke-exit-output', values: { code: run.code, detail: hint.detail } }
          : { code: 'status.backend.smoke-exit-code', values: { code: run.code } } }
  }
  const summary = run.output.trim().split('\n').slice(-1)[0]?.slice(0, 160) ?? ''
  // A zero exit is the CLI's claim; the answer is the proof the model behind it works.
  if (!/ok/i.test(run.output)) return { ok: false, reason: 'CLI 没有回答约定的 ok', version: version.version,
    reasonI18n: { code: 'status.backend.smoke-no-ok' } }
  const evidence = {
    backend,
    version: version.version,
    verifiedAt: new Date().toISOString(),
    command,
    summary: `${summary} (${Date.now() - startedAt} ms)`,
  }
  if (stateDir) {
    const { recordSmoke } = await import('./backend-capability.js')
    await recordSmoke(stateDir, backend, evidence)
  }
  return { ok: true, reason: `冒烟通过（CLI ${version.version ?? '未知'}）`, version: version.version, command, summary,
    reasonI18n: version.version
      ? { code: 'status.backend.smoke-passed', values: { version: version.version } }
      : { code: 'status.backend.smoke-passed-unknown' } }
}
