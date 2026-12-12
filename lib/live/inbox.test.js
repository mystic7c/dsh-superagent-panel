import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InboxStore, emptyInboxState, applyDesiredInbox } from './inbox.js'

async function dir() { return mkdtemp(join(tmpdir(), 'superagent-inbox-')) }

const desired = (key, over = {}) => ({ kind: 'failure', blocking: false, priority: 'normal',
  title: `标题 ${key}`, summary: `摘要 ${key}`, refs: {}, dedupeKey: key, ...over })

test('a fresh store writes schemaVersion 1 and an empty item map', async () => {
  const stateDir = await dir()
  try {
    const store = new InboxStore(stateDir)
    const result = await store.load()
    assert.equal(result.created, true)
    assert.equal(result.corrupt, false)
    assert.deepEqual(emptyInboxState(), { schemaVersion: 1, items: {} })
    const parsed = JSON.parse(await readFile(store.file, 'utf8'))
    assert.equal(parsed.schemaVersion, 1)
    assert.deepEqual(parsed.items, {})
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('failed inbox writes restore references and the same read, resolve or refresh really persists on retry', async t => {
  for (const action of ['read', 'resolve', 'refresh']) await t.test(action, async t => {
    const stateDir = await dir()
    t.after(() => rm(stateDir, { recursive: true, force: true }))
    const store = new InboxStore(stateDir)
    await store.load(); await store.refresh([desired('original')])
    const item = store.byKey('original'), state = store.state, items = store.items
    const before = JSON.stringify(state), disk = await readFile(store.file, 'utf8'), save = store.save.bind(store)
    const invoke = () => action === 'read' ? store.read(item.id, '2026-12-12T00:00:00Z')
      : action === 'resolve' ? store.resolve(item.id, { now: '2026-12-12T00:00:00Z' })
        : store.refresh([desired('original', { summary: 'updated' }), desired('new')])
    store.save = async () => {
      const file = store.file
      store.file = store.dir
      try { await save() } finally { store.file = file }
    }
    await assert.rejects(invoke(), error => ['EISDIR', 'ENOTEMPTY'].includes(error.code))
    assert.equal(store.state, state)
    assert.equal(store.items, items)
    assert.equal(store.byKey('original'), item)
    assert.equal(JSON.stringify(state), before)
    assert.equal(await readFile(store.file, 'utf8'), disk)
    store.save = save
    await invoke()
    const persisted = JSON.parse(await readFile(store.file, 'utf8'))
    if (action === 'read') assert.equal(persisted.items[item.id].readAt, '2026-12-12T00:00:00Z')
    else if (action === 'resolve') assert.equal(persisted.items[item.id].resolvedAt, '2026-12-12T00:00:00Z')
    else { assert.equal(persisted.items[item.id].summary, 'updated'); assert.equal(Object.keys(persisted.items).length, 2) }
  })
})

test('lost inbox acknowledgement reloads durable state before an idempotent retry', async t => {
  const stateDir = await dir()
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const store = new InboxStore(stateDir)
  await store.load(); await store.refresh([desired('original')])
  const item = store.byKey('original'), save = store.save.bind(store)
  store.save = async () => { await save(); throw new Error('lost acknowledgement') }
  await assert.rejects(store.read(item.id, '2026-12-12T00:00:00Z'), /lost acknowledgement/)
  assert.equal(item.readAt, undefined)
  store.save = save
  const persisted = await readFile(store.file, 'utf8')
  const retried = await store.read(item.id, '2026-12-12T01:00:00Z')
  assert.equal(retried.readAt, '2026-12-12T00:00:00Z')
  assert.equal(await readFile(store.file, 'utf8'), persisted)
})

test('inbox mutator rejection restores removed fields and a later transaction still works', async t => {
  const stateDir = await dir()
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const store = new InboxStore(stateDir)
  await store.load(); await store.refresh([desired('original')])
  const item = store.byKey('original'), items = store.items, disk = await readFile(store.file, 'utf8')
  await assert.rejects(store.atomic(state => { item.title = 'dirty'; delete state.items; throw new Error('mutator rejected') }), /mutator rejected/)
  assert.equal(store.items, items)
  assert.equal(store.byKey('original'), item)
  assert.equal(item.title, desired('original').title)
  assert.equal(await readFile(store.file, 'utf8'), disk)
  await store.resolve(item.id)
  assert.ok(JSON.parse(await readFile(store.file, 'utf8')).items[item.id].resolvedAt)
})

test('inbox retry reconciliation never repairs a missing or damaged original', async t => {
  for (const bytes of [null, '{broken', '{"schemaVersion":999,"items":{}}']) await t.test(String(bytes), async t => {
    const stateDir = await dir()
    t.after(() => rm(stateDir, { recursive: true, force: true }))
    const store = new InboxStore(stateDir)
    await store.load(); await store.refresh([desired('original')])
    const item = store.byKey('original'), original = await readFile(store.file, 'utf8'), save = store.save.bind(store)
    store.save = async () => { throw new Error('initial failure') }
    await assert.rejects(store.read(item.id), /initial failure/)
    store.save = save
    if (bytes === null) await rm(store.file)
    else await writeFile(store.file, bytes)
    const files = await readdir(stateDir)
    await assert.rejects(store.read(item.id))
    assert.equal(store.reloadRequired, true)
    assert.deepEqual(await readdir(stateDir), files)
    if (bytes === null) await assert.rejects(readFile(store.file), { code: 'ENOENT' })
    else assert.equal(await readFile(store.file, 'utf8'), bytes)
    await writeFile(store.file, original)
    await store.read(item.id)
    assert.ok(JSON.parse(await readFile(store.file, 'utf8')).items[item.id].readAt)
  })
})

test('inbox write failure also rolls back retention removals before a later successful prune', async t => {
  const stateDir = await dir()
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const store = new InboxStore(stateDir)
  await store.load(); await store.refresh([desired('original')])
  const item = store.byKey('original')
  await store.resolve(item.id)
  const before = JSON.stringify(store.state), disk = await readFile(store.file, 'utf8'), save = store.save.bind(store)
  const future = Date.now() + 100 * 86400000
  t.mock.method(Date, 'now', () => future)
  store.save = async () => { store.prune(); throw new Error('prune write failed') }
  await assert.rejects(store.atomic(state => { state.note = 'new state' }), /prune write/)
  assert.equal(store.byKey('original'), item)
  assert.equal(JSON.stringify(store.state), before)
  assert.equal(await readFile(store.file, 'utf8'), disk)
  store.save = save
  await store.atomic(state => { state.note = 'new state' })
  const persisted = JSON.parse(await readFile(store.file, 'utf8'))
  assert.equal(persisted.items[item.id], undefined)
  assert.equal(persisted.note, 'new state')
})

test('a queued inbox retry persists after the preceding read fails', async t => {
  const stateDir = await dir()
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const store = new InboxStore(stateDir)
  await store.load(); await store.refresh([desired('original')])
  const item = store.byKey('original'), save = store.save.bind(store)
  let first = true
  store.save = async () => { if (first) { first = false; throw new Error('first read failed') }; await save() }
  const results = await Promise.allSettled([store.read(item.id, '2026-12-12T00:00:00Z'), store.read(item.id, '2026-12-12T01:00:00Z')])
  assert.equal(results[0].status, 'rejected')
  assert.equal(results[1].status, 'fulfilled')
  assert.equal(JSON.parse(await readFile(store.file, 'utf8')).items[item.id].readAt, '2026-12-12T01:00:00Z')
})

test('refresh upserts by dedupeKey, keeps readAt/resolvedAt, and auto-resolves missing keys', async () => {
  const stateDir = await dir()
  try {
    const store = new InboxStore(stateDir)
    await store.load()
    const first = await store.refresh([desired('failure:t1:r1'), desired('source:gitlab:p', { kind: 'source', priority: 'high' })])
    assert.equal(first.created, 2)
    assert.equal(Object.keys(store.items).length, 2)
    const item = store.byKey('failure:t1:r1')
    assert.match(item.id, /^ibx_[0-9a-f]{16}$/)
    assert.ok(item.createdAt)
    assert.equal(item.updatedAt, undefined)

    // Mark read + manually resolve, then re-derive the same key: status must survive the upsert.
    await store.read(item.id, '2026-11-07T00:00:00.000Z')
    const readBack = await store.read(item.id)
    assert.equal(readBack.readAt, '2026-11-07T00:00:00.000Z')

    // Content change keeps the row id/createdAt and stamps updatedAt.
    const second = await store.refresh([desired('failure:t1:r1', { summary: '新的摘要' })])
    assert.equal(second.updated, 1)
    assert.equal(second.resolved, 1) // source key vanished
    const updated = store.byKey('failure:t1:r1')
    assert.equal(updated.id, item.id)
    assert.equal(updated.createdAt, item.createdAt)
    assert.equal(updated.summary, '新的摘要')
    assert.equal(updated.readAt, '2026-11-07T00:00:00.000Z')
    const source = store.byKey('source:gitlab:p')
    assert.equal(source.resolvedAction, 'auto')
    assert.ok(source.resolvedAt)

    // A resolved row is not physically deleted and keeps its resolution on an identical refresh.
    const third = await store.refresh([desired('failure:t1:r1', { summary: '新的摘要' })])
    assert.equal(third.changed, false)
    assert.equal(store.byKey('source:gitlab:p').resolvedAt, source.resolvedAt)
    assert.equal(Object.keys(store.items).length, 2)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('refresh is a no-op (no write, no timestamp churn) when the derived set is unchanged', async () => {
  const stateDir = await dir()
  try {
    const store = new InboxStore(stateDir)
    await store.load()
    const saves = []
    const original = store.save.bind(store)
    store.save = async () => { saves.push(1); return original() }
    await store.refresh([desired('engine:last')])
    assert.equal(saves.length, 1)
    const before = await readFile(store.file, 'utf8')
    const result = await store.refresh([desired('engine:last')])
    assert.deepEqual(result, { changed: false, created: 0, updated: 0, resolved: 0, reopened: 0 })
    assert.equal(saves.length, 1)
    assert.equal(await readFile(store.file, 'utf8'), before)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('read and resolve are idempotent and serialized; unknown ids return undefined', async () => {
  const stateDir = await dir()
  try {
    const store = new InboxStore(stateDir)
    await store.load()
    await store.refresh([desired('a'), desired('b')])
    const [a, b] = Object.values(store.items)
    assert.equal(await store.read('missing'), undefined)
    assert.equal(await store.resolve('missing'), undefined)

    const reads = await Promise.all([store.read(a.id), store.read(a.id)])
    assert.equal(reads[0].readAt, reads[1].readAt)
    const resolved = await Promise.all([store.resolve(b.id), store.resolve(b.id, { action: 'manual' })])
    assert.equal(resolved[0].resolvedAt, resolved[1].resolvedAt)
    assert.equal(resolved[0].resolvedAction, 'manual')
    const persisted = JSON.parse(await readFile(store.file, 'utf8'))
    assert.equal(persisted.items[a.id].readAt, reads[0].readAt)
    assert.equal(persisted.items[b.id].resolvedAt, resolved[0].resolvedAt)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a resolved item comes back when its condition recurs or changes, and stays resolved when nothing moved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-inbox-reopen-'))
  try {
    const store = new InboxStore(dir)
    await store.load()
    await store.refresh([{ ...desired('engine:last'), title: '引擎报错', summary: 'octo poll failed' }])
    const item = store.byKey('engine:last')
    await store.resolve(item.id)
    assert.ok(store.byKey('engine:last').resolvedAt)
    // Same complaint, same text: the operator's dismissal holds (a stable dedupeKey must not nag on every refresh).
    const quiet = await store.refresh([{ ...desired('engine:last'), title: '引擎报错', summary: 'octo poll failed' }])
    assert.equal(quiet.reopened, 0)
    assert.ok(store.byKey('engine:last').resolvedAt)
    // A different failure text is a new occurrence: it reopens, unread again.
    const changed = await store.refresh([{ ...desired('engine:last'), title: '引擎报错', summary: 'octo poll failed: ECONNRESET' }])
    assert.equal(changed.reopened, 1)
    assert.equal(store.byKey('engine:last').resolvedAt, undefined)
    assert.equal(store.byKey('engine:last').readAt, undefined)
    // The condition disappears (auto-resolve) and comes back with the same text: still a new occurrence, because the
    // engine stopped deriving it in between — that is the "fixed it, it broke again" case the resolve used to hide.
    const gone = await store.refresh([])
    assert.equal(gone.resolved, 1)
    assert.equal(store.byKey('engine:last').resolvedAction, 'auto')
    const recurred = await store.refresh([{ ...desired('engine:last'), title: '引擎报错', summary: 'octo poll failed: ECONNRESET' }])
    assert.equal(recurred.reopened, 1)
    assert.equal(store.byKey('engine:last').resolvedAt, undefined)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('save bounds retention: resolved rows older than 90 days and totals beyond 500', async () => {
  const stateDir = await dir()
  try {
    const store = new InboxStore(stateDir)
    await store.load()
    const old = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString()
    const recent = new Date().toISOString()
    await store.atomic(doc => {
      doc.items.ibx_oldresolved = { id: 'ibx_oldresolved', dedupeKey: 'old:resolved', kind: 'engine', blocking: false,
        priority: 'info', title: 'old', summary: '', refs: {}, createdAt: old, resolvedAt: old, resolvedAction: 'auto' }
      doc.items.ibx_oldopen = { id: 'ibx_oldopen', dedupeKey: 'old:open', kind: 'engine', blocking: false,
        priority: 'info', title: 'open', summary: '', refs: {}, createdAt: old }
      doc.items.ibx_recent = { id: 'ibx_recent', dedupeKey: 'recent', kind: 'engine', blocking: false,
        priority: 'info', title: 'recent', summary: '', refs: {}, createdAt: recent }
      return true
    })
    assert.equal(store.items.ibx_oldresolved, undefined) // resolved and older than 90 days
    assert.ok(store.items.ibx_oldopen) // unresolved rows are not dropped for age alone
    assert.ok(store.items.ibx_recent)

    // The hard cap keeps the 500 newest rows (resolved rows are evicted before open ones).
    await store.atomic(doc => {
      for (let index = 0; index < 505; index += 1) {
        doc.items[`ibx_${String(index).padStart(16, '0')}`] = { id: `ibx_${String(index).padStart(16, '0')}`,
          dedupeKey: `bulk:${index}`, kind: 'engine', blocking: false, priority: 'info', title: `bulk ${index}`,
          summary: '', refs: {}, createdAt: recent }
      }
      return true
    })
    assert.equal(Object.keys(store.items).length, 500)
    const parsed = JSON.parse(await readFile(store.file, 'utf8'))
    assert.equal(Object.keys(parsed.items).length, 500)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a corrupt inbox file is backed up and replaced by an empty document', async () => {
  const stateDir = await dir()
  try {
    const store = new InboxStore(stateDir)
    await writeFile(store.file, '{ not json', 'utf8')
    const result = await store.load()
    assert.equal(result.created, true)
    assert.equal(result.corrupt, true)
    const files = await readdir(stateDir)
    assert.equal(files.some(name => name.startsWith('inbox.corrupt-')), true)
    assert.deepEqual(store.items, {})
    assert.equal(await store.read('missing'), undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('applyDesiredInbox is pure enough to unit-test the merge rules', () => {
  const doc = emptyInboxState()
  const now = '2026-11-07T00:00:00.000Z'
  const first = applyDesiredInbox(doc, [desired('k1')], now)
  assert.equal(first.created, 1)
  const [item] = Object.values(doc.items)
  assert.equal(item.createdAt, now)
  item.readAt = '2026-11-07T01:00:00.000Z'
  const second = applyDesiredInbox(doc, [desired('k1', { blocking: true })], '2026-11-07T02:00:00.000Z')
  assert.equal(second.updated, 1)
  assert.equal(item.blocking, true)
  assert.equal(item.updatedAt, '2026-11-07T02:00:00.000Z')
  assert.equal(item.readAt, '2026-11-07T01:00:00.000Z')
  // Duplicated keys inside one derived list collapse to one item.
  applyDesiredInbox(doc, [desired('k2'), desired('k2', { title: 'later' })], now)
  assert.equal(Object.values(doc.items).filter(entry => entry.dedupeKey === 'k2').length, 1)
  assert.equal(doc.items[Object.values(doc.items).find(entry => entry.dedupeKey === 'k2').id].title, 'later')
  // A second row that already shares a key (for example from an older writer) can never be the canonical one, so a
  // refresh while its key is still derived must resolve it; otherwise that row stayed open forever (review P2).
  const canonical = Object.values(doc.items).find(entry => entry.dedupeKey === 'k1')
  const duplicate = { ...canonical, id: 'ibx_duplicate0000000', resolvedAt: undefined, resolvedAction: undefined }
  doc.items[duplicate.id] = duplicate
  const third = applyDesiredInbox(doc, [desired('k1'), desired('k2')], '2026-11-07T03:00:00.000Z')
  assert.equal(third.resolved, 1)
  assert.equal(duplicate.resolvedAction, 'auto')
  assert.ok(duplicate.resolvedAt)
  assert.equal(canonical.resolvedAt, undefined)
})

test('a closed inbox store keeps the last snapshot and leaves no temp file (review P2)', async () => {
  const stateDir = await dir()
  try {
    const store = new InboxStore(stateDir)
    await store.load()
    await store.atomic(doc => { doc.items.one = { id: 'one', kind: 'failure', title: 't', summary: 's', refs: {},
      dedupeKey: 'k', createdAt: new Date().toISOString() } })
    const before = await readFile(join(stateDir, 'inbox.json'), 'utf8')
    // The engine closes the ledger on stop(); a refresh still in flight must not overwrite the snapshot the panel shows.
    store.close()
    await assert.rejects(store.atomic(doc => { doc.items.two = { id: 'two', kind: 'failure', title: 't2', summary: 's2', refs: {},
      dedupeKey: 'k2', createdAt: new Date().toISOString() } }), /closed/)
    assert.equal(store.state.items.two, undefined)
    assert.equal(await readFile(join(stateDir, 'inbox.json'), 'utf8'), before)
    // The temp name used to collide on `<pid>-<ms>`; both the successful and the abandoned write must clean up after
    // themselves (writeFileDurable writes `<file>.<pid>-<ms>-<random>.tmp`).
    assert.deepEqual((await readdir(stateDir)).filter(name => name.endsWith('.tmp')), [])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})
