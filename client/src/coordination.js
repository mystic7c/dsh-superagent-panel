/* 成员页「协同」视图（产品设计 §3.3/§4.2/§5.3/§6；AC-ORCH-053/054/057/058）。
   展示协同单元、专职协调者实例、初始/修订计划与采纳、任务依赖与状态、协调事件与受控唤醒、成员建议、
   协调者不可用与替换交接、结论包与收口。 */

import { Button, Input, Modal, Select, Tag } from "./controls.js"
import { EmptyState, ErrorState, Section, Skeleton, When } from "./widgets.js"
import { usePanel } from "./api.js"
import { PAGE_TEXT, pt } from "./localtext.js"
import { useLiveResource } from "./live-model.js"
import { RoleGuardPanel } from "./ticket-detail.js"
import { HandoffPackageView, handoffErrorText } from "./handoff-package.js"
import { BridgeView } from "./bridge.js"
import { React, h, useEffect, useMemo, useRef, useState } from "./react.js"

Object.assign(PAGE_TEXT, {
  'members.tab.collaborations': ['协同', 'Collaborations'],
  'members.collab.title': ['协同与协调者', 'Collaborations and coordinators'],
  'members.collab.hint': ['协调者由独立协调岗实例担任，负责组队、计划与依赖、事件唤醒、成员协调与收口结论；不承接同协同的调查、实现或独立复核。', 'The coordinator is a dedicated coordination-role instance that proposes teams and plans, manages dependencies and events, coordinates members and submits the conclusion. It never takes investigation, implementation or review tasks in the same collaboration.'],
  'members.collab.count': ['{total} 个协同 · 进行中 {active}', '{total} collaborations · {active} active'],
  'members.collab.new': ['新建协同', 'New collaboration'],
  'members.collab.empty': ['还没有协同', 'No collaborations yet'],
  'members.collab.emptyHint': ['为一个目标创建协同并指定专职协调者，由协调者起草初始团队与计划。', 'Create a collaboration for a goal with a dedicated coordinator; the coordinator drafts the initial team and plan.'],
  'members.collab.status.preparing': ['组队中', 'Preparing'],
  'members.collab.status.active': ['进行中', 'Active'],
  'members.collab.status.paused': ['已暂停', 'Paused'],
  'members.collab.status.closed': ['已关闭', 'Closed'],
  'members.collab.change.initial': ['初始计划', 'Initial plan'],
  'members.collab.change.ordinary': ['普通只读调整', 'Ordinary read-only change'],
  'members.collab.change.protected': ['受保护变更', 'Protected change'],
  'members.collab.plan.proposed': ['待采纳', 'Proposed'],
  'members.collab.plan.adopted': ['已采纳', 'Adopted'],
  'members.collab.plan.rejected': ['已拒绝', 'Rejected'],
  'members.collab.plan.revision-requested': ['待生成新修订', 'Awaiting revised plan'],
  'members.collab.plan.superseded': ['已被替代', 'Superseded'],
  'members.collab.plan.result.adopt': ['已采纳', 'adopted the plan'],
  'members.collab.plan.result.revise': ['已登记修改意见', 'requested changes'],
  'members.collab.plan.result.reject': ['已记录不采纳', 'rejected the plan'],
  'members.collab.plan.conflictDecision': ['该计划修订已处理：{actor} 于 {at} {result}。请刷新后查看最新计划。', 'This plan revision is already handled: {actor} {result} at {at}. Refresh to see the latest plan.'],
  'members.collab.task.planned': ['待安排', 'Planned'],
  'members.collab.task.waiting': ['等待前置', 'Waiting on dependencies'],
  'members.collab.task.ready': ['就绪', 'Ready'],
  'members.collab.task.active': ['进行中', 'Active'],
  'members.collab.task.succeeded': ['已完成', 'Succeeded'],
  'members.collab.task.failed': ['失败', 'Failed'],
  'members.collab.cancel.reason': ['取消理由', 'Cancellation reason'],
  'members.collab.cancel.impact': ['取消影响', 'Cancellation impact'],
  'members.collab.budget.pending': ['在飞预留', 'Reserved'],
  'members.collab.budget.reconcile': ['退出或用量待核对', 'Exit or usage needs reconciliation'],
  'members.collab.cancel.required': ['必需任务须由该目标获授权的操作者取消。工作流检查不能通过取消豁免。', 'Only an authorized goal operator can cancel a required task. Workflow checks cannot be waived here.'],
  'members.collab.cancel.record': ['记录取消说明', 'Record cancellation'],
  'members.collab.task.stopped': ['已停止', 'Stopped'],
  'members.collab.task.obsolete': ['已作废', 'Obsolete'],
  'members.collab.event.pending': ['待处理', 'Pending'],
  'members.collab.event.delivered': ['处理中', 'Delivered'],
  'members.collab.event.done': ['已记录', 'Done'],
  'members.collab.suggestion.open': ['待处理', 'Open'],
  'members.collab.suggestion.accepted': ['已接受', 'Accepted'],
  'members.collab.suggestion.rejected': ['已拒绝', 'Rejected'],
  'members.collab.suggestion.reinforce': ['建议增援', 'Reinforce'],
  'members.collab.suggestion.exit': ['建议退出', 'Exit'],
  'members.collab.suggestion.replace': ['建议替换', 'Replace'],
  'members.collab.conclusion.submitted': ['待验收', 'Submitted'],
  'members.collab.conclusion.pending': ['未决', 'Pending'],
  'members.collab.conclusion.suggestion': ['仅建议实验', 'Suggestion only'],
  'members.collab.conclusion.ready': ['可验收', 'Ready'],
  'members.collab.conclusion.accepted': ['已验收', 'Accepted'],
  'members.collab.conclusion.rejected': ['已退回', 'Rejected'],
  'members.collab.form.title': ['协同标题', 'Collaboration title'],
  'members.collab.form.goal': ['所属目标', 'Goal'],
  'members.collab.form.objective': ['协同目标与边界', 'Objective and scope'],
  'members.collab.form.coordinatorRole': ['协调岗位', 'Coordinator role'],
  'members.collab.form.coordinatorName': ['协调者实例名称（可选）', 'Coordinator instance name (optional)'],
  'members.collab.form.autoAdopt': ['允许自动采用普通只读调整（新增/移除只读任务、依赖或优先级调整）', 'Auto-adopt ordinary read-only changes (read-only task additions/removals, dependencies or priority)'],
  'members.collab.form.autoAdoptInitial': ['自动采用初始计划（跳过人工整份采纳）', 'Auto-adopt the initial plan (skip manual whole-plan adoption)'],
  'members.collab.form.autoStart': ['创建后立即自动运行协调者生成初始计划', 'Start the coordinator automatically after creation to draft the initial plan'],
  'members.collab.form.autoWake': ['事件到达时自动唤醒协调者（受控、单并发、受预算限制）', 'Wake the coordinator automatically on events (controlled, single-flight, within budget)'],
  'members.collab.form.autoRun': ['唤醒时自动运行协调者模型（需配置可用模型）', 'Run the coordinator model automatically when woken (requires a configured model)'],
  'members.collab.form.autoDispatch': ['计划采纳/依赖满足后自动把就绪任务转为工单并派发执行', 'Auto-create and dispatch Tickets for ready plan tasks after adoption or dependency completion'],
  'members.collab.form.autoAcceptConclusion': ['结论包提交后自动验收并关闭协同', 'Auto-accept a submitted conclusion and close the collaboration'],
  'members.collab.form.maxRuns': ['协同运行上限（协调者与成员共用）', 'Run limit shared by coordinator and members'],
  'members.collab.form.chooseGoal': ['请选择目标', 'Select a goal'],
  'members.collab.form.chooseRole': ['请选择协调岗位', 'Select a coordinator role'],
  'members.collab.form.create': ['创建协同', 'Create collaboration'],
  'members.collab.created': ['协同 {id} 已创建，协调者已指派', 'Collaboration {id} created with a coordinator'],
  'members.collab.coordinator.title': ['协调者', 'Coordinator'],
  'members.collab.coordinator.none': ['没有协调者实例', 'No coordinator instance'],
  'members.collab.coordinator.unavailable': ['协调者不可用：{reason}。需要协调判断的新安排等待替换或恢复；已采纳的合法工作继续。', 'Coordinator unavailable: {reason}. New arrangements wait for replacement or restoration; adopted work continues.'],
  'members.collab.coordinator.unavailableGeneric': ['协调者当前不可用：需要协调判断的新安排等待替换或恢复；已采纳的合法工作继续。', 'The coordinator is unavailable: new arrangements wait for replacement or restoration; adopted work continues.'],
  'members.collab.coordinator.markUnavailable': ['标记不可用', 'Mark unavailable'],
  'members.collab.coordinator.restore': ['恢复可用', 'Restore'],
  'members.collab.diag.title': ['协作策略与协议诊断', 'Automation policies & protocol diagnostics'],
  'members.collab.diag.hint': ['自动策略、协调者运行记录、执行桥、事件队列与换版归档', 'Auto policies, coordinator runs, bridge, event queue & stale archive'],
  'members.collab.policy.modeManual': ['全人工审批', 'Manual approval'],
  'members.collab.policy.modeGuided': ['常规调整自动', 'Auto read-only'],
  'members.collab.policy.modeAuto': ['全自动推进', 'Full auto'],
  'members.collab.policy.fineGrained': ['展开细粒度策略开关', 'Fine-grained policy switches'],
  'members.collab.messages.protocol': ['消息回执与版本快照', 'Delivery receipts & version snapshot'],
  'members.collab.coordinator.replace': ['替换协调者', 'Replace coordinator'],
  'members.collab.coordinator.unavailableTitle': ['标记协调者不可用', 'Mark coordinator unavailable'],
  'members.collab.coordinator.unavailableReason': ['原因（可选）', 'Reason (optional)'],
  'members.collab.coordinator.replaced': ['协调者已替换为 {id}，交接卡已保留', 'Coordinator replaced with {id}; handoff card preserved'],
  'members.collab.coordinator.unavailableDone': ['协调者状态已更新', 'Coordinator availability updated'],
  'members.collab.coordinator.handoff': ['从 {from} 接手：{reason}', 'Handoff from {from}: {reason}'],
  'members.collab.coordinator.handoffPackage': ['交接包 v{version} · 摘要 {digest}', 'Handoff package v{version} · digest {digest}'],
  'members.collab.coordinator.handoffLegacy': ['此交接来自旧版交接卡，没有可核验的交接包', 'Legacy handoff card; no verifiable package'],
  'members.collab.coordinator.openInstance': ['查看实例', 'Open instance'],
  'members.collab.coordinator.roleLine': ['{name} · v{version} · {status}', '{name} · v{version} · {status}'],
  'members.collab.replace.title': ['替换协调者', 'Replace coordinator'],
  'members.collab.replace.role': ['继任协调岗位', 'Successor coordinator role'],
  'members.collab.replace.name': ['继任实例名称（可选）', 'Successor instance name (optional)'],
  'members.collab.replace.reason': ['替换原因', 'Replacement reason'],
  'members.collab.replace.submit': ['确认替换', 'Replace'],
  'members.collab.status.pause': ['暂停协同', 'Pause collaboration'],
  'members.collab.status.resume': ['恢复协同', 'Resume collaboration'],
  'members.collab.status.pausedDone': ['协同已暂停', 'Collaboration paused'],
  'members.collab.status.resumedDone': ['协同已恢复', 'Collaboration resumed'],
  'members.collab.policy.title': ['协调策略', 'Coordination policy'],
  'members.collab.policy.saved': ['策略已保存', 'Policy saved'],
  'members.collab.plan.title': ['计划与任务', 'Plans and tasks'],
  'members.collab.plan.current': ['当前计划 r{revision}', 'Current plan r{revision}'],
  'members.collab.plan.proposedTitle': ['待采纳计划 r{revision}', 'Proposed plan r{revision}'],
  'members.collab.plan.pendingCount': ['{count} 个待采纳', '{count} proposed'],
  'members.collab.defaultPlan.title': ['初始团队与计划', 'Initial team and plan'],
  'members.collab.defaultPlan.reviseTitle': ['{title}（修订）', '{title} (revision)'],
  'members.collab.defaultPlan.t1.title': ['调查现状与约束', 'Investigate current state and constraints'],
  'members.collab.defaultPlan.t1.description': ['梳理目标相关现状、约束与风险，产出调查结论与证据。', 'Survey the current state, constraints and risks, and produce investigation findings with evidence.'],
  'members.collab.defaultPlan.t1.name': ['调查员', 'Investigator'],
  'members.collab.defaultPlan.t1.outputs': ['调查结论', 'Investigation findings'],
  'members.collab.defaultPlan.t2.title': ['执行与实现', 'Execute and implement'],
  'members.collab.defaultPlan.t2.description': ['按计划完成实现并提交验证证据。', 'Implement the change and provide verification evidence.'],
  'members.collab.defaultPlan.t2.name': ['执行成员', 'Implementer'],
  'members.collab.defaultPlan.t2.outputs': ['改动与验证证据', 'Change and verification evidence'],
  'members.collab.defaultPlan.t3.title': ['独立复核', 'Independent review'],
  'members.collab.defaultPlan.t3.description': ['独立复核实现产物与证据，给出结论。', 'Independently review the implementation and evidence and give a conclusion.'],
  'members.collab.defaultPlan.t3.name': ['审阅员', 'Reviewer'],
  'members.collab.defaultPlan.t3.outputs': ['复核结论', 'Review conclusion'],
  'members.collab.events.wakeReason': ['面板唤醒', 'Panel wakeup'],
  'members.collab.plan.none': ['还没有已采纳计划', 'No adopted plan yet'],
  'members.collab.plan.noneHint': ['协调者需要先起草初始团队与任务计划，经采纳后才会创建成员实例与任务。', 'The coordinator drafts the initial team and task plan; member instances and tasks are created only after adoption.'],
  'members.collab.plan.draftInitial': ['起草初始计划', 'Draft initial plan'],
  'members.collab.plan.revise': ['提出计划修订', 'Propose plan revision'],
  'members.collab.plan.adopt': ['采纳计划', 'Adopt plan'],
  'members.collab.plan.requestChanges': ['要求修改', 'Request changes'],
  'members.collab.plan.requestChangesTitle': ['要求修改计划', 'Request plan changes'],
  'members.collab.plan.requestChangesReason': ['修改理由（必填）', 'Reason (required)'],
  'members.collab.plan.requestChangesSubmit': ['提交修改要求', 'Request changes'],
  'members.collab.plan.requestChangesDone': ['已登记修改意见，等待新的完整计划修订', 'Change request recorded; awaiting a new complete plan revision'],
  'members.collab.plan.requestChangesRequired': ['请填写修改理由', 'Please enter a reason'],
  'members.collab.plan.replyHint': ['群内可回复：采纳 {code} r{revision} / 修改 {code} r{revision}：理由 / 不采纳 {code} r{revision}', 'In the group reply: adopt {code} r{revision} / revise {code} r{revision}: reason / reject {code} r{revision}'],
  'members.collab.plan.reject': ['不采纳', 'Reject plan'],
  'members.collab.plan.adoptedDone': ['计划 r{revision} 已采纳，成员实例与任务已建立', 'Plan r{revision} adopted; member instances and tasks created'],
  'members.collab.plan.replayedDone': ['该计划决定已处理：显示首次生效结果，本次未重复生效。', 'This plan decision was already handled; showing the first applied result without applying it again.'],
  'members.collab.plan.rejectedDone': ['已记录不采纳，保留当前已采纳计划', 'Rejection recorded; the current adopted plan is kept'],
  'members.collab.plan.rejectTitle': ['不采纳计划', 'Reject plan'],
  'members.collab.plan.rejectReason': ['不采纳理由（可选）', 'Reason (optional)'],
  'members.collab.plan.rejectSubmit': ['确认不采纳', 'Reject'],
  'members.collab.plan.summary': ['计划摘要', 'Plan summary'],
  'members.collab.plan.rationale': ['分工与依赖说明', 'Rationale and dependencies'],
  'members.collab.plan.tasks': ['计划任务', 'Plan tasks'],
  'members.collab.plan.newRoles': ['新岗位草案（可选，随计划一起采纳）', 'New role drafts (optional; adopted with the plan)'],
  'members.collab.plan.newRolesUnpublished': ['草案未采纳前不会发布岗位、创建实例或启动执行；计划拒绝后草案保持不可用。', 'Drafts are not published, instantiated, or executed until the plan is adopted; rejecting the plan leaves them unusable.'],
  'members.collab.plan.newRoleReused': ['复用既有岗位/草案', 'Reuses existing role/draft'],
  'members.collab.plan.newRoleCreated': ['新建岗位草案', 'New role draft'],
  'members.collab.plan.newRoleSource': ['来源 {source} · 协调实例 {instance} · Run {run}', 'Source {source} · coordinator instance {instance} · Run {run}'],
  'members.collab.plan.newRoleUsage': ['预计消耗 {usage}', 'Expected usage {usage}'],
  'members.collab.plan.newRoleUsageUnknown': ['未知（未上报）', 'unknown (not reported)'],
  'members.collab.plan.newRoleUsageReported': ['{total} tokens', '{total} tokens'],
  'members.collab.plan.addRole': ['添加新岗位草案', 'Add new role draft'],
  'members.collab.role.name': ['新岗位名称', 'New role name'],
  'members.collab.role.workType': ['工作类型', 'Work type'],
  'members.collab.role.summary': ['一句话描述', 'Summary'],
  'members.collab.role.responsibilities': ['职责', 'Responsibilities'],
  'members.collab.role.prompt': ['提示词', 'Prompt'],
  'members.collab.role.draftOption': ['新岗位草案：{name}', 'New role draft: {name}'],
  'members.collab.role.nameRequired': ['每个新岗位草案都必须填写名称', 'Every new role draft needs a name'],
  'members.collab.plan.addTask': ['添加任务', 'Add task'],
  'members.collab.plan.removeTask': ['移除', 'Remove'],
  'members.collab.plan.propose': ['提出计划', 'Propose plan'],
  'members.collab.plan.proposedDone': ['计划 r{revision} 已提出，等待采纳', 'Plan r{revision} proposed and awaiting adoption'],
  'members.collab.plan.autoAdoptedDone': ['普通只读调整已按策略自动采纳为 r{revision}', 'Ordinary read-only change auto-adopted as r{revision}'],
  'members.collab.plan.editorTitle': ['起草 / 修订计划', 'Draft / revise plan'],
  'members.collab.plan.editorTitleField': ['计划标题', 'Plan title'],
  'members.collab.task.title': ['任务标题', 'Task title'],
  'members.collab.task.description': ['任务说明', 'Description'],
  'members.collab.task.role': ['承接岗位', 'Role'],
  'members.collab.task.instanceName': ['新成员实例名称（可选）', 'New member instance name (optional)'],
  'members.collab.task.depends': ['前置任务 key（逗号分隔，如 t1）', 'Dependency keys (comma-separated, e.g. t1)'],
  'members.collab.task.outputs': ['必需产物（逗号分隔）', 'Required outputs (comma-separated)'],
  'members.collab.task.deps': ['依赖 {deps}', 'Depends on {deps}'],
  'members.collab.task.outputsLine': ['产物：{outputs}', 'Outputs: {outputs}'],
  'members.collab.task.unassigned': ['计划采纳后创建实例', 'Creates an instance on adoption'],
  'members.collab.task.dispatch': ['转为工单', 'Create Ticket'],
  'members.collab.task.openTicket': ['查看工单', 'Open Ticket'],
  'members.collab.task.dispatched': ['已创建工单 {ticket}', 'Ticket {ticket} created'],
  'members.collab.task.dispatchedRun': ['已创建工单 {ticket} 并派发执行', 'Ticket {ticket} created and dispatched'],
  'members.collab.task.dispatchSkipped': ['已创建工单 {ticket}（未派发：{reason}）', 'Ticket {ticket} created (not dispatched: {reason})'],
  'members.collab.task.titleRequired': ['每个任务都必须填写标题并选择岗位', 'Every task needs a title and a role'],
  'members.collab.task.depMissing': ['任务 {key} 依赖了不存在的 key：{dep}', 'Task {key} depends on missing key {dep}'],
  'members.collab.events.title': ['协调事件与唤醒', 'Coordinator events and wakeups'],
  'members.collab.events.none': ['没有协调事件', 'No coordinator events'],
  'members.collab.events.pending': ['待处理 {count} 项', '{count} pending'],
  'members.collab.events.wake': ['唤醒协调者', 'Wake coordinator'],
  'members.collab.events.waking': ['正在处理唤醒 {id}（{count} 项事件）', 'Processing wakeup {id} ({count} events)'],
  'members.collab.events.finish': ['完成唤醒', 'Finish wakeup'],
  'members.collab.events.woke': ['已唤醒协调者 {id}', 'Coordinator woken as {id}'],
  'members.collab.events.wakeDone': ['唤醒已处理完毕', 'Wakeup finished'],
  'members.collab.events.idle': ['空闲不空转：有待处理事件时才能唤醒协调者', 'Idle does not spin: the coordinator can only wake when events are pending'],
  'members.collab.events.runModel': ['由模型处理', 'Run with model'],
  'members.collab.events.modelDone': ['协调者模型已完成（{action}）', 'Coordinator model finished ({action})'],
  'members.collab.events.modelFailed': ['协调者模型运行失败：{error}', 'Coordinator model run failed: {error}'],
  'members.collab.events.modelAction.plan': ['计划提案', 'plan proposal'],
  'members.collab.events.modelAction.note': ['协调说明', 'note'],
  'members.collab.events.modelAction.conclusion': ['结论包', 'conclusion'],
  'members.collab.events.modelAction.invalid': ['无效输出', 'invalid output'],
  'members.collab.events.modelAction.failed': ['失败', 'failed'],
  'members.collab.events.modelAction.late': ['迟到结果已归档（未应用）', 'late result archived (not applied)'],
  'members.collab.event.unknown': ['事件：{kind}', 'Event: {kind}'],
  'members.collab.event.collaboration.created': ['创建协同', 'Collaboration created'],
  'members.collab.event.coordinator.assigned': ['指派协调者', 'Coordinator assigned'],
  'members.collab.event.coordinator.unavailable': ['协调者不可用', 'Coordinator unavailable'],
  'members.collab.event.coordinator.available': ['协调者恢复可用', 'Coordinator restored'],
  'members.collab.event.coordinator.replaced': ['替换协调者', 'Coordinator replaced'],
  'members.collab.event.policy.updated': ['更新协调策略', 'Policy updated'],
  'members.collab.event.plan.proposed': ['提出计划', 'Plan proposed'],
  'members.collab.event.plan.adopted': ['采纳计划', 'Plan adopted'],
  'members.collab.event.plan.rejected': ['拒绝计划', 'Plan rejected'],
  'members.collab.observation.title': ['计划观察', 'Plan observation'],
  'members.collab.observation.rounds': ['观察轮次 {count}/{threshold}', 'Observation {count}/{threshold}'],
  'members.collab.observation.promptOnly': ['仅提示', 'Prompt only'],
  'members.collab.observation.notAuthorized': ['不构成授权，不自动采纳', 'does not authorize or auto-adopt'],
  'members.collab.observation.status.observing': ['观察中', 'Observing'],
  'members.collab.observation.status.prompted': ['待读提示', 'Prompt pending'],
  'members.collab.observation.status.read': ['已读', 'Read'],
  'members.collab.observation.status.ignored': ['已忽略', 'Ignored'],
  'members.collab.observation.status.timedOut': ['已超时', 'Timed out'],
  'members.collab.observation.status.closed': ['已失效', 'Closed'],
  'members.collab.observation.markRead': ['已读', 'Mark read'],
  'members.collab.observation.ignore': ['忽略提示', 'Ignore prompt'],
  'members.collab.observation.markReadAria': ['标记提示已读（仅提示，不授权，不自动采纳，不采纳计划）', 'Mark prompt as read (prompt only; does not authorize or adopt the plan)'],
  'members.collab.observation.ignoreAria': ['忽略提示（仅提示，不授权，不自动采纳，不采纳计划）', 'Ignore prompt (prompt only; does not authorize or adopt the plan)'],
  'members.collab.observation.diffTitle': ['修订差异', 'Revision differences'],
  'members.collab.observation.added': ['新增任务', 'Added tasks'],
  'members.collab.observation.removed': ['移除任务', 'Removed tasks'],
  'members.collab.observation.dependencyChanges': ['依赖变化', 'Dependency changes'],
  'members.collab.observation.dependencyLine': ['{id} {title}：新增 {added}；移除 {removed}', '{id} {title}: added {added}; removed {removed}'],
  'members.collab.observation.scope': ['范围说明', 'Scope'],
  'members.collab.observation.scopeClass': ['类别 {from} → {to}', 'Class {from} → {to}'],
  'members.collab.observation.scopeFields': ['标题{title} · 摘要{summary} · 理由{rationale}', 'title {title} · summary {summary} · rationale {rationale}'],
  'members.collab.observation.changed': ['已变化', 'changed'],
  'members.collab.observation.unchanged': ['未变化', 'unchanged'],
  'members.collab.observation.none': ['无', 'None'],
  'members.collab.observation.impactTitle': ['影响摘要', 'Impact summary'],
  'members.collab.observation.affected': ['受影响任务：{items}', 'Affected tasks: {items}'],
  'members.collab.observation.impactAdded': ['新增任务：{items}', 'Added tasks: {items}'],
  'members.collab.observation.waiting': ['等待任务：{items}', 'Waiting tasks: {items}'],
  'members.collab.event.plan.observation': ['计划观察提示', 'Plan observation prompt'],
  'members.collab.event.task.updated': ['更新任务状态', 'Task updated'],
  'members.collab.event.task.succeeded': ['任务完成', 'Task succeeded'],
  'members.collab.event.task.failed': ['任务失败', 'Task failed'],
  'members.collab.event.task.stopped': ['任务停止', 'Task stopped'],
  'members.collab.event.member.message': ['成员直接交流', 'Member message'],
  'members.collab.event.member.message-resolved': ['成员交流已解决', 'Message resolved'],
  'members.collab.event.plan.adoption-cleared': ['清除未完成采纳', 'Adoption cleared'],
  'members.collab.event.coordinator.run.requested': ['请求协调者模型处理', 'Coordinator run requested'],
  'members.collab.event.coordinator.run-failed': ['协调者模型运行失败', 'Coordinator run failed'],
  'members.collab.event.member.suggestion': ['成员建议', 'Member suggestion'],
  'members.collab.event.member.suggestion-resolved': ['处理成员建议', 'Suggestion resolved'],
  'members.collab.event.coordinator.woke': ['协调者被唤醒', 'Coordinator woken'],
  'members.collab.event.coordinator.wakeup-done': ['协调者唤醒完成', 'Wakeup finished'],
  'members.collab.event.conclusion.submitted': ['提交结论包', 'Conclusion submitted'],
  'members.collab.event.conclusion.accepted': ['接受结论包', 'Conclusion accepted'],
  'members.collab.event.conclusion.rejected': ['退回结论包', 'Conclusion rejected'],
  'members.collab.event.conclusion.not-ready': ['结论未就绪：保持未决/建议', 'Conclusion not ready: kept pending/suggestion'],
  'members.collab.event.conclusion.evidence-stale': ['证据失效：旧引用不能支撑验收', 'Evidence stale: old references cannot support acceptance'],
  'members.collab.event.collaboration.paused': ['暂停协同', 'Collaboration paused'],
  'members.collab.event.collaboration.active': ['协同进行中', 'Collaboration resumed'],
  'members.collab.event.collaboration.closed': ['关闭协同', 'Collaboration closed'],
  'members.collab.event.collaboration.preparing': ['协同准备中', 'Collaboration preparing'],
  'members.collab.event.workflow.node.succeeded': ['工作流节点完成', 'Workflow node succeeded'],
  'members.collab.event.workflow.node.failed': ['工作流节点失败', 'Workflow node failed'],
  'members.collab.event.workflow.node.waiting-human': ['工作流节点需人决定', 'Workflow node waiting for human'],
  'members.collab.event.workflow.node.waiting-external': ['工作流节点等待外部', 'Workflow node waiting externally'],
  'members.collab.event.workflow.delivery': ['工作流交付', 'Workflow delivery'],
  'members.collab.event.workflow.goal.completed': ['目标完成', 'Goal completed'],
  'members.collab.run.title': ['协调者运行与用量', 'Coordinator runs & usage'],
  'members.collab.run.none': ['还没有协调者运行记录', 'No coordinator runs yet'],
  'members.collab.run.running': ['运行中', 'Running'],
  'members.collab.run.succeeded': ['已完成', 'Succeeded'],
  'members.collab.run.failed': ['失败', 'Failed'],
  'members.collab.run.tokens': ['{tokens} tokens', '{tokens} tokens'],
  'members.collab.budget.line': ['用量：{tokens} tokens · 运行 {runs}{maxRuns}', 'Usage: {tokens} tokens · {runs}{maxRuns} runs'],
  'members.collab.budget.unknown': ['未设置', 'not set'],
  'members.collab.task.instanceTask': ['实例任务 {id}', 'Instance task {id}'],
  'members.collab.suggestions.title': ['成员建议', 'Member suggestions'],
  'members.collab.messages.title': ['成员交流', 'Member communication'],
  'members.collab.messages.none': ['还没有交流记录；成员可直接观察、提问、回答或报告冲突，不经过协调者转发', 'No messages yet; members can share observations, questions, answers or conflicts directly without the coordinator forwarding'],
  'members.collab.messages.add': ['发言 / 提问', 'Say / ask'],
  'members.collab.messages.addTitle': ['成员直接交流', 'Direct member communication'],
  'members.collab.messages.from': ['发言人', 'From'],
  'members.collab.messages.fromOperator': ['操作者 / 不指定', 'Operator / unspecified'],
  'members.collab.messages.kind': ['类型', 'Kind'],
  'members.collab.messages.task': ['关联任务（可选）', 'Linked task (optional)'],
  'members.collab.messages.taskNone': ['不关联任务', 'No task'],
  'members.collab.messages.body': ['内容', 'Message'],
  'members.collab.messages.submit': ['发送', 'Send'],
  'members.collab.messages.sent': ['交流内容已记录', 'Message recorded'],
  'members.collab.messages.observation': ['观察', 'Observation'],
  'members.collab.messages.question': ['提问', 'Question'],
  'members.collab.messages.answer': ['回答', 'Answer'],
  'members.collab.messages.conflict': ['冲突', 'Conflict'],
  'members.collab.messages.note': ['说明', 'Note'],
  'members.collab.messages.status.open': ['待解决', 'Open'],
  'members.collab.messages.status.resolved': ['已解决', 'Resolved'],
  'members.collab.messages.status.recorded': ['已记录', 'Recorded'],
  'members.collab.messages.resolve': ['标记已解决', 'Mark resolved'],
  'members.collab.messages.resolved': ['交流已标记为已解决', 'Message marked resolved'],
  'members.collab.messages.status.replied': ['已回应', 'Replied'],
  'members.collab.messages.recipient': ['接收实例（可选，定向）', 'Recipient instance (optional, targeted)'],
  'members.collab.messages.recipientNone': ['不指定', 'Unspecified'],
  'members.collab.messages.to': ['接收实例', 'Recipient'],
  'members.collab.messages.taskShort': ['任务', 'Task'],
  'members.collab.messages.expectedAction': ['期望动作', 'Expected action'],
  'members.collab.messages.expectedActionHint': ['可选：期望接收实例完成的动作', 'Optional: action expected from the recipient'],
  'members.collab.messages.evidence': ['证据引用', 'Evidence references'],
  'members.collab.messages.evidencePlaceholder': ['每行一个，或逗号分隔', 'One per line or comma separated'],
  'members.collab.messages.snapshot': ['版本快照', 'Version snapshot'],
  'members.collab.messages.snapshotHint': ['发送时自动记录序号、计划修订与任务快照', 'Automatically records message seq, plan revision and task snapshot on send'],
  'members.collab.messages.reply': ['回应', 'Reply'],
  'members.collab.messages.replyTitle': ['回应定向消息', 'Reply to targeted message'],
  'members.collab.messages.replyTo': ['关联原消息', 'In reply to'],
  'members.collab.messages.replies': ['回应', 'Replies'],
  'members.collab.messages.replyEvidence': ['回应证据引用', 'Reply evidence references'],
  'members.collab.messages.replyEvidenceRequired': ['回应定向消息必须填写证据引用', 'A reply to a targeted message requires evidence references'],
  'members.collab.messages.replyResult': ['期望动作结果', 'Action result'],
  'members.collab.messages.replyResultPlaceholder': ['说明期望动作完成情况', 'Describe the outcome of the expected action'],
  'members.collab.messages.replyResultRequired': ['该消息期望动作需要填写结果', 'This message expects an action result'],
  'members.collab.messages.replyResolved': ['同时标记原消息已解决', 'Also mark the original message resolved'],
  'members.collab.messages.replySent': ['回应已发送并关联原消息', 'Reply sent and linked to the original message'],
  'members.collab.messages.actionResult': ['动作结果', 'Action result'],
  'members.collab.messages.receipts': ['回执', 'Receipts'],
  'members.collab.messages.receipt.delivered': ['已投递', 'Delivered'],
  'members.collab.messages.receipt.read': ['已读', 'Read'],
  'members.collab.messages.receipt.replied': ['已回应', 'Replied'],
  'members.collab.messages.receipt.resolved': ['已解决', 'Resolved'],
  'members.collab.messages.delivery.delivered': ['投递成功', 'Delivered'],
  'members.collab.messages.delivery.pending': ['待投递', 'Pending'],
  'members.collab.messages.delivery.failed': ['投递失败', 'Delivery failed'],
  'members.collab.messages.receiptPending': ['未发生', 'not yet'],
  'members.collab.messages.markRead': ['标记已读', 'Mark read'],
  'members.collab.messages.readDone': ['{instance} 已标记已读', '{instance} marked read'],
  'members.collab.messages.retry': ['重试投递', 'Retry delivery'],
  'members.collab.messages.retryDone': ['已重试投递 {message} → {instance}', 'Retried delivery {message} → {instance}'],
  'members.collab.messages.retryFailed': ['重试仍失败：{error}', 'Retry still failed: {error}'],
  'members.collab.messages.gaps': ['缺失序号区间', 'Missing seq ranges'],
  'members.collab.messages.backfill': ['补读', 'Backfill'],
  'members.collab.messages.backfillDone': ['已补读 {from}–{to}：返回 {count} 条；剩余缺失 {missing}', 'Backfilled {from}–{to}: {count} message(s); still missing {missing}'],
  'members.collab.messages.backfillNone': ['无', 'none'],
  'members.collab.messages.collapse': ['收起', 'Collapse'],
  'members.collab.messages.expand': ['展开全文', 'Show full message'],
  'members.collab.messages.truncated': ['已截断', 'Truncated'],
  'members.collab.messages.truncatedNotice': ['已截断：此处仅为摘要预览，非完整原文', 'Truncated: summary preview only, not the full original'],
  'members.collab.messages.legacyUnverified': ['历史消息未留存完整原文标记，无法确认或恢复完整原文', 'Legacy message has no full-original marker; the full original cannot be confirmed or restored'],
  'members.collab.messages.viewOriginal': ['查看原文', 'View original'],
  'members.collab.messages.bodyTitle': ['消息原文', 'Message original'],
  'members.collab.messages.bodyClose': ['关闭', 'Close'],
  'members.collab.messages.bodyLoading': ['原文加载中…', 'Loading original…'],
  'members.collab.messages.bodyLoadMore': ['加载更多', 'Load more'],
  'members.collab.messages.bodyDone': ['已到末尾', 'End of original'],
  'members.collab.messages.bodyLoadFailed': ['原文加载失败', 'Failed to load original'],
  'members.collab.messages.bodyRetry': ['重试', 'Retry'],
  'members.collab.messages.bodyRef': ['原文引用', 'Original reference'],
  'members.collab.messages.bodyComplete': ['完整原文', 'Full original'],
  'members.collab.messages.bodyPartial': ['已加载部分原文', 'Partially loaded original'],
  'members.collab.messages.bodyProgress': ['已加载 {chars} / {total} 字符', 'Loaded {chars} / {total} chars'],
  'members.collab.claims.evidenceRejected': ['拒绝作为通过证据', 'Rejected as passing evidence'],
  'members.collab.evidence.reason.evidence.missing': ['原件缺失', 'Original missing'],
  'members.collab.evidence.reason.evidence.unreadable': ['原件不可读', 'Original unreadable'],
  'members.collab.evidence.reason.evidence.size-mismatch': ['原件大小不符', 'Original size mismatch'],
  'members.collab.evidence.reason.evidence.digest-mismatch': ['原件摘要不符', 'Original digest mismatch'],
  'members.collab.evidence.reason.evidence.truncated': ['原文被截断或未留存完整原文', 'Original truncated or not stored in full'],
  'members.collab.evidence.reason.evidence.unbound': ['证据未绑定有效原件', 'Evidence not bound to a valid original'],
  'members.collab.evidence.reason.evidence.stale': ['原件已变更或失效', 'Original changed or stale'],
  'members.collab.evidence.reason.evidence.binding-mismatch': ['绑定与原件不一致', 'Binding does not match original'],
  'members.collab.evidence.reason.evidence.artifact-missing': ['原件缺失', 'Original missing'],
  'members.collab.conclusion.rejectionHistory': ['拒绝通过历史', 'Rejection history'],
  'members.collab.conclusion.rejectedByEvidence': ['拒绝作为通过证据，不降级为通过，历史保留', 'Rejected as passing evidence; not downgraded to pass; history retained'],
  'members.collab.suggestions.none': ['没有成员建议', 'No suggestions'],
  'members.collab.suggestions.add': ['提出建议', 'Add suggestion'],
  'members.collab.suggestions.addTitle': ['向协调者提出建议', 'Suggest to coordinator'],
  'members.collab.suggestions.member': ['提出成员（可选）', 'From member (optional)'],
  'members.collab.suggestions.memberNone': ['操作者 / 不指定成员', 'Operator / unspecified'],
  'members.collab.suggestions.kind': ['建议类型', 'Suggestion kind'],
  'members.collab.suggestions.note': ['建议内容', 'Suggestion'],
  'members.collab.suggestions.submit': ['提交建议', 'Submit suggestion'],
  'members.collab.suggestions.added': ['建议已提交并进入协调事件队列', 'Suggestion submitted to the coordinator event queue'],
  'members.collab.suggestions.accept': ['接受', 'Accept'],
  'members.collab.suggestions.reject': ['拒绝', 'Reject'],
  'members.collab.suggestions.resolved': ['建议已处理', 'Suggestion resolved'],
  'members.collab.conclusion.title': ['结论包', 'Conclusion package'],
  'members.collab.conclusion.none': ['还没有结论包', 'No conclusion yet'],
  'members.collab.conclusion.submit': ['提交结论包', 'Submit conclusion'],
  'members.collab.conclusion.submitTitle': ['提交结论包', 'Submit conclusion package'],
  'members.collab.conclusion.summary': ['结论摘要', 'Summary'],
  'members.collab.conclusion.confirmed': ['已确认结论（每行一条）', 'Confirmed findings (one per line)'],
  'members.collab.conclusion.counterEvidence': ['反证与边界（每行一条）', 'Counter-evidence and limits (one per line)'],
  'members.collab.conclusion.openQuestions': ['未决问题（每行一条）', 'Open questions (one per line)'],
  'members.collab.conclusion.evidence': ['证据引用（逗号或换行分隔）', 'Evidence references (comma or line separated)'],
  'members.collab.conclusion.designChoices': ['设计选择（每行一条）', 'Design choices (one per line)'],
  'members.collab.conclusion.impact': ['影响范围（每行一条）', 'Impact (one per line)'],
  'members.collab.conclusion.verification': ['验证方法（每行一条）', 'Verification methods (one per line)'],
  'members.collab.conclusion.nextSteps': ['后继任务（每行一条）', 'Next steps (one per line)'],
  'members.collab.conclusion.deliverables': ['必需产物交付（每行：任务ID | 产物 | 证据引用；证据用 ticket:<任务工单> 或 artifact:<文件>）', 'Required-output deliverables (one per line: taskId | output | evidenceRef; use ticket:<task ticket> or artifact:<file>)'],
  'members.collab.conclusion.problems': ['待解决问题（每行一条；调查交接）', 'Problems (one per line; investigation handoff)'],
  'members.collab.conclusion.options': ['备选方案（每行一条；调查交接）', 'Options (one per line; investigation handoff)'],
  'members.collab.conclusion.acIds': ['涉及 AC（逗号或换行分隔；设计交接）', 'Affected ACs (comma or line separated; design handoff)'],
  'members.collab.conclusion.risks': ['风险（每行一条；设计交接）', 'Risks (one per line; design handoff)'],
  'members.collab.conclusion.steps': ['实施步骤（每行一条；设计交接）', 'Implementation steps (one per line; design handoff)'],
  'members.collab.conclusion.submittedDone': ['结论包已提交，等待验收', 'Conclusion submitted and awaiting acceptance'],
  'members.collab.conclusion.accept': ['接受结论并收口', 'Accept and close'],
  'members.collab.conclusion.reject': ['退回结论包', 'Reject conclusion'],
  'members.collab.conclusion.acceptedDone': ['结论已接受，协同已关闭', 'Conclusion accepted; collaboration closed'],
  'members.collab.conclusion.rejectedDone': ['结论包已退回，协同继续', 'Conclusion rejected; collaboration continues'],
  'members.collab.conclusion.closed': ['协同已关闭，历史与结论只读保留', 'Collaboration is closed; history and conclusion remain read-only'],
  'members.collab.conclusion.summaryRequired': ['请填写结论摘要', 'Enter a conclusion summary'],
  'members.collab.conclusion.claims': ['结构化主张（每行：类型 | 主张 | 关联假设ID | 验证责任方 | 证据引用 | SHA-256 | 字节数 | 记录时间 | 所属目标；类型：observation/hypothesis/verified/counter-evidence/unknown；也可每行一条 JSON 对象）', 'Structured claims (one per line: kind | text | relatedIds | verifier role | evidence refs | SHA-256 | bytes | recordedAt | goalId; kind: observation/hypothesis/verified/counter-evidence/unknown; or one JSON object per line)'],
  'members.collab.messages.claims': ['结构化主张（每行：类型 | 主张 | 关联假设ID | 验证责任方 | 证据引用 | SHA-256 | 字节数 | 记录时间 | 所属目标；也可每行一条 JSON 对象）', 'Structured claims (one per line: kind | text | relatedIds | verifier role | evidence refs | SHA-256 | bytes | recordedAt | goalId; or one JSON object per line)'],
  'members.collab.claims.heading': ['主张与证据绑定', 'Claims and evidence bindings'],
  'members.collab.claims.none': ['尚无结构化主张', 'No structured claims yet'],
  'members.collab.claims.kind.observation': ['观察', 'Observation'],
  'members.collab.claims.kind.hypothesis': ['假设', 'Hypothesis'],
  'members.collab.claims.kind.verified': ['已证实', 'Verified'],
  'members.collab.claims.kind.counter-evidence': ['反证', 'Counter-evidence'],
  'members.collab.claims.kind.unknown': ['未知', 'Unknown'],
  'members.collab.claims.sources': ['来源', 'Sources'],
  'members.collab.claims.verifier': ['验证责任方', 'Verification owner'],
  'members.collab.claims.target': ['所属目标', 'Target goal'],
  'members.collab.claims.artifact': ['原件版本', 'Artifact version'],
  'members.collab.claims.digest': ['数据摘要', 'SHA-256 digest'],
  'members.collab.claims.bytes': ['字节数', 'Bytes'],
  'members.collab.claims.recordedAt': ['记录时间', 'Recorded at'],
  'members.collab.claims.bindingState': ['绑定状态', 'Binding state'],
  'members.collab.claims.related': ['关联主张', 'Related claims'],
  'members.collab.claims.binding.valid': ['有效', 'Valid'],
  'members.collab.claims.binding.stale': ['原件已变更 · 证据已失效', 'Artifact changed · evidence stale'],
  'members.collab.claims.binding.missing': ['原件缺失 · 证据已失效', 'Artifact missing · evidence stale'],
  'members.collab.claims.binding.unbound': ['未绑定版本', 'Unbound version'],
  'members.collab.claims.evaluation': ['结论校验（验证台账独立裁决）', 'Conclusion check (independent verification ledger)'],
  'members.collab.claims.blockers': ['未通过原因', 'Blocking reasons'],
  'members.collab.claims.acResults': ['逐项验证结果', 'Per-AC verification'],
  'members.collab.claims.notAutoAccept': ['缺少实验或有效证据支持的共识保持未决或建议，不可自动验收、不关闭协同。', 'Consensus without experiment or valid evidence stays pending or suggestion; it is never auto-accepted and does not close the collaboration.'],
  'members.collab.claims.suggestions': ['建议实验', 'Suggested experiments'],
  'members.collab.claims.suggestion.hypothesis': ['待区分假设', 'Hypothesis to distinguish'],
  'members.collab.claims.suggestion.experiment': ['建议实验/观察方法', 'Suggested experiment / observation'],
  'members.collab.claims.suggestion.expected': ['预期可区分结果', 'Expected distinguishing result'],
  'members.collab.claims.suggestion.owner': ['责任方', 'Owner'],
  'members.collab.claims.suggestionNone': ['尚无实验建议', 'No experiment suggestions yet'],
  'members.collab.claims.ledger.outcome': ['台账结果', 'Ledger outcome'],
  'members.collab.claims.ledger.passed': ['通过', 'Passed'],
  'members.collab.claims.ledger.failed': ['失败', 'Failed'],
  'members.collab.claims.ledger.blocked': ['阻塞', 'Blocked'],
  'members.collab.claims.ledger.unverified': ['未验证', 'Unverified'],
  'members.collab.claims.ledger.incomplete': ['未完成', 'Incomplete'],
  'members.collab.claims.ledger.conflict': ['冲突', 'Conflict'],
  'members.collab.claims.ledger.accepted-with-exceptions': ['带例外验收', 'Accepted with exceptions'],
  'members.collab.claims.ledger.not-run': ['未运行', 'Not run'],
  'members.collab.claims.staleNotified': ['结论尚未就绪：保持未决/建议，未验收也未关闭协同', 'Conclusion not ready: kept pending/suggestion; not accepted and collaboration remains open'],
  'members.collab.readonly': ['协同已关闭，不能继续修改', 'The collaboration is closed and read-only'],
  'members.collab.wait.title': ['等待链', 'Wait cycles'],
  'members.collab.wait.empty': ['当前没有互相等待的运行任务或成员', 'No running tasks or members are mutually waiting'],
  'members.collab.wait.hint': ['等待链只依据内部持久事实判定：计划依赖未完成、成员请求尚未回应。双方共同未完成，不归责单一成员；外部系统等待未知时不推断为互等。', 'Wait cycles use persisted internal facts only: unfinished plan dependencies and unanswered member requests. Both sides are incomplete; no single member is blamed. External waits that cannot be confirmed are not inferred as mutual.'],
  'members.collab.wait.reason.dependency': ['依赖等待', 'Dependency wait'],
  'members.collab.wait.reason.response': ['回应等待', 'Response wait'],
  'members.collab.wait.edge': ['{from} 等待 {to}：{reason}', '{from} waits on {to}: {reason}'],
  'members.collab.wait.action.cancel_wait': ['取消等待', 'Cancel wait'],
  'members.collab.wait.action.reassign': ['改派', 'Reassign'],
  'members.collab.wait.action.break_dependency': ['打破依赖', 'Break dependency'],
  'members.collab.wait.action.terminate': ['终止任务', 'Terminate task'],
  'members.collab.wait.reasonLabel': ['解除理由（必填）', 'Resolution reason (required)'],
  'members.collab.wait.reasonRequired': ['请填写解除理由', 'Enter a resolution reason'],
  'members.collab.wait.submit': ['确认解除', 'Resolve'],
  'members.collab.wait.resolved': ['等待链已解除，恢复事件已记录', 'Wait cycle resolved and recovery event recorded'],
  'members.collab.wait.conflict': ['等待链已变化或已被解除，请核对最新状态后重试', 'The wait cycle changed or was already resolved; reload and try again'],
  'members.collab.wait.disabled': ['当前不可执行：{action}', 'Currently unavailable: {action}'],
  'members.collab.wait.blocked': ['等待链未解除，唤醒与派发已暂停', 'Wait cycle present; wake and dispatch are paused'],
  'members.collab.wait.task': ['涉及任务', 'Task'],
  'members.collab.wait.target': ['目标实例 ID', 'Target instance ID'],
  'members.collab.wait.message': ['等待中的请求', 'Pending request'],
  'members.collab.wait.dependency': ['被依赖任务', 'Blocking task'],
  'members.collab.wait.confirmBreak': ['我确认通过计划修订移除该依赖', 'I confirm removing this dependency via plan revision'],
  'members.collab.wait.receipt': ['已记录决定 {id} · 操作者 {operator} · {time} · {action}', 'Decision {id} recorded · operator {operator} · {time} · {action}'],
  'members.collab.wait.receiptReason': ['理由：{reason}', 'Reason: {reason}'],
  'members.collab.wait.operator': ['操作者', 'Operator'],
})

const COLLAB_STATUS_TONE = { preparing: 'info', active: 'outline', paused: 'warning', closed: 'quiet' }
const PLAN_STATUS_TONE = { proposed: 'info', adopted: 'outline', rejected: 'warning', 'revision-requested': 'warning', superseded: 'quiet' }
const CHANGE_TONE = { initial: 'outline', ordinary: 'info', protected: 'warning' }
const TASK_STATUS_TONE = { planned: 'quiet', waiting: 'warning', ready: 'outline', active: 'info', succeeded: 'outline', failed: 'warning', stopped: 'quiet', obsolete: 'quiet' }
const TASK_STATUSES = ['planned', 'waiting', 'ready', 'active', 'succeeded', 'failed', 'stopped', 'obsolete']
const SUGGESTION_KINDS = ['reinforce', 'exit', 'replace']
const EVENT_KINDS = ['collaboration.created', 'coordinator.assigned', 'coordinator.unavailable', 'coordinator.available',
  'coordinator.replaced', 'policy.updated', 'plan.proposed', 'plan.adopted', 'plan.rejected', 'plan.observation', 'task.updated',
  'task.succeeded', 'task.failed', 'task.stopped', 'member.message', 'member.suggestion', 'member.suggestion-resolved', 'coordinator.woke',
  'coordinator.wakeup-done', 'conclusion.submitted', 'conclusion.accepted', 'conclusion.rejected',
  'conclusion.evidence-stale', 'conclusion.not-ready',
  'collaboration.preparing', 'collaboration.active', 'collaboration.paused', 'collaboration.closed',
  'member.message-resolved', 'plan.adoption-cleared', 'coordinator.run.requested', 'coordinator.run-failed',
  'workflow.node.succeeded', 'workflow.node.failed', 'workflow.node.waiting-human', 'workflow.node.waiting-external',
  'workflow.delivery', 'workflow.goal.completed']

const listOf = value => String(value ?? '').split(/[\n,，、]+/).map(item => item.trim()).filter(Boolean)
const depList = value => String(value ?? '').split(/[\s,，、]+/).map(item => item.trim()).filter(Boolean)
const errText = error => error instanceof Error ? error.message : String(error ?? '')

const claimWithDefaults = (claim, defaultGoalId) => {
  const goalId = String(defaultGoalId ?? '').trim()
  const next = { ...claim }
  if (goalId && !next.target) next.target = goalId
  if (Array.isArray(next.evidence)) {
    next.evidence = next.evidence.map(item => {
      const binding = typeof item === 'string' ? { ref: item } : (item && typeof item === 'object' ? { ...item } : item)
      if (binding && typeof binding === 'object' && goalId && !binding.goalId) binding.goalId = goalId
      return binding
    })
  }
  return next
}

/**
 * Parse structured claim lines:
 * kind | text | relatedIds | verifierRole | evidenceRefs | sha256 | bytes | recordedAt | goalId
 * or a JSON object per line. The bound artifact fields map onto the first/only evidence reference.
 */
const parseClaimsInput = (value, defaultGoalId = '') => String(value ?? '').split(/\r?\n/u).map(line => line.trim()).filter(Boolean).flatMap(line => {
  if (line.startsWith('{')) {
    try {
      const parsed = JSON.parse(line)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? [claimWithDefaults(parsed, defaultGoalId)] : []
    } catch { return [] }
  }
  const parts = line.split('|').map(part => part.trim())
  const [kind = '', text = '', related = '', verifierRole = '', refs = '', sha256 = '', bytes = '', recordedAt = '', goalId = ''] = parts
  if (!kind || !text) return []
  const relatedIds = listOf(related)
  const evidenceRefs = listOf(refs)
  const resolvedGoal = goalId || String(defaultGoalId ?? '').trim()
  const parsedBytes = Number(bytes)
  const evidence = evidenceRefs.map(ref => ({
    ref,
    ...(sha256 ? { sha256 } : {}),
    ...(bytes && Number.isFinite(parsedBytes) && parsedBytes > 0 ? { bytes: parsedBytes } : {}),
    ...(recordedAt ? { recordedAt } : {}),
    ...(resolvedGoal ? { goalId: resolvedGoal } : {}),
  }))
  return [claimWithDefaults({
    kind: kind.toLowerCase(), text,
    ...(relatedIds.length ? { relatedIds } : {}),
    ...(verifierRole ? { verifierRole } : {}),
    ...(resolvedGoal ? { target: resolvedGoal } : {}),
    ...(evidence.length ? { evidence } : {}),
  }, resolvedGoal)]
})

/** Read-only claims + bindings + ledger evaluation projection shared by messages and conclusion cards. */
function ClaimsBlock({ t, claims, evaluation = null, evidenceBindings = [] }) {
  const kindLabel = kind => pt(t, `members.collab.claims.kind.${kind}`)
  const stateLabel = state => pt(t, `members.collab.claims.binding.${state}`)
  const reasonText = code => code
    ? `${pt(t, 'members.collab.claims.evidenceRejected')}: ${PAGE_TEXT[`members.collab.evidence.reason.${code}`] ? pt(t, `members.collab.evidence.reason.${code}`) : code}`
    : ''
  const itemList = Array.isArray(claims) ? claims : []
  return <div className="sa-claims" data-claims={itemList.length}>
    {evaluation ? <div role="status" aria-live="polite" className="sa-plan-card" data-evaluation-status={evaluation.status}>
      <div className="sa-plan-task-head">
        <span className="sa-hint">{pt(t, 'members.collab.claims.evaluation')}</span>
        <Tag tone={evaluation.status === 'ready' ? 'outline' : evaluation.status === 'suggestion' ? 'warning' : 'info'}>
          {pt(t, `members.collab.conclusion.${evaluation.status}`)}
        </Tag>
        <Tag tone="quiet">{pt(t, 'members.collab.claims.ledger.outcome')}: {pt(t, `members.collab.claims.ledger.${evaluation.ledger?.outcome ?? 'unverified'}`)}</Tag>
      </div>
      {evaluation.ready ? null : <p className="sa-hint">{pt(t, 'members.collab.claims.notAutoAccept')}</p>}
      {evaluation.blockers?.length ? <div>
        <span className="sa-hint">{pt(t, 'members.collab.claims.blockers')}:</span>
        <ul className="sa-list">{evaluation.blockers.map((blocker, index) => <li key={`${blocker.code}-${index}`} className="sa-hint">
          {blocker.code}{blocker.acId ? ` · ${blocker.acId}` : ''}{blocker.ref ? ` · ${blocker.ref}` : ''}{blocker.state ? ` · ${blocker.state}` : ''}
          {blocker.reasonCode ? <span data-reason-code={blocker.reasonCode}> · {reasonText(blocker.reasonCode)}</span> : null}
        </li>)}</ul>
      </div> : null}
      {evaluation.acs?.length ? <div>
        <span className="sa-hint">{pt(t, 'members.collab.claims.acResults')}:</span>
        <ul className="sa-list">{evaluation.acs.map(ac => <li key={ac.acId} className="sa-hint" data-ac-id={ac.acId} data-ac-state={ac.state}>
          <span className="sa-mono">{ac.acId}</span> · {ac.state} · {ac.validity}{ac.reason ? ` · ${ac.reason}` : ''}
          {ac.evidenceProblems?.length ? <ul className="sa-list">{ac.evidenceProblems.map((problem, index) => <li key={`${problem.ref}-${index}`} data-reason-code={problem.reasonCode}>
            <span className="sa-mono" style={{ overflowWrap: 'anywhere' }}>{problem.ref}</span> · {reasonText(problem.reasonCode)}
          </li>)}</ul> : null}
        </li>)}</ul>
      </div> : null}
      <div>
        <span className="sa-hint">{pt(t, 'members.collab.claims.suggestions')}:</span>
        {evaluation.suggestions?.length ? <ul className="sa-list">{evaluation.suggestions.map((suggestion, index) => <li key={`${suggestion.hypothesis}-${index}`} className="sa-plan-task">
          <dl style={{ margin: 0, overflowWrap: 'anywhere' }}>
            <dt className="sa-hint">{pt(t, 'members.collab.claims.suggestion.hypothesis')}</dt><dd>{suggestion.hypothesis}</dd>
            <dt className="sa-hint">{pt(t, 'members.collab.claims.suggestion.experiment')}</dt><dd>{suggestion.experiment}</dd>
            <dt className="sa-hint">{pt(t, 'members.collab.claims.suggestion.expected')}</dt><dd>{suggestion.expected}</dd>
            <dt className="sa-hint">{pt(t, 'members.collab.claims.suggestion.owner')}</dt><dd>{suggestion.owner}</dd>
          </dl>
        </li>)}</ul> : <p className="sa-hint">{pt(t, 'members.collab.claims.suggestionNone')}</p>}
      </div>
    </div> : null}
    {itemList.length ? <div>
      <span className="sa-hint">{pt(t, 'members.collab.claims.heading')}</span>
      <ul className="sa-list">{itemList.map(claim => <li key={claim.id} className="sa-plan-task" data-claim-id={claim.id} data-claim-kind={claim.kind}>
        <div className="sa-plan-task-head">
          <Tag tone={claim.kind === 'counter-evidence' ? 'warning' : claim.kind === 'verified' ? 'outline' : 'quiet'}>{kindLabel(claim.kind)}</Tag>
          <span className="sa-mono">{claim.id}</span>
          {claim.bindingStatus ? <Tag tone={claim.bindingStatus === 'valid' ? 'outline' : 'warning'}>{stateLabel(claim.bindingStatus)}</Tag> : null}
          {claim.verifierRole ? <span className="sa-hint">{pt(t, 'members.collab.claims.verifier')}: {claim.verifierRole}</span> : null}
          {claim.target ? <span className="sa-hint">{pt(t, 'members.collab.claims.target')}: {claim.target}</span> : null}
          {claim.recordedAt ? <When at={claim.recordedAt} /> : null}
        </div>
        <p style={{ overflowWrap: 'anywhere' }}>{claim.text}</p>
        <dl style={{ margin: 0, overflowWrap: 'anywhere' }}>
          {claim.sources?.length ? <>
            <dt className="sa-hint">{pt(t, 'members.collab.claims.sources')}</dt>
            <dd>{claim.sources.map((source, index) => <span key={index} className="sa-hint">
              {source.kind ?? 'member'}:{source.instanceId ?? '—'}{source.role ? ` (${source.role})` : ''}{index < claim.sources.length - 1 ? '；' : ''}
            </span>)}</dd>
          </> : null}
          {claim.relatedIds?.length ? <>
            <dt className="sa-hint">{pt(t, 'members.collab.claims.related')}</dt>
            <dd className="sa-mono">{claim.relatedIds.join(', ')}</dd>
          </> : null}
          {claim.evidence?.length ? <>
            <dt className="sa-hint">{pt(t, 'members.collab.claims.artifact')}</dt>
            <dd>{claim.evidence.map((binding, index) => <div key={`${binding.ref}-${index}`} data-binding-state={binding.state}>
              <span className="sa-mono" style={{ overflowWrap: 'anywhere' }}>{binding.ref}</span>
              {binding.state ? <> · <Tag tone={binding.state === 'valid' ? 'outline' : 'warning'}>{stateLabel(binding.state)}</Tag></> : null}
              {binding.reasonCode ? <span className="sa-hint" data-reason-code={binding.reasonCode}> · {reasonText(binding.reasonCode)}</span> : null}
              {binding.sha256 ? <span className="sa-hint"> · {pt(t, 'members.collab.claims.digest')}: <span className="sa-mono" style={{ overflowWrap: 'anywhere' }}>{binding.sha256}</span></span> : null}
              {binding.bytes ? <span className="sa-hint"> · {pt(t, 'members.collab.claims.bytes')}: {binding.bytes}</span> : null}
              {binding.recordedAt ? <span className="sa-hint"> · {pt(t, 'members.collab.claims.recordedAt')}: <When at={binding.recordedAt} /></span> : null}
              {binding.verifierRole ? <span className="sa-hint"> · {pt(t, 'members.collab.claims.verifier')}: {binding.verifierRole}</span> : null}
            </div>)}</dd>
          </> : null}
        </dl>
      </li>)}</ul>
    </div> : evaluation ? null : <p className="sa-hint">{pt(t, 'members.collab.claims.none')}</p>}
    {!itemList.length && Array.isArray(evidenceBindings) && evidenceBindings.length ? <ul className="sa-list">
      {evidenceBindings.map((binding, index) => <li key={index} className="sa-hint" style={{ overflowWrap: 'anywhere' }}>
        <span className="sa-mono">{binding.ref}</span> · {stateLabel(binding.state ?? 'unbound')}
        {binding.reasonCode ? <span data-reason-code={binding.reasonCode}> · {reasonText(binding.reasonCode)}</span> : null}
      </li>)}
    </ul> : null}
  </div>
}

// 面板提交的计划决定请求身份：按 协同+计划+动作 持久化，重试复用同一身份，成功后不重复生效。
const planRequestId = (collabId, planId, action) => {
  const key = `${collabId}:${planId}:${action}`
  const storageKey = `sa.planRequest.v1:${key}`
  try {
    const saved = globalThis.localStorage?.getItem(storageKey)
    if (saved) return saved
    const created = `panel:${key}:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    globalThis.localStorage?.setItem(storageKey, created)
    return created
  } catch {
    return `panel:${key}`
  }
}
const collabStatusKey = status => `members.collab.status.${status}`
const taskStatusKey = status => `members.collab.task.${status in TASK_STATUS_TONE ? status : 'planned'}`
const eventKindKey = kind => EVENT_KINDS.includes(kind) ? `members.collab.event.${kind}` : 'members.collab.event.unknown'
const RUN_STATUS_KEYS = {
  running: 'members.collab.run.running',
  succeeded: 'members.collab.run.succeeded',
  failed: 'members.collab.run.failed',
}
const runStatusKey = status => RUN_STATUS_KEYS[status] ?? null
const MODEL_ACTIONS = ['plan', 'note', 'conclusion', 'invalid', 'failed', 'late']

function ObservationPanel({ t, observation, busy, onAction }) {
  if (!observation || typeof observation !== 'object') return null
  const count = Number(observation.count ?? 0)
  const threshold = Number(observation.threshold ?? 0)
  const prompt = observation.prompt && typeof observation.prompt === 'object' ? observation.prompt : null
  const status = observation.status ?? prompt?.status ?? (threshold > 0 && count >= threshold ? 'prompted' : 'observing')
  const states = ['prompted', 'read', 'ignored', 'timedOut', 'closed']
  const prompted = Boolean(prompt) || states.includes(status)
  const actionable = Boolean(prompt?.id) && prompt.status === 'prompted' && status === 'prompted'
  const diff = observation.diff && typeof observation.diff === 'object' ? observation.diff : {}
  const impact = observation.impact && typeof observation.impact === 'object' ? observation.impact : {}
  const scope = diff.scope && typeof diff.scope === 'object' ? diff.scope : {}
  const changeLabel = value => value ? pt(t, `members.collab.change.${value}`) : '—'
  const taskLabel = task => [task?.id, task?.title].filter(Boolean).join(' ')
  const itemsText = list => Array.isArray(list) && list.length
    ? list.map(item => typeof item === 'object' ? taskLabel(item) : String(item)).join('；')
    : pt(t, 'members.collab.observation.none')
  const flagText = changed => pt(t, changed ? 'members.collab.observation.changed' : 'members.collab.observation.unchanged')
  const depRows = Array.isArray(diff.dependencyChanges) ? diff.dependencyChanges : []
  return <div className="sa-collab-observation">
    <div className="sa-plan-task-head">
      <span className="sa-ck-evidence-title">{pt(t, 'members.collab.observation.title')}</span>
      <span className="sa-hint">{pt(t, 'members.collab.observation.rounds', { count, threshold })}</span>
      {prompted ? <span className="sa-tag" data-tone="info" role="status" aria-live="polite">
        {pt(t, 'members.collab.observation.promptOnly')} · {pt(t, 'members.collab.observation.notAuthorized')}
      </span> : null}
      {prompted ? <span className="sa-hint">{pt(t, `members.collab.observation.status.${status in { prompted: 1, read: 1, ignored: 1, timedOut: 1, closed: 1 } ? status : 'prompted'}`)}</span> : null}
    </div>
    <div>
      <div className="sa-ck-evidence-title">{pt(t, 'members.collab.observation.diffTitle')}</div>
      <p className="sa-hint">{pt(t, 'members.collab.observation.added')}: {itemsText(diff.addedTasks)}</p>
      <p className="sa-hint">{pt(t, 'members.collab.observation.removed')}: {itemsText(diff.removedTasks)}</p>
      <p className="sa-hint">{pt(t, 'members.collab.observation.dependencyChanges')}:</p>
      {depRows.length ? <ul className="sa-collab-observation-list">{depRows.map((row, index) => <li key={`${row.taskId ?? index}-${index}`} className="sa-hint">
        {pt(t, 'members.collab.observation.dependencyLine', {
          id: row.taskId ?? '', title: row.title ?? '',
          added: Array.isArray(row.added) && row.added.length ? row.added.join(', ') : '—',
          removed: Array.isArray(row.removed) && row.removed.length ? row.removed.join(', ') : '—',
        })}
      </li>)}</ul> : <p className="sa-hint">{pt(t, 'members.collab.observation.none')}</p>}
      <p className="sa-hint">{pt(t, 'members.collab.observation.scope')}: {pt(t, 'members.collab.observation.scopeClass', {
        from: changeLabel(scope.changeClass?.from), to: changeLabel(scope.changeClass?.to),
      })} · {pt(t, 'members.collab.observation.scopeFields', {
        title: flagText(scope.titleChanged), summary: flagText(scope.summaryChanged), rationale: flagText(scope.rationaleChanged),
      })}</p>
    </div>
    <div>
      <div className="sa-ck-evidence-title">{pt(t, 'members.collab.observation.impactTitle')}</div>
      <p className="sa-hint">{pt(t, 'members.collab.observation.affected', { items: itemsText(impact.affectedTasks) })}</p>
      <p className="sa-hint">{pt(t, 'members.collab.observation.impactAdded', { items: itemsText(impact.addedTasks) })}</p>
      <p className="sa-hint">{pt(t, 'members.collab.observation.waiting', { items: itemsText(impact.waitingTasks) })}</p>
    </div>
    {actionable ? <div className="sa-collab-observation-actions">
      <Button size="sm" variant="outline" disabled={busy} aria-label={pt(t, 'members.collab.observation.markReadAria')}
        onClick={() => onAction('observation.read', prompt.id)}>{pt(t, 'members.collab.observation.markRead')}</Button>
      <Button size="sm" variant="ghost" disabled={busy} aria-label={pt(t, 'members.collab.observation.ignoreAria')}
        onClick={() => onAction('observation.ignore', prompt.id)}>{pt(t, 'members.collab.observation.ignore')}</Button>
    </div> : null}
  </div>
}

function PlanTaskCard({ t, task }) {
  return <div className="sa-plan-task">
    <div className="sa-plan-task-head">
      <span className="sa-mono">{task.id}</span>
      <span className="sa-plan-task-title">{task.title}</span>
      <Tag tone={TASK_STATUS_TONE[task.status] ?? 'quiet'}>{pt(t, taskStatusKey(task.status))}</Tag>
    </div>
    <div className="sa-hint">
      {task.roleName ?? task.roleId}{task.roleVersion ? ` · v${task.roleVersion}` : ''} · {task.instanceName ?? task.instanceId ?? pt(t, 'members.collab.task.unassigned')}
      {task.dependsOn?.length ? ` · ${pt(t, 'members.collab.task.deps', { deps: task.dependsOn.join(', ') })}` : ''}
    </div>
    {task.description ? <p className="sa-hint">{task.description}</p> : null}
    {task.requiredOutputs?.length ? <p className="sa-hint">{pt(t, 'members.collab.task.outputsLine', { outputs: task.requiredOutputs.join('；') })}</p> : null}
  </div>
}

function WaitCyclesSection({ t, collab, busy, closed, onResolve, onReconcile, navigate, onJumpMessage, onReload }) {
  const cycles = Array.isArray(collab?.waitCycles) ? collab.waitCycles : []
  const tasks = Array.isArray(collab?.currentPlan?.tasks) ? collab.currentPlan.tasks : []
  const outbox = Array.isArray(collab?.waitOutbox) ? collab.waitOutbox : []
  const [target, setTarget] = useState(null)
  const [form, setForm] = useState({ reason: '', taskId: '', targetInstanceId: '', messageId: '', dependsOnTaskId: '', confirmBreak: false })
  const [receipt, setReceipt] = useState(null)
  const [conflict, setConflict] = useState(null)
  const [formError, setFormError] = useState('')
  const [reconcileTarget, setReconcileTarget] = useState(null)
  const [reconcileReason, setReconcileReason] = useState('')
  const [reconcileReceipt, setReconcileReceipt] = useState(null)
  const [reconcileError, setReconcileError] = useState('')
  const ACTIONS = ['cancel_wait', 'reassign', 'break_dependency', 'terminate']
  const reasonText = (cycle, code) => {
    if (!code) return ''
    const taskId = (cycle?.tasks ?? [])[0] ?? ''
    const roleId = (cycle?.nodes ?? []).find(node => node.roleId)?.roleId ?? ''
    const key = code.startsWith('coordination.wait.') ? `members.collab.wait.reasonCode.${code.slice('coordination.wait.'.length)}` : code
    return pt(t, key, { task: taskId, taskId, role: roleId, action: '', ticket: '', id: '', kind: '', status: '' })
  }
  const taskName = id => {
    const task = tasks.find(item => item.id === id)
    return task ? `${task.id} · ${task.title}` : (id || '—')
  }
  const memberName = (cycle, instanceId) => {
    if (!instanceId) return '—'
    const node = (cycle?.nodes ?? []).find(item => item.instanceId === instanceId)
    if (node?.name) return node.name
    const task = tasks.find(item => item.instanceId === instanceId)
    return task?.instanceName ?? instanceId
  }
  const open = (cycle, actionName) => {
    const responseEdges = (cycle.edges ?? []).filter(edge => edge.reason === 'response' && edge.messageId)
    const dependencyEdges = (cycle.edges ?? []).filter(edge => edge.reason === 'dependency')
    const taskId = (cycle.tasks ?? [])[0] ?? (cycle.edges ?? [])[0]?.taskId ?? ''
    setForm({
      reason: '',
      taskId,
      targetInstanceId: '',
      messageId: responseEdges[0]?.messageId ?? '',
      dependsOnTaskId: dependencyEdges[0]?.blockerTaskId ?? dependencyEdges[0]?.toTaskId ?? '',
      confirmBreak: false,
    })
    setFormError(''); setConflict(''); setReceipt(null)
    setTarget({ cycle, actionName })
  }
  const submit = async () => {
    if (!target?.cycle) return
    if (!form.reason.trim()) { setFormError(pt(t, 'members.collab.wait.reasonRequired')); return }
    if (target.actionName === 'break_dependency' && !form.confirmBreak) { setFormError(pt(t, 'members.collab.wait.confirmBreak')); return }
    setFormError(''); setConflict(null)
    try {
      const result = await onResolve(target.cycle, target.actionName, form)
      setReceipt(result?.waitDecision ?? null)
      setTarget(null)
    } catch (failure) {
      const message = errText(failure)
      const status = Number(failure?.status) || 0
      const code = String(failure?.details?.errorI18n?.code ?? failure?.details?.i18n?.code ?? failure?.errorI18n?.code ?? failure?.i18n?.code ?? '')
      const stale = status === 409 || code === 'coordination.wait.cycle-stale'
        || code === 'coordination.wait.request-conflict' || code === 'coordination.wait.message-not-open'
      setConflict({ message, status, code, stale })
      if (stale || code === 'coordination.store-corrupt') setTarget(null)
    }
  }
  const openReconcile = step => {
    setReconcileTarget(step); setReconcileReason(''); setReconcileError(''); setReconcileReceipt(null)
  }
  const submitReconcile = async () => {
    if (!reconcileTarget) return
    if (!reconcileReason.trim()) { setReconcileError(pt(t, 'members.collab.wait.reconcileReasonRequired')); return }
    setReconcileError('')
    try {
      const result = await onReconcile?.(reconcileTarget.decisionId ?? '', reconcileReason.trim())
      const operator = (result?.waitDecisions ?? []).find(item => item.id === reconcileTarget.decisionId)?.operator?.id ?? '—'
      setReconcileReceipt({ id: reconcileTarget.decisionId ?? '—', step: reconcileTarget.kind ?? reconcileTarget.key ?? '—',
        operator, time: new Date().toISOString(), reason: reconcileReason.trim() })
      setReconcileTarget(null)
    } catch (failure) {
      setReconcileError(`${pt(t, 'members.collab.wait.reconcileFailed')}：${errText(failure)}`)
    }
  }
  const targetCycle = target?.cycle
  const responseEdges = (targetCycle?.edges ?? []).filter(edge => edge.reason === 'response' && edge.messageId)
  const dependencyEdges = (targetCycle?.edges ?? []).filter(edge => edge.reason === 'dependency')
  return <section className="sa-instance-section sa-wait-cycles" aria-labelledby="sa-wait-cycles-title">
    <div className="sa-instance-section-head">
      <span className="sa-ck-evidence-title" id="sa-wait-cycles-title">{pt(t, 'members.collab.wait.title')}</span>
      {cycles.length ? <Tag tone="warning">{cycles.length}</Tag> : null}
    </div>
    <p className="sa-hint">{pt(t, 'members.collab.wait.hint')}</p>
    {cycles.length ? <div className="sa-wait-cycle-list">{cycles.map(cycle => <div key={cycle.id} className="sa-plan-card sa-wait-cycle">
      <div className="sa-plan-task-head">
        <span className="sa-mono">{cycle.id}</span>
        <span className="sa-hint">{pt(t, 'members.collab.wait.blocked')}</span>
      </div>
      <ol className="sa-list sa-wait-chain">
        {(cycle.edges ?? []).map((edge, index) => <li key={`${cycle.id}-edge-${index}`}>
          <span>{pt(t, 'members.collab.wait.edge', {
            from: memberName(cycle, edge.fromInstanceId ?? edge.from),
            to: memberName(cycle, edge.toInstanceId ?? edge.to),
            reason: pt(t, edge.reason === 'dependency' ? 'members.collab.wait.reason.dependency' : 'members.collab.wait.reason.response'),
          })}</span>
          <span className="sa-hint">
            {edge.taskId ? `${pt(t, 'members.collab.wait.task')}: ${taskName(edge.taskId)}` : ''}
            {edge.blockerTaskId ? ` · ${pt(t, 'members.collab.wait.dependency')}: ${taskName(edge.blockerTaskId)}` : ''}
            {edge.ticketId ? ` · #${edge.ticketId}` : ''}
            {edge.messageId ? ` · ${edge.messageId}` : ''}
            {edge.fromInstanceId || edge.toInstanceId ? ` · ${edge.fromInstanceId ?? ''} → ${edge.toInstanceId ?? ''}` : ''}
          </span>
          <div className="sa-wait-refs sa-plan-task-head">
            {[edge.taskId, edge.blockerTaskId].filter((id, index, list) => id && list.indexOf(id) === index).map(id => {
              const task = tasks.find(item => item.id === id)
              return <button key={`task-${id}`} type="button" className="sa-link-button" data-wait-ref="task"
                onClick={() => {
                  if (task?.ticketId) navigate?.({ page: 'execution', id: task.ticketId })
                  else if (task?.instanceId) navigate?.({ page: 'members', member: 'instances', id: task.instanceId })
                }}>{pt(t, 'members.collab.wait.taskLink', { id })}</button>
            })}
            {[edge.fromInstanceId ?? edge.from, edge.toInstanceId ?? edge.to].filter((id, index, list) => id && list.indexOf(id) === index).map(id => (
              <button key={`instance-${id}`} type="button" className="sa-link-button" data-wait-ref="instance"
                onClick={() => navigate?.({ page: 'members', member: 'instances', id })}>{pt(t, 'members.collab.wait.instanceLink', { id })}</button>
            ))}
            {edge.ticketId ? <button type="button" className="sa-link-button" data-wait-ref="ticket"
              onClick={() => navigate?.({ page: 'execution', id: edge.ticketId })}>{pt(t, 'members.collab.wait.ticketLink', { id: edge.ticketId })}</button> : null}
            {edge.messageId ? <button type="button" className="sa-link-button" data-wait-ref="message"
              onClick={() => onJumpMessage?.(edge.messageId)}>{pt(t, 'members.collab.wait.messageLink', { id: edge.messageId })}</button> : null}
          </div>
        </li>)}
      </ol>
      <div className="sa-actions sa-wait-actions">
        {ACTIONS.map(name => {
          const actions = Array.isArray(cycle.allowedActions) ? cycle.allowedActions : ACTIONS
          const allowed = actions.includes(name)
          const reasonCode = !allowed ? (cycle.disabledReasons?.[name] ?? 'coordination.wait.action-not-applicable') : ''
          const reasonLabel = reasonText(cycle, reasonCode)
          return <Button key={name} size="sm" variant={name === 'terminate' ? 'ghost' : 'outline'}
            disabled={busy || closed || !allowed}
            title={!allowed ? (reasonLabel
              ? pt(t, 'members.collab.wait.disabledReason', { action: pt(t, `members.collab.wait.action.${name}`), reason: reasonLabel })
              : pt(t, 'members.collab.wait.disabled', { action: pt(t, `members.collab.wait.action.${name}`) })) : undefined}
            onClick={() => open(cycle, name)}>{pt(t, `members.collab.wait.action.${name}`)}</Button>
        })}
      </div>
      <div className="sa-wait-disabled-reasons">
        {ACTIONS.filter(name => !(Array.isArray(cycle.allowedActions) ? cycle.allowedActions : ACTIONS).includes(name)).map(name => {
          const reasonCode = cycle.disabledReasons?.[name] ?? 'coordination.wait.action-not-applicable'
          return <span key={`disabled-${name}`} className="sa-hint" data-wait-disabled={name}>
            {pt(t, 'members.collab.wait.disabledLine', { action: pt(t, `members.collab.wait.action.${name}`), reason: reasonText(cycle, reasonCode) })}
          </span>
        })}
      </div>
    </div>)}</div> : <EmptyState title={pt(t, 'members.collab.wait.empty')} />}
    <div className="sa-wait-outbox" data-wait-outbox>
      <div className="sa-instance-section-head">
        <span className="sa-field-head">{pt(t, 'members.collab.wait.outbox')}</span>
        {outbox.length ? <Tag tone="outline">{outbox.length}</Tag> : null}
      </div>
      {outbox.length ? <ol className="sa-list sa-wait-outbox-list">
        {outbox.map(step => <li key={step.key} className="sa-plan-task" data-wait-step={step.key}>
          <div className="sa-plan-task-head">
            <Tag tone={step.status === 'unknown' ? 'warning' : step.status === 'failed' ? 'danger' : 'outline'}>
              {pt(t, `members.collab.wait.outbox.status.${step.status}`)}
            </Tag>
            <span className="sa-plan-task-title">{pt(t, `members.collab.wait.outbox.kind.${step.kind}`)}</span>
            <span className="sa-hint">{pt(t, 'members.collab.wait.outbox.decision', { id: step.decisionId ?? '—' })}</span>
            <span className="sa-hint">{pt(t, 'members.collab.wait.outbox.attempts', { count: Number(step.attempts) || 0 })}</span>
          </div>
          {step.note ? <span className="sa-hint">{pt(t, 'members.collab.wait.outbox.note', { note: step.note })}</span> : null}
          {step.status === 'unknown' && step.kind === 'terminate_task' ? <div className="sa-actions">
            <Button size="sm" variant="outline" disabled={busy || closed} data-wait-reconcile={step.decisionId}
              onClick={() => openReconcile(step)}>{pt(t, 'members.collab.wait.reconcile')}</Button>
          </div> : null}
        </li>)}
      </ol> : <p className="sa-hint">{pt(t, 'members.collab.wait.outbox.empty')}</p>}
    </div>
    {reconcileReceipt ? <div className="sa-plan-task" role="status" aria-live="polite" data-wait-reconcile-receipt>
      <div className="sa-plan-task-head">
        <Tag tone="outline">{pt(t, 'members.collab.wait.reconciled')}</Tag>
        <span>{pt(t, 'members.collab.wait.reconcileReceipt', {
          id: reconcileReceipt.id, step: pt(t, `members.collab.wait.outbox.kind.${reconcileReceipt.step}`),
          operator: reconcileReceipt.operator, time: reconcileReceipt.time,
        })}</span>
      </div>
      <span className="sa-hint">{pt(t, 'members.collab.wait.reconcileReasonText', { reason: reconcileReceipt.reason })}</span>
    </div> : null}
    {receipt ? <div className="sa-plan-task" role="status" aria-live="polite">
      <div className="sa-plan-task-head">
        <Tag tone="outline">{pt(t, 'members.collab.wait.title')}</Tag>
        <span>{pt(t, 'members.collab.wait.receipt', {
          id: receipt.id ?? '—',
          operator: receipt.operator?.id ?? receipt.operator ?? '—',
          time: receipt.createdAt ?? receipt.at ?? '—',
          action: pt(t, `members.collab.wait.action.${receipt.action ?? receipt.actionType ?? target?.actionName ?? 'cancel_wait'}`),
        })}</span>
      </div>
      {receipt.reason ? <span className="sa-hint">{pt(t, 'members.collab.wait.receiptReason', { reason: receipt.reason })}</span> : null}
    </div> : null}
    {conflict ? <div className="sa-role-warning" role="alert" data-wait-conflict={conflict.stale ? 'stale' : (conflict.code || String(conflict.status))}>
      <span>{conflict.stale ? pt(t, 'members.collab.wait.conflict')
        : conflict.code === 'coordination.wait.forbidden' ? pt(t, 'members.collab.wait.forbidden')
        : conflict.code === 'coordination.store-corrupt' ? pt(t, 'members.collab.wait.corrupt')
        : pt(t, 'members.collab.wait.failed')}：{conflict.message}</span>
      {conflict.stale ? <Button size="sm" variant="outline" disabled={busy}
        onClick={() => { setConflict(null); void onReload?.() }}>{pt(t, 'members.collab.wait.reload')}</Button> : null}
    </div> : null}
    {target ? <Modal open onClose={() => setTarget(null)}
      title={`${pt(t, 'members.collab.wait.title')} · ${pt(t, `members.collab.wait.action.${target.actionName}`)}`}
      footer={<>
        <Button variant="ghost" onClick={() => setTarget(null)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy || closed || !form.reason.trim()} onClick={() => { void submit() }}>
          {pt(t, 'members.collab.wait.submit')}
        </Button>
      </>}>
      <div className="sa-settings-stack">
        {formError ? <p className="sa-error" role="alert">{formError}</p> : null}
        {target.actionName === 'cancel_wait' ? <label className="sa-field">
          <span className="sa-field-head">{pt(t, 'members.collab.wait.message')}</span>
          <Select value={form.messageId} onChange={value => setForm(current => ({ ...current, messageId: value }))}
            options={responseEdges.map(edge => ({ value: edge.messageId, label: `${edge.messageId} · ${taskName(edge.taskId)}` }))} />
        </label> : null}
        {['reassign', 'break_dependency', 'terminate'].includes(target.actionName) ? <label className="sa-field">
          <span className="sa-field-head">{pt(t, 'members.collab.wait.task')}</span>
          <Select value={form.taskId} onChange={value => setForm(current => ({ ...current, taskId: value }))}
            options={(targetCycle?.tasks ?? []).map(id => ({ value: id, label: taskName(id) }))} />
        </label> : null}
        {target.actionName === 'reassign' ? <label className="sa-field">
          <span className="sa-field-head">{pt(t, 'members.collab.wait.target')}</span>
          <Input value={form.targetInstanceId} maxLength={200}
            onChange={event => setForm(current => ({ ...current, targetInstanceId: event.target.value }))} />
        </label> : null}
        {target.actionName === 'break_dependency' ? <>
          <label className="sa-field">
            <span className="sa-field-head">{pt(t, 'members.collab.wait.dependency')}</span>
            <Select value={form.dependsOnTaskId} onChange={value => setForm(current => ({ ...current, dependsOnTaskId: value }))}
              options={dependencyEdges.map(edge => ({ value: edge.blockerTaskId ?? edge.toTaskId ?? '', label: taskName(edge.blockerTaskId ?? edge.toTaskId) }))} />
          </label>
          <label className="sa-check"><input type="checkbox" checked={form.confirmBreak}
            onChange={event => setForm(current => ({ ...current, confirmBreak: event.target.checked }))} />
            {pt(t, 'members.collab.wait.confirmBreak')}</label>
        </> : null}
        <label className="sa-field">
          <span className="sa-field-head">{pt(t, 'members.collab.wait.reasonLabel')}</span>
          <textarea className="sa-textarea" rows={3} value={form.reason} maxLength={2000}
            onChange={event => setForm(current => ({ ...current, reason: event.target.value }))} />
        </label>
      </div>
    </Modal> : null}
    {reconcileTarget ? <Modal open onClose={() => setReconcileTarget(null)}
      title={`${pt(t, 'members.collab.wait.reconcileTitle')} · ${reconcileTarget.decisionId ?? ''}`}
      footer={<>
        <Button variant="ghost" onClick={() => setReconcileTarget(null)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy || closed || !reconcileReason.trim()} data-wait-reconcile-submit
          onClick={() => { void submitReconcile() }}>{pt(t, 'members.collab.wait.reconcileSubmit')}</Button>
      </>}>
      <div className="sa-settings-stack">
        <p className="sa-hint">{pt(t, 'members.collab.wait.reconcileHint')}</p>
        {reconcileError ? <p className="sa-error" role="alert" data-wait-reconcile-error>{reconcileError}</p> : null}
        <label className="sa-field">
          <span className="sa-field-head">{pt(t, 'members.collab.wait.reconcileReason')}</span>
          <textarea className="sa-textarea" rows={3} value={reconcileReason} maxLength={2000}
            onChange={event => setReconcileReason(event.target.value)} />
        </label>
      </div>
    </Modal> : null}
  </section>
}

function PlanTasksEditor({ t, form, setForm, roles }) {
  const newRoles = Array.isArray(form.newRoles) ? form.newRoles : []
  const roleOptions = [
    ...roles.map(role => ({ value: role.id, label: `${role.name} · ${pt(t, `members.roles.work.${role.workType}`)}` })),
    ...newRoles.map(row => ({ value: `new:${row.key}`, label: pt(t, 'members.collab.role.draftOption', { name: row.name || row.key }) })),
  ]
  const editTask = (index, patch) => setForm(current => current ? {
    ...current, tasks: current.tasks.map((row, i) => i === index ? { ...row, ...patch } : row) } : current)
  const removeTask = index => setForm(current => current ? { ...current, tasks: current.tasks.filter((_, i) => i !== index) } : current)
  const addTask = () => setForm(current => {
    if (!current) return current
    const nextNumber = current.tasks.reduce((max, row) => {
      const match = /^t(\d+)$/.exec(String(row.key ?? ''))
      return Math.max(max, match ? Number(match[1]) : 0)
    }, 0) + 1
    return { ...current, tasks: [...current.tasks, { key: `t${nextNumber}`, id: '', title: '', description: '',
      roleId: roles[0]?.id ?? '', proposedName: '', dependsOn: '', requiredOutputs: '' }] }
  })
  const editRole = (index, patch) => setForm(current => current ? {
    ...current, newRoles: (current.newRoles ?? []).map((row, i) => i === index ? { ...row, ...patch } : row) } : current)
  const removeRole = index => setForm(current => current ? {
    ...current, newRoles: (current.newRoles ?? []).filter((_, i) => i !== index),
    tasks: (current.tasks ?? []).map(row => {
      const value = String(row.roleId ?? '')
      if (!value.startsWith('new:')) return row
      const removedKey = current.newRoles?.[index]?.key
      return value === `new:${removedKey}` ? { ...row, roleId: roles[0]?.id ?? '' } : row
    }) } : current)
  const addRole = () => setForm(current => {
    if (!current) return current
    const nextNumber = (current.newRoles ?? []).reduce((max, row) => {
      const match = /^role(\d+)$/.exec(String(row.key ?? ''))
      return Math.max(max, match ? Number(match[1]) : 0)
    }, 0) + 1
    return { ...current, newRoles: [...(current.newRoles ?? []), { key: `role${nextNumber}`, name: '',
      workType: 'other', summary: '', responsibilities: '', prompt: '' }] }
  })
  return <div className="sa-plan-editor">
    <div className="sa-instance-section-head">
      <span className="sa-field-head">{pt(t, 'members.collab.plan.tasks')}</span>
      <Button size="sm" variant="outline" onClick={addTask}>{pt(t, 'members.collab.plan.addTask')}</Button>
    </div>
    {form.tasks.map((row, index) => <div className="sa-plan-editor-row" key={row.key || index}>
      <div className="sa-plan-editor-head">
        <span className="sa-mono">{row.key}</span>
        {row.id ? <span className="sa-hint">{row.id}</span> : null}
        {form.tasks.length > 1 ? <Button size="sm" variant="ghost" onClick={() => removeTask(index)}>{pt(t, 'members.collab.plan.removeTask')}</Button> : null}
      </div>
      <div className="sa-field-grid">
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.task.title')}</span>
          <Input value={row.title} maxLength={160} onChange={event => editTask(index, { title: event.target.value })} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.task.role')}</span>
          <Select value={row.roleId ?? ''} disabled={Boolean(row.id)} onChange={value => editTask(index, { roleId: value })}
            options={[{ value: '', label: pt(t, 'members.collab.form.chooseRole') }, ...roleOptions]} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.task.instanceName')}</span>
          <Input value={row.proposedName ?? ''} maxLength={60} onChange={event => editTask(index, { proposedName: event.target.value })} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.task.depends')}</span>
          <Input value={row.dependsOn ?? ''} placeholder="t1" onChange={event => editTask(index, { dependsOn: event.target.value })} /></label>
        <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.task.outputs')}</span>
          <Input value={row.requiredOutputs ?? ''} onChange={event => editTask(index, { requiredOutputs: event.target.value })} /></label>
        <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.task.description')}</span>
          <textarea className="sa-textarea" rows={2} value={row.description ?? ''}
            onChange={event => editTask(index, { description: event.target.value })} /></label>
      </div>
    </div>)}
    <div className="sa-instance-section-head">
      <span className="sa-field-head">{pt(t, 'members.collab.plan.newRoles')}</span>
      <Button size="sm" variant="outline" onClick={addRole}>{pt(t, 'members.collab.plan.addRole')}</Button>
    </div>
    {newRoles.map((row, index) => <div className="sa-plan-editor-row" key={row.key}>
      <div className="sa-plan-editor-head">
        <span className="sa-mono">{row.key}</span>
        <Button size="sm" variant="ghost" onClick={() => removeRole(index)}>{pt(t, 'members.collab.plan.removeTask')}</Button>
      </div>
      <div className="sa-field-grid">
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.role.name')}</span>
          <Input value={row.name} maxLength={60} onChange={event => editRole(index, { name: event.target.value })} /></label>
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.role.workType')}</span>
          <Select value={row.workType || 'other'} onChange={value => editRole(index, { workType: value })}
            options={['investigation', 'review', 'development', 'other'].map(value => ({ value, label: pt(t, `members.roles.work.${value}`) }))} /></label>
        <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.role.summary')}</span>
          <Input value={row.summary} maxLength={240} onChange={event => editRole(index, { summary: event.target.value })} /></label>
        <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.role.responsibilities')}</span>
          <textarea className="sa-textarea" rows={2} value={row.responsibilities}
            onChange={event => editRole(index, { responsibilities: event.target.value })} /></label>
        <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.role.prompt')}</span>
          <textarea className="sa-textarea" rows={2} value={row.prompt}
            onChange={event => editRole(index, { prompt: event.target.value })} /></label>
      </div>
    </div>)}
    {newRoles.length ? <p className="sa-hint" role="status">{pt(t, 'members.collab.plan.newRolesUnpublished')}</p> : null}
  </div>
}

export function CollaborationsView({ route }) {
  const { t, call, notify, navigate } = usePanel()
  const resource = useLiveResource('engine/collaborations', {}, 15000)
  const data = resource.data
  const collaborations = Array.isArray(data?.collaborations) ? data.collaborations : []
  const goals = Array.isArray(data?.goals) ? data.goals : []
  const roles = Array.isArray(data?.roles) ? data.roles : []
  const coordinatorRoles = roles.filter(role => role.workType === 'coordination')
  const executionRoles = roles.filter(role => role.workType !== 'coordination')
  const [selectedId, setSelectedId] = useState(route?.id ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [createForm, setCreateForm] = useState({ goalId: '', title: '', objective: '',
    coordinatorRoleId: 'role-builtin-coordinator', coordinatorName: '', autoAdopt: false, autoAdoptInitial: false,
    autoStart: false, autoWake: false, autoRun: false, autoDispatch: false, autoAcceptConclusion: false, maxRuns: '' })
  const [planForm, setPlanForm] = useState(undefined)
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [replaceForm, setReplaceForm] = useState({ roleId: 'role-builtin-coordinator', name: '', reason: '' })
  const [unavailableOpen, setUnavailableOpen] = useState(false)
  const [unavailableReason, setUnavailableReason] = useState('')
  const [cancellation, setCancellation] = useState(undefined)
  const [rejectTarget, setRejectTarget] = useState(undefined)
  const [rejectReason, setRejectReason] = useState('')
  const [reviseTarget, setReviseTarget] = useState(undefined)
  const [reviseReason, setReviseReason] = useState('')
  const [planNotice, setPlanNotice] = useState('')
  const planNoticeRef = useRef(null)
  const [staleConflict, setStaleConflict] = useState(undefined)
  const staleAlertRef = useRef(null)
  const [showArchive, setShowArchive] = useState(false)
  const [suggestionOpen, setSuggestionOpen] = useState(false)
  const [suggestionForm, setSuggestionForm] = useState({ instanceId: '', kind: 'reinforce', note: '' })
  const [messageOpen, setMessageOpen] = useState(false)
  const [messageForm, setMessageForm] = useState({ fromInstanceId: '', toInstanceId: '', kind: 'observation', taskId: '', expectedAction: '', evidenceRefs: '', claims: '', body: '' })
  const [replyTarget, setReplyTarget] = useState(undefined)
  const [replyForm, setReplyForm] = useState({ evidenceRefs: '', actionResult: '', resolved: false, body: '' })
  const [messageNotice, setMessageNotice] = useState('')
  const [bodyViewer, setBodyViewer] = useState(undefined)
  const bodyRequestRef = useRef(0)
  const [conclusionOpen, setConclusionOpen] = useState(false)
  const [conclusionForm, setConclusionForm] = useState({ summary: '', confirmed: '', counterEvidence: '',
    openQuestions: '', evidenceRefs: '', designChoices: '', impact: '', verification: '', nextSteps: '',
    deliverables: '', problems: '', options: '', acIds: '', risks: '', steps: '', claims: '' })
  const selected = collaborations.find(collab => collab.id === selectedId) ?? collaborations[0]
  const members = useMemo(() => {
    const map = new Map()
    for (const task of selected?.currentPlan?.tasks ?? []) {
      if (task.instanceId && !map.has(task.instanceId)) map.set(task.instanceId, task.instanceName ?? task.instanceId)
    }
    return [...map].map(([id, name]) => ({ id, name }))
  }, [selected?.id, selected?.currentPlan?.id])
  const messageMembers = useMemo(() => {
    const list = []
    if (selected?.coordinator?.id) list.push({ id: selected.coordinator.id, name: selected.coordinator.name ?? selected.coordinator.id })
    for (const member of members) if (!list.some(item => item.id === member.id)) list.push(member)
    return list
  }, [selected?.coordinator?.id, selected?.coordinator?.name, members])
  const selectedRoleOptions = executionRoles.map(role => ({ value: role.id, label: `${role.name} · v${role.currentVersion}` }))
  const coordinatorRoleOptions = coordinatorRoles.map(role => ({ value: role.id, label: `${role.name} · v${role.currentVersion}` }))

  const reload = async () => { try { await resource.reload() } catch { /* polling covers */ } }
  const act = async fn => {
    setBusy(true); setError('')
    try { return await fn() }
    catch (failure) {
      const code = String(failure?.details?.errorI18n?.code ?? failure?.details?.code ?? '')
      if (Number(failure?.status) === 409 && /stale|superseded/i.test(code) && !code.startsWith('handoff.')) {
        const message = errText(failure)
        const staleAction = reviseTarget ? 'plan-revise' : rejectTarget ? 'plan-reject'
          : planForm ? 'plan-propose' : replyTarget ? 'reply' : messageOpen ? 'message'
            : conclusionOpen ? 'conclusion' : cancellation ? 'cancellation' : 'other'
        setStaleConflict({ message, code, action: staleAction })
        setError('')
        setReplyForm(current => ({ ...current, resolved: false }))
        notify(message)
        await reload()
        return undefined
      }
      const decision = failure?.details?.planDecision
      const resultKey = decision?.action === 'adopt' ? 'members.collab.plan.result.adopt'
        : decision?.action === 'revise' ? 'members.collab.plan.result.revise'
          : decision?.action === 'reject' ? 'members.collab.plan.result.reject' : ''
      const message = decision && resultKey
        ? pt(t, 'members.collab.plan.conflictDecision', {
          actor: decision.actor?.id ?? '—', at: decision.at ?? '—', result: pt(t, resultKey) })
        : handoffErrorText(t, failure)
      setError(message); notify(message); return undefined
    }
    finally { setBusy(false) }
  }
  const actReload = async fn => {
    const result = await act(fn)
    if (result !== undefined) await reload()
    return result
  }
  useEffect(() => {
    if (staleConflict && typeof staleAlertRef.current?.focus === 'function') staleAlertRef.current.focus()
  }, [staleConflict])
  const retryStale = async () => {
    const conflict = staleConflict
    setStaleConflict(undefined)
    setError('')
    setReplyForm(current => ({ ...current, resolved: false }))
    const plans = [...(selected?.currentPlan ? [selected.currentPlan] : []),
      ...(selected?.plans ?? []), ...(selected?.proposedPlans ?? [])]
    const freshPlan = id => plans.find(plan => plan.id === id)
    if (conflict?.action === 'plan-revise' && reviseTarget) {
      const fresh = freshPlan(reviseTarget.id)
      if (fresh) setReviseTarget(fresh)
      else { setReviseTarget(undefined); setReviseReason(''); announcePlan(pt(t, 'members.collab.stale.conflict.targetGone')) }
    }
    if (conflict?.action === 'plan-reject' && rejectTarget) {
      const fresh = freshPlan(rejectTarget.id)
      if (fresh) setRejectTarget(fresh)
      else { setRejectTarget(undefined); setRejectReason(''); announcePlan(pt(t, 'members.collab.stale.conflict.targetGone')) }
    }
    await reload()
  }
  const openCreate = () => {
    const goal = goals.find(item => item.state === 'active') ?? goals[0]
    const role = coordinatorRoles.find(item => item.id === 'role-builtin-coordinator') ?? coordinatorRoles[0]
    setCreateForm({ goalId: goal?.id ?? '', title: '', objective: '',
      coordinatorRoleId: role?.id ?? '', coordinatorName: '', autoAdopt: false, autoAdoptInitial: false,
      autoStart: false, autoWake: false, autoRun: false, autoDispatch: false, autoAcceptConclusion: false, maxRuns: '' })
    setError(''); setCreateOpen(true)
  }
  const createCollaboration = async () => {
    if (!createForm.goalId) { setError(pt(t, 'members.collab.form.chooseGoal')); return }
    const result = await actReload(() => call('POST engine/collaborations', { body: {
      goalId: createForm.goalId,
      ...(createForm.title.trim() ? { title: createForm.title.trim() } : {}),
      ...(createForm.objective.trim() ? { objective: createForm.objective.trim() } : {}),
      coordinator: {
        roleId: createForm.coordinatorRoleId || undefined,
        ...(createForm.coordinatorName.trim() ? { name: createForm.coordinatorName.trim() } : {}),
      },
      policy: {
        autoAdopt: [
          ...(createForm.autoAdopt ? ['ordinary'] : []),
          ...(createForm.autoAdoptInitial ? ['initial'] : []),
        ],
        autoStart: createForm.autoStart, autoWake: createForm.autoWake,
        autoRun: createForm.autoRun, autoDispatch: createForm.autoDispatch,
        autoAcceptConclusion: createForm.autoAcceptConclusion,
      },
      ...(createForm.maxRuns !== '' && Number.isFinite(Number(createForm.maxRuns))
        ? { budget: { maxRuns: Math.max(0, Number(createForm.maxRuns)) } } : {}),
    } }))
    if (result?.id) {
      setSelectedId(result.id); setCreateOpen(false)
      notify(pt(t, 'members.collab.created', { id: result.id }))
    }
  }
  const action = (collab, name, payload = {}) => actReload(() =>
    call('POST engine/collaboration/:id/action', { id: collab.id, body: { action: name, payload } }))
  const resolveWait = async (cycle, actionName, form) => {
    if (!selected) return undefined
    const payload = {
      action: actionName, cycleId: cycle.id, snapshotHash: cycle.snapshotHash,
      requestId: `wait-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      reason: String(form.reason ?? '').trim(),
    }
    if (actionName === 'cancel_wait') payload.messageId = form.messageId
    if (actionName === 'reassign') { payload.taskId = form.taskId; payload.targetInstanceId = String(form.targetInstanceId ?? '').trim() }
    if (actionName === 'break_dependency') { payload.taskId = form.taskId; payload.dependsOnTaskId = form.dependsOnTaskId; payload.confirm = true }
    if (actionName === 'terminate') payload.taskId = form.taskId
    setBusy(true); setError('')
    try {
      const result = await call('POST engine/collaboration/:id/action', { id: selected.id, body: { action: 'wait.resolve', payload } })
      await reload()
      notify(pt(t, 'members.collab.wait.resolved'))
      return result
    } catch (failure) {
      const message = errText(failure); setError(message); notify(message)
      await reload()
      throw failure
    } finally { setBusy(false) }
  }
  const reconcileWait = async (decisionId, reason) => {
    if (!selected) return undefined
    setBusy(true); setError('')
    try {
      const result = await call('POST engine/collaboration/:id/action', { id: selected.id, body: {
        action: 'wait.reconcile', payload: { decisionId, reason: String(reason ?? '').trim() },
      } })
      await reload()
      notify(pt(t, 'members.collab.wait.reconciled'))
      return result
    } catch (failure) {
      const message = errText(failure); setError(message); notify(message)
      await reload()
      throw failure
    } finally { setBusy(false) }
  }

  const defaultPlanForm = current => {
    const investigator = executionRoles.find(role => role.workType === 'investigation') ?? executionRoles[0]
    const developer = executionRoles.find(role => ['development', 'other'].includes(role.workType)
      && role.id !== investigator?.id) ?? executionRoles.find(role => ['development', 'other'].includes(role.workType))
    const reviewer = executionRoles.find(role => role.workType === 'review')
    const tasks = []
    if (investigator) tasks.push({ key: 't1', id: '', title: pt(t, 'members.collab.defaultPlan.t1.title'),
      description: pt(t, 'members.collab.defaultPlan.t1.description'), roleId: investigator.id,
      proposedName: pt(t, 'members.collab.defaultPlan.t1.name'), dependsOn: '',
      requiredOutputs: pt(t, 'members.collab.defaultPlan.t1.outputs') })
    if (developer) tasks.push({ key: `t${tasks.length + 1}`, id: '', title: pt(t, 'members.collab.defaultPlan.t2.title'),
      description: pt(t, 'members.collab.defaultPlan.t2.description'), roleId: developer.id,
      proposedName: pt(t, 'members.collab.defaultPlan.t2.name'),
      dependsOn: tasks.length ? 't1' : '', requiredOutputs: pt(t, 'members.collab.defaultPlan.t2.outputs') })
    if (reviewer) tasks.push({ key: `t${tasks.length + 1}`, id: '', title: pt(t, 'members.collab.defaultPlan.t3.title'),
      description: pt(t, 'members.collab.defaultPlan.t3.description'), roleId: reviewer.id,
      proposedName: pt(t, 'members.collab.defaultPlan.t3.name'),
      dependsOn: tasks.length ? `t${tasks.length}` : '', requiredOutputs: pt(t, 'members.collab.defaultPlan.t3.outputs') })
    return { title: current ? pt(t, 'members.collab.defaultPlan.reviseTitle', { title: current.title }) : pt(t, 'members.collab.defaultPlan.title'),
      summary: '', rationale: '', tasks, newRoles: [] }
  }
  const openPlanEditor = () => {
    if (!selected) return
    const current = selected.currentPlan
    let initial
    if (current) {
      const keyById = new Map((current.tasks ?? []).map((task, index) => [task.id, task.key || `t${index + 1}`]))
      initial = {
        title: pt(t, 'members.collab.defaultPlan.reviseTitle', { title: current.title }), summary: current.summary ?? '', rationale: current.rationale ?? '',
        newRoles: [],
        tasks: (current.tasks ?? []).map((task, index) => ({
          key: task.key || `t${index + 1}`, id: task.id, title: task.title, description: task.description ?? '',
          roleId: task.roleId, proposedName: task.instanceName ?? '',
          dependsOn: (task.dependsOn ?? []).map(id => keyById.get(id)).filter(Boolean).join(', '),
          originalOutputs: task.requiredOutputs ?? [], requiredOutputs: (task.requiredOutputs ?? []).join(', '),
        })),
      }
    } else initial = defaultPlanForm(null)
    setPlanForm(initial); setError('')
  }
  const submitPlan = async () => {
    if (!selected || !planForm) return
    const keys = planForm.tasks.map(row => row.key)
    const newRoles = Array.isArray(planForm.newRoles) ? planForm.newRoles : []
    const roleKeys = newRoles.map(row => row.key)
    if (new Set(keys).size !== keys.length) { setError(pt(t, 'members.collab.task.titleRequired')); return }
    for (const role of newRoles) {
      if (!String(role.name ?? '').trim()) { setError(pt(t, 'members.collab.role.nameRequired')); return }
    }
    for (const row of planForm.tasks) {
      if (!String(row.title ?? '').trim() || !row.roleId) { setError(pt(t, 'members.collab.task.titleRequired')); return }
      if (String(row.roleId).startsWith('new:') && !roleKeys.includes(String(row.roleId).slice(4))) {
        setError(pt(t, 'members.collab.task.titleRequired')); return
      }
      for (const dep of depList(row.dependsOn)) {
        if (!keys.includes(dep)) { setError(pt(t, 'members.collab.task.depMissing', { key: row.key, dep })); return }
      }
    }
    const payload = {
      title: planForm.title.trim() || undefined,
      summary: planForm.summary.trim(),
      rationale: planForm.rationale.trim(),
      newRoles: newRoles.map(row => ({
        key: row.key,
        content: { name: row.name.trim(), summary: row.summary?.trim() ?? '', workType: row.workType || 'other',
          responsibilities: row.responsibilities?.trim() ?? '', prompt: row.prompt?.trim() ?? '', backend: 'dsh' },
      })),
      tasks: planForm.tasks.map(row => ({
        key: row.key,
        ...(row.id ? { id: row.id } : {}),
        title: row.title.trim(),
        description: row.description.trim(),
        ...(String(row.roleId).startsWith('new:') ? { roleKey: String(row.roleId).slice(4) } : { roleId: row.roleId }),
        ...(!row.id && row.proposedName.trim() ? { proposedInstance: { name: row.proposedName.trim() } } : {}),
        dependsOn: depList(row.dependsOn),
        requiredOutputs: row.originalOutputs?.join(', ')===row.requiredOutputs ? row.originalOutputs :
          [...new Set([...(row.originalOutputs??[]),...listOf(row.requiredOutputs)])],
      })),
    }
    const result = await action(selected, 'plan.propose', payload)
    if (!result) return
    setPlanForm(undefined)
    const proposed = result.proposedPlan
    if (result.autoAdopted) {
      notify(pt(t, 'members.collab.plan.autoAdoptedDone', { revision: result.currentPlan?.revision ?? '' }))
    } else if (proposed) {
      notify(pt(t, 'members.collab.plan.proposedDone', { revision: proposed.revision }))
    }
  }
  const announcePlan = text => {
    setPlanNotice(text); notify(text)
    setTimeout(() => planNoticeRef.current?.focus?.(), 0)
  }
  const adoptPlan = async plan => {
    if (!selected) return
    const result = await action(selected, 'plan.adopt', {
      planId: plan.id, requestId: planRequestId(selected.id, plan.id, 'adopt'),
      revision: plan.revision, replyCode: plan.replyCode ?? '',
    })
    if (result) {
      const replayed = result.planDecisionOutcome === 'replayed' || result.replayed === true || result.outcome === 'replayed'
      const text = replayed
        ? pt(t, 'members.collab.plan.replayedDone')
        : pt(t, 'members.collab.plan.adoptedDone', { revision: result.currentPlan?.revision ?? plan.revision })
      announcePlan(text)
    }
  }
  const revisePlan = async () => {
    if (!selected || !reviseTarget) return
    if (!reviseReason.trim()) { setError(pt(t, 'members.collab.plan.requestChangesRequired')); return }
    const result = await action(selected, 'plan.revise', {
      planId: reviseTarget.id, reason: reviseReason.trim(),
      requestId: planRequestId(selected.id, reviseTarget.id, 'revise'),
      revision: reviseTarget.revision, replyCode: reviseTarget.replyCode ?? '',
    })
    if (result) {
      setReviseTarget(undefined); setReviseReason('')
      const replayed = result.planDecisionOutcome === 'replayed' || result.replayed === true || result.outcome === 'replayed'
      announcePlan(pt(t, replayed ? 'members.collab.plan.replayedDone' : 'members.collab.plan.requestChangesDone'))
    }
  }
  const observationAction = async (name, promptId) => {
    if (!selected || !promptId) return
    await action(selected, name, { promptId })
  }
  const rejectPlan = async () => {
    if (!selected || !rejectTarget) return
    const result = await action(selected, 'plan.reject', {
      planId: rejectTarget.id, reason: rejectReason.trim(),
      requestId: planRequestId(selected.id, rejectTarget.id, 'reject'),
      revision: rejectTarget.revision, replyCode: rejectTarget.replyCode ?? '',
    })
    if (result) {
      setRejectTarget(undefined); setRejectReason('')
      const replayed = result.planDecisionOutcome === 'replayed' || result.replayed === true || result.outcome === 'replayed'
      announcePlan(pt(t, replayed ? 'members.collab.plan.replayedDone' : 'members.collab.plan.rejectedDone'))
    }
  }
  const updateTaskStatus = async (task, status) => {
    if (!selected) return
    if (['stopped', 'obsolete'].includes(status)) {
      setCancellation({ collaborationId: selected.id, planId: selected.currentPlanId, taskId: task.id, status,
        cancellationReason: task.cancellationReason ?? '', cancellationImpact: task.cancellationImpact ?? '' })
      return
    }
    await action(selected, 'task.update', { taskId: task.id, status })
  }
  const openReplace = () => {
    if (!selected) return
    const currentCoordinator = selected.coordinator
    const sameRole = coordinatorRoles.find(role => role.id === currentCoordinator?.roleId)
    const target = sameRole ?? coordinatorRoles[0]
    setReplaceForm({ roleId: target?.id ?? 'role-builtin-coordinator', name: '', reason: '' })
    setError(''); setReplaceOpen(true)
  }
  const replaceCoordinator = async () => {
    if (!selected) return
    const result = await action(selected, 'coordinator.replace', {
      roleId: replaceForm.roleId || undefined,
      ...(replaceForm.name.trim() ? { name: replaceForm.name.trim() } : {}),
      ...(replaceForm.reason.trim() ? { reason: replaceForm.reason.trim() } : {}),
    })
    if (result) {
      setReplaceOpen(false)
      notify(pt(t, 'members.collab.coordinator.replaced', { id: result.coordinator?.id ?? '' }))
    }
  }
  const markUnavailable = async unavailable => {
    if (!selected) return
    if (unavailable) { setUnavailableReason(''); setUnavailableOpen(true); return }
    const result = await action(selected, 'coordinator.unavailable', { unavailable: false })
    if (result) notify(pt(t, 'members.collab.coordinator.unavailableDone'))
  }
  const submitUnavailable = async () => {
    if (!selected) return
    const result = await action(selected, 'coordinator.unavailable', {
      unavailable: true, reason: unavailableReason.trim(),
    })
    if (result) { setUnavailableOpen(false); notify(pt(t, 'members.collab.coordinator.unavailableDone')) }
  }
  const togglePolicy = async patch => {
    if (!selected) return
    const autoAdopt = Array.isArray(selected.policy?.autoAdopt) ? selected.policy.autoAdopt : []
    const next = {
      autoAdopt: patch.autoAdopt ?? autoAdopt,
      autoWake: patch.autoWake ?? selected.policy?.autoWake === true,
      autoRun: patch.autoRun ?? selected.policy?.autoRun === true,
      autoDispatch: patch.autoDispatch ?? selected.policy?.autoDispatch === true,
      autoAcceptConclusion: patch.autoAcceptConclusion ?? selected.policy?.autoAcceptConclusion === true,
      autoStart: patch.autoStart ?? selected.policy?.autoStart === true,
    }
    const result = await action(selected, 'policy.set', next)
    if (result) notify(pt(t, 'members.collab.policy.saved'))
  }
  const setStatus = async status => {
    if (!selected) return
    const result = await action(selected, 'status.set', { status })
    if (result) notify(pt(t, status === 'paused' ? 'members.collab.status.pausedDone' : 'members.collab.status.resumedDone'))
  }
  const wake = async () => {
    if (!selected) return
    const result = await action(selected, 'coordinator.wake', { reason: pt(t, 'members.collab.events.wakeReason') })
    if (result) notify(pt(t, 'members.collab.events.woke', { id: result.runningWakeup?.id ?? '' }))
  }
  const finishWakeup = async () => {
    if (!selected?.runningWakeup) return
    const result = await action(selected, 'wakeup.finish', { wakeupId: selected.runningWakeup.id, note: '' })
    if (result) notify(pt(t, 'members.collab.events.wakeDone'))
  }
  const openSuggestion = () => {
    setSuggestionForm({ instanceId: members[0]?.id ?? '', kind: 'reinforce', note: '' })
    setError(''); setSuggestionOpen(true)
  }
  const submitSuggestion = async () => {
    if (!selected) return
    if (!suggestionForm.note.trim()) return
    const result = await action(selected, 'suggestion.add', {
      ...(suggestionForm.instanceId ? { instanceId: suggestionForm.instanceId } : {}),
      kind: suggestionForm.kind, note: suggestionForm.note.trim(),
    })
    if (result) {
      setSuggestionOpen(false); notify(pt(t, 'members.collab.suggestions.added'))
    }
  }
  const resolveSuggestion = async (suggestion, status) => {
    if (!selected) return
    const result = await action(selected, 'suggestion.resolve', { suggestionId: suggestion.id, status, note: '' })
    if (result) notify(pt(t, 'members.collab.suggestions.resolved'))
  }
  const openConclusion = () => {
    setConclusionForm({ planId: selected.currentPlanId, summary: '', confirmed: '', counterEvidence: '', openQuestions: '', evidenceRefs: '',
      designChoices: '', impact: '', verification: '', nextSteps: '',
      deliverables: '', problems: '', options: '', acIds: '', risks: '', steps: '', claims: '' })
    setError(''); setConclusionOpen(true)
  }
  const deliverablesOf = text => String(text ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
    const parts = line.split('|').map(part => part.trim()).filter(Boolean)
    return parts.length >= 3
      ? { taskId: parts[0], output: parts[1], evidenceRef: parts[2] }
      : { output: parts[0] ?? '', evidenceRef: parts[1] ?? '' }
  })
  const submitConclusion = async () => {
    if (!selected) return
    if (!conclusionForm.summary.trim()) { setError(pt(t, 'members.collab.conclusion.summaryRequired')); return }
    const result = await action(selected, 'conclusion.submit', {
      planId: conclusionForm.planId,
      designChoices: listOf(conclusionForm.designChoices),
      impact: listOf(conclusionForm.impact),
      verification: listOf(conclusionForm.verification),
      nextSteps: listOf(conclusionForm.nextSteps),
      summary: conclusionForm.summary.trim(),
      confirmed: listOf(conclusionForm.confirmed),
      counterEvidence: listOf(conclusionForm.counterEvidence),
      openQuestions: listOf(conclusionForm.openQuestions),
      evidenceRefs: listOf(conclusionForm.evidenceRefs),
      deliverables: deliverablesOf(conclusionForm.deliverables),
      problems: listOf(conclusionForm.problems),
      options: listOf(conclusionForm.options),
      acIds: listOf(conclusionForm.acIds),
      risks: listOf(conclusionForm.risks),
      steps: listOf(conclusionForm.steps),
      ...(parseClaimsInput(conclusionForm.claims, selected?.goalId).length ? { claims: parseClaimsInput(conclusionForm.claims, selected?.goalId) } : {}),
    })
    if (result) { setConclusionOpen(false); notify(pt(t, 'members.collab.conclusion.submittedDone')) }
  }
  const decideConclusion = async (conclusion, accept) => {
    if (!selected) return
    const result = await action(selected, 'conclusion.decide', { conclusionId: conclusion.id, accept, note: '' })
    if (result) notify(pt(t, accept
      ? (result.accepted === false ? 'members.collab.claims.staleNotified' : 'members.collab.conclusion.acceptedDone')
      : 'members.collab.conclusion.rejectedDone'))
  }
  const openMessage = () => {
    setMessageForm({ fromInstanceId: '', toInstanceId: '', kind: 'observation', taskId: '', expectedAction: '', evidenceRefs: '', claims: '', body: '' })
    setError(''); setMessageOpen(true)
  }
  const submitMessage = async () => {
    if (!selected || !messageForm.body.trim()) return
    const evidenceRefs = listOf(messageForm.evidenceRefs)
    const result = await action(selected, 'message.add', {
      ...(messageForm.fromInstanceId ? { fromInstanceId: messageForm.fromInstanceId } : {}),
      ...(messageForm.toInstanceId ? { toInstanceId: messageForm.toInstanceId } : {}),
      ...(parseClaimsInput(messageForm.claims, selected?.goalId).length ? { claims: parseClaimsInput(messageForm.claims, selected?.goalId) } : {}),
      kind: messageForm.kind,
      ...(messageForm.taskId ? { taskId: messageForm.taskId } : {}),
      ...(messageForm.expectedAction.trim() ? { expectedAction: messageForm.expectedAction.trim() } : {}),
      ...(evidenceRefs.length ? { evidenceRefs } : {}),
      body: messageForm.body.trim(),
    })
    if (result) { setMessageOpen(false); notify(pt(t, 'members.collab.messages.sent')) }
  }
  const openReply = message => {
    setReplyTarget(message)
    setReplyForm({ evidenceRefs: '', actionResult: '', resolved: false, body: '' })
    setError(''); setMessageNotice('')
  }
  const submitReply = async () => {
    if (!selected || !replyTarget || !replyForm.body.trim()) return
    const evidenceRefs = listOf(replyForm.evidenceRefs)
    if (replyTarget.toInstanceId && !evidenceRefs.length) {
      const message = pt(t, 'members.collab.messages.replyEvidenceRequired')
      setError(message); notify(message); return
    }
    if (replyTarget.toInstanceId && replyTarget.expectedAction && !replyForm.actionResult.trim()) {
      const message = pt(t, 'members.collab.messages.replyResultRequired')
      setError(message); notify(message); return
    }
    const result = await action(selected, 'message.add', {
      ...(replyTarget.toInstanceId ? { fromInstanceId: replyTarget.toInstanceId } : {}),
      kind: 'answer',
      replyTo: replyTarget.id,
      ...(replyTarget.taskId ? { taskId: replyTarget.taskId } : {}),
      ...(evidenceRefs.length ? { evidenceRefs } : {}),
      ...(replyForm.actionResult.trim() ? { actionResult: replyForm.actionResult.trim() } : {}),
      ...(replyForm.resolved ? { resolved: true } : {}),
      body: replyForm.body.trim(),
    })
    if (result) {
      const done = pt(t, 'members.collab.messages.replySent')
      setReplyTarget(undefined); setMessageNotice(done); notify(done)
    }
  }
  const readMessage = async (message, receipt) => {
    if (!selected) return
    const result = await action(selected, 'message.read', { messageId: message.id, instanceId: receipt.instanceId })
    if (result) setMessageNotice(pt(t, 'members.collab.messages.readDone', { instance: receipt.instanceId }))
  }
  const retryMessage = async (message, receipt) => {
    if (!selected) return
    const result = await action(selected, 'message.retry', { messageId: message.id, instanceId: receipt.instanceId })
    if (!result) return
    const updated = (result.messages ?? []).find(item => item.id === message.id)
    const next = (updated?.receipts ?? []).find(item => item.instanceId === receipt.instanceId)
    if (next?.deliveryStatus === 'failed') {
      setMessageNotice(pt(t, 'members.collab.messages.retryFailed', { error: next.lastDeliveryError ?? '' }))
    } else {
      setMessageNotice(pt(t, 'members.collab.messages.retryDone', { message: message.id, instance: receipt.instanceId }))
    }
  }
  const backfillRange = async (fromSeq, toSeq) => {
    if (!selected) return
    const result = await action(selected, 'message.backfill', { fromSeq, toSeq })
    if (!result) return
    const backfill = result.backfill ?? {}
    const missing = (backfill.missingRanges ?? []).map(([from, to]) => `${from}–${to}`).join('、')
    setMessageNotice(pt(t, 'members.collab.messages.backfillDone', {
      from: fromSeq, to: toSeq, count: backfill.messages?.length ?? 0,
      missing: missing || pt(t, 'members.collab.messages.backfillNone'),
    }))
  }
  const jumpToMessage = id => {
    const element = typeof document !== 'undefined' && document.getElementById ? document.getElementById(`sa-msg-${id}`) : null
    if (element) { element.scrollIntoView?.({ block: 'center' }); element.focus?.() }
  }
  const loadMessageBody = async (collabId, messageId, cursor, existingPages, replace = false) => {
    const requestId = ++bodyRequestRef.current
    setBodyViewer(current => current && current.collabId === collabId && current.messageId === messageId
      ? { ...current, loading: true, error: '',
        ...(replace ? { pages: [], text: '', nextCursor: undefined, hasMore: false, done: false } : {}) }
      : current)
    try {
      const page = await call('POST engine/collaboration/:id/action', { id: collabId, body: {
        action: 'message.page', payload: { messageId, ...(cursor ? { cursor } : {}) } } })
      if (requestId !== bodyRequestRef.current) return
      const pages = [...existingPages, page]
      setBodyViewer(current => {
        if (!current || current.collabId !== collabId || current.messageId !== messageId) return current
        const nextCursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined
        return { ...current, pages, text: pages.map(entry => entry.text ?? '').join(''),
          nextCursor, hasMore: page.hasMore === true && Boolean(nextCursor), done: page.done === true || page.hasMore !== true,
          loading: false, error: '', totalChars: page.totalChars ?? current.totalChars,
          totalBytes: page.totalBytes ?? current.totalBytes, sha256: page.sha256 ?? current.sha256,
          bodyStatus: page.bodyStatus ?? current.bodyStatus, bodyRef: page.bodyRef ?? current.bodyRef }
      })
    } catch (failure) {
      if (requestId !== bodyRequestRef.current) return
      setBodyViewer(current => current && current.collabId === collabId && current.messageId === messageId
        ? { ...current, loading: false, error: errText(failure) || pt(t, 'members.collab.messages.bodyLoadFailed') } : current)
    }
  }
  const openMessageBody = item => {
    if (!selected) return
    const view = { collabId: selected.id, messageId: item.id, pages: [], text: '', nextCursor: undefined, hasMore: false,
      done: false, loading: true, error: '', totalChars: undefined, totalBytes: undefined, sha256: item.sha256 ?? undefined,
      bodyStatus: item.bodyStatus ?? 'complete', bodyRef: item.bodyRef ?? `message:${selected.id}:${item.id}` }
    setBodyViewer(view)
    void loadMessageBody(view.collabId, view.messageId, undefined, [], true)
  }
  const closeMessageBody = () => {
    bodyRequestRef.current += 1
    setBodyViewer(undefined)
  }
  const loadMoreMessageBody = () => {
    if (!bodyViewer || bodyViewer.loading) return
    if (bodyViewer.nextCursor) void loadMessageBody(bodyViewer.collabId, bodyViewer.messageId, bodyViewer.nextCursor, bodyViewer.pages)
    else void loadMessageBody(bodyViewer.collabId, bodyViewer.messageId, undefined, [], true)
  }
  const runCoordinator = async () => {
    if (!selected) return
    setBusy(true); setError('')
    try {
      const result = await call('POST engine/collaboration/:id/action', { id: selected.id, body: {
        action: 'coordinator.run', payload: { reason: pt(t, 'members.collab.events.wakeReason') },
      } })
      await reload()
      const run = result?.coordinatorRun
      if (run?.status === 'failed') {
        const message = pt(t, 'members.collab.events.modelFailed', { error: run.error ?? '' })
        setError(message); notify(message)
      } else if (run) {
        notify(pt(t, 'members.collab.events.modelDone', {
          action: pt(t, `members.collab.events.modelAction.${run.action}`),
        }))
      }
    } catch (failure) {
      const message = errText(failure); setError(message); notify(message)
    } finally { setBusy(false) }
  }
  const dispatchTask = async task => {
    if (!selected) return
    setBusy(true); setError('')
    try {
      const result = await call('POST engine/collaboration/:id/action', { id: selected.id, body: {
        action: 'task.dispatch', payload: { taskId: task.id, run: true },
      } })
      await reload()
      const ticketId = result?.dispatchedTicket?.id ?? ''
      if (result?.dispatchScheduled) notify(pt(t, 'members.collab.task.dispatchedRun', { ticket: ticketId }))
      else if (result?.dispatchSkipped) notify(pt(t, 'members.collab.task.dispatchSkipped', { ticket: ticketId, reason: result.dispatchSkipped }))
      else notify(pt(t, 'members.collab.task.dispatched', { ticket: ticketId }))
    } catch (failure) {
      const message = errText(failure); setError(message); notify(message)
    } finally { setBusy(false) }
  }
  const resolveMessage = async message => {
    if (!selected) return
    const result = await action(selected, 'message.resolve', {
      messageId: message.id,
      ...(message.toInstanceId ? { instanceId: message.toInstanceId } : {}),
    })
    if (result) notify(pt(t, 'members.collab.messages.resolved'))
  }
  const eventSummary = event => {
    const p = event.payload ?? {}
    if (p.nodeId) return `${p.nodeId}${p.status ? ` · ${p.status}` : ''}${p.iteration ? ` · i${p.iteration}.a${p.attempt ?? 0}` : ''}`
    if (p.endpoint) return `${p.endpoint}${p.implementTicketId ? ` · ${p.implementTicketId}` : ''}`
    if (p.goalId && p.state) return `${p.goalId} · ${p.state}`
    if (p.taskId && p.title) return `${p.taskId} · ${p.title}`
    if (p.messageId) return `${p.messageId}${p.kind ? ` · ${p.kind}` : ''}`
    if (p.taskId) return p.taskId
    if (p.planId) return p.planId
    if (p.wakeupId) return p.wakeupId
    if (p.suggestionId) return p.suggestionId
    if (p.conclusionId) return p.conclusionId
    if (p.runId) return `${p.runId}${p.error ? ` · ${p.error}` : ''}`
    if (p.previous || p.instanceId) return `${p.previous ?? '—'} → ${p.instanceId ?? '—'}`
    if (p.reason) return p.reason
    if (p.title) return p.title
    return ''
  }

  if (resource.error && !data) {
    const code = String(resource.error?.details?.errorI18n?.code ?? resource.error?.details?.i18n?.code ?? resource.error?.errorI18n?.code ?? '')
    if (code === 'coordination.store-corrupt') {
      return <Section title={pt(t, 'members.collab.title')}>
        <div className="sa-role-warning" role="alert" data-wait-corrupt="true">
          <span>{pt(t, 'members.collab.wait.corrupt')}：{errText(resource.error)}</span>
          <Button size="sm" variant="outline" onClick={() => { void reload() }}>{pt(t, 'members.collab.wait.reload')}</Button>
        </div>
      </Section>
    }
    return <ErrorState error={resource.error} onRetry={() => { void reload() }} />
  }
  if (!data) return <Skeleton rows={5} />
  const closed = selected?.status === 'closed'
  const unavailable = selected?.coordinatorUnavailable === true
  const autoAdoptOn = Array.isArray(selected?.policy?.autoAdopt) && selected.policy.autoAdopt.includes('ordinary')
  const autoAdoptInitialOn = Array.isArray(selected?.policy?.autoAdopt) && selected.policy.autoAdopt.includes('initial')
  const autoWakeOn = selected?.policy?.autoWake === true
  const autoRunOn = selected?.policy?.autoRun === true
  const autoDispatchOn = selected?.policy?.autoDispatch === true
  const autoAcceptConclusionOn = selected?.policy?.autoAcceptConclusion === true
  const collabBudget = selected?.budget && typeof selected.budget === 'object' ? selected.budget : {}
  const usedTokens = Math.max(0, Number(collabBudget.usedTokens) || 0)
  const usedRuns = Math.max(0, Number(collabBudget.usedRuns) || 0)
  const budgetText = pt(t, 'members.collab.budget.line', {
    tokens: usedTokens,
    runs: usedRuns,
    maxRuns: Number.isFinite(collabBudget.maxRuns) ? ` / ${collabBudget.maxRuns}` : '',
  })
  const coordinatorRuns = Array.isArray(selected?.coordinator?.runs) ? selected.coordinator.runs.slice(-5).reverse() : []
  const archiveEntries = Array.isArray(selected?.staleArchive) ? selected.staleArchive.slice().reverse() : []
  const visibleArchive = showArchive ? archiveEntries : archiveEntries.slice(0, 3)
  const archiveKindText = kind => {
    const map = { approval: 'approval', response: 'response', verification: 'verification',
      'plan-decision': 'planDecision', 'plan-reply': 'planReply', message: 'message',
      'wait-resolution': 'waitResolution', 'external-decision': 'externalDecision' }
    return map[kind] ? pt(t, `members.collab.stale.archive.${map[kind]}`) : String(kind ?? '—')
  }
  const archiveVersionText = version => {
    const parts = []
    if (version?.contractRevision !== undefined && version?.contractRevision !== null) parts.push(`r${version.contractRevision}`)
    if (version?.target) parts.push(String(version.target))
    if (version?.planRevision !== undefined && version?.planRevision !== null) parts.push(`p${version.planRevision}`)
    return parts.join(' · ') || '—'
  }
  const archiveSourceText = source => {
    if (source === undefined || source === null || source === '') return '—'
    if (typeof source === 'string') return source
    return source.instanceId ?? source.id ?? source.kind ?? JSON.stringify(source)
  }
  const decisionModalOpen = Boolean(planForm || reviseTarget || rejectTarget || cancellation
    || messageOpen || replyTarget || conclusionOpen)
  const staleNotice = staleConflict
    ? <div className="sa-role-warning sa-ck-stale-conflict" role="alert" tabIndex={-1} ref={staleAlertRef} data-stale-conflict="true">
      <strong>{pt(t, 'members.collab.stale.conflict.title')}</strong>
      <span>{staleConflict.message}</span>
      <span>{pt(t, 'members.collab.stale.conflict.keep')}</span>
      <div className="sa-actions">
        <Button size="sm" variant="outline" onClick={() => { void retryStale() }}>{pt(t, 'members.collab.stale.conflict.retry')}</Button>
      </div>
    </div>
    : null
  return <>
    <Section title={pt(t, 'members.collab.title')} hint={pt(t, 'members.collab.hint')}>
      <div className="sa-role-toolbar">
        <span className="sa-hint">{pt(t, 'members.collab.count', {
          total: collaborations.length, active: collaborations.filter(c => ['preparing', 'active'].includes(c.status)).length })}</span>
        <div className="sa-actions">
          <Button size="sm" variant="primary" disabled={busy} onClick={openCreate}>{pt(t, 'members.collab.new')}</Button>
        </div>
      </div>
      {data.readProblem ? <p className="sa-error" role="alert">{data.readProblem}</p> : null}
      {error ? <p className="sa-error" role="alert">{error}</p> : null}
      {!decisionModalOpen ? staleNotice : null}
      {planNotice ? <p className="sa-hint" role="status" aria-live="polite" tabIndex={-1} ref={planNoticeRef} data-plan-notice>{planNotice}</p> : null}
      <div className="sa-panes">
        <div className="sa-pane sa-pane-aside">
          <nav className="sa-bot-nav member-nav" aria-label={pt(t, 'members.collab.title')}>
            {collaborations.length ? collaborations.map(collab => <button key={collab.id} type="button" className="sa-row sa-bot-row"
              aria-current={selected?.id === collab.id} onClick={() => { setSelectedId(collab.id); setError('') }}>
              <span className="sa-bot-avatar" aria-hidden="true">{String(collab.title ?? collab.id).trim().slice(0, 1).toUpperCase()}</span>
              <div className="sa-row-main mn-body">
                <div className="sa-bot-row-head">
                  <span className="mn-name">{collab.title}</span>
                  <Tag tone={COLLAB_STATUS_TONE[collab.status] ?? 'quiet'}>{pt(t, collabStatusKey(collab.status))}</Tag>
                </div>
                <span className="sa-hint">{collab.goal?.title ?? collab.goalId}</span>
                <span className="sa-hint">{collab.coordinator?.name ?? collab.coordinatorInstanceId ?? '—'} · {collab.currentPlanId
                  ? `r${collab.currentPlanRevision}` : pt(t, 'members.collab.plan.none')}
                  {collab.proposedPlans?.length ? ` · ${pt(t, 'members.collab.plan.pendingCount', { count: collab.proposedPlans.length })}` : ''}</span>
              </div>
            </button>) : <EmptyState title={pt(t, 'members.collab.empty')} hint={pt(t, 'members.collab.emptyHint')} />}
          </nav>
        </div>
        <div className="sa-pane sa-role-detail">
          {selected ? <>
            <div className="member-top">
              <span className="node-avatar sa-bot-avatar-lg" aria-hidden="true">{String(selected.title ?? selected.id).trim().slice(0, 1).toUpperCase()}</span>
              <div className="member-id">
                <h2>{selected.title}</h2>
                <div className="member-meta">
                  <span className="sa-mono">{selected.id}</span>
                  <Tag tone={COLLAB_STATUS_TONE[selected.status] ?? 'quiet'}>{pt(t, collabStatusKey(selected.status))}</Tag>
                  <span className="sa-hint">{selected.goal?.title ?? selected.goalId}</span>
                  {selected.currentPlanRevision ? <span className="sa-hint">r{selected.currentPlanRevision}</span> : null}
                </div>
                {selected.objective ? <p className="sa-hint">{selected.objective}</p> : null}
              </div>
              <div className="member-actions sa-actions">
                {!closed && ['preparing', 'active'].includes(selected.status)
                  ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void setStatus('paused') }}>{pt(t, 'members.collab.status.pause')}</Button> : null}
                {!closed && selected.status === 'paused'
                  ? <Button size="sm" variant="outline" disabled={busy} onClick={() => { void setStatus(selected.currentPlanId ? 'active' : 'preparing') }}>{pt(t, 'members.collab.status.resume')}</Button> : null}
                {!closed && (unavailable
                  ? <Button size="sm" variant="outline" disabled={busy} onClick={() => { void markUnavailable(false) }}>{pt(t, 'members.collab.coordinator.restore')}</Button>
                  : <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void markUnavailable(true) }}>{pt(t, 'members.collab.coordinator.markUnavailable')}</Button>)}
                {!closed ? <Button size="sm" variant="outline" disabled={busy} onClick={openReplace}>{pt(t, 'members.collab.coordinator.replace')}</Button> : null}
              </div>
            </div>
            {unavailable ? <div className="sa-role-warning" role="status">
              {selected.coordinatorNote
                ? pt(t, 'members.collab.coordinator.unavailable', { reason: selected.coordinatorNote })
                : pt(t, 'members.collab.coordinator.unavailableGeneric')}
            </div> : null}
            {closed ? <p className="sa-hint">{pt(t, 'members.collab.conclusion.closed')}</p> : null}
            {Array.isArray(selected.invalidations) && selected.invalidations.length
              ? <div className="sa-role-warning" role="status" aria-live="polite" data-wait-invalidations="true">
                <strong>{pt(t, 'members.collab.stale.summary', { count: selected.invalidations.length })}</strong>
                <span>{pt(t, 'members.collab.stale.reason')}</span>
                <ul className="sa-wait-invalidations">
                  {selected.invalidations.map(fact => <li key={fact.key} data-invalidation-key={fact.key}>
                    <Tag tone="danger">{pt(t, 'members.collab.stale.invalid')}</Tag>{' '}
                    <span className="sa-mono sa-ck-wrap">{`r${fact.from?.planRevision ?? '—'} / ${fact.from?.planId ?? '—'} → r${fact.to?.planRevision ?? '—'} / ${fact.to?.planId ?? '—'} · ${fact.inputKind ?? ''} · ${fact.reasonCode ?? ''}`}</span>
                  </li>)}
                </ul>
              </div> : null}

            {/* Compact human coordinator line */}
            {selected.coordinator ? <div className="sa-coord-summary-bar">
              <span className="sa-ck-evidence-title">{pt(t, 'members.collab.coordinator.title')}</span>
              <span className="sa-plan-task-title">{selected.coordinator.name}</span>
              <Tag tone={selected.coordinator.status === 'running' ? 'info' : selected.coordinator.status === 'idle' ? 'outline' : 'quiet'}>
                {pt(t, `members.instances.status.${selected.coordinator.status}`)}
              </Tag>
              <span className="sa-hint">{selected.coordinator.role?.name ?? selected.coordinator.roleId}</span>
              <button type="button" className="sa-link-button" onClick={() => navigate({ page: 'members', member: 'instances', id: selected.coordinator.id })}>{pt(t, 'members.collab.coordinator.openInstance')}</button>
            </div> : <p className="sa-hint">{pt(t, 'members.collab.coordinator.none')}</p>}

            <WaitCyclesSection t={t} collab={selected} busy={busy} closed={closed} onResolve={resolveWait}
              onReconcile={reconcileWait} navigate={navigate} onJumpMessage={jumpToMessage} onReload={reload} />

            {/* Primary Layer 1: Plan proposals & current task assignments */}
            <div className="sa-instance-section">
              <div className="sa-instance-section-head">
                <span className="sa-ck-evidence-title">{pt(t, 'members.collab.plan.title')}</span>
                {!closed ? <Button size="sm" variant="outline" disabled={busy || unavailable || selected.status === 'paused'}
                  onClick={openPlanEditor}>{pt(t, selected.currentPlan ? 'members.collab.plan.revise' : 'members.collab.plan.draftInitial')}</Button> : null}
              </div>
              {(selected.proposedPlans ?? []).map(plan => <div key={plan.id} className="sa-plan-proposal">
                {plan.replyCode ? <p className="sa-hint">{pt(t, 'members.collab.plan.replyHint', { code: plan.replyCode, revision: plan.revision })}</p> : null}
                <div className="sa-plan-task-head">
                  <span className="sa-ck-evidence-title">{pt(t, 'members.collab.plan.proposedTitle', { revision: plan.revision })}</span>
                  <Tag tone={CHANGE_TONE[plan.changeClass] ?? 'quiet'}>{pt(t, `members.collab.change.${plan.changeClass}`)}</Tag>
                  <span className="sa-plan-task-title">{plan.title}</span>
                  {!closed ? <>
                    <Button size="sm" variant="primary" disabled={busy} onClick={() => { void adoptPlan(plan) }}>{pt(t, 'members.collab.plan.adopt')}</Button>
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => { setReviseTarget(plan); setReviseReason('') }}>{pt(t, 'members.collab.plan.requestChanges')}</Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setRejectTarget(plan); setRejectReason('') }}>{pt(t, 'members.collab.plan.reject')}</Button>
                  </> : null}
                </div>
                {selected.observation && plan.changeClass === 'ordinary'
                  && (selected.observation.planId
                    ? selected.observation.planId === plan.id
                    : plan.id === (selected.proposedPlans ?? [])[0]?.id)
                  ? <ObservationPanel t={t} observation={selected.observation} busy={busy}
                    onAction={(name, promptId) => { void observationAction(name, promptId) }} /> : null}
                {plan.summary ? <p className="sa-hint">{plan.summary}</p> : null}
                {plan.rationale ? <p className="sa-hint">{plan.rationale}</p> : null}
                {Array.isArray(plan.newRoles) && plan.newRoles.length ? <div className="sa-plan-new-roles">
                  <span className="sa-field-head">{pt(t, 'members.collab.plan.newRoles')}</span>
                  <ul className="sa-list">{plan.newRoles.map(entry => <li key={entry.key || entry.roleId} className="sa-hint">
                    <span className="sa-mono">{entry.roleId || entry.key}</span>
                    <Tag tone={entry.reused ? 'info' : 'quiet'}>{pt(t, entry.reused
                      ? 'members.collab.plan.newRoleReused' : 'members.collab.plan.newRoleCreated')}</Tag>
                    {entry.content?.name || entry.reason ? ` · ${entry.content?.name || entry.reason}` : ''}
                    {entry.provenance ? ` · ${pt(t, 'members.collab.plan.newRoleSource', {
                      source: entry.provenance.source ?? '—', instance: entry.provenance.coordinatorInstanceId ?? '—',
                      run: entry.provenance.coordinatorRunId ?? '—' })}` : ''}
                    {entry.provenance ? ` · ${pt(t, 'members.collab.plan.newRoleUsage', {
                      usage: entry.provenance.usage?.status === 'reported'
                        ? pt(t, 'members.collab.plan.newRoleUsageReported', { total: entry.provenance.usage.total_tokens ?? 0 })
                        : pt(t, 'members.collab.plan.newRoleUsageUnknown') })}` : ''}
                  </li>)}</ul>
                  <p className="sa-hint" role="status">{pt(t, 'members.collab.plan.newRolesUnpublished')}</p>
                </div> : null}
                <div className="sa-plan-tasks">{(plan.tasks ?? []).map(task => <PlanTaskCard key={task.id} t={t} task={task} />)}</div>
              </div>)}
              {selected.currentPlan ? <div className="sa-plan-card">
                <div className="sa-plan-task-head">
                  <span className="sa-ck-evidence-title">{pt(t, 'members.collab.plan.current', { revision: selected.currentPlan.revision })}</span>
                  <Tag tone={CHANGE_TONE[selected.currentPlan.changeClass] ?? 'quiet'}>
                    {pt(t, `members.collab.change.${selected.currentPlan.changeClass}`)}
                  </Tag>
                  <span className="sa-plan-task-title">{selected.currentPlan.title}</span>
                </div>
                {selected.currentPlan.summary ? <p className="sa-hint">{selected.currentPlan.summary}</p> : null}
                {selected.currentPlan.rationale ? <p className="sa-hint">{selected.currentPlan.rationale}</p> : null}
                <div className="sa-plan-tasks">
                  {(selected.currentPlan.tasks ?? []).map(task => <div key={task.id} className="sa-plan-task">
                    <div className="sa-plan-task-head">
                      <span className="sa-mono">{task.id}</span>
                      <span className="sa-plan-task-title">{task.title}</span>
                      <Tag tone={TASK_STATUS_TONE[task.status] ?? 'quiet'}>{pt(t, taskStatusKey(task.status))}</Tag>
                      {!closed ? <Select label={pt(t, 'members.collab.task.title')} value={task.status} disabled={busy}
                        options={TASK_STATUSES.map(status => ({ value: status, label: pt(t, taskStatusKey(status)) }))}
                        onChange={value => { void updateTaskStatus(task, value) }} /> : null}
                      {!closed && ['stopped', 'obsolete'].includes(task.status)
                        ? <Button size="sm" variant="outline" disabled={busy}
                          onClick={() => { void updateTaskStatus(task, task.status) }}>{pt(t, 'members.collab.cancel.record')}</Button> : null}
                      {!closed && !task.ticketId && task.status === 'ready'
                        ? <Button size="sm" variant="outline" disabled={busy}
                          onClick={() => { void dispatchTask(task) }}>{pt(t, 'members.collab.task.dispatch')}</Button> : null}
                    </div>
                    <div className="sa-hint">
                      {task.roleName ?? task.roleId}{task.roleVersion ? ` · v${task.roleVersion}` : ''} · {task.instanceName ?? task.instanceId ?? pt(t, 'members.collab.task.unassigned')}
                      {task.dependsOn?.length ? ` · ${pt(t, 'members.collab.task.deps', { deps: task.dependsOn.join(', ') })}` : ''}
                      {task.instanceId ? <> · <button type="button" className="sa-link-button"
                        onClick={() => navigate({ page: 'members', member: 'instances', id: task.instanceId })}>{pt(t, 'members.collab.coordinator.openInstance')}</button></> : null}
                      {task.instanceTaskId ? <> · <span className="sa-hint sa-mono">{pt(t, 'members.collab.task.instanceTask', { id: task.instanceTaskId })}</span></> : null}
                      {task.ticketId ? <> · <span className="sa-mono">{task.ticketId}</span>{task.ticket ? ` · ${task.ticket.status}` : ''} · <button type="button" className="sa-link-button"
                        onClick={() => navigate({ page: 'execution', id: task.ticketId })}>{pt(t, 'members.collab.task.openTicket')}</button></> : null}
                    </div>
                    {task.description ? <p className="sa-hint">{task.description}</p> : null}
                    {task.requiredOutputs?.length ? <p className="sa-hint">{pt(t, 'members.collab.task.outputsLine', { outputs: task.requiredOutputs.join('；') })}</p> : null}
                    {task.dispatchGuard && task.dispatchGuard.status !== 'allowed'
                      ? <RoleGuardPanel guard={task.dispatchGuard}
                        target={{ targetType: 'coordination-task', collaborationId: selected.id, taskId: task.id,
                          expectedRevision: task.roleGuardRevision ?? 0 }} onDone={reload} /> : null}
                  </div>)}
                </div>
              </div> : <div className="sa-plan-card">
                <p className="sa-hint">{pt(t, 'members.collab.plan.none')} · {pt(t, 'members.collab.plan.noneHint')}</p>
              </div>}
            </div>

            {/* Primary Layer 2: Conclusions & suggestions */}
            <div className="sa-instance-section">
              <div className="sa-instance-section-head">
                <span className="sa-ck-evidence-title">{pt(t, 'members.collab.conclusion.title')}</span>
                {!closed && !(selected.latestConclusion?.status === 'submitted' && selected.latestConclusion.planId === selected.currentPlanId)
                  ? <Button size="sm" variant="outline" disabled={busy || !selected.currentPlan || unavailable}
                    onClick={openConclusion}>{pt(t, 'members.collab.conclusion.submit')}</Button> : null}
              </div>
              {selected.latestConclusion ? <div className="sa-plan-card">
                <div className="sa-plan-task-head">
                  <span className="sa-mono">{selected.latestConclusion.id}</span>
                  <Tag tone={selected.latestConclusion.status === 'accepted' ? 'outline'
                    : selected.latestConclusion.status === 'rejected' ? 'warning' : 'info'}>
                    {pt(t, `members.collab.conclusion.${selected.latestConclusion.status}`)}
                  </Tag>
                  <span className="sa-hint">r{selected.latestConclusion.planRevision} · <When at={selected.latestConclusion.submittedAt} /></span>
                  {selected.latestConclusion.status === 'submitted' && selected.latestConclusion.planId === selected.currentPlanId && !closed ? <>
                    {selected.latestConclusion.evaluation?.ready === true ? <Button size="sm" variant="primary" disabled={busy}
                      onClick={() => { void decideConclusion(selected.latestConclusion, true) }}>{pt(t, 'members.collab.conclusion.accept')}</Button> : null}
                    <Button size="sm" variant="ghost" disabled={busy}
                      onClick={() => { void decideConclusion(selected.latestConclusion, false) }}>{pt(t, 'members.collab.conclusion.reject')}</Button>
                  </> : null}
                </div>
                <p>{selected.latestConclusion.summary}</p>
                <ClaimsBlock t={t} claims={selected.latestConclusion.claims} evaluation={selected.latestConclusion.evaluation}
                  evidenceBindings={selected.latestConclusion.evidenceBindings} />
                {selected.latestConclusion.cancellations?.map(item => <p className="sa-hint" key={item.taskId}>
                  {item.taskId} · {pt(t, 'members.collab.cancel.reason')} {item.reason} · {pt(t, 'members.collab.cancel.impact')} {item.impact}{item.approval?.peerId ? ' · ' + item.approval.peerId : ''}
                </p>)}
                {selected.latestConclusion.confirmed?.length ? <p className="sa-hint">{selected.latestConclusion.confirmed.join('；')}</p> : null}
                {selected.latestConclusion.counterEvidence?.length ? <p className="sa-hint">{selected.latestConclusion.counterEvidence.join('；')}</p> : null}
                {selected.latestConclusion.openQuestions?.length ? <p className="sa-hint">{selected.latestConclusion.openQuestions.join('；')}</p> : null}
                {selected.latestConclusion.designChoices?.length ? <p className="sa-hint">{pt(t, 'members.collab.conclusion.designChoices')}：{selected.latestConclusion.designChoices.join('；')}</p> : null}
                {selected.latestConclusion.impact?.length ? <p className="sa-hint">{pt(t, 'members.collab.conclusion.impact')}：{selected.latestConclusion.impact.join('；')}</p> : null}
                {selected.latestConclusion.verification?.length ? <p className="sa-hint">{pt(t, 'members.collab.conclusion.verification')}：{selected.latestConclusion.verification.join('；')}</p> : null}
                {selected.latestConclusion.nextSteps?.length ? <p className="sa-hint">{pt(t, 'members.collab.conclusion.nextSteps')}：{selected.latestConclusion.nextSteps.join('；')}</p> : null}
                {selected.latestConclusion.deliverables?.length ? <p className="sa-hint">{pt(t, 'members.collab.conclusion.deliverables')}：{selected.latestConclusion.deliverables.map(item => `${item.taskId ? item.taskId + ' · ' : ''}${item.output} → ${item.evidenceRef}`).join('；')}</p> : null}
                {selected.latestConclusion.problems?.length ? <p className="sa-hint">{pt(t, 'members.collab.conclusion.problems')}：{selected.latestConclusion.problems.join('；')}</p> : null}
                {selected.latestConclusion.options?.length ? <p className="sa-hint">{pt(t, 'members.collab.conclusion.options')}：{selected.latestConclusion.options.join('；')}</p> : null}
                {selected.latestConclusion.acIds?.length ? <p className="sa-hint">{pt(t, 'members.collab.conclusion.acIds')}：{selected.latestConclusion.acIds.join('；')}</p> : null}
                {selected.latestConclusion.risks?.length ? <p className="sa-hint">{pt(t, 'members.collab.conclusion.risks')}：{selected.latestConclusion.risks.join('；')}</p> : null}
                {selected.latestConclusion.steps?.length ? <p className="sa-hint">{pt(t, 'members.collab.conclusion.steps')}：{selected.latestConclusion.steps.join('；')}</p> : null}
                {selected.latestConclusion.evidenceRefs?.length ? <p className="sa-hint sa-mono">{selected.latestConclusion.evidenceRefs.join(', ')}</p> : null}
                {selected.latestConclusion.rejectionHistory?.length ? <div data-conclusion-rejections>
                  <span className="sa-hint">{pt(t, 'members.collab.conclusion.rejectionHistory')}:</span>
                  <ul className="sa-list">{selected.latestConclusion.rejectionHistory.map((entry, index) => <li key={index}
                    className="sa-hint" data-rejection-entry style={{ overflowWrap: 'anywhere' }}>
                    {entry.at ? <When at={entry.at} /> : null} · {pt(t, 'members.collab.conclusion.rejectedByEvidence')}
                    {(entry.blockers ?? []).map((blocker, blockerIndex) => <span key={blockerIndex} data-reason-code={blocker.reasonCode ?? blocker.state ?? ''}>
                      {` · ${blocker.acId ? `${blocker.acId} · ` : ''}${blocker.ref ? `${blocker.ref} · ` : ''}${blocker.code ?? ''}`}
                      {blocker.reasonCode ? ` · ${pt(t, 'members.collab.claims.evidenceRejected')}: ${PAGE_TEXT[`members.collab.evidence.reason.${blocker.reasonCode}`] ? pt(t, `members.collab.evidence.reason.${blocker.reasonCode}`) : blocker.reasonCode}` : ''}
                    </span>)}
                    {entry.reasonCodes?.length ? <span> · {entry.reasonCodes.join(', ')}</span> : null}
                  </li>)}</ul>
                </div> : null}
              </div> : <p className="sa-hint">{pt(t, 'members.collab.conclusion.none')}</p>}
            </div>

            <div className="sa-instance-section">
              <div className="sa-instance-section-head">
                <span className="sa-ck-evidence-title">{pt(t, 'members.collab.suggestions.title')}</span>
                {!closed ? <Button size="sm" variant="outline" disabled={busy} onClick={openSuggestion}>{pt(t, 'members.collab.suggestions.add')}</Button> : null}
              </div>
              {selected.suggestions?.length ? <ul className="sa-list">{selected.suggestions.slice().reverse().map(item => <li key={item.id} className="sa-plan-task">
                <div className="sa-plan-task-head">
                  <span className="sa-mono">{item.id}</span>
                  <Tag tone={item.status === 'open' ? 'info' : item.status === 'accepted' ? 'outline' : 'quiet'}>
                    {pt(t, `members.collab.suggestion.${item.status}`)}
                  </Tag>
                  <span className="sa-hint">{pt(t, `members.collab.suggestion.${item.kind}`)} · {item.instanceId ?? '—'}</span>
                  {!closed && item.status === 'open' ? <>
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => { void resolveSuggestion(item, 'accepted') }}>{pt(t, 'members.collab.suggestions.accept')}</Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void resolveSuggestion(item, 'rejected') }}>{pt(t, 'members.collab.suggestions.reject')}</Button>
                  </> : null}
                </div>
                {item.note ? <p className="sa-hint">{item.note}</p> : null}
              </li>)}</ul> : <p className="sa-hint">{pt(t, 'members.collab.suggestions.none')}</p>}
            </div>

            {/* Primary Layer 3: Member messages (protocol receipts & snapshots folded by default unless delivery failed) */}
            <div className="sa-instance-section">
              <div className="sa-instance-section-head">
                <span className="sa-ck-evidence-title">{pt(t, 'members.collab.messages.title')}</span>
                {!closed ? <Button size="sm" variant="outline" disabled={busy} onClick={openMessage}>{pt(t, 'members.collab.messages.add')}</Button> : null}
              </div>
              {selected.messageGaps?.length ? <div className="sa-plan-task-head" role="status" aria-live="polite">
                <Tag tone="warning">{pt(t, 'members.collab.messages.gaps')}: {selected.messageGaps.map(([from, to]) => `${from}–${to}`).join(', ')}</Tag>
                {selected.messageGaps.map(([from, to]) => <Button key={`${from}-${to}`} size="sm" variant="outline" disabled={busy}
                  onClick={() => { void backfillRange(from, to) }}>{pt(t, 'members.collab.messages.backfill')} {from}–{to}</Button>)}
              </div> : null}
              <p className="sa-hint" role="status" aria-live="polite">{messageNotice}</p>
              {selected.messages?.length ? <ul className="sa-list">{selected.messages.map(item => {
                const author = messageMembers.find(member => member.id === item.fromInstanceId)
                const recipient = messageMembers.find(member => member.id === item.toInstanceId)
                const receipts = Array.isArray(item.receipts) ? item.receipts : []
                const replies = Array.isArray(item.replyIds) ? item.replyIds : []
                const snapshot = item.snapshot
                const taskSnapshot = snapshot?.taskSnapshot
                const receiptStages = ['delivered', 'read', 'replied', 'resolved']
                const hasFailedDelivery = receipts.some(r => (r.deliveryStatus ?? 'pending') === 'failed')
                return <li key={item.id} id={`sa-msg-${item.id}`} tabIndex={-1} className="sa-plan-task" data-message-id={item.id}>
                  <div className="sa-plan-task-head">
                    <span className="sa-mono">{item.id}</span>
                    <Tag tone="quiet">{pt(t, `members.collab.messages.${item.kind}`)}</Tag>
                    <span className="sa-hint">{author ? `${author.name} (${author.id})` : (item.fromInstanceId ?? pt(t, 'members.collab.messages.fromOperator'))}</span>
                    {item.toInstanceId ? <span className="sa-hint" data-message-to={item.toInstanceId}>{pt(t, 'members.collab.messages.to')}: {recipient ? `${recipient.name} (${recipient.id})` : item.toInstanceId}</span> : null}
                    {item.taskId ? <span className="sa-mono">{pt(t, 'members.collab.messages.taskShort')} {item.taskId}</span> : null}
                    {item.expectedAction ? <span className="sa-hint">{pt(t, 'members.collab.messages.expectedAction')}: {item.expectedAction}</span> : null}
                    {item.status ? <Tag tone={item.status === 'open' ? 'warning' : item.status === 'resolved' ? 'outline' : 'quiet'}>
                      {pt(t, `members.collab.messages.status.${item.status}`)}</Tag> : null}
                    {!closed ? <Button size="sm" variant="ghost" disabled={busy}
                      onClick={() => openReply(item)}>{pt(t, 'members.collab.messages.reply')}</Button> : null}
                    {!closed && item.status === 'open' ? <Button size="sm" variant="ghost" disabled={busy}
                      onClick={() => { void resolveMessage(item) }}>{pt(t, 'members.collab.messages.resolve')}</Button> : null}
                    <When at={item.at} />
                  </div>
                  {item.replyTo ? <div className="sa-plan-task-head">
                    <span className="sa-hint">{pt(t, 'members.collab.messages.replyTo')}:</span>
                    <Button size="sm" variant="ghost" onClick={() => jumpToMessage(item.replyTo)}>{item.replyTo}</Button>
                  </div> : null}
                  {replies.length ? <div className="sa-plan-task-head">
                    <span className="sa-hint">{pt(t, 'members.collab.messages.replies')}:</span>
                    {replies.map(id => <Button key={id} size="sm" variant="ghost" onClick={() => jumpToMessage(id)}>{id}</Button>)}
                  </div> : null}
                  {(() => {
                    const preview = typeof item.bodyPreview === 'string' ? item.bodyPreview : (typeof item.body === 'string' ? item.body : '')
                    const legacy = item.originalAvailable === false || item.bodyStatus === 'legacy-unverified'
                    const truncated = item.truncated === true || legacy
                    const canFetch = item.originalAvailable === true
                    return <div data-message-body={item.id} data-body-status={item.bodyStatus ?? 'complete'}>
                      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{preview}</p>
                      {truncated ? <div className="sa-plan-task-head">
                        <Tag tone="warning">{legacy ? pt(t, 'members.collab.messages.legacyUnverified') : pt(t, 'members.collab.messages.truncated')}</Tag>
                        {!legacy ? <span className="sa-hint">{pt(t, 'members.collab.messages.truncatedNotice')}</span> : null}
                        {canFetch ? <Button size="sm" variant="outline" data-view-original={item.id}
                          onClick={() => openMessageBody(item)}>{pt(t, 'members.collab.messages.viewOriginal')}</Button> : null}
                      </div> : null}
                    </div>
                  })()}
                  {item.evidenceRefs?.length ? <div className="sa-plan-task-head">
                    <span className="sa-hint">{pt(t, 'members.collab.messages.evidence')}:</span>
                    {item.evidenceRefs.map(ref => <Tag key={ref} tone="quiet">{ref}</Tag>)}
                  </div> : null}
                  {item.actionResult ? <p className="sa-hint">{pt(t, 'members.collab.messages.actionResult')}: {item.actionResult}</p> : null}
                  <ClaimsBlock t={t} claims={item.claims} evidenceBindings={item.evidenceBindings} />
                  {(snapshot || receipts.length) ? <details className="sa-ck-fold" open={hasFailedDelivery ? true : undefined}>
                    <summary>{pt(t, 'members.collab.messages.protocol')}</summary>
                    <div className="sa-ck-fold-body">
                      {snapshot ? <div className="sa-plan-task-head">
                        <span className="sa-hint">{pt(t, 'members.collab.messages.snapshot')}: seq {snapshot.seq ?? '—'} · r{snapshot.planRevision ?? '—'}{taskSnapshot ? ` · ${taskSnapshot.id} ${taskSnapshot.title ?? ''}` : ''}</span>
                      </div> : null}
                      {receipts.length ? <ul className="sa-list sa-message-receipts">
                        <li className="sa-hint">{pt(t, 'members.collab.messages.receipts')}</li>
                        {receipts.map(receipt => {
                          const receiver = messageMembers.find(member => member.id === receipt.instanceId)
                          const delivery = receipt.deliveryStatus ?? 'pending'
                          return <li key={receipt.instanceId} className="sa-plan-task-head" data-receipt-instance={receipt.instanceId}>
                            <span className="sa-hint">{pt(t, 'members.collab.messages.to')}: {receiver ? `${receiver.name} (${receiver.id})` : receipt.instanceId}</span>
                            <Tag tone={delivery === 'failed' ? 'warning' : delivery === 'delivered' ? 'outline' : 'quiet'}>
                              {pt(t, `members.collab.messages.delivery.${delivery}`)}
                              {delivery === 'failed' && receipt.lastDeliveryError ? ` · ${receipt.lastDeliveryError}` : ''}
                            </Tag>
                            {receiptStages.map(stage => {
                              const at = receipt[`${stage}At`]
                              return <span key={stage} className="sa-hint" data-receipt-stage={stage}>
                                {pt(t, `members.collab.messages.receipt.${stage}`)}: {at
                                  ? <When at={at} />
                                  : pt(t, 'members.collab.messages.receiptPending')}
                              </span>
                            })}
                            {!closed && delivery === 'delivered' && !receipt.readAt ? <Button size="sm" variant="ghost" disabled={busy}
                              onClick={() => { void readMessage(item, receipt) }}>{pt(t, 'members.collab.messages.markRead')}</Button> : null}
                            {!closed && delivery === 'failed' ? <Button size="sm" variant="outline" disabled={busy}
                              onClick={() => { void retryMessage(item, receipt) }}>{pt(t, 'members.collab.messages.retry')}</Button> : null}
                          </li>
                        })}
                      </ul> : null}
                    </div>
                  </details> : null}
                </li>
              })}</ul> : <p className="sa-hint">{pt(t, 'members.collab.messages.none')}</p>}
            </div>

            {/* Secondary Layer: Automation Policies & Protocol Diagnostics (collapsed by default) */}
            <details className="sa-coord-diag sa-ck-ledger-fold"
              open={Boolean(selected.runningWakeup || collabBudget.holds?.some(h => h.state !== 'reserved')) ? true : undefined}>
              <summary className="sa-ck-ledger-fold-summary">
                <span className="sa-ck-evidence-title">{pt(t, 'members.collab.diag.title')}</span>
                <span className="sa-hint">{pt(t, 'members.collab.diag.hint')}</span>
              </summary>
              <div className="sa-ck-ledger-fold-body">
                <div className="sa-instance-section">
                  <div className="sa-instance-section-head">
                    <span className="sa-ck-evidence-title">{pt(t, 'members.collab.policy.title')}</span>
                    <div className="sa-coord-presets">
                      <Button size="sm" variant={!autoAdoptOn && !autoAdoptInitialOn && !autoDispatchOn && !autoAcceptConclusionOn ? 'primary' : 'outline'}
                        disabled={busy || closed}
                        onClick={() => { void togglePolicy({ autoAdopt: [], autoWake: false, autoRun: false, autoDispatch: false, autoAcceptConclusion: false }) }}>
                        {pt(t, 'members.collab.policy.modeManual')}
                      </Button>
                      <Button size="sm" variant={autoAdoptOn && !autoAdoptInitialOn && !autoAcceptConclusionOn ? 'primary' : 'outline'}
                        disabled={busy || closed}
                        onClick={() => { void togglePolicy({ autoAdopt: ['ordinary'], autoWake: true, autoRun: true, autoDispatch: true, autoAcceptConclusion: false }) }}>
                        {pt(t, 'members.collab.policy.modeGuided')}
                      </Button>
                      <Button size="sm" variant={autoAdoptOn && autoAdoptInitialOn && autoDispatchOn && autoAcceptConclusionOn ? 'primary' : 'outline'}
                        disabled={busy || closed}
                        onClick={() => { void togglePolicy({ autoAdopt: ['ordinary', 'initial'], autoWake: true, autoRun: true, autoDispatch: true, autoAcceptConclusion: true }) }}>
                        {pt(t, 'members.collab.policy.modeAuto')}
                      </Button>
                    </div>
                  </div>
                  <details className="sa-ck-fold">
                    <summary>{pt(t, 'members.collab.policy.fineGrained')}</summary>
                    <div className="sa-ck-fold-body sa-check-row">
                      <label className="sa-check"><input type="checkbox" checked={autoAdoptOn} disabled={busy || closed}
                        onChange={event => { void togglePolicy({ autoAdopt: [
                          ...(event.target.checked ? ['ordinary'] : []),
                          ...(autoAdoptInitialOn ? ['initial'] : []),
                        ] }) }} />
                        {pt(t, 'members.collab.form.autoAdopt')}</label>
                      <label className="sa-check"><input type="checkbox" checked={autoAdoptInitialOn} disabled={busy || closed}
                        onChange={event => { void togglePolicy({ autoAdopt: [
                          ...(autoAdoptOn ? ['ordinary'] : []),
                          ...(event.target.checked ? ['initial'] : []),
                        ] }) }} />
                        {pt(t, 'members.collab.form.autoAdoptInitial')}</label>
                      <label className="sa-check"><input type="checkbox" checked={autoWakeOn} disabled={busy || closed}
                        onChange={event => { void togglePolicy({ autoWake: event.target.checked }) }} />
                        {pt(t, 'members.collab.form.autoWake')}</label>
                      <label className="sa-check"><input type="checkbox" checked={autoRunOn} disabled={busy || closed}
                        onChange={event => { void togglePolicy({ autoRun: event.target.checked }) }} />
                        {pt(t, 'members.collab.form.autoRun')}</label>
                      <label className="sa-check"><input type="checkbox" checked={autoDispatchOn} disabled={busy || closed}
                        onChange={event => { void togglePolicy({ autoDispatch: event.target.checked }) }} />
                        {pt(t, 'members.collab.form.autoDispatch')}</label>
                      <label className="sa-check"><input type="checkbox" checked={autoAcceptConclusionOn} disabled={busy || closed}
                        onChange={event => { void togglePolicy({ autoAcceptConclusion: event.target.checked }) }} />
                        {pt(t, 'members.collab.form.autoAcceptConclusion')}</label>
                    </div>
                  </details>
                </div>

                <div className="sa-instance-section">
                  <div className="sa-instance-section-head">
                    <span className="sa-ck-evidence-title">{pt(t, 'members.collab.events.title')}</span>
                    <span className="sa-hint">{pt(t, 'members.collab.events.pending', { count: selected.pendingEvents?.length ?? 0 })}</span>
                    {!closed && selected.status !== 'paused' && !unavailable && !selected.runningWakeup && (selected.pendingEvents?.length ?? 0) > 0
                      ? <Button size="sm" variant="outline" disabled={busy} onClick={() => { void wake() }}>{pt(t, 'members.collab.events.wake')}</Button> : null}
                  </div>
                  {selected.runningWakeup ? <div className="sa-plan-card">
                    <div className="sa-plan-task-head">
                      <span className="sa-mono">{selected.runningWakeup.id}</span>
                      <span className="sa-plan-task-title">{pt(t, 'members.collab.events.waking', {
                        id: selected.runningWakeup.id, count: selected.runningWakeup.eventIds?.length ?? 0 })}</span>
                      {!closed && selected.status !== 'paused' && !unavailable ? <Button size="sm" variant="primary" disabled={busy}
                        onClick={() => { void runCoordinator() }}>{pt(t, 'members.collab.events.runModel')}</Button> : null}
                      {!closed ? <Button size="sm" variant="outline" disabled={busy}
                        onClick={() => { void finishWakeup() }}>{pt(t, 'members.collab.events.finish')}</Button> : null}
                    </div>
                    {selected.runningWakeup.reason ? <p className="sa-hint">{selected.runningWakeup.reason}</p> : null}
                  </div> : null}
                  {!(selected.runningWakeup || (selected.pendingEvents?.length ?? 0) > 0) && !closed && !unavailable
                    ? <p className="sa-hint">{pt(t, 'members.collab.events.idle')}</p> : null}
                  {selected.events?.length ? <details className="sa-role-audit"><summary>{t('history')}</summary>
                    <ul className="sa-list">{selected.events.slice().reverse().slice(0, 40).map(event => <li key={event.id} className="sa-instance-event">
                      <span className="sa-mono">{event.id}</span>
                      <span>{pt(t, eventKindKey(event.kind), { kind: event.kind })}</span>
                      <span className="sa-hint">{eventSummary(event)}</span>
                      <Tag tone={event.status === 'pending' ? 'info' : event.status === 'delivered' ? 'warning' : 'quiet'}>
                        {pt(t, `members.collab.event.${event.status}`)}
                      </Tag>
                      <When at={event.at ?? event.createdAt} />
                    </li>)}</ul>
                  </details> : <p className="sa-hint">{pt(t, 'members.collab.events.none')}</p>}
                </div>

                {selected.coordinator ? <div className="sa-instance-section">
                  <div className="sa-coordination-card">
                    <span className="sa-hint">{pt(t, 'members.collab.coordinator.roleLine', {
                      name: selected.coordinator.role?.name ?? selected.coordinator.roleId,
                      version: selected.coordinator.roleVersion,
                      status: selected.coordinator.role?.status ?? selected.coordinator.roleStatus ?? '' })}</span>
                    {selected.coordinator.handoff ? <>
                      <span className="sa-hint">{pt(t, 'members.collab.coordinator.handoff', {
                        from: selected.coordinator.handoff.from, reason: selected.coordinator.handoff.reason ?? '' })}</span>
                      <HandoffPackageView packageRef={selected.coordinator.handoff.packageRef} legacy />
                    </> : null}
                    <BridgeView goalId={selected.goalId ?? selected.goal?.id ?? ''} collabId={selected.id} showHandoff />
                    <span className="sa-hint sa-mono">{budgetText}</span>
                    {collabBudget.holds?.map(hold => <span key={hold.id} className="sa-hint sa-mono">
                      {pt(t, hold.state === 'reserved' ? 'members.collab.budget.pending' : 'members.collab.budget.reconcile')} · {hold.id}
                    </span>)}
                    <span className="sa-ck-evidence-title">{pt(t, 'members.collab.run.title')}</span>
                    {coordinatorRuns.length ? <ul className="sa-list">{coordinatorRuns.map((run, index) => {
                      const statusKey = runStatusKey(run.status)
                      const tokens = Math.max(0, Number(run.usage?.total_tokens ?? run.usage?.tokens) || 0)
                      const actionKey = run.action ? `members.collab.events.modelAction.${run.action}` : ''
                      return <li key={run.id ?? `run-${index}`} className="sa-instance-event">
                        <span className="sa-mono">{run.id ?? '—'}</span>
                        <Tag tone={run.status === 'failed' ? 'warning' : run.status === 'succeeded' ? 'outline' : 'info'}>
                          {statusKey ? pt(t, statusKey) : String(run.status ?? '—')}
                        </Tag>
                        {run.action ? <span>{MODEL_ACTIONS.includes(run.action) ? pt(t, actionKey) : run.action}</span> : null}
                        <span className="sa-hint">{pt(t, 'members.collab.run.tokens', { tokens })}</span>
                        <When at={run.finishedAt ?? run.startedAt} />
                      </li>
                    })}</ul> : <span className="sa-hint">{pt(t, 'members.collab.run.none')}</span>}
                  </div>
                </div> : <span className="sa-hint sa-mono">{budgetText}</span>}

                {archiveEntries.length ? <div className="sa-instance-section" data-field="coord-stale-archive">
                  <div className="sa-instance-section-head">
                    <span className="sa-ck-evidence-title">{pt(t, 'members.collab.stale.archive.title')}</span>
                    {archiveEntries.length > 3 ? <Button size="sm" variant="outline" aria-expanded={showArchive}
                      onClick={() => setShowArchive(current => !current)}>
                      {pt(t, showArchive ? 'members.collab.stale.archive.hide' : 'members.collab.stale.archive.show', { count: archiveEntries.length })}
                    </Button> : null}
                  </div>
                  <table className="sa-ck-wf-archive-table sa-ck-wrap">
                    <thead><tr>
                      <th>{pt(t, 'members.collab.stale.archive.target')}</th>
                      <th>{pt(t, 'members.collab.stale.archive.version')}</th>
                      <th>{pt(t, 'members.collab.stale.archive.kind')}</th>
                      <th>{pt(t, 'members.collab.stale.archive.arrivedAt')}</th>
                      <th>{pt(t, 'members.collab.stale.archive.source')}</th>
                      <th>{pt(t, 'members.collab.stale.archive.reason')}</th>
                    </tr></thead>
                    <tbody>
                      {visibleArchive.map(entry => <tr key={entry.id ?? entry.key} data-stale-archive-key={entry.key}>
                        <td><span className="sa-mono">{entry.goalId ?? '—'}</span>{entry.target ? <><br /><span className="sa-mono">{entry.target}</span></> : null}</td>
                        <td className="sa-mono">{archiveVersionText(entry.version)}</td>
                        <td>{archiveKindText(entry.inputKind)}</td>
                        <td className="sa-mono">{entry.arrivedAt ?? '—'}</td>
                        <td className="sa-mono">{archiveSourceText(entry.source)}</td>
                        <td>{pt(t, 'members.collab.stale.archive.note', { at: entry.arrivedAt ?? '—', reason: entry.reason ?? entry.reasonCode ?? '—' })}</td>
                      </tr>)}
                    </tbody>
                  </table>
                </div> : null}
              </div>
            </details>
          </> : <EmptyState title={pt(t, 'members.collab.empty')} hint={pt(t, 'members.collab.emptyHint')} />}
        </div>
      </div>
    </Section>

    {createOpen ? <Modal open onClose={() => setCreateOpen(false)} title={pt(t, 'members.collab.new')}
      className="sa-role-editor-modal"
      footer={<>
        <Button variant="ghost" onClick={() => setCreateOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy} onClick={() => { void createCollaboration() }}>{pt(t, 'members.collab.form.create')}</Button>
      </>}>
      <div className="sa-settings-stack">
        <div className="sa-field-grid">
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.form.goal')}</span>
            <Select value={createForm.goalId} onChange={value => setCreateForm(current => ({ ...current, goalId: value }))}
              options={[{ value: '', label: pt(t, 'members.collab.form.chooseGoal') },
                ...goals.map(goal => ({ value: goal.id, label: `${goal.title} (${goal.id})` }))]} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.form.coordinatorRole')}</span>
            <Select value={createForm.coordinatorRoleId} onChange={value => setCreateForm(current => ({ ...current, coordinatorRoleId: value }))}
              options={coordinatorRoleOptions} /></label>
          <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.form.title')}</span>
            <Input value={createForm.title} maxLength={160} onChange={event => setCreateForm(current => ({ ...current, title: event.target.value }))} /></label>
          <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.form.objective')}</span>
            <textarea className="sa-textarea" rows={3} value={createForm.objective}
              onChange={event => setCreateForm(current => ({ ...current, objective: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.form.coordinatorName')}</span>
            <Input value={createForm.coordinatorName} maxLength={80}
              onChange={event => setCreateForm(current => ({ ...current, coordinatorName: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.form.maxRuns')}</span>
            <Input type="number" min="0" value={createForm.maxRuns}
              onChange={event => setCreateForm(current => ({ ...current, maxRuns: event.target.value }))} /></label>
        </div>
        <label className="sa-check"><input type="checkbox" checked={createForm.autoAdopt}
          onChange={event => setCreateForm(current => ({ ...current, autoAdopt: event.target.checked }))} />
          {pt(t, 'members.collab.form.autoAdopt')}</label>
        <label className="sa-check"><input type="checkbox" checked={createForm.autoAdoptInitial}
          onChange={event => setCreateForm(current => ({ ...current, autoAdoptInitial: event.target.checked }))} />
          {pt(t, 'members.collab.form.autoAdoptInitial')}</label>
        <label className="sa-check"><input type="checkbox" checked={createForm.autoStart}
          onChange={event => setCreateForm(current => ({ ...current, autoStart: event.target.checked }))} />
          {pt(t, 'members.collab.form.autoStart')}</label>
        <label className="sa-check"><input type="checkbox" checked={createForm.autoWake}
          onChange={event => setCreateForm(current => ({ ...current, autoWake: event.target.checked }))} />
          {pt(t, 'members.collab.form.autoWake')}</label>
        <label className="sa-check"><input type="checkbox" checked={createForm.autoRun}
          onChange={event => setCreateForm(current => ({ ...current, autoRun: event.target.checked }))} />
          {pt(t, 'members.collab.form.autoRun')}</label>
        <label className="sa-check"><input type="checkbox" checked={createForm.autoDispatch}
          onChange={event => setCreateForm(current => ({ ...current, autoDispatch: event.target.checked }))} />
          {pt(t, 'members.collab.form.autoDispatch')}</label>
        <label className="sa-check"><input type="checkbox" checked={createForm.autoAcceptConclusion}
          onChange={event => setCreateForm(current => ({ ...current, autoAcceptConclusion: event.target.checked }))} />
          {pt(t, 'members.collab.form.autoAcceptConclusion')}</label>
      </div>
    </Modal> : null}

    {planForm ? <Modal open onClose={() => setPlanForm(undefined)} title={pt(t, 'members.collab.plan.editorTitle')}
      className="sa-role-editor-modal"
      footer={<>
        <Button variant="ghost" onClick={() => setPlanForm(undefined)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy || Boolean(staleConflict)} onClick={() => { void submitPlan() }}>{pt(t, 'members.collab.plan.propose')}</Button>
      </>}>
      <div className="sa-settings-stack">
        <div className="sa-field-grid">
          <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.plan.editorTitleField')}</span>
            <Input value={planForm.title} maxLength={160} onChange={event => setPlanForm(current => ({ ...current, title: event.target.value }))} /></label>
          <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.plan.summary')}</span>
            <Input value={planForm.summary} onChange={event => setPlanForm(current => ({ ...current, summary: event.target.value }))} /></label>
          <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.plan.rationale')}</span>
            <textarea className="sa-textarea" rows={2} value={planForm.rationale}
              onChange={event => setPlanForm(current => ({ ...current, rationale: event.target.value }))} /></label>
        </div>
        <PlanTasksEditor t={t} form={planForm} setForm={setPlanForm} roles={executionRoles.length ? executionRoles : roles} />
        {staleNotice}
        {error ? <p className="sa-error" role="alert">{error}</p> : null}
      </div>
    </Modal> : null}

    {replaceOpen ? <Modal open onClose={() => setReplaceOpen(false)} title={pt(t, 'members.collab.replace.title')}
      footer={<>
        <Button variant="ghost" onClick={() => setReplaceOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy} onClick={() => { void replaceCoordinator() }}>{pt(t, 'members.collab.replace.submit')}</Button>
      </>}>
      <div className="sa-settings-stack">
        <div className="sa-field-grid">
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.replace.role')}</span>
            <Select value={replaceForm.roleId} onChange={value => setReplaceForm(current => ({ ...current, roleId: value }))}
              options={coordinatorRoleOptions} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.replace.name')}</span>
            <Input value={replaceForm.name} maxLength={80}
              onChange={event => setReplaceForm(current => ({ ...current, name: event.target.value }))} /></label>
          <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.replace.reason')}</span>
            <Input value={replaceForm.reason} maxLength={1000}
              onChange={event => setReplaceForm(current => ({ ...current, reason: event.target.value }))} /></label>
        </div>
        {error ? <p className="sa-error" role="alert">{error}</p> : null}
      </div>
    </Modal> : null}

    {unavailableOpen ? <Modal open onClose={() => setUnavailableOpen(false)}
      title={pt(t, 'members.collab.coordinator.unavailableTitle')}
      footer={<>
        <Button variant="ghost" onClick={() => setUnavailableOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy} onClick={() => { void submitUnavailable() }}>{pt(t, 'members.collab.coordinator.markUnavailable')}</Button>
      </>}>
      <div className="sa-settings-stack">
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.coordinator.unavailableReason')}</span>
          <Input value={unavailableReason} maxLength={1000} onChange={event => setUnavailableReason(event.target.value)} /></label>
      </div>
    </Modal> : null}

    {cancellation && selected?.id === cancellation.collaborationId && selected.currentPlanId === cancellation.planId
      ? <Modal open onClose={() => setCancellation(undefined)} title={pt(t, 'members.collab.cancel.record')}
        footer={<>
          <Button variant="ghost" onClick={() => setCancellation(undefined)}>{t('cancel')}</Button>
          <Button variant="primary" disabled={busy || Boolean(staleConflict) || !cancellation.cancellationReason.trim() || !cancellation.cancellationImpact.trim()}
            onClick={async () => {
              if (await action(selected, 'task.update', cancellation)) setCancellation(undefined)
            }}>{pt(t, 'members.collab.cancel.record')}</Button>
        </>}>
        <div className="sa-settings-stack">
          {selected.currentPlan?.tasks?.some(task => task.id === cancellation.taskId &&
            (task.required || task.requiredOutputs?.length || task.nodeId || task.taskRole))
            ? <p className="sa-hint">{pt(t, 'members.collab.cancel.required')}</p> : null}
          {staleNotice}
          {error ? <p className="sa-error" role="alert">{error}</p> : null}
          <span>{cancellation.taskId} · {pt(t, taskStatusKey(cancellation.status))}</span>
          <label className="sa-field">{pt(t, 'members.collab.cancel.reason')}
            <Input value={cancellation.cancellationReason} maxLength={2000}
              onChange={event => setCancellation({ ...cancellation, cancellationReason: event.target.value })} /></label>
          <label className="sa-field">{pt(t, 'members.collab.cancel.impact')}
            <Input value={cancellation.cancellationImpact} maxLength={2000}
              onChange={event => setCancellation({ ...cancellation, cancellationImpact: event.target.value })} /></label>
        </div>
      </Modal> : null}
    {reviseTarget ? <Modal open onClose={() => setReviseTarget(undefined)} title={pt(t, 'members.collab.plan.requestChangesTitle')}
      footer={<>
        <Button variant="ghost" onClick={() => setReviseTarget(undefined)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy || Boolean(staleConflict) || !reviseReason.trim()} onClick={() => { void revisePlan() }}>{pt(t, 'members.collab.plan.requestChangesSubmit')}</Button>
      </>}>
      <div className="sa-settings-stack">
        {staleNotice}
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.plan.requestChangesReason')}</span>
          <textarea className="sa-textarea" rows={4} value={reviseReason} maxLength={2000}
            aria-required="true" onChange={event => setReviseReason(event.target.value)} /></label>
        {error ? <p className="sa-error" role="alert">{error}</p> : null}
      </div>
    </Modal> : null}
    {rejectTarget ? <Modal open onClose={() => setRejectTarget(undefined)} title={pt(t, 'members.collab.plan.rejectTitle')}
      footer={<>
        <Button variant="ghost" onClick={() => setRejectTarget(undefined)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy || Boolean(staleConflict)} onClick={() => { void rejectPlan() }}>{pt(t, 'members.collab.plan.rejectSubmit')}</Button>
      </>}>
      <div className="sa-settings-stack">
        {staleNotice}
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.plan.rejectReason')}</span>
          <Input value={rejectReason} maxLength={2000} onChange={event => setRejectReason(event.target.value)} /></label>
      </div>
    </Modal> : null}

    {suggestionOpen ? <Modal open onClose={() => setSuggestionOpen(false)} title={pt(t, 'members.collab.suggestions.addTitle')}
      footer={<>
        <Button variant="ghost" onClick={() => setSuggestionOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy || !suggestionForm.note.trim()} onClick={() => { void submitSuggestion() }}>{pt(t, 'members.collab.suggestions.submit')}</Button>
      </>}>
      <div className="sa-settings-stack">
        <div className="sa-field-grid">
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.suggestions.member')}</span>
            <Select value={suggestionForm.instanceId} onChange={value => setSuggestionForm(current => ({ ...current, instanceId: value }))}
              options={[{ value: '', label: pt(t, 'members.collab.suggestions.memberNone') },
                ...members.map(member => ({ value: member.id, label: `${member.name} (${member.id})` }))]} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.suggestions.kind')}</span>
            <Select value={suggestionForm.kind} onChange={value => setSuggestionForm(current => ({ ...current, kind: value }))}
              options={SUGGESTION_KINDS.map(kind => ({ value: kind, label: pt(t, `members.collab.suggestion.${kind}`) }))} /></label>
          <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.suggestions.note')}</span>
            <textarea className="sa-textarea" rows={3} value={suggestionForm.note}
              onChange={event => setSuggestionForm(current => ({ ...current, note: event.target.value }))} /></label>
        </div>
      </div>
    </Modal> : null}

    {messageOpen ? <Modal open onClose={() => setMessageOpen(false)} title={pt(t, 'members.collab.messages.addTitle')}
      footer={<>
        <Button variant="ghost" onClick={() => setMessageOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy || Boolean(staleConflict) || !messageForm.body.trim()} aria-busy={busy} onClick={() => { void submitMessage() }}>{pt(t, 'members.collab.messages.submit')}</Button>
      </>}>
      <div className="sa-settings-stack">
        {staleNotice}
        <div className="sa-field-grid">
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.messages.from')}</span>
            <Select value={messageForm.fromInstanceId} onChange={value => setMessageForm(current => ({ ...current, fromInstanceId: value }))}
              options={[{ value: '', label: pt(t, 'members.collab.messages.fromOperator') },
                ...messageMembers.map(member => ({ value: member.id, label: `${member.name} (${member.id})` }))]} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.messages.recipient')}</span>
            <Select value={messageForm.toInstanceId} onChange={value => setMessageForm(current => ({ ...current, toInstanceId: value }))}
              options={[{ value: '', label: pt(t, 'members.collab.messages.recipientNone') },
                ...messageMembers.map(member => ({ value: member.id, label: `${member.name} (${member.id})` }))]} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.messages.kind')}</span>
            <Select value={messageForm.kind} onChange={value => setMessageForm(current => ({ ...current, kind: value }))}
              options={['observation', 'question', 'answer', 'conflict', 'note'].map(kind => ({ value: kind,
                label: pt(t, `members.collab.messages.${kind}`) }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.messages.task')}</span>
            <Select value={messageForm.taskId} onChange={value => setMessageForm(current => ({ ...current, taskId: value }))}
              options={[{ value: '', label: pt(t, 'members.collab.messages.taskNone') },
                ...(selected?.currentPlan?.tasks ?? []).map(task => ({ value: task.id, label: `${task.id} · ${task.title}` }))]} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.messages.expectedAction')}</span>
            <Input value={messageForm.expectedAction} placeholder={pt(t, 'members.collab.messages.expectedActionHint')}
              onChange={event => setMessageForm(current => ({ ...current, expectedAction: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.messages.evidence')}</span>
            <Input value={messageForm.evidenceRefs} placeholder={pt(t, 'members.collab.messages.evidencePlaceholder')}
              onChange={event => setMessageForm(current => ({ ...current, evidenceRefs: event.target.value }))} /></label>
          <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.messages.body')}</span>
            <textarea className="sa-textarea" rows={3} value={messageForm.body}
              onChange={event => setMessageForm(current => ({ ...current, body: event.target.value }))} /></label>
          <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.messages.claims')}</span>
            <textarea className="sa-textarea" rows={3} value={messageForm.claims ?? ''}
              onChange={event => setMessageForm(current => ({ ...current, claims: event.target.value }))} /></label>
          <p className="sa-hint sa-field-wide">{pt(t, 'members.collab.messages.snapshotHint')}</p>
        </div>
      </div>
    </Modal> : null}

    {bodyViewer ? <Modal open onClose={closeMessageBody} title={pt(t, 'members.collab.messages.bodyTitle')}
      closeLabel={pt(t, 'members.collab.messages.bodyClose')}
      footer={<>
        <Button variant="ghost" onClick={closeMessageBody}>{pt(t, 'members.collab.messages.bodyClose')}</Button>
        {bodyViewer.error ? <Button variant="outline" onClick={loadMoreMessageBody}>{pt(t, 'members.collab.messages.bodyRetry')}</Button> : null}
        {bodyViewer.hasMore && !bodyViewer.error ? <Button variant="outline" disabled={bodyViewer.loading || !bodyViewer.nextCursor}
          onClick={loadMoreMessageBody}>{pt(t, 'members.collab.messages.bodyLoadMore')}</Button> : null}
      </>}>
      <div data-message-body-viewer={bodyViewer.messageId} data-body-status={bodyViewer.bodyStatus}>
        <div className="sa-plan-task-head">
          <span className="sa-hint">{pt(t, 'members.collab.messages.bodyRef')}:</span>
          <span className="sa-mono" style={{ overflowWrap: 'anywhere' }}>{bodyViewer.bodyRef}</span>
          {!bodyViewer.loading && !bodyViewer.error && bodyViewer.done && bodyViewer.bodyStatus === 'complete'
            ? <Tag tone="outline">{pt(t, 'members.collab.messages.bodyComplete')}</Tag>
            : !bodyViewer.loading && !bodyViewer.error && bodyViewer.bodyStatus === 'complete'
              ? <Tag tone="outline">{pt(t, 'members.collab.messages.bodyPartial')}</Tag> : null}
          {typeof bodyViewer.totalChars === 'number' ? <span className="sa-hint">{pt(t, 'members.collab.messages.bodyProgress', {
            chars: bodyViewer.text.length, total: bodyViewer.totalChars })}</span> : null}
        </div>
        {bodyViewer.text ? <pre data-message-body-text style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
          margin: 0, fontFamily: 'inherit', maxHeight: '50vh', overflow: 'auto' }}>{bodyViewer.text}</pre> : null}
        {bodyViewer.loading ? <p className="sa-hint" role="status" aria-live="polite">{pt(t, 'members.collab.messages.bodyLoading')}</p> : null}
        {bodyViewer.error ? <p className="sa-hint" role="alert" data-message-body-error>{pt(t, 'members.collab.messages.bodyLoadFailed')}: {bodyViewer.error}</p> : null}
        <p className="sa-hint" role="status" aria-live="polite">{!bodyViewer.loading && !bodyViewer.error && bodyViewer.done
          ? pt(t, 'members.collab.messages.bodyDone') : ''}</p>
      </div>
    </Modal> : null}
    {replyTarget ? <Modal open onClose={() => setReplyTarget(undefined)} title={pt(t, 'members.collab.messages.replyTitle')}
      footer={<>
        <Button variant="ghost" onClick={() => setReplyTarget(undefined)}>{t('cancel')}</Button>
        <Button variant="primary" aria-busy={busy}
          disabled={busy || Boolean(staleConflict) || !replyForm.body.trim()
            || (Boolean(replyTarget.toInstanceId) && (!listOf(replyForm.evidenceRefs).length
              || (Boolean(replyTarget.expectedAction) && !replyForm.actionResult.trim())))}
          onClick={() => { void submitReply() }}>{pt(t, 'members.collab.messages.submit')}</Button>
      </>}>
      <div className="sa-settings-stack">
        {staleNotice}
        <p className="sa-hint">{pt(t, 'members.collab.messages.replyTo')}: <span className="sa-mono">{replyTarget.id}</span>{replyTarget.expectedAction ? ` · ${replyTarget.expectedAction}` : ''}</p>
        <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{typeof replyTarget.bodyPreview === 'string' ? replyTarget.bodyPreview : replyTarget.body}</p>
        <div className="sa-field-grid">
          <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.messages.replyEvidence')}</span>
            <textarea className="sa-textarea" rows={2} value={replyForm.evidenceRefs} placeholder={pt(t, 'members.collab.messages.evidencePlaceholder')}
              aria-required={Boolean(replyTarget.toInstanceId)}
              onChange={event => setReplyForm(current => ({ ...current, evidenceRefs: event.target.value }))} /></label>
          {replyTarget.expectedAction ? <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.messages.replyResult')}</span>
            <textarea className="sa-textarea" rows={2} value={replyForm.actionResult} placeholder={pt(t, 'members.collab.messages.replyResultPlaceholder')}
              aria-required
              onChange={event => setReplyForm(current => ({ ...current, actionResult: event.target.value }))} /></label> : null}
          <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.messages.body')}</span>
            <textarea className="sa-textarea" rows={3} value={replyForm.body}
              onChange={event => setReplyForm(current => ({ ...current, body: event.target.value }))} /></label>
          <label className="sa-field sa-field-wide">
            <span className="sa-field-head">
              <input type="checkbox" checked={replyForm.resolved}
                onChange={event => setReplyForm(current => ({ ...current, resolved: event.target.checked }))} /> {pt(t, 'members.collab.messages.replyResolved')}
            </span></label>
        </div>
      </div>
    </Modal> : null}

    {conclusionOpen ? <Modal open onClose={() => setConclusionOpen(false)} title={pt(t, 'members.collab.conclusion.submitTitle')}
      className="sa-role-editor-modal"
      footer={<>
        <Button variant="ghost" onClick={() => setConclusionOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy || Boolean(staleConflict)} onClick={() => { void submitConclusion() }}>{pt(t, 'members.collab.conclusion.submit')}</Button>
      </>}>
      <div className="sa-settings-stack">
        {staleNotice}
        <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.summary')}</span>
          <textarea className="sa-textarea" rows={3} value={conclusionForm.summary}
            onChange={event => setConclusionForm(current => ({ ...current, summary: event.target.value }))} /></label>
        <div className="sa-field-grid">
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.confirmed')}</span>
            <textarea className="sa-textarea" rows={3} value={conclusionForm.confirmed}
              onChange={event => setConclusionForm(current => ({ ...current, confirmed: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.counterEvidence')}</span>
            <textarea className="sa-textarea" rows={3} value={conclusionForm.counterEvidence}
              onChange={event => setConclusionForm(current => ({ ...current, counterEvidence: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.openQuestions')}</span>
            <textarea className="sa-textarea" rows={3} value={conclusionForm.openQuestions}
              onChange={event => setConclusionForm(current => ({ ...current, openQuestions: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.evidence')}</span>
            <textarea className="sa-textarea" rows={3} value={conclusionForm.evidenceRefs}
              onChange={event => setConclusionForm(current => ({ ...current, evidenceRefs: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.designChoices')}</span>
            <textarea className="sa-textarea" rows={3} value={conclusionForm.designChoices}
              onChange={event => setConclusionForm(current => ({ ...current, designChoices: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.impact')}</span>
            <textarea className="sa-textarea" rows={3} value={conclusionForm.impact}
              onChange={event => setConclusionForm(current => ({ ...current, impact: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.verification')}</span>
            <textarea className="sa-textarea" rows={3} value={conclusionForm.verification}
              onChange={event => setConclusionForm(current => ({ ...current, verification: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.nextSteps')}</span>
            <textarea className="sa-textarea" rows={3} value={conclusionForm.nextSteps}
              onChange={event => setConclusionForm(current => ({ ...current, nextSteps: event.target.value }))} /></label>
          <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.deliverables')}</span>
            <textarea className="sa-textarea" rows={3} value={conclusionForm.deliverables}
              onChange={event => setConclusionForm(current => ({ ...current, deliverables: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.problems')}</span>
            <textarea className="sa-textarea" rows={3} value={conclusionForm.problems}
              onChange={event => setConclusionForm(current => ({ ...current, problems: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.options')}</span>
            <textarea className="sa-textarea" rows={3} value={conclusionForm.options}
              onChange={event => setConclusionForm(current => ({ ...current, options: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.acIds')}</span>
            <textarea className="sa-textarea" rows={3} value={conclusionForm.acIds}
              onChange={event => setConclusionForm(current => ({ ...current, acIds: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.risks')}</span>
            <textarea className="sa-textarea" rows={3} value={conclusionForm.risks}
              onChange={event => setConclusionForm(current => ({ ...current, risks: event.target.value }))} /></label>
          <label className="sa-field"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.steps')}</span>
            <textarea className="sa-textarea" rows={3} value={conclusionForm.steps}
              onChange={event => setConclusionForm(current => ({ ...current, steps: event.target.value }))} /></label>
          <label className="sa-field sa-field-wide"><span className="sa-field-head">{pt(t, 'members.collab.conclusion.claims')}</span>
            <textarea className="sa-textarea" rows={4} value={conclusionForm.claims ?? ''}
              onChange={event => setConclusionForm(current => ({ ...current, claims: event.target.value }))} /></label>
        </div>
        {error ? <p className="sa-error" role="alert">{error}</p> : null}
      </div>
    </Modal> : null}
  </>
}
