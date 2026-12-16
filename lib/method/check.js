import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, posix, resolve, sep } from 'node:path'
import { METHOD, validateMethodOverride, resolveEffectiveMethod } from './sa-method.v1.js'
import { DEFAULT_SPEC_V1_ID_PATTERN, methodDigestOf, scenarioKindOf, validateSpecV1Tree } from '../live/specs.js'
import { parseGateAcResults } from '../live/gate-evidence.js'

const FRAGMENT_TYPES = ['breaking', 'feat', 'fix', 'perf', 'docs', 'chore']
const SOURCE_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx'])
const SOURCE_TRY_EXTS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']
const MAX_SCAN_BYTES = 2 * 1024 * 1024
const MAX_LIST = 200

/** @typedef {{ file: string, line: number, message: string }} RawDiagnostic */
/** @typedef {{ file: string, line: number, message: string, text: string }} Diagnostic */

/** Sort, dedupe and format diagnostics so every check has deterministic `file:line` text. */
function finalizeDiagnostics(list) {
  /** @type {Map<string, RawDiagnostic>} */
  const unique = new Map()
  for (const item of list) {
    if (!item || typeof item.message !== 'string') continue
    const file = normalizeRel(String(item.file ?? 'live.json')) || 'live.json'
    const line = Number.isFinite(Number(item.line)) ? Math.max(0, Math.floor(Number(item.line))) : 0
    unique.set(`${file}\0${line}\0${item.message}`, { file, line, message: item.message })
  }
  return [...unique.values()]
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.message.localeCompare(b.message))
    .map(item => ({ ...item, text: `${item.file}:${item.line}: ${item.message}` }))
}

/** POSIX-normalize a repository-relative path; empty when it escapes or is absolute. */
function normalizeRel(raw) {
  const text = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
  if (!text || text.startsWith('/') || /^[A-Za-z]:/.test(text) || text.includes('\0')) return ''
  if (text.split('/').includes('..')) return ''
  return text
}

/** Compile a repository-relative glob (`**`, `*`, `?`) into an anchored RegExp. */
function globToRegExp(pattern) {
  const source = String(pattern ?? '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '')
  let out = ''
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index]
    if (ch === '*') {
      if (source[index + 1] === '*') {
        index += 1
        if (source[index + 1] === '/') {
          index += 1
          out += '(?:.*/)?'
        } else out += '.*'
      } else out += '[^/]*'
    } else if (ch === '?') out += '[^/]'
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`)
}

const matchesAnyGlob = (value, globs) => (globs ?? []).some(glob => globToRegExp(glob).test(value))

/**
 * Recursively list regular files under root (skips symlinks and .git/node_modules), sorted POSIX-relative.
 * @param {string} root
 * @param {{ ignoreDirs?: string[], filter?: (rel: string) => boolean }} [options]
 */
async function walkFiles(root, { ignoreDirs = ['.git', 'node_modules'], filter = () => true } = {}) {
  /** @type {string[]} */
  const out = []
  async function visit(dirAbs, relPrefix) {
    let entries
    try { entries = await readdir(dirAbs, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (ignoreDirs.includes(entry.name)) continue
        await visit(join(dirAbs, entry.name), rel)
      } else if (entry.isFile() && filter(rel)) out.push(rel)
    }
  }
  await visit(root, '')
  return out.sort((a, b) => a.localeCompare(b))
}

/** True when the real path of `candidate` stays under the real path of `root` (symlink-safe boundary check). */
async function realInside(root, candidate) {
  let realRoot
  try { realRoot = await realpath(root) } catch { return false }
  let current = resolve(candidate)
  const suffix = []
  for (;;) {
    try {
      const real = await realpath(current)
      const full = suffix.length ? join(real, ...suffix) : real
      return full === realRoot || full.startsWith(`${realRoot}${sep}`)
    } catch {
      const parent = dirname(current)
      if (parent === current) return false
      suffix.unshift(basename(current))
      current = parent
    }
  }
}

/**
 * Resolve the effective method for a check call, reporting invalid config instead of throwing.
 * @param {any} options
 * @param {{ defaultSpecs?: any, field?: string }} [prep]
 */
function prepareMethod(options, { defaultSpecs, field = 'method' } = {}) {
  const root = String(options.root ?? '').trim()
  /** @type {RawDiagnostic[]} */
  const diagnostics = []
  let method = METHOD
  if (options.method !== undefined) {
    const raw = options.method
    const isPlain = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    // Executor callers pass the already-resolved effective method (full defaults); it must not be re-validated as a
    // repo override (which only accepts a subset of keys).
    const isEffective = isPlain && raw.protocol === METHOD.protocol && typeof raw.profile === 'string'
      && raw.specs !== undefined && raw.scenarios && typeof raw.scenarios === 'object'
      && raw.checks && typeof raw.checks === 'object' && raw.architecture && typeof raw.architecture === 'object'
    if (isEffective) {
      method = raw
    } else {
    const candidate = isPlain
      ? Object.fromEntries(['protocol', 'profile', 'paths', 'checks', 'risk', 'mode', 'scenarios', 'architecture', 'evidence']
        .filter(key => Object.prototype.hasOwnProperty.call(raw, key))
        .map(key => [key, raw[key]]))
      : raw
    const validated = validateMethodOverride(candidate, { scope: 'repo', field })
    if ('errors' in validated) {
      for (const error of validated.errors) {
        diagnostics.push({
          file: 'live.json',
          line: 0,
          message: `方法配置非法：${error.field ? `${error.field}：` : ''}${error.message}`,
        })
      }
    } else {
      const rawSpecs = isPlain ? raw.specs : undefined
      let specs = rawSpecs === undefined ? defaultSpecs : rawSpecs
      if (specs !== null && specs && typeof specs === 'object' && !Array.isArray(specs)) {
        const copy = { ...specs }
        if (copy.path === undefined && typeof copy.dir === 'string') copy.path = copy.dir
        specs = copy
      }
      method = resolveEffectiveMethod({ repo: validated.value, specs })
    }
    }
  }
  if (!root && !diagnostics.length) {
    diagnostics.push({ file: 'live.json', line: 0, message: '仓库路径为空' })
  }
  return { root, method, diagnostics }
}

function resultOf(check, method, diagnostics, extra = {}) {
  const list = finalizeDiagnostics(diagnostics)
  return {
    ok: list.length === 0,
    check,
    diagnostics: list,
    methodProfile: method.profile,
    methodDigest: methodDigestOf(method),
    ...extra,
  }
}

function skippedResult(check, method, skipReason, extra = {}) {
  return {
    ok: true,
    check,
    diagnostics: [],
    skipped: true,
    skipReason,
    methodProfile: method.profile,
    methodDigest: methodDigestOf(method),
    ...extra,
  }
}

/**
 * `builtin:spec` — pure spec-v1 repository check. Validates the registry, frontmatter, sections, AC table, global
 * scenario ids, Superseded replacements, ownership uniqueness and local links, returning `file:line` diagnostics
 * instead of throwing. Shares the probe's validation core so both sides cannot drift.
 *
 * @param {{ root?: string, method?: Record<string, any> }} [options]
 */
export async function checkSpec(options = {}) {
  const prepared = prepareMethod(options, { defaultSpecs: { kind: 'spec-v1' } })
  const { root, method } = prepared
  const diagnostics = [...prepared.diagnostics]
  if (method.specs?.kind !== 'spec-v1') {
    diagnostics.push({ file: 'live.json', line: 0, message: 'builtin:spec 只适用于 specs.kind 为 spec-v1 的仓库' })
  } else if (!diagnostics.length) {
    try {
      const idPattern = method.scenarios?.idPattern && method.scenarios.idPattern !== METHOD.scenarios.idPattern
        ? method.scenarios.idPattern : undefined
      const outcome = await validateSpecV1Tree({
        root,
        specsPath: method.specs.dir,
        registry: method.specs.registry,
        ...(idPattern ? { idPattern } : {}),
        requireKinds: Array.isArray(method.scenarios?.requireKinds) ? method.scenarios.requireKinds : undefined,
      })
      for (const error of outcome.errors) diagnostics.push(error)
    } catch (error) {
      diagnostics.push({ file: 'live.json', line: 0, message: `builtin:spec 执行失败：${error instanceof Error ? error.message : String(error)}` })
    }
  }
  return resultOf('builtin:spec', method, diagnostics)
}

/**
 * `builtin:trace` — every spec-v1 scenario id must be referenced by a test/check file matched by
 * `method.scenarios.testGlobs` or by a declared gate's `acResults`; unknown ids fail. Reports a coverage table.
 *
 * @param {{ root?: string, method?: Record<string, any>, gateResults?: any[], declaredGates?: string[] }} [options]
 */
export async function checkTrace(options = {}) {
  const prepared = prepareMethod(options, { defaultSpecs: METHOD.specs })
  const { root, method } = prepared
  const diagnostics = [...prepared.diagnostics]
  const emptyExtra = { coverage: [], uncovered: [], unknown: [] }
  if (method.specs?.kind !== 'spec-v1') {
    if (!diagnostics.length) return skippedResult('builtin:trace', method, 'builtin:trace 仅适用于 spec-v1 仓库', emptyExtra)
    return resultOf('builtin:trace', method, diagnostics, emptyExtra)
  }
  if (diagnostics.length) return resultOf('builtin:trace', method, diagnostics, emptyExtra)
  try {
    const customIdPattern = typeof method.scenarios?.idPattern === 'string' && method.scenarios.idPattern.trim()
      && method.scenarios.idPattern.trim() !== METHOD.scenarios.idPattern
      ? method.scenarios.idPattern.trim() : ''
    const idPatternText = customIdPattern || DEFAULT_SPEC_V1_ID_PATTERN
    let idRegex
    try { idRegex = new RegExp(idPatternText) } catch (error) {
      diagnostics.push({ file: 'live.json', line: 0, message: `scenarios.idPattern 不是合法正则：${error instanceof Error ? error.message : String(error)}` })
      return resultOf('builtin:trace', method, diagnostics, emptyExtra)
    }
    const outcome = await validateSpecV1Tree({
      root,
      specsPath: method.specs.dir,
      registry: method.specs.registry,
      idPattern: customIdPattern || undefined,
      requireKinds: Array.isArray(method.scenarios?.requireKinds) ? method.scenarios.requireKinds : undefined,
    })
    if (outcome.errors.length) {
      for (const error of outcome.errors) diagnostics.push(error)
      return resultOf('builtin:trace', method, diagnostics, emptyExtra)
    }
    const records = Array.isArray(outcome.acRecords) ? outcome.acRecords : []
    const scenarios = records
      .map(record => ({ id: record.id, file: normalizeRel(record.file), line: record.line }))
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.id.localeCompare(b.id))
    /** @type {Map<string, { id: string, file: string, line: number }>} */
    const scenarioById = new Map()
    for (const scenario of scenarios) if (!scenarioById.has(scenario.id)) scenarioById.set(scenario.id, scenario)
    /** @type {Map<string, Set<string>>} */
    const sources = new Map([...scenarioById.keys()].map(id => [id, new Set()]))
    /** @type {Map<string, { id: string, file: string, line: number }>} */
    const unknown = new Map()

    const recordToken = (token, file, line, source) => {
      if (!idRegex.test(token)) return
      if (scenarioById.has(token)) {
        sources.get(token)?.add(source)
        return
      }
      const key = `${token}\0${file}\0${line}`
      if (!unknown.has(key)) unknown.set(key, { id: token, file, line })
    }

    const globs = Array.isArray(method.scenarios?.testGlobs) ? method.scenarios.testGlobs : []
    if (globs.length) {
      const matchers = globs.map(globToRegExp)
      const files = await walkFiles(root, { filter: rel => matchers.some(matcher => matcher.test(rel)) })
      for (const rel of files) {
        const abs = join(root, rel)
        let info
        try { info = await stat(abs) } catch { continue }
        if (!info.isFile()) continue
        if (info.size > MAX_SCAN_BYTES) {
          diagnostics.push({ file: rel, line: 0, message: `文件超过 ${MAX_SCAN_BYTES} 字节上限，builtin:trace 未扫描` })
          continue
        }
        let content
        try { content = await readFile(abs, 'utf8') } catch (error) {
          diagnostics.push({ file: rel, line: 0, message: `读取测试文件失败：${error instanceof Error ? error.message : String(error)}` })
          continue
        }
        const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/)
        for (const [index, line] of lines.entries()) {
          for (const match of line.matchAll(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+/g)) {
            recordToken(match[0], rel, index + 1, `${rel}:${index + 1}`)
          }
        }
      }
    }

    const declared = new Set(Array.isArray(options.declaredGates)
      ? options.declaredGates.map(String) : [])
    for (const gate of Array.isArray(options.gateResults) ? options.gateResults : []) {
      if (!gate || typeof gate !== 'object') continue
      const name = String(gate.name ?? '')
      if (!name) continue
      const declaredHere = Array.isArray(gate.acIds) && gate.acIds.length > 0
      if (!declaredHere && !declared.has(name)) continue
      const parsed = parseGateAcResults(String(gate.output ?? ''))
      if (parsed.error) continue
      for (const row of parsed.results) {
        const id = String(row?.acId ?? '').trim().toUpperCase()
        if (!id) continue
        recordToken(id, `gate:${name}`, 0, `gate:${name}`)
      }
    }

    const coverage = []
    const uncovered = []
    for (const scenario of scenarios) {
      if (coverage.some(item => item.id === scenario.id)) continue
      const found = [...(sources.get(scenario.id) ?? [])].sort((a, b) => a.localeCompare(b))
      const covered = found.length > 0
      coverage.push({
        id: scenario.id,
        kind: scenarioKindOf(scenario.id) ?? '',
        covered,
        sources: found,
      })
      if (!covered) {
        uncovered.push(scenario.id)
        diagnostics.push({
          file: scenario.file,
          line: scenario.line,
          message: `场景未覆盖：${scenario.id}`,
        })
      }
    }
    const unknownList = [...unknown.values()].sort((a, b) =>
      a.file.localeCompare(b.file) || a.line - b.line || a.id.localeCompare(b.id))
    for (const item of unknownList) {
      diagnostics.push({
        file: item.file,
        line: item.line,
        message: `未知场景 ID：${item.id}`,
      })
    }
    return resultOf('builtin:trace', method, diagnostics, {
      coverage,
      uncovered,
      unknown: unknownList,
    })
  } catch (error) {
    diagnostics.push({ file: 'live.json', line: 0, message: `builtin:trace 执行失败：${error instanceof Error ? error.message : String(error)}` })
    return resultOf('builtin:trace', method, diagnostics, emptyExtra)
  }
}

/** Extract relative import specifiers with their 1-based lines. Package imports are ignored. */
function importsOf(rel, content) {
  /** @type {Array<{ specifier: string, line: number }>} */
  const out = []
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/)
  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[\w$*,\s{}]+?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+(?:type\s+)?(?:\*|\*\s+as\s+[\w$]+|\{[\w$,\s]*\})\s+from\s*['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const [index, line] of lines.entries()) {
    for (const pattern of patterns) {
      pattern.lastIndex = 0
      for (const match of line.matchAll(pattern)) {
        const specifier = match[1]
        if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue
        out.push({ specifier, line: index + 1 })
      }
    }
  }
  return out.sort((a, b) => a.line - b.line || a.specifier.localeCompare(b.specifier))
}

function resolveRelativeImport(importer, specifier, scannedFiles) {
  const base = posix.normalize(posix.join(posix.dirname(importer), specifier.replace(/\\/g, '/')))
  if (base === '..' || base.startsWith('../') || base.startsWith('/')) return { target: normalizeRel(specifier) || base, escaped: true }
  if (scannedFiles.has(base)) return { target: base, escaped: false }
  for (const ext of SOURCE_TRY_EXTS) {
    if (scannedFiles.has(`${base}${ext}`)) return { target: `${base}${ext}`, escaped: false }
  }
  for (const ext of SOURCE_TRY_EXTS) {
    if (scannedFiles.has(`${base}/index${ext}`)) return { target: `${base}/index${ext}`, escaped: false }
  }
  return { target: base, escaped: false }
}

function baselineKey(item) {
  return `${item.rule}\0${item.importer}\0${item.target}`
}

/**
 * `builtin:architecture` — import direction/layering and cycle check driven by `method.architecture.rules`, with a
 * baseline that only allows pre-existing violations (new violations block, stale baseline entries are reported).
 * No configured rules => deterministic skip.
 *
 * @param {{ root?: string, method?: Record<string, any> }} [options]
 */
export async function checkArchitecture(options = {}) {
  const prepared = prepareMethod(options, { defaultSpecs: METHOD.specs })
  const { root, method } = prepared
  const diagnostics = [...prepared.diagnostics]
  const emptyExtra = { violations: [], newViolations: [], staleViolations: [], allowed: [] }
  if (diagnostics.length) return resultOf('builtin:architecture', method, diagnostics, emptyExtra)
  const rules = Array.isArray(method.architecture?.rules) ? method.architecture.rules : []
  if (!rules.length) {
    const baseline = method.architecture?.baseline || ''
    return skippedResult('builtin:architecture', method, '未配置 architecture 规则', {
      ...emptyExtra,
      ...(baseline ? { baselineSkipReason: `已配置 baseline ${baseline} 但无规则，循环检测同跳过` } : {}),
    })
  }
  try {
    const files = await walkFiles(root, { filter: rel => SOURCE_EXTS.has(extname(rel).toLowerCase()) })
    const scanned = new Set(files)
    const edges = []
    for (const rel of files) {
      const abs = join(root, rel)
      let info
      try { info = await stat(abs) } catch { continue }
      if (info.size > MAX_SCAN_BYTES) {
        diagnostics.push({ file: rel, line: 0, message: `文件超过 ${MAX_SCAN_BYTES} 字节上限，builtin:architecture 未扫描` })
        continue
      }
      let content
      try { content = await readFile(abs, 'utf8') } catch (error) {
        diagnostics.push({ file: rel, line: 0, message: `读取源码失败：${error instanceof Error ? error.message : String(error)}` })
        continue
      }
      for (const item of importsOf(rel, content)) {
        const resolved = resolveRelativeImport(rel, item.specifier, scanned)
        if (resolved.escaped) {
          diagnostics.push({ file: rel, line: item.line, message: `导入路径越出仓库：${item.specifier}` })
        }
        edges.push({ importer: rel, line: item.line, specifier: item.specifier, target: resolved.target })
      }
    }
    /** @type {Map<string, any>} */
    const violationsByKey = new Map()
    const addViolation = (violation) => {
      const key = baselineKey(violation)
      if (!violationsByKey.has(key)) violationsByKey.set(key, violation)
    }
    for (const rule of rules) {
      const from = Array.isArray(rule.from) ? rule.from : [rule.from]
      const deny = Array.isArray(rule.deny) ? rule.deny : []
      const allow = Array.isArray(rule.allow) ? rule.allow : []
      for (const edge of edges) {
        if (!matchesAnyGlob(edge.importer, from)) continue
        const denied = deny.length > 0 && matchesAnyGlob(edge.target, deny)
        const notAllowed = allow.length > 0 && !matchesAnyGlob(edge.target, allow)
        if (!denied && !notAllowed) continue
        addViolation({
          rule: rule.id,
          importer: edge.importer,
          target: edge.target,
          specifier: edge.specifier,
          line: edge.line,
          message: `架构规则 ${rule.id} 违规：${edge.importer} -> ${edge.target}${rule.message ? `（${rule.message}）` : ''}`,
        })
      }
    }
    // Deterministic DFS cycle detection over relative imports (only when architecture is configured).
    const adjacency = new Map([...scanned].sort().map(file => [file, []]))
    for (const edge of edges) {
      if (!scanned.has(edge.target)) continue
      adjacency.get(edge.importer)?.push(edge)
    }
    for (const list of adjacency.values()) list.sort((a, b) => a.target.localeCompare(b.target) || a.line - b.line)
    const color = new Map()
    const stack = []
    const seenCycles = new Set()
    const visit = (node) => {
      color.set(node, 1)
      stack.push(node)
      for (const edge of adjacency.get(node) ?? []) {
        const next = edge.target
        if (color.get(next) === 1) {
          const start = stack.indexOf(next)
          const raw = stack.slice(start)
          let pivot = 0
          for (let i = 1; i < raw.length; i += 1) if (raw[i] < raw[pivot]) pivot = i
          const rotated = [...raw.slice(pivot), ...raw.slice(0, pivot)]
          const cycle = [...rotated, rotated[0]]
          const key = cycle.join(' -> ')
          if (!seenCycles.has(key)) {
            seenCycles.add(key)
            const fromNode = rotated[0]
            const toNode = rotated[1] ?? rotated[0]
            const backEdge = (adjacency.get(fromNode) ?? []).find(item => item.target === toNode)
              ?? (adjacency.get(node) ?? []).find(item => item.target === next)
              ?? edge
            addViolation({
              rule: 'cycle',
              importer: fromNode,
              target: toNode,
              specifier: backEdge.specifier,
              line: backEdge.line,
              cycle,
              message: `循环依赖：${key}`,
            })
          }
        } else if (!color.get(next)) visit(next)
      }
      stack.pop()
      color.set(node, 2)
    }
    for (const node of [...adjacency.keys()].sort()) if (!color.get(node)) visit(node)

    const violations = [...violationsByKey.values()].sort((a, b) =>
      a.importer.localeCompare(b.importer) || a.line - b.line || a.rule.localeCompare(b.rule)
      || a.target.localeCompare(b.target))

    /** @type {Array<{ rule: string, importer: string, target: string, specifier?: string, line?: number }>} */
    let baselineEntries = []
    let baselinePath = typeof method.architecture?.baseline === 'string' ? method.architecture.baseline.trim() : ''
    if (baselinePath) {
      const abs = join(root, baselinePath)
      if (!(await realInside(root, abs))) {
        diagnostics.push({ file: baselinePath, line: 0, message: 'architecture baseline 路径越出仓库或不存在' })
        baselinePath = ''
      } else {
        let text
        try { text = await readFile(abs, 'utf8') } catch (error) {
          const code = /** @type {any} */ (error)?.code
          diagnostics.push({
            file: baselinePath,
            line: 0,
            message: code === 'ENOENT' ? `architecture baseline 不存在：${baselinePath}` : `读取 architecture baseline 失败：${error instanceof Error ? error.message : String(error)}`,
          })
          baselinePath = ''
        }
        if (text !== undefined) {
          let parsed
          try { parsed = JSON.parse(text) } catch (error) {
            diagnostics.push({
              file: baselinePath,
              line: 0,
              message: `architecture baseline 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
            })
            baselinePath = ''
          }
          if (parsed !== undefined) {
            const invalid = !parsed || typeof parsed !== 'object' || Array.isArray(parsed)
              || parsed.version !== 1 || !Array.isArray(parsed.violations)
              || parsed.violations.some(item => !item || typeof item !== 'object' || Array.isArray(item)
                || typeof item.rule !== 'string' || typeof item.importer !== 'string' || typeof item.target !== 'string')
            if (invalid) {
              diagnostics.push({
                file: baselinePath,
                line: 0,
                message: 'architecture baseline schema 非法（需要 {"version":1,"violations":[{"rule","importer","target"}]}）',
              })
              baselinePath = ''
            } else baselineEntries = parsed.violations
          }
        }
      }
    }
    const baselineKeys = new Set(baselineEntries.map(item => baselineKey({
      rule: item.rule,
      importer: normalizeRel(item.importer) || String(item.importer),
      target: normalizeRel(item.target) || String(item.target),
    })))
    const currentKeys = new Set(violations.map(baselineKey))
    const newViolations = violations.filter(item => !baselineKeys.has(baselineKey(item)))
    const allowed = violations.filter(item => baselineKeys.has(baselineKey(item)))
    const staleViolations = baselineEntries
      .map(item => ({
        rule: item.rule,
        importer: normalizeRel(item.importer) || String(item.importer),
        target: normalizeRel(item.target) || String(item.target),
        ...(typeof item.specifier === 'string' ? { specifier: item.specifier } : {}),
      }))
      .filter(item => !currentKeys.has(baselineKey(item)))
      .sort((a, b) => a.rule.localeCompare(b.rule) || a.importer.localeCompare(b.importer) || a.target.localeCompare(b.target))
    for (const item of newViolations) {
      diagnostics.push({ file: item.importer, line: item.line, message: item.message })
    }
    const trim = list => list.slice(0, MAX_LIST)
    return resultOf('builtin:architecture', method, diagnostics, {
      violations: trim(violations),
      newViolations: trim(newViolations),
      staleViolations: trim(staleViolations),
      allowed: trim(allowed),
    })
  } catch (error) {
    diagnostics.push({ file: 'live.json', line: 0, message: `builtin:architecture 执行失败：${error instanceof Error ? error.message : String(error)}` })
    return resultOf('builtin:architecture', method, diagnostics, emptyExtra)
  }
}

/** Validate one changelog.d fragment with line numbers, mirroring scripts/release-lib.mjs parseFragment. */
function parseFragmentWithLines(text, file) {
  /** @type {RawDiagnostic[]} */
  const errors = []
  const source = String(text ?? '').replace(/\r\n?/g, '\n')
  const lines = source.split('\n')
  if (lines[0] !== '---') {
    errors.push({ file, line: 1, message: '缺少 frontmatter（首行 ---，内含 type 与 title）' })
    return { errors, fragment: undefined }
  }
  let close = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === '---') { close = index; break }
  }
  if (close < 0) {
    errors.push({ file, line: 1, message: 'frontmatter 未闭合（缺少结束 ---）' })
    return { errors, fragment: undefined }
  }
  /** @type {Map<string, { value: string, line: number }>} */
  const meta = new Map()
  for (let index = 1; index < close; index += 1) {
    const raw = lines[index]
    const line = raw.trim()
    const lineNumber = index + 1
    if (!line || line.startsWith('#')) continue
    const at = line.indexOf(':')
    if (at <= 0) {
      errors.push({ file, line: lineNumber, message: `frontmatter 行无法解析：${line}` })
      continue
    }
    meta.set(line.slice(0, at).trim(), { value: line.slice(at + 1).trim(), line: lineNumber })
  }
  const typeEntry = meta.get('type')
  const type = typeEntry?.value ?? ''
  if (!FRAGMENT_TYPES.includes(type)) {
    errors.push({
      file,
      line: typeEntry?.line ?? 1,
      message: `type 必须是 ${FRAGMENT_TYPES.join(' | ')}（现在是 ${type || '空'}）`,
    })
  }
  const titleEntry = meta.get('title')
  const title = titleEntry?.value ?? ''
  if (!title) errors.push({ file, line: titleEntry?.line ?? 1, message: '缺少 title' })
  const body = lines.slice(close + 1).join('\n').trim()
  if (!body) errors.push({ file, line: close + 2, message: '正文为空' })
  for (const section of ['背景', '修改点', '验证']) {
    const marker = new RegExp(`^\\s*(?:#{1,6}\\s*)?${section}\\s*[:：]`)
    if (!lines.slice(close + 1).some(line => marker.test(line))) {
      errors.push({ file, line: close + 2, message: `缺少「${section}」小节` })
    }
  }
  if (errors.length) return { errors, fragment: undefined }
  return { errors, fragment: { file, type, title, body } }
}

/**
 * `builtin:docs` — read-only worktree docs check: changelog.d fragment format, local Markdown links under `docs/**` and
 * root `README.md`, and the optional `method.evidence.dir` convention.
 *
 * @param {{ root?: string, method?: Record<string, any> }} [options]
 */
export async function checkDocs(options = {}) {
  const prepared = prepareMethod(options, { defaultSpecs: METHOD.specs })
  const { root, method } = prepared
  const diagnostics = [...prepared.diagnostics]
  const emptyExtra = { documents: { fragments: [], links: { checked: 0, broken: [] }, evidenceDir: { configured: false, skipped: true } } }
  if (diagnostics.length) return resultOf('builtin:docs', method, diagnostics, emptyExtra)
  try {
    /** @type {Array<{ file: string, type: string, title: string }>} */
    const fragments = []
    /** @type {RawDiagnostic[]} */
    const fragmentErrors = []
    const fragmentDir = join(root, 'changelog.d')
    let fragmentStat
    try { fragmentStat = await stat(fragmentDir) } catch { fragmentStat = null }
    if (!fragmentStat || !fragmentStat.isDirectory()) {
      diagnostics.push({ file: 'changelog.d', line: 0, message: '缺少 changelog.d 目录或待发布碎片' })
    } else {
      let entries = []
      try { entries = await readdir(fragmentDir, { withFileTypes: true }) } catch { entries = [] }
      const names = entries
        .filter(entry => entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'README.md')
        .map(entry => entry.name).sort()
      if (!names.length) {
        diagnostics.push({ file: 'changelog.d', line: 0, message: '缺少 changelog.d 待发布碎片' })
      }
      for (const name of names) {
        const file = `changelog.d/${name}`
        let text
        try { text = await readFile(join(fragmentDir, name), 'utf8') } catch (error) {
          fragmentErrors.push({ file, line: 1, message: `读取碎片失败：${error instanceof Error ? error.message : String(error)}` })
          continue
        }
        const parsed = parseFragmentWithLines(text, file)
        fragmentErrors.push(...parsed.errors)
        if (parsed.fragment) fragments.push({ file, type: parsed.fragment.type, title: parsed.fragment.title })
      }
    }
    for (const error of fragmentErrors) diagnostics.push(error)

    const linkFiles = await walkFiles(root, { filter: rel => rel === 'README.md' || (rel.startsWith('docs/') && rel.endsWith('.md')) })
    let checked = 0
    /** @type {Array<{ file: string, line: number, target: string }>} */
    const broken = []
    for (const rel of linkFiles) {
      const abs = join(root, rel)
      let info
      try { info = await stat(abs) } catch { continue }
      if (info.size > MAX_SCAN_BYTES) {
        diagnostics.push({ file: rel, line: 0, message: `文件超过 ${MAX_SCAN_BYTES} 字节上限，builtin:docs 未扫描其链接` })
        continue
      }
      let content
      try { content = await readFile(abs, 'utf8') } catch (error) {
        diagnostics.push({ file: rel, line: 0, message: `读取文档失败：${error instanceof Error ? error.message : String(error)}` })
        continue
      }
      const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/)
      let fence = ''
      for (const [index, rawLine] of lines.entries()) {
        const lineNumber = index + 1
        const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(rawLine)
        if (fenceMatch) {
          const marker = fenceMatch[1][0]
          if (!fence) fence = marker
          else if (fence === marker) fence = ''
          continue
        }
        if (fence) continue
        const line = rawLine.replace(/`[^`]*`/g, match => ' '.repeat(match.length))
        for (const match of line.matchAll(/!?\[[^\]]*\]\(\s*([^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g)) {
          let target = match[1].replace(/^<|>$/g, '').trim()
          if (!target || target.startsWith('#') || /^(?:https?:|mailto:|tel:|data:)/i.test(target)) continue
          const pathPart = target.split(/[?#]/)[0]
          if (!pathPart) continue
          try { target = decodeURIComponent(pathPart) } catch { target = pathPart }
          checked += 1
          let relTarget
          if (target.startsWith('/')) relTarget = posix.normalize(target.replace(/^\/+/, ''))
          else relTarget = posix.normalize(posix.join(posix.dirname(rel) === '.' ? '' : posix.dirname(rel), target.replace(/\\/g, '/')))
          if (!relTarget || relTarget === '..' || relTarget.startsWith('../') || relTarget.startsWith('/')) {
            broken.push({ file: rel, line: lineNumber, target })
            diagnostics.push({ file: rel, line: lineNumber, message: `本地链接越出仓库：${target}` })
            continue
          }
          let exists = false
          try { await stat(join(root, relTarget)); exists = true } catch { exists = false }
          if (!exists) {
            broken.push({ file: rel, line: lineNumber, target })
            diagnostics.push({ file: rel, line: lineNumber, message: `本地链接失效：${target}` })
          }
        }
      }
    }

    /** @type {{ configured: boolean, skipped?: boolean, dir?: string, exists?: boolean }} */
    let evidenceDir = { configured: false, skipped: true }
    const evidenceRel = typeof method.evidence?.dir === 'string' ? method.evidence.dir.trim() : ''
    if (evidenceRel) {
      const normalized = normalizeRel(evidenceRel)
      const abs = normalized ? join(root, normalized) : ''
      if (!normalized || !(await realInside(root, abs))) {
        diagnostics.push({ file: evidenceRel, line: 0, message: `evidence 目录不存在：${evidenceRel}` })
        evidenceDir = { configured: true, dir: evidenceRel, exists: false }
      } else {
        let exists = false
        try { exists = (await stat(abs)).isDirectory() } catch { exists = false }
        if (!exists) {
          diagnostics.push({ file: normalized, line: 0, message: 'evidence 目录不存在' })
          evidenceDir = { configured: true, dir: normalized, exists: false }
        } else evidenceDir = { configured: true, dir: normalized, exists: true }
      }
    }

    const links = { checked, broken }
    const documents = { fragments, links, evidenceDir }
    return resultOf('builtin:docs', method, diagnostics, { documents, fragments, links, evidenceDir })
  } catch (error) {
    diagnostics.push({ file: 'live.json', line: 0, message: `builtin:docs 执行失败：${error instanceof Error ? error.message : String(error)}` })
    return resultOf('builtin:docs', method, diagnostics, emptyExtra)
  }
}
