/**
 * Samsung TV remote L/R seek while a video is playing.
 * D-pad → mousemove steps of ±20px on one axis.
 *
 *   2 steps in a burst → ±10s
 *   4 steps in a burst → ±80s (1:20)
 */

const DPAD_STEP = 20
const DPAD_TOLERANCE = 6
const BURST_IDLE_MS = 480
const STEP_COOLDOWN_MS = 110
const SEEK_SHORT = 10
const SEEK_LONG = 80

function near(v, target) {
  return Math.abs(v - target) <= DPAD_TOLERANCE
}

function nearZero(v) {
  return Math.abs(v) <= DPAD_TOLERANCE
}

/** @returns {'left'|'right'|null} */
function horizontalDirFromDelta(dx, dy) {
  const ax = Math.abs(dx)
  const ay = Math.abs(dy)
  if (near(ax, DPAD_STEP) && nearZero(dy)) return dx > 0 ? 'right' : 'left'
  if (ax >= DPAD_STEP && ax > ay * 1.5) return dx > 0 ? 'right' : 'left'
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
  const label = abs >= 60 ? `${Math.floor(abs / 60)}:${String(abs % 60).padStart(2, '0')}` : `${abs}s`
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
  let lastX = null
  let lastY = null
  /** @type {'left'|'right'|null} */
  let burstDir = null
  let burstCount = 0
  let burstTimer = null
  let coolUntil = 0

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

    const video = getVideo?.()
    if (!video || video.paused || video.ended) {
      resetBurst()
      return
    }

    const dir = horizontalDirFromDelta(dx, dy)
    if (!dir) return

    const now = Date.now()
    if (now < coolUntil) return
    coolUntil = now + STEP_COOLDOWN_MS

    if (burstDir && dir !== burstDir) {
      flushBurst()
    }

    if (burstDir !== dir) {
      burstDir = dir
      burstCount = 0
    }
    burstCount += 1

    if (burstTimer) clearTimeout(burstTimer)

    // Hit long-seek threshold — apply immediately
    if (burstCount >= 4) {
      flushBurst()
      return
    }

    burstTimer = setTimeout(flushBurst, BURST_IDLE_MS)
  }

  document.addEventListener('mousemove', onMove, { capture: true, passive: true })

  return () => {
    document.removeEventListener('mousemove', onMove, true)
    resetBurst()
    lastX = null
    lastY = null
  }
}
