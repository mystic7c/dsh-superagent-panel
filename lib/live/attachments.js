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
import { EVIDENCE_LIMITS, clipBytes, sanitizeText } from './evidence.js'
import { isValidRedEvent } from './worker-tools.js'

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
 * Persist the failing output an artifact path points at, bounded and redacted. Missing, empty or out-of-boundary
 * files simply contribute no output; the Red record itself still keeps its artifact reference.
 */
async function redOutputOf(boundaries, artifact) {
  let inside
  for (const boundary of boundaries) {
    inside = await resolveInside(boundary, artifact)
    if (inside) break
  }
  if (!inside) return undefined
  try {
    const info = await stat(inside.target)
    if (!info.isFile() || info.size === 0) return undefined
    const raw = await readFile(inside.target, 'utf8')
    const bounded = clipBytes(sanitizeText(raw, Number.MAX_SAFE_INTEGER), EVIDENCE_LIMITS.patchBytes)
    return bounded.text ? { output: bounded.text, truncated: bounded.truncated } : undefined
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
  const red = []
  for (const [index, entry] of (Array.isArray(report.red) ? report.red : []).entries()) {
    if (!isValidRedEvent(entry)) continue
    const artifact = sanitizeText(entry.artifact, EVIDENCE_LIMITS.path).trim()
    const canonical = {
      scenarioIds: entry.scenarioIds.map(item => item.trim()),
      command: sanitizeText(entry.command, EVIDENCE_LIMITS.text).trim(),
      exitCode: entry.exitCode,
      artifact,
      at: nonEmpty(entry.at) ? entry.at : now,
      verifier: { kind: 'worker' },
    }
    const output = await redOutputOf(boundaries, entry.artifact.trim())
    const body = Buffer.from(JSON.stringify({ ...canonical, ...output ? output : {} }, null, 2), 'utf8')
    const stored = `red-${index + 1}.json`
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await writeFile(join(dir, stored), body, { mode: 0o600 })
      red.push({ ...canonical, ref: `${runId}/${stored}`, sha256: sha256(body), bytes: body.length })
    } catch {
      // An unreadable state dir must not fail the run; the Red record stays without a verifiable ref.
      red.push(canonical)
    }
  }
  return { ...report, artifacts, ...(Array.isArray(report.red) || red.length ? { red } : {}),
    schemaVersion: ATTACHMENT_SCHEMA_VERSION }
}
