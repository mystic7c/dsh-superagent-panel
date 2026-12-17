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
import { ALIASES } from './proto-aliases.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const css = readFileSync(join(root, 'client/src/prototype-css.js'), 'utf8')
const sources = ['cockpit', 'flow', 'members', 'settings', 'shell', 'widgets', 'controls', 'ticket-detail', 'source', 'trigger', 'eval', 'execution', 'sessions', 'overview', 'live-ui', 'api', 'thread-detail']
  .map(name => readFileSync(join(root, 'client/src', `${name}.js`), 'utf8')).join('\n')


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
// `className={on ? 'sa-x is-active' : 'sa-x'}` and `className={cx('a', 'b')}` — the literal opens inside a JSX
// expression, so the two passes above never see them. Read every quoted string inside the braces.
for (const match of sources.matchAll(/className=\{([^{}]*)\}/g)) {
  for (const quoted of match[1].matchAll(/'([^']*)'|"([^"]*)"|`([^`]*)`/g)) {
    for (const token of tokensOf(quoted[1] ?? quoted[2] ?? quoted[3] ?? '')) emitted.add(token)
  }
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
  // Owned by the shell around the panel: the prototype's top bar, app frame and overlays belong to whatever hosts the
  // page. The panel is a tab inside DSH's own chrome, so it styles its own `.sa-topbar` / `.sa-tabs` instead.
  shell: ['app', 'nav', 'topbar', 'backdrop', 'main-inner', 'rail-note', 'top-right', 'proto-form',
    // The shared DSH header and its four tabs already name the page; a second page title consumed 105px on three tabs.
    'page-bar', 'page-bar-main', 'page-sub', 'page-tools'],
  // Overlays the panel builds differently. `.modal` matches the prototype; `.popover` does not, on purpose: the panel's
  // menu is anchored by its own measurement (it picks the side with room and sets top/left inline), while the prototype
  // pins `top/right` — the surface values it would contribute (0.5px border, 8px radius, overlay shadow) are already in
  // `.sa-menu-pop`. The drawer is positioned by the panel too, not by the prototype's fixed top offset.
  overlays: ['popover', 'popover-actions', 'drawer'],
  // Demo-only surfaces the panel answers with something else: success confirmations are toasts, the spec/AC browser is
  // the member page's goal list, and the sandbox rail is the runner strip on the execution queue.
  'demo-only': ['success-mark', 'success-step', 'modal-success', 'stat-btn', 'sac-row', 'sac-head', 'ac-mini', 'ac-ev',
    'confirm-acs', 'screen-row', 'stop-row', 'member-head', 'node-state', 'lane-live', 'lane-output', 'dot', 'banner',
    'rail-pill', 'rail-count-btn', 'rail-empty', 'confirm-steps', 'queue-note', 'modal-probe'],
  // Same information, different shape: the panel keeps a field's control as the grid's second column (no wrapper span),
  // and its stop flow is a dialog's consequence sentence rather than a sheet of steps.
  'different-shape': ['field-control', 'modal-note', 'member-memory-head', 'pane-note',
    'btn-danger', 'btn-lg', 'detail-steps', 'crumb-sep', 'meta-sep', 'cond-warn', 'cond-success', 'cond-error',
    'delivery-evidence',
    // Completion-condition cards use their own sa-ck-condition-* grid. The prototype's flex-row condition classes
    // (label beside a single inline link) conflict with the panel's two-row label/evidence card.
    'cond-wrap', 'cond', 'cond-icon', 'cond-body', 'cond-top', 'cond-label', 'cond-value', 'cond-detail', 'cond-link'],
  // Loose class names that only occur inside the prototype's own code samples (`.mjs`, `.html`, `raw` in <pre> blocks).
  'markup-examples': ['mjs', 'html', 'raw'],
  // Prototype drawers the panel answers with its own pages: the 现象 detail drawer is the ticket drawer, the member drawer
  // panel is the whole 成员 page, and the stop sheet is the stop dialog. Their inner classes go with them.
  'drawer-inner': ['drawer-note'],
  'member-drawer-inner': ['member-role'],
  // Shapes of the loading placeholder other pages use; the cockpit borrows the pair + board from the prototype.
  'skeleton-shapes': ['skeleton-short', 'skeleton-chain'],
  // Fixture chrome in the prototype's demo (status dots, tags, buttons that only exist on its demo cards).
  'demo-chrome': ['ticket', 'landed', 'attention', 'card-note', 'node-role', 'brand', 'status-live', 'sep', 'stat',
    'avatar', 'proto-tag', 'hintbar', 'queue-wrap', 'stop-wrap', 'repo-probe', 'repo-probe-dd', 'repo-next',
    'screen-list', 'screen-empty', 'success-steps'],
}
const owned = new Set(Object.values(OMITTED).flat())
// An omission that no longer names a class in the prototype stylesheet is stale: the reason was written for a rule that
// has since changed name. Flag it instead of letting the bucket quietly absorb nothing.
const prototypeClasses = new Set(all.flatMap(rule => classesInSelector(rule.selector)))
const stale = [...owned].filter(name => !prototypeClasses.has(name))
const bucketSummary = Object.entries(OMITTED)
  .map(([bucket, names]) => `${bucket} ${names.length}`).join(' · ')
console.log(`prototype rules: ${all.length - aliasTwins} (alias twins: ${aliasTwins}), live: ${live}, dead: ${dead.length}`)
console.log(`known omissions: ${owned.size} classes (${bucketSummary})`)
for (const name of stale) console.log(`  stale omission: ${name} no longer appears in the prototype stylesheet`)
if (/--strict/.test(process.argv.join(' ')) && stale.length) process.exitCode = 1
if (dead.length) {
  const byClass = new Map()
  for (const entry of dead) for (const name of entry.missing) byClass.set(name, (byClass.get(name) ?? 0) + 1)
  console.log('classes with no renderer:')
  for (const [name, count] of [...byClass].sort((a, b) => b[1] - a[1])) {
    console.log(`  .${name} ×${count}${owned.has(name) ? ' (known omission)' : ''}`)
  }
}
