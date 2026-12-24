/* Panel stylesheet rendered into the panel subtree. Geometry uses the shared size, spacing and radius scales below. */

import { translate, when } from "./i18n.js"
import { Panel, caller } from "./api.js"
import { React, h } from "./react.js"
export const PANEL_CSS = `

/* A class that sets display outranks the UA [hidden] rule (equal specificity, later wins), so a hidden overflow
   .sa-list or .sa-timeline still rendered and its 显示更多 / 更早 toggle looked dead. One rule, every hidden subtree. */
[hidden] { display: none !important; }

/* Scale tokens. Defined on the page (and on the two surfaces that can render outside it: the crash fallback and the
   toast), so every component below resolves them through inheritance. --sa-line is the single border-color alias. */
.sa-surface, .sa-page, .sa-main, .sa-toast {
  --sa-fs-caption: 11px;
  --sa-fs-meta: 12px;
  --sa-fs-sm: var(--sa-fs-meta);
  --sa-fs-body: 13px;
  --sa-fs-title: 15px;
  --sa-fs-page: 20px;
  --sa-sp-4: 4px;
  --sa-sp-8: 8px;
  --sa-sp-12: 12px;
  --sa-sp-16: 16px;
  --sa-sp-24: 24px;
  --sa-sp-32: 32px;
  --sa-sp-40: 40px;
  --sa-size-16: 16px;
  --sa-size-24: 24px;
  --sa-size-32: 32px;
  --sa-size-40: 40px;
  --sa-r-sm: 4px;
  --sa-r-md: 8px;
  --sa-r-lg: 12px;
  --sa-r-xl: 24px;
  --sa-r-pill: 999px;
  --sa-line: var(--dsw-alias-border-l2);
  --sa-hover: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2));
  --sa-fill-subtle: var(--dsw-alias-bg-layer-2);
  --sa-fill-selected: var(--dsw-alias-bg-layer-3);
  --sa-line-strong: var(--dsw-alias-border-l1, var(--sa-line));
  --sa-surface: var(--dsw-alias-bg-base);
  --sa-font-mono: var(--ds-font-family-code, Menlo, monospace);
  --sa-ink: var(--dsw-alias-label-primary);
  --sa-ink-2: var(--dsw-alias-label-secondary);
  --sa-ink-3: var(--sa-label-tertiary);
  /* Single sticky offset: the topbar height every sticky/scroll-margin rule derives from (audit M1/M9). */
  --sa-sticky-top: 64px;
  /* Raised surface (menus, modals). --dsw-alias-bg-overlay is a tint, not an elevation: in the dark theme it resolves
     to bluish-700, where secondary text lands at 3.85:1. layer-3 is the real elevated fill in both themes. */
  --sa-surface-raised: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-overlay));
  --sa-focus: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));
  /* Text-only tokens raised to WCAG AA on the panel's light surfaces: the theme's tertiary label is 3.71:1 and its
     link colour 4.23:1 on white, so meta text and links mix in a little of the primary label. Shape/fill uses of the
     raw tokens (idle dots, load-bar segments) are left alone. */
  --sa-label-tertiary: color-mix(in srgb, var(--dsw-alias-label-tertiary) 76%, var(--dsw-alias-label-primary));
  --sa-link-text: color-mix(in srgb, var(--dsw-alias-link, var(--dsw-alias-brand-primary)) 82%, var(--dsw-alias-label-primary));
  /* State text is mixed with the primary label so it reaches AA on tinted/white surfaces in the light theme. */
  --sa-danger-text: color-mix(in srgb, var(--dsw-alias-state-error-primary) 72%, var(--dsw-alias-label-primary));
  --sa-warn-text: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 55%, var(--dsw-alias-label-primary));
  --sa-success-text: color-mix(in srgb, var(--dsw-alias-state-success-primary) 55%, var(--dsw-alias-label-primary));
  --sa-info-text: color-mix(in srgb, var(--dsw-alias-state-info-primary) 70%, var(--dsw-alias-label-primary));
  /* Independent state semantics (status vs brand): running is info, success is done, error is failed, waiting is warn. */
  --sa-status-running: var(--dsw-alias-state-info-primary);
  --sa-status-success: var(--dsw-alias-state-success-primary);
  --sa-status-error: var(--dsw-alias-state-error-primary);
  --sa-status-waiting: var(--dsw-alias-state-warn-primary);
  --sa-status-running-text: var(--sa-info-text);
  --sa-status-success-text: var(--sa-success-text);
  --sa-status-error-text: var(--sa-danger-text);
  --sa-status-waiting-text: var(--sa-warn-text);
}

/* The standalone prototype keeps its own variables; inside the panel both vocabularies resolve to one scale. */
.sa-page .sa-proto.sa-proto {
  --sp-4: var(--sa-sp-4); --sp-8: var(--sa-sp-8); --sp-12: var(--sa-sp-12);
  --sp-16: var(--sa-sp-16); --sp-24: var(--sa-sp-24); --sp-32: var(--sa-sp-32); --sp-40: var(--sa-sp-40);
  --size-xs: var(--sa-size-16); --size-sm: var(--sa-size-24);
  --size-md: var(--sa-size-32); --size-lg: var(--sa-size-40);
  --r-sm: var(--sa-r-sm); --r-md: var(--sa-r-md); --r-lg: var(--sa-r-lg);
  --r-xl: var(--sa-r-xl); --r-pill: var(--sa-r-pill);
}

/* ---------- page frame ---------- */
.sa-surface { height: 100%; min-height: 0; font-family: inherit; color: var(--dsw-alias-label-primary); }
.sa-page { box-sizing: border-box; height: 100%; overflow: hidden;
  container-type: inline-size; background: var(--dsw-alias-bg-base, transparent); color: var(--dsw-alias-label-primary);
  font-family: inherit; font-size: var(--sa-fs-body); line-height: 1.5; }
.sa-page > .sa-column { box-sizing: border-box; width: 100%; max-width: 1180px; margin: 0 auto; height: 100%;
  min-height: 0; padding: 0 var(--sa-sp-32); display: flex; flex-direction: column; gap: 0; }
/* Permanent chrome: title/status row + six tabs. It never scrolls; only the scroll body below it does. */
.sa-topbar { position: relative; z-index: 4; flex: 0 0 auto; display: flex; flex-direction: column;
  gap: var(--sa-sp-8); padding-top: var(--sa-sp-16); background: var(--dsw-alias-bg-base, transparent); }
.sa-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; scrollbar-gutter: stable; scroll-padding: var(--sa-sticky-top) 0 var(--sa-sp-24); overscroll-behavior: contain;
  touch-action: pan-y; padding: 0 0 var(--sa-sp-32); }
.sa-scroll:focus-visible { outline: var(--sa-focus); outline-offset: -2px; }
/* Goal workspace owns its own scroll panes (rail + detail); the shared page scroller must not add a second scrollbar. */
.sa-scroll.sa-scroll-workspace { display: flex; flex-direction: column; overflow: hidden; padding-bottom: 0; scrollbar-gutter: auto; }
.sa-scroll.sa-scroll-workspace > .sa-main { flex: 1 1 0; min-height: 0; overflow: hidden; }
.sa-main { display: flex; flex-direction: column; gap: var(--sa-sp-24); min-width: 0; min-height: 320px;
  padding-top: var(--sa-sp-16); }
.sa-section { display: flex; flex-direction: column; gap: var(--sa-sp-8); min-width: 0; }
.sa-section { scroll-margin-top: calc(var(--sa-sticky-top) + var(--sa-sp-16)); }
.sa-detail-nav { position: sticky; top: 0; z-index: 3; display: flex; align-items: center; flex-wrap: wrap;
  gap: var(--sa-sp-4) var(--sa-sp-4); padding: var(--sa-sp-4) 0; background: var(--dsw-alias-bg-base, transparent);
  border-bottom: 0.5px solid var(--sa-line); }
.sa-detail-jump { border: 0; background: transparent; color: var(--sa-link-text); font: inherit;
  font-size: var(--sa-fs-meta); line-height: 1.4; padding: var(--sa-sp-4) var(--sa-sp-8); border-radius: var(--sa-r-pill);
  cursor: pointer; }
.sa-detail-jump:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-detail-jump[data-active='true'] { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2);
  font-weight: 600; }
.sa-detail-context { display: flex; align-items: center; gap: var(--sa-sp-8); min-width: 0; max-width: 44%; }
.sa-detail-context-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: var(--sa-fs-body); line-height: 1.4; font-weight: 600; color: var(--dsw-alias-label-primary); }
.sa-detail-jumps { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-4); }
.sa-detail-context-action { display: flex; align-items: center; gap: var(--sa-sp-8); margin-left: auto; flex: none; }
.sa-detail-jump:focus-visible { outline: var(--sa-focus); outline-offset: -2px; }
/* Browser-default placeholders (#757575) sit at 3.4:1 on the dark surface; the panel's own secondary label keeps
   them legible in both themes (ui audit B round two). */
.sa-page ::placeholder, .sa-modal ::placeholder { color: var(--dsw-alias-label-secondary); opacity: 1; }
/* A collapsible Section turns its heading into the disclosure control: the whole title row is the hit area, so the
   count and hint stay inside it, and the chevron only rotates (no layout shift). */
.sa-section-toggle { display: flex; align-items: center; gap: var(--sa-sp-8); width: 100%; margin: 0; padding: 0;
  border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; border-radius: var(--sa-r-sm); }
.sa-section-toggle:hover .sa-section-name { color: var(--dsw-alias-label-primary); }
.sa-section-toggle:focus-visible { outline: var(--sa-focus); outline-offset: 2px; }
.sa-section-chevron { flex: none; width: 8px; height: 8px; margin-left: auto; border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor; transform: rotate(45deg); transition: transform 120ms ease; opacity: 0.6; }
.sa-section-toggle[aria-expanded='false'] .sa-section-chevron { transform: rotate(-45deg); }
@media (prefers-reduced-motion: reduce) { .sa-section-chevron { transition: none; } }

.sa-hint { margin: 0; font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.sa-error { margin: 0; font-size: var(--sa-fs-body); line-height: 1.5; color: var(--sa-danger-text); overflow-wrap: anywhere; white-space: pre-wrap; }
.sa-banner { margin: 0; padding: var(--sa-sp-8) var(--sa-sp-12); border-radius: var(--sa-r-md); font-size: var(--sa-fs-body);
  line-height: 1.5; overflow-wrap: anywhere; background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent); }
.sa-banner.sa-danger { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
.sa-actions { display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; }
.sa-filters { display: flex; align-items: center; gap: var(--sa-sp-8) var(--sa-sp-12); flex-wrap: wrap; }
/* A caption per segmented group: "全部 / 全部 / 全部" on one line told nobody which axis it filtered. The caption is
   visual only (the radiogroup keeps its own aria-label) and disappears once the row is too narrow to host it. */
.sa-filter-group { display: inline-flex; align-items: center; gap: var(--sa-sp-8); min-width: 0; }
.sa-filter-group-label { font-size: var(--sa-fs-caption); line-height: 1; color: var(--sa-label-tertiary);
  white-space: nowrap; }
@container (max-width: 900px) { .sa-filter-group-label { display: none; } }
/* Secondary filters (repo/reason/date range) participate in the filter row on wide pages and fold into a disclosure
   on a phone, where they used to occupy half the screen before the first row (ui review A-02). */
.sa-filter-extra { display: contents; }
/* The disclosure button is a .sa-textlink for its look; that class sets display: inline-flex, which beat a plain
   .sa-filter-toggle rule and left the button visible at every width — a switch that flipped aria-expanded while the
   inputs it claims to hide were always on screen (ui review P1, round two). Same specificity as .sa-textlink, later. */
.sa-filter-toggle.sa-textlink { display: none; }
/* Collapsed at every width: the trigger page lives in a 320 px column where five stacked inputs push the list below
   the fold even on a desktop (ui review P1-3). */
.sa-filter-extra--collapsed { display: none; }
.sa-filter-extra--collapsed[data-open='true'] { display: flex; flex-wrap: wrap; gap: var(--sa-sp-8); width: 100%; }
.sa-filter-toggle-always { align-self: flex-start; }
.sa-date-range { display: flex; align-items: center; gap: var(--sa-sp-8); min-width: 0; }
.sa-date-range > .sa-hint { white-space: nowrap; }
.sa-pagination { display: flex; align-items: center; justify-content: flex-end; gap: var(--sa-sp-8); margin-top: var(--sa-sp-8); }
.sa-repo-diff { display: flex; flex-direction: column; gap: var(--sa-sp-4); padding: var(--sa-sp-8) var(--sa-sp-12); border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); background: var(--dsw-alias-bg-layer-2); }
.sa-risk { display: flex; flex-direction: column; gap: var(--sa-sp-8); padding: var(--sa-sp-12);
  border-radius: var(--sa-r-md); border: 0.5px solid var(--sa-line);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent); }
.sa-risk .sa-field-head { margin: 0; }
.sa-risk-list { margin: 0; padding-left: var(--sa-sp-16); display: flex; flex-direction: column; gap: var(--sa-sp-4);
  font-size: var(--sa-fs-body); line-height: 1.5; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.sa-impact { display: flex; flex-direction: column; gap: var(--sa-sp-8); padding: var(--sa-sp-12);
  border-radius: var(--sa-r-md); border: 0.5px solid var(--sa-line); background: var(--sa-fill-subtle); }
.sa-impact .sa-field-head { margin: 0; }
.sa-impact-list { margin: 0; padding-left: var(--sa-sp-16); display: flex; flex-direction: column; gap: var(--sa-sp-4);
  font-size: var(--sa-fs-meta); line-height: 1.5; color: var(--sa-ink-2); overflow-wrap: anywhere; }
.sa-diff-row { display: flex; align-items: baseline; gap: var(--sa-sp-8); flex-wrap: wrap; }
.sa-diff-label { min-width: 96px; color: var(--dsw-alias-label-secondary); }
.sa-diff-old { color: var(--sa-label-tertiary); text-decoration: line-through; overflow-wrap: anywhere; }
.sa-diff-new { color: var(--sa-success-text); overflow-wrap: anywhere; }
/* The queue's control row: stage filter chips lead, view chrome closes it behind a hairline divider. */
.sa-list-bar { display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between;
  gap: var(--sa-sp-8) var(--sa-sp-16); min-width: 0; }
.sa-list-stage { min-width: 0; flex: 1 1 auto; }
.sa-viewbar { display: flex; align-items: center; gap: var(--sa-sp-8); flex: none; }
.sa-list-actions { display: flex; align-items: center; gap: var(--sa-sp-8); flex: none; margin-left: auto; }
.sa-control-divider { width: 0.5px; height: var(--sa-sp-16); background: var(--sa-line); flex: none; }
.sa-switch-field { display: flex; align-items: center; gap: var(--sa-sp-8); min-width: 0; }
.sa-switch-label { font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--dsw-alias-label-secondary); white-space: nowrap; }

/* ---------- page head / global status ---------- */
.sa-head { position: relative; z-index: 3; display: flex; align-items: flex-start; justify-content: space-between;
  gap: var(--sa-sp-8) var(--sa-sp-16); flex-wrap: wrap; }
.sa-head-title { min-width: 0; display: flex; align-items: baseline; gap: var(--sa-sp-12); flex-wrap: wrap; }
.sa-title { margin: 0; font-size: var(--sa-fs-page); line-height: 1.4; font-weight: 600; color: var(--dsw-alias-label-primary); }
.sa-head-actions, .sa-header-actions, .sa-head-count { font-size: var(--sa-fs-sm); color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.sa-head-tools { display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; }
.sa-mobile-tools { display: none; }
.sa-global-status { display: inline-flex; align-items: center; gap: var(--sa-sp-4); font-size: var(--sa-fs-meta);
  line-height: 1.4; color: var(--sa-label-tertiary); font-variant-numeric: tabular-nums; }
.sa-global-status .sa-status-icon { flex: none; }
.sa-status-pending { color: var(--sa-warn-text); font-weight: 600; }
.sa-status-link { background: none; border: 0; padding: 0; font: inherit; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
.sa-status-link:disabled { cursor: default; opacity: 0.4; }
.sa-status-error { color: var(--sa-danger-text); font-weight: 600; }

/* ---------- primary tabs (underline) ---------- */
.sa-tabs { display: flex; width: 100%; gap: var(--sa-sp-24); overflow-x: auto; padding: 0; border-bottom: 0.5px solid var(--sa-line); }
.sa-tab { flex: none; box-sizing: border-box; height: var(--sa-size-40); padding: 0 var(--sa-sp-8); border: 0;
  border-bottom: 2px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: var(--sa-fs-body); line-height: 1.5; font-weight: 500; white-space: nowrap; cursor: pointer; }
.sa-tab:hover { color: var(--dsw-alias-label-primary); }
.sa-tab[aria-selected='true'] { color: var(--dsw-alias-label-primary); border-bottom-color: var(--dsw-alias-brand-primary); }
.sa-tab:focus-visible { outline: var(--sa-focus); outline-offset: 2px; border-radius: var(--sa-r-sm); }

/* ---------- section header ---------- */
.sa-section-title { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: var(--sa-sp-8);
  font-size: var(--sa-fs-title); line-height: 1.35; font-weight: 600; color: var(--dsw-alias-label-primary); }
.sa-section-name { min-width: 0; }
.sa-section-icon { display: inline-flex; align-items: center; justify-content: center; flex: none;
  align-self: flex-start; margin-block-start: max(0px, calc((1lh - var(--sa-size-16)) / 2));
  width: var(--sa-size-16); height: var(--sa-size-16); color: var(--sa-label-tertiary); }
.sa-section-action { margin-left: auto; display: inline-flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; }
.sa-count { font-size: var(--sa-fs-meta); line-height: 1.4; font-weight: 400; color: var(--sa-label-tertiary);
  font-variant-numeric: tabular-nums; }
/* A non-zero count is an answer, a zero is noise: only >0 gets the body size/weight (critique #8/#24). */
.sa-count:not([data-empty='true']) { font-size: var(--sa-fs-body); font-weight: 500; color: var(--dsw-alias-label-secondary); }
.sa-badge { display: inline-flex; align-items: center; padding: 0 var(--sa-sp-8); border: 0.5px solid var(--sa-line);
  border-radius: var(--sa-r-pill); font-size: var(--sa-fs-caption); min-height: var(--sa-size-16); line-height: 1.4; color: var(--sa-label-tertiary); }

/* ---------- buttons / icon buttons ---------- */
.sa-btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--sa-sp-4); border: none;
  border-radius: var(--sa-r-sm); background: transparent; padding: 0 var(--sa-sp-12); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: var(--sa-fs-body); line-height: 1; font-weight: 500; white-space: nowrap; cursor: pointer; }
.sa-btn:disabled { cursor: not-allowed; opacity: 0.4; }
.sa-btn:focus-visible { outline: var(--sa-focus); outline-offset: 2px; }
.sa-btn-md { height: var(--sa-size-32); }
.sa-btn-sm { height: var(--sa-size-32); padding: 0 var(--sa-sp-8); font-size: var(--sa-fs-meta); }
.sa-btn-primary { background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary));
  color: var(--dsw-alias-label-primary-foreground); }
.sa-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary)); }
.sa-btn-outline { border: 0.5px solid var(--sa-line); }
.sa-btn-ghost:hover:not(:disabled), .sa-btn-outline:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-btn-danger { background: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-label-primary-foreground); }
.sa-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 85%, var(--dsw-alias-label-primary)); }
.sa-btn-icon { display: inline-flex; align-items: center; justify-content: center; width: var(--sa-size-16); height: var(--sa-size-16); }
.sa-icon-btn { display: inline-flex; align-items: center; justify-content: center; flex: none; width: var(--sa-size-32); height: var(--sa-size-32);
  padding: 0; border: none; border-radius: var(--sa-r-md); background: transparent; color: var(--dsw-alias-label-secondary);
  cursor: pointer; }
.sa-icon-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-label-primary); }
.sa-icon-btn:focus-visible { outline: var(--sa-focus); outline-offset: 1px; }
.sa-icon-btn:disabled { cursor: not-allowed; opacity: 0.4; }
.sa-icon-btn[data-variant='outline'] { border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md);
  background: transparent; }
.sa-icon-btn[data-variant='outline']:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-copy-btn { color: var(--dsw-alias-label-secondary); }
/* A run ID that opens the executor's Session reads as a link, not as a second copy button (the row shows one or the
   other): the icon names the destination and the underline appears on hover, where the affordance is being tested. */
.sa-runid-open { color: var(--sa-link-text); }
.sa-runid-open:hover:not(:disabled) { text-decoration: underline; }
.sa-menu { position: relative; display: inline-flex; flex: none; }
.sa-menu-pop { --sa-r-outer: var(--sa-r-md); --sa-inset: var(--sa-sp-4);
  --sa-r-inset: max(0px, calc(var(--sa-r-outer) - var(--sa-inset)));
  position: absolute; top: calc(100% + var(--sa-sp-4)); z-index: 40; min-width: 184px; max-width: 320px;
  padding: var(--sa-sp-4); display: flex; flex-direction: column; gap: var(--sa-sp-4);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); background: var(--sa-surface-raised);
  box-shadow: var(--dsw-elevation-prominent); }
.sa-menu-pop[data-align='end'] { right: 0; }
/* An open row menu must escape the row's stacking context: later rows paint their action buttons above it otherwise. */
.sa-row:has(.sa-menu-pop) { z-index: 60; }
.sa-row-buttons:has(.sa-menu-pop) { z-index: 60; }
.sa-menu-pop[data-align='start'] { left: 0; }
.sa-menu-item { display: flex; align-items: center; gap: var(--sa-sp-8); width: 100%; min-height: var(--sa-size-32);
  padding: var(--sa-sp-4) var(--sa-sp-8); border: 0; border-radius: var(--sa-r-inset); background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: var(--sa-fs-body); line-height: 1.4; text-align: left;
  white-space: nowrap; cursor: pointer; }
.sa-menu-item:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
/* The palette is a combobox: the arrow keys move a real selection, so the selected row must look selected, not only
   respond to the pointer (ui audit B round two). */
.sa-search-groups [role='option'][aria-selected='true'] { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-menu-item:focus-visible { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); outline: var(--sa-focus); outline-offset: -2px; }
.sa-menu-item:disabled { color: var(--sa-label-tertiary); cursor: not-allowed; }
.sa-menu-trigger[aria-expanded='true'] { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-label-primary); }
.sa-menu-item-icon { display: inline-flex; align-items: center; justify-content: center; flex: none; width: var(--sa-size-16); height: var(--sa-size-16); color: var(--dsw-alias-menu-icon, var(--dsw-alias-label-secondary)); }

/* ---------- tags / pills / segmented ---------- */
.sa-tag { display: inline-flex; align-items: center; flex: none; border-radius: var(--sa-r-pill); padding: 0 var(--sa-sp-8);
  font-size: var(--sa-fs-caption); min-height: var(--sa-size-16); line-height: 1.4; font-weight: 500; white-space: nowrap; }
.sa-tag[data-tone='outline'] { border: 0.5px solid var(--sa-line); color: var(--sa-label-tertiary); }
.sa-tag[data-tone='neutral'] { background: var(--dsw-alias-bg-layer-2, transparent); color: var(--dsw-alias-label-secondary); }
.sa-tag[data-tone='quiet'] { color: var(--sa-label-tertiary); }
.sa-tag[data-tone='success'] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent); color: var(--sa-success-text); }
.sa-tag[data-tone='info'] { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); color: var(--sa-info-text); }
.sa-tag[data-tone='warning'] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent); color: var(--sa-warn-text); }
.sa-tag[data-tone='danger'] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent); color: var(--sa-danger-text); }
.sa-segmented { --sa-r-outer: var(--sa-r-pill); --sa-inset: var(--sa-sp-4);
  --sa-r-inset: max(0px, calc(var(--sa-r-outer) - var(--sa-inset)));
  width: 100%; max-width: 480px; box-sizing: border-box; display: inline-grid;
  box-shadow: inset 0 0 0 1px var(--sa-line);
  grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: var(--sa-sp-4); padding: var(--sa-sp-4);
  border-radius: var(--sa-r-pill); background: var(--dsw-alias-bg-layer-2, transparent); }
.sa-segment { height: var(--sa-size-32); padding: 0 var(--sa-sp-12); border: 0; border-radius: var(--sa-r-inset); background: transparent;
  color: var(--dsw-alias-label-secondary); font: inherit; font-size: var(--sa-fs-body); line-height: 1.5; font-weight: 500;
  white-space: nowrap; cursor: pointer; }
.sa-segment:hover:not(:disabled), .sa-segment[aria-checked='true'] { color: var(--dsw-alias-label-primary); }
.sa-segment[aria-checked='true'] { background: var(--dsw-alias-bg-base, var(--dsw-alias-bg-layer-1)); box-shadow: var(--dsw-elevation-soft, 0 1px 2px transparent); }
.sa-segment:focus-visible { outline: var(--sa-focus); outline-offset: -2px; }
.sa-segment:disabled { cursor: default; opacity: 0.4; }

/* Variant: stage filter chips. Each stage is one pill and the active one is the only tinted surface, so the row reads
   as "which slice of the queue" rather than as a second tab bar (the page tabs already own that shape). */
.sa-segmented-chips { display: flex; flex-wrap: wrap; gap: var(--sa-sp-4); width: auto; max-width: none;
  padding: 0; background: none; box-shadow: none; }
.sa-segmented-chips .sa-segment { display: inline-flex; align-items: center; gap: var(--sa-sp-4); height: var(--sa-size-32);
  padding: 0 var(--sa-sp-8); border-radius: var(--sa-r-sm); color: var(--sa-label-tertiary);
  font-size: var(--sa-fs-meta); line-height: 1.4; }
.sa-segmented-chips .sa-segment:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-label-primary); }
.sa-segmented-chips .sa-segment[aria-checked='true'] { font-weight: 600;
  background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-label-primary); }
/* The count is real text: it must clear AA. Opacity 0.66/0.42 measured 2.75:1 / 1.82:1 on white, so the full
   tertiary colour (5.5:1) carries both states and the active chip inherits the selected label colour. */
.sa-chip-count { font-size: var(--sa-fs-caption); font-weight: 400; line-height: 1.4; opacity: 1;
  color: var(--sa-label-tertiary); font-variant-numeric: tabular-nums; }
.sa-segmented-chips .sa-segment[aria-checked='true'] .sa-chip-count { color: inherit; opacity: 1; }

/* View pickers: the two view settings are labelled outline buttons that open a two-option menu, so the row states
   what each choice is ("分组 按阶段") instead of looking like a second filter row. */
.sa-menu-picker { height: var(--sa-size-32); padding: 0 var(--sa-sp-8); color: var(--dsw-alias-label-primary); font-weight: 400; }
.sa-menu-picker-text { display: inline-flex; align-items: baseline; gap: var(--sa-sp-4); min-width: 0; white-space: nowrap; }
.sa-menu-picker-label { color: var(--sa-label-tertiary); }
.sa-menu-picker > svg { color: var(--sa-label-tertiary); flex: none; }
.sa-menu-picker:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-menu-picker[aria-expanded='true'] { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-menu-item-label { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: var(--sa-sp-4); }
.sa-menu-item-note { font-size: var(--sa-fs-caption); line-height: 1.4; color: var(--sa-label-tertiary); }
.sa-menu-item-check { display: inline-flex; flex: none; margin-left: var(--sa-sp-8); color: var(--dsw-alias-label-primary); }
/* The model picker is a menu that holds a listbox: search on top, grouped rows, the current model at the bottom (the
   shape the host's own model menu uses). It needs more width than a plain action menu, and it must scroll. */
.sa-model-picker { position: relative; display: flex; min-width: 0; }
.sa-model-picker > .sa-menu-picker { width: 100%; justify-content: space-between; }
.sa-model-pop { min-width: 260px; max-width: 380px; gap: var(--sa-sp-8); }
.sa-model-groups { display: flex; flex-direction: column; gap: var(--sa-sp-8); max-height: 320px; overflow: auto; }
.sa-model-group { margin: 0; padding: var(--sa-sp-4) var(--sa-sp-8) var(--sa-sp-4); color: var(--sa-label-tertiary);
  font-size: var(--sa-fs-caption); font-weight: 500; text-transform: none; }
.sa-model-item { white-space: normal; }
.sa-model-foot { padding: var(--sa-sp-4) var(--sa-sp-8); border-top: 0.5px solid var(--sa-line);
  color: var(--sa-label-tertiary); font-size: var(--sa-fs-caption); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-model-none { padding: var(--sa-sp-8); }

/* Compact thread list: the row is a navigation affordance; without a visible disclosure the first grey row looks
   selected while its detail is off-screen. */
.sa-row-chevron { margin-left: auto; align-self: center; flex: none; display: inline-flex;
  color: var(--sa-label-tertiary); }

/* ---------- shape-coded status ---------- */
.sa-status-icon { flex: none; display: inline-block; vertical-align: -2px; }
.sa-status-icon[data-state='done'] { color: var(--sa-status-success-text); }
.sa-status-icon[data-state='ongoing'] { color: var(--sa-status-running-text); }
.sa-status-icon[data-state='warning'] { color: var(--sa-status-waiting-text); }
.sa-status-icon[data-state='error'] { color: var(--sa-status-error-text); }
.sa-status-icon[data-state='idle'] { color: var(--dsw-alias-state-idle-primary, var(--dsw-alias-label-tertiary)); }
.sa-status-icon[data-state='queued'] { color: var(--sa-label-tertiary); }
.sa-status-text { display: inline-flex; align-items: center; gap: var(--sa-sp-4); font-size: var(--sa-fs-meta);
  line-height: 1.4; color: var(--dsw-alias-label-secondary); min-width: 0; }
.sa-status-label { min-width: 0; overflow-wrap: anywhere; }
.sa-spin { animation: sa-spin 1s linear infinite; transform-origin: 50% 50%; }

/* ---------- list rows (tickets, threads, decisions) ---------- */
.sa-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0; }
.sa-row { position: relative; min-width: 0; border-radius: var(--sa-r-md); padding: var(--sa-sp-8) 0 var(--sa-sp-8);
  display: flex; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-12); align-items: flex-start; }
.sa-row + .sa-row { border-top: 0.5px solid var(--sa-line); border-top-left-radius: 0; border-top-right-radius: 0; }
.sa-row.sa-link:hover, .sa-row-openable:hover, .sa-row[role='button']:hover {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-row-openable, .sa-row[role='button'] { cursor: pointer; }
/* Search results are real <button> rows; strip the platform button chrome so they read like every other .sa-row. */
button.sa-row { width: 100%; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; }
.sa-row[role='button']:focus-visible { outline: var(--sa-focus); outline-offset: -2px; }
/* AC-07: a signal opened from the Eval log is outlined in the list, so the located record is findable at a glance. */
.sa-row-focus { outline: var(--sa-focus); outline-offset: -2px;
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
/* A selected thread row paints a background; give its content an inset so the tint does not run under the text. */
.sa-list .sa-row[role='button'] { padding-left: var(--sa-sp-8); padding-right: var(--sa-sp-8); }
/* The whole-row affordance is mouse-only; keyboard opens through this title button, which is a sibling of the row's
   action buttons (no interactive element nested inside another). */
.sa-row-open { flex: 1 1 auto; min-width: 0; min-height: 24px; display: flex; align-items: stretch; padding: 0;
  border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.sa-row-open > .sa-row-main { flex: 1 1 auto; }
.sa-row-open > span { display: block; }
.sa-row-open:focus-visible { outline: var(--sa-focus); outline-offset: -2px; border-radius: var(--sa-r-sm); }
.sa-row-main { flex: 1 1 220px; min-width: 0; display: flex; flex-direction: column; gap: var(--sa-sp-4); }
/* A run row packs a status, a trigger, route/repair/stop tags, a stamp and the run link into one line; on a phone the
   label shrank to one character per line ("交 付 时 …"). The row title wraps instead of squeezing. */
#sa-ticket-runs .sa-row-title { flex-wrap: wrap; row-gap: var(--sa-sp-4); }
#sa-ticket-runs .sa-row-title > span:first-of-type { white-space: nowrap; }
.sa-row-title { display: flex; align-items: center; gap: var(--sa-sp-8); min-width: 0; font-size: var(--sa-fs-title);
  line-height: 1.35; font-weight: 500; }
.sa-row-title > span, .sa-row-title > a { min-width: 0; }
.sa-row-meta { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8);
  font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums; }
.sa-row-quote { font-size: var(--sa-fs-body); line-height: 1.5; color: var(--dsw-alias-label-secondary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-row-actions { position: relative; z-index: 1; display: flex; align-items: center; gap: var(--sa-sp-4); flex: none;
  margin-left: auto; font-size: var(--sa-fs-meta); line-height: 1.4; }
.sa-row-buttons { position: relative; z-index: 1; display: inline-flex; align-items: center; gap: var(--sa-sp-8); flex: none; flex-wrap: nowrap; }
/* ---------- execution ledger (round 4): status | ticket | evidence | actions ---------- */
.sa-row-evidence { display: none; min-width: 0; align-items: center; justify-content: flex-start;
  font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sa-row-evidence .sa-inline-link { font-size: var(--sa-fs-meta); }
.sa-exec-queue .sa-row { display: grid; grid-template-columns: 16px minmax(0, 1fr) 300px max-content;
  column-gap: var(--sa-sp-12); align-items: center; }
.sa-exec-queue .sa-row .sa-row-open { grid-column: 2; min-width: 0; }
.sa-exec-queue .sa-row-evidence { grid-column: 3; display: flex; }
.sa-exec-queue .sa-row-actions { grid-column: 4; margin-left: 0; }
.sa-queue-head { display: grid; grid-template-columns: 16px minmax(0, 1fr) 300px max-content;
  column-gap: var(--sa-sp-12); align-items: center; padding: 0 0 var(--sa-sp-4);
  font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--sa-label-tertiary); }
.sa-queue-head > :nth-child(2) { grid-column: 2; }
.sa-queue-head > :nth-child(3) { grid-column: 3; }
.sa-queue-head > :nth-child(4) { grid-column: 4; text-align: right; }
/* The evidence rail is the first thing to go when the container is too narrow for four tracks; the cause remains a
   meta chip through the row's other content and the whole row still reads as one line. */
@container (max-width: 860px) {
  .sa-exec-queue .sa-row { display: flex; flex-wrap: wrap; align-items: flex-start; }
  .sa-exec-queue .sa-row-actions { order: 2; margin-left: auto; }
  /* Keep the cause/MR visible: it becomes a full-width third line instead of being deleted with the column. */
  .sa-exec-queue .sa-row-evidence { display: flex; order: 3; flex: 1 1 100%; padding-left: calc(16px + var(--sa-sp-12));
    white-space: normal; overflow: visible; text-overflow: clip; color: var(--dsw-alias-label-secondary); }
  /* Without its column heading the line needs its own name, or the MR link under a row looks like the next row's. */
  .sa-exec-queue .sa-row-evidence[data-label]::before { content: attr(data-label) " · "; color: var(--sa-label-tertiary); }
  .sa-queue-head { display: none; }
}
/* .sa-open is the same real button, nothing more: the main column it holds keeps its own type scale, and the button
   itself is the hit area (DESIGN.md §Rows: no stretched ::after). */
.sa-open { max-width: 100%; min-width: 0; padding: 0; border: 0; background: transparent; color: inherit; font: inherit;
  text-align: left; cursor: pointer; }
.sa-ticket { display: flex; gap: var(--sa-sp-12); align-items: flex-start; }
.sa-ticket-body { flex: 1 1 220px; min-width: 0; }
.sa-ticket > .sa-ticket-body { display: flex; flex-direction: column; gap: var(--sa-sp-4); }
.sa-ticket .sa-row, .sa-row-openable, .sa-row[role='button'] { min-height: 44px; }
/* The signal preview is a real disclosure trigger (role=button on a span): it must read as operable and keep the
   24px touch floor even though it sits on a title line, which had no styles at all before. */
.sa-signal-toggle, .sa-signal-text { display: inline-flex; align-items: center; min-height: 24px; min-width: 0;
  border-radius: var(--sa-r-sm); }
/* Native button needs the text-button reset; the span carried no default chrome. */
button.sa-signal-toggle, button.sa-signal-text { border: 0; background: none; padding: 0; margin: 0; font: inherit;
  color: inherit; text-align: left; }
.sa-signal-toggle { cursor: pointer; }
.sa-signal-text { white-space: normal; overflow-wrap: anywhere; }
.sa-signal-toggle:hover, .sa-signal-text:hover { text-decoration: underline; }
.sa-signal-toggle:focus-visible, .sa-signal-text:focus-visible { outline: var(--sa-focus); outline-offset: 2px; }
.sa-signal-full { margin: var(--sa-sp-8) 0 0; font-size: var(--sa-fs-body); line-height: 1.5;
  color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.sa-inline-link { position: relative; z-index: 1; color: var(--sa-link-text); text-decoration: none; }
.sa-inline-link:hover { text-decoration: underline; }
.sa-inline-link:focus-visible { outline: var(--sa-focus); outline-offset: 2px; border-radius: var(--sa-r-sm); }
.sa-textlink { padding: 0; border: 0; background: none; font: inherit; font-size: var(--sa-fs-meta);
  color: var(--sa-link-text); cursor: pointer; text-align: left;
  /* Inline links keep their baseline but take the 24px pointer floor (they measured 16.8px; ui audit B-08). */
  display: inline-flex; align-items: center; min-height: 24px; }
.sa-textlink:hover { text-decoration: underline; }
.sa-textlink:focus-visible { outline: var(--sa-focus); outline-offset: 2px; border-radius: var(--sa-r-sm); }
.sa-more { align-self: flex-start; }

/* ---------- keys/values, stats, funnel, load bar ---------- */
.sa-kv { display: flex; flex-direction: column; margin: 0; border-top: 0.5px solid var(--sa-line); }
.sa-kv .kv-row { display: flex; align-items: baseline; gap: var(--sa-sp-12); padding: var(--sa-sp-8) 0;
  border-bottom: 0.5px solid var(--sa-line); min-width: 0; }
.sa-kv dt { flex: none; width: 96px; font-size: var(--sa-fs-caption); line-height: 1.4; color: var(--sa-label-tertiary); }
.sa-kv dd { margin: 0; min-width: 0; flex: 1 1 auto; font-size: var(--sa-fs-meta); line-height: 1.5;
  color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.sa-stats { display: flex; flex-wrap: wrap; gap: var(--sa-sp-12) var(--sa-sp-24); padding: var(--sa-sp-4) 0; }
.sa-stat { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 88px; }
.sa-stat-label { font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--sa-label-tertiary); }
.sa-stat-value { font-size: var(--sa-fs-page); line-height: 1.4; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }
.sa-funnel { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-funnel-steps { display: flex; align-items: flex-start; flex-wrap: wrap; gap: var(--sa-sp-8); min-width: 0; }
.sa-funnel-step { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 68px; }
.sa-funnel-value { font-size: var(--sa-fs-page); line-height: 1.4; font-weight: 600; font-variant-numeric: tabular-nums; }
.sa-funnel-label { font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--sa-label-tertiary); }
.sa-funnel-arrow { flex: none; display: inline-flex; align-items: center; height: calc(var(--sa-fs-page) * 1.4);
  color: var(--sa-label-tertiary); font-size: var(--sa-fs-body); line-height: 1; }
.sa-funnel-summary { margin: 0; font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--dsw-alias-label-secondary); }
.sa-funnel-foot { flex-basis: 100%; font-size: var(--sa-fs-caption); line-height: 1.4; color: var(--sa-label-tertiary); }
.sa-executor-load { display: flex; flex-direction: column; gap: var(--sa-sp-8); min-width: 0; }
.sa-executor-band { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--sa-sp-8) var(--sa-sp-24);
  flex-wrap: wrap; min-width: 0; }
.sa-executor-load-col { flex: 1 1 360px; min-width: 0; }
.sa-executor-recent { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; margin-left: auto;
  gap: var(--sa-sp-4) var(--sa-sp-8); flex: 0 1 auto; font-size: var(--sa-fs-meta); line-height: 1.4;
  color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.sa-loadbar { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-loadbar-track { box-sizing: border-box; width: 100%; max-width: 100%; height: 8px; border-radius: var(--sa-r-pill);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-border-l2)); overflow: hidden; }
.sa-loadbar-fill { height: 100%; border-radius: inherit; background: var(--dsw-alias-brand-primary); }
.sa-loadbar-fill[data-tone='warning'] { background: var(--dsw-alias-state-warn-primary); }
.sa-loadbar-fill[data-tone='error'] { background: var(--dsw-alias-state-error-primary); }
.sa-loadbar-fill[data-tone='idle'] { background: var(--dsw-alias-label-tertiary); }
.sa-loadbar-meta { display: flex; align-items: center; gap: var(--sa-sp-4) var(--sa-sp-12); flex-wrap: wrap;
  font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }

/* ---------- one automation state line ---------- */
.sa-automation { display: flex; align-items: center; gap: var(--sa-sp-12); flex-wrap: wrap;
  padding: var(--sa-sp-12) var(--sa-sp-16); border: 0.5px solid var(--sa-line);
  border-radius: var(--sa-r-md);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, transparent); }
.sa-automation-main { flex: 1 1 360px; min-width: 0; display: flex; flex-direction: column; gap: var(--sa-sp-4); }
.sa-automation-head { display: flex; align-items: center; gap: var(--sa-sp-8); min-width: 0; }
.sa-automation-title { font-size: var(--sa-fs-body); line-height: 1.4; font-weight: 600;
  color: var(--dsw-alias-label-primary); }
.sa-automation-facts { font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--dsw-alias-label-secondary); }
.sa-automation .sa-btn { flex: none; }
.sa-automation[data-compact='true'] { padding: var(--sa-sp-8) var(--sa-sp-12); }
.sa-automation[data-compact='true'] .sa-automation-main { gap: var(--sa-sp-4); }
.sa-automation-actions { display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; flex: none; }
@container (max-width: 760px) {
  .sa-automation { align-items: flex-start; }
  .sa-automation-actions { width: 100%; flex-direction: row; align-items: center; }
  .sa-automation-actions .sa-btn { flex: 1 1 0; min-width: 0; }
}

/* ---------- first-run setup (overview card + header chip + quiet banner) ---------- */
.sa-setup { display: flex; flex-direction: column; gap: var(--sa-sp-12); padding: var(--sa-sp-16);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-lg);
  background: var(--dsw-alias-bg-layer-1, transparent); }
.sa-setup-head { display: flex; align-items: flex-start; justify-content: space-between;
  gap: var(--sa-sp-8) var(--sa-sp-16); flex-wrap: wrap; }
.sa-setup-heading { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-setup-title { margin: 0; font-size: var(--sa-fs-title); line-height: 1.35; font-weight: 600;
  color: var(--dsw-alias-label-primary); }
.sa-setup-lead { margin: 0; font-size: var(--sa-fs-body); line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.sa-setup-title-row { display: flex; align-items: baseline; gap: var(--sa-sp-8); flex-wrap: wrap; }
.sa-setup-count { font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--sa-label-tertiary); }
.sa-setup-steps { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--sa-sp-8) var(--sa-sp-24); margin: 0; padding: 0; list-style: none; }
.sa-setup-step { display: flex; align-items: flex-start; gap: var(--sa-sp-8); min-width: 0; }
.sa-setup-step-main { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; flex: 1 1 auto; }
.sa-setup-step-title { font-size: var(--sa-fs-body); line-height: 1.4; font-weight: 500;
  color: var(--dsw-alias-label-primary); }
.sa-setup-step-hint { font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--sa-label-tertiary); }
.sa-setup-step .sa-btn { flex: none; }
.sa-setup-step[data-done] .sa-setup-step-title { color: var(--dsw-alias-label-secondary); }
.sa-setup-banner { display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap;
  padding: var(--sa-sp-8) var(--sa-sp-12); border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); }
.sa-setup-chip { border: 0; background: none; padding: 0; font: inherit; font-size: var(--sa-fs-meta);
  line-height: 1.4; color: var(--sa-link-text); cursor: pointer; }
.sa-setup-chip:hover { text-decoration: underline; }
.sa-setup-chip:focus-visible { outline: var(--sa-focus); outline-offset: 2px; border-radius: var(--sa-r-sm); }
@container (max-width: 760px) {
  .sa-setup-steps { grid-template-columns: minmax(0, 1fr); }
  /* Keep the ticket context on a first row and the section links on a second, horizontally scrollable row; hiding the
     context left a deep scroll with only links and no identity. */
  .sa-detail-nav { flex-wrap: wrap; row-gap: var(--sa-sp-4); overflow: visible; }
  /* Two sticky rows, not three: the context and its primary action share the first row (the action used to claim a
     whole row of a 390 screen, so the sticky bar covered a fifth of the viewport). */
  /* The title is the only part that may shrink: with a content-sized flex basis the title pushed the primary action
     onto a row of its own. */
  .sa-detail-context { display: flex; flex: 1 1 0; max-width: none; min-width: 0; }
  .sa-detail-context .sa-detail-context-title { flex: 1 1 auto; }
  .sa-detail-jumps { flex: 1 1 100%; flex-wrap: nowrap; min-width: 0; overflow-x: auto; }
  .sa-detail-jump { white-space: nowrap; min-height: 32px; }
  /* DOM order is context → jumps → action; a flex order keeps the action beside the title instead of claiming a
     third row under the section links. */
  .sa-detail-context-action { order: 1; margin-left: auto; flex: none; }
  .sa-detail-jumps { order: 2; }
}
@container (max-width: 480px) {
  /* A one-row scroller hid two settings groups on a phone; two rows keep every destination visible. */
  .sa-settings-nav { flex-wrap: wrap; overflow-x: visible; row-gap: 0; }
  .sa-settings-nav .sa-settings-group { flex: 0 1 auto; min-height: 40px; }
}

/* ---------- cards ---------- */
.sa-card-row { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--sa-sp-8) var(--sa-sp-16); flex-wrap: wrap; }
.sa-card-row-main { flex: 1 1 320px; min-width: 0; }

.sa-card { display: flex; flex-direction: column; gap: var(--sa-sp-12); min-width: 0; padding: var(--sa-sp-16);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md);
  background: var(--dsw-alias-bg-layer-1, transparent); }
.sa-card-head { display: flex; align-items: center; gap: var(--sa-sp-8); min-height: var(--sa-size-32); flex-wrap: wrap; }
.sa-card-title { min-width: 0; font-size: var(--sa-fs-title); line-height: 1.35; font-weight: 600; }
/* Source page: one section per category, two cards per row so a short card no longer leaves a long empty band. */
.sa-source-groups { display: flex; flex-direction: column; gap: var(--sa-sp-16); min-width: 0; }
.sa-cards-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--sa-sp-12);
  align-items: start; min-width: 0; }
@container (max-width: 900px) { .sa-cards-2 { grid-template-columns: minmax(0, 1fr); } }
/* A source group with a single card should use the row, not leave its right half empty. */
.sa-cards-2:has(> :only-child) { grid-template-columns: minmax(0, 1fr); }
/* An odd third card used to sit alone at half width with ~380 px of dead space beside it (ui audit B). Let the odd
   last card take the row it would otherwise half-fill. */
.sa-cards-2 > :last-child:nth-child(odd) { grid-column: 1 / -1; }
.sa-card-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: var(--sa-sp-12); min-width: 0; }
/* Settings → 仓库 is a list, not a card gallery: one repository per row, its facts as wrapping label/value pairs so the
   row still answers project / branch / gates without the two-up cards' empty half. */
.sa-repo-list { min-width: 0; }
.sa-repo-row { padding: var(--sa-sp-16); border: 1px solid var(--sa-line); border-radius: var(--sa-r-lg);
  margin-bottom: var(--sa-sp-12); }
.sa-repo-row .sa-row-main { gap: var(--sa-sp-8); }
/* A card reads as a definition list (原型仓库卡)：label 一列、值一列，值可以换行。 */
.sa-repo-facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--sa-sp-8) var(--sa-sp-16);
  margin: 0; min-width: 0; font-size: var(--sa-fs-meta); line-height: 1.6; }
.sa-repo-fact { display: contents; }
.sa-repo-fact-label { min-width: 0; color: var(--sa-label-tertiary); }
.sa-repo-fact-value { min-width: 0; margin: 0; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
/* Token editor sits on one line at the end of a repository row: [input][保存][清除]. */
.sa-token-row { display: flex; align-items: center; gap: var(--sa-sp-8); min-width: 0; flex-wrap: wrap; margin-top: var(--sa-sp-4); }
.sa-token-row .sa-input-full { flex: 1 1 200px; min-width: 0; }

/* ---------- panes (trigger: list + detail; settings: nav + form) ---------- */
/* Bots: the store list is the left pane, the picked Bot the right one. The list rows are real buttons, so they need the
   same chrome-strip the search-result rows get plus a selected state (2026-11-26 master-detail rewrite). */
.sa-bot-list { display: flex; flex-direction: column; }
.sa-bot-row { cursor: pointer; }
.sa-role-toolbar, .sa-instance-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8);
  justify-content: space-between; margin-bottom: var(--sa-sp-8); }
.sa-role-toolbar .sa-filters, .sa-instance-toolbar .sa-actions { min-width: 0; }
.sa-role-detail, .sa-instance-detail { gap: var(--sa-sp-12); }
.sa-role-draft, .sa-handoff-card, .sa-role-preview, .sa-role-usage, .sa-role-versions, .sa-role-warning {
  display: flex; flex-direction: column; gap: var(--sa-sp-4); padding: var(--sa-sp-8) var(--sa-sp-12);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); background: var(--sa-fill-subtle);
}
.sa-role-draft { flex-direction: row; flex-wrap: wrap; align-items: center; }
.sa-role-warning { color: var(--sa-warn-text); }
.sa-role-version-list { display: flex; flex-wrap: wrap; gap: var(--sa-sp-8); }
.sa-link-button { border: 0; background: none; padding: 0; color: var(--sa-link-text); font: inherit; cursor: pointer; text-align: left; }
.sa-link-button:hover { text-decoration: underline; }
.sa-chip-button { display: inline-flex; align-items: center; gap: var(--sa-sp-4); min-height: var(--sa-size-32);
  padding: 0 var(--sa-sp-8); border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-pill);
  background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: var(--sa-fs-meta); cursor: pointer; }
.sa-chip-button[aria-pressed='true'] { background: var(--sa-fill-selected); border-color: var(--sa-link-text); }
.sa-chip-button:hover { background: var(--sa-hover); }
.sa-role-usage-row, .sa-instance-run, .sa-instance-event { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8);
  padding: var(--sa-sp-4) 0; font-size: var(--sa-fs-meta); }
.sa-role-usage-row { list-style: none; }
.sa-role-usage-row button { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8); border: 0;
  background: transparent; padding: 0; color: inherit; font: inherit; cursor: pointer; text-align: left; }
.sa-role-usage-row button:hover { text-decoration: underline; }
.sa-role-audit summary { cursor: pointer; font-size: var(--sa-fs-meta); color: var(--sa-ink-3); }
.sa-role-preview { margin-top: var(--sa-sp-8); }
.sa-role-diff { display: flex; flex-direction: column; gap: var(--sa-sp-4); margin: var(--sa-sp-4) 0; }
.sa-role-diff-row { display: grid; grid-template-columns: minmax(96px, 140px) minmax(0, 1fr) minmax(0, 1fr);
  gap: var(--sa-sp-8); padding: var(--sa-sp-4) 0; border-top: 0.5px solid var(--sa-line); font-size: var(--sa-fs-meta);
  overflow-wrap: anywhere; }
.sa-role-diff-row > span, .sa-role-diff-row > b { min-width: 0; white-space: pre-wrap; }
.sa-role-diff-head { color: var(--sa-ink-3); border-top: 0; }
.sa-role-editor-modal { width: min(920px, 100%); }
.sa-instance-filters { margin-bottom: var(--sa-sp-8); }
.sa-field-grid.sa-instance-filters { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.sa-instance-section { display: flex; flex-direction: column; gap: var(--sa-sp-4); padding-top: var(--sa-sp-8);
  border-top: 0.5px solid var(--sa-line); }
.sa-instance-section-head { display: flex; align-items: center; justify-content: space-between; gap: var(--sa-sp-8); }
.sa-instance-tasks { display: flex; flex-direction: column; gap: var(--sa-sp-8); }
.sa-instance-task { display: flex; flex-direction: column; gap: var(--sa-sp-4); padding: var(--sa-sp-8);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); }
.sa-instance-task-head { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8); }
.sa-instance-task-title { flex: 1 1 160px; min-width: 0; font-weight: 500; overflow-wrap: anywhere; }
.sa-instance-task-head .sa-select, .sa-instance-task-head select { min-width: 104px; }
.sa-instance-run, .sa-instance-event { border-top: 0.5px solid var(--sa-line); }
.sa-instance-run:first-child, .sa-instance-event:first-child { border-top: 0; }
.sa-instance-event > span { flex: 1 1 200px; min-width: 0; }
.sa-coordination-card, .sa-plan-card, .sa-plan-proposal { display: flex; flex-direction: column; gap: var(--sa-sp-8);
  padding: var(--sa-sp-12); border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); background: var(--sa-fill-subtle); }
.sa-plan-proposal { margin-top: var(--sa-sp-8); }
.sa-collab-observation { display: flex; flex-direction: column; gap: var(--sa-sp-4); margin-top: var(--sa-sp-8); padding: var(--sa-sp-8); border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); overflow-wrap: anywhere; }
.sa-collab-observation-list { margin: 0; padding-left: var(--sa-sp-16); }
.sa-collab-observation-actions { display: flex; flex-wrap: wrap; gap: var(--sa-sp-4); }
.sa-wait-chain { margin: 0; padding-left: var(--sa-sp-16); display: grid; gap: var(--sa-sp-4); overflow-wrap: anywhere; }
.sa-wait-chain li { display: grid; gap: var(--sa-sp-4); }
.sa-wait-actions { margin-top: var(--sa-sp-8); flex-wrap: wrap; }
.sa-wait-refs { flex-wrap: wrap; gap: var(--sa-sp-4); }
.sa-wait-disabled-reasons { display: grid; gap: var(--sa-sp-4); margin-top: var(--sa-sp-4); overflow-wrap: anywhere; }
.sa-wait-outbox { display: grid; gap: var(--sa-sp-8); margin-top: var(--sa-sp-12); }
.sa-wait-outbox-list { display: grid; gap: var(--sa-sp-8); margin: 0; padding: 0; }
.sa-wait-outbox-list .sa-plan-task { overflow-wrap: anywhere; }
.sa-plan-tasks { display: flex; flex-direction: column; gap: var(--sa-sp-8); }
.sa-plan-task { display: flex; flex-direction: column; gap: var(--sa-sp-4); padding: var(--sa-sp-8);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); list-style: none; }
.sa-plan-task-head { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8); }
.sa-plan-task-title { flex: 1 1 160px; min-width: 0; font-weight: 500; overflow-wrap: anywhere; }
.sa-plan-task-head .sa-select, .sa-plan-task-head select { min-width: 104px; }
.sa-plan-task p { margin: 0; }
.sa-plan-editor { display: flex; flex-direction: column; gap: var(--sa-sp-8); }
.sa-plan-editor-row { display: flex; flex-direction: column; gap: var(--sa-sp-4); padding: var(--sa-sp-8);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); }
.sa-plan-editor-head { display: flex; align-items: center; gap: var(--sa-sp-8); }
.sa-plan-editor-head .sa-link-button { margin-left: auto; }
@media (max-width: 720px) {
  .sa-role-diff-row { grid-template-columns: minmax(0, 1fr); }
}
.sa-bot-row:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-bot-row[aria-current='true'] { background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-bg-layer-2)); }
.sa-bot-row[aria-current='true'] .sa-row-title > span:first-child { font-weight: 600; }
.sa-bots-detail { gap: var(--sa-sp-12); }
.sa-bots-editor-body { display: flex; flex-direction: column; gap: var(--sa-sp-16); }
/* The store path is long and mono: break it instead of pushing the aside wider than its grid column. */
.sa-bots-store { overflow-wrap: anywhere; }
/* The role prompt is prose, not a ledger value: keep its line breaks and cap the height so a long prompt cannot push
   the action row out of the pane. */
.sa-role-text { white-space: pre-wrap; max-height: 180px; overflow: auto; }

.sa-panes { display: grid; grid-template-columns: minmax(240px, 320px) minmax(0, 1fr); gap: var(--sa-sp-24); align-items: start; min-width: 0; }
.sa-pane { min-width: 0; display: flex; flex-direction: column; gap: var(--sa-sp-8); }
/* The trigger list is not its own scroller: a 160px-capped sticky pane showed three rows and then a second scrollbar
   inside the page (review 2026-11-23). It grows with its rows and the page scroller scrolls both panes together,
   which is also what the compact layout does. (No backticks in here: this block lives inside a template literal.) */
.sa-pane-aside { min-width: 0; display: flex; flex-direction: column; gap: var(--sa-sp-8); align-self: start; }
.sa-settings { display: grid; grid-template-columns: 140px minmax(0, 1fr); gap: var(--sa-sp-24); align-items: start; min-width: 0; }
.sa-settings-nav { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
/* Content group inside the settings body: one concept's fields, vertical rhythm (used by 60-settings). */
.sa-settings-group { display: flex; flex-direction: column; gap: var(--sa-sp-16); min-width: 0; }
/* The nav re-uses the name for its row buttons; the descendant selector keeps both meanings (critique §18).
   Geometry comes from the prototype sheet (.settings-nav button, aliased to .sa-settings-group); what is left here is
   only what the prototype has no opinion on — the icon stays left and the dirty dot right. */
.sa-settings-nav .sa-settings-group { flex-direction: row; justify-content: flex-start; width: 100%; font: inherit;
  gap: var(--sa-sp-8);
  font-size: var(--sa-fs-body); line-height: 1.5; text-align: left; cursor: pointer; }
.sa-settings-nav .sa-settings-group:focus-visible { outline: var(--sa-focus); outline-offset: -2px; }
.sa-field-head { font-size: 12px; font-weight: 500; line-height: 1.45; }
/* Reference-only groups (evaluation catalog, prompt brief) sit below a divider in the settings rail: the navigation
   promises what can be changed first, and keeps read-only context reachable. */
.sa-settings-nav-sep { margin: var(--sa-sp-8) var(--sa-sp-12) var(--sa-sp-4); border-top: 0.5px solid var(--sa-line); }
.sa-settings-nav-label { padding: 0 var(--sa-sp-12); font-size: var(--sa-fs-caption); line-height: 1.4;
  color: var(--sa-label-tertiary); }
.sa-settings-nav .sa-settings-group[data-reference='true'] { color: var(--dsw-alias-label-secondary); font-size: var(--sa-fs-meta); }
.sa-settings-nav .sa-settings-group[data-reference='true'][aria-current='true'] {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-settings-body { min-width: 0; max-width: 640px; display: flex; flex-direction: column; gap: var(--sa-sp-24); }

/* ---------- settings intro + Octo group picker ---------- */
.sa-settings-intro { display: flex; align-items: flex-start; gap: var(--sa-sp-8); flex-wrap: wrap; min-width: 0; }
.sa-settings-intro .sa-hint { flex: 1 1 320px; }
.sa-settings-sync { margin-left: auto; align-self: center; font-size: var(--sa-fs-meta); color: var(--sa-label-tertiary); white-space: nowrap; }
.sa-group-picker { display: flex; flex-direction: column; gap: var(--sa-sp-8); min-width: 0;
  padding: var(--sa-sp-8) 0; }
.sa-group-picker-head { display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; }
.sa-group-picker-head .sa-input { flex: 1 1 240px; }
.sa-group-option { display: flex; align-items: center; justify-content: space-between; gap: var(--sa-sp-8);
  width: 100%; min-height: var(--sa-size-40); padding: var(--sa-sp-8); border: 0; border-radius: var(--sa-r-sm);
  background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.sa-group-option:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-group-option:focus-visible { outline: var(--sa-focus); outline-offset: -2px; }
.sa-group-option:disabled { cursor: default; opacity: 0.4; }
.sa-group-option-main { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-group-option-name { font-size: var(--sa-fs-body); line-height: 1.4; color: var(--dsw-alias-label-primary); }

/* ---------- configuration history ---------- */
.sa-history-modal .sa-modal-body { max-height: 62vh; overflow-y: auto; }
.sa-history-list { display: flex; flex-direction: column; }
.sa-history-row { display: flex; align-items: center; gap: var(--sa-sp-12); padding: var(--sa-sp-12) 0;
  border-top: 0.5px solid var(--sa-line); }
.sa-history-row:first-child { border-top: 0; }
.sa-history-entry { display: flex; flex-direction: column; gap: var(--sa-sp-8); padding: var(--sa-sp-12) 0;
  border-top: 0.5px solid var(--sa-line); }
.sa-history-entry:first-child { border-top: 0; }
.sa-history-entry .sa-history-row { border-top: 0; padding: 0; }
.sa-history-restore-preview .sa-hint { overflow-wrap: anywhere; }
.sa-history-main { display: flex; flex-direction: column; min-width: 0; flex: 1; gap: var(--sa-sp-4); }
.sa-history-label { font-size: var(--sa-fs-body); color: var(--dsw-alias-label-primary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ---------- repository add form ---------- */
.sa-bot-modal { width: min(720px, 100%); }
.sa-repo-modal { width: min(760px, 100%); }
.sa-repo-modal .sa-modal-body { max-height: 62vh; overflow-y: auto; }
.sa-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--sa-sp-16); }
@container (max-width: 700px) { .sa-form-grid { grid-template-columns: minmax(0, 1fr); } }
/* Repository Bot selection: an allow-list, not a single owner. The checkbox target is at least 32px high. */
.sa-botpick { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--sa-sp-8); }
@container (max-width: 700px) { .sa-botpick { grid-template-columns: minmax(0, 1fr); } }
.sa-botpick-item { display: flex; align-items: flex-start; gap: var(--sa-sp-8); min-width: 0; min-height: 32px;
  padding: var(--sa-sp-8); border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-sm); cursor: pointer; }
.sa-botpick-item:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-botpick-item.is-checked { border-color: var(--dsw-alias-brand-primary); }
.sa-botpick-item input { flex: none; margin: 0;
  margin-block-start: max(0px, calc((1lh - var(--sa-size-16)) / 2)); accent-color: var(--dsw-alias-brand-primary); }
.sa-botpick-text { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; line-height: 1.35; }
.sa-botpick-text b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500;
  color: var(--dsw-alias-label-primary); }
.sa-botpick-text code { font-family: var(--ds-font-family-code, Menlo, monospace); font-size: var(--sa-fs-meta);
  color: var(--sa-label-tertiary); overflow-wrap: anywhere; }
.sa-botpick-text em { font-style: normal; font-size: var(--sa-fs-meta); color: var(--sa-label-tertiary); }

/* ---------- sender allowlist chips ---------- */
.sa-sender-list { display: flex; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8); min-width: 0; }
.sa-sender-chip { display: inline-flex; align-items: center; gap: var(--sa-sp-4); max-width: 100%;
  padding: var(--sa-sp-4) var(--sa-sp-8); border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-pill);
  font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--dsw-alias-label-secondary); }
.sa-sender-chip .sa-mono { font-size: var(--sa-fs-meta); color: var(--dsw-alias-label-primary); }
.sa-sender-remove { position: relative; border: 0; background: none; padding: 0; margin: 0; color: var(--sa-label-tertiary);
  font: inherit; line-height: 1; cursor: pointer; }
/* The glyph stays 12px; the pointer target is the 24px minimum (WCAG 2.5.8) around it. */
.sa-sender-remove::before { content: ''; position: absolute; left: 50%; top: 50%; width: 24px; height: 24px;
  transform: translate(-50%, -50%); }
.sa-sender-remove:hover { color: var(--dsw-alias-state-error-primary); }
.sa-sender-remove:focus-visible { outline: var(--sa-focus); outline-offset: 1px; border-radius: var(--sa-r-sm); }

/* ---------- notification responders (settings → notifications) ---------- */
.sa-responder-head { display: flex; align-items: center; justify-content: space-between; gap: var(--sa-sp-8); }
.sa-responder-picker { margin-top: var(--sa-sp-8); }
.sa-responder-options { display: flex; flex-direction: column; gap: var(--sa-sp-4); margin: var(--sa-sp-8) 0 0;
  padding: 0; list-style: none; }
.sa-responder-option { display: flex; align-items: center; justify-content: space-between; gap: var(--sa-sp-8);
  width: 100%; padding: var(--sa-sp-8); border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-sm);
  background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.sa-responder-option:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-responder-option code { font-family: var(--ds-font-family-code, Menlo, monospace); font-size: var(--sa-fs-meta);
  color: var(--sa-label-tertiary); overflow-wrap: anywhere; }
.sa-responder-list { display: flex; flex-direction: column; gap: var(--sa-sp-4); margin: var(--sa-sp-8) 0 0;
  padding: 0; list-style: none; }
.sa-responder-row { display: flex; align-items: center; gap: var(--sa-sp-8); min-width: 0; }
.sa-responder-name { flex: none; font-weight: 500; }
.sa-responder-uid { flex: 1 1 auto; min-width: 0; font-family: var(--ds-font-family-code, Menlo, monospace);
  font-size: var(--sa-fs-meta); color: var(--sa-label-tertiary); overflow-wrap: anywhere; }
.sa-responder-row .sa-btn { flex: none; }

/* ---------- forms ---------- */
.sa-form { display: flex; flex-direction: column; gap: var(--sa-sp-24); min-width: 0; }
.sa-field { display: flex; flex-direction: column; gap: var(--sa-sp-4); font-size: var(--sa-fs-body); line-height: 1.5; min-width: 0; }
.sa-field-head { display: inline-flex; align-items: center; justify-content: flex-start; gap: var(--sa-sp-4);
  color: var(--dsw-alias-label-secondary); }
/* The prototype's rail button spreads its children (label left, count right); the label takes the loose space. */
.sa-settings-nav .sa-settings-group > span { flex: 1 1 auto; min-width: 0; }
/* Inside a field the label sits in the prototype's left column, so its parts line up on the left edge, not the middle. */
.sa-field .sa-field-head { align-items: flex-start; }
.sa-field small { color: var(--sa-label-tertiary); font-size: var(--sa-fs-meta); }
/* Two-column field grid for the bot editor. The class existed in the markup with no rule behind it, so the editor
   stacked every field full width — one reason the form read as a wall of inputs. */
.sa-field-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--sa-sp-12); align-items: start; }
.sa-field-grid .sa-field-wide { grid-column: 1 / -1; }
/* The prototype's .field rule (aliased onto .sa-field) lays a field out as label-column + control-column. A field
   inside the dialog grid is already the column: the prototype rule was winning and squeezing its label head to the
   widest glyph, so 负责人 / 范围 stacked one character per line. */
/* Both consumers (cockpit dialogs and the bot editor's field grid) use the same label-above-control markup and need
   the same stacked layout; scoping this to the settings subtree would break its editor, so the rule stays shared.
   The settings form grid is the same markup in the repository dialogs: the prototype field rule squeezed its label
   head into its left column (5.5px), clipping「仓库」「分支」vertically and widening the modal. */
.sa-field-grid .sa-field.sa-field,
.sa-form-grid .sa-field.sa-field { display: flex; flex-direction: column; gap: var(--sa-sp-4); padding: 0; border-bottom: 0; }
.sa-field-grid .sa-field .sa-field-head,
.sa-form-grid .sa-field .sa-field-head { display: block; min-width: 0; }
@container (max-width: 620px) { .sa-field-grid { grid-template-columns: minmax(0, 1fr); } }
@container (max-width: 620px) { .sa-field-grid.sa-instance-filters { grid-template-columns: minmax(0, 1fr); } }
.sa-settings-stack { display: flex; flex-direction: column; gap: var(--sa-sp-8); min-width: 0; }
.sa-route-controls { display: flex; flex-wrap: wrap; gap: var(--sa-sp-8); }
/* Each manual-route choice is a labelled field (U-04): the visible text sits above its select, not only in aria-label. */
.sa-route-field { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; flex: 1 1 160px; }
.sa-route-preview { display: flex; flex-direction: column; gap: var(--sa-sp-4); padding: var(--sa-sp-8);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md);
  background: var(--dsw-alias-bg-layer-1, transparent); }
.sa-route-preview p { margin: 0; color: var(--dsw-alias-label-secondary); font-size: var(--sa-fs-meta); }
.sa-route-preview .sa-error { color: var(--sa-danger-text); }
/* A number/time field is as wide as its value, not the card (T20). */
.sa-field-narrow .sa-input { max-width: 200px; }
.sa-switch-row { display: flex; align-items: center; justify-content: space-between; gap: var(--sa-sp-16); min-height: var(--sa-size-40); font-size: var(--sa-fs-body); }
/* Capability pickers read as one sentence of choices, not as three stacked form rows (1.2.6). */
.sa-check-row { display: flex; flex-wrap: wrap; gap: var(--sa-sp-16); }
.sa-check { display: inline-flex; align-items: center; gap: var(--sa-sp-8); min-height: 32px; font-size: var(--sa-fs-body); }
.sa-switch-row-text { min-width: 0; display: flex; flex-direction: column; gap: var(--sa-sp-4); }
.sa-input { box-sizing: border-box; display: inline-flex; align-items: center; gap: var(--sa-sp-4); height: 32px; min-width: 0;
  padding: 0 var(--sa-sp-8); border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-sm);
  background: var(--dsw-alias-bg-layer-1, transparent); color: var(--dsw-alias-label-primary); }
.sa-input:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-input:focus-within { border-color: var(--dsw-alias-brand-primary); outline: var(--sa-focus); outline-offset: -1px; }
.sa-input-full { width: 100%; }
.sa-input input { flex: 1; min-width: 0; border: 0; border-radius: 0; outline: 0; box-shadow: none; background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: var(--sa-fs-body); align-self: stretch; }
.sa-input input:hover, .sa-input input:focus { border: 0; outline: 0; box-shadow: none; }
/* Keep the prototype's narrow numeric field inside the wrapper (the old .text-input[type=number] rule is gone). */
.sa-input input[type="number"] { flex: 0 0 96px; width: 96px; text-align: right; font-family: var(--sa-font-mono);
  font-variant-numeric: tabular-nums; }
.sa-input-icon { display: inline-flex; color: var(--sa-label-tertiary); }
.sa-select { box-sizing: border-box; width: 200px; max-width: 100%; min-width: 0; height: 32px; padding: 0 var(--sa-sp-8);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-sm); font: inherit; font-size: var(--sa-fs-body);
  color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1, transparent); }
.sa-select:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-select:focus-visible { border-color: var(--dsw-alias-brand-primary); outline: var(--sa-focus); outline-offset: 1px; }
.sa-select.sa-input-full { width: 100%; }
.sa-textarea { box-sizing: border-box; width: 100%; min-width: 0; border: 0.5px solid var(--sa-line);
  border-radius: var(--sa-r-sm); padding: var(--sa-sp-8) var(--sa-sp-12); font: inherit; font-size: var(--sa-fs-body);
  line-height: 1.5; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1, transparent); resize: vertical; }
.sa-textarea:focus-visible { outline: var(--sa-focus); outline-offset: 1px; }
/* A real checkbox with role="switch" under a visible track: it keeps native keyboard/screen-reader semantics and lets
   the caller wrap track + text in one <label>, so the label text and the track are a single hit target. */
.sa-switch { position: relative; display: inline-flex; align-items: center; flex: none; padding: 0; }
/* Geometry and focus come from the prototype's switch rules (the label also carries the switch class); colours are
   the panel's own: green when on, black when off, always a white knob, in both themes. */
.sa-switch .sa-switch-track, .sa-proto .sa-switch .sa-switch-track { background: color-mix(in srgb, var(--dsw-alias-label-primary) 26%, transparent); }
.sa-switch .sa-switch-input:checked + .sa-switch-track, .sa-proto .sa-switch .sa-switch-input:checked + .sa-switch-track { background: var(--dsw-alias-state-success-primary, #18865a); }
.sa-switch .sa-switch-track::after, .sa-proto .sa-switch .sa-switch-track::after { background: var(--dsw-alias-label-primary-foreground, #fff); }
.sa-switch-input:disabled + .sa-switch-track { opacity: 0.4; cursor: not-allowed; }
.sa-switch-compact { width: var(--sa-size-40); }

/* ---------- empty / error / skeleton ---------- */
.sa-empty { display: flex; align-items: flex-start; flex-wrap: wrap; gap: var(--sa-sp-12); padding: var(--sa-sp-16); }
/* A grey dashed box reads as "placeholder/broken"; a positive state is a sentence, not a box (critique #14). */
.sa-empty-icon { display: inline-flex; color: var(--dsw-alias-label-secondary); }
.sa-empty[data-state='done'] .sa-empty-icon { color: var(--dsw-alias-state-success-primary); }
.sa-empty-body { flex: 1 1 220px; min-width: 0; display: flex; flex-direction: column; gap: var(--sa-sp-4); }
.sa-empty-title { margin: 0; font-size: var(--sa-fs-body); line-height: 1.5; font-weight: 500; color: var(--dsw-alias-label-primary); }
.sa-empty-hint { margin: 0; font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--sa-label-tertiary); overflow-wrap: anywhere; }
.sa-empty-action { margin-left: auto; }
.sa-error-state { display: flex; align-items: flex-start; gap: var(--sa-sp-12); padding: var(--sa-sp-16);
  border-radius: var(--sa-r-md); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); }
.sa-error-state-body { flex: 1 1 220px; min-width: 0; display: flex; flex-direction: column; gap: var(--sa-sp-4); }
.sa-error-state-title { margin: 0; font-size: var(--sa-fs-body); line-height: 1.5; font-weight: 500; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.sa-error-state-hint { margin: 0; font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--dsw-alias-label-secondary); }
.sa-skeleton { display: flex; flex-direction: column; gap: var(--sa-sp-8); padding: var(--sa-sp-8) 0; }
.sa-skeleton-line { height: 12px; border-radius: var(--sa-r-sm); background: var(--dsw-alias-bg-skeleton, var(--dsw-alias-bg-layer-2)); }
.sa-skeleton-title { height: 16px; }
.sa-skeleton-block { height: 72px; border-radius: var(--sa-r-md); background: var(--dsw-alias-bg-skeleton, var(--dsw-alias-bg-layer-2)); }

/* ---------- save bar ---------- */
.sa-savebar { position: sticky; bottom: 0; z-index: 2; display: flex; align-items: center; justify-content: flex-end;
  gap: var(--sa-sp-8); flex-wrap: wrap; padding: var(--sa-sp-12) 0; background: var(--dsw-alias-bg-base, var(--dsw-alias-bg-layer-1));
  border-top: 0.5px solid var(--sa-line); }
.sa-savebar-text { margin-right: auto; font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--dsw-alias-label-secondary); }
.sa-savebar[data-state='error'] .sa-savebar-text { color: var(--sa-danger-text); }
.sa-savebar-actions { display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; }
.sa-card > .sa-savebar { margin: 0 calc(-1 * var(--sa-sp-16)) calc(-1 * var(--sa-sp-16)); padding: var(--sa-sp-12) var(--sa-sp-16); }

/* ---------- raw values / folded / code ---------- */
.sa-raw { display: flex; flex-direction: column; gap: var(--sa-sp-8); min-width: 0; padding: var(--sa-sp-8) var(--sa-sp-12);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); }
.sa-raw-head { display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; min-width: 0; }
.sa-raw-label { flex: none; font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--sa-label-tertiary); }
.sa-raw-preview { flex: 1 1 120px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-raw-body { max-height: 320px; }
.sa-folded { min-width: 0; }
.sa-folded-summary { display: flex; align-items: center; gap: var(--sa-sp-4); cursor: pointer; list-style: none;
  /* 24px tall: the summary measured 16.8px and was the smallest pointer target on the page (ui audit B-08). */
  min-height: 24px;
  font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--dsw-alias-label-secondary); }
.sa-folded-summary::-webkit-details-marker { display: none; }
.sa-folded-summary:focus-visible { outline: var(--sa-focus); outline-offset: 2px; border-radius: var(--sa-r-sm); }
.sa-folded[open] > .sa-folded-summary .sa-status-icon, .sa-folded[open] > .sa-folded-summary svg { transform: rotate(90deg); }
.sa-folded-body { display: flex; flex-direction: column; gap: var(--sa-sp-8); padding: var(--sa-sp-8) 0 var(--sa-sp-4) var(--sa-sp-16); min-width: 0; }
.sa-mono { font-family: var(--ds-font-family-code, Menlo, monospace); font-size: var(--sa-fs-meta); line-height: 1.4; overflow-wrap: anywhere; }
.sa-code { font-family: var(--ds-font-family-code, Menlo, monospace); font-size: var(--sa-fs-meta); padding: 0 var(--sa-sp-4);
  border-radius: var(--sa-r-sm); background: var(--dsw-alias-bg-layer-2, transparent); }
.sa-pre { margin: 0; padding: var(--sa-sp-12); border-radius: var(--sa-r-md); background: var(--dsw-alias-bg-layer-2, transparent);
  overscroll-behavior: contain;
  font-family: var(--ds-font-family-code, Menlo, monospace); font-size: var(--sa-fs-meta); line-height: 1.5;
  white-space: pre-wrap; overflow-wrap: anywhere; max-height: 480px; overflow: auto; }
.sa-pre ins { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, transparent); text-decoration: none; }
.sa-pre del { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 18%, transparent); text-decoration: none; }
/* "View diff": the run's worktree patch, read-only and host-capped. One row per line; the first character decides the
   colour (+ added / - removed / @@ hunk / diff --git file header). Monospace, horizontal scroll, no wrapping, so
   indentation inside SQL and PL/SQL keeps meaning. */
.sa-modal.sa-diff-modal { width: min(960px, 100%); max-height: min(88vh, 900px); }
.sa-diff { border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); overflow: auto;
  background: var(--dsw-alias-bg-layer-2, transparent); max-height: min(62vh, 640px); }
.sa-diff pre { margin: 0; padding: var(--sa-sp-8) 0; font-family: var(--ds-font-family-code, Menlo, monospace);
  font-size: var(--sa-fs-meta); line-height: 1.5; }
.sa-diff { overscroll-behavior: contain; }
.sa-diff-line { display: block; padding: 0 var(--sa-sp-12); white-space: pre; }
.sa-diff-add { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent); }
.sa-diff-del { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent); }
.sa-diff-hunk { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); color: var(--sa-info-text); }
.sa-diff-meta { color: var(--sa-label-tertiary); }
.sa-diff-file { background: var(--dsw-alias-bg-layer-1, transparent); border-top: 0.5px solid var(--sa-line);
  font-weight: 600; }
.sa-diff-file:first-child { border-top: 0; }
/* A changed file is a diff entry point: the whole row is the button, the icon says what a click does. */
.sa-file-diff { display: flex; align-items: center; gap: var(--sa-sp-8); width: 100%; min-width: 0;
  padding: var(--sa-sp-4) var(--sa-sp-8); border: 0; border-radius: var(--sa-r-sm); background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; text-align: left; cursor: pointer; }
.sa-file-diff:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-file-diff:focus-visible { outline: var(--sa-focus); outline-offset: 1px; }
.sa-file-diff svg { flex: 0 0 auto; color: var(--dsw-alias-label-secondary); }
.sa-file-diff .sa-mono { min-width: 0; overflow-wrap: anywhere; }
/* Add a requirement: the side column is narrow, so the box spans it and the action sits underneath. */
.sa-revision { display: flex; flex-direction: column; gap: var(--sa-sp-4); }
.sa-revision .sa-revision-input { width: 100%; min-width: 0; box-sizing: border-box; }

/* ---------- markdown / text ---------- */
.sa-md { display: flex; flex-direction: column; gap: var(--sa-sp-4); max-width: 72ch;
  font-size: var(--sa-fs-body); line-height: 1.5; overflow-wrap: anywhere; }
/* Ticket "changes" on a wide panel: the worker summary reads on the left, its evidence (files + request) sits on the
   right instead of leaving the other half of the row empty. Collapses to one column by DOM order. */
.sa-changes-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--sa-sp-16); align-items: start; min-width: 0; }
.sa-changes-main, .sa-changes-side { min-width: 0; display: flex; flex-direction: column; gap: var(--sa-sp-8); }
@container (min-width: 1000px) {
  .sa-changes-grid { grid-template-columns: minmax(0, 72ch) minmax(0, 1fr); gap: var(--sa-sp-32); }
}
.sa-md p, .sa-md ul, .sa-md ol { margin: 0; }
.sa-md ul, .sa-md ol { padding-left: var(--sa-sp-24); }
.sa-md ul { list-style: disc outside; }
.sa-md ol { list-style: decimal outside; }
.sa-md li { margin: 0 0 var(--sa-sp-4); }
.sa-md li:last-child { margin-bottom: 0; }
.sa-md-heading { font-weight: 600; }
.sa-event-text { margin: 0; font-size: var(--sa-fs-body); line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
.sa-ellipsis { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: min(100%, 640px); }
.sa-clamp { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.sa-clamp-2 { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.sa-clamp-3 { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.sa-clamp-5 { display: -webkit-box; -webkit-line-clamp: 5; -webkit-box-orient: vertical; overflow: hidden; }
.sa-clamp-10 { display: -webkit-box; -webkit-line-clamp: 10; -webkit-box-orient: vertical; overflow: hidden; }
.sa-clamp-4 { display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
.sa-clamp-6 { display: -webkit-box; -webkit-line-clamp: 6; -webkit-box-orient: vertical; overflow: hidden; }
.sa-clamp-8 { display: -webkit-box; -webkit-line-clamp: 8; -webkit-box-orient: vertical; overflow: hidden; }
.sa-hint + .sa-md { color: var(--dsw-alias-label-secondary); }

/* ---------- detail page head ---------- */
.sa-page-head { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-page-head-top { display: flex; align-items: center; }
.sa-page-head-top > .sa-btn { margin-left: calc(-1 * var(--sa-sp-8)); }
.sa-page-head-main { display: flex; align-items: center; gap: var(--sa-sp-8) var(--sa-sp-16); flex-wrap: wrap; width: 100%; }
.sa-page-head-title:focus-visible { outline: var(--sa-focus); outline-offset: 2px; border-radius: var(--sa-r-sm); }
.sa-bot-avatar { flex: none; width: var(--sa-size-24); height: var(--sa-size-24); border-radius: var(--sa-r-pill); display: inline-flex; align-items: center;
  justify-content: center; font-size: var(--sa-fs-sm); font-weight: 600; color: var(--dsw-alias-label-secondary);
  background: var(--sa-hover); }
.sa-bot-presence { display: inline-flex; align-items: center; gap: 4px; font-size: var(--sa-fs-sm);
  color: var(--dsw-alias-label-secondary); font-weight: 400; }
.sa-bot-dot { width: var(--sa-sp-4); height: var(--sa-sp-4); border-radius: var(--sa-r-pill); background: var(--sa-line); }
.sa-bot-presence[data-presence="online"] .sa-bot-dot { background: var(--dsw-alias-state-success-primary, #2f9e6a); }
.sa-bot-run { display: flex; gap: var(--sa-sp-8); align-items: baseline; padding: var(--sa-sp-4) 0; }
.sa-bot-run-time, .sa-bot-session-time { color: var(--dsw-alias-label-secondary); font-size: var(--sa-fs-sm); white-space: nowrap; font-variant-numeric: tabular-nums; }
.sa-bot-session { display: flex; align-items: baseline; justify-content: space-between; gap: var(--sa-sp-8); }
.sa-bot-work { display: flex; flex-direction: column; gap: var(--sa-sp-4); }
.sa-bot-work b { color: var(--dsw-alias-label-primary); font-weight: 600; }
.sa-bot-goal-list { margin: 0; }
.sa-bot-goal-list .sa-row { width: 100%; text-align: left; }
.sa-bot-goal-list .sa-row-title { min-width: 0; }
.sa-bot-goal-list .sa-row-title .sa-bot-goal-id { flex: none; white-space: nowrap; }
.sa-bot-goal-list .sa-row-title .sa-bot-goal-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-flow-facts { margin-top: var(--sa-sp-12); }
.sa-flow-facts-head { display: flex; align-items: center; justify-content: space-between; padding: var(--sa-sp-8) var(--sa-sp-4); color: var(--dsw-alias-label-secondary); }
.sa-flow-facts-list { list-style: none; margin: 0; padding: 0; border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); overflow: hidden; }
.sa-flow-facts-list > li + li { border-top: 0.5px solid var(--sa-line); }
.sa-flow-fact { display: grid; grid-template-columns: 72px minmax(0, 1fr) 96px 152px; gap: var(--sa-sp-12);
  align-items: center; width: 100%; padding: var(--sa-sp-8) var(--sa-sp-12); border: 0; background: none; text-align: left; cursor: pointer; }
.sa-flow-fact:hover { background: var(--sa-hover); }
.sa-flow-fact-time, .sa-flow-fact-detail, .sa-flow-fact-state .sa-hint { color: var(--dsw-alias-label-secondary); font-size: var(--sa-fs-sm); font-variant-numeric: tabular-nums; }
.sa-flow-fact-main { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-flow-fact-title { color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-flow-fact-goal { min-width: 0; }
.sa-flow-fact-state { display: flex; align-items: center; gap: var(--sa-sp-8); }
@media (max-width: 900px) { .sa-flow-fact { grid-template-columns: minmax(0, 1fr) 120px; } .sa-flow-fact-time, .sa-flow-fact-goal { display: none; } }
.sa-page-head-title { margin: 0; flex: 1 1 auto; min-width: 0; font-size: var(--sa-fs-page); line-height: 1.4; font-weight: 600;
  overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.sa-page-head-actions { display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; flex: none; }
/* Sign-off fact that rides on the title row: quiet meta text plus its jump link, never a full-width line. */
.sa-page-head-note { display: inline-flex; align-items: center; gap: var(--sa-sp-8); font-size: var(--sa-fs-meta);
  line-height: 1.4; color: var(--dsw-alias-label-secondary); }
.sa-page-head-meta { display: flex; align-items: center; gap: var(--sa-sp-4) var(--sa-sp-12); flex-wrap: wrap;
  font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums; }

/* ---------- disclosure ---------- */
.sa-disclosure { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-disclosure-row { display: flex; align-items: center; gap: var(--sa-sp-8); width: 100%; padding: var(--sa-sp-4) 0;
  cursor: pointer; min-height: var(--sa-size-32); border: 0; border-radius: var(--sa-r-sm); background: transparent;
  color: inherit; font: inherit; text-align: left; }
.sa-disclosure-row:focus-visible { outline: var(--sa-focus); outline-offset: 2px; }
.sa-disclosure-lead { display: inline-flex; align-items: center; gap: var(--sa-sp-4); color: var(--sa-label-tertiary); }
.sa-disclosure-icon, .sa-disclosure-chevron { display: inline-flex; align-items: center; }
.sa-disclosure-title { min-width: 0; font-size: var(--sa-fs-body); line-height: 1.5; }
.sa-disclosure-body { padding: var(--sa-sp-4) 0 var(--sa-sp-8) var(--sa-sp-24); display: flex; flex-direction: column; gap: var(--sa-sp-8); }
.sa-details { display: flex; flex-direction: column; gap: var(--sa-sp-4); border-top: 0.5px solid var(--sa-line); padding-top: var(--sa-sp-8); }

/* ---------- timeline / rail / gates ---------- */
.sa-timeline { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.sa-event { padding: var(--sa-sp-12) 0; border-bottom: 0.5px solid var(--sa-line); display: flex; flex-direction: column;
  gap: var(--sa-sp-4); min-width: 0; }
.sa-event:last-child { border-bottom: 0; }
.sa-event.sa-highlight { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2));
  border-radius: var(--sa-r-md); padding-inline: var(--sa-sp-8); margin-inline: calc(-1 * var(--sa-sp-8)); }
.sa-event-actor { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8); font-weight: 500;
  color: var(--dsw-alias-label-secondary); }
.sa-event-quiet .sa-event-text { color: var(--sa-label-tertiary); }
.sa-event-foot { display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; font-size: var(--sa-fs-meta);
  line-height: 1.4; color: var(--sa-label-tertiary); font-variant-numeric: tabular-nums; }
/* The Ticket a message produced opens from that message's own foot: keep the control on the right so the disposition
   tag and the reason still start the line. */
/* The Ticket jump sits right after the disposition reason it belongs to; pushing it to the far edge of a 1200px pane
   read as a row-level action instead of a footnote on one message (1.2.3). */
.sa-event-actions { margin-left: var(--sa-sp-8); display: inline-flex; align-items: center; gap: var(--sa-sp-4); }
.sa-gates { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sa-sp-4) var(--sa-sp-12);
  font-size: var(--sa-fs-meta); line-height: 1.4; }
.sa-gate { display: inline-flex; align-items: center; gap: var(--sa-sp-4); }
.sa-rules { list-style: none; margin: 0; padding: 0; border-top: 0.5px solid var(--sa-line); }
.sa-rule { display: flex; align-items: flex-start; gap: var(--sa-sp-12); padding: var(--sa-sp-8) 0; border-bottom: 0.5px solid var(--sa-line); }
.sa-rule > :first-child { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: var(--sa-sp-4); }
.sa-rule-title { font-size: var(--sa-fs-body); line-height: 1.5; font-weight: 500; }
.sa-rule-preview { font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--sa-label-tertiary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-rule-body { display: flex; flex-direction: column; gap: var(--sa-sp-8); padding: var(--sa-sp-4) 0 var(--sa-sp-8); }
.sa-rule-switch { margin-top: var(--sa-sp-4); flex: none; }

/* ---------- legend / glossary ---------- */
.sa-legend-title { margin: var(--sa-sp-16) 0 var(--sa-sp-4); font-size: var(--sa-fs-body); font-weight: 600; color: var(--dsw-alias-label-primary); }
.sa-legend { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-16); }
.sa-legend li { display: flex; align-items: center; gap: var(--sa-sp-4); }
.sa-glossary-modal { width: min(760px, 100%); }
.sa-glossary-section { display: flex; flex-direction: column; gap: var(--sa-sp-8); margin-top: var(--sa-sp-16); min-width: 0; }
.sa-glossary-section:first-child { margin-top: 0; }
.sa-glossary-heading { margin: 0; font-size: var(--sa-fs-title); line-height: 1.35; font-weight: 600; }
.sa-glossary { width: 100%; border-collapse: collapse; font-size: var(--sa-fs-body); line-height: 1.5; }
.sa-glossary th, .sa-glossary td { text-align: left; padding: var(--sa-sp-4) var(--sa-sp-8); border-bottom: 0.5px solid var(--sa-line); vertical-align: top; }
.sa-glossary thead th { font-size: var(--sa-fs-meta); font-weight: 400; color: var(--sa-label-tertiary); }
.sa-glossary tbody th, .sa-glossary tbody td { overflow-wrap: anywhere; }
.sa-glossary .sa-glossary-group th { font-weight: 600; color: var(--dsw-alias-label-secondary); padding-top: var(--sa-sp-12); }
.sa-glossary-values { display: flex; gap: var(--sa-sp-8); align-items: baseline; flex-wrap: wrap; }
/* The dialog is portalled outside .sa-page, so a container query cannot reach it. On a phone the three glossary
   columns squeezed 主 Session into 主 / Sessi / on (ui review P2-9); stack each row instead: term · English, then the
   meaning. */
@media (max-width: 520px) {
  .sa-glossary thead { display: none; }
  .sa-glossary, .sa-glossary tbody, .sa-glossary tr, .sa-glossary td, .sa-glossary tbody th { display: block; width: 100%; }
  .sa-glossary tr { padding: var(--sa-sp-8) 0; border-bottom: 0.5px solid var(--sa-line); }
  .sa-glossary td { border: 0; padding: 0; }
  .sa-glossary tbody td:nth-child(1) { display: inline; font-weight: 600; }
  .sa-glossary tbody td:nth-child(2) { display: inline; margin-left: var(--sa-sp-8); color: var(--sa-label-tertiary);
    font-size: var(--sa-fs-meta); }
  .sa-glossary .sa-glossary-group { padding-top: var(--sa-sp-12); border-bottom: 0.5px solid var(--sa-line); }
  .sa-glossary .sa-glossary-group th { border: 0; padding: 0; }
}
.sa-glossary-values-label { font-size: var(--sa-fs-meta); color: var(--sa-label-tertiary); min-width: 72px; }
.sa-glossary-values-list { display: flex; flex-wrap: wrap; gap: var(--sa-sp-4); }

/* ---------- modal / tooltip / toast ---------- */
.sa-modal-root { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: var(--sa-sp-24); }
/* The dialog is portalled out of the page subtree and carries sa-proto itself, so the prototype's backdrop rules now
   apply to it too -- including its z-index of 80, which would put a dialog under the host's own chrome. Repeating the
   class in the selector out-ranks the prototype rule (three classes beat two) and keeps the panel's stacking order. */
.sa-modal-root.sa-proto.sa-modal-root { z-index: 1000; }
/* Same story for the toast: it renders next to the pages, not inside one. */
.sa-toast.sa-proto.sa-toast { z-index: 1200; }
/* The prototype's modal-backdrop paints the dim layer; the mask stays only as the click-to-close surface. */
.sa-modal-mask { position: absolute; inset: 0; background: transparent; }
.sa-modal { position: relative; display: flex; flex-direction: column; gap: var(--sa-sp-12);
  width: min(560px, 100%); max-height: min(80vh, 720px); overflow: auto; overscroll-behavior: contain;
  border-radius: var(--sa-r-lg); padding: var(--sa-sp-16) var(--sa-sp-24) var(--sa-sp-16); background: var(--sa-surface-raised);
  color: var(--dsw-alias-label-primary); box-shadow: var(--dsw-elevation-prominent); animation: sa-modal-in 120ms ease-out; }
.sa-modal:focus { outline: none; }
.sa-modal:focus-visible { outline: var(--sa-focus); outline-offset: -2px; }
.sa-modal-header { display: flex; align-items: center; justify-content: space-between; gap: var(--sa-sp-12); }
.sa-modal-header h2 { margin: 0; font-size: var(--sa-fs-title); line-height: 1.35; font-weight: 600; }
.sa-modal-close { display: inline-flex; align-items: center; justify-content: center; width: var(--sa-size-32); height: var(--sa-size-32); padding: 0;
  border: 0; border-radius: var(--sa-r-sm); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.sa-modal-close:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.sa-modal-close:focus-visible { outline: var(--sa-focus); outline-offset: 1px; }
.sa-modal-description { margin: 0; font-size: var(--sa-fs-body); line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.sa-modal-body { margin-top: 0; }
.sa-modal-footer { margin-top: 0; display: flex; justify-content: flex-end; gap: var(--sa-sp-8); flex-wrap: wrap; }
/* The Claude Code TUI the panel hosts itself. It floats over the page so a run row stays readable next to it; the
   screen is xterm's own canvas, so only the frame around it follows the panel's tokens. */
.sa-terminal { display: grid; grid-template-rows: auto minmax(0, 1fr) auto; min-height: 0; width: 100%; height: 100%;
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-lg, 12px); background: var(--sa-surface-raised);
  overflow: hidden; }
/* Floating variant for a host surface without a place to put a pane; the sessions page uses the inline one. */
.sa-terminal.is-floating { position: fixed; right: var(--sa-sp-24, 24px); bottom: var(--sa-sp-24, 24px); z-index: 1100;
  width: min(760px, calc(100vw - var(--sa-sp-32, 32px) * 2)); height: min(520px, 62vh);
  box-shadow: var(--dsw-elevation-prominent); }
.sa-terminal-bar { display: flex; align-items: center; gap: var(--sa-sp-8, 8px); padding: var(--sa-sp-4, 4px) var(--sa-sp-8, 8px);
  border-bottom: 0.5px solid var(--sa-line); background: var(--sa-surface-raised); color: var(--sa-label-tertiary);
  font-size: var(--sa-fs-meta, 12px); }
.sa-terminal-title { font-weight: 600; color: var(--dsw-alias-label-primary); }
.sa-terminal-spacer { flex: 1 1 auto; }
.sa-terminal-close { border: 0; background: none; color: var(--sa-link-text); font: inherit; cursor: pointer;
  padding: var(--sa-sp-4, 4px) var(--sa-sp-4, 4px); border-radius: var(--sa-r-sm, 4px); }
.sa-terminal-close:focus-visible { outline: var(--sa-focus); outline-offset: 1px; }
.sa-terminal-screen { min-height: 0; padding: var(--sa-sp-4, 4px) 0 0 var(--sa-sp-4, 4px); background: var(--sa-surface-raised); }
.sa-terminal-screen .xterm { height: 100%; }
.sa-terminal-error { margin: 0; padding: var(--sa-sp-4, 4px) var(--sa-sp-8, 8px); border-top: 0.5px solid var(--sa-line); }
@container (max-width: 760px) {
  .sa-terminal.is-floating { left: var(--sa-sp-8, 8px); right: var(--sa-sp-8, 8px); width: auto; height: 52vh; }
}
/* Sessions: the Host's own shape — a session list on the left, the conversation on the right. */
/* This page renders inside the shell's scroll body, so its own height:100% resolves against an auto-height parent
   and its box ends exactly where the composer does: the half-pixel bottom and right border of the composer then sat
   on that box's clipping edge and disappeared. Don't clip, and keep a hair of padding so the border never lands on an
   edge (the shell already leaves 32px below). */
.sa-page-sessions { overflow: visible; padding: 0 var(--sa-sp-4) var(--sa-sp-4); }
.sa-sessions { display: grid; grid-template-columns: minmax(200px, 260px) minmax(0, 1fr); gap: var(--sa-sp-16, 16px);
  height: max(420px, calc(100vh - 260px)); min-height: 0; }
.sa-sessions-list { min-height: 0; overflow: auto; border-right: 0.5px solid var(--sa-line);
  padding-right: var(--sa-sp-8, 8px); }
.sa-session-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--sa-sp-4); }
.sa-session-row { display: flex; align-items: baseline; gap: var(--sa-sp-8, 8px); width: 100%; text-align: left;
  padding: var(--sa-sp-8, 8px); border: 1px solid transparent; border-radius: var(--sa-r-md, 8px); background: none;
  color: inherit; font: inherit; cursor: pointer; }
.sa-session-row:hover { background: var(--sa-fill-subtle, var(--dsw-alias-bg-l2)); }
.sa-session-row[aria-current='true'] { background: var(--sa-fill-selected, var(--dsw-alias-bg-l3));
  border-color: var(--sa-line-strong, var(--sa-line)); }
.sa-session-row:focus-visible { outline: var(--sa-focus); outline-offset: 1px; }
.sa-session-main { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; flex: 1 1 auto; }
.sa-session-ticket { font-size: var(--sa-fs-body, 13px); color: var(--dsw-alias-label-primary); overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap; }
.sa-session-meta { flex: 0 0 auto; font-size: var(--sa-fs-meta, 12px); color: var(--sa-label-tertiary); }
.sa-sessions-pane { min-height: 0; min-width: 0; display: flex; flex-direction: column; }
.sa-sessions-pane > .sa-terminal { flex: 1 1 auto; }
.sa-session-open { margin-top: var(--sa-sp-12, 12px); }
/* The conversation itself: a scrolling column of turns over a fixed composer, like the Host's own chat. */
/* The card has to reach the bottom of the pane, or the composer floats up under a two-line conversation. */
.sa-sessions-pane > .sa-section { flex: 1 1 auto; display: flex; flex-direction: column; min-height: 0; }
.sa-chat { display: grid; grid-template-rows: minmax(0, 1fr) auto; gap: var(--sa-sp-12, 12px); flex: 1 1 auto;
  min-height: 0; }
.sa-chat-body { overflow: auto; padding: var(--sa-sp-8, 8px) var(--sa-sp-4, 4px); display: flex; flex-direction: column;
  gap: var(--sa-sp-16, 16px); }
.sa-chat-start { margin: 0 0 var(--sa-sp-8, 8px); }
.sa-chat-row { display: flex; flex-direction: column; gap: var(--sa-sp-4, 4px); min-width: 0; }
.sa-chat-row.is-user { align-items: flex-end; }
.sa-chat-row.is-agent { align-items: stretch; }
.sa-chat-bubble { max-width: min(560px, 88%); padding: var(--sa-sp-8, 8px) var(--sa-sp-12, 12px);
  border-radius: var(--sa-r-lg, 12px); background: var(--sa-fill-subtle, var(--dsw-alias-bg-l2));
  color: var(--dsw-alias-label-primary); font-size: var(--sa-fs-body, 13px); line-height: 1.6;
  white-space: pre-wrap; overflow-wrap: anywhere; }
.sa-chat-meta { margin: 0; font-size: var(--sa-fs-meta, 12px); color: var(--sa-label-tertiary); }
.sa-chat-reply { min-width: 0; font-size: var(--sa-fs-body, 13px); line-height: 1.65;
  color: var(--dsw-alias-label-primary); }
.sa-chat-input { display: flex; gap: var(--sa-sp-8, 8px); align-items: flex-end; padding: var(--sa-sp-8, 8px);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-lg, 12px); background: var(--sa-surface, transparent); }
/* The composer's own box is the control: it takes the focus ring as a whole, since the textarea inside has neither a
   border nor an outline of its own (review P1 — an invisible focus stop is a WCAG 2.4.7 failure). */
.sa-chat-input:focus-within { outline: var(--sa-focus); outline-offset: 1px; }
.sa-chat-text { flex: 1 1 auto; min-height: 44px; max-height: 200px; resize: vertical; border: 0; outline: none;
  background: none; color: var(--dsw-alias-label-primary); font: inherit; line-height: 1.5; }
.sa-chat-text:focus-visible { outline: none; }
.sa-session-terminal-pane { display: flex; flex-direction: column; gap: var(--sa-sp-8, 8px); flex: 1 1 auto;
  min-height: 0; }
.sa-session-terminal-bar { display: flex; justify-content: flex-end; }
.sa-session-terminal-pane > .sa-terminal { flex: 1 1 auto; min-height: 320px; }
@container (max-width: 900px) {
  .sa-sessions { grid-template-columns: minmax(0, 1fr); height: auto; }
  .sa-sessions-list { border-right: 0; }
  .sa-sessions-pane > .sa-terminal { height: 420px; }
  .sa-chat-body { max-height: 60vh; }
}
.sa-toast { position: fixed; left: 50%; bottom: var(--sa-sp-24, 24px); transform: translateX(-50%); z-index: 1200;
  display: flex; align-items: center; gap: var(--sa-sp-8, 8px); pointer-events: none;
  max-width: min(560px, calc(100vw - var(--sa-sp-32, 32px) * 2)); padding: var(--sa-sp-8, 8px) var(--sa-sp-16, 16px);
  border-radius: var(--sa-r-md, 8px);
  /* One paired inverse surface: dark ink on the light base (and light ink on the dark base) stays AA in both themes. */
  background: var(--dsw-alias-toast-bg, var(--dsw-alias-label-primary));
  color: var(--dsw-alias-toast-label, var(--dsw-alias-bg-base)); box-shadow: var(--dsw-elevation-prominent);
  font-size: var(--sa-fs-body, 13px); line-height: 1.5; overflow-wrap: anywhere; }
.sa-toast svg { flex: none; }
.sa-info { position: relative; display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; padding: 0;
  border: 0; background: none; color: var(--sa-label-tertiary); cursor: help; }
/* Same trick as the chip remove: 16px icon, 24px target. */
.sa-info::before { content: ''; position: absolute; left: 50%; top: 50%; width: 24px; height: 24px;
  transform: translate(-50%, -50%); }
.sa-info:hover, .sa-info:focus-visible { color: var(--dsw-alias-label-secondary); }
.sa-info:focus-visible { outline: var(--sa-focus); outline-offset: 2px; border-radius: var(--sa-r-sm); }
.sa-info-warn { color: var(--sa-warn-text); }
.sa-tooltip { position: fixed; z-index: 1100; width: max-content; max-width: min(320px, calc(100vw - var(--sa-sp-24, 24px)));
  padding: var(--sa-sp-4, 4px) var(--sa-sp-8, 8px); border-radius: var(--sa-r-sm, 4px);
  background: var(--dsw-alias-tooltip-bg, var(--dsw-alias-bg-overlay));
  color: var(--dsw-alias-tooltip-label, var(--dsw-alias-label-primary-foreground));
  font-size: var(--sa-fs-meta, 12px); line-height: 1.4; overflow-wrap: break-word; pointer-events: none;
  box-shadow: var(--dsw-elevation-prominent); }

/* Pulse/ledger key-values keep label and value on one line on medium widths: the generic .sa-kv stacks at 960,
   which turned the five-row pulse into a tall column of label/value pairs. */
.sa-kv.sa-kv-inline { flex-direction: row; flex-wrap: wrap; gap: 0 var(--sa-sp-16); border-top: 0; }
.sa-kv.sa-kv-inline .kv-row { flex: 1 1 220px; border-bottom: 0; gap: var(--sa-sp-8); }
.sa-kv.sa-kv-inline dt { width: auto; }
@container (max-width: 600px) { .sa-kv.sa-kv-inline .kv-row { flex-basis: 100%; } }

/* ---------- overview shift brief (2026-11-06): two columns when the PANEL is >=960 wide, one below ---------- */
.sa-brief-grid { display: flex; flex-direction: column; gap: var(--sa-sp-24); min-width: 0; }
.sa-brief-col { display: flex; flex-direction: column; gap: var(--sa-sp-24); min-width: 0; }
/* Two columns when the PANEL is wide enough, not when the viewport is: the DSH sidebar/right rail decide the usable
   width, and a viewport breakpoint produced two ~300px columns at 1024–1180 with the sidebar open. */
@container (min-width: 960px) {
  /* Keep the settings rail and its form as one centered unit instead of leaving a 400px dead column on the right. */
  .sa-settings { grid-template-columns: 140px minmax(0, 640px); justify-content: center; }
  /* The left brief carries the funnel + run-quality, the right one the pulse; give the working column more room. */
  .sa-brief-grid { display: grid; grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr);
    gap: var(--sa-sp-32); align-items: start; }
}
/* 过滤 is a branch of 到达, not a funnel stage: it hangs under the step row as a quiet annotation. */
.sa-funnel-branch { align-self: center; font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--sa-label-tertiary);
  white-space: nowrap; }
.sa-ledger-title { margin: 0; font-size: var(--sa-fs-meta); line-height: 1.4; color: var(--dsw-alias-label-secondary); }
.sa-ledger { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sa-sp-4) var(--sa-sp-8); }
.sa-ledger .sa-tag { font-variant-numeric: tabular-nums; }

/* ---------- markdown fenced code (ticket bodies / worker reports) ---------- */
.sa-md-code { display: flex; flex-direction: column; min-width: 0; border: 0.5px solid var(--sa-line);
  border-radius: var(--sa-r-sm); background: var(--dsw-alias-bg-layer-2, transparent); }
.sa-md-code-head { display: flex; align-items: center; gap: var(--sa-sp-8); min-height: var(--sa-size-32);
  padding: 0 var(--sa-sp-8); border-bottom: 0.5px solid var(--sa-line); }
.sa-md-code-lang { flex: 1; min-width: 0; font-size: var(--sa-fs-caption); line-height: 1.4;
  color: var(--sa-label-tertiary); text-transform: lowercase; }
.sa-md-pre { margin: 0; padding: var(--sa-sp-8) var(--sa-sp-12); max-height: 320px; overflow: auto;
  font-family: var(--ds-font-family-code, Menlo, monospace); font-size: var(--sa-fs-meta); line-height: 1.5;
  white-space: pre; color: var(--dsw-alias-label-primary); }

/* ---------- settings group heading (each group's H2 mirrors its left-nav label) ---------- */
.sa-settings-title { margin: 0; font-size: var(--sa-fs-title); line-height: 1.35; font-weight: 600;
  color: var(--dsw-alias-label-primary); }

/* ---------- motion ---------- */
@keyframes sa-spin { to { transform: rotate(360deg); } }
@keyframes sa-modal-in { from { opacity: 0; transform: translateY(4px); } }
@media (prefers-reduced-motion: reduce) {
  .sa-spin, .sa-modal { animation: none; }
  .sa-switch-track, .sa-switch-thumb { transition: none; }
}

/* ---------- utilities ---------- */
/* Announced by screen readers, invisible on screen: used for copy confirmations and other live-region results. */
.sa-sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden;
  clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; border: 0; }
/* Touch targets: no double-tap zoom delay and no grey tap flash on the panel's own controls. */
.sa-btn, .sa-icon-btn, .sa-tab, .sa-segment, .sa-menu-item, .sa-menu-picker, .sa-detail-jump, .sa-row-openable,
.sa-textlink, .sa-switch-track, .sa-switch-row { touch-action: manipulation; -webkit-tap-highlight-color: transparent; }
/* Headlines wrap on phrase boundaries instead of leaving one orphan word on the last line. */
.sa-title, .sa-section-title, .sa-page-head-title, .sa-card-title, .sa-empty-title, .sa-error-state-title,
.sa-modal-header h2, .sa-setup-title { text-wrap: balance; }

/* ---------- narrow (≤960 container): single column, tighter page padding ---------- */
@container (max-width: 960px) {
  .sa-page > .sa-column { padding: 0 var(--sa-sp-16); }
  .sa-topbar { padding-top: var(--sa-sp-32); gap: var(--sa-sp-16); }
  .sa-scroll { padding: 0 0 var(--sa-sp-16); }
  .sa-main { padding-top: var(--sa-sp-16); }
  .sa-panes, .sa-settings { grid-template-columns: minmax(0, 1fr); gap: var(--sa-sp-16); }
  /* Settings becomes a horizontal, scrollable tab row instead of a 260px vertical list above the form. */
  .sa-settings-nav { flex-direction: row; align-items: center; gap: 0; overflow-x: auto;
    border-bottom: 0.5px solid var(--sa-line); padding-bottom: var(--sa-sp-4); scrollbar-width: thin; }
  .sa-settings-nav .sa-settings-group { width: auto; flex: none; min-height: var(--sa-size-40); padding: 0 var(--sa-sp-12);
    border-left: 0; border-bottom: 2px solid transparent; white-space: nowrap; }
  /* Narrow mode turns the rail into a horizontal tab row; the current row is marked with ink, not the tab brand
     underline, which stays the top-level tab's alone (U-05). */
  .sa-settings-nav .sa-settings-group[aria-current='true'] { border-left-color: transparent;
    border-bottom-color: var(--dsw-alias-label-primary); }
  .sa-settings-nav-sep { display: none; }
  /* The 参考 label used to disappear with the separator, so reference sections looked writable (ui audit B). In the
     horizontal row it becomes a small prefix instead of being hidden. */
  .sa-settings-nav-label { display: inline-flex; align-items: center; flex: none; padding: 0 var(--sa-sp-8);
    font-size: var(--sa-fs-meta); color: var(--sa-label-tertiary); white-space: nowrap; }
  /* The nav chip already names the open group; the H2 right below it read as a second 来源 tab 40 px lower. */
  .sa-settings-title { display: none; }
  .sa-list-bar { gap: var(--sa-sp-8) var(--sa-sp-12); }
  .sa-tabs { gap: var(--sa-sp-16); }
  .sa-page-head-title { font-size: var(--sa-fs-title); }
  .sa-row-actions { margin-left: 0; }
  .sa-empty-action { margin-left: 0; }
}
@container (max-width: 640px) {
  /* Phones: the metadata grid and the two evidence cards become one column; 768 keeps both two-up. */
  .sa-card-grid { grid-template-columns: minmax(0, 1fr); }
  .sa-kv { grid-template-columns: minmax(0, 1fr); gap: var(--sa-sp-4); }
}
@container (max-width: 560px) {
  .sa-list-bar { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--sa-sp-8); }
  .sa-list-actions { margin-left: 0; justify-content: flex-start; }
  /* Phones: the two view switches share a row and the include-ended switch takes the row under them. */
  .sa-viewbar { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: var(--sa-sp-8) var(--sa-sp-12); width: 100%; }
  .sa-viewbar .sa-menu { width: 100%; }
  .sa-viewbar .sa-menu-picker { width: 100%; justify-content: space-between; }
  .sa-control-divider { display: none; }
  .sa-switch-field { grid-column: 1 / -1; }
}
@container (max-width: 560px) {
  /* A Bot row's name and its action list shared one line: the actions (4 controls, ~180 px) left the name ~55 px, so
     generalist broke as gene|rali|st (ui audit B). The actions move under the text instead. */
  .sa-bot-row { flex-direction: column; align-items: stretch; gap: var(--sa-sp-8); }
  /* .sa-row-main carries a 220px flex-basis meant as a *width*; in a column row that becomes a 220px height and left a
     dead band under every Bot description. */
  .sa-bot-row > .sa-row-main { flex: 0 1 auto; }
  .sa-bot-row .sa-row-meta, .sa-bot-row > .sa-row-actions { margin-left: 0; justify-content: flex-start; }
  .sa-bot-row-desc { margin-left: 0; }
  /* Path-prefixed titles truncated to the same prefix (完成/Users/mlamp/.../agent-acce…) and hid the only part that
     told four rows apart. Two lines keep the discriminating tail. */
  .sa-row-title .sa-ellipsis { white-space: normal; overflow: hidden; display: -webkit-box;
    -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
  /* The execution row's status glyph is a flex sibling of a content-sized button; when the button's min-content is the
     whole title it wrapped alone and orphaned the glyph on its own line. A zero flex-basis lets the column shrink. */
  .sa-exec-queue .sa-row .sa-row-open, .sa-exec-queue .sa-row .sa-row-main { flex-basis: 0; }
  .sa-exec-queue .sa-row-evidence { padding-left: 0; }
  /* A Section action used to wrap alone under its title (the Eval refresh button at 28×28 on its own row). Keep the
     title row one line and let the title ellipsise instead. */
  .sa-section-title { flex-wrap: nowrap; }
  .sa-section-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sa-section-action { flex: none; }
}
@container (max-width: 560px) {
  /* A Ticket head splintered into four ragged bands (title, 查看验收 + 打开 MR, a lone overflow button, then 仓库:
     alone). One left-aligned action band, and the meta line flows under it. */
  .sa-page-head-main { flex-wrap: wrap; gap: var(--sa-sp-8); }
  .sa-page-head-actions { flex: 1 1 100%; justify-content: flex-start; }
  .sa-page-head-meta { flex: 1 1 100%; }
}
@container (max-width: 480px) {
  .sa-settings-nav .sa-settings-group { min-height: 40px; }
  /* A native select cannot ellipsise: give it the full row so a long repository name is not cut to "DSH Superagent Par". */
  .sa-settings select, .sa-settings .sa-field select { width: 100%; max-width: 100%; }
}
@container (max-width: 600px) {
  .sa-head-tools > .sa-icon-btn { display: none; }
  /* The overflow trigger belongs to the title row: in the tools flow it landed after the full-width status line and
     read as an orphan "…" on its own row. The title row takes the full width here, so the status and the four hidden
     icons always wrap to a second row and the menu sits at the title's right edge without covering the status text. */
  .sa-head-title { flex: 1 0 100%; }
  .sa-mobile-tools { display: inline-flex; margin-left: auto; align-self: center; }
  .sa-mobile-tools .sa-icon-btn, .sa-mobile-tools .sa-menu-trigger { width: 40px; height: 40px; }
  /* Keep the status text out of the trigger column: the 40px touch target plus a 4px buffer. The trigger already
     lives on the title row (flex: 1 0 100% above); this reserve makes the separation hold even if the status line
     and the tools ever share a row again, so the hit area can never sit on the status time. */
  .sa-head-tools { padding-right: calc(40px + var(--sa-sp-4)); }
  .sa-tabs .sa-tab { min-height: 40px; }
  /* Seven tabs do not fit 390px: the row used to clip the last one to half a glyph with no scroll affordance. A 4-column
     grid keeps every destination visible and balances the rows (4+3); plain wrapping left 设置 alone on the second row,
     where it read as a section heading (ui review A-07, round two). */
  .sa-tabs { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 0 var(--sa-sp-8); overflow-x: visible; }
  .sa-tabs .sa-tab { justify-content: center; padding: 0 var(--sa-sp-4); }
  .sa-filter-toggle.sa-textlink { display: inline-flex; align-items: center; gap: var(--sa-sp-4); }
  .sa-filter-extra { display: none; }
  .sa-filter-extra[data-open='true'] { display: flex; flex-wrap: wrap; gap: var(--sa-sp-8); width: 100%; }
}
@container (max-width: 760px) {
  /* Once the recent-run line wraps under the load bar it is a leading label, not a right-aligned caption. */
  .sa-executor-recent { justify-content: flex-start; margin-left: 0; }
}

/* ── Goal cockpit (§13.4) ────────────────────────────────────────────────────────────────────────────────────────
   Rail + goal sheet. Built on the existing type/space tokens; no new fonts, no new colours beyond the state aliases. */
.sa-cockpit-page { display: flex; flex-direction: column; gap: var(--sa-sp-16); min-width: 0; }

/* 目标表 + 详情抽屉（direction contract FIRST VIEWPORT）：表是主视图，详情进右侧抽屉；选中行 2px 蓝线。
   行是 button，表头与行共用一套网格列。 */
.sa-ck2-shell { display: flex; align-items: flex-start; gap: 0; min-width: 0; }
.sa-ck2 { flex: 1 1 auto; min-width: 0; width: 100%; container: sa-goals / inline-size;
  display: flex; flex-direction: column; gap: var(--sa-sp-8); }
.sa-ck2-bar { display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; }
.sa-ck2-bar-title { flex: none; font-size: var(--sa-fs-caption); color: var(--sa-ink-3); letter-spacing: 0.02em; }
.sa-ck2-chips { display: flex; align-items: center; gap: var(--sa-sp-4); flex-wrap: wrap; }
.sa-ck2-chip { display: inline-flex; align-items: center; gap: var(--sa-sp-4); height: var(--sa-size-24);
  padding: 0 var(--sa-sp-8); border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-pill);
  background: var(--sa-surface); color: var(--sa-ink-2); font: inherit; font-size: var(--sa-fs-caption); cursor: pointer; }
.sa-ck2-chip:hover { background: var(--sa-hover); color: var(--sa-ink); }
.sa-ck2-chip[aria-selected='true'] { background: var(--sa-ink); border-color: var(--sa-ink); color: var(--sa-surface); }
.sa-ck2-chip:focus-visible { outline: var(--sa-focus); outline-offset: 2px; }
.sa-ck2-chip-count { font-size: var(--sa-fs-caption); }
.sa-ck2-meta { margin-left: auto; font-size: var(--sa-fs-caption); color: var(--sa-ink-3); }
/* UI-01/UI-02「需要你」工作台：按目标分组的待办项，点开直达对应目标/工单；平面、0.5px 描边、与目标表同宽。 */
.sa-ck-autonomy { display: flex; flex-direction: column; gap: var(--sa-sp-4); padding: var(--sa-sp-8) var(--sa-sp-12);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); background: var(--sa-fill-subtle); }
.sa-ck-autonomy-head { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8); }
.sa-ck-autonomy-head .sa-btn { margin-left: auto; }
.sa-ck-autonomy[data-autonomy='on'] { border-color: color-mix(in srgb, var(--dsw-alias-state-info-primary, var(--sa-line)) 45%, var(--sa-line)); }
.sa-ck-autonomy-card { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8); padding: var(--sa-sp-8) var(--sa-sp-12);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); }
.sa-ck-autonomy-card .sa-hint { flex: 1 1 220px; min-width: 0; }
.sa-preflight { display: flex; flex-direction: column; gap: var(--sa-sp-4); padding: var(--sa-sp-8) var(--sa-sp-12);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); }
.sa-preflight-row { display: flex; align-items: flex-start; gap: var(--sa-sp-8); font-size: var(--sa-fs-meta);
  line-height: 1.45; color: var(--sa-ink-2); }
.sa-preflight-row .sa-icon { flex: none; }
.sa-preflight-row.is-ok .sa-icon { color: var(--sa-ink-3); }
.sa-preflight-row.is-warn { color: var(--sa-warn-text); }
.sa-preflight-row.is-block { color: var(--sa-danger-text); font-weight: 500; }
.sa-needs { display: flex; flex-direction: column; border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md);
  background: var(--sa-surface); overflow: hidden; }
.sa-needs-head { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8);
  padding: var(--sa-sp-8) var(--sa-sp-12); background: var(--sa-fill-subtle); border-bottom: 0.5px solid var(--sa-line); }
.sa-needs-title { font-size: var(--sa-fs-meta); font-weight: 600; color: var(--sa-ink); }
.sa-needs-hint { flex: 1 1 200px; min-width: 0; }
.sa-needs-error { display: flex; align-items: center; justify-content: space-between; gap: var(--sa-sp-8);
  padding: var(--sa-sp-8) var(--sa-sp-12); color: var(--sa-warn-text); font-size: var(--sa-fs-meta);
  border-bottom: 0.5px solid var(--sa-line); }
.sa-needs-group + .sa-needs-group { border-top: 0.5px solid var(--sa-line); }
.sa-needs-group-head { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8);
  padding: var(--sa-sp-8) var(--sa-sp-12) var(--sa-sp-4); min-width: 0; }
.sa-needs-group-id { font-size: var(--sa-fs-caption); color: var(--sa-ink-3); }
.sa-needs-group-title { flex: 1 1 160px; min-width: 0; font-size: var(--sa-fs-meta); font-weight: 500;
  color: var(--sa-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-needs-group-count { flex: none; }
.sa-needs-list { list-style: none; margin: 0; padding: 0 0 var(--sa-sp-4); }
.sa-needs-list > li + li { border-top: 0.5px solid var(--sa-line); }
.sa-needs-item { display: flex; align-items: center; gap: var(--sa-sp-12); width: 100%;
  padding: var(--sa-sp-8) var(--sa-sp-12); border: 0; background: none; color: inherit; font: inherit;
  text-align: left; cursor: pointer; }
.sa-needs-item:hover { background: var(--sa-hover); }
.sa-needs-item:focus-visible { outline: var(--sa-focus); outline-offset: -2px; }
.sa-needs-item-main { display: flex; flex-direction: column; gap: var(--sa-sp-4); flex: 1 1 auto; min-width: 0; }
.sa-needs-item-top { display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8); min-width: 0; }
.sa-needs-kind { flex: none; font-size: var(--sa-fs-caption); line-height: 1.4; color: var(--sa-ink-3); }
.sa-needs-item-title { min-width: 0; font-size: var(--sa-fs-body); line-height: 1.5; font-weight: 500;
  color: var(--sa-ink); overflow-wrap: anywhere; }
.sa-needs-item-meta { display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8);
  font-size: var(--sa-fs-caption); line-height: 1.4; color: var(--sa-ink-3); min-width: 0; }
.sa-needs-scope { flex: none; font-size: var(--sa-fs-caption); }
.sa-needs-scope[data-scope='goal'] { color: var(--sa-warn-text); }
.sa-needs-scope[data-scope='node'] { color: var(--sa-info-text); }
.sa-needs-detail { min-width: 0; overflow-wrap: anywhere; }
.sa-needs-since { flex: none; }
.sa-needs-action { flex: none; font-size: var(--sa-fs-meta); color: var(--sa-link-text); }
.sa-needs-basis { padding: var(--sa-sp-4) var(--sa-sp-12); margin: 0; border-bottom: 0.5px solid var(--sa-line); }
.sa-needs-row { display: flex; align-items: stretch; min-width: 0; }
.sa-needs-row .sa-needs-item { flex: 1 1 auto; min-width: 0; }
.sa-needs-row[data-pinned='true'] { background: var(--sa-fill-selected); }
.sa-needs-pinned-tag, .sa-needs-pin { flex: none; font-size: var(--sa-fs-caption); }
.sa-needs-pinned-tag { color: var(--sa-link-text); }
.sa-needs-impact { flex: none; font-size: var(--sa-fs-caption); color: var(--sa-ink-2); }
.sa-needs-impact[data-impact='0'] { color: var(--sa-danger-text); }
.sa-needs-impact[data-impact='1'] { color: var(--sa-warn-text); }
.sa-needs-impact[data-impact='2'] { color: var(--sa-info-text); }
.sa-needs-pin { border: 0; border-left: 0.5px solid var(--sa-line); background: transparent; color: var(--sa-ink-2);
  font: inherit; padding: var(--sa-sp-8) var(--sa-sp-12); cursor: pointer; white-space: nowrap; }
.sa-needs-pin:hover:not(:disabled) { background: var(--sa-hover); color: var(--sa-ink); }
.sa-needs-pin:focus-visible { outline: var(--sa-focus); outline-offset: -2px; }
.sa-needs-pin[aria-pressed='true'] { color: var(--sa-link-text); font-weight: 600; }
.sa-needs-pin:disabled { opacity: 0.4; cursor: default; }
.sa-reminders { display: flex; flex-direction: column; border-top: 0.5px solid var(--sa-line); }
.sa-reminders-head { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8);
  padding: var(--sa-sp-8) var(--sa-sp-12); background: var(--sa-fill-subtle); border-bottom: 0.5px solid var(--sa-line); }
.sa-reminders-note { flex: 1 1 220px; min-width: 0; }
.sa-reminder { padding: var(--sa-sp-8) var(--sa-sp-12); display: flex; flex-direction: column; gap: var(--sa-sp-8); min-width: 0; }
.sa-reminder + .sa-reminder { border-top: 0.5px solid var(--sa-line); }
.sa-reminder-head { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8); min-width: 0; }
.sa-reminder-title { font-size: var(--sa-fs-meta); font-weight: 600; color: var(--sa-ink); min-width: 0; overflow-wrap: anywhere; }
.sa-reminder-actions { margin-left: auto; display: flex; flex-wrap: wrap; gap: var(--sa-sp-4); }
.sa-reminder-decisions { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--sa-sp-4); }
.sa-reminder-decision { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8); min-width: 0; }
.sa-reminder-decision-main { display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8);
  flex: 1 1 180px; min-width: 0; }
.sa-reminder-status { flex: none; font-size: var(--sa-fs-caption); color: var(--sa-ink-2); }
.sa-reminder-status[data-status='pending'] { color: var(--sa-warn-text); }
.sa-reminder-status[data-status='resolved'] { color: var(--sa-info-text); }
.sa-reminder-status[data-status='expired'] { color: var(--sa-ink-3); }
.sa-reminder-open { flex: none; border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); background: transparent;
  color: var(--sa-link-text); font: inherit; font-size: var(--sa-fs-caption); padding: var(--sa-sp-4) var(--sa-sp-8); cursor: pointer; }
.sa-reminder-open:hover { background: var(--sa-hover); }
.sa-reminder-open:focus-visible { outline: var(--sa-focus); outline-offset: 2px; }
.sa-ck2-grid { border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); background: var(--sa-surface); overflow: hidden; }
.sa-ck2-head, .sa-ck2-row { display: grid; grid-template-columns: minmax(0, 2.2fr) 104px 152px 88px 104px 56px;
  align-items: center; gap: var(--sa-sp-12); padding: var(--sa-sp-8) var(--sa-sp-12); }
.sa-ck2-head { background: var(--sa-fill-subtle); border-bottom: 0.5px solid var(--sa-line);
  font-size: var(--sa-fs-caption); color: var(--sa-ink-3); letter-spacing: 0.02em; }
.sa-ck2-head-num { text-align: right; }
.sa-ck2-row { width: 100%; border: 0; border-bottom: 0.5px solid var(--sa-line); background: none; color: inherit;
  text-align: left; cursor: pointer; }
.sa-ck2-row:last-child { border-bottom: 0; }
.sa-ck2-row:hover { background: var(--sa-hover); }
.sa-ck2-row[aria-current='true'] { background: var(--sa-fill-selected); }
.sa-ck2-row:focus-visible { outline: var(--sa-focus); outline-offset: -2px; }
.sa-ck2-main { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-ck2-title { font-size: var(--sa-fs-body); font-weight: 500; line-height: 1.4;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-ck2-sub { font-size: var(--sa-fs-caption); color: var(--sa-ink-3);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sa-ck2-ac { display: inline-flex; align-items: center; gap: var(--sa-sp-8); font-size: var(--sa-fs-caption);
  color: var(--sa-ink-3); }
.sa-ck2-ac-track { flex: 0 1 112px; min-width: 24px; height: 2px; border-radius: 0; background: var(--sa-line); overflow: hidden; }
.sa-ck2-ac > .sa-mono { flex: none; white-space: nowrap; }
.sa-ck2-ac-track > i { display: block; height: 100%; background: var(--dsw-alias-brand-primary, #3B6FE0); }
.sa-ck2-ticket, .sa-ck2-owner { font-size: var(--sa-fs-caption); color: var(--sa-ink-2); min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-ck2-state { display: flex; align-items: center; gap: var(--sa-sp-4); min-width: 0; flex-wrap: wrap; }
.sa-ck2-phase { font-size: var(--sa-fs-caption); color: var(--sa-ink-3); }
.sa-ck2-stall { font-size: var(--sa-fs-caption); color: var(--sa-warn-text); }
.sa-ck2-when { font-size: var(--sa-fs-caption); color: var(--sa-ink-3); white-space: nowrap; }
.sa-ck2-todo { text-align: right; font-size: var(--sa-fs-caption); color: var(--sa-ink-2); }
.sa-ck2-empty { padding: var(--sa-sp-24) var(--sa-sp-16); text-align: center; }
.sa-ck2-unlinked { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-ck2-unlinked-hint { margin: 0; }
.sa-ck2-unlinked-list { border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); background: var(--sa-surface); overflow: hidden; }
.sa-ck2-unlinked-row { display: grid; grid-template-columns: minmax(0, 1fr) 152px 104px; align-items: center;
  gap: var(--sa-sp-12); padding: var(--sa-sp-8) var(--sa-sp-12); width: 100%; border: 0;
  border-bottom: 0.5px solid var(--sa-line); background: none; color: inherit; text-align: left; cursor: pointer; }
.sa-ck2-unlinked-row:last-child { border-bottom: 0; }
.sa-ck2-unlinked-row:hover { background: var(--sa-hover); }
.sa-ck2-unlinked-row:focus-visible { outline: var(--sa-focus); outline-offset: -2px; }
.sa-ck2-drawer { flex: 0 0 clamp(380px, 32vw, 480px); min-width: 0; margin-left: var(--sa-sp-16);
  border-left: 0.5px solid var(--sa-line); padding-left: var(--sa-sp-16); }
.sa-ck2-drawer-body { padding-top: var(--sa-sp-8); }
.sa-ck-dark { min-width: 0; }
@container sa-goals (max-width: 980px) {
  .sa-ck2-head, .sa-ck2-row { grid-template-columns: minmax(0, 1.8fr) 96px 128px 64px; }
  .sa-ck2-unlinked-row { grid-template-columns: minmax(0, 1fr) 128px; }
  .sa-ck2-unlinked-row .sa-ck2-when { display: none; }
  .sa-ck2-owner, .sa-ck2-when,
  .sa-ck2-head > :nth-child(4), .sa-ck2-head > :nth-child(5) { display: none; }
}
@container sa-goals (max-width: 560px) {
  .sa-ck2-head, .sa-ck2-row { grid-template-columns: minmax(0, 1fr) 104px; }
  .sa-ck2-unlinked-row { grid-template-columns: minmax(0, 1fr) 104px; }
  .sa-ck2-ticket, .sa-ck2-todo,
  .sa-ck2-head > :nth-child(2), .sa-ck2-head > :nth-child(6) { display: none; }
  .sa-needs-item { flex-direction: column; align-items: stretch; gap: var(--sa-sp-4); }
  .sa-needs-action { align-self: flex-start; }
  .sa-needs-row { flex-direction: column; }
  .sa-needs-pin { border-left: 0; border-top: 0.5px solid var(--sa-line); align-self: flex-start; }
}
@container (max-width: 720px) {
  .sa-ck2-shell { flex-direction: column; }
  .sa-ck2-drawer { flex: 1 1 auto; width: 100%; margin-left: 0; border-left: 0; padding-left: 0; border-top: 0.5px solid var(--sa-line); }
}
/* The prototype's base typography lives on its body rule, which the sync script deliberately does not carry (it
   copies component rules). Without this the sheet inherits the host's text colour instead of the prototype text one,
   and a computed-style comparison reports every text block as "not the prototype's number". */
.sa-proto { color: var(--text); font-family: var(--sans); font-size: var(--fs-body); line-height: 1.5; }
/* UI-04: theme selection belongs to DSH, independently of the operating system's media preference.
   Resolve prototype colors to Host aliases in both themes; a media-only override leaves manual dark mode unreadable. */
  /* Specificity, not order: the prototype stylesheet ships .sa-proto{--bg:#fff;…} and the panel injects it after this
     one, so an equal-specificity dark block lost and the sheet stayed a white page on a dark host. .sa-proto.sa-proto
     out-ranks it while leaving the light rendering byte-identical. */
  .sa-proto.sa-proto {
    --bg: var(--dsw-alias-bg-base);
    --rail: var(--dsw-alias-bg-layer-1);
    --layer-1: var(--dsw-alias-bg-layer-1);
    --layer-2: var(--dsw-alias-bg-layer-2);
    --ink: var(--dsw-alias-label-primary);
    --text: var(--dsw-alias-label-primary);
    --text-2: var(--dsw-alias-label-secondary);
    --text-3: var(--sa-label-tertiary);
    --line: color-mix(in oklab, var(--dsw-alias-label-primary) 16%, transparent);
    --line-strong: color-mix(in oklab, var(--dsw-alias-label-primary) 28%, transparent);
    --brand: var(--dsw-alias-label-primary);
    --info: var(--dsw-alias-brand-primary);
    --link: var(--sa-link-text);
    --focus: var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));
    --success: var(--dsw-alias-state-success-primary);
    --warn: var(--dsw-alias-state-warn-primary);
    --error: var(--dsw-alias-state-error-primary);
  }
  /* The prototype paints "ink" fills (primary buttons, avatars, step dots) with white text. Under dark the ink fill itself is near white, so the text has to become the page
     background instead — otherwise white sits on white. */
  .sa-proto.sa-proto .btn-primary,
  .sa-proto.sa-proto .btn-danger,
  .sa-proto.sa-proto .node-avatar,
  .sa-proto.sa-proto .bot-mini,
  .sa-proto.sa-proto .spec-step.is-done .spec-step-no,
  .sa-proto.sa-proto .spec-step.is-doing .spec-step-no { color: var(--dsw-alias-bg-base); }

.sa-cockpit { display: grid; grid-template-columns: 248px minmax(0, 1fr); gap: 0; align-items: start; min-width: 0; }
/* The prototype narrows its rail below 1360/1180 (its app grid); the cockpit has its own grid, so mirror the numbers. */
@media (max-width: 1360px) { .sa-cockpit { grid-template-columns: 224px minmax(0, 1fr); } }
@media (max-width: 1180px) { .sa-cockpit { grid-template-columns: 208px minmax(0, 1fr); } }
/* The cockpit's empty page is the prototype's empty-wrap (mark / h2 / p / empty-steps / empty-actions); only the
   icon colour and the step chips need a local touch, everything else comes from the prototype rules. */
.sa-ck-empty { padding-top: var(--sa-sp-32); }
.sa-ck-empty-mark { color: var(--sa-label-tertiary); }
.sa-ck-empty-title { letter-spacing: -0.01em; }
.sa-ck-empty-step small { color: var(--sa-label-tertiary); }
.sa-ck-rail { position: sticky; top: var(--sa-sticky-top); align-self: start; min-width: 0;
  max-height: calc(100dvh - var(--sa-sticky-top) - var(--sa-sp-24)); overflow-y: auto; overscroll-behavior: contain; }
/* The three rail tabs sit inside 248px; the shared tab control is sized for a page header, so it tightens up here. */
.sa-ck-rail .sa-tabs { gap: var(--sa-sp-4); flex-wrap: nowrap; }
.sa-ck-rail .sa-tab { font-size: var(--sa-fs-caption); padding: 0 var(--sa-sp-8); }

.sa-ck-rail-head { display: flex; align-items: center; justify-content: space-between; gap: var(--sa-sp-8); }
.sa-ck-rail-head .sa-count { margin-left: auto; }
.sa-ck-rail-reset { flex: none; }
.sa-ck-rail-title { font-size: var(--sa-fs-title); font-weight: 600; }
.sa-ck-goals { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-ck-goal { display: flex; flex-direction: column; gap: var(--sa-sp-4); width: 100%; padding: var(--sa-sp-8) var(--sa-sp-12);
  border: 0.5px solid transparent; border-radius: var(--sa-r-md); background: transparent; color: inherit;
  font: inherit; text-align: left; cursor: pointer; min-width: 0; }
.sa-ck-goal:hover { background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 5%, transparent)); }
.sa-ck-goal[aria-current='true'] { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, transparent); }
.sa-ck-goal:focus-visible { outline: var(--sa-focus); outline-offset: 1px; }
.sa-ck-goal-top { display: flex; align-items: center; gap: var(--sa-sp-4); min-width: 0; }
.sa-ck-goal-top .sa-mono { font-size: var(--sa-fs-meta); color: var(--sa-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-ck-goal-top .sa-tag { margin-left: auto; }
.sa-ck-goal-title { font-size: var(--sa-fs-body); line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2;
  -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }
.sa-ck-goal-meta { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-4); font-size: var(--sa-fs-caption); color: var(--sa-label-tertiary); }
.sa-ck-goal-state { font-size: var(--sa-fs-caption); color: var(--sa-label-tertiary); font-variant-numeric: tabular-nums; }
.sa-ck-goal-foot { display: flex; align-items: center; gap: var(--sa-sp-8); }
.sa-ck-goal-ac { font-size: var(--sa-fs-caption); color: var(--sa-label-tertiary); font-variant-numeric: tabular-nums; flex: none; }
.sa-ck-bar { height: 4px; border-radius: var(--sa-r-pill); overflow: hidden; flex: 1; min-width: 24px;
  background: color-mix(in srgb, currentColor 12%, transparent); }
.sa-ck-bar > span { display: block; height: 100%; border-radius: inherit; background: var(--dsw-alias-state-success-primary); transition: width 0.2s ease; }
.sa-ck-body { min-width: 0; }
.sa-ck-main { display: flex; flex-direction: column; gap: var(--sa-sp-24); min-width: 0; }

.sa-ck-head { display: flex; flex-direction: column; gap: var(--sa-sp-8); min-width: 0; }
.sa-ck-idline { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8); font-size: var(--sa-fs-meta); }
.sa-ck-last { margin-left: auto; color: var(--sa-label-tertiary); font-size: var(--sa-fs-caption); }
/* UI-03: stalled is a warning state, not another timestamp — it has to stand beside「最后活动」/「读取于」. */
.sa-ck-stall { color: var(--sa-warn-text); font-size: var(--sa-fs-caption); }
.sa-ck-title-row { display: flex; flex-direction: column; align-items: stretch; gap: var(--sa-sp-8); }
.sa-ck-title-row .sa-ck-head-actions { margin-top: 0; }
.sa-ck-title { margin: 0; min-width: 0; width: 100%; font-size: var(--sa-fs-page); line-height: 1.3; font-weight: 600;
  overflow-wrap: anywhere; }
/* Specificity, not order: prototype-css ships .sa-proto .page-title{flex:1;min-width:0} after this file and the heading
   carries both classes. The title now owns the full row and the actions sit on their own row below (AC-FIX-LAYOUT-01). */
.sa-proto .sa-ck-title-row .sa-ck-title { flex: 0 0 auto; min-width: 0; width: 100%; }
.sa-ck-head-actions { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8); }
.sa-ck-meta { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8); min-width: 0; }
.sa-ck-next { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--sa-sp-8); padding: var(--sa-sp-8) var(--sa-sp-12);
  border-radius: var(--sa-r-md); background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 5%, transparent));
  font-size: var(--sa-fs-body); line-height: 1.5; }
.sa-ck-next-main { display: flex; align-items: baseline; gap: var(--sa-sp-8); flex: 1 1 240px; min-width: 0; }
.sa-ck-next-main span { min-width: 0; overflow-wrap: anywhere; }
.sa-ck-next-label { flex: none; color: var(--sa-label-tertiary); font-size: var(--sa-fs-caption); }
.sa-ck-notify-row { display: flex; align-items: flex-end; flex-wrap: wrap; gap: var(--sa-sp-8); min-width: 0; }
.sa-ck-notify-pick { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: min(260px, 100%); }
.sa-ck-notify-row > .sa-hint { flex: 1 1 220px; min-width: 0; margin: 0 0 var(--sa-sp-4); overflow-wrap: anywhere; }
.sa-ck-comment { display: flex; flex-direction: column; gap: var(--sa-sp-12); min-width: 0; }
.sa-ck-comment-history { min-width: 0; }

.sa-ck-banner { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--sa-sp-16); flex-wrap: wrap;
  padding: var(--sa-sp-12) var(--sa-sp-16); border-radius: var(--sa-r-md); border: 0.5px solid var(--sa-line);
  background: var(--dsw-alias-bg-layer-1, transparent); }
.sa-ck-banner[data-tone='warning'] { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent); }
.sa-ck-banner[data-tone='danger'] { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, transparent); }
.sa-ck-banner-main { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 220px; flex: 1 1 320px; }
.sa-ck-banner-main strong { font-size: var(--sa-fs-body); font-weight: 600; }
.sa-ck-banner-actions { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8); }

.sa-ck-board { display: flex; flex-direction: column; gap: var(--sa-sp-8); }
.sa-ck-board-head { display: flex; align-items: baseline; gap: var(--sa-sp-8); flex-wrap: wrap; }
.sa-ck-board-title { font-weight: 600; }
.sa-ck-board-activity { margin-left: auto; }
.sa-ck-lanes { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: var(--sa-sp-8); align-items: start;
  border-top: 0.5px solid var(--sa-line); padding-top: var(--sa-sp-8); min-width: 0; overflow-x: auto; }
.sa-ck-lane { display: flex; flex-direction: column; gap: var(--sa-sp-8); min-width: 0; padding-top: var(--sa-sp-4); }
.sa-ck-lane[data-current='true'] { border-top: 2px solid var(--dsw-alias-brand-primary); }
.sa-ck-lane[data-tone='ongoing'] .sa-ck-lane-head { color: var(--sa-status-running-text); }
.sa-ck-lane[data-tone='done'] .sa-ck-lane-head { color: var(--sa-status-success-text); }
.sa-ck-lane[data-tone='error'] .sa-ck-lane-head { color: var(--sa-status-error-text); }
.sa-ck-lane[data-tone='warning'] .sa-ck-lane-head { color: var(--sa-status-waiting-text); }
.sa-ck-lane[data-current='true'] .sa-ck-lane-head { color: var(--dsw-alias-brand-primary); font-weight: 600; }
.sa-ck-lane-head { display: flex; align-items: baseline; gap: var(--sa-sp-4); min-width: 0; color: var(--sa-label-tertiary);
  font-size: var(--sa-fs-meta); }
.sa-ck-lane[data-current='true'] .sa-ck-lane-head { color: var(--dsw-alias-brand-primary); font-weight: 600; }
.sa-ck-lane-no { font-size: var(--sa-fs-caption); opacity: 0.55; font-variant-numeric: tabular-nums; }
.sa-ck-lane-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-ck-lane-count { margin-left: auto; font-variant-numeric: tabular-nums; }
.sa-ck-lane-tickets { display: flex; flex-direction: column; gap: var(--sa-sp-8); }
.sa-ck-lane-hint { font-size: var(--sa-fs-caption); }

.sa-ck-evidence { display: flex; flex-direction: column; gap: var(--sa-sp-8); }
.sa-ck-evidence-head { display: flex; align-items: baseline; gap: var(--sa-sp-8); flex-wrap: wrap; }
.sa-ck-evidence-title { font-weight: 600; }
.sa-ck-evidence-total { font-variant-numeric: tabular-nums; font-size: var(--sa-fs-meta); color: var(--dsw-alias-label-secondary); }
.sa-ck-type i { width: 4px; height: 4px; border-radius: 50%; display: inline-block; background: var(--dsw-alias-state-success-primary); }
.sa-ck-type i.contract { background: var(--dsw-alias-state-info-primary); }
.sa-ck-type i.uat { background: var(--dsw-alias-state-warning-primary); }
.sa-ck-type i.manual { background: var(--dsw-alias-state-danger-primary); }
.sa-ck-evidence-legend { margin-left: auto; display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-12); }
.sa-ck-type { display: inline-flex; align-items: center; gap: var(--sa-sp-4); font-size: var(--sa-fs-caption);
  color: var(--sa-label-tertiary); }
.sa-ck-type-label { color: inherit; }
.sa-ck-type-count { font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }
.sa-ck-evidence-bar { display: flex; gap: var(--sa-sp-4); height: var(--sa-sp-8); border-radius: var(--sa-r-pill); overflow: hidden; }
.sa-ck-seg { display: block; min-width: 8px; border-radius: inherit;
  background: color-mix(in srgb, currentColor 10%, transparent); }
.sa-ck-seg-fill { display: block; height: 100%; border-radius: inherit;
  background: var(--dsw-alias-state-success-primary); }
.sa-ck-goal-issues { font-size: var(--sa-fs-caption); color: var(--sa-label-tertiary); margin-left: auto; }
.sa-ck-spec { display: flex; align-items: baseline; gap: var(--sa-sp-8); flex-wrap: wrap; font-size: var(--sa-fs-meta);
  color: var(--sa-label-tertiary); }
.sa-ck-spec-kind { font-size: var(--sa-fs-caption); padding: 0 var(--sa-sp-4); border: 0.5px solid var(--sa-line);
  border-radius: var(--sa-r-sm); }
/* The range dialog warns before an empty scope widens the goal to the whole repository; the prototype's .warn-item
   only paints inside .sa-proto, and a modal is a sibling of that subtree. */
.sa-ck-scope-warn { display: flex; flex-direction: column; gap: var(--sa-sp-4); margin-top: var(--sa-sp-4); }
.sa-ck-scope-warn .warn-item { display: flex; gap: var(--sa-sp-8); align-items: flex-start; padding: var(--sa-sp-8) var(--sa-sp-12);
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent);
  border-radius: var(--sa-r-sm); font-size: var(--sa-fs-meta); line-height: 1.55; color: var(--sa-warn-text); }
.sa-ck-scope-warn .warn-item svg { flex: none;
  margin-block-start: max(0px, calc((1lh - var(--sa-size-16)) / 2)); color: var(--dsw-alias-state-warn-primary); }
.sa-ck-collab { display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; padding: var(--sa-sp-8) var(--sa-sp-12);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); font-size: var(--sa-fs-meta); }
.sa-ck-collab-work { color: var(--sa-label-tertiary); font-size: var(--sa-fs-sm); }
.sa-ck-collab-title { color: var(--sa-label-tertiary); }
.sa-ck-collab-nodes { display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; }
.sa-ck-collab-node { display: inline-flex; align-items: center; gap: var(--sa-sp-4); }
.sa-ck-collab-avatar { display: inline-flex; align-items: center; justify-content: center; width: var(--sa-size-24); height: var(--sa-size-24);
  border-radius: 50%; background: color-mix(in srgb, currentColor 12%, transparent); font-size: var(--sa-fs-caption); }
.sa-ck-goal-collab { display: flex; flex-direction: column; gap: var(--sa-sp-8); padding: var(--sa-sp-8) var(--sa-sp-12); min-width: 0;
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); font-size: var(--sa-fs-meta); }
.sa-ck-goal-collab-head { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8); min-width: 0; }
.sa-ck-goal-collab-title { font-weight: 600; color: var(--sa-label-secondary); }
.sa-ck-goal-collab-id { color: var(--sa-label-tertiary); overflow-wrap: anywhere; }
.sa-ck-goal-collab-open { margin-inline-start: auto; }
.sa-ck-goal-collab-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(220px, 100%), 1fr));
  gap: var(--sa-sp-8) var(--sa-sp-12); margin: 0; min-width: 0; }
.sa-ck-goal-collab-item { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-ck-goal-collab-item dt { color: var(--sa-label-tertiary); font-size: var(--sa-fs-sm); }
.sa-ck-goal-collab-item dd { margin: 0; display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8);
  min-width: 0; overflow-wrap: anywhere; }
.sa-ck-goal-collab-name { overflow-wrap: anywhere; }
.sa-ck-goal-collab-chips { gap: var(--sa-sp-4); }
.sa-ck-goal-collab-times { flex-direction: column; align-items: flex-start; gap: var(--sa-sp-4);
  font-size: var(--sa-fs-sm); color: var(--sa-label-tertiary); font-variant-numeric: tabular-nums; }
.sa-ck-goal-collab-times > span { min-width: 0; overflow-wrap: anywhere; }
.sa-ck-goal-collab-hint { margin: 0; overflow-wrap: anywhere; }
.sa-ck-goal-collab-detail { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(220px, 100%), 1fr));
  gap: var(--sa-sp-8) var(--sa-sp-12); min-width: 0; }
.sa-ck-goal-collab-sub { color: var(--sa-label-tertiary); font-size: var(--sa-fs-sm); }
.sa-ck-goal-collab-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column;
  gap: var(--sa-sp-4); font-size: var(--sa-fs-sm); min-width: 0; }
.sa-ck-goal-collab-list li { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8);
  min-width: 0; overflow-wrap: anywhere; }
.sa-ck-goal-collab .sa-link-button:focus-visible { outline: 2px solid var(--sa-link-text); outline-offset: 2px; border-radius: var(--sa-r-sm); }
.sa-ck-wf { display: flex; flex-direction: column; gap: var(--sa-sp-8); border-top: 0.5px solid var(--sa-line); padding-top: var(--sa-sp-12); }
.sa-ck-wf-rows { display: flex; flex-direction: column; gap: 0; }
.sa-ck-wf-reason { flex: 1 1 200px; min-width: 0; }
.sa-ck-wf-evidence-request { flex: 1 1 100%; min-width: 0; overflow-wrap: anywhere; display: flex; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8); color: var(--sa-label-secondary); }
.sa-ck-manual { display: flex; flex-direction: column; gap: var(--sa-sp-4); border-top: 0.5px solid var(--sa-line); padding-top: var(--sa-sp-8); }
.sa-ck-manual-head { font-size: var(--sa-fs-meta); color: var(--sa-label-tertiary); display: flex; align-items: center; gap: var(--sa-sp-4); }
.sa-ck-wf > .sa-ck-manual-head { flex-wrap: wrap; }
.sa-ck-wf > .sa-ck-manual-head > .sa-ck-evidence-title,
.sa-ck-wf > .sa-ck-manual-head > .sa-tag,
.sa-ck-wf > .sa-ck-manual-head > .sa-btn { flex: none; }
.sa-ck-wf > .sa-ck-manual-head > .sa-mono { flex: 1 1 240px; min-width: 0; overflow-wrap: anywhere; }
.sa-ck-wf > p { overflow-wrap: anywhere; }
.sa-ck-wf-stale { display: flex; flex-direction: column; gap: var(--sa-sp-4); padding: var(--sa-sp-8); border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-8); }
.sa-ck-wf-stale-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--sa-sp-4); }
.sa-ck-wf-stale-item { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sa-sp-4) var(--sa-sp-8); min-width: 0; }
.sa-ck-wrap { overflow-wrap: anywhere; min-width: 0; }
.sa-ck-wf-archive { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-ck-wf-archive-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: var(--sa-fs-meta); }
.sa-ck-wf-archive-table th, .sa-ck-wf-archive-table td { text-align: left; padding: var(--sa-sp-4); border-bottom: 0.5px solid var(--sa-line); vertical-align: top; overflow-wrap: anywhere; }
.sa-ck-wf-archive-table th { color: var(--sa-label-tertiary); font-weight: 500; }
.sa-ck-wf-stale-conflict { display: flex; flex-direction: column; gap: var(--sa-sp-4); padding: var(--sa-sp-8); border: 0.5px solid var(--sa-danger, currentColor); border-radius: var(--sa-r-8); margin-bottom: var(--sa-sp-8); }
.sa-ck-wf-stale-conflict:focus { outline: 2px solid var(--sa-focus, currentColor); outline-offset: 2px; }
/* §7.7 S4：合规卡与探测报告里的长基线/缺口/JSON 在窄屏（390px）换行，不撑出横向滚动。 */
.sa-wrap { min-width: 0; overflow-wrap: anywhere; word-break: break-word; }
.sa-compliance .sa-ck-manual-row { align-items: flex-start; }
.sa-compliance .sa-ck-manual-row > .sa-hint { flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere; }
.sa-compliance .sa-ck-manual-row > .warn-box { flex: 1 1 100%; min-width: 0; max-width: 100%; }
.sa-compliance .sa-ck-manual-row .warn-item span { min-width: 0; overflow-wrap: anywhere; }
.sa-compliance .chip { max-width: 100%; }
.sa-probe-report { display: flex; flex-direction: column; gap: var(--sa-sp-8); min-width: 0; }
.sa-probe-report .sa-field { min-width: 0; }
.sa-probe-report .sa-diff-row { flex-wrap: wrap; min-width: 0; }
.sa-probe-report .sa-diff-row .sa-mono { min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
.sa-probe-report .warn-box { min-width: 0; max-width: 100%; }
.sa-probe-report .warn-item span { min-width: 0; overflow-wrap: anywhere; }
.sa-probe-report .sa-textarea, .sa-modal .sa-textarea.sa-mono { width: 100%; max-width: 100%; box-sizing: border-box; overflow-wrap: anywhere; }
.sa-ck-manual-row { display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; padding: var(--sa-sp-4) 0;
  font-size: var(--sa-fs-meta); }
.sa-ck-manual-title { flex: 1 1 140px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-ck-conditions { display: flex; flex-direction: column; gap: var(--sa-sp-8); min-width: 0; }
.sa-ck-conditions-head { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8); min-width: 0; }
.sa-ck-conditions-head h3 { margin: 0; font-size: var(--sa-fs-sm); font-weight: 600; }
.sa-ck-conditions > .conditions { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: var(--sa-sp-12); min-width: 0; }
.sa-ck-condition { display: grid; grid-template-columns: var(--sa-size-24) minmax(0, 1fr); grid-template-areas: "icon main" "evidence evidence"; align-items: start; gap: var(--sa-sp-8);
  padding: var(--sa-sp-12); border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); background: var(--sa-surface); font-size: var(--sa-fs-meta); min-width: 0; }
.sa-ck-condition-icon { grid-area: icon; width: var(--sa-size-24); height: var(--sa-size-24); border-radius: var(--sa-r-pill); display: grid; place-items: center; flex: none; }
.sa-ck-condition-icon.success { color: var(--success); background: color-mix(in srgb, var(--success) 10%, transparent); }
.sa-ck-condition-icon.warn { color: var(--warn); background: color-mix(in srgb, var(--warn) 11%, transparent); }
.sa-ck-condition-icon.error { color: var(--error); background: color-mix(in srgb, var(--error) 9%, transparent); }
.sa-ck-condition-icon.info { color: var(--info); background: color-mix(in srgb, var(--info) 9%, transparent); }
.sa-ck-condition-main { grid-area: main; display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-ck-condition-top { display: flex; align-items: baseline; justify-content: space-between; gap: var(--sa-sp-8); min-width: 0; flex-wrap: wrap; }
.sa-ck-condition-label { color: var(--dsw-alias-label-primary); font-size: var(--sa-fs-body); font-weight: 500; min-width: 0; white-space: normal; overflow-wrap: anywhere; }
.sa-ck-condition-value { margin-left: auto; font-size: var(--sa-fs-meta); font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; color: var(--text-2); }
.sa-ck-condition-success .sa-ck-condition-value { color: var(--success); }
.sa-ck-condition-warn .sa-ck-condition-value { color: var(--warn); }
.sa-ck-condition-error .sa-ck-condition-value { color: var(--error); }
.sa-ck-condition-detail { font-size: var(--sa-fs-caption); line-height: 1.45; color: var(--text-2); min-width: 0; white-space: normal; overflow-wrap: anywhere; }
.sa-ck-condition-evidence { grid-area: evidence; grid-column: 1 / -1; display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; justify-content: flex-start; font-size: var(--sa-fs-caption); min-width: 0; max-width: 100%; }
.sa-ck-condition-evidence * { min-width: 0; overflow-wrap: anywhere; }
.sa-ck-evidence-more { min-width: 0; max-width: 100%; }
.sa-ck-evidence-more > summary { cursor: pointer; color: var(--sa-label-tertiary); }
.sa-ck-evidence-more[open] > .sa-ck-evidence-items { display: flex; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8); margin-top: var(--sa-sp-4); }
.sa-ck-condition-evidence a { color: var(--sa-link-text); }
.sa-ck-evidence-group { display: inline-flex; align-items: center; gap: var(--sa-sp-4); flex-wrap: wrap; min-width: 0; }
.sa-ck-conditions .sa-ck-evidence-group { display: inline-flex; flex-direction: row; align-items: center; gap: var(--sa-sp-4); }
.sa-ck-conditions .sa-ck-evidence-head { display: inline-flex; align-items: center; justify-content: flex-start; }
.sa-ck-evidence-head { display: inline-flex; align-items: center; min-width: 0; }
.sa-ck-evidence-chip { cursor: help; }
.sa-ck-evidence-items { display: inline-flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; min-width: 0; }

.sa-ck-table-wrap { width: 100%; max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
.sa-ck-table-wrap:focus-visible { outline: var(--sa-focus); outline-offset: 2px; }
.sa-ck-table { width: 100%; border-collapse: collapse; font-size: var(--sa-fs-meta); }
.sa-ck-table tr, tr.sa-ck-manual-row { display: table-row; }
.sa-ck-table td, .sa-ck-table th { display: table-cell; }
.sa-ck-table th { text-align: left; font-size: var(--sa-fs-caption); font-weight: 600; color: var(--sa-label-tertiary);
  padding: var(--sa-sp-4) var(--sa-sp-8); border-bottom: 0.5px solid var(--sa-line); white-space: nowrap; }
.sa-ck-table td { padding: var(--sa-sp-8); border-bottom: 0.5px solid var(--sa-line); vertical-align: top;
  overflow-wrap: anywhere; word-break: break-word; }
.sa-ck-table tbody tr:last-child td { border-bottom: 0; }
.sa-ck-node-table td.sa-ck-node-summary { min-width: 180px; max-width: 420px; white-space: normal; }
.sa-ck-node-table .sa-ck-manual-title { white-space: normal; overflow: visible; text-overflow: clip; overflow-wrap: anywhere; }
.sa-ck-node-summary-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.sa-ck-node-meta { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-ck-node-actions { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8); }
.sa-ck-table tr.is-highlighted td,
.sa-ck-table tr.is-highlighted:focus td { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); }
.sa-ck-table tr.is-highlighted { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.sa-ck-ac-row:focus-visible { outline: var(--sa-focus); outline-offset: -2px; }
.sa-ck-summary-toggle { margin-top: var(--sa-sp-4); }
.sa-ck-rounds { display: flex; flex-wrap: wrap; align-items: start; gap: var(--sa-sp-8) var(--sa-sp-12); min-width: 0; }
.sa-ck-round-facts { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--sa-sp-12); flex: 1 1 auto; min-width: 0; margin: 0; }
.sa-ck-round-facts > div { min-width: 0; overflow-wrap: anywhere; }
.sa-ck-round-facts dt { color: var(--sa-label-tertiary); font-size: var(--sa-fs-meta); }
.sa-ck-round-facts dd { margin: 0; font-weight: 600; font-variant-numeric: tabular-nums; }
.sa-ck-rounds > p { flex-basis: 100%; margin: 0; }
.sa-ck-round-receipt { display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; overflow-wrap: anywhere; }
.sa-ck-round-receipt p { margin: 0; }
.sa-ck-node-table .sa-ck-row-actions { flex-wrap: wrap; max-width: 32ch; }
.sa-ck-retry-note { flex: 0 1 100%; white-space: normal; overflow-wrap: anywhere; }
@container (max-width: 700px) { .sa-ck-round-facts { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@container (max-width: 480px) { .sa-ck-round-facts { grid-template-columns: minmax(0, 1fr); } }

.sa-ck-tickets { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: var(--sa-sp-12); }
.sa-ck-ticket { display: flex; flex-direction: column; gap: var(--sa-sp-4); padding: var(--sa-sp-12); text-align: left;
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); background: transparent; color: inherit;
  font: inherit; cursor: pointer; min-width: 0; }
.sa-ck-ticket:hover { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent); }
.sa-ck-ticket:focus-visible { outline: var(--sa-focus); outline-offset: 1px; }
.sa-ck-ticket-top { display: flex; align-items: center; justify-content: space-between; gap: var(--sa-sp-8);
  font-size: var(--sa-fs-caption); min-width: 0; }
.sa-ck-ticket-top .sa-mono { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.sa-ck-ticket-title { font-size: var(--sa-fs-body); line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 3;
  -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }
.sa-ck-ticket-meta { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8); font-size: var(--sa-fs-caption); color: var(--sa-label-tertiary); }
/* Status vs brand: brand marks the current/selected lane; cards and lane heads carry status borders, tints and shapes. */
.sa-ck-ticket[data-group='working'] { border-color: color-mix(in srgb, var(--sa-status-running) 42%, var(--sa-line));
  background: color-mix(in srgb, var(--sa-status-running) 6%, transparent); }
.sa-ck-ticket[data-group='waiting'] { border-color: color-mix(in srgb, var(--sa-status-waiting) 45%, var(--sa-line));
  background: color-mix(in srgb, var(--sa-status-waiting) 7%, transparent); }
.sa-ck-ticket[data-group='failed'] { border-color: color-mix(in srgb, var(--sa-status-error) 45%, var(--sa-line));
  background: color-mix(in srgb, var(--sa-status-error) 7%, transparent); }
.sa-ck-ticket[data-group='done'] { border-color: color-mix(in srgb, var(--sa-status-success) 42%, var(--sa-line));
  background: color-mix(in srgb, var(--sa-status-success) 7%, transparent); }
.sa-ck-ticket[data-state='stopped'] { border-style: dashed; border-color: color-mix(in srgb, var(--sa-status-waiting) 45%, var(--sa-line)); background: transparent; }
.sa-ck-ticket[data-group='queued'] { border-color: var(--sa-line); }
.sa-ck-ticket-foot .state { display: inline-flex; align-items: center; gap: var(--sa-sp-4); }
.sa-ck-ticket-foot .state > i { display: none; }
.sa-ck-done { padding: var(--sa-sp-12) var(--sa-sp-12); display: flex; flex-direction: column; gap: var(--sa-sp-8); }
.sa-proto .sa-ck-done.stop-sheet { padding: var(--sa-sp-12); }
.sa-ck-done > p { margin: 0; }
.sa-ck-done-head { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8); }
.sa-ck-done-round { font-size: var(--sa-fs-meta); color: var(--sa-label-tertiary); }
.sa-ck-done .stop-actions { margin-top: 0; flex-wrap: wrap; }
.sa-ck-autonomy[data-ended='true'] { border-style: dashed; }
.bot-lane[data-tone='ongoing'] .bot-role, .bot-lane[data-tone='done'] .bot-role,
.bot-lane[data-tone='error'] .bot-role, .bot-lane[data-tone='warning'] .bot-role { color: inherit; }
.bot-history { color: var(--sa-label-tertiary); }

.sa-ck-ac-source { padding: 0; font-family: var(--sa-font-mono); font-size: 11px; text-align: left; }
.sa-ck-package-bar { display: flex; align-items: center; gap: var(--sa-sp-8); margin-bottom: var(--sa-sp-8); }
.sa-ck-package { display: flex; flex-direction: column; gap: var(--sa-sp-12); min-width: 0; }
.sa-proto .sa-ck-package.detail-section { display: flex; flex-direction: column; gap: var(--sa-sp-12); }
.sa-ck-package h3 { margin: 0; font-size: var(--sa-fs-sm); font-weight: 600; }
.sa-ck-package-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--sa-sp-8); flex-wrap: wrap; }
.sa-ck-package-scope { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-4) var(--sa-sp-8); min-width: 0; }
.sa-ck-package ul { margin: 0; padding-left: 1.1em; }
.sa-ck-package li { font-size: var(--sa-fs-sm); line-height: 1.6; overflow-wrap: anywhere; }
.sa-ck-package-evidence { list-style: disc; }
.sa-ck-package-open { padding: 0; text-align: left; overflow-wrap: anywhere; }
.sa-ck-package-meta { font-size: var(--sa-fs-meta); color: var(--sa-label-secondary); }
.sa-ck-package-meta summary { cursor: pointer; color: var(--sa-label-tertiary); }
.sa-ck-package-meta ul { margin-top: var(--sa-sp-4); }
.sa-ck-presets { display: flex; gap: var(--sa-sp-8); flex-wrap: wrap; margin-bottom: var(--sa-sp-8); }
.sa-proto.sa-cockpit .sa-ck-composer { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr);
  align-items: start; gap: var(--sa-sp-12); padding: var(--sa-sp-12); }
.sa-proto.sa-cockpit .group-left { width: 100%; min-width: 0; }
.sa-proto.sa-cockpit .group-msg { display: block; white-space: normal; overflow-wrap: anywhere; }
.sa-proto.sa-cockpit .group-right { display: grid; grid-template-columns: minmax(0, 1fr) auto;
  align-self: stretch; width: 100%; min-width: 0; gap: var(--sa-sp-8); }
.sa-proto.sa-cockpit .group-hint, .sa-proto.sa-cockpit .sa-ck-presets { grid-column: 1 / -1; }
.sa-proto.sa-cockpit .sa-ck-presets { margin: 0; }
.sa-proto.sa-cockpit .correction-field { display: flex; align-items: stretch; width: auto; height: auto;
  min-width: 0; min-height: 56px; padding: 0; border: 0; background: transparent; }
.sa-proto.sa-cockpit .correction-field:focus-within { border: 0; outline: 0; }
.sa-proto.sa-cockpit .correction-field .sa-textarea { display: block; width: 100%; min-height: 56px;
  box-sizing: border-box; margin: 0; border-radius: max(0px, calc(var(--outer-radius) - var(--inset))); }
.sa-proto.sa-cockpit .group-right > .sa-btn { align-self: end; }
@container (max-width: 900px) {
  .sa-proto.sa-cockpit .sa-ck-composer { grid-template-columns: minmax(0, 1fr); }
  .sa-proto.sa-cockpit .sa-ck-board { min-height: 0; flex: none; }
  .sa-proto.sa-cockpit .lane-body { min-height: 0; }
}
/* The disabled/stopped hint used to be a third flex item next to group-left/group-right and was squeezed into a 42px
   column (CJK one character per line). It belongs on its own full-width row under the bar. */
.sa-ck-composer-hints { flex: 1 0 100%; display: flex; flex-direction: column; gap: var(--sa-sp-4); min-width: 0; }
.sa-ck-composer-hints .sa-hint { margin: 0; }
.sa-ck-activity { display: flex; flex-direction: column; gap: var(--sa-sp-4); }
.sa-ck-activity-row { display: grid; grid-template-columns: 96px minmax(0, 1fr); gap: var(--sa-sp-8); font-size: var(--sa-fs-meta);
  color: var(--sa-label-tertiary); }
.sa-ck-activity-text { color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.sa-ck-probe { font-size: var(--sa-fs-meta); }
.sa-ck-probe summary { cursor: pointer; color: var(--sa-label-tertiary); }
.sa-ck-probe-body { display: flex; flex-direction: column; gap: var(--sa-sp-8); padding: var(--sa-sp-8) 0; }
.sa-ck-draft { display: flex; flex-direction: column; gap: var(--sa-sp-8); font-size: var(--sa-fs-body); }
.sa-ck-draft-head { font-weight: 600; }
.sa-ck-list { margin: 0; padding-left: 1.2em; font-size: var(--sa-fs-meta); }

/* Conditions always use the two-row layout: label/detail on top, evidence full-width below. */
.sa-ck-condition .sa-ck-evidence-items { max-width: 100%; }

/* Ticket detail: structured worker reports use the readable key/value view; raw JSON stays folded. */
.sa-report-body, .sa-report-view { display: flex; flex-direction: column; gap: var(--sa-sp-8); min-width: 0; }
.sa-report-view .sa-kv, .sa-report-view .sa-report-field { min-width: 0; }
.sa-report-field .sa-hint { margin: 0 0 var(--sa-sp-4); }
.sa-report-chips { display: flex; flex-wrap: wrap; gap: var(--sa-sp-4); min-width: 0; }
.sa-report-chips .sa-tag { max-width: 100%; overflow-wrap: anywhere; }
.sa-report-raw { margin: var(--sa-sp-8) 0 0; padding: var(--sa-sp-12); max-width: 100%; box-sizing: border-box; overflow-x: auto;
  border-radius: var(--sa-r-md); background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 5%, transparent));
  font-size: var(--sa-fs-caption); line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
.sa-ck-wf-overview { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8); min-width: 0; }
.sa-ck-wf-overview-blocked { color: var(--sa-warn-text); min-width: 0; overflow-wrap: anywhere; }
.sa-ck-wf-overview-needs { min-width: 0; overflow-wrap: anywhere; }

/* First-viewport unified decision card, collapsible diagnostic layers, and aligned member/collab bars. */
.sa-ck-action-card[data-tone='warning'] { border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 42%, var(--sa-line));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, transparent); border-radius: var(--sa-r-md);
  padding: var(--sa-sp-12) var(--sa-sp-16); display: flex; align-items: center; justify-content: space-between; gap: var(--sa-sp-12); flex-wrap: wrap; }
.sa-ck-action-btns { display: inline-flex; align-items: center; gap: var(--sa-sp-8); flex: none; }
.sa-ck-ledger-fold { border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); padding: var(--sa-sp-8) var(--sa-sp-12);
  background: var(--dsw-alias-bg-layer-1, transparent); min-width: 0; }
.sa-ck-ledger-fold-summary { display: flex; align-items: center; gap: var(--sa-sp-8); flex-wrap: wrap; cursor: pointer; list-style: none;
  padding: var(--sa-sp-4) 0; }
.sa-ck-ledger-fold-summary::-webkit-details-marker { display: none; }
.sa-ck-ledger-fold-summary::before { content: '▸'; font-size: var(--sa-fs-caption); color: var(--sa-label-tertiary); transition: transform 160ms ease; }
.sa-ck-ledger-fold[open] > .sa-ck-ledger-fold-summary::before { transform: rotate(90deg); }
.sa-ck-ledger-fold-summary:focus-visible { outline: var(--sa-focus); outline-offset: 2px; border-radius: var(--sa-r-sm); }
.sa-ck-ledger-fold-body { display: flex; flex-direction: column; gap: var(--sa-sp-16); padding-top: var(--sa-sp-12); }
.sa-ck-fold { border-top: 0.5px solid var(--sa-line); padding-top: var(--sa-sp-8); margin-top: var(--sa-sp-4); min-width: 0; }
.sa-ck-fold > summary { display: inline-flex; align-items: center; gap: var(--sa-sp-8); cursor: pointer; font-size: var(--sa-fs-meta);
  color: var(--dsw-alias-label-secondary); font-weight: 500; }
.sa-ck-fold > summary:focus-visible { outline: var(--sa-focus); outline-offset: 2px; border-radius: var(--sa-r-sm); }
.sa-ck-fold-body { display: flex; flex-direction: column; gap: var(--sa-sp-8); padding-top: var(--sa-sp-8); min-width: 0; }
.sa-coord-summary-bar { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8); padding: var(--sa-sp-8) var(--sa-sp-12);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); font-size: var(--sa-fs-meta); }
.sa-coord-presets { display: inline-flex; align-items: center; gap: var(--sa-sp-4); flex-wrap: wrap; }
.sa-members-bar { display: flex; align-items: center; justify-content: space-between; gap: var(--sa-sp-12); flex-wrap: wrap; }
.sa-members-legacy-btn { margin-left: auto; color: var(--sa-label-tertiary); }

/* Fixed overlays, still inside the page subtree so the execution queue keeps its contract markup. */
.sa-ck-drawer { position: fixed; inset: 0; z-index: 70; }
.sa-ck-drawer-mask { position: absolute; inset: 0; background: color-mix(in srgb, #000 30%, transparent); }
.sa-ck-drawer-panel { position: absolute; top: 0; right: 0; bottom: 0; width: min(680px, 94vw); display: flex;
  flex-direction: column; min-height: 0; background: var(--dsw-alias-bg-base, var(--dsw-alias-bg-layer-1));
  border-left: 0.5px solid var(--sa-line); box-shadow: -8px 0 28px color-mix(in srgb, #000 12%, transparent); }
.sa-ck-drawer-panel.sa-ticket-drawer { width: min(980px, 96vw); }
.sa-ck-drawer-head { flex: none; display: flex; align-items: center; justify-content: space-between; gap: var(--sa-sp-8);
  padding: var(--sa-sp-12) var(--sa-sp-16); border-bottom: 0.5px solid var(--sa-line); }
.sa-ck-drawer-head .sa-section-title { margin: 0; }
.sa-ck-drawer-body { flex: 1; min-height: 0; overflow: auto; padding: 0 var(--sa-sp-24) var(--sa-sp-32); }
/* The scroll container has no top padding so the sticky detail nav pins flush to its top edge; the 16px breathing room
   moves onto the first content node and scrolls away with it (AC-FIX-LAYOUT-04). */
.sa-ck-drawer-body > :first-child { margin-top: var(--sa-sp-16); }
.sa-ck-drawer-body .sa-section { scroll-margin-top: 0; }

/* 来源行上的目标 chip：可点的 chip，点了回驾驶舱对应目标（§13.4 事实入口） */
.sa-signal-goal { padding: var(--sa-sp-4) var(--sa-sp-8); border-radius: var(--sa-r-md); border: 0.5px solid var(--sa-line); background: transparent;
  cursor: pointer; font-size: 11px; color: var(--sa-ink-2); }
.sa-signal-goal:hover { border-color: var(--sa-ink-3); color: var(--sa-ink); }

@media (max-width: 980px) {
  .sa-cockpit { grid-template-columns: minmax(0, 1fr); gap: var(--sa-sp-16); }
  .sa-ck-rail { position: static; padding: 0 0 var(--sa-sp-12); border-right: 0; border-bottom: 0.5px solid var(--sa-line); }
  .sa-ck-goals { flex-direction: row; overflow-x: auto; padding-bottom: var(--sa-sp-4); scroll-snap-type: x proximity; }
  .sa-ck-goal { flex: none; width: 240px; scroll-snap-align: start; }
  .sa-ck-columns { grid-template-columns: minmax(0, 1fr); }
  .sa-ck-lanes { overflow-x: auto; }
  .sa-ck-lane { flex: 0 0 auto; min-width: 72px; }
  .sa-ck-drawer-panel, .sa-ck-drawer-panel.sa-ticket-drawer { width: 100vw; }
}

/* The host has its own sidebar, so viewport width is not the space available to this panel. Keep the goal filters and
   the create action outside the scrolling goal list; otherwise flex shrink can collapse the filters to zero height. */
.sa-proto.sa-cockpit .sa-ck-rail { overflow: hidden; }
.sa-proto.sa-cockpit .rail-summary,
.sa-proto.sa-cockpit .sa-ck-rail-head,
.sa-proto.sa-cockpit .rail-new,
.sa-proto.sa-cockpit .rail-note { flex-shrink: 0; }
.sa-proto.sa-cockpit .sa-ck-goals { min-height: 0; overflow-y: auto; }
.sa-proto.sa-cockpit .sa-ck-rail-reset[aria-pressed='true'] {
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
}

/* In a normal DSH window the sidebar leaves about 1100px for the plugin. Give the evidence and six stage lanes that
   width, while keeping goal switching one horizontal row above the selected goal. */
@container (max-width: 1360px) {
  .sa-proto.sa-cockpit { grid-template-columns: minmax(0, 1fr); gap: var(--sa-sp-16); }
  .sa-proto.sa-cockpit .sa-ck-rail {
    position: static; max-height: none; display: grid; grid-template-columns: auto auto minmax(0, 1fr) auto;
    align-items: center; gap: var(--sa-sp-8) var(--sa-sp-16); padding: 0 0 var(--sa-sp-12);
    overflow: visible; border-right: 0; border-bottom: 0.5px solid var(--sa-line);
    background: transparent;
  }
  .sa-proto.sa-cockpit .sa-ck-rail-head { grid-column: 1; padding: 0; }
  .sa-proto.sa-cockpit .rail-summary {
    grid-column: 2; width: auto; min-height: 32px; margin: 0; padding: 0;
    align-items: center; border: 0; overflow: visible;
  }
  .sa-proto.sa-cockpit .rail-summary .sa-tab {
    height: var(--sa-size-32); padding: 0 var(--sa-sp-8); border: 0; border-radius: var(--sa-r-sm);
  }
  .sa-proto.sa-cockpit .rail-summary .sa-tab[aria-selected='true'] {
    background: var(--dsw-alias-bg-layer-2); font-weight: 600;
  }
  .sa-proto.sa-cockpit .sa-ck-goals {
    grid-column: 1 / -1; grid-row: 2; display: flex; flex-direction: row; gap: var(--sa-sp-8);
    min-width: 0; overflow-x: auto; overflow-y: hidden; padding-bottom: var(--sa-sp-4);
    scroll-snap-type: x proximity;
  }
  .sa-proto.sa-cockpit .sa-ck-goal { flex: 0 0 216px; width: 216px; scroll-snap-align: start; }
  .sa-proto.sa-cockpit .rail-note {
    grid-column: 3; grid-row: 1; min-width: 0; margin: 0; padding: 0; border: 0;
    text-align: right; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .sa-proto.sa-cockpit .rail-new { grid-column: 4; grid-row: 1; width: auto; padding: 0 var(--sa-sp-12); }
  .sa-proto.sa-cockpit .sa-ck-main { padding: 0 0 var(--sa-sp-24); }
  .sa-proto.sa-cockpit .sa-ck-lanes {
    grid-template-columns: repeat(6, minmax(176px, 1fr));
    overflow-x: auto; padding-bottom: var(--sa-sp-8);
  }
}

@container (max-width: 680px) {
  .sa-proto.sa-cockpit .sa-ck-rail { grid-template-columns: 1fr auto; }
  .sa-proto.sa-cockpit .rail-summary { grid-column: 1 / -1; grid-row: 2; }
  .sa-proto.sa-cockpit .sa-ck-goals { grid-row: 3; }
  .sa-proto.sa-cockpit .rail-note { display: none; }
  .sa-proto.sa-cockpit .rail-new { grid-column: 2; }
  .sa-proto.sa-cockpit .sa-ck-title-row { display: flex; }
}

/* UI-01: candidate and evidence stay beside the decision, then the actual server receipt. */
.sa-proto .sa-modal.sa-ac-review { box-sizing: border-box; width: min(960px, 100%); max-width: 960px; background: var(--sa-surface-raised); }
.sa-ac-review-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: var(--sa-sp-24); }
.sa-ac-review-context, .sa-ac-review-decision { min-width: 0; overflow-wrap: anywhere; }
.sa-ac-review-grid h3 { margin: 0 0 var(--sa-sp-12); font-size: var(--sa-fs-title); }
.sa-ac-review-grid p { margin: 0 0 var(--sa-sp-12); }
.sa-ac-review-facts { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: var(--sa-sp-8) var(--sa-sp-12); margin: var(--sa-sp-16) 0; }
.sa-ac-review-facts dt { color: var(--sa-label-tertiary); font-size: var(--sa-fs-meta); }
.sa-ac-review-facts dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.sa-ac-review-check { display: flex; align-items: flex-start; gap: var(--sa-sp-8); margin: var(--sa-sp-12) 0; }
.sa-ac-review-check input { flex: none; margin-top: var(--sa-sp-4); accent-color: var(--dsw-alias-brand-primary); }
.sa-ac-review-label { display: block; margin: var(--sa-sp-8) 0 var(--sa-sp-4); }
.sa-ac-review-warning { color: var(--sa-warn-text); }
@container (max-width: 640px) {
  .sa-ac-review-grid { grid-template-columns: minmax(0, 1fr); gap: var(--sa-sp-16); }
  .sa-ac-review-facts { grid-template-columns: minmax(0, 1fr); gap: var(--sa-sp-4); }
}

/* UI-01/02: the selected goal owns the working area; the table remains the overview. */
.sa-ck2-shell[data-workspace='true'] { display: grid; grid-template-columns: 232px minmax(0, 1fr); gap: var(--sa-sp-24); }
.sa-ck2-shell[data-workspace='true'] > .sa-ck2 { width: auto; }
.sa-ck2-shell[data-workspace='true'] > .sa-ck2-drawer { margin: 0; padding: 0; border: 0; width: auto; }
.sa-ck2-shell[data-workspace='true'] .sa-ck2-drawer-body { padding: 0; }
.sa-ck2-shell[data-workspace='true'] .sa-ck2-head,
.sa-ck2-shell[data-workspace='true'] .sa-ck2-unlinked,
.sa-ck2-shell[data-workspace='true'] .sa-ck2-row > :not(.sa-ck2-main),
.sa-ck2-shell[data-workspace='true'] .sa-ck2-note,
.sa-ck2-shell[data-workspace='true'] .sa-ck2-meta { display: none; }
.sa-ck2-shell[data-workspace='true'] .sa-ck2-row { grid-template-columns: minmax(0, 1fr); padding: var(--sa-sp-12); }
.sa-ck2-shell[data-workspace='true'] .sa-ck2-sub { white-space: normal; }
.sa-cockpit-page[data-workspace='true'] { flex: 1 1 0; min-height: 0; overflow: hidden; }
.sa-ck2-shell[data-workspace='true'] { flex: 1 1 0; min-height: 0; align-items: stretch;
  grid-template-rows: minmax(0, 1fr); overflow: hidden; }
.sa-ck2-shell[data-workspace='true'] > .sa-ck2 { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.sa-ck2-shell[data-workspace='true'] .sa-ck2-bar { display: grid; grid-template-columns: minmax(0, 1fr) auto;
  align-items: center; gap: var(--sa-sp-8); flex: none; }
.sa-ck2-shell[data-workspace='true'] .sa-ck2-bar-title { grid-column: 1; grid-row: 1; font-size: var(--sa-fs-body);
  font-weight: 600; color: var(--sa-ink); }
.sa-ck2-shell[data-workspace='true'] .sa-ck2-bar > .sa-btn { grid-column: 2; grid-row: 1; }
.sa-ck2-shell[data-workspace='true'] .sa-ck2-chips { grid-column: 1 / -1; grid-row: 2; display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--sa-sp-4); width: 100%; }
.sa-ck2-shell[data-workspace='true'] .sa-ck2-chip { width: 100%; height: 32px; padding: 0 var(--sa-sp-8);
  justify-content: space-between; border-radius: var(--sa-r-md); }
.sa-ck2-shell[data-workspace='true'] .sa-ck2-meta { display: none; }
.sa-ck2-shell[data-workspace='true'] .sa-ck2-grid { flex: 1 1 auto; min-height: 0; overflow-x: hidden; overflow-y: auto; }
.sa-ck2-shell[data-workspace='true'] > .sa-ck2-drawer { display: flex; flex-direction: column; min-height: 0;
  height: 100%; overflow: hidden; }
.sa-ck2-shell[data-workspace='true'] .sa-ck2-drawer-body { flex: 1 1 auto; min-height: 0;
  overflow-x: hidden; overflow-y: auto; }
.sa-ck2-shell[data-workspace='true'] .sa-goal-workspace-nav { flex: none; }
.sa-ck2-shell[data-workspace='true'] .sa-ck-main { overflow: visible; container-type: inline-size; }
.stop-actions { display: flex; justify-content: flex-end; gap: var(--sa-sp-8); margin-top: var(--sa-sp-16); }
.sa-goal-rail-state { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--sa-sp-4); font-size: var(--sa-fs-caption); color: var(--sa-label-tertiary); }
.sa-goal-rail-state > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-goal-workspace-nav { display: flex; align-items: center; gap: var(--sa-sp-12); margin-bottom: var(--sa-sp-16); }
@container (max-width: 900px) {
  .sa-ck2-shell[data-workspace='true'] { grid-template-columns: 212px minmax(0, 1fr); gap: var(--sa-sp-16); }
}
@container (max-width: 700px) {
  .sa-ck2-shell[data-workspace='true'] { grid-template-columns: minmax(0, 1fr); }
  .sa-ck2-shell[data-workspace='true'] > .sa-ck2 { display: none; }
}

.sa-goal-rail-state > :first-child { justify-self: start; }
.sa-goal-version { font-size: var(--sa-fs-meta); color: var(--sa-label-tertiary); overflow-wrap: anywhere; }

/* Flight copies stay inside the owned board, outside the lane scroll clips. Both groupings keep card geometry. */
.sa-proto .sa-ck-board { position: relative; }
.sa-proto .sa-ck-board .sa-ck-ticket { box-sizing: border-box; width: 200px; flex: none; }
.sa-board-flight-layer { position: absolute; inset: 0; z-index: 2; overflow: visible; pointer-events: none; }
.sa-proto .sa-ck-board .sa-board-flight { pointer-events: none; }
.sa-proto .sa-ck-board .bot-lanes { flex: none; max-height: none; overflow-y: visible; }
.sa-proto .sa-ck-board .bot-lane-track { padding-bottom: var(--sa-sp-12); }

/* The generated prototype sheet loads after this file and lays .sa-field out as a two-column grid and .kv as a
   stacked list. Live components reuse .sa-field for vertical form fields and .sa-kv-inline for a wrapping fact strip,
   so restore those layouts with higher specificity than .sa-proto .sa-field / .sa-proto .kv. Without this the
   inline facts become 220px-tall rows (a blank panel) and nested fields overlap their controls. */
.sa-proto .sa-field.sa-field { display: flex; flex-direction: column; align-items: stretch; gap: var(--sa-sp-4);
  padding: 0; border-bottom: 0; }
.sa-proto .sa-field.sa-field > .sa-field-head { display: inline-flex; flex-direction: row; flex-wrap: wrap;
  justify-content: flex-start; gap: var(--sa-sp-4); min-width: 0; }
.sa-proto .sa-kv.sa-kv-inline { flex-direction: row; flex-wrap: wrap; gap: 0 var(--sa-sp-16); border-top: 0; }
.sa-proto .sa-kv.sa-kv-inline .kv-row { flex: 1 1 220px; align-items: baseline; gap: var(--sa-sp-8);
  padding: var(--sa-sp-8) 0; border-bottom: 0; }
.sa-proto .sa-kv.sa-kv-inline dt { width: auto; flex: none; }
.sa-proto .sa-kv.sa-kv-inline dd { min-width: 0; }
/* Thread facts are short label/value pairs: hug content so all five sit in one tight strip instead of a sparse 3+2 grid. */
.sa-kv.sa-kv-inline.sa-kv-compact .kv-row,
.sa-proto .sa-kv.sa-kv-inline.sa-kv-compact .kv-row { flex: 0 1 auto; }

/* Bot list: name and presence share one line, the store id gets its own line, and the description follows. */
.sa-proto .sa-bot-row .sa-row-main.mn-body { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column;
  gap: 0; }
.sa-proto .sa-bot-row { flex-wrap: nowrap; }
.sa-proto .sa-bot-row .sa-row-main.mn-body { flex: 1 1 0; }
.sa-proto .sa-bot-row .sa-bot-row-head { display: flex; align-items: center; justify-content: space-between;
  gap: var(--sa-sp-8); min-width: 0; }
.sa-proto .sa-bot-row .sa-bot-row-head .mn-name { min-width: 0; flex: 1 1 auto; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap; }
.sa-proto .sa-bot-row .sa-bot-row-head .sa-bot-presence { flex: none; }
.sa-proto .sa-bot-row .sa-bot-row-id { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; }
.sa-proto .sa-bots-detail .member-top { flex-wrap: wrap; row-gap: var(--sa-sp-8); }
.sa-proto .sa-bots-detail .member-top .member-actions { flex-wrap: wrap; }
.sa-proto .sa-bots-editor-body > .sa-field.sa-field { width: 100%; }
.sa-proto .sa-bots-editor-body .sa-field select { width: 100%; max-width: 100%; }
.sa-proto .sa-bots-editor-body .sa-textarea { width: 100%; box-sizing: border-box; }

/* Worker: each backend is its own card; the model picker and resolved CLI path sit under its switch instead of
   sharing the switch row. */
.sa-worker-backends { display: flex; flex-direction: column; gap: var(--sa-sp-8); }
.sa-worker-backend { display: flex; flex-direction: column; gap: var(--sa-sp-8); padding: var(--sa-sp-12);
  border: 0.5px solid var(--sa-line); border-radius: var(--sa-r-md); background: var(--sa-surface); min-width: 0; }
.sa-worker-meta { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sa-sp-8) var(--sa-sp-16);
  min-width: 0; padding-left: var(--sa-sp-4); }
.sa-worker-model { flex: 0 1 240px; min-width: 0; }
.sa-worker-path { min-width: 0; overflow-wrap: anywhere; font-size: var(--sa-fs-sm);
  color: var(--sa-label-tertiary); }
.sa-worker-default { max-width: 360px; }

/* Role guard: status card, wrapping conflict points, and modal form. */
.sa-role-guard { min-width: 0; overflow-wrap: anywhere; }
.sa-role-guard-head, .sa-role-guard-actions { flex-wrap: wrap; min-width: 0; }
.sa-role-guard-summary { min-width: 0; overflow-wrap: anywhere; }
.sa-role-guard-points { margin: var(--sa-sp-4) 0 0; padding-left: var(--sa-sp-16); display: grid; gap: var(--sa-sp-4);
  min-width: 0; }
.sa-role-guard-points li { min-width: 0; overflow-wrap: anywhere; }
.sa-role-guard-snapshot { min-width: 0; overflow-wrap: anywhere; }
.sa-role-guard-disabled-reason { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.sa-role-guard-form { display: flex; flex-direction: column; gap: var(--sa-sp-8); min-width: 0; }
.sa-role-guard-form .sa-field { min-width: 0; }
.sa-role-guard-form .sa-hint { margin: 0; overflow-wrap: anywhere; }
`
