import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { normalizeRepos } from './repos.js'

const dir = () => mkdtemp(join(tmpdir(), 'superagent-i18n-status-'))

const baseConfig = {
  enabled: true, paused: false, repo: '/tmp/repo', baseBranch: 'dev', featurePrefix: 'feature/', worktreeRoot: '/tmp/wt', pollSeconds: 10,
  octo: { cliPath: '/bin/true', tokenFile: '', intake: 'events', watchChatIds: ['chat-1'], channelType: 2, allowSenderIds: [],
    allowAnyHuman: true, requireMention: false, syncLimit: 100, backfill: false, replyPrefix: 'Superagent:' },
  gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api' },
  eval: { mode: 'rules' },
  executor: { enabled: true, autoRun: false, gates: [] },
}

function engineFor(stateDir, loaded, deps = {}) {
  const engine = new Engine({ stateDir, log: () => {}, deps: { loadConfig: () => loaded, ...deps } })
  // Background entry points never touch the state directory during projection assertions; they would race the
  // cleanup rm and surface as ENOTEMPTY. Anything ensureClient starts is tracked and awaited before removal.
  for (const name of ['scheduleAutomation', 'schedule', 'scheduleVerify', 'goalTick', 'flushPromotedSites',
    'smokeCliBackends', 'runSmoke']) engine[name] = () => undefined
  engine._pending = new Set()
  const ensure = engine.ensureClient.bind(engine)
  engine.ensureClient = (...args) => {
    const task = Promise.resolve().then(() => ensure(...args))
    engine._pending.add(task)
    task.finally(() => engine._pending.delete(task)).catch(() => {})
    return task
  }
  spawned.add(engine)
  return engine
}

const spawned = new Set()

async function release(stateDir) {
  for (const engine of [...spawned]) {
    await engine.stop()
    await Promise.allSettled([...engine._pending])
    spawned.delete(engine)
  }
  await rm(stateDir, { recursive: true, force: true })
}

test('filtered-trigger reasons carry status.* twins for every program code, unknown stays without one', async () => {
  const stateDir = await dir()
  try {
    const loaded = { exists: true, config: { ...baseConfig, repos: normalizeRepos(baseConfig).repos }, tokens: { octo: 'tok' }, error: undefined }
    const engine = engineFor(stateDir, loaded)
    await engine.load()
    const at = new Date().toISOString()
    const reasons = [
      ['contextOnly'], ['highRisk', { topic: '生产发布' }], ['highRisk'], ['sourceNotWatched'], ['senderNotAllowed'],
      ['notText'], ['modelSkip'], ['modelRisk'], ['modelUncertain'], ['futureCode'],
    ]
    await engine.state.atomic((doc) => {
      doc.triggers = {}
      doc.decisions = {}
      reasons.forEach(([code, values], index) => {
        const id = `dec_${index}`
        const triggerId = `trg_${index}`
        doc.triggers[triggerId] = { id: triggerId, source: 'octo', at, threads: ['octo:chat-1'], human: true,
          text: `message ${index}`, disposition: { decisionId: id, fanout: [] } }
        doc.decisions[id] = { id, triggerIds: [triggerId], threadKey: 'octo:chat-1', at, kind: 'ignore',
          strength: 'explicit', rules: [], reason: [{ code, ...(values ? { values } : {}) }] }
      })
      doc.sources = { octo: { state: 'ready', at } }
    })
    const filtered = engine.status().sources[0].filtered
    const byCode = Object.fromEntries(filtered.map(row => [row.reasonCode, row]))
    const withTopic = filtered.find(row => row.reason === '命中高风险主题：生产发布')
    assert.equal(byCode.contextOnly.reason, '代码/SQL 片段（保存为后续请求的上下文）')
    assert.deepEqual(byCode.contextOnly.reasonI18n, { code: 'status.filter.context-only' })
    assert.deepEqual(withTopic?.reasonI18n, { code: 'status.filter.high-risk', values: { topic: '生产发布' } })
    assert.equal(byCode.sourceNotWatched.reason, '不在监听群')
    assert.deepEqual(byCode.sourceNotWatched.reasonI18n, { code: 'status.filter.source-not-watched' })
    assert.deepEqual(byCode.senderNotAllowed.reasonI18n, { code: 'status.filter.sender-not-allowed' })
    assert.deepEqual(byCode.notText.reasonI18n, { code: 'status.filter.not-text' })
    assert.deepEqual(byCode.modelSkip.reasonI18n, { code: 'status.filter.model-skip' })
    assert.deepEqual(byCode.modelRisk.reasonI18n, { code: 'status.filter.model-risk' })
    assert.deepEqual(byCode.modelUncertain.reasonI18n, { code: 'status.filter.model-uncertain' })
    assert.equal(byCode.futureCode.reason, 'futureCode')
    assert.equal('reasonI18n' in byCode.futureCode, false)
    const noTopic = filtered.find(row => row.reasonCode === 'highRisk' && row.reason === '命中高风险主题（生产 / DDL / 合并 / 密钥）')
    assert.deepEqual(noTopic?.reasonI18n, { code: 'status.filter.high-risk-generic' })
  } finally { await release(stateDir) }
})

test('source status details carry twins and the projection keeps them; external details stay plain', async () => {
  const stateDir = await dir()
  try {
    const repo = normalizeRepos({ ...baseConfig, repos: [{ id: 'p', name: '项目P', enabled: true, repo: '/tmp/repo',
      baseBranch: 'dev', gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api' } }],
    repos: [{ id: 'p', name: '项目P', enabled: true, repo: '/tmp/repo', baseBranch: 'dev',
      gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'dev', createMr: 'api' } }] }).repos
    const config = { ...baseConfig, repos: repo }
    const cases = [
      [{ exists: false, config, tokens: {}, error: undefined }, {}, 'octo', 'off', '配置文件缺失', { code: 'status.source.octo.config-missing' }],
      [{ exists: true, config: { ...config, enabled: false }, tokens: {}, error: undefined }, {}, 'octo', 'off', '自动触发未启用', { code: 'status.source.octo.trigger-disabled' }],
      [{ exists: true, config, tokens: {}, error: undefined }, {}, 'octo', 'error', 'Octo token 未配置', { code: 'status.source.octo.token-missing' }],
      [{ exists: true, config, tokens: { octo: 'tok' }, error: undefined }, { sources: { octo: { state: 'error' } } },
        'octo', 'error', '轮询失败', { code: 'status.source.octo.poll-failed' }],
      [{ exists: true, config: { ...config, executor: { ...config.executor, enabled: false } }, tokens: { octo: 'tok' }, error: undefined },
        {}, 'gitlab:p', 'idle', '执行器未启用', { code: 'status.source.repo.executor-disabled' }],
      [{ exists: true, config, tokens: { octo: 'tok' }, error: undefined }, {}, 'gitlab:p', 'error', '项目P 的 GitLab token 未配置',
        { code: 'status.source.repo.gitlab-token-missing', values: { repo: '项目P' } }],
    ]
    for (const [loaded, statePatch, id, state, detail, twin] of cases) {
      const engine = engineFor(stateDir, loaded)
      await engine.load()
      if (Object.keys(statePatch).length) await engine.state.atomic(doc => { Object.assign(doc, statePatch) })
      const card = engine.status().sources.find(source => source.id === id)
      assert.equal(card.state, state)
      assert.equal(card.detail, detail)
      assert.deepEqual(card.detailI18n, twin)
    }
    // External errors and stored details are not encoded.
    const externalLoaded = { exists: true, config, tokens: { octo: 'tok' }, error: 'boom' }
    const external = engineFor(stateDir, externalLoaded)
    await external.load()
    assert.equal(external.status().sources[0].detail, 'boom')
    assert.equal('detailI18n' in external.status().sources[0], false)
    const storedLoaded = { exists: true, config, tokens: { octo: 'tok' }, error: undefined }
    const stored = engineFor(stateDir, storedLoaded)
    await stored.load()
    await stored.state.atomic(doc => { doc.sources = { octo: { state: 'error', detail: 'socket hang up' } } })
    assert.equal(stored.status().sources[0].detail, 'socket hang up')
    assert.equal('detailI18n' in stored.status().sources[0], false)
  } finally { await release(stateDir) }
})

test('testConfig checks carry detail/error twins while external observations stay plain', async () => {
  const stateDir = await dir()
  try {
    const makeRepo = (over = {}) => normalizeRepos({ ...baseConfig, repos: [{ id: 'ebs', name: 'ebs', enabled: true, repo: stateDir,
      baseBranch: 'develop', gitlab: { baseUrl: 'https://gitlab.example', project: 'g/p', targetBranch: 'develop', createMr: 'api' },
      ...over }] }).repos
    const configOf = repos => ({ ...baseConfig, repos, defaultRepo: 'ebs' })
    const healthy = engineFor(stateDir, {}, { fetchImpl: async () => ({ ok: true, status: 200 }) })
    healthy.readConfig = () => ({ exists: true, config: configOf(makeRepo()), tokens: { repoTokens: { ebs: 'tok' } } })
    const result = await healthy.testConfig({ repoId: 'ebs' })
    const check = id => result.checks.find(item => item.id === id)
    assert.equal(check('config').detail, '可读')
    assert.deepEqual(check('config').detailI18n, { code: 'status.selfcheck.config-readable' })
    assert.deepEqual(check('token').detailI18n, { code: 'status.selfcheck.token-configured' })
    assert.equal(check('connection').detailI18n.code, 'status.selfcheck.http')
    assert.deepEqual(Object.keys(check('connection').detailI18n.values).sort(), ['ms', 'status'])
    assert.equal(check('connection').detailI18n.values.status, 200)
    assert.match(check('connection').detail, new RegExp(`HTTP 200 · ${check('connection').detailI18n.values.ms}ms`))
    assert.deepEqual(check('enabled').detailI18n, { code: 'status.selfcheck.enabled' })
    assert.equal('detailI18n' in check('node'), false)
    assert.equal('detailI18n' in check('repo'), false)

    const disabled = engineFor(stateDir, {})
    disabled.readConfig = () => ({ exists: false, config: configOf(makeRepo({ enabled: false, gitlab: { createMr: 'api' } })), tokens: {} })
    const off = await disabled.testConfig({ repoId: 'ebs' })
    const offCheck = id => off.checks.find(item => item.id === id)
    assert.equal(offCheck('config').detail, '不存在')
    assert.deepEqual(offCheck('config').detailI18n, { code: 'status.selfcheck.config-missing' })
    assert.deepEqual(offCheck('token').detailI18n, { code: 'status.selfcheck.token-missing' })
    const noProject = makeRepo({ enabled: false })
    noProject[0].gitlab = { ...noProject[0].gitlab, project: '', baseUrl: '' }
    const projectMissing = engineFor(stateDir, {})
    projectMissing.readConfig = () => ({ exists: true, config: configOf(noProject), tokens: { repoTokens: { ebs: 'tok' } } })
    const missingUrl = await projectMissing.testConfig({ repoId: 'ebs' })
    assert.deepEqual(missingUrl.checks.find(item => item.id === 'connection').detailI18n, { code: 'status.selfcheck.project-missing' })
    assert.deepEqual(offCheck('enabled').detailI18n, { code: 'status.selfcheck.disabled' })

    const originalFetch = globalThis.fetch
    globalThis.fetch = undefined
    try {
      const noFetch = engineFor(stateDir, {})
      noFetch.readConfig = () => ({ exists: true, config: configOf(makeRepo()), tokens: { repoTokens: { ebs: 'tok' } } })
      const fetched = await noFetch.testConfig({ repoId: 'ebs' })
      assert.deepEqual(fetched.checks.find(item => item.id === 'connection').detailI18n, { code: 'status.selfcheck.fetch-unavailable' })
    } finally { globalThis.fetch = originalFetch }

    const unknown = await healthy.testConfig({ repoId: 'missing' })
    assert.equal(unknown.error, '未知仓库：missing')
    assert.deepEqual(unknown.errorI18n, { code: 'status.selfcheck.unknown-repo', values: { repo: 'missing' } })

    const broken = engineFor(stateDir, {})
    broken.readConfig = () => ({ exists: false, error: 'EACCES: denied', config: configOf(makeRepo()), tokens: {} })
    const unreadable = await broken.testConfig({ repoId: 'ebs' })
    assert.equal(unreadable.checks.find(item => item.id === 'config').detail, 'EACCES: denied')
    assert.equal('detailI18n' in unreadable.checks.find(item => item.id === 'config'), false)
  } finally { await release(stateDir) }
})

test('readiness and judge projections keep reason/disabledReason twins through status()', async () => {
  const stateDir = await dir()
  try {
    const engine = engineFor(stateDir, {})
    assert.deepEqual(engine.shadowReadiness({ eval: { mode: 'rules' } }, {}),
      { enabled: false, ready: false, reason: 'eval.mode=rules',
        reasonI18n: { code: 'status.readiness.mode', values: { mode: 'rules' } } })
    assert.deepEqual(engine.shadowReadiness({ eval: { mode: 'shadow', decision: {} } }, {}),
      { enabled: true, ready: false, reason: 'eval.decision.endpoint / model 未配置',
        reasonI18n: { code: 'status.readiness.endpoint-missing' } })
    assert.deepEqual(engine.shadowReadiness({ eval: { mode: 'shadow', decision: { endpoint: 'http://x', model: 'm' } } }, {}),
      { enabled: true, ready: false, reason: 'decision token 未配置（eval.decision.tokenFile）',
        reasonI18n: { code: 'status.readiness.token-missing' } })
    assert.deepEqual(engine.shadowReadiness({ eval: { mode: 'shadow', decision: { endpoint: 'http://x', model: 'm' } } },
      { decision: 'd' }), { enabled: true, ready: true })
    const judged = engine.judgeFor({ config: { eval: { mode: 'rules' } }, tokens: {} })
    assert.equal(judged.reason, 'eval.mode=rules')
    assert.deepEqual(judged.reasonI18n, { code: 'status.readiness.mode', values: { mode: 'rules' } })

    const config = { ...baseConfig, eval: { mode: 'shadow', decision: { endpoint: 'http://x', model: 'm' } },
      repos: normalizeRepos(baseConfig).repos }
    const loaded = { exists: true, config, tokens: { octo: 'tok' }, error: undefined }
    const ready = engineFor(stateDir, loaded)
    await ready.load()
    const decision = ready.status().eval.decision
    assert.equal(decision.disabledReason, 'decision token 未配置（eval.decision.tokenFile）')
    assert.deepEqual(decision.disabledReasonI18n, { code: 'status.readiness.token-missing' })
  } finally { await release(stateDir) }
})

test('backend verification and smoke failures keep reason twins; engine lastStatus and lastError project them', async () => {
  const stateDir = await dir()
  let engine
  try {
    const config = { ...baseConfig, repos: normalizeRepos(baseConfig).repos }
    const loaded = { exists: true, config, tokens: { octo: 'tok' }, error: undefined }
    engine = engineFor(stateDir, loaded)
    await engine.load()
    const state = await engine.backendStateOf('dsh')
    assert.equal(state.reason, '宿主未暴露 agentPresets，无法确认预设能解析')
    assert.deepEqual(state.reasonI18n, { code: 'status.backend.dsh-no-preset-service' })
    engine.smokeRunning = new Set(['claude'])
    const checking = await engine.backendStateOf('claude')
    assert.equal(checking.state, 'checking')
    assert.equal(checking.reason, '核验中：正在跑一次 CLI 短提示')
    assert.deepEqual(checking.reasonI18n, { code: 'status.backend.checking' })
    engine.smokeRunning = new Set()
    engine.smokeFailures = { claude: { at: new Date().toISOString(), reason: '冒烟失败：boom',
      reasonI18n: { code: 'status.backend.smoke-crashed', values: { detail: 'boom' } } } }
    const failed = await engine.backendStateOf('claude')
    assert.equal(failed.reason, '冒烟失败：boom')
    assert.deepEqual(failed.reasonI18n, { code: 'status.backend.smoke-crashed', values: { detail: 'boom' } })

    await engine.ensureClient({ tokens: {}, config })
    assert.equal(engine.lastStatus.error, 'Octo token is not configured')
    assert.deepEqual(engine.lastStatus.errorI18n, { code: 'status.engine.octo-token-missing' })
    const missingToken = engine.status().engine
    assert.equal(missingToken.lastError, 'Octo token is not configured')
    assert.deepEqual(missingToken.lastErrorI18n, { code: 'status.engine.octo-token-missing' })
    assert.equal(missingToken.last.errorI18n.code, 'status.engine.octo-token-missing')

    engine.scheduleAutomation = () => {}
    engine.schedule = async () => {}
    engine.scheduleVerify = async () => {}
    engine.goalTick = async () => {}
    engine.flushPromotedSites = async () => {}
    engine.readConfig = () => loaded
    await engine.refresh()
    assert.equal(engine.lastStatus.detail, 'live.json enabled')
    assert.deepEqual(engine.lastStatus.detailI18n, { code: 'status.engine.live-enabled' })
    engine.readConfig = () => ({ exists: true, config: { ...config, enabled: false }, tokens: { octo: 'tok' }, error: undefined })
    await engine.refresh()
    assert.equal(engine.lastStatus.detail, '引擎未启用')
    assert.deepEqual(engine.lastStatus.detailI18n, { code: 'status.engine.disabled' })
    engine.readConfig = () => ({ exists: false, config, tokens: { octo: 'tok' }, error: undefined })
    await engine.refresh()
    assert.equal(engine.lastStatus.detail, '配置文件缺失')
    assert.deepEqual(engine.lastStatus.detailI18n, { code: 'status.engine.config-missing' })

    engine.setStartError(new Error('port in use'))
    assert.equal(engine.lastStatus.error, 'engine start failed: Error: port in use')
    assert.deepEqual(engine.lastStatus.errorI18n, { code: 'status.engine.start-failed', values: { detail: 'Error: port in use' } })
    const startError = engine.status().engine
    assert.equal(startError.lastError, 'engine start failed: Error: port in use')
    assert.deepEqual(startError.lastErrorI18n, { code: 'status.engine.start-failed', values: { detail: 'Error: port in use' } })

    // A state-level external error is never encoded, and its twin from lastStatus is not carried over.
    engine.lastStatus = { phase: 'error', error: 'engine start failed: x',
      errorI18n: { code: 'status.engine.start-failed', values: { detail: 'x' } } }
    await engine.state.atomic(doc => { doc.lastError = 'remote socket closed' })
    const external = engine.status().engine
    assert.equal(external.lastError, 'remote socket closed')
    assert.equal('lastErrorI18n' in external, false)
  } finally { await release(stateDir) }
})
