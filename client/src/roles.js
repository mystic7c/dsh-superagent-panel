/* 成员页的「岗位定义（版本化）」与「Agent 实例」视图（产品设计 §2.3–2.5）。
   岗位库展示来源、版本、草案与停用/移除影响；实例展示固定岗位版本、作用域、任务、Run、有效执行说明、交接与履历。 */

import { Button, CopyButton, Input, Modal, SegmentedTabs, Select, Tag } from "./controls.js"
import { ConfirmButton, EmptyState, ErrorState, KeyValues, Section, Skeleton, When } from "./widgets.js"
import { usePanel } from "./api.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { useLiveResource } from "./live-model.js"
import { HandoffPackageView, handoffErrorText } from "./handoff-package.js"
import { React, h, useCallback, useEffect, useMemo, useState } from "./react.js"

Object.assign(PAGE_TEXT, {
  'members.tab.instances': ['实例', 'Instances'],
  'members.tab.roles': ['岗位库', 'Role library'],
  'members.tab.bots': ['旧版兼容', 'Legacy settings'],
  'members.tab.sessions': ['会话', 'Sessions'],
  'members.instances.exitDefaultReason': ['人工退出', 'Manually exited'],
  'members.roles.title': ['岗位库', 'Role library'],
  'members.roles.hint': ['岗位定义按稳定身份独立版本化；内置岗位只读，可「以此创建岗位」另存。停用拦截新实例/新任务，移除保留历史。', 'Role definitions are versioned per stable identity. Built-ins are read-only; use Copy as role to save an editable definition. Disabling blocks new instances/tasks; removing keeps history.'],
  'members.roles.count': ['正式启用 {active}/{max} · 草案 {draft} · 停用 {disabled} · 已移除 {removed}', 'Active {active}/{max} · drafts {draft} · disabled {disabled} · removed {removed}'],
  'members.roles.new': ['新建岗位', 'New role'],
  'members.roles.importLegacy': ['导入旧 Bot 为历史岗位', 'Import legacy bots as roles'],
  'members.roles.imported': ['已导入 {imported} 个岗位、{drafts} 个草案；跳过 {skipped} 个', 'Imported {imported} roles and {drafts} drafts; skipped {skipped}'],
  'members.roles.importNone': ['没有可导入的旧 Bot 定义', 'No legacy bot definitions to import'],
  'members.roles.empty': ['还没有自定义岗位', 'No custom roles yet'],
  'members.roles.emptyHint': ['可以新建岗位，或从内置岗位「以此创建岗位」开始。', 'Create a role, or start with Copy as role from a built-in.'],
  'members.roles.source.builtin': ['内置', 'Built-in'],
  'members.roles.source.user': ['用户创建', 'User'],
  'members.roles.source.coordination': ['协同提出', 'Collaboration'],
  'members.roles.source.legacy-bot': ['旧 Bot 映射', 'Legacy bot'],
  'members.roles.status.draft': ['草案', 'Draft'],
  'members.roles.status.active': ['启用', 'Active'],
  'members.roles.status.disabled': ['停用', 'Disabled'],
  'members.roles.status.removed': ['已移除', 'Removed'],
  'members.roles.version': ['v{version}', 'v{version}'],
  'members.roles.versions': ['版本历史', 'Version history'],
  'members.roles.current': ['当前', 'current'],
  'members.roles.viewVersion': ['查看 v{version}', 'View v{version}'],
  'members.roles.viewingVersion': ['正在查看历史版本 v{version}（只读）', 'Viewing historical version v{version} (read-only)'],
  'members.roles.versionDiff': ['与当前版本 v{version} 的差异', 'Differences from current v{version}'],
  'members.roles.draftTitle': ['未发布草案', 'Unpublished draft'],
  'members.roles.draftBase': ['基于 v{base}', 'Based on v{base}'],
  'members.roles.draftStale': ['基于旧版本 v{base}，当前 v{current}：发布前请核对差异', 'Based on old v{base}, current is v{current}; review the diff before publishing'],
  'members.roles.draftPublish': ['发布草案', 'Publish draft'],
  'members.roles.edit': ['编辑 / 新版本', 'Edit / new version'],
  'members.roles.copy': ['以此创建岗位', 'Copy as role'],
  'members.roles.disable': ['停用岗位', 'Disable role'],
  'members.roles.enable': ['恢复启用', 'Enable role'],
  'members.roles.remove': ['移除岗位', 'Remove role'],
  'members.roles.usage': ['使用与实例', 'Usage and instances'],
  'members.roles.usageLine': ['{instances} 个实例（在用 {active}） · 在飞任务 {tasks}', '{instances} instances ({active} active) · {tasks} in-flight tasks'],
  'members.roles.usageListLine': ['{instances} 个实例 · 在飞任务 {tasks}', '{instances} instances · {tasks} in-flight tasks'],
  'members.roles.noInstances': ['还没有实例使用这个岗位', 'No instances use this role yet'],
  'members.roles.fields': ['岗位内容', 'Role content'],
  'members.roles.field.name': ['名称', 'Name'],
  'members.roles.field.summary': ['一句话描述', 'Summary'],
  'members.roles.field.workType': ['工作类型', 'Work type'],
  'members.roles.field.responsibilities': ['职责', 'Responsibilities'],
  'members.roles.field.scenarios': ['适用场景（每行一条）', 'Scenarios (one per line)'],
  'members.roles.field.skills': ['技能要求（每行一条）', 'Skills (one per line)'],
  'members.roles.field.norms': ['工作规范', 'Work norms'],
  'members.roles.field.prompt': ['提示词', 'Prompt'],
  'members.roles.field.delivery': ['交付要求', 'Delivery requirements'],
  'members.roles.field.dataScope': ['数据范围', 'Data scope'],
  'members.roles.field.backend': ['推荐后端', 'Preferred backend'],
  'members.roles.field.model': ['推荐模型', 'Preferred model'],
  'members.roles.work.coordination': ['协调', 'Coordination'],
  'members.roles.work.investigation': ['调查', 'Investigation'],
  'members.roles.work.review': ['审阅', 'Review'],
  'members.roles.work.development': ['开发', 'Development'],
  'members.roles.work.other': ['其他', 'Other'],
  'members.roles.inherit': ['继承宿主默认', 'Inherit host default'],
  'members.roles.modelProvider': ['Provider', 'Provider'],
  'members.roles.modelModel': ['模型', 'Model'],
  'members.roles.reasoning': ['推理强度', 'Reasoning effort'],
  'members.roles.form.create': ['新建岗位', 'New role'],
  'members.roles.form.edit': ['编辑岗位 / 发布新版本', 'Edit role / publish new version'],
  'members.roles.form.copy': ['以此创建岗位', 'Copy as role'],
  'members.roles.form.base': ['基于当前 v{version} 编辑', 'Editing from current v{version}'],
  'members.roles.form.note': ['版本说明（可选）', 'Version note (optional)'],
  'members.roles.form.saveDraft': ['保存草案', 'Save draft'],
  'members.roles.form.preview': ['预览变更与影响', 'Preview change and impact'],
  'members.roles.form.publish': ['发布新版本', 'Publish new version'],
  'members.roles.form.publishDraft': ['发布 v1', 'Publish v1'],
  'members.roles.form.createPublish': ['保存并启用', 'Save and activate'],
  'members.roles.form.created': ['岗位已创建', 'Role created'],
  'members.roles.form.draftSaved': ['岗位草案已保存', 'Draft saved'],
  'members.roles.form.published': ['岗位新版本已发布', 'New role version published'],
  'members.roles.form.unchanged': ['内容与当前版本相同，没有生成新版本', 'Content is identical to the current version; no new version was created'],
  'members.roles.form.conflict': ['岗位已有更新版本（v{current}）：已保留你的草稿并加载最新版本，请核对差异后重新发布', 'A newer version exists (v{current}); your draft is kept and the latest version loaded. Review the diff and publish again.'],
  'members.roles.form.nameRequired': ['请填写岗位名称', 'Enter a role name'],
  'members.roles.preview.title': ['变更预览', 'Change preview'],
  'members.roles.preview.none': ['与基准版本没有差异', 'No differences from the base version'],
  'members.roles.preview.diff': ['字段差异', 'Field differences'],
  'members.roles.preview.impact': ['受影响实例与在飞任务', 'Affected instances and in-flight tasks'],
  'members.roles.preview.similar': ['相似岗位（仅供参考，不自动合并）', 'Similar roles (reference only; never merged automatically)'],
  'members.roles.preview.before': ['旧', 'Before'],
  'members.roles.preview.after': ['新', 'After'],
  'members.roles.impact.title': ['确认{action}岗位？', 'Confirm role {action}?'],
  'members.roles.impact.disable': ['停用', 'disable'],
  'members.roles.impact.remove': ['移除', 'removal'],
  'members.roles.impact.summary': ['在用实例 {active} 个 · 在飞任务 {tasks} 个 · 等待任务 {waiting} 个', 'Active instances {active} · in-flight tasks {tasks} · waiting tasks {waiting}'],
  'members.roles.impact.instances': ['受影响实例', 'Affected instances'],
  'members.roles.impact.tasks': ['受影响的在飞 / 等待任务', 'Affected in-flight / waiting tasks'],
  'members.roles.impact.alternatives': ['可替代的启用岗位', 'Alternative active roles'],
  'members.roles.impact.freeze': ['冻结说明：新版本与停用不会静默升级旧实例或历史任务，旧实例继续冻结原版本；迁移需要显式「提出替换」。', 'Freeze note: new versions and disabling never silently upgrade old instances or historical tasks; migration requires an explicit replacement.'],
  'members.roles.provenance': ['生成来源与消耗', 'Generation source and usage'],
  'members.roles.provenance.line': ['来源 {source} · 协调实例 {instance} · Run {run} · 计费 {billing}', 'Source {source} · coordinator instance {instance} · Run {run} · billing {billing}'],
  'members.roles.provenance.usage': ['消耗 {usage}', 'Usage {usage}'],
  'members.roles.provenance.usageUnknown': ['未知（未上报）', 'unknown (not reported)'],
  'members.roles.provenance.usageReported': ['{total} tokens', '{total} tokens'],
  'members.roles.impact.defaults': ['受影响配置默认值：无（岗位未被设为默认配置）', 'Affected configuration defaults: none (no default role configured)'],
  'members.roles.impact.confirm': ['确认{action}', 'Confirm {action}'],
  'members.roles.actions.done': ['操作完成', 'Done'],
  'members.instances.title': ['Agent 实例', 'Agent instances'],
  'members.instances.hint': ['每个实例固定一个岗位版本、归属一个目标；同岗位可创建多个独立实例，各自拥有任务、Run、交接与履历。', 'Each instance pins one role version and belongs to one goal. Multiple independent instances can share a role, each with its own tasks, Runs, handoffs and history.'],
  'members.instances.count': ['共 {total} 个实例 · 在岗待命 {idle} · 运行中 {running} · 等待 {waiting} · 已计划 {planned} · 已退出 {exited} · 待改派 {reassign}', 'Total {total} · idle {idle} · running {running} · waiting {waiting} · planned {planned} · exited {exited} · needs reassignment {reassign}'],
  'members.instances.new': ['新建实例', 'New instance'],
  'members.instances.filterGoal': ['按目标筛选', 'Filter by goal'],
  'members.instances.filterRole': ['按岗位筛选', 'Filter by role'],
  'members.instances.filterStatus': ['按状态筛选', 'Filter by status'],
  'members.instances.allGoals': ['全部目标', 'All goals'],
  'members.instances.allRoles': ['全部岗位', 'All roles'],
  'members.instances.allStatuses': ['全部状态', 'All statuses'],
  'members.instances.empty': ['还没有 Agent 实例', 'No Agent instances yet'],
  'members.instances.emptyHint': ['从启用岗位创建实例，指定目标与版本；实例会冻结当时的岗位说明。', 'Create an instance from an active role, choosing its goal and version; the instance freezes that role brief.'],
  'members.instances.status.planned': ['已计划', 'Planned'],
  'members.instances.status.idle': ['在岗待命', 'Idle'],
  'members.instances.status.running': ['正在处理', 'Running'],
  'members.instances.status.waiting': ['等待材料', 'Waiting'],
  'members.instances.status.handoff': ['交接', 'Handoff'],
  'members.instances.status.exited': ['已退出', 'Exited'],
  'members.instances.status.needs-reassignment': ['待改派', 'Needs reassignment'],
  'members.instances.roleStatus': ['岗位状态：{status}', 'Role status: {status}'],
  'members.instances.goal': ['目标', 'Goal'],
  'members.instances.noGoal': ['未指定目标', 'No goal'],
  'members.instances.activate': ['激活待命', 'Activate to idle'],
  'members.instances.addTask': ['添加任务', 'Add task'],
  'members.instances.replace': ['提出替换', 'Propose replacement'],
  'members.instances.exit': ['退出实例', 'Exit instance'],
  'members.instances.exitConfirm': ['确认退出实例', 'Confirm exit'],
  'members.instances.exitMessage': ['退出后实例保留任务、Run 与身份时间线，不能再派新任务。仍有未收尾任务或运行时会拒绝退出。', 'Exiting keeps tasks, Runs and identity timeline, and blocks new tasks. Open tasks or Runs will refuse exit.'],
  'members.instances.effective': ['查看有效执行说明', 'View effective brief'],
  'members.instances.tasks': ['任务', 'Tasks'],
  'members.instances.noTasks': ['还没有任务', 'No tasks yet'],
  'members.instances.task.title': ['任务标题', 'Task title'],
  'members.instances.task.ticket': ['关联工单（可选）', 'Linked Ticket (optional)'],
  'members.instances.task.status': ['状态', 'Status'],
  'members.instances.task.waiting': ['等待原因', 'Waiting reason'],
  'members.instances.task.runs': ['关联 Run：{count}', 'Linked Runs: {count}'],
  'members.instances.task.ticketState': ['工单状态：{status}', 'Ticket status: {status}'],
  'members.instances.runs': ['Run 历史', 'Run history'],
  'members.instances.noRuns': ['还没有 Run 记录（关联工单后自动读取实际 Run）', 'No Runs yet (actual Runs appear when a Ticket is linked)'],
  'members.instances.timeline': ['身份时间线', 'Identity timeline'],
  'members.instances.handoff': ['交接卡', 'Handoff card'],
  'members.instances.handoffFrom': ['从 {id} 接手', 'Taken over from {id}'],
  'members.instances.handoffReason': ['交接原因：{reason}', 'Handoff reason: {reason}'],
  'members.instances.handoffLatest': ['最近结果：{title}（{status}）', 'Latest result: {title} ({status})'],
  'members.instances.handoffUnresolved': ['未决任务 {count} 个', '{count} unresolved tasks'],
  'members.instances.handoffEvidence': ['证据引用：{refs}', 'Evidence refs: {refs}'],
  'members.instances.handoffOut': ['已交接给 {id}', 'Handed off to {id}'],
  'members.instances.handoffOldStatus': ['旧成员退出状态：{status}', 'Previous member exit state: {status}'],
  'members.instances.handoffInputVersion': ['输入版本：v{version}', 'Input version: v{version}'],
  'members.instances.handoffBudget': ['剩余预算：{budget}', 'Remaining budget: {budget}'],
  'members.instances.handoffPackage': ['交接包 v{version} · 摘要 {digest}', 'Handoff package v{version} · digest {digest}'],
  'members.instances.handoffLegacy': ['此交接来自旧版交接卡，没有可核验的交接包', 'Legacy handoff card; no verifiable package'],
  'members.instances.form.title': ['新建 Agent 实例', 'New Agent instance'],
  'members.instances.form.role': ['岗位（仅启用岗位）', 'Role (active only)'],
  'members.instances.form.version': ['岗位版本', 'Role version'],
  'members.instances.form.goal': ['归属目标', 'Goal'],
  'members.instances.form.name': ['实例名称', 'Instance name'],
  'members.instances.form.backend': ['实际后端', 'Actual backend'],
  'members.instances.form.collab': ['协同 ID（可选）', 'Collaboration ID (optional)'],
  'members.instances.form.roleEmpty': ['没有启用岗位：先到岗位库创建或启用岗位', 'No active role: create or enable one in the role library first'],
  'members.instances.form.goalEmpty': ['还没有目标：先在驾驶舱新建目标', 'No goals yet: create a goal in the cockpit first'],
  'members.instances.form.create': ['创建实例', 'Create instance'],
  'members.instances.form.created': ['实例已创建：{id}', 'Instance created: {id}'],
  'members.instances.replace.title': ['提出替换 / 继任实例', 'Propose replacement / successor'],
  'members.instances.replace.version': ['继任采用的岗位版本', 'Role version for successor'],
  'members.instances.replace.role': ['继任岗位（启用岗位）', 'Successor role (active only)'],
  'members.instances.replace.name': ['继任实例名称（可选）', 'Successor name (optional)'],
  'members.instances.replace.reason': ['交接原因', 'Handoff reason'],
  'members.instances.replace.submit': ['创建继任实例并交接', 'Create successor and hand off'],
  'members.instances.replace.busy': ['原实例仍有在飞任务或运行：先核对并收尾后再替换', 'The original instance still has active tasks or Runs; finish them before replacing'],
  'members.instances.replace.done': ['已创建继任实例 {id} 并生成交接卡', 'Created successor {id} with a handoff card'],
  'members.instances.brief.title': ['有效执行说明（创建时冻结）', 'Effective brief (frozen at creation)'],
  'members.instances.brief.role': ['岗位与版本', 'Role and version'],
  'members.instances.brief.scope': ['作用域', 'Scope'],
  'members.instances.brief.backend': ['实际后端/模型', 'Actual backend / model'],
  'members.instances.brief.permissions': ['许可边界', 'Permission boundary'],
  'members.instances.brief.source': ['来源与冻结时间', 'Source and frozen at'],
  'members.instances.brief.instance': ['实例身份', 'Instance identity'],
  'members.instances.roleUnavailable': ['岗位不可用：{reason}', 'Role unavailable: {reason}'],
})

const SOURCE_KEY = { builtin: 'members.roles.source.builtin', user: 'members.roles.source.user',
  coordination: 'members.roles.source.coordination', 'legacy-bot': 'members.roles.source.legacy-bot' }
const ROLE_STATUS_KEY = { draft: 'members.roles.status.draft', active: 'members.roles.status.active',
  disabled: 'members.roles.status.disabled', removed: 'members.roles.status.removed' }
const WORK_TYPE_KEY = { coordination: 'members.roles.work.coordination', investigation: 'members.roles.work.investigation',
  review: 'members.roles.work.review', development: 'members.roles.work.development', other: 'members.roles.work.other' }
const INSTANCE_STATUS_KEY = { planned: 'members.instances.status.planned', idle: 'members.instances.status.idle',
  running: 'members.instances.status.running', waiting: 'members.instances.status.waiting',
  handoff: 'members.instances.status.handoff', exited: 'members.instances.status.exited',
  'needs-reassignment': 'members.instances.status.needs-reassignment' }
const TASK_STATUSES = ['ready', 'waiting', 'active', 'succeeded', 'failed', 'stopped', 'obsolete']
const TASK_STATUS_KEY = {
  ready: ['待处理', 'Ready'], waiting: ['等待中', 'Waiting'], active: ['进行中', 'Active'],
  succeeded: ['已完成', 'Succeeded'], failed: ['失败', 'Failed'], stopped: ['已停止', 'Stopped'],
  obsolete: ['已作废', 'Obsolete'],
}
const ROLE_FIELDS = [
  ['responsibilities', 'members.roles.field.responsibilities'],
  ['scenarios', 'members.roles.field.scenarios'],
  ['skills', 'members.roles.field.skills'],
  ['norms', 'members.roles.field.norms'],
  ['prompt', 'members.roles.field.prompt'],
  ['delivery', 'members.roles.field.delivery'],
  ['dataScope', 'members.roles.field.dataScope'],
]
const FIELD_LABEL_KEY = {
  name: 'members.roles.field.name', summary: 'members.roles.field.summary', workType: 'members.roles.field.workType',
  responsibilities: 'members.roles.field.responsibilities', scenarios: 'members.roles.field.scenarios',
  skills: 'members.roles.field.skills', norms: 'members.roles.field.norms', prompt: 'members.roles.field.prompt',
  delivery: 'members.roles.field.delivery', dataScope: 'members.roles.field.dataScope',
  backend: 'members.roles.field.backend', model: 'members.roles.field.model',
}
const STATUS_TONE = { active: 'success', disabled: 'warning', removed: 'quiet', draft: 'info',
  planned: 'outline', idle: 'info', running: 'success', waiting: 'warning', handoff: 'warning',
  exited: 'quiet', 'needs-reassignment': 'danger' }

const blankContent = () => ({
  name: '', summary: '', workType: 'other', responsibilities: '', scenarios: [], skills: [], norms: '',
  prompt: '', delivery: '', dataScope: '', backend: '', model: {},
})

const contentForForm = content => ({
  ...blankContent(),
  ...(content ?? {}),
  scenarios: Array.isArray(content?.scenarios) ? [...content.scenarios] : [],
  skills: Array.isArray(content?.skills) ? [...content.skills] : [],
  model: content?.model && typeof content.model === 'object' ? { ...content.model } : {},
})

const formPayload = content => ({
  ...content,
  scenarios: Array.isArray(content.scenarios) ? content.scenarios : [],
  skills: Array.isArray(content.skills) ? content.skills : [],
  ...(content.model && Object.values(content.model).some(value => String(value ?? '').trim()) ? { model: content.model } : {}),
})

const listText = value => Array.isArray(value) ? value.join('\n') : String(value ?? '')
const linesOf = value => String(value ?? '').split(/\r?\n/u).map(line => line.trim()).filter(Boolean)

function valueText(t, value) {
  if (Array.isArray(value)) return value.map(item => String(item)).join(' · ') || '—'
  if (value && typeof value === 'object') {
    return [value.provider, value.model, value.reasoningEffort].filter(Boolean).join(' · ') || '—'
  }
  return String(value ?? '') || '—'
}

function roleContentList(t, content) {
  if (!content) return []
  return ROLE_FIELDS.map(([field, key]) => [pt(t, key), valueText(t, content[field])])
}

function RoleVersionContent({ t, content }) {
  return <div className="sa-settings-stack">
    <KeyValues rows={[
      [pt(t, 'members.roles.field.workType'), pt(t, WORK_TYPE_KEY[content?.workType] ?? 'members.roles.work.other')],
      [pt(t, 'members.roles.field.summary'), content?.summary || '—'],
      ...roleContentList(t, content),
      [pt(t, 'members.roles.field.backend'), content?.backend || pt(t, 'members.roles.inherit')],
      [pt(t, 'members.roles.field.model'), valueText(t, content?.model)],
    ]} />
  </div>
}

function diffRows(t, diff) {
  return (diff ?? []).map(item => ({
    field: pt(t, FIELD_LABEL_KEY[item.field] ?? item.field),
    before: valueText(t, item.before),
    after: valueText(t, item.after),
  }))
}

function contentChanges(before, after) {
  const fields = ['name', 'summary', 'workType', ...ROLE_FIELDS.map(([field]) => field), 'backend', 'model']
  return fields.filter(field => JSON.stringify(before?.[field] ?? null) !== JSON.stringify(after?.[field] ?? null))
    .map(field => ({ field, before: before?.[field] ?? null, after: after?.[field] ?? null }))
}

function formatInstanceBrief(t, instance) {
  const brief = instance?.effectiveBrief ?? {}
  return [
    [pt(t, 'members.instances.brief.instance'), `${instance?.id ?? '—'} · ${instance?.name ?? '—'}`],
    [pt(t, 'members.instances.brief.role'), `${brief.roleName ?? '—'} · v${brief.roleVersion ?? instance?.roleVersion ?? '—'}`],
    [pt(t, 'members.instances.brief.scope'), Object.values(instance?.scope ?? {}).filter(Boolean).join(' · ') || '—'],
    [pt(t, 'members.instances.brief.backend'), `${instance?.backend ?? '—'}${instance?.model?.model || instance?.model?.provider
      ? ` · ${[instance?.model?.provider, instance?.model?.model].filter(Boolean).join(' / ')}` : ''}`],
    [pt(t, 'members.roles.field.responsibilities'), brief.responsibilities || '—'],
    [pt(t, 'members.roles.field.skills'), valueText(t, brief.skills)],
    [pt(t, 'members.roles.field.delivery'), brief.delivery || '—'],
    [pt(t, 'members.roles.field.dataScope'), brief.dataScope || '—'],
    [pt(t, 'members.roles.field.prompt'), brief.prompt || '—'],
    [pt(t, 'members.instances.brief.permissions'), brief.permissions?.note || '—'],
    [pt(t, 'members.instances.brief.source'), `${brief.source?.kind ?? 'role-version'} · ${brief.source?.roleId ?? '—'}@v${brief.source?.roleVersion ?? '—'} · ${brief.frozenAt ?? '—'}`],
  ]
}

function RoleEditorModal({ t, open, mode, role, form, setForm, onClose, onPreview, preview, onSaveDraft, onPublish, busy, error }) {
  const content = form?.content ?? blankContent()
  const editField = (field, value) => setForm(current => current
    ? { ...current, content: { ...current.content, [field]: value } } : current)
  const title = mode === 'edit' ? pt(t, 'members.roles.form.edit')
    : mode === 'copy' ? pt(t, 'members.roles.form.copy') : pt(t, 'members.roles.form.create')
  const publishLabel = mode === 'edit'
    ? (role?.status === 'draft' ? pt(t, 'members.roles.form.publishDraft') : pt(t, 'members.roles.form.publish'))
    : pt(t, 'members.roles.form.createPublish')
  const canPublish = String(content.name ?? '').trim() !== ''
  return <Modal open={open} onClose={onClose} title={title} className="sa-role-editor-modal"
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
      <Button variant="outline" disabled={busy || !canPublish} onClick={() => { void onSaveDraft() }}>{pt(t, 'members.roles.form.saveDraft')}</Button>
      {mode === 'edit' ? <Button variant="outline" disabled={busy || !canPublish} onClick={() => { void onPreview() }}>{pt(t, 'members.roles.form.preview')}</Button> : null}
      <Button variant="primary" disabled={busy || !canPublish} onClick={() => { void onPublish() }}>{publishLabel}</Button>
    </>}>
    <div className="sa-settings-stack">
      {mode === 'edit' && role ? <p className="sa-hint">{pt(t, 'members.roles.form.base', { version: form?.baseVersion ?? role.currentVersion })}</p> : null}
      <div className="sa-field-grid">
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.roles.field.name')}</span>
          <Input value={content.name} maxLength={60} onChange={event => editField('name', event.target.value)} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.roles.field.workType')}</span>
          <Select value={content.workType || 'other'} onChange={value => editField('workType', value)}
            options={Object.entries(WORK_TYPE_KEY).map(([value, key]) => ({ value, label: pt(t, key) }))} /></label>
        <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.roles.field.summary')}</span>
          <Input value={content.summary} maxLength={240} onChange={event => editField('summary', event.target.value)} /></label>
        <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.roles.field.responsibilities')}</span>
          <textarea className="sa-textarea" rows={4} value={content.responsibilities}
            onChange={event => editField('responsibilities', event.target.value)} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.roles.field.scenarios')}</span>
          <textarea className="sa-textarea" rows={4} value={listText(content.scenarios)}
            onChange={event => editField('scenarios', linesOf(event.target.value))} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.roles.field.skills')}</span>
          <textarea className="sa-textarea" rows={4} value={listText(content.skills)}
            onChange={event => editField('skills', linesOf(event.target.value))} /></label>
        <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.roles.field.norms')}</span>
          <textarea className="sa-textarea" rows={3} value={content.norms}
            onChange={event => editField('norms', event.target.value)} /></label>
        <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.roles.field.prompt')}</span>
          <textarea className="sa-textarea" rows={4} value={content.prompt}
            onChange={event => editField('prompt', event.target.value)} /></label>
        <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.roles.field.delivery')}</span>
          <textarea className="sa-textarea" rows={2} value={content.delivery}
            onChange={event => editField('delivery', event.target.value)} /></label>
        <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.roles.field.dataScope')}</span>
          <textarea className="sa-textarea" rows={2} value={content.dataScope}
            onChange={event => editField('dataScope', event.target.value)} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.roles.field.backend')}</span>
          <Select value={content.backend || ''} onChange={value => editField('backend', value)}
            options={[{ value: '', label: pt(t, 'members.roles.inherit') }, ...['dsh', 'claude', 'codex'].map(value => ({ value, label: value }))]} /></label>
        <div className="sa-field">
          <span className="sa-field-head">{pt(t, 'members.roles.field.model')}</span>
          <div className="sa-field-grid">
            <Input placeholder={pt(t, 'members.roles.modelProvider')} value={content.model?.provider ?? ''}
              onChange={event => editField('model', { ...(content.model ?? {}), provider: event.target.value })} />
            <Input placeholder={pt(t, 'members.roles.modelModel')} value={content.model?.model ?? ''}
              onChange={event => editField('model', { ...(content.model ?? {}), model: event.target.value })} />
          </div>
        </div>
        {mode !== 'create' || role ? <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.roles.form.note')}</span>
          <Input value={form?.note ?? ''} maxLength={1000} onChange={event => setForm(current => current
            ? { ...current, note: event.target.value } : current)} /></label> : null}
      </div>
      {preview ? <div className="sa-role-preview">
        <span className="sa-ck-evidence-title">{pt(t, 'members.roles.preview.title')}</span>
        {preview.diff?.length
          ? <div className="sa-role-diff">
            <div className="sa-role-diff-row sa-role-diff-head">
              <span>{pt(t, 'members.roles.preview.diff')}</span>
              <span>{pt(t, 'members.roles.preview.before')}</span><span>{pt(t, 'members.roles.preview.after')}</span>
            </div>
            {diffRows(t, preview.diff).map(row => <div key={row.field} className="sa-role-diff-row">
              <b>{row.field}</b><span>{row.before}</span><span>{row.after}</span>
            </div>)}
          </div>
          : <p className="sa-hint">{pt(t, 'members.roles.preview.none')}</p>}
        <p className="sa-hint">{pt(t, 'members.roles.preview.impact')} · {pt(t, 'members.roles.impact.summary', {
          active: preview.impact?.counts?.activeInstances ?? 0, tasks: preview.impact?.counts?.inFlightTasks ?? 0,
          waiting: preview.impact?.counts?.waitingTasks ?? 0 })}</p>
        {preview.freeze ? <p className="sa-hint" role="status">{pt(t, 'members.roles.impact.freeze')}</p> : null}
        {Array.isArray(preview.impact?.tasks) && preview.impact.tasks.length ? <div>
          <span className="sa-field-head">{pt(t, 'members.roles.impact.tasks')}</span>
          <ul className="sa-list">{preview.impact.tasks.map(task => <li key={task.id} className="sa-hint">
            <span className="sa-mono">{task.id}</span> · {task.title} · {ts(t, TASK_STATUS_KEY[task.status] ?? [task.status, task.status])}
            {task.waitingReason ? ` · ${task.waitingReason}` : ''}{task.instanceName ? ` · ${task.instanceName}` : ''}</li>)}</ul>
        </div> : null}
        {Array.isArray(preview.similarRoles) && preview.similarRoles.length
          ? <p className="sa-hint">{pt(t, 'members.roles.preview.similar')}：{preview.similarRoles.map(item =>
            `${item.name}（${item.reason || item.workType}）`).join('；')}</p> : null}
      </div> : null}
      {error ? <p className="sa-error" role="alert">{error}</p> : null}
    </div>
  </Modal>
}

export function RolesLibrary({ onOpenInstance }) {
  const { t, call, notify } = usePanel()
  const resource = useLiveResource('engine/roles', {}, 30000)
  const data = resource.data
  const roles = Array.isArray(data?.roles) ? data.roles : []
  const [selectedId, setSelectedId] = useState('')
  const [viewVersion, setViewVersion] = useState(undefined)
  const [form, setForm] = useState(undefined)
  const [preview, setPreview] = useState(undefined)
  const [formError, setFormError] = useState('')
  const [busy, setBusy] = useState(false)
  const [impact, setImpact] = useState(undefined)
  const [impactError, setImpactError] = useState('')
  const [filter, setFilter] = useState('all')
  const selected = roles.find(role => role.id === selectedId) ?? roles[0]
  useEffect(() => {
    if (!selected) return
    if (selected.id !== selectedId) setSelectedId(selected.id)
    setViewVersion(undefined)
  }, [selected?.id])
  const visible = useMemo(() => roles.filter(role => filter === 'all' ? true
    : filter === 'builtin' ? role.source === 'builtin'
      : filter === 'user' ? role.source !== 'builtin' && role.status !== 'removed'
        : role.status === filter), [roles, filter])
  const reload = async () => { try { await resource.reload() } catch { /* polling covers */ } }
  const errText = error => error instanceof Error ? error.message : String(error ?? '')
  const openCreate = () => { setForm({ mode: 'create', content: blankContent(), note: '' }); setPreview(undefined); setFormError('') }
  const openCopy = role => {
    const content = contentForForm(role.current?.content)
    content.name = `${content.name} 副本`
    setForm({ mode: 'copy', copiedFrom: role.id, content, note: '' })
    setPreview(undefined); setFormError('')
  }
  const openEdit = role => {
    const baseVersion = role.draft?.baseVersion ?? role.currentVersion
    const content = contentForForm(role.draft?.content ?? role.current?.content)
    setForm({ mode: 'edit', roleId: role.id, status: role.status, baseVersion,
      expectedVersion: role.currentVersion, content, note: role.draft?.note ?? '' })
    setPreview(undefined); setFormError('')
  }
  const previewChange = async () => {
    if (!form || form.mode !== 'edit') return
    setBusy(true); setFormError('')
    try {
      const result = await call('POST engine/role/:id/preview', { id: form.roleId,
        body: { content: formPayload(form.content), baseVersion: form.baseVersion } })
      setPreview(result)
    } catch (error) { setFormError(errText(error)) }
    finally { setBusy(false) }
  }
  const saveDraft = async () => {
    if (!form) return
    if (!String(form.content.name ?? '').trim()) { setFormError(pt(t, 'members.roles.form.nameRequired')); return }
    setBusy(true); setFormError('')
    try {
      if (form.mode === 'edit') {
        await call('POST engine/role/:id/draft', { id: form.roleId, body: {
          content: formPayload(form.content), baseVersion: form.baseVersion, note: form.note } })
      } else {
        await call('POST engine/roles', { body: { content: formPayload(form.content), draft: true, source: 'user',
          ...(form.copiedFrom ? { copiedFrom: form.copiedFrom } : {}) } })
      }
      await reload(); setForm(undefined); notify(pt(t, 'members.roles.form.draftSaved'))
    } catch (error) { setFormError(errText(error)) }
    finally { setBusy(false) }
  }
  const publish = async () => {
    if (!form) return
    if (!String(form.content.name ?? '').trim()) { setFormError(pt(t, 'members.roles.form.nameRequired')); return }
    setBusy(true); setFormError('')
    try {
      if (form.mode === 'edit') {
        const result = await call('POST engine/role/:id/version', { id: form.roleId, body: {
          content: formPayload(form.content), expectedVersion: form.expectedVersion, note: form.note } })
        await reload(); setForm(undefined)
        notify(pt(t, result?.unchanged ? 'members.roles.form.unchanged' : 'members.roles.form.published'))
      } else {
        const result = await call('POST engine/roles', { body: { content: formPayload(form.content), draft: false,
          source: 'user', note: form.note, ...(form.copiedFrom ? { copiedFrom: form.copiedFrom } : {}) } })
        await reload(); setForm(undefined); setSelectedId(result?.id ?? '')
        notify(pt(t, 'members.roles.form.created'))
      }
    } catch (error) {
      if (form.mode === 'edit' && error?.status === 409
        && (error?.details?.errorI18n?.code ?? error?.details?.i18n?.code) === 'roles.version-conflict') {
        try {
          const latest = await call('GET engine/role/:id', { id: form.roleId })
          setForm(current => current ? { ...current, expectedVersion: latest.currentVersion,
            baseVersion: latest.currentVersion, status: latest.status } : current)
          setFormError(pt(t, 'members.roles.form.conflict', { current: latest.currentVersion }))
          const result = await call('POST engine/role/:id/preview', { id: form.roleId,
            body: { content: formPayload(form.content), baseVersion: latest.currentVersion } })
          setPreview(result)
          await reload()
        } catch (inner) { setFormError(errText(inner)) }
      } else {
        setFormError(errText(error))
      }
    } finally { setBusy(false) }
  }
  const openImpact = async (role, action) => {
    setImpactError('')
    try {
      const result = await call('GET engine/role/:id/impact', { id: role.id, query: { action } })
      setImpact({ role, action, data: result })
    } catch (error) { setImpactError(errText(error)); notify(errText(error)) }
  }
  const confirmImpact = async () => {
    if (!impact) return
    setBusy(true); setImpactError('')
    try {
      const expectedVersion = impact.data?.roleVersion
      const body = { confirm: true, ...(expectedVersion === undefined ? {} : { expectedVersion }) }
      if (impact.action === 'disable') await call('POST engine/role/:id/disable', { id: impact.role.id, body })
      else if (impact.action === 'remove') await call('POST engine/role/:id/remove', { id: impact.role.id, body })
      await reload(); setImpact(undefined); notify(pt(t, 'members.roles.actions.done'))
    } catch (error) { setImpactError(errText(error)) }
    finally { setBusy(false) }
  }
  const enableRole = async role => {
    setBusy(true)
    try { await call('POST engine/role/:id/enable', { id: role.id, body: {} }); await reload(); notify(pt(t, 'members.roles.actions.done')) }
    catch (error) { setFormError(errText(error)); notify(errText(error)) }
    finally { setBusy(false) }
  }
  const importLegacy = async () => {
    setBusy(true)
    try {
      const result = await call('POST engine/roles/import-legacy', { body: {} })
      await reload()
      notify(result?.imported || result?.drafts
        ? pt(t, 'members.roles.imported', { imported: result.imported ?? 0, drafts: result.drafts ?? 0, skipped: result.skipped ?? 0 })
        : pt(t, 'members.roles.importNone'))
    } catch (error) { notify(errText(error)) }
    finally { setBusy(false) }
  }
  if (resource.error && !data) return <ErrorState error={resource.error} onRetry={() => { void reload() }} />
  if (!data) return <Skeleton rows={5} />
  const versions = selected?.versions ?? []
  const viewed = viewVersion ? versions.find(version => Number(version.version) === Number(viewVersion)) : undefined
  const content = viewed?.content ?? selected?.current?.content ?? selected?.draft?.content ?? {}
  return <>
    <Section title={pt(t, 'members.roles.title')} hint={pt(t, 'members.roles.hint')}>
      <div className="sa-role-toolbar">
        <div className="sa-filters">
          <SegmentedTabs items={[
            { value: 'all', label: '全部' }, { value: 'builtin', label: pt(t, 'members.roles.source.builtin') },
            { value: 'user', label: pt(t, 'members.roles.source.user') },
            { value: 'draft', label: pt(t, 'members.roles.status.draft') }, { value: 'disabled', label: pt(t, 'members.roles.status.disabled') },
            { value: 'removed', label: pt(t, 'members.roles.status.removed') },
          ]} value={filter} onChange={setFilter} label={pt(t, 'members.roles.title')} />
        </div>
        <span className="sa-hint">{pt(t, 'members.roles.count', {
          active: data.limits?.customEnabled ?? 0, max: data.limits?.maxCustom ?? 32,
          draft: data.limits?.customDraft ?? 0, disabled: data.limits?.customDisabled ?? 0, removed: data.limits?.customRemoved ?? 0 })}</span>
        <div className="sa-actions">
          <Button size="sm" variant="primary" onClick={openCreate}>{pt(t, 'members.roles.new')}</Button>
          {(Array.isArray(data.legacyBots) && data.legacyBots.length) || data.limits?.customEnabled > 0
            ? <Button size="sm" variant="outline" disabled={busy} onClick={() => { void importLegacy() }}>{pt(t, 'members.roles.importLegacy')}</Button> : null}
        </div>
      </div>
      {data.readProblem ? <p className="sa-error" role="alert">{data.readProblem}</p> : null}
      {impactError ? <p className="sa-error" role="alert">{impactError}</p> : null}
      <div className="sa-panes">
        <div className="sa-pane sa-pane-aside">
          <nav className="sa-bot-nav member-nav" aria-label={pt(t, 'members.roles.title')}>
            {visible.length ? visible.map(role => <button key={role.id} type="button" className="sa-row sa-bot-row"
              aria-current={selected?.id === role.id} onClick={() => { setSelectedId(role.id); setViewVersion(undefined) }}>
              <span className="sa-bot-avatar" aria-hidden="true">{String(role.name ?? role.id).trim().slice(0, 1).toUpperCase()}</span>
              <div className="sa-row-main mn-body">
                <div className="sa-bot-row-head">
                  <span className="mn-name">{role.name ?? role.id}</span>
                  <Tag tone={STATUS_TONE[role.status] ?? 'quiet'}>{pt(t, ROLE_STATUS_KEY[role.status] ?? role.status)}</Tag>
                </div>
                <span className="sa-hint">{pt(t, SOURCE_KEY[role.source] ?? role.source)} · v{role.currentVersion || 0}
                  {role.draft ? ` · 草案` : ''} · {pt(t, 'members.roles.usageListLine', {
                    instances: role.usage?.instances ?? 0, tasks: role.usage?.inFlightTasks ?? 0 })}</span>
              </div>
            </button>) : <EmptyState title={pt(t, 'members.roles.empty')} hint={pt(t, 'members.roles.emptyHint')} />}
          </nav>
        </div>
        <div className="sa-pane sa-role-detail">
          {selected ? <>
            <div className="member-top">
              <span className="node-avatar sa-bot-avatar-lg" aria-hidden="true">{String(selected.name ?? selected.id).trim().slice(0, 1).toUpperCase()}</span>
              <div className="member-id">
                <h2>{selected.name ?? selected.id}</h2>
                <div className="member-meta">
                  <Tag tone="quiet">{pt(t, SOURCE_KEY[selected.source] ?? selected.source)}</Tag>
                  <Tag tone={STATUS_TONE[selected.status] ?? 'quiet'}>{pt(t, ROLE_STATUS_KEY[selected.status] ?? selected.status)}</Tag>
                  <span className="sa-hint">{pt(t, 'members.roles.version', { version: selected.currentVersion || 0 })} · {pt(t, WORK_TYPE_KEY[selected.workType] ?? 'members.roles.work.other')}</span>
                  {selected.copiedFrom ? <span className="sa-hint">from {selected.copiedFrom}</span> : null}
                  {selected.legacyBotId ? <span className="sa-hint">legacy:{selected.legacyBotId}</span> : null}
                </div>
              </div>
              <div className="member-actions sa-actions">
                {selected.immutable
                  ? <Button size="sm" variant="outline" disabled={busy} onClick={() => openCopy(selected)}>{pt(t, 'members.roles.copy')}</Button>
                  : <>
                    {selected.canEdit ? <Button size="sm" variant="outline" disabled={busy} onClick={() => openEdit(selected)}>{pt(t, 'members.roles.edit')}</Button> : null}
                    {selected.draft && selected.status !== 'draft'
                      ? <Button size="sm" variant="primary" disabled={busy} onClick={() => openEdit(selected)}>{pt(t, 'members.roles.draftPublish')}</Button> : null}
                    {selected.canDisable ? <Button size="sm" variant="ghost" disabled={busy}
                      onClick={() => { void openImpact(selected, 'disable') }}>{pt(t, 'members.roles.disable')}</Button> : null}
                    {selected.canEnable ? <Button size="sm" variant="outline" disabled={busy}
                      onClick={() => { void enableRole(selected) }}>{pt(t, 'members.roles.enable')}</Button> : null}
                    {selected.canRemove ? <Button size="sm" variant="ghost" disabled={busy}
                      onClick={() => { void openImpact(selected, 'remove') }}>{pt(t, 'members.roles.remove')}</Button> : null}
                  </>}
                <CopyButton value={JSON.stringify(selected.current?.content ?? selected.draft?.content ?? {}, null, 2)} label={t('copy')} />
              </div>
            </div>
            {selected.draft ? <div className="sa-role-draft">
              <Tag tone="info">{pt(t, 'members.roles.draftTitle')}</Tag>
              <span className="sa-hint">{pt(t, 'members.roles.draftBase', { base: selected.draft.baseVersion })}</span>
              {selected.provenance ? <span className="sa-hint">{pt(t, 'members.roles.provenance.line', {
                source: selected.provenance.source ?? '—', instance: selected.provenance.coordinatorInstanceId ?? '—',
                run: selected.provenance.coordinatorRunId ?? '—', billing: selected.billing?.status ?? 'pending' })} · {
                pt(t, 'members.roles.provenance.usage', { usage: selected.provenance.usage?.status === 'reported'
                  ? pt(t, 'members.roles.provenance.usageReported', { total: selected.provenance.usage.total_tokens ?? 0 })
                  : pt(t, 'members.roles.provenance.usageUnknown') })}</span> : null}
              {selected.draft.stale
                ? <span className="sa-hint sa-info-warn">{pt(t, 'members.roles.draftStale', { base: selected.draft.baseVersion, current: selected.currentVersion })}</span>
                : null}
            </div> : null}
            {versions.length ? <div className="sa-role-versions">
              <span className="sa-ck-evidence-title">{pt(t, 'members.roles.versions')}</span>
              <div className="sa-role-version-list">
                {versions.slice().reverse().map(version => <button key={version.version} type="button"
                  className="sa-chip-button" aria-pressed={Number(viewVersion) === Number(version.version)}
                  onClick={() => setViewVersion(viewVersion === version.version ? undefined : version.version)}>
                  {pt(t, 'members.roles.viewVersion', { version: version.version })}
                  <span className="sa-hint"> {pt(t, 'members.roles.version', { version: version.version })} · {String(version.digest ?? '').slice(0, 8)}
                    {version.current ? ` · ${pt(t, 'members.roles.current')}` : ''}</span>
                </button>)}
              </div>
              {viewed ? <p className="sa-hint">{pt(t, 'members.roles.viewingVersion', { version: viewed.version })}</p> : null}
              {viewed && selected.current && Number(viewed.version) !== Number(selected.current.version)
                ? (() => {
                  const changes = contentChanges(viewed.content, selected.current.content)
                  if (!changes.length) return <p className="sa-hint">{pt(t, 'members.roles.preview.none')}</p>
                  return <div className="sa-role-diff">
                    <div className="sa-role-diff-row sa-role-diff-head">
                      <span>{pt(t, 'members.roles.versionDiff', { version: selected.current.version })}</span>
                      <span>{pt(t, 'members.roles.preview.before')}</span><span>{pt(t, 'members.roles.preview.after')}</span>
                    </div>
                    {diffRows(t, changes).map(row => <div key={row.field} className="sa-role-diff-row">
                      <b>{row.field}</b><span>{row.before}</span><span>{row.after}</span>
                    </div>)}
                  </div>
                })() : null}
            </div> : null}
            <div className="sa-settings-stack">
              {viewed ? <RoleVersionContent t={t} content={viewed.content} /> : <RoleVersionContent t={t} content={content} />}
            </div>
            <div className="sa-role-usage">
              <span className="sa-ck-evidence-title">{pt(t, 'members.roles.usage')}</span>
              <span className="sa-hint">{pt(t, 'members.roles.usageLine', {
                instances: selected.usage?.instances ?? 0, active: selected.usage?.activeInstances ?? 0,
                tasks: selected.usage?.inFlightTasks ?? 0 })}</span>
              {selected.usage?.instanceSummaries?.length
                ? <ul className="sa-list">{selected.usage.instanceSummaries.map(item => <li key={item.id} className="sa-role-usage-row">
                  <button type="button" className="sa-row-openable" onClick={() => onOpenInstance?.(item.id)}>
                    <span className="sa-mono">{item.id}</span>
                    <span>{item.name}</span>
                    <Tag tone={STATUS_TONE[item.status] ?? 'quiet'}>{pt(t, INSTANCE_STATUS_KEY[item.status] ?? item.status)}</Tag>
                    <span className="sa-hint">{item.goalId ?? '—'} · v{item.roleVersion}</span>
                  </button>
                </li>)}</ul>
                : <p className="sa-hint">{pt(t, 'members.roles.noInstances')}</p>}
            </div>
            {selected.audit?.length ? <details className="sa-role-audit"><summary>{t('history')}</summary>
              <ul className="sa-list">{selected.audit.slice().reverse().map((entry, index) => <li key={index} className="sa-hint">
                <When at={entry.at} /> · {entry.detail}</li>)}</ul></details> : null}
          </> : <EmptyState title={pt(t, 'members.roles.empty')} hint={pt(t, 'members.roles.emptyHint')} />}
        </div>
      </div>
    </Section>
    {form ? <RoleEditorModal t={t} open={Boolean(form)} mode={form.mode}
      role={selected} form={form} setForm={setForm} onClose={() => { setForm(undefined); setPreview(undefined); setFormError('') }}
      onPreview={previewChange} preview={preview} onSaveDraft={saveDraft} onPublish={publish}
      busy={busy} error={formError} /> : null}
    {impact ? <Modal open onClose={() => setImpact(undefined)} title={pt(t, 'members.roles.impact.title', {
      action: pt(t, impact.action === 'disable' ? 'members.roles.impact.disable' : 'members.roles.impact.remove') })}
      footer={<>
        <Button variant="ghost" onClick={() => setImpact(undefined)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy} onClick={() => { void confirmImpact() }}>
          {pt(t, 'members.roles.impact.confirm', { action: pt(t, impact.action === 'disable' ? 'members.roles.impact.disable' : 'members.roles.impact.remove') })}
        </Button>
      </>}>
      <div className="sa-settings-stack">
        <p>{pt(t, 'members.roles.impact.summary', {
          active: impact.data?.counts?.activeInstances ?? 0, tasks: impact.data?.counts?.inFlightTasks ?? 0,
          waiting: impact.data?.counts?.waitingTasks ?? 0 })}</p>
        <p className="sa-hint" role="status">{pt(t, 'members.roles.impact.freeze')}</p>
        {impact.data?.instances?.length ? <div><span className="sa-field-head">{pt(t, 'members.roles.impact.instances')}</span>
          <ul className="sa-list">{impact.data.instances.map(item => <li key={item.id} className="sa-hint">
            <span className="sa-mono">{item.id}</span> · {item.name} · {pt(t, INSTANCE_STATUS_KEY[item.status] ?? item.status)} · {item.goalId ?? '—'}</li>)}</ul>
        </div> : null}
        {impact.data?.tasks?.length ? <div><span className="sa-field-head">{pt(t, 'members.roles.impact.tasks')}</span>
          <ul className="sa-list">{impact.data.tasks.map(task => <li key={task.id} className="sa-hint">
            <span className="sa-mono">{task.id}</span> · {task.title} · {ts(t, TASK_STATUS_KEY[task.status] ?? [task.status, task.status])}
            {task.waitingReason ? ` · ${task.waitingReason}` : ''}{task.instanceName ? ` · ${task.instanceName}` : ''}</li>)}</ul>
        </div> : null}
        {impact.data?.alternatives?.length ? <div><span className="sa-field-head">{pt(t, 'members.roles.impact.alternatives')}</span>
          <ul className="sa-list">{impact.data.alternatives.map(item => <li key={item.id} className="sa-hint">
            {item.name} <span className="sa-mono">{item.id}</span> · {pt(t, WORK_TYPE_KEY[item.workType] ?? 'members.roles.work.other')}</li>)}</ul>
        </div> : null}
        <p className="sa-hint">{pt(t, 'members.roles.impact.defaults')}</p>
        {impactError ? <p className="sa-error" role="alert">{impactError}</p> : null}
      </div>
    </Modal> : null}
  </>
}

function InstanceStatusTag({ t, status }) {
  return <Tag tone={STATUS_TONE[status] ?? 'quiet'}>{pt(t, INSTANCE_STATUS_KEY[status] ?? status)}</Tag>
}

function TaskRow({ t, task, canEdit, busy, onStatusChange, onOpenTicket }) {
  const statusOptions = TASK_STATUSES.map(value => ({ value, label: ts(t, TASK_STATUS_KEY[value]) }))
  return <div className="sa-instance-task" data-task-id={task.id}>
    <div className="sa-instance-task-head">
      <span className="sa-mono">{task.id}</span>
      <span className="sa-instance-task-title">{task.title}</span>
      <Tag tone={STATUS_TONE[task.status] ?? 'quiet'}>{ts(t, TASK_STATUS_KEY[task.status] ?? [task.status, task.status])}</Tag>
      <Select value={task.status} disabled={!canEdit || busy} options={statusOptions}
        onChange={value => onStatusChange?.(task, value)} label={pt(t, 'members.instances.task.status')} />
    </div>
    {task.ticketId ? <div className="sa-hint">
      <button type="button" className="sa-link-button sa-mono" onClick={() => onOpenTicket?.(task.ticketId)}>{task.ticketId}</button>
      {task.ticket ? ` · ${pt(t, 'members.instances.task.ticketState', { status: task.ticket.status })}` : ''}
      {task.runs?.length ? ` · ${pt(t, 'members.instances.task.runs', { count: task.runs.length })}` : ''}
    </div> : null}
    {task.waitingReason ? <div className="sa-hint">{pt(t, 'members.instances.task.waiting')}：{task.waitingReason}</div> : null}
    {Array.isArray(task.evidenceRefs) && task.evidenceRefs.length
      ? <div className="sa-hint sa-mono">{task.evidenceRefs.join(', ')}</div> : null}
  </div>
}

const ts = (t, pair) => t.lang === 'en' ? pair[1] : pair[0]

export function InstancesView({ route }) {
  const { t, call, notify, navigate } = usePanel()
  const instancesResource = useLiveResource('engine/instances', {}, 15000)
  const rolesResource = useLiveResource('engine/roles', {}, 30000)
  const data = instancesResource.data
  const roles = Array.isArray(rolesResource.data?.roles) ? rolesResource.data.roles : []
  const instances = Array.isArray(data?.instances) ? data.instances : []
  const goals = Array.isArray(data?.goals) ? data.goals : []
  const [selectedId, setSelectedId] = useState(route?.id ?? '')
  const [goalFilter, setGoalFilter] = useState('')
  const [roleFilter, setRoleFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [taskOpen, setTaskOpen] = useState(false)
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [replaceError, setReplaceError] = useState('')
  const [briefOpen, setBriefOpen] = useState(false)
  const [createForm, setCreateForm] = useState({ roleId: '', roleVersion: '', goalId: '', name: '', backend: '',
    collaborationId: '', modelProvider: '', modelModel: '' })
  const [taskForm, setTaskForm] = useState({ title: '', ticketId: '', status: 'ready', waitingReason: '' })
  const [replaceForm, setReplaceForm] = useState({ roleId: '', roleVersion: '', name: '', reason: '', backend: '' })
  const activeRoles = roles.filter(role => role.status === 'active')
  const filtered = useMemo(() => instances.filter(instance =>
    (!goalFilter || instance.scope?.goalId === goalFilter)
    && (!roleFilter || instance.roleId === roleFilter)
    && (!statusFilter || instance.status === statusFilter)), [instances, goalFilter, roleFilter, statusFilter])
  const selected = filtered.find(instance => instance.id === selectedId) ?? instances.find(instance => instance.id === selectedId)
    ?? filtered[0] ?? instances[0]
  useEffect(() => {
    if (selected && selected.id !== selectedId) setSelectedId(selected.id)
  }, [selected?.id])
  const errText = err => err instanceof Error ? err.message : String(err ?? '')
  const reload = async () => { try { await instancesResource.reload(); await rolesResource.reload() } catch { /* polling covers */ } }
  const act = async (fn, successKey, values) => {
    setBusy(true); setError('')
    try {
      const result = await fn()
      await reload()
      if (successKey) notify(pt(t, successKey, values))
      return result
    } catch (failure) { setError(errText(failure)); notify(errText(failure)); return undefined }
    finally { setBusy(false) }
  }
  const openCreate = () => {
    const role = activeRoles[0]
    const goal = goals.find(item => item.state === 'active') ?? goals[0]
    setCreateForm({ roleId: role?.id ?? '', roleVersion: role ? String(role.currentVersion) : '', goalId: goal?.id ?? '',
      name: '', backend: '', collaborationId: '', modelProvider: '', modelModel: '' })
    setError(''); setCreateOpen(true)
  }
  const createInstance = async () => {
    const result = await act(() => call('POST engine/instances', { body: {
      roleId: createForm.roleId,
      ...(createForm.roleVersion ? { roleVersion: Number(createForm.roleVersion) } : {}),
      goalId: createForm.goalId,
      ...(createForm.collaborationId?.trim() ? { collaborationId: createForm.collaborationId.trim() } : {}),
      ...(createForm.name?.trim() ? { name: createForm.name.trim() } : {}),
      ...(createForm.backend ? { backend: createForm.backend } : {}),
      ...(createForm.modelProvider || createForm.modelModel ? { model: {
        ...(createForm.modelProvider ? { provider: createForm.modelProvider } : {}),
        ...(createForm.modelModel ? { model: createForm.modelModel } : {}),
      } } : {}),
    } }))
    if (result?.id) {
      setSelectedId(result.id); setCreateOpen(false)
      notify(pt(t, 'members.instances.form.created', { id: result.id }))
    }
  }
  const openTask = () => { setTaskForm({ title: '', ticketId: '', status: 'ready', waitingReason: '' }); setError(''); setTaskOpen(true) }
  const addTask = async () => {
    if (!selected || !taskForm.title.trim()) return
    const result = await act(() => call('POST engine/instance/:id/action', { id: selected.id, body: { action: 'task.add', payload: {
      title: taskForm.title.trim(), status: taskForm.status,
      ...(taskForm.ticketId.trim() ? { ticketId: taskForm.ticketId.trim() } : {}),
      ...(taskForm.waitingReason.trim() ? { waitingReason: taskForm.waitingReason.trim() } : {}),
    } } }))
    if (result) setTaskOpen(false)
  }
  const updateTask = async (task, status) => {
    if (!selected) return
    await act(() => call('POST engine/instance/:id/action', { id: selected.id, body: { action: 'task.update',
      payload: { taskId: task.id, status } } }))
  }
  const openReplace = () => {
    if (!selected) return
    const sameRole = activeRoles.find(role => role.id === selected.roleId)
    const target = sameRole ?? activeRoles[0]
    const targetVersion = sameRole
      ? (sameRole.versions.some(version => Number(version.version) === Number(selected.roleVersion))
        ? selected.roleVersion : sameRole.currentVersion)
      : target?.currentVersion ?? ''
    setReplaceForm({ roleId: target?.id ?? '', roleVersion: targetVersion ? String(targetVersion) : '', name: '',
      reason: '', backend: '' })
    setError(''); setReplaceError(''); setReplaceOpen(true)
  }
  const replaceInstance = async () => {
    if (!selected) return
    setBusy(true); setError(''); setReplaceError('')
    try {
      const result = await call('POST engine/instance/:id/action', { id: selected.id, body: { action: 'replace', payload: {
        ...(replaceForm.roleId ? { roleId: replaceForm.roleId } : {}),
        ...(replaceForm.roleVersion ? { roleVersion: Number(replaceForm.roleVersion) } : {}),
        ...(replaceForm.name?.trim() ? { name: replaceForm.name.trim() } : {}),
        ...(replaceForm.reason?.trim() ? { reason: replaceForm.reason.trim() } : {}),
        ...(replaceForm.backend ? { backend: replaceForm.backend } : {}),
      } } })
      await reload()
      if (result?.instance?.id) {
        setSelectedId(result.instance.id); setReplaceOpen(false)
        notify(pt(t, 'members.instances.replace.done', { id: result.instance.id }))
      }
    } catch (failure) {
      const message = handoffErrorText(t, failure)
      setReplaceError(message); setError(message); notify(message)
    } finally { setBusy(false) }
  }
  const activate = () => selected && act(() => call('POST engine/instance/:id/action', { id: selected.id,
    body: { action: 'activate', payload: {} } }))
  const exitInstance = () => selected && act(() => call('POST engine/instance/:id/action', { id: selected.id,
    body: { action: 'exit', payload: { reason: pt(t, 'members.instances.exitDefaultReason') } } }))
  if (instancesResource.error && !data) return <ErrorState error={instancesResource.error} onRetry={() => { void reload() }} />
  if (!data) return <Skeleton rows={5} />
  const counts = data.counts ?? {}
  const selectedRole = selected ? roles.find(role => role.id === selected.roleId) : undefined
  const roleVersions = selectedRole?.versions ?? []
  const selectedRoleActive = selectedRole?.status === 'active'
  const canEditTasks = Boolean(selected && selected.canRun && !['exited', 'needs-reassignment'].includes(selected.status))
  const createRole = roles.find(role => role.id === createForm.roleId)
  return <>
    <Section title={pt(t, 'members.instances.title')} hint={pt(t, 'members.instances.hint')}>
      <div className="sa-instance-toolbar">
        <span className="sa-hint">{pt(t, 'members.instances.count', {
          total: counts.total ?? 0, idle: counts.idle ?? 0, running: counts.running ?? 0, waiting: counts.waiting ?? 0,
          planned: counts.planned ?? 0, exited: counts.exited ?? 0, reassign: counts['needs-reassignment'] ?? 0 })}</span>
        <div className="sa-actions">
          <Button size="sm" variant="primary" onClick={openCreate}>{pt(t, 'members.instances.new')}</Button>
        </div>
      </div>
      <div className="sa-instance-filters sa-field-grid">
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.filterGoal')}</span>
          <Select value={goalFilter} onChange={setGoalFilter} options={[{ value: '', label: pt(t, 'members.instances.allGoals') },
            ...goals.map(goal => ({ value: goal.id, label: `${goal.id} · ${goal.title}` }))]} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.filterRole')}</span>
          <Select value={roleFilter} onChange={setRoleFilter} options={[{ value: '', label: pt(t, 'members.instances.allRoles') },
            ...roles.map(role => ({ value: role.id, label: `${role.name} v${role.currentVersion}` }))]} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.filterStatus')}</span>
          <Select value={statusFilter} onChange={setStatusFilter} options={[{ value: '', label: pt(t, 'members.instances.allStatuses') },
            ...Object.keys(INSTANCE_STATUS_KEY).map(value => ({ value, label: pt(t, INSTANCE_STATUS_KEY[value]) }))]} /></label>
      </div>
      {error ? <p className="sa-error" role="alert">{error}</p> : null}
      <div className="sa-panes">
        <div className="sa-pane sa-pane-aside">
          <nav className="sa-bot-nav member-nav" aria-label={pt(t, 'members.instances.title')}>
            {filtered.length ? filtered.map(instance => <button key={instance.id} type="button" className="sa-row sa-bot-row"
              aria-current={selected?.id === instance.id} onClick={() => { setSelectedId(instance.id); setError('') }}>
              <span className="sa-bot-avatar" aria-hidden="true">{String(instance.name ?? instance.id).trim().slice(0, 1).toUpperCase()}</span>
              <div className="sa-row-main mn-body">
                <div className="sa-bot-row-head">
                  <span className="mn-name">{instance.name ?? instance.id}</span>
                  <InstanceStatusTag t={t} status={instance.status} />
                </div>
                <span className="sa-hint">{instance.role?.name ?? instance.roleId} · v{instance.roleVersion} · {instance.scope?.goalId ?? '—'}</span>
                <span className="sa-hint">{instance.backend}{instance.model?.model ? ` / ${instance.model.model}` : ''}</span>
              </div>
            </button>) : <EmptyState title={pt(t, 'members.instances.empty')} hint={pt(t, 'members.instances.emptyHint')} />}
          </nav>
        </div>
        <div className="sa-pane sa-instance-detail">
          {selected ? <>
            <div className="member-top">
              <span className="node-avatar sa-bot-avatar-lg" aria-hidden="true">{String(selected.name ?? selected.id).trim().slice(0, 1).toUpperCase()}</span>
              <div className="member-id">
                <h2>{selected.name ?? selected.id}</h2>
                <div className="member-meta">
                  <Tag tone={selected.role?.status === 'active' ? 'outline' : 'warning'}>
                    {selected.role?.name ?? selected.roleId} · v{selected.roleVersion}
                  </Tag>
                  <InstanceStatusTag t={t} status={selected.status} />
                  <span className="sa-hint">{selected.backend}{selected.model?.model ? ` / ${selected.model.model}` : ''}</span>
                  <span className="sa-hint">{selected.scope?.goalId ?? '—'}{selected.scope?.collaborationId ? ` · ${selected.scope.collaborationId}` : ''}</span>
                </div>
              </div>
              <div className="member-actions sa-actions">
                {selected.status === 'planned' ? <Button size="sm" variant="outline" disabled={busy}
                  onClick={() => { void activate() }}>{pt(t, 'members.instances.activate')}</Button> : null}
                <Button size="sm" variant="outline" onClick={() => setBriefOpen(true)}>{pt(t, 'members.instances.effective')}</Button>
                <Button size="sm" variant="outline" disabled={busy || !canEditTasks}
                  onClick={openReplace}>{pt(t, 'members.instances.replace')}</Button>
                {!['exited', 'needs-reassignment'].includes(selected.status)
                  ? <ConfirmButton label={pt(t, 'members.instances.exit')} title={pt(t, 'members.instances.exitConfirm')}
                    message={pt(t, 'members.instances.exitMessage')} confirmLabel={pt(t, 'members.instances.exitConfirm')}
                    onConfirm={async () => { await exitInstance() }} /> : null}
              </div>
            </div>
            {selected.blockReason ? <p className="sa-role-warning" role="status">{pt(t, 'members.instances.roleUnavailable', { reason: selected.blockReason })}</p> : null}
            {selected.handoffFrom || selected.handoff ? <div className="sa-handoff-card">
              <span className="sa-ck-evidence-title">{pt(t, 'members.instances.handoff')}</span>
              {selected.handoffFrom ? <span className="sa-hint">{pt(t, 'members.instances.handoffFrom', { id: selected.handoffFrom })}</span> : null}
              {selected.handoff ? <>
                <HandoffPackageView packageRef={selected.handoff.packageRef} legacy />
                <span className="sa-hint">{pt(t, 'members.instances.handoffReason', { reason: selected.handoff.reason ?? '—' })}</span>
                {selected.handoff.oldStatus ? <span className="sa-hint">{pt(t, 'members.instances.handoffOldStatus', {
                  status: pt(t, INSTANCE_STATUS_KEY[selected.handoff.oldStatus] ?? selected.handoff.oldStatus) })}</span> : null}
                {selected.handoff.inputVersion ? <span className="sa-hint">{pt(t, 'members.instances.handoffInputVersion', {
                  version: selected.handoff.inputVersion })}</span> : null}
                {selected.handoff.budget !== undefined && selected.handoff.budget !== null ? <span className="sa-hint">{pt(t, 'members.instances.handoffBudget', {
                  budget: typeof selected.handoff.budget === 'string' ? selected.handoff.budget : JSON.stringify(selected.handoff.budget) })}</span> : null}
                {selected.handoff.latestResult ? <span className="sa-hint">{pt(t, 'members.instances.handoffLatest', {
                  title: selected.handoff.latestResult.title, status: selected.handoff.latestResult.status })}</span> : null}
                {selected.handoff.unresolved?.length ? <span className="sa-hint">{pt(t, 'members.instances.handoffUnresolved', { count: selected.handoff.unresolved.length })}</span> : null}
                {selected.handoff.evidenceRefs?.length ? <span className="sa-hint sa-mono">{pt(t, 'members.instances.handoffEvidence', { refs: selected.handoff.evidenceRefs.join(', ') })}</span> : null}
                {Array.isArray(selected.handoff.tasks) && selected.handoff.tasks.length
                  ? <ul className="sa-list">{selected.handoff.tasks.map(task => <li key={task.id} className="sa-hint">
                    <span className="sa-mono">{task.id}</span> · {task.title} · {ts(t, TASK_STATUS_KEY[task.status] ?? [task.status, task.status])}</li>)}</ul> : null}
              </> : null}
              {selected.replacedBy ? <span className="sa-hint">{pt(t, 'members.instances.handoffOut', { id: selected.replacedBy })}</span> : null}
            </div> : null}
            <div className="sa-instance-section">
              <div className="sa-instance-section-head">
                <span className="sa-ck-evidence-title">{pt(t, 'members.instances.tasks')}</span>
                <Button size="sm" variant="outline" disabled={busy || !canEditTasks}
                  onClick={openTask}>{pt(t, 'members.instances.addTask')}</Button>
              </div>
              {selected.tasks?.length
                ? <div className="sa-instance-tasks">{selected.tasks.map(task => <TaskRow key={task.id} t={t} task={task}
                  canEdit={canEditTasks} busy={busy} onOpenTicket={id => navigate({ page: 'cockpit', id })}
                  onStatusChange={(item, status) => { void updateTask(item, status) }} />)}</div>
                : <p className="sa-hint">{pt(t, 'members.instances.noTasks')}</p>}
            </div>
            <div className="sa-instance-section">
              <span className="sa-ck-evidence-title">{pt(t, 'members.instances.runs')}</span>
              {selected.runs?.length
                ? <ul className="sa-list">{selected.runs.map(run => <li key={run.id} className="sa-instance-run">
                  <span className="sa-mono">{run.id}</span>
                  {run.ticketId
                    ? <button type="button" className="sa-link-button sa-mono" onClick={() => navigate({ page: 'cockpit', id: run.ticketId })}>{run.ticketId}</button>
                    : <span className="sa-mono">—</span>}
                  <span className="sa-hint">{run.status || '—'}{run.backend ? ` · ${run.backend}` : ''}</span>
                  <When at={run.startedAt} />
                </li>)}</ul>
                : <p className="sa-hint">{pt(t, 'members.instances.noRuns')}</p>}
            </div>
            <div className="sa-instance-section">
              <span className="sa-ck-evidence-title">{pt(t, 'members.instances.timeline')}</span>
              <ul className="sa-list">{selected.events?.slice().reverse().map((event, index) => <li key={index} className="sa-instance-event">
                <When at={event.at} /><span>{event.text}</span>
              </li>)}</ul>
            </div>
          </> : <EmptyState title={pt(t, 'members.instances.empty')} hint={pt(t, 'members.instances.emptyHint')} />}
        </div>
      </div>
    </Section>
    {createOpen ? <Modal open onClose={() => setCreateOpen(false)} title={pt(t, 'members.instances.form.title')}
      footer={<>
        <Button variant="ghost" onClick={() => setCreateOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy || !createForm.roleId || !createForm.goalId}
          onClick={() => { void createInstance() }}>{pt(t, 'members.instances.form.create')}</Button>
      </>}>
      <div className="sa-settings-stack">
        {activeRoles.length ? <div className="sa-field-grid">
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.form.role')}</span>
            <Select value={createForm.roleId} onChange={value => {
              const role = activeRoles.find(item => item.id === value)
              setCreateForm(current => ({ ...current, roleId: value,
                roleVersion: role ? String(role.currentVersion) : '' }))
            }} options={activeRoles.map(role => ({ value: role.id,
              label: `${role.name} · v${role.currentVersion} · ${pt(t, SOURCE_KEY[role.source] ?? role.source)}` }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.form.version')}</span>
            <Select value={createForm.roleVersion} onChange={value => setCreateForm(current => ({ ...current, roleVersion: value }))}
              options={(createRole?.versions ?? []).map(version => ({ value: String(version.version),
                label: `v${version.version}${version.current ? ` (${pt(t, 'members.roles.current')})` : ''}` }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.form.goal')}</span>
            <Select value={createForm.goalId} onChange={value => setCreateForm(current => ({ ...current, goalId: value }))}
              options={goals.map(goal => ({ value: goal.id, label: `${goal.id} · ${goal.title}` }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.form.name')}</span>
            <Input value={createForm.name} maxLength={80} onChange={event => setCreateForm(current => ({ ...current, name: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.form.backend')}</span>
            <Select value={createForm.backend} onChange={value => setCreateForm(current => ({ ...current, backend: value }))}
              options={[{ value: '', label: pt(t, 'members.roles.inherit') }, ...['dsh', 'claude', 'codex'].map(value => ({ value, label: value }))]} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.form.collab')}</span>
            <Input value={createForm.collaborationId} maxLength={120}
              onChange={event => setCreateForm(current => ({ ...current, collaborationId: event.target.value }))} /></label>
          <div className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.roles.field.model')}</span>
            <div className="sa-field-grid">
              <Input placeholder={pt(t, 'members.roles.modelProvider')} value={createForm.modelProvider}
                onChange={event => setCreateForm(current => ({ ...current, modelProvider: event.target.value }))} />
              <Input placeholder={pt(t, 'members.roles.modelModel')} value={createForm.modelModel}
                onChange={event => setCreateForm(current => ({ ...current, modelModel: event.target.value }))} />
            </div></div>
        </div> : <p className="sa-hint">{pt(t, 'members.instances.form.roleEmpty')}</p>}
        {!goals.length ? <p className="sa-hint sa-info-warn">{pt(t, 'members.instances.form.goalEmpty')}</p> : null}
      </div>
    </Modal> : null}
    {taskOpen ? <Modal open onClose={() => setTaskOpen(false)} title={pt(t, 'members.instances.addTask')}
      footer={<>
        <Button variant="ghost" onClick={() => setTaskOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy || !taskForm.title.trim()} onClick={() => { void addTask() }}>{pt(t, 'members.instances.addTask')}</Button>
      </>}>
      <div className="sa-settings-stack">
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.task.title')}</span>
          <Input value={taskForm.title} maxLength={160} onChange={event => setTaskForm(current => ({ ...current, title: event.target.value }))} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.task.ticket')}</span>
          <Input value={taskForm.ticketId} maxLength={120} onChange={event => setTaskForm(current => ({ ...current, ticketId: event.target.value }))} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.task.status')}</span>
          <Select value={taskForm.status} onChange={value => setTaskForm(current => ({ ...current, status: value }))}
            options={TASK_STATUSES.map(value => ({ value, label: ts(t, TASK_STATUS_KEY[value]) }))} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.task.waiting')}</span>
          <Input value={taskForm.waitingReason} maxLength={500}
            onChange={event => setTaskForm(current => ({ ...current, waitingReason: event.target.value }))} /></label>
      </div>
    </Modal> : null}
    {replaceOpen ? <Modal open onClose={() => setReplaceOpen(false)} title={pt(t, 'members.instances.replace.title')}
      footer={<>
        <Button variant="ghost" onClick={() => setReplaceOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy} onClick={() => { void replaceInstance() }}>{pt(t, 'members.instances.replace.submit')}</Button>
      </>}>
      <div className="sa-settings-stack">
        <p className="sa-hint">{pt(t, 'members.instances.replace.busy')}</p>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.replace.role')}</span>
          <Select value={replaceForm.roleId} onChange={value => {
            const next = activeRoles.find(role => role.id === value)
            setReplaceForm(current => ({ ...current, roleId: value,
              roleVersion: next ? String(next.currentVersion) : '' }))
          }} options={activeRoles.map(role => ({ value: role.id,
            label: `${role.name} · v${role.currentVersion} · ${pt(t, SOURCE_KEY[role.source] ?? role.source)}` }))} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.replace.version')}</span>
          <Select value={replaceForm.roleVersion} onChange={value => setReplaceForm(current => ({ ...current, roleVersion: value }))}
            options={(activeRoles.find(role => role.id === replaceForm.roleId)?.versions ?? []).map(version => ({ value: String(version.version),
              label: `v${version.version}${version.current ? ` (${pt(t, 'members.roles.current')})` : ''}` }))} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.replace.name')}</span>
          <Input value={replaceForm.name} maxLength={80} onChange={event => setReplaceForm(current => ({ ...current, name: event.target.value }))} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.roles.field.backend')}</span>
          <Select value={replaceForm.backend} onChange={value => setReplaceForm(current => ({ ...current, backend: value }))}
            options={[{ value: '', label: pt(t, 'members.roles.inherit') }, ...['dsh', 'claude', 'codex'].map(value => ({ value, label: value }))]} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.instances.replace.reason')}</span>
          <Input value={replaceForm.reason} maxLength={1000} onChange={event => setReplaceForm(current => ({ ...current, reason: event.target.value }))} /></label>
        {replaceError ? <p className="sa-error" role="alert">{replaceError}</p> : null}
      </div>
    </Modal> : null}
    {briefOpen && selected ? <Modal open onClose={() => setBriefOpen(false)} title={pt(t, 'members.instances.brief.title')}
      footer={<Button variant="ghost" onClick={() => setBriefOpen(false)}>{t('close')}</Button>}>
      <div className="sa-settings-stack">
        <KeyValues rows={formatInstanceBrief(t, selected)} />
        {selected.role?.status && selected.role.status !== 'active'
          ? <p className="sa-hint sa-info-warn">{pt(t, 'members.instances.roleStatus', { status: pt(t, ROLE_STATUS_KEY[selected.role.status] ?? selected.role.status) })}</p> : null}
        <CopyButton value={JSON.stringify(selected.effectiveBrief ?? {}, null, 2)} label={t('copy')} />
      </div>
    </Modal> : null}
  </>
}
