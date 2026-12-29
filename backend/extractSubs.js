/**
 * Embedded subtitle extraction (ladder step 2)
 *
 * Prefer external .srt/.vtt (step 1). When those are missing, pull text
 * softsubs out of the sibling .mkv into unique sidecar .vtt files + a
 * `.subs.json` manifest that preserves MKV track titles
 * (e.g. "Dialogue@CR", "Signs & Songs@EMBER").
 *
 * Image-based tracks (PGS / VobSub) are skipped — no burn-in in v1.
 */

const { execFile, execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const { refreshPathFromSystem } = require('./posters');
const {
  overlapScore,
  normalizeStem,
  convertSrtFile,
  filterPreferredSubtitleTracks,
} = require('./srtToVtt');
const { sanitizeVttFile, looksDirtyAssVtt } = require('./vttLayout');

const execFileAsync = promisify(execFile);

/** Codecs we can turn into WebVTT. */
const TEXT_SUB_CODECS = new Set([
  'subrip',
  'srt',
  'ass',
  'ssa',
  'webvtt',
  'mov_text',
  'text',
  'ttml',
]);

const IMAGE_SUB_CODECS = new Set([
  'hdmv_pgs_subtitle',
  'pgssub',
  'dvd_subtitle',
  'dvdsub',
  'dvb_subtitle',
  'xsub',
]);

const LANG_LABELS = {
  eng: 'English',
  en: 'English',
  jpn: 'Japanese',
  ja: 'Japanese',
  jp: 'Japanese',
  spa: 'Spanish',
  es: 'Spanish',
  fre: 'French',
  fra: 'French',
  fr: 'French',
  ger: 'German',
  deu: 'German',
  de: 'German',
  ita: 'Italian',
  it: 'Italian',
  por: 'Portuguese',
  pt: 'Portuguese',
  chi: 'Chinese',
  zho: 'Chinese',
  zh: 'Chinese',
  kor: 'Korean',
  ko: 'Korean',
  und: 'Unknown',
};

function normalizeLang(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const code = raw.trim().toLowerCase().replace(/[^a-z]/g, '');
  if (!code || code === 'und') return null;
  if (code === 'eng') return 'en';
  if (code === 'jpn' || code === 'jp') return 'ja';
  if (code === 'spa' || code === 'esp' || code === 'es') return 'es';
  if (code === 'pol' || code === 'pl') return 'pl';
  if (code.startsWith('en')) return 'en';
  if (code.startsWith('ja')) return 'ja';
  if (code.length >= 2) return code.slice(0, 2);
  return code;
}

function langLabel(lang, fallbackIndex) {
  if (lang && LANG_LABELS[lang]) return LANG_LABELS[lang];
  if (lang) return lang.toUpperCase();
  return `Track ${fallbackIndex + 1}`;
}

/**
 * Default order: English Dialogue first, then other English, then signs-only, then rest.
 */
function subtitleSortKey(track) {
  const title = String(track.title || track.label || '').toLowerCase();
  const isEn = track.lang === 'en' || /english|\beng\b/.test(title);
  if (isEn && /dialogue/.test(title)) return 0;
  if (isEn && !/signs|songs|forced/.test(title)) return 1;
  if (isEn) return 2;
  if (/signs|songs|forced/.test(title)) return 4;
  return 3;
}

function isTextSubStream(stream) {
  const codec = String(stream.codec_name || '').toLowerCase();
  if (TEXT_SUB_CODECS.has(codec)) return true;
  if (IMAGE_SUB_CODECS.has(codec)) return false;
  return stream.codec_type === 'subtitle' && !IMAGE_SUB_CODECS.has(codec);
}

async function probeStreams(mediaPath) {
  const { stdout } = await execFileAsync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_streams',
      '-show_entries',
      'stream=index,codec_type,codec_name:stream_tags=language,title',
      '-of',
      'json',
      mediaPath,
    ],
    { windowsHide: true, timeout: 60000, maxBuffer: 2 * 1024 * 1024 }
  );
  const data = JSON.parse(String(stdout || '{}'));
  return Array.isArray(data.streams) ? data.streams : [];
}

function probeStreamsSync(mediaPath) {
  try {
    const stdout = execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_streams',
        '-show_entries',
        'stream=index,codec_type,codec_name:stream_tags=language,title',
        '-of',
        'json',
        mediaPath,
      ],
      { windowsHide: true, timeout: 60000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' }
    );
    const data = JSON.parse(String(stdout || '{}'));
    return Array.isArray(data.streams) ? data.streams : [];
  } catch {
    return [];
  }
}

/** Lang suffixes used for per-language remux outputs: show.en.mp4 / show.ja.mp4 */
const AUDIO_LANG_SUFFIX_RE = /\.(en|eng|ja|jpn|jp|es|spa|fr|fre|fra|de|ger|deu|ko|kor|zh|chi|zho)$/i;

function stripAudioLangSuffix(stem) {
  return String(stem || '').replace(AUDIO_LANG_SUFFIX_RE, '');
}

function parseAudioLangSuffix(stem) {
  const m = String(stem || '').match(AUDIO_LANG_SUFFIX_RE);
  if (!m) return null;
  return normalizeLang(m[1]);
}

function siblingMkv(videoPath) {
  const parsed = path.parse(videoPath);
  if (parsed.ext.toLowerCase() === '.mkv') return videoPath;
  const base = stripAudioLangSuffix(parsed.name.replace(/\.even$/i, ''));
  const mkv = path.join(parsed.dir, `${base}.mkv`);
  return fs.existsSync(mkv) ? mkv : null;
}

/** Canonical stem (no .en/.ja) — shared by MKV, lang MP4s, and .subs.json */
function videoStem(videoPath) {
  const name = path.basename(videoPath, path.extname(videoPath)).replace(/\.even$/i, '');
  return stripAudioLangSuffix(name);
}

function manifestPathFor(videoPath) {
  return path.join(path.dirname(videoPath), `${videoStem(videoPath)}.subs.json`);
}

function readSubsManifest(videoPath) {
  const mp = manifestPathFor(videoPath);
  // Also check sibling stem from mkv/mp4 pair
  const candidates = [mp];
  const mkv = siblingMkv(videoPath);
  if (mkv) candidates.push(manifestPathFor(mkv));
  const parsed = path.parse(videoPath);
  if (parsed.ext.toLowerCase() === '.mkv') {
    candidates.push(path.join(parsed.dir, `${parsed.name}.subs.json`));
  }

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (data && Array.isArray(data.tracks)) {
        return { path: candidate, data };
      }
    } catch {
      /* ignore corrupt */
    }
  }
  return null;
}

function writeSubsManifest(mkvPath, tracks) {
  const mp = manifestPathFor(mkvPath);
  const payload = {
    source: path.basename(mkvPath),
    tracks: tracks.map((t, index) => ({
      index,
      lang: t.lang,
      title: t.title,
      label: t.label,
      file: path.basename(t.path),
    })),
  };
  fs.writeFileSync(mp, JSON.stringify(payload, null, 2), 'utf8');
  return mp;
}

/**
 * True when the directory already has at least one .vtt that matches this video.
 */
function hasMatchingSidecarVtt(videoPath) {
  if (readSubsManifest(videoPath)) return true;
  const dir = path.dirname(videoPath);
  if (!fs.existsSync(dir)) return false;
  const videoNorm = normalizeStem(videoPath);
  const videoBase = videoStem(videoPath).toLowerCase();

  for (const name of fs.readdirSync(dir)) {
    if (path.extname(name).toLowerCase() !== '.vtt') continue;
    const full = path.join(dir, name);
    const base = path.basename(name, '.vtt').toLowerCase();
    if (base === videoBase || base.startsWith(`${videoBase}.`)) return true;
    if (overlapScore(videoNorm, normalizeStem(full)) >= 0.5) return true;
  }
  return false;
}

/** Always unique per track — never collide two eng tracks onto stem.en.vtt. */
function plannedVttPath(mkvPath, trackIndex) {
  const dir = path.dirname(mkvPath);
  const stem = path.basename(mkvPath, path.extname(mkvPath));
  return path.join(dir, `${stem}.sub${trackIndex}.vtt`);
}

function trackLabel(stream, index) {
  const title = stream.tags?.title ? String(stream.tags.title).trim() : '';
  const lang = normalizeLang(stream.tags?.language);
  if (title && lang && LANG_LABELS[lang]) return `${title} (${LANG_LABELS[lang]})`;
  if (title) return title;
  return langLabel(lang, index);
}

function extractOneStream(mkvPath, streamIndex, outPath) {
  return new Promise((resolve, reject) => {
    const parsed = path.parse(outPath);
    const partial = path.join(parsed.dir, `${parsed.name}.partial.vtt`);
    try {
      if (fs.existsSync(partial)) fs.unlinkSync(partial);
    } catch {
      /* ignore */
    }

    const args = [
      '-y',
      '-i',
      mkvPath,
      '-map',
      `0:${streamIndex}`,
      '-c:s',
      'webvtt',
      '-f',
      'webvtt',
      partial,
    ];

    const child = spawn('ffmpeg', args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 4000) stderr = stderr.slice(-2000);
    });

    child.on('error', (err) => {
      try {
        if (fs.existsSync(partial)) fs.unlinkSync(partial);
      } catch {
        /* ignore */
      }
      reject(err);
    });

    child.on('close', (code) => {
      if (code !== 0) {
        try {
          if (fs.existsSync(partial)) fs.unlinkSync(partial);
        } catch {
          /* ignore */
        }
        reject(new Error(`ffmpeg sub extract exited ${code}: ${stderr.trim().slice(-300)}`));
        return;
      }
      try {
        if (!fs.existsSync(partial) || fs.statSync(partial).size < 8) {
          try {
            fs.unlinkSync(partial);
          } catch {
            /* ignore */
          }
          reject(new Error('empty subtitle output'));
          return;
        }
        fs.renameSync(partial, outPath);
        try {
          sanitizeVttFile(outPath);
        } catch (err) {
          console.warn(`VTT sanitize failed: ${outPath} — ${err.message || err}`);
        }
        resolve(outPath);
      } catch (err) {
        reject(err);
      }
    });
  });
}

/** Re-sanitize an existing sidecar if ASS junk is still on disk. */
function sanitizeExistingVtt(outPath) {
  if (!outPath || !fs.existsSync(outPath)) return false;
  try {
    const raw = fs.readFileSync(outPath, 'utf8');
    // Skip already-clean dialogue VTTs; always scrub dirty ASS dumps.
    if (!looksDirtyAssVtt(raw)) return false;
    return Boolean(sanitizeVttFile(outPath).changed);
  } catch (err) {
    console.warn(`VTT sanitize failed: ${outPath} — ${err.message || err}`);
    return false;
  }
}

async function countTextSubStreams(mkvPath) {
  const streams = await probeStreams(mkvPath);
  return streams.filter((s) => s.codec_type === 'subtitle' && isTextSubStream(s)).length;
}

/**
 * Extract each text subtitle stream to stem.subN.vtt and write stem.subs.json.
 */
async function extractTextSubsFromMkv(mkvPath, opts = {}) {
  const force = Boolean(opts.force);
  if (!mkvPath || !fs.existsSync(mkvPath)) {
    return { extracted: [], skipped: [{ reason: 'missing' }], imageOnly: false };
  }

  let streams;
  try {
    streams = await probeStreams(mkvPath);
  } catch (err) {
    return {
      extracted: [],
      skipped: [{ reason: 'probe-failed', error: err.message || String(err) }],
      imageOnly: false,
    };
  }

  const subStreams = streams.filter((s) => s.codec_type === 'subtitle');
  const textStreamsAll = subStreams.filter(isTextSubStream);
  const imageCount = subStreams.length - textStreamsAll.length;

  if (textStreamsAll.length === 0) {
    return {
      extracted: [],
      skipped: subStreams.map((s) => ({
        reason: IMAGE_SUB_CODECS.has(String(s.codec_name || '').toLowerCase())
          ? 'image-sub'
          : 'unsupported-sub',
        codec: s.codec_name,
        index: s.index,
      })),
      imageOnly: imageCount > 0,
    };
  }

  // Keep EN/ES/JA only (sole unlabeled track → EN) — skip extracting the rest
  const tagged = textStreamsAll.map((stream, i) => ({
    lang: normalizeLang(stream.tags?.language),
    title: stream.tags?.title ? String(stream.tags.title).trim() : null,
    label: trackLabel(stream, i),
    stream,
    ord: i,
  }));
  const keptTagged = filterPreferredSubtitleTracks(tagged);
  const streamsToExtract = keptTagged.map((t) => t.stream).filter(Boolean);

  const extracted = [];
  const skipped = [];
  const manifestTracks = [];

  for (const stream of textStreamsAll) {
    if (!streamsToExtract.includes(stream)) {
      skipped.push({
        reason: 'lang-filtered',
        index: stream.index,
        codec: stream.codec_name,
        lang: normalizeLang(stream.tags?.language),
        title: stream.tags?.title ? String(stream.tags.title).trim() : null,
      });
    }
  }

  if (streamsToExtract.length === 0) {
    return {
      extracted: [],
      skipped,
      imageOnly: imageCount > 0,
    };
  }

  for (let i = 0; i < streamsToExtract.length; i += 1) {
    const stream = streamsToExtract[i];
    const kept = keptTagged[i] || {};
    const lang = kept.lang || normalizeLang(stream.tags?.language);
    const title =
      kept.title ||
      (stream.tags?.title ? String(stream.tags.title).trim() : null);
    const label = kept.label || trackLabel(stream, i);
    const outPath = plannedVttPath(mkvPath, i);

    if (!force && fs.existsSync(outPath)) {
      if (sanitizeExistingVtt(outPath)) {
        console.log(`Subs sanitized: ${path.basename(outPath)}`);
      }
      skipped.push({ reason: 'exists', path: outPath, lang, title });
      manifestTracks.push({ path: outPath, lang, title, label });
      continue;
    }

    try {
      await extractOneStream(mkvPath, stream.index, outPath);
      extracted.push({ path: outPath, lang, title, label, codec: stream.codec_name });
      manifestTracks.push({ path: outPath, lang, title, label });
    } catch (err) {
      skipped.push({
        reason: 'extract-failed',
        index: stream.index,
        codec: stream.codec_name,
        title,
        error: err.message || String(err),
      });
    }
  }

  if (manifestTracks.length > 0) {
    // Prefer Dialogue@CR-style tracks first in the manifest order used as default.
    manifestTracks.sort((a, b) => subtitleSortKey(a) - subtitleSortKey(b));
    writeSubsManifest(mkvPath, manifestTracks);
  }

  return { extracted, skipped, imageOnly: false, tracks: manifestTracks };
}

/**
 * Re-extract when the old single `*.en.vtt` collision happened, or track count drifted.
 */
async function needsSubtitleRefresh(mkvPath) {
  const textCount = await countTextSubStreams(mkvPath);
  if (textCount === 0) return false;
  const manifest = readSubsManifest(mkvPath);
  if (!manifest) return true;
  if (manifest.data.tracks.length < textCount) return true;
  // Ensure every declared file still exists
  for (const t of manifest.data.tracks) {
    const full = path.join(path.dirname(mkvPath), t.file);
    if (!fs.existsSync(full)) return true;
  }
  return false;
}

async function ensureSubtitlesForVideo(videoPath) {
  const dir = path.dirname(videoPath);
  const stem = videoStem(videoPath);
  const srtSibling = path.join(dir, `${stem}.srt`);

  if (fs.existsSync(srtSibling)) {
    try {
      convertSrtFile(srtSibling);
    } catch {
      /* ignore */
    }
  }

  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.toLowerCase().startsWith(stem.toLowerCase())) continue;
      if (!name.toLowerCase().endsWith('.srt')) continue;
      try {
        convertSrtFile(path.join(dir, name));
      } catch {
        /* ignore */
      }
    }
    // External / previously extracted VTTs — scrub ASS junk left on disk.
    for (const name of fs.readdirSync(dir)) {
      if (!name.toLowerCase().startsWith(stem.toLowerCase())) continue;
      if (!name.toLowerCase().endsWith('.vtt')) continue;
      if (sanitizeExistingVtt(path.join(dir, name))) {
        console.log(`Subs sanitized: ${name}`);
      }
    }
  }

  const hadExternal = hasMatchingSidecarVtt(videoPath);
  const mkvPath = siblingMkv(videoPath);

  if (!mkvPath) {
    return {
      source: hadExternal ? 'external' : 'none',
      extracted: [],
      imageOnly: false,
    };
  }

  const force = await needsSubtitleRefresh(mkvPath);
  const result = await extractTextSubsFromMkv(mkvPath, { force });
  const hasNow = hasMatchingSidecarVtt(videoPath);

  let source = 'none';
  if (hadExternal && result.extracted.length === 0 && !force) source = 'external';
  else if (result.extracted.length > 0 && hadExternal) source = 'external+extracted';
  else if (result.extracted.length > 0 || (force && result.tracks?.length)) source = 'extracted';
  else if (hasNow) source = 'external';
  else if (result.imageOnly) source = 'image-only';

  return {
    source,
    extracted: result.extracted,
    skipped: result.skipped,
    imageOnly: result.imageOnly,
  };
}

async function ensureSubtitlesInDir(dir, opts = {}) {
  refreshPathFromSystem();
  const concurrency = Math.max(1, opts.concurrency || 2);
  const videos = listVideosNeedingSubPass(dir);
  const summary = {
    checked: videos.length,
    extractedFiles: 0,
    externalOk: 0,
    none: 0,
    imageOnly: 0,
  };

  let i = 0;
  let doneCount = 0;
  const onProgress = opts.onProgress;
  if (typeof onProgress === 'function') {
    try {
      onProgress({ done: 0, total: videos.length, videoPath: null });
    } catch {
      /* progress must not fail the subtitle pass */
    }
  }
  async function worker() {
    while (i < videos.length) {
      const idx = i;
      i += 1;
      const videoPath = videos[idx];
      try {
        const result = await ensureSubtitlesForVideo(videoPath);
        summary.extractedFiles += result.extracted.length;
        if (result.source === 'external' || result.source === 'external+extracted') {
          summary.externalOk += 1;
        } else if (result.source === 'extracted') {
          summary.externalOk += 1;
        } else if (result.imageOnly || result.source === 'image-only') {
          summary.imageOnly += 1;
        } else if (result.source === 'none') {
          summary.none += 1;
        }
        if (result.extracted.length > 0) {
          console.log(
            `Subs extracted: ${path.relative(dir, videoPath)} → ${result.extracted
              .map((e) => `${path.basename(e.path)}${e.title ? ` [${e.title}]` : ''}`)
              .join(', ')}`
          );
        } else if (result.imageOnly) {
          console.log(
            `Subs image-only (need SRT or burn-in): ${path.relative(dir, videoPath)}`
          );
        }
      } catch (err) {
        console.warn(`Subs ensure failed: ${videoPath} — ${err.message || err}`);
        summary.none += 1;
      }
      doneCount += 1;
      if (typeof onProgress === 'function') {
        try {
          onProgress({ done: doneCount, total: videos.length, videoPath });
        } catch {
          /* progress must not fail the subtitle pass */
        }
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return summary;
}

function listVideosNeedingSubPass(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listVideosNeedingSubPass(full, out);
      continue;
    }
    if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.mkv') {
      out.push(full);
    }
  }
  return out;
}

/**
 * Audio tracks for the player UI (labels from language / title tags).
 * English first (default), then Japanese, then other.
 */
function formatAudioTracks(streams) {
  const audio = streams.filter((s) => s.codec_type === 'audio');
  const mapped = audio.map((s, order) => {
    const lang = normalizeLang(s.tags?.language);
    const title = s.tags?.title ? String(s.tags.title).trim() : null;
    let label = title || langLabel(lang, order);
    if (title && lang && LANG_LABELS[lang]) {
      label = `${title} (${LANG_LABELS[lang]})`;
    } else if (!title && lang && LANG_LABELS[lang]) {
      label = LANG_LABELS[lang];
    }
    return {
      index: order,
      streamIndex: s.index,
      lang,
      title,
      label,
    };
  });

  return mapped.sort((a, b) => {
    const rank = (t) => (t.lang === 'en' ? 0 : t.lang === 'ja' ? 1 : 2);
    return rank(a) - rank(b);
  });
}

async function probeAudioTracks(mediaPath) {
  if (!mediaPath || !fs.existsSync(mediaPath)) return [];
  const streams = await probeStreams(mediaPath);
  return formatAudioTracks(streams);
}

function probeAudioTracksSync(mediaPath) {
  if (!mediaPath || !fs.existsSync(mediaPath)) return [];
  return formatAudioTracks(probeStreamsSync(mediaPath));
}

const KEEP_AUDIO_LANGS = new Set(['en', 'es', 'ja']);

function audioKeepCode(stream) {
  let lang = normalizeLang(stream?.tags?.language);
  if (!lang) {
    const blob = String(stream?.tags?.title || '').toLowerCase();
    if (/english|\beng\b/.test(blob)) lang = 'en';
    else if (/spanish|espa|castellano|\besp\b/.test(blob)) lang = 'es';
    else if (/japanese|\bjpn\b|\bjap\b/.test(blob)) lang = 'ja';
  }
  return lang;
}

/**
 * Audio tracks to remux: English, Spanish, and Japanese, one stream each.
 * Any other language is dropped. If none of those three exist, the first
 * audio stream is kept so the file still has sound.
 */
function orderedAudioStreamIndexes(streams) {
  const audio = (streams || []).filter((s) => s.codec_type === 'audio');
  const tagged = audio.map((stream) => ({ stream, lang: audioKeepCode(stream) }));
  const preferred = tagged.filter((item) => KEEP_AUDIO_LANGS.has(item.lang));
  const chosen = preferred.length > 0 ? preferred : tagged.slice(0, 1);
  const rank = (lang) => (lang === 'en' ? 0 : lang === 'es' ? 1 : lang === 'ja' ? 2 : 3);
  const sorted = [...chosen].sort(
    (a, b) => rank(a.lang) - rank(b.lang) || a.stream.index - b.stream.index
  );
  const seen = new Set();
  const out = [];
  for (const item of sorted) {
    const key = item.lang || `idx${item.stream.index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item.stream);
  }
  return out;
}

module.exports = {
  extractTextSubsFromMkv,
  ensureSubtitlesForVideo,
  ensureSubtitlesInDir,
  hasMatchingSidecarVtt,
  siblingMkv,
  videoStem,
  stripAudioLangSuffix,
  parseAudioLangSuffix,
  normalizeLang,
  langLabel,
  subtitleSortKey,
  readSubsManifest,
  probeStreams,
  probeAudioTracks,
  probeAudioTracksSync,
  orderedAudioStreamIndexes,
  sanitizeExistingVtt,
  TEXT_SUB_CODECS,
  IMAGE_SUB_CODECS,
  LANG_LABELS,
};
