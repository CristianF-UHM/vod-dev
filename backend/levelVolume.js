/**
 * After organize and per-language remux, replace each playback MP4 with an
 * even-volume copy. The finished name keeps ".even" (Show.en.mp4 →
 * Show.en.even.mp4). A name without .even has not been leveled yet.
 * Video is copied by the external tool; this pass does not re-encode it.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const {
  normalizeLang,
  parseAudioLangSuffix,
  probeStreams,
  siblingMkv,
  stripAudioLangSuffix,
} = require('./extractSubs');

const DEFAULT_TOOL = 'c:\\Users\\flore\\volume-normalization\\volume-normalizing-tool\\normalize.js';

function toolPath() {
  return process.env.LUMEN_VOLUME_TOOL || DEFAULT_TOOL;
}

/** A show opts out when it, or a parent folder, contains `.skip-even`. */
function optOutDir(filePath, resourcesDir) {
  const root = path.resolve(resourcesDir);
  let dir = path.resolve(path.dirname(filePath));
  while (dir.startsWith(root)) {
    if (fs.existsSync(path.join(dir, '.skip-even'))) return dir;
    if (dir === root) break;
    dir = path.dirname(dir);
  }
  return null;
}

function evenVolumeOptOut(filePath, resourcesDir) {
  return Boolean(optOutDir(filePath, resourcesDir));
}

function walkMp4s(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMp4s(full, out);
    else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.mp4') out.push(full);
  }
  return out;
}

/**
 * Playback files that still need leveling. Language copies win over a plain
 * MP4 of the same title. Files already named .even, and .partial. temps, are skipped.
 */
function listUnleveledMp4s(resourcesDir) {
  const groups = new Map();
  for (const file of walkMp4s(resourcesDir)) {
    const name = path.basename(file);
    if (name.toLowerCase().includes('.partial.')) continue;
    const raw = path.basename(file, path.extname(file));
    if (/\.even$/i.test(raw)) continue;
    const dest = path.join(path.dirname(file), `${raw}.even.mp4`);
    if (fs.existsSync(dest)) continue;
    const lang = parseAudioLangSuffix(raw);
    const canon = stripAudioLangSuffix(raw).toLowerCase();
    const key = `${path.dirname(file).toLowerCase()}|${canon}`;
    const group = groups.get(key) || [];
    group.push({ file, lang });
    groups.set(key, group);
  }

  const chosen = [];
  for (const group of groups.values()) {
    const langs = group.filter((item) => item.lang);
    const list = langs.length > 0 ? langs : group;
    for (const item of list) chosen.push(item.file);
  }
  chosen.sort((a, b) => a.localeCompare(b));
  return chosen;
}

function runCommand(bin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 8000) stderr = stderr.slice(-4000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error((stderr.trim().slice(-500) || `${bin} exited ${code}`)));
    });
  });
}

/** True when the first second of picture and audio actually decodes. */
async function mediaStarts(filePath) {
  try {
    await runCommand('ffmpeg', [
      '-hide_banner',
      '-nostdin',
      '-v', 'fatal',
      '-t', '1',
      '-i', filePath,
      '-map', '0:v:0',
      '-map', '0:a:0',
      '-f', 'null',
      '-',
    ]);
    return true;
  } catch {
    return false;
  }
}

/** A playable copy of the same episode, used when this language file's picture is damaged. */
function playableVideoSibling(mp4Path) {
  const dir = path.dirname(mp4Path);
  const stem = stripAudioLangSuffix(path.basename(mp4Path, path.extname(mp4Path)));
  const names = [`${stem}.en.even.mp4`, `${stem}.en.mp4`, `${stem}.even.mp4`, `${stem}.mp4`];
  for (const name of names) {
    const full = path.join(dir, name);
    if (path.resolve(full) === path.resolve(mp4Path)) continue;
    if (fs.existsSync(full)) return full;
  }
  return null;
}

/**
 * Replace a language MP4 whose bytes do not decode.
 * Picture is copied from a good sibling (no re-encode). Audio comes from the MKV.
 * @returns {Promise<boolean>}
 */
async function rebuildBrokenMp4(mp4Path) {
  const mkv = siblingMkv(mp4Path);
  if (!mkv) return false;
  const streams = await probeStreams(mkv);
  const audioStreams = streams.filter((stream) => stream.codec_type === 'audio');
  const want = parseAudioLangSuffix(path.basename(mp4Path, path.extname(mp4Path)));
  const audio =
    (want && audioStreams.find((stream) => normalizeLang(stream.tags?.language) === want)) ||
    audioStreams.find((stream) => normalizeLang(stream.tags?.language) === 'en') ||
    audioStreams[0];
  if (!audio) return false;

  const videoFile = playableVideoSibling(mp4Path) || mkv;
  const partial = path.join(
    path.dirname(mp4Path),
    `${path.basename(mp4Path, path.extname(mp4Path))}.partial.mp4`
  );
  const args = ['-hide_banner', '-nostdin', '-y'];
  if (path.resolve(videoFile) === path.resolve(mkv)) {
    args.push('-i', mkv, '-map', '0:v:0', '-map', `0:${audio.index}`);
  } else {
    args.push('-i', videoFile, '-i', mkv, '-map', '0:v:0', '-map', `1:${audio.index}`);
  }
  args.push('-dn', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k');
  if (audio.tags?.language) args.push('-metadata:s:a:0', `language=${audio.tags.language}`);
  args.push('-movflags', '+faststart', '-f', 'mp4', partial);

  try {
    await runCommand('ffmpeg', args);
    fs.renameSync(partial, mp4Path);
    return true;
  } catch (err) {
    try {
      fs.unlinkSync(partial);
    } catch {
      /* no temp file */
    }
    console.warn(`Even volume rebuild failed: ${err.message || err}`);
    return false;
  }
}

async function loadNormalize() {
  const tool = toolPath();
  if (!fs.existsSync(tool)) {
    throw new Error(`even volume tool not found at ${tool}`);
  }
  const mod = await import(pathToFileURL(tool).href);
  if (typeof mod.normalizeFile !== 'function') {
    throw new Error('even volume tool did not export normalizeFile');
  }
  return mod.normalizeFile;
}

/**
 * Level one file at a time. On success the unleveled MP4 is deleted.
 * @param {string} resourcesDir
 * @param {{ onReplaced?: (info: { input: string, output: string }) => void }} [opts]
 */
function reportProgress(fn, info) {
  if (typeof fn !== 'function') return;
  try {
    fn(info);
  } catch {
    /* progress must not fail even volume */
  }
}

async function levelPlaybackFiles(resourcesDir, opts = {}) {
  const onReplaced = opts.onReplaced || (() => {});
  let normalizeFile;
  try {
    normalizeFile = await loadNormalize();
  } catch (err) {
    console.warn(`Even volume skipped: ${err.message || err}`);
    return { leveled: 0, failed: 0, skipped: 0, missingTool: true };
  }

  const files = listUnleveledMp4s(resourcesDir);
  let leveled = 0;
  let failed = 0;
  let skipped = 0;
  let processed = 0;
  reportProgress(opts.onProgress, { done: 0, total: files.length, file: null });

  const skippedShows = new Set();
  for (const file of files) {
    const rel = path.relative(resourcesDir, file);
    reportProgress(opts.onFileStart, { file, index: processed, total: files.length });
    try {
      if (evenVolumeOptOut(file, resourcesDir)) {
        const showDir = optOutDir(file, resourcesDir);
        if (!skippedShows.has(showDir)) {
          skippedShows.add(showDir);
          console.log(`Even volume skipped: ${path.relative(resourcesDir, showDir)} (.skip-even)`);
        }
        skipped += 1;
        continue;
      }
      const dest = path.join(path.dirname(file), `${path.basename(file, path.extname(file))}.even.mp4`);
      if (fs.existsSync(dest)) {
        skipped += 1;
        console.log(`Even volume skipped: ${rel} (destination already exists)`);
        continue;
      }
      if (!(await mediaStarts(file))) {
        console.log(`Even volume rebuilding: ${rel} (the file does not decode)`);
        const rebuilt = await rebuildBrokenMp4(file);
        if (!rebuilt) {
          failed += 1;
          console.warn(`Even volume failed: ${rel} — the file does not decode`);
          continue;
        }
      }
      console.log(`Even volume input:  ${rel}`);
      try {
        const output = await normalizeFile(file, { replace: false, force: false });
        const outRel = path.relative(resourcesDir, output);
        console.log(`Even volume output: ${outRel}`);
        if (path.resolve(output) !== path.resolve(file) && fs.existsSync(output)) {
          fs.unlinkSync(file);
          console.log('Even volume source: replaced');
        }
        leveled += 1;
        onReplaced({ input: file, output });
      } catch (err) {
        if (err && err.code === 'ALREADY_LEVELED') {
          skipped += 1;
          console.log(`Even volume skipped: ${rel} (${err.message})`);
          continue;
        }
        failed += 1;
        console.warn(`Even volume failed: ${rel} — ${err.message || err}`);
      }
    } finally {
      processed += 1;
      reportProgress(opts.onProgress, { done: processed, total: files.length, file });
    }
  }

  return { leveled, failed, skipped, missingTool: false };
}

module.exports = {
  levelPlaybackFiles,
  listUnleveledMp4s,
};
