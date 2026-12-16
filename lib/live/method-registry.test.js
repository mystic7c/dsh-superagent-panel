import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { probeSpecRepo, validateSpecV1Tree } from './specs.js'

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

function specMarkdown({ specId = 'SPEC-001', version = '1', status = 'Draft', ownership = 'alpha', supersedes = [], extra = '', rows, omitSection, scenarioPrefix = 'AC-001' } = {}) {
  const acRows = rows ?? [
    `| ${scenarioPrefix}-H01 | 正常路径 | 场景 | 动作 | 预期 | 单测 |`,
    `| ${scenarioPrefix}-E01 | 边界 | 场景 | 动作 | 预期 | 契约 |`,
    `| ${scenarioPrefix}-INV-001 | 不变式 | 场景 | 动作 | 预期 | 单测 |`,
    `| ${scenarioPrefix}-H02 | 人工验收 | 场景 | 动作 | 预期 | 人工 |`,
    `| ${scenarioPrefix}-E02 | 错误路径 | 场景 | 动作 | 预期 | 契约 |`,
  ]
  const lines = [
    '---',
    `spec_id: ${specId}`,
    `version: ${version}`,
    `status: ${status}`,
    `ownership: ${ownership}`,
    'risk: M',
    `supersedes: [${supersedes.join(', ')}]`,
    'related: []',
    '---',
  ]
  for (const heading of SECTIONS) {
    if (omitSection && heading.startsWith(`## ${omitSection}.`)) continue
    lines.push('', heading, `正文 ${heading}`)
    if (heading.startsWith('## 7.')) {
      lines.push('', '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |', '| --- | --- | --- | --- | --- | --- |', ...acRows)
    }
    if (heading.startsWith('## 8.')) lines.push('', extra)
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

function registry(...entries) {
  return JSON.stringify({ protocol: 'sa-method/1', specs: entries }, null, 2)
}

async function validRepo() {
  const root = await mkdtemp(join(tmpdir(), 'spec-v1-'))
  await writeTree(root, {
    'docs/specs/use-cases/one.md': specMarkdown({ specId: 'SPEC-001', ownership: 'alpha', extra: '[说明](../README.md)' }),
    'docs/specs/use-cases/two.md': specMarkdown({ specId: 'SPEC-002', ownership: 'beta', scenarioPrefix: 'AC-002' }),
    'docs/specs/README.md': '# specs\n',
    'docs/specs/registry.json': registry(
      { spec_id: 'SPEC-001', path: 'docs/specs/use-cases/one.md', version: '1', status: 'Draft', ownership: 'alpha' },
      { spec_id: 'SPEC-002', path: 'docs/specs/use-cases/two.md', version: '1', status: 'Draft', ownership: 'beta' },
    ),
  })
  return root
}

test('spec-v1 probe reports a complete compliant repository with the full result shape', async () => {
  const root = await validRepo()
  try {
    const result = await probeSpecRepo({ repo: root, specs: { kind: 'spec-v1' } })
    assert.equal(result.kind, 'spec-v1')
    assert.equal(result.level, 'complete')
    assert.equal(result.specsPath, join(root, 'docs/specs'))
    assert.equal(result.registryPath, join(root, 'docs/specs/registry.json'))
    assert.deepEqual(result.specs.map(spec => ({ specId: spec.specId, path: spec.path, acCount: spec.acCount })),
      [{ specId: 'SPEC-001', path: 'docs/specs/use-cases/one.md', acCount: 5 },
        { specId: 'SPEC-002', path: 'docs/specs/use-cases/two.md', acCount: 5 }])
    assert.equal(result.acCount, 10)
    assert.equal(result.acs.length, 10)
    assert.ok(Array.isArray(result.uses))
    assert.equal(result.gaps.length, 0)
    assert.equal(result.error, null)
    assert.match(result.digest, /^[0-9a-f]{64}$/)
    assert.equal(result.methodProfile, 'sa-method@1')
    assert.match(result.methodDigest, /^[0-9a-f]{64}$/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('spec-v1 probe is stable and changes its digest when content changes', async () => {
  const root = await validRepo()
  try {
    const first = await probeSpecRepo({ repo: root, specs: { kind: 'spec-v1' } })
    const second = await probeSpecRepo({ repo: root, specs: { kind: 'spec-v1' } })
    assert.equal(first.digest, second.digest)
    await writeFile(join(root, 'docs/specs/README.md'), '# changed\n')
    const readmeChange = await probeSpecRepo({ repo: root, specs: { kind: 'spec-v1' } })
    assert.equal(readmeChange.digest, first.digest)
    await writeFile(join(root, 'docs/specs/use-cases/one.md'),
      specMarkdown({ specId: 'SPEC-001', ownership: 'alpha', extra: '[说明](../README.md) 变更' }))
    const changed = await probeSpecRepo({ repo: root, specs: { kind: 'spec-v1' } })
    assert.notEqual(changed.digest, first.digest)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('spec-v1 probe returns none for a missing directory without throwing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spec-v1-missing-'))
  try {
    const result = await probeSpecRepo({ repo: root, specs: { kind: 'spec-v1' } })
    assert.equal(result.level, 'none')
    assert.equal(result.digest, '')
    assert.equal(result.error.message, '没有用例规格目录')
    assert.equal(result.error.line, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('spec-v1 probe reports registry, frontmatter, ownership, duplicate scenario id and link gaps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spec-v1-gaps-'))
  try {
    await writeTree(root, {
      'docs/specs/use-cases/a.md': specMarkdown({
        specId: 'SPEC-001', ownership: 'shared', version: '1', status: 'Draft',
        extra: '[坏链接](../nope.md)\n[外链](https://example.com/x) [锚点](#sec)\n`[代码](../nope2.md)`\n```\n[围栏](../nope3.md)\n```',
        rows: [
          '| AC-001-H01 | 正常路径 | 场景 | 动作 | 预期 | 单测 |',
          '| AC-001-E01 | 边界 | 场景 | 动作 | 预期 | 契约 |',
          '| AC-001-INV-001 | 不变式 | 场景 | 动作 | 预期 | 单测 |',
          '| AC-001-H02 | 人工 | 场景 | 动作 | 预期 | 人工 |',
          '| AC-001-E02 | 重复 | 场景 | 动作 | 预期 | 契约 |',
        ],
      }),
      'docs/specs/use-cases/b.md': specMarkdown({
        specId: 'SPEC-002', ownership: 'shared', version: '2', status: 'Draft', scenarioPrefix: 'AC-001',
      }),
      'docs/specs/registry.json': registry(
        { spec_id: 'SPEC-001', path: 'docs/specs/use-cases/a.md', version: '1', status: 'Draft', ownership: 'shared' },
        { spec_id: 'SPEC-002', path: 'docs/specs/use-cases/b.md', version: '1', status: 'Ready', ownership: 'other' },
      ),
    })
    const result = await probeSpecRepo({ repo: root, specs: { kind: 'spec-v1' } })
    assert.equal(result.level, 'draft')
    const text = result.gaps.join('\n')
    assert.match(text, /frontmatter version 与 registry 不一致/)
    assert.match(text, /frontmatter status 与 registry 不一致/)
    assert.match(text, /ownership 重复/)
    assert.match(text, /场景 ID 重复：AC-001-H01/)
    assert.match(text, /本地链接失效：\.\.\/nope\.md/)
    assert.doesNotMatch(text, /nope2|nope3|example\.com|#sec/)
    assert.ok(result.error)
    assert.match(result.error.file, /a\.md$/)
    assert.ok(result.error.line > 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('spec-v1 probe validates per-spec requireKinds and 人工 AC, links and Superseded replacements', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spec-v1-more-'))
  try {
    await writeTree(root, {
      'docs/specs/use-cases/a.md': specMarkdown({
        specId: 'SPEC-001', ownership: 'alpha', status: 'Superseded',
        rows: [
          '| AC-001-H01 | 正常 | 场景 | 动作 | 预期 | 单测 |',
          '| AC-001-H02 | 正常 | 场景 | 动作 | 预期 | 单测 |',
          '| AC-001-H03 | 正常 | 场景 | 动作 | 预期 | 单测 |',
          '| AC-001-H04 | 正常 | 场景 | 动作 | 预期 | 单测 |',
          '| AC-001-H05 | 正常 | 场景 | 动作 | 预期 | 单测 |',
        ],
        extra: '[逃逸](../../../../outside.md)',
      }),
      'docs/specs/use-cases/b.md': specMarkdown({ specId: 'SPEC-002', ownership: 'beta', status: 'Ready' }),
      'docs/specs/registry.json': registry(
        { spec_id: 'SPEC-001', path: 'docs/specs/use-cases/a.md', version: '1', status: 'Superseded', ownership: 'alpha' },
        { spec_id: 'SPEC-002', path: 'docs/specs/use-cases/b.md', version: '1', status: 'Ready', ownership: 'beta' },
      ),
    })
    const result = await probeSpecRepo({ repo: root, specs: { kind: 'spec-v1' } })
    const text = result.gaps.join('\n')
    assert.match(text, /缺少「人工」类 AC/)
    assert.match(text, /缺少 E 类型场景/)
    assert.match(text, /缺少 INV 类型场景/)
    assert.match(text, /Superseded 缺少替代者/)
    assert.match(text, /本地链接越出仓库/)
    // A superseding SPEC whose frontmatter/registry declares supersedes satisfies the replacement rule.
    await writeTree(root, {
      'docs/specs/use-cases/b.md': specMarkdown({ specId: 'SPEC-002', ownership: 'beta', status: 'Ready', supersedes: ['SPEC-001'] }),
      'docs/specs/registry.json': registry(
        { spec_id: 'SPEC-001', path: 'docs/specs/use-cases/a.md', version: '1', status: 'Superseded', ownership: 'alpha' },
        { spec_id: 'SPEC-002', path: 'docs/specs/use-cases/b.md', version: '1', status: 'Ready', ownership: 'beta', supersedes: ['SPEC-001'] },
      ),
    })
    const fixed = await probeSpecRepo({ repo: root, specs: { kind: 'spec-v1' } })
    assert.doesNotMatch(fixed.gaps.join('\n'), /Superseded 缺少替代者/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('spec-v1 probe reports registry path errors, unregistered files and malformed JSON with a line', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spec-v1-reg-'))
  try {
    await writeTree(root, {
      'docs/specs/use-cases/a.md': specMarkdown({ specId: 'SPEC-001', ownership: 'alpha' }),
      'docs/specs/use-cases/extra.md': specMarkdown({ specId: 'SPEC-003', ownership: 'gamma', scenarioPrefix: 'AC-003' }),
      'docs/specs/registry.json': JSON.stringify({
        protocol: 'sa-method/1',
        specs: [
          { spec_id: 'SPEC-001', path: 'docs/specs/use-cases/a.md', version: '1', status: 'Draft', ownership: 'alpha' },
          { spec_id: 'SPEC-002', path: '../outside.md', version: '1', status: 'Draft', ownership: 'beta' },
          { spec_id: 'SPEC-004', path: 'docs/specs/use-cases/missing.md', version: '1', status: 'Draft', ownership: 'delta' },
        ],
      }, null, 2),
    })
    const result = await probeSpecRepo({ repo: root, specs: { kind: 'spec-v1' } })
    const text = result.gaps.join('\n')
    assert.match(text, /path 不合法/)
    assert.match(text, /path 不存在或不在规格目录内/)
    assert.match(text, /未在 registry 登记/)

    await writeFile(join(root, 'docs/specs/registry.json'), '{\n  "protocol": "sa-method/1",\n  "specs": [\n    { bad json }\n  ]\n}')
    const broken = await probeSpecRepo({ repo: root, specs: { kind: 'spec-v1' } })
    assert.match(broken.gaps.join('\n'), /registry JSON 解析失败/)
    assert.equal(broken.error.file, 'docs/specs/registry.json')
    assert.ok(broken.error.line >= 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('spec-v1 probe reports invalid repo.method without throwing and falls back to METHOD', async () => {
  const root = await validRepo()
  try {
    const result = await probeSpecRepo({ repo: root, specs: { kind: 'spec-v1' }, method: { profile: 'nope', protocol: 'bad' } })
    assert.equal(result.methodProfile, 'sa-method@1')
    assert.match(result.gaps.join('\n'), /方法配置非法/)
    assert.equal(result.error.file, 'live.json')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('spec-v1 probe reads the integration branch ref and invalidates on ref or input changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spec-v1-git-'))
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args],
      { cwd: root, stdio: 'pipe' }).toString()
    git('init', '-b', 'develop')
    await writeTree(root, {
      'docs/specs/use-cases/one.md': specMarkdown({ specId: 'SPEC-001', ownership: 'alpha', scenarioPrefix: 'AC-001' }),
      'docs/specs/registry.json': registry(
        { spec_id: 'SPEC-001', path: 'docs/specs/use-cases/one.md', version: '1', status: 'Draft', ownership: 'alpha' },
      ),
    })
    git('add', '.')
    git('commit', '-m', 'first')
    const repo = { repo: root, baseBranch: 'develop', specs: { kind: 'spec-v1' } }
    const first = await probeSpecRepo(repo)
    assert.equal(first.level, 'complete')
    assert.equal(first.acCount, 5)
    // Working-tree edits are invisible to a git-ref probe until committed.
    await writeFile(join(root, 'docs/specs/use-cases/one.md'),
      specMarkdown({ specId: 'SPEC-001', ownership: 'alpha', scenarioPrefix: 'AC-001', omitSection: 10 }))
    const cached = await probeSpecRepo(repo)
    assert.equal(cached.digest, first.digest)
    assert.equal(cached.level, 'complete')
    git('add', '.')
    git('commit', '-m', 'second')
    const moved = await probeSpecRepo(repo)
    assert.notEqual(moved.digest, first.digest)
    assert.equal(moved.level, 'draft')
    assert.match(moved.gaps.join('\n'), /缺少必备章节：10/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('validateSpecV1Tree exposes the shared checker for a disk tree', async () => {
  const root = await validRepo()
  try {
    const outcome = await validateSpecV1Tree({ root })
    assert.equal(outcome.level, 'complete')
    assert.equal(outcome.acs.length, 10)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('ac-table probe keeps its exact legacy shape when kind is omitted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spec-ac-'))
  try {
    await writeTree(root, {
      'docs/specs/use-cases/one.md': [
        '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
        '| --- | --- | --- | --- | --- | --- |',
        '| AC-ORD-001 | 标题 | 场景 | 动作 | 预期 | 单测 |',
        '| AC-ORD-002 | 标题 | 场景 | 动作 | 预期 | 契约 |',
        '| AC-ORD-003 | 标题 | 场景 | 动作 | 预期 | UAT |',
        '| AC-ORD-004 | 标题 | 场景 | 动作 | 预期 | 人工 |',
        '| AC-ORD-005 | 标题 | 场景 | 动作 | 预期 | 单测 |',
      ].join('\n'),
    })
    const result = await probeSpecRepo({ repo: root, specs: { kind: 'ac-table' } })
    assert.deepEqual(Object.keys(result).sort(), ['acCount', 'acs', 'digest', 'error', 'files', 'gaps', 'level', 'specsPath', 'uses'].sort())
    assert.equal(result.level, 'complete')
    assert.equal(result.acCount, 5)
  } finally { await rm(root, { recursive: true, force: true }) }
})
