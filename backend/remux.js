/**
 * Background MKV → MP4 remux queue
 *
 * Dual-audio sources become separate single-audio files (browser-safe switch):
 *   show.mkv  →  show.en.mp4  +  show.ja.mp4
 * Single-audio sources stay:
 *   show.mkv  →  show.mp4
 *
 * H.264 video is stream-copied. HEVC and anything else is transcoded to H.264 —
 * Chrome paints those as a black frame with working audio and captions, while
 * Edge and VLC still show a picture. Original MKV kept.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { refreshPathFromSystem } = require('./posters');
const {
  probeStreams,
  orderedAudioStreamIndexes,
  normalizeLang,
  langLabel,
} = require('./extractSubs');

const DEFAULT_CONCURRENCY = 2;

function baseStemFromMkv(mkvPath) {
  return path.basename(mkvPath, path.extname(mkvPath));
}

function langCodeForStream(stream, fallbackIndex) {
  return normalizeLang(stream?.tags?.language) || `a${fallbackIndex}`;
}

function outputPathFor(mkvPath, audioStreams, stream, index) {
  const dir = path.dirname(mkvPath);
  const stem = baseStemFromMkv(mkvPath);
  if (audioStreams.length <= 1) {
    return path.join(dir, `${stem}.mp4`);
  }
  const lang = langCodeForStream(stream, index);
  return path.join(dir, `${stem}.${lang}.mp4`);
}

/** Must end in .mp4 — ffmpeg guesses muxer from the extension. */
function tempMp4Path(mp4Path) {
  const parsed = path.parse(mp4Path);
  return path.join(parsed.dir, `${parsed.name}.partial.mp4`);
}

function cleanupPartial(partial) {
  try {
    if (fs.existsSync(partial)) fs.unlinkSync(partial);
  } catch {
    /* ignore */
  }
}

const BROWSER_VIDEO_CODECS = new Set(['h264']);

function videoCodecFromStreams(streams) {
  const video = (streams || []).find((s) => s.codec_type === 'video');
  return String(video?.codec_name || '').toLowerCase();
}

/** Existing MP4 counts only when Chrome can actually paint the picture. */
async function mp4IsBrowserPlayable(mp4Path) {
  if (!fs.existsSync(mp4Path)) return false;
  try {
    if (fs.statSync(mp4Path).size < 1000) return false;
  } catch {
    return false;
  }
  try {
    const codec = videoCodecFromStreams(await probeStreams(mp4Path));
    if (!codec) return true;
    return BROWSER_VIDEO_CODECS.has(codec);
  } catch {
    return true;
  }
}

function remuxOneAudio(mkvPath, mp4Path, audioStream, { transcodeVideo = false } = {}) {
  return new Promise((resolve, reject) => {
    const partial = tempMp4Path(mp4Path);
    cleanupPartial(partial);

    const args = ['-y', '-i', mkvPath, '-map', '0:v:0'];
    if (audioStream) {
      args.push('-map', `0:${audioStream.index}`);
    } else {
      args.push('-map', '0:a:0?');
    }
    if (transcodeVideo) {
      args.push(
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '20',
        '-pix_fmt',
        'yuv420p',
        '-profile:v',
        'high',
        '-level:v',
        '4.1',
        '-c:a',
        'aac',
        '-b:a',
        '192k'
      );
    } else {
      args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k');
    }
    if (audioStream?.tags?.language) {
      args.push('-metadata:s:a:0', `language=${audioStream.tags.language}`);
    }
    if (audioStream?.tags?.title) {
      args.push('-metadata:s:a:0', `title=${audioStream.tags.title}`);
    }
    args.push('-movflags', '+faststart', '-f', 'mp4', partial);

    const child = spawn('ffmpeg', args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 8000) stderr = stderr.slice(-4000);
    });

    child.on('error', (err) => {
      cleanupPartial(partial);
      reject(err);
    });

    child.on('close', (code) => {
      if (code !== 0) {
        cleanupPartial(partial);
        reject(new Error(`ffmpeg exited ${code}: ${stderr.trim().slice(-500)}`));
        return;
      }
      try {
        if (!fs.existsSync(partial) || fs.statSync(partial).size < 1) {
          cleanupPartial(partial);
          reject(new Error('ffmpeg produced empty output'));
          return;
        }
        fs.renameSync(partial, mp4Path);
        resolve(mp4Path);
      } catch (err) {
        cleanupPartial(partial);
        reject(err);
      }
    });
  });
}

/**
 * Build the list of language outputs expected for this MKV.
 * @returns {Promise<{ lang: string|null, label: string, mp4Path: string, stream: object|null, exists: boolean }[]>}
 */
async function planLanguageOutputs(mkvPath) {
  let streams = [];
  try {
    streams = await probeStreams(mkvPath);
  } catch {
    streams = [];
  }
  const audio = orderedAudioStreamIndexes(streams);
  const sourceCodec = videoCodecFromStreams(streams);
  const transcodeVideo = Boolean(sourceCodec) && !BROWSER_VIDEO_CODECS.has(sourceCodec);
  if (audio.length === 0) {
    const mp4Path = outputPathFor(mkvPath, [], null, 0);
    return [
      {
        lang: null,
        label: 'Default',
        mp4Path,
        stream: null,
        exists: transcodeVideo ? await mp4IsBrowserPlayable(mp4Path) : fs.existsSync(mp4Path),
        transcodeVideo,
      },
    ];
  }

  const planned = [];
  for (let index = 0; index < audio.length; index += 1) {
    const stream = audio[index];
    const lang = langCodeForStream(stream, index);
    const title = stream.tags?.title ? String(stream.tags.title).trim() : null;
    const label = title
      ? `${title}${lang ? ` (${langLabel(lang, index)})` : ''}`
      : langLabel(lang, index);
    const mp4Path = outputPathFor(mkvPath, audio, stream, index);
    planned.push({
      lang,
      label,
      mp4Path,
      stream,
      exists: transcodeVideo ? await mp4IsBrowserPlayable(mp4Path) : fs.existsSync(mp4Path),
      transcodeVideo,
    });
  }
  return planned;
}

function needsRemux(mkvPath, outputs) {
  if (!outputs || outputs.length === 0) return true;
  // Multi-audio: require every lang file. Legacy combined show.mp4 does not count.
  return outputs.some((o) => !o.exists);
}

/**
 * Remux every missing language copy for one MKV.
 * @returns {Promise<{ outputs: object[] }>}
 */
async function remuxFile(mkvPath) {
  const planned = await planLanguageOutputs(mkvPath);
  const outputs = [];

  for (const plan of planned) {
    if (plan.exists) {
      outputs.push(plan);
      continue;
    }
    if (plan.transcodeVideo) {
      console.log(`H.264 transcode for Chrome: ${path.basename(plan.mp4Path)}`);
    }
    await remuxOneAudio(mkvPath, plan.mp4Path, plan.stream, {
      transcodeVideo: plan.transcodeVideo,
    });
    outputs.push({ ...plan, exists: true });
  }

  // Drop legacy dual-track show.mp4 once per-lang copies exist (saves confusion + some disk)
  if (planned.length > 1) {
    const legacy = path.join(path.dirname(mkvPath), `${baseStemFromMkv(mkvPath)}.mp4`);
    if (fs.existsSync(legacy) && planned.every((p) => fs.existsSync(p.mp4Path))) {
      try {
        fs.unlinkSync(legacy);
      } catch {
        /* ignore */
      }
    }
  }

  return { outputs };
}

function createRemuxQueue(opts = {}) {
  const concurrency = Math.max(1, opts.concurrency || DEFAULT_CONCURRENCY);
  const onFileReady = opts.onFileReady || (() => {});
  const onError = opts.onError || (() => {});

  const pending = [];
  const active = new Map();
  const queued = new Set();
  let done = 0;
  let failed = 0;
  let lastUpdated = Date.now();
  let draining = false;

  function status() {
    return {
      pending: pending.length,
      active: active.size,
      done,
      failed,
      busy: pending.length > 0 || active.size > 0,
      lastUpdated,
      activeFiles: [...active.values()].map((j) => j.relPath || path.basename(j.mkvPath)),
    };
  }

  function enqueue(mkvPath, meta = {}) {
    if (!mkvPath || path.extname(mkvPath).toLowerCase() !== '.mkv') return false;
    if (!fs.existsSync(mkvPath)) return false;

    const resolved = path.resolve(mkvPath);
    if (queued.has(resolved) || active.has(resolved)) return false;

    queued.add(resolved);
    pending.push({
      mkvPath: resolved,
      relPath: meta.relPath,
      meta,
    });
    lastUpdated = Date.now();
    pump();
    return true;
  }

  async function enqueueMissingMp4s(dir, listMkvFn) {
    refreshPathFromSystem();
    const files = typeof listMkvFn === 'function' ? listMkvFn(dir) : listMkvRecursive(dir);
    let added = 0;
    for (const mkvPath of files) {
      try {
        const planned = await planLanguageOutputs(mkvPath);
        if (!needsRemux(mkvPath, planned)) continue;
        if (
          enqueue(mkvPath, {
            relPath: path.relative(dir, mkvPath),
            plannedLangs: planned.map((p) => p.lang),
          })
        ) {
          added += 1;
        }
      } catch (err) {
        onError({ mkvPath, phase: 'plan', error: err });
      }
    }
    return added;
  }

  function pump() {
    if (draining) return;
    draining = true;

    const runNext = () => {
      while (active.size < concurrency && pending.length > 0) {
        const job = pending.shift();
        queued.delete(job.mkvPath);

        if (!fs.existsSync(job.mkvPath)) {
          failed += 1;
          lastUpdated = Date.now();
          continue;
        }

        active.set(job.mkvPath, job);
        lastUpdated = Date.now();

        remuxFile(job.mkvPath)
          .then(async (result) => {
            done += 1;
            lastUpdated = Date.now();
            const primary =
              result.outputs.find((o) => o.lang === 'en') || result.outputs[0];
            try {
              await onFileReady({
                mkvPath: job.mkvPath,
                mp4Path: primary?.mp4Path,
                outputs: result.outputs,
                relPath: job.relPath,
                meta: job.meta,
              });
            } catch (err) {
              onError({ mkvPath: job.mkvPath, phase: 'onFileReady', error: err });
            }
          })
          .catch((err) => {
            failed += 1;
            lastUpdated = Date.now();
            onError({ mkvPath: job.mkvPath, phase: 'remux', error: err });
          })
          .finally(() => {
            active.delete(job.mkvPath);
            lastUpdated = Date.now();
            runNext();
          });
      }
    };

    runNext();
    draining = false;
  }

  return {
    enqueue,
    enqueueMissingMp4s,
    status,
    planLanguageOutputs,
  };
}

function listMkvRecursive(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listMkvRecursive(full, out);
    else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.mkv') {
      out.push(full);
    }
  }
  return out;
}

module.exports = {
  createRemuxQueue,
  remuxFile,
  planLanguageOutputs,
  listMkvRecursive,
  DEFAULT_CONCURRENCY,
};
