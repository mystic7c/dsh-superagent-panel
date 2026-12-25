import { constants } from 'node:fs'
import { mkdir, open, lstat, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { localRunKey } from './verification.js'

const maxBytes = 8 * 1024 * 1024
const sha = b => createHash('sha256').update(b).digest('hex')

async function directory(dir, create = false) {
  if (create) await mkdir(dir, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error
  })
  if (!(await lstat(dir)).isDirectory()) throw new Error('证据目录不可用或为链接')
}

export async function readEvidence(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > maxBytes)
      throw new Error('证据必须是非空独立文件且不超过 8 MiB')
    const bytes = Buffer.alloc(info.size)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== bytes.length || (await file.stat()).size !== bytesRead) throw new Error('证据已变化')
    if (/Bearer\s+\S+|-----BEGIN .*PRIVATE KEY|eyJ[\w-]{15,}\.|(?:password|access[_-]?token|refresh[_-]?token|authorization|cookie)["']?\s*[:=]\s*["']?[^\s"']/i.test(bytes.toString()))
      throw new Error('疑似敏感信息，请脱敏后再提交证据')
    return bytes
  } finally { await file.close() }
}

// Bind files only from this Host-created occurrence. Never search other attempts or temporary folders.
export async function archiveUatEvidence({ store, stateDir, run, rows, review = undefined }) {
  const current = JSON.parse(await readFile(join(store.dir, 'local-uat.json'), 'utf8'))
  const id = run?.instanceId
  const source = resolve(store.dir, 'uat-evidence', String(id))
  if (!/^[a-f0-9-]{36}$/.test(id) || (review ? (!current.stoppedAt || current.exitConfirmed!==true) : current.stoppedAt) || !localRunKey(run)
    || localRunKey({ ...current, trusted: true }) !== localRunKey(run)
    || current.evidenceDir !== source || run.evidenceDir !== source) throw new Error('证据不属于本次 UAT 实例')
  await directory(join(store.dir, 'uat-evidence'))
  await directory(source)
  const root = join(stateDir, 'artifacts')
  for (const dir of [root, join(root, 'uat'), join(root, 'uat', id)]) await directory(dir, true)
  const refs = new Map()
  let total = 0
  async function copy(name) {
    if (typeof name !== 'string' || !/^[\w.-]{1,160}\.(json|txt|md|log|png|jpe?g|csv)$/i.test(name))
      throw new Error('UAT 证据引用限本次目录内的单个文件名')
    if (refs.has(name)) return refs.get(name)
    if (refs.size >= 128) throw new Error('UAT 证据文件过多')
    const bytes = await readEvidence(join(source, name))
    if (review && review.hashes?.[name]!==sha(bytes)) throw Error('备样证据摘要不符')
    total += bytes.length
    if (total > 64 * 1024 * 1024) throw new Error('UAT 证据总量超过 64 MiB')
    const ref = 'uat/' + id + '/' + sha(bytes) + name.slice(name.lastIndexOf('.')).toLowerCase()
    const path = join(root, ref)
    try {
      const dest = await open(path, 'wx', 0o600)
      try { await dest.writeFile(bytes) } finally { await dest.close() }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    if (!(await readEvidence(path)).equals(bytes)) throw new Error('UAT 归档摘要不一致')
    refs.set(name, ref)
    return ref
  }
  async function rewrite(row) {
    const evidenceRefs = []
    for (const name of row.evidenceRefs ?? []) evidenceRefs.push(await copy(name))
    return { ...row, evidenceRefs }
  }
  const output = []
  for (const row of rows) {
    const entry = await rewrite(row)
    if (Array.isArray(row.checks)) {
      entry.checks = []
      for (const check of row.checks) entry.checks.push(await rewrite(check))
    }
    output.push(entry)
  }
  return output
}

// Review runs after the service and temporary changes have been released.
// Only pass authenticated text originals, never paths supplied by an Agent.
export async function uatReviewOriginals(stateDir, rows) {
  const originals = []
  let total = 0
  for (const row of rows) {
    const refs = new Set([...(row.evidenceRefs ?? []), ...(row.checks ?? []).flatMap(check => check.evidenceRefs ?? [])])
    if (!refs.size) throw Error('缺少 UAT 复核原件')
    for (const ref of refs) {
      const match = /^uat\/([a-f0-9-]{36})\/([a-f0-9]{64})\.(json|txt|md|log|csv)$/i.exec(ref)
      if (!match) throw Error('独立复核需要本次 UAT 的文本原件')
      const root = join(stateDir, 'artifacts')
      for (const dir of [root, join(root, 'uat'), join(root, 'uat', match[1])]) await directory(dir)
      const bytes = await readEvidence(join(root, ref))
      total += bytes.length
      if (sha(bytes) !== match[2] || total > 32768) throw Error('复核原件摘要不符或超过 32 KiB')
      originals.push({ acId: row.acId, ref, raw: new TextDecoder('utf-8', { fatal: true }).decode(bytes) })
    }
  }
  return originals
}
