import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadLiveConfig, redactedLiveConfig, readToken, defaultLiveConfig } from './config.js'
import { resolveRoute } from './routing.js'
import { Engine } from './engine.js'

async function dir() { return mkdtemp(join(tmpdir(), 'superagent-config-')) }

test('missing live.json yields disabled defaults', async () => {
  const stateDir = await dir()
  try {
    const loaded = loadLiveConfig(stateDir)
    assert.equal(loaded.exists, false)
    assert.equal(loaded.config.enabled, false)
    assert.equal(loaded.config.paused, false)
    assert.equal(loaded.config.baseBranch, 'dev')
    assert.equal(loaded.config.octo.watchChatIds.length, 0)
    assert.deepEqual(loaded.config.repos, [])
    assert.equal(loaded.config.defaultRepo, undefined)
    assert.equal(loaded.tokens.gitlab, undefined)
    const view = redactedLiveConfig(loaded)
    assert.deepEqual(view.repos, [])
    assert.equal(view.repo, '')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('an empty state starts without inventing a repository', async t => {
  const stateDir = await dir()
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const engine = new Engine({ stateDir, log: () => {} })
  await engine.load()
  t.after(() => engine.stop())
  const status = engine.status()
  assert.deepEqual(status.config.repos, [])
  assert.equal(status.config.defaultRepo, undefined)
})

test('reads values, merges defaults and resolves token files', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'octo.token'), ' bf_test\n')
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ enabled: true, paused: true, repo: '/tmp/repo',
      octo: { watchChatIds: ['chat-1', ''], tokenFile: join(stateDir, 'octo.token') },
      gitlab: { targetBranch: 'dev' }, executor: { enabled: false, gates: ['backend', 'bogus'], timeoutMs: 1000 } }))
    const loaded = loadLiveConfig(stateDir)
    assert.equal(loaded.exists, true)
    assert.equal(loaded.config.enabled, true)
    assert.equal(loaded.config.paused, true)
    assert.equal(loaded.config.repo, '')
    assert.deepEqual(loaded.config.octo.watchChatIds, ['chat-1'])
    assert.equal(loaded.config.executor.enabled, false)
    assert.deepEqual(loaded.config.executor.gates, ['backend'])
    assert.equal(loaded.config.executor.timeoutMs, defaultLiveConfig(stateDir).executor.timeoutMs)
    assert.equal(loaded.tokens.octo, 'bf_test')
    assert.equal(loaded.tokens.octoSource, 'file')
    assert.equal(loaded.tokens.gitlab, undefined)
    const view = redactedLiveConfig(loaded)
    assert.equal(view.paused, true)
    assert.equal(view.octo.tokenConfigured, true)
    assert.equal(view.octo.tokenSource, 'file')
    assert.equal(view.octo.tokenFile, undefined)
    assert.equal(JSON.stringify(view).includes('bf_test'), false)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('the intake and dispatch pause switches persist independently of the legacy overall pause', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ enabled: true, paused: false,
      pausedIntake: true, pausedDispatch: false }))
    const loaded = loadLiveConfig(stateDir)
    assert.equal(loaded.config.pausedIntake, true)
    assert.equal(loaded.config.pausedDispatch, false)
    assert.equal(loaded.config.paused, false)
    const view = redactedLiveConfig(loaded)
    assert.equal(view.pausedIntake, true)
    assert.equal(view.pausedDispatch, false)
    // A non-boolean is ignored (the file stays hand-editable without crashing the engine).
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ enabled: true, pausedIntake: 'yes', pausedDispatch: 1 }))
    const lenient = loadLiveConfig(stateDir)
    assert.equal(lenient.config.pausedIntake, false)
    assert.equal(lenient.config.pausedDispatch, false)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('invalid JSON reports an error without throwing', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'live.json'), '{not json')
    const loaded = loadLiveConfig(stateDir)
    assert.equal(loaded.exists, true)
    assert.match(loaded.error, /not valid JSON/)
    assert.equal(loaded.config.enabled, false)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('readToken returns undefined for missing or empty files', async () => {
  const stateDir = await dir()
  try {
    assert.equal(readToken(join(stateDir, 'nope')), undefined)
    await writeFile(join(stateDir, 'empty'), '  \n')
    assert.equal(readToken(join(stateDir, 'empty')), undefined)
    await writeFile(join(stateDir, 'ok'), 'abc\n')
    assert.equal(readToken(join(stateDir, 'ok')), 'abc')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a repos array becomes two normalised repositories with their own gates and tokens', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'gitlab.token'), 'token-ml\n')
    await writeFile(join(stateDir, 'gitlab-ebs.token'), 'token-ebs\n')
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({
      enabled: true,
      defaultRepo: 'web-app',
      octo: { chatRepos: { 'chat-ml': 'web-app', 'chat-ebs': 'ebs', 'chat-unknown': 'nope' } },
      repos: [
        { id: 'web-app', name: 'web-app', repo: '/repo/web-app', baseBranch: 'dev', featurePrefix: 'feature/',
          gitlab: { project: 'group/project-a', targetBranch: 'dev', tokenFile: join(stateDir, 'gitlab.token'),
            uatUrl: 'https://uat.example/', healthUrl: 'https://uat.example/health', verifySeconds: 120 } },
        { id: 'ebs', name: 'ebs', kind: 'external', repo: '/repo/ebs', baseBranch: 'develop', featurePrefix: 'feature/',
          gitlab: { project: 'group/project-b', targetBranch: 'develop', tokenFile: join(stateDir, 'gitlab-ebs.token'), ci: false },
          prepareCommand: 'python3 scripts/local/export_cux_objects.py',
          postGatesCommand: 'python3 scripts/local/export_cux_objects.py',
          gates: [{ name: 'ebs-deploy', command: 'python3 scripts/local/deploy_object.py --changed --base develop',
            dryRunCommand: 'python3 scripts/local/deploy_object.py --changed --base develop --dry-run', timeoutMs: 1_800_000 }] },
      ],
    }))
    const loaded = loadLiveConfig(stateDir)
    assert.equal(loaded.config.repos.length, 2)
    assert.equal(loaded.config.defaultRepo, 'web-app')
    // Unknown chat bindings are dropped instead of silently routing a ticket to a missing repository.
    assert.deepEqual(loaded.config.octo.chatRepos, { 'chat-ml': 'web-app', 'chat-ebs': 'ebs' })
    const [ml, ebs] = loaded.config.repos
    assert.equal(ml.verifyMode, 'web-uat')
    assert.equal(ml.acceptance, 'deployed')
    assert.equal(ml.gates[0].name, 'standards')
    assert.equal(ml.gitlab.uatUrl, 'https://uat.example/')
    assert.equal(ebs.kind, 'external')
    assert.equal(ebs.verifyMode, 'manual')
    assert.equal(ebs.acceptance, 'merged')
    assert.equal(ebs.gitlab.targetBranch, 'develop')
    assert.equal(ebs.gitlab.ci, false)
    assert.equal(ebs.gates[0].name, 'ebs-deploy')
    assert.match(ebs.gates[0].dryRunCommand, /--dry-run/)
    assert.equal(ebs.prepareCommand, 'python3 scripts/local/export_cux_objects.py')
    assert.equal(loaded.tokens.repoTokens['web-app'], 'token-ml')
    assert.equal(loaded.tokens.repoTokens.ebs, 'token-ebs')

    const view = redactedLiveConfig(loaded)
    assert.deepEqual(view.repos.map(repo => repo.id), ['web-app', 'ebs'])
    assert.equal(view.repos[1].tokenConfigured, true)
    assert.equal(view.repos[1].verifyMode, 'manual')
    assert.equal(view.repos[1].repo, '/repo/ebs')
    // Legacy single-repository fields mirror the first repository and never expose token file paths.
    assert.equal(view.repo, '/repo/web-app')
    assert.equal(view.gitlab.project, 'group/project-a')
    assert.equal('tokenFile' in view.gitlab, false)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a legacy top-level repository cannot create an implicit execution target', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'gitlab.token'), 'legacy\n')
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ repo: '/repo/legacy', baseBranch: 'dev',
      gitlab: { project: 'g/p', targetBranch: 'dev', uatUrl: 'https://uat.legacy/', healthUrl: 'https://uat.legacy/health' } }))
    const loaded = loadLiveConfig(stateDir)
    assert.deepEqual(loaded.config.repos, [])
    assert.equal(loaded.config.defaultRepo, undefined)
    assert.deepEqual(redactedLiveConfig(loaded).repos, [])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('an explicit repository cannot borrow a top-level token file or GitLab target', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'gitlab.token'), 'legacy\n')
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({
      gitlab: { project: 'old/project', tokenFile: join(stateDir, 'gitlab.token'), targetBranch: 'old' },
      repos: [{ id: 'target', repo: '/repo/target', baseBranch: 'main' }],
    }))
    const loaded = loadLiveConfig(stateDir)
    assert.equal(loaded.config.repos[0].gitlab.project, undefined)
    assert.equal(loaded.config.repos[0].gitlab.targetBranch, 'main')
    assert.equal(loaded.config.repos[0].gitlab.tokenFile, undefined)
    assert.equal(loaded.tokens.repoTokens.target, undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('legacy single-backend declarations stop until an explicit worker pool is provided', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: {
      workerBackend: 'codex', workerModel: 'gpt-6-astra', workerCommand: '/opt/codex' } }))
    const loaded = loadLiveConfig(stateDir)
    assert.deepEqual(loaded.config.executor.workers, {})
    assert.equal(loaded.config.executor.workerBackend, undefined)
    assert.equal(redactedLiveConfig(loaded).executor.workerModel, undefined)
    assert.equal(resolveRoute({ ticket: { title: '实现功能' }, config: loaded.config }).applied, false)

    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: {
      workers: { codex: { model: 'gpt-6-astra', command: '/opt/codex' } },
      routing: { defaultBackend: 'codex' } } }))
    const current = loadLiveConfig(stateDir)
    assert.equal(current.config.executor.workers.codex.model, 'gpt-6-astra')
    assert.equal(resolveRoute({ ticket: { title: '实现功能' }, config: current.config }).execBackend, 'codex')

    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: { workerBackend: 'nope' } }))
    assert.deepEqual(loadLiveConfig(stateDir).config.executor.workers, {})
    assert.equal(resolveRoute({ ticket: { title: '只读核查' }, config: loadLiveConfig(stateDir).config }).applied, false)
    await writeFile(join(stateDir, 'live.json'), '{}')
    assert.deepEqual(loadLiveConfig(stateDir).config.executor.workers, { dsh: { enabled: true } })
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('executor worker idle timeout defaults to five minutes and rejects out-of-range values', async () => {
  const stateDir = await dir()
  try {
    assert.equal(defaultLiveConfig(stateDir).executor.workerIdleTimeoutMs, 300_000)
    assert.equal(loadLiveConfig(stateDir).config.executor.workerIdleTimeoutMs, 300_000)

    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: { workerIdleTimeoutMs: 60_000 } }))
    assert.equal(loadLiveConfig(stateDir).config.executor.workerIdleTimeoutMs, 60_000)
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: { workerIdleTimeoutMs: 3_600_000 } }))
    assert.equal(loadLiveConfig(stateDir).config.executor.workerIdleTimeoutMs, 3_600_000)

    for (const invalid of [59_999, 3_600_001, '300000']) {
      await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: { workerIdleTimeoutMs: invalid } }))
      assert.equal(loadLiveConfig(stateDir).config.executor.workerIdleTimeoutMs, 300_000, String(invalid))
    }
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('executor repair budget accepts up to six rounds and rejects out-of-range values', async () => {
  const stateDir = await dir()
  try {
    // Absent leaves the default in repair.js (gate auto-repair defaults to 1).
    assert.equal(loadLiveConfig(stateDir).config.executor.maxRepairRounds, undefined)

    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: { maxRepairRounds: 4 } }))
    assert.equal(loadLiveConfig(stateDir).config.executor.maxRepairRounds, 4)
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: { maxRepairRounds: 6 } }))
    assert.equal(loadLiveConfig(stateDir).config.executor.maxRepairRounds, 6)
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: { maxRepairRounds: 0 } }))
    assert.equal(loadLiveConfig(stateDir).config.executor.maxRepairRounds, 0)

    for (const invalid of [-1, 7, '3']) {
      await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: { maxRepairRounds: invalid } }))
      assert.equal(loadLiveConfig(stateDir).config.executor.maxRepairRounds, undefined, String(invalid))
    }
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a removed executor.workerPreset in an old live.json is ignored, not rejected', async () => {
  const stateDir = await dir()
  try {
    assert.equal(loadLiveConfig(stateDir).config.executor.workerPreset, undefined)
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: { workerPreset: ' cordis ', workers: { dsh: {} } } }))
    const executor = loadLiveConfig(stateDir).config.executor
    assert.equal(executor.workerPreset, undefined)
    assert.deepEqual(Object.keys(executor.workers), ['dsh'])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('decision model config merges, defaults the token file and redacts the secret', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'decision.token'), 'sk-decision\n')
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ eval: { mode: 'shadow', decision: {
      endpoint: 'https://judge.example/v1/systemone', model: ' decision-model-preview ', timeoutMs: 2500,
      acceptAt: 0.85, rejectAt: 0.15, maxPerPoll: 4, concurrency: 3 } } }))
    const loaded = loadLiveConfig(stateDir)
    assert.equal(loaded.config.eval.mode, 'shadow')
    assert.equal(loaded.config.eval.decision.endpoint, 'https://judge.example/v1/systemone')
    assert.equal(loaded.config.eval.decision.model, 'decision-model-preview')
    assert.equal(loaded.config.eval.decision.timeoutMs, 2500)
    assert.equal(loaded.config.eval.decision.acceptAt, 0.85)
    assert.equal(loaded.config.eval.decision.rejectAt, 0.15)
    assert.equal(loaded.config.eval.decision.maxPerPoll, 4)
    assert.equal(loaded.config.eval.decision.concurrency, 3)
    // The token file defaults into the state directory and is read from there.
    assert.equal(loaded.config.eval.decision.tokenFile, join(stateDir, 'decision.token'))
    assert.equal(loaded.tokens.decision, 'sk-decision')
    assert.equal(loaded.tokens.decisionSource, 'file')
    const view = redactedLiveConfig(loaded)
    assert.equal(view.eval.mode, 'shadow')
    assert.equal(view.eval.decision.tokenConfigured, true)
    assert.equal(view.eval.decision.tokenSource, 'file')
    assert.equal('tokenFile' in view.eval.decision, false)
    assert.equal(JSON.stringify(view).includes('sk-decision'), false)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('invalid eval values fall back to the defaults instead of being trusted', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ eval: { mode: 'bogus', decision: {
      endpoint: 7, model: 7, timeoutMs: 10, acceptAt: 2, rejectAt: -1, maxPerPoll: -3, concurrency: 9 } } }))
    const loaded = loadLiveConfig(stateDir)
    const defaults = defaultLiveConfig(stateDir).eval.decision
    assert.equal(loaded.config.eval.mode, 'rules')
    assert.equal(loaded.config.eval.decision.endpoint, defaults.endpoint)
    assert.equal(loaded.config.eval.decision.model, defaults.model)
    assert.equal(loaded.config.eval.decision.timeoutMs, defaults.timeoutMs)
    assert.equal(loaded.config.eval.decision.acceptAt, defaults.acceptAt)
    assert.equal(loaded.config.eval.decision.rejectAt, defaults.rejectAt)
    assert.equal(loaded.config.eval.decision.maxPerPoll, defaults.maxPerPoll)
    // Out-of-range values are clamped to the documented bounds instead of being written through.
    assert.equal(loaded.config.eval.decision.concurrency, 4)
    // DECISION_TOKEN is the environment fallback, mirroring OCTO_TOKEN / GITLAB_TOKEN.
    delete process.env.DECISION_TOKEN
    process.env.DECISION_TOKEN = 'sk-env'
    try {
      await writeFile(join(stateDir, 'live.json'), '{}')
      const fromEnv = loadLiveConfig(stateDir)
      assert.equal(fromEnv.tokens.decision, 'sk-env')
      assert.equal(fromEnv.tokens.decisionSource, 'env')
    } finally { delete process.env.DECISION_TOKEN }
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('hybrid mode and riskAt are merged for the intake gate', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ eval: { mode: 'hybrid', decision: {
      endpoint: 'https://judge.example/v1/systemone', model: 'decision-model-preview',
      acceptAt: 0.9, rejectAt: 0.1, riskAt: 0.6, maxPerPoll: 5 } } }))
    const loaded = loadLiveConfig(stateDir)
    assert.equal(loaded.config.eval.mode, 'hybrid')
    assert.equal(loaded.config.eval.decision.acceptAt, 0.9)
    assert.equal(loaded.config.eval.decision.rejectAt, 0.1)
    assert.equal(loaded.config.eval.decision.riskAt, 0.6)
    assert.equal(loaded.config.eval.decision.maxPerPoll, 5)
    // An out-of-range riskAt falls back to the default instead of being trusted.
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ eval: { mode: 'hybrid', decision: { riskAt: 7 } } }))
    assert.equal(loadLiveConfig(stateDir).config.eval.decision.riskAt, 0.5)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('multi-backend workers and routing normalize with validation', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: {
      workers: { dsh: { enabled: false }, codex: { enabled: true, model: 'gpt-6-astra', command: ' /opt/codex ' },
        claude: true, bogus: { enabled: true } },
      routing: { mode: 'auto', defaultBackend: 'codex', fallback: ['dsh', 'dsh', 'nope'],
        preferences: [{ workTypes: ['review', 'bogus', 'review'], backend: 'codex' }, { workTypes: [], backend: 'dsh' },
          { workTypes: ['test'], backend: 'nope' }] },
    } }))
    const loaded = loadLiveConfig(stateDir)
    assert.deepEqual(loaded.config.executor.workers, {
      dsh: { enabled: false },
      codex: { enabled: true, model: 'gpt-6-astra', command: '/opt/codex' },
      claude: { enabled: true },
    })
    // The removed mode and preference table are ignored; the default backend and fallback order still normalize.
    assert.deepEqual(loaded.config.executor.routing, { defaultBackend: 'codex', fallback: ['dsh'] })
    assert.equal(loaded.config.executor.routing.mode, undefined)
    assert.equal(loaded.config.executor.routing.preferences, undefined)
    // An invalid declared default remains unavailable instead of selecting another backend.
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: {
      routing: { defaultBackend: 'nope', fallback: 'dsh' } } }))
    const fallback = loadLiveConfig(stateDir).config.executor.routing
    assert.equal(fallback.defaultBackend, 'nope')
    assert.deepEqual(fallback.fallback, undefined)
    assert.equal(fallback.preferences, undefined)
    assert.equal(resolveRoute({ ticket: { title: '只读核查' }, config: loadLiveConfig(stateDir).config }).applied, false)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('review config merges, validates the scope and keeps sender ids', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ review: {
      enabled: true, scope: 'uncertain', allowSenderIds: ['user-1', ''], expireHours: 6 } }))
    const loaded = loadLiveConfig(stateDir)
    assert.equal(loaded.config.review.enabled, true)
    assert.equal(loaded.config.review.scope, 'uncertain')
    assert.deepEqual(loaded.config.review.allowSenderIds, ['user-1'])
    assert.equal(loaded.config.review.expireHours, 6)
    assert.equal(redactedLiveConfig(loaded).review.enabled, true)
    // Invalid values fall back to the defaults instead of being trusted.
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ review: {
      enabled: 'yes', scope: 'everything', allowSenderIds: 'user-1', expireHours: 0 } }))
    const fallback = loadLiveConfig(stateDir)
    assert.equal(fallback.config.review.enabled, false)
    assert.equal(fallback.config.review.scope, 'all')
    assert.deepEqual(fallback.config.review.allowSenderIds, [])
    assert.equal(fallback.config.review.expireHours, 24)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('executor bot fields default and survive a round trip', async () => {
  const stateDir = await dir()
  try {
    const defaults = loadLiveConfig(stateDir).config.executor
    assert.equal(defaults.bot, 'generalist')
    assert.equal(defaults.botsFile, 'worker-bots.json')
    // 1.5.0 的派单只剩四个旋钮：mode/rules 随「按档位挑后端」一起删掉了。
    assert.deepEqual(defaults.dispatch, {
      adhoc: true, cacheSeconds: 600, maxPerPoll: 10,
      // P2 ships the in-process DSH backend only; the CLI backends join ad-hoc order once smoke exists (§8.2).
      adhocOrder: ['dsh'],
    })

    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: {
      bot: 'Dsh-Dev', botsFile: 'team.json', dispatch: { cacheSeconds: 0 },
    } }))
    const loaded = loadLiveConfig(stateDir)
    assert.equal(loaded.config.executor.bot, 'dsh-dev')
    assert.equal(loaded.config.executor.botsFile, 'team.json')
    assert.equal(loaded.config.executor.dispatch.cacheSeconds, 0)
    // A bot change is operator-visible config, so it survives redaction.
    assert.equal(redactedLiveConfig(loaded).executor.bot, 'dsh-dev')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a bot id that names a removed bot falls back to the default instead of failing the file', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: { bot: 'Surgical' } }))
    const loaded = loadLiveConfig(stateDir)
    // surgical 在 1.5.0 被移除：老配置不能因此整份不可用，落到默认 Bot（§7.4）。
    assert.equal(loaded.config.executor.bot, 'generalist')
    assert.equal(redactedLiveConfig(loaded).executor.bot, 'generalist')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('executor bot and dispatch reject invalid values without dropping the rest', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: {
      bot: 'Not A Bot', botsFile: '../escape.json',
      dispatch: {
        mode: 'guess', adhoc: 'yes', cacheSeconds: 86_401, maxPerPoll: 51,
        adhocOrder: ['dsh', 'dsh', 'claude'],
        workTypes: ['dev'],
        rules: [{ bot: 'surgical', workTypes: ['dev', 'bogus'] }],
      },
    } }))
    const executor = loadLiveConfig(stateDir).config.executor
    assert.equal(executor.bot, 'generalist')
    assert.equal(executor.botsFile, 'worker-bots.json')
    assert.equal(executor.dispatch.adhoc, true)
    assert.equal(executor.dispatch.cacheSeconds, 600)
    assert.equal(executor.dispatch.maxPerPoll, 10)
    assert.deepEqual(executor.dispatch.adhocOrder, ['dsh'])
    // 旧文件里的 mode/rules/workTypes 读时直接丢掉，写回的四键才是契约（1.5.0 §2）。
    assert.deepEqual(Object.keys(executor.dispatch).sort(),
      ['adhoc', 'adhocOrder', 'cacheSeconds', 'maxPerPoll'])
    assert.equal(executor.dispatch.mode, undefined)
    assert.equal(executor.dispatch.rules, undefined)
    assert.equal(executor.dispatch.workTypes, undefined)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('dispatch keeps a cache window, a per-poll cap and any order of all three backends', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: { dispatch: {
      adhoc: false, cacheSeconds: 0, maxPerPoll: 50, adhocOrder: ['claude', 'dsh', 'codex'],
    } } }))
    assert.deepEqual(loadLiveConfig(stateDir).config.executor.dispatch,
      { adhoc: false, cacheSeconds: 0, maxPerPoll: 50, adhocOrder: ['claude', 'dsh', 'codex'] })
    // 不是三个后端的一个排列就不收：半截顺序会让某个后端永远轮不到。
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: { dispatch: {
      adhocOrder: ['dsh', 'claude'],
    } } }))
    assert.deepEqual(loadLiveConfig(stateDir).config.executor.dispatch.adhocOrder, ['dsh'])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('a repository bot naming a removed bot is dropped instead of blocking the file', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ repos: [
      { id: 'a', name: 'A', repo: '/repo/a', bot: 'Surgical' },
      { id: 'b', name: 'B', repo: '/repo/b', bot: 'Dsh-Dev' },
    ] }))
    const loaded = loadLiveConfig(stateDir)
    // repos[].bot 是显式指定（§2.1 第一层）：已移除的 id 只能丢弃，让它退回默认 Bot 层。
    assert.equal('bot' in loaded.config.repos[0], false)
    assert.equal(loaded.config.repos[1].bot, 'dsh-dev')
    assert.equal(loaded.config.executor.bot, 'generalist')
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('an old single-backend block cannot revive its CLI without a worker pool', async () => {
  const stateDir = await dir()
  try {
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ executor: {
      workerBackend: 'claude', workerModel: 'claude-x', workerPreset: 'creator',
    } }))
    const executor = loadLiveConfig(stateDir).config.executor
    assert.equal(executor.workerBackend, undefined)
    assert.deepEqual(executor.workers, {})
    // The preset is gone as a config key; an old file carrying it still loads and the key is ignored.
    assert.equal(executor.workerPreset, undefined)
    assert.equal(executor.bot, 'generalist')
    assert.deepEqual(executor.dispatch.adhocOrder, ['dsh'])
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})

test('an out-of-range pollSeconds / verifySeconds is clamped, not trusted (review P2)', async () => {
  const stateDir = await dir()
  try {
    // setTimeout turns a delay above 2^31-1 ms into "fire immediately", so a hand-edited hour-long poll spun the loop.
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({ pollSeconds: 999_999,
      repos: [{ id: 'web', repo: '/tmp/web', gitlab: { verifySeconds: 3_000_000 } }] }))
    const loaded = loadLiveConfig(stateDir)
    assert.equal(loaded.config.pollSeconds, 3_600)
    assert.equal(loaded.config.repos[0].gitlab.verifySeconds, 86_400)
    assert.ok(loaded.config.pollSeconds * 1000 < 2 ** 31)
    assert.ok(loaded.config.repos[0].gitlab.verifySeconds * 1000 < 2 ** 31)
  } finally { await rm(stateDir, { recursive: true, force: true }) }
})
