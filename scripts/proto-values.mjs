// Value-level parity, statically: the prototype's stylesheet is injected AFTER the panel's, so on equal specificity a
// prototype declaration wins — but a panel selector with HIGHER specificity still overrides it. Those are the places a
// "we copied the prototype CSS" claim is quietly false: the rule ships, and the panel's own value paints over it.
//
// This script lists them per property. It is not a pixel check (that needs a browser); it is the cheap half: which of
// the panel's own declarations out-rank the prototype on the same class.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const proto = readFileSync(join(root, 'client/src/prototype-css.js'), 'utf8')
const ours = readFileSync(join(root, 'client/src/style.js'), 'utf8')
const parity = readFileSync(join(root, 'scripts/proto-parity.mjs'), 'utf8')

// The alias table lives in the parity script, one source of truth for "which prototype class is which of ours".
const ALIASES = {}
for (const match of parity.matchAll(/'([a-z][a-z0-9-]*)':\s*'(sa-[a-z0-9-]+)'/g)) ALIASES[match[1]] = match[2]

const rulesOf = css => {
  const out = []
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].replace(/\/\*[\s\S]*?\*\//g, '').trim()
    if (!selector || /^@/.test(selector)) continue
    const body = {}
    for (const decl of match[2].split(';')) {
      const i = decl.indexOf(':')
      if (i > 0) body[decl.slice(0, i).trim()] = decl.slice(i + 1).trim()
    }
    for (const one of selector.split(',')) if (one.trim()) out.push({ selector: one.trim().replace(/\s+/g, ' '), body })
  }
  return out
}

// Specificity as (ids, classes+attrs+pseudos, elements) — enough to compare "who wins", not to be a CSS engine.
const specificityOf = selector => {
  const noStrings = selector.replace(/\[[^\]]*\]/g, '[]')
  const ids = (noStrings.match(/#[\w-]+/g) ?? []).length
  const classes = (noStrings.match(/\.[\w-]+/g) ?? []).length + (noStrings.match(/\[[^\]]*\]/g) ?? []).length
    + (noStrings.match(/:(?!:)[\w-]+/g) ?? []).length
  const elements = (noStrings.match(/(^|[\s>+~])[a-z][\w-]*/gi) ?? []).length + (noStrings.match(/::[\w-]+/g) ?? []).length
  return ids * 10000 + classes * 100 + elements
}

const protoRules = rulesOf(proto).filter(rule => rule.selector.includes('.sa-proto'))
const ourRules = rulesOf(ours)
const targetOf = selector => {
  // Last class in the selector decides which element the declaration lands on — prototype classes have no `sa-` prefix,
  // so the match cannot be limited to ours.
  const names = selector.match(/\.([a-z0-9-]+)/g) ?? []
  return names.length ? names[names.length - 1].slice(1) : ''
}

// Deliberate departures: the panel emphasises something the prototype shows in a demo fixture. Each one is written out
// with the reason, so "the panel out-ranks the prototype" stays a list of decisions rather than a pile of surprises.
const ALLOWED = [
  { target: 'sa-row-title', property: 'font-weight',
    why: 'the selected Bot in the member rail reads bolder than the prototype prototype marks only .is-active background' },
  ...['border-bottom', 'gap', 'flex'].map(property => ({ target: 'kv-row', property,
    why: 'the inline key/value variant (.sa-kv-inline) is a panel shape the prototype does not have; it wraps instead of stacking, so these three declarations only ever match that variant' })),
  { target: 'spec-step-no', property: 'color',
    why: 'the prototype paints the running/done step number text-2 on the ink-filled circle; in dark mode ink is near-white, so the number has to take the page background colour to stay readable' },
]

const conflicts = []
for (const our of ourRules) {
  const target = targetOf(our.selector)
  if (!target) continue
  const protoTarget = Object.keys(ALIASES).find(protoClass => ALIASES[protoClass] === target) ?? target
  for (const rule of protoRules) {
    if (targetOf(rule.selector) !== target) continue
    const protoSpec = specificityOf(rule.selector)
    const ourSpec = specificityOf(our.selector)
    if (ourSpec <= protoSpec) continue
    for (const [property, value] of Object.entries(our.body)) {
      const laid = rule.body[property]
      if (laid === undefined || laid === value) continue
      conflicts.push({ target, property, ours: value, prototype: laid, ourSelector: our.selector, protoSelector: rule.selector })
    }
  }
}

// One row per class+property: the highest-ranked panel rule wins, and that is the one worth naming.
const byKey = new Map()
for (const item of conflicts) {
  const key = `${item.target}|${item.property}`
  const seen = byKey.get(key)
  if (!seen || specificityOf(item.ourSelector) > specificityOf(seen.ourSelector)) byKey.set(key, item)
}
const allowed = new Set(ALLOWED.map(item => `${item.target}|${item.property}`))
const rows = [...byKey.values()].filter(row => !allowed.has(`${row.target}|${row.property}`))
for (const item of ALLOWED) {
  const row = byKey.get(`${item.target}|${item.property}`)
  console.log(`allowed: ${item.target} · ${item.property}${row ? ` = ${row.ours}` : ''}`)
}
if (/--strict/.test(process.argv.join(' ')) && rows.length) process.exitCode = 1
console.log(`prototype properties the panel out-ranks: ${rows.length}`)
for (const row of rows) {
  console.log(`  ${row.target} · ${row.property}: ${row.ours}  (prototype ${row.prototype})  ← ${row.ourSelector}`)
}
process.exitCode = 0
