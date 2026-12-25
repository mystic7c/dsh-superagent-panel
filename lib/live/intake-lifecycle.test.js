import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'

const baseConfig = {
  enabled: true, repo: '/tmp/repo', baseBranch: 'dev', featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', pollSeconds: 10,
  defaultRepo: 'fixture', repos: [{ id: 'fixture', repo: '/tmp/repo', baseBranch: 'dev', featurePrefix: 'feature/',
    worktreeRoot: '/tmp/wt', gitlab: { baseUrl: 'https://fixture.invalid', project: 'fixture/project', targetBranch: 'dev', createMr: 'api' } }],
  octo: { cliPath: '/bin/true', watchChatIds: ['fixture'], channelType: 2, allowSenderIds: ['human'], allowAnyHuman: true,
    requireMention: false, syncLimit: 100, backfill: true, replyPrefix: 'Superagent:' },
  gitlab: { baseUrl: 'https://fixture.invalid', project: 'fixture/project', targetBranch: 'dev', createMr: 'api' },
  eval: { mode: 'rules' }, executor: { enabled: false }, notify: { enabled: false },
}
const message = { eventId: 101, eventType: 'message', messageId: 1001, messageSeq: 1, seq: 1, fromUid: 'human',
  channelId: 'fixture', channelType: 2, contentType: 1, text: '修复：保存时检查必填字段', at: '2026-12-12T00:00:00Z' }

for (const mode of ['events', 'sync']) for (const stage of ['fetch', 'judge', 'shadow']) test(`${mode}: stopped ${stage} continuation cannot consume a batch after Engine reload`, async t => {
  const stateDir = await mkdtemp(join(tmpdir(), `intake-${mode}-${stage}-`))
  const config = { ...baseConfig, octo: { ...baseConfig.octo, intake: mode } }
  let entered, release, paused = false
  const ready = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
  const pause = async () => { if (!paused) { paused = true; entered(); await gate } }
  const acked = [], sent = []
  const client = {
    async pollEvents() { if (stage === 'fetch') await pause(); return { events: [message], identity: { bot_kind: 'user_bot' } } },
    async syncMessages() { if (stage === 'fetch') await pause(); return { messages: [message], identity: { bot_kind: 'user_bot' } } },
    async ack(id) { acked.push(id) },
    async sendText(value) { sent.push(value) },
  }
  const engine = new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config, tokens: { octo: 'fixture' }, error: undefined }), createClient: async () => client,
  } })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  const evaluate = engine.evaluateForIntake.bind(engine), shadow = engine.attachShadow.bind(engine)
  engine.evaluateForIntake = async (...args) => { if (stage === 'judge') await pause(); return evaluate(...args) }
  engine.attachShadow = async (...args) => { if (stage === 'shadow') await pause(); return shadow(...args) }
  const pending = engine.pollOnce({ dryRun: false })
  await Promise.race([ready, pending.then(result => { throw new Error(`ended before ${stage}: ${JSON.stringify(result)}`) })])
  engine.stop()
  await engine.load()
  const stateBytes = await readFile(engine.state.file, 'utf8'), signalBytes = await readFile(engine.signals.file, 'utf8')
  release()
  const result = await pending
  assert.equal(result.error, 'engine is stopped')
  assert.equal(acked.length, 0)
  assert.equal(sent.length, 0)
  assert.equal(Object.keys(engine.state.tickets).length, 0)
  assert.equal(await readFile(engine.state.file, 'utf8'), stateBytes)
  assert.equal(await readFile(engine.signals.file, 'utf8'), signalBytes)
  const fresh = await engine.pollOnce({ dryRun: false })
  assert.equal(fresh.error, undefined)
  assert.equal(fresh.accepted.length, 1)
  assert.equal(Object.keys(engine.state.tickets).length, 1)
  assert.equal(acked.length, mode === 'events' ? 1 : 0)
})

async function fixture(t, mode, rows = [message]) {
  const stateDir = await mkdtemp(join(tmpdir(), `intake-commit-${mode}-`))
  const config = { ...baseConfig, octo: { ...baseConfig.octo, intake: mode } }
  const acked = []
  const client = {
    async pollEvents() { return { events: rows, identity: { bot_kind: 'user_bot' } } },
    async syncMessages() { return { messages: rows, identity: { bot_kind: 'user_bot' } } },
    async ack(id) { acked.push(id) }, async sendText() { throw new Error('unexpected fixture send') },
  }
  const engine = new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config, tokens: { octo: 'fixture' }, error: undefined }), createClient: async () => client,
  } })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  return { engine, client, acked }
}

for (const mode of ['events', 'sync']) {
  test(`${mode}: a failed root commit never marks its uncreated Ticket processed in the signal log`, async t => {
    const { engine, acked } = await fixture(t, mode), save = engine.state.save.bind(engine.state)
    engine.state.save = async () => { throw new Error('root write failed') }
    const failed = await engine.pollOnce({ dryRun: false })
    assert.equal(failed.error, 'root write failed')
    assert.equal(Object.keys(engine.state.tickets).length, 0)
    assert.equal(acked.length, 0)
    assert.equal(engine.signals.all()[0].status, 'pending')
    engine.state.save = save
    const retried = await engine.pollOnce({ dryRun: false })
    assert.equal(retried.accepted.length, 1)
    assert.equal(Object.keys(engine.state.tickets).length, 1)
    assert.equal(engine.signals.all()[0].status, 'processed')
  })
  test(`${mode}: an already committed Decision prevents duplicate intake when its signal receipt failed`, async t => {
    const rows = [1, 2, 3].map(seq => ({ ...message, eventId: 100 + seq, messageId: 1000 + seq, messageSeq: seq, seq,
      text: `修复：第 ${seq} 个字段` }))
    const { engine } = await fixture(t, mode, rows), save = engine.signals.save.bind(engine.signals)
    const evaluate = engine.evaluateForIntake.bind(engine)
    let failSecond = true, thirdJudgements = 0
    engine.evaluateForIntake = async (candidate, ...args) => {
      if (candidate.seq === 2 && failSecond) throw new Error('fixture judgement failed')
      if (candidate.seq === 3) thirdJudgements++
      return evaluate(candidate, ...args)
    }
    engine.signals.save = async () => {
      if (Object.values(engine.signals.state.items).some(row => row.candidate?.seq === 3 && row.status === 'processed')) {
        throw new Error('signal receipt failed')
      }
      await save()
    }
    const first = await engine.pollOnce({ dryRun: false })
    assert.equal(first.failed.length, 1)
    assert.equal(Object.keys(engine.state.tickets).length, 2)
    engine.signals.save = save
    failSecond = false
    const retried = await engine.pollOnce({ dryRun: false })
    assert.equal(retried.error, undefined)
    assert.equal(Object.keys(engine.state.tickets).length, 3)
    assert.equal(thirdJudgements, 1)
    assert.equal(engine.signals.all().find(row => row.candidate?.seq === 3).status, 'processed')
  })
}

test('an old poll finally cannot release the busy slot owned by a new Engine lifetime', async t => {
  const { engine, client } = await fixture(t, 'events')
  let enterOld, enterNew, releaseOld, releaseNew, calls = 0
  const oldReady = new Promise(resolve => { enterOld = resolve }), newReady = new Promise(resolve => { enterNew = resolve })
  const oldGate = new Promise(resolve => { releaseOld = resolve }), newGate = new Promise(resolve => { releaseNew = resolve })
  client.pollEvents = async () => {
    const call = ++calls
    if (call === 1) { enterOld(); await oldGate }
    if (call === 2) { enterNew(); await newGate }
    return { events: [message], identity: { bot_kind: 'user_bot' } }
  }
  const old = engine.pollOnce({ dryRun: false })
  await oldReady
  engine.stop()
  await engine.load()
  const fresh = engine.pollOnce({ dryRun: false })
  const started = await Promise.race([newReady.then(() => true), fresh.then(() => false)])
  releaseOld()
  const oldResult = await old
  const stillBusy = engine.polling
  const duplicate = started ? await engine.pollOnce({ dryRun: false }) : undefined
  releaseNew()
  const result = await fresh
  assert.equal(started, true)
  assert.equal(oldResult.error, 'engine is stopped')
  assert.equal(stillBusy, true)
  assert.equal(duplicate.skipped, 'busy')
  assert.equal(result.accepted.length, 1)
  assert.equal(calls, 2)
})

test('intake dedupe uses confirmed Decisions rather than a pending root mutation, including lost acknowledgements', async t => {
  const { engine } = await fixture(t, 'events')
  const signal = await engine.recordSignal(message, 'events', message)
  const decision = { id: 'decision_fixture', signalId: signal.id, kind: 'accept', ticketId: 'ticket_fixture' }
  let entered, release
  const ready = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
  const pending = engine.state.atomic(async doc => {
    doc.decisions[decision.id] = decision
    doc.tickets.ticket_fixture = { id: 'ticket_fixture', status: 'queued' }
    entered()
    await gate
    throw new Error('fixture transaction rejected')
  })
  await ready
  const beforeCommit = await engine.existingSignalFor(message, message)
  release()
  await assert.rejects(pending, /fixture transaction rejected/)
  assert.equal(beforeCommit.status, 'pending')
  assert.equal((await engine.existingSignalFor(message, message)).status, 'pending')
  const save = engine.state.save.bind(engine.state)
  engine.state.save = async () => { await save(); throw new Error('lost root acknowledgement') }
  await assert.rejects(engine.state.atomic(doc => {
    doc.decisions[decision.id] = decision
    doc.tickets.ticket_fixture = { id: 'ticket_fixture', status: 'queued' }
  }), /lost root acknowledgement/)
  engine.state.save = save
  const signalSave = engine.signals.save.bind(engine.signals)
  engine.signals.save = async () => { throw new Error('fixture signal unavailable') }
  assert.equal((await engine.existingSignalFor(message, message)).status, 'processed')
  assert.equal(engine.signals.get(signal.id).status, 'pending', 'the derived dedupe proof is not a claimed signal receipt')
  engine.signals.save = signalSave
  await engine.state.load()
  assert.equal((await engine.existingSignalFor(message, message)).decisionId, decision.id)
  assert.equal(engine.signals.get(signal.id).status, 'processed')
})

test('a stopped shadow queue preserves its completed judgement but cannot start another model call after reload', async t => {
  const { engine } = await fixture(t, 'events')
  const loaded = { ...engine.readConfig(), config: { ...baseConfig, eval: { mode: 'shadow', decision: { concurrency: 1, maxPerPoll: 3 } } } }
  let entered, release, calls = 0
  const ready = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
  engine.judgeFor = () => ({ judge: { model: 'fixture', async judge() {
    calls++
    entered()
    await gate
    return { model: 'fixture', answers: { category: 'repo_task', repoTask: 0.99, risky: 0 }, latencyMs: 1 }
  } } })
  const records = [1, 2, 3].map(id => ({ trigger: { text: `fixture ${id}` }, decision: { kind: 'accept' } }))
  const pending = engine.attachShadow(records, loaded)
  await ready
  engine.stop()
  await engine.load()
  release()
  const result = await pending
  assert.equal(calls, 1)
  assert.equal(result.judged, 1)
  assert.equal(result.skipped, 2)
  assert.ok(records[0].decision.shadow)
  assert.equal(records[1].decision.shadow, undefined)
})
