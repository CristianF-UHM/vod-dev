/**
 * Seek while a video is playing.
 *
 * Keyboard (always): ArrowLeft / ArrowRight
 *   2 presses in a burst → ±10s
 *   4 presses in a burst → ±80s (1:20)
 *
 * TV D-pad (TV only): mousemove with |dx| === 20 (dy ≈ 0), same burst rules.
 * Continuous hold/drag moves are ignored.
 */

const DPAD_STEP = 20
/** Tight — reject anything that isn't a single D-pad tick. */
const DPAD_TOLERANCE = 2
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

function near(v, target) {
  return Math.abs(v - target) <= DPAD_TOLERANCE
}

function nearZero(v) {
  return Math.abs(v) <= DPAD_TOLERANCE
}

/**
 * Only exact ±20px horizontal D-pad ticks.
 * @returns {'left'|'right'|null}
 */
function horizontalDirFromDelta(dx, dy) {
  const ax = Math.abs(dx)
  const ay = Math.abs(dy)
  if (near(ax, DPAD_STEP) && nearZero(dy)) return dx > 0 ? 'right' : 'left'
  return null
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
 * @returns {() => void} stop
 */
export function enableRemoteSeek(getVideo) {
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

  let lastX = null
  let lastY = null

  function onMove(e) {
    const x = e.clientX
    const y = e.clientY
    if (lastX == null || lastY == null) {
      lastX = x
      lastY = y
      return
    }

    const dx = x - lastX
    const dy = y - lastY
    lastX = x
    lastY = y

    if (dx === 0 && dy === 0) return

    const video = getVideo?.()
    if (!video || video.paused || video.ended) {
      resetBurst()
      return
    }

    const dir = horizontalDirFromDelta(dx, dy)
    if (!dir) {
      if (Math.abs(dx) > DPAD_TOLERANCE || Math.abs(dy) > DPAD_TOLERANCE) {
        resetBurst()
      }
      return
    }

    noteTap(dir)
  }

  document.addEventListener('keydown', onKeyDown, true)

  const tv = isLikelyTv()
  if (tv) {
    document.addEventListener('mousemove', onMove, { capture: true, passive: true })
  }

  return () => {
    document.removeEventListener('keydown', onKeyDown, true)
    if (tv) document.removeEventListener('mousemove', onMove, true)
    resetBurst()
    lastX = null
    lastY = null
  }
}
