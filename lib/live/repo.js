/**
 * Git worktree management and branch guards for the executor. All commands run through execFile (no shell), so ticket
 * titles can never become shell syntax. The forbidden-branch checks here are the last line of defence: even if a model
 * asks to push to dev, the executor refuses before touching the remote.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

const run = promisify(execFile)

/** Branches the executor must never push to or commit on. */
export const PROTECTED_BRANCHES = ['dev', 'develop', 'main', 'master']

/** A refusal raised before any destructive git operation; `code` is stable for the panel and tests. */
export class RepoError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

/** File patterns the executor refuses to push: secrets, generated output, local tool state, EBS write scripts. */
export const FORBIDDEN_PATH_PATTERNS = [
  // Case-insensitive on purpose: the executor runs on macOS/APFS and Windows, where `.ENV` *is* `.env`. A
  // case-sensitive pattern let a worker commit and push a secret by changing its capitalization.
  /(^|\/)\.env($|\.)/i, /(^|\/)secrets\//i, /(^|\/)\.flyway-args\.txt$/i, /(^|\/)node_modules\//i,
  /(^|\/)logs\//i, /(^|\/)graphify-out\//i, /(^|\/)\.DS_Store$/i, /(^|\/)\.history\//i,
  /^db\/apps\//i,
]

/** Run one git command in `cwd`; returns trimmed stdout. */
export async function git(args, cwd, { timeoutMs = 120_000, trim = true } = /** @type {Record<string, any>} */ ({})) {
  const { stdout } = await run('git', args, { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 })
  const text = String(stdout)
  // Porcelain -z output starts with a status column that can be a space; trimming would corrupt the first path.
  return trim ? text.trim() : text
}

/** Assert that `repo` is a git work tree and return its top-level path. */
export async function ensureRepo(repo) {
  if (typeof repo !== 'string' || !repo) throw new RepoError('repo-unset', 'repo path is not configured')
  let top
  try { top = await git(['rev-parse', '--show-toplevel'], repo, { timeoutMs: 20_000 }) }
  catch { throw new RepoError('repo-invalid', `${repo} is not a git work tree`) }
  return top
}

/** Validate a ticket id used as a branch/worktree name; keeps names filesystem- and git-safe. */
export function assertTicketId(ticketId) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,48}$/.test(ticketId)) throw new RepoError('ticket-id', `unsafe ticket id: ${ticketId}`)
  return ticketId
}

/**
 * Validate a plain branch name that arrives from live.json and is handed to git as a bare argument. `git fetch origin
 * <value>` treats a leading `-` as an option, so a hand-edited `baseBranch: "--upload-pack=…"` ran a command instead of
 * fetching. This is the check-ref-format subset that matters here: no option-looking names, no empty/`.`/`..` segments.
 */
export function assertBranchName(branch, label = 'branch') {
  const name = typeof branch === 'string' ? branch.trim() : ''
  if (!name) throw new RepoError('branch-name', `${label} name is empty`)
  if (name.startsWith('-') || /\s/.test(name) || name.includes('..') || name.includes('//')
    || !/^[A-Za-z0-9._/-]{1,200}$/.test(name)
    || name.split('/').some(part => part === '.' || part === '')) {
    throw new RepoError('branch-name', `unsafe ${label} name: ${name}`)
  }
  return name
}

/** Validate a feature branch name and refuse protected branches. */
export function assertFeatureBranch(branch, featurePrefix) {
  if (typeof branch !== 'string' || !branch) throw new RepoError('branch-name', 'branch name is empty')
  if (PROTECTED_BRANCHES.some(protectedName => branch === protectedName || branch.startsWith(`${protectedName}/`))) {
    throw new RepoError('branch-protected', `refusing to use protected branch ${branch}`)
  }
  if (!branch.startsWith(featurePrefix)) throw new RepoError('branch-prefix', `branch ${branch} does not start with ${featurePrefix}`)
  if (!/^[A-Za-z0-9._/-]{3,120}$/.test(branch) || branch.split('/').some(part => part === '..' || part === '.' || part === '')) {
    throw new RepoError('branch-name', `unsafe branch name: ${branch}`)
  }
  return branch
}

/** What a worker sees when it tries to deliver from inside its ticket worktree. */
export const PUSH_GUARD_MESSAGE = 'superagent: 工单 worktree 不能推送——交付由执行器负责'

/** The pre-push hook installed into a ticket worktree: every push out of the worktree is refused. */
const PUSH_GUARD_HOOK = `#!/bin/sh
# superagent push guard: a ticket worktree never pushes. The executor pushes the branch from its own process
# (git push --no-verify), so delivery stays one auditable step.
echo "${PUSH_GUARD_MESSAGE}" >&2
exit 1
`

/**
 * Install the push guard for one ticket worktree and return the hook path.
 *
 * A linked worktree shares `$GIT_COMMON_DIR/hooks` with the person's own checkout, so the hook cannot live there —
 * it would block their pushes too. Hooks are per-worktree only through `core.hooksPath`, which git honours per
 * worktree once `extensions.worktreeConfig` is on; the hook directory itself is kept inside the common git dir so it
 * never shows up in the worktree's `git status` or diff.
 * @param {{path: string, timeoutMs?: number}} options
 * @returns {Promise<string>}
 */
export async function installPushGuard({ path, timeoutMs = 60_000 }) {
  const common = await git(['rev-parse', '--git-common-dir'], path, { timeoutMs })
  // `--git-common-dir` is absolute in a linked worktree and relative in a main checkout; resolve both against the tree.
  const gitDir = resolve(path, common)
  // The extension has to be on before `--worktree` is written, and both writes stay local to this repository.
  await git(['config', '--local', 'extensions.worktreeConfig', 'true'], path, { timeoutMs })
  const hooksDir = join(gitDir, 'sa-hooks', 'no-push')
  await mkdir(hooksDir, { recursive: true })
  const hook = join(hooksDir, 'pre-push')
  await writeFile(hook, PUSH_GUARD_HOOK)
  // writeFile keeps the umask; git only runs a hook it can execute.
  await chmod(hook, 0o755)
  await git(['config', '--worktree', 'core.hooksPath', hooksDir], path, { timeoutMs })
  return hook
}

/**
 * Create (or reuse) one ticket worktree based on the current remote base branch.
 * @param {{repo: any, worktreeRoot: string, baseBranch: string, featurePrefix: string, ticketId: string, timeoutMs?: number}} options
 * @returns {Promise<{path:string, branch:string, baseRef:string, baseSha:string, reused:boolean}>}
 */
export async function prepareWorktree({ repo, worktreeRoot, baseBranch, featurePrefix, ticketId, timeoutMs = 180_000 }) {
  assertTicketId(ticketId)
  // The base branch comes from live.json, not from this code: validate it before it reaches `git fetch` as an argument.
  assertBranchName(baseBranch, 'base branch')
  await ensureRepo(repo)
  const branch = assertFeatureBranch(`${featurePrefix}${ticketId}`, featurePrefix)
  await mkdir(worktreeRoot, { recursive: true })
  // git reports canonical paths; resolve the symlinked macOS /var path so an existing worktree is detected.
  const root = realpathSync(worktreeRoot)
  const path = join(root, ticketId)
  let baseRef = `origin/${baseBranch}`
  let baseSha
  try {
    await git(['fetch', 'origin', baseBranch], repo, { timeoutMs })
    baseSha = await git(['rev-parse', baseRef], repo)
  } catch {
    baseRef = baseBranch
    baseSha = await git(['rev-parse', baseRef], repo)
  }
  const listed = await git(['worktree', 'list', '--porcelain'], repo)
  // Exact line match: a prefix test let ticket `tkt_1` claim the block of `tkt_10`, which reported a branch
  // mismatch and made the short id impossible to prepare while the long one existed.
  const existing = listed.split('\n\n').find(block =>
    block.split('\n').some(line => line === `worktree ${path}`))
  if (existing) {
    const currentBranch = (existing.split('\n').find(line => line.startsWith('branch refs/heads/')) ?? '').replace('branch refs/heads/', '')
    if (currentBranch !== branch) throw new RepoError('worktree-conflict', `worktree ${path} exists on branch ${currentBranch}, expected ${branch}`)
    // A worktree prepared before the guard existed still has to refuse pushes.
    await installPushGuard({ path, timeoutMs })
    return { path, branch, baseRef, baseSha, reused: true }
  }
  const branchExists = await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repo).then(() => true, () => false)
  if (branchExists) await git(['worktree', 'add', path, branch], repo, { timeoutMs })
  else await git(['worktree', 'add', '-b', branch, path, baseRef], repo, { timeoutMs })
  await installPushGuard({ path, timeoutMs })
  return { path, branch, baseRef, baseSha, reused: false }
}

/** Remove a ticket worktree and (optionally) its local branch; report whether each one actually disappeared. */
export async function removeWorktree({ repo, path, branch, keepBranch = false, timeoutMs = 120_000 }) {
  await ensureRepo(repo)
  let worktreeRemoved = false
  let branchRemoved = false
  let branchKept = false
  if (typeof path === 'string' && path) {
    try { await git(['worktree', 'remove', '--force', path], repo, { timeoutMs }); worktreeRemoved = true } catch { /* already gone */ }
    if (!worktreeRemoved && !existsSync(path)) worktreeRemoved = true
  }
  if (keepBranch) branchKept = Boolean(branch)
  else if (typeof branch === 'string' && branch) {
    if (PROTECTED_BRANCHES.includes(branch)) branchKept = true
    else {
      try {
        await git(['branch', '-D', branch], repo, { timeoutMs })
        branchRemoved = true
      } catch { /* already gone or checked out elsewhere */ }
      if (!branchRemoved) {
        const exists = await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repo).then(() => true, () => false)
        if (!exists) branchRemoved = true
      }
    }
  }
  return { worktreeRemoved, branchRemoved, branchKept }
}

/**
 * Delete one feature branch from `origin`. A branch that is already gone counts as deleted so a retried acceptance
 * stays idempotent; any other failure is raised for the caller to record without rolling back the acceptance.
 */
export async function deleteRemoteBranch({ repo, branch, timeoutMs = 120_000 }) {
  await ensureRepo(repo)
  if (typeof branch !== 'string' || !branch) throw new RepoError('branch-name', 'branch name is empty')
  if (PROTECTED_BRANCHES.some(name => branch === name || branch.startsWith(`${name}/`))) {
    throw new RepoError('branch-protected', `refusing to delete protected branch ${branch}`)
  }
  try {
    await git(['push', 'origin', '--delete', branch], repo, { timeoutMs })
    return { deleted: true }
  } catch (error) {
    const output = `${String(error?.stdout ?? '')}\n${String(error?.stderr ?? '')}\n${String(error?.message ?? '')}`
    if (/remote ref does not exist|branch .* not found/i.test(output)) return { deleted: true, alreadyGone: true }
    const detail = String(error?.stderr ?? error?.message ?? error).trim()
    throw new RepoError('remote-delete-failed', `cannot delete remote branch ${branch}: ${detail}`)
  }
}

/** Parse `git status --porcelain=v1 -z` into [{status, path, originalPath?}] (renames are split by NUL). */
export function parseStatus(raw) {
  const parts = String(raw ?? '').split('\0').filter(Boolean)
  const entries = []
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index]
    if (entry.length < 4) continue
    const status = entry.slice(0, 2)
    const path = entry.slice(3)
    if (status.includes('R') || status.includes('C')) {
      const originalPath = parts[index + 1]
      if (originalPath !== undefined) index += 1
      entries.push({ status, path, originalPath })
    } else entries.push({ status, path })
  }
  return entries
}

/** Every path the ticket touched: committed since base, staged, unstaged and untracked. */
export async function changedPaths(cwd, baseSha) {
  const paths = new Set()
  const status = parseStatus(await git(['status', '--porcelain=v1', '-z'], cwd, { trim: false }))
  for (const entry of status) {
    // An untracked directory is reported as `?? dir/`; expand it below so path guards see the files.
    if (entry.status.trim() === '??') continue
    paths.add(entry.path)
    if (entry.originalPath) paths.add(entry.originalPath)
  }
  for (const path of (await git(['ls-files', '--others', '--exclude-standard', '-z'], cwd, { trim: false })).split('\0').filter(Boolean)) paths.add(path)
  // Commits the remote does not have yet: the fallback when the base ref cannot be diffed. Public, because a push
  // guard that silently lost these paths would let a committed secret through (the diff used to be swallowed whole).
  const unpushed = async () => {
    try {
      return (await git(['log', '--format=', '--name-only', 'HEAD', '--not', '--remotes'], cwd)).split('\n').filter(Boolean)
    } catch { return undefined }
  }
  if (baseSha) {
    try {
      for (const path of (await git(['diff', '--name-only', `${baseSha}...HEAD`], cwd)).split('\n').filter(Boolean)) paths.add(path)
    } catch (error) {
      const commits = await unpushed()
      if (!commits) throw error
      for (const path of commits) paths.add(path)
    }
  } else {
    for (const path of await unpushed() ?? []) paths.add(path)
  }
  return [...paths].sort()
}

/** Return the first forbidden path, or undefined when every path is allowed. `extraPatterns` adds repository rules. */
export function forbiddenPath(paths, extraPatterns = []) {
  const patterns = extraPatterns.length ? [...FORBIDDEN_PATH_PATTERNS, ...extraPatterns] : FORBIDDEN_PATH_PATTERNS
  for (const path of paths) if (patterns.some(pattern => pattern.test(path))) return path
  return undefined
}

/**
 * Secret-looking paths that must never reach a diff or a persisted evidence pack. Wider than the commit guard: a
 * repository may legitimately track a key or a certificate bundle, and its *body* is still the secret.
 */
export const SECRET_PATH_PATTERNS = [
  /(^|\/)(\.env[^/]*|secrets?|node_modules|logs|\.git)(\/|$)/i,
  /(^|\/)(id_rsa|id_ed25519)(\.|$)/i,
  /\.(pem|key|p12|pfx)$/i,
]

/** Whether one repository-relative path looks secret; `forbiddenPath` remains the commit-time allow list. */
export function sensitivePath(path) {
  const text = String(path ?? '')
  return SECRET_PATH_PATTERNS.some(pattern => pattern.test(text)) || Boolean(forbiddenPath([text]))
}

/** Current branch name of a worktree. */
export async function currentBranch(cwd) {
  return git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)
}

/** Current HEAD of the worktree; used to tell an already-pushed HEAD from a new local commit before retrying. */
export async function headSha(cwd) {
  return git(['rev-parse', 'HEAD'], cwd)
}

/** Whether the worktree has any change (staged, unstaged or untracked). */
export async function hasChanges(cwd) {
  return (await git(['status', '--porcelain=v1', '-z'], cwd)).length > 0
}

/** Stage everything and commit; returns {sha, subject}. */
export async function commitAll({ cwd, message, authorName = 'Superagent', authorEmail = 'superagent@local' }) {
  const safe = String(message ?? '').trim()
  if (!safe) throw new RepoError('commit-message', 'commit message is empty')
  await git(['add', '-A'], cwd)
  await git(['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`, 'commit', '-m', safe], cwd)
  return { sha: await git(['rev-parse', 'HEAD'], cwd), subject: safe.split('\n')[0] }
}

/**
 * Extract the merge-request URL GitLab prints after a push-option creation (or the new-MR URL).
 *
 * GitHub has no push-option MR creation: it ignores the `merge_request.*` options and prints a
 * "Create a pull request ... visiting: https://github.com/<owner>/<repo>/pull/new/<branch>" line instead.
 * That URL is not an existing PR, so it is returned as a pending MR (`created: false`): the Ticket then
 * reaches `mr-open`/`ci-pending` instead of the in-flight `pushed`, which keeps it visible to the
 * manual-repository verification loop (a person still has to open and merge the PR).
 */
export function parseMergeRequestFromPush(output) {
  const text = String(output ?? '')
  const created = /(https?:\/\/[^\s]+\/-\/merge_requests\/(\d+))/.exec(text)
  if (created) return { webUrl: created[1], iid: Number(created[2]) }
  const create = /(https?:\/\/[^\s]*\/merge_requests\/new\?[^\s]*)/.exec(text)
  if (create) return { webUrl: create[1], iid: undefined, created: false }
  // GitHub: `pull/new/<branch>` is the create-PR page; strip trailing punctuation the remote may append.
  const githubCreate = /(https?:\/\/[^\s]+\/pull\/new\/[^\s]+)/.exec(text)
  if (githubCreate) return { webUrl: githubCreate[1].replace(/[.,;:)\]]+$/, ''), iid: undefined, created: false }
  return undefined
}

/**
 * Push one feature branch; refuses protected branches and force pushes. `pushOptions` map to `git push -o` flags.
 *
 * `forceWithLease` is the single deliberate exception, and only the executor's merge-repair run passes it: a ticket
 * branch rebased onto a moving base is no longer a fast-forward, so it cannot be delivered any other way. The lease
 * keeps it safe: the push fails if someone else moved the branch since the fetch, instead of overwriting their work.
 */
export async function pushBranch({ cwd, branch, featurePrefix, dryRun = false, timeoutMs = 180_000, pushOptions = [],
  forceWithLease = false }) {
  assertFeatureBranch(branch, featurePrefix)
  const options = pushOptions.flatMap(option => ['-o', String(option)])
  // The executor is the one party allowed to deliver, so it bypasses the pre-push guard it installed in the worktree.
  const argv = ['push', '--no-verify', '-u', ...forceWithLease ? ['--force-with-lease'] : [], 'origin', branch, ...options]
  if (dryRun) return { dryRun: true, argv: ['git', ...argv] }
  const { stdout, stderr } = await run('git', argv, { cwd, timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024 })
  const output = `${String(stdout)}\n${String(stderr)}`
  return { pushed: true, branch, sha: await git(['rev-parse', 'HEAD'], cwd), output,
    mergeRequest: parseMergeRequestFromPush(output) }
}

/**
 * Read the remote SHA of one branch without mutating anything. A lost push response is reconciled through this: only a
 * real remote read can prove the branch arrived, and a failed read stays `checked:false` (unknown) instead of being
 * mistaken for "not pushed" and blindly retried (AC-04).
 * @returns {Promise<{checked:boolean, exists?:boolean, sha?:string}>}
 */
export async function remoteBranchSha({ cwd, branch, timeoutMs = 60_000 }) {
  if (typeof branch !== 'string' || !branch) return { checked: false }
  try {
    const out = await git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], cwd, { timeoutMs })
    const sha = String(out).split(/\s+/).filter(Boolean)[0]
    return { checked: true, exists: Boolean(sha), ...(sha ? { sha } : {}) }
  } catch {
    return { checked: false }
  }
}

/** Full local safeguard for one prepared ticket: no protected branch, no forbidden paths. */
export async function assertSafeWorktree({ cwd, branch, featurePrefix, baseSha, extraPatterns = [] }) {
  assertFeatureBranch(branch, featurePrefix)
  const current = await currentBranch(cwd)
  if (current !== branch) throw new RepoError('branch-mismatch', `worktree is on ${current}, expected ${branch}`)
  const paths = await changedPaths(cwd, baseSha)
  const forbidden = forbiddenPath(paths, extraPatterns)
  if (forbidden) throw new RepoError('forbidden-path', `refusing to push forbidden path: ${forbidden}`)
  return { branch, paths }
}
