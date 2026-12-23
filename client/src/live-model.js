/* Panel model: one status document the six pages consume, plus a generic resource poller and the full engine
   action set. Pages must never poll `engine/status` themselves — App owns exactly one model (30-shell) and hands
   it down through PanelState, so a 30s tick updates the header and every page together. */

import { when } from "./i18n.js"
import { Panel, PanelState, same, usePanel, usePoll } from "./api.js"
import { App, Pages } from "./shell.js"
import { React, h, useCallback, useMemo } from "./react.js"
/**
 * The engine action surface. Option objects stay `any` on purpose: the host normalises them and every page passes a
 * subset, so what matters here is the action name and argument order, not the shape of a patch.
 *
 * @typedef {{
 *   poll: (options?: any) => Promise<any>,
 *   reloadConfig: () => Promise<any>,
 *   checkUat: (repoId?: string) => Promise<any>,
 *   previewRoute: (options?: any) => Promise<any>,
 *   createTicket: (options: any) => Promise<any>,
 *   runTicket: (id: string, options?: any) => Promise<any>,
 *   publishTicket: (id: string, commitMessage?: string) => Promise<any>,
 *   refreshCi: (id: string) => Promise<any>,
 *   verifyTicket: (id: string) => Promise<any>,
 *   acceptTicket: (id: string, options?: any) => Promise<any>,
 *   replaySignal: (id: string) => Promise<any>,
 *   ticketDiff: (id: string, options?: any) => Promise<any>,
 *   addRevision: (id: string, text: string) => Promise<any>,
 *   resumeTicket: (id: string) => Promise<any>,
 *   acknowledgeRun: (id: string, body: { runId: string, reason: string, by?: string }) => Promise<any>,
 *   stopTicket: (id: string, options?: any) => Promise<any>,
 *   answerTicket: (id: string, answer: any) => Promise<any>,
 *   loadSignals: (options?: any) => Promise<any>,
 *   setAutomation: (id: string, patch: any) => Promise<any>,
 *   labelSignal: (id: string, label: string, note?: string) => Promise<any>,
 *   readInbox: (id: string) => Promise<any>,
 *   resolveInbox: (id: string, options?: any) => Promise<any>,
 *   loadInbox: () => Promise<any>,
 *   gateAction: (id: string, action: string, note?: string) => Promise<any>,
 *   restoreCandidate: (id: string) => Promise<any>,
 *   dismissTicket: (id: string, note?: string) => Promise<any>,
 *   patchSettings: (patch: any) => Promise<any>,
 *   saveRepoToken: (repoId: string, token: string) => Promise<any>,
 *   testConfig: (repoId?: string) => Promise<any>,
 *   saveOctoToken: (token: string) => Promise<any>,
 *   saveDecisionToken: (token: string) => Promise<any>,
 *   testDecision: (override?: any) => Promise<any>,
 *   listOctoGroups: () => Promise<any>,
 *   addRepo: (repo: any, options?: any) => Promise<any>,
 *   updateRepo: (repoId: string, patch: any) => Promise<any>,
 *   settingsHistory: () => Promise<any>,
 *   previewRestoreSettings: (id: string) => Promise<any>,
 *   restoreSettings: (id: string) => Promise<any>,
 *   pause: (paused: boolean) => Promise<any>,
 *   updateSetting: (key: string, value: any) => Promise<any>
 * }} EngineActions
 */

/**
 * Actions over the live engine. Every page calls these instead of building its own fetch calls.
 *
 * @param {(path: string, options?: any) => Promise<any>} call
 * @returns {EngineActions}
 */
export function useEngineActions(call) {
  return useMemo(() => ({
    poll: ({ dryRun = true } = /** @type {any} */ ({})) => call('POST engine/poll', { body: { dryRun } }),
    reloadConfig: () => call('POST engine/reload'),
    // `repoId` is required in spirit: without it the host falls back to "the repository that has a UAT url", which is
    // how one repository's answer used to be shown on another repository's card.
    checkUat: async (repoId) => (await call('POST engine/uat-check', { body: repoId ? { repoId } : {} })).uat,
    // Draft routing preview (AC-01): same resolver as execution, no Ticket/run/write side effects.
    previewRoute: ({ title, body, selection } = /** @type {any} */ ({})) => call('POST engine/route',
      { body: { title, body, ...(selection ? { selection } : {}) } }),
    // `repoId` routes a manual Ticket to one of the configured repositories (contract §12.2); omitted = defaultRepo.
    // `route` persists a manual deliverable/backend choice; the host validates it and never bypasses capability limits.
    createTicket: ({ title, body, repoId, route }) => call('POST engine/ticket',
      { body: { title, body, ...(repoId ? { repoId } : {}), ...(route ? { route } : {}) } }),
    // `bot` is the one-run override from the detail page (worker-bots spec §7.6): it never changes the Ticket.
    /** @type {(id: string, options?: {dryRun?: boolean, wait?: boolean, bot?: string}) => Promise<any>} */
    // `wait` means the host answers only after the run ends, so the request must not be cut off by the write timeout.
    runTicket: (id, { dryRun = true, wait = false, bot } = {}) => call('POST engine/ticket/:id/run',
      { id, body: { dryRun, wait, ...(bot ? { bot } : {}) }, ...wait ? { timeoutMs: 0 } : {} }),
    // Worker bots live in their own store under the state dir (spec §4.1); the Settings page owns the editing.
    bots: () => call('GET engine/bots'),
    // 岗位定义（版本化）与 Agent 实例（产品设计 §2.3–2.5）。
    roles: () => call('GET engine/roles'),
    roleDetail: id => call('GET engine/role/:id', { id }),
    createRole: payload => call('POST engine/roles', { body: payload }),
    saveRoleDraft: (id, payload) => call('POST engine/role/:id/draft', { id, body: payload }),
    publishRoleVersion: (id, payload) => call('POST engine/role/:id/version', { id, body: payload }),
    previewRoleVersion: (id, payload) => call('POST engine/role/:id/preview', { id, body: payload }),
    roleImpact: (id, action) => call('GET engine/role/:id/impact', { id, query: { action } }),
    disableRole: (id, payload) => call('POST engine/role/:id/disable', { id, body: payload }),
    enableRole: id => call('POST engine/role/:id/enable', { id, body: {} }),
    removeRole: (id, payload) => call('POST engine/role/:id/remove', { id, body: payload }),
    importLegacyRoles: () => call('POST engine/roles/import-legacy', { body: {} }),
    instances: query => call('GET engine/instances', { query: query ?? {} }),
    instanceDetail: id => call('GET engine/instance/:id', { id }),
    createInstance: payload => call('POST engine/instances', { body: payload }),
    instanceAction: (id, action, payload) => call('POST engine/instance/:id/action', { id, body: { action, payload: payload ?? {} } }),
    roleGuardDecision: payload => call('POST engine/role-guard/decision', { body: payload }),
    // 协同与协调者（产品设计 §3.3/§4.2/§5.3/§6）。
    collaborations: query => call('GET engine/collaborations', { query: query ?? {} }),
    createCollaboration: payload => call('POST engine/collaborations', { body: payload }),
    collaborationAction: (id, action, payload) => call('POST engine/collaboration/:id/action', { id, body: { action, payload: payload ?? {} } }),
    botStats: () => call('GET engine/bots/stats'),
    botCatalog: () => call('GET engine/bots/catalog'),
    config: () => call('GET engine/config'),
    saveBots: bots => call('POST engine/bots', { body: { bots } }),
    // Standing notes for one Bot (§12): the members page edits them, the next round's brief starts from them.
    botNotes: (botId) => call('GET engine/notes/:botId', { botId }),
    saveBotNotes: (botId, text) => call('POST engine/notes', { body: { botId, text } }),
    verifyBotBackend: backend => call('POST engine/bots/verify', { body: { backend } }),
    publishTicket: (id, commitMessage) => call('POST engine/ticket/:id/publish', { id, body: commitMessage ? { commitMessage } : {} }),
    refreshCi: (id) => call('POST engine/ticket/:id/ci', { id }),
    // One-click merge repair: rebase the conflicted branch onto its base and force-push it with a lease, then let the
    // normal auto-merge take over. The host refuses it (409) unless the Ticket is `merge-blocked` by a real conflict.
    mergeRepair: (id) => call('POST engine/ticket/:id/merge-repair', { id }),
    verifyTicket: (id) => call('POST engine/ticket/:id/verify', { id }),
    // Human acceptance of a deployed UAT build: records the sign-off so the ticket leaves "needs you". P1 adds
    // `intents` (unmet / new-idea / no-evidence) to a rejection so the executor knows why the round was sent back.
    acceptTicket: (id, { ok = true, note, intents } = /** @type {any} */ ({})) => call('POST engine/ticket/:id/accept',
      { id, body: { ok, note, ...(Array.isArray(intents) && intents.length ? { intents } : {}) } }),
    // P1 (§9): replay one filtered/failed raw signal through the current rules.
    replaySignal: (id) => call('POST engine/signal/:id/replay', { id }),
    // 接单: file a Ticket from one raw signal, skipping the rules — the operator override for a misclassified message.
    acceptSignal: (id) => call('POST engine/signal/:id/accept', { id }),
    // P1 §3.2: the on-demand worktree diff behind the Ticket detail's "view diff".
    ticketDiff: (id, { runId, candidateId, path } = /** @type {any} */ ({})) => call('GET engine/ticket/:id/diff',
      { id, query: { ...(runId ? { runId } : {}), ...(candidateId ? { candidateId } : {}), ...(path ? { path } : {}) } }),
    // Append one human requirement revision; the host starts a dry-run rerun on the same worktree.
    addRevision: (id, text) => call('POST engine/ticket/:id/revision', { id, body: { text } }),
    // P1 (§7): resume an interrupted run from its checkpoint (the host falls back to re-running the whole Ticket).
    resumeTicket: (id, runId) => call('POST engine/ticket/:id/resume', { id, body: runId ? { runId } : {} }),
    // AC-FIX-RUNTIME-02: acknowledge an unverified interrupted run so a new run may start (old run is kept).
    acknowledgeRun: (id, { runId, reason, by } = /** @type {any} */ ({})) => call('POST engine/ticket/:id/acknowledge-run',
      { id, body: { runId, reason, ...(by ? { by } : {}) } }),
    // AC-02/03: cooperative stop. The host records the request and the executor stops at the next step boundary.
    stopTicket: (id, { note } = /** @type {any} */ ({})) => call('POST engine/ticket/:id/stop', { id, body: { ...(note ? { note } : {}) } }),
    // P1 (§6.2): answer a parked question; the host re-runs the Ticket with every previous answer in context.
    answerTicket: (id, answer) => call('POST engine/ticket/:id/answer', { id, body: { answer } }),
    // P1 (§8.1): recent raw signals, read by the Source page (status/source/limit are optional filters).
    loadSignals: ({ status, source, limit } = /** @type {any} */ ({})) => call('GET engine/signals', { query: { status, source, limit } }),
    // P2-1: one Ticket's automation config (mode/enabled/intervalMinutes/at/maxExecutions patch; the host normalises).
    setAutomation: (id, patch) => call('POST engine/ticket/:id/automation', { id, body: patch ?? {} }),
    // P2-8: human quality label on one raw signal (correct | false_wake | missed_wake | cleared).
    labelSignal: (id, label, note) => call('POST engine/signal/:id/label',
      { id, body: { label, ...(note === undefined ? {} : { note }) } }),
    // Actionable inbox (P0 contract §2): read one item, resolve a non-blocking one, and fetch the list for the
    // overview. A blocking item can only be settled by its real action (gate/accept), never by resolveInbox.
    readInbox: (id) => call('POST engine/inbox/:id/read', { id }),
    resolveInbox: (id, { action, note } = /** @type {any} */ ({})) => call('POST engine/inbox/:id/resolve', { id, body: { action, note } }),
    loadInbox: () => call('GET engine/inbox'),
    // The three human decisions on a parked gate (P0-3): release skips the gate and delivers, retry re-runs the
    // gates, stop fails the Ticket. The host answers { run, ticket }.
    // Release runs the gates, the commit, the push and the MR in one request — minutes, not seconds.
    gateAction: (id, action, note) => call('POST engine/ticket/:id/gate',
      { id, body: { action, ...(note === undefined ? {} : { note }) }, timeoutMs: 0 }),
    // T03/N04 AC-SDLC-015: put the worktree back on the frozen candidate the run verified (discards later edits).
    restoreCandidate: (id) => call('POST engine/ticket/:id/candidate/restore', { id }),
    // Hide a failed/unused Ticket and clean its local worktree + branch (host does the cleanup before dismissing).
    dismissTicket: (id, note) => call('POST engine/ticket/:id/dismiss', { id, body: note ? { note } : {} }),
    patchSettings: (patch) => call('POST engine/settings', { body: patch }),
    // Store one repository's GitLab token in the token file live.json declares for it (never echoed back).
    saveRepoToken: (repoId, token) => call('POST engine/repo/:id/token', { id: repoId, body: { token } }),
    // AC-11: read-only probe; the server runs no configured gate and writes nothing.
    testConfig: repoId => call('POST engine/config/test', { body: { repoId } }),
    // §5.4/§13.5: the panel's repo.probe — read-only detection of the AC table, answered by lib/live/specs.js.
    probeRepo: repoId => call('POST engine/repo/:repoId/probe', { repoId }),
    // Store the decision-model token in eval.decision.tokenFile; same no-echo contract as the repo token.
    saveDecisionToken: (token) => call('POST engine/eval/token', { body: { token } }),
    // One real request through the decision model; overrides let the settings page test a value before saving it.
    testDecision: (override) => call('POST engine/eval/test', { body: override ?? {} }),
    // Store the Octo bot token in the file live.json declares; same no-echo contract as the repo token.
    saveOctoToken: (token) => call('POST engine/octo/token', { body: { token } }),
    // Read-only list of the bot's Octo groups, used by the settings picker.
    listOctoGroups: () => call('GET engine/octo/groups'),
    // Name ↔ uid for the operator list: a name is resolved by LIKE search and the uid is what gets stored.
    lookupOctoMembers: ({ keyword = '', chatId = '' } = /** @type {any} */ ({})) => call('GET engine/octo/members',
      { query: { ...(keyword ? { keyword } : {}), ...(chatId ? { chatId } : {}) } }),
    octoUserName: uid => call('GET engine/octo/user', { query: { uid } }),
    // Add one repository definition to live.json; the token is saved separately on the repo card.
    addRepo: (repo, { makeDefault = false } = /** @type {any} */ ({})) => call('POST engine/repos', { body: { repo, makeDefault } }),
    updateRepo: (repoId, patch) => call('POST engine/repo/:id', { id: repoId, body: { patch } }),
    // Saved live.json versions and rollback; entries are configuration-only (no token values).
    settingsHistory: () => call('GET engine/settings/history'),
    previewRestoreSettings: id => call(`POST engine/settings/history/${encodeURIComponent(id)}/preview`),
    restoreSettings: id => call(`POST engine/settings/history/${encodeURIComponent(id)}/restore`),
    pause: (paused) => call('POST engine/settings', { body: { paused } }),
    // Kept for callers of the old single-key setter; new code should use patchSettings.
    updateSetting: (key, value) => call('POST engine/settings', { body: { [key]: value } }),
    // Operator bulk cleanup of pending historical notifications (host backs up notify.json and audits the change).
    clearPendingNotifications: (payload = {}) => call('POST engine/notifications/clear-pending', { body: payload }),
  }), [call])
}

/**
 * The panel status model (GET engine/status), polled once by App.
 * → { data, error, reload, updatedAt, actions }; `updatedAt` is the last successful read, even when the payload
 * did not change (the envelope stamps every poll so a heartbeat is visible in the header).
 */
export function usePanelModel(intervalMs = 30000) {
  const { call } = usePanel()
  const actions = useEngineActions(call)
  const load = useCallback(() => call('GET engine/status').then(status => ({ status, at: new Date().toISOString() })), [call])
  const { data: envelope, error, reload } = usePoll(load, [load], intervalMs)
  return useMemo(() => ({ data: envelope?.status, error, reload, updatedAt: envelope?.at, actions }),
    [envelope, error, reload, actions])
}

/**
 * Generic read-only resource poller for lists and details: GET `route` with `params`.
 * `params` fills both the `:placeholders` and the query string (an unknown query key is ignored by the host), so
 * a page can pass `{ filter }`, `{ kind, window }`, `{ id }` or `{ key }` uniformly.
 * `options.enabled` (default true) keeps a hook unconditionally mounted while the endpoint is optional: a disabled
 * resource resolves `undefined` without a request, so an older host without `engine/inbox` is never 404-polled.
 * → { data, error, loading, reload }; a failed refresh keeps the last good data so the view does not flash.
 */
export function useLiveResource(route, params, intervalMs = 30000, options = {}) {
  const { call } = usePanel()
  const enabled = options.enabled !== false
  const request = params ?? {}
  const pollQuery = options.pollQuery ?? {}
  const key = `${route}|${JSON.stringify(request)}|${JSON.stringify(pollQuery)}`
  const load = useCallback((manual = false) => {
    if (!enabled) return Promise.resolve(undefined)
    const pathNames = [...route.matchAll(/:(\w+)/g)].map(match => match[1])
    const query = Object.fromEntries(Object.entries(request).filter(([name]) => !pathNames.includes(name)))
    if (!manual) Object.assign(query, pollQuery)
    return call(`GET ${route}`, { ...request, query })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` is the stable identity of params
  }, [call, route, key, enabled])
  const { data, error, reload } = usePoll(load, [load], intervalMs)
  // A disabled resource resolves `undefined` on purpose; reporting `loading` for it left every optional endpoint
  // spinning a skeleton forever.
  return { data, error, loading: enabled && data === undefined && !error, reload }
}
