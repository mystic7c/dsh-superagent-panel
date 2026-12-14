import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GoalStore, lastProgressOf, stallProjection } from './goals.js'

/**
 * UC-UI03 / AC-UI03-01：停滞标志只由 Host 的有效推进时钟计算，读取不写台账、不碰群通知节流。
 * 这些用例只经 `project()` / `stallProjection()` 的只读路径，不启动引擎、不发消息。
 */

const HOUR = 3600
const DAY = 24 * HOUR

/** A store holding raw goals, loaded from a temp goals.json the way a live state directory looks. */
async function rawStore(goals) {
  const dir = await mkdtemp(join(tmpdir(), 'sa-ui03-'))
  const file = join(dir, 'goals.json')
  await writeFile(file, JSON.stringify({ version: 1, next: 901, goals, pending: [] }))
  const store = new GoalStore({ stateDir: dir, log: () => {} })
  await store.load()
  return { dir, file, store }
}

const rawGoal = over => ({
  id: 'G-000901', objective: '导出合计行', repo: 'demo', env: 'uat', mode: 'loop', state: 'active',
  phase: 'fixing', round: 2, maxRounds: 5, maxTickets: 8, scope: [], doneWhen: [], issues: [],
  corrections: [], participants: [], activity: [], updatedAt: 1_000_000, ...over,
})

/** The projection at a whole-second clock, the way the engine passes `ctx.now` (Date.now()). */
const atSeconds = (store, id, seconds) => store.project(store.get(id), { config: { repos: [] }, now: seconds * 1000 })

test('AC-UI03-01 reads a 25h-idle active loop goal as stalled on its phase', async t => {
  const { dir, store } = await rawStore([rawGoal({ activity: [{ at: 1_000_000, kind: 'note', text: '开始修复' }], updatedAt: 900_000 })])
  t.after(() => rm(dir, { recursive: true, force: true }))
  assert.equal(lastProgressOf(store.get('G-000901')), 1_000_000, 'the newest activity is the progress clock')
  const view = atSeconds(store, 'G-000901', 1_000_000 + 25 * HOUR)
  assert.deepEqual(view.stall, { active: true, stage: 'fixing', since: 1_000_000 })
  assert.equal(view.lastActivityAt, 1_000_000, 'the stall clock is the same effective-progress time the sheet shows')
})

test('AC-UI03-01 treats exactly 24h as stalled and 23h59m59s as not', async t => {
  const { dir, store } = await rawStore([rawGoal()])
  t.after(() => rm(dir, { recursive: true, force: true }))
  const edge = atSeconds(store, 'G-000901', 1_000_000 + DAY)
  assert.equal(edge.stall.active, true, 'the threshold is inclusive, like stalled()')
  const before = atSeconds(store, 'G-000901', 1_000_000 + DAY - 1)
  assert.equal(before.stall.active, false)
  assert.equal(before.stall.stage, '')
  assert.equal(before.stall.since, 1_000_000, 'a not-yet-stalled goal still reports its clock')
})

test('AC-UI03-01 never marks a stopped, queued, blocked or done goal as stalled', async t => {
  for (const [name, over] of [
    ['stopped', { state: 'stopped', stopped: true }],
    ['queued', { state: 'queued' }],
    ['blocked', { state: 'blocked' }],
    ['done', { state: 'done' }],
  ]) await t.test(name, async () => {
    const { dir, store } = await rawStore([rawGoal(over)])
    try {
      const view = atSeconds(store, 'G-000901', 1_000_000 + 30 * HOUR)
      assert.equal(view.stall.active, false, `${name} is not active work, so it cannot be stalled`)
      assert.equal(view.stall.stage, '')
      assert.equal(view.stall.since, 1_000_000)
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
})

test('AC-UI03-01 does not infer a stall from an unknown or future clock', async t => {
  for (const [name, goal] of [
    ['no updatedAt and no activity', rawGoal({ updatedAt: undefined })],
    ['epoch 0', rawGoal({ updatedAt: 0 })],
    ['non-numeric timestamp', rawGoal({ updatedAt: '2026-12-14T00:00:00.000Z' })],
    ['future timestamp', rawGoal({ updatedAt: 2_000_000 })],
  ]) await t.test(name, async () => {
    const { dir, store } = await rawStore([goal])
    try {
      const now = name === 'future timestamp' ? 1_900_000 : 2_000_000
      const view = atSeconds(store, 'G-000901', now)
      assert.equal(view.stall.active, false, 'an unreliable clock is not a day of silence')
      assert.equal(view.stall.stage, '')
      assert.equal(view.stall.since, name === 'future timestamp' ? 2_000_000 : null)
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
})

test('AC-UI03-01 names the current workflow node stage on a stalled workflow goal', async t => {
  const goal = rawGoal({ workflowRef: { template: 'change', contractRevision: 1 } })
  const { dir, store } = await rawStore([goal])
  t.after(() => rm(dir, { recursive: true, force: true }))
  store.workflowCache.set('G-000901', { nodes: [
    { id: 'draft-requirements', lifecycleStage: 'requirements', status: 'succeeded' },
    { id: 'confirm-contract', lifecycleStage: 'requirements', status: 'succeeded' },
    { id: 'implement', lifecycleStage: 'development', status: 'waiting-human' },
    { id: 'gates', lifecycleStage: 'development', status: 'pending' },
  ] })
  const view = atSeconds(store, 'G-000901', 1_000_000 + 26 * HOUR)
  assert.equal(view.stall.active, true)
  assert.equal(view.stall.stage, 'development', 'the first node that has not succeeded is where it is stuck')
  // Reading the workflow cache must not be confused with a ledger read failure: the flag is still decided by the clock.
  assert.deepEqual(stallProjection(store.get('G-000901'), { nodes: [
    { lifecycleStage: 'requirements', status: 'succeeded' },
    { lifecycleStage: 'delivery', status: 'succeeded' },
  ] }, (1_000_000 + 26 * HOUR) * 1000), { active: true, stage: 'delivery', since: 1_000_000 },
  'a finished template names its last node rather than an empty stage')
  assert.deepEqual(stallProjection(store.get('G-000901'), null, (1_000_000 + 26 * HOUR) * 1000),
    { active: true, stage: 'fixing', since: 1_000_000 }, 'no workflow projection falls back to the goal phase')
})

test('AC-UI03-01 stays stalled after the group notice is throttled, without touching its marker', async t => {
  const now = 1_000_000 + 25 * HOUR
  const { dir, file, store } = await rawStore([rawGoal({ chatId: 'chat-1' })])
  t.after(() => rm(dir, { recursive: true, force: true }))
  const due = await store.stalled(now)
  assert.equal(due.length, 1)
  await store.markReported('G-000901', now, due[0].key)
  assert.equal((await store.stalled(now + 60)).length, 0, 'the group notice is throttled for the day')
  const marker = { lastReportAt: store.get('G-000901').lastReportAt, lastStallKey: store.get('G-000901').lastStallKey }
  const bytes = await readFile(file, 'utf8')
  const view = atSeconds(store, 'G-000901', now)
  assert.equal(view.stall.active, true, 'the read-only flag is not the group-notification throttle')
  assert.deepEqual({
    lastReportAt: store.get('G-000901')?.lastReportAt,
    lastStallKey: store.get('G-000901')?.lastStallKey,
  }, marker, 'reading the projection neither reads nor rewrites the notice marker')
  assert.equal(await readFile(file, 'utf8'), bytes, 'projection reads leave goals.json byte-identical')
})

test('AC-UI03-01 clears on the next read after real progress', async t => {
  const now = 1_000_000 + 25 * HOUR
  const { dir, store } = await rawStore([rawGoal()])
  t.after(() => rm(dir, { recursive: true, force: true }))
  assert.equal(atSeconds(store, 'G-000901', now).stall.active, true)
  await store.addActivity('G-000901', { kind: 'note', text: '继续修复' })
  const progressed = store.get('G-000901')
  const view = store.project(progressed, { config: { repos: [] }, now: (progressed.updatedAt + 60) * 1000 })
  assert.equal(view.stall.active, false, 'a goal that moved is not stuck at the old phase')
  assert.equal(view.stall.since, progressed.updatedAt)
  assert.equal(view.stall.stage, '')
})

test('AC-UI03-01 recomputes on every read and stays identical across a 30s poll', async t => {
  const { dir, file, store } = await rawStore([rawGoal()])
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bytes = await readFile(file, 'utf8')
  const first = atSeconds(store, 'G-000901', 1_000_000 + 25 * HOUR)
  const second = atSeconds(store, 'G-000901', 1_000_000 + 25 * HOUR + 30)
  assert.equal(JSON.stringify(second), JSON.stringify(first),
    'a poll that saw no new activity must not look like new data (client `same()` deep-compares)')
  assert.equal(first.stall.active, true)
  assert.equal(second.stall.active, true)
  assert.equal(await readFile(file, 'utf8'), bytes, 'reads never persist a stall marker')
})
