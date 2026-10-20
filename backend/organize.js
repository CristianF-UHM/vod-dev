/**
 * Media organizer (ingest hook)
 *
 * Runs at boot before SRT→VTT / catalog / posters:
 *   1. Find loose videos in resources/inbox/ (recursive) and resources/ root
 *   2. Find unorganized root folders (not Movies/TV/inbox/.cache)
 *      - Nested videos (depth 2+ under resources) → TV/{Series}/…
 *      - Flat video-only folder → Movies/{Title}/…
 *   3. Move video + matching .srt/.vtt into Movies/… or TV/…/Season XX/
 *   4. When a new series is ingested, pull title-matched Movies/ entries
 *      into TV/{Series}/Specials/ (franchise merge, e.g. JJK movie → show)
 *
 * Already-organized trees under Movies/ and TV/ are left alone (except merge pulls).
 */

const fs = require('fs');
const path = require('path');
const {
  VIDEO_EXTS,
  parseTitleYear,
  parseEpisodeCodes,
  parseEpisodeTitle,
  toDisplayTitle,
  stripReleaseNoise,
} = require('./library');
const { normalizeStem, overlapScore } = require('./srtToVtt');

const RESERVED_ROOT_DIRS = new Set(['Movies', 'TV', 'inbox', '.cache']);
const SUB_EXTS = ['.srt', '.vtt'];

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
 * Prefer same-basename sibling, else best normalizeStem overlap >= 0.5.
 * Returns both .srt and .vtt paths that should travel with the video.
 */
function findMatchingSubtitles(videoPath, resourcesDir) {
  const videoStem = path.basename(videoPath, path.extname(videoPath));
  const videoDir = path.dirname(videoPath);
  const matched = [];

  for (const ext of SUB_EXTS) {
    const sibling = path.join(videoDir, videoStem + ext);
    if (fs.existsSync(sibling)) matched.push(sibling);
  }

  const candidates = listSubtitleCandidates(subtitleSearchDirs(resourcesDir, videoPath));
  const videoNorm = normalizeStem(videoPath);
  let bestSrt = null;
  let bestScore = 0;

  for (const cand of candidates) {
    if (matched.includes(cand)) continue;
    const score = overlapScore(videoNorm, normalizeStem(cand));
    if (score > bestScore) {
      bestScore = score;
      bestSrt = cand;
    }
  }

  if (bestSrt && bestScore >= 0.5) {
    matched.push(bestSrt);
    const stem = path.basename(bestSrt, path.extname(bestSrt));
    const otherExt = path.extname(bestSrt).toLowerCase() === '.srt' ? '.vtt' : '.srt';
    const other = path.join(path.dirname(bestSrt), stem + otherExt);
    if (fs.existsSync(other) && !matched.includes(other)) matched.push(other);
  }

  return [...new Set(matched)];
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

/**
 * Plan destination for a video inside an unorganized root folder.
 * Depth under resources/: 1 = movie file at root (handled elsewhere);
 * depth 2+ → TV with series title = first path segment.
 *
 * Flat movie folders (only direct videos, no season/episode signals) stay movies.
 */
function planUnorganizedDirVideo(videoPath, rootDir, resourcesDir) {
  const seriesRaw = path.basename(rootDir);
  const showTitle = sanitizeName(seriesRaw.replace(/[._]/g, ' ')) || seriesRaw;
  const relToRoot = path.relative(rootDir, videoPath);
  const parts = relToRoot.split(path.sep);
  const depthFromResources = 1 + parts.length; // rootDir itself is depth 1 under resources
  const ext = path.extname(videoPath);
  const stem = path.basename(videoPath, ext);
  const codes = parseEpisodeCodes(stem);

  const seasonFromFolder = (() => {
    if (parts.length < 2) return null;
    const folder = parts[0];
    const m = folder.match(/season\s*(\d{1,2})/i) || folder.match(/^s(\d{1,2})$/i);
    if (m) return Number(m[1]);
    if (/specials?/i.test(folder)) return 0;
    return null;
  })();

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

function subtitleDestName(videoDest, subPath) {
  const videoStem = path.basename(videoDest, path.extname(videoDest));
  return path.join(path.dirname(videoDest), videoStem + path.extname(subPath).toLowerCase());
}

// ---------------------------------------------------------------------------
// Franchise merge — Movies/ → TV/{Show}/Specials/
// ---------------------------------------------------------------------------

function titleKey(raw) {
  return normalizeStem(String(raw || ''))
    .replace(/\b(19|20)\d{2}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when movie title and series title refer to the same franchise. */
function titlesMatch(movieTitle, seriesTitle) {
  const a = titleKey(movieTitle);
  const b = titleKey(seriesTitle);
  if (!a || !b) return false;
  if (a === b) return true;
  // Containment only when the shorter key is meaningful (e.g. "jjk" ⊂ "jjk 0")
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  if (shorter.length >= 3 && longer.includes(shorter)) return true;
  return overlapScore(a, b) >= 0.75;
}

/**
 * Move Movies/{Title}/ folders that match showTitle into TV/{Show}/Specials/.
 */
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

  const subs = findMatchingSubtitles(videoPath, resourcesDir);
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
  ];

  const seen = new Set();

  for (const videoPath of videos) {
    const resolved = path.resolve(videoPath);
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

  // Unorganized root folders (e.g. resources/Jjk/Season 1/…)
  for (const rootDir of listUnorganizedRootDirs(resourcesDir)) {
    const dirVideos = listVideosRecursive(rootDir);
    if (dirVideos.length === 0) continue;

    for (const videoPath of dirVideos) {
      const resolved = path.resolve(videoPath);
      if (seen.has(resolved)) continue;
      seen.add(resolved);

      const plan = planUnorganizedDirVideo(resolved, rootDir, resourcesDir);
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

  return { moved, skipped, seriesCreated: [...seriesCreated] };
}

module.exports = {
  organizeMedia,
  planDestination,
  planUnorganizedDirVideo,
  findMatchingSubtitles,
  titlesMatch,
  mergeMatchingMoviesIntoSeries,
  RESERVED_ROOT_DIRS,
};
