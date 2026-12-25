/**
 * 协调者 worker Run 的 brief 组装与结构化输出解析（产品设计 §3.3/§4.2）。
 *
 * 协调者与成员使用独立 Run；这里只构造输入和解析模型输出的 JSON 动作，不直接执行工具或写台账。
 * 合法动作：note（记录协调说明）、plan（提出计划/修订）、conclusion（提交结论包）。
 */

const clip = (value, max) => String(value ?? '').slice(0, max)
const textOf = value => (typeof value === 'string' ? value.trim() : '')
const listOf = (value, max = 20) => (Array.isArray(value) ? value : [])
  .map(item => typeof item === 'string' ? item.trim() : item && typeof item === 'object' ? textOf(item.text ?? item.id ?? '') : '')
  .filter(Boolean).slice(0, max)

/** Resolve the saved planned role for a task, for the coordinator's context. */
function planTaskLine(task) {
  const deps = Array.isArray(task.dependsOn) && task.dependsOn.length ? ` deps=${task.dependsOn.join(',')}` : ''
  const cancellation = ['stopped', 'obsolete'].includes(task.status)
    ? ` reason=${clip(task.cancellationReason || '待补', 300)} impact=${clip(task.cancellationImpact || '待补', 300)}` : ''
  const assignee = task.instanceName ?? task.instanceId ?? 'unassigned'
  const outputs = Array.isArray(task.requiredOutputs) && task.requiredOutputs.length
    ? ` outputs=${task.requiredOutputs.join(' | ')}` : ''
  return `- [${task.id}](${task.status}) key=${task.key} ${task.title} role=${task.roleId ?? '?'}@v${task.roleVersion ?? '?'} assignee=${assignee}${deps}${outputs}${cancellation}${task.report ? " ticket:"+task.ticketId+" report="+task.report : ""}`
}

/**
 * Build the coordinator worker's system prompt and task. The worker sees only what is needed to coordinate:
 * frozen role brief, collaboration scope/plan, pending events, open suggestions and recent direct messages.
 * @param {{ collab: any, goal?: any, roles?: any[], workflowNodes?: any[] }} input
 * @returns {{ systemPrompt: string, task: string }}
 */
export function buildCoordinatorRunInput({ collab, goal, roles = [], workflowNodes = [] }) {
  const coordinator = collab.coordinator ?? {}
  const brief = coordinator.effectiveBrief ?? {}
  const plan = collab.currentPlan ?? null
  const activeRoles = (Array.isArray(roles) ? roles : [])
    .filter(role => role && role.status === 'active')
    .map(role => `- ${role.id} ${role.name} workType=${role.workType} v${role.currentVersion}`).join('\n')
  const systemPrompt = [
    collab.parent?.helpKey ? '修订保留每项 id、key 和产物原名。每项调查必须有独立 review 岗任务在 dependsOn 依赖其 key，计划仅含调查和复核。局部结论用 observation 记录观察，逐任务引用 ticket:工单ID。仅解决父节点申请的局部问题。通常仅需两项任务：一项调查（覆盖所需资料），一项依赖该调查的独立复核（自行核查原始资料再比对），不要为每份资料单列任务，岗位从申请 roles 中选。每项 requiredOutputs 只写一个简短唯一的产物标识（如 ["investigation"] 或 ["review"]），具体要求写进 description，每项提供专属证据。不得创建新岗、指定已有实例、填写 nodeId/taskRole 或复制主流程。禁止开发、审批、合并。' : '',
    brief.prompt || '你是本次协同的专职协调者。',
    brief.responsibilities ? `职责：${brief.responsibilities}` : '',
    brief.norms ? `规范：${brief.norms}` : '',
    brief.delivery ? `交付：${brief.delivery}` : '',
    '边界：你不承接本协同的调查、实验、实施或独立复核任务；只做协调、计划与收口。',
    '只输出一个 JSON 对象，不要输出 Markdown 围栏或额外说明。可用动作：',
    '1. {"action":"note","message":"..."} 记录协调说明/问题；',
    collab.parent?.helpKey ? '2. 只读计划用 action=plan，tasks 按 key、roleId、title、description、dependsOn、requiredOutputs 提交。任务总数上限 '+collab.budget?.maxTasks+'，包括复核。已全部成功时直接提交结论。' : '2. {"action":"plan","title":"...","summary":"...","rationale":"...","tasks":[{"key":"t1","title":"...","description":"...","roleId":"role-...","roleKey":"可选新岗位key","nodeId":"工作流节点 id，可选","taskRole":"工作流 taskRole，可选","dependsOn":["t1"],"requiredOutputs":["..."],"proposedInstance":{"name":"..."}}],"newRoles":[{"key":"writer","reason":"...","content":{"name":"...","summary":"...","workType":"other","responsibilities":"...","prompt":"..."}}]} 提出或修订计划；',
    collab.parent?.helpKey
      ? '3. 全部任务成功后只汇总只读观察，不宣称已通过业务验收。逐项列出实际工单 evidenceRefs。每条 claims 必填 target，原样使用示例中的目标 ID。按实际结果替换示例中的观察和工单号：'
        + JSON.stringify({action:'conclusion',summary:'综合调查与独立复核的结论及边界',claims:[
          {id:'O1',kind:'observation',text:'具体观察',target:goal?.id ?? collab.goalId,verifierRole:'reviewer'},
        ],evidenceRefs:['ticket:调查工单ID','ticket:复核工单ID']})
      : '3. {"action":"conclusion","summary":"...","confirmed":["..."],"counterEvidence":["..."],"openQuestions":["..."],"evidenceRefs":["..."],"claims":[{"id":"H1","kind":"hypothesis|observation|verified|counter-evidence|unknown","text":"...","verifierRole":"...","relatedIds":["CE1"],"evidence":[{"ref":"artifact:<stateDir/artifacts 下的文件相对路径>"}]}],"designChoices":["..."],"impact":["..."],"verification":["..."],"nextSteps":["..."],"problems":["..."],"options":["..."],"acIds":["..."],"risks":["..."],"steps":["..."],"deliverables":[{"taskId":"PT-…","output":"必需产物名","evidenceRef":"ticket:<该任务工单ID> 或 artifact:<stateDir/artifacts 下的文件相对路径>"}]} 提交结论包（仅当任务已收尾；deliverables 必须带 taskId，同一证据不能跨任务复用，evidenceRef 须为该任务名下证据并列入 evidenceRefs；父节点为调查/设计时补齐 problems/options 或 acIds/risks/steps/verification；claims 区分观察/假设/已证实/反证并保留双方来源与原件绑定，缺实验或证据支持时验收会保持未决并给出实验建议）。',
    '计划必须引用下方可用岗位 id（或 newRoles 的 key）；不要直接修改角色隔离边界。',
  ].filter(Boolean).join('\n')
  const events = (collab.events ?? []).filter(event => event.status === 'pending').slice(-30)
    .map(event => `- ${event.id} ${event.kind} ${JSON.stringify(event.payload ?? {})} x${event.occurrences ?? 1}`).join('\n') || '（无待处理事件）'
  const suggestions = (collab.suggestions ?? []).filter(item => item.status === 'open').slice(-20)
    .map(item => `- ${item.id} ${item.kind} from=${item.instanceId ?? '?'} ${item.note}`).join('\n') || '（无）'
  const messages = (collab.messages ?? []).slice(-20)
    .map(item => `- ${item.id} ${item.kind} from=${item.fromInstanceId ?? 'operator'}${item.taskId ? ` task=${item.taskId}` : ''}: ${clip(item.bodyPreview ?? item.body, 300)}`).join('\n') || '（无）'
  const tasks = plan?.tasks?.length ? plan.tasks.map(planTaskLine).join('\n') : '（尚无已采纳计划）'
  const workflow = (Array.isArray(workflowNodes) ? workflowNodes : [])
    .filter(node => node && node.id && node.status !== 'obsolete')
    .map(node => `- nodeId=${node.id} kind=${node.kind ?? 'bot'} taskRole=${node.taskRole ?? ''}`
      + ` status=${node.status ?? ''}${node.deliverable ? ` deliverable=${node.deliverable}` : ''}`
      + `${Array.isArray(node.dependsOn) && node.dependsOn.length ? ` dependsOn=${node.dependsOn.join(',')}` : ''}`)
    .join('\n')
  const task = [
    `协同：${collab.id} ${collab.title ?? ''}`,
    `目标：${goal?.objective ?? ''}`,
    collab.objective ? `协同目标与边界：${collab.objective}` : '',
    `当前计划：${plan ? `r${plan.revision} ${plan.title ?? ''}` : '无'}`,
    `当前任务：\n${tasks}`,
    workflow && !collab.parent?.helpKey ? `工作流节点（bot 节点必须各有一个计划任务，带相同 nodeId 与 taskRole；依赖按节点依赖映射为任务依赖）：\n${workflow}` : '',
    `待处理事件：\n${events}`,
    `未处理成员建议：\n${suggestions}`,
    `最近直接交流：\n${messages}`,
    `可用启用岗位：\n${activeRoles || '（无）'}`,
    collab.parent?.helpKey && plan?.tasks?.length && plan.tasks.every(t => t.status === 'succeeded')
      ? '调查和独立复核均已成功。现在只能输出 action=conclusion，逐项引用工单。请汇总实际观察及其限制，实时业务验收由父节点后续执行。禁止再次提案或修订计划。'
      : '请根据上述状态输出一个 JSON 动作。',
  ].filter(Boolean).join('\n\n')
  return { systemPrompt, task }
}

/**
 * Parse the coordinator model's text into one structured action. Fenced code blocks and surrounding prose are
 * tolerated only when a single JSON object with a known `action` can be extracted; otherwise returns null.
 * @param {string} text
 * @returns {any|null}
 */
export function parseCoordinatorOutput(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  const candidates = []
  const fenced = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(match => match[1].trim())
  candidates.push(...fenced, raw)
  const first = raw.indexOf('{')
  const last = raw.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1))
  for (const candidate of candidates) {
    let parsed
    try { parsed = JSON.parse(candidate) } catch { continue }
    while (parsed && typeof parsed === 'object' && typeof parsed.action !== 'string' && typeof parsed.type === 'string') {
      parsed = { ...parsed, action: parsed.type }
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.action !== 'string') continue
    const action = parsed.action.toLowerCase()
    if (action === 'note' || action === 'message') {
      const message = clip(textOf(parsed.message) || textOf(parsed.body) || textOf(parsed.summary), 4000)
      return message ? { action: 'note', message } : null
    }
    if (action === 'plan') {
      const tasks = Array.isArray(parsed.tasks) ? parsed.tasks.map((task, index) => {
        const item = task && typeof task === 'object' ? task : {}
        return {
          ...(textOf(item.key) ? { key: textOf(item.key) } : { key: `t${index + 1}` }),
          ...(textOf(item.id) ? { id: textOf(item.id) } : {}),
          title: clip(textOf(item.title), 160),
          description: clip(textOf(item.description), 4000),
          ...(textOf(item.roleId) ? { roleId: textOf(item.roleId) } : {}),
          ...(textOf(item.roleKey) ? { roleKey: textOf(item.roleKey) } : {}),
          ...(textOf(item.assigneeInstanceId) ? { assigneeInstanceId: textOf(item.assigneeInstanceId) } : {}),
          ...(item.proposedInstance && typeof item.proposedInstance === 'object' ? { proposedInstance: item.proposedInstance } : {}),
          dependsOn: listOf(item.dependsOn, 40),
          requiredOutputs: listOf(item.requiredOutputs, 20),
          ...(textOf(item.kind) ? { kind: textOf(item.kind) } : {}),
          ...(textOf(item.nodeId) ? { nodeId: textOf(item.nodeId) } : {}),
          ...(textOf(item.taskRole) ? { taskRole: textOf(item.taskRole) } : {}),
          ...(item.priority !== undefined ? { priority: item.priority } : {}),
        }
      }) : []
      if (!tasks.length) return null
      const newRoles = Array.isArray(parsed.newRoles) ? parsed.newRoles.map((entry, index) => {
        const item = entry && typeof entry === 'object' ? entry : {}
        const content = item.content && typeof item.content === 'object' ? item.content : item
        return { key: textOf(item.key) || `role${index + 1}`, reason: clip(textOf(item.reason), 1000), content }
      }) : []
      return {
        action: 'plan',
        title: clip(textOf(parsed.title) || '协调者计划', 160),
        summary: clip(textOf(parsed.summary), 4000),
        rationale: clip(textOf(parsed.rationale), 4000),
        tasks,
        newRoles,
      }
    }
    if (action === 'conclusion') {
      const summary = clip(textOf(parsed.summary) || textOf(parsed.message), 4000)
      if (!summary) return null
      const deliverables = Array.isArray(parsed.deliverables) ? parsed.deliverables.map(item => {
        if (typeof item === 'string') {
          const parts = item.split('|').map(part => part.trim()).filter(Boolean)
          const [taskId, output, evidenceRef] = parts.length >= 3 ? parts : ['', parts[0] ?? '', parts[1] ?? '']
          return output && evidenceRef ? { ...(taskId ? { taskId: clip(taskId, 100) } : {}), output: clip(output, 200),
            evidenceRef: clip(evidenceRef, 400) } : null
        }
        if (!item || typeof item !== 'object') return null
        const output = clip(textOf(item.output ?? item.name), 200)
        const evidenceRef = clip(textOf(item.evidenceRef ?? item.ref), 400)
        const taskId = clip(textOf(item.taskId), 100)
        return output && evidenceRef ? { ...(taskId ? { taskId } : {}), output, evidenceRef } : null
      }).filter(Boolean).slice(0, 60) : []
      return {
        action: 'conclusion',
        summary,
        confirmed: listOf(parsed.confirmed, 30).map(item => clip(item, 1000)),
        counterEvidence: listOf(parsed.counterEvidence, 30).map(item => clip(item, 1000)),
        openQuestions: listOf(parsed.openQuestions, 30).map(item => clip(item, 1000)),
        designChoices: listOf(parsed.designChoices, 30).map(item => clip(item, 1000)),
        impact: listOf(parsed.impact, 30).map(item => clip(item, 1000)),
        verification: listOf(parsed.verification, 30).map(item => clip(item, 1000)),
        nextSteps: listOf(parsed.nextSteps, 30).map(item => clip(item, 1000)),
        problems: listOf(parsed.problems, 30).map(item => clip(item, 1000)),
        options: listOf(parsed.options, 30).map(item => clip(item, 1000)),
        acIds: listOf(parsed.acIds, 30).map(item => clip(item, 1000)),
        risks: listOf(parsed.risks, 30).map(item => clip(item, 1000)),
        steps: listOf(parsed.steps, 30).map(item => clip(item, 1000)),
        evidenceRefs: listOf(parsed.evidenceRefs, 30),
        ...(Array.isArray(parsed.claims) && parsed.claims.length ? { claims: parsed.claims.slice(0, 60) } : {}),
        ...(deliverables.length ? { deliverables } : {}),
      }
    }
    return null
  }
  return null
}
