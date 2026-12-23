import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile,realpath } from 'node:fs/promises'
import { join,sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

// The ordinary log tail can truncate test names. Retain only matching identifiers.
export function testObserver(index) {
  const hits=new Map(), decoder=new StringDecoder()
  let tail=''
  return {
    absorb(chunk) {
      const lines=(tail+decoder.write(chunk)).split(/\r?\n/)
      tail=lines.pop().slice(-4096)
      for (const line of lines) {
        if (/\s#\s*(?:SKIP|TODO)\b/i.test(line)) continue
        const java=line.match(/Tests run: [1-9]\d*, Failures: 0, Errors: 0, Skipped: 0, .* -- in ([\w.$]+)\s*$/)
        const js=line.match(/^(?:✔ |ok \d+ - )(.+?)(?: \([\d.]+ms\))?$/)
        const label=java?.[1]||js?.[1]
        if(!label || !index.get(label)) continue
        for(const item of index.get(label)) hits.set(item.acId+' '+item.ref,item)
      }
    },
    passed:()=>Array.from(hits.values()).slice(0,500),
  }
}

export async function testIndex(root,gate) {
  const java=gate==='backend'
  const index=new Map()
  const cwd=await realpath(root)
  const {stdout}=await promisify(execFile)('git',['ls-files','-z','--',...(java?['*Test.java']:['*.test.mjs','*.test.js','*.test.ts'])],{cwd,maxBuffer:2000000})
  const add=(key,acId,ref)=>{
    const items=index.get(key)??[]
    items.push({acId,ref})
    index.set(key,items)
  }
  for(const path of stdout.split('\0').filter(Boolean).slice(0,4000)){
    const file=join(cwd,path)
    if(!(await realpath(file).catch(()=>'' )).startsWith(cwd+sep)) continue
    const text=await readFile(file,'utf8')
    if(java) {
      const pkg=text.match(/^package ([\w.]+);/m)?.[1]
      if(!pkg) continue
      for(const m of text.matchAll(/^\s*@Tag\("(AC-[A-Z0-9-]+)"\)/gm))
        add(pkg+'.'+path.split('/').pop().slice(0,-5),m[1],path)
    } else {
      for(const {label,ids,line} of testMarkers(text)){
        if(index.has(label)) { index.set(label,null); continue }
        index.set(label,[])
        for(const id of ids) add(label,id,path+':'+line)
      }
    }
  }
  return index
}

// Only accept adjacent comments or the leading comment block inside the
// callback. Do not attach a marker from a later test or arbitrary string.
export function testMarkers(source) {
  const lines=source.split(/\r?\n/), entries=[]
  for(const [i,line] of lines.entries()){
    const m=line.match(/^\s*test\(\s*(['"])([^'"\n]+)\1\s*,/)
    if(!m) continue
    const ids=new Set(m[2].match(/\bAC-[A-Z0-9-]+\b/g)??[])
    const tag=comment=>{
      if(/^\s*\/\/\s*@ac\s+/.test(comment))
        for(const id of comment.match(/\bAC-[A-Z0-9-]+\b/g)??[]) ids.add(id)
    }
    tag(lines[i-1]??'')
    if(/(?:=>|function\s*\([^)]*\))\s*\{\s*$/.test(line))
      for(let j=i+1;j<lines.length && /^\s*\/\//.test(lines[j]);j++) tag(lines[j])
    entries.push({label:m[2],ids:[...ids],line:i+1})
  }
  return entries
}
