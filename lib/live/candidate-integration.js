/**
 * 多子候选整合域（UC-CANDIDATE-INTEGRATION / AC-CANDIDATE-INTEGRATION-01/02）。
 *
 * 在既有单候选冻结之上，把 2 个及以上、都从同一个明确批准基线各自独立复验通过的原子子候选，
 * 按 (id, commit) 规范顺序确定性地应用到一处隔离的 detached worktree，再冻结为一个独立整合候选。
 * 整合候选强制 `kind: 'integration'`、独立 id 命名空间与覆盖基线和全部子候选绑定的摘要，绝不与原子子候选混淆。
 * 任何基线未批准、子候选失效/漂移、变更路径重叠或补丁应用失败都直接拒绝，绝不登记部分合并结果。
 */
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git } from './repo.js'
import { candidateDrift, candidateIdOf, freezeCandidate, parseNameStatus } from './candidate.js'
import { canonicalJson } from './workflow-store.js'

export const INTEGRATION_SCHEMA_VERSION = 1
export const INTEGRATION_KIND = 'integration'

/** Stable failure carrying HTTP status, machine code and fallback Chinese text. */
export class IntegrationError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {Record<string, any>} [details]
   */
  constructor(status, code, message, details = {}) {
    super(message)
    this.name = 'IntegrationError'
    this.status = status
    this.code = code
    this.details = details
    this.i18n = { code, values: details }
  }
}

const sha256 = text => createHash('sha256').update(text).digest('hex')
const SHA_FULL = /^[0-9a-f]{40}([0-9a-f]{24})?$/i

/** Integration candidate ids live in their own namespace so a projection can never mistake one for an atomic candidate. */
export const integrationIdOf = digest => `intcand_${String(digest).slice(0, 16)}`

/** Resolve a full commit SHA and refuse symbolic names such as HEAD or branch names. */
async function resolveBaseline(repo, baseSha) {
  const raw = typeof baseSha === 'string' ? baseSha.trim().toLowerCase() : ''
  if (!SHA_FULL.test(raw)) {
    throw new IntegrationError(409, 'integration.baseline-unapproved',
      `整合基线必须是明确批准且不可变的完整提交 SHA（收到：${raw || '空'}）`, { baseline: raw || null })
  }
  let resolved = ''
  try { resolved = String(await git(['rev-parse', '--verify', `${raw}^{commit}`], repo)).trim().toLowerCase() } catch { resolved = '' }
  if (!resolved || resolved !== raw) {
    throw new IntegrationError(409, 'integration.baseline-unapproved',
      `整合基线 ${raw.slice(0, 12)} 无法在仓库中解析为提交：请重新确认批准基线`, { baseline: raw })
  }
  return resolved
}

/** Validate one child binding against its git objects and recomputed candidate digest. */
async function verifyChild(repo, baseline, child) {
  const label = String(child?.id ?? child?.commit ?? '')
  if (!child || typeof child !== 'object') {
    throw new IntegrationError(409, 'integration.invalid-child', '整合被拒绝：子候选绑定不完整', { childId: label, reason: 'missing' })
  }
  const required = ['id', 'commit', 'tree', 'digest', 'baseSha', 'source']
  const missing = required.filter(key => child[key] === undefined || child[key] === null
    || (typeof child[key] === 'string' && !child[key].trim())
    || (key === 'source' && typeof child[key] === 'object' && !Object.keys(child[key]).length))
  if (missing.length) {
    throw new IntegrationError(409, 'integration.invalid-child', `整合被拒绝：子候选 ${label || '未知'} 缺少 ${missing.join('、')}`,
      { childId: label, reason: 'missing-fields', fields: missing })
  }
  const commit = String(child.commit).trim().toLowerCase()
  const tree = String(child.tree).trim().toLowerCase()
  if (!SHA_FULL.test(commit) || !SHA_FULL.test(tree)) {
    throw new IntegrationError(409, 'integration.invalid-child', `整合被拒绝：子候选 ${label} 的提交或树不是完整 SHA`,
      { childId: label, reason: 'invalid-sha' })
  }
  if (String(child.baseSha).trim().toLowerCase() !== baseline) {
    throw new IntegrationError(409, 'integration.invalid-child',
      `整合被拒绝：子候选 ${label} 基于 ${String(child.baseSha).slice(0, 12)}，不是批准基线 ${baseline.slice(0, 12)}`,
      { childId: label, reason: 'baseline-mismatch', baseline, childBase: String(child.baseSha) })
  }
  let resolvedCommit = ''
  let resolvedTree = ''
  try { resolvedCommit = String(await git(['rev-parse', '--verify', `${commit}^{commit}`], repo)).trim().toLowerCase() } catch { resolvedCommit = '' }
  try { resolvedTree = String(await git(['rev-parse', '--verify', `${commit}^{tree}`], repo)).trim().toLowerCase() } catch { resolvedTree = '' }
  if (resolvedCommit !== commit || resolvedTree !== tree) {
    throw new IntegrationError(409, 'integration.drift',
      `整合被拒绝：子候选 ${label} 的提交或树已漂移（声明 ${tree.slice(0, 8)}，实际 ${resolvedTree.slice(0, 8) || '不可解析'}）`,
      { childId: label, reason: 'commit-or-tree-drift', commit, tree, resolvedTree })
  }
  const files = parseNameStatus(await git(['diff', '--name-status', '-z', baseline, commit], repo, { trim: false }))
  const digest = sha256(canonicalJson({ baseSha: baseline, tree, files }))
  if (digest !== String(child.digest).trim()) {
    throw new IntegrationError(409, 'integration.drift',
      `整合被拒绝：子候选 ${label} 的摘要与冻结内容不一致（声明 ${String(child.digest).slice(0, 12)}，实际 ${digest.slice(0, 12)}）`,
      { childId: label, reason: 'digest-drift', commit, tree, digest, declaredDigest: String(child.digest) })
  }
  return { commit, tree, digest, files }
}

/**
 * Deterministically integrate approved atomic children on an explicit baseline into a new frozen candidate.
 * @param {{ repo: string, baseSha: string, children: any[], ticketId?: string, at?: string, message?: string }} input
 */
export async function buildIntegrationCandidate({ repo, baseSha, children, ticketId = '', at, message }) {
  const baseline = await resolveBaseline(repo, baseSha)
  if (!Array.isArray(children) || children.length < 2) {
    throw new IntegrationError(409, 'integration.insufficient-children',
      `整合被拒绝：至少需要 2 个互不相同的已复验子候选（收到 ${Array.isArray(children) ? children.length : 0} 个）`,
      { count: Array.isArray(children) ? children.length : 0 })
  }
  const ids = new Set()
  for (const child of children) {
    const id = String(child?.id ?? '').trim()
    if (!id || ids.has(id)) {
      throw new IntegrationError(409, 'integration.invalid-child', `整合被拒绝：子候选身份 ${id || '空'} 重复或不合法`,
        { childId: id, reason: 'duplicate-or-empty-id' })
    }
    ids.add(id)
  }
  // Canonical deterministic order: (id, commit). Anything that cannot be ordered this way was rejected above.
  const ordered = [...children].sort((left, right) => {
    const byId = String(left.id).localeCompare(String(right.id))
    return byId !== 0 ? byId : String(left.commit).localeCompare(String(right.commit))
  })
  const verified = []
  for (const child of ordered) verified.push({ child, ...(await verifyChild(repo, baseline, child)) })
  // Overlapping changed paths are a conflict: no automatic conflict resolution is allowed.
  const owners = new Map()
  for (const entry of verified) {
    for (const file of entry.files) {
      const list = owners.get(file.path) ?? []
      list.push({ childId: entry.child.id, source: entry.child.source, path: file.path, status: file.status })
      owners.set(file.path, list)
    }
  }
  const conflicts = [...owners.entries()].filter(([, list]) => list.length > 1)
  if (conflicts.length) {
    const paths = conflicts.map(([path]) => path).sort()
    const details = { paths, children: conflicts.flatMap(([, list]) => list) }
    throw new IntegrationError(409, 'integration.conflict',
      `整合被拒绝：子候选变更路径冲突（${paths.join('、')}）`, details)
  }
  const work = await mkdtemp(join(tmpdir(), 'sa-integration-'))
  const dir = join(work, 'tree')
  let created = false
  try {
    await git(['worktree', 'add', '--detach', dir, baseline], repo)
    created = true
    for (const entry of verified) {
      const patch = String(await git(['diff', '--binary', baseline, entry.commit], repo, { trim: false }))
      const patchFile = join(work, `child-${entry.child.id.replace(/[^A-Za-z0-9._-]/g, '_')}.patch`)
      await writeFile(patchFile, patch, 'utf8')
      try {
        await git(['apply', '--index', '--whitespace=nowarn', patchFile], dir)
      } catch (error) {
        throw new IntegrationError(409, 'integration.conflict',
          `整合被拒绝：无法按确定顺序应用子候选 ${entry.child.id} 的补丁（${error instanceof Error ? error.message : String(error)}）`,
          { childId: entry.child.id, source: entry.child.source, paths: entry.files.map(file => file.path) })
      }
    }
    // Freeze the composed tree as a commit on top of the baseline without moving any branch.
    const frozen = await freezeCandidate({ cwd: dir, baseSha: baseline,
      ticketId: ticketId || 'integration', at, message: message ?? `superagent: integration candidate ${ticketId ?? ''}`.trim() })
    const bindings = verified.map(({ child }) => ({
      id: String(child.id), commit: String(child.commit).trim().toLowerCase(),
      tree: String(child.tree).trim().toLowerCase(), digest: String(child.digest), baseSha: baseline,
      source: child.source,
      ...(child.ticketId ? { ticketId: String(child.ticketId) } : {}),
      ...(child.verificationRef ? { verificationRef: String(child.verificationRef) } : {}),
    }))
    const digest = sha256(canonicalJson({ schemaVersion: INTEGRATION_SCHEMA_VERSION, kind: INTEGRATION_KIND,
      baseline, children: bindings, commit: frozen.commit, tree: frozen.tree }))
    return {
      schemaVersion: INTEGRATION_SCHEMA_VERSION,
      kind: INTEGRATION_KIND,
      id: integrationIdOf(digest),
      baseline,
      baseSha: baseline,
      children: bindings,
      commit: frozen.commit,
      tree: frozen.tree,
      digest,
      files: frozen.files,
      newFiles: frozen.newFiles,
      at: frozen.at,
    }
  } finally {
    if (created) await git(['worktree', 'remove', '--force', dir], repo).catch(() => rm(dir, { recursive: true, force: true }))
    await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Re-check that an integration candidate's result commit/tree and every child binding still match the repository.
 * @param {{ repo: string, candidate: any }} input
 */
export async function integrationDrift({ repo, candidate }) {
  if (!candidate || candidate.kind !== INTEGRATION_KIND) {
    throw new IntegrationError(400, 'integration.invalid-candidate', '缺少整合候选')
  }
  const reasons = []
  let tree = ''
  try {
    const resolved = String(await git(['rev-parse', '--verify', `${candidate.commit}^{commit}`], repo)).trim().toLowerCase()
    tree = String(await git(['rev-parse', '--verify', `${resolved}^{tree}`], repo)).trim().toLowerCase()
    if (resolved !== String(candidate.commit).toLowerCase() || tree !== String(candidate.tree).toLowerCase()) {
      reasons.push({ object: 'candidate', reason: 'commit-or-tree-drift', expected: candidate.tree, actual: tree })
    }
  } catch {
    reasons.push({ object: 'candidate', reason: 'commit-missing', commit: candidate.commit })
  }
  const baseline = String(candidate.baseline ?? candidate.baseSha ?? '').toLowerCase()
  try {
    const parent = String(await git(['rev-parse', '--verify', `${candidate.commit}^`], repo)).trim().toLowerCase()
    if (parent !== baseline) {
      reasons.push({ object: 'candidate', reason: 'candidate-parent-drift', expected: baseline, actual: parent })
    }
  } catch {
    reasons.push({ object: 'candidate', reason: 'candidate-parent-missing', commit: candidate.commit })
  }
  const children = Array.isArray(candidate.children) ? candidate.children : []
  for (const child of children) {
    try {
      const resolvedChild = String(await git(['rev-parse', '--verify', `${child.commit}^{commit}`], repo)).trim().toLowerCase()
      const childTree = String(await git(['rev-parse', '--verify', `${resolvedChild}^{tree}`], repo)).trim().toLowerCase()
      if (resolvedChild !== String(child.commit).toLowerCase() || childTree !== String(child.tree).toLowerCase()) {
        reasons.push({ object: 'child', childId: child.id, reason: 'child-tree-drift', expected: child.tree, actual: childTree })
      } else {
        const files = parseNameStatus(await git(['diff', '--name-status', '-z', baseline, resolvedChild], repo, { trim: false }))
        const digest = sha256(canonicalJson({ baseSha: baseline, tree: childTree, files }))
        if (digest !== String(child.digest ?? '')) {
          reasons.push({ object: 'child', childId: child.id, reason: 'child-digest-drift', expected: child.digest, actual: digest })
        }
      }
    } catch {
      reasons.push({ object: 'child', childId: child.id, reason: 'child-commit-missing', commit: child.commit })
    }
  }
  const expectedDigest = sha256(canonicalJson({ schemaVersion: INTEGRATION_SCHEMA_VERSION, kind: INTEGRATION_KIND,
    baseline, children, commit: String(candidate.commit ?? '').toLowerCase(), tree: String(candidate.tree ?? '').toLowerCase() }))
  if (expectedDigest !== String(candidate.digest ?? '')) {
    reasons.push({ object: 'candidate', reason: 'candidate-digest-drift', expected: candidate.digest, actual: expectedDigest })
  }
  // Worktree-level drift check when a checkout directory is supplied (kept optional so ledger checks can run anywhere).
  return { same: reasons.length === 0, tree, reasons }
}

/**
 * Re-verify one atomic child binding against git objects, its recomputed digest and its derived candidate id.
 * Never trusts the request object; used by the integration guard and delivery hold before accepting a child.
 * @param {{ repo: string, child: any }} input
 */
export async function childBindingDrift({ repo, child }) {
  const baseSha = String(child?.baseSha ?? '').trim().toLowerCase()
  if (!repo || !baseSha || !String(child?.commit ?? '').trim()) return { ok: false, reason: 'missing-repo-or-binding' }
  try {
    const verified = await verifyChild(repo, baseSha, { ...child, baseSha })
    if (String(child?.id ?? '') !== candidateIdOf(verified.digest)) return { ok: false, reason: 'candidate-id-drift' }
    return { ok: true, commit: verified.commit, tree: verified.tree, digest: verified.digest }
  } catch (error) {
    return { ok: false, reason: String(error?.details?.reason ?? error?.message ?? 'git-verification-failed') }
  }
}

/** Scene-level drift: delegated to the single-candidate helper so semantics stay identical. */
export async function integrationSceneDrift({ cwd, candidate }) {
  return candidateDrift({ cwd, candidate: { ...candidate, tree: candidate.tree } })
}
