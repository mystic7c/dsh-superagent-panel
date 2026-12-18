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
        ...(workflow ? { workflow: { enabled: true, template: 'change' } } : {}) }, {id:'api',repo,verifyMode:'manual',acceptance:'merged'}],
    }, null, 2))
    const engine = new Engine({ stateDir: dir, log: () => {}, deps: {} })
    await engine.load()
    await run(engine, dir)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

const command = (text, overrides = {}) => ({ text, channelId: 'chat-1', channelType: 2, fromUid: 'u1', ...overrides })

const snapshot = async engine => await readFile(engine.goals.file, 'utf8')
for (const text of ['停','AC-ORD-001 通过 evidence','不对，因为只改校验','收到']) for (const binding of ['chat-A', undefined]) test(`${text}: cannot borrow a goal bound to ${binding ?? 'no chat'}`, () => withEngine(async engine => {
  const config=engine.safeConfig().config, client=fakeClient()
  await engine.openGoal({draft:{objective:'other goal',repo:'web',env:'uat',chatId:binding}})
  const before=await snapshot(engine), input=command(text)
  await engine.handleOperatorCommand(input,config,client)
  assert.equal(await snapshot(engine),before)
  assert.equal(input.goalId,undefined)
}))
for (const text of ['开','不对，因为只改校验']) test(`${text}: cannot borrow another chat draft`, () => withEngine(async engine => {
  const config=engine.safeConfig().config, client=fakeClient()
  await engine.goalDraft({objective:'other draft',repo:'web',env:'uat',scope:['UC-ORD'],chatId:'chat-A'})
  const before=await snapshot(engine)
  assert.equal(await engine.handleOperatorCommand(command(text),config,client),true)
  assert.equal(await snapshot(engine),before)
}))
for (const text of ['停','AC-ORD-001 通过 evidence','不对，因为只改校验','收到']) test(`${text}: still acts on the unique same-chat goal`, () => withEngine(async engine => {
  const config=engine.safeConfig().config, client=fakeClient()
  const goal=await engine.openGoal({draft:{objective:'same goal',repo:'web',env:'uat',chatId:'chat-1'}})
  const before=await snapshot(engine), input=command(text)
  assert.equal(await engine.handleOperatorCommand(input,config,client),true)
  assert.equal(input.goalId,goal.id)
  assert.notEqual(await snapshot(engine),before)
}))
test('opening a same-chat draft still works',()=>withEngine(async engine=>{
  const config=engine.safeConfig().config,client=fakeClient()
  await engine.goalDraft({objective:'same draft',repo:'web',env:'uat',scope:['UC-ORD'],chatId:'chat-1'})
  await engine.handleOperatorCommand(command('开'),config,client)
  assert.equal(engine.goals.list().length,1)
  assert.equal(engine.goals.list()[0].chatId,'chat-1')
}))

for (const text of ['停','AC-ORD-001 通过 evidence','不对，因为只改校验','收到']) test(`${text}: ambiguous same-chat goals require an explicit target`,()=>withEngine(async engine=>{
 const config=engine.safeConfig().config,client=fakeClient()
 for(const repo of ['web','api'])await engine.openGoal({draft:{objective:repo,repo,chatId:'chat-1'}})
 const before=await snapshot(engine),input=command(text)
 assert.equal(await engine.handleOperatorCommand(input,config,client),true)
 assert.equal(await snapshot(engine),before)
 assert.equal(input.goalId,undefined)
 assert.match(client.sent.at(-1)?.content??'',/多个|指定/)
}))
test('explicit repository disambiguates same-chat legacy goals',()=>withEngine(async engine=>{
 const config=engine.safeConfig().config,client=fakeClient(),goals=[]
 for(const repo of ['web','api'])goals.push(await engine.openGoal({draft:{objective:repo,repo,chatId:'chat-1'}}))
 const input=command('停',{repoId:'api'})
 await engine.handleOperatorCommand(input,config,client)
 assert.equal(input.goalId,goals[1].id)
 assert.equal(engine.goals.get(goals[0].id).stopped,false)
 assert.equal(engine.goals.get(goals[1].id).stopped,true)
}))
for (const chatId of ['chat-A','chat-1']) test(`stopped goal resume is bound to ${chatId}`,()=>withEngine(async engine=>{
 const config=engine.safeConfig().config,client=fakeClient()
 const goal=await engine.openGoal({draft:{objective:'stopped',repo:'web',chatId}})
 await engine.goals.stop(goal.id)
 const before=await snapshot(engine)
 assert.equal(await engine.handleOperatorCommand(command('开'),config,client),true)
 if(chatId==='chat-A')assert.equal(await snapshot(engine),before)
 else assert.equal(engine.goals.get(goal.id).stopped,false)
}))
test('ambiguous stopped goals are not resumed by a short command',()=>withEngine(async engine=>{
 const config=engine.safeConfig().config,client=fakeClient()
 for(const repo of ['web','api']){const g=await engine.openGoal({draft:{objective:repo,repo,chatId:'chat-1'}});await engine.goals.stop(g.id)}
 const before=await snapshot(engine)
 await engine.handleOperatorCommand(command('开'),config,client)
 assert.equal(await snapshot(engine),before)
 assert.match(client.sent.at(-1)?.content??'',/多个|指定/)
}))

test('an explicit repository cannot open a different repository draft',()=>withEngine(async engine=>{
 const config=engine.safeConfig().config,client=fakeClient()
 await engine.goalDraft({objective:'web draft',repo:'web',scope:['UC-ORD'],chatId:'chat-1'})
 const before=await snapshot(engine)
 await engine.handleOperatorCommand(command('开',{repoId:'api'}),config,client)
 assert.equal(await snapshot(engine),before)
}))
for(const chatId of ['chat-A',undefined,'chat-1'])test(`a correction of a stopped goal is bound to ${chatId??'no chat'}`,()=>withEngine(async engine=>{
 const config=engine.safeConfig().config,client=fakeClient()
 const goal=await engine.openGoal({draft:{objective:'stopped',repo:'web',chatId}})
 await engine.goals.stop(goal.id)
 const before=await snapshot(engine),input=command('不对，因为只改校验')
 assert.equal(await engine.handleOperatorCommand(input,config,client),true)
 if(chatId!=='chat-1')assert.equal(await snapshot(engine),before)
 else {assert.notEqual(await snapshot(engine),before);assert.equal(input.goalId,goal.id);assert.equal(engine.goals.get(goal.id).stopped,true)}
}))
