import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SignalStore, signalKey } from './signals.js'
import { Engine } from './engine.js'

const item = (id = 'signal') => ({ id, source: 'octo', externalId: id, scopeKey: 'octo:fixture', receivedAt: new Date().toISOString(),
  status: 'pending', payload: { text: 'fixture' }, candidate: { text: 'fixture' }, attempts: 0 })
async function opened(t) {
  const dir = await mkdtemp(join(tmpdir(), 'signal-transaction-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const s = new SignalStore(dir)
  await s.load()
  await s.commit(doc => { doc.items.signal = item(); doc.byKey[signalKey('octo', 'signal')] = 'signal' })
  return s
}

test('failed classification restores raw evidence and original references, then Engine can retry', async t => {
  const s = await opened(t), row = s.get('signal'), payload = row.payload, save = s.save.bind(s)
  const bytes = await readFile(s.file, 'utf8')
  s.save = async () => { throw new Error('disk failed') }
  await assert.rejects(Engine.prototype.markSignal.call({ signals: s }, row, { status: 'processed', decisionId: 'decision' }), /disk failed/)
  assert.equal(s.get('signal'), row)
  assert.equal(row.payload, payload)
  assert.equal(row.status, 'pending')
  assert.equal(row.decisionId, undefined)
  assert.equal(await readFile(s.file, 'utf8'), bytes)
  s.save = save
  await Engine.prototype.markSignal.call({ signals: s }, row, { status: 'processed', decisionId: 'decision' })
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).items.signal.status, 'processed')
})

test('pending classification is invisible to all public signal readers', async t => {
  const s = await opened(t)
  let release, entered
  const started = new Promise(resolve => { entered = resolve })
  const pending = s.commit(async doc => {
    doc.items.signal.status = 'processed'
    entered()
    await new Promise(resolve => { release = resolve })
    throw new Error('cancel classification')
  })
  await started
  for (const row of [s.get('signal'), s.byExternalId('octo', 'signal'), s.all()[0], s.items.signal]) assert.equal(row.status, 'pending')
  release()
  await assert.rejects(pending, /cancel classification/)
  assert.equal(s.get('signal').status, 'pending')
})

test('failed inserts restore both the raw rows and external-id dedupe index', async t => {
  const s = await opened(t), state = s.state, byKey = state.byKey
  const save = s.save.bind(s)
  s.save = async () => { throw new Error('disk failed') }
  await assert.rejects(s.commit(doc => { doc.items.new = item('new'); doc.byKey[signalKey('octo', 'new')] = 'new' }), /disk failed/)
  assert.equal(s.state, state)
  assert.equal(s.state.byKey, byKey)
  assert.equal(s.get('new'), undefined)
  assert.equal(s.byExternalId('octo', 'new'), undefined)
  s.save = save
  await s.commit(doc => { doc.items.new = item('new'); doc.byKey[signalKey('octo', 'new')] = 'new' })
  assert.equal(s.byExternalId('octo', 'new').id, 'new')
})

test('lost acknowledgement retains confirmed signal classification and first label exactly once', async t => {
  const s = await opened(t), save = s.save.bind(s)
  const label = () => s.commit(doc => {
    const row = doc.items.signal
    if (row.labels?.some(label => label.id === 'label')) return row
    row.labels = [...(row.labels ?? []), { id: 'label', label: 'useful' }]
    return row
  })
  s.save = async () => { await save(); throw new Error('lost acknowledgement') }
  await assert.rejects(label(), /lost acknowledgement/)
  assert.equal(s.get('signal').labels.length, 1)
  s.save = save
  await label()
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).items.signal.labels.length, 1)
})

for (const damage of ['missing', 'corrupt', 'other']) test(`unknown signal write (${damage}) blocks writes and cannot reset originals during reload`, async t => {
  const s = await opened(t), bytes = await readFile(s.file, 'utf8'), save = s.save.bind(s)
  s.save = async () => {
    if (damage === 'missing') await rm(s.file)
    else await writeFile(s.file, damage === 'corrupt' ? '{broken' : JSON.stringify({ schemaVersion: 1, items: {}, byKey: {} }))
    throw new Error('uncertain')
  }
  await assert.rejects(s.commit(doc => { doc.items.signal.status = 'processed' }), /uncertain/)
  s.save = save
  await assert.rejects(s.commit(() => {}), /重新加载/)
  if (damage !== 'other') await assert.rejects(s.load())
  await writeFile(s.file, bytes)
  await s.load()
  await s.commit(doc => { doc.items.signal.status = 'ignored' })
  assert.equal(s.get('signal').status, 'ignored')
})

test('retention failure restores pruned rows, dedupe keys and purged payload references', async t => {
  const s = await opened(t)
  await s.commit(doc => {
    for (let i = 0; i < 1999; i++) {
      const row = item(`keep_${i}`)
      doc.items[row.id] = row
      doc.byKey[signalKey(row.source, row.externalId)] = row.id
    }
  })
  const row = s.get('signal'), payload = row.payload, receivedAt = row.receivedAt, save = s.save.bind(s)
  s.save = async () => { const file = s.file; s.file = s.dir; try { await save() } finally { s.file = file } }
  await assert.rejects(s.commit(doc => {
    doc.items.signal.receivedAt = '2020-01-01T00:00:00Z'
    doc.items.new = item('new')
    doc.byKey[signalKey('octo', 'new')] = 'new'
  }))
  assert.equal(s.get('signal'), row)
  assert.equal(row.receivedAt, receivedAt)
  assert.equal(row.payload, payload)
  assert.equal(s.byExternalId('octo', 'signal'), row)
  assert.equal(s.get('new'), undefined)
  s.save = save
})

test('lost acknowledgement after retention adopts the actual swept document', async t => {
  const s = await opened(t), save = s.save.bind(s)
  s.save = async () => { await save(); throw new Error('lost acknowledgement') }
  await assert.rejects(s.commit(doc => { doc.items.signal.receivedAt = '2020-01-01T00:00:00Z' }), /lost acknowledgement/)
  assert.deepEqual(s.get('signal').payload, {})
  assert.ok(s.get('signal').payloadPurgedAt)
  s.save = save
  await s.commit(doc => { doc.items.signal.status = 'ignored' })
  assert.equal(s.get('signal').status, 'ignored')
})

for (const mode of ['queued', 'waiting']) test(`stopped signal writer rejects ${mode} work without replacing a new engine's evidence`, async t => {
  const s = await opened(t), before = JSON.stringify(s.state)
  let release, entered
  const started = new Promise(resolve => { entered = resolve })
  let held, pending
  if (mode === 'queued') {
    held = s.queue(() => new Promise(resolve => { release = resolve; entered() }))
    await started
    pending = s.commit(doc => { doc.items.signal.status = 'processed' })
  } else {
    pending = s.commit(async doc => {
      doc.items.signal.status = 'processed'
      entered()
      await new Promise(resolve => { release = resolve })
    })
    await started
  }
  s.close()
  const replacement = new SignalStore(s.dir)
  await replacement.load()
  await replacement.commit(doc => { doc.items.signal.status = 'ignored' })
  const bytes = await readFile(s.file, 'utf8')
  release()
  if (held) await held
  await assert.rejects(pending, /closed/)
  assert.equal(JSON.stringify(s.state), before)
  assert.equal(await readFile(s.file, 'utf8'), bytes)
  await assert.rejects(s.save(), /closed/)
})

test('signal reload waits behind the active classification and reads its committed result', async t => {
  const s = await opened(t), save = s.save.bind(s)
  let release
  s.save = async () => { await new Promise(resolve => { release = resolve }); await save() }
  const pending = s.commit(doc => { doc.items.signal.status = 'processed' })
  await new Promise(resolve => setImmediate(resolve))
  let loaded = false
  const loading = s.load().then(() => { loaded = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(loaded, false)
  assert.equal(s.get('signal').status, 'pending')
  release()
  await pending
  await loading
  assert.equal(s.get('signal').status, 'processed')
})

test('a non-JSON signal mutation rejects and restores the ledger so later classifications remain usable', async t => {
  const s = await opened(t), row = s.get('signal'), bytes = await readFile(s.file, 'utf8')
  await assert.rejects(s.commit(doc => { doc.items.signal.self = doc.items.signal }), /circular/i)
  assert.equal(s.get('signal'), row)
  assert.equal(row.self, undefined)
  assert.equal(await readFile(s.file, 'utf8'), bytes)
  await s.commit(doc => { doc.items.signal.status = 'ignored' })
  assert.equal(s.get('signal').status, 'ignored')
})
