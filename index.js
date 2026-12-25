/**
 * Host half of the Superagent management panel.
 *
 * Owns the state directory (~/.dsh/superagent by default, override with DSH_SUPERAGENT_STATE_DIR) and serves the live
 * engine's status and actions over same-origin `/superagent/api` routes. The live engine (lib/live) does the real work:
 * Octo intake, rule evaluation, Ticket state, DSH/Codex/Claude workers, GitLab MR/CI/UAT and human acceptance.
 * `README.md` is the capability contract; this file should not claim more than that.
 */
import { homedir } from 'node:os'
import { goalAccessStatus } from './lib/live/goal-access.js'
import { guardDecision, forgedIdentityFields, normalizeDecisionAction } from './lib/live/decision-request.js'
import { join } from 'node:path'
import { createEngine } from './lib/live/engine.js'
import { updateLiveConfig, saveRepoToken, saveTokenFile } from './lib/live/live-json.js'
import { DELIVERABLES, enabledBackends } from './lib/live/routing.js'
import { executeTicket, refreshTicketCi, injectTicket, publishTicket, checkUat, verifyTicket, resumeTicket,
  resumeInterruptedTicket, answerTicket, ticketBusyAction, ticketBusyMessage, ticketBusyI18n,
  restoreTicketCandidate, PUBLISHABLE_STATUSES, runOf, unverifiedStartBlock, ticketRunInstance } from './lib/live/executor.js'
import { openWorkerTerminal } from './lib/live/worker-terminal.js'
import { chatWithClaude, readTranscript } from './lib/live/worker-chat.js'

// The `DSH.*` types used in the JSDoc below are the hand-written globals in types/dsh.d.ts: this file never imports
// the host's own type packages, so reading and checking it does not tie the plugin to one DSH release.
export {appendAcceptanceRecord} from './lib/live/task-intake.js'
export const inject = ['webServer']
const PREFIX = '/superagent/api'
const MAX_BODY = 128 * 1024

/** Resolve the state directory from the row config, then the environment, then the user's ~/.dsh. */
function stateDirOf(config) {
  if (typeof config?.stateDir === 'string' && config.stateDir.trim()) return config.stateDir.trim().replace(/^~(?=\/|$)/, homedir())
  if (process.env.DSH_SUPERAGENT_STATE_DIR) return process.env.DSH_SUPERAGENT_STATE_DIR
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'superagent')
}

/** Versioned machine limits the panel shows and edits through the prompts/settings pages. */
class BodyTooLarge extends Error {}

/** An internal program error that carries its own i18n twin (an outer route wraps it in a generic message). */
class CodedError extends Error {
  /** @param {string} message @param {{ code: string, values?: Record<string, any> }} i18n */
  constructor(message, i18n) { super(message); this.i18n = i18n }
}

/** A failed request the API answers with a status and message instead of a 500. */
class ActionError extends Error {
  /** @param {number} status @param {string} message @param {Record<string, any>} [extra] */
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra }
}

/** Stable code twin for a route-level program error; the Chinese message stays verbatim beside it. */
function routeI18n(code, values) {
  return values ? { code, values } : { code }
}

/** D2-02: a second mutating action on one Ticket is a conflict, not a server fault — refuse it with 409 before work
 *  starts, instead of letting the claim reject inside an already-answered 202 (where only the host log saw it). */
function assertTicketFree(ticketId) {
  const running = ticketBusyAction(ticketId)
  if (running) throw new ActionError(409, ticketBusyMessage(ticketId, running), { errorI18n: ticketBusyI18n(ticketId) })
}

/**
 * Preflight shared by the routes that start an executor run. Without it the request answered 202 and the refusal
 * (executor off) existed only in the host log — the panel showed a run that never started.
 * `dryRun` stays available with the executor off: it only inspects and writes nothing.
 * D2-06: `allowPush` no longer blocks a real run — it only decides whether the finished work is pushed. A run with
 * push disabled still executes and commits locally, then lands on `gates-passed` for a human decision.
 */
function requireExecutor(engine, { dryRun = false } = {}) {
  if (dryRun) return
  const config = engine.configView()
  if (!config.executor.enabled) {
    throw new ActionError(403, '执行器未启用：请在「设置 → 执行器」里打开后再试；只做检查可以用干跑。',
      { errorI18n: routeI18n('routes.executor-disabled') })
  }
}

/**
 * D2-06: publishing always pushes. Refusing it is a conflict with a next step, not a server fault: the finished work
 * stays in the worktree, so the operator can enable push in Settings or dismiss the Ticket instead of retrying a
 * button that cannot work.
 */
/** A dry run writes nothing, so the executor switch never blocks it. The Ticket's last run decides, exactly like
 *  `/run` decides from its own `dryRun` body: a dry-run Ticket parked on a question or a gate stays answerable with
 *  the executor off instead of telling the operator to turn on a switch that would not change anything. */
function ticketDryRun(engine, ticketId) {
  return engine.ticketView?.(ticketId)?.runs?.[0]?.dryRun === true
}

function requirePush(engine) {
  if (engine.configView().executor.allowPush === true) return
  throw new ActionError(409, '未允许推送：这次发布需要推送远端，而「设置 → 执行器」里「允许推送」是关闭的。'
    + '改动已保留在工作树里：可打开「允许推送」后再发布，或忽略并清理这张工单。',
  { errorI18n: routeI18n('routes.push-not-allowed') })
}

function sendResponse(res, status, value) {
  const body = `${JSON.stringify(value)}\n`
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new BodyTooLarge()
    chunks.push(Buffer.from(chunk))
  }
  if (!size) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ActionError(400, '请求体不是 JSON', { errorI18n: routeI18n('routes.body-not-json') })
  }
}

/** Parse `/superagent/api/<path>` into segments. */
const segmentsOf = (url) => {
  const parts = url.split('?')[0].replace(PREFIX, '').split('/').filter(Boolean)
  try {
    return parts.map(decodeURIComponent)
  } catch {
    // A malformed `%` escape used to reach the generic 500 handler; it is a client error, not an internal one.
    throw new ActionError(400, 'invalid URL encoding')
  }
}

/** Host half: registers the `/superagent/api` routes and starts the live engine.
 *
 * @param {DSH.HostPluginContext} ctx
 * @param {DSH.PluginConfig} [config]
 */
export function apply(ctx, config = {}) {
  const stateDir = stateDirOf(config)
  // The live engine is the plugin: it only starts when live.json exists and enabled=true. Every route below it is
  // the engine's own API; there is no second "demo" document behind it.
  let engine
  const admissions=new Set()
  let retiring=false
  let engineStartError
  const ready = (async () => {
    try {
      engine = await createEngine({ stateDir, ctx, log: line => ctx.logger?.info?.('superagent engine: %s', line) })
      await engine.start()
      ctx.effect(() => () => {
        retiring=true
        if(!admissions.size)return engine?.stop()
        return Promise.allSettled([...admissions]).then(()=>engine?.stop())
      })
      ctx.logger?.info?.('superagent live engine: %s', engine.status().engine.phase)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      engineStartError = message
      // The route table stays up (the status document is what tells a person what is wrong); an engine that exists but
      // failed to start reports that in its status instead of sitting at `starting`, which the panel shows as running.
      engine?.setStartError?.(message)
      ctx.logger?.warn?.('superagent live engine failed to start: %s', message)
    }
  })()

  const handler = async (req, res, peer) => {
    let segments = []
    const requireAccess = () => {
      const status = goalAccessStatus(stateDir, peer, segments, engine)
      if (status) throw new ActionError(status, status === 404 ? 'not found'
        : status === 503 ? 'goal access policy unavailable' : 'goal access denied')
    }
    const send = (response, status, value) => {
      requireAccess()
      sendResponse(response, status, value)
    }
    try {
      await ready
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (!url.pathname.startsWith(PREFIX)) { send(res, 404, { error: 'not found' }); return }
      // Same-origin only: compare hosts, not schemes, so a Harness served over HTTPS or behind a TLS-terminating
      // reverse proxy is not blocked (`origin` is `https://host` while `req.headers.host` has no scheme). The custom
      // header makes blind cross-site posts fail too.
      const origin = req.headers.origin
      if (origin && req.headers.host) {
        let originHost = ''
        try { originHost = new URL(origin).host } catch { originHost = '' }
        if (originHost !== req.headers.host) { send(res, 403, { error: 'same-origin request required' }); return }
      }
      if (req.headers['x-superagent-request'] !== '1') { send(res, 403, { error: 'x-superagent-request header required' }); return }
      segments = segmentsOf(url.pathname)
      requireAccess()
      const method = req.method ?? 'GET'
      const body = method === 'GET' ? undefined : await readJson(req)
      requireAccess()
      // Entity routes with one id segment after a known collection.
      const [first, second, third] = segments
      // Live-engine control and observation surface (separate from the demo management API).
      if (first === 'engine') {
        if (!engine) throw new ActionError(503, engineStartError
          ? `live engine is not ready: ${engineStartError}` : 'live engine is not ready')
        if (method === 'GET' && second === 'access' && third === undefined) {
          send(res, 200, { peerId: peer?.id ?? null })
          return
        }
        if (method === 'GET' && second === 'status') {
          // P0: the status poll is the panel's clock, so derive the actionable inbox here (cheap, writes only on change).
          try { await engine.refreshInbox?.() } catch (error) {
            ctx.logger?.warn?.('superagent inbox refresh failed: %s', error instanceof Error ? error.message : String(error))
          }
          send(res, 200, engine.status())
          // The panel's clock also drives the notification pump: a human action taken elsewhere (panel click) is posted
          // on the next status poll instead of waiting for the next message to arrive. Throttled inside the engine.
          try { engine.kickNotifications?.() } catch (error) {
            ctx.logger?.warn?.('superagent notify kick failed: %s', error instanceof Error ? error.message : String(error))
          }
          return
        }
        // §13 Goals: the cockpit read model (every open goal's projection + the convergence queue).
        if (method === 'GET' && second === 'goals' && third === undefined) {
          send(res, 200, await engine.readGoalsView({ cached: url.searchParams.get('cached') === '1' }))
          return
        }
        // Drafting allocates nothing: the card the client renders comes from here, and only POST engine/goals opens it.
        if (method === 'POST' && second === 'goals' && third === 'draft') {
          const draft = await engine.goalDraft(body?.draft ?? body ?? {})
          send(res, 200, { draft })
          return
        }
        if (method === 'POST' && second === 'goals' && third === undefined) {
          if(retiring){send(res,409,{error:'Host retiring'});return}
          const opening=engine.openGoal({ draft: body?.draft ?? body }, { peer })
          admissions.add(opening)
          let goal
          try{goal=await opening}finally{admissions.delete(opening)}
          if (goal?.skipped === 'stopped') {
            send(res, 409, { ...goal, error: '引擎已停止或重新加载：请刷新当前目标，核对已提交事实后继续。',
              errorI18n: routeI18n('routes.engine-stopped-reload') })
            return
          }
          send(res, 200, { ok: true, goal })
          return
        }
        // goal.open|goal.cancel|goal.stop|goal.close|goal.range|correction.create|ac.confirm|spec.ask|spec.nudge
        // + M12 workflow.confirm|workflow.validation.import|workflow.decide（payload 支持 expectedRevision/requestId）
        if (method === 'POST' && second === 'goal' && third && segments[3] === 'action') {
          if (typeof body?.action !== 'string' || !body.action) {
            throw new ActionError(400, 'action 不能为空', { errorI18n: routeI18n('routes.action-required') })
          }
          const result = await engine.goalAction(third, body.action, body?.payload ?? {}, { peer })
          if (result?.skipped === 'stopped') {
            send(res, 409, { ...result,
              error: `${result.sent ? '群消息已发出；' : ''}引擎已停止或重新加载：请刷新当前目标，核对已提交事实后继续。`,
              errorI18n: routeI18n(result.sent ? 'routes.engine-stopped-reload-sent' : 'routes.engine-stopped-reload') })
            return
          }
          send(res, 200, result)
          return
        }
        // M12：验证台账记录（投影背后的原始记录，含被拒/过期/例外）。
        if (method === 'GET' && second === 'goal' && third && segments[3] === 'validations') {
          send(res, 200, await engine.workflowValidations(third, { requestId: url.searchParams.get('requestId') ?? undefined }))
          return
        }
        // Standing notes for one bot, injected into the next round (the store writes bot-notes/<botId>.md).
        if (method === 'GET' && second === 'notes' && third) {
          send(res, 200, { botId: third, text: await engine.notesFor(third) })
          return
        }
        if (method === 'POST' && second === 'notes' && third === undefined) {
          const path = await engine.saveNotes({ botId: body?.botId, text: body?.text })
          send(res, 200, { ok: true, path })
          return
        }
        // Read-only AC-table probe for one repository (same answer the draft card's spec block shows).
        if (method === 'POST' && second === 'repo' && third && segments[3] === 'probe') {
          send(res, 200, await engine.probeRepo(third))
          return
        }
        // Actionable inbox (P0-5): persistent "needs you" items derived from tickets/runs/sources.
        if (method === 'GET' && second === 'inbox') {
          // Deriving the inbox can fail on a half-written state file; the panel still gets the last snapshot instead of
          // a 500 on its clock route (the status route above already treats the refresh as best-effort).
          try { await engine.refreshInbox?.() } catch (error) {
            ctx.logger?.warn?.('superagent inbox refresh failed: %s', error instanceof Error ? error.message : String(error))
          }
          send(res, 200, engine.inboxView?.() ?? { items: [], counts: { blocking: 0, system: 0, unread: 0 } })
          return
        }
        if (method === 'POST' && second === 'inbox' && third && segments[3] === 'read') {
          const item = await engine.readInbox?.(third)
          if (!item) throw new ActionError(404, `未知待办：${third}`, { errorI18n: routeI18n('routes.inbox-unknown', { id: third }) })
          send(res, 200, { item })
          return
        }
        if (method === 'POST' && second === 'inbox' && third && segments[3] === 'resolve') {
          const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 500) : undefined
          try {
            const item = await engine.resolveInbox?.(third, { action: body?.action, note })
            if (!item) throw new ActionError(404, `未知待办：${third}`, { errorI18n: routeI18n('routes.inbox-unknown', { id: third }) })
            send(res, 200, { item })
            return
          } catch (error) {
            // A blocking item can only be settled by its real action (gate release/retry/stop, accept, dismiss).
            if (error && error.code === 'inbox-blocking') {
              throw new ActionError(409, '这是必须由动作解决的待办：请处理对应闸门或验收',
                { errorI18n: routeI18n('routes.inbox-blocking') })
            }
            throw error
          }
        }
        // Attention pins: display-only ordering preference in its own ledger; never mutates inbox/goal state.
        if (method === 'POST' && second === 'attention' && third === 'pin' && segments.length === 3) {
          send(res, 200, await engine.setAttentionPin({ key: body?.key, pinned: body?.pinned }))
          return
        }
        // Merged reminder read/close: changes only the reminder delivery record, never any decision ledger.
        if (method === 'POST' && second === 'notification' && third && (segments[3] === 'read' || segments[3] === 'close')
          && segments.length === 4) {
          const action = segments[3]
          const item = action === 'read' ? await engine.readReminder?.(third) : await engine.closeReminder?.(third)
          if (!item) throw new ActionError(404, `未知通知：${third}`, { errorI18n: routeI18n('routes.notification-unknown', { id: third }) })
          send(res, 200, { item })
          return
        }
        // Group notifications (outbox.js): settings, counts and the recent ledger for the settings page.
        if (method === 'GET' && second === 'notifications') {
          send(res, 200, await engine.notifyView?.() ?? { enabled: false, counts: { pending: 0, sent: 0 }, items: [] })
          return
        }
        // Operator bulk cleanup of pending historical notifications: backup + audit, idempotent, sent/failed untouched.
        if (method === 'POST' && second === 'notifications' && third === 'clear-pending') {
          const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
          let reason
          if (input.reason !== undefined) {
            if (typeof input.reason !== 'string') {
              throw new ActionError(400, 'reason 必须是字符串', { errorI18n: routeI18n('routes.notification-clear-reason-invalid') })
            }
            reason = input.reason.trim().slice(0, 500) || undefined
          }
          let ids
          if (input.ids !== undefined) {
            if (!Array.isArray(input.ids) || input.ids.length > 500
              || input.ids.some(id => typeof id !== 'string' || !id.trim())) {
              throw new ActionError(400, 'ids 必须是最多 500 个非空字符串',
                { errorI18n: routeI18n('routes.notification-clear-ids-invalid') })
            }
            ids = [...new Set(input.ids.map(id => id.trim()))]
          }
          // Operator comes from the authenticated peer only, never from the request body.
          const result = await engine.clearPendingNotifications?.({ reason, ids, operator: peer?.id ?? null })
          send(res, 200, { ok: true, ...(result ?? {}) })
          return
        }
        // Manual re-send of one failed/unknown post; the only path that retries, because a duplicate in the group
        // cannot be taken back. Returns 404 for an unknown id and 409 for a row that is not resendable.
        if (method === 'POST' && second === 'notification' && third && segments[3] === 'resend') {
          const changed = await engine.resendNotification?.(third)
          if (changed === undefined) {
            throw new ActionError(404, `未知通知：${third}`, { errorI18n: routeI18n('routes.notification-unknown', { id: third }) })
          }
          if (!changed) {
            throw new ActionError(409, '这条通知当前不能重发（只有失败/结果未知的才能重发）',
              { errorI18n: routeI18n('routes.notification-not-resendable') })
          }
          send(res, 200, { ok: true })
          return
        }
        // P1-1: raw signals (including filtered/skipped events) and their decisions.
        if (method === 'GET' && second === 'signals') {
          send(res, 200, engine.signalsView?.({
            status: url.searchParams.get('status') ?? undefined,
            source: url.searchParams.get('source') ?? undefined,
            q: url.searchParams.get('q') ?? '',
            repoId: url.searchParams.get('repo') ?? '',
            reason: url.searchParams.get('reason') ?? '',
            from: url.searchParams.get('from') ?? '',
            to: url.searchParams.get('to') ?? '',
            offset: Number(url.searchParams.get('offset') ?? 0),
            limit: Number(url.searchParams.get('limit') ?? 50),
          }) ?? { items: [], total: 0, counts: { all: 0, pending: 0, processed: 0, ignored: 0, skipped: 0, failed: 0 } })
          return
        }
        if (method === 'GET' && second === 'signal' && third) {
          const value = engine.signalView?.(third)
          if (!value) throw new ActionError(404, `未知信号：${third}`, { errorI18n: routeI18n('routes.signal-unknown', { id: third }) })
          send(res, 200, value)
          return
        }
        if (method === 'POST' && second === 'signal' && third && segments[3] === 'replay') {
          const result = await engine.replaySignal?.(third)
          if (!result) throw new ActionError(503, '信号重放不可用', { errorI18n: routeI18n('routes.signal-replay-unavailable') })
          if (result.missing) throw new ActionError(404, `未知信号：${third}`, { errorI18n: routeI18n('routes.signal-unknown', { id: third }) })
          if (result.invalid) throw new ActionError(409, result.invalid,
            result.invalidI18n?.code ? { invalidI18n: result.invalidI18n } : {})
          send(res, 200, result)
          return
        }
        // 人工接单：skip the rules and file the Ticket the operator says this message is (a misclassified demand).
        if (method === 'POST' && second === 'signal' && third && segments[3] === 'accept') {
          const result = await engine.acceptSignal?.(third)
          if (!result) throw new ActionError(503, '信号接单不可用', { errorI18n: routeI18n('routes.signal-accept-unavailable') })
          if (result.missing) throw new ActionError(404, `未知信号：${third}`, { errorI18n: routeI18n('routes.signal-unknown', { id: third }) })
          if (result.invalid) throw new ActionError(409, result.invalid,
            result.invalidI18n?.code ? { invalidI18n: result.invalidI18n } : {})
          send(res, 200, result)
          return
        }
        // P2-8: append a human quality label to one signal (correct / false wake / missed wake / cleared).
        if (method === 'POST' && second === 'signal' && third && segments[3] === 'label') {
          const result = await engine.labelSignal?.(third, {
            label: body?.label,
            note: typeof body?.note === 'string' ? body.note.trim().slice(0, 300) : undefined,
          })
          if (!result) throw new ActionError(503, '信号标注不可用', { errorI18n: routeI18n('routes.signal-label-unavailable') })
          if (result.missing) throw new ActionError(404, `未知信号：${third}`, { errorI18n: routeI18n('routes.signal-unknown', { id: third }) })
          if (result.invalid) throw new ActionError(409, result.invalid,
            result.invalidI18n?.code ? { invalidI18n: result.invalidI18n } : {})
          send(res, 200, { signal: result.signal })
          return
        }
        // P1-2: the full operation ledger (the status payload keeps only small index rows).
        if (method === 'GET' && second === 'operations') {
          send(res, 200, engine.operationsView?.({
            ticketId: url.searchParams.get('ticketId') ?? undefined,
            limit: Number(url.searchParams.get('limit') ?? 20),
          }) ?? { items: [] })
          return
        }
        if (method === 'GET' && second === 'operation' && third) {
          const value = engine.operationView?.(third)
          if (!value) throw new ActionError(404, `未知运行：${third}`, { errorI18n: routeI18n('routes.operation-unknown', { id: third }) })
          send(res, 200, value)
          return
        }
        // P2-9: run-quality rollup (no token/cost data; cost.available is false until the host exposes usage).
        if (method === 'GET' && second === 'metrics') {
          const window = url.searchParams.get('window') ?? '24h'
          if (!['24h', '7d', 'all'].includes(window)) {
            throw new ActionError(400, 'window 必须是 24h / 7d / all', { errorI18n: routeI18n('routes.metrics-window-invalid') })
          }
          send(res, 200, engine.metricsView?.({ window }) ?? { window, generatedAt: new Date().toISOString() })
          return
        }
        if (method === 'GET' && second === 'repo' && third && segments[3] === 'execution-preview') {
          send(res,200,await engine.inspectExecution(third,undefined,false));return
        }
        if (method === 'GET' && second === 'config') { send(res, 200, engine.configView()); return }
        // Worker bots ("Bot") live in the state dir, never in a repository (§4.1). The view carries every backend's
        // verification state too, so the panel can warn about an unverified backend without a second request.
        if (method === 'GET' && second === 'bots' && third === undefined) { send(res, 200, await engine.botsView()); return }
        // Recent per-bot performance plus the ad-hoc ids worth turning into a Bot (1.5.0 §5.5/§5.6). Read-only.
        if (method === 'GET' && second === 'bots' && third === 'stats') { send(res, 200, engine.botStatsView()); return }
        // §5.4: what this host can actually run — presets, provider/model rows, skills. One lazy read, cached 60s.
        if (method === 'GET' && second === 'bots' && third === 'catalog') { send(res, 200, await engine.botCatalog()); return }
        if (method === 'POST' && second === 'bots' && third === undefined) {
          try {
            send(res, 200, await engine.saveBots({ bots: body?.bots }))
          } catch (error) {
            const code = typeof error?.code === 'string' ? error.code : 'BOT_SCHEMA_INVALID'
            const problems = Array.isArray(error?.problems) ? error.problems : []
            throw new ActionError(400, error instanceof Error ? error.message : String(error), { code, problems })
          }
          return
        }
        // 岗位定义（版本化）与 Agent 实例（产品设计 §2.3–2.5）：读取与写入都在本地 roles.json，错误由引擎抛
        // httpStatus + i18n twin，路由 catch 统一转为 4xx 响应。
        if (method === 'GET' && second === 'roles' && third === undefined) { send(res, 200, engine.rolesView()); return }
        if (method === 'POST' && second === 'roles' && third === undefined) {
          send(res, 200, await engine.createRole(body ?? {})); return
        }
        if (method === 'GET' && second === 'role' && third && segments[3] === undefined) {
          send(res, 200, engine.roleDetail(third)); return
        }
        if (method === 'GET' && second === 'role' && third && segments[3] === 'impact') {
          send(res, 200, engine.roleImpact(third, url.searchParams.get('action') ?? 'disable')); return
        }
        if (method === 'POST' && second === 'role' && third && segments[3] === 'version') {
          send(res, 200, await engine.publishRoleVersion(third, body ?? {})); return
        }
        if (method === 'POST' && second === 'role' && third && segments[3] === 'draft') {
          send(res, 200, await engine.saveRoleDraft(third, body ?? {})); return
        }
        if (method === 'POST' && second === 'role' && third && segments[3] === 'preview') {
          send(res, 200, await engine.previewRoleVersion(third, body ?? {})); return
        }
        if (method === 'POST' && second === 'role' && third && segments[3] === 'disable') {
          send(res, 200, await engine.disableRole(third, body ?? {})); return
        }
        if (method === 'POST' && second === 'role' && third && segments[3] === 'enable') {
          send(res, 200, await engine.enableRole(third, body ?? {})); return
        }
        if (method === 'POST' && second === 'role' && third && segments[3] === 'remove') {
          send(res, 200, await engine.removeRole(third, body ?? {})); return
        }
        if (method === 'GET' && second === 'instances') {
          send(res, 200, engine.instancesView({
            goalId: url.searchParams.get('goal') ?? url.searchParams.get('goalId') ?? undefined,
            roleId: url.searchParams.get('role') ?? url.searchParams.get('roleId') ?? undefined,
            status: url.searchParams.get('status') ?? undefined,
            collaborationId: url.searchParams.get('collaboration') ?? url.searchParams.get('collaborationId') ?? undefined,
          }))
          return
        }
        if (method === 'POST' && second === 'instances') {
          send(res, 200, await engine.createInstance(body ?? {}, { peer })); return
        }
        if (method === 'GET' && second === 'instance' && third && segments[3] === undefined) {
          send(res, 200, engine.instanceDetail(third)); return
        }
        if (method === 'POST' && second === 'instance' && third && segments[3] === 'action') {
          if (typeof body?.action !== 'string' || !body.action) {
            throw new ActionError(400, 'action 不能为空', { errorI18n: routeI18n('routes.action-required') })
          }
          send(res, 200, await engine.instanceAction(third, body.action, body?.payload ?? {}, { peer })); return
        }
        if (method === 'GET' && second === 'handoff-packages') {
          send(res, 200, engine.handoffPackagesView({
            instanceId: url.searchParams.get('instance') ?? url.searchParams.get('instanceId') ?? undefined,
            goalId: url.searchParams.get('goal') ?? url.searchParams.get('goalId') ?? undefined,
          })); return
        }
        if (method === 'GET' && second === 'handoff-package') {
          send(res, 200, await engine.handoffPackageView(url.searchParams.get('id') ?? url.searchParams.get('packageId') ?? '')); return
        }
        if (method === 'GET' && second === 'bridge') {
          send(res, 200, await engine.bridgeView({ goalId: url.searchParams.get('goal') ?? url.searchParams.get('goalId') ?? undefined })); return
        }
        if (method === 'POST' && second === 'bridge' && third === 'reconcile') {
          send(res, 200, await engine.bridgeReconcile(body ?? {})); return
        }
        if (method === 'POST' && second === 'handoff-package' && third === 'load') {
          send(res, 200, await engine.loadHandoffPackage(body ?? {})); return
        }
        // 协同与协调者（产品设计 §3.3/§4.2/§5.3/§6）：协同/计划/事件唤醒/替换/成员建议/结论包。
        if (method === 'GET' && second === 'collaborations') {
          send(res, 200, await engine.coordinationsView({ goalId: url.searchParams.get('goal') ?? url.searchParams.get('goalId') ?? undefined }))
          return
        }
        // 迟到决定/消息与旧版本写请求的只读 stale 归档（按 scope/goal/target/版本筛选，永不参与授权）。
        if (method === 'GET' && (second === 'stale-decisions' || second === 'stale-archive')) {
          const options = {}
          for (const key of ['scope', 'target', 'inputKind', 'requestId', 'messageId', 'status', 'versionKey', 'planId', 'planRevision', 'contractRevision']) {
            const value = url.searchParams.get(key)
            if (value !== null && value !== '') options[key] = value
          }
          const goalId = url.searchParams.get('goal') ?? url.searchParams.get('goalId')
          if (goalId) options.goalId = goalId
          send(res, 200, { entries: await engine.staleDecisions(options) })
          return
        }
        if (method === 'POST' && second === 'collaborations') {
          send(res, 200, await engine.createCollaboration(body ?? {}, { peer })); return
        }
        if (method === 'GET' && second === 'collaboration' && third && segments[3] === undefined) {
          send(res, 200, await engine.coordinationDetailFresh(third)); return
        }
        if (method === 'POST' && second === 'collaboration' && third && segments[3] === 'action') {
          if (typeof body?.action !== 'string' || !body.action) {
            throw new ActionError(400, 'action 不能为空', { errorI18n: routeI18n('routes.action-required') })
          }
          const collabPayload = body?.payload ?? {}
          // Read/receipt actions address a member by instanceId (existing collaboration API); message.add, bridge
          // actions and every other action must not self-assert sender identity.
          const trustedIdentity = ['message.read', 'message.retry', 'message.list', 'message.resolve', 'message.page',
            'suggestion.add', 'suggestion.resolve'].includes(body.action) ? ['instanceId'] : []
          if (forgedIdentityFields(collabPayload, trustedIdentity).length) {
            let collabGoal = ''
            try { collabGoal = engine.coordination?.collaborationView?.(third)?.goalId ?? '' } catch { collabGoal = '' }
            await guardDecision({
              stateDir, goalId: collabGoal, action: normalizeDecisionAction(body.action.replace(/^plan\./, 'plan.')),
              requestKey: String(collabPayload.requestId ?? '').trim(), payload: collabPayload,
              archive: engine.coordination?.staleArchive, scope: 'coordination', source: 'panel',
              apply: async () => { throw new ActionError(409, '请求身份或来源无效，已拒绝', { errorI18n: routeI18n('routes.action-required') }) },
            })
          }
          send(res, 200, await engine.collaborationAction(third, body.action, collabPayload, { peer })); return
        }
        // "核验": ask one backend whether it can take work right now instead of trusting a cached answer (§4).
        if (method === 'POST' && second === 'bots' && third === 'verify') {
          try {
            send(res, 200, await engine.verifyBackend(body?.backend))
          } catch (error) {
            throw new ActionError(400, error instanceof Error ? error.message : String(error))
          }
          return
        }
        // Read-only group list for the settings picker; writes nothing and never polls messages.
        if (method === 'GET' && second === 'octo' && third === 'groups') {
          try { send(res, 200, await engine.listGroups()); return }
          catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            throw new ActionError(400, `无法读取 Octo 群列表：${detail}`,
              { errorI18n: routeI18n('routes.octo-groups-read-failed', { detail }) })
          }
        }
        // Name → uid (and back) for the operator list: the settings page asks by name, stores the uid. Read-only.
        if (method === 'GET' && second === 'octo' && third === 'members') {
          try {
            send(res, 200, await engine.octoMembers({
              keyword: url.searchParams.get('keyword') ?? '',
              chatId: url.searchParams.get('chatId') ?? '',
            }))
            return
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            throw new ActionError(400, `无法读取 Octo 成员：${detail}`,
              { errorI18n: routeI18n('routes.octo-members-read-failed', { detail }) })
          }
        }
        if (method === 'GET' && second === 'octo' && third === 'user') {
          const uid = url.searchParams.get('uid') ?? ''
          if (!uid) throw new ActionError(400, 'uid 不能为空', { errorI18n: routeI18n('routes.uid-required') })
          try {
            send(res, 200, { uid, name: await engine.octoUserName(uid) })
            return
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            throw new ActionError(400, `无法读取 Octo 用户：${detail}`,
              { errorI18n: routeI18n('routes.octo-user-read-failed', { detail }) })
          }
        }
        // Add one repository definition; token values still go through the per-repo token route.
        if (method === 'POST' && second === 'repos') {
          try {
            const result = await engine.addRepo(body?.repo, { makeDefault: body?.makeDefault === true })
            send(res, 200, { ...result, config: engine.configView() })
            return
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            throw new ActionError(400, `保存仓库失败：${detail}`,
              { errorI18n: routeI18n('routes.repo-save-failed', { detail }) })
          }
        }
        // Store the Octo bot token in the configured token file (mode 600, never echoed back).
        if (method === 'POST' && second === 'octo' && third === 'token') {
          if (typeof body?.token !== 'string') {
            throw new ActionError(400, 'token 必须是字符串', { errorI18n: routeI18n('routes.token-must-be-string') })
          }
          try {
            const saved = await engine.setOctoToken(body.token)
            send(res, 200, { octo: { tokenConfigured: saved.configured, tokenSource: saved.configured ? 'file' : null } })
            return
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            throw new ActionError(400, `保存 Octo token 失败：${detail}`,
              { errorI18n: routeI18n('routes.octo-token-save-failed', { detail }) })
          }
        }
        // Store the decision-model API key in the configured token file (mode 600, never echoed back). The shadow
        // judge reads it from there; the settings page's 评估 group is the one writer.
        if (method === 'POST' && second === 'eval' && third === 'token') {
          if (typeof body?.token !== 'string') {
            throw new ActionError(400, 'token 必须是字符串', { errorI18n: routeI18n('routes.token-must-be-string') })
          }
          try {
            const decision = engine.readConfig().config.eval?.decision
            if (!decision?.tokenFile) {
              throw new CodedError('eval.decision.tokenFile 未配置', routeI18n('routes.eval-token-file-missing'))
            }
            const saved = await saveTokenFile(decision.tokenFile, body.token)
            send(res, 200, { eval: { decision: { tokenConfigured: saved.configured, tokenSource: saved.configured ? 'file' : null } } })
            return
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            const missingFile = error instanceof Error && /** @type {any} */ (error).i18n?.code === 'routes.eval-token-file-missing'
            throw new ActionError(400, `保存 decision token 失败：${detail}`, {
              errorI18n: missingFile
                ? routeI18n('routes.eval-token-save-failed-missing-file')
                : routeI18n('routes.eval-token-save-failed', { detail }),
            })
          }
        }
        if (method === 'POST' && second === 'eval' && third === 'test') {
          const result = await engine.testDecision(body ?? {})
          // Renderer note: the panel prints `error` on failure, so a failed call is still a 200 with ok:false.
          send(res, 200, result)
          return
        }
        if (method === 'POST' && second === 'uat-check') {
          const config = engine.readConfig().config
          const repoId = body?.repoId ?? url.searchParams.get('repo')
          // An explicit id has to resolve: falling back to "some repository that has a UAT url" answered with another
          // repository's build for the card the operator actually clicked (review C-13).
          const repo = repoId
            ? config.repos.find(item => item.id === repoId)
            : config.repos.find(item => item.verifyMode === 'web-uat') ?? config.repos[0]
          if (repoId && !repo) {
            throw new ActionError(404, `仓库不存在：${repoId}`, { errorI18n: routeI18n('routes.repo-not-found', { repo: repoId }) })
          }
          if (!repo?.gitlab.uatUrl) {
            const repoName = repo?.name
            if (repoName === undefined || repoName === null) {
              throw new ActionError(400, '该仓库 没有配置 UAT 地址', { errorI18n: routeI18n('routes.uat-url-missing') })
            }
            throw new ActionError(400, `${repoName} 没有配置 UAT 地址`,
              { errorI18n: routeI18n('routes.repo-uat-url-missing', { repo: repoName }) })
          }
          send(res, 200, { uat: await checkUat(repo.gitlab.uatUrl) })
          return
        }
        // Saved live.json versions and one-click rollback (tokens are separate files and are not in history).
        if (method === 'GET' && second === 'settings' && third === 'history') {
          send(res, 200, { entries: await engine.settingsHistory() })
          return
        }
        if (method === 'POST' && second === 'settings' && third === 'history' && segments[4] === 'preview') {
          const id = segments[3]
          if (!id) throw new ActionError(400, '缺少历史版本 id', { errorI18n: routeI18n('routes.settings-history-id-required') })
          try {
            const preview = await engine.previewRestoreSettings(id)
            send(res, 200, { preview })
            return
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            throw new ActionError(400, `预览恢复影响失败：${detail}`,
              { errorI18n: routeI18n('routes.settings-restore-preview-failed', { detail }) })
          }
        }
        if (method === 'POST' && second === 'settings' && third === 'history' && segments[4] === 'restore') {
          const id = segments[3]
          if (!id) throw new ActionError(400, '缺少历史版本 id', { errorI18n: routeI18n('routes.settings-history-id-required') })
          try {
            const restored = await engine.restoreSettings(id)
            send(res, 200, { restored, config: engine.configView() })
            return
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            throw new ActionError(400, `恢复配置失败：${detail}`,
              { errorI18n: routeI18n('routes.settings-restore-failed', { detail }) })
          }
        }
        // Exactly `POST engine/settings`: any deeper path is its own route (history/restore above) or unknown. Without
        // this guard a POST to an unmapped settings sub-path was silently applied as a settings patch (review H19).
        if (method === 'POST' && second === 'settings' && segments.length === 2) {
          const patch = body ?? {}
          // Group ↔ repository bindings must stay consistent: a bound chat has to be watched, and the repository has
          // to exist. Rejecting here keeps a half-written binding out of live.json.
          if ('octo.chatRepos' in patch || 'octo.watchChatIds' in patch) {
            // A malformed value used to crash the cross-check below (`new Set` on a string, `Object.values` on null)
            // and surface as a 500. live-json rejects these too, so the request is simply a bad one: answer 400.
            const watchedPatch = patch['octo.watchChatIds']
            if ('octo.watchChatIds' in patch && !(Array.isArray(watchedPatch)
              && watchedPatch.every(chatId => typeof chatId === 'string' && chatId.trim()))) {
              throw new ActionError(400, 'octo.watchChatIds 必须是非空字符串数组',
                { errorI18n: routeI18n('routes.settings-watch-chats-invalid') })
            }
            const bindingsPatch = patch['octo.chatRepos']
            if ('octo.chatRepos' in patch && !(bindingsPatch !== null && typeof bindingsPatch === 'object'
              && !Array.isArray(bindingsPatch)
              && Object.values(bindingsPatch).every(repoId => typeof repoId === 'string' && repoId.trim()))) {
              throw new ActionError(400, 'octo.chatRepos 必须是从非空字符串到非空字符串的映射',
                { errorI18n: routeI18n('routes.settings-chat-repos-invalid') })
            }
            const config = engine.readConfig().config
            const repoIds = new Set(config.repos.map(repo => repo.id))
            const watched = new Set('octo.watchChatIds' in patch ? patch['octo.watchChatIds'] : config.octo.watchChatIds ?? [])
            const bindings = 'octo.chatRepos' in patch ? patch['octo.chatRepos'] : config.octo.chatRepos ?? {}
            const unknownRepo = Object.values(bindings).find(repoId => !repoIds.has(repoId))
            if (unknownRepo) {
              throw new ActionError(400, `未知仓库：${unknownRepo}`, { errorI18n: routeI18n('routes.repo-unknown', { repo: unknownRepo }) })
            }
            const unboundChat = Object.keys(bindings).find(chatId => !watched.has(chatId))
            if (unboundChat) {
              throw new ActionError(400, `群 ${unboundChat} 不在监听列表里`,
                { errorI18n: routeI18n('routes.settings-chat-not-watched', { chat: unboundChat }) })
            }
          }
          const result = await updateLiveConfig(engine.stateDir, patch, { context: engine.previewContext() })
          const reloaded = await engine.refresh()
          // §4: saving the backend configuration re-checks availability once, so the panel can render the new answer
          // without a second click (a CLI path or model change invalidates the old smoke evidence).
          const backendTouched = Object.keys(patch).some(key => key === 'executor.workerBackend'
            || key.startsWith('executor.workers') || key === 'executor.routing')
          const backends = backendTouched ? await engine.backendStates() : undefined
          // The save only reports states; the CLI smoke behind a "no evidence yet" answer runs in the background so
          // saving a backend never waits on a model call.
          if (backendTouched) void engine.smokeCliBackends()
          send(res, 200, { applied: result.applied, effective: result.effective, preview: result.preview,
            ...reloaded, config: engine.configView(),
            ...(backends ? { backends } : {}) })
          return
        }
        // Store one repository's GitLab token in the token file that repository already declares (never returns it).
        // AC-10: edit/disable one existing repository. Validation (paths, gate list, duplicates) happens in live-json;
        // a refused edit never mutates live.json and never falls back to the built-in gates.
        if (method === 'POST' && second === 'repo' && third && !segments[3]) {
          try {
            const result = await engine.updateRepo(third, body?.patch ?? body ?? {})
            send(res, 200, { ...result, config: engine.configView() })
            return
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            throw new ActionError(400, `保存仓库失败：${detail}`,
              { errorI18n: routeI18n('routes.repo-save-failed', { detail }) })
          }
        }
        if (method === 'POST' && second === 'repo' && third && segments[3] === 'token') {
          // A non-string value used to be taken as '' by saveTokenFile, which deletes the token file: a malformed
          // request silently wiped a working credential (the panel then showed "not configured" as if nobody had
          // filled it in). Refuse it like the octo/eval token routes do.
          if (typeof body?.token !== 'string') {
            throw new ActionError(400, 'token 必须是字符串', { errorI18n: routeI18n('routes.token-must-be-string') })
          }
          const config = engine.readConfig().config
          const repo = config.repos.find(item => item.id === third)
          if (!repo) throw new ActionError(404, `未知仓库：${third}`, { errorI18n: routeI18n('routes.repo-unknown', { repo: third }) })
          const saved = await saveRepoToken(repo, body.token)
          send(res, 200, { repo: { id: repo.id, tokenConfigured: saved.configured } })
          return
        }
        // AC-11: a fixed read-only probe (config file, runtime, repo path, token presence, one platform GET). It never
        // runs a configured gate, creates a Ticket, starts a worker or writes state.
        if (method === 'POST' && second === 'config' && third === 'test') {
          send(res, 200, await engine.testConfig({ repoId: body?.repoId }))
          return
        }
        // Hand a CLI run's Claude Code conversation to a real terminal in the sidebar: the run rows carry the session id
        // and the worktree, the client supplies the GUI Session it is shown in. Nothing here commits, pushes or writes
        // state; an opened terminal is the person's from their first keystroke.
        if (method === 'POST' && second === 'workers' && third === 'terminal') {
          send(res, 200, await openWorkerTerminal({ ctx, body, log: line => ctx.logger?.info?.('superagent %s', line) }))
          return
        }
        // The parts of a CLI conversation a person actually reads, so the chat box opens on the real history instead of
        // an empty pane. Read-only: the JSONL Claude Code wrote is the record, this never writes to it.
        if (method === 'GET' && second === 'workers' && third === 'transcript') {
          send(res, 200, readTranscript({
            sessionId: url.searchParams.get('sessionId') ?? '',
            limit: Number(url.searchParams.get('limit') ?? 40) || 40,
          }))
          return
        }
        // One message to a Claude Code conversation, answered by one non-interactive CLI turn: the panel renders the
        // returned stream as a chat (assistant text + the tool calls it made) instead of a terminal screen.
        if (method === 'POST' && second === 'workers' && third === 'chat') {
          send(res, 200, await chatWithClaude({ body, log: line => ctx.logger?.info?.('superagent %s', line) }))
          return
        }
        if (method === 'POST' && second === 'reload') {
          send(res, 200, { reloaded: true, ...(await engine.refresh()), status: engine.status().engine })
          return
        }
        if (method === 'POST' && second === 'poll') {
          const dryRun = body?.dryRun !== false
          send(res, 200, await engine.pollOnce({ dryRun }))
          return
        }
        if (method === 'POST' && second === 'route') {
          // Draft-time routing preview: no Ticket, no run, no side effects (AC-01).
          send(res, 200, engine.routePreview({ title: body?.title, body: body?.body, selection: body?.selection }))
          return
        }
        if (method === 'POST' && second === 'ticket' && third === undefined) {
          const repoId = body?.repoId
          const config = engine.readConfig().config
          if (repoId !== undefined && !config.repos.some(repo => repo.id === repoId)) {
            throw new ActionError(400, `未知仓库：${repoId}`, { errorI18n: routeI18n('routes.repo-unknown', { repo: repoId }) })
          }
          // A manual routing choice is validated here (not silently ignored) and persisted on the Ticket.
          const selection = body?.route
          if (selection !== undefined && (typeof selection !== 'object' || selection === null || Array.isArray(selection))) {
            throw new ActionError(400, 'route 必须是对象', { errorI18n: routeI18n('routes.route-must-be-object') })
          }
          if (selection?.backend !== undefined && !enabledBackends(config).includes(selection.backend)) {
            throw new ActionError(400, `后端未启用：${selection.backend}`,
              { errorI18n: routeI18n('routes.backend-disabled', { backend: selection.backend }) })
          }
          if (selection?.deliverable !== undefined && !DELIVERABLES.includes(selection.deliverable)) {
            throw new ActionError(400, `未知交付类型：${selection.deliverable}`,
              { errorI18n: routeI18n('routes.deliverable-unknown', { deliverable: selection.deliverable }) })
          }
          // 1.5.0 §3: a backend's fitness is no longer judged here — dispatch asks whether the backend is available
          // and the Bot names it, so creation only validates the fields it accepts.
          const ticket = await injectTicket({ engine, title: body?.title, body: body?.body, channelId: body?.channelId,
            repoId, route: selection })
          send(res, 200, { ticket, route: ticket.routePreview })
          return
        }
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'run') {
          const dryRun = body?.dryRun === true
          requireExecutor(engine, { dryRun })
          // Answer 404 here like /gate and /stop do: without it a mistyped id gets a 202 "started" and the executor's
          // "ticket not found" only reaches the host log.
          if (!engine.state.tickets?.[third]) {
            throw new ActionError(404, '工单不存在', { errorI18n: routeI18n('routes.ticket-not-found') })
          }
          // AC-FIX-RUNTIME-02：启动前同步预检，未核对的原运行退出同步拒绝，不再先回 202 再异步失败。
          const ticketForRun = engine.state.tickets[third]
          const blocked = unverifiedStartBlock(ticketForRun, await runOf(engine, ticketForRun).catch(() => undefined))
          if (blocked) {
            throw new ActionError(409, '原运行退出情况待核对，无法启动新运行', {
              errorI18n: { code: 'executor.run-exit-unverified-start' },
              code: 'run_exit_unverified',
              runId: blocked.runId,
              reason: blocked.reason,
            })
          }
          // 预检需要 await 读取运行台账，放在 assertTicketFree 之前，避免两个并发请求同时通过空闲检查。
          assertTicketFree(third)
          const backend = typeof body?.backend === 'string' ? body.backend : undefined
          // Same rule as creating a Ticket: a run may only target a backend the operator enabled, otherwise the executor
          // dispatches to a switched-off bot and the only trace is a failed run.
          if (backend !== undefined && !enabledBackends(engine.readConfig().config).includes(backend)) {
            throw new ActionError(400, `后端未启用：${backend}`,
              { errorI18n: routeI18n('routes.backend-disabled', { backend }) })
          }
          if (body?.instanceId !== undefined && (typeof body.instanceId !== 'string' || !body.instanceId.trim())) {
            throw new ActionError(400, 'instanceId 必须是非空字符串')
          }
          const instanceId = typeof body?.instanceId === 'string' ? body.instanceId.trim() : undefined
          if (instanceId) {
            if (body?.bot) throw new ActionError(400, '实例改派与 Bot 指定不能同时使用')
            const replacement = ticketRunInstance(engine, ticketForRun, instanceId, engine.readConfig().config)
            const selectedBackend = replacement.effectiveBrief?.backend ?? replacement.backend ?? 'dsh'
            if (backend && backend !== selectedBackend) {
              throw new ActionError(409, `实例 ${instanceId} 使用 ${selectedBackend} 后端，不能同时指定 ${backend}`)
            }
          }
          const work = executeTicket({ ctx, engine, ticketId: third, dryRun,
            backend, instanceId,
            // §7.6: a bot chosen for this run only — a new run, an explicit dispatch layer, no change to the
            // Ticket's stored fields or to the bot file.
            bot: typeof body?.bot === 'string' && body.bot.trim() ? body.bot.trim() : undefined,
            log: line => ctx.logger?.info?.('superagent executor: %s', line) })
            .catch(error => {
              const message = error instanceof Error ? error.message : String(error)
              ctx.logger?.warn?.('executor failed: %s', message)
              // The preflight above closes the common race; a conflict that still lands here (claim taken between the
              // check and the call) must not vanish into the log of an already-answered 202.
              if (error?.code === 'ticket_busy') engine.noteTicketProblem?.(third, message)
              return { status: 'failed', error: message }
            })
          if (body?.wait === true) { send(res, 200, await work); return }
          void work
          send(res, 202, { started: true, ticketId: third, dryRun })
          return
        }
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'ci') {
          const result = await refreshTicketCi({ engine, ticketId: third })
          if (result?.status === 'deployed' || result?.status === 'merged') await engine.markAcceptanceDelivered?.(third)
          send(res, 200, result)
          return
        }
        // One-click merge repair (auto-merge blocked by a conflict): rebase the branch onto its base and force-push it
        // with a lease, so the open MR follows the new head and the normal auto-merge takes over again. Only a real
        // conflict is repairable — a policy block (approvals, protected branch) is a person's decision, not a rerun's.
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'merge-repair') {
          if (!engine.state.tickets?.[third]) {
            throw new ActionError(404, '工单不存在', { errorI18n: routeI18n('routes.ticket-not-found') })
          }
          requireExecutor(engine, { dryRun: false })
          if (engine.readConfig().config.executor?.allowPush !== true) {
            throw new ActionError(400, '执行器未允许推送（executor.allowPush=false）',
              { errorI18n: routeI18n('routes.merge-repair-push-disabled') })
          }
          const ticket = engine.state.tickets[third]
          if (ticket.status !== 'merge-blocked') {
            throw new ActionError(409, `工单当前状态为 ${ticket.status}，没有可修复的合并阻塞`,
              { errorI18n: routeI18n('routes.merge-repair-not-blocked', { status: ticket.status }) })
          }
          if (ticket.links?.autoMerge?.reason !== 'conflict' && ticket.links?.mergeRequest?.hasConflicts !== true) {
            throw new ActionError(409, '合并阻塞不是冲突，自动重推解决不了；请在 GitLab 处理后再核对合并',
              { errorI18n: routeI18n('routes.merge-repair-not-conflict') })
          }
          assertTicketFree(third)
          const work = executeTicket({ ctx, engine, ticketId: third, trigger: 'merge-repair',
            log: line => ctx.logger?.info?.('superagent executor: %s', line) })
            .catch(error => {
              const message = error instanceof Error ? error.message : String(error)
              ctx.logger?.warn?.('merge repair failed: %s', message)
              if (error?.code === 'ticket_busy') engine.noteTicketProblem?.(third, message)
              return { status: 'failed', error: message }
            })
          if (body?.wait === true) { send(res, 200, await work); return }
          void work
          send(res, 202, { started: true, ticketId: third, trigger: 'merge-repair' })
          return
        }
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'verify') {
          const result = await verifyTicket({ engine, ticketId: third })
          // P1 §4.2: a successful deployment/merge completes the latest verifying acceptance round.
          if (result?.status === 'deployed' || result?.status === 'merged') await engine.markAcceptanceDelivered?.(third)
          send(res, 200, result)
          return
        }
        // T03/N04 AC-SDLC-015: continue rework from the frozen candidate a reviewer read, discarding post-freeze edits.
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'candidate' && segments[4] === 'restore') {
          const live = engine.state?.tickets?.[third]
          if (!live) throw new ActionError(404, `未知工单：${third}`, { errorI18n: routeI18n('routes.ticket-unknown', { ticket: third }) })
          if (live.status === 'working') {
            throw new ActionError(409, '工单正在运行：先停止再回到候选',
              { errorI18n: routeI18n('routes.ticket-candidate-restore-running') })
          }
          send(res, 200, await restoreTicketCandidate({ engine, ticketId: third,
            log: line => ctx.logger?.info?.('superagent candidate: %s', line) }))
          return
        }
        // Human decision on a parked gate (P0-3): release = skip this gate and deliver, retry = re-run the gates,
        // stop = fail the Ticket. The worktree and the failing evidence stay on disk for all three.
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'gate') {
          const action = body?.action
          if (!['release', 'retry', 'stop'].includes(action)) {
            throw new ActionError(400, 'action 必须是 release / retry / stop',
              { errorI18n: routeI18n('routes.gate-action-invalid') })
          }
          const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 500) : undefined
          assertTicketFree(third)
          // Same answer as `/run` and `/publish`: `release` runs the whole post-gate delivery (gates, commit, push, MR)
          // and can take minutes, so the request must not be the thing that waits for it. The refusals that used to be
          // discovered inside the call are checked here first — a 202 for a Ticket that is not parked would be a lie.
          // `wait:true` keeps the synchronous form for the contract tests and for operators driving the API by hand.
          // Existence comes from the state document, not from `ticketView`, which assembles every run/diff/evidence
          // block just to answer "is this Ticket parked".
          const parked = engine.state.tickets?.[third]
          if (!parked) throw new ActionError(404, `未知工单：${third}`, { errorI18n: routeI18n('routes.ticket-unknown', { ticket: third }) })
          if (parked.status !== 'gate-blocked') {
            throw new ActionError(409, `ticket ${third} is not waiting for a gate decision`)
          }
          // `release` finalizes the run, which can push and open an MR: the executor switch and allowPush apply to
          // release/retry only. A `stop` must stay possible while the executor is off (or the panel could not stop it),
          // and a dry-run Ticket stays answerable for the same reason `/run` lets a dry run through.
          if (action !== 'stop') {
            requireExecutor(engine, { dryRun: ticketDryRun(engine, third) })
            if (action === 'release') requirePush(engine)
          }
          const work = resumeTicket({ engine, ticketId: third, action, note,
            log: line => ctx.logger?.info?.('superagent gate: %s', line) })
            .catch(error => ({ status: 'failed', error: error instanceof Error ? error.message : String(error) }))
          if (body?.wait === true) { send(res, 200, await work); return }
          void work
          send(res, 202, { started: true, ticketId: third, action })
          return
        }
        // P1-5: continue an interrupted run from its checkpoint (gates/commit/push/MR phase) or re-run the whole Ticket.
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'resume') {
          requireExecutor(engine, { dryRun: ticketDryRun(engine, third) })
          assertTicketFree(third)
          const result = await resumeInterruptedTicket({ engine, ticketId: third,
            expectedRunId: typeof body?.runId === 'string' ? body.runId : undefined,
            log: line => ctx.logger?.info?.('superagent resume: %s', line) })
          if (result?.missing) throw new ActionError(404, `未知工单：${third}`, { errorI18n: routeI18n('routes.ticket-unknown', { ticket: third }) })
          if (result?.invalid) throw new ActionError(409, result.invalid,
            result.invalidI18n?.code ? { invalidI18n: result.invalidI18n } : {})
          send(res, 200, { run: result.run, ticket: result.ticket })
          return
        }
        // AC-02/03: stop one active Ticket. The request is durable and idempotent; stages already finished stay as
        // evidence, and the executor refuses every stage after it notices the flag.
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'stop') {
          const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 500) : undefined
          const result = await engine.requestStop(third, { note, by: body?.by })
          if (result?.missing) throw new ActionError(404, `未知工单：${third}`, { errorI18n: routeI18n('routes.ticket-unknown', { ticket: third }) })
          if (result?.invalid) throw new ActionError(409, result.invalid,
            result.invalidI18n?.code ? { invalidI18n: result.invalidI18n } : {})
          send(res, 200, { ticket: engine.ticketView?.(third)?.ticket ?? result.ticket, stopping: result.stopping })
          return
        }
        // AC-FIX-RUNTIME-02：核对已中断运行并放行启动新运行；审计记录不修改旧 run。
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'acknowledge-run') {
          const runId = typeof body?.runId === 'string' ? body.runId.trim() : ''
          if (!runId) {
            throw new ActionError(400, '缺少待核对的运行 ID',
              { errorI18n: routeI18n('routes.acknowledge-run-id-required') })
          }
          const reason = typeof body?.reason === 'string' ? body.reason.trim() : ''
          if (!reason || reason.length > 500) {
            throw new ActionError(400, '核对原因不能为空且不超过 500 字',
              { errorI18n: routeI18n('routes.acknowledge-reason-required') })
          }
          const result = await engine.acknowledgeInterruptedRun(third, { runId, reason, by: body?.by })
          if (result?.missing) {
            throw new ActionError(404, '工单不存在', { errorI18n: routeI18n('routes.ticket-not-found') })
          }
          if (result?.invalid) {
            throw new ActionError(409, result.invalid,
              result.invalidI18n?.code ? { errorI18n: result.invalidI18n } : {})
          }
          send(res, 200, { ticket: result.ticket, acknowledgement: result.acknowledgement, already: result.already === true })
          return
        }
        // P1-4: answer a worker's parked question; the Ticket re-runs with the answer in context.
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'answer') {
          const answer = typeof body?.answer === 'string' ? body.answer.trim().slice(0, 4000) : ''
          if (!answer) throw new ActionError(400, 'answer 不能为空', { errorI18n: routeI18n('routes.answer-required') })
          requireExecutor(engine, { dryRun: ticketDryRun(engine, third) })
          assertTicketFree(third)
          const result = /** @type {any} */ (await answerTicket({ engine, ticketId: third, answer,
            log: line => ctx.logger?.info?.('superagent answer: %s', line) }))
          if (result?.missing) throw new ActionError(404, `未知工单：${third}`, { errorI18n: routeI18n('routes.ticket-unknown', { ticket: third }) })
          if (result?.invalid) throw new ActionError(409, result.invalid,
            result.invalidI18n?.code ? { invalidI18n: result.invalidI18n } : {})
          send(res, 200, { run: result.run, ticket: result.ticket })
          return
        }
        // P2-1: per-Ticket automation (fixed interval / daily time), stored on the Ticket itself.
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'automation') {
          const result = await engine.setTicketAutomation?.(third, body ?? {})
          if (!result) {
            throw new ActionError(503, 'Ticket 自动化不可用',
              { errorI18n: routeI18n('routes.ticket-automation-unavailable') })
          }
          if (result.missing) throw new ActionError(404, `未知工单：${third}`, { errorI18n: routeI18n('routes.ticket-unknown', { ticket: third }) })
          if (result.invalid) throw new ActionError(409, result.invalid,
            result.invalidI18n?.code ? { invalidI18n: result.invalidI18n } : {})
          send(res, 200, { ticket: result.ticket, automation: result.automation })
          return
        }
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'publish') {
          // Publishing may include automatic repair rounds, so it starts asynchronously like a manual run: the panel
          // polls the Ticket for progress instead of holding one request open for a worker's whole turn.
          // Everything the publisher can refuse synchronously is checked here first: a 202 followed by a warning in
          // the host log told the operator "publishing" for a Ticket that never had a run.
          const view = engine.ticketView(third)
          if (!view) throw new ActionError(404, `未知工单：${third}`, { errorI18n: routeI18n('routes.ticket-unknown', { ticket: third }) })
          if (!PUBLISHABLE_STATUSES.includes(view.ticket.status)) {
            throw new ActionError(409, `工单当前状态为 ${view.ticket.status}，只有待执行、交付失败或已推送的工单可以发布 MR。`,
              { errorI18n: routeI18n('routes.ticket-not-publishable', { status: view.ticket.status }) })
          }
          requireExecutor(engine, { dryRun: false })
          requirePush(engine)
          assertTicketFree(third)
          const work = publishTicket({ ctx, engine, ticketId: third, commitMessage: body?.commitMessage,
            log: line => ctx.logger?.info?.('superagent publish: %s', line) })
            .catch(error => {
              const message = error instanceof Error ? error.message : String(error)
              ctx.logger?.warn?.('superagent publish failed: %s', message)
              // The request already answered (202, or a 200 wait that must stay JSON): keep the failure on the
              // Ticket timeline so the panel shows it instead of only the host log.
              engine.noteTicketProblem?.(third, `发布 MR 失败：${message}`)
              return { status: 'failed', error: message }
            })
          if (body?.wait === true) { send(res, 200, await work); return }
          void work
          send(res, 202, { started: true, ticketId: third })
          return
        }
        // Human acceptance of a deployed UAT build: records the sign-off so the Ticket leaves "needs you".
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'accept') {
          const intents = Array.isArray(body?.intents)
            ? body.intents.filter(value => ['unmet', 'new-idea', 'no-evidence'].includes(value)).slice(0, 5)
            : undefined
          const result = await engine.acceptTicket({ ticketId: third, ok: body?.ok !== false, note: body?.note, intents })
          if (result.missing) throw new ActionError(404, `未知工单：${third}`, { errorI18n: routeI18n('routes.ticket-unknown', { ticket: third }) })
          if (result.invalid) throw new ActionError(409, result.invalid,
            result.invalidI18n?.code ? { invalidI18n: result.invalidI18n } : {})
          // acceptTicket reports a failed worktree/branch cleanup as `cleanup.failed`; dismissTicket uses the older
          // `cleanupFailed` key. Reading only the latter made this branch unreachable and hid a half-cleaned Ticket.
          const cleanupFailure = result.cleanupFailed ?? result.cleanup?.failed
          const cleanupI18n = result.cleanupFailedI18n ?? result.cleanup?.failedI18n
          if (cleanupFailure) throw new ActionError(409, cleanupFailure,
            cleanupI18n?.code ? { cleanupFailedI18n: cleanupI18n } : {})
          send(res, 200, { ticket: result.ticket, cleanup: result.cleanup })
          return
        }
        // Hide a failed/unused Ticket from the human queue; dismissal also removes its local branch/worktree.
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'dismiss') {
          const result = await engine.dismissTicket({ ticketId: third, note: body?.note })
          if (result.missing) throw new ActionError(404, `未知工单：${third}`, { errorI18n: routeI18n('routes.ticket-unknown', { ticket: third }) })
          if (result.invalid) throw new ActionError(409, result.invalid,
            result.invalidI18n?.code ? { invalidI18n: result.invalidI18n } : {})
          if (result.cleanupFailed) throw new ActionError(409, result.cleanupFailed,
            result.cleanupFailedI18n?.code ? { cleanupFailedI18n: result.cleanupFailedI18n } : {})
          send(res, 200, { ticket: result.ticket, cleanup: result.cleanup })
          return
        }
        // Append a human revision and rerun the Ticket as a dry run on the same worktree. The panel's "add a
        // requirement and rerun": validation lives in the engine, the run starts asynchronously like a manual run.
        if (method === 'POST' && second === 'ticket' && third && segments[3] === 'revision') {
          // The rerun is fire-and-forget, so a busy Ticket used to get a 202 while the executor refused with
          // `ticket_busy` and only the host log saw it. Refuse up front, like `/run`, before appending the revision.
          assertTicketFree(third)
          const result = await engine.addRevision(third, body?.text)
          if (result.missing) throw new ActionError(404, `未知工单：${third}`, { errorI18n: routeI18n('routes.ticket-unknown', { ticket: third }) })
          if (result.invalid) throw new ActionError(409, result.invalid,
            result.invalidI18n?.code ? { invalidI18n: result.invalidI18n } : {})
          void executeTicket({ ctx, engine, ticketId: third, dryRun: true, trigger: 'revise',
            log: line => ctx.logger?.info?.('superagent revision: %s', line) })
            .catch(error => ctx.logger?.warn?.('superagent revision failed: %s',
              error instanceof Error ? error.message : String(error)))
          send(res, 202, { started: true, dryRun: true, ticket: result.ticket, revision: result.revision })
          return
        }
        // Read-only collections for the redesigned pages (contract §4): raw records, details and filters.
        if (method === 'GET' && second === 'tickets') {
          send(res, 200, engine.ticketsView({ stage: url.searchParams.get('stage') ?? 'all' }))
          return
        }
        // Review links bind to a specific run and candidate. The unpinned ticket view can still show working changes.
        if (method === 'GET' && second === 'ticket' && third && segments[3] === 'diff') {
          const value = await engine.ticketDiff(third, { runId: url.searchParams.get('runId') ?? undefined,
            candidateId: url.searchParams.get('candidateId') ?? undefined,
            path: url.searchParams.get('path') ?? undefined })
          if (!value) throw new ActionError(404, `未知工单：${third}`, { errorI18n: routeI18n('routes.ticket-unknown', { ticket: third }) })
          send(res, 200, value)
          return
        }
        if (method === 'GET' && second === 'ticket' && third) {
          const value = engine.ticketView(third)
          if (!value) throw new ActionError(404, `未知工单：${third}`, { errorI18n: routeI18n('routes.ticket-unknown', { ticket: third }) })
          send(res, 200, value)
          return
        }
        if (method === 'GET' && second === 'threads') {
          send(res, 200, engine.threadsView({ filter: url.searchParams.get('filter') ?? 'all',
            q: url.searchParams.get('q') ?? '',
            repoId: url.searchParams.get('repo') ?? '',
            reason: url.searchParams.get('reason') ?? '',
            from: url.searchParams.get('from') ?? '',
            to: url.searchParams.get('to') ?? '',
            offset: Number(url.searchParams.get('offset') ?? 0),
            limit: Number(url.searchParams.get('limit') ?? 50) }))
          return
        }
        if (method === 'GET' && second === 'thread' && third) {
          const value = engine.threadView(third)
          if (!value) throw new ActionError(404, `未知线程：${third}`, { errorI18n: routeI18n('routes.thread-unknown', { thread: third }) })
          send(res, 200, value)
          return
        }
        if (method === 'GET' && second === 'search') {
          send(res, 200, engine.searchView(url.searchParams.get('q') ?? ''))
          return
        }
        if (method === 'GET' && second === 'decisions') {
          send(res, 200, engine.decisionsView({ kind: url.searchParams.get('kind') ?? 'all',
            window: url.searchParams.get('window') ?? 'all',
            q: url.searchParams.get('q') ?? '', repoId: url.searchParams.get('repo') ?? '',
            reason: url.searchParams.get('reason') ?? '',
            from: url.searchParams.get('from') ?? '', to: url.searchParams.get('to') ?? '',
            // One Thread's decisions: the Trigger detail links here instead of printing the ledger a second time.
            threadKey: url.searchParams.get('threadKey') ?? '',
            view: url.searchParams.get('view') ?? 'all',
            offset: Number(url.searchParams.get('offset') ?? 0), limit: Number(url.searchParams.get('limit') ?? 50) }))
          return
        }
        // AC-08/09: durable delivery evidence, independent of the operation-ledger window and the worktree.
        if (method === 'GET' && second === 'evidence' && third) {
          if (segments[3] === 'compare') {
            const compared = engine.evidenceCompare(third, url.searchParams.get('from') ?? undefined, url.searchParams.get('to') ?? undefined)
            if (!compared) {
              throw new ActionError(404, '没有可比较的交付证据',
                { errorI18n: routeI18n('routes.evidence-compare-missing') })
            }
            send(res, 200, compared)
            return
          }
          const value = engine.evidenceView(third)
          if (value) { send(res, 200, value); return }
          // A ticket that exists but never delivered anything is an empty result, not a read failure: the detail page
          // renders `detail.evidenceEmpty` for it, while a real error would show the retry state instead.
          if (engine.state.tickets?.[third]) { send(res, 200, { ticketId: third, rounds: [] }); return }
          throw new ActionError(404, '没有这段交付证据', { errorI18n: routeI18n('routes.evidence-not-found') })
        }
        const enginePath = segments.slice(1).join('/')
        throw new ActionError(404, `未知引擎接口：${method} ${enginePath}`,
          { errorI18n: routeI18n('routes.engine-endpoint-unknown', { method, path: enginePath }) })
      }
      const apiPath = segments.join('/')
      send(res, 404, { error: `未知接口：${method} ${apiPath}`,
        errorI18n: routeI18n('routes.api-unknown', { method, path: apiPath }) })
    } catch (error) {
      // A slow read may fail after a grant was revoked. Even error bodies must not expose target details.
      const accessStatus = goalAccessStatus(stateDir, peer, segments, engine)
      if (accessStatus) {
        sendResponse(res, accessStatus, { error: accessStatus === 404 ? 'not found'
          : accessStatus === 503 ? 'goal access policy unavailable' : 'goal access denied' })
        return
      }
      if (error instanceof BodyTooLarge) {
        sendResponse(res, 413, { error: '请求体过大', errorI18n: routeI18n('routes.body-too-large') })
        return
      }
      if (error instanceof ActionError) { sendResponse(res, error.status, { error: error.message, ...error.extra }); return }
      // Engine-level conflicts (one action per Ticket at a time) carry their own client status instead of a 500.
      if (Number.isInteger(error?.httpStatus) && error.httpStatus >= 400 && error.httpStatus < 500) {
        sendResponse(res, error.httpStatus, { error: error.message,
          ...(error?.code ? { code: error.code } : {}),
          ...(error?.i18n?.values ? { values: error.i18n.values } : {}),
          ...(error?.dispatchGuard ? { dispatchGuard: error.dispatchGuard } : {}),
          ...(error?.planDecision ? { planDecision: error.planDecision } : {}),
          ...(error?.plan ? { plan: error.plan } : {}),
          ...(error?.currentVersion ? { currentVersion: error.currentVersion } : {}),
          ...(error?.expectedVersion ? { expectedVersion: error.expectedVersion } : {}),
          ...(error?.reasonCode ? { reasonCode: error.reasonCode } : {}),
          ...(error?.i18n?.code ? { errorI18n: error.i18n } : {}) })
        return
      }
      ctx.logger?.warn?.('superagent api failed: %s', error instanceof Error ? error.stack ?? error.message : String(error))
      sendResponse(res, 500, { error: error instanceof Error ? error.message : String(error),
        ...(error?.i18n?.code ? { errorI18n: error.i18n } : {}) })
    }
  }

  try {
    ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler }))
    ctx.logger?.info?.('superagent management API mounted at %s', PREFIX)
  } catch (error) {
    // A route collision must not take the whole bot down: the panel then reports the host as unreachable.
    ctx.logger?.error?.('superagent management API failed to mount: %s', error instanceof Error ? error.message : String(error))
  }
  return ready
}
