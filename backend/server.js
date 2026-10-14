const express = require('express');
const fs = require('fs');
const path = require('path');
const cors = require('cors');

const PORT = 5000;
const RESOURCES_DIR = path.join(__dirname, '..', 'resources');

const CONTENT_TYPES = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ogg': 'video/ogg',
  '.mkv': 'video/x-matroska',
};

/** Prefer browser-friendly containers (mp4/webm) over mkv. */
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

const VIDEO_PATH = resolveVideoPath();

const app = express();

app.use(
  cors({
    origin: true,
    exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'],
  })
);

app.get('/video', (req, res) => {
  if (!VIDEO_PATH || !fs.existsSync(VIDEO_PATH)) {
    return res.status(404).json({
      error: 'No video found in /resources. Place an .mp4 (preferred) or other supported file there.',
    });
  }

  const { size: fileSize } = fs.statSync(VIDEO_PATH);
  const contentType = contentTypeFor(VIDEO_PATH);
  const range = req.headers.range;

  if (!range) {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
    });
    return fs.createReadStream(VIDEO_PATH).pipe(res);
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

  fs.createReadStream(VIDEO_PATH, { start, end }).pipe(res);
});

app.listen(PORT, () => {
  console.log(`VOD backend streaming on http://localhost:${PORT}/video`);
  if (VIDEO_PATH) {
    console.log(`Source: ${VIDEO_PATH}`);
    if (path.extname(VIDEO_PATH).toLowerCase() === '.mkv') {
      console.warn('Warning: .mkv often will not play in HTML5 <video>. Prefer .mp4 (H.264 + AAC).');
    }
  } else {
    console.warn('Warning: no video found in /resources');
  }
});
