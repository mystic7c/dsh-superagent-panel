/* Small utilities shared by the Superagent panel: class names, icons, time/format helpers, and a safe Markdown subset.
   Plain script text inside the bundle factory; see scripts/build-client.mjs. */

import { timeLocale, when } from "./i18n.js"
import { StatusIcon } from "./controls.js"
import { RawValue } from "./widgets.js"
import { React, h } from "./react.js"
export const PANEL_ID = 'superagent'
export const LOCALE_NS = 'superagent'
export const API = '/superagent/api'
export const PAGE_SIZE = 20

export const cx = (...names) => names.filter(Boolean).join(' ')

/* Icon set copied in behavior from the host's own controls but drawn here: the plugin must not import the host's
   component packages, and `currentColor` keeps icons consistent with the active theme. Icons are stroke paths on a
   24×24 grid; the shape itself carries meaning where color is only supplementary (see StatusIcon). */
export const ICON_PATHS = {
  'chevron-left': 'M15 5l-7 7 7 7',
  'chevron-right': 'M9 5l7 7-7 7',
  'chevron-down': 'M5 9l7 7 7-7',
  'chevron-up': 'M5 15l7-7 7 7',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4',
  question: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01',
  close: 'M6 6l12 12M18 6L6 18',
  settings: 'M4 7h10M18 7h2M4 17h4M12 17h8M16 5v4M10 15v4',
  refresh: 'M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  session: 'M4 5h16v14H4zM8 10l3 2-3 2M13 15h3',
  stop: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.5 9.5h5v5h-5z',
  pause: 'M9 6v12M15 6v12',
  play: 'M8 5l11 7-11 7z',
  unsubscribe: 'M6 16v-5a6 6 0 0 1 10-4.5M18 11v5l2 2H8M10 20h4M4 4l16 16',
  dismiss: 'M4 4l16 16M9.9 5.2A9 9 0 0 1 21 12a12 12 0 0 1-2.4 3.2M6.3 6.4A12 12 0 0 0 3 12c2 4 5.5 6 9 6 1.4 0 2.7-.3 3.9-.9',
  review: 'M9 4h6v3H9zM7 5H5v15h14V5h-2M9 13l2 2 4-4',
  diff: 'M5 8h8M9 4v8M5 16h8',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2',
  history: 'M3.5 12a8.5 8.5 0 1 0 2.5-6M3.5 4v4h4M12 8v4l3 2',
  shield: 'M12 3l7 3v6c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9V6z',
  decision: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8.5 12.5l2.5 2.5 4.5-5',
  message: 'M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H10l-5 4V6a1 1 0 0 1 1-1z',
  inbox: 'M4 13l2.5-8h11l2.5 8M4 13v6h16v-6M4 13h5l1 2h4l1-2h5',
  hash: 'M10 4L8 20M16 4l-2 16M5 9h15M4 15h15',
  filter: 'M4 5h16l-6 7.5V18l-4 2v-7.5z',
  user: 'M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4 20c1.5-3.5 4.5-5 8-5s6.5 1.5 8 5',
  alert: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7.5v5.5M12 16.5h.01',
  queue: 'M4 6h16M4 12h16M4 18h10',
  blocked: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM5.6 5.6l12.8 12.8',
  plus: 'M12 5v14M5 12h14',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  copy: 'M9 9h10v11H9zM5 15V4h10',
  pull: 'M7 4a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM7 8v8M7 16a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM17 16a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM17 16V9a2 2 0 0 0-2-2h-4M13 5l-2 2 2 2',
  robot: 'M12 3v3M8 8h8a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3v-5a3 3 0 0 1 3-3zM9 13h.01M15 13h.01M10 17h4',
  // Redesign additions (contract §3.3): state shapes and menu affordances.
  check: 'M5 12.5l4.5 4.5L19 7',
  x: 'M6 6l12 12M18 6L6 18',
  'circle-check': 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8.5 12.5l2.5 2.5 4.5-5',
  'alert-triangle': 'M12 4l9 16H3zM12 10v4.5M12 17.3h.01',
  circle: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
  more: 'M5.2 12h1.2M11.4 12h1.2M17.6 12h1.2',
  // 原型空态的准星（scope）：『还没有目标』那一格用的是它。
  scope: 'M12 3v3M12 18v3M3 12h3M18 12h3M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
}

export function Icon({ name, size = 16 }) {
  return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
    strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, h('path', { d: ICON_PATHS[name] ?? ICON_PATHS.alert }))
}

/** The sidebar entry's icon: a small agent head with a tool, colored with the current sidebar state. */
export function SuperagentIcon({ size }) {
  return h('svg', { width: size, height: size, viewBox: '0 0 64 64', fill: 'none', 'aria-hidden': 'true', style: { display: 'block' } },
    h('rect', { x: 8, y: 20, width: 34, height: 26, rx: 8, fill: 'currentColor', opacity: 0.9 }),
    h('rect', { x: 14, y: 26, width: 22, height: 13, rx: 5, fill: 'var(--dsw-alias-bg-base, transparent)' }),
    h('circle', { cx: 21, cy: 32.5, r: 2.4, fill: 'currentColor' }),
    h('circle', { cx: 29, cy: 32.5, r: 2.4, fill: 'currentColor' }),
    h('path', { d: 'M25 15v5', stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round' }),
    h('circle', { cx: 25, cy: 14, r: 2.4, fill: 'currentColor' }),
    h('path', { d: 'M48 35l8 8-5 5-8-8z', fill: 'currentColor', opacity: 0.75 }),
    h('path', { d: 'M8 50h30', stroke: 'currentColor', strokeWidth: 3, strokeLinecap: 'round', opacity: 0.35 }))
}

/* ---------- shared formatting helpers (contract §3.3; pages and shell-data use these instead of local copies) ---------- */

/** First `len` characters of an opaque id (`tkt_1b6f9c…`) for inline labels; long ids alone belong in RawValue. */
export function shortId(value, len = 6) {
  const text = String(value ?? '')
  if (!text) return ''
  return text.length <= len ? text : `${text.slice(0, len)}…`
}

/** The DSH Session that executed this run, or '' when no Session this UI can open carried it.
    A DSH worker creates its Session under the id the executor asked for (`worker-<ticket>-<run tail>`), and the panel
    links the run ID into that conversation. Codex / Claude run their own CLI thread and record a thread id there, so
    only a DSH-backed worker names an openable Session. */
export function executorSessionId(run) {
  if (!run || typeof run !== 'object') return ''
  const worker = run.worker && typeof run.worker === 'object' ? run.worker : undefined
  if (worker?.backend === 'dsh' && typeof worker.sessionId === 'string' && worker.sessionId) return worker.sessionId
  return ''
}

/** Absolute wall-clock time (hh:mm:ss) for "更新于/已保存于" lines; invalid or empty input renders as ''. */
export function hhmmss(value, lang) {
  if (value === undefined || value === null || value === '') return ''
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString(timeLocale(lang), { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}

/** Wall-clock time (hh:mm) for the 30-second status surfaces: seconds imply a precision the poll does not have. */
export function hhmm(value, lang) {
  return hhmmss(value, lang).slice(0, 5)
}

/** True when a link leaves this origin; such links open in a new tab with rel=noopener. */
export function isExternal(url) {
  if (typeof url !== 'string' || url === '') return false
  try {
    const base = typeof location === 'undefined' ? 'http://localhost' : location.origin
    const target = new URL(url, base)
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return false
    return typeof location === 'undefined' || target.origin !== location.origin
  } catch { return false }
}

/** Only an absolute http(s) URL may be written into an href. Everything else (javascript:, data:, relative paths)
    is rendered as inert text: URLs shown here come from live.json, GitLab and Octo payloads. */
export function safeHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : ''
}

/* ---------- scrolling inside the panel ----------
   The panel renders inside the host's SPA, which wraps every plugin page in its own scroll container. `scrollIntoView`
   walks every scrollable ancestor, so jumping to a section also moved the host frame — the DSH header and sidebar slid
   out of the viewport (UI review U-01). Sections therefore scroll the panel's own scroller (`.sa-scroll`) by setting
   its scrollTop, and the host frame keeps the position it had. */

/** The scroll container that belongs to the panel for `node`: `.sa-scroll` when present, else the nearest scrolling
    ancestor inside the panel. Returns undefined for a detached node. */
export function panelScroller(node) {
  let current = node?.nodeType === 1 ? node : undefined
  while (current) {
    if (current.classList?.contains?.('sa-scroll')) return current
    if (typeof current.scrollHeight === 'number' && current.scrollHeight > current.clientHeight + 1) return current
    current = current.parentElement
  }
  return undefined
}

/** Titles arrive as Markdown one-liners whose link target is an absolute host path the reader can neither open nor use;
    printing the source made every list row read `[标题](/Users/…)` and truncate mid-path (ui review A-01). Show the
    label, drop the backticks around inline code, and collapse whitespace so one row stays one line. */
export function plainTitle(text) {
  return String(text ?? '')
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/** A deep-linked or remembered page offset can point past the end of a shrinking result set. Returns the last page's
    offset when that happens, and `undefined` when the requested offset is fine (or the total is not known yet). */
export function clampPageOffset(offset, total, pageSize) {
  if (!Number.isFinite(offset) || !Number.isFinite(total)) return undefined
  // An empty result set has exactly one page: an offset from a stale link or a shrinking filter returns to page 1
  // instead of leaving the pager on a page that no longer exists (review P3).
  if (total <= 0) return offset > 0 ? 0 : undefined
  if (offset < total) return undefined
  return Math.max(0, Math.floor((total - 1) / pageSize) * pageSize)
}

/** Bring `target` (an element, or an element id inside the panel) to the top of the panel's scroller. `align:'center'`
    centres it instead. Returns false when the target or its geometry is unavailable, in which case nothing is scrolled:
    a test DOM (jsdom reports zeroed rects) and a detached node must not move the page. */
export function scrollPanelTo(target, options = {}) {
  const node = typeof target === 'string'
    ? (typeof document === 'undefined' ? undefined : document.getElementById(target))
    : target
  if (!node || typeof node.getBoundingClientRect !== 'function') return false
  const scroller = panelScroller(node)
  if (!scroller || typeof scroller.getBoundingClientRect !== 'function') return false
  const behavior = options.behavior ?? 'smooth'
  const gap = options.gap ?? 12
  const nodeRect = node.getBoundingClientRect()
  const scrollerRect = scroller.getBoundingClientRect()
  const offset = nodeRect.top - scrollerRect.top
  const top = options.align === 'center'
    ? scroller.scrollTop + offset - (scroller.clientHeight - nodeRect.height) / 2
    : scroller.scrollTop + offset - gap
  const next = Math.max(0, Math.round(top))
  if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ top: next, behavior })
  else scroller.scrollTop = next
  return true
}

/* ---------- shareable URL state (deep links) ----------
   The panel lives inside a host SPA that owns the address bar, so it only ever claims a fragment of its own
   (`#<prefix>=<json>`; anything else belongs to the host). Reads and writes are best-effort: an opaque origin can
   throw on history, and a host is free to rewrite the URL at any moment, which must never break the panel. */

/** Longest fragment this panel agrees to decode: a route is a few hundred characters, so anything bigger is not ours. */
export const HASH_STATE_MAX = 4096

/** Build the fragment for `value`; the exact string is also what `writeHashState` compares against and returns. */
export function hashStateFragment(prefix, value) {
  return `#${prefix}=${encodeURIComponent(JSON.stringify(value))}`
}

/** Decode the JSON object stored by this panel under `#<prefix>=`; `undefined` for a foreign, absent or corrupt one. */
export function readHashState(prefix) {
  try {
    if (typeof location === 'undefined') return undefined
    const hash = String(location.hash ?? '')
    const marker = `#${prefix}=`
    if (!hash.startsWith(marker) || hash.length > HASH_STATE_MAX) return undefined
    const value = JSON.parse(decodeURIComponent(hash.slice(marker.length)))
    return value && typeof value === 'object' ? value : undefined
  } catch { return undefined }
}

/** Rewrite the panel's fragment in place and return it, or `undefined` when the URL was left alone. `replaceState`
    (never hash assignment) keeps the host's back/forward entries untouched; a non-empty fragment that is not ours is
    the host's own state and is preserved rather than overwritten. */
export function writeHashState(prefix, value) {
  try {
    if (typeof location === 'undefined' || typeof history === 'undefined' || typeof history.replaceState !== 'function') return undefined
    const marker = `#${prefix}=`
    const current = String(location.hash ?? '')
    if (current && !current.startsWith(marker)) return undefined
    const next = hashStateFragment(prefix, value)
    if (current === next) return next
    history.replaceState(history.state, '', `${location.pathname}${location.search}${next}`)
    return next
  } catch { return undefined }
}

/* R2-05: one remote repository may be hosted on GitLab or GitHub, so labels that name the host must be computed from
   the base URL instead of hard-coding "GitLab" on a GitHub-backed repository. Unknown/empty URLs keep the GitLab
   wording, which is what the engine's Merge Request flow assumes. */
export const repoHost = repo => hostOfUrl(repo?.gitlab?.baseUrl ?? repo?.baseUrl)
export const hostOfUrl = url => /github\.com/i.test(String(url ?? '')) ? 'github' : 'gitlab'
export const hostName = host => host === 'github' ? 'GitHub' : 'GitLab'

/* Structured worker reports: agents sometimes answer with a bare JSON object or a ```json fence. Parsing it lets the
   UI show a readable summary and field view instead of a raw code block. */
export function parseStructuredReport(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  const candidates = []
  if (raw.startsWith('{') || raw.startsWith('[')) candidates.push(raw)
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)
  if (fence) candidates.push(fence[1].trim())
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate)
      if (value && typeof value === 'object') return value
    } catch { /* not JSON */ }
  }
  // Older workflow state and handoffs kept only the first 200/300 characters of a JSON report, cutting the fence and
  // string mid-way. Salvage the known top-level text fields so the UI still shows a readable summary, never raw JSON.
  const rawFence = /^```(?:json)?\s*/i.exec(raw)
  const body = rawFence ? raw.slice(rawFence[0].length) : raw
  if (!rawFence && !/^[\[{]/.test(body)) return null
  const start = body.search(/[\[{]/)
  if (start < 0 || body[start] !== '{') return null
  const partial = {}
  const field = /"(scope|summary|title|conclusion|objective|nextAction|next|verdict)"\s*:\s*"((?:[^"\\]|\\.)*?)(?:"|$)/g
  let match
  while ((match = field.exec(body.slice(start)))) {
    if (match[1] in partial) continue
    let value = match[2]
    try { value = JSON.parse(`"${value}"`) } catch {
      value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    }
    partial[match[1]] = value
  }
  return Object.keys(partial).length ? partial : null
}

/** One-line human summary of a parsed structured report. */
export function structuredSummaryText(value, max = 240) {
  const clip = text => {
    const line = String(text ?? '').replace(/\s+/g, ' ').trim()
    return line.length > max ? `${line.slice(0, max - 1)}…` : line
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  for (const key of ['scope', 'summary', 'title', 'conclusion', 'objective', 'nextAction', 'next']) {
    if (typeof value[key] === 'string' && value[key].trim()) return clip(value[key])
  }
  if (typeof value.verdict === 'string' && value.verdict.trim()) {
    const verdict = value.verdict.trim()
    return clip(`评审结论：${{ pass: '通过', fail: '未通过', blocked: '阻塞' }[verdict.toLowerCase()] ?? verdict}`)
  }
  const parts = []
  if (Array.isArray(value.acIds) || Array.isArray(value.acs)) parts.push(`AC ${(value.acIds ?? value.acs).length} 条`)
  if (Array.isArray(value.flows)) parts.push(`流程 ${value.flows.length} 步`)
  if (Array.isArray(value.states)) parts.push(`状态 ${value.states.length} 项`)
  if (Array.isArray(value.copy)) parts.push(`文案 ${value.copy.length} 条`)
  if (Array.isArray(value.accessibility)) parts.push(`无障碍 ${value.accessibility.length} 条`)
  const files = value.changedFiles ?? value.changedPaths
  if (Array.isArray(files)) parts.push(`改动文件 ${files.length} 个`)
  if (Array.isArray(value.risks ?? value.findings)) parts.push(`风险 ${(value.risks ?? value.findings).length} 项`)
  if (parts.length) return clip(`结构化报告：${parts.join('，')}`)
  const keys = Object.keys(value)
  return clip(keys.length ? `结构化报告（${keys.length} 项：${keys.slice(0, 4).join('、')}${keys.length > 4 ? '…' : ''}）` : '结构化报告')
}
