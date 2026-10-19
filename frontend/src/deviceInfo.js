/**
 * DORMANT — not imported. Header device label parked with TV nav.
 * Best-effort — smart TVs often spoof desktop Chrome.
 */

function mq(query) {
  try {
    return window.matchMedia(query).matches
  } catch {
    return false
  }
}

function guessKind(ua) {
  const s = ua.toLowerCase()
  if (/tizen|webos|web0s|smart-tv|smarttv|viera|bravia|appletv|googletv|android tv|aftb|aftt|aftm|firetv|crkey|hbbtv/.test(s)) {
    return 'tv'
  }
  if (/ipad|tablet|kindle|silk|playbook/.test(s)) return 'tablet'
  if (/mobi|iphone|ipod|android(?!.*tv)/.test(s)) return 'phone'
  // Coarse pointer + large screen often means TV-in-desktop-UA mode
  if (mq('(pointer: coarse)') && mq('(min-width: 900px)') && !mq('(hover: hover)')) {
    return 'tv?'
  }
  if (mq('(pointer: coarse)') || navigator.maxTouchPoints > 0) return 'touch'
  return 'desktop'
}

export function detectDeviceInfo() {
  if (typeof window === 'undefined') {
    return { label: 'ssr', detail: '' }
  }

  const ua = navigator.userAgent || ''
  const kind = guessKind(ua)
  const pointer = mq('(pointer: coarse)') ? 'coarse' : mq('(pointer: fine)') ? 'fine' : 'unknown'
  const hover = mq('(hover: hover)') ? 'hover' : 'no-hover'
  const touch = navigator.maxTouchPoints || 0
  const w = window.innerWidth
  const h = window.innerHeight

  const bits = [
    kind,
    `ptr:${pointer}`,
    hover,
    touch ? `touch:${touch}` : null,
    `${w}×${h}`,
  ].filter(Boolean)

  return {
    kind,
    label: bits.join(' · '),
    detail: ua.slice(0, 120),
  }
}
