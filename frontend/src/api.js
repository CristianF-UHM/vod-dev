/**
 * Relative API base so phone/TV on the LAN hit the same host as the page.
 * Vite proxies these paths to the Express backend in dev.
 */
const API_BASE = ''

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
    return {
      ...fixItem(payload),
      seasons: payload.seasons.map((s) => ({
        ...s,
        episodes: (s.episodes || []).map(fixItem),
      })),
    }
  }

  return fixItem(payload)
}

export async function fetchLibrary() {
  const res = await fetch(`${API_BASE}/library`)
  if (!res.ok) throw new Error('Failed to load library')
  return withNormalizedPosters(await res.json())
}

export async function fetchLibraryStatus() {
  const res = await fetch(`${API_BASE}/library/status`)
  if (!res.ok) throw new Error('Failed to load library status')
  return res.json()
}

export async function fetchMovie(id) {
  const res = await fetch(`${API_BASE}/library/movies/${id}`)
  if (!res.ok) throw new Error('Movie not found')
  return withNormalizedPosters(await res.json())
}

export async function fetchSeries(id) {
  const res = await fetch(`${API_BASE}/library/series/${id}`)
  if (!res.ok) throw new Error('Series not found')
  return withNormalizedPosters(await res.json())
}

export async function fetchItem(id) {
  const res = await fetch(`${API_BASE}/library/items/${id}`)
  if (!res.ok) throw new Error('Item not found')
  return withNormalizedPosters(await res.json())
}

export function videoUrl(id, audio) {
  if (audio) return `${API_BASE}/video/${id}?audio=${encodeURIComponent(audio)}`
  return `${API_BASE}/video/${id}`
}

export function subtitleUrl(id, track) {
  if (track == null || track === '') return `${API_BASE}/subtitles/${id}`
  return `${API_BASE}/subtitles/${id}/${track}`
}

export function posterUrl(id) {
  return `${API_BASE}/poster/${id}`
}
