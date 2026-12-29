/**
 * Relative API base so phone/TV on the LAN hit the same host as the page.
 * Vite proxies these paths to the Express backend in dev.
 */
import { noteActivity } from './access'

const API_BASE = ''

async function apiFetch(url, options) {
  const res = await fetch(url, options)
  noteActivity()
  return res
}

/** Main seasons → show movies → extras → specials (matches backend seasonGroupSortKey). */
function compareSeasonGroups(a, b) {
  const key = (g) => {
    const kind = g.kind || 'season'
    const n = g.number || 0
    if (kind === 'specials') return 200000 + n
    if (kind === 'extras') return 100000 + n
    if (kind === 'movies') return 50000 + n
    return n
  }
  return key(a) - key(b)
}

/**
 * Rewrite absolute localhost media URLs to relative paths.
 * Needed when an old backend still returns http://localhost:5000/... —
 * on a phone, localhost is the phone, so posters/video would 404.
 */
export function normalizeMediaUrl(url) {
  if (!url || typeof url !== 'string') return url
  try {
    if (url.startsWith('/')) return url
    const u = new URL(url, window.location.origin)
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
      return `${u.pathname}${u.search}`
    }
    return url
  } catch {
    return url
  }
}

function withNormalizedPosters(payload) {
  if (!payload || typeof payload !== 'object') return payload

  const fixItem = (item) =>
    item
      ? { ...item, posterUrl: normalizeMediaUrl(item.posterUrl) }
      : item

  if (Array.isArray(payload.movies) || Array.isArray(payload.series)) {
    return {
      ...payload,
      movies: (payload.movies || []).map(fixItem),
      series: (payload.series || []).map(fixItem),
    }
  }

  if (payload.seasons) {
    const seasons = payload.seasons
      .map((s) => ({
        ...s,
        episodes: (s.episodes || []).map(fixItem),
      }))
      .sort(compareSeasonGroups)
    return {
      ...fixItem(payload),
      seasons,
    }
  }

  return fixItem(payload)
}

export async function fetchLibrary() {
  const res = await apiFetch(`${API_BASE}/library`)
  if (!res.ok) throw new Error('Failed to load library')
  return withNormalizedPosters(await res.json())
}

export async function fetchLibraryStatus() {
  const res = await apiFetch(`${API_BASE}/library/status`)
  if (!res.ok) throw new Error('Failed to load library status')
  return res.json()
}

export async function fetchMovie(id) {
  const res = await apiFetch(`${API_BASE}/library/movies/${id}`)
  if (!res.ok) throw new Error('Movie not found')
  return withNormalizedPosters(await res.json())
}

export async function fetchSeries(id) {
  const res = await apiFetch(`${API_BASE}/library/series/${id}`)
  if (!res.ok) throw new Error('Series not found')
  return withNormalizedPosters(await res.json())
}

export async function fetchItem(id) {
  const res = await apiFetch(`${API_BASE}/library/items/${id}`)
  if (!res.ok) throw new Error('Item not found')
  return withNormalizedPosters(await res.json())
}

export function videoUrl(id, audio, even) {
  const params = new URLSearchParams()
  if (audio) params.set('audio', audio)
  if (even) params.set('even', '1')
  const query = params.toString()
  return query ? `${API_BASE}/video/${id}?${query}` : `${API_BASE}/video/${id}`
}

export function subtitleUrl(id, track) {
  if (track == null || track === '') return `${API_BASE}/subtitles/${id}`
  return `${API_BASE}/subtitles/${id}/${track}`
}

export function posterUrl(id) {
  return `${API_BASE}/poster/${id}`
}

export async function fetchProgress() {
  const res = await apiFetch(`${API_BASE}/progress`)
  if (!res.ok) throw new Error('Failed to load progress')
  const data = await res.json()
  if (Array.isArray(data.continueWatching)) {
    data.continueWatching = data.continueWatching.map((row) => ({
      ...row,
      posterUrl: normalizeMediaUrl(row.posterUrl),
    }))
  }
  return data
}

export async function fetchProgressItem(id) {
  const res = await apiFetch(`${API_BASE}/progress/${encodeURIComponent(id)}`)
  if (res.status === 404) return null
  if (!res.ok) throw new Error('Failed to load progress')
  return res.json()
}

export async function fetchSeriesProgress(seriesId) {
  const res = await apiFetch(
    `${API_BASE}/progress/series/${encodeURIComponent(seriesId)}`
  )
  if (!res.ok) throw new Error('Failed to load series progress')
  const data = await res.json()
  if (data.continue?.posterUrl) {
    data.continue = {
      ...data.continue,
      posterUrl: normalizeMediaUrl(data.continue.posterUrl),
    }
  }
  return data
}

export async function saveProgress(id, payload) {
  const res = await apiFetch(`${API_BASE}/progress/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (res.status === 400) return null
  if (!res.ok) throw new Error('Failed to save progress')
  return res.json()
}
