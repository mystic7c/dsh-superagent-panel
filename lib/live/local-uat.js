import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rename, open, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { localRunKey } from './verification.js'

const portOwner = port => {
  try { return execFileSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim() }
  catch { return '' }
}
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const identityFile = store => join(store.dir, 'local-uat.json')

/** A service occurrence is trusted only while the original process group owns both ports. */
export function localUatCurrent(binding) {
  if (!binding?.ready || !alive(Number(binding.pid))) return null
  for (const port of [binding.port, binding.frontendPort]) {
    const owners = portOwner(port).split(/\s+/).filter(Boolean)
    let groupOwners = []
    try { groupOwners = execFileSync('lsof', ['-nP', '-t', '-g', String(binding.pid), `-iTCP:${port}`, '-sTCP:LISTEN'],
      { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean) } catch { return null }
    if (!owners.length || !owners.every(pid => groupOwners.includes(pid))) return null
  }
  return { ...binding, trusted: true }
}

export async function readLocalUat(store, acDigest) {
  let binding
  try { binding = JSON.parse(await readFile(identityFile(store), 'utf8')) } catch { return null }
  if (acDigest && binding.acDigest !== acDigest) return null
  if (binding.stoppedAt && binding.exitConfirmed === true && binding.ready === true) return { ...binding, trusted: true }
  return localUatCurrent(binding)
}

export async function localUatForAc(store, specDigest, acDigest) {
  const run = await readLocalUat(store, specDigest)
  return run && acDigest ? { ...run, acDigest, key: localRunKey({ ...run, acDigest }) } : null
}

/** Start only the frozen clean candidate; a pre-existing listener is always a hard stop. */
export async function startLocalUat({ store, worktree, candidate, environment, acDigest, backendPort = 8080, frontendPort = 5173 }) {
  const cwd = resolve(worktree ?? '')
  if (!candidate?.commit || !candidate?.tree || !acDigest || !environment || !worktree) throw new Error('本地 UAT 缺少冻结候选、环境或 AC 摘要')
  try { execFileSync('lsof', ['-v'], { stdio: 'ignore' }) } catch { throw new Error('缺少 lsof，不能确认本地 UAT 端口归属') }
  if (git(cwd, 'rev-parse', 'HEAD') !== candidate.commit || git(cwd, 'rev-parse', 'HEAD^{tree}') !== candidate.tree
    || git(cwd, 'status', '--porcelain')) throw new Error('候选工作树与冻结提交不一致或含未提交改动')
  let priorIdentity = null
  try { priorIdentity = JSON.parse(await readFile(identityFile(store), 'utf8')) } catch { /* first run */ }
  if (priorIdentity && !priorIdentity.stoppedAt && !localUatCurrent(priorIdentity)) {
    throw new Error('上一次本地启动结果未知；先核对进程、端口和 Flyway 副作用，不自动重放')
  }
  const previous = await readLocalUat(store)
  if (previous && !previous.stoppedAt) {
    if (previous.candidateCommit === candidate.commit && previous.candidateTree === candidate.tree
      && previous.environment === environment && previous.acDigest === acDigest) return previous
    throw new Error('上一次本地服务仍在运行，先核对并停止')
  }
  if (portOwner(backendPort) || portOwner(frontendPort)) throw new Error('本地 UAT 端口已被其他服务占用')
  const script = join(cwd, 'scripts', 'dev.sh')
  const log = await open(join(store.dir, 'local-uat-start.log'), 'a', 0o600)
  const child = spawn('bash', [script], { cwd, detached: true,
    env: { ...process.env, SERVER_PORT: String(backendPort), FRONTEND_PORT: String(frontendPort) },
    stdio: ['ignore', log.fd, log.fd] })
  await log.close()
  const binding = { instanceId: randomUUID(), candidateCommit: candidate.commit, candidateTree: candidate.tree,
    environment, acDigest, pid: child.pid, port: backendPort, frontendPort, ready: false }
  await writeFile(identityFile(store), JSON.stringify(binding), { mode: 0o600 })
  child.unref()
  const until = Date.now() + 210_000
  while (Date.now() < until) {
    if (!alive(child.pid)) throw new Error('本地服务启动进程已退出；先核对启动日志和迁移副作用')
    const current = localUatCurrent({ ...binding, ready: true })
    if (current) {
      const health = await fetch(`http://127.0.0.1:${backendPort}/api/actuator/health`, { signal: AbortSignal.timeout(2500) }).catch(() => null)
      const frontend = await fetch(`http://127.0.0.1:${frontendPort}`, { signal: AbortSignal.timeout(2500) }).catch(() => null)
      if (health?.ok && frontend?.ok) {
        binding.ready = true
        await writeFile(identityFile(store), JSON.stringify(binding), { mode: 0o600 })
        return { ...binding, trusted: true, key: localRunKey({ ...binding, trusted: true }) }
      }
    }
    await new Promise(done => setTimeout(done, 1000))
  }
  throw new Error('本地服务未就绪；保留进程身份，先核对迁移与端口再决定是否重试')
}

/** Never signal an unrelated PID or process group. */
export async function stopLocalUat(store) {
  let binding
  try { binding = JSON.parse(await readFile(identityFile(store), 'utf8')) } catch { return false }
  if (binding.stoppedAt && binding.exitConfirmed === true) return true
  if (!localUatCurrent(binding)) return false
  process.kill(-binding.pid, 'SIGTERM')
  for (let i = 0; i < 50; i += 1) {
    if (!portOwner(binding.port) && !portOwner(binding.frontendPort)) {
      await writeFile(identityFile(store), JSON.stringify({ ...binding, stoppedAt: new Date().toISOString(), exitConfirmed: true }), { mode: 0o600 })
      return true
    }
    await new Promise(done => setTimeout(done, 100))
  }
  return false
}


// Explicit operator recovery only. Preserve the failed occurrence without trusting it as evidence.
export async function archiveFailedStartup(store, instanceId, target, checked) {
  const file = identityFile(store)
  const run = JSON.parse(await readFile(file, 'utf8'))
  if (checked !== true || !/^[a-f0-9-]{36}$/.test(instanceId) || instanceId !== run.instanceId
    || !target || run.candidateCommit !== target || run.ready !== false || run.stoppedAt
    || !Number.isSafeInteger(run.pid) || run.pid <= 1) throw new Error('启动记录或迁移核对不匹配')
  for (const pid of [run.pid, -run.pid]) {
    try { process.kill(pid, 0) } catch (error) {
      if (error.code === 'ESRCH') continue
      throw error
    }
    throw new Error('启动进程或进程组尚未退出')
  }
  for (const port of [run.port, run.frontendPort]) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口无效')
    try { execFileSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN']) }
    catch (error) {
      if (error.status === 1 && !error.stderr?.length && !error.stdout?.length) continue
      throw error
    }
    throw new Error('端口仍被占用')
  }
  await rename(file, join(store.dir, `local-uat-failed-${instanceId}.json`))
}
