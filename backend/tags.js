/**
 * Title tags for the catalog.
 *
 * The live list is backend/title-tags.json. Movies are matched by title and
 * year. TV shows and movie franchises get one entry per show, not per
 * episode. A missing, null, or empty tags array means the title has no tags.
 */

const fs = require('fs');
const path = require('path');

const TAGS_FILE = path.join(__dirname, 'title-tags.json');

function normalizeTitle(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeTagList(tags) {
  if (!Array.isArray(tags)) return [];
  const found = [];
  const seen = new Set();
  for (const tag of tags) {
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    found.push(tag);
  }
  return found;
}

function titleKind(row) {
  return row?.kind === 'show' ? 'show' : 'movie';
}

function loadTagCatalog(filePath = TAGS_FILE) {
  if (!fs.existsSync(filePath)) {
    return { tags: [], titles: [] };
  }
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return {
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    titles: Array.isArray(raw.titles)
      ? raw.titles.map((row) => ({
          title: row.title,
          year: row.year == null || row.year === '' ? null : Number(row.year),
          kind: titleKind(row),
          tags: normalizeTagList(row.tags),
        }))
      : [],
  };
}

function writeTagCatalog(catalog, filePath = TAGS_FILE) {
  const body = {
    tags: Array.isArray(catalog.tags) ? catalog.tags : [],
    titles: (catalog.titles || []).map((row) => ({
      title: row.title,
      year: row.year == null || row.year === '' ? null : Number(row.year),
      kind: titleKind(row),
      tags: normalizeTagList(row.tags),
    })),
  };
  fs.writeFileSync(filePath, `${JSON.stringify(body, null, 2)}\n`);
  return body;
}

let tagCatalog = loadTagCatalog();

function reloadTagCatalog() {
  tagCatalog = loadTagCatalog();
  return tagCatalog;
}

function folderTitleYear(relPath) {
  const parts = String(relPath || '')
    .split(/[/\\]/)
    .filter(Boolean);
  const folder = parts.length >= 2 ? parts[parts.length - 2] : parts[0] || '';
  const paren = folder.match(/^(.*)\((\d{4})\)\s*$/);
  if (paren) {
    return { title: paren[1].trim(), year: Number(paren[2]) };
  }
  return { title: folder.replace(/\.(mp4|mkv|webm|ogg|avi|m4v)$/i, ''), year: null };
}

function yearsMatch(left, right) {
  if (left == null || right == null) return true;
  return Number(left) === Number(right);
}

function titleMatches(candidateTitle, taggedTitle) {
  return Boolean(candidateTitle) && normalizeTitle(candidateTitle) === normalizeTitle(taggedTitle);
}

function findTitleRow(catalog, { kind, title, year, altTitles = [] }) {
  const titles = [title, ...altTitles].filter(Boolean);
  return (catalog.titles || []).find((row) => {
    if (titleKind(row) !== kind) return false;
    if (!titles.some((candidate) => titleMatches(candidate, row.title))) return false;
    return yearsMatch(year, row.year);
  });
}

function tagsForCandidates(kind, candidates) {
  const found = [];
  const seen = new Set();
  for (const row of tagCatalog.titles) {
    if (titleKind(row) !== kind) continue;
    const hit = candidates.some(
      (candidate) => titleMatches(candidate.title, row.title) && yearsMatch(candidate.year, row.year)
    );
    if (!hit) continue;
    for (const tag of normalizeTagList(row.tags)) {
      if (seen.has(tag)) continue;
      seen.add(tag);
      found.push(tag);
    }
  }
  return found;
}

function tagsForMovie(movie) {
  const folder = folderTitleYear(movie?.relPath);
  return tagsForCandidates('movie', [
    { title: folder.title, year: folder.year },
    { title: movie?.title, year: movie?.year },
  ]);
}

function tagsForSeries(show) {
  return tagsForCandidates('show', [{ title: show?.title, year: null }]);
}

function applyTags(catalog) {
  if (!catalog) return catalog;
  for (const movie of catalog.movies || []) {
    movie.tags = tagsForMovie(movie);
  }
  for (const show of catalog.series || []) {
    show.tags = tagsForSeries(show);
  }
  return catalog;
}

function publicTags() {
  return tagCatalog.tags.map((tag) => ({
    id: tag.id,
    label: tag.label || tag.id,
  }));
}

function tagLabel(tagId) {
  const hit = tagCatalog.tags.find((tag) => tag.id === tagId);
  return hit?.label || tagId;
}

function upsertTitle(catalog, entry, preferredTags) {
  const kind = titleKind(entry);
  const existing = findTitleRow(catalog, {
    kind,
    title: entry.title,
    year: entry.year,
    altTitles: entry.altTitles || [],
  });
  if (existing) {
    existing.tags = normalizeTagList(existing.tags);
    if (existing.year == null && entry.year != null) existing.year = Number(entry.year);
    return false;
  }
  catalog.titles.push({
    title: entry.title,
    year: entry.year == null || entry.year === '' ? null : Number(entry.year),
    kind,
    tags: normalizeTagList(preferredTags),
  });
  return true;
}

module.exports = {
  TAGS_FILE,
  tagsForMovie,
  tagsForSeries,
  applyTags,
  publicTags,
  tagLabel,
  normalizeTitle,
  normalizeTagList,
  loadTagCatalog,
  writeTagCatalog,
  reloadTagCatalog,
  findTitleRow,
  upsertTitle,
  folderTitleYear,
  titleKind,
};
