import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { STAGES, STAGE_OF_STATUS, RUN_LEVEL_STATUSES, TICKET_STATUSES, stageOfStatus } from '../ticket-status.js'

test('UC-FIX-STATE-01: workflow-held maps to working, not waiting or queued', () => {
  assert.equal(STAGE_OF_STATUS['workflow-held'], 'working')
  assert.equal(stageOfStatus('workflow-held'), 'working')
  assert.equal(stageOfStatus('closed'), 'done')
  assert.equal(stageOfStatus('failed'), 'failed')
  for (const status of TICKET_STATUSES) assert.ok(STAGES.includes(STAGE_OF_STATUS[status]), status)
  for (const status of RUN_LEVEL_STATUSES) assert.equal(status in STAGE_OF_STATUS, false, `${status} is run-level`)
})

test('UC-FIX-STATE-01: unknown statuses fall back to working on the shared contract and warn once', t => {
  const calls = []
  const original = console.warn
  console.warn = (...args) => calls.push(args)
  t.after(() => { console.warn = original })
  assert.equal(stageOfStatus('never-heard-of-it'), 'working')
  assert.equal(stageOfStatus('never-heard-of-it'), 'working')
  assert.equal(calls.length, 1, 'one diagnostic per unknown status')
  assert.match(String(calls[0]?.[0] ?? ''), /unknown Ticket status/i)
})

test('UC-FIX-STATE-01: every host Ticket status has a client label and phase view', async () => {
  const here = new URL('.', import.meta.url).pathname
  const source = await readFile(join(here, '../../client/src/live-ui.js'), 'utf8')
  const stateBlock = source.slice(source.indexOf('ticketState: {'), source.indexOf('  group: {'))
  const viewBlock = source.slice(source.indexOf('const TICKET_VIEW'), source.indexOf('export function ticketBaseView'))
  for (const status of TICKET_STATUSES) {
    const quoted = `'${status}'`, plain = `\\b${status}\\b`
    assert.match(stateBlock, new RegExp(`${quoted}|${plain}`), `ticketState.${status}`)
    assert.match(viewBlock, new RegExp(`${quoted}|${plain}`), `TICKET_VIEW.${status}`)
  }
  assert.match(stateBlock, /'workflow-held': \['[^']*', '[^']*'\]/)
  assert.match(viewBlock, /'workflow-held': \{[^}]*state: 'ongoing'[^}]*group: 'working'[^}]*needsHuman: false/)
})
