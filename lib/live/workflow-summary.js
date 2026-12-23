// Restrict the projection to Host metadata. Reports and credentials stay out of the summary.
export function executionSummary({ goal, state, tickets = [], budget, rounds }) {
  if (!goal?.id || !state || state.goalId !== goal.id) return null
  const nodes = state.nodes ?? []
  const output = id => nodes.find(n => n.id === id)?.outputs ?? {}
  const ready = output('pr-ready')
  const { deployment, mergeProof } = output('await-deploy')
  const byStatus = Object.create(null)
  for (const ticket of tickets) {
    if (ticket.goalId !== goal.id) continue
    const key = ticket.status ?? 'unknown'
    byStatus[key] = (byStatus[key] ?? 0) + 1
  }
  const timeline = nodes.map(({ id, status, attempt, updatedAt, ticketId }) =>
    ({ nodeId: id, status, attempt, updatedAt, ticketId }))
  const blockers = nodes.filter(n => /wait|block|fail|human/.test(n.status))
    .map(n => ({ nodeId: n.id, code: n.lastError?.code ?? n.lastError?.class ?? n.reasonI18n?.code ?? n.status }))
  const issued = state.budget
  return {
    goalId: goal.id, status: state.status, outcome: state.outcome, endpoint: state.endpoint,
    ...(issued?.teamTickets?.length ? {ticketBreakdown:{workflow:issued.tickets-issued.teamTickets.length,
      localTeam:issued.teamTickets.length,total:issued.tickets}} : {}),
    tickets: { used: issued?.tickets ?? budget?.used, limit: issued?.limits?.tickets ?? budget?.effective, byStatus },
    rounds: { used: issued?.iterations ?? rounds?.used, limit: issued?.limits?.iterations ?? rounds?.effective },
    timeline, blockers,
    delivery: { mr: ready.pr?.number, pipelineId: deployment?.pipelineId ?? mergeProof?.pipelineId ?? ready.pipelineId,
      deployJobId: deployment?.deployJob?.id ?? mergeProof?.jobId, commit: deployment?.commit ?? mergeProof?.merge },
    uat: { instanceId: output('start-local-uat').localRun?.instanceId, status: nodes.find(n => n.id === 'local-uat')?.status },
    evidence: { verificationRecords: (state.recordRefs ?? []).filter(r => r.kind === 'verification').length },
    recoveries: { repeatedNodes: timeline.filter(n => n.attempt > 1).map(n => n.nodeId),
      invalidations: Object.keys(state.invalidations ?? {}).length }
  }
}
