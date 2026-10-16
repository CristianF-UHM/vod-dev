/**
 * VOD backend — Express media server
 *
 * Read top → bottom (same order the process runs):
 *   1. Imports & config
 *   2. Helpers (MIME + range stream)
 *   3. Boot hooks (organize → SRT→VTT → catalog → posters)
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
  isPathInside,
} = require('./library');
const { generateAllPosters } = require('./posters');

const PORT = 5000;
const RESOURCES_DIR = path.join(__dirname, '..', 'resources');
const POSTER_CACHE_DIR = path.join(RESOURCES_DIR, '.cache', 'posters');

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
// 3. Boot hooks — run once before we accept HTTP traffic
// ---------------------------------------------------------------------------
// Order matters: organize loose files first, then derive VTT/posters, then catalog.

const organized = organizeMedia(RESOURCES_DIR);
for (const item of organized.moved) {
  const subNote = item.subtitles.length ? ` (+ ${item.subtitles.join(', ')})` : '';
  console.log(`Organized (${item.type}): ${item.from} → ${item.to}${subNote}`);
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

const catalog = buildCatalog(RESOURCES_DIR);

// Posters are async; we kick them off and await before listen (see bottom).
const postersReady = generateAllPosters(catalog, POSTER_CACHE_DIR).then(({ generated, skipped: posterSkipped }) => {
  for (const p of generated) {
    const pct = p.fraction != null ? ` @ ${Math.round(p.fraction * 100)}%` : '';
    console.log(`Poster (${p.source})${pct}: ${p.id}`);
  }
  for (const p of posterSkipped) {
    console.log(`Poster cached (${p.source}): ${p.id}`);
  }
  return { generated, skipped: posterSkipped };
});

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
 */
app.get('/video/:id', (req, res) => {
  const item = getPlayable(catalog, req.params.id);
  if (!item || !assertUnderResources(item.videoPath)) {
    return res.status(404).json({
      error: 'No video found for that id. Check /library for available items.',
    });
  }
  streamVideo(item.videoPath, req, res);
});

/**
 * GET /subtitles/:id — WebVTT captions for a playable item.
 */
app.get('/subtitles/:id', (req, res) => {
  const item = getPlayable(catalog, req.params.id);
  if (!item || !item.subtitlePath || !assertUnderResources(item.subtitlePath)) {
    return res.status(404).json({
      error: 'No matching .vtt subtitle for that item.',
    });
  }

  res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  fs.createReadStream(item.subtitlePath).pipe(res);
});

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
      libraryUrl: 'http://localhost:5000/library',
    });
  }

  res.json({
    id: item.id,
    video: path.basename(item.videoPath),
    subtitles: Boolean(item.subtitlePath && fs.existsSync(item.subtitlePath)),
    subtitleUrl: item.subtitlePath
      ? `http://localhost:5000/subtitles/${item.id}`
      : null,
    videoUrl: `http://localhost:5000/video/${item.id}`,
    libraryUrl: 'http://localhost:5000/library',
  });
});

// ---------------------------------------------------------------------------
// 6. Listen (after posters settle so /poster is ready on first request)
// ---------------------------------------------------------------------------

postersReady
  .catch((err) => {
    console.warn('Poster generation warning:', err.message || err);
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
    });
  });
