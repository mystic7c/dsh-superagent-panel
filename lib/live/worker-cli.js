/**
 * External CLI worker backends (Codex CLI / Claude Code CLI). The DSH worker (worker.js) stays the default; these
 * adapters let a ticket run in a local CLI session and return the same shape ({sessionId,text,toolCalls,timedOut,...}).
 *
 * Security posture: the executor still owns git (commit/push/MR) and gates. Codex runs in its `workspace-write` sandbox
 * with network access disabled. Claude runs as the local Claude Code itself — its own tools, settings, MCP servers and
 * model config, with no tool allow-list or deny-list — because a restricted subset is not what delegating to Claude Code
 * means. Both run with the ticket worktree as cwd, never shell-expanded. What a turn may *deliver* is the deliverable
 * contract's question (`checkDeliverable`), never a CLI flag: a report bot that needs a browser is not restricted.
 */
import { cliQuotaFailure } from './backend-quota.js'
import { spawn as defaultSpawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROMPT_ORDERS } from './prompts.js'
import { readWorkerReport } from './worker-tools.js'

export const WORKER_BACKENDS = ['dsh', 'codex', 'claude']

/** Configured backend, or 'dsh' for the historical default and unknown values. */
export function workerBackendOf(config) {
  const backend = config?.executor?.workerBackend
  return WORKER_BACKENDS.includes(backend) ? backend : 'dsh'
}

/** Codex CLI is bundled inside the desktop apps on macOS; prefer those over a PATH lookup. */
const CODEX_APP_CANDIDATES = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  '/Applications/OctoBuddy.app/Contents/Resources/runtime/node/lib/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex',
]

/** Explicit live.json override first, then PATH, then known app bundles (Codex only). */
export function resolveCliCommand(backend, configured) {
  if (typeof configured === 'string' && configured.trim()) return configured.trim()
  if (backend === 'claude') return 'claude'
  return CODEX_APP_CANDIDATES.find(candidate => existsSync(candidate)) ?? 'codex'
}

/**
 * Reasoning-effort argv for one CLI backend (§9.3). `auto`/absent means no flag; Claude Code 2.1.329 supports
 * `--effort low|medium|high`. Codex's equivalent key is not verified yet, so it gets no flag (never a guess).
 */
export function effortArgs(backend, effort) {
  if (typeof effort !== 'string' || !effort || effort === 'auto') return []
  if (backend === 'claude' && ['low', 'medium', 'high'].includes(effort)) return ['--effort', effort]
  return []
}

/**
 * Argv for one non-interactive CLI turn (exported for tests). No flag depends on the deliverable.
 * `resume` continues one existing Claude Code conversation (repair rounds, and the same id an operator can open in a
 * terminal with `claude --resume <id>`); Codex has no verified equivalent, so it gets no resume flag.
 */
/**
 * Whether a Claude Code conversation exists on disk for `sessionId`. `claude --resume <uuid>` fails the whole turn when
 * the conversation is gone, so a caller that wants to continue one asks here first and starts fresh instead.
 */
export function claudeSessionExists(sessionId, home = homedir()) {
  if (typeof sessionId !== 'string' || !CLAUDE_SESSION_ID.test(sessionId.trim())) return false
  const projects = join(home || homedir(), '.claude', 'projects')
  try {
    return readdirSync(projects).some(project => existsSync(join(projects, project, `${sessionId.trim()}.jsonl`)))
  } catch { return false }
}

const CLAUDE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** One CLI's argv for a turn. The tools are the CLI's own, whatever the deliverable: `change`/`report`/`verification`
 *  differ in what the executor accepts at the end, not in what the worker may touch (1.5.32 — plan mode turned a UAT
 *  acceptance run into a dead end instead of protecting anything: Bash was allowed anyway). */
export function cliInvocation(backend, { cwd, systemPrompt, task, model, lastFile, schemaFile, reasoningEffort, resume, assistance = '' }) {
  const effort = effortArgs(backend, reasoningEffort)
  if (backend === 'claude') {
    if (assistance==='inspection') resume=undefined
    const args = ['-p', task,
      '--output-format', 'stream-json',
      '--verbose',
      // Only a UUID is resumed: a run that lost its stream falls back to a synthetic `worker-xxxxxxxx` id, and
      // `--resume` treats an unknown value as a session *title* lookup, which would silently pick someone else's.
      ...CLAUDE_SESSION_ID.test(String(resume ?? '').trim()) ? ['--resume', String(resume).trim()] : [],
      // Every turn runs with the CLI's own tools and its own settings: that is the point of delegating to Claude Code,
      // so nothing is granted piecemeal and nothing is denied. Bypassing permissions is how a non-interactive turn gets
      // Bash/web/sub-agents at all — with `-p` any unapproved tool would otherwise be refused, not prompted.
      // Delivery stays with the executor regardless: the worker is handed a worktree, and commit/push/MR/gates remain
      // its own steps, while `checkDeliverable` decides what the run was allowed to produce.
      ...(assistance ? ['--permission-mode','dontAsk','--tools',['coordinator','inspection'].includes(assistance) ? '' : 'Read,Grep,Glob','--strict-mcp-config']
        : ['--permission-mode', 'bypassPermissions']),
      ...typeof systemPrompt === 'string' && systemPrompt.trim()
        ? ['--append-system-prompt', systemPrompt] : [],
      ...effort]
    // Claude Code enforces the same verdict schema the Codex path already uses; without it a review turn is free text.
    if (schemaFile) args.push('--json-schema', readFileSync(schemaFile, 'utf8'))
    if (model) args.push('--model', model)
    return args
  }
  const prompt = `${systemPrompt}\n\n---\n\n${task}`
  const args = ['exec', '--skip-git-repo-check', '-C', cwd,
    // Always workspace-write: a report/verification turn needs the CLI's tools to do its job, and the worktree stays
    // clean only because the deliverable contract (not a CLI sandbox flag) is what the executor enforces.
    '-s', assistance ? 'read-only' : 'workspace-write',
    '--ephemeral',
    '--json',
    '-o', lastFile,
    '-c', 'approval_policy="never"',
    '-c', 'sandbox_workspace_write.network_access=false']
  if (schemaFile) args.push('--output-schema', schemaFile)
  if (model) args.push('-m', model)
  args.push(...effort)
  args.push(prompt)
  return args
}

/** Credentials the panel itself holds. A worker CLI runs the repository's code and has network access in write mode,
 *  so it must not be able to read the tokens that authorise the panel (review H14). Everything else stays inherited:
 *  PATH/HOME/proxy settings and the CLI's own auth all live there, and stripping them would break real runs. */
const WORKER_ENV_SECRETS = ['OCTO_TOKEN', 'DECISION_TOKEN', 'GITLAB_TOKEN', 'GITHUB_TOKEN']

/**
 * @param {Record<string, string | undefined>} env
 * @param {{ resultDir?: string }} [options]
 */
export function workerEnv(env = process.env, { resultDir } = {}) {
  /** @type {Record<string, string | undefined>} */
  const out = { ...env }
  for (const key of WORKER_ENV_SECRETS) delete out[key]
  // R09：CLI 从这里写报告/附件，目录在工作树之外，写报告不再等于修改候选。
  if (typeof resultDir === 'string' && resultDir) out.SUPERAGENT_RESULT_DIR = resultDir
  return out
}

/** Run one CLI process, bounded by timeoutMs; stdout/stderr are capped so a runaway CLI cannot exhaust memory.
 *  `onStdout` receives each raw chunk before the cap trims it, which is how a live trace follows the stream.
 *  `env` defaults to `workerEnv()` (the inherited environment minus the panel's own tokens). */
export function runProcess({ command, args, cwd, timeoutMs, spawnImpl = defaultSpawn, maxStdout = 8_000_000, signal,
  onStdout, env = /** @type {NodeJS.ProcessEnv | undefined} */ (undefined) }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ code: 130, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: false, aborted: true })
      return
    }
    let child
    try {
      // The CLI starts its own tool processes; run it in its own group so a stop can kill the whole tree (AC-03).
      // Unix-only: Windows has no negative-pid group kill, and detached would open a new console.
      child = spawnImpl(command, args, { cwd, env: env ?? workerEnv(process.env), stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32' })
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT') reject(new Error(`CLI not found: ${command}`))
      else reject(error)
      return
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false
    let timer
    let killTimer
    let hardTimer
    let exitPoll
    // Kill the CLI's process group, not just the direct child: its tool subprocesses write to the worktree too.
    const killTree = (signalName) => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signalName)
        else child.kill(signalName)
      } catch { /* already gone */ }
    }
    const onAbort = () => {
      if (settled) return
      aborted = true
      killTree('SIGTERM')
      killTimer = setTimeout(() => killTree('SIGKILL'), 3_000)
      killTimer.unref?.()
      // Settlement must not depend on 'close': a tool subprocess outside the group can hold the pipes open forever,
      // which would hang the worker invocation and keep the Ticket claim.
      hardTimer = setTimeout(() => finish(130, 'SIGTERM', false), 10_000)
      hardTimer.unref?.()
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    const finish = (code, signalName, exitConfirmed = true) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(hardTimer)
      clearInterval(exitPoll)
      clearTimeout(killTimer)
      signal?.removeEventListener?.('abort', onAbort)
      resolve({ code, signal: signalName, stdout, stderr, timedOut, ...(aborted ? { aborted: true } : {}),
        ...(!exitConfirmed ? { exitConfirmed: false } : {}) })
    }
    const groupExited = () => {
      try { process.kill(-child.pid, 0); return false } catch (error) { return error?.code === 'ESRCH' }
    }
    const onClose = (code, signalName) => {
      if (settled) return
      if ((!aborted && !timedOut) || process.platform === 'win32' || !child.pid || groupExited()) {
        finish(code, signalName)
        return
      }
      // Closing the CLI is not yet proof that its tool processes have left the worktree.
      exitPoll = setInterval(() => { if (groupExited()) finish(code, signalName) }, 50)
    }
    // Keep the TAIL when the cap is hit: Claude's stream-json emits one `thinking_tokens` event per token (hundreds of
    // bytes each), so a long review can cross the cap, and the `result` line holding the verdict is the very last one.
    child.stdout?.on('data', chunk => {
      const text = String(chunk)
      stdout += text
      if (stdout.length > maxStdout) stdout = stdout.slice(-maxStdout)
      // A throwing observer must not take the process down: the run continues, the trace just misses one entry.
      if (typeof onStdout === 'function') { try { onStdout(text) } catch { /* observer is best effort */ } }
    })
    child.stderr?.on('data', chunk => { if (stderr.length < 200_000) stderr += String(chunk) })
    child.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      clearTimeout(hardTimer)
      clearInterval(exitPoll)
      signal?.removeEventListener?.('abort', onAbort)
      if (/** @type {any} */ (error)?.code === 'ENOENT') reject(new Error(`CLI not found: ${command}`))
      else reject(error)
    })
    child.on('close', onClose)
    timer = setTimeout(() => {
      timedOut = true
      killTree('SIGTERM')
      killTimer = setTimeout(() => killTree('SIGKILL'), 3_000)
      killTimer?.unref?.()
      hardTimer = setTimeout(() => finish(124, 'SIGKILL', false), 10_000)
      hardTimer?.unref?.()
    }, Math.max(1_000, timeoutMs ?? 1_500_000))
    timer.unref?.()
  })
}

// ---------------------------------------------------------------------------
// Normalised worker events (P0 contract §1.1/§3.5): the CLI streams are parsed into {type,name,summary,state} entries,
// bounded at 80 and clipped to 300-character summaries, so the executor can store them as run.trace.
// ---------------------------------------------------------------------------

const TRACE_LIMIT = 80
const TRACE_SUMMARY_LIMIT = 300

const jsonOf = (value) => { try { return JSON.stringify(value) ?? '' } catch { return String(value) } }

const clipSummary = (value) => {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : jsonOf(value)
  return text.length > TRACE_SUMMARY_LIMIT ? `${text.slice(0, TRACE_SUMMARY_LIMIT - 1)}…` : text
}

/** Keep only the newest entries while parsing, so a long stream cannot grow the event list without limit. */
function pushEvent(events, event) {
  events.push(event)
  if (events.length > TRACE_LIMIT) events.splice(0, events.length - TRACE_LIMIT)
}

/** Add the contract `at` timestamp and clip summaries; no structured events means an empty trace. */
function traceEvents(events) {
  return (Array.isArray(events) ? events : []).slice(-TRACE_LIMIT).map(event => ({
    type: event.type,
    at: new Date().toISOString(),
    ...event.name === undefined || event.name === null || event.name === '' ? {} : { name: String(event.name) },
    ...event.summary === undefined || event.summary === null || event.summary === '' ? {} : { summary: clipSummary(event.summary) },
    ...event.state === undefined || event.state === null || event.state === '' ? {} : { state: String(event.state) },
  }))
}

/** Last structured final message from a Claude Code `--output-format stream-json` stream. */
/**
 * A CLI worker's report file: the executor hands it a per-Run result directory **outside** the worktree (R09), so the
 * report channel never turns into a candidate change. Without one we fall back to the legacy worktree path.
 */
function cliReportOf(cwd, resultDir) {
  const base = typeof resultDir === 'string' && resultDir ? resultDir : cwd
  if (typeof base !== 'string' || !base) return undefined
  const file = join(base, '.superagent', 'report.jsonl')
  try { if (!existsSync(file)) return undefined } catch { return undefined }
  const report = readWorkerReport(file)
  const empty = !report.progress?.length && !report.artifacts?.length && !report.verify?.length && !report.question
  return empty ? undefined : report
}

/** Normalise a Claude `result` event's usage; malformed reports stay absent instead of inventing zeroes. */
function normalizedClaudeUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const { input_tokens, output_tokens, cache_read_input_tokens } = raw
  if (![input_tokens, output_tokens].every(value => Number.isSafeInteger(value) && value >= 0)) return undefined
  const total_tokens = input_tokens + output_tokens
  if (!Number.isSafeInteger(total_tokens)) return undefined
  const hasCache = Number.isSafeInteger(cache_read_input_tokens) && cache_read_input_tokens >= 0
  return {
    input_tokens,
    output_tokens,
    total_tokens,
    ...(hasCache ? { cached_input_tokens: cache_read_input_tokens } : {}),
  }
}


export function parseClaudeStream(stdout) {
  let sessionId
  let text = ''
  let result
  let usage
  const toolCalls = []
  const events = []
  for (const line of String(stdout ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let event
    try { event = JSON.parse(trimmed) } catch { continue }
    if (event.session_id) sessionId = event.session_id
    if (event.type === 'assistant' && event.message?.content) {
      for (const block of Array.isArray(event.message.content) ? event.message.content : []) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          const value = block.text.trim()
          text = block.text.trim()
          if (value) pushEvent(events, { type: 'assistant', summary: value })
        }
        if (block?.type === 'tool_use' && typeof block.name === 'string') {
          if (!toolCalls.includes(block.name)) toolCalls.push(block.name)
          pushEvent(events, { type: 'tool_call', name: block.name,
            summary: typeof block.input === 'string' ? block.input : jsonOf(block.input) })
        }
      }
    }
    if (event.type === 'result') {
      result = event
      // The last result event is authoritative: an invalid or missing report drops any earlier usage.
      usage = normalizedClaudeUsage(event.usage)
      if (event.structured_output?.action && !event.is_error) text = JSON.stringify(event.structured_output)
      else if (typeof event.result === 'string' && event.result.trim()) text = event.result.trim()
      // Structured output (`--json-schema`) carries the verdict object even when `result` is absent.
      else if (event.structured_output && typeof event.structured_output === 'object') text = JSON.stringify(event.structured_output)
      pushEvent(events, event.is_error === true
        ? { type: 'error', summary: event.result || 'claude CLI reported an error' }
        : { type: 'turn_end', summary: event.result || 'turn completed', state: 'completed' })
    }
  }
  return { sessionId, text, toolCalls, isError: result?.is_error === true, result, events,
    ...(usage ? { usage } : {}) }
}

/** Last structured message/tool list from a Codex `exec --json` stream (the -o file is the final fallback). */
export function parseCodexStream(stdout, lastMessage) {
  let sessionId
  let text = ''
  let isError = false
  let usage
  const toolCalls = []
  const events = []
  for (const line of String(stdout ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let event
    try { event = JSON.parse(trimmed) } catch { continue }
    if (event.type === 'thread.started' && event.thread_id) sessionId = event.thread_id
    if (event.type === 'turn.failed' || event.type === 'error') {
      isError = true
      pushEvent(events, { type: 'error', summary: event.message ?? event.error?.message ?? 'codex turn failed' })
    }
    if (event.type === 'turn.completed') {
      const { input_tokens, output_tokens, cached_input_tokens } = event.usage ?? {}
      if ([input_tokens, output_tokens].every(value => Number.isSafeInteger(value) && value >= 0)
        && Number.isSafeInteger(input_tokens + output_tokens)) {
        // Cached input is already part of input_tokens.
        const hasCacheCount = Number.isSafeInteger(cached_input_tokens) && cached_input_tokens >= 0 && cached_input_tokens <= input_tokens
        usage = { input_tokens, output_tokens, total_tokens: input_tokens + output_tokens,
          ...(hasCacheCount ? { cached_input_tokens } : {}) }
      }
      pushEvent(events, { type: 'turn_end', summary: 'turn completed', state: 'completed' })
    }
    const item = event.item
    if (!item || event.type !== 'item.completed') continue
    if (item.type === 'agent_message' && typeof item.text === 'string') {
      text = item.text.trim()
      if (text) pushEvent(events, { type: 'assistant', summary: text })
    }
    if (item.type === 'command_execution' && !toolCalls.includes('bash')) toolCalls.push('bash')
    if (item.type === 'file_change' && !toolCalls.includes('edit')) toolCalls.push('edit')
    if (item.type === 'mcp_tool_call' && typeof item.tool === 'string' && !toolCalls.includes(item.tool)) toolCalls.push(item.tool)
    if (item.type === 'command_execution') {
      pushEvent(events, { type: 'tool_call', name: 'bash', summary: item.command ?? item.command_line ?? '' })
    } else if (item.type === 'file_change') {
      pushEvent(events, { type: 'tool_call', name: 'edit', summary: jsonOf(item.changes ?? '') })
    } else if (item.type === 'mcp_tool_call' && typeof item.tool === 'string') {
      pushEvent(events, { type: 'tool_call', name: item.tool, summary: jsonOf(item.arguments ?? item.result ?? '') })
    }
  }
  if (!text && typeof lastMessage === 'string') {
    text = lastMessage.trim()
    if (text) pushEvent(events, { type: 'assistant', summary: text })
  }
  return { sessionId, text, toolCalls, isError, events, ...(usage ? { usage } : {}) }
}

/** One line of a CLI stream → the trace entries it carries and the Session id it names (when it names one). The final
 *  parse re-reads the whole stream; this only lets the run view show progress while the CLI is still working. */
function parseStreamLine(backend, line) {
  const trimmed = String(line ?? '').trim()
  if (!trimmed.startsWith('{')) return { events: [], sessionId: undefined }
  const parsed = backend === 'codex' ? parseCodexStream(trimmed) : parseClaudeStream(trimmed)
  // `at` is stamped by the run trace sink at the moment it stores the entry, so a streamed entry carries none.
  return { events: traceEvents(parsed.events).map(({ at, ...entry }) => entry), sessionId: parsed.sessionId }
}

/** The trace entries one stream line carries. */
export function streamedEvents(backend, line) {
  return parseStreamLine(backend, line).events
}

/**
 * Compose the system prompt a CLI backend receives: the executor brief (order 100), then the bot-contributed sections
 * in the same documented order the in-process worker injects them (§9.5). A CLI must not silently lose the Bot's
 * `prompt.role` / `skills` just because its backend is external; empty fields contribute nothing.
 * @param {string} [brief]
 * @param {Array<{name?:string, order?:number, text?:string}>} [promptSections]
 * @returns {string}
 */
export function cliSystemPrompt(brief, promptSections = []) {
  return [{ order: PROMPT_ORDERS.brief, text: brief },
    ...(Array.isArray(promptSections) ? promptSections : [])]
    .filter(section => section && section.text)
    // The injection order is part of the contract, so sort instead of trusting the caller's array order.
    .sort((left, right) => (left.order ?? 0) - (right.order ?? 0))
    .map(section => section.text)
    .join('\n\n')
}

/** Run one ticket turn in a local CLI. Resolves the same worker shape the DSH worker returns.
 *  `resultDir` is the executor-allocated, worktree-external directory the CLI writes its report into (R09). */
export async function runCliWorker({ backend, cwd, systemPrompt, task, model, reasoningEffort, command, timeoutMs = 1_500_000,
  resultDir = /** @type {string|undefined} */ (undefined), env = /** @type {NodeJS.ProcessEnv|undefined} */ (undefined),
  sessionId, resume, assistance = '', outputSchema, promptSections = [], log = /** @type {(line: string) => void} */ (() => {}),
  spawnImpl = defaultSpawn, signal, onTrace, onSession = /** @type {((sessionId: string) => void)|undefined} */ (undefined) }) {
  if (!WORKER_BACKENDS.includes(backend) || backend === 'dsh') throw new Error(`unsupported CLI worker backend: ${backend}`)
  const cli = resolveCliCommand(backend, command)
  const modelName = typeof model === 'string' ? model.trim() : ''
  const tempDir = mkdtempSync(join(tmpdir(), 'superagent-worker-'))
  const lastFile = join(tempDir, 'last-message.txt')
  const schemaFile = outputSchema ? join(tempDir, 'schema.json') : undefined
  if (schemaFile) writeFileSync(schemaFile, JSON.stringify(outputSchema))
  const args = cliInvocation(backend, { cwd, systemPrompt: cliSystemPrompt(systemPrompt, promptSections), task,
    model: modelName, lastFile, schemaFile, reasoningEffort, resume, assistance })
  // Live trace: hand each completed JSON line to the caller while the process runs, so a CLI turn is not a black box
  // until it exits. The authoritative event list still comes from the full parse below.
  let pending = ''
  const emit = entry => { if (typeof onTrace === 'function') { try { onTrace(entry) } catch { /* trace is best effort */ } } }
  // The CLI names its conversation on the first stream event, not on exit: report it as soon as the stream says so, or
  // the panel cannot open the conversation until the turn is already over.
  let seenSession = typeof sessionId === 'string' && sessionId ? sessionId : undefined
  const learn = id => {
    if (typeof id !== 'string' || !id || id === seenSession) return
    seenSession = id
    if (typeof onSession === 'function') { try { onSession(id) } catch { /* same: best effort */ } }
  }
  const onStdout = chunk => {
    pending += chunk
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) {
      const parsed = parseStreamLine(backend, line)
      learn(parsed.sessionId)
      for (const event of parsed.events) emit(event)
    }
  }
  try {
    log(`worker-cli: ${backend}${resume ? ` resume ${resume}` : ''} ${cli} (${args.length} args)`)
    // R09: the result directory (outside the worktree) is where the CLI drops its report; the backend never writes it
    // into the candidate tree.
    const proc = await runProcess({ command: cli, args, cwd, timeoutMs, spawnImpl, signal, onStdout,
      env: assistance==='inspection' ? inspectionEnv(env??process.env,tempDir) : env ?? workerEnv(process.env, { resultDir }) })
    // A CLI that exits without a trailing newline leaves its last event (usually the `result`) in the buffer.
    for (const line of pending.split('\n')) {
      const tail = parseStreamLine(backend, line)
      learn(tail.sessionId)
      for (const event of tail.events) emit(event)
    }
    pending = ''
    let lastMessage = ''
    if (backend === 'codex') {
      try { lastMessage = readFileSync(lastFile, 'utf8') } catch { /* no -o file on a failed turn */ }
    }
    const parsed = backend === 'codex' ? parseCodexStream(proc.stdout, lastMessage) : parseClaudeStream(proc.stdout)
    const error = proc.aborted ? 'stopped'
      : proc.timedOut ? undefined
        : proc.code === 0 ? (parsed.isError ? `${backend} CLI reported an error: ${parsed.text || 'unknown error'}`
          : parsed.text ? undefined
            // A silent empty answer is a CLI/stream problem, not a verdict: say so instead of letting JSON.parse say it.
            : `${backend} CLI returned no result text (stdout ${proc.stdout.length} bytes): ${String(proc.stderr).trim().slice(-300) || String(proc.stdout).trim().slice(-300) || 'empty stream'}`)
          : `${backend} CLI exited with code ${proc.code}: ${String(proc.stderr).trim().slice(-600) || String(proc.stdout).trim().slice(-600)}`
    const quota = error ? cliQuotaFailure(proc) : null
    return { ...(quota ? { quota } : {}), sessionId: parsed.sessionId ?? sessionId ?? `worker-${randomUUID().slice(0, 8)}`,
      text: parsed.text ?? '', toolCalls: parsed.toolCalls ?? [], reason: { backend, exitCode: proc.code },
      timedOut: proc.timedOut, backend, exitCode: proc.code, error, events: traceEvents(parsed.events),
      ...('usage' in parsed ? { usage: parsed.usage } : {}),
      ...(proc.exitConfirmed === false ? { exitConfirmed: false } : {}),
      // M05: a CLI worker has no host tool registry, so it reports the same four event kinds through a file in the
      // worktree (`.superagent/report.jsonl`). Absent file = no report, which keeps the shape identical to DSH.
      report: cliReportOf(cwd, resultDir) }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export function inspectionEnv(source,home) {
  return {PATH:source.PATH,LANG:source.LANG,HOME:home,TMPDIR:home}
}
