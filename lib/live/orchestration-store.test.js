import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, stat, chmod, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { openKernelStore } from '../orchestration/store.js'

const moduleUrl = new URL('../orchestration/store.js', import.meta.url).href
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kernel-store-'))
  const stores = [], children = []
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { const ended = once(child, 'exit'); child.kill('SIGKILL'); await ended }
    for (const store of stores.reverse()) store.close()
    await rm(root, { recursive: true, force: true })
  })
  return { root, stores, children, async open(opts = {}) {
    const store = await openKernelStore({ root, mode: 'independent', initialize: true, ...opts }); stores.push(store); return store
  } }
}
const isCode = code => error => error?.code === code
const update = (db, sql, ...values) => { const connection = new DatabaseSync(db); try { connection.prepare(sql).run(...values) } finally { connection.close() } }
function fixtureData(store) {
  const db = new DatabaseSync(join(store.root, 'kernel.sqlite'))
  try { db.exec("CREATE TABLE fixture_values (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO fixture_values VALUES (1, 'original')") }
  finally { db.close() }
}
function contender(root) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `import {openKernelStore} from ${JSON.stringify(moduleUrl)};
    try {const store=await openKernelStore({root:process.argv[1],mode:'independent'});console.log(JSON.stringify(store.metadata()));store.close()}
    catch(error){console.log(JSON.stringify({code:error.code,message:error.message}));process.exitCode=2}`, root], { encoding: 'utf8', timeout: 10000 })
}
async function childOwner(f) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import {openKernelStore} from ${JSON.stringify(moduleUrl)};
    const store=await openKernelStore({root:process.argv[1],mode:'independent'});process.send(store.metadata());setInterval(()=>{},1000)`, f.root], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  f.children.push(child)
  let stderr = ''; child.stderr.on('data', bytes => { stderr += bytes })
  const metadata = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`child start timed out: ${stderr}`)), 10000)
    child.once('message', value => { clearTimeout(timer); resolve(value) })
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`child exited ${code}: ${stderr}`)) })
  })
  return { child, metadata }
}

test('new state requires explicit initialization and preserves private permissions', async t => {
  const f = await fixture(t)
  await assert.rejects(() => openKernelStore({ root: f.root, mode: 'independent' }), isCode('KERNEL_NOT_INITIALIZED'))
  const store = await f.open()
  assert.equal(store.metadata().ownerEpoch, 1)
  assert.equal(store.metadata().schemaVersion, 2)
  for (const name of ['kernel.sqlite', 'kernel-owner.sqlite']) assert.equal((await stat(join(f.root, name))).mode & 0o077, 0)
})
test('a live process owns the directory and a second process cannot steal it', async t => {
  const f = await fixture(t), store = await f.open(), before = store.metadata()
  const probe = contender(f.root)
  assert.equal(probe.status, 2, probe.stderr)
  assert.equal(JSON.parse(probe.stdout).code, 'KERNEL_BUSY')
  assert.deepEqual(store.metadata(), before)
})
test('process crash releases the OS lock while the committed owner epoch continues', async t => {
  const f = await fixture(t), first = await f.open(); first.close()
  const { child, metadata } = await childOwner(f)
  assert.equal(metadata.ownerEpoch, 2)
  assert.equal(JSON.parse(contender(f.root).stdout).code, 'KERNEL_BUSY')
  const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited
  const next = await f.open({ initialize: false })
  assert.equal(next.metadata().ownerEpoch, 3)
  assert.notEqual(next.metadata().ownerId, metadata.ownerId)
})
test('ordinary close and reopen retain data and reject the old writer', async t => {
  const f = await fixture(t), first = await f.open(), owner = first.metadata()
  fixtureData(first)
  first.transaction(q => q.run('UPDATE fixture_values SET value = ?', 'committed'))
  first.close(); first.close()
  const second = await f.open({ initialize: false })
  assert.equal(second.metadata().ownerEpoch, owner.ownerEpoch + 1)
  assert.equal(second.transaction(q => q.get('SELECT value FROM fixture_values').value), 'committed')
  assert.throws(() => first.transaction(() => {}), isCode('KERNEL_CLOSED'))
  assert.throws(() => first.metadata(), isCode('KERNEL_CLOSED'))
})
test('canonical directory aliases compete for the same ownership', async t => {
  const f = await fixture(t); await f.open()
  await assert.rejects(() => f.open({ root: join(f.root, '..', f.root.split('/').at(-1)) }), isCode('KERNEL_BUSY'))
})
for (const name of ['live.json', 'live-state.json', 'goals.json']) test(`legacy ${name} requires explicit migration and remains unchanged`, async t => {
  const f = await fixture(t), path = join(f.root, name)
  await writeFile(path, '{"legacy":true}\n')
  await assert.rejects(() => f.open(), isCode('KERNEL_MIGRATION_REQUIRED'))
  assert.equal(await readFile(path, 'utf8'), '{"legacy":true}\n')
})
test('mode mismatch preserves metadata and releases a failed acquisition', async t => {
  const f = await fixture(t), first = await f.open(), owner = first.metadata(); first.close()
  const before = await readFile(join(f.root, 'kernel.sqlite'))
  await assert.rejects(() => f.open({ mode: 'embedded' }), isCode('KERNEL_MODE_MISMATCH'))
  assert.deepEqual(await readFile(join(f.root, 'kernel.sqlite')), before)
  assert.equal((await f.open()).metadata().ownerEpoch, owner.ownerEpoch + 1)
})
for (const pragma of ['user_version = 99', 'application_id = 42']) test(`unknown ${pragma} is rejected before modifying originals`, async t => {
  const f = await fixture(t), store = await f.open(); store.close()
  const path = join(f.root, 'kernel.sqlite'), db = new DatabaseSync(path)
  db.exec(`PRAGMA ${pragma}`); db.close()
  const before = await readFile(path)
  await assert.rejects(() => f.open(), isCode('KERNEL_SCHEMA_UNSUPPORTED'))
  assert.deepEqual(await readFile(path), before)
})
test('epoch exhaustion cannot wrap or reuse ownership', async t => {
  const f = await fixture(t), store = await f.open(); store.close()
  const path = join(f.root, 'kernel.sqlite')
  update(path, 'UPDATE runtime_metadata SET owner_epoch = ? WHERE id = 1', Number.MAX_SAFE_INTEGER)
  await assert.rejects(() => f.open(), isCode('KERNEL_METADATA_INVALID'))
  const db = new DatabaseSync(path)
  try { assert.equal(db.prepare('SELECT owner_epoch FROM runtime_metadata').get().owner_epoch, Number.MAX_SAFE_INTEGER) } finally { db.close() }
})
test('transaction exceptions roll back and scoped query handles cannot escape', async t => {
  const f = await fixture(t), store = await f.open(); let leaked
  fixtureData(store)
  assert.throws(() => store.transaction(q => { leaked = q; q.run('UPDATE fixture_values SET value = ?', 'changed'); throw new Error('injected') }), /injected/)
  assert.equal(store.transaction(q => q.get('SELECT value FROM fixture_values').value), 'original')
  assert.throws(() => leaked.run('UPDATE fixture_values SET value = ?', 'late'), isCode('KERNEL_TRANSACTION_CLOSED'))
})
test('async callbacks roll back before their late continuations can write', async t => {
  const f = await fixture(t), store = await f.open(); fixtureData(store); let continueWork, late
  const barrier = new Promise(resolve => { continueWork = resolve })
  assert.throws(() => store.transaction(async q => {
    q.run('UPDATE fixture_values SET value = ?', 'before await')
    await barrier
    try { q.run('UPDATE fixture_values SET value = ?', 'after await') } catch (error) { late = error }
  }), isCode('KERNEL_ASYNC_TRANSACTION'))
  continueWork(); await new Promise(resolve => setImmediate(resolve))
  assert.equal(late.code, 'KERNEL_TRANSACTION_CLOSED')
  assert.equal(store.transaction(q => q.get('SELECT value FROM fixture_values').value), 'original')
})
test('transaction control and schema changes cannot bypass adapter rollback', async t => {
  const f = await fixture(t), store = await f.open()
  for (const sql of ['COMMIT', 'PRAGMA user_version = 99', 'CREATE TABLE escaped (id INTEGER)', 'ATTACH DATABASE ":memory:" AS escaped']) {
    assert.throws(() => store.transaction(q => q.run(sql)), isCode('KERNEL_SQL_INVALID'))
  }
  assert.equal(store.metadata().ownerEpoch, 1)
})
test('ownership changes fence a live writer before its next transaction', async t => {
  const f = await fixture(t), store = await f.open()
  update(join(f.root, 'kernel.sqlite'), 'UPDATE runtime_metadata SET owner_epoch = owner_epoch + 1 WHERE id = 1')
  let invoked = false
  assert.throws(() => store.transaction(() => { invoked = true }), isCode('KERNEL_FENCED'))
  assert.equal(invoked, false)
})
test('changing ownership inside a transaction rolls back instead of committing a forged owner', async t => {
  const f = await fixture(t), store = await f.open(), before = store.metadata()
  assert.throws(() => store.transaction(q => q.run('UPDATE runtime_metadata SET owner_id = ?', 'forged')), isCode('KERNEL_FENCED'))
  assert.deepEqual(store.metadata(), before)
})
for (const name of ['goals', 'signal-log.json', 'unknown-owner-data']) test(`unmigrated ${name} cannot be mistaken for a fresh directory`, async t => {
  const f = await fixture(t); await writeFile(join(f.root, name), 'retained')
  await assert.rejects(() => f.open(), isCode('KERNEL_MIGRATION_REQUIRED'))
  assert.equal(await readFile(join(f.root, name), 'utf8'), 'retained')
})
test('nested transactions and closing inside a transaction leave its scope intact', async t => {
  const f = await fixture(t), store = await f.open()
  store.transaction(q => {
    assert.throws(() => store.transaction(() => {}), isCode('KERNEL_TRANSACTION_ACTIVE'))
    assert.throws(() => store.close(), isCode('KERNEL_TRANSACTION_ACTIVE'))
    assert.equal(q.get('SELECT owner_epoch FROM runtime_metadata').owner_epoch, 1)
  })
  assert.equal(store.metadata().ownerEpoch, 1)
})
test('a changed schema fences a live writer before invoking application code', async t => {
  const f = await fixture(t), store = await f.open()
  const db = new DatabaseSync(join(f.root, 'kernel.sqlite')); db.exec('PRAGMA user_version = 99'); db.close()
  let invoked = false
  assert.throws(() => store.transaction(() => { invoked = true }), isCode('KERNEL_SCHEMA_UNSUPPORTED'))
  assert.equal(invoked, false)
})
test('a lost commit acknowledgement cannot be reported as a successful rollback', async t => {
  const f = await fixture(t), store = await f.open(), path = join(f.root, 'kernel.sqlite')
  fixtureData(store)
  const original = DatabaseSync.prototype.exec
  let injected = false
  DatabaseSync.prototype.exec = function (sql) {
    const result = original.call(this, sql)
    if (!injected && sql === 'COMMIT') { injected = true; throw new Error('lost acknowledgement') }
    return result
  }
  try {
    assert.throws(() => store.transaction(q => q.run('UPDATE fixture_values SET value = ?', 'actually committed')), isCode('KERNEL_RECONCILIATION_REQUIRED'))
    assert.throws(() => store.transaction(() => {}), isCode('KERNEL_RECONCILIATION_REQUIRED'))
  } finally { DatabaseSync.prototype.exec = original }
  store.close()
  const db = new DatabaseSync(path)
  try { assert.equal(db.prepare('SELECT value FROM fixture_values').get().value, 'actually committed') } finally { db.close() }
})
test('authority connections use WAL, foreign keys and FULL synchronous', async t => {
  const f = await fixture(t), store = await f.open()
  store.transaction(q => {
    assert.equal(q.get('SELECT journal_mode FROM pragma_journal_mode').journal_mode, 'wal')
    assert.equal(q.get('SELECT foreign_keys FROM pragma_foreign_keys').foreign_keys, 1)
    assert.equal(q.get('SELECT synchronous FROM pragma_synchronous').synchronous, 2)
  })
})
test('a public metadata copy cannot rewrite the active ownership identity', async t => {
  const f = await fixture(t), store = await f.open(), original = store.metadata(), copy = store.metadata()
  copy.ownerEpoch += 100; copy.mode = 'embedded'; copy.ownerId = 'changed'
  assert.deepEqual(store.metadata(), original)
})
test('a symlinked root still cannot create a second controller', async t => {
  const f = await fixture(t); await f.open()
  const parent = await mkdtemp(join(tmpdir(), 'kernel-alias-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const alias = join(parent, 'alias'); await symlink(f.root, alias)
  await assert.rejects(() => f.open({ root: alias }), isCode('KERNEL_BUSY'))
})
test('an exposed authority file is refused without changing its contents', async t => {
  const f = await fixture(t), store = await f.open(); store.close()
  const path = join(f.root, 'kernel.sqlite'), before = await readFile(path)
  await chmod(path, 0o644)
  await assert.rejects(() => f.open(), isCode('KERNEL_FILE_UNSAFE'))
  assert.deepEqual(await readFile(path), before)
})
test('a symlinked ownership file cannot redirect writes into another file', async t => {
  const f = await fixture(t), parent = await mkdtemp(join(tmpdir(), 'kernel-protected-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const target = join(parent, 'original'); await writeFile(target, 'protected', { mode: 0o600 })
  await symlink(target, join(f.root, 'kernel-owner.sqlite'))
  await assert.rejects(() => f.open(), isCode('KERNEL_FILE_UNSAFE'))
  assert.equal(await readFile(target, 'utf8'), 'protected')
})
test('an unreadable authority file is retained and startup releases its lock', async t => {
  const f = await fixture(t), path = join(f.root, 'kernel.sqlite')
  await writeFile(path, 'not a SQLite database', { mode: 0o600 })
  await assert.rejects(() => f.open())
  assert.equal(await readFile(path, 'utf8'), 'not a SQLite database')
  // The next attempt reaches the same original error rather than a leaked ownership lock.
  await assert.rejects(() => f.open(), error => error.code !== 'KERNEL_BUSY')
})
test('a known header with missing metadata cannot be overwritten as an empty database', async t => {
  const f = await fixture(t), store = await f.open(); store.close()
  const path = join(f.root, 'kernel.sqlite'), db = new DatabaseSync(path)
  db.exec('DROP TABLE runtime_metadata'); db.close()
  const before = await readFile(path)
  await assert.rejects(() => f.open())
  assert.deepEqual(await readFile(path), before)
})
