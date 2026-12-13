import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { auditOrchestrationProgress } from '../../scripts/orchestration-progress.mjs'

const requirements = readFileSync(new URL('../../docs/system-requirements.md', import.meta.url), 'utf8')
const progress = readFileSync(new URL('../../docs/ac-orch-progress.md', import.meta.url), 'utf8')
const audit = (text = progress, exists = path => existsSync(new URL(path, new URL('../../docs/', import.meta.url)))) =>
  auditOrchestrationProgress({ requirements, progress: text, exists })

test('the actual 59-AC ledger has complete statuses and resolvable evidence', () => {
  const result = audit()
  assert.equal(result.rowCount, 59)
  assert.deepEqual(result.errors, [])
  assert.equal(Object.values(result.implementation).reduce((a, b) => a + b, 0), 59)
})
test('a duplicate row cannot hide a missing AC', () => {
  const result = audit(progress.replace('| AC-ORCH-059 |', '| AC-ORCH-058 |'))
  assert.ok(result.errors.includes('duplicate AC-ORCH-058'))
  assert.ok(result.errors.includes('missing AC-ORCH-059'))
})
test('an invented AC is rejected against the requirements baseline', () => {
  assert.ok(audit(progress.replace('| AC-ORCH-059 |', '| AC-ORCH-060 |')).errors.includes('unknown AC-ORCH-060'))
})
test('an unsupported completion label cannot silently inflate progress', () => {
  assert.match(audit(progress.replace('| 部分实现 |', '| 全部通过 |')).errors.join('\n'), /unknown implementation status/)
})
test('an unimplemented feature cannot be marked accepted', () => {
  const changed = progress.replace('| 尚未实现 | 待验 |', '| 尚未实现 | 首交通过 |')
  assert.match(audit(changed).errors.join('\n'), /unimplemented work cannot claim verification/)
})
test('a missing evidence catalog entry is rejected', () => {
  assert.match(audit(progress.replace('[E-C1](#e-c1)', '[E-UNKNOWN](#e-unknown)')).errors.join('\n'), /missing evidence E-UNKNOWN/)
})
test('a broken local evidence file is reported instead of counting it as proof', () => {
  assert.match(audit(progress, path => !path.includes('api.test.js')).errors.join('\n'), /api.test.js/)
})
test('the summary cannot retain an old count after row statuses change', () => {
  assert.match(audit(progress.replace('| 部分实现 |', '| 已有实现 |')).errors.join('\n'), /summary disagrees/)
})
test('each AC must state its confirmed scope and remaining completion conditions', () => {
  const line = progress.split('\n').find(value => value.startsWith('| AC-ORCH-001 |'))
  const cells = line.split('|'); cells[cells.length - 2] = ' '
  assert.match(audit(progress.replace(line, cells.join('|'))).errors.join('\n'), /remaining conditions are required/)
})
