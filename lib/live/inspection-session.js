import {observationPath} from './inspection-planner.js'
import {constants} from 'node:fs'
import {open,rename} from 'node:fs/promises'
import {join} from 'node:path'

async function privateText(path){
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=await file.stat()
    if(!stat.isFile()||stat.uid!==process.getuid?.()||stat.mode&0o077||stat.size>16384)throw Error('invalid grant')
    return (await file.readFile('utf8')).trim()
  }finally{await file.close()}
}
const safePath=p=>typeof p==='string'&&/^\/[\w-]+(?:\/[\w.-]+)*$/.test(p)&&!p.includes('..')
const field=(v,path)=>path.split('.').reduce((x,key)=>x&&Object.hasOwn(x,key)?x[key]:undefined,v)

// Only the trusted Host provisions single-use grants. No paths, tokens or
// request bodies from the proposal are accepted for session creation.
export async function claimSession(root,goal,plan,repo,service){
  if(!repo?.workflow?.execution?.session)return null
  if(service.origin||goal.env!=='uat'||plan.changes?.length||!plan.proposal||
     !/^[a-f0-9]{64}$/.test(plan.digest)||!/^[\w-]+$/.test(goal.id))throw Error('session scope')
  const file=join(root,'session-'+plan.digest+'.json')
  const target=join(root,'inspections',goal.id,'session.json')
  await rename(file,target)
  const grant=JSON.parse(await privateText(target))
  const cfg=repo.workflow.execution
  if(grant.repo!==repo.id||grant.plan!==plan.digest||grant.credential!==cfg.session||
    !cfg.resources?.credentials?.includes(grant.credential)||!Number.isSafeInteger(grant.expires)||
    ![grant.login,grant.logout].every(safePath)||!grant.subject||
    ![grant.userKey,grant.passwordKey,grant.tokenField].every(k=>typeof k==='string'&&/^[\w.-]+$/.test(k))||
    !plan.checks.every(c=>observationPath(c.path)&&grant.reads.some(r=>r.path===c.path&&r.field===c.field)))throw Error('grant mismatch')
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
    async logout(origin,verify){
      if(!token)return
      const response=await request(origin,grant.logout,verify,undefined)
      if(grant.logoutField&&field(await response.json(),grant.logoutField)!==grant.logoutValue)throw Error('logout unconfirmed')
      token=undefined
      return true
    }
  }
}
