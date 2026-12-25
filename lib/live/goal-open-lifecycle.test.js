import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { normalizeRepos } from './repos.js'
async function fixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'goal-open-lifecycle-')), repoRoot = join(stateDir, 'repo'), spec = join(repoRoot, 'docs/specs/use-cases/UC-LIFE.md')
  await mkdir(join(repoRoot, 'docs/specs/use-cases'), { recursive: true })
  await writeFile(spec, '# UC-LIFE-01\n\n| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |\n| --- | --- | --- | --- | --- | --- |\n| AC-LIFE-001 | local fixture | 场景 | 动作 | 预期 | 单测 |\n')
  const config = normalizeRepos({ enabled: false, repo: repoRoot, defaultRepo: 'fixture',
    repos: [{ id: 'fixture', repo: repoRoot, baseBranch: 'dev' }],
    octo: { watchChatIds: [] }, executor: { enabled: false } })
  config.repos[0].workflow = { enabled: false }
  const engine = new Engine({ stateDir, log: () => {}, deps: { loadConfig: () => ({ exists: true, config, tokens: {} }) } })
  t.after(async () => { engine.stop(); await rm(stateDir, { recursive: true, force: true }) })
  await engine.load()
  return { engine, config, spec, file: join(stateDir, 'goals.json'), input: { objective: 'local goal lifecycle fixture', repo: config.defaultRepo } }
}
async function pausedRead(t, f) {
  const original = fs.readFile
  let enter, release, paused = false
  const ready = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
  fs.readFile = async (file, ...options) => { if (!paused && String(file) === f.spec) { paused = true; enter(); await gate }; return original(file, ...options) }
  syncBuiltinESMExports()
  t.after(() => { release(); fs.readFile = original; syncBuiltinESMExports() })
  return { ready, release }
}
for (const direct of [false, true]) test(`${direct ? 'GoalStore' : 'Engine'} opening a goal cannot adopt the writer reopened while spec I/O was waiting`, async t => {
  const f = await fixture(t), draft = await f.engine.goals.addDraft(f.input, f.config), barrier = await pausedRead(t, f)
  const pending = direct ? f.engine.goals.open(draft, f.config) : f.engine.openGoal({ key: draft.key })
  const observed = pending.then(value => ({ value }), error => ({ error }))
  await Promise.race([barrier.ready, observed.then(value => { throw new Error(`ended before spec read: ${JSON.stringify(value)}`) })])
  f.engine.stop(); await f.engine.load()
  const before = await readFile(f.file, 'utf8')
  barrier.release()
  const result = await observed
  if (direct) assert.match(result.error?.message ?? '', /已停止|生命周期/)
  else assert.equal(result.value?.skipped, 'stopped')
  assert.equal(await readFile(f.file, 'utf8'), before)
  assert.equal(f.engine.goals.list().length, 0)
  const fresh = await f.engine.openGoal({ key: draft.key })
  assert.equal(fresh.id, 'G-000001')
  assert.equal(f.engine.goals.list().length, 1)
})
test('an old openGoal continuation cannot create a new goal after its draft acknowledgement arrives late', async t => {
  const f = await fixture(t), addDraft = f.engine.goals.addDraft.bind(f.engine.goals)
  let enter, release
  const ready = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
  t.after(() => release())
  f.engine.goals.addDraft = async (...args) => { const draft = await addDraft(...args); enter(); await gate; return draft }
  const pending = f.engine.openGoal(f.input)
  await ready
  f.engine.stop(); await f.engine.load()
  const before = await readFile(f.file, 'utf8')
  release()
  assert.equal((await pending).skipped, 'stopped')
  assert.equal(await readFile(f.file, 'utf8'), before)
  assert.equal(f.engine.goals.list().length, 0)
  assert.equal(f.engine.goals.drafts().length, 1)
})
test('a stopped Engine cannot begin opening a goal', async t => {
  const f = await fixture(t)
  f.engine.stop()
  assert.equal((await f.engine.openGoal(f.input)).skipped, 'stopped')
})
test('an active goal opening still records one goal with its own identity', async t => {
  const f = await fixture(t), opened = await f.engine.openGoal(f.input)
  assert.equal(opened.id, 'G-000001')
  assert.equal(f.engine.goals.list().length, 1)
  assert.equal(JSON.parse(await readFile(f.file, 'utf8')).next, 2)
})

test('a late workflow initialization failure cannot remove a goal from the reloaded index', async t => {
  const f = await fixture(t)
  f.config.repos[0].workflow = { enabled: true, template: 'validation-only' }
  const draft = await f.engine.goals.addDraft(f.input, f.config)
  let enter, release
  const ready = new Promise(resolve => { enter = resolve }), gate = new Promise(resolve => { release = resolve })
  t.after(() => release())
  f.engine.goals.initWorkflowGoal = async () => { enter(); await gate; throw new Error('fixture late initialization failure') }
  const pending = f.engine.goals.open(draft, f.config)
  const observed = pending.then(value => ({ value }), error => ({ error }))
  await Promise.race([ready, observed.then(value => { throw new Error(`workflow did not initialize: ${JSON.stringify(value)}`) })])
  assert.equal(f.engine.goals.list().length, 1)
  f.engine.stop(); await f.engine.load()
  const before = await readFile(f.file, 'utf8')
  release()
  const result = await observed
  assert.match(result.error?.message ?? '', /已停止|生命周期/)
  assert.equal(await readFile(f.file, 'utf8'), before)
  assert.equal(f.engine.goals.list().length, 1)
})
