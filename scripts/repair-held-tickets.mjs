#!/usr/bin/env node
/**
 * Issue 05 one-off repair: already-closed (done) goals may still have Tickets stuck in `workflow-held`.
 * Those are history, not work waiting on a person. This script marks them `superseded` (with reason goal-done),
 * keeping workflowHold for audit. Dry-run by default; pass --apply to write.
 *
 * Usage:
 *   node scripts/repair-held-tickets.mjs --state-dir <dir> [--apply]
 *   DSH_SUPERAGENT_STATE_DIR=<dir> node scripts/repair-held-tickets.mjs [--apply]
 */
import { access, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LiveState } from '../lib/live/state.js'
import { appendActivity } from '../lib/live/activities.js'

/** Pure selector so the repair rule is testable without a state directory. */
export function planHeldRepair(tickets, doneGoalIds) {
  const done = new Set(doneGoalIds)
  return Object.values(tickets ?? {}).filter(ticket => ticket && ticket.status === 'workflow-held'
    && (done.has(ticket.goalId) || done.has(ticket.workflow?.goalId))).map(ticket => ticket.id)
}

export async function repairHeldTickets({ stateDir, apply = false, log = console.log } = {}) {
  const dir = resolve(stateDir)
  const liveFile = join(dir, 'live-state.json')
  await access(liveFile)
  let doneGoalIds = []
  try {
    const goals = JSON.parse(await readFile(join(dir, 'goals.json'), 'utf8'))
    doneGoalIds = (Array.isArray(goals?.goals) ? goals.goals : []).filter(goal => goal?.state === 'done').map(goal => goal.id)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const state = new LiveState(dir)
  await state.load()
  const ids = planHeldRepair(state.state.tickets, doneGoalIds)
  if (!ids.length) {
    log(`没有需要清理的 workflow-held 工单（已收口目标 ${doneGoalIds.length} 个）`)
    return { ids: [], applied: false }
  }
  if (!apply) {
    log(`将清理 ${ids.length} 条已收口目标的 workflow-held 工单（dry-run，加 --apply 写入）：`)
    for (const id of ids) log(`  ${id}`)
    return { ids, applied: false }
  }
  const at = new Date().toISOString()
  await state.atomic(doc => {
    for (const id of ids) {
      const ticket = doc.tickets?.[id]
      if (!ticket || ticket.status !== 'workflow-held') continue
      ticket.status = 'superseded'
      ticket.supersededAt = at
      ticket.supersededReason = 'goal-done'
      appendActivity(ticket, { kind: 'status', actorKind: 'system', from: 'workflow-held', to: 'superseded',
        detail: '目标已收口，旧的冻结候选已替代' })
      doc.tickets[id] = ticket
    }
  })
  log(`已清理 ${ids.length} 条 workflow-held 工单：${ids.join(', ')}`)
  return { ids, applied: true }
}

function parseArgs(argv) {
  const args = { apply: false, stateDir: '' }
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--apply') args.apply = true
    else if (value === '--state-dir') { args.stateDir = argv[++index] ?? ''; if (!args.stateDir) throw new Error('--state-dir 缺少路径') }
    else if (value === '--help' || value === '-h') { console.log('用法：node scripts/repair-held-tickets.mjs [--state-dir <dir>] [--apply]'); process.exit(0) }
    else throw new Error(`未知参数：${value}`)
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const stateDir = args.stateDir || process.env.DSH_SUPERAGENT_STATE_DIR || join(homedir(), '.dsh/superagent')
  await repairHeldTickets({ stateDir, apply: args.apply })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
