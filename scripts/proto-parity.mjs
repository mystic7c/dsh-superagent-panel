#!/usr/bin/env node
// The parity claim, checked: the prototype CSS ships verbatim (sync-prototype-css.mjs), so every block we say renders
// "the prototype's block" must carry that block's class name in the panel sources. This guards the claim against a
// rename or a refactor that silently drops the class (the CSS would still be in the sheet, matching nothing).
// It is deliberately a fixed list, not "every class in the prototype": the prototype also has demo toolbar, popovers,
// modals and lanes the panel renders under its own names, and a list of 190 leftovers would say nothing per build.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { ALIASES } from './proto-aliases.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

export function parityGaps() {
const sources = ['cockpit', 'flow', 'members', 'settings', 'shell', 'widgets', 'controls', 'ticket-detail', 'source', 'trigger', 'eval', 'execution', 'sessions', 'overview', 'live-ui', 'api', 'thread-detail']
  .map(name => readFileSync(join(root, 'client/src', `${name}.js`), 'utf8')).join('\n')

// Prototype classes the panel emits under its own name; sync-prototype-css.mjs gives the alias the prototype rule too.

// Blocks the panel renders as the prototype renders them (markup shape included), grouped by page.
// Collaboration connectors require real handoff records (UI-02); member order alone carries no direction.
const BLOCKS = {
  cockpit: ['page-head', 'crumb', 'title-row', 'page-title', 'actions', 'meta-row', 'chip', 'next-action',
    // Completion-condition cards render under sa-ck-condition-*: the prototype's .cond is a flex row with one inline
    // link, while the panel card needs a two-row grid with full-width evidence. Reusing cond-* made .sa-proto .cond
    // override the grid and stack 已达成 on top of the evidence links.
    'evidence', 'evidence-head', 'ev-legend', 'ev-bar', 'ev-seg',
    'scope-bar', 'collab', 'collab-flow', 'node', 'node-name',
    'board', 'board-head', 'board-title', 'board-tools', 'seg', 'lanes', 'lane', 'lane-head', 'lane-no',
    'lane-name', 'lane-count', 'lane-body', 'card', 'card-top', 'card-id', 'card-title', 'card-meta',
    'kv', 'kv-row', 'phase-chip', 'state', 'bot-lanes', 'bot-lane', 'bot-lane-label', 'bot-label-body', 'bot-name', 'bot-role',
    'bot-lane-track', 'bot-empty', 'ac-table', 'ac-group-head', 'ac-row', 'ac-id', 'ac-main', 'ac-title',
    'ac-status', 'spec-sheet', 'spec-head', 'spec-title', 'spec-lede', 'spec-steps', 'spec-step',
    'spec-ac', 'spec-ac-row', 'spec-foot', 'correction-field',
    'empty-wrap', 'empty-mark', 'empty-steps', 'empty-step', 'empty-actions', 'rail-note',
    'confirm-card', 'confirm-grid', 'confirm-head', 'confirm-foot', 'chip',
    'detail-section', 'evidence-group', 'evidence-group-head', 'report-ev'],
  // The DSH shell already names each page. The prototype's second page-bar is deliberately absent from these tabs.
  flow: ['page-tabs', 'tab-count', 'table', 'table-head',
    'table-row', 't-time', 't-main', 't-title', 't-detail', 't-goal', 't-status', 'table-empty',
    'timeline', 'timeline-item', 'timeline-time', 'timeline-text'],
  members: ['member', 'mn-item', 'mn-name', 'mn-role', 'member-detail', 'node-avatar',
    'section-head', 'activity-list', 'activity-item', 'activity-time', 'activity-dot', 'activity-body',
    'activity-action', 'activity-detail', 'sessions-table', 'session-state',
    'member-nav', 'mn-group', 'mn-body', 'member-top', 'member-id', 'member-meta', 'member-actions',
    'member-section', 'member-work', 'member-memory'],
  shared: ['modal', 'modal-backdrop', 'modal-head', 'modal-actions', 'modal-sub',
    'drawer-head', 'drawer-title', 'drawer-body', 'icon-btn', 'toast', 'switch',
    'skeleton', 'skeleton-title', 'skeleton-bar', 'btn', 'btn-primary', 'btn-outline', 'btn-ghost', 'btn-sm'],
  settings: ['settings', 'settings-nav', 'settings-body', 'pane-head', 'field',
    'field-label', 'field-group-title', 'repo-card', 'repo-card-top', 'rows', 'row-btn',
    'row-main', 'row-title', 'row-sub', 'savebar'],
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
// The panel joins conditional classes through cx('a', cond && 'b'); read those literals too, or a class only used inside
// cx() looks unrendered.
for (const match of sources.matchAll(/\bcx\(([^)]*)\)/g)) {
  for (const token of tokensOf(match[1].replace(/'[^']*'|"[^"]*"/g, text => ` ${text.slice(1, -1)} `))) emitted.add(token)
}

const missing = []
for (const [page, names] of Object.entries(BLOCKS)) {
  for (const name of names) {
    const alias = ALIASES[name]
    const present = emitted.has(name) || (alias && emitted.has(alias))
    const css = readFileSync(join(root, 'client/src/prototype-css.js'), 'utf8')
    const styled = new RegExp(`\\.sa-proto [^{]*\\.${name}(?![\\w-])`).test(css)
    if (!present || !styled) missing.push(`${page}: ${name}${present ? ' (rule missing)' : ' (never rendered)'}`)
  }
}
return { total: Object.values(BLOCKS).flat().length, missing }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { total, missing } = parityGaps()
  console.log(`parity blocks: ${total}, missing: ${missing.length}`)
  if (missing.length) console.log(missing.map(line => `  ${line}`).join('\n'))
  if (missing.length) process.exitCode = 1
}
