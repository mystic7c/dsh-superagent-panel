import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadClient } from '../../scripts/client-exports.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const stubReact = { Component: class {}, Fragment: {}, createContext: () => ({}), createElement: () => null,
  useCallback: () => {}, useContext: () => undefined, useEffect: () => {}, useLayoutEffect: () => {},
  useMemo: () => ({}), useRef: () => ({}), useState: () => [] }
const { DICTS, codedText, translate } = loadClient({ DICTS: 'i18n.js', codedText: 'i18n.js', translate: 'i18n.js' },
  { react: stubReact })

const placeholders = text => [...String(text).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(match => match[1]).sort()

test('routes.* twins cover every index.js route program error and match the bilingual dictionary', async () => {
  const source = await readFile(join(root, 'index.js'), 'utf8')
  const sourceCodes = new Set([...source.matchAll(/'routes\.[a-z0-9-]+'/g)].map(match => match[0].slice(1, -1)))
  const dictCodes = new Set(Object.keys(DICTS.zh)
    .filter(key => key.startsWith('reason.routes.')).map(key => key.slice('reason.'.length)))
  assert.equal(sourceCodes.size, 58, 'index.js must declare 58 route codes')
  assert.deepEqual([...sourceCodes].sort(), [...dictCodes].sort(), 'index.js codes and dictionary keys must match')
  assert.equal(dictCodes.size, 58, 'dictionary must declare 58 route codes')
  for (const code of dictCodes) {
    const key = `reason.${code}`
    assert.ok(key in DICTS.en, `missing English entry for ${key}`)
    assert.ok(key in DICTS.zh, `missing Chinese entry for ${key}`)
  }

  // Every `routeI18n('routes.…', { … })` call site declares the same value keys its zh/en templates interpolate,
  // so an English render can never leave a placeholder or drop a dynamic value.
  const expectedValues = new Map()
  for (const match of source.matchAll(/routeI18n\(([^)]*)\)/g)) {
    const arg = match[1]
    const codes = [...arg.matchAll(/'(routes\.[a-z0-9-]+)'/g)].map(code => code[1])
    if (!codes.length) continue
    const valuesMatch = arg.match(/\{([^}]*)\}/)
    const keys = valuesMatch
      ? valuesMatch[1].split(',').map(part => part.trim()).filter(Boolean).map(part => part.split(':')[0].trim()).sort()
      : []
    for (const code of codes) expectedValues.set(code, keys)
  }
  for (const code of dictCodes) {
    const key = `reason.${code}`
    const values = expectedValues.get(code) ?? []
    assert.deepEqual(placeholders(DICTS.zh[key]), values, `${code} zh placeholders must match Host values`)
    assert.deepEqual(placeholders(DICTS.en[key]), values, `${code} en placeholders must match Host values`)
  }
})

test('routes.* twins render in English, keep Chinese verbatim, and fall back for unknown codes', () => {
  const tEn = (key, values) => translate('en', key, values)
  tEn.lang = 'en'
  const tZh = (key, values) => translate('zh', key, values)
  tZh.lang = 'zh'
  // Three representative classes from AC-I18N-ROUTE-ERRORS-02: executor preflight, request validation, unknown entity.
  assert.equal(codedText(tEn, '执行器未启用：请在「设置 → 执行器」里打开后再试；只做检查可以用干跑。',
    { code: 'routes.executor-disabled' }),
  'Executor is disabled: enable it in Settings → Executor and try again; dry runs are still available for checks.')
  assert.equal(codedText(tEn, '请求体不是 JSON', { code: 'routes.body-not-json' }), 'Request body is not JSON')
  assert.equal(codedText(tEn, '未知待办：inb_1', { code: 'routes.inbox-unknown', values: { id: 'inb_1' } }),
    'Unknown inbox item: inb_1')
  assert.equal(codedText(tEn, '无法读取 Octo 群列表：octo down',
    { code: 'routes.octo-groups-read-failed', values: { detail: 'octo down' } }),
  'Failed to read the Octo group list: octo down')
  assert.equal(codedText(tEn, '保存 decision token 失败：eval.decision.tokenFile 未配置',
    { code: 'routes.eval-token-save-failed-missing-file' }),
  'Failed to save the decision token: eval.decision.tokenFile is not configured')
  // Chinese keeps the Host sentence verbatim.
  assert.equal(codedText(tZh, '未知待办：inb_1', { code: 'routes.inbox-unknown', values: { id: 'inb_1' } }), '未知待办：inb_1')
  assert.equal(codedText(tZh, '请求体过大', { code: 'routes.body-too-large' }), '请求体过大')
  // Unknown codes fall back to the Host's own sentence instead of blanking the error.
  assert.equal(codedText(tEn, '未来的路由错误原文', { code: 'routes.future-code' }), '未来的路由错误原文')
  assert.equal(codedText(tEn, '未来的路由错误原文', undefined), '未来的路由错误原文')
})
