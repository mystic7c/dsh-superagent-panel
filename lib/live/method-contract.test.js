import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Engine } from './engine.js'
import { probeSpecRepo } from './specs.js'
import { buildContract } from './verification.js'
import { inputDigestsOf } from './workflow-run.js'
import { nodeInputDigestOf } from './workflow.js'
import { installLegacyDecisionDefaults } from './legacy-decision-defaults.js'

installLegacyDecisionDefaults()

const SECTIONS = [
  '## 1. 用户目标与不包含项',
  '## 2. UXD 交互契约',
  '## 3. DDD 领域契约',
  '## 4. 落位与依赖（Host/Client 分层）',
  '## 5. 数据/存储与迁移',
  '## 6. Host API / 动作契约与权限',
  '## 7. 验收场景（TDD 输入）',
  '## 8. 验证计划与证据索引',
  '## 9. 未决项与影响',
  '## 10. 变更记录',
]

const ROWS = [
  '| AC-001-H01 | 正常路径 | 场景 | 动作 | 预期 | 单测 |',
  '| AC-001-E01 | 边界条件 | 场景 | 动作 | 预期 | 契约 |',
  '| AC-001-INV-01 | 不变式 | 场景 | 动作 | 预期 | 单测 |',
  '| AC-001-H02 | 人工验收 | 场景 | 动作 | 预期 | 人工 |',
  '| AC-001-E02 | 错误路径 | 场景 | 动作 | 预期 | 契约 |',
]

function specMarkdown({ specId = 'SPEC-001', version = '1', status = 'Draft', ownership = 'alpha', risk = 'M', omitSection } = {}) {
  const lines = [
    '---',
    `spec_id: ${specId}`,
    `version: ${version}`,
    `status: ${status}`,
    `ownership: ${ownership}`,
    `risk: ${risk}`,
    'supersedes: []',
    'related: []',
    '---',
  ]
  for (const heading of SECTIONS) {
    if (omitSection && heading.startsWith(`## ${omitSection}.`)) continue
    lines.push('', heading, `正文 ${heading}`)
    if (heading.startsWith('## 7.')) {
      lines.push('', '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |', '| --- | --- | --- | --- | --- | --- |', ...ROWS)
    }
  }
  return lines.join('\n') + '\n'
}

async function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content)
  }
}

async function specV1Fixture({ risk = 'M', omitSection, method, kind = 'spec-v1' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'method-contract-'))
  const repo = join(dir, 'repo')
  if (kind === 'spec-v1') {
    await writeTree(repo, {
      'docs/specs/use-cases/one.md': specMarkdown({ risk, omitSection }),
      'docs/specs/README.md': '# specs\n',
      'docs/specs/registry.json': JSON.stringify({ protocol: 'sa-method/1', specs: [
        { spec_id: 'SPEC-001', path: 'docs/specs/use-cases/one.md', version: '1', status: 'Draft', ownership: 'alpha' },
      ] }, null, 2),
    })
  } else {
    await writeTree(repo, {
      'docs/specs/use-cases/one.md': [
        '## UC-EXP 导出', 'AC-EXP-001 AC-EXP-002', '',
        '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
        '| --- | --- | --- | --- | --- | --- |',
        '| AC-EXP-001 | 合计行 | 场景 | 动作 | 预期 | 单测 |',
        '| AC-EXP-002 | 两位小数 | 场景 | 动作 | 预期 | 单测 |',
      ].join('\n'),
    })
  }
  await writeFile(join(dir, 'live.json'), JSON.stringify({
    enabled: false,
    executor: { enabled: true, autoRun: true, allowPush: true, allowMerge: true, autoRetry: true },
    repos: [{
      id: 'web', name: 'Web', repo, enabled: true, acceptance: 'merged', bots: ['bot1'],
      gates: [{ name: 'syntax', command: 'node --check index.js' }],
      workflow: { enabled: true, template: 'change', nodeBots: { 'review-code': 'bot1' } },
      specs: { kind },
      ...(method ? { method } : {}),
    }],
  }, null, 2))
  const engine = new Engine({ stateDir: dir, log: () => {} })
  await engine.load()
  return { dir, repo, engine, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

test('buildContract freezes method fields and AC kind without changing acDigest', () => {
  const source = [
    { id: 'AC-LEGACY-001', title: '旧编号', scenario: '场景', action: '动作', expected: '预期', evidence: '单测' },
    { id: 'UC-EXP-H01', title: '正常', scenario: '场景', action: '动作', expected: '预期', evidence: '单测' },
    { id: 'UC-EXP-E01', title: '边界', scenario: '场景', action: '动作', expected: '预期', evidence: '契约' },
    { id: 'UC-EXP-INV-001', title: '不变式', scenario: '场景', action: '动作', expected: '预期', evidence: '单测' },
  ]
  const contract = buildContract({ revision: 2, specDigest: 'spec-digest', acs: source })
  assert.equal(contract.methodProfile, 'sa-method@1')
  assert.equal(contract.methodDigest, '')
  assert.equal(contract.risk, 'L')
  assert.deepEqual(contract.acs.map(ac => ac.kind), [undefined, 'H', 'E', 'INV'])
  assert.equal(contract.acs[0].kind, undefined)
  contract.acs.forEach((entry, index) => {
    const ac = source[index]
    const expected = createHash('sha256')
      .update([ac.id, ac.title, ac.scenario, ac.action, ac.expected].join('|'))
      .digest('hex')
    assert.equal(entry.digest, expected, 'acDigest input must stay id|title|scenario|action|expected')
  })
  const explicit = buildContract({
    revision: 3, specDigest: 's2', methodProfile: 'repo-method@2', methodDigest: 'method-sha', risk: 'H',
    acs: [source[1]],
  })
  assert.equal(explicit.methodProfile, 'repo-method@2')
  assert.equal(explicit.methodDigest, 'method-sha')
  assert.equal(explicit.risk, 'H')
  assert.equal(explicit.acs[0].kind, 'H')
  assert.equal(buildContract({ acs: [], risk: 'bogus' }).risk, 'L')
})

test('node input and dispatch digests include methodDigest and risk only when present', () => {
  const node = { id: 'design', taskRole: 'design', iteration: 1, bindsTarget: true }
  const base = { contractRevision: 1, specDigest: 'spec-1', target: 'abc1234', node, upstream: [] }
  const legacy = nodeInputDigestOf(base)
  assert.equal(nodeInputDigestOf({ ...base, methodDigest: '' }), legacy)
  assert.equal(nodeInputDigestOf({ ...base, risk: '' }), legacy)
  assert.equal(nodeInputDigestOf({ ...base, risk: '  ' }), legacy)
  const withMethod = nodeInputDigestOf({ ...base, methodDigest: 'method-1' })
  assert.notEqual(withMethod, legacy)
  assert.equal(nodeInputDigestOf({ ...base, methodDigest: 'method-1' }), withMethod)
  assert.notEqual(nodeInputDigestOf({ ...base, methodDigest: 'method-2' }), withMethod)
  const withRisk = nodeInputDigestOf({ ...base, risk: 'H' })
  assert.notEqual(withRisk, legacy)
  assert.notEqual(withRisk, withMethod)
  assert.equal(nodeInputDigestOf({ ...base, risk: ' h ' }), withRisk, 'risk 大小写/空白归一化')
  assert.notEqual(nodeInputDigestOf({ ...base, risk: 'L' }), withRisk)
  assert.notEqual(nodeInputDigestOf({ ...base, methodDigest: 'm', risk: 'M' }),
    nodeInputDigestOf({ ...base, methodDigest: 'm', risk: 'H' }), 'risk 变化单独改变摘要')
  const nodes = [node]
  const contract = { contractRevision: 1, specDigest: 'spec-1', target: 'abc1234', methodDigest: 'method-1' }
  assert.equal(inputDigestsOf({ nodes, contract, revision: 1 }).design, withMethod)
  const risky = { ...contract, risk: 'H' }
  const riskyDigest = inputDigestsOf({ nodes, contract: risky, revision: 1 }).design
  assert.equal(riskyDigest, nodeInputDigestOf({ ...base, methodDigest: 'method-1', risk: 'H' }))
  assert.notEqual(riskyDigest, withMethod)
  assert.notEqual(inputDigestsOf({ nodes, contract: { ...risky, risk: 'L' }, revision: 1 }).design, riskyDigest)
})

test('spec-v1 probe exposes each SPEC risk for the contract and confirmation card', async t => {
  const f = await specV1Fixture({ risk: 'H' })
  t.after(() => f.cleanup())
  const probe = await probeSpecRepo({ repo: f.repo, specs: { kind: 'spec-v1' } })
  assert.equal(probe.kind, 'spec-v1')
  assert.equal(probe.level, 'complete')
  assert.equal(probe.specs[0].risk, 'H')
  assert.equal(probe.specs[0].status, 'Draft')
  assert.equal(probe.specs[0].version, '1')
})

test('goalDraft exposes method material and the workflow contract freezes method fields and AC kinds', async t => {
  const f = await specV1Fixture({ risk: 'H' })
  t.after(() => f.cleanup())
  const { engine } = f
  const draft = await engine.goalDraft({ objective: '给导出补合计行', repo: 'web', env: 'uat', mode: 'loop',
    scope: [{ uc: 'SPEC-001', acIds: ['AC-001-H01'] }] })
  assert.equal(draft.method.profile, 'sa-method@1')
  assert.equal(draft.method.mode, 'enforce')
  assert.equal(draft.method.risk, 'H')
  assert.equal(draft.risk, 'H')
  assert.equal(draft.specs.length, 1)
  assert.equal(draft.specs[0].specId, 'SPEC-001')
  assert.equal(draft.specs[0].risk, 'H')
  assert.equal(draft.specs[0].path, 'docs/specs/use-cases/one.md')
  assert.deepEqual(draft.scenarios.map(row => row.kind), ['H', 'E', 'INV', 'H', 'E'])
  assert.deepEqual(draft.acs.map(row => row.kind), ['H', 'E', 'INV', 'H', 'E'])
  assert.ok(Array.isArray(draft.checks) && draft.checks.some(check => check.id === 'spec' && check.check))
  assert.ok(Array.isArray(draft.pending))
  assert.equal(draft.preflight.method.mode, 'enforce')
  assert.equal(draft.preflight.method.specKind, 'spec-v1')
  assert.ok(draft.preflight.checks.some(check => check.id === 'method-spec' && check.state === 'ok'))
  const opened = await engine.openGoal({ draft: { objective: '给导出补合计行', repo: 'web', env: 'uat', mode: 'loop' } })
  const probe = await probeSpecRepo({ repo: f.repo, specs: { kind: 'spec-v1' } })
  const view = engine.goals.workflowView(engine.goals.get(opened.id))
  assert.equal(view.contract.methodProfile, 'sa-method@1')
  assert.equal(view.contract.methodDigest, probe.methodDigest)
  assert.equal(view.contract.risk, 'H')
  assert.deepEqual(view.acs.map(ac => ac.kind), ['H', 'E', 'INV', 'H', 'E'])
  const confirmed = await engine.goals.confirmWorkflowTarget(engine.goals.get(opened.id), {
    target: 'abc1234', actor: { kind: 'human', id: 'u1' },
  })
  assert.equal(confirmed.contract.methodProfile, 'sa-method@1')
  assert.equal(confirmed.contract.methodDigest, probe.methodDigest)
  assert.equal(confirmed.contract.risk, 'H')
  assert.equal(confirmed.acs[0].kind, 'H')
})

test('enforce blocks opening a loop goal on incomplete spec-v1 while delivery and shadow do not', async t => {
  const enforce = await specV1Fixture({ omitSection: '2' })
  t.after(() => enforce.cleanup())
  const draft = await enforce.engine.goalDraft({ objective: '规格不完整', repo: 'web', env: 'uat', mode: 'loop',
    scope: [{ uc: 'SPEC-001', acIds: ['AC-001-H01'] }] })
  const specCheck = draft.preflight.checks.find(check => check.id === 'method-spec')
  assert.equal(specCheck?.state, 'block')
  assert.match(specCheck.text, /方法预检未通过（enforce）/)
  assert.ok(draft.preflight.blockers.includes('method-spec'))
  assert.ok(draft.pending.length > 0)
  assert.ok(draft.preflight.method.gaps.length > 0)
  await assert.rejects(() => enforce.engine.openGoal({ draft: { objective: '规格不完整', repo: 'web', env: 'uat', mode: 'loop' } }),
    error => error.i18n?.code === 'engine.method-preflight-blocked' && /方法预检未通过（enforce）/.test(error.message))
  const delivery = await enforce.engine.openGoal({ draft: { objective: '先自举规格', repo: 'web', env: 'uat', mode: 'delivery' } })
  assert.equal(enforce.engine.goals.get(delivery.id).phase, 'bootstrap')

  const shadow = await specV1Fixture({ omitSection: '2', method: { mode: 'shadow' } })
  t.after(() => shadow.cleanup())
  const shadowDraft = await shadow.engine.goalDraft({ objective: 'shadow 只告警', repo: 'web', env: 'uat', mode: 'loop',
    scope: [{ uc: 'SPEC-001', acIds: ['AC-001-H01'] }] })
  const shadowCheck = shadowDraft.preflight.checks.find(check => check.id === 'method-spec')
  assert.equal(shadowCheck?.state, 'warn')
  assert.ok(!shadowDraft.preflight.blockers.includes('method-spec'))
  const opened = await shadow.engine.openGoal({ draft: { objective: 'shadow 只告警', repo: 'web', env: 'uat', mode: 'loop' } })
  assert.ok(opened.id)
  assert.equal(shadow.engine.goals.get(opened.id).phase, 'bootstrap')
})

test('high-risk spec blocks autonomy by default while legacy ac-table keeps its workflow contract fields', async t => {
  const high = await specV1Fixture({ risk: 'H' })
  t.after(() => high.cleanup())
  const preflight = await high.engine.autonomyPreflight({ repoId: 'web', scope: [], autonomy: true })
  const riskCheck = preflight.checks.find(check => check.id === 'method-risk')
  assert.equal(riskCheck?.state, 'block')
  assert.ok(preflight.blockers.includes('method-risk'))
  await assert.rejects(() => high.engine.openGoal({
    draft: { objective: '高风险自主推进', repo: 'web', env: 'uat', mode: 'loop', autonomy: true },
  }), error => error.i18n?.code === 'engine.autonomy-preflight-blocked' && /高风险规格（H）/.test(error.message))
  const nonAutonomy = await high.engine.goalDraft({ objective: '高风险非自主', repo: 'web', env: 'uat', mode: 'loop',
    scope: [{ uc: 'SPEC-001', acIds: ['AC-001-H01'] }] })
  assert.equal(nonAutonomy.preflight.checks.find(check => check.id === 'method-risk')?.state, 'ok')
  const autonomyDraft = await high.engine.goalDraft({ objective: '高风险自主推进', repo: 'web', env: 'uat', mode: 'loop',
    scope: [{ uc: 'SPEC-001', acIds: ['AC-001-H01'] }], autonomy: true })
  assert.equal(autonomyDraft.preflight.checks.find(check => check.id === 'method-risk')?.state, 'block')
  assert.ok(autonomyDraft.preflight.blockers.includes('method-risk'))
  assert.equal(autonomyDraft.preflight.ready, false)

  const legacy = await specV1Fixture({ kind: 'ac-table' })
  t.after(() => legacy.cleanup())
  const legacyDraft = await legacy.engine.goalDraft({ objective: '旧格式', repo: 'web', env: 'uat', mode: 'loop', scope: ['UC-EXP'] })
  assert.equal(legacyDraft.preflight.checks.find(check => check.id === 'method-spec')?.text, '方法 sa-method@1：legacy ac-table（不新增拦截）')
  assert.equal(legacyDraft.risk, 'L')
  assert.deepEqual(legacyDraft.specs, [])
  assert.equal(legacyDraft.acs[0].kind, undefined)
  const opened = await legacy.engine.openGoal({ draft: { objective: '旧格式', repo: 'web', env: 'uat', mode: 'loop' } })
  const view = legacy.engine.goals.workflowView(legacy.engine.goals.get(opened.id))
  assert.equal(view.contract.methodProfile, 'sa-method@1')
  assert.equal(view.contract.risk, 'L')
  assert.equal(view.acs[0].kind, undefined)
  const scoped = await legacy.engine.goals.confirmWorkflowScope(legacy.engine.goals.get(opened.id))
  assert.equal(scoped.contract.methodProfile, 'sa-method@1')
  assert.equal(scoped.contract.risk, 'L')
})
