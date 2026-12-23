import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { archiveFailedStartup, localUatCurrent, localUatForAc, readLocalUat, startLocalUat, stopLocalUat } from './local-uat.js'
import { buildContract, validateVerification, evaluateAcs } from './verification.js'

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const freePort = () => new Promise(resolve => {
  const server = createServer()
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)) })
})

test('local UAT starts only a clean frozen candidate, verifies owned ports, and stops only its process group', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'local-uat-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const scripts = join(dir, 'scripts')
  const ledger = await mkdtemp(join(tmpdir(), 'local-uat-ledger-'))
  t.after(() => rm(ledger, { recursive: true, force: true }))
  await mkdir(scripts)
  const script = join(scripts, 'dev.sh')
  await writeFile(script, `#!/bin/bash\nnode -e 'const http=require("http"); for (const p of [Number(process.env.SERVER_PORT),Number(process.env.FRONTEND_PORT)]) http.createServer((q,r)=>{r.end("ok")}).listen(p,"127.0.0.1")'\n`)
  git(dir, 'init', '-q')
  git(dir, 'add', 'scripts/dev.sh')
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'fixture')
  const candidate = { commit: git(dir, 'rev-parse', 'HEAD'), tree: git(dir, 'rev-parse', 'HEAD^{tree}') }
  const backendPort = await freePort()
  const frontendPort = await freePort()
  const store = { dir: ledger }
  const blocker = spawn('node', ['-e', `require('net').createServer().listen(${backendPort},'127.0.0.1')`])
  t.after(() => { try { blocker.kill() } catch {} })
  await new Promise(done => setTimeout(done, 150))
  await assert.rejects(startLocalUat({ store, worktree: dir, candidate, environment: 'uat', acDigest: 'spec', backendPort, frontendPort }), /端口已被其他服务占用/)
  await new Promise(done => { blocker.once('exit', done); blocker.kill() })
  await writeFile(join(dir, 'dirty.txt'), 'change')
  await assert.rejects(startLocalUat({ store, worktree: dir, candidate, environment: 'uat', acDigest: 'spec', backendPort, frontendPort }), /未提交改动/)
  await rm(join(dir, 'dirty.txt'))
  const run = await startLocalUat({ store, worktree: dir, candidate, environment: 'uat', acDigest: 'spec', backendPort, frontendPort })
  t.after(async () => { try { await stopLocalUat(store) } catch {} })
  assert.equal(run.ready, true)
  assert.equal(localUatCurrent(run)?.instanceId, run.instanceId)
  assert.equal((await readLocalUat(store, 'spec'))?.instanceId, run.instanceId)
  assert.equal(await readLocalUat(store, 'changed'), null)
  const contract = buildContract({ specDigest: 'spec', acs: [{ id: 'AC-UAT-001', evidence: 'UAT', title: 'check' }] })
  const ac = contract.acs[0]
  const bound = await localUatForAc(store, 'spec', ac.digest)
  const record = { acId: ac.id, acDigest: ac.digest, contractRevision: contract.revision, specDigest: 'spec',
    target: candidate.commit, environment: 'uat', candidate: { id: 'cand', ...candidate, digest: 'digest', baseSha: 'base' },
    ticketId: 'tkt', source: { kind: 'ticket', id: 'tkt', ticketId: 'tkt', goalId: 'G-1' },
    verifier: { kind: 'judge', id: 'uat-agent' }, method: 'local-agent-uat', operations: 'tested', observed: 'ok',
    evidenceRefs: ['artifact:real-operation'], result: 'passed', localRunKey: bound.key }
  assert.equal(validateVerification(record, contract, { localRun: bound }).ok, true)
  assert.equal(await stopLocalUat(store), true)
  assert.equal(await stopLocalUat(store), true, 'a confirmed stop is safe to replay during goal cleanup')
  await new Promise(done => setTimeout(done, 200))
  assert.equal((await readLocalUat(store, 'spec'))?.exitConfirmed, true)
  const stopped = await localUatForAc(store, 'spec', ac.digest)
  assert.equal(evaluateAcs({ contract, records: [record], target: candidate.commit, localRun: stopped }).results[0].state, 'passed')
  await writeFile(join(ledger, 'local-uat.json'), JSON.stringify({ ...run, pid: 999999, ready: false, stoppedAt: undefined }))
  assert.equal(await stopLocalUat(store), false, 'unknown startup must block goal cleanup')
  await assert.rejects(startLocalUat({ store, worktree: dir, candidate, environment: 'uat', acDigest: 'spec', backendPort, frontendPort }),
    /结果未知/)
  const recover = (checked = true) => archiveFailedStartup(store, run.instanceId, candidate.commit, checked)
  await assert.rejects(recover(false), /核对/)
  await assert.rejects(archiveFailedStartup(store, run.instanceId, 'other', true), /核对/)
  await writeFile(join(ledger, 'local-uat.json'), JSON.stringify({ ...run, pid: process.pid, ready: false }))
  await assert.rejects(recover(), /尚未退出/)
  await writeFile(join(ledger, 'local-uat.json'), JSON.stringify({ ...run, pid: 999999, ready: false }))
  await recover()
  assert.equal(await readLocalUat(store), null)
})
