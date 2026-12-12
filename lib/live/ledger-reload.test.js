import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InboxStore } from './inbox.js'
import { NotifyStore } from './outbox.js'

for (const [name, Ctor] of [['inbox', InboxStore], ['notify', NotifyStore]]) {
  const rowOf = doc => name === 'inbox' ? doc.items.fixture : doc.items[0]
  async function opened(t) {
    const dir = await mkdtemp(join(tmpdir(), `reload-${name}-`))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const store = new Ctor(dir)
    await store.load()
    await store.atomic(doc => {
      const row = { id: 'fixture', key: 'fixture', status: 'pending', createdAt: new Date().toISOString() }
      if (name === 'inbox') doc.items.fixture = row
      else doc.items.push(row)
    })
    return store
  }
  test(`${name}: reload waits for an in-flight mutation rather than acknowledging lost changes`, async t => {
    const s = await opened(t)
    let entered, release
    const ready = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
    const pending = s.atomic(async doc => { rowOf(doc).status = 'changed'; entered(); await gate })
    await ready
    const loading = s.load()
    const early = await Promise.race([loading.then(() => 'loaded'), new Promise(resolve => setTimeout(() => resolve('waiting'), 25))])
    release()
    await pending
    await loading
    assert.equal(early, 'waiting')
    assert.equal(rowOf(s.state).status, 'changed')
    assert.equal(rowOf(JSON.parse(await readFile(s.file, 'utf8'))).status, 'changed')
  })
  test(`${name}: explicit reopen cannot revive the stopped in-flight mutation`, async t => {
    const s = await opened(t)
    let entered, release
    const ready = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
    const outcome = s.atomic(async doc => { rowOf(doc).status = 'stale'; entered(); await gate }).then(() => 'accepted', error => error)
    await ready
    const closing = s.close()
    const loading = s.load()
    await Promise.race([loading, new Promise(resolve => setTimeout(resolve, 25))])
    release()
    const result = await outcome
    await closing
    await loading
    assert.match(result?.message ?? String(result), /closed|关闭/)
    assert.equal(rowOf(s.state).status, 'pending')
    await s.atomic(doc => { rowOf(doc).status = 'new lifecycle' })
    assert.equal(rowOf(JSON.parse(await readFile(s.file, 'utf8'))).status, 'new lifecycle')
  })
  for (const damage of ['missing', 'corrupt', 'unknown-schema']) test(`${name}: uncertain writes cannot erase ${damage} originals through reload`, async t => {
    const s = await opened(t), bytes = await readFile(s.file, 'utf8'), save = s.save.bind(s)
    s.save = async () => {
      if (damage === 'missing') await rm(s.file)
      else await writeFile(s.file, damage === 'corrupt' ? '{broken' : JSON.stringify({ schemaVersion: 99, items: name === 'inbox' ? {} : [] }))
      throw new Error('uncertain')
    }
    await assert.rejects(s.atomic(doc => { rowOf(doc).status = 'changed' }), /uncertain/)
    s.save = save
    const damaged = damage === 'missing' ? undefined : await readFile(s.file, 'utf8')
    await assert.rejects(s.load())
    if (damage === 'missing') await assert.rejects(readFile(s.file), error => error.code === 'ENOENT')
    else assert.equal(await readFile(s.file, 'utf8'), damaged)
    await writeFile(s.file, bytes)
    await s.load()
    await s.atomic(doc => { rowOf(doc).status = 'recovered' })
    assert.equal(rowOf(JSON.parse(await readFile(s.file, 'utf8'))).status, 'recovered')
  })
}

test('a pristine outbox may reload after its first failed write without inventing a prior durable file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'notify-first-reload-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const s = new NotifyStore(dir)
  await s.load()
  const save = s.save.bind(s)
  s.save = async () => { throw new Error('first write failed') }
  await assert.rejects(s.atomic(doc => { doc.items.push({ id: 'uncommitted', status: 'pending' }) }), /first write failed/)
  s.save = save
  await s.load()
  assert.equal(s.items.length, 0)
  assert.equal(s.durableKnown, false)
  await s.atomic(doc => { doc.items.push({ id: 'confirmed', status: 'pending' }) })
  assert.deepEqual(JSON.parse(await readFile(s.file, 'utf8')).items.map(row => row.id), ['confirmed'])
})
