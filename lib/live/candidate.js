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
import { git } from './repo.js'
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
