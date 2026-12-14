// Verifies that every literal translation key used by the client fragments exists in the dictionaries.
// Dynamic keys (`t(\`tab.${page}\`)`) are skipped; the check is a safety net, not a proof of coverage.
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'client', 'src')

import { loadClient } from './client-exports.mjs'

// The client modules are ESM now, so they are loaded through the same bundling path as the shipped artifact.
const stubReact = { Component: class {}, Fragment: {}, createContext: () => ({}), createElement: () => null,
  useCallback: () => {}, useContext: () => undefined, useEffect: () => {}, useLayoutEffect: () => {},
  useMemo: () => ({}), useRef: () => ({}), useState: () => [] }
const { DICTS, PAGE_TEXT } = loadClient({ DICTS: 'i18n.js', PAGE_TEXT: 'localtext.js' }, { react: stubReact })
const order = readdirSync(src).filter(name => name.endsWith('.js')).sort()
const fragments = order.filter(name => !['i18n.js', 'localtext.js', 'react.js', 'index.js'].includes(name))
const used = new Map()
const definitions = new Map()
const duplicateKeys = []
for (const name of fragments) {
  const text = readFileSync(join(src, name), 'utf8')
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
const localKeys = new Set(Object.keys(PAGE_TEXT))
const missing = []
for (const [key, files] of used) {
  // `valueLabel(t, group, key)` contributes bare group names; a group is valid when any `${group}.` key exists.
  const isGroup = Object.keys(DICTS.zh).some(name => name.startsWith(`${key}.`))
  if (!(key in DICTS.zh) && !(key in DICTS.en) && !localKeys.has(key) && !isGroup) missing.push([key, [...files].join(', ')])
}
// Dynamic keys (`t(\`ck.phase.${phase}\`)`) never appear as literals, so a renamed family would render the raw key in
// the UI and nothing here would notice. The least we can check: the family name itself exists.
const families = new Map()
for (const name of fragments) {
  const text = readFileSync(join(src, name), 'utf8')
  for (const match of text.matchAll(/`([a-zA-Z][\w.-]*\.)\$\{/g)) {
    if (!families.has(match[1])) families.set(match[1], new Set())
    families.get(match[1]).add(name)
  }
}
const unknownFamilies = [...families].filter(([prefix]) =>
  !Object.keys(DICTS.zh).some(key => key.startsWith(prefix))
  && !Object.keys(DICTS.en).some(key => key.startsWith(prefix))
  && ![...localKeys ?? []].some(key => key.startsWith(prefix)))
if (unknownFamilies.length) {
  console.error(`Dynamic key families with no entries (${unknownFamilies.length}):`)
  for (const [prefix, files] of unknownFamilies.sort()) console.error(`  ${prefix}${'*'}  ← ${[...files].join(', ')}`)
}
// One enum, three copies of the same list: the engine's phases (`PHASE_LABELS`), the cockpit's lane order (`PHASES`)
// and the per-phase label keys. Add a phase on one side and the others go stale silently — the lane just never lights up,
// or the label renders as a raw id.
const phaseSource = readFileSync(join(root, 'lib/live/goals.js'), 'utf8')
const labelBlock = phaseSource.match(/const PHASE_LABELS = \{([\s\S]*?)\n\}/)
const enginePhases = labelBlock
  ? [...labelBlock[1].matchAll(/(?:'([a-z-]+)'|([a-z-]+)):/g)].map(match => match[1] ?? match[2])
  : []
const cockpitSource = readFileSync(join(src, 'cockpit.js'), 'utf8')
const laneList = cockpitSource.match(/const PHASES = \[([^\]]*)\]/)
const clientPhases = laneList ? [...laneList[1].matchAll(/'([a-z-]+)'/g)].map(match => match[1]) : []
const phaseProblems = []
if (enginePhases.length && enginePhases.join() !== clientPhases.join()) {
  phaseProblems.push(`phases differ: engine [${enginePhases.join(', ')}] vs cockpit [${clientPhases.join(', ')}]`)
}
for (const phase of new Set([...enginePhases, ...clientPhases])) {
  const key = `ck.phase.${phase}`
  // Phase labels are page-local (`ck.phase.*` in cockpit's PAGE_TEXT block); the shared dictionary is the other home.
  const inShared = (key in DICTS.zh) && (key in DICTS.en)
  const inPage = (key in PAGE_TEXT) || definitions.has(key)
  if (!inShared && !inPage) phaseProblems.push(`missing label for ${phase} (${key})`)
}
if (phaseProblems.length) {
  console.error(`Phase list drift (${phaseProblems.length}):`)
  for (const line of phaseProblems) console.error(`  ${line}`)
}
// Host-side coded twins (`reasonI18n`/`summaryI18n`/`textI18n`/`errorI18n`) are rendered through `reason.<code>`:
// every literal code emitted by the live host modules must exist in both shared dictionaries.
const hostCodes = new Map()
for (const name of ['workflow-run.js', 'executor.js', 'engine.js', 'ci.js', 'goals.js',
  'backend-capability.js', 'backend-smoke.js']) {
  const text = readFileSync(join(root, 'lib', 'live', name), 'utf8')
  for (const match of text.matchAll(/(?:code:\s*'((?:workflow|executor|engine|ci|goals|status)\.[a-z0-9-]+)'|\bcode:\s*[^\n?]*\?\s*'((?:workflow|executor|engine|ci|goals|status)\.[a-z0-9-]+)'\s*:\s*'((?:workflow|executor|engine|ci|goals|status)\.[a-z0-9-]+)')/g)) {
    for (const code of [match[1], match[2], match[3]].filter(Boolean)) {
      if (!hostCodes.has(code)) hostCodes.set(code, new Set())
      hostCodes.get(code).add(name)
    }
  }
}
// Route-level program errors in `index.js` carry a `routes.*` twin emitted via `routeI18n(...)`; scan every literal
// so a new code cannot ship without both dictionary entries.
const indexSource = readFileSync(join(root, 'index.js'), 'utf8')
for (const match of indexSource.matchAll(/'((?:routes)\.[a-z0-9-]+)'/g)) {
  if (!hostCodes.has(match[1])) hostCodes.set(match[1], new Set())
  hostCodes.get(match[1]).add('index.js')
}
const missingHostCodes = []
for (const [code, files] of hostCodes) {
  const key = `reason.${code}`
  if (!(key in DICTS.zh) || !(key in DICTS.en)) missingHostCodes.push([key, [...files].join(', ')])
}
// A status.* pair whose two languages use different placeholders would leave `{name}` unfilled in one language.
const placeholderDrift = []
const placeholders = text => [...String(text).matchAll(/\{([a-zA-Z][\w]*)\}/g)].map(match => match[1]).sort().join(',')
for (const code of hostCodes.keys()) {
  if (!code.startsWith('status.')) continue
  const key = `reason.${code}`
  if (key in DICTS.zh && key in DICTS.en && placeholders(DICTS.zh[key]) !== placeholders(DICTS.en[key])) {
    placeholderDrift.push(`${key}: zh {${placeholders(DICTS.zh[key])}} vs en {${placeholders(DICTS.en[key])}}`)
  }
}
// PAGE_TEXT pairs must be bilingual arrays.
const malformed = Object.entries(PAGE_TEXT).filter(([, pair]) => !Array.isArray(pair) || pair.length !== 2).map(([key]) => key)
// Both dictionaries must have the same keys.
const onlyZh = Object.keys(DICTS.zh).filter(key => !(key in DICTS.en))
const onlyEn = Object.keys(DICTS.en).filter(key => !(key in DICTS.zh))

if (missing.length) {
  console.error(`Missing keys (${missing.length}):`)
  for (const [key, files] of missing.sort()) console.error(`  ${key}  ← ${files}`)
}
if (duplicateKeys.length) {
  console.error(`Duplicate PAGE_TEXT keys (${duplicateKeys.length}):`)
  for (const [key, where] of duplicateKeys.sort()) console.error(`  ${key}  ← ${where}`)
}
if (malformed.length) console.error('Malformed PAGE_TEXT pairs:', malformed.join(', '))
if (onlyZh.length) console.error('Keys only in zh:', onlyZh.join(', '))
if (onlyEn.length) console.error('Keys only in en:', onlyEn.join(', '))
if (missingHostCodes.length) {
  console.error(`Missing Host reason codes (${missingHostCodes.length}):`)
  for (const [key, files] of missingHostCodes.sort()) console.error(`  ${key}  ← ${files}`)
}
if (placeholderDrift.length) {
  console.error(`Status placeholder mismatch (${placeholderDrift.length}):`)
  for (const line of placeholderDrift.sort()) console.error(`  ${line}`)
}
const failures = missing.length + duplicateKeys.length + malformed.length + onlyZh.length + onlyEn.length
  + unknownFamilies.length + phaseProblems.length + missingHostCodes.length + placeholderDrift.length
console.log(`${failures ? 'FAIL' : 'OK'}: ${used.size} literal keys used, ${Object.keys(DICTS.zh).length} shared keys, ${localKeys.size} page-local keys, ${hostCodes.size} Host reason codes`)
process.exit(failures ? 1 : 0)
