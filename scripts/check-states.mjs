#!/usr/bin/env node
// The current goal compatibility contract lists the states the cockpit must handle. Each one has a marker in the page.
// This check fails when a marker disappears, so coverage stays verifiable in the current source.
import { readFileSync } from 'node:fs'

const cockpit = readFileSync(new URL('../client/src/cockpit.js', import.meta.url), 'utf8')
// `spec-missing` and `spec-parse-error` are not kind literals in the page any more: the banners branch on the spec's
// own state (`specMissing` / `specParse`), and "needs you" is driven by the projection's `needsHuman`, not by a copy of
// the host's vocabulary (§13.2). Each state therefore names the marker AND the branch identifier that renders it.
const STATES = [
  { state: 'empty', marker: "'ck.empty.title'" },
  { state: 'loading', marker: 'sa-ck-skeleton' },
  { state: 'host offline', marker: "'ck.banner.offline'", extra: 'offline' },
  { state: 'queued', marker: "'ck.banner.queued'", extra: "=== 'queued'" },
  { state: 'bootstrap', marker: "'ck.boot.title'", extra: '<SpecBootSheet' },
  { state: 'blocked', marker: "'ck.banner.blocked'", extra: 'blocked' },
  { state: 'stopped', marker: "'ck.banner.stopped'", extra: 'StoppedSheet' },
  { state: 'spec-missing', marker: "'ck.banner.specMissing'", extra: 'specMissing' },
  { state: 'spec-parse-error', marker: "'ck.banner.specParse'", extra: 'specParse' },
  { state: 'ac-unknown', marker: "'ck.progress.acUnknown'", extra: 'acUnknown' },
]

// A marker alone is not proof: deleting the branch would leave a lone dictionary key behind, so the identifier that
// renders it must still be in the file too.
const missing = STATES.filter(item => !cockpit.includes(item.marker))
  .concat(STATES.filter(item => item.extra && !cockpit.includes(item.extra))
    .map(item => ({ state: `${item.state} (branch)`, marker: item.extra })))
if (missing.length) {
  for (const item of missing) console.error(`MISSING ${item.state}: client/src/cockpit.js has no ${item.marker}`)
  process.exit(1)
}
// The reason codes are part of the contract too, and they live in two files — the doc that defines them and
// `NEEDS_HUMAN_KINDS` that the projection is checked against. Comparing them turns「文档写了但代码没发」and「代码发了但文档没写」
// into a failing gate instead of something a reader has to notice.
const goalsDoc = readFileSync(new URL('../docs/reference/goal-contract.md', import.meta.url), 'utf8')
const goalsSource = readFileSync(new URL('../lib/live/goals.js', import.meta.url), 'utf8')
const docKinds = (/`needsHumanKind`\*\*，共 \d+ 种：[\s\S]*?`([^`]+)`/.exec(goalsDoc)?.[1] ?? '')
  .split('|').map(item => item.trim()).filter(Boolean)
const codeKinds = (/export const NEEDS_HUMAN_KINDS = Object\.freeze\(\[([\s\S]*?)\]\)/.exec(goalsSource)?.[1] ?? '')
  .match(/'[^']+'/g)?.map(item => item.slice(1, -1)) ?? []
const kindsOff = [docKinds.filter(kind => !codeKinds.includes(kind)).map(kind => `doc-only ${kind}`),
  codeKinds.filter(kind => !docKinds.includes(kind)).map(kind => `code-only ${kind}`)].flat()
if (!docKinds.length || !codeKinds.length) {
  console.error('MISSING goal contract: could not read the needsHumanKind list from the doc or from NEEDS_HUMAN_KINDS')
  process.exit(1)
}
if (kindsOff.length) {
  for (const item of kindsOff) console.error(`MISMATCH goal contract needsHumanKind: ${item}`)
  process.exit(1)
}

console.log(`OK: ${STATES.length} goal contract states have a marker and a branch in the cockpit`)
console.log(`OK: ${docKinds.length} goal contract needsHumanKind codes agree between the doc and NEEDS_HUMAN_KINDS`)
