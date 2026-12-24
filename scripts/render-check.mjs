// Headless render check for the panel (no browser, no CDP).
//
// Loads the real client fragments with React + jsdom, feeds them fixtures built from the engine state
// (read-only: state.load() never reconciles or writes), and walks the acceptance flow:
// overview -> 去验收 -> ticket detail -> 验收通过 -> back to the desk.
//
//   npm ci            # once, installs jsdom/react/react-dom (devDependencies)
//   node scripts/render-check.mjs
//
// It needs no desktop app, no CDP and no operator state: when DSH_SUPERAGENT_STATE_DIR is unset or empty the
// script builds its own fixture state under a temp dir, so a clean clone can run the same 170+ checks.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { loadClient } from './client-exports.mjs'
import { parityGaps } from './proto-parity.mjs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, tmpdir } from 'node:os'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const requireRepo = createRequire(join(root, 'package.json'))
let JSDOM, React, ReactDOM, esbuild
try {
  ;({ JSDOM } = requireRepo('jsdom'))
  React = requireRepo('react')
  ReactDOM = requireRepo('react-dom/client')
  esbuild = requireRepo('esbuild')
} catch (error) {
  console.error('render-check needs jsdom + react + react-dom + esbuild: run `npm ci` in the repo root first.')
  console.error(String(error?.message ?? error))
  process.exit(2)
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>',
  { url: 'http://127.0.0.1:1/', pretendToBeVisual: true })
const { window } = dom
window.matchMedia = query => ({ matches: false, media: query, addListener() {}, removeListener() {},
  addEventListener() {}, removeEventListener() {} })
window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
global.window = window
global.document = window.document
global.HTMLElement = window.HTMLElement
global.sessionStorage = window.sessionStorage
global.location = window.location
global.ResizeObserver = window.ResizeObserver
try { Object.defineProperty(global, 'navigator', { value: window.navigator, configurable: true }) } catch { /* node keeps its own */ }

// ---- state: always the committed fixture unless an operator asks otherwise -------------------------------------
const { Engine } = await import('../lib/live/engine.js')
// The gate must read the same state on every machine: a clean clone, CI and an operator's laptop all build the same
// throw-away temp dir from the committed fixture, so the check set and the row counts cannot drift with whatever is in
// ~/.dsh/superagent. (Before 1.0.6 the operator's real live.json was picked up silently: a machine with 42 decisions
// and CI with 1 ran different checks and the local gate went green on a red CI.)
// DSH_SUPERAGENT_STATE_DIR still works, but only as an explicit debugging escape hatch — it prints a warning, because
// its results are no longer comparable with CI.
const requestedStateDir = process.env.DSH_SUPERAGENT_STATE_DIR
let stateDir
if (requestedStateDir && existsSync(join(requestedStateDir, 'live.json'))) {
  stateDir = requestedStateDir
  console.warn(`[render-check] 用外部状态目录 ${requestedStateDir}（结果可能与 CI 不同；CI 跑的是自带 fixture）`)
} else {
  if (requestedStateDir) console.warn(`[render-check] ${requestedStateDir} 里没有 live.json，改用自带 fixture`)
  stateDir = prepareFixtureState()
}
function prepareFixtureState () {
  const dir = mkdtempSync(join(tmpdir(), 'sa-render-'))
  const fixture = readFileSync(join(root, 'test', 'fixtures', 'live.json'), 'utf8').split('@STATE@').join(dir)
  writeFileSync(join(dir, 'live.json'), fixture)
  // Stand-in remote credentials. Without a token the Settings write-permission group disables 允许合并 MR, which skipped
  // the U-06 two-step confirmation checks on a clean clone — a coverage hole that had nothing to do with credentials.
  writeFileSync(join(dir, 'gitlab.token'), 'fixture-gitlab-token\n')
  writeFileSync(join(dir, 'octo.token'), 'fixture-octo-token\n')
  // A repository may carry its own worker-bots.json; the engine must ignore it (§4.1) and the detail page must say so.
  mkdirSync(join(dir, 'worktree-demo'), { recursive: true })
  writeFileSync(join(dir, 'worktree-demo', 'worker-bots.json'), JSON.stringify({ version: 3, bots: [] }))
  console.log(`STATE fixture ${dir}`)
  return dir
}
const engine = new Engine({ stateDir, log: () => {} })
await engine.state.load()
// Real in-flight work must not leak into these checks: while a gate runs, the Ticket under review is `working`
// and live-state keeps only the thin run index row (steps stripped by summarizeRun), so the overview pulse
// sentence degrades to a bare duration and "overview surfaces in-progress work" flips red for a reason the
// diff never caused. The fixtures below pin the rows these checks read, so drop the in-flight originals first.
const IN_FLIGHT_STATUSES = new Set(['working', 'running', 'ci-pending', 'merged', 'deploy-pending'])
for (const ticket of Object.values(engine.state.tickets ?? {})) {
  if (!IN_FLIGHT_STATUSES.has(ticket?.status)) continue
  delete engine.state.tickets[ticket.id]
  if (Array.isArray(engine.state.state?.ticketOrder)) {
    engine.state.state.ticketOrder = engine.state.state.ticketOrder.filter(id => id !== ticket.id)
  }
}
if (Array.isArray(engine.state.state?.runs)) {
  engine.state.state.runs = engine.state.state.runs.filter(run => !IN_FLIGHT_STATUSES.has(run?.status))
}
// Repository ids/projects come from this machine's live.json, so the checks below never assume specific
// project names; only the machine that runs the check needs them configured.
const { loadLiveConfig } = await import('../lib/live/config.js')
const { configRepos } = await import('../lib/live/repos.js')
const loadedLive = loadLiveConfig(stateDir)
const liveRepos = configRepos(loadedLive.config)
const primaryRepoId = liveRepos[0]?.id ?? 'repo-1'
const defaultRepoId = loadedLive.config.defaultRepo ?? primaryRepoId
const repoLabels = liveRepos.map(repo => repo.name || repo.id)
const nowIso = new Date().toISOString()
// Always inject the walkthrough Ticket. The old guard skipped it whenever the operator's real state happened to hold
// another pending acceptance, which changed which inbox row the detail walkthrough opened (and broke it entirely when
// that row did not exist). Fixture data must not depend on the operator's inbox.
{
  const demoId = 'tkt_demo_accept'
  engine.state.tickets[demoId] = {
    id: demoId, title: '演示：验收按钮流程',
    body: 'UC-DEMO-001：检查验收按钮把工单移出待处理。\n\nSELECT Gcc.Segment1 公司, Hou.Name 公司名称, Gjh.Period_Name 期间\nFROM Gl_Je_Headers Gjh, Gl_Je_Batches Gbh, Gl_Je_Lines Gjl\nWHERE Gjh.Je_Batch_Id = Gbh.Je_Batch_Id AND Gjh.Je_Header_Id = Gjl.Je_Header_Id;',
    status: 'deployed', repoId: primaryRepoId, createdAt: nowIso, updatedAt: nowIso, assignments: [],
    origin: { threadKey: 'octo:demo', actor: 'demo' },
    revisions: [{ id: 'rev_demo', at: nowIso, text: '演示：BI 表改到 CUX schema' }],
    links: { branch: 'feature/tkt_demo_accept', commit: 'demo1234', worktree: join(stateDir, 'worktree-demo'),
      verification: { merged: true, changed: true, at: nowIso, uat: { ok: true, status: 200, checkedAt: nowIso } },
      mergeRequest: { iid: 1, webUrl: 'https://example.test/mr/1', state: 'merged' },
      deployment: { status: 'success', at: nowIso, deployJob: { name: 'deploy_dev', status: 'success' } } },
  }
  engine.state.state.ticketOrder.push(demoId)
  const stepNames = ['prepare-worktree', 'worker', 'changed-paths', 'bootstrap:pnpm', 'gate:standards', 'gate:backend',
    'gate:frontend', 'commit', 'push', 'merge-request']
  const steps = stepNames.map((name, index) => ({ name,
    at: new Date(Date.now() - (10 - index) * 60_000).toISOString(), state: 'ok', exitCode: 0 }))
  // The run recorded the phase it handed the Ticket off at (`ci-pending`) and finished there; the Ticket went on to
  // merge and deploy. Its row must read that phase as history, never as a live CI spinner.
  engine.state.runs.unshift({ id: 'run_demo', ticketId: demoId, status: 'ci-pending', stopReason: 'done', startedAt: nowIso,
    completedAt: nowIso, endedAt: nowIso,
    // 1.5.0 Bots v3: the run keeps a snapshot of the bot it ran (id/name/backend) and the dispatch record that picked
    // it. `dispatch` is the single place the row reads source/because/candidates/degraded from.
    bot: { id: 'generalist', name: '通用', backend: 'dsh' },
    dispatch: { source: 'pick', picked: 'generalist', candidates: ['generalist', 'reviewer'],
      because: '这次是验收流程修复，generalist 的覆盖面最广', cacheHit: true, configDigest: 'digest-demo' },
    steps, worker: { text: '## 改动内容\n\n1、修复验收流程。\n2、补充演示列表。', backend: 'dsh',
      sessionId: 'worker-tkt_demo_accept-abc123' },
    // The handover a run leaves behind (docs/handoff.md): the Ticket-level card reads it, and its own run keeps it folded.
    handoff: { summary: '把候选冻结、放行与部署证据串成一条线，两次闸门全绿。', nextAction: '合并 MR 后刷新 UAT 证据',
      changedPaths: ['demo/one/File.java', 'demo/two/FileTest.java'] }, changedPaths: ['demo/one/File.java', 'demo/one/Service.java', 'demo/one/Validator.java', 'demo/two/FileTest.java', 'demo/two/ServiceTest.java', 'docs/spec-a.md', 'docs/spec-b.md', 'docs/push.md'],
    gates: [{ name: 'standards', exitCode: 0 }, { name: 'demo-deploy', exitCode: 0 }] })
  // An older round: the changes section must describe the newest run, not the first one. It ran through a CLI worker,
  // which leaves a thread id of its own — the run row must not offer to open that as a Harness Session.
  engine.state.runs.push({ id: 'run_demo_old', ticketId: demoId, status: 'dry-run', dryRun: true,
    startedAt: new Date(Date.now() - 30 * 60_000).toISOString(), completedAt: new Date(Date.now() - 29 * 60_000).toISOString(),
    // No bot had an available backend on this round: the row must name the fallback, the skipped candidate and why —
    // a degraded dispatch is never silent (§2.4).
    bot: { id: 'generalist', name: '通用', backend: 'dsh' },
    dispatch: { source: 'default', picked: 'generalist', candidates: [], degraded: 'no-candidate',
      skipped: [{ id: 'mine', backend: 'codex', state: 'missing', reason: 'CLI 不在' }],
      because: '没有后端可用的 Bot，回退 generalist', configDigest: 'digest-demo' },
    steps: [], worker: { text: '旧一轮的总结不应该出现在改动内容里', backend: 'codex', sessionId: 'thread-demo-old' },
    changedPaths: [] })
  // A Claude Code run keeps a resumable conversation in its worktree, so its row can hand it to a sidebar terminal;
  // no other backend can, which is what the row checks below pin down. Oldest of the three, so nothing above changes.
  engine.state.runs.push({ id: 'run_demo_claude', ticketId: demoId, status: 'dry-run', dryRun: true,
    startedAt: new Date(Date.now() - 40 * 60_000).toISOString(), completedAt: new Date(Date.now() - 39 * 60_000).toISOString(),
    repoId: primaryRepoId, worktree: '/tmp/superagent-worktrees/tkt_demo_accept',
    // A repository may name its own bot in repos[].bot: that is an explicit choice, so it beats the pick and the
    // judge model is never called.
    bot: { id: 'generalist', name: '通用', backend: 'dsh' },
    dispatch: { source: 'explicit-repo', picked: 'generalist', candidates: ['generalist'],
      because: `仓库 ${primaryRepoId} 指定`, configDigest: 'digest-demo' },
    steps: [], worker: { text: 'Claude Code 跑过一轮', backend: 'claude',
      sessionId: '11111111-2222-3333-4444-555555555555',
      // A human rerun that continued an earlier conversation: the row must say so (1.1.17).
      resumedFrom: '99999999-8888-7777-6666-555555555555' }, changedPaths: [] })
  // A Claude Code run still in flight (1.5.20): the worker names its Session on the first stream event, so the run is
  // openable while it works. Newest, so the Sessions page lists it first.
  engine.state.runs.push({ id: 'run_demo_claude_live', ticketId: demoId, status: 'running',
    startedAt: new Date(Date.now() - 2 * 60_000).toISOString(), repoId: primaryRepoId,
    worktree: '/tmp/superagent-worktrees/tkt_demo_accept',
    bot: { id: 'claude', name: 'claude开发', backend: 'claude' },
    steps: [], worker: { backend: 'claude', sessionId: '22222222-3333-4444-5555-666666666666' }, changedPaths: [] })
  // The Sessions page reads the ledger's CLI-worker slice (`status.sessions`), not the capped run index, so the canned
  // runs have to exist there too — a real host writes every run to `operations.json`. Copied in memory only: this check
  // is read-only, and `DSH_SUPERAGENT_STATE_DIR` pointing at the operator's state must not gain a fixture row.
  await engine.operations.load()
  for (const run of engine.state.runs) {
    engine.operations.state.items[run.id] = run
    engine.operations.state.order.push(run.id)
  }
}
// A working Ticket makes the "in progress" desk block and header count deterministic for this check.
const demoWorkId = 'tkt_demo_running'
// The demo ticket belongs to the demo goal, so the reverse link (ticket → cockpit) has something to point at.
const demoGoalId = 'G-000001'
engine.state.tickets[demoWorkId] = {
  id: demoWorkId, title: '演示：正在执行的工单', body: 'UC-DEMO-002：检查概览是否显示执行中的工单。',
  status: 'working', repoId: primaryRepoId, createdAt: new Date(Date.now() - 8 * 60_000).toISOString(),
  updatedAt: new Date(Date.now() - 60_000).toISOString(), runId: 'run_demo_working', assignments: [],
  origin: { threadKey: 'octo:demo', actor: 'demo' },
  links: { branch: 'feature/tkt_demo_running', mergeRequest: null, pipeline: null },
  goalId: demoGoalId,
}
engine.state.state.ticketOrder.push(demoWorkId)
engine.state.runs.unshift({ id: 'run_demo_working', ticketId: demoWorkId, status: 'running',
  startedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  steps: [{ name: 'prepare-worktree', state: 'ok', at: new Date(Date.now() - 5 * 60_000).toISOString() },
    { name: 'export-repo', state: 'running', at: new Date(Date.now() - 2 * 60_000).toISOString() }] })

// A finished dry run: ready to publish, so the detail page must lead with 发布 MR (rerun stays in the ⋯ menu).
const demoReadyId = 'tkt_demo_ready'
engine.state.tickets[demoReadyId] = {
  id: demoReadyId, title: '演示：干跑完成待发布', body: 'UC-DEMO-003：干跑完成，等待确认发布。',
  status: 'ready', repoId: primaryRepoId, createdAt: nowIso, updatedAt: nowIso, runId: 'run_demo_ready', assignments: [],
  origin: { threadKey: 'octo:demo', actor: 'demo' },
  links: { branch: 'feature/tkt_demo_ready', worktree: '/tmp/demo-ready' },
}
engine.state.state.ticketOrder.push(demoReadyId)
engine.state.runs.unshift({ id: 'run_demo_ready', ticketId: demoReadyId, status: 'dry-run', dryRun: true,
  startedAt: nowIso, completedAt: nowIso,
  // A finished dry run normally has a patch; without one the detail has no changes form to type a revision into.
  changedPaths: ['demo/ready/File.java'],
  steps: [{ name: 'prepare-worktree', state: 'ok', at: nowIso }, { name: 'worker', state: 'ok', at: nowIso },
    { name: 'changed-paths', state: 'ok', at: nowIso }, { name: 'gate:standards', state: 'ok', at: nowIso },
    { name: 'finish', state: 'ok', at: nowIso }] })

// A deterministic "worth a look" fixture: the Overview watchlist only renders when the derived state flags something.
// Deriving that from the operator's real state made the split-note assertion flip red and green for the same build
// (an inbox with no recent failure simply has an empty watchlist). Pin one failed run and one dismissed-after-failure
// Ticket into the in-memory state instead, so the watchlist and its split note are always on screen. Nothing is written.
const failedAt = new Date(Date.now() - 45 * 60_000).toISOString()
const fixtureFailure = '演示：闸门 standards 未通过'
engine.state.runs.unshift({ id: 'run_demo_failed', ticketId: 'tkt_demo_accept', status: 'failed', startedAt: failedAt,
  completedAt: failedAt, endedAt: failedAt, error: fixtureFailure, stopReason: 'gate-failed',
  steps: [{ name: 'gate:standards', state: 'failed', at: failedAt, exitCode: 1 }],
  worker: { text: '闸门 standards 未通过' } })
// N2-03 fixture: a failed Ticket shows up as a non-blocking inbox item, which the Overview merges into 系统问题 —
// a row that must carry the same cleanup entry as the desk.
const demoFailedId = 'tkt_demo_failed'
engine.state.tickets[demoFailedId] = {
  id: demoFailedId, title: '演示：失败的工单', body: 'UC-DEMO-006：失败后等待人工处理。',
  status: 'failed', repoId: primaryRepoId, createdAt: failedAt, updatedAt: failedAt,
  assignments: [{ at: failedAt, report: { state: 'failed', reason: fixtureFailure } }],
  origin: { threadKey: 'octo:demo', actor: 'demo' }, links: {},
}
engine.state.state.ticketOrder.push(demoFailedId)
engine.state.tickets[demoFailedId].runId = 'run_demo_candidate'
engine.state.runs.unshift({ id: 'run_demo_candidate', ticketId: demoFailedId, status: 'failed', startedAt: failedAt,
  completedAt: failedAt, endedAt: failedAt, error: fixtureFailure, stopReason: 'gate-failed',
  previousRunId: 'run_demo_failed',
  steps: [{ name: 'candidate', state: 'ok', id: 'cand_demo1', commit: 'abc1234', files: 2, at: failedAt },
    { name: 'gate:standards', state: 'failed', at: failedAt, exitCode: 1 }],
  candidate: { id: 'cand_demo1', commit: 'abc1234', tree: 'tree_demo1', baseSha: 'base_demo1', files: 2,
    drift: { same: false, changed: [{ status: 'M', path: 'demo/File.java' }] } },
  worker: { text: '闸门 standards 未通过' } })
const demoDismissedId = 'tkt_demo_dismissed'
engine.state.tickets[demoDismissedId] = {
  id: demoDismissedId, title: '演示：失败后被忽略的工单', body: 'UC-DEMO-004：失败后由人放弃，检查执行页的已忽略切片。',
  status: 'dismissed', repoId: primaryRepoId, createdAt: failedAt, updatedAt: failedAt,
  assignments: [{ at: failedAt, report: { state: 'failed', reason: fixtureFailure } }],
  origin: { threadKey: 'octo:demo', actor: 'demo' }, links: {},
}
engine.state.state.ticketOrder.push(demoDismissedId)

// AC-08/09 fixture: a Ticket with two persisted rounds. The first file list was truncated/redacted and the baseline
// moved, so the detail card must show incompleteness and must not report the missing files as deletions.
engine.evidence.documents.set('tkt_demo_accept', {
  ticketId: 'tkt_demo_accept', updatedAt: nowIso,
  rounds: [
    { id: 'ev_demo_old', ticketId: 'tkt_demo_accept', runId: 'run_demo_old', round: 1,
      at: '2026-11-01T00:00:00.000Z', branch: 'feature/tkt_demo_accept', baseSha: 'base-old-1', headSha: 'head-old-1',
      files: [{ path: 'demo/one/File.java', digest: 'aaaa' }], filesOmitted: 3, filesRedacted: 1,
      patch: { text: 'diff --git a/demo/one/File.java', truncated: true, bytes: 120 },
      gates: [{ name: 'standards', state: 'passed', at: '2026-11-01T00:00:00.000Z', codeFingerprint: 'fp-old' }],
      acceptance: { requirements: ['UC-DEMO-001'] },
      platform: { pushed: true, pr: 'waiting', prUrl: 'https://example.test/pull/new/feature/tkt_demo_accept' } },
    { id: 'ev_demo_new', ticketId: 'tkt_demo_accept', runId: 'run_demo', round: 2,
      at: '2026-11-02T00:00:00.000Z', branch: 'feature/tkt_demo_accept', baseSha: 'base-new-2', headSha: 'head-new-2',
      files: [{ path: 'demo/one/File.java', digest: 'aaaa' }, { path: 'demo/one/Service.java', digest: 'bbbb' }],
      gates: [{ name: 'standards', state: 'passed', at: '2026-11-01T00:00:00.000Z', codeFingerprint: 'fp-old' },
        { name: 'demo-deploy', state: 'failed', at: '2026-11-02T00:00:00.000Z' }],
      acceptance: { requirements: ['UC-DEMO-001', 'UC-DEMO-005'] },
      platform: { pushed: true, pr: 'merged', merged: true } },
  ],
})

// P1-3 fixture: one acceptance round with the two gates the run recorded, their raw output and the mixed failure
// policy. The gate section is where these are read (the acceptance-round card is gone), so the checks below read the
// round, the output tail, the note and the policy from `#sa-ticket-gates`.
engine.acceptance.state = { schemaVersion: 1, items: { tkt_demo_accept: {
  ticketId: 'tkt_demo_accept', requirement: 'UC-DEMO-001：验收按钮把工单移出待处理。', status: 'delivered',
  rounds: [{
    id: 'rnd_demo_1', roundIndex: 1, status: 'delivered', trigger: 'manual', at: nowIso,
    plan: [{ id: 'chk_demo_standards', name: 'standards', required: true, verifierType: 'program', onFail: 'auto_repair' },
      { id: 'chk_demo_deploy', name: 'demo-deploy', required: true, verifierType: 'program', onFail: 'manual' },
      { id: 'chk_demo_access', name: 'demo-access', required: true, verifierType: 'program', onFail: 'manual' }],
    checks: [
      { id: 'chk_demo_standards', name: 'standards', required: true, verifierType: 'program', status: 'passed',
        exitCode: 0, outputTail: 'PASS standards: 12 rules, 0 warnings', at: nowIso, onFail: 'auto_repair' },
      { id: 'chk_demo_deploy', name: 'demo-deploy', required: true, verifierType: 'program', status: 'passed',
        exitCode: 0, outputTail: 'PASS demo-deploy', at: nowIso, onFail: 'manual' },
      // A check the run recorded no gate for keeps its own row: the acceptance result is a gate result.
      { id: 'chk_demo_access', name: 'demo-access', required: true, verifierType: 'program', status: 'failed',
        exitCode: 7, note: '部署脚本缺少 CUX schema', outputTail: 'FAIL demo-access: missing CUX schema',
        at: nowIso, onFail: 'manual' },
    ],
  }],
} } }

engine.lastStatus = { phase: 'ok', mode: 'sync', at: new Date().toISOString() }
engine.started = true
// Intake history (one thread, its trigger message and the rule decision) is what makes the Eval and Triggers pages
// render rows at all. Real machines carry it; a clean clone does not, so seed one neutral record set. The text is
// deliberately synthetic — these checks must read the same on any machine.
{
  const threadKey = 'octo:fixture-group-a'
  const at = new Date(Date.now() - 5 * 60_000).toISOString()
  engine.state.threads[threadKey] = {
    key: threadKey, source: 'octo', title: '演示群 A', createdAt: at, lastAt: at }
  engine.state.triggers.trg_fixture = {
    id: 'trg_fixture', source: 'octo', at, threads: [threadKey], human: true,
    actor: { source: 'octo', id: 'demo', name: { zh: '演示', en: 'demo' } },
    text: '依据这个SQL，把报表导出的金额列补上合计行。',
    eventId: 1, messageId: 'fixture-1',
    channel: { source: 'octo', thread: 'fixture-group-a', channelType: 2,
      address: { channelId: 'fixture-group-a', channelType: 2 } },
    disposition: { decisionId: 'dec_fixture', fanout: ['tkt_demo_accept'], acked: [] },
  }
  engine.state.decisions.dec_fixture = {
    id: 'dec_fixture', threadKey, triggerIds: ['trg_fixture'], at,
    kind: 'accept', strength: 'explicit',
    reason: [{ code: 'explicitRequest', values: { text: '依据这个SQL，把报表导出的金额列补上合计行。' } }],
    rules: [
      { id: 'R1', name: '群内明确请求', matched: true, reason: '来自监听群的人类请求' },
      { id: 'R2', name: '来源与身份过滤', matched: true, reason: '监听群内的人类文本消息' },
      { id: 'R3', name: '高风险主题', matched: true, reason: '未命中高风险主题' },
    ],
    ticketId: 'tkt_demo_accept',
    runs: [{ runId: 'run_demo', ticketId: 'tkt_demo_accept' }],
    shadow: { status: 'ok', model: 'demo-judge', category: 'request', verdict: 'accept', probability: 0.93, riskP: 0.2 },
  }
}
// P0: the panel now reads the derived inbox; build it from the same fixture state. Saving is stubbed so this read-only
// check never writes inbox.json into the operator's real state directory.
await engine.inbox.load()
engine.inbox.save = async () => {}
await engine.refreshInbox()
const fixtures = {
  status: engine.status(),
  tickets: engine.ticketsView({}),
  threads: engine.threadsView({}),
  decisions: engine.decisionsView({}),
  inbox: engine.inboxView(),
}
// UC-ATTENTION-PRIORITY fixture: stable pins/reminders are present on new Hosts; old Hosts omit them and the UI falls back.
fixtures.inbox.attentionPins = []
fixtures.inbox.mergedReminders = [{
  id: 'ntf_render_reminder', key: 'reminder:render', type: 'reminder', status: 'sent', priority: 'urgent',
  createdAt: new Date().toISOString(), readAt: null, closedAt: null,
  decisions: [
    { decisionKey: 'intake:dec_render_a', source: 'intake', decisionId: 'dec_render_a', kind: 'accept',
      ticketId: 'tkt_demo_accept', ticketCode: 'DEMO1', goalId: '', title: '决定甲：接单', path: 'ticket:tkt_demo_accept:intake:dec_render_a' },
    { decisionKey: 'intake:dec_render_b', source: 'intake', decisionId: 'dec_render_b', kind: 'accept',
      ticketId: 'tkt_demo_accept', ticketCode: 'DEMO1', goalId: '', title: '决定乙：接单', path: 'ticket:tkt_demo_accept:intake:dec_render_b' },
  ],
}]
// The notification settings group shows the pending ledger and its operator clear entry.
fixtures.status.notify.counts = { ...(fixtures.status.notify.counts ?? {}), pending: 3 }
// Inject one shadow row so the Eval page's model tag is exercised even when the operator's state has no shadow data.
// It is an in-memory fixture only; nothing is written.
if (Array.isArray(fixtures.decisions.items) && fixtures.decisions.items.length) {
  const shadowed = fixtures.decisions.items[0]
  shadowed.shadow = { status: 'ok', at: nowIso, model: 'decision-model-preview', questions: 'request-v1',
    ruleKind: shadowed.kind, p: 0.93, riskP: 0.04, verdict: 'accept', latencyMs: 12 }
  // AC-07: the Eval row must link the run it caused, not only the Ticket; pin one so the render assertion is stable.
  shadowed.runs = [{ ticketId: 'tkt_demo_accept', runId: 'run_demo_accept', status: 'done', at: nowIso }]
}
// §13.2/§13.10: `GET engine/goals` returns {goals:[{id, projection}], queue}. The first goal owns the running fixture
// Ticket, so its card, the queue row the drawer lists and the Ticket drawer all name the same record. The second is
// stopped, which is the only state that offers 沿用范围建新目标 / 收口归档. `actions` is the host's action id list.
const goalNow = Math.floor(Date.now() / 1000)
const goalsState = {
  items: [{
    id: 'G-000001',
    projection: {
      createdAt: goalNow - 1000,
      title: '把报表导出的金额列补上合计行', state: 'active', stopped: false, mode: 'loop', phase: 'fixing',
      repo: primaryRepoId, env: 'uat', round: 2, maxRounds: 5, maxTickets: 8,
      // §13.1: scope entries carry the AC narrowing that a later `goal.range` must not widen.
      scope: [{ uc: 'UC-100', acIds: ['AC-100-7'] }, { uc: 'UC-101', acIds: [] }],
      participants: [{ bot: 'generalist', role: 'worker' }], progress: { passed: 24, total: 29 },
      doneWhen: [
        { id: 'uat_deployed_ok', label: 'UAT 部署成功', state: 'waiting', evidence: [{ type: 'uat', href: 'https://uat.example.test/runs/7' }] },
        { id: 'all_acs_verified', label: '全部 AC 已验证', state: 'unmet', detail: '24/29',
          evidence: [{ type: '单测', href: '/superagent#/cockpit', acId: 'AC-1', label: 'AC-1 · 单测' },
            { type: 'UAT', href: 'https://uat.example.test/runs/7', acId: 'AC-1', label: 'AC-1 · UAT 走查' }] },
      ],
      issues: [{ fingerprint: 'fp_demo_running', acIds: ['AC-1', 'AC-2'], ticket: 'tkt_demo_running', state: 'working' }],
      corrections: [{ at: goalNow - 600, kind: 'negate', text: '范围选错了，先停一下' }, { at: goalNow - 7200, kind: 'augment', text: '把导出页也算进来' }], lastActivityAt: goalNow - 120,
      acEvidence: [{ acId: 'ac_manual_0', text: '导出合计行与页面一致', at: goalNow - 3600 }],
      // §5.4: per-AC evidence — the Ticket that carried the pass, and the person who confirmed by hand.
      acSources: [
        { acId: 'AC-1', kind: 'ticket', ticket: 'tkt_demo_running', at: goalNow - 600 },
        { acId: 'ac_manual_1', kind: 'manual', text: '对着导出文件核过合计行', at: goalNow - 300 },
      ],
      specs: { path: 'docs/specs/uc-100.md', scopeAcCount: 24, acCount: 29, state: 'ok', digest: '4f2a1c9be77d',
        gaps: ['范围里的 UC-999 在规格里找不到'],
        byType: { 单测: [10, 10], 契约: [5, 5], UAT: [9, 12], 人工: [0, 2] }, error: null },
      progress: {
        passed: 24, total: 29, byType: { 单测: [10, 10], 契约: [5, 5], UAT: [9, 12], 人工: [0, 2] },
        // §13.2: manual ACs are queued separately and confirmed by a human; the row's 通过 must post ac.confirm.
        manualPending: [{ id: 'ac_manual_1', title: '财务同事核对合计行' }],
        conditions: [
          { id: 'uat_deployed_ok', state: 'waiting', label: 'UAT 部署成功', evidence: [{ type: 'uat', href: 'https://uat.example.test/runs/7' }] },
          { id: 'all_acs_verified', state: 'unmet', label: '全部 AC 已验证', detail: '24/29',
            evidence: [{ type: '单测', href: '/superagent#/cockpit', acId: 'AC-1', label: 'AC-1 · 单测' },
              { type: 'UAT', href: 'https://uat.example.test/runs/7', acId: 'AC-1', label: 'AC-1 · UAT 走查' }] },
        ],
      },
      nextAction: '等待 #91 部署完成，再复验关联 AC',
      // §13.1: the one measurement the panel has is the worker-reported usage, summed per goal.
      budget: { usedTokens: 2000, reportedRuns: 2, budgetTokens: 30000 },
      needsHuman: true, needsHumanKind: 'ac-confirm', needsHumanReason: '人工 AC 待确认',
      // §13.5: 改范围 is a stopped/queued/blocked entry, not an active-goal verb; the host projection no longer sends it.
      actions: ['goal.stop', 'correction.create'],
    },
    // M1 目标级验证台账：一台启用了 workflow 的仓库上的目标，宿主投影里带 workflow 摘要。
    // 一条通过、一条带例外的失败（失败仍保留）、一条绑旧版本的过期记录、一条待人工接受的失败。
    workflow: {
      enabled: true, legacy: false, pending: false,
      template: { id: 'validation-only', version: 1 },
      contract: { revision: 2, specDigest: '4f2a1c9be77d', target: 'abc1234', environment: 'uat',
        confirmedAt: nowIso, acIds: ['AC-1', 'AC-2', 'AC-3', 'AC-4'], specDrift: false },
      outcome: 'accepted-with-exceptions',
      // UC-STALE-DECISION：换版失效事实与迟到归档只读投影（不参与当前判定，不显示为通过或删除）。
      invalidations: [{
        key: 'goal:G-000001:1->2:approval:G-000001', scope: 'goal', goalId: 'G-000001',
        inputKind: 'approval', inputId: 'G-000001', reasonCode: 'contract-revision-changed',
        reason: '旧版批准已失效', dedupeKey: 'G-000001:1->2:approval:G-000001',
        from: { contractRevision: 1, target: 'old0001' }, to: { contractRevision: 2, target: 'abc1234' },
      }],
      staleArchive: [{
        id: 'stale_fixture_1', scope: 'goal', goalId: 'G-000001', target: 'old0001',
        version: { contractRevision: 1, target: 'old0001' }, inputKind: 'response', requestId: 'req-old',
        arrivedAt: nowIso, source: 'client', reasonCode: 'contract-revision-changed',
        reason: '契约修订已变，迟到回应只归档',
      }],
      counts: { passed: 1, failed: 1, excepted: 1, pending: 1 },
      acs: [
        { id: 'AC-1', title: '导出合计行正确', evidence: '单测', state: 'passed', validity: 'current', reason: '',
          evidenceRequest: null },
        { id: 'AC-2', title: 'UAT 走查导出', evidence: 'UAT', state: 'failed', validity: 'current', excepted: true,
          reason: '导出按钮偶发无响应，下一版修' },
        { id: 'AC-3', title: '财务核对合计行', evidence: '人工', state: 'unverified', validity: 'stale',
          reason: '验证绑定的版本已变' },
        { id: 'AC-4', title: '导出分页', evidence: 'UAT', state: 'failed', validity: 'current', reason: '分页少一页',
          failureDigest: 'failure-ac4-snapshot' },
        // UC-UI-AC-EVIDENCE：投影 AC 带 evidenceRequest 字段时，可人工确认区域才有「请求补证」入口。
        { id: 'ac_manual_1', title: '财务同事核对合计行', evidence: '人工', state: 'unverified', validity: 'current',
          reason: '',
          evidenceRequest: { id: 'evr_fixture', note: '先补 UAT 导出口径', at: nowIso,
            actor: { kind: 'local-operator', id: 'local-operator' }, contractRevision: 2, target: 'abc1234' } },
      ],
      // T04：节点行也要覆盖 lastError 的形状——投影给的是 {class, reason}，不是字符串（React #31 回归）。
      nodes: [
        { id: 'confirm-target', kind: 'human', lifecycleStage: 'requirements', taskRole: 'confirm-target',
          status: 'succeeded', summary: '确认被测版本 abc1234' },
        { id: 'review', kind: 'bot', lifecycleStage: 'review', taskRole: 'review-code', status: 'waiting-external',
          summary: '', lastError: { class: 'environment', reason: '读不到 GitHub token' }, botId: 'reviewer',
          selection: { source: 'stage' } },
        { id: 'deliver', kind: 'program', lifecycleStage: 'deliver', taskRole: 'deliver', status: 'pending' },
      ],
      // T07/AC-025：发现台账进投影——稳定 id、类别与状态；环境故障由人处理，代码缺陷只走修复与复验。
      findings: {
        counts: { total: 3, open: 2, fixed: 0, verified: 1, environment: 1, business: 0, code: 2 },
        items: [
          { id: 'fnd_env1', category: 'environment', state: 'open', summary: 'UAT 部署环境 502',
            acIds: ['AC-3'], verifiedTarget: '', occurrences: 2, target: 'abc1234', digest: 'finding-env-snapshot' },
          { id: 'fnd_code1', category: 'code-defect', state: 'open', summary: '导出分页少一页',
            acIds: ['AC-4'], verifiedTarget: '', occurrences: 1 },
          { id: 'fnd_ok1', category: 'code-defect', state: 'verified', summary: '合计行舍入不对',
            acIds: ['AC-1'], verifiedTarget: 'abc1234', occurrences: 1 },
        ],
      },
      // G-000011：预算投影只读暴露待豁免预留；已上报/已豁免/释放项由 Host 过滤，客户端不重新推导。
      budget: {
        tickets: 2, agentRuns: 4, limits: { tickets: 8, agentRuns: 8 },
        tokenAccounting: 'conservative-hold', usedTokens: 1200, reportedRuns: 3, budgetTokens: 30000,
        reservations: [
          { id: 'res-pending-1', nodeId: 'review', kind: 'worker', state: 'consumed', tokens: 12,
            usageReported: false, settledAt: nowIso },
          { id: 'res-pending-2', nodeId: 'deliver', kind: 'program', state: 'unknown', tokens: 0,
            usageReported: false, settledAt: nowIso },
          { id: 'res-reported', nodeId: 'review', kind: 'worker', state: 'consumed', tokens: 50, usageReported: true },
          { id: 'res-waived', nodeId: 'review', kind: 'worker', state: 'consumed', tokens: 5, usageReported: false,
            usageWaiver: { decisionRef: 'dec-old' } },
          { id: 'res-released', nodeId: 'review', kind: 'worker', state: 'released', tokens: 0, usageReported: false },
        ],
        waivableReservations: [
          { id: 'res-pending-1', nodeId: 'review', kind: 'worker', state: 'consumed', tokens: 12,
            usageReported: false, settledAt: nowIso },
          { id: 'res-pending-2', nodeId: 'deliver', kind: 'program', state: 'unknown', tokens: 0,
            usageReported: false, settledAt: nowIso },
        ],
      },
    },
  }, {
    id: 'G-000002',
    projection: {
      createdAt: goalNow - 2000,
      title: '把登录页的验证码换成一次性链接', state: 'stopped', stopped: true, mode: 'delivery', phase: 'verdict',
      repo: primaryRepoId, env: 'dev', round: 3, maxRounds: 4, maxTickets: 6,
      // §13.3: this goal was cut from G-000001, and the link has to survive after the card closes.
      from: 'G-000001',
      // A narrowed range the reuse path must inherit as-is: rebuilding it from the UC list alone widens it.
      scope: [{ uc: 'UC-200', acIds: ['AC-200-1'] }],
      doneWhen: [{ id: 'uat_deployed_ok', label: 'UAT 部署成功', state: 'unknown' }],
      budget: { usedTokens: 300, reportedRuns: 1, budgetTokens: 30000 },
      issues: [], corrections: [{ at: goalNow - 600, text: '范围选错了，先停一下' }], lastActivityAt: goalNow - 600,
      specs: { path: 'docs/specs/uc-200.md', acCount: 9, state: 'ok', byType: { 单测: [3, 3], UAT: [2, 6] }, error: null },
      progress: { passed: 5, total: 9, byType: { 单测: [3, 3], UAT: [2, 6] }, conditions: [] },
      nextAction: '', needsHuman: true, needsHumanKind: 'stopped', needsHumanReason: '范围选错了',
      // The host's actionsOf() sends this set for a stopped goal (§13.5): resume, close, narrow, and add a correction.
      actions: ['goal.resume', 'goal.close', 'goal.range', 'correction.create', 'goal.delete'],
    },
  }, {
    // §5.3/§13.3: a repository without an AC table never starts a convergence round — it self-bootstraps at round 0 and
    // the only way forward is a drafting ticket, a group nudge, or a stop.
    id: 'G-000003',
    projection: {
      createdAt: goalNow - 3000,
      title: '把导出的合计行对齐财务口径', state: 'active', stopped: false, mode: 'delivery', phase: 'bootstrap',
      repo: primaryRepoId, env: 'uat', round: 0, maxRounds: 5, maxTickets: 8, scope: [],
      participants: [{ bot: 'generalist', role: 'worker' }],
      doneWhen: [{ id: 'uat_deployed_ok', label: 'UAT 部署成功', state: 'waiting' }],
      issues: [], corrections: [], lastActivityAt: goalNow - 60,
      specs: { path: 'docs/specs/use-cases', acCount: 0, state: 'missing', byType: {}, error: null },
      progress: { passed: 0, total: 0, byType: {}, manualPending: [], conditions: [] },
      nextAction: '先补用例规格（AC 表）：补齐后本轮按契约判定，否则按交付型收敛。',
      needsHuman: true, needsHumanKind: 'spec-missing', needsHumanReason: '仓库里没有可解析的 AC 表',
      actions: ['spec.draft', 'method.init', 'spec.ask', 'spec.nudge', 'goal.stop', 'correction.create'],
    },
  }, {
    // §12: a second loop goal in the same repository waits. The projection names the goal it is waiting behind so the
    // sheet can say why「开」is not offered, instead of showing a button that answers 409.
    id: 'G-000004',
    projection: {
      createdAt: goalNow - 4000,
      title: '把导出接口的金额精度补齐', state: 'queued', stopped: false, mode: 'loop', phase: '', round: 0,
      maxRounds: 5, maxTickets: 8, scope: ['UC-300'],
      participants: [{ bot: 'generalist', role: 'worker' }], doneWhen: [], issues: [], corrections: [],
      lastActivityAt: goalNow - 30, blockedBy: 'G-000001',
      specs: { path: 'docs/specs/uc-300.md', acCount: 2, state: 'ok', byType: { 单测: [0, 2] }, error: null },
      progress: { passed: 0, total: 2, byType: { 单测: [0, 2] }, manualPending: [], conditions: [] },
      nextAction: '等 G-000001 收尾后自动轮到本轮。', needsHuman: false, needsHumanKind: 'none', needsHumanReason: '',
      actions: ['goal.range', 'goal.cancel'],
    },
  }, {
    // §12: a finished goal never reopens — the recovery from a premature「收口」is the same reuse path the stopped goals
    // have, so the closed sheet has to offer it instead of showing nothing.
    id: 'G-000005',
    projection: {
      createdAt: goalNow - 5000,
      title: '把导出的合计行补到另一个报表', state: 'done', stopped: false, mode: 'loop', phase: 'testing', round: 4,
      workflow: { legacy: false, nodes: [] },
      maxRounds: 5, maxTickets: 8, scope: ['UC-400'],
      participants: [{ bot: 'generalist', role: 'worker' }], doneWhen: [], issues: [], corrections: [],
      lastActivityAt: goalNow - 900,
      specs: { path: 'docs/specs/uc-400.md', acCount: 2, state: 'ok', byType: { 单测: [2, 2] }, error: null },
      progress: { passed: 2, total: 2, byType: { 单测: [2, 2] }, manualPending: [], conditions: [] },
      nextAction: '目标已完成：验收通过，范围内 AC 都有通过证据。',
      needsHuman: false, needsHumanKind: 'none', needsHumanReason: '', actions: [],
    },
  }],
  queue: [{ ticket: 'tkt_demo_running', goal: 'G-000001', repo: primaryRepoId, state: 'working', bot: 'claude',
    title: '演示：正在跑的工单流程' },
    // A second Ticket of the same goal, already merged: it belongs to 部署 even though the goal itself is still 修复.
    { ticket: 'tkt_demo_merged', goal: 'G-000001', repo: primaryRepoId, state: 'merged', bot: 'claude',
      title: '演示：已合并等待部署' }],
}
const detailOf = id => engine.ticketView(id)
const threadOf = key => engine.threadView(key)

function recalcStatus() {
  const tickets = Object.values(engine.state.tickets)
  const waiting = tickets.filter(ticket => ticket.status === 'deployed' || ticket.status === 'mr-open' || ticket.status === 'ci-passed')
    .filter(ticket => ticket.links?.acceptance?.ok !== true).length
  const failed = tickets.filter(ticket => ['failed', 'ci-failed', 'deploy-failed'].includes(ticket.status)).length
  fixtures.status.counts.needsHuman = waiting + failed
  fixtures.status.load.waiting = waiting
  fixtures.tickets = engine.ticketsView({})
  fixtures.status.tickets = tickets.slice().reverse()
}

const calls = []
// Captured by the mock so AC-01 (manual override submit) and AC-03 (stop UI) can assert the actual request.
let lastCreateRequest = null
let lastStopId = null
// T03/N04: the candidate-restore write is asserted by route, because the worktree itself is not the panel's.
let lastCandidateRestore = null
// U-06 (N3): the confirmation must send the draft it re-reads, so the check asserts the patch body itself.
let lastSettingsBody = null
let lastNotifyClearBody = null
let rejectNotifyClear = null
// C-13: the UAT check is per repository, so both the request body and the answer are asserted.
let lastUatBody = null
// §13.5: the cockpit turns every click into an action id; the walkthrough asserts the id and payload the host receives.
let lastGoalDraftRequest = null
let lastGoalStartRequest = null
let lastGoalAction = null
let rejectNextGoalAction = null
let lastAcReceipt = null
const lastEvidenceReceipts = new Map()
let restoreWorkflowAfterAcceptance = null
// §13.6: the host posts a nudge when it knows the goal's group and only records it otherwise; the fake host flips this to
// stand in for a goal without a chat client.
let nudgeUnsent = false
// §13.16 reason label checks: the bilingual mount helper is defined later and read by the legacy render check below.
let reasonRuns
// AC-07 deep-link probe: set just before the source-page remount so earlier checks still see the real (empty) log.
let signalFixture
// §13.4 ledger actions: what the row sent, and whether the tab re-read the log afterwards.
let lastSignalReplay = null
let lastSignalLabel = null
let lastAttentionPinBody = null
let lastReminderAction = null
window.fetch = global.fetch = async (input, init = {}) => {
  const url = new URL(String(input), 'http://127.0.0.1:1')
  const method = String(init.method ?? 'GET').toUpperCase()
  calls.push(`${method} ${url.pathname}${url.search}`)
  const json = value => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
  const p = url.pathname.replace('/superagent/api/', '')
  // A route that never answers: the transport must give up on abort instead of hanging the polling queue forever.
  if (p === 'hang') {
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('The operation was aborted.')))
    })
  }
  if (method === 'GET' && p === 'engine/status') return json(fixtures.status)
  // Cockpit data (§13.2) plus the four writes its UI can make: draft → start (new goal), one action id per control,
  // the note/记忆 route and the repository probe behind 展开仓库体检.
  if (method === 'GET' && p === 'engine/goals') return json({ goals: goalsState.items, queue: goalsState.queue })
  if (method === 'POST' && p === 'engine/goals/draft') {
    lastGoalDraftRequest = JSON.parse(String(init.body ?? '{}'))
    const autonomy = lastGoalDraftRequest.autonomy === true
    const preflight = { repoId: lastGoalDraftRequest.repo ?? 'web', checks: [
      { id: 'executor', state: 'ok', text: '执行器自动执行/推送/合入已开启' },
      { id: 'spec', state: autonomy ? 'warn' : 'ok',
        text: autonomy ? '规格可解析：5 条 AC，其中 1 条人工 AC 将在验证阶段停下等你确认' : '规格可解析：5 条 AC' },
      { id: 'method-spec', state: 'ok', text: '方法 sa-method@1：spec-v1 规格完整' },
      { id: 'method-risk', state: 'ok', text: '规格风险等级 M' },
    ], blockers: [], warnings: autonomy ? ['spec'] : [], ready: true, scope: { acCount: 5, manualCount: 1 } }
    // §13.6: a goal whose repo has no AC table gets the bootstrap card, which must say what follows the drafting ticket.
    if (String(lastGoalDraftRequest.objective ?? '').includes('没写')) {
      return json({ draft: { objective: lastGoalDraftRequest.objective, autonomy, preflight,
        spec: { level: 'none', acCount: 0, acs: [], uses: [], gaps: ['UC-BOOT 还没有 AC 表'] },
        acs: [], scope: [{ uc: 'UC-BOOT', acIds: [] }], conflicts: [], gaps: ['UC-BOOT 还没有 AC 表'],
        doneWhen: [{ id: 'all_acs_verified', label: '范围内 AC 全部有通过证据', state: 'waiting' }],
        report: { acCount: 0, byType: {}, manualCount: 0, ucs: [{ uc: 'UC-BOOT', acCount: 0 }], scopeUcs: ['UC-BOOT'], missingUcs: ['UC-BOOT'] },
        auto: { merge: false, acceptance: 'deployed', deployTracked: true } } })
    }
    if (String(lastGoalDraftRequest.objective ?? '').includes('高风险自主') && autonomy) {
      return json({ draft: { objective: lastGoalDraftRequest.objective, autonomy: true,
        preflight: { repoId: 'web', checks: [
          { id: 'method-spec', state: 'ok', text: '方法 sa-method@1：spec-v1 规格完整' },
          { id: 'method-risk', state: 'block', text: '高风险规格（H）：自主推进默认需要 allowHighRisk=true' },
        ], blockers: ['method-risk'], warnings: [], ready: false, scope: { acCount: 0, manualCount: 0 },
        method: { profile: 'sa-method@1', digest: 'method-ui', mode: 'enforce', specKind: 'spec-v1',
          probeLevel: 'complete', risk: 'H', allowHighRisk: false, gaps: [], error: null, checks: [] } },
        method: { profile: 'sa-method@1', digest: 'method-ui', mode: 'enforce', risk: 'H', allowHighRisk: false },
        specs: [], scenarios: [], risk: 'H', checks: [], pending: [],
        spec: { level: 'complete', specsPath: 'docs/specs/uc-300.md', acCount: 5, acs: [], uses: [], gaps: [] },
        acs: [], scope: [{ uc: 'UC-300', acIds: [] }], conflicts: [],
        doneWhen: [{ id: 'all_acs_verified', label: '范围内 AC 全部有通过证据', state: 'waiting' }],
        report: { acCount: 0, byType: {}, manualCount: 0, ucs: [], scopeUcs: ['UC-300'], missingUcs: [] },
        auto: { merge: false, acceptance: 'deployed', deployTracked: true } } })
    }
    if (String(lastGoalDraftRequest.objective ?? '').includes('交付型新能力')) {
      return json({ draft: { objective: lastGoalDraftRequest.objective ?? '', autonomy,
        mode: 'delivery', scope: [], spec: { level: 'complete', specsPath: 'docs/specs/uc-300.md', acCount: 5, acs: [] },
        acs: [], scenarios: [], pending: [],
        report: { acCount: 0, byType: {}, manualCount: 0, scopedManualCount: 0, ucs: [], scopeUcs: [], missingUcs: [] },
        doneWhen: [{ id: 'uat_deployed_ok', label: 'UAT 部署成功', state: 'waiting' },
          { id: 'all_acs_verified', label: '范围内 AC 全部有通过证据', state: 'unknown', detail: '交付型：不按 AC 表判定，按合并+部署判定' }],
        auto: { merge: false, acceptance: 'deployed', deployTracked: true } } })
    }
    if (String(lastGoalDraftRequest.objective ?? '').includes('自动匹配规格演示')) {
      return json({ draft: { objective: lastGoalDraftRequest.objective ?? '', autonomy, preflight,
        scope: [{ uc: 'UC-GL-QUERY-001', acIds: [] }],
        scopeMatch: { auto: true, hit: 'spec', hits: [{ uc: 'UC-GL-QUERY-001', title: 'GL 授权范围内的日记账只读查询', terms: ['gl', '只读', '查询'] }] },
        spec: { level: 'complete', specsPath: 'docs/specs/uc-gl.md', acCount: 1, acs: [], uses: [] },
        acs: [{ id: 'AC-GL-QUERY-001', title: '只读查询日记账', type: '单测', inScope: true }],
        scenarios: [{ id: 'AC-GL-QUERY-001', title: '只读查询日记账', kind: 'H', evidence: '单测' }],
        conflicts: [], pending: [],
        report: { acCount: 1, byType: { 单测: 1 }, manualCount: 0, scopedManualCount: 0,
          ucs: [{ uc: 'UC-GL-QUERY-001', title: 'GL 授权范围内的日记账只读查询', acCount: 1 }],
          scopeUcs: ['UC-GL-QUERY-001'], missingUcs: [] },
        doneWhen: [{ id: 'uat_deployed_ok', label: 'UAT 部署成功', state: 'waiting' },
          { id: 'all_acs_verified', label: '范围内 AC 全部有通过证据', state: 'waiting' }],
        auto: { merge: false, acceptance: 'deployed', deployTracked: true } } })
    }
    if (String(lastGoalDraftRequest.objective ?? '').includes('方法阻断')) {
      return json({ draft: { objective: lastGoalDraftRequest.objective, autonomy,
        preflight: { repoId: 'web', checks: [
          { id: 'method-spec', state: 'block', text: '方法预检未通过（enforce）：spec-v1 规格不完整：缺少异常边界场景' },
          { id: 'method-risk', state: 'ok', text: '规格风险等级 M' },
        ], blockers: ['method-spec'], warnings: [], ready: false, scope: { acCount: 0, manualCount: 0 },
        method: { profile: 'sa-method@1', digest: 'method-ui', mode: 'enforce', specKind: 'spec-v1',
          probeLevel: 'draft', risk: 'M', allowHighRisk: false, gaps: ['缺少章节：异常边界'], error: null,
          checks: [{ id: 'spec', title: '规格检查', description: 'SPEC 必填章节与验收表的解析与完整性', check: 'builtin:spec' }] } },
        method: { profile: 'sa-method@1', digest: 'method-ui', mode: 'enforce', risk: 'M', allowHighRisk: false },
        specs: [{ specId: 'UC-300', version: '1.0.0', status: 'draft', path: 'docs/specs/uc-300.md', risk: 'M', acCount: 0, missingSections: ['异常边界'] }],
        scenarios: [], risk: 'M',
        checks: [{ id: 'spec', title: '规格检查', description: 'SPEC 必填章节与验收表的解析与完整性', check: 'builtin:spec' }],
        pending: ['缺少章节：异常边界'],
        spec: { level: 'draft', specsPath: 'docs/specs/uc-300.md', acCount: 0, acs: [], uses: [], gaps: ['缺少章节：异常边界'] },
        acs: [], scope: [{ uc: 'UC-300', acIds: [] }], conflicts: [],
        doneWhen: [{ id: 'all_acs_verified', label: '范围内 AC 全部有通过证据', state: 'waiting' }],
        report: { acCount: 0, byType: {}, manualCount: 0, ucs: [], scopeUcs: ['UC-300'], missingUcs: [] },
        auto: { merge: false, acceptance: 'deployed', deployTracked: true } } })
    }
    if (String(lastGoalDraftRequest.objective ?? '').includes('方法 shadow')) {
      return json({ draft: { objective: lastGoalDraftRequest.objective, autonomy,
        preflight: { repoId: 'web', checks: [
          { id: 'method-spec', state: 'warn', text: '方法预检告警（shadow）：spec-v1 规格不完整' },
        ], blockers: [], warnings: ['method-spec'], ready: true, scope: { acCount: 1, manualCount: 0 },
        method: { profile: 'sa-method@1', digest: 'method-ui', mode: 'shadow', specKind: 'spec-v1',
          probeLevel: 'draft', risk: 'M', allowHighRisk: false, gaps: ['缺少异常边界场景'], error: null,
          checks: [] } },
        method: { profile: 'sa-method@1', digest: 'method-ui', mode: 'shadow', risk: 'M', allowHighRisk: false },
        specs: [{ specId: 'UC-SH', version: '1.0.0', status: 'draft', path: 'docs/specs/uc-sh.md', risk: 'M', acCount: 1, missingSections: ['异常边界'] }],
        scenarios: [{ id: 'UC-SH-H01', title: '正常路径', kind: 'H', evidence: '单测' }],
        risk: 'M', checks: [{ id: 'lint', title: 'Lint 检查', command: 'npm run lint' }],
        pending: ['缺少异常边界场景'],
        spec: { level: 'draft', specsPath: 'docs/specs/uc-sh.md', acCount: 1, acs: [], uses: [], gaps: ['缺少异常边界场景'] },
        acs: [], scope: [{ uc: 'UC-SH', acIds: [] }], conflicts: [],
        doneWhen: [{ id: 'all_acs_verified', label: '范围内 AC 全部有通过证据', state: 'waiting' }],
        report: { acCount: 1, byType: { 单测: 1 }, manualCount: 0, ucs: [], scopeUcs: ['UC-SH'], missingUcs: [] },
        auto: { merge: false, acceptance: 'deployed', deployTracked: true } } })
    }
    return json({ draft: { objective: lastGoalDraftRequest.objective ?? '', autonomy, preflight,
      ...(lastGoalDraftRequest.uatPermissions ? { repo: lastGoalDraftRequest.repo, uatPermissions: lastGoalDraftRequest.uatPermissions } : {}),
      // §13.3: a goal cut from an older one says so on the card.
      ...(lastGoalDraftRequest.from ? { from: lastGoalDraftRequest.from } : {}),
      // The host's spec.level vocabulary is none|draft|complete — a complete table must not read as bootstrapping.
      spec: { level: 'complete', specsPath: 'docs/specs/uc-300.md', acCount: 5 },
      method: { profile: 'sa-method@1', digest: 'method-ui', mode: 'enforce', risk: 'M', allowHighRisk: false },
      specs: [{ specId: 'UC-300', version: '1.0.0', status: 'approved', path: 'docs/specs/uc-300.md', risk: 'M', acCount: 5, missingSections: [] }],
      scenarios: [
        { id: 'UC-EXP-H01', title: '合计行加在导出页末尾', kind: 'H', evidence: '单测' },
        { id: 'UC-EXP-E01', title: '金额保留两位小数', kind: 'E', evidence: '单测' },
        { id: 'UC-EXP-INV-01', title: '合计等于明细之和', kind: 'INV', evidence: '契约' },
      ],
      risk: 'M',
      checks: [{ id: 'spec', title: '规格检查', description: 'SPEC 必填章节与验收表的解析与完整性', check: 'builtin:spec' },
        { id: 'lint', title: 'Lint 检查', command: 'npm run lint' }],
      pending: ['1 条 AC 缺少预期结果'],
      acs: [
        { id: 'UC-EXP-H01', title: '合计行加在导出页末尾', type: '单测', kind: 'H' },
        { id: 'UC-EXP-E01', title: '金额保留两位小数', type: '单测', kind: 'E' },
        { id: 'AC-EXP-003', title: '接口返回合计字段', type: '契约' },
        { id: 'AC-EXP-004', title: 'UAT 导出与页面一致', type: 'UAT' },
        { id: 'AC-EXP-005', title: '财务确认合计', type: '人工' },
      ],
      scope: [{ uc: 'UC-EXP', acIds: [] }], conflicts: [], gaps: [],
      // §13.6: the record frozen at open time is on the card too, so the group confirms what "done" means.
      doneWhen: [{ id: 'uat_deployed_ok', label: 'UAT 部署成功', state: 'waiting' },
        { id: 'all_acs_verified', label: '范围内 AC 全部有通过证据', state: 'waiting' }],
      // §5.3: the card carries the material a person needs to judge the drafted table, counted over the whole table.
      report: { acCount: 5, byType: { 单测: 2, 契约: 1, UAT: 1, 人工: 1 }, manualCount: 1,
        ucs: [{ uc: 'UC-EXP', title: '导出合计行', acCount: 5 }], scopeUcs: ['UC-EXP'], missingUcs: [] },
      auto: { merge: false, acceptance: 'deployed', deployTracked: true } } })
  }
  if (method === 'POST' && p === 'engine/goals') {
    lastGoalStartRequest = JSON.parse(String(init.body ?? '{}'))
    return json({ goal: { id: 'G-000009' } })
  }
  if (method === 'GET' && /^engine\/goal\/[^/]+\/validations$/.test(p)) return json({ records: lastAcReceipt ? [lastAcReceipt] : [], unreadable: 0 })
  if (method === 'POST' && /^engine\/goal\/[^/]+\/action$/.test(p)) {
    lastGoalAction = { id: p.split('/')[2], ...JSON.parse(String(init.body ?? '{}')) }
    if (lastGoalAction.action === 'ac.confirm' && rejectNextGoalAction?.status !== 409) {
      const payload = lastGoalAction.payload
      lastAcReceipt = { id: 'verification-ui-receipt', kind: 'verification', goalId: lastGoalAction.id,
        acId: payload.acId, result: payload.result, observed: payload.evidence, target: payload.expectedTarget,
        contractRevision: payload.expectedRevision, attempt: `req-${payload.requestId.slice(0, 48)}`,
        by: { id: 'local-operator', kind: 'local-operator' }, at: nowIso }
    }
    if (rejectNextGoalAction?.action === lastGoalAction.action) {
      const rejection = rejectNextGoalAction
      rejectNextGoalAction = null
      return new Response(JSON.stringify({ error: '回归：当前版本已变，请重新核对' }),
        { status: rejection.status, headers: { 'content-type': 'application/json' } })
    }
    if (lastGoalAction?.action === 'workflow.accept' && restoreWorkflowAfterAcceptance) {
      goalsState.items[0].workflow = restoreWorkflowAfterAcceptance
      restoreWorkflowAfterAcceptance = null
    }
    if (lastGoalAction.action === 'ac.confirm') return json({ ok: true, receipt: lastAcReceipt })
    if (lastGoalAction.action === 'ac.request-evidence') {
      const payload = lastGoalAction.payload ?? {}
      const existing = lastEvidenceReceipts.get(payload.requestId)
      if (existing) {
        existing.replayed = true
        return json({ ok: true, receipt: existing })
      }
      const receipt = {
        id: `evr_${String(payload.requestId ?? '').replace(/[^a-z0-9]/gi, '').slice(0, 24)}`,
        kind: 'evidence-request', goalId: lastGoalAction.id, acId: payload.acId, note: payload.note, at: nowIso,
        actor: { kind: 'local-operator', id: 'local-operator', source: 'panel' },
        contractRevision: payload.expectedRevision, specDigest: '4f2a1c9be77d', target: payload.expectedTarget,
        requestId: payload.requestId, replayed: false,
      }
      lastEvidenceReceipts.set(payload.requestId, receipt)
      const workflow = goalsState.items[0].workflow
      const row = workflow?.acs?.find(ac => String(ac.id).toLowerCase() === String(payload.acId).toLowerCase())
      if (row) row.evidenceRequest = { id: receipt.id, note: receipt.note, at: receipt.at,
        actor: { kind: receipt.actor.kind, id: receipt.actor.id },
        contractRevision: receipt.contractRevision, target: receipt.target }
      return json({ ok: true, receipt })
    }
    if (lastGoalAction?.action === 'spec.nudge') {
      return json({ ok: true, sent: nudgeUnsent !== true, reply: '催一下规格 MR：Web 的用例规格已到合入阶段吗？' })
    }
    if (lastGoalAction?.action === 'spec.ask') return json({ ok: true, sent: true, reply: '目标 G-000003 需要补用例规格' })
    return json({ ok: true })
  }
  if (method === 'POST' && p === 'engine/notes') return json({ ok: true })
  if (method === 'POST' && /^engine\/repo\/[^/]+\/probe$/.test(p)) {
    return json({ level: 'L2', gaps: [], acCount: 5, specsPath: 'docs/specs/uc-100.md', error: null, nextAction: '补齐 UAT AC',
      specs: [{ specId: 'SPEC-100', version: '1.0.0', status: 'approved', risk: 'M', acCount: 5 }],
      method: { profile: 'sa-method@1', digest: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        mode: 'enforce', specKind: 'spec-v1', probeLevel: 'L2', risk: 'M', allowHighRisk: false, gaps: [], error: null,
        checks: [{ id: 'spec', title: '规格检查', check: 'npm run check:spec' }] } })
  }
  // Name → uid for the operator list. The stub is what the real `bot space-members --keyword` answers for this name.
  if (method === 'GET' && p === 'engine/octo/members') {
    const keyword = url.searchParams.get('keyword') ?? ''
    return json({ members: keyword === '祁聪聪'
      ? [{ uid: 'e9e4bc6bc6fe425dbd59c205789d20be', name: '祁聪聪', robot: false }]
      : [], source: 'space' })
  }
  if (method === 'GET' && p === 'engine/octo/user') {
    return json({ uid: url.searchParams.get('uid') ?? '', name: '祁聪聪' })
  }
  // The Worker group shows what each CLI is configured with; the stub mirrors a machine where both are installed and
  // named a model, so the group must offer those exact ids instead of asking the operator to type them.
  if (method === 'GET' && p === 'engine/bots/catalog') return json({
    dsh: { presets: ['standard', 'minimal'], providers: [{ provider: 'deepseek', name: 'DeepSeek',
      models: [{ id: 'deepseek-v4', name: 'DeepSeek V4' }] }], skills: [] },
    claude: { path: '/usr/local/bin/claude', models: [{ id: 'claude-sonnet-4-5', name: 'claude-sonnet-4-5' }],
      skills: [{ name: 'review', description: '评审' }] },
    codex: { path: '/opt/homebrew/bin/codex', models: [{ id: 'gpt-6-astra', name: 'gpt-6-astra' }], skills: [] },
  })
  if (method === 'GET' && p === 'engine/tickets') return json(fixtures.tickets)
  if (method === 'GET' && p === 'engine/inbox') return json(fixtures.inbox)
  if (method === 'GET' && p === 'engine/signals') {
    return json(signalFixture
      ? { items: [signalFixture], total: 1, counts: { all: 1, pending: 0, processed: 1, ignored: 0, skipped: 0, failed: 0 } }
      : { items: [], total: 0, counts: { all: 0, pending: 0, processed: 0, ignored: 0, skipped: 0, failed: 0 } })
  }
  // A replay that lands on no Ticket stays on the ledger (a Ticket sends the page to its detail), so the rewritten row
  // is what proves the tab refreshed itself.
  const signalReplayRoute = /^engine\/signal\/([^/]+)\/replay$/.exec(p)
  if (method === 'POST' && signalReplayRoute) {
    lastSignalReplay = decodeURIComponent(signalReplayRoute[1])
    if (signalFixture) signalFixture = { ...signalFixture, status: 'processed' }
    return json({ signal: signalFixture, ticket: null })
  }
  const signalLabelRoute = /^engine\/signal\/([^/]+)\/label$/.exec(p)
  if (method === 'POST' && signalLabelRoute) {
    const body = init.body ? JSON.parse(String(init.body)) : {}
    lastSignalLabel = { id: decodeURIComponent(signalLabelRoute[1]), label: String(body.label ?? '') }
    if (signalFixture) signalFixture = { ...signalFixture, labels: [{ id: 'lbl_render', label: String(body.label ?? ''), at: nowIso }] }
    return json({ signal: signalFixture })
  }
  if (method === 'GET' && p === 'engine/metrics') return json({
    // Aligned with the deterministic failed run injected above: the quality card and the watchlist must not contradict
    // each other (a 0-failure card next to a "1 execution failed" watch row would).
    window: '24h', generatedAt: new Date().toISOString(),
    runs: { total: 3, succeeded: 1, failed: 1, stopped: 0, interrupted: 0, parked: 0, running: 1, repaired: 0, repairSucceeded: 0, repairExhausted: 0 },
    duration: { avgMs: 120000, p50Ms: 120000, p95Ms: 120000, totalMs: 120000 }, triggers: { manual: 1 },
    stopReasons: { done: 1, 'gate-failed': 1 }, failureReasons: [{ reason: fixtureFailure, count: 1 }], byRepo: [],
    acceptance: { rounds: 0, delivered: 0, failed: 0, errored: 0, accepted: 0, rejected: 0, avgRoundsToAccept: 0 },
    signals: { total: 0, processed: 0, ignored: 0, skipped: 0, failed: 0, labels: { correct: 0, false_wake: 0, missed_wake: 0, cleared: 0 } },
    human: { events: { total: 0, byKind: {} }, goals: { opened: 0, closed: 0, avgLeadMs: 0, p50LeadMs: 0 },
      rework: { repairedRuns: 0, corrections: 0, correctedGoals: 0 } },
    usage: { runs: 3, reported: 0, coverage: 0, note: 'not available in this check' },
    cost: { available: false, note: 'not available in this check' },
  })
  if (method === 'POST' && p === 'engine/uat-check') {
    lastUatBody = init.body ? JSON.parse(String(init.body)) : null
    // A status nobody else can produce: whichever card shows "299" is the card that was actually checked.
    return json({ uat: { ok: true, status: 299, checkedAt: new Date().toISOString() } })
  }
  const readItem = /^engine\/inbox\/([^/]+)\/read$/.exec(p)
  if (method === 'POST' && readItem) {
    const item = fixtures.inbox.items.find(candidate => candidate.id === decodeURIComponent(readItem[1]))
    if (item) item.readAt = new Date().toISOString()
    return json({ item })
  }
  if (method === 'POST' && p === 'engine/attention/pin') {
    const body = init.body ? JSON.parse(String(init.body)) : {}
    lastAttentionPinBody = body
    const pins = new Set(Array.isArray(fixtures.inbox.attentionPins) ? fixtures.inbox.attentionPins : [])
    if (body?.pinned === true) pins.add(body.key)
    else if (body?.pinned === false) pins.delete(body.key)
    fixtures.inbox = { ...fixtures.inbox, attentionPins: [...pins] }
    return json({ ok: true, key: body?.key, pinned: body?.pinned, changed: true })
  }
  const reminderAction = /^engine\/notification\/([^/]+)\/(read|close)$/.exec(p)
  if (method === 'POST' && reminderAction) {
    const id = decodeURIComponent(reminderAction[1])
    const action = reminderAction[2]
    lastReminderAction = { id, action }
    fixtures.inbox = { ...fixtures.inbox, mergedReminders: (fixtures.inbox.mergedReminders ?? [])
      .map(item => item.id !== id ? item : action === 'read' ? { ...item, readAt: new Date().toISOString() } : null)
      .filter(Boolean) }
    return json({ item: { id, reminder: { [action === 'read' ? 'readAt' : 'closedAt']: new Date().toISOString() } } })
  }
  if (method === 'POST' && p === 'engine/settings') {
    try { lastSettingsBody = init.body ? JSON.parse(String(init.body)) : null } catch { lastSettingsBody = null }
    return json({})
  }
  if (method === 'POST' && p === 'engine/notifications/clear-pending') {
    lastNotifyClearBody = init.body ? JSON.parse(String(init.body)) : null
    if (rejectNotifyClear) {
      return new Response(JSON.stringify({ error: rejectNotifyClear }), { status: 500,
        headers: { 'content-type': 'application/json' } })
    }
    const dropped = fixtures.status.notify.counts.pending ?? 0
    fixtures.status.notify.counts = { ...fixtures.status.notify.counts, pending: 0 }
    return json({ ok: true, dropped, ignored: 0, backup: '/tmp/sa-state/notify.json.bak-test',
      at: new Date().toISOString(), counts: fixtures.status.notify.counts })
  }
  const diffRoute = /^engine\/ticket\/([^/]+)\/diff$/.exec(p)
  if (method === 'GET' && diffRoute) {
    const file = url.searchParams.get('path') ?? 'demo/one/File.java'
    return json({ ticketId: decodeURIComponent(diffRoute[1]), runId: 'run_demo', baseSha: 'abc12345', available: true,
      path: file, bytes: 68, truncated: false, omitted: 0, files: [{ path: file, additions: 1, deletions: 0 }],
      diff: `diff --git a/${file} b/${file}\nindex 1111111..2222222 100644\n--- a/${file}\n+++ b/${file}\n@@ -1 +1,2 @@\n old line\n+new line\n` })
  }
  const signalRoute = /^engine\/signal\/([^/]+)$/.exec(p)
  if (method === 'GET' && signalRoute) {
    const id = decodeURIComponent(signalRoute[1])
    if (id === 'sig_gone') {
      return new Response(JSON.stringify({ error: 'signal not found' }), { status: 404,
        headers: { 'content-type': 'application/json' } })
    }
    return json({ signal: { id: 'sig_demo', status: 'processed', source: 'octo', receivedAt: nowIso,
      candidate: { text: '修复网页登录问题，需要联网查文档' }, scopeKey: 'octo:chat-demo', ticketId: 'tkt_demo_accept' },
    decision: { id: 'dec_demo' }, trigger: { threads: ['octo:chat-demo'] }, ticket: { id: 'tkt_demo_accept' } })
  }
  const evidenceCompare = /^engine\/evidence\/([^/]+)\/compare$/.exec(p)
  if (method === 'GET' && evidenceCompare) {
    return json(engine.evidenceCompare(decodeURIComponent(evidenceCompare[1]),
      url.searchParams.get('from') ?? undefined, url.searchParams.get('to') ?? undefined) ?? {})
  }
  const evidenceRoute = /^engine\/evidence\/([^/]+)$/.exec(p)
  if (method === 'GET' && evidenceRoute) return json(engine.evidenceView(decodeURIComponent(evidenceRoute[1])) ?? {})
  if (method === 'GET' && p.startsWith('engine/ticket/')) {
    const id = decodeURIComponent(p.slice('engine/ticket/'.length))
    return json(detailOf(id))
  }
  if (method === 'GET' && p === 'engine/threads') return json(fixtures.threads)
  if (method === 'GET' && p.startsWith('engine/thread/')) return json(threadOf(decodeURIComponent(p.slice('engine/thread/'.length))))
  if (method === 'GET' && p === 'engine/decisions') return json(fixtures.decisions)
  if (method === 'GET' && p === 'engine/search') {
    const q = (url.searchParams.get('q') ?? '').toLowerCase()
    const has = value => String(value ?? '').toLowerCase().includes(q)
    const tickets = fixtures.tickets.items.filter(ticket => has(ticket.title) || has(ticket.body)).slice(0, 6)
      .map(ticket => ({ id: ticket.id, title: ticket.title, status: ticket.status, updatedAt: ticket.updatedAt }))
    const threads = fixtures.threads.items.filter(thread => has(thread.title)).slice(0, 6)
      .map(thread => ({ key: thread.key, title: thread.title, source: thread.source, lastAt: thread.lastAt }))
    const triggers = (fixtures.status.triggers ?? []).filter(trigger => has(trigger.text)).slice(0, 8)
    return json({ query: q, tickets, threads, triggers, total: tickets.length + threads.length + triggers.length })
  }
  const revisionRoute = /^engine\/ticket\/([^/]+)\/revision$/.exec(p)
  if (method === 'POST' && revisionRoute) return json({ started: true, dryRun: true })
  const accept = /^engine\/ticket\/([^/]+)\/accept$/.exec(p)
  if (method === 'POST' && accept) {
    const id = decodeURIComponent(accept[1])
    const body = init.body ? JSON.parse(String(init.body)) : {}
    const acceptance = { ok: body.ok !== false, at: new Date().toISOString() }
    engine.state.tickets[id] = { ...engine.state.tickets[id], links: { ...engine.state.tickets[id].links, acceptance } }
    recalcStatus()
    // P0: accepting settles the derived accept item; drop it from the fixture inbox as the next refresh would.
    fixtures.inbox.items = fixtures.inbox.items.filter(item => !(item.refs?.ticketId === id && item.blocking === true))
    fixtures.inbox.counts = {
      blocking: fixtures.inbox.items.filter(item => item.blocking === true).length,
      system: fixtures.inbox.items.filter(item => item.blocking !== true).length,
      unread: fixtures.inbox.items.filter(item => !item.readAt).length,
    }
    fixtures.status.inbox = { ...fixtures.inbox.counts }
    return json({ ticket: engine.state.tickets[id] })
  }
  if (method === 'POST' && /^engine\/ticket\/[^/]+\/candidate\/restore$/.test(p)) {
    lastCandidateRestore = p
    return json({ ticketId: p.split('/')[2], candidate: 'cand_demo1', head: 'abc1234', tree: 'tree_demo1' })
  }
  if (method === 'POST' && p === 'engine/ticket') {
    lastCreateRequest = init.body ? JSON.parse(String(init.body)) : {}
    return json({ ticket: { id: 'tkt_render_created', title: lastCreateRequest.title, body: lastCreateRequest.body,
      status: 'queued', repoId: primaryRepoId, routeSelection: lastCreateRequest.route, createdAt: nowIso, updatedAt: nowIso } })
  }
  const stopRoute = /^engine\/ticket\/([^/]+)\/stop$/.exec(p)
  if (method === 'POST' && stopRoute) {
    const id = decodeURIComponent(stopRoute[1])
    const ticket = engine.state.tickets[id]
    if (!ticket) return new Response(JSON.stringify({ error: '未知工单' }), { status: 404, headers: { 'content-type': 'application/json' } })
    lastStopId = id
    // Keep the state mutation in memory: the render check must not write the real state directory.
    ticket.stopRequested = { at: nowIso, by: 'render-check' }
    ticket.updatedAt = nowIso
    return json({ ticket: engine.ticketView(id)?.ticket ?? ticket, stopping: true })
  }
  if (method === 'POST' && p === 'engine/route') {
    // Same three dimensions the host returns: deliverable / capabilities / backend, plus the manual selection echo.
    const body = init.body ? JSON.parse(String(init.body)) : {}
    const selection = body.selection ?? {}
    const deliverable = selection.deliverable ?? 'change'
    const backend = selection.backend ?? 'dsh'
    return json({
      route: { workType: deliverable === 'report' ? 'analysis' : 'dev',
        bot: deliverable === 'report' ? 'read-only' : 'write', deliverable,
        capabilities: deliverable === 'report' ? ['exec'] : ['edit', 'exec'], backend,
        reason: { code: selection.backend || selection.deliverable ? 'manual' : 'default' },
        mode: selection.backend || selection.deliverable ? 'manual' : 'single',
        applied: Boolean(selection.backend || selection.deliverable), execBackend: backend,
        execBot: deliverable === 'report' ? 'read-only' : 'write' },
      options: { backends: ['dsh', 'codex'], deliverables: ['change', 'report'] },
    })
  }
  if (method === 'POST' && p === 'engine/poll') return json({ fetched: 0, accepted: [], ignored: [], skipped: [], dryRun: true })
  // AC-10: saving one repository edit answers with the saved summary and the config view, exactly like the Host; the
  // fixture is mutated in memory only so the check never writes live.json.
  const repoEditRoute = /^engine\/repo\/([^/]+)$/.exec(p)
  if (method === 'POST' && repoEditRoute) {
    const body = init.body ? JSON.parse(String(init.body)) : {}
    const patch = body.patch ?? body
    const list = Array.isArray(fixtures.status.repos) ? fixtures.status.repos : []
    const repo = list.find(item => item.id === decodeURIComponent(repoEditRoute[1]))
    if (repo) Object.assign(repo, patch)
    fixtures.status.config = { ...(fixtures.status.config ?? {}), repos: list }
    return json({ repo, config: fixtures.status.config })
  }
  return json({})
}

// ---- load the real client modules ------------------------------------------------------------------------------
const { App, translate, codedText, DICTS, PAGE_TEXT, MarkdownLite, diffPlaceholderKey, PANEL_CSS, PROTOTYPE_CSS, settingsPatchOf,
  setupStateOf, globalHealth, GlobalStatus, evalEmptyState,
  // U-05…U-11 (one source of truth for the wording): the risk-change diff, the page query whitelist, the signal body
  // row component, the reason/failure vocabulary and the source/repo label projections.
  riskChangesOf, riskChangeText, settingsImpactOf, impactPreviewOf, applySettingsPatch, impactLineText, prunePageQuery, parseRoute, RawSignalRows, Panel, signalReasonText, filteredReasonText, failureLabel, runTriggerLabel, repoFactRows,
  openLinkedPanel, openLinkedPanelWhenReady, initialPageQuery, rememberPageState,
  hostOfUrl, hostName, reasonLabel, publishableStatusOf, primaryActionOf, ticketStatus, clampEvalOffset, Menu,
  ticketDismissable, TicketDetail, HistoryChanges, requestIsTitle, durationText, ovQualityOf, ConfirmButton, Modal, CopyButton, ticketVisibleJumps,
  AutomationBar, failureReasonTextOf, LiveSettingsPage, PanelState, BotsCard, runStatusText, ApiError, apiCall, ThreadDetail, ThreadTimeline, usePanel,
  TicketHandoffCard, RoleGuardPanel, HandoffPackageView, handoffErrorText, BridgeView,
  PanelProvider, usePoll, codedFailure, ticketEvidence, LiveRunRows, ticketEvents, TicketRunRows,
  botToForm, formToBot, methodMergePatchOf,
  applyRenderFrame, fitGrid, claudeSessions, chatSummary,
  createSessionOpener, openSessionMessage, MembersPage, RolesLibrary, InstancesView, CollaborationsView,
  inject: pluginInject, CockpitPage } = loadClient({
  App: 'shell.js',
  translate: 'i18n.js',
  codedText: 'i18n.js',
  DICTS: 'i18n.js',
  PAGE_TEXT: 'localtext.js',
  MarkdownLite: 'widgets.js',
  diffPlaceholderKey: 'ticket-detail.js',
  PANEL_CSS: 'style.js',
  PROTOTYPE_CSS: 'prototype-css.js',
  settingsPatchOf: 'settings.js',
  methodMergePatchOf: 'settings.js',
  // Pure projections the checks below drive directly, without a second panel mount.
  setupStateOf: 'setup.js',
  globalHealth: 'shell.js',
  GlobalStatus: 'shell.js',
  evalEmptyState: 'eval.js',
  riskChangesOf: 'settings.js',
  riskChangeText: 'settings.js',
  settingsImpactOf: 'settings.js',
  impactPreviewOf: 'settings.js',
  applySettingsPatch: 'settings.js',
  impactLineText: 'settings.js',
  prunePageQuery: 'router.js',
  parseRoute: 'router.js',
  RawSignalRows: 'source.js',
  Panel: 'api.js',
  usePanel: 'api.js',
  PanelProvider: 'api.js',
  signalReasonText: 'source.js',
  filteredReasonText: 'source.js',
  failureLabel: 'live-ui.js',
  runTriggerLabel: 'live-ui.js',
  repoFactRows: 'settings.js',
  initialPageQuery: 'router.js',
  rememberPageState: 'router.js',
  hostOfUrl: 'util.js',
  hostName: 'util.js',
  reasonLabel: 'i18n.js',
  publishableStatusOf: 'live-ui.js',
  primaryActionOf: 'live-ui.js',
  ticketStatus: 'live-ui.js',
  ticketDismissable: 'ticket-detail.js',
  TicketDetail: 'ticket-detail.js',
  TicketHandoffCard: 'ticket-detail.js',
  HandoffPackageView: 'handoff-package.js',
  handoffErrorText: 'handoff-package.js',
  BridgeView: 'bridge.js',
  requestIsTitle: 'ticket-detail.js',
  ticketVisibleJumps: 'ticket-detail.js',
  durationText: 'overview.js',
  ovQualityOf: 'overview.js',
  ConfirmButton: 'widgets.js',
  usePoll: 'api.js',
  Modal: 'controls.js',
  CopyButton: 'controls.js',
  HistoryChanges: 'settings.js',
  AutomationBar: 'live-ui.js',
  failureReasonTextOf: 'overview.js',
  LiveSettingsPage: 'settings.js',
  BotsCard: 'settings.js',
  runStatusText: 'settings.js',
  botToForm: 'settings.js',
  formToBot: 'settings.js',
  applyRenderFrame: 'terminal.js',
  fitGrid: 'terminal.js',
  claudeSessions: 'sessions.js',
  RESUMABLE: 'sessions.js',
  chatSummary: 'sessions.js',
  PanelState: 'api.js',
  ApiError: 'api.js',
  apiCall: 'api.js',
  ThreadDetail: 'thread-detail.js',
  ThreadTimeline: 'thread-detail.js',
  clampEvalOffset: 'eval.js',
  Menu: 'controls.js',
  openLinkedPanel: 'apply.js',
  openLinkedPanelWhenReady: 'apply.js',
  createSessionOpener: 'session-open.js',
  openSessionMessage: 'session-open.js',
  inject: 'apply.js',
  MembersPage: 'members.js',
  RolesLibrary: 'roles.js',
  InstancesView: 'roles.js',
  CollaborationsView: 'coordination.js',
  codedFailure: 'live-ui.js',
  ticketEvidence: 'live-ui.js',
  LiveRunRows: 'live-ui.js',
  ticketEvents: 'ticket-detail.js',
  TicketRunRows: 'ticket-detail.js',
  RoleGuardPanel: 'ticket-detail.js',
  CockpitPage: 'cockpit.js',
}, { react: React })

const t = (key, values) => {
  const pair = PAGE_TEXT[key]
  const lang = t.lang === 'en' ? 'en' : 'zh'
  let template = pair ? pair[t.lang === 'en' ? 1 : 0] : translate(lang, key)
  if (values === undefined) return template
  return String(template).replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(values, name) ? String(values[name]) : match)
}
t.lang = 'zh'
/** Page-local text the way a page fragment reads it (PAGE_TEXT first, then the shared dictionary). */
const localText = (translateTo, key, values) => {
  const pair = PAGE_TEXT[key]
  let template = pair ? pair[0] : (DICTS.zh[key] ?? key)
  if (values === undefined) return template
  return String(template).replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(values, name) ? String(values[name]) : match)
}

const errors = []
const originalError = console.error
console.error = (...args) => { errors.push(args.map(a => a?.stack ?? String(a)).join(' ')); originalError(...args) }
window.addEventListener('error', event => errors.push(String(event.error ?? event.message)))

// Interactions settle through React microtasks and mocked promises; most fixed waits are only safety margins.
// Keep short waits (real 120-250ms focus/debounce timers) and the 400/450ms debounce waits intact, and
// trim long settle margins so the render gate finishes inside the 180s CI budget.
const sleep = ms => new Promise(resolve => setTimeout(resolve,
  Math.max(1, ms <= 250 || ms === 400 || ms === 450 ? ms : Math.ceil(ms * 0.2))))
const waitFor = async (predicate, { timeout = 20_000, step = 50, reason = 'condition' } = {}) => {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (predicate()) return true
    await sleep(step)
  }
  console.log(`WAIT ${reason} timed out after ${timeout}ms`)
  return false
}
const rootElement = window.document.getElementById('root')
// The host's `uiWorkspace.openSession` is the only way the panel can navigate to a Session, so the spy records every
// id the panel asks the host to open; the checks below assert both the id and which runs may offer the link at all.
const openedSessions = []
console.log('STEP mount')
const rootDom = ReactDOM.createRoot(rootElement)
rootDom.render(React.createElement(App, { openSession: async sessionId => { openedSessions.push(String(sessionId)) }, t }))
// The panel paints an empty shell first and fills it from the host API, so wait for the data instead of for a fixed
// delay. A flat 900 ms was enough on a laptop but not always on a CI runner, where the late first render cascaded into
// 53 unrelated failures (the inbox, the desk actions and everything reached through them). Polling keeps the gate about
// behaviour rather than about machine speed; the timeout still fails loudly if the panel genuinely never loads.
await waitFor(
  () => Boolean(rootElement.querySelector('.sa-page')) && !rootElement.querySelector('.sa-skeleton, [aria-busy="true"]'),
  { reason: 'panel first data load' })
await sleep(150)
console.log('STEP rendered')

const text = () => rootElement.textContent
const checks = []
const check = (name, ok, detail = '') => { checks.push({ name, ok, detail }); if (!ok) console.log(`FAIL ${name} ${detail}`) }
// A few assertions genuinely depend on this machine's configuration or history (repositories, octo bindings, decisions,
// threads). On a fresh DSH_HOME they cannot hold; SKIP them and keep the gate green instead of failing for a reason the
// change under review did not cause. Skips are printed and counted in the summary, never as failures.
const skipped = []
const skip = (name, reason) => { skipped.push({ name, reason }); console.log(`SKIP ${name} — ${reason}`) }
// Host projection texts carry a `<field>I18n` twin; the English dictionary must win, and an unknown code must fall back
// to the Host sentence instead of blanking the row (the twin is additive precisely so older Hosts keep working).
const tEn = (key, values) => translate('en', key, values)
tEn.lang = 'en'
check('a Host reason code renders in English',
  codedText(tEn, '没有验证记录', { code: 'verification.no-record' }) === 'No verification record',
  codedText(tEn, '没有验证记录', { code: 'verification.no-record' }))
check('a code with values fills its placeholders',
  codedText(tEn, '验证台账有 1 条原件缺失、不可读或与固定摘要不符', { code: 'ledger.unreadable', values: { count: 1 } })
    === 'The verification ledger has 1 record(s) missing, unreadable or not matching their digest',
  codedText(tEn, 'x', { code: 'ledger.unreadable', values: { count: 1 } }))
check('an unknown code keeps the Host sentence',
  codedText(tEn, '台账读不出来', { code: 'workflow.never-shipped' }) === '台账读不出来')
check('a text without a twin passes through unchanged',
  codedText(tEn, '没有验证记录', undefined) === '没有验证记录', codedText(tEn, '没有验证记录', undefined))
// UC-I18N-DELIVERY-REASONS-02: executor/engine program reasons render in English through codedText for the three
// covered classes (delivery hold, gate, delivery/merge failure), while an unknown code still falls back to the Host
// sentence verbatim.
check('UC-I18N-DELIVERY-REASONS-02 delivery hold reason renders in English',
  codedText(tEn, '没有可用 Bot：全部后端不可用', { code: 'executor.no-usable-bot', values: { reason: '全部后端不可用' } })
    === 'No bot is usable: 全部后端不可用',
  codedText(tEn, '没有可用 Bot：全部后端不可用', { code: 'executor.no-usable-bot', values: { reason: '全部后端不可用' } }))
check('UC-I18N-DELIVERY-REASONS-02 gate failure reason renders in English',
  codedText(tEn, '原闸门运行没有可重试的工作树', { code: 'executor.gate-retry-no-worktree' })
    === 'The original gate run has no worktree to retry')
check('UC-I18N-DELIVERY-REASONS-02 merge and execution failure reasons render in English',
  codedText(tEn, '工单 tkt_1 当前没有可自动修复的合并冲突（状态 working）',
    { code: 'executor.merge-repair-no-conflict', values: { ticket: 'tkt_1', status: 'working' } })
    === 'Ticket tkt_1 has no auto-repairable merge conflict right now (status working)'
  && codedText(tEn, '工单 tkt_1 当前状态是 working，只有已部署 UAT 的工单可以验收',
    { code: 'engine.accept-needs-deployed', values: { ticket: 'tkt_1', status: 'working' } })
    === 'Ticket tkt_1 is currently working; only tickets deployed to UAT can be accepted')
check('UC-I18N-DELIVERY-REASONS-02 unknown executable reason code falls back to the Host sentence',
  codedText(tEn, '未知程序原因原文', { code: 'executor.future-code' }) === '未知程序原因原文')
// UC-I18N-GOALS-ERRORS-02: goals.* program errors render in English across goal CRUD, waiver/budget validation and
// ledger/workflow wrappers, Chinese keeps the original Host sentence, and an unknown code falls back verbatim.
check('UC-I18N-GOALS-ERRORS-02 goal CRUD error renders in English',
  codedText(tEn, '未知目标：G-000001', { code: 'goals.goal-unknown', values: { id: 'G-000001' } })
    === 'Unknown goal: G-000001',
  codedText(tEn, '未知目标：G-000001', { code: 'goals.goal-unknown', values: { id: 'G-000001' } }))

check('UC-I18N-GOALS-ERRORS-02 ledger and workflow wrapper errors render in English',
  codedText(tEn, '目标的验证台账建立失败：ENOENT', { code: 'goals.ledger-init-failed', values: { detail: 'ENOENT' } })
    === 'Failed to create the goal verification ledger: ENOENT'
  && codedText(tEn, '被测版本已变（当前 abc1234）：请刷新后再操作',
    { code: 'goals.workflow-target-changed-action', values: { target: 'abc1234' } })
    === 'Candidate changed (currently abc1234); refresh before acting again')
check('UC-I18N-GOALS-ERRORS-02 Chinese goals errors keep the original Host sentence',
  codedText(t, '未知目标：G-000001', { code: 'goals.goal-unknown', values: { id: 'G-000001' } }) === '未知目标：G-000001'
  && codedText(t, '签收决定原件待核对：回执不一致', { code: 'goals.accept-receipt-mismatch' })
    === '签收决定原件待核对：回执不一致')
check('UC-I18N-GOALS-ERRORS-02 unknown goals code falls back to the Host sentence',
  codedText(tEn, '未知目标：G-000001', { code: 'goals.future-code' }) === '未知目标：G-000001')
// UC-I18N-ROUTE-ERRORS-02: route inline program errors render in English across preflight, request validation and
// unknown-entity classes with values filled, Chinese keeps the Host sentence, and unknown codes fall back verbatim.
check('UC-I18N-ROUTE-ERRORS-02 executor and request validation errors render in English',
  codedText(tEn, '执行器未启用：请在「设置 → 执行器」里打开后再试；只做检查可以用干跑。', { code: 'routes.executor-disabled' })
    === 'Executor is disabled: enable it in Settings → Executor and try again; dry runs are still available for checks.'
  && codedText(tEn, '请求体不是 JSON', { code: 'routes.body-not-json' }) === 'Request body is not JSON'
  && codedText(tEn, '请求体过大', { code: 'routes.body-too-large' }) === 'Request body is too large',
  codedText(tEn, '执行器未启用：请在「设置 → 执行器」里打开后再试；只做检查可以用干跑。', { code: 'routes.executor-disabled' }))
check('UC-I18N-ROUTE-ERRORS-02 unknown-entity errors render in English with values',
  codedText(tEn, '未知待办：inb_1', { code: 'routes.inbox-unknown', values: { id: 'inb_1' } })
    === 'Unknown inbox item: inb_1'
  && codedText(tEn, '未知通知：ntf_1', { code: 'routes.notification-unknown', values: { id: 'ntf_1' } })
    === 'Unknown notification: ntf_1'
  && codedText(tEn, '未知运行：run_1', { code: 'routes.operation-unknown', values: { id: 'run_1' } })
    === 'Unknown operation: run_1')
check('UC-I18N-ROUTE-ERRORS-02 wrapper errors keep external detail verbatim',
  codedText(tEn, '无法读取 Octo 群列表：octo down',
    { code: 'routes.octo-groups-read-failed', values: { detail: 'octo down' } })
    === 'Failed to read the Octo group list: octo down'
  && codedText(tEn, '保存 decision token 失败：eval.decision.tokenFile 未配置',
    { code: 'routes.eval-token-save-failed-missing-file' })
    === 'Failed to save the decision token: eval.decision.tokenFile is not configured')
check('UC-I18N-ROUTE-ERRORS-02 Chinese route errors keep the original Host sentence',
  codedText(t, '未知待办：inb_1', { code: 'routes.inbox-unknown', values: { id: 'inb_1' } }) === '未知待办：inb_1'
  && codedText(t, '请求体不是 JSON', { code: 'routes.body-not-json' }) === '请求体不是 JSON')
check('UC-I18N-ROUTE-ERRORS-02 unknown route code falls back to the Host sentence',
  codedText(tEn, '未来的路由错误原文', { code: 'routes.future-code' }) === '未来的路由错误原文')
// UC-I18N-PUSH-NOT-ALLOWED-01/02: the existing twin executor.push-not-allowed is shared by two Host sentences (the
// short publishHeld gate and the long publishTicket gate); both zh and en entries cover every information segment and
// both Host inputs resolve to the same expanded dictionary sentence while the Host originals stay untouched.
const pushHostShort = '未允许推送：在「设置 → 执行器」打开「允许推送」后再交付'
const pushHostLong = '未允许推送：改动已保留在工作树里；请在「设置 → 执行器」里打开「允许推送」后再发布，或忽略并清理这张工单。'
const pushZh = codedText(t, pushHostLong, { code: 'executor.push-not-allowed' })
const pushEn = codedText(tEn, pushHostLong, { code: 'executor.push-not-allowed' })
check('UC-I18N-PUSH-NOT-ALLOWED-01 Chinese push-not-allowed covers both Host sentences',
  pushZh === DICTS.zh['reason.executor.push-not-allowed']
  && codedText(t, pushHostShort, { code: 'executor.push-not-allowed' }) === pushZh
  && ['设置 → 执行器', '允许推送', '再交付', '再发布', '改动已保留在工作树', '忽略并清理这张工单']
    .every(segment => pushZh.includes(segment)), pushZh)
check('UC-I18N-PUSH-NOT-ALLOWED-02 English push-not-allowed covers both Host sentences',
  pushEn === DICTS.en['reason.executor.push-not-allowed']
  && codedText(tEn, pushHostShort, { code: 'executor.push-not-allowed' }) === pushEn
  && ['Settings → Executor', 'Allow push', 'delivery', 'publishing again', 'the changes are kept in the worktree',
    'ignore and clean up this Ticket'].every(segment => pushEn.includes(segment)), pushEn)
// UC-I18N-ENGINE-STATUS-01/02: status.* program explanations (source/engine status details, self-check/readiness
// reasons, filtered-trigger reasons, backend reasons) render in English with values filled, keep the Host sentence
// in Chinese, and fall back verbatim on unknown codes.
check('UC-I18N-ENGINE-STATUS-02 source and engine status details render in English',
  codedText(tEn, 'engine start failed: spawn ENOENT', { code: 'status.engine.start-failed', values: { detail: 'spawn ENOENT' } })
    === 'engine start failed: spawn ENOENT'
  && codedText(tEn, 'tkt_1 的 GitLab token 未配置', { code: 'status.source.repo.gitlab-token-missing', values: { repo: 'tkt_1' } })
    === 'GitLab token for tkt_1 is not configured'
  && codedText(tEn, '自动触发未启用', { code: 'status.source.octo.trigger-disabled' }) === 'Auto-trigger disabled',
  codedText(tEn, 'engine start failed: spawn ENOENT', { code: 'status.engine.start-failed', values: { detail: 'spawn ENOENT' } }))
check('UC-I18N-ENGINE-STATUS-02 self-check and readiness reasons render in English',
  codedText(tEn, 'HTTP 200 · 35ms', { code: 'status.selfcheck.http', values: { status: 200, ms: 35 } }) === 'HTTP 200 · 35ms'
  && codedText(tEn, 'eval.mode=rules', { code: 'status.readiness.mode', values: { mode: 'rules' } }) === 'eval.mode=rules'
  && codedText(tEn, 'decision token 未配置（eval.decision.tokenFile）', { code: 'status.readiness.token-missing' })
    === 'decision token is not configured (eval.decision.tokenFile)',
  codedText(tEn, 'eval.decision.endpoint / model 未配置', { code: 'status.readiness.endpoint-missing' }))
check('UC-I18N-ENGINE-STATUS-02 filtered-trigger reasons render in English and fall back to legacy codes',
  filteredReasonText(tEn, { reasonCode: 'contextOnly', reason: '代码/SQL 片段（保存为后续请求的上下文）',
    reasonI18n: { code: 'status.filter.context-only' } })
    === 'Code/SQL snippet (stored as context for later requests)'
  && filteredReasonText(tEn, { reasonCode: 'highRisk', reason: '命中高风险主题：合并主干',
    reasonI18n: { code: 'status.filter.high-risk', values: { topic: '合并主干' } } })
    === 'High-risk topic: 合并主干'
  && filteredReasonText(tEn, { reasonCode: 'notText', reason: '非文本消息' }) === 'Not a text message'
  && filteredReasonText(tEn, { reasonCode: 'unknown', reason: '未知原因' }) === '未知原因',
  filteredReasonText(tEn, { reasonCode: 'highRisk', reason: '命中高风险主题：合并主干',
    reasonI18n: { code: 'status.filter.high-risk', values: { topic: '合并主干' } } }))
check('UC-I18N-ENGINE-STATUS-02 backend reasons render in English with dynamic details',
  codedText(tEn, '预设 dev 不存在', { code: 'status.backend.dsh-preset-missing', values: { preset: 'dev' } })
    === 'Preset dev does not exist'
  && codedText(tEn, 'CLI 退出码 2：boom', { code: 'status.backend.smoke-exit-output', values: { code: 2, detail: 'boom' } })
    === 'CLI exited with code 2: boom',
  codedText(tEn, '后端 claude 没有冒烟命令', { code: 'status.backend.smoke-no-command', values: { backend: 'claude' } }))
check('UC-I18N-ENGINE-STATUS-02 Chinese status twins keep the Host sentence and unknown codes fall back',
  codedText(t, '未配置项目地址', { code: 'status.selfcheck.project-missing' }) === '未配置项目地址'
  && codedText(tEn, '未来的状态原文', { code: 'status.future-code' }) === '未来的状态原文'
  && filteredReasonText(t, { reasonCode: 'notText', reason: '不是文本消息',
    reasonI18n: { code: 'status.not-in-dictionary' } }) === '不是文本消息',
  codedText(t, '未配置项目地址', { code: 'status.selfcheck.project-missing' }))
{
  // UC-UI-REASON: Host reason/summary twins render through the shared codedText vocabulary in the active UI
  // language, an unknown code falls back to the Host sentence, legacy records keep failureLabel, and an empty
  // cause renders no blank row.
  const elemText = node => typeof node === 'string' || typeof node === 'number' ? String(node)
    : Array.isArray(node) ? node.map(elemText).join('')
      : node && typeof node === 'object' ? elemText(node.props?.children) : ''
  t.lang = 'zh'
  const reasonTwin = { code: 'workflow.pr-merged', values: { number: 91 } }
  check('UC-UI-REASON-01 codedFailure switches workflow reason language from the twin code',
    codedFailure(t, '原始原因', reasonTwin) === 'PR #91 已合并'
      && codedFailure(tEn, '原始原因', reasonTwin) === 'PR #91 merged',
    `${codedFailure(t, '原始原因', reasonTwin)} / ${codedFailure(tEn, '原始原因', reasonTwin)}`)
  check('UC-UI-REASON-02 an unknown Host code keeps the Host sentence',
    codedFailure(tEn, '旧 Host 的原因原文', { code: 'workflow.not-in-dictionary' }) === '旧 Host 的原因原文')
  check('UC-UI-REASON-03 legacy failure text without a twin keeps failureLabel, and empty text stays empty',
    codedFailure(tEn, 'gate failed') === failureLabel(tEn, 'gate failed')
      && codedFailure(tEn, '') === '' && codedFailure(t, null) === '')
  const failedRun = { id: 'run_reason', status: 'failed', startedAt: '2026-01-02T03:04:05.000Z',
    endedAt: '2026-01-02T03:05:05.000Z', error: '原始失败', errorI18n: reasonTwin, steps: [] }
  const reasonTicket = { createdAt: '2026-01-02T03:00:00.000Z', updatedAt: '2026-01-02T03:06:00.000Z', links: {} }
  const failureEventOf = events => events.find(event => event.labelKey === 'ticket.event.runFailed')
  const eventDetail = (lang, run) => failureEventOf(ticketEvents(lang === 'en' ? tEn : t, reasonTicket, [run]))?.detail
  check('UC-UI-REASON-01 ticketEvents renders run.errorI18n in the active language',
    eventDetail('zh', failedRun) === 'PR #91 已合并' && eventDetail('en', failedRun) === 'PR #91 merged',
    `${eventDetail('zh', failedRun)} / ${eventDetail('en', failedRun)}`)
  check('UC-UI-REASON-02 unknown run error code falls back to the Host sentence',
    eventDetail('en', { ...failedRun, error: '旧的原始失败', errorI18n: { code: 'workflow.unknown-code' } }) === '旧的原始失败')
  check('UC-UI-REASON-03 legacy run error keeps failureLabel and an empty error renders no failure event',
    eventDetail('en', { ...failedRun, error: 'gate failed', errorI18n: undefined }) === failureLabel(tEn, 'gate failed')
      && eventDetail('en', { ...failedRun, error: '', errorI18n: undefined }) === undefined)
  const failedTicket = { status: 'failed', links: {}, assignments: [{ report: { state: 'failed', text: '原始失败',
    textI18n: { code: 'executor.candidate-inconsistent', values: { commit: 'abc12345', changed: 'src/x.js' } } } }] }
  const evidenceZh = elemText(ticketEvidence(t, failedTicket, { group: 'queue' }))
  const evidenceEn = elemText(ticketEvidence(tEn, failedTicket, { group: 'queue' }))
  check('UC-UI-REASON-01 ticketEvidence renders assignment textI18n in the active language',
    /放行的候选 abc12345/.test(evidenceZh) && /The released candidate abc12345/.test(evidenceEn),
    `${evidenceZh} / ${evidenceEn}`)
  const emptyEvidence = elemText(ticketEvidence(tEn, { status: 'failed', links: {},
    assignments: [{ report: { state: 'failed', text: '' } }] }, { group: 'queue' }))
  check('UC-UI-REASON-03 ticketEvidence renders no empty cause for an empty failed report',
    !/Cause:|原因：/.test(emptyEvidence), emptyEvidence.slice(0, 120))
  const mountRuns = async (Component) => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = ReactDOM.createRoot(host)
    const runs = [
      { id: 'run_reason_a', status: 'failed', startedAt: '2026-01-02T03:04:05.000Z', error: '原始失败', errorI18n: reasonTwin },
      { id: 'run_reason_b', status: 'failed', startedAt: '2026-01-02T03:05:05.000Z', error: 'gate failed' },
      { id: 'run_reason_c', status: 'failed', startedAt: '2026-01-02T03:06:05.000Z', error: '' },
    ]
    const renderIn = lang => {
      t.lang = lang
      root.render(React.createElement(Panel.Provider, { value: { t } }, React.createElement(Component, { runs })))
    }
    renderIn('zh')
    await sleep(120)
    const zh = host.textContent ?? ''
    renderIn('en')
    await sleep(120)
    const en = host.textContent ?? ''
    const errorCount = host.querySelectorAll('.sa-error').length
    root.unmount()
    host.remove()
    t.lang = 'zh'
    return { zh, en, errorCount }
  }
  reasonRuns = { mountRuns }
}
// The gate must be hermetic: it reads the committed fixture in a temp dir, never the operator's ~/.dsh/superagent.
// Silently picking up the operator's live.json is what let a red CI pass a green local gate at 1.0.4 — same command,
// different state, different row counts, different check outcome. DSH_SUPERAGENT_STATE_DIR is an explicit opt-out.
const operatorStateDir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'superagent')
check('the gate runs on its own fixture state unless an operator opts in (hermetic)',
  Boolean(requestedStateDir) || stateDir !== operatorStateDir,
  `stateDir=${stateDir} operatorStateDir=${operatorStateDir}`)
const octoCard = (fixtures.status.sources ?? []).find(source => source.id === 'octo')
const sourcePageReady = (fixtures.status.sources ?? []).length > 0
  && !(octoCard && (octoCard.config?.watchChatIds ?? []).length === 0 && fixtures.status.config?.octo?.tokenConfigured !== true)
const uatReady = Boolean((fixtures.status.repos ?? []).find(repo => repo.id === primaryRepoId)?.uatUrl)
const evalReady = (fixtures.decisions.items ?? []).length > 0
const threadReady = (fixtures.threads.items ?? []).length > 0
const twoReposConfigured = liveRepos.length >= 2
const ebsConfigured = liveRepos.some(repo => repo.id === 'ebs')
const clickByText = (label, selector = 'button') => {
  // A rail button may end with the prototype's `nav-count` ("仓库2"), so an exact label still has to match that prefix.
  const node = [...rootElement.querySelectorAll(selector)]
    .find(el => (el.textContent ?? '').trim().replace(/\d+$/, '') === label)
  if (!node) return undefined
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  return node
}

// §13.4 navigation. The four topbar tabs are the only pages; the old 来源/触发/评估 and Bot/会话 pages are sub-tabs of
// 流水/成员, and the execution queue / Ticket detail are drawers the cockpit owns. These helpers keep the walkthrough
// clicking the UI (not deep-linking) now that those labels are no longer top-level tabs.
const clickByMatch = (pattern, selector = 'button') => {
  const node = [...rootElement.querySelectorAll(selector)].find(el => pattern.test((el.textContent ?? '').trim()))
  if (!node) return undefined
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  return node
}
const tab = label => clickByText(label, '.sa-topbar [role="tab"]')
// 流水/成员 sub-tabs share `.sa-filters`; the cockpit rail also uses `.sa-tabs`, so the scope keeps them apart.
// The flow tabs carry the prototype's counts (`来源 7`), so the label matches as a prefix, not exactly.
const flowTab = label => clickByMatch(new RegExp(`^${label}\\d*$`), '.sa-main .sa-filters [role="tab"]')
// Idempotent: the button toggles the drawer, so a walkthrough that opens it twice must not close it.
const openQueue = () => {
  if (rootElement.querySelector('.sa-queue-drawer')) return
  clickByMatch(/^队列\s*\d+$/, '.sa-head-tools button')
}
const openTicketCard = () => clickByMatch(/演示：正在跑的工单流程/, '.sa-main .sa-ck-ticket')
const queueRow = title => [...rootElement.querySelectorAll('.sa-exec-queue .sa-row-openable')]
  .find(row => (row.textContent ?? '').includes(title))

console.log('STEP checks')
// §13.4: the cockpit replaced the desk. The rail lists the goals, the sheet is the selected goal's projection, and the
// old Execution / 去工单 walkthrough now starts in the header queue drawer.
check('cockpit opens on the goal that needs you',
  text().includes('G-000001') && text().includes('把报表导出的金额列补上合计行'), text().slice(0, 160))
{
  // User data may quote any phrase: the fixture Ticket's title quotes 数据更新于 17:21, and the queue drawer can render
  // it. Assert the page chrome (outside list rows) so a Ticket body can never fake a second status line or a retired label.
  const chrome = rootElement.cloneNode(true)
  chrome.querySelectorAll('.sa-list, .sa-reminders').forEach(node => node.remove())
  const chromeText = chrome.textContent ?? ''
  check('cockpit chrome shows one updated-at and no stale wording',
    (chromeText.match(/数据更新于/g) ?? []).length <= 1 && !/立即轮询|上次检查|待处理/.test(chromeText),
    chromeText.slice(0, 260))
  {
    // The header must tell "the data is old" apart from "the engine is stuck": the status document carries the poll
    // loop's own clock, so a stalled loop shows up even while every read still answers. Mount the status line on its own
    // so the check does not depend on the shell's 30s poll having run again.
    const probeRoot = document.createElement('div')
    document.body.appendChild(probeRoot)
    const probe = ReactDOM.createRoot(probeRoot)
    const mountStatus = async (data, error) => {
      probe.render(React.createElement(Panel.Provider, { value: { t, navigate() {}, notify() {}, back() {},
        openSession() {}, backLabel: '', route: { page: 'cockpit' }, call: async () => ({}) } },
      React.createElement(PanelState.Provider, { value: { data, error, reload: async () => {}, updatedAt: new Date().toISOString(), actions: {} } },
      React.createElement(GlobalStatus))))
      await sleep(120)
      return probeRoot.textContent ?? ''
    }
    const stale = await mountStatus({ ...fixtures.status, config: { ...fixtures.status.config, enabled: true, pollSeconds: 10 },
      engine: { ...fixtures.status.engine, phase: 'idle', lastPollAt: new Date(Date.now() - 45 * 60_000).toISOString() } })
    check('a stalled poll loop says so in the header, not only on Overview (§13.7)',
      /没有轮询/.test(stale) && /45/.test(stale), stale.slice(0, 200))
    const healthy = await mountStatus({ ...fixtures.status, config: { ...fixtures.status.config, enabled: true, pollSeconds: 10 },
      engine: { ...fixtures.status.engine, phase: 'idle', lastPollAt: new Date().toISOString() } })
    check('a healthy poll loop keeps the header quiet', !/没有轮询/.test(healthy), healthy.slice(0, 160))
    const paused = await mountStatus({ ...fixtures.status, paused: true,
      config: { ...fixtures.status.config, enabled: true, pollSeconds: 10, paused: true },
      engine: { ...fixtures.status.engine, phase: 'idle', lastPollAt: new Date(Date.now() - 45 * 60_000).toISOString() } })
    check('a paused engine is not called stalled', !/没有轮询/.test(paused), paused.slice(0, 160))
    // UI-04「来源读取失败或 Host 离线」: with the last read still cached, the header must name the failure and the last
    // trusted clock in the open, not hide it in a title attribute (the rows behind are stale, and stale must look stale).
    const failed = await mountStatus({ ...fixtures.status, config: { ...fixtures.status.config, enabled: true, pollSeconds: 10 },
      engine: { ...fixtures.status.engine, phase: 'idle', lastPollAt: new Date().toISOString() } },
    new Error('fetch failed: connect ECONNREFUSED'))
    check('a failed read says so in the header with the last trusted time and a retry (UI-04)',
      /读取失败/.test(failed) && /最后可信 \d{1,2}:\d{2}/.test(failed) && /刷新状态/.test(failed), failed.slice(0, 220))
    probe.unmount(); probeRoot.remove()
    {
      // 收件箱待签 is the only inbox surface left (the desk page is not in the four tabs), so its count must lead to
      // the item instead of being a dead label.
      const inboxRoot = document.createElement('div')
      document.body.appendChild(inboxRoot)
      const inboxProbe = ReactDOM.createRoot(inboxRoot)
      let navigatedTo
      let calledRoute
      inboxProbe.render(React.createElement(Panel.Provider, { value: { t, navigate(route) { navigatedTo = route }, notify() {}, back() {},
        openSession() {}, backLabel: '', route: { page: 'cockpit' },
        call: async route => { calledRoute = route; return { items: [{ id: 'ibx_test', kind: 'accept', blocking: true,
          refs: { ticketId: 'tkt_inbox_test' } }], counts: { blocking: 1 } } } } },
      React.createElement(PanelState.Provider, { value: { data: { ...fixtures.status, inbox: { blocking: 1, system: 0, unread: 1 } },
        error: null, reload: async () => {}, updatedAt: new Date().toISOString(), actions: {} } },
      React.createElement(GlobalStatus))))
      await sleep(120)
      const button = inboxRoot.querySelector('button.sa-status-link')
      check('the pending inbox count is a button that opens its Ticket',
        Boolean(button) && /需要你 1 件/.test(button?.textContent ?? ''), inboxRoot.textContent ?? '')
      button?.click()
      await sleep(120)
      check('clicking the pending inbox count loads engine/inbox and opens the blocking Ticket',
        calledRoute === 'GET engine/inbox' && navigatedTo?.page === 'cockpit' && navigatedTo?.id === 'tkt_inbox_test',
        JSON.stringify({ calledRoute, navigatedTo }))
      inboxProbe.unmount(); inboxRoot.remove()
    }
  }
  check('cockpit no longer duplicates the executor load block',
    ![...rootElement.querySelectorAll('.sa-main .sa-section-title')].some(node => (node.textContent ?? '').trim() === '执行器'),
    [...rootElement.querySelectorAll('.sa-main .sa-section-title')].map(node => (node.textContent ?? '').trim()).join(','))
  // Page-independent chrome the desk block also pinned: on a phone the overflow menu belongs beside the page title.
  check('the mobile overflow trigger sits beside the page title, not in the action group',
    Boolean(rootElement.querySelector('.sa-head-title .sa-mobile-tools'))
      && !rootElement.querySelector('.sa-head-tools .sa-mobile-tools'), '')
  check('the mobile action group reserves the trigger width (U-01)',
    /\.sa-head-tools \{[^}]*padding-right:\s*calc\(40px \+ var\(--sa-sp-4\)\)/.test(PANEL_CSS),
    PANEL_CSS.match(/\.sa-head-tools \{[^}]*\}/)?.[0] ?? 'no rule')
  // §13.2/设置: the repo edit dialog reuses `.sa-form-grid`, whose fields were still on the prototype grid
  // (label | 248px control) — a four-character label head collapsed to 5.5px and the modal scrolled sideways. The
  // stacked treatment the cockpit field grid got must cover this container too.
  check('the settings form grid stacks its label head like the cockpit field grid',
    /\.sa-form-grid \.sa-field\.sa-field \{[^}]*flex-direction:\s*column/.test(PANEL_CSS)
      && /\.sa-form-grid \.sa-field \.sa-field-head \{[^}]*display:\s*block/.test(PANEL_CSS),
    PANEL_CSS.match(/\.sa-form-grid \.sa-field[^{]*\{[^}]*\}/g)?.join('\n') ?? 'no rule')
}
{
  // 驾驶舱主视图是目标表，详情在右侧抽屉：先点一行把抽屉打开，后面的断言都在抽屉里。
  const savedTitle = goalsState.items[0].projection.title
  const beforeGoals = calls.filter(call => call === 'GET /superagent/api/engine/goals').length
  const beforeStatus = calls.filter(call => call === 'GET /superagent/api/engine/status').length
  goalsState.items[0].projection.title = `${savedTitle}（刷新探针）`
  rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
  await sleep(250)
  check('refresh status immediately refreshes the cockpit goal data as well as the header',
    calls.filter(call => call === 'GET /superagent/api/engine/goals').length > beforeGoals
      && calls.filter(call => call === 'GET /superagent/api/engine/status').length > beforeStatus
      && [...rootElement.querySelectorAll('.sa-ck2-row')].some(row => row.textContent.includes('刷新探针')),
    'goal list was not refreshed')
  goalsState.items[0].projection.title = savedTitle
  rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
  await sleep(250)
  {
    // UI-03「实时与演示」: a poll that really moved the goal announces 状态已更新 (and the sheet names when its rows were
    // read, apart from the last progress). A quiet re-read of the same rows must not look like movement.
    const sheetText = () => [...rootElement.querySelectorAll('.sa-ck-head')].map(node => node.textContent).join(' ')
    const initial = sheetText()
    const savedActivity = goalsState.items[0].projection.lastActivityAt
    goalsState.items[0].projection.lastActivityAt = new Date(Date.now() + 60_000).toISOString()
    rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
    await sleep(300)
    const moved = sheetText()
    check('a changed snapshot says 状态已更新 instead of replaying frames (UI-03)',
      /状态已更新/.test(moved) && !/状态已更新/.test(initial), moved.slice(0, 220))
    check('the goal sheet names when its rows were read, apart from the last progress (UI-03)',
      /读取于 \d{1,2}:\d{2}/.test(moved) && /最后活动/.test(moved), moved.slice(0, 220))
    goalsState.items[0].projection.lastActivityAt = savedActivity
    rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
    await sleep(250)
  }
  {
    // UC-UI03 / AC-UI03-02 + AC-UI03-03: the Host's read-only `stall` flag reaches the goal row and the sheet in both
    // languages; a re-read keeps it, a recovered goal or an old Host without the field clears it, and a ledger read
    // failure does not decide the stall (the client never computes the 24h threshold itself).
    const item = goalsState.items[0]
    const savedStall = item.projection.stall
    const savedProgress = item.projection.progress
    const savedWorkflow = item.workflow
    const savedTitle = item.projection.title
    // The header button's label is bilingual; after switching `t.lang` the DOM still holds the previous language until
    // the next render, so select it by either label instead of the Chinese one baked into the older checks.
    const refreshButton = () => [...rootElement.querySelectorAll('.sa-head-tools button')]
      .find(node => ['刷新状态', 'Refresh status'].includes(node.getAttribute('aria-label') ?? ''))
    const refreshGoals = async () => {
      refreshButton()?.click()
      await sleep(300)
    }
    const rowOf = id => [...rootElement.querySelectorAll('.sa-ck2-row')]
      .find(node => (node.getAttribute('aria-label') ?? '').includes(id))
    const rowStall = () => rowOf('G-000001')?.querySelector('.sa-ck2-state .sa-ck2-stall') ?? null
    const sheetStall = () => rootElement.querySelector('.sa-ck-head .sa-ck-stall')
    const restore = async () => {
      t.lang = 'zh'
      item.projection.title = savedTitle
      if (savedStall === undefined) delete item.projection.stall
      else item.projection.stall = savedStall
      item.projection.progress = savedProgress
      item.workflow = savedWorkflow
      await refreshGoals()
    }
    const ok02 = []
    try {
      // 26 hours since the Host's effective-progress clock: stalled at the fixing phase.
      item.projection.stall = { active: true, stage: 'fixing', since: goalNow - 26 * 3600 }
      await refreshGoals()
      const row = rowOf('G-000001'), rowNode = rowStall(), sheetNode = sheetStall()
      const described = row?.getAttribute('aria-describedby') ?? ''
      const rowOk = Boolean(rowNode) && rowNode.id === described && described !== ''
        && /停滞 26 小时/.test(rowNode.textContent ?? '') && /修复/.test(rowNode.textContent ?? '')
        && Boolean(rowNode.closest('.sa-ck2-state')) && !rowNode.closest('.sa-ck2-when')
      ok02.push(rowOk)
      check('AC-UI03-02 marks the goal row as stalled with its stage and points aria-describedby at it', rowOk,
        `${rowStall()?.textContent ?? 'no stall'} · describedby=${described}`)
      const headText = [...rootElement.querySelectorAll('.sa-ck-head')].map(node => node.textContent).join(' ')
      const sheetOk = Boolean(sheetNode) && /已停滞 26 小时/.test(sheetNode.textContent ?? '')
        && /仍停在「修复」阶段/.test(sheetNode.textContent ?? '')
        && /最后活动/.test(headText) && /读取于 \d{1,2}:\d{2}/.test(headText)
        && !sheetNode.closest('[role="status"]')
      ok02.push(sheetOk)
      check('AC-UI03-02 states the full stall beside 最后活动 in the sheet, outside the status live region', sheetOk,
        `${sheetNode?.textContent ?? 'no stall'} · ${headText.slice(0, 160)}`)
      // A poll that re-reads the same rows must not clear the flag (no stored marker, Host recomputes each read).
      item.projection.title = `${savedTitle}（停滞复读）`
      await refreshGoals()
      const kept = Boolean(rowStall()) && Boolean(sheetStall()) && /停滞 26 小时/.test(rowStall()?.textContent ?? '')
      ok02.push(kept)
      check('AC-UI03-02 keeps the stall visible across a re-read of the same projection', kept,
        rowStall()?.textContent ?? 'stall disappeared on re-read')
      // The same Host projection in English: one dictionary pair, no second source of truth.
      t.lang = 'en'
      item.projection.title = `${savedTitle} · en`
      await refreshGoals()
      const enRow = rowStall()?.textContent ?? '', enSheet = sheetStall()?.textContent ?? ''
      const enOk = /Stalled 26h · Fixing/.test(enRow) && /Stalled for 26h · still in "Fixing"/.test(enSheet)
      ok02.push(enOk)
      check('AC-UI03-02 speaks the stall in English from the same Host projection', enOk, `${enRow} · ${enSheet}`)
    } finally {
      await restore()
    }
    const ok03 = []
    // An older Host never sent `stall`: the client must read「not stalled」, not infer one.
    delete item.projection.stall
    await refreshGoals()
    const oldHostOk = !rowStall() && !sheetStall() && !rowOf('G-000001')?.hasAttribute('aria-describedby')
    ok03.push(oldHostOk)
    check('AC-UI03-03 shows no stall for an old Host without the field, and does not crash', oldHostOk,
      `${rowStall()?.textContent ?? 'row clear'} · ${sheetStall()?.textContent ?? 'sheet clear'}`)
    // Host says recovered (`active=false`) even though `since` is 30h old: the threshold is the Host's, not the client's.
    item.projection.stall = { active: false, stage: '', since: goalNow - 30 * 3600 }
    await refreshGoals()
    const recoveredOk = !rowStall() && !sheetStall()
    ok03.push(recoveredOk)
    check('AC-UI03-03 clears the stall when the Host reports recovery, without re-deriving 24h in the browser', recoveredOk,
      rowStall()?.textContent ?? 'stall still shown after recovery')
    // A ledger read failure is independent of the stall clock: the stall text stays while the read problem is visible.
    item.projection.stall = { active: true, stage: 'testing', since: goalNow - 27 * 3600 }
    item.projection.progress = { ...savedProgress, readProblem: '工作流台账缺失' }
    item.workflow = { status: 'blocked', outcome: 'blocked', readProblem: '工作流台账缺失' }
    await refreshGoals()
    const independentOk = Boolean(rowStall()) && Boolean(sheetStall())
      && /停滞 27 小时/.test(rowStall()?.textContent ?? '') && /测试/.test(rowStall()?.textContent ?? '')
      && /工作流台账缺失/.test(rootElement.textContent ?? '')
    ok03.push(independentOk)
    check('AC-UI03-03 keeps a stall separate from a workflow ledger read failure', independentOk,
      `${rowStall()?.textContent ?? 'no stall'} · readProblem=${/工作流台账缺失/.test(rootElement.textContent ?? '')}`)
    // One row, one sentence: a re-read does not stack stale markers.
    await refreshGoals()
    const singleOk = rootElement.querySelectorAll('.sa-ck2-stall').length === 1
    ok03.push(singleOk)
    check('AC-UI03-03 does not accumulate old stall markers on re-read', singleOk,
      `${rootElement.querySelectorAll('.sa-ck2-stall').length} row stall markers`)
    await restore()
    if (ok02.every(Boolean)) console.log('PASS AC-UI03-02')
    if (ok03.every(Boolean)) console.log('PASS AC-UI03-03')
  }
  {
    // UI-01/UI-02「需要你」工作台：待办项按目标分组列在目标表上方，点开直达对应目标并把焦点移到待办所在行。
    const board = rootElement.querySelector('.sa-needs')
    const boardText = board?.textContent ?? ''
    check('the needs board lists concrete goal and Ticket items grouped by goal (UI-01/UI-02)',
      /需要你处理/.test(boardText) && /人工 AC 待确认/.test(boardText) && /财务同事核对合计行/.test(boardText)
        && /规格缺失/.test(boardText) && /仓库里没有可解析的 AC 表/.test(boardText)
        && /G-000001/.test(boardText) && /G-000003/.test(boardText)
        && /阻断目标推进\/交付/.test(boardText) && /ac_manual_1/.test(boardText),
      boardText.slice(0, 240))
    check('AC-ATTENTION-PRIORITY-03 needs board explains ordering, impact and waiting, and falls back for old projections',
      /排序：置顶 → 阻塞影响 → 等待时长 → 稳定 id/.test(board?.querySelector('.sa-needs-basis')?.textContent ?? '')
        && /阻断目标推进\/交付/.test(boardText) && /阻断工单/.test(boardText)
        && (board?.querySelectorAll('.sa-needs-impact').length ?? 0) > 0,
      board?.querySelector('.sa-needs-basis')?.textContent ?? 'no sort basis')
    check('AC-ATTENTION-PRIORITY-03 pin control is a sibling with aria-pressed and no nested interactive controls',
      board?.querySelectorAll('.sa-needs-item button, .sa-needs-item a').length === 0
        && Boolean(board?.querySelector('.sa-needs-pin[aria-pressed="false"]'))
        && board.querySelector('.sa-needs-pin')?.parentElement?.classList.contains('sa-needs-row')
        && board.querySelector('.sa-needs-pin')?.parentElement === board.querySelector('.sa-needs-item')?.parentElement,
      `${board?.querySelectorAll('.sa-needs-pin').length ?? 0} pin buttons`)
    const beforePin = [...(board?.querySelectorAll('.sa-needs-item-title') ?? [])].map(node => node.textContent)
    const pinTargetRow = [...(board?.querySelectorAll('.sa-needs-row') ?? [])]
      .find(row => /规格缺失/.test(row.textContent ?? ''))
    const pinTargetTitle = pinTargetRow?.querySelector('.sa-needs-item-title')?.textContent ?? ''
    pinTargetRow?.querySelector('.sa-needs-pin')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(350)
    const pinnedButton = board?.querySelector('.sa-needs-pin[aria-pressed="true"]')
    const afterPin = [...(board?.querySelectorAll('.sa-needs-item-title') ?? [])].map(node => node.textContent)
    check('AC-ATTENTION-PRIORITY-01 pin uses a stable key, persists through Host API and reorders immediately',
      /^(attention:G-\d{6}:|inbox:)/.test(String(lastAttentionPinBody?.key ?? '')) && lastAttentionPinBody?.pinned === true
        && Boolean(pinnedButton) && Boolean(pinnedButton?.closest('[data-pinned="true"]'))
        && afterPin[0] === pinTargetTitle && beforePin[0] !== afterPin[0]
        && board?.querySelector('.sa-needs-pinned-tag')?.textContent === '已置顶',
      `key=${lastAttentionPinBody?.key} first=${afterPin[0]}`)
    const enLocal = key => { const previous = t.lang; t.lang = 'en'; const value = t(key); t.lang = previous; return value }
    check('AC-ATTENTION-PRIORITY-03 needs board copy has English variants and unknown keys fall back',
      enLocal('ck.needs.sortBasis') === 'Sort: pinned → blocking impact → waiting time → stable id'
        && enLocal('ck.reminders.readonlyNote') === 'Reading or closing does not authorize any decision; handle each one through its original path.'
        && enLocal('ck.needs.unpin') === 'Unpin' && enLocal('ck.needs.impact.0') === 'Blocks goal progress/delivery',
      enLocal('ck.needs.sortBasis'))
    const reminder = board?.querySelector('.sa-reminder')
    const remindersBox = board?.querySelector('.sa-reminders')
    const reminderText = reminder?.textContent ?? ''
    check('AC-ATTENTION-PRIORITY-02 merged reminder lists each decision with status, original path and read-only note',
      /合并提醒/.test(reminderText) && /已读或关闭不授权决定/.test(remindersBox?.textContent ?? '')
        && reminder?.querySelectorAll('.sa-reminder-decision').length === 2
        && /决定甲：接单/.test(reminderText) && /决定乙：接单/.test(reminderText)
        && reminder.querySelectorAll('.sa-reminder-status').length === 2
        && [...reminder.querySelectorAll('.sa-reminder-status')].every(node => node.textContent === '待处理')
        && [...reminder.querySelectorAll('.sa-reminder-open')].every(node => node.textContent === '打开原路径')
        && reminder.querySelectorAll('.sa-reminder-open').length === 2,
      reminderText.slice(0, 200))
    const reminderButtons = [...(reminder?.querySelectorAll('.sa-reminder-actions button') ?? [])]
    reminderButtons.find(node => /标为已读/.test(node.textContent ?? ''))?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(300)
    check('AC-ATTENTION-PRIORITY-02 marking a reminder read only changes reminder state',
      lastReminderAction?.id === 'ntf_render_reminder' && lastReminderAction?.action === 'read'
        && [...(board?.querySelectorAll('.sa-reminder-actions button') ?? [])].some(node => node.disabled && /已读/.test(node.textContent ?? '')),
      `action=${lastReminderAction?.action}`)
    ;[...(board?.querySelectorAll('.sa-reminder-actions button') ?? [])]
      .find(node => /关闭提醒/.test(node.textContent ?? ''))?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(300)
    check('AC-ATTENTION-PRIORITY-02 closing a reminder removes only the reminder view',
      lastReminderAction?.action === 'close' && board?.querySelector('.sa-reminder') === null,
      `action=${lastReminderAction?.action}`)
    const manualItem = [...(board?.querySelectorAll('.sa-needs-item') ?? [])]
      .find(node => /财务同事核对合计行/.test(node.textContent ?? ''))
    manualItem?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(300)
    const manualRow = rootElement.querySelector('[data-attention-id="ac:ac_manual_1"]')
    check('opening a manual AC attention item selects the goal and focuses its AC row (UI-01)',
      rootElement.querySelector('.sa-ck2-shell')?.dataset.workspace === 'true'
        && Boolean(manualRow) && manualRow.contains(document.activeElement),
      `workspace=${rootElement.querySelector('.sa-ck2-shell')?.dataset.workspace} focused=${document.activeElement?.className ?? 'none'}`)
  }
  const goalRow = [...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000001/.test(node.getAttribute('aria-label') ?? ''))
  goalRow?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  check('UI-01 needs-you goals open first from the Host projection',
    rootElement.querySelector('.sa-ck2-chip[data-filter="needs"]')?.getAttribute('aria-selected') === 'true')
  rootElement.querySelector('.sa-ck2-chip[data-filter="all"]')?.click()
  await sleep(100)
  check('UI-02 selected goals have a wide workspace and explicit return',
    rootElement.querySelector('.sa-ck2-shell')?.dataset.workspace === 'true'
      && /全部目标/.test(rootElement.querySelector('.sa-goal-workspace-nav')?.textContent ?? ''))
  const table = rootElement.querySelector('.sa-ck2')
  const rows = [...(table?.querySelectorAll('.sa-ck2-row') ?? [])]
  const chips = [...(table?.querySelectorAll('.sa-ck2-chip') ?? [])]
  const chipText = node => (node.textContent ?? '').replace(/\s+/g, '')
  check('the cockpit table keeps the three group filters and puts 全部 in the bar (§13.9)',
    (table?.querySelector('.sa-ck2-bar-title')?.textContent ?? '').trim() === '目标'
      && rows.length === 5
      && chips.map(node => `${node.dataset.filter}:${chipText(node)}`).join('|') === 'all:全部5|active:进行中3|needs:需要你2|stopped:已停止1'
      && chips.find(node => node.dataset.filter === 'all')?.getAttribute('aria-selected') === 'true',
    `${rows.length} rows · ${chips.map(node => chipText(node)).join('|')}`)
  check('goals are listed newest-created first, whatever order the Host returns them in',
    rows.map(row => (row.textContent ?? '').match(/G-\d{6}/)?.[0]).join(',') === 'G-000001,G-000002,G-000003,G-000004,G-000005',
    rows.map(row => row.textContent.slice(0, 24)).join(' | '))
  // The host sidebar can leave less than a prototype-width page. A tall goal list once flex-shrank the filter row to
  // zero height; the responsive layout must keep the filters visible and let the list itself scroll.
  check('the cockpit table adapts inside the host sidebar',
    /\.sa-ck2-shell \{ display: flex;/.test(PANEL_CSS)
      && /\.sa-ck2 \{[^}]*container: sa-goals \/ inline-size;/.test(PANEL_CSS)
      && /@container sa-goals \(max-width: 980px\) \{[\s\S]*?\.sa-ck2-owner, \.sa-ck2-when,/.test(PANEL_CSS)
      && /@container sa-goals \(max-width: 560px\) \{[\s\S]*?\.sa-ck2-ticket, \.sa-ck2-todo,/.test(PANEL_CSS)
      && /@container \(max-width: 720px\) \{[\s\S]*?\.sa-ck2-shell \{ flex-direction: column; \}/.test(PANEL_CSS),
    'narrow hides owner/when columns; the drawer stacks under the table')
  check('an open goal workspace scrolls the goal list and the sheet separately, not the page',
    rootElement.querySelector('.sa-scroll')?.classList.contains('sa-scroll-workspace')
      && /\.sa-scroll\.sa-scroll-workspace \{[^}]*display: flex; flex-direction: column; overflow: hidden;/.test(PANEL_CSS)
      && /\.sa-scroll\.sa-scroll-workspace > \.sa-main \{[^}]*min-height: 0; overflow: hidden;/.test(PANEL_CSS)
      && /\.sa-ck2-shell\[data-workspace='true'\] \.sa-ck2-grid \{[^}]*overflow-y: auto;/.test(PANEL_CSS)
      && /\.sa-ck2-shell\[data-workspace='true'\] \.sa-ck2-drawer-body \{[^}]*overflow-y: auto;/.test(PANEL_CSS)
      && !rootElement.querySelector('.sa-ck2-drawer-body .sa-goal-workspace-nav')
      && !rootElement.querySelector('.sa-ck-head-actions button[aria-label="关闭"]'),
    'workspace still shares the page scroller or keeps the return/close controls inside the sheet')
  check('all four pages share the same compact topbar rule',
    rootElement.querySelector('.sa-page-cockpit .sa-topbar') !== null
      && /\.sa-topbar \{[^}]*gap: var\(--sa-sp-8\); padding-top: var\(--sa-sp-16\)/.test(PANEL_CSS)
      && !/\.sa-page-cockpit \.sa-topbar \{/.test(PANEL_CSS),
    rootElement.querySelector('.sa-page')?.className ?? 'no page class')
  // The two stylesheets are both active in the panel. Layout lengths are on the 4px grid; border strokes, optical
  // offsets and the accessibility-only sr-only margin are deliberately outside this layout check.
  const scaleCss = [PANEL_CSS.replace(/\.sa-sr-only\s*\{[^}]*\}/, ''), PROTOTYPE_CSS]
  const layoutProps = new Set(['gap', 'row-gap', 'column-gap', 'padding', 'padding-top', 'padding-right',
    'padding-bottom', 'padding-left', 'padding-inline', 'margin', 'margin-top', 'margin-right',
    'margin-bottom', 'margin-left', 'margin-inline', 'border-radius'])
  const offGrid = scaleCss.flatMap(css => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([\w-]+)\s*:\s*([^;{}]+)/g)]
    .flatMap(([, property, value]) => layoutProps.has(property)
      ? [...value.matchAll(/(?<![\w.-])(-?\d+(?:\.\d+)?)px\b/g)]
        .filter(([, number]) => Number(number) !== 0 && Math.abs(Number(number)) !== 999 && Number(number) % 4 !== 0)
        .map(([, number]) => `${property}:${number}px`)
      : []))
  check('panel and prototype use the shared 4px layout grid', offGrid.length === 0, offGrid.join(', '))
  check('same-kind controls use the 16/24/32/40 size scale',
    ['16', '24', '32', '40'].every(size => PANEL_CSS.includes(`--sa-size-${size}: ${size}px`))
      && /\.sa-icon-btn \{[^}]*width: var\(--sa-size-32\); height: var\(--sa-size-32\)/.test(PANEL_CSS)
      && /\.sa-bot-avatar \{[^}]*width: var\(--sa-size-24\); height: var\(--sa-size-24\)/.test(PANEL_CSS)
      && /\.sa-ck-condition \{[^}]*grid-template-columns: var\(--sa-size-24\)/.test(PANEL_CSS),
    'icon buttons 32px, list avatars 24px, condition icon column 24px')
  check('nested rounded controls derive their radius from outer radius minus inset',
    /\.sa-menu-pop \{[^}]*--sa-r-inset: max\(0px, calc\(var\(--sa-r-outer\) - var\(--sa-inset\)\)\)/.test(PANEL_CSS)
      && /\.sa-menu-item \{[^}]*border-radius: var\(--sa-r-inset\)/.test(PANEL_CSS)
      && /\.sa-proto \.spec-step\s*\{[^}]*border-radius:max\(0px, calc\(var\(--outer-radius\) - var\(--inset\)\)\)/.test(PROTOTYPE_CSS),
    'menu and spec step nested radii')
  check('the selected row marks the goal, its round, mode, repo and AC ratio',
    Boolean(goalRow) && goalRow.getAttribute('aria-current') === 'true'
      && /G-000001/.test(goalRow.textContent ?? '') && /持续修复/.test(goalRow.textContent ?? '')
      && /第 2 \/ 5 轮/.test(goalRow.textContent ?? '') && (goalRow.textContent ?? '').includes(primaryRepoId)
      && /24\/29/.test(goalRow.textContent ?? ''),
    goalRow?.textContent?.slice(0, 160) ?? 'no selected row')
  check('the table ends with the entry hint',
    /主入口在群里/.test(table?.querySelector('.sa-ck2-note')?.textContent ?? ''),
    (table?.querySelector('.sa-ck2-note')?.textContent ?? 'no note').slice(0, 40))
  check('the row carries the AC ratio bar',
    goalRow?.querySelector('.sa-ck2-ac-track > i')?.style?.width === '83%',
    goalRow?.querySelector('.sa-ck2-ac-track > i')?.style?.width ?? 'no bar')
  const main = rootElement.querySelector('.sa-ck-main')
  const mainText = main?.textContent ?? ''
  check('the sheet names the goal, its round and its scope',
    /G-000001/.test(mainText) && /第 2 \/ 5 轮/.test(mainText) && /本轮 1 单/.test(mainText)
      && mainText.includes('UC-100') && mainText.includes('UC-101'), mainText.slice(0, 240))
  check('the needs-you reason and the next action travel with the sheet',
    /需要你/.test(mainText) && mainText.includes('人工 AC 待确认') && mainText.includes('等待 #91 部署完成，再复验关联 AC'),
    mainText.slice(0, 320))
  const actionCard = main?.querySelector('.sa-ck-action-card[data-tone="warning"]')
  const headActions = [...(main?.querySelectorAll('.sa-ck-head-actions button') ?? [])]
    .map(node => (node.textContent ?? '').trim()).filter(Boolean)
  check('the needs-you action card states the reason with direct jump and keeps only goal-level head actions',
    /需要你处理/.test(actionCard?.textContent ?? '') && /前往处理/.test(actionCard?.textContent ?? '')
      && headActions.includes('补充意见')
      && headActions.includes('叫停') && headActions.length <= 3 && !headActions.includes('改范围')
      && !headActions.includes('去验收'), headActions.join('|'))
  // AC-FIX-LAYOUT-01: 标题独占整行，三个操作按钮另起一行；长标题不再被按钮挤压，按钮允许换行。
  const titleRow = main?.querySelector('.sa-ck-title-row')
  const goalTitle = titleRow?.querySelector('.sa-ck-title')
  const titleActions = titleRow?.querySelector('.sa-ck-head-actions')
  const titleText = (goalTitle?.textContent ?? '').trim()
  check('the goal title owns its row and the three actions sit on their own row (AC-FIX-LAYOUT-01)',
    Boolean(titleRow) && Boolean(goalTitle) && Boolean(titleActions)
      && titleRow.children[0] === goalTitle && titleRow.children[1] === titleActions
      && titleText.length >= 10
      && /补充意见/.test(titleActions?.textContent ?? '') && /叫停/.test(titleActions?.textContent ?? '')
      && /\.sa-ck-title-row\s*\{[^}]*flex-direction:\s*column/.test(PANEL_CSS)
      && /\.sa-proto\s+\.sa-ck-title-row\s+\.sa-ck-title\s*\{[^}]*flex:\s*0\s+0\s+auto/.test(PANEL_CSS)
      && /\.sa-ck-head-actions\s*\{[^}]*flex-wrap:\s*wrap/.test(PANEL_CSS),
    `${titleText.slice(0, 60)} | ${titleActions?.textContent?.trim() ?? 'no actions'}`)
  const lanes = [...(main?.querySelectorAll('.sa-ck-lane') ?? [])]
  const currentLane = main?.querySelector('.sa-ck-lane[data-current="true"]')
  check('the phase lanes mark exactly the current phase',
    lanes.length === 6 && /^03\s*修复\s*1$/.test((currentLane?.querySelector('.sa-ck-lane-head')?.textContent ?? '').trim().replace(/\s+/g, ' '))
      && /当前阶段：修复/.test(main?.querySelector('.sa-ck-lane-hint')?.textContent ?? ''),
    `${lanes.length} lanes · ${currentLane?.querySelector('.sa-ck-lane-head')?.textContent?.trim() ?? 'none'}`)
  // A Ticket already merged belongs to 部署 while the goal is still 修复: hiding it in the current lane made it invisible.
  const deployLane = lanes.find(lane => /^04/.test((lane.querySelector('.sa-ck-lane-no')?.textContent ?? '').trim()))
  check('each Ticket sits in the lane its own status points at, not the goal phase',
    /已合并等待部署/.test(deployLane?.textContent ?? '') && /^04\s*部署\s*1$/.test((deployLane?.querySelector('.sa-ck-lane-head')?.textContent ?? '').trim().replace(/\s+/g, ' '))
      && !/已合并等待部署/.test(currentLane?.textContent ?? ''), deployLane?.textContent?.slice(0, 160) ?? 'no deploy lane')
  check('UI-02 member order does not invent a directed handoff', !main?.querySelector('.sa-ck-collab .connector'))
  const boardHead = main?.querySelector('.sa-ck-board-head')
  check('the board reads as the prototype: title, phase count, activity count',
    /状态泳道/.test(boardHead?.textContent ?? '') && /按阶段 · 2 条/.test(boardHead?.textContent ?? '')
      && /动态 2/.test(boardHead?.textContent ?? ''), boardHead?.textContent?.trim() ?? 'no board head')
  // §13.4: the prototype board switches between 按阶段 and 按成员; member mode groups the same tickets by owner.
  const memberToggle = [...(boardHead?.querySelectorAll('button') ?? [])].find(node => (node.textContent ?? '').trim() === '按成员')
  check('the board offers the member grouping', Boolean(memberToggle), boardHead?.textContent?.trim() ?? '')
  memberToggle?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  // Member mode is the prototype's bot lanes (label column + track), not the phase lanes regrouped.
  const memberLanes = [...(main?.querySelectorAll('.bot-lanes .bot-lane') ?? [])]
  const memberHead = memberLanes[0]?.querySelector('.bot-lane-label')?.textContent?.trim().replace(/\s+/g, ' ') ?? ''
  const claudeLane = memberLanes.find(lane => /claude/.test(lane.querySelector('.bot-name')?.textContent ?? ''))
  check('member grouping lists who is holding what',
    memberLanes.length === 2 && Boolean(claudeLane?.querySelector('.sa-ck-ticket'))
      && /claude/.test(claudeLane?.querySelector('.bot-name')?.textContent ?? '')
      && Boolean(claudeLane?.querySelector('.bot-lane-track'))
      && /按成员 · 2 人/.test(boardHead?.textContent ?? ''), `${memberLanes.length} lanes · ${memberHead}`)
  const phaseToggle = [...(boardHead?.querySelectorAll('button') ?? [])].find(node => (node.textContent ?? '').trim() === '按阶段')
  phaseToggle?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const types = [...(main?.querySelectorAll('.sa-ck-type') ?? [])]
  const typeText = types.map(node => (node.textContent ?? '').replace(/\s+/g, '')).join(' ')
  check('acceptance evidence splits into the four contract types',
    types.length === 4 && /单测10\/10/.test(typeText) && /契约5\/5/.test(typeText)
      && /UAT9\/12/.test(typeText) && /人工0\/2/.test(typeText), typeText)
  const uatSeg = main?.querySelector('.sa-ck-evidence-bar .sa-ck-seg[data-type="uat"]')
  const unitSeg = main?.querySelector('.sa-ck-evidence-bar .sa-ck-seg[data-type="unit"]')
  check('the evidence bar fills each type to its own ratio and marks a finished type done',
    unitSeg?.querySelector('.sa-ck-seg-fill')?.style?.width === '100%'
      && unitSeg?.querySelector('.sa-ck-seg-fill')?.getAttribute('data-done') === 'true'
      && uatSeg?.querySelector('.sa-ck-seg-fill')?.style?.width === '75%'
      && uatSeg?.querySelector('.sa-ck-seg-fill')?.getAttribute('data-done') !== 'true',
    `unit=${unitSeg?.querySelector('.sa-ck-seg-fill')?.style?.width} uat=${uatSeg?.querySelector('.sa-ck-seg-fill')?.style?.width}`)
  const manual = main?.querySelector('.sa-ck-manual')
  const manualRow = manual?.querySelector('.sa-ck-manual-row')
  check('manual ACs are their own queue, not a fifth evidence type',
    /待人工确认/.test(manual?.textContent ?? '') && manual?.querySelector('.sa-count')?.textContent === '1'
      && Boolean(manualRow) && /ac_manual_1/.test(manualRow.textContent ?? '')
      && /财务同事核对合计行/.test(manualRow.textContent ?? '')
      && [...(manualRow?.querySelectorAll('button') ?? [])].map(node => (node.textContent ?? '').trim()).join('|') === '通过|未达成|请求补证',
    manual?.textContent?.slice(0, 160) ?? 'no manual block')
  const manualPass = [...(manualRow?.querySelectorAll('button') ?? [])].find(node => (node.textContent ?? '').trim() === '通过')
  // The top bar's「需要你处理 N 件」reads engine/status, which has its own 30s poll: a goal action must refresh it too,
  // or the panel argues with itself for half a minute after a verdict lands.
  const statusCallsBefore = calls.filter(entry => entry.includes('/engine/status')).length
  manualPass?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(500)
  // §13.3: the verdict waits for what was checked — the card opens before anything is posted.
  const verdictCard = rootElement.querySelector('.sa-modal')
  // The dialog is rendered where its trigger lives; from the shell that is outside every page subtree, and the prototype
  // rules only reach nodes under `sa-proto`. The dialog therefore carries the scope itself.
  check('a dialog carries the prototype scope wherever it is rendered',
    Boolean(document.querySelector('.sa-modal-root.sa-proto')), 'dialog root without sa-proto')
  check('a manual verdict opens a card that asks what was checked',
    Boolean(verdictCard) && /人工 AC 确认/.test(verdictCard.textContent ?? '')
      && /ac_manual_1/.test(verdictCard.textContent ?? '') && /通过/.test(verdictCard.textContent ?? ''),
    (verdictCard?.textContent ?? '').slice(0, 160))
  const note = verdictCard?.querySelector('textarea')
  const noteKey = note ? Object.keys(note).find(name => name.startsWith('__reactProps')) : undefined
  noteKey ? note[noteKey].onChange({ target: { value: 'UAT 导出合计行与页面一致' } }) : undefined
  await sleep(150)
  const recordVerdict = [...(rootElement.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '记下并确认')
  check('UI-01 requires evidence and explicit candidate acknowledgement', recordVerdict?.disabled === true)
  rootElement.querySelector('.sa-ac-review input[type="checkbox"]')?.click()
  await sleep(100)
  rejectNextGoalAction = { action: 'ac.confirm', status: 409 }
  rootElement.querySelector('.sa-ac-review .sa-btn-primary')?.click()
  await sleep(250)
  check('UI-04 rejected AC keeps the reason and review context',
    rootElement.querySelector('.sa-ac-review textarea')?.value === 'UAT 导出合计行与页面一致'
      && /当前版本已变/.test(rootElement.querySelector('.sa-ac-review')?.textContent ?? ''))
  rejectNextGoalAction = { action: 'ac.confirm', status: 503 }
  rootElement.querySelector('.sa-ac-review .sa-btn-primary')?.click()
  await sleep(250)
  const uncertainRequest = lastGoalAction?.payload?.requestId
  check('UI-04 lost response retains input and blocks a blind second submission',
    /提交结果待核对/.test(rootElement.querySelector('.sa-ac-review')?.textContent ?? '')
      && rootElement.querySelector('.sa-ac-review .sa-btn-primary')?.disabled === true
      && rootElement.querySelector('.sa-ac-review textarea')?.value === 'UAT 导出合计行与页面一致')
  ;[...rootElement.querySelectorAll('.sa-ac-review button')].find(node => node.textContent === '核对服务端回执')?.click()
  await sleep(350)
  check('UI-01 reads the durable receipt after a lost response without posting another decision',
    /verification-ui-receipt/.test(rootElement.querySelector('.sa-ac-review')?.textContent ?? '')
      && /local-operator/.test(rootElement.querySelector('.sa-ac-review')?.textContent ?? '')
      && lastGoalAction?.payload?.requestId === uncertainRequest)

  check('a manual verdict posts ac.confirm for that AC with the evidence',
    lastGoalAction?.action === 'ac.confirm' && lastGoalAction?.payload?.acId === 'ac_manual_1'
      && lastGoalAction?.payload?.result === 'passed'
      && lastGoalAction?.payload?.evidence === 'UAT 导出合计行与页面一致'
      && lastGoalAction?.payload?.expectedRevision === 2 && lastGoalAction?.payload?.expectedTarget === 'abc1234'
      && Boolean(lastGoalAction?.payload?.requestId), JSON.stringify(lastGoalAction))
  check('a goal action refetches the status the top bar counts from',
    calls.filter(entry => entry.includes('/engine/status')).length > statusCallsBefore,
    `${statusCallsBefore} status reads before the verdict`)
  rootElement.querySelector('.sa-ac-review .sa-modal-close')?.click()
  await sleep(100)
  // UC-UI-AC-EVIDENCE-03: the human-confirmable AC row offers a confirm-style evidence request, not a verdict.
  const evidenceButtonNow = () => [...(main?.querySelectorAll('.sa-ck-manual button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '请求补证')
  check('UC-UI-AC-EVIDENCE-03 人工 AC 行提供请求补证入口', Boolean(evidenceButtonNow()))
  evidenceButtonNow()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(150)
  const evidenceCard = rootElement.querySelector('.sa-ac-review')
  const evidenceSubmit = () => [...(rootElement.querySelectorAll('.sa-ac-review button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '提交补证请求')
  check('请求补证弹窗要求必填说明且空说明时不可提交',
    Boolean(evidenceCard) && /请求补证/.test(evidenceCard.textContent ?? '')
      && /只记录补证请求/.test(evidenceCard.textContent ?? '')
      && /财务同事核对合计行/.test(evidenceCard.textContent ?? '')
      && Boolean(evidenceCard.querySelector('textarea[name="ac-evidence-request"]'))
      && evidenceSubmit()?.disabled === true,
    (evidenceCard?.textContent ?? '').slice(0, 180))
  ;[...(rootElement.querySelectorAll('.sa-ac-review button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '取消')?.click()
  await sleep(100)
  check('取消请求补证不发动作', !rootElement.querySelector('.sa-ac-review'))
  evidenceButtonNow()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(150)
  const evNote = rootElement.querySelector('.sa-ac-review textarea[name="ac-evidence-request"]')
  const evNoteKey = evNote ? Object.keys(evNote).find(name => name.startsWith('__reactProps')) : undefined
  evNoteKey ? evNote[evNoteKey].onChange({ target: { value: '请补 UAT 导出的合计行截图和日期' } }) : undefined
  await sleep(120)
  check('填写补证说明后提交按钮可用', evidenceSubmit()?.disabled === false)
  rejectNextGoalAction = { action: 'ac.request-evidence', status: 409 }
  evidenceSubmit()?.click()
  await sleep(250)
  const evidenceRequestId = lastGoalAction?.action === 'ac.request-evidence' ? lastGoalAction?.payload?.requestId : undefined
  check('补证请求被拒保留说明与 requestId 并显示错误',
    lastGoalAction?.action === 'ac.request-evidence'
      && rootElement.querySelector('textarea[name="ac-evidence-request"]')?.value === '请补 UAT 导出的合计行截图和日期'
      && /回归：当前版本已变/.test(rootElement.querySelector('.sa-ac-review')?.textContent ?? '')
      && typeof evidenceRequestId === 'string' && evidenceRequestId.length > 0)
  evidenceSubmit()?.click()
  await sleep(400)
  check('补证请求携带 AC/修订/被测版本/说明且不提交 actor',
    lastGoalAction?.action === 'ac.request-evidence'
      && lastGoalAction?.payload?.acId === 'ac_manual_1'
      && lastGoalAction?.payload?.note === '请补 UAT 导出的合计行截图和日期'
      && lastGoalAction?.payload?.expectedRevision === 2
      && lastGoalAction?.payload?.expectedTarget === 'abc1234'
      && lastGoalAction?.payload?.requestId === evidenceRequestId
      && !('actor' in (lastGoalAction?.payload ?? {})), JSON.stringify(lastGoalAction))
  const receiptText = rootElement.querySelector('.sa-ac-review')?.textContent ?? ''
  check('补证成功显示回执（记录/AC/说明/操作者/版本/时间）',
    /补证请求已记录/.test(receiptText) && /evr_/.test(receiptText)
      && /请补 UAT 导出的合计行截图和日期/.test(receiptText)
      && /local-operator/.test(receiptText) && /abc1234 · r2/.test(receiptText),
    receiptText.slice(0, 220))
  rootElement.querySelector('.sa-ac-review .sa-modal-close')?.click()
  await sleep(350)
  const wf = main?.querySelector('.sa-ck-wf')
  check('M1 验证台账 shows per-AC state, the stale record and the accepted exception without claiming all passed',
    /验证台账/.test(wf?.textContent ?? '') && /带例外验收/.test(wf?.textContent ?? '')
      && /abc1234 · 修订 2/.test(wf?.textContent ?? '') && /记录已过期/.test(wf?.textContent ?? '')
      && /例外/.test(wf?.textContent ?? '') && !/全部通过/.test(wf?.textContent ?? ''),
    (wf?.textContent ?? 'no workflow block').slice(0, 220))
  check('UC-UI-AC-EVIDENCE-02 工作流 AC 行展示最近一次补证请求',
    /最近补证请求/.test(wf?.textContent ?? '')
      && /请补 UAT 导出的合计行截图和日期/.test(wf?.textContent ?? '')
      && /操作者：local-operator/.test(wf?.textContent ?? ''),
    (wf?.textContent ?? 'no workflow block').slice(0, 420))
  check('UC-STALE-DECISION 工作区展示失效摘要与只读迟到归档（已失效/未生效，不显示为通过或删除）',
    /版本变化：旧输入已失效/.test(wf?.textContent ?? '')
      && /已失效（仅可审计）/.test(wf?.textContent ?? '')
      && /无需逐项处理/.test(wf?.textContent ?? '')
      && !/请在待办中重新确认/.test(wf?.textContent ?? '')
      && /迟到归档（已归档，未生效）/.test(wf?.textContent ?? '')
      && /已归档（未生效）/.test(wf?.textContent ?? '')
      && Boolean(wf?.querySelector('[data-stale-archived="true"]'))
      && /old0001/.test(wf?.querySelector('[data-field="stale-archive"]')?.textContent ?? '')
      && !/已通过/.test(wf?.querySelector('[data-field="stale-archive"]')?.textContent ?? ''),
    (wf?.querySelector('[data-field="stale-archive"]')?.textContent ?? 'no archive').slice(0, 260))
  check('a node waiting on the environment renders its reason text, not the lastError object',
    /读不到 GitHub token/.test(wf?.textContent ?? '') && !/\[object Object\]/.test(wf?.textContent ?? ''),
    (wf?.textContent ?? '').slice(0, 260))
  ;[...rootElement.querySelectorAll('.sa-ck-wf button')].find(node => node.textContent === '确认候选版本')?.click()
  await sleep(100)
  const targetInput = rootElement.querySelector('.sa-modal input')
  const targetProps = targetInput && Object.keys(targetInput).find(name => name.startsWith('__reactProps'))
  if (targetProps) targetInput[targetProps].onChange({ target: { value: 'candidate-next' } })
  await sleep(100)
  rejectNextGoalAction = { action: 'workflow.confirm', status: 409 }
  ;[...rootElement.querySelectorAll('.sa-modal button')].find(node => node.textContent === '确认')?.click()
  await sleep(250)
  check('a refused target confirmation keeps its dialog and typed candidate',
    rootElement.querySelector('.sa-modal input')?.value === 'candidate-next', 'confirmation must remain editable after 409')
  ;[...rootElement.querySelectorAll('.sa-modal button')].find(node => node.textContent === '确认')?.click()
  await sleep(250)
  check('a successful target confirmation closes the dialog', !rootElement.querySelector('.sa-modal'), 'dialog still open')
  check('target confirmation submits the revision and previous candidate captured when the dialog opened',
    lastGoalAction?.action === 'workflow.confirm' && lastGoalAction?.payload?.expectedRevision === 2
      && lastGoalAction?.payload?.expectedTarget === 'abc1234'
      && typeof lastGoalAction?.payload?.requestId === 'string' && lastGoalAction.payload.requestId.length > 8,
    JSON.stringify(lastGoalAction))
  check('T07 发现台账 shows stable ids, categories and states; only the non-code finding offers a manual resolution',
    /收敛发现/.test(wf?.textContent ?? '') && /fnd_env1/.test(wf?.textContent ?? '')
      && /环境故障/.test(wf?.textContent ?? '') && /代码缺陷/.test(wf?.textContent ?? '')
      && /未修复 2 · 已验证 1\/3/.test(wf?.textContent ?? '')
      && [...(wf?.querySelectorAll('button') ?? [])].filter(node => (node.textContent ?? '').trim() === '已处理').length === 1,
    (wf?.textContent ?? '').slice(0, 260))
  const resolveButton = [...(wf?.querySelectorAll('button') ?? [])].find(node => (node.textContent ?? '').trim() === '已处理')
  resolveButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const findingCard = rootElement.querySelector('.sa-modal')
  check('the finding card asks what was done and refuses to close a code defect here',
    Boolean(findingCard) && /记录 finding 处理结论/.test(findingCard.textContent ?? '')
      && /代码缺陷不能在这里关闭/.test(findingCard.textContent ?? ''),
    (findingCard?.textContent ?? '').slice(0, 160))
  const findingNote = findingCard?.querySelector('textarea')
  const findingKey = findingNote ? Object.keys(findingNote).find(name => name.startsWith('__reactProps')) : undefined
  findingKey ? findingNote[findingKey].onChange({ target: { value: 'UAT 环境已恢复，重新跑通导出' } }) : undefined
  await sleep(150)
  const recordFinding = [...(rootElement.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '确认')
  rejectNextGoalAction = { action: 'workflow.resolve-finding', status: 503 }
  recordFinding?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  check('a failed finding update keeps the typed recovery note',
    rootElement.querySelector('.sa-modal textarea')?.value === 'UAT 环境已恢复，重新跑通导出', 'finding note lost after 503')
  ;[...rootElement.querySelectorAll('.sa-modal button')].find(node => node.textContent === '确认')?.click()
  await sleep(700)
  check('the resolution posts workflow.resolve-finding with the finding id and the note',
    lastGoalAction?.action === 'workflow.resolve-finding' && lastGoalAction?.payload?.findingId === 'fnd_env1'
      && lastGoalAction?.payload?.note === 'UAT 环境已恢复，重新跑通导出'
      && lastGoalAction?.payload?.expectedFindingDigest === 'finding-env-snapshot'
      && lastGoalAction?.payload?.expectedRevision === 2 && lastGoalAction?.payload?.expectedTarget === 'abc1234'
      && Boolean(lastGoalAction?.payload?.requestId), JSON.stringify(lastGoalAction))
  check('a successful finding resolution closes its dialog', !rootElement.querySelector('.sa-modal'), 'dialog still open')
  // 动作后重查一次台账节点：上一步可能触发目标重载，旧引用未必还在文档里。
  const exceptions = [...((main?.querySelector('.sa-ck-wf'))?.querySelectorAll('button') ?? [])]
  const confirmPassButtons = [...rootElement.querySelectorAll('.sa-ck-ac-row button')]
    .filter(node => (node.textContent ?? '').trim() === '确认通过')
  check('D-02：待收口 AC 行提供逐条确认入口（对应 ac.confirm），已通过/已带例外的行不重复提供',
    confirmPassButtons.length === 3
      && rootElement.querySelector('.sa-ck-ac-row[data-ac-id="AC-4"]')?.querySelector('button')?.textContent?.trim() === '确认通过'
      && !rootElement.querySelector('.sa-ck-ac-row[data-ac-id="AC-1"]')?.textContent?.includes('确认通过')
      && !rootElement.querySelector('.sa-ck-ac-row[data-ac-id="AC-2"]')?.textContent?.includes('确认通过'),
    `${confirmPassButtons.length} confirm buttons`)
  const exceptionButton = exceptions.find(node => (node.textContent ?? '').trim() === '接受例外')
  check('a current failure offers an exception, an excepted one does not repeat the offer',
    exceptions.length > 0 && exceptions.filter(node => (node.textContent ?? '').trim() === '接受例外').length === 1,
    exceptionButton?.textContent ?? 'no exception button')
  exceptionButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const exceptionCard = rootElement.querySelector('.sa-modal')
  check('the exception card says the AC stays failed and asks why',
    Boolean(exceptionCard) && /接受例外/.test(exceptionCard.textContent ?? '')
      && /仍然算失败/.test(exceptionCard.textContent ?? ''),
    (exceptionCard?.textContent ?? '').slice(0, 160))
  const exceptionNote = exceptionCard?.querySelector('textarea')
  const exceptionKey = exceptionNote ? Object.keys(exceptionNote).find(name => name.startsWith('__reactProps')) : undefined
  exceptionKey ? exceptionNote[exceptionKey].onChange({ target: { value: '分页缺陷下一版修，本次带例外验收' } }) : undefined
  await sleep(150)
  const recordException = [...(rootElement.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '确认')
  rejectNextGoalAction = { action: 'workflow.decide', status: 409 }
  recordException?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  check('a stale exception request keeps its dialog and reason',
    rootElement.querySelector('.sa-modal textarea')?.value === '分页缺陷下一版修，本次带例外验收', 'exception reason lost after 409')
  ;[...rootElement.querySelectorAll('.sa-modal button')].find(node => node.textContent === '确认')?.click()
  await sleep(700)
  check('the exception posts workflow.decide for that AC with the reason',
    lastGoalAction?.action === 'workflow.decide' && lastGoalAction?.payload?.acId === 'AC-4'
      && lastGoalAction?.payload?.expectedFailureDigest === 'failure-ac4-snapshot'
      && lastGoalAction?.payload?.expectedRevision === 2 && lastGoalAction?.payload?.expectedTarget === 'abc1234'
      && lastGoalAction?.payload?.reason === '分页缺陷下一版修，本次带例外验收'
      && typeof lastGoalAction?.payload?.requestId === 'string' && lastGoalAction.payload.requestId.length > 8,
    JSON.stringify(lastGoalAction))
  check('a successful exception decision closes its dialog', !rootElement.querySelector('.sa-modal'), 'dialog still open')
  // F06/AC-022：重试节点要带上页面看到的契约修订/被测版本；旧页面不能把重试落到新目标版本上。
  const retryWf = main?.querySelector('.sa-ck-wf')
  const retryButton = [...(retryWf?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '重试节点')
  retryButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(500)
  check('retrying a node sends the contract revision/target and a request id (AC-022)',
    lastGoalAction?.action === 'workflow.retry' && lastGoalAction?.payload?.nodeId === 'review'
      && lastGoalAction?.payload?.expectedRevision === 2 && lastGoalAction?.payload?.expectedTarget === 'abc1234'
      && typeof lastGoalAction?.payload?.requestId === 'string' && lastGoalAction.payload.requestId.length > 8,
    JSON.stringify(lastGoalAction))
  const savedWorkflow = goalsState.items[0].workflow
  // AC-GOAL-009: Host eligibility, not iterations >= cap, decides whether verification can be retried.
  goalsState.items[0].workflow = { ...savedWorkflow,
    rounds: { authorized: 2, repoLimit: 5, effective: 2, used: 2, revision: 0,
      authorization: 'initial', snapshot: 'round-render-snapshot' },
    nodes: (savedWorkflow.nodes ?? []).map(node => node.id === 'review' ? { ...node,
      retryEligibility: { allowed: false, kind: 'rework', reason: '达到轮次上限，先授权调额',
        reasonCode: 'workflow.iteration-limit', snapshot: 'retry-render-snapshot' } } : node) }
  rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
  await sleep(400)
  const roundFacts = rootElement.querySelector('.sa-ck-rounds')
  check('AC-GOAL-009 授权、仓库限制、有效额度与已用轮次分别可读',
    /工作流轮次/.test(roundFacts?.textContent ?? '') && /授权.*2/.test(roundFacts?.textContent ?? '')
      && /仓库.*5/.test(roundFacts?.textContent ?? '') && /有效.*2/.test(roundFacts?.textContent ?? '')
      && /已用.*2/.test(roundFacts?.textContent ?? ''), roundFacts?.textContent)
  const exhaustedRetry = [...rootElement.querySelectorAll('.sa-ck-wf button')].find(node => node.textContent === '重试节点')
  check('AC-GOAL-009 无效返工被禁用且原因就地可读', exhaustedRetry?.disabled === true
    && /先授权调额/.test(exhaustedRetry.parentElement?.textContent ?? ''), exhaustedRetry?.parentElement?.textContent)
  const adjustRounds = [...(roundFacts?.querySelectorAll('button') ?? [])].find(node => /授权轮次/.test(node.textContent))
  adjustRounds?.click()
  await sleep(200)
  const roundInput = rootElement.querySelector('.sa-modal input[type="number"]')
  const roundReason = rootElement.querySelector('.sa-modal textarea')
  const inputProps = roundInput && Object.keys(roundInput).find(name => name.startsWith('__reactProps'))
  const reasonProps = roundReason && Object.keys(roundReason).find(name => name.startsWith('__reactProps'))
  if (inputProps) roundInput[inputProps].onChange({ target: { value: '3' } })
  if (reasonProps) roundReason[reasonProps].onChange({ target: { value: '保留本次调额依据' } })
  await sleep(100)
  rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
  await sleep(400)
  check('AC-GOAL-009 轮询不覆盖调额草稿，整数边界与说明关联可访问',
    rootElement.querySelector('.sa-modal input[type="number"]')?.value === '3'
      && rootElement.querySelector('.sa-modal textarea')?.value === '保留本次调额依据'
      && roundInput?.getAttribute('max') === '5' && Boolean(roundInput?.getAttribute('aria-describedby')),
    `modal=${Boolean(rootElement.querySelector('.sa-modal'))} value=${rootElement.querySelector('.sa-modal input[type="number"]')?.value ?? '∅'}`
      + ` max=${roundInput?.getAttribute('max') ?? '∅'} desc=${roundInput?.getAttribute('aria-describedby') ?? '∅'}`
      + ` html=${roundFacts?.innerHTML?.slice(0, 220) ?? '∅'}`)
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(150)
  goalsState.items[0].workflow = savedWorkflow
  rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
  await sleep(400)
  goalsState.items[0].workflow = { ...savedWorkflow, status: 'active', outcome: 'passed',
    acceptanceDigest: 'acceptance-render-snapshot', nodes: [
      { id: 'verify-acs', kind: 'program', taskRole: 'verify-acs', status: 'succeeded' },
      { id: 'accept', kind: 'human', taskRole: 'accept', status: 'waiting-human', dependsOn: ['verify-acs'] },
    ] }
  restoreWorkflowAfterAcceptance = savedWorkflow
  ;[...rootElement.querySelectorAll('.sa-ck-wf button')].find(node => node.textContent === '重试节点')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  const acceptButton = [...rootElement.querySelectorAll('.sa-ck-wf button')].find(node => node.textContent === '签收验证报告')
  check('ready validation-only evidence offers a separate explicit signature', Boolean(acceptButton))
  acceptButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(100)
  const acceptanceNote = rootElement.querySelector('textarea[aria-label="实际核对与签收说明"]')
  const acceptanceProps = acceptanceNote && Object.keys(acceptanceNote).find(name => name.startsWith('__reactProps'))
  if (acceptanceProps) acceptanceNote[acceptanceProps].onChange({ target: { value: '已核对当前候选与全部证据' } })
  await sleep(100)
  ;[...rootElement.querySelectorAll('.sa-modal button')].find(node => node.textContent === '确认')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(350)
  check('signature submits exact candidate, contract, evidence snapshot and idempotency key',
    lastGoalAction?.action === 'workflow.accept' && lastGoalAction.payload.expectedTarget === 'abc1234'
      && lastGoalAction.payload.expectedRevision === 2 && lastGoalAction.payload.expectedAcceptanceDigest === 'acceptance-render-snapshot'
      && lastGoalAction.payload.note === '已核对当前候选与全部证据' && Boolean(lastGoalAction.payload.requestId), JSON.stringify(lastGoalAction))
  goalsState.items[0].workflow = savedWorkflow
  restoreWorkflowAfterAcceptance = null
  const availableProgress = goalsState.items[0].projection.progress
  goalsState.items[0].projection.progress = { ...availableProgress, readProblem: '工作流台账缺失' }
  goalsState.items[0].workflow = { status: 'blocked', outcome: 'blocked', readProblem: '工作流台账缺失' }
  ;[...rootElement.querySelectorAll('.sa-ck-wf button')].find(node => node.textContent === '重试节点')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  const unavailableLedger = rootElement.querySelector('.sa-ck-wf')
  check('an unreadable ledger explains recovery and hides candidate and acceptance actions',
    unavailableLedger?.querySelector('[role="alert"]')?.textContent.includes('恢复台账原件后刷新核对')
      && unavailableLedger.querySelectorAll('button').length === 0,
    unavailableLedger?.textContent)
  check('unavailable evidence shows unknown progress without offering human verdicts',
    rootElement.querySelector('.sa-ck-evidence')?.textContent.includes('台账待恢复')
      && rootElement.querySelectorAll('.sa-ck-evidence button').length === 0
      && rootElement.querySelector('.sa-ck2-ac')?.textContent.includes('—/'),
    rootElement.querySelector('.sa-ck-evidence')?.textContent)
  goalsState.items[0].workflow = savedWorkflow
  goalsState.items[0].projection.progress = availableProgress
  // The unavailable view has no mutation controls; refresh its mounted read model through the page header.
  rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
  await sleep(400)
  goalsState.items[0].workflow = { ...savedWorkflow, status: 'completed', endpoint: 'report-delivered',
    signature: null, signatureProblem: '签收决定原件缺失' }
  ;[...rootElement.querySelectorAll('.sa-ck-wf button')].find(node => node.textContent === '重试节点')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  const missingReceipt = rootElement.querySelector('.sa-ck-wf')
  check('a missing signature original shows review and recovery instead of a signed terminal badge',
    missingReceipt?.querySelector('[role="alert"]')?.textContent.includes('恢复签收原件')
      && missingReceipt.querySelector('.sa-ck-manual-head')?.textContent.includes('签收原件待核对')
      && !missingReceipt.querySelector('.sa-ck-manual-head')?.textContent.includes('验证报告已签收'),
    missingReceipt?.querySelector('[role="alert"]')?.textContent)
  check('the verification header wraps controls and lets long candidate identities use a readable line',
    /\.sa-ck-wf > \.sa-ck-manual-head \{ flex-wrap: wrap; \}/.test(PANEL_CSS)
      && /\.sa-ck-wf > \.sa-ck-manual-head > \.sa-mono \{[^}]*min-width: 0; overflow-wrap: anywhere;/.test(PANEL_CSS),
    'candidate identity wraps without compressing the ledger title or terminal badge')
  goalsState.items[0].workflow = savedWorkflow
  ;[...rootElement.querySelectorAll('.sa-ck-wf button')].find(node => node.textContent === '重试节点')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  check('Legacy usage data never requests a waiver', !main?.querySelector('.sa-wf-waive'))
  // AC-FIX-LEDGER-01: 契约范围与候选版本分组、来源兜底、节点/AC 语义化表头与长总结折叠。
  {
    const wfNow = main?.querySelector('.sa-ck-wf')
    const scopeFact = wfNow?.querySelector('.sa-ck-wf-fact[data-field="scope"]')
    const candidateFact = wfNow?.querySelector('.sa-ck-wf-fact[data-field="candidate"]')
    check('AC-FIX-LEDGER-01 契约范围与候选版本分开展示，确认按钮紧邻候选字段并说明非验收通过',
      /契约范围/.test(scopeFact?.textContent ?? '') && /已确认/.test(scopeFact?.textContent ?? '')
        && /修订 2/.test(scopeFact?.textContent ?? '') && /uat/.test(scopeFact?.textContent ?? '')
        && /候选版本/.test(candidateFact?.textContent ?? '') && /abc1234/.test(candidateFact?.textContent ?? '')
        && Boolean(candidateFact?.querySelector('button')) && /不代表验收通过/.test(candidateFact?.textContent ?? ''),
      `${scopeFact?.textContent ?? 'no scope'} | ${candidateFact?.textContent ?? 'no candidate'}`)
    const nodeHeaders = [...(wfNow?.querySelectorAll('.sa-ck-node-table thead th') ?? [])].map(node => (node.textContent ?? '').trim())
    const acHeaders = [...(wfNow?.querySelectorAll('.sa-ck-ac-table thead th') ?? [])].map(node => (node.textContent ?? '').trim())
    check('AC-FIX-LEDGER-01 节点与 AC 清单是带固定表头的语义化表格',
      ['阶段', '角色与类型', '摘要', '状态', '执行者来源', '操作'].every(label => nodeHeaders.includes(label))
        && ['编号', '标题', '证据', '状态', '备注与人工请求', '操作'].every(label => acHeaders.includes(label))
        && Boolean(wfNow?.querySelector('.sa-ck-node-table caption')),
      `${nodeHeaders.join('|')} / ${acHeaders.join('|')}`)
    const longSummary = `${'长总结内容'.repeat(40)}结尾标记`
    const originalWorkflow = goalsState.items[0].workflow
    goalsState.items[0].workflow = { ...originalWorkflow, nodes: [
      ...(originalWorkflow.nodes ?? []).map(node => node.id === 'review'
        ? { ...node, botId: 'generalist', selection: { source: 'pick' } } : node),
      { id: 'local-uat', kind: 'bot', lifecycleStage: 'test', taskRole: 'local-uat', status: 'waiting-human',
        businessPhase: 'preflight', businessHistory: [{ phase:'preflight',ticketId:'tkt_history102',plan:[{action:'check-import'}] }] },
      { id: 'long-node', kind: 'bot', lifecycleStage: 'review', taskRole: 'review-code', status: 'running',
        summary: longSummary, botId: 'reviewer', selection: { source: 'unexpected-source' } },
    ] }
    rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
    await sleep(400)
    const historyRow = main?.querySelector('.sa-ck-node-table tr[data-attention-id="node:local-uat"]')?.textContent ?? ''
    check('业务 UAT 预检历史可渲染', /只读预检/.test(historyRow) && /tkt_history102/.test(historyRow) && /check-import/.test(historyRow), historyRow)
    const pickRow = main?.querySelector('.sa-ck-node-table tr[data-attention-id="node:review"]')
    const oddRow = main?.querySelector('.sa-ck-node-table tr[data-attention-id="node:long-node"]')
    check('AC-FIX-LEDGER-01 来源 pick 有翻译、未知来源回落 other 不出现原始 key',
      /人工选择/.test(pickRow?.textContent ?? '') && /其他来源/.test(oddRow?.textContent ?? '')
        && !/ck\.wf\.node\.source\./.test(main?.querySelector('.sa-ck-wf')?.textContent ?? ''),
      `${pickRow?.textContent ?? 'no pick'} | ${oddRow?.textContent ?? 'no odd'}`)
    const longCell = oddRow?.querySelector('.sa-ck-node-summary')
    const expandNode = longCell?.querySelector('button.sa-ck-expand')
    const collapsedText = longCell?.querySelector('.sa-ck-node-summary-text')?.textContent ?? ''
    check('AC-FIX-LEDGER-01 长节点总结默认折叠可展开',
      Boolean(expandNode) && expandNode?.getAttribute('aria-expanded') === 'false'
        && collapsedText.length < longSummary.length && !collapsedText.includes('结尾标记')
        && expandNode?.getAttribute('aria-controls') === longCell?.querySelector('.sa-ck-node-summary-text')?.id,
      `expanded=${expandNode?.getAttribute('aria-expanded')} len=${collapsedText.length}`)
    expandNode?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(150)
    const expandedRow = main?.querySelector('.sa-ck-node-table tr[data-attention-id="node:long-node"]')
    check('AC-FIX-LEDGER-01 展开后显示完整长总结并可再次收起',
      /结尾标记/.test(expandedRow?.textContent ?? '')
        && expandedRow?.querySelector('button.sa-ck-expand')?.getAttribute('aria-expanded') === 'true',
      (expandedRow?.textContent ?? '').slice(0, 120))
    const legacyReport = '```json\n{\n  "scope": "旧版截断报告的设计结论仍应可读（未结束'
    goalsState.items[0].workflow = { ...originalWorkflow, nodes: [
      ...(originalWorkflow.nodes ?? []),
      { id: 'legacy-json', kind: 'bot', lifecycleStage: 'design', taskRole: 'design-solution', status: 'succeeded',
        summary: legacyReport },
    ] }
    rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
    await sleep(400)
    const legacyCell = main?.querySelector('.sa-ck-node-table tr[data-attention-id="node:legacy-json"] .sa-ck-node-summary')
    check('历史截断的结构化节点摘要显示可读结论，不把 JSON 代码围栏当正文',
      /旧版截断报告的设计结论仍应可读/.test(legacyCell?.textContent ?? '')
        && !/```json/.test(legacyCell?.textContent ?? '') && !/\{\s*"scope"/.test(legacyCell?.textContent ?? ''),
      (legacyCell?.textContent ?? '').slice(0, 160))
    goalsState.items[0].workflow = { ...originalWorkflow,
      contract: { ...(originalWorkflow.contract ?? {}), target: '', confirmedAt: nowIso } }
    rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
    await sleep(400)
    const emptyTargetWf = main?.querySelector('.sa-ck-wf')
    check('AC-FIX-LEDGER-01 已确认契约但未绑定候选时两组文案不互相矛盾',
      /已确认/.test(emptyTargetWf?.querySelector('.sa-ck-wf-fact[data-field="scope"]')?.textContent ?? '')
        && /尚未绑定候选版本/.test(emptyTargetWf?.querySelector('.sa-ck-wf-fact[data-field="candidate"]')?.textContent ?? '')
        && !/未确认候选版本/.test(emptyTargetWf?.textContent ?? ''),
      emptyTargetWf?.querySelector('.sa-ck-wf-contract')?.textContent ?? 'no contract')
    // 冻结候选来自 Host 投影：候选字段旁显示完整提交与来源工单，确认弹窗预填完整 SHA，不再让用户自己找。
    const frozenCommit = '4'.repeat(40)
    goalsState.items[0].workflow = { ...originalWorkflow,
      contract: { ...(originalWorkflow.contract ?? {}), target: '', confirmedAt: nowIso },
      candidate: { id: 'cand_ui', commit: frozenCommit, tree: '5'.repeat(40), nodeId: 'implement', ticketId: 'tkt_impl_ui' } }
    rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
    await sleep(400)
    const frozenWf = main?.querySelector('.sa-ck-wf')
    const frozenFact = frozenWf?.querySelector('[data-field="frozen-candidate"]')
    check('冻结候选显示候选 id、完整提交与来源工单',
      Boolean(frozenFact) && /冻结候选/.test(frozenFact?.textContent ?? '')
        && /cand_ui/.test(frozenFact?.textContent ?? '') && (frozenFact?.textContent ?? '').includes(frozenCommit)
        && /来自工单 tkt_impl_ui/.test(frozenFact?.textContent ?? ''),
      frozenFact?.textContent ?? 'no frozen candidate')
    ;[...(frozenWf?.querySelectorAll('button') ?? [])].find(node => node.textContent === '确认候选版本')?.click()
    await sleep(120)
    const prefillDialog = rootElement.querySelector('.sa-modal')
    const prefillInput = prefillDialog?.querySelector('input')
    check('确认候选版本弹窗预填冻结候选完整提交并说明可修改',
      prefillInput?.value === frozenCommit && /已预填最近冻结候选的完整提交/.test(prefillDialog?.textContent ?? '')
        && prefillInput?.disabled !== true,
      `value=${prefillInput?.value ?? 'none'}`)
    ;[...(prefillDialog?.querySelectorAll('button') ?? [])].find(node => (node.textContent ?? '').trim() === '确认')
      ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(700)
    check('预填的确认提交完整候选 SHA 并关闭弹窗',
      lastGoalAction?.action === 'workflow.confirm' && lastGoalAction?.payload?.target === frozenCommit
        && !rootElement.querySelector('.sa-modal'), JSON.stringify(lastGoalAction))
    goalsState.items[0].workflow = originalWorkflow
    rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
    await sleep(400)
  }
  const conditions = [...(main?.querySelectorAll('.sa-ck-condition') ?? [])]
  const conditionStates = conditions.map(node => node.getAttribute('data-state')).join('|')
  check('done-when conditions state the backend verdict and its detail',
    conditions.length === 2 && conditionStates === 'waiting|unmet'
      && /UAT 部署成功/.test(conditions[0]?.textContent ?? '') && /24\/29/.test(conditions[1]?.textContent ?? ''),
    conditionStates)
  check('evidence rides the condition instead of a bare id',
    Boolean(conditions[0]?.querySelector('a[href="https://uat.example.test/runs/7"]')),
    conditions[0]?.querySelector('.sa-ck-condition-evidence')?.innerHTML?.slice(0, 120) ?? 'no evidence')
  // The prototype's generic .cond rules style a flex row (icon + body + one inline link). Reusing those class names here
  // let `.sa-proto .cond{display:flex}` override the card's own grid and pushed 已达成 on top of the evidence links.
  const leakedProtoConditionClasses = [main?.querySelector('.sa-ck-conditions'), ...conditions.flatMap(node => [node, ...node.querySelectorAll('*')])]
    .filter(Boolean).flatMap(el => [...el.classList].filter(name => name === 'cond-wrap' || name === 'cond' || name.startsWith('cond-')))
  check('完成条件卡片与原型通用 cond 规则解耦，标题、状态、详情与证据各自成行',
    conditions.length === 2 && leakedProtoConditionClasses.length === 0
      && conditions.every(node => Boolean(node.querySelector('.sa-ck-condition-main .sa-ck-condition-top .sa-ck-condition-value'))
        && Boolean(node.querySelector('.sa-ck-condition-main .sa-ck-condition-detail'))
        && Boolean(node.querySelector(':scope > .sa-ck-condition-evidence')))
      && /\.sa-ck-condition \{ display: grid;[^}]*grid-template-areas: "icon main" "evidence evidence"/.test(PANEL_CSS),
    leakedProtoConditionClasses.join(', '))
  // The 契约 evidence link on a completion condition drills into the matching AC ledger row.
  const conditionAcLink = main?.querySelector('.sa-ck-condition-evidence .sa-ck-evidence-item button.link-btn')
  conditionAcLink?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  const conditionAcRow = main?.querySelector('.sa-ck-ac-ledger [data-ac-id="AC-1"]')
  check('完成条件里的契约证据链接定位到对应 AC 台账行',
    Boolean(conditionAcLink) && conditionAcRow?.classList.contains('is-highlighted') === true,
    conditionAcRow?.className ?? 'no AC-1 ledger row')
  // §13.12 + issue 07: corrections live in the header 补充意见 modal; earlier ones stay reachable behind a disclosure.
  const commentOpen = [...main.querySelectorAll('.sa-ck-head-actions button')]
    .find(node => (node.textContent ?? '').trim() === '补充意见')
  check('the goal header keeps a single 补充意见 entry and no separate negate button',
    Boolean(commentOpen) && ![...main.querySelectorAll('.sa-ck-head-actions button')]
      .some(node => (node.textContent ?? '').includes('否定')), 'header actions')
  commentOpen?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const commentModal = document.querySelector('.sa-modal')
  const correctionToggle = [...(commentModal?.querySelectorAll('.sa-disclosure-row') ?? [])]
    .find(node => (node.textContent ?? '').includes('历史意见'))
  check('the composer can unfold every correction the goal received',
    Boolean(correctionToggle), 'no history disclosure')
  correctionToggle?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const correctionTexts = [...(commentModal?.querySelectorAll('.sa-ck-correction-row') ?? [])].map(node => node.textContent ?? '')
  check('the unfolded history lists each correction with its kind',
    correctionTexts.length === 2 && correctionTexts.some(text => text.includes('把导出页也算进来')),
    correctionTexts.join(' | ').slice(0, 120))
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(200)
  // §5.2: a scope that resolved to nothing must say why — a bare 0/0 reads like "nothing to do".
  const specGaps = main?.querySelector('.sa-ck-spec-gaps .warn-item')
  check('a spec gap (e.g. a range naming an unknown UC) is spelled out',
    Boolean(specGaps) && /UC-999 在规格里找不到/.test(specGaps.textContent ?? ''), specGaps?.textContent ?? 'no gap row')
  // §13.5: a human verdict's note is evidence — the page reads it back instead of letting it vanish into the ledger.
  const evRow = main?.querySelector('.sa-ck-ac-evidence .report-ev')
  check('a confirmed manual AC shows what the person wrote',
    Boolean(evRow) && /ac_manual_0/.test(evRow.textContent ?? '') && /导出合计行与页面一致/.test(evRow.textContent ?? ''),
    evRow?.textContent?.slice(0, 120) ?? 'no evidence row')
  // §13.1: issues are on the projection, and each links to the ticket that carries it (prototype `issue-link`).
  const issueRow = main?.querySelector('.sa-ck-issue')
  check('the sheet lists the issues this goal found and links each to its ticket',
    Boolean(issueRow) && /fp_demo_running/.test(issueRow.textContent ?? '')
      && /AC-1/.test(issueRow.textContent ?? '')
      && Boolean(issueRow.querySelector('.issue-link')), issueRow?.textContent?.slice(0, 120) ?? 'no issue row')
  const card = main?.querySelector('.sa-ck-ticket')
  check('the goal lists its Ticket with the title the queue answers',
    Boolean(card) && /tkt_demo_running/.test(card.textContent ?? '')
      && /演示：正在跑的工单流程/.test(card.textContent ?? '')
      // Prototype card-meta: the first AC then a `+N` tag. The Ticket id appears once (the top row), not again below.
      && [...card.querySelectorAll('.tag')].some(chip => (chip.textContent ?? '').trim() === 'AC-1 +1')
      && card.querySelectorAll('.card-id').length === 1 && !card.querySelector('.tag.ticket')
      && Boolean(card.querySelector('.card-foot .state i, .card-foot .state')),
    card?.textContent?.slice(0, 160) ?? 'no ticket card')
  // The card's state chip reads the shared vocabulary: printing `tkt_demo_running`'s raw status code put English on a
  // Chinese card (the prototype's cards say 运行中 / 已合并).
  const cardState = card?.querySelector('.card-foot .state')
  check('the Ticket card names its state in the panel\'s vocabulary, not the raw status code',
    Boolean(cardState) && /[\u4e00-\u9fa5]/.test(cardState.textContent ?? '')
      && !/^[a-z-]+$/i.test((cardState.textContent ?? '').trim()),
    cardState?.textContent?.trim() ?? 'no state chip')
  check('a running Ticket card carries its status group and an ongoing icon, not just color',
    card?.dataset.group === 'working' && Boolean(card.querySelector('.sa-status-icon[data-state="ongoing"]')),
    `group=${card?.dataset.group ?? 'none'} icon=${card?.querySelector('.sa-status-icon')?.getAttribute('data-state') ?? 'none'}`)
  const conditionsRow = main?.querySelector('.sa-ck-conditions')
  const evidence = main?.querySelector('.sa-ck-evidence')
  const specChip = main?.querySelector('.sa-ck-spec')
  // §13.9: the prototype's chain says what each node is holding. The fixture's only participant is idle, which is a
  // real answer — the strip must say so instead of showing a bare name.
  const collab = rootElement.querySelector('.sa-ck-collab')
  check('the collaboration chain names each participant and what it holds',
    /协作链/.test(collab?.textContent ?? '') && /generalist/.test(collab?.textContent ?? '')
      && /待命|持 \d+ 单|在跑/.test(collab?.textContent ?? ''),
    collab?.textContent?.slice(0, 120) ?? 'no chain')
  check('the sheet stacks conditions over evidence, the way the prototype does',
    (conditionsRow?.querySelectorAll(':scope > .conditions > .sa-ck-condition').length ?? 0) === 2
      && Boolean(evidence) && Boolean(conditionsRow) && Boolean(specChip)
      && conditionsRow.compareDocumentPosition(evidence) === window.Node.DOCUMENT_POSITION_FOLLOWING
      && /规格/.test(specChip?.textContent ?? '') && /docs\/specs\/uc-100\.md/.test(specChip?.textContent ?? '')
      && /29 条 AC/.test(specChip?.textContent ?? '')
      // §13.2: the digest is in the projection, so the bar can name the revision being judged.
      && /v4f2a1c9/.test(specChip?.textContent ?? ''),
    `${conditionsRow?.children.length ?? 0} conditions · spec=${specChip?.textContent?.trim() ?? 'none'}`)
  // AC-FIX-LEDGER-02: 完成条件区标题/只读、单 UC 条件去重、证据类型聚合 tooltip 与内部 AC 钻取。
  {
    check('AC-FIX-LEDGER-02 完成条件区有可见标题、只读标识与说明',
      Boolean(conditionsRow?.querySelector('.sa-ck-conditions-head #sa-ck-conditions-title'))
        && /完成条件/.test(conditionsRow?.querySelector('.sa-ck-conditions-head')?.textContent ?? '')
        && /只读/.test(conditionsRow?.querySelector('.sa-ck-conditions-head')?.textContent ?? '')
        && conditionsRow?.getAttribute('aria-labelledby') === 'sa-ck-conditions-title'
        && Boolean(conditionsRow?.querySelector('.sa-ck-conditions-head .sa-hint')),
      conditionsRow?.querySelector('.sa-ck-conditions-head')?.textContent ?? 'no head')
    const groups = [...(conditionsRow?.querySelectorAll('.sa-ck-condition .sa-ck-evidence-group') ?? [])]
    const unitChip = groups.find(group => /单测 × 1/.test(group.textContent ?? ''))
    const uatChip = groups.find(group => /UAT × 1/.test(group.textContent ?? ''))
    check('AC-FIX-LEDGER-02 证据按类型聚合并带完整 tooltip',
      Boolean(unitChip) && Boolean(uatChip)
        && /AC-1 · 单测/.test(unitChip?.querySelector('.sa-ck-evidence-chip')?.getAttribute('title') ?? '')
        && /AC-1 · UAT 走查/.test(uatChip?.querySelector('.sa-ck-evidence-chip')?.getAttribute('title') ?? ''),
      `${groups.length} groups: ${groups.map(group => (group.textContent ?? '').trim()).join(' | ')}`)
    const drill = [...(conditionsRow?.querySelectorAll('.sa-ck-condition .link-btn') ?? [])]
      .find(button => /AC-1 · 单测/.test(button.textContent ?? ''))
    drill?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(150)
    const ledgerRow = main?.querySelector('.sa-ck-ac-ledger tr[data-ac-id="AC-1"]')
    check('AC-FIX-LEDGER-02 完成条件证据可内部钻取并高亮对应 AC 台账行',
      Boolean(drill) && Boolean(ledgerRow) && ledgerRow?.classList.contains('is-highlighted'),
      `drill=${drill?.textContent ?? 'none'} row=${ledgerRow ? [...ledgerRow.classList].join(' ') : 'none'}`)
    // Single-UC duplicate: global all_acs_verified and uc:UC-100 share the same state/progress.
    const originalConditions = goalsState.items[0].projection.progress.conditions
    const savedWorkflow = goalsState.items[0].workflow
    const allAcs = originalConditions.find(item => item.id === 'all_acs_verified')
    const ucMirror = { ...allAcs, id: 'uc:UC-100', label: 'UC-100 全部 AC 已验证',
      evidence: [...(allAcs?.evidence ?? []), { type: 'UAT', href: 'https://uat.example.test/runs/7', acId: 'AC-1', label: 'AC-1 · UAT 走查' }] }
    goalsState.items[0].projection.progress.conditions = [...originalConditions, ucMirror]
    goalsState.items[0].workflow = { ...savedWorkflow, acs: [...(savedWorkflow.acs ?? [])] }
    rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
    await sleep(400)
    const dedupedRow = main?.querySelector('.sa-ck-conditions')
    const dedupedConditions = [...(dedupedRow?.querySelectorAll(':scope > .conditions > .sa-ck-condition') ?? [])]
    check('AC-FIX-LEDGER-02 单 UC 的重复全局/UC 条件合并为一张卡且证据去重',
      dedupedConditions.length === 2
        && !dedupedConditions.some(card => /UC-100 全部 AC 已验证/.test(card.textContent ?? ''))
        && [...(dedupedRow?.querySelectorAll('.sa-ck-condition .sa-ck-evidence-group') ?? [])]
          .filter(group => /UAT × 1/.test(group.textContent ?? '')).length === 1,
      dedupedConditions.map(card => (card.querySelector('.sa-ck-condition-label')?.textContent ?? '')).join('|'))
    goalsState.items[0].projection.progress.conditions = originalConditions
    goalsState.items[0].workflow = savedWorkflow
    rootElement.querySelector('.sa-head-tools button[aria-label="刷新状态"]')?.click()
    await sleep(400)
  }
  check('group activity lists what landed instead of an empty state',
    /把导出页也算进来/.test(mainText) && !/还没有动态/.test(mainText), mainText.slice(0, 160))
  chips.find(node => node.dataset.filter === 'needs')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const needsRows = [...(rootElement.querySelectorAll('.sa-ck2-row') ?? [])]
  check('the needs-you filter narrows the table to the blocked goals',
    needsRows.length === 2 && /G-000001/.test(needsRows.map(node => node.textContent ?? '').join(' ')),
    String(needsRows.length))
  chips.find(node => node.dataset.filter === 'all')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  // §12: a queued goal says which one it is waiting behind, and offers only 取消目标 — never a「开」that answers 409.
  const queuedCard = [...(rootElement.querySelectorAll('.sa-ck2-row') ?? [])].find(node => /G-000004/.test(node.textContent ?? ''))
  queuedCard?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const queuedMain = rootElement.querySelector('.sa-ck-main')?.textContent ?? ''
  const queuedButtons = [...(rootElement.querySelectorAll('.sa-ck-head-actions button') ?? [])]
    .map(node => (node.textContent ?? '').trim())
  check('a queued goal names the goal it waits behind instead of offering an open that would 409',
    /同仓已有 G-000001 在收敛/.test(queuedMain) && queuedButtons.includes('取消目标')
      && !queuedButtons.includes('开') && Boolean(queuedCard), queuedButtons.join('|'))
  // §13.5 lists `goal.range` for queued goals (「stopped/queued『沿用/改范围』」): the projection advertises it, so the sheet
  // has to show the button that narrows a waiting range.
  check('a queued goal can still narrow its range while it waits (§13.5)',
    queuedButtons.includes('改范围'), queuedButtons.join('|'))
  // A queued goal has not started a round; printing "第 0 / 5 轮" would read as if one were running.
  check('a queued goal says it has not started a round yet',
    /还没开始/.test(queuedMain) && !/第 0 \/ 5 轮/.test(queuedMain), queuedMain.slice(0, 200))
  // §13.10「面板队列要能看见它、开它、取消它」: once its blocker is gone the projection advertises `goal.open`, and the
  // sheet has to offer that button instead of leaving the only way to start it inside the group.
  const queuedItems = goalsState.items
  goalsState.items = queuedItems.map(item => item.id !== 'G-000004' ? item : { id: item.id,
    projection: { ...item.projection, blockedBy: null, nextAction: '排在前面的目标已结束：开它，第 1 轮开始。',
      actions: ['goal.open', 'goal.range', 'goal.cancel'] } })
  // The goals list is a 30s poll, so the swap only shows after a remount — the tab toggle is this file's way of forcing one.
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(800)
  const freeCard = [...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000004/.test(node.textContent ?? ''))
  freeCard?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  const headButtons = [...(rootElement.querySelectorAll('.sa-ck-head-actions button') ?? [])].map(node => (node.textContent ?? '').trim())
  const openButton = [...(rootElement.querySelectorAll('.sa-ck-head-actions button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '开')
  lastGoalAction = null
  openButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  check('a queued goal whose blocker finished offers 开 and sends goal.open (§13.10)',
    Boolean(openButton) && lastGoalAction?.id === 'G-000004' && lastGoalAction?.action === 'goal.open',
    `${JSON.stringify(lastGoalAction)} buttons=${headButtons.join('|')} main=${(rootElement.querySelector('.sa-ck-main')?.textContent ?? '').slice(0, 80)}`)
  goalsState.items = queuedItems
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(800)
}
{
  // A stopped goal offers 沿用范围建新目标 / 收口归档; selecting it proves the rail drives the sheet.
  const stoppedGoal = [...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000002/.test(node.textContent ?? ''))
  stoppedGoal?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const stoppedMain = rootElement.querySelector('.sa-ck-main')
  const stoppedText = stoppedMain?.textContent ?? ''
  const stoppedButtons = [...(stoppedMain?.querySelectorAll('button') ?? [])].map(node => (node.textContent ?? '').trim())
  const stoppedSheet = stoppedMain?.querySelector('.stop-sheet')
  check('a stopped goal reads as stopped and offers reuse or archive',
    Boolean(stoppedSheet) && /目标已停，资产保留/.test(stoppedSheet?.textContent ?? '')
      && /已叫停/.test(stoppedSheet?.textContent ?? '') && /范围选错了/.test(stoppedText)
      && stoppedButtons.includes('恢复目标')
      && stoppedButtons.includes('沿用范围建新目标')
      && stoppedButtons.includes('收口归档') && !stoppedButtons.includes('叫停'), stoppedButtons.join('|'))
  check('reuse sits on the right of the next-step row, not beside the page-head verbs',
    Boolean(stoppedMain?.querySelector('.sa-ck-next button'))
      && [...(stoppedMain?.querySelectorAll('.sa-ck-head-actions button') ?? [])]
        .every(node => (node.textContent ?? '').trim() !== '沿用范围建新目标'), stoppedButtons.join('|'))
  // §13.3 × §13.5: a stopped goal still takes corrections (the projection advertises correction.create), so the modal
  // stays available and says when the note applies.
  const stoppedComment = [...(stoppedMain?.querySelectorAll('.sa-ck-head-actions button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '补充意见')
  stoppedComment?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const stoppedDialog = document.querySelector('.sa-modal')
  const stoppedComposer = stoppedDialog?.querySelector('textarea')
  check('a stopped goal still accepts a correction, and says it applies after a resume (§13.3)',
    Boolean(stoppedComposer) && !stoppedComposer.disabled
      && /目标已叫停：意见照记/.test(stoppedDialog?.textContent ?? '')
      && stoppedButtons.includes('改范围'), stoppedButtons.join('|'))
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(200)
  // §13.9 + prototype `renderStoppedBody`: the stop keeps its rows (工单/worktree/MR) and says what it left uncovered.
  check('the stopped body lists what it kept and what it left uncovered',
    Boolean(stoppedSheet?.querySelector('.stop-list .stop-row')) && /worktree/.test(stoppedSheet?.textContent ?? '')
      && Boolean(stoppedSheet?.querySelector('.stop-note')), stoppedSheet?.textContent?.slice(0, 160) ?? 'no stop sheet')
  // §13.5: 改范围 is a stopped/queued/blocked entry, so a stopped goal reaches it from its page head; the form must keep
  // the AC narrowing it would otherwise save away.
  const stoppedRange = [...(stoppedMain?.querySelectorAll('.sa-ck-head-actions button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '改范围')
  check('a stopped goal reaches 改范围 from the page head (§13.5)', Boolean(stoppedRange), stoppedButtons.join('|'))
  stoppedRange?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  const rangeModal = document.querySelector('.sa-modal')
  const rangeField = rangeModal?.querySelector('textarea')
  check('the range form pre-fills a narrowed UC with its AC id (§13.1)',
    (rangeField?.value ?? '') === 'UC-200 AC-200-1', rangeField?.value ?? 'no range field')
  // §13.1: an empty scope is the whole repository, not "no scope". The dialog has to say that and make the reader
  // confirm it — an accidental empty save used to widen a goal from 5 ACs to the whole table without a word.
  if (rangeField) {
    const propsKey = Object.keys(rangeField).find(key => key.startsWith('__reactProps$'))
    if (propsKey) rangeField[propsKey].onChange?.({ target: { value: '' } })
  }
  await sleep(150)
  const saveRangeButton = () => [...(rangeModal?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '保存新范围')
  check('an empty scope is named as the whole repository and blocks the save until confirmed (§13.1)',
    /整仓/.test(rangeModal?.textContent ?? '') && Boolean(rangeModal?.querySelector('input[type="checkbox"]'))
      && saveRangeButton()?.disabled === true,
    rangeModal?.querySelector('.sa-ck-scope-warn')?.textContent?.slice(0, 120) ?? 'no warning')
  const wholeRepoBox = rangeModal?.querySelector('input[type="checkbox"]')
  if (wholeRepoBox) {
    const propsKey = Object.keys(wholeRepoBox).find(key => key.startsWith('__reactProps$'))
    if (propsKey) wholeRepoBox[propsKey].onChange?.({ target: { checked: true } })
  }
  await sleep(150)
  check('confirming 整仓 makes the range form savable again',
    saveRangeButton()?.disabled !== true, String(saveRangeButton()?.disabled))
  // The warning branch re-renders the field; re-query it so the handler belongs to the current fiber, or the range
  // this test restores is written through a stale closure and the payload saves an empty scope.
  const restoredField = rangeModal?.querySelector('textarea')
  if (restoredField) {
    const propsKey = Object.keys(restoredField).find(key => key.startsWith('__reactProps$'))
    if (propsKey) restoredField[propsKey].onChange?.({ target: { value: 'UC-200 AC-200-1' } })
  }
  await sleep(150)
  check('range form omits deprecated token cap', !rangeModal?.textContent.includes('预算（tokens'))
  saveRangeButton()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  check('saving the range keeps the AC narrowing instead of widening it to the whole UC',
    lastGoalAction?.action === 'goal.range'
      && JSON.stringify(lastGoalAction?.payload?.scope) === JSON.stringify([{ uc: 'UC-200', acIds: ['AC-200-1'] }])
      && !Object.hasOwn(lastGoalAction?.payload ?? {}, 'budgetTokens')
      && !document.querySelector('.sa-modal'),
    JSON.stringify(lastGoalAction?.payload ?? null))
  const rangeToast = document.querySelector('.sa-toast')?.textContent ?? ''
  check('the range toast reports the edit instead of a confirmation card that never opens (§13.5)',
    /已按新范围生效/.test(rangeToast) && !/重开确认卡/.test(rangeToast), rangeToast.slice(0, 60) || 'no toast')
  // §13.5: the stopped verbs belong to the page head only; the sheet repeated both under its note.
  const verbCount = text => [...(stoppedMain?.querySelectorAll('button') ?? [])]
    .filter(node => (node.textContent ?? '').trim() === text).length
  check('沿用范围建新目标 / 收口归档 appear once on a stopped goal, not twice (§13.5)',
    verbCount('沿用范围建新目标') === 1 && verbCount('收口归档') === 1,
    `reuse=${verbCount('沿用范围建新目标')} close=${verbCount('收口归档')}`)
  // §13.3: 沿用范围建新目标 cuts a new goal from this one — its card must say whose scope it inherited.
  const reuseButton = [...(stoppedMain?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '沿用范围建新目标')
  reuseButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  const reuseModal = document.querySelector('.sa-modal')
  const reviewButton = [...(reuseModal?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '查看确认卡')
  reviewButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(600)
  const reuseCardText = document.querySelector('.sa-modal .sa-ck-draft')?.textContent ?? ''
  check('reusing a scope cuts a card that names the goal it came from (§13.3)',
    lastGoalDraftRequest?.from === 'G-000002' && /沿用 G-000002 的范围/.test(reuseCardText), reuseCardText.slice(0, 200))
  check('reusing a narrowed range carries its AC ids into the draft instead of widening it',
    JSON.stringify(lastGoalDraftRequest?.scope) === JSON.stringify([{ uc: 'UC-200', acIds: ['AC-200-1'] }]),
    JSON.stringify(lastGoalDraftRequest?.scope ?? null))
  // Close it the way a person does: Escape (the dialog's own key handler), so later checks see the page again.
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(300)
  check('the reuse card closes and leaves the page', !document.querySelector('.sa-modal'), 'modal still open')
  const stoppedCard = [...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000002/.test(node.textContent ?? ''))
  check('a stopped goal still shows its partial progress', /5\/9 AC/.test(stoppedCard?.textContent ?? ''),
    stoppedCard?.textContent?.slice(0, 120) ?? 'no stopped card')
  // D-07：已停止目标提供删除入口，确认框说明级联影响，提交 goal.delete 时带 confirm 与 requestId。
  const stoppedAgain = [...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000002/.test(node.textContent ?? ''))
  stoppedAgain?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const deleteButton = [...(rootElement.querySelector('.sa-ck-main')?.querySelectorAll('.sa-ck-head-actions button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '删除目标')
  deleteButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const deleteDialog = document.querySelector('.sa-modal')
  check('D-07：停止目标的删除确认框列出级联影响与不可恢复提示',
    Boolean(deleteButton) && Boolean(deleteDialog)
      && /删除这个目标/.test(deleteDialog?.textContent ?? '')
      && /收口 \d+ 张非终态工单/.test(deleteDialog?.textContent ?? '')
      && /归档工作流台账/.test(deleteDialog?.textContent ?? '')
      && /不可恢复/.test(deleteDialog?.textContent ?? ''),
    (deleteDialog?.textContent ?? 'no delete dialog').slice(0, 220))
  const deleteConfirm = [...(deleteDialog?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '确认删除')
  deleteConfirm?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(500)
  check('D-07：确认删除提交 goal.delete 且带 confirm 与 requestId',
    lastGoalAction?.id === 'G-000002' && lastGoalAction?.action === 'goal.delete'
      && lastGoalAction?.payload?.confirm === true
      && typeof lastGoalAction?.payload?.requestId === 'string' && lastGoalAction.payload.requestId.length > 8,
    JSON.stringify(lastGoalAction))
  // §13.3「新增范围走新目标并链接原目标证据」: the projection carries `from`, so the sheet has to show the origin and open it.
  const fromChip = rootElement.querySelector('.sa-ck-from')
  check('a goal cut from another one says so and links back to it (§13.3)',
    Boolean(fromChip) && /沿用自 G-000001/.test(fromChip?.textContent ?? ''), fromChip?.textContent ?? 'no origin chip')
  fromChip?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  check('the origin link opens the goal it came from',
    /G-000001/.test(rootElement.querySelector('.sa-ck-main .sa-ck-idline')?.textContent ?? ''),
    rootElement.querySelector('.sa-ck-main .sa-ck-idline')?.textContent?.slice(0, 80) ?? 'no id line')
  // §12: done is final. The sheet must not offer 叫停/改范围 on a closed goal, but the scope is still reusable.
  const doneGoal = [...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000005/.test(node.textContent ?? ''))
  doneGoal?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const doneMain = rootElement.querySelector('.sa-ck-main')
  const doneSheet = doneMain?.querySelector('.sa-ck-done.stop-sheet')
  const doneButtons = [...(doneMain?.querySelectorAll('button') ?? [])].map(node => (node.textContent ?? '').trim())
  check('a finished goal offers reuse and nothing that pretends it is still running',
    doneButtons.includes('沿用范围建新目标') && !doneButtons.includes('叫停') && !doneButtons.includes('改范围')
      && !doneButtons.includes('收口归档'), doneButtons.join('|'))
  check('a finished goal removes the done card and puts reuse at the right of next-step',
    !doneSheet && Boolean([...(doneMain?.querySelectorAll('.sa-ck-next button') ?? [])]
      .find(node => (node.textContent ?? '').trim() === '沿用范围建新目标'))
      && ![...(doneMain?.querySelectorAll('button') ?? [])]
        .find(node => (node.textContent ?? '').trim() === '沿用范围建新目标')?.closest('.sa-ck-head-actions')
      && !rootElement.querySelector('.sa-ck-head-actions button[aria-label="关闭"]'), doneButtons.join('|'))
  check('a finished goal states the round it completed in, not round N of M (§12)',
    /第 4 轮完成/.test(doneMain?.querySelector('.sa-ck-meta')?.textContent ?? '') && !/第 4 \/ 5 轮/.test(doneMain?.textContent ?? ''),
    doneMain?.querySelector('.sa-ck-meta')?.textContent?.slice(0, 200) ?? 'no meta row')
  check('a finished goal stops saying it is still autonomously advancing',
    Boolean(doneMain?.querySelector('.sa-ck-autonomy[data-ended="true"]'))
      && !/自主推进中/.test(doneMain?.textContent ?? ''),
    doneMain?.querySelector('.sa-ck-autonomy')?.textContent?.slice(0, 120) ?? 'no autonomy strip')
  check('AC-FIX-LEDGER-02 已完成目标不再重复渲染验收证据条、待人工确认空态与独立规格条',
    !doneMain?.querySelector('.sa-ck-evidence') && !doneMain?.querySelector('.sa-ck-spec')
      && !/待人工确认/.test(doneMain?.textContent ?? ''),
    `evidence=${Boolean(doneMain?.querySelector('.sa-ck-evidence'))} spec=${Boolean(doneMain?.querySelector('.sa-ck-spec'))}`)
  const backToGoal = [...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000001/.test(node.textContent ?? ''))
  backToGoal?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  // §13.1: an empty `scope` means the whole table, so the sheet must say that instead of showing no scope at all.
  const savedScopeItems = goalsState.items
  goalsState.items = [{ id: savedScopeItems[0].id, projection: { ...savedScopeItems[0].projection, scope: [] } }]
  tab('流水'); await sleep(400); tab('驾驶舱'); await sleep(800)
  // 抽屉默认关闭：点一行把带 meta 的详情打开。
  ;[...rootElement.querySelectorAll('.sa-ck2-row')][0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const scopeNone = rootElement.querySelector('.sa-ck-meta .sa-ck-scope-none')
  check('an empty scope says it follows the whole table instead of showing nothing (§13.1)',
    /沿用仓库的规格范围/.test(scopeNone?.textContent ?? ''), scopeNone?.textContent ?? 'no scope hint')
  goalsState.items = savedScopeItems
  tab('流水'); await sleep(400); tab('驾驶舱'); await sleep(800)
  {
    // The fixtures arrive in newest-first order already; give the oldest goal a newer createdAt and prove the table
    // re-sorts instead of merely preserving the Host's array order.
    const savedCreated = goalsState.items.map(item => item.projection.createdAt)
    goalsState.items[goalsState.items.length - 1].projection.createdAt = goalNow + 60_000
    tab('流水'); await sleep(400); tab('驾驶舱'); await sleep(800)
    rootElement.querySelector('.sa-ck2-chip[data-filter="all"]')?.click()
    await sleep(200)
    const resorted = [...rootElement.querySelectorAll('.sa-ck2-row')]
      .map(row => (row.textContent ?? '').match(/G-\d{6}/)?.[0] ?? '')
    check('a newer createdAt moves a goal to the top of the table',
      resorted[0] === 'G-000005', resorted.join(','))
    goalsState.items.forEach((item, index) => { item.projection.createdAt = savedCreated[index] })
    tab('流水'); await sleep(400); tab('驾驶舱'); await sleep(800)
    rootElement.querySelector('.sa-ck2-chip[data-filter="all"]')?.click()
    await sleep(200)
    ;[...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000001/.test(node.textContent ?? ''))
      ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(300)
  }
}
{
  // §5.3/§13.5: a self-bootstrapping goal offers the drafting ticket, the group nudge and the MR chase — and round 0,
  // because no convergence round has run yet.
  const bootGoal = [...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000003/.test(node.textContent ?? ''))
  bootGoal?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const main = rootElement.querySelector('.sa-ck-main')
  const mainText = main?.textContent ?? ''
  const buttons = [...(main?.querySelectorAll('button') ?? [])]
  const labels = buttons.map(node => (node.textContent ?? '').trim())
  check('a self-bootstrapping goal shows round 0 and the drafting routes (§5.3)',
    /第 0 轮 · 规格自举/.test(mainText) && /规格自举/.test(mainText)
      && labels.includes('建起草工单') && labels.includes('方法初始化')
      && labels.includes('在群里发一次') && labels.includes('催规格 MR'),
    labels.join('|'))
  ;[...(rootElement.querySelector('.sa-ck-main')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '在群里发一次')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  check('an ask that was really posted says so instead of opening the copy dialog',
    lastGoalAction?.action === 'spec.ask' && rootElement.querySelector('.sa-modal') === null
      && /已在群里发一次/.test(rootElement.querySelector('.sa-toast')?.textContent ?? ''),
    `${lastGoalAction?.action} toast=${(rootElement.querySelector('.sa-toast')?.textContent ?? '').slice(0, 40)}`)
  check('the missing AC table is named with the directory to fix',
    /规格文件不存在/.test(mainText) && /docs\/specs\/use-cases/.test(mainText), mainText.slice(0, 160))
  check('the merge step waits while the projection says the table is missing',
    !/is-done/.test(rootElement.querySelectorAll('.sa-ck-main .spec-step')[2]?.className ?? ''), 'merge step already done')
  // §5.3: the drafting Ticket the bootstrap card is waiting on has to be reachable from the workspace, not only named.
  // Put it in the queue before clicking so the spec.draft reload hands the new row to the card.
  goalsState.queue.push({ ticket: 'tkt_boot_draft', goal: 'G-000003', repo: primaryRepoId, state: 'queued',
    bot: 'claude', title: '起草用例规格：把导出的合计行对齐财务口径' })
  engine.state.tickets.tkt_boot_draft = {
    id: 'tkt_boot_draft', title: '起草用例规格：把导出的合计行对齐财务口径',
    body: '目标 G-000003 的用例规格起草。', status: 'queued', repoId: primaryRepoId, goalId: 'G-000003',
    createdAt: nowIso, updatedAt: nowIso, assignments: [], links: { branch: 'feature/tkt_boot_draft' },
  }
  buttons.find(node => (node.textContent ?? '').trim() === '建起草工单')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  check('the drafting button posts spec.draft with the goal it belongs to',
    lastGoalAction?.id === 'G-000003' && lastGoalAction?.action === 'spec.draft',
    JSON.stringify(lastGoalAction))
  const refreshGoal = async id => {
    ;[...rootElement.querySelectorAll('.sa-ck2-row')].find(node => new RegExp(id).test(node.textContent ?? ''))
      ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(300)
  }
  await refreshGoal('G-000001')
  await refreshGoal('G-000003')
  const bootTicketLink = [...(rootElement.querySelector('.sa-ck-main')?.querySelectorAll('.spec-step button') ?? [])]
    .find(node => /tkt_boot_draft/.test(node.textContent ?? ''))
  check('the bootstrap drafting ticket opens from the workspace card',
    /打开工单 tkt_boot_draft/.test(bootTicketLink?.textContent ?? ''), bootTicketLink?.textContent ?? 'missing')
  bootTicketLink?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  const bootTicketDrawer = rootElement.querySelector('.sa-ticket-drawer')
  check('the bootstrap ticket link opens the Ticket drawer',
    /tkt_boot_draft/.test(bootTicketDrawer?.textContent ?? '')
      && /起草用例规格/.test(bootTicketDrawer?.textContent ?? ''),
    (bootTicketDrawer?.textContent ?? '').slice(0, 120))
  bootTicketDrawer?.querySelector('.icon-btn')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  ;[...(rootElement.querySelector('.sa-ck-main')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '方法初始化')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  check('the method-init button posts method.init for the bootstrap goal',
    lastGoalAction?.id === 'G-000003' && lastGoalAction?.action === 'method.init',
    JSON.stringify(lastGoalAction))
  goalsState.queue = goalsState.queue.filter(row => row.ticket !== 'tkt_boot_draft')
  delete engine.state.tickets.tkt_boot_draft
  const back = [...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000001/.test(node.textContent ?? ''))
  back?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const bootstrapAgain = [...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000003/.test(node.textContent ?? ''))
  bootstrapAgain?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  ;[...(rootElement.querySelector('.sa-ck-main')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '催规格 MR')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  // A posted nudge is done: no copy dialog for a line the group already read (§13.6).
  check('a nudge that was really posted says so instead of offering to re-post it',
    lastGoalAction?.action === 'spec.nudge' && rootElement.querySelector('.sa-modal') === null
      && /已催规格 MR/.test(rootElement.querySelector('.sa-toast')?.textContent ?? ''),
    `${JSON.stringify(lastGoalAction)} toast=${(rootElement.querySelector('.sa-toast')?.textContent ?? '').slice(0, 40)}`)
  // No chat client: the toast says it was only recorded, and the sentence it refers to is what the panel hands over —
  // 「请把这句发到群里」 with nothing to copy was the bug (1.5.273).
  nudgeUnsent = true
  ;[...(rootElement.querySelector('.sa-ck-main')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '催规格 MR')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  const nudgeModal = rootElement.querySelector('.sa-modal')
  check('a nudge with no chat client hands over the sentence it could not post',
    lastGoalAction?.action === 'spec.nudge' && /催一下规格 MR/.test(nudgeModal?.textContent ?? '')
      && /已记下催办/.test(rootElement.querySelector('.sa-toast')?.textContent ?? ''),
    `${JSON.stringify(lastGoalAction)} modal=${(nudgeModal?.textContent ?? '').slice(0, 80)}`)
  ;[...(rootElement.querySelectorAll('.sa-modal button') ?? [])]
    .find(node => /关闭|Close/.test((node.textContent ?? '').trim()))
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  nudgeUnsent = false
  // §13.6/prototype `spec-ac`: the sheet lists the AC rows with their evidence type. This fixture's goal has no parsed
  // table, so put three AC on it for a moment, re-render, and read them back.
  const bootstrapSpecs = goalsState.items[2].projection.specs
  const savedSpecs = { ...bootstrapSpecs }
  Object.assign(bootstrapSpecs, { state: 'ok', acCount: 3, byType: { 单测: [0, 2], 人工: [0, 1] },
    acs: [{ id: 'AC-ORD-001', title: '订单金额两位小数', type: '单测' },
      { id: 'AC-ORD-002', title: '负数订单不导出', type: '单测' },
      { id: 'AC-ORD-005', title: '财务确认合计', type: '人工' }] })
  await clickByText('流水')
  await sleep(300)
  await clickByText('驾驶舱')
  await sleep(300)
  ;[...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000003/.test(node.textContent ?? ''))
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const acRows = [...(rootElement.querySelector('.sa-ck-main')?.querySelectorAll('.spec-ac-row') ?? [])]
  check('the bootstrap sheet lists the AC the group is confirming (§13.6)',
    acRows.length === 3 && /AC-ORD-001/.test(acRows[0]?.textContent ?? '')
      && acRows.some(row => /人工/.test(row.textContent ?? '')),
    acRows.map(row => (row.textContent ?? '').trim()).join(' | '))
  // §13.3: once the projection says the table parsed, the merge step is not「还没合入」any more — it names the digest the
  // goal recorded, in the window before the next tick turns the goal into convergence.
  const mergeStep = rootElement.querySelectorAll('.sa-ck-main .spec-step')[2]
  check('a merged table moves the merge step to done and shows its digest (§13.3)',
    /is-done/.test(mergeStep?.className ?? '') && /已合入 docs\/specs\/use-cases/.test(mergeStep?.textContent ?? ''),
    mergeStep?.textContent ?? 'no merge step')
  // §13.6's wording: the sheet must say the SAME goal turns into convergence, and a table longer than the twelve rows the
  // card shows must admit how many are missing instead of reading as the whole list.
  const sheetText = rootElement.querySelector('.sa-ck-main')?.textContent ?? ''
  check('the bootstrap sheet says the same goal turns into convergence, not into "loop" (§13.6)',
    /同一目标转收敛/.test(sheetText) && !/转 loop/.test(sheetText), sheetText.slice(0, 200))
  Object.assign(bootstrapSpecs, { state: 'ok', acCount: 14, byType: { 单测: [0, 14] },
    acs: Array.from({ length: 14 }, (_, index) => ({ id: `AC-ORD-${String(index + 1).padStart(3, '0')}`,
      title: `范围里的第 ${index + 1} 条`, type: '单测' })) })
  await clickByText('流水')
  await sleep(300)
  await clickByText('驾驶舱')
  await sleep(300)
  ;[...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000003/.test(node.textContent ?? ''))
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const longHead = rootElement.querySelector('.sa-ck-main .spec-ac-head')?.textContent ?? ''
  check('a long bootstrap AC list says how many it left off (§13.6)',
    /另有 2 条不在卡上/.test(longHead) && (rootElement.querySelectorAll('.sa-ck-main .spec-ac-row') ?? []).length === 12,
    longHead)
  Object.assign(bootstrapSpecs, savedSpecs)
  // §13.6: 收到 is the acknowledgment step 2 waits for — once the projection carries it, the step reads done.
  goalsState.items[2].projection.ackedAt = 1700000000
  await clickByText('流水')
  await sleep(300)
  await clickByText('驾驶舱')
  await sleep(300)
  ;[...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000003/.test(node.textContent ?? ''))
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const groupStep = [...(rootElement.querySelectorAll('.sa-ck-main .spec-step') ?? [])]
    .find(node => /群里确认 AC/.test(node.textContent ?? ''))
  check('an acknowledged bootstrap card marks the group step done (§13.6)',
    /is-done/.test(groupStep?.className ?? '') && /已回「收到」/.test(groupStep?.textContent ?? ''),
    `${groupStep?.className ?? 'missing'} · ${(groupStep?.textContent ?? '').slice(0, 60)}`)
  goalsState.items[2].projection.ackedAt = null
  // The package assertions that follow run on the closed goal, so leave the sheet where it started.
  const backToGoal = [...rootElement.querySelectorAll('.sa-ck2-row')].find(node => /G-000001/.test(node.textContent ?? ''))
  backToGoal?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
}
{
  // issue 07: the bottom group composer is gone; the header 补充意见 opens a modal with presets, textarea and history.
  check('the goal page no longer renders a persistent bottom group composer',
    !rootElement.querySelector('.sa-ck-composer') && !/群内通道/.test(rootElement.textContent ?? ''), 'bottom composer present')
  const openNote = [...rootElement.querySelectorAll('.sa-ck-main .sa-ck-head-actions button')]
    .find(node => (node.textContent ?? '').trim() === '补充意见')
  openNote?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const noteModal = document.querySelector('.sa-modal')
  // §13.9: the prototype seeds the composer with its two preset sentences instead of asking for a kind first.
  const presetContinue = [...(noteModal?.querySelectorAll('.sa-ck-presets button') ?? [])]
    .find(node => /默认继续/.test(node.textContent ?? ''))
  presetContinue?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const seeded = noteModal?.querySelector('.correction-field textarea')
  check('the default-continue preset seeds the composer', (seeded?.value ?? '') === '默认继续，有异议再说', seeded?.value ?? '')
  const presetNegate = [...(noteModal?.querySelectorAll('.sa-ck-presets button') ?? [])]
    .find(node => /不对，因为/.test(node.textContent ?? ''))
  presetNegate?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(150)
  check('the no-because preset clears the box for the reason', (noteModal?.querySelector('.correction-field textarea')?.value ?? '') === '', '')
  // Back to the augment kind before the typed-note check: that assertion is about posting, not about the last preset.
  presetContinue?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(150)
  const composer = noteModal?.querySelector('.correction-field textarea')
  check('the note modal keeps kind presets, the correction field and footer actions',
    Boolean(noteModal?.querySelector('.sa-ck-comment .sa-ck-presets'))
      && Boolean(noteModal?.querySelector('.correction-field textarea'))
      && Boolean(noteModal?.querySelector('.modal-actions button'))
      && !rootElement.querySelector('.sa-ck-composer'),
    noteModal?.textContent?.slice(0, 160) ?? 'no note modal')
  // §13.9/prototype: the collab chain is interactive — a node opens a drawer listing the participants as member rows.
  const collabNode = rootElement.querySelector('.sa-main .collab .node')
  check('the collab chain offers its nodes as dialogs', Boolean(collabNode) && collabNode.getAttribute('aria-haspopup') === 'dialog', collabNode?.outerHTML?.slice(0, 120) ?? 'no node')
  collabNode?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  // The drawer escapes the page scroller but stays inside the plugin-owned surface.
  const membersDrawer = rootElement.querySelector('.sa-surface > .sa-ck-drawer .sa-members-drawer')
  check('a collab node opens the participant drawer with member rows',
    Boolean(membersDrawer) && (membersDrawer.querySelectorAll('.member-row .member-row-name').length ?? 0) >= 1
      && Boolean(membersDrawer.querySelector('.member-row .member-row-desc')),
    membersDrawer?.textContent?.slice(0, 120) ?? 'no members drawer')
  membersDrawer?.querySelector('.drawer-head button')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const recordButton = () => [...(noteModal?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '记下意见')
  // The toast is transient (it unmounts on a timer), so a later DOM read can miss it even though it was shown. Capture
  // it while polling: on a slow shared runner one long render can hide it between two fixed sleeps. A CI-only flake
  // showed the action landing but the toast read back empty; capturing the moment is what the assertion wants anyway.
  const captureToast = async (timeout = 10_000) => {
    const started = Date.now()
    let seen = ''
    while (Date.now() - started < timeout) {
      const toast = window.document.querySelector('.sa-toast')
      if (toast) { seen = toast.textContent ?? ''; if (/已记下/.test(seen)) return seen }
      await sleep(20)
    }
    return seen
  }
  // The preset seeded the box; clear it so the inert check below is about an empty composer again.
  const resetKey = Object.keys(composer ?? {}).find(key => key.startsWith('__reactProps'))
  resetKey ? composer[resetKey].onChange({ target: { value: '' } }) : undefined
  await sleep(150)
  check('the composer stays inert until a note is typed', recordButton()?.disabled === true, '')
  const propsKey = resetKey
  propsKey ? composer[propsKey].onChange({ target: { value: '先修金额列，再补合计行' } }) : undefined
  await sleep(150)
  check('a typed note enables 记一条', recordButton()?.disabled === false, String(recordButton()?.disabled))
  recordButton()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  // The acknowledgement is a promise round-trip and then a toast; CI can take far longer than a fixed sleep, so wait for
  // either signal instead of racing it (this assertion used to flake on the shared runner).
  await waitFor(
    () => lastGoalAction?.payload?.text === '先修金额列，再补合计行',
    { timeout: 5_000, reason: 'correction acknowledged' })
  const toastText = await captureToast()
  check('记一条 posts the goal correction action',
    lastGoalAction?.action === 'correction.create' && lastGoalAction?.payload?.kind === 'augment'
      && lastGoalAction?.payload?.text === '先修金额列，再补合计行', JSON.stringify(lastGoalAction))
  check('the correction is acknowledged', toastText.includes('已记下'),
    toastText || text().replace(/\s+/g, ' ').slice(-120))
}
{
  // §8: 成果包 is the person-facing package — 要求 / 达成 / 证据, all read off the projection, no new endpoint.
  const pkgButton = [...rootElement.querySelectorAll('.sa-main button')]
    .find(node => (node.textContent ?? '').trim() === '成果包')
  check('the composer offers the deliverable package', Boolean(pkgButton), '')
  pkgButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  const pkg = rootElement.querySelector('.sa-modal')
  const pkgText = pkg?.textContent ?? ''
  const pkgRows = [...(pkg?.querySelectorAll('.sa-ck-package-table tbody tr[data-ac-id]') ?? [])]
  const pkgHeaders = [...(pkg?.querySelectorAll('.sa-ck-package-table thead th') ?? [])].map(node => (node.textContent ?? '').trim())
  check('the deliverable package is an AC checklist with scope, verdict and evidence columns',
    ['编号', '要求', '结论', '证据'].every(label => pkgHeaders.includes(label))
      && pkgRows.length >= 2 && /成果包范围：UC-100/.test(pkgText)
      && /AC 24 \/ 29/.test(pkgText) && /第 2 \/ 5 轮/.test(pkgText)
      && Boolean(pkg?.querySelector('.sa-copy-btn'))
      && Boolean(pkg?.querySelector('a[href="https://uat.example.test/runs/7"]')), pkgText.slice(0, 240))
  // §5.4: each AC's evidence carries the backend label (a Ticket that opens it, or what the person checked).
  check('the package puts each AC on one row and keeps the backend evidence labels',
    new Set(pkgRows.map(row => row.dataset.acId)).size === pkgRows.length
      && /tkt_demo_running/.test(pkg?.querySelector('tr[data-ac-id="AC-1"]')?.textContent ?? '')
      && [...(pkg?.querySelectorAll('tr[data-ac-id="AC-1"] .sa-ck-package-open') ?? [])]
        .some(node => (node.textContent ?? '').trim() === 'tkt_demo_running')
      && [...(pkg?.querySelectorAll('tr[data-ac-id="AC-1"] .sa-ck-package-open') ?? [])]
        .some(node => (node.textContent ?? '').trim() === 'AC-1 · 单测')
      && pkg?.querySelector('tr[data-ac-id="AC-1"] a[href="https://uat.example.test/runs/7"]')
      && pkg?.querySelector('tr[data-ac-id="ac_manual_1"] .sa-ck-package-open')?.textContent === '对着导出文件核过合计行',
    `${pkgRows.map(row => row.dataset.acId).join(',')} · ${[...(pkg?.querySelectorAll('tr[data-ac-id="AC-1"] .sa-ck-package-open') ?? [])].map(node => node.textContent).join('|')} · ${pkg?.querySelector('tr[data-ac-id="ac_manual_1"] .sa-ck-package-open')?.textContent ?? 'no-manual'}`)
  check('the package keeps process numbers in a collapsed meta section',
    Boolean(pkg?.querySelector('details.sa-ck-package-meta'))
      && !pkg?.querySelector('details.sa-ck-package-meta')?.hasAttribute('open'),
    pkg?.querySelector('details.sa-ck-package-meta')?.outerHTML?.slice(0, 120) ?? 'no meta')
  rootElement.ownerDocument.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(200)
  check('the deliverable package closes with Escape', !rootElement.querySelector('.sa-modal'), 'still open')
  // AC-FIX-LEDGER-03: an internal AC link closes the modal and drills into the AC ledger row (visible outside the dialog).
  const reopened = [...rootElement.querySelectorAll('.sa-main button')]
    .find(node => (node.textContent ?? '').trim() === '成果包')
  reopened?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const manualLink = rootElement.querySelector('.sa-modal tr[data-ac-id="ac_manual_1"] .sa-ck-package-open')
  manualLink?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(500)
  const focusedAcRow = rootElement.querySelector('.sa-ck-ac-ledger [data-ac-id="ac_manual_1"]')
  check('the package internal AC link closes the dialog and highlights the ledger row',
    !rootElement.querySelector('.sa-modal') && Boolean(manualLink)
      && focusedAcRow?.classList.contains('is-highlighted') === true,
    focusedAcRow?.className ?? 'no ledger row')
  // Clicking an AC evidence link drills into the ledger inside the goal drawer. The jump must move only that drawer:
  // `scrollIntoView` used to scroll every ancestor too and push the whole DSH shell up, leaving a blank band below.
  const reopenedAgain = [...rootElement.querySelectorAll('.sa-main button')]
    .find(node => (node.textContent ?? '').trim() === '成果包')
  reopenedAgain?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const drawer = rootElement.querySelector('.sa-ck2-drawer-body')
  const nextManualLink = rootElement.querySelector('.sa-modal tr[data-ac-id="ac_manual_1"] .sa-ck-package-open')
  const nextAcRow = rootElement.querySelector('.sa-ck-ac-ledger [data-ac-id="ac_manual_1"]')
  const restoreGeometry = []
  const stubGeometry = (node, key, value) => {
    const own = Object.prototype.hasOwnProperty.call(node, key)
    const previous = Object.getOwnPropertyDescriptor(node, key)
    Object.defineProperty(node, key, { configurable: true, value })
    restoreGeometry.push(() => { if (own) Object.defineProperty(node, key, previous); else delete node[key] })
  }
  const originalScrollIntoView = window.Element.prototype.scrollIntoView
  let scrollCalls = 0
  const hostFrame = { scrollTop: 0 }
  window.Element.prototype.scrollIntoView = function () { scrollCalls += 1; hostFrame.scrollTop += 184.5 }
  const scrollTos = []
  if (drawer && nextAcRow) {
    drawer.scrollTop = 0
    stubGeometry(drawer, 'clientHeight', 400)
    stubGeometry(drawer, 'scrollHeight', 2000)
    stubGeometry(drawer, 'scrollTo', options => { scrollTos.push(options); drawer.scrollTop = options.top })
    stubGeometry(drawer, 'getBoundingClientRect', () => ({ top: 100, bottom: 500, height: 400, left: 0, right: 800, width: 800, toJSON() {} }))
    stubGeometry(nextAcRow, 'getBoundingClientRect', () => ({ top: 900, bottom: 930, height: 30, left: 0, right: 800, width: 800, toJSON() {} }))
  }
  nextManualLink?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(1200)
  check('an AC evidence link scrolls the goal drawer, never the host frame',
    Boolean(drawer) && Boolean(nextManualLink) && Boolean(nextAcRow) && scrollCalls === 0 && hostFrame.scrollTop === 0
      && scrollTos.length > 0 && Math.abs(drawer.scrollTop - 615) <= 1,
    `drawer=${Boolean(drawer)} link=${Boolean(nextManualLink)} row=${Boolean(nextAcRow)} calls=${scrollCalls} hostScrollTop=${hostFrame.scrollTop} scrollTos=${JSON.stringify(scrollTos)} drawerScrollTop=${drawer?.scrollTop}`)
  for (const undo of restoreGeometry) undo()
  window.Element.prototype.scrollIntoView = originalScrollIntoView
}
{
  const newButton = [...rootElement.querySelectorAll('.sa-ck2-bar button')]
    .find(node => (node.textContent ?? '').trim() === '新建目标')
  newButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(600)
  const modal = rootElement.querySelector('.sa-modal')
  check('新建目标 opens a draft form with objective, repo, env and scope',
    Boolean(modal) && ['仓库', '环境', '范围'].every(label => (modal.textContent ?? '').includes(label)),
    (modal?.textContent ?? '').slice(0, 160))
  const notifyField = [...(modal?.querySelectorAll('label.sa-field') ?? [])]
    .find(node => (node.textContent ?? '').includes('通知群'))
  const notifyOptions = [...(notifyField?.querySelectorAll('select option') ?? [])].map(node => node.textContent ?? '')
  check('issue 01/02: 新建目标 selects only watched chats bound to the chosen repository',
    notifyOptions.includes('不发群通知')
      && notifyOptions.filter(label => /^演示群 [AB]/.test(label)).length === 1, notifyOptions.join('|'))
  const objective = modal?.querySelector('textarea')
  const setControlled = (node, value) => {
    const key = Object.keys(node).find(name => name.startsWith('__reactProps'))
    node[key].onChange({ target: { value } })
  }
  if (objective) setControlled(objective, '把导出金额补上合计行')
  await sleep(120)
  const autonomyBox = modal?.querySelector('input[type="checkbox"]')
  const autonomyKey = autonomyBox && Object.keys(autonomyBox).find(name => name.startsWith('__reactProps'))
  if (autonomyBox) autonomyBox[autonomyKey].onChange({ target: { checked: true } })
  await sleep(150)
  const draftButton = [...(rootElement.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '查看确认卡')
  draftButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(800)
  const draftModal = rootElement.querySelector('.sa-modal')
  check('查看确认卡 sends the objective and shows the parsed spec',
    lastGoalDraftRequest?.objective === '把导出金额补上合计行' && lastGoalDraftRequest?.autonomy === true
      && /docs\/specs\/uc-300\.md · 5 AC/.test(draftModal?.textContent ?? '')
      // §13.6: the scope names the use case, not only its id.
      && /UC-EXP · 导出合计行 · 5 条/.test(draftModal?.textContent ?? '')
      // §13.6: the card states the automation the group agrees to (merge + acceptance), not just the caps.
      && /合入：人工合并 · 验收：部署 UAT 后算过/.test(draftModal?.textContent ?? '')
      // A complete table is not bootstrapping: the card must not promise a drafting ticket it will never need.
      && !/自举：/.test(draftModal?.textContent ?? ''),
    `${JSON.stringify(lastGoalDraftRequest)?.slice(0, 200)} | ${(draftModal?.textContent ?? '').slice(0, 200)}`)
  // §13.6: the card lists what is about to be frozen — grouped by evidence type, id + title per row.
  const acTable = draftModal?.querySelector('.ac-table')
  const acRows = [...(acTable?.querySelectorAll('.ac-row') ?? [])]
  const acGroups = [...(acTable?.querySelectorAll('.ac-group-head') ?? [])].map(node => (node.textContent ?? '').trim())
  // §5.3: the qualification material is what a person judges the draft by — coverage, type mix, and how much of it a
  // machine may never settle.
  const reportText = draftModal?.querySelector('.confirm-report')?.textContent ?? ''
  check('the confirmation card hands over qualification material, not just a row count (§5.3)',
    /合格线材料/.test(reportText) && /覆盖 UC：1 个/.test(reportText)
      && /单测 2 · 契约 1 · UAT 1 · 人工 1/.test(reportText) && /人工 AC 1 条/.test(reportText),
    reportText.slice(0, 240))
  check('the confirmation card lists the ACs it is about to freeze',
    acRows.length === 5 && acGroups.length === 4
      && /AC-EXP-005/.test(acRows.map(row => row.textContent).join(' '))
      && acGroups.some(group => /^单测2 条$/.test(group.replace(/\s+/g, ' ')))
      && acGroups.some(group => /^人工1 条$/.test(group.replace(/\s+/g, ' '))),
    `${acRows.length} rows · ${acGroups.join(' / ')}`)
  // §13.6 必含「完成条件」: the card names what done means, not only the caps.
  const cardText = draftModal?.textContent ?? ''
  check('the confirmation card states the completion conditions (§13.6)',
    /完成条件/.test(cardText) && /UAT 部署成功/.test(cardText) && /范围内 AC 全部有通过证据/.test(cardText),
    cardText.slice(0, 300))
  // §13.6: the card is the prototype's `confirm-card`, not a bullet list — a `confirm-grid` of what is being frozen
  // (repo/env, mode, scope, spec) plus a `confirm-foot` with the round/ticket caps.
  const confirmGrid = draftModal?.querySelector('.confirm-grid')
  const confirmRows = [...(confirmGrid?.querySelectorAll(':scope > div > span') ?? [])].map(node => (node.textContent ?? '').trim())
  check('the confirmation card reads as the prototype confirm-card (confirm-grid + confirm-foot)',
    Boolean(confirmGrid) && ['仓库', '模式', '用例规格'].every(label => confirmRows.includes(label))
      && confirmRows.some(label => label.startsWith('范围'))
      && /预计 5 轮内、最多 8 单/.test(draftModal?.querySelector('.confirm-foot')?.textContent ?? ''),
    `${confirmRows.join(' / ')}`)
  check('autonomy toggle and preflight are shown on the confirmation card',
    draftModal?.querySelector('.sa-ck-autonomy-card[data-autonomy="on"]')
      && /自主推进中/.test(draftModal?.querySelector('.sa-ck-autonomy-card')?.textContent ?? '')
      && /自主推进预检/.test(draftModal?.querySelector('.sa-preflight')?.textContent ?? '')
      && /人工 AC 将在验证阶段停下/.test(draftModal?.textContent ?? ''),
    (draftModal?.querySelector('.sa-preflight')?.textContent ?? '').slice(0, 200))
  const methodCardText = draftModal?.textContent ?? ''
  const scenarioKindTitles = [...(draftModal?.querySelectorAll('.sa-ck-list li .chip') ?? [])].map(node => node.getAttribute('title'))
  check('the confirmation card shows method, SPEC, risk, scenarios, checks and pending items',
    /方法/.test(methodCardText) && /sa-method@1 · enforce/.test(methodCardText) && /风险：M/.test(methodCardText)
      && /digest method-ui/.test(methodCardText)
      && /SPEC 列表/.test(methodCardText) && /docs\/specs\/uc-300\.md · v1\.0\.0 · approved · 风险 M/.test(methodCardText)
      && /场景/.test(methodCardText) && /UC-EXP-INV-01/.test(methodCardText)
      && /证据：单测/.test(methodCardText) && /证据：契约/.test(methodCardText)
      && scenarioKindTitles.includes('正常场景') && scenarioKindTitles.includes('异常边界场景') && scenarioKindTitles.includes('不变式场景')
      && /适用检查/.test(methodCardText) && /规格检查/.test(methodCardText) && /npm run lint/.test(methodCardText)
      && /未决\/缺口/.test(methodCardText) && /1 条 AC 缺少预期结果/.test(methodCardText)
      && draftModal?.querySelector('.ac-status .chip.outline')?.getAttribute('title') === '正常场景',
    methodCardText.slice(0, 500))
  const startButton = [...(rootElement.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '确认启动')
  startButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(600)
  check('确认启动 posts the draft and announces the new goal',
    Boolean(lastGoalStartRequest?.draft) && lastGoalStartRequest?.draft?.autonomy === true
      && /已启动目标/.test(text()), JSON.stringify(lastGoalStartRequest)?.slice(0, 160))
  check('the new-goal modal closes once the goal starts', !rootElement.querySelector('.sa-modal'), 'modal still open')
}
{
  const click = async (scope, title) => {
    const button = [...scope.querySelectorAll('button')].find(node => node.textContent.trim() === title)
    button?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(600)
  }
  await click(rootElement.querySelector('.sa-ck2-bar'), '新建目标')
  const modal = () => rootElement.querySelector('.sa-modal')
  const change = async (selector, value) => {
    const field = modal()?.querySelector(selector)
    const key = field && Object.keys(field).find(name => name.startsWith('__reactProps'))
    if (key) field[key].onChange({ target: typeof value === 'boolean' ? { checked: value } : { value } })
    await sleep(100)
  }
  check('UAT grant controls are hidden for ordinary repos', !modal()?.querySelector('[data-field=uat-enable]'), '')
  await change('select', 'ml-ebs')
  const enabled = modal()?.querySelector('[data-field=uat-enable]')
  check('ml-ebs local UAT requires explicit consent', Boolean(enabled) && !enabled.checked && !modal()?.querySelector('[data-field=uat-ids]'), '')
  await change('textarea', '验证测试数据')
  await change('[data-field=uat-enable]', true)
  check('dev acceptance is opt-in', modal()?.querySelector('[data-field=acceptance-only]')?.checked === false, '')
  await change('[data-field=acceptance-only]', true)
  await change('[data-field=source-task]', JSON.stringify({ taskId: 'TASK-261125-00325', revision: '1', digest: 'a'.repeat(64),
    slices: [{ id: 'config', uc: 'UC-IMPORT-005', acIds: ['AC-IMPORT-016'] }] }))
  await change('[data-field=business-uat]', true)
  await change('[data-field=remaining-only]', true)
  check('business UAT and remaining checklist can be selected for pure acceptance',
    modal()?.querySelector('[data-field=business-uat]')?.checked && modal()?.querySelector('[data-field=remaining-only]')?.checked, '')
  await change('[data-field=remaining-only]', false)
  await change('[data-field=uat-ids]', 'AC-IMPORT-016')
  await change('[data-field=uat-data]', '../unsafe')
  await click(modal(), '查看确认卡')
  check('unsafe data references never reach the draft', !lastGoalDraftRequest?.uatPermissions && Boolean(modal()?.querySelector('.sa-error')), '')
  await change('[data-field=uat-data]', 'fixtures/uat')
  await change('[data-field=uat-write]', true)
  await click(modal(), '查看确认卡')
  check('dev acceptance sends the task checklist', lastGoalDraftRequest?.acceptanceOnly === true
    && lastGoalDraftRequest.sourceTask?.slices[0].uc === 'UC-IMPORT-005', '')
  const permissions = lastGoalDraftRequest?.uatPermissions
  check('UAT grant is explicit and shown on the draft card',
    permissions?.enabled && permissions.environment === 'uat' && permissions.testDataRef === 'fixtures/uat'
      && permissions.accountRefs.join(',') === 'business:0001911,audit:admin,admin:admin,unauthorized:0001911'
      && permissions.allowedActions.includes('cux-test-write') && lastGoalDraftRequest.maxTickets === 20
      && /AC-IMPORT-016/.test(modal()?.querySelector('[data-field=uat-confirm]')?.textContent ?? ''), '')
  await click(modal(), '确认启动')
  check('opening a goal reuses the reviewed grant verbatim', Boolean(permissions)
    && JSON.stringify(lastGoalStartRequest?.draft?.uatPermissions) === JSON.stringify(permissions), '')
}

{
  const newButton = [...rootElement.querySelectorAll('.sa-ck2-bar button')]
    .find(node => (node.textContent ?? '').trim() === '新建目标')
  newButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(600)
  const modal = rootElement.querySelector('.sa-modal')
  const modeField = [...(modal?.querySelectorAll('label.sa-field') ?? [])]
    .find(node => (node.textContent ?? '').includes('模式'))
  const modeSelect = modeField?.querySelector('select')
  const modeKey = modeSelect && Object.keys(modeSelect).find(name => name.startsWith('__reactProps'))
  if (modeSelect) modeSelect[modeKey].onChange({ target: { value: 'delivery' } })
  await sleep(150)
  const hintDelivery = modal?.textContent ?? ''
  check('New Goal: delivery mode explains that an empty scope is for new capabilities outside the AC table',
    /交付型可以留空范围/.test(hintDelivery) && /现有 UC\/AC 不计入本目标/.test(hintDelivery),
    hintDelivery.slice(0, 300))
  const objective = [...(rootElement.querySelector('.sa-modal')?.querySelectorAll('textarea') ?? [])][0]
  const objKey = objective && Object.keys(objective).find(name => name.startsWith('__reactProps'))
  if (objective) objective[objKey].onChange({ target: { value: '交付型新能力：实现 GL 只读查询' } })
  await sleep(150)
  const draftButton = [...(rootElement.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '查看确认卡')
  draftButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(800)
  const deliveryDraft = rootElement.querySelector('.sa-modal')
  const deliveryText = deliveryDraft?.textContent ?? ''
  check('Delivery confirmation card hides existing ACs and says acceptance is merge/deploy, not per-AC',
    lastGoalDraftRequest?.mode === 'delivery' && JSON.stringify(lastGoalDraftRequest?.scope) === '[]'
      && /未限定（交付型，按合并与部署验收）/.test(deliveryText) && /交付型：不逐条核对 AC/.test(deliveryText)
      && !/沿用仓库的规格范围/.test(deliveryText)
      && !/范围内 AC 全部有通过证据/.test(deliveryText) && !/人工 AC/.test(deliveryText)
      && !deliveryDraft?.querySelector('.ac-table') && !deliveryDraft?.querySelector('.confirm-report')
      && !/docs\/specs\/uc-300\.md · 5 AC/.test(deliveryText),
    `${JSON.stringify(lastGoalDraftRequest)} | ${deliveryText.slice(0, 400)}`)
  const cancel = [...(deliveryDraft?.querySelectorAll('button') ?? [])].find(node => (node.textContent ?? '').trim() === '返回修改')
  cancel?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const close = [...(rootElement.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])].find(node => (node.textContent ?? '').trim() === '取消')
  close?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
}
{
  const newButton = [...rootElement.querySelectorAll('.sa-ck2-bar button')]
    .find(node => (node.textContent ?? '').trim() === '新建目标')
  newButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(600)
  const modal = rootElement.querySelector('.sa-modal')
  const objective = modal?.querySelector('textarea')
  const objectiveKey = objective && Object.keys(objective).find(name => name.startsWith('__reactProps'))
  if (objective) objective[objectiveKey].onChange({ target: { value: '自动匹配规格演示：GL 只读查询能力' } })
  await sleep(150)
  const draftButton = [...(modal?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '查看确认卡')
  draftButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(800)
  const matchedDraft = rootElement.querySelector('.sa-modal')
  const matchedText = matchedDraft?.textContent ?? ''
  check('auto-matched goal draft shows the matched spec and its terms, with an empty scope request',
    lastGoalDraftRequest?.objective === '自动匹配规格演示：GL 只读查询能力'
      && JSON.stringify(lastGoalDraftRequest?.scope) === '[]'
      && /已按目标自动匹配规格/.test(matchedText)
      && /UC-GL-QUERY-001 GL 授权范围内的日记账只读查询/.test(matchedText)
      && /gl \/ 只读 \/ 查询/.test(matchedText),
    `${JSON.stringify(lastGoalDraftRequest)?.slice(0, 160)} | ${matchedText.slice(0, 400)}`)
  const close = [...(matchedDraft?.querySelectorAll('button') ?? [])].find(node => (node.textContent ?? '').trim() === '返回修改')
  close?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const cancelModal = [...(rootElement.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])].find(node => (node.textContent ?? '').trim() === '取消')
  cancelModal?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
}
{
  // Method preflight (UC-METHOD-CONTRACT): enforce + incomplete spec-v1 blocks starting; shadow only warns.
  const newButton = [...rootElement.querySelectorAll('.sa-ck2-bar button')]
    .find(node => (node.textContent ?? '').trim() === '新建目标')
  newButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(600)
  const modal = rootElement.querySelector('.sa-modal')
  const objective = modal?.querySelector('textarea')
  const key = objective && Object.keys(objective).find(name => name.startsWith('__reactProps'))
  check('autonomy shows a workflow-dependent endpoint', /交付终点见确认卡/.test(modal?.textContent ?? ''))
  if (key) objective[key].onChange({ target: { value: '方法阻断的目标' } })
  await sleep(150)
  const draftButton = [...(rootElement.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '查看确认卡')
  draftButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(800)
  const blockedModal = rootElement.querySelector('.sa-modal')
  const startButton = [...(blockedModal?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '确认启动')
  check('an enforce method blocker disables starting and explains how to proceed',
    blockedModal?.querySelector('.sa-error[role="alert"]')?.textContent?.includes('方法预检阻断') === true
      && startButton?.disabled === true
      && /合规|规格不完整/.test(blockedModal?.textContent ?? ''),
    (blockedModal?.textContent ?? '').slice(0, 300))
  rootElement.querySelector('.sa-modal')?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(300)
}
{
  // High-risk spec + autonomy (UC-METHOD-CONTRACT): riskBlocked shows the allowHighRisk alert and disables starting.
  const openButton = [...rootElement.querySelectorAll('.sa-ck2-bar button')]
    .find(node => (node.textContent ?? '').trim() === '新建目标')
  openButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(600)
  const modal = rootElement.querySelector('.sa-modal')
  const objective = modal?.querySelector('textarea')
  const key = objective && Object.keys(objective).find(name => name.startsWith('__reactProps'))
  if (key) objective[key].onChange({ target: { value: '高风险自主推进' } })
  await sleep(150)
  const box = modal?.querySelector('input[type="checkbox"]')
  const boxKey = box && Object.keys(box).find(name => name.startsWith('__reactProps'))
  if (box) box[boxKey].onChange({ target: { checked: true } })
  await sleep(150)
  const draftButton = [...(rootElement.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '查看确认卡')
  draftButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(800)
  const riskyModal = rootElement.querySelector('.sa-modal')
  const startButton = [...(riskyModal?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '确认启动')
  check('a high-risk spec with autonomy disables starting and explains allowHighRisk',
    riskyModal?.querySelector('.sa-error[role="alert"]')?.textContent?.includes('高风险规格（H）') === true
      && startButton?.disabled === true,
    (riskyModal?.textContent ?? '').slice(0, 300))
  rootElement.querySelector('.sa-modal')?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(300)
}
{
  // Shadow mode warns on the confirmation card without blocking starting (UC-METHOD-UI-02).
  const openButton = [...rootElement.querySelectorAll('.sa-ck2-bar button')]
    .find(node => (node.textContent ?? '').trim() === '新建目标')
  openButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(600)
  const modal = rootElement.querySelector('.sa-modal')
  const objective = modal?.querySelector('textarea')
  const key = objective && Object.keys(objective).find(name => name.startsWith('__reactProps'))
  if (key) objective[key].onChange({ target: { value: '方法 shadow 告警' } })
  await sleep(150)
  const draftButton = [...(rootElement.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '查看确认卡')
  draftButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(800)
  const shadowModal = rootElement.querySelector('.sa-modal')
  const startButton = [...(shadowModal?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '确认启动')
  check('a shadow method warning renders in a warn-box without blocking the start button',
    shadowModal?.querySelector('[data-shadow="true"]')?.getAttribute('role') === 'status'
      && /shadow/.test(shadowModal?.querySelector('[data-shadow="true"]')?.textContent ?? '')
      && /证据：单测/.test(shadowModal?.textContent ?? '') && /npm run lint/.test(shadowModal?.textContent ?? '')
      && startButton?.disabled === false,
    (shadowModal?.querySelector('[data-shadow="true"]')?.textContent ?? 'no shadow box').slice(0, 200))
  rootElement.querySelector('.sa-modal')?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(300)
}
{
  // §13.6: the bootstrap card is not just「规格待补」— it names the drafting step, the first 12 ACs to confirm, and that
  // the same goal converges after the merge. A card that stopped at the gap would leave the group agreeing to a blank.
  const newButton = [...rootElement.querySelectorAll('.sa-ck2-bar button')]
    .find(node => (node.textContent ?? '').trim() === '新建目标')
  newButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(600)
  const modal = rootElement.querySelector('.sa-modal')
  const objective = modal?.querySelector('textarea')
  const key = objective && Object.keys(objective).find(name => name.startsWith('__reactProps'))
  if (key) objective[key].onChange({ target: { value: '规格还没写的目标' } })
  await sleep(150)
  const draftButton = [...(rootElement.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '查看确认卡')
  draftButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(800)
  const bootCard = rootElement.querySelector('.sa-modal')?.textContent ?? ''
  check('a bootstrap card says what follows the drafting ticket (§13.6)',
    /自举：/.test(bootCard) && /前 12 条 AC/.test(bootCard) && /同一目标转收敛/.test(bootCard),
    bootCard.slice(0, 300))
  const backButton = [...(rootElement.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])]
    .find(node => (node.textContent ?? '').trim() === '返回修改')
  backButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  rootElement.querySelector('.sa-modal')?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(300)
}
// §13.4: the header queue button opens the old Execution page as a drawer. Its pending-acceptance row is the 去工单 the
// desk used to offer, so the Ticket-detail walkthrough below starts from the same place.
const queueLoad = Math.max(0, Number(fixtures.status.load?.queued ?? 0)) + Math.max(0, Number(fixtures.status.load?.running ?? 0))
const queueButton = rootElement.querySelector('.sa-head-tools button[aria-pressed]')
// 原型顶栏的另一半「今日已交付」：Host 在 flow24h 里算好，面板只显示。
check('the header counts today\'s deliveries from the host projection',
  /今日已交付 1/.test(rootElement.querySelector('.sa-head-count')?.textContent ?? ''),
  rootElement.querySelector('.sa-head-count')?.textContent ?? 'no counter')
check('the header queue button counts queued plus running', (queueButton?.textContent ?? '').trim() === `队列 ${queueLoad}`,
  queueButton?.textContent?.trim() ?? 'no button')
openQueue()
await sleep(1400)
check('the queue drawer opens over the cockpit',
  Boolean(rootElement.querySelector('.sa-ck-drawer-panel.sa-queue-drawer[role="dialog"]'))
    && /执行队列/.test(rootElement.querySelector('.sa-ck-drawer-head')?.textContent ?? ''), 'no drawer')
check('the drawer keeps the ledger and seven stage chips without the executor band (AC-FIX-LAYOUT-05)',
  Boolean(rootElement.querySelector('.sa-exec-queue'))
    && rootElement.querySelectorAll('.sa-queue-drawer .sa-list-bar .sa-segment').length === 7
    && !rootElement.querySelector('.sa-queue-drawer .sa-executor-band')
    && !/最近一次执行/.test(rootElement.querySelector('.sa-ck-drawer-body')?.textContent ?? ''), 'drawer body missing')

{
  // AC-FIX-LAYOUT-02: the queue drawer is a shell overlay; it never navigates or pushes history,
  // marks the underlying shell inert/aria-hidden, moves focus inside and restores it to the trigger.
  const storedRoute = () => {
    try { return JSON.parse(window.sessionStorage.getItem('superagent-panel/route') ?? 'null')?.route }
    catch { return undefined }
  }
  const queueToggle = () => rootElement.querySelector('.sa-head-tools button[aria-pressed]')
  const queueClose = () => rootElement.querySelector('.sa-queue-drawer .drawer-head button')

  queueClose()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(500)
  check('closing the queue drawer keeps the cockpit route (AC-FIX-LAYOUT-02)',
    !rootElement.querySelector('.sa-queue-drawer') && storedRoute()?.page === 'cockpit',
    JSON.stringify(storedRoute()))

  tab('流水')
  await sleep(600)
  const flowRoute = storedRoute()
  const historyBefore = window.history.length
  queueToggle()?.focus()
  queueToggle()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(600)
  check('opening the queue over another tab does not navigate (AC-FIX-LAYOUT-02)',
    Boolean(rootElement.querySelector('.sa-queue-drawer')) && flowRoute?.page === 'flow'
      && JSON.stringify(storedRoute()) === JSON.stringify(flowRoute)
      && window.history.length === historyBefore,
    `${JSON.stringify(flowRoute)} -> ${JSON.stringify(storedRoute())} history ${historyBefore}/${window.history.length}`)
  check('opening the queue marks the shell inert, hides it and moves focus inside (AC-FIX-LAYOUT-02)',
    Boolean(rootElement.querySelector('.sa-column')?.hasAttribute('inert'))
      && rootElement.querySelector('.sa-column')?.getAttribute('aria-hidden') === 'true'
      && Boolean(document.activeElement?.closest?.('.sa-queue-drawer')),
    `inert=${rootElement.querySelector('.sa-column')?.hasAttribute('inert')} hidden=${rootElement.querySelector('.sa-column')?.getAttribute('aria-hidden')} active=${document.activeElement?.className ?? document.activeElement?.tagName}`)

  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(400)
  check('Escape closes only the queue drawer and restores focus to the trigger (AC-FIX-LAYOUT-02)',
    !rootElement.querySelector('.sa-queue-drawer') && !rootElement.querySelector('.sa-modal')
      && storedRoute()?.page === 'flow' && document.activeElement === queueToggle(),
    `route=${JSON.stringify(storedRoute())} active=${document.activeElement?.className ?? document.activeElement?.tagName}`)

  queueToggle()?.focus()
  queueToggle()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(500)
  rootElement.querySelector('.sa-ck-drawer-mask')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  check('the mask closes the queue drawer and restores focus to the trigger (AC-FIX-LAYOUT-02)',
    !rootElement.querySelector('.sa-queue-drawer') && storedRoute()?.page === 'flow'
      && document.activeElement === queueToggle(),
    `route=${JSON.stringify(storedRoute())} active=${document.activeElement?.className ?? document.activeElement?.tagName}`)

  window.location.hash = `#sa=${encodeURIComponent(JSON.stringify({ page: 'cockpit', goal: 'G-000001' }))}`
  window.dispatchEvent(new window.HashChangeEvent('hashchange'))
  await sleep(700)
  const goalBefore = storedRoute()
  queueToggle()?.focus()
  queueToggle()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(500)
  queueClose()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  const goalAfter = storedRoute()
  check('opening and closing the queue keeps the current goal route (AC-FIX-LAYOUT-02)',
    goalBefore?.page === 'cockpit' && goalBefore?.goal === 'G-000001'
      && goalAfter?.page === 'cockpit' && goalAfter?.goal === 'G-000001' && goalAfter?.queue == null
      && !rootElement.querySelector('.sa-queue-drawer'),
    `${JSON.stringify(goalBefore)} -> ${JSON.stringify(goalAfter)}`)

  window.location.hash = `#sa=${encodeURIComponent(JSON.stringify({ page: 'execution' }))}`
  window.dispatchEvent(new window.HashChangeEvent('hashchange'))
  await sleep(600)
  const legacyRoute = storedRoute()
  check('the legacy execution deep link still opens the queue drawer (AC-FIX-LAYOUT-02)',
    Boolean(rootElement.querySelector('.sa-queue-drawer')) && legacyRoute?.page === 'cockpit' && legacyRoute?.queue === '1',
    JSON.stringify(legacyRoute))
  queueClose()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(500)
  const legacyClosed = storedRoute()
  check('closing a deep-linked queue clears only the queue flag (AC-FIX-LAYOUT-02)',
    !rootElement.querySelector('.sa-queue-drawer') && legacyClosed?.page === 'cockpit' && legacyClosed?.queue == null,
    JSON.stringify(legacyClosed))

  tab('驾驶舱')
  await sleep(500)
  openQueue()
  await sleep(600)
}
// N2-03: a failed Ticket is cleaned up from its detail, and the drawer is the way in from the queue.
const failedRow = [...rootElement.querySelectorAll('.sa-exec-queue .sa-row-openable')]
  .find(row => /演示：失败的工单/.test(row.textContent ?? ''))
failedRow?.querySelector('.sa-row-open')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(1000)
// N2-03: cleanup lives in the detail's overflow menu now that the desk's 系统问题 block is gone.
rootElement.querySelector('.sa-page-head-actions [aria-haspopup="menu"]')
  ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(400)
check('a failed Ticket still offers 忽略并清理 from its queue drawer',
  /忽略并清理/.test(rootElement.querySelector('.sa-menu-pop')?.textContent ?? ''),
  rootElement.querySelector('.sa-menu-pop')?.textContent ?? 'no menu')
rootElement.ownerDocument.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
{
  // 任务交接卡：冻结候选不是只读的 hash——点它直接打开同一 Run / 候选的精确差异，不用先翻到运行记录。
  const handoff = rootElement.querySelector('#sa-ticket-handoff')
  const candidateLink = handoff?.querySelector('button[title="审阅候选差异"]')
  check('the handover card opens the frozen candidate diff in place', Boolean(candidateLink),
    handoff?.textContent?.slice(0, 240) ?? 'no handover card')
  candidateLink?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(600)
  check('the handover candidate link pins the run and candidate',
    calls.some(call => call === 'GET /superagent/api/engine/ticket/tkt_demo_failed/diff?runId=run_demo_candidate&candidateId=cand_demo1'),
    calls.filter(call => call.includes('/diff')).join(','))
  rootElement.ownerDocument.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(300)
}
{
  // 任务交接卡：下一步不只是句子——失败的工单把「重试失败的运行」直接带到运行记录。
  const nextGo = [...rootElement.querySelectorAll('#sa-ticket-handoff button')]
    .find(node => (node.textContent ?? '').trim() === '去处理')
  check('the handover next step offers the section it names', Boolean(nextGo),
    rootElement.querySelector('#sa-ticket-handoff')?.textContent?.slice(-200) ?? 'no handover card')
  nextGo?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  check('the handover next step jumps to the run ledger',
    (rootElement.querySelector('.sa-detail-jump[data-active="true"]')?.textContent ?? '').trim() === '运行记录',
    rootElement.querySelector('.sa-detail-jump[data-active="true"]')?.textContent ?? 'no active jump')
}
{
  // 交接链：卡片上的「上一次运行」直接固定到原 Run，接手人不用去运行记录里找。
  const previous = [...rootElement.querySelectorAll('#sa-ticket-handoff button')]
    .find(node => (node.textContent ?? '').trim() === 'run_demo_failed')
  check('the handover card links back to the previous run', Boolean(previous),
    rootElement.querySelector('#sa-ticket-handoff')?.textContent?.slice(-240) ?? 'no handover card')
  const backLabelBefore = rootElement.querySelector('.sa-page-head button')?.textContent?.trim() ?? ''
  previous?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(600)
  let remembered = null
  try { remembered = JSON.parse(window.sessionStorage.getItem('superagent-panel/route') ?? 'null') } catch { /* ignore */ }
  check('the previous run link pins that run in the route',
    remembered?.route?.run === 'run_demo_failed', JSON.stringify(remembered))
  const backLabelAfter = rootElement.querySelector('.sa-page-head button')?.textContent?.trim() ?? ''
  check('AC-FIX-LEDGER-06 run 链接不把工单路由压入历史栈',
    Boolean(backLabelBefore) && backLabelBefore === backLabelAfter
      && !/演示：失败的工单/.test(backLabelAfter),
    `before=${backLabelBefore} after=${backLabelAfter}`)
  check('AC-FIX-LEDGER-06 缺失的 run 给出可见提示并展开运行记录',
    /未找到运行记录 run_demo_failed/.test(rootElement.textContent ?? '')
      && (rootElement.querySelector('#sa-ticket-runs .sa-section-toggle') === null
        || rootElement.querySelector('#sa-ticket-runs .sa-section-toggle')?.getAttribute('aria-expanded') === 'true')
      && rootElement.querySelector('#sa-ticket-runs-body')?.hidden !== true,
    rootElement.querySelector('#sa-ticket-runs [role="status"]')?.textContent ?? 'no status')
}
{
  // T03/N04 AC-SDLC-015: only a run that froze a candidate offers "back to the candidate", and the click sends the restore.
  const restore = [...rootElement.querySelectorAll('button')]
    .find(node => (node.textContent ?? '').trim() === '回到候选版本')
  check('a frozen candidate offers 回到候选版本 on the failed Ticket', Boolean(restore),
    [...rootElement.querySelectorAll('.sa-page-head button, .sa-main button')].map(node => (node.textContent ?? '').trim()).join(' | '))
  restore?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(800)
  check('回到候选版本 posts the candidate restore for this Ticket',
    lastCandidateRestore === 'engine/ticket/tkt_demo_failed/candidate/restore', String(lastCandidateRestore))
}
await sleep(400)
openQueue()
await sleep(1000)
const acceptRow = queueRow('演示：验收按钮流程')
check('the queue lists the pending acceptance under its group', Boolean(acceptRow),
  [...rootElement.querySelectorAll('.sa-exec-queue .sa-row-openable')].map(row => (row.textContent ?? '').slice(0, 24)).join(' | '))
acceptRow?.querySelector('.sa-row-open')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(1200)
// The evidence card fetches the Host comparison after the rounds load; give that round-trip one more tick.
await sleep(400)
check('the queue row opens the ticket detail', text().includes('权限依据') && text().includes('验收'),
  text().slice(0, 200))
{
  const pageHead = rootElement.querySelector('.sa-page-head')
  const acceptCtas = [...(pageHead?.querySelectorAll('button') ?? [])]
    .filter(node => (node.textContent ?? '').trim() === '去验收')
  check('ticket header keeps one 去验收 action', acceptCtas.length === 1,
    JSON.stringify(acceptCtas.map(node => node.className)))
}
{
  const detailText = text()
  const sectionTitles = [...rootElement.querySelectorAll('.sa-main .sa-section-title')]
    .map(node => (node.textContent ?? '').trim().replace(/\s+/g, '').replace(/\d+$/, ''))
  const order = ['改动内容', '验收', '闸门结果', '运行记录', '时间线']
  const positions = order.map(label => sectionTitles.indexOf(label))
  check('detail sections follow the requested order', positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1])),
    JSON.stringify({ sectionTitles, positions }))
  // 任务交接：接手前的一屏事实聚合。需求之后、改动内容之前；同一份事实只打印一次，且每一项都带来源。
  const handoffIndex = sectionTitles.indexOf('任务交接')
  check('handover card sits right after the request, before what changed',
    handoffIndex > 0 && handoffIndex < sectionTitles.indexOf('改动内容'),
    JSON.stringify({ sectionTitles, handoffIndex }))
  const handoffText = rootElement.querySelector('#sa-ticket-handoff')?.textContent ?? ''
  check('handover card names the contract, the run, the candidate and the delivery',
    /契约/.test(handoffText) && /运行/.test(handoffText) && /冻结候选/.test(handoffText) && /MR #\d+/.test(handoffText),
    handoffText.slice(0, 240))
  check('handover card carries the run handover summary',
    /把候选冻结、放行与部署证据串成一条线/.test(handoffText), handoffText.slice(0, 300))
  check('a delivered Ticket still waiting for sign-off is told to sign off, not to redo what its run finished',
    /待你验收/.test(handoffText) && /审阅证据并验收/.test(handoffText) && !/刷新 UAT 证据/.test(handoffText),
    handoffText.slice(-240))
  check('handover card summarizes gate results and acceptance evidence',
    /闸门/.test(handoffText) && /2\/2 通过/.test(handoffText) && /验收证据/.test(handoffText)
      && /已合入目标分支/.test(handoffText) && /UAT 可访问/.test(handoffText) && /构建已更新/.test(handoffText),
    handoffText.slice(0, 500))
  {
    // 闸门深链接：卡片直接说清通过/失败，并把读者带到完整的闸门结果。
    const gateLink = [...rootElement.querySelectorAll('#sa-ticket-handoff button')]
      .find(node => (node.textContent ?? '').trim() === '查看闸门结果')
    check('the handover gate link is present', Boolean(gateLink), handoffText.slice(0, 500))
    gateLink?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(200)
    check('the handover gate link jumps to the gate results',
      (rootElement.querySelector('.sa-detail-jump[data-active="true"]')?.textContent ?? '').trim() === '闸门结果',
      rootElement.querySelector('.sa-detail-jump[data-active="true"]')?.textContent ?? 'no active jump')
  }
  {
    // 待验收只保留页头的一个「去验收」动作：交接卡只陈述证据与下一步，不再重复打印验收跳转。
    const handoffButtons = [...rootElement.querySelectorAll('#sa-ticket-handoff button')]
      .map(node => (node.textContent ?? '').trim())
    check('the handover card leaves the acceptance jump to the header',
      !handoffButtons.includes('查看验收证据') && !handoffButtons.includes('去处理')
        && !handoffButtons.includes('去验收') && !handoffButtons.includes('待你验收'),
      handoffButtons.join(' | '))
    check('waiting-for-sign-off stays plain text in the handover card',
      /待你验收/.test(handoffText) && /审阅证据并验收/.test(handoffText), handoffText.slice(-240))
  }
  // AC-FIX-LEDGER-04: 正文摘要前置、技术追溯默认折叠，目标显示标题，长摘要可展开，报告型不显示缺候选。
  {
    const card = rootElement.querySelector('#sa-ticket-handoff')
    const summaryNode = card?.querySelector('p.sa-event-text')
    const technical = card?.querySelector('details.sa-folded')
    check('AC-FIX-LEDGER-04 交接摘要前置、机器元数据默认折叠',
      Boolean(summaryNode) && Boolean(technical) && !technical.open
        && summaryNode.compareDocumentPosition(technical) === window.Node.DOCUMENT_POSITION_FOLLOWING
        && /契约/.test(technical.textContent ?? '') && /运行/.test(technical.textContent ?? ''),
      `summaryFirst=${Boolean(summaryNode)} folded=${Boolean(technical)} open=${technical?.open}`)
    const handoffHost = document.createElement('div')
    document.body.appendChild(handoffHost)
    const handoffRoot = ReactDOM.createRoot(handoffHost)
    const longSummary = `${'上一棒完成了验收流程修复并补齐回归测试。'.repeat(12)}末尾总结标记`
    const longRun = { id: 'run_long', ticketId: 'tkt_long', status: 'done', startedAt: nowIso, completedAt: nowIso,
      handoff: { summary: longSummary, changedPaths: ['a.js', 'b.js'], nextAction: '合并 MR' },
      gates: [{ name: 'standards', exitCode: 0 }] }
    const mountHandoff = (ticket, runs, routeSelection) => handoffRoot.render(React.createElement(Panel.Provider,
      { value: { t, call: async () => ({}), navigate() {}, notify() {}, openSession() {}, terminalView: null,
        currentSessionId: null, route: { page: 'execution' }, refreshPanel() {}, registerReload() { return () => {} } } },
      React.createElement(TicketHandoffCard, { ticket, runs, decision: {}, routeSelection })))
    mountHandoff({ id: 'tkt_long', title: '长交接', status: 'delivered', goalId: 'G-000042',
      goalTitle: '把报表导出的金额列补上合计行', scope: 'UC-LONG', links: {} }, [longRun])
    await sleep(120)
    const longHostText = handoffHost.textContent ?? ''
    const longButton = [...handoffHost.querySelectorAll('button')]
      .find(node => (node.textContent ?? '').trim() === '展开完整摘要')
    const longTechnical = handoffHost.querySelector('details.sa-folded')
    check('AC-FIX-LEDGER-04 长交接摘要不截断在 240 字且可展开',
      Boolean(longButton) && !longHostText.includes('末尾总结标记')
        && longHostText.includes('上一棒完成了验收流程修复') && longButton.getAttribute('aria-expanded') === 'false',
      `len=${longHostText.length} button=${Boolean(longButton)}`)
    check('AC-FIX-LEDGER-04 目标显示标题而非仅编号且技术信息默认折叠',
      /把报表导出的金额列补上合计行/.test(longTechnical?.textContent ?? '')
        && /G-000042/.test(longTechnical?.textContent ?? '') && !longTechnical?.open,
      longTechnical?.textContent?.slice(0, 160) ?? 'no technical')
    longButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(120)
    check('AC-FIX-LEDGER-04 展开后显示完整长摘要',
      /末尾总结标记/.test(handoffHost.textContent ?? '')
        && [...handoffHost.querySelectorAll('button')].some(node => (node.textContent ?? '').trim() === '收起'),
      (handoffHost.textContent ?? '').slice(-120))
    const reportRun = { id: 'run_report', ticketId: 'tkt_report', status: 'dry-run', dryRun: true,
      startedAt: nowIso, completedAt: nowIso, handoff: { summary: '调研结论已整理。', changedPaths: [], nextAction: '' } }
    mountHandoff({ id: 'tkt_report', title: '报告工单', status: 'ready', scope: 'UC-REPORT', links: {} },
      [reportRun], { deliverable: 'report' })
    await sleep(120)
    const reportText = handoffHost.textContent ?? ''
    check('AC-FIX-LEDGER-04 报告型节点不显示还没有冻结候选且说明本次未改动文件',
      /报告交付 · 无冻结候选/.test(reportText) && !/还没有冻结候选/.test(reportText)
        && /本次未改动文件/.test(reportText)
        && /报告已交付：审阅结论并验收/.test(reportText),
      reportText.slice(0, 260))
    const jsonReport = JSON.stringify({
      scope: '导出金额补合计行',
      acIds: ['AC-1', 'AC-2'],
      detail: `JSON 原始尾部 ${'x'.repeat(600)}`,
    })
    mountHandoff({ id: 'tkt_json', title: '结构化报告工单', status: 'delivered', scope: 'UC-JSON', links: {} },
      [{ id: 'run_json', ticketId: 'tkt_json', status: 'done', startedAt: nowIso, completedAt: nowIso,
        handoff: { summary: jsonReport, changedPaths: [], nextAction: '' } }])
    await sleep(120)
    const jsonText = handoffHost.textContent ?? ''
    const rawFold = handoffHost.querySelector('.sa-report-raw')?.closest('details')
    check('issue 04: handoff renders a JSON report as readable fields, with the complete raw JSON folded',
      /本次范围/.test(jsonText) && /导出金额补合计行/.test(jsonText) && /AC-1/.test(jsonText)
        && Boolean(rawFold) && !rawFold.open
        && /JSON 原始尾部 x{100}/.test(handoffHost.querySelector('.sa-report-raw')?.textContent ?? '')
        && !/^\s*\{/.test((handoffHost.querySelector('#sa-ticket-handoff .sa-event-text')?.textContent ?? '').trim()),
      jsonText.slice(0, 240))
    mountHandoff({ id: 'tkt_json_legacy', title: '旧版截断报告工单', status: 'delivered', scope: 'UC-JSON', links: {} },
      [{ id: 'run_json_legacy', ticketId: 'tkt_json_legacy', status: 'done', startedAt: nowIso, completedAt: nowIso,
        handoff: { summary: '```json\n{\n  "scope": "旧版截断交接摘要仍应可读（未结束', changedPaths: [], nextAction: '' } }])
    await sleep(120)
    const legacySummary = handoffHost.querySelector('#sa-handoff-summary')?.textContent ?? ''
    const legacyRawFold = handoffHost.querySelector('.sa-report-raw')?.closest('details')
    check('旧版截断的 JSON 交接摘要显示可读结论，而不是 json 或代码围栏',
      /旧版截断交接摘要仍应可读/.test(legacySummary)
        && !/```json/.test(legacySummary) && !/^\s*\{\s*"scope"/.test(legacySummary)
        && /本次范围/.test(handoffHost.textContent ?? '')
        && Boolean(legacyRawFold) && !legacyRawFold.open,
      legacySummary.slice(0, 200))
    handoffRoot.unmount()
    handoffHost.remove()
  }
  // AC-HANDOFF-PACKAGE-01/02: 只读交接包展示绑定/发现/决定/未决/证据/运行记录/无法核对缺口/旧版空态/表单就地报错。
  {
    const hpHost = document.createElement('div')
    document.body.appendChild(hpHost)
    const hpRoot = ReactDOM.createRoot(hpHost)
    const staleError = { status: 409, message: 'stale',
      details: { errorI18n: { code: 'handoff.stale', values: { field: 'planRevision' } } } }
    check('AC-HANDOFF-PACKAGE-02 交接包过期文案就地映射字段级错误',
      /交接包已过期：planRevision 已变更/.test(handoffErrorText(t, staleError))
        && /交接包缺少字段：digest/.test(handoffErrorText(t, { details: { errorI18n: { code: 'handoff.missing-field', values: { field: 'digest' } } } })),
      handoffErrorText(t, staleError))
    const samplePkg = {
      packageId: 'hp_1', packageVersion: 2, digest: `sha256:${'d'.repeat(64)}`,
      goalId: 'G-000085', roleId: 'builder', roleVersion: 3,
      fromInstanceId: 'inst_old', toInstanceId: 'inst_new',
      ticketIds: ['tkt_1'], runIds: ['run_old'], planId: 'plan_1', planRevision: 4,
      contractRevision: 2, specDigest: 'sha256:spec', candidateCommit: `c${'1'.repeat(39)}`, candidateTree: 'tree_1',
      snapshotAt: '2026-12-20T00:00:00Z',
      completedFindings: [{ id: 'finding_1', state: 'open', digest: 'fd1' }],
      decisions: [{ id: 'dec_1', kind: 'plan', digest: 'dd1' }],
      openItems: [{ id: 'open_1', title: '剩余未决一项', status: 'pending' }],
      evidenceRefs: [{ ref: 'artifact://long-evidence', source: 'workflow', verifiable: false }],
      budget: { counts: { reserved: 100, unknown: 20, consumed: 5 },
        reservations: [{ id: 'res_1', kind: 'run', state: 'reserved', tokens: 100, ticketId: 'tkt_1', runId: 'run_old' },
          { id: 'res_2', kind: 'run', state: 'unknown' }, { id: 'res_3', kind: 'run', state: 'consumed', tokens: 900 },
          { id: 'res_4', kind: 'run', state: 'released' }] },
    }
    let hpCalls = 0
    const mountHp = (props, call) => hpRoot.render(React.createElement(Panel.Provider,
      { value: { t, call, navigate() {}, notify() {}, openSession() {}, terminalView: null,
        currentSessionId: null, route: { page: 'roles' }, refreshPanel() {}, registerReload() { return () => {} } } },
      React.createElement(HandoffPackageView, props)))
    const readyCall = async (route, options) => {
      hpCalls += 1
      if (route !== 'GET engine/handoff-package' || options?.query?.id !== 'hp_1') throw new Error('unexpected route')
      return { package: samplePkg, gaps: [{ kind: 'evidence', item: 'artifact://missing', ref: 'artifact://missing' }] }
    }
    mountHp({ packageRef: { packageId: 'hp_1', packageVersion: 2, digest: samplePkg.digest } }, readyCall)
    await sleep(150)
    const readyText = hpHost.textContent ?? ''
    check('AC-HANDOFF-PACKAGE-01 交接包只读展示版本摘要、运行记录与不可核对缺口',
      /版本 v2 · 摘要 sha256:dddd/.test(readyText) && /运行记录：1 预留，1 待核对，1 已结算/.test(readyText)
        && /无法核对：artifact:\/\/missing/.test(readyText) && /无法核对：artifact:\/\/long-evidence/.test(readyText)
        && hpCalls === 1, readyText.slice(0, 300))
    const techToggle = [...hpHost.querySelectorAll('button')]
      .find(node => (node.textContent ?? '').trim() === '绑定与版本详情')
    const techPanel = techToggle ? document.getElementById(techToggle.getAttribute('aria-controls')) : null
    check('AC-HANDOFF-PACKAGE-01 技术详情默认折叠且绑定字段完整',
      Boolean(techToggle) && techToggle.getAttribute('aria-expanded') === 'false' && Boolean(techPanel) && techPanel.hidden
        && Boolean(techPanel?.querySelector('dl.sa-kv')) && /G-000085/.test(techPanel?.textContent ?? '')
        && /r4/.test(techPanel?.textContent ?? '') && /c111/.test(techPanel?.textContent ?? ''),
      techToggle?.getAttribute('aria-expanded') ?? 'no toggle')
    const longCode = [...(techPanel?.querySelectorAll('code') ?? [])].find(node => (node.textContent ?? '').includes('c111'))
    check('AC-HANDOFF-PACKAGE-01 长摘要代码可换行',
      /anywhere|break-word/.test(longCode?.getAttribute('style') ?? ''), longCode?.getAttribute('style') ?? 'no style')
    techToggle?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(100)
    check('AC-HANDOFF-PACKAGE-01 展开技术详情显示版本与预留引用',
      techToggle?.getAttribute('aria-expanded') === 'true' && !techPanel?.hidden
        && /res_1 · run · reserved · tkt_1/.test(techPanel?.textContent ?? ''), techPanel?.textContent?.slice(-160) ?? '')
    for (const [name, expected] of [['已完成发现', 'finding_1'], ['已作决定', 'dec_1'],
      ['未决项', '剩余未决一项'], ['证据引用', 'artifact://long-evidence']]) {
      const toggle = [...hpHost.querySelectorAll('button')]
        .find(node => (node.textContent ?? '').trim() === `展开 ${name}`)
      const panel = toggle ? document.getElementById(toggle.getAttribute('aria-controls')) : null
      check(`AC-HANDOFF-PACKAGE-02 交接包展开${name}显示恢复上下文`,
        Boolean(toggle) && toggle.getAttribute('aria-expanded') === 'false' && Boolean(panel) && panel.hidden)
      toggle?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
      await sleep(80)
      const opened = Boolean(panel) && !panel.hidden && (panel.textContent ?? '').includes(expected)
        && toggle.getAttribute('aria-expanded') === 'true'
      check(`AC-HANDOFF-PACKAGE-02 交接包${name}含 ${expected}`, opened, panel?.textContent?.slice(0, 160) ?? 'no panel')
    }
    let legacyCalls = 0
    mountHp({ packageRef: null, legacy: true }, async () => { legacyCalls += 1; return {} })
    await sleep(100)
    check('AC-HANDOFF-PACKAGE-02 旧版交接卡显示无可核验交接包空态且不请求接口',
      /此交接来自旧版交接卡，没有可核验的交接包/.test(hpHost.textContent ?? '') && legacyCalls === 0,
      hpHost.textContent ?? '')
    mountHp({ packageRef: { packageId: 'hp_1' } }, async () => { throw staleError })
    await sleep(100)
    const alert = hpHost.querySelector('[role="alert"]')
    check('AC-HANDOFF-PACKAGE-02 加载交接包过期时就地显示字段级错误',
      Boolean(alert) && /交接包已过期：planRevision 已变更，请重新生成/.test(alert.textContent ?? ''),
      alert?.textContent ?? 'no alert')
    hpRoot.unmount()
    hpHost.remove()
  }
  // A settled run keeps its hand-off phase as history: the row says 交付时 and the CI spinner is gone (the Ticket has
  // already deployed and been accepted, no CI is pending).
  const firstRunRow = rootElement.querySelector('#sa-ticket-runs .sa-row')
  check('a delivered run names the phase it handed off at',
    /交付时：等待 CI/.test(firstRunRow?.textContent ?? ''), firstRunRow?.textContent?.slice(0, 160) ?? 'no run row')
  check('a settled run never keeps the CI spinner turning',
    Boolean(firstRunRow) && !firstRunRow.querySelector('.sa-spin'), firstRunRow?.innerHTML?.slice(0, 200) ?? 'no run row')
  check('changes section carries the changed files and worker summary', /改动文件/.test(detailText) && /执行总结/.test(detailText), detailText.slice(0, 300))
  // Wide layout: the worker summary is the left reading column, the files/request are the right evidence column.
  check('changes section reads summary left, files right', Boolean(rootElement.querySelector('.sa-changes-grid .sa-changes-main .sa-md'))
    && Boolean(rootElement.querySelector('.sa-changes-grid .sa-changes-side .sa-list')),
    String(rootElement.querySelectorAll('.sa-changes-grid > *').length))
  check('worker summary renders an ordered list', rootElement.querySelectorAll('.sa-md ol li').length >= 1,
    String(rootElement.querySelectorAll('.sa-md ol li').length))
  check('the worker summary comes from the newest run, not the first',
    /修复验收流程/.test(detailText) && !/旧一轮的总结/.test(detailText), detailText.slice(0, 300))
  check('the worker summary names the run it came from', /执行总结（来自运行/.test(detailText), detailText.slice(0, 200))
  check('pasted SQL body renders as a code block, not prose', rootElement.querySelectorAll('.sa-md-pre').length >= 1,
    String(rootElement.querySelectorAll('.sa-md-pre').length))
  // The run ID is the way into the executor's own conversation: a DSH run names a Session this UI can open, while a
  // CLI run only leaves a thread id of its own, so that row keeps the copy button instead of a dead link.
  const sessionLink = rootElement.querySelector('#sa-run-run_demo .sa-runid-open')
  const cliRunRow = rootElement.querySelector('#sa-run-run_demo_old')
  check('a DSH run shows its run ID as a Session link', Boolean(sessionLink), sessionLink?.textContent ?? 'no link')
  check('a CLI run never offers a Harness Session link', Boolean(cliRunRow) && !cliRunRow.querySelector('.sa-runid-open')
    && Boolean(cliRunRow.querySelector('.sa-copy-btn')), cliRunRow?.textContent?.slice(0, 120) ?? 'no run row')
  // The Claude Code run left a conversation behind: the row offers to reopen it in a sidebar terminal. A Codex or DSH
  // run has nothing to resume (a thread id is not a Claude session), so those rows keep no such control.
  const claudeRunRow = rootElement.querySelector('#sa-run-run_demo_claude')
  check('a Claude Code run offers to continue its conversation in the panel',
    Boolean(claudeRunRow?.querySelector('.sa-run-chat')), claudeRunRow?.textContent?.slice(0, 160) ?? 'no run row')
  check('a run that continued an earlier conversation says so',
    /续接上一轮/.test(claudeRunRow?.querySelector('.sa-row-title')?.textContent ?? ''),
    claudeRunRow?.querySelector('.sa-row-title')?.textContent?.slice(0, 160) ?? 'no run row')
  check('a run that started fresh does not claim to have continued anything',
    !/续接上一轮/.test(rootElement.querySelector('#sa-run-run_demo .sa-row-title')?.textContent ?? ''),
    rootElement.querySelector('#sa-run-run_demo .sa-row-title')?.textContent?.slice(0, 160) ?? 'no run row')
  check('a Codex run never offers to continue a Claude conversation',
    Boolean(cliRunRow) && !cliRunRow.querySelector('.sa-run-chat'), cliRunRow?.textContent?.slice(0, 160) ?? 'no run row')
  check('a DSH run never offers to continue a Claude conversation',
    Boolean(rootElement.querySelector('#sa-run-run_demo')) && !rootElement.querySelector('#sa-run-run_demo .sa-run-chat'),
    rootElement.querySelector('#sa-run-run_demo .sa-row-title')?.textContent?.slice(0, 160) ?? 'no run row')
  // §2.5: the row says which bot ran, which of the three dispatch layers chose it (explicit repo / explicit ticket /
  // judge pick / default), what the judge was offered and answered, and whether a cached answer skipped the model.
  const botRow = rootElement.querySelector('#sa-run-run_demo .sa-run-bot')
  check('a run names the bot that ran it and which layer chose it (§2.5)',
    Boolean(botRow) && /generalist/.test(botRow.textContent ?? '') && /2 挑选 · 决策模型/.test(botRow.textContent ?? ''),
    botRow?.textContent?.slice(0, 200) ?? 'no bot row')
  check('a picked dispatch shows its candidates, the reason and the cache tag (§2.5)',
    /候选：generalist、reviewer/.test(botRow?.textContent ?? '') && /理由：这次是验收流程修复/.test(botRow?.textContent ?? '')
      && /缓存命中，未调模型/.test(botRow?.textContent ?? ''),
    botRow?.textContent?.slice(0, 300) ?? 'no bot row')
  check('a degraded dispatch names the fallback, the skipped candidate and why (§2.4)',
    /没有后端可用的 Bot，已回退默认 Bot/.test(cliRunRow?.textContent ?? '')
      && /3 默认 · executor.bot/.test(cliRunRow?.textContent ?? '')
      && /未进候选：mine（CLI 不在）/.test(cliRunRow?.textContent ?? '')
      && /候选：无（后端都不可用）/.test(cliRunRow?.textContent ?? ''),
    cliRunRow?.textContent?.slice(0, 300) ?? 'no run row')
  check('an explicit repository choice says so instead of claiming a model pick',
    /1 显式 · 仓库指定/.test(claudeRunRow?.textContent ?? '') && /理由：仓库 /.test(claudeRunRow?.textContent ?? ''),
    claudeRunRow?.textContent?.slice(0, 200) ?? 'no run row')
  check('a repository bot file is reported as ignored, with both paths (§4.1/AC12)',
    /仓库里的 Bot 文件已忽略/.test(detailText) && /worktree-demo\/worker-bots\.json/.test(detailText), detailText.slice(0, 600))
  // 1.5.0: the rerun choices are the store's real bot ids, and the bot that already ran this ticket is left out.
  const rerunPick = rootElement.querySelector('#sa-run-run_demo select[aria-label]')
  check('the rerun picker offers the store’s other bots and not the one that ran (§7.6)',
    Boolean(rerunPick) && [...rerunPick.options].some(option => option.value === 'reviewer')
      && ![...rerunPick.options].some(option => option.value === 'generalist'),
    [...(rerunPick?.options ?? [])].map(option => option.value).join(','))
  sessionLink?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(150)
  check('clicking the run ID asks the host to open the executor Session',
    openedSessions.at(-1) === 'worker-tkt_demo_accept-abc123', JSON.stringify(openedSessions))
  // The jump has to survive the two states a plain `uiWorkspace.openSession` call does not: a page load whose Session
  // list is still pending (retain throws `unknown session`) and a finished run whose Session was archived (the
  // Workspace controller clears that selection again). Both were seen live against the desktop app.
  {
    const events = []
    const listeners = new Set()
    const list = {
      snapshot: { phase: 'pending', byId: {} },
      getSnapshot() { return this.snapshot },
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
      ready(id) {
        this.snapshot = { phase: 'ready', byId: { [id]: { id } } }
        for (const fn of listeners) fn()
      },
    }
    const services = {
      uiWorkspace: {
        openSession(id) { events.push(`open:${id}`) },
        async unarchiveSession(id) { events.push(`unarchive:${id}`) },
      },
      sessions: { list },
      workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: ['worker-demo'] }) } },
    }
    const opening = createSessionOpener({ get: name => services[name] }, { waitMs: 2000 })('worker-demo')
    check('the Session opener waits for a list that is still loading', events.length === 0, JSON.stringify(events))
    list.ready('worker-demo')
    await opening
    check('the Session opener unarchives first, then opens the executor Session',
      JSON.stringify(events) === JSON.stringify(['unarchive:worker-demo', 'open:worker-demo']), JSON.stringify(events))
  }
  {
    // A run that is still going creates its Session seconds before the reader clicks it, and the Host's retain decides
    // from the same list it pushes: the first attempt refuses the Session as unknown, the push that names it arrives a
    // moment later, and the second attempt lands. Refusing outright here is the false negative a WORKING run produced.
    const events = []
    const listeners = new Set()
    let snapshot = { phase: 'ready', byId: {} }
    const list = {
      getSnapshot: () => snapshot,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
      push() { snapshot = { phase: 'ready', byId: { 'worker-new': { id: 'worker-new' } } }; for (const fn of listeners) fn() },
    }
    const services = {
      uiWorkspace: {
        openSession(id) {
          if (snapshot.byId[id] === undefined) throw new Error(`unknown session ${id}`)
          events.push(`open:${id}`)
        },
      },
      sessions: { list },
      workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: [] }) } },
    }
    setTimeout(() => list.push(), 30)
    await createSessionOpener({ get: name => services[name] }, { waitMs: 20, retryMs: 2000 })('worker-new')
    check('a Session a live run just created is opened once the list push names it',
      JSON.stringify(events) === JSON.stringify(['open:worker-new']), JSON.stringify(events))
  }
  {
    // A run that is STILL going can leave its Session on disk with no push at all, so the page's list stays stale for
    // its whole life and the Host's retain keeps refusing a Session that exists. The catalog's implementation `refresh()`
    // is the lever: one fresh pull, then the jump lands without waiting for a push that never comes.
    const events = []
    const listeners = new Set()
    let snapshot = { phase: 'ready', byId: {} }
    const list = {
      getSnapshot: () => snapshot,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    }
    const services = {
      uiWorkspace: {
        openSession(id) {
          if (snapshot.byId[id] === undefined) throw new Error(`unknown session ${id}`)
          events.push(`open:${id}`)
        },
      },
      sessions: {
        list,
        async refresh() {
          events.push('refresh')
          snapshot = { phase: 'ready', byId: { 'worker-stale': { id: 'worker-stale' } } }
          for (const fn of listeners) fn()
        },
      },
      workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: [] }) } },
    }
    await createSessionOpener({ get: name => services[name] }, { waitMs: 20, retryMs: 20 })('worker-stale')
    check('a stale list is pulled again before the Session jump gives up',
      JSON.stringify(events) === JSON.stringify(['refresh', 'open:worker-stale']), JSON.stringify(events))
  }
  {
    // A pull that still does not name the Session is a refusal like any other: one refresh, no second open, and the
    // host's words survive into the message.
    const events = []
    const services = {
      uiWorkspace: {
        openSession(id) { events.push(`open:${id}`); throw new Error(`unknown session ${id}`) },
      },
      sessions: {
        list: { getSnapshot: () => ({ phase: 'ready', byId: {} }), subscribe: () => () => {} },
        async refresh() { events.push('refresh') },
      },
      workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: [] }) } },
    }
    const failure = await createSessionOpener({ get: name => services[name] }, { waitMs: 20, retryMs: 20 })('worker-void')
      .then(() => undefined, error => error)
    check('a pull that still misses the Session reports unavailable, quoting the host',
      failure?.message === 'session-open-unavailable'
        && events.filter(event => event === 'refresh').length === 1
        && events.filter(event => event === 'open:worker-void').length === 1
        && String(openSessionMessage(failure, t)).includes('unknown session worker-void'),
      JSON.stringify({ events, message: String(failure?.message) }))
  }
  {
    const services = {
      uiWorkspace: { openSession() { throw new Error('unknown session worker-gone') } },
      sessions: {
        list: { getSnapshot: () => ({ phase: 'ready', byId: {} }), subscribe: () => () => {} },
      },
      workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: [] }) } },
    }
    const failure = await createSessionOpener({ get: name => services[name] }, { waitMs: 20, retryMs: 20 })('worker-gone')
      .then(() => undefined, error => error)
    check('a Session the list never names reports the unavailable code',
      failure?.message === 'session-open-unavailable', String(failure?.message))
    check('the unavailable message quotes the host reason, so a stale list is not read as a deleted Session',
      String(openSessionMessage(failure, t)).includes('unknown session worker-gone'), String(openSessionMessage(failure, t)))
  }
  {
    const services = {
      uiWorkspace: { openSession() { throw new Error('unknown session worker-gone') } },
      sessions: { list: { getSnapshot: () => ({ phase: 'pending', byId: {} }), subscribe: () => () => {} } },
      workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: [] }) } },
    }
    const failure = await createSessionOpener({ get: name => services[name] }, { waitMs: 20 })('worker-gone')
      .then(() => undefined, error => error)
    check('a Session the host refuses reports the unavailable code instead of navigating',
      failure?.message === 'session-open-unavailable', String(failure?.message))
    check('the unavailable failure reads as a sentence, not as a code',
      String(openSessionMessage(failure, t)).includes('会话列表'), String(openSessionMessage(failure, t)))
    const missing = await createSessionOpener({ get: () => undefined }, { waitMs: 20 })('worker-gone')
      .then(() => undefined, error => error)
    check('a host without uiWorkspace reports the unsupported code',
      missing?.message === 'session-open-unsupported', String(missing?.message))
  }
  {
    // A Session the client's list does not name yet is the host's call, not this panel's: the list can lag behind a
    // Session the executor just created, and refusing there is a false negative the reader cannot act on.
    const calls = []
    const services = {
      uiWorkspace: { openSession: id => calls.push(id) },
      sessions: { list: { getSnapshot: () => ({ phase: 'ready', byId: {} }) } },
      workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: [] }) } },
    }
    await createSessionOpener({ get: name => services[name] }, { waitMs: 20 })('worker-unlisted')
    check('a Session missing from the client list still reaches the host',
      calls.join(',') === 'worker-unlisted', JSON.stringify(calls))
  }
  {
    const calls = []
    const services = {
      uiWorkspace: { openSession: id => calls.push(id) },
      sessions: { list: { getSnapshot: () => ({ phase: 'pending', byId: {} }) } },
      workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: [] }) } },
    }
    await createSessionOpener({ get: name => services[name] }, { waitMs: 20 })('worker-late')
    check('a Session list that never becomes ready still hands the jump to the host',
      calls.join(',') === 'worker-late', JSON.stringify(calls))
  }
  {
    const calls = []
    const services = {
      uiWorkspace: { openSession: id => calls.push(id) },
      sessions: { list: { getSnapshot: () => ({ phase: 'ready' }) } },
      workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: [] }) } },
    }
    await createSessionOpener({ get: name => services[name] }, { waitMs: 20 })('worker-plain')
    check('a Session list this host cannot describe never blocks the jump',
      calls.join(',') === 'worker-plain', JSON.stringify(calls))
  }
  check('detail nav keeps every jump (request, handover, automation and the timeline included) in a dedicated cluster', rootElement.querySelectorAll('.sa-detail-jumps .sa-detail-jump').length === 8,
  String(rootElement.querySelectorAll('.sa-detail-jumps .sa-detail-jump').length))
{
  // jsdom has no layout, so the sticky bar (which appears once the head scrolls under the nav) is forced by stubbing the
  // two rects its measure() reads. The menu used to stay behind in the scrolled-away head: the primary action moved into
  // the sticky bar and verify/CI/publish/retry became unreachable without scrolling back up.
  // The client schedules that measurement on the bare `requestAnimationFrame`; jsdom exposes it on the window, not on the
  // scope the bundle is evaluated in.
  const hadRaf = typeof globalThis.requestAnimationFrame === 'function'
  if (!hadRaf) {
    globalThis.requestAnimationFrame = callback => setTimeout(() => callback(Date.now()), 0)
    globalThis.cancelAnimationFrame = id => clearTimeout(id)
  }
  const headNode = rootElement.querySelector('.sa-page-head')
  const scrollNode = rootElement.querySelector('.sa-scroll')
  const restore = []
  const rectFor = (node, rect) => {
    const original = node.getBoundingClientRect
    restore.push(() => { node.getBoundingClientRect = original })
    node.getBoundingClientRect = () => ({ ...rect, x: rect.left, y: rect.top, toJSON() { return rect } })
  }
  if (headNode && scrollNode) {
    rectFor(headNode, { top: -400, bottom: -40, height: 360, left: 0, right: 900, width: 900 })
    rectFor(scrollNode, { top: 0, bottom: 700, height: 700, left: 0, right: 900, width: 900 })
    scrollNode.dispatchEvent(new window.Event('scroll', { bubbles: false }))
    for (let i = 0; i < 4; i += 1) await sleep(20)
  }
  const bar = rootElement.querySelector('.sa-detail-nav .sa-detail-context-action')
  check('the scrolled-away head hands the ⋯ menu to the sticky bar, not just the primary action',
    Boolean(bar?.querySelector('.sa-menu-trigger')),
    bar?.textContent?.slice(0, 120) ?? 'no sticky action cluster')
  check('the head and the sticky bar never both carry the ⋯ menu',
    rootElement.querySelectorAll('.sa-menu-trigger').length >= 1
    && !(rootElement.querySelector('.sa-page-head .sa-menu-trigger') && bar?.querySelector('.sa-menu-trigger')),
    String(rootElement.querySelectorAll('.sa-menu-trigger').length))
  // Back to the head on screen: measure() ignores a zero-height head, so restoring the real rects alone would leave the
  // bar stuck for every later assertion on the page head.
  if (headNode && scrollNode) {
    const visible = { top: 0, bottom: 360, height: 360, left: 0, right: 900, width: 900 }
    headNode.getBoundingClientRect = () => ({ ...visible, x: 0, y: 0, toJSON() { return visible } })
    scrollNode.dispatchEvent(new window.Event('scroll', { bubbles: false }))
    for (let i = 0; i < 4; i += 1) await sleep(20)
  }
  for (const undo of restore) undo()
  if (!hadRaf) { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame }
}
check('long ticket detail offers in-page jump navigation', rootElement.querySelectorAll('.sa-detail-nav .sa-detail-jump').length === 8,
  String(rootElement.querySelectorAll('.sa-detail-nav .sa-detail-jump').length))
check('jump nav names the request block (R2-09)', [...rootElement.querySelectorAll('.sa-detail-jump')].some(node => (node.textContent ?? '').trim() === '需求'),
  [...rootElement.querySelectorAll('.sa-detail-jump')].map(node => node.textContent).join(','))
check('jump nav names the automation block', [...rootElement.querySelectorAll('.sa-detail-jump')].some(node => (node.textContent ?? '').trim() === '自动化'),
  [...rootElement.querySelectorAll('.sa-detail-jump')].map(node => node.textContent).join(','))
// The automation block is a folded setting, and saving only appears once the form differs from the stored config.
const automationSection = rootElement.querySelector('#sa-automation')
check('automation is a folded setting, not an always-open card', Boolean(automationSection?.querySelector('details > summary')),
  automationSection?.textContent?.slice(0, 80) ?? 'no section')
check('automation save is hidden while the form matches the stored config',
  ![...rootElement.querySelectorAll('#sa-automation button')].some(node => (node.textContent ?? '').trim() === '保存自动化'),
  automationSection?.textContent?.slice(0, 120) ?? 'no section')
// P1-7 activities no longer own a second timeline section; when the host sends them they fold inside the timeline.
const timelineSection = rootElement.querySelector('#sa-ticket-timeline')
check('activities no longer own a second timeline section', !sectionTitles.includes('活动'), JSON.stringify(sectionTitles))
check('any activity fold lives inside the timeline',
  [...rootElement.querySelectorAll('.sa-detail-jumps')].length === 1
  && [...rootElement.querySelectorAll('details > summary')].filter(node => /宿主活动记录|Host activity/.test(node.textContent ?? ''))
    .every(node => node.closest('#sa-ticket-timeline')),
  timelineSection?.textContent?.slice(0, 120) ?? 'no timeline')
{
  // U-01: `scrollIntoView` scrolls every scrollable ancestor, including the host frame the panel is mounted in, so a
  // section jump used to drag the whole DSH shell. Stand in a host frame that follows the browser API and fail if the
  // panel reaches for it at all: the jump must move only the panel's own `.sa-scroll`.
  const hostFrame = { scrollTop: 0 }
  let scrollCalls = 0
  const originalScrollIntoView = window.Element.prototype.scrollIntoView
  window.Element.prototype.scrollIntoView = function () { scrollCalls += 1; hostFrame.scrollTop += 184.5 }
  const jumpButtons = [...rootElement.querySelectorAll('.sa-detail-jumps .sa-detail-jump')]
  const acceptanceJump = jumpButtons.find(node => (node.textContent ?? '').trim() === '验收')
  acceptanceJump?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  check('a section jump scrolls the panel scroller, never a host ancestor (U-01)',
    Boolean(acceptanceJump) && scrollCalls === 0 && hostFrame.scrollTop === 0,
    `jump=${Boolean(acceptanceJump)} calls=${scrollCalls} hostScrollTop=${hostFrame.scrollTop}`)
  window.Element.prototype.scrollIntoView = originalScrollIntoView
}
check('empty gate results no longer own a section', !sectionTitles.includes('闸门结果') || Boolean(detailText.match(/失败策略|通过/)),
  JSON.stringify(sectionTitles))
// The gate section must render the gates the run actually recorded. A fixed standards/backend/frontend list printed
// three dashes for a repository that configures its own names while the rail above said "闸门 2/2".
check('gate results name the gates the run recorded, including repository-defined ones',
  /规范/.test(rootElement.querySelector('#sa-ticket-gates')?.textContent ?? '')
  && /demo-deploy/.test(rootElement.querySelector('#sa-ticket-gates')?.textContent ?? ''),
  rootElement.querySelector('#sa-ticket-gates')?.textContent?.slice(0, 220) ?? 'no gate section')
// P1-3: the acceptance round and its raw gate output live in 闸门结果. The delivery-evidence and acceptance-round
// cards were duplicates of what this page already says, so they are gone — and a regression that brings them back
// would put the same facts on screen twice.
const gateText = () => rootElement.querySelector('#sa-ticket-gates')?.textContent ?? ''
check('gate results name the acceptance round they came from', /第 1 轮/.test(gateText()), gateText().slice(0, 200))
check('gate results carry each gate raw output instead of a separate round card',
  /PASS standards/.test(gateText()) && /FAIL demo-access/.test(gateText()), gateText().slice(0, 300))
check('a check the run recorded no gate for still gets a row', /demo-access/.test(gateText()) && /失败/.test(gateText()),
  gateText().slice(0, 300))
check('a failing gate keeps its note and exit code', /缺少 CUX schema/.test(gateText()) && /exit 7/.test(gateText()),
  gateText().slice(0, 300))
check('gate results keep a mixed failure policy per gate', /自动修复/.test(gateText()) && /人工/.test(gateText()),
  gateText().slice(0, 300))
check('the delivery-evidence and acceptance-round cards are gone',
  !sectionTitles.includes('交付证据') && !sectionTitles.includes('验收轮次'), JSON.stringify(sectionTitles))
{
  // R2-09: the request is promoted to its own expanded section above the changes, instead of a disclosure folded
  // into the right-hand column of "what changed".
  const request = rootElement.querySelector('#sa-ticket-request')
  const changes = rootElement.querySelector('#sa-ticket-changes')
  const requestFirst = Boolean(request && changes
    && (request.compareDocumentPosition(changes) & window.Node.DOCUMENT_POSITION_FOLLOWING))
  check('the request is its own expanded section above the changes (R2-09)',
    Boolean(request) && Boolean(request.querySelector('.sa-md')) && !request.querySelector('details') && requestFirst,
    request?.textContent?.slice(0, 120) ?? 'no request section')
  const foldedRequest = changes
    ? [...changes.querySelectorAll('details summary')].some(node => (node.textContent ?? '').trim() === '需求')
    : false
  check('changes no longer folds the request away (R2-09)',
    Boolean(changes) && !foldedRequest && (changes.textContent ?? '').indexOf('改动文件') >= 0,
    changes?.textContent?.slice(0, 200) ?? 'no changes section')
}
check('sign-off note and the action cluster ride on the title row',
  Boolean(rootElement.querySelector('.sa-page-head-actions .sa-page-head-note'))
  && Boolean(rootElement.querySelector('.sa-page-head-actions [aria-haspopup="menu"]')),
  rootElement.querySelector('.sa-page-head-actions')?.textContent?.slice(0, 120) ?? 'no head actions')
const filesToggle = [...rootElement.querySelectorAll('.sa-changes-side button')].find(node => /显示更多/.test(node.textContent ?? ''))
// The overflow files live in their own region that is present but `hidden` while collapsed, so aria-expanded and the
// rendered state agree (audit B round two).
const filesMore = () => rootElement.querySelector('#sa-changed-files-more')
const fileRows = () => rootElement.querySelectorAll('#sa-changed-files .sa-file-diff').length
const allFileRows = () => rootElement.querySelectorAll('.sa-changes-side .sa-file-diff').length
check('a long changed-file list starts compact with a show-more control',
  Boolean(filesToggle) && fileRows() === 5 && filesMore()?.hidden === true,
  `rows=${fileRows()} more=${Boolean(filesMore())} hidden=${filesMore()?.hidden}`)
// The attribute alone proved nothing: .sa-list sets display:flex, which outranked the UA [hidden] rule, so all eight
// files painted while the toggle flipped an attribute with no visible effect. jsdom does not cascade stylesheets, so
// the guard is on the rule itself (a browser honours !important over the class rule).
check('a stylesheet rule makes [hidden] beat a class that sets display',
  /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/.test(PANEL_CSS),
  PANEL_CSS.match(/\[hidden\][^}]*\}/)?.[0] ?? 'no [hidden] rule')
// The prototype stylesheet ships fixed light hexes; under dark the panel remaps the prototype's own variables onto the
// harness alias tokens independently of system preference. The host can explicitly select either theme;
// a media-only override does not cover that path. Browser evidence covers actual computed colors.
const darkBlock = PANEL_CSS.match(/\.sa-proto\.sa-proto \{([^}]*--bg:[^}]*)\}/)?.[1] ?? ''
check('both Host themes remap the prototype variables without relying on system preference',
  /\.sa-proto/.test(PANEL_CSS) === false || (/--bg:\s*var\(--dsw-alias-bg-base\)/.test(darkBlock)
    && /--text-2:\s*var\(--dsw-alias-label-secondary\)/.test(darkBlock)
    && /--line:\s*color-mix\(in oklab, var\(--dsw-alias-label-primary\)/.test(darkBlock)),
  darkBlock.trim().slice(0, 120) || 'no dark block')

// Same trap one layer down: the prototype paints ink-filled buttons and avatars with a literal white, which turns into
// white-on-white once --ink is remapped to a light label colour in dark.
const onInk = PANEL_CSS.match(/\.sa-proto\.sa-proto \.btn-primary,[^{]*\{([^}]*)\}/)?.[1] ?? ''
check('dark mode turns the on-ink white text into the page background',
  !/\.sa-proto/.test(PANEL_CSS) || /color:\s*var\(--dsw-alias-bg-base\)/.test(onInk),
  onInk.trim().slice(0, 120) || 'no on-ink override')

filesToggle?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(300)
check('show more reveals every changed file',
  allFileRows() === 8 && filesMore()?.hidden === false
    && [...rootElement.querySelectorAll('.sa-changes-side button')].some(node => (node.textContent ?? '').trim() === '收起'),
  `rows=${allFileRows()} hidden=${filesMore()?.hidden}`)
const collapseFiles = [...rootElement.querySelectorAll('.sa-changes-side button')].find(node => (node.textContent ?? '').trim() === '收起')
collapseFiles?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(300)
check('the changed-file list collapses again', fileRows() === 5 && filesMore()?.hidden === true,
  `rows=${fileRows()} hidden=${filesMore()?.hidden}`)
// P1 §3.2: every changed file row opens that file's own patch (one on-demand request per click).
const fileDiffButtons = () => [...rootElement.querySelectorAll('.sa-changes-side .sa-file-diff')]
check('every changed file row is a diff entry point', fileDiffButtons().length === 8,
  `rows=${fileDiffButtons().length}`)
fileDiffButtons()[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(400)
const diffModal = rootElement.querySelector('.sa-diff-modal')
check('clicking a file opens its own patch dialog', Boolean(diffModal?.querySelector('.sa-diff')), diffModal?.textContent?.slice(0, 160) ?? 'no dialog')
check('the dialog is scoped to the clicked file',
  (diffModal?.textContent ?? '').includes('demo/one/File.java') && !(diffModal?.textContent ?? '').includes('demo/two/FileTest.java'),
  diffModal?.textContent?.slice(0, 200) ?? 'no dialog')
check('the per-file request carries the clicked path',
  calls.some(call => call === 'GET /superagent/api/engine/ticket/tkt_demo_accept/diff?path=demo%2Fone%2FFile.java'),
  calls.filter(call => call.includes('/diff')).join(','))
check('the patch colours added lines and names the file header',
  rootElement.querySelectorAll('.sa-diff-modal .sa-diff-add').length >= 1
  && rootElement.querySelectorAll('.sa-diff-modal .sa-diff-file').length >= 1,
  `adds=${rootElement.querySelectorAll('.sa-diff-modal .sa-diff-add').length} files=${rootElement.querySelectorAll('.sa-diff-modal .sa-diff-file').length}`)
check('the patch dialog summarises files, counts and the run',
  /1 个文件/.test(diffModal?.textContent ?? '') && /\+1/.test(diffModal?.textContent ?? '') && /运行 run_demo/.test(diffModal?.textContent ?? ''),
  diffModal?.textContent?.slice(0, 200) ?? 'no dialog')
rootElement.querySelector('.sa-diff-modal .sa-modal-close')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(200)
check('the patch dialog closes again', !rootElement.querySelector('.sa-diff-modal'), 'dialog still open')
  // P2: append a requirement and rerun. The form is part of the changes section, the history stays readable, and a
  // submit posts the revision (the host starts the dry run from there).
  const revisionInput = rootElement.querySelector('#sa-ticket-changes .sa-revision-input')
  check('detail offers an add-requirement form', Boolean(revisionInput), revisionInput ? 'present' : 'missing')
  check('revision history renders the earlier requirement', /修订历史（1）/.test(rootElement.querySelector('#sa-ticket-changes')?.textContent ?? ''),
    rootElement.querySelector('#sa-ticket-changes')?.textContent?.slice(-200) ?? 'no changes section')
  if (revisionInput) {
    // jsdom cannot type; call the controlled handler directly (identified by React's props key) so the form sees the
    // same onChange a person would trigger.
    const propsKey = Object.keys(revisionInput).find(key => key.startsWith('__reactProps$'))
    if (propsKey) revisionInput[propsKey].onChange?.({ target: { value: 'BI 表改到 CUX schema' } })
    else {
      const nativeValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
      nativeValue?.call(revisionInput, 'BI 表改到 CUX schema')
      revisionInput.dispatchEvent(new window.Event('input', { bubbles: true }))
    }
  }
  await sleep(200)
  const rerunButton = [...rootElement.querySelectorAll('#sa-ticket-changes button')]
    .find(node => (node.textContent ?? '').trim() === '追加并重跑')
  check('the rerun button enables once a requirement is typed', Boolean(rerunButton) && rerunButton.disabled !== true,
    String(rerunButton?.disabled))
  rerunButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  check('adding a requirement posts the revision',
    calls.some(call => call === 'POST /superagent/api/engine/ticket/tkt_demo_accept/revision'),
    calls.filter(call => call.includes('/revision')).join(','))
  check('the rerun is announced in the toast', /已追加要求，开始干跑重跑/.test(text()), text().slice(-200))
check('ticket id is copyable from the detail head', Boolean(rootElement.querySelector('.sa-page-head-meta .sa-copy-btn')),
    rootElement.querySelector('.sa-page-head-meta')?.textContent?.slice(0, 120) ?? '')
  check('repository name is not duplicated with its id', !/仓库名称[\s\S]{0,80}仓库 ID/.test(detailText), 'repo block')
  check('acceptance is shown once in the detail', (detailText.match(/已验收/g) ?? []).length <= 1,
    String((detailText.match(/已验收/g) ?? []).length))
  check('UAT card merges deploy job and status into one row', !detailText.includes('部署状态') && /部署\s*deploy_dev/.test(detailText), 'deploy rows')
  check('MR uses the MR # notation', /MR #\d+/.test(detailText) && !/!\d+/.test(detailText), 'MR label')
  check('rail gate result is a pass count', /通过|\d+\/\d+/.test(detailText) && /\d+\/\d+/.test(detailText), 'gate count')
  check('detail action bar is one primary plus an overflow menu',
    Boolean(rootElement.querySelector('.sa-main [aria-haspopup="menu"]')), 'menu trigger')
  const timeline = detailText.slice(detailText.indexOf('时间线'))
  check('timeline has no duplicated running/ok pairs', (timeline.match(/准备工作树/g) ?? []).length <= 1, String((timeline.match(/准备工作树/g) ?? []).length))
  const firstActor = rootElement.querySelector('.sa-timeline .sa-event-actor')
  check('timeline rows start with an absolute time', Boolean(firstActor && /\d{1,2}:\d{2}/.test(firstActor.textContent ?? '')), firstActor?.textContent?.slice(0, 80))
  check('timeline no longer prints 40-char SHAs', !/[0-9a-f]{40}/.test(timeline), 'sha')
  // Same shape as the file list: recent events in the always-visible list, the older ones in a region that is
  // `hidden` while collapsed.
  const timelineEvents = () => rootElement.querySelectorAll('.sa-timeline .sa-event').length
  const recentEvents = () => rootElement.querySelectorAll('#sa-timeline-events .sa-event').length
  const moreEvents = () => rootElement.querySelector('#sa-timeline-more')
  const collapsedEvents = recentEvents()
  const expandButton = [...rootElement.querySelectorAll('.sa-main button')].find(node => /展开全部/.test(node.textContent ?? ''))
  check('timeline collapses long histories by default',
    collapsedEvents <= 8 && moreEvents()?.hidden === true && Boolean(expandButton),
    `events=${collapsedEvents} hidden=${moreEvents()?.hidden}`)
  expandButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  check('timeline expands to the full history', timelineEvents() > collapsedEvents && moreEvents()?.hidden === false,
    `after=${timelineEvents()} hidden=${moreEvents()?.hidden}`)
  const collapseButton = [...rootElement.querySelectorAll('.sa-main button')].find(node => (node.textContent ?? '').trim() === '收起')
  collapseButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  check('timeline can collapse again', recentEvents() === collapsedEvents && moreEvents()?.hidden === true,
    `back=${recentEvents()} hidden=${moreEvents()?.hidden}`)
  // AC-FIX-LEDGER-05: 改动内容不再重复仓库配置，仓库名只在页头出现一次。
  {
    const changesText = rootElement.querySelector('#sa-ticket-changes')?.textContent ?? ''
    const headText = rootElement.querySelector('.sa-page-head')?.textContent ?? ''
    const repoName = /仓库：\s*([^\s·]+)/.exec(headText)?.[1] ?? ''
    const pageText = rootElement.textContent ?? ''
    const repoMentions = repoName ? (pageText.match(new RegExp(repoName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) ?? []).length : 0
    check('AC-FIX-LEDGER-05 改动内容移除仓库配置五项',
      Boolean(changesText) && !/仓库名称|本地路径|分支：|工作树：|验证方式|验收方式/.test(changesText)
        && !/worktree-demo|feature\/tkt_demo_accept/.test(changesText),
      changesText.slice(0, 260))
    check('AC-FIX-LEDGER-05 仓库名只在页面头部出现一次',
      Boolean(repoName) && /仓库：/.test(headText)
        && (pageText.match(/仓库：/g) ?? []).length === 1
        && !new RegExp(repoName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(changesText),
      `repo=${repoName} mentions=${repoMentions} labels=${(pageText.match(/仓库：/g) ?? []).length}`)
  }
  // AC-FIX-LEDGER-06: 交接 run 链接展开运行记录、定位高亮目标行，并用 replace 保留返回路径。
  {
    const backBefore = rootElement.querySelector('.sa-page-head button')?.textContent?.trim() ?? ''
    const runsToggle = rootElement.querySelector('#sa-ticket-runs .sa-section-toggle')
    const runLink = [...rootElement.querySelectorAll('#sa-ticket-handoff details.sa-folded button[title]')]
      .find(node => /^run_demo/.test(node.getAttribute('title') ?? ''))
    const targetRun = runLink?.getAttribute('title') ?? ''
    check('AC-FIX-LEDGER-06 交接卡提供可点击的运行链接',
      Boolean(runLink) && Boolean(targetRun) && runsToggle?.getAttribute('aria-expanded') === 'false',
      `run=${targetRun} expanded=${runsToggle?.getAttribute('aria-expanded')}`)
    runLink?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(500)
    const targetRow = targetRun ? rootElement.querySelector(`#sa-run-${targetRun}`) : null
    const backAfter = rootElement.querySelector('.sa-page-head button')?.textContent?.trim() ?? ''
    check('AC-FIX-LEDGER-06 点击 run 链接展开运行记录并高亮定位目标行',
      rootElement.querySelector('#sa-ticket-runs .sa-section-toggle')?.getAttribute('aria-expanded') === 'true'
        && rootElement.querySelector('#sa-ticket-runs-body')?.hidden === false
        && targetRow?.getAttribute('data-run-focused') === 'true'
        && targetRow?.classList.contains('sa-row-focus'),
      `expanded=${rootElement.querySelector('#sa-ticket-runs .sa-section-toggle')?.getAttribute('aria-expanded')} focused=${targetRow?.getAttribute('data-run-focused')}`)
    check('AC-FIX-LEDGER-06 点击 run 链接后返回标签仍是驾驶舱',
      Boolean(backBefore) && backBefore === backAfter && !/演示：验收按钮流程/.test(backAfter),
      `before=${backBefore} after=${backAfter}`)
  }
  // AC-FIX-LEDGER-06: 带 run 参数深链（hash 变更）同样展开并定位。
  {
    window.location.hash = `#sa=${encodeURIComponent(JSON.stringify({ page: 'execution', id: 'tkt_demo_accept', run: 'run_demo_old' }))}`
    window.dispatchEvent(new window.HashChangeEvent('hashchange'))
    await sleep(600)
    const deepRow = rootElement.querySelector('#sa-run-run_demo_old')
    check('AC-FIX-LEDGER-06 带 run 参数深链展开并高亮目标运行',
      rootElement.querySelector('#sa-ticket-runs .sa-section-toggle')?.getAttribute('aria-expanded') === 'true'
        && rootElement.querySelector('#sa-ticket-runs-body')?.hidden === false
        && deepRow?.getAttribute('data-run-focused') === 'true',
      `focused=${deepRow?.getAttribute('data-run-focused')} expanded=${rootElement.querySelector('#sa-ticket-runs .sa-section-toggle')?.getAttribute('aria-expanded')}`)
  }
  writeFileSync('/tmp/render-detail.txt', detailText)
}
check('detail shows the acceptance card', text().includes('验收'), text().slice(0, 200))
if (uatReady) check('detail offers the UAT link', text().includes('打开 UAT'), text().slice(0, 300))
else skip('detail offers the UAT link', 'no uatUrl configured for the primary repository')
const passButton = clickByText('验收通过')
check('acceptance button exists', Boolean(passButton))
await sleep(500)
const confirm = [...rootElement.querySelectorAll('.sa-modal button')]
  .find(node => /验收通过/.test((node.textContent ?? '').trim()))
check('acceptance asks for confirmation', Boolean(confirm))
confirm?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(1600)
check('acceptance is recorded on the ticket', text().includes('已验收') && text().includes('确认验收通过') === false, text().slice(0, 240))
// O15: an accepted Ticket is done; its primary action must not invite another dry run.
const primaryLabels = [...rootElement.querySelectorAll('.sa-main .sa-btn-primary')].map(node => (node.textContent ?? '').trim())
check('accepted ticket has no dry-run primary action', !primaryLabels.includes('干跑执行'), JSON.stringify(primaryLabels))
const acceptCall = calls.find(call => call.includes('/accept'))
check('acceptance posts to engine/ticket/:id/accept', Boolean(acceptCall), String(acceptCall))

// Back to the desk: the accepted ticket must be gone from "needs you" and the count must drop.
const back = rootElement.querySelector('.sa-page-head button')
back?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(1200)
// The desk is read from the list route explicitly: the head's first button is not guaranteed to be the back link on a
// detail page, and this check is about what the desk derives, not about the affordance.
if (rootElement.querySelector('#sa-ticket-changes')) {
  window.location.hash = `#sa=${encodeURIComponent(JSON.stringify({ page: 'execution' }))}`
  window.dispatchEvent(new window.HashChangeEvent('hashchange'))
  await sleep(800)
}
const deskText = text()
// Other tickets (e.g. the two failed ones in real state) stay in "needs you", so count the accept actions rather than
// assuming an empty desk after one acceptance.
// The accepted Ticket must disappear from the derived desk. The demo row is the deterministic signal; other real
// items (parked gates, failures) may legitimately remain.
// The desk is gone: the accepted Ticket leaves the needs group and its queue row states the verdict instead.
openQueue()
await sleep(1200)
const acceptedRow = queueRow('演示：验收按钮流程')
check('an accepted Ticket reads as accepted in the queue, not as work still owed',
  Boolean(acceptedRow) && /已验收/.test(acceptedRow.textContent ?? ''), acceptedRow?.textContent?.slice(0, 200) ?? deskText.slice(0, 200))

// Non-acceptance actions must confirm visibly: the page-level poll emits a toast.
const pollButton = [...rootElement.querySelectorAll('button')]
  .find(node => (node.getAttribute('aria-label') ?? '') === '检查新消息')
pollButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(800)
const pollToast = rootElement.querySelector('.sa-toast')?.textContent ?? ''
check('header poll action reports a check in user language without internal jargon (AC-FIX-LAYOUT-06)',
  /检查完成/.test(pollToast) && /仅检查，未执行/.test(pollToast) && !/干跑|可接单/.test(pollToast),
  pollToast.slice(0, 220))
const checkedButton = [...rootElement.querySelectorAll('button')]
  .find(node => (node.getAttribute('aria-label') ?? '') === '已检查')
check('header check button has checking and done states (AC-FIX-LAYOUT-06)',
  checkedButton?.getAttribute('data-check-state') === 'done' && checkedButton?.getAttribute('aria-label') === '已检查'
    && checkedButton?.getAttribute('title') === '已检查'
    && t('actions.checking') === '检查中…' && t('actions.checkDone') === '已检查',
  `${checkedButton?.getAttribute('data-check-state')} ${checkedButton?.getAttribute('aria-label')} | ${t('actions.checking')} | ${t('actions.checkDone')}`)

// Multi-repository UI: the source page groups IM vs code; repository facts/tokens moved to their own Repositories tab,
// while Settings keeps only the link and the manual-ticket repository picker.
// 流水 › 来源: the three record feeds share one tab now (§13.4), so the old top-level click becomes tab + sub-tab.
tab('流水')
await sleep(700)
check('the flow page starts with its sub-tabs instead of a repeated page title',
  !rootElement.querySelector('.sa-pagebar')
    && Boolean(rootElement.querySelector('.sa-main .page-tabs')),
  rootElement.querySelector('.sa-main')?.textContent?.slice(0, 80) ?? 'no flow page')
const flowTabLabels = [...rootElement.querySelectorAll('.sa-main .sa-filters [role="tab"]')].map(node => (node.textContent ?? '').trim())
check('the flow sub-tabs carry their record counts', flowTabLabels.length === 4 && /^事实\d*$/.test(flowTabLabels[0])
  && flowTabLabels.slice(1).every(label => /^(来源|触发|评估)\d*$/.test(label)), JSON.stringify(flowTabLabels))
// §13.9: the flow page opens on the prototype's chronological fact table, not on a sub-ledger.
const flowFacts = rootElement.querySelector('.sa-flow-facts')
check('the flow page opens on the fact table with 时间/事件/目标/状态 per row',
  Boolean(flowFacts?.classList.contains('table')) && Boolean(flowFacts?.querySelector('.table-head'))
    && [...(flowFacts?.querySelectorAll('.table-row') ?? [])].length > 0
    && Boolean(flowFacts?.querySelector('.t-time'))
    && Boolean(flowFacts?.querySelector('.t-main'))
    && Boolean(flowFacts?.querySelector('.t-goal'))
    && Boolean(flowFacts?.querySelector('.t-status .state')),
  flowFacts?.textContent?.slice(0, 200) ?? 'no fact table')
{
  // §13.9/prototype: a flow row opens a drawer with chips, a title, key/value rows and the way out — not a jump.
  const firstRow = flowFacts?.querySelector('.table-row')
  firstRow?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const factDrawer = rootElement.querySelector('.sa-flow-drawer')
  const drawerChips = factDrawer?.querySelector('.detail-chips .state')
  const drawerRows = [...(factDrawer?.querySelectorAll('.kv .kv-row') ?? [])]
  const drawerActions = [...(factDrawer?.querySelectorAll('.drawer-actions button') ?? [])]
  check('a flow row opens a drawer with chips, a title, key/value rows and the way out',
    Boolean(factDrawer) && Boolean(drawerChips) && Boolean(factDrawer.querySelector('.detail-title'))
      && drawerRows.length >= 2 && drawerActions.length >= 1,
    factDrawer?.textContent?.slice(0, 160) ?? 'no fact drawer')
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(150)
  check('FactDrawer closes on Escape key', !rootElement.querySelector('.sa-flow-drawer'),
    rootElement.querySelector('.sa-flow-drawer') ? 'drawer stayed open' : 'closed')
  firstRow?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const openLedgerBtn = [...(rootElement.querySelectorAll('.sa-flow-drawer .drawer-actions button') ?? [])]
    .find(node => /打开台账/.test(node.textContent ?? ''))
  openLedgerBtn?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const activeFlowTab = [...rootElement.querySelectorAll('.sa-main .sa-filters [role="tab"]')]
    .find(node => node.getAttribute('aria-selected') === 'true')?.textContent ?? ''
  check('FactDrawer open-ledger button switches to the matching source/trigger/eval sub-tab',
    /^(来源|触发|评估)\d*$/.test(activeFlowTab.trim()), activeFlowTab)
}
flowTab('来源')
await sleep(1000)
const sourceText = text()
if (sourcePageReady) {
  check('source page shows both repositories', repoLabels.every(label => sourceText.includes(label)), sourceText.slice(0, 260))
  check('source page groups IM and code repositories', sourceText.includes('IM 消息源') && sourceText.includes('代码仓库'), sourceText.slice(0, 260))
  // The intake ledger is the page's main body: one record per message, and no second copy of the filtered messages.
  check('source page drops the duplicate filtered-message section', !/被过滤消息/.test(sourceText), sourceText.slice(0, 260))
  check('source page leads with the signal ledger', sourceText.indexOf('原始信号') < sourceText.indexOf('IM 消息源'),
    JSON.stringify({ signals: sourceText.indexOf('原始信号'), im: sourceText.indexOf('IM 消息源') }))
  check('source cards use the two-up grid', rootElement.querySelectorAll('.sa-cards-2').length >= 2,
    String(rootElement.querySelectorAll('.sa-cards-2').length))
  // C-13: one repository's check used to be rendered on every repository card and asked the host for "whatever repo has
  // a UAT url". The clicked card must carry the answer, and no other card may.
  const sourceCards = () => [...rootElement.querySelectorAll('.sa-main .sa-cards-2 .sa-card')]
  // The card to check is whichever execution card actually offers the action (a `manual` repository has no UAT).
  const uatButtonOf = (card) => [...card.querySelectorAll('button')]
    .find(node => (node.textContent ?? '').trim() === '检查 UAT')
  const checkedCard = sourceCards().find(card => { const button = uatButtonOf(card); return Boolean(button) && !button.disabled })
  const checkedRepo = checkedCard
    ? liveRepos.find(repo => (checkedCard.textContent ?? '').includes(repo.gitlab.project || repo.id)) : undefined
  const cardUat = checkedCard ? uatButtonOf(checkedCard) : undefined
  if (!checkedCard || !checkedRepo) skip('the UAT answer lands on the repository that was checked', 'no repository card offers an enabled UAT check')
  else {
    const lastRepo = checkedRepo
    const lastCard = checkedCard
    cardUat.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(500)
    check('the UAT request names the clicked repository', lastUatBody?.repoId === lastRepo.id,
      `${JSON.stringify(lastUatBody)} disabled=${cardUat.disabled} uat=${calls.filter(call => call.includes('uat')).join(',')}`)
    check('the UAT answer lands on the repository that was checked',
      (lastCard.textContent ?? '').includes('299') && sourceCards()
        .filter(card => card !== lastCard).every(card => !(card.textContent ?? '').includes('299')),
      sourceCards().map(card => (card.textContent ?? '').slice(0, 90)).join(' | '))
  }
} else {
  for (const name of ['source page shows both repositories', 'source page groups IM and code repositories', 'source cards use the two-up grid']) {
    skip(name, 'octo is not configured on this machine, so the source page renders its empty state')
  }
}
clickByText('设置')
await sleep(900)
clickByText('运行', '.sa-settings-nav button')
await sleep(900)
const settingsText = text()
// O18: each group carries a real H2 that mirrors its left-nav label; the generic section-title class stays out of it.
const settingsTitles = [...rootElement.querySelectorAll('.sa-main .sa-settings-title')].map(node => (node.textContent ?? '').trim())
check('settings groups carry an H2 heading that mirrors the navigation label',
  settingsTitles.length === 1 && settingsTitles[0] === '运行', JSON.stringify(settingsTitles))
check('run group no longer carries the repository list', !settingsText.includes('本地路径') && !settingsText.includes('前往仓库页管理'), settingsText.slice(0, 260))
check('run group no longer repeats read-only gates, repository and worktree rows at the bottom',
  !settingsText.includes('工作树根目录') && !settingsText.includes('规范、后端')
    && !rootElement.querySelector('.sa-main .sa-kv'),
  settingsText.slice(-260))
// The worker backend and its capability matrix were moved out of the run group into their own Worker group, so the
// run group no longer competes with them for the operator's attention.
check('run group no longer carries the worker backend or capability matrix',
  !settingsText.includes('Worker 后端') && !settingsText.includes('运行后端能力'), settingsText.slice(0, 400))
// 手工建单 is an Execution action: Settings no longer carries a second copy of the form, so this group must not offer
// a repository picker at all (the Execution modal check below covers the surviving one).
check('the run group offers no second manual-ticket form',
  !settingsText.includes('手工建单（测试）') && ![...rootElement.querySelectorAll('.sa-main select')]
    .some(select => [...select.options].some(option => option.value === 'ebs')),
  settingsText.slice(0, 400))
// The run timeout is editable (it used to be file-only, so a timed-out Ticket could not be retried with more time).
const timeoutInput = rootElement.querySelector('.sa-main input[aria-label="执行超时"]')
check('run timeout is editable from the run group',
  Boolean(timeoutInput) && timeoutInput.type === 'number' && Number(timeoutInput.max) === 1440,
  timeoutInput ? `${timeoutInput.type} ${timeoutInput.value}/${timeoutInput.min}-${timeoutInput.max}` : 'missing')
clickByText('Worker', '.sa-settings-nav button')
await sleep(800)
const workerText = text()
const workerTitles = [...rootElement.querySelectorAll('.sa-main .sa-settings-title')].map(node => (node.textContent ?? '').trim())
check('worker settings patch sends the enablement and routing tables it edits',
  JSON.stringify(settingsPatchOf('worker', { 'executor.workers': { dsh: { enabled: true } }, 'executor.routing': { defaultBackend: 'dsh' } }))
    === JSON.stringify({ 'executor.workers': { dsh: { enabled: true } }, 'executor.routing': { defaultBackend: 'dsh' } }))
// 1.3.0 removed staged execution: the worker group must not grow those three controls back.
check('worker group has no staged-execution controls',
  !/分阶段执行|实现后端|独立验收后端/.test(workerText)
    && !rootElement.querySelector('select[aria-label="实现后端"]')
    && !rootElement.querySelector('select[aria-label="独立验收后端"]'),
  workerText.slice(0, 400))
// 1.4.0 deleted the preset picker, the routing mode and the work-type preference table: one backend choice, no tables
// the operator has to fill in.
check('worker group no longer offers a preset, a routing mode or work-type preferences',
  !/Worker 预设|路由模式|任务类型偏好/.test(workerText)
    && !rootElement.querySelector('input[aria-label="Worker 预设（DSH）"]')
    && !rootElement.querySelector('select[aria-label="路由模式"]'),
  workerText.slice(0, 600))
check('worker group is its own H2 group', workerTitles.length === 1 && workerTitles[0] === 'Worker', JSON.stringify(workerTitles))
check('worker group lists every backend with its own enable switch',
  ['DSH（进程内）', 'Codex CLI（本机）', 'Claude Code CLI（本机）'].every(label => workerText.includes(label))
    && rootElement.querySelectorAll('.sa-main .sa-switch-row').length >= 3,
  String(rootElement.querySelectorAll('.sa-main .sa-switch-row').length))
{
  // A backend is one card: enable switch on top, CLI model and resolved path on their own line underneath.
  const cards = [...rootElement.querySelectorAll('.sa-main .sa-worker-backend')]
  check('worker group renders each backend as a card with its own meta line',
    cards.length === 3 && cards.every(card => card.querySelector('.sa-switch-row'))
      && cards.filter(card => /CLI/.test(card.textContent ?? ''))
        .every(card => card.querySelector('.sa-worker-meta') && card.querySelector('.sa-worker-model'))
      && cards.some(card => card.querySelector('.sa-worker-path')),
    cards.map(card => card.className).join(' | '))
}
check('worker group keeps one default backend and no fallback backend',
  workerText.includes('默认后端') && !workerText.includes('降级后端')
    && !rootElement.querySelector('select[aria-label="降级后端（可选）"]'), workerText.slice(0, 600))
// 1.5.0 deleted the capability matrix and the 降级后端 select: the only hard fact about a backend is whether it can
// take work right now, and that answer lives on the Bot page next to the backend card (§4).
check('worker group carries no capability matrix and no fallback select',
  !workerText.includes('运行后端能力') && !workerText.includes('流式事件')
    && !rootElement.querySelector('.sa-capabilities'), workerText.slice(0, 600))
// 1.5.2: the CLI model is chosen from what the CLI's configuration names, and the path the executor will spawn is shown
// read-only. Both are discovered — a text field here was asking the operator to guess.
const workerCliOptions = backend => [...rootElement.querySelectorAll('.sa-main select')]
  .filter(select => ['模型'].includes(select.getAttribute('aria-label')))
  .flatMap(select => [...select.options].map(option => option.textContent))
check('worker group offers each CLI its configured models and shows the resolved path read-only (1.5.2)',
  workerText.includes('/usr/local/bin/claude') && workerText.includes('/opt/homebrew/bin/codex')
    && !rootElement.querySelector('input[aria-label="CLI 路径"]')
    && workerCliOptions().includes('claude-sonnet-4-5') && workerCliOptions().includes('gpt-6-astra'),
  [...workerCliOptions()].join('|').slice(0, 200))
clickByText('写权限', '.sa-settings-nav button')
await sleep(800)
const writeText = text()
const writeTitles = [...rootElement.querySelectorAll('.sa-main .sa-settings-title')].map(node => (node.textContent ?? '').trim())
check('write group is its own H2 group', writeTitles.length === 1 && writeTitles[0] === '写权限', JSON.stringify(writeTitles))
check('write group holds the three executor write permissions',
  writeText.includes('允许推送分支') && writeText.includes('允许回群消息') && writeText.includes('允许合并 MR'), writeText.slice(0, 400))
check('the merge permission is marked as high risk', writeText.includes('高危'), writeText.slice(0, 400))
{
  // UI-05 生效预览（产品设计 §4.7）：纯函数按 draft 生成影响行，只汇总现有 status/goals 读模型。
  const impactData = { load: { running: 2, queued: 3, waiting: 4, failed: 1 },
    review: { counts: { pending: 5 } }, inbox: { blocking: 1 } }
  const impactGoals = [
    { projection: { state: 'active', stopped: false } },
    { projection: { state: 'blocked', stopped: false } },
    { projection: { state: 'queued', stopped: false } },
    { projection: { state: 'stopped', stopped: true } },
  ]
  const runImpact = settingsImpactOf('run', { 'executor.enabled': false, paused: true }, { data: impactData, goals: impactGoals })
  const byKey = lines => Object.fromEntries(lines.map(line => [line.key, line]))
  const runMap = byKey(runImpact)
  check('settings impact preview lists affected load, held queue and existing goals (UI-05)',
    runMap['executor-off']?.values?.queued === 3 && runMap['queue-held']?.values?.queued === 3
      && runMap.load?.values?.running === 2 && runMap.load?.values?.queued === 3 && runMap.load?.values?.waiting === 4
      && runMap.goals?.values?.active === 2 && runMap.goals?.values?.queued === 1
      && runImpact.some(line => line.textKey === 'st.impactGeneric'),
    JSON.stringify(runImpact))
  const workerImpact = byKey(settingsImpactOf('worker', { 'executor.workers': { dsh: { enabled: false } } },
    { data: impactData, goals: impactGoals }))
  check('settings impact preview names in-flight Runs kept on their backend snapshot (UI-05)',
    workerImpact.worker?.values?.running === 2 && workerImpact.load?.values?.running === 2,
    JSON.stringify(workerImpact))
  const notifyImpact = byKey(settingsImpactOf('notify', { 'notify.enabled': true }, { data: impactData, goals: impactGoals }))
  check('settings impact preview reports pending review confirmations (UI-05)',
    notifyImpact.notify?.values?.pending === 5, JSON.stringify(notifyImpact))
  check('settings impact preview stays empty for an unchanged draft (UI-05)',
    settingsImpactOf('run', {}, { data: impactData, goals: impactGoals }).length === 0)
  // AC-CONFIG-PREVIEW-01: budget, pilot and role config changes preview impacts from the shared pure function;
  // legacy configs missing the new fields fall back to defaults instead of throwing.
  const configData = { ...impactData, config: {
    executor: { maxConcurrent: 2, routing: { defaultBackend: 'dsh' }, workers: { dsh: { enabled: true } } },
    repos: [{ id: 'ebs', workflow: { coordination: { enabled: false }, nodeRoles: {}, stageRoles: {} } }],
  } }
  const budgetImpact = byKey(settingsImpactOf('run', { 'executor.maxConcurrent': 4 }, { data: configData, goals: [] }))
  check('budget cap patch previews affected target, from/to and running work (AC-CONFIG-PREVIEW-01)',
    budgetImpact['config-budget']?.textKey === 'st.impactBudget'
      && budgetImpact['config-budget']?.values?.from === 2 && budgetImpact['config-budget']?.values?.to === 4
      && budgetImpact['config-budget']?.values?.running === 2,
    JSON.stringify(budgetImpact['config-budget']))
  const legacyData = { ...impactData, config: { executor: {}, repos: [{ id: 'ebs' }] } }
  const pilotRows = impactPreviewOf(legacyData.config,
    applySettingsPatch(legacyData.config, { 'repos.ebs.workflow.coordination.enabled': true }),
    { running: 2 })
  const roleRows = impactPreviewOf(legacyData.config,
    applySettingsPatch(legacyData.config, { 'repos.ebs.workflow.nodeRoles': { implement: 'backend-dev' } }),
    { running: 2 })
  check('pilot and role changes preview rows with scope/history hints; legacy config falls back (AC-CONFIG-PREVIEW-01)',
    pilotRows.some(row => row.key === 'pilot:ebs' && row.values.running === 2
      && row.effectiveScope === 'new-runs' && row.historySnapshot === true)
      && roleRows.some(row => row.key === 'roles:ebs:nodeRoles' && row.values.roles.includes('implement')
        && row.values.running === 2),
    JSON.stringify([pilotRows, roleRows]))
  check('unchanged config produces no preview rows (AC-CONFIG-PREVIEW-01)',
    impactPreviewOf(legacyData.config, applySettingsPatch(legacyData.config, {}), { running: 2 }).length === 0
      && settingsImpactOf('run', { 'executor.maxConcurrent': 2 }, { data: configData, goals: [] })
        .every(line => line.key !== 'config-budget'))
  const riskBudget = riskChangesOf({ 'executor.maxConcurrent': 8 }, configData.config)
  const riskPilot = riskChangesOf({ 'repos.ebs.workflow.coordination.enabled': true }, configData.config)
  check('high-risk changes sync for budget and pilot patches (AC-CONFIG-PREVIEW-01)',
    riskBudget.some(change => change.key === 'executor.maxConcurrent')
      && riskPilot.some(change => change.key.includes('coordination.enabled')),
    JSON.stringify([riskBudget, riskPilot]))
  const riskRouting = riskChangesOf({ 'executor.routing': { defaultBackend: 'codex', fallback: ['dsh'] } }, configData.config)
  const riskRoutingText = riskChangeText(t, riskRouting.find(change => change.key === 'executor.routing'))
  const riskWorkers = riskChangesOf({ 'executor.workers': { dsh: { enabled: false }, codex: { enabled: true } } }, configData.config)
  const riskWorkersText = riskChangeText(t, riskWorkers.find(change => change.key === 'executor.workers'))
  check('high-risk changes for routing and workers render formatted from/to text (AC-CONFIG-PREVIEW-01)',
    riskRoutingText.includes('dsh → codex > dsh') && !riskRoutingText.includes('[object Object]')
      && riskWorkersText.includes('dsh:on → codex:on, dsh:off') && !riskWorkersText.includes('[object Object]'),
    JSON.stringify({ riskRoutingText, riskWorkersText }))
  // AC-CONFIG-PREVIEW-02: previews count in-flight Runs (activeRuns), the same number the Host's previewContext uses.
  const activeRunData = { ...configData, load: { ...impactData.load, running: 2, activeRuns: 5 } }
  const activeBudget = byKey(settingsImpactOf('run', { 'executor.maxConcurrent': 4 }, { data: activeRunData, goals: [] }))
  check('previews use activeRuns rather than the stage working-ticket count (AC-CONFIG-PREVIEW-02)',
    activeBudget['config-budget']?.values?.running === 5,
    JSON.stringify(activeBudget['config-budget']))
}
// 1.5.0 replaced the editable dispatch rules with a read-only 派单 group: it explains how the bot is decided, not how to
// configure it. The two editable facts it points at are the default bot (Bot page) and backend availability (Worker).
clickByText('派单', '.sa-settings-nav button')
await sleep(800)
const dispatchText = text()
// The prototype's pane is a `pane-head` with its own H2 plus numbered `row-btn` rules and a read-only savebar; it has
// no editable save bar of ours.
const dispatchHead = (rootElement.querySelector('.sa-main .pane-head h2')?.textContent ?? '').trim()
const dispatchRows = rootElement.querySelectorAll('.sa-main .sa-dispatch-row').length
check('dispatch group is its own read-only H2 group',
  dispatchHead === '派单' && dispatchRows >= 6
    && !rootElement.querySelector('.sa-main .sa-savebar'), JSON.stringify({ dispatchHead, dispatchRows }))
check('dispatch group explains candidates, pick, no-model, fallback, danger and explicit choice',
  ['候选', '先取后端此刻可用的 Bot', '挑选', '一次模型调用', '不调模型', '失败回退', '危险行为', '显式指定']
    .every(fact => dispatchText.includes(fact)), dispatchText.slice(0, 500))
check('dispatch group points at the Bot page and the Worker group instead of editing anything here',
  dispatchText.includes('打开 Bot 页') && dispatchText.includes('在「Bot」页选中它后点「设为默认」改')
    && dispatchText.includes('后端可用性在「Worker」组看'), dispatchText.slice(0, 500))
check('dispatch group no longer describes probes, rules or capability declarations as editable facts',
  !/分派规则|探针|能力声明可编辑/.test(dispatchText), dispatchText.slice(0, 500))
// Back to 写权限: the U-06 two-step saves below drive that group's switches.
clickByText('写权限', '.sa-settings-nav button')
await sleep(800)

const navLabels = [...rootElement.querySelectorAll('.sa-settings-nav .sa-settings-group')]
  .map(node => (node.textContent ?? '').trim()).filter(Boolean)
// Labels may carry the prototype's trailing `nav-count` ("仓库2"), so compare the names and ignore the digits.
const navNames = navLabels.map(label => label.replace(/\d+$/, ''))
check('settings rail separates writable groups from reference groups',
  navNames.slice(0, 7).join('/') === '来源/通知设置/评估/运行/Worker/写权限/仓库'
    && navNames.slice(7).join('/') === '派单/提示词'
    && Boolean(rootElement.querySelector('.sa-settings-nav-sep')) && text().includes('参考'), JSON.stringify(navLabels))
// The prototype's rails carry a count for the lists behind them (`nav-count`); repositories is the one the fixture has.
check('the settings rail shows how many repositories sit behind it (nav-count)',
  Boolean(rootElement.querySelector('.sa-settings-nav .nav-count')), 'no nav-count in the settings rail')

// The eval group became writable: the decision-model connection is edited here (地址/模型名/令牌 + 测试连接) instead
// of the read-only rows that used to point at live.json.
clickByText('评估', '.sa-settings-nav button')
await sleep(800)
const evalEndpointInput = rootElement.querySelector('.sa-main input#sa-field-judge-endpoint')
const evalModelInput = rootElement.querySelector('.sa-main input#sa-field-judge-model')
const evalTokenInput = rootElement.querySelector('.sa-main input#sa-field-judge-token')
const evalGroupText = text()
check('eval group edits the decision endpoint and model in place',
  Boolean(evalEndpointInput) && Boolean(evalModelInput) && !evalEndpointInput.disabled && !evalModelInput.disabled
    && evalGroupText.includes('模型地址') && evalGroupText.includes('模型名'),
  JSON.stringify({ endpoint: evalEndpointInput?.value, model: evalModelInput?.value }))
check('eval group offers the connection test and a write-only token editor',
  Boolean(evalTokenInput) && evalTokenInput.type === 'password'
    && [...rootElement.querySelectorAll('.sa-main button')].some(node => (node.textContent ?? '').includes('测试连接')),
  evalGroupText.slice(0, 400))
if (evalModelInput) {
  const evalPropsKey = Object.keys(evalModelInput).find(key => key.startsWith('__reactProps$'))
  if (evalPropsKey) evalModelInput[evalPropsKey].onChange?.({ target: { value: 'decision-model' } })
  else {
    const nativeValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
    nativeValue?.call(evalModelInput, 'decision-model')
    evalModelInput.dispatchEvent(new window.Event('input', { bubbles: true }))
  }
  await sleep(200)
  const evalSavebar = rootElement.querySelector('.sa-main .sa-savebar')
  check('editing the eval model opens the group save bar', evalSavebar?.getAttribute('data-state') === 'dirty',
    JSON.stringify({ state: evalSavebar?.getAttribute('data-state') }))
  const evalImpact = rootElement.querySelector('.sa-main .sa-impact')
  check('a dirty group shows the before-save effect preview (UI-05)',
    Boolean(evalImpact) && /生效预览/.test(evalImpact?.textContent ?? '')
      && /判定模型/.test(evalImpact?.textContent ?? '') && /已落账的评估结果不改写/.test(evalImpact?.textContent ?? ''),
    evalImpact?.textContent?.slice(0, 200) ?? 'no impact preview')
  // Leave the group clean again so the U-06 two-step saves below start from a stored state.
  ;[...rootElement.querySelectorAll('.sa-main .sa-savebar button')].pop()
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
}
// Back to 写权限 for the switch and two-step-save checks below.
clickByText('写权限', '.sa-settings-nav button')
await sleep(800)

// A switch row is text plus a control, not one big click target: clicking the title or the hint used to flip the
// setting (the row was a <label>). Only the track toggles now.
const pushRow = () => [...rootElement.querySelectorAll('.sa-main .sa-switch-row')]
  .find(node => node.querySelector('input[aria-label="允许推送分支"]'))
const pushInputOf = () => pushRow()?.querySelector('input')
const pushInitial = pushInputOf()?.checked
if (pushRow()) {
  pushRow().querySelector('.sa-switch-row-text').click()
  await sleep(120)
  check('clicking a switch row text does not toggle it',
    pushInputOf()?.checked === pushInitial, JSON.stringify({ before: pushInitial, after: pushInputOf()?.checked }))
  pushRow().querySelector('.sa-switch-track').click()
  await sleep(120)
  check('clicking the switch track still toggles it',
    pushInputOf()?.checked === !pushInitial, JSON.stringify({ before: pushInitial, after: pushInputOf()?.checked }))
  pushRow().querySelector('.sa-switch-track').click()
  await sleep(120)
}

// U-06: turning on a permission is not a one-step save. The save bar expands a plain-language change list first and
// the write happens only from that confirmation — a merge cannot be undone by turning the switch back off.
const settingsWrites = () => calls.filter(call => call === 'POST /superagent/api/engine/settings').length
const pushSwitch = rootElement.querySelector('.sa-main .sa-switch-row input[aria-label="允许推送分支"]')
const writesBefore = settingsWrites()
if (pushSwitch && !pushSwitch.disabled) {
  pushSwitch.click()
  await sleep(150)
  clickByText('保存', '.sa-savebar button')
  await sleep(200)
  const riskNode = rootElement.querySelector('.sa-risk')
  const riskText = riskNode ? riskNode.textContent : ''
  check('a high-risk save asks for a confirmation and writes nothing yet (U-06)',
    Boolean(riskNode) && riskText.includes('这次保存会改变高风险设置') && riskText.includes('确认后才会写入') && (riskText.includes('允许推送分支：执行器可以推分支到远端并建 MR')
        || riskText.includes('不再允许推送分支：执行器只到闸门为止'))
      && settingsWrites() === writesBefore, riskText.slice(0, 300))
  check('the high-risk confirmation also shows the effect preview (UI-05)',
    Boolean(riskNode) && riskText.includes('生效预览') && /当前负载|现有目标/.test(riskText), riskText.slice(0, 360))
  // N3: the confirmation must read the draft again at the moment of the click. Flip a second high-risk switch while
  // the list is open: the click must not write anything, and the list has to refresh to the new change set before a
  // second confirmation is accepted.
  const mergeSwitch = rootElement.querySelector('.sa-main .sa-switch-row input[aria-label="允许合并 MR"]')
  if (mergeSwitch && !mergeSwitch.disabled) {
    mergeSwitch.click()
    await sleep(150)
    clickByText('确认保存', '.sa-risk button')
    await sleep(250)
    const refreshedText = rootElement.querySelector('.sa-risk')?.textContent ?? ''
    check('confirming a stale change list re-reads the draft and asks again (U-06)',
      Boolean(rootElement.querySelector('.sa-risk')) && settingsWrites() === writesBefore
        && refreshedText.includes('推送分支') && refreshedText.includes('合并 MR'),
      JSON.stringify({ writes: settingsWrites() - writesBefore, text: refreshedText.slice(0, 240) }))
  } else {
    skip('confirming a stale change list re-reads the draft and asks again (U-06)',
      'no second writable high-risk switch on this machine')
  }
  clickByText('取消', '.sa-risk button')
  await sleep(150)
  check('cancelling the confirmation keeps the draft and writes nothing (U-06)',
    !rootElement.querySelector('.sa-risk') && settingsWrites() === writesBefore
      && Boolean(rootElement.querySelector('.sa-savebar')), String(settingsWrites() - writesBefore))
  // N3 (the other half): a field changed after the list was drawn is part of the write. The old one-step patch would
  // have dropped it.
  clickByText('保存', '.sa-savebar button')
  await sleep(250)
  const writesBeforeConfirm = settingsWrites()
  const replySwitch = rootElement.querySelector('.sa-main .sa-switch-row input[aria-label="允许回群消息"]')
  const replyWasOn = Boolean(replySwitch?.checked)
  if (replySwitch) {
    replySwitch.click()
    await sleep(150)
    clickByText('确认保存', '.sa-risk button')
    await sleep(300)
  }
  const confirmedBody = lastSettingsBody ?? {}
  check('the confirmation writes the draft it re-reads, including edits made after the list opened (U-06)',
    Boolean(replySwitch) && settingsWrites() === writesBeforeConfirm + 1
      && confirmedBody['executor.allowReply'] === !replyWasOn, JSON.stringify(confirmedBody).slice(0, 300))
  clickByText('放弃', '.sa-savebar button')
  await sleep(400)
} else {
  skip('a high-risk save asks for a confirmation and writes nothing yet (U-06)', 'no writable push switch on this machine')
  skip('confirming a stale change list re-reads the draft and asks again (U-06)', 'no writable push switch on this machine')
  skip('cancelling the confirmation keeps the draft and writes nothing (U-06)', 'no writable push switch on this machine')
  skip('the confirmation writes the draft it re-reads, including edits made after the list opened (U-06)', 'no writable push switch on this machine')
}

clickByText('通知设置', '.sa-settings-nav button')
await sleep(800)
const reviewSettingsText = text()
check('notification settings fold in the review switch and the shared reply window',
  reviewSettingsText.includes('评估确认（所有评估）') && reviewSettingsText.includes('通知回复人')
    && reviewSettingsText.includes('回复有效期') && !reviewSettingsText.includes('确认范围')
    && !reviewSettingsText.includes('允许在群里操作的人') && !reviewSettingsText.includes('可以填 Octo uid 或人名'),
  reviewSettingsText.slice(0, 500))
const clearPendingButton = [...rootElement.querySelectorAll('.sa-main button')]
  .find(button => (button.textContent ?? '').trim() === '清理待发历史通知')
check('notification settings offer the pending-history clear entry with its count',
  Boolean(clearPendingButton) && !clearPendingButton.disabled && text().includes('待发 3'),
  text().slice(-300))
clearPendingButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(150)
const clearArm = rootElement.querySelector('.sa-main .sa-risk[role="group"]')
check('clearing pending notifications asks for confirmation before writing',
  Boolean(clearArm) && text().includes('确认清理 3 条待发通知') && lastNotifyClearBody === null,
  clearArm?.textContent ?? text().slice(-300))
;[...clearArm?.querySelectorAll('button') ?? []]
  .find(button => (button.textContent ?? '').trim() === '取消')
  ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(150)
check('cancelling the clear confirmation writes nothing',
  !rootElement.querySelector('.sa-main .sa-risk[role="group"]') && lastNotifyClearBody === null,
  text().slice(-300))
clearPendingButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(150)
rejectNotifyClear = 'mock clear failure'
;[...rootElement.querySelectorAll('.sa-main .sa-risk[role="group"] button')]
  .find(button => (button.textContent ?? '').trim() === '确认清理')
  ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(400)
const clearAlert = [...rootElement.querySelectorAll('.sa-main [role="alert"]')]
  .find(element => (element.textContent ?? '').includes('清理失败'))
check('a failed clear surfaces the error and keeps the pending count',
  Boolean(clearAlert) && (clearAlert.textContent ?? '').includes('清理失败：mock clear failure')
    && text().includes('待发 3'),
  clearAlert?.textContent ?? text().slice(-300))
rejectNotifyClear = null
;[...rootElement.querySelectorAll('.sa-main .sa-risk[role="group"] button')]
  .find(button => (button.textContent ?? '').trim() === '确认清理')
  ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(500)
const clearStatus = [...rootElement.querySelectorAll('.sa-main [role="status"]')]
  .find(element => (element.textContent ?? '').includes('已清理'))
check('confirming the clear posts the operator reason and reports dropped count and backup',
  lastNotifyClearBody?.reason === 'operator-panel-clear-pending'
    && Boolean(clearStatus) && (clearStatus.textContent ?? '').includes('已清理 3 条待发通知')
    && (clearStatus.textContent ?? '').includes('notify.json.bak-test')
    && text().includes('待发 0'),
  `${JSON.stringify(lastNotifyClearBody)} / ${clearStatus?.textContent ?? text().slice(-300)}`)
const clearAfter = [...rootElement.querySelectorAll('.sa-main button')]
  .find(button => (button.textContent ?? '').trim() === '清理待发历史通知')
check('the clear entry disables with an empty hint once nothing is pending',
  Boolean(clearAfter) && clearAfter.disabled && text().includes('当前没有待发通知可清理'),
  `${Boolean(clearAfter)}/${clearAfter?.disabled} ${text().slice(-300)}`)
const UID = 'e9e4bc6bc6fe425dbd59c205789d20be'
const addButton = clickByText('添加', '.sa-responder-head button')
await sleep(150)
const notifySendersInput = rootElement.querySelector('.sa-main input#sa-field-notify-senders')
check('the responder list offers an add button that opens a name search',
  Boolean(addButton) && Boolean(notifySendersInput), String(Boolean(notifySendersInput)))
const typeSearch = async value => {
  const input = rootElement.querySelector('.sa-main input#sa-field-notify-senders')
  const key = Object.keys(input ?? {}).find(name => name.startsWith('__reactProps'))
  input[key].onChange({ target: { value } })
  await sleep(450) // debounce 200ms + one mocked lookup
  return input
}
if (notifySendersInput) {
  await typeSearch('祁聪聪')
  const options = [...rootElement.querySelectorAll('.sa-responder-options .sa-responder-option')]
  check('typing a name lists the matching member with their uid',
    options.length === 1 && (options[0].textContent ?? '').includes('祁聪聪')
      && (options[0].textContent ?? '').includes(UID),
    JSON.stringify(options.map(option => option.textContent)))
  options[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const row = rootElement.querySelector('.sa-responder-list .sa-responder-row')
  check('picking a member adds them to the responder list as name + uid',
    Boolean(row) && (row.textContent ?? '').includes('祁聪聪') && (row.textContent ?? '').includes(UID),
    JSON.stringify(row?.textContent))
  const remove = row?.querySelector('button')
  remove?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  check('a responder can be removed before saving',
    !rootElement.querySelector('.sa-responder-list .sa-responder-row')
      && text().includes('还没有人'), text().slice(-240))
  // Add again, then save: both allow-lists get the uids the picker produced.
  clickByText('添加', '.sa-responder-head button')
  await sleep(150)
  await typeSearch('祁聪聪')
  ;[...rootElement.querySelectorAll('.sa-responder-options .sa-responder-option')][0]
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  clickByText('保存', '.sa-savebar button')
  await sleep(400)
  const mergedBody = lastSettingsBody ?? {}
  check('one responder list is written to both review and notify allow-lists, as uids',
    JSON.stringify(mergedBody['notify.allowSenderIds'] ?? null) === `["${UID}"]`
      && JSON.stringify(mergedBody['review.allowSenderIds'] ?? null) === `["${UID}"]`,
    JSON.stringify(mergedBody).slice(0, 300))
  // A search with no match offers nothing to pick, and nothing reaches live.json.
  clickByText('添加', '.sa-responder-head button')
  await sleep(150)
  await typeSearch('查无此人')
  const unmatched = [...rootElement.querySelectorAll('.sa-responder-options .sa-responder-option')]
  check('a search with no match offers nothing to add',
    unmatched.length === 0 && !JSON.stringify(lastSettingsBody).includes('查无此人'),
    text().slice(-240))
  clickByText('添加', '.sa-responder-head button') // close the picker, leaving the saved list untouched
  await sleep(150)
} else {
  skip('typing a name lists the matching member with their uid', 'no responder add button')
  skip('picking a member adds them to the responder list as name + uid', 'no responder add button')
  skip('a responder can be removed before saving', 'no responder add button')
  skip('one responder list is written to both review and notify allow-lists, as uids', 'no responder add button')
  skip('a search with no match offers nothing to add', 'no responder add button')
}
clickByText('来源', '.sa-settings-nav button')
await sleep(900)
const sourceSettingsText = text()
const outlineHeaderIcons = [...rootElement.querySelectorAll('.sa-head .sa-icon-btn[data-variant="outline"]')]
check('header icon actions use the outline variant', outlineHeaderIcons.length >= 2, String(outlineHeaderIcons.length))
check('source settings offer group→repository bindings', sourceSettingsText.includes('来源群') && sourceSettingsText.includes('添加绑定'),
  sourceSettingsText.slice(0, 300))
check('source settings explain the 目标： prefix required for goal recognition',
  sourceSettingsText.includes('必须以「目标：」或「目标:」开头') && sourceSettingsText.includes('按普通工单接单'),
  sourceSettingsText.slice(0, 300))

// Repositories settings group: all repository facts, gates, token status and the write-only token editor live here,
// in the Settings left navigation rather than a top-level tab.
clickByText('仓库', '.sa-settings-nav button')
await sleep(900)
const reposText = text()
check('repositories group lists every repository', repoLabels.every(label => reposText.includes(label)), reposText.slice(0, 400))
const repoRowCount = rootElement.querySelectorAll('.sa-main .sa-repo-list .sa-repo-row').length
check('repositories group lists repositories as rows, not cards',
  repoRowCount === liveRepos.length && rootElement.querySelectorAll('.sa-main .sa-repo-list .sa-card').length === 0,
  `${repoRowCount}/${liveRepos.length}`)
check('repositories group carries the default repository summary', new RegExp(`${liveRepos.length} 个仓库 · 默认仓库 ${defaultRepoId}`).test(reposText), reposText.slice(0, 200))
check('repositories group shows gates and clone path', reposText.includes('闸门') && reposText.includes('本地路径'), reposText.slice(0, 300))
check('repositories group absorbs the deployment facts',
  reposText.includes('配置文件与路径') && reposText.includes('live.json'), reposText.slice(0, 500))
if (twoReposConfigured) {
  const tokenInputs = [...rootElement.querySelectorAll('.sa-main input[type="password"]')]
  check('repositories group offers a GitLab token editor', tokenInputs.length >= 2, `inputs=${tokenInputs.length}`)
} else skip('repositories group offers a GitLab token editor', 'only one repository (or none) configured on this machine')
check('token editor has a save button', [...rootElement.querySelectorAll('.sa-main button')]
  .some(button => (button.textContent ?? '').trim() === '保存令牌'))
check('repository card offers the read-only configuration test',
  [...rootElement.querySelectorAll('.sa-main button')].some(button => (button.textContent ?? '').trim() === '测试配置'))
// §5.3/§13.5: the repository's spec source is a fact on the card, and `repo.probe` is one read-only click from it.
const repoRowText = () => [...rootElement.querySelectorAll('.sa-main .sa-repo-row')]
  .map(node => node.textContent ?? '').join(' | ')
// §13.9: 仓库卡是按 label/value 排的定义列表，不是一行挤在一起的事实串。
check('the repository card lays its facts out as a definition list',
  [...rootElement.querySelectorAll('.sa-main .sa-repo-row dl.sa-repo-facts')].length > 0
    && [...rootElement.querySelectorAll('.sa-main .sa-repo-facts dt')].length
      === [...rootElement.querySelectorAll('.sa-main .sa-repo-facts dd')].length
    && [...rootElement.querySelectorAll('.sa-main .sa-repo-facts dt')].length >= 3,
  `dl ${rootElement.querySelectorAll('.sa-main .sa-repo-facts').length} · dt ${rootElement.querySelectorAll('.sa-main .sa-repo-facts dt').length}`)
check('repository card states where its AC table lives',
  repoRowText().includes('规格') && /规格\s*(docs\/specs\/|未声明)/.test(repoRowText()), repoRowText().slice(0, 400))
const probeButton = [...rootElement.querySelectorAll('.sa-main button')]
  .find(button => (button.textContent ?? '').trim() === '探测规格')
probeButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(600)
check('探测规格 posts repo.probe and reports the level and AC count',
  calls.some(call => /POST \/superagent\/api\/engine\/repo\/[^/]+\/probe$/.test(call))
    && /规格探测/.test(repoRowText()) && /级别 L2/.test(repoRowText()) && /5 条 AC/.test(repoRowText())
    && /方法 sa-method@1（enforce）/.test(repoRowText()) && /digest abcdef012345/.test(repoRowText()),
  repoRowText().slice(0, 500))
{
  const reportText = () => [...rootElement.querySelectorAll('[data-probe-report="true"]')]
    .map(node => node.textContent ?? '').join(' | ')
  check('UC-METHOD-UI-02 repository probe shows the method snapshot, specs and applicable checks',
    Boolean(rootElement.querySelector('[data-probe-snapshot="true"]'))
      && Boolean(rootElement.querySelector('[data-probe-specs="true"]'))
      && Boolean(rootElement.querySelector('[data-probe-checks="true"]'))
      && /SPEC-100 · v1\.0\.0 · approved · 风险 M · 5 条 AC/.test(reportText())
      && /规格检查/.test(reportText()) && /1 项/.test(reportText()),
    reportText().slice(0, 400))
  const probeAgain = [...rootElement.querySelectorAll('.sa-main button')]
    .find(button => (button.textContent ?? '').trim() === '探测规格')
  probeAgain?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(600)
  check('UC-METHOD-UI-02 a repeated probe renders the diff against the previous snapshot',
    Boolean(rootElement.querySelector('[data-probe-diff="true"]'))
      && /与上次探测一致/.test(reportText()),
    reportText().slice(0, 400))
}
check('UC-METHOD-UI-02 repository card exposes its method config row',
  /方法配置/.test(repoRowText()) && /继承全局默认|\{/.test(repoRowText()), repoRowText().slice(0, 400))
const editRepoButton = [...rootElement.querySelectorAll('.sa-main button')]
  .find(button => (button.textContent ?? '').trim() === '编辑')
editRepoButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(120)
check('UC-METHOD-UI-02 repository editor exposes the method override field',
  Boolean(rootElement.querySelector('.sa-modal textarea[aria-label="方法覆盖（JSON，可选）"]')), 'no method field')
check('repository edit previews the diff before saving',
  text().includes('保存前差异') && text().includes('尚未修改'), text().slice(-500))
// AC-10: gates are edited field by field (not one JSON blob) and a command/cwd/timeout/policy change must surface in
// the pre-save diff even when the gate count is unchanged.
const addGate = [...rootElement.querySelectorAll('.sa-modal button')]
  .find(button => (button.textContent ?? '').trim() === '添加闸门')
const gateNameInput = rootElement.querySelector('.sa-modal input[aria-label="闸门名称"]')
const gateCommandInput = rootElement.querySelector('.sa-modal input[aria-label="命令"]')
check('repository gate editor exposes per-gate fields and add/remove controls',
  Boolean(gateNameInput) && Boolean(gateCommandInput) && Boolean(addGate)
  && [...rootElement.querySelectorAll('.sa-modal button')].some(button => /删除这个闸门/.test(button.textContent ?? '')),
  rootElement.querySelector('.sa-modal')?.textContent?.slice(-300) ?? 'no modal')
if (gateNameInput && gateCommandInput) {
  const setGate = (node, value) => {
    node.value = value
    const key = Object.keys(node).find(name => name.startsWith('__reactProps'))
    node[key].onChange({ target: { value } })
  }
  setGate(gateNameInput, 'render-gate')
  setGate(gateCommandInput, 'echo changed')
  await sleep(80)
  check('a gate field change appears in the pre-save diff',
    /闸门「render-gate」/.test(text()) && /echo changed/.test(text()), text().slice(-400))
  // AC-10: the saved edit must survive a reload — the card previously kept showing the old name-only projection and
  // the reopened editor came back empty.
  const saveRepoButton = [...rootElement.querySelectorAll('.sa-modal button')]
    .find(button => (button.textContent ?? '').trim() === '保存')
  saveRepoButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(400)
  check('saving a repository edit keeps the edited gate on the card', text().includes('render-gate'), text().slice(-400))
  const reopenRepoButton = [...rootElement.querySelectorAll('.sa-main button')]
    .find(button => (button.textContent ?? '').trim() === '编辑')
  reopenRepoButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(150)
  const reopenedGates = [...rootElement.querySelectorAll('.sa-modal input[aria-label="闸门名称"]')].map(node => node.value)
  check('the reopened repository editor shows the saved gate fields',
    reopenedGates.includes('render-gate'), JSON.stringify(reopenedGates))
}
const cancelRepo = [...rootElement.querySelectorAll('.sa-modal button, .sa-dialog button')]
  .find(button => /取消|关闭/.test((button.textContent ?? '').trim()))
cancelRepo?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(80)

// Eval page (O9): the row leads with the judged message, and no English reason code leaks.
tab('流水')
await sleep(700)
flowTab('评估')
await sleep(1000)
const evalText = text()
if (evalReady) {
  check('eval rows lead with the judged message', /依据这个SQL|SELECT Gcc|修复：|报表/.test(evalText), evalText.slice(0, 500))
  check('eval rows no longer leak a raw reason key', !/contextOnly/.test(evalText), evalText.slice(0, 500))
  check('eval keeps the rule-by-rule fold', evalText.includes('逐条规则'), evalText.slice(0, 300))
  // The machine payload moved out of the UI for good: the rule table is the evidence, the JSON is not.
  check('eval no longer dumps the raw decision payload', !/原始决定|Raw decision/.test(evalText), evalText.slice(0, 300))
  check('eval ticket short codes open their ticket', rootElement.querySelectorAll('.sa-main .sa-row-meta button.sa-mono.sa-textlink').length >= 1,
    String(rootElement.querySelectorAll('.sa-main .sa-row-meta button.sa-mono.sa-textlink').length))
  check('eval rows identify their thread or ticket', rootElement.querySelectorAll('.sa-main .sa-row-meta .sa-mono').length >= 1,
    String(rootElement.querySelectorAll('.sa-main .sa-row-meta .sa-mono').length))
  check('eval rows show the shadow model opinion', evalText.includes('模型 93%') && evalText.includes('倾向接单'),
    evalText.slice(0, 500))
  // One way in instead of a run-id short link beside a ticket link (ui audit B). The two buttons that used to sit here
  // (查看工单 / 查看运行) opened the same page, so only one remains and it carries the run focus (user report 2026-11-26).
  check('eval rows offer one way into the Ticket they caused',
    evalText.includes('查看工单') && !evalText.includes('查看运行'), evalText.slice(0, 500))
  // One filter idiom on every page: kind, time window and the divergence/override view are segmented chip groups.
  check('eval filters keep chip groups for kind, window and view',
    rootElement.querySelectorAll('.sa-main .sa-filters .sa-segment').length >= 4
    && rootElement.querySelectorAll('.sa-main .sa-filters .sa-segmented-chips').length === 3,
    JSON.stringify({ chips: rootElement.querySelectorAll('.sa-main .sa-filters .sa-segment').length,
      groups: rootElement.querySelectorAll('.sa-main .sa-filters .sa-segmented-chips').length }))
  // AC-06/07: text/repository/reason/date filters are real controls, and the page can leave the first result page.
  const evalFilterInputs = [...rootElement.querySelectorAll('.sa-main .sa-filters input')]
  check('eval offers reason and date-range filters', evalFilterInputs.length >= 3,
    JSON.stringify(evalFilterInputs.map(input => input.getAttribute('type') ?? 'text')))
  check('eval has server-side pagination controls', Boolean(rootElement.querySelector('.sa-main .sa-pagination'))
    && rootElement.querySelectorAll('.sa-main .sa-pagination button').length === 2,
    rootElement.querySelector('.sa-main .sa-pagination')?.textContent ?? 'no pagination')
  // A deep link restores the filter state instead of only the page: changing the view writes it into the URL.
  const divergenceChip = [...rootElement.querySelectorAll('.sa-main .sa-filters button')]
    .find(button => (button.textContent ?? '').trim() === '模型分歧')
  divergenceChip?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(150)
  check('eval filters are written into the URL', new window.URL(window.location.href).searchParams.get('evalView') === 'divergence',
    new window.URL(window.location.href).search)
  const allViewChip = [...rootElement.querySelectorAll('.sa-main .sa-filters button')]
    .find(button => (button.textContent ?? '').trim() === '全部')
  allViewChip?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(100)
} else {
  for (const name of ['eval rows lead with the judged message', 'eval rows no longer leak a raw reason key',
    'eval keeps the rule-by-rule fold', 'eval no longer dumps the raw decision payload',
    'eval ticket short codes open their ticket', 'eval rows identify their thread or ticket',
    'eval rows show the shadow model opinion', 'eval filters are one row of chips (kind + time window)']) {
    skip(name, 'no decisions in this state, so the Eval page has no rows to check')
  }
}
// Execution ledger (round 4): evidence rail, stage filters, done summary, in-place manual Ticket.
openQueue()
await sleep(1200)
const execText = text()
check('execution list uses the ledger wrapper', Boolean(rootElement.querySelector('.sa-exec-queue')), execText.slice(0, 300))
const evidence = [...rootElement.querySelectorAll('.sa-exec-queue .sa-row-evidence')].map(node => (node.textContent ?? '').trim()).filter(Boolean)
check('execution rows carry an evidence rail', evidence.length >= 1 && /MR #|原因：|待你|本轮|分钟|分/.test(evidence.join(' ')),
  JSON.stringify(evidence.slice(0, 4)))
check('execution rows put their actions at the row end', rootElement.querySelectorAll('.sa-exec-queue .sa-row-actions').length
  === rootElement.querySelectorAll('.sa-exec-queue .sa-row').length, String(rootElement.querySelectorAll('.sa-exec-queue .sa-row').length))
check('stage filter keeps the counts for every stage', ['排队', '执行中', '等你处理', '失败', '已结束', '已忽略'].every(label => execText.includes(label)),
  execText.slice(0, 500))
check('execution ledger has a column header', ['工单', '证据', '操作'].every(label => (rootElement.querySelector('.sa-queue-head')?.textContent ?? '').includes(label)),
  rootElement.querySelector('.sa-queue-head')?.textContent ?? '')
const queueHead = rootElement.querySelector('.sa-queue-head')
// The header labels the whole ledger, so it leads it: it used to sit inside the first group (and under that group's
// title), where it read as a caption for 已结束 alone (review fix 1.1.8).
check('execution column header leads the ledger, above the group titles',
  Boolean(queueHead) && !queueHead.closest('.sa-section')
    && (queueHead.nextElementSibling?.classList.contains('sa-section')
      || queueHead.nextElementSibling?.nextElementSibling?.classList.contains('sa-section')),
  queueHead?.parentElement?.className ?? 'no header')
check('the queue drops the executor band, load bar and last-run row (AC-FIX-LAYOUT-05)',
  !rootElement.querySelector('.sa-queue-drawer .sa-executor-band')
    && !rootElement.querySelector('.sa-queue-drawer .sa-loadbar-meta')
    && !/最近一次执行/.test(rootElement.querySelector('.sa-queue-drawer')?.textContent ?? ''),
  rootElement.querySelector('.sa-queue-drawer .sa-queue-head')?.textContent ?? 'no queue head')
// The queue's control row: stage chips carry the counts, and grouping/ordering are labelled pickers (not a second
// filter row) with the current choice spelled out on the button.
const stageWords = /全部|等你处理|失败|执行中|排队|已结束|已忽略/
const stageButtons = [...rootElement.querySelectorAll('.sa-queue-drawer .sa-list-bar .sa-segment')]
  .filter(button => stageWords.test(button.textContent ?? ''))
check('execution offers seven stage chips with counts (the dismissed slice included)',
  stageButtons.length === 7 && /全部/.test(stageButtons[0]?.textContent ?? ''),
  JSON.stringify(stageButtons.map(button => (button.textContent ?? '').trim())))
check('stage chips print each stage count inside the chip', /全部\s*\d+/.test(stageButtons[0]?.textContent ?? ''),
  String(stageButtons[0]?.textContent))
// The Overview's "failed then dismissed" watch item deep-links this slice; it must be a real filter, not a dead chip.
const dismissedChip = stageButtons.find(button => /已忽略/.test(button.textContent ?? ''))
dismissedChip?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(300)
check('the dismissed chip filters the ended history and stays selected',
  dismissedChip?.getAttribute('aria-checked') === 'true'
  && /失败后由人放弃的工单/.test(rootElement.querySelector('.sa-queue-drawer')?.textContent ?? ''),
  `${dismissedChip?.getAttribute('aria-checked')} · ${rootElement.querySelector('.sa-queue-drawer')?.textContent?.slice(0, 120)}`)
rootElement.querySelector('.sa-queue-drawer .sa-list-bar .sa-segment')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(200)
const viewPickers = [...rootElement.querySelectorAll('.sa-queue-drawer .sa-list-bar .sa-menu-picker')]
const viewText = viewPickers.map(node => (node.textContent ?? '').replace(/\s+/g, '')).join(' ')
check('view bar states grouping and ordering as labelled pickers',
  viewPickers.length === 2 && /分组按阶段/.test(viewText) && /排序最近更新/.test(viewText), viewText)
check('view bar keeps the include-ended switch', Boolean(rootElement.querySelector('.sa-queue-drawer .sa-list-bar .sa-switch')), '')
// The ended history had three reveals (a switch, a 展开已结束 button, and a 查看全部 cap button); the switch is now the
// only include-control and the cap reveal says what it adds (review A, round 1.2.2).
check('the include-ended switch is the only ended reveal',
  /显示已结束/.test(rootElement.querySelector('.sa-queue-drawer .sa-list-bar')?.textContent ?? '')
  && ![...rootElement.querySelectorAll('.sa-queue-drawer button')].some(node => /展开已结束|查看全部（/.test(node.textContent ?? '')),
  rootElement.querySelector('.sa-queue-drawer .sa-list-bar')?.textContent?.slice(0, 120) ?? 'no view bar')
const queueToolbar = rootElement.querySelector('.sa-queue-drawer .sa-list-bar')
check('the queue toolbar keeps refresh and pause/resume and offers no manual create (AC-FIX-LAYOUT-05)',
  [...(queueToolbar?.querySelectorAll('button') ?? [])].some(node => (node.getAttribute('aria-label') ?? '') === '刷新工单')
    && [...(queueToolbar?.querySelectorAll('button') ?? [])].some(node => /暂停处理|恢复处理/.test(node.textContent ?? ''))
    && ![...rootElement.querySelectorAll('.sa-queue-drawer button')].some(node => /手工建单/.test(node.textContent ?? '')),
  queueToolbar?.textContent?.slice(0, 160) ?? 'no queue toolbar')
check('view pickers open a menu with the other choice', viewPickers.every(node => node.getAttribute('aria-haspopup') === 'menu'),
  JSON.stringify(viewPickers.map(node => node.getAttribute('aria-haspopup'))))
const doneBadge = [...rootElement.querySelectorAll('.sa-exec-queue .sa-section-title .sa-hint')]
  .map(node => (node.textContent ?? '').trim()).find(label => /已验收/.test(label))
check('done group states its accepted/dismissed split', /已验收.*已忽略/.test(doneBadge ?? ''), String(doneBadge))
// A finished dry run publishes from the primary slot; the rerun it used to lead with stays in the ⋯ menu.
const readyRow = [...rootElement.querySelectorAll('.sa-exec-queue .sa-row-openable')]
  .find(row => (row.textContent ?? '').includes('演示：干跑完成待发布'))
check('the execution row is opened by a button that holds its main column (U-02)',
  Boolean(readyRow?.querySelector('button.sa-row-open > .sa-row-main .sa-row-title')),
  readyRow?.querySelector('.sa-row-open')?.outerHTML?.slice(0, 240) ?? 'no row')
check('the execution queue lists the finished dry run', Boolean(readyRow),
  [...rootElement.querySelectorAll('.sa-exec-queue .sa-row-openable')].map(row => (row.textContent ?? '').slice(0, 32)).join(' | '))
readyRow?.querySelector('.sa-row-open')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(1200)
const readyPrimary = [...rootElement.querySelectorAll('.sa-page-head-actions .sa-btn-primary')].map(node => (node.textContent ?? '').trim())
check('a finished dry run makes 发布 MR the primary action', readyPrimary.includes('发布 MR'), JSON.stringify(readyPrimary))
// C-14: the detail page is keyed by the Ticket id. Opening another Ticket in place used to reuse the same mounted
// detail, so the previous Ticket's drafts came back on a Ticket they were never written for.
{
  const openRow = async (title) => {
    openQueue()
    await sleep(400)
    const row = [...rootElement.querySelectorAll('.sa-exec-queue .sa-row-openable')]
      .find(node => (node.textContent ?? '').includes(title))
    row?.querySelector('.sa-row-open')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(1200)
  }
  const leaveDetail = async () => {
    rootElement.querySelector('.sa-page-head button')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(1200)
  }
  // The reverse of the cockpit's ticket card: a ticket that belongs to a goal must say so and lead back to it (§13.1).
  await leaveDetail()
  await openRow('演示：正在执行的工单')
  const goalChip = rootElement.querySelector('.sa-ticket-goal')
  check('a goal ticket names its goal and links back',
    Boolean(goalChip) && (goalChip.textContent ?? '').trim() === demoGoalId,
    `${goalChip?.textContent ?? 'no goal chip'} | head=${rootElement.querySelector('.sa-page-head')?.textContent?.slice(0, 24)}`)
  // Back to the ready Ticket the draft checks below belong to.
  await leaveDetail()
  await openRow('演示：干跑完成待发布')
  const draftOf = () => rootElement.querySelector('#sa-ticket-changes .sa-revision-input')
  const draft = draftOf()
  if (!draft) skip('a detail draft does not come back with the previous Ticket', 'the fixture Ticket has no changes form')
  else {
    const propsKey = Object.keys(draft).find(key => key.startsWith('__reactProps$'))
    propsKey ? draft[propsKey].onChange?.({ target: { value: '草稿：只属于 tkt_demo_ready' } }) : undefined
    await sleep(120)
    check('a detail draft is accepted on the current Ticket', (draftOf()?.value ?? '') !== '', draftOf()?.value ?? 'no value')
    await leaveDetail()
    await openRow('演示：正在执行的工单')
    await leaveDetail()
    await openRow('演示：干跑完成待发布')
    const focused = document.activeElement
    check('a route change moves focus to the new page title (U-04)',
      Boolean(focused?.classList?.contains('sa-page-head-title') || focused?.classList?.contains('sa-title')),
      String(focused?.className ?? focused?.tagName ?? 'none'))
    check('a detail page keeps the panel h1 as the only h1 (U-03)',
      rootElement.querySelectorAll('h1').length === 1
        && Boolean(rootElement.querySelector('.sa-head h1.sa-title'))
        && Boolean(rootElement.querySelector('.sa-page-head h2.sa-page-head-title')),
      `h1 count=${rootElement.querySelectorAll('h1').length}`)
    const carried = draftOf()?.value ?? ''
    check('a detail draft does not come back with the previous Ticket', carried === '', JSON.stringify(carried))
  }
}

rootElement.querySelector('.sa-page-head-actions [aria-haspopup="menu"]')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(300)
const readyMenu = rootElement.querySelector('[role="menu"]')?.textContent ?? ''
check('the rerun stays available in the ··· menu', readyMenu.includes('干跑执行') && !readyMenu.includes('发布 MR'),
  readyMenu.slice(0, 200))
rootElement.ownerDocument.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
await sleep(300)
openQueue()
await sleep(700)
check('the queue drawer has no manual-ticket entry or form (AC-FIX-LAYOUT-05)',
  !rootElement.querySelector('.sa-modal')
    && ![...rootElement.querySelectorAll('.sa-queue-drawer button')].some(node => /手工建单/.test(node.textContent ?? ''))
    && !/手工建单/.test(rootElement.querySelector('.sa-queue-drawer')?.textContent ?? ''),
  rootElement.querySelector('.sa-queue-drawer .sa-ck-drawer-head')?.textContent ?? 'no drawer')
rootElement.ownerDocument.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
await sleep(500)
check('Escape closes the queue drawer without opening a form (AC-FIX-LAYOUT-05)',
  !rootElement.querySelector('.sa-queue-drawer') && !rootElement.querySelector('.sa-modal'),
  'drawer or modal still open')
// AC-03: while a run is active the stop entry sits in the header, states "正在停止" only after the request is recorded,
// and never pretends the worker has already finished.
console.log('STEP stop a running Ticket')
openQueue()
await sleep(1000)
const runningRow = [...rootElement.querySelectorAll('.sa-exec-queue .sa-row-openable')]
  .find(row => (row.textContent ?? '').includes('演示：正在执行的工单'))
check('the execution queue lists the running Ticket', Boolean(runningRow),
  [...rootElement.querySelectorAll('.sa-exec-queue .sa-row-openable')].map(row => (row.textContent ?? '').slice(0, 32)).join(' | '))
runningRow?.querySelector('.sa-row-open')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(1200)
const headerStop = [...rootElement.querySelectorAll('.sa-page-head-actions button')]
  .find(button => (button.textContent ?? '').trim() === '停止工单')
check('the running Ticket exposes stop in the header, not only the ··· menu', Boolean(headerStop),
  [...rootElement.querySelectorAll('.sa-page-head-actions button')].map(button => (button.textContent ?? '').trim()).join(' | '))
headerStop?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(400)
const stopDialog = rootElement.querySelector('.sa-modal')
check('stop asks for confirmation and says the completed work is kept',
  /请求停止这个工单/.test(stopDialog?.textContent ?? '') && /已完成的动作会保留/.test(stopDialog?.textContent ?? ''),
  (stopDialog?.textContent ?? '').slice(0, 200))
const stopConfirm = [...(stopDialog?.querySelectorAll('button') ?? [])]
  .find(button => /终止工单|^(确认|确定)$/.test((button.textContent ?? '').trim()))
stopConfirm?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(1200)
const stoppedText = text()
check('the stop request is recorded for this Ticket', lastStopId === 'tkt_demo_running', String(lastStopId))
check('the panel shows 正在停止 while the worker is still finishing the current stage',
  stoppedText.includes('正在停止'), stoppedText.slice(0, 500))
check('the header stop entry leaves once the request is pending', ![...rootElement.querySelectorAll('.sa-page-head-actions button')]
  .some(button => (button.textContent ?? '').trim() === '停止工单'), 'stop still offered')

// Regression: a diff read that settles without data (the Ticket is gone) must not stay on "reading the diff" forever.
{
  const expectations = [
    ['a read in flight', {}, 'ticket.diffLoading'],
    ['a settled read with no data', { path: 'src/a.js', gone: true }, 'ticket.diffTicketGone'],
    ['a loaded diff', { path: 'src/a.js', data: { available: true } }, null],
    ['a failed read', { error: new Error('boom') }, null],
  ]
  for (const [label, state, expected] of expectations) {
    check(`diff dialog placeholder for ${label}`, diffPlaceholderKey(state) === expected,
      `${String(diffPlaceholderKey(state))} ≠ ${String(expected)}`)
  }
}

// Regression: a bare URL autolinks to itself, so the inline renderer must not re-parse that label forever.
{
  const probeRoot = window.document.createElement('div')
  window.document.body.appendChild(probeRoot)
  const probe = ReactDOM.createRoot(probeRoot)
  probe.render(React.createElement(MarkdownLite, { text: '见 https://example.com/a 说明' }))
  await sleep(80)
  const links = [...probeRoot.querySelectorAll('a')]
  check('a bare URL renders as one link without recursing',
    links.length === 1 && links[0].getAttribute('href') === 'https://example.com/a', `${links.length} links`)
}

// §13.9: 空态是原型那三步（说清范围 → 确认完成条件 → 只在需要时介入），不是一句提示。换一次目标列表再回来，
// 让驾驶舱重新取一次 GET engine/goals——同一个挂载里也能覆盖空态，测完把数据换回去。
{
  const savedItems = goalsState.items
  const savedQueue = goalsState.queue
  goalsState.items = []
  goalsState.queue = []
  tab('流水')
  await sleep(500)
  tab('驾驶舱')
  await sleep(900)
  const empty = rootElement.querySelector('.sa-ck-empty')
  const steps = [...(empty?.querySelectorAll('.sa-ck-empty-step b') ?? [])].map(node => (node.textContent ?? '').trim())
  check('an empty cockpit teaches the three steps the prototype shows (§13.9)',
    /还没有目标/.test(empty?.textContent ?? '') && steps.length === 3
      && /说清范围/.test(steps[0] ?? '') && /确认完成条件/.test(steps[1] ?? '') && /只在需要时介入/.test(steps[2] ?? '')
      && [...(empty?.querySelectorAll('button') ?? [])].some(node => /新建目标/.test(node.textContent ?? '')),
    steps.join(' | '))
  goalsState.items = savedItems
  goalsState.queue = savedQueue
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(800)
}
// Octo group messages without the 目标： prefix become standalone Tickets with `goal: null` in the queue. They must be
// visible on the cockpit (not only in the execution queue) and open the same Ticket drawer as any other Ticket.
{
  const savedItems = goalsState.items
  const savedQueue = goalsState.queue
  const unlinkedRow = { ticket: 'tkt_octo_unlinked', goal: null, repo: primaryRepoId, state: 'queued', bot: 'generalist',
    title: '群里直接派的任务', updatedAt: nowIso }
  goalsState.queue = [...savedQueue, unlinkedRow]
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(900)
  const section = rootElement.querySelector('.sa-ck2-unlinked')
  const row = section?.querySelector('.sa-ck2-unlinked-row[data-ticket-id="tkt_octo_unlinked"]')
  check('a queue Ticket without a goal is listed in the cockpit under 未关联目标的工单',
    /未关联目标的工单/.test(section?.textContent ?? '') && /群里直接派的任务/.test(row?.textContent ?? '')
      && /tkt_octo_unlinked/.test(row?.textContent ?? ''),
    section?.textContent?.slice(0, 200) ?? 'no unlinked section')
  row?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  check('clicking an unlinked cockpit Ticket opens its Ticket drawer',
    Boolean(rootElement.querySelector('.sa-ck-drawer .sa-ticket-drawer'))
      && /tkt_octo_unlinked/.test(rootElement.querySelector('.sa-ck-drawer-head')?.textContent ?? ''),
    rootElement.querySelector('.sa-ck-drawer-head')?.textContent ?? 'no drawer')
  rootElement.querySelector('.sa-ck-drawer-mask')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  // With zero goals the cockpit must still show unlinked Tickets instead of the first-use onboarding board.
  goalsState.items = []
  goalsState.queue = [unlinkedRow]
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(900)
  check('unlinked Tickets keep the cockpit usable when there are no goals',
    !rootElement.querySelector('.sa-ck-empty')
      && /群里直接派的任务/.test(rootElement.querySelector('.sa-ck2-unlinked')?.textContent ?? '')
      && /还没有目标/.test(rootElement.querySelector('.sa-ck2-grid')?.textContent ?? ''),
    rootElement.querySelector('.sa-ck2-grid')?.textContent?.slice(0, 160) ?? 'no goal grid')
  goalsState.items = savedItems
  goalsState.queue = savedQueue
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(800)
}
{
  // A reset index is an incomplete history, not a first-use onboarding board. The notice also stays above new goals.
  for (const kind of ['corrupt-index', 'missing-index']) for (const populated of [false, true]) {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = ReactDOM.createRoot(host)
    root.render(React.createElement(Panel.Provider, { value: { t, call: async (route) => {
      if (/engine\/goals/.test(String(route))) return { goals: populated ? goalsState.items : [], queue: [], recovery: { kind } }
      return {}
    }, navigate() {}, notify() {}, back() {}, openSession() {}, backLabel: '', route: { page: 'cockpit' } } },
    React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
      React.createElement(CockpitPage, { route: { page: 'cockpit' } }))))
    await sleep(200)
    const text = host.textContent ?? ''
    const notice = host.querySelector('.sa-ck-banner[data-tone="warning"]')
    check(`index recovery remains explicit for ${kind}/${populated ? 'populated' : 'empty'} history`,
      /目标历史待恢复/.test(notice?.textContent ?? '') && /当前列表可能不完整/.test(text)
        && /重新加载插件/.test(text) && (populated ? Boolean(host.querySelector('.sa-ck2-chip'))
          : /当前索引没有目标/.test(text) && !/还没有目标|说清范围/.test(text)), text.slice(0, 240))
    root.unmount()
    host.remove()
  }
}
{
  // §13.7 `host offline`: the cockpit must say the host is unreachable instead of leaving the skeleton spinning, and the
  // message has to admit the data is the last read rather than pretending it is current.
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  root.render(React.createElement(Panel.Provider, { value: { t, call: async (route) => {
    if (/engine\/goals/.test(String(route))) throw new ApiError('宿主断开', 0, { unreachable: true })
    return {}
  }, navigate() {}, notify() {}, back() {}, openSession() {}, backLabel: '', route: { page: 'cockpit' } } },
  React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
    React.createElement(CockpitPage, { route: { page: 'cockpit' } }))))
  await sleep(500)
  const offlineText = host.textContent ?? ''
  check('an unreachable host is named on the cockpit instead of an endless skeleton (§13.7)',
    /宿主断开/.test(offlineText) && !/sa-ck-skeleton/.test(host.innerHTML ?? ''), offlineText.slice(0, 160))
  root.unmount()
  host.remove()
}
{
  // §13.7 `loading`: before the first goals payload the rail must say it is reading, not present an empty board —
  // 目标 0 / 没有目标 / 新建目标 used to flash for the whole first round trip.
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  root.render(React.createElement(Panel.Provider, { value: { t, call: async (route) => {
    if (/engine\/goals/.test(String(route))) return new Promise(() => {})
    return {}
  }, navigate() {}, notify() {}, back() {}, openSession() {}, backLabel: '', route: { page: 'cockpit' } } },
  React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
    React.createElement(CockpitPage, { route: { page: 'cockpit' } }))))
  await sleep(400)
  const loadingText = host.textContent ?? ''
  check('a cockpit without a goals payload says it is reading instead of claiming zero goals (§13.7)',
    /读取中|正在读取/.test(loadingText) && !/目标 0/.test(loadingText) && !/这个筛选下没有目标/.test(loadingText)
      && !/新建目标/.test(loadingText) && Boolean(host.querySelector('.sa-ck-skeleton')),
    loadingText.slice(0, 160) || 'no skeleton')
  root.unmount()
  host.remove()
}
{
  for (const [name, Component] of [['LiveRunRows', LiveRunRows], ['TicketRunRows', TicketRunRows]]) {
    const { zh, en, errorCount } = await reasonRuns.mountRuns(Component)
    check(`UC-UI-REASON-01 ${name} follows the UI language for run.errorI18n`,
      /PR #91 已合并/.test(zh) && /PR #91 merged/.test(en), `${zh.slice(0, 160)} / ${en.slice(0, 160)}`)
    check(`UC-UI-REASON-03 ${name} keeps legacy failureLabel and hides an empty error`,
      /A gate failed\./.test(en) && errorCount === 2, `${errorCount} error rows · ${en.slice(0, 160)}`)
  }
}
{
  // UC-CANDIDATE-INTEGRATION: integration candidates show create entry from eligible children, disabled reason with
  // fewer than two selected, conflict paths list, and post workflow.integration.create with selected bindings.
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const item = JSON.parse(JSON.stringify(goalsState.items[0]))
  const children = [
    { id: 'cand_aaaaaaaaaaaaaaaa', commit: 'a'.repeat(40), tree: '1'.repeat(40), digest: '2'.repeat(64),
      baseSha: 'abc1234', source: { kind: 'ticket', id: 'T-1' }, verificationRef: 'ver-a' },
    { id: 'cand_bbbbbbbbbbbbbbbb', commit: 'b'.repeat(40), tree: '3'.repeat(40), digest: '4'.repeat(64),
      baseSha: 'abc1234', source: { kind: 'ticket', id: 'T-2' }, verificationRef: 'ver-b' },
  ]
  item.workflow.integration = {
    currentId: 'intcand_cccccccccccccccc', baseline: 'abc1234', contractRevision: 2,
    current: { id: 'intcand_cccccccccccccccc', kind: 'integration', digest: '5'.repeat(64), baseline: 'abc1234',
      commit: 'c'.repeat(40), tree: '6'.repeat(40), status: 'failed', children: children.map(child => ({ ...child })),
      verification: { checks: [{ id: 'integration-combined', status: 'failed', detail: 'a.txt and b.txt' }],
        evidenceRefs: ['artifacts/combo-fail.log'] } },
    items: [{ id: 'intcand_cccccccccccccccc', kind: 'integration', digest: '5'.repeat(64), baseline: 'abc1234',
      commit: 'c'.repeat(40), tree: '6'.repeat(40), status: 'failed', children: children.map(child => ({ ...child })),
      verification: { checks: [{ id: 'integration-combined', status: 'failed', detail: 'a.txt and b.txt' }],
        evidenceRefs: ['artifacts/combo-fail.log'] } }],
    rejections: [{ id: 'rej_1', at: nowIso, code: 'integration.conflict', reason: '子候选之间存在冲突的变更路径',
      details: { paths: ['shared.txt', 'other.txt'], children: [{ id: 'cand_aaaaaaaaaaaaaaaa', path: 'shared.txt', source: { id: 'T-1' } }] } }],
    eligibleChildren: children,
  }
  let posted = null
  const route = { page: 'cockpit', goal: item.id }
  root.render(React.createElement(Panel.Provider, { value: { t, call: async (routeName, body) => {
    const name = String(routeName)
    if (/engine\/goals/.test(name)) return { goals: [item], queue: [] }
    if (/engine\/goal\/:id\/action/.test(name) && body?.body?.action === 'workflow.integration.create') {
      posted = body
      return { ok: true }
    }
    return {}
  }, navigate() {}, notify() {}, back() {}, openSession() {}, backLabel: '', route } },
  React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
    React.createElement(CockpitPage, { route }))))
  await sleep(400)
  const section = host.querySelector('.sa-ck-wf-integration')
  const checks = [...host.querySelectorAll('[data-field="integration-create"] input[type="checkbox"]')]
  const button = [...host.querySelectorAll('[data-field="integration-create"] button')].find(node => /生成整合候选/.test(node.textContent ?? ''))
  const before = section?.textContent ?? ''
  const live = section?.querySelector('[role="status"][aria-live="polite"]')
  const failureToggle = section?.querySelector('button[data-field="integration-failure-toggle"]')
  const failureDetailsBefore = section?.querySelector('[data-field="integration-failure-details"]')
  check('integration section shows create entry, disabled reason, and conflict paths list (UC-CANDIDATE-INTEGRATION)',
    Boolean(section) && checks.length === 2 && Boolean(button) && button.disabled
      && /至少选择 2 个/.test(before) && /shared\.txt, other\.txt/.test(before) && /T-1/.test(before)
      && !/\[object Object\]/.test(before), before.slice(0, 260))
  check('integration candidate status is announced through a polite live region (UC-CANDIDATE-INTEGRATION)',
    Boolean(live) && live.getAttribute('aria-atomic') === 'true' && /组合检查失败/.test(live.textContent ?? ''),
    live?.outerHTML?.slice(0, 200) ?? 'missing aria-live status region')
  check('integration failure details use a collapsed native button with aria-expanded (UC-CANDIDATE-INTEGRATION)',
    failureToggle?.tagName === 'BUTTON' && failureToggle.getAttribute('aria-expanded') === 'false'
      && !failureDetailsBefore && !/artifacts\/combo-fail\.log/.test(before)
      && /组合检查失败，已拒绝交付/.test(before), failureToggle?.outerHTML?.slice(0, 180) ?? 'missing failure toggle')
  failureToggle?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  const expandedFailure = host.querySelector('.sa-ck-wf-integration button[data-field="integration-failure-toggle"]')
  const expandedDetails = host.querySelector('.sa-ck-wf-integration [data-field="integration-failure-details"]')
  check('integration failure details expand in place to show failed checks and evidence, and collapse again (UC-CANDIDATE-INTEGRATION)',
    expandedFailure?.getAttribute('aria-expanded') === 'true' && Boolean(expandedDetails)
      && /integration-combined/.test(expandedDetails?.textContent ?? '')
      && /artifacts\/combo-fail\.log/.test(expandedDetails?.textContent ?? '')
      && expandedFailure?.getAttribute('aria-controls') === expandedDetails?.id,
    expandedDetails?.textContent?.slice(0, 180) ?? 'missing expanded details')
  expandedFailure?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  check('integration failure details collapse again without losing the blocked notice (UC-CANDIDATE-INTEGRATION)',
    host.querySelector('.sa-ck-wf-integration button[data-field="integration-failure-toggle"]')?.getAttribute('aria-expanded') === 'false'
      && !host.querySelector('.sa-ck-wf-integration [data-field="integration-failure-details"]')
      && /组合检查失败，已拒绝交付/.test(host.querySelector('.sa-ck-wf-integration [data-field="integration-candidate"]')?.textContent ?? ''),
    host.querySelector('[data-field="integration-candidate"]')?.textContent?.slice(0, 180) ?? '')
  checks[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  check('integration create stays disabled with one child selected and explains why',
    Boolean(button?.disabled) && /至少选择 2 个/.test(host.querySelector('[data-field="integration-create"]')?.textContent ?? ''),
    host.querySelector('[data-field="integration-create"]')?.textContent?.slice(0, 180) ?? '')
  checks[1]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  check('integration create enables after selecting two eligible children', Boolean(button) && button.disabled === false,
    host.querySelector('[data-field="integration-create"]')?.textContent?.slice(0, 180) ?? '')
  button?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  check('integration create posts workflow.integration.create with bound children, baseline and revision',
    posted?.body?.action === 'workflow.integration.create'
      && posted?.body?.payload?.children?.length === 2
      && posted.body.payload.expectedRevision === 2 && posted.body.payload.expectedTarget === 'abc1234'
      && typeof posted.body.payload.requestId === 'string' && posted.body.payload.requestId.length > 0,
    JSON.stringify(posted?.body ?? null).slice(0, 240))
  root.unmount()
  host.remove()
}
{
  // UC-METHOD-UI-01/02：合规投影在目标工作区呈现基线、场景、风险、Red 证据、四维评审、缺口与 shadow 告警；
  // 英文切换、旧 Host 无 compliance 字段时的回退，以及 390px 下不横向溢出的样式约束。
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const item = JSON.parse(JSON.stringify(goalsState.items[0]))
  item.projection.compliance = {
    compliant: false,
    baseline: { specId: 'SPEC-100', version: '1.0.0', status: 'approved', risk: 'M',
      methodProfile: 'sa-method@1', methodDigest: 'method-ui', mode: 'shadow', specDigest: '4f2a1c9be77d',
      path: 'docs/specs/uc-100.md' },
    scenarios: { total: 3, covered: 1, kinds: { H: 1, E: 1, INV: 1 },
      items: [
        { id: 'AC-H01', kind: 'H', title: '正常下单', evidence: '单测', covered: true, red: false, state: 'passed' },
        { id: 'AC-E01', kind: 'E', title: '库存不足', evidence: '契约', covered: false, red: true, state: 'failed' },
        { id: 'AC-INV-01', kind: 'INV', title: '金额守恒', evidence: 'UAT', covered: false, red: false, state: 'unverified' },
      ] },
    red: [{ scenarioIds: ['AC-E01'], command: 'npm test', exitCode: 1, artifact: 'red.log', at: nowIso }],
    review: { verdict: 'pass', blocking: ['契约缺口待补'], evidenceRefs: ['review.log'],
      dimensions: { architecture: { verdict: 'pass' }, contract: { verdict: 'pass' },
        ux: { verdict: 'pass' }, dataEffects: { verdict: 'pass' } } },
    checks: [{ id: 'lint', title: 'Lint 检查', command: 'npm run lint' }],
    gaps: [{ kind: 'scenario', message: 'AC-E01 缺少覆盖' }, { kind: 'red', message: 'AC-INV-01 缺少 Red 证据' }],
  }
  item.projection.needsHuman = true
  item.projection.needsHumanKind = 'workflow-human'
  item.projection.attention = [{
    id: 'compliance:scenario:AC-E01', kind: 'compliance', scope: 'goal', gapKind: 'scenario',
    detail: 'AC-E01 缺少覆盖',
  }]
  const renderCompliance = async (lang, projection) => {
    t.lang = lang
    const current = { id: item.id, projection, workflow: item.workflow }
    const route = { page: 'cockpit', goal: item.id }
    root.render(React.createElement(Panel.Provider, { value: { t, call: async (routeName) => {
      if (/engine\/goals/.test(String(routeName))) return { goals: [current], queue: [] }
      return {}
    }, navigate() {}, notify() {}, back() {}, openSession() {}, backLabel: '', route } },
    React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
      React.createElement(CockpitPage, { route }))))
    await sleep(300)
    return host.querySelector('.sa-compliance')?.textContent ?? ''
  }
  const zhCard = await renderCompliance('zh', item.projection)
  check('UC-METHOD-UI-02 cockpit shows SPEC baseline, scenarios, risk, failure repros, four-dimension review, gaps and advisory warning',
    /方法合规/.test(zhCard) && /SPEC 基线/.test(zhCard)
      && /SPEC-100 · v1\.0\.0 · approved · 风险 M · sa-method@1/.test(zhCard)
      && /覆盖 1\/3（主流程 1 · 异常 1 · 硬约束 1）/.test(zhCard) && /风险 M/.test(zhCard)
      && /AC-H01/.test(zhCard) && /正常下单/.test(zhCard) && /证据：单测/.test(zhCard)
      && /已覆盖/.test(zhCard) && /AC-E01/.test(zhCard) && /未覆盖/.test(zhCard)
      && /证据：契约/.test(zhCard) && /Red/.test(zhCard) && /npm test/.test(zhCard)
      && /适用检查/.test(zhCard) && /Lint 检查/.test(zhCard) && /npm run lint/.test(zhCard)
      && /契约缺口待补/.test(zhCard) && /证据引用/.test(zhCard) && /review\.log/.test(zhCard)
      && /失败复现记录/.test(zhCard) && /1 条/.test(zhCard)
      && /四维评审/.test(zhCard) && /结论：通过/.test(zhCard) && /架构 · 通过/.test(zhCard) && /数据影响 · 通过/.test(zhCard)
      && /AC-E01 缺少覆盖/.test(zhCard) && /AC-INV-01 缺少 Red 证据/.test(zhCard)
      && Boolean(host.querySelector('[data-shadow="true"]')) && /仅提醒不阻断/.test(zhCard),
    zhCard.slice(0, 500))
  const enCard = await renderCompliance('en', item.projection)
  check('UC-METHOD-UI-02 compliance card speaks English through the shared dictionary',
    /Method compliance/.test(enCard) && /SPEC baseline/.test(enCard) && /Covered 1\/3/.test(enCard)
      && /Evidence: 单测/.test(enCard) && /Covered/.test(enCard) && /Uncovered/.test(enCard)
      && /Applicable checks/.test(enCard) && /npm run lint/.test(enCard)
      && /契约缺口待补/.test(enCard) && /Evidence refs/.test(enCard)
      && /Failure repros/.test(enCard) && /Four-dimension review/.test(enCard)
      && /Advisory mode only/.test(enCard) && !/方法合规|四维评审|未覆盖项/.test(enCard),
    enCard.slice(0, 400))
  const legacy = JSON.parse(JSON.stringify(item.projection))
  delete legacy.compliance
  delete legacy.attention
  const legacyCard = await renderCompliance('zh', legacy)
  check('UC-METHOD-UI-02 an old Host without compliance renders the goal without a compliance card or crash',
    legacyCard === '' && Boolean(host.querySelector('.sa-ck-wf')) && !/undefined/.test(host.textContent ?? ''),
    `card=${Boolean(host.querySelector('.sa-compliance'))} wf=${Boolean(host.querySelector('.sa-ck-wf'))}`)
  check('UC-METHOD-UI-02 compliance and probe report styles wrap at 390px without horizontal overflow',
    /\.sa-wrap \{[^}]*min-width: 0;[^}]*overflow-wrap: anywhere;/.test(PANEL_CSS)
      && /\.sa-compliance \.sa-ck-manual-row \{ align-items: flex-start; \}/.test(PANEL_CSS)
      && /\.sa-compliance \.sa-ck-manual-row > \.warn-box \{[^}]*flex: 1 1 100%;[^}]*min-width: 0;/.test(PANEL_CSS)
      && /\.sa-compliance \.sa-ck-manual-row \.warn-item span \{[^}]*overflow-wrap: anywhere;/.test(PANEL_CSS)
      && /\.sa-probe-report \.sa-diff-row \{ flex-wrap: wrap; min-width: 0; \}/.test(PANEL_CSS)
      && !/style=\{\{[^}]*width:\s*['"]?(\d{3,})/.test(host.innerHTML ?? ''),
    'narrow wrap rules')
  root.unmount()
  host.remove()
  t.lang = 'zh'
}
{
  // UC-COLLAB-GOAL-ATTACH: 目标工作区展示协同、协调者、实例与策略摘要；null 显示空态，undefined（旧 Host）
  // 整块不渲染，保持旧界面；中英文切换与到协同/实例详情的跳转。
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const item = JSON.parse(JSON.stringify(goalsState.items[0]))
  const navigations = []
  const renderCollab = async (lang, projection) => {
    t.lang = lang
    const current = { id: item.id, projection, workflow: item.workflow }
    const route = { page: 'cockpit', goal: item.id }
    root.render(React.createElement(Panel.Provider, { value: { t, call: async (routeName) => {
      if (/engine\/goals/.test(String(routeName))) return { goals: [current], queue: [] }
      return {}
    }, navigate: (target) => navigations.push(target), notify() {}, back() {}, openSession() {}, backLabel: '', route } },
    React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
      React.createElement(CockpitPage, { route }))))
    await sleep(250)
  }
  const collaboration = {
    id: 'C-000007', status: 'active',
    coordinator: { instanceId: 'A-000003', name: '协调者一号', roleId: 'role-builtin-coordinator', status: 'running' },
    policy: { autoStart: true, autoRun: true, autoDispatch: false, autoAcceptConclusion: false, autoWake: false,
      autoAdopt: ['ordinary'] },
    taskCount: 3, openTaskCount: 2, instanceCount: 2,
    budget: { usedTokens: 12, maxTokens: 100, usedRuns: 1, maxRuns: 5 },
    coordinatorRun: { id: 'RUN-1', status: 'succeeded', startedAt: nowIso, finishedAt: nowIso, usage: { total_tokens: 12 } },
    tasks: [{ id: 'PT-000001', title: '调查现状与约束', status: 'succeeded', instanceName: '调查员',
      instanceStatus: 'idle', ticketId: 'TK-000001', ticketStatus: 'merged' }],
    latestEvent: { id: 'E-1', kind: 'plan.adopted', at: nowIso },
    recentEvents: [{ id: 'E-1', kind: 'workflow.node.succeeded', status: 'pending', occurrences: 2, at: nowIso }],
    recentConclusions: [{ id: 'CN-1', status: 'submitted', summary: '完成改造', at: nowIso }],
    latestConclusion: null,
  }
  const attached = JSON.parse(JSON.stringify(item.projection))
  attached.collaboration = collaboration
  await renderCollab('zh', attached)
  const section = host.querySelector('.sa-ck-goal-collab')
  const zhText = section?.textContent ?? ''
  check('UC-COLLAB-GOAL-ATTACH goal sheet shows collaboration status, coordinator, instance/task counts and policy chips',
    section?.getAttribute('data-collab') === 'C-000007'
      && /协同与协调者/.test(zhText) && /C-000007/.test(zhText) && /进行中/.test(zhText)
      && /协调者一号/.test(zhText) && /运行中/.test(zhText)
      && /自动启动/.test(zhText) && /自动运行/.test(zhText) && /自动采用 普通调整/.test(zhText)
      && !/自动派单|自动验收结论|自动唤醒/.test(zhText)
      && /任务 2\/3 未收尾 · 实例 2 个/.test(zhText)
      && /最近事件/.test(zhText) && /plan\.adopted/.test(zhText)
      && /暂无结论包/.test(zhText) && !/undefined/.test(host.textContent ?? ''),
    zhText.slice(0, 400))
  host.querySelector('.sa-ck-goal-collab-open')?.click()
  host.querySelector('.sa-ck-goal-collab-name')?.click()
  await sleep(30)
  check('UC-COLLAB-GOAL-ATTACH collaboration and coordinator links open the coordination and instance views',
    navigations.some(target => target?.page === 'members' && target?.member === 'collaborations' && target?.id === 'C-000007')
      && navigations.some(target => target?.page === 'members' && target?.member === 'instances' && target?.id === 'A-000003'),
    JSON.stringify(navigations))
  check('UC-COLLAB-GOAL-SYNC goal sheet shows coordinator usage/latest run, member tasks, events and conclusions',
    /协调者用量/.test(zhText) && /token 12 · 运行 1 \/ 5/.test(zhText)
      && /最近运行/.test(zhText) && /已完成/.test(zhText) && /12 tokens/.test(zhText)
      && /成员任务/.test(zhText) && /调查员/.test(zhText) && /待命/.test(zhText)
      && /×2/.test(zhText) && /结论包/.test(zhText) && /待验收/.test(zhText)
      && !/undefined/.test(zhText),
    zhText.slice(400, 900))
  await renderCollab('en', attached)
  const enText = host.querySelector('.sa-ck-goal-collab')?.textContent ?? ''
  check('UC-COLLAB-GOAL-ATTACH goal collaboration summary follows the UI language and falls back for missing fields',
    /Collaboration/.test(enText) && /Active/.test(enText) && /Coordinator/.test(enText)
      && /Running/.test(enText) && /Auto-start/.test(enText) && /Auto-run/.test(enText)
      && /Auto-adopt ordinary/.test(enText) && /2\/3 tasks open · 2 instances/.test(enText)
      && /Latest event/.test(enText) && /No conclusion yet/.test(enText)
      && /Coordinator usage/.test(enText) && /tokens 12 · 1 \/ 5 runs/.test(enText)
      && /Latest run/.test(enText) && /Succeeded/.test(enText) && /Member tasks/.test(enText)
      && /Conclusions/.test(enText) && /Submitted/.test(enText)
      && !/协同与协调者|自动运行|暂无结论包|已完成|待验收/.test(enText),
    enText.slice(0, 400))

  const observing = JSON.parse(JSON.stringify(attached))
  observing.collaboration.observation = { goalId: 'G-000001', changeClass: 'ordinary', count: 2, threshold: 3,
    status: 'observing', prompt: null }
  await renderCollab('zh', observing)
  const observingText = host.querySelector('.sa-ck-goal-collab')?.textContent ?? ''
  check('UC-COORD-OBSERVATION-02 goal sheet shows observing rounds without a prompt badge below threshold',
    /观察 2\/3/.test(observingText) && !/仅提示/.test(observingText) && !/undefined/.test(observingText),
    observingText.slice(0, 240))
  const prompted = JSON.parse(JSON.stringify(observing))
  prompted.collaboration.observation = { ...observing.collaboration.observation, count: 3, threshold: 3,
    status: 'prompted', prompt: { id: 'OP-P-000002', planId: 'P-000002', status: 'prompted' } }
  await renderCollab('zh', prompted)
  const promptedText = host.querySelector('.sa-ck-goal-collab')?.textContent ?? ''
  check('UC-COORD-OBSERVATION-02 goal sheet shows the prompt-only marker at threshold in Chinese',
    /观察 3\/3/.test(promptedText) && /仅提示/.test(promptedText) && !/不构成授权/.test(promptedText) === false
      && !/undefined/.test(promptedText), promptedText.slice(0, 260))
  await renderCollab('en', prompted)
  const promptedEn = host.querySelector('.sa-ck-goal-collab')?.textContent ?? ''
  check('UC-COORD-OBSERVATION-02 goal sheet observation marker follows English copy',
    /Observation 3\/3/.test(promptedEn) && /Prompt only/.test(promptedEn) && !/观察|仅提示/.test(promptedEn),
    promptedEn.slice(0, 260))

  const empty = JSON.parse(JSON.stringify(item.projection))
  empty.collaboration = null
  await renderCollab('zh', empty)
  const emptySection = host.querySelector('.sa-ck-goal-collab')
  check('UC-COLLAB-GOAL-ATTACH a new Host reporting null collaboration hides the empty collaboration box',
    !emptySection && Boolean(host.querySelector('.sa-ck-wf')),
    emptySection?.textContent?.slice(0, 200) ?? 'hidden')

  const legacy = JSON.parse(JSON.stringify(item.projection))
  delete legacy.collaboration
  await renderCollab('zh', legacy)
  check('UC-COLLAB-GOAL-ATTACH an old Host without collaboration projection renders no collaboration block and no empty state',
    !host.querySelector('.sa-ck-goal-collab') && Boolean(host.querySelector('.sa-ck-wf'))
      && !/未接入协同/.test(host.textContent ?? '') && !/undefined/.test(host.textContent ?? ''),
    `block=${Boolean(host.querySelector('.sa-ck-goal-collab'))} wf=${Boolean(host.querySelector('.sa-ck-wf'))}`)
  root.unmount()
  host.remove()
  t.lang = 'zh'
}
{
  // AC-FIX-RUNTIME-02: an unverified interrupted run's primary action is "核对并放行" (not Resume); recording a
  // required reason unblocks the new-run action and shows the audit entry without rewriting the old run.
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const run = { id: 'run_unverified', ticketId: 'tkt_ack', status: 'interrupted', startedAt: nowIso,
    interruption: { canResume: false, reason: 'worker_exit_unverified' } }
  let detail = {
    ticket: { id: 'tkt_ack', title: '待核对退出', body: '原 worker 退出情况未知', status: 'ready',
      repoId: primaryRepoId, createdAt: nowIso, updatedAt: nowIso, runId: run.id, links: {} },
    runs: [run],
  }
  const ackCalls = []
  const acknowledgeRun = async (ticketId, body) => {
    ackCalls.push({ id: ticketId, body })
    const acknowledgement = { runId: run.id, by: 'operator-a', reason: body?.reason, at: nowIso }
    detail = { ...detail, ticket: { ...detail.ticket, links: { runChecks: { [run.id]: acknowledgement } } } }
    return { ticket: detail.ticket, acknowledgement, already: false }
  }
  root.render(React.createElement(Panel.Provider, { value: { t, call: async (routeName, params) => {
    const name = String(routeName)
    if (/engine\/ticket\//.test(name)) return detail
    return {}
  }, navigate() {}, notify() {}, back() {}, openSession() {}, backLabel: '', route: { page: 'execution', id: 'tkt_ack' } } },
  React.createElement(PanelState.Provider, { value: { data: { ...fixtures.status, actions: {} }, error: undefined,
    reload: async () => {}, actions: { acknowledgeRun } } },
    React.createElement(TicketDetail, { id: 'tkt_ack' }))))
  await sleep(250)
  const primaryLabels = () => [...host.querySelectorAll('button')].map(node => (node.textContent ?? '').trim())
  check('UC-FIX-RUNTIME-02 unverified interrupted run offers verification, not resume',
    primaryLabels().includes('核对并放行') && !primaryLabels().includes('继续执行')
      && /原运行是否退出仍待核对/.test(host.textContent ?? ''),
    primaryLabels().join(' | '))
  ;[...host.querySelectorAll('button')].find(node => (node.textContent ?? '').trim() === '核对并放行')?.click()
  await sleep(80)
  const ackField = host.querySelector('textarea#sa-ack-reason')
  check('UC-FIX-RUNTIME-02 verification form requires a reason and explains it only unblocks a new run',
    Boolean(ackField) && /核对只放行启动新运行/.test(host.textContent ?? ''))
  ;[...host.querySelectorAll('button')].find(node => (node.textContent ?? '').trim() === '记录核对')?.click()
  await sleep(80)
  check('UC-FIX-RUNTIME-02 empty reason reports inline and does not call the API',
    /请填写核对原因/.test(host.textContent ?? '') && ackCalls.length === 0,
    `calls=${ackCalls.length}`)
  const field = host.querySelector('textarea#sa-ack-reason')
  const fieldKey = field ? Object.keys(field).find(name => name.startsWith('__reactProps')) : undefined
  fieldKey ? field[fieldKey].onChange({ target: { value: '确认原 worker 已退出' } }) : undefined
  await sleep(60)
  ;[...host.querySelectorAll('button')].find(node => (node.textContent ?? '').trim() === '记录核对')?.click()
  await sleep(250)
  check('UC-FIX-RUNTIME-02 recorded verification shows the audit entry and switches to run-again',
    ackCalls.length === 1 && ackCalls[0]?.body?.runId === run.id && ackCalls[0]?.body?.reason === '确认原 worker 已退出'
      && /已由 operator-a 于/.test(host.textContent ?? '') && primaryLabels().includes('重新运行')
      && !primaryLabels().includes('核对并放行'),
    `calls=${ackCalls.length} labels=${primaryLabels().join(' | ')}`)
  root.unmount()
  host.remove()
  t.lang = 'zh'
}
{
  // UC-METHOD-UI-02 ticket detail shows the compliance and four-dimension review summary, falls back cleanly on an
  // old Host that sends no compliance, and follows the UI language.
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const compliance = {
    compliant: false,
    baseline: { specId: 'SPEC-100', version: '1.0.0', status: 'approved', risk: 'H', methodProfile: 'sa-method@1' },
    scenarios: { total: 3, covered: 1, kinds: { H: 1, E: 1, INV: 1 } },
    red: [{ scenarioIds: ['AC-E01'], command: 'npm test', exitCode: 1 }],
    review: { verdict: 'pass', blocking: ['契约缺口待补'], evidenceRefs: ['review.log'],
      dimensions: { architecture: { verdict: 'pass' }, contract: { verdict: 'pass' },
        ux: { verdict: 'pass' }, dataEffects: { verdict: 'pass' } } },
    gaps: [{ kind: 'scenario', message: 'AC-E01 缺少覆盖' }],
  }
  const renderDetail = async (lang, payload) => {
    t.lang = lang
    const detail = {
      ticket: { id: 'tkt_compliance', title: '合规工单', body: '需要合规投影', status: 'working',
        repoId: primaryRepoId, goalId: 'G-000001', createdAt: nowIso, updatedAt: nowIso },
      runs: [],
      ...(payload === undefined ? {} : { compliance: payload }),
    }
    const route = { page: 'execution', id: 'tkt_compliance' }
    root.render(React.createElement(Panel.Provider, { value: { t, call: async (routeName) => {
      if (/engine\/ticket\//.test(String(routeName))) return detail
      return {}
    }, navigate() {}, notify() {}, back() {}, openSession() {}, backLabel: '', route } },
    React.createElement(PanelState.Provider, { value: { data: { ...fixtures.status, actions: {} }, error: undefined,
      reload: async () => {}, actions: {} } },
      React.createElement(TicketDetail, { id: 'tkt_compliance' }))))
    await sleep(300)
    return host.querySelector('#sa-ticket-compliance')?.textContent ?? ''
  }
  const zhDetail = await renderDetail('zh', compliance)
  check('UC-METHOD-UI-02 ticket detail shows compliance baseline, scenarios, failure repros, four-dimension review and gaps',
    /方法合规与评审/.test(zhDetail) && /SPEC 基线/.test(zhDetail)
      && /SPEC-100 · v1\.0\.0 · approved · 风险 H · sa-method@1/.test(zhDetail)
      && /覆盖 1\/3（主流程 1 · 异常 1 · 硬约束 1）/.test(zhDetail) && /失败复现记录/.test(zhDetail)
      && /四维评审/.test(zhDetail) && /结论：通过/.test(zhDetail)
      && /架构/.test(zhDetail) && /数据影响/.test(zhDetail)
      && /阻塞项/.test(zhDetail) && /契约缺口待补/.test(zhDetail)
      && /证据引用/.test(zhDetail) && /review\.log/.test(zhDetail)
      && /AC-E01 缺少覆盖/.test(zhDetail),
    zhDetail.slice(0, 400))
  const enDetail = await renderDetail('en', compliance)
  check('UC-METHOD-UI-02 ticket compliance summary speaks English through the shared dictionary',
    /Method compliance & review/.test(enDetail) && /SPEC baseline/.test(enDetail)
      && /Covered 1\/3/.test(enDetail) && /Four-dimension review/.test(enDetail)
      && /Verdict: Pass/.test(enDetail) && /Data effects/.test(enDetail)
      && /Blocking/.test(enDetail) && /Evidence refs/.test(enDetail)
      && !/方法合规与评审|四维评审|数据影响/.test(enDetail),
    enDetail.slice(0, 400))
  const legacyDetail = await renderDetail('zh', undefined)
  check('UC-METHOD-UI-02 an old Host without compliance renders ticket detail without a compliance section or crash',
    legacyDetail === '' && !/undefined/.test(host.textContent ?? ''),
    `section=${Boolean(host.querySelector('#sa-ticket-compliance'))}`)
  root.unmount()
  host.remove()
  t.lang = 'zh'
}
{
  // UC-METHOD-CONFIG: the settings method editor sends a merge patch whose null sentinels delete removed nested keys.
  const patch = methodMergePatchOf(
    { mode: 'shadow', paths: { specs: 'docs/specs', evidence: 'docs/evidence' },
      checks: { spec: 'npm run spec', docs: 'npm run docs' }, risk: { highGlobs: ['db/**'] } },
    { mode: 'shadow', paths: { specs: 'docs/specs' }, checks: { spec: 'npm run spec' }, risk: {} })
  check('UC-METHOD-CONFIG settings method editor emits null sentinels for deleted nested keys',
    JSON.stringify(patch) === JSON.stringify({
      paths: { evidence: null }, checks: { docs: null }, risk: { highGlobs: null } }),
    JSON.stringify(patch))
}
{
  // UC-UI-REASON-01/02/03 on the cockpit workflow block: nodes render reasonI18n/summaryI18n in the active UI
  // language, unknown codes keep the Host sentence, and a node without a reason renders no empty row text.
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const item = JSON.parse(JSON.stringify(goalsState.items[0]))
  item.workflow = {
    ...item.workflow,
    budget: { ...item.workflow.budget, waivableReservations: [
      { id: 'res-blue-1', nodeId: 'review', kind: 'worker', state: 'consumed', tokens: 7, usageReported: false },
    ] },
    nodes: [
      { id: 'deliver', kind: 'program', lifecycleStage: 'deliver', taskRole: 'deliver-node', status: 'failed',
        lastError: { class: 'error', reason: '发布失败：boom',
          reasonI18n: { code: 'workflow.publish-failed', values: { error: 'boom' } } } },
      { id: 'review', kind: 'bot', lifecycleStage: 'review', taskRole: 'review-node', status: 'succeeded',
        summary: 'PR #12 已合并',
        summaryI18n: { code: 'workflow.pr-merged', values: { number: 12 } } },
      { id: 'unknown', kind: 'program', lifecycleStage: 'unknown', taskRole: 'unknown-node', status: 'failed',
        lastError: { class: 'error', reason: '旧的原始失败',
          reasonI18n: { code: 'workflow.not-in-dictionary' } } },
      { id: 'empty', kind: 'program', lifecycleStage: 'empty', taskRole: 'empty-node', status: 'failed',
        lastError: { class: 'error', reason: '' } },
    ],
  }
  const renderCockpit = async (lang) => {
    t.lang = lang
    const route = { page: 'cockpit', goal: item.id }
    root.render(React.createElement(Panel.Provider, { value: { t, call: async (routeName) => {
      if (/engine\/goals/.test(String(routeName))) return { goals: [item], queue: [], recovery: { kind: 'ok' } }
      return {}
    }, navigate() {}, notify() {}, back() {}, openSession() {}, backLabel: '', route } },
    React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
      React.createElement(CockpitPage, { route }))))
    await sleep(300)
    return host.querySelector('.sa-ck-wf')?.textContent ?? ''
  }
  const zh = await renderCockpit('zh')
  const zhRows = host.querySelector('.sa-ck-wf')?.querySelectorAll('.sa-ck-node-row') ?? []
  const en = await renderCockpit('en')
  const enRows = [...(host.querySelector('.sa-ck-wf')?.querySelectorAll('.sa-ck-node-row') ?? [])]
  check('UC-UI-REASON-01 cockpit workflow node reason and summary follow the active UI language',
    /发布失败：boom/.test(zh) && /PR #12 已合并/.test(zh)
      && /Publish failed: boom/.test(en) && /PR #12 merged/.test(en)
      && !/发布失败：boom/.test(en) && !/PR #12 已合并/.test(en),
    `${zh.slice(0, 160)} / ${en.slice(0, 160)}`)
  check('UC-UI-REASON-02/03 cockpit keeps an unknown node code raw and renders no empty reason text',
    /旧的原始失败/.test(en) && zhRows.length === enRows.length
      && (() => {
        const row = enRows.find(node => /empty-node/.test(node.textContent ?? ''))
        return Boolean(row) && !row.querySelector('.sa-ck-node-summary .sa-hint') && !/undefined|null/.test(row.textContent ?? '')
      })(),
    `rows=${enRows.length} empty=${enRows.find(node => /empty-node/.test(node.textContent ?? ''))?.textContent ?? 'missing'}`)
  check('Legacy waiver fields are ignored in both languages', !/res-blue-1/.test(zh + en))
  root.unmount()
  host.remove()
  t.lang = 'zh'
}
{
  // P0/AC-054: 未知程序槽位人工核对——区块、确认弹窗、结论选择、必填依据、失败保留与幂等重试、回执与中英双语。
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const item = JSON.parse(JSON.stringify(goalsState.items[0]))
  const slot = { id: 'program:deliver:P-1', nodeId: 'deliver', kind: 'program', state: 'unknown', tokens: 0, settledAt: nowIso }
  item.workflow = {
    ...item.workflow,
    budget: { ...item.workflow.budget, waivableReservations: [], reservations: [slot] },
    nodes: [
      { id: 'deliver', kind: 'program', lifecycleStage: 'deliver', taskRole: 'deliver', status: 'waiting-external',
        lastError: { class: 'environment', reason: '上一轮程序活动结果未知：保留占用，先核对原执行，不能自动重放',
          reasonI18n: { code: 'workflow.program-reconcile' } } },
    ],
  }
  let lastAction = null
  let rejectNext = false
  let goalReads = 0
  const seenRequests = new Set()
  const stubCall = async (routeName, options) => {
    const name = String(routeName)
    if (/engine\/goals/.test(name)) { goalReads += 1; return { goals: [item], queue: [] } }
    if (/engine\/inbox/.test(name)) return { items: [] }
    if (/\/action$/.test(name)) {
      const body = options?.body ?? {}
      lastAction = body
      if (body.action === 'workflow.reconcile-program') {
        const payload = body.payload ?? {}
        if (rejectNext) {
          rejectNext = false
          throw new Error('回归：程序槽位状态已变，请重新核对')
        }
        const replayed = seenRequests.has(payload.requestId)
        seenRequests.add(payload.requestId)
        slot.state = payload.outcome
        slot.programReconciliation = { decisionRef: 'decision-ui-reconcile-1', outcome: payload.outcome,
          actor: { kind: 'local-operator', id: 'local-operator' }, reason: payload.reason, at: nowIso }
        item.workflow.nodes[0] = { ...item.workflow.nodes[0], status: 'pending', lastError: null }
        return { ok: true, receipt: { recordId: 'decision-ui-reconcile-1', slotId: payload.slotId, outcome: payload.outcome,
          actor: { kind: 'local-operator', id: 'local-operator' }, at: nowIso, reason: payload.reason, replayed } }
      }
      return { ok: true }
    }
    return {}
  }
  const route = { page: 'cockpit', goal: item.id }
  const renderUi = async lang => {
    t.lang = lang
    root.render(React.createElement(Panel.Provider, { value: { t, call: stubCall, navigate() {}, notify() {}, back() {},
      openSession() {}, backLabel: '', route } },
    React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
      React.createElement(CockpitPage, { route }))))
    await sleep(300)
  }
  const section = () => host.querySelector('.sa-wf-program-reconcile')
  const modalCard = () => host.querySelector('.sa-modal')
  const buttonsNamed = (scope, names) => [...(scope?.querySelectorAll('button') ?? [])]
    .filter(node => names.includes((node.textContent ?? '').trim()))
  const openReconcileButtons = () => buttonsNamed(section(), ['核对程序槽位'])
  const confirmReconcileButton = () => buttonsNamed(modalCard(), ['确认核对', '正在提交…'])[0]
  const reconcileTextarea = () => modalCard()?.querySelector('textarea[aria-label="核对依据（必填）"]')
  const outcomeSelect = () => modalCard()?.querySelector('select')
  const setReconcileField = (selector, value) => {
    const input = modalCard()?.querySelector(selector)
    const key = input && Object.keys(input).find(name => name.startsWith('__reactProps'))
    if (key) input[key].onChange({ target: { value } })
  }
  await renderUi('en')
  const enSection = section()?.textContent ?? ''
  check('P0-UI-PROGRAM-03 未知程序槽位区块与按钮跟随英文界面',
    /Program activity slots awaiting reconciliation/.test(enSection) && /program:deliver:P-1/.test(enSection)
      && /Reconcile slot/.test(enSection) && /Unknown occupant/.test(enSection)
      && !/待核对的程序活动槽位|核对程序槽位|未知占用/.test(enSection),
    enSection.slice(0, 180))
  await renderUi('zh')
  check('P0-UI-PROGRAM-01 未知程序槽位列表示槽位 id、节点与未知占用，并提供核对入口',
    Boolean(section()) && /待核对的程序活动槽位/.test(section()?.textContent ?? '')
      && /program:deliver:P-1/.test(section()?.textContent ?? '')
      && /deliver/.test(section()?.textContent ?? '')
      && /未知占用/.test(section()?.textContent ?? '')
      && openReconcileButtons().length === 1,
    (section()?.textContent ?? 'no section').slice(-200))
  openReconcileButtons()[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  check('P0-UI-PROGRAM-02 核对入口打开确认弹窗并展示目标修订/候选、槽位、节点与默认 released 结论',
    Boolean(modalCard()) && /核对未知的程序活动槽位/.test(modalCard()?.textContent ?? '')
      && /abc1234 · 修订 2/.test(modalCard()?.textContent ?? '')
      && /program:deliver:P-1/.test(modalCard()?.textContent ?? '')
      && /deliver/.test(modalCard()?.textContent ?? '')
      && outcomeSelect()?.value === 'released'
      && Boolean(reconcileTextarea())
      && /确认未实际执行，释放后安全重试/.test(modalCard()?.textContent ?? '')
      && /确认已实际执行，按现状重新判定/.test(modalCard()?.textContent ?? ''),
    (modalCard()?.textContent ?? 'no card').slice(0, 220))
  check('P0-UI-PROGRAM-02 空原因时确认按钮禁用', confirmReconcileButton()?.disabled === true)
  buttonsNamed(modalCard(), ['取消'])[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  check('P0-UI-PROGRAM-02 取消关闭弹窗，不发请求',
    !host.querySelector('.sa-modal') && lastAction === null)
  openReconcileButtons()[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  setReconcileField('textarea[aria-label="核对依据（必填）"]', '   ')
  await sleep(80)
  check('P0-UI-PROGRAM-02 空白原因按 trim 后为空，确认按钮仍禁用',
    confirmReconcileButton()?.disabled === true)
  setReconcileField('textarea[aria-label="核对依据（必填）"]', 'x'.repeat(501))
  await sleep(80)
  check('P0-UI-PROGRAM-02 超过 500 字依据限制并禁用确认',
    confirmReconcileButton()?.disabled === true && /依据最多 500 字/.test(modalCard()?.textContent ?? ''))
  setReconcileField('select', 'consumed')
  setReconcileField('textarea[aria-label="核对依据（必填）"]', '  核对记录：PR 已创建并指向该候选  ')
  await sleep(80)
  check('P0-UI-PROGRAM-02 选择 consumed 并填写依据后启用确认',
    outcomeSelect()?.value === 'consumed' && confirmReconcileButton()?.disabled === false)
  rejectNext = true
  confirmReconcileButton()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const firstRequest = lastAction
  check('P0-UI-PROGRAM-02 确认发送槽位 id、结论、trim 原因、修订/候选与 requestId，且不带 actor',
    firstRequest?.action === 'workflow.reconcile-program'
      && firstRequest?.payload?.slotId === 'program:deliver:P-1'
      && firstRequest?.payload?.outcome === 'consumed'
      && firstRequest?.payload?.reason === '核对记录：PR 已创建并指向该候选'
      && firstRequest?.payload?.expectedRevision === 2
      && firstRequest?.payload?.expectedTarget === 'abc1234'
      && typeof firstRequest?.payload?.requestId === 'string'
      && firstRequest.payload.requestId.startsWith('prog-reconcile-')
      && !('actor' in (firstRequest?.payload ?? {})),
    JSON.stringify(firstRequest))
  check('P0-UI-PROGRAM-02 服务端拒绝时显示错误、弹窗不关且输入保留',
    Boolean(modalCard()) && /回归：程序槽位状态已变，请重新核对/.test(modalCard()?.textContent ?? '')
      && reconcileTextarea()?.value === '  核对记录：PR 已创建并指向该候选  '
      && !/核对已记录/.test(modalCard()?.textContent ?? ''),
    (modalCard()?.textContent ?? 'closed').slice(-200))
  const readsBeforeSuccess = goalReads
  confirmReconcileButton()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(500)
  check('P0-UI-PROGRAM-02 失败重试复用同一 requestId，成功后展示回执并刷新投影',
    Boolean(modalCard()) && /核对已记录/.test(modalCard()?.textContent ?? '')
      && /decision-ui-reconcile-1/.test(modalCard()?.textContent ?? '')
      && /program:deliver:P-1/.test(modalCard()?.textContent ?? '')
      && /确认已发生（consumed）/.test(modalCard()?.textContent ?? '')
      && Boolean(modalCard()?.querySelector('time[datetime]'))
      && lastAction?.payload?.requestId === firstRequest?.payload?.requestId
      && goalReads > readsBeforeSuccess,
    `reads=${goalReads - readsBeforeSuccess} card=${(modalCard()?.textContent ?? '').slice(0, 220)}`)
  buttonsNamed(modalCard(), ['关闭'])[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  check('P0-UI-PROGRAM-01 关闭回执后未知槽位区块消失、节点回到待派',
    !host.querySelector('.sa-modal') && !host.querySelector('.sa-wf-program-reconcile')
      && /待派/.test(host.querySelector('.sa-ck-node-row')?.textContent ?? ''),
    host.querySelector('.sa-ck-node-row')?.textContent ?? 'no node row')
  root.unmount()
  host.remove()
  t.lang = 'zh'
}
{
  // UC-RUN-RECONCILE / AC-RUN-RECONCILE-03: 未知 worker 运行预留区块与「核对运行槽位」弹窗——
  // 列表、中英双语、结论/依据校验、失败保留输入与同一 requestId 重试、幂等回执与投影刷新，既有程序槽位入口不回退。
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const item = JSON.parse(JSON.stringify(goalsState.items[0]))
  const programSlot = { id: 'program:deliver:P-1', nodeId: 'deliver', kind: 'program', state: 'unknown', tokens: 0, settledAt: nowIso }
  const runReservation = { id: 'run-action-1', nodeId: 'implement', kind: 'worker', state: 'unknown',
    ticketId: 'tkt-run-9', runId: 'run-9', tokens: 30, usageReported: true, settledAt: nowIso }
  const snapshot = { id: 'run-action-1', goalId: item.id, nodeId: 'implement', ticketId: 'tkt-run-9',
    runId: 'run-9', kind: 'worker', state: 'unknown', tokens: 30, usageReported: true, settledAt: nowIso }
  item.workflow = {
    ...item.workflow,
    contract: { ...(item.workflow.contract ?? {}), revision: 2, target: 'abc1234' },
    budget: { ...item.workflow.budget, waivableReservations: [], reservations: [programSlot, runReservation] },
    executionSummary: { tickets: { used: 19, limit: 20 }, rounds: { used: 4, limit: 4 }, blockers: [],
      delivery: { mr: 126, pipelineId: 538571 }, uat: { status: 'succeeded' }, evidence: { verificationRecords: 1 },
      recoveries: { invalidations: 36, repeatedNodes: ['review'] }, timeline: [{ nodeId: 'local-uat', status: 'succeeded' }] },
    unknownRunSlots: [{
      id: 'run-action-1', nodeId: 'implement', nodeLabel: 'implement', ticketId: 'tkt-run-9', runId: 'run-9',
      reason: '原工单 tkt-run-9 的运行 run-9 已终止（interrupted），等待核对后重试',
      reasonI18n: { code: 'workflow.ticket-run-interrupted-waiting',
        values: { ticket: 'tkt-run-9', runId: 'run-9', status: 'interrupted' } },
      snapshot,
    }],
    nodes: [
      { id: 'implement', kind: 'bot', lifecycleStage: 'implement', taskRole: 'implement', status: 'waiting-external',
        ticketId: 'tkt-run-9', runId: 'run-9',
        lastError: { class: 'environment', code: 'run-interrupted', reason: '运行退出未确认' } },
      { id: 'deliver', kind: 'program', lifecycleStage: 'deliver', taskRole: 'deliver', status: 'waiting-external',
        lastError: { class: 'environment', reason: '上一轮程序活动结果未知',
          reasonI18n: { code: 'workflow.program-reconcile' } } },
    ],
  }
  let lastAction = null
  let rejectNext = false
  let goalReads = 0
  const seenRequests = new Set()
  const applyRunReconcile = payload => {
    const replayed = seenRequests.has(payload.requestId)
    seenRequests.add(payload.requestId)
    Object.assign(item.workflow, {
      unknownRunSlots: (item.workflow.unknownRunSlots ?? []).filter(slot => slot.id !== payload.slotId),
      budget: {
        ...item.workflow.budget,
        reservations: item.workflow.budget.reservations.map(slot => slot.id === payload.slotId
          ? { ...slot, state: payload.outcome, tokens: payload.outcome === 'released' ? 0 : slot.tokens }
          : slot),
      },
      nodes: item.workflow.nodes.map(node => node.id === 'implement'
        ? { ...node, status: 'pending', lastError: null } : node),
    })
    return replayed
  }
  const stubCall = async (routeName, options) => {
    const name = String(routeName)
    if (/engine\/goals/.test(name)) { goalReads += 1; return { goals: [item], queue: [] } }
    if (/engine\/inbox/.test(name)) return { items: [] }
    if (/\/action$/.test(name)) {
      const body = options?.body ?? {}
      lastAction = body
      if (body.action === 'workflow.reconcile-run') {
        const payload = body.payload ?? {}
        const replayed = applyRunReconcile(payload)
        if (rejectNext) {
          rejectNext = false
          throw new Error('回归：运行预留状态已变，请重新核对')
        }
        return { ok: true, receipt: { recordId: 'decision-ui-run-reconcile-1', slotId: payload.slotId,
          outcome: payload.outcome, actor: { kind: 'local-operator', id: 'local-operator' },
          at: nowIso, reason: payload.reason, replayed } }
      }
      return { ok: true }
    }
    return {}
  }
  const route = { page: 'cockpit', goal: item.id }
  const renderUi = async lang => {
    t.lang = lang
    root.render(React.createElement(Panel.Provider, { value: { t, call: stubCall, navigate() {}, notify() {}, back() {},
      openSession() {}, backLabel: '', route } },
    React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
      React.createElement(CockpitPage, { route }))))
    await sleep(300)
  }
  const section = () => host.querySelector('.sa-wf-run-reconcile')
  const programSection = () => host.querySelector('.sa-wf-program-reconcile')
  const modalCard = () => host.querySelector('.sa-modal')
  const buttonsNamed = (scope, names) => [...(scope?.querySelectorAll('button') ?? [])]
    .filter(node => names.includes((node.textContent ?? '').trim()))
  const openRunButtons = () => buttonsNamed(section(), ['核对运行槽位', 'Reconcile run slot'])
  const confirmRunButton = () => buttonsNamed(modalCard(), ['确认核对', '正在提交…'])[0]
  const runTextarea = () => modalCard()?.querySelector('textarea[aria-label="核对依据（必填）"]')
  const outcomeSelect = () => modalCard()?.querySelector('select')
  const setField = (selector, value) => {
    const input = modalCard()?.querySelector(selector)
    const key = input && Object.keys(input).find(name => name.startsWith('__reactProps'))
    if (key) input[key].onChange({ target: { value } })
  }
  await renderUi('en')
  const enSection = section()?.textContent ?? ''
  const execution = host.querySelector('.sa-ck-wf-summary')?.textContent ?? ''
  check('workflow summary exposes the ticket budget, delivery and verification totals',
    /Tickets 19\/20/.test(execution) && /Pipeline 538571/.test(execution)
      && /Invalidations 36/.test(execution) && /local-uat/.test(execution), execution)
  check('AC-RUN-RECONCILE-03 未知运行预留区块与按钮跟随英文界面',
    /Unknown run reservations awaiting reconciliation/.test(enSection) && /run-action-1/.test(enSection)
      && /tkt-run-9/.test(enSection) && /run-9/.test(enSection) && /Reconcile run slot/.test(enSection)
      && !/待核对的未知运行预留|核对运行槽位|结果未知/.test(enSection),
    enSection.slice(0, 200))
  openRunButtons()[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  check('AC-RUN-RECONCILE-03 运行核对弹窗英文文案齐全且无中文混用',
    Boolean(modalCard()) && /Reconcile unknown run slot/.test(modalCard()?.textContent ?? '')
      && /Reason for reconciliation \(required\)/.test(modalCard()?.textContent ?? '')
      && /confirmed the run never started/.test(modalCard()?.textContent ?? '')
      && /confirmed the run started or exited/.test(modalCard()?.textContent ?? '')
      && /Unknown run reservations awaiting reconciliation|Snapshot: state unknown/.test(modalCard()?.textContent ?? '')
      && !/核对|确认运行|核对依据|工单：|运行：/.test(modalCard()?.textContent ?? ''),
    (modalCard()?.textContent ?? 'no card').slice(0, 260))
  buttonsNamed(modalCard(), ['Cancel'])[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  await renderUi('zh')
  check('AC-RUN-RECONCILE-03 未知运行预留区块列出 id、节点、工单、Run、原因、快照与入口，且既有程序槽位区块保留',
    Boolean(section()) && /待核对的未知运行预留/.test(section()?.textContent ?? '')
      && /run-action-1/.test(section()?.textContent ?? '')
      && /implement/.test(section()?.textContent ?? '')
      && /tkt-run-9/.test(section()?.textContent ?? '')
      && /run-9/.test(section()?.textContent ?? '')
      && /等待核对后重试/.test(section()?.textContent ?? '')
      && /unknown/.test(section()?.textContent ?? '')
      && /30 tokens/.test(section()?.textContent ?? '')
      && /结果未知/.test(section()?.textContent ?? '')
      && openRunButtons().length === 1
      && Boolean(programSection()) && /program:deliver:P-1/.test(programSection()?.textContent ?? ''),
    (section()?.textContent ?? 'no section').slice(-260))
  openRunButtons()[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  check('AC-RUN-RECONCILE-03 运行核对弹窗展示目标修订/被测版本、槽位/节点/工单/Run/快照与默认 released 结论',
    Boolean(modalCard()) && /核对未知的运行槽位/.test(modalCard()?.textContent ?? '')
      && /abc1234 · 修订 2/.test(modalCard()?.textContent ?? '')
      && /run-action-1/.test(modalCard()?.textContent ?? '')
      && /implement/.test(modalCard()?.textContent ?? '')
      && /tkt-run-9/.test(modalCard()?.textContent ?? '')
      && /run-9/.test(modalCard()?.textContent ?? '')
      && /30 tokens/.test(modalCard()?.textContent ?? '')
      && outcomeSelect()?.value === 'released'
      && Boolean(runTextarea())
      && /确认运行未发生\/未启动/.test(modalCard()?.textContent ?? '')
      && /确认运行已发生\/已退出/.test(modalCard()?.textContent ?? ''),
    (modalCard()?.textContent ?? 'no card').slice(0, 280))
  check('AC-RUN-RECONCILE-03 运行核对空原因时确认按钮禁用', confirmRunButton()?.disabled === true)
  buttonsNamed(modalCard(), ['取消'])[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  check('AC-RUN-RECONCILE-03 运行核对取消关闭弹窗且不发请求',
    !host.querySelector('.sa-modal') && lastAction === null)
  openRunButtons()[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  setField('textarea[aria-label="核对依据（必填）"]', '   ')
  await sleep(80)
  check('AC-RUN-RECONCILE-03 运行核对空白原因按 trim 后为空，确认按钮仍禁用',
    confirmRunButton()?.disabled === true)
  setField('textarea[aria-label="核对依据（必填）"]', 'x'.repeat(501))
  await sleep(80)
  check('AC-RUN-RECONCILE-03 运行核对超过 500 字限制并禁用确认且提示',
    confirmRunButton()?.disabled === true && /依据最多 500 字/.test(modalCard()?.textContent ?? ''))
  setField('select', 'consumed')
  setField('textarea[aria-label="核对依据（必填）"]', '  核对记录：运行已退出并确认用量  ')
  await sleep(80)
  check('AC-RUN-RECONCILE-03 选择 consumed 并填写依据后启用确认',
    outcomeSelect()?.value === 'consumed' && confirmRunButton()?.disabled === false)
  rejectNext = true
  confirmRunButton()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const firstRequest = lastAction
  check('AC-RUN-RECONCILE-03 运行核对发送槽位 id、结论、trim 原因、修订/目标/快照与 requestId，且不带 actor',
    firstRequest?.action === 'workflow.reconcile-run'
      && firstRequest?.payload?.slotId === 'run-action-1'
      && firstRequest?.payload?.outcome === 'consumed'
      && firstRequest?.payload?.reason === '核对记录：运行已退出并确认用量'
      && firstRequest?.payload?.expectedRevision === 2
      && firstRequest?.payload?.expectedTarget === 'abc1234'
      && firstRequest?.payload?.expectedSnapshot?.id === 'run-action-1'
      && typeof firstRequest?.payload?.requestId === 'string'
      && firstRequest.payload.requestId.startsWith('run-reconcile-')
      && !('actor' in (firstRequest?.payload ?? {})),
    JSON.stringify(firstRequest).slice(0, 260))
  check('AC-RUN-RECONCILE-03 服务端拒绝时显示 role=alert 错误、弹窗不关且输入保留',
    Boolean(modalCard())
      && Boolean([...modalCard().querySelectorAll('[role="alert"]')]
        .find(node => /回归：运行预留状态已变，请重新核对/.test(node.textContent ?? '')))
      && runTextarea()?.value === '  核对记录：运行已退出并确认用量  '
      && !/核对已记录/.test(modalCard()?.textContent ?? ''),
    (modalCard()?.textContent ?? 'closed').slice(-220))
  const readsBeforeSuccess = goalReads
  confirmRunButton()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(500)
  check('AC-RUN-RECONCILE-03 失败重试复用同一 requestId，展示 role=status 回执与幂等重放并刷新投影',
    Boolean(modalCard()) && /核对已记录/.test(modalCard()?.textContent ?? '')
      && /decision-ui-run-reconcile-1/.test(modalCard()?.textContent ?? '')
      && /run-action-1/.test(modalCard()?.textContent ?? '')
      && /确认已发生（consumed）/.test(modalCard()?.textContent ?? '')
      && Boolean(modalCard()?.querySelector('[role="status"]'))
      && Boolean(modalCard()?.querySelector('time[datetime]'))
      && /幂等重放/.test(modalCard()?.textContent ?? '')
      && lastAction?.payload?.requestId === firstRequest?.payload?.requestId
      && goalReads > readsBeforeSuccess,
    `reads=${goalReads - readsBeforeSuccess} card=${(modalCard()?.textContent ?? '').slice(0, 260)}`)
  buttonsNamed(modalCard(), ['关闭'])[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  check('AC-RUN-RECONCILE-03 关闭回执后已非 unknown 的运行预留区块消失、节点回到待派，程序槽位区块仍在',
    !host.querySelector('.sa-modal') && !host.querySelector('.sa-wf-run-reconcile')
      && /待派/.test(host.querySelector('.sa-ck-node-row')?.textContent ?? '')
      && Boolean(programSection()) && /program:deliver:P-1/.test(programSection()?.textContent ?? ''),
    (host.querySelector('.sa-ck-node-row')?.textContent ?? 'no node row').slice(0, 160))
  root.unmount()
  host.remove()
  t.lang = 'zh'
}
{
  // UC-WRITE-SERIALIZATION / AC-WRITE-SERIALIZATION-02/03: 现场归属只读表、等待队列、unknown 核对弹窗、
  // 空态与不可用态、中英双语、失败保留输入与同 requestId 幂等重试，不提供覆盖或删除入口。
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const item = JSON.parse(JSON.stringify(goalsState.items[0]))
  const baseSha = 'a'.repeat(40)
  const activeClaim = { key: 'site-key-1', claimId: 'claim-write-1', ticketId: 'tkt-writer-1', instanceId: 'inst-1',
    branch: 'feature/tkt-writer-1', baseSha, mode: 'write', attemptId: 'run-1', repo: '/repo', path: '/repo/.worktrees/tkt-writer-1',
    state: 'active', claimedAt: nowIso }
  const waitingClaim = { claimId: 'claim-wait-2', ticketId: 'tkt-writer-2', instanceId: 'inst-2',
    branch: 'feature/tkt-writer-2', baseSha, mode: 'write', attemptId: 'run-2', repo: '/repo',
    path: '/repo/.worktrees/tkt-writer-2', state: 'queued', position: 1 }
  const readonlyClaim = { key: 'site-key-2', claimId: 'claim-read-3', ticketId: 'tkt-reader-3', instanceId: 'inst-1',
    branch: 'detached', baseSha, mode: 'readonly', attemptId: 'run-3', repo: '/repo',
    path: '/repo/.readonly-sites/readonly-tkt-reader-3-run-3', state: 'active', claimedAt: nowIso }
  const unknownClaim = { key: 'site-key-3', claimId: 'claim-unknown-4', ticketId: 'tkt-lost-4', instanceId: 'inst-4',
    branch: 'feature/tkt-lost-4', baseSha, mode: 'write', attemptId: 'run-4', repo: '/repo',
    path: '/repo/.worktrees/tkt-lost-4', state: 'unknown', reason: '持有者实例失联：现场保留待核对', unknownAt: nowIso }
  item.workflow = {
    ...item.workflow,
    contract: { ...(item.workflow.contract ?? {}), revision: 2, target: 'abc1234' },
    sites: {
      available: true, revision: 7,
      items: [
        { key: 'site-key-1', repo: '/repo', path: activeClaim.path, mode: 'write', state: 'active', retained: false,
          claim: activeClaim, queue: [waitingClaim], updatedAt: nowIso },
        { key: 'site-key-2', repo: '/repo', path: readonlyClaim.path, mode: 'readonly', state: 'active', retained: false,
          claim: readonlyClaim, queue: [], updatedAt: nowIso },
        { key: 'site-key-3', repo: '/repo', path: unknownClaim.path, mode: 'write', state: 'unknown', retained: true,
          claim: unknownClaim, queue: [], updatedAt: nowIso },
      ],
      history: [], decisions: [],
    },
  }
  let lastAction = null
  let rejectNext = false
  let goalReads = 0
  const seenRequests = new Set()
  const applySiteReconcile = payload => {
    const replayed = seenRequests.has(payload.requestId)
    seenRequests.add(payload.requestId)
    const sites = item.workflow.sites
    const target = sites.items.find(entry => entry.claim?.claimId === payload.claimId)
    if (target) {
      const settled = { ...target.claim, state: payload.outcome, reconciledAt: nowIso, releasedAt: nowIso }
      sites.history.push(settled)
      sites.items = sites.items.filter(entry => entry !== target)
    }
    sites.revision = Number(sites.revision) + 1
    return replayed
  }
  const stubCall = async (routeName, options) => {
    const name = String(routeName)
    if (/engine\/goals/.test(name)) { goalReads += 1; return { goals: [item], queue: [] } }
    if (/engine\/inbox/.test(name)) return { items: [] }
    if (/\/action$/.test(name)) {
      const body = options?.body ?? {}
      lastAction = body
      if (body.action === 'workflow.reconcile-site') {
        const payload = body.payload ?? {}
        const replayed = applySiteReconcile(payload)
        if (rejectNext) {
          rejectNext = false
          throw new Error('回归：现场归属已变化，请刷新后重新核对')
        }
        return { ok: true, receipt: { recordId: 'decision-ui-site-reconcile-1', claimId: payload.claimId,
          outcome: payload.outcome, at: nowIso, replayed } }
      }
      return { ok: true }
    }
    return {}
  }
  const route = { page: 'cockpit', goal: item.id }
  const renderUi = async lang => {
    t.lang = lang
    root.render(React.createElement(Panel.Provider, { value: { t, call: stubCall, navigate() {}, notify() {}, back() {},
      openSession() {}, backLabel: '', route } },
    React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
      React.createElement(CockpitPage, { route }))))
    await sleep(300)
  }
  const section = () => host.querySelector('.sa-wf-sites')
  const modalCard = () => host.querySelector('.sa-modal')
  const buttonsNamed = (scope, names) => [...(scope?.querySelectorAll('button') ?? [])]
    .filter(node => names.includes((node.textContent ?? '').trim()))
  const openSiteButton = () => buttonsNamed(section(), ['核对现场占用', 'Reconcile site occupancy'])[0]
  const confirmSiteButton = () => buttonsNamed(modalCard(), ['确认核对', '正在提交…'])[0]
  const siteTextarea = () => modalCard()?.querySelector('textarea[aria-label="核对依据（必填）"]')
  const setField = (selector, value) => {
    const input = modalCard()?.querySelector(selector)
    const key = input && Object.keys(input).find(name => name.startsWith('__reactProps'))
    if (key) input[key].onChange({ target: { value } })
  }
  await renderUi('en')
  const enSection = section()?.textContent ?? ''
  check('AC-WRITE-SERIALIZATION-03 现场归属表与 unknown 按钮跟随英文界面',
    Boolean(section()) && /Site ownership/.test(enSection) && /Writable · exclusive/.test(enSection)
      && /Read-only · parallel/.test(enSection) && /#1 · ticket tkt-writer-2 · instance inst-2/.test(enSection)
      && /Continues automatically after the owner releases/.test(enSection)
      && /Unknown occupancy — reconcile/.test(enSection) && /Reconcile site occupancy/.test(enSection)
      && !/现场归属|占用中|等待队列|核对现场占用|释放后自动继续/.test(enSection),
    enSection.slice(0, 260))
  await renderUi('zh')
  const zhSection = section()?.textContent ?? ''
  check('AC-WRITE-SERIALIZATION-02/03 现场表展示路径、模式、状态、工单/实例/分支/基线、等待队列与 unknown 原因',
    Boolean(section()) && section()?.dataset.state === 'occupied'
      && /现场归属/.test(zhSection)
      && zhSection.includes(activeClaim.path) && zhSection.includes(readonlyClaim.path) && zhSection.includes(unknownClaim.path)
      && /可写现场 · 互斥/.test(zhSection) && /只读现场 · 可并行/.test(zhSection)
      && /占用中/.test(zhSection) && /占用未知待核对/.test(zhSection)
      && zhSection.includes('tkt-writer-1') && zhSection.includes('inst-1')
      && zhSection.includes('feature/tkt-writer-1') && /\(baseSha \)/.test(zhSection) === false
      && zhSection.includes(baseSha.slice(0, 12))
      && /无等待任务/.test(zhSection) && /第 1 位 · 工单 tkt-writer-2 · 实例 inst-2/.test(zhSection)
      && /前序释放后自动继续/.test(zhSection)
      && /持有者实例失联：现场保留待核对/.test(zhSection) && /现场保留，等待核对；不会自动覆盖或删除。/.test(zhSection)
      && zhSection.includes('tkt-reader-3') && zhSection.includes('detached')
      && Boolean(section()?.querySelector('table caption.sa-sr-only'))
      && [...(section()?.querySelectorAll('th[scope="col"]') ?? [])].length === 8
      && !/覆盖现场|删除现场/.test(zhSection),
    zhSection.slice(-260))
  const openSiteReconcile = async () => {
    openSiteButton()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(120)
  }
  await openSiteReconcile()
  check('AC-WRITE-SERIALIZATION-02/03 现场核对弹窗展示现场/归属/工单实例/分支基线/原因与默认 released，无覆盖删除入口',
    Boolean(modalCard()) && /核对未知现场占用/.test(modalCard()?.textContent ?? '')
      && modalCard().textContent.includes(unknownClaim.path)
      && /claim-unknown-4/.test(modalCard()?.textContent ?? '')
      && /tkt-lost-4/.test(modalCard()?.textContent ?? '') && /inst-4/.test(modalCard()?.textContent ?? '')
      && /feature\/tkt-lost-4/.test(modalCard()?.textContent ?? '') && modalCard().textContent.includes(baseSha)
      && /持有者实例失联：现场保留待核对/.test(modalCard()?.textContent ?? '')
      && modalCard()?.querySelector('select')?.value === 'released'
      && /确认未启动或可回收/.test(modalCard()?.textContent ?? '')
      && /确认已结束/.test(modalCard()?.textContent ?? '')
      && /不会覆盖或删除现场/.test(modalCard()?.textContent ?? '')
      && !/强制覆盖|强制删除|force-remove/.test(modalCard()?.textContent ?? ''),
    (modalCard()?.textContent ?? 'no card').slice(0, 260))
  check('AC-WRITE-SERIALIZATION-03 现场核对空原因时确认按钮禁用', confirmSiteButton()?.disabled === true)
  buttonsNamed(modalCard(), ['取消'])[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  check('AC-WRITE-SERIALIZATION-03 现场核对取消关闭弹窗且不发请求',
    !host.querySelector('.sa-modal') && lastAction === null)
  await openSiteReconcile()
  setField('textarea[aria-label="核对依据（必填）"]', '   ')
  await sleep(80)
  check('AC-WRITE-SERIALIZATION-03 现场核对空白原因按 trim 后为空，确认按钮仍禁用', confirmSiteButton()?.disabled === true)
  setField('textarea[aria-label="核对依据（必填）"]', 'x'.repeat(501))
  await sleep(80)
  check('AC-WRITE-SERIALIZATION-03 现场核对超过 500 字限制并禁用确认且提示',
    confirmSiteButton()?.disabled === true && /依据最多 500 字/.test(modalCard()?.textContent ?? ''))
  setField('select', 'consumed')
  setField('textarea[aria-label="核对依据（必填）"]', '  核对记录：已确认写任务退出且现场保留  ')
  await sleep(80)
  check('AC-WRITE-SERIALIZATION-03 选择 consumed 并填写依据后启用确认',
    modalCard()?.querySelector('select')?.value === 'consumed' && confirmSiteButton()?.disabled === false)
  rejectNext = true
  confirmSiteButton()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const firstRequest = lastAction
  check('AC-WRITE-SERIALIZATION-02/03 现场核对发送 claimId、结论、trim 原因、修订/目标/快照与 requestId，且不带 actor',
    firstRequest?.action === 'workflow.reconcile-site'
      && firstRequest?.payload?.claimId === 'claim-unknown-4'
      && firstRequest?.payload?.outcome === 'consumed'
      && firstRequest?.payload?.reason === '核对记录：已确认写任务退出且现场保留'
      && firstRequest?.payload?.expectedRevision === 7
      && firstRequest?.payload?.expectedTarget === 'abc1234'
      && firstRequest?.payload?.expectedSnapshot?.claimId === 'claim-unknown-4'
      && firstRequest?.payload?.expectedSnapshot?.key === 'site-key-3'
      && firstRequest?.payload?.expectedSnapshot?.state === 'unknown'
      && firstRequest?.payload?.expectedSnapshot?.baseSha === baseSha
      && typeof firstRequest?.payload?.requestId === 'string'
      && firstRequest.payload.requestId.startsWith('site-reconcile-')
      && !('actor' in (firstRequest?.payload ?? {})),
    JSON.stringify(firstRequest).slice(0, 300))
  check('AC-WRITE-SERIALIZATION-03 服务端拒绝时显示 role=alert 错误、弹窗不关且输入保留',
    Boolean(modalCard())
      && Boolean([...modalCard().querySelectorAll('[role="alert"]')]
        .find(node => /回归：现场归属已变化，请刷新后重新核对/.test(node.textContent ?? '')))
      && siteTextarea()?.value === '  核对记录：已确认写任务退出且现场保留  '
      && !/核对已记录/.test(modalCard()?.textContent ?? ''),
    (modalCard()?.textContent ?? 'closed').slice(-220))
  const readsBeforeSuccess = goalReads
  confirmSiteButton()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(500)
  check('AC-WRITE-SERIALIZATION-02/03 失败重试复用同一 requestId，展示 role=status 回执与幂等重放并刷新投影',
    Boolean(modalCard()) && /核对已记录/.test(modalCard()?.textContent ?? '')
      && /decision-ui-site-reconcile-1/.test(modalCard()?.textContent ?? '')
      && /claim-unknown-4/.test(modalCard()?.textContent ?? '')
      && /确认已结束（consumed）/.test(modalCard()?.textContent ?? '')
      && Boolean(modalCard()?.querySelector('[role="status"]'))
      && Boolean(modalCard()?.querySelector('time[datetime]'))
      && /幂等重放/.test(modalCard()?.textContent ?? '')
      && lastAction?.payload?.requestId === firstRequest?.payload?.requestId
      && goalReads > readsBeforeSuccess,
    `reads=${goalReads - readsBeforeSuccess} card=${(modalCard()?.textContent ?? '').slice(0, 260)}`)
  buttonsNamed(modalCard(), ['关闭'])[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  check('AC-WRITE-SERIALIZATION-02 关闭回执后已核对的 unknown 现场移出列表，其余现场与等待队列保留',
    !host.querySelector('.sa-modal') && Boolean(section())
      && !section().textContent.includes('claim-unknown-4') && !section().textContent.includes('/.worktrees/tkt-lost-4')
      && section().textContent.includes(activeClaim.path) && section().textContent.includes(readonlyClaim.path)
      && /第 1 位 · 工单 tkt-writer-2/.test(section().textContent),
    (section()?.textContent ?? 'no section').slice(-200))
  item.workflow.sites = { available: true, revision: 9, items: [], history: [], decisions: [] }
  await renderUi('zh')
  check('AC-WRITE-SERIALIZATION-02/03 无现场时隐藏空占位区',
    !section(), (section()?.textContent ?? 'hidden').slice(0, 160))
  item.workflow.sites = { available: false, revision: 9, readProblem: '现场归属文件缺失', readProblemI18n: { code: 'goals.sites-unreadable' }, items: [], history: [], decisions: [] }
  await renderUi('zh')
  check('AC-WRITE-SERIALIZATION-02/03 投影不可读时显示暂不可用与原因，不伪造归属',
    Boolean(section()) && section()?.dataset.state === 'unavailable'
      && /现场归属暂不可用/.test(section()?.textContent ?? '')
      && /(现场归属文件缺失|现场归属台账不可读，暂不能确认占用)/.test(section()?.textContent ?? '')
      && !section()?.querySelector('table') && Boolean(section()?.querySelector('[role="alert"]')),
    (section()?.textContent ?? 'none').slice(0, 200))
  root.unmount()
  host.remove()
  t.lang = 'zh'
}
{
  // UI-01/UI-02: when the Host sends projection.attention, the board renders those items verbatim (no client re-derivation),
  // opens the goal, moves focus to the waiting workflow node, and switches labels with the active UI language.
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const base = JSON.parse(JSON.stringify(goalsState.items[0]))
  delete base.workflow
  const goal = { id: 'G-000701', projection: { ...base.projection,
    title: '按 Host attention 渲染', state: 'active', stopped: false, mode: 'loop', phase: 'requirements',
    needsHuman: true, needsHumanKind: 'workflow-human', needsHumanReason: '节点等待人工',
    attention: [
      { id: 'node:review', kind: 'workflow-node', scope: 'node', nodeId: 'review', stage: 'review', role: 'review-code',
        target: 'def5678', revision: 3, since: Date.now() - 60_000 },
      { id: 'spec-drift', kind: 'spec-drift', scope: 'goal', acIds: ['AC-9'], since: Date.now() - 120_000 },
    ] }, workflow: {
      enabled: true, legacy: false, pending: false, contract: { revision: 3, target: 'def5678' },
      nodes: [{ id: 'review', lifecycleStage: 'review', taskRole: 'review-code', status: 'waiting-human', summary: '等待复核' }],
    } }
  goal.projection.autonomy = { enabled: true }
  let navigated
  let lastAutonomyAction = null
  let currentRoute = { page: 'cockpit' }
  const renderBoard = async (lang, route) => {
    t.lang = lang
    if (route) currentRoute = route
    root.render(React.createElement(Panel.Provider, { value: { t, call: async (routeName, options) => {
      if (/engine\/goals/.test(String(routeName))) return { goals: [goal], queue: [] }
      if (/engine\/inbox/.test(String(routeName))) return { items: [] }
      if (/\/action$/.test(String(routeName))) { lastAutonomyAction = JSON.parse(JSON.stringify(options ?? {})); return { ok: true } }
      return {}
    }, navigate(next) { navigated = next }, notify() {}, back() {}, openSession() {}, backLabel: '', route: currentRoute } },
    React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
      React.createElement(CockpitPage, { route: currentRoute }))))
    await sleep(300)
  }
  await renderBoard('zh')
  const zhBoard = host.querySelector('.sa-needs')?.textContent ?? ''
  check('UI-01/UI-02 renders Host attention items verbatim with their binding (zh)',
    /需要你处理/.test(zhBoard) && /工作流节点等待人工/.test(zhBoard) && /规格已变化/.test(zhBoard)
      && /AC-9/.test(zhBoard) && /阻断工作流节点/.test(zhBoard),
    zhBoard.slice(0, 200))
  const nodeItem = [...(host.querySelectorAll('.sa-needs-item') ?? [])]
    .find(node => /review-code|等待复核|review/.test(node.textContent ?? ''))
  nodeItem?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(100)
  check('UI-01/UI-02 opens the owning goal when a Host attention item is activated',
    navigated?.page === 'cockpit' && navigated?.goal === 'G-000701', JSON.stringify(navigated))
  await renderBoard('zh', { page: 'cockpit', goal: 'G-000701' })
  const nodeRow = host.querySelector('[data-attention-id="node:review"]')
  check('UI-01/UI-02 focus moves to the waiting workflow node row after opening the item',
    Boolean(nodeRow) && nodeRow.contains(document.activeElement),
    `row=${Boolean(nodeRow)} ids=${host.querySelectorAll('[data-attention-id]').length} active=${document.activeElement?.tagName}:${document.activeElement?.className ?? ''} inHost=${host.contains(document.activeElement)}`)
  await renderBoard('en', { page: 'cockpit' })
  const enBoard = host.querySelector('.sa-needs')?.textContent ?? ''
  check('UI-01/UI-02 needs board localizes into English without leaking Chinese labels',
    /Needs your attention/.test(enBoard) && /Workflow node waiting for a person/.test(enBoard)
      && /Spec drifted/.test(enBoard) && /Blocks workflow node/.test(enBoard) && !/需要你处理|工作流节点等待人工/.test(enBoard),
    enBoard.slice(0, 200))
  const autonomyStrip = host.querySelector('.sa-ck-autonomy')
  const autonomyText = autonomyStrip?.textContent ?? ''
  check('autonomy strip shows status, node progress and pause control in English',
    autonomyStrip?.dataset.autonomy === 'on' && /Autonomous run on/.test(autonomyText)
      && /0\/1 nodes done/.test(autonomyText) && /Waiting: review/.test(autonomyText)
      && /Pause autonomous run/.test(autonomyText) && !/自主推进|暂停自主推进/.test(autonomyText),
    autonomyText.slice(0, 200))
  const pauseButton = [...(autonomyStrip?.querySelectorAll('button') ?? [])]
    .find(node => /Pause autonomous run/.test(node.textContent ?? ''))
  pauseButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  check('pause control posts goal.autonomy with enabled=false',
    lastAutonomyAction?.body?.action === 'goal.autonomy' && lastAutonomyAction?.body?.payload?.enabled === false,
    JSON.stringify(lastAutonomyAction))
  root.unmount()
  host.remove()
  t.lang = 'zh'
}
{
  // UI-04: goal nextAction / needsHumanReason keep the Chinese original on the Host and ship <field>I18n twins; the
  // cockpit renders the active language and falls back to the raw sentence for unknown or missing twins.
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const base = JSON.parse(JSON.stringify(goalsState.items[0]))
  delete base.workflow
  const goal = { id: 'G-000702', projection: { ...base.projection,
    title: '双语句子样本', state: 'active', stopped: false, mode: 'loop', phase: 'testing',
    needsHuman: true, needsHumanKind: 'ac-confirm', actions: ['goal.stop', 'correction.create'],
    nextAction: '有 1 条 AC 等待人工确认：AC-9。请在证据里给出通过或未达成。',
    nextActionI18n: { code: 'goals.next.ac-confirm', values: { count: 1, ids: 'AC-9' } },
    needsHumanReason: '存在待人工确认的 AC：请在验收证据里点击通过或不通过。',
    needsHumanReasonI18n: { code: 'goals.reason.ac-confirm' },
    activity: [
      { at: Math.round(Date.now() / 1000) - 600, kind: 'open', text: '目标已创建',
        textI18n: { code: 'goals.activity.created' } },
      { at: Math.round(Date.now() / 1000) - 300, kind: 'ticket', text: '工单 tkt_x 已关联',
        textI18n: { code: 'goals.activity.ticket', values: { ticket: 'tkt_x' } } },
    ],
    progress: { ...base.projection.progress, passed: 1, total: 2,
      manualPending: [{ id: 'AC-9', title: '人工核对' }] },
    specs: { path: 'docs/specs/uc-100.md', acCount: 2, scopeAcCount: 2, state: 'ok', digest: 'abc1234',
      gaps: [], byType: {}, error: null } } }
  const renderSentence = async lang => {
    t.lang = lang
    const route = { page: 'cockpit', goal: 'G-000702' }
    root.render(React.createElement(Panel.Provider, { value: { t, call: async routeName => {
      if (/engine\/goals/.test(String(routeName))) return { goals: [goal], queue: [] }
      if (/engine\/inbox/.test(String(routeName))) return { items: [] }
      return {}
    }, navigate() {}, notify() {}, back() {}, openSession() {}, backLabel: '', route } },
    React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
      React.createElement(CockpitPage, { route }))))
    await sleep(300)
    return host.querySelector('.sa-ck-main')?.textContent ?? ''
  }
  const zhSentence = await renderSentence('zh')
  check('UI-04 goal next-action and needs reason use the Host twin in Chinese',
    /有 1 条 AC 等待人工确认：AC-9/.test(zhSentence) && /存在待人工确认的 AC/.test(zhSentence)
      && /目标已创建/.test(zhSentence) && /工单 tkt_x 已关联/.test(zhSentence),
    zhSentence.slice(0, 240))
  const enSentence = await renderSentence('en')
  check('UI-04 goal next-action and needs reason follow the English UI language',
    /1 ACs are waiting for a human verdict: AC-9\./.test(enSentence)
      && /Human ACs are awaiting confirmation: pass or fail them in the acceptance evidence\./.test(enSentence)
      && /Goal created\./.test(enSentence) && /Ticket tkt_x linked\./.test(enSentence)
      && !/有 1 条 AC|存在待人工确认|目标已创建|工单 tkt_x 已关联/.test(enSentence),
    enSentence.slice(0, 260))
  goal.projection.nextActionI18n = { code: 'goals.next.not-in-dictionary' }
  goal.projection.needsHumanReasonI18n = { code: 'goals.reason.not-in-dictionary' }
  goal.projection.activity[0].textI18n = { code: 'goals.activity.not-in-dictionary' }
  const fallbackSentence = await renderSentence('en')
  check('UI-04 keeps the Host sentence raw for unknown goal sentence codes',
    /有 1 条 AC 等待人工确认：AC-9/.test(fallbackSentence)
      && /存在待人工确认的 AC/.test(fallbackSentence)
      && /目标已创建/.test(fallbackSentence), fallbackSentence.slice(0, 240))
  root.unmount()
  host.remove()
  t.lang = 'zh'
}
{
  // §13.2: the panel reads the projection, so a needs kind it has never been taught still counts as 需要你. The client
  // used to keep its own copy of the host's kind list; a kind added on the host would have shown as 进行中.
  const needed = () => Number.parseInt(([...(rootElement.querySelectorAll('.sa-ck2-chip') ?? [])]
    .find(node => /需要你/.test(node.textContent ?? ''))?.textContent ?? '').replace(/\D/g, ''), 10) || 0
  const saved = goalsState.items
  const target = saved.find(item => item.id === 'G-000004') ?? saved[0]
  const savedProjection = target.projection
  // Put it back on the board as an ordinary running goal first, or a queued/stopped goal would never count as 需要你.
  target.projection = { ...savedProjection, state: 'active', stopped: false, phase: 'testing',
    needsHuman: false, needsHumanKind: 'none', needsHumanReason: '' }
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(800)
  const before = needed()
  target.projection = { ...target.projection, needsHuman: true, needsHumanKind: 'future-kind',
    needsHumanReason: '宿主新词表的原因' }
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(800)
  const after = needed()
  check('a needs kind the client has never heard of still counts as 需要你 (§13.2)',
    before > 0 && after === before + 1, `${before} → ${after}`)
  target.projection = savedProjection
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(800)
}
{
  // §13.7 lists `spec-parse-error` and `ac-unknown` among the states the page must handle. Neither had ever been
  // rendered in a check, so swap in one goal per state, look at it, then put the real list back.
  const savedItems = goalsState.items
  const base = savedItems.find(item => item.id === 'G-000001')
  goalsState.items = [{ id: 'G-000007', projection: { ...base.projection, round: 1,
    specs: { ...base.projection.specs, state: 'parse-error', path: 'docs/specs/uc-100.md',
      error: { file: 'docs/specs/uc-100.md', line: 12, message: '| AC-1 | 标题 | 少了场景列 |' } },
    needsHumanKind: 'spec-parse-error',
    needsHumanReason: '规格 parse 失败：docs/specs/uc-100.md:12' } }]
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(800)
  const parseText = rootElement.querySelector('.sa-ck-main')?.textContent ?? ''
  check('a spec that does not parse is named by file and line (§13.7)',
    /规格解析失败/.test(parseText) && /docs\/specs\/uc-100\.md:12/.test(parseText), parseText.slice(0, 160))
  goalsState.items = [{ id: 'G-000008', projection: { ...base.projection, round: 1, specs: { ...base.projection.specs,
    state: 'ok', acCount: 0 }, progress: { ...base.projection.progress, passed: 0, total: 0, manualPending: [] },
    needsHumanKind: 'ac-unknown', needsHumanReason: '范围内没有可解析的 AC：请先绑定用例或 AC。' } }]
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(800)
  const unknownText = rootElement.querySelector('.sa-ck-main')?.textContent ?? ''
  check('a range with no parseable AC says so instead of showing 0/0 (§13.7)',
    /没有可解析的 AC|范围内没有 AC/.test(unknownText), unknownText.slice(0, 160))
  // §13.2「群内动态」: the section renders the projection's ledger (`activity`), not just corrections. A goal that has done
  // plenty but collected no corrections used to read「还没有动态」.
  goalsState.items = [{ id: 'G-000009', projection: { ...base.projection, round: 1,
    corrections: [],
    // §13.2: the ledger's `at` is epoch SECONDS — five minutes ago here, so a units bug reads as 1970 or as a wrong day.
    activity: [{ at: Math.round(Date.now() / 1000) - 600, kind: 'open', text: '目标已创建' },
      { at: Math.round(Date.now() / 1000) - 300, kind: 'spec-merged', text: '用例规格已合入（5 条 AC）：转为收敛目标，第 1 轮开始' }] } }]
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(800)
  const ledgerText = rootElement.querySelector('.sa-ck-main')?.textContent ?? ''
  check('the group activity section lists the goal ledger when there are no corrections (§13.2)',
    /目标已创建/.test(ledgerText) && /用例规格已合入（5 条 AC）/.test(ledgerText) && !/还没有动态/.test(ledgerText),
    ledgerText.slice(0, 160))
  const ledgerTimes = [...rootElement.querySelectorAll('.sa-ck-activity-row time')].map(node => node.textContent ?? '')
  check('a ledger timestamp in seconds renders as a recent time, not 1970 (§13.2)',
    ledgerTimes.length >= 2 && ledgerTimes.every(text => /分钟前|小时前|刚刚/.test(text)) && !ledgerTimes.some(text => /1970/.test(text)),
    JSON.stringify(ledgerTimes))
  goalsState.items = savedItems
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(800)
}
{
  // §13.3/§12: lowering maxRounds below the round already run is a real edit — the sheet must not print「第 4 / 2 轮」,
  // which reads like a broken counter. The ledger round stays 4; only the cap is news.
  const savedItems = goalsState.items
  const base = savedItems.find(item => item.id === 'G-000001')
  goalsState.items = [{ id: 'G-000010', projection: { ...base.projection, round: 4, maxRounds: 2 } }]
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(800)
  const capText = rootElement.querySelector('.sa-ck-main')?.textContent ?? ''
  check('a lowered round cap renders honestly instead of 第 4 / 2 轮',
    /第 4 轮 · 上限 2/.test(capText) && !/第 4 \/ 2 轮/.test(capText), capText.slice(0, 200))
  goalsState.items = savedItems
  tab('流水')
  await sleep(400)
  tab('驾驶舱')
  await sleep(800)
}
tab('流水')
await sleep(700)
flowTab('触发')
await sleep(1000)
const triggerText = text()
if (threadReady) {
  check('thread filter uses the same chips', rootElement.querySelectorAll('.sa-main .sa-pane-aside .sa-segment').length === 3,
    String(rootElement.querySelectorAll('.sa-main .sa-pane-aside .sa-segment').length))
  const threadSections = [...rootElement.querySelectorAll('.sa-main .sa-section-title')]
    .map(node => (node.textContent ?? '').trim().replace(/\d+$/, ''))
  // The detail is a conversation, not a second ledger: facts and the timeline (each message opens the Ticket it
  // produced). The graded decision ledger lives on the Eval page, which the facts section links to.
  check('thread detail no longer repeats a separate decision section',
    !threadSections.includes('决定') && !threadSections.includes('评估过程') && threadSections.includes('线程信息') &&
      threadSections.includes('消息时间线'), JSON.stringify(threadSections))
  {
    const threadFacts = rootElement.querySelector('.sa-main .sa-kv.sa-kv-compact')
    check('thread facts hug their content instead of spreading across the pane',
      Boolean(threadFacts) && threadFacts.querySelectorAll('.kv-row').length === 5
        && /\.sa-proto \.sa-kv\.sa-kv-inline\.sa-kv-compact \.kv-row \{[^}]*flex: 0 1 auto/.test(PANEL_CSS),
      `${threadFacts?.querySelectorAll('.kv-row').length ?? 0} facts · ${threadFacts?.className ?? 'no facts strip'}`)
  }
  check('thread detail links to the Eval ledger instead of copying it', /查看评估记录/.test(triggerText), triggerText.slice(0, 400))
  check('thread detail keeps the ticket jump in the evaluation flow', /打开工单/.test(triggerText), triggerText.slice(0, 400))
  // The produced-Tickets list said the same thing as the messages, so the jump moved onto the message row itself.
  check('the ticket jump sits on the timeline row, not in a second list',
    !threadSections.includes('产生的工单') && Boolean(rootElement.querySelector('.sa-event-foot .sa-event-actions button')),
    JSON.stringify(threadSections))
  check('thread timeline renders messages through the Markdown renderer', rootElement.querySelectorAll('.sa-event-text .sa-md').length >= 1,
    String(rootElement.querySelectorAll('.sa-event-text .sa-md').length))
  check('thread key is copyable from the detail head', Boolean(rootElement.querySelector('.sa-page-head-meta .sa-copy-btn')),
    rootElement.querySelector('.sa-page-head-meta')?.textContent?.slice(0, 120) ?? '')
} else {
  for (const name of ['thread filter uses the same chips', 'thread detail no longer repeats a separate decision section',
    'thread detail keeps the ticket jump in the evaluation flow', 'thread timeline renders messages through the Markdown renderer',
    'thread key is copyable from the detail head']) {
    skip(name, 'no threads in this state, so the Triggers page has no detail to check')
  }
}
// Global search (C13): Ctrl+K opens the palette with a focused input; Escape closes it. Query typing is exercised in
// the real browser (jsdom's old focus/selection polyfill breaks synthetic input events in render-check).
window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))
await sleep(600)
const searchModal = rootElement.querySelector('.sa-modal')
const searchInput = searchModal?.querySelector('input')
// jsdom has no frame loop, so the field's focus-on-open is skipped there; the real browser check covers focus.
const searchInputFocused = rootElement.ownerDocument.activeElement === searchInput
check('Ctrl+K opens the search palette with an input', Boolean(searchModal) && Boolean(searchInput),
  JSON.stringify({ modal: Boolean(searchModal), input: Boolean(searchInput), focused: searchInputFocused }))
check('search palette starts with the keyword hint', /输入关键词/.test(searchModal?.textContent ?? ''),
  (searchModal?.textContent ?? '').slice(0, 200))
rootElement.ownerDocument.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
await sleep(400)
check('Escape closes the search palette', !rootElement.querySelector('.sa-modal'), 'modal still open')

// §13.4: four topbar tabs in the contract order; the old pages are sub-tabs or drawers, never a fifth tab.
const tabLabels = [...rootElement.querySelectorAll('.sa-topbar [role="tab"]')].map(node => (node.textContent ?? '').trim())
check('the topbar carries the four pages in contract order', tabLabels.join('|') === '驾驶舱|流水|成员|设置', tabLabels.join('|'))
// §13.4 compatibility: the router, not the tabs, is what keeps old links and in-page navigate() calls landing where they
// named. A removed page name resolves onto its aggregate tab; execution without an id is the queue drawer.
const legacyRoutes = ['overview', 'pilot', 'source', 'trigger', 'eval', 'bots', 'sessions'].map(page => parseRoute({ page }))
check('legacy route names resolve onto the four pages',
  legacyRoutes.map(route => `${route?.page}:${route?.flow ?? route?.member ?? ''}`).join('|')
    === 'cockpit:|cockpit:|flow:source|flow:trigger|flow:eval|members:bots|members:sessions'
    && parseRoute({ page: 'execution' })?.queue === '1'
    && parseRoute({ page: 'execution', id: 'tkt_demo_accept' })?.queue === undefined
    && parseRoute({ page: 'execution', id: 'tkt_demo_accept' })?.id === 'tkt_demo_accept'
    // A session link from the ticket drawer has to keep its id through the members translation, or "继续对话" opens
    // the session list instead of that session.
    && parseRoute({ page: 'sessions', id: 'sess_1' })?.member === 'sessions'
    && parseRoute({ page: 'sessions', id: 'sess_1' })?.id === 'sess_1',
  JSON.stringify(legacyRoutes))
tab('成员')
await sleep(700)
const memberTabs = [...rootElement.querySelectorAll('.sa-main .sa-filters [role="tab"]')]
check('the members page opens Agent instances with role library and legacy tabs without a repeated page title',
  !rootElement.querySelector('.sa-pagebar')
    && memberTabs.map(node => (node.textContent ?? '').trim()).join('|') === '实例|岗位库|协同|会话'
    && /Agent 实例/.test(rootElement.querySelector('.sa-main')?.textContent ?? ''),
  `${memberTabs.map(node => node.textContent).join('|')} · ${rootElement.querySelector('.sa-main')?.textContent?.slice(0, 80) ?? 'no members page'}`)
;[...rootElement.querySelectorAll('.sa-main .sa-filters button')].find(node => (node.textContent ?? '').trim() === '旧版兼容')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(700)
const botsTabText = rootElement.querySelector('.sa-main')?.textContent ?? ''
// 1.5.0 renamed the sections into real headings (Bot / 后端与派单): the page is now the store line, the list, one
// backend card per CLI and the pending section — this walkthrough only proves the surface is mounted, since the fetch
// stub answers every engine endpoint with `{}` and the detailed contract is pinned by the bots-group block above.
check('the Bot tab carries the v3 bot surface: store line, built-ins, backend cards, new-bot action',
  /Bot 文件/.test(botsTabText) && /后端与派单/.test(botsTabText)
    && /新建 Bot/.test(botsTabText) && /没有证据|派单可用/.test(botsTabText)
    && !/Bot 列表|后端核验状态|运行后端能力/.test(botsTabText), botsTabText.slice(0, 240))
check('Settings no longer carries a Bot group', ![...rootElement.querySelectorAll('.sa-settings-nav button')]
  .some(node => (node.textContent ?? '').trim() === 'Bot'))
// Keyboard shortcut: Alt+4 jumps to 设置 (the last tab), Alt+1 returns to 驾驶舱. Scope the query to the topbar: the
// cockpit rail's filters are role=tab too.
const selectedTopTab = () => [...rootElement.querySelectorAll('.sa-topbar [role="tab"]')]
  .find(node => node.getAttribute('aria-selected') === 'true')?.textContent?.trim()
window.dispatchEvent(new window.KeyboardEvent('keydown', { key: '4', altKey: true, bubbles: true }))
await sleep(700)
check('Alt+4 switches to the 设置 tab', selectedTopTab() === '设置', String(selectedTopTab()))
check('settings starts with actions and keeps its save status without a repeated page title',
  !rootElement.querySelector('.sa-pagebar')
    && Boolean(rootElement.querySelector('.sa-settings-intro .sa-actions'))
    && /配置已同步|项待保存/.test(rootElement.querySelector('.sa-settings-sync')?.textContent ?? ''),
  rootElement.querySelector('.sa-settings-intro')?.textContent?.slice(0, 100) ?? 'no settings actions')
window.dispatchEvent(new window.KeyboardEvent('keydown', { key: '1', altKey: true, bubbles: true }))
await sleep(700)
check('Alt+1 returns to the 驾驶舱 tab', selectedTopTab() === '驾驶舱', String(selectedTopTab()))

// Sticky chrome: header + four tabs are outside the body scroller, and a route change starts at the top.
check('header and four tabs live in the fixed topbar', rootElement.querySelectorAll('.sa-topbar [role="tab"]').length === 4
  && Boolean(rootElement.querySelector('.sa-topbar .sa-head')), String(rootElement.querySelectorAll('.sa-topbar [role="tab"]').length))
check('page body is the only scrolling container', Boolean(rootElement.querySelector('.sa-scroll > .sa-main')),
  'missing .sa-scroll > .sa-main')
const scroller = rootElement.querySelector('.sa-scroll')
scroller.scrollTop = 240
tab('流水')
await sleep(700)
flowTab('来源')
await sleep(900)
check('route change resets the body scroll', scroller.scrollTop === 0, String(scroller.scrollTop))
const sourceFilterInputs = [...rootElement.querySelectorAll('.sa-main .sa-filters input')]
// An empty ledger shows no filter row: four inputs and six chips over zero rows read as a broken page. Once anything
// arrived (or a filter is already set) the full row is back, with the repository, reason and date fields the page
// promises.
const emptySourceLedger = /最近没有原始信号/.test(rootElement.querySelector('.sa-main')?.textContent ?? '')
check('source offers repository, reason and date-range filters',
  emptySourceLedger
    ? sourceFilterInputs.length === 0
    : sourceFilterInputs.length >= 4 && sourceFilterInputs.filter(input => input.getAttribute('type') === 'date').length === 2,
  JSON.stringify({ emptyLedger: emptySourceLedger,
    inputs: sourceFilterInputs.map(input => input.getAttribute('aria-label') ?? input.getAttribute('type')) }))
const selectedTab = rootElement.querySelector('.sa-topbar [role="tab"][aria-selected="true"]')
selectedTab?.focus()
selectedTab?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
await sleep(500)
const focusedTab = rootElement.ownerDocument.activeElement
check('arrow keys move focus with the selected tab', focusedTab?.getAttribute('role') === 'tab'
  && focusedTab.getAttribute('aria-selected') === 'true', `${focusedTab?.textContent?.trim()} / ${focusedTab?.getAttribute('aria-selected')}`)
tab('驾驶舱')
await sleep(600)

// Push mode: the executor can only push a branch and GitHub's auto-pr workflow opens the PR, so links.mergeRequest
// has a webUrl but no iid. The MR card must still show the PR link and keep the merged state, never "还没有合并请求".
console.log('STEP push fixture')
const demoPushId = 'tkt_demo_push'
engine.state.tickets[demoPushId] = {
  id: demoPushId, title: '演示：push 模式 PR 链接', body: 'UC-DEMO-004：push 模式只记录 PR 创建链接。',
  status: 'merged', repoId: primaryRepoId, createdAt: nowIso, updatedAt: nowIso, assignments: [],
  origin: { threadKey: 'octo:demo', actor: 'demo' },
  links: { branch: 'feature/tkt_demo_push', commit: 'demo5678',
    verification: { merged: true, at: nowIso },
    mergeRequest: { webUrl: 'https://github.com/owner/repo/pull/new/feature/tkt_demo_push' } },
}
engine.state.state.ticketOrder.push(demoPushId)
window.sessionStorage.setItem('superagent-panel/route',
  JSON.stringify({ route: { page: 'execution', id: demoPushId }, stack: [] }))
console.log('STEP push remount')
rootDom.unmount()
const pushRoot = ReactDOM.createRoot(rootElement)
pushRoot.render(React.createElement(App, { openSession: async () => {}, t }))
await sleep(900)
console.log('STEP push rendered')
const pushText = rootElement.textContent ?? ''
check('a merged legacy push record no longer claims it is waiting for the PR',
  !pushText.includes('已推送，等待创建 PR') && !pushText.includes('PR 已创建') && pushText.includes('已合入目标分支'),
  pushText.slice(0, 400))
check('push-mode MR card keeps the merged state after the PR entry link', pushText.includes('已合入目标分支'), pushText.slice(0, 400))

// 1.1.13: a Claude Code worker's conversation is a page of its own — the sessions tab lists the CLI sessions and puts
// the resumed terminal beside them. jsdom has no PTY, so this pins the list, the pick and the open control.
console.log('STEP sessions')
check('a Claude Code session list keeps one row per session, not one per run',
  JSON.stringify(claudeSessions([{ id: 'a', worker: { backend: 'claude', sessionId: 'x' } },
    { id: 'b', worker: { backend: 'claude', sessionId: 'x' } },
    { id: 'c', worker: { backend: 'codex', sessionId: 'y' } }]).map(row => row.runId)) === '["a"]')
check('only a UUID-shaped session id is resumed (a synthesized id would match a session title)',
  JSON.stringify(claudeSessions([{ id: 'a', worker: { backend: 'claude', sessionId: 'worker-deadbeef' } },
    { id: 'b', worker: { backend: 'claude', sessionId: '11111111-2222-3333-4444-555555555555' } }])
    .map(row => row.resumable)) === '[false,true]')
pushRoot.unmount()
window.sessionStorage.setItem('superagent-panel/route',
  JSON.stringify({ route: { page: 'sessions', id: '11111111-2222-3333-4444-555555555555' }, stack: [] }))
const sessionsRoot = ReactDOM.createRoot(rootElement)
sessionsRoot.render(React.createElement(App, { openSession: async () => {}, t }))
await sleep(900)
const sessionRows = [...rootElement.querySelectorAll('.sa-session-row')]
check('the sessions tab lists the Claude Code worker session',
  sessionRows.length === 2
    && (rootElement.querySelector('.sa-sessions-pane')?.getAttribute('data-session') ?? '')
      === '11111111-2222-3333-4444-555555555555',
  `${sessionRows.length} row(s) · ${rootElement.querySelector('.sa-sessions-pane')?.getAttribute('data-session') ?? 'no selection'}`)
check('a picked session is a conversation: the same session, a chat box, and the way into the TUI',
  Boolean(rootElement.querySelector('.sa-chat')) && Boolean(rootElement.querySelector('.sa-chat-text'))
    && Boolean(rootElement.querySelector('.sa-chat-send')) && Boolean(rootElement.querySelector('.sa-session-terminal')),
  rootElement.querySelector('.sa-sessions-pane')?.textContent?.slice(0, 200) ?? 'no pane')
check('the chat says it continues the CLI session instead of starting over',
  Boolean(rootElement.querySelector('.sa-chat-start')), rootElement.querySelector('.sa-chat-start')?.textContent ?? 'missing')
check('a reply states how many steps it took, and a failed turn states why',
  chatSummary({ toolCalls: 2, ms: 13000 }, (key, values) => localText(t, key, values)) === '完成 2 步 · 13s'
    && chatSummary({ toolCalls: 0, ms: 4200 }, (key, values) => localText(t, key, values)) === '完成 · 4s'
    && chatSummary({ error: 'claude exited with code 1', ms: 900 }, (key, values) => localText(t, key, values))
      === '这次没跑完：claude exited with code 1'
    // A turn read back from Claude Code's history has no duration: report its steps, never a made-up "1s".
    && chatSummary({ toolCalls: 3 }, (key, values) => localText(t, key, values)) === '3 步'
    && chatSummary({ toolCalls: 0 }, (key, values) => localText(t, key, values)) === '',
  chatSummary({ toolCalls: 2, ms: 13000 }, (key, values) => localText(t, key, values)))
// §13.4: sessions live under 成员, so the topbar itself must stay the four contract tabs (no legacy label leaks in).
check('sessions live under 成员 without adding a fifth topbar tab',
  [...rootElement.querySelectorAll('.sa-topbar [role="tab"]')].map(node => node.textContent).join(',')
    === '驾驶舱,流水,成员,设置',
  [...rootElement.querySelectorAll('.sa-topbar [role="tab"]')].map(node => node.textContent).join(','))
check('the sessions page no longer floats a terminal over the ticket',
  rootElement.querySelectorAll('.sa-terminal').length === 0)
// 1.5.20: the composer's bottom and right border were drawn on the page box's clipping edge and vanished (a half-pixel
// border on the edge of an overflow:hidden box). jsdom paints nothing, so the guard is the rule itself plus the class
// the page root has to carry for it to apply.
check('the sessions page does not clip its composer, and keeps it off the page edge',
  /\n\.sa-page-sessions\s*\{[^}]*overflow:\s*visible[^}]*padding:\s*0\s+var\(--sa-sp-4\)\s+var\(--sa-sp-4\)/.test(PANEL_CSS)
    && Boolean(rootElement.querySelector('.sa-page.sa-page-sessions > .sa-sessions')),
  PANEL_CSS.match(/\.sa-page-sessions[^}]*\}/)?.[0] ?? 'no .sa-page-sessions rule')
sessionsRoot.unmount()

// 1.5.20: a run in flight can be watched. The row is listed (its Session id arrived from the CLI stream, not from the
// finished turn) and the chat box holds its reply until the turn ends, so two Claude processes never share a session.
window.sessionStorage.setItem('superagent-panel/route',
  JSON.stringify({ route: { page: 'sessions', id: '22222222-3333-4444-5555-666666666666' }, stack: [] }))
const liveSessionsRoot = ReactDOM.createRoot(rootElement)
liveSessionsRoot.render(React.createElement(App, { openSession: async () => {}, t }))
await sleep(900)
const liveRowText = [...rootElement.querySelectorAll('.sa-session-row')].map(row => row.textContent).join(' · ')
const liveHint = rootElement.querySelector('.sa-sessions-pane')?.textContent ?? ''
check('a run in flight is listed in the sessions tab with a running tag',
  liveRowText.includes('执行中') && (rootElement.querySelector('.sa-sessions-pane')?.getAttribute('data-session') ?? '')
    === '22222222-3333-4444-5555-666666666666',
  liveRowText.slice(0, 200))
check('the chat box of a running session holds the reply until the turn ends',
  rootElement.querySelector('.sa-chat-text')?.disabled === true
    && rootElement.querySelector('.sa-chat-send')?.disabled === true
    && liveHint.includes('还在执行'),
  liveHint.slice(0, 240))
liveSessionsRoot.unmount()

// AC-07 deep link: the Eval log links to page/source?id=<signalId>. The raw row may be filtered out or already
// cleaned up, so the page must resolve the signal and either locate it or say plainly that its text is gone.
console.log('STEP source deep link')
fixtures.status.sources = [{ id: 'octo', kind: 'source', title: 'Octo', enabled: true, state: 'ready',
  lastAt: nowIso, stats: { received: 1, accepted: 1, ignored: 0, skipped: 0 },
  config: { watchChatIds: ['chat-demo'], chatTitles: { 'chat-demo': '演示群' } } }]
signalFixture = { id: 'sig_demo', source: 'octo', status: 'processed', occurredAt: nowIso, receivedAt: nowIso,
  textPreview: '修复网页登录问题，需要联网查文档', ticketId: 'tkt_demo_accept', labels: [], goalId: 'G-000001' }
pushRoot.unmount()
window.sessionStorage.setItem('superagent-panel/source-scroll', '180')
window.sessionStorage.setItem('superagent-panel/route',
  JSON.stringify({ route: { page: 'source', id: 'sig_demo' }, stack: [{ page: 'eval' }] }))
const sourceRoot = ReactDOM.createRoot(rootElement)
sourceRoot.render(React.createElement(App, { openSession: async () => {}, t }))
await sleep(900)
const locatedText = rootElement.textContent ?? ''
check('a signal deep link renders the located-signal card with its text',
  locatedText.includes('定位的原始信号') && locatedText.includes('修复网页登录问题'), locatedText.slice(0, 400))
check('the located signal links to its Ticket and Thread',
  locatedText.includes('查看工单') && locatedText.includes('查看线程'), locatedText.slice(0, 400))
// §13.4: the ledger is where a fact enters a goal, so its row says which goal — and the chip is a real button.
check('a source row names the goal the fact ended up in (§13.4)',
  Boolean(rootElement.querySelector('#sa-signal-sig_demo .sa-signal-goal'))
    && /G-000001/.test(rootElement.querySelector('#sa-signal-sig_demo .sa-signal-goal')?.textContent ?? '')
    && rootElement.querySelector('#sa-signal-sig_demo .sa-signal-goal')?.tagName === 'BUTTON',
  locatedText.slice(0, 300))
check('the located signal is highlighted in the raw list',
  Boolean(rootElement.querySelector('#sa-signal-sig_demo.sa-row-focus')), locatedText.slice(0, 400))
check('returning to a deep-linked page scrolls to the located signal, not a stale list position',
  Boolean(rootElement.querySelector('#sa-located-signal')) && Boolean(rootElement.querySelector('#sa-signal-sig_demo')),
  locatedText.slice(0, 300))
check('a focused source deep link does not restore the stale list offset',
  rootElement.querySelector('.sa-scroll')?.scrollTop === 0, String(rootElement.querySelector('.sa-scroll')?.scrollTop))

// AC-07 return position: a source list refresh must restore the remembered offset, not jump to the top.
console.log('STEP source scroll restore')
sourceRoot.unmount()
window.sessionStorage.setItem('superagent-panel/source-scroll', '180')
window.sessionStorage.setItem('superagent-panel/route', JSON.stringify({ route: { page: 'source' }, stack: [] }))
const sourceListRoot = ReactDOM.createRoot(rootElement)
sourceListRoot.render(React.createElement(App, { openSession: async () => {}, t }))
await sleep(900)
check('a source refresh restores the remembered list offset',
  rootElement.querySelector('.sa-scroll')?.scrollTop === 180, String(rootElement.querySelector('.sa-scroll')?.scrollTop))
sourceListRoot.unmount()

// A signal that was cleaned up must be reported as unavailable, never rendered as an empty page.
console.log('STEP cleaned-up signal link')
signalFixture = undefined
sourceRoot.unmount()
window.sessionStorage.setItem('superagent-panel/route',
  JSON.stringify({ route: { page: 'source', id: 'sig_gone' }, stack: [{ page: 'eval' }] }))
const goneRoot = ReactDOM.createRoot(rootElement)
goneRoot.render(React.createElement(App, { openSession: async () => {}, t }))
await sleep(800)
const goneText = rootElement.textContent ?? ''
check('a cleaned-up signal says its text is unavailable',
  goneText.includes('已不在信号日志中') && goneText.includes('原文不可用'), goneText.slice(0, 400))
goneRoot.unmount()

// §13.4 ledger actions: 重放 and 标注 are taken from a row, so the tab has to show the rewritten record without a manual
// refresh. Both handlers reload the log, but nothing asserted it — a row left saying 被过滤 after a replay looks like the
// click did nothing and invites a second one.
console.log('STEP signal action refresh')
signalFixture = { id: 'sig_action', source: 'octo', status: 'skipped', skipReason: 'notText',
  occurredAt: nowIso, receivedAt: nowIso, textPreview: '把发票合计行补上', labels: [] }
window.sessionStorage.setItem('superagent-panel/route', JSON.stringify({ route: { page: 'source' }, stack: [] }))
const actionRoot = ReactDOM.createRoot(rootElement)
actionRoot.render(React.createElement(App, { openSession: async () => {}, t }))
await sleep(900)
const signalReads = () => calls.filter(entry => entry.startsWith('GET ') && /engine\/signals/.test(entry)).length
const readsBeforeReplay = signalReads()
const actionRow = () => document.getElementById('sa-signal-sig_action')
const replayButton = [...(actionRow()?.querySelectorAll('button') ?? [])].find(node => node.textContent === '重放')
replayButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(700)
const replayTag = actionRow()?.querySelector('.sa-row-title .sa-tag')?.textContent ?? ''
check('a replay re-reads the ledger and the row shows the record it became (§13.4)',
  lastSignalReplay === 'sig_action' && signalReads() > readsBeforeReplay && replayTag === '已处理'
    && ![...(actionRow()?.querySelectorAll('button') ?? [])].some(node => node.textContent === '重放'),
  JSON.stringify({ replay: lastSignalReplay, reads: [readsBeforeReplay, signalReads()], tag: replayTag }))

const readsBeforeLabel = signalReads()
const labelTrigger = actionRow()?.querySelector('.sa-menu-trigger')
labelTrigger?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(200)
const correctItem = [...(actionRow()?.querySelectorAll('.sa-menu-item') ?? [])].find(node => node.textContent === '正确')
correctItem?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
await sleep(700)
check('a quality label re-reads the ledger and the row carries the label it was given (§13.4)',
  lastSignalLabel?.id === 'sig_action' && lastSignalLabel?.label === 'correct'
    && signalReads() > readsBeforeLabel
    && /正确/.test(actionRow()?.querySelector('.sa-row-meta .sa-tag')?.textContent ?? ''),
  JSON.stringify({ label: lastSignalLabel, reads: [readsBeforeLabel, signalReads()],
    tags: [...(actionRow()?.querySelectorAll('.sa-row-meta .sa-tag') ?? [])].map(node => node.textContent) }))
actionRoot.unmount()

// AC-07 return position: the Trigger list lives in the same `.sa-scroll`; opening a Thread and coming back must land
// on the remembered row, not at the top.
console.log('STEP trigger scroll restore')
fixtures.threads = { items: [{ key: 'octo:chat-demo', title: '演示线程', source: 'octo', lastAt: nowIso,
  triggerCount: 1, ticketIds: [], state: 'recent' }], total: 1,
counts: { all: 1, subscribed: 0, recent: 1, new: 1 } }
window.sessionStorage.setItem('superagent-panel/trigger-scroll', '180')
window.sessionStorage.setItem('superagent-panel/route', JSON.stringify({ route: { page: 'trigger' }, stack: [] }))
const triggerRoot = ReactDOM.createRoot(rootElement)
triggerRoot.render(React.createElement(App, { openSession: async () => {}, t }))
await sleep(900)
const triggerScroller = rootElement.querySelector('.sa-scroll')
check('trigger list restores the remembered scroll position on return',
  triggerScroller?.scrollTop === 180, String(triggerScroller?.scrollTop))
triggerRoot.unmount()

// AC-06/07: a refresh (or a pasted link) restores the eval filters, the result page and the list position; back/forward
// updates the view in place. The mock ignores the params, so assert the request and the restored controls, not the rows.
console.log('STEP eval deep link restore')
// The mock answers every decisions request from one fixture (it ignores `offset`/`limit`), so page 2 only exists when
// the fixture claims enough rows. A clean checkout has a single seeded decision, which made offset=25 genuinely out of
// range there: R2-14 correctly clamped it to the last page, and the real-state-only run hid that. Give the fixture a
// page-2-sized total for this step so the restore path is exercised in every state.
const decisionsTotalBefore = fixtures.decisions.total
fixtures.decisions.total = 100
window.history.replaceState(null, '', '/?evalView=divergence&evalQ=DDL&evalOffset=25')
window.sessionStorage.setItem('superagent-panel/eval-scroll', '180')
window.sessionStorage.setItem('superagent-panel/route', JSON.stringify({ route: { page: 'eval' }, stack: [] }))
const evalDeepRoot = ReactDOM.createRoot(rootElement)
evalDeepRoot.render(React.createElement(App, { openSession: async () => {}, t }))
await sleep(1000)
const deepQuery = [...rootElement.querySelectorAll('.sa-main .sa-filters input')]
  .find(input => input.getAttribute('placeholder') === '消息、原因或工单标题…')
const deepViewChip = [...rootElement.querySelectorAll('.sa-main .sa-filters button')]
  .find(button => (button.textContent ?? '').trim() === '模型分歧')
check('an eval deep link restores the text filter and the divergence view',
  deepQuery?.value === 'DDL' && deepViewChip?.getAttribute('aria-checked') === 'true',
  JSON.stringify({ q: deepQuery?.value, view: deepViewChip?.getAttribute('aria-checked') }))
const deepRequest = calls.filter(entry => /engine\/decisions\?/.test(entry)).at(-1) ?? ''
check('the restored eval page asks the server for the saved offset and query',
  /q=DDL/.test(deepRequest) && /offset=25/.test(deepRequest) && /view=divergence/.test(deepRequest), deepRequest)
check('the eval list restores its scroll position after a refresh',
  rootElement.querySelector('.sa-scroll')?.scrollTop === 180, String(rootElement.querySelector('.sa-scroll')?.scrollTop))
window.history.replaceState(null, '', '/?evalView=override&evalOffset=0')
window.dispatchEvent(new window.PopStateEvent('popstate'))
await sleep(700)
const overrideChip = [...rootElement.querySelectorAll('.sa-main .sa-filters button')]
  .find(button => (button.textContent ?? '').trim() === '人工改判')
check('back/forward restores the eval view in place', overrideChip?.getAttribute('aria-checked') === 'true',
  overrideChip?.getAttribute('aria-checked') ?? 'missing')
evalDeepRoot.unmount()
fixtures.decisions.total = decisionsTotalBefore
window.history.replaceState(null, '', '/')
window.sessionStorage.removeItem('superagent-panel/eval-scroll')

// R2-14: a link to page 2 that is past the end of the current result set must clamp to the last page and say so. The
// fixture below is the empty-state shape CI sees (one recorded decision), so offset=25 is out of range on every machine.
console.log('STEP eval out-of-range deep link')
const decisionsForClamp = fixtures.decisions
fixtures.decisions = { items: [], total: 1, counts: {} }
window.history.replaceState(null, '', '/?evalOffset=25')
window.sessionStorage.setItem('superagent-panel/route', JSON.stringify({ route: { page: 'eval' }, stack: [] }))
const clampRoot = ReactDOM.createRoot(rootElement)
clampRoot.render(React.createElement(App, { openSession: async () => {}, t }))
await sleep(900)
const clampText = rootElement.textContent ?? ''
const clampRequest = calls.filter(entry => /engine\/decisions\?/.test(entry)).at(-1) ?? ''
check('an out-of-range eval deep link clamps to the last page and says so (R2-14)',
  clampText.includes('已显示最后一页') && clampText.includes('共 1 条'), clampText.slice(0, 300))
check('the clamped eval page refetches from the last page instead of leaving the list empty (R2-14)',
  /offset=0/.test(clampRequest) && !/offset=25/.test(clampRequest), clampRequest)
clampRoot.unmount()

// The empty result set is not "clamped": there is no last page to go back to, so the page shows the empty state and
// keeps working (no clamp loop, no request storm). This is the CI shape too, made explicit rather than inherited.
fixtures.decisions = { items: [], total: 0, counts: {} }
const emptyRoot = ReactDOM.createRoot(rootElement)
emptyRoot.render(React.createElement(App, { openSession: async () => {}, t }))
await sleep(900)
const emptyText = rootElement.textContent ?? ''
const emptyRequests = calls.filter(entry => /engine\/decisions\?/.test(entry))
check('an empty result set with a deep-linked offset renders the empty state, not a phantom page (R2-14)',
  emptyText.includes('还没有评估记录。') && emptyRequests.at(-1) !== undefined
  && !emptyText.includes('已显示最后一页'), emptyText.slice(0, 300))
emptyRoot.unmount()
fixtures.decisions = decisionsForClamp
window.history.replaceState(null, '', '/')

// ---- pure projections: states the fixtures cannot reach -----------------------------------------------------------
console.log('STEP pure projections')
{
  // B1: `normalizeRepos` always hands the client one repository, so counting entries claimed "bind a repository" was
  // done on a fresh install. Only a repository with a local path or a remote project counts.
  const placeholder = setupStateOf({ config: { repos: [{ id: 'repo-1', repo: '', project: '' }],
    octo: { tokenConfigured: true, watchChatIds: ['chat-1'], allowAnyHuman: true }, enabled: false } })
  const bound = setupStateOf({ config: { repos: [{ id: 'repo-1', repo: '/src/app', project: 'group/app' }],
    octo: { tokenConfigured: true, watchChatIds: ['chat-1'], allowAnyHuman: true }, enabled: false } })
  check('the setup card does not tick “bind a repository” for the placeholder repo (B1)',
    placeholder.steps.find(step => step.key === 'repo')?.done === false && placeholder.done === 2
    && bound.steps.find(step => step.key === 'repo')?.done === true,
    JSON.stringify({ placeholder: placeholder.done, bound: bound.done }))

  // U-03/B8: a stopped or booting engine must never read 运行中; a start failure keeps its error state.
  const health = phase => globalHealth({ engine: { phase }, config: { enabled: phase !== 'dry-run' } })
  check('header health never calls a stopped engine 运行中 (U-03)',
    globalHealth({ engine: { phase: 'dry-run' }, config: { enabled: false } }).labelKey === 'shell.stopped'
    && globalHealth({ engine: { phase: 'idle' }, config: { enabled: false } }).labelKey === 'shell.stopped',
    JSON.stringify({ dry: globalHealth({ engine: { phase: 'dry-run' }, config: { enabled: false } }),
      idle: globalHealth({ engine: { phase: 'idle' }, config: { enabled: false } }) }))
  check('header health calls a booting engine 启动中, not 运行中 (B8)',
    health('starting').labelKey === 'shell.starting'
    && globalHealth({ engine: { phase: 'error', error: 'engine start failed: boom' },
      config: { enabled: true } }).labelKey === 'shell.error'
    && health('idle').labelKey === 'shell.running',
    JSON.stringify({ starting: health('starting'), error: globalHealth({ engine: { phase: 'error' },
      config: { enabled: true } }), idle: health('idle') }))

  // AC-SDLC-033: the quality card shows human events, goal lead time and usage coverage; missing usage is not zero.
  const qualityWithHuman = ovQualityOf(t, {
    runs: { total: 10, succeeded: 6, failed: 1, repaired: 2 },
    duration: { avgMs: 60_000 }, failureReasons: [], triggers: {}, acceptance: {},
    human: { events: { total: 5, byKind: { 'ac-confirm': 2, correction: 2, stop: 1 } },
      goals: { opened: 2, closed: 1, avgLeadMs: 3_600_000, p50LeadMs: 3_600_000 },
      rework: { repairedRuns: 2, corrections: 2, correctedGoals: 1 } },
    usage: { runs: 10, reported: 4, coverage: 40 },
  })
  check('quality card reports human events and usage coverage (AC-SDLC-033)',
    /人工事件 5/.test(qualityWithHuman.humanText) && /纠偏 2/.test(qualityWithHuman.humanText)
    && /4\/10/.test(qualityWithHuman.usageText) && /40%/.test(qualityWithHuman.usageText),
    JSON.stringify(qualityWithHuman))

  // U-07: a filter that matched nothing says so; it never claims there is no evaluation history.
  const filtered = evalEmptyState(t, () => {}, { all: 5, accept: 5 }, 'accept', 'all', () => {}, () => {}, () => {},
    true)
  const unfiltered = evalEmptyState(t, () => {}, { all: 0, accept: 0 }, 'all', 'all', () => {}, () => {}, () => {})
  check('an empty eval filter names the filter, not an empty history (U-07)',
    filtered?.props?.title === '这个筛选条件下没有记录。'
    && unfiltered?.props?.title !== '这个筛选条件下没有记录。',
    JSON.stringify({ filtered: filtered?.props?.title, unfiltered: unfiltered?.props?.title }))

  // U-02: a `#sa=…` page load opens the panel through the host's layout service. That service is optional on purpose:
  // injecting it would keep the whole plugin (sidebar icon included) from activating on a host that lacks it, so the
  // service is re-read on every retry tick instead. `selectPanel` also throws until our `main` key is registered, so
  // the open is retried while the link is still unclaimed.
  const openedPanels = []
  const layoutHost = { get: name => (name === 'layout' ? { selectPanel: id => openedPanels.push(id) } : undefined) }
  const openedDirect = openLinkedPanel(layoutHost, { route: { page: 'source' } })
  const openedWithoutHost = openLinkedPanel({}, { route: { page: 'source' } })
  const openedWithoutRoute = openLinkedPanel(layoutHost, {})
  // Product semantics, not a detail: the panel opens itself only for a page load that carried one of our `#sa=…`
  // links. With no link in the URL the module-level `LINKED_ROUTE` is null, so the retry loop must not even start —
  // otherwise a plain load would steal focus from whatever the person was reading.
  const idleRuns = openLinkedPanelWhenReady(layoutHost)
  check('a shared panel link opens the panel, and a host without a layout service keeps the plugin active (U-02)',
    pluginInject.join() === 'slots,locale' && openedDirect === true && openedWithoutHost === false
    && openedWithoutRoute === false && idleRuns === undefined && openedPanels.length === 1
    && openedPanels[0] === 'superagent',
    JSON.stringify({ inject: pluginInject, openedPanels, openedDirect, openedWithoutHost, openedWithoutRoute,
      idleRuns: idleRuns === undefined ? 'no attempt' : 'started' }))

  // The retry loop: the key is not registered yet, so the first attempts throw; it must stop as soon as the panel
  // claims the link (or the link stops being pending), and it must never keep a timer alive afterwards.
  const retryCalls = []
  let retryThrows = 2
  const retryLayout = { selectPanel: id => { retryCalls.push(id); if (retryThrows-- > 0) throw new Error('main key not registered') } }
  const stopRetry = openLinkedPanelWhenReady({ get: () => retryLayout },
    { isPending: () => true, route: { page: 'eval' }, intervalMs: 10, limit: 8 })
  await sleep(120)
  stopRetry?.()
  const retried = retryCalls.length
  await sleep(60)
  const afterDispose = retryCalls.length

  const stopCalls = []
  let pendingStop = true
  const neverLayout = { selectPanel: () => { stopCalls.push(1); throw new Error('main key not registered') } }
  const releaseStop = openLinkedPanelWhenReady({ get: () => neverLayout },
    { isPending: () => pendingStop, route: { page: 'eval' }, intervalMs: 10, limit: 20 })
  await sleep(15)
  pendingStop = false
  await sleep(80)
  const stoppedAt = stopCalls.length
  await sleep(50)
  const stoppedAfter = stopCalls.length
  releaseStop?.()

  check('opening a shared panel retries while the key is unregistered and stops once the link is claimed (U-02)',
    retried === 3 && afterDispose === retried && stoppedAt < 20 && stoppedAfter === stoppedAt,
    JSON.stringify({ retried, afterDispose, stoppedAt, stoppedAfter }))

  // Soft dependency: a host that provides `layout` only after the first tick (a slow boot) must still open the linked
  // panel — reading the service once at apply time would miss it forever.
  const latePanels = []
  const lateCalls = []
  const lateCtx = { get: name => {
    if (name !== 'layout') return undefined
    lateCalls.push(1)
    return lateCalls.length === 1 ? undefined : { selectPanel: id => latePanels.push(id) }
  } }
  const stopLate = openLinkedPanelWhenReady(lateCtx,
    { isPending: () => true, route: { page: 'eval' }, intervalMs: 10, limit: 8 })
  await sleep(80)
  stopLate?.()
  check('a layout service that appears late still opens the shared panel (U-02)',
    latePanels.length === 1 && latePanels[0] === 'superagent' && lateCalls.length >= 2,
    JSON.stringify({ lateCalls: lateCalls.length, latePanels }))

  // U-11: host enums reach the panel as identifiers. Every skip code and every known failure gets Chinese wording, and
  // an unrecognised English message leads with a Chinese conclusion instead of dumping its raw text in the row.
  const reasonSamples = {
    botSender: signalReasonText(t, { skipReason: 'bot-sender' }),
    modelSkip: signalReasonText(t, { skipReason: 'modelSkip' }),
    unknown: signalReasonText(t, { skipReason: 'no-such-code' }),
    risk: signalReasonText(t, { skipReason: 'highRisk', skipTopic: '发版/合并' })
  }
  check('raw signal rows phrase host skip codes in Chinese (U-11)',
    reasonSamples.botSender === '发送者是机器人' && reasonSamples.modelSkip === '模型判断这不是本仓库的任务'
      && reasonSamples.unknown === '未识别原因（技术标识：no-such-code）'
      && reasonSamples.risk === '命中高风险主题：发版/合并',
    JSON.stringify(reasonSamples))
  const unknownFailure = failureLabel(t, 'TypeError: something exploded deep inside')
  check('an unknown error leads with a Chinese conclusion (U-11)',
    unknownFailure.startsWith('其他原因'), JSON.stringify({ unknownFailure }))

  // U-09: the run trigger is a state, not a button, and every value the host emits has a Chinese label.
  const triggerLabels = ['manual', 'auto', 'retry', 'resume'].map(trigger => runTriggerLabel(t, { trigger }))
  check('every run trigger maps to a Chinese label, and resume reads as a state (U-09)',
    triggerLabels.join('/') === '手动/自动/重试/恢复触发', JSON.stringify(triggerLabels))

  // U-10: the remote address is named after the host (a GitHub repository is not a "GitLab 地址"), and a repository
  // without a token says what still works instead of implying it is broken.
  // The rows moved to the Settings → Repositories card when the Source page stopped repeating configuration.
  const managedRows=repoFactRows(t,{bots:['stale-worker'],workflow:{execution:{profiles:{default:{backend:'claude'}}}}})
  check('profile repositories show their actual default backend and hide legacy assignments',
    managedRows.some(row=>row[0]==='实例默认后端' && row[1]==='claude') && !managedRows.some(row=>row[1]==='stale-worker'))
  const githubRows = repoFactRows(t,
    { baseUrl: 'https://github.com/org/app', project: 'org/app', repo: '/src/app', tokenConfigured: false })
  const gitlabRows = repoFactRows(t,
    { baseUrl: 'https://gitlab.example.com', project: 'grp/app', repo: '/src/app', tokenConfigured: true })
  const rowLabelOf = (rows, label) => rows.some(row => row[0] === label)
  check('the remote address is named after its host and a token-less repository says what still works (U-10)',
    rowLabelOf(githubRows, 'GitHub 地址') && rowLabelOf(gitlabRows, 'GitLab 地址')
      && !rowLabelOf(githubRows, 'GitLab 地址')
      // R2-05: the project row follows the same host, so one card never pairs "GitLab 项目" with "GitHub 地址".
      && rowLabelOf(githubRows, 'GitHub 项目') && rowLabelOf(gitlabRows, 'GitLab 项目'),
    JSON.stringify({ github: githubRows.map(row => row[0]), gitlab: gitlabRows.map(row => row[0]) }))

  // R2-05: one helper decides the host name every card reads, so no surface can disagree with the URL beside it.
  check('repository wording follows the hosting provider (R2-05)',
    hostOfUrl('https://github.com/org/app') === 'github' && hostName('github') === 'GitHub'
      && hostOfUrl('https://gitlab.example.com/grp/app') === 'gitlab' && hostName('gitlab') === 'GitLab',
    JSON.stringify({ github: hostName(hostOfUrl('https://github.com/a')),
      gitlab: hostName(hostOfUrl('https://gitlab.b')) }))

  // R2-01/R2-08/R2-15: a shared link wins on a cold open, and a tab whose URL was pruned on the way out restores the
  // slice it remembers instead of snapping back to page one.
  const restoreHref = window.location.href
  const readSourceQuery = params => ({ offset: Number(params.get('srcOffset') ?? 0) || 0,
    q: params.get('srcQ') ?? '' })
  try {
    window.history.replaceState(null, '', '/?srcOffset=40&srcQ=needle#sa=%7B%22page%22%3A%22source%22%7D')
    const fromUrl = initialPageQuery('source', readSourceQuery, { offset: 0, q: '' })
    rememberPageState('source', { offset: 20, q: 'remembered' })
    window.history.replaceState(null, '', '/#sa=%7B%22page%22%3A%22source%22%7D')
    const fromStore = initialPageQuery('source', readSourceQuery, { offset: 0, q: '' })
    check('a shared link keeps its filter, and a pruned tab restores the slice it remembered (R2-01/R2-08/R2-15)',
      fromUrl.offset === 40 && fromUrl.q === 'needle'
        && fromStore.offset === 20 && fromStore.q === 'remembered',
      JSON.stringify({ fromUrl, fromStore }))
  } finally {
    window.history.replaceState(null, '', restoreHref)
    try { window.sessionStorage.removeItem('superagent-panel/page-state') } catch { /* ignore */ }
  }

  // R2-02: the eval page renders the same reason codes the source page does; every model verdict has words of its own.
  const modelReasons = ['modelSkip', 'modelRisk', 'modelUncertain', 'highRisk'].map(code => reasonLabel(t, { code }))
  // A decision that records the topic says which one hit; one recorded before the rule named topics keeps the list.
  const riskTopic = reasonLabel(t, { code: 'highRisk', values: { topic: '发版/合并' } })
  check('model verdicts and filter reasons read as Chinese on every page (R2-02)',
    modelReasons[0] === '模型判断这不是本仓库的任务' && modelReasons[1] === '模型判断属于高风险'
      && modelReasons[2] === '模型不确定，留给人工' && modelReasons[3].startsWith('命中高风险主题')
      && riskTopic === '命中高风险主题：发版/合并',
    JSON.stringify({ modelReasons, riskTopic }))

  // R2-03: four numbers need four labelled buckets; the old label named three.
  check('the judge counter labels all four numbers (R2-03)',
    t('st.judgeCalls') === '模型调用（总计 / 成功 / 失败 / 跳过）', t('st.judgeCalls'))

  // R2-06: "no thread matched this filter" is not "no source configured", and it offers a way out of the filter.
  check('an empty thread filter names the filter and offers to clear it (R2-06)',
    t('trg.noneInFilter').includes('没有符合当前筛选') && t('trg.clearFilter') === '清除筛选',
    JSON.stringify({ none: t('trg.noneInFilter'), clear: t('trg.clearFilter') }))

  // R2-07: a zero-failure window is a statement, not a link into an unfiltered list of older failures.
  check('the 24h failure counter has a non-clickable zero state (R2-07)',
    t('ex.runs24hNone') === '24 小时没有运行失败', t('ex.runs24hNone'))

  // R2-11: the banner says how much is left instead of presenting a frozen 3/4 fraction.
  check('the setup banner says how many steps are left (R2-11)',
    t('setup.banner', { remaining: 1 }) === '还有 1 项待配置', t('setup.banner', { remaining: 1 }))
  // R2-11's real surface is AutomationBar (the banner is hidden while automation is on): assert the rendered line,
  // not only the dictionary, so a fix aimed at the wrong component fails here.
  const barHost = document.createElement('div')
  document.body.appendChild(barHost)
  const barRoot = ReactDOM.createRoot(barHost)
  const renderBar = progress => barRoot.render(React.createElement(Panel.Provider,
    { value: { t, call: async () => ({}), navigate() {}, notify() {} } },
    React.createElement(AutomationBar, { paused: false, engineEnabled: false, executorEnabled: false,
      onStart() {}, onCheck() {}, progress })))
  renderBar({ done: 3, total: 4 })
  await sleep(80)
  const barText = barHost.textContent ?? ''
  check('AutomationBar prints the setup progress as a countdown, not a fraction (R2-11)',
    /还有 1 项待配置/.test(barText) && !/3\/4|配置 3/.test(barText), barText.slice(0, 160))
  renderBar({ done: 4, total: 4 })
  await sleep(80)
  check('AutomationBar drops the setup line once every step is done (R2-11)',
    !/项待配置/.test(barHost.textContent ?? ''), (barHost.textContent ?? '').slice(0, 160))
  barRoot.unmount()
  barHost.remove()

  // P3: notify(text, 'error') used to drop the second argument, so a failed save and a saved save looked identical.
  const toastHost = document.createElement('div')
  document.body.appendChild(toastHost)
  const toastRoot = ReactDOM.createRoot(toastHost)
  const Notifier = ({ tone }) => {
    const { notify } = usePanel()
    React.useEffect(() => { notify('保存失败：服务不可用', tone) }, [tone])
    return null
  }
  toastRoot.render(React.createElement(PanelProvider,
    { t, call: async () => ({}), navigate() {}, back() {}, openSession: async () => {} },
    React.createElement(Notifier, { tone: 'error' })))
  await sleep(120)
  const failedToast = toastHost.querySelector('.sa-toast')
  check('a failed action is announced as an alert, not as a status line (P3)',
    /sa-toast sa-proto toast is-open error sa-toast-error/.test(failedToast?.className ?? '')
      && failedToast?.classList.contains('sa-proto') && failedToast?.getAttribute('role') === 'alert',
    `${failedToast?.className} role=${failedToast?.getAttribute('role')}`)
  toastRoot.unmount()
  toastHost.remove()
  check('the toast uses one paired high-contrast token rule instead of a dark-on-dark override (AC-FIX-LAYOUT-06)',
    /\.sa-toast\s*\{[^}]*background:\s*var\(--dsw-alias-toast-bg,\s*var\(--dsw-alias-label-primary\)\)[^}]*color:\s*var\(--dsw-alias-toast-label,\s*var\(--dsw-alias-bg-base\)\)/.test(PANEL_CSS)
      && !/\.sa-toast-error\s*\{/.test(PANEL_CSS)
      && !/\.sa-proto\.sa-proto\s+\.toast\.is-open[^{]*\{[^}]*color:\s*var\(--dsw-alias-bg-base\)/.test(PANEL_CSS)
      && !/干跑|可接单/.test(t('toast.pollDone', { accepted: 2, ignored: 1 }) ?? ''),
    t('toast.pollDone', { accepted: 2, ignored: 1 }))

  // AC-FIX-LAYOUT-03: one focus ring on the wrapper; the inner input/select reset border, outline and shadow.
  check('inputs and selects let the wrapper draw the only focus ring (AC-FIX-LAYOUT-03)',
    /\.sa-input:focus-within\s*\{[^}]*outline:\s*var\(--sa-focus\)/.test(PANEL_CSS)
      && /\.sa-input input\s*\{[^}]*border:\s*0;[^}]*outline:\s*0;[^}]*box-shadow:\s*none/.test(PANEL_CSS)
      && /\.sa-input input:hover,\s*\.sa-input input:focus\s*\{[^}]*outline:\s*0;[^}]*box-shadow:\s*none/.test(PANEL_CSS)
      && /\.sa-select:focus-visible\s*\{[^}]*outline:\s*var\(--sa-focus\)/.test(PANEL_CSS)
      && !/\.sa-proto\s+\.(text-input|select-input)[^{]*\{[^}]*outline:/.test(PROTOTYPE_CSS)
      && !/\.sa-proto\s+\.(text-input|select-input)\b/.test(PROTOTYPE_CSS),
    PANEL_CSS.match(/\.sa-input input\s*\{[^}]*\}/)?.[0] ?? 'no input rule')

  // AC-FIX-LAYOUT-04: the drawer body scrolls from its top edge so the sticky nav pins flush; the 16px breathing room
  // sits on the first content node instead of in the scroller.
  check('the ticket drawer pins its nav without a top gap (AC-FIX-LAYOUT-04)',
    /\.sa-detail-nav\s*\{[^}]*position:\s*sticky;\s*top:\s*0;/.test(PANEL_CSS)
      && /\.sa-ck-drawer-body\s*\{[^}]*padding:\s*0\s+var\(--sa-sp-24\)\s+var\(--sa-sp-32\)/.test(PANEL_CSS)
      && /\.sa-ck-drawer-body\s*>\s*:first-child\s*\{[^}]*margin-top:\s*var\(--sa-sp-16\)/.test(PANEL_CSS)
      && /\.sa-ck-drawer-body\s+\.sa-section\s*\{[^}]*scroll-margin-top:\s*0/.test(PANEL_CSS),
    PANEL_CSS.match(/\.sa-ck-drawer-body\s*\{[^}]*\}/)?.[0] ?? 'no drawer body rule')

  // R2-12: credentials are 令牌/未配置, chats are 群 ID — one vocabulary across settings, sources and tickets.
  check('credentials and chats use one vocabulary (R2-12)',
    t('st.octoToken') === 'Octo 令牌' && t('st.tokenMissing') === '令牌未配置'
      && !String(t('st.bindingsHint') ?? '').includes('chatId')
      && !String(t('st.chatIdPlaceholder') ?? '').includes('chatId'),
    JSON.stringify({ octo: t('st.octoToken'), missing: t('st.tokenMissing'),
      hint: t('st.bindingsHint'), placeholder: t('st.chatIdPlaceholder') }))

  // R2-10: a queued Ticket has not run yet, so the publish entry is withheld until the server would accept it.
  check('the publish entry waits for a publishable Ticket status (R2-10)',
    publishableStatusOf({ status: 'ready' }) && publishableStatusOf({ status: 'failed' })
      && publishableStatusOf({ status: 'pushed' }) && !publishableStatusOf({ status: 'queued' })
      // A delivery that failed after the push is exactly what a person has to publish again.
      && publishableStatusOf({ status: 'ci-failed' }) && publishableStatusOf({ status: 'deploy-failed' })
      && publishableStatusOf({ status: 'closed' })
      && !publishableStatusOf({ status: 'ci-pending' }) && !publishableStatusOf({}),
    JSON.stringify(['ready', 'failed', 'pushed', 'ci-failed', 'deploy-failed', 'closed', 'queued', 'ci-pending',
      undefined].map(status => [status ?? 'none', publishableStatusOf({ status })])))

  const historicalFailure = ticketStatus({ status: 'failed', historyOnly: true })
  check('closed goal failures remain historical without a retry prompt',
    historicalFailure.group === 'done' && !historicalFailure.needsHuman && historicalFailure.primary === 'none'
      && ticketStatus({ status: 'failed' }).group === 'failed', JSON.stringify(historicalFailure))

  // A failed delivery's row offers re-delivery: publish (gates, commit, push, fresh MR) is the whole recovery, so the
  // row must not send the operator to a diagnosis page with no way out.
  check('a failed delivery re-delivers from the row (redeliver -> publish)',
    primaryActionOf({ status: 'deploy-failed', links: {} }, ticketStatus({ status: 'deploy-failed' }))?.kind === 'publish'
      && primaryActionOf({ status: 'ci-failed', links: {} }, ticketStatus({ status: 'ci-failed' }))?.kind === 'publish',
    JSON.stringify(['deploy-failed', 'ci-failed'].map(status =>
      [status, primaryActionOf({ status, links: {} }, ticketStatus({ status }))?.labelKey])))

  // R2-14: an offset past the end is a page problem, not an empty filter; the helper keeps the last real page.
  check('an out-of-range eval offset clamps to the last page (R2-14)',
    clampEvalOffset(1000, 30) === 25 && clampEvalOffset(30, 30) === 25 && clampEvalOffset(50, 30) === 25
      && clampEvalOffset(25, 30) === undefined && clampEvalOffset(0, 30) === undefined
      && clampEvalOffset(0, 0) === undefined,
    JSON.stringify({ far: clampEvalOffset(1000, 30), edge: clampEvalOffset(30, 30),
      valid: clampEvalOffset(25, 30), empty: clampEvalOffset(0, 0) }))

  // D2-09: the dismissal entry is no longer limited to `failed` — a dry run, a real run with push disabled, a queued
  // stub and a question nobody will answer all reach the same cleanup path.
  check('dismissal covers finished-but-undelivered Tickets, not only failures (D2-09)',
    ['failed', 'ci-failed', 'deploy-failed', 'queued', 'ready', 'awaiting-answer'].every(status => ticketDismissable({ status }))
      && ['deployed', 'merged', 'dismissed', 'closed', 'ci-pending'].every(status => !ticketDismissable({ status })),
    JSON.stringify([...['failed', 'ready', 'awaiting-answer', 'deployed', 'ci-pending']].map(status => [status, ticketDismissable({ status })])))

  // R2-04: a history row explains what changed. Old and new values, booleans spelled out, long values folded behind
  // an explicit "show full value" control instead of being dumped into the row.
  const historyHost = document.createElement('div')
  document.body.appendChild(historyHost)
  const historyRoot = ReactDOM.createRoot(historyHost)
  const historyEntry = { id: 'hist_1', at: new Date().toISOString(), label: 'settings: executor',
    changes: [{ key: 'executor.timeoutMs', before: '600000', after: '900000' },
      { key: 'executor.autoRun', before: 'false', after: 'true' }], changesTruncated: false }
  const renderHistory = open => historyRoot.render(React.createElement(Panel.Provider,
    { value: { t, call: async () => ({}), navigate() {}, notify() {} } },
    React.createElement(HistoryChanges, { t, entry: historyEntry, open, onToggle() {} })))
  renderHistory(false)
  await sleep(80)
  const historyClosed = historyHost.textContent ?? ''
  renderHistory(true)
  await sleep(80)
  const historyOpen = historyHost.textContent ?? ''
  check('history rows offer the changed fields as a toggle (R2-04)',
    /查看改动（2）/.test(historyClosed) && !/900000/.test(historyClosed), historyClosed.slice(0, 120))
  check('history rows spell out the old and new value, booleans included (R2-04)',
    /600000/.test(historyOpen) && /900000/.test(historyOpen) && /开/.test(historyOpen) && /关/.test(historyOpen)
      && historyOpen.indexOf('600000') < historyOpen.indexOf('900000'),
    historyOpen.slice(0, 200))
  const longEntry = { id: 'hist_2', at: new Date().toISOString(), label: 'settings: executor.workerCommand',
    changes: [{ key: 'executor.workerCommand', before: '', after: `node ${'x'.repeat(160)}` }], changesTruncated: false }
  historyRoot.render(React.createElement(Panel.Provider,
    { value: { t, call: async () => ({}), navigate() {}, notify() {} } },
    React.createElement(HistoryChanges, { t, entry: longEntry, open: true, onToggle() {} })))
  await sleep(80)
  const longButton = [...historyHost.querySelectorAll('button')].find(node => (node.textContent ?? '').trim() === '展开全文')
  check('a long history value is truncated with a way to expand it (R2-04)',
    Boolean(longButton) && !/x{100}/.test(historyHost.textContent ?? ''), historyHost.textContent?.slice(0, 120) ?? 'no row')
  longButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  check('expanding a long history value shows it whole (R2-04)',
    /x{100}/.test(historyHost.textContent ?? ''), String((historyHost.textContent ?? '').length))
  // AC-CONFIG-PREVIEW-02: saved history renders the recorded effective values and pre-save preview; legacy entries
  // without preview/effective degrade gently instead of throwing.
  const previewEntry = { id: 'hist_3', at: new Date().toISOString(), schemaVersion: 2, label: 'settings: executor.maxConcurrent',
    changes: [{ key: 'executor.maxConcurrent', before: '2', after: '4' }], changesTruncated: false,
    preview: [{ key: 'budget', textKey: 'st.impactBudget', values: { target: 'executor', from: 2, to: 4, running: 2 } }],
    effective: { 'executor.maxConcurrent': 4 } }
  historyRoot.render(React.createElement(Panel.Provider,
    { value: { t, call: async () => ({}), navigate() {}, notify() {} } },
    React.createElement(HistoryChanges, { t, entry: previewEntry, open: true, onToggle() {} })))
  await sleep(80)
  const historyPreviewText = historyHost.textContent ?? ''
  check('saved history shows effective values and the shared preview list (AC-CONFIG-PREVIEW-02)',
    historyPreviewText.includes('生效值') && historyPreviewText.includes('executor.maxConcurrent')
      && historyPreviewText.includes('保存前影响预览') && historyPreviewText.includes('2 → 4'),
    historyPreviewText.slice(0, 300))
  const legacyEntry = { id: 'hist_4', at: new Date().toISOString(), label: 'settings: pollSeconds',
    changes: [{ key: 'pollSeconds', before: '10', after: '30' }], changesTruncated: false }
  historyRoot.render(React.createElement(Panel.Provider,
    { value: { t, call: async () => ({}), navigate() {}, notify() {} } },
    React.createElement(HistoryChanges, { t, entry: legacyEntry, open: true, onToggle() {} })))
  await sleep(80)
  const legacyText = historyHost.textContent ?? ''
  check('legacy history snapshots degrade without error (AC-CONFIG-PREVIEW-02)',
    legacyText.includes('旧快照未记录生效值与影响预览') && legacyText.includes('30'),
    legacyText.slice(0, 300))
  historyRoot.unmount()
  historyHost.remove()

  // N2-04: metric failure causes are stop reasons/codes; the brief must read them as causes, and an unknown code must
  // be named as a technical id rather than passed off as a sentence.
  check('failure causes read in Chinese, including stop reasons (N2-04)',
    failureReasonTextOf(t, 'stopped') === '人工终止' && failureReasonTextOf(t, 'worker_lost') === 'worker 失联',
    JSON.stringify([failureReasonTextOf(t, 'stopped'), failureReasonTextOf(t, 'worker_lost')]))
  check('an unknown failure code is labelled as a technical id (N2-04)',
    failureReasonTextOf(t, 'mystery_code') === '技术标识：mystery_code', failureReasonTextOf(t, 'mystery_code'))


  // N2-06: a cold open of Settings has no data on the first frame (the panel is still fetching status while the page
  // mounts). R2-04's per-entry Hook used to sit after the skeleton return, so the second frame changed the Hook count
  // and React threw #310 — invisible to the checks above, which mount the app with data already loaded. Mount the real
  // page through both frames and fail on any render error.
  class ColdBoundary extends React.Component {
    constructor(props) { super(props); this.state = { error: null } }
    static getDerivedStateFromError(error) { return { error } }
    render() { return this.state.error ? React.createElement('div', { className: 'sa-cold-failed' }) : this.props.children }
  }
  const coldHost = document.createElement('div')
  document.body.appendChild(coldHost)
  const coldRoot = ReactDOM.createRoot(coldHost)
  const coldBoundary = React.createRef()
  const coldActions = new Proxy({}, { get: () => async () => ({}) })
  const coldPanel = { t, call: async () => ({}), navigate() {}, notify() {}, back() {}, openSession() {},
    backLabel: '', route: { page: 'settings' } }
  const renderCold = stateValue => coldRoot.render(
    React.createElement(ColdBoundary, { ref: coldBoundary },
      React.createElement(Panel.Provider, { value: coldPanel },
        React.createElement(PanelState.Provider, { value: stateValue },
          React.createElement(LiveSettingsPage, { route: { page: 'settings', group: 'source' } })))))
  const coldError = () => coldBoundary.current?.state?.error ?? null
  renderCold({ data: undefined, error: undefined, reload: async () => {}, actions: coldActions })
  await sleep(120)
  check('cold-open Settings renders its first frame without a Hook error (N2-06)',
    !coldError() && Boolean(coldHost.querySelector('.sa-skeleton')), String(coldError()?.message ?? coldHost.textContent?.slice(0, 80)))
  renderCold({ data: fixtures.status, error: undefined, reload: async () => {}, actions: coldActions })
  await sleep(160)
  check('cold-open Settings keeps rendering once data arrives (N2-06)',
    !coldError() && !coldHost.querySelector('.sa-skeleton') && /设置|来源|执行器/.test(coldHost.textContent ?? ''),
    String(coldError()?.message ?? coldHost.textContent?.slice(0, 160)))
  coldRoot.unmount()
  coldHost.remove()

  // AC-CONFIG-PREVIEW-01/02: the repository editor's high-risk confirmation shows the same impact list as the shared
  // preview, the change-history dialog previews a restore before it writes anything, and preview errors are alerts.
  {
    const uiConfig = {
      executor: { maxConcurrent: 2, routing: { defaultBackend: 'dsh' }, workers: { dsh: { enabled: true } } },
      repos: [{
        id: 'ebs', name: 'EBS', repo: '/tmp/ebs', baseBranch: 'develop', verifyMode: 'manual', acceptance: 'merged',
        gates: [], gitlab: { baseUrl: 'https://gitlab.example', project: 'g/ebs', targetBranch: 'develop' },
        workflow: { execution: { profiles: { default: { backend: 'claude' } }, bindings: {},
          assistance: { mode: 'on-demand', approval: 'manual', timeoutMinutes: 60,
            roles: ['role-builtin-investigator', 'role-builtin-reviewer'] } }, coordination: { enabled: false }, nodeRoles: {}, stageRoles: {} },
      }],
    }
    const uiData = { ...fixtures.status, config: uiConfig, repos: uiConfig.repos,
      load: { ...(fixtures.status.load ?? {}), running: 2, activeRuns: 3 } }
    const uiHost = document.createElement('div')
    document.body.appendChild(uiHost)
    const uiRoot = ReactDOM.createRoot(uiHost)
    const uiCalls = []
    const historyEntry = { id: 'hist_ui_1', at: new Date().toISOString(), schemaVersion: 2,
      label: 'settings: executor.maxConcurrent', changes: [{ key: 'executor.maxConcurrent', before: '4', after: '2' }],
      changesTruncated: false, preview: [], effective: { 'executor.maxConcurrent': 2 } }
    const errorEntry = { id: 'hist_ui_err', at: new Date().toISOString(), schemaVersion: 2,
      label: 'settings: executor.workerCommand', changes: [{ key: 'executor.workerCommand', before: 'a', after: 'b' }],
      changesTruncated: false, preview: [], effective: {} }
    const restoreRow = { key: 'budget', kind: 'budget', textKey: 'st.impactBudget', effectiveScope: 'new-runs',
      historySnapshot: true, values: { target: 'executor', from: 4, to: 2, running: 3 } }
    const uiActions = new Proxy({
      settingsHistory: async () => { uiCalls.push('history'); return { entries: [historyEntry, errorEntry] } },
      previewRestoreSettings: async id => {
        uiCalls.push(`preview:${id}`)
        if (id === 'hist_ui_err') throw new Error('restore preview failed: disk busy')
        return { preview: { id, at: historyEntry.at, label: historyEntry.label,
          effective: { 'executor.maxConcurrent': 2 }, preview: [restoreRow] } }
      },
      restoreSettings: async id => { uiCalls.push(`restore:${id}`); return { id, preview: [restoreRow] } },
    }, { get: (target, key) => (key in target ? target[key] : async () => ({})) })
    const uiPanel = { ...coldPanel, route: { page: 'settings', group: 'repos' } }
    const renderUi = (data, actions) => uiRoot.render(
      React.createElement(Panel.Provider, { value: uiPanel },
        React.createElement(PanelState.Provider, { value: { data, error: undefined,
          reload: async () => { uiCalls.push('reload') }, actions } },
          React.createElement(LiveSettingsPage, { route: { page: 'settings', group: 'repos' } }))))
    const clickUi = node => node?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    const buttonIn = (host, matcher) => [...host.querySelectorAll('button')]
      .find(button => matcher((button.textContent ?? '').trim()))

    renderUi(uiData, uiActions)
    await sleep(260)
    const editRepo = buttonIn(uiHost.querySelector('.sa-main') ?? uiHost, text => text === '编辑')
    clickUi(editRepo)
    await sleep(160)
    const modal = uiHost.querySelector('.sa-repo-modal')
    check('repository editor shows on-demand assistance and manual approval in the execution profile',
      ['协助等级', 'L2 允许按需协同', 'L2 计划与结论审批', '逐次确认'].every(x => modal?.textContent.includes(x)),
      modal?.textContent?.slice(0, 600))
    const rolesInput = modal?.querySelector('textarea[aria-label="nodeRoles JSON"]')
    check('repository editor renders the nodeRoles field for role routing (AC-CONFIG-PREVIEW-01)',
      Boolean(modal) && Boolean(rolesInput), modal?.textContent?.slice(0, 120) ?? 'no modal')
    if (rolesInput) {
      const propsKey = Object.keys(rolesInput).find(key => key.startsWith('__reactProps'))
      rolesInput[propsKey].onChange({ target: { value: '{"implement":"oracle-dev"}' } })
    }
    await sleep(120)
    const repoPatch = { 'repos.ebs.workflow.nodeRoles': { implement: 'oracle-dev' } }
    const expectedRepoRows = impactPreviewOf(uiConfig, applySettingsPatch(uiConfig, repoPatch), { running: 3 })
    const expectedRepoText = impactLineText(t, expectedRepoRows[0])
    const repoRisk = uiHost.querySelector('.sa-repo-modal .sa-risk')
    const repoRiskImpact = repoRisk?.querySelector('.sa-impact-list')
    check('repository editor high-risk block shows the same impact list as the preview (AC-CONFIG-PREVIEW-01)',
      Boolean(repoRisk) && Boolean(repoRiskImpact) && (repoRisk.textContent ?? '').includes(expectedRepoText)
        && expectedRepoRows[0].key === 'roles:ebs:nodeRoles' && expectedRepoRows[0].values.running === 3,
      repoRisk?.textContent?.slice(0, 260) ?? 'no risk block')
    clickUi(buttonIn(modal ?? uiHost, text => text === '取消'))
    await sleep(100)

    renderUi(uiData, uiActions)
    await sleep(200)
    const historyButton = buttonIn(uiHost, text => text === '变更历史')
    clickUi(historyButton)
    await sleep(160)
    const historyModal = uiHost.querySelector('.sa-history-modal')
    const historyRows = [...(historyModal?.querySelectorAll('.sa-history-row') ?? [])]
    const previewButtonOf = row => buttonIn(row, text => text === '恢复' || text === 'Restore')
    const rowOne = historyRows.find(row => (row.textContent ?? '').includes('executor.maxConcurrent'))
    const rowOneButton = previewButtonOf(rowOne)
    check('history rows open a restore preview before restoring (AC-CONFIG-PREVIEW-02)',
      Boolean(historyModal) && Boolean(rowOneButton) && rowOneButton.getAttribute('aria-expanded') === 'false'
        && !uiHost.querySelector('.sa-history-restore-preview'),
      historyModal?.textContent?.slice(0, 180) ?? 'no history modal')
    clickUi(rowOneButton)
    await sleep(160)
    const restoreBlock = uiHost.querySelector('.sa-history-restore-preview')
    const expectedRestoreText = impactLineText(t, restoreRow)
    const previewCallsBeforeRestore = uiCalls.filter(call => call === 'preview:hist_ui_1').length
    check('restore preview calls the read-only preview action and shows the shared impact rows (AC-CONFIG-PREVIEW-02)',
      previewCallsBeforeRestore === 1 && !uiCalls.some(call => call.startsWith('restore:'))
        && Boolean(restoreBlock) && (restoreBlock.textContent ?? '').includes(expectedRestoreText)
        && previewButtonOf(rowOne)?.getAttribute('aria-expanded') === 'true'
        && Boolean(buttonIn(restoreBlock, text => text === '恢复并先备份')),
      `${restoreBlock?.textContent?.slice(0, 220) ?? 'no preview block'} · ${JSON.stringify(uiCalls)}`)
    clickUi(buttonIn(restoreBlock, text => text === '取消'))
    await sleep(100)
    check('cancelling the restore preview writes nothing (AC-CONFIG-PREVIEW-02)',
      !uiHost.querySelector('.sa-history-restore-preview') && !uiCalls.some(call => call.startsWith('restore:')),
      JSON.stringify(uiCalls))
    clickUi(previewButtonOf(rowOne))
    await sleep(140)
    const confirmRestore = buttonIn(uiHost.querySelector('.sa-history-restore-preview'), text => text === '恢复并先备份')
    clickUi(confirmRestore)
    await sleep(180)
    check('confirming the preview performs the restore and reloads the settings (AC-CONFIG-PREVIEW-02)',
      uiCalls.includes('restore:hist_ui_1') && uiCalls.includes('reload')
        && !uiHost.querySelector('.sa-history-modal'),
      JSON.stringify(uiCalls))
    clickUi(buttonIn(uiHost.querySelector('.sa-main') ?? uiHost, text => text === '变更历史'))
    await sleep(160)
    const errorRow = [...uiHost.querySelectorAll('.sa-history-row')]
      .find(row => (row.textContent ?? '').includes('workerCommand'))
    clickUi(previewButtonOf(errorRow))
    await sleep(140)
    const restoreError = uiHost.querySelector('.sa-history-restore-preview [role="alert"]')
    check('restore preview failures are shown as alerts and cannot be confirmed (AC-CONFIG-PREVIEW-02)',
      Boolean(restoreError) && (restoreError.textContent ?? '').includes('disk busy')
        && !buttonIn(uiHost.querySelector('.sa-history-restore-preview'), text => text === '恢复并先备份'),
      restoreError?.textContent ?? 'no alert')
    uiRoot.unmount()
    uiHost.remove()
  }

  // §13.2/AC-B1: the Bot page keeps the two built-ins on top as read-only rows, shows every backend's *dispatch*
  // availability — available / unverified / checking / missing, each with its reason and CLI path, never a capability
  // matrix — and one bot's recent performance. Saving sends the v3 fields only; the host's error code is shown in
  // place, next to the sentence, never swallowed.
  {
    const BOT_KEYS = ['id', 'name', 'description', 'whenToUse', 'backend', 'deliverable', 'model', 'preset', 'skills', 'prompt', 'budget']
    const BUILTIN_IDS = ['generalist', 'reviewer']
    const bot = (id, name, extra = {}) => ({ id, name, description: '', whenToUse: '通用改动', backend: 'dsh', ...extra })
    const stored = [
      bot('generalist', '通用', { description: '默认 Bot，覆盖面最广', whenToUse: '没有更合适的 Bot 时兜底' }),
      bot('reviewer', '审阅者', { description: '只看不改', whenToUse: '只需要评审结论的工单' }),
      bot('mine', '我的 Bot', {
        description: '只做最小改动', whenToUse: '小修小补的验收流程改动', backend: 'claude',
        preset: 'default', model: { provider: 'anthropic', model: 'claude-sonnet' },
        skills: { prefer: ['ponytail'], policy: 'prompt' }, prompt: { role: '只做最小改动' },
        budget: { timeoutMs: 600000, maxIdleMs: 300000, maxRepairs: 2 },
      }),
    ]
    // No backend CLI exists in CI, so availability is injected the way the host reports it rather than probed: dsh is
    // ready, claude has no smoke evidence, codex has no CLI at all. `checking` gets its own remount below — that is
    // the state right after a CLI upgrade, when an old smoke row no longer proves anything.
    const backendsOf = dshState => ({
      dsh: { state: dshState, reason: dshState === 'available' ? '预设解析成功' : '版本变了，复核期间不派单',
        ...(dshState === 'available' ? { verifiedAt: nowIso } : {}) },
      claude: { state: 'unverified', reason: '没有冒烟证据', cliPath: '/usr/local/bin/claude' },
      codex: { state: 'missing', reason: 'CLI 不在', cliPath: '/opt/codex' },
    })
    const store = dshState => ({ file: join(stateDir, 'worker-bots.json'), exists: true, builtin: false, version: 3,
      bots: stored, backends: backendsOf(dshState), enabledBackends: ['dsh'] })
    // 最近表现 comes from the runs each id actually executed; a Bot with no runs must say so instead of showing zeros.
    const stats = {
      bots: { mine: { runs: 4, passed: 3, passRate: 0.75, avgRepairs: 0.5, gatePassRate: 1, medianMs: 65000,
        lastAt: nowIso } },
      pending: [
        { id: 'adhoc:9f2c', count: 3, name: '临时冒烟', description: '1.4 时代现拉的冒烟 Bot',
          whenToUse: '跑冒烟测试', backend: 'dsh', role: '只跑冒烟，不改代码' },
        { id: 'adhoc:1a2b', count: 4, name: '临时对账', description: '对账脚本 Bot',
          whenToUse: '对账', backend: 'dsh', role: '只对账' },
        { id: 'adhoc:7c7c', count: 5, name: '临时补数', description: '补数 Bot',
          whenToUse: '补数', backend: 'dsh', role: '只补数' },
      ],
      generatedAt: nowIso,
    }
    // 谁会把活派给它 reads live.json (repos[].bot and executor.bot), not the bot itself: a Bot never declares its own
    // claimants, which is why the detail pane is the only place that answer can come from.
    const config = { executor: { bot: 'generalist' },
      repos: [{ id: primaryRepoId, bot: 'mine' }, { id: 'repo-other', bot: 'generalist' }] }
    // §5.4: the advanced editor offers what the host says it can run — named presets, provider → model rows, and the
    // discovered skills. The stub mirrors a real DSH catalogue; the CLI backends expose nothing, which is the point.
    const catalog = {
      dsh: {
        presets: ['standard', 'minimal'],
        providers: [
          { provider: 'deepseek', name: 'DeepSeek', models: [
            { id: 'deepseek-v4', name: 'DeepSeek V4' }, { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }] },
          { provider: 'zai', name: 'Z.ai', models: [{ id: 'glm-4.7', name: 'GLM-4.7' }] },
        ],
        skills: [{ name: 'ponytail', description: '最简解法' }, { name: 'review', description: '评审' }],
      },
      // The CLIs answer from their own configuration files: models and skills are lists too, never free text.
      claude: { path: '/usr/local/bin/claude', models: [
        { id: 'claude-sonnet-4-5', name: 'claude-sonnet-4-5' }, { id: 'deepseek-flash[1m]', name: 'deepseek-flash[1m]' }],
      skills: [{ name: 'review', description: '评审' }] },
      codex: { path: '/opt/homebrew/bin/codex', models: [{ id: 'gpt-6-astra', name: 'gpt-6-astra' }],
        skills: [{ name: 'codex-skill', description: '' }] },
    }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = ReactDOM.createRoot(host)
    const lists = []
    const patches = []
    // §13.4: the member detail reads 参与目标 off the goals projection and 最近活动/会话记录 off the run ledger, so the
    // harness answers those two reads and nothing else.
    const runLedger = { items: [
      { id: 'run_a1', botId: 'generalist', ticketId: 'tkt_demo_running', status: 'done', startedAt: '2026-12-05T10:00:00.000Z',
        completedAt: '2026-12-05T10:06:00.000Z' },
      { id: 'run_a2', botId: 'generalist', ticketId: 'tkt_demo_ready', status: 'failed', startedAt: '2026-12-05T09:00:00.000Z',
        completedAt: '2026-12-05T09:15:00.000Z' },
    ] }
    const panel = { t, navigate() {}, notify() {}, back() {}, openSession() {}, backLabel: '',
      call: async request => (/^GET engine\/goals$/.test(String(request))
        ? { goals: goalsState.items, queue: goalsState.queue }
        : /^GET engine\/operations/.test(String(request)) ? runLedger : {}) }
    const notesSaved = []
    const actions = {
      patchSettings: async patch => { patches.push(patch); return {} },
      bots: async () => store('available'),
      botStats: async () => stats,
      botCatalog: async () => catalog,
      config: async () => config,
      saveBots: async list => {
        lists.push(list)
        // Mirrors the host: a built-in id in the payload is refused wholesale (it used to come from the display list).
        const builtinIds = list.filter(item => BUILTIN_IDS.includes(item.id)).map(item => item.id)
        if (builtinIds.length) {
          throw new ApiError(`内置 Bot 不可编辑：${builtinIds.join('；')}`, 400,
            { code: 'BOT_SCHEMA_INVALID', problems: builtinIds.map(id => `内置 Bot 不可编辑：${id}`) })
        }
        // A pasted paragraph over the v3 limit is a schema error now, not an "unverified backend": backends are a
        // runtime fact and no longer gate a save.
        if (list.some(item => String(item.whenToUse ?? '').length > 300)) {
          throw new ApiError('什么时候派给它不超过 300 字', 400,
            { code: 'BOT_SCHEMA_INVALID', problems: ['whenToUse 超过 300 字'] })
        }
        return { ...store('available'), bots: list }
      },
      verifyBotBackend: async () => ({}),
      // Standing notes live in their own store (bot-notes/<id>.md), so the pane reads and writes them through these.
      botNotes: async () => ({ text: '导出页合计行只加在导出页' }),
      saveBotNotes: async (botId, text) => { notesSaved.push({ botId, text }); return { ok: true } },
    }
    const renderBots = nextActions => root.render(React.createElement(Panel.Provider, { value: panel },
      React.createElement(PanelState.Provider,
        { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: nextActions } },
        React.createElement(BotsCard))))
    renderBots(actions)
    await sleep(180)
    const botsText = () => host.textContent ?? ''
    const detailPane = () => host.querySelector('.sa-bots-detail')
    const editorEl = () => host.querySelector('.sa-bots-editor')
    const editorText = () => editorEl()?.textContent ?? ''
    const rowOf = name => [...host.querySelectorAll('.sa-bot-row')]
      .find(node => (node.textContent ?? '').includes(name))
    const backendRow = id => [...host.querySelectorAll('.sa-row')]
      .find(row => (row.querySelector('.sa-row-title')?.textContent ?? '').startsWith(id))
    const openRow = async name => {
      rowOf(name)?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
      await sleep(160)
    }
    const clickIn = async (scope, label, delay = 160) => {
      [...(scope?.querySelectorAll('button') ?? [])]
        .find(node => (node.textContent ?? '').trim() === label)
        ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
      await sleep(delay)
    }
    const setValue = (element, value) => {
      const key = element ? Object.keys(element).find(name => name.startsWith('__reactProps$')) : undefined
      if (key) element[key].onChange?.({ target: { value } })
    }
    // §13.4: the member page is Chinese — a session result must read 完成/失败, not the operation's raw `done`/`failed`.
    check('a member session reads its result in the panel vocabulary, not the raw run status',
      runStatusText(t, 'done') === '完成' && runStatusText(t, 'failed') === '失败'
        && runStatusText(t, 'something-new') === 'something-new' && runStatusText(t, '') === '—',
      JSON.stringify({ done: runStatusText(t, 'done'), raw: runStatusText(t, 'something-new') }))
    check('the bots group lists the store file and the saved bots',
      /Bot 文件/.test(botsText()) && /worker-bots\.json/.test(botsText())
        && /通用/.test(botsText()) && /我的 Bot/.test(botsText()), botsText().slice(0, 240))
    // A built-in is a fixed row: it opens read-only, offers copy and duplicate, and never grows edit/delete controls.
    const memberTop = detailPane()?.querySelector('.member-top')
    check('the member detail heads itself the way the prototype does (member-top / member-id / member-meta)',
      Boolean(memberTop?.querySelector('.member-id h2')) && Boolean(memberTop?.querySelector('.member-meta'))
        && (memberTop?.querySelector('.node-avatar')?.textContent ?? '').length > 0,
      memberTop?.className ?? 'no member-top')
    const botGroups = [...document.querySelectorAll('.sa-bot-nav .mn-group h3')].map(node => node.textContent.trim())
    check('the member rail groups bots the way the prototype does (mn-group: 内置 / 自定义)',
      botGroups.length === 2 && botGroups[0] === '内置' && botGroups[1] === '自定义',
      JSON.stringify(botGroups))
    check('a built-in Bot opens read-only and offers copy but not edit or delete (§4.5/§13.2)',
      /内置/.test(detailPane()?.querySelector('.member-meta .sa-tag')?.textContent ?? '')
        && /复制为 JSON/.test(detailPane()?.textContent ?? '') && /另存为副本/.test(detailPane()?.textContent ?? '')
        && !/删除/.test(detailPane()?.textContent ?? '')
        // Standing notes are their own store (bot-notes/<id>.md), not part of the read-only Bot config.
        && [...(detailPane()?.querySelectorAll('button') ?? [])]
          .filter(node => !node.closest('.sa-bot-notes-actions'))
          .every(node => (node.textContent ?? '').trim() !== '编辑'),
      detailPane()?.textContent?.slice(0, 200) ?? 'no detail pane')
    // §13.4/§13.9: a member's detail answers 「现在在干什么 / 参与目标」 off the goals read model, as the prototype's
    // member page does — membership is `participants`, not a second roster the panel keeps.
    const memberPanel = detailPane()
    check('a member\'s detail says what it is working on and which goals it joined (§13.4)',
      /现在在干什么/.test(memberPanel?.textContent ?? '')
        && /把报表导出的金额列补上合计行/.test(memberPanel?.textContent ?? '')
        && /来自 G-000001/.test(memberPanel?.textContent ?? '')
        && [...(memberPanel?.querySelectorAll('.sa-bot-goal-list button') ?? [])]
          .some(node => /G-000001/.test(node.textContent ?? '') && /24 \/ 29 AC/.test(node.textContent ?? '')),
      memberPanel?.textContent?.slice(0, 240) ?? 'no member panel')
    {
      // The goal id stays on one line and the title owns the remaining width; the title must not paint over the id.
      const goalRow = memberPanel?.querySelector('.sa-bot-goal-list .sa-row-title')
      check('bot goal rows keep the goal id and title in separate non-overlapping columns',
        goalRow?.querySelector('.sa-bot-goal-id')?.textContent === 'G-000001'
          && /把报表导出/.test(goalRow?.querySelector('.sa-bot-goal-name')?.textContent ?? '')
          && /\.sa-bot-goal-list \.sa-row-title \.sa-bot-goal-id \{[^}]*flex: none;[^}]*white-space: nowrap/.test(PANEL_CSS)
          && /\.sa-bot-goal-list \.sa-row-title \.sa-bot-goal-name \{[^}]*min-width: 0;[^}]*text-overflow: ellipsis/.test(PANEL_CSS),
        goalRow?.textContent ?? 'no goal row')
      check('legacy bot rows keep the avatar left and body right for every row',
        /\.sa-proto \.sa-bot-row \{ flex-wrap: nowrap; \}/.test(PANEL_CSS)
          && /\.sa-proto \.sa-bot-row \.sa-row-main\.mn-body \{[^}]*flex: 1 1 0;/.test(PANEL_CSS),
        'bot row layout')
    }
    {
      // §13.5 `notes.save`: the standing-notes block is its own store, so exercise read → edit → save end to end; a
      // read-only label alone would not prove the panel can actually write what the next round reads.
      check('a member reads its standing notes back from bot-notes', /导出页合计行只加在导出页/.test(memberPanel?.textContent ?? ''),
        memberPanel?.textContent?.slice(0, 160) ?? 'no notes text')
      await clickIn(memberPanel?.querySelector('.sa-bot-notes-actions'), '编辑')
      const notesInput = memberPanel?.querySelector('.sa-bot-notes textarea')
      setValue(notesInput, '合计行只加在导出页；空行显示 0')
      await sleep(60)
      await clickIn(memberPanel?.querySelector('.sa-bot-notes-actions'), '保存工作记忆')
      check('the notes editor saves through notes.save for that bot (§13.5)',
        notesSaved.length === 1 && notesSaved[0].botId === 'generalist'
          && /合计行只加在导出页；空行显示 0/.test(notesSaved[0].text),
        JSON.stringify(notesSaved).slice(0, 160))
    }
    {
      // Cancel is not save: the read-only detail must fall back to what bot-notes/<id>.md says on disk, not keep
      // showing the discarded draft (the file was still empty while the pane displayed the typed line).
      await clickIn(detailPane()?.querySelector('.sa-bot-notes-actions'), '编辑')
      setValue(detailPane()?.querySelector('.sa-bot-notes textarea'), '取消不应显示这条')
      await sleep(60)
      await clickIn(detailPane()?.querySelector('.sa-bot-notes-actions'), '取消')
      await sleep(180)
      check('cancelling the notes editor shows the saved notes again, not the discarded draft',
        !/取消不应显示这条/.test(detailPane()?.textContent ?? '')
          && /导出页合计行只加在导出页/.test(detailPane()?.textContent ?? ''),
        detailPane()?.querySelector('.sa-bot-notes')?.textContent?.slice(0, 160) ?? 'no notes block')
    }
    {
      // §13.9: the prototype's member list carries an avatar and a presence word derived from the backend gate, not a
      // made-up "online" count.
      const rows = [...(botsText() ? document.querySelectorAll('.sa-bot-row') : [])]
      const generalistRow = rows.find(node => /generalist/.test(node.textContent ?? ''))
      const mineRow = rows.find(node => /我的 Bot|mine/.test(node.textContent ?? ''))
      check('a member row shows an avatar and the backend-gated presence',
        Boolean(generalistRow?.querySelector('.sa-bot-avatar'))
          && /在线/.test(generalistRow?.querySelector('.sa-bot-presence')?.textContent ?? '')
          && /待命/.test(mineRow?.querySelector('.sa-bot-presence')?.textContent ?? '')
          && /在线/.test(memberPanel?.querySelector('.sa-bot-presence')?.textContent ?? ''),
        `${generalistRow?.querySelector('.sa-bot-presence')?.textContent ?? 'none'} · ${mineRow?.querySelector('.sa-bot-presence')?.textContent ?? 'none'}`)
    }
    {
      const memberText = memberPanel?.textContent ?? ''
      check('a member shows its recent activity and session log from the run ledger (§13.4)',
        memberText.includes('最近活动') && memberText.includes('会话记录')
          && memberText.includes('tkt_demo_running') && memberText.includes('6 分钟')
          && /最近 2 次/.test(memberText), memberText.slice(-400))
    }
    {
      // The session log is the prototype's four-column table, not a list of loose rows.
      const table = memberPanel?.querySelector('div.sessions-table')
      const head = [...(table?.querySelectorAll('.table-head span') ?? [])].map(node => node.textContent)
      const rows = [...(table?.querySelectorAll('.table-row') ?? [])]
      const activity = [...(memberPanel?.querySelectorAll('.activity-item') ?? [])]
      check('recent activity is the prototype activity rows: time, dot, actor · action, detail',
        activity.length >= 1
          && Boolean(activity[0].querySelector('.activity-time'))
          && Boolean(activity[0].querySelector('.activity-dot'))
          && /·/.test(activity[0].querySelector('.activity-action')?.textContent ?? '')
          && Boolean(activity[0].querySelector('.activity-detail')),
        `${activity.length} rows`)
      check('the session log is the prototype table: when, work, result, length',
        head.length === 4 && head[0] === '时间' && head[1] === '事务' && head[2] === '结果' && head[3] === '时长'
          && rows.length >= 1
          && Boolean(rows[0].querySelector('.session-state'))
          && Boolean(rows[0].querySelector('.t-time')),
        `${head.join('|')} rows=${rows.length}`)
    }
    // The only hard fact about a backend is whether it can take work right now; three of the four states are "skip",
    // each with the reason the operator has to act on (AC-B1).
    check('only an available backend reads as ready, and the others say why they are skipped (AC-B1)',
      /派单可用/.test(backendRow('dsh')?.textContent ?? '')
        && /没有冒烟证据/.test(backendRow('claude')?.textContent ?? '')
        && /CLI 不在/.test(backendRow('codex')?.textContent ?? ''),
      [backendRow('dsh'), backendRow('claude'), backendRow('codex')]
        .map(row => row?.textContent?.slice(0, 80) ?? 'missing').join(' | '))
    check('an unavailable backend names its CLI path and offers 核验',
      /\/usr\/local\/bin\/claude/.test(backendRow('claude')?.textContent ?? '')
        && /CLI：\/opt\/codex/.test(backendRow('codex')?.textContent ?? '')
        && [...(backendRow('codex')?.querySelectorAll('button') ?? [])]
          .some(node => (node.textContent ?? '').trim() === '核验'),
      backendRow('codex')?.textContent?.slice(0, 200) ?? 'no codex row')
    check('the Bot page carries no capability matrix',
      !host.querySelector('.sa-capabilities') && !/运行后端能力|能力：edit/.test(botsText()), botsText().slice(0, 300))
    // The list identifies a Bot; the right pane owns its tags and actions, so none of them are printed twice.
    const firstRow = host.querySelector('.sa-bot-row')
    check('the store list identifies a Bot without repeating its tag row',
      /通用/.test(firstRow?.textContent ?? '') && /generalist/.test(firstRow?.textContent ?? '')
        && !/内置/.test(firstRow?.textContent ?? '') && !firstRow?.querySelector('button'),
      firstRow?.textContent?.slice(0, 120) ?? 'no row')
    check('a Bot row keeps the name and presence on one head line, with the id on its own line',
      Boolean(firstRow?.querySelector('.sa-bot-row-head .mn-name'))
        && Boolean(firstRow?.querySelector('.sa-bot-row-head .sa-bot-presence'))
        && Boolean(firstRow?.querySelector('.sa-bot-row-id'))
        && !firstRow?.querySelector('.sa-row-title'),
      firstRow?.innerHTML?.slice(0, 240) ?? 'no row')
    await openRow('我的 Bot')
    check('picking a Bot swaps the right pane to that Bot’s declarations (§5)',
      /只做最小改动/.test(detailPane()?.textContent ?? '') && /小修小补/.test(detailPane()?.textContent ?? '')
        && /预设/.test(detailPane()?.textContent ?? '') && /default/.test(detailPane()?.textContent ?? '')
        && /anthropic · claude-sonnet/.test(detailPane()?.textContent ?? ''),
      detailPane()?.textContent?.slice(0, 300) ?? 'no detail pane')
    // The default Bot is `executor.bot` — a setting, not a Bot edit — so the pane offers the switch in place and a
    // built-in can hold it without becoming editable.
    check('the detail pane offers 设为默认 for a Bot that is not the default',
      /设为默认/.test(detailPane()?.textContent ?? ''), detailPane()?.textContent?.slice(0, 200) ?? 'no pane')
    await clickIn(detailPane(), '设为默认')
    await sleep(160)
    check('making a Bot the default writes executor.bot, not the bot store (§2.2)',
      patches.some(patch => patch['executor.bot'] === 'mine') && lists.length === 0,
      JSON.stringify({ patches, lists: lists.length }))
    // Preset, model, skills and budget are inherited from 设置 → 运行: the pane reports them, an input would duplicate a
    // setting that has exactly one home.
    check('the detail pane reports the inherited budget and offers no input for it',
      /预算（只读，继承自设置）/.test(detailPane()?.textContent ?? '') && /跟随设置/.test(detailPane()?.textContent ?? '')
        && detailPane()?.querySelectorAll('input, select, textarea').length === 0,
      detailPane()?.textContent?.slice(0, 300) ?? 'no detail pane')
    check('the detail pane says who sends this Bot work',
      /仓库纳入候选：/.test(detailPane()?.textContent ?? '') && (detailPane()?.textContent ?? '').includes(primaryRepoId)
        && /工单手动指定/.test(detailPane()?.textContent ?? ''),
      detailPane()?.textContent?.slice(0, 400) ?? 'no detail pane')
    check('recent performance is read from real runs',
      /最近 4 单/.test(detailPane()?.textContent ?? '') && /75%/.test(detailPane()?.textContent ?? '')
        && /100%/.test(detailPane()?.textContent ?? '') && /1 分/.test(detailPane()?.textContent ?? ''),
      detailPane()?.textContent?.slice(0, 400) ?? 'no detail pane')
    // An ad-hoc id that ran three times is worth turning into a real Bot; clicking it prefills the editor instead of
    // saving a hidden `adhoc:` id that the next run would still not find.
    // §13.8: at most two ad-hoc Bots per visit, and the rest must be named rather than silently hidden.
    // 待沉淀 sits below the backend list, past where the bots pane text ends: read that section itself.
    const pendingText = [...host.querySelectorAll('section h3, .sa-section-title, h3')]
      .map(node => node.closest('section')).find(section => /待沉淀/.test(section?.textContent ?? ''))?.textContent ?? ''
    check('the pending ad-hoc Bots are capped at two per visit (§13.8)',
      /一张卡最多收 2 个/.test(pendingText) && /临时冒烟/.test(pendingText) && /临时对账/.test(pendingText)
        && !/临时补数/.test(pendingText) && /还有 1 个排在后面/.test(pendingText), pendingText.slice(0, 240))
    check('an ad-hoc bot that ran three times is listed under 待沉淀 (§5.6)',
      /待沉淀/.test(botsText()) && /adhoc:9f2c/.test(botsText()) && /临时冒烟/.test(botsText())
        && /跑过 3 次/.test(botsText()), botsText().slice(-500))
    const pendingRow = [...host.querySelectorAll('.sa-row')].find(row => /adhoc:9f2c/.test(row.textContent ?? ''))
    await clickIn(pendingRow, '编辑')
    check('clicking a pending bot prefills the new-Bot editor instead of saving a hidden id (§5.6)',
      // The pane title (新建 Bot) sits outside `.sa-bots-editor`, so the button label is what identifies create mode.
      /创建/.test(editorText())
        && [...(editorEl()?.querySelectorAll('input') ?? [])].some(input => input.value === '临时冒烟')
        && [...(editorEl()?.querySelectorAll('textarea') ?? [])].some(input => input.value === '跑冒烟测试'),
      editorText().slice(0, 240) || 'no editor')
    await clickIn(editorEl(), '取消')
    await openRow('我的 Bot')
    await clickIn(detailPane(), '编辑')
    const editorControls = () => [...host.querySelectorAll(
      '.sa-bots-editor input:not([type="checkbox"]), .sa-bots-editor select, .sa-bots-editor textarea')]
    // Five questions only: who it is, one line, when to send it work, which backend, and how it behaves. Preset/model/
    // skills live behind the advanced row; the capability switches, tools and budget inputs of the old editor are gone.
    // NOTE: BotsCard passes the 高级设置 label as DisclosureRow *children* instead of `title`, so the collapsed row
    // renders without a visible label (reported as a UI bug) — this pins the structure, not the missing text.
    const advancedRow = () => host.querySelector('.sa-bots-editor .sa-disclosure-row')
    check('the bot editor is five human fields plus a collapsed advanced row (§5)',
      /名称/.test(editorText()) && /一句话说明/.test(editorText()) && /什么时候派给它/.test(editorText())
        && /角色提示词/.test(editorText())
        && editorControls().length === 5
        && host.querySelectorAll('.sa-bots-editor input[type="checkbox"]').length === 0
        && host.querySelectorAll('.sa-bots-editor .sa-field-grid').length === 1
        && advancedRow()?.getAttribute('aria-expanded') === 'false',
      `${editorControls().length} controls :: ${editorText().slice(0, 240)}`)
    // 1.5.2: the editor carries no explanatory sentences at all — the fields and the pickers say what they hold, and
    // a hint that named a settings page was wrong often enough to be removed rather than reworded.
    check('the editor carries no explanatory hint sentences (1.5.2)',
      host.querySelectorAll('.sa-bots-editor .sa-hint').length === 0,
      editorText().slice(-220))
    host.querySelector('.sa-bots-editor .sa-disclosure-row')
      ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(140)
    // This Bot runs on Claude: the preset select is greyed out (only DSH has host presets) and the model is a picker
    // fed by the CLI's own configuration, never a free-text id.
    const presetSelect = () => [...host.querySelectorAll('.sa-bots-editor select')].find(select => select.disabled)
    const modelPicker = () => host.querySelector('.sa-bots-editor .sa-model-picker .sa-menu-picker')
    check('opening 高级设置 reveals the overrides without switching to a different editor',
      host.querySelectorAll('.sa-bots-editor .sa-field-grid').length === 2 && editorControls().length === 8
        && /偏好 Skill/.test(editorText()) && /Skill 策略/.test(editorText()) && /交付物/.test(editorText()),
      `${editorControls().length} controls`)
    check('a CLI bot greys out the preset and picks its model from the CLI catalogue (§5.4)',
      presetSelect()?.disabled === true && Boolean(modelPicker())
        && !host.querySelector('.sa-bots-editor input[aria-label="模型"]')
        && host.querySelectorAll('.sa-bots-editor input[type="checkbox"]').length >= 1,
      `${presetSelect()?.disabled} :: ${editorText().slice(-200)}`)
    modelPicker()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(140)
    check('the CLI model picker lists the models its configuration names',
      [...host.querySelectorAll('.sa-model-pop .sa-model-item')].map(node => node.textContent)
        .some(text => text.includes('deepseek-flash[1m]')),
      host.querySelector('.sa-model-pop')?.textContent?.slice(0, 200) ?? 'no popover')
    host.querySelector('.sa-model-pop .sa-model-item')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(140)
    // The DOM maxLength stops typing, not a paste from a script; the host is the authority and its code must land on
    // screen verbatim (§13.2).
    setValue(host.querySelector('.sa-bots-editor textarea[aria-label="什么时候派给它"]'), '长'.repeat(301))
    await sleep(120)
    await clickIn(editorEl(), '保存', 180)
    check('a rejected save shows the host error code in place (§13.2)',
      /BOT_SCHEMA_INVALID/.test(editorText()) && /300 字/.test(editorText()), editorText().slice(-300))
    const afterReject = lists.at(-1) ?? []
    const legacy = afterReject.find(item => item.id === 'mine')
    // 1.5.0 dropped requires/tools/stages/capabilities from the contract: a save must not carry fields the host would
    // drop anyway, and must keep the advanced overrides the editor still exposes. NOTE: the five-field editor has no
    // budget control and formToBot never emits `budget`, so editing a 1.4 Bot silently deletes a stored override
    // (reported as a UI bug) — the assertions below cover what the editor does own.
    check('a save sends only the v3 fields and keeps the advanced overrides',
      legacy !== undefined && Object.keys(legacy).every(key => BOT_KEYS.includes(key))
        && legacy.preset === 'default'
        // A CLI model has no provider: the picker wrote the id the CLI's config named, which is what the CLI accepts.
        && legacy.model?.model === 'claude-sonnet-4-5' && legacy.model?.provider === undefined
        && legacy.skills?.prefer?.[0] === 'ponytail'
        && legacy.prompt?.role === '只做最小改动',
      JSON.stringify({ keys: Object.keys(legacy ?? {}), model: legacy?.model, preset: legacy?.preset }).slice(0, 260))
    check('a save sends no host-added or retired keys (§4.2)',
      afterReject.every(item => !('capabilities' in item) && !('environment' in item)
        && !('requires' in item) && !('tools' in item) && !('stages' in item) && !('ruleWarnings' in item)),
      JSON.stringify(afterReject.map(item => Object.keys(item))).slice(0, 260))
    check('a save never sends a built-in Bot back to the host (1.2.5)',
      afterReject.every(item => !BUILTIN_IDS.includes(item.id)),
      JSON.stringify(afterReject.map(item => item.id)).slice(0, 200))
    await clickIn(editorEl(), '取消')
    await openRow('我的 Bot')
    await clickIn(detailPane(), '编辑')
    // Renaming edits the row it opened: the id is derived (never typed), so the store must still hold exactly one Bot.
    const renameInput = [...host.querySelectorAll('.sa-bots-editor input')].find(node => node.value === '我的 Bot')
    if (!renameInput) skip('renaming a Bot replaces it instead of adding a second one', 'the name input was not found')
    else {
      setValue(renameInput, '我的 Bot 2')
      await sleep(120)
      await clickIn(editorEl(), '保存', 180)
      const renamed = lists.at(-1) ?? []
      check('renaming a Bot replaces it instead of adding a second one (P2)',
        renamed.some(item => item.id === 'mine' && item.name === '我的 Bot 2')
          && renamed.filter(item => item.id === 'mine').length === 1
          && !renamed.some(item => BUILTIN_IDS.includes(item.id)),
        JSON.stringify(renamed.map(item => [item.id, item.name])))
    }
    // Remount with dsh in `checking`: after a CLI upgrade the old smoke row proves nothing, so the backend is skipped
    // until 核验 runs again — never quietly treated as ready.
    root.unmount()
    const checkingRoot = ReactDOM.createRoot(host)
    checkingRoot.render(React.createElement(Panel.Provider, { value: panel },
      React.createElement(PanelState.Provider,
        { value: { data: fixtures.status, error: undefined, reload: async () => {},
          actions: { ...actions, bots: async () => store('checking') } } },
        React.createElement(BotsCard))))
    await sleep(180)
    check('a backend whose CLI version changed is skipped while it is re-checked (AC-B1)',
      /版本变了，复核期间不派单/.test(botsText()) && !/派单可用/.test(botsText()),
      backendRow('dsh')?.textContent?.slice(0, 160) ?? 'no dsh row')
    // Create a Bot end to end: the draw is derived from the name, and the payload carries the v3 fields only — this is
    // the path that used to fail against the real host because it still carried the three built-ins (1.2.5).
    await clickIn(host, '新建 Bot')
    check('creating a Bot asks only for the five fields, not a capability matrix (§5)',
      /创建/.test(editorText()) && editorControls().length === 5
        && host.querySelectorAll('.sa-bots-editor input[type="checkbox"]').length === 0,
      `${editorControls().length} controls :: ${editorText().slice(0, 200)}`)
    // A new Bot defaults to DSH, so the advanced section now offers the host catalogue: a preset picker, a
    // provider → model pair of selects, and the discovered skills as checkboxes.
    host.querySelector('.sa-bots-editor .sa-disclosure-row')
      ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(140)
    const advancedSelects = () => [...host.querySelectorAll('.sa-bots-editor select')]
    const skillBoxes = () => [...host.querySelectorAll('.sa-bots-editor input[type="checkbox"]')]
    const openModelPicker = async () => {
      host.querySelector('.sa-bots-editor .sa-model-picker .sa-menu-picker')
        ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
      await sleep(140)
    }
    // Selects, in DOM order: backend, preset, skill policy, deliverable. The model is one picker, not a provider select
    // followed by a model select, and both halves are chosen by picking a row in its grouped, searchable list.
    check('a DSH bot picks its preset and model from the host catalogue (§5.4)',
      advancedSelects().length === 4 && advancedSelects()[1].disabled === false
        && Boolean(host.querySelector('.sa-bots-editor .sa-model-picker')) && skillBoxes().length === 2,
      `${advancedSelects().length} selects, ${skillBoxes().length} skills :: ${editorText().slice(-240)}`)
    await openModelPicker()
    check('the model picker groups rows by provider and is searchable',
      [...host.querySelectorAll('.sa-model-pop .sa-model-group')].map(node => node.textContent).join('|') === 'DeepSeek|Z.ai'
        && host.querySelectorAll('.sa-model-pop .sa-model-item').length === 3,
      host.querySelector('.sa-model-pop')?.textContent?.slice(0, 200) ?? 'no popover')
    setValue(host.querySelector('.sa-model-pop input'), 'glm')
    await sleep(140)
    check('typing filters the list to the matching provider',
      host.querySelectorAll('.sa-model-pop .sa-model-item').length === 1
        && /GLM-4.7/.test(host.querySelector('.sa-model-pop')?.textContent ?? ''),
      host.querySelector('.sa-model-pop')?.textContent?.slice(0, 200) ?? 'no popover')
    setValue(host.querySelector('.sa-model-pop input'), 'deepseek')
    await sleep(140)
    const deepseekPro = [...host.querySelectorAll('.sa-model-pop .sa-model-item')]
      .find(node => /DeepSeek V4 Pro/.test(node.textContent ?? ''))
    deepseekPro?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(140)
    check('picking a row fills both halves of the model and shows the choice',
      /DeepSeek V4 Pro/.test(editorText())
        && !host.querySelector('.sa-model-pop'),
      editorText().slice(-200))
    skillBoxes()[0]?.click()
    await sleep(120)
    // A backend switch resets everything scoped to the previous backend: a Claude model id must never survive into a
    // DSH Bot, and the skill picks belong to the backend that offered them.
    const backendSelect = () => [...host.querySelectorAll('.sa-bots-editor select')][0]
    setValue(backendSelect(), 'claude')
    await sleep(180)
    const switchedSelects = [...host.querySelectorAll('.sa-bots-editor select')]
    check('switching the backend resets its preset, model and skill picks to that backend’s defaults',
      switchedSelects[1]?.disabled === true
        && !/DeepSeek V4 Pro|deepseek-v4-pro|GLM-4.7/.test(editorText())
        && [...host.querySelectorAll('.sa-bots-editor input[type="checkbox"]')].every(box => box.checked === false),
      `${switchedSelects.map(select => select.disabled)} :: ${editorText().slice(-220)}`)
    setValue(backendSelect(), 'dsh')
    await sleep(180)
    check('switching back offers the previous backend’s catalogue again, still with nothing picked',
      [...host.querySelectorAll('.sa-bots-editor select')][1]?.disabled === false
        && host.querySelectorAll('.sa-bots-editor input[type="checkbox"]').length === 2
        && !/DeepSeek V4 Pro/.test(editorText()),
      editorText().slice(-200))
    await openModelPicker()
    ;[...host.querySelectorAll('.sa-model-pop .sa-model-item')]
      .find(node => /DeepSeek V4 Pro/.test(node.textContent ?? ''))
      ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(140)
    host.querySelectorAll('.sa-bots-editor input[type="checkbox"]')[0]?.click()
    await sleep(120)
    setValue([...host.querySelectorAll('.sa-bots-editor input')].find(input => input.maxLength === 40), '探针 Bot')
    setValue(host.querySelector('.sa-bots-editor textarea[aria-label="什么时候派给它"]'), '只跑冒烟测试')
    // The deliverable select is the sixth field: a tester bot pins "报告" so its runs never wait for a code change.
    const deliverableSelect = () => [...host.querySelectorAll('.sa-bots-editor select')]
      .find(select => /按工单内容判断/.test(select.textContent ?? ''))
    setValue(deliverableSelect(), 'report')
    await sleep(120)
    await clickIn(editorEl(), '创建', 200)
    const created = lists.at(-1) ?? []
    const minted = created.find(item => item.name === '探针 Bot')
    check('creating a Bot sends a v3 Bot with a derived id and no built-ins (1.2.5)',
      Boolean(minted) && /^[a-z0-9-]{2,32}$/.test(String(minted?.id ?? ''))
        && minted?.whenToUse === '只跑冒烟测试'
        && Object.keys(minted ?? {}).every(key => BOT_KEYS.includes(key))
        && minted?.deliverable === 'report'
        && !created.some(item => BUILTIN_IDS.includes(item.id)),
      JSON.stringify(created.map(item => [item.id, item.name])).slice(0, 240))
    check('a catalogue pick reaches the save as a real provider/model pair plus the chosen skill (§5.4)',
      minted?.model?.provider === 'deepseek' && minted?.model?.model === 'deepseek-v4-pro'
        && Array.isArray(minted?.skills?.prefer) && minted.skills.prefer.includes('ponytail'),
      JSON.stringify({ model: minted?.model, skills: minted?.skills }))
    checkingRoot.unmount()
    host.remove()
  }

  const menuHost = document.createElement('div')
  document.body.appendChild(menuHost)
  const menuRoot = ReactDOM.createRoot(menuHost)
  menuRoot.render(React.createElement(Panel.Provider,
    { value: { t, call: async () => ({}), navigate() {}, notify() {} } },
    React.createElement(Menu, { label: '更多操作', items: [
      { key: 'ci', label: '刷新 CI', onSelect() {}, disabled: true, title: '没有 MR' },
      { key: 'stop', label: '停止工单', onSelect() {}, disabled: false },
    ] })))
  await sleep(120)
  menuHost.querySelector('.sa-menu-trigger')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  const disabledMenuItems = [...menuHost.querySelectorAll('.sa-menu-item')].filter(node => node.disabled)
  check('a disabled menu entry also carries aria-disabled (R2-13)',
    disabledMenuItems.length >= 1 && disabledMenuItems.every(node => node.getAttribute('aria-disabled') === 'true'),
    JSON.stringify(disabledMenuItems.map(node => node.getAttribute('aria-disabled'))))
  menuRoot.unmount()
  menuHost.remove()

  // U-08: filters belong to the page that owns them. Switching tabs drops the previous page's parameters while the
  // shareable fragment and the host's own parameters survive. Every key a page actually writes must be in the
  // whitelist: `evalWindow` shipped as `evalRange` once, so the Eval range survived a tab switch forever.
  const restoreUrl = window.location.href
  const allFilterParams = ['srcQ=needle', 'srcStatus=skipped', 'srcOffset=20',
    'trgFilter=recent', 'trgQ=thread', 'evalKind=accept', 'evalWindow=24h', 'evalView=divergence', 'evalOffset=25']
  window.history.replaceState(null, '', `/?${allFilterParams.join('&')}&host=keep#sa=%7B%22page%22%3A%22eval%22%7D`)
  const pruned = prunePageQuery('execution')
  const afterPrune = `${window.location.search}|${window.location.hash}`
  window.history.replaceState(null, '', `/?${allFilterParams.join('&')}`)
  const keptEval = prunePageQuery('eval')
  const afterEval = window.location.search
  window.history.replaceState(null, '', '/?srcQ=needle&host=keep#sa=x')
  const keptOwn = prunePageQuery('source')
  const afterKeep = window.location.search
  window.history.replaceState(null, '', restoreUrl)
  check('a page keeps only the query parameters it owns (U-08)',
    pruned === true && afterPrune === '?host=keep|#sa=%7B%22page%22%3A%22eval%22%7D'
      && keptEval === true
      && afterEval === '?evalKind=accept&evalWindow=24h&evalView=divergence&evalOffset=25'
      && keptOwn === false && afterKeep === '?srcQ=needle&host=keep',
    JSON.stringify({ afterPrune, afterEval, afterKeep }))

  // U-05: a raw signal longer than the 160-character preview opens in place — no dialog, no navigation, and the
  // closed row keeps its single-line height.
  const longBody = `${'这是一条很长的群消息，'.repeat(4)}完整内容只在这里出现。`
  const previewText = `预览段：${longBody.slice(0, 20)}…`
  const signalHost = document.createElement('div')
  document.body.appendChild(signalHost)
  const signalRoot = ReactDOM.createRoot(signalHost)
  signalRoot.render(React.createElement(Panel.Provider, { value: { t, call: async () => ({}), navigate() {}, notify() {} } },
    React.createElement(RawSignalRows, {
      items: [{ id: 'sig_demo', source: 'octo', status: 'skipped', skipReason: 'not-text',
        receivedAt: new Date().toISOString(), textPreview: previewText, text: longBody, labels: [] }],
      onReplay() {}, onLabel() {}, busy: false, labelBusy: false, focusId: ''
    })))
  await sleep(150)
  const signalToggle = signalHost.querySelector('.sa-signal-toggle')
  const signalClosed = signalHost.querySelectorAll('.sa-signal-full').length
  const previewWhileClosed = signalHost.textContent.includes(previewText)
  if (signalToggle) signalToggle.click()
  await sleep(150)
  const signalOpened = signalHost.querySelector('.sa-signal-full')
  const openTitle = signalHost.querySelector('.sa-signal-text-open')
  // N2: open, the row shows the body once. The preview span collapses into a 「收起」 control — keeping it above the
  // full paragraph repeated the first 160 characters, which read like the same message had been posted twice.
  const previewWhileOpen = signalHost.textContent.includes(previewText)
  check('a long raw signal opens in place instead of staying truncated (U-05)',
    Boolean(signalToggle) && signalClosed === 0 && Boolean(signalOpened) && previewWhileClosed
      && signalOpened.textContent === longBody && !previewWhileOpen
      && openTitle?.textContent === '收起',
    JSON.stringify({ previewWhileClosed, previewWhileOpen, titleWhileOpen: openTitle?.textContent ?? null }))
  signalRoot.unmount()
  signalHost.remove()

  // 接单: a message the rules refused (here a high-risk one) must still be fileable by hand, so the row's menu carries
  // 接单 beside the quality labels.
  const acceptHost = document.createElement('div')
  document.body.appendChild(acceptHost)
  const acceptRoot = ReactDOM.createRoot(acceptHost)
  let accepted = ''
  acceptRoot.render(React.createElement(Panel.Provider, { value: { t, call: async () => ({}), navigate() {}, notify() {} } },
    React.createElement(RawSignalRows, {
      items: [{ id: 'sig_accept', source: 'octo', status: 'skipped', skipReason: 'highRisk', skipTopic: '发版/合并',
        receivedAt: new Date().toISOString(), textPreview: '发布状态字段改一下', labels: [] }],
      onReplay() {}, onAccept: item => { accepted = item.id }, onLabel() {}, busy: false, acceptBusy: false,
      labelBusy: false, focusId: ''
    })))
  await sleep(150)
  const acceptRowText = acceptHost.textContent
  const acceptTrigger = acceptHost.querySelector('.sa-menu-trigger')
  if (acceptTrigger) acceptTrigger.click()
  await sleep(150)
  const acceptItem = [...acceptHost.querySelectorAll('.sa-menu-item')].find(node => node.textContent === '接单')
  if (acceptItem) acceptItem.click()
  await sleep(150)
  check('a filtered raw signal can be filed as a Ticket from its row menu',
    accepted === 'sig_accept' && Boolean(acceptTrigger) && Boolean(acceptItem)
      && acceptRowText.includes('命中高风险主题：发版/合并'),
    JSON.stringify({ accepted, trigger: Boolean(acceptTrigger), item: Boolean(acceptItem) }))
  acceptRoot.unmount()
  acceptHost.remove()
  // §13.4: a group instruction (目标：/收到/不对…) is a fact for the flow page but never a candidate — its row says
  // 群指令 and offers no 接单, because the host refuses to turn it into a Ticket.
  const commandHost = document.createElement('div')
  document.body.appendChild(commandHost)
  const commandRoot = ReactDOM.createRoot(commandHost)
  let commandAccepted = ''
  commandRoot.render(React.createElement(Panel.Provider, { value: { t, call: async () => ({}), navigate() {}, notify() {} } },
    React.createElement(RawSignalRows, {
      items: [{ id: 'sig_command', source: 'octo', status: 'command', receivedAt: new Date().toISOString(),
        textPreview: '目标：把下单收敛到一个可部署版本', labels: [] }],
      onReplay() {}, onAccept: item => { commandAccepted = item.id }, onLabel() {}, busy: false, acceptBusy: false,
      labelBusy: false, focusId: ''
    })))
  await sleep(150)
  const commandText = commandHost.textContent ?? ''
  const commandTrigger = commandHost.querySelector('.sa-menu-trigger')
  if (commandTrigger) commandTrigger.click()
  await sleep(150)
  const commandItems = [...commandHost.querySelectorAll('.sa-menu-item')].map(node => (node.textContent ?? '').trim())
  check('a group instruction shows as 群指令 with no 接单 (§13.4)',
    /群指令/.test(commandText) && !commandItems.includes('接单') && commandAccepted === '',
    JSON.stringify({ text: commandText.slice(0, 60), items: commandItems }))
  commandRoot.unmount()
  commandHost.remove()
}

// ---- batch 3 (U-01…U-06): the contract the checks above cannot see in a DOM diff -------------------------------
{
  // U-02: DESIGN.md §Rows forbids a stretched ::after hit area; the row's own button carries the main column instead.
  check('no stretched row overlay is left in the stylesheet (U-02)',
    !/\.sa-open::after/.test(PANEL_CSS) && !/\.sa-open:focus-visible\s*\{[^}]*outline:\s*none/.test(PANEL_CSS)
      && /\.sa-row-open\s*\{[^}]*align-items:\s*stretch/.test(PANEL_CSS),
    'sa-open::after / focus outline:none / align-items still shipped')
  // U-05: brand colour is the tab underline's alone — the switch uses its own green/black colours, the settings rail a neutral fill.
  // The checked switch now draws from the prototype's own rule (`--ink`), which ships in prototype-css.js.
  const switchRule = PANEL_CSS.match(/\.sa-switch-input:checked \+ \.sa-switch-track \{[^}]*\}/)?.[0] ?? ''
  const protoSwitchRule = PROTOTYPE_CSS.match(/\.sa-proto \.switch input:checked \+ span\s*\{[^}]*\}/)?.[0] ?? ''
  const railRule = PANEL_CSS.match(/\.sa-settings-nav \.sa-settings-group\[aria-current='true'\]\s*\{[^}]*\}/)?.[0] ?? ''
  check('the brand colour only marks the current tab (U-05)',
    Boolean(protoSwitchRule) && Boolean(railRule) && !/brand-primary/.test(protoSwitchRule)
      && !/brand-primary/.test(railRule) && !/brand-primary/.test(switchRule),
    JSON.stringify({ protoSwitchRule, railRule }))
  const switchOffRule = PANEL_CSS.match(/\.sa-switch \.sa-switch-track[^{]*\{([^}]*)\}/)?.[1] ?? ''
  const switchOnRule = PANEL_CSS.match(/\.sa-switch \.sa-switch-input:checked \+ \.sa-switch-track[^{]*\{([^}]*)\}/)?.[1] ?? ''
  const switchKnobRule = PANEL_CSS.match(/\.sa-switch \.sa-switch-track::after[^{]*\{([^}]*)\}/)?.[1] ?? ''
  check('switches work globally (including Settings) with green on-state and themed off-state and knob',
    /#18865a/.test(switchOnRule) && /background:/.test(switchOffRule)
      && /#fff/.test(switchKnobRule),
    JSON.stringify({ switchOnRule, switchOffRule, switchKnobRule }))
  const disabledRules = PANEL_CSS.match(/[^{}]+:disabled[^{]*\{[^}]*opacity:\s*[^;}]+/g) ?? []
  check('disabled controls share one opacity (U-06)',
    /\.sa-btn:disabled \{[^}]*opacity: 0\.4/.test(PANEL_CSS)
      && disabledRules.length > 0 && disabledRules.every(rule => /opacity:\s*0\.4/.test(rule)),
    disabledRules.join(' '))
  check('the signal disclosure trigger reads as a control (U-06)',
    /\.sa-signal-toggle \{[^}]*cursor: pointer/.test(PANEL_CSS) && /\.sa-signal-toggle:focus-visible/.test(PANEL_CSS),
    'no cursor/focus ring for .sa-signal-toggle')
  check('the patch body keeps the 12px mono floor (U-06)',
    /\.sa-diff pre \{[^}]*--sa-fs-meta/.test(PANEL_CSS), 'diff body still at the 11px caption size')
  // U-03: a Ticket whose body only repeats its title must not print the same paragraph twice.
  check('a Ticket whose body is its title does not repeat it (U-03)',
    requestIsTitle({ title: '修一下登录', body: '修一下登录 ' }) === true
      && requestIsTitle({ title: '修一下登录', body: '修一下登录，并补一条断言。' }) === false,
    'requestIsTitle does not separate the repeated case')
  // U-03: the section jump disappears with the section it scrolls to.
  const repeatedJumps = ticketVisibleJumps({ title: '修一下登录', body: '修一下登录' }, false)
  const distinctJumps = ticketVisibleJumps({ title: '修一下登录', body: '补一条断言' }, false)
  check('the request jump disappears with the request section (U-03)',
    !repeatedJumps.some(jump => jump.id === 'sa-ticket-request')
      && distinctJumps.some(jump => jump.id === 'sa-ticket-request'),
    JSON.stringify(repeatedJumps.map(jump => jump.id)))
  // U-06: 659.9s is a number, not a duration; an old run's already-labelled cause must not be labelled twice.
  check('a long average run time reads as a duration (U-06)',
    durationText(659900) === '11m' && durationText(45000) === '45s' && durationText(90000) === '1m 30s',
    JSON.stringify([durationText(659900), durationText(45000), durationText(90000)]))
  const repeated = failureReasonTextOf(t, '其他原因：没有可用档位：没有可用档位：没有已保存的档位覆盖 edit')
  check('a cause stored with a repeated segment is collapsed before it is labelled (U-06)',
    (repeated.match(/没有可用档位/g) ?? []).length === 1 && (repeated.match(/其他原因/g) ?? []).length === 1,
    repeated)
}
{
  // U-05: the destructive confirmations all pass `variant="danger"`; ConfirmButton is what turns that into the tone.
  const confirmHost = document.createElement('div')
  document.body.appendChild(confirmHost)
  const confirmRoot = ReactDOM.createRoot(confirmHost)
  confirmRoot.render(React.createElement(Panel.Provider,
    { value: { t, call: async () => ({}), navigate() {}, notify() {} } },
    React.createElement(ConfirmButton, { label: '打回', title: '打回这张工单？', message: '会记录打回原因',
      confirmLabel: '确认打回', variant: 'danger', onConfirm: async () => true })))
  await sleep(150)
  confirmHost.querySelector('button')?.click()
  await sleep(150)
  const confirmButton = [...confirmHost.querySelectorAll('.sa-modal button')]
    .find(button => (button.textContent ?? '').trim() === '确认打回')
  check('a destructive confirmation confirms in the danger tone (U-05)',
    Boolean(confirmButton?.classList.contains('sa-btn-danger')),
    String(confirmButton?.className ?? 'no confirm button'))
  confirmRoot.unmount()
  confirmHost.remove()
}

// A manual refresh belongs to this panel instance and only its mounted resources.
{
  const counts = { a: 0, removed: 0, failed: 0, b: 0 }
  const mounted = new Set()
  let completed = 0
  const Probe = ({ id }) => {
    const poll = usePoll(async () => { counts[id] += 1; if (id === 'failed') throw new Error('probe read failed'); return counts[id] }, [], 600000)
    React.useEffect(() => { mounted.add(id); return () => mounted.delete(id) }, [id])
    return React.createElement('span', { 'data-refresh-probe': id }, poll.error?.message ?? poll.data ?? '')
  }
  const Refresh = () => {
    const { refreshPanel } = usePanel()
    return React.createElement('button', { onClick: () => { void refreshPanel().then(() => { completed += 1 }) } }, 'refresh probe')
  }
  const a = document.createElement('div'), b = document.createElement('div')
  document.body.append(a, b)
  const rootA = ReactDOM.createRoot(a), rootB = ReactDOM.createRoot(b)
  const renderA = removed => rootA.render(React.createElement(PanelProvider, { t },
    React.createElement(Probe, { id: 'a' }), removed ? React.createElement(Probe, { id: 'removed' }) : null,
    React.createElement(Probe, { id: 'failed' }), React.createElement(Refresh)))
  try {
    renderA(true)
    rootB.render(React.createElement(PanelProvider, { t }, React.createElement(Probe, { id: 'b' })))
    // Roots commit independently. A late initial read in B is not a refresh issued by A.
    const ready = await waitFor(() => ['a', 'removed', 'failed', 'b'].every(id => mounted.has(id))
      && [...a.querySelectorAll('[data-refresh-probe]'), ...b.querySelectorAll('[data-refresh-probe]')]
        .every(node => node.textContent !== ''), { reason: 'refresh probes initially loaded' })
    const before = { ...counts }
    a.querySelector('button')?.click()
    const refreshed = await waitFor(() => completed === 1, { reason: 'first panel refresh settled' })
    check('manual refresh is isolated per panel and a failed read does not block other resources',
      ready && refreshed && counts.a === before.a + 1 && counts.removed === before.removed + 1 && counts.failed === before.failed + 1
        && counts.b === before.b, JSON.stringify({ counts, before, completed }))
    renderA(false)
    // This effect follows usePoll's cleanup, so disappearance proves unregister ran too.
    const removed = await waitFor(() => !mounted.has('removed'), { reason: 'removed refresh probe cleaned up' })
    const removedAt = counts.removed
    a.querySelector('button')?.click()
    const refreshedAgain = await waitFor(() => completed === 2, { reason: 'second panel refresh settled' })
    check('unmounted resources leave the manual refresh registry', removed && refreshedAgain && counts.removed === removedAt && counts.a === before.a + 2,
      JSON.stringify(counts))
  } finally { rootA.unmount(); rootB.unmount(); a.remove(); b.remove() }
}

// Plugin overlays and clipboard fallbacks must stay within the owned surface, including unusual close orders.
{
  const host = document.createElement('div')
  document.body.appendChild(host)
  const probe = ReactDOM.createRoot(host)
  const bodyOverflow = document.body.style.overflow
  const clipboard = Object.getOwnPropertyDescriptor(window.navigator, 'clipboard')
  const execCommand = document.execCommand
  const render = (first, second) => probe.render(React.createElement(PanelProvider, { t },
    React.createElement('div', { className: 'sa-scroll', style: { overflow: 'auto' } }, 'page'),
    React.createElement(Modal, { open: first, title: 'First', onClose() {} }),
    React.createElement(Modal, { open: second, title: 'Second', onClose() {} }),
    React.createElement(CopyButton, { value: '中文 regression', label: 'Copy probe' })))
  try {
    document.body.style.overflow = 'clip'
    render(false, false); await sleep(60)
    render(true, false); await sleep(60)
    render(true, true); await sleep(60)
    render(false, true); await sleep(60)
    check('nested dialogs keep the panel locked when a lower dialog closes',
      host.querySelector('.sa-scroll')?.style.overflow === 'hidden' && document.body.style.overflow === 'clip',
      `${host.querySelector('.sa-scroll')?.style.overflow}/${document.body.style.overflow}`)
    render(false, false); await sleep(60)
    check('the final dialog restores the panel overflow and preserves host overflow',
      host.querySelector('.sa-scroll')?.style.overflow === 'auto' && document.body.style.overflow === 'clip',
      `${host.querySelector('.sa-scroll')?.style.overflow}/${document.body.style.overflow}`)
    Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: undefined })
    let owned = false
    document.execCommand = () => {
      const area = host.querySelector('textarea')
      owned = Boolean(area?.parentElement?.classList.contains('sa-surface')) && area?.value === '中文 regression'
      throw new Error('clipboard denied')
    }
    const button = host.querySelector('.sa-copy-btn')
    button.focus(); button.click(); await sleep(60)
    check('a denied legacy copy removes its owned temporary field and restores focus',
      owned && !host.querySelector('textarea') && document.activeElement === button && !button.textContent.includes(t('copied')),
      `owned=${owned}, temporary=${Boolean(host.querySelector('textarea'))}`)
    document.execCommand = () => true
    button.click(); await sleep(60)
    check('successful legacy copy still announces completion',
      host.querySelector('[role="status"]')?.textContent === t('copied'), host.querySelector('[role="status"]')?.textContent)
    render(true, false); await sleep(60)
  } finally {
    probe.unmount()
    check('unmounting an open dialog preserves the host scroll style', document.body.style.overflow === 'clip', document.body.style.overflow)
    host.remove()
    document.body.style.overflow = bodyOverflow
    document.execCommand = execCommand
    if (clipboard) Object.defineProperty(window.navigator, 'clipboard', clipboard)
    else delete window.navigator.clipboard
  }
}

// A request that never answers used to leave the polling queue pending forever: no error, no next attempt.
{
  // Raced against a 2s stop so a transport that really hangs fails this check instead of stalling the whole run.
  const settled = await Promise.race([
    apiCall(t, 'hang', 'GET', undefined, { timeoutMs: 40 }).then(() => 'resolved', failure => failure),
    sleep(2000).then(() => 'still pending'),
  ])
  check('a request that never answers times out instead of freezing the poller (P2)',
    settled !== 'still pending' && settled !== 'resolved' && settled?.status === 0
      && settled?.details?.timeout === true && settled?.details?.unreachable === true,
    typeof settled === 'string' ? settled : JSON.stringify({ status: settled?.status, details: settled?.details, message: settled?.message }))
}
{
  // The provider's caller re-reads the current `t` on every render; it must forward interpolation values too, or the
  // timeout message literally showed `{seconds}`.
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  let settle
  const answer = new Promise(resolve => { settle = resolve })
  const CallerTimeout = () => {
    const { call } = usePanel()
    React.useEffect(() => {
      call('GET hang', { timeoutMs: 500 }).then(() => settle('resolved'), failure => settle(failure))
    }, [])
    return null
  }
  try {
    root.render(React.createElement(PanelProvider, { t }, React.createElement(CallerTimeout)))
    // Raw timer, not the compressed `sleep`: this race must outlast the real 500ms transport timeout.
    const failure = await Promise.race([answer, new Promise(resolve => setTimeout(() => resolve('still pending'), 2500))])
    const message = typeof failure === 'string' ? failure : String(failure?.message ?? '')
    check('the provider caller interpolates timeout seconds instead of printing the placeholder',
      failure && typeof failure === 'object' && failure.details?.timeout === true
        && !message.includes('{seconds}') && message.includes(String(Math.round(500 / 1000))),
      message)
  } finally { root.unmount(); host.remove() }
}
{
  // No thread selected means no request: the route used to encode `undefined` and poll `engine/thread/undefined`.
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const before = calls.length
  root.render(React.createElement(Panel.Provider,
    { value: { t, call: async () => ({}), navigate() {}, notify() {}, back() {}, backLabel: '' } },
    React.createElement(PanelState.Provider,
      { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
      React.createElement(ThreadDetail, {}))))
  await sleep(300)
  const asked = calls.slice(before)
  check('a thread detail without a selection asks for nothing (P2)',
    !asked.some(call => call.includes('thread/undefined')), JSON.stringify(asked.slice(0, 4)))
  root.unmount()
  host.remove()

  // 消息时间线 newest first: the fold keeps the newest three at the top and 展开全部 reveals older messages below.
  const timelineHost = document.createElement('div')
  document.body.appendChild(timelineHost)
  const timelineRoot = ReactDOM.createRoot(timelineHost)
  const stamp = hour => new Date(Date.UTC(2026, 0, 1, hour)).toISOString()
  const triggers = [1, 2, 3, 4, 5].map(hour => ({ id: `trg_${hour}`, at: stamp(hour), text: `第 ${hour} 条消息`,
    actor: { kind: 'human', name: '张三' }, disposition: { state: 'accepted' } }))
  timelineRoot.render(React.createElement(Panel.Provider,
    { value: { t, call: async () => ({}), navigate() {}, notify() {} } },
    React.createElement(ThreadTimeline, { triggers, decisions: [], onOpenTicket() {} })))
  await sleep(150)
  const timelineTexts = () => [...timelineHost.querySelectorAll('.sa-event-text')].map(node => node.textContent)
  const collapsedTexts = timelineTexts()
  const showAll = [...timelineHost.querySelectorAll('button')].find(node => /展开全部/.test(node.textContent))
  if (showAll) showAll.click()
  await sleep(150)
  const expandedTexts = timelineTexts()
  check('the message timeline lists the newest message first',
    collapsedTexts.length === 3 && collapsedTexts[0] === '第 5 条消息' && collapsedTexts[2] === '第 3 条消息'
      && expandedTexts.length === 5 && expandedTexts[4] === '第 1 条消息',
    JSON.stringify({ collapsedTexts, expandedTexts }))
  timelineRoot.unmount()
  timelineHost.remove()
}

// The panel's own terminal screen: the Host stream only advances when every render frame is written AND acknowledged,
// so the frame path is worth driving without a browser.
{
  const writes = []
  const fake = {
    reset: () => writes.push('reset'),
    resize: (cols, rows) => writes.push(`resize ${cols}x${rows}`),
    write: (data, done) => { writes.push(`write ${String(data).slice(0, 7)}`); done() },
  }
  const snapshot = { revision: 4, frame: { type: 'snapshot', screen: 'screen-bytes', info: { cols: 100, rows: 30 } } }
  const applied = applyRenderFrame(fake, snapshot, () => writes.push('ack 4'))
  check('a snapshot frame replaces the screen, matches the Host grid and acknowledges it',
    applied && writes.join(' | ') === 'reset | resize 100x30 | write screen- | ack 4', writes.join(' | '))
  writes.length = 0
  applyRenderFrame(fake, { revision: 5, frame: { type: 'output', data: 'later-bytes' } }, () => writes.push('ack 5'))
  check('an output frame appends without resetting the screen',
    writes.join(' | ') === 'write later-b | ack 5', writes.join(' | '))
  const grid = []
  const fitted = fitGrid({ resize: (cols, rows) => grid.push(`term ${cols}x${rows}`) },
    { proposeDimensions: () => ({ cols: 220, rows: 80 }) },
    { environment: { maxCols: 200, maxRows: 60 } },
    { resize: (cols, rows) => grid.push(`host ${cols}x${rows}`) })
  check('the emulator grid is clamped to what the Host accepts and reported back',
    fitted && grid.join(' | ') === 'term 200x60 | host 200x60', grid.join(' | '))
}

// 岗位定义（版本化）与 Agent 实例：成员页分成实例 / 岗位库 / 旧 Bot / 会话；可编辑岗位查看差异预览、停用影响与实例任务/交接。
{
  t.lang = 'zh'
  const content = (over = {}) => ({ name: '前端开发岗', summary: '实现界面', workType: 'development',
    responsibilities: '实现页面与交互', scenarios: ['新增界面'], skills: ['React'], norms: '跑构建与渲染检查',
    prompt: '按任务实现前端', delivery: '交付改动', dataScope: '工作树', backend: 'dsh', ...over })
  const roleV1 = { version: 1, digest: 'a'.repeat(64), content: content(), createdAt: nowIso, createdBy: 'u1', note: '初始', current: false }
  const roleV2 = { version: 2, digest: 'b'.repeat(64), content: content({ responsibilities: '实现页面、交互与可访问性' }),
    createdAt: nowIso, createdBy: 'u1', note: 'v2', current: true }
  const builtin = { id: 'role-builtin-reviewer', source: 'builtin', status: 'active', immutable: true, currentVersion: 1,
    current: { ...roleV1, version: 1, content: content({ name: '审阅岗', workType: 'review', summary: '只读复核' }) },
    versions: [{ ...roleV1, content: content({ name: '审阅岗', workType: 'review', summary: '只读复核' }) }], draft: null,
    name: '审阅岗', summary: '只读复核', workType: 'review', copiedFrom: null, legacyBotId: null,
    usage: { instances: 1, activeInstances: 1, inFlightTasks: 0, instanceSummaries: [
      { id: 'A-000001', name: '成员 A', status: 'idle', goalId: 'G-000001', roleVersion: 1 }] },
    canInstantiate: true, canEdit: false, canDisable: false, canEnable: false, canRemove: false, audit: [] }
  const custom = { id: 'R-000001', source: 'user', status: 'active', immutable: false, currentVersion: 2,
    current: roleV2, versions: [roleV1, roleV2],
    draft: { baseVersion: 2, content: content({ name: '前端开发岗草案' }), updatedAt: nowIso, updatedBy: 'u1', note: '', stale: false },
    name: '前端开发岗', summary: '实现界面', workType: 'development', copiedFrom: null, legacyBotId: null,
    provenance: { source: 'coordination', collaborationId: 'C-000001', planId: 'P-000001',
      coordinatorInstanceId: 'A-000009', coordinatorRunId: 'run_9', reason: '缺少前端岗位',
      usage: { status: 'unknown' } },
    billing: { status: 'pending', usage: { status: 'unknown' } },
    usage: { instances: 1, activeInstances: 1, inFlightTasks: 0, instanceSummaries: [
      { id: 'A-000001', name: '成员 A', status: 'idle', goalId: 'G-000001', roleVersion: 1 }] },
    canInstantiate: true, canEdit: true, canDisable: true, canEnable: false, canRemove: true,
    audit: [{ at: nowIso, kind: 'publish', detail: '发布岗位 v2', actor: { id: 'u1' } }] }
  const rolesPayload = { roles: [builtin, custom], builtins: [builtin.id],
    limits: { maxCustom: 32, customEnabled: 1, customDraft: 0, customDisabled: 0, customRemoved: 0, totalCustom: 1 },
    legacyBots: [{ id: 'legacy-frontend', name: '旧前端 Bot', backend: 'dsh' }], file: 'roles.json' }
  const brief = { roleId: 'role-builtin-reviewer', roleVersion: 1, roleName: '审阅岗', roleSummary: '只读复核',
    responsibilities: '只读复核候选', skills: ['AC'], delivery: '报告', dataScope: '候选', prompt: '只读复核',
    permissions: { note: '工具、数据与动作许可由执行许可控制' }, source: { kind: 'role-version', roleId: 'role-builtin-reviewer', roleVersion: 1 }, frozenAt: nowIso }
  const instanceView = { id: 'A-000001', name: '成员 A', roleId: 'role-builtin-reviewer', roleVersion: 1,
    role: { id: 'role-builtin-reviewer', name: '审阅岗', source: 'builtin', status: 'active', currentVersion: 1,
      versionExists: true, workType: 'review', summary: '只读复核', immutable: true },
    roleStatus: 'active', roleVersionSnapshot: { version: 1, digest: 'a'.repeat(64), content: content({ name: '审阅岗', workType: 'review' }) },
    scope: { goalId: 'G-000001' }, status: 'idle', backend: 'dsh', model: { provider: 'anthropic', model: 'claude' },
    effectiveBrief: brief,
    tasks: [{ id: 'T-000001', title: '复核候选', status: 'active', ticketId: 'tkt_1',
      ticket: { id: 'tkt_1', title: '复核候选', status: 'mr-open', goalId: 'G-000001' },
      runs: [{ id: 'run_1', ticketId: 'tkt_1', status: 'succeeded', backend: 'dsh', startedAt: nowIso }],
      evidenceRefs: ['gates.log'], createdAt: nowIso, updatedAt: nowIso }],
    runs: [{ id: 'run_1', ticketId: 'tkt_1', status: 'succeeded', backend: 'dsh', startedAt: nowIso }],
    handoff: null, handoffFrom: null, replacedBy: null, events: [{ at: nowIso, kind: 'created', text: '创建实例' }],
    budget: null, canRun: true, blockReason: '', createdAt: nowIso, updatedAt: nowIso }
  const instancesPayload = { instances: [instanceView],
    counts: { total: 1, planned: 0, idle: 1, running: 0, waiting: 0, handoff: 0, exited: 0, 'needs-reassignment': 0 },
    goals: [{ id: 'G-000001', title: '目标示例', state: 'active', repo: 'web' }] }
  const callsMade = []
  const call = async (route, options = {}) => {
    callsMade.push({ route, options })
    if (route === 'GET engine/roles') return JSON.parse(JSON.stringify(rolesPayload))
    if (route === 'GET engine/instances') return JSON.parse(JSON.stringify(instancesPayload))
    if (route === 'POST engine/role/:id/preview') return { valid: true, errors: [], dropped: [], truncated: [],
      diff: [{ field: 'responsibilities', before: '实现页面与交互', after: '实现页面、交互与可访问性' }],
      impact: { counts: { activeInstances: 1, inFlightTasks: 1, waitingTasks: 1 }, tasks: [
        { id: 'PT-000002', title: '在飞复核', status: 'active', instanceName: '成员 A', instanceId: 'A-000001' },
        { id: 'PT-000003', title: '等待任务', status: 'waiting', waitingReason: '等待依赖', instanceName: '成员 A', instanceId: 'A-000001' }] },
      freeze: { autoUpgrade: false, currentVersion: 2, nextVersion: 3, unchanged: false },
      baseVersion: 2 }
    if (route === 'POST engine/role/:id/version') return { ...custom, currentVersion: 3 }
    if (route === 'GET engine/role/:id/impact') return { roleId: 'R-000001', roleVersion: 2,
      counts: { activeInstances: 1, inFlightTasks: 1, waitingTasks: 1 },
      instances: [{ id: 'A-000001', name: '成员 A', status: 'idle', goalId: 'G-000001', roleVersion: 1 }],
      tasks: [{ id: 'PT-000002', title: '在飞复核', status: 'active', instanceName: '成员 A', instanceId: 'A-000001' },
        { id: 'PT-000003', title: '等待任务', status: 'waiting', waitingReason: '等待依赖', instanceName: '成员 A', instanceId: 'A-000001' }],
      alternatives: [{ id: 'role-builtin-reviewer', name: '审阅岗', workType: 'review', source: 'builtin' }], defaultsAffected: [] }
    if (route === 'POST engine/role/:id/disable') return { ...custom, status: 'disabled' }
    if (route === 'POST engine/role/:id/remove') return { role: { ...custom, status: 'removed' }, impact: {}, changed: true }
    if (route === 'POST engine/role/:id/draft') return { ...custom, draft: { baseVersion: 2, content: content(), stale: false } }
    if (route === 'POST engine/roles') return { ...custom, id: 'R-000002', status: options.body?.draft ? 'draft' : 'active' }
    if (route === 'POST engine/roles/import-legacy') return { imported: 1, drafts: 0, skipped: 0, overLimit: 0 }
    if (route === 'POST engine/instances') return { ...instanceView, id: 'A-000002', name: options.body?.name || '成员 A' }
    if (route === 'POST engine/instance/:id/action') return { ...instanceView, status: 'running' }
    return {}
  }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  const renderView = async (Component, route = { page: 'members' }) => {
    root.render(React.createElement(Panel.Provider, { value: { t, call, navigate() {}, notify() {}, back() {}, openSession() {},
      backLabel: '', route } },
    React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
      React.createElement(Component, { route }))))
    await sleep(350)
  }
  await renderView(InstancesView)
  const instancesText = host.textContent ?? ''
  check('members opens on Agent instances with role version, scope, tasks, Runs and timeline',
    /Agent 实例/.test(instancesText) && /成员 A/.test(instancesText) && /审阅岗 · v1/.test(instancesText)
      && /复核候选/.test(instancesText) && /run_1/.test(instancesText) && /创建实例/.test(instancesText),
    instancesText.slice(0, 300))
  {
    const filterGrid = host.querySelector('.sa-instance-filters')
    const filterSelects = filterGrid?.querySelectorAll('select') ?? []
    check('instance filters place the three selects on one row',
      Boolean(filterGrid?.classList.contains('sa-field-grid')) && filterSelects.length === 3
        && /\.sa-field-grid\.sa-instance-filters \{[^}]*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/.test(PANEL_CSS),
      `${filterSelects.length} selects · ${filterGrid?.className ?? 'no filter grid'}`)
  }
  const briefButton = [...host.querySelectorAll('button')].find(node => /查看有效执行说明/.test(node.textContent ?? ''))
  briefButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(150)
  const briefText = host.querySelector('.sa-modal')?.textContent ?? ''
  check('instance effective brief shows frozen role version, permissions boundary and source',
    /有效执行说明/.test(briefText) && /只读复核候选/.test(briefText) && /许可/.test(briefText) && /role-builtin-reviewer/.test(briefText),
    briefText.slice(0, 260))
  host.querySelector('.sa-modal-close')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  const addTaskButton = [...host.querySelectorAll('button')].find(node => /添加任务/.test(node.textContent ?? ''))
  addTaskButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(150)
  const taskTitle = host.querySelector('.sa-modal input')
  if (taskTitle) {
    const key = Object.keys(taskTitle).find(name => name.startsWith('__reactProps'))
    taskTitle[key].onChange({ target: { value: '新任务' } })
  }
  await sleep(120)
  const taskSubmit = [...(host.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])]
    .filter(node => (node.textContent ?? '').trim() === '添加任务').at(-1)
  taskSubmit?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(180)
  check('adding an instance task posts task.add',
    callsMade.some(item => item.route === 'POST engine/instance/:id/action' && item.options?.body?.action === 'task.add'
      && item.options?.body?.payload?.title === '新任务'), JSON.stringify(callsMade.slice(-3)))
  host.querySelector('.sa-modal-close')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(100)
  await renderView(RolesLibrary)
  const rolesText = host.textContent ?? ''
  const customRow = [...host.querySelectorAll('.sa-bot-row')].find(node => /前端开发岗/.test(node.textContent ?? ''))
  customRow?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  const customRoleText = host.textContent ?? ''
  check('role library shows role sources, versions, draft warning and usage',
    /岗位库/.test(rolesText) && /前端开发岗/.test(rolesText) && /审阅岗/.test(rolesText)
      && /未发布草案/.test(customRoleText) && /使用与实例/.test(customRoleText)
      && /版本历史/.test(customRoleText) && /用户创建/.test(customRoleText)
      && /run_9/.test(customRoleText) && /未知（未上报）/.test(customRoleText), customRoleText.slice(0, 320))
  const roleRows = [...host.querySelectorAll('.sa-bot-nav .sa-bot-row')].map(node => node.textContent ?? '')
  check('role library rows omit the redundant active-instance count from the usage line',
    roleRows.length > 0 && roleRows.every(line => !line.includes('在用'))
      && roleRows.some(line => /个实例/.test(line) && /在飞任务/.test(line)),
    roleRows.slice(0, 2).join(' | '))
  const editButton = [...host.querySelectorAll('button')].find(node => /编辑 \/ 新版本/.test(node.textContent ?? ''))
  editButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const editor = host.querySelector('.sa-modal')
  const textarea = [...(editor?.querySelectorAll('textarea') ?? [])][0]
  if (textarea) {
    const key = Object.keys(textarea).find(name => name.startsWith('__reactProps'))
    textarea[key].onChange({ target: { value: '新的职责说明' } })
  }
  await sleep(120)
  const previewButton = [...(host.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])].find(node => /预览变更与影响/.test(node.textContent ?? ''))
  previewButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const previewText = host.querySelector('.sa-modal')?.textContent ?? ''
  check('role version preview shows field diff and affected instance impact',
    /变更预览/.test(previewText) && /职责/.test(previewText) && /实现页面与交互/.test(previewText)
      && /实现页面、交互与可访问性/.test(previewText) && /受影响实例/.test(previewText)
      && /在飞复核/.test(previewText) && /等待任务/.test(previewText)
      && /不会静默升级旧实例/.test(previewText),
    previewText.slice(-300))
  const publishButton = [...(host.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])].find(node => /发布新版本/.test(node.textContent ?? ''))
  publishButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  check('publishing a role version sends expectedVersion and the edited content',
    callsMade.some(item => item.route === 'POST engine/role/:id/version' && item.options?.id === 'R-000001'
      && item.options?.body?.expectedVersion === 2 && item.options?.body?.content?.responsibilities === '新的职责说明'),
    JSON.stringify(callsMade.slice(-4)))
  host.querySelector('.sa-modal-close')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  const builtinRow = [...host.querySelectorAll('.sa-bot-row')].find(node => /审阅岗/.test(node.textContent ?? ''))
  builtinRow?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  const builtinButtons = [...host.querySelectorAll('.sa-role-detail button')].map(node => (node.textContent ?? '').trim())
  check('built-in role is read-only and offers Copy as role',
    builtinButtons.some(text => /以此创建岗位/.test(text)) && !builtinButtons.some(text => /编辑 \/ 新版本/.test(text)),
    builtinButtons.join('|'))
  const customRowAgain = [...host.querySelectorAll('.sa-bot-row')].find(node => /前端开发岗/.test(node.textContent ?? ''))
  customRowAgain?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(220)
  const disableButton = [...host.querySelectorAll('.sa-role-detail button')].find(node => /停用岗位/.test(node.textContent ?? ''))
  disableButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(220)
  const impactText = host.querySelector('.sa-modal')?.textContent ?? ''
  check('role disable opens impact preview with affected instances and alternatives',
    /确认停用岗位/.test(impactText) && /在用实例 1 个/.test(impactText) && /成员 A/.test(impactText) && /审阅岗/.test(impactText)
      && /在飞复核/.test(impactText) && /等待任务/.test(impactText) && /不会静默升级旧实例/.test(impactText),
    impactText.slice(0, 260))
  const impactConfirm = [...(host.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])].find(node => /确认停用/.test(node.textContent ?? ''))
  impactConfirm?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  check('confirming role disable sends confirm=true and expectedVersion',
    callsMade.some(item => item.route === 'POST engine/role/:id/disable' && item.options?.body?.confirm === true
      && item.options?.body?.expectedVersion === 2),
    JSON.stringify(callsMade.slice(-3)))
  root.unmount()
  host.remove()
  t.lang = 'zh'
}

// 协同与协调者：协同单元、专职协调者、初始/修订计划采纳、事件唤醒、建议与结论包。
{
  t.lang = 'zh'
  const coordinator = { id: 'A-000001', name: '协同协调者', roleId: 'role-builtin-coordinator', roleVersion: 1,
    role: { id: 'role-builtin-coordinator', name: '协同协调岗', status: 'active', workType: 'coordination' },
    roleStatus: 'active', status: 'idle', scope: { goalId: 'G-000001', collaborationId: 'C-000001' }, handoff: null,
    runs: [{ id: 'RUN-000001', status: 'succeeded', action: 'note', startedAt: nowIso, finishedAt: nowIso,
      usage: { total_tokens: 42 } }] }
  const planTasks = [
    { id: 'PT-000001', title: '调查现状与约束', description: '梳理现状与约束', roleId: 'role-builtin-investigator',
      roleName: '调查岗', roleVersion: 1, instanceId: 'A-000002', instanceTaskId: 'T-000001', instanceName: '调查员',
      status: 'ready', dependsOn: [], requiredOutputs: ['调查结论'] },
    { id: 'PT-000002', title: '实现改动', description: '实现并验证', roleId: 'R-000001',
      roleName: '前端开发岗', roleVersion: 2, instanceId: 'A-000003', instanceTaskId: 'T-000002', instanceName: '开发员',
      status: 'active', dependsOn: ['PT-000001'], requiredOutputs: ['改动与验证证据'] },
    { id: 'PT-000003', title: '独立复核', description: '独立复核产物', roleId: 'role-builtin-reviewer',
      roleName: '审阅岗', roleVersion: 1, instanceId: 'A-000004', instanceTaskId: 'T-000003', instanceName: '审阅员',
      status: 'waiting', dependsOn: ['PT-000002'], requiredOutputs: ['复核结论'] },
  ]
  const currentPlan = { id: 'P-000001', revision: 1, status: 'adopted', changeClass: 'initial',
    title: '初始团队与计划', summary: '调查→实现→独立复核', rationale: '先调查再实现，独立复核不兼任实现', tasks: planTasks }
  const proposedPlan = { id: 'P-000002', revision: 2, status: 'proposed', changeClass: 'ordinary',
    title: '补充只读调查', summary: '新增只读调查', rationale: '只增加只读调查',
    newRoles: [{ key: 'role1', roleId: 'R-000002', reused: false, reason: '缺少只读复核',
      content: { name: '只读复核岗' },
      provenance: { source: 'coordination', collaborationId: 'C-000001', planId: 'P-000002',
        coordinatorInstanceId: 'A-000001', coordinatorRunId: 'RUN-000001', usage: { status: 'unknown' } } },
    { key: 'role2', roleId: 'R-000001', reused: true, reason: '复用前端开发岗' }], tasks: [...planTasks,
      { id: 'PT-000004', title: '补充风险调查', roleId: 'role-builtin-investigator', roleName: '调查岗',
        roleVersion: 1, instanceName: null, status: 'planned', dependsOn: ['PT-000003'], requiredOutputs: ['风险清单'] }] }
  const pendingEvent = { id: 'EV-000001', kind: 'task.succeeded', payload: { taskId: 'PT-000001', title: '调查现状与约束' },
    status: 'pending', occurrences: 1, at: nowIso, updatedAt: nowIso }
  const collab = { id: 'C-000001', goalId: 'G-000001', goal: { id: 'G-000001', title: '目标示例', state: 'active' },
    title: '前端改造协同', objective: '完成前端改造', status: 'active', coordinatorInstanceId: 'A-000001',
    coordinator, coordinatorUnavailable: false, coordinatorNote: '', policy: { autoAdopt: [], autoWake: false },
    budget: { usedTokens: 42, maxTokens: 200, usedRuns: 1, maxRuns: 10 },
    currentPlanId: currentPlan.id, currentPlanRevision: 1, currentPlan, proposedPlans: [proposedPlan], plans: [currentPlan, proposedPlan],
    pendingEvents: [pendingEvent], events: [pendingEvent, { id: 'EV-000002', kind: 'plan.adopted', payload: { planId: 'P-000001' },
      status: 'done', at: nowIso, updatedAt: nowIso }],
    wakeups: [], runningWakeup: null,
    suggestions: [{ id: 'SG-000001', instanceId: 'A-000003', kind: 'reinforce', note: '补充测试人手', status: 'open', at: nowIso }],
    messages: [{ id: 'M-000001', fromInstanceId: 'A-000002', kind: 'observation', taskId: 'PT-000001',
      body: '接口返回与预期不一致', status: 'recorded', at: nowIso },
    { id: 'M-000002', fromInstanceId: 'A-000003', kind: 'question', taskId: 'PT-000002',
      body: '需要确认基准版本吗？', status: 'open', at: nowIso },
    { id: 'M-000003', fromInstanceId: 'A-000002', toInstanceId: 'A-000003', kind: 'question', taskId: 'PT-000002',
      expectedAction: '补充接口回归测试', evidenceRefs: ['artifact:design.md'], body: '请补充接口回归测试并回报结果',
      status: 'replied', at: nowIso, replyIds: ['M-000005'],
      snapshot: { seq: 3, planRevision: 1, taskSnapshot: { id: 'PT-000002', title: '实现改动' } },
      receipts: [{ instanceId: 'A-000003', deliveryStatus: 'delivered', deliveredAt: nowIso, readAt: nowIso,
        repliedAt: nowIso, resolvedAt: null }] },
    { id: 'M-000004', fromInstanceId: 'A-000004', toInstanceId: 'A-000002', kind: 'note', taskId: 'PT-000001',
      expectedAction: '确认缺失证据', evidenceRefs: ['file:report.md'], body: '请确认缺失证据', status: 'open', at: nowIso,
      snapshot: { seq: 4, planRevision: 1, taskSnapshot: { id: 'PT-000001', title: '调查现状与约束' } },
      receipts: [{ instanceId: 'A-000002', deliveryStatus: 'failed', deliveredAt: null, readAt: null,
        repliedAt: null, resolvedAt: null, lastDeliveryError: '实例不可用' }] },
    { id: 'M-000005', fromInstanceId: 'A-000003', toInstanceId: 'A-000002', kind: 'answer', taskId: 'PT-000002',
      replyTo: 'M-000003', evidenceRefs: ['artifact:test.log'], actionResult: '已补充 3 个回归测试并全部通过',
      body: '回归测试已补充', status: 'recorded', at: nowIso,
      snapshot: { seq: 5, planRevision: 1, taskSnapshot: { id: 'PT-000002', title: '实现改动' } },
      receipts: [{ instanceId: 'A-000002', deliveryStatus: 'delivered', deliveredAt: nowIso, readAt: null,
        repliedAt: null, resolvedAt: null }] }],
    messageGaps: [[6, 7]],
    conclusions: [], latestConclusion: null, createdAt: nowIso, updatedAt: nowIso,
    capabilities: { canProposePlan: true, canWake: true, canReplaceCoordinator: true, canSubmitConclusion: true, canClose: true } }
  const collabPayload = { collaborations: [collab],
    goals: [{ id: 'G-000001', title: '目标示例', state: 'active', repo: 'web' }],
    roles: [
      { id: 'role-builtin-coordinator', name: '协同协调岗', source: 'builtin', workType: 'coordination', currentVersion: 1, summary: '协调' },
      { id: 'role-builtin-investigator', name: '调查岗', source: 'builtin', workType: 'investigation', currentVersion: 1, summary: '调查' },
      { id: 'role-builtin-reviewer', name: '审阅岗', source: 'builtin', workType: 'review', currentVersion: 1, summary: '复核' },
      { id: 'R-000001', name: '前端开发岗', source: 'user', workType: 'development', currentVersion: 2, summary: '实现' },
    ] }
  const callsMade = []
  const call = async (route, options = {}) => {
    callsMade.push({ route, options })
    if (route === 'GET engine/collaborations') return JSON.parse(JSON.stringify(collabPayload))
    if (route === 'POST engine/collaboration/:id/action') return JSON.parse(JSON.stringify({ ...collab,
      autoAdopted: false, proposedPlan, submittedConclusion: { id: 'CN-000001', status: 'submitted' },
      runningWakeup: { id: 'WK-000001', eventIds: ['EV-000001'] } }))
    return {}
  }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOM.createRoot(host)
  root.render(React.createElement(Panel.Provider, { value: { t, call, navigate() {}, notify() {}, back() {}, openSession() {},
    backLabel: '', route: { page: 'members', member: 'collaborations' } } },
  React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
    React.createElement(CollaborationsView, { route: {} }))))
  await sleep(400)
  const text = host.textContent ?? ''
  check('collaboration view shows coordinator, current and proposed plans, events and suggestions',
    /协同与协调者/.test(text) && /前端改造协同/.test(text) && /协同协调岗/.test(text)
      && /当前计划 r1/.test(text) && /实现改动/.test(text) && /开发员/.test(text)
      && /待采纳计划 r2/.test(text) && /补充风险调查/.test(text) && /成员建议/.test(text)
      && /补充测试人手/.test(text) && /待处理 1 项/.test(text)
      && /成员交流/.test(text) && /接口返回与预期不一致/.test(text) && /等待前置/.test(text), text.slice(0, 360))
  check('proposed plan lists role drafts with reuse, provenance, usage and unpublished warning',
    /只读复核岗/.test(text) && /复用既有岗位\/草案/.test(text) && /新建岗位草案/.test(text)
      && /RUN-000001/.test(text) && /未知（未上报）/.test(text) && /草案未采纳前不会发布岗位、创建实例或启动执行/.test(text),
    text.slice(0, 500))
  check('UC-COLLAB-GOAL-SYNC collaboration view shows coordinator run status, token usage and budget',
    /协调者运行与用量/.test(text) && /RUN-000001/.test(text) && /已完成/.test(text)
      && /42 tokens/.test(text) && /用量：42 tokens · 运行 1 \/ 10/.test(text)
      && /实例任务 T-000002/.test(text), text.slice(0, 500))
  const targetedRow = host.querySelector('[data-message-id="M-000003"]')
  const targetedText = targetedRow?.textContent ?? ''
  const stageText = (row, name) => row?.querySelector(`[data-receipt-stage="${name}"]`)?.textContent ?? ''
  check('AC-TARGETED-MESSAGE-03 targeted message shows recipient instance, task, expected action, evidence and snapshot',
    /接收实例: 开发员 \(A-000003\)/.test(targetedText) && /任务 PT-000002/.test(targetedText)
      && /期望动作: 补充接口回归测试/.test(targetedText) && /证据引用/.test(targetedText) && /artifact:design\.md/.test(targetedText)
      && /版本快照: seq 3 · r1 · PT-000002 实现改动/.test(targetedText),
    targetedText.slice(0, 500))
  check('AC-TARGETED-MESSAGE-03 receipt stages show delivered/read/replied with times and leave resolved unreached',
    /已投递/.test(stageText(targetedRow, 'delivered')) && !/未发生/.test(stageText(targetedRow, 'delivered'))
      && /已读/.test(stageText(targetedRow, 'read')) && !/未发生/.test(stageText(targetedRow, 'read'))
      && /已回应/.test(stageText(targetedRow, 'replied')) && !/未发生/.test(stageText(targetedRow, 'replied'))
      && /已解决: 未发生/.test(stageText(targetedRow, 'resolved')),
    JSON.stringify(['delivered', 'read', 'replied', 'resolved'].map(name => stageText(targetedRow, name))))
  const failedRow = host.querySelector('[data-message-id="M-000004"]')
  const failedText = failedRow?.textContent ?? ''
  check('AC-TARGETED-MESSAGE-03 failed delivery shows failure reason and retry action',
    /投递失败 · 实例不可用/.test(failedText) && [...(failedRow?.querySelectorAll('button') ?? [])].some(button => /重试投递/.test(button.textContent ?? '')),
    failedText.slice(0, 400))
  const replyRow = host.querySelector('[data-message-id="M-000005"]')
  check('AC-TARGETED-MESSAGE-03 reply links back to original message and original links to reply',
    /关联原消息/.test(replyRow?.textContent ?? '') && /动作结果: 已补充 3 个回归测试并全部通过/.test(replyRow?.textContent ?? '')
      && [...(replyRow?.querySelectorAll('button') ?? [])].some(button => /M-000003/.test(button.textContent ?? ''))
      && [...(targetedRow?.querySelectorAll('button') ?? [])].some(button => /M-000005/.test(button.textContent ?? '')),
    `${replyRow?.textContent?.slice(0, 200)} | ${targetedRow?.textContent?.slice(0, 200)}`)
  check('AC-TARGETED-MESSAGE-03 message gaps offer backfill control',
    /缺失序号区间: 6–7/.test(text) && [...host.querySelectorAll('button')].some(button => /补读 6–7/.test(button.textContent ?? '')),
    text.slice(-300))
  ;[...host.querySelectorAll('button')].find(button => /补读 6–7/.test(button.textContent ?? ''))
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(220)
  const backfillCall = callsMade.find(item => item.options?.body?.action === 'message.backfill')
  check('AC-TARGETED-MESSAGE-03 backfill button posts the missing seq range',
    backfillCall?.options?.body?.payload?.fromSeq === 6 && backfillCall?.options?.body?.payload?.toSeq === 7,
    JSON.stringify(backfillCall?.options?.body ?? {}))
  const replyButton = [...(targetedRow?.querySelectorAll('button') ?? [])].find(button => button.textContent === '回应')
  replyButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(180)
  const replyModalText = host.querySelector('.sa-modal')?.textContent ?? ''
  const replySubmit = [...(host.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])]
    .find(button => button.textContent === '发送')
  check('AC-TARGETED-MESSAGE-03 reply modal asks for evidence and action result and disables submit until filled',
    /回应定向消息/.test(replyModalText) && /回应证据引用/.test(replyModalText) && /期望动作结果/.test(replyModalText)
      && /同时标记原消息已解决/.test(replyModalText) && replySubmit?.disabled === true,
    replyModalText.slice(0, 300))
  ;[...(host.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])].find(button => button.textContent === '取消')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(120)
  const targetedResolveButton = [...(failedRow?.querySelectorAll('button') ?? [])]
    .find(button => /标记已解决/.test(button.textContent ?? ''))
  targetedResolveButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(220)
  const targetedResolveCall = callsMade.filter(item => item.route === 'POST engine/collaboration/:id/action'
    && item.options?.body?.action === 'message.resolve').at(-1)
  check('AC-TARGETED-MESSAGE-03 resolving a targeted message identifies the recipient instance',
    targetedResolveCall?.options?.body?.payload?.messageId === 'M-000004'
      && targetedResolveCall?.options?.body?.payload?.instanceId === 'A-000002',
    JSON.stringify(targetedResolveCall?.options?.body?.payload ?? {}))
  const taskSelect = host.querySelector('.sa-plan-tasks .sa-plan-task select')
  if (taskSelect) {
    taskSelect.value = 'stopped'
    taskSelect.dispatchEvent(new window.Event('change', { bubbles: true }))
  }
  await sleep(150)
  const cancelDialog = host.querySelector('.sa-modal')
  const saveCancellation = () => [...(cancelDialog?.querySelectorAll('button') ?? [])]
    .find(button => button.textContent === '记录取消说明')
  check('AC-020 cancellation requires both reason and impact before submission',
    saveCancellation()?.disabled && !callsMade.some(item => item.options?.body?.action === 'task.update'),
    cancelDialog?.textContent)
  for (const [index, input] of [...(cancelDialog?.querySelectorAll('input') ?? [])].entries()) {
    const key = Object.keys(input).find(name => name.startsWith('__reactProps'))
    input[key].onChange({ target: { value: index === 0 ? '重复调查' : '主任务覆盖' } })
    await sleep(60)
  }
  saveCancellation()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  const cancellation = callsMade.find(item => item.options?.body?.action === 'task.update')?.options.body.payload
  check('AC-020 cancellation posts task, plan, reason and impact together',
    cancellation?.taskId === 'PT-000001' && cancellation.planId === currentPlan.id && cancellation.status === 'stopped'
      && cancellation.cancellationReason === '重复调查' && cancellation.cancellationImpact === '主任务覆盖',
    JSON.stringify(cancellation))
  const autoDispatchLabel = [...host.querySelectorAll('.sa-role-detail label.sa-check')]
    .find(node => /自动把就绪任务转为工单/.test(node.textContent ?? ''))
  autoDispatchLabel?.querySelector('input')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  check('collaboration autonomy policies can be toggled from the UI',
    callsMade.some(item => item.route === 'POST engine/collaboration/:id/action'
      && item.options?.body?.action === 'policy.set'
      && item.options?.body?.payload?.autoDispatch === true), JSON.stringify(callsMade.slice(-3)))
  const dispatchButton = [...host.querySelectorAll('.sa-role-detail button')].find(node => /转为工单/.test(node.textContent ?? ''))
  dispatchButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  check('ready plan task can be dispatched to a real Ticket from the UI',
    callsMade.some(item => item.route === 'POST engine/collaboration/:id/action'
      && item.options?.body?.action === 'task.dispatch'
      && item.options?.body?.payload?.taskId === 'PT-000001'
      && item.options?.body?.payload?.run === true), JSON.stringify(callsMade.slice(-3)))
  const resolveButton = [...host.querySelectorAll('.sa-role-detail button')].find(node => /标记已解决/.test(node.textContent ?? ''))
  resolveButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  check('open member question can be resolved from the UI',
    callsMade.some(item => item.route === 'POST engine/collaboration/:id/action'
      && item.options?.body?.action === 'message.resolve'
      && item.options?.body?.payload?.messageId === 'M-000002'), JSON.stringify(callsMade.slice(-3)))
  const adoptButton = [...host.querySelectorAll('.sa-role-detail button')].find(node => /采纳计划/.test(node.textContent ?? ''))
  adoptButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  check('adopting a proposed plan posts plan.adopt with the plan id',
    callsMade.some(item => item.route === 'POST engine/collaboration/:id/action'
      && item.options?.body?.action === 'plan.adopt' && item.options?.body?.payload?.planId === 'P-000002'),
    JSON.stringify(callsMade.slice(-3)))
  const requestChangesButton = [...host.querySelectorAll('.sa-role-detail button')]
    .find(node => /要求修改/.test(node.textContent ?? ''))
  requestChangesButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(180)
  const changesDialog = host.querySelector('.sa-modal')
  const changesSubmit = [...(changesDialog?.querySelectorAll('button') ?? [])]
    .find(button => /提交修改要求/.test(button.textContent ?? ''))
  const changesArea = changesDialog?.querySelector('textarea')
  check('AC-OCTO-PLAN-REPLY-01 plan request-changes modal requires a reason before submit',
    /要求修改计划/.test(changesDialog?.textContent ?? '') && /修改理由（必填）/.test(changesDialog?.textContent ?? '')
      && changesArea?.getAttribute('aria-required') === 'true' && changesSubmit?.disabled === true,
    changesDialog?.textContent?.slice(0, 200))
  const longReason = '请补充接口回归与边界用例并说明依赖变更的兼容策略；'.repeat(12)
  const changesPropsKey = changesArea
    ? Object.keys(changesArea).find(name => name.startsWith('__reactProps')) : undefined
  if (changesArea && changesPropsKey) {
    changesArea[changesPropsKey].onChange({ target: { value: longReason } })
    await sleep(80)
  }
  const changesSubmitReady = [...(changesDialog?.querySelectorAll('button') ?? [])]
    .find(button => /提交修改要求/.test(button.textContent ?? ''))
  check('AC-OCTO-PLAN-REPLY-01 long reason enables request-changes submit',
    changesSubmitReady?.disabled === false && changesArea?.value === longReason,
    String(changesArea?.value?.length ?? 0))
  changesSubmitReady?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  const reviseCall = callsMade.filter(item => item.route === 'POST engine/collaboration/:id/action'
    && item.options?.body?.action === 'plan.revise').at(-1)
  const planNoticeNode = host.querySelector('[data-plan-notice]')
  check('AC-OCTO-PLAN-REPLY-01 request-changes posts plan.revise with plan id, reason, requestId and announces result',
    reviseCall?.options?.body?.payload?.planId === 'P-000002'
      && reviseCall?.options?.body?.payload?.reason === longReason.trim()
      && typeof reviseCall?.options?.body?.payload?.requestId === 'string'
      && reviseCall.options.body.payload.requestId.length > 0
      && planNoticeNode?.getAttribute('role') === 'status'
      && planNoticeNode?.getAttribute('aria-live') === 'polite'
      && /已登记修改意见/.test(planNoticeNode?.textContent ?? ''),
    JSON.stringify({ payload: reviseCall?.options?.body?.payload, notice: planNoticeNode?.textContent }))
  const reviseButton = [...host.querySelectorAll('.sa-role-detail button')].find(node => /提出计划修订/.test(node.textContent ?? ''))
  reviseButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(200)
  const editor = host.querySelector('.sa-modal')
  const editorValues = [...(editor?.querySelectorAll('input') ?? [])].map(input => input.value)
  check('plan editor prefills existing tasks with ids and dependencies',
    /起草 \/ 修订计划/.test(editor?.textContent ?? '')
      && editorValues.includes('调查现状与约束') && editorValues.includes('实现改动') && editorValues.includes('t1')
      && /PT-000001/.test(editor?.textContent ?? '') && /PT-000002/.test(editor?.textContent ?? ''),
    JSON.stringify(editorValues) + (editor?.textContent ?? '').slice(0, 160))
  const proposeButton = [...(editor?.querySelectorAll('button') ?? [])].filter(node => /提出计划/.test(node.textContent ?? '')).at(-1)
  proposeButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  check('submitting a plan revision includes existing task ids and produced outputs',
    callsMade.some(item => item.route === 'POST engine/collaboration/:id/action' && item.options?.body?.action === 'plan.propose'
      && item.options?.body?.payload?.tasks?.length === 3
      && item.options?.body?.payload?.tasks?.[0]?.id === 'PT-000001'
      && item.options?.body?.payload?.tasks?.[0]?.dependsOn?.length === 0
      && item.options?.body?.payload?.tasks?.[1]?.dependsOn?.[0] === 't1'),
    JSON.stringify(callsMade.slice(-3)))
  await sleep(150)
  const reviseAgain = [...host.querySelectorAll('.sa-role-detail button')].find(node => /提出计划修订/.test(node.textContent ?? ''))
  reviseAgain?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(180)
  const addRoleButton = [...(host.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])].find(node => /添加新岗位草案/.test(node.textContent ?? ''))
  addRoleButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(180)
  const roleDraftText = host.querySelector('.sa-modal')?.textContent ?? ''
  const roleDraftRow = [...(host.querySelector('.sa-modal')?.querySelectorAll('.sa-plan-editor-row') ?? [])].at(-1)
  const roleNameInput = roleDraftRow?.querySelector('input')
  if (roleNameInput) {
    const key = Object.keys(roleNameInput).find(name => name.startsWith('__reactProps'))
    roleNameInput[key].onChange({ target: { value: '验证岗' } })
  }
  await sleep(120)
  check('plan editor can add a new role draft with content fields',
    /新岗位草案/.test(roleDraftText) && /新岗位名称/.test(roleDraftText) && /添加新岗位草案/.test(roleDraftText),
    roleDraftText.slice(-260))
  const cancelModal = [...(host.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])].find(node => /取消/.test(node.textContent ?? ''))
  cancelModal?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(150)
  const wakeButton = [...host.querySelectorAll('.sa-role-detail button')].find(node => /唤醒协调者/.test(node.textContent ?? ''))
  wakeButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  check('waking the coordinator posts coordinator.wake', callsMade.some(item => item.route === 'POST engine/collaboration/:id/action'
    && item.options?.body?.action === 'coordinator.wake'), JSON.stringify(callsMade.slice(-3)))
  const replaceButton = [...host.querySelectorAll('.sa-role-detail button')].find(node => /替换协调者/.test(node.textContent ?? ''))
  replaceButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(180)
  const replaceModal = host.querySelector('.sa-modal')
  const replaceSubmit = [...(replaceModal?.querySelectorAll('button') ?? [])].find(node => /确认替换/.test(node.textContent ?? ''))
  replaceSubmit?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  check('replacing the coordinator posts coordinator.replace',
    callsMade.some(item => item.route === 'POST engine/collaboration/:id/action'
      && item.options?.body?.action === 'coordinator.replace'), JSON.stringify(callsMade.slice(-3)))
  const suggestButton = [...host.querySelectorAll('.sa-role-detail button')].find(node => /提出建议/.test(node.textContent ?? ''))
  suggestButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(180)
  const suggestModal = host.querySelector('.sa-modal')
  const suggestTextarea = suggestModal?.querySelector('textarea')
  if (suggestTextarea) {
    const key = Object.keys(suggestTextarea).find(name => name.startsWith('__reactProps'))
    suggestTextarea[key].onChange({ target: { value: '建议增加测试人手' } })
  }
  await sleep(120)
  const suggestSubmit = [...(host.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])].find(node => /提交建议/.test(node.textContent ?? ''))
  suggestSubmit?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  check('adding a member suggestion posts suggestion.add with the note',
    callsMade.some(item => item.route === 'POST engine/collaboration/:id/action' && item.options?.body?.action === 'suggestion.add'
      && item.options?.body?.payload?.note === '建议增加测试人手'), JSON.stringify(callsMade.slice(-3)))
  const messageButton = [...host.querySelectorAll('.sa-role-detail button')].find(node => /发言 \/ 提问/.test(node.textContent ?? ''))
  messageButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(180)
  const messageModal = host.querySelector('.sa-modal')
  const messageBody = messageModal?.querySelector('textarea')
  if (messageBody) {
    const key = Object.keys(messageBody).find(name => name.startsWith('__reactProps'))
    messageBody[key].onChange({ target: { value: '我这边也复现了同样现象' } })
  }
  await sleep(120)
  const messageSubmit = [...(host.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])].find(node => /发送/.test(node.textContent ?? ''))
  messageSubmit?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  check('sending a direct member message posts message.add without a task requirement',
    callsMade.some(item => item.route === 'POST engine/collaboration/:id/action' && item.options?.body?.action === 'message.add'
      && item.options?.body?.payload?.body === '我这边也复现了同样现象'), JSON.stringify(callsMade.slice(-3)))
  const conclusionButton = [...host.querySelectorAll('.sa-role-detail button')].find(node => /提交结论包/.test(node.textContent ?? ''))
  conclusionButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(180)
  const conclusionModal = host.querySelector('.sa-modal')
  check('conclusion dialog exposes the extended package fields and required-output deliverables',
    /设计选择/.test(conclusionModal?.textContent ?? '') && /影响范围/.test(conclusionModal?.textContent ?? '')
      && /验证方法/.test(conclusionModal?.textContent ?? '') && /后继任务/.test(conclusionModal?.textContent ?? '')
      && /必需产物交付/.test(conclusionModal?.textContent ?? '') && /待解决问题/.test(conclusionModal?.textContent ?? '')
      && /涉及 AC/.test(conclusionModal?.textContent ?? '')
      && /结构化主张/.test(conclusionModal?.textContent ?? '')
      && /验证责任方/.test(conclusionModal?.textContent ?? ''),
    (conclusionModal?.textContent ?? '').slice(0, 260))
  const conclusionSummary = conclusionModal?.querySelector('textarea')
  if (conclusionSummary) {
    const key = Object.keys(conclusionSummary).find(name => name.startsWith('__reactProps'))
    conclusionSummary[key].onChange({ target: { value: '完成前端改造并通过独立复核' } })
  }
  const claimsField = [...(conclusionModal?.querySelectorAll('label') ?? [])]
    .find(node => /结构化主张/.test(node.querySelector('span')?.textContent ?? ''))
  const claimsArea = claimsField?.querySelector('textarea')
  const claimDigest = 'a'.repeat(64)
  if (claimsArea) {
    const key = Object.keys(claimsArea).find(name => name.startsWith('__reactProps'))
    claimsArea[key].onChange({ target: { value:
      `verified | 缓存降延迟 | | verifier-b | artifact:experiment.log | ${claimDigest} | 128 | 2026-12-20T00:00:00.000Z | G-000001` } })
  }
  await sleep(120)
  const conclusionSubmit = [...(host.querySelector('.sa-modal')?.querySelectorAll('button') ?? [])].filter(node => /提交结论包/.test(node.textContent ?? '')).at(-1)
  conclusionSubmit?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  check('submitting a conclusion package posts conclusion.submit with the summary',
    callsMade.some(item => item.route === 'POST engine/collaboration/:id/action' && item.options?.body?.action === 'conclusion.submit'
      && item.options?.body?.payload?.planId === currentPlan.id
      && ['designChoices', 'impact', 'verification', 'nextSteps', 'deliverables', 'problems', 'options', 'acIds', 'risks', 'steps']
        .every(key => Array.isArray(item.options.body.payload[key]))
      && item.options?.body?.payload?.summary === '完成前端改造并通过独立复核'), JSON.stringify(callsMade.slice(-3)))
  const claimPayload = callsMade.filter(item => item.options?.body?.action === 'conclusion.submit').at(-1)
    ?.options?.body?.payload?.claims?.[0]
  check('conclusion structured claim line carries artifact digest, bytes, recordedAt and goalId',
    claimPayload?.kind === 'verified' && claimPayload?.target === 'G-000001'
      && claimPayload?.verifierRole === 'verifier-b'
      && claimPayload?.evidence?.[0]?.ref === 'artifact:experiment.log'
      && claimPayload?.evidence?.[0]?.sha256 === claimDigest
      && claimPayload?.evidence?.[0]?.bytes === 128
      && claimPayload?.evidence?.[0]?.recordedAt === '2026-12-20T00:00:00.000Z'
      && claimPayload?.evidence?.[0]?.goalId === 'G-000001',
    JSON.stringify(claimPayload))
  root.unmount()
  host.remove()
  t.lang = 'zh'
}

// UC-STALE-DECISION: 协同工作区只读迟到归档、409 保留草稿、清除旧勾选、刷新与手动重试。
{
  t.lang = 'zh'
  const staleTasks = [{ id: 'PT-000001', title: '实现改动', description: '实现', roleId: 'role-builtin-developer',
    roleName: '开发岗', roleVersion: 1, instanceId: 'A-000003', instanceName: '开发员', status: 'active',
    dependsOn: [], requiredOutputs: [] }]
  const oldPlan = { id: 'P-000009', revision: 1, status: 'superseded', changeClass: 'initial',
    title: '旧计划', summary: '旧', rationale: '', tasks: staleTasks }
  const newPlan = { id: 'P-000010', revision: 2, status: 'adopted', changeClass: 'ordinary',
    title: '新计划', summary: '新', rationale: '', tasks: staleTasks }
  const staleMessage = { id: 'M-000010', fromInstanceId: 'A-000002', toInstanceId: 'A-000003', kind: 'question',
    taskId: 'PT-000001', expectedAction: '补充回归测试', evidenceRefs: ['artifact:design.md'],
    body: '请补充回归测试', status: 'open', at: nowIso,
    snapshot: { seq: 1, planRevision: 2, taskSnapshot: { id: 'PT-000001', title: '实现改动' } }, receipts: [] }
  const archiveRows = [
    { id: 'SD-1', key: 'k1', scope: 'goal', goalId: 'G-000001', target: 'old0001',
      version: { contractRevision: 1, target: 'old0001', planRevision: 1 }, currentVersion: { planRevision: 2 },
      inputKind: 'response', requestId: 'R-1', reasonCode: 'plan-superseded', reason: '计划修订已被替代',
      source: 'octo', status: 'stale', arrivedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'SD-2', key: 'k2', scope: 'goal', goalId: 'G-000001', target: 'old0002',
      version: { contractRevision: 2, target: 'old0002', planRevision: 1 }, currentVersion: { planRevision: 2 },
      inputKind: 'approval', requestId: 'R-2', reasonCode: 'plan-superseded', reason: '旧批准不授权新版本',
      source: 'panel', status: 'stale', arrivedAt: '2026-01-02T00:00:00.000Z' },
    { id: 'SD-3', key: 'k3', scope: 'goal', goalId: 'G-000001', target: 'old0003',
      version: { contractRevision: 2, target: 'old0003', planRevision: 1 }, currentVersion: { planRevision: 2 },
      inputKind: 'verification', requestId: 'R-3', reasonCode: 'contract-changed', reason: '验证输入已失效',
      source: 'autonomy', status: 'stale', arrivedAt: '2026-01-03T00:00:00.000Z' },
    { id: 'SD-4', key: 'k4', scope: 'goal', goalId: 'G-000001', target: 'old0004',
      version: { contractRevision: 2, target: 'old0004', planRevision: 1 }, currentVersion: { planRevision: 2 },
      inputKind: 'message', requestId: 'M-000011', reasonCode: 'stale-version', reason: '迟到消息只归档',
      source: 'octo', status: 'stale', arrivedAt: '2026-01-04T00:00:00.000Z' },
  ]
  const staleCoordinator = { id: 'A-000001', name: '协同协调者', roleId: 'role-builtin-coordinator',
    roleVersion: 1, role: { id: 'role-builtin-coordinator', name: '协同协调岗', status: 'active', workType: 'coordination' },
    roleStatus: 'active', status: 'idle', scope: { goalId: 'G-000001', collaborationId: 'C-000010' },
    handoff: null, runs: [] }
  const staleCollab = { id: 'C-000010', goalId: 'G-000001', goal: { id: 'G-000001', title: '目标示例', state: 'active' },
    title: '换版协同', objective: '处理换版遗留', status: 'active', coordinatorInstanceId: 'A-000001',
    coordinator: staleCoordinator, coordinatorUnavailable: false, coordinatorNote: '',
    policy: { autoAdopt: [], autoWake: false }, budget: { usedTokens: 0, maxTokens: 200, usedRuns: 0, maxRuns: 10 },
    currentPlanId: newPlan.id, currentPlanRevision: 2, currentPlan: newPlan, proposedPlans: [], plans: [oldPlan, newPlan],
    pendingEvents: [], events: [], wakeups: [], runningWakeup: null, suggestions: [], messages: [staleMessage],
    messageGaps: [], conclusions: [], latestConclusion: null, createdAt: nowIso, updatedAt: nowIso,
    capabilities: { canProposePlan: true, canWake: true, canReplaceCoordinator: true, canSubmitConclusion: true, canClose: true },
    invalidations: [{ key: 'inv-1', from: { planRevision: 1, planId: 'P-000009' },
      to: { planRevision: 2, planId: 'P-000010' }, inputKind: 'response', reasonCode: 'plan-superseded' }],
    staleArchive: archiveRows }
  const stalePayload = { collaborations: [staleCollab],
    goals: [{ id: 'G-000001', title: '目标示例', state: 'active', repo: 'web' }],
    roles: [
      { id: 'role-builtin-coordinator', name: '协同协调岗', source: 'builtin', workType: 'coordination', currentVersion: 1, summary: '协调' },
      { id: 'role-builtin-developer', name: '开发岗', source: 'builtin', workType: 'development', currentVersion: 1, summary: '实现' },
    ] }
  let failStaleAction = true
  const staleCalls = []
  const staleCall = async (route, options = {}) => {
    staleCalls.push({ route, options })
    if (route === 'GET engine/collaborations') return JSON.parse(JSON.stringify(stalePayload))
    if (route === 'POST engine/collaboration/:id/action') {
      if (failStaleAction) {
        throw Object.assign(new Error('该计划修订已被替代'), { status: 409,
          details: { errorI18n: { code: 'coordination.plan-stale' } }, errorI18n: { code: 'coordination.plan-stale' } })
      }
      return JSON.parse(JSON.stringify({ ...staleCollab, planDecisionOutcome: 'applied' }))
    }
    return {}
  }
  const staleHost = document.createElement('div')
  document.body.appendChild(staleHost)
  const staleRoot = ReactDOM.createRoot(staleHost)
  staleRoot.render(React.createElement(Panel.Provider, { value: { t, call: staleCall, navigate() {}, notify() {},
    back() {}, openSession() {}, backLabel: '', route: { page: 'members', member: 'collaborations' } } },
  React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
    React.createElement(CollaborationsView, { route: {} }))))
  await sleep(400)
  const archiveSection = () => staleHost.querySelector('[data-field="coord-stale-archive"]')
  const archiveText = archiveSection()?.textContent ?? ''
  check('UC-STALE-DECISION collaboration shows read-only stale archive with version, arrival time, source and reason',
    /迟到归档（已归档，未生效）/.test(archiveText) && /old0004/.test(archiveText) && /r2 · old0004 · p1/.test(archiveText)
      && /2026-01-04T00:00:00.000Z/.test(archiveText) && /octo/.test(archiveText)
      && /已归档（未生效）：到达于 2026-01-04T00:00:00.000Z，原因：迟到消息只归档/.test(archiveText)
      && !/已通过/.test(archiveText) && archiveSection()?.querySelectorAll('tbody tr').length === 3,
    archiveText.slice(0, 320))
  check('UC-STALE-DECISION collaboration shows invalidation summary for old inputs',
    /计划换版：1 项旧输入已失效/.test(staleHost.textContent ?? '') && /已失效/.test(staleHost.textContent ?? ''),
    (staleHost.textContent ?? '').slice(0, 320))
  const archiveToggle = [...(archiveSection()?.querySelectorAll('button') ?? [])].find(button => /展开迟到归档/.test(button.textContent ?? ''))
  check('UC-STALE-DECISION long archive collapses behind an aria-expanded toggle',
    archiveToggle?.getAttribute('aria-expanded') === 'false', archiveToggle?.outerHTML?.slice(0, 200) ?? 'missing toggle')
  archiveToggle?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(150)
  const archiveToggleOpen = [...(archiveSection()?.querySelectorAll('button') ?? [])].find(button => /收起迟到归档/.test(button.textContent ?? ''))
  check('UC-STALE-DECISION expanding the archive reveals all rows and reports aria-expanded',
    archiveToggleOpen?.getAttribute('aria-expanded') === 'true' && archiveSection()?.querySelectorAll('tbody tr').length === 4
      && /2026-01-01T00:00:00.000Z/.test(archiveSection()?.textContent ?? '')
      && /r1 · old0001 · p1/.test(archiveSection()?.textContent ?? ''),
    `${archiveToggleOpen?.getAttribute('aria-expanded')} rows=${archiveSection()?.querySelectorAll('tbody tr').length}`)
  const replyButton = [...(staleHost.querySelectorAll('[data-message-id="M-000010"] button') ?? [])]
    .find(button => button.textContent === '回应')
  replyButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(180)
  const setReactValue = (node, value) => {
    const key = Object.keys(node).find(name => name.startsWith('__reactProps'))
    if (key) node[key].onChange({ target: { value } })
  }
  const setModalTexts = values => {
    const areas = [...(staleHost.querySelectorAll('.sa-modal textarea') ?? [])]
    values.forEach((value, index) => { if (areas[index]) setReactValue(areas[index], value) })
  }
  const replyCheckbox = staleHost.querySelector('.sa-modal input[type="checkbox"]')
  const checkboxKey = replyCheckbox ? Object.keys(replyCheckbox).find(name => name.startsWith('__reactProps')) : ''
  if (replyCheckbox && checkboxKey) replyCheckbox[checkboxKey].onChange({ target: { checked: true } })
  setModalTexts(['artifact:test.log', '已补充回归测试', '这是我保留的依据草稿'])
  await sleep(180)
  const modalSubmit = () => [...(staleHost.querySelectorAll('.sa-modal button') ?? [])].find(button => button.textContent === '发送')
  check('UC-STALE-DECISION reply draft and old checkbox are enabled before submission',
    modalSubmit()?.disabled === false && replyCheckbox?.checked === true,
    `disabled=${modalSubmit()?.disabled} checked=${replyCheckbox?.checked}`)
  const getsBeforeConflict = staleCalls.filter(item => item.route === 'GET engine/collaborations').length
  modalSubmit()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(350)
  const staleAlert = staleHost.querySelector('[data-stale-conflict="true"]')
  const modalAfterConflict = staleHost.querySelector('.sa-modal')
  const areasAfter = [...(modalAfterConflict?.querySelectorAll('textarea') ?? [])].map(node => node.value)
  const checkboxAfter = staleHost.querySelector('.sa-modal input[type="checkbox"]')
  check('UC-STALE-DECISION 409 keeps the draft, clears the old checkbox, disables submit and focuses an alert after refresh',
    staleAlert?.getAttribute('role') === 'alert' && /版本已变化，本次提交未生效（409）/.test(staleAlert?.textContent ?? '')
      && /已保留你填写的依据草稿/.test(staleAlert?.textContent ?? '') && document.activeElement === staleAlert
      && Boolean(modalAfterConflict) && areasAfter[2] === '这是我保留的依据草稿' && areasAfter[0] === 'artifact:test.log'
      && checkboxAfter?.checked === false && modalSubmit()?.disabled === true
      && staleCalls.filter(item => item.route === 'GET engine/collaborations').length > getsBeforeConflict,
    JSON.stringify({ alert: staleAlert?.textContent?.slice(0, 120), focused: document.activeElement === staleAlert,
      areas: areasAfter, checked: checkboxAfter?.checked, disabled: modalSubmit()?.disabled }))
  const retryButton = [...(staleAlert?.querySelectorAll('button') ?? [])].find(button => /刷新核对后重试/.test(button.textContent ?? ''))
  retryButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(280)
  check('UC-STALE-DECISION manual retry clears the conflict while keeping the draft and re-enabling submit',
    !staleHost.querySelector('[data-stale-conflict="true"]') && Boolean(staleHost.querySelector('.sa-modal'))
      && modalSubmit()?.disabled === false
      && [...(staleHost.querySelectorAll('.sa-modal textarea') ?? [])][2]?.value === '这是我保留的依据草稿',
    `disabled=${modalSubmit()?.disabled} text=${[...(staleHost.querySelectorAll('.sa-modal textarea') ?? [])][2]?.value}`)
  failStaleAction = false
  modalSubmit()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const replyCall = staleCalls.filter(item => item.route === 'POST engine/collaboration/:id/action').at(-1)
  check('UC-STALE-DECISION retried reply sends the kept draft without the stale resolved checkbox',
    replyCall?.options?.body?.action === 'message.add' && replyCall?.options?.body?.payload?.body === '这是我保留的依据草稿'
      && replyCall?.options?.body?.payload?.resolved === undefined && staleHost.querySelector('.sa-modal') === null,
    JSON.stringify(replyCall?.options?.body ?? {}))
  staleRoot.unmount()
  staleHost.remove()
  t.lang = 'zh'
}

// UC-MESSAGE-ARCHIVE: 长消息截断标记/查看原文/分页加载与错误重试/末尾/旧消息不可回读/证据拒绝原因与历史。
{
  t.lang = 'zh'
  const archiveTasks = [{ id: 'PT-000001', title: '实现改动', description: '实现', roleId: 'role-builtin-developer',
    roleName: '开发岗', roleVersion: 1, instanceId: 'A-000003', instanceName: '开发员', status: 'active',
    dependsOn: [], requiredOutputs: [] }]
  const archivePlan = { id: 'P-000030', revision: 1, status: 'adopted', changeClass: 'initial',
    title: '归档计划', summary: '归档', rationale: '', tasks: archiveTasks }
  const archiveBlockers = [{ code: 'evidence-claim-stale', claimId: 'CL-000001', ref: 'artifact:report.md',
    state: 'stale', reasonCode: 'evidence.digest-mismatch' }]
  const archiveSha = 'a'.repeat(64)
  const archiveConclusion = { id: 'CN-000030', status: 'submitted', planRevision: 1, planId: archivePlan.id,
    summary: '调查结论摘要', submittedAt: nowIso, evidenceRefs: ['artifact:report.md'],
    claims: [{ id: 'CL-000001', kind: 'verified', text: '证据结论', evidence: [{ ref: 'artifact:report.md',
      state: 'stale', reasonCode: 'evidence.digest-mismatch', sha256: 'b'.repeat(64), bytes: 12, recordedAt: nowIso }] }],
    evaluation: { status: 'blocked', ready: false, blockers: archiveBlockers, acs: [
      { acId: 'AC-MESSAGE-ARCHIVE-02', state: 'unverified', validity: 'missing-evidence',
        evidenceProblems: [{ ref: 'artifact:missing.md', reasonCode: 'evidence.missing' }] }] },
    evidenceBindings: [{ ref: 'artifact:report.md', state: 'stale', reasonCode: 'evidence.digest-mismatch' }],
    rejectionHistory: [{ at: nowIso, by: { kind: 'human', id: 'u1' }, action: 'accept', outcome: 'rejected',
      blockers: archiveBlockers, reasonCodes: ['evidence.digest-mismatch'] }] }
  const archiveLong = { id: 'M-000030', fromInstanceId: 'A-000002', kind: 'note', status: 'recorded', at: nowIso,
    bodyPreview: '摘要预览（非完整）', truncated: true, bodyStatus: 'complete', originalAvailable: true,
    bodyRef: 'message:C-000030:M-000030', sha256: archiveSha, bytes: 200, receipts: [] }
  const archiveLegacy = { id: 'M-000031', fromInstanceId: 'A-000002', kind: 'note', status: 'recorded', at: nowIso,
    bodyPreview: '旧消息摘要', truncated: true, bodyStatus: 'legacy-unverified', originalAvailable: false,
    bodyRef: 'message:C-000030:M-000031', receipts: [] }
  const archiveCoordinator = { id: 'A-000001', name: '协同协调者', roleId: 'role-builtin-coordinator',
    roleVersion: 1, role: { id: 'role-builtin-coordinator', name: '协同协调岗', status: 'active', workType: 'coordination' },
    roleStatus: 'active', status: 'idle', scope: { goalId: 'G-000001', collaborationId: 'C-000030' },
    handoff: null, runs: [] }
  const archiveCollab = { id: 'C-000030', goalId: 'G-000001', goal: { id: 'G-000001', title: '目标示例', state: 'active' },
    title: '归档协同', objective: '验证消息归档', status: 'active', coordinatorInstanceId: 'A-000001',
    coordinator: archiveCoordinator, coordinatorUnavailable: false, coordinatorNote: '',
    policy: { autoAdopt: [], autoWake: false }, budget: { usedTokens: 0, maxTokens: 200, usedRuns: 0, maxRuns: 10 },
    currentPlanId: archivePlan.id, currentPlanRevision: 1, currentPlan: archivePlan, proposedPlans: [],
    plans: [archivePlan], pendingEvents: [], events: [], wakeups: [], runningWakeup: null, suggestions: [],
    messages: [archiveLong, archiveLegacy], messageGaps: [], conclusions: [archiveConclusion],
    latestConclusion: archiveConclusion, createdAt: nowIso, updatedAt: nowIso,
    capabilities: { canProposePlan: true, canWake: true, canReplaceCoordinator: true, canSubmitConclusion: true, canClose: false } }
  const archivePayload = { collaborations: [archiveCollab],
    goals: [{ id: 'G-000001', title: '目标示例', state: 'active', repo: 'web' }], roles: [] }
  let failSecondPage = true
  let firstPageDelayed = true
  let releaseFirstPage
  const firstPageGate = new Promise(resolve => { releaseFirstPage = resolve })
  const archiveCalls = []
  const archiveCall = async (route, options = {}) => {
    archiveCalls.push({ route, options })
    if (route === 'GET engine/collaborations') return JSON.parse(JSON.stringify(archivePayload))
    if (route === 'POST engine/collaboration/:id/action') {
      const body = options.body ?? {}
      if (body.action === 'message.page') {
        const cursor = body.payload?.cursor
        if (!cursor) {
          if (firstPageDelayed) { firstPageDelayed = false; await firstPageGate }
          return { text: '第一页内容\n', nextCursor: 'cur-1', hasMore: true, done: false,
            totalChars: 20, totalBytes: 200, sha256: archiveSha, bodyStatus: 'complete', bodyRef: 'message:C-000030:M-000030' }
        }
        if (failSecondPage) throw new Error('临时读取失败')
        return { text: '第二页尾段内容', nextCursor: null, hasMore: false, done: true,
          totalChars: 20, totalBytes: 200, sha256: archiveSha, bodyStatus: 'complete', bodyRef: 'message:C-000030:M-000030' }
      }
      return JSON.parse(JSON.stringify(archiveCollab))
    }
    return {}
  }
  const archiveHost = document.createElement('div')
  document.body.appendChild(archiveHost)
  const archiveRoot = ReactDOM.createRoot(archiveHost)
  const archiveSurface = { current: archiveHost }
  archiveRoot.render(React.createElement(Panel.Provider, { value: { t, call: archiveCall, surface: archiveSurface, navigate() {}, notify() {},
    back() {}, openSession() {}, backLabel: '', route: { page: 'members', member: 'collaborations' } } },
  React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
    React.createElement(CollaborationsView, { route: {} }))))
  await sleep(400)
  const bodyFor = id => archiveHost.querySelector(`[data-message-body="${id}"]`)
  const clickIn = (scope, label) => {
    const button = [...(scope?.querySelectorAll('button') ?? [])].find(node => node.textContent === label)
    button?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    return button
  }
  const longBody = bodyFor('M-000030')
  const legacyBody = bodyFor('M-000031')
  check('UC-MESSAGE-ARCHIVE-01 truncated message shows summary preview, explicit truncated marker and view-original button',
    /摘要预览（非完整）/.test(longBody?.textContent ?? '') && /已截断/.test(longBody?.textContent ?? '')
      && /非完整原文/.test(longBody?.textContent ?? '') && Boolean(longBody?.querySelector('[data-view-original="M-000030"]'))
      && longBody?.getAttribute('data-body-status') === 'complete',
    longBody?.textContent?.slice(0, 160) ?? 'missing')
  check('UC-MESSAGE-ARCHIVE-01 legacy message without bodyMeta is marked unverified and offers no fetch',
    /历史消息未留存完整原文标记/.test(legacyBody?.textContent ?? '')
      && !legacyBody?.querySelector('[data-view-original]') && legacyBody?.getAttribute('data-body-status') === 'legacy-unverified',
    legacyBody?.textContent?.slice(0, 160) ?? 'missing')
  longBody?.querySelector('[data-view-original="M-000030"]')?.focus()
  clickIn(longBody, '查看原文')
  await sleep(40)
  let viewer = archiveHost.querySelector('[data-message-body-viewer="M-000030"]')
  check('UC-MESSAGE-ARCHIVE-01 loading state announces progress and does not claim the full original',
    /原文加载中/.test(viewer?.textContent ?? '') && !/完整原文/.test(viewer?.textContent ?? '')
      && !/已加载部分原文/.test(viewer?.textContent ?? '') && !viewer?.querySelector('[data-message-body-text]'),
    viewer?.textContent?.slice(0, 160) ?? 'missing viewer')
  releaseFirstPage()
  await sleep(220)
  viewer = archiveHost.querySelector('[data-message-body-viewer="M-000030"]')
  let firstPageCall = archiveCalls.map(entry => entry.options?.body).find(body => body?.action === 'message.page')
  check('UC-MESSAGE-ARCHIVE-01 opening the original fetches the first bounded page without cursor',
    firstPageCall?.payload?.messageId === 'M-000030' && firstPageCall?.payload?.cursor === undefined
      && /第一页内容/.test(viewer?.querySelector('[data-message-body-text]')?.textContent ?? '')
      && /message:C-000030:M-000030/.test(viewer?.textContent ?? '') && !/完整原文/.test(viewer?.textContent ?? '')
      && /已加载部分原文/.test(viewer?.textContent ?? '')
      && /已加载 6 \/ 20 字符/.test(viewer?.textContent ?? '')
      && !/第二页尾段内容/.test(viewer?.textContent ?? ''),
    viewer?.textContent?.slice(0, 220) ?? 'missing viewer')
  clickIn(archiveHost.querySelector('.sa-modal'), '加载更多')
  await sleep(220)
  viewer = archiveHost.querySelector('[data-message-body-viewer="M-000030"]')
  const moreCall = archiveCalls.map(entry => entry.options?.body).filter(body => body?.action === 'message.page')[1]
  check('UC-MESSAGE-ARCHIVE-01 load-more error announces failure with role=alert, keeps loaded text and offers retry',
    moreCall?.payload?.cursor === 'cur-1' && viewer?.querySelector('[data-message-body-error]')?.getAttribute('role') === 'alert'
      && /原文加载失败/.test(viewer?.querySelector('[data-message-body-error]')?.textContent ?? '')
      && /第一页内容/.test(viewer?.querySelector('[data-message-body-text]')?.textContent ?? '')
      && !/完整原文/.test(viewer?.textContent ?? '')
      && Boolean([...archiveHost.querySelectorAll('.sa-modal button')].find(button => button.textContent === '重试')),
    viewer?.textContent?.slice(0, 240) ?? 'missing viewer')
  failSecondPage = false
  clickIn(archiveHost.querySelector('.sa-modal'), '重试')
  await sleep(220)
  viewer = archiveHost.querySelector('[data-message-body-viewer="M-000030"]')
  const appended = viewer?.querySelector('[data-message-body-text]')?.textContent ?? ''
  check('UC-MESSAGE-ARCHIVE-01 retry appends the next page in order and reports end-of-original with no load-more',
    /第一页内容[\s\S]*第二页尾段内容/.test(appended) && /已到末尾/.test(viewer?.textContent ?? '')
      && /完整原文/.test(viewer?.textContent ?? '')
      && ![...archiveHost.querySelectorAll('.sa-modal button')].find(button => button.textContent === '加载更多')
      && viewer?.querySelector('.sa-modal-body [role="status"][aria-live="polite"]') !== null,
    `${appended.length} chars text=${viewer?.textContent?.slice(0, 200)}`)
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(220)
  check('UC-MESSAGE-ARCHIVE-01 Escape closes the original viewer dialog and returns focus to the opener',
    archiveHost.querySelector('.sa-modal') === null
      && document.activeElement === archiveHost.querySelector('[data-view-original="M-000030"]'),
    `modal=${Boolean(archiveHost.querySelector('.sa-modal'))} focused=${document.activeElement?.getAttribute?.('data-view-original') ?? document.activeElement?.tagName}`)
  const rejectionCard = archiveHost.querySelector('[data-conclusion-rejections]')
  const reasonCodes = [...archiveHost.querySelectorAll('[data-reason-code]')].map(node => node.getAttribute('data-reason-code'))
  check('UC-MESSAGE-ARCHIVE-02 rejected evidence shows reason codes and append-only rejection history without pass wording',
    /拒绝通过历史/.test(rejectionCard?.textContent ?? '') && /拒绝作为通过证据/.test(rejectionCard?.textContent ?? '')
      && /摘要不符/.test(rejectionCard?.textContent ?? '') && /artifact:missing.md/.test(archiveHost.textContent ?? '')
      && /原件缺失/.test(archiveHost.textContent ?? '')
      && reasonCodes.includes('evidence.digest-mismatch') && reasonCodes.includes('evidence.missing')
      && archiveHost.querySelectorAll('[data-rejection-entry]').length === 1
      && !archiveHost.querySelector('.sa-modal [data-reason-code="evidence.digest-mismatch"]'),
    rejectionCard?.textContent?.slice(0, 220) ?? 'missing rejection card')
  archiveRoot.unmount()
  archiveHost.remove()
  t.lang = 'en'
  const enHost = document.createElement('div')
  document.body.appendChild(enHost)
  const enRoot = ReactDOM.createRoot(enHost)
  enRoot.render(React.createElement(Panel.Provider, { value: { t, call: archiveCall, navigate() {}, notify() {},
    back() {}, openSession() {}, backLabel: '', route: { page: 'members', member: 'collaborations' } } },
  React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
    React.createElement(CollaborationsView, { route: {} }))))
  await sleep(400)
  const enText = enHost.textContent ?? ''
  check('UC-MESSAGE-ARCHIVE-01/02 English copy covers truncated notice, view original, rejection reason and history',
    /Truncated/.test(enText) && /View original/.test(enText) && /Legacy message has no full-original marker/.test(enText)
      && /Rejected as passing evidence/.test(enText) && /Original digest mismatch/.test(enText)
      && /Rejection history/.test(enText) && /Original missing/.test(enText),
    enText.slice(0, 260))
  enRoot.unmount()
  enHost.remove()
  t.lang = 'zh'
}

// UC-COORD-OBSERVATION: 待采纳普通修订的观察轮次/阈值、差异与影响、仅提示徽标、已读/忽略不授权与旧字段回退。
{
  t.lang = 'zh'
  const obsSession = { payload: null, calls: [] }
  const obsPlanTasks = [
    { id: 'PT-000001', title: '调查现状与约束', description: '梳理现状与约束', roleId: 'role-builtin-investigator',
      roleName: '调查岗', roleVersion: 1, status: 'ready', dependsOn: [], requiredOutputs: ['调查结论'] },
    { id: 'PT-000002', title: '实现改动', description: '实现并验证', roleId: 'R-000001',
      roleName: '前端开发岗', roleVersion: 2, status: 'active', dependsOn: [], requiredOutputs: ['改动与验证证据'] },
  ]
  const obsCurrent = { id: 'P-000001', revision: 1, status: 'adopted', changeClass: 'initial',
    title: '初始计划', summary: '初始安排', rationale: '先调查', tasks: obsPlanTasks }
  const obsProposed = { id: 'P-000002', revision: 2, status: 'proposed', changeClass: 'ordinary',
    title: '补充只读调查', summary: '新增只读调查', rationale: '只增加只读调查', tasks: [...obsPlanTasks,
      { id: 'PT-000004', title: '补充风险调查', roleId: 'role-builtin-investigator', roleName: '调查岗',
        roleVersion: 1, status: 'planned', dependsOn: ['PT-000001'], requiredOutputs: ['风险清单'] }] }
  const obsBase = { goalId: 'G-000001', changeClass: 'ordinary', count: 3, threshold: 3, status: 'prompted',
    planId: 'P-000002',
    prompt: { id: 'OP-P-000002', planId: 'P-000002', status: 'prompted', count: 3, threshold: 3, createdAt: nowIso },
    diff: {
      addedTasks: [{ id: 'PT-000004', title: '补充风险调查' }],
      removedTasks: [{ id: 'PT-000009', title: '旧任务' }],
      affectedTasks: [{ id: 'PT-000002', title: '实现改动' }],
      dependencyChanges: [{ taskId: 'PT-000004', title: '补充风险调查', added: ['PT-000001'], removed: [] }],
      scope: { changeClass: { from: 'initial', to: 'ordinary' }, titleChanged: true, summaryChanged: true,
        rationaleChanged: false, title: '补充只读调查', summary: '新增只读调查', rationale: '只增加只读调查' },
    },
    impact: {
      affectedTasks: [{ id: 'PT-000002', title: '实现改动' }],
      addedTasks: [{ id: 'PT-000004', title: '补充风险调查' }],
      waitingTasks: [{ id: 'PT-000004', title: '补充风险调查' }],
      removedTasks: [{ id: 'PT-000009', title: '旧任务' }],
      counts: { added: 1, removed: 1, affected: 1, waiting: 1 },
    } }
  const makeObsPayload = observation => ({
    collaborations: [{
      id: 'C-000001', goalId: 'G-000001', goal: { id: 'G-000001', title: '目标示例', state: 'active' },
      title: '前端改造协同', objective: '完成前端改造', status: 'active', coordinatorInstanceId: null, coordinator: null,
      coordinatorUnavailable: false, coordinatorNote: '',
      policy: { autoAdopt: [], autoWake: false }, budget: { usedTokens: 0, usedRuns: 0 },
      currentPlanId: obsCurrent.id, currentPlanRevision: 1, currentPlan: obsCurrent,
      proposedPlans: [obsProposed], plans: [obsCurrent, obsProposed], pendingEvents: [], events: [],
      wakeups: [], runningWakeup: null, suggestions: [], messages: [], conclusions: [], latestConclusion: null,
      ...(observation ? { observation: JSON.parse(JSON.stringify(observation)) } : {}),
      createdAt: nowIso, updatedAt: nowIso,
      capabilities: { canProposePlan: true, canWake: false, canReplaceCoordinator: true, canSubmitConclusion: true, canClose: true },
    }],
    goals: [{ id: 'G-000001', title: '目标示例', state: 'active', repo: 'web' }],
    roles: [],
  })
  const obsCall = async (route, options = {}) => {
    obsSession.calls.push({ route, options })
    if (route === 'GET engine/collaborations') return JSON.parse(JSON.stringify(obsSession.payload))
    if (route === 'POST engine/collaboration/:id/action') {
      const action = options?.body?.action
      const collab = obsSession.payload.collaborations[0]
      if (action === 'observation.read' || action === 'observation.ignore') {
        collab.observation.prompt.status = action === 'observation.read' ? 'read' : 'ignored'
        collab.observation.status = collab.observation.prompt.status
        collab.observation.prompt[action === 'observation.read' ? 'readAt' : 'ignoredAt'] = nowIso
      }
      return JSON.parse(JSON.stringify({ ...collab, autoAdopted: false, proposedPlan: collab.proposedPlans?.[0] ?? null }))
    }
    return {}
  }
  const obsHost = document.createElement('div')
  document.body.appendChild(obsHost)
  let obsRoot = ReactDOM.createRoot(obsHost)
  const renderObservation = async (lang, payload) => {
    t.lang = lang
    obsSession.payload = payload
    obsRoot.unmount()
    obsRoot = ReactDOM.createRoot(obsHost)
    obsRoot.render(React.createElement(Panel.Provider, { value: { t, call: obsCall, navigate() {}, notify() {}, back() {},
      openSession() {}, backLabel: '', route: { page: 'members', member: 'collaborations' } } },
    React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
      React.createElement(CollaborationsView, { route: {} }))))
    await sleep(350)
  }
  const obsButtons = () => [...(obsHost.querySelector('.sa-collab-observation')?.querySelectorAll('button') ?? [])]
  await renderObservation('zh', makeObsPayload(obsBase))
  const obsSection = obsHost.querySelector('.sa-collab-observation')
  const obsText = obsSection?.textContent ?? ''
  const statusBadge = obsSection?.querySelector('[role="status"]')
  check('UC-COORD-OBSERVATION-02 pending ordinary revision shows observation rounds/threshold, diff, impact and prompt-only badge',
    Boolean(obsSection) && /观察轮次 3\/3/.test(obsText) && /仅提示/.test(obsText) && /不构成授权/.test(obsText)
      && /修订差异/.test(obsText) && /新增任务/.test(obsText) && /补充风险调查/.test(obsText)
      && /移除任务/.test(obsText) && /旧任务/.test(obsText) && /依赖变化/.test(obsText) && /PT-000001/.test(obsText)
      && /范围说明/.test(obsText) && /初始 → 普通只读调整|initial.*ordinary|类别/.test(obsText)
      && /影响摘要/.test(obsText) && /受影响任务/.test(obsText) && /实现改动/.test(obsText)
      && /等待任务/.test(obsText) && /待读提示/.test(obsText)
      && statusBadge?.getAttribute('aria-live') === 'polite' && /仅提示/.test(statusBadge?.textContent ?? ''),
    obsText.slice(0, 420))
  const readButton = obsButtons().find(button => button.textContent === '已读')
  const ignoreButton = obsButtons().find(button => button.textContent === '忽略提示')
  check('UC-COORD-OBSERVATION-02 observation actions are native buttons with aria-labels stating no authorization',
    Boolean(readButton) && readButton.tagName === 'BUTTON' && /不授权/.test(readButton.getAttribute('aria-label') ?? '')
      && Boolean(ignoreButton) && ignoreButton.tagName === 'BUTTON' && /不授权/.test(ignoreButton.getAttribute('aria-label') ?? ''),
    JSON.stringify(obsButtons().map(button => ({ text: button.textContent, aria: button.getAttribute('aria-label') }))))
  readButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const readCall = obsSession.calls.find(item => item.options?.body?.action === 'observation.read')
  const readSectionText = obsHost.querySelector('.sa-collab-observation')?.textContent ?? ''
  check('UC-COORD-OBSERVATION-02 marking the prompt read does not authorize or adopt the plan and hides repeat actions',
    readCall?.options?.body?.payload?.promptId === 'OP-P-000002'
      && !obsSession.calls.some(item => item.options?.body?.action === 'plan.adopt')
      && obsSession.payload.collaborations[0].proposedPlans[0].status === 'proposed'
      && obsSession.payload.collaborations[0].currentPlanId === 'P-000001'
      && JSON.stringify(obsSession.payload.collaborations[0].policy.autoAdopt) === '[]'
      && /观察轮次 3\/3/.test(readSectionText) && /已读/.test(readSectionText)
      && !obsButtons().some(button => /已读|忽略提示/.test(button.textContent ?? '')),
    obsHost.querySelector('.sa-collab-observation')?.textContent?.slice(0, 300) ?? 'missing')
  check('UC-COORD-OBSERVATION-02 after read the prompt does not post duplicate read actions',
    obsSession.calls.filter(item => item.options?.body?.action === 'observation.read').length === 1,
    JSON.stringify(obsSession.calls.filter(item => item.route?.includes('action')).map(item => item.options?.body?.action)))
  await renderObservation('zh', makeObsPayload(JSON.parse(JSON.stringify(obsBase))))
  const ignoreButton2 = obsButtons().find(button => button.textContent === '忽略提示')
  ignoreButton2?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const ignoreCall = obsSession.calls.find(item => item.options?.body?.action === 'observation.ignore')
  check('UC-COORD-OBSERVATION-02 ignoring the prompt only records the prompt state without authorizing',
    ignoreCall?.options?.body?.payload?.promptId === 'OP-P-000002'
      && obsSession.payload.collaborations[0].observation.prompt.status === 'ignored'
      && obsSession.payload.collaborations[0].proposedPlans[0].status === 'proposed'
      && obsSession.payload.collaborations[0].currentPlanId === 'P-000001'
      && JSON.stringify(obsSession.payload.collaborations[0].policy.autoAdopt) === '[]'
      && !obsSession.calls.some(item => item.options?.body?.action === 'plan.adopt'),
    JSON.stringify(obsSession.calls.slice(-2)))
  await renderObservation('en', makeObsPayload(JSON.parse(JSON.stringify(obsBase))))
  const obsEnText = obsHost.querySelector('.sa-collab-observation')?.textContent ?? ''
  const enButtons = obsButtons().map(button => button.textContent)
  check('UC-COORD-OBSERVATION-02 observation card and actions follow English copy',
    /Observation 3\/3/.test(obsEnText) && /Prompt only/.test(obsEnText) && /does not authorize/.test(obsEnText)
      && /Revision differences/.test(obsEnText) && /Added tasks/.test(obsEnText) && /Removed tasks/.test(obsEnText)
      && /Dependency changes/.test(obsEnText) && /Scope/.test(obsEnText) && /Impact summary/.test(obsEnText)
      && /Affected tasks/.test(obsEnText) && /Waiting tasks/.test(obsEnText)
      && enButtons.includes('Mark read') && enButtons.includes('Ignore prompt')
      && !/观察轮次|修订差异|影响摘要/.test(obsEnText),
    obsEnText.slice(0, 320))
  await renderObservation('zh', makeObsPayload(null))
  const legacyText = obsHost.textContent ?? ''
  check('UC-COORD-OBSERVATION-02 old collaboration without observation hides the observation card and keeps the plan UI',
    !obsHost.querySelector('.sa-collab-observation') && /待采纳计划 r2/.test(legacyText) && /采纳计划/.test(legacyText)
      && !/undefined/.test(legacyText), legacyText.slice(0, 260))
  obsRoot.unmount()
  obsHost.remove()
  t.lang = 'zh'
}

// The prototype CSS ships verbatim, but a copied rule only bites where the class is really rendered: this pins the
// The prototype CSS ships verbatim, but a copied rule only bites where the class is really rendered: this pins the
// blocks we claim to render "as the prototype" (see scripts/proto-parity.mjs for the list and the deliberate omissions).
// UC-WAIT-CYCLE：等待链空态、完整链与引用、四类动作守卫、理由必填、回执及中英文。
{
  t.lang = 'zh'
  const waitTasks = [
    { id: 'PT-000001', title: '准备接口', roleId: 'role-builtin-implementer', roleName: '实现岗', roleVersion: 1,
      instanceId: 'A-000011', instanceTaskId: 'T-000011', instanceName: '成员甲', status: 'waiting', dependsOn: [] },
    { id: 'PT-000002', title: '联调接口', roleId: 'role-builtin-implementer', roleName: '实现岗', roleVersion: 1,
      instanceId: 'A-000012', instanceTaskId: 'T-000012', instanceName: '成员乙', status: 'waiting', dependsOn: ['PT-000001'] },
  ]
  const waitPlan = { id: 'P-000011', revision: 1, status: 'adopted', changeClass: 'initial',
    title: '互等计划', summary: '', rationale: '', tasks: waitTasks }
  const waitCycle = {
    id: 'WC-000001', snapshotHash: 'hash-wait-1', tasks: ['PT-000001', 'PT-000002'],
    nodes: [{ id: 'task:PT-000001', kind: 'task', taskId: 'PT-000001', instanceId: 'A-000011', name: '成员甲' },
      { id: 'task:PT-000002', kind: 'task', taskId: 'PT-000002', instanceId: 'A-000012', name: '成员乙' }],
    edges: [
      { fromInstanceId: 'A-000011', toInstanceId: 'A-000012', reason: 'response', taskId: 'PT-000001',
        ticketId: 'T-000101', messageId: 'M-000011' },
      { fromInstanceId: 'A-000012', toInstanceId: 'A-000011', reason: 'dependency', taskId: 'PT-000002',
        blockerTaskId: 'PT-000001' },
    ],
    messageIds: ['M-000011'], allowedActions: ['cancel_wait', 'break_dependency'],
    disabledReasons: { reassign: 'coordination.wait.required-task', terminate: 'coordination.wait.task-inflight' },
  }
  const makeWaitCollab = cycles => ({
    id: 'C-000011', goalId: 'G-000001', goal: { id: 'G-000001', title: '目标示例', state: 'active' },
    title: '互等协同', objective: '验证等待链', status: 'active', coordinatorInstanceId: 'A-000010',
    coordinator: { id: 'A-000010', name: '协同协调者', roleId: 'role-builtin-coordinator', roleVersion: 1,
      role: { id: 'role-builtin-coordinator', name: '协同协调岗', status: 'active', workType: 'coordination' },
      roleStatus: 'active', status: 'idle', scope: { goalId: 'G-000001', collaborationId: 'C-000011' }, runs: [] },
    coordinatorUnavailable: false, coordinatorNote: '', policy: { autoAdopt: [], autoWake: false },
    budget: { usedTokens: 0, maxTokens: 200, usedRuns: 0, maxRuns: 10 },
    currentPlanId: waitPlan.id, currentPlanRevision: 1, currentPlan: waitPlan, proposedPlans: [], plans: [waitPlan],
    pendingEvents: [], events: [], wakeups: [], runningWakeup: null, suggestions: [], messages: [], messageGaps: [],
    conclusions: [], latestConclusion: null, waitCycles: cycles, waitDecisions: [], waitOutbox: [],
    createdAt: nowIso, updatedAt: nowIso,
    capabilities: { canProposePlan: true, canWake: true, canReplaceCoordinator: true, canSubmitConclusion: true, canClose: true },
  })
  const waitCalls = []
  const waitPayload = { collaborations: [makeWaitCollab([waitCycle])],
    goals: [{ id: 'G-000001', title: '目标示例', state: 'active', repo: 'web' }],
    roles: [{ id: 'role-builtin-coordinator', name: '协同协调岗', source: 'builtin', workType: 'coordination', currentVersion: 1, summary: '协调' }] }
  let waitGetError = null
  let waitActionError = null
  let waitReconcileError = null
  const waitUnknownStep = { key: 'wait:WD-000009:terminate_task:PT-000002', decisionId: 'WD-000009',
    collaborationId: 'C-000011', action: 'terminate', kind: 'terminate_task',
    payload: { taskId: 'PT-000002' }, status: 'unknown', attempts: 1, note: '结果未知：待人工核对' }
  const waitUnknownDecision = { id: 'WD-000009', action: 'terminate', reason: '停止运行中任务',
    operator: { id: 'ui-peer', kind: 'bot' }, at: nowIso }
  const waitCall = async (route, options = {}) => {
    waitCalls.push({ route, options })
    if (route === 'GET engine/collaborations') {
      if (waitGetError) throw waitGetError
      return JSON.parse(JSON.stringify(waitPayload))
    }
    if (route === 'POST engine/collaboration/:id/action') {
      const payload = options.body?.payload ?? {}
      if (options.body?.action === 'wait.reconcile') {
        if (waitReconcileError) throw waitReconcileError
        return JSON.parse(JSON.stringify({ ...makeWaitCollab([]),
          waitDecisions: [{ ...waitUnknownDecision, operator: { id: 'auth-peer', kind: 'bot' } }],
          waitOutbox: [{ ...waitUnknownStep, status: 'done', reconcile: true, reconciledBy: 'auth-peer',
            reconcileReason: payload.reason, attempts: 2 }], reconciledSteps: 1 }))
      }
      if (options.body?.action === 'wait.resolve' && waitActionError) throw waitActionError
      return JSON.parse(JSON.stringify({ ...makeWaitCollab([]),
        waitDecision: { id: 'WD-000001', action: payload.action, reason: payload.reason,
          operator: { id: 'ui-peer', kind: 'bot' }, createdAt: nowIso } }))
    }
    return {}
  }
  const waitMount = async (payload, lang) => {
    t.lang = lang
    waitPayload.collaborations = payload
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = ReactDOM.createRoot(host)
    root.render(React.createElement(Panel.Provider, { value: { t, call: waitCall, navigate() {}, notify() {}, back() {}, openSession() {},
      backLabel: '', route: { page: 'members', member: 'collaborations' } } },
    React.createElement(PanelState.Provider, { value: { data: fixtures.status, error: undefined, reload: async () => {}, actions: {} } },
      React.createElement(CollaborationsView, { route: {} }))))
    await sleep(350)
    return { host, root }
  }
  const emptyView = await waitMount([makeWaitCollab([])], 'zh')
  const emptyWaitText = emptyView.host.querySelector('.sa-wait-cycles')?.textContent ?? ''
  check('UC-WAIT-CYCLE empty wait state explains no mutual wait in Chinese',
    /等待链/.test(emptyWaitText) && /当前没有互相等待的运行任务或成员/.test(emptyWaitText),
    emptyWaitText.slice(0, 220))
  emptyView.root.unmount(); emptyView.host.remove()

  const cycleView = await waitMount([makeWaitCollab([waitCycle])], 'zh')
  const waitSection = cycleView.host.querySelector('.sa-wait-cycles')
  const waitText = waitSection?.textContent ?? ''
  const waitButtons = [...(waitSection?.querySelectorAll('button') ?? [])]
  const waitButton = label => waitButtons.find(button => button.textContent === label)
  check('UC-WAIT-CYCLE wait chain shows both directions, reasons, member names, tasks, ticket and message refs',
    /成员甲 等待 成员乙：回应等待/.test(waitText) && /成员乙 等待 成员甲：依赖等待/.test(waitText)
      && /准备接口/.test(waitText) && /联调接口/.test(waitText) && /T-000101/.test(waitText) && /M-000011/.test(waitText),
    waitText.slice(0, 400))
  check('UC-WAIT-CYCLE wait chain exposes all four actions and disables disallowed ones with reason',
    ['取消等待', '改派', '打破依赖', '终止任务'].every(label => Boolean(waitButton(label)))
      && waitButton('取消等待')?.disabled === false
      && waitButton('打破依赖')?.disabled === false
      && waitButton('改派')?.disabled === true && waitButton('终止任务')?.disabled === true
      && /当前不可执行：改派/.test(waitButton('改派')?.getAttribute('title') ?? ''),
    JSON.stringify(waitButtons.filter(button => ['取消等待', '改派', '打破依赖', '终止任务'].includes(button.textContent))
      .map(button => [button.textContent, button.disabled, button.getAttribute('title')])))
  const waitDisabledText = [...(waitSection?.querySelectorAll('[data-wait-disabled]') ?? [])].map(node => node.textContent).join(' | ')
  check('UC-WAIT-CYCLE disabled actions show localized reasons in visible text',
    /改派不可用：必需任务 PT-000001/.test(waitDisabledText) && /终止任务不可用：任务 PT-000001 仍在运行/.test(waitDisabledText),
    waitDisabledText.slice(0, 260))
  const depLockedCycle = { ...waitCycle, allowedActions: ['cancel_wait', 'break_dependency', 'terminate'],
    disabledReasons: { ...waitCycle.disabledReasons, reassign: 'coordination.wait.dependency-cycle-requires-break' } }
  const depLockedView = await waitMount([makeWaitCollab([depLockedCycle])], 'zh')
  const depLockedDisabled = [...(depLockedView.host.querySelectorAll('[data-wait-disabled]') ?? [])].map(node => node.textContent).join(' | ')
  check('UC-WAIT-CYCLE dependency cycle disables reassign with localized break-dependency reason',
    /改派不可用：依赖互等不能仅靠改派解除：请打破依赖或终止任务/.test(depLockedDisabled),
    depLockedDisabled.slice(0, 260))
  depLockedView.root.unmount(); depLockedView.host.remove()
  const waitRefs = [...(waitSection?.querySelectorAll('[data-wait-ref]') ?? [])]
  const waitRefKinds = new Set(waitRefs.map(node => node.getAttribute('data-wait-ref')))
  check('UC-WAIT-CYCLE wait chain exposes task, instance, ticket and message reference links',
    ['task', 'instance', 'ticket', 'message'].every(kind => waitRefKinds.has(kind))
      && waitRefs.every(node => node.tagName === 'BUTTON' && Boolean(node.textContent.trim())),
    JSON.stringify(waitRefs.map(node => [node.getAttribute('data-wait-ref'), node.textContent.trim()])))
  waitButton('取消等待')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(180)
  const waitModal = cycleView.host.querySelector('.sa-modal')
  const waitSubmit = () => [...(waitModal?.querySelectorAll('button') ?? [])].find(button => button.textContent === '确认解除')
  check('UC-WAIT-CYCLE resolve dialog requires a non-empty reason before submission',
    /解除理由（必填）/.test(waitModal?.textContent ?? '') && waitSubmit()?.disabled === true,
    waitModal?.textContent?.slice(0, 260))
  const waitReason = waitModal?.querySelector('textarea')
  if (waitReason) {
    const key = Object.keys(waitReason).find(name => name.startsWith('__reactProps'))
    waitReason[key].onChange({ target: { value: '撤销请求并通知对方' } })
  }
  await sleep(150)
  waitSubmit()?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const waitResolveCall = waitCalls.filter(item => item.options?.body?.action === 'wait.resolve').at(-1)
  const waitPayloadSent = waitResolveCall?.options?.body?.payload ?? {}
  check('UC-WAIT-CYCLE resolve posts action, cycle snapshot, requestId, message and reason',
    waitPayloadSent.action === 'cancel_wait' && waitPayloadSent.cycleId === 'WC-000001'
      && waitPayloadSent.snapshotHash === 'hash-wait-1' && typeof waitPayloadSent.requestId === 'string'
      && waitPayloadSent.requestId.length > 0 && waitPayloadSent.messageId === 'M-000011'
      && waitPayloadSent.reason === '撤销请求并通知对方', JSON.stringify(waitPayloadSent))
  const waitReceiptText = cycleView.host.querySelector('[aria-live="polite"]')?.textContent ?? ''
  check('UC-WAIT-CYCLE successful resolution announces decision, operator, time and reason in aria-live',
    /WD-000001/.test(waitReceiptText) && /ui-peer/.test(waitReceiptText) && /撤销请求并通知对方/.test(waitReceiptText),
    waitReceiptText.slice(0, 260))
  cycleView.root.unmount(); cycleView.host.remove()

  waitActionError = Object.assign(new Error('等待链已变化或已被解除'), { status: 409,
    details: { errorI18n: { code: 'coordination.wait.cycle-stale' } }, errorI18n: { code: 'coordination.wait.cycle-stale' } })
  const conflictView = await waitMount([makeWaitCollab([waitCycle])], 'zh')
  const conflictSection = conflictView.host.querySelector('.sa-wait-cycles')
  const conflictButtons = () => [...(conflictSection?.querySelectorAll('button') ?? [])]
  conflictButtons().find(button => button.textContent === '取消等待')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(160)
  const conflictModal = conflictView.host.querySelector('.sa-modal')
  const conflictReason = conflictModal?.querySelector('textarea')
  if (conflictReason) {
    const key = Object.keys(conflictReason).find(name => name.startsWith('__reactProps'))
    conflictReason[key].onChange({ target: { value: '陈旧的解除尝试' } })
  }
  await sleep(140)
  ;[...(conflictModal?.querySelectorAll('button') ?? [])].find(button => button.textContent === '确认解除')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const conflictNotice = conflictView.host.querySelector('[data-wait-conflict]')
  check('UC-WAIT-CYCLE stale resolution offers conflict notice and reload without leaving the dialog open',
    conflictNotice?.getAttribute('data-wait-conflict') === 'stale' && /等待链已变化/.test(conflictNotice?.textContent ?? '')
      && conflictView.host.querySelector('.sa-modal') === null,
    conflictNotice?.textContent?.slice(0, 220) ?? 'missing')
  const getsBeforeReload = waitCalls.filter(item => item.route === 'GET engine/collaborations').length
  ;[...(conflictNotice?.querySelectorAll('button') ?? [])].find(button => button.textContent === '刷新最新状态')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(250)
  check('UC-WAIT-CYCLE conflict reload refetches the collaboration state',
    waitCalls.filter(item => item.route === 'GET engine/collaborations').length > getsBeforeReload,
    `${getsBeforeReload} -> ${waitCalls.filter(item => item.route === 'GET engine/collaborations').length}`)
  conflictView.root.unmount(); conflictView.host.remove()
  waitActionError = null

  waitGetError = Object.assign(new Error('协同台账损坏，已失败关闭'), { status: 503,
    details: { errorI18n: { code: 'coordination.store-corrupt' } }, errorI18n: { code: 'coordination.store-corrupt' } })
  const corruptView = await waitMount([makeWaitCollab([waitCycle])], 'zh')
  const corruptNotice = corruptView.host.querySelector('[data-wait-corrupt]')
  check('UC-WAIT-CYCLE corrupt ledger fails closed with an explicit alert and reload action',
    corruptNotice?.getAttribute('role') === 'alert' && /协同台账损坏/.test(corruptNotice?.textContent ?? '')
      && /失败关闭/.test(corruptNotice?.textContent ?? '')
      && Boolean([...(corruptNotice?.querySelectorAll('button') ?? [])].find(button => button.textContent === '刷新最新状态')),
    corruptNotice?.textContent?.slice(0, 220) ?? 'missing')
  corruptView.root.unmount(); corruptView.host.remove()
  waitGetError = null

  const enView = await waitMount([makeWaitCollab([waitCycle])], 'en')
  const enWaitText = enView.host.querySelector('.sa-wait-cycles')?.textContent ?? ''
  const enButtons = [...(enView.host.querySelectorAll('.sa-wait-cycles button'))].map(button => button.textContent)
  check('UC-WAIT-CYCLE wait chain follows English copy',
    /Wait cycles/.test(enWaitText) && /Response wait/.test(enWaitText) && /Dependency wait/.test(enWaitText)
      && enButtons.includes('Cancel wait') && enButtons.includes('Reassign')
      && enButtons.includes('Break dependency') && enButtons.includes('Terminate task')
      && !/等待链|回应等待|依赖等待/.test(enWaitText), enWaitText.slice(0, 360))
  enView.root.unmount(); enView.host.remove()

  // unknown outbox 展示与 wait.reconcile 核对闭环。
  const unknownCollab = { ...makeWaitCollab([]), waitDecisions: [waitUnknownDecision], waitOutbox: [waitUnknownStep] }
  const outboxView = await waitMount([unknownCollab], 'zh')
  const outboxSection = outboxView.host.querySelector('[data-wait-outbox]')
  const outboxText = outboxSection?.textContent ?? ''
  check('UC-WAIT-CYCLE unknown outbox step shows status, kind, decision, attempts, note and reconcile entry',
    /解除恢复步骤/.test(outboxText) && /退出未确认/.test(outboxText) && /停止任务与关联工单/.test(outboxText)
      && /决定 WD-000009/.test(outboxText) && /已尝试 1 次/.test(outboxText) && /结果未知：待人工核对/.test(outboxText)
      && Boolean(outboxSection?.querySelector('[data-wait-step="wait:WD-000009:terminate_task:PT-000002"]'))
      && Boolean(outboxSection?.querySelector('button[data-wait-reconcile="WD-000009"]')),
    outboxText.slice(0, 360))
  const emptyOutboxView = await waitMount([makeWaitCollab([waitCycle])], 'zh')
  check('UC-WAIT-CYCLE empty outbox state explains no recovery steps yet',
    /暂无解除恢复步骤/.test(emptyOutboxView.host.querySelector('[data-wait-outbox]')?.textContent ?? ''),
    emptyOutboxView.host.querySelector('[data-wait-outbox]')?.textContent?.slice(0, 160) ?? 'missing')
  emptyOutboxView.root.unmount(); emptyOutboxView.host.remove()
  outboxSection?.querySelector('button[data-wait-reconcile="WD-000009"]')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(180)
  const reconcileModal = outboxView.host.querySelector('.sa-modal')
  check('UC-WAIT-CYCLE reconcile dialog explains verification and requires a non-empty reason',
    /核对退出未确认步骤/.test(reconcileModal?.textContent ?? '')
      && /请先确认关联工单或 Run 已停止退出/.test(reconcileModal?.textContent ?? '')
      && /核对理由（必填）/.test(reconcileModal?.textContent ?? '')
      && [...(reconcileModal?.querySelectorAll('button') ?? [])].find(button => button.textContent === '确认核对')?.disabled === true,
    reconcileModal?.textContent?.slice(0, 260) ?? 'missing')
  const reconcileTextarea = reconcileModal?.querySelector('textarea')
  if (reconcileTextarea) {
    const key = Object.keys(reconcileTextarea).find(name => name.startsWith('__reactProps'))
    reconcileTextarea[key].onChange({ target: { value: '确认工单已停止退出' } })
  }
  await sleep(150)
  ;[...(reconcileModal?.querySelectorAll('button') ?? [])].find(button => button.textContent === '确认核对')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const reconcileCall = waitCalls.filter(item => item.options?.body?.action === 'wait.reconcile').at(-1)
  check('UC-WAIT-CYCLE reconcile posts decisionId and reason to wait.reconcile',
    reconcileCall?.options?.body?.payload?.decisionId === 'WD-000009'
      && reconcileCall?.options?.body?.payload?.reason === '确认工单已停止退出',
    JSON.stringify(reconcileCall?.options?.body ?? null))
  const reconcileReceiptText = outboxView.host.querySelector('[data-wait-reconcile-receipt]')?.textContent ?? ''
  check('UC-WAIT-CYCLE reconcile receipt announces decision, step, operator, time and reason in aria-live',
    /WD-000009/.test(reconcileReceiptText) && /auth-peer/.test(reconcileReceiptText)
      && /确认工单已停止退出/.test(reconcileReceiptText)
      && outboxView.host.querySelector('[data-wait-reconcile-receipt]')?.getAttribute('aria-live') === 'polite',
    reconcileReceiptText.slice(0, 260))
  outboxView.root.unmount(); outboxView.host.remove()

  waitReconcileError = Object.assign(new Error('工单仍在运行，退出尚未确认，不能标记完成'), { status: 409,
    details: { errorI18n: { code: 'coordination.wait.run-active' } }, errorI18n: { code: 'coordination.wait.run-active' } })
  const reconcileFailView = await waitMount([unknownCollab], 'zh')
  reconcileFailView.host.querySelector('button[data-wait-reconcile="WD-000009"]')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(160)
  const failModal = reconcileFailView.host.querySelector('.sa-modal')
  const failTextarea = failModal?.querySelector('textarea')
  if (failTextarea) {
    const key = Object.keys(failTextarea).find(name => name.startsWith('__reactProps'))
    failTextarea[key].onChange({ target: { value: '尝试提前核对' } })
  }
  await sleep(140)
  ;[...(failModal?.querySelectorAll('button') ?? [])].find(button => button.textContent === '确认核对')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(300)
  const reconcileFail = reconcileFailView.host.querySelector('[data-wait-reconcile-error]')
  check('UC-WAIT-CYCLE failed reconcile keeps dialog open and shows an alert with the reason',
    reconcileFail?.getAttribute('role') === 'alert' && /核对失败/.test(reconcileFail?.textContent ?? '')
      && /退出尚未确认/.test(reconcileFail?.textContent ?? '')
      && Boolean(reconcileFailView.host.querySelector('.sa-modal')),
    reconcileFail?.textContent?.slice(0, 220) ?? 'missing')
  reconcileFailView.root.unmount(); reconcileFailView.host.remove()
  waitReconcileError = null

  const enOutboxView = await waitMount([unknownCollab], 'en')
  const enOutboxText = enOutboxView.host.querySelector('[data-wait-outbox]')?.textContent ?? ''
  check('UC-WAIT-CYCLE outbox and reconcile entry follow English copy',
    /Resolution recovery steps/.test(enOutboxText) && /Exit unconfirmed/.test(enOutboxText)
      && /Verify run exit/.test(enOutboxText) && !/解除恢复步骤|退出未确认|核对运行退出/.test(enOutboxText),
    enOutboxText.slice(0, 320))
  enOutboxView.root.unmount(); enOutboxView.host.remove()
  t.lang = 'zh'
}

{
  // AC-READONLY-ROLE-GUARD-02: role-guard pending/review panel exposes confirm/reassign with dialogs, focus,
  // snapshot binding, disabled reasons and both languages.
  const host = document.createElement('div')
  document.body.appendChild(host)
  const rRoot = ReactDOM.createRoot(host)
  const surface = { current: host }
  const calls = []
  const notes = []
  let done = 0
  const guardBase = {
    status: 'pending_human', reasonCode: 'role_guard_prompt_conflict', confirmable: true, reviewRequired: false,
    snapshot: { snapshotDigest: 'abcdef1234567890', roleId: 'role-ro', roleVersion: 3, roleName: '调查员' },
    conflictPoints: [{ field: 'task.prompt', excerpt: '顺便改一下代码', rule: 'write-instruction' }],
    basis: { task: { structuredWrite: false } },
  }
  const actions = {
    instances: async () => ({ instances: [
      { id: 'inst-ro', name: '只读实例', roleId: 'role-ro', roleStatus: 'active', status: 'idle', effectiveBrief: { workType: 'investigation', readOnly: true } },
      { id: 'inst-neutral', name: '中性实例', roleId: 'role-neutral', roleStatus: 'active', status: 'idle', effectiveBrief: { workType: 'neutral', responsibilities: '协助整理资料' } },
      { id: 'inst-ro-norm', name: '只读约束实例', roleId: 'role-ro-norm', roleStatus: 'active', status: 'idle', effectiveBrief: { workType: 'development', norms: '只读，不得修改代码' } },
      { id: 'inst-rw', name: '实现实例', roleId: 'role-rw', roleStatus: 'active', status: 'idle', effectiveBrief: { workType: 'development', responsibilities: '实现需求并修改代码' } },
    ] }),
    roleGuardDecision: async payload => { calls.push(payload); return { ok: true } },
  }
  const mountGuard = (guard, target = { targetType: 'ticket', targetId: 't1', expectedRevision: 4 }) => {
    rRoot.render(React.createElement(Panel.Provider, { value: { t, notify: (text, tone) => notes.push({ text, tone }), surface } },
      React.createElement(PanelState.Provider, { value: { actions } },
        React.createElement(RoleGuardPanel, { guard, target, onDone: async () => { done += 1 } }))))
  }
  mountGuard(guardBase)
  await sleep(120)
  const pending = host.querySelector('[data-testid="role-guard-panel"]')
  const pendingText = pending?.textContent ?? ''
  const buttons = () => [...(host.querySelectorAll('.sa-role-guard-actions button') ?? [])]
  check('role guard pending panel renders status, conflict points, snapshot and enabled confirm/reassign (AC-READONLY-ROLE-GUARD-02)',
    pending?.getAttribute('role') === 'status' && /临时说明与岗位约束冲突/.test(pendingText)
      && /task\.prompt/.test(pendingText) && /顺便改一下代码/.test(pendingText) && /abcdef123456/.test(pendingText)
      && buttons().length === 2 && buttons().every(button => !button.disabled)
      && Boolean(host.querySelector('.sa-role-guard-points li')), pendingText.slice(0, 200))
  buttons()[0]?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(80)
  const confirmModal = host.querySelector('.sa-modal')
  const confirmDialogText = confirmModal?.textContent ?? ''
  check('role guard confirm dialog explains scope, locks scroll, focuses dialog and returns focus on Esc (AC-READONLY-ROLE-GUARD-02)',
    confirmModal?.getAttribute('role') === 'dialog' && /确认范围/.test(confirmDialogText)
      && /仅当前输入与岗位快照/.test(confirmDialogText) && document.activeElement === confirmModal
      && host.querySelector('.sa-modal-footer button') && !host.querySelector('.sa-modal-root [role="alert"]'),
    confirmDialogText.slice(0, 220))
  const modalButtons = () => [...(host.querySelectorAll('.sa-modal button') ?? [])]
  const submitConfirm = modalButtons().find(button => button.textContent === '确认按只读继续')
  submitConfirm?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(60)
  check('role guard confirm requires a reason before calling the host',
    host.querySelector('.sa-modal [role="alert"]')?.textContent?.includes('理由') && calls.length === 0,
    host.querySelector('.sa-modal [role="alert"]')?.textContent ?? 'missing')
  const reasonInput = host.querySelector('.sa-modal input')
  if (reasonInput) {
    const key = Object.keys(reasonInput).find(name => name.startsWith('__reactProps'))
    reasonInput[key].onChange({ target: { value: '按只读范围输出报告' } })
  }
  await sleep(60)
  modalButtons().find(button => button.textContent === '确认按只读继续')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(160)
  const confirmCall = calls[0]
  check('role guard confirm posts snapshot-bound idempotent decision and refreshes',
    confirmCall?.action === 'confirm_readonly' && confirmCall?.targetType === 'ticket' && confirmCall?.targetId === 't1'
      && confirmCall?.reason === '按只读范围输出报告' && confirmCall?.expectedSnapshot === 'abcdef1234567890'
      && confirmCall?.expectedRevision === 4 && /^ui-/.test(confirmCall?.requestId ?? '')
      && done === 1 && notes.length === 1 && !host.querySelector('.sa-modal'),
    JSON.stringify(confirmCall ?? null))
  // Esc closes the dialog and returns focus to the trigger.
  const trigger = buttons()[1]
  trigger?.focus()
  trigger?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  await sleep(80)
  check('role guard reassign shows writable-target picker and scope copy',
    /改派将按目标实例的冻结说明重新判定守卫/.test(host.querySelector('.sa-modal')?.textContent ?? '') && Boolean(host.querySelector('.sa-modal select'))
      && !/只读实例|中性实例|只读约束实例/.test(host.querySelector('.sa-modal select')?.textContent ?? '')
      && /实现实例/.test(host.querySelector('.sa-modal select')?.textContent ?? ''),
    host.querySelector('.sa-modal')?.textContent?.slice(0, 180) ?? 'missing')
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await sleep(80)
  check('role guard reassign dialog closes on Esc and restores trigger focus',
    !host.querySelector('.sa-modal') && document.activeElement === trigger,
    `open=${Boolean(host.querySelector('.sa-modal'))} focus=${document.activeElement?.tagName}`)
  // Structured write rejections and needs_review cannot be confirmed.
  mountGuard({ ...guardBase, status: 'rejected', reasonCode: 'role_guard_readonly_write', confirmable: false, basis: { task: { structuredWrite: true } } }, { targetType: 'workflow-node', targetId: 'n1' })
  await sleep(80)
  const rejectedConfirm = buttons()[0]
  const rejectedReason = host.querySelector('#sa-role-guard-confirm-reason')?.textContent ?? ''
  check('role guard rejected/write panel disables confirmation with a visible reason and keeps reassign available (AC-READONLY-ROLE-GUARD-01/02)',
    rejectedConfirm?.disabled === true && rejectedConfirm?.getAttribute('aria-describedby') === 'sa-role-guard-confirm-reason'
      && /只能改派/.test(rejectedReason) && buttons()[1]?.disabled === false
      && /只读岗位不能承接写任务/.test(host.querySelector('[data-testid="role-guard-panel"]')?.textContent ?? ''),
    `reason=${rejectedReason}`)
  mountGuard({ ...guardBase, status: 'needs_review', reasonCode: 'role_guard_review_required', confirmable: false, reviewRequired: true })
  await sleep(80)
  const reviewText = host.querySelector('[data-testid="role-guard-panel"]')?.textContent ?? ''
  check('role guard needs_review waits for a human and disables automatic confirm',
    /需人工审阅/.test(reviewText) && buttons()[0]?.disabled === true && /不满足按只读继续的确认条件/.test(host.querySelector('#sa-role-guard-confirm-reason')?.textContent ?? ''),
    reviewText.slice(0, 200))
  mountGuard({ ...guardBase, status: 'allowed', reasonCode: null,
    decision: { id: 'rgd_receipt', action: 'confirm_readonly', actor: 'u1', at: '2026-12-19T00:00:00Z', reason: '按只读范围输出报告' },
    ignoredConflictPoints: guardBase.conflictPoints })
  await sleep(80)
  const receiptText = host.querySelector('[data-testid="role-guard-panel"]')?.textContent ?? ''
  check('role guard allowed receipt renders ignored conflict points recorded on the guard',
    /task\.prompt/.test(receiptText) && /顺便改一下代码/.test(receiptText) && /已记录决定/.test(receiptText),
    receiptText.slice(0, 220))
  t.lang = 'en'
  mountGuard({ ...guardBase, status: 'pending_human' })
  await sleep(80)
  const enText = host.querySelector('[data-testid="role-guard-panel"]')?.textContent ?? ''
  check('role guard panel renders English copy without leaking Chinese',
    /Temporary instructions conflict with the role constraint/.test(enText) && !/临时说明与岗位约束冲突|确认按只读继续/.test(enText),
    enText.slice(0, 220))
  t.lang = 'zh'
  rRoot.unmount(); host.remove()

  // Cross-backend bridge view: production component renders package summary, refusal/unknown alerts,
  // keyboard-operable reconcile/downgrade actions, focus on the first control, and zh/en refusal copy.
  {
    const bridgeHost = document.createElement('div')
    document.body.appendChild(bridgeHost)
    const bridgeRoot = ReactDOM.createRoot(bridgeHost)
    const bridgePkg = {
      packageId: 'pkg-r-1', schemaVersion: 1, goalId: 'G-1', planId: 'P-1', planRevision: 2,
      taskId: 'T-1', taskVersion: 1, instructionsEffective: '按受控任务包执行',
      permissions: { allowTools: ['read'], denyTools: ['deploy'], writeRoots: ['ebs'], network: 'none' },
      toolConstraints: { requiredTools: ['read'], enforcement: 'unconstrained' },
      budget: { limitTokens: 1000, usedTokens: 100, reservedTokens: 50, reservationId: 'res-9' },
      evidenceRefs: ['gate:1'],
      sender: { instanceId: 'A-1', backend: 'codex', botId: 'bot-1', runId: 'R-1', roleId: 'role-1', roleVersion: 1 },
      target: { goalId: 'G-1', collaborationId: 'C-1', planId: 'P-1', planRevision: 2, contractRevision: 1, target: 'tgt-1' },
    }
    const bridgeAttempt = { attemptId: 'att-1', state: 'unknown', requestKey: 'req-1', runId: 'R-1', revision: 2, goalId: 'G-1' }
    const bridgeCalls = []
    let released = false
    const bridgeCall = async (route, options) => {
      bridgeCalls.push({ route, options })
      if (route === 'GET engine/bridge') return {
        packages: [bridgePkg], attempts: [{ ...bridgeAttempt, ...(released ? { state: 'released' } : {}) }],
        grants: [], receipts: [{ packageId: 'hp-1', instanceId: 'A-2', chargeKey: 'res-9|R-2' }],
      }
      if (route === 'POST engine/bridge/reconcile') { released = true; return { attempt: { state: 'released' } } }
      if (route === 'POST engine/collaboration/:id/action') return { revision: 3 }
      throw new Error(`unexpected route ${route}`)
    }
    const mountBridge = call => bridgeRoot.render(React.createElement(Panel.Provider,
      { value: { t, call, navigate() {}, notify() {}, openSession() {}, terminalView: null,
        currentSessionId: null, route: { page: 'tickets' }, refreshPanel() {}, registerReload() { return () => {} } } },
      React.createElement(BridgeView, { goalId: 'G-1', collabId: 'C-1', showHandoff: true })))
    mountBridge(bridgeCall)
    await sleep(150)
    const bridgeText = bridgeHost.textContent ?? ''
    check('AC-CROSS-BACKEND-BRIDGE-01/02 桥视图展示任务包摘要、权限工具和运行预留、来源与接手回执',
      /目标 G-1 · 计划 P-1 rev 2 · 任务 T-1 v1/.test(bridgeText)
        && /允许 read；禁止 deploy；写根 ebs；网络 no/.test(bridgeText)
        && /工具约束：read（unconstrained）/.test(bridgeText)
        && /运行预留号 res-9/.test(bridgeText) && !/限额 1000|预算余额/.test(bridgeText)
        && /发送身份：A-1 · codex · run R-1 · 角色 role-1 v1/.test(bridgeText)
        && /权限子集与运行预留核对通过/.test(bridgeText), bridgeText.slice(0, 420))
    const holdingAlert = [...bridgeHost.querySelectorAll('[role="alert"]')]
      .find(node => /等待核对/.test(node.textContent ?? ''))
    const reconcileButton = [...bridgeHost.querySelectorAll('button')]
      .find(node => node.textContent === '核对占用…')
    const downgradeButton = [...bridgeHost.querySelectorAll('button')]
      .find(node => node.textContent === '确认降级…')
    check('AC-CROSS-BACKEND-BRIDGE-02 unknown 占位以 alert 呈现，核对与降级均为原生 button',
      Boolean(holdingAlert) && /att-1/.test(holdingAlert.textContent ?? '')
        && reconcileButton?.tagName === 'BUTTON' && downgradeButton?.tagName === 'BUTTON'
        && holdingAlert.closest('li')?.textContent.includes('req-1'), holdingAlert?.textContent ?? 'no alert')
    reconcileButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(100)
    const dialog = bridgeHost.querySelector('[role="dialog"]')
    const dialogSelect = dialog?.querySelector('select')
    check('AC-CROSS-BACKEND-BRIDGE-02 打开显式核对后焦点落在首个可操作控件',
      Boolean(dialog) && Boolean(dialogSelect) && document.activeElement === dialogSelect,
      `dialog=${Boolean(dialog)} focus=${document.activeElement?.tagName}`)
    const dialogCancel = [...(dialog?.querySelectorAll('button') ?? [])].find(node => node.textContent === '取消')
    dialogSelect?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }))
    await sleep(40)
    check('AC-CROSS-BACKEND-BRIDGE-03 dialog 焦点陷阱：Shift+Tab 从首个控件回绕到末个控件',
      document.activeElement === dialogCancel, `focus=${document.activeElement?.textContent ?? document.activeElement?.tagName}`)
    dialogCancel?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    await sleep(40)
    check('AC-CROSS-BACKEND-BRIDGE-03 dialog 焦点陷阱：Tab 从末个控件回绕到首个控件',
      document.activeElement === dialogSelect, `focus=${document.activeElement?.tagName}`)
    const reasonInput = dialog?.querySelector('input')
    const submitButton = [...(dialog?.querySelectorAll('button') ?? [])]
      .find(node => node.textContent === '提交显式核对')
    check('AC-CROSS-BACKEND-BRIDGE-02 核对原因未填时提交禁用',
      Boolean(submitButton) && submitButton.disabled === true && Boolean(reasonInput), String(submitButton?.disabled))
    if (reasonInput) {
      const key = Object.keys(reasonInput).find(name => name.startsWith('__reactProps'))
      reasonInput[key].onChange({ target: { value: '确认未执行已释放' } })
    }
    await sleep(60)
    submitButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(150)
    const reconcilePost = bridgeCalls.find(item => item.route === 'POST engine/bridge/reconcile')
    check('AC-CROSS-BACKEND-BRIDGE-02 核对提交携带 attemptId/expectedRevision/outcome/reason 并刷新为已核对',
      reconcilePost?.options?.body?.attemptId === 'att-1' && reconcilePost?.options?.body?.expectedRevision === 2
        && reconcilePost?.options?.body?.outcome === 'released' && reconcilePost?.options?.body?.reason === '确认未执行已释放'
        && /已核对：尝试 att-1 状态 released/.test(bridgeHost.textContent ?? ''),
      JSON.stringify(reconcilePost?.options?.body ?? null))
    downgradeButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(120)
    const downgradeDialog = [...bridgeHost.querySelectorAll('[role="dialog"]')]
      .find(node => node.getAttribute('aria-label') === '工具约束降级确认')
    const downgradeConfirm = [...(downgradeDialog?.querySelectorAll('button') ?? [])]
      .find(node => node.textContent === '确认降级并生成新修订')
    check('AC-CROSS-BACKEND-BRIDGE-02 降级需独立确认对话框，未确认前不提交任何改写',
      Boolean(downgradeDialog) && Boolean(downgradeConfirm) && document.activeElement === downgradeConfirm
        && bridgeCalls.filter(item => item.route === 'POST engine/collaboration/:id/action').length === 0,
      `dialog=${Boolean(downgradeDialog)} posts=${bridgeCalls.filter(item => item.route === 'POST engine/collaboration/:id/action').length}`)
    downgradeDialog?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await sleep(80)
    check('AC-CROSS-BACKEND-BRIDGE-03 降级确认框 Escape 关闭并还原焦点到触发按钮',
      !bridgeHost.querySelector('[role="dialog"]') && document.activeElement === downgradeButton
        && bridgeCalls.filter(item => item.route === 'POST engine/collaboration/:id/action').length === 0,
      `dialog=${Boolean(bridgeHost.querySelector('[role="dialog"]'))} focus=${document.activeElement?.textContent ?? document.activeElement?.tagName}`)
    downgradeButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(80)
    const reopenDialog = [...bridgeHost.querySelectorAll('[role="dialog"]')]
      .find(node => node.getAttribute('aria-label') === '工具约束降级确认')
    const reopenConfirm = [...(reopenDialog?.querySelectorAll('button') ?? [])]
      .find(node => node.textContent === '确认降级并生成新修订')
    reopenConfirm?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(120)
    const downgradePost = bridgeCalls.find(item => item.route === 'POST engine/collaboration/:id/action')
    check('AC-CROSS-BACKEND-BRIDGE-02 显式确认降级才提交 bridge.tool-downgrade，不自动改写权限',
      downgradePost?.options?.body?.action === 'bridge.tool-downgrade'
        && downgradePost?.options?.body?.payload?.confirmed === true
        && bridgeCalls.filter(item => item.route === 'POST engine/collaboration/:id/action').length === 1
        && /已生成计划修订 3/.test(bridgeHost.textContent ?? ''),
      JSON.stringify(downgradePost?.options?.body ?? null))
    t.lang = 'en'
    mountBridge(async route => {
      if (route === 'GET engine/bridge') throw { status: 403, message: 'forged',
        details: { errorI18n: { code: 'bridge.refused.forged-origin',
          values: { field: 'sender.backend', expected: 'dsh', actual: 'codex' } } } }
      throw new Error('unexpected')
    })
    await sleep(120)
    const refusalAlert = bridgeHost.querySelector('.sa-error[role="alert"]')
    const retryButton = [...bridgeHost.querySelectorAll('button')]
      .find(node => node.textContent === 'Retry')
    check('AC-CROSS-BACKEND-BRIDGE-01/03 拒绝原因以 alert 显示具体字段与中英文文案',
      Boolean(refusalAlert) && /Forged origin refused: field sender\.backend expected dsh, actual codex/.test(refusalAlert.textContent ?? '')
        && !/伪造来源/.test(refusalAlert.textContent ?? ''), refusalAlert?.textContent ?? 'no alert')
    check('AC-CROSS-BACKEND-BRIDGE-03 错误出现后焦点落到首个可操作控件（重试）',
      Boolean(retryButton) && document.activeElement === retryButton,
      `focus=${document.activeElement?.textContent ?? document.activeElement?.tagName}`)
    t.lang = 'zh'
    bridgeRoot.unmount(); bridgeHost.remove()
  }

  const parity = parityGaps()
  check('every prototype block the panel claims to render still carries its class',
    parity.missing.length === 0, `${parity.missing.length} of ${parity.total} missing: ${parity.missing.slice(0, 6).join(' | ')}`)
}
check('no render/runtime errors', errors.length === 0, errors.slice(0, 3).join(' | '))
const failed = checks.filter(item => !item.ok)
console.log(JSON.stringify({ ok: failed.length === 0, checks, skipped, calls: [...new Set(calls)].slice(0, 20) }, null, 2))
// The gate only keeps the tail of a command's output (executor.js OUTPUT_TAIL = 4000 bytes), and the JSON above is
// ~40KB, so a failing assertion's `FAIL` line would be cut away. Repeat the failure summary AFTER the JSON so the
// evidence the repair worker receives names the failed checks instead of showing only the payload's tail.
if (failed.length) {
  console.log(`FAILED ${failed.length}/${checks.length}: ${failed.map(item => item.name).join(' | ')}`)
  for (const item of failed.slice(0, 3)) console.log(`DETAIL ${item.name}: ${String(item.detail).slice(-500)}`)
}
if (skipped.length) console.log(`SKIPPED ${skipped.length}: ${skipped.map(item => item.name).join(' | ')}`)
try { triggerRoot?.unmount?.(); sourceListRoot?.unmount?.(); sourceRoot?.unmount?.(); goneRoot?.unmount?.(); pushRoot?.unmount?.(); rootDom.unmount(); dom.window.close() } catch { /* best effort */ }
process.exit(failed.length === 0 ? 0 : 1)
