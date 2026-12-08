/**
 * M05：worker 附件的统一持久形态（DSH 与 CLI 两个后端同一份 schema）。
 *
 * DSH worker 用宿主工具把 artifact 写进报告文件；CLI worker 没有工具注册表，只能写仓库里的报告文件。两边交给执行器的
 * 都是「一个报告对象」，但附件必须是**可寻址、可校验的持久文件**，否则验证记录引用它时既读不到（AC-SDLC-010）也算不
 * 出证据是否变了（AC-SDLC-004）。这里把附件复制进状态目录的 artifacts 下，并记下 sha256/字节数/相对 ref。
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'

export const ATTACHMENT_SCHEMA_VERSION = 1
export const ATTACHMENT_KINDS = ['report', 'artifact', 'validation']

const nonEmpty = value => typeof value === 'string' && value.trim() !== ''
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/**
 * Refuse a path that escapes `cwd` (a worker must not pull arbitrary host files into the state dir).
 * The boundary is checked on the real path: a symlink inside the worktree pointing at a host file outside must not
 * smuggle that file in (the lexical check alone is bypassed by links).
 */
async function resolveInside(cwd, file) {
  const root = resolve(cwd)
  const target = isAbsolute(file) ? resolve(file) : resolve(root, file)
  const rel = relative(root, target)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined
  try {
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)])
    const realRel = relative(realRoot, realTarget)
    if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) return undefined
    return { target: realTarget, rel: relative(root, target) }
  } catch { return undefined }
}

/**
 * Copy the report's artifact files into `<stateDir>/artifacts/<runId>/` and record their digest, so every attachment is
 * a persistent, verifiable file the validation ledger can reference. Missing files are dropped from the report (a
 * worker claiming an artifact that does not exist is not evidence).
 * R04 of the re-acceptance: a CLI worker writes its report and artifacts into the executor-allocated `resultDir`
 * outside the worktree, so the source boundary must accept that directory too — otherwise one attachment comes back as
 * zero and the run still settles as if the evidence existed.
 * @param {{ stateDir?: string, runId?: string, cwd?: string, roots?: string[], report?: any, now?: string }} input
 */
export async function persistRunAttachments({ stateDir, runId, cwd, roots = [], report, now = new Date().toISOString() }) {
  if (!report || typeof report !== 'object' || !nonEmpty(stateDir) || !nonEmpty(runId) || !nonEmpty(cwd)) return report
  const dir = join(stateDir, 'artifacts', runId)
  const artifacts = []
  const boundaries = [cwd, ...roots.filter(nonEmpty)]
  for (const entry of Array.isArray(report.artifacts) ? report.artifacts : []) {
    if (!entry || !nonEmpty(entry.path)) continue
    let inside
    for (const boundary of boundaries) {
      inside = await resolveInside(boundary, entry.path)
      if (inside) break
    }
    if (!inside) continue
    let bytes
    try {
      const info = await stat(inside.target)
      if (!info.isFile() || info.size === 0) continue
      bytes = await readFile(inside.target)
    } catch { continue }
    const stored = `artifact-${inside.rel.split(/[\\/]/).join('-')}`
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      // 写的就是校验过的那一份字节：路径在校验与复制之间变了，也不会把另一份内容记成证据。
      await writeFile(join(dir, stored), bytes, { mode: 0o600 })
      artifacts.push({ ...entry, path: entry.path.trim(), ref: `${runId}/${stored}`, sha256: sha256(bytes),
        bytes: bytes.length, at: nonEmpty(entry.at) ? entry.at : now })
    } catch { /* an unreadable state dir must not fail the repair path; the artifact just stays unreferenced */ }
  }
  return { ...report, artifacts, schemaVersion: ATTACHMENT_SCHEMA_VERSION }
}
