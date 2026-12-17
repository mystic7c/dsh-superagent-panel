/** Small helpers shared by the Superagent host half: time, ids, text, paging, and safe JSON. */
import { randomUUID } from 'node:crypto'

export const now = () => new Date().toISOString()
export const ago = (ms) => new Date(Date.now() - ms).toISOString()
export const HOUR = 3_600_000
export const DAY = 86_400_000

/** Stable, readable id for stored records: `<prefix>_<16 hex>`. */
export const id = (prefix) => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`

export const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value))

/** Bilingual text for demo data; both languages are always present. */
export const text = (zh, en) => ({ zh, en })

export const reason = (code, values) => values ? { code, values } : { code }

/** First non-empty line, clipped for list previews. */
export function preview(value, max = 160) {
  const line = String(value ?? '').replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** Compare ISO timestamps lexicographically (they are normalized). */
export const newestFirst = (a, b) => (b.at ?? b.updatedAt ?? b.lastAt ?? '').localeCompare(a.at ?? a.updatedAt ?? a.lastAt ?? '')
export const oldestFirst = (a, b) => (a.at ?? '').localeCompare(b.at ?? '')

/** Slice one page and report whether more remains. */
export function page(items, offset = 0, limit = 20) {
  const start = Number.isFinite(offset) && offset > 0 ? offset : 0
  const size = Number.isFinite(limit) && limit > 0 ? Math.min(limit, 100) : 20
  return { items: items.slice(start, start + size), total: items.length, next_offset: start + size < items.length ? start + size : null }
}

/**
 * Serialize writes so concurrent route handlers cannot interleave a read-modify-write.
 * @returns {<T>(task: () => T | Promise<T>) => Promise<T>}
 */
export function serial() {
  /** @type {Promise<any>} */
  let tail = Promise.resolve()
  return (task) => {
    const run = tail.then(task, task)
    tail = run.catch(() => {})
    return run
  }
}

/**
 * 容错提取报告中的结构化 JSON 围栏对象：围栏可缩进、info string 以 json 开头（大小写不敏感，允许附加标签如
 * `json Design Contract`，但 `json5` 不算），闭合行允许前后空白；忽略非 json 围栏与前置坏示例块，按文档顺序取
 * 最后一个可解析的普通对象。返回 `{ok:true,value}` 或 `{ok:false,code:'missing'|'invalid',errors,error}`。
 * @param {string} source
 */
export function parseLastJsonFenceObject(source) {
  const lines = String(source ?? '').split(/\r?\n/)
  const blocks = []
  /** @type {{char: string, size: number, content: string[], json: boolean} | null} */
  let open = null
  let jsonFences = 0
  for (const line of lines) {
    if (!open) {
      const match = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/)
      if (!match) continue
      const char = match[1][0]
      const info = match[2].trim()
      const isJson = /^json(?:\s|$)/i.test(info)
      if (isJson) jsonFences += 1
      open = { char, size: match[1].length, content: [], json: isJson }
      continue
    }
    const close = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/)
    if (close && close[1][0] === open.char && close[1].length >= open.size) {
      if (open.json) blocks.push(open.content.join('\n'))
      open = null
      continue
    }
    if (open.json) open.content.push(line)
  }
  if (open?.json) blocks.push(open.content.join('\n'))
  if (!jsonFences) return { ok: false, code: 'missing', errors: [], error: '没有可解析的 ```json 代码块' }
  const errors = []
  let value
  for (const block of blocks) {
    const body = block.trim()
    let parsed
    try { parsed = JSON.parse(body) } catch (error) {
      errors.push(`json 代码块无法解析：${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push('json 代码块必须是对象')
      continue
    }
    value = parsed
  }
  if (value !== undefined) return { ok: true, value }
  return { ok: false, code: 'invalid', errors, error: errors[errors.length - 1] ?? 'json 代码块无法解析' }
}

/**
 * Parse a worker report that may be bare JSON or JSON inside a Markdown fence. Returns the object/array or null.
 * @param {string} source
 */
export function parseStructuredReport(source) {
  const raw = String(source ?? '').trim()
  if (!raw) return null
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const value = JSON.parse(raw)
      if (value && typeof value === 'object') return value
    } catch { /* fall through to fenced parsing */ }
  }
  const fenced = parseLastJsonFenceObject(raw)
  if (fenced.ok) return fenced.value
  const match = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)
  if (match) {
    try {
      const value = JSON.parse(match[1].trim())
      if (value && typeof value === 'object') return value
    } catch { /* not JSON */ }
  }
  return null
}

/**
 * One-line human summary of a structured report: prefer scope/summary/title, else describe known field counts.
 * @param {any} value parsed object or raw report text
 * @param {number} [max]
 */
export function humanReportSummary(value, max = 240) {
  const raw = typeof value === 'string' ? value : ''
  const obj = typeof value === 'string' ? parseStructuredReport(raw) : value
  const clip = text => {
    const line = String(text ?? '').replace(/\s+/g, ' ').trim()
    return line.length > max ? `${line.slice(0, max - 1)}…` : line
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    for (const key of ['scope', 'summary', 'title', 'conclusion', 'objective', 'nextAction', 'next']) {
      if (typeof obj[key] === 'string' && obj[key].trim()) return clip(obj[key])
    }
    const parts = []
    if (Array.isArray(obj.acIds) || Array.isArray(obj.acs)) parts.push(`AC ${(obj.acIds ?? obj.acs).length} 条`)
    if (Array.isArray(obj.flows)) parts.push(`流程 ${obj.flows.length} 步`)
    if (Array.isArray(obj.states)) parts.push(`状态 ${obj.states.length} 项`)
    if (Array.isArray(obj.copy)) parts.push(`文案 ${obj.copy.length} 条`)
    if (Array.isArray(obj.accessibility)) parts.push(`无障碍 ${obj.accessibility.length} 条`)
    if (Array.isArray(obj.changedFiles ?? obj.changedPaths)) parts.push(`改动文件 ${(obj.changedFiles ?? obj.changedPaths).length} 个`)
    if (Array.isArray(obj.risks ?? obj.findings)) parts.push(`风险 ${(obj.risks ?? obj.findings).length} 项`)
    if (parts.length) return clip(`结构化报告：${parts.join('，')}`)
    const keys = Object.keys(obj)
    return clip(keys.length ? `结构化报告（${keys.length} 项：${keys.slice(0, 4).join('、')}${keys.length > 4 ? '…' : ''}）` : '结构化报告')
  }
  const plain = raw.split(/\r?\n/)
    .map(line => line.replace(/^\s*```.*$/, '').replace(/^#+\s*/, '').trim())
    .find(Boolean) ?? ''
  return clip(plain)
}
