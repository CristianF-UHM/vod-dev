/**
 * Flatten messy ASS→VTT karaoke/sign dumps for HTML5 <track>.
 *
 * ffmpeg leaves ASS override tags and vector drawings in the VTT
 * (e.g. `{*\frz18.734\fax-0.046}`, `m 67.2 235.2 l …`). Browsers show
 * those as literal numbers between letters.
 *
 * Pipeline:
 *   1. Strip ASS overrides / escapes; drop drawing-only cues
 *   2. Merge identical overlapping cues
 *   3. Prefer real dialogue/signs (up to 3 lines)
 *   4. Drop karaoke "chips" when dialogue is already showing
 *   5. If only chips are active, join them into one horizontal line
 *
 * Call sanitizeVttFile() at extract time so sidecars on disk are clean;
 * flattenVtt() remains the serve-time safety net.
 */

const fs = require('fs');

const MAX_LINES = 3;
const CHIP_MAX_CHARS = 14;
const CHIP_MAX_WORDS = 2;

function parseTimestamp(ts) {
  const parts = String(ts).trim().split(':');
  if (parts.length === 2) {
    return Number(parts[0]) * 60 + Number(parts[1]);
  }
  if (parts.length === 3) {
    return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
  }
  return 0;
}

function formatTimestamp(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const whole = Math.floor(s);
  const ms = Math.round((s - whole) * 1000);
  const mm = String(m).padStart(2, '0');
  const ss = `${String(whole).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  if (h > 0) return `${String(h).padStart(2, '0')}:${mm}:${ss}`;
  return `${mm}:${ss}`;
}

/** Remove ASS override blocks and control codes left in VTT text. */
function stripAssJunk(html) {
  return String(html || '')
    // {\an8}, {=106}, {*\frz18.734\fax-0.046}, {\c&H...&}, etc.
    .replace(/\{[^}]*\}/g, '')
    // Hard space / soft + hard line breaks
    .replace(/\\[hHnN]/g, ' ')
    // Orphan tags if braces were truncated
    .replace(/\\[a-zA-Z]+\d*(?:\.\d+)?(?:&H[0-9A-Fa-f]+&)?/g, '')
    .replace(/\\[a-zA-Z]+-?\d*(?:\.\d+)?/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

function plainText(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * ASS vector drawing payload (box/clip outlines). Looks like a stream of
 * coordinates — exactly the "lots of numbers" spam on Mob Psycho signs.
 */
function isAssDrawing(plain) {
  const t = String(plain || '').trim();
  if (!t) return true;
  if (!/^[mnlbspc]\s+[\d.-]+/i.test(t)) return false;
  // No real word of 3+ letters outside drawing command letters
  const words = t.replace(/[mnlbspc]/gi, ' ').match(/[a-z]{3,}/gi);
  return !words || words.length === 0;
}

function isChip(text) {
  const t = plainText(text);
  if (!t) return true;
  if (t.includes('\n')) return false;
  const words = t.split(/\s+/).filter(Boolean);
  return t.length <= CHIP_MAX_CHARS && words.length <= CHIP_MAX_WORDS;
}

function parseVttCues(vttText) {
  const text = String(vttText || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  const body = text.replace(/^WEBVTT[^\n]*\n/, '');
  const blocks = body.split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd()).filter((l, i, arr) => {
      return !(i === 0 && !l) || arr.length === 1;
    });
    if (!lines.length) continue;

    let timeLine = lines[0];
    let textLines = lines.slice(1);
    if (!/-->/.test(timeLine) && lines.length > 1 && /-->/.test(lines[1])) {
      timeLine = lines[1];
      textLines = lines.slice(2);
    }
    const tm = timeLine.match(
      /((?:\d{1,2}:)?\d{2}:\d{2}\.\d{3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}\.\d{3})/
    );
    if (!tm) continue;
    const raw = stripAssJunk(textLines.join('\n').trim());
    if (!raw) continue;
    const plain = plainText(raw);
    if (!plain || isAssDrawing(plain)) continue;
    cues.push({
      start: parseTimestamp(tm[1]),
      end: parseTimestamp(tm[2]),
      text: raw,
      plain,
    });
  }
  return cues.filter((c) => c.end > c.start && c.plain);
}

/** Merge exact-same text with overlapping/adjacent times. */
function coalesceIdentical(cues) {
  const byText = new Map();
  for (const c of cues) {
    const key = c.plain;
    const list = byText.get(key) || [];
    list.push({ ...c });
    byText.set(key, list);
  }

  const out = [];
  for (const list of byText.values()) {
    list.sort((a, b) => a.start - b.start || a.end - b.end);
    let cur = null;
    for (const c of list) {
      if (!cur) {
        cur = { ...c };
        continue;
      }
      // overlap or touch (within 40ms)
      if (c.start <= cur.end + 0.04) {
        cur.end = Math.max(cur.end, c.end);
        // prefer richer markup if longer
        if (c.text.length > cur.text.length) cur.text = c.text;
      } else {
        out.push(cur);
        cur = { ...c };
      }
    }
    if (cur) out.push(cur);
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

function layoutActive(active) {
  if (active.length <= 1) return active.map((c) => c.text);

  const blocks = [];
  const chips = [];
  const seen = new Set();
  for (const c of active) {
    if (seen.has(c.plain)) continue;
    seen.add(c.plain);
    if (isChip(c.text)) chips.push(c);
    else blocks.push(c);
  }

  // Prefer real dialogue/signs (longest first), max MAX_LINES.
  blocks.sort((a, b) => b.plain.length - a.plain.length);
  const lines = [];
  for (const b of blocks) {
    if (lines.length >= MAX_LINES) break;
    lines.push(b.text);
  }

  // Karaoke syllables only when nothing else is showing — join into one row.
  if (lines.length === 0 && chips.length) {
    chips.sort((a, b) => a.start - b.start || a.end - b.end);
    const joined = chips.map((c) => c.plain).join(' ');
    if (joined) lines.push(joined);
  }

  return lines.slice(0, MAX_LINES);
}

/**
 * Rebuild VTT so each timeline slice has ≤ MAX_LINES cues.
 */
function flattenVtt(vttText) {
  const raw = parseVttCues(vttText);
  if (raw.length === 0) return String(vttText || '');

  const cues = coalesceIdentical(raw);
  const times = new Set();
  for (const c of cues) {
    times.add(c.start);
    times.add(c.end);
  }
  const stamps = [...times].sort((a, b) => a - b);

  /** @type {{ start: number, end: number, lines: string[] }[]} */
  const segments = [];
  for (let i = 0; i < stamps.length - 1; i += 1) {
    const start = stamps[i];
    const end = stamps[i + 1];
    if (end - start < 0.02) continue;
    const mid = (start + end) / 2;
    const active = cues.filter((c) => c.start <= mid && c.end > mid);
    if (!active.length) continue;
    const lines = layoutActive(active);
    if (!lines.length) continue;

    const prev = segments[segments.length - 1];
    const same =
      prev &&
      prev.lines.length === lines.length &&
      prev.lines.every((l, idx) => l === lines[idx]);
    if (same && Math.abs(prev.end - start) < 0.05) {
      prev.end = end;
    } else {
      segments.push({ start, end, lines: [...lines] });
    }
  }

  const parts = ['WEBVTT', ''];
  for (const seg of segments) {
    parts.push(`${formatTimestamp(seg.start)} --> ${formatTimestamp(seg.end)}`);
    parts.push(seg.lines.join('\n'));
    parts.push('');
  }
  return parts.join('\n');
}

/** Heuristic: ffmpeg ASS→VTT left override tags or drawings in the file. */
function looksDirtyAssVtt(vttText) {
  const s = String(vttText || '');
  if (!s) return false;
  if (/\{[^}]*\\[a-zA-Z]/.test(s)) return true;
  if (/\{\*=/.test(s) || /\{=/.test(s)) return true;
  if (/\{\*/.test(s)) return true;
  // Vector drawing cue bodies
  if (/(?:^|\n)(?:<[^>]+>)*m\s+[\d.-]+\s+[\d.-]+/m.test(s)) return true;
  return false;
}

/**
 * Write a cleaned HTML5-safe VTT in place (strip ASS junk + flatten overlaps).
 * @returns {{ changed: boolean, path: string }}
 */
function sanitizeVttFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { changed: false, path: filePath };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) return { changed: false, path: filePath };

  // Always run flatten — cheap, and coalesces karaoke even when tags are gone.
  const cleaned = flattenVtt(raw);
  if (cleaned === raw) return { changed: false, path: filePath };

  const tmp = `${filePath}.sanitize-tmp`;
  fs.writeFileSync(tmp, cleaned, 'utf8');
  fs.renameSync(tmp, filePath);
  return { changed: true, path: filePath };
}

module.exports = {
  flattenVtt,
  stripAssJunk,
  isAssDrawing,
  looksDirtyAssVtt,
  sanitizeVttFile,
};
