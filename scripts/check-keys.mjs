// Verifies translation key coverage for the client fragments and the Host's program-coded i18n twins.
//
// Client side: every literal translation key used by the client fragments exists in the dictionaries; PAGE_TEXT
// duplicates, dynamic key families and the phase list are checked too. Dynamic keys (`t(\`tab.${page}\`)`) are skipped;
// the check is a safety net, not a proof of coverage.
//
// Host side: every stable dotted program code emitted by a Host twin (`lib/live/*.js` excluding tests, plus `index.js`)
// must have a bilingual `reason.<code>` entry in `client/src/i18n.js` with matching `{placeholder}` sets, and any
// statically readable `values: { … }` keys must match those placeholders. Codes are collected from object-literal
// `code:` fields (including ternaries, arrays and helper returns) and direct `routeI18n('family.*')` /
// `filterReasonI18n('family.*')` arguments; arbitrary dotted strings such as config keys, action names, filenames,
// comments, comparisons and bare error codes are not code emissions. Template concatenation or non-literal `values`
// expressions are reported as static-scan boundaries instead of being treated as covered.
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = join(root, 'client', 'src')
const repoRoot = root

import { loadClient } from './client-exports.mjs'

const stubReact = { Component: class {}, Fragment: {}, createContext: () => ({}), createElement: () => null,
  useCallback: () => {}, useContext: () => undefined, useEffect: () => {}, useLayoutEffect: () => {},
  useMemo: () => ({}), useRef: () => ({}), useState: () => [] }

// A stable program code is a dotted family id (`status.filter.high-risk`), never a bare error code or a filename.
const DOTTED_CODE = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/
// Helpers that receive the stable code directly as their first argument (other helpers carry a `{ code }` object).
const CODE_ARG_HELPERS = new Set(['routeI18n', 'filterReasonI18n'])
// TWIN_FIELDS are the object fields whose value is `{ code, values? }`; kept as documentation of the context rule.
const TWIN_FIELD = /(?:^i18n$|I18n$)/

function loadClientExports() {
  return loadClient({ DICTS: 'i18n.js', PAGE_TEXT: 'localtext.js' }, { react: stubReact })
}

function propertyName(node) {
  if (!node) return undefined
  if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) return node.text
  return undefined
}

function calleeName(node) {
  if (ts.isIdentifier(node)) return node.text
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) return node.name.text
  return undefined
}

/** Collect static string branches of a code expression; a non-static branch is reported separately. */
function staticCodeStrings(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { values: [node.text], dynamic: false }
  if (ts.isParenthesizedExpression(node)) return staticCodeStrings(node.expression)
  if (ts.isAsExpression(node) || ts.isNonNullExpression(node)) return staticCodeStrings(node.expression)
  if (ts.isConditionalExpression(node)) {
    const whenTrue = staticCodeStrings(node.whenTrue)
    const whenFalse = staticCodeStrings(node.whenFalse)
    return { values: [...whenTrue.values, ...whenFalse.values], dynamic: whenTrue.dynamic || whenFalse.dynamic }
  }
  return { values: [], dynamic: true }
}

/** Read the keys of a static `values: { … }` object; spreads/computed keys make it a dynamic boundary. */
function staticValuesKeys(node) {
  if (!node) return { keys: [], dynamic: false }
  if (!ts.isObjectLiteralExpression(node)) return { keys: [], dynamic: true }
  const keys = []
  let dynamic = false
  for (const prop of node.properties) {
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) || ts.isMethodDeclaration(prop)
      || ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
      const name = propertyName(prop.name)
      if (name === undefined) dynamic = true
      else keys.push(name)
    } else {
      // SpreadAssignment or anything else whose keys cannot be enumerated statically.
      dynamic = true
    }
  }
  keys.sort()
  return { keys, dynamic }
}

function findProperty(objectLiteral, name) {
  if (!objectLiteral || !ts.isObjectLiteralExpression(objectLiteral)) return undefined
  return objectLiteral.properties.find(prop => ts.isPropertyAssignment(prop) && propertyName(prop.name) === name)
}

/** True when an object literal carrying `code:` sits in a Host twin position (a `*I18n` field, helper arg, …). */
function isTwinContext(objectLiteral) {
  if (!objectLiteral || !ts.isObjectLiteralExpression(objectLiteral)) return false
  let current = objectLiteral
  let parent = current.parent
  while (parent && (ts.isParenthesizedExpression(parent) || ts.isConditionalExpression(parent)
    || ts.isBinaryExpression(parent) || ts.isAsExpression(parent))) {
    current = parent
    parent = parent.parent
  }
  if (parent && ts.isPropertyAssignment(parent)) {
    const name = propertyName(parent.name) ?? ''
    if (TWIN_FIELD.test(name)) return true
  }
  if (parent && ts.isCallExpression(parent)) {
    const name = calleeName(parent.expression)
    // `goalError(status, message, i18n)` and workflow-run's `failure(failureClass, reason, reasonI18n, extra)` carry
    // the twin as their third argument.
    if ((name === 'goalError' || name === 'failure') && parent.arguments[2] === current) return true
  }
  return false
}

/**
 * Extract stable Host i18n codes from source texts.
 * @param {{ file: string, text: string }[]} sources
 * @returns {Array<{ code?: string, file: string, line: number, kind: string, valuesKeys?: string[],
 *   dynamicValues?: boolean, boundary?: string }>}
 */
export function extractHostI18nCodes(sources = []) {
  const entries = []
  for (const source of sources) {
    const file = source.file
    const text = source.text ?? ''
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    const lineOf = node => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1

    const push = (kind, codeNode, line, context) => {
      const parsed = staticCodeStrings(codeNode)
      for (const code of parsed.values) {
        if (!DOTTED_CODE.test(code)) continue
        const entry = { code, file, line, kind, valuesKeys: context.valuesKeys }
        if (context.dynamicValues) {
          entry.dynamicValues = true
          entry.boundary = 'dynamic-values'
        }
        entries.push(entry)
      }
      if (parsed.dynamic && context.recordBoundary && context.twinContext) {
        entries.push({ file, line, kind, boundary: 'dynamic-code' })
      }
    }

    const visit = node => {
      if (ts.isPropertyAssignment(node) && propertyName(node.name) === 'code'
        && ts.isObjectLiteralExpression(node.parent)) {
        const objectLiteral = node.parent
        const valuesProp = findProperty(objectLiteral, 'values')
        const values = valuesProp ? staticValuesKeys(valuesProp.initializer) : { keys: [], dynamic: false }
        push('code-property', node.initializer, lineOf(node), {
          valuesKeys: values.dynamic ? undefined : values.keys,
          dynamicValues: values.dynamic,
          recordBoundary: true,
          twinContext: isTwinContext(objectLiteral),
        })
      }
      if (ts.isCallExpression(node)) {
        const name = calleeName(node.expression)
        if (name && CODE_ARG_HELPERS.has(name) && node.arguments.length > 0) {
          const valuesArg = name === 'routeI18n' ? node.arguments[1] : undefined
          const values = valuesArg ? staticValuesKeys(valuesArg) : { keys: [], dynamic: false }
          push('helper-arg', node.arguments[0], lineOf(node), {
            valuesKeys: values.dynamic ? undefined : values.keys,
            dynamicValues: values.dynamic,
            recordBoundary: true,
            twinContext: true,
          })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return entries
}

export function extractPlaceholders(text) {
  return [...new Set([...String(text ?? '').matchAll(/\{([a-zA-Z][\w]*)\}/g)].map(match => match[1]))].sort()
}

/**
 * Check Host twin codes against the zh/en shared dictionaries: both languages present, placeholder sets equal, and
 * statically readable Host `values` keys equal the dictionary placeholders.
 * @param {ReturnType<typeof extractHostI18nCodes>} hostEntries
 * @param {{ zh: Record<string, any>, en: Record<string, any> }} dictionaries
 */
export function checkReasonCoverage(hostEntries = [], dictionaries = { zh: {}, en: {} }) {
  const zh = dictionaries.zh ?? {}
  const en = dictionaries.en ?? {}
  const codes = new Map()
  for (const entry of hostEntries) {
    if (!entry?.code) continue
    if (!codes.has(entry.code)) codes.set(entry.code, new Set())
    if (entry.file) codes.get(entry.code).add(entry.file)
  }
  const families = new Map()
  for (const code of codes.keys()) {
    const family = code.split('.')[0]
    families.set(family, (families.get(family) ?? 0) + 1)
  }
  const missing = []
  const placeholderDrift = []
  for (const [code, files] of [...codes].sort(([left], [right]) => left.localeCompare(right))) {
    const key = `reason.${code}`
    const missingLanguages = []
    if (!(key in zh)) missingLanguages.push('zh')
    if (!(key in en)) missingLanguages.push('en')
    if (missingLanguages.length) {
      missing.push({ code, key, missing: missingLanguages, files: [...files].sort() })
      continue
    }
    const zhPlaceholders = extractPlaceholders(zh[key]).join(',')
    const enPlaceholders = extractPlaceholders(en[key]).join(',')
    if (zhPlaceholders !== enPlaceholders) {
      placeholderDrift.push({ code, key, zh: zhPlaceholders, en: enPlaceholders, files: [...files].sort() })
    }
  }
  const valuesMismatch = []
  const seenValuesMismatch = new Set()
  for (const entry of hostEntries) {
    if (!entry?.code || entry.boundary === 'dynamic-values' || entry.dynamicValues) continue
    if (!Array.isArray(entry.valuesKeys)) continue
    const key = `reason.${entry.code}`
    if (!(key in zh) || !(key in en)) continue
    const actual = [...entry.valuesKeys].sort()
    const zhPlaceholders = extractPlaceholders(zh[key])
    const enPlaceholders = extractPlaceholders(en[key])
    // A zh/en placeholder difference is already reported above; only report a values mismatch when the two
    // languages agree (otherwise the same code would fail twice for one placeholder drift).
    if (zhPlaceholders.join(',') !== enPlaceholders.join(',')) continue
    if (actual.join(',') === zhPlaceholders.join(',')) continue
    const fingerprint = `${entry.code}|${entry.file}|${entry.line}|${actual.join(',')}|${zhPlaceholders.join(',')}`
    if (seenValuesMismatch.has(fingerprint)) continue
    seenValuesMismatch.add(fingerprint)
    valuesMismatch.push({
      code: entry.code, key, file: entry.file, line: entry.line,
      values: actual, zh: zhPlaceholders.join(','), en: enPlaceholders.join(','),
    })
  }
  const failures = [
    ...missing.map(item => ({ type: 'missing', code: item.code, key: item.key, message: item })),
    ...placeholderDrift.map(item => ({ type: 'placeholder', code: item.code, key: item.key, message: item })),
    ...valuesMismatch.map(item => ({ type: 'values', code: item.code, key: item.key, message: item })),
  ]
  return { codes, families, missing, placeholderDrift, valuesMismatch, failures }
}

/**
 * Find duplicate keys in the source `TEXT` object literals of `client/src/i18n.js`, including nested groups such as
 * `reason`. A duplicated key silently drops the first definition once `DICTS` is flattened, so it must fail here.
 * @param {string} sourceText
 * @returns {Array<{ key: string, line: number, firstLine: number, scope: string }>}
 */
export function findDuplicateDictionaryKeys(sourceText) {
  const sf = ts.createSourceFile('i18n.js', String(sourceText ?? ''), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  let textObject
  const findText = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'TEXT'
      && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
      textObject = node.initializer
      return
    }
    if (textObject) return
    ts.forEachChild(node, findText)
  }
  findText(sf)
  if (!textObject) return []
  const lineOf = node => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
  const duplicates = []
  const globalLeafKeys = new Map()
  const visitObject = (objectLiteral, scope) => {
    const local = new Map()
    for (const prop of objectLiteral.properties) {
      if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue
      const name = propertyName(prop.name)
      if (name === undefined) continue
      const key = `${scope}${name}`
      const line = lineOf(prop)
      if (local.has(name)) {
        duplicates.push({ key, line, firstLine: local.get(name), scope: scope || '(root)' })
      } else {
        local.set(name, line)
      }
      if (ts.isPropertyAssignment(prop) && ts.isObjectLiteralExpression(prop.initializer)) {
        visitObject(prop.initializer, `${key}.`)
      } else {
        // A group leaf flattening to the same dotted key as another definition is a duplicate dictionary key too.
        if (globalLeafKeys.has(key)) {
          const firstLine = globalLeafKeys.get(key)
          if (!duplicates.some(item => item.key === key && item.line === line && item.firstLine === firstLine)) {
            duplicates.push({ key, line, firstLine, scope: scope || '(root)' })
          }
        } else {
          globalLeafKeys.set(key, line)
        }
      }
    }
  }
  visitObject(textObject, '')
  return duplicates
}

/**
 * Existing client-side key checks, preserved as a pure function over fragment texts.
 * @param {{ fragments: Array<{ name: string, text: string }>, dictionaries: { zh: Record<string, any>, en: Record<string, any> },
 *   pageText: Record<string, any>, goalsSource?: string, cockpitSource?: string }} input
 */
export function checkClientKeyCoverage({ fragments = [], dictionaries = { zh: {}, en: {} }, pageText = {},
  goalsSource = '', cockpitSource = '' } = {}) {
  const used = new Map()
  const definitions = new Map()
  const duplicateKeys = []
  for (const { name, text } of fragments) {
    const patterns = [/\bt\(\s*'([^']+)'/g, /\bpt\(\s*t\s*,\s*'([^']+)'/g, /\bvalueLabel\(\s*t\s*,\s*'([^']+)'/g]
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        if (!used.has(match[1])) used.set(match[1], new Set())
        used.get(match[1]).add(name)
      }
    }
    // A conditional key (`pt(t, flag ? 'a' : 'b')`) is invisible to the direct-string patterns above; both branches are
    // real keys, so collect them as well (this is how a missing `repos.enable` pair slipped through before).
    const ternary = [/\bpt\(\s*t\s*,\s*[^?\n]*\?\s*'([^']+)'\s*:\s*'([^']+)'/g,
      /\bt\(\s*[^?\n]*\?\s*'([^']+)'\s*:\s*'([^']+)'/g]
    for (const pattern of ternary) {
      for (const match of text.matchAll(pattern)) {
        for (const key of [match[1], match[2]]) {
          if (!used.has(key)) used.set(key, new Set())
          used.get(key).add(name)
        }
      }
    }
    // PAGE_TEXT is one flat namespace assembled with Object.assign; a key defined twice silently drops the first
    // definition. Only scan inside the `Object.assign(PAGE_TEXT, { … })` blocks: other `'key': [` maps in the same
    // fragment (status shapes, provider labels) are deliberately separate namespaces.
    const local = new Set()
    let inBlock = false
    for (const line of text.split('\n')) {
      if (!inBlock && /^Object\.assign\(PAGE_TEXT,\s*\{\s*$/.test(line)) { inBlock = true; continue }
      if (inBlock && /^\}\)\s*$/.test(line)) { inBlock = false; continue }
      if (!inBlock) continue
      for (const match of line.matchAll(/^ {2}'([a-z][\w.-]*)':\s*\[/g)) {
        const key = match[1]
        if (local.has(key)) duplicateKeys.push([key, `${name} (defined twice)`])
        else if (definitions.has(key)) duplicateKeys.push([key, `${definitions.get(key)} + ${name}`])
        else { local.add(key); definitions.set(key, name) }
      }
    }
  }
  const localKeys = new Set(Object.keys(pageText ?? {}))
  const missing = []
  for (const [key, files] of used) {
    // `valueLabel(t, group, key)` contributes bare group names; a group is valid when any `${group}.` key exists.
    const isGroup = Object.keys(dictionaries.zh).some(name => name.startsWith(`${key}.`))
    if (!(key in dictionaries.zh) && !(key in dictionaries.en) && !localKeys.has(key) && !isGroup) {
      missing.push([key, [...files].join(', ')])
    }
  }
  // Dynamic keys (`t(\`ck.phase.${phase}\`)`) never appear as literals, so a renamed family would render the raw key in
  // the UI and nothing here would notice. The least we can check: the family name itself exists.
  const families = new Map()
  for (const { name, text } of fragments) {
    for (const match of text.matchAll(/`([a-zA-Z][\w.-]*\.)\$\{/g)) {
      if (!families.has(match[1])) families.set(match[1], new Set())
      families.get(match[1]).add(name)
    }
  }
  const unknownFamilies = [...families].filter(([prefix]) =>
    !Object.keys(dictionaries.zh).some(key => key.startsWith(prefix))
    && !Object.keys(dictionaries.en).some(key => key.startsWith(prefix))
    && ![...localKeys].some(key => key.startsWith(prefix)))
  // One enum, three copies of the same list: the engine's phases (`PHASE_LABELS`), the cockpit's lane order (`PHASES`)
  // and the per-phase label keys. Add a phase on one side and the others go stale silently — the lane just never lights
  // up, or the label renders as a raw id.
  const labelBlock = goalsSource.match(/const PHASE_LABELS = \{([\s\S]*?)\n\}/)
  const enginePhases = labelBlock
    ? [...labelBlock[1].matchAll(/(?:'([a-z-]+)'|([a-z-]+)):/g)].map(match => match[1] ?? match[2])
    : []
  const laneList = cockpitSource.match(/const PHASES = \[([^\]]*)\]/)
  const clientPhases = laneList ? [...laneList[1].matchAll(/'([a-z-]+)'/g)].map(match => match[1]) : []
  const phaseProblems = []
  if (enginePhases.length && enginePhases.join() !== clientPhases.join()) {
    phaseProblems.push(`phases differ: engine [${enginePhases.join(', ')}] vs cockpit [${clientPhases.join(', ')}]`)
  }
  for (const phase of new Set([...enginePhases, ...clientPhases])) {
    const key = `ck.phase.${phase}`
    // Phase labels are page-local (`ck.phase.*` in cockpit's PAGE_TEXT block); the shared dictionary is the other home.
    const inShared = (key in dictionaries.zh) && (key in dictionaries.en)
    const inPage = (key in pageText) || definitions.has(key)
    if (!inShared && !inPage) phaseProblems.push(`missing label for ${phase} (${key})`)
  }
  const malformed = Object.entries(pageText ?? {})
    .filter(([, pair]) => !Array.isArray(pair) || pair.length !== 2).map(([key]) => key)
  const onlyZh = Object.keys(dictionaries.zh).filter(key => !(key in dictionaries.en))
  const onlyEn = Object.keys(dictionaries.en).filter(key => !(key in dictionaries.zh))
  return {
    stats: {
      literalKeys: used.size,
      sharedKeys: Object.keys(dictionaries.zh).length,
      pageLocalKeys: localKeys.size,
    },
    missing,
    duplicateKeys,
    unknownFamilies,
    phaseProblems,
    malformed,
    onlyZh,
    onlyEn,
    definitions,
  }
}

function readClientFragments(src) {
  const order = readdirSync(src).filter(name => name.endsWith('.js')).sort()
  const names = order.filter(name => !['i18n.js', 'localtext.js', 'react.js', 'index.js'].includes(name))
  return names.map(name => ({ name, text: readFileSync(join(src, name), 'utf8') }))
}

function readHostSources(base) {
  const liveDir = join(base, 'lib', 'live')
  const names = readdirSync(liveDir).filter(name => name.endsWith('.js') && !name.endsWith('.test.js')).sort()
  return [
    { file: 'index.js', text: readFileSync(join(base, 'index.js'), 'utf8') },
    ...names.map(name => ({ file: `lib/live/${name}`, text: readFileSync(join(liveDir, name), 'utf8') })),
  ]
}

/**
 * Run all client and Host i18n checks. Options exist so fixture tests can inject in-memory sources/dictionaries
 * without touching the repo; the CLI calls it with no options.
 */
export function runChecks(options = {}) {
  const base = options.root ?? repoRoot
  const src = options.srcDir ?? join(base, 'client', 'src')
  let loadedClient
  const load = () => {
    if (!loadedClient) loadedClient = options.loadClient ? options.loadClient() : loadClientExports()
    return loadedClient
  }
  const dictionaries = options.dictionaries ?? load().DICTS
  const pageText = options.pageText ?? load().PAGE_TEXT
  const fragments = options.fragments ?? readClientFragments(src)
  const hostSources = options.hostSources ?? readHostSources(base)
  const i18nSource = options.i18nSource ?? readFileSync(join(src, 'i18n.js'), 'utf8')
  const goalsSource = options.goalsSource ?? readFileSync(join(base, 'lib', 'live', 'goals.js'), 'utf8')
  const cockpitSource = options.cockpitSource ?? readFileSync(join(src, 'cockpit.js'), 'utf8')

  const client = checkClientKeyCoverage({ fragments, dictionaries, pageText, goalsSource, cockpitSource })
  const hostEntries = extractHostI18nCodes(hostSources)
  const reason = checkReasonCoverage(hostEntries, dictionaries)
  const duplicateDictionaryKeys = findDuplicateDictionaryKeys(i18nSource)
  const hostBoundaries = {
    dynamicCode: hostEntries.filter(entry => entry.boundary === 'dynamic-code').length,
    dynamicValues: hostEntries.filter(entry => entry.boundary === 'dynamic-values').length,
  }
  const hostFamilies = Object.fromEntries([...reason.families].sort(([left], [right]) => left.localeCompare(right)))
  const failures = {
    missing: client.missing,
    duplicateKeys: client.duplicateKeys,
    malformed: client.malformed,
    onlyZh: client.onlyZh,
    onlyEn: client.onlyEn,
    unknownFamilies: client.unknownFamilies,
    phaseProblems: client.phaseProblems,
    missingHostCodes: reason.missing,
    placeholderDrift: reason.placeholderDrift,
    valuesMismatch: reason.valuesMismatch,
    duplicateDictionaryKeys,
  }
  const failuresCount = failures.missing.length + failures.duplicateKeys.length + failures.malformed.length
    + failures.onlyZh.length + failures.onlyEn.length + failures.unknownFamilies.length
    + failures.phaseProblems.length + failures.missingHostCodes.length + failures.placeholderDrift.length
    + failures.valuesMismatch.length + failures.duplicateDictionaryKeys.length
  return {
    failures,
    failuresCount,
    stats: {
      literalKeys: client.stats.literalKeys,
      sharedKeys: client.stats.sharedKeys,
      pageLocalKeys: client.stats.pageLocalKeys,
      hostCodes: reason.codes.size,
      hostEntries: hostEntries.filter(entry => entry.code).length,
      hostFamilies,
      hostFamilyCount: reason.families.size,
      hostBoundaries,
    },
    hostEntries,
    hostCodes: reason.codes,
  }
}

function printFailures(result) {
  const { failures } = result
  if (failures.missing.length) {
    console.error(`Missing keys (${failures.missing.length}):`)
    for (const [key, files] of failures.missing.sort()) console.error(`  ${key}  ← ${files}`)
  }
  if (failures.duplicateKeys.length) {
    console.error(`Duplicate PAGE_TEXT keys (${failures.duplicateKeys.length}):`)
    for (const [key, where] of failures.duplicateKeys.sort()) console.error(`  ${key}  ← ${where}`)
  }
  if (failures.malformed.length) console.error('Malformed PAGE_TEXT pairs:', failures.malformed.join(', '))
  if (failures.onlyZh.length) console.error('Keys only in zh:', failures.onlyZh.join(', '))
  if (failures.onlyEn.length) console.error('Keys only in en:', failures.onlyEn.join(', '))
  if (failures.unknownFamilies.length) {
    console.error(`Dynamic key families with no entries (${failures.unknownFamilies.length}):`)
    for (const [prefix, files] of failures.unknownFamilies.sort()) console.error(`  ${prefix}${'*'}  ← ${[...files].join(', ')}`)
  }
  if (failures.phaseProblems.length) {
    console.error(`Phase list drift (${failures.phaseProblems.length}):`)
    for (const line of failures.phaseProblems) console.error(`  ${line}`)
  }
  if (failures.missingHostCodes.length) {
    console.error(`Missing Host reason codes (${failures.missingHostCodes.length}):`)
    for (const item of failures.missingHostCodes.sort((left, right) => left.key.localeCompare(right.key))) {
      console.error(`  ${item.key}  ← ${item.files.join(', ')} (missing ${item.missing.join(', ')})`)
    }
  }
  if (failures.placeholderDrift.length) {
    console.error(`Host placeholder mismatch (${failures.placeholderDrift.length}):`)
    for (const item of failures.placeholderDrift.sort((left, right) => left.key.localeCompare(right.key))) {
      console.error(`  ${item.key}: zh {${item.zh}} vs en {${item.en}}  ← ${item.files.join(', ')}`)
    }
  }
  if (failures.valuesMismatch.length) {
    console.error(`Host values mismatch (${failures.valuesMismatch.length}):`)
    for (const item of failures.valuesMismatch) {
      console.error(`  ${item.key}: Host values [${item.values.join(', ')}] vs zh {${item.zh}} en {${item.en}}  ← ${item.file}:${item.line}`)
    }
  }
  if (failures.duplicateDictionaryKeys.length) {
    console.error(`Duplicate dictionary keys (${failures.duplicateDictionaryKeys.length}):`)
    for (const item of failures.duplicateDictionaryKeys) {
      console.error(`  ${item.key}  ← client/src/i18n.js:${item.line} (first at line ${item.firstLine})`)
    }
  }
}

function main() {
  const result = runChecks()
  printFailures(result)
  const { stats } = result
  const families = Object.entries(stats.hostFamilies).map(([family, count]) => `${family} ${count}`).join(', ')
  console.log(`${result.failuresCount ? 'FAIL' : 'OK'}: ${stats.literalKeys} literal keys used, ${stats.sharedKeys} shared keys, ${stats.pageLocalKeys} page-local keys, ${stats.hostCodes} Host reason codes (${families})`)
  console.log(`Host code scan: ${stats.hostEntries} static twin code occurrences across ${stats.hostFamilyCount} families; static boundaries: ${stats.hostBoundaries.dynamicCode} dynamic code, ${stats.hostBoundaries.dynamicValues} dynamic values`)
  process.exit(result.failuresCount ? 1 : 0)
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (invokedDirectly) main()
