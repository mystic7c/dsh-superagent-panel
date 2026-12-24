/**
 * N04 候选冻结与验证现场（T03，AC-SDLC-013/016/027/039）。
 *
 * 一个问题：执行器验证的是「工作树此刻的样子」，但工作树在验证期间仍可被 worker 改写，且复核者看到的是分支而不是
 * 一个可寻址的候选。这里把工作树（含未跟踪的新文件）冻成一个 git 提交对象——不移动分支、不推送——验证只针对这个
 * 提交，验证前后再比一次检出，就能如实说出「候选是否在验证期间被改过」。
 *
 * 边界（如实表达，AC-SDLC-027）：git 工作树没有沙箱；这里只做「冻结 + 变化检测」，不宣称阻挡了写入。写入检测到
 * 就把结果标记为不可采用，而不是假装验证有效。
 */

import { createHash } from 'node:crypto'
import { access, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { git, changedPaths } from './repo.js'
import { canonicalJson } from './workflow-store.js'

export const CANDIDATE_SCHEMA_VERSION = 1

/** Candidate failures carry the status the HTTP layer should answer with. */
export class CandidateError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   */
  constructor(status, message) {
    super(message)
    this.name = 'CandidateError'
    this.status = status
  }
}

const sha256 = text => createHash('sha256').update(text).digest('hex')

/** A candidate id is stable for the frozen content, so re-freezing the same tree yields the same id. */
export const candidateIdOf = digest => `cand_${String(digest).slice(0, 16)}`

/**
 * `git diff --name-status -z` → `[{ status, path }]`. `-z` keeps filenames with spaces readable.
 * @param {string} raw
 */
export function parseNameStatus(raw) {
  const parts = String(raw ?? '').split('\0').filter(part => part.length > 0)
  const entries = []
  for (let index = 0; index < parts.length; index += 1) {
    const status = parts[index]
    if (!/^[A-Z]/.test(status)) continue
    const path = parts[index + 1]
    if (path === undefined) break
    index += 1
    entries.push({ status, path })
  }
  return entries.sort((left, right) => left.path.localeCompare(right.path))
}

/**
 * Freeze the current worktree into a commit object without moving the branch.
 * `git add -A` first, so files the worker created (even untracked) are part of the candidate (AC-SDLC-013).
 * @param {{ cwd: string, baseSha: string, ticketId?: string, at?: string, message?: string }} input
 */
export async function freezeCandidate({ cwd, baseSha, ticketId, at, message }) {
  if (!baseSha) throw new CandidateError(409, '冻结候选需要基线提交（baseSha）')
  await git(['add', '-A'], cwd)
  const tree = String(await git(['write-tree'], cwd)).trim()
  const commit = String(await git(['commit-tree', tree, '-p', baseSha, '-m',
    message ?? `superagent: candidate ${ticketId ?? ''}`.trim()], cwd)).trim()
  const files = parseNameStatus(await git(['diff', '--name-status', '-z', baseSha, commit], cwd, { trim: false }))
  const digest = sha256(canonicalJson({ baseSha, tree, files }))
  return {
    schemaVersion: CANDIDATE_SCHEMA_VERSION,
    id: candidateIdOf(digest),
    baseSha,
    commit,
    tree,
    digest,
    files,
    newFiles: files.filter(entry => entry.status === 'A').map(entry => entry.path),
    at: at ?? new Date().toISOString(),
  }
}

/**
 * Compare the worktree with a frozen candidate. `same` false means the candidate moved under the verifier (AC-SDLC-016/027).
 * @param {{ cwd: string, candidate: any }} input
 */
export async function candidateDrift({ cwd, candidate }) {
  if (!candidate?.tree) throw new CandidateError(400, '缺少已冻结的候选')
  await git(['add', '-A'], cwd)
  const tree = String(await git(['write-tree'], cwd)).trim()
  if (tree === candidate.tree) return { same: true, tree, changed: [] }
  const changed = parseNameStatus(await git(['diff', '--name-status', '-z', candidate.tree, tree], cwd, { trim: false }))
  return { same: false, tree, changed }
}

/**
 * Restore the worktree to the frozen candidate: every post-freeze edit is discarded, so rework continues from the exact
 * candidate a reviewer read (AC-SDLC-013). Ignored files (`-x` not passed) stay, so local state is not wiped.
 * @param {{ cwd: string, candidate: any }} input
 */
export async function restoreCandidate({ cwd, candidate }) {
  if (!candidate?.commit) throw new CandidateError(400, '缺少已冻结的候选提交')
  await git(['reset', '--hard', candidate.commit], cwd)
  await git(['clean', '-fd'], cwd)
  const head = String(await git(['rev-parse', 'HEAD'], cwd)).trim()
  const tree = String(await git(['rev-parse', 'HEAD^{tree}'], cwd)).trim()
  if (tree !== candidate.tree) throw new CandidateError(409, `恢复候选后树不一致（${tree.slice(0, 8)} ≠ ${String(candidate.tree).slice(0, 8)}）`)
  return { head, tree }
}

/**
 * The diff a reviewer reads: the candidate's own patch, not the branch's history.
 * @param {{ cwd: string, candidate: any, maxChars?: number }} input
 */
export async function candidateDiff({ cwd, candidate, maxChars = 200_000 }) {
  if (!candidate?.baseSha || !candidate?.commit) throw new CandidateError(400, '缺少已冻结的候选')
  const stat = String(await git(['diff', '--stat', candidate.baseSha, candidate.commit], cwd))
  const patch = String(await git(['diff', candidate.baseSha, candidate.commit], cwd, { trim: false }))
  return { stat, patch: patch.slice(0, maxChars), truncated: patch.length > maxChars }
}

/**
 * N04/M04：从一个已冻结的候选建一处独立的验证现场——detached worktree + 清单——让复核跑的不是执行器那棵还在变的
 * 工作树。清单记着候选的身份（id/digest/commit/tree）与本现场检出后核对到的树；核不上就不给现场。
 *
 * R10/R11: the manifest lives **outside** the checked-out tree (writing it inside made the scene dirty the moment it
 * existed), and the directory is unique per attempt. A duplicate request is a conflict, never a reason to delete a
 * scene another reviewer may still be using.
 * @param {{ repo: string, candidate: any, baseDir: string, ticketId?: string, attempt?: string, at?: string }} input
 */
export async function createValidationScene({ repo, candidate, baseDir, ticketId = '', attempt = '', at = new Date().toISOString() }) {
  if (!candidate?.commit || !candidate?.tree) throw new CandidateError(400, '缺少已冻结的候选提交')
  const suffix = attempt ? String(attempt).replace(/[^A-Za-z0-9._-]/g, '-') : new Date(at).getTime().toString(36)
  const dir = join(baseDir, `validation-${ticketId || 'candidate'}-${String(candidate.id ?? 'cand').slice(-8)}-${suffix}`)
  const manifestFile = `${dir}.manifest.json`
  await mkdir(baseDir, { recursive: true })
  // R11: an existing scene is somebody else's; refuse before touching it (git would fail anyway, but its error is not
  // a 409 and the caller must not be tempted to clean the path up).
  if (await access(dir).then(() => true, () => false)) {
    throw new CandidateError(409, `验证现场 ${dir} 已存在：换一个 attempt 或核验并复用，不能删除它`)
  }
  let created = false
  try {
    await git(['worktree', 'add', '--detach', dir, candidate.commit], repo)
    created = true
    const tree = String(await git(['rev-parse', 'HEAD^{tree}'], dir)).trim()
    if (tree !== candidate.tree) {
      throw new CandidateError(409, `验证现场检出的树与候选不一致（${tree.slice(0, 8)} ≠ ${String(candidate.tree).slice(0, 8)}）`)
    }
    // R10: a freshly initialised scene must read as clean; anything else means the checkout is not the candidate.
    const dirty = String(await git(['status', '--porcelain'], dir)).trim()
    if (dirty) throw new CandidateError(409, `验证现场检出后不是干净的候选树：${dirty.split('\n').slice(0, 3).join('；')}`)
    const manifest = {
      schemaVersion: CANDIDATE_SCHEMA_VERSION, ticketId, createdAt: at,
      ...(candidate.kind === 'integration' ? { kind: candidate.kind, baseline: candidate.baseline,
        children: Array.isArray(candidate.children) ? candidate.children : [] } : {}),
      candidate: { id: candidate.id, digest: candidate.digest, commit: candidate.commit, tree: candidate.tree,
        baseSha: candidate.baseSha, files: Array.isArray(candidate.files) ? candidate.files : [],
        ...(candidate.kind === 'integration' ? { kind: candidate.kind } : {}) },
      scene: { dir, checkedOutTree: tree },
    }
    await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    return { dir, manifestFile, manifest, remove: () => removeValidationScene({ repo, dir }) }
  } catch (error) {
    // R11: only a scene this call actually created may be cleaned up; an existing directory is somebody else's.
    if (created) await git(['worktree', 'remove', '--force', dir], repo).catch(() => rm(dir, { recursive: true, force: true }))
    if (!created && error?.code === 'EEXIST') throw new CandidateError(409, `验证现场 ${dir} 已存在：换一个 attempt 或核验并复用，不能删除它`)
    throw error
  }
}

/** Remove a validation scene; the candidate commit itself stays (it is what the reviewer read). */
export async function removeValidationScene({ repo, dir }) {
  await git(['worktree', 'remove', '--force', dir], repo).catch(async () => { await rm(dir, { recursive: true, force: true }) })
  return { removed: true }
}

/**
 * A dedicated detached read-only worktree for a read-only run (UC-WRITE-SERIALIZATION). It never reuses the ticket's
 * implementation worktree, has its own directory and an out-of-tree manifest, and is verified against its base commit.
 */
export async function createReadonlySite({ repo, dir, commit, ticketId = '', attempt = '', at = new Date().toISOString() }) {
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(commit)) throw new CandidateError(400, '只读现场缺少有效的基线提交')
  if (typeof dir !== 'string' || !dir.trim()) throw new CandidateError(400, '只读现场缺少路径')
  const manifestFile = `${dir}.manifest.json`
  await mkdir(join(dir, '..'), { recursive: true })
  if (await access(dir).then(() => true, () => false)) {
    throw new CandidateError(409, `只读现场 ${dir} 已存在：换一次尝试或核对后再处理，不能覆盖`)
  }
  let created = false
  try {
    await git(['worktree', 'add', '--detach', dir, commit], repo)
    created = true
    const head = String(await git(['rev-parse', 'HEAD'], dir)).trim()
    if (head !== commit.toLowerCase()) throw new CandidateError(409, `只读现场检出 ${head.slice(0, 8)} 与记录基线 ${commit.slice(0, 8)} 不一致`)
    const dirty = String(await git(['status', '--porcelain'], dir)).trim()
    if (dirty) throw new CandidateError(409, `只读现场检出后不是干净树：${dirty.split('\n').slice(0, 3).join('；')}`)
    const manifest = {
      schemaVersion: CANDIDATE_SCHEMA_VERSION, kind: 'readonly-site', ticketId, attempt, createdAt: at,
      site: { dir, commit: commit.toLowerCase(), head, mode: 'readonly' },
    }
    await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    return { dir, manifestFile, manifest, remove: () => removeValidationScene({ repo, dir }) }
  } catch (error) {
    if (created) await removeValidationScene({ repo, dir }).catch(() => {})
    throw error
  }
}

// Checkpoint objects are private to the goal. Never reset a dirty checkout.
export async function assistanceCommit(cwd, baseSha, checkpoint) {
  const {commit,tree}=checkpoint
  if (baseSha!==checkpoint.baseSha || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)
      || await git(['rev-parse',commit+'^{tree}'],cwd)!==tree
      || await git(['rev-parse',commit+'^'],cwd)!==baseSha)
    throw new CandidateError(409,'协助检查点基线或文件树不匹配')
  return commit
}

export async function resumeAssistance({path,baseSha},checkpoint) {
  const commit=await assistanceCommit(path,baseSha,checkpoint)
  if(await git(['rev-parse','HEAD'],path)!==baseSha) throw new CandidateError(409,'恢复现场基线改变')
  if ((await changedPaths(path,baseSha)).length) {
    if (await git(['write-tree'],path)===checkpoint.tree && !(await git(['diff','--name-only',commit,'--'],path))
      && !(await git(['ls-files','--others','--exclude-standard'],path))) return
    throw new CandidateError(409,'恢复现场不干净')
  }
  await git(['restore','--source='+commit,'--staged','--worktree','--','.'],path)
  if (await git(['write-tree'],path)!==checkpoint.tree) throw new CandidateError(409,'恢复后文件树不一致')
}
