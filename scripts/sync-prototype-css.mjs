#!/usr/bin/env node
// Copies the prototype's own component CSS into the panel, scoped under `.sa-proto`.
//
// The prototype (`docs/prototypes/goal-cockpit.html`) is the visual contract: every gap, radius and colour the
// cockpit shows should be the number written there, not a lookalike. Rather than retyping those numbers into
// style.js (where they drift), this copies the rules verbatim and only changes the selectors so they cannot leak
// into the rest of the panel. Run with `node scripts/sync-prototype-css.mjs` after the prototype changes.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const prototypePath = join(root, 'docs/prototypes/goal-cockpit.html')
let prototypeText
try {
  prototypeText = readFileSync(prototypePath, 'utf8')
} catch (error) {
  // `files` in package.json ships docs/**/*.md only, so an installed copy has no prototype to copy from. Say that,
  // instead of letting the user read an ENOENT about a path they cannot fix.
  if (error?.code === 'ENOENT') {
    console.error('sync-prototype-css: docs/prototypes/goal-cockpit.html is not in this install (it ships from the repository).')
    console.error('Run this from a checkout of dsh-superagent-panel; the generated client/src/prototype-css.js is already shipped.')
    process.exit(1)
  }
  throw error
}
const source = prototypeText.split('\n')
const SCOPE = '.sa-proto'

// The cockpit shell, the empty state and the system bars; the flow/member/settings blocks still live in the
// prototype and can be pulled in the same way when those pages are ported.
const RANGES = [[139, 1093]]

/**
 * The line numbers are the fragile part of this file: editing the prototype above them shifts everything, and a slice
 * that starts or ends mid-rule still produces a stylesheet — a *wrong* one, silently. So the sliced text has to be
 * balanced (every `{` closed) and has to start where a rule starts.
 */
function slice(lines) {
  const out = []
  for (const [from, to] of RANGES) {
    const chunk = lines.slice(from - 1, to).join('\n')
    let depth = 0
    for (const character of chunk) {
      if (character === '{') depth += 1
      else if (character === '}') depth -= 1
      if (depth < 0) throw new Error(`RANGES ${from}-${to} cut a rule: an extra } before the end of the range`)
    }
    if (depth !== 0) throw new Error(`RANGES ${from}-${to} end inside a rule (${depth} unclosed {): the prototype moved, update RANGES`)
    // Comments are copied along; skip them when asking "does this start where a rule starts".
    const bare = chunk.replace(/\/\*[\s\S]*?\*\//g, '').trim()
    const first = bare.split('\n').find(line => line.trim())
    if (!first || !first.includes('{')) {
      throw new Error(`RANGES ${from}-${to} do not start on a rule: ${String(first).slice(0, 60)}`)
    }
    out.push(chunk)
  }
  return out.join('\n')
}

function scopeSelector(selector) {
  const trimmed = selector.trim()
  if (!trimmed) return trimmed
  if (trimmed === ':root' || trimmed === 'body' || trimmed === 'html') return SCOPE
  // Each part also travels under the panel's class alias, so one prototype rule styles both vocabularies.
  const out = []
  for (const part of trimmed.split(',')) {
    const one = part.trim()
    if (!one) continue
    for (const variant of withAliases(one)) out.push(`${SCOPE} ${variant}`)
  }
  return out.join(',')
}

// Split the stylesheet into top-level blocks so that at-rules (`@keyframes`, `@media`) keep their own shape.
function transform(css) {
  const out = []
  let index = 0
  while (index < css.length) {
    const open = css.indexOf('{', index)
    if (open === -1) { out.push(css.slice(index)); break }
    // A comment may sit between rules; it must not turn `@media` into "a selector that starts with /*".
    const prelude = css.slice(index, open).replace(/\/\*[\s\S]*?\*\//g, '').trim()
    let depth = 0
    let close = -1
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1
      else if (css[i] === '}') { depth -= 1; if (depth === 0) { close = i; break } }
    }
    if (close === -1) { out.push(css.slice(index)); break }
    const body = css.slice(open + 1, close)
    if (prelude.startsWith('@keyframes') || prelude.startsWith('@-webkit-keyframes')) {
      out.push(`${prelude}{${body}}`)
    } else if (prelude.startsWith('@media') || prelude.startsWith('@supports')) {
      out.push(`${prelude}{${transform(body)}}`)
    } else if (prelude.startsWith('@')) {
      out.push(`${prelude}{${body}}`)
    } else {
      const selectors = prelude.replace(/\/\*[\s\S]*?\*\//g, '').trim()
      out.push(selectors.split('\n').filter(line => line.trim()).map(line => `${scopeSelector(line)}{${body}}`).join(''))
    }
    index = close + 1
  }
  return out.join('\n')
}

// The tokens live in `:root`; the components below are written against them, so they have to travel with the sheet
// (as `.sa-proto`, where the cockpit root is).
function rootBlock(text) {
  const start = text.indexOf(':root{')
  if (start === -1) return ''
  let depth = 0
  for (let i = text.indexOf('{', start); i < text.length; i += 1) {
    if (text[i] === '{') depth += 1
    else if (text[i] === '}') { depth -= 1; if (depth === 0) return text.slice(start, i + 1) }
  }
  return ''
}

/**
 * The panel's own class names, mapped onto the prototype class whose rule they should share: the prototype sheet then
 * styles our markup with the prototype's values instead of a hand-written approximation — one sheet, two vocabularies.
 */
import { ALIAS_PAIRS as ALIASES } from './proto-aliases.mjs'

/** Each selector in our vocabulary too, one alias at a time — enough for `.mn-item:hover`-shaped rules. */
function withAliases(selector) {
  const out = [selector]
  for (const [proto, ours] of ALIASES) if (selector.includes(proto)) out.push(selector.split(proto).join(ours))
  return [...new Set(out)]
}

const tokens = transform(rootBlock(source.join('\n')))
const body = transform(slice(source)).replace(/(\.sa-proto[^{,]*)\{/g, (match, selector) => `${selector}{`)
const css = `${tokens}\n${body}`
const header = `// Generated by scripts/sync-prototype-css.mjs from docs/prototypes/goal-cockpit.html — do not edit by hand.
// Scoped under \`.sa-proto\`; prototype rules also answer to the panel's own class names (ALIASES in the generator).
export const PROTOTYPE_CSS = String.raw\`\n`
writeFileSync(join(root, 'client/src/prototype-css.js'), `${header}${css.replace(/`/g, '\\`').replace(/\$\{/g, '\\${')}\n\`\n`, 'utf8')
console.log(`wrote client/src/prototype-css.js (${css.length} chars)`)
