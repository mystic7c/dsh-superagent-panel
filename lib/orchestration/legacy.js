/**
 * Old Engine JSON handoff for the independent kernel: read-only preview, consistent snapshot, explicit one-shot
 * migration and a rollback gate that never overwrites facts created after migration. The source directory is read
 * read-only and never modified; the legacy Engine keeps its own files for rollback by the operator's procedure.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { commandFailure } from './request.js'
import { templateOf } from '../live/workflow.js'
import { canonicalJson } from '../live/workflow-store.js'

export const LEGACY_MIGRATION_SCHEMA = 'kernel-migration.v1'
export const LEGACY_HANDOFF_SCHEMA = 'legacy-inflight-handoff.v1'
export const LEGACY_SNAPSHOT_DIR = 'legacy'
export const LEGACY_MANIFEST = 'legacy/manifest.json'
/** Kernel-owned working copy seeded from the immutable snapshot; only the compatibility runtime writes here. */
export const LEGACY_RUNTIME_DIR = 'legacy/runtime'

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const sha256 = value => createHash('sha256').update(value).digest('hex')
const digestOf = value => `sha256:${sha256(value)}`
const problem = (code, path, message, extra = {}) => ({ code, path, message, ...extra })

// Known Engine state material that is copied into the frozen snapshot. Anything else non-hidden is a blocker rather
// than silently dropped, so migration cannot lose a ledger this build does not know.
const SNAPSHOT_FILES = new Set([
  'live.json', 'live-state.json', 'goals.json', 'coordination.json', 'roles.json', 'worker-bots.json',
  'inbox.json', 'notify.json', 'operations.json', 'acceptance.json', 'signal-log.json',
  'shadow-samples.json', 'goal-access.json', 'backend-verify.json',
])
const CORRUPT_BACKUP = /\.corrupt-\d+\.json$/
const SNAPSHOT_DIRS = new Set(['workflow', 'evidence', 'artifacts', 'live-history', 'patches'])
const EXCLUDED_DIRS = new Map([
  ['worktrees', 'runtime-worktrees-not-copied'],
  ['bot-notes', 'private-notes-stay-original'],
  ['runs', 'ephemeral-run-reports-not-copied'],
  ['worker-results', 'ephemeral-run-results-not-copied'],
])
const IN_FLIGHT_TICKETS = new Set(['preparing', 'running', 'working', 'awaiting-answer'])
const OPEN_RESERVATIONS = new Set(['reserved', 'unknown'])
const INFLIGHT_BLOCKER_CODES = new Set([
  'legacy-ticket-inflight', 'legacy-reservation-open', 'legacy-wakeup-open', 'legacy-run-open',
])
const HANDOFF_OPTION_KEYS = new Set(['allowInflight', 'handoff'])

/** Stable JSON used for handoff snapshot/digest computation (also reused by operators verifying a manifest). */
export function legacyCanonicalJson(value) {
  return canonicalJson(value)
}

function handoffCountsOf(items) {
  const counts = { tickets: 0, reservations: 0, wakeups: 0, 'instance-runs': 0 }
  for (const item of items) {
    if (item.type === 'ticket') counts.tickets += 1
    else if (item.type === 'reservation') counts.reservations += 1
    else if (item.type === 'wakeup') counts.wakeups += 1
    else if (item.type === 'instance-run') counts['instance-runs'] += 1
  }
  return counts
}

function handoffDigestOf(handoff) {
  const items = (Array.isArray(handoff.items) ? handoff.items : [])
    .filter(isObject)
    .map(item => ({ type: item.type, id: item.id, sourcePath: item.sourcePath,
      originalState: item.originalState, snapshotDigest: item.snapshotDigest }))
    .sort((left, right) => `${left.type}:${left.id}`.localeCompare(`${right.type}:${right.id}`))
  return digestOf(canonicalJson({ schema: handoff.schema, sourceRoot: handoff.sourceRoot,
    snapshotDigest: handoff.snapshotDigest, items }))
}

function handoffItem(type, id, sourcePath, originalState, snapshot) {
  return { type, id, sourcePath, originalState: String(originalState ?? ''),
    snapshot, snapshotDigest: digestOf(canonicalJson(snapshot)) }
}

function buildLegacyHandoff({ sourceRoot, snapshotDigest, items }) {
  const normalized = [...items].sort((left, right) => `${left.type}:${left.id}`.localeCompare(`${right.type}:${right.id}`))
  const handoff = { schema: LEGACY_HANDOFF_SCHEMA, sourceRoot, snapshotDigest, items: normalized, digest: '' }
  handoff.digest = handoffDigestOf(handoff)
  return handoff
}

/**
 * Validate an explicit in-flight handoff manifest against the fresh preview of the source.
 * Rejects missing/extra/forged items, digest mismatches, changed sources and non-handoff blockers.
 */
export function assertLegacyHandoff(preview, handoff) {
  const mismatch = message => { throw commandFailure('KERNEL_MIGRATION_HANDOFF_MISMATCH', message, 409) }
  if (!isObject(handoff)) mismatch('接管清单必须是 JSON 对象')
  const allowedKeys = new Set(['schema', 'sourceRoot', 'snapshotDigest', 'items', 'digest'])
  for (const key of Object.keys(handoff)) if (!allowedKeys.has(key)) mismatch(`接管清单含未知字段：${key}`)
  if (handoff.schema !== LEGACY_HANDOFF_SCHEMA) mismatch('接管清单 schema 不受支持')
  if (typeof handoff.sourceRoot !== 'string' || typeof handoff.snapshotDigest !== 'string'
    || !Array.isArray(handoff.items) || typeof handoff.digest !== 'string') mismatch('接管清单缺少必要字段')
  if (handoff.sourceRoot !== preview.handoff.sourceRoot) mismatch('接管清单来源目录与当前预览不一致')
  if (handoff.snapshotDigest !== preview.snapshotDigest) {
    throw commandFailure('KERNEL_MIGRATION_SOURCE_CHANGED', '源快照在预览后发生变化：请重新预览并生成接管清单', 409)
  }
  const seen = new Set()
  for (const item of handoff.items) {
    if (isObject(item)) {
      const allowedItemKeys = new Set(['type', 'id', 'sourcePath', 'originalState', 'snapshot', 'snapshotDigest'])
      for (const key of Object.keys(item)) {
        if (!allowedItemKeys.has(key)) mismatch(`接管清单项含未知字段：${key}`)
      }
    }
    if (!isObject(item) || !['ticket', 'reservation', 'wakeup', 'instance-run'].includes(item.type)
      || typeof item.id !== 'string' || !item.id || typeof item.sourcePath !== 'string'
      || typeof item.originalState !== 'string' || !isObject(item.snapshot)
      || typeof item.snapshotDigest !== 'string') mismatch('接管清单项结构不完整')
    const key = `${item.type}:${item.id}`
    if (seen.has(key)) mismatch(`接管清单含重复项：${key}`)
    seen.add(key)
    if (item.snapshotDigest !== digestOf(canonicalJson(item.snapshot))) mismatch(`接管清单项快照摘要不一致：${key}`)
  }
  if (handoffDigestOf(handoff) !== handoff.digest) mismatch('接管清单摘要不一致')
  if (canonicalJson(handoff.items) !== canonicalJson(preview.handoff.items)) {
    mismatch('接管清单与本次预览的在飞项不一致（缺项、多项或内容不符）')
  }
  if (preview.handoff.digest !== handoff.digest) mismatch('接管清单摘要与预览不一致')
  const remaining = (Array.isArray(preview.blockers) ? preview.blockers : [])
    .filter(blocker => !INFLIGHT_BLOCKER_CODES.has(blocker.code))
  if (remaining.length) {
    throw Object.assign(commandFailure('KERNEL_MIGRATION_BLOCKED',
      `旧状态存在 ${remaining.length} 项非在飞阻塞，未迁移`, 409), { blockers: remaining })
  }
}

/** The frozen source and the independent target must never overlap: a snapshot inside its own source is not a copy. */
export function assertSeparateRoots(targetRoot, sourceRoot) {
  const target = resolve(targetRoot), source = resolve(sourceRoot)
  if (target === source || target.startsWith(source + sep) || source.startsWith(target + sep)) {
    throw commandFailure('KERNEL_MIGRATION_PATH_OVERLAP', '目标内核目录与旧状态目录不能相同或互相包含', 422)
  }
}

async function assertSourceRoot(source) {
  if (typeof source !== 'string' || !isAbsolute(source)) {
    throw commandFailure('KERNEL_SOURCE_INVALID', '旧状态目录须为绝对路径', 400)
  }
  const info = await lstat(source).catch(error => {
    if (error?.code === 'ENOENT') throw commandFailure('KERNEL_SOURCE_MISSING', '旧状态目录不存在', 404)
    throw error
  })
  const own = typeof process.getuid !== 'function' || info.uid === process.getuid()
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o022) || !own) {
    throw commandFailure('KERNEL_SOURCE_UNSAFE', `旧状态目录须由当前用户拥有且不可由其他用户写入：${source}`, 422)
  }
  return realpath(source)
}

async function hashSnapshotDir(root, relDir, entries, problems) {
  let children
  try { children = await readdir(join(root, relDir), { withFileTypes: true }) }
  catch (error) {
    problems.push(problem('legacy-file-unreadable', relDir, `无法读取目录 ${relDir}：${error?.message ?? error}`))
    return
  }
  children.sort((left, right) => left.name.localeCompare(right.name))
  for (const child of children) {
    const rel = `${relDir}/${child.name}`
    const info = await lstat(join(root, rel)).catch(() => undefined)
    if (!info) {
      problems.push(problem('legacy-file-unreadable', rel, `无法读取 ${rel}`))
      continue
    }
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) {
      problems.push(problem('legacy-entry-unsafe', rel, `旧状态含符号链接或特殊文件：${rel}`))
      continue
    }
    if (info.isDirectory()) {
      await hashSnapshotDir(root, rel, entries, problems)
      continue
    }
    let content
    try { content = await readFile(join(root, rel)) }
    catch (error) {
      problems.push(problem('legacy-file-unreadable', rel, `无法读取 ${rel}：${error?.message ?? error}`))
      continue
    }
    entries.push({ path: rel, bytes: content.length, sha256: digestOf(content) })
  }
}

async function inspectEntries(root) {
  const entries = []
  const excluded = []
  const problems = []
  let top
  try { top = await readdir(root, { withFileTypes: true }) }
  catch (error) { throw commandFailure('KERNEL_SOURCE_UNREADABLE', `旧状态目录不可读：${error?.message ?? error}`, 422) }
  for (const item of [...top].sort((left, right) => left.name.localeCompare(right.name))) {
    const name = item.name
    // Hidden files are editor/OS cruft or interrupted atomic-write temp files; they are not part of the snapshot.
    if (name.startsWith('.')) continue
    if (/\.token$/i.test(name)) {
      excluded.push({ path: name, reason: 'secret-not-copied' })
      continue
    }
    if (EXCLUDED_DIRS.has(name)) {
      excluded.push({ path: name, reason: EXCLUDED_DIRS.get(name) })
      continue
    }
    const info = await lstat(join(root, name)).catch(() => undefined)
    if (!info) {
      problems.push(problem('legacy-file-unreadable', name, `无法读取 ${name}`))
      continue
    }
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) {
      problems.push(problem('legacy-entry-unsafe', name, `旧状态含符号链接或特殊文件：${name}`))
      continue
    }
    if (SNAPSHOT_FILES.has(name) || CORRUPT_BACKUP.test(name)) {
      if (!info.isFile()) {
        problems.push(problem('legacy-entry-unsafe', name, `旧状态条目类型不符：${name}`))
        continue
      }
      let content
      try { content = await readFile(join(root, name)) }
      catch (error) {
        problems.push(problem('legacy-file-unreadable', name, `无法读取 ${name}：${error?.message ?? error}`))
        continue
      }
      entries.push({ path: name, bytes: content.length, sha256: digestOf(content) })
      continue
    }
    if (SNAPSHOT_DIRS.has(name)) {
      if (!info.isDirectory()) {
        problems.push(problem('legacy-entry-unsafe', name, `旧状态条目类型不符：${name}`))
        continue
      }
      await hashSnapshotDir(root, name, entries, problems)
      continue
    }
    problems.push(problem('legacy-unknown-entry', name, `未识别的旧目录条目：${name}；请先人工核对或移出后再迁移`))
  }
  entries.sort((left, right) => left.path.localeCompare(right.path))
  excluded.sort((left, right) => left.path.localeCompare(right.path))
  return { entries, excluded, problems }
}

function snapshotDigestOf(entries, excluded) {
  return `sha256:${sha256(canonicalJson({ entries, excluded }))}`
}

async function validateLegacyContent(root, entries, problems) {
  const parsedByPath = new Map()
  const inflight = []
  for (const entry of entries) {
    if (!entry.path.endsWith('.json') || CORRUPT_BACKUP.test(entry.path)) continue
    let text
    try { text = await readFile(join(root, entry.path), 'utf8') }
    catch (error) {
      problems.push(problem('legacy-file-unreadable', entry.path, `无法读取 ${entry.path}：${error?.message ?? error}`))
      continue
    }
    try { parsedByPath.set(entry.path, JSON.parse(text)) }
    catch { problems.push(problem('legacy-file-corrupt', entry.path, `JSON 不可解析：${entry.path}`)) }
  }
  const parsed = path => parsedByPath.get(path)
  const versions = {}
  const counts = {
    files: entries.length,
    bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    goals: 0, openGoals: 0, tickets: 0, inFlightTickets: 0,
    workflowLedgers: 0, workflowRecords: 0,
    collaborations: 0, activeCollaborations: 0,
    roles: 0, instances: 0, legacyBots: 0, operations: 0, reservations: 0,
    sourceWatermarks: { cursor: 0, channels: 0 },
  }
  let affected = { repos: [], chats: [] }
  let legacyBots = []
  const advisories = []

  const live = parsed('live.json')
  if (live !== undefined) {
    if (!isObject(live)) {
      problems.push(problem('legacy-schema-unsupported', 'live.json', 'live.json 顶层必须为对象'))
    } else {
      affected = {
        repos: Array.isArray(live.repos)
          ? live.repos.filter(isObject).map(repo => String(repo.id ?? repo.name ?? '')).filter(Boolean)
          : [],
        chats: Array.isArray(live.octo?.watchChatIds) ? live.octo.watchChatIds.map(String) : [],
      }
      if (live.enabled === true) {
        advisories.push({ code: 'legacy-source-enabled', path: 'live.json',
          message: '旧配置仍为 enabled=true：迁移不会停止旧控制者，请确认旧进程已退出且不再派发' })
      }
    }
  }

  const liveState = parsed('live-state.json')
  if (liveState !== undefined) {
    if (!isObject(liveState) || liveState.schemaVersion !== 1) {
      problems.push(problem('legacy-schema-unsupported', 'live-state.json', 'live-state.json schema 不受支持'))
    } else {
      versions.liveState = 1
      const tickets = isObject(liveState.tickets) ? Object.values(liveState.tickets) : []
      counts.tickets = tickets.length
      for (const ticket of tickets) {
        if (!isObject(ticket)) continue
        const status = String(ticket.status ?? '')
        if (!IN_FLIGHT_TICKETS.has(status)) continue
        counts.inFlightTickets += 1
        inflight.push(handoffItem('ticket', `ticket:${String(ticket.id ?? '')}`, 'live-state.json', status, ticket))
        problems.push(problem('legacy-ticket-inflight', 'live-state.json',
          `工单 ${ticket.id} 仍在 ${status}：先停止并确认退出`, { ticketId: String(ticket.id ?? ''), status }))
      }
      counts.sourceWatermarks = {
        cursor: Number.isSafeInteger(Number(liveState.cursor)) ? Number(liveState.cursor) : 0,
        channels: isObject(liveState.channelCursors) ? Object.keys(liveState.channelCursors).length : 0,
      }
    }
  }

  const goals = parsed('goals.json')
  if (goals !== undefined) {
    if (!isObject(goals) || goals.version !== 1 || !Array.isArray(goals.goals)) {
      problems.push(problem('legacy-schema-unsupported', 'goals.json', 'goals.json schema 不受支持'))
    } else {
      versions.goals = 1
      counts.goals = goals.goals.length
      for (const goal of goals.goals) {
        if (!isObject(goal)) continue
        if (goal.state !== 'done') counts.openGoals += 1
        const ref = goal.workflowRef
        if (!isObject(ref) || ref.template === undefined || ref.template === null) continue
        try { templateOf(String(ref.template), ref.templateVersion) }
        catch (error) {
          problems.push(problem('legacy-template-unknown', 'goals.json',
            `目标 ${goal.id} 的模板不可识别：${error instanceof Error ? error.message : String(error)}`,
            { goalId: String(goal.id ?? '') }))
        }
      }
    }
  }

  const coordination = parsed('coordination.json')
  if (coordination !== undefined) {
    if (!isObject(coordination) || coordination.schemaVersion !== 1
      || !Array.isArray(coordination.collaborations) || !Array.isArray(coordination.plans)) {
      problems.push(problem('legacy-schema-unsupported', 'coordination.json', 'coordination.json schema 不受支持'))
    } else {
      versions.coordination = 1
      counts.collaborations = coordination.collaborations.length
      for (const collab of coordination.collaborations) {
        if (!isObject(collab)) continue
        if (collab.status !== 'closed') counts.activeCollaborations += 1
        for (const reservation of Array.isArray(collab.budget?.reservations) ? collab.budget.reservations : []) {
          if (!isObject(reservation) || !OPEN_RESERVATIONS.has(reservation.state)) continue
          counts.reservations += 1
          inflight.push(handoffItem('reservation', `coordination:${String(collab.id ?? '')}:reservation:${String(reservation.id ?? '')}`,
            'coordination.json', reservation.state, reservation))
          problems.push(problem('legacy-reservation-open', 'coordination.json',
            `协同 ${collab.id} 的预留 ${reservation.id} 处于 ${reservation.state}：先核对结算`,
            { scope: `collaboration:${collab.id}`, reservationId: String(reservation.id ?? ''), state: reservation.state }))
        }
      }
      for (const wakeup of Array.isArray(coordination.wakeups) ? coordination.wakeups : []) {
        if (!isObject(wakeup) || wakeup.status !== 'running') continue
        inflight.push(handoffItem('wakeup', `coordination:${String(wakeup.collaborationId ?? '')}:wakeup:${String(wakeup.id ?? '')}`,
          'coordination.json', wakeup.status, wakeup))
        problems.push(problem('legacy-wakeup-open', 'coordination.json',
          `协同 ${wakeup.collaborationId} 的协调者唤醒 ${wakeup.id} 仍在运行：先确认退出`,
          { scope: `collaboration:${wakeup.collaborationId}`, wakeupId: String(wakeup.id ?? '') }))
      }
    }
  }

  const roles = parsed('roles.json')
  if (roles !== undefined) {
    if (!isObject(roles) || roles.schemaVersion !== 1 || !Array.isArray(roles.roles) || !Array.isArray(roles.instances)) {
      problems.push(problem('legacy-schema-unsupported', 'roles.json', 'roles.json schema 不受支持'))
    } else {
      versions.roles = 1
      counts.roles = roles.roles.length
      counts.instances = roles.instances.length
      for (const instance of roles.instances) {
        if (!isObject(instance)) continue
        for (const run of Array.isArray(instance.runs) ? instance.runs : []) {
          if (!isObject(run) || run.endedAt || run.outcome) continue
          inflight.push(handoffItem('instance-run', `roles:${String(instance.id ?? '')}:run:${String(run.id ?? '')}`,
            'roles.json', typeof run.status === 'string' && run.status ? run.status : 'running', run))
          problems.push(problem('legacy-run-open', 'roles.json', `实例 ${instance.id} 的 Run ${run.id} 尚未结束：先核对退出`,
            { instanceId: String(instance.id ?? ''), runId: String(run.id ?? '') }))
        }
      }
    }
  }

  const bots = parsed('worker-bots.json')
  if (bots !== undefined) {
    if (!isObject(bots)) {
      problems.push(problem('legacy-schema-unsupported', 'worker-bots.json', 'worker-bots.json 顶层必须为对象'))
    } else {
      const list = Array.isArray(bots.bots) ? bots.bots.filter(isObject) : []
      legacyBots = list.map(bot => ({ id: String(bot.id ?? ''), name: String(bot.name ?? bot.id ?? '') }))
        .filter(bot => bot.id)
      counts.legacyBots = list.length
    }
  }

  const operations = parsed('operations.json')
  if (operations !== undefined) {
    counts.operations = Array.isArray(operations)
      ? operations.length
      : isObject(operations) && Array.isArray(operations.operations) ? operations.operations.length : 0
  }

  const workflowDir = await readdir(join(root, 'workflow'), { withFileTypes: true }).catch(() => [])
  for (const item of [...workflowDir].sort((left, right) => left.name.localeCompare(right.name))) {
    if (!item.isDirectory()) {
      problems.push(problem('legacy-unknown-entry', `workflow/${item.name}`, `工作流目录含未识别条目：${item.name}`))
      continue
    }
    const goalId = item.name
    counts.workflowLedgers += 1
    const rel = `workflow/${goalId}/state.json`
    if (!parsedByPath.has(rel)) {
      if (!entries.some(entry => entry.path === rel)) {
        problems.push(problem('legacy-workflow-ledger-invalid', rel, `工作流台账缺少 state.json：${goalId}`))
      }
      continue
    }
    const state = parsed(rel)
    if (!isObject(state) || state.schemaVersion !== 1 || state.goalId !== goalId) {
      problems.push(problem('legacy-schema-unsupported', rel, `工作流台账 ${goalId} 的 schema 或目标 id 不受支持`))
      continue
    }
    versions.workflow = 1
    if (state.status === 'blocked') {
      problems.push(problem('legacy-workflow-ledger-blocked', rel, `工作流台账 ${goalId} 处于阻塞状态`))
    }
    const template = state.template
    if (isObject(template) && template.id) {
      try {
        const resolved = templateOf(String(template.id), template.version)
        if (template.digest && String(template.digest) !== resolved.digest) {
          problems.push(problem('legacy-template-mismatch', rel, `工作流台账 ${goalId} 的模板摘要与当前构建不一致`))
        }
      } catch (error) {
        problems.push(problem('legacy-template-unknown', rel,
          `工作流台账 ${goalId} 的模板不可识别：${error instanceof Error ? error.message : String(error)}`))
      }
    }
    const nodes = Array.isArray(state.nodes) ? state.nodes : []
    const nodeIds = new Set(nodes.filter(isObject).map(node => String(node.id ?? '')).filter(Boolean))
    for (const node of nodes) {
      if (!isObject(node)) continue
      for (const dependency of Array.isArray(node.dependsOn) ? node.dependsOn : []) {
        if (nodeIds.has(String(dependency))) continue
        problems.push(problem('legacy-workflow-dependency-missing', rel,
          `工作流台账 ${goalId} 节点 ${node.id} 依赖不存在的节点 ${dependency}`))
      }
    }
    for (const reservation of Array.isArray(state.budget?.reservations) ? state.budget.reservations : []) {
      if (!isObject(reservation) || !OPEN_RESERVATIONS.has(reservation.state)) continue
      counts.reservations += 1
      inflight.push(handoffItem('reservation', `workflow:${goalId}:reservation:${String(reservation.id ?? '')}`,
        rel, reservation.state, reservation))
      problems.push(problem('legacy-reservation-open', rel,
        `工作流台账 ${goalId} 的预留 ${reservation.id} 处于 ${reservation.state}：先核对结算`,
        { scope: `workflow:${goalId}`, reservationId: String(reservation.id ?? ''), state: reservation.state }))
    }
    counts.workflowRecords += entries.filter(entry =>
      entry.path.startsWith(`workflow/${goalId}/records/`) && entry.path.endsWith('.json')).length
  }

  return { versions, counts, affected, legacyBots, advisories, inflight }
}

/** Read-only inspection of a legacy Engine state directory. Never writes to the source. */
export async function previewLegacyState(source) {
  const root = await assertSourceRoot(source)
  const { entries, excluded, problems } = await inspectEntries(root)
  if (!entries.length && !problems.length) {
    throw commandFailure('KERNEL_SOURCE_EMPTY', '旧状态目录没有可核对的已知材料', 422)
  }
  const validated = await validateLegacyContent(root, entries, problems)
  const snapshotDigest = snapshotDigestOf(entries, excluded)
  return {
    schema: LEGACY_MIGRATION_SCHEMA,
    ok: problems.length === 0,
    source: root,
    snapshotDigest,
    versions: validated.versions,
    counts: validated.counts,
    affected: validated.affected,
    legacyBots: validated.legacyBots,
    advisories: validated.advisories,
    excluded,
    entries,
    blockers: problems,
    handoff: buildLegacyHandoff({ sourceRoot: root, snapshotDigest, items: validated.inflight }),
  }
}

async function writePrivateFile(path, content) {
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`
  const handle = await open(temp, 'wx', 0o600)
  try {
    await handle.writeFile(content)
    await handle.sync()
    await handle.close()
    await rename(temp, path)
  } catch (error) {
    await handle.close().catch(() => {})
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

async function copySnapshot(preview, targetRoot) {
  const legacyDir = join(targetRoot, LEGACY_SNAPSHOT_DIR)
  const stateDir = join(legacyDir, 'state')
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  for (const entry of preview.entries) {
    const content = await readFile(join(preview.source, ...entry.path.split('/')))
    if (content.length !== entry.bytes || digestOf(content) !== entry.sha256) {
      throw commandFailure('KERNEL_MIGRATION_SOURCE_CHANGED', `源快照在迁移期间发生变化：${entry.path}`, 409)
    }
    const target = join(stateDir, ...entry.path.split('/'))
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writePrivateFile(target, content)
  }
}

async function collectCopiedFiles(root, relDir, files, problems) {
  let children
  try { children = await readdir(join(root, ...relDir.split('/')), { withFileTypes: true }) }
  catch (error) {
    problems.push(`无法读取快照目录 ${relDir}：${error?.message ?? error}`)
    return
  }
  children.sort((left, right) => left.name.localeCompare(right.name))
  for (const child of children) {
    const rel = relDir ? `${relDir}/${child.name}` : child.name
    const info = await lstat(join(root, ...rel.split('/'))).catch(() => undefined)
    if (!info || info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) {
      problems.push(`快照含符号链接或无法读取的条目：${rel}`)
      continue
    }
    if (info.isDirectory()) {
      await collectCopiedFiles(root, rel, files, problems)
      continue
    }
    const content = await readFile(join(root, ...rel.split('/'))).catch(() => undefined)
    if (!content) {
      problems.push(`快照文件不可读：${rel}`)
      continue
    }
    files.push({ path: rel, bytes: content.length, sha256: digestOf(content) })
  }
}

async function verifySnapshot(root, manifest) {
  if (!isObject(manifest) || !Array.isArray(manifest.entries) || !Array.isArray(manifest.excluded)) {
    return { ok: false, problem: '迁移清单结构不可核对' }
  }
  if (snapshotDigestOf(manifest.entries, manifest.excluded) !== manifest.snapshotDigest) {
    return { ok: false, problem: '快照摘要与清单条目不一致' }
  }
  const files = []
  const problems = []
  await collectCopiedFiles(join(root, LEGACY_SNAPSHOT_DIR, 'state'), '', files, problems)
  if (problems.length) return { ok: false, problem: problems[0] }
  if (files.length !== manifest.entries.length) {
    return { ok: false, problem: `快照文件数不一致（期望 ${manifest.entries.length}，实际 ${files.length}）` }
  }
  const expected = new Map(manifest.entries.map(entry => [entry.path, entry]))
  for (const file of files) {
    const want = expected.get(file.path)
    if (!want) return { ok: false, problem: `快照包含清单外文件：${file.path}` }
    if (file.bytes !== want.bytes || file.sha256 !== want.sha256) {
      return { ok: false, problem: `快照文件与清单不一致：${file.path}` }
    }
    expected.delete(file.path)
  }
  if (expected.size) return { ok: false, problem: `快照缺少文件：${[...expected.keys()].sort()[0]}` }
  return { ok: true }
}

async function recordMigrationFailure(targetRoot, stage, error) {
  try {
    const info = await lstat(join(targetRoot, LEGACY_SNAPSHOT_DIR)).catch(() => undefined)
    if (!info || !info.isDirectory() || info.isSymbolicLink()) return
    const payload = {
      schema: LEGACY_MIGRATION_SCHEMA, stage,
      code: String(error?.code ?? 'KERNEL_MIGRATION_FAILED'),
      message: String(error?.message ?? error).slice(0, 500),
      ...(Array.isArray(error?.blockers) ? { blockers: error.blockers } : {}),
      at: new Date().toISOString(),
    }
    await writePrivateFile(join(targetRoot, LEGACY_SNAPSHOT_DIR, 'failure.json'), `${JSON.stringify(payload, null, 2)}\n`)
  } catch { /* best effort: the migration error stays primary */ }
}

/**
 * Copy the verified snapshot into `store.root` under `legacy/`, write the manifest and record one migration row.
 * The target must be a fresh/empty independent kernel: no runs, policy, events, receipts or prior migration rows.
 */
export async function migrateLegacyState({ store, source, options }) {
  if (!store || typeof store.transaction !== 'function') {
    throw commandFailure('KERNEL_OPTIONS_INVALID', '缺少已打开的内核存储', 422)
  }
  if (store.metadata().mode !== 'independent') {
    throw commandFailure('KERNEL_MODE_MISMATCH', '仅独立模式内核支持旧状态迁移', 422)
  }
  if (options !== undefined && options !== null) {
    if (!isObject(options)) throw commandFailure('KERNEL_OPTIONS_INVALID', '迁移选项必须是对象', 400)
    for (const key of Object.keys(options)) {
      if (!HANDOFF_OPTION_KEYS.has(key)) throw commandFailure('KERNEL_OPTIONS_INVALID', `未知迁移选项：${key}`, 400)
    }
    if (options.allowInflight !== undefined && typeof options.allowInflight !== 'boolean') {
      throw commandFailure('KERNEL_OPTIONS_INVALID', 'allowInflight 必须是布尔值', 400)
    }
    if (options.handoff !== undefined && options.allowInflight !== true) {
      throw commandFailure('KERNEL_OPTIONS_INVALID', '提交接管清单必须同时显式设置 allowInflight: true', 400)
    }
  }
  const allowInflight = options?.allowInflight === true
  const targetRoot = store.root
  const existing = store.transaction(q => q.all(
    'SELECT migration_id, source_root, snapshot_digest, state, migrated_at FROM kernel_migrations ORDER BY migrated_at'))
  const preview = await previewLegacyState(source)
  assertSeparateRoots(targetRoot, preview.source)
  if (existing.length) {
    const row = existing[0]
    let requestedHandoff
    if (allowInflight) {
      assertLegacyHandoff(preview, options?.handoff)
      requestedHandoff = options?.handoff
    }
    if (row.state === 'completed' && row.snapshot_digest === preview.snapshotDigest
      && row.source_root === preview.source) {
      const rowSummary = store.transaction(q => q.get(
        'SELECT summary_json FROM kernel_migrations WHERE migration_id = ?', row.migration_id))
      let summary = {}
      try {
        const parsed = JSON.parse(rowSummary?.summary_json ?? '{}')
        if (isObject(parsed)) summary = parsed
      } catch { summary = {} }
      const storedDigest = typeof summary.handoffDigest === 'string' ? summary.handoffDigest : undefined
      if (storedDigest !== requestedHandoff?.digest) {
        throw commandFailure('KERNEL_MIGRATION_CONFLICT',
          '同一快照的接管清单与已记录迁移不一致：不能静默改写接管身份', 409)
      }
      /** @type {any} */
      const verified = await verifyLegacyMigration({ store })
      return {
        ok: true, idempotent: true, migrationId: row.migration_id, snapshotDigest: row.snapshot_digest,
        sourceRoot: row.source_root, targetRoot, migratedAt: row.migrated_at,
        entryCount: verified.entryCount, totalBytes: verified.totalBytes, versions: verified.versions,
        counts: verified.counts, legacyBots: verified.legacyBots, excludedCount: verified.excludedCount,
        ...(requestedHandoff ? {
          handoffDigest: requestedHandoff.digest, handoffItemCount: requestedHandoff.items.length,
          handoffCounts: handoffCountsOf(requestedHandoff.items),
        } : {}),
      }
    }
    throw commandFailure('KERNEL_MIGRATION_CONFLICT', row.state === 'rolled_back'
      ? '目标目录的旧状态迁移已回滚：改用新的目标目录，不覆盖已回滚记录'
      : '目标目录已迁移过另一份快照：同目录不能静默改写迁移身份', 409)
  }
  let handoff
  if (allowInflight) {
    assertLegacyHandoff(preview, options?.handoff)
    handoff = options?.handoff
  } else if (preview.blockers.length) {
    throw Object.assign(commandFailure('KERNEL_MIGRATION_BLOCKED', `旧状态存在 ${preview.blockers.length} 项阻塞，未迁移`, 409),
      { blockers: preview.blockers })
  }
  const activity = store.transaction(q => ({
    runs: Number(q.get('SELECT COUNT(*) AS n FROM kernel_runs').n),
    policy: Number(q.get('SELECT COUNT(*) AS n FROM kernel_policy').n),
    events: Number(q.get('SELECT COUNT(*) AS n FROM events').n),
    receipts: Number(q.get('SELECT COUNT(*) AS n FROM receipts').n),
    legacyRoles: Number(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_roles').n),
    legacyActions: Number(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_actions').n),
    legacyRoleDefs: Number(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_role_defs').n),
    legacyInstances: Number(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_instances').n),
  }))
  if (activity.runs || activity.policy || activity.events || activity.receipts
    || activity.legacyRoles || activity.legacyActions || activity.legacyRoleDefs || activity.legacyInstances) {
    throw commandFailure('KERNEL_MIGRATION_TARGET_BUSY', '目标内核已有运行、受信配置、兼容事实或回执：请使用新的空闲内核目录迁移', 409)
  }
  if (await lstat(join(targetRoot, LEGACY_SNAPSHOT_DIR)).catch(() => undefined)) {
    throw commandFailure('KERNEL_MIGRATION_TARGET_BUSY', '目标目录已有残留的迁移快照：保留现场，改用新的内核目录', 409)
  }
  let stage = 'copy'
  try {
    await copySnapshot(preview, targetRoot)
    stage = 'manifest'
    const manifest = {
      schema: LEGACY_MIGRATION_SCHEMA,
      createdAt: new Date().toISOString(),
      sourceRoot: preview.source,
      snapshotDigest: preview.snapshotDigest,
      entries: preview.entries,
      excluded: preview.excluded,
      versions: preview.versions,
      counts: preview.counts,
      legacyBots: preview.legacyBots,
      ...(handoff ? { handoff } : {}),
    }
    const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`
    await writePrivateFile(join(targetRoot, ...LEGACY_MANIFEST.split('/')), manifestJson)
    stage = 'verify'
    const verified = await verifySnapshot(targetRoot, manifest)
    if (!verified.ok) throw commandFailure('KERNEL_MIGRATION_CORRUPT', `迁移后快照校验失败：${verified.problem}`, 503)
    stage = 'record'
    const migrationId = `mig-${preview.snapshotDigest.slice('sha256:'.length, 'sha256:'.length + 16)}`
    const migratedAt = new Date().toISOString()
    const totalBytes = preview.entries.reduce((sum, entry) => sum + entry.bytes, 0)
    const summary = {
      versions: preview.versions, counts: preview.counts, legacyBots: preview.legacyBots,
      excludedCount: preview.excluded.length,
      ...(handoff ? { handoffDigest: handoff.digest, handoffItemCount: handoff.items.length,
        handoffCounts: handoffCountsOf(handoff.items) } : {}),
    }
    const ownerEpoch = store.metadata().ownerEpoch
    store.transaction(q => {
      q.run(`INSERT INTO kernel_migrations (migration_id, source_root, snapshot_digest, manifest_sha256, entry_count,
        total_bytes, summary_json, state, owner_epoch, migrated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?)`,
      migrationId, preview.source, preview.snapshotDigest, digestOf(manifestJson), preview.entries.length,
      totalBytes, JSON.stringify(summary), ownerEpoch, migratedAt)
    })
    return {
      ok: true, idempotent: false, migrationId, snapshotDigest: preview.snapshotDigest,
      sourceRoot: preview.source, targetRoot, migratedAt, entryCount: preview.entries.length, totalBytes,
      versions: preview.versions, counts: preview.counts, legacyBots: preview.legacyBots,
      excluded: preview.excluded,
      ...(handoff ? { handoffDigest: handoff.digest, handoffItemCount: handoff.items.length,
        handoffCounts: handoffCountsOf(handoff.items) } : {}),
    }
  } catch (error) {
    await recordMigrationFailure(targetRoot, stage, error)
    throw error
  }
}

/** Recompute manifest and copied-file digests; any mismatch is a hard corruption error. */
export async function verifyLegacyMigration({ store }) {
  if (!store || typeof store.transaction !== 'function') {
    throw commandFailure('KERNEL_OPTIONS_INVALID', '缺少已打开的内核存储', 422)
  }
  const row = store.transaction(q => q.get('SELECT * FROM kernel_migrations ORDER BY migrated_at LIMIT 1'))
  if (!row) return { ok: false, present: false, problem: '没有旧状态迁移记录' }
  const manifestText = await readFile(join(store.root, ...LEGACY_MANIFEST.split('/')), 'utf8').catch(() => undefined)
  if (manifestText === undefined) throw commandFailure('KERNEL_MIGRATION_CORRUPT', '迁移清单缺失或不可读', 503)
  if (digestOf(manifestText) !== row.manifest_sha256) {
    throw commandFailure('KERNEL_MIGRATION_CORRUPT', '迁移清单摘要与记录不一致', 503)
  }
  let manifest
  try { manifest = JSON.parse(manifestText) }
  catch { throw commandFailure('KERNEL_MIGRATION_CORRUPT', '迁移清单不是有效 JSON', 503) }
  if (!isObject(manifest) || manifest.schema !== LEGACY_MIGRATION_SCHEMA
    || manifest.snapshotDigest !== row.snapshot_digest || manifest.sourceRoot !== row.source_root) {
    throw commandFailure('KERNEL_MIGRATION_CORRUPT', '迁移清单身份与记录不一致', 503)
  }
  const snapshot = await verifySnapshot(store.root, manifest)
  if (!snapshot.ok) throw commandFailure('KERNEL_MIGRATION_CORRUPT', `迁移快照校验失败：${snapshot.problem}`, 503)
  const entries = manifest.entries
  let summary = {}
  try {
    const parsed = JSON.parse(row.summary_json)
    if (isObject(parsed)) summary = parsed
  } catch { summary = {} }
  const snapshotStateRoot = join(store.root, LEGACY_SNAPSHOT_DIR, 'state')
  const rebuilt = await validateLegacyContent(snapshotStateRoot, entries, [])
  const expectedHandoff = buildLegacyHandoff({ sourceRoot: manifest.sourceRoot,
    snapshotDigest: manifest.snapshotDigest, items: rebuilt.inflight })
  const expectedCounts = handoffCountsOf(expectedHandoff.items)
  const summaryDigest = typeof summary.handoffDigest === 'string' ? summary.handoffDigest : undefined
  if (summaryDigest !== undefined || summary.handoffItemCount !== undefined || summary.handoffCounts !== undefined) {
    if (summaryDigest !== expectedHandoff.digest
      || Number(summary.handoffItemCount) !== expectedHandoff.items.length
      || canonicalJson(summary.handoffCounts ?? null) !== canonicalJson(expectedCounts)) {
      throw commandFailure('KERNEL_MIGRATION_CORRUPT', '迁移记录中的接管清单摘要与快照不一致', 503)
    }
  }
  if (manifest.handoff !== undefined) {
    if (!isObject(manifest.handoff) || canonicalJson(manifest.handoff) !== canonicalJson(expectedHandoff)) {
      throw commandFailure('KERNEL_MIGRATION_CORRUPT', '迁移清单中的接管清单被篡改或与快照不一致', 503)
    }
    if (summaryDigest !== expectedHandoff.digest) {
      throw commandFailure('KERNEL_MIGRATION_CORRUPT', '迁移记录缺少或改写了接管清单摘要', 503)
    }
  } else if (summaryDigest !== undefined || expectedHandoff.items.length > 0) {
    throw commandFailure('KERNEL_MIGRATION_CORRUPT', '迁移清单缺少接管清单记录', 503)
  }
  const totalBytes = entries.reduce((sum, entry) => sum + Number(entry.bytes ?? 0), 0)
  return {
    ok: true, present: true, migrationId: row.migration_id, snapshotDigest: row.snapshot_digest,
    state: row.state, sourceRoot: row.source_root, migratedAt: row.migrated_at,
    ...(row.rolled_back_at ? { rolledBackAt: row.rolled_back_at } : {}),
    ...(row.rollback_reason ? { rollbackReason: row.rollback_reason } : {}),
    entryCount: entries.length, totalBytes,
    ...(isObject(manifest.versions) ? { versions: manifest.versions } : {}),
    ...(isObject(manifest.counts) ? { counts: manifest.counts } : {}),
    ...(Array.isArray(manifest.legacyBots) ? { legacyBots: manifest.legacyBots } : {}),
    ...(Array.isArray(manifest.excluded) ? { excludedCount: manifest.excluded.length } : {}),
    ...(manifest.handoff !== undefined ? { handoffDigest: expectedHandoff.digest,
      handoffItemCount: expectedHandoff.items.length, handoffCounts: expectedCounts } : {}),
    verifiedAt: new Date().toISOString(),
  }
}

/** Compact migration row for `status()`; undefined fields are omitted. */
export function migrationSummary(store) {
  const row = store.transaction(q => q.get(`SELECT migration_id, source_root, snapshot_digest, manifest_sha256,
    entry_count, total_bytes, summary_json, state, owner_epoch, migrated_at, rolled_back_at, rollback_reason
    FROM kernel_migrations ORDER BY migrated_at LIMIT 1`))
  if (!row) return null
  let summary = {}
  try {
    const parsed = JSON.parse(row.summary_json)
    if (isObject(parsed)) summary = parsed
  } catch { summary = {} }
  return {
    migrationId: row.migration_id, sourceRoot: row.source_root, snapshotDigest: row.snapshot_digest,
    manifestSha256: row.manifest_sha256, entryCount: row.entry_count, totalBytes: row.total_bytes,
    state: row.state, ownerEpoch: row.owner_epoch, migratedAt: row.migrated_at,
    rolledBackAt: row.rolled_back_at ?? null, rollbackReason: row.rollback_reason ?? null, ...summary,
  }
}

/**
 * Roll back a migration only while the independent directory has no post-migration facts. The snapshot stays on disk
 * for inspection and the source directory is never touched, so rollback means returning to the old controller on the
 * untouched source, not restoring old bytes over new facts.
 */
export function rollbackLegacyMigration({ store, reason }) {
  if (!store || typeof store.transaction !== 'function') {
    throw commandFailure('KERNEL_OPTIONS_INVALID', '缺少已打开的内核存储', 422)
  }
  const text = typeof reason === 'string' ? reason.trim() : ''
  if (!text) throw commandFailure('KERNEL_ROLLBACK_REASON_REQUIRED', '回滚要写明原因', 400)
  if (text.length > 500) throw commandFailure('KERNEL_ROLLBACK_REASON_TOO_LONG', '回滚原因过长（最多 500 个字符）', 400)
  return store.transaction(q => {
    const row = q.get('SELECT migration_id, state, rolled_back_at, summary_json FROM kernel_migrations ORDER BY migrated_at LIMIT 1')
    if (!row) throw commandFailure('KERNEL_MIGRATION_MISSING', '没有旧状态迁移记录，无可回滚', 404)
    if (row.state === 'rolled_back') {
      return { ok: true, already: true, migrationId: row.migration_id, state: 'rolled_back', rolledBackAt: row.rolled_back_at }
    }
    let summary = {}
    try {
      const parsed = JSON.parse(row.summary_json)
      if (isObject(parsed)) summary = parsed
    } catch { summary = {} }
    if (Number(summary.handoffItemCount) > 0) {
      throw commandFailure('KERNEL_ROLLBACK_BLOCKED',
        '迁移存在在飞接管事实（接管清单已冻结为未知占用）：不能回滚，保留快照与运行副本待人工核对', 409)
    }
    const activity = {
      runs: Number(q.get('SELECT COUNT(*) AS n FROM kernel_runs').n),
      policy: Number(q.get('SELECT COUNT(*) AS n FROM kernel_policy').n),
      events: Number(q.get('SELECT COUNT(*) AS n FROM events').n),
      receipts: Number(q.get('SELECT COUNT(*) AS n FROM receipts').n),
      legacyRoles: Number(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_roles').n),
      legacyActions: Number(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_actions').n),
      legacyRoleDefs: Number(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_role_defs').n),
      legacyInstances: Number(q.get('SELECT COUNT(*) AS n FROM kernel_legacy_instances').n),
    }
    if (activity.runs || activity.policy || activity.events || activity.receipts
      || activity.legacyRoles || activity.legacyActions || activity.legacyRoleDefs || activity.legacyInstances
      || existsSync(join(store.root, ...LEGACY_RUNTIME_DIR.split('/')))) {
      throw commandFailure('KERNEL_ROLLBACK_BLOCKED',
        '迁移后已产生新的配置、运行、兼容事实或回执：不能回滚，保留独立目录只读待处置', 409)
    }
    const at = new Date().toISOString()
    q.run(`UPDATE kernel_migrations SET state = 'rolled_back', rolled_back_at = ?, rollback_reason = ?
      WHERE migration_id = ? AND state = 'completed'`, at, text, row.migration_id)
    return { ok: true, already: false, migrationId: row.migration_id, state: 'rolled_back',
      rolledBackAt: at, rollbackReason: text }
  })
}
