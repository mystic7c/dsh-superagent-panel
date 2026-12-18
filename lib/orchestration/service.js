/** Local, single-owner A0 control. No network listener or arbitrary command input. */
import { createHash } from 'node:crypto'
import { probeRevision, runModelProbe } from './model-probe.js'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { KernelReceipts } from './receipts.js'
import { commandFailure } from './request.js'
import { resolveCliCommand } from '../live/worker-cli.js'

const packageRoot = fileURLToPath(new URL('../../', import.meta.url))
/** @type {Map<string, () => [string, string[]]>} */
const tasks = new Map([
  ['check-panel', () => [process.execPath, ['--check', 'index.js']]],
  ['codex-version', () => [resolveCliCommand('codex'), ['--version']]],
])

// Resolve only on close, not on a signal request. Never persist stderr, environment or arbitrary CLI output.
async function execute(task, signal) {
  const [file, args] = tasks.get(task)()
  if (signal?.aborted) return { state: 'cancelled' }
  return new Promise(resolve => {
    const child = spawn(file, args, { cwd: packageRoot, stdio: ['ignore', 'pipe', 'ignore'] })
    let output = '', failure, requested
    const stop = () => {
      if (child.kill('SIGKILL')) requested = signal?.aborted ? 'cancelled' : 'timeout'
    }
    const deadline = setTimeout(stop, 15000)
    signal?.addEventListener('abort', stop, { once: true })
    child.stdout?.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(0, 256) })
    child.once('error', error => { failure = 'code' in error ? String(error.code) : 'SPAWN_ERROR' })
    child.once('close', (code, exitSignal) => {
      clearTimeout(deadline)
      signal?.removeEventListener('abort', stop)
      if (failure) return resolve({ state: 'failed', error: failure })
      if (exitSignal) return resolve({ state: requested ?? 'failed', signal: exitSignal })
      if (code !== 0) return resolve({ state: 'failed', code })
      if (task === 'codex-version') {
        const version = /^codex-cli ([0-9][\w.+-]*)$/.exec(output.trim())?.[1]
        return resolve(version ? { state: 'succeeded', version } : { state: 'failed', error: 'UNVERIFIED_VERSION' })
      }
      resolve({ state: 'succeeded', version: process.version })
    })
  })
}

export class KernelControl {
  #receipts
  #principal
  #store
  #model
  constructor(store, { model = runModelProbe } = {}) {
    this.#model = model
    if (store.metadata().mode !== 'independent') throw commandFailure('KERNEL_MODE_MISMATCH', '仅支持独立模式')
    this.#store = store
    this.#receipts = new KernelReceipts(store)
    this.#principal = 'local:' + (process.getuid?.() ?? 'owner')
  }

  #key(requestId, phase) {
    const context = { principalId: this.#principal, scope: 'local-control.' + phase }
    return { context, requestId, authorize: key => key.principalId === this.#principal && key.scope === context.scope }
  }

  show(requestId) {
    const claim = this.#receipts.read(this.#key(requestId, 'claim'))
    if (!claim) throw commandFailure('KERNEL_NOT_FOUND', '未找到请求')
    const finish = this.#receipts.read(this.#key(requestId, 'finish'))
    if (finish && finish.result.claim !== claim.eventSeq) throw commandFailure('KERNEL_RECEIPT_CORRUPT', '运行回执与预留不匹配')
    return { requestId, ...claim.result, ownerEpoch: claim.result.ownerEpoch, startedAt: claim.createdAt,
      ...(finish ? { ...finish.result, finishedAt: finish.createdAt } : { state: 'unknown' }) }
  }

  /** @param {{signal?: AbortSignal, onStarted?:Function}} [options] */
  async resume(previousRunId, options = {}) {
    const parent = this.show(previousRunId)
    if (parent.task !== 'codex-probe' || parent.revision !== probeRevision || !parent.exitConfirmed
      || !['cancelled', 'timeout'].includes(parent.state)) {
      throw commandFailure('KERNEL_RESUME_BLOCKED', '只允许恢复已确认退出且被中断的同版本模型任务')
    }
    // One successor per interrupted run, including when the client lost its first response.
    const next = 'resume-' + createHash('sha256').update(JSON.stringify([previousRunId, parent.claim])).digest('hex')
    return this.#execute(next, parent.task, options, { previousRunId, previousClaim: parent.claim })
  }

  /** @param {{signal?: AbortSignal, onStarted?:Function}} [options] */
  async run(requestId, task, options = {}) {
    if (String(requestId).startsWith('resume-')) throw commandFailure('KERNEL_REQUEST_INVALID', '恢复请求键由控制器生成')
    return this.#execute(requestId, task, options, {})
  }

  async #execute(requestId, task, options, lineage) {
    const model = task === 'codex-probe'
    if (!model && !tasks.has(task)) throw commandFailure('KERNEL_COMMAND_INVALID', '只允许 check-panel、codex-version 或 codex-probe')
    const command = model ? { task, revision: probeRevision, ...lineage } : { task }
    // The claim commits before spawning. A crash between transactions must never trigger a blind retry.
    let fresh = false
    const claim = this.#receipts.apply({ ...this.#key(requestId, 'claim'), command,
      perform: () => {
        fresh = true
        return { ...command, ownerEpoch: this.#store.metadata().ownerEpoch }
      } })
    if (!fresh) return this.show(requestId)
    let outcome
    try {
      outcome = model ? await this.#model(options) : await execute(task, options.signal)
      if (model && outcome.exitConfirmed !== true) outcome = { ...outcome, state: 'unknown' }
    } catch {
      outcome = { state: 'unknown', error: 'KERNEL_EXIT_UNCONFIRMED', exitConfirmed: false }
    }
    this.#receipts.apply({ ...this.#key(requestId, 'finish'), command: { claim: claim.eventSeq, task },
      perform: () => ({ ...outcome, claim: claim.eventSeq }) })
    return this.show(requestId)
  }
}
