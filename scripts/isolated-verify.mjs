#!/usr/bin/env node
/**
 * Isolated DSH + Chrome headless CDP verification for the Superagent panel.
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
 *   4. real Chrome in headless mode driven over CDP: open the sidebar entry, wait for the panel tabs, assert the
 *      empty state and collect console errors; a screenshot is left in verification/ as evidence.
 *
 * Everything is cleaned up at the end (processes, temp dirs). `--keep` keeps the temp dirs for debugging but still
 * stops the processes. Runs from a git worktree, needs no node_modules, and never reads the developer's state.
 *
 * Pass --inspection to exercise a real Host goal without launching a browser.
 * Usage: node scripts/isolated-verify.mjs [--inspection [--agent]] [--keep] [--timeout <ms>]
 * Exit: 0 all checks passed; 1 a check failed or the instance could not boot.
 */
import {randomUUID,createHash} from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile, readFile, rename, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = process.env.SA_VERIFY_BUNDLE || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const keep = argv.includes('--keep')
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

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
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

function chromeBinary() {
  const candidates = [process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean)
  const found = candidates.find(candidate => existsSync(candidate))
  if (!found) fail('no Chrome/Chromium binary found (set CHROME_PATH)')
  return found
}

async function fetchJson(url, init) {
  const response = await fetch(url, init)
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`)
  return response.json()
}

function cdp(webSocketUrl) {
  const ws = new WebSocket(webSocketUrl)
  const pending = new Map()
  const errors = []
  let nextId = 0
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    if (message.id !== undefined) {
      const entry = pending.get(message.id)
      if (!entry) return
      pending.delete(message.id)
      if (message.error) entry.reject(new Error(`${message.error.message} (${message.error.code})`))
      else entry.resolve(message.result)
      return
    }
    if (message.method === 'Runtime.exceptionThrown') {
      errors.push(String(message.params?.exceptionDetails?.exception?.description
        ?? message.params?.exceptionDetails?.text ?? '').slice(0, 300))
    }
    if (message.method === 'Log.entryAdded' && message.params?.entry?.level === 'error') {
      errors.push(String(message.params.entry.text).slice(0, 300))
    }
  })
  const send = (method, params = {}) => {
    const id = ++nextId
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => { if (pending.delete(id)) reject(new Error(`${method} timed out`)) }, 30_000).unref?.()
    })
  }
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  return { ws, ready, send, evaluate, errors }
}

const PROFILE_TABS = ['驾驶舱', '流水', '成员', '设置']

async function waitForPanel(client) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const opened = await client.evaluate(`(() => {
      const nodes = [...document.querySelectorAll('a, button, [role="tab"], [role="button"], [role="treeitem"]')]
      const pick = nodes.find(node => (node.innerText || '').trim() === '超级智能体')
        || nodes.find(node => (node.innerText || '').includes('超级智能体'))
      if (!pick) return { clicked: false, seen: nodes.map(node => (node.innerText || '').trim()).filter(Boolean).slice(0, 20) }
      pick.click()
      return { clicked: true }
    })()`)
    await sleep(700)
    const panel = await client.evaluate(`(() => {
      const text = document.body ? document.body.innerText : ''
      return { text, length: text.length }
    })()`)
    const tabs = PROFILE_TABS.filter(tab => panel.text.includes(tab))
    if (opened.clicked && tabs.length === PROFILE_TABS.length) return { opened, panel, tabs }
  }
  const seen = await client.evaluate(`(() => (document.body ? document.body.innerText : '').slice(0, 600))()`)
  fail(`panel did not open with all tabs ${PROFILE_TABS.join('/')}; body text:\n${seen}`)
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
  const chromeData = path.join(root, 'chrome')
  const profile = `iso-${path.basename(root).slice(-6)}`
  let child
  let chrome
  let client
  const cleanup = async () => {
    try { client?.ws?.close() } catch {}
    for (const proc of [chrome, child]) {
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
    log(`repo ${repoRoot}`)
    log(`profile ${profile} in ${home}`)

    log('create throw-away profile from the web template')
    await runCli(['--profile', profile, '--from-default-profile', 'web', '--dump-config'], { home })

    log('link this worktree into the profile')
    await runCli(['plugin', '--profile', profile, 'add', repoRoot], { home })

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

    if(process.env.SA_VERIFY_PROJECTS){
      if(path.dirname(config.file)!==state||!argv.includes('--agent'))fail('isolated agent required')
      const projects=JSON.parse(await readFile(process.env.SA_VERIFY_PROJECTS,'utf8'))
      if(projects.length<2||new Set(projects.map(p=>p.repo)).size!==projects.length)fail('distinct repositories required')
      const request=async(route,body)=>{
        const res=await fetch(boot.url.split('/?')[0]+'/superagent/api/engine/'+route,{
          method:body?'POST':'GET',headers:{'x-superagent-request':'1',Cookie:authCookie,'Content-Type':'application/json'},body:JSON.stringify(body)})
        const data=await res.json()
        if(!res.ok)fail(route+' '+res.status+' '+data.error)
        return data
      }
      const goals=[]
      for(const {repo,objective,execution,sessionGrant} of projects){
        const id='project-'+randomUUID().slice(0,8)
        const local=path.join(root,id)
        const snapshot=async cwd=>Promise.all([['rev-parse','HEAD'],['status','--porcelain','-uall'],['worktree','list','--porcelain']].map(args=>tail('git',args,{cwd})))
        const directories=async cwd=>{
          const all=[]
          const scan=async dir=>{
            for(const entry of await readdir(dir,{withFileTypes:true})){
              if(!entry.isDirectory()||entry.name==='.git')continue
              const name=path.join(dir,entry.name)
              all.push(path.relative(cwd,name))
              if(!['node_modules','target','.pnpm-store'].includes(entry.name))await scan(name)
            }
          }
          await scan(cwd)
          return JSON.stringify(all.sort())
        }
        const originalDirs=await directories(repo)
        const before=await snapshot(repo)
        if(before[1])fail('dirty source '+id)
        await tail('git',['clone','--local','--no-hardlinks','--single-branch','--',repo,local],{cwd:root})
        const baseline=await snapshot(local)
        if(baseline[0]!==before[0]||baseline[1])fail('candidate drift')
        const port=await freePort()
        const service={...execution.service,port,start:execution.service.start.map(arg=>arg==='{port}'?String(port):arg)}
        const item={id,name:id,repo:local,baseBranch:'HEAD',workflow:{enabled:true,template:'change',execution:{...execution,service}}}
        const authorizeChanges=Boolean(execution.changes)
        if(service.origin||(authorizeChanges&&(!sessionGrant?.changes?.length||process.env.SA_VERIFY_MUTATIONS!=='1')))fail('missing local mutation authorization')
        await writeFile(config.file,JSON.stringify({enabled:false,defaultRepo:id,repos:[item],octo:{watchChatIds:[]},executor:{enabled:false}}))
        if(sessionGrant){
          if(!execution.session||sessionGrant.commit!==baseline[0].trim())fail('invalid authorization')
          await writeFile(path.join(state,'session-'+createHash('sha256').update(JSON.stringify([id,execution.session])).digest('hex')+'.json'),JSON.stringify({...sessionGrant,repo:id,directory:local,service,
            credential:execution.session,expires:Date.now()+300000}),{mode:0o600,flag:'wx'})
        }
        const {draft}=await request('goals/draft',{repo:id,objective,env:'uat',planWithAgent:true,authorizeChanges})
        const {goal}=await request('goals',{draft})
        const proof=goal.inspection
        if(goal.state!=='done'||!proof?.released||!proof.restored||proof.commit!==baseline[0].trim()||
          !proof.observations.every(row=>row.passed&&row.agent?.turns===2))fail('inspection '+JSON.stringify([goal.state,proof.failedStage??proof.stage,proof.failureKind,proof.error,proof.result,proof.restored,proof.released,proof.observations?.map(r=>[r.status,r.passed,r.expected?.slice(0,8),r.sha256?.slice(0,8)])]))
        if(JSON.stringify(before)!==JSON.stringify(await snapshot(repo))||JSON.stringify(baseline)!==JSON.stringify(await snapshot(local)))fail('repository drift')
        if(originalDirs!==await directories(repo))fail('source directory drift')
        goals.push(goal.id)
        log('PASS project '+JSON.stringify({id,goal:goal.id,commit:proof.commit,model:proof.proposal.model,manifest:proof.manifest,changes:proof.changes?.map(c=>c.state)}))
      }
      const verify=async()=>{
        const view=await request('goals')
        for(const id of goals){
          const result=view.goals.find(g=>g.id===id)?.projection
          if(!result?.recap?.complete||result.recap.verified!==result.recap.conditions.length)fail('recap incomplete '+id)
        }
        const inbox=await request('inbox')
        if(view.queue.length||inbox.items.length||inbox.mergedReminders.length||(await readdir(path.join(state,'leases'))).length)fail('residual resources')
      }
      await verify()
      const patch=path.join(home,'profiles',profile,'cordis.patch.yml')
      for(const stateDir of [path.join(root,'reload-probe'),state]){
        await writeFile(patch,JSON.stringify([{id:'superagent-panel',config:{stateDir}}]))
        let changed=false
        for(let i=0;i<30&&!changed;i++){
          await sleep(500)
          const current=await request('config').catch(()=>null)
          changed=current?.file===path.join(stateDir,'live.json')
        }
        if(!changed||child.exitCode!==null)fail('hot reload not confirmed')
      }
      await verify()
      log('PASS hot reload, original reports, clean queue/inbox/reminders/leases')
      return
    }

    if(argv.includes('--inspection')) {
      if(path.dirname(config.file)!==state) fail('state outside isolated directory')
      const fixture=path.join(root,'fixture')
      await mkdir(fixture)
      const git=(...args)=>tail('git',args,{cwd:fixture})
      await git('init','-qb','release/next')
      const secured=argv.includes('--agent')&&process.env.SA_VERIFY_AUTH==='1'
      const creating=secured&&process.env.SA_VERIFY_CREATE==='1'
      const finished=c=>creating&&c.path==='/selection'?c.state==='retained'&&c.receipt==='obj_17':c.state==='restored'
      const sample='reference,amount\nD-01,1\n'
      const target=secured?createHash('sha256').update(sample).digest('hex'):'first'
      await writeFile(path.join(fixture,'server.cjs'),`
        const secured=${secured}
        const creating=${creating}
        let token
        const target=${JSON.stringify(target)}
        const data={'/config':['off',1],'/selection':['none',1]}
        require('http').createServer(async(q,r)=>{
          if(secured&&q.url==='/login'&&q.method==='POST'){
            let text=''
            for await(const chunk of q)text+=chunk
            if(JSON.parse(text).password!=='fixture-pass')return r.writeHead(401).end()
            token=require('node:crypto').randomUUID()
            return r.end(JSON.stringify({token}))
          }
          if(secured&&q.url!=='/'&&(!token||q.headers.authorization!=='Bearer '+token))return r.writeHead(403).end()
          if(secured&&q.url==='/logout'){
            token=null
            return r.end(JSON.stringify({ok:data['/config'][1]===3 && data['/selection'][1]===(creating?2:3)}))
          }
          if(creating&&q.url==='/selection/obj_17'&&q.method==='GET'&&data['/selection'][1]===2)
            return r.end(JSON.stringify({record:{id:'obj_17',state:'accepted'}}))
          if(creating&&q.url==='/selection'){
            if(q.method!=='POST'||q.headers['if-match']||data[q.url][1]!==1)return r.writeHead(409).end()
            const form=await new Response(q,{headers:{'content-type':q.headers['content-type']}}).formData()
            if(form.get('note')!=='isolated'||await form.get('document').text()!==${JSON.stringify(sample)})return r.writeHead(400).end()
            data[q.url]=[target,2]
            return r.writeHead(202).end(JSON.stringify({result:{id:'obj_17'}}))
          }
          const row=data[q.url]
          if(!row){
            if(q.url==='/summary')return r.end(data['/config'][1]===2 && data['/selection'][1]===2?'once':'unexpected')
            const ready=data['/config'][0]==='on' && data['/selection'][0]===target
            return r.end(q.url==='/shipment/1'?JSON.stringify({shipment:{state:ready?'settled':'hidden'}}):'hello')
          }
          const tag=()=>JSON.stringify(String(row[1]))
          if(q.method==='PUT'||q.method==='POST'){
            if(q.headers['if-match']!==tag()||!q.headers['idempotency-key']){r.writeHead(412);return r.end()}
            let body=''
            for await(const c of q)body+=c
            if(secured&&q.url==='/selection'&&row[1]===1){
              if(q.method!=='POST')return r.writeHead(405).end()
              const form=await new Response(body,{headers:{'content-type':q.headers['content-type']}}).formData()
              const file=form.get('document')
              if(file.name!=='example.csv')return r.writeHead(400).end()
              body=require('node:crypto').createHash('sha256').update(await file.text()).digest('hex')
            }
            row[0]=body
            row[1]++
            row[2]=q.headers['idempotency-key']
            if(q.url==='/selection' && row[1]===2)return r.destroy()
          }
          r.setHeader('ETag',tag())
          if(row[2])r.setHeader('Idempotency-Key',row[2])
          r.end(row[0])
        }).listen(+process.env.SERVER_PORT,'127.0.0.1')`)
      await writeFile(path.join(fixture,'requirements.md'),'Shipment readiness requires enabling /config and selecting first via /selection exactly once. The objective specifies the required shipment state. The summary must equal once.')
      await git('add','.')
      await git('-c','user.name=test','-c','user.email=test@example.org','commit','-qm','fixture')
      await git('remote','add','origin',fixture)
      const port=await freePort()
      const repo={id:'fixture',name:'fixture',repo:fixture,baseBranch:'release/next',
        gitlab:{baseUrl:'https://example.invalid',project:'local/fixture',targetBranch:'release/next'},
        workflow:{enabled:true,template:'change',execution:{profiles:{default:{backend:'dsh'}},service:{port,start:['node','server.cjs']}}}}
      const agent=argv.includes('--agent')
      if(agent) {
        repo.workflow.execution.agentReview=true
        repo.workflow.execution.assistance={mode:'on-demand',approval:'policy',roles:['role-builtin-reviewer','role-builtin-investigator'],timeoutMinutes:3}
        repo.workflow.execution.planning={sources:[{git:'requirements.md'}],observations:[
          {path:'/shipment/1',field:'shipment.state',description:'shipment state'},
          {path:'/summary',field:'',description:'activation summary'}
        ]}
        repo.workflow.execution.changes=[{phase:'prepare',path:'/config',value:'on'},{phase:'execute',path:'/selection',value:target,...(creating?{retainReason:'isolated audit'}:{})}]
        repo.workflow.execution.resources={credentials:['fixture-reader']}
        if(secured){
          repo.workflow.execution.session='fixture-reader'
          await writeFile(path.join(root,'pw'),'fixture-pass',{mode:0o600})
          await writeFile(path.join(root,'sample'),sample,{mode:0o600})
        }

      }
      for(const backend of agent?['claude']:['claude','codex']){
        repo.workflow.execution.profiles.default.backend=backend
        const configure=()=>writeFile(config.file,JSON.stringify({enabled:false,defaultRepo:'fixture',repos:[repo],octo:{watchChatIds:[]},executor:{enabled:false}}))
        await configure()
        const request=async(route,body)=>{
          const response=await fetch(boot.url.split('/?')[0]+'/superagent/api/engine/'+route,{
            method:body?'POST':'GET',headers:{'x-superagent-request':'1',Cookie:authCookie,'Content-Type':'application/json'},body:JSON.stringify(body)})
          const data=await response.json()
          if(!response.ok)throw Error(route+' '+response.status+' '+data.error)
          return data
        }
        const permit=async()=>{
          if(!secured)return
          await writeFile(path.join(state,'session-'+createHash('sha256').update(JSON.stringify([repo.id,repo.workflow.execution.session])).digest('hex')+'.json'),JSON.stringify({
            repo:repo.id,commit:(await git('rev-parse','HEAD')).trim(),directory:fixture,service:repo.workflow.execution.service,credential:'fixture-reader',subject:'test',expires:Date.now()+300000,
            login:'/login',logout:'/logout',userKey:'username',passwordKey:'password',file:path.join(root,'pw'),
            tokenField:'token',logoutField:'ok',logoutValue:true,reads:repo.workflow.execution.planning.observations,
            changes:repo.workflow.execution.changes,uploads:[{path:'/selection',file:path.join(root,'sample'),name:'example.csv',field:'document',method:'POST',
              ...(creating?{fields:{note:'isolated'},creation:{id:'result.id',confirmId:'record.id',detail:'/selection/{id}',verify:[{field:'record.state',equals:'accepted'}]}}:{})}]
          }),{mode:0o600,flag:'wx'})
        }
        await permit()
        const {draft}=await request('goals/draft',{repo:'fixture',objective:'Verify shipment state settled and the activation summary using both required changes. Require two independent verifications (one per check) and coordinator synthesis.',env:'uat',authorizeChanges:agent,...(agent?{planWithAgent:true}:{expectedBody:'hello'})})
        if(agent){
          if(!draft.plan.proposal?.model||draft.plan.checks[0].expected!=='settled'||draft.plan.checks[1].expected!=='once'||draft.plan.changes?.length!==2)fail('planner output incorrect')
          log('PASS autonomous planning '+draft.plan.proposal.model)
          if(draft.plan.nodes.map(n=>n.id).join(',')!=='start,preflight,prepare,execute,review,review-2,restore,release')fail('invalid plan')
          if(await request('goals',{draft:{...draft,authorizeChanges:false}}).then(()=>true,()=>false))fail('missing approval accepted')
        }
        const opening=request('goals',{draft})
        opening.catch(()=>{})
        let inflight
        if(agent&&process.env.SA_VERIFY_INFLIGHT==='1'){
          const dir=path.join(state,'inspections')
          for(let n=0;n<900&&!inflight;n++){
            await sleep(100)
            for(const id of await readdir(dir).catch(()=>[])){
              const book=await readFile(path.join(dir,id,'changes.json'),'utf8').then(JSON.parse).catch(()=>null)
              if(book?.rows.length===2&&book.rows.every(r=>r.state==='applied'||(creating&&r.state==='retained'))&&!book.released)inflight=book
            }
          }
          if(!inflight)fail('missing applied checkpoint')
          for(const stateDir of [path.join(root,'flight-probe'),state]){
            await writeFile(path.join(home,'profiles',profile,'cordis.patch.yml'),JSON.stringify([{id:'superagent-panel',config:{stateDir}}]))
            let changed=false
            for(let n=0;n<240&&!changed;n++){
              await sleep(500)
              changed=(await request('config').catch(()=>null))?.file===path.join(stateDir,'live.json')
            }
            if(!changed||child.exitCode!==null)fail('inflight reload failed')
          }
        }
        const {goal}=await opening
        if(inflight){
          const book=JSON.parse(await readFile(path.join(state,'inspections',goal.id,'changes.json'),'utf8'))
          const current=(await request('goals')).goals.find(g=>g.id===goal.id)
          if(current?.projection?.state!=='done'||inflight.goal!==goal.id||!book.released||
            inflight.rows.some((r,i)=>!r.key||r.key!==book.rows[i]?.key||!finished(book.rows[i])))fail('reload lost original goal')
          log('PASS reload during applied changes, original receipts restored')
        }
        if(agent && (goal.inspection.observations?.length!==2||!goal.inspection.observations.every(r=>r.agent?.turns===2&&r.passed)||(!creating&&!goal.inspection.changes?.some(r=>r.uncertain))||!goal.inspection.restored||goal.inspection.changes?.length!==2||goal.inspection.changes.some(c=>!finished(c))))fail('restoration unproven '+JSON.stringify(goal.inspection))
        if(agent) log('agent proof '+JSON.stringify(goal.inspection))
        if((agent && goal.inspection.agent?.turns!==2)||goal.state!=='done'||!goal.inspection.released||goal.inspection.plan!==draft.plan.digest||
          (await git('worktree','list')).trim().split('\n').length!==1||(await git('status','--porcelain')).trim()) fail('probe not clean')
        const replay=await request('goals',{draft}).then(()=>true,()=>false)
        if(replay) fail('duplicate consumed twice')
        if(agent){
          const team=goal.inspection.help
          if(team?.level!=='L2'||team.members.length!==2||!team.answer?.passed||team.state!=='returned'||team.coordinator?.state!=='returned'||team.members.some(m=>m.state!=='returned'))fail('L2 incomplete')
          const again=await request('goal/'+goal.id+'/action',{action:'goal.reconcile'})
          if(!again.ok||again.goal?.projection?.state!=='done')fail('report recheck '+JSON.stringify(again).slice(0,300))
          log('PASS L2 synthesis, parent return and report recheck')
          repo.workflow.execution.assistance.mode='specialist'
          await configure()
          await permit()
          const negative=await request('goals/draft',{repo:'fixture',objective:'Verify shipment state pending and the activation summary using both required changes. Require only one independent specialist check of shipment state. No synthesis.',env:'uat',authorizeChanges:true,planWithAgent:true})
          const {goal:denied}=await request('goals',{draft:negative.draft})
          const proof=denied.inspection
          log('negative proof '+JSON.stringify(proof))
          if(proof.help?.level!=='L1'||proof.help.state!=='returned'||proof.help.answer?.passed!==false||proof.help.coordinator)fail('L1 incomplete')
          log('PASS L1 independent negative finding and return')
          if(!denied.stopped || denied.state==='done'||proof.result!=='failed'||proof.agent?.result!=='failed'||
            proof.sha256!==goal.inspection.sha256||proof.plan===goal.inspection.plan||!proof.released||!proof.restored||proof.changes.some(c=>!finished(c))||
            (await git('worktree','list')).trim().split('\n').length!==1||(await git('status','--porcelain')).trim())
            fail('negative inspection did not reject and release')
          log('PASS negative inspection and resource reuse')
          repo.workflow.execution.assistance.mode='off'
          await configure()
          await permit()
          const standard=await request('goals/draft',{repo:'fixture',objective:'Verify shipment state settled and the activation summary using both required changes. Standard check.',env:'uat',authorizeChanges:true,planWithAgent:true})
          const {goal:ordinary}=await request('goals',{draft:standard.draft})
          if(ordinary.inspection.help||ordinary.state!=='done'||!ordinary.inspection.restored||!ordinary.inspection.released||
             !ordinary.inspection.observations.every(row=>row.agent.turns===2&&row.passed))fail('standard verification failed')
          if(creating)log('PASS authenticated multipart creation, business receipt readback, retained record and restored setting')
          else if(secured)log('PASS authenticated conditional upload, lost reply recovery and logout after restoration')
          log('PASS real agent standard verification with assistance disabled')
          const verifyClosed=async()=>{
            const view=await request('goals')
            const inbox=await request('inbox')
            if(view.queue.length||inbox.items.length||inbox.mergedReminders.length||(await readdir(path.join(state,'leases'))).length)fail('residual resources')
            const {instances}=await request('instances')
            const {collaborations}=await request('collaborations')
            if(instances.some(i=>i.status!=='exited')||collaborations.some(c=>c.status!=='closed'))fail('residual instance or collaboration')
            const plain=view.goals.find(row=>row.id===ordinary.id)?.projection
            if(plain?.state!=='done'||plain.inspection.help)fail('standard projection changed')
            for(const id of [goal.id,denied.id]){
              const projection=view.goals.find(row=>row.id===id)?.projection
              if(projection?.inspection?.help?.state!=='returned'||!projection.inspection.released||!projection.inspection.restored||
                (id===goal.id?projection.state!=='done':projection.inspection.result!=='failed'))fail('projection mismatch '+id)
            }
          }
          await verifyClosed()
          const file=path.join(state,'inspections',goal.id,'proof',goal.inspection.manifest[0]+'.json')
          await rename(file,file+'.held')
          const recheck=async()=> (await request('goal/'+goal.id+'/action',{action:'goal.reconcile'})).goal.projection
          if((await recheck()).inspection.error!=='evidence-invalid')fail('missing evidence accepted')
          await rename(file+'.held',file)
          if((await recheck()).state!=='done')fail('original proof not recovered')
          const exited=new Promise(resolve=>child.once('exit',resolve))
          child.kill('SIGTERM')
          await exited
          await startHost()
          await verifyClosed()
          log('PASS missing evidence, original report, clean queue/inbox/reminders/leases after restart')
        }
        log('PASS '+backend+' isolated branch inspection '+goal.inspection.status+' released='+goal.inspection.released)
      }
      log('PASS Host inspections')
      return
    }

    log('start headless Chrome and drive the real UI over CDP')
    const chromePort = await freePort()
    const chromePath = chromeBinary()
    chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${chromeData}`, `--remote-debugging-port=${chromePort}`, '--window-size=1280,900', 'about:blank'],
      { stdio: ['ignore', 'ignore', 'pipe'] })
    let chromeReady = false
    for (let attempt = 0; attempt < 60 && !chromeReady; attempt += 1) {
      try { await fetchJson(`http://127.0.0.1:${chromePort}/json/version`); chromeReady = true }
      catch { await sleep(500) }
    }
    if (!chromeReady) fail('Chrome did not expose a CDP port within 30s')
    const target = await fetchJson(`http://127.0.0.1:${chromePort}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' })
    client = cdp(target.webSocketDebuggerUrl)
    await client.ready
    await client.send('Runtime.enable')
    await client.send('Log.enable')
    await client.send('Page.enable')
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await client.send('Page.navigate', { url: boot.url })
    await sleep(4_000)
    const { opened, panel, tabs } = await waitForPanel(client)

    if (!panel.text.includes('超级智能体')) fail('panel heading missing from the rendered body')
    const emptyGoalAction = await client.evaluate('Boolean(document.querySelector(".sa-ck-empty .sa-ck-empty-actions button"))')
    if (!emptyGoalAction) fail('the empty cockpit is missing its goal creation action')
    const relevantErrors = client.errors.filter(error =>
      !/favicon\.ico|Failed to load resource: the server responded with a status of 404/i.test(error))
    if (relevantErrors.length > 0) fail(`console errors in the rendered panel (${relevantErrors.length}):\n${relevantErrors.slice(0, 5).join('\n')}`)

    const shot = await client.send('Page.captureScreenshot', { format: 'png' })
    const evidenceDir = path.join(repoRoot, 'verification')
    await mkdir(evidenceDir, { recursive: true })
    const screenshot = path.join(evidenceDir, 'isolated-verify-latest.png')
    await writeFile(screenshot, Buffer.from(shot.data, 'base64'))

    log(`panel opened by clicking the sidebar entry (clicked=${opened.clicked})`)
    log(`tabs present: ${tabs.join('/')}`)
    log(`console errors: ${client.errors.length}`)
    log(`screenshot ${screenshot}`)
    log('PASS')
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
