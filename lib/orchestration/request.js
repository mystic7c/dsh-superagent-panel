/** Canonical JSON snapshots for durable request identity; envelope/transport parsing is a separate layer. */
import { createHash } from 'node:crypto'

export const MAX_COMMAND_BYTES = 256 * 1024
export function commandFailure(code, message, httpStatus = 422) {
  return Object.assign(new Error(message), { code, httpStatus })
}

/** Reject values JSON cannot faithfully carry; retain array order and sort decoded object keys. */
export function requestSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw commandFailure('KERNEL_REQUEST_INVALID', '请求必须是 JSON 对象')
  const parts = [], ancestors = new Set()
  let bytes = 0
  const emit = text => {
    bytes += Buffer.byteLength(text, 'utf8')
    if (bytes > MAX_COMMAND_BYTES) throw commandFailure('KERNEL_REQUEST_TOO_LARGE', '请求超过 256 KiB', 413)
    parts.push(text)
  }
  const encode = (item, depth) => {
    if (depth > 64) throw commandFailure('KERNEL_REQUEST_INVALID', 'JSON 嵌套超过 64 层')
    if (item === null) { emit('null'); return }
    if (typeof item === 'string' || typeof item === 'boolean') {
      if (typeof item === 'string' && Buffer.byteLength(item, 'utf8') > MAX_COMMAND_BYTES) throw commandFailure('KERNEL_REQUEST_TOO_LARGE', '请求超过 256 KiB', 413)
      emit(JSON.stringify(item)); return
    }
    if (typeof item === 'number') {
      if (!Number.isFinite(item) || (Number.isInteger(item) && !Number.isSafeInteger(item))) throw commandFailure('KERNEL_REQUEST_INVALID', '数值不可精确表示；长 ID 应用字符串')
      emit(JSON.stringify(item)); return
    }
    if (typeof item !== 'object' || ancestors.has(item)) throw commandFailure('KERNEL_REQUEST_INVALID', '请求包含非 JSON 值或循环引用')
    if (depth >= 64) throw commandFailure('KERNEL_REQUEST_INVALID', 'JSON 嵌套超过 64 层')
    ancestors.add(item)
    try {
      const array = Array.isArray(item), prototype = Object.getPrototypeOf(item)
      if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
        throw commandFailure('KERNEL_REQUEST_INVALID', '请求只能含普通 JSON 对象与数组')
      }
      if (array && item.length > MAX_COMMAND_BYTES) throw commandFailure('KERNEL_REQUEST_TOO_LARGE', '请求超过 256 KiB', 413)
      const own = Reflect.ownKeys(item)
      if (own.length > MAX_COMMAND_BYTES) throw commandFailure('KERNEL_REQUEST_TOO_LARGE', '请求超过 256 KiB', 413)
      const keys = array ? Array.from({ length: item.length }, (_, index) => String(index)) : Object.keys(item).sort()
      if (own.length !== keys.length + (array ? 1 : 0)) throw commandFailure('KERNEL_REQUEST_INVALID', '请求包含 JSON 之外的属性')
      emit(array ? '[' : '{')
      for (let index = 0; index < keys.length; index++) {
        const key = keys[index], descriptor = Object.getOwnPropertyDescriptor(item, key)
        if (!descriptor || !descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
          throw commandFailure('KERNEL_REQUEST_INVALID', '请求不能含稀疏数组、访问器或隐藏属性')
        }
        if (index) emit(',')
        if (!array) {
          if (Buffer.byteLength(key, 'utf8') > MAX_COMMAND_BYTES) throw commandFailure('KERNEL_REQUEST_TOO_LARGE', '请求超过 256 KiB', 413)
          emit(JSON.stringify(key)); emit(':')
        }
        encode(descriptor.value, depth + 1)
      }
      emit(array ? ']' : '}')
    } finally { ancestors.delete(item) }
  }
  encode(value, 0)
  const json = parts.join('')
  const freeze = item => {
    if (item && typeof item === 'object') { for (const entry of Object.values(item)) freeze(entry); Object.freeze(item) }
    return item
  }
  return { json, digest: `sha256:${createHash('sha256').update(json, 'utf8').digest('hex')}`, value: freeze(JSON.parse(json)) }
}

/** These identities must originate in the protected entry point, never in the command body. */
export function receiptContext(context, requestId) {
  for (const value of [context?.principalId, context?.scope, requestId]) {
    if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value, 'utf8') > 256 || /[\x00-\x1f\x7f]/.test(value)) {
      throw commandFailure('KERNEL_REQUEST_INVALID', '主体、作用域和请求键须为不超过 256 字节的有效标识')
    }
  }
  return Object.freeze({ principalId: context.principalId, scope: context.scope, requestId })
}

/** Strict transport decoding before canonicalization. This validates JSON syntax, not command-family permissions. */
export function parseCommandJSON(raw) {
  if (raw instanceof Uint8Array && raw.byteLength > MAX_COMMAND_BYTES) throw commandFailure('KERNEL_REQUEST_TOO_LARGE', '请求超过 256 KiB', 413)
  let text
  try {
    if (typeof raw === 'string') text = raw
    else if (raw instanceof Uint8Array) text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)
    else throw new Error('not UTF-8 input')
  } catch { throw commandFailure('KERNEL_JSON_INVALID', '请求须为有效 UTF-8 JSON', 400) }
  if (Buffer.byteLength(text, 'utf8') > MAX_COMMAND_BYTES) throw commandFailure('KERNEL_REQUEST_TOO_LARGE', '请求超过 256 KiB', 413)
  const frames = []
  const syntax = () => commandFailure('KERNEL_JSON_INVALID', '请求体不是有效 JSON', 400)
  // JSON.parse cannot report overwritten keys. Scan decoded string keys first; the native parser then validates the
  // complete grammar. No parsed value is returned until both checks pass, and depth is bounded before object allocation.
  for (let index = 0; index < text.length; index++) {
    const character = text[index]
    if (character === '"') {
      const start = index
      for (index++; index < text.length && text[index] !== '"'; index++) if (text[index] === '\\') index++
      if (index >= text.length) throw syntax()
      let token
      try { token = JSON.parse(text.slice(start, index + 1)) } catch { throw syntax() }
      const frame = frames.at(-1)
      if (frame?.kind === '{' && frame.key) {
        if (frame.keys.has(token)) throw commandFailure('KERNEL_JSON_DUPLICATE_KEY', 'JSON 对象包含重复键', 400)
        frame.keys.add(token); frame.key = false
      }
    } else if (character === '{' || character === '[') {
      frames.push({ kind: character, key: character === '{', keys: new Set() })
      if (frames.length > 64) throw commandFailure('KERNEL_JSON_INVALID', 'JSON 嵌套超过 64 层', 400)
    } else if (character === '}' || character === ']') {
      if (frames.pop()?.kind !== (character === '}' ? '{' : '[')) throw syntax()
    } else if (character === ',' && frames.at(-1)?.kind === '{') frames.at(-1).key = true
  }
  let parsed
  try { parsed = JSON.parse(text) } catch { throw syntax() }
  return requestSnapshot(parsed)
}
