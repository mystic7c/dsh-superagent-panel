/* 成员 (§13.4): Bots and 会话 were two tabs; they are two views of the same roster. BotsCard owns its own data, the
   Sessions page keeps its route (a session id deep link still works). Switching views drops the id: a session id is not
   a bot.

   The top-level tab already names this page. BotsCard owns the roster request; this wrapper only switches views. */

import { SegmentedTabs } from "./controls.js"
import { usePanel } from "./api.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { BotsCard } from "./settings.js"
import { LiveSessionsPage } from "./sessions.js"
import { React, h } from "./react.js"

Object.assign(PAGE_TEXT, {
  'members.sections': ['成员分页', 'Member sections'],
  'members.hint': ['谁在干、在干什么、记忆在哪。会话是成员的活动记录，不单独占一个栏目。',
    'Who is working, on what, and where their memory lives. Sessions are a member’s activity log, not a tab of its own.'],
  'members.count': ['{count} 名成员', '{count} members'],
})

const SUBS = ['bots', 'sessions']

export function MembersPage({ route }) {
  const { t, navigate } = usePanel()
  const sub = SUBS.includes(route.member) ? route.member : 'bots'
  return <div className="sa-proto">
    <div className="sa-filters">
      <SegmentedTabs items={SUBS.map(value => ({ value, label: t(`tab.${value}`) }))} value={sub}
        onChange={value => navigate({ page: 'members', ...(value === 'bots' ? {} : { member: value }) })}
        label={pt(t, 'members.sections')} />
    </div>
    {sub === 'sessions' ? <LiveSessionsPage route={route} /> : <BotsCard />}
  </div>
}
