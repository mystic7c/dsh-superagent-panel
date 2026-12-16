import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { checkSpec, METHOD } from '../method/index.js'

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
