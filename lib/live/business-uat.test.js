import {test} from 'node:test'
import assert from 'node:assert/strict'
import {coverageFor, incomplete, normalRows} from './business-uat.js'
const id='AC-EXAMPLE-1'
const proof={observed:'test observation',evidenceRefs:['proof.json'],result:'passed'}
test('normalize equivalent report forms without inferring a pass, require every condition',()=>{
  const [row]=normalRows({results:[{id,evidenceRef:'one.log'}]})
  assert.deepEqual(row.evidenceRefs,['one.log'])
  assert.equal(row.result,undefined)
  const ac={id:'AC-EXAMPLE',conditions:[{id:'non-creator-403'},{id:'positive'}],evidence:'单测'}
  const full=coverageFor(ac).map(action=>({...proof,action}))
  assert.deepEqual(incomplete(ac,{result:'passed',checks:full}),[])
  assert.deepEqual(incomplete(ac,{result:'passed',checks:full.filter(c=>c.action!=='non-creator-403')}),['non-creator-403'])
})
