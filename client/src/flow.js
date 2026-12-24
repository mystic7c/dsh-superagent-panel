/* 流水 (§13.4): the three record feeds — 来源/触发/评估 — share one tab with sub-tabs. The pages themselves are unchanged;
   each still receives the whole route, so a deep link (`{page:'flow', flow:'trigger', id:threadKey}`) opens the same detail
   it did when those were top-level tabs. Switching sub-tabs drops the id: a signal id is not a thread key.

   §13.9 dual baseline: the prototype's page bar (name + one sentence + a count note) and per-tab counts come from the
   status poll the panel already makes — no extra request for a number the shell already holds. */

import { usePanel, usePanelData } from "./api.js"
import { Button, IconButton, Tag } from "./controls.js"
import { Icon } from "./util.js"
import { useLiveResource } from "./live-model.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { LiveSourcePage } from "./source.js"
import { LiveTriggerPage } from "./trigger.js"
import { LiveEvalPage } from "./eval.js"
import { React, h, useEffect, useRef, useState } from "./react.js"

Object.assign(PAGE_TEXT, {
  'flow.sections': ['流水分页', 'Flow sections'],
  'flow.hint': ['进入目标的事实都在这里：群消息、触发方式、每轮评估。只读；要动手回到目标页。',
    'Facts that entered a goal live here: group messages, triggers, per-round evaluation. Read-only.'],
  'flow.today': ['今天 {count} 条', '{count} today'],
  // The 事实 tab is a merged reading view, not a ledger of its own: counting messages is the only number that is true
  // there (a sum of three ledgers counted the same message three times).
  'flow.todayMessages': ['今天收到 {count} 条消息', '{count} messages received today'],
  'flow.factsTab': ['事实', 'Facts'],
  'ck.fact.title': ['事实', 'Facts'],
  'ck.fact.signal': ['群消息', 'Group message'],
  'ck.fact.thread': ['线程', 'Thread'],
  'ck.fact.decision': ['评估', 'Evaluation'],
  'ck.fact.empty': ['还没有进入目标的事实。', 'Nothing has entered a goal yet.'],
  'ck.fact.error': ['流水记录读取失败，请稍后重试。', 'Could not load recent flow records.'],
  'ck.fact.colTime': ['时间', 'Time'],
  'ck.fact.colEvent': ['事件', 'Event'],
  'ck.fact.colGoal': ['关联目标', 'Goal'],
  'ck.fact.colState': ['状态', 'State'],
  'ck.fact.kind': ['类型', 'Kind'],
  'ck.fact.detail': ['说明', 'Detail'],
  'ck.fact.openGoal': ['打开目标', 'Open goal'],
  'ck.fact.openLedger': ['打开台账', 'Open the ledger'],
  'ck.fact.triggers': ['{count} 次触发', '{count} triggers'],
  'ck.fact.yesterday': ['昨天 {time}', 'Yesterday {time}'],
  'ck.fact.state.pending': ['待确认', 'Pending'],
  'ck.fact.state.processed': ['已并入', 'Merged'],
  'ck.fact.state.ignored': ['已忽略', 'Ignored'],
  'ck.fact.state.failed': ['处理失败', 'Failed'],
  'ck.fact.state.recorded': ['已记录', 'Recorded'],
  'ck.fact.state.accepted': ['已开启', 'Accepted'],
  'ck.fact.state.blocked': ['阻塞提醒', 'Blocked'],
})

// §13.9: the prototype's flow page is one chronological fact table. Ours keeps the three ledgers behind it — the table
// is the reading view, the tabs are where a fact is worked on — so `facts` is the first tab and `source` the fallback
// for an old deep link.
const SUBS = ['facts', 'source', 'trigger', 'eval']
const PAGES = { source: LiveSourcePage, trigger: LiveTriggerPage, eval: LiveEvalPage }

/** Which ledger a fact belongs to, and the word the prototype's 状态 column uses for it. */
const FACT_KIND = { signal: 'ck.fact.signal', thread: 'ck.fact.thread', decision: 'ck.fact.decision' }
const FACT_LEDGER = { signal: 'source', thread: 'trigger', decision: 'eval' }

/** Rows carry display text, not raw records: an object leaking into a cell prints as `[object Object]`. */
function textOf(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number') return String(value)
  }
  return null
}

/** One row per record, newest first; tolerant of a host whose rows carry different field names. */
function factsOf(t, signals, threads, decisions) {
  const rows = []
  const finish = list => list.map(row => ({ ...row, stateLabel: factStateOf(t, row) }))
  for (const item of Array.isArray(signals?.items) ? signals.items : []) {
    rows.push({ kind: 'signal', id: item?.id, at: item?.receivedAt ?? item?.occurredAt,
      title: textOf(item?.candidate?.text, item?.textPreview, item?.payload?.text, item?.id),
      detail: [textOf(item?.source), textOf(item?.reason), textOf(item?.skipReason)].filter(Boolean).join(' · '),
      goal: item?.goalId ?? item?.goal, state: item?.status })
  }
  for (const item of Array.isArray(threads?.items) ? threads.items : []) {
    rows.push({ kind: 'thread', id: item?.key, at: item?.lastAt ?? item?.createdAt, title: item?.title ?? item?.key,
      detail: [textOf(item?.source), item?.triggerCount ? pt(t, 'ck.fact.triggers', { count: item.triggerCount }) : null].filter(Boolean).join(' · '),
      goal: item?.goalId ?? item?.goal, state: item?.state })
  }
  for (const item of Array.isArray(decisions?.items) ? decisions.items : []) {
    rows.push({ kind: 'decision', id: item?.id, at: item?.at, title: item?.preview ?? item?.threadTitle ?? item?.id,
      detail: [textOf(item?.kind), textOf(item?.reason)].filter(Boolean).join(' · '),
      goal: item?.goalId ?? item?.goal, state: textOf(item?.kind) })
  }
  return finish(rows.filter(row => row.at && row.title).sort((left, right) => String(right.at).localeCompare(String(left.at))))
}

/** The prototype's 状态 column is about what happened, not which ledger the row came from. */
function factStateOf(t, row) {
  if (row.kind === 'signal') {
    if (row.state === 'pending') return pt(t, 'ck.fact.state.pending')
    if (row.state === 'processed') return pt(t, 'ck.fact.state.processed')
    if (row.state === 'ignored') return pt(t, 'ck.fact.state.ignored')
    if (row.state === 'failed') return pt(t, 'ck.fact.state.failed')
    return pt(t, 'ck.fact.state.recorded')
  }
  if (row.kind === 'thread') return pt(t, 'ck.fact.state.recorded')
  const kind = String(row.state ?? '')
  if (kind === 'accept' || kind === 'accepted') return pt(t, 'ck.fact.state.accepted')
  if (kind === 'block' || kind === 'blocked') return pt(t, 'ck.fact.state.blocked')
  return pt(t, 'ck.fact.state.recorded')
}

/** HH:MM today, MM/DD HH:MM before that — the prototype's 时间 column format. */
function factTime(t, value) {
  const at = Date.parse(value ?? '')
  if (!Number.isFinite(at)) return '—'
  const date = new Date(at)
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  const now = new Date()
  if (date.toDateString() === now.toDateString()) return time
  const yesterday = new Date(now.getTime() - 86_400_000)
  if (date.toDateString() === yesterday.toDateString()) return pt(t, 'ck.fact.yesterday', { time })
  return `${date.getMonth() + 1}/${date.getDate()} ${time}`
}

/** One fact, opened the way the prototype opens its flow rows: chips, a title, the key/value rows, and the way out. */
function FactDrawer({ row, onClose, onOpenKind }) {
  const { t, navigate } = usePanel()
  const panelRef = useRef(null)
  useEffect(() => {
    if (!row) return undefined
    const previous = typeof document === 'undefined' ? null : /** @type {HTMLElement | null} */ (document.activeElement)
    panelRef.current?.focus?.()
    const onKey = event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose?.() }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (previous && previous !== document.body && previous.isConnected) previous.focus?.()
    }
  }, [row, onClose])
  if (!row) return null
  const rows = [
    [pt(t, 'ck.fact.colTime'), factTime(t, row.at)],
    [pt(t, 'ck.fact.kind'), pt(t, FACT_KIND[row.kind])],
    ...(row.goal ? [[pt(t, 'ck.fact.colGoal'), row.goal]] : []),
    ...(row.detail ? [[pt(t, 'ck.fact.detail'), row.detail]] : []),
  ]
  return <div className="sa-ck-drawer" role="presentation">
    <div className="sa-ck-drawer-mask" aria-hidden="true" onClick={onClose} />
    <div ref={panelRef} tabIndex={-1} className="sa-ck-drawer-panel sa-flow-drawer" role="dialog" aria-modal="true" aria-label={pt(t, 'ck.fact.title')}>
      <div className="sa-ck-drawer-head drawer-head">
        <span className="drawer-title">{row.id ? <span className="sa-mono">{row.id}</span> : pt(t, 'ck.fact.title')}</span>
        <IconButton className="icon-btn" icon={<Icon name="close" size={16} />} label={pt(t, 'ck.ticket.close')} onClick={onClose} />
      </div>
      <div className="sa-ck-drawer-body drawer-body">
        <div className="detail-chips">
          <span className={`state ${row.kind === 'decision' ? 'success' : row.kind === 'thread' ? 'info' : 'muted'}`}><i />{pt(t, FACT_KIND[row.kind])}</span>
          {row.goal ? <Tag tone="outline"><span className="sa-mono">{row.goal}</span></Tag> : null}
        </div>
        <h2 className="detail-title">{String(row.title)}</h2>
        <div className="kv">
          {rows.map(([key, value]) => <div key={key} className="kv-row"><span>{key}</span><b>{value}</b></div>)}
        </div>
        <div className="drawer-actions">
          {row.goal
            ? <button type="button" className="btn btn-outline btn-sm" onClick={() => { onClose(); navigate({ page: 'cockpit', goal: row.goal }) }}>{pt(t, 'ck.fact.openGoal')}</button>
            : null}
          <button type="button" className="btn btn-outline btn-sm" onClick={() => { onClose(); onOpenKind(row.kind) }}>{pt(t, 'ck.fact.openLedger')}</button>
        </div>
      </div>
    </div>
  </div>
}

/** The prototype's fact table: 时间 / 事件 / 关联目标 / 状态, one row per fact, read-only. */
function FlowFacts({ onOpen }) {
  const { t } = usePanel()
  const [picked, setPicked] = useState(undefined)
  // Eight rows from each ledger is enough to answer "what happened lately" without paging three lists on a page a
  // person uses to glance; the tabs hold the full history.
  const signals = useLiveResource('engine/signals', { limit: 8 }, 30000)
  const threads = useLiveResource('engine/threads', { limit: 8 }, 30000)
  const decisions = useLiveResource('engine/decisions', { limit: 8 }, 30000)
  const loading = !signals.data && !threads.data && !decisions.data && (signals.loading || threads.loading || decisions.loading)
  const allFailed = !signals.data && !threads.data && !decisions.data && Boolean(signals.error && threads.error && decisions.error)
  if (loading) return <div className="sa-flow-facts table flow-table"><div className="table-empty">{t('loading')}</div></div>
  if (allFailed) return <div className="sa-flow-facts table flow-table" role="alert">
    <div className="table-empty">
      <span>{pt(t, 'ck.fact.error')}</span>{' '}
      <Button size="sm" variant="ghost" onClick={() => { void signals.reload(); void threads.reload(); void decisions.reload() }}>{t('retry')}</Button>
    </div>
  </div>
  if (!signals.data && !threads.data && !decisions.data) return null
  const rows = factsOf(t, signals.data, threads.data, decisions.data).slice(0, 12)
  const tones = { signal: 'muted', thread: 'info', decision: 'success' }
  return <div className="sa-flow-facts table flow-table" role="table" aria-label={pt(t, 'ck.fact.title')}>
    <div className="table-head" role="row">
      <span>{pt(t, 'ck.fact.colTime')}</span>
      <span>{pt(t, 'ck.fact.colEvent')}</span>
      <span>{pt(t, 'ck.fact.colGoal')}</span>
      <span>{pt(t, 'ck.fact.colState')}</span>
    </div>
    {rows.length ? rows.map(row => <button key={`${row.kind}-${row.id}`} type="button" className="table-row" role="row"
      aria-haspopup="dialog" onClick={() => setPicked(row)}>
      <span className="t-time">{factTime(t, row.at)}</span>
      <span className="t-main">
        <span className="t-title">{String(row.title)}</span>
        {row.detail ? <span className="t-detail">{row.detail}</span> : null}
      </span>
      <span className="t-goal">{row.goal
        ? <span className="sa-flow-fact-goal chip mono outline">{row.goal}</span>
        : <span className="t-detail">—</span>}</span>
      <span className="t-status"><span className={`state ${tones[row.kind] ?? 'muted'}`}><i />{row.stateLabel ?? pt(t, FACT_KIND[row.kind])}</span></span>
    </button>) : <div className="table-empty">{pt(t, 'ck.fact.empty')}</div>}
    <FactDrawer row={picked} onClose={() => setPicked(undefined)} onOpenKind={onOpen} />
  </div>
}

/** The status poll's own numbers: signals arrived in 24h, trigger records, evaluation decisions. */
function countsOf(data) {
  return {
    source: Number(data?.flow24h?.received ?? 0),
    trigger: Number(data?.counts?.triggers ?? 0),
    eval: Number(data?.counts?.decisions ?? 0),
    facts: Number(data?.flow24h?.received ?? 0),
  }
}

export function FlowPage({ route }) {
  const { t, navigate } = usePanel()
  const { data } = usePanelData()
  const sub = SUBS.includes(route.flow) ? route.flow : 'facts'
  const Page = PAGES[sub]
  const counts = countsOf(data)
  const change = value => navigate({ page: 'flow', ...(value === 'facts' ? {} : { flow: value }) })
  const openKind = kind => change(FACT_LEDGER[kind] ?? 'facts')
  return <div className="page sa-proto">
    <div className="sa-filters page-tabs" role="tablist" aria-label={pt(t, 'flow.sections')}>
      {SUBS.map(value => <button key={value} type="button" role="tab" aria-selected={value === sub}
        className={value === sub ? 'is-active' : undefined} onClick={() => change(value)}>
        {value === 'facts' ? pt(t, 'flow.factsTab') : t(`tab.${value}`)}
        <span className="tab-count">{counts[value]}</span>
      </button>)}
    </div>
    {sub === 'facts' ? <FlowFacts onOpen={openKind} /> : <Page route={route} />}
  </div>
}
