import { isAbsolute } from 'node:path'
import { openKernelStore } from '../lib/orchestration/store.js'
import { KernelControl } from '../lib/orchestration/service.js'

const [root, action, requestId, task] = process.argv.slice(2)
const arity = new Map([['init', 2], ['status', 2], ['show', 3], ['run', 4], ['resume', 3]])
const controller = new AbortController()
const stop = () => controller.abort()
let store
try {
  if (!root || !isAbsolute(root) || arity.get(action) !== process.argv.length - 2) {
    throw new Error('kernel-control.mjs /absolute/state-dir init|status|show ID|resume ID|run ID check-panel|codex-version|codex-probe')
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  store = await openKernelStore({ root, mode: 'independent', initialize: action === 'init' })
  const control = new KernelControl(store)
  const options = { signal: controller.signal, onStarted: () => console.error('MODEL_STARTED') }
  const result = action === 'run' ? await control.run(requestId, task, options)
    : action === 'resume' ? await control.resume(requestId, options)
    : action === 'show' ? control.show(requestId) : store.metadata()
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
