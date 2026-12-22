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
        ...(workflow ? { workflow: { enabled: true, template: 'change' } } : {}) },{id:'api',repo,verifyMode:'manual',acceptance:'merged'}],
    }, null, 2))
    const engine = new Engine({ stateDir: dir, log: () => {}, deps: {} })
    await engine.load()
    await run(engine, dir)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

const command = (text, overrides = {}) => ({ text, channelId: 'chat-1', channelType: 2, fromUid: 'u1', ...overrides })


for(const entry of ['panel','group'])test(`${entry}: a fresh repeated stop finishes interrupted child stop requests`,()=>withEngine(async engine=>{
 const goal=await engine.openGoal({draft:{objective:'partial stop',repo:'web',chatId:'chat-1'}})
 await engine.goals.stop(goal.id)
 await engine.state.atomic(state=>{state.tickets.tkt_child={id:'tkt_child',goalId:goal.id,status:'queued',links:{}}})
 const client=fakeClient();engine.client=client
 if(entry==='panel')await engine.goalAction(goal.id,'goal.stop')
 else await engine.handleOperatorCommand(command('停'),engine.readConfig().config,client)
 // D-06：未启动的排队子工单直接收口为终态 stopped，不再停在 ready。
 assert.equal(engine.state.tickets.tkt_child.status,'stopped')
 assert.ok(engine.state.tickets.tkt_child.stop?.confirmedAt)
}))
test('an existing in-flight stop request is not recorded twice by the child loop',()=>withEngine(async engine=>{
 const goal=await engine.openGoal({draft:{objective:'existing stop',repo:'web',chatId:'chat-1'}})
 await engine.state.atomic(state=>{state.tickets.tkt_child={id:'tkt_child',goalId:goal.id,status:'working',links:{}}})
 assert.deepEqual(await engine.stopOpenTickets(goal.id),['tkt_child'])
 const before=await readFile(engine.goals.file,'utf8')
 assert.deepEqual(await engine.stopOpenTickets(goal.id),[])
 assert.equal(await readFile(engine.goals.file,'utf8'),before)
}))
test('a stopped goal in another group is never selected for repeated stop reconciliation',()=>withEngine(async engine=>{
 const goal=await engine.openGoal({draft:{objective:'foreign stopped',repo:'web',chatId:'other-chat'}})
 await engine.goals.stop(goal.id)
 await engine.state.atomic(state=>{state.tickets.tkt_child={id:'tkt_child',goalId:goal.id,status:'queued',links:{}}})
 await engine.handleOperatorCommand(command('停'),engine.readConfig().config,fakeClient())
 assert.equal(engine.state.tickets.tkt_child.status,'queued')
}))
test('multiple stopped goals require a specific target before reconciling children',()=>withEngine(async engine=>{
 for(const repo of ['web','api']){const goal=await engine.openGoal({draft:{objective:repo,repo,chatId:'chat-1'}});await engine.goals.stop(goal.id)}
 const client=fakeClient(),before=await readFile(engine.goals.file,'utf8')
 await engine.handleOperatorCommand(command('停'),engine.readConfig().config,client)
 assert.match(client.sent.at(-1)?.content??'',/多个|指定/)
 assert.equal(await readFile(engine.goals.file,'utf8'),before)
}))
test('a current first stop still confirms its queued child exactly once',()=>withEngine(async engine=>{
 const goal=await engine.openGoal({draft:{objective:'normal stop',repo:'web',chatId:'chat-1'}})
 await engine.state.atomic(state=>{state.tickets.tkt_child={id:'tkt_child',goalId:goal.id,status:'queued',links:{}}})
 engine.client=fakeClient()
 await engine.goalAction(goal.id,'goal.stop')
 const first=engine.state.tickets.tkt_child.stop.confirmedAt,count=engine.goals.get(goal.id).activity.length
 await engine.goalAction(goal.id,'goal.stop')
 assert.equal(engine.state.tickets.tkt_child.stop.confirmedAt,first)
 assert.equal(engine.goals.get(goal.id).activity.length,count)
}))
