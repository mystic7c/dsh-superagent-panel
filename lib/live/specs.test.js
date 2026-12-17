import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EVIDENCE_TYPES, classifyEvidence, parseAcTable, probeSpecRepo, unifiedLineDiff } from './specs.js'
import { git } from './repo.js'

const table = (rows, header = '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |') => [
  header,
  '| --- | --- | --- | --- | --- | --- |',
  ...rows,
].join('\n')

const row = (id, evidence, title = '标题') => `| ${id} | ${title} | 场景 | 动作 | 预期 | ${evidence} |`

async function specRepo(files) {
  const root = await mkdtemp(join(tmpdir(), 'specs-'))
  const dir = join(root, 'docs/specs/use-cases')
  await mkdir(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content)
  return { root, repo: { id: 'web', repo: root } }
}

test('evidence types are the four contract values, matched as substrings', () => {
  assert.deepEqual(EVIDENCE_TYPES, ['单测', '契约', 'UAT', '人工'])
  assert.equal(classifyEvidence('单测，契约'), '单测')
  assert.equal(classifyEvidence(' uat '), 'UAT')
  assert.equal(classifyEvidence('截图'), null)
})

test('the six-column table parses, cells are cleaned and use cases collect their AC ids', () => {
  const markdown = [
    '## UC-ORD 下单',
    'AC-ORD-001 AC-ORD-002',
    '',
    table([row('AC-ORD-001', '单测', '**提交**订单'), row('AC-ORD-002', '`UAT`')]),
  ].join('\n')
  const outcome = parseAcTable(markdown)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.acs.length, 2)
  assert.equal(outcome.acs[0].title, '提交订单')
  assert.equal(outcome.acs[1].evidence, 'UAT')
  assert.deepEqual(outcome.uses, [{ uc: 'UC-ORD', title: '下单', acIds: ['AC-ORD-001', 'AC-ORD-002'] }])
})

test('English headers are tolerated', () => {
  const outcome = parseAcTable(table([row('AC-ORD-001', '单测')], '| ID | Title | Scenario | Action | Expected | Evidence |'))
  assert.equal(outcome.ok, true)
  assert.equal(outcome.acs[0].id, 'AC-ORD-001')
})

test('a row whose evidence type is unknown fails with its line number', () => {
  const outcome = parseAcTable(table([row('AC-ORD-001', '单测'), row('AC-ORD-002', '截图')]))
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.line, 4)
  assert.match(outcome.error.message, /第 4 行证据类型不认识/)
})

test('a row naming two evidence types is ambiguous and rejected', () => {
  const outcome = parseAcTable(table([row('AC-ORD-001', '单测/契约')]))
  assert.equal(outcome.ok, false)
  assert.match(outcome.error.message, /第 3 行证据类型不认识/)
})

test('duplicate AC ids and zero data rows are errors', () => {
  const duplicate = parseAcTable(table([row('AC-ORD-001', '单测'), row('AC-ORD-001', 'UAT')]))
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.error.message, /编号重复/)
  const empty = parseAcTable(table([]))
  assert.equal(empty.ok, false)
  assert.match(empty.error.message, /没有数据行/)
})

test('a table without the six columns reports the header error', () => {
  const outcome = parseAcTable('| 编号 | 标题 |\n| --- | --- |\n| AC-ORD-001 | 标题 |')
  assert.equal(outcome.ok, false)
  assert.match(outcome.error.message, /表头不是六列/)
})

test('a custom id pattern is honoured', () => {
  const outcome = parseAcTable(table([row('REQ-1', '单测')]), { idPattern: '^REQ-\\d+$' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.acs[0].id, 'REQ-1')
})

test('the default id rule accepts multi-segment AC ids', () => {
  const outcome = parseAcTable(table([
    row('AC-ORD-001', '单测'), row('AC-AGENT-DEL-001', '单测'), row('AC-AR-RCPT-002-001', '契约'),
  ]))
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.acs.map(ac => ac.id), ['AC-ORD-001', 'AC-AGENT-DEL-001', 'AC-AR-RCPT-002-001'])
})

test('a data row with too few columns names its actual column count', () => {
  const outcome = parseAcTable(table([
    row('AC-ORD-001', '单测'),
    '| AC-ORD-002 | 标题 | 场景 | 动作 | 预期 |',
  ]))
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.line, 4)
  assert.match(outcome.error.message, /不是 6 列（实际 5 列）/)
  assert.match(outcome.error.message, /证据类型/)
})

test('probe: no directory is level none with a gap, a broken table keeps its file and line', async () => {
  const missing = await specRepo({ 'README.md': '# nothing' })
  const none = await probeSpecRepo(missing.repo)
  assert.equal(none.level, 'none')
  assert.ok(none.gaps.includes('目录里没有 AC 表'))

  const broken = await specRepo({ 'ord.md': table([row('AC-ORD-001', '截图')]) })
  const outcome = await probeSpecRepo(broken.repo)
  assert.equal(outcome.level, 'draft')
  assert.equal(outcome.error.line, 3)
  assert.ok(outcome.error.file.endsWith('ord.md'))
  await rm(missing.root, { recursive: true, force: true })
  await rm(broken.root, { recursive: true, force: true })
})

test('probe: five ACs including a 人工 one is complete; fewer than five is a draft with a gap', async () => {
  const thin = await specRepo({ 'ord.md': table([row('AC-ORD-001', '单测'), row('AC-ORD-002', '人工')]) })
  const thinProbe = await probeSpecRepo(thin.repo)
  assert.equal(thinProbe.level, 'draft')
  assert.ok(thinProbe.gaps.includes('只有 2 条 AC（少于 5 条）'))

  const full = await specRepo({
    'ord.md': [
      '## UC-ORD',
      table([
        row('AC-ORD-001', '单测'), row('AC-ORD-002', '契约'), row('AC-ORD-003', 'UAT'),
        row('AC-ORD-004', '人工'), row('AC-ORD-005', '单测'),
      ]),
    ].join('\n'),
  })
  const probe = await probeSpecRepo(full.repo)
  assert.equal(probe.level, 'complete')
  assert.deepEqual(probe.gaps, [])
  assert.equal(probe.acCount, 5)
  assert.equal(probe.digest.length, 64)
  await rm(thin.root, { recursive: true, force: true })
  await rm(full.root, { recursive: true, force: true })
})

test('probe: specs null means parsing is disabled, never an fs throw', async () => {
  const outcome = await probeSpecRepo({ repo: '/does/not/exist', specs: null })
  assert.equal(outcome.level, 'none')
  assert.ok(outcome.gaps.includes('规格解析已关闭'))
})

test('probe reads the integration branch instead of a stale checkout on another branch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'specs-git-'))
  const dir = join(root, 'docs/specs/use-cases')
  await mkdir(dir, { recursive: true })
  try {
    await git(['init', '-q', '-b', 'dev'], root)
    await git(['config', 'user.email', 'test@example.com'], root)
    await git(['config', 'user.name', 'Test'], root)
    await writeFile(join(dir, 'orders.md'), table([
      row('AC-ORD-001', '单测'), row('AC-ORD-002', '契约'), row('AC-ORD-003', 'UAT'),
      row('AC-ORD-004', '人工'), row('AC-ORD-005', '单测'),
    ]))
    await git(['add', '-A'], root)
    await git(['commit', '-q', '-m', 'spec on integration branch'], root)
    await git(['update-ref', 'refs/remotes/origin/dev', 'HEAD'], root)
    // The developer's checkout moves to a feature branch whose file is broken (or missing) — the probe must still
    // judge the merged table on origin/dev.
    await git(['checkout', '-q', '-b', 'feature/tkt_old'], root)
    await writeFile(join(dir, 'orders.md'), '# not a table yet')
    const repo = { id: 'web', repo: root, baseBranch: 'dev', specs: { kind: 'ac-table', path: 'docs/specs/use-cases' } }
    const probe = await probeSpecRepo(repo)
    assert.equal(probe.level, 'complete')
    assert.equal(probe.acCount, 5)
    assert.equal(probe.error, null)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('M02/AC-005：冻结规格与当前文件的行级差异可审阅', () => {
  const diff = unifiedLineDiff('a\nb\nc', 'a\nB\nc\nd')
  assert.ok(diff.lines.includes('-b'))
  assert.ok(diff.lines.includes('+B'))
  assert.ok(diff.lines.includes('+d'))
  assert.equal(diff.removed, 1)
  assert.equal(diff.added, 2)
  assert.equal(diff.truncated, false)
  const large = unifiedLineDiff('x\n'.repeat(700), 'y\n'.repeat(700))
  assert.equal(large.truncated, true)
})

test('one UC per Markdown file excludes the template and planned IDs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'uc-file-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'docs/specs/use-cases')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, '_TEMPLATE.md'), 'not a use case')
  await writeFile(join(dir, 'UC-GL-001.md'), '# UC-GL-001 凭证\n\n## 验收\n'
    + table(['| AC-GL-001 | 标题 | 场景 | 动作 | 预期 | 单测 |']) + '\n\n## 计划\nAC-GL-002')
  const result = await probeSpecRepo({ repo: root })
  assert.equal(result.error, null)
  assert.deepEqual(result.uses, [{ uc: 'UC-GL-001', title: '凭证', acIds: ['AC-GL-001'] }])
})
