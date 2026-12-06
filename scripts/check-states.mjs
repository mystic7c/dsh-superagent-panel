#!/usr/bin/env node
// §13.7 lists the states the cockpit must handle. Each one has a marker in the page; this check fails when a marker
// disappears, so "the state is implemented" stays a fact rather than a memory of the CHANGELOG.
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
console.log(`OK: ${STATES.length} §13.7 states have a marker and a branch in the cockpit`)
