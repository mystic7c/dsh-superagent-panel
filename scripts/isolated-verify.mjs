#!/usr/bin/env node
/**
 * Isolated DSH Host verification for the Superagent panel; use --ego for browser inspection.
 *
 * Why: the `render` gate renders the client in jsdom against a fixture state, so it cannot prove
 * that the panel actually mounts inside a real DSH web UI with a real Host half. This script boots a throw-away
 * DSH instance instead:
 *
 *   1. a temp $DSH_HOME with a `web`-template profile whose only added bundle is this worktree, linked with
 *      `dsh plugin add` — so the code under test is exactly the files the executor just gated;
 *   2. a temp $DSH_SUPERAGENT_STATE_DIR, so the instance shows the empty onboarding state and never touches the
 *      developer's live.json/tokens;
 *   3. a random port and `--no-open`, so it cannot collide with the running DSH;
 *   4. optional --ego pause for a separate ego-browser UI check against the same temporary Host.
 *
 * Everything is cleaned up at the end (processes, temp dirs). `--keep` keeps the temp dirs for debugging but still
 * stops the processes. Runs from a git worktree and needs no node_modules. Only --model-auth reads existing credentials.
 *
 * Pass --workflow to open read-only goals against two independent fixture repositories.
 * --model-auth imports only the existing DeepSeek account credential into this throw-away home; it always cleans up.
 * Usage: node scripts/isolated-verify.mjs [--workflow|--business|--acceptance] [--ego] [--model-auth] [--keep] [--timeout <ms>]
 * Exit: 0 all checks passed; 1 a check failed or the instance could not boot.
 */
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = process.env.SA_VERIFY_BUNDLE || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const acceptance = argv.includes('--acceptance')
const keep = argv.includes('--keep')
const modelAuth = argv.includes('--model-auth')
if (acceptance && (!modelAuth || !argv.includes('--ego'))) throw new Error('--acceptance requires --model-auth --ego')
if (keep && modelAuth) throw new Error('--model-auth cannot be combined with --keep')
const timeoutArg = argv.indexOf('--timeout')
const TOTAL_TIMEOUT = timeoutArg >= 0 ? Number(argv[timeoutArg + 1]) || 240_000 : 240_000
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const log = message => console.log(`[isolated-verify] ${message}`)

class CheckFailure extends Error {}

function fail(message) {
  throw new CheckFailure(message)
}

async function tail(command, args, { env, cwd, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const collect = chunk => { output = (output + chunk.toString()).slice(-8_000) }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${command} timed out after ${timeoutMs}ms\n${output}`)) }, timeoutMs)
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('exit', code => {
      clearTimeout(timer)
      if (code === 0) resolve(output)
      else reject(new Error(`${command} ${args.join(' ')} exited ${code}\n${output}`))
    })
  })
}

function resolveCli() {
  const electron = process.env.DSH_NODE_EXECUTABLE
  const installDir = process.env.DSH_INSTALL_DIR
  if (electron && installDir) {
    return { command: electron, args: args => [path.join(installDir, 'lib/bin.js'), ...args], via: 'env' }
  }
  const appBundle = ['/Applications/DeepSeek Harness.app', path.join(process.env.HOME || '', 'Applications/DeepSeek Harness.app')]
    .find(candidate => existsSync(path.join(candidate, 'Contents/MacOS/DeepSeek Harness')))
  if (appBundle) {
    // The install dir lives inside app.asar: node's fs cannot see bin.js there, but Electron (ELECTRON_RUN_AS_NODE=1)
    // can, so only the outer bundle executable is probed.
    const install = path.join(appBundle, 'Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh')
    return { command: path.join(appBundle, 'Contents/MacOS/DeepSeek Harness'), args: args => [path.join(install, 'lib/bin.js'), ...args], via: 'app-bundle' }
  }
  return { command: 'dsh', args: args => args, via: 'path' }
}

async function fetchJson(url, init) {
  const response = await fetch(url, init)
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`)
  return response.json()
}

async function main() {
  if (!existsSync(path.join(repoRoot, 'package.json'))) fail(`not a plugin checkout: ${repoRoot}`)

  // Locate the dsh CLI. The GUI process hands us an Electron binary that behaves as node when ELECTRON_RUN_AS_NODE=1;
  // it can read lib/bin.js inside app.asar, which plain fs checks cannot (so do not pre-check existence). When the
  // gate runs from the executor the DSH_* env vars may be absent, so fall back to the installed macOS app bundle,
  // then to a `dsh` binary on PATH.
  const cli = resolveCli()
  const useElectron = cli.via !== 'path'
  const cliCommand = cli.command
  const cliArgs = cli.args
  log(`dsh cli via ${cli.via}`)
  const childEnv = (home, extra = {}) => {
    const env = { ...process.env }
    for (const key of ['DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_WEB_URL', 'DSH_SESSION_ID', 'DSH_SHELL']) delete env[key]
    return { ...env, ...(useElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {}), DSH_HOME: home, ...extra }
  }
  const runCli = (args, { home, cwd = repoRoot, timeoutMs = 180_000 } = {}) =>
    tail(cliCommand, cliArgs(args), { env: childEnv(home), cwd, timeoutMs })

  const root = await mkdtemp(path.join(tmpdir(), 'sa-isolated-'))
  const home = path.join(root, 'home')
  const state = path.join(root, 'state')
  const profile = `iso-${path.basename(root).slice(-6)}`
  const servers=[]
  let child
  const cleanup = async () => {
    for(const server of servers) server.close()
    for (const proc of [child]) {
      if (!proc || proc.exitCode !== null) continue
      proc.kill('SIGTERM')
      await sleep(1_500)
      if (proc.exitCode === null) proc.kill('SIGKILL')
    }
    if (!keep) await rm(root, { recursive: true, force: true })
  }
  const guard = setTimeout(() => { cleanup().finally(() => { console.error(`[isolated-verify] FAIL total timeout (${TOTAL_TIMEOUT}ms)`); process.exit(1) }) }, TOTAL_TIMEOUT)
  guard.unref?.()

  try {
    await mkdir(home, { recursive: true })
    if (modelAuth) {
      const source = process.env.DSH_EXISTING_AUTH_FILE || path.join(process.env.HOME || '', '.dsh', '.credentials.yaml')
      const dest = path.join(home, '.credentials.yaml')
      const code = `import os,sys,yaml\nsource,dest=sys.argv[1:]\nwith open(source) as handle: records=yaml.safe_load(handle).get('records',{})\nallowed=('deepseek-account-platform/default','deepseek-account-platform/device')\nchosen={name:records[name] for name in allowed if name in records}\nif 'deepseek-account-platform/default' not in chosen: raise SystemExit('DeepSeek account credential unavailable')\nfd=os.open(dest,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)\nwith os.fdopen(fd,'w') as handle: yaml.safe_dump({'version':1,'records':chosen,'refs':{}},handle,allow_unicode=True)\n`
      await tail('python3', ['-c', code, source, dest], { cwd: repoRoot, timeoutMs: 10_000 })
      log('imported only existing DeepSeek account authentication into the isolated home')
    }
    log(`repo ${repoRoot}`)
    log(`profile ${profile} in ${home}`)

    log('create throw-away profile from the web template')
    await runCli(['--profile', profile, '--from-default-profile', 'web', '--dump-config'], { home })

    log('link bundle into the profile')
    await runCli(['plugin', '--profile', profile, 'add', repoRoot], { home })

    if (acceptance) {
      const dump = await runCli(['--profile', profile, '--dump-config'], { home })
      if (!dump.includes('superagent-panel') || /did not activate|skipping.*superagent/i.test(dump)) fail('bundle missing in dump')
      log('PASS L2 profile composition')
    }
    let boot,authCookie
    const startHost=async()=>{
      log('boot isolated DSH (random port, state dir isolated)')
      child = spawn(cliCommand, cliArgs(['--profile', profile, '--no-open', '--port', '0']),
        { cwd: repoRoot, env: childEnv(home, { DSH_SUPERAGENT_STATE_DIR: state }), stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      const booted = new Promise((resolve, reject) => {
        const onData = chunk => {
          output += chunk.toString()
          const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)\/\?token=([^\s]+)/)
          if (match) resolve({ url: match[0], port: Number(match[1]), token: match[2] })
        }
        child.stdout.on('data', onData)
        child.stderr.on('data', onData)
        child.on('exit', code => reject(new Error(`dsh exited ${code} before printing a URL\n${output.slice(-2_000)}`)))
        setTimeout(() => reject(new Error(`dsh printed no URL within 90s\n${output.slice(-2_000)}`)), 90_000).unref?.()
      })
      boot = await booted
      log(`port ${boot.port}`)

      // The Host protects its API with a browser auth cookie: exchanging the boot token sets it (303 + Set-Cookie).
      authCookie=undefined
      try {
        const login = await fetch(boot.url, { redirect: 'manual' })
        const setCookie = login.headers.get('set-cookie')
        if (setCookie) authCookie = setCookie.split(';')[0]
      } catch {}
      log(`auth cookie via boot token: ${authCookie ? 'yes' : 'no'}`)

    }
    await startHost()
    log('check the Host API answers and its state dir is isolated')
    const config = await fetchJson(`${boot.url.split('/?')[0]}/superagent/api/engine/config`,
      { headers: { 'x-superagent-request': '1', ...(authCookie ? { Cookie: authCookie } : {}) } })
    if (config.exists !== false) fail(`isolated state dir is not empty (exists=${config.exists}, file=${config.file})`)
    if (config.enabled !== false) fail(`live engine unexpectedly enabled in the isolated state (enabled=${config.enabled})`)
    log(`config file=${config.file} exists=${config.exists} enabled=${config.enabled}`)

    if (acceptance || argv.includes('--workflow') || argv.includes('--business')) {
      if (path.dirname(config.file) !== state) fail('state outside isolated directory')
      const request = async (route, body) => {
        const response = await fetch(boot.url.split('/?')[0] + '/superagent/api/engine/' + route, {
          method: body ? 'POST' : 'GET',
          headers: { 'x-superagent-request': '1', ...(authCookie ? { Cookie: authCookie } : {}),
            'Content-Type': 'application/json' },
          ...(body ? { body: JSON.stringify(body) } : {}),
        })
        const result = await response.json()
        if (!response.ok) fail(route + ' ' + response.status + ' ' + result.error)
        return result
      }
      if(acceptance || argv.includes('--business')){
        if(!modelAuth) fail('business requires --model-auth')
        const {businessFixtures}=await import('./isolated-business.mjs')
        const verify=await businessFixtures({root,state,tail,request,config,servers,log,acceptance})
        await writeFile(path.join(root,'browser-url'),boot.url,{mode:0o600})
        log('ego browser URL file '+path.join(root,'browser-url'))
        if(argv.includes('--ego')) while(!await readFile(path.join(root,'ready'),'utf8').catch(()=>'')) await sleep(500)
        const ids = await verify()
        if (acceptance) {
          const {auditAcceptance} = await import('./isolated-acceptance.mjs')
          const before = await auditAcceptance(state, ids)
          const patch = path.join(home, 'profiles', profile, 'cordis.patch.yml')
          for (const stateDir of [path.join(root, 'reload-probe'), state]) {
            await writeFile(patch, JSON.stringify([{ id: 'superagent-panel', config: { stateDir } }]))
            for(let i=0; ;i++){
              await sleep(500)
              if ((await request('config').catch(()=>null))?.file === path.join(stateDir,'live.json')) break
              if (i>40 || child.exitCode !== null) fail('hot reload failed')
            }
          }
          const {goals}=await request('goals')
          if (!ids.every(id=>goals.some(g=>g.id===id))) fail('missing after reload')
          if (before !== await auditAcceptance(state, ids)) fail('workflow evidence changed after reload')
          log('PASS hot reload '+ids.join(','))
          while(!await readFile(path.join(root,'finish'),'utf8').catch(()=>'')) await sleep(500)
        }
        return
      }
      const fixtures = []
      for (const [index, branch, file, contents] of [
        [0, 'release/next', 'guide.md', '# Reference\nState must be ready.\n'],
        [1, 'main', 'object.json', '{"object":{"state":"settled"}}\n'],
      ]) {
        const directory = path.join(root, 'project-' + (index + 1))
        await mkdir(directory)
        await tail('git', ['init', '-qb', branch], { cwd: directory })
        await writeFile(path.join(directory, file), contents)
        await tail('git', ['add', file], { cwd: directory })
        await tail('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture'], { cwd: directory })
        await tail('git', ['remote', 'add', 'origin', directory], { cwd: directory })
        const commit = (await tail('git', ['rev-parse', 'HEAD'], { cwd: directory })).trim()
        const objective = index === 0
          ? 'Verify guide.md contains the heading "# Reference" and states "State must be ready."'
          : 'Verify object.json contains an object whose state is exactly "settled".'
        fixtures.push({ id: 'isolated-' + (index + 1), directory, branch, file, contents, commit, objective })
      }
      const repos = fixtures.map(item => ({ id: item.id, name: item.id, repo: item.directory,
        baseBranch: item.branch, workflow: { enabled: true } }))
      await writeFile(config.file, JSON.stringify({ enabled: false, defaultRepo: repos[0].id, repos,
        octo: { watchChatIds: [] }, executor: { enabled: false } }), { mode: 0o600 })
      const goals = []
      for (const item of fixtures) {
        const before = await tail('git', ['status', '--porcelain', '-uall'], { cwd: item.directory })
        const { draft } = await request('goals/draft', { repo: item.id, objective: item.objective,
          acceptanceOnly: true, env: 'test' })
        if (draft.plan?.template !== 'acceptance-only' ||
          JSON.stringify(draft.plan.nodes.map(node => node.id)) !== JSON.stringify(['confirm-contract', 'plan-freeze', 'verify-readonly', 'review-evidence', 'validate-acs']))
          fail('read-only workflow graph differs for ' + item.id)
        const { goal } = await request('goals', { draft })
        const workflow = JSON.parse(await readFile(path.join(state, 'workflow', goal.id, 'state.json'), 'utf8'))
        if (goal.projection?.state === 'done' || workflow.template?.id !== 'acceptance-only'
          || workflow.nodes.map(node => node.id).join(',') !== draft.plan.nodes.map(node => node.id).join(','))
          fail('goal was not opened on the frozen plan for ' + item.id)
        if ((await tail('git', ['rev-parse', 'HEAD'], { cwd: item.directory })).trim() !== item.commit
          || await tail('git', ['status', '--porcelain', '-uall'], { cwd: item.directory }) !== before
          || await readFile(path.join(item.directory, item.file), 'utf8') !== item.contents)
          fail('source project changed for ' + item.id)
        goals.push(goal.id)
        log('PASS read-only draft/open ' + item.id + ' ' + goal.id)
      }
      const view = await request('goals')
      if (!goals.every(id => view.goals.some(goal => goal.id === id))) fail('opened goals missing from projection')
      const patch = path.join(home, 'profiles', profile, 'cordis.patch.yml')
      for (const stateDir of [path.join(root, 'reload-probe'), state]) {
        await writeFile(patch, JSON.stringify([{ id: 'superagent-panel', config: { stateDir } }]))
        let changed = false
        for (let attempt = 0; attempt < 30 && !changed; attempt += 1) {
          await sleep(500)
          changed = (await request('config').catch(() => null))?.file === path.join(stateDir, 'live.json')
        }
        if (!changed || child.exitCode !== null) fail('isolated Host did not hot reload')
      }
      const reloaded = await request('goals')
      if (!goals.every(id => reloaded.goals.some(goal => goal.id === id))) fail('opened goals missing after hot reload')
      const leases = await readdir(path.join(state, 'leases')).catch(error => error?.code === 'ENOENT' ? [] : Promise.reject(error))
      if (leases.length) fail('resource leases remain after read-only open')
      log('PASS two independent projects, hot reload and empty leases in isolated Host')
    }

    if (argv.includes('--ego')) {
      const file = path.join(root, 'browser-url')
      await writeFile(file, boot.url, { mode: 0o600 })
      log(`ego browser URL file ${file}`)
      await new Promise(resolve => process.once('SIGINT', resolve))
      return
    }

    log('PASS Host checks; use --ego for browser verification')
    if (keep) log(`temp dir kept: ${root}`)
    process.exitCode = 0
  } catch (error) {
    console.error(`[isolated-verify] FAIL ${error instanceof Error ? error.message : String(error)}`)
    if (keep) console.error(`[isolated-verify] temp dir kept: ${root}`)
    process.exitCode = 1
  } finally {
    clearTimeout(guard)
    await cleanup()
  }
}

main().catch(error => {
  console.error(`[isolated-verify] FAIL ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
