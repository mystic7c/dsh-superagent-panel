import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseLastJsonFenceObject } from '../util.js'

test('parseLastJsonFenceObject：缩进、附加标签、坏前缀与最后一个对象', () => {
  assert.deepEqual(parseLastJsonFenceObject('```json\n{"ok":1}\n```'), { ok: true, value: { ok: 1 } })
  assert.deepEqual(parseLastJsonFenceObject('  ```json Design Contract\n  {"a":1}\n  ```'), { ok: true, value: { a: 1 } })
  assert.deepEqual(parseLastJsonFenceObject('```JSON\n{"a":1}\n```'), { ok: true, value: { a: 1 } })
  assert.deepEqual(parseLastJsonFenceObject('```json\n{bad\n```\n正文\n```json\n{"a":2}\n```\n尾部说明'), { ok: true, value: { a: 2 } })
  assert.deepEqual(parseLastJsonFenceObject('```json\n{"old":1}\n```\n```json\n{"new":2}\n```'), { ok: true, value: { new: 2 } })
  assert.deepEqual(parseLastJsonFenceObject('~~~json\n{"a":3}\n~~~'), { ok: true, value: { a: 3 } })
  assert.deepEqual(parseLastJsonFenceObject('```json\n{"a":4}'), { ok: true, value: { a: 4 } })
})

test('parseLastJsonFenceObject：缺块/全坏/非对象/非 json 标签仍明确报错', () => {
  const missing = parseLastJsonFenceObject('没有代码块')
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'missing')
  const json5 = parseLastJsonFenceObject('```json5\n{"a":1}\n```')
  assert.equal(json5.ok, false)
  assert.equal(json5.code, 'missing')
  assert.equal(parseLastJsonFenceObject('```json\n[]\n```').ok, false)
  assert.equal(parseLastJsonFenceObject('```json\nnot json\n```').ok, false)
  const allBad = parseLastJsonFenceObject('```json\n{bad\n```\n```json\n[]\n```')
  assert.equal(allBad.ok, false)
  assert.equal(allBad.code, 'invalid')
  assert.match(allBad.error, /对象/)
})
