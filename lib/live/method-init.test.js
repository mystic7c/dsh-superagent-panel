import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Engine } from './engine.js'
import { METHOD, validateMethodConfig } from '../method/sa-method.v1.js'
import { DEFAULT_ID_PATTERN_SOURCE, DEFAULT_SPEC_V1_ID_PATTERN } from './specs.js'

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
  '| AC-001-INV-001 | 不变式 | 场景 | 动作 | 预期 | 单测 |',
  '| AC-001-H02 | 人工验收 | 场景 | 动作 | 预期 | 人工 |',
  '| AC-001-E02 | 错误路径 | 场景 | 动作 | 预期 | 契约 |',
]
const SAMPLE_ID_PATTERN = DEFAULT_SPEC_V1_ID_PATTERN

async function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content)
  }
}

function specMarkdown({ specId = 'SPEC-001', risk = 'M', omitSection = '2' } = {}) {
  const lines = ['---', `spec_id: ${specId}`, 'version: 1', 'status: Draft', 'ownership: alpha', `risk: ${risk}`, '---']
  for (const heading of SECTIONS) {
    if (omitSection && heading.startsWith(`## ${omitSection}.`)) continue
    lines.push('', heading, `正文 ${heading}`)
    if (heading.startsWith('## 7.')) {
      lines.push('', '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |', '| --- | --- | --- | --- | --- | --- |', ...ROWS)
    }
  }
  return lines.join('\n') + '\n'
}

async function fixture({ kind = 'spec-v1', method, files = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'method-init-'))
  const repo = join(dir, 'repo')
  await mkdir(repo, { recursive: true })
  await writeTree(repo, files)
  await writeFile(join(dir, 'live.json'), JSON.stringify({
    enabled: false,
    executor: { enabled: true, autoRun: false, allowPush: true, allowMerge: true, autoRetry: true },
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

function jsonBlockAfter(body, label) {
  const at = body.indexOf(label)
  assert.ok(at >= 0, `body should mention ${label}`)
  const start = body.indexOf('```json', at)
  assert.ok(start >= 0, `body should carry a json block after ${label}`)
  const end = body.indexOf('```', start + '```json'.length)
  return JSON.parse(body.slice(start + '```json'.length, end).trim())
}

function bootGoal(engine, extra = {}) {
  return engine.openGoal({ draft: { objective: '初始化方法包', repo: 'web', env: 'uat', mode: 'delivery', ...extra } })
}

test('method.init opens a Method Pack initialization ticket with a valid sa-method.json, required artifacts, skeleton and gaps', async t => {
  const f = await fixture()
  t.after(() => f.cleanup())
  const { engine } = f
  const opened = await bootGoal(engine, { scope: ['UC-IMPACT'] })
  assert.equal(engine.goals.get(opened.id).phase, 'bootstrap')
  const view = engine.goalsView().goals.find(goal => goal.id === opened.id).projection
  assert.ok(view.actions.includes('method.init'), 'bootstrap advertises the method initialization action')

  const first = await engine.goalAction(opened.id, 'method.init')
  assert.equal(first.ok, true)
  assert.ok(first.ticket?.id)
  assert.equal(first.method.profile, 'sa-method@1')
  assert.equal(first.method.mode, 'enforce')
  assert.equal(first.method.specKind, 'spec-v1')
  assert.ok(Array.isArray(first.method.checks) && first.method.checks.some(check => check.id === 'spec'))
  assert.ok(Array.isArray(first.method.gaps))
  const ticket = engine.state.tickets[first.ticket.id]
  assert.equal(ticket.goalId, opened.id)
  assert.equal(ticket.status, 'queued')
  assert.ok(ticket.title.startsWith('方法初始化：'))
  const body = ticket.body
  for (const needle of ['sa-method.json', 'docs/standards/', 'docs/templates/', 'docs/specs/registry.json',
    'architecture-baseline.json', '现有 AC 缺口', 'enforce（强制：']) {
    assert.ok(body.includes(needle), `body should include ${needle}`)
  }
  for (const heading of SECTIONS) assert.ok(body.includes(heading), `skeleton should include ${heading}`)
  const skeletonRows = body.split('\n').filter(line => /^\| UI-IMPACT-/.test(line))
  assert.ok(skeletonRows.length >= 3, 'skeleton carries scenario rows')
  const scenarioPattern = new RegExp(SAMPLE_ID_PATTERN, 'i')
  for (const row of skeletonRows) {
    const id = row.split('|')[1].trim()
    assert.match(id, scenarioPattern, `skeleton id ${id} matches the stated numbering rule`)
  }
  assert.match(body, /编号规则：\^AC-\[A-Z0-9\]\+/)
  const pack = jsonBlockAfter(body, '`sa-method.json`')
  assert.equal(pack.protocol, 'sa-method/1')
  assert.equal(pack.profile, 'sa-method@1')
  assert.deepEqual(pack.specs, { kind: 'spec-v1', dir: 'docs/specs', registry: 'docs/specs/registry.json' })
  assert.deepEqual(pack.checks, METHOD.checks)
  assert.ok(Array.isArray(pack.risk.highGlobs) && pack.risk.highGlobs.length > 0)
  assert.ok(Array.isArray(pack.risk.mediumGlobs) && pack.risk.mediumGlobs.length > 0)
  assert.deepEqual(pack.scenarios.requireKinds, ['H', 'E', 'INV'])
  assert.equal(typeof pack.architecture.baseline, 'string')
  assert.equal(typeof pack.evidence.dir, 'string')
  assert.equal(validateMethodConfig(pack).ok, true)
  const registry = jsonBlockAfter(body, '`docs/specs/registry.json`')
  assert.equal(registry.protocol, 'sa-method/1')
  const activity = (engine.goals.get(opened.id).activity ?? []).find(entry => entry.textI18n?.code === 'engine.activity.method-init-ticket')
  assert.ok(activity, 'ticket creation is audited with an errorI18n/I18n twin')
  assert.equal(activity.textI18n.values.mode, 'enforce')

  const again = await engine.goalAction(opened.id, 'method.init')
  assert.equal(again.ok, true)
  assert.equal(again.reused, true)
  assert.equal(again.ticket.id, first.ticket.id)
  const methodTickets = Object.values(engine.state.tickets).filter(item => item.title.startsWith('方法初始化：'))
  assert.equal(methodTickets.length, 1)
})

test('method.init body follows the repository effective method config and records shadow mode', async t => {
  const f = await fixture({
    kind: 'spec-v1',
    method: {
      mode: 'shadow',
      checks: { spec: 'npm run custom:spec' },
      risk: { highGlobs: ['**/custom/**'], mediumGlobs: ['**/src/**'] },
      paths: {
        specs: 'specs/custom', registry: 'specs/custom/registry.json',
        evidence: 'docs/proof', architecture: 'docs/arch/baseline.json',
      },
    },
  })
  t.after(() => f.cleanup())
  const { engine } = f
  const opened = await engine.openGoal({ draft: { objective: 'shadow 初始化', repo: 'web', env: 'uat', mode: 'loop' } })
  const result = await engine.goalAction(opened.id, 'method.init')
  assert.equal(result.method.mode, 'shadow')
  const body = engine.state.tickets[result.ticket.id].body
  assert.match(body, /shadow（仅告警/)
  assert.ok(body.includes('specs/custom/registry.json'))
  assert.ok(body.includes('docs/proof'))
  assert.ok(body.includes('docs/arch/baseline.json'))
  assert.match(body, /编号规则：/)
  const pack = jsonBlockAfter(body, '`sa-method.json`')
  assert.deepEqual(pack.specs, { kind: 'spec-v1', dir: 'specs/custom', registry: 'specs/custom/registry.json' })
  assert.equal(pack.checks.spec, 'npm run custom:spec')
  assert.equal(pack.checks.trace, METHOD.checks.trace)
  assert.deepEqual(pack.risk, { highGlobs: ['**/custom/**'], mediumGlobs: ['**/src/**'] })
  assert.deepEqual(pack.scenarios.requireKinds, ['H', 'E', 'INV'])
  assert.equal(pack.architecture.baseline, 'docs/arch/baseline.json')
  assert.equal(pack.evidence.dir, 'docs/proof')
})

test('method.init revises an open ticket on range change and does not reuse a finished one', async t => {
  const f = await fixture()
  t.after(() => f.cleanup())
  const { engine } = f
  const opened = await bootGoal(engine, { scope: ['UC-A'] })
  const first = await engine.goalAction(opened.id, 'method.init')
  await engine.goalAction(opened.id, 'goal.range', { scope: ['UC-A', 'UC-B'] })
  const revised = await engine.goalAction(opened.id, 'method.init')
  assert.equal(revised.ok, true)
  assert.equal(revised.reused, true)
  assert.equal(revised.revised, true)
  assert.equal(revised.ticket.id, first.ticket.id)
  const ticket = engine.state.tickets[first.ticket.id]
  assert.ok(ticket.revisions.some(item => String(item.text).includes('UC-A、UC-B')), 'open ticket carries the new range as a revision')
  const revActivity = (engine.goals.get(opened.id).activity ?? []).find(entry => entry.textI18n?.code === 'engine.activity.method-init-revised')
  assert.ok(revActivity, 'revision is audited with a twin')

  engine.state.tickets[first.ticket.id].status = 'merged'
  const fresh = await engine.goalAction(opened.id, 'method.init')
  assert.equal(fresh.ok, true)
  assert.equal(fresh.reused, undefined)
  assert.notEqual(fresh.ticket.id, first.ticket.id)
})

test('spec.draft for spec-v1 carries the Method Pack template while legacy ac-table keeps its instructions', async t => {
  const v1 = await fixture()
  t.after(() => v1.cleanup())
  const opened = await bootGoal(v1.engine, { scope: ['UC-IMPACT'] })
  const drafted = await v1.engine.goalAction(opened.id, 'spec.draft')
  assert.equal(drafted.ok, true)
  const body = v1.engine.state.tickets[drafted.ticket.id].body
  for (const needle of ['sa-method.json', 'docs/standards/', 'docs/templates/', 'docs/specs/registry.json', '现有 AC 缺口']) {
    assert.ok(body.includes(needle), `spec-v1 draft body should include ${needle}`)
  }
  const pack = jsonBlockAfter(body, '`sa-method.json`')
  assert.deepEqual(pack.checks, METHOD.checks)
  for (const heading of SECTIONS) assert.ok(body.includes(heading), `spec-v1 draft skeleton should include ${heading}`)

  const legacy = await fixture({ kind: 'ac-table' })
  t.after(() => legacy.cleanup())
  const legacyOpened = await legacy.engine.openGoal({ draft: { objective: '旧格式', repo: 'web', env: 'uat', mode: 'loop' } })
  const legacyDraft = await legacy.engine.goalAction(legacyOpened.id, 'spec.draft')
  const legacyBody = legacy.engine.state.tickets[legacyDraft.ticket.id].body
  assert.ok(legacyBody.includes('六列'))
  assert.ok(legacyBody.includes(DEFAULT_ID_PATTERN_SOURCE))
  assert.ok(!legacyBody.includes('sa-method.json'))
})

test('probeRepo adds a compatible method compliance report with relative error paths', async t => {
  const broken = await fixture({
    files: {
      'docs/specs/use-cases/one.md': specMarkdown({ omitSection: '2' }),
      'docs/specs/registry.json': JSON.stringify({ protocol: 'sa-method/1', specs: [
        { spec_id: 'SPEC-001', path: 'docs/specs/use-cases/one.md', version: '1', status: 'Draft', ownership: 'alpha' },
      ] }, null, 2),
    },
  })
  t.after(() => broken.cleanup())
  const probe = await broken.engine.probeRepo('web')
  assert.equal(probe.kind, 'spec-v1')
  assert.equal(typeof probe.level, 'string')
  assert.ok(Array.isArray(probe.gaps))
  assert.ok(Array.isArray(probe.acs))
  assert.equal(typeof probe.specsPath, 'string')
  assert.equal(probe.method.profile, 'sa-method@1')
  assert.equal(probe.method.specKind, 'spec-v1')
  assert.equal(probe.method.mode, 'enforce')
  assert.match(probe.method.digest, /^[a-f0-9]{64}$/)
  assert.ok(probe.method.gaps.length > 0)
  assert.ok(Array.isArray(probe.method.checks))
  assert.equal(probe.error.file, 'docs/specs/use-cases/one.md')
  assert.ok(!String(probe.error.file).startsWith('/'), 'probe error file is repository-relative')
  assert.ok(!JSON.stringify(probe.method).includes(`${broken.repo}/`), 'method report never leaks the host absolute repo path')

  const ok = await fixture({
    files: {
      'docs/specs/use-cases/one.md': specMarkdown({ omitSection: null }),
      'docs/specs/registry.json': JSON.stringify({ protocol: 'sa-method/1', specs: [
        { spec_id: 'SPEC-001', path: 'docs/specs/use-cases/one.md', version: '1', status: 'Draft', ownership: 'alpha' },
      ] }, null, 2),
    },
  })
  t.after(() => ok.cleanup())
  const complete = await ok.engine.probeRepo('web')
  assert.equal(complete.method.probeLevel, 'complete')
  assert.equal(complete.method.error, null)
  assert.equal(complete.method.risk, 'M')
})
