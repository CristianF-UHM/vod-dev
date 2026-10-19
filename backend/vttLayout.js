/**
 * Flatten messy ASS→VTT karaoke/sign dumps for HTML5 <track>.
 *
 * Native players stack every overlapping cue vertically (dozens of
 * one-syllable romaji lines). Simple rules:
 *   1. Merge identical overlapping cues
 *   2. Prefer real dialogue/signs (up to 3 lines)
 *   3. Drop karaoke "chips" when dialogue is already showing
 *   4. If only chips are active, join them into one horizontal line
 * A single long multi-line cue is left alone.
 */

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

function plainText(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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
      // keep internal blank? no — cue text may be multi-line non-empty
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
    const raw = textLines.join('\n').trim();
    if (!raw) continue;
    cues.push({
      start: parseTimestamp(tm[1]),
      end: parseTimestamp(tm[2]),
      text: raw,
      plain: plainText(raw),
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

module.exports = {
  flattenVtt,
};
