/* 成员 (§13.4 / 产品设计 §2.3–2.5): 岗位库与 Agent 实例分开查看；会话单独查看。
   成员是岗位定义（版本化）与 Agent 实例的入口：实例拥有独立身份、任务、Run、交接与履历。 */

import { Button, SegmentedTabs } from "./controls.js"
import { usePanel } from "./api.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { LiveSessionsPage } from "./sessions.js"
import { InstancesView, RolesLibrary } from "./roles.js"
import { CollaborationsView } from "./coordination.js"
import { React, h, useState } from "./react.js"

Object.assign(PAGE_TEXT, {
  'members.sections': ['成员分页', 'Member sections'],
  'members.hint': ['岗位库与 Agent 实例分开查看；会话可单独查看。',
    'Role definitions and Agent instances are separate views; sessions have their own view.'],
  'members.count': ['{count} 名成员', '{count} members'],
})

const SUBS = ['instances', 'roles', 'collaborations', 'sessions']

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
      <SegmentedTabs items={SUBS.map(value => ({ value, label: pt(t, `members.tab.${value}`) }))} value={sub}
        onChange={switchSub}
        label={pt(t, 'members.sections')} />
    </div>
    {sub === 'instances' ? <InstancesView route={{ ...route, id: instanceId || route.id }} />
      : sub === 'roles' ? <RolesLibrary onOpenInstance={openInstance} />
        : sub === 'collaborations' ? <CollaborationsView route={route} />
          : <LiveSessionsPage route={route} />}
  </div>
}
