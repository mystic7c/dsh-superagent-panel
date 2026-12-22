import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'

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


function hold(object,method){
 const original=object[method].bind(object);let enter,release,used=false
 const ready=new Promise(resolve=>{enter=resolve}),gate=new Promise(resolve=>{release=resolve})
 object[method]=async(...args)=>{const result=await original(...args);if(!used){used=true;enter();await gate};return result}
 return{ready,release}
}
const snapshot=async engine=>[await readFile(engine.goals.file,'utf8'),await readFile(engine.state.file,'utf8')]
for(const reload of [false,true])for(const scenario of ['draft-reply','stop-children','confirm-ac','correct-draft'])test(`${scenario}: old group command cannot continue after stop${reload?'/load':''}`,()=>withEngine(async engine=>{
 const config=engine.readConfig().config,client=fakeClient()
 await engine.state.atomic(()=>{})
 let text,barrier
 if(scenario==='correct-draft'){
  await engine.goalDraft({objective:'original draft',repo:'web',scope:['UC-ORD'],chatId:'chat-1'})
  barrier=hold(engine.goals,'noteDraftCorrection');text='不对，因为只改导出'
 }else{
  const opened=await engine.openGoal({draft:{objective:'existing goal',repo:'web',chatId:'chat-1'}})
  if(scenario==='draft-reply'){barrier=hold(engine,'goalDraft');text='目标：新的导出目标 UC-ORD'}
  if(scenario==='stop-children'){
   await engine.state.atomic(state=>{state.tickets.tkt_fixture={id:'tkt_fixture',goalId:opened.id,status:'queued',links:{}}})
   barrier=hold(engine.goals,'stop');text='停'
  }
  if(scenario==='confirm-ac'){barrier=hold(engine,'workflowBindingAt');text='AC-ORD-001 通过 evidence'}
 }
 const pending=engine.handleOperatorCommand(command(text),config,client)
 try{
  await barrier.ready
  engine.stop();if(reload)await engine.load()
  if(reload&&scenario==='correct-draft')await engine.goalDraft({objective:'new lifetime draft',repo:'web',scope:['UC-ORD'],chatId:'chat-1'})
  const before=await snapshot(engine)
  barrier.release();await pending
  assert.equal(client.sent.length,0)
  assert.deepEqual(await snapshot(engine),before)
 }finally{barrier.release()}
}))
for(const reload of [false,true])test(`stopping child tickets cannot cross an engine stop${reload?'/load':''}`,()=>withEngine(async engine=>{
 const goal=await engine.openGoal({draft:{objective:'goal with children',repo:'web',chatId:'chat-1'}})
 // D-06：queued 工单直接在一个事务里收口；只有 working/running 会走 requestStop，用它验证跨引擎停止不写旧快照。
 await engine.state.atomic(state=>{for(const id of ['tkt_first','tkt_second'])state.tickets[id]={id,goalId:goal.id,status:'working',links:{}}})
 const barrier=hold(engine,'requestStop'),pending=engine.stopOpenTickets(goal.id)
 const observed=pending.then(value=>({value}),error=>({error}))
 try{
  await barrier.ready;engine.stop();if(reload)await engine.load()
  const before=await snapshot(engine)
  barrier.release();const result=await observed
  assert.equal(result.error,undefined)
  assert.deepEqual(await snapshot(engine),before)
  // A reload interrupts in-flight working Tickets to `ready`; without a reload the second Ticket stays working.
  assert.equal(engine.state.tickets.tkt_second.status,reload?'ready':'working')
 }finally{barrier.release()}
}))
test('a fresh command after reload still creates and replies to a bound draft',()=>withEngine(async engine=>{
 engine.stop();await engine.load()
 const client=fakeClient()
 assert.equal(await engine.handleOperatorCommand(command('目标：fresh goal UC-ORD'),engine.readConfig().config,client),true)
 assert.equal(engine.goals.drafts().length,1);assert.equal(client.sent.length,1)
}))
test('a current child-stop loop still stops both children and records its activity',()=>withEngine(async engine=>{
 const goal=await engine.openGoal({draft:{objective:'goal children',repo:'web',chatId:'chat-1'}})
 await engine.state.atomic(state=>{for(const id of ['tkt_first','tkt_second'])state.tickets[id]={id,goalId:goal.id,status:'queued',links:{}}})
 assert.deepEqual(await engine.stopOpenTickets(goal.id),['tkt_first','tkt_second'])
 assert.equal(engine.state.tickets.tkt_second.status,'stopped')
 assert.equal(engine.state.tickets.tkt_second.stop.by,'goal-stop')
 assert.equal(engine.state.tickets.tkt_second.stop.mode,'goal-stopped')
 assert.match(engine.goals.get(goal.id).activity.at(-1).text,/2 张/)
}))
