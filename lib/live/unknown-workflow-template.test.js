import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from './engine.js'
import { normalizeRepo, repoSummary } from './repos.js'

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

for(const template of ['dance','',null,42,{},['change']]) test(`unknown template is preserved for diagnosis: ${JSON.stringify(template)}`,()=>{
 const repo=normalizeRepo({id:'web',repo:'/tmp/web',workflow:{enabled:true,template}},{},0)
 assert.deepEqual(repo.workflow.template,template)
 assert.deepEqual(repoSummary({tokens:{},config:{repos:[]}},repo).workflow.template,template)
})
for(const specs of [true,false]) test(`unknown template rejects new drafts and opens before writing, specs=${specs}`,()=>withEngine(async(engine,dir)=>{
 const path=join(dir,'live.json'),config=JSON.parse(await readFile(path,'utf8'))
 config.repos[0].workflow={enabled:true,template:'dance'}
 await writeFile(path,JSON.stringify(config))
 const loaded=engine.readConfig().config
 const snapshot=()=>readFile(engine.goals.file,'utf8').catch(e=>{if(e.code==='ENOENT')return null;throw e})
 const before=await snapshot(),input={objective:'unknown template goal',repo:'web'}
 for(const act of [()=>engine.goalDraft(input),()=>engine.openGoal({draft:input}),()=>engine.goals.open(input,loaded)]){
   await assert.rejects(act,e=>e.httpStatus===400&&/未知工作流模板.*dance/.test(e.message))
   assert.equal(await snapshot(),before)
   assert.equal(engine.goals.list().length,0)
   assert.equal(engine.goals.drafts().length,0)
   assert.equal(engine.goals.state.next,1)
 }
},{specs}))
for(const template of [undefined,'validation-only','change','investigate-change','converge']) test(`known/default template still opens: ${template??'default'}`,()=>withEngine(async(engine,dir)=>{
 const path=join(dir,'live.json'),config=JSON.parse(await readFile(path,'utf8'))
 config.repos[0].workflow={enabled:true,...template===undefined?{}:{template}}
 await writeFile(path,JSON.stringify(config))
 const opened=await engine.openGoal({draft:{objective:'known template goal',repo:'web'}})
 assert.equal(engine.goals.get(opened.id).workflowRef.template,template??'validation-only')
}))
test('an existing frozen workflow remains readable after an unknown repository template is introduced',()=>withEngine(async(engine,dir)=>{
 const opened=await engine.openGoal({draft:{objective:'known original',repo:'web'}})
 const path=join(dir,'live.json'),config=JSON.parse(await readFile(path,'utf8'))
 config.repos[0].workflow.template='dance'
 await writeFile(path,JSON.stringify(config))
 const before=await readFile(engine.goals.file,'utf8')
 const view=await engine.readGoalsView()
 assert.equal(view.goals[0].id,opened.id)
 assert.equal(engine.goals.get(opened.id).workflowRef.template,'change')
 assert.equal(await readFile(engine.goals.file,'utf8'),before)
},{workflow:true}))

test('an invalid current template cannot consume an existing confirmation draft',()=>withEngine(async(engine,dir)=>{
 const draft=await engine.goalDraft({objective:'pending known goal',repo:'web',scope:['UC-ORD'],chatId:'chat-1'})
 const path=join(dir,'live.json'),config=JSON.parse(await readFile(path,'utf8'))
 config.repos[0].workflow.template='dance'
 await writeFile(path,JSON.stringify(config))
 const before=await readFile(engine.goals.file,'utf8')
 await assert.rejects(()=>engine.openGoal({key:draft.key}),e=>e.httpStatus===400&&/未知工作流模板/.test(e.message))
 assert.equal(await readFile(engine.goals.file,'utf8'),before)
 assert.equal(engine.goals.drafts()[0].key,draft.key)
},{workflow:true}))
test('a disabled workflow retains its invalid setting without selecting workflow semantics',()=>withEngine(async(engine,dir)=>{
 const path=join(dir,'live.json'),config=JSON.parse(await readFile(path,'utf8'))
 config.repos[0].workflow={enabled:false,template:'dance'}
 await writeFile(path,JSON.stringify(config))
 assert.equal(engine.readConfig().config.repos[0].workflow.template,'dance')
 const opened=await engine.openGoal({draft:{objective:'legacy disabled goal',repo:'web'}})
 assert.equal(engine.goals.get(opened.id).workflowRef,undefined)
}))
