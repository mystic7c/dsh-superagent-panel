import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  effectiveSettingsOf, impactPreviewOf, settingsSnapshotOf,
} from './config-impact.js'
import { listLiveConfigHistory, previewRestoreLiveConfig, restoreLiveConfig, updateLiveConfig, updateRepoDefinition } from './live-json.js'

const repoConfig = (dir, workflow = {}) => ({
  enabled: true,
  octo: { tokenFile: '/secret/octo.token', token: 'octo-plain-secret' },
  executor: { enabled: true, maxConcurrent: 2, routing: { defaultBackend: 'dsh' }, workers: { dsh: { enabled: true } } },
  repos: [{
    id: 'ebs', name: 'EBS', kind: 'web', repo: dir, baseBranch: 'develop',
    gitlab: { project: 'group/ebs', targetBranch: 'develop', tokenFile: '/secret/gitlab.token' },
    workflow: { execution: {assistance:{mode:'off',roles:[]}}, nodeRoles: {}, stageRoles: {}, ...workflow },
  }],
})

test('AC-CONFIG-PREVIEW-01 preview covers budget, assistance, roles and routing only for changed effective values', () => {
  const before = {
    executor: { maxConcurrent: 2, routing: { defaultBackend: 'dsh' }, workers: { dsh: { enabled: true } } },
    repos: [{
      id: 'ebs', workflow: { execution: {assistance:{mode:'off',roles:[]}}, nodeRoles: { implement: 'worker-basic' }, stageRoles: {} },
    }],
  }
  const after = {
    executor: {
      maxConcurrent: 4,
      routing: { defaultBackend: 'codex', fallback: ['dsh'] },
      workers: { dsh: { enabled: true }, codex: { enabled: true } },
    },
    repos: [{
      id: 'ebs', workflow: {
        execution: {assistance:{mode:'on-demand',roles:[]}}, nodeRoles: { implement: 'oracle-dev' }, stageRoles: { validate: 'qa' },
      },
    }],
  }
  const rows = impactPreviewOf(before, after, { running: 2 })
  assert.deepEqual(rows.map(row => row.key),
    ['budget', 'assistance:ebs', 'roles:ebs:nodeRoles', 'roles:ebs:stageRoles', 'routing', 'workers'])
  assert.deepEqual(rows.map(row => row.textKey),
    ['st.impactBudget', 'st.impactAssistance', 'st.impactRoles', 'st.impactRoles', 'st.impactRouting', 'st.impactWorkers'])
  for (const row of rows) {
    assert.equal(row.effectiveScope, 'new-runs')
    assert.equal(row.historySnapshot, true)
    assert.equal(row.values.running, 2)
    assert.equal(row.values.target, row.kind === 'budget' || row.kind === 'routing' || row.kind === 'workers' ? 'executor' : 'ebs')
  }
  assert.equal(rows[0].values.from, 2)
  assert.equal(rows[0].values.to, 4)
  assert.equal(rows[1].values.from, 'off')
  assert.equal(rows[1].values.to, 'on-demand')
  assert.equal(rows[2].values.scope, 'nodeRoles')
  assert.deepEqual(rows[2].values.roles, ['implement'])
  assert.equal(rows[2].values.from, 'implement=worker-basic')
  assert.equal(rows[2].values.to, 'implement=oracle-dev')
  assert.equal(rows[4].values.from, 'dsh')
  assert.equal(rows[4].values.to, 'codex > dsh')
  assert.equal(rows[5].values.from, 'dsh:on')
  assert.equal(rows[5].values.to, 'codex:on, dsh:on')
  // Deterministic: same input, same output; no-change and partial old configs do not throw or invent rows.
  assert.deepEqual(impactPreviewOf(before, after, { running: 2 }), rows)
  assert.deepEqual(impactPreviewOf(before, before, { running: 2 }), [])
  assert.deepEqual(impactPreviewOf({}, {}, { running: 0 }), [])
  assert.deepEqual(effectiveSettingsOf({}), {
    'executor.maxConcurrent': 2,
    'executor.routing': {},
    'executor.workers': {},
  })
  const fallbackRows = impactPreviewOf({}, {
    executor: { maxConcurrent: 5 },
    repos: [{ id: 'old', workflow: { execution: {assistance:{mode:'on-demand',roles:[]}}, nodeRoles: { implement: 'dev' } } }],
  }, { running: 1 })
  assert.deepEqual(fallbackRows.map(row => row.key), ['budget', 'assistance:old', 'roles:old:nodeRoles'])
  assert.equal(fallbackRows[0].values.from, 2)
})

test('AC-CONFIG-PREVIEW-02 save records effective values and authoritative preview in a secret-free snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-config-preview-'))
  try {
    await writeFile(join(dir, 'live.json'), JSON.stringify(repoConfig(dir)))
    const rawBefore = JSON.parse(await readFile(join(dir, 'live.json'), 'utf8'))
    const result = await updateLiveConfig(dir, {
      'executor.maxConcurrent': 4,
      'repos.ebs.workflow.execution.assistance.mode': 'on-demand',
      'repos.ebs.workflow.nodeRoles': { implement: 'oracle-dev' },
      'executor.routing': { defaultBackend: 'codex' },
    }, { context: { running: 3 } })
    const rawAfter = JSON.parse(await readFile(join(dir, 'live.json'), 'utf8'))
    const expectedPreview = impactPreviewOf(rawBefore, rawAfter, { running: 3 })
    assert.deepEqual(result.preview, expectedPreview)
    assert.equal(result.effective['executor.maxConcurrent'], 4)
    assert.equal(result.effective['repos.ebs.workflow.execution.assistance.mode'], 'on-demand')
    assert.deepEqual(result.effective['repos.ebs.workflow.nodeRoles'], { implement: 'oracle-dev' })
    assert.deepEqual(result.applied.sort(), [
      'executor.maxConcurrent', 'executor.routing',
      'repos.ebs.workflow.execution.assistance.mode', 'repos.ebs.workflow.nodeRoles',
    ])

    const entries = await listLiveConfigHistory(dir)
    assert.equal(entries.length, 1)
    const entry = entries[0]
    assert.equal(entry.schemaVersion, 2)
    assert.deepEqual(entry.preview, result.preview)
    assert.equal(entry.effective['executor.maxConcurrent'], 4)
    const change = entry.changes.find(item => item.key === 'executor.maxConcurrent')
    assert.deepEqual([change.before, change.after], ['2', '4'])
    assert.ok(entry.changes.some(item => item.key === 'repos.ebs.workflow.execution.assistance.mode'))
    assert.doesNotMatch(JSON.stringify(entry), /secret|tokenFile|octo-plain-secret/)
    const fileNames = await readdir(join(dir, 'live-history'))
    const snapshotText = await readFile(join(dir, 'live-history', fileNames[0]), 'utf8')
    assert.doesNotMatch(snapshotText, /\/secret\/|octo-plain-secret/)
    assert.equal(JSON.parse(snapshotText).effective['executor.maxConcurrent'], 4)

    // Unknown secret patches are still rejected; token files never enter snapshots or history views.
    await assert.rejects(() => updateLiveConfig(dir, { 'octo.token': 'leak' }), /不支持的设置项/)
    await assert.rejects(() => updateLiveConfig(dir, { 'executor.maxConcurrent': 21 }), /1–20/)

    // Restore backs up the current config first, keeps credential pointers, and stays secret-free.
    const restored = await restoreLiveConfig(dir, entry.id)
    assert.equal(restored.id, entry.id)
    const restoredRaw = JSON.parse(await readFile(join(dir, 'live.json'), 'utf8'))
    assert.equal(restoredRaw.executor.maxConcurrent, 2)
    assert.equal(restoredRaw.octo.tokenFile, '/secret/octo.token')
    assert.equal(restoredRaw.repos[0].gitlab.tokenFile, '/secret/gitlab.token')
    const afterRestore = await listLiveConfigHistory(dir)
    assert.equal(afterRestore.length, 2)
    assert.equal(afterRestore[0].label, 'before restore')
    assert.doesNotMatch(JSON.stringify(afterRestore), /secret|tokenFile|octo-plain-secret/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('AC-CONFIG-PREVIEW-02 repository edits snapshot assistance/roles and new runs freeze effective values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-config-preview-repo-'))
  try {
    await writeFile(join(dir, 'live.json'), JSON.stringify(repoConfig(dir)))
    const before = JSON.parse(await readFile(join(dir, 'live.json'), 'utf8'))
    const result = await updateRepoDefinition(dir, 'ebs', {
      workflow: {
        enabled: false, template: 'validation-only', execution: {assistance:{mode:'on-demand',roles:[]}},
        nodeRoles: { implement: 'oracle-dev' }, stageRoles: { validate: 'qa' },
      },
    }, { context: { running: 1 } })
    const after = JSON.parse(await readFile(join(dir, 'live.json'), 'utf8'))
    assert.deepEqual(result.preview, impactPreviewOf(before, after, { running: 1 }))
    assert.deepEqual(result.preview.map(row => row.key), ['assistance:ebs', 'roles:ebs:nodeRoles', 'roles:ebs:stageRoles'])
    assert.equal(result.effective['repos.ebs.workflow.execution.assistance.mode'], 'on-demand')
    const history = await listLiveConfigHistory(dir)
    assert.equal(history.length, 1)
    assert.deepEqual(history[0].preview, result.preview)
    assert.doesNotMatch(JSON.stringify(history), /\/secret\/|octo-plain-secret/)

    // Runs freeze the effective values they started with; a later save only changes new runs.
    const first = settingsSnapshotOf(before)
    const nextConfig = JSON.parse(JSON.stringify(before))
    nextConfig.executor.maxConcurrent = 6
    nextConfig.repos[0].workflow.nodeRoles.implement = 'next-role'
    const second = settingsSnapshotOf(nextConfig)
    assert.equal(first.maxConcurrent, 2)
    assert.deepEqual(first.repos.ebs.workflow.nodeRoles, {})
    assert.equal(second.maxConcurrent, 6)
    assert.deepEqual(second.repos.ebs.workflow.nodeRoles, { implement: 'next-role' })
    assert.equal(first.maxConcurrent, 2)
    assert.equal(first.repos.ebs.workflow.execution.assistance.mode, 'off')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('AC-CONFIG-PREVIEW-02 node names that merely look secret survive snapshots, diffs and restore', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-config-preview-secret-names-'))
  try {
    await writeFile(join(dir, 'live.json'), JSON.stringify(repoConfig(dir)))
    const roles = { tokenizer: 'worker-basic', 'secret-review': 'qa', password_hash: 'oracle-dev' }
    const stages = { token: 'qa', publish: 'oracle-dev' }
    const result = await updateLiveConfig(dir, {
      'repos.ebs.workflow.nodeRoles': roles,
      'repos.ebs.workflow.stageRoles': stages,
    }, { context: { running: 1 } })
    assert.deepEqual(result.effective['repos.ebs.workflow.nodeRoles'], roles)
    assert.deepEqual(result.effective['repos.ebs.workflow.stageRoles'], stages)
    await updateLiveConfig(dir, { 'executor.maxConcurrent': 3 }, { context: { running: 1 } })
    const entries = await listLiveConfigHistory(dir)
    assert.equal(entries.length, 2)
    const [latest, roleSave] = entries
    assert.ok(roleSave.changes.some(item => item.key === 'repos.ebs.workflow.nodeRoles.tokenizer'))
    assert.ok(roleSave.changes.some(item => item.key === 'repos.ebs.workflow.nodeRoles.secret-review'))
    assert.ok(roleSave.changes.some(item => item.key === 'repos.ebs.workflow.stageRoles.token'))
    const roleSnapshot = JSON.parse(await readFile(join(dir, 'live-history', roleSave.id), 'utf8'))
    const afterRepo = roleSnapshot.after.repos.find(item => item.id === 'ebs')
    assert.deepEqual(afterRepo.workflow.nodeRoles, roles)
    assert.deepEqual(afterRepo.workflow.stageRoles, stages)
    assert.equal(afterRepo.gitlab.tokenFile, undefined)
    assert.equal(roleSnapshot.after.octo?.tokenFile, undefined)
    assert.equal(roleSnapshot.after.octo?.token, undefined)
    assert.doesNotMatch(JSON.stringify(entries), /\/secret\/|octo-plain-secret/)
    const files = await readdir(join(dir, 'live-history'))
    for (const name of files) {
      const text = await readFile(join(dir, 'live-history', name), 'utf8')
      assert.doesNotMatch(text, /\/secret\/|octo-plain-secret/)
    }

    const latestSnapshot = JSON.parse(await readFile(join(dir, 'live-history', latest.id), 'utf8'))
    const savedRepo = latestSnapshot.config.repos.find(item => item.id === 'ebs')
    assert.deepEqual(savedRepo.workflow.nodeRoles, roles)
    assert.deepEqual(savedRepo.workflow.stageRoles, stages)
    const preview = await previewRestoreLiveConfig(dir, latest.id, { context: { running: 1 } })
    const restored = await restoreLiveConfig(dir, latest.id, { context: { running: 1 } })
    assert.deepEqual(preview.preview, restored.preview)
    assert.equal(preview.preview[0].key, 'budget')
    const after = JSON.parse(await readFile(join(dir, 'live.json'), 'utf8'))
    const repo = after.repos.find(item => item.id === 'ebs')
    assert.deepEqual(repo.workflow.nodeRoles, roles)
    assert.deepEqual(repo.workflow.stageRoles, stages)
    assert.equal(after.octo.tokenFile, '/secret/octo.token')
    assert.equal(repo.gitlab.tokenFile, '/secret/gitlab.token')
    assert.equal(after.octo.token, 'octo-plain-secret')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('AC-CONFIG-PREVIEW-02 restore preview is read-only, matches restore, and old snapshots fall back', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-config-preview-restore-'))
  try {
    await writeFile(join(dir, 'live.json'), JSON.stringify(repoConfig(dir)))
    // A legacy snapshot written before budget/assistance/role fields existed.
    await mkdir(join(dir, 'live-history'), { recursive: true })
    await writeFile(join(dir, 'live-history', 'legacy-1.json'), JSON.stringify({
      id: 'legacy-1.json', at: '2025-01-01T00:00:00.000Z', label: 'settings: legacy',
      config: { executor: { enabled: true }, repos: [{ id: 'ebs', workflow: {} }], octo: {}, gitlab: {} },
    }))
    await updateLiveConfig(dir, {
      'executor.maxConcurrent': 6,
      'repos.ebs.workflow.execution.assistance.mode': 'on-demand',
      'repos.ebs.workflow.nodeRoles': { implement: 'oracle-dev' },
    }, { context: { running: 2 } })
    const beforeLive = await readFile(join(dir, 'live.json'), 'utf8')
    const beforeFiles = (await readdir(join(dir, 'live-history'))).sort()
    const preview = await previewRestoreLiveConfig(dir, 'legacy-1.json', { context: { running: 4 } })
    assert.equal(await readFile(join(dir, 'live.json'), 'utf8'), beforeLive)
    assert.deepEqual((await readdir(join(dir, 'live-history'))).sort(), beforeFiles)
    // Missing routing/workers in the legacy snapshot fall back to empty defaults instead of throwing.
    assert.deepEqual(preview.preview.map(row => row.key), ['budget', 'assistance:ebs', 'roles:ebs:nodeRoles', 'routing', 'workers'])
    assert.equal(preview.preview[0].values.from, 6)
    assert.equal(preview.preview[0].values.to, 2)
    assert.equal(preview.preview[0].values.running, 4)
    assert.equal(preview.preview[1].values.to, 'off')
    assert.equal(preview.effective['executor.maxConcurrent'], 2)
    assert.equal(preview.effective['repos.ebs.workflow.execution.assistance.mode'], 'off')

    const restored = await restoreLiveConfig(dir, 'legacy-1.json', { context: { running: 4 } })
    assert.deepEqual(restored.preview, preview.preview)
    assert.equal(restored.effective['executor.maxConcurrent'], 2)
    const raw = JSON.parse(await readFile(join(dir, 'live.json'), 'utf8'))
    assert.equal(raw.executor.maxConcurrent, undefined)
    assert.equal(raw.octo.tokenFile, '/secret/octo.token')
    assert.equal(raw.repos[0].gitlab.tokenFile, '/secret/gitlab.token')
    await assert.rejects(() => previewRestoreLiveConfig(dir, '../live.json'), /invalid history id/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('AC-CONFIG-PREVIEW-02 node bot names that merely look secret survive snapshots, diffs and restore', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'superagent-config-preview-bot-names-'))
  try {
    await writeFile(join(dir, 'live.json'), JSON.stringify(repoConfig(dir)))
    const nodeBots = { tokenizer: 'worker-basic', 'secret-review': 'qa-bot' }
    const stageBots = { token: 'publish-bot', password_review: 'review-bot' }
    const first = await updateRepoDefinition(dir, 'ebs', {
      workflow: {
        enabled: true, template: 'change', execution: {assistance:{mode:'off',roles:[]}},
        nodeRoles:nodeBots, stageRoles:stageBots,
      },
    }, { context: { running: 1 } })
    assert.deepEqual(first.effective['repos.ebs.workflow.execution.assistance.mode'], 'off')
    await updateRepoDefinition(dir, 'ebs', {
      workflow: {
        enabled: true, template: 'change', execution: {assistance:{mode:'off',roles:[]}},
        nodeRoles: { tokenizer: 'other-bot', 'secret-review': 'other-bot' },
        stageRoles: { token: 'other-bot', password_review: 'other-bot' },
      },
    }, { context: { running: 1 } })
    const entries = await listLiveConfigHistory(dir)
    assert.equal(entries.length, 2)
    const [latest] = entries
    assert.ok(latest.changes.some(item => item.key === 'repos.ebs.workflow.nodeRoles.tokenizer'))
    assert.ok(latest.changes.some(item => item.key === 'repos.ebs.workflow.nodeRoles.secret-review'))
    assert.ok(latest.changes.some(item => item.key === 'repos.ebs.workflow.stageRoles.token'))
    assert.ok(latest.changes.some(item => item.key === 'repos.ebs.workflow.stageRoles.password_review'))

    const snapshotFile = JSON.parse(await readFile(join(dir, 'live-history', latest.id), 'utf8'))
    const savedRepo = snapshotFile.config.repos.find(item => item.id === 'ebs')
    assert.deepEqual(savedRepo.workflow.nodeRoles, nodeBots)
    assert.deepEqual(savedRepo.workflow.stageRoles, stageBots)
    assert.equal(savedRepo.gitlab.tokenFile, undefined)
    assert.doesNotMatch(JSON.stringify(snapshotFile), /\/secret\/|octo-plain-secret/)

    const restored = await restoreLiveConfig(dir, latest.id, { context: { running: 1 } })
    assert.equal(restored.id, latest.id)
    const raw = JSON.parse(await readFile(join(dir, 'live.json'), 'utf8'))
    const repo = raw.repos.find(item => item.id === 'ebs')
    assert.deepEqual(repo.workflow.nodeRoles, nodeBots)
    assert.deepEqual(repo.workflow.stageRoles, stageBots)
    assert.equal(raw.octo.tokenFile, '/secret/octo.token')
    assert.equal(repo.gitlab.tokenFile, '/secret/gitlab.token')
    assert.equal(raw.octo.token, 'octo-plain-secret')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
