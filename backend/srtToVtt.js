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

const LANG_FROM_SUFFIX = {
  en: 'en',
  eng: 'en',
  english: 'en',
  ja: 'ja',
  jp: 'ja',
  jpn: 'ja',
  japanese: 'ja',
  es: 'es',
  spa: 'es',
  spanish: 'es',
  fr: 'fr',
  fre: 'fr',
  fra: 'fr',
  french: 'fr',
  de: 'de',
  ger: 'de',
  deu: 'de',
  german: 'de',
  ko: 'ko',
  kor: 'ko',
  korean: 'ko',
  zh: 'zh',
  chi: 'zh',
  zho: 'zh',
  chinese: 'zh',
  und: null,
};

const LANG_LABELS = {
  en: 'English',
  ja: 'Japanese',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  ko: 'Korean',
  zh: 'Chinese',
};

/**
 * Parse language from names like Show.S01E01.en.vtt or Show.eng.vtt.
 */
function parseSubtitleLang(vttPath, videoBase) {
  const base = path.basename(vttPath, path.extname(vttPath));
  const vb = String(videoBase || '').toLowerCase();
  let rest = base;
  if (vb && base.toLowerCase().startsWith(vb)) {
    rest = base.slice(vb.length).replace(/^[._\-\s]+/, '');
  }
  const track = rest.match(/^track(\d+)$/i);
  if (track) return { lang: null, label: `Track ${Number(track[1]) + 1}` };

  const token = rest.split(/[._\-\s]/)[0]?.toLowerCase();
  if (token && LANG_FROM_SUFFIX[token] !== undefined) {
    const lang = LANG_FROM_SUFFIX[token];
    return {
      lang,
      label: (lang && LANG_LABELS[lang]) || token.toUpperCase(),
    };
  }
  if (!rest) {
    return { lang: 'en', label: 'English' };
  }
  return { lang: null, label: 'Subtitles' };
}

/**
 * Pick the best .vtt for videoPath (English / Dialogue preferred via sort).
 */
function resolveSubtitleForVideo(dir, videoPath) {
  const all = resolveAllSubtitlesForVideo(dir, videoPath);
  return all[0]?.path || null;
}

function subtitleDefaultRank(track) {
  const title = String(track.title || track.label || '').toLowerCase();
  const isEn = track.lang === 'en' || /english|\beng\b/.test(title);
  if (isEn && /dialogue/.test(title)) return 0;
  if (isEn && !/signs|songs|forced/.test(title)) return 1;
  if (isEn) return 2;
  if (track.lang === 'es' || /spanish|espa/.test(title)) return 3;
  if (track.lang === 'ja' || /japanese|jpn/.test(title)) return 4;
  return 5;
}

/** Only EN / ES / JA for the player. Unlabeled sole track → English. */
const KEEP_SUB_LANGS = new Set(['en', 'es', 'ja']);

function normalizeKeepLang(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const code = raw.trim().toLowerCase().replace(/[^a-z]/g, '');
  if (!code || code === 'und') return null;
  if (code === 'eng' || code.startsWith('en')) return 'en';
  if (code === 'jpn' || code === 'jp' || code.startsWith('ja')) return 'ja';
  if (code === 'spa' || code === 'es' || code.startsWith('es')) return 'es';
  if (code.length >= 2) return code.slice(0, 2);
  return code;
}

/**
 * @param {{ lang?: string|null, title?: string|null, label?: string|null }[]} tracks
 */
function filterPreferredSubtitleTracks(tracks) {
  if (!Array.isArray(tracks) || tracks.length === 0) return [];

  const classified = tracks.map((t) => {
    const blob = `${t.title || ''} ${t.label || ''}`.toLowerCase();
    let lang = normalizeKeepLang(t.lang);
    if (!lang) {
      if (/english|\beng\b|ingles/.test(blob)) lang = 'en';
      else if (/spanish|espa[nñ]ol|\besp\b|castellano/.test(blob)) lang = 'es';
      else if (/japanese|\bjpn\b|\bjap\b/.test(blob)) lang = 'ja';
    }

    if (lang && KEEP_SUB_LANGS.has(lang)) {
      return { ...t, lang, _keep: 'yes' };
    }
    if (
      /french|fran[cç]ais|german|deutsch|korean|chinese|mandarin|russian|italian|portuguese|arabic|dutch|polish|swedish|turkish|thai|vietnamese|hindi/.test(
        blob
      )
    ) {
      return { ...t, _keep: 'no' };
    }
    if (lang && !KEEP_SUB_LANGS.has(lang)) {
      return { ...t, _keep: 'no' };
    }
    return { ...t, _keep: 'unknown' };
  });

  const yes = classified.filter((t) => t._keep === 'yes');
  const unknown = classified.filter((t) => t._keep === 'unknown');

  let kept;
  if (yes.length > 0) {
    kept = yes;
  } else if (unknown.length === 1) {
    // Sole unlabeled track → English
    kept = unknown.map((t) => ({
      ...t,
      lang: t.lang || 'en',
      label: t.label && t.label !== 'Subtitles' ? t.label : 'English',
    }));
  } else if (tracks.length === 1 && unknown.length === 1) {
    kept = unknown.map((t) => ({
      ...t,
      lang: 'en',
      label: t.label && t.label !== 'Subtitles' ? t.label : 'English',
    }));
  } else {
    kept = [];
  }

  return kept.map(({ _keep, ...rest }) => rest);
}

/**
 * Prefer `.subs.json` manifest (preserves MKV titles). Fall back to loose .vtt scan.
 * @returns {{ path: string, lang: string|null, label: string, title?: string|null }[]}
 */
function resolveAllSubtitlesForVideo(dir, videoPath) {
  if (!videoPath || !fs.existsSync(dir)) return [];

  // .en.even.mp4 shares the MKV's stem.subs.json. Strip .even before the language suffix.
  const rawBase = path.basename(videoPath, path.extname(videoPath)).replace(/\.even$/i, '');
  const videoBase = rawBase.replace(
    /\.(en|eng|ja|jpn|jp|es|spa|fr|de|ko|zh)$/i,
    ''
  );
  const manifestCandidates = [
    path.join(dir, `${videoBase}.subs.json`),
    path.join(dir, `${rawBase}.subs.json`),
  ];
  // MP4/MKV share stem — also try the other extension's manifest name (same stem)
  for (const candidate of manifestCandidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (!Array.isArray(data.tracks) || data.tracks.length === 0) continue;
      const fromManifest = [];
      for (const t of data.tracks) {
        const full = path.join(dir, t.file);
        if (!fs.existsSync(full)) continue;
        fromManifest.push({
          path: full,
          lang: t.lang || null,
          title: t.title || null,
          label: t.label || t.title || 'Subtitles',
          score: 1,
        });
      }
      if (fromManifest.length > 0) {
        const filtered = filterPreferredSubtitleTracks(fromManifest);
        filtered.sort((a, b) => subtitleDefaultRank(a) - subtitleDefaultRank(b));
        return filtered;
      }
    } catch {
      /* fall through to loose scan */
    }
  }

  const videoStem = normalizeStem(videoPath);
  const videoBaseLower = videoBase.toLowerCase();

  const matched = [];
  for (const name of fs.readdirSync(dir)) {
    if (path.extname(name).toLowerCase() !== '.vtt') continue;
    // Skip extract artifacts when a better path will be used; still include .subN
    const full = path.join(dir, name);
    const base = path.basename(name, path.extname(name));
    const baseLower = base.toLowerCase();

    const stemHit =
      baseLower === videoBaseLower || baseLower.startsWith(`${videoBaseLower}.`);
    const score = overlapScore(videoStem, normalizeStem(full));
    if (!stemHit && score < 0.5) continue;

    const { lang, label } = parseSubtitleLang(full, videoBase);
    matched.push({ path: full, lang, label, title: null, score: stemHit ? 1 : score });
  }

  matched.sort((a, b) => {
    const rank = subtitleDefaultRank(a) - subtitleDefaultRank(b);
    if (rank !== 0) return rank;
    return b.score - a.score;
  });

  const seen = new Set();
  const unique = matched.filter((m) => {
    if (seen.has(m.path)) return false;
    seen.add(m.path);
    return true;
  });
  return filterPreferredSubtitleTracks(unique);
}

// ---------------------------------------------------------------------------
// 5. Exports — what server.js imports at boot
// ---------------------------------------------------------------------------

module.exports = {
  srtToVtt,
  convertSrtFile,
  convertAllSrtInDir,
  resolveSubtitleForVideo,
  resolveAllSubtitlesForVideo,
  filterPreferredSubtitleTracks,
  parseSubtitleLang,
  normalizeStem,
  overlapScore,
};
