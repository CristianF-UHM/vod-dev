/**
 * SRT → WebVTT boot hook
 *
 * Why this file exists:
 *   HTML5 <track> understands WebVTT (.vtt), not SubRip (.srt).
 *   On backend startup we convert every .srt in /resources to a sibling .vtt,
 *   then match the best .vtt to the active video by title similarity.
 *
 * Sections:
 *   1. Filename normalization (strip release tags for matching)
 *   2. Text convert (SRT string → VTT string)
 *   3. Filesystem convert (write .vtt beside .srt)
 *   4. Resolve which .vtt belongs to a given video
 *   5. Exports
 */

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// 1. Filename normalization — used only for video↔subtitle matching
// ---------------------------------------------------------------------------
// Release names rarely match exactly:
//   Movie.Title.2022.1080p.BluRay.x264-[YTS].mp4
//   Movie.Title.2022.1080p.BluRay.x265-English.srt
// We strip noise so both normalize toward something like "movie title 2022".

const RELEASE_NOISE =
  /\b(1080p|720p|480p|2160p|4k|bluray|blu-ray|webrip|web-dl|hdrip|x264|x265|h264|h265|hevc|aac|ac3|dts|opus|atmos|truehd|english|eng|yts|rarbg|mx|bdrip|brrip)\b/gi;

function normalizeStem(filename) {
  return path
    .basename(filename, path.extname(filename))
    .toLowerCase()
    .replace(/\[[^\]]*]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(RELEASE_NOISE, ' ')
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenSet(stem) {
  return new Set(stem.split(' ').filter((t) => t.length > 1));
}

/** Fraction of shared tokens vs the smaller title (0…1). */
function overlapScore(a, b) {
  const A = tokenSet(a);
  const B = tokenSet(b);
  if (A.size === 0 || B.size === 0) return 0;
  let hit = 0;
  for (const t of A) {
    if (B.has(t)) hit += 1;
  }
  return hit / Math.min(A.size, B.size);
}

// ---------------------------------------------------------------------------
// 2. Text convert — pure string transform (no disk I/O)
// ---------------------------------------------------------------------------
// SRT cue times use a comma:  00:01:16,243
// VTT cue times use a period: 00:01:16.243
// VTT files must start with a WEBVTT header.

function srtToVtt(srtText) {
  const body = srtText
    .replace(/^\uFEFF/, '') // strip UTF-8 BOM if present
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
    .trim();

  return `WEBVTT\n\n${body}\n`;
}

// ---------------------------------------------------------------------------
// 3. Filesystem convert — write sibling .vtt next to each .srt
// ---------------------------------------------------------------------------

/**
 * Convert one .srt → .vtt beside it.
 * Skips rewrite when the .vtt already exists and is newer (idempotent).
 */
function convertSrtFile(srtPath) {
  const vttPath = srtPath.replace(/\.srt$/i, '.vtt');
  const srtStat = fs.statSync(srtPath);

  if (fs.existsSync(vttPath)) {
    const vttStat = fs.statSync(vttPath);
    if (vttStat.mtimeMs >= srtStat.mtimeMs) {
      return { vttPath, skipped: true };
    }
  }

  const srtText = fs.readFileSync(srtPath, 'utf8');
  fs.writeFileSync(vttPath, srtToVtt(srtText), 'utf8');
  return { vttPath, skipped: false };
}

/**
 * Collect every .srt under dir (recursive), skipping hidden / cache dirs.
 */
function listSrtFilesRecursive(dir, out = []) {
  if (!fs.existsSync(dir)) return out;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listSrtFilesRecursive(full, out);
    } else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.srt') {
      out.push(full);
    }
  }

  return out;
}

/**
 * Convert every .srt under dir (recursive).
 * @returns {{ converted: string[], skipped: string[] }}
 */
function convertAllSrtInDir(dir) {
  const converted = [];
  const skipped = [];

  for (const srtPath of listSrtFilesRecursive(dir)) {
    const result = convertSrtFile(srtPath);
    if (result.skipped) skipped.push(result.vttPath);
    else converted.push(result.vttPath);
  }

  return { converted, skipped };
}

// ---------------------------------------------------------------------------
// 4. Resolve subtitle for a video
// ---------------------------------------------------------------------------

/**
 * Pick the best .vtt for videoPath.
 * Always requires title-overlap >= 0.5 so a lone .vtt in a shared folder
 * is not attached to unrelated videos.
 */
function resolveSubtitleForVideo(dir, videoPath) {
  if (!videoPath || !fs.existsSync(dir)) return null;

  const vtts = fs
    .readdirSync(dir)
    .filter((name) => path.extname(name).toLowerCase() === '.vtt')
    .map((name) => path.join(dir, name));

  if (vtts.length === 0) return null;

  const videoStem = normalizeStem(videoPath);
  let best = null;
  let bestScore = 0;

  for (const vttPath of vtts) {
    const score = overlapScore(videoStem, normalizeStem(vttPath));
    if (score > bestScore) {
      bestScore = score;
      best = vttPath;
    }
  }

  return bestScore >= 0.5 ? best : null;
}

// ---------------------------------------------------------------------------
// 5. Exports — what server.js imports at boot
// ---------------------------------------------------------------------------

module.exports = {
  srtToVtt,
  convertAllSrtInDir,
  resolveSubtitleForVideo,
  normalizeStem,
  overlapScore,
};
