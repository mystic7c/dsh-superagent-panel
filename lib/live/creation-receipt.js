// Only explicitly retained, new objects may use this protocol. Never infer
// permission to overwrite or compensate an existing resource.
const selector=s=>typeof s==='string'&&/^\w[\w-]*(?:\.\w[\w-]*){0,12}$/.test(s)
const field=(value,key)=>key.split('.').reduce((v,k)=>v&&Object.hasOwn(v,k)?v[k]:undefined,value)
const idOk=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(id)
export function validateCreation(spec,row){
  const c=spec.creation
  if(!c||!row.retainReason||spec.method!=='POST'||!selector(c.id)||!selector(c.confirmId)||
    typeof c.detail!=='string'||!/^\/[\w-]+(?:\/[\w-]+)*\/{id}$/.test(c.detail)||
    !Array.isArray(c.verify)||!c.verify.length||c.verify.length>12||
    !c.verify.every(x=>selector(x.field)&&typeof x.equals==='string'&&x.equals.length>0&&x.equals.length<=128))
    throw Error('invalid creation contract')
}
async function json(response){
  if(!response.ok||!response.body)throw Error('missing receipt')
  let size=0
  const parts=[]
  for await(const part of response.body){
    if((size+=part.length)>1048576)throw Error('receipt too large')
    parts.push(part)
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'))
}
export async function createOnce(origin,verify,active,session,row,save){
  if(row.state!=='ready'||row.key||!row.retainReason)throw Error('禁止重放创建')
  await verify()
  const {creation,headers,body,method}=session.mutation(row.path,{forward:true,value:row.value})
  if(!creation||!body||method!=='POST')throw Error('缺少创建授权')
  row.key=crypto.randomUUID()
  row.state='intent'
  await save()
  if(!active()){row.state='not-applied';await save();throw Error('已停止')}
  try{
    const response=await fetch(origin+row.path,{method,body,headers:{...headers,'Idempotency-Key':row.key},
      signal:AbortSignal.timeout(30000),redirect:'error',credentials:'omit'})
    if(![201,202].includes(response.status))throw Error('创建未确认')
    const id=field(await json(response),creation.id)
    if(!idOk(id))throw Error('编号无效')
    row.receipt=id
    await save()
    await verify()
    const detail=await fetch(origin+creation.detail.replace('{id}',id),{headers,signal:AbortSignal.timeout(10000),
      redirect:'error',credentials:'omit',cache:'no-store'})
    if(detail.status!==200)throw Error('详情未确认')
    const result=await json(detail)
    if(field(result,creation.confirmId)!==id||creation.verify.some(x=>field(result,x.field)!==x.equals))
      throw Error('回执与业务对象不匹配')
    await verify()
    row.state='retained'
    await save()
  }catch{
    row.uncertain=true
    row.state='unresolved'
    await save()
    throw Object.assign(Error('创建结果未核实，禁止重复提交'),{code:'creation-unconfirmed'})
  }
}
