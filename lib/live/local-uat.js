import { launcher, profile } from './ebs-profile.js'
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, lstat, rename, open, readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { uatEnvFile } from './uat-preflight.js'
import { localRunKey } from './verification.js'

const portOwner = port => {
  try { return execFileSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim() }
  catch { return '' }
}
const git = (cwd, ...args) => execFileSync('git', ['--no-replace-objects', ...args], { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim()
const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' } }
const identityFile = store => join(store.dir, 'local-uat.json')

/** A service occurrence is trusted only while the original process group owns both ports. */
export function localUatCurrent(binding) {
  if (!binding?.ready || !Number.isSafeInteger(binding.pid) || binding.pid <= 1 || !alive(binding.pid)) return null
  for (const port of [binding.port, binding.frontendPort]) {
    const owners = portOwner(port).split(/\s+/).filter(Boolean)
    let groupOwners = []
    try { groupOwners = execFileSync('lsof', ['-nP', '-t', '-a', '-g', String(binding.pid), `-iTCP:${port}`, '-sTCP:LISTEN'],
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
  if (binding.scene) {
    try { assertSnapshot(binding.scene, { commit: binding.candidateCommit, tree: binding.candidateTree }) }
    catch { return null }
  }
  return localUatCurrent(binding)
}

export async function localUatForAc(store, specDigest, acDigest) {
  const run = await readLocalUat(store, specDigest)
  return run && acDigest ? { ...run, acDigest, key: localRunKey({ ...run, acDigest }) } : null
}

function assertSnapshot(cwd, candidate) {
  if (git(cwd, 'rev-parse', 'HEAD') !== candidate.commit || git(cwd, 'rev-parse', 'HEAD^{tree}') !== candidate.tree
    || git(cwd, 'status', '--porcelain')) throw new Error('候选工作树与冻结提交不一致或含未提交改动')
}

async function removeScene(store, binding) {
  if (!binding.scene) return
  if (!/^[a-f0-9-]{36}$/.test(binding.instanceId)) throw new Error('工作树实例标识无效')
  const scene = resolve(store.dir, 'uat-scenes', binding.instanceId)
  if (binding.scene !== scene || basename(scene) !== binding.instanceId || !binding.repoRoot) throw new Error('验证工作树身份异常')
  if (!await lstat(scene).catch(e => { if (e.code !== 'ENOENT') throw e })) return
  assertSnapshot(scene, { commit: binding.candidateCommit, tree: binding.candidateTree })
  if (git(scene, 'branch', '--show-current')) throw new Error('验证工作树已切换分支，拒绝清理')
  git(binding.repoRoot, 'worktree', 'remove', scene)
}

async function privateRoot(store, name) {
  const root = resolve(store.dir, name)
  await mkdir(root, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error
  })
  const info = await lstat(root)
  if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid?.())
    throw new Error('UAT 目录必须由当前用户独占，且不能是链接')
  return root
}

// One Desktop host owns the two local ports. Serialise the gap between probing and binding.
let starting = false
export async function startLocalUat(options) {
  if (starting) throw new Error('另一候选正在启动本地 UAT，请等待端口释放')
  starting = true
  try { return await startCandidate(options) } finally { starting = false }
}

async function startCandidate({ store, worktree, repoRoot = undefined, managed = '', testIds = [], accounts = [], check = 'health', candidate, environment, acDigest, backendPort = 8080, frontendPort = 5173 }) {
  let cwd = resolve(worktree ?? '')
  if (!candidate?.commit || !candidate?.tree || !acDigest || !environment || !worktree) throw new Error('本地 UAT 缺少冻结候选、环境或 AC 摘要')
  try { execFileSync('lsof', ['-v'], { stdio: 'ignore' }) } catch { throw new Error('缺少 lsof，不能确认本地 UAT 端口归属') }
  if (!repoRoot) assertSnapshot(cwd, candidate)
  else if (!/^[a-f0-9]{40}$/.test(candidate.commit)
    || git(repoRoot, 'rev-parse', candidate.commit + '^{tree}') !== candidate.tree) throw new Error('冻结候选树不匹配')
  let priorIdentity = null
  try { priorIdentity = JSON.parse(await readFile(identityFile(store), 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (priorIdentity && !priorIdentity.stoppedAt && !localUatCurrent(priorIdentity)) {
    throw new Error('上一次本地启动结果未知；先核对进程、端口和 Flyway 副作用，不自动重放')
  }
  const accessKey = JSON.stringify([managed, testIds, accounts, check])
  const previous = await readLocalUat(store)
  if (priorIdentity && !priorIdentity.stoppedAt && !previous) throw new Error('运行中的候选工作树已变化，拒绝复用')
  if (previous && !previous.stoppedAt) {
    if (previous.accessKey === accessKey && previous.candidateCommit === candidate.commit && previous.candidateTree === candidate.tree
      && previous.environment === environment && previous.acDigest === acDigest) return previous
    throw new Error('上一次本地服务仍在运行，先核对并停止')
  }
  if (portOwner(backendPort) || portOwner(frontendPort)) throw new Error('本地 UAT 端口已被其他服务占用')
  const instanceId = randomUUID()
  const evidenceDir = join(await privateRoot(store, 'uat-evidence'), instanceId)
  await mkdir(evidenceDir, { mode: 0o700 })
  const env = { ...process.env, SERVER_PORT: String(backendPort), FRONTEND_PORT: String(frontendPort) }
  const executable = managed ? 'python3' : 'bash'
  const args = managed ? ['-B', launcher] : ['scripts/dev.sh']
  if (managed) Object.assign(env, { PANEL_ACCESS: managed, PANEL_SHARED_READER: 'strict', PANEL_TEST_IDS: testIds.join(','), PANEL_CHECK: check })
  if (repoRoot) {
    cwd = join(await privateRoot(store, 'uat-scenes'), instanceId)
    const storageRoot = await privateRoot(store, 'uat-storage')
    git(repoRoot, 'worktree', 'add', '--detach', cwd, candidate.commit)
    Object.assign(env, { EBS_UAT_RUN_ID: instanceId, EBS_ENV_FILE: uatEnvFile(repoRoot),
      EBS_IMPORT_STORAGE_ROOT: join(storageRoot, instanceId) })
    try {
      assertSnapshot(cwd, candidate)
      if (!(await lstat(join(cwd, 'scripts/dev.sh'))).isFile()) throw new Error('启动脚本不可用')
      if (!managed && !(await readFile(join(cwd, 'scripts/dev.sh'), 'utf8')).includes('--preflight'))
        throw new Error('缺少预检入口')
      const output = execFileSync(executable, [...args, '--preflight'],
        { cwd, env, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] })
      if (!output.split(/\r?\n/).includes('[dev] PREFLIGHT_OK')) throw new Error('缺少预检回执')
      assertSnapshot(cwd, candidate)
    } catch (error) {
      await removeScene(store, { instanceId, scene: cwd, repoRoot, candidateCommit: candidate.commit, candidateTree: candidate.tree })
      const code = String(error.stderr || '').match(/EBS_PREFLIGHT_[A-Z_]+/)?.[0]
      throw new Error(code || '候选预检失败，检查面板适配器、测试数据与运行环境')
    }
  }
  const script = join(cwd, 'scripts', 'dev.sh')
  const log = await open(join(store.dir, 'local-uat-start.log'), 'a', 0o600)
  const child = spawn(executable, managed ? args : [script], { cwd, detached: true,
    env,
    stdio: ['ignore', log.fd, log.fd] })
  await log.close()
  const binding = { accessKey, instanceId, evidenceDir, accounts, ...(repoRoot ? { scene: cwd, repoRoot } : {}), candidateCommit: candidate.commit, candidateTree: candidate.tree,
    environment, acDigest, pid: child.pid, port: backendPort, frontendPort, ready: false }
  await writeFile(identityFile(store), JSON.stringify(binding), { mode: 0o600 })
  child.unref()
  const until = Date.now() + (managed ? profile.timeoutSeconds * 1000 : 210_000)
  while (Date.now() < until) {
    if (!alive(child.pid)) throw new Error('本地服务启动进程已退出；先核对启动日志和迁移副作用')
    const current = localUatCurrent({ ...binding, ready: true })
    if (current) {
      const health = await fetch(`http://127.0.0.1:${backendPort}${profile.health}`, { signal: AbortSignal.timeout(2500) }).catch(() => null)
      const frontend = await fetch(`http://127.0.0.1:${frontendPort}`, { signal: AbortSignal.timeout(2500) }).catch(() => null)
      if (health?.ok && frontend?.ok && localUatCurrent({ ...binding, ready: true })) {
        if (repoRoot) assertSnapshot(cwd, candidate)
        // Business UAT uses the normal application filter chain. Restricted profiles must deny POST.
        if (requiresDenialProbe(managed)) {
          const denied = await fetch(`http://127.0.0.1:${backendPort}/api/uat-probe`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000) })
          if (denied.status !== 403) {
            if (localUatCurrent({ ...binding, ready: true })) process.kill(-binding.pid, 'SIGTERM')
            throw new Error('只读保护探针失败')
          }
        }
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
  if (binding.stoppedAt && binding.exitConfirmed === true) { await removeScene(store, binding); return true }
  if (!localUatCurrent(binding)) return false
  process.kill(-binding.pid, 'SIGTERM')
  for (let i = 0; i < 200; i += 1) {
    if (!alive(-binding.pid) && !portOwner(binding.port) && !portOwner(binding.frontendPort)) {
      await writeFile(identityFile(store), JSON.stringify({ ...binding, stoppedAt: new Date().toISOString(), exitConfirmed: true }), { mode: 0o600 })
      await removeScene(store, binding)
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
  await removeScene(store, run)
  await rename(file, join(store.dir, `local-uat-failed-${instanceId}.json`))
}

export function requiresDenialProbe(mode) {
  return Boolean(mode) && mode !== 'business'
}
