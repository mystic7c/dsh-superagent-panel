// The model is a remote decision maker. Never launch a tool-capable worker for inspection.
import {createHash,randomUUID} from 'node:crypto'
import {mkdir,readFile,writeFile,unlink} from 'node:fs/promises'
import {join} from 'node:path'

export const digest = bytes=>createHash('sha256').update(bytes).digest('hex')

export async function acquireResources(root,keys,goal,nonce=randomUUID()) {
  const dir=join(root,'leases')
  await mkdir(dir,{recursive:true,mode:0o700})
  const owner=JSON.stringify({goal,nonce})
  const held=[]
  const release=async()=>{
    for(const path of [...held].reverse()){
      if(await readFile(path,'utf8')!==owner) throw Error('资源所有者已变化')
      await unlink(path)
      held.pop()
    }
    return true
  }
  try {
    for(const key of [...new Set(keys.map(k=>k.normalize('NFC').toLowerCase()))].sort()){
      const path=join(dir,digest(key))
      await writeFile(path,owner,{flag:'wx',mode:0o600})
      held.push(path)
    }
    return release
  } catch(error) {
    await release()
    throw error
  }
}

export function inference(backend,env=process.env){
  const anthropic=backend==='claude'
  if(!anthropic && backend!=='codex') throw Error('后端不支持隔离推理')
  const prefix=anthropic?'ANTHROPIC':'OPENAI'
  const token=env[prefix+'_API_KEY'] || (anthropic && env.ANTHROPIC_AUTH_TOKEN)
  const model=env[prefix+'_MODEL']
  const base=env[prefix+'_BASE_URL'] || (anthropic?'https://api.anthropic.com':'https://api.openai.com/v1')
  if(!token || !model || !/^https:\/\//.test(base)) throw Error('未配置隔离推理服务')
  const headers={'Content-Type':'application/json',...(anthropic?{'anthropic-version':'2023-06-01'}:{}),
    ...(anthropic && env.ANTHROPIC_API_KEY?{'x-api-key':token}:{Authorization:'Bearer '+token})}
  const infer=async (prompt,signal)=>{
    const response=await fetch(base.replace(/\/$/,'')+(anthropic?'/v1/messages':'/chat/completions'),{
      method:'POST',redirect:'error',headers,signal:signal?AbortSignal.any([signal,AbortSignal.timeout(45000)]):AbortSignal.timeout(45000),
      body:JSON.stringify({model,messages:[{role:'user',content:prompt}],...(anthropic?{max_tokens:4096}:{max_completion_tokens:4096})})
    })
    if(!response.ok){await response.body?.cancel();throw Object.assign(Error('HTTP '+response.status),{status:response.status})}
    const data=await response.json()
    const content=anthropic?data.content.find(c=>c.type==='text')?.text:data.choices[0].message.content
    const fenced=typeof content==='string'&&/^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i.exec(content)
    return {model:data.model,answer:JSON.parse(fenced?fenced[1]:content)}
  }
  // Only repeat a stateless model request. Never re-enter the observation
  // callback, upload, authorization or any other business operation.
  return async(prompt,signal)=>{
    for(let attempt=0;attempt<2;attempt++){
      signal?.throwIfAborted()
      try{return await infer(prompt,signal)}
      catch(error){
        const transient=error.name==='TimeoutError'||[502,503,504].includes(error.status)||
          ['ECONNRESET','ETIMEDOUT','UND_ERR_SOCKET'].includes(error.cause?.code)
        if(!transient||signal?.aborted)throw error
        if(attempt)throw Object.assign(Error('模型服务暂不可用'),{code:'model-unavailable'})
      }
    }
  }
}

export async function review(ask,read,expected,required=200){
  const first=await ask('Verify HTTP '+required+' and SHA256 equality. Choose the only permitted observation by replying with raw JSON {"action":"read","id":"response"} only.')
  const a=first.answer
  if(a?.action!=='read'||a.id!=='response'||Object.keys(a).length!==2) throw Error('未经授权的检查')
  const {status,sha256}=await read()
  const last=await ask('Decide passed iff HTTP status is '+required+' and observed SHA256 equals expected. Return raw JSON only {"result":"passed" or "failed","status":number,"observed":"copy observed SHA256"}. Data: '+JSON.stringify({status,observed:sha256,expected}))
  const b=last.answer
  if(!last.model||last.model!==first.model||b?.status!==status||b.observed!==sha256||
    !['passed','failed'].includes(b.result)||Object.keys(b).length!==3)throw Error('无效的验收证据')
  return {model:last.model,turns:2,result:b.result,observed:b.observed}
}
