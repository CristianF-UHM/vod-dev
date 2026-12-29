/**
 * Terminal progress for npm run prepare and npm run transfer.
 * Watch-progress storage stays in progress.js.
 */

const util = require('util');

function shownPercent(fraction, finished) {
  if (finished || fraction >= 1) return 100;
  if (!Number.isFinite(fraction) || fraction <= 0) return 0;
  return Math.max(0, Math.min(99, Math.floor(fraction * 100)));
}

function formatBytes(n) {
  const value = Number(n) || 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const digits = size >= 10 || unit === 0 ? 0 : 1;
  return `${size.toFixed(digits)} ${units[unit]}`;
}

function parseHms(hours, minutes, seconds) {
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

function createFfmpegProgressParser() {
  let buf = '';
  let durationSec = 0;
  let timeSec = 0;

  function snapshot() {
    const fraction = durationSec > 0 ? Math.min(1, timeSec / durationSec) : 0;
    return { durationSec, timeSec, fraction };
  }

  return {
    push(chunk) {
      buf += String(chunk);
      if (buf.length > 4000) buf = buf.slice(-2000);
      const duration = buf.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (duration) durationSec = parseHms(duration[1], duration[2], duration[3]);
      const times = [...buf.matchAll(/time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
      if (times.length) {
        const last = times[times.length - 1];
        timeSec = parseHms(last[1], last[2], last[3]);
      }
      return snapshot();
    },
    snapshot,
  };
}

function isFfmpegNoise(text) {
  return (
    /frame=\s*\d+/.test(text) ||
    /time=\s*\d+:\d+:\d+/.test(text) ||
    /Duration:\s*\d+:\d+:\d+/.test(text) ||
    /(?:^|[\r\n])\s*(?:Input #|Output #|Metadata:|Stream #|Chapter #|Side data:|Press \[q\])/.test(
      text
    ) ||
    /(?:^|[\r\n])\s*(?:major_brand|minor_version|compatible_brands|encoder\s*:|handler_name|vendor_id|title\s*:)/.test(
      text
    ) ||
    /UDTA parsing failed/.test(text) ||
    /Starting second pass/.test(text) ||
    /\bQavg:/.test(text) ||
    /\[(in|out|mp4|aac|libx264)[#\s@]/.test(text)
  );
}

function createCliProgress(opts = {}) {
  const stream = opts.stream || process.stdout;
  const isTty = Boolean(stream.isTTY);
  let lastStatus = '';
  let lastNonTtyKey = '';
  let drawing = false;

  function columns() {
    return Math.max(40, stream.columns || 80);
  }

  function clip(text) {
    const width = columns() - 1;
    if (text.length <= width) return text;
    return `${text.slice(0, Math.max(0, width - 1))}…`;
  }

  function clear() {
    if (isTty && drawing) {
      stream.write('\x1b[2K\r');
      drawing = false;
    }
  }

  function draw(text) {
    const line = clip(text);
    lastStatus = line;
    if (isTty) {
      stream.write(`\x1b[2K\r${line}`);
      drawing = true;
    }
  }

  function update(info = {}) {
    const text = String(info.text || '');
    if (!text) return;
    if (isTty) {
      draw(text);
      return;
    }
    const key = info.key != null ? String(info.key) : text;
    if (key === lastNonTtyKey) return;
    lastNonTtyKey = key;
    stream.write(`${text}\n`);
  }

  function writeLine(line, writer) {
    clear();
    writer(line);
    if (isTty && lastStatus) draw(lastStatus);
  }

  function hookConsole() {
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    console.log = (...args) => writeLine(util.format(...args), origLog);
    console.warn = (...args) => writeLine(util.format(...args), origWarn);
    console.error = (...args) => writeLine(util.format(...args), origError);
    return () => {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
    };
  }

  function finish(line) {
    clear();
    lastStatus = '';
    if (line) stream.write(`${line}\n`);
  }

  return {
    isTty,
    update,
    finish,
    hookConsole,
    clear,
  };
}

module.exports = {
  createCliProgress,
  createFfmpegProgressParser,
  shownPercent,
  formatBytes,
  isFfmpegNoise,
};
