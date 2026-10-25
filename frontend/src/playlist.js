/**
 * Client playlist for series playback.
 *
 * Modes:
 *   sequential — remaining episodes in catalog order (no wrap)
 *   shuffle    — random order, no repeats until the deck is empty, then reshuffle
 *
 * Stored in sessionStorage so a refresh keeps the queue; closing the tab clears it.
 */

const PLAYLIST_KEY = 'vod.playlist'
const AUTOPLAY_KEY = 'vod.autoplayNext'

/** Flatten seasons → episode ids in catalog order. */
export function flattenEpisodeIds(series) {
  const ids = []
  for (const season of series?.seasons || []) {
    for (const ep of season.episodes || []) {
      if (ep?.id) ids.push(ep.id)
    }
  }
  return ids
}

/** id → { title, season, episode, code } for queue UI labels. */
export function episodeMetaMap(series) {
  const map = new Map()
  for (const season of series?.seasons || []) {
    for (const ep of season.episodes || []) {
      if (!ep?.id) continue
      const s = Number(ep.season ?? season.number ?? 0)
      const e = Number(ep.episode ?? 0)
      const kind = ep.groupKind || season.kind || 'season'
      const code =
        kind === 'movies'
          ? `Movie ${String(e).padStart(2, '0')}`
          : kind === 'extras'
            ? `Extra ${String(e).padStart(2, '0')}`
            : s === 0 || kind === 'specials'
              ? `Special ${String(e).padStart(2, '0')}`
              : `S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}`
      map.set(ep.id, {
        id: ep.id,
        title: ep.title || 'Episode',
        season: s,
        episode: e,
        code,
      })
    }
  }
  return map
}

function shuffle(arr) {
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

export function getAutoplayPref() {
  const v = localStorage.getItem(AUTOPLAY_KEY)
  return v === null ? true : v === '1'
}

export function setAutoplayPref(on) {
  localStorage.setItem(AUTOPLAY_KEY, on ? '1' : '0')
}

export function readPlaylist() {
  try {
    const raw = sessionStorage.getItem(PLAYLIST_KEY)
    if (!raw) return null
    const pl = JSON.parse(raw)
    if (!pl || !Array.isArray(pl.queue) || !Array.isArray(pl.allIds)) return null
    return pl
  } catch {
    return null
  }
}

export function writePlaylist(pl) {
  sessionStorage.setItem(PLAYLIST_KEY, JSON.stringify(pl))
}

export function clearPlaylist() {
  sessionStorage.removeItem(PLAYLIST_KEY)
}

/**
 * Sequential from startId: play startId now, queue = everything after it.
 */
export function startSequential(seriesId, allIds, startId) {
  const idx = allIds.indexOf(startId)
  const queue = idx >= 0 ? allIds.slice(idx + 1) : allIds.filter((id) => id !== startId)
  const pl = {
    seriesId,
    mode: 'sequential',
    allIds: [...allIds],
    queue,
    currentId: startId,
  }
  writePlaylist(pl)
  return pl
}

/**
 * Shuffle all episodes. Optional startId is played first, then the rest shuffled.
 * Returns the id to navigate to.
 */
export function startShuffle(seriesId, allIds, startId = null) {
  if (!allIds.length) return null
  let order = shuffle(allIds)
  if (startId && allIds.includes(startId)) {
    order = [startId, ...order.filter((id) => id !== startId)]
  }
  const currentId = order[0]
  const pl = {
    seriesId,
    mode: 'shuffle',
    allIds: [...allIds],
    queue: order.slice(1),
    currentId,
  }
  writePlaylist(pl)
  return currentId
}

/** Sync currentId when WatchView loads an episode already in this playlist. */
export function markCurrent(id) {
  const pl = readPlaylist()
  if (!pl) return null
  if (pl.currentId === id) return pl
  // Drop this id from the queue if we jumped mid-list
  const queue = pl.queue.filter((qid) => qid !== id)
  const next = { ...pl, currentId: id, queue }
  writePlaylist(next)
  return next
}

/**
 * After an episode ends: return next id, or null if finished.
 * Shuffle reshuffles the full deck when empty (won't pick the same ep first).
 */
export function consumeNext(endedId) {
  const pl = readPlaylist()
  if (!pl) return null

  let queue = (pl.queue || []).filter((id) => id !== endedId)

  if (queue.length === 0) {
    if (pl.mode === 'shuffle' && pl.allIds.length > 1) {
      let order = shuffle(pl.allIds)
      if (order[0] === endedId) {
        const swap = order.findIndex((id) => id !== endedId)
        if (swap > 0) [order[0], order[swap]] = [order[swap], order[0]]
      }
      queue = order.slice(1)
      const nextId = order[0]
      writePlaylist({ ...pl, currentId: nextId, queue })
      return nextId
    }
    clearPlaylist()
    return null
  }

  const nextId = queue[0]
  writePlaylist({ ...pl, currentId: nextId, queue: queue.slice(1) })
  return nextId
}

export function playlistLabel(pl) {
  if (!pl) return null
  const left = pl.queue?.length ?? 0
  if (pl.mode === 'shuffle') {
    return left ? `Shuffle · ${left} left` : 'Shuffle'
  }
  return left ? `${left} left in queue` : null
}

/** Catalog-order neighbors (Previous always uses these). */
export function neighbors(currentId, allIds = null) {
  const ids = allIds || readPlaylist()?.allIds || []
  const i = ids.indexOf(currentId)
  if (i < 0) return { prevId: null, nextId: null }
  return {
    prevId: i > 0 ? ids[i - 1] : null,
    nextId: i < ids.length - 1 ? ids[i + 1] : null,
  }
}

/**
 * Id the Next button should target.
 * Shuffle → front of shuffle queue (or another ep if deck will reshuffle).
 * Sequential → next in catalog order.
 */
export function peekNext(currentId) {
  const pl = readPlaylist()
  if (!pl) return neighbors(currentId).nextId

  if (pl.mode === 'shuffle') {
    const queue = (pl.queue || []).filter((id) => id !== currentId)
    if (queue.length) return queue[0]
    if (pl.allIds.length > 1) {
      return pl.allIds.find((id) => id !== currentId) || null
    }
    return null
  }

  return neighbors(currentId, pl.allIds).nextId
}

/**
 * Jump to a neighbor while keeping the active playlist coherent.
 * Sequential: rebuild queue from the new episode forward.
 * Shuffle: just mark current (deck order unchanged).
 */
export function jumpTo(id) {
  const pl = readPlaylist()
  if (!pl?.allIds?.includes(id)) {
    return id
  }
  if (pl.mode === 'sequential') {
    startSequential(pl.seriesId, pl.allIds, id)
  } else {
    markCurrent(id)
  }
  return id
}

export function isShuffleOn() {
  return readPlaylist()?.mode === 'shuffle'
}

/**
 * Toggle shuffle while staying on the current episode.
 * On → reshuffle remaining (current stays put).
 * Off → sequential from current forward.
 */
export function setShuffle(on, currentId) {
  const pl = readPlaylist()
  if (!pl?.allIds?.length || !pl.allIds.includes(currentId)) return null
  if (on) {
    startShuffle(pl.seriesId, pl.allIds, currentId)
  } else {
    startSequential(pl.seriesId, pl.allIds, currentId)
  }
  return readPlaylist()
}

/**
 * Drop an upcoming episode from the queue for this session.
 * Also removes it from allIds so a shuffle reshuffle won't bring it back
 * until you start a fresh Play/Shuffle from the series page.
 */
export function removeFromQueue(id) {
  const pl = readPlaylist()
  if (!pl || !id) return null
  if (id === pl.currentId) return pl

  const next = {
    ...pl,
    queue: (pl.queue || []).filter((qid) => qid !== id),
    allIds: (pl.allIds || []).filter((qid) => qid !== id),
  }
  writePlaylist(next)
  return next
}

/** Reorder upcoming queue by moving fromIndex → toIndex. */
export function reorderQueue(fromIndex, toIndex) {
  const pl = readPlaylist()
  if (!pl) return null
  const queue = [...(pl.queue || [])]
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= queue.length ||
    toIndex >= queue.length ||
    fromIndex === toIndex
  ) {
    return pl
  }
  const [item] = queue.splice(fromIndex, 1)
  queue.splice(toIndex, 0, item)
  const next = { ...pl, queue }
  writePlaylist(next)
  return next
}

/** Move one queue row by delta (−1 up / +1 down). For remote / touch. */
export function moveQueueItem(index, delta) {
  return reorderQueue(index, index + delta)
}
