/**
 * Background MKV → MP4 remux queue
 *
 * Kept languages become separate single-audio files (browser-safe switch):
 *   show.mkv  →  show.en.mp4 + show.es.mp4 + show.ja.mp4
 * Only English, Spanish, and Japanese are kept. One of those stays show.mp4.
 * Any other language, including Polish, is not remuxed.
 *
 * Video is stream-copied when it is already H.264, HEVC, or AV1. Other
 * codecs (DivX / MPEG-4 in .avi and .divx) are transcoded to H.264.
 * Each audio track is AAC. The original file is kept.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { refreshPathFromSystem } = require('./posters');
const { createFfmpegProgressParser } = require('./cliProgress');
const {
  probeStreams,
  orderedAudioStreamIndexes,
  normalizeLang,
  langLabel,
} = require('./extractSubs');

const DEFAULT_CONCURRENCY = 2;
const REMUX_SOURCE_EXTS = new Set(['.mkv', '.avi', '.divx']);
const COPY_VIDEO_CODECS = new Set(['h264', 'hevc', 'av1']);

function isRemuxSource(filePath) {
  return REMUX_SOURCE_EXTS.has(path.extname(filePath).toLowerCase());
}

function copySafeVideo(streams) {
  const video = (streams || []).find((stream) => stream.codec_type === 'video');
  return COPY_VIDEO_CODECS.has(String(video?.codec_name || '').toLowerCase());
}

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

/** show.en.mp4 or the leveled show.en.even.mp4 that replaced it. */
function languageCopyReady(mp4Path) {
  if (fs.existsSync(mp4Path)) return true;
  const parsed = path.parse(mp4Path);
  return fs.existsSync(path.join(parsed.dir, `${parsed.name}.even.mp4`));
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

function remuxOneAudio(mkvPath, mp4Path, audioStream, copyVideo, onProgress) {
  return new Promise((resolve, reject) => {
    const partial = tempMp4Path(mp4Path);
    cleanupPartial(partial);
    const parser = typeof onProgress === 'function' ? createFfmpegProgressParser() : null;

    const args = ['-y', '-i', mkvPath, '-map', '0:v:0'];
    if (audioStream) {
      args.push('-map', `0:${audioStream.index}`);
    } else {
      args.push('-map', '0:a:0?');
    }
    if (copyVideo) {
      args.push('-c:v', 'copy');
    } else {
      console.log(`Remux transcode: ${path.basename(mkvPath)} → H.264`);
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p');
    }
    args.push('-c:a', 'aac', '-b:a', '192k');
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
      if (parser) {
        try {
          onProgress(parser.push(chunk).fraction);
        } catch {
          /* progress must not fail the remux */
        }
      }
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
  const copyVideo = copySafeVideo(streams);
  const keptIndex = new Set(audio.map((stream) => stream.index));
  for (const stream of streams.filter((item) => item.codec_type === 'audio')) {
    if (keptIndex.has(stream.index)) continue;
    const lang = normalizeLang(stream.tags?.language) || 'und';
    console.log(`Remux audio skipped: ${path.basename(mkvPath)} (${lang})`);
  }
  if (audio.length === 0) {
    const mp4Path = outputPathFor(mkvPath, [], null, 0);
    return [
      {
        lang: null,
        label: 'Default',
        mp4Path,
        stream: null,
        exists: languageCopyReady(mp4Path),
        copyVideo,
      },
    ];
  }

  return audio.map((stream, index) => {
    const lang = langCodeForStream(stream, index);
    const title = stream.tags?.title ? String(stream.tags.title).trim() : null;
    const label = title
      ? `${title}${lang ? ` (${langLabel(lang, index)})` : ''}`
      : langLabel(lang, index);
    const mp4Path = outputPathFor(mkvPath, audio, stream, index);
    return {
      lang: audio.length <= 1 ? lang : lang,
      label,
      mp4Path,
      stream,
      exists: languageCopyReady(mp4Path),
      copyVideo,
    };
  });
}

function needsRemux(mkvPath, outputs) {
  if (!outputs || outputs.length === 0) return true;
  // A language copy is done when show.en.mp4 or show.en.even.mp4 is already there.
  return outputs.some((o) => !o.exists);
}

/**
 * Remux every missing language copy for one MKV.
 * @returns {Promise<{ outputs: object[] }>}
 */
async function remuxFile(mkvPath, onProgress) {
  const planned = await planLanguageOutputs(mkvPath);
  const outputs = [];
  const missing = planned.filter((plan) => !plan.exists);
  let finishedLangs = 0;

  for (const plan of planned) {
    if (plan.exists) {
      outputs.push(plan);
      continue;
    }
    await remuxOneAudio(
      mkvPath,
      plan.mp4Path,
      plan.stream,
      plan.copyVideo !== false,
      typeof onProgress === 'function' && missing.length > 0
        ? (fraction) => {
            onProgress((finishedLangs + Math.min(1, fraction || 0)) / missing.length);
          }
        : null
    );
    finishedLangs += 1;
    if (typeof onProgress === 'function' && missing.length > 0) {
      try {
        onProgress(finishedLangs / missing.length);
      } catch {
        /* progress must not fail the remux */
      }
    }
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
    let activeFraction = 0;
    for (const job of active.values()) {
      if (job.countingFraction) activeFraction += job.fraction || 0;
    }
    return {
      pending: pending.length,
      active: active.size,
      done,
      failed,
      busy: pending.length > 0 || active.size > 0,
      lastUpdated,
      activeFraction,
      activeFiles: [...active.values()].map((j) => j.relPath || path.basename(j.mkvPath)),
    };
  }

  function enqueue(mkvPath, meta = {}) {
    if (!mkvPath || !isRemuxSource(mkvPath)) return false;
    if (!fs.existsSync(mkvPath)) return false;

    const resolved = path.resolve(mkvPath);
    if (queued.has(resolved) || active.has(resolved)) return false;

    queued.add(resolved);
    pending.push({
      mkvPath: resolved,
      relPath: meta.relPath,
      meta,
      fraction: 0,
      countingFraction: false,
    });
    lastUpdated = Date.now();
    pump();
    return true;
  }

  async function enqueueMissingMp4s(dir, listMkvFn, planOpts = {}) {
    refreshPathFromSystem();
    const files = typeof listMkvFn === 'function' ? listMkvFn(dir) : listMkvRecursive(dir);
    const onPlanProgress = planOpts && planOpts.onPlanProgress;
    let added = 0;
    let checked = 0;
    for (const mkvPath of files) {
      checked += 1;
      if (typeof onPlanProgress === 'function') {
        try {
          onPlanProgress({ checked, total: files.length, mkvPath });
        } catch {
          /* progress must not fail planning */
        }
      }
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

        job.fraction = 0;
        job.countingFraction = true;
        active.set(job.mkvPath, job);
        lastUpdated = Date.now();

        remuxFile(job.mkvPath, (fraction) => {
          job.fraction = Math.min(0.99, fraction || 0);
          lastUpdated = Date.now();
        })
          .then(async (result) => {
            job.countingFraction = false;
            job.fraction = 1;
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
            job.countingFraction = false;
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

  function whenIdle(idleOpts = {}) {
    const onTick = idleOpts && idleOpts.onTick;
    return new Promise((resolve) => {
      const tick = () => {
        const snap = status();
        if (typeof onTick === 'function') {
          try {
            onTick(snap);
          } catch {
            /* progress must not stall the queue */
          }
        }
        if (pending.length === 0 && active.size === 0) resolve(snap);
        else setTimeout(tick, 400);
      };
      tick();
    });
  }

  return {
    enqueue,
    enqueueMissingMp4s,
    whenIdle,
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

function listRemuxSources(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listRemuxSources(full, out);
    else if (entry.isFile() && isRemuxSource(full)) out.push(full);
  }
  return out;
}

module.exports = {
  createRemuxQueue,
  remuxFile,
  planLanguageOutputs,
  listMkvRecursive,
  listRemuxSources,
  DEFAULT_CONCURRENCY,
};
