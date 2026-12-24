/* Pure, I/O-free settings impact preview shared by the Host save path and the Web client.
   Keys mirror the live.json allow-list: executor.maxConcurrent (budget),
   executor.routing / executor.workers (routing), and
   repos.<id>.workflow.execution.assistance.mode (assistance), repos.<id>.workflow.nodeRoles|stageRoles (roles).
   Missing or invalid fields fall back to the same defaults as lib/live/config.js and lib/live/repos.js. */

const ROUTED_BACKENDS = ['dsh', 'codex', 'claude']
const ROLE_ID = /^[a-z0-9][a-z0-9-]{1,63}$/

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function normalizeMaxConcurrent(value) {
  return Number.isFinite(value) && value >= 1 && value <= 20 ? Math.floor(value) : 2
}

function normalizeRouting(raw) {
  const source = isObject(raw) ? raw : {}
  return {
    ...(ROUTED_BACKENDS.includes(source.defaultBackend) ? { defaultBackend: source.defaultBackend } : {}),
    ...(Array.isArray(source.fallback)
      ? { fallback: source.fallback.filter((backend, index, list) => ROUTED_BACKENDS.includes(backend) && list.indexOf(backend) === index).slice(0, 2) }
      : {}),
  }
}

function normalizeWorkerEntry(raw) {
  const entry = isObject(raw) ? raw : {}
  return {
    enabled: entry.enabled !== false,
    ...(typeof entry.command === 'string' ? { command: entry.command.trim() } : {}),
    ...(typeof entry.model === 'string' ? { model: entry.model.trim() } : {}),
  }
}

function normalizeWorkers(raw) {
  const source = isObject(raw) ? raw : {}
  const workers = {}
  for (const backend of ROUTED_BACKENDS) {
    if (typeof source[backend] === 'boolean') workers[backend] = normalizeWorkerEntry({ enabled: source[backend] })
    else if (isObject(source[backend])) workers[backend] = normalizeWorkerEntry(source[backend])
  }
  return workers
}

function normalizeRoleMap(raw) {
  const source = isObject(raw) ? raw : {}
  const entries = Object.entries(source)
    .map(([node, role]) => [String(node).trim().toLowerCase(), typeof role === 'string' ? role.trim() : ''])
    .filter(([node, role]) => node && ROLE_ID.test(role))
    .sort(([left], [right]) => left.localeCompare(right))
  return Object.fromEntries(entries)
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function rawRepos(config) {
  return Array.isArray(config?.repos) ? config.repos : []
}

function rawRepoWorkflow(repo) {
  return isObject(repo?.workflow) ? repo.workflow : {}
}

/** Flat map of effective settings for the four preview surfaces; defaults match live loading. */
export function effectiveSettingsOf(config) {
  const executor = isObject(config?.executor) ? config.executor : {}
  const effective = {
    'executor.maxConcurrent': normalizeMaxConcurrent(executor.maxConcurrent),
    'executor.routing': normalizeRouting(executor.routing),
    'executor.workers': normalizeWorkers(executor.workers),
  }
  for (const repo of rawRepos(config)) {
    if (!isObject(repo) || typeof repo.id !== 'string' || !repo.id) continue
    const workflow = rawRepoWorkflow(repo)

    effective[`repos.${repo.id}.workflow.execution.assistance.mode`] = workflow.execution?.assistance?.mode ?? 'off'
    effective[`repos.${repo.id}.workflow.nodeRoles`] = normalizeRoleMap(workflow.nodeRoles)
    effective[`repos.${repo.id}.workflow.stageRoles`] = normalizeRoleMap(workflow.stageRoles)
  }
  return effective
}

function formatRoleMap(map) {
  const entries = Object.entries(map ?? {})
  return entries.length ? entries.map(([node, role]) => `${node}=${role}`).join(', ') : '—'
}

export function formatRouting(routing) {
  const normalized = normalizeRouting(routing)
  const head = normalized.defaultBackend ?? 'dsh'
  return normalized.fallback?.length ? [head, ...normalized.fallback].join(' > ') : head
}

export function formatWorkers(workers) {
  const normalized = normalizeWorkers(workers)
  const parts = [...ROUTED_BACKENDS].sort()
    .filter(backend => normalized[backend])
    .map(backend => {
      const entry = normalized[backend]
      return `${backend}:${entry.enabled === false ? 'off' : 'on'}${entry.command ? `(${entry.command})` : ''}${entry.model ? `[${entry.model}]` : ''}`
    })
  return parts.length ? parts.join(', ') : '—'
}

/**
 * Compare effective settings of two configs and return deterministic impact rows for real changes only.
 * Rows are new-run scoped: running tickets and historical Runs keep their original snapshots.
 */
export function impactPreviewOf(beforeConfig, afterConfig, context = {}) {
  const before = effectiveSettingsOf(beforeConfig)
  const after = effectiveSettingsOf(afterConfig)
  const running = Number.isFinite(Number(context?.running)) ? Math.max(0, Math.floor(Number(context.running))) : 0
  const rows = []
  const push = (key, kind, textKey, values) => rows.push({
    key, kind, textKey, values: { ...values, running },
    effectiveScope: 'new-runs', historySnapshot: true,
  })

  if (stable(before['executor.maxConcurrent']) !== stable(after['executor.maxConcurrent'])) {
    push('budget', 'budget', 'st.impactBudget', {
      target: 'executor', from: before['executor.maxConcurrent'], to: after['executor.maxConcurrent'],
    })
  }

  const repoSettings = new Map()
  const collect = (effective, side) => {
    for (const [key, value] of Object.entries(effective)) {
      const match = /^repos\.(.+)\.workflow\.(execution\.assistance\.mode|nodeRoles|stageRoles)$/.exec(key)
      if (!match) continue
      const [, repoId, field] = match
      if (!repoSettings.has(repoId)) repoSettings.set(repoId, {})
      repoSettings.get(repoId)[`${side}:${field}`] = value
    }
  }
  collect(before, 'before')
  collect(after, 'after')
  const repoIds = [...repoSettings.keys()].sort()
  for (const repoId of repoIds) {
    const entry = repoSettings.get(repoId)
    const assistanceBefore = entry['before:execution.assistance.mode'] ?? 'off'
    const assistanceAfter = entry['after:execution.assistance.mode'] ?? 'off'
    if (assistanceBefore !== assistanceAfter) {
      push(`assistance:${repoId}`, 'assistance', 'st.impactAssistance', {
        target: repoId, repo: repoId, from: assistanceBefore, to: assistanceAfter,
      })
    }
    for (const scope of ['nodeRoles', 'stageRoles']) {
      const left = entry[`before:${scope}`] ?? {}
      const right = entry[`after:${scope}`] ?? {}
      if (stable(left) === stable(right)) continue
      const allNodes = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()
      const roles = allNodes.filter(node => left[node] !== right[node])
      push(`roles:${repoId}:${scope}`, 'roles', 'st.impactRoles', {
        target: repoId, repo: repoId, scope, roles,
        from: formatRoleMap(left), to: formatRoleMap(right),
      })
    }
  }

  if (stable(before['executor.routing']) !== stable(after['executor.routing'])) {
    push('routing', 'routing', 'st.impactRouting', {
      target: 'executor', from: formatRouting(before['executor.routing']), to: formatRouting(after['executor.routing']),
    })
  }
  if (stable(before['executor.workers']) !== stable(after['executor.workers'])) {
    push('workers', 'workers', 'st.impactWorkers', {
      target: 'executor', from: formatWorkers(before['executor.workers']), to: formatWorkers(after['executor.workers']),
    })
  }
  return rows
}

/** Apply the previewed live.json patch keys to a copy of a config (client-side preview helper, no I/O). */
export function applySettingsPatch(config, patch) {
  const source = isObject(config) ? config : {}
  const executor = isObject(source.executor) ? source.executor : {}
  const next = {
    ...source,
    executor: {
      ...executor,
      ...(Object.hasOwn(patch ?? {}, 'executor.maxConcurrent') ? { maxConcurrent: patch['executor.maxConcurrent'] } : {}),
      ...(Object.hasOwn(patch ?? {}, 'executor.routing') ? { routing: patch['executor.routing'] } : {}),
      ...(Object.hasOwn(patch ?? {}, 'executor.workers') ? { workers: patch['executor.workers'] } : {}),
    },
    repos: rawRepos(source).map(repo => ({
      ...repo,
      workflow: {
        ...rawRepoWorkflow(repo),
        coordination: { ...(isObject(rawRepoWorkflow(repo).coordination) ? rawRepoWorkflow(repo).coordination : {}) },
        nodeRoles: { ...(isObject(rawRepoWorkflow(repo).nodeRoles) ? rawRepoWorkflow(repo).nodeRoles : {}) },
        stageRoles: { ...(isObject(rawRepoWorkflow(repo).stageRoles) ? rawRepoWorkflow(repo).stageRoles : {}) },
      },
    })),
  }
  for (const [key, value] of Object.entries(isObject(patch) ? patch : {})) {
    const match = /^repos\.(.+)\.workflow\.(coordination|execution\.assistance\.mode|nodeRoles|stageRoles)$/.exec(key)
    if (!match) continue
    const [, repoId, field] = match
    const repo = next.repos.find(item => item?.id === repoId)
    if (!repo) continue
    if (field === 'coordination') {
      repo.workflow.coordination = { ...(isObject(value) ? value : {}) }
    } else if (field === 'execution.assistance.mode') {
      repo.workflow.execution={...repo.workflow.execution,assistance:{...repo.workflow.execution?.assistance,mode:value}}
    } else {
      repo.workflow[field] = { ...(isObject(value) ? value : {}) }
    }
  }
  return next
}

/** Frozen effective snapshot attached to every new Run; later saves never mutate an existing snapshot. */
export function settingsSnapshotOf(config) {
  const effective = effectiveSettingsOf(config)
  const repos = {}
  for (const repo of rawRepos(config)) {
    if (!isObject(repo) || typeof repo.id !== 'string' || !repo.id) continue
    repos[repo.id] = {
      workflow: {
        execution: { assistance:{ mode: effective[`repos.${repo.id}.workflow.execution.assistance.mode`] ?? 'off' } },
        nodeRoles: { ...effective[`repos.${repo.id}.workflow.nodeRoles`] },
        stageRoles: { ...effective[`repos.${repo.id}.workflow.stageRoles`] },
      },
    }
  }
  const executor = isObject(config?.executor) ? config.executor : {}
  return {
    maxConcurrent: effective['executor.maxConcurrent'],
    routing: { ...effective['executor.routing'] },
    workers: { ...effective['executor.workers'] },
    ...(typeof executor.workerBackend === 'string' ? { workerBackend: executor.workerBackend } : {}),
    repos,
  }
}
