import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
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

test('a failed first notification write rolls back memory and the queue accepts a later retry', () => withStore(async store => {
  const state = store.state, items = store.items, save = store.save.bind(store)
  store.save = async () => { const file = store.file; store.file = store.dir; try { await save() } finally { store.file = file } }
  await assert.rejects(store.enqueue([event('first')]), error => ['EISDIR', 'ENOTEMPTY'].includes(error.code))
  assert.equal(store.state, state)
  assert.equal(store.items, items)
  assert.equal(store.items.length, 0)
  store.save = save
  assert.equal(await store.enqueue([event('first'), event('second')]), 2)
  assert.deepEqual(JSON.parse(await readFile(store.file, 'utf8')).items.map(item => item.key), ['first', 'second'])
}))

test('a claim write failure cannot leak sending state or poison the next queued claim', () => withStore(async store => {
  await store.enqueue([event('first')])
  const bytes = await readFile(store.file, 'utf8')
  const save = store.save.bind(store)
  let first = true
  store.save = async () => { if (first) { first = false; throw new Error('claim persistence failed') }; await save() }
  const results = await Promise.allSettled([store.claimPending(), store.claimPending()])
  assert.equal(results[0].status, 'rejected')
  assert.equal(results[1].status, 'fulfilled')
  assert.equal(results[1].value.length, 1)
  assert.equal(results[1].value[0].attempts, 1)
  const disk = JSON.parse(await readFile(store.file, 'utf8'))
  assert.equal(disk.items[0].status, 'sending')
  assert.equal(disk.items[0].attempts, 1)
  assert.notEqual(await readFile(store.file, 'utf8'), bytes)
}))

test('lost notification claim acknowledgement never makes a second send eligible', () => withStore(async store => {
  await store.enqueue([event('first')])
  const row = store.items[0], save = store.save.bind(store)
  store.save = async () => { await save(); throw new Error('claim acknowledgement lost') }
  await assert.rejects(store.claimPending(), /acknowledgement lost/)
  assert.equal(row.status, 'pending')
  store.save = save
  assert.deepEqual(await store.claimPending(), [])
  const disk = JSON.parse(await readFile(store.file, 'utf8'))
  assert.equal(disk.items[0].status, 'sending')
  assert.equal(disk.items[0].attempts, 1)
}))

test('failed sent accounting remains sending or unknown and never auto-resends', () => withStore(async store => {
  await store.enqueue([event('first')])
  const [claimed] = await store.claimPending({ now: '2026-12-01T00:00:00Z' })
  const row = store.find(claimed.id), save = store.save.bind(store), bytes = await readFile(store.file, 'utf8')
  store.save = async () => { throw new Error('post-send accounting failed') }
  await assert.rejects(store.markSent(row.id), /post-send accounting/)
  assert.equal(row.status, 'sending')
  assert.equal(await readFile(store.file, 'utf8'), bytes)
  store.save = save
  assert.deepEqual(await store.claimPending(), [])
  await store.recoverStale(Date.parse('2026-12-01T00:00:00Z') + SENDING_STALE_MS + 1)
  assert.equal(store.find(row.id).status, 'unknown')
  assert.deepEqual(await store.claimPending(), [])
}))

test('notification retry refuses missing or damaged previously persisted originals', async t => {
  for (const content of [null, '{broken', '{"schemaVersion":999,"items":[]}']) await t.test(String(content), () => withStore(async (store, dir) => {
    await store.enqueue([event('first')])
    const original = await readFile(store.file, 'utf8'), save = store.save.bind(store)
    store.save = async () => { throw new Error('write failure') }
    await assert.rejects(store.enqueue([event('second')]), /write failure/)
    store.save = save
    if (content === null) await rm(store.file)
    else await writeFile(store.file, content)
    const files = await readdir(dir)
    await assert.rejects(store.enqueue([event('second')]))
    assert.deepEqual(await readdir(dir), files)
    if (content === null) await assert.rejects(readFile(store.file), { code: 'ENOENT' })
    else assert.equal(await readFile(store.file, 'utf8'), content)
    await writeFile(store.file, original)
    assert.equal(await store.enqueue([event('second')]), 1)
  }))
})

test('closing a notification store prevents old asynchronous writers from overwriting a restarted store', () => withStore(async (store, dir) => {
  await store.enqueue([event('first')])
  await store.close()
  const restarted = new NotifyStore(dir)
  await restarted.load(); await restarted.enqueue([event('new-owner')])
  const bytes = await readFile(store.file, 'utf8')
  await assert.rejects(store.enqueue([event('late-old-owner')]), /关闭|closed/)
  assert.equal(await readFile(store.file, 'utf8'), bytes)
}))

test('lost sent acknowledgement retains the durable sent result without reclassifying it as unknown', () => withStore(async store => {
  await store.enqueue([event('first')])
  const [row] = await store.claimPending({ now: '2026-12-01T00:00:00Z' }), save = store.save.bind(store)
  store.save = async () => { await save(); throw new Error('sent acknowledgement lost') }
  await assert.rejects(store.markSent(row.id), /sent acknowledgement lost/)
  assert.equal(store.find(row.id).status, 'sending')
  store.save = save
  assert.deepEqual(await store.claimPending(), [])
  assert.equal(store.find(row.id).status, 'sent')
  assert.equal(await store.recoverStale(Date.parse('2026-12-01T00:00:00Z') + SENDING_STALE_MS + 1), 0)
}))

test('closing during an asynchronous notification mutation rolls it back before persistence', () => withStore(async store => {
  await store.enqueue([event('first')])
  const state = store.state, items = store.items, bytes = await readFile(store.file, 'utf8')
  let enter, resume
  const entered = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { resume = resolve })
  const operation = store.atomic(async value => { value.lastError = 'dirty'; enter(); await gate; return true })
  await entered
  const rejected = assert.rejects(operation, /关闭|closed/), closing = store.close()
  resume()
  await Promise.all([rejected, closing])
  assert.equal(store.state, state)
  assert.equal(store.items, items)
  assert.equal(store.state.lastError, undefined)
  assert.equal(await readFile(store.file, 'utf8'), bytes)
}))

test('a rejected notification mutator restores existing rows and does not poison the queue', () => withStore(async store => {
  await store.enqueue([event('first')])
  const row = store.items[0], items = store.items, bytes = await readFile(store.file, 'utf8')
  await assert.rejects(store.atomic(state => { row.data.title = 'dirty'; state.items = []; throw new Error('mutation refused') }), /mutation refused/)
  assert.equal(store.items, items)
  assert.equal(store.items[0], row)
  assert.equal(row.data.title, 'x')
  assert.equal(await readFile(store.file, 'utf8'), bytes)
  assert.equal(await store.enqueue([event('second')]), 1)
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

test('seenKeys survive the 500-row ledger trim and a reload', () => withStore(async (store, dir) => {
  const events = Array.from({ length: 520 }, (_, index) => event(`k${index}`))
  assert.equal(await store.enqueue(events), 520)
  assert.equal(store.items.length, 500)
  assert.equal(store.counts().pending, 500)
  assert.equal(store.state.seenKeys.length, 520)
  assert.equal(await store.enqueue(events.slice(0, 30)), 0)
  const reloaded = new NotifyStore(dir)
  await reloaded.load()
  assert.equal(reloaded.items.length, 500)
  assert.equal(reloaded.state.seenKeys.length, 520)
  assert.equal(await reloaded.enqueue(events.slice(0, 30)), 0)
  assert.equal(await reloaded.enqueue([event('brand-new')]), 1)
}))

test('legacy dedupe migration survives a crash save before the backfill and absorbs trimmed history', () => withStore(async (store, dir) => {
  const legacy = { schemaVersion: 1, createdAt: '2026-12-01T00:00:00.000Z', baselineAt: '2026-12-01T00:00:00.000Z',
    items: [event('k0')].map(row => ({ id: 'ntf_legacy', key: row.key, type: row.type, status: 'sent',
      channelId: 'chat-1', channelType: 2, priority: 'normal', createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:01.000Z', sentAt: '2026-12-01T00:00:01.000Z' })), rejections: [] }
  await writeFile(join(dir, 'notify.json'), JSON.stringify(legacy))
  const loaded = new NotifyStore(dir)
  await loaded.load()
  assert.equal(loaded.dedupeMigrated, false)
  assert.equal(loaded.baselineAt, '2026-12-01T00:00:00.000Z')
  // An unrelated durable write (e.g. recoverStale) before absorb must not make the file look migrated.
  await loaded.recoverStale(Date.parse('2026-12-01T00:00:00.000Z'))
  const restarted = new NotifyStore(dir)
  await restarted.load()
  assert.equal(restarted.dedupeMigrated, false)
  const all = Array.from({ length: 520 }, (_, index) => event(`k${index}`))
  assert.equal(await restarted.absorbSeen(all, { now: '2026-12-02T00:00:00.000Z' }), 520)
  assert.equal(restarted.dedupeMigrated, true)
  assert.equal(restarted.state.seenKeys.length, 520)
  const final = new NotifyStore(dir)
  await final.load()
  assert.equal(final.dedupeMigrated, true)
  assert.equal(await final.enqueue(all), 0)
}))

test('seed settles legacy migration so post-baseline events are not silently absorbed', () => withStore(async (store, dir) => {
  const seeded = await store.seed([event('old')], { now: '2026-12-01T00:00:00.000Z' })
  assert.equal(seeded, 1)
  assert.equal(store.dedupeMigrated, true)
  const reloaded = new NotifyStore(dir)
  await reloaded.load()
  assert.equal(reloaded.dedupeMigrated, true)
  assert.equal(reloaded.state.seenKeys.includes('old'), true)
  assert.equal(await reloaded.enqueue([event('new')]), 1)
  assert.equal(reloaded.counts().pending, 1)
}))

test('clearPending backups, drops only pending rows idempotently and keeps sent/failed resend semantics', () => withStore(async (store, dir) => {
  await store.enqueue([event('a'), event('b'), event('c'), event('d')])
  const [a, b, c] = await store.claimPending({ limit: 3, now: '2026-12-01T00:00:00.000Z' })
  await store.markSent(a.id, { now: '2026-12-01T00:00:01.000Z' })
  await store.markFailed(b.id, 'rejected', { now: '2026-12-01T00:00:01.000Z' })
  await store.markUnknown(c.id, 'timeout', { now: '2026-12-01T00:00:01.000Z' })
  await store.enqueue([event('e'), event('f')])
  const pendingBefore = store.items.filter(item => item.status === 'pending').map(item => item.id)
  assert.equal(pendingBefore.length, 3)
  const target = pendingBefore[0]
  const first = await store.clearPending({ ids: [target, 'missing-id', a.id], reason: '  cleanup  ', operator: 'peer-1',
    now: '2026-12-02T00:00:00.000Z' })
  assert.equal(first.dropped, 1)
  assert.equal(first.ignored, 2)
  assert.ok(first.backup?.includes('.bak-'))
  assert.match(await readFile(first.backup, 'utf8'), new RegExp(target))
  const dropped = store.find(target)
  assert.equal(dropped.status, 'dropped')
  assert.equal(dropped.dropReason, 'cleanup')
  assert.equal(dropped.droppedBy, 'peer-1')
  assert.equal(dropped.droppedAt, '2026-12-02T00:00:00.000Z')
  assert.equal(store.find(a.id).status, 'sent')
  assert.equal(store.find(b.id).status, 'failed')
  assert.equal(store.find(c.id).status, 'unknown')
  assert.equal(store.state.lastClear.dropped, 1)
  assert.equal(store.state.lastClear.operator, 'peer-1')

  const backupsAfterFirst = (await readdir(dir)).filter(name => name.startsWith('notify.json.bak-')).length
  const second = await store.clearPending({ now: '2026-12-02T00:00:01.000Z' })
  assert.equal(second.dropped, 2)
  const third = await store.clearPending({ now: '2026-12-02T00:00:02.000Z' })
  assert.equal(third.dropped, 0)
  assert.equal(third.backup, null)
  const backupsAfterThird = (await readdir(dir)).filter(name => name.startsWith('notify.json.bak-')).length
  assert.equal(backupsAfterThird, backupsAfterFirst + 1, 'idempotent zero-target call writes no backup')
  assert.equal(store.find(a.id).status, 'sent')
  assert.equal(store.find(b.id).status, 'failed')
  assert.equal(store.find(c.id).status, 'unknown')
  assert.equal(await store.resend(b.id), true)
  assert.equal(store.find(b.id).status, 'pending')
  assert.equal(await store.resend(a.id), false)
}))
