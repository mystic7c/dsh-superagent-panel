import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { GoalStore } from './goals.js'
import { WorkflowStore } from './workflow-store.js'

async function opened(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'superagent-stopped-goals-'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const engine = new Engine({ stateDir, log: () => {}, deps: {} })
  await engine.goals.load()
  return { engine, stateDir }
}

test('a stopped Engine cannot commit its waiting goal transaction over a new root index', async t => {
  const { engine, stateDir } = await opened(t), oldState = engine.goals.state
  let enter, resume
  const entered = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { resume = resolve })
  const pending = engine.goals.atomic(async state => { state.next = 42; enter(); await gate })
  await entered
  engine.stop()
  const fresh = new GoalStore({ stateDir })
  await fresh.load(); await fresh.atomic(state => { state.next = 99 })
  const bytes = await readFile(fresh.file, 'utf8')
  const rejected = assert.rejects(pending, error => error.httpStatus === 409)
  resume(); await rejected
  assert.equal(engine.goals.state, oldState)
  assert.equal(oldState.next, 1)
  assert.equal(await readFile(fresh.file, 'utf8'), bytes)
  assert.equal(JSON.parse(bytes).next, 99)
})

test('stopped goal writes reject before mutation while last loaded history remains readable', async t => {
  const { engine } = await opened(t), bytes = await readFile(engine.goals.file, 'utf8')
  engine.stop()
  let mutated = false
  await assert.rejects(engine.goals.atomic(() => { mutated = true }), error => error.httpStatus === 409)
  await assert.rejects(engine.goals.save(), error => error.httpStatus === 409)
  assert.equal(mutated, false)
  assert.deepEqual(engine.goals.list(), [])
  assert.equal(await readFile(engine.goals.file, 'utf8'), bytes)
})

test('a stopped goal service cannot create a fresh workflow store and steal the replacement writer', async t => {
  const { engine, stateDir } = await opened(t)
  engine.stop()
  const replacement = new WorkflowStore({ stateDir, goalId: 'G-000001' })
  await replacement.load(); await replacement.claim('replacement-engine')
  const bytes = await readFile(replacement.file, 'utf8'), entries = await readdir(replacement.dir)
  await assert.rejects(engine.goals.workflowFor({ id: 'G-000001' }), error => error.httpStatus === 409)
  assert.equal(engine.goals.workflowStores.size, 0)
  assert.equal(await readFile(replacement.file, 'utf8'), bytes)
  assert.deepEqual(await readdir(replacement.dir), entries)
  await replacement.atomic(state => { state.summary = 'replacement remains writable' })
})

test('stopping the Engine prevents late mutable note writes without changing the existing note', async t => {
  const { engine } = await opened(t)
  const path = await engine.goals.saveNotes({ botId: 'generalist', text: 'committed note' })
  const bytes = await readFile(path, 'utf8')
  engine.stop()
  await assert.rejects(engine.goals.saveNotes({ botId: 'generalist', text: 'late overwrite' }), error => error.httpStatus === 409)
  assert.equal(await readFile(path, 'utf8'), bytes)
})

test('goal temp files cannot collide for two saves in the same process and millisecond', async t => {
  const { stateDir } = await opened(t)
  const a = new GoalStore({ stateDir }), b = new GoalStore({ stateDir })
  await a.load(); await b.load()
  t.mock.method(Date, 'now', () => 1797056000000)
  a.state.next = 11; b.state.next = 12
  const results = await Promise.allSettled([a.save(), b.save()])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 2)
  assert.ok([11, 12].includes(JSON.parse(await readFile(a.file, 'utf8')).next))
  assert.deepEqual((await readdir(stateDir)).filter(name => name.startsWith('.goals-')), [])
})
