/**
 * Poster boot hook
 *
 * Prefer a frame early in the video via system ffmpeg/ffprobe.
 * Fall back to an SVG title card when ffmpeg is missing or extract fails.
 *
 * Later (TMDB): external poster → frame → title card.
 */

const { execFile, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// TEMP fun — random frame between 4–10% on every boot.
// Revert: set RANDOM_FRAME_ON_BOOT to false (fixed 10% + cache skip restored).
// ---------------------------------------------------------------------------
const RANDOM_FRAME_ON_BOOT = true;
const FRAME_FRACTION_MIN = 0.04;
const FRAME_FRACTION_MAX = 0.1;
const FRAME_FRACTION = 0.1; // used when RANDOM_FRAME_ON_BOOT is false

function randomFrameOnBoot() {
  if (process.env.LUMEN_ROLE === 'stream') return false;
  return RANDOM_FRAME_ON_BOOT;
}

function pickFrameFraction() {
  if (!randomFrameOnBoot()) return FRAME_FRACTION;
  return FRAME_FRACTION_MIN + Math.random() * (FRAME_FRACTION_MAX - FRAME_FRACTION_MIN);
}
// ---------------------------------------------------------------------------

/** Winget/installer updates Machine+User PATH; existing shells often keep the old one. */
function refreshPathFromSystem() {
  if (process.platform !== 'win32') return;
  try {
    const merged = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')",
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 }
    ).trim();
    if (merged) process.env.Path = merged;
  } catch {
    /* keep existing PATH */
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function wrapTitleLines(title, maxLen = 18) {
  const words = String(title).split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';

  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length > maxLen && current) {
      lines.push(current);
      current = word;
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, 4);
}

function writeTitleCard(svgPath, title) {
  const lines = wrapTitleLines(title || 'Untitled');
  const startY = 320 - ((lines.length - 1) * 28);
  const textNodes = lines
    .map(
      (line, i) =>
        `<text x="200" y="${startY + i * 56}" text-anchor="middle" fill="#fafafa" font-family="Georgia, 'Times New Roman', serif" font-size="36" font-weight="600">${escapeXml(line)}</text>`
    )
    .join('\n  ');

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600" viewBox="0 0 400 600">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#18181b"/>
      <stop offset="100%" stop-color="#3f3f46"/>
    </linearGradient>
  </defs>
  <rect width="400" height="600" fill="url(#bg)"/>
  <rect x="24" y="24" width="352" height="552" rx="8" fill="none" stroke="#e11d48" stroke-opacity="0.35" stroke-width="2"/>
  ${textNodes}
</svg>
`;
  fs.writeFileSync(svgPath, svg, 'utf8');
}

async function probeDurationSeconds(videoPath) {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', videoPath],
    { windowsHide: true, timeout: 30000 }
  );
  const duration = Number.parseFloat(String(stdout).trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('invalid duration');
  }
  return duration;
}

async function extractFrame(videoPath, jpgPath, seekSeconds) {
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-ss',
      String(Math.max(0, seekSeconds)),
      '-i',
      videoPath,
      '-frames:v',
      '1',
      '-q:v',
      '3',
      jpgPath,
    ],
    { windowsHide: true, timeout: 60000 }
  );
}

function cacheFresh(cachePath, videoPath) {
  if (!fs.existsSync(cachePath) || !fs.existsSync(videoPath)) return false;
  return fs.statSync(cachePath).mtimeMs >= fs.statSync(videoPath).mtimeMs;
}

/**
 * Ensure a poster file exists for one catalog item.
 * Mutates item.posterPath and item.posterSource.
 *
 * Order: fresh JPEG → try ffmpeg frame → SVG title card (cached or new).
 * Title SVGs never block a later ffmpeg attempt once a JPEG is missing.
 */
async function ensurePoster(item, cacheDir) {
  ensureDir(cacheDir);

  const jpgPath = path.join(cacheDir, `${item.id}.jpg`);
  const svgPath = path.join(cacheDir, `${item.id}.svg`);
  const videoPath = item.type === 'series' ? item.posterVideoPath : item.videoPath;
  const title = item.title || 'Untitled';

  // Stream role reuses a JPEG that is already on disk. This PC still picks a new frame.
  if (process.env.LUMEN_ROLE === 'stream' && fs.existsSync(jpgPath)) {
    item.posterPath = jpgPath;
    item.posterSource = 'frame';
    return { id: item.id, source: 'frame', skipped: true };
  }

  // Skip regenerate only in the stable (non-TEMP) mode.
  if (!randomFrameOnBoot() && videoPath && cacheFresh(jpgPath, videoPath)) {
    item.posterPath = jpgPath;
    item.posterSource = 'frame';
    return { id: item.id, source: 'frame', skipped: true };
  }

  let frameError = null;
  if (videoPath && fs.existsSync(videoPath)) {
    try {
      const duration = await probeDurationSeconds(videoPath);
      const fraction = pickFrameFraction();
      const seek = duration * fraction;
      await extractFrame(videoPath, jpgPath, seek);
      if (fs.existsSync(jpgPath)) {
        if (fs.existsSync(svgPath)) fs.unlinkSync(svgPath);
        item.posterPath = jpgPath;
        item.posterSource = 'frame';
        return {
          id: item.id,
          source: 'frame',
          skipped: false,
          fraction: Math.round(fraction * 1000) / 1000,
        };
      }
    } catch (err) {
      frameError = err;
    }
  }

  // Title-card fallback — reuse existing SVG if present; never blocks a JPEG attempt above.
  if (fs.existsSync(svgPath)) {
    item.posterPath = svgPath;
    item.posterSource = 'title';
    return { id: item.id, source: 'title', skipped: true, frameError };
  }

  writeTitleCard(svgPath, title);
  item.posterPath = svgPath;
  item.posterSource = 'title';
  return { id: item.id, source: 'title', skipped: false, frameError };
}

/**
 * Generate posters for movies, series, and episodes.
 * @returns {{ generated: object[], skipped: object[] }}
 */
/** Point catalog items at poster files already written for their ids. */
function attachCachedPosters(catalog, cacheDir) {
  if (!catalog || !cacheDir) return;
  const items = [];
  for (const movie of catalog.movies || []) items.push(movie);
  for (const show of catalog.series || []) {
    items.push(show);
    for (const season of show.seasons || []) {
      for (const ep of season.episodes || []) items.push(ep);
    }
  }
  for (const item of items) {
    if (!item?.id) continue;
    const jpgPath = path.join(cacheDir, `${item.id}.jpg`);
    const svgPath = path.join(cacheDir, `${item.id}.svg`);
    if (fs.existsSync(jpgPath)) {
      item.posterPath = jpgPath;
      item.posterSource = 'frame';
    } else if (fs.existsSync(svgPath)) {
      item.posterPath = svgPath;
      item.posterSource = 'title';
    }
  }
}

async function generateAllPosters(catalog, cacheDir) {
  refreshPathFromSystem();

  const generated = [];
  const skipped = [];
  const targets = [];
  let loggedFrameError = false;

  for (const movie of catalog.movies) targets.push(movie);
  for (const show of catalog.series) {
    targets.push(show);
    for (const season of show.seasons) {
      for (const ep of season.episodes) targets.push(ep);
    }
  }

  for (const item of targets) {
    const result = await ensurePoster(item, cacheDir);
    if (result.frameError && !loggedFrameError) {
      const msg = result.frameError.message || String(result.frameError);
      console.warn(`Poster frame extract failed (using title cards): ${msg}`);
      loggedFrameError = true;
    }
    if (result.skipped) skipped.push(result);
    else generated.push(result);
  }

  return { generated, skipped };
}

module.exports = {
  generateAllPosters,
  attachCachedPosters,
  ensurePoster,
  writeTitleCard,
  refreshPathFromSystem,
  FRAME_FRACTION,
};
