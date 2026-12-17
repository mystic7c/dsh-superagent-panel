/**
 * Bot dispatch (worker-bots 1.5.0 §2). This file pins the rewritten contract:
 *
 *   - explicit (ticket override, then repo) never calls the model, and an id missing from the store falls
 *     through silently; a declared bot whose backend is down still runs (the executor owns that refusal);
 *   - candidates are exactly the bots whose backend is available *right now* — the probe is injected here, so
 *     no backend is ever spawned;
 *   - zero candidates degrade to `executor.bot` with `no-candidate`, one candidate needs no model call, and
 *     everything above needs exactly one call, cached by (candidate ids, their whenToUse, ticket digest);
 *   - every answer that is not `{botId, because}` in the candidate set degrades with its own code.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DISPATCH_DEGRADED,
  DISPATCH_SOURCES,
  callPickModel,
  clearDispatchCache,
  dispatchCacheKey,
  dispatchCacheSize,
  dispatchRequestOf,
  dispatchSummary,
  interpretPick,
  namedBotOf,
  resolveDispatch,
  resolveNodeDispatch,
} from './dispatch.js'

const ENDPOINT = 'https://decision.test/v1/systemone'

/** A bot is data: id/name/backend/whenToUse. Nothing on it declares a capability any more. */
function bot(id, overrides = {}) {
  return { id, name: `Bot ${id}`, backend: 'dsh', description: `${id} 的说明`, whenToUse: `${id} 适合的活`, ...overrides }
}

/** The three bots most tests use; generalist exists so every degradation lands on a predictable default. */
function threeBots() {
  return [bot('generalist'), bot('a'), bot('b')]
}

function config({ bot: defaultBot = 'generalist', dispatch = {}, decision = {}, repos = [] } = {}) {
  return {
    executor: { bot: defaultBot, dispatch: { maxPerPoll: 10, ...dispatch } },
    eval: { decision: { endpoint: ENDPOINT, model: 'picker-model', timeoutMs: 1000, ...decision } },
    repos,
  }
}

function ticket(overrides = {}) {
  return { id: 't1', title: '修一个 bug', body: '改一行代码', repoId: 'ebs', ...overrides }
}

function options(overrides = {}) {
  return { repoId: 'ebs', decisionToken: 'tok', ...overrides }
}

/** Injected availability: everything is available unless the map says otherwise. */
function probeOf(states = {}) {
  return async item => {
    const state = states[item.id] ?? 'available'
    return { state, reason: `${item.id} is ${state}` }
  }
}

/** A System One answer built from a choice; `botId: null` is the model saying no candidate fits. */
function answerOf(content) {
  const pick = typeof content === 'string'
    ? { choice: content }
    : 'choice' in content ? { choice: content.choice }
      : 'botId' in content ? { choice: content.botId ?? '__none__' }
        : { choice: '' }
  if (content && typeof content === 'object' && content.probabilities) pick.probabilities = content.probabilities
  return async () => ({ ok: true, status: 200, json: async () => ({ answers: { pick } }) })
}

/** A raw `answers.pick` body, for the malformed-answer cases. */
function pickAnswerOf(pick) {
  return async () => ({ ok: true, status: 200, json: async () => ({ answers: { pick } }) })
}

function counting(fetchImpl) {
  let calls = 0
  return {
    calls: () => calls,
    fetchImpl: async (...args) => { calls += 1; return fetchImpl(...args) },
  }
}

function reset() { clearDispatchCache() }

test('the source and degradation vocabularies are fixed and frozen', () => {
  assert.deepEqual([...DISPATCH_SOURCES],
    ['explicit-repo', 'explicit-ticket', 'explicit-text', 'pick', 'default'])
  assert.deepEqual([...DISPATCH_DEGRADED],
    ['pick-unavailable', 'pick-failed', 'pick-invalid', 'pick-none', 'no-candidate'])
  assert.ok(Object.isFrozen(DISPATCH_SOURCES))
  assert.ok(Object.isFrozen(DISPATCH_DEGRADED))
  assert.equal(new Set(DISPATCH_DEGRADED).size, DISPATCH_DEGRADED.length)
})

// 1.5.35: a Ticket that names the bot it wants ("让 ml-ebs用户 bot 去测") is an operator instruction, not a hint.
test('namedBotOf matches the bot a Ticket names, ignoring case and whitespace', () => {
  const bots = [
    { id: 'ml-ebs-user', name: 'ml-ebs用户', backend: 'claude' },
    { id: 'generalist', name: '通用', backend: 'dsh' },
    { id: 'qa', name: 'QA', backend: 'dsh' },
  ]
  assert.equal(namedBotOf({ title: '让 ml-ebs 用户 bot 进行应收发票测试', body: '' }, bots).id, 'ml-ebs-user')
  assert.equal(namedBotOf({ title: '让ML-EBS用户 去做', body: '' }, bots).id, 'ml-ebs-user')
  // id works too; the longest key wins when a name is a prefix of another bot's.
  assert.equal(namedBotOf({ title: '交给 ml-ebs-user', body: '' }, bots).id, 'ml-ebs-user')
  // A short name never fires on ordinary prose; a Ticket naming nobody matches nothing.
  assert.equal(namedBotOf({ title: '请 QA 一下', body: '' }, bots), undefined)
  assert.equal(namedBotOf({ title: '修一个 bug', body: '' }, bots), undefined)
  assert.equal(namedBotOf({ title: '', body: '' }, bots), undefined)
  // A repository's candidate range stays authoritative.
  assert.equal(namedBotOf({ title: '让 ml-ebs 用户去做', body: '' }, bots, ['generalist']), undefined)
})

test('a Ticket that names its bot skips the model and records explicit-text', async () => {
  const bots = [{ id: 'ml-ebs-user', name: 'ml-ebs用户', backend: 'claude', whenToUse: 'UAT 实测' },
    { id: 'generalist', name: '通用', backend: 'dsh', whenToUse: '杂活' }]
  let calls = 0
  const fetchImpl = async () => { calls += 1; throw new Error('the model must not be called') }
  const result = await resolveDispatch({ title: '让 ml-ebs 用户 bot 进行应收发票测试', body: '' }, config(), bots,
    options({ probe: probeOf(), fetchImpl }))
  assert.equal(result.source, 'explicit-text')
  assert.equal(result.picked, 'ml-ebs-user')
  assert.match(result.because, /工单正文点名/)
  assert.equal(calls, 0)
})

test('fields beat the text, and the text beats the model', async () => {
  const bots = [{ id: 'ml-ebs-user', name: 'ml-ebs用户', backend: 'claude' },
    { id: 'generalist', name: '通用', backend: 'dsh' }]
  const overridden = await resolveDispatch({ title: '让 ml-ebs用户 去做', botOverride: 'generalist', body: '' },
    config(), bots, options({ probe: probeOf() }))
  assert.equal(overridden.source, 'explicit-ticket')
  // The text layer is not restricted to available bots: a named bot whose backend is down still runs (and the
  // executor refuses with its own reason) — same contract as the field-based explicit layer.
  const offline = await resolveDispatch({ title: '让 ml-ebs用户 去做', body: '' }, config(), bots,
    options({ probe: probeOf({ 'ml-ebs-user': 'unavailable' }) }))
  assert.equal(offline.source, 'explicit-text')
  assert.equal(offline.picked, 'ml-ebs-user')
})

test('interpretPick accepts a System One pick answer in the candidate set', () => {
  const ids = ['a', 'b']
  assert.deepEqual(interpretPick({ choice: 'a' }, ids), { ok: true, botId: 'a', because: '模型按 whenToUse 选 a' })
  assert.deepEqual(interpretPick({ choice: 'b', probabilities: { a: 0.1, b: 0.9 } }, ids),
    { ok: true, botId: 'b', because: '模型按 whenToUse 选 b（p=0.90）' })
  // __none__ is the model saying no candidate fits; the dispatcher then falls back to executor.bot.
  assert.deepEqual(interpretPick({ choice: '__none__' }, ids), { ok: true, botId: null, because: '' })
  assert.deepEqual(interpretPick({ choice: '__none__', probabilities: { '__none__': 0.7 } }, ids),
    { ok: true, botId: null, because: '（p=0.70）' })
})

test('interpretPick: a missing or unknown choice degrades, never guesses', () => {
  const ids = ['a', 'b']
  assert.equal(interpretPick(undefined, ids).degraded, 'pick-failed')
  assert.equal(interpretPick('{"botId":"a"}', ids).degraded, 'pick-failed')
  assert.equal(interpretPick({}, ids).degraded, 'pick-failed')
  assert.equal(interpretPick({ choice: '' }, ids).degraded, 'pick-failed')
  assert.equal(interpretPick({ choice: 7 }, ids).degraded, 'pick-failed')
  assert.equal(interpretPick({ choice: 'ghost' }, ids).degraded, 'pick-invalid')
})

test('dispatchCacheKey covers candidate ids, their whenToUse, the ticket and the repository', () => {
  const list = [bot('a'), bot('b')]
  const key = dispatchCacheKey({ title: '修 bug', body: '正文' }, list)
  assert.equal(key, dispatchCacheKey({ title: '修 bug', body: '正文' }, [bot('a'), bot('b')]))
  assert.notEqual(key, dispatchCacheKey({ title: '修 bug' }, [bot('a'), bot('b', { whenToUse: '换了' })]))
  assert.notEqual(key, dispatchCacheKey({ title: '修 bug', body: '正文' }, [bot('a')]))
  assert.notEqual(key, dispatchCacheKey({ title: '修 bug', body: '改了正文' }, list))
  // A bot without whenToUse is the empty string, not a hole in the key.
  assert.equal(dispatchCacheKey({ title: 't' }, [bot('a', { whenToUse: undefined })]),
    dispatchCacheKey({ title: 't' }, [bot('a', { whenToUse: '' })]))
  // The same title/body in two repositories is two questions: a whenToUse that names its project must not be
  // answered from the other repository's cached pick.
  assert.equal(dispatchCacheKey({ title: 't' }, list, 'ml-ebs'), dispatchCacheKey({ title: 't' }, list, 'ml-ebs'))
  assert.notEqual(dispatchCacheKey({ title: 't' }, list, 'ml-ebs'), dispatchCacheKey({ title: 't' }, list, 'web-app'))
})

test('dispatchRequestOf sends identity, self-description and a bounded ticket', () => {
  const list = [
    { id: 'a', name: '甲', description: '说明甲', whenToUse: '甲适合的活' },
    { id: 'b', name: '乙' },
  ]
  const request = dispatchRequestOf({ title: '短标题', body: '短正文' }, list)
  assert.deepEqual(request, {
    ticket: { title: '短标题', body: '短正文' },
    candidates: [
      { id: 'a', name: '甲', description: '说明甲', whenToUse: '甲适合的活' },
      { id: 'b', name: '乙', description: '', whenToUse: '' },
    ],
  })
  assert.equal('truncated' in request.ticket, false)
  assert.equal('repo' in request, false, 'a pick without a repository carries no empty field')
  assert.equal(dispatchRequestOf({ title: '短标题' }, list, 'ml-ebs').repo, 'ml-ebs')
  assert.equal('repo' in dispatchRequestOf({ title: '短标题' }, list, '  '), false)

  const long = dispatchRequestOf({ title: 't'.repeat(500), body: 'b'.repeat(5000) }, list)
  assert.equal(long.ticket.truncated, true)
  assert.equal(long.ticket.title.length, 400)
  assert.equal(long.ticket.body.length, 4000)
  assert.equal(dispatchRequestOf(undefined, []).ticket.title, '')
})

test('callPickModel makes one System One call and returns the pick answer', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, json: async () => ({ answers: { pick: { choice: 'a', probabilities: { a: 0.8 } } } }) }
  }
  const answer = await callPickModel({ endpoint: ENDPOINT, model: 'picker', token: 'tok', ticket: ticket(), candidates: threeBots(), fetchImpl })
  assert.deepEqual(answer, { choice: 'a', probabilities: { a: 0.8 } })
  const [{ url, init }] = calls
  assert.equal(url, ENDPOINT)
  assert.equal(init.method, 'POST')
  assert.equal(init.headers.authorization, 'Bearer tok')
  assert.equal(init.headers['content-type'], 'application/json')
  const body = JSON.parse(init.body)
  assert.equal(body.model, 'picker')
  assert.equal('messages' in body, false, 'the picker speaks the same {state, questions} body as the intake judge')
  assert.equal(typeof body.state, 'string')
  const state = JSON.parse(body.state)
  assert.deepEqual(state.ticket, { title: '修一个 bug', body: '改一行代码' })
  assert.deepEqual(state.candidates.map(candidate => candidate.id), ['generalist', 'a', 'b'])
  const question = body.questions.pick
  assert.equal(question.type, 'choice')
  assert.match(question.instructions, /哪一个 Bot/)
  assert.match(question.criteria.a, /Bot a/)
  assert.match(question.criteria.a, /a 适合的活/)
  assert.match(question.criteria.__none__, /都不合适/)

  let unauthenticated
  await callPickModel({ endpoint: ENDPOINT, model: 'picker', ticket: ticket(), candidates: threeBots(), fetchImpl: async (_url, init) => {
    unauthenticated = init
    return { ok: true, json: async () => ({ answers: { pick: { choice: '__none__' } } }) }
  } })
  assert.equal('authorization' in unauthenticated.headers, false)
})

test('callPickModel tags HTTP, empty, timeout and network failures', async () => {
  const call = fetchImpl => callPickModel({ endpoint: ENDPOINT, model: 'picker', ticket: ticket(), candidates: [], timeoutMs: 1000, fetchImpl })
  await assert.rejects(call(async () => ({ ok: false, status: 503, json: async () => ({ message: 'down' }) })), error => {
    assert.equal(error.code, 'MODEL_HTTP')
    assert.match(error.message, /HTTP 503：down/)
    return true
  })
  await assert.rejects(call(async () => ({ ok: true, json: async () => ({}) })), { code: 'MODEL_EMPTY' })
  await assert.rejects(call(async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error }),
    { code: 'MODEL_TIMEOUT' })
  await assert.rejects(call(async () => { throw new Error('ECONNREFUSED') }), /ECONNREFUSED/)
})

test('resolveDispatch probes every bot with ctx/config/stateDir and the injected CLI version', async () => {
  reset()
  const seen = []
  const probe = async (item, settings) => { seen.push({ id: item.id, ...settings }); return { state: 'available' } }
  const cfg = config()
  const ctx = { tag: 'ctx' }
  await resolveDispatch(ticket(), cfg, [bot('generalist'), bot('cli', { backend: 'claude' })], options({
    probe, ctx, stateDir: '/tmp/state', versions: { claude: '2.1.0' },
  }))
  assert.equal(seen.length, 2)
  assert.equal(seen[0].id, 'generalist')
  assert.equal(seen[0].ctx, ctx)
  assert.equal(seen[0].config, cfg)
  assert.equal(seen[0].stateDir, '/tmp/state')
  assert.equal('version' in seen[0], false)
  assert.equal(seen[1].version, '2.1.0')

  // A probe that answers nothing is unverified, with an empty reason, and is reported as skipped.
  reset()
  const partial = await resolveDispatch(ticket(), config(), [bot('generalist'), bot('a')], options({
    probe: async item => (item.id === 'a' ? {} : { state: 'available' }),
  }))
  assert.deepEqual(partial.skipped, [{ id: 'a', backend: 'dsh', state: 'unverified', reason: '' }])
})

test('explicit layer: the ticket choice beats the repo choice, and neither calls the model', async () => {
  reset()
  const model = counting(answerOf({ botId: 'a', because: '模型选 a' }))
  const cfg = config({ repos: [{ id: 'ebs', bot: 'b' }] })
  const fromTicket = await resolveDispatch(ticket({ botOverride: 'a' }), cfg, threeBots(),
    options({ probe: probeOf(), fetchImpl: model.fetchImpl }))
  assert.equal(fromTicket.source, 'explicit-ticket')
  assert.equal(fromTicket.botId, 'a')
  assert.equal(fromTicket.because, '工单手动指定')
  assert.equal(fromTicket.degraded, null)
  assert.equal(fromTicket.cacheHit, false)

  const fromRepo = await resolveDispatch(ticket(), cfg, threeBots(),
    options({ probe: probeOf(), fetchImpl: model.fetchImpl }))
  assert.equal(fromRepo.source, 'explicit-repo')
  assert.equal(fromRepo.botId, 'b')
  assert.equal(fromRepo.because, '仓库 ebs 指定')
  assert.equal(model.calls(), 0, 'the explicit layer never spends a model call')
})

test('repo multi-bot selection narrows candidates and skips the model when one remains', async () => {
  reset()
  const model = counting(answerOf({ botId: 'b', because: 'the model must not be called' }))
  const result = await resolveDispatch(ticket(), config({ repos: [{ id: 'ebs', bots: ['a'] }] }), threeBots(),
    options({ probe: probeOf(), fetchImpl: model.fetchImpl }))
  assert.equal(result.source, 'pick')
  assert.equal(result.botId, 'a')
  assert.deepEqual(result.candidates, ['a'])
  assert.equal(result.because, '仓库只允许 a，其中只有 a 可用')
  assert.equal(model.calls(), 0)
})

test('repo multi-bot selection lets the model pick inside the chosen range', async () => {
  reset()
  const model = counting(answerOf('b'))
  const result = await resolveDispatch(ticket(), config({ repos: [{ id: 'ebs', bots: ['a', 'b'] }] }), threeBots(),
    options({ probe: probeOf(), fetchImpl: model.fetchImpl }))
  assert.equal(result.source, 'pick')
  assert.equal(result.botId, 'b')
  assert.deepEqual(result.candidates, ['a', 'b'])
  assert.equal(result.because, '模型按 whenToUse 选 b')
  assert.equal(model.calls(), 1)
})

test('repo multi-bot selection with nothing available falls back to the default bot', async () => {
  reset()
  const model = counting(answerOf({ botId: 'generalist', because: 'the model must not be called' }))
  const result = await resolveDispatch(ticket(), config({ repos: [{ id: 'ebs', bots: ['reviewer'] }] }),
    [bot('generalist'), bot('reviewer', { backend: 'claude' })],
    options({ probe: probeOf({ reviewer: 'missing' }), fetchImpl: model.fetchImpl }))
  assert.equal(result.source, 'default')
  assert.equal(result.botId, 'generalist')
  assert.equal(result.degraded, 'no-candidate')
  assert.deepEqual(result.candidates, [])
  assert.match(result.because, /仓库只允许 reviewer/)
  assert.equal(model.calls(), 0)
})

test('explicit layer: an id missing from the store falls through silently', async () => {
  reset()
  const model = counting(answerOf({ botId: 'b', because: '模型选 b' }))
  const cfg = config({ repos: [{ id: 'ebs', bot: 'ghost-repo' }] })
  const result = await resolveDispatch(ticket({ botOverride: 'ghost-ticket' }), cfg, threeBots(),
    options({ probe: probeOf(), fetchImpl: model.fetchImpl }))
  assert.equal(result.source, 'pick')
  assert.equal(result.botId, 'b')
  assert.equal(model.calls(), 1)
})

test('explicit layer: a bot whose backend is down still runs, and the skip is recorded', async () => {
  reset()
  const model = counting(async () => { throw new Error('the model must not be called') })
  const result = await resolveDispatch(ticket({ botOverride: 'reviewer' }), config(),
    [bot('generalist'), bot('reviewer', { backend: 'claude' })],
    options({ probe: probeOf({ reviewer: 'missing' }), fetchImpl: model.fetchImpl }))
  assert.equal(result.source, 'explicit-ticket')
  assert.equal(result.botId, 'reviewer')
  assert.deepEqual(result.candidates, ['generalist'])
  assert.deepEqual(result.skipped, [{ id: 'reviewer', backend: 'claude', state: 'missing', reason: 'reviewer is missing' }])
  assert.equal(model.calls(), 0)
})

test('exactly one available candidate is the pick, with no model call', async () => {
  reset()
  const model = counting(async () => { throw new Error('the model must not be called') })
  const result = await resolveDispatch(ticket(), config(), threeBots(), options({
    probe: probeOf({ a: 'unverified', b: 'checking' }), fetchImpl: model.fetchImpl,
  }))
  assert.equal(model.calls(), 0)
  assert.equal(result.source, 'pick')
  assert.equal(result.botId, 'generalist')
  assert.equal(result.because, '只有这一个可用 Bot，未调模型')
  assert.deepEqual(result.candidates, ['generalist'])
  assert.deepEqual(result.skipped.map(item => [item.id, item.state]),
    [['a', 'unverified'], ['b', 'checking']])
  assert.equal(result.cacheHit, false)
  assert.equal(result.degraded, null)
})

test('a pick sends every candidate whenToUse and the ticket to the decision model once', async () => {
  reset()
  let sent
  const fetchImpl = async (url, init) => {
    sent = { url, init, body: JSON.parse(init.body) }
    return { ok: true, status: 200, json: async () => ({ answers: { pick: { choice: 'b' } } }) }
  }
  const result = await resolveDispatch(ticket({ title: '修 bug', body: '改一行' }), config(), threeBots(),
    options({ probe: probeOf(), fetchImpl, decisionToken: 'tok-9' }))
  assert.equal(result.source, 'pick')
  assert.equal(result.botId, 'b')
  assert.equal(result.because, '模型按 whenToUse 选 b')
  assert.equal(result.reason, '模型按 whenToUse 选 b')
  assert.equal(result.cacheHit, false)
  assert.equal(sent.url, ENDPOINT)
  assert.equal(sent.init.headers.authorization, 'Bearer tok-9')
  assert.equal(sent.body.model, 'picker-model')
  assert.equal('messages' in sent.body, false)
  assert.equal(typeof sent.body.state, 'string')
  const request = JSON.parse(sent.body.state)
  assert.deepEqual(request.ticket, { title: '修 bug', body: '改一行' })
  // The repository is what lets a Bot whose whenToUse names its project win over one that claims every implementation.
  assert.equal(request.repo, 'ebs')
  assert.deepEqual(request.candidates.map(candidate => candidate.id), ['generalist', 'a', 'b'])
  assert.equal(request.candidates[2].whenToUse, 'b 适合的活')
  assert.equal(request.candidates[2].description, 'b 的说明')
  const criteria = sent.body.questions.pick.criteria
  assert.deepEqual(Object.keys(criteria).sort(), ['__none__', 'a', 'b', 'generalist'])
  assert.match(criteria.b, /b 适合的活/)
})

test('the pick cache is free on a hit, and cacheSeconds: 0 turns both directions off', async () => {
  reset()
  const cached = counting(answerOf('a'))
  const first = await resolveDispatch(ticket(), config(), threeBots(),
    options({ probe: probeOf(), fetchImpl: cached.fetchImpl }))
  const second = await resolveDispatch(ticket(), config(), threeBots(),
    options({ probe: probeOf(), fetchImpl: cached.fetchImpl }))
  assert.equal(cached.calls(), 1)
  assert.equal(first.cacheHit, false)
  assert.equal(second.cacheHit, true)
  assert.equal(second.botId, 'a')
  assert.equal(second.because, '模型按 whenToUse 选 a')
  assert.equal(dispatchCacheSize(), 1)

  reset()
  const uncached = counting(answerOf('a'))
  const cfg = config({ dispatch: { cacheSeconds: 0 } })
  await resolveDispatch(ticket(), cfg, threeBots(), options({ probe: probeOf(), fetchImpl: uncached.fetchImpl }))
  await resolveDispatch(ticket(), cfg, threeBots(), options({ probe: probeOf(), fetchImpl: uncached.fetchImpl }))
  assert.equal(uncached.calls(), 2)
  assert.equal(dispatchCacheSize(), 0)
})

test('a changed whenToUse or ticket bypasses the cache instead of replaying the old pick', async () => {
  reset()
  let picked = 'a'
  const model = counting(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ answers: { pick: { choice: picked } } }),
  }))
  const list = threeBots()
  const run = title => resolveDispatch(ticket({ title }), config(), list,
    options({ probe: probeOf(), fetchImpl: model.fetchImpl }))

  assert.equal((await run('同一单')).botId, 'a')
  list[2].whenToUse = '改了描述，专门接 b 的活'
  picked = 'b'
  const afterWhenToUse = await run('同一单')
  assert.equal(afterWhenToUse.botId, 'b')
  assert.equal(afterWhenToUse.cacheHit, false)
  assert.equal(model.calls(), 2)
  assert.equal((await run('同一单')).cacheHit, true, 'the new key is cached too')

  const afterTicket = await run('另一单')
  assert.equal(afterTicket.cacheHit, false)
  assert.equal(model.calls(), 3)

  // Same Ticket, another repository: the model is asked again instead of replaying the pick made for `ebs`.
  const otherRepo = await resolveDispatch(ticket({ title: '同一单' }), config(), list,
    options({ repoId: 'web-app', probe: probeOf(), fetchImpl: model.fetchImpl }))
  assert.equal(otherRepo.cacheHit, false)
  assert.equal(model.calls(), 4)
})

test('the per-poll budget stops a polling loop after maxPerPoll calls', async () => {
  reset()
  const model = counting(answerOf('a'))
  const cfg = config({ dispatch: { cacheSeconds: 0, maxPerPoll: 1 } })
  const first = await resolveDispatch(ticket({ title: '第一单' }), cfg, threeBots(),
    options({ probe: probeOf(), fetchImpl: model.fetchImpl }))
  const second = await resolveDispatch(ticket({ title: '第二单' }), cfg, threeBots(),
    options({ probe: probeOf(), fetchImpl: model.fetchImpl }))
  assert.equal(model.calls(), 1)
  assert.equal(first.source, 'pick')
  assert.equal(second.source, 'default')
  assert.equal(second.degraded, 'pick-unavailable')
  assert.equal(second.botId, 'generalist')
  assert.match(second.reason, /额度/)
})

test('pick-none: the model says no bot fits, so the default runs and the reason is kept', async () => {
  reset()
  const result = await resolveDispatch(ticket(), config(), threeBots(), options({
    probe: probeOf(), fetchImpl: answerOf({ botId: null, probabilities: { __none__: 0.6 } }),
  }))
  assert.equal(result.source, 'default')
  assert.equal(result.degraded, 'pick-none')
  assert.equal(result.botId, 'generalist')
  assert.match(result.reason, /决策模型认为都不合适（p=0.60）/)
  assert.match(result.reason, /回退 generalist/)
})

test('pick-failed: a malformed answer degrades instead of guessing, and is never cached', async () => {
  const contents = [{}, { choice: '' }, { choice: 7 }]
  for (const content of contents) {
    reset()
    const result = await resolveDispatch(ticket(), config(), threeBots(), options({
      probe: probeOf(), fetchImpl: pickAnswerOf(content),
    }))
    assert.equal(result.source, 'default', String(content))
    assert.equal(result.degraded, 'pick-failed', String(content))
    assert.equal(result.botId, 'generalist')
    assert.match(result.reason, /决策模型调用失败/)
    assert.equal(dispatchCacheSize(), 0, 'a failed call leaves no cache entry')
  }
})

test('pick-invalid: an id outside the candidate set is refused, not snapped to the closest bot', async () => {
  reset()
  const result = await resolveDispatch(ticket(), config(), threeBots(), options({
    probe: probeOf({ a: 'missing' }), fetchImpl: answerOf('ghost'),
  }))
  assert.equal(result.source, 'default')
  assert.equal(result.degraded, 'pick-invalid')
  assert.equal(result.botId, 'generalist')
  assert.match(result.reason, /候选之外/)
})

test('pick-unavailable: missing settings, HTTP, empty, timeout and network all degrade before a pick', async () => {
  reset()
  for (const decision of [{ endpoint: '' }, { model: '' }]) {
    const { fetchImpl, calls } = counting(answerOf('a'))
    const result = await resolveDispatch(ticket(), config({ decision }), threeBots(),
      options({ probe: probeOf(), fetchImpl }))
    assert.equal(calls(), 0, 'unconfigured model is not called')
    assert.equal(result.source, 'default')
    assert.equal(result.degraded, 'pick-unavailable')
    assert.equal(result.botId, 'generalist')
    assert.match(result.reason, /决策模型未配置/)
  }

  const failures = [
    [async () => ({ ok: false, status: 500, json: async () => ({ message: 'boom' }) }), /HTTP 500：boom/],
    [async () => ({ ok: true, json: async () => ({ answers: {} }) }), /没有 pick 答案/],
    [async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error }, /超时/],
    [async () => { throw new Error('ECONNREFUSED') }, /模型调用失败：ECONNREFUSED/],
  ]
  for (const [fetchImpl, pattern] of failures) {
    reset()
    const result = await resolveDispatch(ticket(), config(), threeBots(), options({ probe: probeOf(), fetchImpl }))
    assert.equal(result.source, 'default')
    assert.equal(result.degraded, 'pick-unavailable', String(pattern))
    assert.equal(result.botId, 'generalist')
    assert.match(result.reason, pattern)
  }
})

test('no candidate: every backend is skipped, the default bot still runs, and the reason says why', async () => {
  reset()
  const result = await resolveDispatch(ticket(), config(), threeBots(), options({
    probe: probeOf({ generalist: 'unverified', a: 'missing', b: 'checking' }),
  }))
  assert.equal(result.source, 'default')
  assert.equal(result.degraded, 'no-candidate')
  assert.equal(result.botId, 'generalist')
  assert.deepEqual(result.candidates, [])
  assert.deepEqual(result.skipped.map(item => item.state), ['unverified', 'missing', 'checking'])
  assert.deepEqual(result.skipped.map(item => item.id), ['generalist', 'a', 'b'])
  assert.match(result.reason, /没有后端可用的 Bot/)
  assert.match(result.reason, /回退 generalist/)

  // An empty store has nothing to fall back to: the record still says why.
  const empty = await resolveDispatch(ticket(), config(), [], options({ probe: probeOf() }))
  assert.equal(empty.botId, null)
  assert.equal(empty.picked, null)
  assert.equal(empty.degraded, 'no-candidate')
  assert.match(empty.reason, /没有后端可用的 Bot/)

  // executor.bot that is not in the store falls back to the first available bot definition.
  const ghost = await resolveDispatch(ticket(), config({ bot: 'ghost' }), [bot('a'), bot('b')],
    options({ probe: probeOf({ a: 'missing', b: 'missing' }) }))
  assert.equal(ghost.botId, 'a')
})

test('the result record carries the full dispatch contract and a config digest', async () => {
  reset()
  const cfg = config()
  const result = await resolveDispatch(ticket(), cfg, threeBots(),
    options({ probe: probeOf(), fetchImpl: answerOf('b') }))
  assert.deepEqual(Object.keys(result).sort(),
    ['because', 'botId', 'cacheHit', 'candidates', 'configDigest', 'degraded', 'picked', 'reason', 'skipped', 'source'])
  assert.equal(result.picked, 'b')
  assert.equal(result.botId, 'b')
  assert.equal(result.reason, '模型按 whenToUse 选 b')
  assert.equal(result.because, '模型按 whenToUse 选 b')
  assert.equal(result.cacheHit, false)
  assert.equal(result.degraded, null)
  assert.deepEqual(result.candidates, ['generalist', 'a', 'b'])
  assert.deepEqual(result.skipped, [])
  assert.match(result.configDigest, /^[0-9a-f]{64}$/)

  // The digest covers the bot store, so changing a whenToUse is a different config — and a different cache key.
  const changed = await resolveDispatch(ticket(), cfg,
    [bot('generalist'), bot('a'), bot('b', { whenToUse: '换了' })],
    options({ probe: probeOf(), fetchImpl: answerOf('b') }))
  assert.notEqual(changed.configDigest, result.configDigest)
})

test('dispatchSummary is one log line naming the pick, its source and any degradation', () => {
  assert.equal(dispatchSummary({ source: 'pick', picked: 'a', degraded: null, cacheHit: false }), 'a <- pick')
  assert.equal(dispatchSummary({ source: 'default', botId: 'generalist', degraded: 'pick-none' }),
    'generalist <- default [pick-none]')
  assert.equal(dispatchSummary({ source: 'pick', picked: 'a', cacheHit: true }), 'a <- pick (cache)')
  assert.equal(dispatchSummary({}), '(none) <- ?')
  assert.equal(dispatchSummary(null), '(none) <- ?')
})

/** A workflow node record: the controller passes id/taskRole/lifecycleStage and the assignment hints. */
function node(overrides = {}) {
  return { id: 'review', taskRole: 'review-code', lifecycleStage: 'testing', deliverable: 'report', ...overrides }
}

test('AC-SDLC-035 node dispatch: an explicit node assignment wins inside the system constraints', async () => {
  reset()
  const model = counting(async () => { throw new Error('the model must not be called') })
  const cfg = config({ repos: [{ id: 'ebs', bot: 'generalist',
    workflow: { nodeBots: { 'review-code': 'a' }, stageBots: { testing: 'b' } } }] })
  const result = await resolveNodeDispatch({ ticket: ticket(), node: node({ botId: 'reviewer' }), config: cfg,
    bots: [bot('generalist'), bot('a'), bot('b'), bot('reviewer')],
    options: options({ probe: probeOf(), fetchImpl: model.fetchImpl }) })
  assert.equal(result.picked, 'reviewer')
  assert.equal(result.source, 'explicit-ticket')
  assert.equal(result.nodeSource, 'node')
  assert.equal(result.because, '节点明确指定')
  assert.equal(model.calls(), 0)
  // Repo node role then stage role: each records which layer chose.
  const byRole = await resolveNodeDispatch({ ticket: ticket(), node: node(), config: cfg,
    bots: [bot('generalist'), bot('a'), bot('b'), bot('reviewer')],
    options: options({ probe: probeOf(), fetchImpl: model.fetchImpl }) })
  assert.equal(byRole.picked, 'a')
  assert.equal(byRole.nodeSource, 'node-bot')
  const byStage = await resolveNodeDispatch({ ticket: ticket(), node: node({ taskRole: 'other' }), config: cfg,
    bots: [bot('generalist'), bot('a'), bot('b'), bot('reviewer')],
    options: options({ probe: probeOf(), fetchImpl: model.fetchImpl }) })
  assert.equal(byStage.picked, 'b')
  assert.equal(byStage.nodeSource, 'stage-bot')
})

test('AC-SDLC-036 node dispatch: a stale explicit assignment parks instead of silently swapping bots', async () => {
  reset()
  const model = counting(async () => { throw new Error('the model must not be called') })
  const cfg = config({ repos: [{ id: 'ebs', workflow: { nodeBots: { 'review-code': 'a' } } }] })
  const blocked = await resolveNodeDispatch({ ticket: ticket(), node: node({ botId: 'ghost' }), config: cfg,
    bots: [bot('generalist'), bot('a')], options: options({ probe: probeOf(), fetchImpl: model.fetchImpl }) })
  assert.equal(blocked.blocked, 'node-explicit')
  assert.equal(blocked.picked, null)
  assert.match(blocked.because, /ghost/)
  // 仓库范围外的指定同样不能静默换人。
  const outside = await resolveNodeDispatch({ ticket: ticket(), node: node({ botId: 'b' }),
    config: config({ repos: [{ id: 'ebs', bots: ['a'] }] }),
    bots: [bot('generalist'), bot('a'), bot('b')], options: options({ probe: probeOf(), fetchImpl: model.fetchImpl }) })
  assert.equal(outside.blocked, 'node-explicit')
  assert.equal(model.calls(), 0)
})

test('AC-SDLC-015/036 node dispatch: no independent fallback, and inheritance only when the node allows it', async () => {
  reset()
  // Independent review: no assignment, allowDefault false, no decision model → wait for reassignment.
  const noDefault = await resolveNodeDispatch({ ticket: ticket(), node: node({ allowDefault: false }),
    config: config(), bots: [bot('generalist'), bot('reviewer')],
    options: options({ probe: probeOf(), decisionToken: undefined }) })
  assert.equal(noDefault.blocked, 'no-default')
  assert.equal(noDefault.picked, null)
  assert.doesNotMatch(String(noDefault.because), /回退/)
  // An implementation node that may inherit the repository bot can use it.
  const inherited = await resolveNodeDispatch({ ticket: ticket(),
    node: node({ id: 'implement', taskRole: 'implement', inheritBot: true, allowDefault: true }),
    config: config({ repos: [{ id: 'ebs', bot: 'generalist' }] }), bots: [bot('generalist'), bot('reviewer')],
    options: options({ probe: probeOf(), decisionToken: undefined }) })
  assert.equal(inherited.picked, 'generalist')
  assert.equal(inherited.nodeSource, 'inherit')
})

test('AC-COLLAB-GOAL-EXEC-01 node dispatch: the linked collaboration instance Bot bypasses the legacy repo range', async () => {
  reset()
  const model = counting(async () => { throw new Error('the model must not be called') })
  const instanceBot = bot('instance:a-1', { name: '调查员' })
  const result = await resolveNodeDispatch({ ticket: ticket({ botOverride: 'instance:a-1' }), node: node(),
    config: config({ repos: [{ id: 'ebs', bots: ['a'] }] }),
    bots: [bot('generalist'), bot('a'), instanceBot],
    options: options({ probe: probeOf(), fetchImpl: model.fetchImpl }) })
  assert.equal(result.picked, 'instance:a-1')
  assert.equal(result.source, 'explicit-ticket')
  assert.equal(result.nodeSource, 'collab-instance')
  assert.equal(model.calls(), 0)
  const stale = await resolveNodeDispatch({ ticket: ticket({ botOverride: 'instance:ghost' }), node: node(),
    config: config({ repos: [{ id: 'ebs', bots: ['a'] }] }), bots: [bot('generalist'), bot('a')],
    options: options({ probe: probeOf(), fetchImpl: model.fetchImpl }) })
  assert.equal(stale.picked, 'a', 'unknown instance override falls back to the regular candidate chain')
})
