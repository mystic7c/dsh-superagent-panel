import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { compilePlan } from './workflow.js'

test('no-spec release branch opens one read-only workflow without changing the project', async t => {
  const root = await mkdtemp(join(tmpdir(), 'panel-readonly-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, 'project')
  await mkdir(repo)
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-qb', 'release/next')
  await writeFile(join(repo, 'note.txt'), 'sample\n')
  git('add', '.')
  git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'fixture')
  git('remote', 'add', 'origin', repo)
  const before = git('status', '--porcelain')
  const config = { repos: [{ id: 'first-project', repo, baseBranch: 'release/next', workflow: { enabled: true } }] }
  const engine = new Engine({ stateDir: join(root, 'state'), log: () => {} })
  t.after(() => engine.stop())
  await engine.load()
  engine.readConfig = () => ({ config })
  const card = await engine.goalDraft({ repo: 'first-project', objective: '核对当前文件内容',
    acceptanceOnly: true, env: 'test' })
  assert.equal(card.plan.template, 'acceptance-only')
  assert.deepEqual(card.plan.nodes.map(node => node.id), ['confirm-contract', 'plan-freeze', 'verify-readonly', 'review-evidence', 'validate-acs'])
  const opened = await engine.openGoal({ draft: card })
  const goal = engine.goals.list()[0]
  assert.equal(opened.id, goal.id)
  assert.equal(goal.workflowRef.planDigest, card.plan.digest)
  assert.equal(goal.workflowRef.template, 'acceptance-only')
  assert.notEqual(goal.state, 'done')
  assert.equal(engine.goals.list().length, 1)
  assert.deepEqual(engine.goals.workflowStore(goal).ensureLoaded().nodes.map(node => node.id),
    card.plan.nodes.map(node => node.id))
  assert.equal(git('status', '--porcelain'), before)
  assert.equal(await readFile(join(repo, 'note.txt'), 'utf8'), 'sample\n')
  assert.equal(git('worktree', 'list').split('\n').length, 1)
})

test('plan identity follows task material, not project display identity', () => {
  const repo = { id: 'one', workflow: { enabled: true, template: 'change' } }
  const draft = { objective: '核对对象', acceptanceOnly: true,
    sourceTask: { origin: 'tracker', id: 'task-1', version: 'one' } }
  const plan = compilePlan({ repo, draft, candidate: 'candidate' })
  assert.equal(compilePlan({ repo: { ...repo, id: 'two' }, draft, candidate: 'candidate' }).digest, plan.digest)
  assert.notEqual(compilePlan({ repo, draft: { ...draft, sourceTask: { ...draft.sourceTask, version: 'two' } },
    candidate: 'candidate' }).digest, plan.digest)
})
