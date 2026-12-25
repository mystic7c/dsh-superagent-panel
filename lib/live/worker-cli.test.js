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

test('CLI read-only turns stop when workspace-bounded reads cannot be enforced', async () => {
  for (const backend of ['claude', 'codex']) {
    await assert.rejects(runCliWorker({ backend, cwd: '/tmp', systemPrompt: 'read', task: 'inspect',
      assistance: 'specialist' }), { code: 'worker-read-scope-unavailable' })
  }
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

test('Claude invocation limits tools to workspace editing and carries the brief as a system append', () => {
  const args = cliInvocation('claude', { cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK', model: 'deepseek-flash[1m]' })
  assert.ok(args.includes('-p') && args[args.indexOf('-p') + 1] === 'TASK')
  assert.ok(args.includes('--output-format') && args[args.indexOf('--output-format') + 1] === 'stream-json')
  assert.ok(args.includes('--verbose'))
  assert.equal(args[args.indexOf('--tools')+1],'Read,Grep,Glob,Edit,Write')
  assert.ok(args.includes('--strict-mcp-config'))
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits')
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
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits')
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

test('AC-WF-CLAUDE-USAGE-01：Claude result usage 归一化并附带可选缓存', () => {
  const line = event => JSON.stringify(event)
  const parsed = parseClaudeStream([
    line({ type: 'assistant', session_id: 'sess-u', message: { content: [{ type: 'text', text: 'working' }] } }),
    line({ type: 'result', session_id: 'sess-u', result: 'DONE', is_error: false,
      usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 80 } }),
  ].join('\n'))
  assert.deepEqual(parsed.usage, { input_tokens: 120, output_tokens: 30, total_tokens: 150, cached_input_tokens: 80 })
  assert.equal(parsed.usage.total_tokens, 150, '缓存不计入 total_tokens')
  // Optional cache: retained only when it is a non-negative safe integer, independent of input_tokens.
  const noCache = parseClaudeStream(line({ type: 'result', result: 'DONE',
    usage: { input_tokens: 10, output_tokens: 5 } }))
  assert.deepEqual(noCache.usage, { input_tokens: 10, output_tokens: 5, total_tokens: 15 })
  assert.equal('cached_input_tokens' in noCache.usage, false)
  const largeCache = parseClaudeStream(line({ type: 'result', result: 'DONE',
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 99 } }))
  assert.deepEqual(largeCache.usage, { input_tokens: 10, output_tokens: 5, total_tokens: 15, cached_input_tokens: 99 })
  for (const cache of [undefined, null, -1, '80', 1.5]) {
    const raw = { input_tokens: 10, output_tokens: 5, ...(cache === undefined ? {} : { cache_read_input_tokens: cache }) }
    const result = parseClaudeStream(line({ type: 'result', result: 'DONE', usage: raw }))
    assert.equal('cached_input_tokens' in result.usage, false, `cache=${JSON.stringify(cache)} 省略`)
  }
})

test('AC-WF-CLAUDE-USAGE-01：最后一条 result 为准，非法或缺失不臆造也不回退', () => {
  const result = usage => JSON.stringify({ type: 'result', result: 'DONE', ...(usage === undefined ? {} : { usage }) })
  const overwritten = parseClaudeStream([
    result({ input_tokens: 1, output_tokens: 2 }),
    result({ input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5 }),
  ].join('\n'))
  assert.deepEqual(overwritten.usage, { input_tokens: 10, output_tokens: 20, total_tokens: 30, cached_input_tokens: 5 })
  const lastMissing = parseClaudeStream([result({ input_tokens: 1, output_tokens: 2 }),
    JSON.stringify({ type: 'result', result: 'DONE' })].join('\n'))
  assert.equal('usage' in lastMissing, false)
  const lastInvalid = parseClaudeStream([result({ input_tokens: 1, output_tokens: 2 }),
    result({ input_tokens: -1, output_tokens: 2 })].join('\n'))
  assert.equal('usage' in lastInvalid, false)
  for (const usage of [
    undefined,
    null,
    'usage',
    {},
    { input_tokens: 10 },
    { output_tokens: 5 },
    { input_tokens: -1, output_tokens: 5 },
    { input_tokens: 10, output_tokens: -1 },
    { input_tokens: '10', output_tokens: 5 },
    { input_tokens: 10, output_tokens: null },
    { input_tokens: 1.5, output_tokens: 5 },
    { input_tokens: 10, output_tokens: 2.5 },
    { input_tokens: Number.MAX_SAFE_INTEGER + 1, output_tokens: 0 },
    { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 },
  ]) {
    const parsed = parseClaudeStream(result(usage))
    assert.equal('usage' in parsed, false, `invalid usage ${JSON.stringify(usage)}`)
  }
})

test('AC-WF-CLAUDE-USAGE-01：用量提取不改变 Claude 流的既有字段', () => {
  const stdout = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-r' }),
    JSON.stringify({ type: 'assistant', message: { content: [
      { type: 'text', text: 'working' }, { type: 'tool_use', name: 'Read', input: { file_path: '/a' } }] } }),
    JSON.stringify({ type: 'result', session_id: 'sess-r', result: 'FINAL', is_error: true,
      usage: { input_tokens: 7, output_tokens: 3 } }),
  ].join('\n')
  const parsed = parseClaudeStream(stdout)
  assert.equal(parsed.sessionId, 'sess-r')
  assert.equal(parsed.text, 'FINAL')
  assert.deepEqual(parsed.toolCalls, ['Read'])
  assert.equal(parsed.isError, true)
  assert.equal(parsed.result.type, 'result')
  assert.deepEqual(parsed.events.map(event => event.type), ['assistant', 'tool_call', 'error'])
  const structured = parseClaudeStream(JSON.stringify({ type: 'result', is_error: false,
    structured_output: { verdict: 'passed' }, usage: { input_tokens: 2, output_tokens: 1 } }))
  assert.equal(structured.text, JSON.stringify({ verdict: 'passed' }))
  assert.deepEqual(structured.usage, { input_tokens: 2, output_tokens: 1, total_tokens: 3 })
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

test('AC-WF-CLAUDE-USAGE-02：Claude CLI worker 顶层透传归一化用量', async () => {
  const stdout = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-usage' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write' }] } }),
    JSON.stringify({ type: 'result', session_id: 'sess-usage', result: 'OK', is_error: false,
      usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 80 } }),
  ].join('\n')
  const fake = fakeSpawn({ stdout })
  const result = await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5_000, spawnImpl: fake.spawn })
  assert.deepEqual(result.usage, parseClaudeStream(stdout).usage)
  assert.deepEqual(result.usage, { input_tokens: 120, output_tokens: 30, total_tokens: 150, cached_input_tokens: 80 })
  assert.equal(result.backend, 'claude')
  assert.equal(result.sessionId, 'sess-usage')
  assert.equal(result.text, 'OK')
  assert.deepEqual(result.toolCalls, ['Write'])
  assert.equal(result.error, undefined)
  assert.equal(result.exitCode, 0)
  assert.equal(result.timedOut, false)
  assert.equal(result.report, undefined)
  assert.deepEqual(result.events.map(event => event.type), ['tool_call', 'turn_end'])
})

test('AC-WF-CLAUDE-USAGE-02：缺失或非法 usage 时结果不含 usage 键且不写 0', async () => {
  for (const usage of [undefined, { input_tokens: 10 }, { input_tokens: -1, output_tokens: 5 }, { input_tokens: '10', output_tokens: 5 }]) {
    const stdout = [
      JSON.stringify({ type: 'result', session_id: 'sess-none', result: 'OK', is_error: false,
        ...(usage === undefined ? {} : { usage }) }),
    ].join('\n')
    const fake = fakeSpawn({ stdout })
    const result = await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'BRIEF', task: 'TASK',
      timeoutMs: 5_000, spawnImpl: fake.spawn })
    assert.equal('usage' in result, false, `usage=${JSON.stringify(usage)}`)
    assert.equal(result.text, 'OK')
    assert.equal(result.sessionId, 'sess-none')
    assert.equal(result.error, undefined)
    assert.equal(result.exitCode, 0)
  }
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
    GITLAB_TOKEN: 'g', GITHUB_TOKEN: 'h', ANTHROPIC_API_KEY: 'keep', DATABASE_URL:'hidden', OPENAI_API_KEY:'other',NODE_OPTIONS:'injected' },{backend:'claude'})
  assert.equal(env.OCTO_TOKEN, undefined)
  assert.equal(env.DECISION_TOKEN, undefined)
  assert.equal(env.GITLAB_TOKEN, undefined)
  assert.equal(env.GITHUB_TOKEN, undefined)
  assert.equal(env.DATABASE_URL,undefined)
  assert.equal(env.OPENAI_API_KEY,undefined)
  assert.equal(env.NODE_OPTIONS,undefined)
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.HOME, undefined)
  assert.equal(env.ANTHROPIC_API_KEY, 'keep')
  // The spawn path uses the scrubbed env, not process.env.
  const fake = fakeSpawn({ stdout: JSON.stringify({ type: 'result', result: 'ok' }) })
  await runCliWorker({ backend: 'claude', cwd: '/wt', systemPrompt: 'B', task: 'T', timeoutMs: 5_000,
    spawnImpl: fake.spawn })
  assert.equal(fake.calls[0].options.env.OCTO_TOKEN, undefined)
  assert.notEqual(fake.calls[0].options.env.HOME, '/home/u')
  assert.match(fake.calls[0].options.env.HOME, /superagent-worker-.*home-/)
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

test('Claude and Codex quota envelopes are distinct from successful replies quoting the same error', async () => {
  const invoke = (backend, stdout, code) => runCliWorker({ backend, cwd: '/wt', systemPrompt: 'brief', task: 'task',
    timeoutMs: 5000, spawnImpl: fakeSpawn({ stdout: JSON.stringify(stdout) + '\n', code }).spawn })
  const claude = await invoke('claude', { type: 'result', is_error: true, result: "You've hit your limit · resets 4pm" }, 1)
  assert.deepEqual(claude.quota, { resetAt: null })
  const codex = await invoke('codex', { type: 'turn.failed', error: { message: 'usage_limit_reached' } }, 1)
  assert.deepEqual(codex.quota, { resetAt: null })
  const success = await invoke('claude', { type: 'result', is_error: false, result: 'insufficient_quota' }, 0)
  assert.equal(success.quota, undefined)
})

test('Claude structured assistance decision wins over the surrounding delivery text',async()=>{
  const {actionSchema,agentAction}=await import('./agent-action.js')
  const decision={action:'request_specialist',reason:'missing proof',problem:'race',attempted:['read'],
    expectedOutput:'line',requiredRoles:['role-builtin-investigator'],report:''}
  const fake=fakeSpawn({stdout:JSON.stringify({type:'result',session_id:'s',result:'narrative',
    structured_output:decision,is_error:false})})
  const result=await runCliWorker({backend:'claude',cwd:'/wt',systemPrompt:'brief',task:'test',
    timeoutMs:5000,outputSchema:actionSchema,spawnImpl:fake.spawn})
  const {args}=fake.calls[0]
  assert.deepEqual(JSON.parse(args[args.indexOf('--json-schema')+1]),actionSchema)
  assert.equal(agentAction(result.text).request.requestedLevel,'L1')
})
