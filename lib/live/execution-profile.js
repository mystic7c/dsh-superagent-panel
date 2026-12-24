import {planningConfig} from './inspection-planner.js'
import {changesOf} from './change-ledger.js'
import { serviceDeclaration } from './uat-preflight.js'
import { assistanceSettings } from './assistance.js'
// A repository can opt into instance dispatch independently of coordination.
const name = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/
export function executionProfile(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('执行配置必须是对象')
  if(Object.keys(value).some(k=>!['profiles','bindings','resources','service','session','assistance','agentReview','changes','checks','planning'].includes(k))) throw Error('未知执行配置字段')
  const { profiles = {default:{backend:'dsh'}}, bindings = {}, resources = {} } = value
  const map = v => v && typeof v === 'object' && !Array.isArray(v)
  if (!map(profiles) || !map(bindings) || !map(resources) || !Object.hasOwn(profiles,'default')) throw Error('缺少 default 执行配置')
  for (const [key,p] of Object.entries(profiles)) {
    if (!name.test(key) || !map(p) || !['dsh','claude','codex'].includes(p.backend)
      || Object.keys(p).some(k => !['backend','model','preset'].includes(k))
      || (p.model !== undefined && (!map(p.model) || Object.keys(p.model).some(k=>!['model','provider','reasoningEffort'].includes(k))))
      || [p.backend,...(p.preset===undefined?[]:[p.preset]),...Object.values(p.model??{})].some(v => typeof v !== 'string' || !/^[a-zA-Z0-9._:/-]{1,120}$/.test(v))) throw Error('执行后端、模型或预设无效')
  }
  for (const [key,id] of Object.entries(bindings)) {
    if (!name.test(key) || typeof id !== 'string' || !Object.hasOwn(profiles,id)) throw Error('执行配置引用无效')
  }
  for (const [k,v] of Object.entries(resources)) {
    if (!['knowledge','credentials'].includes(k) || !Array.isArray(v) || v.some(ref=>typeof ref!=='string'||!name.test(ref))) throw Error('只允许知识和凭据引用')
  }
  if(value.agentReview!==undefined && typeof value.agentReview!=='boolean') throw Error('验收方式无效')
  if(value.session!==undefined && (typeof value.session!=='string'||!name.test(value.session)||!resources.credentials?.includes(value.session)||!value.agentReview||!value.planning||value.service?.origin))
    throw Error('会话需要本地服务、凭据引用和隔离规划')
  const checks=value.checks??[]
  if(!Array.isArray(checks)||checks.length>7)throw Error('最多七个附加断言')
  const targets=new Set()
  for(const check of checks){
    if(!map(check)||Object.keys(check).some(k=>!['path','field','expected'].includes(k))||
      typeof check.path!=='string'||typeof check.expected!=='string'||!/^[\p{L}\p{N} _.-]{1,128}$/u.test(check.expected))
      throw Error('断言需要固定路径和非敏感预期文本')
    serviceDeclaration({...value.service,checkPath:check.path,field:check.field})
    const key=JSON.stringify([check.path,check.field])
    if(targets.has(key))throw Error('重复检查项')
    targets.add(key)
  }
  const changes=changesOf(value.changes)
  return {profiles,bindings,resources,...(value.session?{session:value.session}:{}),...(value.planning!==undefined?{planning:planningConfig(value.planning)}:{}),...(checks.length?{checks}:{}),...(changes.length?{changes}:{}),...(value.agentReview?{agentReview:true}:{}),...(value.service!==undefined?{service:serviceDeclaration(value.service)}:{}),...(value.assistance ? {assistance:assistanceSettings(value.assistance)} : {})}
}

export function executionFor(repo,node) {
  if (node?.kind && node.kind !== 'bot') return null
  const cfg = repo?.workflow?.execution
  if (!cfg) return null
  const key = Object.hasOwn(cfg.bindings,node.taskRole) ? cfg.bindings[node.taskRole] : 'default'
  return { id:key,...cfg.profiles[key] }
}

export function instanceWorker(instance, node, profile) {
  const brief=instance.effectiveBrief ?? {}
  return { id:'instance:'+instance.id.toLowerCase(), name:instance.name || instance.id,
    backend:profile.backend, model:profile.model, preset:profile.preset,
    deliverable:node.deliverable === 'change' ? 'change' : 'report',
    prompt:{role:brief.prompt || ''}, whenToUse:brief.summary || '',
    skills:{prefer:Array.isArray(brief.skills) ? brief.skills : []}, budget:{} }
}

export function mirrorComplete(view, ledger) {
  if (!view || view.parent || view.status !== 'active' || ledger?.status !== 'completed' || ledger.outcome !== 'passed'
    || ledger.goalId !== view.goalId || view.waitCycles?.length || view.plans?.some(p=>p.status==='proposed')
    || view.messages?.some(m=>m.status==='open' && ['question','conflict'].includes(m.kind))) return false
  const plan=view.currentPlanId ? view.plans?.find(p=>p.id===view.currentPlanId) : view.currentPlan
  const tasks=plan?.tasks ?? []
  const nodes=ledger.nodes.filter(n=>n.ticketId)
  return tasks.length>0 && tasks.length===nodes.length && new Set(tasks.map(t=>t.nodeId)).size===tasks.length
    && tasks.every(t=>t.status==='succeeded' && nodes.some(n=>n.id===t.nodeId && n.taskRole===t.taskRole && n.status==='succeeded'
        && t.ticketId===n.ticketId))
}
