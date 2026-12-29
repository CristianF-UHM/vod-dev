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
const { applyTags, publicTags } = require('./tags');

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
    .replace(/\b(?:x264|x265|h264|h265|hevc)[-_. ]+[A-Za-z0-9]+/gi, ' ')
    .replace(RELEASE_NOISE, ' ')
    .replace(/[._-]+/g, ' ')
    .replace(/[\[\](){}]/g, ' ') // orphan brackets after partial noise strip
    .replace(/\b\d{1,2}\s*bits?\b/gi, ' ')
    .replace(/\bdual\s*audio\b/gi, ' ')
    .replace(/\bdd\b/gi, ' ')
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

/**
 * Show folder names often keep the release title ("Show S01-S03+Movie 1080p …").
 * Display name drops that. The folder itself stays put so ids and paths do not change.
 */
function displayShowTitle(folderName) {
  let text = stripReleaseNoise(folderName);
  text = text
    .replace(/\+\s*movies?\b/gi, ' ')
    .replace(/\bS\d{1,2}(?:\s+S\d{1,2})+\b/gi, ' ')
    .replace(/\b\d{1,2}bits?\b/gi, ' ')
    .replace(/\bcomplete\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return toDisplayTitle(text) || String(folderName).replace(/[._]/g, ' ').trim();
}

/** Extract SxxEyy (or NxNN / Episode N / anime _-_NN_-_) from a filename stem. */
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

  // Fansub / BD release style: Show_-_01_(tags) or Show - 01 - Title
  const anime =
    stem.match(/[_-][_-](\d{1,3})[_-](?:[_-]|[\s(])/) ||
    stem.match(/\s+-\s+(\d{1,3})\s+-\s+/);
  if (anime) {
    return { season: null, episode: Number(anime[1]) };
  }

  return null;
}

/** Franchise movie sitting with a show ("… Movie 01 …"), not a numbered episode. */
function looksLikeShowMovie(stem) {
  return /\bmovies?\b/i.test(String(stem || ''));
}

function movieNumberFromStem(stem) {
  const m = String(stem || '').match(/\bmovies?\s*0*(\d{1,3})\b/i);
  return m ? Number(m[1]) : null;
}

/**
 * "Jujutsu Kaisen Movie 01 Jujutsu Kaisen 0" → "Jujutsu Kaisen 0".
 * Drops one leading show title and the Movie NN marker; keeps the rest.
 */
function franchiseMovieTitle(stem) {
  const cleaned = String(stem)
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || 'Movie';
}

function yearInTitle(title) {
  const text = String(title);
  const wrapped = text.match(/\((19|20)\d{2}\)/);
  if (wrapped) return Number(wrapped[0].slice(1, -1));
  const bare = text.match(/\b(19|20)\d{2}\b/);
  return bare ? Number(bare[0]) : null;
}

function parseShowMovieTitle(stem, showTitle) {
  let text = stripReleaseNoise(stem);
  const show = stripReleaseNoise(showTitle);
  if (show) {
    text = text.replace(new RegExp(`^${escapeRegExp(show)}\\s*`, 'i'), '').trim();
  }
  text = text.replace(/\bmovies?\s*0*\d{1,3}\b/i, ' ').replace(/\s+/g, ' ').trim();
  return toDisplayTitle(text) || 'Movie';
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

/** Folders that hold bonuses / deleted scenes / music videos / etc. */
const EXTRAS_FOLDER_RE =
  /^(extras?|bonus(es)?|deleted(\s*scenes?)?|music\s*videos?|featurettes?|omake|special\s*features?|trailers?|shorts?|ncop|nced|menus?)$/i;

/**
 * Classify a show child folder for catalog grouping.
 * @returns {{ kind: 'season'|'extras'|'specials', seasonNum: number|null, label: string }}
 */
function classifyShowChildFolder(name) {
  const n = String(name || '').trim();

  if (/^specials?$/i.test(n)) {
    return { kind: 'specials', seasonNum: 0, label: 'Specials' };
  }

  if (/^movies?$/i.test(n)) {
    return { kind: 'movies', seasonNum: 0, label: 'Movies' };
  }

  // Extras Season 01 / Season 01 Extras / S01 Extras / Extras S01
  const extrasSeason =
    n.match(/^extras?\s*[-–—_]?\s*(?:season\s*)?(\d{1,2})$/i) ||
    n.match(/^(?:season\s*)?(\d{1,2})\s*[-–—_]?\s*extras?$/i) ||
    n.match(/^s(\d{1,2})\s*[-–—_]?\s*extras?$/i) ||
    n.match(/^extras?\s*s(\d{1,2})$/i);
  if (extrasSeason) {
    const seasonNum = Number(extrasSeason[1]);
    return {
      kind: 'extras',
      seasonNum,
      label: `Extras Season ${String(seasonNum).padStart(2, '0')}`,
    };
  }

  if (EXTRAS_FOLDER_RE.test(n) || /\b(extra|bonus|deleted\s*scene|music\s*video|featurette|omake)\b/i.test(n)) {
    return { kind: 'extras', seasonNum: null, label: 'Extras' };
  }

  const seasonNum = parseSeasonFolder(n);
  if (seasonNum === 0) {
    return { kind: 'specials', seasonNum: 0, label: 'Specials' };
  }
  if (seasonNum != null) {
    return {
      kind: 'season',
      seasonNum,
      label: `Season ${String(seasonNum).padStart(2, '0')}`,
    };
  }

  // Unknown folder name — keep prior behavior (treat as Season 01 content)
  return { kind: 'season', seasonNum: 1, label: n };
}

function seasonGroupSortKey(group) {
  // Main seasons first, then show movies, then extras, then specials —
  // so extras never sit between Season N and Season N+1.
  if (group.kind === 'specials') return 200000 + (group.number || 0);
  if (group.kind === 'movies') return 50000 + (group.number || 0);
  if (group.kind === 'extras') {
    // Untied "Extras" before per-season extras blocks
    if (group.number == null || group.number === 0) return 100000;
    return 100000 + group.number;
  }
  return group.number || 0;
}

// ---------------------------------------------------------------------------
// 3. Filesystem walk helpers
// ---------------------------------------------------------------------------

function isEvenVolumeStem(stem) {
  return /\.even$/i.test(String(stem || ''));
}

function stripEvenSuffix(stem) {
  return String(stem || '').replace(/\.even$/i, '');
}

/** Folder titles keep their dots. Only a real video extension is removed. */
function mediaTitleStem(value) {
  const base = path.basename(String(value || '')).replace(/\.(mp4|mkv|webm|m4v|ogg)$/i, '');
  return stripAudioLangSuffix(stripEvenSuffix(base));
}

function evenSiblingMp4(filePath) {
  const parsed = path.parse(filePath);
  const candidate = path.join(parsed.dir, `${parsed.name}.even.mp4`);
  return fs.existsSync(candidate) ? candidate : null;
}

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
    const raw = path.basename(p, ext);
    const even = isEvenVolumeStem(raw);
    const stem = stripEvenSuffix(raw);
    const lang = parseAudioLangSuffix(stem);
    let score = 0;
    if (ext === '.mp4' && lang === 'en') score = 100;
    else if (ext === '.mp4' && !lang) score = 90;
    else if (ext === '.mp4' && lang === 'ja') score = 80;
    else if (ext === '.mp4') score = 70;
    else if (ext === '.webm') score = 50;
    else if (ext === '.ogg') score = 40;
    else if (ext === '.mkv') score = 10;
    // A finished even-volume MP4 is the file we play.
    if (even && ext === '.mp4') score += 40;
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
    const base = path.basename(videoPath, path.extname(videoPath));
    const stem = stripAudioLangSuffix(stripEvenSuffix(base)).toLowerCase();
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
  const stem = stripAudioLangSuffix(stripEvenSuffix(parsed.name));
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
  const canon = stripAudioLangSuffix(
    stripEvenSuffix(path.basename(videoPath, path.extname(videoPath)))
  );
  if (!fs.existsSync(dir)) return [];

  const explicit = [];
  const plain = [];
  for (const name of fs.readdirSync(dir)) {
    if (path.extname(name).toLowerCase() !== '.mp4') continue;
    if (name.toLowerCase().includes('.partial.')) continue;
    const rawStem = path.basename(name, path.extname(name));
    const even = isEvenVolumeStem(rawStem);
    const stem = stripEvenSuffix(rawStem);
    if (stripAudioLangSuffix(stem).toLowerCase() !== canon.toLowerCase()) continue;
    const lang = parseAudioLangSuffix(stem);
    const full = path.join(dir, name);
    const entry = {
      lang: lang || 'en',
      explicit: Boolean(lang),
      even,
      filePath: full,
      title: null,
      label: lang && LANG_LABELS[lang] ? LANG_LABELS[lang] : langLabel(lang || 'en', 0),
      evenPath: even ? full : null,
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

  // One entry per language. The .even file is the one we play.
  const byLang = new Map();
  for (const v of variants) {
    const prev = byLang.get(v.lang);
    if (!prev || (v.even && !prev.even)) byLang.set(v.lang, v);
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
      evenPath: isEvenVolumeStem(path.basename(videoPath, path.extname(videoPath)))
        ? videoPath
        : evenSiblingMp4(videoPath),
    },
  ];
}

function attachAudioTracks(videoPath) {
  return discoverAudioVariants(videoPath);
}

function movieRecord(resourcesDir, videoPath, titleHint) {
  const canonRel = canonicalRelPath(resourcesDir, videoPath);
  const id = makeId(canonRel);
  const base = mediaTitleStem(titleHint || path.basename(videoPath));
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
    tags: [],
  };
}

function episodeRecord(resourcesDir, videoPath, showTitle, seasonHint, group = null) {
  const canonRel = canonicalRelPath(resourcesDir, videoPath);
  const id = makeId(canonRel);
  const stem = stripAudioLangSuffix(
    stripEvenSuffix(path.basename(videoPath, path.extname(videoPath)))
  );
  const codes = parseEpisodeCodes(stem);
  let kind = group?.kind || 'season';
  // "Movie 01" is a film. A release tag such as "S01-S03+Movie" is not,
  // once the filename also has an episode code.
  if (!codes && looksLikeShowMovie(stem)) kind = 'movies';
  const season =
    kind === 'movies'
      ? 0
      : kind === 'extras'
        ? group.seasonNum != null
          ? group.seasonNum
          : 0
        : codes?.season != null
          ? codes.season
          : seasonHint != null
            ? seasonHint
            : 1;
  const episode =
    kind === 'movies'
      ? movieNumberFromStem(stem) || 1
      : codes?.episode != null
        ? codes.episode
        : 1;
  const episodeTitle =
    kind === 'movies'
      ? looksLikeShowMovie(stem)
        ? parseShowMovieTitle(stem, showTitle)
        : franchiseMovieTitle(stem)
      : parseEpisodeTitle(stem, showTitle);
  const { subtitlePath, subtitles } = attachSubtitles(videoPath);
  const audioTracks = attachAudioTracks(videoPath);
  const defaultPath = audioTracks.find((t) => t.lang === 'en')?.filePath || videoPath;

  const groupLabel =
    kind === 'movies'
      ? 'Movies'
      : group?.label ||
        (kind === 'specials'
          ? 'Specials'
          : kind === 'extras'
            ? group?.seasonNum != null
              ? `Extras Season ${String(group.seasonNum).padStart(2, '0')}`
              : 'Extras'
            : `Season ${String(season).padStart(2, '0')}`);

  const listGroup =
    kind === 'movies'
      ? 'movies:0'
      : kind === 'extras'
        ? `extras:${group?.seasonNum != null ? group.seasonNum : 'all'}`
        : kind === 'specials'
          ? 'specials:0'
          : `season:${season}`;

  return {
    id,
    type: 'episode',
    title: episodeTitle,
    season,
    episode,
    showTitle,
    groupKind: kind,
    groupLabel,
    listGroup,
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

function itemHasEven(item) {
  const list = Array.isArray(item?.audioTracks) ? item.audioTracks : [];
  return list.some((track) => (track.lang || 'en') === 'en' && track.evenPath);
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

function pushVideosAsEpisodes(episodes, resourcesDir, videos, showTitle, group) {
  const seasonHint =
    group.kind === 'season' ? group.seasonNum : group.kind === 'specials' ? 0 : group.seasonNum;
  for (const video of videos) {
    episodes.push(episodeRecord(resourcesDir, video, showTitle, seasonHint, group));
  }
}

function scanSeries(resourcesDir) {
  const tvDir = path.join(resourcesDir, 'TV');
  const seriesList = [];

  for (const showEntry of listEntries(tvDir)) {
    if (!showEntry.isDirectory() || showEntry.name.startsWith('.')) continue;

    const showTitle = showEntry.name.replace(/[._]/g, ' ').trim();
    const displayTitle = displayShowTitle(showTitle);
    const showDir = path.join(tvDir, showEntry.name);
    const episodes = [];

    for (const child of listEntries(showDir)) {
      if (child.name.startsWith('.')) continue;

      if (child.isDirectory()) {
        const cls = classifyShowChildFolder(child.name);
        const childDir = path.join(showDir, child.name);
        pushVideosAsEpisodes(
          episodes,
          resourcesDir,
          listPreferredVideosInDir(childDir),
          showTitle,
          cls
        );

        // Season N / Extras / … → Extras Season N (not mixed into main episodes)
        if (cls.kind === 'season') {
          for (const sub of listEntries(childDir)) {
            if (!sub.isDirectory() || sub.name.startsWith('.')) continue;
            const subCls = classifyShowChildFolder(sub.name);
            if (subCls.kind !== 'extras') continue;
            const extrasGroup = {
              kind: 'extras',
              seasonNum: cls.seasonNum,
              label: `Extras Season ${String(cls.seasonNum).padStart(2, '0')}`,
            };
            pushVideosAsEpisodes(
              episodes,
              resourcesDir,
              listPreferredVideosInDir(path.join(childDir, sub.name)),
              showTitle,
              extrasGroup
            );
          }
        }
        continue;
      }
    }

    // Loose videos directly under the show folder (prefer mp4 over mkv per canonical stem)
    const looseByStem = new Map();
    for (const child of listEntries(showDir)) {
      if (!child.isFile() || !isVideoFile(child.name)) continue;
      const full = path.join(showDir, child.name);
      const stem = stripAudioLangSuffix(
        stripEvenSuffix(path.basename(child.name, path.extname(child.name)))
      ).toLowerCase();
      const group = looseByStem.get(stem) || [];
      group.push(full);
      looseByStem.set(stem, group);
    }
    for (const group of looseByStem.values()) {
      const video = preferVideo(group);
      if (video) {
        episodes.push(
          episodeRecord(resourcesDir, video, showTitle, null, {
            kind: 'season',
            seasonNum: null,
            label: null,
          })
        );
      }
    }

    if (episodes.length === 0) continue;

    // One row per SxxExx in main seasons; extras/specials dedupe by path
    const deduped = dedupeEpisodesByNumber(episodes);
    const unnumberedMovies = deduped.filter(
      (ep) => ep.groupKind === 'movies' && !movieNumberFromStem(path.basename(ep.videoPath || ''))
    );
    unnumberedMovies.sort((a, b) => {
      const yearA = yearInTitle(a.title) ?? 9999;
      const yearB = yearInTitle(b.title) ?? 9999;
      return yearA - yearB || a.title.localeCompare(b.title);
    });
    unnumberedMovies.forEach((ep, index) => {
      ep.episode = index + 1;
    });
    deduped.sort((a, b) => a.season - b.season || a.episode - b.episode || a.title.localeCompare(b.title));

    const seasonsMap = new Map();
    for (const ep of deduped) {
      const key = ep.listGroup || `season:${ep.season}`;
      if (!seasonsMap.has(key)) {
        seasonsMap.set(key, {
          key,
          kind: ep.groupKind || 'season',
          number: ep.groupKind === 'extras' ? ep.season || 0 : ep.season,
          label:
            ep.groupLabel ||
            (ep.season === 0 ? 'Specials' : `Season ${String(ep.season).padStart(2, '0')}`),
          episodes: [],
        });
      }
      seasonsMap.get(key).episodes.push(ep);
    }

    const seasons = [...seasonsMap.values()].sort(
      (a, b) => seasonGroupSortKey(a) - seasonGroupSortKey(b)
    );

    const showRel = relFrom(resourcesDir, showDir);
    const seriesId = makeId(`series:${showRel}`);
    const mainEp =
      deduped.find((e) => e.groupKind === 'season') || deduped[0];

    seriesList.push({
      id: seriesId,
      type: 'series',
      title: displayTitle,
      seasons,
      posterSource: 'title',
      posterPath: null,
      posterVideoPath: mainEp.videoPath,
      metadata: emptyMetadata(),
      tags: [],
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
  if (/\.even\.mp4$/i.test(base)) score += 6;
  if (/\.en\.(even\.)?mp4$/i.test(base)) score += 4;
  else if (/\.mp4$/i.test(base)) score += 2;
  return score;
}

function dedupeEpisodesByNumber(episodes) {
  const byKey = new Map();
  for (const ep of episodes) {
    const key =
      ep.groupKind === 'extras' || ep.groupKind === 'specials' || ep.groupKind === 'movies'
        ? `path:${ep.relPath}`
        : `${ep.listGroup || 'season'}:${ep.season}:${ep.episode}`;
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
    if (isEvenVolumeStem(path.basename(entry.name, path.extname(entry.name)))) continue;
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

  return applyTags({ movies, series, byId, resourcesDir, lastUpdated: Date.now() });
}

/**
 * Scan each library root and merge them. Same series id (same TV/Show path)
 * keeps one show, with seasons filled from whichever disk has them.
 * The first root wins when the same episode id exists twice.
 * @param {string[]} roots
 */
function buildLibraryCatalog(roots) {
  const dirs = (roots || []).map((root) => path.resolve(root)).filter((root) => fs.existsSync(root));
  if (dirs.length === 0) return buildCatalog(path.resolve(roots?.[0] || '.'));

  const catalogs = dirs.map((dir) => buildCatalog(dir));
  const movies = [];
  const seenMovies = new Set();
  const seriesById = new Map();

  for (const cat of catalogs) {
    for (const movie of cat.movies) {
      if (seenMovies.has(movie.id)) continue;
      seenMovies.add(movie.id);
      movies.push(movie);
    }
    for (const show of cat.series) {
      const prev = seriesById.get(show.id);
      if (!prev) {
        seriesById.set(show.id, show);
        continue;
      }
      const byKey = new Map(prev.seasons.map((season) => [season.key, season]));
      for (const season of show.seasons) {
        const existing = byKey.get(season.key);
        if (!existing) {
          prev.seasons.push(season);
          byKey.set(season.key, season);
          continue;
        }
        const seen = new Set(existing.episodes.map((ep) => ep.id));
        for (const ep of season.episodes) {
          if (!seen.has(ep.id)) existing.episodes.push(ep);
        }
        existing.episodes.sort((a, b) => (a.episode || 0) - (b.episode || 0));
      }
      prev.seasons.sort((a, b) => seasonGroupSortKey(a) - seasonGroupSortKey(b));
    }
  }

  const series = [...seriesById.values()];
  const byId = new Map();
  for (const movie of movies) byId.set(movie.id, movie);
  for (const show of series) {
    byId.set(show.id, show);
    for (const season of show.seasons) {
      for (const ep of season.episodes) byId.set(ep.id, ep);
    }
  }

  return applyTags({
    movies,
    series,
    byId,
    resourcesDir: dirs[0],
    libraryRoots: dirs,
    lastUpdated: Date.now(),
  });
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
      even: Boolean(t.evenPath),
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

/** Resolve which file to stream for ?audio=en|ja and ?even=1 */
function resolvePlayablePath(item, audioQuery, evenQuery) {
  if (!item) return null;
  const tracks = Array.isArray(item.audioTracks) ? item.audioTracks : [];
  const wanted = normalizeLang(audioQuery) || 'en';
  const hit =
    tracks.find((t) => t.lang === wanted) ||
    tracks.find((t) => t.lang === 'en') ||
    tracks[0];
  const useEven = String(evenQuery || '') === '1' || evenQuery === true;
  if (
    useEven &&
    hit &&
    (hit.lang === 'en' || hit.lang == null) &&
    hit.evenPath &&
    fs.existsSync(hit.evenPath)
  ) {
    return hit.evenPath;
  }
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
    hasEven: itemHasEven(movie),
    subtitles,
    audioTracks,
    audioLangs: publicAudioLangs(movie),
    posterUrl: posterUrlFor(movie),
    posterSource: movie.posterSource,
    metadata: movie.metadata,
    tags: Array.isArray(movie.tags) ? movie.tags : [],
    audience: movie.audience === 'family' ? 'family' : 'full',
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
    hasEven: itemHasEven(ep),
    subtitles,
    audioTracks,
    audioLangs: publicAudioLangs(ep),
    posterUrl: posterUrlFor(ep),
    posterSource: ep.posterSource,
    metadata: ep.metadata,
    audience: ep.audience === 'family' ? 'family' : 'full',
  };
}

/** A TV folder whose only titles are films, such as Harry Potter. */
function isMovieFranchise(show) {
  const episodes = (show?.seasons || []).flatMap((season) => season.episodes || []);
  return episodes.length > 0 && episodes.every((ep) => (ep.groupKind || 'season') === 'movies');
}

function publicSeriesSummary(show) {
  const episodes = show.seasons.flatMap((s) => s.episodes);
  const episodeCount = episodes.length;
  const withSubs = episodes.filter((ep) => itemHasSubtitles(ep)).length;
  const hasSubtitles = episodeCount > 0 && withSubs === episodeCount;
  const hasPartialSubtitles = withSubs > 0 && withSubs < episodeCount;
  const withEven = episodes.filter((ep) => itemHasEven(ep)).length;
  const hasEven = episodeCount > 0 && withEven === episodeCount;
  const hasPartialEven = withEven > 0 && withEven < episodeCount;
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
    hasEven,
    hasPartialEven,
    evenCoverage: hasEven ? 'all' : hasPartialEven ? 'partial' : 'none',
    audioLangs,
    posterUrl: posterUrlFor(show),
    posterSource: show.posterSource,
    metadata: show.metadata,
    tags: Array.isArray(show.tags) ? show.tags : [],
    audience: show.audience === 'family' ? 'family' : 'full',
    movieFranchise: isMovieFranchise(show),
  };
}

function publicSeriesDetail(show) {
  return {
    ...publicSeriesSummary(show),
    seasons: show.seasons.map((s) => ({
      key: s.key || `${s.kind || 'season'}:${s.number}`,
      number: s.number,
      kind: s.kind || 'season',
      label:
        s.label ||
        (s.kind === 'extras'
          ? s.number
            ? `Extras Season ${String(s.number).padStart(2, '0')}`
            : 'Extras'
          : s.kind === 'movies'
            ? 'Movies'
            : s.number === 0
              ? 'Specials'
              : `Season ${String(s.number).padStart(2, '0')}`),
      episodes: s.episodes.map((ep) => ({
        ...publicEpisode(ep),
        groupKind: ep.groupKind || s.kind || 'season',
      })),
    })),
  };
}

function libraryIndex(catalog) {
  return {
    movies: catalog.movies.map(publicMovie),
    series: catalog.series.map(publicSeriesSummary),
    tags: publicTags(),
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
    groupKind: item.groupKind || 'season',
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
  buildLibraryCatalog,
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
  applyTags,
  parseEpisodeCodes,
  parseEpisodeTitle,
  parseSeasonFolder,
  toDisplayTitle,
  displayShowTitle,
  stripReleaseNoise,
  listPreferredVideosInDir,
};
