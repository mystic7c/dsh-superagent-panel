import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
async function fixture(t, executeTicket) {
  const stateDir = await mkdtemp(join(tmpdir(), 'dispatch-lifecycle-'))
  const config = { enabled: false, repo: '/tmp/fixture', octo: { watchChatIds: [] }, executor: { enabled: true } }
  const engine = new Engine({ stateDir, log: () => {}, deps: {
    loadConfig: () => ({ exists: true, config, tokens: {} }), executeTicket,
  } })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  await engine.state.atomic(doc => { for (const id of ['one', 'two']) doc.tickets[id] = { id, status: 'queued', links: {} } })
  return engine
}
test('a stopped dispatch helper never starts a new ticket', async t => {
  const calls = [], engine = await fixture(t, async ({ ticketId }) => { calls.push(ticketId); return { status: 'done' } })
  engine.stop()
  assert.deepEqual(await engine.autoExecute(['one', 'two']), [])
  assert.deepEqual(calls, [])
})
for (const reload of [false, true]) for (const fails of [false, true]) {
  test(`a dispatch batch stops after an in-flight ${fails ? 'failure' : 'success'} across stop${reload ? '/load' : ''}`, async t => {
    let enter, release
    const ready = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
    const calls = [], engine = await fixture(t, async ({ ticketId }) => {
      calls.push(ticketId)
      if (ticketId === 'one') { enter(); await gate; if (fails) throw new Error('fixture executor failed') }
      return { status: 'done' }
    })
    const pending = engine.autoExecute(['one', 'two'])
    await ready
    engine.stop()
    if (reload) await engine.load()
    const before = await readFile(engine.state.file, 'utf8')
    release()
    await pending
    assert.deepEqual(calls, ['one'])
    assert.equal(await readFile(engine.state.file, 'utf8'), before)
    if (reload) {
      assert.deepEqual(await engine.autoExecute(['two']), ['two'])
      assert.deepEqual(calls, ['one', 'two'])
    }
  })
}
