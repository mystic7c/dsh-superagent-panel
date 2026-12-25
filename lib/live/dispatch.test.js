import test from 'node:test'
import assert from 'node:assert/strict'
import { instanceDispatch } from './dispatch.js'

for (const [source, context] of [['ticket-instance', {}], ['workflow-instance',{workflow:true}],
  ['collab-instance',{workflow:true,collaboration:true}]]) {
  test(source + ' only uses the bound identity', () => {
    assert.throws(() => instanceDispatch('', context), /缺少岗位实例/)
    const selection = instanceDispatch('A-42', context)
    assert.equal(selection.source, source)
    assert.deepEqual(selection.candidates, ['instance:a-42'])
    assert.equal(selection.picked, 'instance:a-42')
  })
}
