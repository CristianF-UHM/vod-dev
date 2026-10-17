/**
 * Media library scanner
 *
 * Walks /resources using Plex-style folders and builds an in-memory catalog:
 *   Movies/Title (Year)/…  → movie
 *   TV/Show/Season 01/…    → series → seasons → episodes
 *   Flat files at resources root → one-off movies (compat)
 *
 * Sections:
 *   1. Constants & ids
 *   2. Filename parsers
 *   3. Filesystem walk helpers
 *   4. Scan Movies / TV / flat
 *   5. Catalog API (lookup + public JSON)
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { resolveSubtitleForVideo } = require('./srtToVtt');

const VIDEO_EXTS = new Set(['.mp4', '.webm', '.ogg', '.mkv']);

const emptyMetadata = () => ({
  provider: null,
  externalId: null,
  overview: null,
  posterPath: null,
});

// ---------------------------------------------------------------------------
// 1. Constants & ids
// ---------------------------------------------------------------------------

function makeId(relPath) {
  const normalized = relPath.split(path.sep).join('/');
  return crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 12);
}

function isVideoFile(name) {
  return VIDEO_EXTS.has(path.extname(name).toLowerCase());
}

function relFrom(resourcesDir, absPath) {
  return path.relative(resourcesDir, absPath);
}

function isPathInside(root, candidate) {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  return resolved === resolvedRoot || resolved.startsWith(resolvedRoot + path.sep);
}

// ---------------------------------------------------------------------------
// 2. Filename parsers
// ---------------------------------------------------------------------------

const RELEASE_NOISE =
  /\b(1080p|720p|480p|2160p|4k|bluray|blu-ray|webrip|web-dl|hdrip|x264|x265|h264|h265|hevc|aac|ac3|dts|opus|atmos|truehd|english|eng|yts|rarbg|mx|bdrip|brrip|aac5\.?1|5\.1|2\.0|bd)\b/gi;

/** Title-case words for display after stripping release tags. */
function toDisplayTitle(text) {
  return text
    .split(' ')
    .filter(Boolean)
    .map((w) => {
      if (/^[A-Z0-9]{2,}$/.test(w) && w.length <= 4) return w; // keep acronyms like BD
      return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    })
    .join(' ');
}

/** Strip brackets/parens and release tags from a raw stem or fragment. */
function stripReleaseNoise(raw) {
  return String(raw)
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(RELEASE_NOISE, ' ')
    .replace(/[._-]+/g, ' ')
    .replace(/[\[\](){}]/g, ' ') // orphan brackets after partial noise strip
    .replace(/\b(yts|mx|rarbg|yify)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "Some Movie (2020)" | release-style names → { title, year } */
function parseTitleYear(raw) {
  // Only strip a real media extension when present (not e.g. "2.0" inside a title).
  const asFile = String(raw).replace(/\.(mp4|mkv|webm|ogg|avi|m4v|srt|vtt)$/i, '');
  let cleaned = stripReleaseNoise(asFile);

  let year = null;
  const yearMatch = cleaned.match(/\b(19|20)\d{2}\b/);
  if (yearMatch) {
    year = Number(yearMatch[0]);
    cleaned = cleaned.replace(yearMatch[0], ' ').replace(/\s+/g, ' ').trim();
  }

  return { title: toDisplayTitle(cleaned) || stripReleaseNoise(raw) || raw, year };
}

/** Extract SxxEyy (or NxNN) from a filename stem. */
function parseEpisodeCodes(stem) {
  const se = stem.match(/[Ss](\d{1,2})[Ee](\d{1,3})/);
  if (se) {
    return { season: Number(se[1]), episode: Number(se[2]) };
  }

  const x = stem.match(/(?:^|[^\d])(\d{1,2})[xX](\d{1,3})(?:[^\d]|$)/);
  if (x) {
    return { season: Number(x[1]), episode: Number(x[2]) };
  }

  return null;
}

/** Episode display title from "Show - S01E01 - Pilot" style names. */
function parseEpisodeTitle(stem, showTitle) {
  const afterCodes = stem
    .replace(/[Ss]\d{1,2}[Ee]\d{1,3}/, '|||')
    .replace(/(?:^|[^\d])\d{1,2}[xX]\d{1,3}(?:[^\d]|$)/, '|||');

  const parts = afterCodes.split('|||').map((p) => stripReleaseNoise(p));

  let maybeTitle = parts[1] || '';
  if (maybeTitle) {
    maybeTitle = maybeTitle.replace(new RegExp(`^${escapeRegExp(showTitle)}\\s*`, 'i'), '').trim();
  }
  maybeTitle = toDisplayTitle(maybeTitle);
  return maybeTitle || 'Episode';
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseSeasonFolder(name) {
  const m = name.match(/season\s*(\d{1,2})/i) || name.match(/^s(\d{1,2})$/i);
  return m ? Number(m[1]) : null;
}

// ---------------------------------------------------------------------------
// 3. Filesystem walk helpers
// ---------------------------------------------------------------------------

function listEntries(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true });
}

function listVideosInDir(dir) {
  return listEntries(dir)
    .filter((d) => d.isFile() && isVideoFile(d.name))
    .map((d) => path.join(dir, d.name));
}

function preferVideo(paths) {
  const order = ['.mp4', '.webm', '.ogg', '.mkv'];
  for (const ext of order) {
    const hit = paths.find((p) => path.extname(p).toLowerCase() === ext);
    if (hit) return hit;
  }
  return paths[0] || null;
}

function attachSubtitle(videoPath) {
  const dir = path.dirname(videoPath);
  return resolveSubtitleForVideo(dir, videoPath);
}

function movieRecord(resourcesDir, videoPath, titleHint) {
  const rel = relFrom(resourcesDir, videoPath);
  const id = makeId(rel);
  const base = titleHint || path.basename(videoPath, path.extname(videoPath));
  const { title, year } = parseTitleYear(base);
  const subtitlePath = attachSubtitle(videoPath);

  return {
    id,
    type: 'movie',
    title,
    year,
    videoPath,
    subtitlePath,
    relPath: rel,
    posterSource: 'title',
    posterPath: null,
    metadata: emptyMetadata(),
  };
}

function episodeRecord(resourcesDir, videoPath, showTitle, seasonHint) {
  const rel = relFrom(resourcesDir, videoPath);
  const id = makeId(rel);
  const stem = path.basename(videoPath, path.extname(videoPath));
  const codes = parseEpisodeCodes(stem) || { season: seasonHint || 1, episode: 1 };
  const episodeTitle = parseEpisodeTitle(stem, showTitle);
  const subtitlePath = attachSubtitle(videoPath);

  return {
    id,
    type: 'episode',
    title: episodeTitle,
    season: codes.season,
    episode: codes.episode,
    showTitle,
    videoPath,
    subtitlePath,
    relPath: rel,
    posterSource: 'title',
    posterPath: null,
    metadata: emptyMetadata(),
  };
}

// ---------------------------------------------------------------------------
// 4. Scan Movies / TV / flat
// ---------------------------------------------------------------------------

function scanMovies(resourcesDir) {
  const moviesDir = path.join(resourcesDir, 'Movies');
  const movies = [];

  for (const entry of listEntries(moviesDir)) {
    if (entry.name.startsWith('.')) continue;

    if (entry.isDirectory()) {
      const folder = path.join(moviesDir, entry.name);
      const video = preferVideo(listVideosInDir(folder));
      if (video) movies.push(movieRecord(resourcesDir, video, entry.name));
      continue;
    }

    if (entry.isFile() && isVideoFile(entry.name)) {
      movies.push(movieRecord(resourcesDir, path.join(moviesDir, entry.name), entry.name));
    }
  }

  return movies;
}

function scanSeries(resourcesDir) {
  const tvDir = path.join(resourcesDir, 'TV');
  const seriesList = [];

  for (const showEntry of listEntries(tvDir)) {
    if (!showEntry.isDirectory() || showEntry.name.startsWith('.')) continue;

    const showTitle = showEntry.name.replace(/[._]/g, ' ').trim();
    const showDir = path.join(tvDir, showEntry.name);
    const episodes = [];

    for (const child of listEntries(showDir)) {
      if (child.name.startsWith('.')) continue;

      if (child.isDirectory()) {
        const seasonNum = parseSeasonFolder(child.name) ?? 1;
        const seasonDir = path.join(showDir, child.name);
        for (const video of listVideosInDir(seasonDir)) {
          episodes.push(episodeRecord(resourcesDir, video, showTitle, seasonNum));
        }
        continue;
      }

      if (child.isFile() && isVideoFile(child.name)) {
        episodes.push(episodeRecord(resourcesDir, path.join(showDir, child.name), showTitle, null));
      }
    }

    if (episodes.length === 0) continue;

    episodes.sort((a, b) => a.season - b.season || a.episode - b.episode);

    const seasonsMap = new Map();
    for (const ep of episodes) {
      if (!seasonsMap.has(ep.season)) seasonsMap.set(ep.season, []);
      seasonsMap.get(ep.season).push(ep);
    }

    const showRel = relFrom(resourcesDir, showDir);
    const seriesId = makeId(`series:${showRel}`);

    seriesList.push({
      id: seriesId,
      type: 'series',
      title: showTitle,
      seasons: [...seasonsMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([number, eps]) => ({ number, episodes: eps })),
      posterSource: 'title',
      posterPath: null,
      // First episode video used for frame poster generation
      posterVideoPath: episodes[0].videoPath,
      metadata: emptyMetadata(),
    });
  }

  return seriesList;
}

function scanFlatMovies(resourcesDir) {
  const movies = [];
  for (const entry of listEntries(resourcesDir)) {
    if (entry.name.startsWith('.')) continue;
    if (entry.name === 'Movies' || entry.name === 'TV') continue;
    if (!entry.isFile() || !isVideoFile(entry.name)) continue;
    movies.push(movieRecord(resourcesDir, path.join(resourcesDir, entry.name), entry.name));
  }
  return movies;
}

// ---------------------------------------------------------------------------
// 5. Catalog API
// ---------------------------------------------------------------------------

/**
 * Scan resourcesDir once and return a catalog with O(1) playable lookup.
 */
function buildCatalog(resourcesDir) {
  const movies = [...scanMovies(resourcesDir), ...scanFlatMovies(resourcesDir)];
  const series = scanSeries(resourcesDir);

  /** @type {Map<string, object>} */
  const byId = new Map();

  for (const movie of movies) {
    byId.set(movie.id, movie);
  }

  for (const show of series) {
    byId.set(show.id, show);
    for (const season of show.seasons) {
      for (const ep of season.episodes) {
        byId.set(ep.id, ep);
      }
    }
  }

  return { movies, series, byId, resourcesDir };
}

/** Bust browser cache when poster file is regenerated (svg → jpg, etc.). */
function posterUrlFor(item) {
  let version = item.posterSource || '0';
  if (item.posterPath && fs.existsSync(item.posterPath)) {
    version = String(Math.floor(fs.statSync(item.posterPath).mtimeMs));
  }
  // Relative so phone/TV clients use whatever host served the page (Vite proxy or Express).
  return `/poster/${item.id}?v=${version}`;
}

function publicMovie(movie) {
  return {
    id: movie.id,
    type: 'movie',
    title: movie.title,
    year: movie.year,
    hasSubtitles: Boolean(movie.subtitlePath && fs.existsSync(movie.subtitlePath)),
    posterUrl: posterUrlFor(movie),
    posterSource: movie.posterSource,
    metadata: movie.metadata,
  };
}

function publicEpisode(ep) {
  return {
    id: ep.id,
    type: 'episode',
    title: ep.title,
    season: ep.season,
    episode: ep.episode,
    hasSubtitles: Boolean(ep.subtitlePath && fs.existsSync(ep.subtitlePath)),
    posterUrl: posterUrlFor(ep),
    posterSource: ep.posterSource,
    metadata: ep.metadata,
  };
}

function publicSeriesSummary(show) {
  const episodeCount = show.seasons.reduce((n, s) => n + s.episodes.length, 0);
  return {
    id: show.id,
    type: 'series',
    title: show.title,
    seasonCount: show.seasons.length,
    episodeCount,
    posterUrl: posterUrlFor(show),
    posterSource: show.posterSource,
    metadata: show.metadata,
  };
}

function publicSeriesDetail(show) {
  return {
    ...publicSeriesSummary(show),
    seasons: show.seasons.map((s) => ({
      number: s.number,
      episodes: s.episodes.map(publicEpisode),
    })),
  };
}

function libraryIndex(catalog) {
  return {
    movies: catalog.movies.map(publicMovie),
    series: catalog.series.map(publicSeriesSummary),
  };
}

function getPlayable(catalog, id) {
  const item = catalog.byId.get(id);
  if (!item) return null;
  if (item.type === 'movie' || item.type === 'episode') return item;
  return null;
}

/** Public JSON for any playable id (movie or episode), including series parent when relevant. */
function publicPlayable(catalog, id) {
  const item = getPlayable(catalog, id);
  if (!item) return null;

  if (item.type === 'movie') {
    return publicMovie(item);
  }

  let seriesId = null;
  let seriesTitle = item.showTitle;
  for (const show of catalog.series) {
    for (const season of show.seasons) {
      if (season.episodes.some((ep) => ep.id === item.id)) {
        seriesId = show.id;
        seriesTitle = show.title;
        break;
      }
    }
    if (seriesId) break;
  }

  return {
    ...publicEpisode(item),
    seriesId,
    seriesTitle,
  };
}

function getPosterTarget(catalog, id) {
  const item = catalog.byId.get(id);
  if (!item) return null;
  return item;
}

module.exports = {
  buildCatalog,
  libraryIndex,
  publicMovie,
  publicSeriesDetail,
  publicPlayable,
  getPlayable,
  getPosterTarget,
  isPathInside,
  VIDEO_EXTS,
  parseTitleYear,
  parseEpisodeCodes,
  parseEpisodeTitle,
  toDisplayTitle,
  stripReleaseNoise,
};
