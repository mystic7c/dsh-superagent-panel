import test from 'node:test'
import assert from 'node:assert/strict'
import {executionProfile} from './execution-profile.js'
import {uatPreflight,serviceDeclaration} from './uat-preflight.js'
const service={start:['node','server.js'],port:3300,health:'/ready'}
for (const backend of ['claude','codex']) test(backend+' scoped read-only declaration',()=>{
 const execution=executionProfile({profiles:{default:{backend}},service})
 const repo={repo:'/tmp/demo',workflow:{execution}}
 const permissions={enabled:true,acIds:['x'],environment:'test',allowedActions:['read-only-verification'],testDataRef:'fixture'}
 const check=extra=>uatPreflight({repo,permissions:{...permissions,...extra},environment:'test',acIds:['x']})
 assert.equal(check({}).service.frontendPort,3300)
 assert(check({}).ok)
 for (const extra of [{allowedActions:['write']},{acIds:['x','y']},{environment:'prod'},{accountRefs:['other']}])
   assert(!check(extra).ok)
})
test('invalid service declarations never launch',()=>{
 for(const patch of [{start:'shell'},{port:0},{health:'//elsewhere'},{password:'unsafe'}])
   assert.throws(()=>serviceDeclaration({...service,...patch}))
})
