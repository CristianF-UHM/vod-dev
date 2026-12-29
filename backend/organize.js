/**
 * Media organizer (ingest hook)
 *
 * Runs at boot before SRT→VTT / catalog / posters:
 *   1. Find loose videos in resources/inbox/ (recursive) and resources/ root
 *   2. Find unorganized root folders (not Movies/TV/inbox/.cache)
 *      - Season folders or SxxEyy names → TV/{Series}/…
 *      - Movie folders that share a title (Harry Potter …) → TV/{Franchise}/Movies/
 *      - Otherwise each subfolder is its own movie (title from the folder)
 *      - One large file per movie: .mkv, then .mp4, then .avi / .divx. Tiny files are skipped.
 *   3. Move video + matching .srt/.vtt into Movies/… or TV/…/Season XX/
 *   4. When a new series is ingested, pull title-matched Movies/ entries
 *      into TV/{Series}/Specials/ (franchise merge, e.g. JJK movie → show)
 *
 * Already-organized trees under Movies/ and TV/ are left alone (except merge pulls
 * and moving a loose English .even.mp4 beside its video).
 */

const fs = require('fs');
const path = require('path');
const {
  VIDEO_EXTS,
  parseTitleYear,
  parseEpisodeCodes,
  parseEpisodeTitle,
  toDisplayTitle,
  displayShowTitle,
  stripReleaseNoise,
} = require('./library');
const { stripAudioLangSuffix, parseAudioLangSuffix } = require('./extractSubs');
const { normalizeStem, overlapScore } = require('./srtToVtt');

const RESERVED_ROOT_DIRS = new Set(['Movies', 'TV', 'inbox', '.cache']);
const SUB_EXTS = ['.srt', '.vtt'];
/** Samples and stubs. A real episode can sit under this (one VeggieTales file is ~62 MB). */
const MIN_VIDEO_BYTES = 40 * 1024 * 1024;
/** Lower rank wins. .avi / .divx are the episode when that is all the drop contains. */
const INGEST_RANK = { '.mkv': 0, '.mp4': 1, '.m4v': 2, '.webm': 3, '.ogg': 4, '.avi': 5, '.divx': 6 };

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/** Windows-safe folder / file stem (keeps spaces and year parentheses). */
function sanitizeName(name) {
  return String(name)
    .replace(/[<>:"/\\|?*\[\]\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
}

function isVideoName(name) {
  return VIDEO_EXTS.has(path.extname(name).toLowerCase());
}

function fileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

/** Leveled English copy: "Show.en.even.mp4" or "Show.even.mp4". Not a new title. */
function isEvenVolumeFile(filePath) {
  return /\.even$/i.test(path.basename(filePath, path.extname(filePath)));
}

/** A file we will actually shelve: known container, not a partial, not a sample. */
function isIngestVideo(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (base.includes('.partial.')) return false;
  if (isEvenVolumeFile(filePath)) return false;
  const ext = path.extname(base);
  if (!Object.prototype.hasOwnProperty.call(INGEST_RANK, ext)) return false;
  return fileSize(filePath) >= MIN_VIDEO_BYTES;
}

function listIngestVideos(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listIngestVideos(full, out);
    else if (entry.isFile() && isIngestVideo(full)) out.push(full);
  }
  return out;
}

/** One file for a movie folder. .mkv beats .mp4; a larger file wins a tie. */
function pickBestVideo(dir) {
  const videos = listIngestVideos(dir);
  videos.sort((a, b) => {
    const rank = INGEST_RANK[path.extname(a).toLowerCase()] - INGEST_RANK[path.extname(b).toLowerCase()];
    if (rank !== 0) return rank;
    return fileSize(b) - fileSize(a);
  });
  return videos[0] || null;
}

/** S00 / S99 live outside the season run. A high episode number inside a real season stays there. */
function isBonusEpisode(codes) {
  if (!codes) return false;
  if (codes.season === 0 || codes.season >= 90) return true;
  if (codes.episode === 0) return true;
  return false;
}

function seasonNumberFromName(name) {
  const text = String(name);
  const seasonWord = text.match(/season\s*(\d{1,2})/i);
  if (seasonWord) return Number(seasonWord[1]);
  if (/^specials?$/i.test(text.trim())) return 0;
  // "Show S01 2019" is a season. "S01E02" is an episode filename, not a folder season.
  const short = text.match(/(?:^|[^A-Za-z0-9])S(\d{1,2})(?!E\d)/i);
  if (short) return Number(short[1]);
  return null;
}

/** Season folders or episode codes mean a show. A stack of titled folders does not. */
function folderLooksLikeSeries(rootDir) {
  if (!fs.existsSync(rootDir)) return false;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory() && seasonNumberFromName(entry.name) != null) return true;
  }
  for (const videoPath of listIngestVideos(rootDir)) {
    const stem = path.basename(videoPath, path.extname(videoPath));
    if (parseEpisodeCodes(stem)) return true;
  }
  return false;
}

function isSubName(name) {
  const ext = path.extname(name).toLowerCase();
  return ext === '.srt' || ext === '.vtt';
}

function moveFile(src, dest) {
  ensureDir(path.dirname(dest));
  if (fs.existsSync(dest)) {
    return { ok: false, reason: 'dest-exists', dest };
  }
  try {
    fs.renameSync(src, dest);
    return { ok: true, dest };
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(src, dest);
    fs.unlinkSync(src);
    return { ok: true, dest };
  }
}

/** Move a whole directory tree (rename, or copy+remove on cross-device). */
function moveDir(src, dest) {
  ensureDir(path.dirname(dest));
  if (fs.existsSync(dest)) {
    return { ok: false, reason: 'dest-exists', dest };
  }
  try {
    fs.renameSync(src, dest);
    return { ok: true, dest };
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    copyDirRecursive(src, dest);
    fs.rmSync(src, { recursive: true, force: true });
    return { ok: true, dest };
  }
}

function copyDirRecursive(src, dest) {
  ensureDir(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(from, to);
    else fs.copyFileSync(from, to);
  }
}

function removeEmptyDirs(dir, stopAt) {
  let current = dir;
  const stop = path.resolve(stopAt);
  while (current && path.resolve(current) !== stop) {
    if (!fs.existsSync(current)) {
      current = path.dirname(current);
      continue;
    }
    const entries = fs.readdirSync(current);
    if (entries.length > 0) break;
    fs.rmdirSync(current);
    current = path.dirname(current);
  }
}

// ---------------------------------------------------------------------------
// Discovery — inbox (recursive) + resources root (flat) + unorganized dirs
// ---------------------------------------------------------------------------

function listVideosRecursive(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listVideosRecursive(full, out);
    else if (entry.isFile() && isVideoName(entry.name)) out.push(full);
  }
  return out;
}

function listLooseRootVideos(resourcesDir) {
  if (!fs.existsSync(resourcesDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(resourcesDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) continue;
    if (entry.isFile() && isVideoName(entry.name)) {
      out.push(path.join(resourcesDir, entry.name));
    }
  }
  return out;
}

function listInboxDropDirs(resourcesDir) {
  const inboxDir = path.join(resourcesDir, 'inbox');
  if (!fs.existsSync(inboxDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(inboxDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    out.push(path.join(inboxDir, entry.name));
  }
  return out;
}

/** A file under inbox/Show/… is named from that folder, not from the loose-file pass. */
function isInboxDropVideo(resourcesDir, videoPath) {
  const rel = path.relative(path.join(resourcesDir, 'inbox'), videoPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return rel.includes(path.sep);
}

function listUnorganizedRootDirs(resourcesDir) {
  if (!fs.existsSync(resourcesDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(resourcesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (RESERVED_ROOT_DIRS.has(entry.name)) continue;
    out.push(path.join(resourcesDir, entry.name));
  }
  return out;
}

function listSubtitleCandidates(dirs) {
  const files = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      if (isSubName(entry.name)) files.push(path.join(dir, entry.name));
    }
  }
  return files;
}

/** Collect subtitle search dirs: video's folder, inbox, resources root. */
function subtitleSearchDirs(resourcesDir, videoPath) {
  const inboxDir = path.join(resourcesDir, 'inbox');
  const dirs = new Set([path.dirname(videoPath), resourcesDir, inboxDir]);
  return [...dirs];
}

/**
 * Subtitles that belong with one movie: in the movie folder itself, or
 * inside a single child folder (a subs directory next to the video).
 * Also checks the video's own folder when the file sits one level down.
 */
function listSubtitlesAligned(videoPath, movieFolder) {
  const roots = new Set([path.dirname(videoPath)]);
  if (movieFolder) roots.add(path.resolve(movieFolder));
  const out = [];
  const seen = new Set();

  function addFile(full) {
    const key = path.resolve(full);
    if (seen.has(key) || !isSubName(full)) return;
    seen.add(key);
    out.push(full);
  }

  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(root, entry.name);
      if (entry.isFile()) addFile(full);
      else if (entry.isDirectory()) {
        for (const child of fs.readdirSync(full, { withFileTypes: true })) {
          if (!child.isFile() || child.name.startsWith('.')) continue;
          addFile(path.join(full, child.name));
        }
      }
    }
  }
  return out;
}

/**
 * Prefer an .srt/.vtt whose name matches the video. Otherwise the closest
 * name to that video or its movie folder, and only inside the aligned set.
 * The paired extension beside the chosen file comes along too.
 */
function findMatchingSubtitles(videoPath, resourcesDir, searchRoot) {
  const videoStem = path.basename(videoPath, path.extname(videoPath));
  const videoDir = path.dirname(videoPath);
  const matched = [];
  const candidates = searchRoot
    ? listSubtitlesAligned(videoPath, searchRoot)
    : listSubtitleCandidates(subtitleSearchDirs(resourcesDir, videoPath));

  for (const ext of SUB_EXTS) {
    const named = candidates.find(
      (cand) => path.basename(cand).toLowerCase() === `${videoStem}${ext}`.toLowerCase()
    );
    const beside = path.join(videoDir, videoStem + ext);
    if (named) matched.push(named);
    else if (!searchRoot && fs.existsSync(beside)) matched.push(beside);
  }

  if (!matched.length) {
    const videoNorm = normalizeStem(videoPath);
    const folderNorm = normalizeStem(searchRoot || videoDir);
    let best = null;
    let bestScore = 0;
    for (const cand of candidates) {
      const candNorm = normalizeStem(cand);
      const score = Math.max(overlapScore(videoNorm, candNorm), overlapScore(folderNorm, candNorm));
      if (score > bestScore) {
        bestScore = score;
        best = cand;
      }
    }
    if (best && bestScore >= 0.5) matched.push(best);
  }

  const withTwins = [...matched];
  for (const file of matched) {
    const stem = path.basename(file, path.extname(file));
    const otherExt = path.extname(file).toLowerCase() === '.srt' ? '.vtt' : '.srt';
    const other = path.join(path.dirname(file), stem + otherExt);
    if (fs.existsSync(other)) withTwins.push(other);
  }

  return [...new Set(withTwins)];
}

// ---------------------------------------------------------------------------
// Destination planning
// ---------------------------------------------------------------------------

function extractShowTitle(stem) {
  const before = stem.split(/[Ss]\d{1,2}[Ee]\d{1,3}/)[0] || stem;
  const cleaned = toDisplayTitle(stripReleaseNoise(before).replace(/\s*-\s*$/g, '').trim());
  return sanitizeName(cleaned) || 'Unknown Show';
}

function planDestination(videoPath, resourcesDir) {
  const ext = path.extname(videoPath);
  const stem = path.basename(videoPath, ext);
  const codes = parseEpisodeCodes(stem);

  if (codes) {
    const showTitle = extractShowTitle(stem);
    const seasonFolder = `Season ${String(codes.season).padStart(2, '0')}`;
    const epCode = `S${String(codes.season).padStart(2, '0')}E${String(codes.episode).padStart(2, '0')}`;
    let epTitle = parseEpisodeTitle(stem, showTitle);
    if (/^episode$/i.test(epTitle)) epTitle = '';
    epTitle = sanitizeName(epTitle);

    const baseName = epTitle
      ? `${showTitle} - ${epCode} - ${epTitle}`
      : `${showTitle} - ${epCode}`;

    const dir = path.join(resourcesDir, 'TV', showTitle, seasonFolder);
    return {
      type: 'episode',
      dir,
      videoDest: path.join(dir, baseName + ext),
      label: `${showTitle}/${seasonFolder}/${baseName}${ext}`,
      showTitle,
    };
  }

  const { title, year } = parseTitleYear(stem);
  const folderName = sanitizeName(year ? `${title} (${year})` : title) || 'Unknown Movie';
  const dir = path.join(resourcesDir, 'Movies', folderName);
  return {
    type: 'movie',
    dir,
    videoDest: path.join(dir, folderName + ext),
    label: `Movies/${folderName}/${folderName}${ext}`,
  };
}

function cleanedMediaTitle(raw) {
  const { title, year } = parseTitleYear(raw);
  if (!title) return '';
  return sanitizeName(year ? `${title} (${year})` : title);
}

/** Prefer the video's own title. A code-like filename (HP4, "video") keeps the folder name. */
function titleFromFileOrFolder(fileStem, folderName) {
  const fromFile = cleanedMediaTitle(fileStem);
  const generic =
    !fromFile ||
    fromFile.length < 4 ||
    /^(movie|video|sample|title)( \(\d{4}\))?$/i.test(fromFile);
  if (!generic) return fromFile;
  return cleanedMediaTitle(folderName) || movieNameFromFolder(folderName) || fromFile;
}

function planShowMovie(showTitle, displayName, videoPath, resourcesDir, subtitleRoot) {
  const ext = path.extname(videoPath);
  const dir = path.join(resourcesDir, 'TV', showTitle, 'Movies');
  return {
    type: 'movie',
    dir,
    videoDest: path.join(dir, displayName + ext),
    label: `TV/${showTitle}/Movies/${displayName}${ext}`,
    showTitle: null,
    subtitleRoot: subtitleRoot || path.dirname(videoPath),
  };
}

/**
 * Plan destination for a video inside an unorganized root folder.
 * Pass insideSeries when the root is a show (season folders or episode codes),
 * so a film keeps its own filename instead of inheriting the collection folder.
 */
function planUnorganizedDirVideo(videoPath, rootDir, resourcesDir, opts = {}) {
  const seriesRaw = path.basename(rootDir);
  const showTitle =
    sanitizeName(displayShowTitle(seriesRaw)) ||
    sanitizeName(seriesRaw.replace(/[._]/g, ' ')) ||
    seriesRaw;
  const relToRoot = path.relative(rootDir, videoPath);
  const parts = relToRoot.split(path.sep);
  const depthFromResources = 1 + parts.length; // rootDir itself is depth 1 under resources
  const ext = path.extname(videoPath);
  const stem = path.basename(videoPath, ext);
  const codes = parseEpisodeCodes(stem);
  const childFolder = parts.length >= 2 ? parts[0] : null;
  const seasonFromFolder = childFolder ? seasonNumberFromName(childFolder) : null;

  // A film in a show drop: not a season folder, and the file has no SxxEyy.
  // Name it from the file (Prelude, 2022), not from the collection folder.
  if (opts.insideSeries && !codes && seasonFromFolder == null) {
    const display = titleFromFileOrFolder(stem, childFolder || stem);
    return planShowMovie(showTitle, display, videoPath, resourcesDir, path.dirname(videoPath));
  }

  const looksLikeSeries =
    depthFromResources >= 3 ||
    seasonFromFolder != null ||
    Boolean(codes) ||
    parts.length >= 2;

  // Flat folder with only direct videos and no episode codes → movie folder
  if (!looksLikeSeries) {
    const { title, year } = parseTitleYear(seriesRaw);
    const folderName = sanitizeName(year ? `${title} (${year})` : title) || showTitle;
    const dir = path.join(resourcesDir, 'Movies', folderName);
    return {
      type: 'movie',
      dir,
      videoDest: path.join(dir, folderName + ext),
      label: `Movies/${folderName}/${folderName}${ext}`,
      showTitle: null,
    };
  }

  if (isBonusEpisode(codes)) {
    let extraTitle = parseEpisodeTitle(stem, showTitle);
    if (/^episode$/i.test(extraTitle)) extraTitle = '';
    extraTitle = sanitizeName(extraTitle);
    const baseName = extraTitle ? `${showTitle} - ${extraTitle}` : `${showTitle} - Extra`;
    const dir = path.join(resourcesDir, 'TV', showTitle, 'Extras');
    return {
      type: 'episode',
      dir,
      videoDest: path.join(dir, baseName + ext),
      label: `TV/${showTitle}/Extras/${baseName}${ext}`,
      showTitle,
    };
  }

  const seasonNum = codes?.season ?? seasonFromFolder ?? 1;
  const episodeNum = codes?.episode ?? 1;
  const seasonFolder =
    seasonNum === 0 ? 'Specials' : `Season ${String(seasonNum).padStart(2, '0')}`;
  const epCode =
    seasonNum === 0
      ? `Special ${String(episodeNum).padStart(2, '0')}`
      : `S${String(seasonNum).padStart(2, '0')}E${String(episodeNum).padStart(2, '0')}`;

  let epTitle = parseEpisodeTitle(stem, showTitle);
  if (/^episode$/i.test(epTitle)) epTitle = '';
  epTitle = sanitizeName(epTitle);
  const baseName = epTitle ? `${showTitle} - ${epCode} - ${epTitle}` : `${showTitle} - ${epCode}`;

  const dir = path.join(resourcesDir, 'TV', showTitle, seasonFolder);
  return {
    type: 'episode',
    dir,
    videoDest: path.join(dir, baseName + ext),
    label: `TV/${showTitle}/${seasonFolder}/${baseName}${ext}`,
    showTitle,
  };
}

const LEADING_STOP = new Set(['a', 'an', 'the', 'and', 'of', 'part']);

/** Words used to find a shared franchise, ignoring a trailing "(2005)". */
function leadingWords(name) {
  return movieNameFromFolder(name)
    .replace(/\((?:19|20)\d{2}\)/g, ' ')
    .replace(/['’]/g, '')
    .replace(/[^A-Za-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Longest shared start of the movie names, with filler words trimmed off
 * the end. "Harry Potter and the …" across the set becomes "Harry Potter".
 */
function sharedFranchise(folderNames) {
  const lists = folderNames.map(leadingWords).filter((list) => list.length > 0);
  if (lists.length < 2) return null;
  const first = lists[0];
  let i = 0;
  while (
    i < first.length &&
    lists.every((list) => list[i] && list[i].toLowerCase() === first[i].toLowerCase())
  ) {
    i += 1;
  }
  while (i > 0 && LEADING_STOP.has(first[i - 1].toLowerCase())) i -= 1;
  if (i < 2) return null;
  return first.slice(0, i).join(' ');
}

function planFranchiseMovie(franchise, folderPath, videoPath, resourcesDir) {
  const ext = path.extname(videoPath);
  const movieName = movieNameFromFolder(path.basename(folderPath));
  const dir = path.join(resourcesDir, 'TV', franchise, 'Movies');
  return {
    type: 'movie',
    dir,
    videoDest: path.join(dir, movieName + ext),
    label: `TV/${franchise}/Movies/${movieName}${ext}`,
    showTitle: null,
    subtitleRoot: folderPath,
  };
}

function planMovieFromFolder(folderPath, videoPath, resourcesDir) {
  const ext = path.extname(videoPath);
  const folderName = movieNameFromFolder(path.basename(folderPath));
  const dir = path.join(resourcesDir, 'Movies', folderName);
  return {
    type: 'movie',
    dir,
    videoDest: path.join(dir, folderName + ext),
    label: `Movies/${folderName}/${folderName}${ext}`,
    showTitle: null,
    subtitleRoot: folderPath,
  };
}

function subtitleDestName(videoDest, subPath) {
  const videoStem = path.basename(videoDest, path.extname(videoDest));
  return path.join(path.dirname(videoDest), videoStem + path.extname(subPath).toLowerCase());
}

// ---------------------------------------------------------------------------
// Franchise merge — Movies/ → TV/{Show}/Specials/
// ---------------------------------------------------------------------------

function titleKey(raw) {
  return normalizeStem(String(raw || ''))
    .replace(/['’]/g, '')
    .replace(/\b(19|20)\d{2}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when a movie folder is the show itself, or the show plus a short tag like "0". */
function titlesMatch(movieTitle, seriesTitle) {
  const a = titleKey(movieTitle);
  const b = titleKey(seriesTitle);
  if (!a || !b) return false;
  if (a === b) return true;
  const longer = a.length >= b.length ? a : b;
  const shorter = a.length >= b.length ? b : a;
  if (shorter.length >= 3 && longer.startsWith(`${shorter} `)) {
    const rest = longer.slice(shorter.length).trim();
    if (/^(0|movie|the movie|special|ova|\d{1,2})$/i.test(rest)) return true;
  }
  const score = overlapScore(a, b);
  const lenRatio = Math.min(a.length, b.length) / Math.max(a.length, b.length);
  return score >= 0.75 && lenRatio >= 0.75;
}

/** Folder title with release brackets removed. Keeps the written name and "(2005)". */
function movieNameFromFolder(folderName) {
  const cleaned = String(folderName)
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sanitizeName(cleaned) || sanitizeName(folderName);
}

/**
 * Distinct films parked in Specials (not "Show Movie 01") move under
 * TV/{Show}/Movies/ so the series page has one Movies group.
 * The source folder's name is used when that folder is still on disk.
 */
function releaseDistinctMoviesFromSpecials(resourcesDir, moved, skipped) {
  const tvDir = path.join(resourcesDir, 'TV');
  if (!fs.existsSync(tvDir)) return;

  function sourceNameFor(base) {
    const key = titleKey(base);
    for (const rootDir of listUnorganizedRootDirs(resourcesDir)) {
      if (!fs.existsSync(rootDir)) continue;
      for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const nice = movieNameFromFolder(entry.name);
        if (titleKey(nice) === key) return nice;
      }
    }
    return null;
  }

  for (const show of fs.readdirSync(tvDir, { withFileTypes: true })) {
    if (!show.isDirectory() || show.name.startsWith('.')) continue;
    const specialsDir = path.join(tvDir, show.name, 'Specials');
    if (!fs.existsSync(specialsDir)) continue;

    for (const entry of fs.readdirSync(specialsDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(INGEST_RANK, ext)) continue;
      const base = path.basename(entry.name, path.extname(entry.name));
      if (/\bmovies?\b/i.test(base)) continue;
      if (titlesMatch(base, show.name)) continue;

      const nice = sourceNameFor(base) || base;
      const videoSrc = path.join(specialsDir, entry.name);
      const videoDest = path.join(tvDir, show.name, 'Movies', nice + ext);
      const rel = path.relative(resourcesDir, videoSrc);
      if (fs.existsSync(videoDest)) {
        skipped.push({ file: rel, reason: 'dest-exists', dest: path.relative(resourcesDir, videoDest) });
        continue;
      }
      try {
        const videoMove = moveFile(videoSrc, videoDest);
        if (!videoMove.ok) {
          skipped.push({ file: rel, reason: videoMove.reason });
          continue;
        }
        const movedSubs = [];
        for (const subExt of SUB_EXTS) {
          const subSrc = path.join(specialsDir, base + subExt);
          if (!fs.existsSync(subSrc)) continue;
          const subMove = moveFile(subSrc, path.join(path.dirname(videoDest), nice + subExt));
          if (subMove.ok) movedSubs.push(nice + subExt);
        }
        moved.push({
          type: 'movie',
          from: rel,
          to: path.relative(resourcesDir, videoDest),
          subtitles: movedSubs,
          showTitle: null,
        });
      } catch (err) {
        skipped.push({ file: rel, reason: err.message || String(err) });
      }
    }
  }
}
function mergeMatchingMoviesIntoSeries(resourcesDir, showTitle, moved, skipped) {
  const moviesDir = path.join(resourcesDir, 'Movies');
  const specialsDir = path.join(resourcesDir, 'TV', showTitle, 'Specials');
  if (!fs.existsSync(moviesDir)) return;

  for (const entry of fs.readdirSync(moviesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (!titlesMatch(entry.name, showTitle)) continue;

    const movieFolder = path.join(moviesDir, entry.name);
    const videos = listVideosRecursive(movieFolder);
    if (videos.length === 0) continue;

    ensureDir(specialsDir);

    for (const videoPath of videos) {
      const ext = path.extname(videoPath);
      const { title, year } = parseTitleYear(entry.name);
      const base =
        sanitizeName(year ? `${title} (${year})` : title) || sanitizeName(entry.name);
      const videoDest = path.join(specialsDir, base + ext);
      const rel = path.relative(resourcesDir, videoPath);

      if (fs.existsSync(videoDest)) {
        skipped.push({ file: rel, reason: 'dest-exists', dest: path.relative(resourcesDir, videoDest) });
        continue;
      }

      try {
        const subs = findMatchingSubtitles(videoPath, resourcesDir);
        const videoMove = moveFile(videoPath, videoDest);
        if (!videoMove.ok) {
          skipped.push({ file: rel, reason: videoMove.reason });
          continue;
        }

        const movedSubs = [];
        for (const sub of subs) {
          if (!fs.existsSync(sub)) continue;
          const dest = subtitleDestName(videoDest, sub);
          const subMove = moveFile(sub, dest);
          if (subMove.ok) movedSubs.push(path.basename(dest));
        }

        moved.push({
          type: 'special',
          from: rel,
          to: path.relative(resourcesDir, videoDest),
          subtitles: movedSubs,
          mergedInto: showTitle,
        });
      } catch (err) {
        skipped.push({ file: rel, reason: err.message || String(err) });
      }
    }

    // Drop empty movie folder after merge
    try {
      removeEmptyDirs(movieFolder, moviesDir);
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// Move one video + its subtitles
// ---------------------------------------------------------------------------

function relocateVideo(videoPath, plan, resourcesDir, moved, skipped) {
  const rel = path.relative(resourcesDir, videoPath);

  if (fs.existsSync(plan.videoDest)) {
    skipped.push({ file: rel, reason: 'dest-exists', dest: plan.label });
    return false;
  }

  const subs = findMatchingSubtitles(videoPath, resourcesDir, plan.subtitleRoot);
  const videoMove = moveFile(videoPath, plan.videoDest);
  if (!videoMove.ok) {
    skipped.push({ file: rel, reason: videoMove.reason, dest: plan.label });
    return false;
  }

  const movedSubs = [];
  for (const sub of subs) {
    if (!fs.existsSync(sub)) continue;
    const dest = subtitleDestName(plan.videoDest, sub);
    const subMove = moveFile(sub, dest);
    if (subMove.ok) movedSubs.push(path.basename(dest));
    else skipped.push({ file: path.relative(resourcesDir, sub), reason: subMove.reason });
  }

  moved.push({
    type: plan.type,
    from: rel,
    to: plan.label,
    subtitles: movedSubs,
    showTitle: plan.showTitle || null,
  });
  return true;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function episodeTitleFromLooseName(stem, showTitle) {
  let text = stripReleaseNoise(stem).replace(/^(?:19|20)\d{2}\s+/, '').trim();
  const show = stripReleaseNoise(showTitle);
  const compactShow = show.toLowerCase().replace(/\s+/g, '');
  if (compactShow) {
    const words = text.split(' ');
    let acc = '';
    for (let i = 0; i < words.length; i += 1) {
      acc += words[i].toLowerCase();
      if (acc === compactShow) {
        text = words.slice(i + 1).join(' ');
        break;
      }
      if (!compactShow.startsWith(acc)) break;
    }
  }
  return sanitizeName(toDisplayTitle(text.replace(/^[-–—]+\s*/, '').trim()));
}

/**
 * A folder of episodes with no SxxEyy and no season folders.
 * The folder name is the show. Files are Season 01 in name order.
 */
function planFlatShowEpisode(showTitle, videoPath, resourcesDir, episodeNum) {
  const ext = path.extname(videoPath);
  const stem = path.basename(videoPath, ext);
  const epCode = `S01E${String(episodeNum).padStart(2, '0')}`;
  const epTitle = episodeTitleFromLooseName(stem, showTitle);
  const baseName = epTitle ? `${showTitle} - ${epCode} - ${epTitle}` : `${showTitle} - ${epCode}`;
  const dir = path.join(resourcesDir, 'TV', showTitle, 'Season 01');
  return {
    type: 'episode',
    dir,
    videoDest: path.join(dir, baseName + ext),
    label: `TV/${showTitle}/Season 01/${baseName}${ext}`,
    showTitle,
    subtitleRoot: path.dirname(videoPath),
  };
}

function buildDropJobs(rootDir, resourcesDir) {
  const asSeries = folderLooksLikeSeries(rootDir);
  const directVideos = listIngestVideos(rootDir).filter((videoPath) => path.dirname(videoPath) === rootDir);
  const jobs = [];

  if (!asSeries && directVideos.length >= 2) {
    const showTitle =
      sanitizeName(displayShowTitle(path.basename(rootDir))) ||
      sanitizeName(path.basename(rootDir).replace(/[._]/g, ' ')) ||
      'Unknown Show';
    const ordered = [...directVideos].sort((a, b) =>
      path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true })
    );
    ordered.forEach((videoPath, index) => {
      jobs.push({
        videoPath,
        plan: planFlatShowEpisode(showTitle, videoPath, resourcesDir, index + 1),
      });
    });
    return jobs;
  }

  if (asSeries) {
    for (const videoPath of listIngestVideos(rootDir)) {
      const plan = planUnorganizedDirVideo(videoPath, rootDir, resourcesDir, {
        insideSeries: true,
      });
      plan.subtitleRoot = path.dirname(videoPath);
      jobs.push({ videoPath, plan });
    }
    return jobs;
  }

  const movieFolders = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const folder = path.join(rootDir, entry.name);
    const videoPath = pickBestVideo(folder);
    if (!videoPath) continue;
    movieFolders.push({ folder, videoPath, name: entry.name });
  }
  const detected = sharedFranchise(movieFolders.map((item) => item.name));
  const rootLabel = movieNameFromFolder(path.basename(rootDir))
    .replace(/\((?:19|20)\d{2}\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const franchise =
    detected && titleKey(rootLabel) === titleKey(detected) ? sanitizeName(rootLabel) : detected;
  for (const item of movieFolders) {
    const plan = franchise
      ? planFranchiseMovie(franchise, item.folder, item.videoPath, resourcesDir)
      : planMovieFromFolder(item.folder, item.videoPath, resourcesDir);
    jobs.push({ videoPath: item.videoPath, plan });
  }
  for (const videoPath of listIngestVideos(rootDir)) {
    if (path.dirname(videoPath) !== rootDir) continue;
    const plan = planDestination(videoPath, resourcesDir);
    plan.subtitleRoot = rootDir;
    jobs.push({ videoPath, plan });
  }
  return jobs;
}

/**
 * Organize loose media under resourcesDir.
 * @returns {{ moved: object[], skipped: object[], seriesCreated: string[] }}
 */
function organizeMedia(resourcesDir) {
  const moved = [];
  const skipped = [];
  const seriesCreated = new Set();

  ensureDir(path.join(resourcesDir, 'inbox'));
  ensureDir(path.join(resourcesDir, 'Movies'));
  ensureDir(path.join(resourcesDir, 'TV'));

  const inboxDir = path.join(resourcesDir, 'inbox');
    const videos = [
    ...listVideosRecursive(inboxDir),
    ...listLooseRootVideos(resourcesDir),
  ].filter(isIngestVideo);

  const seen = new Set();

  for (const videoPath of videos) {
    const resolved = path.resolve(videoPath);
    if (isInboxDropVideo(resourcesDir, resolved)) continue;
    if (seen.has(resolved)) continue;
    seen.add(resolved);

    const rel = path.relative(resourcesDir, resolved);
    const top = rel.split(path.sep)[0];
    if (top === 'Movies' || top === 'TV' || top === '.cache') continue;

    const plan = planDestination(resolved, resourcesDir);
    try {
      if (relocateVideo(resolved, plan, resourcesDir, moved, skipped) && plan.showTitle) {
        seriesCreated.add(plan.showTitle);
      }
    } catch (err) {
      skipped.push({ file: rel, reason: err.message || String(err) });
    }
  }

  // inbox/Show Name/… and unorganized folders next to Movies and TV.
  // A flat pile of videos uses the folder name as the show.
  for (const rootDir of [...listInboxDropDirs(resourcesDir), ...listUnorganizedRootDirs(resourcesDir)]) {
    const jobs = buildDropJobs(rootDir, resourcesDir);
    const showTitle = jobs.map((job) => job.plan.showTitle).find(Boolean);
    const marker = path.join(rootDir, '.skip-even');
    if (showTitle && fs.existsSync(marker)) {
      const destDir = path.join(resourcesDir, 'TV', showTitle);
      ensureDir(destDir);
      const dest = path.join(destDir, '.skip-even');
      if (!fs.existsSync(dest)) fs.copyFileSync(marker, dest);
    }

    if (jobs.length === 0) continue;

    for (const { videoPath, plan } of jobs) {
      const resolved = path.resolve(videoPath);
      if (seen.has(resolved)) continue;
      seen.add(resolved);

      try {
        if (relocateVideo(resolved, plan, resourcesDir, moved, skipped) && plan.showTitle) {
          seriesCreated.add(plan.showTitle);
        }
      } catch (err) {
        skipped.push({
          file: path.relative(resourcesDir, resolved),
          reason: err.message || String(err),
        });
      }
    }

    try {
      removeEmptyDirs(rootDir, resourcesDir);
      // If folder still has leftovers, leave it; otherwise removeEmptyDirs cleared it.
      if (fs.existsSync(rootDir) && fs.readdirSync(rootDir).length === 0) {
        fs.rmdirSync(rootDir);
      }
    } catch {
      /* ignore */
    }
  }

  // Distinct films parked in Specials move to TV/{Show}/Movies/.
  releaseDistinctMoviesFromSpecials(resourcesDir, moved, skipped);

  // Franchise merge: matching Movies/ → TV/{Show}/Specials/
  for (const showTitle of seriesCreated) {
    mergeMatchingMoviesIntoSeries(resourcesDir, showTitle, moved, skipped);
  }

  // Also: if TV/ already has a show and a matching movie still sits in Movies/, merge it
  const tvDir = path.join(resourcesDir, 'TV');
  if (fs.existsSync(tvDir)) {
    for (const entry of fs.readdirSync(tvDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (seriesCreated.has(entry.name)) continue; // already merged above
      mergeMatchingMoviesIntoSeries(resourcesDir, entry.name, moved, skipped);
    }
  }

  // Move a loose English .even.mp4 next to its shelved video. Never copy one
  // that is already sitting there.
  placeEvenVideos(resourcesDir, moved, skipped);

  return { moved, skipped, seriesCreated: [...seriesCreated] };
}

/**
 * "Name.even.mp4" or "Name.en.even.mp4" dropped anywhere under resources
 * moves beside the English MP4 (Name.en.mp4, or Name.mp4 when that is the
 * only copy). An even file already in that spot is left alone.
 */
function placeEvenVideos(resourcesDir, moved, skipped) {
  const byCanon = new Map();

  function indexShelved(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        indexShelved(full);
        continue;
      }
      if (path.extname(entry.name).toLowerCase() !== '.mp4') continue;
      if (entry.name.toLowerCase().includes('.partial.')) continue;
      const stem = path.basename(entry.name, '.mp4');
      if (/\.even$/i.test(stem)) continue;
      const lang = parseAudioLangSuffix(stem);
      const canon = stripAudioLangSuffix(stem).toLowerCase();
      if (!canon) continue;
      const row = byCanon.get(canon) || { en: null, plain: null };
      if (lang === 'en' && !row.en) row.en = full;
      else if (!lang && !row.plain) row.plain = full;
      byCanon.set(canon, row);
    }
  }

  indexShelved(path.join(resourcesDir, 'TV'));
  indexShelved(path.join(resourcesDir, 'Movies'));

  function visit(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
        continue;
      }
      if (!isEvenVolumeFile(full)) continue;
      if (path.extname(entry.name).toLowerCase() !== '.mp4') continue;

      const stem = path.basename(entry.name, '.mp4');
      const withoutEven = stem.replace(/\.even$/i, '');
      const lang = parseAudioLangSuffix(withoutEven);
      const rel = path.relative(resourcesDir, full);
      if (lang && lang !== 'en') {
        skipped.push({ file: rel, reason: 'even-not-english' });
        continue;
      }
      const canon = stripAudioLangSuffix(withoutEven).toLowerCase();
      const row = byCanon.get(canon);
      const target = row?.en || row?.plain;
      if (!target) {
        skipped.push({ file: rel, reason: 'even-no-match' });
        continue;
      }
      const targetStem = path.basename(target, '.mp4');
      const dest = path.join(path.dirname(target), `${targetStem}.even.mp4`);
      if (path.resolve(full) === path.resolve(dest)) continue;
      if (fs.existsSync(dest)) {
        skipped.push({
          file: rel,
          reason: 'even-already-shelved',
          dest: path.relative(resourcesDir, dest),
        });
        continue;
      }
      const result = moveFile(full, dest);
      if (!result.ok) {
        skipped.push({ file: rel, reason: result.reason });
        continue;
      }
      moved.push({
        type: 'even',
        from: rel,
        to: path.relative(resourcesDir, dest),
        subtitles: [],
        showTitle: null,
      });
    }
  }

  visit(resourcesDir);
}

module.exports = {
  organizeMedia,
  planDestination,
  planUnorganizedDirVideo,
  buildDropJobs,
  planMovieFromFolder,
  sharedFranchise,
  pickBestVideo,
  findMatchingSubtitles,
  titlesMatch,
  mergeMatchingMoviesIntoSeries,
  RESERVED_ROOT_DIRS,
};
