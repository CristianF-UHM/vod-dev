/**
 * DORMANT — not imported. Header input probe parked with TV nav.
 * Shows what the browser actually emits for D-pad / OK / pointer.
 */

const KEY_EVENTS = ['keydown', 'keyup', 'keypress']
const POINTER_EVENTS = [
  'pointerdown',
  'pointerup',
  'pointermove',
  'mousedown',
  'mouseup',
  'mousemove',
  'click',
  'auxclick',
  'contextmenu',
  'wheel',
]

function summarize(e) {
  const t = e.type
  if (t.startsWith('key')) {
    return [
      t,
      `key=${JSON.stringify(e.key)}`,
      `code=${e.code || '—'}`,
      `keyCode=${e.keyCode ?? '—'}`,
      `which=${e.which ?? '—'}`,
      e.repeat ? 'repeat' : null,
      e.ctrlKey ? 'ctrl' : null,
      e.altKey ? 'alt' : null,
      e.metaKey ? 'meta' : null,
    ]
      .filter(Boolean)
      .join(' ')
  }

  const bits = [
    t,
    e.pointerType ? `ptrType=${e.pointerType}` : null,
    `btn=${e.button ?? '—'}`,
    `buttons=${e.buttons ?? '—'}`,
    `x=${Math.round(e.clientX ?? 0)},y=${Math.round(e.clientY ?? 0)}`,
  ]

  if ('movementX' in e || 'movementY' in e) {
    bits.push(`mv=${Math.round(e.movementX || 0)},${Math.round(e.movementY || 0)}`)
  }

  return bits.filter(Boolean).join(' ')
}

/**
 * @param {(payload: { last: string, recent: string[], counts: Record<string, number> }) => void} onUpdate
 * @returns {() => void}
 */
export function startRemoteProbe(onUpdate) {
  const recent = []
  const counts = Object.create(null)
  let lastMoveAt = 0
  let lastLine = 'waiting for input…'

  function push(line, type, throttleMove = false) {
    if (throttleMove) {
      const now = Date.now()
      if (now - lastMoveAt < 120) {
        // still update "last" lightly without flooding recent
        lastLine = line
        onUpdate({ last: lastLine, recent: [...recent], counts: { ...counts } })
        return
      }
      lastMoveAt = now
    }

    counts[type] = (counts[type] || 0) + 1
    lastLine = line
    recent.unshift(line)
    if (recent.length > 4) recent.length = 4
    onUpdate({ last: lastLine, recent: [...recent], counts: { ...counts } })
  }

  function onKey(e) {
    push(summarize(e), e.type, false)
  }

  function onPtr(e) {
    const isMove = e.type === 'mousemove' || e.type === 'pointermove'
    push(summarize(e), e.type, isMove)
  }

  for (const t of KEY_EVENTS) window.addEventListener(t, onKey, true)
  for (const t of POINTER_EVENTS) window.addEventListener(t, onPtr, true)

  onUpdate({ last: lastLine, recent: [], counts: {} })

  return () => {
    for (const t of KEY_EVENTS) window.removeEventListener(t, onKey, true)
    for (const t of POINTER_EVENTS) window.removeEventListener(t, onPtr, true)
  }
}
