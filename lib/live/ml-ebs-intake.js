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
  return { taskId, revision, digest, slices: slices.map(row => ({ id: value(row?.id), acIds: (row?.acIds ?? []).map(value) })),
    missingAcs, duplicateGoalIds: duplicates, blockers: [...new Set(blockers)], taskReady: blockers.length === 0 }
}
