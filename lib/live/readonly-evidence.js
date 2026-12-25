import {readObservation} from './live-observation.js'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { writeEvidenceArtifactWithIntegrity } from './gate-evidence.js'

const run = promisify(execFile)
const sha = value => createHash('sha256').update(value).digest('hex')
const pathPattern = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/

function sourceRef(ref) {
  const match = /^(.+):(\d+)$/.exec(String(ref ?? ''))
  const path = match?.[1]
  const line = Number(match?.[2])
  if (!path || !pathPattern.test(path) || path.split('/').some(part => part === '.' || part === '..')
    || !Number.isSafeInteger(line) || line < 1) throw Error(`只读证据必须引用候选文件的相对路径和行号：${ref}`)
  return { path, line }
}

/** Archive exact candidate blobs cited by a passed Agent report; self-reported path:line is never an artifact. */
export async function archiveReadonlyEvidence({ stateDir, repo, candidate, plan, goalId, ticketId, instanceId, environment, rows, toolCalls = [], observation = undefined }) {
  if (!repo || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(String(candidate?.commit ?? ''))
    || !/^[a-f0-9]{64}$/.test(String(plan?.digest ?? '')) || !goalId || !ticketId || !instanceId)
    throw Error('只读证据缺少冻结候选、计划或运行身份')
  if (rows.some(row => row.result === 'passed') && !toolCalls.some(name => String(name).toLowerCase() === 'read'))
    throw Error('通过报告没有实际文件读取调用')
  const output = []
  for (const row of rows) {
    if (row.result !== 'passed') { output.push(row); continue }
    const refs = [...new Set([...(row.evidenceRefs ?? []), ...(row.checks ?? []).flatMap(check => check.evidenceRefs ?? [])])]
    if (!refs.length || refs.length > 50) throw Error('只读证据缺少原文件引用或引用过多')
    const originals=[]
    if(observation){
      if(observation.scope.planDigest!==plan.digest||!toolCalls.includes('observe')) throw Error('未按计划调用观察工具')
      for(const ref of refs.filter(r=>r.startsWith('obs-'))){
        const proof=await readObservation({root:stateDir,goalId,ticketId,instanceId,candidate,ref,...observation})
        originals.push({...proof,ref})
      }
      for(const check of plan.checks.filter(c=>c.acId===row.acId)){
        const report=row.checks?.find(c=>c.checkId===check.id)
        if(!originals.some(p=>report?.evidenceRefs.includes(p.ref)&&p.path===check.path&&p.status>=200&&p.status<300
          &&check.expected.every(value=>p.raw.includes(value)))) throw Error('业务对象原文与冻结预期不符：'+check.id)
      }
    }
    const locations = refs.filter(r=>!observation||!r.startsWith('obs-')).map(sourceRef)
    if(!locations.length) throw Error('缺少候选原文引用')
    const files = new Map()
    for (const { path } of locations) {
      if (files.has(path)) continue
      const { stdout: listing } = await run('git', ['ls-tree', '-z', candidate.commit, '--', path],
        { cwd: repo, encoding: 'utf8', maxBuffer: 4096, timeout: 5000 })
      if (!/^(100644|100755) blob [a-f0-9]+\t/.test(listing) || !listing.endsWith(`\t${path}\0`))
        throw Error(`只读证据不是候选提交中的普通文件：${path}`)
      const { stdout: raw } = await run('git', ['show', `${candidate.commit}:${path}`],
        { cwd: repo, encoding: 'utf8', maxBuffer: 200_000, timeout: 5000 })
      if (!raw || Buffer.byteLength(raw) > 100_000 || raw.includes('\0')
        || /Bearer\s+\S+|-----BEGIN .*PRIVATE KEY|(?:password|access[_-]?token|refresh[_-]?token|authorization|cookie)["']?\s*[:=]\s*["']?[^\s"']/i.test(raw))
        throw Error(`只读证据为空、过大、非文本或含敏感内容：${path}`)
      files.set(path, { path, raw, sha256: sha(raw) })
    }
    const cited = locations.map(({ path, line }) => {
      const value = files.get(path)
      const lines = value.raw.replace(/\n$/, '').split('\n')
      if (line > lines.length) throw Error(`只读证据行号超出候选文件：${path}:${line}`)
      return { path, line, rawLine: lines[line - 1] }
    })
    const proof = { binding: { goalId, ticketId, instanceId, target: candidate.commit,
      tree: candidate.tree, planDigest: plan.digest, environment }, acId: row.acId,
    ...(observation?{originals}:{}), cited, files: [...files.values()] }
    const artifact = await writeEvidenceArtifactWithIntegrity({ stateDir, prefix: 'readonly', runId: ticketId,
      name: row.acId, at: plan.digest, output: JSON.stringify(proof) })
    if (artifact.truncated) throw Error('只读证据归档被截断')
    output.push({ ...row, evidenceRefs: [artifact.ref], evidenceSha256: artifact.evidenceSha256,
      evidenceBytes: artifact.evidenceBytes,
      checks: (row.checks ?? []).map(check => ({ ...check, evidenceRefs: [artifact.ref] })) })
  }
  return output
}
