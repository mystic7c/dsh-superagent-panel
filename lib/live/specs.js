/**
 * Use-case / AC specification parsing (`docs/specs/use-cases/*.md`).
 *
 * One acceptance table is the contract a Goal converges on: 编号|标题|场景|动作|预期|证据类型. Parsing is pure and
 * line-addressed — a malformed table is reported with the line that broke it (docs/reference/goal-contract.md), never silently
 * treated as "no specification". `probeSpecRepo` is the one place that touches the file system, and it never throws:
 * a missing directory or unreadable file is a level/gaps answer the panel can render.
 */
import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { git } from './repo.js'

/** Evidence kinds an AC row may name, in display order. */
export const EVIDENCE_TYPES = ['单测', '契约', 'UAT', '人工']

/** Default AC id rule: one or more upper-case segments before the numeric suffix (`AC-ORD-001`, `AC-AGENT-DEL-001`). */
export const DEFAULT_ID_PATTERN_SOURCE = '^AC-[A-Z0-9]+(?:-[A-Z0-9]+)*-\\d+$'
const DEFAULT_ID_PATTERN = new RegExp(DEFAULT_ID_PATTERN_SOURCE, 'i')
const DEFAULT_SPECS_DIR = 'docs/specs/use-cases'
const IGNORED_FILES = new Set(['readme.md'])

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

/** Resolve one repository's spec directory: the local checkout (`repo.repo`) + the configured relative path. */
export function specsDirOf(repo) {
  const root = String(repo?.repo ?? '').trim()
  const relative = typeof repo?.specs?.path === 'string' && repo.specs.path.trim()
    ? repo.specs.path.trim() : DEFAULT_SPECS_DIR
  return root ? join(root, relative) : ''
}

/** Repository-relative spec directory (forward slashes); empty when it is absolute or escapes the repository. */
function specsRelDirOf(repo) {
  const raw = typeof repo?.specs?.path === 'string' && repo.specs.path.trim() ? repo.specs.path.trim() : DEFAULT_SPECS_DIR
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
async function integrationRefOf(repo) {
  const root = String(repo?.repo ?? '').trim()
  const relDir = specsRelDirOf(repo)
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
  const specsPath = specsDirOf(repo)
  const base = { level: 'none', specsPath, acCount: 0, error: null, gaps: [], digest: '', files: [] }
  // `specs: null` is the explicit "spec parsing disabled" value written by the repo editor.
  if (repo?.specs === null) return { ...base, gaps: ['规格解析已关闭'] }
  if (!specsPath) return { ...base, gaps: ['仓库路径为空'] }
  const idPattern = repo?.specs?.idPattern
  const target = await integrationRefOf(repo)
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
