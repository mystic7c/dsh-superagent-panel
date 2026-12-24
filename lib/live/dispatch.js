/**
 * Bot dispatch (worker-bots 1.5.0 §2): three layers, at most one model call.
 *
 *   1. explicit — `repos[].bot`, `ticket.botOverride`, or the Ticket text naming a bot ("让 ml-ebs用户 bot 去做"):
 *      the operator knows better than the model and this layer never calls one. A declared bot that does not exist
 *      falls through; a declared bot whose backend is down still runs (the executor refuses with a clear reason,
 *      nothing is swapped behind the operator's back).
 *   2. pick — candidates are every bot whose backend is available *right now* (`backend-capability.js`);
 *      one model call reads each bot's own `whenToUse` plus the ticket and answers `{botId, because}`.
 *      Skipped without a call when the explicit layer hit, when exactly one bot is available, or on a cache hit.
 *   3. default — `executor.bot`, with the degradation recorded on the run when the pick could not happen.
 *
 * The capability model is gone: a bot never declares what it can do, and the picker never filters on it.
 * The dangerous behaviour is stopped by the gates / sandbox / deny rules, not by dispatch metadata.
 */
import { botAvailability } from './backend-capability.js'
import { DEFAULT_BOT_ID, botsDigest, digestOf } from './worker-bot.js'
import { callSystemOne, clampJudgeState } from './judge.js'
import { resolveNodeRole } from './roles.js'

/** Where the chosen bot came from — the execution page renders one label per source. */
export const DISPATCH_SOURCES = Object.freeze(['explicit-repo', 'explicit-ticket', 'explicit-text', 'pick', 'default'])
/** Why the pick could not happen. Every code degrades to `executor.bot` and stays visible on the run (§2.4). */
export const DISPATCH_DEGRADED = Object.freeze(['pick-unavailable', 'pick-failed', 'pick-invalid', 'pick-none', 'no-candidate'])

const DEGRADED_TEXT = {
  'pick-unavailable': '决策模型不可用',
  'pick-failed': '决策模型调用失败',
  'pick-invalid': '决策模型返回了候选之外的 Bot',
  'pick-none': '决策模型认为都不合适',
  'no-candidate': '没有后端可用的 Bot',
}

/**
 * Normalize both sides of the "the Ticket names a bot" match: case and whitespace are noise, so `ml-ebs 用户`
 * matches a bot named `ml-ebs用户`. Names shorter than this never match — a two-character name would fire on
 * ordinary prose.
 */
const TEXT_NAME_MIN = 4
const textKey = value => String(value ?? '').toLowerCase().replace(/\s+/gu, '')

/** The bot a Ticket names in its own text, if any: longest matching name/id wins, deterministically. */
export function namedBotOf(ticket, bots, allowedIds = []) {
  const haystack = textKey(`${ticket?.title ?? ''}\n${ticket?.body ?? ''}`)
  if (!haystack) return undefined
  let best
  for (const bot of bots) {
    if (allowedIds.length && !allowedIds.includes(bot.id)) continue
    for (const raw of [bot.name, bot.id]) {
      const key = textKey(raw)
      if (key.length < TEXT_NAME_MIN || !haystack.includes(key)) continue
      if (!best || key.length > best.key.length) best = { bot, key }
    }
  }
  return best?.bot
}

/** The option key that means "no candidate fits"; a bot id is never this value. */
const NONE_OPTION = '__none__'

/**
 * One System One request for the pick: the ticket + each candidate's own `whenToUse` as the state, and one `choice`
 * question whose options are the candidates (plus `__none__`). The decision model is a System One endpoint — the same
 * one the intake judge uses — so it answers options with probabilities, never free-form JSON.
 */
export function pickRequestOf(ticket, candidates, repoId) {
  const criteria = {}
  for (const bot of candidates) {
    criteria[bot.id] = `${bot.name}：${String(bot.whenToUse || bot.description || '').slice(0, 300)}`
  }
  criteria[NONE_OPTION] = '都不合适：没有 Bot 的 whenToUse 覆盖这一单，宁可回退默认 Bot'
  return {
    state: clampJudgeState(JSON.stringify(dispatchRequestOf(ticket, candidates, repoId))),
    questions: {
      pick: {
        type: 'choice',
        instructions: '这一单应该派给哪一个 Bot？结合工单内容与所属仓库，按每个 Bot 自己写的「什么时候派给它」判断。',
        criteria,
      },
    },
  }
}

/** A probability as a short display string; undefined when the provider returned no distribution. */
function probabilityText(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `（p=${value.toFixed(2)}）` : ''
}

const MODEL_CACHE_MAX = 500
const BUDGET_WINDOW_MS = 60_000

/** @type {Map<string, {at:number, botId:string|null, because:string}>} */
const pickCache = new Map()
/** @type {Map<string, Promise<any>>} */
const inFlight = new Map()
const budget = { windowStart: 0, used: 0 }

export function clearDispatchCache() {
  pickCache.clear()
  inFlight.clear()
  budget.windowStart = 0
  budget.used = 0
}

export function dispatchCacheSize() {
  return pickCache.size
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Cache key = digest(candidate ids, their whenToUse, ticket digest, repository) — §2.3. */
export function dispatchCacheKey(ticket, candidates, repoId) {
  return digestOf({
    candidates: candidates.map(bot => bot.id),
    whenToUse: candidates.map(bot => bot.whenToUse ?? ''),
    // The same title/body in another repository is a different question: a Bot's whenToUse names repositories.
    repo: typeof repoId === 'string' ? repoId : '',
    ticket: digestOf({ title: ticket.title ?? '', body: ticket.body ?? '' }),
  })
}

/**
 * What the model is told: every candidate's identity and self-description, plus the ticket (bounded) and the repository
 * it belongs to. The repository is the only signal that can tell two Bots apart when one of them names its project
 * (`ml-ebs项目开发…`) and the other claims all implementation work — leaving it out made that Bot unreachable.
 */
export function dispatchRequestOf(ticket, candidates, repoId) {
  const title = String(ticket?.title ?? '')
  const body = String(ticket?.body ?? '')
  const repo = typeof repoId === 'string' ? repoId.trim() : ''
  return {
    ticket: {
      title: title.slice(0, 400),
      body: body.slice(0, 4000),
      ...(title.length > 400 || body.length > 4000 ? { truncated: true } : {}),
    },
    ...(repo ? { repo } : {}),
    candidates: candidates.map(bot => ({
      id: bot.id,
      name: bot.name,
      description: bot.description ?? '',
      whenToUse: bot.whenToUse ?? '',
    })),
  }
}

/**
 * Turn one System One `pick` answer into a pick, or into the one degradation code that says why it isn't one.
 * The answer carries a `choice` (an option key) and, usually, a probability per option. An id outside the candidate
 * set is `pick-invalid` — never "the closest bot". `__none__` means the model found no Bot suitable.
 *
 * @param {any} answer the `answers.pick` object
 * @param {string[]} candidateIds
 * @returns {{ok:true, botId:string|null, because:string} | {ok:false, degraded:string, reason:string}}
 */
export function interpretPick(answer, candidateIds) {
  if (!answer || typeof answer !== 'object') {
    return { ok: false, degraded: 'pick-failed', reason: '模型没有回答派单问题' }
  }
  const choice = typeof answer.choice === 'string' ? answer.choice.trim() : ''
  if (!choice) return { ok: false, degraded: 'pick-failed', reason: '模型的派单答案没有 choice' }
  const probability = probabilityText(answer.probabilities?.[choice])
  if (choice === NONE_OPTION) return { ok: true, botId: null, because: probability }
  if (!candidateIds.includes(choice)) {
    return { ok: false, degraded: 'pick-invalid', reason: `模型选择了候选之外的 Bot：${choice}` }
  }
  return { ok: true, botId: choice, because: `模型按 whenToUse 选 ${choice}${probability}` }
}

/**
 * One System One request for the pick; the same endpoint/model/token as the intake judge, so a working intake judge
 * means a working picker. Returns the `answers.pick` object.
 *
 * @param {{endpoint?:string, model?:string, token?:string, ticket?:any, candidates?:any[], repoId?:string,
 *   timeoutMs?:number, fetchImpl?:Function, signal?:AbortSignal}} [options]
 * @returns {Promise<any>}
 */
export async function callPickModel({ endpoint, model, token, ticket, candidates = [], repoId, timeoutMs = 6000,
  fetchImpl, signal } = {}) {
  const reply = await callSystemOne({ endpoint, model, token, ...pickRequestOf(ticket, candidates, repoId), timeoutMs, fetchImpl, signal })
  const answer = reply?.answers?.pick
  if (!answer || typeof answer !== 'object') {
    const error = /** @type {any} */ (new Error('决策模型返回里没有 pick 答案'))
    error.code = 'MODEL_EMPTY'
    throw error
  }
  return answer
}

function modelSettings(config, ctx) {
  const decision = config?.eval?.decision ?? {}
  return {
    endpoint: typeof decision.endpoint === 'string' ? decision.endpoint.trim() : '',
    model: typeof decision.model === 'string' ? decision.model.trim() : '',
    timeoutMs: Number.isFinite(decision.timeoutMs) && decision.timeoutMs >= 500 ? decision.timeoutMs : 6000,
    token: ctx?.decisionToken,
  }
}

/** Ask the decision model once, with cache, in-flight reuse and the per-window call budget. */
async function pickByModel({ ticket, candidates, repoId, config, ctx }) {
  const dispatchConfig = config?.executor?.dispatch ?? {}
  const cacheSeconds = Number.isFinite(dispatchConfig.cacheSeconds) ? dispatchConfig.cacheSeconds : 600
  const maxPerPoll = Number.isFinite(dispatchConfig.maxPerPoll) ? dispatchConfig.maxPerPoll : 10
  const key = dispatchCacheKey(ticket, candidates, repoId)
  if (cacheSeconds > 0) {
    const hit = pickCache.get(key)
    if (hit && Date.now() - hit.at < cacheSeconds * 1000) {
      return { ok: true, botId: hit.botId, because: hit.because, cacheHit: true }
    }
  }
  const settings = modelSettings(config, ctx)
  if (!settings.endpoint || !settings.model) {
    return { ok: false, degraded: 'pick-unavailable', reason: '决策模型未配置（eval.decision.endpoint/model）' }
  }
  const now = Date.now()
  if (now - budget.windowStart >= BUDGET_WINDOW_MS) {
    budget.windowStart = now
    budget.used = 0
  }
  if (budget.used >= maxPerPoll) {
    return { ok: false, degraded: 'pick-unavailable', reason: '本轮轮询的模型调用额度已用完' }
  }
  if (inFlight.has(key)) {
    const shared = await inFlight.get(key)
    return { ...shared, cacheHit: false }
  }
  budget.used += 1
  const attempt = (async () => {
    try {
      const answer = await callPickModel({
        endpoint: settings.endpoint,
        model: settings.model,
        token: settings.token,
        ticket,
        candidates,
        repoId,
        timeoutMs: settings.timeoutMs,
        fetchImpl: ctx?.fetchImpl,
      })
      const interpreted = interpretPick(answer, candidates.map(bot => bot.id))
      if (!interpreted.ok) {
        const failure = /** @type {any} */ (interpreted)
        return { ok: false, degraded: failure.degraded, reason: failure.reason }
      }
      if (cacheSeconds > 0) {
        pickCache.set(key, { at: Date.now(), botId: interpreted.botId, because: interpreted.because })
        if (pickCache.size > MODEL_CACHE_MAX) pickCache.delete(pickCache.keys().next().value)
      }
      return { ok: true, botId: interpreted.botId, because: interpreted.because }
    } catch (error) {
      const code = /** @type {any} */ (error)?.code
      if (code === 'MODEL_HTTP' || code === 'MODEL_TIMEOUT' || code === 'MODEL_EMPTY') {
        return { ok: false, degraded: 'pick-unavailable', reason: /** @type {Error} */ (error).message }
      }
      // A fetch rejection is "the model is unreachable"; a malformed answer is a failed call, not an unavailable one.
      return { ok: false, degraded: 'pick-unavailable', reason: `模型调用失败：${/** @type {Error} */ (error)?.message ?? error}` }
    } finally {
      inFlight.delete(key)
    }
  })()
  inFlight.set(key, attempt)
  return { ...(await attempt), cacheHit: false }
}

function resultOf({ source, picked, because, candidates, skipped = [], cacheHit = false, degraded = null, configDigest }) {
  return {
    botId: picked ?? null,
    picked: picked ?? null,
    source,
    reason: because,
    because,
    candidates,
    skipped,
    cacheHit,
    degraded: degraded ?? null,
    configDigest,
  }
}

/** The bot that takes over when the pick cannot happen: `executor.bot`, else the first bot that exists. */
function defaultBotOf(config, bots) {
  const id = config?.executor?.bot ?? DEFAULT_BOT_ID
  return bots.find(bot => bot.id === id) ?? bots.find(bot => bot.id === DEFAULT_BOT_ID) ?? bots[0]
}

/**
 * Resolve one Ticket's bot.
 *
 * @param {{title?:string, body?:string, botOverride?:string, repoId?:string}} ticket
 * @param {any} config live config
 * @param {any[]} bots every bot in the store (built-ins included)
 * @param {{ctx?:any, stateDir?:string, repoId?:string, decisionToken?:string, fetchImpl?:Function,
 *   versions?:Record<string,string>, probe?:Function}} [options] `probe`/`versions` are test seams.
 * @returns {Promise<object>} the run.dispatch record (see resultOf)
 */
export async function resolveDispatch(ticket, config, bots, options = {}) {
  const list = Array.isArray(bots) ? bots.filter(bot => isObject(bot) && typeof bot.id === 'string') : []
  const repo = config?.repos?.find?.(item => item.id === options.repoId)
  const repoBotIds = Array.isArray(repo?.bots)
    ? repo.bots.filter(id => typeof id === 'string' && id)
    : []
  const configDigest = digestOf({
    bots: botsDigest(list),
    bot: config?.executor?.bot ?? DEFAULT_BOT_ID,
    dispatch: config?.executor?.dispatch,
    repoBots: [...repoBotIds].sort(),
  })
  const probe = options.probe ?? botAvailability
  const checks = []
  for (const bot of list) {
    const answer = await probe(bot, {
      ctx: options.ctx,
      config,
      stateDir: options.stateDir,
      ...(options.versions?.[bot.backend] ? { version: options.versions[bot.backend] } : {}),
    })
    checks.push({ bot, state: answer?.state ?? 'unverified', reason: answer?.reason ?? '' })
  }
  const candidates = checks.filter(check => check.state === 'available').map(check => check.bot)
  const candidateIds = candidates.map(bot => bot.id)
  const skipped = checks.filter(check => check.state !== 'available')
    .map(check => ({ id: check.bot.id, backend: check.bot.backend, state: check.state, reason: check.reason }))
  // The repository's multi-Bot selection is a candidate range, not an explicit pick: narrow the available set to
  // the chosen Bots, then let the single-candidate / model path decide inside it. Empty means no restriction.
  const scopedCandidates = repoBotIds.length
    ? candidates.filter(bot => repoBotIds.includes(bot.id))
    : candidates
  const scopedIds = scopedCandidates.map(bot => bot.id)

  // 1. Explicit: the ticket's manual choice, then the repository's legacy single Bot. An id that is not in the
  //    store falls through (a removed built-in was already dropped at load, §7.4) instead of failing the run.
  const overrideId = typeof ticket?.botOverride === 'string' ? ticket.botOverride.trim().toLowerCase() : ''
  const repoBotId = typeof repo?.bot === 'string' ? repo.bot : ''
  for (const [id, source] of [[overrideId, 'explicit-ticket'], [repoBotId, 'explicit-repo']]) {
    if (!id) continue
    const bot = list.find(item => item.id === id)
    if (!bot) continue
    return resultOf({ source, picked: bot.id, candidates: candidateIds, skipped, configDigest,
      because: source === 'explicit-ticket' ? '工单手动指定' : `仓库 ${options.repoId ?? ''} 指定`.trim() })
  }

  // The Ticket may say who should do it ("让 ml-ebs用户 bot 去测"). That is still an operator instruction, so it beats
  // the model pick — but never the fields above, and never the repository's candidate range (§2.2 scope).
  const named = namedBotOf(ticket, list, repoBotIds)
  if (named) {
    return resultOf({ source: 'explicit-text', picked: named.id, candidates: candidateIds, skipped, configDigest,
      because: `工单正文点名 ${named.name || named.id}` })
  }

  const defaultBot = defaultBotOf(config, list)

  const scopeNote = repoBotIds.length ? `；仓库只允许 ${repoBotIds.join(' / ')}` : ''

  // No backend can run anything (or none inside the repository's range): the default Bot is still the answer
  // (§2.4), and the operator sees why.
  if (!scopedCandidates.length) {
    return resultOf({ source: 'default', picked: defaultBot?.id, candidates: [], skipped, configDigest,
      degraded: 'no-candidate',
      because: `${DEGRADED_TEXT['no-candidate']}${scopeNote}${defaultBot ? `，回退 ${defaultBot.id}` : ''}` })
  }

  // 2. One candidate needs no model call.
  if (scopedCandidates.length === 1) {
    return resultOf({ source: 'pick', picked: scopedCandidates[0].id, candidates: scopedIds, skipped, configDigest,
      because: repoBotIds.length
        ? `仓库只允许 ${repoBotIds.join(' / ')}，其中只有 ${scopedCandidates[0].id} 可用`
        : '只有这一个可用 Bot，未调模型' })
  }

  // 3. Pick.
  const subject = { title: String(ticket?.title ?? ''), body: String(ticket?.body ?? '') }
  // The repository is part of the question: `options.repoId` is the repository this poll resolved, and a Ticket
  // created without one still carries its own id.
  const repoId = typeof options.repoId === 'string' && options.repoId ? options.repoId
    : (typeof ticket?.repoId === 'string' ? ticket.repoId : '')
  const choice = await pickByModel({ ticket: subject, candidates: scopedCandidates, repoId, config, ctx: options })
  if (choice.ok && choice.botId) {
    return resultOf({ source: 'pick', picked: choice.botId, candidates: scopedIds, skipped, configDigest,
      cacheHit: choice.cacheHit === true, because: choice.because })
  }
  if (choice.ok && choice.botId === null) {
    return resultOf({ source: 'default', picked: defaultBot?.id, candidates: scopedIds, skipped, configDigest,
      degraded: 'pick-none', cacheHit: choice.cacheHit === true,
      because: `${DEGRADED_TEXT['pick-none']}${choice.because}${scopeNote}${defaultBot ? `，回退 ${defaultBot.id}` : ''}` })
  }
  return resultOf({ source: 'default', picked: defaultBot?.id, candidates: scopedIds, skipped, configDigest,
    degraded: choice.degraded, because: `${DEGRADED_TEXT[choice.degraded] ?? '派单失败'}：${choice.reason}${scopeNote}${defaultBot ? `，回退 ${defaultBot.id}` : ''}` })
}

/** One English log line; the panel renders its own localized labels from source/degraded. */
export function dispatchSummary(result) {
  const picked = result?.picked ?? result?.botId ?? '(none)'
  return `${picked} <- ${result?.source ?? '?'}${result?.degraded ? ` [${result.degraded}]` : ''}${result?.cacheHit ? ' (cache)' : ''}`
}

/** Where a node's bot could not be resolved; the node waits for a person instead of silently taking another bot. */
export const NODE_DISPATCH_BLOCKED = Object.freeze(['node-explicit', 'node-bot', 'stage-bot', 'no-default'])

/**
 * T04/M03: resolve the Bot for one workflow node.
 *
 * Unlike `resolveDispatch`, the first two layers are **assignments**: a node Bot named on the node, in the repository's
 * `workflow.nodeBots[taskRole]` or `workflow.stageBots[lifecycleStage]` that is missing, unavailable or outside the
 * repository's range blocks the node (`blocked`) instead of falling through to the next layer — silently replacing the
 * person who was assigned would change the constraints the work is produced under (AC-034/035/036).
 *
 * @param {{ticket?:any, node?:any, config:any, bots:any[], options?:object}} input
 * @returns {Promise<object>} `resultOf` shape plus `blocked`/`nodeSource`
 */
async function resolveNodeDispatchRaw({ ticket, node, config, bots, options = {} }) {
  const list = Array.isArray(bots) ? bots.filter(bot => isObject(bot) && typeof bot.id === 'string') : []
  const repo = config?.repos?.find?.(item => item.id === options.repoId)
  const workflow = repo?.workflow ?? {}
  const repoBotIds = Array.isArray(repo?.bots) ? repo.bots.filter(id => typeof id === 'string' && id) : []
  const probe = options.probe ?? botAvailability
  const checks = []
  for (const bot of list) {
    const answer = await probe(bot, {
      ctx: options.ctx, config, stateDir: options.stateDir,
      ...(options.versions?.[bot.backend] ? { version: options.versions[bot.backend] } : {}),
    })
    checks.push({ bot, state: answer?.state ?? 'unverified', reason: answer?.reason ?? '' })
  }
  const available = checks.filter(check => check.state === 'available').map(check => check.bot)
  const scoped = repoBotIds.length ? available.filter(bot => repoBotIds.includes(bot.id)) : available
  const candidateIds = scoped.map(bot => bot.id)
  const skipped = checks.filter(check => check.state !== 'available')
    .map(check => ({ id: check.bot.id, backend: check.bot.backend, state: check.state, reason: check.reason }))
  const configDigest = digestOf({ bots: botsDigest(list), bot: config?.executor?.bot ?? DEFAULT_BOT_ID,
    repoBots: [...repoBotIds].sort(), workflow: { nodeBots: workflow.nodeBots, stageBots: workflow.stageBots } })
  const subject = {
    title: `节点 ${node?.id ?? ''}（${node?.taskRole ?? ''}）`,
    body: `目标 ${ticket?.goalId ?? ''} 输入 ${String(node?.inputDigest ?? '').slice(0, 12)} 交付 ${node?.deliverable ?? ''}`,
  }
  const base = { candidates: candidateIds, skipped, configDigest }
  const blocked = (layer, reason) => ({ ...resultOf({ source: 'default', picked: null, candidates: candidateIds,
    skipped, configDigest, because: reason }), blocked: layer, nodeSource: layer })

  /** An assignment is satisfied only inside the repository's range and among available Bots. */
  const assigned = value => {
    const ids = (Array.isArray(value) ? value : [value]).map(id => String(id ?? '').trim().toLowerCase()).filter(Boolean)
    if (!ids.length) return undefined
    const ok = scoped.filter(bot => ids.includes(bot.id))
    return { ids, ok }
  }
  // 1. explicit node assignment, persisted on the node (a person picked it on the page).
  const nodeAssignment = assigned(node?.botId)
  if (nodeAssignment) {
    if (!nodeAssignment.ok.length) {
      return blocked('node-explicit', `节点指定 ${nodeAssignment.ids.join(' / ')} 不可用或不在仓库候选范围内，等待改派`)
    }
    if (nodeAssignment.ok.length === 1) {
      return { ...resultOf({ source: 'explicit-ticket', picked: nodeAssignment.ok[0].id, ...base,
        because: '节点明确指定' }), nodeSource: 'node' }
    }
    const choice = await pickByModel({ ticket: subject, candidates: nodeAssignment.ok, repoId: options.repoId,
      config, ctx: options })
    if (choice.ok && choice.botId) {
      return { ...resultOf({ source: 'pick', picked: choice.botId, ...base, cacheHit: choice.cacheHit === true,
        because: `节点指定的多个 Bot 中由模型选择：${choice.because}` }), nodeSource: 'node' }
    }
    return blocked('node-explicit', `节点指定的 Bot 无法决定（${choice.reason ?? choice.degraded ?? '模型不可用'}），等待改派`)
  }
  // A collaboration Ticket runs as its linked Agent instance (`instance:<id>` virtual Bot): the instance identity
  // outranks the repository's legacy Bot range (it was already selected by workflow-run for the goal's active
  // collaboration), so it is dispatched directly instead of being filtered out by repo.bots.
  const overrideId = String(ticket?.botOverride ?? '').trim().toLowerCase()
  const virtualCollab = overrideId.startsWith('instance:')
    ? list.find(bot => bot.id.toLowerCase() === overrideId) : undefined
  if (virtualCollab) {
    if (!available.includes(virtualCollab)) {
      return blocked('node-explicit', `协同实例 Bot ${virtualCollab.id} 当前不可用，等待改派`)
    }
    return { ...resultOf({ source: 'explicit-ticket', picked: virtualCollab.id,
      candidates: [virtualCollab.id, ...candidateIds], skipped, configDigest, because: repo?.workflow?.execution && !ticket.collaboration ? '工作流岗位实例' : '协同岗位实例' }),
    nodeSource: repo?.workflow?.execution && !ticket.collaboration ? 'workflow-instance' : 'collab-instance' }
  }
  // 2. repository node assignment (taskRole), 3. stage assignment.
  for (const [value, layer, label] of [
    [workflow.nodeBots?.[node?.taskRole], 'node-bot', `仓库按节点角色 ${node?.taskRole ?? ''} 指定`],
    [workflow.stageBots?.[node?.lifecycleStage], 'stage-bot', `仓库按阶段 ${node?.lifecycleStage ?? ''} 指定`],
  ]) {
    const assignment = assigned(value)
    if (!assignment) continue
    if (!assignment.ok.length) return blocked(layer, `${label}的 Bot ${assignment.ids.join(' / ')} 不可用或不在仓库范围，等待改派`)
    if (assignment.ok.length === 1) {
      return { ...resultOf({ source: 'explicit-repo', picked: assignment.ok[0].id, ...base, because: label }),
        nodeSource: layer }
    }
    const choice = await pickByModel({ ticket: subject, candidates: assignment.ok, repoId: options.repoId, config, ctx: options })
    if (choice.ok && choice.botId) {
      return { ...resultOf({ source: 'pick', picked: choice.botId, ...base, cacheHit: choice.cacheHit === true,
        because: `${label}的候选中由模型选择：${choice.because}` }), nodeSource: layer }
    }
    return blocked(layer, `${label}的 Bot 无法决定（${choice.reason ?? choice.degraded ?? '模型不可用'}），等待改派`)
  }
  // 4. inheritance: only a node that may reuse the implementer inherits the repository's bot.
  if (node?.inheritBot === true) {
    const inherited = typeof repo?.bot === 'string' ? repo.bot : ''
    if (inherited && scoped.some(bot => bot.id === inherited)) {
      return { ...resultOf({ source: 'explicit-repo', picked: inherited, ...base, because: `节点可继承仓库 Bot ${inherited}` }),
        nodeSource: 'inherit' }
    }
  }
  // 5. model inside the remaining candidates.
  if (scoped.length === 1) {
    return { ...resultOf({ source: 'pick', picked: scoped[0].id, ...base, because: '只有一个可用候选，未调模型' }),
      nodeSource: 'pick' }
  }
  if (scoped.length > 1) {
    const choice = await pickByModel({ ticket: subject, candidates: scoped, repoId: options.repoId, config, ctx: options })
    if (choice.ok && choice.botId) {
      return { ...resultOf({ source: 'pick', picked: choice.botId, ...base, cacheHit: choice.cacheHit === true,
        because: choice.because }), nodeSource: 'pick' }
    }
    if (node?.allowDefault === false) {
      return blocked('no-default', `没有节点可用的指定 Bot，且该节点不允许默认 Bot（${choice.reason ?? '模型不可用'}），等待改派`)
    }
    return { ...resultOf({ source: 'default', picked: defaultBotOf(config, list)?.id, ...base,
      degraded: choice.degraded ?? 'pick-unavailable', because: `${DEGRADED_TEXT[choice.degraded] ?? '派单失败'}：${choice.reason}，回退默认 Bot` }),
      nodeSource: 'default' }
  }
  // 6. no candidate: an independent node must not borrow the implementer as its fallback.
  if (node?.allowDefault === false) return blocked('no-default', '没有可用 Bot，且该节点不允许默认 Bot，等待改派')
  return { ...resultOf({ source: 'default', picked: defaultBotOf(config, list)?.id, ...base, degraded: 'no-candidate',
    because: `${DEGRADED_TEXT['no-candidate']}，回退默认 Bot` }), nodeSource: 'default' }
}


/**
 * Node dispatch plus the node's role mapping (`nodeRole`). The legacy Bot selection semantics are unchanged.
 * @param {{ticket?:any, node?:any, config:any, bots:any[], options?:object}} input
 * @returns {Promise<object>} `resultOf` shape plus `blocked`/`nodeSource`/`nodeRole`
 */
export async function resolveNodeDispatch(input) {
  const result = await resolveNodeDispatchRaw(input)
  const repo = input.config?.repos?.find?.(item => item.id === input.options?.repoId)
  const nodeRole = resolveNodeRole(input.node, { repo, roles: input.options?.roles })
  return { ...result, nodeRole }
}
