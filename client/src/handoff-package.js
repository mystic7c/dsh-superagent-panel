/* 只读交接包视图与错误文案：实例详情、协调者替换、任务交接卡共用；复用现有 sa-handoff-card / sa-kv 样式。 */
import { usePanel } from "./api.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { React, h, useEffect, useRef, useState } from "./react.js"

Object.assign(PAGE_TEXT, {
  'handoffPkg.title': ['交接包', 'Handoff package'],
  'handoffPkg.version': ['版本 v{version} · 摘要 {digest}', 'Version v{version} · digest {digest}'],
  'handoffPkg.loading': ['正在加载交接包…', 'Loading handoff package…'],
  'handoffPkg.legacy': ['此交接来自旧版交接卡，没有可核验的交接包', 'Legacy handoff card; no verifiable package'],
  'handoffPkg.gapsTitle': ['无法核对项', 'Could not verify'],
  'handoffPkg.gap': ['无法核对：{item}', 'Could not verify: {item}'],
  'handoffPkg.budget': ['额度占用：{reserved} 预留，{unknown} 待核对，{consumed} 已用',
    'Budget: {reserved} reserved, {unknown} held for review, {consumed} used'],
  'handoffPkg.stale': ['交接包已过期：{field} 已变更，请重新生成', 'Handoff package is stale: {field} changed; generate a new one'],
  'handoffPkg.missing': ['交接包缺少字段：{field}', 'Handoff package is missing field: {field}'],
  'handoffPkg.digest': ['交接包摘要与内容不符（{field}），已拒绝加载', 'The handoff package digest does not match its content ({field}); load refused'],
  'handoffPkg.identity': ['交接包绑定的身份不一致：{field}（期望 {expected}，实际 {actual}）',
    'The handoff package is bound to a different identity: {field} (expected {expected}, actual {actual})'],
  'handoffPkg.invalid': ['交接包字段不合法：{field}（{errors}）', 'Invalid handoff package field: {field} ({errors})'],
  'handoffPkg.notFound': ['交接包不存在：{packageId}', 'Handoff package not found: {packageId}'],
  'handoffPkg.goal': ['目标', 'Goal'],
  'handoffPkg.role': ['岗位 / 版本', 'Role / version'],
  'handoffPkg.from': ['原实例', 'From instance'],
  'handoffPkg.to': ['继任者', 'To instance'],
  'handoffPkg.tickets': ['工单', 'Tickets'],
  'handoffPkg.runs': ['Run', 'Runs'],
  'handoffPkg.plan': ['计划 / 修订', 'Plan / revision'],
  'handoffPkg.contract': ['契约修订', 'Contract revision'],
  'handoffPkg.target': ['候选版本', 'Candidate'],
  'handoffPkg.snapshot': ['快照时间', 'Snapshot at'],
  'handoffPkg.technical': ['绑定与版本详情', 'Bindings and version details'],
  'handoffPkg.findings': ['已完成发现', 'Completed findings'],
  'handoffPkg.decisions': ['已作决定', 'Decisions'],
  'handoffPkg.openItems': ['未决项', 'Open items'],
  'handoffPkg.tasks': ['任务上下文', 'Task context'],
  'handoffPkg.evidence': ['证据引用', 'Evidence references'],
  'handoffPkg.reservations': ['额度预留引用', 'Budget reservations'],
  'handoffPkg.none': ['无', 'None'],
  'handoffPkg.verifiable': ['可核对', 'Verifiable'],
  'handoffPkg.unverifiable': ['无法核对', 'Could not verify'],
  'handoffPkg.open': ['展开 {name}', 'Show {name}'],
  'handoffPkg.close': ['收起 {name}', 'Hide {name}'],
})

/** 把 Host 交接包字段级错误转成面板本地文案；未知错误保留原句。 */
export function handoffErrorText(t, failure) {
  const details = failure?.details ?? {}
  const code = String(details.errorI18n?.code ?? details.code ?? '')
  const values = details.errorI18n?.values ?? details.values ?? {}
  if (code === 'handoff.stale') return pt(t, 'handoffPkg.stale', { field: values.field ?? '—' })
  if (code === 'handoff.missing-field') return pt(t, 'handoffPkg.missing', { field: values.field ?? '—' })
  if (code === 'handoff.digest-mismatch') return pt(t, 'handoffPkg.digest', { field: values.field ?? '—' })
  if (code === 'handoff.identity-mismatch') return pt(t, 'handoffPkg.identity', {
    field: values.field ?? '—', expected: values.expected ?? '—', actual: values.actual ?? '—' })
  if (code === 'handoff.invalid-field') return pt(t, 'handoffPkg.invalid', {
    field: values.field ?? '—', errors: Array.isArray(values.errors) ? values.errors.join(', ') : String(values.errors ?? '—') })
  if (code === 'handoff.not-found') return pt(t, 'handoffPkg.notFound', { packageId: values.packageId ?? '—' })
  return failure instanceof Error ? failure.message : String(failure ?? '')
}

const listOf = value => Array.isArray(value) ? value : []

function PackageList({ id, open, onToggle, name, items, renderItem }) {
  const { t } = usePanel()
  const has = listOf(items).length > 0
  return <div className="sa-handoff-pkg-list">
    <button type="button" className="sa-textlink" aria-expanded={open} aria-controls={id} onClick={onToggle}>
      {pt(t, open ? 'handoffPkg.close' : 'handoffPkg.open', { name })}
    </button>
    <div id={id} hidden={!open}>
      {has ? <ul className="sa-list">{listOf(items).map((item, index) => <li key={item?.id ?? item?.recordId ?? item?.ref ?? index}>
        {renderItem(item)}
      </li>)}</ul> : null}
    </div>
  </div>
}

/**
 * 只读交接包：加载、就绪、旧版空态、无法核对缺口、长摘要换行。
 * @param {{ packageRef?: any, legacy?: boolean }} props
 */
export function HandoffPackageView({ packageRef, legacy = false }) {
  const { t, call } = usePanel()
  const packageId = packageRef?.packageId ? String(packageRef.packageId) : ''
  const [state, setState] = useState({ status: packageId ? 'loading' : 'legacy', data: null, error: null })
  const [open, setOpen] = useState({})
  const seq = useRef(0)
  if (!seq.current) seq.current = ++HandoffPackageView.seq
  const baseId = `sa-hp-${HandoffPackageView.seq}-${seq.current}`
  const toggle = key => setOpen(current => ({ ...current, [key]: !current[key] }))
  useEffect(() => {
    if (!packageId) { setState({ status: legacy ? 'legacy' : 'none', data: null, error: null }); return }
    let cancelled = false
    setState({ status: 'loading', data: null, error: null })
    Promise.resolve(call('GET engine/handoff-package', { query: { id: packageId } }))
      .then(data => { if (!cancelled) setState({ status: 'ready', data, error: null }) })
      .catch(error => { if (!cancelled) setState({ status: 'error', data: null, error }) })
    return () => { cancelled = true }
  }, [packageId, legacy, call])

  if (!packageId) {
    if (!legacy) return null
    return <p className="sa-hint" role="status">{pt(t, 'handoffPkg.legacy')}</p>
  }
  if (state.status === 'loading') return <p className="sa-hint" role="status">{pt(t, 'handoffPkg.loading')}</p>
  if (state.status === 'error') return <p className="sa-error" role="alert">{handoffErrorText(t, state.error)}</p>
  const pkg = state.data?.package ?? {}
  const reservations = listOf(pkg.budget?.reservations)
  const sumTokens = states => reservations.filter(entry => states.includes(String(entry.state ?? '')))
    .reduce((total, entry) => total + (Number(entry.tokens) || 0), 0)
  const counts = pkg.budget?.counts ?? {}
  const pick = (key, states) => Number.isFinite(Number(counts[key])) && counts[key] !== null && counts[key] !== undefined
    ? Number(counts[key]) : sumTokens(states)
  const budget = {
    reserved: pick('reserved', ['reserved', 'pending', 'active']),
    unknown: pick('unknown', ['unknown']),
    consumed: pick('consumed', ['consumed', 'settled', 'released']),
  }
  const serverGaps = listOf(state.data?.gaps)
  const localGaps = listOf(pkg.evidenceRefs).filter(entry => entry?.verifiable === false)
    .map(entry => ({ kind: 'evidence', item: entry.ref, ref: entry.ref, reason: entry.reason ?? 'evidence.unverifiable' }))
  const gaps = [...serverGaps]
  for (const gap of localGaps) {
    if (!gaps.some(item => (item.ref ?? item.item) === (gap.ref ?? gap.item))) gaps.push(gap)
  }
  const findings = listOf(pkg.completedFindings)
  const decisions = listOf(pkg.decisions)
  const openItems = listOf(pkg.openItems)
  const tasks = listOf(pkg.context?.tasks)
  const evidenceRefs = listOf(pkg.evidenceRefs)
  const wrap = { overflowWrap: 'anywhere', wordBreak: 'break-word' }
  const mono = value => <code className="sa-mono" style={wrap}>{value ?? '—'}</code>
  const fieldRows = [
    [pt(t, 'handoffPkg.goal'), mono(pkg.goalId)],
    [pt(t, 'handoffPkg.role'), <> <code className="sa-mono">{pkg.roleId ?? '—'}</code> · v{pkg.roleVersion ?? '—'}</>],
    [pt(t, 'handoffPkg.from'), mono(pkg.fromInstanceId)],
    [pt(t, 'handoffPkg.to'), mono(pkg.toInstanceId)],
    [pt(t, 'handoffPkg.tickets'), mono(listOf(pkg.ticketIds).join(', ') || '—')],
    [pt(t, 'handoffPkg.runs'), mono(listOf(pkg.runIds).join(', ') || '—')],
    [pt(t, 'handoffPkg.plan'), <> <code className="sa-mono">{pkg.planId ?? '—'}</code> · r{pkg.planRevision ?? '—'}</>],
    [pt(t, 'handoffPkg.contract'), <> r{pkg.contractRevision ?? '—'} · <code className="sa-mono" style={wrap}>{pkg.specDigest ?? '—'}</code></>],
    [pt(t, 'handoffPkg.target'), mono([pkg.candidateCommit, pkg.candidateTree].filter(Boolean).join(' / ') || '—')],
    [pt(t, 'handoffPkg.snapshot'), mono(pkg.snapshotAt ?? '—')],
  ]
  const listLink = (key, name, items, renderItem) => items.length
    ? <PackageList id={`${baseId}-${key}`} open={Boolean(open[key])} onToggle={() => toggle(key)} name={name}
      items={items} renderItem={renderItem} />
    : null
  const section = (key, title, items, renderItem) => <div className="sa-handoff-pkg-section">
    <span className="sa-ck-evidence-title">{title}</span>
    {listLink(key, title, items, renderItem) ?? <p className="sa-hint">{pt(t, 'handoffPkg.none')}</p>}
  </div>
  return <section className="sa-handoff-card sa-handoff-pkg" aria-label={pt(t, 'handoffPkg.title')}>
    <h3 className="sa-ck-evidence-title">{pt(t, 'handoffPkg.title')}</h3>
    <p className="sa-hint" role="status">{pt(t, 'handoffPkg.version', {
      version: packageRef?.packageVersion ?? pkg.packageVersion ?? '—',
      digest: packageRef?.digest ?? pkg.digest ?? '—' })}</p>
    {gaps.length ? <div className="sa-handoff-pkg-gaps" role="status">
      <span className="sa-ck-evidence-title">{pt(t, 'handoffPkg.gapsTitle')}</span>
      <ul className="sa-list">{gaps.map((gap, index) => <li key={`${gap.kind ?? 'gap'}:${gap.ref ?? gap.item ?? index}`}
        className="sa-error" style={wrap}>{pt(t, 'handoffPkg.gap', { item: gap.item ?? gap.ref ?? '—' })}</li>)}</ul>
    </div> : null}
    <p className="sa-hint">{pt(t, 'handoffPkg.budget', budget)}</p>
    <button type="button" className="sa-textlink" aria-expanded={Boolean(open.technical)}
      aria-controls={`${baseId}-technical`} onClick={() => toggle('technical')}>
      {pt(t, 'handoffPkg.technical')}
    </button>
    <div id={`${baseId}-technical`} hidden={!open.technical}>
      <dl className="sa-kv kv">{fieldRows.map(([label, value], index) => <div key={index} className="kv-row">
        <dt>{label}</dt><dd>{value}</dd>
      </div>)}</dl>
      {reservations.length ? <ul className="sa-list">{reservations.map((entry, index) => <li key={entry.id ?? index}
        className="sa-hint sa-mono" style={wrap}>{entry.id} · {entry.kind} · {entry.state} · {entry.tokens}
        {entry.ticketId ? ` · ${entry.ticketId}` : ''}{entry.runId ? ` · ${entry.runId}` : ''}</li>)}</ul> : null}
    </div>
    {section('findings', pt(t, 'handoffPkg.findings'), findings, item => <span className="sa-hint" style={wrap}>
      <code className="sa-mono">{item.id}</code> · {item.state} · <code className="sa-mono">{item.digest}</code></span>)}
    {section('decisions', pt(t, 'handoffPkg.decisions'), decisions, item => <span className="sa-hint" style={wrap}>
      <code className="sa-mono">{item.id ?? item.recordId}</code> · {item.kind ?? ''} · <code className="sa-mono">{item.digest ?? '—'}</code></span>)}
    {section('openItems', pt(t, 'handoffPkg.openItems'), openItems, item => <span className="sa-hint" style={wrap}>
      <code className="sa-mono">{item.id}</code> · {item.title} · {item.status}{item.waitingReason ? ` · ${item.waitingReason}` : ''}</span>)}
    {tasks.length ? section('tasks', pt(t, 'handoffPkg.tasks'), tasks, item => <span className="sa-hint" style={wrap}>
      <code className="sa-mono">{item.id}</code> · {item.title} · {item.status}{item.waitingReason ? ` · ${item.waitingReason}` : ''}</span>) : null}
    {section('evidence', pt(t, 'handoffPkg.evidence'), evidenceRefs, item => <span className="sa-hint" style={wrap}>
      <code className="sa-mono">{item.ref}</code> · {item.source ?? '—'} · {pt(t, item.verifiable === false ? 'handoffPkg.unverifiable' : 'handoffPkg.verifiable')}</span>)}
    {reservations.length ? section('reservations', pt(t, 'handoffPkg.reservations'), reservations, item =>
      <span className="sa-hint sa-mono" style={wrap}>{item.id} · {item.kind} · {item.state} · {item.tokens}</span>) : null}
  </section>
}
HandoffPackageView.seq = 0
