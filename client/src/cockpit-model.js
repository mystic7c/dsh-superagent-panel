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
  return [...tasks.values()].map(ticket=>ticket.instanceId ? {...ticket,bot:ticket.instanceId} : ticket)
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
    if(tickets.some(t=>t.instanceId) && !tickets.some(t=>t.bot===bot)) continue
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

/** Normalise one projected evidence item; backend label/acId/ticket beat the type name. */
export function normalizeEvidence(item) {
  if (!item || typeof item !== 'object') return null
  const type = String(item.type ?? '').trim()
  const acId = String(item.acId ?? '').trim()
  const ticket = String(item.ticket ?? '').trim()
  const label = String(item.label ?? '').trim() || acId || ticket || type
  return { ...item, type, acId, ticket, label, href: typeof item.href === 'string' ? item.href : '' }
}

export function dedupeEvidence(items) {
  const merged = new Map()
  for (const raw of Array.isArray(items) ? items : []) {
    const item = normalizeEvidence(raw)
    if (!item) continue
    const key = item.acId
      ? `${item.acId}|${item.type}|${item.ticket}`
      : `${item.type}|${item.href}|${item.label}`
    const previous = merged.get(key)
    if (!previous) { merged.set(key, item); continue }
    const label = previous.label && previous.label !== previous.acId
      ? previous.label
      : (item.label && item.label !== item.acId ? item.label : previous.label || item.label)
    merged.set(key, {
      ...previous,
      href: previous.href || item.href,
      label,
      text: previous.text || item.text,
      ticket: previous.ticket || item.ticket,
    })
  }
  return [...merged.values()]
}

function conditionCounts(detail) {
  const match = String(detail ?? '').match(/(\d+)\s*\/\s*(\d+)/)
  return match ? { passed: Number(match[1]), total: Number(match[2]) } : null
}

/** Display-only merge of a single-UC goal's global and UC condition cards. */
export function dedupeConditionRows(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter(Boolean)
  const allIndex = list.findIndex(row => row.id === 'all_acs_verified')
  const ucRows = list.filter(row => String(row.id ?? '').startsWith('uc:'))
  if (allIndex < 0 || ucRows.length !== 1) {
    return list.map(row => ({ ...row, evidence: dedupeEvidence(row.evidence) }))
  }
  const all = list[allIndex]
  const uc = ucRows[0]
  const left = conditionCounts(all.detail)
  const right = conditionCounts(uc.detail)
  const equivalent = String(all.state ?? '') === String(uc.state ?? '')
    && (left && right
      ? left.passed === right.passed && left.total === right.total
      : String(all.detail ?? '') === String(uc.detail ?? ''))
  if (!equivalent) {
    return list.map(row => ({ ...row, evidence: dedupeEvidence(row.evidence) }))
  }
  return list.filter(row => row !== uc).map(row => row === all
    ? { ...row, evidence: dedupeEvidence([...(row.evidence ?? []), ...(uc.evidence ?? [])]) }
    : { ...row, evidence: dedupeEvidence(row.evidence) })
}

export function evidenceTypeGroups(items) {
  const groups = new Map()
  for (const item of dedupeEvidence(items)) {
    const key = item.type || '__other__'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(item)
  }
  return [...groups.entries()].map(([key, rows]) => ({ type: key === '__other__' ? '' : key, items: rows }))
}

/** One row per AC for the deliverable package; evidence is traced from conditions, sources and manual notes. */
export function packageAcRows(goal) {
  const specs = Array.isArray(goal?.specs?.acs) ? goal.specs.acs : []
  const conditions = dedupeConditionRows(Array.isArray(goal?.progress?.conditions)
    ? goal.progress.conditions : Array.isArray(goal?.doneWhen) ? goal.doneWhen : [])
  const sources = Array.isArray(goal?.acSources) ? goal.acSources : []
  const manual = Array.isArray(goal?.acEvidence) ? goal.acEvidence : []
  const rows = new Map()
  const ensure = (id, seed = {}) => {
    const key = String(id ?? '').trim()
    if (!key) return null
    if (!rows.has(key)) rows.set(key, { id: key, title: '', type: '', evidence: [] })
    const row = rows.get(key)
    if (seed.title && !row.title) row.title = String(seed.title)
    if (seed.type && !row.type) row.type = String(seed.type)
    return row
  }
  for (const ac of specs) ensure(ac?.id, { title: ac?.title ?? '', type: ac?.type ?? '' })
  for (const source of sources) ensure(source?.acId, { type: source?.kind === 'manual' ? '人工' : '' })
  for (const entry of manual) ensure(entry?.acId, { type: '人工' })
  for (const condition of conditions) {
    for (const item of Array.isArray(condition?.evidence) ? condition.evidence : []) {
      if (item?.acId) ensure(item.acId, { type: item.type ?? '' })
    }
  }
  for (const row of rows.values()) {
    const source = sources.find(item => String(item?.acId) === row.id)
    const manualEntry = manual.find(item => String(item?.acId) === row.id)
    const conditionEvidence = []
    const states = []
    for (const condition of conditions) {
      const matched = (Array.isArray(condition?.evidence) ? condition.evidence : [])
        .filter(item => String(item?.acId ?? '') === row.id)
      if (!matched.length) continue
      conditionEvidence.push(...matched)
      states.push(String(condition?.state ?? ''))
    }
    const result = source?.result
    const state = result === 'failed' ? 'unmet'
      : result === 'passed' || source?.kind === 'manual' || manualEntry ? 'met'
        : states.includes('met') ? 'met'
          : states.some(value => value === 'unmet' || value === 'failed') ? 'unmet'
            : states.includes('waiting') ? 'waiting' : 'unknown'
    const evidence = [...conditionEvidence]
    if (source) {
      const item = normalizeEvidence({
        acId: row.id,
        type: source.kind === 'manual' ? '人工' : '工单',
        label: source.ticket || source.text || row.id,
        ticket: source.ticket ?? '',
        href: source.kind === 'manual' ? '/superagent#/cockpit' : '',
        manual: source.kind === 'manual',
        text: source.text ?? '',
      })
      if (item) evidence.push(item)
    }
    if (manualEntry) {
      const item = normalizeEvidence({
        acId: row.id, type: '人工', label: manualEntry.text || row.id,
        href: '/superagent#/cockpit', manual: true, text: manualEntry.text ?? '',
      })
      if (item) evidence.push(item)
    }
    row.state = state
    row.evidence = dedupeEvidence(evidence)
  }
  return [...rows.values()]
}
