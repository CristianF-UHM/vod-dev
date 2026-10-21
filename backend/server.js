/**
 * VOD backend — Express media server
 *
 * Read top → bottom (same order the process runs):
 *   1. Imports & config
 *   2. Helpers (MIME + range stream)
 *   3. Boot hooks (organize → SRT→VTT → extract MKV text subs → catalog → remux → posters)
 *   4. Middleware (CORS)
 *   5. Routes (/library, /video/:id, /subtitles/:id, /poster/:id, /meta shim)
 *   6. Listen
 */

// ---------------------------------------------------------------------------
// 1. Imports & config
// ---------------------------------------------------------------------------

const express = require('express');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const { organizeMedia } = require('./organize');
const { convertAllSrtInDir } = require('./srtToVtt');
const {
  buildCatalog,
  libraryIndex,
  publicMovie,
  publicSeriesDetail,
  publicPlayable,
  getPlayable,
  getPosterTarget,
  applyRemuxToCatalog,
  attachSubtitles,
  attachAudioTracks,
  itemHasSubtitles,
  resolvePlayablePath,
  isPathInside,
} = require('./library');
const { generateAllPosters, ensurePoster } = require('./posters');
const { createRemuxQueue, listMkvRecursive } = require('./remux');
const { ensureSubtitlesForVideo, ensureSubtitlesInDir } = require('./extractSubs');
const { createEvenTracks } = require('./evenTrack');
const { createProgressStore } = require('./progress');
const { flattenVtt } = require('./vttLayout');

const PORT = 5000;
const RESOURCES_DIR = path.join(__dirname, '..', 'resources');
const POSTER_CACHE_DIR = path.join(RESOURCES_DIR, '.cache', 'posters');
const EVEN_CACHE_DIR = path.join(RESOURCES_DIR, '.cache', 'even');
const evenTracks = createEvenTracks(EVEN_CACHE_DIR);
const PROGRESS_FILE = path.join(RESOURCES_DIR, '.cache', 'progress.json');
const progressStore = createProgressStore(PROGRESS_FILE);

/** Extension → Content-Type for /video responses. */
const CONTENT_TYPES = {
  '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4',
  '.webm': 'video/webm',
  '.ogg': 'video/ogg',
  '.mkv': 'video/x-matroska',
};

// ---------------------------------------------------------------------------
// 2. Helpers — MIME + range streaming
// ---------------------------------------------------------------------------

function contentTypeFor(filePath) {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function assertUnderResources(absPath) {
  return absPath && isPathInside(RESOURCES_DIR, absPath) && fs.existsSync(absPath);
}

/**
 * Stream a video file with HTTP Range support (200 or 206).
 */
function streamVideo(filePath, req, res) {
  const { size: fileSize } = fs.statSync(filePath);
  const contentType = contentTypeFor(filePath);
  const range = req.headers.range;

  if (!range) {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
    });
    return fs.createReadStream(filePath).pipe(res);
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match) {
    res.setHeader('Content-Range', `bytes */${fileSize}`);
    return res.status(416).end();
  }

  let start = match[1] ? Number.parseInt(match[1], 10) : 0;
  let end = match[2] ? Number.parseInt(match[2], 10) : fileSize - 1;

  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
    res.setHeader('Content-Range', `bytes */${fileSize}`);
    return res.status(416).end();
  }

  end = Math.min(end, fileSize - 1);
  const chunkSize = end - start + 1;

  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${end}/${fileSize}`,
    'Accept-Ranges': 'bytes',
    'Content-Length': chunkSize,
    'Content-Type': contentType,
  });

  fs.createReadStream(filePath, { start, end }).pipe(res);
}

// ---------------------------------------------------------------------------
// 3. Boot hooks — listen ASAP; heavy work (subs / remux / posters) in background
// ---------------------------------------------------------------------------
// Vite proxies to :5000 as soon as the FE is up. If we block listen on subtitle
// extract + remux planning, every refresh shows ECONNREFUSED. So: organize →
// SRT→VTT → catalog → listen, then continue boot in the background.

/** @type {ReturnType<typeof buildCatalog>} */
let catalog = { movies: [], series: [], byId: new Map(), resourcesDir: RESOURCES_DIR, lastUpdated: 0 };

/** @type {ReturnType<typeof createRemuxQueue>} */
let remuxQueue = createRemuxQueue({ concurrency: 2 });

/** True while background extract / remux enqueue / posters are still settling. */
let backgroundBoot = true;

async function onRemuxFileReady({ mkvPath, mp4Path, outputs }) {
  const primary =
    mp4Path ||
    outputs?.find((o) => o.lang === 'en')?.mp4Path ||
    outputs?.[0]?.mp4Path;

  try {
    const subResult = await ensureSubtitlesForVideo(primary || mkvPath);
    if (subResult.imageOnly) {
      console.log(
        `Subs image-only after remux (need SRT): ${path.relative(RESOURCES_DIR, mkvPath)}`
      );
    }
  } catch (err) {
    console.warn(`Subs ladder after remux failed: ${err.message || err}`);
  }

  const updated = applyRemuxToCatalog(catalog, { mkvPath, mp4Path: primary, outputs });
  if (updated) {
    const attached = attachSubtitles(updated.videoPath);
    updated.subtitlePath = attached.subtitlePath;
    updated.subtitles = attached.subtitles;
    updated.audioTracks = attachAudioTracks(updated.videoPath);
    const langs = (outputs || [])
      .map((o) => o.lang || 'default')
      .join('+');
    console.log(
      `Remux ready: ${path.relative(RESOURCES_DIR, mkvPath)} → [${langs}] id ${updated.id}` +
        (itemHasSubtitles(updated) ? ' · CC' : ' · no CC')
    );
    try {
      await ensurePoster(updated, POSTER_CACHE_DIR);
    } catch (err) {
      console.warn(`Poster after remux failed (${updated.id}): ${err.message || err}`);
    }
  } else {
    // New file (show movie, just-organized special) was not in the last scan.
    catalog = buildCatalog(RESOURCES_DIR);
    const added = applyRemuxToCatalog(catalog, { mkvPath, mp4Path: primary, outputs });
    console.log(
      added
        ? `Remux ready (catalog refreshed): ${path.relative(RESOURCES_DIR, mkvPath)} id ${added.id}`
        : `Remux ready (not in catalog yet): ${path.relative(RESOURCES_DIR, primary || mkvPath)}`
    );
  }
}

/** Fast path so :5000 accepts connections before long FFmpeg work. */
const bootReady = (async () => {
  const organized = organizeMedia(RESOURCES_DIR);
  for (const item of organized.moved) {
    const subNote = item.subtitles.length ? ` (+ ${item.subtitles.join(', ')})` : '';
    const mergeNote = item.mergedInto ? ` [merged → ${item.mergedInto}]` : '';
    console.log(`Organized (${item.type}): ${item.from} → ${item.to}${subNote}${mergeNote}`);
  }
  for (const item of organized.skipped) {
    console.log(`Organize skipped: ${item.file} (${item.reason})`);
  }

  const { converted, skipped } = convertAllSrtInDir(RESOURCES_DIR);
  for (const file of converted) {
    console.log(`Converted SRT → VTT: ${path.relative(RESOURCES_DIR, file)}`);
  }
  for (const file of skipped) {
    console.log(`VTT up to date: ${path.relative(RESOURCES_DIR, file)}`);
  }

  catalog = buildCatalog(RESOURCES_DIR);

  remuxQueue = createRemuxQueue({
    concurrency: 2,
    onFileReady: onRemuxFileReady,
    onError: ({ mkvPath, phase, error }) => {
      console.warn(
        `Remux ${phase} failed: ${path.relative(RESOURCES_DIR, mkvPath)} — ${error.message || error}`
      );
    },
  });
})();

/** Runs after listen — does not block Vite proxy. */
async function runBackgroundBoot() {
  try {
    const subSummary = await ensureSubtitlesInDir(RESOURCES_DIR, { concurrency: 2 });
    console.log(
      `Subs ladder: checked ${subSummary.checked}, extracted ${subSummary.extractedFiles} file(s), ` +
        `image-only ${subSummary.imageOnly}, none ${subSummary.none}`
    );
    // Refresh CC / audio badges now that sidecars exist
    catalog = buildCatalog(RESOURCES_DIR);
  } catch (err) {
    console.warn(`Subs ladder warning: ${err.message || err}`);
  }

  try {
    const remuxEnqueued = await remuxQueue.enqueueMissingMp4s(RESOURCES_DIR, listMkvRecursive);
    if (remuxEnqueued > 0) {
      console.log(
        `Remux queue: ${remuxEnqueued} MKV(s) pending → per-language MP4(s) (keeping originals)`
      );
    }
  } catch (err) {
    console.warn(`Remux enqueue warning: ${err.message || err}`);
  }

  try {
    const { generated, skipped: posterSkipped } = await generateAllPosters(
      catalog,
      POSTER_CACHE_DIR
    );
    for (const p of generated) {
      const pct = p.fraction != null ? ` @ ${Math.round(p.fraction * 100)}%` : '';
      console.log(`Poster (${p.source})${pct}: ${p.id}`);
    }
    for (const p of posterSkipped) {
      console.log(`Poster cached (${p.source}): ${p.id}`);
    }
  } catch (err) {
    console.warn('Poster generation warning:', err.message || err);
  } finally {
    backgroundBoot = false;
    catalog.lastUpdated = Date.now();
    console.log('Background boot finished (subs / remux queue / posters).');
  }
}

// ---------------------------------------------------------------------------
// 4. App + middleware
// ---------------------------------------------------------------------------

const app = express();

app.use(
  cors({
    origin: true,
    exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'],
  })
);
app.use(express.json({ limit: '64kb' }));

// ---------------------------------------------------------------------------
// 5. Routes
// ---------------------------------------------------------------------------

/**
 * GET /library — full catalog summaries for the library home.
 */
app.get('/library', (_req, res) => {
  res.json(libraryIndex(catalog));
});

/**
 * GET /library/status — remux queue + catalog freshness (for UI polling).
 */
app.get('/library/status', (_req, res) => {
  const queue = remuxQueue.status();
  res.json({
    scanning: backgroundBoot,
    queue,
    lastUpdated: Math.max(catalog.lastUpdated || 0, queue.lastUpdated || 0),
    counts: {
      movies: catalog.movies.length,
      series: catalog.series.length,
    },
  });
});

/**
 * GET /library/movies/:id — movie detail.
 */
app.get('/library/movies/:id', (req, res) => {
  const item = catalog.byId.get(req.params.id);
  if (!item || item.type !== 'movie') {
    return res.status(404).json({ error: 'Movie not found.' });
  }
  res.json(publicMovie(item));
});

/**
 * GET /library/series/:id — series detail with seasons/episodes.
 */
app.get('/library/series/:id', (req, res) => {
  const item = catalog.byId.get(req.params.id);
  if (!item || item.type !== 'series') {
    return res.status(404).json({ error: 'Series not found.' });
  }
  res.json(publicSeriesDetail(item));
});

/**
 * GET /library/items/:id — movie or episode (for the watch page).
 */
app.get('/library/items/:id', (req, res) => {
  const item = publicPlayable(catalog, req.params.id);
  if (!item) {
    return res.status(404).json({ error: 'Item not found.' });
  }
  res.json(item);
});

/**
 * GET /video/:id — progressive download with HTTP Range support.
 * Optional ?audio=en|ja selects a per-language MP4 copy.
 */
function evenLang(audioQuery) {
  const lang = String(audioQuery || '').trim().toLowerCase();
  return lang || 'default';
}

app.get('/video/:id', (req, res) => {
  const item = getPlayable(catalog, req.params.id);
  const filePath = resolvePlayablePath(item, req.query.audio);
  if (!item || !assertUnderResources(filePath)) {
    return res.status(404).json({
      error: 'No video found for that id. Check /library for available items.',
    });
  }
  streamVideo(filePath, req, res);
});

function evenSource(req) {
  const item = getPlayable(catalog, req.params.id);
  const filePath = resolvePlayablePath(item, req.query.audio);
  if (!item || !assertUnderResources(filePath)) return null;
  return { filePath, lang: evenLang(req.query.audio) };
}

app.get('/even-track/:id/file', (req, res) => {
  const src = evenSource(req);
  if (!src) return res.status(404).json({ error: 'No video found for that id.' });
  const filePath = evenTracks.readyFile(src.filePath, req.params.id, src.lang);
  if (!filePath || !assertUnderResources(filePath)) {
    return res.status(404).json({ error: 'Even track is not ready.' });
  }
  streamVideo(filePath, req, res);
});

app.get('/even-track/:id', (req, res) => {
  const src = evenSource(req);
  if (!src) return res.status(404).json({ error: 'No video found for that id.' });
  res.json(evenTracks.status(src.filePath, req.params.id, src.lang));
});

app.post('/even-track/:id', (req, res) => {
  const src = evenSource(req);
  if (!src) return res.status(404).json({ error: 'No video found for that id.' });
  res.json(evenTracks.start(src.filePath, req.params.id, src.lang));
});

/**
 * GET /subtitles/:id — default WebVTT (English preferred).
 * GET /subtitles/:id/:track — track by index from item.subtitles[].
 */
function resolveSubtitleFile(item, trackParam) {
  if (!item) return null;
  const tracks = Array.isArray(item.subtitles) ? item.subtitles : [];
  if (trackParam != null && trackParam !== '') {
    const idx = Number.parseInt(String(trackParam), 10);
    if (!Number.isNaN(idx)) {
      const hit = tracks.find((t) => t.index === idx) || tracks[idx];
      if (hit?.path) return hit.path;
    }
  }
  if (item.subtitlePath) return item.subtitlePath;
  return tracks[0]?.path || null;
}

function sendSubtitle(req, res) {
  const item = getPlayable(catalog, req.params.id);
  const filePath = resolveSubtitleFile(item, req.params.track);
  if (!item || !assertUnderResources(filePath)) {
    return res.status(404).json({
      error: 'No matching .vtt subtitle for that item.',
    });
  }

  res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    // Karaoke/sign ASS dumps stack dozens of one-syllable cues; flatten for <track>.
    res.send(flattenVtt(raw));
  } catch (err) {
    console.warn('subtitle flatten failed, streaming raw:', err.message || err);
    fs.createReadStream(filePath).pipe(res);
  }
}

app.get('/subtitles/:id', sendSubtitle);
app.get('/subtitles/:id/:track', sendSubtitle);

/**
 * GET /poster/:id — cached JPEG frame or SVG title card.
 */
app.get('/poster/:id', (req, res) => {
  const item = getPosterTarget(catalog, req.params.id);
  if (!item || !item.posterPath || !assertUnderResources(item.posterPath)) {
    return res.status(404).json({ error: 'Poster not found.' });
  }

  const ext = path.extname(item.posterPath).toLowerCase();
  res.setHeader('Content-Type', ext === '.svg' ? 'image/svg+xml' : 'image/jpeg');
  // Short cache — poster URLs also include ?v=mtime so svg→jpg swaps bust immediately.
  res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
  fs.createReadStream(item.posterPath).pipe(res);
});

/**
 * GET /progress — snapshot + Continue Watching rows.
 * GET /progress/:id — one item.
 * PUT /progress/:id — upsert { position, duration, ... }.
 * DELETE /progress/:id — clear one item.
 */
app.get('/progress', (_req, res) => {
  const snap = progressStore.snapshot();
  res.json({
    ...snap,
    continueWatching: progressStore.listContinue(catalog),
  });
});

app.get('/progress/series/:seriesId', (req, res) => {
  const seriesId = req.params.seriesId;
  const cursor = progressStore.getSeries(seriesId);
  const episodes = progressStore.seriesEpisodeProgress(seriesId);
  const cont = progressStore
    .listContinue(catalog, { limit: 50 })
    .find((row) => row.seriesId === seriesId);
  res.json({ seriesId, cursor, episodes, continue: cont || null });
});

app.get('/progress/:id', (req, res) => {
  const entry = progressStore.get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'No progress for that id.' });
  res.json(entry);
});

app.put('/progress/:id', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const entry = progressStore.upsert(req.params.id, body);
  if (!entry) return res.status(400).json({ error: 'Nothing to save.' });
  res.json(entry);
});

app.delete('/progress/:id', (req, res) => {
  const ok = progressStore.remove(req.params.id);
  if (!ok) return res.status(404).json({ error: 'No progress for that id.' });
  res.json({ ok: true });
});

/**
 * GET /meta — compatibility shim (first movie, or first episode).
 */
app.get('/meta', (_req, res) => {
  const firstMovie = catalog.movies[0];
  const firstEpisode =
    catalog.series[0]?.seasons[0]?.episodes[0] || null;
  const item = firstMovie || firstEpisode;

  if (!item) {
    return res.json({
      video: null,
      subtitles: false,
      subtitleUrl: null,
      id: null,
      libraryUrl: '/library',
    });
  }

  res.json({
    id: item.id,
    video: path.basename(item.videoPath),
    subtitles: Boolean(item.subtitlePath && fs.existsSync(item.subtitlePath)),
    subtitleUrl: item.subtitlePath ? `/subtitles/${item.id}` : null,
    videoUrl: `/video/${item.id}`,
    libraryUrl: '/library',
  });
});

// ---------------------------------------------------------------------------
// 6. Listen ASAP (background boot continues after bind)
// ---------------------------------------------------------------------------

process.on('exit', () => {
  try {
    progressStore.flushSync();
  } catch {
    /* ignore */
  }
});

bootReady
  .catch((err) => {
    console.warn('Boot warning:', err.message || err);
  })
  .finally(() => {
    app.listen(PORT, () => {
      console.log(`VOD backend on http://localhost:${PORT}`);
      console.log(`Library: http://localhost:${PORT}/library`);
      console.log(`Movies: ${catalog.movies.length} · Series: ${catalog.series.length}`);
      if (catalog.movies.length === 0 && catalog.series.length === 0) {
        console.warn(
          'Warning: empty library. Add files under resources/Movies or resources/TV (see README).'
        );
      }
      console.log('Continuing subs / remux / posters in background…');
      runBackgroundBoot().catch((err) => {
        backgroundBoot = false;
        console.warn('Background boot failed:', err.message || err);
      });
    });
  });
