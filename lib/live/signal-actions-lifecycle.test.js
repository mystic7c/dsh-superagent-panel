import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { SignalStore } from './signals.js'
async function fixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'signal-action-lifecycle-'))
  const config = { enabled: false, repo: '/tmp/repo', defaultRepo: 'fixture',
    repos: [{ id: 'fixture', repo: '/tmp/repo', baseBranch: 'dev',
      gitlab: { project: 'fixture/project', baseUrl: 'https://fixture.invalid', targetBranch: 'dev' } }],
    octo: { watchChatIds: ['fixture'], allowAnyHuman: true, requireMention: false },
    gitlab: { project: 'fixture/project', baseUrl: 'https://fixture.invalid' }, executor: { enabled: false }, eval: { mode: 'rules' } }
  const engine = new Engine({ stateDir, log: () => { }, deps: { loadConfig: () => ({ exists: true, config, tokens: {} }) } })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }); })
  await engine.load()
  const signal = await engine.recordSignal({ channelId: 'fixture', channelType: 2, fromUid: 'human', contentType: 1, messageId: 'fixture', text: '修复：保存时检查必填字段' }, 'sync', {})
  await engine.markSignal(signal, { status: 'ignored', skipReason: 'fixture' })
  return { engine, signal, config }
}
const actions = { replay: (engine, id) => engine.replaySignal(id), accept: (engine, id) => engine.acceptSignal(id), label: (engine, id) => engine.labelSignal(id, { label: 'correct' }) }
for (const [name, action] of Object.entries(actions)) {
  test(`stopped ${name} action returns without new writes`, async (t) => {
    const { engine, signal } = await fixture(t)
    engine.stop()
    const root = await readFile(engine.state.file, 'utf8'), log = await readFile(engine.signals.file, 'utf8')
    assert.equal((await action(engine, signal.id)).skipped, 'stopped')
    assert.equal(await readFile(engine.state.file, 'utf8'), root)
    assert.equal(await readFile(engine.signals.file, 'utf8'), log)
  })
  test(`${name} waiting for signal load cannot continue in a new lifetime`, async (t) => {
    const { engine, signal } = await fixture(t)
    let enter, release, first = true
    const ready = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; })
    const signalDir = engine.signals.dir
    engine.signals.close()
    engine.signals = new SignalStore(signalDir)
    const load = engine.signals.load.bind(engine.signals)
    engine.signals.load = async () => { await load(); if (first) {
      first = false
      enter()
      await gate
    } }
    const pending = action(engine, signal.id)
    await ready
    engine.stop()
    await engine.load()
    const root = await readFile(engine.state.file, 'utf8'), log = await readFile(engine.signals.file, 'utf8')
    release()
    assert.equal((await pending).skipped, 'stopped')
    assert.equal(await readFile(engine.state.file, 'utf8'), root)
    assert.equal(await readFile(engine.signals.file, 'utf8'), log)
  })
}
for (const fails of [false, true])
  test(`replay after delayed shadow ${fails ? 'failure' : 'success'} cannot update reloaded ledgers`, async (t) => {
    const { engine, signal } = await fixture(t)
    let enter, release
    const ready = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; })
    engine.attachShadow = async (records) => { enter(); await gate; records[0].decision.shadow = { status: fails ? 'error' : 'ok', at: 'fixture' }; return { judged: fails ? 0 : 1, failed: fails ? 1 : 0, skipped: 0 }; }
    const pending = engine.replaySignal(signal.id)
    await ready
    assert.equal(Object.keys(engine.state.tickets).length, 1)
    engine.stop()
    await engine.load()
    const root = await readFile(engine.state.file, 'utf8'), log = await readFile(engine.signals.file, 'utf8')
    release()
    assert.equal((await pending).skipped, 'stopped')
    assert.equal(await readFile(engine.state.file, 'utf8'), root)
    assert.equal(await readFile(engine.signals.file, 'utf8'), log)
    const fresh = await engine.replaySignal(signal.id)
    assert.equal(fresh.signal.status, 'processed')
    assert.equal(Object.keys(engine.state.tickets).length, 1)
  })
test('a replay shadow result is detached until its Root transaction commits', async (t) => {
  const { engine, signal } = await fixture(t)
  let enter, release
  const ready = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; })
  engine.attachShadow = async (records) => { records[0].decision.shadow = { status: 'ok', at: 'fixture' }; enter(); await gate; return { judged: 1, failed: 0, skipped: 0 }; }
  const pending = engine.replaySignal(signal.id)
  await ready
  const row = Object.values(engine.state.decisions).find(row => row.actorKind === 'replay')
  const observed = row.shadow
  release()
  await pending
  assert.equal(observed, undefined)
  assert.equal(engine.state.decisions[row.id].shadow.status, 'ok')
})
test('a review answer waiting on replay cannot start work, label or acknowledge after reload', async (t) => {
  const { engine, signal, config } = await fixture(t)
  config.executor.enabled = true
  config.review = { enabled: true, allowSenderIds: ['human'] }
  const record = { id: 'review-fixture', code: 'AAAA', chatId: 'fixture', channelType: 2, status: 'queued', createdAt: new Date().toISOString(), decisionId: 'original-ignore', signalId: signal.id }
  await engine.state.atomic(doc => { doc.decisions['original-ignore'] = { id: 'original-ignore', kind: 'ignore' }; doc.reviews = { [record.id]: record }; })
  let enter, release, starts = 0, sends = 0
  const ready = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; })
  engine.autoExecute = async () => { starts++; return []; }
  engine.attachShadow = async (records) => { enter(); await gate; records[0].decision.shadow = { status: 'ok' }; return { judged: 1, failed: 0, skipped: 0 }; }
  const pending = engine.handleReviewCommand({ text: '接单 AAAA', channelId: 'fixture', fromUid: 'human' }, config, { async sendText() { sends++; } })
  await ready
  engine.stop()
  await engine.load()
  await engine.state.atomic(doc => { doc.reviews[record.id].status = 'answered'; doc.reviews[record.id].answer = 'ignore'; })
  const root = await readFile(engine.state.file, 'utf8'), log = await readFile(engine.signals.file, 'utf8')
  release()
  await pending
  assert.equal(starts, 0)
  assert.equal(sends, 0)
  assert.equal(await readFile(engine.state.file, 'utf8'), root)
  assert.equal(await readFile(engine.signals.file, 'utf8'), log)
})
test('a stopped review acknowledgement does not start an external send', async (t) => {
  const { engine, config } = await fixture(t)
  let sends = 0
  engine.stop()
  await engine.sendReviewAck({ code: 'AAAA', chatId: 'fixture' }, 'accept', {}, { async sendText() { sends++; } }, config)
  assert.equal(sends, 0)
})

test('both overlapping accepts stop after their signal receipts without borrowing the reloaded dispatcher', async t => {
  const { engine, signal, config } = await fixture(t)
  config.executor.enabled = true
  let enter, release, receipts = 0, starts = 0
  const ready = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
  const mark = engine.markSignal.bind(engine)
  engine.markSignal = async (...args) => {
    const result = await mark(...args)
    if (++receipts === 2) enter()
    await gate
    return result
  }
  engine.autoExecute = async () => { starts++; return [] }
  const first = engine.acceptSignal(signal.id), second = engine.acceptSignal(signal.id)
  await Promise.race([ready, Promise.all([first, second]).then(() => { throw new Error('accepts ended before both receipts') })])
  engine.stop()
  await engine.load()
  const root = await readFile(engine.state.file, 'utf8'), log = await readFile(engine.signals.file, 'utf8')
  release()
  const results = await Promise.all([first, second])
  assert.deepEqual(results.map(item => item.skipped), ['stopped', 'stopped'])
  assert.equal(starts, 0)
  assert.equal(await readFile(engine.state.file, 'utf8'), root)
  assert.equal(await readFile(engine.signals.file, 'utf8'), log)
})
