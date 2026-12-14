import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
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
import { MAX_COMMAND_BYTES } from '../orchestration/request.js'
for(const field of ['request_json','result_json','event_payload'])test(`oversized stored ${field} never crosses the SQLite query boundary`,async t=>{
 const f=await fixture(t);f.apply(f.receipts)
 const db=new DatabaseSync(join(f.root,'kernel.sqlite'))
 const oversized=JSON.stringify({large:'中'.repeat(Math.ceil(MAX_COMMAND_BYTES/3)+1)})
 try{db.prepare(field==='event_payload'?'UPDATE events SET payload_json = ?':`UPDATE receipts SET ${field} = ?`).run(oversized)}finally{db.close()}
 const original=StatementSync.prototype.get,observed=[]
 StatementSync.prototype.get=function(...args){const row=original.call(this,...args);if(row&&Object.hasOwn(row,field))observed.push(typeof row[field]==='string'?Buffer.byteLength(row[field],'utf8'):0);return row}
 try{assert.throws(()=>f.receipts.read({context,requestId:'request-1',authorize:permit}),isCode('KERNEL_RECEIPT_CORRUPT'))}finally{StatementSync.prototype.get=original}
 assert.ok(observed.length>0)
 assert.ok(observed.every(bytes=>bytes<=MAX_COMMAND_BYTES),JSON.stringify(observed))
})
test('receipt and event time must describe the same committed fact',async t=>{
 const f=await fixture(t);f.apply(f.receipts)
 const db=new DatabaseSync(join(f.root,'kernel.sqlite'))
 try{db.prepare('UPDATE receipts SET created_at = ?').run('2099-01-01T00:00:00.000Z')}finally{db.close()}
 assert.throws(()=>f.receipts.read({context,requestId:'request-1',authorize:permit}),isCode('KERNEL_RECEIPT_CORRUPT'))
})
test('matching invalid timestamps cannot masquerade as a valid historical receipt',async t=>{
 const f=await fixture(t);f.apply(f.receipts)
 const db=new DatabaseSync(join(f.root,'kernel.sqlite'))
 try{db.exec("UPDATE receipts SET created_at = 'invalid'; UPDATE events SET created_at = 'invalid'")}finally{db.close()}
 assert.throws(()=>f.receipts.read({context,requestId:'request-1',authorize:permit}),isCode('KERNEL_RECEIPT_CORRUPT'))
})
test('unknown event payload fields cannot be silently adopted in a known schema',async t=>{
 const f=await fixture(t);f.apply(f.receipts)
 const db=new DatabaseSync(join(f.root,'kernel.sqlite'))
 try{const event=JSON.parse(db.prepare('SELECT payload_json FROM events').get().payload_json);db.prepare('UPDATE events SET payload_json = ?').run(JSON.stringify({...event,unknown:'field'}))}finally{db.close()}
 assert.throws(()=>f.receipts.read({context,requestId:'request-1',authorize:permit}),isCode('KERNEL_RECEIPT_CORRUPT'))
})
test('an unsupported database encoding is rejected before ownership or schema changes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kernel-utf16-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'kernel.sqlite'), db = new DatabaseSync(path)
  db.exec(`PRAGMA encoding = 'UTF-16'; CREATE TABLE runtime_metadata (
    id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
    owner_id TEXT NOT NULL, started_at TEXT NOT NULL);
    INSERT INTO runtime_metadata VALUES(1,'independent',41,'old','old');
    PRAGMA application_id = 1398100033; PRAGMA user_version = 1`)
  db.close()
  const { chmod } = await import('node:fs/promises'); await chmod(path, 0o600)
  const before = await readFile(path)
  await assert.rejects(() => openKernelStore({ root, mode: 'independent', upgrade: true }), isCode('KERNEL_ENCODING_UNSUPPORTED'))
  assert.deepEqual(await readFile(path), before)
})
