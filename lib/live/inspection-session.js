import {browserProbe} from './browser-observation.js'
import {versionedResources,bindSelections} from './versioned-resource.js'
import {validateCreation} from './creation-receipt.js'
import {observationPath} from './inspection-planner.js'
import {createHash} from 'node:crypto'
import {canonicalJson} from './workflow-store.js'
import {serviceDeclaration} from './uat-preflight.js'
import {constants} from 'node:fs'
import {open,rename} from 'node:fs/promises'
import {join} from 'node:path'

async function privateFile(path,limit=16384){
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=await file.stat()
    if(!stat.isFile()||stat.uid!==process.getuid?.()||stat.mode&0o077||stat.size>limit)throw Error('invalid grant')
    const data=Buffer.alloc(stat.size+1)
    const {bytesRead}=await file.read(data,0,data.length,0)
    if(bytesRead!==stat.size)throw Error('resource changed')
    return data.subarray(0,bytesRead)
  }finally{await file.close()}
}
const privateText=async path=>(await privateFile(path)).toString('utf8').trim()
const sha=data=>createHash('sha256').update(data).digest('hex')
const safePath=p=>typeof p==='string'&&/^\/[\w-]+(?:\/[\w.-]+)*$/.test(p)&&!p.includes('..')
const field=(v,path)=>path.split('.').reduce((x,key)=>x&&Object.hasOwn(x,key)?x[key]:undefined,v)

// Only the trusted Host provisions single-use grants. No paths, tokens or
// request bodies from the proposal are accepted for session creation.
// The operator places a private one-use declaration under the Host state.
// Its identity is part of the draft. Neither the client nor the model can
// choose a different password, file, checkout or startup command at open.
export async function previewSession(root,draft,plan,repo,service,commit){
  const cfg=repo.workflow.execution
  if(!cfg.session)return
  try{
    const file=permitFile(root,repo)
    const grant=JSON.parse(await privateText(file))
    const binding=sha(canonicalJson(grant))
    await validate(grant,draft,plan,repo,service,commit)
    plan.session={credential:cfg.session,expires:grant.expires,binding,commit,
      uploads:(grant.uploads??[]).map(u=>({path:u.path,method:u.method,name:u.name}))}
    plan.digest=sha(canonicalJson([plan.digest,binding,draft.key]))
  }catch{throw Error('一次性授权缺失、过期或与候选、服务及操作范围不符')}
}

function permitFile(root,repo){
  if(!/^[\w.-]{1,128}$/.test(repo.id)||!/^[\w.-]+$/.test(repo.workflow.execution.session))throw Error('invalid resource')
  return join(root,'session-'+sha(JSON.stringify([repo.id,repo.workflow.execution.session]))+'.json')
}

export async function claimSession(root,goal,plan,repo,service){
  if(!repo?.workflow?.execution?.session)return null
  if(!plan.session||!/^\w[\w-]*$/.test(goal.id))throw Error('session scope')
  const target=join(root,'inspections',goal.id,'session.json')
  await rename(permitFile(root,repo),target)
  const grant=JSON.parse(await privateText(target))
  if(sha(canonicalJson(grant))!==plan.session.binding)throw Error('authorization changed')
  return validate(grant,goal,plan,repo,service,plan.session.commit)
}

async function validate(grant,goal,plan,repo,service,commit){
  const cfg=repo.workflow.execution
  if(!commit||grant.commit!==commit||grant.directory!==repo.repo||!repo.repo||
    canonicalJson(serviceDeclaration(grant.service))!==canonicalJson(service)||
    service.origin||goal.env!=='uat'||!plan.proposal||
    grant.repo!==repo.id||grant.credential!==cfg.session||
    !cfg.resources?.credentials?.includes(grant.credential)||!Number.isSafeInteger(grant.expires)||
    ![grant.login,grant.logout].every(safePath)||!grant.subject||
    ![grant.userKey,grant.passwordKey,grant.tokenField].every(k=>typeof k==='string'&&/^[\w.-]+$/.test(k))||
    !plan.checks.every(c=>observationPath(c.path)&&grant.reads.some(r=>r.path===c.path&&r.field===c.field)))throw Error('grant mismatch')
  const changes=plan.changes??[]
  if((changes.length&&goal.authorizeChanges!==true)||canonicalJson(changes)!==canonicalJson(grant.changes??[]))
    throw Error('mutation scope')
  if(typeof grant.file!=='string'||!(await privateText(grant.file)))throw Error('invalid credential')
  const uploads=new Map()
  for(const spec of grant.uploads??[]){
    const row=changes.find(r=>r.path===spec.path)
    if(!row||uploads.has(spec.path)||!/^\w[\w-]{0,63}$/.test(spec.field)||
       !/^[\w-]+\.[A-Za-z0-9]{1,10}$/.test(spec.name)||!['POST','PUT'].includes(spec.method))throw Error('upload scope')
    if(spec.creation!==undefined)validateCreation(spec,row)
    const fields=Object.entries(spec.fields??{})
    if(fields.length>16||fields.some(([k,v])=>k===spec.field||!/^\w[\w-]{0,63}$/.test(k)||typeof v!=='string'||v.length>8192))throw Error('invalid form fields')
    const bytes=await privateFile(spec.file,16*1024*1024)
    if(sha(bytes)!==row.value)throw Error('upload digest')
    uploads.set(spec.path,{...spec,bytes})
  }
  const browser=browserProbe(grant,service,plan.checks)
  const resources=versionedResources(grant.resources,changes,uploads)
  bindSelections(resources,grant.selections,changes,uploads)
  const check=()=>{if(Date.now()>=grant.expires)throw Error('grant expired')}
  check()
  let token
  const request=async(origin,path,verify,body)=>{
    await verify()
    const response=await fetch(origin+path,{method:'POST',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:body?{'content-type':'application/json'}:{authorization:'Bearer '+token},body:body?JSON.stringify(body):undefined})
    if(!response.ok)throw Error('session rejected')
    return response
  }
  return {
    async login(origin,verify){
      check()
      const response=await request(origin,grant.login,verify,{[grant.userKey]:grant.subject,[grant.passwordKey]:await privateText(grant.file)})
      const value=field(await response.json(),grant.tokenField)
      if(typeof value!=='string'||!value||/\s/.test(value))throw Error('login rejected')
      token=value
    },
    headers(path,key){
      check()
      if(!token||!grant.reads.some(r=>r.path===path&&r.field===key))throw Error('unauthorized read')
      return {authorization:'Bearer '+token}
    },
    async observe(path,key){
      if(!browser)return null
      this.headers(path,key)
      return browser(path,key)
    },
    creates(path){return Boolean(uploads.get(path)?.creation)},
    mutation(path,write){
      if(!token||!changes.some(r=>r.path===path&&(!write?.forward||r.value===write.value)))throw Error('unauthorized operation')
      if(write?.forward)check()
      const headers={authorization:'Bearer '+token}
      const upload=uploads.get(path)
      if(!upload||!write?.forward)return {headers,conditional:resources.get(path)}
      const body=new FormData()
      body.append(upload.field,new Blob([upload.bytes]),upload.name)
      for(const [k,v] of Object.entries(upload.fields??{}))body.append(k,v)
      return {headers,method:upload.method,body,creation:upload.creation}
    },
    async logout(origin,verify){
      if(!token)return
      const response=await request(origin,grant.logout,verify,undefined)
      if(grant.logoutField&&field(await response.json(),grant.logoutField)!==grant.logoutValue)throw Error('logout unconfirmed')
      token=undefined
      return true
    }
  }
}
