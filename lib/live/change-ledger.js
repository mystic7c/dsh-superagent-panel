import {createOnce} from './creation-receipt.js'
import {randomUUID} from 'node:crypto'
import {mkdir,readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {writeFileDurable,renameDurable} from './durable.js'
import {digest} from './inspection-agent.js'

const scalar=v=>typeof v==='string' && /^[\p{L}\p{N}_. -]{1,128}$/u.test(v)
export function changesOf(items){
  if(items===undefined)return []
  if(!Array.isArray(items)||!items.length||items.length>16)throw Error('变更清单无效')
  const paths=new Set()
  return items.map(item=>{
    if(!item||Object.keys(item).some(k=>!['path','phase','value','retainReason','action'].includes(k))||
      (item.action!==undefined && (typeof item.action!=='string'||!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(item.action)))||
      typeof item.path!=='string'||!/^\/[\w-]+(?:\/[\w-]+)*$/.test(item.path)||
      !['prepare','execute'].includes(item.phase)||!scalar(item.value)||
      (item.retainReason!==undefined&&(!scalar(item.retainReason)||!item.retainReason.trim()))||
      paths.has(item.path))throw Error('变更必须声明唯一资源、阶段及非敏感文本值')
    paths.add(item.path)
    return {...item}
  }).sort((a,b)=>Number(a.phase==='execute')-Number(b.phase==='execute'))
}

export function ledgerFile(root,id){
  if(typeof id!=='string'||!/^[\w-]+$/.test(id))throw Error('目标编号无效')
  return join(root,'inspections',id,'changes.json')
}

export async function saveLedger(root,book){
  const file=ledgerFile(root,book.goal)
  await mkdir(join(root,'inspections',book.goal),{recursive:true,mode:0o700})
  const tmp=file+'.'+randomUUID()
  await writeFileDurable(tmp,JSON.stringify(book),{mode:0o600,flag:'wx'})
  await renameDurable(tmp,file)
}
export async function loadLedger(root,id){
  return JSON.parse(await readFile(ledgerFile(root,id),'utf8'))
}

// Overwriting existing resources requires a strong version and receipt.
export function transport(origin,verify,active=()=>true,session){
  const send=async(path,write=undefined)=>{
    await verify()
    if(write?.forward && !active())throw Error('授权已撤销')
    const auth=session?.mutation(path,write)
    if(auth?.conditional)return auth.conditional(origin,auth.headers,write)
    const response=await fetch(origin+path,{redirect:'error',credentials:'omit',cache:'no-store',
      signal:AbortSignal.timeout(5000),...(write?{method:auth?.method??'PUT',headers:{...auth?.headers,
        'If-Match':write.tag,'Idempotency-Key':write.key,...(auth?.body?{}:{'Content-Type':'text/plain;charset=utf-8'})
      },body:auth?.body??write.value}:{headers:auth?.headers})})
    if(write){
      await response.body?.cancel()
      if(!response.ok)throw Error('写入未确认')
      return
    }
    const tag=response.headers.get('etag')
    if(response.status!==200||!/^"[^"\s]{1,128}"$/.test(tag??'')){
      await response.body?.cancel()
      throw Error('缺少强版本')
    }
    const chunks=[]
    let size=0
    const reader=response.body.getReader()
    while(true){
      const {done,value:chunk}=await reader.read()
      if(done)break
      size+=chunk.length
      if(size>512){await reader.cancel();throw Error('快照过大')}
      chunks.push(chunk)
    }
    const value=Buffer.concat(chunks).toString('utf8')
    if(!scalar(value))throw Error('仅支持非敏感文本快照')
    return {tag,value,key:response.headers.get('idempotency-key')}
  }
  return Object.assign(send,{
    creates:path=>session?.creates(path)===true,
    create:(row,save)=>createOnce(origin,verify,active,session,row,save)
  })
}

export function transaction(book,io,save,active=()=>true){
  const check=()=>{if(!active())throw Error('授权已撤销或目标停止')}
  async function preflight(){
    for(const row of book.rows){
      check()
      if(io.creates?.(row.path)){
        if(!row.retainReason||row.key)throw Error('创建范围无效')
        row.creation=true
        row.state='ready'
        continue
      }
      const {value,tag}=await io(row.path)
      row.before={value,tag}
      if(value===row.value && row.phase==='execute')throw Error('执行动作已满足，不能把既有状态作为本次执行证据')
      row.state=value===row.value?'unchanged':'ready'
    }
    await save()
  }
  async function apply(phase){
    for(const row of book.rows.filter(r=>r.phase===phase)){
      check()
      if(row.creation){await io.create(row,save);continue}
      if(row.state==='unchanged'){
        const current=await io(row.path)
        if(current.tag!==row.before.tag||current.value!==row.value)throw Error('共享资源已变更')
        continue
      }
      if(row.state!=='ready')throw Error('禁止重放')
      row.state='intent'
      row.key=randomUUID()
      await save()
      if(!active()){
        row.state='not-applied'
        await save()
        throw Error('授权已撤销')
      }
      try{await io(row.path,{forward:true,key:row.key,value:row.value,tag:row.before.tag})}catch{row.uncertain=true}
      const current=await io(row.path)
      if(current.key!==row.key||current.value!==row.value||current.tag===row.before.tag)throw Error('写入未核实')
      row.applied=current.tag
      row.state='applied'
      await save()
    }
    check()
  }
  async function restore(){
    for(const row of [...book.rows].reverse()){
      if(!row.key||['restored','retained','not-applied'].includes(row.state))continue
      if(row.creation){row.state='unresolved';await save();continue}
      try{
        const current=await io(row.path)
        if(current.value===row.before.value && (current.key===row.undo && row.undo)){
          row.state='restored'
        }else if(current.key!==row.key||current.value!==row.value||
          current.tag===row.before.tag||(row.applied&&row.applied!==current.tag)){
          row.state='conflict'
        }else if(row.retainReason){
          row.state='retained'
        }else{
          row.undo??=randomUUID()
          row.state='restoring'
          await save()
          try{await io(row.path,{key:row.undo,tag:current.tag,value:row.before.value})}catch{row.undoUncertain=true}
          const after=await io(row.path)
          row.state=after.key===row.undo&&after.value===row.before.value&&after.tag!==current.tag?'restored':'unresolved'
        }
      }catch{row.state='unresolved'}
      await save()
    }
    return !book.rows.some(r=>r.key&&!['restored','retained','not-applied'].includes(r.state))
  }
  return {preflight,apply,restore}
}

export function summary(book){
  return book.rows.map(({action,path,phase,state,key,receipt,retainReason,before,value,uncertain,undoUncertain})=>({
    action,path,phase,state,key,receipt,uncertain,undoUncertain,retainReason,before:before&&digest(before.value),expected:digest(value)
  }))
}
