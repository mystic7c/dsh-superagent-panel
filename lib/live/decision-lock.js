/**
 * Cross-process serial boundary for target/workflow/coordination decisions.
 *
 * A per-stateDir lock file (atomic `wx` create) serializes processes; an in-process promise queue in front of it
 * keeps concurrent callers inside one host from fighting over the file and gives FIFO order. Stale locks left by a
 * dead process are reclaimed after a timeout. Every decision entry point must route its read-validate-write through
 * withDecisionLock so only the first competing choice can take effect.
 */
import { mkdir, open, readFile, rmdir, stat, unlink } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join, resolve } from 'node:path'

export const DECISION_LOCK_FILE = 'decision-requests.lock'
const LOCK_TIMEOUT_MS = Number(process.env.DSH_DECISION_LOCK_TIMEOUT_MS) > 0
  ? Number(process.env.DSH_DECISION_LOCK_TIMEOUT_MS) : 15000
const STALE_LOCK_MS = Number(process.env.DSH_DECISION_LOCK_STALE_MS) > 0
  ? Number(process.env.DSH_DECISION_LOCK_STALE_MS) : 30000
const RETRY_MS = 10

/** @type {Map<string, Promise<void>>} */
const queues = new Map()

const sleep = ms => new Promise(done => setTimeout(done, ms))

async function inProcessQueue(key, fn) {
  const previous = queues.get(key) ?? Promise.resolve()
  /** @type {() => void} */
  let release = () => {}
  const gate = new Promise(done => { release = () => done(undefined) })
  const tail = previous.then(() => gate)
  queues.set(key, tail)
  await previous
  try {
    return await fn()
  } finally {
    release()
    if (queues.get(key) === tail) queues.delete(key)
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

async function readLock(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

async function lockIsDead(file, holder) {
  if (holder?.pid !== undefined) return !processAlive(Number(holder.pid))
  const info = await stat(file)
  return Date.now() - info.mtimeMs > STALE_LOCK_MS
}

/** Atomic conditional stale-lock reclaim: only the guard holder re-reads and deletes the observed stale lock. */
export async function reclaimStaleLock(file, observed) {
  const guard = `${file}.reclaim`
  let owns = false
  for (let attempt = 0; attempt < 2 && !owns; attempt += 1) {
    try {
      await mkdir(guard)
      owns = true
    } catch {
      try {
        const info = await stat(guard)
        if (Date.now() - info.mtimeMs > STALE_LOCK_MS) await rmdir(guard)
      } catch {}
    }
  }
  if (!owns) return
  try {
    const current = await readLock(file).catch(() => null)
    const currentToken = current?.token ?? null
    const observedToken = observed?.token ?? null
    if (currentToken !== observedToken) return
    if (!(await lockIsDead(file, current))) return
    await unlink(file).catch(() => {})
  } finally {
    await rmdir(guard).catch(() => {})
  }
}

async function acquireLock(file, timeoutMs = LOCK_TIMEOUT_MS) {
  const deadline = Date.now() + (Number(timeoutMs) > 0 ? Number(timeoutMs) : LOCK_TIMEOUT_MS)
  const token = `${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`
  for (;;) {
    try {
      const handle = await open(file, 'wx')
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, at: Date.now() }))
      } finally {
        await handle.close()
      }
      return token
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (Date.now() > deadline) throw new Error(`决定锁超时：${file}`)
      try {
        const info = await stat(file)
        const holder = await readLock(file)
        const expired = Date.now() - info.mtimeMs > STALE_LOCK_MS
        // Never steal from a live process merely because a request is long-running: doing so would let two writers
        // enter the decision boundary at once. Only a dead PID (or an unreadable lock file past its stale timeout)
        // is reclaimed; a live holder that never releases makes callers time out instead of double-applying.
        const dead = holder?.pid !== undefined
          ? !processAlive(Number(holder.pid))
          : expired
        if (dead) { await reclaimStaleLock(file, holder); continue }
      } catch (probeError) {
        if (probeError?.code === 'ENOENT') continue
      }
      await sleep(RETRY_MS)
    }
  }
}

async function releaseLock(file, token) {
  const holder = await readLock(file)
  if (!holder?.token || holder.token !== token) return
  await unlink(file).catch(() => {})
}

/**
 * Run `fn` inside the stateDir decision critical section. Nested acquisition on the same stateDir is not supported
 * (guard callers must not re-enter); if lockTimeoutMs is 0 the lock is skipped for purely in-memory callers.
 * @template T
 * @param {string} stateDir
 * @param {() => Promise<T>} fn
 * @param {{lockTimeoutMs?: number}} [options]
 * @returns {Promise<T>}
 */
export async function withDecisionLock(stateDir, fn, options = {}) {
  if (!stateDir || options.lockTimeoutMs === 0) return fn()
  const file = resolve(join(stateDir, DECISION_LOCK_FILE))
  await mkdir(resolve(stateDir), { recursive: true })
  return inProcessQueue(file, async () => {
    const token = await acquireLock(file, options.lockTimeoutMs)
    try {
      return await fn()
    } finally {
      await releaseLock(file, token)
    }
  })
}
