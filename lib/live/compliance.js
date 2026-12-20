// §7.7 (S4) 合规投影：把契约冻结值、规格校验、method 快照、节点评审与 Red 证据聚成界面可读的一块。
// 所有输入都允许缺失；旧目标/旧 Host 数据降级返回，不抛错、不补造事实。
import { scenarioKindOf } from './specs.js'

const DIMENSIONS = ['architecture', 'contract', 'ux', 'dataEffects']
const RED_REQUIRED_KINDS = new Set(['H', 'E', 'INV'])
const cap = (list, max) => (Array.isArray(list) ? list.slice(0, max) : [])
const text = value => (typeof value === 'string' ? value : '')

/** 用统一形状保留一次四维评审；旧节点没有结构化产物时返回 missing。 */
export function normalizeReview(source) {
  const raw = source && typeof source === 'object' ? source : null
  const dimensions = {}
  const rawDims = raw?.dimensions && typeof raw.dimensions === 'object' ? raw.dimensions : {}
  for (const name of DIMENSIONS) {
    const dim = rawDims[name] && typeof rawDims[name] === 'object' ? rawDims[name] : null
    if (!dim) { dimensions[name] = { verdict: 'missing', blocking: [] }; continue }
    const findings = Array.isArray(dim.findings) ? dim.findings.map(String) : []
    const blocking = Array.isArray(dim.blocking) ? dim.blocking.map(String) : findings
    const capped = cap(blocking, 10)
    dimensions[name] = { verdict: text(dim.verdict) || 'missing', blocking: capped, findings: capped }
  }
  const verdict = raw ? (text(raw.verdict) || 'missing') : 'missing'
  const blocking = Array.isArray(raw?.blocking) ? raw.blocking.map(String) : []
  const evidenceRefs = Array.isArray(raw?.evidenceRefs) ? raw.evidenceRefs.map(String) : []
  const scenarios = Array.isArray(raw?.scenarios) ? raw.scenarios.map(String) : []
  return {
    verdict,
    blocking: cap(blocking, 20),
    evidenceRefs: cap(evidenceRefs, 20),
    scenarios: cap(scenarios, 40),
    dimensions,
    ...(raw?.at ? { at: String(raw.at) } : {}),
    ...(raw?.nodeId ? { nodeId: String(raw.nodeId) } : {}),
  }
}

function latestReviewOf(nodes, fallback) {
  const list = Array.isArray(nodes) ? nodes : []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const node = list[index]
    const review = node?.outputs?.review
    if (review && typeof review === 'object') {
      return { ...review, ...(review.at || node?.updatedAt ? { at: review.at || node.updatedAt } : {}), nodeId: node.id ?? review.nodeId }
    }
  }
  if (fallback && typeof fallback === 'object') return fallback
  return null
}

function checksOf(method, probe, contract) {
  const configured = method?.checks && typeof method.checks === 'object' && !Array.isArray(method.checks)
    ? method.checks : null
  if (configured) {
    return cap(Object.entries(configured).map(([id, command]) => ({ id, title: id, command: text(command) })), 20)
  }
  const raw = Array.isArray(contract?.checks) ? contract.checks
    : Array.isArray(probe?.checks) ? probe.checks : []
  return cap(raw.map((item, index) => typeof item === 'string'
    ? { id: `check-${index + 1}`, title: `check-${index + 1}`, command: item }
    : { id: String(item?.id ?? `check-${index + 1}`), title: String(item?.title ?? item?.id ?? ''),
      command: text(item?.command ?? item?.check) }), 20)
}

function redOf(nodes) {
  const list = Array.isArray(nodes) ? nodes : []
  const entries = []
  for (const node of list) {
    const red = node?.outputs?.redEvidence
    if (!Array.isArray(red)) continue
    for (const item of red) {
      if (!item || typeof item !== 'object') continue
      entries.push({
        scenarioIds: Array.isArray(item.scenarioIds) ? item.scenarioIds.map(String) : [],
        command: text(item.command),
        exitCode: Number.isFinite(Number(item.exitCode)) ? Number(item.exitCode) : null,
        artifact: text(item.artifact),
        at: text(item.at),
      })
    }
  }
  return cap(entries, 40)
}

/**
 * @param {{goal?: any, contract?: any, probe?: any, method?: any, nodes?: any[], acRows?: any[],
 *   workflow?: any, review?: any, goalsInput?: any}} [input]
 */
export function buildCompliance(input = {}) {
  const goal = input.goal ?? {}
  const contract = input.contract ?? input.workflow?.contract ?? {}
  const probe = input.probe ?? goal.probe ?? null
  const method = input.method ?? probe?.method ?? null
  const nodes = Array.isArray(input.nodes) ? input.nodes : []
  const specRef = contract?.specRef && typeof contract.specRef === 'object' ? contract.specRef : {}
  const specs = Array.isArray(probe?.specs) ? probe.specs : []
  const spec = specs.find(item => specRef.specId && String(item?.specId) === String(specRef.specId)) ?? specs[0] ?? {}
  const baseline = {
    specId: text(specRef.specId ?? spec.specId) || null,
    version: specRef.version ?? spec.version ?? null,
    status: text(specRef.status ?? spec.status) || null,
    risk: text(contract?.risk ?? spec.risk ?? method?.risk) || null,
    methodProfile: text(contract?.methodProfile ?? probe?.methodProfile ?? method?.profile) || null,
    methodDigest: text(contract?.methodDigest ?? probe?.methodDigest ?? method?.digest) || null,
    mode: text(method?.mode) || null,
    specDigest: text(contract?.specDigest ?? probe?.digest) || null,
    path: text(specRef.path ?? spec.path ?? probe?.specsPath) || null,
  }

  const rows = Array.isArray(input.acRows) ? input.acRows
    : Array.isArray(input.workflow?.acs) ? input.workflow.acs
      : Array.isArray(contract?.acs) ? contract.acs : []
  const stateById = new Map()
  for (const row of rows) {
    const id = String(row?.id ?? row?.acId ?? '')
    if (id) stateById.set(id, String(row?.state ?? (row?.passed ? 'passed' : '')))
  }
  const contractAcs = Array.isArray(contract?.acs) ? contract.acs
    : Array.isArray(contract?.acIds) ? contract.acIds.map(id => ({ id })) : []
  const seen = new Set()
  const scenarioSource = [...contractAcs, ...rows, ...(Array.isArray(probe?.acs) ? probe.acs : [])]
    .filter(ac => ac && (ac.id ?? ac.acId))
  const red = redOf(nodes)
  const redByScenario = new Map()
  for (const entry of red) for (const id of entry.scenarioIds) redByScenario.set(id, true)
  const items = []
  for (const ac of scenarioSource) {
    const id = String(ac.id ?? ac.acId)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const state = stateById.get(id) ?? String(ac.state ?? '')
    const covered = state === 'passed' || ac.covered === true
    const evidence = text(ac.evidence ?? ac.type ?? ac.evidenceType)
    const kind = text(ac.kind ?? ac.scenarioKind) || scenarioKindOf(id) || 'AC'
    items.push({ id, kind, title: text(ac.title), evidence, covered, red: redByScenario.has(id) === true, state: state || 'unknown' })
  }
  const kinds = { H: 0, E: 0, INV: 0 }
  for (const item of items) if (Object.hasOwn(kinds, item.kind)) kinds[item.kind] += 1
  const scenarios = {
    total: items.length,
    covered: items.filter(item => item.covered).length,
    kinds,
    items: cap(items, 60),
  }
  const uncovered = cap(items.filter(item => !item.covered).map(item => item.id), 30)
  const checks = checksOf(method, probe, contract)

  const reviewSource = input.review ?? latestReviewOf(nodes, contract?.review ?? null)
  const review = normalizeReview(reviewSource)
  const hasMethodData = Boolean(contract?.methodProfile || contract?.methodDigest || method?.profile
    || probe?.methodProfile || (Array.isArray(probe?.specs) && probe.specs.length))

  const gaps = []
  const pushGap = (kind, message, id) => {
    if (gaps.length >= 30) return
    const value = text(message)
    if (!value) return
    gaps.push({ kind, message: value.slice(0, 300), ...(id ? { id: String(id) } : {}) })
  }
  for (const item of items) {
    if (!item.covered) pushGap('scenario', item.title ? `${item.id} ${item.title}` : item.id, item.id)
    if (RED_REQUIRED_KINDS.has(String(item.kind).toUpperCase())) {
      if (!item.red) pushGap('red', item.id, item.id)
    }
    if (!item.evidence) pushGap('evidence', item.id, item.id)
  }
  for (const gap of Array.isArray(probe?.gaps) ? probe.gaps : []) {
    pushGap('spec', typeof gap === 'string' ? gap : gap?.message ?? '')
  }
  for (const gap of Array.isArray(method?.gaps) ? method.gaps : []) {
    pushGap('method', typeof gap === 'string' ? gap : gap?.message ?? gap?.text ?? '')
  }
  if (probe?.error) pushGap('spec', probe.error.message ?? probe.error.file ?? 'spec error')
  if (method?.error) pushGap('method', method.error.message ?? method.error.file ?? String(method.error))
  for (const item of review.blocking) pushGap('review', item)
  if (hasMethodData && review.verdict === 'missing' && (nodes.length || contract?.methodProfile)) pushGap('review', 'review-missing')
  if (!hasMethodData) gaps.length = 0

  const compliant = !hasMethodData ? null
    : gaps.length === 0 && review.verdict !== 'fail' && review.verdict !== 'invalid'
      && (!items.length || scenarios.covered === scenarios.total)
  const shadow = baseline.mode === 'shadow'
  return { compliant, baseline, scenarios, uncovered, checks, red, review, gaps, shadow }
}

/** 由合规投影产出的 attention 扩展项；不改变 needsHuman/needsHumanKind 口径。 */
export function complianceAttentionOf(compliance) {
  if (!compliance || typeof compliance !== 'object') return []
  const items = []
  for (const gap of cap(compliance.gaps, 8)) {
    items.push({ id: `compliance:${gap.kind}:${gap.id ?? gap.message.slice(0, 24)}`, kind: 'compliance',
      scope: 'goal', impact: 3, since: null, gapKind: String(gap.kind ?? ''), ...(gap.id ? { acId: String(gap.id) } : {}),
      detail: String(gap.message ?? ''), severity: compliance.shadow ? 'warn' : 'blocking',
      blocking: !compliance.shadow })
  }
  if (!items.length && compliance.compliant === false) {
    items.push({ id: 'compliance', kind: 'compliance', scope: 'goal', impact: 3, since: null, gapKind: 'review',
      detail: String(compliance.review?.verdict ?? ''), severity: compliance.shadow ? 'warn' : 'blocking',
      blocking: !compliance.shadow })
  }
  return items
}
