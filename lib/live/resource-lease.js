import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const digest = bytes => createHash('sha256').update(bytes).digest('hex')

/** Inspect leases before a goal writes its terminal state; unknown ownership is a reconciliation blocker. */
export async function ownedResources(root, goal) {
  const dir = join(root, 'leases')
  const files = await readdir(dir).catch(error => {
    if (error?.code === 'ENOENT') return []
    throw error
  })
  const owned = []
  for (const file of files) {
    let owner
    try { owner = JSON.parse(await readFile(join(dir, file), 'utf8')) }
    catch { throw Error(`资源租约不可读：${file}`) }
    if (!owner || typeof owner.goal !== 'string' || typeof owner.nonce !== 'string') {
      throw Error(`资源租约归属无效：${file}`)
    }
    if (owner.goal === goal) owned.push(file)
  }
  return owned
}

/**
 * Acquire exclusive, deadlock-free file leases in canonical sorted order.
 * Releasing verifies ownership before unlinking so another goal's lease is never removed.
 */
export async function acquireResources(root, keys, goal, nonce = randomUUID()) {
  const dir = join(root, 'leases')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const owner = JSON.stringify({ goal, nonce })
  const normalizedKeys = [...new Set(keys.map(k => k.normalize('NFC').toLowerCase()))].sort()
  const held = []
  const release = async () => {
    for (const path of [...held].reverse()) {
      if (await readFile(path, 'utf8') !== owner) throw Error('资源所有者已变化')
      await unlink(path)
      held.pop()
    }
    return true
  }
  try {
    for (const key of normalizedKeys) {
      const path = join(dir, digest(key))
      await writeFile(path, owner, { flag: 'wx', mode: 0o600 })
      held.push(path)
    }
    return release
  } catch (error) {
    await release().catch(() => {})
    throw error
  }
}

/** Release previously recorded lease keys only when still owned by `{ goal, nonce }`. */
export async function releaseOwnedResources(root, keys, goal, nonce) {
  if (!Array.isArray(keys) || !keys.length || !goal || !nonce) return true
  const dir = join(root, 'leases')
  const owner = JSON.stringify({ goal, nonce })
  const normalizedKeys = [...new Set(keys.map(k => k.normalize('NFC').toLowerCase()))].sort()
  for (const key of normalizedKeys.reverse()) {
    const path = join(dir, digest(key))
    const current = await readFile(path, 'utf8').catch(error => {
      if (error?.code === 'ENOENT') return null
      throw error
    })
    if (current === null) continue
    if (current !== owner) return false
    await unlink(path)
  }
  return true
}
