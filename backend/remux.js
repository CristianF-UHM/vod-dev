/**
 * Background MKV → MP4 remux queue
 *
 * Dual-audio sources become separate single-audio files (browser-safe switch):
 *   show.mkv  →  show.en.mp4  +  show.ja.mp4
 * Single-audio sources stay:
 *   show.mkv  →  show.mp4
 *
 * Video is stream-copied; each audio track is AAC. Original MKV kept.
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

function remuxOneAudio(mkvPath, mp4Path, audioStream) {
  return new Promise((resolve, reject) => {
    const partial = tempMp4Path(mp4Path);
    cleanupPartial(partial);

    const args = ['-y', '-i', mkvPath, '-map', '0:v:0'];
    if (audioStream) {
      args.push('-map', `0:${audioStream.index}`);
    } else {
      args.push('-map', '0:a:0?');
    }
    args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k');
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
  if (audio.length === 0) {
    const mp4Path = outputPathFor(mkvPath, [], null, 0);
    return [
      {
        lang: null,
        label: 'Default',
        mp4Path,
        stream: null,
        exists: languageCopyReady(mp4Path),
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
async function remuxFile(mkvPath) {
  const planned = await planLanguageOutputs(mkvPath);
  const outputs = [];

  for (const plan of planned) {
    if (plan.exists) {
      outputs.push(plan);
      continue;
    }
    await remuxOneAudio(mkvPath, plan.mp4Path, plan.stream);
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

  function whenIdle() {
    return new Promise((resolve) => {
      const tick = () => {
        if (pending.length === 0 && active.size === 0) resolve(status());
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

module.exports = {
  createRemuxQueue,
  remuxFile,
  planLanguageOutputs,
  listMkvRecursive,
  DEFAULT_CONCURRENCY,
};
