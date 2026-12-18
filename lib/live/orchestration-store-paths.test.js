import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, chmod, symlink, link, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openKernelStore } from '../orchestration/store.js'
const isCode = code => error => error?.code === code
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kernel-paths-')), stores = []
  t.after(async () => { for (const store of stores.reverse()) store.close(); await rm(root, { recursive: true, force: true }) })
  return { root, async open() { const store = await openKernelStore({ root, mode: 'independent', initialize: true }); stores.push(store); return store } }
}
test('an existing shared-writable directory cannot host the unique controller',async t=>{
 const f=await fixture(t);await chmod(f.root,0o777)
 await assert.rejects(()=>f.open(),isCode('KERNEL_DIRECTORY_UNSAFE'))
 assert.deepEqual(await readdir(f.root),[])
})
test('a hard-linked authority database cannot alias another data root',async t=>{
 const f=await fixture(t),store=await f.open();store.close()
 const other=await mkdtemp(join(tmpdir(),'kernel-hardlink-'));t.after(()=>rm(other,{recursive:true,force:true}))
 const path=join(f.root,'kernel.sqlite');await link(path,join(other,'alias.sqlite'));const before=await readFile(path)
 await assert.rejects(()=>f.open(),isCode('KERNEL_FILE_UNSAFE'))
 assert.deepEqual(await readFile(path),before)
})
for(const name of ['kernel.sqlite-wal','kernel.sqlite-shm','kernel.sqlite-journal','kernel-owner.sqlite-journal'])for(const kind of ['symlink','hardlink'])test(`${name}: ${kind} cannot redirect SQLite sidecar I/O`,async t=>{
 const f=await fixture(t),store=await f.open();store.close()
 const other=await mkdtemp(join(tmpdir(),'kernel-sidecar-'));t.after(()=>rm(other,{recursive:true,force:true}))
 const target=join(other,'original');await writeFile(target,'retained fixture',{mode:0o600})
 await (kind==='symlink'?symlink:link)(target,join(f.root,name))
 const before=await readFile(join(f.root,'kernel.sqlite'))
 await assert.rejects(()=>f.open(),isCode('KERNEL_FILE_UNSAFE'))
 assert.equal(await readFile(target,'utf8'),'retained fixture')
 assert.deepEqual(await readFile(join(f.root,'kernel.sqlite')),before)
})
test('a non-writable-by-others directory still opens with private database files',async t=>{
 const f=await fixture(t);await chmod(f.root,0o755)
 const store=await f.open();assert.equal(store.metadata().ownerEpoch,1)
})

test('artifact directory must stay private and cannot be a symlink', async t => {
  const f = await fixture(t)
  const { mkdir, chmod: chmodFile } = await import('node:fs/promises')
  const dir = join(f.root, 'artifacts')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const store = await f.open(); store.close()
  await chmodFile(dir, 0o755)
  await assert.rejects(() => f.open(), isCode('KERNEL_FILE_UNSAFE'))
  await chmodFile(dir, 0o700)
  const other = await mkdtemp(join(tmpdir(), 'kernel-artifact-target-'))
  t.after(() => rm(other, { recursive: true, force: true }))
  await rm(dir, { recursive: true, force: true })
  await symlink(other, dir)
  await assert.rejects(() => f.open(), isCode('KERNEL_FILE_UNSAFE'))
})
