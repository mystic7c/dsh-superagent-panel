/**
 * Proxy for old `/superagent/api/engine/*` HTTP calls on a kernel-managed directory. Reads are served from the
 * compatibility projection; writes are limited to an explicit allowlist mapped onto kernel compat operations:
 * ticket creation (deterministic action id + ticket id in the action ledger), ticket acceptance, dismissal, stop,
 * automation, controlled ticket run/publish/revision/gate/answer/resume/acknowledge-run intents, and goal actions.
 * Other old writes are refused explicitly instead of starting an embedded Engine.
 */
import { createHash } from 'node:crypto'
import { openKernelStore } from './store.js'
import { KernelControl } from './service.js'
import { commandFailure } from './request.js'
import { canonicalJson } from '../live/workflow-store.js'
import { LEGACY_COMPAT_SCHEMA, legacyStateView, normalizeLegacyTicketInput } from './legacy-compat.js'
import { acceptLegacyTicket, dismissLegacyTicket, legacyGoalAction, legacyTicketWrite, setLegacyTicketAutomation,
  stopLegacyTicket } from './legacy-runtime.js'

export const LEGACY_HTTP_COMPAT = 'legacy-http.v1'

const COLLECTION_ROUTES = new Set(['status', 'goals', 'tickets', 'roles', 'instances', 'bots'])
const TICKET_CREATE_KEYS = new Set(['title', 'body', 'channelId', 'repoId', 'goalId', 'route', 'requestId', 'actionId'])
const ACCEPT_KEYS = new Set(['ok', 'note', 'intents'])
const DISMISS_KEYS = new Set(['note'])
const STOP_KEYS = new Set(['note', 'by'])
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,59}$/
const TICKET_WRITE_ROUTES = new Set(['run', 'publish', 'revision', 'gate', 'answer', 'resume', 'acknowledge-run'])
const TICKET_WRITE_ACTION_ROUTES = new Set(['accept', 'dismiss', 'stop', 'automation', ...TICKET_WRITE_ROUTES])
const TICKET_WRITE_KEYS = {
  run: new Set(['dryRun', 'backend', 'bot', 'wait']),
  publish: new Set(['commitMessage', 'wait']),
  revision: new Set(['text']),
  gate: new Set(['action', 'note', 'wait']),
  answer: new Set(['answer']),
  resume: new Set(['runId']),
  'acknowledge-run': new Set(['runId', 'reason', 'by']),
}
const REQUEST_KEY_NAMES = new Set(['requestId', 'actionId'])

function isReadRoute(segments) {
  if (segments[0] !== 'engine') return false
  const [, second, third, fourth] = segments
  if (second === 'ticket') return typeof third === 'string' && third !== '' && fourth === undefined
  return COLLECTION_ROUTES.has(second) && third === undefined
}

function writeRouteOf(segments) {
  if (segments[0] !== 'engine') return null
  const [, second, third, fourth] = segments
  if (second === 'ticket' && third === undefined && segments.length === 2) return { action: 'ticket.create' }
  if (second === 'ticket' && typeof third === 'string' && third !== ''
    && TICKET_WRITE_ACTION_ROUTES.has(fourth) && segments.length === 4) {
    return { action: fourth, ticketId: third }
  }
  if (second === 'goal' && typeof third === 'string' && third !== ''
    && fourth === 'action' && segments.length === 4) {
    return { action: 'goal.action', goalId: third }
  }
  return null
}

function statusFor(error) {
  if (Number.isInteger(error?.httpStatus)) return error.httpStatus
  switch (error?.code) {
    case 'KERNEL_BUSY':
    case 'KERNEL_MIGRATION_CORRUPT':
    case 'KERNEL_LEGACY_ROLE_CORRUPT':
    case 'KERNEL_LEGACY_ROLES_CORRUPT':
    case 'KERNEL_LEGACY_ACTION_CORRUPT':
    case 'KERNEL_LEGACY_RUNTIME_CORRUPT':
    case 'KERNEL_FILE_UNSAFE':
      return 503
    case 'KERNEL_NOT_INITIALIZED':
    case 'KERNEL_UPGRADE_REQUIRED':
    case 'KERNEL_MIGRATION_REQUIRED':
    case 'KERNEL_MODE_MISMATCH':
    case 'KERNEL_LEGACY_NOT_MIGRATED':
    case 'KERNEL_MIGRATION_ROLLED_BACK':
    case 'KERNEL_LEGACY_ROLES_CONFLICT':
      return 409
    default:
      return 500
  }
}

function payloadOf(body) {
  if (body === undefined || body === null) return {}
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', '旧写调用请求体必须是 JSON 对象', 400)
  }
  return body
}

function validateKeys(payload, allowed, label) {
  for (const key of Object.keys(payload)) {
    if (!allowed.has(key)) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', `旧写调用 ${label} 含未知字段：${key}`, 400)
    }
  }
}

function actionIdOf(payload, normalized) {
  const requestId = payload.requestId ?? payload.actionId
  if (payload.requestId !== undefined && payload.actionId !== undefined
    && payload.requestId !== payload.actionId) {
    throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'requestId 与 actionId 不一致', 400)
  }
  if (requestId !== undefined) {
    const value = typeof requestId === 'string' ? requestId.trim() : ''
    if (!REQUEST_ID_PATTERN.test(value)) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'requestId 须为 1–60 位字母、数字或 ._:-', 400)
    }
    return `http-ticket-${value}`
  }
  const digest = createHash('sha256').update(canonicalJson({ schema: LEGACY_HTTP_COMPAT, kind: 'ticket', input: normalized }))
    .digest('hex').slice(0, 16)
  return `http-ticket-${digest}`
}

function ticketWritePayloadOf(action, payload) {
  const allowed = TICKET_WRITE_KEYS[action]
  const invalid = message => { throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', message, 400) }
  for (const key of Object.keys(payload)) {
    if (REQUEST_KEY_NAMES.has(key)) continue
    if (key === 'route') {
      throw commandFailure('KERNEL_COMPAT_WRITE_UNSUPPORTED', '旧 HTTP 写代理不支持 route 覆盖', 400)
    }
    if (!allowed.has(key)) invalid(`旧写调用 engine/ticket/:id/${action} 含未知字段：${key}`)
  }
  const optionalBoolean = key => {
    if (payload[key] === undefined) return undefined
    if (typeof payload[key] !== 'boolean') invalid(`${key} 必须是布尔值`)
    return payload[key]
  }
  const optionalString = (key, { max = 4000, required = false } = {}) => {
    const value = payload[key]
    if (value === undefined) {
      if (required) invalid(`${key} 不能为空`)
      return undefined
    }
    if (typeof value !== 'string') invalid(`${key} 必须是字符串`)
    const trimmed = value.trim()
    if (required && !trimmed) invalid(`${key} 不能为空`)
    if (trimmed.length > max) invalid(`${key} 过长（最多 ${max} 个字符）`)
    return trimmed
  }
  if (action === 'run') {
    const dryRun = optionalBoolean('dryRun')
    const wait = optionalBoolean('wait')
    const backend = optionalString('backend', { max: 80 })
    const bot = optionalString('bot', { max: 120 })
    if (backend === '') invalid('backend 不能为空')
    if (bot === '') invalid('bot 不能为空')
    return {
      ...(dryRun !== undefined ? { dryRun } : {}),
      ...(backend !== undefined ? { backend } : {}),
      ...(bot !== undefined ? { bot } : {}),
      ...(wait !== undefined ? { wait } : {}),
    }
  }
  if (action === 'publish') {
    const commitMessage = optionalString('commitMessage', { max: 4000 })
    const wait = optionalBoolean('wait')
    return {
      ...(commitMessage !== undefined ? { commitMessage } : {}),
      ...(wait !== undefined ? { wait } : {}),
    }
  }
  if (action === 'revision') return { text: optionalString('text', { max: 4000, required: true }) }
  if (action === 'gate') {
    const gateAction = payload.action
    if (gateAction === undefined) invalid('action 不能为空')
    if (typeof gateAction !== 'string' || !['release', 'retry', 'stop'].includes(gateAction)) {
      invalid('action 必须是 release / retry / stop')
    }
    const note = optionalString('note', { max: 500 })
    const wait = optionalBoolean('wait')
    return {
      action: gateAction,
      ...(note !== undefined ? { note } : {}),
      ...(wait !== undefined ? { wait } : {}),
    }
  }
  if (action === 'answer') return { answer: optionalString('answer', { max: 4000, required: true }) }
  if (action === 'resume') {
    const runId = optionalString('runId', { max: 80 })
    if (runId === '') invalid('runId 不能为空')
    return { ...(runId !== undefined ? { runId } : {}) }
  }
  const runId = optionalString('runId', { max: 80, required: true })
  const reason = optionalString('reason', { max: 500, required: true })
  const by = optionalString('by', { max: 120 })
  return { runId, reason, ...(by ? { by } : {}) }
}

function ticketWriteActionOf(payload, route, normalized) {
  const requestId = payload.requestId ?? payload.actionId
  if (payload.requestId !== undefined && payload.actionId !== undefined
    && payload.requestId !== payload.actionId) {
    throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'requestId 与 actionId 不一致', 400)
  }
  let suffix
  if (requestId !== undefined) {
    const value = typeof requestId === 'string' ? requestId.trim() : ''
    if (!REQUEST_ID_PATTERN.test(value)) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'requestId 须为 1–60 位字母、数字或 ._:-', 400)
    }
    suffix = value
  }
  const digest = createHash('sha256')
    .update(canonicalJson({
      schema: LEGACY_HTTP_COMPAT, kind: 'ticket-write', route: route.action, ticketId: route.ticketId,
      input: normalized,
    }))
    .digest('hex')
  return { actionId: `http-ticket-${suffix ?? digest.slice(0, 16)}`, digest }
}

async function proxyLegacyWrite({ store, control, route, body, tag, actor }) {
  if (route.action === 'ticket.create') {
    const payload = payloadOf(body)
    validateKeys(payload, TICKET_CREATE_KEYS, 'engine/ticket')
    if (payload.route !== undefined) {
      if (typeof payload.route !== 'object' || payload.route === null || Array.isArray(payload.route)) {
        throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'route 必须是对象', 400)
      }
      for (const key of Object.keys(payload.route)) {
        if (key === 'deliverable') continue
        if (key === 'backend' && (payload.route.backend === undefined || payload.route.backend === null || payload.route.backend === '')) continue
        throw commandFailure('KERNEL_COMPAT_WRITE_UNSUPPORTED', `旧 HTTP 写代理暂不支持 route.${key} 覆盖`, 400)
      }
    }
    const ticketInput = {
      ...(payload.title !== undefined ? { title: payload.title } : {}),
      ...(payload.body !== undefined ? { body: payload.body } : {}),
      ...(payload.channelId !== undefined ? { channelId: payload.channelId } : {}),
      ...(payload.repoId !== undefined ? { repoId: payload.repoId } : {}),
      ...(payload.goalId !== undefined ? { goalId: payload.goalId } : {}),
      ...(payload.route?.deliverable !== undefined ? { deliverable: payload.route.deliverable } : {}),
    }
    const normalized = normalizeLegacyTicketInput(ticketInput)
    const actionId = actionIdOf(payload, normalized)
    const result = await control.legacyTicket(actionId, ticketInput)
    const ticket = result.ticket ?? result.action?.result?.ticket
      ?? { id: result.ticketId, status: 'queued', title: normalized.title }
    return {
      status: 200,
      body: {
        ok: true, ...tag, ticket, route: { deliverable: normalized.deliverable },
        existing: result.existing === true, adopted: result.adopted === true,
        action: { actionId, ticketId: result.ticketId, state: result.action?.state ?? null },
      },
    }
  }
  if (route.action === 'accept') {
    const payload = payloadOf(body)
    validateKeys(payload, ACCEPT_KEYS, 'engine/ticket/:id/accept')
    if (payload.ok !== undefined && typeof payload.ok !== 'boolean') {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'ok 必须是布尔值', 400)
    }
    if (payload.note !== undefined && typeof payload.note !== 'string') {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'note 必须是字符串', 400)
    }
    if (payload.intents !== undefined && !Array.isArray(payload.intents)) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'intents 必须是数组', 400)
    }
    const result = await acceptLegacyTicket({
      store, ticketId: route.ticketId, ok: payload.ok !== false, note: payload.note, intents: payload.intents ?? [],
    })
    return { status: 200, body: { ok: true, ...tag, ticket: result.ticket, cleanup: null, unchanged: result.unchanged === true } }
  }
  if (route.action === 'dismiss') {
    const payload = payloadOf(body)
    validateKeys(payload, DISMISS_KEYS, 'engine/ticket/:id/dismiss')
    if (payload.note !== undefined && typeof payload.note !== 'string') {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'note 必须是字符串', 400)
    }
    const result = await dismissLegacyTicket({ store, ticketId: route.ticketId, note: payload.note })
    return { status: 200, body: { ok: true, ...tag, ticket: result.ticket, cleanup: null, unchanged: result.unchanged === true } }
  }
  if (route.action === 'stop') {
    const payload = payloadOf(body)
    validateKeys(payload, STOP_KEYS, 'engine/ticket/:id/stop')
    if (payload.note !== undefined && typeof payload.note !== 'string') {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'note 必须是字符串', 400)
    }
    if (payload.by !== undefined && typeof payload.by !== 'string') {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'by 必须是字符串', 400)
    }
    const result = await stopLegacyTicket({ store, ticketId: route.ticketId, note: payload.note, by: payload.by })
    return {
      status: 200,
      body: { ok: true, ...tag, ticket: result.ticket, stopping: result.stopping === true,
        ...(result.unchanged || result.alreadyStopped ? { unchanged: true } : {}) },
    }
  }
  if (route.action === 'automation') {
    const payload = payloadOf(body)
    const result = await setLegacyTicketAutomation({ store, ticketId: route.ticketId, patch: payload })
    return { status: 200, body: { ok: true, ...tag, ticket: result.ticket, automation: result.automation } }
  }
  if (TICKET_WRITE_ROUTES.has(route.action)) {
    const payload = payloadOf(body)
    const normalized = ticketWritePayloadOf(route.action, payload)
    const { actionId, digest } = ticketWriteActionOf(payload, route, normalized)
    const result = await legacyTicketWrite({
      store, route: route.action, ticketId: route.ticketId, payload: normalized, actionId, digest, actor,
    })
    return {
      status: result.status ?? (result.replayed ? 200 : 202),
      body: {
        ok: true, ...tag, ticket: result.ticket, intent: result.intent, actionId,
        queued: result.intent?.queued === true,
        ...(result.replayed ? { replayed: true, unchanged: true } : {}),
        ...(result.already !== undefined ? { already: result.already === true } : {}),
        ...(result.acknowledgement ? { acknowledgement: result.acknowledgement } : {}),
        ...(result.revision ? { revision: result.revision } : {}),
      },
    }
  }
  // goal.action
  if (route.action === 'goal.action') {
    const payload = payloadOf(body)
    validateKeys(payload, new Set(['action', 'payload']), 'engine/goal/:id/action')
    if (typeof payload.action !== 'string' || !payload.action) {
      throw commandFailure('KERNEL_COMPAT_WRITE_INVALID', 'action 不能为空', 400)
    }
    const result = await legacyGoalAction({ store, goalId: route.goalId, action: payload.action,
      payload: payload.payload, actor })
    return { status: 200, body: { ok: true, ...tag, ...result } }
  }
  throw commandFailure('KERNEL_COMPAT_WRITE_UNSUPPORTED', `旧 HTTP 写代理暂不支持该写调用：${route.action}`, 409)
}

/**
 * Handle one old HTTP request against an independent kernel directory.
 * @param {{ root?: string, method?: string, segments?: string[], body?: any, actor?: any }} [input]
 * @returns {Promise<{ status: number, body: Record<string, any> }>}
 */
export async function proxyLegacyHttp(input = {}) {
  const { root, method = 'GET', segments = [], body, actor } = input
  const tag = { compat: LEGACY_HTTP_COMPAT, schema: LEGACY_COMPAT_SCHEMA }
  if (!root || segments[0] !== 'engine') {
    return { status: 404, body: { error: `兼容入口只处理 /superagent/api/engine 请求：${method} /${segments.join('/')}`,
      code: 'KERNEL_COMPAT_ENDPOINT_UNKNOWN', ...tag } }
  }
  if (method === 'GET') {
    if (!isReadRoute(segments)) {
      return { status: 404, body: { error: `兼容入口不支持该查询：${method} /superagent/api/${segments.join('/')}`,
        code: 'KERNEL_COMPAT_ENDPOINT_UNKNOWN', ...tag } }
    }
    let store
    try {
      store = await openKernelStore({ root, mode: 'independent' })
      // Opening the store is a controller change: the constructor turns old-epoch reservations/actions into unknown.
      new KernelControl(store)
      const view = await legacyStateView({ store })
      const meta = { ok: true, ...tag, mode: 'independent', ownerEpoch: store.metadata().ownerEpoch,
        migration: view.migration }
      const second = segments[1], third = segments[2]
      if (second === 'status') {
        return { status: 200, body: { ...meta, counts: view.counts, affected: view.affected,
          legacyBots: view.bots.map(bot => ({ id: bot.id, name: bot.name })) } }
      }
      if (second === 'goals') return { status: 200, body: { ...meta, goals: view.goals, workflows: view.workflows } }
      if (second === 'tickets') return { status: 200, body: { ...meta, tickets: view.tickets } }
      if (second === 'ticket') {
        const ticket = view.tickets.find(item => item.id === third)
        if (!ticket) {
          return { status: 404, body: { error: `未知旧工单：${third}`, code: 'KERNEL_LEGACY_TICKET_UNKNOWN', ...tag } }
        }
        return { status: 200, body: { ...meta, ticket } }
      }
      if (second === 'roles') {
        return { status: 200, body: { ...meta, roles: view.mappedRoles, instances: [],
          legacyBotRoles: view.legacyBotRoles, legacyRoles: view.legacyRoles, legacyInstances: view.legacyInstances,
          counts: { roles: view.counts.roles, instances: view.counts.instances,
            legacyBotRoles: view.counts.legacyBotRoles, legacyRoles: view.counts.legacyRoles,
            legacyInstances: view.counts.legacyInstances },
          snapshot: { roles: view.snapshotRoles, instances: view.snapshotInstances } } }
      }
      if (second === 'instances') {
        return { status: 200, body: { ...meta, instances: view.snapshotInstances,
          legacyInstances: view.legacyInstances,
          counts: { instances: view.counts.instances, legacyInstances: view.counts.legacyInstances },
          snapshot: { roles: view.snapshotRoles, instances: view.snapshotInstances } } }
      }
      return { status: 200, body: { ...meta, bots: view.bots } }
    } catch (error) {
      return { status: statusFor(error), body: { error: error instanceof Error ? error.message : String(error),
        code: error?.code ?? 'KERNEL_COMPAT_ERROR', ...tag } }
    } finally {
      store?.close()
    }
  }
  const route = method === 'POST' ? writeRouteOf(segments) : null
  if (!route) {
    return { status: 409, body: {
      error: '独立内核兼容入口仅代理受控旧写调用：POST engine/ticket、POST engine/ticket/:id/{accept,dismiss,stop,automation,run,publish,revision,gate,answer,resume,acknowledge-run}、POST engine/goal/:id/action（goal.stop/resume/close/cancel/range/notify、ac.confirm/request-evidence、workflow.confirm/decide/retry/resolve-finding/reconcile-program/accept/validation.import）；其余旧写调用请使用内核控制入口',
      code: 'KERNEL_COMPAT_WRITE_UNSUPPORTED', ...tag } }
  }
  let store
  try {
    store = await openKernelStore({ root, mode: 'independent' })
    const control = new KernelControl(store)
    return await proxyLegacyWrite({ store, control, route, body, tag, actor })
  } catch (error) {
    const extra = error && typeof error.extra === 'object' && error.extra !== null ? error.extra : {}
    return { status: statusFor(error), body: { ...extra, error: error instanceof Error ? error.message : String(error),
      code: error?.code ?? 'KERNEL_COMPAT_ERROR', ...tag } }
  } finally {
    store?.close()
  }
}
