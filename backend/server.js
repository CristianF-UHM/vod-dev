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
  buildLibraryCatalog,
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
const { generateAllPosters, ensurePoster, attachCachedPosters } = require('./posters');
const { createRemuxQueue, listRemuxSources } = require('./remux');
const { levelPlaybackFiles } = require('./levelVolume');
const { ensureSubtitlesForVideo, ensureSubtitlesInDir } = require('./extractSubs');
const { createProgressStore } = require('./progress');
const { flattenVtt } = require('./vttLayout');
const access = require('./access');

const PORT = Number(process.env.PORT) || 5000;
const HOST = process.env.HOST || '0.0.0.0';
/** stream: organize and serve. This PC leaves the variable unset and keeps the full boot. */
const STREAM_ROLE = process.env.LUMEN_ROLE === 'stream';
/**
 * One library on this PC. On the server, LUMEN_LIBRARY_DIRS is a list
 * (Linux `:` separator): the Samsung library and the 2 TB media folder.
 * Anything outside those folders, including /mnt/library/files, is never scanned.
 */
function libraryRootsFromEnv() {
  const listed = process.env.LUMEN_LIBRARY_DIRS;
  if (listed && listed.trim()) {
    return listed
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => path.resolve(entry));
  }
  if (process.env.RESOURCES_DIR) return [path.resolve(process.env.RESOURCES_DIR)];
  return [path.join(__dirname, '..', 'resources')];
}

const LIBRARY_ROOTS = libraryRootsFromEnv();
const RESOURCES_DIR = LIBRARY_ROOTS[0];
const FRONTEND_DIST = path.join(__dirname, '..', 'frontend', 'dist');
const POSTER_CACHE_DIR = path.join(RESOURCES_DIR, '.cache', 'posters');
const PROGRESS_FILE = path.join(RESOURCES_DIR, '.cache', 'progress.json');
const progressStore = createProgressStore(PROGRESS_FILE);

/** Extension → Content-Type for /video responses. */
const CONTENT_TYPES = {
  '.mp4': 'video/mp4',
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
  if (!absPath || !fs.existsSync(absPath)) return false;
  return LIBRARY_ROOTS.some((root) => isPathInside(root, absPath));
}

function rebuildCatalog() {
  catalog = buildLibraryCatalog(LIBRARY_ROOTS);
  return catalog;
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
    rebuildCatalog();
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
  for (const root of LIBRARY_ROOTS) {
    const organized = organizeMedia(root);
    for (const item of organized.moved) {
      const subNote = item.subtitles.length ? ` (+ ${item.subtitles.join(', ')})` : '';
      const mergeNote = item.mergedInto ? ` [merged → ${item.mergedInto}]` : '';
      console.log(`Organized (${item.type}): ${item.from} → ${item.to}${subNote}${mergeNote}`);
    }
    for (const item of organized.skipped) {
      console.log(`Organize skipped: ${item.file} (${item.reason})`);
    }

    const { converted, skipped } = convertAllSrtInDir(root);
    for (const file of converted) {
      console.log(`Converted SRT → VTT: ${path.relative(root, file)}`);
    }
    for (const file of skipped) {
      console.log(`VTT up to date: ${path.relative(root, file)}`);
    }
  }

  rebuildCatalog();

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

/** Runs after listen — does not block the first page load. */
async function runBackgroundBoot() {
  if (STREAM_ROLE) {
    try {
      await generateAllPosters(catalog, POSTER_CACHE_DIR);
    } catch (err) {
      console.warn('Poster generation warning:', err.message || err);
    }
    rebuildCatalog();
    attachCachedPosters(catalog, POSTER_CACHE_DIR);
    backgroundBoot = false;
    catalog.lastUpdated = Date.now();
    console.log('Background boot finished (stream: cached posters, no remux or even volume).');
    return;
  }

  try {
    const subSummary = await ensureSubtitlesInDir(RESOURCES_DIR, { concurrency: 2 });
    console.log(
      `Subs ladder: checked ${subSummary.checked}, extracted ${subSummary.extractedFiles} file(s), ` +
        `image-only ${subSummary.imageOnly}, none ${subSummary.none}`
    );
    // Refresh CC / audio badges now that sidecars exist
    rebuildCatalog();
  } catch (err) {
    console.warn(`Subs ladder warning: ${err.message || err}`);
  }

  try {
    const remuxEnqueued = await remuxQueue.enqueueMissingMp4s(RESOURCES_DIR, listRemuxSources);
    if (remuxEnqueued > 0) {
      console.log(
        `Remux queue: ${remuxEnqueued} video(s) pending → per-language MP4(s) (keeping originals)`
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
  }

  try {
    await remuxQueue.whenIdle();
    const volume = await levelPlaybackFiles(RESOURCES_DIR, {
      onReplaced() {
        rebuildCatalog();
        attachCachedPosters(catalog, POSTER_CACHE_DIR);
      },
    });
    if (!volume.missingTool) {
      console.log(
        `Even volume: leveled ${volume.leveled}, failed ${volume.failed}, already done ${volume.skipped}`
      );
    }
    rebuildCatalog();
    attachCachedPosters(catalog, POSTER_CACHE_DIR);
  } catch (err) {
    console.warn(`Even volume warning: ${err.message || err}`);
  } finally {
    backgroundBoot = false;
    catalog.lastUpdated = Date.now();
    console.log('Background boot finished (subs / remux queue / posters / even volume).');
  }
}

// ---------------------------------------------------------------------------
// 4. App + middleware
// ---------------------------------------------------------------------------

const app = express();

app.use(
  cors({
    origin: true,
    credentials: true,
    exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'],
  })
);
app.use(express.json({ limit: '64kb' }));
app.use(access.touchFromRequest);

function libraryPayload(req) {
  const index = libraryIndex(catalog);
  if (access.isFullMode(req)) return index;
  const movies = index.movies.filter((movie) => movie.audience === 'family');
  const series = index.series.filter((show) => show.audience === 'family');
  const tags = index.tags.filter(
    (tag) =>
      movies.some((movie) => (movie.tags || []).includes(tag.id)) ||
      series.some((show) => (show.tags || []).includes(tag.id))
  );
  return { movies, series, tags };
}

function firstVisiblePlayable(req) {
  const movies = access.isFullMode(req)
    ? catalog.movies
    : catalog.movies.filter((movie) => movie.audience === 'family');
  if (movies[0]) return movies[0];
  const shows = access.isFullMode(req)
    ? catalog.series
    : catalog.series.filter((show) => show.audience === 'family');
  return shows[0]?.seasons[0]?.episodes[0] || null;
}

function progressAllowed(req, id) {
  const item = catalog.byId.get(id);
  if (!item) return true;
  return access.canAccess(req, item);
}

// ---------------------------------------------------------------------------
// 5. Routes
// ---------------------------------------------------------------------------

/**
 * GET /library — full catalog summaries for the library home, including tags.
 */
app.get('/access/status', access.status);
app.post('/access/unlock', access.unlock);
app.post('/access/lock', access.lock);

app.get('/library', (req, res) => {
  res.json(libraryPayload(req));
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
  if (!item || item.type !== 'movie' || !access.canAccess(req, item)) {
    return res.status(404).json({ error: 'Movie not found.' });
  }
  res.json(publicMovie(item));
});

/**
 * GET /library/series/:id — series detail with seasons/episodes.
 */
app.get('/library/series/:id', (req, res) => {
  const item = catalog.byId.get(req.params.id);
  if (!item || item.type !== 'series' || !access.canAccess(req, item)) {
    return res.status(404).json({ error: 'Series not found.' });
  }
  res.json(publicSeriesDetail(item));
});

/**
 * GET /library/items/:id — movie or episode (for the watch page).
 */
app.get('/library/items/:id', (req, res) => {
  const raw = getPlayable(catalog, req.params.id);
  const item = publicPlayable(catalog, req.params.id);
  if (!raw || !item || !access.canAccess(req, raw)) {
    return res.status(404).json({ error: 'Item not found.' });
  }
  res.json(item);
});

/**
 * GET /video/:id — progressive download with HTTP Range support.
 * Optional ?audio=en|ja selects a per-language MP4 copy.
 * Optional ?even=1 plays the English .even.mp4 sibling when it exists.
 */
app.get('/video/:id', (req, res) => {
  const item = getPlayable(catalog, req.params.id);
  const filePath = resolvePlayablePath(item, req.query.audio, req.query.even);
  if (!item || !access.canAccess(req, item) || !assertUnderResources(filePath)) {
    return res.status(404).json({
      error: 'No video found for that id. Check /library for available items.',
    });
  }
  streamVideo(filePath, req, res);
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
  if (!item || !access.canAccess(req, item) || !assertUnderResources(filePath)) {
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
  if (!item || !access.canAccess(req, item) || !item.posterPath || !assertUnderResources(item.posterPath)) {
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
app.get('/progress', (req, res) => {
  const snap = progressStore.snapshot();
  const continueWatching = progressStore
    .listContinue(catalog)
    .filter((row) => progressAllowed(req, row.id));
  if (access.isFullMode(req)) {
    return res.json({ ...snap, continueWatching });
  }
  const items = {};
  for (const [id, entry] of Object.entries(snap.items || {})) {
    if (progressAllowed(req, id)) items[id] = entry;
  }
  const series = {};
  for (const [seriesId, cursor] of Object.entries(snap.series || {})) {
    if (progressAllowed(req, seriesId)) series[seriesId] = cursor;
  }
  res.json({ ...snap, items, series, continueWatching });
});

app.get('/progress/series/:seriesId', (req, res) => {
  const seriesId = req.params.seriesId;
  const show = catalog.byId.get(seriesId);
  if (show && (show.type !== 'series' || !access.canAccess(req, show))) {
    return res.status(404).json({ error: 'Series not found.' });
  }
  const cursor = progressStore.getSeries(seriesId);
  const episodes = progressStore.seriesEpisodeProgress(seriesId);
  const cont = progressStore
    .listContinue(catalog, { limit: 50 })
    .find((row) => row.seriesId === seriesId);
  res.json({ seriesId, cursor, episodes, continue: cont || null });
});

app.get('/progress/:id', (req, res) => {
  if (!progressAllowed(req, req.params.id)) {
    return res.status(404).json({ error: 'No progress for that id.' });
  }
  const entry = progressStore.get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'No progress for that id.' });
  res.json(entry);
});

app.put('/progress/:id', (req, res) => {
  if (!progressAllowed(req, req.params.id)) {
    return res.status(404).json({ error: 'No progress for that id.' });
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const entry = progressStore.upsert(req.params.id, body);
  if (!entry) return res.status(400).json({ error: 'Nothing to save.' });
  res.json(entry);
});

app.delete('/progress/:id', (req, res) => {
  if (!progressAllowed(req, req.params.id)) {
    return res.status(404).json({ error: 'No progress for that id.' });
  }
  const ok = progressStore.remove(req.params.id);
  if (!ok) return res.status(404).json({ error: 'No progress for that id.' });
  res.json({ ok: true });
});

/**
 * GET /meta — compatibility shim (first movie, or first episode).
 */
app.get('/meta', (req, res) => {
  const item = firstVisiblePlayable(req);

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

// Production UI. Dev keeps using Vite and never builds frontend/dist.
const distIndex = path.join(FRONTEND_DIST, 'index.html');
if (fs.existsSync(distIndex)) {
  app.use(express.static(FRONTEND_DIST));
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    res.sendFile(distIndex);
  });
}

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
    app.listen(PORT, HOST, () => {
      console.log(`VOD backend on http://${HOST}:${PORT}`);
      console.log(`Library: http://${HOST}:${PORT}/library`);
      console.log(`Libraries: ${LIBRARY_ROOTS.join(', ')}`);
      console.log(`Movies: ${catalog.movies.length} · Series: ${catalog.series.length}`);
      if (catalog.movies.length === 0 && catalog.series.length === 0) {
        console.warn(
          'Warning: empty library. Add files under resources/Movies or resources/TV (see README).'
        );
      }
      console.log(
        STREAM_ROLE
          ? 'Continuing cached posters in background (stream role)…'
          : 'Continuing subs / remux / posters in background…'
      );
      runBackgroundBoot().catch((err) => {
        backgroundBoot = false;
        console.warn('Background boot failed:', err.message || err);
      });
    });
  });
