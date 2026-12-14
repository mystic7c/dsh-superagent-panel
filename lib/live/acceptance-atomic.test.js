import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcceptanceStore } from './acceptance.js'
import { Engine } from './engine.js'

async function opened(t) {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-acceptance-atomic-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new AcceptanceStore(dir)
  await store.load()
  await store.update('ticket', row => { row.status = 'verifying'; row.rounds = [{ id: 'round', status: 'verifying' }]; return row })
  return store
}

test('a failed delivered write stays verifying and the Engine retry actually commits delivery', async t => {
  const s = await opened(t), row = s.get('ticket'), round = row.rounds[0], rounds = row.rounds
  const before = JSON.stringify(s.state), bytes = await readFile(s.file, 'utf8'), write = s.write.bind(s)
  s.write = async () => { const file = s.file; s.file = s.dir; try { await write() } finally { s.file = file } }
  const delivered = () => Engine.prototype.markAcceptanceDelivered.call({ acceptance: s }, 'ticket')
  await assert.rejects(delivered(), error => ['EISDIR', 'ENOTEMPTY'].includes(error.code))
  assert.equal(s.get('ticket'), row)
  assert.equal(row.rounds, rounds)
  assert.equal(row.rounds[0], round)
  assert.equal(JSON.stringify(s.state), before)
  assert.equal(await readFile(s.file, 'utf8'), bytes)
  s.write = write
  await delivered()
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).items.ticket.rounds[0].status, 'delivered')
})

test('a failed Engine human decision never appears accepted in memory or on disk', async t => {
  const s = await opened(t), bytes = await readFile(s.file, 'utf8'), write = s.write.bind(s)
  const engine = { acceptance: s, state: { tickets: { ticket: { title: 'local fixture' } } } }
  s.write = async () => { throw new Error('decision write failed') }
  await assert.rejects(Engine.prototype.recordAcceptanceDecision.call(engine, 'ticket', { ok: true, note: 'fixture only' }), /decision write/)
  assert.equal(s.get('ticket').status, 'verifying')
  assert.equal(s.get('ticket').acceptedAt, undefined)
  assert.equal(s.get('ticket').rounds[0].userDecision, undefined)
  assert.equal(await readFile(s.file, 'utf8'), bytes)
  s.write = write
  await Engine.prototype.recordAcceptanceDecision.call(engine, 'ticket', { ok: true, note: 'fixture only' })
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).items.ticket.status, 'accepted')
})

test('failed acceptance inserts and rejected mutators restore the original graph and keep the queue usable', async t => {
  const s = await opened(t), row = s.get('ticket'), items = s.state.items, bytes = await readFile(s.file, 'utf8'), write = s.write.bind(s)
  s.write = async () => { throw new Error('insert write failed') }
  await assert.rejects(s.save({ ticketId: 'new-ticket', status: 'accepted', rounds: [] }), /insert write/)
  assert.equal(s.get('new-ticket'), undefined)
  assert.equal(s.state.items, items)
  s.write = write
  await assert.rejects(s.update('ticket', value => { value.status = 'accepted'; delete value.rounds; throw new Error('mutator rejected') }), /mutator rejected/)
  assert.equal(s.get('ticket'), row)
  assert.equal(row.status, 'verifying')
  assert.equal(row.rounds[0].status, 'verifying')
  assert.equal(await readFile(s.file, 'utf8'), bytes)
  await s.save({ ticketId: 'new-ticket', status: 'unverified', rounds: [] })
  assert.ok(JSON.parse(await readFile(s.file, 'utf8')).items['new-ticket'])
})

test('lost delivery acknowledgement retains the durable result and its original completion time', async t => {
  const s = await opened(t), write = s.write.bind(s)
  s.write = async () => { await write(); throw new Error('acknowledgement lost') }
  await assert.rejects(Engine.prototype.markAcceptanceDelivered.call({ acceptance: s }, 'ticket'), /acknowledgement lost/)
  assert.equal(s.get('ticket').rounds[0].status, 'delivered')
  const bytes = await readFile(s.file, 'utf8')
  s.write = write
  await Engine.prototype.markAcceptanceDelivered.call({ acceptance: s }, 'ticket')
  assert.equal(await readFile(s.file, 'utf8'), bytes)
})

test('unverifiable acceptance outcomes block writes and reload does not repair missing or damaged originals', async t => {
  for (const fault of ['missing', 'corrupt', 'unexpected-valid']) await t.test(fault, async t => {
    const s = await opened(t), original = await readFile(s.file, 'utf8'), files = await readdir(s.dir), write = s.write.bind(s)
    const unrelated = JSON.stringify({ ...JSON.parse(original), unrelated: true })
    s.write = async () => {
      if (fault === 'missing') await rm(s.file)
      else await writeFile(s.file, fault === 'corrupt' ? '{unknown acceptance' : unrelated)
      throw new Error('unverifiable write')
    }
    await assert.rejects(s.update('ticket', row => { row.status = 'accepted' }), /unverifiable write/)
    assert.equal(s.get('ticket').status, 'verifying')
    assert.equal(s.writeBlocked, true)
    s.write = write
    await assert.rejects(s.update('ticket', row => { row.status = 'accepted' }), /不可核对|待核对/)
    await assert.rejects(s.write(), /不可核对|待核对/)
    if (fault !== 'unexpected-valid') await assert.rejects(s.load())
    assert.deepEqual((await readdir(s.dir)).filter(name => name !== 'acceptance.json'), files.filter(name => name !== 'acceptance.json'))
    if (fault === 'missing') await assert.rejects(readFile(s.file), { code: 'ENOENT' })
    else assert.equal(await readFile(s.file, 'utf8'), fault === 'corrupt' ? '{unknown acceptance' : unrelated)
    await writeFile(s.file, original)
    await s.load()
    assert.equal(s.writeBlocked, false)
    await s.update('ticket', row => { row.status = 'accepted' })
    assert.equal(JSON.parse(await readFile(s.file, 'utf8')).items.ticket.status, 'accepted')
  })
})

test('acceptance reload waits for the pending transaction rather than replacing its changed record', async t => {
  const s = await opened(t), write = s.write.bind(s)
  let enter, resume
  const entered = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { resume = resolve })
  s.write = async () => { enter(); await gate; await write() }
  const pending = s.update('ticket', row => { row.status = 'accepted' })
  await entered
  const reload = s.load()
  await new Promise(resolve => setTimeout(resolve, 25))
  resume()
  await Promise.all([pending, reload])
  assert.equal(s.get('ticket').status, 'accepted')
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).items.ticket.status, 'accepted')
})

test('concurrent delivery retry waits for the first failing write and readers see only committed acceptance', async t => {
  const s = await opened(t), write = s.write.bind(s)
  let enter, resume, first = true
  const entered = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { resume = resolve })
  s.write = async () => { if (first) { first = false; enter(); await gate; throw new Error('first delivery failed') }; await write() }
  const delivered = () => Engine.prototype.markAcceptanceDelivered.call({ acceptance: s }, 'ticket')
  const initial = delivered()
  await entered
  assert.equal(s.get('ticket').rounds[0].status, 'verifying')
  assert.equal(s.all()[0].rounds[0].status, 'verifying')
  const retry = delivered()
  resume()
  const results = await Promise.allSettled([initial, retry])
  assert.equal(results[0].status, 'rejected')
  assert.equal(results[1].status, 'fulfilled')
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).items.ticket.rounds[0].status, 'delivered')
})
