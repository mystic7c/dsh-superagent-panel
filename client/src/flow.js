/* 流水 (§13.4): the three record feeds — 来源/触发/评估 — share one tab with sub-tabs. The pages themselves are unchanged;
   each still receives the whole route, so a deep link (`{page:'flow', flow:'trigger', id:threadKey}`) opens the same detail
   it did when those were top-level tabs. Switching sub-tabs drops the id: a signal id is not a thread key.

   §13.9 dual baseline: the prototype's page bar (name + one sentence + a count note) and per-tab counts come from the
   status poll the panel already makes — no extra request for a number the shell already holds. */

import { SegmentedTabs, Tag } from "./controls.js"
import { usePanel, usePanelData } from "./api.js"
import { When, PageBar } from "./widgets.js"
import { useLiveResource } from "./live-model.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { LiveSourcePage } from "./source.js"
import { LiveTriggerPage } from "./trigger.js"
import { LiveEvalPage } from "./eval.js"
import { React, h, useState } from "./react.js"

Object.assign(PAGE_TEXT, {
  'flow.sections': ['流水分页', 'Flow sections'],
  'flow.hint': ['进入目标的事实都在这里：群消息、触发方式、每轮评估。只读；要动手回到目标页。',
    'Facts that entered a goal live here: group messages, triggers, per-round evaluation. Read-only.'],
  'flow.today': ['今天 {count} 条', '{count} today'],
  'flow.factsTab': ['事实', 'Facts'],
  'ck.fact.title': ['事实', 'Facts'],
  'ck.fact.signal': ['群消息', 'Group message'],
  'ck.fact.thread': ['线程', 'Thread'],
  'ck.fact.decision': ['评估', 'Evaluation'],
  'ck.fact.empty': ['还没有进入目标的事实。', 'Nothing has entered a goal yet.'],
})

// §13.9: the prototype's flow page is one chronological fact table. Ours keeps the three ledgers behind it — the table
// is the reading view, the tabs are where a fact is worked on — so `facts` is the first tab and `source` the fallback
// for an old deep link.
const SUBS = ['facts', 'source', 'trigger', 'eval']
const PAGES = { source: LiveSourcePage, trigger: LiveTriggerPage, eval: LiveEvalPage }

/** Which ledger a fact belongs to, and the word the prototype's 状态 column uses for it. */
const FACT_KIND = { signal: 'ck.fact.signal', thread: 'ck.fact.thread', decision: 'ck.fact.decision' }

/** One row per record, newest first; tolerant of a host whose rows carry different field names. */
function factsOf(signals, threads, decisions) {
  const rows = []
  for (const item of Array.isArray(signals?.items) ? signals.items : []) {
    rows.push({ kind: 'signal', id: item?.id, at: item?.receivedAt ?? item?.occurredAt,
      title: item?.candidate?.text ?? item?.textPreview ?? item?.payload?.text ?? item?.id,
      detail: [item?.source, item?.reason, item?.skipReason].filter(Boolean).join(' · '),
      goal: item?.goalId ?? item?.goal, state: item?.status })
  }
  for (const item of Array.isArray(threads?.items) ? threads.items : []) {
    rows.push({ kind: 'thread', id: item?.key, at: item?.lastAt ?? item?.createdAt, title: item?.title ?? item?.key,
      detail: [item?.source, item?.triggerCount ? `${item.triggerCount} 次触发` : null].filter(Boolean).join(' · '),
      goal: item?.goalId ?? item?.goal, state: item?.state })
  }
  for (const item of Array.isArray(decisions?.items) ? decisions.items : []) {
    rows.push({ kind: 'decision', id: item?.id, at: item?.at, title: item?.preview ?? item?.threadTitle ?? item?.id,
      detail: [item?.kind, item?.reason].filter(Boolean).join(' · '), goal: item?.goalId ?? item?.goal, state: item?.kind })
  }
  return rows.filter(row => row.at && row.title).sort((left, right) => String(right.at).localeCompare(String(left.at)))
}

/** The prototype's fact table: 时间 / 事件 / 关联目标 / 状态, one row per fact, read-only. */
function FlowFacts({ onOpen }) {
  const { t } = usePanel()
  // Eight rows from each ledger is enough to answer "what happened lately" without paging three lists on a page a
  // person uses to glance; the tabs hold the full history.
  const signals = useLiveResource('engine/signals', { limit: 8 }, 30000)
  const threads = useLiveResource('engine/threads', { limit: 8 }, 30000)
  const decisions = useLiveResource('engine/decisions', { limit: 8 }, 30000)
  if (!signals.data && !threads.data && !decisions.data) return null
  const rows = factsOf(signals.data, threads.data, decisions.data).slice(0, 12)
  return <section className="sa-flow-facts" aria-label={pt(t, 'ck.fact.title')}>
    <div className="sa-flow-facts-head">
      <span>{pt(t, 'ck.fact.title')}</span>
      <span className="sa-count">{rows.length}</span>
    </div>
    {rows.length ? <ul className="sa-flow-facts-list">
      {rows.map(row => <li key={`${row.kind}-${row.id}`}>
        <button type="button" className="sa-flow-fact" onClick={() => onOpen(row.kind)}>
          <span className="sa-flow-fact-time"><When at={row.at} /></span>
          <span className="sa-flow-fact-main">
            <span className="sa-flow-fact-title">{String(row.title)}</span>
            {row.detail ? <span className="sa-flow-fact-detail">{row.detail}</span> : null}
          </span>
          <span className="sa-flow-fact-goal"><Tag tone="outline">{row.goal ?? '—'}</Tag></span>
          <span className="sa-flow-fact-state">
            <Tag tone="quiet">{pt(t, FACT_KIND[row.kind])}</Tag>
            {row.state ? <span className="sa-hint">{String(row.state)}</span> : null}
          </span>
        </button>
      </li>)}
    </ul> : <p className="sa-hint">{pt(t, 'ck.fact.empty')}</p>}
  </section>
}

/** The status poll's own numbers: signals arrived in 24h, trigger records, evaluation decisions. */
function countsOf(data) {
  return {
    source: Number(data?.flow24h?.received ?? 0),
    trigger: Number(data?.counts?.triggers ?? 0),
    eval: Number(data?.counts?.decisions ?? 0),
  }
}

export function FlowPage({ route }) {
  const { t, navigate } = usePanel()
  const { data } = usePanelData()
  const sub = SUBS.includes(route.flow) ? route.flow : 'facts'
  const Page = PAGES[sub]
  const counts = countsOf(data)
  const change = value => navigate({ page: 'flow', ...(value === 'facts' ? {} : { flow: value }) })
  const openKind = kind => change(kind)
  return <>
    <PageBar title={t('tab.flow')} hint={pt(t, 'flow.hint')}
      note={pt(t, 'flow.today', { count: counts[sub] ?? counts.source })} />
    <div className="sa-filters">
      <SegmentedTabs items={SUBS.map(value => ({ value, label: value === 'facts'
        ? pt(t, 'flow.factsTab') : `${t(`tab.${value}`)} ${counts[value]}` }))} value={sub}
        onChange={change} label={pt(t, 'flow.sections')} />
    </div>
    {sub === 'facts' ? <FlowFacts onOpen={openKind} /> : <Page route={route} />}
  </>
}
