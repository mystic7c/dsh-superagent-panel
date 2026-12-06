/* 成员 (§13.4): Bots and 会话 were two tabs; they are two views of the same roster. BotsCard owns its own data, the
   Sessions page keeps its route (a session id deep link still works). Switching views drops the id: a session id is not
   a bot.

   §13.9 dual baseline: the prototype's page bar names the page, says what it answers, and counts the roster — one
   `GET engine/bots` the card already needs, fetched here so the number is on the title row like the prototype. */

import { SegmentedTabs } from "./controls.js"
import { usePanel, usePanelData } from "./api.js"
import { PageBar } from "./widgets.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { BotsCard } from "./settings.js"
import { LiveSessionsPage } from "./sessions.js"
import { React, h, useEffect, useState } from "./react.js"

Object.assign(PAGE_TEXT, {
  'members.sections': ['成员分页', 'Member sections'],
  'members.hint': ['谁在干、在干什么、记忆在哪。会话是成员的活动记录，不单独占一个栏目。',
    'Who is working, on what, and where their memory lives. Sessions are a member’s activity log, not a tab of its own.'],
  'members.count': ['{count} 名成员', '{count} members'],
})

const SUBS = ['bots', 'sessions']

export function MembersPage({ route }) {
  const { t, navigate } = usePanel()
  const { actions } = usePanelData()
  const sub = SUBS.includes(route.member) ? route.member : 'bots'
  const [count, setCount] = useState(0)
  useEffect(() => {
    let active = true
    Promise.resolve().then(() => actions.bots?.()).then(value => {
      if (active && Array.isArray(value?.bots)) setCount(value.bots.length)
    }).catch(() => {})
    return () => { active = false }
  }, [])
  return <div className="sa-proto">
    <PageBar title={t('tab.members')} hint={pt(t, 'members.hint')} note={pt(t, 'members.count', { count })} />
    <div className="sa-filters">
      <SegmentedTabs items={SUBS.map(value => ({ value, label: t(`tab.${value}`) }))} value={sub}
        onChange={value => navigate({ page: 'members', ...(value === 'bots' ? {} : { member: value }) })}
        label={pt(t, 'members.sections')} />
    </div>
    {sub === 'sessions' ? <LiveSessionsPage route={route} /> : <BotsCard />}
  </div>
}
