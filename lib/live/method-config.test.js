import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { loadLiveConfig, redactedLiveConfig } from './config.js'
import { normalizeRepo, repoSummary } from './repos.js'
import {
  addRepoDefinition,
  listLiveConfigHistory,
  updateLiveConfig,
  updateRepoDefinition,
} from './live-json.js'
import { probeSpecRepo } from './specs.js'
import { METHOD, METHOD_PROFILE, METHOD_PROTOCOL, resolveEffectiveMethod, validateMethodOverride } from '../method/sa-method.v1.js'

const AC_ROWS = [
  '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| AC-ORD-001 | 标题 | 场景 | 动作 | 预期 | 单测 |',
  '| AC-ORD-002 | 标题 | 场景 | 动作 | 预期 | 契约 |',
  '| AC-ORD-003 | 标题 | 场景 | 动作 | 预期 | UAT |',
  '| AC-ORD-004 | 标题 | 场景 | 动作 | 预期 | 人工 |',
  '| AC-ORD-005 | 标题 | 场景 | 动作 | 预期 | 单测 |',
].join('\n')

async function tempDir(prefix = 'superagent-method-') {
  return mkdtemp(join(tmpdir(), prefix))
}

async function writeRepoFile(root, rel, content) {
  const file = join(root, rel)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content)
}

async function liveFixture(root, extra = {}) {
  const stateDir = await tempDir()
  const config = {
    defaultRepo: 'web-app',
    repos: [{
      id: 'web-app', name: 'Web app', kind: 'web', repo: root, baseBranch: 'develop',
      gitlab: { project: 'group/web-app', targetBranch: 'develop' },
      specs: { kind: 'ac-table', path: 'docs/specs/use-cases' },
    }],
    ...extra,
  }
  await writeFile(join(stateDir, 'live.json'), JSON.stringify(config))
  return stateDir
}

test('UC-METHOD-CONFIG defaults keep legacy ac-table repos and expose effective method projections', () => {
  const repo = normalizeRepo({ id: 'web-app', repo: '/tmp/web-app' }, {}, 0)
  assert.deepEqual(repo.specs, { kind: 'ac-table', path: 'docs/specs/use-cases' })
  assert.equal(repo.effectiveMethod.protocol, METHOD_PROTOCOL)
  assert.equal(repo.effectiveMethod.profile, METHOD_PROFILE)
  assert.equal(repo.effectiveMethod.mode, 'enforce')
  assert.deepEqual(repo.effectiveMethod.specs, { kind: 'ac-table', dir: 'docs/specs/use-cases' })
  assert.deepEqual(repoSummary({ tokens: {}, config: {} }, repo).method, { profile: METHOD_PROFILE, mode: 'enforce' })
  assert.deepEqual(repoSummary({ tokens: {}, config: {} }, repo).specs, { kind: 'ac-table', path: 'docs/specs/use-cases' })

  const disabled = normalizeRepo({ id: 'web-app', repo: '/tmp/web-app', specs: null }, {}, 0)
  assert.equal(disabled.specs, null)
  assert.equal(disabled.effectiveMethod.specs, null)
  assert.equal(repoSummary({ tokens: {}, config: {} }, disabled).specs, null)
})

test('UC-METHOD-CONFIG priority is system hard constraints > repo.method > global method > built-in defaults', () => {
  const global = { profile: METHOD_PROFILE, mode: 'shadow', paths: { specs: 'ignored/global' }, checks: { spec: 'ignored' } }
  const repo = {
    protocol: 'sa-method/9',
    profile: METHOD_PROFILE,
    mode: 'enforce',
    paths: { specs: 'alt/specs', registry: 'meta/registry.json', evidence: 'docs/evidence', dir: 'alt/ignored' },
    checks: { spec: 'npm run spec', trace: 'npm run trace' },
    risk: { highGlobs: ['db/**', 'db/**'], mediumGlobs: ['client/**'] },
    autonomy: { allowHighRisk: true, allowUatAutoVerify: true },
    scenarios: { requireKinds: ['H'] },
    review: { dimensions: [] },
  }
  const method = resolveEffectiveMethod({ global, repo, specs: { kind: 'spec-v1', path: 'docs/specs', registry: 'docs/specs/registry.json' } })
  assert.equal(method.protocol, METHOD_PROTOCOL)
  assert.deepEqual(method.specs, { kind: 'spec-v1', dir: 'alt/specs', registry: 'meta/registry.json' })
  assert.equal(method.mode, 'enforce')
  assert.equal(method.checks.spec, 'npm run spec')
  assert.equal(method.checks.trace, 'npm run trace')
  assert.equal(method.checks.docs, METHOD.checks.docs)
  assert.deepEqual(method.risk.highGlobs, ['db/**'])
  assert.deepEqual(method.autonomy, METHOD.autonomy)
  assert.deepEqual(method.scenarios, METHOD.scenarios)
  assert.deepEqual(method.review, METHOD.review)

  const inherited = resolveEffectiveMethod({
    global: { mode: 'shadow' },
    repo: { paths: { specs: 'alt/ac' } },
    specs: { kind: 'ac-table', path: 'docs/specs/use-cases' },
  })
  assert.equal(inherited.mode, 'shadow')
  assert.deepEqual(inherited.specs, { kind: 'ac-table', dir: 'alt/ac' })

  const readOnlyGlobal = validateMethodOverride({ paths: { specs: 'x' } }, { scope: 'global' })
  assert.equal(readOnlyGlobal.ok, false)
  assert.equal(readOnlyGlobal.errors[0].field, 'method.paths')
  const badMode = validateMethodOverride({ mode: 'off' }, { scope: 'repo', field: 'repos.app.method' })
  assert.equal(badMode.ok, false)
  assert.equal(badMode.errors[0].field, 'repos.app.method.mode')
})

test('UC-METHOD-CONFIG save validation rejects unknown protocol/profile, escaping paths, bad checks/risk and specs conflicts', async () => {
  const root = await tempDir()
  const stateDir = await liveFixture(root)
  try {
    await assert.rejects(() => updateLiveConfig(stateDir, { method: { profile: 'sa-method/9' } }),
      error => error.httpStatus === 400 && error.field === 'method.profile')
    await assert.rejects(() => updateLiveConfig(stateDir, { 'method.protocol': 'sa-method/9' }),
      error => error.httpStatus === 400 && error.field === 'method.protocol')
    await assert.rejects(() => updateLiveConfig(stateDir, { method: { paths: { specs: 'alt' } } }),
      error => error.httpStatus === 400 && error.field === 'method.paths')
    await assert.rejects(() => updateRepoDefinition(stateDir, 'web-app', { method: { paths: { specs: '/etc' } } }),
      error => error.httpStatus === 400 && error.field === 'repos.web-app.method.paths.specs')
    await assert.rejects(() => updateRepoDefinition(stateDir, 'web-app', { method: { paths: { specs: '../spec' } } }),
      error => error.httpStatus === 400 && error.field === 'repos.web-app.method.paths.specs')
    await assert.rejects(() => updateRepoDefinition(stateDir, 'web-app', { method: { paths: { specs: 'a/../b' } } }),
      error => error.httpStatus === 400 && error.field === 'repos.web-app.method.paths.specs')
    await assert.rejects(() => updateRepoDefinition(stateDir, 'web-app', { method: { checks: { bogus: 'x' } } }),
      error => error.httpStatus === 400 && error.field === 'repos.web-app.method.checks.bogus')
    await assert.rejects(() => updateRepoDefinition(stateDir, 'web-app', { method: { checks: { spec: 'a\nb' } } }),
      error => error.httpStatus === 400 && error.field === 'repos.web-app.method.checks.spec')
    await assert.rejects(() => updateRepoDefinition(stateDir, 'web-app', { method: { checks: { spec: 'x'.repeat(501) } } }),
      error => error.httpStatus === 400 && error.field === 'repos.web-app.method.checks.spec')
    await assert.rejects(() => updateRepoDefinition(stateDir, 'web-app', { method: { risk: { highGlobs: 'x' } } }),
      error => error.httpStatus === 400 && error.field === 'repos.web-app.method.risk.highGlobs')
    await assert.rejects(() => updateRepoDefinition(stateDir, 'web-app', { method: { risk: { bogus: [] } } }),
      error => error.httpStatus === 400 && error.field === 'repos.web-app.method.risk.bogus')
    await assert.rejects(() => updateRepoDefinition(stateDir, 'web-app', {
      method: { profile: 'sa-method/9' },
    }), error => error.httpStatus === 400 && error.field === 'repos.web-app.method.profile')
    await assert.rejects(() => updateRepoDefinition(stateDir, 'web-app', {
      specs: { kind: 'spec-v1', path: 'specs', dir: 'other' },
    }), error => error.httpStatus === 400 && error.field === 'specs.dir')
    await assert.rejects(() => updateRepoDefinition(stateDir, 'web-app', {
      specs: { kind: 'spec-v1', path: 'specs' },
      method: { paths: { specs: 'alt/specs' } },
    }), error => error.httpStatus === 400 && error.field === 'repos.web-app.method.paths.specs')
    // ac-table cannot carry a v1 registry path.
    await assert.rejects(() => updateRepoDefinition(stateDir, 'web-app', {
      method: { paths: { registry: 'meta/registry.json' } },
    }), error => error.httpStatus === 400 && error.field === 'repos.web-app.method.paths.registry')

    // Every refused write leaves the stored config and snapshot history untouched.
    const raw = JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8'))
    assert.equal(raw.repos[0].method, undefined)
    assert.equal(raw.method, undefined)
    assert.deepEqual(await listLiveConfigHistory(stateDir), [])
  } finally {
    await rm(stateDir, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('UC-METHOD-CONFIG saves normalize global/repo method, write snapshots and expose dotted history diffs', async () => {
  const root = await tempDir()
  const secondRoot = await tempDir()
  const stateDir = await liveFixture(root)
  try {
    await updateLiveConfig(stateDir, { method: { profile: METHOD_PROFILE, mode: 'shadow' } })
    let saved = JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8'))
    assert.deepEqual(saved.method, { profile: METHOD_PROFILE, mode: 'shadow' })
    const historyAfterGlobal = await listLiveConfigHistory(stateDir)
    assert.ok(historyAfterGlobal[0].changes.some(change => change.key === 'method.mode' && change.after === 'shadow'))

    const added = await addRepoDefinition(stateDir, {
      id: 'spec-app', name: 'Spec app', kind: 'web', repo: secondRoot, baseBranch: 'develop',
      gitlab: { baseUrl: 'https://gitlab.example.com', project: 'group/spec-app', targetBranch: 'develop' },
      specs: { kind: 'spec-v1', dir: 'specs', registry: 'meta/registry.json' },
      method: {
        profile: METHOD_PROFILE,
        mode: 'enforce',
        paths: { dir: 'specs', registry: 'meta/registry.json', evidence: 'evidence' },
        checks: { spec: 'npm test', trace: 'npm run trace' },
        risk: { highGlobs: ['db/**', 'db/**'], mediumGlobs: ['client/**'] },
      },
    })
    assert.deepEqual(added.repo.method, {
      profile: METHOD_PROFILE,
      mode: 'enforce',
      paths: { specs: 'specs', registry: 'meta/registry.json', evidence: 'evidence' },
      checks: { spec: 'npm test', trace: 'npm run trace' },
      risk: { highGlobs: ['db/**'], mediumGlobs: ['client/**'] },
    })
    saved = JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8'))
    const storedSpec = saved.repos.find(repo => repo.id === 'spec-app')
    assert.equal(storedSpec.effectiveMethod, undefined)
    assert.equal(storedSpec.methodErrors, undefined)
    assert.equal(storedSpec.method.paths.specs, 'specs')
    // specs.dir normalises onto the existing specs.path field and the explicit registry stays consistent.
    assert.deepEqual(storedSpec.specs, { kind: 'spec-v1', path: 'specs', registry: 'meta/registry.json' })

    const beforeMode = await readFile(join(stateDir, 'live.json'), 'utf8')
    await updateRepoDefinition(stateDir, 'spec-app', { method: { mode: 'shadow' } })
    saved = JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8'))
    assert.equal(saved.repos.find(repo => repo.id === 'spec-app').method.mode, 'shadow')
    // Partial method patch preserved the other repo overrides.
    assert.equal(saved.repos.find(repo => repo.id === 'spec-app').method.paths.registry, 'meta/registry.json')
    assert.ok(beforeMode.length > 0)
    const history = await listLiveConfigHistory(stateDir)
    assert.ok(history[0].changes.some(change => change.key === 'repos.spec-app.method.mode'
      && change.before === 'enforce' && change.after === 'shadow'))

    // Read projections show the effective values (repo overrides global).
    const loaded = loadLiveConfig(stateDir)
    const view = redactedLiveConfig(loaded)
    assert.deepEqual(view.method, { profile: METHOD_PROFILE, mode: 'shadow' })
    const specSummary = view.repos.find(repo => repo.id === 'spec-app')
    assert.deepEqual(specSummary.method, { profile: METHOD_PROFILE, mode: 'shadow' })
    const webSummary = view.repos.find(repo => repo.id === 'web-app')
    assert.deepEqual(webSummary.method, { profile: METHOD_PROFILE, mode: 'shadow' })
  } finally {
    await rm(stateDir, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
    await rm(secondRoot, { recursive: true, force: true })
  }
})

test('UC-METHOD-CONFIG rejects the two-step spec-v1 to ac-table bypass for method.paths.registry', async () => {
  const root = await tempDir()
  const secondRoot = await tempDir()
  const stateDir = await liveFixture(root)
  try {
    await updateRepoDefinition(stateDir, 'web-app', {
      specs: { kind: 'spec-v1', path: 'specs', registry: 'meta/registry.json' },
      method: { paths: { registry: 'meta/registry.json' } },
    })
    const before = await readFile(join(stateDir, 'live.json'), 'utf8')
    await assert.rejects(() => updateRepoDefinition(stateDir, 'web-app', { specs: { kind: 'ac-table' } }),
      error => error.httpStatus === 400 && error.field === 'repos.web-app.method.paths.registry')
    assert.equal(await readFile(join(stateDir, 'live.json'), 'utf8'), before)
    await assert.rejects(() => addRepoDefinition(stateDir, {
      id: 'new-app', name: 'New app', kind: 'web', repo: secondRoot, baseBranch: 'develop',
      gitlab: { baseUrl: 'https://gitlab.example.com', project: 'group/new-app', targetBranch: 'develop' },
      specs: { kind: 'ac-table' },
      method: { paths: { registry: 'meta/registry.json' } },
    }), error => error.httpStatus === 400 && error.field === 'repos.new-app.method.paths.registry')
    const saved = JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8'))
    assert.equal(saved.repos.some(repo => repo.id === 'new-app'), false)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
    await rm(secondRoot, { recursive: true, force: true })
  }
})

test('UC-METHOD-CONFIG read-time invalid repo.method and global method fail closed through normalizeRepo and probes', async () => {
  const root = await tempDir()
  const stateDir = await tempDir()
  try {
    await writeRepoFile(root, 'alt/ac/one.md', AC_ROWS)
    // ac-table honours repo.method.paths.specs over repo.specs.path.
    const acRepo = normalizeRepo({
      id: 'web-app', repo: root, specs: { kind: 'ac-table', path: 'docs/specs/use-cases' },
      method: { paths: { specs: 'alt/ac' } },
    }, {}, 0)
    assert.equal(acRepo.effectiveMethod.specs.dir, 'alt/ac')
    const acProbe = await probeSpecRepo(acRepo)
    assert.equal(acProbe.specsPath, join(root, 'alt/ac'))
    assert.equal(acProbe.acCount, 5)
    assert.equal(acProbe.level, 'complete')

    // Invalid repo.method surfaced by normalizeRepo is not hidden by effectiveMethod: probe reports 方法配置非法.
    const badRepo = normalizeRepo({
      id: 'bad', repo: root, specs: { kind: 'spec-v1' }, method: { profile: 'sa-method/9' },
    }, {}, 0)
    assert.equal(badRepo.effectiveMethod.profile, METHOD_PROFILE)
    assert.ok(badRepo.methodErrors.some(error => error.field === 'repos.bad.method.profile'))
    const badRepoProbe = await probeSpecRepo(badRepo)
    assert.match(badRepoProbe.gaps.join('\n'), /方法配置非法/)
    assert.match(badRepoProbe.gaps.join('\n'), /repos\.bad\.method\.profile/)
    assert.equal(badRepoProbe.error.file, 'live.json')

    // Invalid global method is retained (not silently replaced by defaults) and fails closed on read/probe.
    await writeFile(join(stateDir, 'live.json'), JSON.stringify({
      defaultRepo: 'bad',
      method: { protocol: 'sa-method/9', profile: 'sa-method/9', mode: 'shadow' },
      repos: [{ id: 'bad', name: 'Bad', kind: 'web', repo: root, baseBranch: 'develop',
        gitlab: { project: 'group/bad', targetBranch: 'develop' },
        specs: { kind: 'spec-v1', path: 'docs/specs' } }],
    }))
    const loaded = loadLiveConfig(stateDir)
    assert.equal(loaded.config.method.protocol, 'sa-method/9')
    assert.equal(loaded.config.method.profile, 'sa-method/9')
    assert.equal(loaded.config.method.mode, 'shadow')
    assert.ok(loaded.config.methodErrors.some(error => error.field === 'method.protocol'))
    assert.ok(loaded.config.methodErrors.some(error => error.field === 'method.profile'))
    const repo = loaded.config.repos[0]
    assert.ok(repo.methodErrors.some(error => error.field === 'method.protocol'))
    assert.equal(repo.effectiveMethod.profile, METHOD_PROFILE)
    assert.equal(repo.effectiveMethod.mode, 'shadow')
    const globalProbe = await probeSpecRepo(repo)
    assert.match(globalProbe.gaps.join('\n'), /方法配置非法/)
    assert.match(globalProbe.gaps.join('\n'), /method\.protocol/)
    assert.equal(globalProbe.error.file, 'live.json')
    // The redacted projection never leaks invalid values as active method settings.
    const view = redactedLiveConfig(loaded)
    assert.deepEqual(view.method, { profile: METHOD_PROFILE, mode: 'shadow' })
  } finally {
    await rm(stateDir, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('UC-METHOD-CONFIG spec-v1 probe consumes method.paths overrides for dir and registry', async () => {
  const root = await tempDir()
  try {
    const spec = [
      '---',
      'spec_id: SPEC-001',
      'version: 1',
      'status: Draft',
      'ownership: alpha',
      'risk: M',
      'supersedes: []',
      'related: []',
      '---',
      ...['## 1. 用户目标与不包含项', '## 2. UXD 交互契约', '## 3. DDD 领域契约',
        '## 4. 落位与依赖（Host/Client 分层）', '## 5. 数据/存储与迁移', '## 6. Host API / 动作契约与权限',
        '## 7. 验收场景（TDD 输入）', '## 8. 验证计划与证据索引', '## 9. 未决项与影响', '## 10. 变更记录']
        .flatMap(heading => ['', heading, heading.startsWith('## 7.')
          ? [
            '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
            '| --- | --- | --- | --- | --- | --- |',
            '| AC-001-H01 | a | 场景 | 动作 | 预期 | 单测 |',
            '| AC-001-E01 | b | 场景 | 动作 | 预期 | 契约 |',
            '| AC-001-INV-001 | c | 场景 | 动作 | 预期 | 单测 |',
            '| AC-001-H02 | d | 场景 | 动作 | 预期 | 人工 |',
            '| AC-001-E02 | e | 场景 | 动作 | 预期 | 契约 |',
          ].join('\n') : '正文']),
    ].join('\n')
    await writeRepoFile(root, 'custom/specs/spec.md', spec)
    await writeRepoFile(root, 'custom/registry.json', JSON.stringify({
      protocol: 'sa-method/1',
      specs: [{ spec_id: 'SPEC-001', path: 'custom/specs/spec.md', version: '1', status: 'Draft', ownership: 'alpha' }],
    }))
    const repo = normalizeRepo({
      id: 'spec-app', repo: root, specs: { kind: 'spec-v1', path: 'docs/specs' },
      method: { paths: { specs: 'custom/specs', registry: 'custom/registry.json' } },
    }, {}, 0)
    assert.deepEqual(repo.effectiveMethod.specs, { kind: 'spec-v1', dir: 'custom/specs', registry: 'custom/registry.json' })
    const probe = await probeSpecRepo(repo)
    assert.equal(probe.level, 'complete')
    assert.equal(probe.acCount, 5)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('UC-METHOD-CONFIG rejects specs/method.paths conflicts only when both are explicit in the same request', async () => {
  const root = await tempDir()
  const stateDir = await liveFixture(root)
  try {
    // Existing ac-table repo with persisted specs.path can opt into method.paths.specs (repo.method wins).
    await updateRepoDefinition(stateDir, 'web-app', { method: { paths: { specs: 'alt/ac' } } })
    let saved = JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8'))
    let repo = saved.repos.find(item => item.id === 'web-app')
    assert.equal(repo.method.paths.specs, 'alt/ac')
    assert.equal(repo.specs.path, 'docs/specs/use-cases')

    // Later updates that do not touch the paths must not treat the persisted specs as a new request conflict.
    await updateRepoDefinition(stateDir, 'web-app', { name: 'Web app renamed', method: { mode: 'shadow' } })
    saved = JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8'))
    repo = saved.repos.find(item => item.id === 'web-app')
    assert.equal(repo.name, 'Web app renamed')
    assert.equal(repo.method.mode, 'shadow')
    assert.equal(repo.method.paths.specs, 'alt/ac')

    // A request that explicitly supplies both conflicting values is still refused.
    const before = await readFile(join(stateDir, 'live.json'), 'utf8')
    await assert.rejects(() => updateRepoDefinition(stateDir, 'web-app', {
      specs: { kind: 'ac-table', path: 'other/ac' },
      method: { paths: { specs: 'alt/ac' } },
    }), error => error.httpStatus === 400 && error.field === 'repos.web-app.method.paths.specs')
    assert.equal(await readFile(join(stateDir, 'live.json'), 'utf8'), before)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('UC-METHOD-CONFIG addRepoDefinition method paths remain editable and spec-v1 registries follow the same rule', async () => {
  const root = await tempDir()
  const secondRoot = await tempDir()
  const thirdRoot = await tempDir()
  const stateDir = await liveFixture(root)
  try {
    // method.paths.specs differs from the ac-table default specs.path stored alongside it.
    const added = await addRepoDefinition(stateDir, {
      id: 'alt-app', name: 'Alt app', kind: 'web', repo: secondRoot, baseBranch: 'develop',
      gitlab: { baseUrl: 'https://gitlab.example.com', project: 'group/alt-app', targetBranch: 'develop' },
      method: { paths: { specs: 'alt/ac' } },
    })
    assert.equal(added.repo.specs.path, 'docs/specs/use-cases')
    assert.equal(added.repo.effectiveMethod.specs.dir, 'alt/ac')
    await updateRepoDefinition(stateDir, 'alt-app', { method: { mode: 'shadow' } })
    let saved = JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8'))
    let repo = saved.repos.find(item => item.id === 'alt-app')
    assert.equal(repo.method.paths.specs, 'alt/ac')
    assert.equal(repo.method.mode, 'shadow')

    // spec-v1 registry: persisted specs.registry default differs from method.paths.registry, yet add + update work.
    await addRepoDefinition(stateDir, {
      id: 'spec-reg-app', name: 'Spec registry app', kind: 'web', repo: thirdRoot, baseBranch: 'develop',
      gitlab: { baseUrl: 'https://gitlab.example.com', project: 'group/spec-reg-app', targetBranch: 'develop' },
      specs: { kind: 'spec-v1', path: 'docs/specs' },
      method: { paths: { registry: 'meta/registry.json' } },
    })
    await updateRepoDefinition(stateDir, 'spec-reg-app', { name: 'Renamed', method: { mode: 'shadow' } })
    saved = JSON.parse(await readFile(join(stateDir, 'live.json'), 'utf8'))
    repo = saved.repos.find(item => item.id === 'spec-reg-app')
    assert.equal(repo.name, 'Renamed')
    assert.equal(repo.method.paths.registry, 'meta/registry.json')
    assert.equal(repo.specs.registry, 'docs/specs/registry.json')
    const loaded = loadLiveConfig(stateDir)
    const effectiveRepo = loaded.config.repos.find(item => item.id === 'spec-reg-app')
    assert.equal(effectiveRepo.effectiveMethod.specs.registry, 'meta/registry.json')

    const before = await readFile(join(stateDir, 'live.json'), 'utf8')
    await assert.rejects(() => updateRepoDefinition(stateDir, 'spec-reg-app', {
      specs: { kind: 'spec-v1', registry: 'other/registry.json' },
      method: { paths: { registry: 'meta/registry.json' } },
    }), error => error.httpStatus === 400 && error.field === 'repos.spec-reg-app.method.paths.registry')
    assert.equal(await readFile(join(stateDir, 'live.json'), 'utf8'), before)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
    await rm(secondRoot, { recursive: true, force: true })
    await rm(thirdRoot, { recursive: true, force: true })
  }
})

test('UC-METHOD-CHECKS method overrides validate scenarios, architecture, evidence and cannot disable checks', () => {
  const valid = validateMethodOverride({
    checks: {
      spec: 'builtin:spec',
      trace: 'node scripts/trace.mjs',
      architecture: 'builtin:architecture',
      docs: 'builtin:docs',
    },
    scenarios: { testGlobs: ['test/**/*.test.js'] },
    architecture: { baseline: 'docs/architecture-baseline.json', rules: [
      { id: 'ui-no-lib', from: ['client/**'], deny: ['lib/**'], message: 'client 不依赖 Host' },
    ] },
    evidence: { dir: 'docs/evidence' },
  }, { scope: 'repo', field: 'method' })
  assert.equal(valid.ok, true)
  const effective = resolveEffectiveMethod({ repo: valid.value, specs: { kind: 'spec-v1' } })
  assert.deepEqual(effective.scenarios.testGlobs, ['test/**/*.test.js'])
  assert.equal(effective.architecture.baseline, 'docs/architecture-baseline.json')
  assert.equal(effective.architecture.rules[0].id, 'ui-no-lib')
  assert.equal(effective.evidence.dir, 'docs/evidence')
  assert.equal(effective.checks.trace, 'node scripts/trace.mjs')
  assert.equal(effective.checks.spec, 'builtin:spec')

  for (const disabled of ['off', 'none', 'disabled', 'false', 'skip']) {
    const outcome = validateMethodOverride({ checks: { spec: disabled } }, { scope: 'repo', field: 'method' })
    assert.equal(outcome.ok, false, disabled)
    assert.ok(outcome.errors.some(error => /不能设为禁用值/.test(error.message)))
  }
  assert.equal(validateMethodOverride({ checks: { spec: 'builtin:trace' } }, { scope: 'repo' }).ok, false)
  assert.equal(validateMethodOverride({ checks: { spec: '' } }, { scope: 'repo' }).ok, false)
  assert.equal(validateMethodOverride({ scenarios: { testGlobs: ['../x'] } }, { scope: 'repo' }).ok, false)
  assert.equal(validateMethodOverride({ scenarios: { requireKinds: ['H'] } }, { scope: 'repo' }).ok, false)
  assert.equal(validateMethodOverride({ architecture: { rules: [{ from: 'src/**' }] } }, { scope: 'repo' }).ok, false)
  assert.equal(validateMethodOverride({ evidence: { dir: '/abs' } }, { scope: 'repo' }).ok, false)
})

test('UC-METHOD-CONFIG method merge patch deletes nested keys and explicit nulls instead of restoring old values', async () => {
  const root = await tempDir('superagent-method-patch-')
  try {
    await writeRepoFile(root, 'docs/specs/use-cases/ac.md', AC_ROWS)
    const stateDir = await liveFixture(root)
    try {
      await updateRepoDefinition(stateDir, 'web-app', {
        specs: { kind: 'ac-table', path: 'docs/specs/use-cases' },
        method: {
          mode: 'shadow',
          paths: { specs: 'docs/specs/use-cases', evidence: 'docs/evidence' },
          checks: { spec: 'npm run spec', docs: 'npm run docs' },
          risk: { highGlobs: ['db/**'], mediumGlobs: ['src/**'] },
        },
      })
      await updateRepoDefinition(stateDir, 'web-app', {
        method: {
          paths: { evidence: null },
          checks: { docs: null },
          risk: { mediumGlobs: null },
        },
      })
      let saved = (await loadLiveConfig(stateDir)).config.repos.find(repo => repo.id === 'web-app').method
      assert.equal(saved.mode, 'shadow')
      assert.equal(saved.paths.specs, 'docs/specs/use-cases')
      assert.equal('evidence' in saved.paths, false)
      assert.equal('docs' in saved.checks, false)
      assert.equal(saved.checks.spec, 'npm run spec')
      assert.equal('mediumGlobs' in saved.risk, false)
      assert.deepEqual(saved.risk.highGlobs, ['db/**'])
      await updateRepoDefinition(stateDir, 'web-app', {
        method: { paths: null, checks: null, risk: null, mode: null },
      })
      saved = (await loadLiveConfig(stateDir)).config.repos.find(repo => repo.id === 'web-app').method
      assert.deepEqual(saved, {})
    } finally { await rm(stateDir, { recursive: true, force: true }) }
  } finally { await rm(root, { recursive: true, force: true }) }
})
