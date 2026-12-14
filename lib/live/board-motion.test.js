import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { loadClient } from '../../scripts/client-exports.mjs'

test('UI-02: task motion preserves identity and focus across regrouping, interrupts, and respects reduced motion', async () => {
  const require = createRequire(import.meta.url)
  const { JSDOM } = require('jsdom')
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true, url: 'http://localhost/' })
  const { window } = dom
  global.window = window; global.document = window.document; global.HTMLElement = window.HTMLElement
  global.IS_REACT_ACT_ENVIRONMENT = true
  const React = require('react')
  const { createRoot } = require('react-dom/client')
  let reduced = false
  let mediaListener
  window.matchMedia = () => ({ matches: reduced,
    addEventListener: (_name, fn) => { mediaListener = fn }, removeEventListener: () => { mediaListener = undefined } })
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return { left: Number(this.parentElement?.dataset.x ?? 0), top: 0, width: 100, height: 50 }
  }
  const motions = []
  window.HTMLElement.prototype.animate = function (frames, timing) {
    const motion = { frames, timing, cancelled: false, effect: { getComputedTiming: () => ({ progress: 0.5 }) },
      cancel() { this.cancelled = true } }
    motions.push(motion)
    return motion
  }
  const { useBoardMotion } = loadClient({ useBoardMotion: 'board-motion.js' }, { react: React })
  function Probe({ x, group = 'phase', goal = 'G-1' }) {
    const motion = useBoardMotion(goal)
    return React.createElement('section', motion, React.createElement('div', { key: group, 'data-x': x },
      React.createElement('button', { 'data-ticket-id': 'tkt_1' }, 'Same task')))
  }
  const root = createRoot(document.getElementById('root'))
  const render = async props => { await React.act(async () => { root.render(React.createElement(Probe, props)) }) }
  try {
    await render({ x: 0 })
    assert.equal(motions.length, 0, 'first read must not simulate execution')
    await React.act(async () => { document.querySelector('button').focus() })
    await render({ x: 200, group: 'member' })
    assert.equal(document.activeElement?.dataset.ticketId, 'tkt_1', 'focus follows the task across parent replacement')
    assert.equal(motions.length, 1)
    assert.equal(motions[0].frames[0].transform, 'translate(-200px, 0px)')
    await render({ x: 200, group: 'member' })
    assert.equal(motions.length, 1, 'unrelated refresh must not restart a running transition')
    await render({ x: 300, group: 'member' })
    assert.equal(motions[0].cancelled, true)
    assert.equal(motions[1].frames[0].transform, 'translate(-200px, 0px)', 'interrupt from current visual position')
    reduced = true; mediaListener()
    assert.equal(motions[1].cancelled, true)
    await render({ x: 0 })
    assert.equal(motions.length, 2, 'reduced motion keeps the new state without spatial movement')
    reduced = false
    await render({ x: 500, goal: 'G-2' })
    assert.equal(motions.length, 2, 'changing goals must not animate unrelated tasks as a handoff')
    await render({ x: 600, goal: 'G-2' })
    assert.equal(motions.length, 3)
  } finally {
    await React.act(async () => { root.unmount() })
    assert.equal(motions.at(-1)?.cancelled, true, 'unmount cancels outstanding work')
    assert.equal(mediaListener, undefined)
    dom.window.close()
  }
})

test('UI-02: a bulk regroup fades cards in place instead of flying copies that would cross each other', async () => {
  const require = createRequire(import.meta.url)
  const { JSDOM } = require('jsdom')
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true, url: 'http://localhost/' })
  const { window } = dom
  global.window = window; global.document = window.document; global.HTMLElement = window.HTMLElement
  global.IS_REACT_ACT_ENVIRONMENT = true
  const React = require('react')
  const { createRoot } = require('react-dom/client')
  window.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return { left: Number(this.parentElement?.dataset.x ?? 0), top: 0, width: 200, height: 100 }
  }
  const motions = []
  window.HTMLElement.prototype.animate = function (frames, timing) {
    const motion = { frames, timing, cancelled: false, effect: { getComputedTiming: () => ({ progress: 0.5 }) },
      cancel() { this.cancelled = true } }
    motions.push(motion)
    return motion
  }
  const { useBoardMotion } = loadClient({ useBoardMotion: 'board-motion.js' }, { react: React })
  // Two tickets; lane replacement through `key` forces React to move both nodes like a grouping change.
  function Probe({ left, right }) {
    const motion = useBoardMotion('G-1')
    return React.createElement('section', motion,
      React.createElement('div', { key: `l${left}`, 'data-x': left },
        React.createElement('button', { 'data-ticket-id': 'tkt_1' }, 'A')),
      React.createElement('div', { key: `r${right}`, 'data-x': right },
        React.createElement('button', { 'data-ticket-id': 'tkt_2' }, 'B')))
  }
  const root = createRoot(document.getElementById('root'))
  const render = async props => { await React.act(async () => { root.render(React.createElement(Probe, props)) }) }
  try {
    await render({ left: 0, right: 260 })
    assert.equal(motions.length, 0, 'first read settles without motion')
    await render({ left: 200, right: 460 })
    assert.equal(motions.length, 2, 'both moved cards are animated')
    for (const motion of motions) {
      assert.deepEqual(motion.frames, [{ opacity: 0 }, { opacity: 1 }], 'bulk regroup fades instead of flying')
    }
    assert.equal(document.querySelector('.sa-board-flight-layer'), null, 'no flight copies can cover each other')
    await render({ left: 400, right: 460 })
    assert.equal(motions.length, 3, 'a single moved card still flies')
    assert.equal(motions[2].frames[0].transform, 'translate(-200px, 0px)')
    assert.equal(document.querySelectorAll('.sa-board-flight').length, 1)
  } finally {
    await React.act(async () => { root.unmount() })
    assert.ok(motions.every(motion => motion.cancelled), 'unmount cancels flights and fades')
    dom.window.close()
  }
})
