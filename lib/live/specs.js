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
import { METHOD } from '../method/sa-method.v1.js'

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
const DEFAULT_SPEC_V1_ID_PATTERN = `${METHOD.scenarios.idPattern}|^[A-Z0-9]+(?:-[A-Z0-9]+)*-(?:H|E)\\d+$`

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
