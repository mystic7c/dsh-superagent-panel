// The private authorization describes a conditional single-field PATCH.
// The server must compare the version atomically and return the new one.
// A lost acknowledgement cannot be attributed to this goal from value alone.
const selector=s=>typeof s==='string'&&/^\w[\w-]*(?:\.\w[\w-]*){0,12}$/.test(s)
const key=s=>typeof s==='string'&&/^[a-zA-Z][\w-]{0,63}$/.test(s)
const field=(v,path)=>path.split('.').reduce((o,k)=>o!=null&&Object.hasOwn(o,k)?o[k]:undefined,v)
const plain=v=>typeof v==='string'&&/^[\p{L}\p{N}_ .:-]{1,128}$/u.test(v)
export function versionedResources(specs=[],changes,uploads){
  const resources=new Map()
  for(const spec of specs){
    const row=changes.find(r=>r.path===spec.path)
    if(!row||row.retainReason||uploads.has(row.path)||resources.has(row.path)||
       !selector(spec.version)||!selector(spec.field)||spec.version===spec.field||
       !key(spec.versionKey)||!key(spec.valueKey)||spec.valueKey===spec.versionKey||
       !plain(spec.before)||!['boolean','string'].includes(spec.type)||
       (spec.type==='boolean'&&![spec.before,row.value].every(v=>['true','false'].includes(v)))||
       (spec.fields!==undefined&&(!spec.fields||Array.isArray(spec.fields)||typeof spec.fields!=='object'||
         Object.keys(spec.fields).some(k=>!key(k)||[spec.versionKey,spec.valueKey].includes(k)))))
      throw Error('invalid conditional resource')
    let receipt,version
    resources.set(row.path,async(origin,headers,write)=>{
      if(write&&(!receipt||write.tag!==receipt.tag||write.value!==(write.forward?row.value:spec.before)))
        throw Error('stale conditional resource')
      const response=await fetch(origin+row.path,{redirect:'error',credentials:'omit',cache:'no-store',
        signal:AbortSignal.timeout(15000),headers:write?{...headers,'content-type':'application/json','Idempotency-Key':write.key}:headers,
        ...(write?{method:'PATCH',body:JSON.stringify({...spec.fields,[spec.versionKey]:version,
          [spec.valueKey]:spec.type==='boolean'?write.value==='true':write.value})}:{})})
      if(response.status!==200){await response.body?.cancel();throw Error('conditional request rejected')}
      const data=[]
      let size=0
      const reader=response.body.getReader()
      for(;;){
        const {done,value:part}=await reader.read()
        if(done)break
        if((size+=part.length)>1048576){await reader.cancel();throw Error('response too large')}
        data.push(part)
      }
      const body=JSON.parse(Buffer.concat(data).toString('utf8'))
      const next=field(body,spec.version),raw=field(body,spec.field)
      if(!(Number.isSafeInteger(next)||plain(next))||typeof raw!==spec.type||!plain(String(raw)))throw Error('invalid receipt')
      const tag=JSON.stringify(next),value=String(raw)
      if(!receipt&&value!==spec.before)throw Error('baseline changed')
      if(write){
        if(tag===write.tag||value!==write.value)throw Error('unconfirmed change')
        version=next
        receipt={tag,value,key:write.key}
      }else if(!receipt){
        version=next
        receipt={tag,value}
      }
      if(receipt.tag!==tag||receipt.value!==value)throw Error('external change')
      return {...receipt}
    })
  }
  return resources
}

// An account's current selection is not a versioned business document.
// Check immediately before each switch, then reread; never force a switch
// back when a different selection is observed.
export function bindSelections(resources,specs=[],changes,uploads){
  for(const spec of specs){
    const row=changes.find(r=>r.path===spec.path)
    if(!row||row.retainReason||uploads.has(row.path)||resources.has(row.path)||
      !selector(spec.field)||!selector(spec.successField)||!key(spec.valueKey)||
      !/^\/[\w-]+(?:\/[\w-]+)*$/.test(spec.read)||!plain(spec.before)||
      spec.before===row.value||!Number.isSafeInteger(spec.successCode))throw Error('invalid selection')
    let receipt
    resources.set(row.path,async(origin,headers,write)=>{
      async function read(){
        const response=await fetch(origin+spec.read,{headers,signal:AbortSignal.timeout(12000),
          redirect:'error',credentials:'omit',cache:'no-store'})
        if(!response.ok)throw Error('selection unavailable')
        const raw=field(await response.json(),spec.field)
        if(!plain(raw)&&!Number.isSafeInteger(raw))throw Error('missing selection')
        return String(raw)
      }
      const value=await read()
      if(value!==(receipt?.value??spec.before))throw Error('selection changed')
      if(!write)return receipt??={tag:JSON.stringify(value),value}
      if(!receipt||receipt.tag!==write.tag||write.value!==(write.forward?row.value:spec.before))
        throw Error('selection scope')
      const response=await fetch(origin+row.path,{method:'POST',headers:{...headers,'content-type':'application/json'},
        body:JSON.stringify({[spec.valueKey]:write.value}),signal:AbortSignal.timeout(12000),
        redirect:'error',credentials:'omit'})
      if(!response.ok||field(await response.json(),spec.successField)!==spec.successCode||
        await read()!==write.value)throw Error('switch unconfirmed')
      receipt={tag:JSON.stringify(write.value),value:write.value,key:write.key}
    })
  }
}
