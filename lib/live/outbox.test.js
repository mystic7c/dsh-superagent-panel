import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NotifyStore, SENDING_STALE_MS } from './outbox.js'

const event = (key, type = 'intake', ticketId = 'tkt_a') => ({ key, type, ticketId, ticketCode: 'ABCDE',
  channelId: 'chat-1', channelType: 2, priority: 'normal', data: { title: 'x' } })

async function withStore(run) {
  const dir = await mkdtemp(join(tmpdir(), 'notify-test-'))
  try {
    const store = new NotifyStore(dir)
    await store.load()
    await run(store, dir)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

test('enqueue dedupes by key and skips disabled types', () => withStore(async store => {
  assert.equal(await store.enqueue([event('a'), event('b')], { types: {} }), 2)
  assert.equal(await store.enqueue([event('a'), event('c')], { types: {} }), 1)
  assert.equal(await store.enqueue([event('c')], { types: { intake: false } }), 0)
  assert.deepEqual(store.counts().pending, 3)
}))

test('claimPending claims in order, respects the limit and skips held rows', () => withStore(async store => {
  await store.enqueue([event('a'), event('b'), event('c')])
  const first = await store.claimPending({ limit: 2, now: '2026-12-01T00:00:00.000Z' })
  assert.deepEqual(first.map(item => item.key), ['a', 'b'])
  assert.equal(store.counts().sending, 2)
  await store.markSent(first[0].id, { now: '2026-12-01T00:00:01.000Z' })
  await store.hold(first[1].id, '2026-12-01T00:10:00.000Z')
  const second = await store.claimPending({ limit: 5, now: '2026-12-01T00:05:00.000Z' })
  assert.deepEqual(second.map(item => item.key), ['c'])
  assert.equal(store.counts().sent, 1)
}))

test('sending that outlives its process becomes unknown, never pending', () => withStore(async store => {
  await store.enqueue([event('a')])
  const [row] = await store.claimPending({ now: '2026-12-01T00:00:00.000Z' })
  const recovered = await store.recoverStale(Date.parse('2026-12-01T00:00:00.000Z') + SENDING_STALE_MS + 1)
  assert.equal(recovered, 1)
  assert.equal(store.find(row.id).status, 'unknown')
  assert.equal((await store.claimPending()).length, 0)
}))

test('manual resend re-opens only failed/unknown rows', () => withStore(async store => {
  await store.enqueue([event('a'), event('b')])
  const [a, b] = await store.claimPending({ limit: 2 })
  await store.markSent(a.id)
  await store.markUnknown(b.id, 'timeout')
  assert.equal(await store.resend(a.id), false)
  assert.equal(await store.resend(b.id), true)
  assert.equal(store.find(b.id).status, 'pending')
}))

test('seed records a baseline and survives a reload', () => withStore(async (store, dir) => {
  const seeded = await store.seed([event('a')], { now: '2026-12-01T00:00:00.000Z' })
  assert.equal(seeded, 1)
  assert.equal(store.baselineAt, '2026-12-01T00:00:00.000Z')
  assert.equal(store.counts().seeded, 1)
  const reloaded = new NotifyStore(dir)
  await reloaded.load()
  assert.equal(reloaded.counts().seeded, 1)
  assert.equal(reloaded.baselineAt, '2026-12-01T00:00:00.000Z')
  assert.equal(await reloaded.enqueue([event('a')]), 0)
}))
