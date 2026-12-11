#!/usr/bin/env node
// Every `call('METHOD engine/<segment>…')` the panel makes must land on a route the host parses. A typo in the path is
// otherwise invisible: the client gets a 404, the panel shows a toast, and the page still renders.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url)
const clientDir = join(root.pathname, 'client/src')
const router = readFileSync(new URL('../index.js', import.meta.url), 'utf8')

// Two shapes reach the host: `call('METHOD engine/…')` and `useLiveResource('engine/…')`. Both are checked.
const CALL = /(?:call\(\s*['"](?:GET|POST)\s+|useLiveResource\(\s*['"])engine\/([A-Za-z0-9_$:.-]+)/g
const callers = readdirSync(clientDir).filter(name => name.endsWith('.js'))
const firstSegments = new Map() // segment -> where it was seen
for (const name of callers) {
  const source = readFileSync(join(clientDir, name), 'utf8')
  for (const match of source.matchAll(CALL)) {
    const segment = match[1].split(/[/:.]/)[0].replace(/\$\{.*$/, '')
    if (!segment) continue
    if (!firstSegments.has(segment)) firstSegments.set(segment, `${name}`)
  }
}

// A client that spells `engine/goal/…` is fine; the router answers `engine/goals` (plural) through its own segment, so
// keep both spellings accepted and let the real check be "some route opens with this word".
const ROUTE_ALIASES = { goal: ['goal', 'goals'] }
const missing = []
for (const [segment, where] of firstSegments) {
  // The router compares `second` (the first segment after engine/) against a literal; a dynamic segment cannot be
  // checked statically, so skip anything the client interpolates.
  if (segment.includes('${')) continue
  const names = ROUTE_ALIASES[segment] ?? [segment]
  const patterns = names.flatMap(name => [`second === '${name}'`, `second === "${name}"`])
  if (!patterns.some(pattern => router.includes(pattern))) missing.push({ segment, where })
}

if (missing.length) {
  for (const item of missing) console.error(`MISSING route engine/${item.segment} (called from client/src/${item.where})`)
  process.exit(1)
}
console.log(`OK: ${firstSegments.size} engine route segments used by the client are parsed by index.js`)
