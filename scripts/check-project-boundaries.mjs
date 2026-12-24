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
      if(/\bml-ebs\b|oracle-ebs|\b0001911\b|EBS_READ_DB|ebsRef|\badapters\/|cd ebs\b|\bAC-(?:AR-RCPT|IMPORT)-\d+/i.test(node.text))
        problems.push(file+':'+(1+ast.getLineAndCharacterOfPosition(node.getStart(ast)).line))
    }
    ts.forEachChild(node,visit)
  }
  visit(ast)
  return problems
}
assert.equal(scan('sample.js',"// ml-ebs\nconst x='AC-TEST-016'").length,0)
assert.equal(scan('sample.js',"if (repo.id==='ml-ebs') launch()").length,1)
const files=['index.js']
for(const dir of ['lib','client/src'])for(const file of readdirSync(join(root,dir),{recursive:true})) {
  if(file.endsWith('.js')&&!file.endsWith('.test.js')) files.push(join(dir,file))
}
const hits=files.flatMap(file=>scan(relative(root,join(root,file)),readFileSync(join(root,file),'utf8')))
assert.deepEqual(hits,[],'project literals in production: '+hits.join(', '))
console.log('PASS project boundaries',files.length)
