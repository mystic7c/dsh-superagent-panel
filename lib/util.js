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
