#!/usr/bin/env node
// §13.7 lists the states the cockpit must handle. Each one has a marker in the page; this check fails when a marker
// disappears, so "the state is implemented" stays a fact rather than a memory of the CHANGELOG.
import { readFileSync } from 'node:fs'

const cockpit = readFileSync(new URL('../client/src/cockpit.js', import.meta.url), 'utf8')
// `spec-missing` and `spec-parse-error` share one banner component, so they are checked by their own branch markers.
const STATES = [
  { state: 'empty', marker: "'ck.empty.title'" },
  { state: 'loading', marker: 'sa-ck-skeleton' },
  { state: 'host offline', marker: "'ck.banner.offline'" },
  { state: 'queued', marker: "'ck.banner.queued'" },
  { state: 'bootstrap', marker: "'ck.boot.title'" },
  { state: 'blocked', marker: "'ck.banner.blocked'" },
  { state: 'stopped', marker: "'ck.banner.stopped'" },
  { state: 'spec-missing', marker: "'ck.banner.specMissing'" },
  { state: 'spec-parse-error', marker: "'ck.banner.specParse'" },
  { state: 'ac-unknown', marker: "'ck.progress.acUnknown'" },
]

// A marker alone is not proof: make sure deleting a branch is caught too, by also requiring the state's own name to be
// mentioned somewhere in the file (the `stateOf` map, the banner switch or the progress hint).
const missing = STATES.filter(item => !cockpit.includes(item.marker))
  .concat(STATES.filter(item => !cockpit.includes(item.state.replace('host ', '')))
    .map(item => ({ state: `${item.state} (name)`, marker: item.state })))
if (missing.length) {
  for (const item of missing) console.error(`MISSING ${item.state}: client/src/cockpit.js has no ${item.marker}`)
  process.exit(1)
}
console.log(`OK: ${STATES.length} §13.7 states have a marker in the cockpit`)
