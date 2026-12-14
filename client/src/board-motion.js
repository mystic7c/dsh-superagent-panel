import { useEffect, useLayoutEffect, useRef } from './react.js'

/** FLIP only existing task identities. Initial reads do not invent an execution sequence. */
export function useBoardMotion(goalId) {
  const board = useRef(null)
  const previous = useRef(new Map())
  const animations = useRef(new Map())
  const fades = useRef(new Set())
  const focused = useRef('')
  const owner = useRef(goalId)
  const layer = useRef(null)
  const dispose = entry => {
    entry.animation.cancel(); entry.clone.remove(); entry.element.style.opacity = entry.opacity
  }
  const measure = () => new Map([...(board.current?.querySelectorAll('[data-ticket-id]') ?? [])]
    .map(element => [element.dataset.ticketId, { element, rect: element.getBoundingClientRect() }]))
  const stop = () => {
    for (const entry of animations.current.values()) dispose(entry)
    animations.current.clear(); layer.current?.remove(); layer.current = null
    for (const fade of fades.current) fade.cancel()
    fades.current.clear()
  }
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const reset = () => { stop(); previous.current = measure() }
    window.addEventListener('resize', reset)
    document.addEventListener('scroll', reset, true)
    document.addEventListener('visibilitychange', reset)
    media.addEventListener?.('change', reset)
    return () => {
      window.removeEventListener('resize', reset)
      document.removeEventListener('scroll', reset, true)
      document.removeEventListener('visibilitychange', reset)
      media.removeEventListener?.('change', reset)
      stop(); previous.current.clear()
    }
  }, [])
  useLayoutEffect(() => {
    const next = measure()
    const origin = board.current?.getBoundingClientRect()
    const canMove = owner.current === goalId && !document.hidden
      && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const moves = []
    for (const [id, current] of next) {
      const last = previous.current.get(id)
      const running = animations.current.get(id)
      if (canMove && running && last?.element === current.element
        && last.rect.left === current.rect.left && last.rect.top === current.rect.top) continue
      let from = last?.rect
      if (running) {
        // Compute the interrupted visual position even when React replaced the node in a different lane.
        const progress = running.animation.effect?.getComputedTiming().progress ?? 1
        from = { left: running.from.left + (running.to.left - running.from.left) * progress,
          top: running.from.top + (running.to.top - running.from.top) * progress }
        dispose(running); animations.current.delete(id)
      }
      if (!canMove || !from || !current.rect.width || typeof current.element.animate !== 'function') continue
      const x = from.left - current.rect.left, y = from.top - current.rect.top
      if (Math.abs(x) + Math.abs(y) < 2) continue
      moves.push({ id, current, from, x, y })
    }
    // Two copies flying at once can cross and hide each other's state text, so a bulk regroup fades cards into
    // their settled position instead. Upgrade to per-pair path checks only if parallel lane shifts need a flight.
    if (moves.length > 1) {
      for (const { current } of moves) {
        const fade = current.element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' })
        fades.current.add(fade)
        fade.onfinish = () => fades.current.delete(fade)
      }
    } else {
      for (const { id, current, from, x, y } of moves) {
        if (!layer.current) {
          layer.current = document.createElement('div')
          layer.current.className = 'sa-board-flight-layer'
          layer.current.setAttribute('aria-hidden', 'true')
          board.current.appendChild(layer.current)
        }
        const clone = current.element.cloneNode(true)
        clone.removeAttribute('data-ticket-id'); clone.removeAttribute('id'); clone.tabIndex = -1
        clone.classList.add('sa-board-flight')
        Object.assign(clone.style, { position: 'absolute', margin: '0',
          left: `${current.rect.left - origin.left}px`, top: `${current.rect.top - origin.top}px`,
          width: `${current.rect.width}px`, height: `${current.rect.height}px`, opacity: '1' })
        layer.current.appendChild(clone)
        const opacity = current.element.style.opacity
        current.element.style.opacity = '0'
        const animation = clone.animate([
          { transform: `translate(${x}px, ${y}px)` }, { transform: 'translate(0, 0)' },
        ], { duration: 650, easing: 'cubic-bezier(.16,1,.3,1)' })
        const entry = { animation, from, to: current.rect, clone, element: current.element, opacity }
        animations.current.set(id, entry)
        animation.onfinish = () => {
          if (animations.current.get(id) !== entry) return
          dispose(entry); animations.current.delete(id)
          if (!animations.current.size) { layer.current?.remove(); layer.current = null }
        }
      }
    }
    for (const [id, entry] of animations.current) if (!next.has(id)) {
      dispose(entry); animations.current.delete(id)
    }
    if (!animations.current.size) { layer.current?.remove(); layer.current = null }
    if (owner.current !== goalId) focused.current = ''
    owner.current = goalId
    previous.current = next
    if (focused.current && document.activeElement === document.body) {
      next.get(focused.current)?.element.focus({ preventScroll: true })
    }
  })
  return { ref: board,
    onFocusCapture: event => { focused.current = event.target.closest?.('[data-ticket-id]')?.dataset.ticketId ?? '' },
    onBlurCapture: event => { if (event.relatedTarget && !board.current?.contains(event.relatedTarget)) focused.current = '' },
  }
}
