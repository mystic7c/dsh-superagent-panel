/* 成员 (§13.4 / 产品设计 §2.3–2.5): 岗位库与 Agent 实例分开查看；旧 Bot 与会话作为迁移来源保留。
   成员是岗位定义（版本化）与 Agent 实例的入口：实例拥有独立身份、任务、Run、交接与履历。 */

import { Button, SegmentedTabs } from "./controls.js"
import { usePanel } from "./api.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { BotsCard } from "./settings.js"
import { LiveSessionsPage } from "./sessions.js"
import { InstancesView, RolesLibrary } from "./roles.js"
import { CollaborationsView } from "./coordination.js"
import { React, h, useState } from "./react.js"

Object.assign(PAGE_TEXT, {
  'members.sections': ['成员分页', 'Member sections'],
  'members.hint': ['岗位库与 Agent 实例分开查看；旧 Bot 和会话作为迁移来源保留。',
    'Role definitions and Agent instances are separate views; legacy Bots and sessions stay as migration sources.'],
  'members.count': ['{count} 名成员', '{count} members'],
})

const SUBS = ['instances', 'roles', 'collaborations', 'bots', 'sessions']

export function MembersPage({ route }) {
  const { t, navigate } = usePanel()
  const sub = SUBS.includes(route.member) ? route.member : 'instances'
  const [instanceId, setInstanceId] = useState(route.id ?? '')
  const switchSub = value => {
    setInstanceId('')
    navigate(value === 'instances' ? { page: 'members' } : { page: 'members', member: value })
  }
  const openInstance = id => {
    setInstanceId(id)
    navigate({ page: 'members', member: 'instances', id })
  }
  return <div className="sa-proto sa-members">
    <div className="sa-filters sa-members-bar">
      <SegmentedTabs items={SUBS.filter(value => value !== 'bots').map(value => ({ value, label: pt(t, `members.tab.${value}`) }))} value={sub}
        onChange={switchSub}
        label={pt(t, 'members.sections')} />
      <Button size="sm" variant={sub === 'bots' ? 'outline' : 'ghost'} className="sa-members-legacy-btn"
        aria-pressed={sub === 'bots' ? 'true' : 'false'}
        onClick={() => switchSub('bots')}>{pt(t, 'members.tab.bots')}</Button>
    </div>
    {sub === 'instances' ? <InstancesView route={{ ...route, id: instanceId || route.id }} />
      : sub === 'roles' ? <RolesLibrary onOpenInstance={openInstance} />
        : sub === 'collaborations' ? <CollaborationsView route={route} />
          : sub === 'sessions' ? <LiveSessionsPage route={route} /> : <BotsCard />}
  </div>
}
