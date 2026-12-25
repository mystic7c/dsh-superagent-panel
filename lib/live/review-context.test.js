import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reviewAck } from './reviews.js'
import { Engine } from './engine.js'
async function waiting(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'review-context-'))
  let loaded = { exists: true, config: { enabled: false, repo: '/tmp/repo', octo: { watchChatIds: ['fixture'], allowAnyHuman: true, requireMention: false },
    defaultRepo: 'fixture', repos: [{ id: 'fixture', repo: '/tmp/repo', baseBranch: 'dev',
      gitlab: { project: 'fixture/project', baseUrl: 'https://fixture.invalid', targetBranch: 'dev' } }],
    gitlab: { project: 'fixture/project', baseUrl: 'https://fixture.invalid' }, executor: { enabled: true }, eval: { mode: 'rules' },
    review: { enabled: true, allowSenderIds: ['human'] } }, tokens: {} }
  const engine = new Engine({ stateDir, log: () => {}, deps: { loadConfig: () => loaded } })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  const signal = await engine.recordSignal({ channelId: 'fixture', channelType: 2, fromUid: 'human', contentType: 1,
    messageId: 'fixture', text: '修复：保存时检查必填字段' }, 'sync', {})
  await engine.markSignal(signal, { status: 'ignored', skipReason: 'fixture' })
  const record = { id: 'review-fixture', code: 'AAAA', chatId: 'fixture', channelType: 2, status: 'pending',
    createdAt: new Date().toISOString(), decisionId: 'original-ignore', signalId: signal.id }
  await engine.state.atomic(doc => { doc.decisions['original-ignore'] = { id: 'original-ignore', kind: 'ignore' }; doc.reviews = { [record.id]: record } })
  let enter, release, starts = 0
  const ready = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
  const sent = []
  engine.autoExecute = async () => { starts++; return [] }
  engine.attachShadow = async () => { enter(); await gate; return { judged: 0, failed: 0, skipped: 0 } }
  const pending = engine.handleReviewCommand({ text: '接单 AAAA', channelId: 'fixture', fromUid: 'human' }, loaded.config,
    { async sendText(value) { sent.push(value) } })
  await Promise.race([ready, pending.then(value => { throw new Error(`ended before replay: ${value}`) })])
  return { engine, signal, record, release, pending, sent, starts: () => starts,
    change: mutate => { loaded = structuredClone(loaded); mutate(loaded) } }
}
const edits = [
  ['answered', row => { row.status = 'answered'; row.answer = 'ignore'; row.answeredBy = 'another human' }],
  ['expired', row => { row.status = 'expired' }],
  ['expiry time elapsed', row => { row.expiresAt = '2000-01-01T00:00:00Z' }],
  ['decision identity changed', row => { row.decisionId = 'other-decision' }],
  ['chat changed', row => { row.chatId = 'other-chat' }],
]
for (const [name, edit] of edits) test(`a review ${name} during replay cannot adopt the old answer`, async t => {
  const f = await waiting(t)
  await f.engine.state.atomic(doc => { edit(doc.reviews[f.record.id]) })
  const root = await readFile(f.engine.state.file, 'utf8')
  f.release(); await f.pending
  assert.equal(f.starts(), 0)
  assert.equal(await readFile(f.engine.state.file, 'utf8'), root)
  assert.equal(f.engine.signals.get(f.signal.id).labels?.length ?? 0, 0)
  assert.equal(f.engine.signals.get(f.signal.id).status, 'processed')
  assert.equal(f.sent.some(item => /已开始执行|已写入信号标签/.test(item.content)), false)
})
for (const [name, edit] of [
  ['sender permission revoked', value => { value.config.review.allowSenderIds = [] }],
  ['review disabled', value => { value.config.review.enabled = false }],
  ['configuration unavailable', value => { value.exists = false }],
]) test(`a review respects ${name} before dispatch after replay`, async t => {
  const f = await waiting(t)
  f.change(edit)
  const root = await readFile(f.engine.state.file, 'utf8')
  f.release(); await f.pending
  assert.equal(f.starts(), 0)
  assert.equal(await readFile(f.engine.state.file, 'utf8'), root)
  assert.equal(f.engine.signals.get(f.signal.id).labels?.length ?? 0, 0)
  assert.equal(f.engine.signals.get(f.signal.id).status, 'processed')
})
test('a removed review cannot dispatch or label its prior signal', async t => {
  const f = await waiting(t)
  await f.engine.state.atomic(doc => { delete doc.reviews[f.record.id] })
  const root = await readFile(f.engine.state.file, 'utf8')
  f.release(); await f.pending
  assert.equal(f.starts(), 0)
  assert.equal(await readFile(f.engine.state.file, 'utf8'), root)
  assert.equal(f.engine.signals.get(f.signal.id).labels?.length ?? 0, 0)
  assert.equal(f.engine.signals.get(f.signal.id).status, 'processed')
})
test('executor permission revoked during replay records the answer without starting work', async t => {
  const f = await waiting(t)
  f.change(value => { value.config.executor.enabled = false })
  f.release(); await f.pending
  assert.equal(f.starts(), 0)
  assert.equal(f.engine.state.state.reviews[f.record.id].status, 'answered')
  assert.equal(f.engine.state.state.reviews[f.record.id].outcome.started, false)
})
test('review metadata edits preserve the active answer and current metadata', async t => {
  const f = await waiting(t)
  await f.engine.state.atomic(doc => { doc.reviews[f.record.id] = { ...doc.reviews[f.record.id], operatorNote: 'keep' } })
  f.release(); await f.pending
  assert.equal(f.starts(), 1)
  assert.equal(f.engine.state.state.reviews[f.record.id].status, 'answered')
  assert.equal(f.engine.state.state.reviews[f.record.id].operatorNote, 'keep')
})

for (const [blocked, answer] of [['not-allowed', 'accept'], ['expired', 'accept'], ['high-risk', 'accept'], ['cleanup', 'ignore'], ['running', 'ignore']]) {
  test(`a ${blocked} review acknowledgement describes the actual blocked outcome`, () => {
    const text = reviewAck({ code: 'AAAA' }, answer, { blocked })
    assert.doesNotMatch(text, /已接单|已忽略/)
    assert.match(text, blocked === 'running' ? /意见已记录/ : answer === 'accept' ? /未接单/ : /未忽略/)
  })
}

test('queued review persistence preserves a newer answer and does not pretend to cancel an earlier dispatch', async t => {
  const f = await waiting(t)
  let unblock, entered
  const gate = new Promise(resolve => { unblock = resolve }), queued = new Promise(resolve => { entered = resolve })
  const atomic = f.engine.state.atomic.bind(f.engine.state)
  const blocking = atomic(async doc => {
    await gate
    doc.reviews[f.record.id] = { ...doc.reviews[f.record.id], status: 'answered', answer: 'ignore', answeredBy: 'new operator' }
  })
  f.engine.state.atomic = mutate => { entered(); return atomic(mutate) }
  f.release()
  await queued
  assert.equal(f.starts(), 1)
  unblock()
  await blocking
  const before = await readFile(f.engine.state.file, 'utf8')
  await f.pending
  assert.equal(await readFile(f.engine.state.file, 'utf8'), before)
  assert.equal(f.engine.signals.get(f.signal.id).labels?.length ?? 0, 0)
  assert.equal(f.sent.length, 0)
  assert.equal(f.engine.state.state.reviews[f.record.id].answer, 'ignore')
  assert.equal(f.engine.state.state.reviews[f.record.id].answeredBy, 'new operator')
})
