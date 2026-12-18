/**
 * Read-only proxy for old `/superagent/api/engine/*` HTTP calls on a kernel-managed directory. Writes are refused
 * explicitly instead of silently starting an embedded Engine or pretending the old control path still runs.
 */
import { openKernelStore } from './store.js'
import { KernelControl } from './service.js'
import { LEGACY_COMPAT_SCHEMA, legacyStateView } from './legacy-compat.js'

export const LEGACY_HTTP_COMPAT = 'legacy-http.v1'

const COLLECTION_ROUTES = new Set(['status', 'goals', 'tickets', 'roles', 'instances', 'bots'])

function isReadRoute(segments) {
  if (segments[0] !== 'engine') return false
  const [, second, third, fourth] = segments
  if (second === 'ticket') return typeof third === 'string' && third !== '' && fourth === undefined
  return COLLECTION_ROUTES.has(second) && third === undefined
}

function statusFor(error) {
  if (Number.isInteger(error?.httpStatus)) return error.httpStatus
  switch (error?.code) {
    case 'KERNEL_BUSY':
    case 'KERNEL_MIGRATION_CORRUPT':
    case 'KERNEL_LEGACY_ROLE_CORRUPT':
    case 'KERNEL_LEGACY_ACTION_CORRUPT':
      return 503
    case 'KERNEL_NOT_INITIALIZED':
    case 'KERNEL_UPGRADE_REQUIRED':
    case 'KERNEL_MIGRATION_REQUIRED':
    case 'KERNEL_MODE_MISMATCH':
    case 'KERNEL_LEGACY_NOT_MIGRATED':
    case 'KERNEL_MIGRATION_ROLLED_BACK':
      return 409
    default:
      return 500
  }
}

/**
 * Handle one old HTTP request against an independent kernel directory.
 * @param {{ root?: string, method?: string, segments?: string[] }} [input]
 * @returns {Promise<{ status: number, body: Record<string, any> }>}
 */
export async function proxyLegacyHttp(input = {}) {
  const { root, method = 'GET', segments = [] } = input
  const tag = { compat: LEGACY_HTTP_COMPAT, schema: LEGACY_COMPAT_SCHEMA }
  if (!root || segments[0] !== 'engine') {
    return { status: 404, body: { error: `兼容入口只处理 /superagent/api/engine 请求：${method} /${segments.join('/')}`,
      code: 'KERNEL_COMPAT_ENDPOINT_UNKNOWN', ...tag } }
  }
  if (method !== 'GET') {
    return { status: 409, body: { error: '独立内核兼容入口当前只代理只读查询；旧写调用请改用内核控制入口（例如 legacy-ticket）',
      code: 'KERNEL_COMPAT_READ_ONLY', ...tag } }
  }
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
        snapshot: { roles: view.snapshotRoles, instances: view.snapshotInstances } } }
    }
    if (second === 'instances') return { status: 200, body: { ...meta, instances: view.snapshotInstances } }
    return { status: 200, body: { ...meta, bots: view.bots } }
  } catch (error) {
    return { status: statusFor(error), body: { error: error instanceof Error ? error.message : String(error),
      code: error?.code ?? 'KERNEL_COMPAT_ERROR', ...tag } }
  } finally {
    store?.close()
  }
}
