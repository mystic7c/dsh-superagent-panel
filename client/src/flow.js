/* 流水 (§13.4): the three record feeds — 来源/触发/评估 — share one tab with sub-tabs. The pages themselves are unchanged;
   each still receives the whole route, so a deep link (`{page:'flow', flow:'trigger', id:threadKey}`) opens the same detail
   it did when those were top-level tabs. Switching sub-tabs drops the id: a signal id is not a thread key.

   §13.9 dual baseline: the prototype's page bar (name + one sentence + a count note) and per-tab counts come from the
   status poll the panel already makes — no extra request for a number the shell already holds. */

import { SegmentedTabs } from "./controls.js"
import { usePanel, usePanelData } from "./api.js"
import { PageBar } from "./widgets.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { LiveSourcePage } from "./source.js"
import { LiveTriggerPage } from "./trigger.js"
import { LiveEvalPage } from "./eval.js"
import { React, h } from "./react.js"

Object.assign(PAGE_TEXT, {
  'flow.sections': ['流水分页', 'Flow sections'],
  'flow.hint': ['进入目标的事实都在这里：群消息、触发方式、每轮评估。只读；要动手回到目标页。',
    'Facts that entered a goal live here: group messages, triggers, per-round evaluation. Read-only.'],
  'flow.today': ['今天 {count} 条', '{count} today'],
})

const SUBS = ['source', 'trigger', 'eval']
const PAGES = { source: LiveSourcePage, trigger: LiveTriggerPage, eval: LiveEvalPage }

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
  const sub = SUBS.includes(route.flow) ? route.flow : 'source'
  const Page = PAGES[sub]
  const counts = countsOf(data)
  const change = value => navigate({ page: 'flow', ...(value === 'source' ? {} : { flow: value }) })
  return <>
    <PageBar title={t('tab.flow')} hint={pt(t, 'flow.hint')} note={pt(t, 'flow.today', { count: counts[sub] })} />
    <div className="sa-filters">
      <SegmentedTabs items={SUBS.map(value => ({ value, label: `${t(`tab.${value}`)} ${counts[value]}` }))} value={sub}
        onChange={change} label={pt(t, 'flow.sections')} />
    </div>
    <Page route={route} />
  </>
}
