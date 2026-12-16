import test from 'node:test'
import assert from 'node:assert/strict'
import {
  METHOD,
  METHOD_PROFILE,
  METHOD_PROTOCOL,
  validateMethodConfig,
} from '../method/index.js'
import { parseAcTable, parseSpecDoc } from './specs.js'

const table = (rows, header = '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |') => [
  header,
  '| --- | --- | --- | --- | --- | --- |',
  ...rows,
].join('\n')

const row = (id, evidence, title = '标题') => `| ${id} | ${title} | 场景 | 动作 | 预期 | ${evidence} |`

const META = [
  '---',
  'spec_id: SPEC-001',
  'version: 1',
  'status: Draft',
  'ownership: own',
  'risk: M',
  'supersedes: [SPEC-000]',
  'related: []',
  '---',
]

const SECTION_TITLES = [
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

const BODIES = [
  '目标正文',
  'UXD 正文',
  'DDD 正文',
  '落位正文',
  '数据正文',
  'API 正文',
  table([row('UI-IMPACT-H01', '单测'), row('UI-IMPACT-E01', '契约'), row('UI-IMPACT-INV-001', '契约')]),
  '验证正文',
  '未决正文',
  '变更正文',
]

function makeSpec({ meta = META, sections = null } = {}) {
  const defs = sections ?? SECTION_TITLES.map((heading, index) => ({ heading, body: BODIES[index] }))
  const lines = [...meta]
  for (const def of defs) {
    lines.push('', def.heading, '')
    lines.push(...String(def.body ?? '').split('\n'))
  }
  return lines.join('\n')
}

function sectionsWith(patch) {
  return SECTION_TITLES.map((heading, index) => ({
    heading: patch[index]?.heading ?? heading,
    body: patch[index]?.body ?? BODIES[index],
  }))
}

function lineOf(doc, needle, occurrence = 1) {
  let seen = 0
  const lines = String(doc).split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].includes(needle)) {
      seen += 1
      if (seen === occurrence) return index + 1
    }
  }
  throw new Error(`lineOf: not found: ${needle}`)
}

test('AC-METHOD-PACK-01: protocol/profile constants and frozen METHOD defaults', () => {
  assert.equal(METHOD_PROTOCOL, 'sa-method/1')
  assert.equal(METHOD_PROFILE, 'sa-method@1')
  assert.deepEqual(METHOD.protocol, 'sa-method/1')
  assert.deepEqual(METHOD.profile, 'sa-method@1')
  assert.deepEqual(METHOD.specs, { kind: 'spec-v1', dir: 'docs/specs', registry: 'docs/specs/registry.json' })
  assert.deepEqual(METHOD.scenarios, {
    idPattern: '^AC-[A-Z0-9]+(?:-[A-Z0-9]+)*-\\d+$|^[A-Z0-9]+(?:-[A-Z0-9]+)*-(?:H|E|INV)-\\d+$',
    requireKinds: ['H', 'E', 'INV'],
    evidenceTypes: ['单测', '契约', 'UAT', '人工'],
    testGlobs: [],
  })
  assert.deepEqual(METHOD.review, { dimensions: ['architecture', 'contract', 'ux', 'data-effects'] })
  assert.deepEqual(METHOD.risk, {
    highGlobs: ['**/migrations/**', '**/live-json.js', '**/goal-access.js', '**/workflow-store.js', '**/verification.js'],
    mediumGlobs: ['client/src/**', 'lib/live/**'],
  })
  assert.deepEqual(METHOD.checks, {
    spec: 'builtin:spec',
    trace: 'builtin:trace',
    architecture: 'builtin:architecture',
    docs: 'builtin:docs',
  })
  assert.deepEqual(METHOD.autonomy, { allowHighRisk: false, allowUatAutoVerify: false })
  assert.equal(Object.isFrozen(METHOD), true)
  assert.equal(Object.isFrozen(METHOD.scenarios), true)
  assert.equal(Object.isFrozen(METHOD.scenarios.requireKinds), true)
  assert.equal(Object.isFrozen(METHOD.risk.highGlobs), true)
  assert.throws(() => { METHOD.scenarios.requireKinds.push('X') }, TypeError)
})

test('AC-METHOD-PACK-01: config validation defaults, merges and rejects unknown protocol/profile fail-closed', () => {
  assert.deepEqual(validateMethodConfig(), { ok: true, method: METHOD })
  assert.deepEqual(validateMethodConfig(null), { ok: true, method: METHOD })
  assert.deepEqual(validateMethodConfig({}), { ok: true, method: METHOD })
  assert.equal(validateMethodConfig({}).method, METHOD)

  const config = {
    protocol: 'sa-method/1',
    profile: 'sa-method@1',
    scenarios: { requireKinds: ['H', 'E'] },
    review: { dimensions: ['contract'] },
    autonomy: { allowHighRisk: true },
    custom: { note: 'kept' },
  }
  const ok = validateMethodConfig(config)
  assert.equal(ok.ok, true)
  assert.equal(ok.method.scenarios.requireKinds[0], 'H')
  assert.deepEqual(ok.method.scenarios.requireKinds, ['H', 'E'])
  assert.deepEqual(ok.method.scenarios.evidenceTypes, METHOD.scenarios.evidenceTypes)
  assert.deepEqual(ok.method.review.dimensions, ['contract'])
  assert.equal(ok.method.autonomy.allowHighRisk, true)
  assert.equal(ok.method.autonomy.allowUatAutoVerify, false)
  assert.deepEqual(ok.method.custom, { note: 'kept' })
  assert.equal(config.scenarios.requireKinds[0], 'H')
  ok.method.scenarios.requireKinds.push('X')
  assert.deepEqual(METHOD.scenarios.requireKinds, ['H', 'E', 'INV'])
  assert.deepEqual(config.scenarios.requireKinds, ['H', 'E'])

  const unknownProtocol = validateMethodConfig({ protocol: 'sa-method/2', profile: 'sa-method@1' })
  assert.equal(unknownProtocol.ok, false)
  assert.equal(unknownProtocol.errors.length, 1)
  assert.deepEqual(
    { field: unknownProtocol.errors[0].field, value: unknownProtocol.errors[0].value },
    { field: 'protocol', value: 'sa-method/2' },
  )

  const unknownProfile = validateMethodConfig({ profile: 'sa-method@2' })
  assert.equal(unknownProfile.ok, false)
  assert.deepEqual(
    { field: unknownProfile.errors[0].field, value: unknownProfile.errors[0].value },
    { field: 'profile', value: 'sa-method@2' },
  )

  const both = validateMethodConfig({ protocol: 'bad', profile: 'worse' })
  assert.equal(both.ok, false)
  assert.deepEqual(both.errors.map(error => [error.field, error.value]), [['protocol', 'bad'], ['profile', 'worse']])

  const arrayConfig = validateMethodConfig([])
  assert.equal(arrayConfig.ok, false)
  assert.equal(arrayConfig.errors[0].field, 'config')
})

test('AC-METHOD-PACK-02: parses a valid SPEC document with frontmatter, ten sections and AC table', () => {
  const doc = makeSpec()
  const result = parseSpecDoc(doc)
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  assert.equal(result.meta.spec_id, 'SPEC-001')
  assert.equal(result.meta.version, '1')
  assert.equal(result.meta.status, 'Draft')
  assert.equal(result.meta.ownership, 'own')
  assert.equal(result.meta.risk, 'M')
  assert.deepEqual(result.meta.supersedes, ['SPEC-000'])
  assert.deepEqual(result.meta.related, [])
  assert.deepEqual(Object.keys(result.sections), [
    'goals', 'uxd', 'ddd', 'placement', 'data', 'api', 'scenarios', 'verification', 'openIssues', 'changelog',
  ])
  assert.deepEqual(result.sections.goals, {
    id: 'goals',
    number: 1,
    title: '用户目标与不包含项',
    line: lineOf(doc, '## 1. 用户目标与不包含项'),
  })
  assert.deepEqual(result.sections.scenarios, {
    id: 'scenarios',
    number: 7,
    title: '验收场景（TDD 输入）',
    line: lineOf(doc, '## 7. 验收场景（TDD 输入）'),
  })
  assert.equal(result.acs.length, 3)
  assert.equal(result.acs[0].id, 'UI-IMPACT-H01')
  assert.equal(result.acs[0].evidence, '单测')
  assert.equal(result.acs[1].id, 'UI-IMPACT-E01')
  assert.equal(result.acs[1].evidence, '契约')
  assert.equal(result.acs[2].id, 'UI-IMPACT-INV-001')
  assert.equal(result.acs[2].evidence, '契约')
  assert.deepEqual(result.uses, [])
})

test('AC-METHOD-PACK-02: frontmatter supports quoted scalars, comments and arrays, and rejects malformed YAML with line numbers', () => {
  const meta = [
    '---',
    'spec_id: "SPEC-002" # trailing comment',
    "version: '1.0'",
    'status: Ready',
    'ownership: own',
    'risk: H',
    'supersedes: [SPEC-001, "SPEC-000"]',
    'related: []',
    'note: plain value # comment',
    '---',
  ]
  const parsed = parseSpecDoc(makeSpec({ meta }))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.meta.spec_id, 'SPEC-002')
  assert.equal(parsed.meta.version, '1.0')
  assert.deepEqual(parsed.meta.supersedes, ['SPEC-001', 'SPEC-000'])
  assert.equal(parsed.meta.note, 'plain value')

  const missingFrontmatter = parseSpecDoc(makeSpec({ meta: ['', 'spec_id: SPEC-001'] }))
  assert.equal(missingFrontmatter.ok, false)
  assert.equal(missingFrontmatter.error.line, 1)
  assert.match(missingFrontmatter.error.message, /缺少 YAML frontmatter/)

  const unclosed = parseSpecDoc(makeSpec({ meta: ['---', 'spec_id: SPEC-001'] }))
  assert.equal(unclosed.ok, false)
  assert.equal(unclosed.error.line, 1)
  assert.match(unclosed.error.message, /frontmatter 未闭合/)

  const missingFieldMeta = META.filter(line => !line.startsWith('risk:'))
  const missingField = parseSpecDoc(makeSpec({ meta: missingFieldMeta }))
  assert.equal(missingField.ok, false)
  assert.deepEqual(missingField.error, { line: 1, message: 'frontmatter 缺少必填字段：risk' })

  const emptyFieldMeta = META.map(line => (line.startsWith('version:') ? 'version: ""' : line))
  const emptyField = parseSpecDoc(makeSpec({ meta: emptyFieldMeta }))
  assert.equal(emptyField.ok, false)
  assert.deepEqual(emptyField.error, { line: 1, message: 'frontmatter 缺少必填字段：version' })

  const badStatusMeta = META.map(line => (line.startsWith('status:') ? 'status: Active' : line))
  const badStatus = parseSpecDoc(makeSpec({ meta: badStatusMeta }))
  assert.equal(badStatus.ok, false)
  assert.equal(badStatus.error.line, 4)
  assert.match(badStatus.error.message, /status 非法：Active/)

  const badRiskMeta = META.map(line => (line.startsWith('risk:') ? 'risk: XL' : line))
  const badRisk = parseSpecDoc(makeSpec({ meta: badRiskMeta }))
  assert.equal(badRisk.ok, false)
  assert.equal(badRisk.error.line, 6)
  assert.match(badRisk.error.message, /risk 非法：XL/)

  const brokenLineMeta = [...META.slice(0, 6), 'not a pair', ...META.slice(6)]
  const brokenLineDoc = makeSpec({ meta: brokenLineMeta })
  const brokenLine = parseSpecDoc(brokenLineDoc)
  assert.equal(brokenLine.ok, false)
  assert.equal(brokenLine.error.line, lineOf(brokenLineDoc, 'not a pair'))
  assert.match(brokenLine.error.message, /格式不合法/)

  const duplicateKeyMeta = [...META.slice(0, 6), 'risk: L', ...META.slice(6)]
  const duplicateKeyDoc = makeSpec({ meta: duplicateKeyMeta })
  const duplicateKey = parseSpecDoc(duplicateKeyDoc)
  assert.equal(duplicateKey.ok, false)
  assert.equal(duplicateKey.error.line, lineOf(duplicateKeyDoc, 'risk: L'))
  assert.match(duplicateKey.error.message, /字段重复：risk/)

  const optionalTypeMeta = META.map(line => (line.startsWith('related:') ? 'related: SPEC-001' : line))
  const optionalType = parseSpecDoc(makeSpec({ meta: optionalTypeMeta }))
  assert.equal(optionalType.ok, false)
  assert.equal(optionalType.error.line, 8)
  assert.match(optionalType.error.message, /字段 related 必须是数组/)

  const requiredTypeMeta = META.map(line => (line.startsWith('spec_id:') ? 'spec_id: [SPEC-001]' : line))
  const requiredType = parseSpecDoc(makeSpec({ meta: requiredTypeMeta }))
  assert.equal(requiredType.ok, false)
  assert.equal(requiredType.error.line, 2)
  assert.match(requiredType.error.message, /字段 spec_id 必须是字符串/)

  const blockScalarMeta = META.map(line => (line.startsWith('ownership:') ? 'ownership: >' : line))
  const blockScalar = parseSpecDoc(makeSpec({ meta: blockScalarMeta }))
  assert.equal(blockScalar.ok, false)
  assert.equal(blockScalar.error.line, 5)
  assert.match(blockScalar.error.message, /不支持的值语法/)

  const unclosedArrayMeta = META.map(line => (line.startsWith('supersedes:') ? 'supersedes: [SPEC-000' : line))
  const unclosedArray = parseSpecDoc(makeSpec({ meta: unclosedArrayMeta }))
  assert.equal(unclosedArray.ok, false)
  assert.equal(unclosedArray.error.line, 7)
  assert.match(unclosedArray.error.message, /数组未闭合/)

  const unclosedQuoteMeta = META.map(line => (line.startsWith('spec_id:') ? 'spec_id: "SPEC-001' : line))
  const unclosedQuote = parseSpecDoc(makeSpec({ meta: unclosedQuoteMeta }))
  assert.equal(unclosedQuote.ok, false)
  assert.equal(unclosedQuote.error.line, 2)
  assert.match(unclosedQuote.error.message, /引号未闭合/)
})

test('AC-METHOD-PACK-02: mandatory sections accept aliases, tolerate order/extras, and report missing/duplicate/empty sections', () => {
  const aliases = [
    '## 1. 目标',
    '## 2. UXD',
    '## 3. 领域契约',
    '## 4. 落位',
    '## 5. 数据',
    '## 6. API',
    '## 7. 验收场景',
    '## 8. 验证',
    '## 9. 未决项',
    '## 10. 变更日志',
  ]
  const aliasDoc = makeSpec({
    sections: aliases.map((heading, index) => ({ heading, body: BODIES[index] })),
  })
  const aliasResult = parseSpecDoc(aliasDoc)
  assert.equal(aliasResult.ok, true, aliasResult.ok ? '' : aliasResult.error.message)
  assert.equal(aliasResult.sections.goals.title, '目标')
  assert.equal(aliasResult.sections.scenarios.title, '验收场景')

  const customDoc = makeSpec({
    sections: sectionsWith({ 0: { heading: '## 1. 我的目标（自定义）' } }),
  })
  const customResult = parseSpecDoc(customDoc, { sectionAliases: { goals: ['我的目标（自定义）'] } })
  assert.equal(customResult.ok, true, customResult.ok ? '' : customResult.error.message)

  const reordered = [...SECTION_TITLES.keys()].reverse().map(index => ({ heading: SECTION_TITLES[index], body: BODIES[index] }))
  reordered.push({ heading: '## 附录', body: '额外说明' })
  const reorderedResult = parseSpecDoc(makeSpec({ sections: reordered }))
  assert.equal(reorderedResult.ok, true, reorderedResult.ok ? '' : reorderedResult.error.message)
  assert.equal(reorderedResult.acs.length, 3)

  const substringDoc = makeSpec({
    sections: sectionsWith({ 0: { heading: '## 1. 用户目标与不包含项及更多' } }),
  })
  const substringResult = parseSpecDoc(substringDoc)
  assert.equal(substringResult.ok, false)
  assert.equal(substringResult.error.line, 1)
  assert.match(substringResult.error.message, /缺少必备章节：1\. 用户目标与不包含项/)

  const wrongLevelDoc = makeSpec({
    sections: sectionsWith({ 6: { heading: '### 7. 验收场景（TDD 输入）', body: BODIES[6] } }),
  })
  const wrongLevel = parseSpecDoc(wrongLevelDoc)
  assert.equal(wrongLevel.ok, false)
  assert.match(wrongLevel.error.message, /缺少必备章节：7\. 验收场景/)

  const missing = makeSpec({
    sections: SECTION_TITLES.map((heading, index) => ({ heading, body: BODIES[index] })).filter((_, index) => index !== 8),
  })
  const missingResult = parseSpecDoc(missing)
  assert.equal(missingResult.ok, false)
  assert.deepEqual(missingResult.error, { line: 1, message: '缺少必备章节：9. 未决项与影响' })

  const duplicateDoc = makeSpec({
    sections: [...SECTION_TITLES.map((heading, index) => ({ heading, body: BODIES[index] })), {
      heading: '## 1. 用户目标与不包含项',
      body: '重复的章节',
    }],
  })
  const duplicate = parseSpecDoc(duplicateDoc)
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.error.line, lineOf(duplicateDoc, '## 1. 用户目标与不包含项', 2))
  assert.match(duplicate.error.message, /必备章节重复：1\. 用户目标与不包含项/)

  const emptyDoc = makeSpec({ sections: sectionsWith({ 8: { body: '   ' } }) })
  const empty = parseSpecDoc(emptyDoc)
  assert.equal(empty.ok, false)
  assert.equal(empty.error.line, lineOf(emptyDoc, '## 9. 未决项与影响'))
  assert.match(empty.error.message, /章节 9\. 未决项与影响 内容为空/)

  const fencedDoc = makeSpec({
    sections: sectionsWith({
      1: { body: ['```markdown', '## 1. 用户目标与不包含项', '## 7. 验收场景（TDD 输入）', '```', 'UXD 正文'].join('\n') },
    }),
  })
  const fenced = parseSpecDoc(fencedDoc)
  assert.equal(fenced.ok, true, fenced.ok ? '' : fenced.error.message)
  assert.equal(fenced.acs.length, 3)
})

test('AC-METHOD-PACK-02: scenario table errors reuse parseAcTable messages with absolute document line numbers', () => {
  const duplicateDoc = makeSpec({
    sections: sectionsWith({
      6: { body: table([row('UI-IMPACT-H01', '单测'), row('UI-IMPACT-H01', '契约')]) },
    }),
  })
  const duplicate = parseSpecDoc(duplicateDoc)
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.error.line, lineOf(duplicateDoc, 'UI-IMPACT-H01', 2))
  assert.equal(duplicate.error.message, 'AC 编号重复：UI-IMPACT-H01')

  const badEvidenceDoc = makeSpec({
    sections: sectionsWith({ 6: { body: table([row('UI-IMPACT-E01', '截图')]) } }),
  })
  const badEvidence = parseSpecDoc(badEvidenceDoc)
  assert.equal(badEvidence.ok, false)
  const badEvidenceLine = lineOf(badEvidenceDoc, row('UI-IMPACT-E01', '截图'))
  assert.equal(badEvidence.error.line, badEvidenceLine)
  assert.equal(badEvidence.error.message, `第 ${badEvidenceLine} 行证据类型不认识`)

  const badColumnDoc = makeSpec({
    sections: sectionsWith({ 6: { body: table(['| UI-IMPACT-H01 | 标题 | 场景 | 动作 | 预期 |']) } }),
  })
  const badColumn = parseSpecDoc(badColumnDoc)
  assert.equal(badColumn.ok, false)
  const badColumnLine = lineOf(badColumnDoc, '| UI-IMPACT-H01 | 标题 | 场景 | 动作 | 预期 |')
  assert.equal(badColumn.error.line, badColumnLine)
  assert.equal(
    badColumn.error.message,
    `第 ${badColumnLine} 行不是 6 列（实际 5 列）：编号｜标题｜场景｜动作｜预期｜证据类型`,
  )

  const noTableDoc = makeSpec({ sections: sectionsWith({ 6: { body: '这里没有表' } }) })
  const noTable = parseSpecDoc(noTableDoc)
  assert.equal(noTable.ok, false)
  assert.equal(noTable.error.line, lineOf(noTableDoc, '## 7. 验收场景（TDD 输入）'))
  assert.match(noTable.error.message, /表头不是六列/)

  const customIdDoc = makeSpec({
    sections: sectionsWith({ 6: { body: table([row('REQ-001', '单测')]) } }),
  })
  const defaultIds = parseSpecDoc(customIdDoc)
  assert.equal(defaultIds.ok, false)
  const customIds = parseSpecDoc(customIdDoc, { idPattern: '^REQ-\\d+$' })
  assert.equal(customIds.ok, true, customIds.ok ? '' : customIds.error.message)
  assert.equal(customIds.acs[0].id, 'REQ-001')

  const legacyAcDoc = makeSpec({
    sections: sectionsWith({ 6: { body: table([row('AC-ORD-001', '人工')]) } }),
  })
  const legacyAc = parseSpecDoc(legacyAcDoc)
  assert.equal(legacyAc.ok, true, legacyAc.ok ? '' : legacyAc.error.message)
  assert.equal(legacyAc.acs[0].id, 'AC-ORD-001')
})

test('AC-METHOD-PACK-02: malformed inputs and invalid idPattern never throw', () => {
  const doc = makeSpec()
  const scenariosLine = lineOf(doc, '## 7. 验收场景（TDD 输入）')

  const badRegex = parseSpecDoc(doc, { idPattern: '(' })
  assert.equal(badRegex.ok, false)
  assert.equal(badRegex.error.line, scenariosLine)
  assert.match(badRegex.error.message, /idPattern 不是合法的正则/)

  const wrongPatternType = parseSpecDoc(doc, { idPattern: 123 })
  assert.equal(wrongPatternType.ok, false)
  assert.equal(wrongPatternType.error.line, scenariosLine)
  assert.match(wrongPatternType.error.message, /idPattern 必须是字符串或正则/)

  const nullDoc = parseSpecDoc(null)
  assert.equal(nullDoc.ok, false)
  assert.equal(nullDoc.error.line, 1)

  const numberDoc = parseSpecDoc(123)
  assert.equal(numberDoc.ok, false)
  assert.equal(numberDoc.error.line, 1)

  const throwingOptions = {}
  Object.defineProperty(throwingOptions, 'sectionAliases', {
    get() { throw new Error('boom') },
  })
  const outerCatch = parseSpecDoc(doc, throwingOptions)
  assert.equal(outerCatch.ok, false)
  assert.deepEqual(outerCatch.error, { line: 1, message: 'boom' })
})

test('AC-METHOD-PACK-03: parseAcTable keeps its legacy default id rule unchanged', () => {
  const legacyDefault = parseAcTable(table([row('UI-IMPACT-H01', '单测')]))
  assert.equal(legacyDefault.ok, false)
  assert.equal(legacyDefault.error.line, 1)
  assert.equal(legacyDefault.error.message, 'AC 表里没有数据行')

  const legacyAc = parseAcTable(table([row('AC-ORD-001', '单测')]))
  assert.equal(legacyAc.ok, true)
  assert.equal(legacyAc.acs[0].id, 'AC-ORD-001')

  const customPattern = parseAcTable(table([row('UI-IMPACT-H01', '单测')]), {
    idPattern: '^[A-Z0-9]+(?:-[A-Z0-9]+)*-(?:H|E)\\d+$',
  })
  assert.equal(customPattern.ok, true)
  assert.equal(customPattern.acs[0].id, 'UI-IMPACT-H01')

  assert.equal(new RegExp(METHOD.scenarios.idPattern).test('UI-IMPACT-H01'), false)
  assert.equal(new RegExp(METHOD.scenarios.idPattern).test('AC-ORD-001'), true)
})
