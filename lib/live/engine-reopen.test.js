import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'

for (const which of ['state', 'goals']) test(`reopening the same Engine never revives a waiting ${which} transaction from before stop`, async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'engine-reopen-'))
  const engine = new Engine({ stateDir, log: () => {}, deps: {} })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  const store = engine[which], original = JSON.parse(await readFile(store.file, 'utf8'))
  let entered, release
  const ready = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
  const pending = store.atomic(async doc => { if (which === 'state') doc.cursor = 42; else doc.next = 42; entered(); await gate })
  await ready
  engine.stop()
  const reopening = engine.load()
  release()
  await assert.rejects(pending, /closed|停止|生命周期/)
  await reopening
  const persisted = JSON.parse(await readFile(store.file, 'utf8'))
  assert.equal(which === 'state' ? persisted.cursor : persisted.next, which === 'state' ? original.cursor : original.next)
  assert.equal(engine.disposed, false)
  await store.atomic(doc => { if (which === 'state') doc.cursor = 99; else doc.next = 99 })
  const after = JSON.parse(await readFile(store.file, 'utf8'))
  assert.equal(which === 'state' ? after.cursor : after.next, 99)
})

test('an old workflow acquisition stays closed after the Engine reopens and keeps the new cache independent', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workflow-reopen-'))
  const engine = new Engine({ stateDir, log: () => {}, deps: {} })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  const goal = { id: 'G-000001', workflowRef: { template: 'validation-only', contractRevision: 1 } }
  const old = engine.goals.workflowStore(goal)
  await old.load()
  const bytes = await readFile(old.file, 'utf8')
  let release
  const held = old.queue(() => new Promise(resolve => { release = resolve }))
  await new Promise(resolve => setImmediate(resolve))
  const pending = engine.goals.workflowFor(goal)
  engine.stop()
  await engine.load()
  release()
  await held
  await assert.rejects(pending, /生命周期|停止/)
  assert.equal(old.closed, true)
  assert.notEqual(engine.goals.workflowStores.get(goal.id), old)
  assert.equal(await readFile(old.file, 'utf8'), bytes)
})

test('a note write started before stop cannot land after the same Engine begins reopening', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'notes-reopen-'))
  const engine = new Engine({ stateDir, log: () => {}, deps: {} })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  const file = await engine.goals.saveNotes({ botId: 'fixture', text: 'original' })
  const writing = engine.goals.saveNotes({ botId: 'fixture', text: 'stale' })
  engine.stop()
  const reopening = engine.load()
  await assert.rejects(writing, /生命周期|停止/)
  await reopening
  assert.equal(await readFile(file, 'utf8'), 'original\n')
  await engine.goals.saveNotes({ botId: 'fixture', text: 'new lifecycle' })
  assert.equal(await readFile(file, 'utf8'), 'new lifecycle\n')
})
