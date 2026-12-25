#!/usr/bin/env node
// Runs the same gates CI runs, one at a time, and stops at the first failure with its own name.
// `a && b && c` hides which step failed (and once hid a failing tsc behind a green step's exit code), so print each step.
import { spawnSync } from 'node:child_process'

const STEPS = [
  ['host syntax', 'node', ['--check', 'index.js']],
  ['client artifact', 'node', ['scripts/build-client.mjs', '--check']],
  ['locale keys', 'node', ['scripts/check-keys.mjs']],
  ['types', 'npm', ['run', '-s', 'types']],
  ['checkJs', 'npm', ['run', '-s', 'check:js']],
  ['host tests', 'node', ['--test', 'lib/live/*.test.js']],
  ['release tests', 'node', ['--test', 'scripts/release.test.mjs']],
  ['render', 'node', ['scripts/render-check.mjs']],
  ['parity', 'npm', ['run', '-s', 'proto:parity']],
  ['coverage', 'npm', ['run', '-s', 'proto:coverage']],
  ['values', 'npm', ['run', '-s', 'proto:values']],
  ['states', 'npm', ['run', '-s', 'check:states']],
  ['routes', 'npm', ['run', '-s', 'check:routes']],
  ['docs', 'npm', ['run', '-s', 'check:docs']],
  ['project boundaries', 'node', ['scripts/check-project-boundaries.mjs']],
  ['method checks', 'node', ['scripts/check-method.mjs']],
]

const started = Date.now()
for (const [name, command, args] of STEPS) {
  const began = Date.now()
  const result = spawnSync(command, args, { stdio: 'inherit', shell: false })
  const took = ((Date.now() - began) / 1000).toFixed(1)
  if (result.status !== 0) {
    console.error(`\nFAIL ${name} (${took}s, exit ${result.status})`)
    process.exit(result.status ?? 1)
  }
  console.log(`ok   ${name} (${took}s)`)
}
console.log(`\nall ${STEPS.length} gates passed in ${((Date.now() - started) / 1000).toFixed(1)}s`)
