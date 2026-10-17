/**
 * One-shot: rename JJK episode files from a titles JSON.
 * Usage: node backend/renameJjkTitles.js [jsonPath]
 * Default: resources/jujutsu_kaisen_episodes_fixed.json
 *
 * Suffix is taken from the end of the filename only (e.g. .en.mp4, .subs.json)
 * so titles that contain periods ("No. 1") don't corrupt the rename.
 *
 * On Windows (case-insensitive FS), case-only renames go through a temp name.
 * Never deletes when from/to are the same path ignoring case.
 */
const fs = require('fs');
const path = require('path');

const resourcesDir = path.join(__dirname, '..', 'resources');
const root = path.join(resourcesDir, 'TV', 'Jujutsu Kaisen');
const jsonPath =
  process.argv[2] ||
  path.join(resourcesDir, 'jujutsu_kaisen_episodes_fixed.json');

const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
const episodes = Array.isArray(raw) ? raw : raw.episodes || [];
console.log('Using', path.relative(process.cwd(), jsonPath), `(${episodes.length} episodes)`);

function sanitize(title) {
  return String(title)
    .replace(/[<>:"/\\|?*]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function episodeInSeason(ep) {
  return ep.episode_in_season ?? ep.episode_number_in_season ?? ep.episode;
}

function samePathCi(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

/** Known terminal suffixes for our media + sidecar files. */
const SUFFIX_RE =
  /(\.(?:en|eng|ja|jpn|jp|es|spa|fr|fre|fra|de|ger|deu|ko|kor|zh|chi|zho|ar|ge|it|po|ru|sp|sub\d+|subs))?\.(mkv|mp4|webm|ogg|vtt|srt|json)$/i;

function fileSuffix(name) {
  const m = name.match(SUFFIX_RE);
  return m ? m[0] : null;
}

function renameSafe(from, to) {
  if (samePathCi(from, to)) {
    if (path.basename(from) === path.basename(to)) return 'skipped';
    // Case-only change on Windows: must bounce through a temp name
    const tmp = `${to}.__rename_tmp__`;
    fs.renameSync(from, tmp);
    fs.renameSync(tmp, to);
    return 'renamed';
  }
  if (fs.existsSync(to)) return 'dest-exists';
  fs.renameSync(from, to);
  return 'renamed';
}

const byKey = new Map();
for (const ep of episodes) {
  byKey.set(`${ep.season}:${episodeInSeason(ep)}`, sanitize(ep.title));
}

const seasons = [...new Set(episodes.map((e) => e.season))].sort((a, b) => a - b);

let renamed = 0;
let skipped = 0;
let removed = 0;

for (const season of seasons) {
  const dir = path.join(root, `Season ${pad(season)}`);
  if (!fs.existsSync(dir)) {
    console.log('missing', dir);
    continue;
  }

  for (const name of fs.readdirSync(dir)) {
    if (/\.partial\./i.test(name)) {
      try {
        fs.unlinkSync(path.join(dir, name));
        removed += 1;
        console.log('removed partial', name);
      } catch {
        /* ignore */
      }
    }
  }

  const files = fs.readdirSync(dir);
  const groups = new Map();

  for (const name of files) {
    const m = name.match(/S0?(\d+)E0?(\d+)/i);
    if (!m) continue;
    const s = Number(m[1]);
    const e = Number(m[2]);
    if (s !== season) continue;
    const key = `${s}:${e}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(name);
  }

  for (const [key, names] of groups) {
    const title = byKey.get(key);
    if (!title) {
      console.log('no title for', key);
      skipped += 1;
      continue;
    }

    const [s, e] = key.split(':').map(Number);
    const epCode = `S${pad(s)}E${pad(e)}`;
    const desiredBase = `Jujutsu Kaisen - ${epCode} - ${title}`;

    names.sort((a, b) => b.length - a.length);

    for (const name of names) {
      const suffix = fileSuffix(name);
      if (!suffix) {
        console.log('no suffix', name);
        skipped += 1;
        continue;
      }

      const newName = desiredBase + suffix;
      if (newName === name) {
        skipped += 1;
        continue;
      }

      const from = path.join(dir, name);
      const to = path.join(dir, newName);
      const result = renameSafe(from, to);

      if (result === 'renamed') {
        renamed += 1;
        console.log(`${name} → ${newName}`);
      } else if (result === 'dest-exists') {
        console.log('dest exists, skip', name);
        skipped += 1;
        continue;
      } else {
        skipped += 1;
        continue;
      }

      if (!newName.endsWith('.subs.json')) continue;

      try {
        const data = JSON.parse(fs.readFileSync(to, 'utf8'));
        let changed = false;
        const oldStem = path.basename(name, '.subs.json');

        if (typeof data.source === 'string') {
          const srcSuffix = fileSuffix(data.source) || '.mkv';
          const next = desiredBase + srcSuffix;
          if (next !== data.source) {
            data.source = next;
            changed = true;
          }
        }

        if (Array.isArray(data.tracks)) {
          for (const t of data.tracks) {
            if (!t.file) continue;
            const trackSuffix = fileSuffix(t.file);
            if (trackSuffix) {
              const nf = desiredBase + trackSuffix;
              if (nf !== t.file) {
                t.file = nf;
                changed = true;
              }
            } else if (String(t.file).startsWith(oldStem)) {
              t.file = desiredBase + String(t.file).slice(oldStem.length);
              changed = true;
            }
          }
        }

        if (changed) fs.writeFileSync(to, JSON.stringify(data, null, 2));
      } catch (err) {
        console.warn('manifest fix failed', newName, err.message);
      }
    }
  }
}

console.log(`Done. renamed=${renamed} skipped=${skipped} removed=${removed}`);
