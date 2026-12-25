import {spawn} from 'node:child_process'
import {observationPath} from './inspection-planner.js'

// Only the private grant supplies login controls and predicates. Page scripts,
// arbitrary clicks and browser command lines are not model capabilities.
export function browserProbe(grant,service,checks){
  const spec=grant.browser
  if(!spec)return null
  const text=s=>typeof s==='string'&&s.length>0&&s.length<=160&&!/[\r\n\0]/.test(s)
  if(![spec.space,spec.username,spec.password,spec.submit,spec.menu,spec.logout].every(text)||
    !observationPath(spec.login)||!Array.isArray(spec.pages)||!spec.pages.length||spec.pages.length>10||
    !spec.pages.every(c=>observationPath(c.path)&&text(c.ready)&&text(c.text)&&text(c.selector)&&
      ['visible','disabled','enabled'].includes(c.state)&&checks.some(x=>x.path===c.path&&x.field===c.field))||
    new Set(spec.pages.map(c=>JSON.stringify([c.path,c.field]))).size!==spec.pages.length)
    throw Error('invalid browser authorization')
  return async(path,field)=>{
    const page=spec.pages.find(c=>c.path===path&&c.field===field)
    if(!page)return null
    const input={...spec,pages:undefined,page,subject:grant.subject,file:grant.file,origin:'http://127.0.0.1:'+service.frontendPort}
    return run(input)
  }
}

function run(input){
  return new Promise((resolve,reject)=>{
    const {HOME,PATH,TMPDIR,USER,LANG,LOGNAME,__CF_USER_TEXT_ENCODING}=process.env
    const child=spawn('ego-browser',['nodejs'],{env:{HOME,PATH,TMPDIR,USER,LANG,LOGNAME,__CF_USER_TEXT_ENCODING},stdio:['pipe','pipe','pipe'],timeout:60000})
    let output='',diagnostic=''
    const fail=()=>reject(Object.assign(Error('浏览器核验或退出未确认'),{code:'browser-unconfirmed'}))
    child.once('error',fail)
    child.stdin.once('error',fail)
    child.stdout.on('data',chunk=>{if(output.length<2048)output+=chunk})
    child.stderr.on('data',chunk=>{if(diagnostic.length<2048)diagnostic+=chunk})
    child.once('close',code=>{
      const match=/^OBSERVED (true|false)\s*$/m.exec(output+'\n'+diagnostic)
      if(code!==0||!match)return fail()
      resolve({status:200,bytes:Buffer.from(match[1]),browser:true})
    })
    child.stdin.end('const a='+JSON.stringify(input)+';\n'+program)
  })
}

const program=`
const fs=await import("node:fs/promises")
const entry=(await listTaskSpaces()).find(t=>t.name===a.space)
if(entry&&entry.ownership!=="agent")throw Error("space unavailable")
const task=entry?await useTaskSpace(a.space):await createTaskSpace(a.space)
const p=task.page("p1")
const locationOf=()=>p.evaluate(()=>location.href)
await p.goto(a.origin+a.login)
await p.waitForSelector(a.username,{timeout:15000})
if(await locationOf()!==a.origin+a.login)throw Error("login origin")
await p.fill(a.username,a.subject)
if(await locationOf()!==a.origin+a.login)throw Error("login origin")
await p.fill(a.password,(await fs.readFile(a.file,"utf8")).trim())
await p.click(a.submit)
await p.waitForSelector(a.username,{state:"hidden",timeout:15000})
let result
try{
  await p.goto(a.origin+a.page.path)
  await p.waitForSelector(a.page.ready,{timeout:15000})
  if(await p.evaluate(()=>location.origin+location.pathname+location.search)!==a.origin+a.page.path)throw Error("unexpected route")
  result=await p.evaluate(c=>{
    const matches=[...document.querySelectorAll(c.selector)].filter(n=>n.getClientRects().length&&
      getComputedStyle(n).visibility!=="hidden"&&n.innerText.trim()===c.text)
    return matches.length>0&&matches.every(n=>c.state==="visible"||
      (n.matches(":disabled")||n.getAttribute("aria-disabled")==="true")===(c.state==="disabled"))
  },a.page)
}finally{
  if(await p.evaluate(()=>location.origin)!==a.origin)throw Error("origin drift")
  await p.waitForSelector(a.menu,{timeout:5000})
  await p.click(a.menu)
  await p.waitForSelector(a.logout,{timeout:5000})
  await p.click(a.logout)
  await p.waitForSelector(a.username,{timeout:12000})
  if(await p.evaluate(()=>location.origin+location.pathname)!==a.origin+a.login)throw Error("logout")
}
console.log("OBSERVED "+result)
`
