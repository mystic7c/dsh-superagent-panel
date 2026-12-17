/**
 * UC-COLLAB-GOAL-EXEC: workflow nodes run through the goal's active collaboration instances.
 *
 * Shared by dispatch resolution (workflow-run / executor), task linking and auto-dispatch dedupe: one lock key per
 * (collaboration, plan task) serializes ticket creation across those entry points so a task gets at most one Ticket
 * and that Ticket always carries the workflow fields.
 */
import { resolveNodeRole } from './roles.js'

export const COLLAB_NODE_BLOCKED = 'collab-instance'
const UNUSABLE_INSTANCE = new Set(['exited', 'needs-reassignment', 'handoff'])
const CLOSED_TASK = new Set(['obsolete', 'stopped', 'succeeded'])

const text = value => (typeof value === 'string' ? value.trim() : '')
const locks = new Map()

/** Serialize async work per key inside one process. */
export async function withTaskLock(key, fn) {
  const prior = locks.get(key) ?? Promise.resolve()
  /** @type {(value?: any) => void} */
  let release = () => {}
  const gate = new Promise(resolve => { release = resolve })
  const chained = prior.then(() => gate)
  locks.set(key, chained)
  await prior.catch(() => {})
  try {
    return await fn()
  } finally {
    release()
    if (locks.get(key) === chained) locks.delete(key)
  }
}

export const collaborationTaskLockKey = (collaborationId, taskId) =>
  `collab-task:${String(collaborationId ?? '')}:${String(taskId ?? '')}`

/**
 * Plan task → workflow node match. Explicit nodeId beats taskRole, which beats role mapping.
 * A task explicitly bound to another node/taskRole never matches by role.
 */
export function taskMatchesNode(task, node, nodeRole) {
  if (!task || !node) return 0
  if (CLOSED_TASK.has(task.status)) return 0
  const nodeId = text(node.id)
  if (text(task.nodeId)) return nodeId && text(task.nodeId) === nodeId ? 3 : 0
  const taskRole = text(node.taskRole)
  if (text(task.taskRole)) return taskRole && text(task.taskRole) === taskRole ? 2 : 0
  return nodeRole?.roleId && task.roleId === nodeRole.roleId ? 1 : 0
}

export function findTaskForNode({ plan, node, nodeRole }) {
  let best = null
  let bestScore = 0
  for (const task of plan?.tasks ?? []) {
    const score = taskMatchesNode(task, node, nodeRole)
    if (score > bestScore) {
      best = task
      bestScore = score
    }
  }
  return best
}

/**
 * True when a plan task belongs to a workflow node and must not be auto-dispatched outside the workflow controller.
 * @param {any} task
 * @param {{ nodes?: any[], repo?: any, roles?: any[] }} [options]
 */
export function taskMappedToWorkflowNode(task, { nodes = [], repo, roles = [] } = {}) {
  if (!task) return false
  if (text(task.nodeId) || text(task.taskRole)) return true
  for (const node of nodes ?? []) {
    if (!node || (node.kind ?? 'bot') !== 'bot') continue
    const nodeRole = resolveNodeRole(node, { repo, roles })
    if (taskMatchesNode(task, node, nodeRole) > 0) return true
  }
  return false
}

/**
 * Pick one available instance of `roleId` belonging to the collaboration scope.
 * Deterministic: preferred task assignee first, then idle > planned > waiting > running, then id.
 */
export function selectCollaborationInstance({ collabId, goalId, roleId, instances = [], preferredId = '' }) {
  const own = (instances ?? []).filter(item => item && item.roleId === roleId)
  const inScope = own.filter(item => {
    const scope = item.scope ?? {}
    if (scope.collaborationId !== collabId) return false
    if (scope.goalId && goalId && scope.goalId !== goalId) return false
    return true
  })
  const usable = inScope.filter(item => !UNUSABLE_INSTANCE.has(item.status))
  const rank = status => (status === 'idle' ? 0 : status === 'planned' ? 1 : status === 'waiting' ? 2 : status === 'running' ? 3 : 4)
  const sorted = [...usable].sort((a, b) => {
    if (preferredId) {
      if (a.id === preferredId && b.id !== preferredId) return -1
      if (b.id === preferredId && a.id !== preferredId) return 1
    }
    const delta = rank(a.status) - rank(b.status)
    return delta || String(a.id).localeCompare(String(b.id))
  })
  return { instance: sorted[0] ?? null, candidates: sorted.map(item => item.id),
    inScope: inScope.length, rejected: inScope.length - usable.length }
}

/**
 * Resolve the collaboration endpoint for a workflow node dispatch.
 * → null when the old Bot dispatch path applies (no active collaboration, coordination disabled, or explicit Bot).
 * → { blocked, reason } when the collaboration owns the node but no usable instance/task exists (wait, never bypass).
 * → { collaboration, plan, task, instance, nodeRole } when the node can dispatch through the instance.
 * @returns {Promise<null | { blocked: string|null, reason: any, collaboration: any, nodeRole: any,
 *   plan: any, task: any, instance: any }>}
 */
export async function resolveNodeCollaboration({ engine, goal, node, repo }) {
  const coord = engine?.coordination
  if (!coord || typeof coord.activeForGoal !== 'function' || typeof coord.collaborationView !== 'function') return null
  const goalId = text(goal?.id)
  if (!goalId) return null
  const raw = coord.activeForGoal(goalId)
  if (!raw || !['preparing', 'active'].includes(raw.status)) return null
  if (repo?.workflow?.coordination?.enabled !== true) return null
  if ((node?.kind ?? 'bot') !== 'bot') return null
  const workflow = repo?.workflow ?? {}
  if (text(node?.botId) || text(workflow.nodeBots?.[node?.taskRole]) || text(workflow.stageBots?.[node?.lifecycleStage])) return null
  const roles = engine.roles?.rolesView?.().roles ?? []
  const nodeRole = resolveNodeRole(node, { repo, roles })
  const view = coord.collaborationView(raw.id) ?? raw
  const blocked = (reason, { plan = null, task = null, instance = null } = {}) => ({
    blocked: COLLAB_NODE_BLOCKED, reason, collaboration: view, nodeRole, plan, task, instance,
  })
  if (nodeRole.blocked) {
    return blocked(`岗位映射不可用（${nodeRole.blocked}）：${nodeRole.reason ?? nodeRole.blocked}`, { plan: null, task: null, instance: null })
  }
  if (!nodeRole.roleId) return blocked('节点没有可用的岗位映射，等待改派', { plan: null, task: null, instance: null })
  const plan = (view.plans ?? []).find(item => item.id === view.currentPlanId) ?? null
  if (!plan) return blocked('活跃协同尚无已采纳计划，节点等待计划采纳或改派', { plan: null, task: null, instance: null })
  const task = findTaskForNode({ plan, node, nodeRole })
  if (!task) {
    return blocked(`活跃协同计划 ${plan.id} 中没有节点 ${node.id}（${node.taskRole ?? nodeRole.roleId}）对应的任务，等待改派`,
      { plan, task: null, instance: null })
  }
  const instances = engine.roles?.allInstances?.() ?? []
  const selection = selectCollaborationInstance({
    collabId: view.id, goalId, roleId: nodeRole.roleId, instances,
    preferredId: task.instanceId || task.assigneeInstanceId || '',
  })
  if (!selection.instance) {
    return blocked(`岗位 ${nodeRole.roleId} 在协同 ${view.id} 中没有可用实例（任务 ${task.id}，候选 ${selection.inScope} 个，其中不可用 ${selection.rejected} 个），等待改派`,
      { plan, task, instance: null })
  }
  return { blocked: null, reason: null, collaboration: view, plan, task, instance: selection.instance, nodeRole }
}

/**
 * Link a Ticket to its collaboration plan task (both directions) and to an instance task.
 * Caller holds collaborationTaskLockKey(collabId, taskId). Idempotent when called twice with the same Ticket.
 */
export async function linkCollaborationTaskTicket({ engine, collaborationId, planId, taskId, instance,
  ticket, nodeId = '', roleId = '', roleVersion = null, actor = null }) {
  const coord = engine.coordination
  const view = coord.collaborationView(collaborationId)
  const plan = (view.plans ?? []).find(item => item.id === planId)
    ?? (view.plans ?? []).find(item => item.id === view.currentPlanId)
  if (!plan) throw new Error(`协同计划不存在：${planId}`)
  const task = (plan.tasks ?? []).find(item => item.id === taskId)
  if (!task) throw new Error(`协同计划任务不存在：${taskId}`)
  if (task.ticketId && task.ticketId !== ticket.id) {
    return { conflict: true, existingTicketId: task.ticketId }
  }
  let inst = instance
  if (task.instanceId) {
    const assigned = (engine.roles?.allInstances?.() ?? []).find(item => item.id === task.instanceId)
    if (assigned && !UNUSABLE_INSTANCE.has(assigned.status)) inst = assigned
  }
  if (!inst) throw new Error(`任务 ${taskId} 没有可用实例`)
  let instanceTaskId = task.instanceTaskId
  if (!instanceTaskId || task.instanceId !== inst.id) {
    const key = `workflow:${collaborationId}:${plan.id}:${task.id}:task`
    const updated = await engine.roles.instanceAction(inst.id, 'task.add', {
      title: task.title || ticket.title || `节点 ${nodeId || taskId}`,
      status: ['ready', 'waiting', 'active', 'succeeded', 'failed', 'stopped', 'obsolete'].includes(task.status)
        ? task.status : 'ready',
      idempotencyKey: key,
      ticketId: ticket.id,
    }, { actor })
    const added = (updated.tasks ?? []).find(item => item.idempotencyKey === key)
      ?? (updated.tasks ?? []).find(item => item.ticketId === ticket.id)
    instanceTaskId = added?.id ?? instanceTaskId
  }
  if (instanceTaskId) {
    try {
      await engine.roles.instanceAction(inst.id, 'task.update', {
        taskId: instanceTaskId, ticketId: ticket.id,
        ...(task.status === 'active' ? { status: 'active' } : {}),
      }, { actor })
    } catch { /* instance task already linked or removed: the plan task remains the source of truth */ }
  }
  const link = {
    collaborationId: view.id,
    planId: plan.id,
    taskId: task.id,
    instanceId: inst.id,
    ...(instanceTaskId ? { instanceTaskId } : {}),
    roleId: roleId || inst.roleId || task.roleId || null,
    roleVersion: roleVersion ?? inst.roleVersion ?? task.roleVersion ?? null,
    ...(nodeId ? { nodeId } : {}),
    ...(task.taskRole ? { taskRole: task.taskRole } : {}),
  }
  await coord.updateTask(collaborationId, task.id, {
    ticketId: ticket.id,
    ...(nodeId ? { nodeId } : {}),
    instanceId: inst.id,
    ...(instanceTaskId ? { instanceTaskId } : {}),
    ...(inst.name ? { instanceName: inst.name } : {}),
  }, { actor })
  const apply = target => { if (target) target.collaboration = link }
  if (engine.state?.atomic) await engine.state.atomic(doc => { apply(doc.tickets?.[ticket.id]) })
  else if (engine.state?.tickets?.[ticket.id]) apply(engine.state.tickets[ticket.id])
  apply(ticket)
  return { conflict: false, link, task: { ...task, ticketId: ticket.id }, instance: inst }
}

/**
 * Workflow-run calls this under the task lock: persist workflow fields on the Ticket, link it to the plan task and
 * return the collaboration link for the dispatch record.
 */
export async function adoptCollaborationTicket({ engine, collab, ticket, persistence, nodeId, actor = null }) {
  const linkResult = await linkCollaborationTaskTicket({
    engine, collaborationId: collab.collaboration.id, planId: collab.plan.id, taskId: collab.task.id,
    instance: collab.instance, ticket, nodeId, actor,
  })
  if (linkResult.conflict) return linkResult
  if (persistence) await persistence()
  return linkResult
}
