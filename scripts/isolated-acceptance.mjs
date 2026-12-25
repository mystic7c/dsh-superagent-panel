import { readFile, writeFile, access, readdir } from 'node:fs/promises'
import { join } from 'node:path'

export async function runAcceptance({ projects, repos, request, state, root, config, log }) {
  const roles = ['role-builtin-investigator', 'role-builtin-reviewer']
  const ids = []
  const json = async (...parts) => JSON.parse(await readFile(join(state, ...parts), 'utf8'))
  const ledger = (id) => json('workflow', id, 'state.json')
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  for (const wave of [0, 1]) {
    for (const [i, r] of repos.entries()) {
      const team = i !== wave
      r.workflow.plan = { maxTickets: 20 }
      r.workflow.execution.assistance = {
        mode: team ? 'on-demand' : 'specialist',
        approval: 'policy',
        roles,
        timeoutMinutes: 20,
      }
      r.workflow.execution.profiles = { default: { backend: 'dsh' } }
      r.workflow.execution.bindings = {}
    }
    await writeFile(
      config.file,
      JSON.stringify({
        enabled: true,
        defaultRepo: repos[0].id,
        repos,
        octo: { watchChatIds: [] },
        executor: { enabled: true, workers: { dsh: {} }, allowPush: false, allowReply: false },
      }),
      { mode: 0o600 },
    )
    for (const [i, p] of projects.entries()) {
      const team = i !== wave
      p.level = team ? 'L2' : 'L1'
      p.start = { ...p.counts }
      const task = team
        ? '以最终 JSON 动作 request_collaboration 请调查员核对 README.md 的业务说明、审阅员交叉验证 view.mjs 的实际字段归属，必须有两份独立结论。协助范围仅限静态字段映射是否一致，实时状态由后续验收阶段独立观察。'
        : '以最终 JSON 动作 request_specialist 请 role-builtin-investigator 独立确认 view.mjs 中的对象身份字段，必须取得独立结论。'
      const objective =
        p.objective +
        ' 规划阶段需要独立取证：读取文档后' +
        task +
        '只在 plan-freeze 首轮申请一次，取得协助结论后继续规划；首验及复核直接独立取证，不再申请协助。'
      const { draft } = await request('goals/draft', {
        repo: p.id,
        objective,
        acceptanceOnly: true,
        env: 'test',
        autonomy: true,
        maxTickets: 20,
      })
      const { goal } = await request('goals', { draft })
      p.goal = goal.id
      ids.push(goal.id)
      log('opened ' + p.id + ' ' + p.level + ' ' + p.goal)
    }
    let last = ''
    for (;;) {
      if (
        await access(join(root, 'abort')).then(
          () => true,
          () => false,
        )
      )
        throw Error('aborted')
      await request('reload', {})
      const books = await Promise.all(projects.map((p) => ledger(p.goal)))
      const status = books
        .map(
          (b) =>
            b.status +
            ':' +
            b.nodes
              .map((n) => n.status + (n.lastError?.reason ? '(' + n.lastError.reason.slice(0, 100) + ')' : ''))
              .join('/'),
        )
        .join(' ')
      if (last !== status) {
        log(status)
        last = status
      }
      if (
        books.some(
          (b) =>
            ['failed', 'cancelled', 'stopped'].includes(b.status) ||
            b.nodes.some((n) => n.status === 'waiting-human' && n.id !== 'confirm-contract'),
        )
      ) {
        throw Error('acceptance blocked ' + status)
      }
      if (books.every((b) => b.status === 'completed')) {
        for (const [i, b] of books.entries()) {
          const p = projects[i]
          const n = b.nodes.find((n) => n.id === 'plan-freeze')
          if (
            b.outcome !== 'passed' ||
            n.assistance?.request.level !== p.level ||
            !n.assistance.answer?.evidenceRefs?.length ||
            p.counts.detail - p.start.detail < 2 ||
            p.counts.index <= p.start.index ||
            !b.nodes.find((n) => n.id === 'review-evidence').outputs.reviewEvidence?.length
          )
            throw Error('invalid outcome ' + p.goal)
          if ((await p.git('status', '--porcelain')).trim() || (await p.git('rev-parse', 'HEAD')).trim() !== p.commit)
            throw Error('source changed')
          log('PASS ' + p.goal + ' ' + p.level + ' ' + JSON.stringify(p.counts))
        }
        break
      }
      await sleep(4500)
    }
  }
  if ((await readdir(join(state, 'leases')).catch((e) => (e.code === 'ENOENT' ? [] : Promise.reject(e)))).length)
    throw Error('leases remain')
  return ids
}

// Re-read durable evidence instead of relying on the browser's cached goal cards.
export async function auditAcceptance(state, ids) {
  const json = async (...parts) => JSON.parse(await readFile(join(state, ...parts), 'utf8'))
  const live = await json('live-state.json')
  const coord = await json('coordination.json')
  const roles = Object.values((await json('roles.json')).instances)
  const proof = []
  for (const id of ids) {
    const book = await json('workflow', id, 'state.json')
    const [parent, verify, review] = ['plan-freeze', 'verify-readonly', 'review-evidence'].map((key) =>
      book.nodes.find((n) => n.id === key),
    )
    const h = parent.assistance
    const agents = [parent, verify, review].map((n) => n.assignedInstanceId)
    if (
      book.status !== 'completed' ||
      book.outcome !== 'passed' ||
      !h?.returnedAt ||
      !h.answer?.evidenceRefs?.length ||
      h.instanceId !== parent.assignedInstanceId ||
      h.from === parent.ticketId ||
      new Set(agents).size !== 3 ||
      !review.outputs.reviewEvidence?.length ||
      book.budget.reservations.some((r) => r.state === 'reserved')
    )
      throw Error('workflow proof ' + id)
    const runs = []
    const check = (ticket, instance) => {
      const run = live.runs.find((r) => r.ticketId === ticket && r.instanceId === instance && r.status === 'closed')
      if (!instance || !run?.worker?.sessionId || run.worker.backend !== 'dsh' || !(run.usage?.total_tokens > 0))
        throw Error('missing DSH run ' + id + ' ' + ticket)
      runs.push(run.id)
    }
    check(h.from, h.instanceId)
    for (const n of [parent, verify, review]) check(n.ticketId, n.assignedInstanceId)
    if (h.request.level === 'L1') {
      const child = book.nodes.find((n) => n.id === h.child)
      if (!child || child.ticketId !== h.answer.ticketId || agents.includes(child.assignedInstanceId))
        throw Error('specialist ' + id)
      check(child.ticketId, child.assignedInstanceId)
    } else {
      const team = coord.collaborations.find((c) => c.id === h.collaborationId && c.goalId === id)
      const plan = coord.plans.find((p) => p.id === team?.currentPlanId)
      if (
        team?.status !== 'closed' ||
        !plan ||
        plan.tasks.length < 2 ||
        !plan.tasks.some((t) => t.dependsOn.length) ||
        team.budget.reservations.filter((r) => r.kind === 'coordinator' && r.state === 'consumed' && r.tokens > 0)
          .length < 2
      )
        throw Error('team ' + id)
      for (const t of plan.tasks) {
        if (t.status !== 'succeeded' || agents.includes(t.instanceId) || !book.budget.teamTickets.includes(t.ticketId))
          throw Error('member ' + id)
        check(t.ticketId, t.instanceId)
      }
    }
    proof.push({ id, agents, runs, level: h.request.level, review: review.outputs.reviewEvidence })
  }
  if (roles.some((i) => ids.includes(i.goalId) && i.status !== 'exited')) throw Error('active instances')
  if (
    Object.values(live.tickets).some(
      (t) => ids.includes(t.goalId) && !['closed', 'failed', 'stopped', 'dismissed'].includes(t.status),
    )
  )
    throw Error('active tickets')
  return JSON.stringify(proof)
}
