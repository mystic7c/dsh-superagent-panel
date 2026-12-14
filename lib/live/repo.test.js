import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { prepareWorktree, removeWorktree, deleteRemoteBranch, changedPaths, forbiddenPath, commitAll, pushBranch,
  assertSafeWorktree, assertFeatureBranch, assertTicketId, assertBranchName, parseStatus, RepoError,
  parseMergeRequestFromPush, installPushGuard, PUSH_GUARD_MESSAGE } from './repo.js'

const run = promisify(execFile)
const git = (cwd, ...args) => run('git', args, { cwd }).then(result => String(result.stdout).trim())

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'superagent-repo-'))
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  const worktreeRoot = join(root, 'worktrees')
  await git(root, 'init', '--bare', origin)
  await git(root, 'init', '-b', 'dev', repo)
  await git(repo, 'config', 'user.name', 'Test')
  await git(repo, 'config', 'user.email', 'test@example.com')
  await writeFile(join(repo, 'README.md'), 'hello\n')
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '-m', 'init')
  await git(repo, 'remote', 'add', 'origin', origin)
  await git(repo, 'push', '-u', 'origin', 'dev')
  return { root, origin, repo, worktreeRoot }
}

test('prepareWorktree creates a feature worktree from origin/dev and reuses it', async () => {
  const f = await fixture()
  try {
    const first = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_test001' })
    assert.equal(first.branch, 'feature/tkt_test001')
    assert.equal(first.reused, false)
    assert.equal(await git(first.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/tkt_test001')
    const second = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_test001' })
    assert.equal(second.reused, true)
    assert.equal(second.path, first.path)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('rework prepared on the same Ticket reuses its worktree and keeps the uncommitted candidate (AC-SDLC-014)', async () => {
  const f = await fixture()
  try {
    const first = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_rework' })
    // A failed round leaves uncommitted edits behind; the next attempt (revision/retry) must work on them, not on a copy.
    await writeFile(join(first.path, 'candidate.js'), 'export const answer = 42\n')
    const again = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_rework' })
    assert.equal(again.reused, true)
    assert.equal(again.path, first.path, 'rework happens in the same worktree, never a copy')
    assert.equal(await readFile(join(first.path, 'candidate.js'), 'utf8'), 'export const answer = 42\n')
    // A different Ticket is the one case that gets its own worktree.
    const other = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_other' })
    assert.equal(other.reused, false)
    assert.notEqual(other.path, first.path)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('changedPaths sees committed and uncommitted paths, and forbiddenPath catches secrets', async () => {
  const f = await fixture()
  try {
    const prepared = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_test002' })
    await mkdir(join(prepared.path, 'ebs'), { recursive: true })
    await writeFile(join(prepared.path, 'ebs', 'Validator.java'), 'class Validator {}\n')
    await writeFile(join(prepared.path, '.env'), 'SECRET=1\n')
    const paths = await changedPaths(prepared.path, prepared.baseSha)
    assert.ok(paths.includes('ebs/Validator.java'))
    assert.ok(paths.includes('.env'))
    assert.equal(forbiddenPath(paths), '.env')
    assert.equal(forbiddenPath(['ebs/Validator.java']), undefined)
    // macOS/APFS and Windows are case-insensitive: `.ENV` is the same file as `.env`, and Secrets/ is the same dir.
    assert.equal(forbiddenPath(['.ENV']), '.ENV')
    assert.equal(forbiddenPath(['Secrets/key.pem']), 'Secrets/key.pem')
    assert.equal(forbiddenPath(['Node_Modules/x.js']), 'Node_Modules/x.js')
    // db/apps/ is a repository's controlled PL/SQL source (ml-ebs), not a deployment artifact: it must be deliverable.
    assert.equal(forbiddenPath(['db/apps/ap/Ml_Ap_Invoice_Push_Ebs_Pkg.pck']), undefined)
    assert.match(parseStatus('?? a.txt\0')[0].path, /a\.txt/)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('a worktree for tkt_1 is not mistaken for the one for tkt_10 (P2)', async () => {
  const f = await fixture()
  try {
    // `tkt_1` is a prefix of `tkt_10`: a startsWith() match on "<path>" read the longer Ticket's worktree as this one's,
    // failed the branch check and reported worktree-conflict for as long as the other worktree existed.
    const long = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_10' })
    const short = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_1' })
    assert.equal(short.reused, false)
    assert.notEqual(short.path, long.path)
    assert.equal(await git(short.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/tkt_1')
    assert.equal(await git(long.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/tkt_10')
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('changedPaths sees a committed forbidden path even when the base commit is unknown (P2)', async () => {
  const f = await fixture()
  try {
    const prepared = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_secret' })
    await mkdir(join(prepared.path, 'Secrets'), { recursive: true })
    await writeFile(join(prepared.path, 'Secrets', 'key.pem'), 'x\n')
    await commitAll({ cwd: prepared.path, message: 'EBS-999: chore: add key' })
    // `git diff base...HEAD` cannot run without a base; the fallback asks git what HEAD carries that no remote has, so a
    // committed secret cannot slip past the push guard just because the base commit was missing.
    const paths = await changedPaths(prepared.path, '')
    assert.ok(paths.includes('Secrets/key.pem'), paths.join(','))
    assert.equal(forbiddenPath(paths), 'Secrets/key.pem')
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('changedPaths keeps the first character of the first modified path', async () => {
  const f = await fixture()
  try {
    const prepared = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_test005' })
    await writeFile(join(prepared.path, 'README.md'), 'changed\n')
    const paths = await changedPaths(prepared.path, prepared.baseSha)
    assert.ok(paths.includes('README.md'), JSON.stringify(paths))
    assert.equal(paths.find(path => path !== 'README.md'), undefined)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('changedPaths refuses a forbidden path that is the first status entry', async () => {
  const f = await fixture()
  try {
    const prepared = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_test006' })
    // `.env` sorts first in git status; the status column is a leading space that must not be trimmed away.
    await writeFile(join(prepared.path, '.env'), 'SECRET=1\n')
    const paths = await changedPaths(prepared.path, prepared.baseSha)
    assert.ok(paths.includes('.env'), JSON.stringify(paths))
    assert.equal(forbiddenPath(paths), '.env')
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('commitAll and pushBranch push a feature branch to the remote', async () => {
  const f = await fixture()
  try {
    const prepared = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_test003' })
    await writeFile(join(prepared.path, 'fix.txt'), 'fixed\n')
    await assertSafeWorktree({ cwd: prepared.path, branch: prepared.branch, featurePrefix: 'feature/', baseSha: prepared.baseSha })
    const commit = await commitAll({ cwd: prepared.path, message: 'EBS-999: fix: test change' })
    assert.equal(commit.subject, 'EBS-999: fix: test change')
    const pushed = await pushBranch({ cwd: prepared.path, branch: prepared.branch, featurePrefix: 'feature/' })
    assert.equal(pushed.pushed, true)
    const remoteBranches = await git(f.origin, 'branch', '--list')
    assert.match(remoteBranches, /feature\/tkt_test003/)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('assertSafeWorktree refuses forbidden paths and protected branches', async () => {
  const f = await fixture()
  try {
    const prepared = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_test004' })
    await writeFile(join(prepared.path, '.flyway-args.txt'), 'password\n')
    await assert.rejects(() => assertSafeWorktree({ cwd: prepared.path, branch: prepared.branch, featurePrefix: 'feature/', baseSha: prepared.baseSha }),
      error => error instanceof RepoError && error.code === 'forbidden-path')
    assert.throws(() => assertFeatureBranch('dev', 'feature/'), /protected/)
    assert.throws(() => assertFeatureBranch('feature/../dev', 'feature/'), /unsafe/)
    assert.throws(() => assertTicketId('bad id!'), /unsafe/)
    assert.equal(assertTicketId('tkt_ok-1'), 'tkt_ok-1')
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('parseMergeRequestFromPush extracts created and new-MR URLs', () => {
  assert.deepEqual(parseMergeRequestFromPush('remote: View merge request for feature/x: https://gitlab.example/g/p/-/merge_requests/42\n'),
    { webUrl: 'https://gitlab.example/g/p/-/merge_requests/42', iid: 42 })
  const created = parseMergeRequestFromPush('remote: https://gitlab.example/g/p/-/merge_requests/new?merge_request%5Bsource_branch%5D=feature%2Fx')
  assert.equal(created.created, false)
  assert.match(created.webUrl, /merge_requests\/new/)
  assert.equal(parseMergeRequestFromPush('nothing here'), undefined)
})

test('parseMergeRequestFromPush recognises the GitHub create-PR link as a pending merge request', () => {
  // Exactly what github.com printed after a `git push` of feature/tkt_x (push options are ignored there).
  const output = [
    'remote:',
    "remote: Create a pull request for 'feature/tkt_x' on GitHub by visiting:",
    'remote:      https://github.com/owner/repo/pull/new/feature/tkt_x',
    'remote:',
    'To ssh://ssh.github.com:443/owner/repo.git',
    ' * [new branch]      feature/tkt_x -> feature/tkt_x',
  ].join('\n')
  const parsed = parseMergeRequestFromPush(output)
  assert.equal(parsed.created, false)
  assert.equal(parsed.iid, undefined)
  assert.equal(parsed.webUrl, 'https://github.com/owner/repo/pull/new/feature/tkt_x')
  // A trailing punctuation character the remote may append must not leak into the URL.
  assert.equal(parseMergeRequestFromPush('see https://github.com/o/r/pull/new/feature/x).').webUrl,
    'https://github.com/o/r/pull/new/feature/x')
})

test('pushBranch rewrites a branch only when the repair run leases the force push', async () => {
  const f = await fixture()
  try {
    const prepared = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_test008' })
    await writeFile(join(prepared.path, 'fix.txt'), 'v1\n')
    await commitAll({ cwd: prepared.path, message: 'first' })
    await pushBranch({ cwd: prepared.path, branch: prepared.branch, featurePrefix: 'feature/' })
    // Rewrite the only commit: the branch is now behind its own remote ref, so a plain push must refuse.
    await git(prepared.path, 'commit', '--amend', '-m', 'rewritten')
    await assert.rejects(() => pushBranch({ cwd: prepared.path, branch: prepared.branch, featurePrefix: 'feature/' }),
      error => /push|rejected|fast-forward/i.test(String(error?.message ?? error)))
    const leased = await pushBranch({ cwd: prepared.path, branch: prepared.branch, featurePrefix: 'feature/',
      forceWithLease: true })
    assert.equal(leased.pushed, true)
    // The lease pushed the rewritten commit; the remote now points at it, not at the old one.
    const local = await git(prepared.path, 'rev-parse', 'HEAD')
    const remote = await git(prepared.path, 'rev-parse', '--verify', `refs/remotes/origin/${prepared.branch}`)
    assert.equal(local.trim(), remote.trim())
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('pushBranch dry run shows push options and never touches the remote', async () => {
  const f = await fixture()
  try {
    const prepared = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_test007' })
    await writeFile(join(prepared.path, 'readme.txt'), 'x\n')
    const dry = await pushBranch({ cwd: prepared.path, branch: prepared.branch, featurePrefix: 'feature/', dryRun: true,
      pushOptions: ['merge_request.create', 'merge_request.target=dev'] })
    assert.equal(dry.dryRun, true)
    // The executor is the one party allowed to deliver, so its argv skips the worktree guard.
    assert.ok(dry.argv.includes('--no-verify'))
    assert.ok(dry.argv.includes('-o'))
    assert.ok(dry.argv.includes('merge_request.create'))
    assert.ok(dry.argv.includes('merge_request.target=dev'))
    assert.equal(await git(f.origin, 'branch', '--list').then(result => result.includes('tkt_test007')), false)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('removeWorktree deletes the worktree and its local feature branch', async () => {
  const f = await fixture()
  try {
    const prepared = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_cleanup' })
    const result = await removeWorktree({ repo: f.repo, path: prepared.path, branch: prepared.branch })
    assert.deepEqual(result, { worktreeRemoved: true, branchRemoved: true, branchKept: false })
    assert.equal(await git(f.repo, 'show-ref', '--verify', '--quiet', `refs/heads/${prepared.branch}`).then(() => true, () => false), false)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('deleteRemoteBranch removes the pushed feature branch from origin', async () => {
  const f = await fixture()
  try {
    const prepared = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_remote' })
    await writeFile(join(prepared.path, 'remote.txt'), 'x\n')
    await commitAll({ cwd: prepared.path, message: 'EBS-999: chore: remote cleanup' })
    await pushBranch({ cwd: prepared.path, branch: prepared.branch, featurePrefix: 'feature/' })
    assert.match(await git(f.origin, 'branch', '--list'), /feature\/tkt_remote/)
    const result = await deleteRemoteBranch({ repo: f.repo, branch: prepared.branch })
    assert.deepEqual(result, { deleted: true })
    assert.doesNotMatch(await git(f.origin, 'branch', '--list'), /feature\/tkt_remote/)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('deleteRemoteBranch treats an already-deleted branch as deleted', async () => {
  const f = await fixture()
  try {
    const prepared = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_remote_gone' })
    await writeFile(join(prepared.path, 'remote.txt'), 'x\n')
    await commitAll({ cwd: prepared.path, message: 'EBS-999: chore: remote cleanup' })
    await pushBranch({ cwd: prepared.path, branch: prepared.branch, featurePrefix: 'feature/' })
    assert.deepEqual(await deleteRemoteBranch({ repo: f.repo, branch: prepared.branch }), { deleted: true })
    assert.deepEqual(await deleteRemoteBranch({ repo: f.repo, branch: prepared.branch }), { deleted: true, alreadyGone: true })
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('deleteRemoteBranch reports a real push failure and refuses protected branches', async () => {
  const f = await fixture()
  try {
    await git(f.repo, 'remote', 'remove', 'origin')
    await assert.rejects(() => deleteRemoteBranch({ repo: f.repo, branch: 'feature/tkt_remote' }),
      error => error instanceof RepoError && error.code === 'remote-delete-failed' && /feature\/tkt_remote/.test(error.message))
    await assert.rejects(() => deleteRemoteBranch({ repo: f.repo, branch: 'develop' }),
      error => error instanceof RepoError && error.code === 'branch-protected')
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('assertBranchName refuses names git would read as options (review P3)', async () => {
  // `git fetch origin <baseBranch>` passes the configured value as an argument, so an option-shaped name ran a command.
  for (const bad of ['-x', '--upload-pack=touch /tmp/pwn', 'a..b', 'a//b', 'has space', '', '   ', 'a/.']) {
    assert.throws(() => assertBranchName(bad), /branch name is empty|unsafe branch/, JSON.stringify(bad))
  }
  assert.equal(assertBranchName('develop'), 'develop')
  assert.equal(assertBranchName(' release/1.1.9 '), 'release/1.1.9')
  assert.equal(assertBranchName('feature/tkt_a_b-1'), 'feature/tkt_a_b-1')
  // The guard is a backstop for a hand-edited live.json: prepareWorktree checks the branch before any git command runs.
  const f = await fixture()
  try {
    await assert.rejects(() => prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: '--all',
      featurePrefix: 'feature/', ticketId: 'tkt_test002' }), /unsafe base branch/)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('a ticket worktree refuses to push while the executor push still lands', async () => {
  const f = await fixture()
  try {
    const prepared = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_guard01' })
    // The hook lives inside the common git dir (never in the worktree) and is executable.
    const hook = join(f.repo, '.git', 'sa-hooks', 'no-push', 'pre-push')
    assert.equal((await stat(hook)).mode & 0o111, 0o111)
    assert.match(await git(prepared.path, 'config', '--worktree', '--get', 'core.hooksPath'), /sa-hooks\/no-push$/)
    // Nothing the guard writes may disturb the worktree itself.
    assert.equal((await git(prepared.path, 'status', '--porcelain')), '')

    await writeFile(join(prepared.path, 'guard.txt'), 'x\n')
    await commitAll({ cwd: prepared.path, message: 'tkt_guard01: test: guard' })
    // A worker pushing with plain `git push` is refused by its own worktree.
    await assert.rejects(
      () => git(prepared.path, 'push', 'origin', prepared.branch),
      (error) => String(error.stderr ?? error.message).includes(PUSH_GUARD_MESSAGE))
    assert.equal((await git(f.origin, 'branch', '--list')).includes(prepared.branch), false)
    // The executor's push is the one path that delivers.
    const pushed = await pushBranch({ cwd: prepared.path, branch: prepared.branch, featurePrefix: 'feature/' })
    assert.equal(pushed.pushed, true)
    assert.ok((await git(f.origin, 'branch', '--list')).includes(prepared.branch))
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('prepareWorktree re-installs the guard on a reused worktree', async () => {
  const f = await fixture()
  try {
    const first = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_guard02' })
    // Simulate a worktree prepared before the guard existed.
    await rm(join(f.repo, '.git', 'sa-hooks'), { recursive: true, force: true })
    await git(first.path, 'config', '--worktree', '--unset', 'core.hooksPath')
    const second = await prepareWorktree({ repo: f.repo, worktreeRoot: f.worktreeRoot, baseBranch: 'dev',
      featurePrefix: 'feature/', ticketId: 'tkt_guard02' })
    assert.equal(second.reused, true)
    assert.match(await git(second.path, 'config', '--worktree', '--get', 'core.hooksPath'), /sa-hooks\/no-push$/)
    assert.match(await installPushGuard({ path: second.path }), /sa-hooks\/no-push\/pre-push$/)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})
