/** Fixed, read-only model task. No project inputs, arbitrary commands or caller-controlled prompts. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cliQuotaFailure } from '../live/backend-quota.js'
import { parseCodexStream, resolveCliCommand, runProcess, workerEnv } from '../live/worker-cli.js'

export const probeRevision = 'arithmetic-v1'

/** @param {{signal?:AbortSignal, onStarted?:Function, run?:Function, expectedVersion?:string|null}} options */
export async function runModelProbe({ signal, onStarted, run = runProcess, expectedVersion = null }) {
  const cwd = await mkdtemp(join(tmpdir(), 'sa-model-probe-'))
  const command = resolveCliCommand('codex')
  const env = workerEnv()
  let cleanup = true
  try {
    const probe = await run({ command, args: ['--version'], cwd, env, signal, timeoutMs: 10000 })
    if (probe.exitConfirmed === false) return { state: 'unknown', exitConfirmed: false }
    if (signal?.aborted) return { state: 'cancelled', exitConfirmed: true, tokens: 0 }
    const version = /^codex-cli ([0-9][\w.+-]*)$/.exec(probe.stdout.trim())?.[1]
    if (!version || probe.code !== 0) return { state: 'failed', error: 'UNVERIFIED_VERSION', exitConfirmed: true }
    if (expectedVersion && version !== expectedVersion) {
      return { state: 'failed', error: 'BACKEND_VERSION_MISMATCH', version, exitConfirmed: true, tokens: 0 }
    }
    const args = ['exec', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check', '--json',
      '-s', 'read-only', '-c', 'approval_policy="never"', '-c', 'features.multi_agent=false',
      'Do not use tools. Reply with only the decimal result of 6 times 7.']
    let started = false
    const result = await run({ command, args, cwd, env, signal, timeoutMs: 90000, maxStdout: 262144,
      onStdout() { if (!started) { started = true; onStarted?.() } } })
    const parsed = parseCodexStream(result.stdout, '')
    const facts = { version, tokens: parsed.usage?.total_tokens ?? null, exitConfirmed: result.exitConfirmed !== false }
    if (!facts.exitConfirmed) {
      cleanup = false
      return { ...facts, state: 'unknown' }
    }
    if (result.aborted || result.timedOut) return { ...facts, state: result.aborted ? 'cancelled' : 'timeout' }
    if (result.code !== 0 || parsed.isError || parsed.toolCalls.length || parsed.text !== '42') {
      const quota = (result.code !== 0 || parsed.isError) && cliQuotaFailure(result)
      if (quota) return { ...facts, state: 'failed', error: 'backend_quota', quota }
      return { ...facts, state: 'failed', error: 'MODEL_PROBE_FAILED' }
    }
    return { ...facts, state: 'succeeded', answer: parsed.text }
  } finally {
    if (cleanup) await rm(cwd, { recursive: true, force: true })
  }
}
