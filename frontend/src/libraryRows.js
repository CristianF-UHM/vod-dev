export const HOME_ROW_SIZE = 5

export function tagList(item) {
  return Array.isArray(item?.tags) ? item.tags.filter(Boolean) : []
}

export function hasTag(item, tagId) {
  return tagList(item).includes(tagId)
}

/** Missing, null, or empty tags all mean the title has no tags. */
export function isUntagged(item) {
  return tagList(item).length === 0
}

export function isMovieFranchise(item) {
  return Boolean(item?.movieFranchise)
}

export function isTvShow(item) {
  return !isMovieFranchise(item)
}

export function franchiseSubtitle(show) {
  const count = Number(show?.episodeCount) || 0
  return `${count} movie${count === 1 ? '' : 's'}`
}

export function shuffle(list) {
  const copy = [...list]
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    const current = copy[i]
    copy[i] = copy[j]
    copy[j] = current
  }
  return copy
}

export function sample(list, size = HOME_ROW_SIZE) {
  return shuffle(list).slice(0, Math.min(size, list.length))
}

/** Keep the current home-row picks when the catalog refreshes. */
export function keepOrSample(currentItems, pool, size = HOME_ROW_SIZE) {
  const byId = new Map(pool.map((item) => [item.id, item]))
  const kept = (currentItems || []).map((item) => byId.get(item.id)).filter(Boolean)
  const want = Math.min(size, pool.length)
  if (kept.length >= want && want > 0) return kept.slice(0, size)
  return sample(pool, size)
}
