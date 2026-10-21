/**
 * Experimental even-volume track.
 *
 * One pass measures short-term RMS, splits it into ten groups, and writes a
 * new audio file. The picture stays in the original video. Quietest tenth
 * first, in dB:
 *   +12, +10, +8, +7, +6, +4, +2, 0, -1, -2
 * Whispers and talking come forward. The loud end eases down by a couple dB.
 * A limiter stops the boost from clipping. Cached under resources/.cache/even.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const GAINS_DB = [12, 10, 8, 7, 6, 4, 2, 0, -1, -2];
const CURVE_ID = 'speech-v1';

function createEvenTracks(cacheDir) {
  clearLegacyVideoCopies(cacheDir);
  /** @type {Map<string, { status: string, progress: number, error: string|null }>} */
  const jobs = new Map();

  function keyOf(id, lang) {
    return `${id}:${lang || 'default'}`;
  }

  function outFile(id, lang) {
    return path.join(cacheDir, `${id}-${lang || 'default'}.m4a`);
  }

  function metaFile(id, lang) {
    return path.join(cacheDir, `${id}-${lang || 'default'}.json`);
  }

  function readMeta(id, lang) {
    try {
      return JSON.parse(fs.readFileSync(metaFile(id, lang), 'utf8'));
    } catch {
      return null;
    }
  }

  function isReady(sourcePath, id, lang) {
    const out = outFile(id, lang);
    const meta = readMeta(id, lang);
    if (!meta || meta.curve !== CURVE_ID || meta.sourcePath !== sourcePath) return false;
    try {
      const src = fs.statSync(sourcePath);
      const dst = fs.statSync(out);
      return Math.abs(src.mtimeMs - meta.sourceMtimeMs) < 2 && dst.size > 1000;
    } catch {
      return false;
    }
  }

  function status(sourcePath, id, lang) {
    const job = jobs.get(keyOf(id, lang));
    if (job?.status === 'running') {
      return { status: 'running', progress: job.progress || 0 };
    }
    if (isReady(sourcePath, id, lang)) return { status: 'ready', progress: 100 };
    if (job?.status === 'error') return { status: 'error', error: job.error, progress: 0 };
    return { status: 'idle', progress: 0 };
  }

  function start(sourcePath, id, lang) {
    const current = status(sourcePath, id, lang);
    if (current.status === 'ready' || current.status === 'running') return current;
    const key = keyOf(id, lang);
    jobs.set(key, { status: 'running', progress: 0, error: null });
    build(sourcePath, id, lang).catch((err) => {
      const message = err.message || String(err);
      jobs.set(key, { status: 'error', progress: 0, error: message });
      console.warn(`Even track failed (${id}): ${message}`);
    });
    return { status: 'running', progress: 0 };
  }

  function readyFile(sourcePath, id, lang) {
    return isReady(sourcePath, id, lang) ? outFile(id, lang) : null;
  }

  async function build(sourcePath, id, lang) {
    fs.mkdirSync(cacheDir, { recursive: true });
    const key = keyOf(id, lang);
    const setProgress = (progress) => {
      const job = jobs.get(key);
      if (job?.status === 'running') job.progress = progress;
    };

    console.log(`Even track: measuring ${path.basename(sourcePath)}`);
    const levels = windowLevels(await measureRms(sourcePath));
    if (levels.length < 10) {
      throw new Error('Not enough audio to build a level curve.');
    }
    const points = compandPoints(levels);
    const duration = await probeDuration(sourcePath);
    const partial = outFile(id, lang).replace(/\.m4a$/, '.partial.m4a');
    try {
      if (fs.existsSync(partial)) fs.unlinkSync(partial);
    } catch {
      /* ignore */
    }

    console.log(`Even track: rendering ${path.basename(sourcePath)} → ${points}`);
    setProgress(1);
    await render(sourcePath, partial, points, duration, setProgress);

    const dest = outFile(id, lang);
    try {
      if (fs.existsSync(dest)) fs.unlinkSync(dest);
    } catch {
      /* ignore */
    }
    fs.renameSync(partial, dest);
    const srcStat = fs.statSync(sourcePath);
    fs.writeFileSync(
      metaFile(id, lang),
      JSON.stringify({
        curve: CURVE_ID,
        gainsDb: GAINS_DB,
        sourcePath,
        sourceMtimeMs: srcStat.mtimeMs,
        points,
      })
    );
    jobs.set(key, { status: 'ready', progress: 100, error: null });
    console.log(`Even track ready: ${path.basename(dest)}`);
  }

  return { status, start, readyFile };
}

function clearLegacyVideoCopies(cacheDir) {
  if (!fs.existsSync(cacheDir)) return;
  for (const name of fs.readdirSync(cacheDir)) {
    if (!name.toLowerCase().endsWith('.mp4')) continue;
    try {
      fs.unlinkSync(path.join(cacheDir, name));
    } catch {
      /* ignore */
    }
  }
}

function windowLevels(samples) {
  const size = 20;
  const levels = [];
  for (let i = 0; i < samples.length; i += size) {
    const slice = samples.slice(i, i + size);
    if (slice.length < size / 2) break;
    let power = 0;
    for (const db of slice) power += 10 ** (db / 10);
    const mean = 10 * Math.log10(power / slice.length);
    if (Number.isFinite(mean)) levels.push(mean);
  }
  return levels;
}

function percentile(sorted, p) {
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.min(sorted.length - 1, lo + 1);
  const t = idx - lo;
  return sorted[lo] * (1 - t) + sorted[hi] * t;
}

function compandPoints(levels) {
  const sorted = [...levels].filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  /** @type {[number, number][]} */
  const pts = [];
  const floor = Math.min(sorted[0], -70);
  pts.push([floor - 6, floor - 6 + GAINS_DB[0]]);
  for (let i = 0; i < GAINS_DB.length; i += 1) {
    const input = percentile(sorted, (i + 0.5) / GAINS_DB.length);
    pts.push([input, Math.min(-1, input + GAINS_DB[i])]);
  }
  pts.push([0, GAINS_DB[GAINS_DB.length - 1]]);

  const cleaned = [];
  for (const [x, y] of pts) {
    const rx = Math.round(x * 10) / 10;
    const ry = Math.round(Math.min(-1, y) * 10) / 10;
    const prev = cleaned[cleaned.length - 1];
    if (prev && rx <= prev[0] + 0.4) {
      prev[1] = ry;
      continue;
    }
    cleaned.push([rx, ry]);
  }
  if (cleaned.length < 2) throw new Error('Level curve collapsed.');
  return cleaned.map(([x, y]) => `${x}/${y}`).join('|');
}

function measureRms(sourcePath) {
  const args = [
    '-hide_banner',
    '-loglevel',
    'info',
    '-nostats',
    '-i',
    sourcePath,
    '-map',
    '0:a:0',
    '-af',
    'astats=metadata=1:reset=1,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level',
    '-f',
    'null',
    '-',
  ];
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { windowsHide: true });
    let buf = '';
    const samples = [];
    child.stderr.on('data', (chunk) => {
      buf += String(chunk);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const match = line.match(/RMS_level=(-?\d+(?:\.\d+)?)/);
        if (!match) continue;
        const db = Number(match[1]);
        if (db > -90 && db < 5) samples.push(db);
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Level measure failed (${code})`));
        return;
      }
      resolve(samples);
    });
  });
}

function probeDuration(filePath) {
  return new Promise((resolve) => {
    const child = spawn(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath],
      { windowsHide: true }
    );
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
    });
    child.on('error', () => resolve(0));
    child.on('close', () => {
      const n = Number(out.trim());
      resolve(Number.isFinite(n) ? n : 0);
    });
  });
}

function render(sourcePath, destPath, points, duration, onProgress) {
  const filter = `compand=attacks=0.02:decays=0.35:points=${points}:soft-knee=6,alimiter=limit=0.89:attack=5:release=50:level=disabled`;
  const args = [
    '-hide_banner',
    '-y',
    '-progress',
    'pipe:1',
    '-nostats',
    '-i',
    sourcePath,
    '-vn',
    '-af',
    filter,
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-movflags',
    '+faststart',
    destPath,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { windowsHide: true });
    let err = '';
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      if (!duration) return;
      for (const line of lines) {
        const match = line.match(/out_time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (!match) continue;
        const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
        onProgress(Math.max(1, Math.min(99, Math.round((seconds / duration) * 100))));
      }
    });
    child.stderr.on('data', (chunk) => {
      err += String(chunk);
      if (err.length > 12000) err = err.slice(-6000);
    });
    child.on('error', (error) => {
      cleanup(destPath);
      reject(error);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        cleanup(destPath);
        reject(new Error(err.trim().slice(-400) || `ffmpeg exited ${code}`));
        return;
      }
      resolve();
    });
  });
}

function cleanup(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    /* ignore */
  }
}

module.exports = { createEvenTracks, GAINS_DB, CURVE_ID };
