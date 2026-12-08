/**
 * M05：worker 附件的统一持久形态（DSH 与 CLI 两个后端同一份 schema）。
 *
 * DSH worker 用宿主工具把 artifact 写进报告文件；CLI worker 没有工具注册表，只能写仓库里的报告文件。两边交给执行器的
 * 都是「一个报告对象」，但附件必须是**可寻址、可校验的持久文件**，否则验证记录引用它时既读不到（AC-SDLC-010）也算不
 * 出证据是否变了（AC-SDLC-004）。这里把附件复制进状态目录的 artifacts 下，并记下 sha256/字节数/相对 ref。
 */
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'

export const ATTACHMENT_SCHEMA_VERSION = 1
export const ATTACHMENT_KINDS = ['report', 'artifact', 'validation']

const nonEmpty = value => typeof value === 'string' && value.trim() !== ''
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/** Refuse a path that escapes `cwd` (a worker must not pull arbitrary host files into the state dir). */
function resolveInside(cwd, file) {
  const root = resolve(cwd)
  const target = isAbsolute(file) ? resolve(file) : resolve(root, file)
  const rel = relative(root, target)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined
  return target
}

/**
 * Copy the report's artifact files into `<stateDir>/artifacts/<runId>/` and record their digest, so every attachment is
 * a persistent, verifiable file the validation ledger can reference. Missing files are dropped from the report (a
 * worker claiming an artifact that does not exist is not evidence).
 * @param {{ stateDir?: string, runId?: string, cwd?: string, report?: any, now?: string }} input
 */
export async function persistRunAttachments({ stateDir, runId, cwd, report, now = new Date().toISOString() }) {
  if (!report || typeof report !== 'object' || !nonEmpty(stateDir) || !nonEmpty(runId) || !nonEmpty(cwd)) return report
  const dir = join(stateDir, 'artifacts', runId)
  const artifacts = []
  for (const entry of Array.isArray(report.artifacts) ? report.artifacts : []) {
    if (!entry || !nonEmpty(entry.path)) continue
    const source = resolveInside(cwd, entry.path)
    if (!source) continue
    let bytes
    try { bytes = await readFile(source) } catch { continue }
    const name = basename(source)
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await copyFile(source, join(dir, name))
      const info = await stat(join(dir, name))
      artifacts.push({ ...entry, path: entry.path.trim(), ref: `${runId}/${name}`, sha256: sha256(bytes),
        bytes: info.size, at: nonEmpty(entry.at) ? entry.at : now })
    } catch { /* an unreadable state dir must not fail the repair path; the artifact just stays unreferenced */ }
  }
  return { ...report, artifacts, schemaVersion: ATTACHMENT_SCHEMA_VERSION }
}
