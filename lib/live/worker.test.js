import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runWorker, joinChildrenBeforeTurnEnd } from './worker.js'

// The fake host has no handles of its own, and the worker's timeout/idle timers are unref'd on purpose (a quit must
// not wait for them). Without a ref'd handle in this process the event loop drains mid-turn and the runner cancels
// the pending test. One interval for the whole file mirrors the live DSH loop a real worker runs inside.
const fileKeepAlive = { timer: undefined }
before(() => { fileKeepAlive.timer = setInterval(() => {}, 1_000) })
after(() => { clearInterval(fileKeepAlive.timer) })

/** Build a fake host context that records create/setup/followup/dispose calls. */
function fakeHost({ reply = () => [], timeoutOnFollowup = false, subagents, setupOnCreate = false, canResume = true } = {}) {
  const state = { created: undefined, resumed: undefined, setupCtx: undefined, prompts: [], guards: [], policies: [],
    disposed: 0, cancelled: 0, followedUp: 0, turnStopping: [], turnStoppingHistory: [], logs: [] }
  const handlers = []
  const byType = new Map()
  const emit = (type, ...args) => { for (const handler of [...(byType.get(type) ?? [])]) handler(...args) }
  const session = { id: 'worker-test-1' }
  const agent = {
    id: 'worker-test-1',
    session,
    followup(message) {
      state.followedUp += 1
      state.lastMessage = message
      if (timeoutOnFollowup) return
      for (const event of reply()) {
        setImmediate(() => emit('session/event', session, event))
      }
    },
    cancel(cause) { state.cancelled += 1; state.cancelCause = cause },
  }
  const handle = { agent, dispose: async () => { state.disposed += 1 } }
  const ctx = {
    get(name) {
      if (name === 'agents') return { create: async options => {
        state.created = options
        state.setupCtx = options.setup
        if (setupOnCreate) await options.setup(agentCtx)
        return handle
      }, ...(canResume ? { resume: async options => {
        state.resumed = options
        state.setupCtx = options.setup
        if (setupOnCreate) await options.setup(agentCtx)
        return handle
      } } : {}) }
      if (name === 'agentPresets') return { resolve: async () => ({ id: 'standard' }), mount: async (_agentCtx, id) => { state.mounted = id } }
      if (name === 'approval') return { setPolicy: (_agent, policy) => { state.policies.push(policy) } }
      return undefined
    },
    on(type, handler) {
      handlers.push(handler)
      if (!byType.has(type)) byType.set(type, new Set())
      byType.get(type).add(handler)
      return () => {
        const index = handlers.indexOf(handler)
        if (index >= 0) handlers.splice(index, 1)
        byType.get(type)?.delete(handler)
      }
    },
  }
  const agentCtx = {
    get(name) {
      if (name === 'systemPrompt') return { section: section => state.prompts.push(section) }
      if (name === 'tools') return { guard: guard => state.guards.push(guard) }
      if (name === 'subagents') return subagents
      return undefined
    },
    on(type, handler) {
      if (type !== 'agent/turn-stopping') return () => {}
      state.turnStopping.push(handler)
      state.turnStoppingHistory.push(handler)
      return () => {
        const index = state.turnStopping.indexOf(handler)
        if (index >= 0) state.turnStopping.splice(index, 1)
      }
    },
  }
  return { ctx, agentCtx, state, handlers, agent, session, emit }
}

test('read-only DSH worker fails closed if the Host cannot install its tool guard', async () => {
  const host = fakeHost({ setupOnCreate: true })
  const get = host.agentCtx.get
  host.agentCtx.get = name => name === 'tools' ? undefined : get(name)
  await assert.rejects(runWorker({ ctx: host.ctx, cwd: process.cwd(), systemPrompt: '', task: 'read',
    readOnly: true }), /read-only tool guard is unavailable/)
})

const assistant = (text, usage) => ({ type: 'assistant/message', data: { turn: 1, step: 1,
  message: { content: text === undefined ? [] : [{ type: 'text', text }] },
  ...(usage === undefined ? {} : { usage }) } })
const tool = (name) => ({ type: 'tool/call', data: { turn: 1, step: 1, name } })
const turnEnd = () => ({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

test('runs one turn, injects the brief, collects text and tool calls, disposes the agent', async () => {
  const host = fakeHost({ reply: () => [assistant('修复完成，三闸门通过'), tool('bash'), tool('edit'), turnEnd()] })
  // §12 E1: every recorded event reaches the streamed consumer, not only the final `events` array.
  const streamed = []
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000,
    onTrace: entry => streamed.push(entry) })
  await host.state.setupCtx(host.agentCtx)
  assert.equal(result.text, '修复完成，三闸门通过')
  assert.deepEqual(result.toolCalls, ['bash', 'edit'])
  assert.equal(result.timedOut, false)
  assert.equal(host.state.mounted, 'standard')
  assert.equal(host.state.prompts[0].name, 'superagent:worker')
  assert.equal(host.state.prompts[0].text, 'BRIEF')
  assert.equal(host.state.policies[0], 'never')
  assert.equal(host.state.created.meta.cwd, '/tmp/wt')
  assert.equal(host.state.lastMessage.content[0].text, 'TASK')
  assert.equal(host.state.disposed, 1)
  assert.equal(host.handlers.length, 0)
  assert.ok(streamed.length > 0)
  assert.deepEqual(streamed.map(entry => entry.type), result.events.map(entry => entry.type))
})

test('tool guard denies headless-only tools', async () => {
  const host = fakeHost({ reply: () => [turnEnd()] })
  await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000 })
  await host.state.setupCtx(host.agentCtx)
  const guard = host.state.guards[0]
  assert.match(guard({ name: 'ask_user_question' }), /unavailable/)
  for (const name of ['workflow', 'wait_agent', 'spawn_teammate', 'create_goal']) {
    assert.match(guard({ name }), /unavailable/, name)
  }
  for (const name of ['subagent', 'subagent_fork', 'list_agents', 'send_message']) {
    assert.match(guard({ name }), /unavailable/, name)
  }
  assert.match(guard({ name: 'bash' }), /unavailable/)
  // P1 report tools must stay visible: they are the worker's only sanctioned way to publish a report.
  for (const name of ['superagent_report_progress','superagent_set_verify','superagent_ask_human']) {
    assert.equal(guard({ name }), undefined)
  }
})

test('readOnly report run confines reads and denies mutation, shell, network, MCP and nested Agents', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'worker-readonly-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, 'allowed.txt'), 'sample')
  await symlink('/etc/hosts', join(cwd, 'outside.txt'))
  const host = fakeHost({ reply: () => [turnEnd()] })
  await runWorker({ ctx: host.ctx, cwd, systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000, readOnly: true })
  await host.state.setupCtx(host.agentCtx)
  const guard = host.state.guards[0]
  for (const name of ['write', 'edit', 'apply_patch', 'bash', 'terminal', 'web', 'fetch',
    'mcp__github__create_issue', 'subagent']) assert.match(guard({ name }), /read-only/, name)
  assert.equal(guard({ name: 'read', arguments: { file_path: 'allowed.txt' } }), undefined)
  for (const path of ['/etc/hosts', '../outside.txt', 'outside.txt'])
    assert.match(guard({ name: 'read', arguments: { file_path: path } }), /read-only/, path)
  assert.equal(guard({ name: 'superagent_report_artifact', arguments: { path: 'allowed.txt' } }), undefined)
  assert.match(guard({ name: 'superagent_report_artifact', arguments: { path: '/etc/hosts' } }), /read-only/)
  assert.match(guard({ name: 'read', arguments: { file_path: 'allowed.txt' }, host: { id: 'remote' } }), /read-only/)
  assert.match(guard({ name: 'grep' }), /read-only/)
})

test('bot prompt sections keep the documented order (brief, role, must, skills) (§9.5)', async () => {
  const host = fakeHost({ reply: () => [turnEnd()] })
  await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000,
    promptSections: [
      { name: 'superagent:worker:must', order: 165, text: 'MUST 1' },
      { name: 'superagent:worker:bot', order: 160, text: 'ROLE' },
      { name: 'superagent:worker:skills', order: 170, text: 'SKILLS' },
    ] })
  await host.state.setupCtx(host.agentCtx)
  const seen = host.state.prompts.map(section => [section.order, section.name])
  assert.deepEqual(seen, [[100, 'superagent:worker'], [160, 'superagent:worker:bot'],
    [165, 'superagent:worker:must'], [170, 'superagent:worker:skills']])
  // Sections without text are dropped instead of registering an empty prompt.
  const empty = fakeHost({ reply: () => [turnEnd()] })
  await runWorker({ ctx: empty.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000,
    promptSections: [{ name: 'superagent:worker:bot', order: 160, text: '' }] })
  await empty.state.setupCtx(empty.agentCtx)
  assert.deepEqual(empty.state.prompts.map(section => section.name), ['superagent:worker'])
})

test('write guard limits edits and creation to workspace files even with MCP preferences', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'bounded-write-'))
  t.after(() => rm(cwd, {recursive:true,force:true}))
  writeFileSync(join(cwd,'sample'), 'a')
  const host = fakeHost({ reply: () => [turnEnd()] })
  await runWorker({ ctx:host.ctx, cwd, systemPrompt:'', task:'change', timeoutMs:5000, allowMcp:['github'] })
  await host.state.setupCtx(host.agentCtx)
  const check = (name,file_path) => host.state.guards[0]({ name, arguments: {file_path} })
  assert.equal(check('edit','sample'), undefined)
  assert.equal(check('write','new.txt'), undefined)
  for (const name of ['bash','web','fetch','subagent','mcp__github__create_issue','Read'])
    assert.match(check(name,'sample'), /unavailable/)
  for (const path of ['../escape','/etc/hosts','.env','.git','.npmrc','.netrc','private.key','cert.pem'])
    assert.match(check('write',path), /unavailable/)
})

test('the worker registers a turn-stopping join for its subagents and cleans it up', async () => {
  const calls = { lists: 0, waits: 0 }
  let running = 1
  const subagents = {
    async listDescendants() {
      calls.lists += 1
      return running > 0 ? [{ kind: 'child', activity: 'running', id: 'child-1', hasChildren: false }] : []
    },
    async waitForChildren() { calls.waits += 1; running = 0; return true },
  }
  const host = fakeHost({ reply: () => [turnEnd()], subagents, setupOnCreate: true })
  await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000 })
  assert.equal(host.state.turnStopping.length, 0) // disposer released the listener
  assert.equal(host.state.turnStoppingHistory.length, 1)
  const listener = host.state.turnStoppingHistory[0]
  const result = await listener({ agent: host.agent, signal: new AbortController().signal })
  assert.equal(calls.waits, 1)
  assert.equal(calls.lists, 2)
  assert.equal(result.joined, 1)
})

test('joinChildrenBeforeTurnEnd() stays out of the way when no child is running', async () => {
  const calls = { lists: 0, waits: 0 }
  const subagents = {
    async listDescendants() { calls.lists += 1; return [] },
    async waitForChildren() { calls.waits += 1; return true },
  }
  const result = await joinChildrenBeforeTurnEnd({ subagents, payload: { agent: { id: 'a' }, signal: new AbortController().signal } })
  assert.deepEqual(result, { waited: false, joined: 0 })
  assert.equal(calls.lists, 1)
  assert.equal(calls.waits, 0)
})

test('joinChildrenBeforeTurnEnd() lets idle resident children through', async () => {
  const subagents = {
    async listDescendants() { return [{ kind: 'child', activity: 'running', id: 'child-1', hasChildren: false }] },
    async waitForChildren() { return false },
  }
  const result = await joinChildrenBeforeTurnEnd({ subagents, payload: { agent: { id: 'a' }, signal: new AbortController().signal } })
  assert.equal(result.waited, true)
  assert.equal(result.joined, 1)
})

test('joinChildrenBeforeTurnEnd() returns early on abort and missing services', async () => {
  assert.deepEqual(await joinChildrenBeforeTurnEnd({}), { waited: false, joined: 0 })
  const controller = new AbortController()
  controller.abort()
  const subagents = { async waitForChildren() { throw new Error('must not be called') },
    async listDescendants() { throw new Error('must not be called') } }
  assert.deepEqual(await joinChildrenBeforeTurnEnd({ subagents, payload: { agent: { id: 'a' }, signal: controller.signal } }),
    { waited: false, joined: 0, aborted: true })
})

test('a timeout cancels the agent and reports timedOut', async () => {
  const host = fakeHost({ timeoutOnFollowup: true })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 30 })
  assert.equal(result.timedOut, true)
  assert.equal(host.state.cancelled, 1)
  assert.equal(host.state.disposed, 1)
  assert.equal(host.handlers.length, 0)
})

test('a non-finite overall timeout falls back to the default instead of firing immediately (review P3)', async () => {
  for (const timeoutMs of [undefined, Number.NaN]) {
    const host = fakeHost({ reply: () => [assistant('完成'), turnEnd()] })
    // setTimeout(NaN) fires on the next tick, which used to report an ordinary turn as timed out.
    const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs })
    assert.equal(result.timedOut, false, String(timeoutMs))
    assert.equal(result.text, '完成', String(timeoutMs))
    assert.equal(host.state.cancelled, 0, String(timeoutMs))
  }
})

test('missing agents service fails fast', async () => {
  await assert.rejects(() => runWorker({ ctx: { get: () => undefined }, cwd: '/tmp', systemPrompt: '', task: '' }),
    /agents service is not available/)
})

// ---------------------------------------------------------------------------
// P0 contract §3.5: normalised events for run.trace.
// ---------------------------------------------------------------------------

const toolResult = (name, output) => ({ type: 'tool/result', data: { turn: 1, step: 1, name, output } })

test('collects normalised events for assistant text, tool calls/results and turn end', async () => {
  const host = fakeHost({ reply: () => [
    assistant('first'), tool('bash'), toolResult('bash', 'exit 0'),
    { type: 'tool/call', data: { name: 'edit', arguments: { path: '/tmp/wt/a.js' } } },
    assistant('final answer'), turnEnd(),
  ] })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000 })
  const types = result.events.map(event => event.type)
  assert.deepEqual(types, ['assistant', 'tool_call', 'tool_result', 'tool_call', 'assistant', 'turn_end'])
  assert.equal(result.events[0].summary, 'first')
  assert.equal(result.events[1].name, 'bash')
  assert.equal(result.events[2].name, 'bash')
  assert.equal(result.events[2].summary, 'exit 0')
  assert.equal(result.events[3].name, 'edit')
  assert.match(result.events[3].summary, /a\.js/)
  assert.equal(result.events.at(-1).state, 'completed')
  assert.ok(result.events.every(event => typeof event.at === 'string' && event.at))
})

test('only records an assistant event when the text actually changes', async () => {
  const host = fakeHost({ reply: () => [assistant('same'), assistant('same'), turnEnd()] })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000 })
  assert.equal(result.events.filter(event => event.type === 'assistant').length, 1)
  assert.equal(result.text, 'same')
})

test('AC-WF-DSH-USAGE-01: aggregates assistant/message usage across turns and optional cache reads', async () => {
  const host = fakeHost({ reply: () => [
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'first' }] },
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 9 } } },
    assistant('same'),
    assistant('same', { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0 }),
    assistant(undefined, { inputTokens: 5, outputTokens: 3 }),
    { type: 'assistant/message', data: { turn: 2, step: 2, message: { content: [] },
      usage: { inputTokens: 7, outputTokens: 2, totalTokens: 999, cacheReadTokens: 6 } } },
    turnEnd(),
  ] })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000 })
  assert.deepEqual(result.usage, { input_tokens: 122, output_tokens: 30, total_tokens: 152,
    cached_input_tokens: 46 })
  assert.equal(result.text, 'same')
})

test('AC-WF-DSH-USAGE-01: ignores other scopes and keeps a legal zero cache read', async () => {
  const host = fakeHost({ timeoutOnFollowup: true })
  const pending = runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000 })
  setImmediate(() => {
    host.emit('session/event', { id: 'other-session' }, assistant('ignored', { inputTokens: 500, outputTokens: 500 }))
    host.emit('session/event', host.session, { type: 'tool/call', data: { name: 'bash',
      usage: { inputTokens: 9, outputTokens: 9 } } })
    host.emit('session/event', host.session, assistant('no usage'))
    host.emit('session/event', host.session, assistant('zero', { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }))
    host.emit('session/event', host.session, turnEnd())
  })
  const result = await pending
  assert.deepEqual(result.usage, { input_tokens: 0, output_tokens: 0, total_tokens: 0,
    cached_input_tokens: 0 })
})

test('AC-WF-DSH-USAGE-01: omits cached_input_tokens when no step reports a valid cache read', async () => {
  const host = fakeHost({ reply: () => [
    assistant('read', { inputTokens: 3, outputTokens: 4, cacheReadTokens: 'bad' }),
    turnEnd(),
  ] })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000 })
  assert.deepEqual(result.usage, { input_tokens: 3, output_tokens: 4, total_tokens: 7 })
  assert.equal('cached_input_tokens' in result.usage, false)
})

test('AC-WF-DSH-USAGE-01: malformed steps and overflow are ignored while valid steps still count', async () => {
  const host = fakeHost({ reply: () => [
    assistant('valid', { inputTokens: 10, outputTokens: 5 }),
    assistant('missing', { inputTokens: 10 }),
    assistant('negative', { inputTokens: -1, outputTokens: 5 }),
    assistant('nan', { inputTokens: NaN, outputTokens: 5 }),
    assistant('fraction', { inputTokens: 1.5, outputTokens: 5 }),
    assistant('infinity', { inputTokens: Infinity, outputTokens: 5 }),
    assistant('unsafe', { inputTokens: Number.MAX_SAFE_INTEGER + 1, outputTokens: 1 }),
    assistant('string', { inputTokens: '10', outputTokens: '5' }),
    assistant('null', null),
    assistant('partial-cache', { inputTokens: 2, outputTokens: 3, cacheReadTokens: -1 }),
    assistant('bad-cache', { inputTokens: 1, outputTokens: 1, cacheReadTokens: 'many' }),
    assistant('overflow', { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 }),
    assistant('big-cache', { inputTokens: 1, outputTokens: 1, cacheReadTokens: Number.MAX_SAFE_INTEGER }),
    assistant('overflow-cache', { inputTokens: 2, outputTokens: 2, cacheReadTokens: 1 }),
    turnEnd(),
  ] })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000 })
  assert.deepEqual(result.usage, { input_tokens: 16, output_tokens: 12, total_tokens: 28,
    cached_input_tokens: Number.MAX_SAFE_INTEGER })
})

test('AC-WF-DSH-USAGE-01: without any valid usage the result omits usage', async () => {
  const host = fakeHost({ reply: () => [
    assistant('one', null),
    assistant('two', { inputTokens: 'bad', outputTokens: 1 }),
    assistant('three', {}),
    turnEnd(),
  ] })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000 })
  assert.equal('usage' in result, false)
  assert.equal(result.text, 'three')
})

test('AC-WF-DSH-USAGE-01: usage rides on timeout, error and stopped exits', async () => {
  const raw = { inputTokens: 7, outputTokens: 3, cacheReadTokens: 2 }
  const expected = { input_tokens: 7, output_tokens: 3, total_tokens: 10, cached_input_tokens: 2 }

  const timed = fakeHost({ timeoutOnFollowup: true })
  const timedPending = runWorker({ ctx: timed.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 30 })
  setImmediate(() => timed.emit('session/event', timed.session, assistant('partial', raw)))
  const timedResult = await timedPending
  assert.equal(timedResult.timedOut, true)
  assert.deepEqual(timedResult.usage, expected)

  const failed = fakeHost()
  failed.agent.followup = () => {
    failed.emit('session/event', failed.session, assistant('partial', raw))
    throw new Error('boom')
  }
  const failedResult = await runWorker({ ctx: failed.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5000 })
  assert.equal(failedResult.error, 'boom')
  assert.deepEqual(failedResult.usage, expected)

  const stopping = fakeHost({ timeoutOnFollowup: true })
  const controller = new AbortController()
  const stopPending = runWorker({ ctx: stopping.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5000, signal: controller.signal })
  setImmediate(() => {
    stopping.emit('session/event', stopping.session, assistant('partial', raw))
    controller.abort()
  })
  const stoppedResult = await stopPending
  assert.equal(stoppedResult.stopped, true)
  assert.deepEqual(stoppedResult.usage, expected)
})

test('worker events are capped at 80 with 300-character summaries', async () => {
  const replies = []
  for (let index = 0; index < 100; index += 1) replies.push(assistant(`step ${index} ${'x'.repeat(400)}`))
  replies.push(turnEnd())
  const host = fakeHost({ reply: () => replies })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000 })
  assert.equal(result.events.length, 80)
  assert.equal(result.events.at(-1).type, 'turn_end')
  assert.ok(result.events.every(event => (event.summary ?? '').length <= 300))
  assert.ok(result.text.startsWith('step 99'))
})

test('a timeout keeps the collected events and appends a terminal error event', async () => {
  const host = fakeHost({ timeoutOnFollowup: true })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 25 })
  assert.equal(result.timedOut, true)
  assert.ok(Array.isArray(result.events))
  assert.equal(result.events.at(-1).type, 'error')
  assert.equal(result.events.at(-1).state, 'timeout')
})

// ---------------------------------------------------------------------------
// Executor watchdog: a worker that dies without `turn/end` must not hold the run `working` until the overall timeout.
// ---------------------------------------------------------------------------

test('a worker that emits no event for idleTimeoutMs settles as worker_lost', async () => {
  const host = fakeHost({ timeoutOnFollowup: true })
  const started = Date.now()
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5000, idleTimeoutMs: 40 })
  assert.equal(result.error, 'worker_lost')
  assert.equal(result.timedOut, false)
  assert.ok(Date.now() - started < 2000, 'idle watchdog fired before the overall timeout')
  assert.equal(host.state.cancelled, 1)
  assert.match(host.state.cancelCause, /idle/)
  assert.equal(result.events.at(-1).type, 'error')
  assert.equal(result.events.at(-1).state, 'worker_lost')
  assert.match(result.events.at(-1).summary, /no activity for 40ms/)
  assert.equal(result.events.filter(event => event.type === 'error').length, 1)
  assert.equal(host.handlers.length, 0)
  assert.equal(host.state.disposed, 1)
})

test('activity inside the window re-arms the idle watchdog instead of killing the worker', async () => {
  const host = fakeHost({ timeoutOnFollowup: true })
  const started = Date.now()
  const pending = runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5000, idleTimeoutMs: 120 })
  // One event 60ms in must push the deadline out: the worker cannot be declared lost before ~180ms.
  setTimeout(() => host.emit('session/event', host.session, assistant('still working')), 60)
  const result = await pending
  const elapsed = Date.now() - started
  assert.equal(result.error, 'worker_lost')
  assert.ok(elapsed >= 150, `idle timer was re-armed after the event (elapsed ${elapsed}ms)`)
  assert.ok(result.events.some(event => event.type === 'assistant' && event.summary === 'still working'))
  assert.equal(result.events.filter(event => event.type === 'error').length, 1)
})

test('a normal turn/end is unaffected by a short idle window', async () => {
  const host = fakeHost({ reply: () => [assistant('done'), turnEnd()] })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5000, idleTimeoutMs: 40 })
  assert.equal(result.error, undefined)
  assert.equal(result.timedOut, false)
  assert.equal(result.events.at(-1).type, 'turn_end')
  assert.equal(host.state.cancelled, 0)
})

/** A DSH-shaped tool call/result pair: the result pairs through `message.toolCallId`. */
const toolCallEvent = (name, callId, args) => ({ type: 'tool/call', data: { turn: 1, step: 1, name, callId,
  ...(args === undefined ? {} : { arguments: typeof args === 'string' ? args : JSON.stringify(args) }) } })
const toolResultEvent = (callId, output = 'exit 0') => ({ type: 'tool/result', data: { turn: 1, step: 1,
  message: { toolCallId: callId, content: [{ type: 'text', text: output }] } } })

test('an in-flight tool call keeps a long command from being declared worker_lost', async () => {
  const host = fakeHost({ timeoutOnFollowup: true })
  const pending = runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5000, idleTimeoutMs: 40 })
  // The worker starts one long bash command (twelve render checks) and then emits no session event until it returns.
  setImmediate(() => host.emit('session/event', host.session, toolCallEvent('bash', 'call-long', {
    command: 'for i in 1 2 3 4 5 6 7 8 9 10 11 12; do node scripts/render-check.mjs; done',
    description: 'Run the render gate twelve times', timeoutMs: 600_000 })))
  await new Promise(resolve => setTimeout(resolve, 250))
  // Several idle windows have elapsed; the call is still in flight, so the worker must still be alive.
  host.emit('session/event', host.session, turnEnd())
  const result = await pending
  assert.equal(result.error, undefined)
  assert.equal(result.timedOut, false)
  assert.equal(result.events.at(-1).type, 'turn_end')
  assert.equal(result.events.filter(event => event.state === 'worker_lost').length, 0)
  assert.equal(host.state.cancelled, 0)
})

test('the idle watchdog resumes after a tool result and declares the worker lost', async () => {
  const host = fakeHost({ timeoutOnFollowup: true })
  const started = Date.now()
  const pending = runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5000, idleTimeoutMs: 40 })
  setImmediate(() => {
    host.emit('session/event', host.session, toolCallEvent('bash', 'call-done', { command: 'true', description: 'noop' }))
    host.emit('session/event', host.session, toolResultEvent('call-done'))
  })
  const result = await pending
  const elapsed = Date.now() - started
  assert.equal(result.error, 'worker_lost')
  assert.equal(result.timedOut, false)
  assert.ok(elapsed >= 40, `idle window restarted after the result (elapsed ${elapsed}ms)`)
  assert.match(result.events.at(-1).summary, /no activity for 40ms/)
  assert.equal(host.state.cancelled, 1)
  assert.equal(host.state.cancelCause, 'worker idle timeout')
})

test('a result for another call id does not release the pending tool', async () => {
  const host = fakeHost({ timeoutOnFollowup: true })
  const pending = runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5000, idleTimeoutMs: 40 })
  setImmediate(() => {
    host.emit('session/event', host.session, toolCallEvent('bash', 'call-still-running', {
      command: 'sleep 300', description: 'wait', timeoutMs: 600_000 }))
    host.emit('session/event', host.session, toolResultEvent('call-other'))
  })
  await new Promise(resolve => setTimeout(resolve, 150))
  host.emit('session/event', host.session, turnEnd())
  const result = await pending
  assert.equal(result.error, undefined)
  assert.equal(result.events.at(-1).type, 'turn_end')
})

test('a disposed worker session settles as worker_lost without waiting for the idle window', async () => {
  const host = fakeHost({ timeoutOnFollowup: true })
  const pending = runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5000, idleTimeoutMs: 5000 })
  setImmediate(() => host.emit('session/disposed', host.session))
  const result = await pending
  assert.equal(result.error, 'worker_lost')
  assert.equal(result.timedOut, false)
  assert.equal(result.events.at(-1).state, 'worker_lost')
  assert.match(result.events.at(-1).summary, /session ended/)
  assert.equal(host.state.cancelled, 0)
})

test('a disposed worker agent settles as worker_lost too', async () => {
  const host = fakeHost({ timeoutOnFollowup: true })
  const pending = runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5000, idleTimeoutMs: 5000 })
  setImmediate(() => host.emit('agent/disposed', { agent: host.agent }))
  const result = await pending
  assert.equal(result.error, 'worker_lost')
  assert.match(result.events.at(-1).summary, /agent was disposed/)
  assert.equal(host.handlers.length, 0)
})

// ---------------------------------------------------------------------------
// P1 contract §6: the worker's JSONL report (written by the report tools) comes back as `result.report`.
// ---------------------------------------------------------------------------

/** Fresh state dir for a report file, removed by the test hook. */
async function reportDir(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'superagent-worker-report-'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  return stateDir
}

const reportLine = (event) => `${JSON.stringify(event)}\n`

test('a report written during the turn is returned as result.report', async (t) => {
  const reportFile = join(await reportDir(t), 'run_1.report.jsonl')
  const host = fakeHost({ reply: () => {
    appendFileSync(reportFile, reportLine({ type: 'progress', text: 'half done' }))
    appendFileSync(reportFile, reportLine({ type: 'artifact', path: 'src/a.js', note: 'fix' }))
    appendFileSync(reportFile, reportLine({ type: 'question', question: '选 A 还是 B?', options: ['A', 'B'] }))
    return [assistant('done'), turnEnd()]
  } })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5000, reportFile })
  assert.equal(result.timedOut, false)
  assert.deepEqual(result.report.progress.map(item => item.text), ['half done'])
  assert.equal(result.report.artifacts[0].path, 'src/a.js')
  assert.equal(result.report.verify.length, 0)
  assert.equal(result.report.question.question, '选 A 还是 B?')
  assert.deepEqual(result.report.question.options, ['A', 'B'])
})

test('a timed-out worker still returns the report it wrote before hanging', async (t) => {
  const reportFile = join(await reportDir(t), 'run_2.report.jsonl')
  writeFileSync(reportFile, reportLine({ type: 'progress', text: 'started' }))
  const host = fakeHost({ timeoutOnFollowup: true })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 25, reportFile })
  assert.equal(result.timedOut, true)
  assert.deepEqual(result.report.progress.map(item => item.text), ['started'])
})

test('a missing report file reads back as an empty report instead of failing', async (t) => {
  const reportFile = join(await reportDir(t), 'never-written.report.jsonl')
  const host = fakeHost({ reply: () => [turnEnd()] })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK',
    timeoutMs: 5000, reportFile })
  assert.deepEqual(result.report, { progress: [], artifacts: [], verify: [], red: [] })
})

test('without a reportFile the result omits report entirely', async () => {
  const host = fakeHost({ reply: () => [turnEnd()] })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000 })
  assert.equal('report' in result, false)
})

test('a bot model and reasoning effort reach AgentOptions; auto is never forwarded', async () => {
  const host = fakeHost({ reply: () => [turnEnd()] })
  await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000,
    model: { provider: 'deepseek', model: 'deepseek-v4' }, reasoningEffort: 'high' })
  assert.deepEqual(host.state.created.agentOptions, { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' })
  const plain = fakeHost({ reply: () => [turnEnd()] })
  await runWorker({ ctx: plain.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000,
    model: { provider: 'deepseek', model: 'deepseek-v4' }, reasoningEffort: 'auto' })
  assert.deepEqual(plain.state.created.agentOptions, { provider: 'deepseek', model: 'deepseek-v4' })
})

test('an effort without a model still reaches AgentOptions', async () => {
  const host = fakeHost({ reply: () => [turnEnd()] })
  await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000, reasoningEffort: 'low' })
  assert.deepEqual(host.state.created.agentOptions, { reasoningEffort: 'low' })
})

test('the bot preset is requested from the host instead of the session default', async () => {
  const host = fakeHost({ reply: () => [turnEnd()] })
  const requested = []
  const originalGet = host.ctx.get
  host.ctx.get = name => {
    const value = originalGet(name)
    if (name === 'agentPresets') {
      return { ...value, resolve: async preset => { requested.push(preset); return { id: 'creator' } } }
    }
    return value
  }
  await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000, preset: 'creator' })
  assert.deepEqual(requested, ['creator'])
  assert.equal(host.state.created.meta.agentPreset, 'creator')
  await host.state.setupCtx(host.agentCtx)
  assert.equal(host.state.mounted, 'creator')
})

test('bot deny tools stack on the hard blacklist and cannot remove it', async () => {
  const host = fakeHost({ reply: () => [turnEnd()] })
  await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000,
    denyTools: ['notebook_edit'] })
  await host.state.setupCtx(host.agentCtx)
  const guard = host.state.guards[0]
  assert.match(guard({ name: 'ask_user_question' }), /unavailable/)
  assert.match(guard({ name: 'notebook_edit' }), /unavailable/)
  assert.match(guard({ name: 'bash' }), /unavailable/)
})

test('a repair round resumes the primary session instead of creating a new agent', async () => {
  const host = fakeHost({ reply: () => [assistant('闸门修好了'), turnEnd()] })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'FIX BRIEF', task: 'FIX GATES',
    timeoutMs: 5000, resume: 'worker-tkt-1-ab12cd', log: line => host.state.logs.push(line) })
  assert.equal(host.state.created, undefined)
  assert.equal(host.state.resumed.resumeSessionId, 'worker-tkt-1-ab12cd')
  // The resumed world is rebuilt by the same setup, so the brief, the guards and the tool policy still apply.
  assert.equal(typeof host.state.resumed.setup, 'function')
  assert.equal(result.sessionId, 'worker-test-1')
  assert.equal(result.text, '闸门修好了')
  assert.match(host.state.logs.join('\n'), /resuming session worker-tkt-1-ab12cd/)
})

test('a host without agents.resume still runs the turn on a fresh session (and says so)', async () => {
  const host = fakeHost({ reply: () => [turnEnd()], canResume: false })
  const result = await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000,
    resume: 'worker-tkt-1-ab12cd', log: line => host.state.logs.push(line) })
  assert.equal(host.state.resumed, undefined)
  assert.equal(host.state.created.meta.cwd, '/tmp/wt')
  assert.equal(result.sessionId, 'worker-test-1')
  assert.match(host.state.logs.join('\n'), /cannot resume sessions/)
})

test('no resume id means no resume call, even on a host that can resume', async () => {
  const host = fakeHost({ reply: () => [turnEnd()] })
  await runWorker({ ctx: host.ctx, cwd: '/tmp/wt', systemPrompt: 'BRIEF', task: 'TASK', timeoutMs: 5000, resume: '  ' })
  assert.equal(host.state.resumed, undefined)
  assert.ok(host.state.created)
})

test('DSH quota metadata applies to failed turns only', async () => {
  const error = { type: 'error', data: { code: 'usage_limit_reached', reset_at: 4102444800 } }
  const invoke = reply => runWorker({ ctx: fakeHost({ reply }).ctx, cwd: '/tmp/wt', systemPrompt: 'brief', task: 'task', timeoutMs: 5000 })
  const failed = await invoke(() => [error, { type: 'turn/end', data: { reason: { kind: 'error' } } }])
  assert.equal(failed.quota.resetAt, '2100-01-01T00:00:00.000Z')
  const success = await invoke(() => [error, assistant('insufficient_quota'), turnEnd()])
  assert.equal(success.quota, undefined)
})

test('a missing explicitly bound preset never starts a worker with the host default',async()=>{
  const host=fakeHost()
  await assert.rejects(runWorker({ctx:host.ctx,cwd:'/tmp',task:'read',preset:'missing'}),/preset unavailable/)
  assert.equal(host.state.created,undefined)
})
