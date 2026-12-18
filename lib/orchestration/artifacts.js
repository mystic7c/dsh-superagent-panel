/** Controlled artifact files beside the independent kernel database. Files are digest-addressed and private. */
import { createHash } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { commandFailure, requestSnapshot } from './request.js'

export const ARTIFACT_DIR = 'artifacts'

function corrupt(message) { return commandFailure('KERNEL_ARTIFACT_CORRUPT', message, 503) }

async function assertPrivateDir(dir) {
  const info = await lstat(dir)
  const own = typeof process.getuid !== 'function' || info.uid === process.getuid()
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) || !own) {
    throw commandFailure('KERNEL_FILE_UNSAFE', `产物目录须为当前用户私有且无链接别名的目录：${dir}`)
  }
}

/** Write one canonical JSON artifact atomically and return its durable reference and digest. */
export async function writeRunArtifact(root, payload) {
  const snapshot = requestSnapshot(payload)
  const dir = join(root, ARTIFACT_DIR)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await assertPrivateDir(dir)
  const hex = snapshot.digest.slice('sha256:'.length)
  const ref = `${ARTIFACT_DIR}/${hex}.json`
  const target = join(dir, `${hex}.json`)
  const tmp = join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  const handle = await open(tmp, 'wx', 0o600)
  try {
    await handle.writeFile(snapshot.json, 'utf8')
    await handle.sync()
    await handle.close()
    await rename(tmp, target)
  } catch (error) {
    await handle.close().catch(() => {})
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  return { ref, sha256: snapshot.digest, bytes: Buffer.byteLength(snapshot.json, 'utf8'), mediaType: 'application/json' }
}

/** Read and verify one artifact reference; any tampering, missing file or path escape is refused. */
export async function readRunArtifact(root, artifact) {
  if (!artifact || typeof artifact !== 'object') throw corrupt('缺少产物引用')
  const { ref, sha256, bytes, mediaType } = artifact
  if (typeof ref !== 'string' || !/^artifacts\/[0-9a-f]{64}\.json$/.test(ref)
    || typeof sha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(sha256)
    || !Number.isSafeInteger(bytes) || bytes < 0 || mediaType !== 'application/json') {
    throw corrupt('产物引用格式不可核对')
  }
  const path = join(root, ref)
  const info = await lstat(path).catch(() => undefined)
  if (!info || !info.isFile() || info.isSymbolicLink() || (info.mode & 0o077)) throw corrupt('产物原件缺失或权限不安全')
  let content
  try { content = await readFile(path, 'utf8') } catch { throw corrupt('产物原件不可读') }
  const actualBytes = Buffer.byteLength(content, 'utf8')
  const digest = `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`
  if (actualBytes !== bytes || digest !== sha256) throw corrupt('产物摘要与引用不一致')
  let parsed
  try { parsed = JSON.parse(content) } catch { throw corrupt('产物不是有效 JSON') }
  let snapshot
  try { snapshot = requestSnapshot(parsed) } catch { throw corrupt('产物内容不可规范化') }
  if (snapshot.json !== content || snapshot.digest !== sha256) throw corrupt('产物内容与摘要不一致')
  return { ref, sha256, bytes, mediaType, content: snapshot.value }
}
