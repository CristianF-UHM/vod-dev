/**
 * Seek while a video is playing.
 *
 * Keyboard (desktop): ArrowLeft / ArrowRight
 *   2 presses in a burst → ±10s
 *   4 presses in a burst → ±80s (1:20)
 *
 * TV D-pad (also listened for when the set does not look like a TV,
 * because some sets only send this pointer step):
 *   Right/Left, Down, Right/Left → ±10s, on the third press
 *   Right/Left, Up, Right/Left → ±80s (1:20), on the third press
 *   Right, Down, Left, Right → next episode, on the fourth press
 *   Left, Down, Right, Left → previous episode, on the fourth press
 *   A gap of 1s before the pattern finishes resets it and does not seek.
 *   One click is one mousemove. movementX/movementY is ±20.
 *   The client position only changes by about ±16, so that number is ignored.
 *   Positive movementY is down, negative is up. A lone press does not seek.
 */

const DPAD_MIN = 18
const DPAD_MAX = 22
/** The axis that did not move must stay inside this. */
const DPAD_CROSS = 4
const TV_STEP_MS = 1000
const TV_BURST_MS = 100

/** Wait for more taps before committing (slow double/quad presses). */
const BURST_IDLE_MS = 900
/**
 * Only drop near-simultaneous duplicate events (some TVs fire 2 mousemoves
 * per click). Real double-taps are slower than this.
 */
const MIN_TAP_GAP_MS = 40
const SEEK_SHORT = 10
const SEEK_LONG = 80

function mq(query) {
  try {
    return window.matchMedia(query).matches
  } catch {
    return false
  }
}

/** Best-effort TV detection (smart TVs often spoof desktop Chrome). */
export function isLikelyTv() {
  if (typeof window === 'undefined') return false
  const ua = (navigator.userAgent || '').toLowerCase()
  if (
    /tizen|webos|web0s|smart-tv|smarttv|viera|bravia|appletv|googletv|android tv|aftb|aftt|aftm|firetv|crkey|hbbtv/.test(
      ua
    )
  ) {
    return true
  }
  // Coarse pointer + large screen, no hover → often TV-in-desktop-UA mode
  if (mq('(pointer: coarse)') && mq('(min-width: 900px)') && !mq('(hover: hover)')) {
    return true
  }
  // Explicit override for testing: ?tv=1 or localStorage lumen.forceTv=1
  try {
    if (new URLSearchParams(window.location.search).get('tv') === '1') return true
    if (localStorage.getItem('lumen.forceTv') === '1') return true
  } catch {
    /* ignore */
  }
  return false
}

/**
 * One D-pad tick. Horizontal or vertical only; diagonals do not count.
 * @returns {'left'|'right'|'up'|'down'|null}
 */
export function dpadStep(dx, dy) {
  const ax = Math.abs(dx)
  const ay = Math.abs(dy)
  if (ax >= DPAD_MIN && ax <= DPAD_MAX && ay <= DPAD_CROSS) {
    return dx > 0 ? 'right' : 'left'
  }
  if (ay >= DPAD_MIN && ay <= DPAD_MAX && ax <= DPAD_CROSS) {
    return dy > 0 ? 'down' : 'up'
  }
  return null
}

/**
 * TV seek sequence. `onCommit` receives signed seconds (+ forward).
 * `timing.onEpisode` receives 'next' or 'prev' for the four-press episode change.
 * @param {(deltaSeconds: number) => void} onCommit
 * @param {{ windowMs?: number, burstMs?: number, now?: () => number, schedule?: (fn: () => void, ms: number) => unknown, cancel?: (id: unknown) => void, onEpisode?: (which: 'next'|'prev') => void }} [timing]
 */
export function createTvSeekController(onCommit, timing = {}) {
  const windowMs = timing.windowMs ?? TV_STEP_MS
  const burstMs = timing.burstMs ?? TV_BURST_MS
  const onEpisode = timing.onEpisode || (() => {})
  const nowFn = timing.now ?? (() => Date.now())
  const schedule = timing.schedule ?? ((fn, ms) => setTimeout(fn, ms))
  const cancel = timing.cancel ?? ((id) => clearTimeout(id))

  /** @type {'left'|'right'|null} */
  let dir = null
  /** @type {'short'|'long'|null} */
  let size = null
  /** @type {'idle'|'expectV'|'expectH'|'expectReturn'} */
  let phase = 'idle'
  /** @type {unknown} */
  let timer = null
  /** @type {'left'|'right'|'up'|'down'|null} */
  let burstDir = null
  let burstUntil = 0

  function reset() {
    dir = null
    size = null
    phase = 'idle'
    burstDir = null
    burstUntil = 0
    if (timer != null) {
      cancel(timer)
      timer = null
    }
  }

  function arm() {
    if (timer != null) cancel(timer)
    const id = schedule(() => {
      if (timer !== id) return
      timer = null
      reset()
    }, windowMs)
    timer = id
  }

  function beginBurst(step, now) {
    burstDir = step
    burstUntil = now + burstMs
  }

  /**
   * @param {'left'|'right'|'up'|'down'} step
   * @param {number} [at]
   */
  function push(step, at) {
    const now = at ?? nowFn()
    if (burstDir === step && now < burstUntil) return

    if (phase === 'expectReturn') {
      if ((step === 'left' || step === 'right') && step === dir) {
        const which = dir === 'right' ? 'next' : 'prev'
        reset()
        onEpisode(which)
        return
      }
      if (step === 'up' || step === 'down') {
        reset()
        return
      }
    }

    if (step === 'up' || step === 'down') {
      if (phase !== 'expectV' || !dir) return
      beginBurst(step, now)
      size = step === 'up' ? 'long' : 'short'
      phase = 'expectH'
      arm()
      return
    }

    if (step !== 'left' && step !== 'right') return

    if (phase === 'expectH' && step === dir && size) {
      const magnitude = size === 'long' ? SEEK_LONG : SEEK_SHORT
      const delta = dir === 'right' ? magnitude : -magnitude
      reset()
      onCommit(delta)
      return
    }

    // Right, Down, Left waits for Right to play the next episode.
    // Left, Down, Right waits for Left to go back one.
    if (
      phase === 'expectH' &&
      size === 'short' &&
      dir &&
      step === (dir === 'right' ? 'left' : 'right')
    ) {
      beginBurst(step, now)
      phase = 'expectReturn'
      arm()
      return
    }

    // Idle, the opposite direction, or a repeated direction while waiting
    // for Up or Down: this press starts the command over.
    beginBurst(step, now)
    dir = step
    size = null
    phase = 'expectV'
    arm()
  }

  return { push, stop: reset }
}

function seekVideo(video, seconds) {
  if (!video) return false
  const duration = Number.isFinite(video.duration) ? video.duration : null
  let next = video.currentTime + seconds
  if (next < 0) next = 0
  if (duration != null) next = Math.min(next, Math.max(0, duration - 0.25))
  try {
    video.currentTime = next
  } catch {
    return false
  }
  showSeekToast(seconds)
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
      'padding:0.65rem 1.1rem;border-radius:0.5rem;background:rgba(0,0,0,0.78);' +
      'color:#fff;font:600 15px/1.2 system-ui,sans-serif;pointer-events:none;' +
      'transition:opacity 180ms ease;'
    document.body.appendChild(el)
  }
  const abs = Math.abs(delta)
  const label =
    abs >= 60 ? `${Math.floor(abs / 60)}:${String(abs % 60).padStart(2, '0')}` : `${abs}s`
  el.textContent = delta > 0 ? `+${label} →` : `← −${label}`
  el.style.opacity = '1'
  clearTimeout(seekToastTimer)
  seekToastTimer = setTimeout(() => {
    el.style.opacity = '0'
  }, 900)
}

/**
 * @param {() => HTMLVideoElement | null | undefined} getVideo
 * @param {{ onEpisode?: (which: 'next'|'prev') => void }} [hooks]
 * @returns {() => void} stop
 */
export function enableRemoteSeek(getVideo, hooks = {}) {
  let burstDir = null
  let burstCount = 0
  let burstTimer = null
  let lastTapAt = 0

  function resetBurst() {
    burstDir = null
    burstCount = 0
    if (burstTimer) {
      clearTimeout(burstTimer)
      burstTimer = null
    }
  }

  function flushBurst() {
    const dir = burstDir
    const count = burstCount
    resetBurst()
    if (!dir || count < 2) return

    const video = getVideo?.()
    if (!video || video.paused || video.ended) return

    const seconds = count >= 4 ? SEEK_LONG : SEEK_SHORT
    seekVideo(video, dir === 'right' ? seconds : -seconds)
  }

  /**
   * @param {'left'|'right'} dir
   */
  function noteTap(dir) {
    const video = getVideo?.()
    if (!video || video.paused || video.ended) {
      resetBurst()
      return
    }

    const now = Date.now()
    if (now - lastTapAt < MIN_TAP_GAP_MS) return
    lastTapAt = now

    if (burstDir && dir !== burstDir) {
      flushBurst()
    }

    if (burstDir !== dir) {
      burstDir = dir
      burstCount = 0
    }
    burstCount += 1

    if (burstTimer) clearTimeout(burstTimer)

    if (burstCount >= 4) {
      flushBurst()
      return
    }

    burstTimer = setTimeout(flushBurst, BURST_IDLE_MS)
  }

  function onKeyDown(e) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    // Ignore key-repeat from holding the button — we count discrete presses.
    if (e.repeat) return

    const video = getVideo?.()
    if (!video || video.paused || video.ended) return

    // Don't steal arrows from inputs / focusable UI.
    const tag = (e.target && e.target.tagName) || ''
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return

    e.preventDefault()
    noteTap(e.key === 'ArrowRight' ? 'right' : 'left')
  }

  const tvSeek = createTvSeekController(
    (delta) => {
      const video = getVideo?.()
      if (!video || video.paused || video.ended) return
      seekVideo(video, delta)
    },
    {
      onEpisode(which) {
        const video = getVideo?.()
        if (!video || video.paused || video.ended) return
        hooks.onEpisode?.(which)
      },
    },
  )

  function onMove(e) {
    const dx = e.movementX || 0
    const dy = e.movementY || 0
    if (dx === 0 && dy === 0) return

    const step = dpadStep(dx, dy)
    if (!step) return

    const video = getVideo?.()
    if (!video || video.paused || video.ended) {
      tvSeek.stop()
      return
    }

    tvSeek.push(step)
  }

  document.addEventListener('mousemove', onMove, { capture: true, passive: true })
  if (!isLikelyTv()) {
    document.addEventListener('keydown', onKeyDown, true)
  }

  return () => {
    document.removeEventListener('keydown', onKeyDown, true)
    document.removeEventListener('mousemove', onMove, true)
    resetBurst()
    tvSeek.stop()
  }
}
