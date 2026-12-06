#!/usr/bin/env node
// How much of the copied prototype CSS is actually live? The sheet is a verbatim copy (sync-prototype-css.mjs), so rules
// whose class names the panel never renders are dead weight and — worse — places where the block they style does not
// look like the prototype. This reports live / total rules and the dead ones, so the ratio is a number instead of a
// feeling.
//
// A rule counts as live when every class token in its selectors is emitted by a client source (or is the alias of one),
// ignoring modifier tokens (`is-*`, state colours, `data-*` handled separately) and the documented omissions.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const css = readFileSync(join(root, 'client/src/prototype-css.js'), 'utf8')
const sources = ['cockpit', 'flow', 'members', 'settings', 'shell', 'widgets', 'controls', 'ticket-detail', 'source', 'trigger', 'eval', 'execution', 'sessions', 'overview', 'live-ui', 'api', 'thread-detail']
  .map(name => readFileSync(join(root, 'client/src', `${name}.js`), 'utf8')).join('\n')

const ALIASES = {
  'settings': 'sa-settings', 'settings-nav': 'sa-settings-nav', 'settings-body': 'sa-settings-body',
  'nav-item': 'sa-settings-group', 'field': 'sa-field', 'field-label': 'sa-field-head',
  'member': 'sa-panes', 'member-detail': 'sa-bots-detail', 'mn-item': 'sa-bot-row', 'mn-name': 'sa-row-title',
  'mn-role': 'sa-row-meta', 'repo-card': 'sa-repo-row', 'repo-card-top': 'sa-repo-head',
  'field-group-title': 'sa-settings-title', 'page-bar': 'sa-pagebar',
}

function tokensOf(raw) {
  const out = new Set()
  for (const token of raw.replace(/\$\{[^}]*\}/g, ' ').split(/\s+/)) {
    if (/^[a-z][a-z0-9-]*$/.test(token)) out.add(token)
  }
  return out
}

const emitted = new Set(Object.values(ALIASES))
for (const match of sources.matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\}|\{'([^']*)'\})/g)) {
  for (const token of tokensOf(match[1] ?? match[2] ?? match[3] ?? '')) emitted.add(token)
}
// h('div', { className: `sa-toast toast` } / { className: 'sa-timeline timeline' }) — object-property form, no JSX
// attribute. Both quote styles appear, so both are read.
for (const match of sources.matchAll(/className\s*:\s*(?:`([^`]*)`|'([^']*)'|"([^"]*)")/g)) {
  for (const token of tokensOf(match[1] ?? match[2] ?? match[3] ?? '')) emitted.add(token)
}
for (const match of sources.matchAll(/\bcx\(([^)]*)\)/g)) {
  for (const token of tokensOf(match[1].replace(/'[^']*'|"[^"]*"/g, text => ` ${text.slice(1, -1)} `))) emitted.add(token)
}
// A modifier class rides on a block class (`lane is-hot`, `chip outline`), so it never has to be emitted alone.
const MODIFIER_PREFIX = /^(is-|has-)/
const MODIFIERS = /^(success|warn|error|info|muted|outline|mono|right|active|single|wide|system|live|hot|draft|doing|todo|done|unknown|met|unmet|waiting|filled|quiet|danger|primary|ghost)$/

function classesInSelector(selector) {
  return [...selector.matchAll(/\.([a-z][a-z0-9-]*)/g)].map(match => match[1])
    .filter(name => !MODIFIERS.test(name) && !MODIFIER_PREFIX.test(name) && !name.startsWith('sa-proto'))
}

/** Top-level rules, keeping their selector text; @media blocks are descended into. */
function rules(text) {
  const out = []
  let index = 0
  while (index < text.length) {
    const brace = text.indexOf('{', index)
    if (brace < 0) break
    const selector = text.slice(index, brace).trim()
    let depth = 1
    let cursor = brace + 1
    while (cursor < text.length && depth > 0) {
      if (text[cursor] === '{') depth += 1
      else if (text[cursor] === '}') depth -= 1
      cursor += 1
    }
    const body = text.slice(brace + 1, cursor - 1)
    if (/^@(media|supports)/.test(selector)) out.push(...rules(body))
    else if (selector && !selector.startsWith('@')) out.push({ selector, body })
    index = cursor
  }
  return out
}

const all = rules(css)
// `sync-prototype-css.mjs` emits every rule twice: once for the prototype class and once for our alias. The alias twin is
// the same rule, so counting it again would inflate the denominator — it is checked by its prototype twin.
let aliasTwins = 0
const dead = []
let live = 0
for (const rule of all) {
  // Only prototype classes count: a rule that reached us through the alias table is the same rule, and one rule may name
  // both (`member-head, .sa-panes-head`). A rule with no prototype class at all is an alias-only twin.
  const classes = classesInSelector(rule.selector).filter(name => !name.startsWith('sa-'))
  if (!classes.length) { aliasTwins += 1; continue }
  const missing = classes.filter(name => !emitted.has(name) && !(ALIASES[name] && emitted.has(ALIASES[name])))
  if (!missing.length) live += 1
  else dead.push({ selector: rule.selector.split(',')[0].trim(), missing })
}

// Surfaces the prototype demos but the panel builds differently: these are named so the number stays honest instead of
// silently counting our own components as gaps.
const OMITTED = {
  shell: ['app', 'nav', 'rail-note', 'top-right', 'proto-form'],
  modal: ['popover', 'drawer'],
  'other pages': ['screen-row', 'stop-row', 'member-head', 'node-state', 'lane-live', 'lane-output', 'dot', 'banner'],
}
const owned = new Set(Object.values(OMITTED).flat())
console.log(`prototype rules: ${all.length - aliasTwins} (alias twins: ${aliasTwins}), live: ${live}, dead: ${dead.length}`)
if (dead.length) {
  const byClass = new Map()
  for (const entry of dead) for (const name of entry.missing) byClass.set(name, (byClass.get(name) ?? 0) + 1)
  console.log('classes with no renderer:')
  for (const [name, count] of [...byClass].sort((a, b) => b[1] - a[1])) {
    console.log(`  .${name} ×${count}${owned.has(name) ? ' (known omission)' : ''}`)
  }
}
