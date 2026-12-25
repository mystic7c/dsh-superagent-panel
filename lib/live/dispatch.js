/** Instance selection belongs to the owning workflow, collaboration or ordinary ticket. */
export function instanceDispatch(instanceId, { collaboration = false, workflow = false } = {}) {
  if (typeof instanceId !== 'string' || !instanceId.trim()) throw new Error('缺少岗位实例')
  const source = collaboration ? 'collab-instance' : workflow ? 'workflow-instance' : 'ticket-instance'
  const picked = 'instance:' + instanceId.toLowerCase()
  return { source, nodeSource: source, picked, candidates: [picked], reason: source,
    because: '冻结岗位实例 ' + instanceId, cacheHit: false, degraded: null, blocked: null }
}
