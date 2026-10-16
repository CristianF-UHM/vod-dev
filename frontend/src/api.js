const API_BASE = 'http://localhost:5000'

export async function fetchLibrary() {
  const res = await fetch(`${API_BASE}/library`)
  if (!res.ok) throw new Error('Failed to load library')
  return res.json()
}

export async function fetchMovie(id) {
  const res = await fetch(`${API_BASE}/library/movies/${id}`)
  if (!res.ok) throw new Error('Movie not found')
  return res.json()
}

export async function fetchSeries(id) {
  const res = await fetch(`${API_BASE}/library/series/${id}`)
  if (!res.ok) throw new Error('Series not found')
  return res.json()
}

export async function fetchItem(id) {
  const res = await fetch(`${API_BASE}/library/items/${id}`)
  if (!res.ok) throw new Error('Item not found')
  return res.json()
}

export function videoUrl(id) {
  return `${API_BASE}/video/${id}`
}

export function subtitleUrl(id) {
  return `${API_BASE}/subtitles/${id}`
}

export function posterUrl(id) {
  return `${API_BASE}/poster/${id}`
}
