import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GoalStore } from './goals.js'

async function opened(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'goal-write-outcome-'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const store = new GoalStore({ stateDir })
  await store.load()
  return store
}
const draft = objective => ({ repo: 'fixture', objective })

test('lost goal-open acknowledgement must not reuse its committed identity or erase that goal on the next open', async t => {
  const s = await opened(t), save = s.save.bind(s)
  s.save = async () => { await save(); throw new Error('lost acknowledgement') }
  await assert.rejects(s.open(draft('first goal')), /lost acknowledgement/)
  assert.deepEqual(s.list().map(row => row.objective), ['first goal'])
  assert.equal(s.state.next, 2)
  s.save = save
  const second = await s.open(draft('second goal'))
  assert.equal(second.id, 'G-000002')
  assert.deepEqual(JSON.parse(await readFile(s.file, 'utf8')).goals.map(row => row.objective), ['first goal', 'second goal'])
})

test('lost draft correction acknowledgement preserves the confirmed boundary', async t => {
  const s = await opened(t)
  await s.atomic(doc => { doc.pending.fixture = { key: 'fixture', objective: 'original' } })
  const save = s.save.bind(s)
  s.save = async () => { await save(); throw new Error('lost acknowledgement') }
  await assert.rejects(s.noteDraftCorrection('fixture', 'corrected boundary'), /lost acknowledgement/)
  assert.equal(s.drafts()[0].corrections.length, 1)
  assert.equal(s.drafts()[0].corrections[0].text, 'corrected boundary')
})

for (const damage of ['missing', 'corrupt', 'other']) test(`uncertain root write (${damage}) blocks new actions and refuses destructive reload`, async t => {
  const s = await opened(t)
  const goal = await s.open(draft('existing goal')), bytes = await readFile(s.file, 'utf8'), save = s.save.bind(s)
  s.save = async () => {
    if (damage === 'missing') await rm(s.file)
    else await writeFile(s.file, damage === 'corrupt' ? '{broken' : JSON.stringify({ version: 1, next: 99, goals: [], pending: {} }))
    throw new Error('uncertain')
  }
  await assert.rejects(s.atomic(doc => { doc.next = 42 }), /uncertain/)
  s.save = save
  await assert.rejects(s.open(draft('must wait')), /重新加载/)
  await assert.rejects(s.workflowFor(goal), /重新加载/)
  await assert.rejects(s.saveNotes({ botId: 'fixture', text: 'must wait' }), /重新加载/)
  if (damage !== 'other') await assert.rejects(s.load())
  await writeFile(s.file, bytes)
  await s.load()
  const next = await s.open(draft('after verified recovery'))
  assert.equal(next.id, 'G-000002')
  assert.equal(s.list().length, 2)
})

test('a non-JSON root mutation restores the original document and permits a later goal open', async t => {
  const s = await opened(t), original = s.state, bytes = await readFile(s.file, 'utf8')
  await assert.rejects(s.atomic(doc => { doc.self = doc }), /circular/i)
  assert.equal(s.state, original)
  assert.equal(s.state.self, undefined)
  assert.equal(await readFile(s.file, 'utf8'), bytes)
  assert.equal((await s.open(draft('after serialization failure'))).id, 'G-000001')
})
