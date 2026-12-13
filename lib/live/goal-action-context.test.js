import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { injectTicket } from './executor.js'

const SPEC = [
  '## UC-ORD 下单',
  'AC-ORD-001',
  '',
  '| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| AC-ORD-001 | 提交订单 | 正常 | 点击 | 生成订单 | 单测 |',
].join('\n')

/** A fake Octo client: records sends, never touches the network. */
function fakeClient() {
  const sent = []
  return { sent, async sendText(payload) { sent.push(payload) } }
}

async function withEngine(run, { specs = true, workflow = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'engine-goals-'))
  try {
    const repo = join(dir, 'repo')
    await mkdir(join(repo, 'docs/specs/use-cases'), { recursive: true })
    if (specs) await writeFile(join(repo, 'docs/specs/use-cases/orders.md'), SPEC)
    await writeFile(join(dir, 'live.json'), JSON.stringify({
      enabled: false,
      octo: { watchChatIds: ['chat-1'], channelType: 2, allowSenderIds: ['u1'] },
      repos: [{ id: 'web', name: 'Web', repo, verifyMode: 'manual', acceptance: 'merged',
        ...(workflow ? { workflow: { enabled: true, template: 'change' } } : {}) }],
    }, null, 2))
    const engine = new Engine({ stateDir: dir, log: () => {}, deps: {} })
    await engine.load()
    await run(engine, dir)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

const command = (text, overrides = {}) => ({ text, channelId: 'chat-1', channelType: 2, fromUid: 'u1', ...overrides })


function hold(object,method,{before=false}={}){
 const original=object[method].bind(object);let enter,release,used=false
 const ready=new Promise(resolve=>{enter=resolve}),gate=new Promise(resolve=>{release=resolve})
 object[method]=async(...args)=>{if(before&&!used){used=true;enter();await gate};const result=await original(...args);if(!before&&!used){used=true;enter();await gate};return result}
 return{ready,release}
}
function pauseSpec(dir){
 const original=fs.readFile;let enter,release,used=false
 const ready=new Promise(resolve=>{enter=resolve}),gate=new Promise(resolve=>{release=resolve})
 fs.readFile=async(file,...options)=>{if(!used&&String(file)===join(dir,'repo/docs/specs/use-cases/orders.md')){used=true;enter();await gate};return original(file,...options)}
 syncBuiltinESMExports()
 return{ready,release,restore(){release();fs.readFile=original;syncBuiltinESMExports()}}
}
const snapshot=async engine=>[await readFile(engine.goals.file,'utf8'),await readFile(engine.state.file,'utf8')]
for(const action of ['spec.ask','spec.nudge','spec.draft'])for(const change of ['restart','stop-goal','range','repository'])test(`${action}: pending spec read cannot act after ${change}`,()=>withEngine(async(engine,dir)=>{
 const goal=await engine.openGoal({draft:{objective:'pending action goal',repo:'web',chatId:'chat-1'}})
 await engine.state.atomic(()=>{})
 const client=fakeClient();engine.client=client
 const barrier=pauseSpec(dir),pending=engine.goalAction(goal.id,action),observed=pending.then(value=>({value}),error=>({error}))
 try{
  await Promise.race([barrier.ready,observed.then(result=>{throw new Error('action ended before spec read: '+JSON.stringify(result))})])
  if(change==='restart'){engine.stop();await engine.load();engine.client=client}
  if(change==='stop-goal')await engine.goals.stop(goal.id)
  if(change==='range')await engine.goals.setRange(goal.id,{scope:[{uc:'UC-ORD',acIds:['AC-ORD-001']}]},engine.readConfig().config)
  if(change==='repository'){const path=join(dir,'live.json'),config=JSON.parse(await readFile(path,'utf8'));config.repos[0].repo=join(dir,'different-repository');await writeFile(path,JSON.stringify(config))}
  const before=await snapshot(engine)
  barrier.release();const result=await observed
  assert.equal(client.sent.length,0)
  assert.deepEqual(await snapshot(engine),before)
  if(change==='restart')assert.equal(result.value?.skipped,'stopped')
  else assert.equal(result.error?.httpStatus,409)
 }finally{barrier.restore()}
}))
for(const action of ['spec.ask','spec.nudge'])test(`${action}: completed send cannot mark the reopened GoalStore`,()=>withEngine(async engine=>{
 const goal=await engine.openGoal({draft:{objective:'send acknowledgement',repo:'web',chatId:'chat-1'}})
 await engine.state.atomic(()=>{})
 const client=fakeClient();engine.client=client
 const barrier=hold(engine,'sendGoalMessage'),pending=engine.goalAction(goal.id,action),observed=pending.then(value=>({value}),error=>({error}))
 try{
  await barrier.ready;assert.equal(client.sent.length,1)
  engine.stop();await engine.load();const before=await snapshot(engine)
  barrier.release();const result=await observed
  assert.equal(result.value?.skipped,'stopped');assert.equal(result.value?.sent,true)
  assert.deepEqual(await snapshot(engine),before)
 }finally{barrier.release()}
}))
for(const action of ['goal.stop','goal.close'])test(`${action}: committed goal transition cannot continue into a new engine lifetime`,()=>withEngine(async engine=>{
 const goal=await engine.openGoal({draft:{objective:'panel transition',repo:'web',chatId:'chat-1'}})
 await engine.state.atomic(state=>{state.tickets.tkt_child={id:'tkt_child',goalId:goal.id,status:'queued',links:{}}})
 const client=fakeClient();engine.client=client
 const barrier=hold(engine.goals,action==='goal.stop'?'stop':'close'),pending=engine.goalAction(goal.id,action),observed=pending.then(value=>({value}),error=>({error}))
 try{
  await barrier.ready;engine.stop();await engine.load();engine.client=client
  const before=await snapshot(engine)
  barrier.release();const result=await observed
  assert.equal(result.value?.skipped,'stopped');assert.equal(client.sent.length,0)
  assert.deepEqual(await snapshot(engine),before)
 }finally{barrier.release()}
}))
for(const change of ['restart','disable-repository','replace-repository'])test(`injectTicket cannot borrow state after ${change} while Root entry waits`,()=>withEngine(async(engine,dir)=>{
 await engine.state.atomic(()=>{})
 const barrier=hold(engine.state,'atomic',{before:true})
 const pending=injectTicket({engine,title:'修复输入校验',body:'修复：收款单银行账户必填校验',repoId:'web'}),observed=pending.then(value=>({value}),error=>({error}))
 try{
  await barrier.ready
  if(change==='restart'){engine.stop();await engine.load()}
  else{const path=join(dir,'live.json'),config=JSON.parse(await readFile(path,'utf8'));if(change==='disable-repository')config.repos[0].enabled=false;else config.repos[0].repo=join(dir,'replacement');await writeFile(path,JSON.stringify(config))}
  const before=await readFile(engine.state.file,'utf8')
  barrier.release();const result=await observed
  assert.equal(result.error?.httpStatus,409)
  assert.equal(await readFile(engine.state.file,'utf8'),before)
 }finally{barrier.release()}
}))
test('a fresh spec action still sends once and records the confirmed message',()=>withEngine(async engine=>{
 const goal=await engine.openGoal({draft:{objective:'normal action',repo:'web',chatId:'chat-1'}})
 const client=fakeClient();engine.client=client
 const result=await engine.goalAction(goal.id,'spec.ask')
 assert.equal(result.sent,true);assert.equal(client.sent.length,1);assert.ok(engine.goals.get(goal.id).ask)
}))
test('a current manual ticket still persists its selected repository',()=>withEngine(async engine=>{
 const ticket=await injectTicket({engine,title:'修复输入校验',body:'修复：收款单银行账户必填校验',repoId:'web'})
 assert.equal(engine.state.tickets[ticket.id].repoId,'web')
}))
for (const change of ['stop-goal', 'range', 'repository']) test(`a known send cannot mark changed current material after ${change}`, () => withEngine(async (engine, dir) => {
  const goal = await engine.openGoal({ draft: { objective: 'send context', repo: 'web', chatId: 'chat-1' } })
  await engine.state.atomic(() => {})
  const client = fakeClient(); engine.client = client
  const barrier = hold(engine, 'sendGoalMessage'), pending = engine.goalAction(goal.id, 'spec.ask')
  const observed = pending.then(value => ({ value }), error => ({ error }))
  try {
    await barrier.ready; assert.equal(client.sent.length, 1)
    if (change === 'stop-goal') await engine.goals.stop(goal.id)
    if (change === 'range') await engine.goals.setRange(goal.id, { scope: [{ uc: 'UC-ORD', acIds: ['AC-ORD-001'] }] }, engine.readConfig().config)
    if (change === 'repository') { const path = join(dir, 'live.json'), config = JSON.parse(await readFile(path, 'utf8')); config.repos[0].repo = join(dir, 'new-repo'); await writeFile(path, JSON.stringify(config)) }
    const before = await snapshot(engine)
    barrier.release(); const result = await observed
    assert.equal(result.error?.httpStatus, 409)
    assert.match(result.error?.message ?? '', /群消息已发出/)
    assert.deepEqual(await snapshot(engine), before)
  } finally { barrier.release() }
}))
test('an old mark acknowledgement does not append activity to the subsequently changed scope', () => withEngine(async engine => {
  const goal = await engine.openGoal({ draft: { objective: 'mark context', repo: 'web', chatId: 'chat-1' } })
  await engine.state.atomic(() => {})
  const client = fakeClient(); engine.client = client
  const barrier = hold(engine.goals, 'markAsk'), pending = engine.goalAction(goal.id, 'spec.ask'), observed = pending.then(value => ({ value }), error => ({ error }))
  try {
    await barrier.ready
    await engine.goals.setRange(goal.id, { scope: [{ uc: 'UC-ORD', acIds: ['AC-ORD-001'] }] }, engine.readConfig().config)
    const before = await snapshot(engine)
    barrier.release(); const result = await observed
    assert.equal(result.error?.httpStatus, 409)
    assert.deepEqual(await snapshot(engine), before)
    assert.equal(client.sent.length, 1)
  } finally { barrier.release() }
}))
