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
      for(const m of text.matchAll(/\/\/\s*@ac\s+(AC-[A-Z0-9-]+)[^\n]*\n\s*test\(['"]([^'"\n]+)['"]/g))
        add(m[2],m[1],path+':'+(text.slice(0,m.index).split('\n').length+1))
    }
  }
  return index
}
