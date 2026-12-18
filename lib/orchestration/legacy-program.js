/**
 * Kernel compatibility program-node executor. Program nodes in old workflows are deterministic checks over the
 * working copy's tickets / ledger records / evidence artifacts; external platform effects stay behind injected hooks
 * (`deps.publish`, `deps.prReady`, `deps.fullVerify`, `deps.finalCheck`). Nothing here fakes a pass: missing evidence
 * returns a wait or a failure exactly like the old controller.
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { evaluateAcs, deploymentBindingFields, validateVerification } from '../live/verification.js'
import { deploymentBindingOf } from '../live/deployment.js'
import { parseGateAcResults, writeEvidenceArtifactWithIntegrity } from '../live/gate-evidence.js'
import { runCommand } from '../live/executor.js'
import { recordDigest } from '../live/workflow-store.js'
import { readFindingResolutions } from '../live/finding-resolution.js'
import { findingsCounts, findingsReadyForFinal, markFindingsFixed, markFindingsVerified, mergeFindings,
  parseFindingsReport, routeOfFinding } from '../live/findings.js'
import { appendLegacyRecord, readLegacyRecord } from './legacy-records.js'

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

export async function evaluateLegacyVerification({ stateRoot, goalId, ledger }) {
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

function deploymentResetOutcome({ node, nodeByRole, liveDoc }) {
  const directed = nodeByRole('re-verify')
  const directedTicket = directed?.ticketId ? liveDoc?.tickets?.[directed.ticketId] : undefined
  if (directed && ['dispatching', 'running'].includes(String(directed.status ?? ''))
    && ['queued', 'preparing', 'running', 'working'].includes(String(directedTicket?.status ?? ''))) {
    return { state: 'wait', waitingHuman: true,
      reason: '部署批次已变，原定向复验仍在执行或退出未知：先核对停止，不新建尝试' }
  }
  const reason = '部署批次已变或身份未知：需要在当前部署重新定向复验和全范围验证'
  const nodePatches = []
  if (directed) {
    nodePatches.push({ id: directed.id, patch: {
      status: 'pending', outputDigest: '', outputs: {},
      previousTicketId: directed.ticketId ?? directed.previousTicketId ?? null, ticketId: null,
      lastError: { class: 'environment', reason },
    } })
  }
  nodePatches.push({ id: node.id, patch: { status: 'pending', outputDigest: '', outputs: {},
    lastError: { class: 'environment', reason } } })
  return { state: 'wait', external: true,
    reason: '部署批次已变或身份未知：旧验证不支持当前部署，请重新复验', nodePatches }
}

async function runBuiltinFullVerify({ goal, node, nodes, ledger, liveDoc, config, deps, stateRoot, at, contract, implementTicket, nodeByRole }) {
  const goalId = String(goal?.id ?? ledger?.goalId ?? '')
  if (!implementTicket) return { state: 'wait', reason: '还没有实施工单' }
  const target = String(contract.target ?? '')
  const environment = String(contract.environment ?? '')
  const identityProblem = deploymentProblem({ deployment: implementTicket.links?.deployment, target, environment })
  if (identityProblem) return { state: 'wait', external: true, reason: `等待可识别的部署：${identityProblem}` }
  const deploymentBinding = deploymentBindingOf(implementTicket.links?.deployment)
  if (!deploymentBinding) {
    return { state: 'wait', external: true,
      reason: '部署缺少可核对的批次身份（部署 ID、流水线/Job 或平台完成记录）：不能开始全范围验证' }
  }
  const currentDeployment = () => implementTicket.status === 'deployed'
    ? deploymentBindingOf(implementTicket.links?.deployment) : null
  const directed = nodeByRole('re-verify')
  if (directed?.outputs?.deploymentKey !== deploymentBinding.key) {
    return deploymentResetOutcome({ node, nodeByRole, liveDoc })
  }
  const repo = (Array.isArray(config.repos) ? config.repos : [])
    .find(item => isObject(item) && item.id === (goal?.repo ?? goal?.repoId))
  if (!repo) {
    return { state: 'failed', failureClass: 'environment', reason: `读不到仓库 ${goal?.repo ?? goal?.repoId ?? '—'} 的配置` }
  }
  const verifiers = Array.isArray(repo.workflow?.fullVerify) ? repo.workflow.fullVerify : []
  const scope = Array.isArray(contract.acs) ? contract.acs : []
  const programScope = scope.filter(entry => String(entry.evidence ?? '') !== '人工')
  if (!programScope.length) {
    return { state: 'succeeded', outputDigest: sha256(`no-program-acs:${deploymentBinding.key}`),
      summary: '没有程序可验证的 AC：终检等待人工记录',
      outputs: { acs: { total: scope.length, program: 0 }, deploymentKey: deploymentBinding.key } }
  }
  if (!verifiers.length) {
    return { state: 'wait', waitingHuman: true,
      reason: '没有配置部署后全范围验证命令（workflow.fullVerify）：无法自动收口，请导入验证记录或补齐配置' }
  }
  const declared = new Set()
  for (const verifier of verifiers) {
    const ids = Array.isArray(verifier.acIds) ? verifier.acIds : []
    for (const id of ids) {
      const entry = scope.find(ac => String(ac.id).toUpperCase() === String(id).toUpperCase())
      if (!entry) return { state: 'wait', waitingHuman: true, reason: `fullVerify ${verifier.name} 声明了契约外 AC ${id}` }
      if (String(entry.evidence ?? '') === '人工') {
        return { state: 'wait', waitingHuman: true, reason: `fullVerify ${verifier.name} 不能验证人工 AC ${id}` }
      }
      declared.add(entry.id)
    }
  }
  const uncovered = programScope.filter(entry => !declared.has(entry.id))
  if (uncovered.length) {
    return { state: 'wait', waitingHuman: true,
      reason: `全范围验证没有覆盖程序 AC：${uncovered.map(entry => entry.id).join('、')}` }
  }
  if (!textOf(repo.repo)) {
    return { state: 'failed', failureClass: 'environment',
      reason: `仓库 ${repo.id ?? goal?.repo ?? '—'} 没有配置本地路径：无法运行全范围验证命令` }
  }
  const command = typeof deps.runCommand === 'function' ? deps.runCommand : runCommand
  const repoRoot = resolve(String(repo.repo))
  const revision = Number(contract.revision ?? contract.contractRevision ?? 1)
  const rows = []
  for (const verifier of verifiers) {
    const name = String(verifier.name ?? '—')
    const cwd = verifier.cwd ? resolve(repoRoot, verifier.cwd) : repoRoot
    if (cwd !== repoRoot && !cwd.startsWith(`${repoRoot}${sep}`)) {
      return { state: 'failed', failureClass: 'environment', reason: `fullVerify ${name} 的目录越出仓库：${verifier.cwd}` }
    }
    let result
    try {
      const timeoutMs = Number(verifier.timeoutMs ?? config.executor?.timeoutMs)
      result = await command(verifier.command, {
        cwd, ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
        env: { SUPERAGENT_AC_TARGET: target, SUPERAGENT_AC_ENVIRONMENT: environment,
          SUPERAGENT_AC_DEPLOYMENT_KEY: deploymentBinding.key },
      })
    } catch (error) {
      return { state: 'wait', external: true, reason: `fullVerify ${name} 无法启动：${error?.message ?? error}` }
    }
    if (currentDeployment()?.key !== deploymentBinding.key) return deploymentResetOutcome({ node, nodeByRole, liveDoc })
    if (result?.aborted) return { state: 'wait', external: true, reason: `fullVerify ${name} 被停止` }
    if (result?.timedOut) return { state: 'wait', external: true, reason: `fullVerify ${name} 超时：本次输出不能作为通过证据` }
    if (result?.exitCode !== 0) {
      return { state: 'failed', failureClass: 'environment',
        reason: `fullVerify ${name} 未正常完成（退出码 ${result?.exitCode ?? '未知'}）：本次输出不能作为通过证据` }
    }
    const parsed = parseGateAcResults(result.output)
    if (parsed.error) {
      return { state: 'failed', failureClass: 'environment', reason: `fullVerify ${name} 输出不符合证据契约：${parsed.error}` }
    }
    const declaredIds = (Array.isArray(verifier.acIds) ? verifier.acIds : []).map(value => String(value).toUpperCase())
    const byId = new Map()
    for (const item of parsed.results) {
      const id = String(item.acId ?? '').trim().toUpperCase()
      if (!declaredIds.includes(id)) {
        return { state: 'failed', failureClass: 'environment',
          reason: `fullVerify ${name} 报告了未声明的 AC：${id || '缺少 acId'}` }
      }
      if (byId.has(id)) {
        return { state: 'failed', failureClass: 'environment', reason: `fullVerify ${name} 对 ${id} 报告了多条结果` }
      }
      byId.set(id, item)
    }
    let artifact
    try {
      artifact = await writeEvidenceArtifactWithIntegrity({
        stateDir: stateRoot, prefix: 'full', runId: name, name: target.slice(0, 12), at,
        header: [`verifier: ${name}`, `command: ${verifier.command}`, `target: ${target}`,
          `environment: ${environment}`, `deploymentKey: ${deploymentBinding.key}`, `at: ${at}`, ''].join('\n'),
        output: result.output,
      })
    } catch (error) {
      return { state: 'failed', failureClass: 'environment',
        reason: `fullVerify ${name} 证据工件写入失败：${error instanceof Error ? error.message : String(error)}` }
    }
    if (artifact.truncated) {
      return { state: 'failed', failureClass: 'environment',
        reason: `fullVerify ${name} 输出证据超出 200000 字节保存上限，工件已截断：${artifact.ref}；缩小输出后重跑` }
    }
    const pendingRecords = []
    for (const id of declaredIds) {
      const entry = scope.find(ac => String(ac.id).toUpperCase() === id)
      const item = byId.get(id)
      if (!item) return { state: 'failed', failureClass: 'environment', reason: `fullVerify ${name} 没有报告 ${id} 的结果` }
      const record = {
        acId: entry.id, acDigest: entry.digest, contractRevision: revision,
        specDigest: String(contract.specDigest ?? ''), target, environment, deploymentKey: deploymentBinding.key,
        verifier: { kind: 'program', id: `full-verify:${name}` },
        method: `full-verify:${name}`,
        observed: String(item.observed ?? '').trim() || `fullVerify ${name} exit ${result?.exitCode ?? 0}`,
        evidenceRefs: [artifact.ref], evidenceSha256: artifact.evidenceSha256, evidenceBytes: artifact.evidenceBytes,
        result: String(item.result ?? ''), at, attempt: `full-verify-${at}`,
        ...deploymentBindingFields(deploymentBinding),
      }
      const check = validateVerification(record, { ...contract, target }, { deployment: implementTicket.links?.deployment })
      if (!check.ok) {
        return { state: 'failed', failureClass: 'environment',
          reason: `fullVerify ${name} 的 ${entry.id} 证据不合契约：${check.errors.map(error => error.message).join('；')}` }
      }
      pendingRecords.push({ id: `acfull-${sha256(`${target}:${at}:${name}:${entry.id}`).slice(0, 32)}`, kind: 'verification', ...record })
    }
    for (const record of pendingRecords) {
      if (currentDeployment()?.key !== deploymentBinding.key) return deploymentResetOutcome({ node, nodeByRole, liveDoc })
      try {
        await appendLegacyRecord({ stateRoot, goalId, ledger, record })
      } catch (error) {
        return { state: 'wait', external: true,
          reason: `fullVerify ${name} 的证据记录未写入：${error instanceof Error ? error.message : String(error)}` }
      }
      rows.push({ acId: record.acId, result: record.result, verifier: name })
    }
  }
  const failed = rows.filter(row => row.result === 'failed')
  if (failed.length) {
    return { state: 'failed', failureClass: 'code-defect',
      reason: `部署后全范围验证未通过：${failed.slice(0, 5).map(row => `${row.acId}（${row.verifier}）`).join('、')}` }
  }
  const pending = rows.filter(row => ['blocked', 'not-run'].includes(row.result))
  if (pending.length) {
    return { state: 'wait', external: true,
      reason: `部署后全范围验证未完成：${pending.slice(0, 5).map(row => `${row.acId}（${row.verifier}）`).join('、')}` }
  }
  if (currentDeployment()?.key !== deploymentBinding.key) return deploymentResetOutcome({ node, nodeByRole, liveDoc })
  return {
    state: 'succeeded',
    outputDigest: sha256(JSON.stringify({ deploymentKey: deploymentBinding.key,
      results: rows.map(row => `${row.acId}:${row.result}`).sort() })),
    summary: `部署后全范围验证通过 ${rows.length} 项（${verifiers.length} 条命令）`,
    outputs: { acs: { total: scope.length, program: rows.length }, deploymentKey: deploymentBinding.key },
  }
}

async function runBuiltinFinalCheck({ goal, node, nodes, ledger, liveDoc, stateRoot, at, contract, implementTicket, nodeByRole }) {
  const goalId = String(goal?.id ?? ledger?.goalId ?? '')
  const fullVerify = nodeByRole('full-verify')
  const currentDeployment = () => implementTicket?.status === 'deployed'
    ? deploymentBindingOf(implementTicket.links?.deployment) : null
  if (fullVerify && (!currentDeployment() || fullVerify.outputs?.deploymentKey !== currentDeployment()?.key)) {
    return deploymentResetOutcome({ node, nodeByRole, liveDoc })
  }
  const reverify = nodeByRole('re-verify')
  const reverifyTicket = reverify?.ticketId ? liveDoc?.tickets?.[reverify.ticketId] : undefined
  const parsed = parseFindingsReport(reverifyTicket?.links?.report?.text ?? '')
  if (parsed.error) {
    return { state: 'failed', failureClass: 'code-defect', reason: `定向复验报告不符合 findings 契约：${parsed.error}` }
  }
  const invalidReport = reason => ({
    state: 'wait', external: true, reason,
    ...(reverify ? { nodePatches: [{ id: reverify.id, patch: { status: 'pending', ticketId: null,
      outputDigest: '', retry: false, lastError: { class: 'environment', code: 'report-invalid', reason } } }] } : {}),
  })
  const target = String(contract.target ?? '')
  if (!target) return { state: 'wait', waitingHuman: true, reason: '契约还没有确认被测版本：终检无法绑定版本' }
  const meta = parsed.meta
  if (!meta?.target) return invalidReport('定向复验报告缺少 target：不能证明是同一被测版本')
  if (String(meta.target) !== target) {
    return invalidReport(`定向复验报告 target ${String(meta.target).slice(0, 12)} 与契约 ${target.slice(0, 12)} 不一致`)
  }
  const environment = String(contract.environment ?? '')
  if (environment && String(meta.environment ?? '') !== environment) {
    return invalidReport(`定向复验报告 environment ${meta.environment || '缺失'} 与契约 ${environment} 不一致`)
  }
  if (!Array.isArray(meta.checked)) {
    return invalidReport('定向复验报告缺少 checked 覆盖清单：不能证明复验了哪些 finding')
  }
  const checked = new Set(meta.checked.map(String))
  const merged = mergeFindings(Array.isArray(ledger.findings) ? ledger.findings : [],
    parsed.findings.map(finding => ({ ...finding, target: finding.target || target })),
    { source: reverifyTicket?.id ?? '', at })
  if (merged.created || merged.merged) ledger.findings = merged.findings
  const recordStore = {
    ensureLoaded: () => ({ recordRefs: Array.isArray(ledger.recordRefs) ? ledger.recordRefs : [] }),
    async getRecord(id) {
      const record = await readLegacyRecord({ stateRoot, goalId, id })
      if (!record) return undefined
      const refs = Array.isArray(ledger.recordRefs) ? ledger.recordRefs.filter(ref => ref?.id === id) : []
      if (refs.some(ref => (ref.kind && ref.kind !== record.kind) || (ref.digest && ref.digest !== recordDigest(record)))) {
        throw new Error('记录原件与固定摘要不符')
      }
      return record
    },
  }
  const receipts = await readFindingResolutions(recordStore, merged.findings, contract)
  if (receipts.problems.length) {
    return { state: 'wait', waitingHuman: true,
      reason: `人工发现处理原件待核对：${receipts.problems.map(item => `${item.id} ${item.reason}`).join('；')}` }
  }
  const findings = receipts.findings
  const uncovered = findings.filter(finding => finding.state === 'fixed' && !checked.has(String(finding.id)))
  if (uncovered.length) {
    return invalidReport(`定向复验报告没有覆盖 ${uncovered.length} 项 fixed finding：${uncovered
      .slice(0, 3).map(finding => finding.id).join('、')}`)
  }
  const open = findings.filter(finding => finding.state === 'open')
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
  if (code.length) {
    return { state: 'failed', failureClass: 'code-defect',
      reason: `复验仍复现 ${code.length} 项代码缺陷：${code.slice(0, 3)
        .map(finding => `${finding.id} ${String(finding.summary).slice(0, 80)}`).join('；')}` }
  }
  const evaluated = await evaluateLegacyVerification({ stateRoot, goalId, ledger })
  if (evaluated.problem) {
    return { state: 'wait', waitingHuman: true, reason: `全范围终检等待验证台账就绪：${evaluated.problem}` }
  }
  if (evaluated.evaluation.outcome !== 'passed' && evaluated.evaluation.outcome !== 'accepted-with-exceptions') {
    return { state: 'wait', waitingHuman: true, reason: `全范围终检等待 AC 收口（${evaluated.evaluation.outcome}）` }
  }
  const scopeIds = [...new Set((Array.isArray(contract.acs) && contract.acs.length
    ? contract.acs.map(entry => String(entry.id))
    : Array.isArray(contract.acIds) ? contract.acIds.map(String) : []).map(id => id.toUpperCase()))]
  if (!scopeIds.length) return { state: 'wait', waitingHuman: true, reason: '契约没有 AC 范围：无法做全范围终检' }
  const deployment = implementTicket?.links?.deployment
  const deployedAt = deployment?.completedAt ?? deployment?.at
  const directedAt = reverifyTicket?.completedAt ?? reverifyTicket?.links?.report?.at
  const boundaries = [deployedAt, directedAt].map(value => Date.parse(value ?? '')).filter(Number.isFinite)
  if (!boundaries.length) {
    return { state: 'wait', waitingHuman: true, reason: '没有部署/定向复验的完成时间：不能证明全范围验证发生在其后' }
  }
  const boundaryMs = Math.max(...boundaries)
  const records = await readLedgerRecords({ stateRoot, goalId, ledger })
  if (records.unreadable.length) {
    return { state: 'wait', waitingHuman: true, reason: '验证原件缺失、不可读或与固定摘要不符：恢复原件后重新终检' }
  }
  const sameVersion = record => String(record?.target ?? '') === target
    && (!environment || String(record?.environment ?? '') === environment)
    && (!fullVerify || record?.verifier?.kind !== 'program' || record.deploymentKey === fullVerify.outputs?.deploymentKey)
    && Number.isFinite(Date.parse(record?.at ?? '')) && Date.parse(record.at) >= boundaryMs
  const covers = (record, id) => String(record?.acId ?? '').toUpperCase() === id
  const missingFresh = scopeIds.filter(id => !records.verification.some(record =>
    covers(record, id) && record.result === 'passed' && sameVersion(record))
    && !records.exception.some(record => covers(record, id) && sameVersion(record)))
  if (missingFresh.length) {
    return { state: 'wait', waitingHuman: true,
      reason: `全范围终检需要部署/定向复验之后的新验证证据：${missingFresh.join('、')} 仍只有旧的通过记录或没有记录` }
  }
  const normalized = findings.map(finding => (finding.state === 'verified'
    && String(finding.verifiedTarget ?? '') && String(finding.verifiedTarget) !== target)
    ? { ...finding, state: 'fixed', verifiedTarget: '' } : finding)
  const verified = markFindingsVerified(normalized, target)
  ledger.findings = verified
  const counts = findingsCounts(verified)
  if (!findingsReadyForFinal(verified, target)) {
    return { state: 'failed', failureClass: 'code-defect', reason: 'findings 没有在同一个 target 上完成验证：先重新定向复验' }
  }
  return { state: 'succeeded',
    outputDigest: sha256(JSON.stringify(verified.map(finding => `${finding.id}:${finding.state}:${finding.verifiedTarget ?? ''}`).sort())),
    summary: `全范围终检通过：${counts.verified}/${counts.total} 项已验证`,
    outputs: { findings: counts, endpoint: 'deployed' } }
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
    if (typeof hook === 'function') {
      let raw
      try { raw = await hook({ goal, node, nodes: list, ledger, liveDoc, contract, stateRoot }) }
      catch (error) {
        return { state: 'failed', failureClass: 'environment',
          reason: `${role} 执行失败：${error instanceof Error ? error.message : String(error)}` }
      }
      if (isObject(raw) && typeof raw.state === 'string') return raw
      return { state: 'wait', external: true, reason: `${role} 执行器没有给出结论` }
    }
    return role === 'full-verify'
      ? runBuiltinFullVerify({ goal, node, nodes: list, ledger, liveDoc, config, deps, stateRoot, at, contract,
        implementTicket, nodeByRole })
      : runBuiltinFinalCheck({ goal, node, nodes: list, ledger, liveDoc, stateRoot, at, contract,
        implementTicket, nodeByRole })
  }
  return { state: 'failed', failureClass: 'environment', reason: `未知程序节点 ${role || '—'}` }
}
