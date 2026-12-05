/* 成员 (§13.4): Bots and 会话 were two tabs; they are two views of the same roster. BotsCard owns its own data, the
   Sessions page keeps its route (a session id deep link still works). Switching views drops the id: a session id is not
   a bot. */

import { SegmentedTabs } from "./controls.js"
import { usePanel } from "./api.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { BotsCard } from "./settings.js"
import { LiveSessionsPage } from "./sessions.js"
import { React, h } from "./react.js"

Object.assign(PAGE_TEXT, {
  'members.sections': ['成员分页', 'Member sections'],
})

const SUBS = ['bots', 'sessions']

export function MembersPage({ route }) {
  const { t, navigate } = usePanel()
  const sub = SUBS.includes(route.member) ? route.member : 'bots'
  return <>
    <div className="sa-filters">
      <SegmentedTabs items={SUBS.map(value => ({ value, label: t(`tab.${value}`) }))} value={sub}
        onChange={value => navigate({ page: 'members', ...(value === 'bots' ? {} : { member: value }) })}
        label={pt(t, 'members.sections')} />
    </div>
    {sub === 'sessions' ? <LiveSessionsPage route={route} /> : <BotsCard />}
  </>
}
