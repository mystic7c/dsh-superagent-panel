// 群内计划决定回复协议：稳定码、严格解析、命令/回执文案与请求输入摘要（纯函数，无状态）。
import { createHash } from 'node:crypto'

export const PLAN_ACTIONS = Object.freeze(['adopt', 'revise', 'reject'])
const ACTION_WORDS = Object.freeze({ 采纳: 'adopt', 修改: 'revise', 不采纳: 'reject' })
const ACTION_LABELS = Object.freeze({ adopt: '已采纳', revise: '已登记修改意见', reject: '已记录不采纳' })
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function planStableCode({ collaborationId = '', planId = '', revision = 1 } = {}) {
  const digest = createHash('sha256').update(`${collaborationId}:${planId}:${revision}`).digest()
  let code = ''
  for (let index = 0; index < 4; index += 1) code += CODE_ALPHABET[digest[index] % CODE_ALPHABET.length]
  return `PL-${code}`
}

/** @param {any} plan */
export function planReplyCodeOf(plan) {
  if (typeof plan?.replyCode === 'string' && /^PL-[A-Z0-9]{4}$/.test(plan.replyCode)) return plan.replyCode
  return planStableCode({ collaborationId: plan?.collaborationId ?? '', planId: plan?.id ?? '', revision: plan?.revision ?? 1 })
}

export function planInputHash({ collaborationId = '', planId = '', revision = null, action = '', reason = '' } = {}) {
  return createHash('sha256')
    .update(JSON.stringify([String(collaborationId), String(planId), revision === null || revision === undefined ? null : Number(revision),
      String(action), String(reason ?? '').trim()]))
    .digest('hex')
}

/** @param {any} action @param {any} [plan] */
export function planReceiptText(action, plan = null) {
  const label = ACTION_LABELS[action] ?? '已记录'
  const ref = plan?.replyCode ? `${plan.replyCode} r${plan.revision}` : ''
  return ref ? `${label}：${ref}` : label
}

/** @param {any} [input] */
export function renderPlanNotice(input = {}) {
  const plan = input?.plan
  const code = planReplyCodeOf(plan)
  const rev = plan?.revision ?? 1
  return [
    `待采纳计划 ${plan?.id ?? ''}（稳定码 ${code} · r${rev}）`,
    `采纳 ${code} r${rev}`,
    `修改 ${code} r${rev}：<理由>`,
    `不采纳 ${code} r${rev}`,
  ].join('\n')
}

const QUOTE_MARKER = /^(\s*>|引用|转发|【引用】|【转发】|\[引用\]|\[转发\]|From:|On .+ wrote:)/i

function hasQuoteOrForward(text, input) {
  if (!input || typeof input !== 'object') return false
  if (input.quoted === true || input.forwarded === true) return true
  if (input.quote || input.forward || input.quotedBy || input.forwardedBy) return true
  for (const holder of [input.raw, input.payload, input.message, input]) {
    if (!holder || typeof holder !== 'object') continue
    if (holder.quote || holder.quoted || holder.forward || holder.forwarded) return true
    if (holder.quoteMessageId || holder.forwardFrom || holder.quotedMessage) return true
  }
  return QUOTE_MARKER.test(text)
}

/**
 * Parse one group reply. Recognized means the text starts with a plan command word: the caller must keep it on the
 * plan path (never fall through to ordinary intake), even when `ok` is false.
 */
/** @param {any} rawText @param {any} [input] @returns {any} */
export function parsePlanReply(rawText, input = {}) {
  const text = String(rawText ?? '').trim()
  const match = /^(采纳|不采纳|修改)(?=\s|[:：]|$)/.exec(text)
  if (!match) return { recognized: false, ok: false, code: 'plan-reply-not-command' }
  const action = ACTION_WORDS[match[1]]
  const fail = (code, extra = {}) => ({ recognized: true, ok: false, code, action, ...extra })
  if (hasQuoteOrForward(text, input)) return fail('plan-reply-quoted')
  if (text.includes('\n') || text.includes('\r')) return fail('plan-reply-multiple')
  const rest = text.slice(match[0].length).trim()
  if (!rest) return fail('plan-reply-format')
  const refMatch = /^(PL-[A-Z0-9]{4}|P-\d+)(?=$|\s|[:：])/i.exec(rest)
  if (!refMatch) return fail('plan-reply-format')
  const ref = refMatch[1].toUpperCase()
  const refKind = ref.startsWith('PL-') ? 'code' : 'id'
  let tail = rest.slice(refMatch[1].length).trim()
  let revision = null
  const revMatch = /^[rR](\d+)(?=$|\s|[:：])/.exec(tail)
  if (revMatch) {
    revision = Number(revMatch[1])
    if (!Number.isInteger(revision) || revision < 1) return fail('plan-reply-format')
    tail = tail.slice(revMatch[0].length).trim()
  }
  if (action === 'revise') {
    if (/^[:：]/.test(tail)) tail = tail.slice(1).trim()
    if (!tail) return fail('plan-reply-reason-required', { ref, refKind, revision })
    if (/^(?:采纳|修改|不采纳)\s+(?:PL-[A-Z0-9]{4}|P-\d+)/i.test(tail)) return fail('plan-reply-multiple')
    return { recognized: true, ok: true, action, ref, refKind, revision, reason: tail.slice(0, 1000) }
  }
  if (tail && !/^[。.！!]+$/.test(tail)) return fail('plan-reply-format')
  return { recognized: true, ok: true, action, ref, refKind, revision, reason: '' }
}
