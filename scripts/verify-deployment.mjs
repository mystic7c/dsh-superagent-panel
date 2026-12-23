import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { startLocalUat, stopLocalUat, localUatCurrent } from '../lib/live/local-uat.js'
import { profile } from '../lib/live/ebs-profile.js'
import { receiptPath } from '../lib/live/merge-deployment.js'

const [goalId, root] = process.argv.slice(2)
assert(/^G-\d+$/.test(goalId) && root)
const bridge = join(homedir(), '.dsh', 'ops-tools', 'desk-api.mjs')
function get(path) {
  const raw = execFileSync(process.execPath,[bridge,'GET',path],{encoding:'utf8',maxBuffer:32000000})
  assert(raw.startsWith('200'))
  return JSON.parse(raw.slice(4))
}
const {projection,workflow:w} = get('engine/goals').goals.find(g=>g.id===goalId)
assert(projection.repo==='ml-ebs' && projection.state==='active' && w.contract.environment==='uat')
assert(w.acs.length===1 && profile.checks[w.acs[0].id]==='receipts' && w.acs[0].state==='passed')
const {links} = get('engine/ticket/'+w.nodes.find(n=>n.taskRole==='implement').ticketId).ticket
const {mergeRequest:mr,deployment:d,commit:head}=links
assert(mr.state==='merged' && mr.sha===head && mr.targetBranch==='dev' && d.status==='success' && d.environment==='uat' && d.deployJob.status==='success')
const repoRoot=resolve(root)
const git=(...args)=>execFileSync('git',['--no-replace-objects',...args],{cwd:repoRoot,encoding:'utf8',timeout:10000}).trim()
const {baseSha:base,startSha:parent}=mr.diffRefs
const {target,specDigest:spec,environment}=w.contract
const merge=d.commit
assert([target,head,base,parent,merge].every(x=>/^[a-f0-9]{40}$/.test(x)))
const tree=git('rev-parse',target+'^{tree}')
for(const id of [target,head]) assert.equal(git('show','-s','--format=%T %P',id),tree+' '+base)
git('merge-base','--is-ancestor',base,parent)
const mergedTree=git('merge-tree','--write-tree',parent,head)
assert.equal(git('show','-s','--format=%T %P',merge),[mergedTree,parent,head].join(' '))
const identity={goalId,target,spec,environment,iid:mr.iid,head,base,parent,mergedTree,merge,pipeline:d.pipelineId,job:d.deployJob.id}
const file=receiptPath(identity)
mkdirSync(dirname(file),{recursive:true,mode:0o700})
const store={dir:mkdtempSync(join(dirname(file),'recheck-'))}
console.log('Verifying',merge,store.dir)
const run=await startLocalUat({store,repoRoot,worktree:repoRoot,candidate:{commit:merge,tree:mergedTree},
  environment,acDigest:spec,managed:'read',check:'receipts',backendPort:18122,frontendPort:15122})
let result
try { result=await verify(run) } finally { assert(await stopLocalUat(store),'service cleanup failed') }
writeFileSync(file,JSON.stringify({identity,check:'receipts',checkedAt:new Date().toISOString(),...result}),{mode:0o600,flag:'wx'})
console.log(result)
async function verify(run) {
const roles=JSON.parse(execFileSync(process.execPath,[bridge,'GET','engine/roles'],{encoding:'utf8',maxBuffer:8000000}).slice(4)).roles
const username='0001911',password=roles.find(r=>r.id===profile.accountRole).current.content.prompt.match(/账号\s*0001911，密码\s*([^，。；\s]+)[，。；\s]/)?.[1]?.replace(/^[\x60"']|[\x60"']$/g,'')
assert(password&&!password.includes("需要"))
let token
async function api(path,body){
 assert(localUatCurrent(run)); const res=await fetch(`http://127.0.0.1:${run.port}/api/`+path,{redirect:"error",method:body?'POST':'GET',headers:{'Content-Type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:body?JSON.stringify(body):undefined})
 if(res.status!==200)throw Error(path.split('?')[0]+': '+res.status)
 const json=await res.json();return json.data
}
try{
token=(await api('auth/login',{username,password}))?.accessToken;assert(token)
const me=await api('auth/me');assert(JSON.stringify(me).includes(username))
const ou=await api('ar/lov/ou');assert(ou?.length>0)
const list=async params=>api('ar/receipts?'+new URLSearchParams(params))
const rows=(await list({pageSize:100})).records;assert(rows.length>0)
for (const size of [10,20]){
 const ids=[]
 for(let pageNum=1;ids.length<rows.length;pageNum++){
 const p=await list({pageNum,pageSize:size});assert(+p.total===rows.length&&p.records.length>0)
 ids.push(...p.records.map(x=>x.id))
 }
 assert(ids.every((v,i)=>v===rows[i].id)&&ids.length===rows.length)
}
const first=rows[0],date=first.receiptDate.slice(0,10)
const matches=await list({customer:first.customerNumber||first.customerName,receiptNumber:first.receiptNumber,status:first.status,dateFrom:date,dateTo:date})
assert(matches.records.some(x=>x.id===first.id))
let checked=0
async function compare(params,expected){
 const p=await list({...params,pageSize:100})
 assert(+p.total===expected.length && p.records.length===expected.length && p.records.every((x,i)=>x.id===expected[i].id))
 checked++
}
assert(rows.every((x,i)=>i===0||x.receiptDate<=rows[i-1].receiptDate))
for(const status of new Set(rows.map(x=>x.status))) await compare({status},rows.filter(x=>x.status===status))
for(const customer of new Set(rows.map(x=>x.customerNumber).filter(Boolean))) await compare({customer},rows.filter(x=>x.customerNumber.includes(customer)||x.customerName.includes(customer)))
for(const day of new Set(rows.map(x=>x.receiptDate.slice(0,10)))) await compare({dateFrom:day,dateTo:day},rows.filter(x=>x.receiptDate.startsWith(day)))
await compare({receiptNumber:'UAT_NO_RECEIPT_00322'},[])
await compare({receiptNumber:first.receiptNumber},rows.filter(x=>x.receiptNumber.includes(first.receiptNumber)))
assert(rows.some(x=>x.ebsReceiptNumber)); return ({checked,rows:rows.length,ouCount:ou.length,linked:rows.filter(x=>x.ebsReceiptNumber).length,pagination:true,combined:true})
}finally{if(token)await api('auth/logout',{})}
}
