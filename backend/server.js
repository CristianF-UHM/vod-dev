/**
 * VOD backend — Express media server
 *
 * Read top → bottom (same order the process runs):
 *   1. Imports & config
 *   2. Helpers (pick video / MIME type)
 *   3. Boot hooks (SRT→VTT, resolve paths)
 *   4. Middleware (CORS — runs before every route)
 *   5. Routes (/meta, /subtitles, /video)
 *   6. Listen
 */

// ---------------------------------------------------------------------------
// 1. Imports & config
// ---------------------------------------------------------------------------

const express = require('express');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const {
  convertAllSrtInDir,
  resolveSubtitleForVideo,
} = require('./srtToVtt');

const PORT = 5000;
const RESOURCES_DIR = path.join(__dirname, '..', 'resources');

/** Extension → Content-Type for /video responses. */
const CONTENT_TYPES = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ogg': 'video/ogg',
  '.mkv': 'video/x-matroska',
};

// ---------------------------------------------------------------------------
// 2. Helpers — media discovery (used at boot, not per-request)
// ---------------------------------------------------------------------------

/**
 * Scan /resources once and pick a video file.
 * Preference order favors browser-friendly containers over .mkv.
 */
function resolveVideoPath() {
  if (!fs.existsSync(RESOURCES_DIR)) return null;

  const files = fs.readdirSync(RESOURCES_DIR);
  const preferred = ['.mp4', '.webm', '.ogg', '.mkv'];

  for (const ext of preferred) {
    const match = files.find((name) => path.extname(name).toLowerCase() === ext);
    if (match) return path.join(RESOURCES_DIR, match);
  }

  return null;
}

function contentTypeFor(filePath) {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

// ---------------------------------------------------------------------------
// 3. Boot hooks — run once before we accept HTTP traffic
// ---------------------------------------------------------------------------
// Convert .srt → .vtt (browsers need WebVTT for <track>), then lock in
// which video + subtitle this process will serve until restart.

const { converted, skipped } = convertAllSrtInDir(RESOURCES_DIR);
for (const file of converted) {
  console.log(`Converted SRT → VTT: ${path.basename(file)}`);
}
for (const file of skipped) {
  console.log(`VTT up to date: ${path.basename(file)}`);
}

const VIDEO_PATH = resolveVideoPath();
const SUBTITLE_PATH = resolveSubtitleForVideo(RESOURCES_DIR, VIDEO_PATH);

// ---------------------------------------------------------------------------
// 4. App + middleware
// ---------------------------------------------------------------------------
// Middleware is registered with app.use(...) and runs BEFORE route handlers
// for every request. CORS lives here so /meta, /video, and /subtitles all
// get the same cross-origin headers without repeating them in each route.
//
// Why CORS: the Vue UI is on :5173 and this API is on :5000 — different
// origins. Without these headers the browser may block FE→BE calls.

const app = express();

app.use(
  cors({
    origin: true, // reflect the request Origin (fine for local prototype)
    exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'],
  })
);

// ---------------------------------------------------------------------------
// 5. Routes
// ---------------------------------------------------------------------------

/**
 * GET /meta — discovery for the frontend.
 * Small JSON so the UI knows whether to attach a <track>.
 */
app.get('/meta', (_req, res) => {
  res.json({
    video: VIDEO_PATH ? path.basename(VIDEO_PATH) : null,
    subtitles: Boolean(SUBTITLE_PATH && fs.existsSync(SUBTITLE_PATH)),
    subtitleUrl: SUBTITLE_PATH ? 'http://localhost:5000/subtitles' : null,
  });
});

/**
 * GET /subtitles — WebVTT captions for the matched video.
 * Content-Type must be text/vtt for HTML5 <track> to load cues.
 */
app.get('/subtitles', (req, res) => {
  if (!SUBTITLE_PATH || !fs.existsSync(SUBTITLE_PATH)) {
    return res.status(404).json({
      error: 'No matching .vtt subtitle for the current video in /resources.',
    });
  }

  res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  fs.createReadStream(SUBTITLE_PATH).pipe(res);
});

/**
 * GET /video — progressive download with HTTP Range support.
 *
 * No Range header  → 200 + full file stream
 * Range: bytes=a-b → 206 Partial Content + only that byte window
 *
 * Seeking in the player timeline depends on 206 responses.
 */
app.get('/video', (req, res) => {
  if (!VIDEO_PATH || !fs.existsSync(VIDEO_PATH)) {
    return res.status(404).json({
      error: 'No video found in /resources. Place an .mp4 (preferred) or other supported file there.',
    });
  }

  const { size: fileSize } = fs.statSync(VIDEO_PATH);
  const contentType = contentTypeFor(VIDEO_PATH);
  const range = req.headers.range;

  // --- Full file (no Range) ---
  if (!range) {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes', // advertise that ranged requests are OK
    });
    return fs.createReadStream(VIDEO_PATH).pipe(res);
  }

  // --- Parse Range: bytes=start-end (inclusive offsets) ---
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match) {
    res.setHeader('Content-Range', `bytes */${fileSize}`);
    return res.status(416).end(); // Range Not Satisfiable
  }

  let start = match[1] ? Number.parseInt(match[1], 10) : 0;
  let end = match[2] ? Number.parseInt(match[2], 10) : fileSize - 1;

  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
    res.setHeader('Content-Range', `bytes */${fileSize}`);
    return res.status(416).end();
  }

  end = Math.min(end, fileSize - 1);
  const chunkSize = end - start + 1;

  // --- Partial content ---
  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${end}/${fileSize}`,
    'Accept-Ranges': 'bytes',
    'Content-Length': chunkSize,
    'Content-Type': contentType,
  });

  // Only read the requested window from disk — do not load the whole file.
  fs.createReadStream(VIDEO_PATH, { start, end }).pipe(res);
});

// ---------------------------------------------------------------------------
// 6. Listen
// ---------------------------------------------------------------------------

app.listen(PORT, () => {
  console.log(`VOD backend streaming on http://localhost:${PORT}/video`);
  console.log(`Meta: http://localhost:${PORT}/meta`);
  if (VIDEO_PATH) {
    console.log(`Source: ${VIDEO_PATH}`);
    if (path.extname(VIDEO_PATH).toLowerCase() === '.mkv') {
      console.warn('Warning: .mkv often will not play in HTML5 <video>. Prefer .mp4 (H.264 + AAC).');
    }
  } else {
    console.warn('Warning: no video found in /resources');
  }
  if (SUBTITLE_PATH) {
    console.log(`Subtitles: ${SUBTITLE_PATH}`);
  } else {
    console.log('Subtitles: none matched');
  }
});
