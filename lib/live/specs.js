/**
 * Use-case / AC specification parsing (`docs/specs/use-cases/*.md`).
 *
 * One acceptance table is the contract a Goal converges on: 编号|标题|场景|动作|预期|证据类型. Parsing is pure and
 * line-addressed — a malformed table is reported with the line that broke it (docs/reference/goal-contract.md), never silently
 * treated as "no specification". `probeSpecRepo` is the one place that touches the file system, and it never throws:
 * a missing directory or unreadable file is a level/gaps answer the panel can render.
 */
import { createHash } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { git } from './repo.js'
import { METHOD, METHOD_PROTOCOL, normalizeMethodOverrideRead, resolveEffectiveMethod } from '../method/sa-method.v1.js'

/** Evidence kinds an AC row may name, in display order. */
export const EVIDENCE_TYPES = ['单测', '契约', 'UAT', '人工']

/** Default AC id rule: one or more upper-case segments before the numeric suffix (`AC-ORD-001`, `AC-AGENT-DEL-001`). */
export const DEFAULT_ID_PATTERN_SOURCE = '^AC-[A-Z0-9]+(?:-[A-Z0-9]+)*-\\d+$'
const DEFAULT_ID_PATTERN = new RegExp(DEFAULT_ID_PATTERN_SOURCE, 'i')
const DEFAULT_SPECS_DIR = 'docs/specs/use-cases'
const IGNORED_FILES = new Set(['readme.md', '_template.md'])

/** The evidence type a cell names, in contract order; null when none does. Spacing tolerated. */
export function classifyEvidence(text) {
  return evidenceMatches(text)[0] ?? null
}

/** Every evidence type a cell names (case-folded); the parser requires exactly one. */
function evidenceMatches(text) {
  const compact = String(text ?? '').replace(/\s+/g, '').toLowerCase()
  return EVIDENCE_TYPES.filter(type => compact.includes(type.toLowerCase()))
}

/** Header cells per logical column, Chinese first and the English spelling tolerated. */
const COLUMNS = [
  { key: 'id', headers: ['编号', 'id'] },
  { key: 'title', headers: ['标题', 'title'] },
  { key: 'scenario', headers: ['场景', 'scenario'] },
  { key: 'action', headers: ['动作', 'action'] },
  { key: 'expected', headers: ['预期', 'expected'] },
  { key: 'evidence', headers: ['证据类型', 'evidence'] },
]

/** Strip markdown emphasis and backticks from one table cell, then collapse whitespace. */
export function cleanCell(value) {
  return String(value ?? '').replace(/\*\*/g, '').replace(/`/g, '').replace(/\s+/g, ' ').trim()
}

/** Split one markdown table row (`| a | b |`) into clean cells. */
function cellsOf(line) {
  let text = line.trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|')) text = text.slice(0, -1)
  return text.split('|').map(cleanCell)
}

const isRow = line => /^\s*\|/.test(line)
const isSeparator = line => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)

/** Map a header row's cells onto the six logical columns; returns undefined when a column is missing. */
function columnsOf(headerCells) {
  const lookup = new Map()
  headerCells.forEach((cell, index) => lookup.set(cell.toLowerCase(), index))
  const found = {}
  for (const column of COLUMNS) {
    const index = column.headers.map(header => lookup.get(header)).find(value => value !== undefined)
    if (index === undefined) return undefined
    found[column.key] = index
  }
  return found
}

function idTester(idPattern) {
  if (idPattern === undefined || idPattern === null || idPattern === '') return value => DEFAULT_ID_PATTERN.test(value)
  if (idPattern instanceof RegExp) return value => idPattern.test(value)
  if (typeof idPattern === 'string') {
    let expression
    try { expression = new RegExp(idPattern, 'i') } catch { throw new Error(`idPattern 不是合法的正则：${idPattern}`) }
    return value => expression.test(value)
  }
  throw new Error('idPattern 必须是字符串或正则')
}

/**
 * Parse the AC table out of one markdown document.
 *
 * → `{ ok:true, acs, uses }` | `{ ok:false, error:{ line, message } }`
 * `line` is 1-based. Rows whose first cell does not match the id pattern are skipped (headers, notes, prose).
 */
/** @param {string} markdown @param {{idPattern?: string|RegExp}} [options] */
export function parseAcTable(markdown, options = {}) {
  const { idPattern } = options
  const lines = String(markdown ?? '').split(/\r?\n/)
  const matchesId = idTester(idPattern)
  let headerLine
  let columns
  for (let index = 0; index < lines.length; index += 1) {
    if (!isRow(lines[index])) continue
    const cells = cellsOf(lines[index])
    const candidate = columnsOf(cells)
    if (!candidate) continue
    headerLine = index + 1
    columns = candidate
    break
  }
  if (!columns) {
    return { ok: false, error: { line: headerLine ?? 0, message: '表头不是六列（编号|标题|场景|动作|预期|证据类型)' } }
  }
  const acs = []
  const seen = new Set()
  let firstDataRow = 0
  for (let index = headerLine; index < lines.length; index += 1) {
    const line = lines[index]
    if (!isRow(line)) break
    const lineNumber = index + 1
    if (isSeparator(line)) continue
    const cells = cellsOf(line)
    const id = cells[columns.id] ?? ''
    if (!matchesId(id)) continue
    if (!firstDataRow) firstDataRow = lineNumber
    if (cells.length !== COLUMNS.length) {
      return { ok: false, error: { line: lineNumber, message:
        `第 ${lineNumber} 行不是 6 列（实际 ${cells.length} 列）：编号｜标题｜场景｜动作｜预期｜证据类型` } }
    }
    if (seen.has(id)) {
      return { ok: false, error: { line: lineNumber, message: `AC 编号重复：${id}` } }
    }
    const kinds = evidenceMatches(cells[columns.evidence] ?? '')
    if (kinds.length !== 1) {
      return { ok: false, error: { line: lineNumber, message: '第 N 行证据类型不认识'.replace('N', String(lineNumber)) } }
    }
    seen.add(id)
    acs.push({
      id,
      title: cells[columns.title] ?? '',
      scenario: cells[columns.scenario] ?? '',
      action: cells[columns.action] ?? '',
      expected: cells[columns.expected] ?? '',
      evidence: kinds[0],
    })
  }
  if (!acs.length) {
    return { ok: false, error: { line: headerLine, message: 'AC 表里没有数据行' } }
  }
  return { ok: true, acs, uses: collectUses(lines, matchesId) }
}

/** `## UC-...` / `### UC-...` headings and the AC ids named underneath each (until the next heading). */
function collectUses(lines, matchesId) {
  const uses = []
  let current
  for (const line of lines) {
    const heading = /^\s*#{2,3}\s+(UC-[A-Za-z0-9_-]+)\s*(.*)$/.exec(line)
    if (heading) {
      // §13.6: the confirmation card must name the use case, not only its id — the heading's own words are the name.
      current = { uc: heading[1], title: cleanCell(heading[2]).replace(/^[—–-]\s*/, ''), acIds: [] }
      uses.push(current)
      continue
    }
    if (/^\s*#{1,6}\s+/.test(line)) { current = undefined; continue }
    if (!current) continue
    for (const token of line.split(/[\s,，、|()（）[\]]+/)) {
      if (matchesId(token) && !current.acIds.includes(token)) current.acIds.push(token)
    }
  }
  return uses
}

/**
 * M02/AC-005：给「已确认规格快照 vs 当前规格」一个可审阅的行级差异。规格文件很小，这里用 LCS；超过上限时明确
 * 标 truncated，而不是悄悄返回一个看似完整的空 diff。
 * @param {string} oldText @param {string} newText @param {{limit?: number}} [options]
 * @returns {{lines: string[], added: number, removed: number, truncated: boolean}}
 */
export function unifiedLineDiff(oldText, newText, { limit = 200 } = {}) {
  const a = String(oldText ?? '').split(/\r?\n/)
  const b = String(newText ?? '').split(/\r?\n/)
  const maxLines = 600
  if (a.length > maxLines || b.length > maxLines) {
    return { lines: [`… diff omitted (${a.length} → ${b.length} lines exceeds ${maxLines})`],
      added: 0, removed: 0, truncated: true }
  }
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const ops = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { ops.push({ type: ' ', text: a[i] }); i += 1; j += 1 }
    else if (j < b.length && (i >= a.length || dp[i][j + 1] >= dp[i + 1][j])) {
      ops.push({ type: '+', text: b[j] }); j += 1
    } else { ops.push({ type: '-', text: a[i] }); i += 1 }
  }
  const added = ops.filter(op => op.type === '+').length
  const removed = ops.filter(op => op.type === '-').length
  const lines = ops.map(op => `${op.type}${op.text}`)
  return { lines: lines.slice(0, limit), added, removed, truncated: lines.length > limit }
}

const isMethodObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Translate one stored method error into the probe's `{ file, line, message }` diagnostic shape. The message always
 * carries the `方法配置非法` prefix so callers can fail closed on an unknown protocol/profile without parsing details.
 */
function probeMethodError(error) {
  if (typeof error === 'string') {
    return { file: 'live.json', line: 0, message: /方法配置非法/.test(error) ? error : `方法配置非法：${error}` }
  }
  if (isMethodObject(error)) {
    const rawMessage = typeof error.message === 'string' ? error.message : String(error)
    const styled = /方法配置非法/.test(rawMessage)
      ? rawMessage
      : `方法配置非法：${error.field ? `${error.field}：` : ''}${rawMessage}`
    return {
      file: typeof error.file === 'string' ? error.file : 'live.json',
      line: Number.isFinite(error.line) ? error.line : 0,
      message: styled,
      ...(error.field !== undefined ? { field: error.field } : {}),
      ...(error.value !== undefined ? { value: error.value } : {}),
    }
  }
  return { file: 'live.json', line: 0, message: `方法配置非法：${String(error)}` }
}

/**
 * Resolve a repository's effective method and diagnostics. Normalised repos carry non-enumerable `effectiveMethod` and
 * `methodErrors`; direct/raw repo objects (tests, callers outside loadLiveConfig) fall back to the same lenient read
 * normaliser so both paths agree on fail-closed protocol/profile errors and hard constraints.
 */
function methodStateOf(repo, specs) {
  const errors = []
  const field = typeof repo?.id === 'string' && repo.id ? `repos.${repo.id}.method` : 'repos.method'
  if (Array.isArray(repo?.methodErrors)) {
    for (const item of repo.methodErrors) errors.push(probeMethodError(item))
  } else if (repo?.method !== undefined) {
    const parsed = normalizeMethodOverrideRead(repo.method, { scope: 'repo', field })
    for (const item of parsed.errors) errors.push(probeMethodError({
      ...item,
      message: `方法配置非法：${item.field}：${item.message}`,
    }))
  }
  let method
  if (isMethodObject(repo?.effectiveMethod)) {
    method = repo.effectiveMethod
  } else {
    const repoOverride = normalizeMethodOverrideRead(repo?.method, { scope: 'repo', field }).value
    method = resolveEffectiveMethod({
      repo: repoOverride,
      specs: specs !== undefined ? specs : repo?.specs,
    })
  }
  return { method, errors }
}

/** Resolve one repository's spec directory: the local checkout (`repo.repo`) + the configured relative path. */
export function specsDirOf(repo, method) {
  const root = String(repo?.repo ?? '').trim()
  const effective = method ?? repo?.effectiveMethod
  const effectiveDir = isMethodObject(effective?.specs) && typeof effective.specs.dir === 'string' && effective.specs.dir.trim()
    ? effective.specs.dir.trim() : undefined
  const relative = effectiveDir
    ?? (typeof repo?.specs?.path === 'string' && repo.specs.path.trim() ? repo.specs.path.trim() : DEFAULT_SPECS_DIR)
  return root ? join(root, relative) : ''
}

/** Repository-relative spec directory (forward slashes); empty when it is absolute or escapes the repository. */
function specsRelDirOf(repo, method) {
  const fallback = repo?.specs?.kind === 'spec-v1' ? METHOD.specs.dir : DEFAULT_SPECS_DIR
  const effective = method ?? repo?.effectiveMethod
  const effectiveDir = isMethodObject(effective?.specs) && typeof effective.specs.dir === 'string' && effective.specs.dir.trim()
    ? effective.specs.dir.trim() : undefined
  const raw = effectiveDir
    ?? (typeof repo?.specs?.path === 'string' && repo.specs.path.trim() ? repo.specs.path.trim() : fallback)
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
  if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) return ''
  return normalized
}

/** sha256 of every AC-table file's content, in sorted order (stable across a re-probe). */
function digestOf(files) {
  const hash = createHash('sha256')
  for (const file of files) { hash.update(file.name); hash.update('\n'); hash.update(file.text); hash.update('\n') }
  return hash.digest('hex')
}

/**
 * Parse one set of files read from either the integration branch or the checkout. `readText(name)` rejects on a
 * per-file read error; the caller owns where the bytes come from.
 */
async function probeTexts({ names, readText, specsPath, idPattern, base }) {
  const parsed = []
  const gaps = []
  let firstError
  for (const name of names) {
    let text
    try {
      text = await readText(name)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      firstError ??= { file: join(specsPath, name), line: 0, message }
      gaps.push(`${name} 读取失败：${message}`)
      continue
    }
    const outcome = parseAcTable(text, idPattern ? { idPattern } : undefined)
    if (!outcome.ok) {
      firstError ??= { file: join(specsPath, name), line: outcome.error.line, message: outcome.error.message }
      gaps.push(`${name} 第 ${outcome.error.line} 行：${outcome.error.message}`)
      continue
    }
    // One UC per file: only the formal table belongs to the UC, never planned IDs or trace rows.
    const fileUc = /^(UC-[a-z0-9_-]+)\.md$/i.exec(name)?.[1]
    if (fileUc && !outcome.uses.length) {
      const title = /^#\s+(UC-[a-z0-9_-]+)[ \t]*(.*)$/im.exec(text)
      if (title && title[1].toLowerCase() === fileUc.toLowerCase()) {
        outcome.uses.push({ uc: fileUc, title: title[2].trim(), acIds: outcome.acs.map(ac => ac.id) })
      }
    }
    parsed.push({ name, text, ...outcome })
  }
  const acs = parsed.flatMap(entry => entry.acs)
  const uses = parsed.flatMap(entry => entry.uses)
  if (!acs.length) {
    // A file exists but no table parsed out of it: a broken spec is `draft` (it is there, it just does not parse), not
    // `none` (there is nothing to parse). The projection still reports the parse-error with file/line.
    return { ...base, level: firstError ? 'draft' : 'none', specsPath, error: firstError ?? null,
      gaps: gaps.length ? gaps : ['目录里没有 AC 表'], files: names }
  }
  if (acs.length < 5) gaps.push(`只有 ${acs.length} 条 AC（少于 5 条）`)
  if (!acs.some(ac => ac.evidence === '人工')) gaps.push('缺少「人工」类 AC')
  const error = firstError ?? null
  return {
    level: !gaps.length && !error ? 'complete' : 'draft',
    specsPath,
    acCount: acs.length,
    error,
    gaps,
    digest: digestOf(parsed),
    files: names,
    acs,
    uses,
  }
}

const candidatesOf = names => names.filter(name => /\.md$/i.test(name) && !IGNORED_FILES.has(name.toLowerCase())).sort()

/**
 * The integration branch a spec merge lands on, read from git instead of the developer's checkout: a local repo on
 * an old feature branch must not decide whether the merged table parses. Tries `origin/<branch>`, then the local
 * `<branch>` ref; returns undefined when the directory has no usable git ref (tests, plain fixtures) so the caller
 * can fall back to the checkout on disk.
 */
async function integrationRefOf(repo, method) {
  const root = String(repo?.repo ?? '').trim()
  const relDir = specsRelDirOf(repo, method)
  const branch = String(repo?.baseBranch || repo?.gitlab?.targetBranch || '').trim()
  if (!root || !relDir || !branch || branch.startsWith('-') || /\s/.test(branch)) return undefined
  for (const ref of [`origin/${branch}`, branch]) {
    try {
      const sha = (await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], root, { timeoutMs: 10_000 })).trim()
      if (sha) return { root, relDir, ref, sha }
    } catch { /* try the local branch ref next */ }
  }
  return undefined
}

/** Small ref-addressed cache: a tick no longer shells out for every file when the integration commit did not move. */
const gitProbeCache = new Map()
function cachedGitProbe(key, sha) {
  const hit = gitProbeCache.get(key)
  if (!hit || hit.sha !== sha) return undefined
  gitProbeCache.delete(key)
  gitProbeCache.set(key, hit)
  return hit.outcome
}
function cacheGitProbe(key, sha, outcome) {
  gitProbeCache.set(key, { sha, outcome })
  while (gitProbeCache.size > 32) gitProbeCache.delete(gitProbeCache.keys().next().value)
}

/**
 * One spec probe: does this repository have a parseable AC table, and what is missing from it. Reads the committed
 * tree of the integration branch (`origin/<baseBranch>`) when git has one, falling back to the checkout on disk.
 *
 * → `{ level:'none'|'draft'|'complete', specsPath, acCount, error, gaps, digest, files }`
 * `error` is `{ file, line, message }` for the first parse failure, otherwise null. Never throws.
 */
export async function probeSpecRepo(repo) {
  if (repo?.specs && repo.specs.kind === 'spec-v1') return probeSpecV1(repo)
  const methodState = methodStateOf(repo)
  const method = methodState.method
  const specsPath = specsDirOf(repo, method)
  const base = { level: 'none', specsPath, acCount: 0, error: null, gaps: [], digest: '', files: [] }
  if (methodState.errors.length) {
    const gaps = methodState.errors.map(error => `${error.file}：${error.message}`)
    return {
      ...base,
      specsPath,
      gaps,
      error: {
        file: methodState.errors[0].file,
        line: methodState.errors[0].line ?? 0,
        message: methodState.errors[0].message,
      },
    }
  }
  // `specs: null` is the explicit "spec parsing disabled" value written by the repo editor.
  if (repo?.specs === null) return { ...base, gaps: ['规格解析已关闭'] }
  if (!specsPath) return { ...base, gaps: ['仓库路径为空'] }
  const idPattern = repo?.specs?.idPattern
  const target = await integrationRefOf(repo, method)
  if (target) {
    const key = [target.root, target.relDir, target.ref, String(idPattern ?? '')].join('\0')
    const cached = cachedGitProbe(key, target.sha)
    if (cached) return cached
    let listing
    try {
      listing = await git(['ls-tree', '-z', `${target.ref}:${target.relDir}`], target.root, { trim: false, timeoutMs: 20_000 })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // The directory was removed or never existed on the integration branch: that is "no spec", not a parse error,
      // and must not fall back to the developer's checkout which may still hold a feature branch's copy.
      const outcome = /does not exist|Not a valid object name|exists on disk, but not in/i.test(message)
        ? { ...base, gaps: ['没有用例规格目录'] }
        : { ...base, error: { file: specsPath, line: 0, message }, gaps: [`无法读取规格目录：${message}`] }
      cacheGitProbe(key, target.sha, outcome)
      return outcome
    }
    const entries = String(listing ?? '').split('\0').filter(Boolean).map(entry => {
      const tab = entry.indexOf('\t')
      if (tab < 0) return undefined
      const type = entry.slice(0, tab).split(' ')[1]
      return type === 'blob' ? entry.slice(tab + 1) : undefined
    }).filter(Boolean)
    const names = candidatesOf(entries)
    if (!names.length) {
      const outcome = { ...base, gaps: ['目录里没有 AC 表'] }
      cacheGitProbe(key, target.sha, outcome)
      return outcome
    }
    const outcome = await probeTexts({
      names, specsPath, idPattern, base,
      readText: async name => git(['show', `${target.ref}:${target.relDir}/${name}`], target.root, { trim: false, timeoutMs: 20_000 }),
    })
    cacheGitProbe(key, target.sha, outcome)
    return outcome
  }
  let names
  try {
    names = await readdir(specsPath)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { ...base, gaps: ['没有用例规格目录'] }
    return { ...base, error: { file: specsPath, line: 0, message }, gaps: [`无法读取规格目录：${message}`] }
  }
  const files = candidatesOf(names)
  if (!files.length) return { ...base, gaps: ['目录里没有 AC 表'] }
  return probeTexts({
    names: files, specsPath, idPattern, base,
    readText: async name => {
      const file = join(specsPath, name)
      if (!(await stat(file)).isFile()) throw new Error('not a regular file')
      return readFile(file, 'utf8')
    },
  })
}

/** The ten mandatory SPEC sections, in canonical order (docs/plans/methodology-implementation.md §6.1). */
const SPEC_SECTIONS = [
  { id: 'goals', number: 1, title: '用户目标与不包含项', aliases: ['Goals', 'Goals and Non-goals', '目标', '用户目标'] },
  { id: 'uxd', number: 2, title: 'UXD 交互契约', aliases: ['UXD', 'UX', '交互契约', '体验契约'] },
  { id: 'ddd', number: 3, title: 'DDD 领域契约', aliases: ['DDD', '领域契约', '领域模型'] },
  { id: 'placement', number: 4, title: '落位与依赖（Host/Client 分层）', aliases: ['Placement', '落位', '落位与依赖'] },
  { id: 'data', number: 5, title: '数据/存储与迁移', aliases: ['Data', '数据', '数据与存储', '数据与迁移'] },
  { id: 'api', number: 6, title: 'Host API / 动作契约与权限', aliases: ['API', 'API 契约', '接口契约', '动作契约与权限'] },
  { id: 'scenarios', number: 7, title: '验收场景（TDD 输入）', aliases: ['Scenarios', '验收场景', '验收', 'AC 表'] },
  { id: 'verification', number: 8, title: '验证计划与证据索引', aliases: ['Verification', '验证', '验证计划', '验证与证据'] },
  { id: 'openIssues', number: 9, title: '未决项与影响', aliases: ['Open Issues', '未决项', '未决问题', '开放问题'] },
  { id: 'changelog', number: 10, title: '变更记录', aliases: ['Changelog', '变更日志'] },
]

const SPEC_FRONTMATTER_REQUIRED = ['spec_id', 'version', 'status', 'ownership', 'risk']
const SPEC_STATUSES = ['Draft', 'Ready', 'Superseded']
const SPEC_RISKS = ['L', 'M', 'H']
// §6.1 examples use `-H01` / `-E01` (no hyphen before digits) and `-INV-001`; §5.1's pinned profile pattern only
// spells the hyphenated `-H-01` / `-E-01` forms, so the spec-v1 default additionally accepts the §6.1 shape.
export const DEFAULT_SPEC_V1_ID_PATTERN = `${METHOD.scenarios.idPattern}|^[A-Z0-9]+(?:-[A-Z0-9]+)*-(?:H|E)\\d+$`

/**
 * @param {unknown} text
 * @returns {string}
 */
function normalizeSpecHeading(text) {
  return String(text ?? '')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/**
 * @param {string} raw
 * @returns {{ number: number | null, title: string }}
 */
function parseSpecHeadingTitle(raw) {
  const stripped = String(raw ?? '').trim().replace(/\s+#+\s*$/, '').trim()
  const numbered = /^(\d+)[.、)]\s*(.*)$/.exec(stripped)
  if (numbered) return { number: Number(numbered[1]), title: numbered[2].trim() }
  return { number: null, title: stripped }
}

/**
 * @param {Record<string, string | string[]> | undefined} sectionAliases
 * @returns {Map<string, Set<string>>}
 */
function specHeadingMatchers(sectionAliases) {
  const matchers = new Map()
  for (const def of SPEC_SECTIONS) {
    const names = [def.title, ...def.aliases]
    const custom = sectionAliases && typeof sectionAliases === 'object' ? sectionAliases[def.id] : undefined
    if (typeof custom === 'string') names.push(custom)
    else if (Array.isArray(custom)) {
      for (const alias of custom) if (typeof alias === 'string') names.push(alias)
    }
    matchers.set(def.id, new Set(names.map(normalizeSpecHeading)))
  }
  return matchers
}

/**
 * @param {{ number: number | null, title: string }} heading
 * @param {Map<string, Set<string>>} matchers
 */
function matchSpecSection(heading, matchers) {
  const normalized = normalizeSpecHeading(heading.title)
  for (const def of SPEC_SECTIONS) {
    if (heading.number !== null && heading.number !== def.number) continue
    if (matchers.get(def.id)?.has(normalized)) return def
  }
  return null
}

/**
 * Collect level-2 ATX headings, skipping fenced code blocks.
 * @param {string[]} lines
 * @param {number} startIndex
 * @returns {Array<{ index: number, line: number, rawTitle: string }>}
 */
function specLevel2Headings(lines, startIndex) {
  const headings = []
  let fence = null
  for (let index = startIndex; index < lines.length; index += 1) {
    const line = lines[index]
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.length) fence = null
      continue
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length }
      continue
    }
    const headingMatch = /^ {0,3}##(?!#)\s+(.*)$/.exec(line)
    if (headingMatch) headings.push({ index, line: index + 1, rawTitle: headingMatch[1] })
  }
  return headings
}

/**
 * Strip an unquoted trailing YAML comment (` # ...`).
 * @param {string} raw
 * @returns {string}
 */
function stripYamlComment(raw) {
  let quote = null
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]
    if (quote) {
      if (quote === '"' && char === '\\') { index += 1; continue }
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      const before = raw.slice(0, index).trimEnd()
      if (!before || before.endsWith('[') || before.endsWith(',')) { quote = char; continue }
    }
    if (char === '#' && (index === 0 || /\s/.test(raw[index - 1]))) return raw.slice(0, index)
  }
  return raw
}

/**
 * @param {string} text
 * @returns {{ ok: true, value: string } | { ok: false, message: string }}
 */
function parseYamlQuoted(text) {
  const quote = text[0]
  if (text.length < 2 || text[text.length - 1] !== quote) return { ok: false, message: '引号未闭合' }
  const inner = text.slice(1, -1)
  if (quote === "'") return { ok: true, value: inner.replace(/''/g, "'") }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, message: '双引号字符串格式不合法' }
  }
}

/**
 * @param {string} inner
 * @returns {string[]}
 */
function splitYamlArrayItems(inner) {
  const items = []
  let current = ''
  let quote = null
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index]
    if (quote) {
      current += char
      if (quote === '"' && char === '\\') {
        index += 1
        if (index < inner.length) current += inner[index]
        continue
      }
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      const before = current.trimEnd()
      if (!before || before.endsWith(',') || before.endsWith('[')) {
        quote = char
        current += char
        continue
      }
    }
    if (char === ',') {
      items.push(current)
      current = ''
      continue
    }
    current += char
  }
  items.push(current)
  return items
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function startsUnsupportedScalar(text) {
  return ['|', '>', '&', '*', '!', '{'].some(char => text.startsWith(char))
}

/**
 * @param {string} rawValue
 * @returns {{ ok: true, value: unknown } | { ok: false, message: string }}
 */
function parseSpecFrontmatterValue(rawValue) {
  const text = stripYamlComment(rawValue).trim()
  if (!text) return { ok: true, value: '' }
  if (startsUnsupportedScalar(text)) return { ok: false, message: `不支持的值语法：${text}` }
  if (text.startsWith('"') || text.startsWith("'")) return parseYamlQuoted(text)
  if (text.startsWith('[')) {
    if (!text.endsWith(']')) return { ok: false, message: `数组未闭合：${text}` }
    const inner = text.slice(1, -1).trim()
    if (!inner) return { ok: true, value: [] }
    const values = []
    for (const rawItem of splitYamlArrayItems(inner)) {
      const item = rawItem.trim()
      if (!item) return { ok: false, message: '数组元素为空' }
      if (startsUnsupportedScalar(item) || item.startsWith('[')) {
        return { ok: false, message: `不支持嵌套的值语法：${item}` }
      }
      if (item.startsWith('"') || item.startsWith("'")) {
        const parsed = parseYamlQuoted(item)
        if (!parsed.ok) return parsed
        values.push(parsed.value)
      } else {
        if (/[{}[\]]/.test(item)) return { ok: false, message: `不支持嵌套的值语法：${item}` }
        values.push(item)
      }
    }
    return { ok: true, value: values }
  }
  if (/[{}[\]]/.test(text)) return { ok: false, message: `不支持的对象语法：${text}` }
  return { ok: true, value: text }
}

/**
 * @param {string[]} lines
 * @returns {{ ok: true, meta: Record<string, any>, closeIndex: number } | { ok: false, error: { line: number, message: string } }}
 */
function parseSpecFrontmatter(lines) {
  if (!/^---\s*$/.test(lines[0] ?? '')) {
    return { ok: false, error: { line: 1, message: '缺少 YAML frontmatter（第 1 行应为 ---）' } }
  }
  let closeIndex = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (/^---\s*$/.test(lines[index])) { closeIndex = index; break }
  }
  if (closeIndex < 0) return { ok: false, error: { line: 1, message: 'frontmatter 未闭合（缺少结束 ---）' } }
  /** @type {Map<string, { value: any, line: number }>} */
  const entries = new Map()
  for (let index = 1; index < closeIndex; index += 1) {
    const lineNumber = index + 1
    const trimmed = lines[index].trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const colon = trimmed.indexOf(':')
    if (colon <= 0) {
      return { ok: false, error: { line: lineNumber, message: `frontmatter 第 ${lineNumber} 行格式不合法：缺少 key: value` } }
    }
    const key = trimmed.slice(0, colon).trim()
    if (!key) {
      return { ok: false, error: { line: lineNumber, message: `frontmatter 第 ${lineNumber} 行格式不合法：key 为空` } }
    }
    if (entries.has(key)) {
      return { ok: false, error: { line: lineNumber, message: `frontmatter 第 ${lineNumber} 行字段重复：${key}` } }
    }
    const parsed = parseSpecFrontmatterValue(trimmed.slice(colon + 1))
    if (!parsed.ok) {
      const message = /** @type {{ message: string }} */ (parsed).message
      return { ok: false, error: { line: lineNumber, message: `frontmatter 第 ${lineNumber} 行格式不合法：${message}` } }
    }
    entries.set(key, { value: parsed.value, line: lineNumber })
  }
  for (const field of SPEC_FRONTMATTER_REQUIRED) {
    const entry = entries.get(field)
    if (!entry || entry.value === '' || entry.value === undefined || entry.value === null) {
      return { ok: false, error: { line: 1, message: `frontmatter 缺少必填字段：${field}` } }
    }
    if (typeof entry.value !== 'string') {
      return { ok: false, error: { line: entry.line, message: `frontmatter 第 ${entry.line} 行字段 ${field} 必须是字符串` } }
    }
  }
  for (const field of ['supersedes', 'related']) {
    const entry = entries.get(field)
    if (entry && !Array.isArray(entry.value)) {
      return { ok: false, error: { line: entry.line, message: `frontmatter 第 ${entry.line} 行字段 ${field} 必须是数组` } }
    }
  }
  const status = entries.get('status')
  if (status && !SPEC_STATUSES.includes(status.value)) {
    return { ok: false, error: { line: status.line, message: `status 非法：${status.value}（仅允许 Draft / Ready / Superseded）` } }
  }
  const risk = entries.get('risk')
  if (risk && !SPEC_RISKS.includes(risk.value)) {
    return { ok: false, error: { line: risk.line, message: `risk 非法：${risk.value}（仅允许 L / M / H）` } }
  }
  /** @type {Record<string, any>} */
  const meta = {}
  for (const [key, entry] of entries) {
    meta[key] = Array.isArray(entry.value) ? entry.value.map(value => String(value)) : entry.value
  }
  if (!Object.prototype.hasOwnProperty.call(meta, 'supersedes')) meta.supersedes = []
  if (!Object.prototype.hasOwnProperty.call(meta, 'related')) meta.related = []
  return { ok: true, meta, closeIndex }
}

/**
 * @typedef {object} SpecSectionEntry
 * @property {string} id
 * @property {number} number
 * @property {string} title
 * @property {number} line
 */

/**
 * Parse a spec-v1 SPEC document: YAML frontmatter, the ten mandatory sections (§6.1) and section 7's six-column
 * AC table (via `parseAcTable`). Errors carry a 1-based document line; malformed input returns `{ok:false}` instead
 * of throwing.
 *
 * @param {string} markdown
 * @param {{ idPattern?: string | RegExp, sectionAliases?: Record<string, string | string[]> }} [options]
 * @returns {{ ok: true, meta: Record<string, any>, sections: Record<string, SpecSectionEntry>, acs: any[], uses: any[] }
 *   | { ok: false, error: { line: number, message: string } }}
 */
export function parseSpecDoc(markdown, options = {}) {
  try {
    return parseSpecDocUnsafe(markdown, options)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: { line: 1, message } }
  }
}

/**
 * @param {unknown} markdown
 * @param {unknown} options
 * @returns {{ ok: true, meta: Record<string, any>, sections: Record<string, SpecSectionEntry>, acs: any[], uses: any[] }
 *   | { ok: false, error: { line: number, message: string } }}
 */
function parseSpecDocUnsafe(markdown, options) {
  const opts = options && typeof options === 'object'
    ? /** @type {{ idPattern?: string | RegExp, sectionAliases?: Record<string, string | string[]> }} */ (options)
    : {}
  const text = typeof markdown === 'string' ? markdown : String(markdown ?? '')
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  const front = parseSpecFrontmatter(lines)
  if (!front.ok) return /** @type {{ ok: false, error: { line: number, message: string } }} */ (front)
  const headings = specLevel2Headings(lines, front.closeIndex + 1)
  const matchers = specHeadingMatchers(opts.sectionAliases)
  /** @type {Map<string, { id: string, number: number, title: string, line: number, body: string[], bodyStartLine: number }>} */
  const found = new Map()
  for (let index = 0; index < headings.length; index += 1) {
    const heading = headings[index]
    const parsed = parseSpecHeadingTitle(heading.rawTitle)
    const def = matchSpecSection(parsed, matchers)
    if (!def) continue
    if (found.has(def.id)) {
      return { ok: false, error: { line: heading.line, message: `必备章节重复：${def.number}. ${def.title}` } }
    }
    const next = headings[index + 1]
    const bodyEndIndex = next ? next.index : lines.length
    found.set(def.id, {
      id: def.id,
      number: def.number,
      title: parsed.title,
      line: heading.line,
      body: lines.slice(heading.index + 1, bodyEndIndex),
      bodyStartLine: heading.line + 1,
    })
  }
  for (const def of SPEC_SECTIONS) {
    if (!found.has(def.id)) {
      return { ok: false, error: { line: 1, message: `缺少必备章节：${def.number}. ${def.title}` } }
    }
  }
  for (const def of SPEC_SECTIONS) {
    const entry = found.get(def.id)
    if (entry && !entry.body.some(line => line.trim() !== '')) {
      return { ok: false, error: { line: entry.line, message: `章节 ${def.number}. ${def.title} 内容为空（不适用请写「不涉及」及原因）` } }
    }
  }
  /** @type {Record<string, SpecSectionEntry>} */
  const sections = {}
  for (const def of SPEC_SECTIONS) {
    const entry = found.get(def.id)
    if (entry) sections[def.id] = { id: def.id, number: def.number, title: entry.title, line: entry.line }
  }
  const scenarios = found.get('scenarios')
  if (!scenarios) {
    return { ok: false, error: { line: 1, message: '缺少必备章节：7. 验收场景（TDD 输入）' } }
  }
  const slice = scenarios.body.join('\n')
  const idPattern = opts.idPattern === undefined ? DEFAULT_SPEC_V1_ID_PATTERN : opts.idPattern
  let table
  try {
    table = parseAcTable(slice, { idPattern })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: { line: scenarios.line, message } }
  }
  if (!table.ok) {
    const relativeLine = table.error.line
    if (relativeLine > 0) {
      const absoluteLine = scenarios.bodyStartLine + relativeLine - 1
      const message = String(table.error.message).replace(
        new RegExp(`第 ${relativeLine} 行`, 'g'),
        `第 ${absoluteLine} 行`,
      )
      return { ok: false, error: { line: absoluteLine, message } }
    }
    return { ok: false, error: { line: scenarios.line, message: table.error.message } }
  }
  return { ok: true, meta: front.meta, sections, acs: table.acs, uses: table.uses }
}

// ---------------------------------------------------------------------------
// spec-v1 repository validation (shared by `probeSpecRepo` and `builtin:spec`)
// ---------------------------------------------------------------------------

/** Canonical JSON (object keys sorted recursively) used for stable digests. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** @param {string} text */
function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex')
}

/** @param {unknown} method */
export function methodDigestOf(method) {
  return sha256Hex(canonicalJson(method))
}

/**
 * Normalize a repository-relative POSIX path; empty string when the value is empty, absolute or escapes the repo.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeRepoRelative(raw) {
  const text = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
  if (!text || text.startsWith('/') || /^[A-Za-z]:/.test(text) || text.includes('\0')) return ''
  if (text.split('/').includes('..')) return ''
  return text
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isMissingError(error) {
  if (!error || typeof error !== 'object') return false
  if (/** @type {any} */ (error).code === 'ENOENT' || /** @type {any} */ (error).code === 'ENOTDIR') return true
  const message = error instanceof Error ? error.message : String(error)
  return /does not exist|exists on disk, but not in|Not a valid object name|Path .* does not exist|invalid object name/i.test(message)
}

/** @param {string} text @param {unknown} error */
function jsonErrorLine(text, error) {
  const message = error instanceof Error ? error.message : String(error)
  const lineMatch = /line (\d+)/i.exec(message)
  if (lineMatch) return Math.max(1, Number(lineMatch[1]))
  const posMatch = /position (\d+)/i.exec(message)
  if (posMatch) {
    const pos = Math.min(Number(posMatch[1]), String(text).length)
    return String(text).slice(0, pos).split('\n').length || 1
  }
  return 1
}

/** @param {string[]} gaps @param {Array<{file: string, line: number, message: string}>} errors */
function pushSpecIssue(gaps, errors, file, line, message) {
  gaps.push(`${file}${line > 0 ? ` 第 ${line} 行` : ''}：${message}`)
  errors.push({ file, line, message })
}

/** The scenario kind encoded in a spec-v1 id suffix (`-H01`, `-E-01`, `-INV-001`); undefined for legacy ids. */
export function scenarioKindOf(id) {
  const match = /(?:^|-)(INV|H|E)-?\d+$/i.exec(String(id ?? ''))
  return match ? match[1].toUpperCase() : undefined
}

/** The ten mandatory sections that are absent from a document (best effort, even when frontmatter is broken). */
function missingSpecSectionsOf(text, sectionAliases) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)
  const front = parseSpecFrontmatter(lines)
  const startIndex = front.ok ? front.closeIndex + 1 : 0
  const headings = specLevel2Headings(lines, startIndex)
  const matchers = specHeadingMatchers(sectionAliases)
  const found = new Set()
  for (const heading of headings) {
    const def = matchSpecSection(parseSpecHeadingTitle(heading.rawTitle), matchers)
    if (def) found.add(def.id)
  }
  return SPEC_SECTIONS.filter(def => !found.has(def.id)).map(def => def.id)
}

/** 1-based line of one frontmatter key, or 1 when unknown. */
function frontmatterLineOf(text, field) {
  const lines = String(text ?? '').split(/\r?\n/)
  if (!/^---\s*$/.test(lines[0] ?? '')) return 1
  for (let index = 1; index < lines.length; index += 1) {
    if (/^---\s*$/.test(lines[index])) break
    const trimmed = lines[index].trim()
    const colon = trimmed.indexOf(':')
    if (colon > 0 && trimmed.slice(0, colon).trim() === field) return index + 1
  }
  return 1
}

/** Best-effort frontmatter extraction: full parse when valid, lenient key scan when not. */
function specMetaOf(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)
  const front = parseSpecFrontmatter(lines)
  if (front.ok) return { ok: true, meta: front.meta }
  /** @type {Record<string, any>} */
  const meta = {}
  if (!/^---\s*$/.test(lines[0] ?? '')) return { ok: false, meta }
  for (let index = 1; index < lines.length; index += 1) {
    if (/^---\s*$/.test(lines[index])) break
    const match = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(lines[index].trim())
    if (!match) continue
    let value = stripYamlComment(match[2]).trim()
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1)
    }
    meta[match[1]] = value
  }
  return { ok: false, meta }
}

/** 1-based line of an AC row by id, or 1 when not found. */
function acLineOf(lines, id) {
  for (let index = 0; index < lines.length; index += 1) {
    if (!isRow(lines[index])) continue
    if (cellsOf(lines[index]).includes(id)) return index + 1
  }
  return 1
}

/** Local markdown link targets with their 1-based line, skipping fenced code and inline code spans. */
function localLinksOf(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const found = []
  let fence = null
  lines.forEach((line, index) => {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.length) fence = null
      return
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length }
      return
    }
    const masked = line.replace(/`+[^`]*`+/g, match => ' '.repeat(match.length))
    const ref = /^\s{0,3}\[[^\]]+\]:\s*(\S+)/.exec(masked)
    if (ref) found.push({ line: index + 1, target: ref[1].replace(/^<|>$/g, '') })
    const inline = /!?\[[^\]]*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+[^)]*)?\)/g
    let match
    while ((match = inline.exec(masked))) {
      found.push({ line: index + 1, target: match[1].replace(/^<|>$/g, '') })
    }
  })
  return found.filter(link => {
    const target = String(link.target ?? '').trim()
    if (!target || target.startsWith('#')) return false
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return false
    return true
  })
}

/**
 * Resolve one local link target relative to the document that holds it.
 * @param {string} fromRel repository-relative POSIX path of the containing SPEC
 * @param {string} target raw link target
 * @returns {{ skip: true } | { error: 'escape' } | { rel: string }}
 */
function resolveLocalLink(fromRel, target) {
  let decoded
  try {
    decoded = decodeURIComponent(String(target ?? '').trim())
  } catch {
    decoded = String(target ?? '').trim()
  }
  const clean = decoded.split('#')[0].split('?')[0]
  if (!clean) return { skip: true }
  if (clean.includes('\0') || clean.includes('\\')) return { error: 'escape' }
  if (/^[a-zA-Z]:/.test(clean)) return { error: 'escape' }
  const absolute = clean.startsWith('/')
  const stack = absolute ? [] : fromRel.split('/').slice(0, -1).filter(Boolean)
  for (const segment of clean.replace(/^\/+/, '').split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (!stack.length) return { error: 'escape' }
      stack.pop()
      continue
    }
    stack.push(segment)
  }
  if (!stack.length) return { skip: true }
  return { rel: stack.join('/') }
}

/** File-system view of a checkout rooted at `root`. */
function diskSource(root, specsRel) {
  const specsAbs = join(root, specsRel)
  return {
    async dirExists() {
      try {
        return (await stat(specsAbs)).isDirectory()
      } catch {
        return false
      }
    },
    async listFiles() {
      const files = []
      async function walk(absDir, relDir) {
        const entries = await readdir(absDir, { withFileTypes: true })
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue
          const abs = join(absDir, entry.name)
          const rel = relDir ? `${relDir}/${entry.name}` : entry.name
          if (entry.isDirectory()) await walk(abs, rel)
          else if (entry.isFile() && /\.md$/i.test(entry.name) && !IGNORED_FILES.has(entry.name.toLowerCase())) {
            files.push(rel)
          }
        }
      }
      await walk(specsAbs, specsRel)
      return files.sort()
    },
    async readFile(rel) {
      const abs = join(root, rel)
      const rootReal = await realpath(root)
      const targetReal = await realpath(abs)
      if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) {
        throw Object.assign(new Error(`路径越出仓库：${rel}`), { code: 'ESCAPE' })
      }
      return readFile(abs, 'utf8')
    },
    async linkExists(rel) {
      try {
        const rootReal = await realpath(root)
        const targetReal = await realpath(join(root, rel))
        if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) return false
        await stat(targetReal)
        return true
      } catch {
        return false
      }
    },
  }
}

/** Git-tree view of a committed ref (the integration branch), never the developer's working tree. */
function gitSource(root, ref, specsRel) {
  let allFilesPromise
  return {
    async dirExists() {
      try {
        const out = await git(['cat-file', '-t', `${ref}:${specsRel}`], root, { timeoutMs: 20_000 })
        return String(out).trim() === 'tree'
      } catch {
        return false
      }
    },
    async listFiles() {
      const out = await git(['ls-tree', '-r', '-z', ref, '--', specsRel], root, { trim: false, timeoutMs: 20_000 })
      const files = []
      for (const entry of String(out ?? '').split('\0').filter(Boolean)) {
        const tab = entry.indexOf('\t')
        if (tab < 0) continue
        const meta = entry.slice(0, tab).trim().split(/\s+/)
        if (meta[1] !== 'blob' || meta[0] === '120000') continue
        const path = entry.slice(tab + 1)
        const base = path.slice(path.lastIndexOf('/') + 1)
        if (!/\.md$/i.test(base) || IGNORED_FILES.has(base.toLowerCase())) continue
        files.push(path)
      }
      return files.sort()
    },
    async readFile(rel) {
      return git(['show', `${ref}:${rel}`], root, { trim: false, timeoutMs: 20_000 })
    },
    async linkExists(rel) {
      if (!allFilesPromise) {
        allFilesPromise = git(['ls-tree', '-r', '-z', '--name-only', ref], root, { trim: false, timeoutMs: 30_000 })
          .then(out => new Set(String(out ?? '').split('\0').filter(Boolean)))
          .catch(() => new Set())
      }
      const all = await allFilesPromise
      if (all.has(rel)) return true
      const prefix = `${rel}/`
      for (const file of all) if (file.startsWith(prefix)) return true
      return false
    },
  }
}

/**
 * Validate one spec-v1 repository view and build its compliance report. Shared by the probe and `builtin:spec` so
 * the two cannot drift. Never throws for malformed repository content.
 *
 * @param {object} options
 * @param {string} options.root
 * @param {{ dirExists(): Promise<boolean>, listFiles(): Promise<string[]>, readFile(rel: string): Promise<string>, linkExists(rel: string): Promise<boolean> }} options.source
 * @param {string} options.specsRel
 * @param {string} options.registryRel
 * @param {string|RegExp} [options.idPattern]
 * @param {string[]} [options.requireKinds]
 * @param {Record<string, string|string[]>} [options.sectionAliases]
 * @param {Array<{file: string, line: number, message: string}>} [options.initialErrors]
 */
async function validateSpecV1Core({ root, source, specsRel, registryRel, idPattern, requireKinds, sectionAliases, initialErrors }) {
  const gaps = []
  const errors = []
  for (const error of initialErrors ?? []) pushSpecIssue(gaps, errors, error.file, error.line, error.message)

  let dirExists = false
  try {
    dirExists = await source.dirExists()
  } catch {
    dirExists = false
  }
  if (!dirExists) pushSpecIssue(gaps, errors, specsRel, 0, '没有用例规格目录')

  let files = []
  if (dirExists) {
    try {
      files = (await source.listFiles()).slice().sort()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushSpecIssue(gaps, errors, specsRel, 0, `无法读取规格目录：${message}`)
    }
  }
  if (dirExists && !files.length) pushSpecIssue(gaps, errors, specsRel, 0, '目录里没有规格文件')

  let registryText = null
  let registryMissing = false
  try {
    registryText = await source.readFile(registryRel)
  } catch (error) {
    if (isMissingError(error)) {
      registryMissing = true
      pushSpecIssue(gaps, errors, registryRel, 0, `缺少 registry：${registryRel}`)
    } else {
      const message = error instanceof Error ? error.message : String(error)
      pushSpecIssue(gaps, errors, registryRel, 0, `无法读取 registry：${message}`)
    }
  }

  /** @type {Record<string, string>} */
  const rawTexts = {}
  /** @type {any[]} */
  const specs = []
  /** @type {any[]} */
  const acs = []
  /** @type {any[]} */
  const uses = []

  // Registry parse + structural validation.
  let parsedRegistry = null
  let registryUsable = false
  /** @type {Array<{ specId: string, path: string, version: string, status: string, ownership: string, supersedes: string[] }>} */
  const registryEntries = []
  const entryByPath = new Map()
  if (registryText !== null) {
    let parsed
    try {
      parsed = JSON.parse(registryText)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const line = jsonErrorLine(registryText, error)
      pushSpecIssue(gaps, errors, registryRel, line, `registry JSON 解析失败：${message}`)
    }
    if (parsed !== undefined) {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        pushSpecIssue(gaps, errors, registryRel, 1, 'registry 必须是对象')
      } else {
        parsedRegistry = parsed
        if (parsed.protocol !== METHOD_PROTOCOL) {
          pushSpecIssue(gaps, errors, registryRel, 1,
            `registry protocol 必须是 ${METHOD_PROTOCOL}（实际：${String(parsed.protocol)}）`)
        }
        if (!Array.isArray(parsed.specs)) {
          pushSpecIssue(gaps, errors, registryRel, 1, 'registry.specs 必须是数组')
        } else {
          registryUsable = parsed.protocol === METHOD_PROTOCOL
          const filesSet = new Set(files)
          const seenIds = new Set()
          const seenPaths = new Set()
          const seenOwnership = new Set()
          parsed.specs.forEach((entry, index) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
              pushSpecIssue(gaps, errors, registryRel, 1, `registry 条目[${index}] 必须是对象`)
              return
            }
            let valid = true
            for (const field of ['spec_id', 'path', 'version', 'status', 'ownership']) {
              if (typeof entry[field] !== 'string' || !entry[field].trim()) {
                pushSpecIssue(gaps, errors, registryRel, 1, `registry 条目[${index}] 缺少有效字段：${field}`)
                valid = false
              }
            }
            if (typeof entry.status === 'string' && entry.status.trim() && !SPEC_STATUSES.includes(entry.status)) {
              pushSpecIssue(gaps, errors, registryRel, 1,
                `registry 条目[${index}] 的 status 非法：${entry.status}（仅允许 Draft / Ready / Superseded）`)
              valid = false
            }
            let supersedes = []
            if (entry.supersedes !== undefined) {
              if (!Array.isArray(entry.supersedes) || !entry.supersedes.every(item => typeof item === 'string')) {
                pushSpecIssue(gaps, errors, registryRel, 1, `registry 条目[${index}] 的 supersedes 必须是字符串数组`)
                valid = false
              } else {
                supersedes = entry.supersedes
              }
            }
            const rawPath = typeof entry.path === 'string' ? entry.path.trim() : ''
            const normalizedPath = normalizeRepoRelative(rawPath)
            if (rawPath && !normalizedPath) {
              pushSpecIssue(gaps, errors, registryRel, 1,
                `registry 条目[${index}] 的 path 不合法（必须是仓库内相对路径）：${rawPath}`)
              valid = false
            }
            if (!valid || !normalizedPath) return
            const record = {
              specId: entry.spec_id.trim(),
              path: normalizedPath,
              version: entry.version.trim(),
              status: entry.status.trim(),
              ownership: entry.ownership.trim(),
              supersedes,
            }
            if (seenIds.has(record.specId)) {
              pushSpecIssue(gaps, errors, registryRel, 1, `registry 中 spec_id 重复：${record.specId}`)
            }
            seenIds.add(record.specId)
            if (seenPaths.has(record.path)) {
              pushSpecIssue(gaps, errors, registryRel, 1, `registry 中 path 重复：${record.path}`)
            }
            seenPaths.add(record.path)
            if (seenOwnership.has(record.ownership)) {
              pushSpecIssue(gaps, errors, registryRel, 1, `registry 中 ownership 重复：${record.ownership}`)
            }
            seenOwnership.add(record.ownership)
            if (!filesSet.has(record.path)) {
              pushSpecIssue(gaps, errors, registryRel, 1,
                `registry 条目 ${record.specId} 的 path 不存在或不在规格目录内：${record.path}`)
            }
            registryEntries.push(record)
            entryByPath.set(record.path, record)
          })
        }
      }
    }
  }

  // Per-file validation (deterministic by sorted repo-relative path).
  /** @type {Array<{ rel: string, meta: Record<string, any>, frontOk: boolean, text: string, entry: any }>} */
  const fileResults = []
  /** @type {Array<{ id: string, file: string, line: number }>} */
  const acRecords = []
  for (const rel of files) {
    let text
    try {
      text = await source.readFile(rel)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pushSpecIssue(gaps, errors, rel, 0, `读取失败：${message}`)
      specs.push({ specId: '', version: '', status: '', ownership: '', path: rel, acCount: 0, risk: 'L',
        missingSections: SPEC_SECTIONS.map(def => def.id) })
      continue
    }
    rawTexts[rel] = text
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
    const metaInfo = specMetaOf(text)
    const meta = metaInfo.meta
    const missingSections = missingSpecSectionsOf(text, sectionAliases)
    /** @type {any} */ let outcome
    try {
      outcome = parseSpecDoc(text, {
        ...(idPattern !== undefined ? { idPattern } : {}),
        ...(sectionAliases ? { sectionAliases } : {}),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      outcome = { ok: false, error: { line: 1, message } }
    }
    const entry = entryByPath.get(rel)
    const fileAcs = outcome.ok ? outcome.acs : []
    const specRecord = {
      specId: typeof meta.spec_id === 'string' ? meta.spec_id : '',
      version: typeof meta.version === 'string' ? meta.version : '',
      status: typeof meta.status === 'string' ? meta.status : '',
      ownership: typeof meta.ownership === 'string' ? meta.ownership : '',
      path: rel,
      acCount: fileAcs.length,
      risk: typeof meta.risk === 'string' && SPEC_RISKS.includes(meta.risk) ? meta.risk : 'L',
      missingSections,
    }
    specs.push(specRecord)
    if (!outcome.ok) {
      pushSpecIssue(gaps, errors, rel, outcome.error.line, outcome.error.message)
    } else {
      acs.push(...outcome.acs)
      uses.push(...outcome.uses)
      const scenariosLine = outcome.sections?.scenarios?.line ?? 1
      for (const ac of outcome.acs) acRecords.push({ id: ac.id, file: rel, line: acLineOf(lines, ac.id) })
      if (outcome.acs.length < 5) {
        pushSpecIssue(gaps, errors, rel, scenariosLine, `只有 ${outcome.acs.length} 条 AC（少于 5 条）`)
      }
      if (!outcome.acs.some(ac => ac.evidence === '人工')) {
        pushSpecIssue(gaps, errors, rel, scenariosLine, '缺少「人工」类 AC')
      }
      const present = new Set(outcome.acs.map(ac => scenarioKindOf(ac.id)).filter(Boolean))
      for (const kind of requireKinds ?? []) {
        if (!present.has(String(kind).toUpperCase())) {
          pushSpecIssue(gaps, errors, rel, scenariosLine, `缺少 ${kind} 类型场景`)
        }
      }
    }

    // Registry <-> frontmatter consistency (only when the frontmatter itself parsed).
    if (registryUsable) {
      if (entry) {
        if (metaInfo.ok) {
          const pairs = [
            ['spec_id', 'specId'],
            ['version', 'version'],
            ['status', 'status'],
            ['ownership', 'ownership'],
          ]
          for (const [field, prop] of pairs) {
            const frontValue = String(meta[field] ?? '')
            if (frontValue !== entry[prop]) {
              const line = frontmatterLineOf(text, field)
              pushSpecIssue(gaps, errors, rel, line,
                `frontmatter ${field} 与 registry 不一致（registry: ${entry[prop]}，frontmatter: ${frontValue}）`)
            }
          }
        }
      } else {
        pushSpecIssue(gaps, errors, rel, 1, '未在 registry 登记')
      }
    }

    // Local markdown links.
    const seenLinks = new Set()
    for (const link of localLinksOf(text)) {
      const key = `${link.line}\0${link.target}`
      if (seenLinks.has(key)) continue
      seenLinks.add(key)
      const resolved = resolveLocalLink(rel, link.target)
      if ('skip' in resolved) continue
      if ('error' in resolved) {
        pushSpecIssue(gaps, errors, rel, link.line, `本地链接越出仓库：${link.target}`)
        continue
      }
      let exists = false
      try {
        exists = await source.linkExists(resolved.rel)
      } catch {
        exists = false
      }
      if (!exists) pushSpecIssue(gaps, errors, rel, link.line, `本地链接失效：${link.target}`)
    }

    fileResults.push({ rel, meta, frontOk: metaInfo.ok, text, entry })
  }

  // Cross-file: scenario ids are globally unique.
  const seenAcIds = new Map()
  for (const record of acRecords) {
    const first = seenAcIds.get(record.id)
    if (first) {
      pushSpecIssue(gaps, errors, record.file, record.line,
        `场景 ID 重复：${record.id}（已出现在 ${first.file} 第 ${first.line} 行）`)
      continue
    }
    seenAcIds.set(record.id, { file: record.file, line: record.line })
  }

  // Cross-file: ownership is unique across frontmatter.
  const seenOwnership = new Map()
  for (const result of fileResults) {
    if (!result.frontOk) continue
    const ownership = typeof result.meta.ownership === 'string' ? result.meta.ownership : ''
    if (!ownership) continue
    const first = seenOwnership.get(ownership)
    if (first) {
      const line = frontmatterLineOf(result.text, 'ownership')
      pushSpecIssue(gaps, errors, result.rel, line,
        `ownership 重复：${ownership}（与 ${first.file} 重复）`)
      continue
    }
    seenOwnership.set(ownership, { file: result.rel })
  }

  // Cross-file: every Superseded SPEC has a non-superseded replacement that lists it in `supersedes`.
  const specRecords = fileResults.map(result => {
    const metaId = typeof result.meta.spec_id === 'string' ? result.meta.spec_id : ''
    const metaStatus = typeof result.meta.status === 'string' ? result.meta.status : ''
    const metaSupersedes = Array.isArray(result.meta.supersedes) ? result.meta.supersedes.filter(item => typeof item === 'string') : []
    const supersedes = new Set([...metaSupersedes, ...(result.entry?.supersedes ?? [])])
    return {
      file: result.rel,
      text: result.text,
      id: metaId || result.entry?.specId || '',
      status: metaStatus || result.entry?.status || '',
      superseded: metaStatus === 'Superseded' || result.entry?.status === 'Superseded',
      supersedes: [...supersedes],
    }
  })
  for (const spec of specRecords) {
    if (!spec.superseded || !spec.id) continue
    const replaced = specRecords.some(other => other !== spec && other.id !== spec.id
      && other.status !== 'Superseded' && other.supersedes.includes(spec.id))
    if (!replaced) {
      const line = frontmatterLineOf(spec.text, 'status')
      pushSpecIssue(gaps, errors, spec.file, line,
        `Superseded 缺少替代者（没有其他非 Superseded SPEC 声明 supersedes: ${spec.id}）`)
    }
  }

  const hasContent = files.length > 0 || registryText !== null
  let digest = ''
  if (hasContent) {
    const hash = createHash('sha256')
    hash.update('spec-v1\n')
    for (const rel of files) {
      hash.update(rel)
      hash.update('\n')
      hash.update(rawTexts[rel] ?? '')
      hash.update('\n')
    }
    hash.update(registryRel)
    hash.update('\n')
    if (parsedRegistry && typeof parsedRegistry === 'object') hash.update(canonicalJson(parsedRegistry))
    else hash.update(registryText ?? '')
    hash.update('\n')
    digest = hash.digest('hex')
  }

  const hasProblems = gaps.length > 0 || errors.length > 0
  const level = !hasContent ? 'none' : hasProblems ? 'draft' : 'complete'
  return { level, specs, acCount: acs.length, acs, acRecords, uses, digest, gaps, errors, registryEntries }
}

/**
 * Run the shared spec-v1 validation against a checkout on disk (used by `builtin:spec` and tests).
 * @param {{ root?: string, specsPath?: string, registry?: string, idPattern?: string|RegExp,
 *   requireKinds?: string[], sectionAliases?: Record<string, string|string[]> }} [options]
 */
export async function validateSpecV1Tree(options = {}) {
  const root = String(options.root ?? '').trim()
  const specsRel = normalizeRepoRelative(options.specsPath ?? METHOD.specs.dir)
  const registryRel = normalizeRepoRelative(options.registry ?? METHOD.specs.registry)
  const idPattern = typeof options.idPattern === 'string' && options.idPattern.trim()
    ? options.idPattern.trim() : undefined
  if (!root) return { level: 'none', specs: [], acCount: 0, acs: [], uses: [], digest: '',
    gaps: ['仓库路径为空'], errors: [{ file: 'live.json', line: 0, message: '仓库路径为空' }] }
  if (!specsRel) return { level: 'none', specs: [], acCount: 0, acs: [], uses: [], digest: '',
    gaps: [`specs.path 不合法：${String(options.specsPath ?? '')}`],
    errors: [{ file: 'live.json', line: 0, message: 'specs.path 不合法' }] }
  if (!registryRel) return { level: 'none', specs: [], acCount: 0, acs: [], uses: [], digest: '',
    gaps: [`specs.registry 不合法：${String(options.registry ?? '')}`],
    errors: [{ file: 'live.json', line: 0, message: 'specs.registry 不合法' }] }
  const source = diskSource(root, specsRel)
  return validateSpecV1Core({
    root,
    source,
    specsRel,
    registryRel,
    idPattern,
    requireKinds: options.requireKinds ?? METHOD.scenarios.requireKinds,
    sectionAliases: options.sectionAliases,
  })
}

/** The spec-v1 `probeSpecRepo` branch: git-ref first (with ref-sha cache), checkout fallback. Never throws. */
async function probeSpecV1(repo) {
  const methodState = methodStateOf(repo, repo?.specs)
  const method = methodState.method
  const methodErrors = methodState.errors
  const methodProfile = method.profile
  const methodDigest = methodDigestOf(method)
  const root = String(repo?.repo ?? '').trim()
  const effectiveSpecs = isMethodObject(method?.specs) ? method.specs : {}
  const specsRaw = typeof effectiveSpecs.dir === 'string' && effectiveSpecs.dir.trim()
    ? effectiveSpecs.dir.trim()
    : (typeof repo?.specs?.path === 'string' && repo.specs.path.trim() ? repo.specs.path.trim() : METHOD.specs.dir)
  const registryRaw = typeof effectiveSpecs.registry === 'string' && effectiveSpecs.registry.trim()
    ? effectiveSpecs.registry.trim()
    : (typeof repo?.specs?.registry === 'string' && repo.specs.registry.trim() ? repo.specs.registry.trim() : METHOD.specs.registry)
  const specsRel = normalizeRepoRelative(specsRaw)
  const registryRel = normalizeRepoRelative(registryRaw)
  const specsPath = root && specsRel ? join(root, specsRel) : ''
  const registryPath = root && registryRel ? join(root, registryRel) : ''
  const idPattern = typeof repo?.specs?.idPattern === 'string' && repo.specs.idPattern.trim()
    ? repo.specs.idPattern.trim() : undefined
  const requireKinds = Array.isArray(method.scenarios?.requireKinds)
    ? method.scenarios.requireKinds.map(String) : METHOD.scenarios.requireKinds
  const methodIdPattern = method.scenarios?.idPattern && method.scenarios.idPattern !== METHOD.scenarios.idPattern
    ? method.scenarios.idPattern : undefined
  const specIdPattern = idPattern ?? methodIdPattern
  const base = {
    level: 'none',
    kind: 'spec-v1',
    specsPath,
    registryPath,
    specs: [],
    acCount: 0,
    acs: [],
    uses: [],
    digest: '',
    gaps: [],
    error: null,
    methodProfile,
    methodDigest,
  }
  const configErrors = [...methodErrors]
  if (!root) configErrors.push({ file: 'live.json', line: 0, message: '仓库路径为空' })
  else if (!specsRel) configErrors.push({ file: 'live.json', line: 0, message: `specs.path 不合法：${specsRaw}` })
  else if (!registryRel) configErrors.push({ file: 'live.json', line: 0, message: `specs.registry 不合法：${registryRaw}` })
  if (configErrors.length) {
    const gaps = configErrors.map(error => `${error.file}：${error.message}`)
    return { ...base, gaps, error: configErrors[0] }
  }
  const target = await integrationRefOf(repo, method)
  if (target) {
    const key = [target.root, 'spec-v1', specsRel, registryRel, String(idPattern ?? ''), methodDigest, target.ref].join('\0')
    const cached = cachedGitProbe(key, target.sha)
    if (cached) return cached
    const outcome = await validateSpecV1Core({
      root,
      source: gitSource(target.root, target.ref, specsRel),
      specsRel,
      registryRel,
      idPattern: specIdPattern,
      requireKinds,
    })
    const result = {
      ...base,
      level: outcome.level,
      specs: outcome.specs,
      acCount: outcome.acCount,
      acs: outcome.acs,
      uses: outcome.uses,
      digest: outcome.digest,
      gaps: outcome.gaps,
      error: outcome.errors[0] ?? null,
    }
    cacheGitProbe(key, target.sha, result)
    return result
  }
  const outcome = await validateSpecV1Core({
    root,
    source: diskSource(root, specsRel),
    specsRel,
    registryRel,
    idPattern: specIdPattern,
    requireKinds,
  })
  return {
    ...base,
    level: outcome.level,
    specs: outcome.specs,
    acCount: outcome.acCount,
    acs: outcome.acs,
    uses: outcome.uses,
    digest: outcome.digest,
    gaps: outcome.gaps,
    error: outcome.errors[0] ?? null,
  }
}
