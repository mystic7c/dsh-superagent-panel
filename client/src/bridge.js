/* 跨后端执行桥视图：任务包摘要、工具缺失/降级确认、未知退出占位与显式核对、接手回执；复用现有 sa-handoff-card / sa-kv / sa-error 样式。 */
import { usePanel } from "./api.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { React, h, useEffect, useRef, useState } from "./react.js"

Object.assign(PAGE_TEXT, {
  'bridge.title': ['跨后端执行桥', 'Cross-backend bridge'],
  'bridge.loading': ['正在加载执行桥状态…', 'Loading bridge state…'],
  'bridge.retry': ['重试', 'Retry'],
  'bridge.empty': ['暂无任务包或尝试记录', 'No task packages or attempts yet'],
  'bridge.packages': ['任务包摘要', 'Task packages'],
  'bridge.attempts': ['执行尝试', 'Attempts'],
  'bridge.grants': ['降级授权', 'Downgrade grants'],
  'bridge.package.summary': ['目标 {goal} · 计划 {plan} rev {rev} · 任务 {task} v{taskVersion}',
    'Goal {goal} · plan {plan} rev {rev} · task {task} v{taskVersion}'],
  'bridge.package.instructions': ['有效执行说明：{text}', 'Effective instructions: {text}'],
  'bridge.package.permissions': ['权限：允许 {allow}；禁止 {deny}；写根 {roots}；网络 {network}',
    'Permissions: allow {allow}; deny {deny}; write roots {roots}; network {network}'],
  'bridge.package.tools': ['工具约束：{tools}（{enforcement}）', 'Tool constraints: {tools} ({enforcement})'],
  'bridge.package.budget': ['预算：限额 {limit} · 已用 {used} · 预留 {reserved} · 预留号 {reservation}',
    'Budget: limit {limit} · used {used} · reserved {reserved} · reservation {reservation}'],
  'bridge.package.evidence': ['证据引用：{refs}', 'Evidence refs: {refs}'],
  'bridge.package.sender': ['发送身份：{instance} · {backend} · run {run} · 角色 {role} v{roleVersion}',
    'Sender: {instance} · {backend} · run {run} · role {role} v{roleVersion}'],
  'bridge.attempt.state': ['{attemptId} · {state} · 请求 {requestKey} · run {runId}',
    '{attemptId} · {state} · request {requestKey} · run {runId}'],
  'bridge.grant.line': ['{packageId} rev {oldRevision} → {newRevision} · {tool} · {reason}',
    '{packageId} rev {oldRevision} → {newRevision} · {tool} · {reason}'],
  'bridge.reconcile.open': ['核对占用…', 'Reconcile hold…'],
  'bridge.reconcile.outcome': ['核对结果', 'Outcome'],
  'bridge.reconcile.released': ['确认未执行，释放占用', 'Confirmed not executed; release'],
  'bridge.reconcile.consumed': ['确认已消耗', 'Confirmed consumed'],
  'bridge.reconcile.reason': ['核对依据（必填）', 'Reconciliation reason (required)'],
  'bridge.reconcile.submit': ['提交显式核对', 'Submit reconciliation'],
  'bridge.reconcile.cancel': ['取消', 'Cancel'],
  'bridge.reconcile.done': ['已核对：尝试 {attemptId} 状态 {state}', 'Reconciled: attempt {attemptId} state {state}'],
  'bridge.downgrade.title': ['工具约束降级确认', 'Tool constraint downgrade confirmation'],
  'bridge.downgrade.hint': ['后端 {backend} 无法强制工具 {tools}：需明确确认后生成新计划修订，旧任务包随即失效。',
    'Backend {backend} cannot enforce tools {tools}; explicit confirmation creates a new plan revision and invalidates the old package.'],
  'bridge.downgrade.confirm': ['确认降级并生成新修订', 'Confirm downgrade and create new revision'],
  'bridge.downgrade.open': ['确认降级…', 'Confirm downgrade…'],
  'bridge.downgrade.done': ['已生成计划修订 {revision}', 'Plan revision {revision} created'],
  'bridge.handoff.title': ['接手核对', 'Handoff verification'],
  'bridge.handoff.accepted': ['接手通过：包 {packageId} · 权限子集与预算余额核对通过 · 计费键 {charge}',
    'Handoff accepted: package {packageId} · permissions subset and budget verified · charge key {charge}'],
  // Required stable rejection/refusal copy (zh/en pair), interpolating concrete field/tool/budget.
  'bridge.refused.cross-goal': ['拒绝跨目标/跨计划：字段 {field} 期望 {expected}，实际 {actual}',
    'Cross-goal/plan refused: field {field} expected {expected}, actual {actual}'],
  'bridge.refused.forged-origin': ['拒绝伪造来源：字段 {field} 期望 {expected}，实际 {actual}',
    'Forged origin refused: field {field} expected {expected}, actual {actual}'],
  'bridge.refused.stale-version': ['版本过期：字段 {field} 期望 {expected}，实际 {actual}',
    'Stale version: field {field} expected {expected}, actual {actual}'],
  'bridge.tool.missing': ['后端 {backend} 缺少必需工具 {tool}，已前置拒单',
    'Backend {backend} is missing required tool {tool}; dispatch refused'],
  'bridge.tool.downgrade-confirm': ['后端 {backend} 无法强制工具 {tools}（{detail}）：需显式确认降级并生成新计划修订',
    'Backend {backend} cannot enforce tools {tools} ({detail}); explicit downgrade confirmation and a new plan revision are required'],
  'bridge.exit.unknown-holding': ['尝试 {attemptId} 处于未知退出：等待核对、不自动重放，继续占用资源池',
    'Attempt {attemptId} exited unknown: awaiting reconciliation, no automatic replay, resources stay held'],
  'bridge.handoff.budget-insufficient': ['接手预算不足：限额 {limit} − 已用 {used} − 预留 {reserved} = 余额 {remaining}，需要 {requested}',
    'Insufficient handoff budget: limit {limit} − used {used} − reserved {reserved} = remaining {remaining}, requested {requested}'],
  'bridge.handoff.duplicate': ['交接包 {packageId} 到实例 {instanceId} 重复加载或计费键 {key} 冲突',
    'Handoff {packageId} to instance {instanceId} is duplicated or billing key {key} conflicts'],
  'bridge.unknown': ['未知执行桥状态', 'Unknown bridge state'],
})

export function bridgeErrorText(t, failure) {
  const details = failure?.details ?? {}
  const code = String(details.errorI18n?.code ?? details.code ?? '')
  const values = details.errorI18n?.values ?? details.values ?? {}
  if (code.startsWith('bridge.')) {
    const key = `bridge.${code.slice('bridge.'.length)}`
    const known = PAGE_TEXT[key] !== undefined
    return pt(t, known ? key : 'bridge.unknown', {
      field: values.field ?? '—', expected: values.expected ?? '—', actual: values.actual ?? '—',
      backend: values.backend ?? '—', tool: values.tool ?? (Array.isArray(values.tools) ? values.tools.join(', ') : values.tools) ?? '—',
      tools: Array.isArray(values.tools) ? values.tools.join(', ') : values.tools ?? '—', detail: values.detail ?? '—',
      limit: values.limit ?? '—', used: values.used ?? '—', reserved: values.reserved ?? '—',
      remaining: values.remaining ?? '—', requested: values.requested ?? '—',
      attemptId: values.attemptId ?? '—', packageId: values.packageId ?? '—',
      instanceId: values.instanceId ?? '—', key: values.key ?? '—',
    })
  }
  return failure instanceof Error ? failure.message : String(failure ?? '')
}

const listOf = value => Array.isArray(value) ? value : []
const wrap = { overflowWrap: 'anywhere', wordBreak: 'break-word' }

function attemptSummary(attempt) {
  return { attemptId: attempt.attemptId ?? '—', state: attempt.state ?? '—', requestKey: attempt.requestKey ?? '—', runId: attempt.runId ?? '—' }
}

/**
 * 只读/受控动作执行桥卡：任务包摘要、未知退出显式核对、工具降级确认与接手回执。
 * @param {{ goalId?: string, collabId?: string, packageInfo?: any, showHandoff?: boolean }} props
 */
export function BridgeView({ goalId = '', collabId = '', packageInfo = null, showHandoff = false }) {
  const { t, call } = usePanel()
  const [state, setState] = useState({ status: 'loading', data: null, error: null })
  const [reconcile, setReconcile] = useState(null)
  const [downgradeTarget, setDowngradeTarget] = useState(null)
  const [outcome, setOutcome] = useState('released')
  const [reason, setReason] = useState('')
  const [actionError, setActionError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const rootRef = useRef(null)
  const lastTrigger = useRef(null)
  const reload = () => Promise.resolve(call('GET engine/bridge', { query: goalId ? { goal: goalId } : {} }))
    .then(data => setState({ status: 'ready', data, error: null }))
    .catch(error => setState({ status: 'error', data: null, error }))
  useEffect(() => { let cancelled = false; reload()
    return () => { cancelled = true } }, [goalId, call])
  useEffect(() => {
    if (typeof document === 'undefined') return
    const root = rootRef.current
    if (!root) return
    if (reconcile || downgradeTarget) {
      const dialog = root.querySelector('[role="dialog"]')
      const control = dialog?.querySelector('select:not([disabled]), input:not([disabled]), button:not([disabled])')
      if (control?.focus) control.focus()
      return
    }
    if (actionError || state.status === 'error') {
      const button = root.querySelector('button:not([disabled])')
      if (button?.focus) button.focus()
    }
  }, [reconcile, downgradeTarget, actionError, state.status])
  const closeDialog = () => {
    if (busy) return
    setReconcile(null)
    setDowngradeTarget(null)
    setActionError('')
    const trigger = lastTrigger.current
    if (trigger && typeof trigger.focus === 'function') trigger.focus()
  }
  const dialogKeyDown = event => {
    if (event.key === 'Escape') { event.preventDefault(); closeDialog(); return }
    if (event.key !== 'Tab') return
    const dialog = event.currentTarget
    const controls = [...dialog.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    if (!controls.length) { event.preventDefault(); return }
    const first = controls[0]
    const last = controls[controls.length - 1]
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (event.shiftKey && (active === first || !dialog.contains(active))) { event.preventDefault(); last.focus() }
    else if (!event.shiftKey && (active === last || !dialog.contains(active))) { event.preventDefault(); first.focus() }
  }
  const attempts = listOf(state.data?.attempts)
  const packages = listOf(state.data?.packages)
  const grants = listOf(state.data?.grants)
  const activePackage = packages.find(item => packageInfo?.packageId && item.packageId === packageInfo.packageId) ?? null
  const submitReconcile = async () => {
    if (!reconcile || !reason.trim() || busy) return
    setBusy(true); setActionError(''); setNotice('')
    try {
      const result = await call('POST engine/bridge/reconcile', { body: {
        goalId, attemptId: reconcile.attemptId, expectedRevision: reconcile.revision,
        requestId: `ui-reconcile:${reconcile.attemptId}:${outcome}:${Date.now()}`,
        outcome, reason: reason.trim() } })
      setReconcile(null); setReason(''); setBusy(false)
      setNotice(pt(t, 'bridge.reconcile.done', { attemptId: reconcile.attemptId, state: result?.attempt?.state ?? outcome }))
      const trigger = lastTrigger.current
      if (trigger && typeof trigger.focus === 'function') trigger.focus()
      await reload()
    } catch (error) {
      setBusy(false); setActionError(bridgeErrorText(t, error))
    }
  }
  const submitDowngrade = async pkg => {
    if (!collabId || busy) return
    setBusy(true); setActionError(''); setNotice('')
    try {
      const result = await call('POST engine/collaboration/:id/action', { id: collabId,
        body: { action: 'bridge.tool-downgrade', payload: { taskPackage: pkg, confirmed: true,
          reason: `ui-confirmed-downgrade:${pkg.packageId}` } } })
      setBusy(false); setDowngradeTarget(null)
      setNotice(pt(t, 'bridge.downgrade.done', { revision: result?.revision ?? '—' }))
      const trigger = lastTrigger.current
      if (trigger && typeof trigger.focus === 'function') trigger.focus()
      await reload()
    } catch (error) { setBusy(false); setActionError(bridgeErrorText(t, error)) }
  }
  const packageCard = pkg => {
    const permissions = pkg.permissions ?? {}
    const constraints = pkg.toolConstraints ?? {}
    const budget = pkg.budget ?? {}
    const sender = pkg.sender ?? {}
    return <section key={pkg.packageId} className="sa-handoff-card" aria-label={pt(t, 'bridge.title')}>
      <p className="sa-hint" role="status" style={wrap}>{pt(t, 'bridge.package.summary', { goal: pkg.goalId ?? '—', plan: pkg.planId ?? '—',
        rev: pkg.planRevision ?? '—', task: pkg.taskId ?? '—', taskVersion: pkg.taskVersion ?? '—' })}</p>
      <p className="sa-hint" style={wrap}>{pt(t, 'bridge.package.instructions', { text: pkg.instructionsEffective ?? '—' })}</p>
      <p className="sa-hint" style={wrap}>{pt(t, 'bridge.package.permissions', {
        allow: listOf(permissions.allowTools).join(', ') || '—', deny: listOf(permissions.denyTools).join(', ') || '—',
        roots: listOf(permissions.writeRoots).join(', ') || '—', network: permissions.network && permissions.network !== 'none' ? 'yes' : 'no' })}</p>
      <p className="sa-hint" style={wrap}>{pt(t, 'bridge.package.tools', {
        tools: listOf(constraints.requiredTools).join(', ') || '—', enforcement: constraints.enforcement ?? '—' })}</p>
      <p className="sa-hint" style={wrap}>{pt(t, 'bridge.package.budget', {
        limit: budget.limitTokens ?? '—', used: budget.usedTokens ?? '—', reserved: budget.reservedTokens ?? '—',
        reservation: budget.reservationId ?? '—' })}</p>
      <p className="sa-hint sa-mono" style={wrap}>{pt(t, 'bridge.package.evidence', { refs: listOf(pkg.evidenceRefs).map(ref => ref?.ref ?? ref).join(', ') || '—' })}</p>
      <p className="sa-hint sa-mono" style={wrap}>{pt(t, 'bridge.package.sender', {
        instance: sender.instanceId ?? '—', backend: sender.backend ?? '—', run: sender.runId ?? '—',
        role: sender.roleId ?? '—', roleVersion: sender.roleVersion ?? '—' })}</p>
      {collabId && (constraints.enforcement !== 'enforced') ? <div>
        <p className="sa-hint" role="alert" style={wrap}>{pt(t, 'bridge.tool.downgrade-confirm', {
          backend: sender.backend ?? '—', tools: listOf(constraints.requiredTools).join(', ') || '—', detail: constraints.enforcement ?? '—' })}</p>
        <button type="button" className="sa-btn" disabled={busy}
          onClick={event => { lastTrigger.current = event.currentTarget; setDowngradeTarget(pkg); setActionError('') }}>
          {pt(t, 'bridge.downgrade.open')}
        </button>
      </div> : null}
    </section>
  }
  return <section className="sa-handoff-card" aria-label={pt(t, 'bridge.title')} ref={rootRef}>
    <h3 className="sa-ck-evidence-title">{pt(t, 'bridge.title')}</h3>
    {state.status === 'loading' ? <p className="sa-hint" role="status">{pt(t, 'bridge.loading')}</p> : null}
    {state.status === 'error' ? <>
      <p className="sa-error" role="alert" tabIndex={-1} style={wrap}>{bridgeErrorText(t, state.error)}</p>
      <button type="button" className="sa-textlink" onClick={() => reload()}>{pt(t, 'bridge.retry')}</button>
    </> : null}
    {actionError ? <p className="sa-error" role="alert" tabIndex={-1} style={wrap}>{actionError}</p> : null}
    {notice ? <p className="sa-hint" role="status" style={wrap}>{notice}</p> : null}
    {packageInfo && !activePackage ? packageCard(packageInfo) : null}
    {state.status === 'ready' ? <>
      {!packages.length && !attempts.length && !grants.length && !packageInfo
        ? <p className="sa-hint" role="status">{pt(t, 'bridge.empty')}</p> : null}
      {packages.map(packageCard)}
      {attempts.length ? <div>
        <span className="sa-ck-evidence-title">{pt(t, 'bridge.attempts')}</span>
        <ul className="sa-list">{attempts.map(attempt => <li key={attempt.attemptId} className="sa-hint sa-mono" style={wrap}>
          {pt(t, 'bridge.attempt.state', attemptSummary(attempt))}
          {attempt.state === 'unknown' ? <>
            {' · '}<span role="alert">{pt(t, 'bridge.exit.unknown-holding', { attemptId: attempt.attemptId })}</span>{' '}
            <button type="button" className="sa-textlink" onClick={event => {
              lastTrigger.current = event.currentTarget
              setReconcile(attempt); setDowngradeTarget(null); setOutcome('released'); setReason(''); setActionError('')
            }}>
              {pt(t, 'bridge.reconcile.open')}
            </button>
          </> : null}
        </li>)}</ul>
      </div> : null}
      {reconcile ? <div className="sa-handoff-pkg-gaps" role="dialog" aria-modal="true"
        aria-label={pt(t, 'bridge.reconcile.open')} onKeyDown={dialogKeyDown}>
        <label className="sa-hint">{pt(t, 'bridge.reconcile.outcome')}
          <select value={outcome} onChange={event => setOutcome(event.target.value)} disabled={busy}>
            <option value="released">{pt(t, 'bridge.reconcile.released')}</option>
            <option value="consumed">{pt(t, 'bridge.reconcile.consumed')}</option>
          </select>
        </label>
        <label className="sa-hint">{pt(t, 'bridge.reconcile.reason')}
          <input type="text" value={reason} onChange={event => setReason(event.target.value)} disabled={busy} style={wrap} />
        </label>
        <button type="button" className="sa-btn" disabled={busy || !reason.trim()} onClick={submitReconcile}>{pt(t, 'bridge.reconcile.submit')}</button>
        <button type="button" className="sa-textlink" disabled={busy} onClick={closeDialog}>{pt(t, 'bridge.reconcile.cancel')}</button>
      </div> : null}
      {downgradeTarget ? <div className="sa-handoff-pkg-gaps" role="dialog" aria-modal="true"
        aria-label={pt(t, 'bridge.downgrade.title')} onKeyDown={dialogKeyDown}>
        <p className="sa-hint" role="alert" style={wrap}>{pt(t, 'bridge.tool.downgrade-confirm', {
          backend: downgradeTarget.sender?.backend ?? '—',
          tools: listOf(downgradeTarget.toolConstraints?.requiredTools).join(', ') || '—',
          detail: downgradeTarget.toolConstraints?.enforcement ?? '—' })}</p>
        <button type="button" className="sa-btn" disabled={busy} onClick={() => submitDowngrade(downgradeTarget)}>
          {pt(t, 'bridge.downgrade.confirm')}
        </button>
        <button type="button" className="sa-textlink" disabled={busy} onClick={closeDialog}>{pt(t, 'bridge.reconcile.cancel')}</button>
      </div> : null}
      {grants.length ? <div>
        <span className="sa-ck-evidence-title">{pt(t, 'bridge.grants')}</span>
        <ul className="sa-list">{grants.map(grant => <li key={grant.key ?? grant.packageId} className="sa-hint sa-mono" style={wrap}>
          {pt(t, 'bridge.grant.line', grant)}</li>)}</ul>
      </div> : null}
      {showHandoff && listOf(state.data?.receipts).length ? <div>
        <span className="sa-ck-evidence-title">{pt(t, 'bridge.handoff.title')}</span>
        <ul className="sa-list">{listOf(state.data.receipts).map(receipt => <li key={`${receipt.packageId}:${receipt.instanceId}`}
          className="sa-hint sa-mono" role="status" style={wrap}>{pt(t, 'bridge.handoff.accepted', {
          packageId: receipt.packageId ?? '—', charge: receipt.chargeKey ?? receipt.reservationId ?? '—' })}</li>)}</ul>
      </div> : null}
    </> : null}
  </section>
}
