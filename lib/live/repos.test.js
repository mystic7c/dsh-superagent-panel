import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeGates, normalizeRepo, repoSummary } from './repos.js'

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
