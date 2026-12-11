import test from 'node:test'
import assert from 'node:assert/strict'
import {
  bumpFor, compareVersions, insertReleaseSection, latestReleaseVersion, nextVersion,
  parseFragment, releaseDate, renderReleaseSection, sortFragments,
} from './release-lib.mjs'

const fragment = (type, title, body = '背景：为什么改\n修改点：改了什么\n验证：怎么验') =>
  `---\ntype: ${type}\ntitle: ${title}\n---\n\n${body}`

test('parseFragment reads frontmatter and body', () => {
  const parsed = parseFragment(fragment('feat', '新增发布流程'), 'feat.md')
  assert.equal(parsed.file, 'feat.md')
  assert.equal(parsed.type, 'feat')
  assert.equal(parsed.title, '新增发布流程')
  assert.equal(parsed.body, '背景：为什么改\n修改点：改了什么\n验证：怎么验')
})

test('parseFragment normalises CRLF and keeps a multi-line body', () => {
  const source = '---\r\ntype: fix\r\ntitle: 修复\r\n---\r\n\r\n第一行\r\n第二行\r\n'
  const parsed = parseFragment(source, 'fix.md')
  assert.equal(parsed.body, '第一行\n第二行')
})

test('parseFragment rejects malformed fragments with the file name', () => {
  assert.throws(() => parseFragment('没有 frontmatter', 'x.md'), /x\.md: 缺少 frontmatter/)
  assert.throws(() => parseFragment(fragment('feature', 't'), 'x.md'), /x\.md: type 必须是/)
  assert.throws(() => parseFragment('---\ntype: fix\n---\n正文', 'x.md'), /x\.md: 缺少 title/)
  assert.throws(() => parseFragment('---\ntype: fix\ntitle: t\n---\n\n ', 'x.md'), /x\.md: 正文为空/)
})

test('bumpFor takes the highest requested bump', () => {
  assert.equal(bumpFor(['fix']), 'patch')
  assert.equal(bumpFor(['docs', 'perf', 'fix']), 'patch')
  assert.equal(bumpFor(['fix', 'feat']), 'minor')
  assert.equal(bumpFor(['feat', 'breaking', 'fix']), 'major')
  assert.throws(() => bumpFor([]), /至少需要一个变更碎片/)
  assert.throws(() => bumpFor(['unknown']), /未知碎片类型/)
})

test('nextVersion bumps patch, minor and major', () => {
  assert.equal(nextVersion('1.5.340', 'patch'), '1.5.341')
  assert.equal(nextVersion('1.5.340', 'minor'), '1.6.0')
  assert.equal(nextVersion('1.5.340', 'major'), '2.0.0')
  assert.throws(() => nextVersion('1.5', 'patch'), /版本号必须是 x\.y\.z/)
})

test('compareVersions compares numeric segments, not strings', () => {
  assert.equal(compareVersions('1.5.340', '1.6.0') < 0, true)
  assert.equal(compareVersions('1.10.0', '1.9.9') > 0, true)
  assert.equal(compareVersions('1.5.340', '1.5.340'), 0)
})

test('sortFragments orders by type rank, then file name', () => {
  const sorted = sortFragments([
    { file: 'c.md', type: 'fix' },
    { file: 'b.md', type: 'feat' },
    { file: 'a.md', type: 'fix' },
    { file: 'd.md', type: 'breaking' },
  ])
  assert.deepEqual(sorted.map(item => item.file), ['d.md', 'b.md', 'a.md', 'c.md'])
})

test('renderReleaseSection writes one version header and every fragment', () => {
  const section = renderReleaseSection({
    version: '1.6.0',
    date: '2026-12-10',
    fragments: [
      { file: 'fix.md', type: 'fix', title: '修复 A', body: '修复正文' },
      { file: 'feat.md', type: 'feat', title: '新增 B', body: '新增正文' },
    ],
  })
  assert.equal(section, [
    '## [1.6.0] — 2026-12-10',
    '',
    '### 新增 B',
    '',
    '新增正文',
    '',
    '### 修复 A',
    '',
    '修复正文',
  ].join('\n'))
  assert.throws(() => renderReleaseSection({ version: '1.6.0', date: '2026/12/10', fragments: [] }), /发布日期必须是 YYYY-MM-DD/)
})

test('insertReleaseSection puts the new release above older ones and keeps the header', () => {
  const changelog = '# Changelog\n\n说明。\n\n## [1.5.340] — 2026-12-09\n\n### 旧版本\n\n旧正文\n'
  const section = '## [1.6.0] — 2026-12-10\n\n### 新版本\n\n新正文'
  assert.equal(insertReleaseSection(changelog, section), [
    '# Changelog',
    '',
    '说明。',
    '',
    '## [1.6.0] — 2026-12-10',
    '',
    '### 新版本',
    '',
    '新正文',
    '',
    '## [1.5.340] — 2026-12-09',
    '',
    '### 旧版本',
    '',
    '旧正文',
    '',
  ].join('\n'))
})

test('insertReleaseSection appends when the file has no release yet', () => {
  assert.equal(insertReleaseSection('# Changelog\n', '## [1.6.0] — 2026-12-10\n\n### 新\n\n正文'),
    '# Changelog\n\n## [1.6.0] — 2026-12-10\n\n### 新\n\n正文\n')
})

test('latestReleaseVersion reads the first release and ignores the history index', () => {
  assert.equal(latestReleaseVersion('# Changelog\n\n## [1.6.0] — 2026-12-10\n\n## [1.5.340] — 2026-12-09'), '1.6.0')
  assert.equal(latestReleaseVersion('# Changelog\n\n## 历史版本\n'), null)
})

test('releaseDate uses the local calendar day', () => {
  assert.equal(releaseDate(new Date(2026, 11, 9)), '2026-12-09')
  assert.equal(releaseDate(new Date(2026, 0, 2)), '2026-01-02')
})
