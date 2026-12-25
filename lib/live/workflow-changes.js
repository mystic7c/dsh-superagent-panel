import {join} from 'node:path'
import {readFile,copyFile} from 'node:fs/promises'
import {isDeepStrictEqual} from 'node:util'
import {ledgerFile,approvedRows,loadLedger,saveLedger,transaction} from './change-ledger.js'
import {digest,releaseOwnedResources} from './resource-lease.js'
import {assertConsumedAuthorization,previewUatAuthorization,revokeUatAuthorization} from './uat-authorization.js'
import {localUatCurrent,stopLocalUat} from './local-uat.js'

const sessions = new Map()
const locks = new Map()
function serial(key,fn) {
  const task = (locks.get(key) ?? Promise.resolve()).catch(()=>{}).then(fn)
  locks.set(key,task)
  return task.finally(()=>{if(locks.get(key)===task) locks.delete(key)})
}

async function current(root,id) {
  try { return await loadLedger(root,id) }
  catch(e) { if(e.code!=='ENOENT') throw e }
}

function checkedRows(scope) {
  const {permissions,goalId,target,revision,service} = scope
  const approval = permissions.approval
  if (!approval?.id || approval.goalId!==goalId || approval.target!==target || approval.revision!==revision ||
      !isDeepStrictEqual(approval.service,service) || permissions.allowedActions?.length!==1 ||
      permissions.allowedActions[0]!=='temporary-change') throw Error('临时操作缺少当前候选的显式授权')
  return approvedRows(permissions.plans)
}

function endpoint(service) {
  return service.origin ?? 'http://127.0.0.1:'+service.port
}

async function assertOwned(root,book) {
  const {scope}=book
  for (const key of scope.leaseKeys) {
    const owner=JSON.parse(await readFile(join(root,'leases',digest(key.normalize('NFC').toLowerCase())),'utf8'))
    if(owner.goal!==book.goal || owner.nonce!==scope.leaseNonce) throw Error('变更资源租约失效')
  }
}

// Conditional HTTP resources use strong ETags and echo the last mutation
// identifier on GET. An ambiguous reply is never a reason to repeat a PUT.
function transport(root,book,active) {
  const service=book.scope.service
  const origin=endpoint(service)
  const options=() => /** @type {RequestInit} */({redirect:'error',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(5000)})
  return async (path,write)=>{
    await assertOwned(root,book)
    if (book.localRun) {
      if (!localUatCurrent(book.localRun)) throw Error('本地验证进程身份已变化')
    } else {
      const version=await fetch(origin+service.versionPath,options())
      if(version.status!==200 || (await version.text()).trim()!==book.scope.target) throw Error('候选已变化')
    }
    if(write) await assertOwned(root,book)
    if(write?.forward) await assertConsumedAuthorization(root,book.scope,book.authorizationId)
    if(write?.forward && !active()) throw Error('临时授权已失效')
    if(write) {
      const result=await fetch(origin+path,{...options(),method:'PUT',headers:{
        'If-Match':write.tag,'Idempotency-Key':write.key,'Content-Type':'text/plain;charset=UTF-8',
      },body:write.value})
      await result.body?.cancel()
      if(!result.ok) throw Error('条件更新被拒绝')
      return
    }
    const res=await fetch(origin+path,options())
    const tag=res.headers.get('etag')
    if(res.status!==200 || !/^"[!-~]{1,128}"$/.test(tag??'') || tag.slice(1,-1).includes('"'))
      throw Error('缺少强版本标识')
    const value=await res.text()
    if (!/^[\p{L}\p{N}_. -]{1,128}$/u.test(value)) throw Error('资源值超出临时操作范围')
    return {value,tag,key:res.headers.get('idempotency-key')}
  }
}

function validate(book,id) {
  if(book.goal!==id || book.scope.goalId!==id || previewUatAuthorization(book.scope).binding!==book.binding)
    throw Error('变更范围损坏')
  const expected=checkedRows(book.scope)
  if(expected.length!==book.rows.length || expected.some((op,i)=>Object.keys(op).some(k=>!isDeepStrictEqual(op[k],book.rows[i][k]))||
    book.rows[i].retainReason || book.rows[i].creation)) throw Error('变更记录损坏')
}

// Persist the owner before the first lease file. A crash halfway through
// acquisition can only release the subset with this exact nonce.
export async function reserveChanges(root,scope) {
  if(!scope.permissions.plans) return
  const id=scope.goalId
  return serial(join(root,'workflow',id),async()=>{
    const rows=checkedRows(scope)
    const prior=await current(root,id)
    const approval=scope.permissions.approval.id
    if(prior && (prior.phase!=='released'||prior.used.includes(approval))) throw Error('变更未恢复或授权已使用，禁止重放')
    if(prior) {
      validate(prior,id)
      await copyFile(ledgerFile(root,id),join(root,'workflow',id,'changes-'+prior.scope.leaseNonce+'.json'))
    }
    await saveLedger(root,{goal:id,scope,binding:previewUatAuthorization(scope).binding,
      used:prior?.used??[],phase:'reserving',rows})
  })
}

export async function recordChangeGrant(root,scope,authorization) {
  if(!scope.permissions.plans) return
  const id=scope.goalId
  await serial(join(root,'workflow',id),async()=>{
    const book=await current(root,id)
    if(book?.phase!=='reserving'||book.binding!==authorization.binding) throw Error('变更预留失效')
    await saveLedger(root,{...book,authorizationId:authorization.id,phase:'authorized'})
  })
}

async function finish(root,book) {
  const id=book.goal
  validate(book,id)
  const save=()=>saveLedger(root,book)
  if(book.phase==='reserving') {
    for(const key of book.scope.leaseKeys)
      await releaseOwnedResources(root,[key],id,book.scope.leaseNonce)
    for(const row of book.rows) row.state='not-applied'
    book.phase='released'
    await save()
    return true
  }
  if(book.phase!=='releasing'){
    book.phase='recovering'
    await save()
    const tx=transaction(book,transport(root,book,()=>false),save)
    if(!await tx.restore()) return false
    if(book.rows.some(row=>row.state==='restored' && (!row.undo || !row.restoredTag || row.restoredTag===row.applied))) return false
    book.phase='releasing'
    await save()
  }
  if(!book.scope.service.origin) {
    const dir=join(root,'workflow',id)
    const identity=await readFile(join(dir,'local-uat.json'),'utf8').catch(error=>{
      if(error.code!=='ENOENT') throw error
      return null
    })
    if(identity) {
      const run=JSON.parse(identity)
      if(book.localRun && run.instanceId!==book.localRun.instanceId) return false
      if(!run.stoppedAt && run.candidateCommit!==book.scope.target) return false
      if(!await stopLocalUat({dir})) return false
    } else if(book.localRun) return false
  }
  await revokeUatAuthorization(root,id,book.authorizationId)
  if(!await releaseOwnedResources(root,book.scope.leaseKeys,id,book.scope.leaseNonce)) return false
  book.phase='released'
  await save()
  return true
}

export function recoverWorkflowChanges(root,id) {
  const key=join(root,'workflow',id)
  const session=sessions.get(key)
  if(session){session.cancelled=true;clearTimeout(session.timer)}
  return serial(key,async()=>{
    const book=await current(root,id)
    if(!book?.scope || book.phase==='released') return true
    return finish(root,book)
  }).finally(()=>{if(sessions.get(key)===session)sessions.delete(key)})
}

export async function checkWorkflowChanges(engine,goal,state) {
  const root=engine.stateDir
  if(!root || !goal?.id) return true
  const key=join(root,'workflow',goal.id)
  const session=sessions.get(key)
  const book=await current(root,goal.id)
  const start=state.nodes.find(n=>n.taskRole==='start-local-uat')
  if(!book?.scope) return !start?.outputs?.changeEvidence
  validate(book,goal.id)
  const verify=state.nodes.find(n=>n.taskRole==='local-uat')
  const inUse=start?.status==='succeeded' && !!start.outputs?.changeEvidence && verify?.status!=='succeeded'
  const stopped=goal.stopped || goal.state==='stopped'
  if(book.phase==='released') return stopped || !inUse || 'expired'
  if(!stopped && inUse && session?.engine===engine && session.active() && book.phase==='checking'
    && start.outputs.authorizationId===book.authorizationId && start.outputs.leaseNonce===book.scope.leaseNonce
    && state.contract.target===book.scope.target && state.contract.revision===book.scope.revision
    && !['waiting-human','waiting-external','failed','blocked'].includes(verify?.status)) {
    await assertOwned(root,book)
    const authorized = await assertConsumedAuthorization(root,book.scope,book.authorizationId).then(()=>true,()=>false)
    if (authorized) return true
  }
  if (!await recoverWorkflowChanges(root,goal.id)) return false
  return stopped || !inUse || 'expired'
}

export async function applyWorkflowChanges(engine,goal,scope,authorization,localRun) {
  if(!scope.permissions.plans) return {}
  const root=engine.stateDir
  const key=join(root,'workflow',goal.id)
  return serial(key,async()=>{
    const rows=checkedRows(scope)
    const prior=await current(root,goal.id)
    const approval=scope.permissions.approval.id
    if(prior?.phase!=='authorized'||prior.authorizationId!==authorization.id||prior.binding!==authorization.binding)
      throw Error('变更预留或授权失效')
    const book={goal:goal.id,scope,binding:authorization.binding,authorizationId:authorization.id,
      used:[...prior.used,approval],stages:prior.stages,phase:'preflight',rows,localRun}
    validate(book,goal.id)
    const token=engine.lifecycleToken
    const session={engine,id:goal.id,cancelled:false,active:()=>{
      const live=engine.goals?.get ? engine.goals.get(goal.id) : goal
      return !session.cancelled && !engine.disposed && engine.lifecycleToken===token &&
        live && !live.stopped && !['stopped','done','cancelled'].includes(live.state) && Date.now()<authorization.expires &&
        live.uatPermissions?.approval?.id===approval
    }}
    const save=()=>saveLedger(root,book)
    await save()
    sessions.set(key,session)
    session.timer=setTimeout(()=>recoverWorkflowChanges(root,goal.id).catch(e=>engine.log?.(e.message)),
      Math.max(1,authorization.expires-Date.now()))
    session.timer.unref()
    const tx=transaction(book,transport(root,book,session.active),save,session.active)
    await assertConsumedAuthorization(root,book.scope,book.authorizationId)
    await tx.preflight()
    for(const phase of ['prepare','execute']){
      book.phase=phase
      await save()
      await tx.apply(phase)
    }
    book.phase='checking'
    await save()
    return {changeEvidence:rows.flatMap(row=>['before','observed'].map(source=>({
      action:row.action,plans:row.plans,source,digest:digest(JSON.stringify(row[source]??row.before))
    })))}
  })
}


export function cancelWorkflowChanges(engine) {
  for (const session of sessions.values()) {
    if(session.engine===engine) void recoverWorkflowChanges(engine.stateDir,session.id)
      .catch(error=>engine.log?.('临时变更恢复待核对：'+error.message))
  }
}

// The cockpit receives a snapshot key and counts only. Never expose before-images,
// authorization material or a force-write option.
function recoveryView(book) {
  if (!book?.scope || !['recovering','releasing'].includes(book.phase)) return null
  return { snapshot: digest(JSON.stringify(book)), phase: book.phase,
    conflicts: book.rows.filter(row => row.state === 'conflict').length,
    unresolved: book.rows.filter(row => row.state === 'unresolved').length }
}

export async function workflowRecoveryView(root, id) {
  return recoveryView(await current(root, id))
}

export async function retryWorkflowRecovery(root, id, snapshot) {
  const key = join(root, 'workflow', id)
  return serial(key, async () => {
    const book = await current(root, id)
    const view = recoveryView(book)
    if (!view || !snapshot || snapshot !== view.snapshot || sessions.has(key))
      throw Error('恢复上下文已变化，请刷新目标')
    validate(book, id)
    return finish(root, book)
  })
}
