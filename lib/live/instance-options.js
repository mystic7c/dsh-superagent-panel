function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
export function instanceParams(instance) {
  const budget = isObject(instance?.budget) ? instance.budget : {}
  const model = isObject(instance?.model) ? instance.model : undefined
  return {
    preset: typeof instance?.preset === 'string' ? instance.preset : undefined,
    // A CLI instance may carry an id without a provider; `executor` reads `.model` for Claude/Codex and the pair for DSH.
    model: model && typeof model.model === 'string' && model.model
      ? { ...(typeof model.provider === 'string' && model.provider ? { provider: model.provider } : {}), model: model.model }
      : undefined,
    reasoningEffort: typeof model?.reasoningEffort === 'string' ? model.reasoningEffort : undefined,
    budget: {
      timeoutMs: Number.isInteger(budget.timeoutMs) ? budget.timeoutMs : undefined,
      idleTimeoutMs: Number.isInteger(budget.idleTimeoutMs) ? budget.idleTimeoutMs : undefined,
      maxRepairRounds: Number.isInteger(budget.maxRepairRounds) ? budget.maxRepairRounds : undefined,
    },
  }
}

/**
 * Resolve one instance into the options a worker invocation receives (§5).
 *
 * `context` carries executor defaults and the run's own constraints: `denyTools` (the system's hard
 * deny list — not a instance property), `preset`, the three budget defaults and `readOnly` (a report run).
 */
export function instanceOptions(instance, context = {}) {
  const params = instanceParams(instance)
  return {
    id: instance.id,
    backend: instance.backend,
    model: params.model,
    preset: params.preset ?? context.preset,
    denyTools: [...new Set(context.denyTools ?? [])],
    readOnly: context.readOnly === true,
    systemPromptExtra: {
      role: instance.prompt?.role ?? '',
      skills: Array.isArray(instance.skills?.prefer) ? instance.skills.prefer.slice() : [],
    },
    budget: {
      timeoutMs: params.budget.timeoutMs ?? context.timeoutMs,
      idleTimeoutMs: params.budget.idleTimeoutMs ?? context.idleTimeoutMs,
      maxRepairRounds: params.budget.maxRepairRounds ?? context.maxRepairRounds,
    },
  }
}
