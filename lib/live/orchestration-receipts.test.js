import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openKernelStore } from '../orchestration/store.js'
import { KernelReceipts } from '../orchestration/receipts.js'
const isCode = code => error => error?.code === code
const context = { principalId: 'local:operator', scope: 'goal:fixture' }
const permit = () => true
const command = { type: 'fixture.update', payload: { value: 'new' } }
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kernel-receipt-')), stores = []
  t.after(async () => { for (const store of stores.reverse()) store.close(); await rm(root, { recursive: true, force: true }) })
  const open = async (opts = {}) => { const store = await openKernelStore({ root, mode: 'independent', initialize: true, ...opts }); stores.push(store); return store }
  const store = await open(), db = new DatabaseSync(join(root, 'kernel.sqlite'))
  try { db.exec("CREATE TABLE fixture_value (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO fixture_value VALUES(1, 'old')") } finally { db.close() }
  const value = store => store.transaction(q => q.get('SELECT value FROM fixture_value').value)
  const count = (store, table) => store.transaction(q => q.get(`SELECT COUNT(*) AS n FROM ${table}`).n)
  const perform = (q, snapshot) => { q.run('UPDATE fixture_value SET value = ?', snapshot.payload.value); return { resultRef: 'fixture:1', value: snapshot.payload.value } }
  const apply = (receipts, overrides = {}) => receipts.apply({ context, requestId: 'request-1', command, authorize: permit, perform, ...overrides })
  return { root, open, store, receipts: new KernelReceipts(store), value, count, perform, apply }
}
test('local state, event and receipt commit together and duplicate contents return the same result', async t => {
  const f = await fixture(t); let calls = 0
  const perform = (...args) => { calls++; return f.perform(...args) }
  const first = f.apply(f.receipts, { perform })
  const second = f.apply(f.receipts, { perform, command: { payload: { value: 'new' }, type: 'fixture.update' } })
  assert.deepEqual(second, first); assert.equal(calls, 1)
  assert.equal(f.value(f.store), 'new'); assert.equal(f.count(f.store, 'events'), 1); assert.equal(f.count(f.store, 'receipts'), 1)
  assert.equal(typeof first.eventSeq, 'string')
})
test('different content under the same request key conflicts without rerunning a mutation', async t => {
  const f = await fixture(t); f.apply(f.receipts)
  assert.throws(() => f.apply(f.receipts, { command: { ...command, payload: { value: 'different' } }, perform() { assert.fail('cannot rerun') } }), isCode('KERNEL_REQUEST_CONFLICT'))
  assert.equal(f.value(f.store), 'new'); assert.equal(f.count(f.store, 'events'), 1)
})
test('principal and scope independently namespace the same request key', async t => {
  const f = await fixture(t)
  for (const key of [context, { ...context, principalId: 'local:other' }, { ...context, scope: 'goal:other' }]) f.apply(f.receipts, { context: key })
  assert.equal(f.count(f.store, 'receipts'), 3)
})
test('restart returns the original durable receipt and does not reapply its business change', async t => {
  const f = await fixture(t), first = f.apply(f.receipts); f.store.close()
  const next = await f.open({ initialize: false }), receipts = new KernelReceipts(next)
  assert.deepEqual(receipts.read({ context, requestId: 'request-1', authorize: permit }), first)
  assert.deepEqual(f.apply(receipts, { perform() { assert.fail('cannot rerun after restart') } }), first)
  assert.equal(f.count(next, 'events'), 1)
})
test('revoked reading cannot reveal a receipt through lookup or duplicate submission', async t => {
  const f = await fixture(t); f.apply(f.receipts)
  const authorize = () => false
  assert.throws(() => f.receipts.read({ context, requestId: 'request-1', authorize }), isCode('KERNEL_NOT_FOUND'))
  assert.throws(() => f.apply(f.receipts, { authorize }), isCode('KERNEL_NOT_FOUND'))
})
test('write revocation refuses new changes but still allows an authorized historical read', async t => {
  const f = await fixture(t), first = f.apply(f.receipts), authorize = ({ operation }) => operation === 'read'
  assert.deepEqual(f.apply(f.receipts, { authorize }), first)
  assert.throws(() => f.apply(f.receipts, { authorize, requestId: 'new-request' }), isCode('KERNEL_ACCESS_DENIED'))
  assert.equal(f.count(f.store, 'receipts'), 1)
})
test('missing or asynchronous authorization cannot start a command', async t => {
  const f = await fixture(t)
  for (const authorize of [undefined, async () => true]) assert.throws(() => f.apply(f.receipts, { authorize }))
  assert.equal(f.value(f.store), 'old'); assert.equal(f.count(f.store, 'receipts'), 0)
})
test('business failure rolls back both state and identity so a real retry can succeed', async t => {
  const f = await fixture(t)
  assert.throws(() => f.apply(f.receipts, { perform(q) { q.run("UPDATE fixture_value SET value = 'failed'"); throw new Error('business failed') } }), /business failed/)
  assert.equal(f.value(f.store), 'old'); assert.equal(f.count(f.store, 'events'), 0); assert.equal(f.count(f.store, 'receipts'), 0)
  f.apply(f.receipts); assert.equal(f.value(f.store), 'new')
})
test('invalid command results roll back state rather than losing a successful mutation receipt', async t => {
  const f = await fixture(t)
  assert.throws(() => f.apply(f.receipts, { perform(q) { q.run("UPDATE fixture_value SET value = 'unreceipted'"); return { invalid: undefined } } }), isCode('KERNEL_REQUEST_INVALID'))
  assert.equal(f.value(f.store), 'old'); assert.equal(f.count(f.store, 'events'), 0)
})
test('async command continuations cannot write after their transaction is refused', async t => {
  const f = await fixture(t); let resume, late
  const barrier = new Promise(resolve => { resume = resolve })
  assert.throws(() => f.apply(f.receipts, { async perform(q) {
    q.run("UPDATE fixture_value SET value = 'before await'"); await barrier
    try { q.run("UPDATE fixture_value SET value = 'late'") } catch (error) { late = error }
    return { ok: true }
  } }), isCode('KERNEL_ASYNC_COMMAND'))
  resume(); await new Promise(resolve => setImmediate(resolve))
  assert.equal(late.code, 'KERNEL_TRANSACTION_CLOSED'); assert.equal(f.value(f.store), 'old'); assert.equal(f.count(f.store, 'receipts'), 0)
})
test('lost commit acknowledgement is resolved by the original receipt after reopening', async t => {
  const f = await fixture(t), original = DatabaseSync.prototype.exec; let injected = false
  DatabaseSync.prototype.exec = function (sql) { const result = original.call(this, sql); if (!injected && sql === 'COMMIT') { injected = true; throw new Error('lost commit acknowledgement') }; return result }
  try { assert.throws(() => f.apply(f.receipts), isCode('KERNEL_RECONCILIATION_REQUIRED')) }
  finally { DatabaseSync.prototype.exec = original }
  f.store.close()
  const next = await f.open({ initialize: false }), receipts = new KernelReceipts(next)
  const receipt = f.apply(receipts, { perform() { assert.fail('the first transaction committed') } })
  assert.equal(receipt.state, 'applied'); assert.equal(f.value(next), 'new'); assert.equal(f.count(next, 'events'), 1)
})
for (const change of ["UPDATE receipts SET result_json = '{}'", "UPDATE events SET scope = 'goal:forged'", 'DELETE FROM events']) test(`inconsistent receipt stays blocked: ${change}`, async t => {
  const f = await fixture(t); f.apply(f.receipts)
  const db = new DatabaseSync(join(f.root, 'kernel.sqlite'), { enableForeignKeyConstraints: false })
  try { db.exec(change) } finally { db.close() }
  assert.throws(() => f.apply(f.receipts, { perform() { assert.fail('cannot reapply an unverifiable receipt') } }), isCode('KERNEL_RECEIPT_CORRUPT'))
})
test('event sequences above Number.MAX_SAFE_INTEGER retain exact decimal string identity', async t => {
  const f = await fixture(t), db = new DatabaseSync(join(f.root, 'kernel.sqlite'))
  try { db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES ('events', ?)").run(9007199254740995n) } finally { db.close() }
  const receipt = f.apply(f.receipts)
  assert.equal(receipt.eventSeq, '9007199254740996')
  assert.deepEqual(f.receipts.read({ context, requestId: 'request-1', authorize: permit }), receipt)
})
test('event sequence exhaustion rolls back the business change and leaves no receipt', async t => {
  const f = await fixture(t), db = new DatabaseSync(join(f.root, 'kernel.sqlite'))
  try { db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES ('events', ?)").run(9223372036854775807n) } finally { db.close() }
  assert.throws(() => f.apply(f.receipts))
  assert.equal(f.value(f.store), 'old'); assert.equal(f.count(f.store, 'receipts'), 0)
})
async function versionOne(t) {
  const root = await mkdtemp(join(tmpdir(), 'kernel-schema1-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const db = new DatabaseSync(join(root, 'kernel.sqlite'))
  db.exec(`CREATE TABLE runtime_metadata (id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL,
    owner_epoch INTEGER NOT NULL CHECK(owner_epoch>=0), owner_id TEXT NOT NULL, started_at TEXT NOT NULL);
    INSERT INTO runtime_metadata VALUES(1,'independent',41,'previous-owner','previous-time');
    PRAGMA application_id = 1398100033; PRAGMA user_version = 1`)
  db.close()
  const { chmod } = await import('node:fs/promises'); await chmod(join(root, 'kernel.sqlite'), 0o600)
  return root
}
test('schema v1 requires explicit upgrade, independently of initialization permission', async t => {
  const root = await versionOne(t), path = join(root, 'kernel.sqlite'), before = await readFile(path)
  await assert.rejects(() => openKernelStore({ root, mode: 'independent', initialize: true }), isCode('KERNEL_UPGRADE_REQUIRED'))
  assert.deepEqual(await readFile(path), before)
  const store = await openKernelStore({ root, mode: 'independent', upgrade: true }); t.after(() => store.close())
  assert.equal(store.metadata().ownerEpoch, 42); assert.equal(store.metadata().schemaVersion, 4)
  assert.equal(store.transaction(q => q.get('SELECT COUNT(*) AS n FROM receipts').n), 0)
})
test('interrupted schema upgrade rolls back its DDL and preserves the old owner', async t => {
  const root = await versionOne(t), path = join(root, 'kernel.sqlite'), original = DatabaseSync.prototype.exec
  DatabaseSync.prototype.exec = function (sql) { const result = original.call(this, sql); if (sql.includes('CREATE TABLE events')) throw new Error('interrupted upgrade'); return result }
  try { await assert.rejects(() => openKernelStore({ root, mode: 'independent', upgrade: true }), /interrupted upgrade/) }
  finally { DatabaseSync.prototype.exec = original }
  const db = new DatabaseSync(path)
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1)
    assert.equal(db.prepare('SELECT owner_epoch FROM runtime_metadata').get().owner_epoch, 41)
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='receipts'").get(), undefined)
  } finally { db.close() }
  const next = await openKernelStore({ root, mode: 'independent', upgrade: true }); t.after(() => next.close())
  assert.equal(next.metadata().ownerEpoch, 42)
})

async function versionTwo(t) {
  const root = await mkdtemp(join(tmpdir(), 'kernel-schema2-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const db = new DatabaseSync(join(root, 'kernel.sqlite'))
  db.exec(`CREATE TABLE runtime_metadata (id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL,
    owner_epoch INTEGER NOT NULL CHECK(owner_epoch>=0), owner_id TEXT NOT NULL, started_at TEXT NOT NULL);
    INSERT INTO runtime_metadata VALUES(1,'independent',9,'previous-owner','previous-time');
    CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
      principal_id TEXT NOT NULL, scope TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
      kind TEXT NOT NULL, created_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE INDEX events_scope_seq ON events(scope, seq);
    CREATE TABLE receipts (principal_id TEXT NOT NULL, scope TEXT NOT NULL, request_id TEXT NOT NULL,
      request_digest TEXT NOT NULL, request_json TEXT NOT NULL, result_digest TEXT NOT NULL,
      result_json TEXT NOT NULL, event_seq INTEGER NOT NULL REFERENCES events(seq), created_at TEXT NOT NULL,
      PRIMARY KEY(principal_id, scope, request_id)) WITHOUT ROWID;
    PRAGMA application_id = 1398100033; PRAGMA user_version = 2;`)
  db.close()
  const { chmod } = await import('node:fs/promises'); await chmod(join(root, 'kernel.sqlite'), 0o600)
  return root
}

test('schema v2 requires explicit upgrade into policy and budget tables while preserving old receipts', async t => {
  const root = await versionTwo(t), path = join(root, 'kernel.sqlite'), before = await readFile(path)
  await assert.rejects(() => openKernelStore({ root, mode: 'independent', initialize: true }), isCode('KERNEL_UPGRADE_REQUIRED'))
  assert.deepEqual(await readFile(path), before)
  const store = await openKernelStore({ root, mode: 'independent', upgrade: true }); t.after(() => store.close())
  assert.equal(store.metadata().ownerEpoch, 10); assert.equal(store.metadata().schemaVersion, 4)
  store.transaction(q => {
    assert.equal(q.get('SELECT COUNT(*) AS n FROM receipts').n, 0)
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_policy').n, 0)
    assert.equal(q.get('SELECT COUNT(*) AS n FROM kernel_runs').n, 0)
  })
})
