import ts from 'typescript'
import {readdirSync,readFileSync} from 'node:fs'
import {join,relative} from 'node:path'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'

const root=fileURLToPath(new URL('../',import.meta.url))
function scan(file,source) {
  const ast=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,false,ts.ScriptKind.JSX)
  const problems=[]
  function visit(node) {
    if(ts.isStringLiteralLike(node)||ts.isIdentifier(node)||ts.isJsxText(node)||ts.isTemplateLiteralToken(node)) {
      if(/mlwork|TASK-\d{6}-\d{5}|\bml-ebs\b|oracle-ebs|\b0001911\b|EBS_READ_DB|ebsRef|\badapters\/|cd ebs\b|cux-test-write|ml-ebs-uat\.sha256|\bAC-(?:AR-RCPT|IMPORT)-\d+|\b(?:userKey|passwordKey|tokenField|logoutField|logoutValue|roleSwitchStatus|forbiddenResponse|uploadReceiptId)\b/i.test(node.text))
        problems.push(file+':'+(1+ast.getLineAndCharacterOfPosition(node.getStart(ast)).line))
    }
    ts.forEachChild(node,visit)
  }
  visit(ast)
  return problems
}
assert.equal(scan('sample.js',"// ml-ebs\nconst x='AC-TEST-016'").length,0)
assert.equal(scan('sample.js',"if (repo.id==='ml-ebs') launch()").length,1)
assert.equal(scan('sample.js',"const act='cux-test-write'").length,1)
assert.equal(scan('sample.js',"const tokenField='access_token'").length,1)
assert.equal(scan('sample.js',"const receipt='uploadReceiptId'").length,1)
assert.equal(scan('sample.js',"const response={status:403,sha256:'ok'}").length,0)
const files=['index.js','client/index.js']
for(const dir of ['lib','client/src'])for(const file of readdirSync(join(root,dir),{recursive:true})) {
  if(file.endsWith('.js')&&!file.endsWith('.test.js')) files.push(join(dir,file))
}
const hits=files.flatMap(file=>scan(relative(root,join(root,file)),readFileSync(join(root,file),'utf8')))
assert.deepEqual(hits,[],'project literals in production: '+hits.join(', '))
console.log('PASS project boundaries',files.length)

// Inspect the unpacked artifact too. Comments, package metadata and bundled
// examples are distributed text even when the JS parser ignores them.
if(process.argv[2]){
  const bundle=process.argv[2]
  const entries=readdirSync(bundle,{recursive:true,withFileTypes:true})
  const shipped=entries.filter(e=>e.isFile()).map(e=>relative(bundle,join(e.parentPath,e.name)))
  for(const name of ['index.js','package.json','client/index.js','cordis.patch.yml','lib/live/workflow.js'])
    assert.ok(shipped.includes(name),'missing '+name)
  for(const name of shipped){
    assert.doesNotMatch(name,/^(scripts|test|adapters|client\/src)\/|\.test\.js$|\.map$/)
    assert.doesNotMatch(readFileSync(join(bundle,name),'utf8'),/ml-ebs|mlwork|TASK-\d{6}-\d{5}|0001911|EBS_READ_DB|cux-test-write|ml-ebs-uat\.sha256|AC-(?:AR-RCPT|IMPORT)-\d+/i,name)
  }
  console.log('PASS package boundaries',shipped.length)
}
