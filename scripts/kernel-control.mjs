import { isAbsolute } from 'node:path'
import { lstatSync, readFileSync } from 'node:fs'
import { openKernelStore } from '../lib/orchestration/store.js'
import { KernelControl } from '../lib/orchestration/service.js'
import { parseCommandJSON } from '../lib/orchestration/request.js'
import { previewLegacyState, assertSeparateRoots } from '../lib/orchestration/legacy.js'

const [root, action, requestId, task] = process.argv.slice(2)
const arity = new Map([
  ['init', 2], ['status', 2], ['show', 3], ['run', 4], ['resume', 3], ['configure', 3], ['artifact', 3],
  ['preview-legacy', 3], ['migrate-legacy', 3], ['verify-migration', 2], ['rollback-migration', 3],
  ['legacy-state', 2], ['map-legacy-roles', 2], ['legacy-roles', 2], ['legacy-actions', 2],
  ['legacy-ticket', 4], ['reconcile-legacy', 2], ['advance-legacy', 2], ['legacy-settle', 4],
])
const controller = new AbortController()
const stop = () => controller.abort()

function readJsonInput(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('输入文件须为绝对路径')
  const info = lstatSync(path)
  const own = typeof process.getuid !== 'function' || info.uid === process.getuid()
  if (!info.isFile() || info.isSymbolicLink() || !own || (info.mode & 0o022)) {
    throw new Error('输入文件须为当前用户拥有且不可被他人写入的普通文件')
  }
  if (info.size > 64 * 1024) throw new Error('输入文件超过 64 KiB')
  return parseCommandJSON(readFileSync(path, 'utf8')).value
}

let store
try {
  if (!root || !isAbsolute(root) || arity.get(action) !== process.argv.length - 2) {
    throw new Error('kernel-control.mjs /absolute/state-dir init|status|show ID|resume ID|run ID check-panel|codex-version|codex-probe|configure /absolute/policy.json|artifact ID|preview-legacy /absolute/source|migrate-legacy /absolute/source|verify-migration|rollback-migration REASON|legacy-state|map-legacy-roles|legacy-roles|legacy-actions|legacy-ticket ACTION_ID /absolute/input.json|reconcile-legacy|advance-legacy|legacy-settle TICKET_ID /absolute/outcome.json')
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  if (action === 'preview-legacy') {
    const preview = await previewLegacyState(requestId)
    console.log(JSON.stringify(preview))
    if (!preview.ok) process.exitCode = 2
  } else if (action === 'migrate-legacy') {
    // A blocked preview must not create the target kernel directory: check the read-only source before initializing.
    const preview = await previewLegacyState(requestId)
    if (!preview.ok) {
      console.log(JSON.stringify(preview))
      process.exitCode = 2
    } else {
      assertSeparateRoots(root, preview.source)
      store = await openKernelStore({ root, mode: 'independent', initialize: true })
      const control = new KernelControl(store)
      console.log(JSON.stringify(await control.migrateLegacy(requestId)))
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
      : action === 'legacy-roles' ? control.legacyRoles()
      : action === 'legacy-actions' ? control.legacyActions()
      : action === 'legacy-ticket' ? await control.legacyTicket(requestId, readJsonInput(task))
      : action === 'reconcile-legacy' ? await control.reconcileLegacy()
      : action === 'advance-legacy' ? await control.advanceLegacy()
      : action === 'legacy-settle' ? await control.settleLegacyTicket(requestId, readJsonInput(task))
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
