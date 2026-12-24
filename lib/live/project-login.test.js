import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

test('project login requires a running local UAT ticket even during dispatch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'login-fixture-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const code = await readFile(new URL('../../scripts/project-login.mjs', import.meta.url), 'utf8')
  const file = join(dir, 'fixture.mjs')
  await writeFile(file, `
const fixture = JSON.parse(process.env.TEST_MODEL)
const execFileSync = (_,args) => '200 '+JSON.stringify(args.at(-1)==='engine/goals' ? fixture.goal : fixture.ticket)
const join = (...args) => args.join('/')
const homedir = () => '/test'
const readLocalUat = async () => ({ accounts:['0001911'], candidateCommit:'sha', port:0 })
const localUatCurrent = () => true
const credential = () => 'fixture'
const fetch = async () => ({ok:true,json:async()=>({data:{accessToken:'fixture'}})})
const spawnSync = () => ({status:0})
` + code.slice(code.indexOf('async function main()')))
  const node = { taskRole: 'local-uat', status: 'dispatching', ticketId: 'tkt_123' }
  const ticket = { id: node.ticketId, runId: 'run', repoId: 'ml-ebs', goalId: 'G-000001', status: 'working' }
  const run = { id: ticket.runId, ticketId: ticket.id, repo: { id:'ml-ebs' }, status:'running', roleId:'role-builtin-local-uat' }
  const model = { goal: { goals: [{ id: ticket.goalId, projection: { state:'active', repo:'ml-ebs' },
    workflow: { contract: { target:'sha', specDigest:'spec', environment:'uat' }, nodes:[node] } }] },
    ticket: { ticket, runs:[run] } }
  const check = () => spawnSync(process.execPath, [file, 'G-000001','0001911','test'],
    { env: { TEST_MODEL:JSON.stringify(model) } }).status
  assert.equal(check(), 0)
  node.status = 'running'
  assert.equal(check(), 0)
  for (const [obj, key, value] of [[ticket,'goalId','other'], [node,'status','pending'], [ticket,'status','queued'],
    [run,'status','failed'], [run,'id','other'], [run,'roleId','unrelated'], [ticket,'repoId','other']]) {
    const initial = obj[key]
    obj[key] = value
    assert.equal(check(), 1)
    obj[key] = initial
  }
})
