import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git } from './repo.js'
import { candidateDiff, candidateDrift, createValidationScene, freezeCandidate, parseNameStatus, restoreCandidate } from './candidate.js'

/** A throwaway repository with one committed file; the ticket work happens in the same tree, like an executor worktree. */
async function scratchRepo(t) {
  const root = await mkdtemp(join(tmpdir(), 'candidate-'))
  await git(['init', '-q'], root)
  await git(['config', 'user.email', 'superagent@example.test'], root)
  await git(['config', 'user.name', 'superagent'], root)
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src/app.js'), 'export const answer = 1\n')
  await git(['add', '-A'], root)
  await git(['commit', '-q', '-m', 'base'], root)
  const baseSha = String(await git(['rev-parse', 'HEAD'], root)).trim()
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, baseSha }
}

test('冻结候选把未跟踪的新文件也包进来，同一份内容得到同一个 id（AC-SDLC-013）', async t => {
  const { root, baseSha } = await scratchRepo(t)
  await writeFile(join(root, 'src/app.js'), 'export const answer = 2\n')
  await writeFile(join(root, 'src/new.js'), 'export const added = true\n')
  const candidate = await freezeCandidate({ cwd: root, baseSha, ticketId: 'T-1', at: '2026-12-08T00:00:00Z' })
  assert.equal(candidate.schemaVersion, 1)
  assert.deepEqual(candidate.files.map(entry => `${entry.status} ${entry.path}`),
    ['M src/app.js', 'A src/new.js'])
  assert.deepEqual(candidate.newFiles, ['src/new.js'])
  assert.match(candidate.id, /^cand_[0-9a-f]{16}$/)
  // 分支没被移动：冻结不发布，HEAD 仍是基线。
  assert.equal(String(await git(['rev-parse', 'HEAD'], root)).trim(), baseSha)
  const again = await freezeCandidate({ cwd: root, baseSha, ticketId: 'T-1', at: '2026-12-08T00:00:00Z' })
  assert.equal(again.digest, candidate.digest)
  assert.equal(again.id, candidate.id)
})

test('冻结后 worker 再改文件，漂移检测报出被改的路径（AC-SDLC-016/027）', async t => {
  const { root, baseSha } = await scratchRepo(t)
  await writeFile(join(root, 'src/app.js'), 'export const answer = 2\n')
  const candidate = await freezeCandidate({ cwd: root, baseSha })
  const quiet = await candidateDrift({ cwd: root, candidate })
  assert.equal(quiet.same, true)
  await writeFile(join(root, 'src/app.js'), 'export const answer = 3\n')
  const moved = await candidateDrift({ cwd: root, candidate })
  assert.equal(moved.same, false)
  assert.deepEqual(moved.changed.map(entry => entry.path), ['src/app.js'])
})

test('恢复候选丢弃冻结后的修改与新增文件，工作树回到复核者读到的那个提交', async t => {
  const { root, baseSha } = await scratchRepo(t)
  await writeFile(join(root, 'src/app.js'), 'export const answer = 2\n')
  const candidate = await freezeCandidate({ cwd: root, baseSha })
  await writeFile(join(root, 'src/app.js'), 'export const answer = 3\n')
  await writeFile(join(root, 'src/sneaky.js'), 'export const sneaky = true\n')
  const restored = await restoreCandidate({ cwd: root, candidate })
  assert.equal(restored.tree, candidate.tree)
  assert.equal(await readFile(join(root, 'src/app.js'), 'utf8'), 'export const answer = 2\n')
  await assert.rejects(() => readFile(join(root, 'src/sneaky.js'), 'utf8'), /ENOENT/)
  const after = await candidateDrift({ cwd: root, candidate })
  assert.equal(after.same, true)
})

test('复核者读的是候选自身的 diff，而不是分支历史', async t => {
  const { root, baseSha } = await scratchRepo(t)
  await writeFile(join(root, 'src/app.js'), 'export const answer = 2\n')
  const candidate = await freezeCandidate({ cwd: root, baseSha })
  const diff = await candidateDiff({ cwd: root, candidate })
  assert.match(diff.stat, /src\/app\.js/)
  assert.match(diff.patch, /-export const answer = 1/)
  assert.match(diff.patch, /\+export const answer = 2/)
  assert.equal(diff.truncated, false)
})

test('name-status 解析保留带空格的文件名并认重命名', () => {
  const raw = 'M\0src/a b.js\0R100\0old/name.js\0new/name.js\0'
  const entries = parseNameStatus(raw)
  assert.deepEqual(entries, [{ status: 'M', path: 'src/a b.js' }, { status: 'R100', path: 'old/name.js' }].sort((l, r) => l.path.localeCompare(r.path)))
})

test('独立验证现场从候选提交检出，并带上可核对的清单（AC-SDLC-013）', async t => {
  const { root, baseSha } = await scratchRepo(t)
  await writeFile(join(root, 'src/app.js'), 'export const answer = 2\n')
  const candidate = await freezeCandidate({ cwd: root, baseSha, ticketId: 'T-1' })
  // 冻结后工作树又被改了：验证现场必须读候选，而不是这棵工作树。
  await writeFile(join(root, 'src/app.js'), 'export const answer = 3\n')
  const baseDir = join(root, '.scenes')
  const scene = await createValidationScene({ repo: root, candidate, baseDir, ticketId: 'T-1' })
  assert.equal(await readFile(join(scene.dir, 'src/app.js'), 'utf8'), 'export const answer = 2\n')
  // R10: the manifest is kept beside the scene, so the checked-out tree stays exactly the candidate — no drift caused
  // by the bookkeeping itself.
  const manifest = JSON.parse(await readFile(scene.manifestFile, 'utf8'))
  assert.equal(manifest.candidate.id, candidate.id)
  assert.equal(manifest.candidate.commit, candidate.commit)
  assert.equal(manifest.scene.checkedOutTree, candidate.tree)
  const drift = await candidateDrift({ cwd: scene.dir, candidate })
  assert.equal(drift.same, true)
  // R11: a duplicate request never deletes the live scene.
  await assert.rejects(() => createValidationScene({ repo: root, candidate, baseDir, ticketId: 'T-1', attempt: scene.dir.split('-').at(-1) }),
    error => error.status === 409)
  assert.equal(await readFile(join(scene.dir, 'src/app.js'), 'utf8'), 'export const answer = 2\n')
  await scene.remove()
  await assert.rejects(() => readFile(join(scene.dir, 'src/app.js'), 'utf8'), /ENOENT/)
})

test('assistance investigation and resumed implementation share an immutable snapshot without moving HEAD',async t=>{
  const {assistanceCommit,createReadonlySite,resumeAssistance}=await import('./candidate.js')
  const {root,baseSha}=await scratchRepo(t)
  const dir=await mkdtemp(join(tmpdir(),'help-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  await writeFile(join(root,'src/new.js'),'draft')
  const checkpoint=await freezeCandidate({cwd:root,baseSha,ticketId:'implement'})
  const commit=await assistanceCommit(root,baseSha,checkpoint)
  const site=join(dir,'investigate')
  await createReadonlySite({repo:root,dir:site,commit})
  assert.equal(await readFile(join(site,'src/new.js'),'utf8'),'draft')
  const path=join(dir,'resume')
  await git(['worktree','add','--detach',path,baseSha],root)
  await assert.rejects(resumeAssistance({path,baseSha},{...checkpoint,tree:'stale'}))
  await resumeAssistance({path,baseSha},checkpoint)
  await resumeAssistance({path,baseSha},checkpoint)
  assert.equal(await readFile(join(path,'src/new.js'),'utf8'),'draft')
  assert.equal(await git(['rev-parse','HEAD'],path),baseSha)
  await writeFile(join(path,'src/new.js'),'other')
  await assert.rejects(resumeAssistance({path,baseSha},checkpoint))
  assert.equal(await readFile(join(path,'src/new.js'),'utf8'),'other')
})
