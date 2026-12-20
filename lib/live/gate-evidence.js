/**
 * M02/N03：闸门 → 逐 AC 程序证据。
 *
 * 设计只允许「明确断言/结构化用例结果」把工程闸门映射到 AC（§7.2）；一个测试命令退出 0 不能泛化成全部 AC 的
 * 证明。因此这里要求闸门自己声明 `acIds`，并且输出一个 ```json {"acResults":[...]} 代码块。执行器把闸门输出
 * 持久化成工件，再按契约的 acDigest/Revision/specDigest/target/environment 写 verification 记录；verifier 身份由
 * 执行器给出（`gate:<name>`），worker 不能自报成程序验证。
 *
 * 没有声明 `acIds` 的闸门保持原行为：只影响工程验收，不为任何 AC 作证。
 */
import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileDurable } from './durable.js'
import { validateVerification, deploymentBindingFields, VERIFICATION_RESULTS, candidateBindingOf, sameCandidateBinding,
  resolveVerificationBinding } from './verification.js'
import { deploymentBindingOf } from './deployment.js'

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = value => (typeof value === 'string' ? value.trim() : '')
const sha = value => createHash('sha256').update(String(value ?? '')).digest('hex')

/** Safe path component for the evidence artifact; gate names are operator input. */
const filePart = value => String(value ?? 'gate').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 48) || 'gate'

/**
 * Parse the structured AC assertions a gate must print when it declares `acIds`. The last parsable ```json block
 * wins, so a command may print build logs before its result. Returns `{results, error}`; never guesses.
 * @param {string} output
 */
export function parseGateAcResults(output) {
  const body = String(output ?? '')
  const blocks = [...body.matchAll(/```json\s*\n([\s\S]*?)\n```/g)]
  for (const block of blocks.reverse()) {
    let parsed
    try { parsed = JSON.parse(block[1]) } catch { continue }
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.acResults) ? parsed.acResults : null
    if (!list) continue
    return { results: list.filter(isObject), error: undefined }
  }
  return { results: [], error: '闸门输出里没有 ```json {"acResults":[...]} 代码块' }
}

/**
 * One gate's AC result rows, validated against the frozen contract. A declared AC must appear exactly once; unknown
 * ACs, out-of-scope ids and 人工 ACs are configuration errors, not silently ignored.
 */
function rowsOf({ gate, declared, parsed, contract }) {
  const byId = new Map()
  for (const item of parsed.results) {
    const acId = text(item.acId).toUpperCase()
    if (!acId) return { error: `闸门 ${gate.name} 的 acResults 有一条缺少 acId` }
    if (!declared.includes(acId)) return { error: `闸门 ${gate.name} 报告了未声明的 AC：${acId}` }
    if (byId.has(acId)) return { error: `闸门 ${gate.name} 对 ${acId} 报告了多条结果` }
    const result = text(item.result)
    if (!VERIFICATION_RESULTS.includes(result)) {
      return { error: `闸门 ${gate.name} 的 ${acId} 结果只能是 ${VERIFICATION_RESULTS.join(' / ')}` }
    }
    byId.set(acId, { ...item, acId, result })
  }
  const rows = []
  for (const acId of declared) {
    const item = byId.get(acId)
    const entry = (Array.isArray(contract.acs) ? contract.acs : []).find(ac => String(ac.id).toUpperCase() === acId)
    if (!entry) return { error: `闸门 ${gate.name} 声明的 ${acId} 不在本目标契约范围内` }
    if (entry.evidence === '人工') return { error: `闸门 ${gate.name} 不能为人工 AC ${acId} 提供程序证据` }
    if (!item) {
      if (gate.state === 'passed') return { error: `闸门 ${gate.name} 已通过但没有报告 ${acId} 的结果` }
      continue
    }
    rows.push({ entry, item })
  }
  return { rows }
}

/**
 * Persist one verifier's output as a durable evidence artifact (bounded), returning the artifact-relative ref the
 * verification evaluator can read after the worktree is gone. Used by both engineering gates and post-deploy
 * full-scope verifiers.
 */
export async function writeEvidenceArtifact({ stateDir, prefix = 'gate', runId, name, at, header = '', output = '' }) {
  return (await writeEvidenceArtifactWithIntegrity({ stateDir, prefix, runId, name, at, header, output })).ref
}

/** Content-addressed artifacts preserve an earlier report when a conflicting replay uses the same run/time. */
export async function writeEvidenceArtifactWithIntegrity({ stateDir, prefix = 'gate', runId, name, at, header = '', output = '' }) {
  const dir = join(stateDir, 'artifacts')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const original = Buffer.from(`${header}${String(output ?? '')}\n`, 'utf8')
  const truncated = original.length > 200_000
  // Streaming decode discards an incomplete final UTF-8 sequence instead of introducing a replacement character.
  const body = truncated ? new TextDecoder().decode(original.subarray(0, 200_000), { stream: true }) : original.toString('utf8')
  const evidenceSha256 = sha(body)
  const file = `${filePart(prefix)}-${filePart(runId)}-${filePart(name)}-${sha(at ?? '').slice(0, 8)}-${evidenceSha256}.log`
  await writeFileDurable(join(dir, file), body, { mode: 0o600 })
  return { ref: file, evidenceSha256, evidenceBytes: Buffer.byteLength(body, 'utf8'),
    originalBytes: original.length, truncated }
}

async function writeGateArtifact({ stateDir, run, gate }) {
  const header = [`gate: ${gate.name}`, `command: ${gate.command ?? ''}`, `at: ${gate.at ?? ''}`,
    `state: ${gate.state ?? ''}`, `exit: ${gate.exitCode ?? ''}`, ''].join('\n')
  return writeEvidenceArtifactWithIntegrity({ stateDir, prefix: 'gate', runId: run.id, name: gate.name, at: gate.at,
    header, output: gate.output })
}

/**
 * Record program verification rows for every declared gate that actually ran. Dry runs never write evidence; a gate
 * that passed without its structured rows is reported as an evidence-contract failure (the caller parks the run).
 *
 * @param {{engine:any, repo:any, run:any, ticket:any, gates:any[], log?:Function}} input
 * @returns {Promise<{ok:boolean, recorded?:number, reason?:string, gate?:string}>}
 */
export async function recordGateAcEvidence({ engine, repo, run, ticket, gates, log = () => {} }) {
  const declaredGates = (Array.isArray(repo?.gates) ? repo.gates : [])
    .filter(gate => Array.isArray(gate.acIds) && gate.acIds.length)
  if (!declaredGates.length) return { ok: true, recorded: 0 }
  const goalId = ticket?.workflow?.goalId ?? ticket?.goalId
  if (!goalId) return { ok: true, recorded: 0 }
  const goals = engine?.goals
  if (!goals) return { ok: true, recorded: 0 }
  const store = typeof goals.workflowFor === 'function'
    ? await goals.workflowFor({ id: String(goalId) })
    : goals.workflowStore?.({ id: String(goalId) })
  if (!store || typeof store.appendRecord !== 'function') return { ok: true, recorded: 0 }
  const contract = store.ensureLoaded().contract
  if (!contract || !Array.isArray(contract.acs) || !contract.acs.length) return { ok: true, recorded: 0 }
  const candidate = candidateBindingOf(run?.candidate)
  if (!candidate) return { ok: false, gate: 'candidate', reason: '闸门声明了 AC 证据，但本轮没有完整冻结候选可绑定' }
  const candidateCommit = candidate.commit
  const goalState = store.ensureLoaded()
  const implementNode = (Array.isArray(goalState.nodes) ? goalState.nodes : []).find(node => node?.taskRole === 'implement')
  const ticketId = text(ticket?.id)
  if (!ticketId || text(run?.ticketId) !== ticketId) {
    return { ok: false, gate: 'ticket', reason: '闸门 AC 证据必须绑定权威工单：ticket.id 与 run.ticketId 不一致或缺失' }
  }
  if (!implementNode) {
    return { ok: false, gate: 'candidate', reason: '闸门 AC 证据缺少实施节点，无法绑定权威冻结候选' }
  }
  if (text(implementNode.ticketId) && text(implementNode.ticketId) !== ticketId) {
    return { ok: false, gate: 'ticket', reason: '闸门 AC 证据工单与实施节点绑定的工单不一致' }
  }
  if (implementNode?.outputs?.candidate !== undefined && !sameCandidateBinding(implementNode.outputs.candidate, candidate)) {
    return { ok: false, gate: 'candidate', reason: '闸门运行候选与实施节点冻结候选不一致' }
  }
  if (ticket?.workflowHold?.candidate !== undefined && !sameCandidateBinding(ticket.workflowHold.candidate, candidate)) {
    return { ok: false, gate: 'candidate', reason: '闸门运行候选与工单冻结候选不一致' }
  }
  const binding = resolveVerificationBinding({
    candidate, tickets: engine?.state?.tickets, ticketId, goalId, nodeId: implementNode.id,
    expectedTarget: contract.target,
  })
  if (!binding.ok) return { ok: false, gate: 'candidate', reason: `闸门 AC 证据无法绑定权威身份：${binding.reason}` }
  const environment = text(contract.environment)
  const targetContract = { ...contract, target: candidateCommit }
  const deployment = ticket?.links?.deployment
  const deploymentBinding = deploymentBindingOf(deployment)
  const pendingRecords = []
  for (const config of declaredGates) {
    const gate = (Array.isArray(gates) ? gates : []).find(entry => entry?.name === config.name)
    if (!gate || gate.dryRun === true) continue
    const parsed = parseGateAcResults(gate.output)
    if (parsed.error) {
      // A failed gate may have died before printing; only a passing gate must satisfy the evidence contract.
      if (gate.state === 'passed') {
        return { ok: false, gate: config.name,
          reason: `闸门 ${config.name} 声明了 acIds，但输出不符合证据契约：${parsed.error}` }
      }
      continue
    }
    const declared = config.acIds.map(id => String(id).trim().toUpperCase()).filter(Boolean)
    const { rows, error } = rowsOf({ gate, declared, parsed, contract })
    if (error) return { ok: false, gate: config.name, reason: error }
    if (!rows.length) continue
    const artifact = await writeGateArtifact({ stateDir: engine.stateDir, run, gate })
    if (artifact.truncated) return { ok: false, gate: config.name,
      reason: `闸门 ${config.name} 输出证据超出 200000 字节保存上限，工件已截断，不能支持 AC 结论：${artifact.ref}。请缩小输出并重跑` }
    for (const { entry, item } of rows) {
      // UAT 通过必须绑定真实部署；gates 阶段尚未部署时跳过，留给部署后的 full-verify 入账。
      if (text(entry.evidence) === 'UAT' && item.result === 'passed'
        && (!deploymentBinding || deploymentBinding.commit !== candidateCommit || deploymentBinding.environment !== environment)) continue
      const record = {
        acId: entry.id,
        acDigest: entry.digest,
        contractRevision: Number(contract.revision),
        specDigest: text(contract.specDigest),
        target: candidateCommit,
        candidate: binding.candidate,
        ticketId: binding.ticketId,
        source: binding.source,
        environment,
        verifier: { kind: 'program', id: `gate:${config.name}` },
        method: `gate:${config.name}`,
        observed: text(item.observed) || `闸门 ${config.name} 退出码 ${gate.exitCode ?? 0}`,
        evidenceRefs: [artifact.ref],
        evidenceSha256: artifact.evidenceSha256, evidenceBytes: artifact.evidenceBytes,
        result: item.result,
        at: gate.at ?? new Date().toISOString(),
        attempt: `gate-${run.id}-${gate.at ?? ''}`,
        ...(text(entry.evidence) === 'UAT' && deploymentBinding ? deploymentBindingFields(deploymentBinding) : {}),
      }
      const check = validateVerification(record, targetContract, { deployment, requireBinding: true })
      if (!check.ok) {
        return { ok: false, gate: config.name,
          reason: `闸门 ${config.name} 的 ${entry.id} 证据不合契约：${check.errors.map(error => error.message).join('；')}` }
      }
      const id = `acgate-${sha(`${run.id}:${config.name}:${gate.at ?? ''}:${entry.id}`).slice(0, 32)}`
      pendingRecords.push({ id, kind: 'verification', ...record })
    }
  }
  if (!pendingRecords.length) return { ok: true, recorded: 0 }
  try {
    await store.appendRecords(pendingRecords)
  } catch (error) {
    return { ok: false, gate: pendingRecords[0]?.verifier?.id ?? 'evidence',
      reason: `写入验证记录失败（整批未落盘）：${error?.message ?? error}` }
  }
  const recorded = pendingRecords.length
  if (recorded) log(`gate evidence: ${recorded} AC result(s) recorded`)
  return { ok: true, recorded }
}
