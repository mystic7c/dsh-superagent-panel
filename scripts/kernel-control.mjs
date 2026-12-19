import { isAbsolute } from 'node:path'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { openKernelStore } from '../lib/orchestration/store.js'
import { KernelControl } from '../lib/orchestration/service.js'
import { parseCommandJSON } from '../lib/orchestration/request.js'
import { previewLegacyState, assertSeparateRoots, assertLegacyHandoff } from '../lib/orchestration/legacy.js'

const argv = process.argv.slice(2)
const [root, action, requestId, task] = argv
const arity = new Map([
  ['init', 2], ['status', 2], ['show', 3], ['run', 4], ['resume', 3], ['configure', 3], ['artifact', 3],
  ['preview-legacy', 3], ['migrate-legacy', 3], ['verify-migration', 2], ['rollback-migration', 3],
  ['legacy-state', 2], ['map-legacy-roles', 2], ['merge-legacy-roles', 2], ['legacy-roles', 2], ['legacy-actions', 2],
  ['legacy-ticket', 4], ['reconcile-legacy', 2], ['reconcile-handoff', 3], ['advance-legacy', 2], ['legacy-settle', 4],
  ['access-show', 2], ['access-set', 3],
])
const controller = new AbortController()
const stop = () => controller.abort()
const MAX_INPUT_BYTES = 64 * 1024

function readJsonInput(path, failureCode) {
  const fail = message => Object.assign(new Error(message), { code: failureCode ?? 'KERNEL_CONTROL_ERROR' })
  if (typeof path !== 'string' || !isAbsolute(path)) throw fail('输入文件须为绝对路径')
  let fd
  // Open non-blocking first so a FIFO cannot hang the CLI; only a regular file may be read.
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)) }
  catch (error) {
    throw fail(error?.code === 'ELOOP' ? '输入文件不能是符号链接' : '输入文件须为当前用户拥有且不可被他人写入的普通文件')
  }
  let raw
  try {
    const info = fstatSync(fd)
    const own = typeof process.getuid !== 'function' || info.uid === process.getuid()
    if (!info.isFile() || !own || (info.mode & 0o022)) {
      throw fail('输入文件须为当前用户拥有且不可被他人写入的普通文件')
    }
    if (info.size > MAX_INPUT_BYTES) throw fail('输入文件超过 64 KiB')
    // Read at most the limit plus one byte into a fixed buffer: a file growing after fstat is still bounded.
    const buffer = Buffer.allocUnsafe(MAX_INPUT_BYTES + 1)
    let total = 0
    while (total < buffer.length) {
      let count
      try { count = readSync(fd, buffer, total, buffer.length - total, null) }
      catch (error) {
        if (error?.code === 'EINTR') continue
        throw fail('输入文件无法读取')
      }
      if (count === 0) break
      total += count
    }
    if (total > MAX_INPUT_BYTES) throw fail('输入文件超过 64 KiB')
    raw = buffer.subarray(0, total)
  } finally { closeSync(fd) }
  try { return parseCommandJSON(raw).value }
  catch (error) {
    if (failureCode) throw fail(error instanceof Error ? error.message : '输入文件不是有效 JSON')
    throw error
  }
}

let store
try {
  const migrateInflight = action === 'migrate-legacy' && argv.length === 5 && argv[3] === '--allow-inflight'
  if (action === 'migrate-legacy' && argv.length > 3 && !migrateInflight) {
    throw Object.assign(new Error('migrate-legacy 仅支持可选参数 --allow-inflight /absolute/handoff.json'), { code: 'KERNEL_OPTIONS_INVALID' })
  }
  if (!root || !isAbsolute(root) || (arity.get(action) !== argv.length && !migrateInflight)) {
    throw new Error('kernel-control.mjs /absolute/state-dir init|status|show ID|resume ID|run ID check-panel|codex-version|codex-probe|configure /absolute/policy.json|artifact ID|preview-legacy /absolute/source|migrate-legacy /absolute/source [--allow-inflight /absolute/handoff.json]|verify-migration|rollback-migration REASON|legacy-state|map-legacy-roles|merge-legacy-roles|legacy-roles|legacy-actions|legacy-ticket ACTION_ID /absolute/input.json|reconcile-legacy|reconcile-handoff /absolute/input.json|advance-legacy|legacy-settle TICKET_ID /absolute/outcome.json|access-show|access-set /absolute/policy.json')
  }
  const accessInput = action === 'access-set' ? readJsonInput(requestId, 'KERNEL_ACCESS_INPUT_INVALID') : undefined
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  if (action === 'preview-legacy') {
    const preview = await previewLegacyState(requestId)
    console.log(JSON.stringify(preview))
    if (!preview.ok) process.exitCode = 2
  } else if (action === 'migrate-legacy') {
    // A blocked preview must not create the target kernel directory: check the read-only source before initializing.
    const options = migrateInflight
      ? { allowInflight: true, handoff: readJsonInput(argv[4], 'KERNEL_MIGRATION_HANDOFF_MISMATCH') }
      : undefined
    const preview = await previewLegacyState(requestId)
    let proceed = preview.ok
    if (options) {
      assertLegacyHandoff(preview, options.handoff)
      proceed = true
    }
    if (!proceed) {
      console.log(JSON.stringify(preview))
      process.exitCode = 2
    } else {
      assertSeparateRoots(root, preview.source)
      store = await openKernelStore({ root, mode: 'independent', initialize: true })
      const control = new KernelControl(store)
      console.log(JSON.stringify(await control.migrateLegacy(requestId, options)))
    }
  } else {
    store = await openKernelStore({ root, mode: 'independent', initialize: action === 'init' })
    const control = new KernelControl(store)
    const options = { signal: controller.signal, onStarted: () => console.error('MODEL_STARTED') }
    const result = action === 'run' ? await control.run(requestId, task, options)
      : action === 'resume' ? await control.resume(requestId, options)
      : action === 'show' ? control.show(requestId)
      : action === 'configure' ? control.configure(readJsonInput(requestId))
      : action === 'artifact' ? await control.artifact(requestId)
      : action === 'verify-migration' ? await control.verifyMigration()
      : action === 'rollback-migration' ? control.rollbackMigration(requestId)
      : action === 'legacy-state' ? await control.legacyState()
      : action === 'map-legacy-roles' ? await control.mapLegacyRoles()
      : action === 'merge-legacy-roles' ? await control.mergeLegacyRoles()
      : action === 'legacy-roles' ? control.legacyRoles()
      : action === 'legacy-actions' ? control.legacyActions()
      : action === 'legacy-ticket' ? await control.legacyTicket(requestId, readJsonInput(task))
      : action === 'reconcile-legacy' ? await control.reconcileLegacy()
      : action === 'reconcile-handoff' ? await control.reconcileHandoff(readJsonInput(requestId))
      : action === 'advance-legacy' ? await control.advanceLegacy()
      : action === 'legacy-settle' ? await control.settleLegacyTicket(requestId, readJsonInput(task))
      : action === 'access-show' ? await control.accessShow()
      : action === 'access-set' ? await control.accessSet(accessInput)
      : control.status()
    console.log(JSON.stringify(result))
    if (typeof result?.ok === 'boolean') {
      if (!result.ok) process.exitCode = 2
    } else if (result.state && result.state !== 'succeeded') process.exitCode = 2
  }
} catch (error) {
  console.error(JSON.stringify({ error: error.code ?? 'KERNEL_CONTROL_ERROR', message: error.message,
    ...(Array.isArray(error.blockers) ? { blockers: error.blockers } : {}) }))
  process.exitCode = 1
} finally {
  store?.close()
  process.off('SIGINT', stop)
  process.off('SIGTERM', stop)
}
