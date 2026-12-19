/**
 * Attention pin preferences (`attention-pins.json`): a separate, tiny ledger so pinning never touches goals.json,
 * inbox.json or live-state.json. Keys are stable attention identities (`attention:<goalId>:<attention.id>` or
 * `inbox:<dedupeKey>`), never generated row ids or array indexes. Writes are serialized and atomic; an explicit
 * unchanged `set` writes nothing.
 */
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

const SCHEMA_VERSION = 1
export const MAX_ATTENTION_PINS = 200
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** @returns {{schemaVersion:number, keys:string[]}} */
export function emptyAttentionPinsState() {
  return { schemaVersion: SCHEMA_VERSION, keys: [] }
}

export class AttentionPinsStore {
  constructor(dir) {
    this.dir = dir
    this.file = join(dir, 'attention-pins.json')
    this.state = emptyAttentionPinsState()
    this.loaded = false
    /** @type {Promise<any>} */
    this.queue = Promise.resolve()
  }

  load() {
    const op = this.queue.then(() => this.loadFromDisk())
    this.queue = op.catch(() => {})
    return op
  }

  async loadFromDisk() {
    await mkdir(this.dir, { recursive: true })
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'))
      if (!isObject(parsed) || parsed.schemaVersion !== SCHEMA_VERSION || !Array.isArray(parsed.keys)) {
        throw new Error('attention-pins.json is invalid')
      }
      this.state = { schemaVersion: SCHEMA_VERSION, keys: normalizeKeys(parsed.keys) }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        await rm(this.file, { force: true }).catch(() => {})
      }
      this.state = emptyAttentionPinsState()
    }
    this.loaded = true
    return this.state
  }

  list() { return [...this.state.keys] }
  has(key) { return this.state.keys.includes(key) }

  /**
   * Set an explicit pinned state. Returns whether the stored preference changed; unchanged calls skip the disk write.
   * @param {string} key
   * @param {boolean} pinned
   */
  set(key, pinned) {
    const op = this.queue.then(async () => {
      if (typeof key !== 'string' || !key) throw Object.assign(new Error('invalid attention pin key'), { code: 'attention-pin-invalid' })
      if (typeof pinned !== 'boolean') throw Object.assign(new Error('pinned must be boolean'), { code: 'attention-pin-invalid' })
      const keys = this.state.keys
      const present = keys.includes(key)
      if (pinned && present) return false
      if (!pinned && !present) return false
      if (pinned && keys.length >= MAX_ATTENTION_PINS) {
        throw Object.assign(new Error('too many attention pins'), { code: 'attention-pin-limit', max: MAX_ATTENTION_PINS })
      }
      const previous = [...keys]
      if (pinned) keys.push(key)
      else this.state.keys = keys.filter(entry => entry !== key)
      try {
        await this.save()
      } catch (error) {
        // Keep memory consistent with disk on a failed save.
        this.state.keys = previous
        throw error
      }
      return true
    })
    this.queue = op.catch(() => {})
    return op
  }

  async save() {
    await mkdir(this.dir, { recursive: true })
    const tmp = join(this.dir, `.attention-pins-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.json`)
    try {
      await writeFile(tmp, `${JSON.stringify(this.state, undefined, 2)}\n`, { mode: 0o600 })
      await rename(tmp, this.file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }
}

function normalizeKeys(keys) {
  const out = []
  for (const key of keys) {
    if (typeof key !== 'string' || !key || out.includes(key)) continue
    out.push(key)
    if (out.length >= MAX_ATTENTION_PINS) break
  }
  return out
}
