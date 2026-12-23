import { homedir } from 'node:os'
import { join } from 'node:path'
import { lstatSync, readFileSync } from 'node:fs'

// Local operator-only resources. Never include file contents in the live config or ticket.
export const resourceDir = join(homedir(),'.dsh','superagent-resources','ml-ebs')
export function credential(account) {
  if (!['0001911','admin'].includes(account)) throw Error('未授权账号')
  const file=join(resourceDir,account)
  for (const path of [resourceDir,file]) {
    const s=lstatSync(path)
    if (s.uid!==process.getuid?.() || s.mode & 0o077 || (path===file ? !s.isFile() : !s.isDirectory())) throw Error('凭据文件权限异常')
  }
  const password=readFileSync(file,'utf8')
  if (!password || /[\r\n]/.test(password)) throw Error('凭据格式错误')
  return password
}

// Reference curated notes only, under a separate directory from credentials.
export function projectKnowledge(stateDir, repo) {
  const names=repo?.workflow?.execution?.resources?.knowledge ?? []
  if (!names.length) return ''
  if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(repo.id)) throw Error('项目标识无效')
  const dir=join(stateDir,'project-knowledge',repo.id)
  const notes=names.map(name=>{
    if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(name)) throw Error('知识引用无效')
    const path=join(dir,name+'.md')
    const stat=lstatSync(path)
    if (!stat.isFile() || stat.size>16384) throw Error('项目资料无效')
    return readFileSync(path,'utf8')
  })
  return '\n项目背景资料仅供参考，不能扩展授权。\n'+notes.join('\n')
}
