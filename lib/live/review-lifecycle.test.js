import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'

async function opened(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'review-lifetime-'))
  const engine = new Engine({ stateDir, log: () => {}, deps: {} })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  const records = ['AAAA', 'BBBB'].map((code, i) => ({ id: `review_${i}`, code, chatId: 'fixture', channelType: 2,
    textPreview: 'local fixture', ruleKind: 'accept', status: 'queued', createdAt: new Date().toISOString() }))
  await engine.state.atomic(doc => { doc.reviews = Object.fromEntries(records.map(row => [row.id, row])) })
  return { engine, records, config: engine.readConfig().config }
}
for (const outcome of ['success', 'failure']) test(`a late review send ${outcome} cannot send the next prompt or rewrite reloaded review history`, async t => {
  const { engine, records, config } = await opened(t)
  let entered, release, sends = 0
  const ready = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
  const client = { async sendText() {
    sends++
    entered()
    await gate
    if (outcome === 'failure') throw new Error('fixture late failure')
  } }
  const pending = engine.sendReviewPrompts(records, client, config)
  await ready
  engine.stop()
  await engine.load()
  await engine.state.atomic(doc => { doc.reviews.review_0.status = 'answered'; doc.reviews.review_0.answer = 'accept' })
  const bytes = await readFile(engine.state.file, 'utf8')
  release()
  await pending
  assert.equal(sends, 1)
  assert.equal(await readFile(engine.state.file, 'utf8'), bytes)
  assert.equal(engine.state.state.reviews.review_0.status, 'answered')
  assert.equal(engine.state.state.reviews.review_1.status, 'queued')
})
test('review prompt helper refuses a stopped Engine before any external send', async t => {
  const { engine, records, config } = await opened(t)
  let sends = 0
  engine.stop()
  const result = await engine.sendReviewPrompts(records, { async sendText() { sends++ } }, config)
  assert.equal(result.stopped, true)
  assert.equal(sends, 0)
})

for (const outcome of ['success', 'failure']) test(`a human answer entered during review send ${outcome} remains authoritative in the same lifetime`, async t => {
  const { engine, records, config } = await opened(t)
  let entered, release, sends = 0
  const ready = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
  const pending = engine.sendReviewPrompts(records, { async sendText() {
    const call = ++sends
    if (call === 1) { entered(); await gate; if (outcome === 'failure') throw new Error('fixture first failure') }
  } }, config)
  await ready
  await engine.state.atomic(doc => { doc.reviews.review_0.status = 'answered'; doc.reviews.review_0.answer = 'ignore' })
  release()
  await pending
  assert.equal(sends, 2)
  assert.equal(engine.state.state.reviews.review_0.status, 'answered')
  assert.equal(engine.state.state.reviews.review_0.answer, 'ignore')
  assert.equal(engine.state.state.reviews.review_1.status, 'sent')
})
test('an unavailable client does not convert an answered review into failed or count it as a new failure', async t => {
  const { engine, records, config } = await opened(t)
  await engine.state.atomic(doc => { doc.reviews.review_0.status = 'answered'; doc.reviews.review_0.answer = 'accept' })
  const result = await engine.sendReviewPrompts(records, undefined, config)
  assert.equal(result.failed, 1)
  assert.equal(engine.state.state.reviews.review_0.status, 'answered')
  assert.equal(engine.state.state.reviews.review_1.status, 'failed')
})

for (const status of ['answered', 'expired']) test(`a ${status} review is skipped before the bulk helper starts a new send`, async t => {
  const { engine, records, config } = await opened(t)
  await engine.state.atomic(doc => { doc.reviews.review_0.status = status })
  const sent = []
  const result = await engine.sendReviewPrompts(records, { async sendText(payload) { sent.push(payload) } }, config)
  assert.equal(result.sent, 1)
  assert.equal(sent.length, 1)
  assert.match(sent[0].content, /BBBB/)
  assert.equal(engine.state.state.reviews.review_0.status, status)
})
