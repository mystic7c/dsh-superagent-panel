import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LiveState } from './state.js'

async function opened(t) {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-live-atomic-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new LiveState(dir)
  await store.load()
  return store
}

test('failed live state persistence restores cursor, ticket references and array order before retry', async t => {
  const s = await opened(t)
  await s.atomic(state => { state.tickets.ticket = { id: 'ticket', status: 'ready' }; state.ticketOrder = ['ticket'] })
  const state = s.state, ticket = s.tickets.ticket, order = state.ticketOrder, before = JSON.stringify(state)
  const bytes = await readFile(s.file, 'utf8'), save = s.save.bind(s)
  s.save = async () => { const file = s.file; s.file = s.dir; try { await save() } finally { s.file = file } }
  await assert.rejects(s.atomic(value => { value.cursor = 42; value.tickets.ticket.status = 'running'; value.ticketOrder.reverse(); value.ticketOrder.push('dirty') }), error => ['EISDIR', 'ENOTEMPTY'].includes(error.code))
  assert.equal(s.state, state)
  assert.equal(s.tickets.ticket, ticket)
  assert.equal(s.state.ticketOrder, order)
  assert.equal(JSON.stringify(s.state), before)
  assert.equal(await readFile(s.file, 'utf8'), bytes)
  s.save = save
  await s.atomic(value => { value.cursor = 42; value.tickets.ticket.status = 'running' })
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).cursor, 42)
})

test('live state mutator rejection restores removed maps without blocking subsequent transactions', async t => {
  const s = await opened(t), state = s.state, tickets = s.tickets
  const bytes = await readFile(s.file, 'utf8')
  await assert.rejects(s.atomic(value => { value.cursor = 42; delete value.tickets; throw new Error('mutator rejected') }), /mutator rejected/)
  assert.equal(s.state, state)
  assert.equal(s.tickets, tickets)
  assert.equal(s.cursor, 0)
  assert.equal(await readFile(s.file, 'utf8'), bytes)
  await s.atomic(value => { value.cursor = 7 })
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).cursor, 7)
})

test('a committed live state with a lost acknowledgement stays authoritative for idempotent retry', async t => {
  const s = await opened(t), save = s.save.bind(s)
  const action = () => s.atomic(state => {
    if (state.decisions.request) return state.decisions.request
    state.cursor += 42
    state.decisions.request = { id: 'request', result: 'accepted' }
    return state.decisions.request
  })
  s.save = async () => { await save(); throw new Error('acknowledgement lost') }
  await assert.rejects(action(), /acknowledgement lost/)
  assert.equal(s.cursor, 42)
  assert.equal(s.decisions.request.result, 'accepted')
  s.save = save
  await action()
  assert.equal(s.cursor, 42)
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).cursor, 42)
})

test('unknown live write outcomes block further mutations and never auto-repair originals during reload', async t => {
  for (const fault of ['missing', 'corrupt', 'unexpected-valid']) await t.test(fault, async t => {
    const s = await opened(t), original = await readFile(s.file, 'utf8'), files = await readdir(s.dir)
    const save = s.save.bind(s), unrelated = JSON.stringify({ ...JSON.parse(original), cursor: 99 })
    s.save = async () => {
      if (fault === 'missing') await rm(s.file)
      else await writeFile(s.file, fault === 'corrupt' ? '{unknown original' : unrelated)
      throw new Error('unverifiable write')
    }
    await assert.rejects(s.atomic(value => { value.cursor = 42 }), /unverifiable write/)
    assert.equal(s.cursor, 0)
    assert.equal(s.writeBlocked, true)
    s.save = save
    let mutated = false
    await assert.rejects(s.atomic(value => { mutated = true; value.cursor = 50 }), /不可核对|待核对/)
    await assert.rejects(s.save(), /不可核对|待核对/)
    assert.equal(mutated, false)
    if (fault !== 'unexpected-valid') {
      await assert.rejects(s.load())
      assert.equal(s.writeBlocked, true)
      assert.deepEqual((await readdir(s.dir)).filter(name => name !== 'live-state.json'), files.filter(name => name !== 'live-state.json'))
      if (fault === 'missing') await assert.rejects(readFile(s.file), { code: 'ENOENT' })
      else assert.equal(await readFile(s.file, 'utf8'), '{unknown original')
    } else assert.equal(await readFile(s.file, 'utf8'), unrelated)
    await writeFile(s.file, original)
    await s.load()
    assert.equal(s.writeBlocked, false)
    await s.atomic(value => { value.cursor = 7 })
    assert.equal(JSON.parse(await readFile(s.file, 'utf8')).cursor, 7)
  })
})

test('live state reload waits for the pending state transaction instead of replacing its memory', async t => {
  const s = await opened(t), save = s.save.bind(s)
  let enter, resume
  const entered = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { resume = resolve })
  s.save = async () => { enter(); await gate; await save() }
  const pending = s.atomic(value => { value.cursor = 42 })
  await entered
  const reload = s.load()
  await new Promise(resolve => setTimeout(resolve, 25))
  resume()
  await Promise.all([pending, reload])
  assert.equal(s.cursor, 42)
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).cursor, 42)
})
