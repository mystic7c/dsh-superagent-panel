// A GitLab check receipt is an observation, never an instruction to merge.
export async function syncReadyTicket(state, ticketId, receipt) {
  if (!state?.atomic || receipt?.endpoint !== 'pr-ready' || !receipt.pipelineId || !receipt.sha
      || receipt.pr?.head !== receipt.sha || receipt.pr?.state !== 'opened') return
  await state.atomic(doc => {
    const ticket = doc.tickets?.[ticketId]
    const links = ticket?.links, mr = links?.mergeRequest, pipeline = links?.pipeline
    if (!ticket?.workflow?.stopAtMr || ticket.workflow.requiresMergeAuthorization
      || !['ci-pending','pushed','mr-open'].includes(ticket.status)
      || mr?.iid !== receipt.pr.number || mr.state !== 'opened' || mr.targetBranch !== receipt.pr.base
      || links.commit !== receipt.sha || mr.sha !== receipt.sha || (mr.headSha && mr.headSha !== receipt.sha)
      || (pipeline?.id && Number(pipeline.id) > Number(receipt.pipelineId))
      || (pipeline?.id === receipt.pipelineId && (pipeline.sha && pipeline.sha !== receipt.sha || pipeline.status === 'failed'))) return
    links.pipeline = { ...(pipeline?.id === receipt.pipelineId ? pipeline : {}), id:receipt.pipelineId,
      sha:receipt.sha, status:'success' }
    ticket.status = 'ci-passed'
    ticket.updatedAt = new Date().toISOString()
  })
}

// Legacy AC tables do not have the spec-v1 trace gate. Bind individual review
// observations to the actual implementation run and its successful test suite.
export function tableEvidence({ run, contract, review, target, ticket, repo }) {
  if (repo?.specs?.kind !== 'ac-table' || !repo.workflow?.execution || contract.risk !== 'L'
    || !run?.id || run.id !== ticket?.runId || run.ticketId !== ticket.id || run.dryRun
    || run.candidate?.commit !== target || !run.gates?.length || review?.verdict !== 'pass'
    || !Array.isArray(review.verification) || !Array.isArray(review.scenarios)
    || !Array.isArray(review.evidenceRefs) || !review.evidenceRefs.some(x=>typeof x==='string' && x.includes(target))
    || run.gates.some(g=>g.state!=='passed'||g.exitCode!==0||g.skipped||g.shadow||g.override||g.dryRun||g.timedOut
      || g.name==='method:trace'||g.command==='builtin:trace'||g.check==='builtin:trace')) return null
  const suites=run.gates.filter(g=>Array.isArray(g.passedTests) && g.passedTests.length)
  const ids = new Set()
  for (const ac of contract.acs) {
    if (ac.evidence!=='单测'|| ac.kind || !review.scenarios.includes(ac.id)) continue
    const lines = review.verification.filter(v=>typeof v==='string' && (v.startsWith(ac.id+'：')||v.startsWith(ac.id+':')))
    if (lines.length!==1 || /未执行|未通过|阻塞|未覆盖|not run|blocked/i.test(lines[0])) continue
    if (suites.some(g=>g.passedTests.some(t=>t.acId===ac.id && t.ref))) ids.add(ac.id)
  }
  return ids.size ? { ids, summary:suites.map(g=>({name:g.name,at:g.at,state:g.state,exitCode:g.exitCode,tests:g.passedTests.filter(t=>ids.has(t.acId))})) } : null
}
