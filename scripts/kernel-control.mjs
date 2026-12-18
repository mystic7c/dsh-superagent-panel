import { isAbsolute } from 'node:path'
import { lstatSync, readFileSync } from 'node:fs'
import { openKernelStore } from '../lib/orchestration/store.js'
import { KernelControl } from '../lib/orchestration/service.js'
import { parseCommandJSON } from '../lib/orchestration/request.js'

const [root, action, requestId, task] = process.argv.slice(2)
const arity = new Map([
  ['init', 2], ['status', 2], ['show', 3], ['run', 4], ['resume', 3], ['configure', 3], ['artifact', 3],
])
const controller = new AbortController()
const stop = () => controller.abort()

function readPolicyFile(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('受信配置须为绝对路径')
  const info = lstatSync(path)
  const own = typeof process.getuid !== 'function' || info.uid === process.getuid()
  if (!info.isFile() || info.isSymbolicLink() || !own || (info.mode & 0o022)) {
    throw new Error('受信配置须为当前用户拥有且不可被他人写入的普通文件')
  }
  if (info.size > 64 * 1024) throw new Error('受信配置超过 64 KiB')
  return parseCommandJSON(readFileSync(path, 'utf8')).value
}

let store
try {
  if (!root || !isAbsolute(root) || arity.get(action) !== process.argv.length - 2) {
    throw new Error('kernel-control.mjs /absolute/state-dir init|status|show ID|resume ID|run ID check-panel|codex-version|codex-probe|configure /absolute/policy.json|artifact ID')
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  store = await openKernelStore({ root, mode: 'independent', initialize: action === 'init' })
  const control = new KernelControl(store)
  const options = { signal: controller.signal, onStarted: () => console.error('MODEL_STARTED') }
  const result = action === 'run' ? await control.run(requestId, task, options)
    : action === 'resume' ? await control.resume(requestId, options)
    : action === 'show' ? control.show(requestId)
    : action === 'configure' ? control.configure(readPolicyFile(requestId))
    : action === 'artifact' ? await control.artifact(requestId)
    : control.status()
  console.log(JSON.stringify(result))
  if (result.state && result.state !== 'succeeded') process.exitCode = 2
} catch (error) {
  console.error(JSON.stringify({ error: error.code ?? 'KERNEL_CONTROL_ERROR', message: error.message }))
  process.exitCode = 1
} finally {
  store?.close()
  process.off('SIGINT', stop)
  process.off('SIGTERM', stop)
}
