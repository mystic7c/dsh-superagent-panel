import test from 'node:test'
import assert from 'node:assert/strict'
import {inspectionRecap} from './inspection-recap.js'
test('report scope never expands to missing conditions or unconfirmed recovery',()=>{
  const hash='b'.repeat(64)
  const row={status:200,expected:hash,sha256:hash,passed:true}
  const inspection={result:'passed',proposal:{answer:{checks:[{},{}]}},manifest:[hash],observations:[row],restored:true,released:true,changes:[{key:'secret'}]}
  const recap=()=>inspectionRecap({id:'g',state:'done',inspection})
  assert.equal(recap().verified,1)
  assert.equal(recap().complete,false)
  assert.equal(recap().conditions[1].state,'unverified')
  assert.ok(!JSON.stringify(recap()).includes('secret'))
  inspection.manifest.push('a'.repeat(64))
  inspection.observations.push(row)
  assert.equal(recap().complete,true)
  inspection.restored=false
  assert.equal(recap().complete,false)
  inspection.error='evidence-invalid'
  assert.equal(recap().verified,0)
})
test('explicit denial can pass only with 403 and matching proof',()=>{
  const hash='a'.repeat(64)
  const row={field:'@forbidden',status:403,expected:hash,sha256:hash,passed:true}
  const inspection={result:'passed',observations:[row],restored:true,released:true}
  const recap=()=>inspectionRecap({state:'done',inspection})
  assert.equal(recap().complete,true)
  row.status=200
  assert.equal(recap().complete,false)
})
