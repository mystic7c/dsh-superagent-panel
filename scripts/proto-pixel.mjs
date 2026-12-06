#!/usr/bin/env node
// Compares the *computed* numbers of the panel against the prototype, in a real browser, class by class.
//
// `proto-parity` proves the class name is rendered, `proto:coverage` proves the prototype rule exists, `proto:values`
// proves the panel does not out-rank the prototype declaration. None of them computes a style: a rule can exist, the
// class can be rendered, and the prototype's ancestor still not match. This drives headless Chrome over CDP, loads the
// prototype and the panel side by side, and compares `getComputedStyle` for the same class on both pages.
//
// Usage: node scripts/proto-pixel.mjs --url "http://127.0.0.1:5211/?token=…" [--allow a,b] [--json]
// Exit: 0 no differences (or only allowed ones); 1 differences found; 2 the panel never rendered.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { ALIASES } from './proto-aliases.mjs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROTOTYPE_CSS } from '../client/src/prototype-css.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const urlArg = argv.indexOf('--url')
const ALLOW = (() => {
  const at = argv.indexOf('--allow')
  return at >= 0 && argv[at + 1] ? argv[at + 1].split(',').map(s => s.trim()).filter(Boolean) : []
})()
const jsonOut = argv.includes('--json')
const widthArg = argv.indexOf('--width')
const WIDTH = widthArg >= 0 ? Number(argv[widthArg + 1]) || 1440 : 1440
const onlyArg = argv.indexOf('--only')
const ONLY = onlyArg >= 0 && argv[onlyArg + 1] ? argv[onlyArg + 1].split(',').map(s => s.trim()).filter(Boolean) : null

// The classes the cockpit and the shared widgets put on screen. Each is looked up on both pages; a class missing on
// either side is reported once (and means the comparison cannot speak for it).
const CLASSES = [
  'rail', 'rail-head', 'rail-count', 'rail-note', 'goal-list', 'goal-item', 'goal-top', 'goal-id', 'goal-kind',
  'goal-title', 'goal-meta', 'goal-bar', 'goal-foot', 'rail-new',
  'main', 'page-head', 'crumb', 'title-row', 'page-title', 'actions', 'btn', 'meta-row', 'chip', 'meta-item',
  'next-action', 'conditions', 'cond', 'cond-icon', 'cond-body', 'cond-label', 'cond-value', 'cond-detail',
  'evidence', 'evidence-head', 'evidence-title', 'ev-legend', 'ev-bar', 'ev-seg', 'board', 'board-head',
  'board-title', 'board-hint', 'seg', 'lanes', 'lane', 'lane-head', 'lane-no', 'lane-name', 'lane-count', 'card',
  'card-top', 'card-id', 'card-title', 'card-meta', 'tag', 'card-foot', 'state',
  'groupbar', 'group-left', 'group-right', 'correction-field', 'group-avatar', 'group-body', 'group-title', 'group-hint',
  'collab', 'collab-head', 'collab-title', 'collab-flow', 'node', 'node-avatar', 'node-name',
  'scope-bar', 'scope-item', 'spec-sheet', 'spec-head', 'spec-title', 'spec-lede', 'spec-steps', 'spec-step', 'spec-ac',
  'stop-sheet', 'stop-list', 'warn-box', 'warn-item', 'empty-wrap', 'empty-mark', 'empty-steps', 'empty-step',
  'page-bar', 'page-title', 'page-sub', 'page-tabs', 'count-note', 'table', 'table-head', 'table-row', 't-time',
  't-main', 't-title', 't-detail', 't-goal', 't-status', 'drawer-head', 'drawer-title', 'drawer-body',
  'member', 'member-nav', 'mn-item', 'mn-name', 'mn-role', 'member-detail', 'member-top', 'member-meta',
  'settings', 'settings-nav', 'settings-body', 'nav-item', 'field', 'field-label', 'field-control', 'repo-card',
  'history-row', 'kv-row', 'pane-head', 'section-head', 'activity-item', 'sessions-table', 'report', 'report-top',
  'report-ev', 'timeline', 'timeline-item', 'timeline-time', 'timeline-text', 'modal', 'modal-head', 'modal-actions',
  'toast', 'icon-btn', 'link-btn', 'switch', 'text-input', 'select-input', 'skeleton', 'detail-section',
]

const PROPS = [
  'display', 'fontSize', 'lineHeight', 'fontWeight', 'letterSpacing', 'color', 'backgroundColor',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'marginTop', 'marginBottom', 'rowGap', 'columnGap',
  // Width/height are content-dependent (the panel runs on real goals, the prototype on a fixture), so they are not
  // part of the comparison; spacing, typography and colour are what a reader would notice as "different design".
  'borderRadius', 'borderTopWidth', 'borderTopColor', 'boxShadow',
]

const sleep = ms => new Promise(r => setTimeout(r, ms))

/**
 * The properties the prototype *declares* for a class. Comparing every property of the first matching element would
 * report inherited text colours (a warn icon vs an info icon) as mismatches; only what the prototype wrote counts.
 */
function subjectOf(selector) {
  // The declarations apply to the *last* compound of a selector: in `.rail-head h2 { color }` the colour belongs to
  // h2, not to .rail-head. Splitting on combinators (outside parentheses) keeps `.lane.is-hot .lane-head` honest.
  let depth = 0
  let cut = 0
  for (let index = 0; index < selector.length; index += 1) {
    const ch = selector[index]
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (depth === 0 && (ch === '>' || ch === '+' || ch === '~' || ch === ' ')) cut = index + 1
  }
  return selector.slice(cut).replace(/:{1,2}[\w-]+(\([^)]*\))?/g, '')
}

function declaredByClass() {
  const declared = new Map()
  const source = PROTOTYPE_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g
  let match
  while ((match = ruleRe.exec(source))) {
    const [, selectorText, body] = match
    // Rules for a pseudo-class (`.btn:hover`) do not describe the resting state; strip-then-attribute would blame the
    // resting element for a hover colour.
    const subjects = selectorText.split(',').filter(part => !part.includes(':')).map(subjectOf)
    const names = subjects.flatMap(subject => [...subject.matchAll(/\.([a-zA-Z][\w-]*)/g)].map(item => item[1]))
    const own = new Set(names.filter(name => !name.startsWith('sa-')))
    const props = new Map()
    for (const line of body.split(';')) {
      const [rawProp, ...rest] = line.split(':')
      if (!rest.length) continue
      const prop = rawProp.replace(/!important/, '').trim()
      if (!PROPS.includes(prop)) continue
      props.set(prop, rest.join(':').replace(/!important/, '').trim())
    }
    for (const name of own) {
      const bucket = declared.get(name) ?? new Map()
      for (const [prop, value] of props) bucket.set(prop, value)
      declared.set(name, bucket)
    }
  }
  return declared
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

function chromeBinary() {
  const candidates = [process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  const found = candidates.find(candidate => candidate && existsSync(candidate))
  if (!found) { console.error('no Chrome/Chromium binary found (set CHROME_PATH)'); process.exit(2) }
  return found
}

function cdp(webSocketUrl) {
  const ws = new WebSocket(webSocketUrl)
  const pending = new Map()
  let nextId = 0
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    if (message.id === undefined) return
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(`${message.error.message} (${message.error.code})`))
    else entry.resolve(message.result)
  })
  const send = (method, params = {}) => {
    const id = ++nextId
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => { if (pending.delete(id)) reject(new Error(`${method} timed out`)) }, 30_000).unref?.()
    })
  }
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  return { ws, ready, send, evaluate }
}

/**
 * Reads every instance of every prototype class on the current page.
 *
 * Grouping by signature instead of taking the first match matters: the prototype shows a warn condition and the panel
 * may be showing an info one first, and comparing those two numbers is meaningless. Each instance is keyed by its class
 * list plus the modifier classes of its ancestors, so the two sides are compared variant to variant.
 */
// Class renames (`.member` → `.sa-panes`) are matched at the CSS level by ALIASES; the measurement needs the same
// mapping for markup, otherwise every renamed block reads as "prototype only".
const readStyles = scoped => `(() => {
  const props = ${JSON.stringify(PROPS)}
  const alias = ${JSON.stringify(ALIASES)}
  const MODIFIER = /^(is-|warn|info|success|error|muted|outline|mono|active|done|doing|todo|unknown|met|unmet|waiting|hot|draft|negative|primary|ghost|danger)/
  // Openness is a mounting difference, not a visual variant: the panel mounts its drawer only while it is open.
  const IGNORED = new Set(['is-open'])
  const out = {}
  for (const name of ${JSON.stringify(CLASSES)}) {
    // Only elements the panel paints inside its own prototype scope count: the shell's buttons share the .sa-btn
    // classes but are host chrome, and the prototype has no opinion about them.
    const twin = alias[name]
    let nodes = [...document.querySelectorAll('.' + name + (twin ? ', .' + twin : ''))]
    if (${scoped}) nodes = nodes.filter(node => node.closest('.sa-proto'))
    // Hidden blocks (the prototype keeps its rail in the DOM while another page is shown) are not a surface to compare.
    nodes = nodes.filter(node => node.getClientRects().length > 0)
    out[name] = nodes.slice(0, 6).map(el => {
      const cs = getComputedStyle(el)
      const values = {}
      for (const prop of props) values[prop] = cs[prop]
      const chain = [[...el.classList].filter(item => !item.startsWith('sa-')).sort().join('.')]
      let node = el.parentElement
      for (let depth = 0; depth < 4 && node; depth += 1) {
        const modifiers = [...node.classList].filter(item => !item.startsWith('sa-') && MODIFIER.test(item) && !IGNORED.has(item)).sort()
        if (modifiers.length) chain.push(modifiers.join('.'))
        node = node.parentElement
      }
      return { sig: chain.join(' > '), values }
    })
  }
  return out
})()`

/** Panel first has to be opened: the sidebar entry starts a session page that renders the panel. */
const OPEN_PANEL = `(() => {
  const nodes = [...document.querySelectorAll('a, button, [role="tab"], [role="button"], [role="treeitem"]')]
  const pick = nodes.find(node => (node.innerText || '').trim() === '超级智能体')
    || nodes.find(node => (node.innerText || '').includes('超级智能体'))
  if (!pick) return false
  pick.click()
  return true
})()`

const DIFF_TOLERANCE = {
  // Layout rounds to whole pixels in different containers; 1px is noise, not a mismatch.
  width: 1, height: 1, rowGap: 1, columnGap: 1, paddingTop: 1, paddingRight: 1, paddingBottom: 1, paddingLeft: 1,
  marginTop: 1, marginBottom: 1, borderRadius: 1, borderTopWidth: 0.6, minHeight: 1,
}

function near(prop, left, right) {
  const a = Number.parseFloat(left)
  const b = Number.parseFloat(right)
  if (Number.isFinite(a) && Number.isFinite(b) && a === 0 && b === 0) return true
  if (!Number.isFinite(a) || !Number.isFinite(b)) return left === right
  const tolerance = DIFF_TOLERANCE[prop] ?? 0
  return Math.abs(a - b) <= tolerance && String(left).replace(/[\d.]+/g, '') === String(right).replace(/[\d.]+/g, '')
}

// The prototype page itself is not inside `.sa-proto` (that scope is only injected into the panel), so the nav
// lookup must start from the page: `.nav [data-nav]` is the prototype's own nav, the others cover the panel.
const clickText = label => `(() => {
  const nodes = [...document.querySelectorAll('.nav [data-nav], [role="tab"], nav button, button')]
  const pick = nodes.find(node => (node.textContent || '').trim() === ${JSON.stringify(label)})
  if (!pick) return false
  pick.click()
  return true
})()`

/** The four pages the prototype draws. The prototype shows one at a time behind its nav; so does the panel. */
const PAGES = [
  { name: 'cockpit', protoNav: '驾驶舱', panelTab: '驾驶舱' },
  { name: 'flow', protoNav: '流水', panelTab: '流水' },
  { name: 'members', protoNav: '成员', panelTab: '成员' },
  { name: 'settings', protoNav: '设置', panelTab: '设置' },
]

async function waitFor(client, expression, tries = 30) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try { if (await client.evaluate(expression)) return true } catch {}
    await sleep(300)
  }
  return false
}

// `--shots <dir>` saves what was measured, so a person can look at the same pixels the numbers came from.
async function shoot(client, dir, name) {
  if (!dir) return
  const { data } = await client.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(dir, name + '.png'), Buffer.from(data, 'base64'))
}

let GOAL_HINT = ''

async function styleSnapshot(client, label) {
  if (label) {
    // Click by the tab's own label: the panel restores the last route, so an index guess lands on the wrong page.
    await client.evaluate(`(() => { const tab = [...document.querySelectorAll('.sa-topbar [role="tab"]')].find(node => (node.textContent || '').trim() === ${JSON.stringify('LABEL')}); if (tab) tab.click(); return Boolean(tab) })()`.replace('LABEL', label))
    await sleep(1500)
  }
  if (GOAL_HINT) {
    await client.evaluate(`(() => { const item = [...document.querySelectorAll('.sa-ck-rail .sa-ck-goal')].find(node => (node.textContent || '').includes(${JSON.stringify('HINT')})); if (item) item.click(); return Boolean(item) })()`.replace('HINT', GOAL_HINT))
    await sleep(900)
  }
  return client.evaluate(readStyles(true))
}

async function main() {
  const url = urlArg >= 0 ? argv[urlArg + 1] : process.env.PANEL_URL
  if (!url) { console.error('usage: node scripts/proto-pixel.mjs --url "http://127.0.0.1:5211/?token=…"'); process.exit(2) }
  const protoPath = path.join(repoRoot, 'docs/prototypes/goal-cockpit.html')
  // The prototype reproduces each screen through ?state=; its cockpit screenshot is the bootstrapping goal.
  const PROTO_STATE = { cockpit: '?state=bootstrap' }
  if (!existsSync(protoPath)) { console.error(`prototype missing: ${protoPath}`); process.exit(2) }

  // `--goal <text>` pins the cockpit to a goal whose rail card contains that text (the default walk picks the
  // bootstrapping one, which is a different shape from a converging goal).
  const goalArg = (() => {
    const index = argv.indexOf('--goal')
    return index < 0 ? '' : argv[index + 1]
  })()
  const shotsDir = (() => {
    const index = argv.indexOf('--shots')
    if (index < 0) return ''
    const dir = argv[index + 1]
    mkdirSync(dir, { recursive: true })
    return dir
  })()
  GOAL_HINT = goalArg
  const width = WIDTH
  if (!Number.isFinite(width) || width < 320) { console.error('--width needs a number, e.g. --width 1280'); process.exit(2) }
  const chromePort = await freePort()
  const userDataDir = path.join(process.env.TMPDIR ?? '/tmp', `proto-pixel-${Date.now()}`)
  const chrome = spawn(chromeBinary(), ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${userDataDir}`, `--remote-debugging-port=${chromePort}`, '--window-size=1440,900', 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore'] })

  let client
  try {
    let ready = false
    for (let attempt = 0; attempt < 60 && !ready; attempt += 1) {
      try { await fetch(`http://127.0.0.1:${chromePort}/json/version`); ready = true } catch { await sleep(500) }
    }
    if (!ready) { console.error('Chrome did not expose a CDP port'); process.exit(2) }
    const target = await (await fetch(`http://127.0.0.1:${chromePort}/json/new?about:blank`, { method: 'PUT' })).json()
    client = cdp(target.webSocketDebuggerUrl)
    await client.ready
    await client.send('Runtime.enable')
    await client.send('Page.enable')
    // 1440 wide: the prototype was reviewed at 1440, and both pages then lay out on the same grid.
    await client.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false })
    // Chrome inherits the OS colour scheme; the prototype is a light design, so emulate light or the panel's dark
    // token mapping reports itself as a dozen "mismatches".
    await client.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })

    await client.send('Page.navigate', { url: 'file://' + protoPath })
    await sleep(1500)

    await client.send('Page.navigate', { url })
    await sleep(4000)
    let opened = false
    for (let attempt = 0; attempt < 20 && !opened; attempt += 1) {
      const hasPanel = await client.evaluate(`Boolean(document.querySelector('.sa-proto'))`)
      if (hasPanel) { opened = true; break }
      await client.evaluate(OPEN_PANEL)
      await sleep(1000)
    }
    if (!opened) { console.error('panel never rendered: no .sa-proto element appeared'); process.exit(2) }

    const DECLARED = declaredByClass()
    const diffs = []
    const missing = []
    const variants = []
    const skipped = []
    let compared = 0
    const perPage = []
    const compare = (proto, panel, label) => {
      let pageDiffs = 0
      for (const name of CLASSES) {
        const protoList = proto?.[name] ?? []
        const panelList = panel?.[name] ?? []
        if (!protoList.length && !panelList.length) continue
        if (!protoList.length || !panelList.length) {
          missing.push({ page: label, name, side: protoList.length ? 'prototype' : 'panel', proto: protoList.length, panel: panelList.length })
          continue
        }
        const wanted = DECLARED.get(name) ?? new Map()
        const panelBySig = new Map(panelList.map(item => [item.sig, item]))
        let matched = false
        for (const item of protoList) {
          const twin = panelBySig.get(item.sig)
          if (!twin) continue
          matched = true
          compared += 1
          for (const prop of wanted.keys()) {
            const a = item.values[prop]
            const b = twin.values[prop]
            if (!near(prop, a, b)) { diffs.push({ page: label, name, prop, proto: a, panel: b }); pageDiffs += 1 }
          }
        }
        if (!matched) variants.push({ page: label, name })
      }
      perPage.push({ page: label, diffs: pageDiffs })
    }

    // Read every prototype page first: one navigation, four nav clicks. Navigating back and forth mid-loop made the
    // panel snapshot land on the prototype page (the earlier "0 compared" runs).
    await client.send('Page.navigate', { url: 'file://' + protoPath })
    await waitFor(client, `Boolean(document.querySelector('.rail'))`)
    const protoByPage = {}
    for (const page of PAGES) {
      await client.evaluate(clickText(page.protoNav))
      await sleep(500)
      protoByPage[page.name] = await client.evaluate(readStyles(false))
      if (shotsDir) await shoot(client, shotsDir, 'proto-' + page.name)
    }
    // The first cockpit screenshot is the bootstrapping goal; keep both states so the spec sheet has a counterpart too.
    await client.send('Page.navigate', { url: 'file://' + protoPath + PROTO_STATE.cockpit })
    await waitFor(client, `Boolean(document.querySelector('.rail'))`)
    await sleep(800)
    const bootStyles = await client.evaluate(readStyles(false))
    for (const [name, list] of Object.entries(bootStyles)) {
      if (!list?.length) continue
      const merged = protoByPage.cockpit[name] ?? []
      for (const item of list) if (!merged.some(existing => existing.sig === item.sig)) merged.push(item)
      protoByPage.cockpit[name] = merged
    }

    // Then the panel: one navigation, the sidebar entry, four tab clicks.
    await client.send('Page.navigate', { url })
    let openedPanel = false
    for (let attempt = 0; attempt < 30 && !openedPanel; attempt += 1) {
      openedPanel = await client.evaluate(`Boolean(document.querySelector('.sa-proto'))`) || await client.evaluate(OPEN_PANEL)
      await sleep(800)
    }
    if (!openedPanel) { console.error('panel never rendered: no .sa-proto element appeared'); process.exit(2) }
    // Wait for the first poll: the sheet shows a skeleton until GET engine/goals lands, and a skeleton has no rail.
    await waitFor(client, `Boolean(document.querySelector('.sa-ck-rail .sa-ck-goal') || document.querySelector('.sa-ck-empty'))`)
    // The prototype's cockpit shows a bootstrapping goal (spec sheet, warn list); pick that one when it exists, otherwise
    // the comparison silently reports the spec blocks as prototype-only.
    await client.evaluate(`(() => {
      const items = [...document.querySelectorAll('.sa-ck-rail .sa-ck-goal')]
      const pick = items.find(node => /自举|bootstrapping|规格/.test(node.textContent || ''))
      if (pick) { pick.click(); return true }
      return false
    })()`)
    await sleep(1200)
    for (const page of PAGES) {
      if (ONLY && !ONLY.includes(page.name)) continue
      compare(protoByPage[page.name], await styleSnapshot(client, page.panelTab), page.name)
      if (shotsDir) await shoot(client, shotsDir, 'panel-' + page.name)
    }

    // Drawers are their own surfaces: the prototype opens them from its own buttons, the panel from the header / the
    // collab strip / a queue row. Each is compared separately so a drawer-only block is not reported as a page element.
    const SURFACES = [
      { name: 'drawer-queue',
        proto: [`document.querySelector('[data-open-queue]')?.click()`],
        panel: [{ click: `[...document.querySelectorAll('.sa-head-tools button, .sa-topbar button')].find(node => /队列/.test(node.textContent || ''))?.click()` }],
        wait: `Boolean(document.querySelector('.sa-queue-drawer'))` },
      { name: 'drawer-ticket',
        proto: [`document.querySelector('[data-open-queue]')?.click()`, `document.querySelector('[data-ticket]')?.click()`],
        panel: [
          { click: `[...document.querySelectorAll('.sa-head-tools button, .sa-topbar button')].find(node => /队列/.test(node.textContent || ''))?.click()` },
          { waitFor: `Boolean(document.querySelector('.sa-exec-queue .sa-row-open'))`, click: `document.querySelector('.sa-exec-queue .sa-row-open')?.click()` },
        ],
        wait: `Boolean(document.querySelector('.sa-ticket-drawer'))` },
      { name: 'drawer-members',
        proto: [`document.querySelector('.collab-flow .node, [data-node]')?.click()`],
        panel: [{ click: `document.querySelector('.sa-ck-collab-node')?.click()` }],
        pickGoalWithCollab: true,
        wait: `Boolean(document.querySelector('.sa-members-drawer'))` },
    ]
    // Every drawer is measured when the instance can open it; a missing trigger is reported as skipped (data gap, not a
    // styling defect) instead of inventing a missing element.
    for (const surface of SURFACES) {
      await client.send('Page.navigate', { url: 'file://' + protoPath })
      await waitFor(client, `Boolean(document.querySelector('[data-open-queue]'))`)
      for (const step of surface.proto) { await client.evaluate(`(() => { ${step}; return true })()`); await sleep(600) }
      const protoDrawer = await client.evaluate(readStyles(false))
      await client.send('Page.navigate', { url })
      let ready = false
      for (let attempt = 0; attempt < 30 && !ready; attempt += 1) {
        ready = await client.evaluate(`Boolean(document.querySelector('.sa-proto'))`) || await client.evaluate(OPEN_PANEL)
        await sleep(800)
      }
      await waitFor(client, `Boolean(document.querySelector('.sa-ck-rail .sa-ck-goal') || document.querySelector('.sa-ck-empty'))`)
      // The panel restores the last route; drawers live on the cockpit, so go there first.
      await client.evaluate(`(() => { const tab = [...document.querySelectorAll('.sa-topbar [role="tab"]')].find(node => (node.textContent || '').trim() === '驾驶舱'); if (tab) tab.click(); return true })()`)
      await sleep(1200)
      if (surface.pickGoalWithCollab) {
        // The collab strip only exists for a goal that has participants; walk the rail until one does.
        const total = await client.evaluate(`document.querySelectorAll('.sa-ck-rail .sa-ck-goal').length`)
        for (let index = 0; index < total; index += 1) {
          await client.evaluate(`(() => { const item = document.querySelectorAll('.sa-ck-rail .sa-ck-goal')[${index}]; if (item) item.click(); return true })()`)
          await sleep(900)
          if (await client.evaluate(`Boolean(document.querySelector('.sa-ck-collab-node'))`)) break
        }
      }
      for (const step of surface.panel) {
        if (step.waitFor) await waitFor(client, step.waitFor).catch(() => false)
        await client.evaluate(`(() => { ${step.click}; return true })()`)
        await sleep(700)
      }
      const shown = await waitFor(client, surface.wait).catch(() => false)
      if (shown) compare(protoDrawer, await client.evaluate(readStyles(true)), surface.name)
      else skipped.push(surface.name)
    }

    const allowed = item => ALLOW.includes(`${item.name}.${item.prop}`) || ALLOW.includes(item.name)
    const unexpected = diffs.filter(item => !allowed(item))
    if (jsonOut) {
      console.log(JSON.stringify({ diffs, missing, unexpected, variants, skipped, perPage, allowed: diffs.length - unexpected.length }, null, 2))
    } else {
      for (const item of unexpected) console.log(`diff ${item.page} ${item.name}.${item.prop}: prototype ${item.proto} · panel ${item.panel}`)
      for (const item of missing.slice(0, 40)) console.log(`only in ${item.side} (${item.page}): .${item.name} (prototype ${item.proto}, panel ${item.panel})`)
      if (variants.length) console.log(`different variant on the page: ${variants.map(item => `${item.page}:.${item.name}`).join(', ')}`)
      console.log(`per page: ${perPage.map(item => `${item.page} ${item.diffs}`).join(' · ')}`)
      if (skipped.length) console.log(`surface skipped (needs data): ${skipped.join(', ')}`)
      console.log(`compared ${compared} class/page pairs · ${unexpected.length} unexpected differences · ${diffs.length - unexpected.length} allowed · ${missing.length} one-sided · ${variants.length} variant-skipped`)
    }
    process.exitCode = unexpected.length ? 1 : 0
  } finally {
    try { client?.ws.close() } catch {}
    chrome.kill('SIGKILL')
  }
}

main().catch(error => { console.error(String(error?.stack ?? error)); process.exit(2) })
