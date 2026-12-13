import test from 'node:test'
import assert from 'node:assert/strict'
import { requestSnapshot, receiptContext, MAX_COMMAND_BYTES, parseCommandJSON } from '../orchestration/request.js'
const invalid = error => error.code === 'KERNEL_REQUEST_INVALID'
test('key order does not change identity while array order and values do', () => {
  const a = requestSnapshot({ payload: { b: 2, a: '中文' }, type: 'fixture', values: [1, 2] })
  assert.equal(a.digest, requestSnapshot({ values: [1, 2], type: 'fixture', payload: { a: '中文', b: 2 } }).digest)
  assert.notEqual(a.digest, requestSnapshot({ payload: { b: 2, a: '中文' }, type: 'fixture', values: [2, 1] }).digest)
  assert.match(a.digest, /^sha256:[0-9a-f]{64}$/)
})
test('snapshots detach and freeze all nested request data', () => {
  const original = { payload: { rows: [{ x: 1 }] } }, snapshot = requestSnapshot(original)
  original.payload.rows[0].x = 9
  assert.equal(snapshot.value.payload.rows[0].x, 1)
  assert.throws(() => { snapshot.value.payload.rows[0].x = 7 }, TypeError)
})
test('non-JSON values and unsafe integers cannot acquire an ambiguous identity', () => {
  for (const value of [undefined, NaN, Infinity, 9007199254740992, 1n, () => {}, Symbol('x'), new Date()]) {
    assert.throws(() => requestSnapshot({ value }), invalid)
  }
  const getter = Object.defineProperty({}, 'x', { get() { throw new Error('must not run') }, enumerable: true })
  assert.throws(() => requestSnapshot(getter), invalid)
  assert.throws(() => requestSnapshot({ [Symbol('x')]: 1 }), invalid)
})
test('cycles, sparse arrays and nonstandard prototypes are rejected', () => {
  const cycle = {}; cycle.self = cycle
  for (const value of [cycle, { rows: Array(3) }, { value: Object.create({ inherited: 1 }) }]) assert.throws(() => requestSnapshot(value), invalid)
  const shared = { x: 1 }
  assert.equal(requestSnapshot({ a: shared, b: shared }).json, '{"a":{"x":1},"b":{"x":1}}')
})
test('byte and nesting limits include UTF-8, delimiters and escaping', () => {
  for (const value of ['中'.repeat(MAX_COMMAND_BYTES / 3 + 1), '\n'.repeat(MAX_COMMAND_BYTES / 2), 'x'.repeat(MAX_COMMAND_BYTES)]) {
    assert.throws(() => requestSnapshot({ value }), error => error.code === 'KERNEL_REQUEST_TOO_LARGE' && error.httpStatus === 413)
  }
  const deep = {}; let at = deep
  for (let n = 0; n < 65; n++) { at.child = {}; at = at.child }
  assert.throws(() => requestSnapshot(deep), invalid)
  assert.throws(() => requestSnapshot({ rows: Array(0xffffffff) }), error => error.code === 'KERNEL_REQUEST_TOO_LARGE')
})
test('JSON property names cannot modify object prototypes', () => {
  const value = JSON.parse('{"__proto__":{"polluted":true},"constructor":"data"}')
  const snapshot = requestSnapshot(value)
  assert.equal(Object.prototype.polluted, undefined)
  assert.equal(Object.hasOwn(snapshot.value, '__proto__'), true)
  assert.equal(snapshot.value.__proto__.polluted, true)
  assert.equal(snapshot.digest, requestSnapshot(Object.assign(Object.create(null), value)).digest)
})
test('receipt keys preserve opaque identities and reject missing, control or oversized values', () => {
  assert.deepEqual(receiptContext({ principalId: 'local:操作者', scope: 'goal:G-000001' }, 'same-key'), { principalId: 'local:操作者', scope: 'goal:G-000001', requestId: 'same-key' })
  for (const id of ['', ' ', 'bad\nkey', 'x'.repeat(257), 123]) assert.throws(() => receiptContext({ principalId: 'operator', scope: 'goal:G' }, id), invalid)
  assert.throws(() => receiptContext({ principalId: '', scope: 'goal:G' }, 'request'), invalid)
  assert.throws(() => receiptContext({ principalId: 'operator' }, 'request'), invalid)
})
test('strict decoding rejects repeated keys including escaped Unicode spellings at any depth', () => {
  for (const text of ['{"x":1,"x":2}', '{"x":1,"\\u0078":2}', '{"rows":[{"nested":1,"nested":2}]}', '{"x":{"a":1},"x":{"b":2}}']) {
    assert.throws(() => parseCommandJSON(text), error => error.code === 'KERNEL_JSON_DUPLICATE_KEY' && error.httpStatus === 400)
  }
})
test('separate objects and escaped punctuation in values do not look like duplicate keys', () => {
  const object = { rows: [{ x: 1 }, { x: 2 }], text: '"x":1, { [ \\ \\"' }
  assert.equal(parseCommandJSON(JSON.stringify(object)).digest, requestSnapshot(object).digest)
  assert.equal(parseCommandJSON(Buffer.from('{ "x" : 1 }')).digest, requestSnapshot({ x: 1 }).digest)
})
test('native grammar validation still rejects malformed values, punctuation and incomplete strings', () => {
  for (const text of ['', '{"x":}', '{x:1}', '{"x":01}', '{"x":true,}', '{"x":"\\q"}', '{"x":[1}', '{"x":"unfinished}', '{}{}', '{"x":undefined}']) {
    assert.throws(() => parseCommandJSON(text), error => error.httpStatus === 400)
  }
})
test('invalid UTF-8 cannot be silently replaced before request identity is computed', () => {
  assert.throws(() => parseCommandJSON(Buffer.from([123, 34, 120, 34, 58, 34, 0xc3, 0x28, 34, 125])), error => error.code === 'KERNEL_JSON_INVALID')
  assert.throws(() => parseCommandJSON(Buffer.from([0xef, 0xbb, 0xbf, 123, 125])), error => error.httpStatus === 400)
  assert.throws(() => parseCommandJSON({ x: 1 }), error => error.httpStatus === 400)
})
test('raw whitespace counts toward the input limit and deep JSON is rejected before canonicalization', () => {
  assert.throws(() => parseCommandJSON(' '.repeat(MAX_COMMAND_BYTES) + '{}'), error => error.httpStatus === 413)
  assert.throws(() => parseCommandJSON('{"x":' + '['.repeat(65) + '0' + ']'.repeat(65) + '}'), error => error.httpStatus === 400)
})
test('strict decoding preserves native JSON meaning across deterministic nested escaped samples', () => {
  let seed = 17
  const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed }
  const names = ['x', '"quoted', '[{,}:', '\\escape', '中文', '\u0000']
  const generate = depth => {
    if (!depth) return [null, true, false, 0.25, '"{},[]\\中文'][next() % 5]
    if (next() % 2) return Array.from({ length: next() % 4 }, () => generate(depth - 1))
    const value = {}
    for (let n = 0, count = next() % 4; n < count; n++) value[names[next() % names.length] + n] = generate(depth - 1)
    return value
  }
  for (let n = 0; n < 120; n++) {
    const text = JSON.stringify({ payload: generate(4), index: n })
    assert.deepEqual(parseCommandJSON(text).value, JSON.parse(text))
  }
})
