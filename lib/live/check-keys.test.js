import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extractHostI18nCodes,
  checkReasonCoverage,
  findDuplicateDictionaryKeys,
  checkClientKeyCoverage,
  runChecks,
} from '../../scripts/check-keys.mjs'

const codesOf = entries => entries.filter(entry => entry.code).map(entry => entry.code)

test('extractHostI18nCodes collects twin codes from fields, helpers, ternaries, arrays and future families', () => {
  const entries = extractHostI18nCodes([{
    file: 'lib/live/demo.js',
    text: `
const configKey = 'executor.enabled'
const action = 'workflow.confirm'
const fileName = 'goals.json'
// code: 'workflow.commented-out'
const comparison = kind === 'workflow.ignored' ? 1 : 2
const bare = { code: 'publish-failed' }
const numberCode = { code: null }
const twin = {
  reasonI18n: { code: 'workflow.confirm-failed' },
  detailI18n: wait ? { code: 'workflow.deploy-wait-missing' } : { code: 'workflow.deploy-identity-missing' },
  summaryI18n: { code: 'billing.future-prefix', values: { count } },
}
const list = [
  { reasonI18n: { code: 'goals.list-a' } },
  { reasonI18n: { code: 'goals.list-b' } },
]
const routed = routeI18n('routes.not-found', { id })
const routedPair = routeI18n(flag ? 'routes.a' : 'routes.b')
if (bad) throw goalError(400, 'bad', { code: 'goals.bad-input', values: { key } })
`,
  }])
  assert.deepEqual(new Set(codesOf(entries)), new Set([
    'workflow.confirm-failed',
    'workflow.deploy-wait-missing',
    'workflow.deploy-identity-missing',
    'billing.future-prefix',
    'goals.list-a',
    'goals.list-b',
    'routes.not-found',
    'routes.a',
    'routes.b',
    'goals.bad-input',
  ]))
  const summary = entries.find(entry => entry.code === 'billing.future-prefix')
  assert.deepEqual(summary.valuesKeys, ['count'])
  assert.deepEqual(entries.find(entry => entry.code === 'routes.not-found').valuesKeys, ['id'])
  assert.deepEqual(entries.find(entry => entry.code === 'routes.b').valuesKeys, [])
  assert.deepEqual(entries.find(entry => entry.code === 'goals.bad-input').valuesKeys, ['key'])
  assert.equal(entries.some(entry => entry.file === 'lib/live/demo.js' && entry.line === 5), false, 'comments are ignored')
})

test('extractHostI18nCodes records dynamic concatenation and dynamic values as boundaries, not coverage', () => {
  const entries = extractHostI18nCodes([{
    file: 'lib/live/dynamic.js',
    text: `
const dynamicTwin = { reasonI18n: { code: \`workflow.\${kind}\` } }
const dynamicValues = { reasonI18n: { code: 'workflow.dynamic-values', values: valueMap } }
const spreadValues = { reasonI18n: { code: 'workflow.spread-values', values: { ...base } } }
const routeValues = routeI18n('routes.dynamic-values', valueMap)
`,
  }])
  const staticEntries = entries.filter(entry => entry.code)
  assert.ok(staticEntries.some(entry => entry.code === 'workflow.dynamic-values' && entry.boundary === 'dynamic-values'))
  assert.ok(staticEntries.some(entry => entry.code === 'workflow.spread-values' && entry.boundary === 'dynamic-values'))
  assert.ok(staticEntries.some(entry => entry.code === 'routes.dynamic-values' && entry.boundary === 'dynamic-values'))
  assert.equal(staticEntries.some(entry => entry.code.includes('${')), false)
  assert.ok(entries.some(entry => entry.boundary === 'dynamic-code'), 'template concatenation is a boundary entry')
})

test('checkReasonCoverage passes a valid bilingual fixture and skips dynamic values', () => {
  const hostEntries = [
    { code: 'workflow.ok', file: 'lib/live/a.js', line: 1, kind: 'code-property', valuesKeys: ['name'] },
    { code: 'workflow.dynamic', file: 'lib/live/a.js', line: 2, kind: 'code-property', boundary: 'dynamic-values' },
  ]
  const dictionaries = {
    zh: { 'reason.workflow.ok': '完成 {name}', 'reason.workflow.dynamic': '动态' },
    en: { 'reason.workflow.ok': 'Done {name}', 'reason.workflow.dynamic': 'Dynamic' },
  }
  const result = checkReasonCoverage(hostEntries, dictionaries)
  assert.equal(result.failures.length, 0)
  assert.equal(result.codes.size, 2)
  assert.deepEqual(Object.fromEntries(result.families), { workflow: 2 })
})

test('checkReasonCoverage fails missing zh/en entries and reports the code and language', () => {
  const hostEntries = [
    { code: 'status.missing-zh', file: 'lib/live/a.js', line: 1, kind: 'code-property', valuesKeys: [] },
    { code: 'status.missing-en', file: 'lib/live/a.js', line: 2, kind: 'code-property', valuesKeys: [] },
    { code: 'status.missing-both', file: 'lib/live/b.js', line: 3, kind: 'code-property', valuesKeys: [] },
  ]
  const dictionaries = {
    zh: { 'reason.status.missing-en': '缺英文' },
    en: { 'reason.status.missing-zh': 'Missing zh' },
  }
  const result = checkReasonCoverage(hostEntries, dictionaries)
  const byCode = Object.fromEntries(result.missing.map(item => [item.code, item]))
  assert.deepEqual(byCode['status.missing-zh'].missing, ['zh'])
  assert.deepEqual(byCode['status.missing-en'].missing, ['en'])
  assert.deepEqual(byCode['status.missing-both'].missing, ['zh', 'en'])
  assert.deepEqual(byCode['status.missing-both'].files, ['lib/live/b.js'])
  assert.ok(result.failures.some(item => item.type === 'missing' && item.code === 'status.missing-zh'))
})

test('checkReasonCoverage fails placeholder drift and static values mismatches with the code', () => {
  const hostEntries = [
    { code: 'workflow.placeholders', file: 'lib/live/a.js', line: 1, kind: 'code-property', valuesKeys: ['name'] },
    { code: 'workflow.values', file: 'lib/live/a.js', line: 2, kind: 'code-property', valuesKeys: ['name', 'extra'] },
  ]
  const dictionaries = {
    zh: { 'reason.workflow.placeholders': '你好 {name}', 'reason.workflow.values': '值 {name}' },
    en: { 'reason.workflow.placeholders': 'Hello {other}', 'reason.workflow.values': 'Value {name}' },
  }
  const result = checkReasonCoverage(hostEntries, dictionaries)
  assert.equal(result.placeholderDrift.length, 1)
  assert.equal(result.placeholderDrift[0].code, 'workflow.placeholders')
  assert.equal(result.placeholderDrift[0].zh, 'name')
  assert.equal(result.placeholderDrift[0].en, 'other')
  assert.equal(result.valuesMismatch.length, 1)
  assert.equal(result.valuesMismatch[0].code, 'workflow.values')
  assert.deepEqual(result.valuesMismatch[0].values, ['extra', 'name'])
  assert.ok(result.failures.some(item => item.type === 'values' && item.code === 'workflow.values'))
})

test('findDuplicateDictionaryKeys reports duplicate top-level and nested reason keys', () => {
  const duplicates = findDuplicateDictionaryKeys(`export const TEXT = {
  dup: ['一', 'One'],
  dup: ['二', 'Two'],
  reason: {
    ok: ['好', 'Ok'],
    ok: ['好2', 'Ok2'],
    nested: { x: ['x', 'x'], x: ['y', 'y'] },
  },
}`)
  const keys = new Set(duplicates.map(item => item.key))
  assert.ok(keys.has('dup'))
  assert.ok(keys.has('reason.ok'))
  assert.ok(keys.has('reason.nested.x'))
  assert.ok(duplicates.every(item => item.line > 0 && item.firstLine > 0))
})

test('checkClientKeyCoverage keeps the existing literal, PAGE_TEXT, dynamic family and phase checks', () => {
  const result = checkClientKeyCoverage({
    fragments: [{
      name: 'page.js',
      text: [
        "t('shared.key')",
        "t('missing.key')",
        "t(`ghost.${value}`)",
        'Object.assign(PAGE_TEXT, {',
        "  'page.only': ['页面', 'Page'],",
        "  'page.only': ['页面', 'Page'],",
        '})',
      ].join('\n'),
    }],
    dictionaries: {
      zh: { 'shared.key': '共享', 'only.zh': '仅中文' },
      en: { 'shared.key': 'Shared' },
    },
    pageText: { 'page.only': ['页面', 'Page'], broken: ['只有一条'] },
    goalsSource: "const PHASE_LABELS = {\n  'a': 'A',\n}",
    cockpitSource: "const PHASES = ['b']",
  })
  assert.deepEqual(result.missing, [['missing.key', 'page.js']])
  assert.equal(result.duplicateKeys.length, 1)
  assert.equal(result.duplicateKeys[0][0], 'page.only')
  assert.equal(result.unknownFamilies.length, 1)
  assert.equal(result.unknownFamilies[0][0], 'ghost.')
  assert.deepEqual(result.malformed, ['broken'])
  assert.deepEqual(result.onlyZh, ['only.zh'])
  assert.ok(result.phaseProblems.some(line => line.startsWith('phases differ')))
  assert.ok(result.phaseProblems.some(line => line.startsWith('missing label for a')))
})

test('runChecks passes a legal in-memory fixture and aggregates failure categories', () => {
  const pass = runChecks({
    dictionaries: {
      zh: { 'reason.workflow.ok': '工作流 {name}', 'shared.key': '共享' },
      en: { 'reason.workflow.ok': 'Workflow {name}', 'shared.key': 'Shared' },
    },
    pageText: { 'page.only': ['页面', 'Page'] },
    fragments: [{ name: 'page.js', text: "t('shared.key')\nt('page.only')" }],
    hostSources: [{
      file: 'lib/live/demo.js',
      text: "export const twin = { reasonI18n: { code: 'workflow.ok', values: { name: 'x' } } }",
    }],
    i18nSource: "export const TEXT = { reason: { workflow: { ok: ['工作流 {name}', 'Workflow {name}'] } } }",
    goalsSource: '',
    cockpitSource: '',
  })
  assert.equal(pass.failuresCount, 0)
  assert.equal(pass.stats.literalKeys, 2)
  assert.equal(pass.stats.sharedKeys, 2)
  assert.equal(pass.stats.pageLocalKeys, 1)
  assert.equal(pass.stats.hostCodes, 1)
  assert.deepEqual(pass.stats.hostFamilies, { workflow: 1 })

  const fail = runChecks({
    dictionaries: {
      zh: { 'reason.workflow.missing-en': '缺英文', 'reason.workflow.placeholder': '你好 {name}', 'reason.workflow.values': '值 {name}' },
      en: { 'reason.workflow.placeholder': 'Hello {other}', 'reason.workflow.values': 'Value {name}' },
    },
    pageText: { 'page.only': ['页面', 'Page'] },
    fragments: [{ name: 'page.js', text: "t('literal.missing')" }],
    hostSources: [{
      file: 'lib/live/demo.js',
      text: `
const a = { reasonI18n: { code: 'workflow.missing-en' } }
const b = { reasonI18n: { code: 'workflow.placeholder', values: { name: 'x' } } }
const c = { reasonI18n: { code: 'workflow.values', values: { name: 'x', extra: 'y' } } }
const d = { reasonI18n: { code: 'workflow.absent' } }
`,
    }],
    i18nSource: `export const TEXT = {
  reason: {
    'workflow.missing-en': ['缺英文', 'Missing en'],
    'workflow.missing-en': ['缺英文', 'Missing en'],
  },
}`,
    goalsSource: '',
    cockpitSource: '',
  })
  assert.deepEqual(fail.failures.missing, [['literal.missing', 'page.js']])
  assert.deepEqual(fail.failures.missingHostCodes.map(item => item.code).sort(), ['workflow.absent', 'workflow.missing-en'])
  assert.equal(fail.failures.placeholderDrift[0].code, 'workflow.placeholder')
  assert.equal(fail.failures.valuesMismatch[0].code, 'workflow.values')
  assert.ok(fail.failures.duplicateDictionaryKeys.some(item => item.key === 'reason.workflow.missing-en'))
  assert.ok(fail.failures.onlyZh.includes('reason.workflow.missing-en'))
  assert.equal(fail.failuresCount, 1 + 2 + 1 + 1 + 1 + 1)
})
