const fs = require('fs');
const path = require('path');

/**
 * Boot-time hook: convert every .srt in a folder to a sibling .vtt.
 * Browsers speak WebVTT natively via <track>; they do not speak SRT.
 */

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

/** SRT uses comma fractional seconds; WebVTT uses a period. */
function srtToVtt(srtText) {
  const body = srtText
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
    .trim();

  return `WEBVTT\n\n${body}\n`;
}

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
 * Convert all .srt files under dir. Idempotent: skips when .vtt is newer.
 * @returns {{ converted: string[], skipped: string[] }}
 */
function convertAllSrtInDir(dir) {
  const converted = [];
  const skipped = [];

  if (!fs.existsSync(dir)) {
    return { converted, skipped };
  }

  const srts = fs
    .readdirSync(dir)
    .filter((name) => path.extname(name).toLowerCase() === '.srt')
    .map((name) => path.join(dir, name));

  for (const srtPath of srts) {
    const result = convertSrtFile(srtPath);
    if (result.skipped) skipped.push(result.vttPath);
    else converted.push(result.vttPath);
  }

  return { converted, skipped };
}

/**
 * Pick the best .vtt for a video by normalized title overlap.
 * Falls back to the only .vtt when there is exactly one.
 */
function resolveSubtitleForVideo(dir, videoPath) {
  if (!videoPath || !fs.existsSync(dir)) return null;

  const vtts = fs
    .readdirSync(dir)
    .filter((name) => path.extname(name).toLowerCase() === '.vtt')
    .map((name) => path.join(dir, name));

  if (vtts.length === 0) return null;
  if (vtts.length === 1) return vtts[0];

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

  // Require a meaningful title overlap when multiple subtitle files exist.
  return bestScore >= 0.5 ? best : null;
}

module.exports = {
  srtToVtt,
  convertAllSrtInDir,
  resolveSubtitleForVideo,
  normalizeStem,
};
