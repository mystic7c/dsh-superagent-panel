import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { writeFileSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cliInvocation, cliSystemPrompt, effortArgs, parseClaudeStream, parseCodexStream, resolveCliCommand, runCliWorker, runProcess, workerEnv,
  workerBackendOf } from './worker-cli.js'

/** Minimal child_process substitute: records the invocation and feeds scripted stdout/stderr. */
function fakeSpawn({ code = 0, stdout = '', stderr = '', hang = false, onSpawn } = {}) {
  const calls = []
  const spawn = (command, args, options) => {
    calls.push({ command, args, options })
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    let closed = false
    const close = (exitCode, signal) => { if (closed) return; closed = true; child.emit('close', exitCode, signal) }
    child.kill = () => { close(null, 'SIGTERM'); keepAliveStop?.(); return true }
    // A real child process keeps the event loop alive; a hang fixture has no handles of its own and the worker's
    // timeout timer is unref'd, so without this the loop can drain before the timeout fires.
    const keepAliveStop = hang ? (() => { const timer = setInterval(() => {}, 1_000); return () => clearInterval(timer) })() : undefined
    child.on('close', () => keepAliveStop?.())
    process.nextTick(() => {
      onSpawn?.({ command, args, options })
      child.stdout.end(stdout)
      child.stderr.end(stderr)
      if (!hang) setImmediate(() => close(code, null))
    })
    return child
  }
  return { spawn, calls }
}

test('workerBackendOf falls back to dsh for absent or unknown values', () => {
  assert.equal(workerBackendOf(undefined), 'dsh')
  assert.equal(workerBackendOf({ executor: {} }), 'dsh')
  assert.equal(workerBackendOf({ executor: { workerBackend: 'nope' } }), 'dsh')
  assert.equal(workerBackendOf({ executor: { workerBackend: 'codex' } }), 'codex')
})

test('resolveCliCommand honours the configured path and otherwise picks claude / bundled codex', () => {
  assert.equal(resolveCliCommand('claude', '/custom/claude'), '/custom/claude')
  assert.equal(resolveCliCommand('claude', ''), 'claude')
  assert.match(resolveCliCommand('codex', ''), /codex$/)
})

test('Codex invocation runs non-interactive in the worktree with sandbox and no network', () => {
  const args = cliInvocation('codex', { cwd: '/wt/ticket', systemPrompt: 'BRIEF', task: 'TASK', model: 'gpt-6-astra', lastFile: '/tmp/last' })
  assert.equal(args[0], 'exec')
  assert.ok(args.includes('-C') && args[args.indexOf('-C') + 1] === '/wt/ticket')
  assert.ok(args.includes('--skip-git-repo-check'))
  assert.ok(args.includes('--ephemeral'))
  assert.ok(args.includes('--json'))
  assert.ok(args.includes('-s') && args[args.indexOf('-s') + 1] === 'workspace-write')
  assert.ok(args.includes('approval_policy="never"'))
  assert.ok(args.includes('sandbox_workspace_write.network_access=false'))
  assert.ok(args.includes('-o') && args[args.indexOf('-o') + 1] === '/tmp/last')
  assert.ok(args.includes('-m') && args[args.indexOf('-m') + 1] === 'gpt-6-astra')
  const prompt = args.at(-1)
  assert.match(prompt, /BRIEF/)
  assert.match(prompt, /TASK/)
})

test('Claude invocation hands every turn the CLI untouched and carries the brief as a system append', () => {
  const args = cliInvocation('claude', { cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK', model: 'deepseek-flash[1m]' })
  assert.ok(args.includes('-p') && args[args.indexOf('-p') + 1] === 'TASK')
  assert.ok(args.includes('--output-format') && args[args.indexOf('--output-format') + 1] === 'stream-json')
  assert.ok(args.includes('--verbose'))
  // Every turn is the local Claude Code, not a sandboxed subset of it: no tool allow-list, no deny-list. With `-p`
  // an unapproved tool would be refused rather than prompted, so bypassing permissions is what makes Bash/web/
  // sub-agents usable at all. 1.5.32: the deliverable no longer changes the argv — a verification bot needs the
  // same tools a change bot has, and "may not write" is the executor's judgement, not plan mode's.
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'bypassPermissions')
  assert.ok(!args.includes('--allowedTools'), 'no tool allow-list on any turn')
  assert.ok(!args.includes('--disallowedTools'), 'no deny-list on any turn')
  assert.ok(args.includes('--append-system-prompt') && args[args.indexOf('--append-system-prompt') + 1] === 'BRIEF')
  // A review schema goes to Claude as inline JSON text: --json-schema takes the schema, not a file path.
  const schemaPath = join(tmpdir(), `superagent-claude-schema-${process.pid}.json`)
  writeFileSync(schemaPath, JSON.stringify({ type: 'object' }))
  try {
    const withSchema = cliInvocation('claude', { cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK', schemaFile: schemaPath })
    assert.equal(withSchema[withSchema.indexOf('--json-schema') + 1], '{"type":"object"}')
  } finally { rmSync(schemaPath, { force: true }) }
  assert.ok(args.includes('--model') && args[args.indexOf('--model') + 1] === 'deepseek-flash[1m]')
})

const RESUME_ID = '11111111-2222-3333-4444-555555555555'

test('a resume turn continues one Claude Code conversation instead of starting a new one', () => {
  const args = cliInvocation('claude', { cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK', resume: RESUME_ID })
  assert.equal(args[args.indexOf('--resume') + 1], RESUME_ID)
  // Everything a resumed turn needs stays: the same permission mode, brief and schema support.
  assert.ok(args.includes('--append-system-prompt'))
  // 1.1.15 made a write turn full-strength; resuming must not quietly narrow it back.
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'bypassPermissions')
  // No resume, no flag: a first turn must not be told to continue something that does not exist.
  assert.ok(!cliInvocation('claude', { cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK' }).includes('--resume'))
  assert.ok(!cliInvocation('claude', { cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK', resume: '  ' }).includes('--resume'))
  // A synthetic id is not a session: `--resume` would search session titles and could continue the wrong one.
  for (const value of ['worker-xxxxxxxx', 'sess-1', '11111111-2222-3333-4444']) {
    assert.ok(!cliInvocation('claude', { cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK', resume: value }).includes('--resume'), value)
  }
})

test('runCliWorker passes a resume id straight to the Claude argv', async () => {
  const stdout = JSON.stringify({ type: 'result', session_id: RESUME_ID, result: 'OK' })
  const fake = fakeSpawn({ stdout })
  await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5_000,
    sessionId: 'worker-x', resume: RESUME_ID, spawnImpl: fake.spawn })
  const args = fake.calls[0].args
  assert.equal(args[args.indexOf('--resume') + 1], RESUME_ID)
})

test('the CLI system prompt keeps the brief then the bot role and skills in injection order (§9.5)', () => {
  const sections = [
    { name: 'superagent:worker:skills', order: 170, text: 'SKILLS' },
    { name: 'superagent:worker:bot', order: 160, text: 'ROLE' },
    // An empty section must not leave a blank paragraph behind: the composed prompt is the CLI's system prompt.
    { name: 'superagent:worker:bot', order: 160, text: '' },
  ]
  assert.equal(cliSystemPrompt('BRIEF', sections), 'BRIEF\n\nROLE\n\nSKILLS')
  assert.equal(cliSystemPrompt('BRIEF'), 'BRIEF')
})

test('runCliWorker hands the bot role and skills to the CLI, not only the brief', async () => {
  const stdout = JSON.stringify({ type: 'result', session_id: RESUME_ID, result: 'OK' })
  const fake = fakeSpawn({ stdout })
  await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5_000,
    promptSections: [{ order: 170, text: 'SKILLS' }, { order: 160, text: 'ROLE' }], spawnImpl: fake.spawn })
  const args = fake.calls[0].args
  assert.equal(args[args.indexOf('--append-system-prompt') + 1], 'BRIEF\n\nROLE\n\nSKILLS')
  // Codex takes the same composed text as the head of its single prompt argument.
  const codex = cliInvocation('codex', { cwd: '/wt', task: 'TASK', lastFile: '/tmp/last',
    systemPrompt: cliSystemPrompt('BRIEF', [{ order: 160, text: 'ROLE' }]) })
  assert.match(codex.at(-1), /^BRIEF\n\nROLE\n\n---\n\nTASK$/)
})

test('a streaming CLI turn reports trace entries before it exits', async () => {
  const stdout = [
    JSON.stringify({ type: 'assistant', session_id: 'sess-1', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file: 'a.js' } }] } }),
    JSON.stringify({ type: 'assistant', session_id: 'sess-1', message: { content: [{ type: 'text', text: 'working' }] } }),
    JSON.stringify({ type: 'result', session_id: 'sess-1', result: 'DONE', is_error: false }),
  ].join('\n')
  const fake = fakeSpawn({ stdout })
  const streamed = []
  const result = await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5_000,
    spawnImpl: fake.spawn, onTrace: entry => streamed.push(entry) })
  assert.deepEqual(streamed.map(entry => entry.type), ['tool_call', 'assistant', 'turn_end'])
  assert.equal(streamed[0].name, 'Edit')
  // The live entry has no `at`: the run trace sink stamps it when it stores the entry, so ordering stays truthful.
  assert.equal('at' in streamed[0], false)
  // The full parse is still authoritative for the returned result.
  assert.equal(result.text, 'DONE')
  assert.equal(result.sessionId, 'sess-1')
})

test('a CLI turn reports its Session id from the stream, before the turn ends', async () => {
  const stdout = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-live' }),
    JSON.stringify({ type: 'assistant', session_id: 'sess-live', message: { content: [{ type: 'text', text: 'working' }] } }),
    JSON.stringify({ type: 'result', session_id: 'sess-live', result: 'DONE', is_error: false }),
  ].join('\n')
  const fake = fakeSpawn({ stdout })
  const order = []
  const result = await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5_000,
    spawnImpl: fake.spawn, onSession: id => order.push(`session:${id}`),
    onTrace: entry => order.push(`trace:${entry.type}`) })
  // One call, made while the stream was being read (its line came first), not on the way out with the result.
  assert.deepEqual(order, ['session:sess-live', 'trace:assistant', 'trace:turn_end'])
  assert.equal(result.sessionId, 'sess-live')
})

test('Claude stream parsing keeps the final result, session id and tool names', () => {
  const stdout = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1', tools: ['Bash'] }),
    JSON.stringify({ type: 'assistant', session_id: 'sess-1', message: { content: [
      { type: 'text', text: 'working' }, { type: 'tool_use', name: 'Read', input: {} }, { type: 'tool_use', name: 'Edit', input: {} }] } }),
    JSON.stringify({ type: 'assistant', session_id: 'sess-1', message: { content: [{ type: 'text', text: 'done' }] } }),
    JSON.stringify({ type: 'result', session_id: 'sess-1', result: 'FINAL', is_error: false }),
  ].join('\n')
  const parsed = parseClaudeStream(stdout)
  assert.equal(parsed.sessionId, 'sess-1')
  assert.equal(parsed.text, 'FINAL')
  assert.deepEqual(parsed.toolCalls, ['Read', 'Edit'])
  assert.equal(parsed.isError, false)
})

test('Claude structured output is used when the result event carries no text', () => {
  const stdout = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-3' }),
    JSON.stringify({ type: 'result', session_id: 'sess-3', is_error: false,
      structured_output: { verdict: 'passed', findings: [], evidence: ['gates'] } }),
  ].join('\n')
  const parsed = parseClaudeStream(stdout)
  assert.equal(parsed.text, JSON.stringify({ verdict: 'passed', findings: [], evidence: ['gates'] }))
})

test('Codex stream parsing keeps the final agent message and command/file tools', () => {
  const stdout = [
    JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'ls' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'file_change', changes: [] } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'DONE' } }),
    JSON.stringify({ type: 'turn.completed', usage: {} }),
  ].join('\n')
  const parsed = parseCodexStream(stdout, 'LAST')
  assert.equal(parsed.sessionId, 'thread-1')
  assert.equal(parsed.text, 'DONE')
  assert.deepEqual(parsed.toolCalls, ['bash', 'edit'])
  assert.equal(parseCodexStream('', 'LAST').text, 'LAST')
})

test('runCliWorker returns the Codex final message, tools and session', async () => {
  const stdout = [
    JSON.stringify({ type: 'thread.started', thread_id: 'thread-9' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'pnpm test' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'STREAMED' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 250, cached_input_tokens: 120, output_tokens: 17 } }),
  ].join('\n')
  const fake = fakeSpawn({ stdout, onSpawn: ({ args }) => writeFileSync(args[args.indexOf('-o') + 1], 'FINAL FILE') })
  const result = await runCliWorker({ backend: 'codex', cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5_000, spawnImpl: fake.spawn })
  assert.equal(result.backend, 'codex')
  assert.equal(result.sessionId, 'thread-9')
  assert.equal(result.text, 'STREAMED')
  assert.deepEqual(result.toolCalls, ['bash'])
  assert.equal(result.exitCode, 0)
  assert.equal(result.error, undefined)
  // P1 contract §6.1: a CLI worker has no host tool registry, so its report is always undefined (shape parity).
  assert.equal('report' in result, true)
  assert.equal(result.report, undefined)
  assert.equal(fake.calls[0].command, resolveCliCommand('codex', ''))
  assert.equal(fake.calls[0].options.cwd, '/wt')
  assert.deepEqual(result.usage, { input_tokens: 250, output_tokens: 17, cached_input_tokens: 120, total_tokens: 267 })
  assert.equal(parseCodexStream(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 4 } })).usage, undefined)
})

test('runCliWorker returns the Claude result and session', async () => {
  const stdout = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-2' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write' }] } }),
    JSON.stringify({ type: 'result', session_id: 'sess-2', result: 'OK', is_error: false }),
  ].join('\n')
  const fake = fakeSpawn({ stdout })
  const result = await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5_000, spawnImpl: fake.spawn })
  assert.equal(result.backend, 'claude')
  assert.equal(result.sessionId, 'sess-2')
  assert.equal(result.text, 'OK')
  assert.deepEqual(result.toolCalls, ['Write'])
  assert.equal(result.report, undefined)
})

test('a missing CLI fails with a message naming the command', async () => {
  const spawn = () => { throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }) }
  await assert.rejects(() => runCliWorker({ backend: 'codex', cwd: '/wt', systemPrompt: 'B', task: 'T',
    spawnImpl: spawn }), /CLI not found/)
})

test('a non-zero CLI exit becomes a worker error with stderr tail', async () => {
  const fake = fakeSpawn({ code: 2, stderr: 'permission denied' })
  const result = await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'B', task: 'T',
    timeoutMs: 5_000, spawnImpl: fake.spawn })
  assert.match(result.error, /claude CLI exited with code 2/)
  assert.match(result.error, /permission denied/)
})

test('a worker CLI never inherits the panel tokens', async () => {
  // The worker runs repository code with network access in write mode; the tokens that authorise the panel itself are
  // not part of its job (review H14).
  const env = workerEnv({ PATH: '/usr/bin', HOME: '/home/u', OCTO_TOKEN: 'o', DECISION_TOKEN: 'd',
    GITLAB_TOKEN: 'g', GITHUB_TOKEN: 'h', ANTHROPIC_API_KEY: 'keep' })
  assert.equal(env.OCTO_TOKEN, undefined)
  assert.equal(env.DECISION_TOKEN, undefined)
  assert.equal(env.GITLAB_TOKEN, undefined)
  assert.equal(env.GITHUB_TOKEN, undefined)
  // Inheriting everything else is deliberate: PATH/HOME and the CLI's own credentials live here.
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.HOME, '/home/u')
  assert.equal(env.ANTHROPIC_API_KEY, 'keep')
  // The spawn path uses the scrubbed env, not process.env.
  const fake = fakeSpawn({ stdout: JSON.stringify({ type: 'result', result: 'ok' }) })
  await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'B', task: 'T', timeoutMs: 5_000,
    spawnImpl: fake.spawn })
  assert.equal(fake.calls[0].options.env.OCTO_TOKEN, undefined)
})

test('runProcess keeps the stream tail when the stdout cap is reached', async () => {
  // Claude emits one thinking_tokens event per token; the verdict is the LAST line, so the cap must drop the head.
  const filler = Array.from({ length: 20 }, (_, i) => JSON.stringify({ type: 'system', subtype: 'thinking_tokens', n: i }))
  const verdict = JSON.stringify({ type: 'result', result: '{"verdict":"passed"}', is_error: false })
  const fake = fakeSpawn({ stdout: [...filler, verdict].join('\n') })
  const proc = await runProcess({ command: 'claude', args: [], cwd: '/wt', timeoutMs: 5_000, spawnImpl: fake.spawn, maxStdout: 300 })
  assert.ok(proc.stdout.endsWith(verdict))
  assert.doesNotMatch(proc.stdout, /"n":0\b/)
})

test('a CLI that exits 0 without result text is reported instead of failing JSON parse', async () => {
  const fake = fakeSpawn({ stdout: JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-2' }) })
  const result = await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'B', task: 'T',
    timeoutMs: 5_000, spawnImpl: fake.spawn })
  assert.equal(result.text, '')
  assert.match(result.error, /claude CLI returned no result text/)
})

test('a timed-out CLI is killed and reported as timedOut', async () => {
  const fake = fakeSpawn({ hang: true })
  const proc = await runProcess({ command: 'claude', args: [], cwd: '/wt', timeoutMs: 1, spawnImpl: fake.spawn })
  assert.equal(proc.timedOut, true)
}).timeout?.(5_000)

// ---------------------------------------------------------------------------
// P0 contract §3.5: normalised CLI events for run.trace.
// ---------------------------------------------------------------------------

test('Claude stream parsing produces normalised events (assistant, tool_call, turn_end)', () => {
  const stdout = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' }),
    JSON.stringify({ type: 'assistant', message: { content: [
      { type: 'text', text: 'working' }, { type: 'tool_use', name: 'Read', input: { file_path: '/a' } }] } }),
    JSON.stringify({ type: 'result', session_id: 'sess-1', result: 'FINAL', is_error: false }),
  ].join('\n')
  const parsed = parseClaudeStream(stdout)
  assert.deepEqual(parsed.events.map(event => event.type), ['assistant', 'tool_call', 'turn_end'])
  assert.equal(parsed.events[1].name, 'Read')
  assert.match(parsed.events[1].summary, /file_path/)
  assert.equal(parsed.events.at(-1).summary, 'FINAL')
})

test('Codex stream parsing produces normalised command/file tool events', () => {
  const stdout = [
    JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'pnpm test' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'DONE' } }),
    JSON.stringify({ type: 'turn.completed', usage: {} }),
  ].join('\n')
  const parsed = parseCodexStream(stdout)
  assert.deepEqual(parsed.events.map(event => event.type), ['tool_call', 'assistant', 'turn_end'])
  assert.equal(parsed.events[0].name, 'bash')
  assert.equal(parsed.events[0].summary, 'pnpm test')
  assert.equal(parsed.events[1].summary, 'DONE')
})

test('runCliWorker returns the normalised events alongside the historical fields', async () => {
  const stdout = [
    JSON.stringify({ type: 'thread.started', thread_id: 'thread-9' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'pnpm test' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'STREAMED' } }),
  ].join('\n')
  const fake = fakeSpawn({ stdout, onSpawn: ({ args }) => writeFileSync(args[args.indexOf('-o') + 1], 'FINAL FILE') })
  const result = await runCliWorker({ backend: 'codex', cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5_000, spawnImpl: fake.spawn })
  assert.deepEqual(result.events.map(event => event.type), ['tool_call', 'assistant'])
  assert.ok(result.events.every(event => typeof event.at === 'string'))
  // The historical return fields are untouched.
  assert.equal(result.text, 'STREAMED')
  assert.equal(result.sessionId, 'thread-9')
})

test('a CLI stream without structured events returns events: []', async () => {
  const fake = fakeSpawn({ stdout: 'plain text progress, no json' })
  const result = await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5_000, spawnImpl: fake.spawn })
  assert.deepEqual(result.events, [])
  assert.equal(result.text, '')
})

test('CLI events are capped at 80 and clipped to 300-character summaries', async () => {
  const lines = []
  for (let index = 0; index < 100; index += 1) {
    lines.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `step ${index} ${'y'.repeat(400)}` }] } }))
  }
  const fake = fakeSpawn({ stdout: lines.join('\n') })
  const result = await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5_000, spawnImpl: fake.spawn })
  assert.equal(result.events.length, 80)
  assert.ok(result.events.every(event => (event.summary ?? '').length <= 300))
})

/** AC-03: a stop must reach the CLI's own tool subprocesses, not only the CLI process. */
const shellQuote = value => `'${String(value).replace(/'/g, `'\\''`)}'`

test('an aborted CLI run kills the process group, not only the CLI process', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sa-worker-cli-'))
  const marker = join(dir, 'grandchild-wrote')
  try {
    // The shell starts a node grandchild that would write the marker after the abort; only a group kill reaches it.
    const js = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'late'), 900)`
    const script = `${shellQuote(process.execPath)} -e ${shellQuote(js)} & wait`
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 150)
    const result = await runProcess({ command: '/bin/sh', args: ['-c', script], cwd: dir, timeoutMs: 5_000,
      signal: controller.signal })
    await new Promise(resolve => setTimeout(resolve, 1_200))
    assert.equal(result.aborted, true)
    let wrote = true
    try { await readFile(marker) } catch { wrote = false }
    assert.equal(wrote, false, 'the grandchild survived the stop and kept writing')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a timeout kills the process group too', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sa-worker-cli-'))
  const marker = join(dir, 'grandchild-wrote')
  try {
    // runProcess clamps the timeout to at least one second, so the grandchild must outlive 1s.
    const js = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'late'), 1_800)`
    const script = `${shellQuote(process.execPath)} -e ${shellQuote(js)} & wait`
    const result = await runProcess({ command: '/bin/sh', args: ['-c', script], cwd: dir, timeoutMs: 1_000 })
    await new Promise(resolve => setTimeout(resolve, 1_200))
    assert.equal(result.timedOut, true)
    let wrote = true
    try { await readFile(marker) } catch { wrote = false }
    assert.equal(wrote, false, 'the grandchild survived the timeout and kept writing')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an aborted signal stops a CLI worker before it spawns', async () => {
  const fake = fakeSpawn({})
  const result = await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'B', task: 'T', command: '/bin/true',
    spawnImpl: fake.spawn, signal: AbortSignal.abort() })
  assert.equal(result.error, 'stopped')
  assert.equal(fake.calls.length, 0)
})

test('effortArgs maps the level per backend and passes nothing for auto', () => {
  assert.deepEqual(effortArgs('claude', 'high'), ['--effort', 'high'])
  assert.deepEqual(effortArgs('claude', 'low'), ['--effort', 'low'])
  assert.deepEqual(effortArgs('claude', 'auto'), [])
  assert.deepEqual(effortArgs('claude', undefined), [])
  // Codex effort is not verified yet (P5), so it must not be guessed into the argv.
  assert.deepEqual(effortArgs('codex', 'high'), [])
  assert.deepEqual(effortArgs('dsh', 'high'), [])
})

test('Claude invocation carries the reasoning effort flag next to the brief', () => {
  const args = cliInvocation('claude', { cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK', reasoningEffort: 'medium' })
  assert.ok(args.includes('--effort') && args[args.indexOf('--effort') + 1] === 'medium')
  const auto = cliInvocation('claude', { cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK', reasoningEffort: 'auto' })
  assert.equal(auto.includes('--effort'), false)
})

test('runCliWorker forwards the reasoning effort to the CLI argv', async () => {
  const stdout = JSON.stringify({ type: 'result', session_id: 's', result: 'OK', is_error: false })
  const fake = fakeSpawn({ stdout })
  await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5_000,
    reasoningEffort: 'high', spawnImpl: fake.spawn })
  const args = fake.calls[0].args
  assert.ok(args.includes('--effort') && args[args.indexOf('--effort') + 1] === 'high')
})

test('a CLI worker reports through .superagent/report.jsonl in its worktree (M05)', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'cli-report-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await mkdir(join(cwd, '.superagent'), { recursive: true })
  await writeFile(join(cwd, '.superagent/report.jsonl'),
    `${JSON.stringify({ type: 'progress', text: '已改完合计行', at: '2026-12-08T00:00:00Z' })}\n`
    + `${JSON.stringify({ type: 'artifact', path: 'reports/gate.log' })}\n`, 'utf8')
  const stdout = [JSON.stringify({ type: 'thread.started', thread_id: 'thread-5' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'DONE' } })].join('\n')
  const result = await runCliWorker({ backend: 'codex', cwd, systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5_000, spawnImpl: fakeSpawn({ stdout }).spawn })
  assert.equal(result.report.progress[0].text, '已改完合计行')
  assert.deepEqual(result.report.artifacts, [{ path: 'reports/gate.log', note: undefined, at: result.report.artifacts[0].at }]
    .map(entry => ({ path: entry.path, at: entry.at })))
})
