/**
 * Kernel compatibility program-node executor. Program nodes in old workflows are deterministic checks over the
 * working copy's tickets / ledger records / evidence artifacts; external platform effects stay behind injected hooks
 * (`deps.publish`, `deps.prReady`, `deps.fullVerify`, `deps.finalCheck`). Nothing here fakes a pass: missing evidence
 * returns a wait or a failure exactly like the old controller.
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { evaluateAcs } from '../live/verification.js'
import { findingsCounts, markFindingsFixed, mergeFindings, parseFindingsReport, routeOfFinding } from '../live/findings.js'

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = value => (typeof value === 'string' ? value.trim() : '')
const sha256 = value => createHash('sha256').update(String(value ?? '')).digest('hex')

function evidenceAvailableOf(stateRoot) {
  return (ref, record = null) => {
    const text = textOf(ref)
    if (!text) return false
    if (text.startsWith('manual:')) return !record || String(record?.verifier?.kind ?? '') === 'human'
    try {
      const path = text.startsWith('/') ? text : join(stateRoot, 'artifacts', text)
      const info = statSync(path)
      if (!info.isFile() || info.size === 0) return false
      const declared = Number(record?.evidenceBytes)
      if (Number.isFinite(declared) && declared > 0 && info.size !== declared) return false
      const expected = textOf(record?.evidenceSha256).toLowerCase()
      if (!expected) return true
      return createHash('sha256').update(readFileSync(path)).digest('hex') === expected
    } catch { return false }
  }
}

async function readLedgerRecords({ stateRoot, goalId, ledger }) {
  const dir = join(stateRoot, 'workflow', goalId, 'records')
  const unreadable = new Set()
  const files = new Set()
  try {
    for (const name of await readdir(dir)) if (name.endsWith('.json') && !name.startsWith('.')) files.add(name)
  } catch (error) {
    if (error?.code !== 'ENOENT') unreadable.add('records')
  }
  const refs = Array.isArray(ledger?.recordRefs) ? ledger.recordRefs : []
  for (const ref of refs) {
    if (typeof ref?.id === 'string' && !files.has(`${ref.id}.json`)) unreadable.add(ref.id)
  }
  const records = []
  for (const name of files) {
    const id = name.slice(0, -5)
    try {
      const record = JSON.parse(await readFile(join(dir, name), 'utf8'))
      if (!isObject(record) || record.id !== id || typeof record.kind !== 'string') throw new Error('invalid record')
      records.push(record)
    } catch { unreadable.add(id) }
  }
  records.sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? ''))
    || String(left.id ?? '').localeCompare(String(right.id ?? '')))
  return {
    unreadable: [...unreadable].sort(),
    verification: records.filter(record => record.kind === 'verification'),
    exception: records.filter(record => record.kind === 'exception'),
  }
}

function countsOf(evaluation) {
  const results = Array.isArray(evaluation?.results) ? evaluation.results : []
  const passed = results.filter(result => result.state === 'passed' && result.excepted !== true).length
  const acceptedWithExceptions = results.filter(result => result.excepted === true).length
  const failed = results.filter(result => result.state === 'failed' && result.excepted !== true).length
  const pending = Math.max(0, results.length - passed - acceptedWithExceptions - failed)
  return { passed, acceptedWithExceptions, failed, pending, total: results.length }
}

async function evaluateLegacyVerification({ stateRoot, goalId, ledger }) {
  const contract = isObject(ledger?.contract) ? ledger.contract : null
  if (!contract || !Array.isArray(contract.acs) || !contract.acs.length) {
    return { problem: '验证台账缺少契约或 AC 清单，无法核对验证证据' }
  }
  const records = await readLedgerRecords({ stateRoot, goalId, ledger })
  if (records.unreadable.length) {
    return { problem: `验证台账有 ${records.unreadable.length} 条记录不可读或与索引不符：恢复原件后重新核对` }
  }
  const evaluation = evaluateAcs({
    contract, records: records.verification, exceptions: records.exception,
    target: String(contract.target ?? ''),
    evidenceAvailable: evidenceAvailableOf(stateRoot),
  })
  return { evaluation, counts: countsOf(evaluation) }
}

/** @param {{ deployment?: any, target?: string, environment?: string }} [input] */
function deploymentProblem(input = {}) {
  const { deployment, target = '', environment = '' } = input
  if (!isObject(deployment)) return '部署工单没有可识别的部署记录'
  if (deployment.state === 'jobs-incomplete') return '部署 Job 列表不完整：不能确认部署身份'
  if (deployment.deployJob && deployment.deployJob.status !== 'success') return '部署 Job 尚未成功完成'
  const commit = String(deployment.commit ?? deployment.sha ?? '')
  if (!commit) return '部署记录缺少 commit/sha'
  if (deployment.matchesHead === false) return '部署提交不是交付 head'
  if (!String(target ?? '').trim()) return '契约未确认被测版本：不能自动收口部署'
  if (String(commit) !== String(target)) {
    return `部署版本 ${String(commit).slice(0, 12)} 与契约 ${String(target).slice(0, 12)} 不一致`
  }
  if (String(environment ?? '').trim()) {
    if (!deployment.environment) return '部署记录缺少环境身份：不能证明是同一环境'
    if (String(deployment.environment) !== String(environment)) {
      return `部署环境 ${deployment.environment} 与契约 ${environment} 不一致`
    }
  }
  return ''
}

/**
 * Run one legacy program node in the kernel compatibility runtime.
 * @param {{ goal?: any, node?: any, nodes?: any[], ledger?: any, liveDoc?: any, config?: any, deps?: any,
 *   stateRoot?: string, at?: string }} [input]
 */
export async function runLegacyProgramNode(input = {}) {
  const { goal, node, nodes = [], ledger = {}, liveDoc = {}, config = {}, deps = {}, stateRoot = '',
    at = new Date().toISOString() } = input
  const role = String(node?.taskRole ?? node?.id ?? '')
  const contract = isObject(ledger?.contract) ? ledger.contract : {}
  const list = Array.isArray(nodes) ? nodes : []
  const nodeByRole = name => list.find(entry => isObject(entry) && entry.taskRole === name)
  const ticketOf = entry => entry?.ticketId ? liveDoc?.tickets?.[entry.ticketId] : undefined
  const implementNode = nodeByRole('implement')
  const implementTicket = ticketOf(implementNode)

  if (role === 'gates') {
    if (implementNode?.status !== 'succeeded') return { state: 'wait', reason: '实施节点还没有成功' }
    const candidate = implementNode?.outputs?.candidate ?? implementTicket?.workflowHold?.candidate
    if (!isObject(candidate) || !textOf(candidate.commit)) {
      return { state: 'failed', failureClass: 'code-defect', reason: '实施节点没有可核查的冻结候选' }
    }
    return {
      state: 'succeeded', outputDigest: String(candidate.digest ?? candidate.commit), outputs: { candidate },
      summary: `候选 ${String(candidate.id ?? candidate.commit)}`,
    }
  }
  if (role === 'validate-acs' || role === 'verify-acs') {
    const evaluated = await evaluateLegacyVerification({ stateRoot, goalId: String(goal?.id ?? ledger?.goalId ?? ''), ledger })
    if (evaluated.problem) return { state: 'wait', waitingHuman: true, reason: evaluated.problem }
    const { evaluation, counts } = evaluated
    if (evaluation.outcome === 'passed' || evaluation.outcome === 'accepted-with-exceptions') {
      return {
        state: 'succeeded', outputDigest: sha256(JSON.stringify(counts)), outputs: { counts, outcome: evaluation.outcome },
        summary: `AC 通过 ${counts.passed}、例外 ${counts.acceptedWithExceptions}`,
      }
    }
    if (evaluation.outcome === 'failed') {
      return { state: 'failed', failureClass: 'code-defect',
        reason: `AC 验证失败（失败 ${counts.failed}、未收口 ${counts.pending}）` }
    }
    return { state: 'wait', waitingHuman: true, reason: `AC 验证还没有收口（${evaluation.outcome}）` }
  }
  if (role === 'merge-findings') {
    const testNode = nodeByRole('test')
    if (testNode?.status !== 'succeeded') return { state: 'wait', reason: '测试节点还没有成功' }
    const testTicket = ticketOf(testNode)
    const parsed = parseFindingsReport(testTicket?.links?.report?.text ?? '')
    const retest = reason => ({ state: 'wait', external: true, retestNodeId: testNode.id, retestReason: reason, reason })
    if (parsed.error) return retest(`测试报告不符合 findings 契约：${parsed.error}`)
    const target = String(contract.target ?? '')
    const environment = String(contract.environment ?? '')
    if (parsed.meta?.target && target && String(parsed.meta.target) !== target) {
      return retest(`测试报告测的是 ${String(parsed.meta.target).slice(0, 12)}，契约目标 ${target.slice(0, 12)}：需要重新测试`)
    }
    if (parsed.meta?.environment && environment && String(parsed.meta.environment) !== environment) {
      return retest(`测试报告环境是 ${parsed.meta.environment}，契约环境 ${environment}：需要重新测试`)
    }
    if (!parsed.findings.length) {
      return { state: 'wait', waitingHuman: true, reason: '本轮测试没有发现代码缺陷：人工确认收口或改范围' }
    }
    const merged = mergeFindings(Array.isArray(ledger.findings) ? ledger.findings : [],
      parsed.findings.map(finding => ({ ...finding, target: finding.target || target })),
      { source: testTicket?.id ?? '', at })
    ledger.findings = merged.findings
    const open = merged.findings.filter(finding => finding.state === 'open')
    const business = open.filter(finding => routeOfFinding(finding) === 'requirements')
    const environmentFindings = open.filter(finding => routeOfFinding(finding) === 'environment')
    const code = open.filter(finding => routeOfFinding(finding) === 'implement')
    if (business.length) {
      return { state: 'wait', waitingHuman: true,
        reason: `${business.length} 项业务歧义待决定：${business.map(finding => finding.id).join('、')}` }
    }
    if (environmentFindings.length) {
      return { state: 'wait', external: true,
        reason: `${environmentFindings.length} 项环境故障待处理：${environmentFindings.map(finding => finding.id).join('、')}` }
    }
    if (!code.length) {
      return { state: 'wait', waitingHuman: true, reason: '没有代码缺陷可修复：人工确认收口或改范围' }
    }
    return {
      state: 'succeeded', outputDigest: sha256(JSON.stringify(code.map(finding => finding.id).sort())),
      outputs: { findings: code.map(finding => finding.id), counts: findingsCounts(merged.findings) },
      summary: `发现 ${code.length} 项代码缺陷（新增 ${merged.created} / 复用 ${merged.merged}）`,
    }
  }
  if (role === 'deliver') {
    if (!implementTicket) return { state: 'wait', reason: '没有可交付的实施工单' }
    const status = String(implementTicket.status ?? '')
    if (['pushed', 'ci-pending', 'mr-open', 'merged', 'deployed', 'ci-failed', 'merge-blocked'].includes(status)) {
      return { state: 'succeeded', outputDigest: sha256(String(implementTicket.links?.commit ?? status)),
        outputs: { delivery: status }, summary: `交付状态 ${status}` }
    }
    if (node.lastError?.code === 'publish-failed') {
      return { state: 'wait', external: true, reason: String(node.lastError.reason ?? '发布失败') }
    }
    if (status !== 'workflow-held') {
      return { state: 'wait', reason: `实施工单当前 ${status || '未知'}，还不能交付` }
    }
    if (typeof deps.publish !== 'function') {
      return { state: 'wait', reason: '实施工单停在冻结候选：等待外部发布执行器（deps.publish 未注入）' }
    }
    let raw
    try { raw = await deps.publish({ ticket: { ...implementTicket }, goal, node, ledger, contract }) }
    catch (error) {
      return { state: 'failed', failureClass: 'environment', code: 'publish-failed',
        reason: `发布失败：${error instanceof Error ? error.message : String(error)}` }
    }
    if (isObject(raw) && ['succeeded', 'wait', 'failed'].includes(String(raw.state ?? ''))) return raw
    let ticketChanged = false
    if (isObject(raw?.ticket)) {
      Object.assign(implementTicket, raw.ticket, { updatedAt: at })
      ticketChanged = true
    } else if (typeof raw?.status === 'string') {
      implementTicket.status = raw.status
      implementTicket.updatedAt = at
      ticketChanged = true
    }
    const afterStatus = String(implementTicket.status ?? '')
    if (['pushed', 'ci-pending', 'mr-open', 'merged', 'deployed'].includes(afterStatus)) {
      return { state: 'succeeded', outputDigest: sha256(String(implementTicket.links?.commit ?? afterStatus)),
        outputs: { delivery: afterStatus }, summary: `已交付（${afterStatus}）`, ticketChanged }
    }
    return { state: 'failed', failureClass: 'environment', reason: `放行后工单状态是 ${afterStatus || '未知'}`, ticketChanged }
  }
  if (role === 'pr-ready') {
    const status = String(implementTicket?.status ?? '')
    if (['merged', 'deployed'].includes(status)) {
      return { state: 'succeeded', outputDigest: sha256(status), outputs: { endpoint: status }, summary: `终点 ${status}` }
    }
    if (!['pushed', 'ci-pending', 'mr-open', 'ci-failed', 'ci-passed'].includes(status)) {
      return { state: 'wait', reason: `PR 终点需要先交付（当前 ${status || '未知'}）` }
    }
    if (typeof deps.prReady !== 'function') {
      return { state: 'wait', reason: '等待外部 PR 就绪核对器（deps.prReady 未注入）' }
    }
    let raw
    try { raw = await deps.prReady({ ticket: { ...implementTicket }, goal, node, ledger, contract }) }
    catch (error) {
      return { state: 'wait', external: true, reason: `PR 就绪核对失败：${error instanceof Error ? error.message : String(error)}` }
    }
    if (isObject(raw) && typeof raw.state === 'string') return raw
    return { state: 'wait', external: true, reason: 'PR 就绪核对没有给出结论' }
  }
  if (role === 'await-deploy') {
    if (!implementTicket) return { state: 'wait', reason: '还没有实施工单' }
    const repos = Array.isArray(config.repos) ? config.repos : []
    const repo = repos.find(item => isObject(item) && item.id === (goal?.repo ?? goal?.repoId))
    const acceptance = String(repo?.acceptance ?? 'deployed')
    const status = String(implementTicket.status ?? '')
    const sha = String(implementTicket.links?.mergeRequest?.sha ?? implementTicket.links?.commit ?? status)
    const markFixed = () => {
      const current = Array.isArray(ledger.findings) ? ledger.findings : []
      if (!current.some(finding => finding?.state === 'open' && routeOfFinding(finding) === 'implement')) return
      ledger.findings = markFindingsFixed(current, finding => routeOfFinding(finding) === 'implement')
    }
    if (['merged', 'deployed'].includes(status) && acceptance === 'merged') {
      markFixed()
      return { state: 'succeeded', outputDigest: sha256(sha),
        outputs: { endpoint: status === 'deployed' ? 'deployed' : 'merged' }, summary: `已合并（${status}）` }
    }
    if (status === 'deployed') {
      const problem = deploymentProblem({ deployment: implementTicket.links?.deployment,
        target: String(contract.target ?? ''), environment: String(contract.environment ?? '') })
      if (problem) return { state: 'wait', external: true, reason: `等待可识别的部署：${problem}` }
      markFixed()
      return { state: 'succeeded', outputDigest: sha256(sha),
        outputs: { endpoint: 'deployed', deployment: implementTicket.links.deployment }, summary: '已部署' }
    }
    if (status === 'merged') return { state: 'wait', external: true, reason: '已合并，等待部署（该仓库按部署判定）' }
    if (['pushed', 'ci-pending', 'mr-open', 'ci-failed', 'merge-blocked'].includes(status)) {
      return { state: 'wait', external: true, reason: `等待合并/部署（当前 ${status}）` }
    }
    return { state: 'wait', reason: `等待交付（当前 ${status || '未知'}）` }
  }
  if (role === 'full-verify' || role === 'final-check') {
    const hook = role === 'full-verify' ? deps.fullVerify : deps.finalCheck
    if (typeof hook !== 'function') {
      return { state: 'wait',
        reason: `${role} 等待内核程序执行器（尚未注入 deps.${role === 'full-verify' ? 'fullVerify' : 'finalCheck'}）` }
    }
    let raw
    try { raw = await hook({ goal, node, nodes: list, ledger, liveDoc, contract, stateRoot }) }
    catch (error) {
      return { state: 'failed', failureClass: 'environment',
        reason: `${role} 执行失败：${error instanceof Error ? error.message : String(error)}` }
    }
    if (isObject(raw) && typeof raw.state === 'string') return raw
    return { state: 'wait', external: true, reason: `${role} 执行器没有给出结论` }
  }
  return { state: 'failed', failureClass: 'environment', reason: `未知程序节点 ${role || '—'}` }
}
