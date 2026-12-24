import {createHash} from 'node:crypto'
// Only an explicitly bound source can contribute to external acceptance.
const value = input => typeof input === 'string' ? input.trim() : ''
const unique = rows => new Set(rows).size === rows.length

/** @param {{sourceTask?: any, scopedAcs?: string[], existingGoals?: any[]}} [input] */
export function taskCoverage({ sourceTask, scopedAcs = [], existingGoals = [] } = {}) {
  const blockers = []
  const taskId = value(sourceTask?.taskId)
  const revision = value(sourceTask?.revision)
  const digest = value(sourceTask?.digest)
  const slices = Array.isArray(sourceTask?.slices) ? sourceTask.slices : []
  if (!taskId || taskId.length>256 || /[\x00-\x1f\x7f]/.test(taskId)) blockers.push('source-task-missing')

  if (!revision || !/^[0-9a-f]{64}$/.test(digest)) blockers.push('source-version-missing')
  if (!slices.length) blockers.push('slices-missing')
  const sliceIds = slices.map(row => value(row?.id))
  if (sliceIds.some(id => !id) || !unique(sliceIds)) blockers.push('slices-duplicate-or-unnamed')
  const mapped = slices.flatMap(row => Array.isArray(row?.acIds) ? row.acIds.map(value) : [])
  if (slices.some(row => !Array.isArray(row?.acIds) || !row.acIds.length) || mapped.some(id => !id)) blockers.push('ac-mapping-missing')
  if (!unique(mapped)) blockers.push('ac-mapping-duplicate')
  const scoped = new Set(scopedAcs.map(value))
  const missingAcs = [...new Set(mapped)].filter(id => !scoped.has(id))
  if (missingAcs.length) blockers.push('scope-incomplete')
  const duplicates = existingGoals.filter(goal => goal?.sourceTask?.taskId === taskId && goal?.state !== 'done' && !goal?.stopped)
    .map(goal => goal.id)
  if (duplicates.length) blockers.push('duplicate-goal')
  // A stored snapshot cannot prove upstream freshness.
  if (taskId) blockers.push('source-currentness-unverified')
  return { taskId, revision, digest, slices: slices.map(row => ({ id: value(row?.id), acIds: (Array.isArray(row?.acIds) ? row.acIds : []).map(value) })),
    missingAcs, duplicateGoalIds: duplicates, blockers: [...new Set(blockers)], taskReady: blockers.length === 0 }
}

// Rebuild from the ledger on every read. An objective match alone never grants credit.
export function acceptanceChecklist(goal, goals, viewOf) {
  const identity = g => value(g.sourceTask?.taskId)
  const taskId = identity(goal)
  if (!taskId) return null
  const source = goal.sourceTask
  const current = viewOf(goal)
  const target = current?.contract?.target
  const slices = Array.isArray(source.slices) && source.slices.length ? source.slices :
    [{ id: 'scope', acIds: (current?.acs ?? []).map(a => a.id) }]
  const related = goals.filter(g => g.repo === goal.repo && identity(g) === taskId)
    .sort((a, b) => b.id.localeCompare(a.id)).map(g => ({ g, view: viewOf(g) }))
  const coverage = taskCoverage({ sourceTask: source, scopedAcs: slices.flatMap(s => s?.acIds ?? []),
    existingGoals: related.map(r => r.g).filter(g => g.id !== goal.id) })
  const rows = slices.flatMap(slice => !Array.isArray(slice?.acIds) ? [] : slice.acIds.map(id => {
    const history = related.flatMap(({ g, view }) => {
      const ac = view?.acs?.find(a => a.id === id)
      if (!ac) return []
      // Only out-of-scope rows already covered at the reviewed parent target qualify.
      const parent = current?.contract?.reviewedSource
      const inherited = !!parent?.target && current.contract.environment==='uat' && !current.contract.specDrift &&
        !current.acs?.some(row=>row.id===id) && view.contract?.target===parent.target &&
        !!parent.specDigest && view.contract.specDigest===parent.specDigest &&
        parent.acs.some(row=>row.id===id && row.digest===ac.digest && row.evidence===ac.evidence)
      const matches = !!source.digest && (!ac.uc || ac.uc === slice.uc) && g.sourceTask?.digest === source.digest &&
        g.sourceTask?.revision === source.revision && JSON.stringify(g.sourceTask?.slices) === JSON.stringify(source.slices) &&
        !!target && (view.contract?.target === target || inherited) && view.contract.environment === 'uat'
      return [{ goalId: g.id, target: view.contract?.target, ...(inherited ? {inherited:true} : {}), digest: ac.digest, title: ac.title,
        state: ac.state, evidence: ac.evidence, refs: ac.evidenceRefs ?? [], matches,
        valid: matches && !ac.excepted && !ac.evidenceProblems?.length && view.status === 'completed' && g.state === 'done' && !g.stopped && !view.contract?.specDrift && !!ac.digest &&
          ['单测','契约','UAT'].includes(ac.evidence) && ac.state === 'passed' && ac.validity === 'current' && !!ac.evidenceRefs?.length }]
    })
    const latest = history.find(h => h.matches)
    const exclusion = value(slice.excludedReason)
    const state = exclusion ? 'excluded' : latest?.valid ? 'passed' : latest?.state === 'failed' ? 'defect' :
      latest ? 'blocked' : history.length ? 'reference' : 'missing'
    return { slice: value(slice.id), uc: value(slice.uc), id, exclusion, state, history }
  }))
  const blockers = coverage.blockers.filter(code => code !== 'source-currentness-unverified')
  return { taskId, revision: coverage.revision, digest: coverage.digest, target, rows, blockers: coverage.blockers,
    readyForReview: !blockers.length && rows.some(r => r.state === 'passed') && rows.every(r => r.state === 'passed' && r.uc),
    taskReady: false }
}

// Keep the complete source snapshot, while narrowing only the executable scope.
export function remainingScope(draft, goals, viewOf, target) {
  const checklist = acceptanceChecklist(draft, goals, g => g === draft ? {contract:{target}} : viewOf(g))
  if (!checklist || checklist.blockers.some(b => b !== 'source-currentness-unverified'))
    throw new Error('来源清单不完整或已有活动目标')
  const scope = new Map()
  const reused = []
  for (const row of checklist.rows) {
    if (row.exclusion) continue
    if (target && row.state === 'passed') { reused.push(row.id); continue }
    if (!row.uc || !row.id) throw new Error('来源清单缺 UC/AC')
    if (!scope.has(row.uc)) scope.set(row.uc, [])
    scope.get(row.uc).push(row.id)
  }
  if (!scope.size) throw new Error('已无可执行的剩余 AC，请核对历史验收清单')
  return { reused, scope: Array.from(scope, ([uc,acIds]) => ({ uc, acIds })) }
}

// Only trusted Host callers supply capabilities. Never take tools or grants
// from the objective, repository, or HTTP request. No transition capability.
export async function appendAcceptanceRecord(engine, goalId, tools) {
  const snapshot=()=>{
    const goal=engine.goals.get(goalId)
    const list=engine.goalView(goal).checklist
    if(goal.state!=='done'||goal.stopped||!list?.target||list.blockers.length)throw Error('验收范围尚未核实')
    const checks=list.rows.filter(r=>r.state==='passed').map(r=>{
      const evidence=r.history.find(h=>h.matches)
      if(!evidence?.valid||!evidence.refs.length)throw Error('证据已失效')
      return {id:r.id,digest:evidence.digest,goalId:evidence.goalId}
    }).sort((a,b)=>a.id.localeCompare(b.id))
    if(!checks.length)throw Error('没有已核实条件')
    return JSON.stringify({repo:goal.repo,taskId:list.taskId,revision:list.revision,digest:list.digest,target:list.target,checks})
  }
  const frozen=snapshot()
  const record=JSON.parse(frozen)
  const key=createHash('sha256').update(frozen).digest('hex')
  const inspect=async()=>{
    const current=await tools.read(record.taskId)
  if(!current||current.taskId!==record.taskId||current.revision!==record.revision||current.digest!==record.digest||
    !Array.isArray(current.scope)||record.checks.some(c=>!current.scope.includes(c.id)))throw Error('来源版本或范围已变化')
    if(current.receipts?.includes(key))return true
    if(current.closed!==false||typeof tools.appendIfCurrent!=='function')throw Error('来源已关闭或缺少条件写入能力')
    return false
  }
  if(await inspect())return {key,duplicate:true}
  if(await tools.authorize({action:'append',key,record:JSON.parse(frozen)})!==true||frozen!==snapshot())
    throw Error('缺少授权或验收证据已变化')
  if(await inspect())return {key,duplicate:true}
  if(frozen!==snapshot())throw Error('验收证据已变化')
  const receipt=await tools.appendIfCurrent({record,ifMatch:record.revision,idempotencyKey:key})
  if(receipt?.key!==key||receipt.applied!==true)throw Error('写入未确认，请重新核对来源记录')
  return {key,duplicate:false}
}
