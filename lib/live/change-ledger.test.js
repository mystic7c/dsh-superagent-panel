import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changesOf, ledgerFile, loadLedger, saveLedger, transaction } from './change-ledger.js'

const prepare = { phase: 'prepare', path: '/shared-setting', value: 'on' }
const execute = { phase: 'execute', path: '/business-record', value: 'created' }

async function fixture(t, rows = [prepare, execute]) {
  const root = await mkdtemp(join(tmpdir(), 'change-ledger-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const book = { goal: 'G-000001', rows: changesOf(rows) }
  const data = new Map([
    ['/shared-setting', { value: 'off', tag: '"1"' }],
    ['/business-record', { value: 'none', tag: '"1"' }],
  ])
  const writes = []
  const controls = { lost: false, rejectUndo: false, unreadable: false, afterWrite: () => {} }
  const io = async (path, write) => {
    const current = data.get(path)
    if (write) {
      if (write.tag !== current.tag || (controls.rejectUndo && !write.forward)) throw Error('conditional write rejected')
      const next = { value: write.value, tag: '"' + (writes.length + 2) + '"', key: write.key }
      data.set(path, next)
      writes.push({ path, ...write })
      controls.afterWrite(path, write)
      if (controls.lost) throw Error('reply lost')
      return
    }
    if (controls.unreadable) throw Error('read unavailable')
    return { ...data.get(path) }
  }
  const save = () => saveLedger(root, book)
  return { root, book, data, writes, controls, io, save }
}

test('declaration rejects duplicate resources, invalid phases and unbounded values', () => {
  for (const patch of [{ path: '//host' }, { path: '/../write' }, { phase: 'other' },
    { retainReason: ' ' }, { method: 'POST' }])
    assert.throws(() => changesOf([{ ...prepare, ...patch }]))
  assert.throws(() => changesOf([prepare, prepare]))
})

test('lost write and undo replies are reconciled by readback, then shared setting restores once', async t => {
  const f = await fixture(t)
  f.controls.lost = true
  const tx = transaction(f.book, f.io, f.save)
  await tx.preflight()
  await tx.apply('prepare')
  await tx.apply('execute')
  assert.equal(await tx.restore(), true)
  assert.deepEqual(f.writes.map(row => row.value), ['on', 'created', 'none', 'off'])
  assert.equal(new Set(f.writes.map(row => row.key)).size, 4)
  assert.ok(f.book.rows.every(row => row.state === 'restored' && row.uncertain && row.undoUncertain))
  assert.equal(ledgerFile(f.root, f.book.goal), join(f.root, 'workflow', f.book.goal, 'changes.json'))
  assert.deepEqual((await loadLedger(f.root, f.book.goal)).rows, f.book.rows)
})

test('cancellation after preparation prevents the next operation and still restores', async t => {
  const f = await fixture(t)
  let active = true
  f.controls.afterWrite = (_path, write) => { if (write.value === 'on') active = false }
  const tx = transaction(f.book, f.io, f.save, () => active)
  await tx.preflight()
  await assert.rejects(tx.apply('prepare'), /授权已撤销/)
  assert.equal(await tx.restore(), true)
  assert.deepEqual(f.writes.map(row => row.value), ['on', 'off'])
})

test('external concurrent change remains untouched while this goal restores its own operation', async t => {
  const f = await fixture(t)
  const tx = transaction(f.book, f.io, f.save)
  await tx.preflight()
  await tx.apply('prepare')
  await tx.apply('execute')
  f.data.set('/shared-setting', { value: 'on', tag: '"99"', key: 'external' })
  assert.equal(await tx.restore(), false)
  assert.equal(f.book.rows.find(row => row.path === '/shared-setting').state, 'conflict')
  assert.equal(f.data.get('/shared-setting').key, 'external')
  assert.deepEqual(f.writes.map(row => row.value), ['on', 'created', 'none'])
})

test('unconfirmed intent after a lost read cannot be replayed and restart can compensate it', async t => {
  const f = await fixture(t, [prepare])
  const io = async (path, write) => {
    if (write) {
      await f.io(path, write)
      f.controls.unreadable = true
      throw Error('worker exited after write')
    }
    return f.io(path)
  }
  const tx = transaction(f.book, io, f.save)
  await tx.preflight()
  await assert.rejects(tx.apply('prepare'), /read unavailable/)
  const persisted = await loadLedger(f.root, f.book.goal)
  assert.equal(persisted.rows[0].state, 'intent')
  assert.equal(f.writes.length, 1)
  f.controls.unreadable = false
  const recover = transaction(persisted, f.io, () => saveLedger(f.root, persisted))
  assert.equal(await recover.restore(), true)
  assert.equal(f.writes.length, 2)
  assert.deepEqual(f.writes.map(row => row.value), ['on', 'off'])
})

test('explicit retention keeps the documented value', async t => {
  const f = await fixture(t, [{ ...prepare, retainReason: 'authorized test record' }])
  const tx = transaction(f.book, f.io, f.save)
  await tx.preflight()
  await tx.apply('prepare')
  assert.equal(await tx.restore(), true)
  assert.equal(f.book.rows[0].state, 'retained')
  assert.equal(f.data.get('/shared-setting').value, 'on')
})
