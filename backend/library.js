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
const { resolveSubtitleForVideo, resolveAllSubtitlesForVideo } = require('./srtToVtt');
const {
  stripAudioLangSuffix,
  parseAudioLangSuffix,
  normalizeLang,
  langLabel,
  LANG_LABELS,
} = require('./extractSubs');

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
  const lower = String(name || '').toLowerCase();
  // Never catalog in-progress remux temps (…en.partial.mp4)
  if (lower.includes('.partial.')) return false;
  return VIDEO_EXTS.has(path.extname(lower));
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

/** Extract SxxEyy (or NxNN / Episode N) from a filename stem. */
function parseEpisodeCodes(stem) {
  const se = stem.match(/[Ss](\d{1,2})[Ee](\d{1,3})/);
  if (se) {
    return { season: Number(se[1]), episode: Number(se[2]) };
  }

  const x = stem.match(/(?:^|[^\d])(\d{1,2})[xX](\d{1,3})(?:[^\d]|$)/);
  if (x) {
    return { season: Number(x[1]), episode: Number(x[2]) };
  }

  const epOnly = stem.match(/\b(?:episode|ep|e)\s*(\d{1,3})\b/i);
  if (epOnly) {
    return { season: null, episode: Number(epOnly[1]) };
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
  if (/specials?/i.test(name)) return 0;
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
  // Prefer English lang MP4, then plain .mp4, then other lang MP4s, then other containers.
  const scored = paths.map((p) => {
    const ext = path.extname(p).toLowerCase();
    const stem = path.basename(p, ext);
    const lang = parseAudioLangSuffix(stem);
    let score = 0;
    if (ext === '.mp4' && lang === 'en') score = 100;
    else if (ext === '.mp4' && !lang) score = 90;
    else if (ext === '.mp4' && lang === 'ja') score = 80;
    else if (ext === '.mp4') score = 70;
    else if (ext === '.webm') score = 50;
    else if (ext === '.ogg') score = 40;
    else if (ext === '.mkv') score = 10;
    return { p, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.p || null;
}

/**
 * One preferred video per canonical stem (strips .en/.ja so dual copies aren't duplicates).
 */
function listPreferredVideosInDir(dir) {
  const byStem = new Map();
  for (const videoPath of listVideosInDir(dir)) {
    const stem = stripAudioLangSuffix(
      path.basename(videoPath, path.extname(videoPath))
    ).toLowerCase();
    const existing = byStem.get(stem) || [];
    existing.push(videoPath);
    byStem.set(stem, existing);
  }
  return [...byStem.values()].map((group) => preferVideo(group)).filter(Boolean);
}

/** Stable id key: always the canonical .mp4 path (no .en/.ja). */
function canonicalRelPath(resourcesDir, videoPath) {
  const rel = relFrom(resourcesDir, videoPath);
  const parsed = path.parse(rel);
  const stem = stripAudioLangSuffix(parsed.name);
  return path.join(parsed.dir, `${stem}.mp4`).split(path.sep).join('/');
}

function attachSubtitles(videoPath) {
  const dir = path.dirname(videoPath);
  const all = resolveAllSubtitlesForVideo(dir, videoPath).map((s, index) => ({
    index,
    path: s.path,
    lang: s.lang,
    title: s.title || null,
    label: s.label,
  }));
  const subtitlePath = all[0]?.path || resolveSubtitleForVideo(dir, videoPath);
  return { subtitlePath: subtitlePath || null, subtitles: all };
}

/**
 * Discover per-language MP4 siblings (option B). Falls back to a single track.
 */
function discoverAudioVariants(videoPath) {
  const dir = path.dirname(videoPath);
  const canon = stripAudioLangSuffix(path.basename(videoPath, path.extname(videoPath)));
  if (!fs.existsSync(dir)) return [];

  const explicit = [];
  const plain = [];
  for (const name of fs.readdirSync(dir)) {
    if (path.extname(name).toLowerCase() !== '.mp4') continue;
    if (name.toLowerCase().includes('.partial.')) continue;
    const stem = path.basename(name, path.extname(name));
    if (stripAudioLangSuffix(stem).toLowerCase() !== canon.toLowerCase()) continue;
    const lang = parseAudioLangSuffix(stem);
    const full = path.join(dir, name);
    const entry = {
      lang: lang || 'en',
      filePath: full,
      title: null,
      label: lang && LANG_LABELS[lang] ? LANG_LABELS[lang] : langLabel(lang || 'en', 0),
    };
    if (lang) explicit.push(entry);
    else plain.push(entry);
  }

  // Prefer .en.mp4 / .ja.mp4; ignore legacy unsuffixed .mp4 when those exist
  const variants = explicit.length > 0 ? explicit : plain;

  variants.sort((a, b) => {
    const rank = (t) => (t.lang === 'en' ? 0 : t.lang === 'ja' ? 1 : 2);
    return rank(a) - rank(b);
  });

  // One entry per language (keep first after EN-first sort)
  const byLang = new Map();
  for (const v of variants) {
    if (!byLang.has(v.lang)) byLang.set(v.lang, v);
  }
  const unique = [...byLang.values()];

  if (unique.length > 0) {
    return unique.map((v, index) => ({ ...v, index }));
  }

  return [
    {
      index: 0,
      lang: 'en',
      filePath: videoPath,
      title: null,
      label: 'Default',
    },
  ];
}

function attachAudioTracks(videoPath) {
  return discoverAudioVariants(videoPath);
}

function movieRecord(resourcesDir, videoPath, titleHint) {
  const canonRel = canonicalRelPath(resourcesDir, videoPath);
  const id = makeId(canonRel);
  const base =
    titleHint ||
    stripAudioLangSuffix(path.basename(videoPath, path.extname(videoPath)));
  const { title, year } = parseTitleYear(base);
  const { subtitlePath, subtitles } = attachSubtitles(videoPath);
  const audioTracks = attachAudioTracks(videoPath);
  const defaultPath = audioTracks.find((t) => t.lang === 'en')?.filePath || videoPath;

  return {
    id,
    type: 'movie',
    title,
    year,
    videoPath: defaultPath,
    subtitlePath,
    subtitles,
    audioTracks,
    relPath: canonRel,
    posterSource: 'title',
    posterPath: null,
    metadata: emptyMetadata(),
  };
}

function episodeRecord(resourcesDir, videoPath, showTitle, seasonHint) {
  const canonRel = canonicalRelPath(resourcesDir, videoPath);
  const id = makeId(canonRel);
  const stem = stripAudioLangSuffix(path.basename(videoPath, path.extname(videoPath)));
  const codes = parseEpisodeCodes(stem);
  const season =
    codes?.season != null ? codes.season : seasonHint != null ? seasonHint : 1;
  const episode = codes?.episode != null ? codes.episode : 1;
  const episodeTitle = parseEpisodeTitle(stem, showTitle);
  const { subtitlePath, subtitles } = attachSubtitles(videoPath);
  const audioTracks = attachAudioTracks(videoPath);
  const defaultPath = audioTracks.find((t) => t.lang === 'en')?.filePath || videoPath;

  return {
    id,
    type: 'episode',
    title: episodeTitle,
    season,
    episode,
    showTitle,
    videoPath: defaultPath,
    subtitlePath,
    subtitles,
    audioTracks,
    relPath: canonRel,
    posterSource: 'title',
    posterPath: null,
    metadata: emptyMetadata(),
  };
}

function itemHasSubtitles(item) {
  if (!item) return false;
  if (Array.isArray(item.subtitles) && item.subtitles.some((s) => s.path && fs.existsSync(s.path))) {
    return true;
  }
  return Boolean(item.subtitlePath && fs.existsSync(item.subtitlePath));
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
        for (const video of listPreferredVideosInDir(seasonDir)) {
          episodes.push(episodeRecord(resourcesDir, video, showTitle, seasonNum));
        }
        continue;
      }

      if (child.isFile() && isVideoFile(child.name)) {
        // Defer: collect loose files, then prefer per-stem below
      }
    }

    // Loose videos directly under the show folder (prefer mp4 over mkv per canonical stem)
    const looseByStem = new Map();
    for (const child of listEntries(showDir)) {
      if (!child.isFile() || !isVideoFile(child.name)) continue;
      const full = path.join(showDir, child.name);
      const stem = stripAudioLangSuffix(
        path.basename(child.name, path.extname(child.name))
      ).toLowerCase();
      const group = looseByStem.get(stem) || [];
      group.push(full);
      looseByStem.set(stem, group);
    }
    for (const group of looseByStem.values()) {
      const video = preferVideo(group);
      if (video) episodes.push(episodeRecord(resourcesDir, video, showTitle, null));
    }

    if (episodes.length === 0) continue;

    // One row per SxxExx — .en/.ja copies are audio variants, not separate episodes
    const deduped = dedupeEpisodesByNumber(episodes);
    deduped.sort((a, b) => a.season - b.season || a.episode - b.episode);

    const seasonsMap = new Map();
    for (const ep of deduped) {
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
      posterVideoPath: deduped[0].videoPath,
      metadata: emptyMetadata(),
    });
  }

  return seriesList;
}

/** Prefer the richer file when the same season/episode appears multiple times. */
function episodeQuality(ep) {
  let score = 0;
  score += (ep.audioTracks?.length || 0) * 10;
  if (ep.title && !/^episode$/i.test(ep.title)) score += 5;
  if (itemHasSubtitles(ep)) score += 3;
  const base = path.basename(ep.videoPath || '');
  if (/\.en\.mp4$/i.test(base)) score += 4;
  else if (/\.mp4$/i.test(base)) score += 2;
  return score;
}

function dedupeEpisodesByNumber(episodes) {
  const byKey = new Map();
  for (const ep of episodes) {
    const key = `${ep.season}:${ep.episode}`;
    const prev = byKey.get(key);
    if (!prev || episodeQuality(ep) > episodeQuality(prev)) {
      byKey.set(key, ep);
    }
  }
  return [...byKey.values()];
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

  return { movies, series, byId, resourcesDir, lastUpdated: Date.now() };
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

function publicSubtitles(item) {
  const list = Array.isArray(item.subtitles) ? item.subtitles : [];
  return list
    .filter((s) => s.path && fs.existsSync(s.path))
    .map((s, index) => ({
      index: s.index != null ? s.index : index,
      lang: s.lang || null,
      title: s.title || null,
      label: s.label || s.title || 'Subtitles',
      url: `/subtitles/${item.id}/${s.index != null ? s.index : index}`,
    }));
}

function publicAudioTracks(item) {
  const list = Array.isArray(item.audioTracks) ? item.audioTracks : [];
  return list.map((t, index) => {
    const lang = t.lang || 'en';
    return {
      index: t.index != null ? t.index : index,
      lang,
      title: t.title || null,
      label: t.label || 'Audio',
      url: `/video/${item.id}?audio=${encodeURIComponent(lang)}`,
    };
  });
}

/** Short codes for UI badges: en → EN, ja → JP, es → ES, … */
function publicAudioLangs(item) {
  const list = Array.isArray(item.audioTracks) ? item.audioTracks : [];
  const langs = [
    ...new Set(
      list
        .map((t) => (t.lang || '').toLowerCase())
        .filter(Boolean)
        .map((l) => (l === 'ja' ? 'jp' : l))
    ),
  ];
  const rank = (l) => (l === 'en' ? 0 : l === 'jp' ? 1 : 2);
  return langs.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** Resolve which file to stream for ?audio=en|ja */
function resolvePlayablePath(item, audioQuery) {
  if (!item) return null;
  const tracks = Array.isArray(item.audioTracks) ? item.audioTracks : [];
  const wanted = normalizeLang(audioQuery) || 'en';
  const hit =
    tracks.find((t) => t.lang === wanted) ||
    tracks.find((t) => t.lang === 'en') ||
    tracks[0];
  if (hit?.filePath && fs.existsSync(hit.filePath)) return hit.filePath;
  return item.videoPath || null;
}

function publicMovie(movie) {
  const subtitles = publicSubtitles(movie);
  const audioTracks = publicAudioTracks(movie);
  return {
    id: movie.id,
    type: 'movie',
    title: movie.title,
    year: movie.year,
    hasSubtitles: itemHasSubtitles(movie),
    subtitles,
    audioTracks,
    audioLangs: publicAudioLangs(movie),
    posterUrl: posterUrlFor(movie),
    posterSource: movie.posterSource,
    metadata: movie.metadata,
  };
}

function publicEpisode(ep) {
  const subtitles = publicSubtitles(ep);
  const audioTracks = publicAudioTracks(ep);
  return {
    id: ep.id,
    type: 'episode',
    title: ep.title,
    season: ep.season,
    episode: ep.episode,
    hasSubtitles: itemHasSubtitles(ep),
    subtitles,
    audioTracks,
    audioLangs: publicAudioLangs(ep),
    posterUrl: posterUrlFor(ep),
    posterSource: ep.posterSource,
    metadata: ep.metadata,
  };
}

function publicSeriesSummary(show) {
  const episodes = show.seasons.flatMap((s) => s.episodes);
  const episodeCount = episodes.length;
  const withSubs = episodes.filter((ep) => itemHasSubtitles(ep)).length;
  const hasSubtitles = episodeCount > 0 && withSubs === episodeCount;
  const hasPartialSubtitles = withSubs > 0 && withSubs < episodeCount;
  const langSet = new Set();
  for (const ep of episodes) {
    for (const lang of publicAudioLangs(ep)) langSet.add(lang);
  }
  const audioLangs = [...langSet].sort((a, b) => {
    const rank = (l) => (l === 'en' ? 0 : l === 'jp' ? 1 : 2);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  return {
    id: show.id,
    type: 'series',
    title: show.title,
    seasonCount: show.seasons.length,
    episodeCount,
    hasSubtitles,
    hasPartialSubtitles,
    subtitleCoverage: hasSubtitles ? 'all' : hasPartialSubtitles ? 'partial' : 'none',
    audioLangs,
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

/**
 * After a background remux, refresh paths / audio variants / subs.
 * Matches by MKV path or canonical stem so .en/.ja copies share one catalog id.
 */
function applyRemuxToCatalog(catalog, { mkvPath, mp4Path, outputs }) {
  if (!catalog) return null;

  const resolvedMkv = mkvPath ? path.resolve(mkvPath) : null;
  const primary =
    mp4Path ||
    outputs?.find((o) => o.lang === 'en')?.mp4Path ||
    outputs?.[0]?.mp4Path;
  if (!primary) return null;

  const resolvedPrimary = path.resolve(primary);
  const canonStem = stripAudioLangSuffix(
    path.basename(resolvedPrimary, path.extname(resolvedPrimary))
  ).toLowerCase();
  const primaryDir = path.dirname(resolvedPrimary);

  let target = null;
  for (const item of catalog.byId.values()) {
    if (item.type !== 'movie' && item.type !== 'episode') continue;
    if (!item.videoPath && !item.relPath) continue;

    if (resolvedMkv) {
      const itemCanon = stripAudioLangSuffix(
        path.basename(item.videoPath || '', path.extname(item.videoPath || ''))
      ).toLowerCase();
      const mkvCanon = stripAudioLangSuffix(
        path.basename(resolvedMkv, path.extname(resolvedMkv))
      ).toLowerCase();
      if (
        path.dirname(path.resolve(item.videoPath || primaryDir)) === primaryDir &&
        itemCanon === mkvCanon
      ) {
        target = item;
        break;
      }
      // Still catalogued as the MKV itself
      if (item.videoPath && path.resolve(item.videoPath) === resolvedMkv) {
        target = item;
        break;
      }
    }

    if (item.videoPath) {
      const vp = path.resolve(item.videoPath);
      const stem = stripAudioLangSuffix(
        path.basename(vp, path.extname(vp))
      ).toLowerCase();
      if (path.dirname(vp) === primaryDir && stem === canonStem) {
        target = item;
        break;
      }
    }
  }

  if (!target) return null;

  const audioTracks = attachAudioTracks(resolvedPrimary);
  const defaultPath =
    audioTracks.find((t) => t.lang === 'en')?.filePath || resolvedPrimary;

  target.videoPath = defaultPath;
  target.relPath = canonicalRelPath(catalog.resourcesDir, defaultPath);
  target.audioTracks = audioTracks;
  const attached = attachSubtitles(defaultPath);
  target.subtitlePath = attached.subtitlePath;
  target.subtitles = attached.subtitles;

  for (const show of catalog.series) {
    if (show.posterVideoPath && resolvedMkv) {
      const posterCanon = stripAudioLangSuffix(
        path.basename(show.posterVideoPath, path.extname(show.posterVideoPath))
      ).toLowerCase();
      const mkvCanon = stripAudioLangSuffix(
        path.basename(resolvedMkv, path.extname(resolvedMkv))
      ).toLowerCase();
      if (posterCanon === mkvCanon) show.posterVideoPath = defaultPath;
    }
  }

  catalog.lastUpdated = Date.now();
  return target;
}

module.exports = {
  buildCatalog,
  libraryIndex,
  publicMovie,
  publicSeriesDetail,
  publicPlayable,
  getPlayable,
  getPosterTarget,
  resolvePlayablePath,
  applyRemuxToCatalog,
  attachSubtitles,
  attachAudioTracks,
  itemHasSubtitles,
  isPathInside,
  VIDEO_EXTS,
  parseTitleYear,
  parseEpisodeCodes,
  parseEpisodeTitle,
  parseSeasonFolder,
  toDisplayTitle,
  stripReleaseNoise,
  listPreferredVideosInDir,
};
