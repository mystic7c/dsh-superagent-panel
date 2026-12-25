import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { writeFileDurable, renameDurable } from './durable.js'
import { digest } from './resource-lease.js'
import { canonicalJson } from './workflow-store.js'

function directory(root, goalId) {
  if (typeof goalId !== 'string' || !/^[\w-]+$/.test(goalId)) throw Error('无效证据归属')
  return join(root, 'workflow', goalId, 'evidence')
}

function bindingOf(input) {
  if (!input || !input.goal || !input.target || !input.plan || !input.instance || !input.environment)
    throw Error('证据缺少目标、候选、计划、实例或环境')
  return structuredClone(input)
}

/** Store each raw observation with a content-addressed identity before a reviewer can cite it. */
export async function archiveObservation(root, binding, index, record) {
  const bound = bindingOf(binding)
  if (!Number.isSafeInteger(index) || index < 0 || !record || typeof record.raw !== 'string'
    || Buffer.byteLength(record.raw) > 1024 * 1024) throw Error('原始证据无效')
  const dir = directory(root, bound.goal)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const raw = canonicalJson({ binding: bound, index, record: { ...record, rawDigest: digest(record.raw) } })
  const hash = digest(raw)
  const file = join(dir, hash + '.json')
  try { await writeFileDurable(file, raw, { mode: 0o600, flag: 'wx' }) }
  catch (error) { if (error?.code !== 'EEXIST' || await readFile(file, 'utf8') !== raw) throw error }
  return hash
}

/** Rebuild only from immutable originals; Host checks ownership and integrity, not a fixed business response format. */
export async function reconcileReport(root, proof) {
  const binding = bindingOf(proof?.binding)
  const manifest = proof?.manifest
  if (!Number.isSafeInteger(proof.expectedCount) || proof.expectedCount < 1 || proof.expectedCount > 100
    || !Array.isArray(manifest) || manifest.length !== proof.expectedCount
    || new Set(manifest).size !== manifest.length || proof.reviewComplete !== true) throw Error('证据数量或复核状态不匹配')
  const dir = directory(root, binding.goal)
  const rows = []
  for (const [index, hash] of manifest.entries()) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw Error('无效证据引用')
    const raw = await readFile(join(dir, hash + '.json'), 'utf8')
    if (digest(raw) !== hash) throw Error('原始证据已改变')
    const item = JSON.parse(raw)
    const row = item.record
    if (item.index !== index || canonicalJson(item.binding) !== canonicalJson(binding)
      || typeof row?.raw !== 'string' || row.rawDigest !== digest(row.raw)
      || !['passed', 'failed'].includes(row.verdict) || !row.reviewer?.id || !row.reviewer?.backend)
      throw Error('证据归属、原文或独立复核无效')
    rows.push({ index, hash, rawDigest: row.rawDigest, verdict: row.verdict,
      reviewer: row.reviewer, evidenceRefs: row.evidenceRefs ?? [] })
  }
  const report = { binding, manifest, observations: rows,
    result: rows.every(row => row.verdict === 'passed') ? 'passed' : 'failed' }
  const file = join(dir, 'report.json')
  const text = canonicalJson(report)
  if (await readFile(file, 'utf8').catch(error => { if (error?.code !== 'ENOENT') throw error }) !== text) {
    const tmp = file + '.' + randomUUID()
    await writeFileDurable(tmp, text, { mode: 0o600, flag: 'wx' })
    await renameDurable(tmp, file)
  }
  return report
}
