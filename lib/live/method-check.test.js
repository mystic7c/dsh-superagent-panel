import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { checkSpec, checkTrace, checkArchitecture, checkDocs, METHOD } from '../method/index.js'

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

const SPEC = [
  '---',
  'spec_id: SPEC-001',
  'version: 1',
  'status: Draft',
  'ownership: alpha',
  'risk: M',
  'supersedes: []',
  'related: []',
  '---',
  ...SECTIONS.flatMap(heading => {
    const base = ['', heading, '正文']
    if (heading.startsWith('## 7.')) {
      base.push('', '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |', '| --- | --- | --- | --- | --- | --- |',
        '| AC-001-H01 | a | 场景 | 动作 | 预期 | 单测 |',
        '| AC-001-E01 | b | 场景 | 动作 | 预期 | 契约 |',
        '| AC-001-INV-001 | c | 场景 | 动作 | 预期 | 单测 |',
        '| AC-001-H02 | d | 场景 | 动作 | 预期 | 人工 |',
        '| AC-001-E02 | e | 场景 | 动作 | 预期 | 契约 |')
    }
    return base
  }),
].join('\n')

async function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content)
  }
}

test('builtin:spec check returns ok for a compliant worktree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'method-check-ok-'))
  try {
    await writeTree(root, {
      'docs/specs/use-cases/one.md': SPEC,
      'docs/specs/registry.json': JSON.stringify({
        protocol: 'sa-method/1',
        specs: [{ spec_id: 'SPEC-001', path: 'docs/specs/use-cases/one.md', version: '1', status: 'Draft', ownership: 'alpha' }],
      }),
    })
    const result = await checkSpec({ root })
    assert.equal(result.ok, true)
    assert.equal(result.check, 'builtin:spec')
    assert.deepEqual(result.diagnostics, [])
    assert.equal(result.methodProfile, METHOD.profile)
    assert.match(result.methodDigest, /^[0-9a-f]{64}$/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('builtin:spec check returns locatable file:line diagnostics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'method-check-bad-'))
  try {
    await writeTree(root, {
      'docs/specs/use-cases/one.md': SPEC.replace('ownership: alpha', 'ownership: alpha').replace('| AC-001-H02 | d | 场景 | 动作 | 预期 | 人工 |', '| AC-001-H02 | d | 场景 | 动作 | 预期 | 单测 |'),
      'docs/specs/registry.json': JSON.stringify({
        protocol: 'sa-method/1',
        specs: [{ spec_id: 'SPEC-001', path: 'docs/specs/use-cases/one.md', version: '1', status: 'Draft', ownership: 'alpha' }],
      }),
    })
    const result = await checkSpec({ root })
    assert.equal(result.ok, false)
    assert.ok(result.diagnostics.length > 0)
    for (const diagnostic of result.diagnostics) {
      assert.match(diagnostic.text, /^[^:]+:\d+: .+$/)
      assert.equal(diagnostic.text, `${diagnostic.file}:${diagnostic.line}: ${diagnostic.message}`)
      assert.ok(!diagnostic.file.startsWith('/'))
    }
    assert.ok(result.diagnostics.some(item => /缺少「人工」类 AC/.test(item.message)))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('builtin:spec check rejects invalid method config and non-spec-v1 specs without throwing', async () => {
  const bad = await checkSpec({ root: '/tmp', method: { profile: 'nope' } })
  assert.equal(bad.ok, false)
  assert.ok(bad.diagnostics.some(item => /方法配置非法/.test(item.message)))
  const nonSpec = await checkSpec({ root: '/tmp', method: { specs: { kind: 'ac-table' } } })
  assert.equal(nonSpec.ok, false)
  assert.ok(nonSpec.diagnostics.some(item => /spec-v1/.test(item.message)))
  const noRoot = await checkSpec({})
  assert.equal(noRoot.ok, false)
})

test('builtin:spec check works from the CLI-style import path and reports missing dir', async () => {
  const root = await mkdtemp(join(tmpdir(), 'method-check-empty-'))
  try {
    const result = await checkSpec({ root })
    assert.equal(result.ok, false)
    assert.ok(result.diagnostics.some(item => item.file === 'docs/specs' && item.line === 0))
  } finally { await rm(root, { recursive: true, force: true }) }
})

// Ensure git is available in the test environment without a shell dependency.
test('git binary is available for repository tests', () => {
  assert.ok(execFileSync('git', ['--version']).toString().startsWith('git version'))
})

const SPEC_TREE = {
  'docs/specs/use-cases/one.md': SPEC,
  'docs/specs/registry.json': JSON.stringify({
    protocol: 'sa-method/1',
    specs: [{ spec_id: 'SPEC-001', path: 'docs/specs/use-cases/one.md', version: '1', status: 'Draft', ownership: 'alpha' }],
  }),
}

test('builtin:trace checks scenario coverage, unknown ids and testGlobs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'method-trace-'))
  try {
    await writeTree(root, SPEC_TREE)
    const method = { scenarios: { testGlobs: ['test/**/*.test.js'] } }
    const missing = await checkTrace({ root, method })
    assert.equal(missing.ok, false)
    assert.equal(missing.check, 'builtin:trace')
    assert.deepEqual(missing.uncovered, ['AC-001-H01', 'AC-001-E01', 'AC-001-INV-001', 'AC-001-H02', 'AC-001-E02'])
    assert.ok(missing.diagnostics.every(item => /^[^:]+:\d+: .+$/.test(item.text)))

    await writeTree(root, {
      'test/one.test.js': [
        '// AC-001-H01 AC-001-E01 AC-001-INV-001 AC-001-H02 AC-001-E02 AC-999-H01',
      ].join('\n'),
    })
    const unknown = await checkTrace({ root, method })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.uncovered.length, 0)
    assert.ok(unknown.diagnostics.some(item => item.file === 'test/one.test.js' && item.line === 1 && /未知场景 ID/.test(item.message)))

    await writeTree(root, {
      'test/one.test.js': '// AC-001-H01 AC-001-E01 AC-001-INV-001 AC-001-H02 AC-001-E02',
    })
    const ok = await checkTrace({ root, method })
    assert.equal(ok.ok, true)
    assert.deepEqual(ok.diagnostics, [])
    assert.ok(ok.coverage.every(item => item.covered))

    const noGlobs = await checkTrace({ root, method: {} })
    assert.equal(noGlobs.ok, false)
    assert.equal(noGlobs.coverage.length, 5)
    assert.ok(noGlobs.uncovered.length === 5)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('builtin:trace consumes declared acResults evidence and skips non spec-v1 repos', async () => {
  const root = await mkdtemp(join(tmpdir(), 'method-trace-gates-'))
  try {
    await writeTree(root, SPEC_TREE)
    const output = [
      '```json',
      JSON.stringify({ acResults: [
        { acId: 'AC-001-H01', result: 'passed' }, { acId: 'AC-001-E01', result: 'passed' },
        { acId: 'AC-001-INV-001', result: 'passed' }, { acId: 'AC-001-H02', result: 'passed' },
        { acId: 'AC-001-E02', result: 'passed' },
      ] }),
      '```',
    ].join('\n')
    const passed = await checkTrace({
      root,
      method: {},
      gateResults: [{ name: 'gates', acIds: ['AC-001-H01'], exitCode: 0, output }],
    })
    assert.equal(passed.ok, true)
    assert.ok(passed.coverage.every(item => item.sources.includes('gate:gates')))

    const shadowOnly = await checkTrace({
      root,
      method: { mode: 'shadow' },
      gateResults: [{ name: 'gates', acIds: ['AC-001-H01'], exitCode: 0, output }],
    })
    assert.equal(shadowOnly.ok, true)

    const nonSpec = await checkTrace({ root, method: { specs: { kind: 'ac-table' } } })
    assert.equal(nonSpec.ok, true)
    assert.equal(nonSpec.skipped, true)
    assert.match(nonSpec.skipReason, /spec-v1/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('builtin:architecture blocks new violations, honors baseline and skips without rules', async () => {
  const root = await mkdtemp(join(tmpdir(), 'method-arch-'))
  try {
    await writeTree(root, {
      'src/ui/a.js': "import { x } from '../lib/b.js'\n",
      'src/lib/b.js': 'export const x = 1\n',
    })
    const method = {
      architecture: { rules: [{ id: 'ui-no-lib', from: ['src/ui/**'], deny: ['src/lib/**'] }] },
    }
    const fresh = await checkArchitecture({ root, method })
    assert.equal(fresh.ok, false)
    assert.equal(fresh.check, 'builtin:architecture')
    assert.equal(fresh.violations.length, 1)
    assert.equal(fresh.diagnostics[0].file, 'src/ui/a.js')
    assert.equal(fresh.diagnostics[0].line, 1)

    const existing = fresh.violations[0]
    await writeTree(root, { 'arch-baseline.json': JSON.stringify({
      version: 1,
      violations: [{ rule: existing.rule, importer: existing.importer, target: existing.target }],
    }) })
    const baselined = await checkArchitecture({
      root,
      method: { architecture: { baseline: 'arch-baseline.json', rules: [{ id: 'ui-no-lib', from: ['src/ui/**'], deny: ['src/lib/**'] }] } },
    })
    assert.equal(baselined.ok, true)
    assert.deepEqual(baselined.diagnostics, [])
    assert.equal(baselined.allowed.length, 1)
    assert.deepEqual(baselined.newViolations, [])

    const stale = await checkArchitecture({
      root,
      method: { architecture: { baseline: 'arch-baseline.json', rules: [{ id: 'ui-no-lib', from: ['src/ui/**'], deny: ['src/lib/**'] }] } },
    })
    await writeTree(root, { 'src/ui/a.js': 'export const ok = 1\n' })
    const staleResult = await checkArchitecture({
      root,
      method: { architecture: { baseline: 'arch-baseline.json', rules: [{ id: 'ui-no-lib', from: ['src/ui/**'], deny: ['src/lib/**'] }] } },
    })
    assert.equal(staleResult.ok, true)
    assert.equal(staleResult.staleViolations.length, 1)
    assert.equal(stale.ok, true)

    const skipped = await checkArchitecture({ root, method: {} })
    assert.equal(skipped.ok, true)
    assert.equal(skipped.skipped, true)
    assert.match(skipped.skipReason, /architecture/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('builtin:architecture checks cycles and import direction with locatable errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'method-arch-cycle-'))
  try {
    await writeTree(root, {
      'src/a.js': "import './b.js'\n",
      'src/b.js': "import './a.js'\n",
    })
    const result = await checkArchitecture({
      root,
      method: { architecture: { rules: [{ id: 'no-cycle', from: ['src/**'], deny: ['src/a.js'], message: '禁止依赖 a' }] } },
    })
    assert.equal(result.ok, false)
    assert.ok(result.newViolations.some(item => item.rule === 'cycle' && item.cycle.length >= 2))
    assert.ok(result.diagnostics.every(item => item.line > 0))
    assert.ok(result.diagnostics.some(item => /循环依赖/.test(item.message)))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('builtin:docs checks changelog fragments, document links and evidence directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'method-docs-'))
  try {
    await writeTree(root, {
      'changelog.d/good.md': [
        '---',
        'type: fix',
        'title: 修正方法检查',
        '---',
        '',
        '背景：测试',
        '',
        '修改点：测试',
        '',
        '验证：测试',
        '',
      ].join('\n'),
      'README.md': '[good](./changelog.d/good.md)\n[missing](./docs/nope.md)\n',
    })
    const method = { evidence: { dir: 'docs/evidence' } }
    const missing = await checkDocs({ root, method })
    assert.equal(missing.ok, false)
    assert.equal(missing.check, 'builtin:docs')
    assert.ok(missing.diagnostics.some(item => item.file === 'README.md' && item.line === 2 && /本地链接失效/.test(item.message)))
    assert.ok(missing.diagnostics.some(item => item.file === 'docs/evidence' && item.line === 0))

    await writeTree(root, {
      'docs/evidence/.gitkeep': '',
      'README.md': '[good](./changelog.d/good.md)\n',
      'changelog.d/bad.md': [
        '---',
        'type: fix',
        'title: 坏碎片',
        '---',
        '',
        '背景：缺字段',
        '',
      ].join('\n'),
      'changelog.d/bad-type.md': [
        '---',
        'type: wrong',
        'title: 坏类型',
        '---',
        '',
        '背景：a',
        '',
        '修改点：b',
        '',
        '验证：c',
        '',
      ].join('\n'),
    })
    const bad = await checkDocs({ root, method })
    assert.equal(bad.ok, false)
    assert.ok(bad.diagnostics.some(item => item.file === 'changelog.d/bad-type.md' && item.line > 0 && /type/.test(item.message)))
    assert.ok(bad.diagnostics.some(item => item.file === 'changelog.d/bad.md' && /修改点|验证/.test(item.message)))
    for (const diagnostic of bad.diagnostics) {
      assert.equal(diagnostic.text, `${diagnostic.file}:${diagnostic.line}: ${diagnostic.message}`)
      assert.ok(!diagnostic.file.startsWith('/'))
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
