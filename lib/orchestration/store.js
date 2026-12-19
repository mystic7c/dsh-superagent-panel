/** A0-A storage foundation. Opt-in only: no Engine, migration or external execution is started here. */
import { existsSync } from 'node:fs'
import { mkdir, open, lstat, realpath, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { KERNEL_SCHEMA_VERSION, KERNEL_APPLICATION_ID as APPLICATION_ID, initializeKernelSchema, upgradeKernelSchema } from './migrations.js'
export { KERNEL_SCHEMA_VERSION } from './migrations.js'
const MODES = ['embedded', 'independent']
const KERNEL_OWNER_FILES = ['kernel.sqlite', 'kernel-owner.sqlite']
const STORAGE_FILES = new Set(['kernel.sqlite', 'kernel.sqlite-wal', 'kernel.sqlite-shm', 'kernel.sqlite-journal',
  'kernel-owner.sqlite', 'kernel-owner.sqlite-journal', 'artifacts', 'legacy'])
const ROOT_POLICY_OVERRIDE = 'goal-access.json'

/** True when a directory already holds kernel storage: the legacy embedded Engine must refuse to open it. */
export function kernelStatePresent(directory) {
  return typeof directory === 'string' && directory !== ''
    && KERNEL_OWNER_FILES.some(name => existsSync(join(directory, name)))
}

function failure(code, message, cause) { return Object.assign(new Error(message), { code, ...(cause ? { cause } : {}) }) }
async function assertPrivateFile(path, { optional = false } = {}) {
  const info = await lstat(path).catch(error => { if (optional && error.code === 'ENOENT') return undefined; throw error })
  if (!info) return
  const own = typeof process.getuid !== 'function' || info.uid === process.getuid()
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) || info.nlink !== 1 || !own) {
    throw failure('KERNEL_FILE_UNSAFE', `内核文件须为当前用户私有且无链接别名的普通文件：${path}`)
  }
}
async function assertPrivateDirectory(path) {
  const info = await lstat(path)
  const own = typeof process.getuid !== 'function' || info.uid === process.getuid()
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) || !own) {
    throw failure('KERNEL_FILE_UNSAFE', `内核产出目录须为当前用户私有且无链接别名的目录：${path}`)
  }
}
async function privateFile(path) {
  try { const file = await open(path, 'wx', 0o600); await file.close() }
  catch (error) { if (error.code !== 'EEXIST') throw error }
  await assertPrivateFile(path)
}

/** No SQL from a transport is accepted. Callbacks belong to trusted repository command implementations. */
class KernelStore {
  #db
  #lock
  #closed = false
  #blocked = false
  #transactionActive = false
  #owner
  constructor({ db, lock, owner, root }) { this.#db = db; this.#lock = lock; this.#owner = owner; this.root = root }
  #assertOwned() {
    if (this.#closed) throw failure('KERNEL_CLOSED', '内核存储已关闭：旧句柄不能继续写入')
    if (this.#blocked) throw failure('KERNEL_RECONCILIATION_REQUIRED', '事务结果不可核对：当前句柄已暂停写入')
    if (this.#db.prepare('PRAGMA user_version').get().user_version !== KERNEL_SCHEMA_VERSION
      || this.#db.prepare('PRAGMA application_id').get().application_id !== APPLICATION_ID) {
      throw failure('KERNEL_SCHEMA_UNSUPPORTED', '内核 schema 已变化：拒绝继续写入')
    }
    const row = this.#db.prepare('SELECT owner_epoch, owner_id, mode, started_at FROM runtime_metadata WHERE id = 1').get()
    if (!row || row.owner_epoch !== this.#owner.ownerEpoch || row.owner_id !== this.#owner.ownerId || row.mode !== this.#owner.mode || row.started_at !== this.#owner.startedAt) {
      throw failure('KERNEL_FENCED', '内核所有权已变化：保留现场并重新核对')
    }
  }
  metadata() { this.#assertOwned(); return { ...this.#owner, schemaVersion: KERNEL_SCHEMA_VERSION } }
  /** A short synchronous transaction. Its scoped query handle cannot escape the callback lifetime. */
  transaction(work) {
    this.#assertOwned()
    if (this.#transactionActive) throw failure('KERNEL_TRANSACTION_ACTIVE', '事务尚未结束：不允许嵌套或关闭存储')
    this.#db.exec('BEGIN IMMEDIATE')
    this.#transactionActive = true
    let active = true
    const statement = (sql) => {
      if (!active) throw failure('KERNEL_TRANSACTION_CLOSED', '事务句柄已失效')
      this.#assertOwned()
      // Transaction control, PRAGMA and schema changes belong to this adapter and its future migrations.
      if (typeof sql !== 'string' || !/^\s*(SELECT|INSERT|UPDATE|DELETE|WITH)\b/i.test(sql)) {
        throw failure('KERNEL_SQL_INVALID', '事务只接受数据查询与修改语句')
      }
      return this.#db.prepare(sql)
    }
    const queries = {
      get: (sql, ...params) => statement(sql).get(...params),
      all: (sql, ...params) => statement(sql).all(...params),
      run: (sql, ...params) => { const prepared = statement(sql); prepared.setReadBigInts(true); return prepared.run(...params) },
    }
    try {
      this.#assertOwned()
      const result = work(queries)
      if (result && typeof result.then === 'function') {
        // Observe a rejected async callback too; any continuation sees an invalid scoped handle.
        Promise.resolve(result).catch(() => {})
        throw failure('KERNEL_ASYNC_TRANSACTION', 'SQLite 事务回调必须同步；外部 I/O 在事务外执行')
      }
      this.#assertOwned()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.#db.exec('ROLLBACK') }
      catch (rollbackError) { this.#blocked = true; throw failure('KERNEL_RECONCILIATION_REQUIRED', '事务结果不可核对：不能假定回滚成功', { error, rollbackError }) }
      throw error
    } finally { active = false; this.#transactionActive = false }
  }
  close() {
    if (this.#closed) return
    if (this.#transactionActive) throw failure('KERNEL_TRANSACTION_ACTIVE', '事务尚未结束：不允许嵌套或关闭存储')
    this.#closed = true
    try { this.#db.close() }
    finally { try { this.#lock.exec('ROLLBACK') } finally { this.#lock.close() } }
  }
}

/**
 * Acquire the OS-backed SQLite exclusive lock before opening authority state. The lock transaction never commits
 * domain data; the separate WAL database commits epoch acquisition before returning. No TTL, PID takeover or unlink.
 * @param {{root: string, mode: string, initialize?: boolean, upgrade?: boolean}} options
 */
export async function openKernelStore({ root, mode, initialize = false, upgrade = false }) {
  if (typeof root !== 'string' || !root || !MODES.includes(mode) || typeof initialize !== 'boolean' || typeof upgrade !== 'boolean') throw failure('KERNEL_OPTIONS_INVALID', '须指定内核目录及 embedded/independent 模式')
  let DatabaseSync
  try { ({ DatabaseSync } = await import('node:sqlite')) }
  catch (error) { throw failure('KERNEL_SQLITE_UNAVAILABLE', '当前 Node 未提供 node:sqlite；此运行组合未核验', error) }
  if (initialize) await mkdir(root, { recursive: true, mode: 0o700 })
  const directory = await realpath(root).catch(error => {
    if (error.code === 'ENOENT' && !initialize) throw failure('KERNEL_NOT_INITIALIZED', '内核存储未初始化')
    throw error
  })
  const directoryInfo = await lstat(directory)
  if (!directoryInfo.isDirectory() || (directoryInfo.mode & 0o022)
    || (typeof process.getuid === 'function' && directoryInfo.uid !== process.getuid())) {
    throw failure('KERNEL_DIRECTORY_UNSAFE', '内核目录须由当前用户拥有，且不能由其他用户写入')
  }
  const entries = await readdir(directory)
  const initializedKernel = entries.includes('kernel.sqlite')
  if (entries.some(name => !STORAGE_FILES.has(name) && !(initializedKernel && name === ROOT_POLICY_OVERRIDE))) {
    throw failure('KERNEL_MIGRATION_REQUIRED', '目录含旧引擎材料：须先停止旧控制者并完成显式迁移，不自动切换模式')
  }
  // SQLite can open sidecars during connection setup. Validate every existing path before any SQLite I/O;
  // sidecars may disappear normally when another controller closes, but authority/lock files are never unlinked.
  for (const name of entries) {
    if (name === 'artifacts') await assertPrivateDirectory(join(directory, name))
    else if (name === 'legacy') {
      await assertPrivateDirectory(join(directory, name))
      for (const rel of [['runtime'], ['runtime', 'state']]) {
        const nested = join(directory, name, ...rel)
        const info = await lstat(nested).catch(error => { if (error?.code === 'ENOENT') return undefined; throw error })
        if (info) await assertPrivateDirectory(nested)
      }
    } else if (name === ROOT_POLICY_OVERRIDE && initializedKernel) {
      const path = join(directory, name)
      const info = await lstat(path)
      const own = typeof process.getuid !== 'function' || info.uid === process.getuid()
      if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o022) || info.nlink !== 1 || !own) {
        throw failure('KERNEL_FILE_UNSAFE', `根目录目标访问策略须为当前用户拥有且不可由他人写入的普通文件：${path}`)
      }
    } else await assertPrivateFile(join(directory, name), {
      optional: name !== 'kernel.sqlite' && name !== 'kernel-owner.sqlite',
    })
  }
  const file = join(directory, 'kernel.sqlite')
  if (!initialize && !entries.includes('kernel.sqlite')) throw failure('KERNEL_NOT_INITIALIZED', '内核存储未初始化')
  await privateFile(join(directory, 'kernel-owner.sqlite'))
  let lock, db
  try {
    lock = new DatabaseSync(join(directory, 'kernel-owner.sqlite'))
    try { lock.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE') }
    catch (error) {
      if (error.errcode === 5 || error.errcode === 6) throw failure('KERNEL_BUSY', '同一目录已有控制者：不按 PID 或时间夺锁', error)
      throw error
    }
    await privateFile(file)
    db = new DatabaseSync(file)
    const version = Number(db.prepare('PRAGMA user_version').get().user_version)
    const application = db.prepare('PRAGMA application_id').get().application_id
    if (db.prepare('PRAGMA encoding').get().encoding !== 'UTF-8') {
      throw failure('KERNEL_ENCODING_UNSUPPORTED', '当前存储只核验 UTF-8 SQLite：保留原件，不自动转码')
    }
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    const fresh = version === 0 && application === 0 && tables.length === 0
    if (fresh && !initialize) throw failure('KERNEL_NOT_INITIALIZED', '内核存储未初始化')
    if (!fresh && (![KERNEL_SCHEMA_VERSION, 1, 2, 3, 4, 5].includes(version) || application !== APPLICATION_ID)) {
      throw failure('KERNEL_SCHEMA_UNSUPPORTED', `未知内核 schema/application：${version}/${application}；保留原件，拒绝写入`)
    }
    if (!fresh) {
      const prior = db.prepare('SELECT mode FROM runtime_metadata WHERE id = 1').get()
      if (!prior || prior.mode !== mode) throw failure('KERNEL_MODE_MISMATCH', '内核模式不匹配：须走显式交接，不能直接改启动参数')
    }
    if (!fresh && version !== KERNEL_SCHEMA_VERSION && !upgrade) throw failure('KERNEL_UPGRADE_REQUIRED', '此 schema 需要显式升级授权；初始化不等于升级')
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 0')
    db.exec('BEGIN IMMEDIATE')
    let owner
    try {
      if (fresh) initializeKernelSchema(db, mode)
      else if (version !== KERNEL_SCHEMA_VERSION) upgradeKernelSchema(db, version)
      const prior = db.prepare('SELECT owner_epoch, mode FROM runtime_metadata WHERE id = 1').get()
      if (!prior || prior.mode !== mode || typeof prior.owner_epoch !== 'number' || !Number.isSafeInteger(prior.owner_epoch) || prior.owner_epoch < 0 || prior.owner_epoch >= Number.MAX_SAFE_INTEGER) {
        throw failure('KERNEL_METADATA_INVALID', '内核所有权元数据不可核对或序号已耗尽')
      }
      owner = { mode, ownerEpoch: prior.owner_epoch + 1, ownerId: randomUUID(), startedAt: new Date().toISOString() }
      db.prepare('UPDATE runtime_metadata SET owner_epoch = ?, owner_id = ?, started_at = ? WHERE id = 1')
        .run(owner.ownerEpoch, owner.ownerId, owner.startedAt)
      db.exec('COMMIT')
    } catch (error) { try { db.exec('ROLLBACK') } catch {}; throw error }
    return new KernelStore({ db, lock, owner, root: directory })
  } catch (error) {
    try { db?.close() } finally { if (lock) { try { lock.exec('ROLLBACK') } catch {}; lock.close() } }
    throw error
  }
}
