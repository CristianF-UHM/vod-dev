/**
 * DORMANT — not imported. Controller / spatial nav parked; TV uses
 * normal pointer (mouse-emulation) until revisited.
 *
 * Samsung TV remote navigation (from header probe):
 *   D-pad → mousemove mv = ±20 on one axis
 *   OK    → click ptrType=mouse btn=0 (at cursor, not focus)
 *
 * Cursor-locked mode (default on TV):
 *   • No browser cursor behavior (no empty-click autoscroll / middle-click weirdness)
 *   • ±20 moves → spatial focus
 *   • single OK → activate .lumen-focused
 *   • triple OK (within window) → toggle cursor lock / unlock
 */

const FOCUSABLE =
  'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])'

const ARROW_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])
const ARROW_CODES = new Set([37, 38, 39, 40])
const ENTER_CODES = new Set([13, 23])

const DPAD_STEP = 20
const DPAD_TOLERANCE = 6
const STEP_COOLDOWN_MS = 140
const TRIPLE_OK_MS = 900

const CURSOR_LOCK_KEY = 'lumen.tvCursorLocked'

let focusedEl = null
let onModeChange = null
let coolUntil = 0
/** @type {'locked' | 'pointer'} */
let cursorMode = 'locked'
let tvNavActive = false

function readPersistedLock() {
  try {
    const v = sessionStorage.getItem(CURSOR_LOCK_KEY)
    if (v === '0') return false
    if (v === '1') return true
  } catch {
    /* ignore */
  }
  return true
}

function writePersistedLock(locked) {
  try {
    sessionStorage.setItem(CURSOR_LOCK_KEY, locked ? '1' : '0')
  } catch {
    /* ignore */
  }
}

function strategyFromQuery() {
  try {
    const v = new URLSearchParams(window.location.search).get('tvNav')
    if (v === 'legacy' || v === 'off' || v === 'keys') return v
  } catch {
    /* ignore */
  }
  try {
    const v = localStorage.getItem('lumen.tvNav')
    if (v === 'legacy' || v === 'off' || v === 'keys') return v
  } catch {
    /* ignore */
  }
  return 'keys'
}

function isVisible(el) {
  if (!el || el.disabled) return false
  const r = el.getBoundingClientRect()
  if (r.width < 2 || r.height < 2) return false
  const st = window.getComputedStyle(el)
  if (st.visibility === 'hidden' || st.display === 'none' || st.pointerEvents === 'none') {
    return false
  }
  return true
}

function listFocusables() {
  return [...document.querySelectorAll(FOCUSABLE)].filter(isVisible)
}

function center(r) {
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
}

function clearFocusedClass() {
  document.querySelectorAll('.lumen-focused').forEach((el) => {
    el.classList.remove('lumen-focused')
  })
}

function setFocused(el) {
  if (!el || !isVisible(el)) return
  clearFocusedClass()
  focusedEl = el
  el.classList.add('lumen-focused')
  try {
    el.focus({ preventScroll: true })
  } catch {
    /* ignore */
  }
  try {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' })
  } catch {
    /* ignore */
  }
}

function neighbor(dir) {
  const items = listFocusables()
  if (!items.length) return null

  const current =
    (focusedEl && items.includes(focusedEl) && focusedEl) ||
    (items.includes(document.activeElement) && document.activeElement) ||
    null

  if (!current) return items[0]

  const from = center(current.getBoundingClientRect())
  let best = null
  let bestScore = Infinity

  for (const el of items) {
    if (el === current) continue
    const to = center(el.getBoundingClientRect())
    const dx = to.x - from.x
    const dy = to.y - from.y

    let primary
    let secondary
    if (dir === 'left') {
      if (dx >= -4) continue
      primary = -dx
      secondary = Math.abs(dy)
    } else if (dir === 'right') {
      if (dx <= 4) continue
      primary = dx
      secondary = Math.abs(dy)
    } else if (dir === 'up') {
      if (dy >= -4) continue
      primary = -dy
      secondary = Math.abs(dx)
    } else {
      if (dy <= 4) continue
      primary = dy
      secondary = Math.abs(dx)
    }

    const score = primary + secondary * 2.2
    if (score < bestScore) {
      bestScore = score
      best = el
    }
  }

  return best
}

const SEEK_SECONDS = 10

/** Temp patch: while a Lumen video is playing, L/R seek instead of focus move. */
function findPlayingWatchVideo() {
  const video =
    document.querySelector('video[data-lumen-player]') ||
    document.querySelector('main video')
  if (!video) return null
  if (video.paused || video.ended) return null
  const r = video.getBoundingClientRect()
  if (r.width < 8 || r.height < 8) return null
  return video
}

function trySeekPlayingVideo(dir) {
  if (dir !== 'left' && dir !== 'right') return false
  const video = findPlayingWatchVideo()
  if (!video) return false

  const delta = dir === 'right' ? SEEK_SECONDS : -SEEK_SECONDS
  const duration = Number.isFinite(video.duration) ? video.duration : null
  let next = video.currentTime + delta
  if (next < 0) next = 0
  if (duration != null) next = Math.min(next, Math.max(0, duration - 0.25))
  try {
    video.currentTime = next
  } catch {
    return false
  }
  showSeekToast(delta)
  return true
}

let seekToastTimer = null
function showSeekToast(delta) {
  let el = document.getElementById('lumen-seek-toast')
  if (!el) {
    el = document.createElement('div')
    el.id = 'lumen-seek-toast'
    el.setAttribute('aria-live', 'polite')
    el.style.cssText =
      'position:fixed;left:50%;bottom:12%;transform:translateX(-50%);z-index:9999;' +
      'padding:0.6rem 1rem;border-radius:0.5rem;background:rgba(0,0,0,0.75);' +
      'color:#fff;font:600 14px/1.2 system-ui,sans-serif;pointer-events:none;'
    document.body.appendChild(el)
  }
  el.textContent = delta > 0 ? `+${delta}s →` : `← ${delta}s`
  el.style.opacity = '1'
  clearTimeout(seekToastTimer)
  seekToastTimer = setTimeout(() => {
    el.style.opacity = '0'
  }, 700)
}

function moveFocus(dir) {
  // Playing player: left/right skip; up/down still move focus (Back, etc.)
  if (trySeekPlayingVideo(dir)) return
  const next = neighbor(dir)
  if (next) setFocused(next)
}

function dirFromSamsungMove(dx, dy) {
  const ax = Math.abs(dx)
  const ay = Math.abs(dy)
  const near = (v, target) => Math.abs(v - target) <= DPAD_TOLERANCE
  const nearZero = (v) => Math.abs(v) <= DPAD_TOLERANCE

  if (near(ax, DPAD_STEP) && nearZero(dy)) return dx > 0 ? 'right' : 'left'
  if (near(ay, DPAD_STEP) && nearZero(dx)) return dy > 0 ? 'down' : 'up'
  if (ax >= DPAD_STEP && ax > ay * 1.5) return dx > 0 ? 'right' : 'left'
  if (ay >= DPAD_STEP && ay > ax * 1.5) return dy > 0 ? 'down' : 'up'
  return null
}

function arrowDir(e) {
  if (ARROW_KEYS.has(e.key)) {
    return { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[e.key]
  }
  const code = e.keyCode || e.which
  if (ARROW_CODES.has(code)) {
    return { 38: 'up', 40: 'down', 37: 'left', 39: 'right' }[code]
  }
  return null
}

function isEnter(e) {
  return e.key === 'Enter' || ENTER_CODES.has(e.keyCode) || ENTER_CODES.has(e.which)
}

function inEditable(el) {
  const tag = el?.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable
}

function setCursorLocked(locked) {
  cursorMode = locked ? 'locked' : 'pointer'
  writePersistedLock(locked)
  const root = document.documentElement
  root.classList.add('lumen-tv')
  root.classList.toggle('lumen-nav-keys', locked)
  root.classList.toggle('lumen-cursor-locked', locked)
  root.classList.toggle('lumen-nav-pointer', !locked)
  if (locked) {
    root.style.cursor = 'none'
    if (document.body) document.body.style.cursor = 'none'
  } else {
    root.style.cursor = ''
    if (document.body) document.body.style.cursor = ''
  }
  onModeChange?.(
    locked ? 'cursor-locked · triple-OK unlocks' : 'cursor-unlocked · triple-OK locks'
  )
}

/**
 * Tizen keeps a painted cursor sprite until a pointer event lands —
 * CSS `cursor:none` alone after SPA navigation is not enough (OK "fixes"
 * it because OK generates real mouse events). Fake a zero-delta move.
 */
function forceTizenCursorRefresh() {
  if (!tvNavActive || !readPersistedLock()) return
  setCursorLocked(true)
  const root = document.documentElement
  root.classList.remove('lumen-cursor-locked')
  void root.offsetHeight
  root.classList.add('lumen-cursor-locked')
  root.style.cursor = 'none'
  if (document.body) document.body.style.cursor = 'none'

  try {
    const target = document.elementFromPoint(1, 1) || document.body || root
    const opts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: 1,
      clientY: 1,
      screenX: 1,
      screenY: 1,
      movementX: 0,
      movementY: 0,
      buttons: 0,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    }
    target.dispatchEvent(new PointerEvent('pointermove', opts))
    target.dispatchEvent(new MouseEvent('mousemove', opts))
  } catch {
    try {
      window.dispatchEvent(
        new MouseEvent('mousemove', {
          bubbles: true,
          clientX: 1,
          clientY: 1,
          movementX: 0,
          movementY: 0,
        })
      )
    } catch {
      /* ignore */
    }
  }
}

/** Re-apply lock + focus after route changes (cursor often comes back on Tizen). */
export function reassertTvNavAfterRoute() {
  if (!tvNavActive) return
  const locked = readPersistedLock()
  setCursorLocked(locked)
  forceTizenCursorRefresh()

  requestAnimationFrame(() => {
    forceTizenCursorRefresh()
    const first = listFocusables()[0]
    if (first && readPersistedLock()) setFocused(first)
  })

  // Staggered — view may paint late; OK works because it fires a real event
  for (const ms of [50, 150, 300, 600]) {
    setTimeout(() => {
      if (!tvNavActive || !readPersistedLock()) return
      forceTizenCursorRefresh()
    }, ms)
  }
}

function killEvent(e) {
  e.preventDefault()
  e.stopPropagation()
  e.stopImmediatePropagation?.()
}

/**
 * @param {{ onModeChange?: (mode: string) => void }} [opts]
 * @returns {() => void}
 */
export function enableTvPointerNav(opts = {}) {
  onModeChange = opts.onModeChange || null
  const strategy = strategyFromQuery()

  if (strategy === 'off') {
    onModeChange?.('off')
    return () => {}
  }

  tvNavActive = true
  document.documentElement.classList.add('lumen-tv')
  // Restore lock across reloads; default locked (unless legacy)
  setCursorLocked(strategy === 'legacy' ? false : readPersistedLock())

  let lastX = null
  let lastY = null
  /** @type {number[]} timestamps of recent OK presses */
  let okTimes = []
  let lastOkAt = 0
  /** True while we fire a synthetic click on the focused control — don't re-intercept. */
  let passThroughClick = false

  function onKeyDown(e) {
    if (inEditable(document.activeElement)) return
    const dir = arrowDir(e)
    if (dir) {
      killEvent(e)
      moveFocus(dir)
      return
    }
    if (isEnter(e)) {
      killEvent(e)
      handleOk()
    }
  }

  function blockHover(e) {
    if (cursorMode !== 'locked') return
    e.stopPropagation()
    e.stopImmediatePropagation?.()
  }

  function onPointerMove(e) {
    let dx = e.movementX
    let dy = e.movementY

    if (dx == null || dy == null || (dx === 0 && dy === 0 && lastX != null)) {
      if (lastX == null) {
        lastX = e.clientX
        lastY = e.clientY
        return
      }
      if ((e.movementX === 0 || e.movementX == null) && (e.movementY === 0 || e.movementY == null)) {
        dx = e.clientX - lastX
        dy = e.clientY - lastY
      }
    }
    lastX = e.clientX
    lastY = e.clientY

    if (cursorMode !== 'locked' && strategy !== 'legacy') return

    const dir = dirFromSamsungMove(dx || 0, dy || 0)
    if (!dir) return
    if (Date.now() < coolUntil) return

    coolUntil = Date.now() + STEP_COOLDOWN_MS
    moveFocus(dir)
  }

  function activateFocused() {
    const el = focusedEl && isVisible(focusedEl) ? focusedEl : null
    if (!el) return false
    const keepLocked = cursorMode === 'locked'
    passThroughClick = true
    try {
      el.click()
    } finally {
      passThroughClick = false
    }
    // Click / route change resurfaces the Tizen cursor until a pointer event
    if (keepLocked) {
      forceTizenCursorRefresh()
      setTimeout(() => forceTizenCursorRefresh(), 50)
      setTimeout(() => forceTizenCursorRefresh(), 200)
      setTimeout(() => forceTizenCursorRefresh(), 500)
    }
    return true
  }

  function handleOk() {
    const now = Date.now()
    if (now - lastOkAt < 100) return
    lastOkAt = now

    okTimes = okTimes.filter((t) => now - t < TRIPLE_OK_MS)
    okTimes.push(now)

    if (okTimes.length >= 3) {
      okTimes = []
      setCursorLocked(cursorMode !== 'locked')
      return
    }

    if (cursorMode !== 'locked') return
    activateFocused()
  }

  /**
   * Locked: stop browser autoscroll / weird button modes, but still allow
   * the `click` event through when possible (Samsung OK = click).
   */
  function onPrimaryDown(e) {
    if (inEditable(e.target)) return
    if (e.button != null && e.button !== 0) {
      if (cursorMode === 'locked') killEvent(e)
      return
    }
    if (cursorMode === 'locked') {
      // preventDefault stops empty-space autoscroll; click may still fire on Tizen
      e.preventDefault()
      e.stopPropagation()
    }
  }

  function onPrimaryUp(e) {
    if (inEditable(e.target)) return
    if (e.button != null && e.button !== 0) {
      if (cursorMode === 'locked') killEvent(e)
      return
    }
    if (cursorMode === 'locked') {
      e.preventDefault()
      e.stopPropagation()
      // Backup if `click` was suppressed by preventDefault on down
      handleOk()
    } else {
      handleOk() // count toward triple re-lock only
    }
  }

  function onClickFallback(e) {
    if (passThroughClick) return // our activateFocused() — let it proceed
    if (inEditable(e.target)) return

    if (cursorMode === 'locked') {
      killEvent(e)
      handleOk()
      return
    }
    // Unlocked: native click; pointerup already counted for triple
  }

  function onAuxClick(e) {
    if (cursorMode === 'locked') killEvent(e)
  }

  function onContextMenu(e) {
    if (cursorMode === 'locked') killEvent(e)
  }

  function onWheel(e) {
    if (cursorMode === 'locked') killEvent(e)
  }

  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('pointerover', blockHover, true)
  document.addEventListener('mouseover', blockHover, true)
  document.addEventListener('mouseenter', blockHover, true)
  document.addEventListener('pointermove', onPointerMove, { capture: true, passive: true })
  document.addEventListener('mousemove', onPointerMove, { capture: true, passive: true })
  document.addEventListener('mousedown', onPrimaryDown, true)
  document.addEventListener('mouseup', onPrimaryUp, true)
  document.addEventListener('pointerdown', onPrimaryDown, true)
  document.addEventListener('pointerup', onPrimaryUp, true)
  document.addEventListener('click', onClickFallback, true)
  document.addEventListener('auxclick', onAuxClick, true)
  document.addEventListener('contextmenu', onContextMenu, true)
  document.addEventListener('wheel', onWheel, { capture: true, passive: false })

  const first = listFocusables()[0]
  if (first) setFocused(first)

  return () => {
    document.removeEventListener('keydown', onKeyDown, true)
    document.removeEventListener('pointerover', blockHover, true)
    document.removeEventListener('mouseover', blockHover, true)
    document.removeEventListener('mouseenter', blockHover, true)
    document.removeEventListener('pointermove', onPointerMove, true)
    document.removeEventListener('mousemove', onPointerMove, true)
    document.removeEventListener('mousedown', onPrimaryDown, true)
    document.removeEventListener('mouseup', onPrimaryUp, true)
    document.removeEventListener('pointerdown', onPrimaryDown, true)
    document.removeEventListener('pointerup', onPrimaryUp, true)
    document.removeEventListener('click', onClickFallback, true)
    document.removeEventListener('auxclick', onAuxClick, true)
    document.removeEventListener('contextmenu', onContextMenu, true)
    document.removeEventListener('wheel', onWheel, true)
    tvNavActive = false
    clearFocusedClass()
    document.documentElement.style.cursor = ''
    if (document.body) document.body.style.cursor = ''
    document.documentElement.classList.remove(
      'lumen-tv',
      'lumen-nav-keys',
      'lumen-nav-pointer',
      'lumen-cursor-locked'
    )
    onModeChange = null
    focusedEl = null
  }
}

export function isTvKind(kind) {
  return kind === 'tv' || kind === 'tv?'
}

export function getTvNavStrategy() {
  return strategyFromQuery()
}
