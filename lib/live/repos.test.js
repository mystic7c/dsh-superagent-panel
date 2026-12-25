import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeGates, normalizeRepo, normalizeRepos, repoSummary, repoOf, ticketRepo, configRepos, repoToken } from './repos.js'

test('an explicit unknown repository never borrows the default repository', () => {
  const config = { defaultRepo: 'a', repos: [{ id: 'a', repo: '/tmp/a' }, { id: 'b', repo: '/tmp/b' }] }
  assert.equal(repoOf(config, 'missing'), undefined)
  assert.equal(ticketRepo(config, { repoId: 'missing' }), undefined)
  assert.equal(ticketRepo(config, {}), config.repos[0])
})

test('unnormalised top-level repository fields do not create a repository', () => {
  assert.deepEqual(configRepos({ repo: '/tmp/legacy', gitlab: { project: 'group/legacy' } }), [])
  assert.equal(repoOf({ repo: '/tmp/legacy' }), undefined)
})

test('an explicit repository never inherits another target from top-level fields', () => {
  const config = normalizeRepos({ repo: '/tmp/legacy', baseBranch: 'legacy', featurePrefix: 'old/',
    worktreeRoot: '/tmp/legacy-wt', gitlab: { baseUrl: 'https://legacy.invalid', project: 'old/project',
      targetBranch: 'legacy', tokenFile: '/tmp/legacy-token', uatUrl: 'https://legacy.invalid/uat',
      healthUrl: 'https://legacy.invalid/health' }, executor: { gates: [] },
    repos: [{ id: 'target', repo: '/tmp/target' }] })
  const target = config.repos[0]
  assert.equal(target.repo, '/tmp/target')
  assert.equal(target.baseBranch, undefined)
  assert.equal(target.featurePrefix, 'feature/')
  assert.equal(target.worktreeRoot, undefined)
  assert.equal(target.gitlab.baseUrl, undefined)
  assert.equal(target.gitlab.project, undefined)
  assert.equal(target.gitlab.targetBranch, undefined)
  assert.equal(target.gitlab.tokenFile, undefined)
  assert.equal(target.gitlab.uatUrl, undefined)
  assert.equal(target.gitlab.healthUrl, undefined)
  assert.ok(target.gates.length > 0)
})

test('a repository token is keyed by repository id and cannot borrow the legacy token', () => {
  const repos = [{ id: 'a' }, { id: 'b' }]
  const loaded = { config: { repos }, tokens: { gitlab: 'legacy', repoTokens: { a: 'token-a' } } }
  assert.equal(repoToken(loaded, repos[0]), 'token-a')
  assert.equal(repoToken(loaded, repos[1]), undefined)
  assert.equal(repoToken({ ...loaded, tokens: { gitlab: 'legacy' } }, repos[0]), undefined)
})

test('an explicit empty gate list means no gates, a missing list gets the defaults', () => {
  // `[]` used to fall back to the standard gates, so "this repository runs no gates" was not configurable (review H17).
  assert.deepEqual(normalizeGates([], 'web'), [])
  assert.ok(normalizeGates(undefined, 'web').length > 0)
})

test('an old repositories[].workerPreset is ignored, not carried into the normalized repo', () => {
  // The per-repository preset was removed with executor.workerPreset in 1.4.0; only a Bot may name a preset now.
  const repo = normalizeRepo({ id: 'web-app', repo: '/tmp/web-app', workerPreset: 'creator' }, {}, 0)
  assert.equal(repo.id, 'web-app')
  assert.equal(repo.workerPreset, undefined)
})


test('repository bots merge the multi-selection and the legacy single bot', () => {
  const repo = normalizeRepo({ id: 'ebs', repo: '/tmp/ebs', bots: ['beta', 'alpha', 'alpha', 'x', 'ALPHA'], bot: 'legacy' }, {}, 0)
  // `x` is too short; `A` folds onto `a`; the legacy `bot` is shown as one selected entry too.
  assert.deepEqual(repo.bots, ['beta', 'alpha', 'legacy'])
  assert.equal(repo.bot, 'legacy')
})

test('a repository without any Bot selection keeps no bots field', () => {
  const repo = normalizeRepo({ id: 'ebs', repo: '/tmp/ebs' }, {}, 0)
  assert.equal(repo.bots, undefined)
})


test('a repository summary carries the Bot selection to the panel', () => {
  // The editor loads repos from the config summary, not from live.json; a field missing here is invisible in the UI.
  const repo = normalizeRepo({ id: 'ebs', repo: '/tmp/ebs', bots: ['beta', 'alpha'] }, {}, 0)
  const summary = repoSummary({ tokens: {}, config: { repos: [] } }, repo)
  assert.deepEqual(summary.bots, ['beta', 'alpha'])
  assert.equal(summary.bot, undefined)
})

test('repository specs normalise to the ac-table default, keep an override and honour an explicit null', () => {
  const fallback = normalizeRepo({ id: 'web', repo: '/tmp/web' }, {}, 0)
  assert.deepEqual(fallback.specs, { kind: 'ac-table', path: 'docs/specs/use-cases' })
  const custom = normalizeRepo({ id: 'web', repo: '/tmp/web', specs: { kind: 'ac-table', path: 'spec/ac', idPattern: '^AC-\\d+$' } }, {}, 0)
  assert.deepEqual(custom.specs, { kind: 'ac-table', path: 'spec/ac', idPattern: '^AC-\\d+$' })
  const disabled = normalizeRepo({ id: 'web', repo: '/tmp/web', specs: null }, {}, 0)
  assert.equal(disabled.specs, null)
  const summary = repoSummary({ tokens: {}, config: { repos: [] } }, disabled)
  assert.equal(summary.specs, null)
})

test('repository specs preserve spec-v1 kind, path and registry defaults', () => {
  const fallback = normalizeRepo({ id: 'web', repo: '/tmp/web', specs: { kind: 'spec-v1' } }, {}, 0)
  assert.deepEqual(fallback.specs, { kind: 'spec-v1', path: 'docs/specs', registry: 'docs/specs/registry.json' })
  const custom = normalizeRepo({
    id: 'web', repo: '/tmp/web', specs: { kind: 'spec-v1', path: 'specs', registry: 'meta/registry.json', idPattern: '^AC-\\d+$' },
  }, {}, 0)
  assert.deepEqual(custom.specs, { kind: 'spec-v1', path: 'specs', registry: 'meta/registry.json', idPattern: '^AC-\\d+$' })
  const unknown = normalizeRepo({ id: 'web', repo: '/tmp/web', specs: { kind: 'future', path: 'spec/ac' } }, {}, 0)
  assert.deepEqual(unknown.specs, { kind: 'ac-table', path: 'spec/ac' })
})

test('M09：repo.workflow 缺省关闭，启用后归一化模板/硬规则/预算，未知模板保留原值供启动拒绝与诊断', () => {
  const off = normalizeRepo({ id: 'web', repo: '/tmp/web' }, {}, 0)
  assert.equal(off.workflow.enabled, false)
  assert.equal(off.workflow.execution.profiles.default.backend, 'dsh')
  assert.equal(off.workflow.template, 'validation-only')
  assert.deepEqual(off.workflow.nonWaivable, [])
  assert.equal(off.workflow.plan.maxRounds, 5)
  const on = normalizeRepo({ id: 'web', repo: '/tmp/web', workflow: { enabled: true, template: 'validation-only',
    nodeBots: { 'node-1': 'Beta', 'bad id': 'x' }, nonWaivable: ['ac-ord-001'], requiredCi: ['unit'], plan: { maxRounds: 99 } } }, {}, 0)
  assert.equal(on.workflow.enabled, true)
  assert.equal(on.workflow.nodeBots,undefined)
  assert.equal(on.workflow.execution.profiles.default.backend,'dsh')
  assert.deepEqual(on.workflow.nonWaivable, ['AC-ORD-001'])
  // 预算是规划值：越界按上限截断，而不是拒绝整份配置。
  assert.equal(on.workflow.plan.maxRounds, 20)
  const summary = repoSummary({ tokens: {}, config: { repos: [] } }, on)
  assert.equal(summary.workflow.enabled, true)
  const unknown = normalizeRepo({ id: 'web', repo: '/tmp/web', workflow: { enabled: true, template: 'dance' } }, {}, 0)
  assert.equal(unknown.workflow.template, 'dance')
})
