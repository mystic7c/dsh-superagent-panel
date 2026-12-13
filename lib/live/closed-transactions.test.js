import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LiveState } from './state.js'
import { AcceptanceStore } from './acceptance.js'
import { InboxStore } from './inbox.js'

for (const [name, Ctor] of [['live', LiveState], ['acceptance', AcceptanceStore], ['inbox', InboxStore]]) {
  async function opened(t) {
    const dir = await mkdtemp(join(tmpdir(), `closed-${name}-`))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const store = new Ctor(dir)
    await store.load()
    if (name === 'live') await store.atomic(doc => { doc.cursor = 1 })
    else if (name === 'acceptance') await store.update('ticket', row => { row.status = 'verifying' })
    else await store.atomic(doc => { doc.items.ticket = { id: 'ticket', status: 'verifying' } })
    return store
  }
  const mutate = doc => {
    if (name === 'live') doc.cursor = 42
    else doc.items.ticket.status = 'accepted'
  }
  test(`${name}: close rejects queued and subsequent transactions before calling their mutators`, async t => {
    const store = await opened(t), before = JSON.stringify(store.state), bytes = await readFile(store.file, 'utf8')
    let release, calls = 0
    const held = store.queue(() => new Promise(resolve => { release = resolve }))
    await new Promise(resolve => setImmediate(resolve))
    const pending = store.atomic(doc => { calls++; mutate(doc) })
    store.close()
    release()
    await held
    await assert.rejects(pending, /closed/)
    await assert.rejects(store.atomic(doc => { calls++; mutate(doc) }), /closed/)
    assert.equal(calls, 0)
    assert.equal(JSON.stringify(store.state), before)
    assert.equal(await readFile(store.file, 'utf8'), bytes)
  })
  test(`${name}: close during an async mutation rolls back references and leaves replacement history intact`, async t => {
    const store = await opened(t), original = store.state, before = JSON.stringify(original)
    let release, started
    const ready = new Promise(resolve => { started = resolve })
    const pending = store.atomic(async doc => {
      mutate(doc)
      started()
      await new Promise(resolve => { release = resolve })
    })
    await ready
    store.close()
    const replacement = new Ctor(store.dir)
    await replacement.load()
    await replacement.atomic(doc => {
      if (name === 'live') doc.cursor = 99
      else doc.items.ticket.status = 'rejected'
    })
    const bytes = await readFile(store.file, 'utf8')
    release()
    await assert.rejects(pending, /closed/)
    assert.equal(store.state, original)
    assert.equal(JSON.stringify(store.state), before)
    assert.equal(await readFile(store.file, 'utf8'), bytes)
  })
  test(`${name}: direct persistence after close rejects instead of acknowledging a dropped save`, async t => {
    const store = await opened(t), bytes = await readFile(store.file, 'utf8')
    store.close()
    await assert.rejects(name === 'acceptance' ? store.write() : store.save(), /closed/)
    assert.equal(await readFile(store.file, 'utf8'), bytes)
  })
}
