/* Shared, context-aware widgets: section headers, key/value blocks, safe Markdown, confirmation actions, the page
   head, empty/error/loading states, the save bar, raw-value folding and the glossary. Signatures are frozen by
   spec/impl-contract-2026-11.md §3.2; pages only use these props.

   Written in JSX (compiled to the same `h` binding the build prelude defines). */

import { Icon, cx, hhmmss, isExternal, safeHttpUrl } from "./util.js"
import { GLOSSARY, GLOSSARY_VALUES, errorText, fullTime, readableMarkers, translate, when } from "./i18n.js"
import { inlines, markdownBlocks } from "./markdown.js"
import { Button, CopyButton, IconButton, InfoTip, Modal, STATUS_STATES, StatusIcon, StatusText, Tag, controlIcon } from "./controls.js"
import { same, useAction, usePanel } from "./api.js"
import { Fragment, React, h, useEffect, useState } from "./react.js"
/** One shared 30s tick for every relative timestamp: the poll skips identical payloads, so without it "3 分钟前"
    froze until something else changed the document. */
const clockSubscribers = new Set()
let clockTimer
function subscribeClock(listener) {
  clockSubscribers.add(listener)
  if (!clockTimer) clockTimer = setInterval(() => {
    const now = Date.now()
    for (const notify of clockSubscribers) notify(now)
  }, 30000)
  return () => {
    clockSubscribers.delete(listener)
    if (!clockSubscribers.size && clockTimer) { clearInterval(clockTimer); clockTimer = undefined }
  }
}
function useClock() {
  const [, setNow] = useState(Date.now())
  useEffect(() => subscribeClock(setNow), [])
}

/** Relative time with an absolute tooltip; the only timestamp renderer pages need. */
/** @param {{ at?: any }} props */
export function When({ at }) {
  const { t } = usePanel()
  useClock()
  return <time dateTime={at} title={fullTime(at, t.lang)}>{when(at, t.lang)}</time>
}

/** @param {{ title?: any, count?: any, icon?: any, hint?: any, action?: any, badge?: any, id?: string, children?: any,
 *  collapsible?: boolean, open?: boolean, onToggle?: (open: boolean) => void, toggleLabel?: string }} props
 *  `aria-label` keeps the heading's accessible name to the title: the count, hint and action buttons inside the
 *  <h2> made a screen reader announce "运行质量去执行页" (ui audit B-07). */
export function Section({ title, count, icon, hint, action, badge, id, children, collapsible = false, open = true,
  onToggle, toggleLabel }) {
  // A collapsible Section keeps its body mounted and hides it with `hidden`: the DOM stays stable for scroll
  // restoration and for the render gate's text queries, and the disclosure state stays honest for assistive tech.
  const heading = <>
    {icon ? <span className="sa-section-icon">{controlIcon(icon, 15)}</span> : null}
    <span className="sa-section-name">{title}</span>
    {count !== undefined && count !== null
      ? <span className="sa-count" data-empty={Number(count) === 0 ? 'true' : undefined}>{count}</span> : null}
    {hint ? <InfoTip text={hint} /> : null}
    {badge ?? null}
    {action ? <span className="sa-section-action">{action}</span> : null}
  </>
  const bodyId = collapsible && id ? `${id}-body` : undefined
  return <section className="sa-section" id={id}>
    {collapsible
      ? <h2 className="sa-section-title" aria-label={typeof title === 'string' ? title : undefined}>
        <button type="button" className="sa-section-toggle" aria-expanded={open ? 'true' : 'false'}
          aria-controls={bodyId} onClick={() => onToggle?.(!open)} title={toggleLabel}>
          {heading}<span className="sa-section-chevron" aria-hidden="true" />
        </button>
      </h2>
      : <h2 className="sa-section-title" aria-label={typeof title === 'string' ? title : undefined}>{heading}</h2>}
    {collapsible ? <div className="sa-section-body" id={bodyId} hidden={!open}>{children}</div> : children}
  </section>
}

/** @param {{ children?: any, tone?: string }} props — `tone` is accepted for call-site symmetry; the paragraph keeps the inline style */
export function Hint({ children, tone: _tone }) { return <p className="sa-hint">{children}</p> }

/** @param {{ rows?: any[], className?: string }} props */
/** A label/value list. Each row is the prototype's `kv-row` (label column 96px, value takes the rest).
 * @param {{ rows: any, className?: string }} props */
export function KeyValues({ rows, className = undefined }) {
  return <dl className={cx('sa-kv', 'kv', className)}>
    {rows.map(([key, value], index) => <div key={index} className="kv-row">
      <dt>{key}</dt><dd>{value}</dd>
    </div>)}
  </dl>
}

/** Scroll to an in-document target without touching `location.hash` (the panel owns that fragment). */
function scrollToAnchor(url) {
  try {
    const id = decodeURIComponent(String(url).slice(1))
    const target = typeof document === 'undefined' ? null : document.getElementById(id)
    if (target) target.scrollIntoView({ block: 'start' })
  } catch { /* a malformed fragment is a no-op, not a crash */ }
}

/** @param {{ parts?: any[], depth?: number }} props */
export function Inlines({ parts, depth = 0 }) {
  return <>{parts.map((part, index) => part.kind === 'bold' ? <strong key={index}>{part.text}</strong>
    : part.kind === 'code' ? <code key={index} className="sa-code" translate="no">{part.text}</code>
    // Link labels can carry their own inline markup (`[`file.sql`](path)`); parse the label instead of printing its
    // backticks literally. An autolinked URL's label is the URL itself, so a second parse yields the same link again:
    // nested rendering therefore stops after one level. Without that stop a bare URL recursed until the heap died.
    : part.kind === 'link' ? depth > 0 ? part.text
      // An in-document target (`#section`) is not a URL: letting the browser follow it replaces the panel's `#sa=`
      // fragment, which is how the panel mirrors its route — the view was lost on click (review P3).
      : part.url.startsWith('#')
        ? <a key={index} className="sa-inline-link" href={part.url} title={part.url}
          onClick={(event) => { event.preventDefault(); scrollToAnchor(part.url) }}>
          <Inlines parts={inlines(part.text)} depth={depth + 1} />
        </a>
      : <a key={index} className="sa-inline-link" href={part.url} title={part.url} target="_blank" rel="noopener noreferrer">
        <Inlines parts={inlines(part.text)} depth={depth + 1} />
      </a>
    // A repository-relative target (a changed file, a spec doc) has no URL inside the app shell: show the label as
    // reference text with the target in the tooltip instead of linking somewhere that 404s.
    : part.kind === 'ref' ? <span key={index} className="sa-code" title={part.url} translate="no">
      {depth > 0 ? part.text : <Inlines parts={inlines(part.text)} depth={depth + 1} />}
    </span>
    : <Fragment key={index}>{part.text}</Fragment>)}</>
}

/** Render a safe Markdown subset; raw HTML is shown as text. Fenced code gets its own block with a copy control. */
export function MarkdownLite({ text }) {
  const blocks = markdownBlocks(text)
  // The page already owns h2. Rank from this document's own shallowest heading, so a body that starts at `##` renders
  // h3 instead of skipping a level under the page's h2 (the previous fixed offset turned `##` into h4).
  const levels = blocks.filter(block => block.kind === 'heading').map(block => block.level ?? 2)
  const topLevel = levels.length ? Math.min(...levels) : 2
  return <div className="sa-md">{blocks.map((block, index) => {
    if (block.kind === 'code') {
      return <div key={index} className="sa-md-code">
        <div className="sa-md-code-head">
          <span className="sa-md-code-lang">{block.lang || 'code'}</span>
          <CopyButton value={block.text} />
        </div>
        <pre className="sa-md-pre" translate="no">{block.text}</pre>
      </div>
    }
    if (block.kind === 'list') {
      const List = /** @type {any} */ (block.ordered ? 'ol' : 'ul')
      return <List key={index}>
        {block.items.map((item, at) => <li key={at}><Inlines parts={inlines(item)} /></li>)}
      </List>
    }
    if (block.kind === 'heading') {
      const Heading = /** @type {any} */ (`h${Math.min(6, 3 + Math.max(0, (block.level ?? 2) - topLevel))}`)
      return <Heading key={index} className="sa-md-heading"><Inlines parts={inlines(block.text)} /></Heading>
    }
    return <p key={index}><Inlines parts={inlines(block.text)} /></p>
  })}</div>
}

/** @param {{ text?: any, limit?: number, lines?: number }} props */
export function ClampText({ text, limit = 480, lines = 8 }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const long = String(text ?? '').length > limit || String(text ?? '').split('\n').length > lines
  return <>
    <div className={long && !open ? `sa-event-text sa-clamp-${lines}` : 'sa-event-text'}>
      <Inlines parts={inlines(readableMarkers(t, text))} />
    </div>
    {long ? <button type="button" className="sa-textlink sa-more" aria-expanded={open}
      onClick={() => setOpen(!open)}>{open ? t('collapse') : t('expand')}</button> : null}
  </>
}

/** Destructive/irreversible action behind a confirmation dialog that states the consequence. `confirmLabel` names the
    action on the button ("Publish MR", "Delete branch and ignore"); the generic "Confirm" is only the fallback. */
/** @param {{ label?: any, title?: any, message?: any, confirmLabel?: any, onConfirm?: (...args: any[]) => any, variant?: string, icon?: any }} props */
export function ConfirmButton({ label, title, message, confirmLabel, onConfirm, variant = 'ghost', icon }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const confirm = useAction(onConfirm)
  return <>
    <Button variant={variant} size="sm" icon={controlIcon(icon, 14)} onClick={() => setOpen(true)}>{label}</Button>
    <Modal open={open} onClose={() => setOpen(false)} title={title} closeLabel={t('close')} description={message}
      footer={<>
        <Button variant="ghost" onClick={() => setOpen(false)}>{t('cancel')}</Button>
        <Button variant={variant === 'danger' ? 'danger' : 'primary'} disabled={confirm.busy}
          onClick={() => { void confirm.run().then(done => { if (done) setOpen(false) }) }}>{confirmLabel ?? t('confirm')}</Button>
      </>} />
  </>
}

/** External link; new tab only for links that leave this origin. Anything that is not a plain http(s) URL
    (javascript:, data:, vbscript:, …) renders as inert text: URLs here come from operator config and GitLab/Octo
    payloads, so an unchecked scheme would be a stored-XSS sink. */
/** @param {{ href?: any, children?: any, icon?: any }} props */
export function ExternalLink({ href, children, icon = 'external' }) {
  const safe = safeHttpUrl(href)
  if (!safe) return <span className="sa-inline-link link-btn">{children}</span>
  const external = isExternal(safe)
  return <a className="sa-inline-link" href={safe} target={external ? '_blank' : undefined} rel={external ? 'noopener noreferrer' : undefined}>
    {icon ? <Icon name={icon} size={13} /> : null}{icon ? ' ' : null}{children}
  </a>
}

/** Legacy loading/error line; new code uses ErrorState/Skeleton. */
/** @param {{ error?: any, loading?: any }} props */
export function LoadState({ error, loading }) {
  const { t } = usePanel()
  if (error) return <p className="sa-error" role="alert">{errorText(error)}</p>
  return loading ? <Hint>{t('loading')}</Hint> : null
}

/** Detail-page head: back (route history), 20/600 title, meta line and actions. `showBack` is false for a detail
    rendered as a master-detail pane, where there is no list route to return to. */
/** @param {{ title?: any, meta?: any, actions?: any, showBack?: boolean, headRef?: any }} props */
export function PageHead({ title, meta, actions, showBack = true, headRef }) {
  const { back, backLabel, t } = usePanel()
  return <div ref={headRef} className="sa-page-head">
    {showBack ? <div className="sa-page-head-top">
      <Button variant="ghost" size="sm" icon={<Icon name="chevron-left" size={14} />} onClick={back}>{backLabel || t('back')}</Button>
    </div> : null}
    <div className="sa-page-head-main">
      {/* The panel's own 「超级智能体」 is the page's single h1; a detail page is one level below it, so this head is h2
          and the sections keep the same level. Does not collide with the sections because that head is not a section. */}
      <h2 className="sa-page-head-title" title={typeof title === 'string' ? title : undefined}>{title}</h2>
      {actions ? <div className="sa-page-head-actions">{actions}</div> : null}
    </div>
    {meta ? <div className="sa-page-head-meta">{meta}</div> : null}
  </div>
}

/** §13.9 dual baseline: the prototype's page bar — the page's name, one sentence on what it answers, and a count
    note on the title row. Static pages (流水 / 成员 / 设置) use it instead of a detail page head. */
export function PageBar({ title, hint, note }) {
  return <div className="sa-pagebar page-bar">
    <div className="sa-pagebar-main page-bar-main">
      <h2 className="sa-pagebar-title page-title">{title}</h2>
      {hint ? <p className="sa-pagebar-hint page-sub">{hint}</p> : null}
    </div>
    {note ? <div className="sa-pagebar-note page-tools"><span className="count-note">{note}</span></div> : null}
  </div>
}

/** Positive empty state: one teaching sentence plus one next step. `state` ('done') tints it as a success message. */
/** @param {{ icon?: any, title?: any, hint?: any, action?: any, state?: any }} props */
export function EmptyState({ icon = 'inbox', title, hint, action, state }) {
  return <div className="sa-empty" data-state={state}>
    {icon ? <span className="sa-empty-icon">
      {state ? <StatusIcon state={state} size={20} spin={false} /> : <Icon name={icon} size={20} />}
    </span> : null}
    <div className="sa-empty-body">
      <p className="sa-empty-title">{title}</p>
      {hint ? <p className="sa-empty-hint">{hint}</p> : null}
    </div>
    {action ? <div className="sa-empty-action">{action}</div> : null}
  </div>
}

/** Plain-language error with a retry and a folded raw value (never a bare stack trace). */
/** @param {{ error?: any, onRetry?: () => void }} props */
export function ErrorState({ error, onRetry }) {
  const { t } = usePanel()
  const message = error instanceof Error ? error.message : String(error ?? '')
  const raw = error instanceof Error ? (error.stack || error.message) : message
  return <div className="sa-error-state" role="alert">
    <StatusIcon state="error" size={16} />
    <div className="sa-error-state-body">
      <p className="sa-error-state-title">{message || t('unknown')}</p>
      <p className="sa-error-state-hint">{t('errorHint')}</p>
      {raw && raw !== message ? <Folded summary={t('rawError')}><pre className="sa-pre" translate="no">{raw}</pre></Folded> : null}
    </div>
    {onRetry ? <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} onClick={onRetry}>{t('retry')}</Button> : null}
  </div>
}

export const SKELETON_WIDTHS = ['100%', '92%', '78%', '86%', '64%', '72%']
/** Section-level loading skeleton; polled data keeps its old render, so this is first paint only. */
/** @param {{ rows?: number, variant?: string }} props */
export function Skeleton({ rows = 3, variant = 'section' }) {
  const { t } = usePanel()
  const count = Math.max(1, Math.min(12, Number(rows) || 3))
  return <div className={cx('sa-skeleton', `sa-skeleton-${variant}`)} role="status" aria-busy="true" aria-label={t('loading')}>
    {variant === 'section'
      ? <div className="sa-skeleton-line sa-skeleton-title skeleton skeleton-title" style={{ width: '34%' }} /> : null}
    {Array.from({ length: count }, (_, index) => <div key={index} className="sa-skeleton-line skeleton skeleton-bar"
      style={{ width: SKELETON_WIDTHS[index % SKELETON_WIDTHS.length] }} />)}
  </div>
}

/** Block-level save bar: invisible while clean, explicit while dirty/saving/saved/error (contract §6.6). */
/** @param {{ state?: any, savedAt?: any, error?: any, onSave?: (...args: any[]) => any, onRetry?: () => void, onDiscard?: () => void, dirty?: any }} props */
export function SaveBar({ state, savedAt, error, onSave, onRetry, onDiscard, dirty }) {
  const { t } = usePanel()
  const current = state ?? (dirty ? 'dirty' : 'idle')
  if (current === 'idle') return null
  const retry = onRetry ?? onSave
  const savedTime = hhmmss(savedAt, t.lang) || (savedAt === undefined || savedAt === null ? '' : String(savedAt))
  const message = current === 'saving' ? t('saving')
    : current === 'saved' ? (savedTime ? t('savebarSavedAt', { time: savedTime }) : t('saved'))
      : current === 'error' ? t('savebarFailed', { error: errorText(error) })
        : t('savebarDirty')
  const actions = current === 'dirty'
    ? [onSave ? <Button key="save" variant="primary" size="sm" onClick={onSave}>{t('save')}</Button> : null,
      onDiscard ? <Button key="discard" variant="ghost" size="sm" onClick={onDiscard}>{t('discard')}</Button> : null]
    : current === 'saving'
      ? [<Button key="saving" variant="primary" size="sm" disabled icon={<StatusIcon state="ongoing" size={14} />}>{t('saving')}</Button>]
      : current === 'error'
        ? [retry ? <Button key="retry" variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} onClick={retry}>{t('retry')}</Button> : null,
          onDiscard ? <Button key="discard" variant="ghost" size="sm" onClick={onDiscard}>{t('discard')}</Button> : null]
        : []
  return <div className="sa-savebar" data-state={current}>
    <span className="sa-savebar-text" role="status" aria-live="polite">{message}</span>
    <div className="sa-savebar-actions">{actions}</div>
  </div>
}

/** Monospace raw value (ids, paths, gate codes, JSON): copyable and folded by default. */
/** @param {{ label?: any, text?: any, json?: any, openLabel?: any }} props */
export function RawValue({ label, text, json, openLabel }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const value = json === undefined || json === null ? String(text ?? '') : typeof json === 'string' ? json : JSON.stringify(json, null, 2)
  if (!value) return null
  const firstLine = value.split('\n')[0]
  return <div className="sa-raw">
    <div className="sa-raw-head">
      {label ? <span className="sa-raw-label">{label}</span> : null}
      <code className="sa-mono sa-raw-preview" title={firstLine}>{firstLine}</code>
      <CopyButton value={value} label={t('copy')} />
      <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? t('collapse') : (openLabel ?? t('expand'))}
      </Button>
    </div>
    {open ? <pre className="sa-pre sa-raw-body" translate="no">{value}</pre> : null}
  </div>
}

/** Lightweight disclosure row for secondary content. */
/** @param {{ summary?: any, children?: any }} props */
export function Folded({ summary, children }) {
  return <details className="sa-folded">
    <summary className="sa-folded-summary"><Icon name="chevron-right" size={14} /><span>{summary}</span></summary>
    <div className="sa-folded-body">{children}</div>
  </details>
}

/** Page-head ? button: renders the glossary + status legend dialog. */
export function GlossaryButton() {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  return <>
    <IconButton icon={<Icon name="question" size={16} />} label={t('glossary')} title={t('glossary')}
      variant="outline" onClick={() => setOpen(true)} />
    <GlossaryModal open={open} onClose={() => setOpen(false)} />
  </>
}

/** Glossary + state legend, all content from i18n.js (GLOSSARY / GLOSSARY_VALUES / term.* / meaning.* / legend.*). */
export function GlossaryModal({ open, onClose }) {
  const { t } = usePanel()
  return <Modal open={open} onClose={onClose} title={t('glossary')} closeLabel={t('close')} description={t('glossaryIntro')}
    className="sa-glossary-modal">
    <section className="sa-glossary-section">
      <h3 className="sa-glossary-heading">{t('legendTitle')}</h3>
      <ul className="sa-legend">
        {STATUS_STATES.map(state => <li key={state}><StatusText state={state}>{t(`legend.${state}`)}</StatusText></li>)}
      </ul>
    </section>
    <section className="sa-glossary-section">
      <table className="sa-glossary">
        <thead>
          <tr>
            <th>{t('glossaryChinese')}</th>
            <th>{t('glossaryEnglish')}</th>
            <th>{t('glossaryMeaning')}</th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(GLOSSARY).flatMap(([group, keys]) => [
            <tr key={`group-${group}`} className="sa-glossary-group"><th colSpan={3}>{t(`glossaryGroup.${group}`)}</th></tr>,
            ...keys.map(term => <tr key={term}>
              <td>{translate('zh', `term.${term}`)}</td>
              <td>{translate('en', `term.${term}`)}</td>
              <td>{t(`meaning.${term}`)}</td>
            </tr>),
          ])}
        </tbody>
      </table>
    </section>
    <section className="sa-glossary-section">
      <h3 className="sa-glossary-heading">{t('glossaryValues')}</h3>
      {Object.entries(GLOSSARY_VALUES).map(([group, keys]) => <div key={group} className="sa-glossary-values">
        <span className="sa-glossary-values-label">{t(`term.${group}`)}</span>
        <span className="sa-glossary-values-list">
          {keys.map(key => <Tag key={key} tone="quiet" title={translate('en', key)}>{translate(t.lang, key)}</Tag>)}
        </span>
      </div>)}
    </section>
  </Modal>
}
