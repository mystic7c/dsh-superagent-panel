/* Read-only task reconciliation for the collaboration strip, both board groupings and member details. */
export function goalTickets(goal, queue = new Map()) {
  const tasks = new Map()
  const sources = [goal?.issues, goal?.tickets, goal?.roundTickets].filter(Array.isArray)
  for (const source of sources) for (const item of source) {
    if (!item) continue
    const ticket = typeof item.ticket === 'object' && item.ticket ? item.ticket : item
    const id = typeof item.ticket === 'string' ? item.ticket : ticket.id
    // An issue fingerprint identifies an observation, not an executable task.
    if (!id) continue
    const previous = tasks.get(id)
    tasks.set(id, { ...previous, ...ticket, id,
      state: ticket.state ?? item.state ?? previous?.state ?? '',
      title: ticket.title ?? item.title ?? previous?.title ?? id,
      acIds: [...new Set([...(previous?.acIds ?? []), ...(item.acIds ?? ticket.acIds ?? [])])] })
  }
  for (const [id, row] of queue) {
    const previous = tasks.get(id)
    if (!previous && String(row?.goal ?? row?.goalId ?? '') !== String(goal?.id ?? '')) continue
    // Queue rows describe the current execution. Issue state and original assignee may be historical.
    tasks.set(id, { ...previous, ...row, id, state: row.state ?? row.status ?? previous?.state ?? '',
      title: row.title ?? previous?.title ?? id, bot: row.bot !== undefined ? row.bot : previous?.bot,
      acIds: [...new Set([...(previous?.acIds ?? []), ...(row.acIds ?? [])])] })
  }
  return [...tasks.values()]
}

/** Match the immutable request, including its evidence. Never accept another AC's response as this decision. */
export function matchesAcReceipt(record, request, evidence) {
  return Boolean(record && request && record.kind === 'verification' && record.id
    && (!record.goalId || record.goalId === request.goalId)
    && record.attempt === `req-${request.requestId.slice(0, 48)}`
    && record.acId === request.acId && record.contractRevision === request.expectedRevision
    && record.target === request.expectedTarget && record.result === request.result
    && record.observed === evidence.trim() && record.by?.id && record.at)
}

export function goalMembers(goal, tickets) {
  const members = new Map()
  for (const item of Array.isArray(goal?.participants) ? goal.participants : []) {
    const bot = typeof item === 'string' ? item : item?.bot ?? item?.id
    if (bot) members.set(String(bot), { ...(typeof item === 'object' ? item : {}), bot: String(bot) })
  }
  for (const ticket of tickets) if (ticket.bot && !members.has(String(ticket.bot))) {
    members.set(String(ticket.bot), { bot: String(ticket.bot) })
  }
  return [...members.values()]
}

/** Completed history remains on the board, but is not a member's current assignment. */
export function memberTickets(tickets, bot) {
  return tickets.filter(ticket => ticket.bot === bot
    && ['queued', 'ready', 'preparing', 'working', 'running', 'awaiting-answer', 'gate-blocked', 'waiting', 'workflow-held'].includes(ticket.state))
}

/** Terminal Tickets a member carried stay in the collab history even after the active lane lets them go. */
export function memberHistory(tickets, bot) {
  return tickets.filter(ticket => ticket.bot === bot
    && ['closed', 'dismissed', 'deployed', 'merged', 'accepted'].includes(ticket.state))
}
