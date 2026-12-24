/** Provisional mlwork intake boundary. A repository-owned E1 snapshot must be supplied before whole-task acceptance. */
const value = input => typeof input === 'string' ? input.trim() : ''
const unique = rows => new Set(rows).size === rows.length

/** @param {{sourceTask?: any, scopedAcs?: string[], existingGoals?: any[]}} [input] */
export function taskCoverage({ sourceTask, scopedAcs = [], existingGoals = [] } = {}) {
  const blockers = []
  const taskId = value(sourceTask?.taskId)
  const revision = value(sourceTask?.revision)
  const digest = value(sourceTask?.digest)
  const slices = Array.isArray(sourceTask?.slices) ? sourceTask.slices : []
  if (!/^TASK-\d{6}-\d{5}$/.test(taskId)) blockers.push('source-task-missing')
  if (taskId === 'TASK-261125-00323') blockers.push('task-excluded')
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
  // No mlwork adapter exists yet: a supplied snapshot cannot prove that the upstream task has not changed.
  if (taskId) blockers.push('source-currentness-unverified')
  return { taskId, revision, digest, slices: slices.map(row => ({ id: value(row?.id), acIds: (Array.isArray(row?.acIds) ? row.acIds : []).map(value) })),
    missingAcs, duplicateGoalIds: duplicates, blockers: [...new Set(blockers)], taskReady: blockers.length === 0 }
}

// Rebuild from the ledger on every read. An objective match alone never grants credit.
export function acceptanceChecklist(goal, goals, viewOf) {
  const identity = g => value(g.sourceTask?.taskId) || value(g.objective).match(/TASK-\d{6}-\d{5}/)?.[0]
  const taskId = identity(goal)
  if (!taskId) return null
  const source = goal.sourceTask ?? { taskId }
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
