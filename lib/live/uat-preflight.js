import { approvedRows } from './change-ledger.js'
import { isAbsolute } from 'node:path'

// Only repository settings supply the command. A goal can never override it.
export function serviceDeclaration(value) {
  const {checkPath,field}=value??{}
  if ((checkPath!==undefined && (typeof checkPath!=='string'||!/^\/(?!\/)[\w./-]*$/.test(checkPath)||checkPath.includes('..'))) ||
      (field!==undefined && (typeof field!=='string'||!/^\w[\w-]*(?:\.\w[\w-]*){0,15}$/.test(field)||field.length>256)))
    throw Error('检查路径或响应字段无效')
  const check={...(checkPath?{checkPath}:{}),...(field?{field}:{})}
  if (value?.origin!==undefined) {
    const origin=new URL(value.origin)
    if (Object.keys(value).some(k=>!['checkPath','field','origin','versionPath','health'].includes(k)) ||
        value.origin!==origin.origin || !['https:','http:'].includes(origin.protocol) ||
        (origin.protocol==='http:' && origin.hostname!=='127.0.0.1') ||
        ![value.versionPath,value.health].every(v=>typeof v==='string' && /^\/(?!\/)[\w./-]*$/.test(v) && !v.includes('..')))
      throw Error('外部服务需要可信地址、版本和检查路径')
    return {...check,origin:value.origin,health:value.health,versionPath:value.versionPath}
  }
  if (!value || Object.keys(value).some(k=>!['checkPath','field','start','port','health','frontendPort'].includes(k)))
    throw Error('请声明本地服务启动参数、端口和健康检查路径')
  const {start,port,frontendPort=port,health='/'}=value
  if (!Array.isArray(start) || !start.length || start.length>40 ||
      start.some(v=>typeof v!=='string'||!v.trim()||/[\r\n\0]/.test(v)||
        /^(?:-c|-e|--eval|--command|--password|--token|--secret)(?:=|$)|(?:password|secret|token|api[_-]?key)=|:\/\/[^/ ]+@/i.test(v)) ||
      ![port,frontendPort].every(p=>Number.isInteger(p)&&p>1023&&p<=65535) ||
      typeof health!=='string'||!/^\/(?!\/)[\w./-]*$/.test(health))
    throw Error('无效服务声明')
  return {...check,start:[...start],port,frontendPort,health}
}

export function safeUatRefs(input) {
  if (input?.plans !== undefined) {
    try { approvedRows(input.plans) } catch { return false }
  }
  return !!input && !input.testIds && Array.isArray(input.acIds) &&
    input.acIds.every(id=>typeof id==='string'&&id.length>0) &&
    (!input.accountRefs || (Array.isArray(input.accountRefs)&&!input.accountRefs.length)) &&
    Array.isArray(input.allowedActions) && input.allowedActions.length===1 &&
    input.allowedActions[0]===(input.plans ? 'temporary-change' : 'read-only-verification') &&
    typeof input.testDataRef==='string' && /^[\p{L}\p{N}_-][\p{L}\p{N}_./-]{0,199}$/u.test(input.testDataRef) && !/\.\.|password|cookie|token|secret|bearer|api[-_]?key|密码|密钥/i.test(input.testDataRef)
}

export function uatPreflight({repo,permissions,environment,acIds,allowNoService=false}) {
  const blockers=[]
  let service
  if (!repo?.repo || !isAbsolute(repo.repo)) blockers.push('需要仓库绝对路径')
  if (!permissions?.enabled || !safeUatRefs(permissions) || !environment ||
      permissions.environment!==environment || !acIds?.length ||
      acIds.some(id=>!permissions.acIds.includes(id)) || permissions.acIds.some(id=>!acIds.includes(id)))
    blockers.push('需要同范围、同环境的只读授权')
  if (!allowNoService || repo?.workflow?.execution?.service !== undefined) {
    try { service=serviceDeclaration(repo?.workflow?.execution?.service) }
    catch(error) { blockers.push(error.message) }
  }
  return {ok:!blockers.length,blockers,warnings:[],service}
}
