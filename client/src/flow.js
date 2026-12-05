/* 流水 (§13.4): the three record feeds — 来源/触发/评估 — share one tab with sub-tabs. The pages themselves are unchanged;
   each still receives the whole route, so a deep link (`{page:'flow', flow:'trigger', id:threadKey}`) opens the same detail
   it did when those were top-level tabs. Switching sub-tabs drops the id: a signal id is not a thread key. */

import { SegmentedTabs } from "./controls.js"
import { usePanel } from "./api.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { LiveSourcePage } from "./source.js"
import { LiveTriggerPage } from "./trigger.js"
import { LiveEvalPage } from "./eval.js"
import { React, h } from "./react.js"

Object.assign(PAGE_TEXT, {
  'flow.sections': ['流水分页', 'Flow sections'],
})

const SUBS = ['source', 'trigger', 'eval']
const PAGES = { source: LiveSourcePage, trigger: LiveTriggerPage, eval: LiveEvalPage }

export function FlowPage({ route }) {
  const { t, navigate } = usePanel()
  const sub = SUBS.includes(route.flow) ? route.flow : 'source'
  const Page = PAGES[sub]
  const change = value => navigate({ page: 'flow', ...(value === 'source' ? {} : { flow: value }) })
  return <>
    <div className="sa-filters">
      <SegmentedTabs items={SUBS.map(value => ({ value, label: t(`tab.${value}`) }))} value={sub}
        onChange={change} label={pt(t, 'flow.sections')} />
    </div>
    <Page route={route} />
  </>
}
