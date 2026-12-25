import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { canonicalJson } from './workflow-store.js'
import { writeFileDurable, renameDurable, syncDirectory } from './durable.js'

const sha = value => createHash('sha256').update(canonicalJson(value)).digest('hex')
const goalIdPattern = /^[A-Za-z0-9_-]{1,128}$/
const repoIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/

function directory(root, goalId) {
  if (!goalIdPattern.test(goalId)) throw Error('无效目标编号')
  return join(root, 'workflow', goalId, 'authorizations')
}

function validateScope(scope) {
  if (!scope || typeof scope !== 'object' || !goalIdPattern.test(scope.goalId)
    || !repoIdPattern.test(scope.repoId) || !goalIdPattern.test(scope.leaseNonce)
    || !scope.target || !scope.tree || !Number.isSafeInteger(scope.revision)
    || !scope.environment || !scope.service || !Array.isArray(scope.acIds) || !scope.acIds.length
    || !Array.isArray(scope.leaseKeys) || !scope.leaseKeys.length
    || !scope.permissions?.enabled || scope.permissions.environment !== scope.environment
    || scope.acIds.some(id => !scope.permissions.acIds?.includes(id))) throw Error('授权范围不完整')
  return structuredClone(scope)
}

export function previewUatAuthorization(scope) {
  return { binding: sha(validateScope(scope)), goalId: scope.goalId, repoId: scope.repoId,
    target: scope.target, revision: scope.revision, environment: scope.environment,
    acIds: [...scope.acIds], leaseKeys: [...scope.leaseKeys] }
}

async function privateRecord(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid?.() || stat.size > 32768)
      throw Error('授权记录权限无效')
    return JSON.parse(await handle.readFile('utf8'))
  } finally { await handle.close() }
}

/** Host-only issue after the resource lease has been acquired. The caller never hands this id to an Agent. */
export async function issueUatAuthorization(root, scope, { now = Date.now(), ttlMs = 15 * 60_000 } = {}) {
  const checked = validateScope(scope)
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(ttlMs) || ttlMs < 1
    || ttlMs > 15 * 60_000 || !Number.isSafeInteger(now + ttlMs))
    throw Error('授权期限无效')
  const dir = directory(root, checked.goalId)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const id = randomUUID()
  const record = { id, binding: sha(checked), scope: checked, issuedAt: now, expires: now + ttlMs }
  await writeFileDurable(join(dir, id + '.json'), JSON.stringify(record), { mode: 0o600, flag: 'wx' })
  await syncDirectory(dir)
  return { id, binding: record.binding, expires: record.expires }
}

/** Rename consumes the grant before validation, so an interrupted attempt cannot replay it. */
export async function consumeUatAuthorization(root, goalId, id, scope, { now = Date.now() } = {}) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('无效授权编号')
  const dir = directory(root, goalId)
  const consumed = join(dir, id + '.consumed.json')
  await renameDurable(join(dir, id + '.json'), consumed)
  const record = await privateRecord(consumed)
  if (record.id !== id || record.scope?.goalId !== goalId || record.binding !== sha(validateScope(scope))
    || now < record.issuedAt || now >= record.expires) throw Error('授权已过期或与候选、租约及操作范围不符')
  return { id, binding: record.binding, expires: record.expires }
}

export async function revokeUatAuthorization(root, goalId, id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('无效授权编号')
  const dir = directory(root, goalId)
  for (const suffix of ['.json', '.consumed.json']) {
    try { await unlink(join(dir, id + suffix)) } catch (error) { if (error?.code !== 'ENOENT') throw error }
  }
  await syncDirectory(dir)
}


/** Recheck the consumed capability before each forward mutation. Compensation
 * is independently confined to the ledger's exact operation key and ETag. */
export async function assertConsumedAuthorization(root,scope,id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('无效授权编号')
  const grant = await privateRecord(join(directory(root,scope.goalId),id+'.consumed.json'))
  if(grant.id!==id || grant.binding!==sha(validateScope(scope)) || grant.binding!==sha(grant.scope)
    || !Number.isSafeInteger(grant.expires) || Date.now()>=grant.expires || Date.now()<grant.issuedAt)
    throw Error('授权失效或操作范围变化')
}
