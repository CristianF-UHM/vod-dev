/**
 * Media organizer (ingest hook)
 *
 * Runs at boot before SRT→VTT / catalog / posters:
 *   1. Find loose videos in resources/inbox/ (recursive) and resources/ root
 *   2. Classify movie vs episode (SxxEyy)
 *   3. Move video + matching .srt/.vtt into Movies/… or TV/…/Season XX/
 *
 * Already-organized trees under Movies/ and TV/ are left alone.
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

// ---------------------------------------------------------------------------
// Discovery — inbox (recursive) + resources root (flat)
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
    if (entry.isDirectory()) continue; // only flat files at root; folders are intentional
    if (entry.isFile() && isVideoName(entry.name)) {
      out.push(path.join(resourcesDir, entry.name));
    }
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
    // Pair the other subtitle format with the same stem if present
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

function subtitleDestName(videoDest, subPath) {
  const videoStem = path.basename(videoDest, path.extname(videoDest));
  return path.join(path.dirname(videoDest), videoStem + path.extname(subPath).toLowerCase());
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Organize loose media under resourcesDir.
 * @returns {{ moved: object[], skipped: object[] }}
 */
function organizeMedia(resourcesDir) {
  const moved = [];
  const skipped = [];

  ensureDir(path.join(resourcesDir, 'inbox'));
  ensureDir(path.join(resourcesDir, 'Movies'));
  ensureDir(path.join(resourcesDir, 'TV'));

  const inboxDir = path.join(resourcesDir, 'inbox');
  const videos = [
    ...listVideosRecursive(inboxDir),
    ...listLooseRootVideos(resourcesDir),
  ];

  // Stable order; skip duplicates if somehow listed twice
  const seen = new Set();

  for (const videoPath of videos) {
    const resolved = path.resolve(videoPath);
    if (seen.has(resolved)) continue;
    seen.add(resolved);

    // Never touch already-organized library trees
    const rel = path.relative(resourcesDir, resolved);
    const top = rel.split(path.sep)[0];
    if (top === 'Movies' || top === 'TV' || top === '.cache') continue;

    const plan = planDestination(resolved, resourcesDir);
    const subs = findMatchingSubtitles(resolved, resourcesDir);

    if (fs.existsSync(plan.videoDest)) {
      skipped.push({ file: rel, reason: 'dest-exists', dest: plan.label });
      continue;
    }

    try {
      const videoMove = moveFile(resolved, plan.videoDest);
      if (!videoMove.ok) {
        skipped.push({ file: rel, reason: videoMove.reason, dest: plan.label });
        continue;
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
      });
    } catch (err) {
      skipped.push({ file: rel, reason: err.message || String(err) });
    }
  }

  return { moved, skipped };
}

module.exports = {
  organizeMedia,
  planDestination,
  findMatchingSubtitles,
  RESERVED_ROOT_DIRS,
};
