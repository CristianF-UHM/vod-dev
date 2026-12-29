/**
 * Move finished playback files onto the 2 TB library.
 *
 * For each episode, move Title.even.mp4 when it exists, otherwise the plain
 * Title.mp4, plus matching subtitle sidecars. Originals (.mkv, .avi, .divx)
 * stay on this PC. A file already on the server is left untouched, and its
 * local copy stays too. Nothing already on the destination is deleted.
 *
 * TV/<Show>/episodes.json on this PC holds extracted titles. Edit a title
 * and run transfer again before that episode has moved; local files are
 * renamed to match. Files already on the server are not renamed.
 *
 *   npm run transfer
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { pipeline } = require('stream/promises');
const { createCliProgress, shownPercent, formatBytes } = require('./cliProgress');
const { parseEpisodeCodes, parseEpisodeTitle, displayShowTitle } = require('./library');
const { stripAudioLangSuffix, videoStem } = require('./extractSubs');
const {
  loadTagCatalog,
  writeTagCatalog,
  upsertTitle,
  folderTitleYear,
  findTitleRow,
} = require('./tags');

const DEST_ROOT = process.env.LUMEN_TRANSFER_DEST || '\\\\192.168.0.34\\media';
const LIBRARY_ROOTS = (
  process.env.LUMEN_TAG_LIBRARY_DIRS ||
  `${DEST_ROOT}${path.delimiter}\\\\192.168.0.34\\library`
)
  .split(path.delimiter)
  .map((root) => root.trim())
  .filter(Boolean);
const SSH_TARGET = process.env.LUMEN_SSH || 'cristian@192.168.0.34';
const REMOTE_TAGS = '/opt/vod/backend/title-tags.json';
const LOCAL_TAGS = path.join(__dirname, 'title-tags.json');

const SUFFIX_RE =
  /(\.(?:en|eng|ja|jpn|jp|es|spa|fr|fre|fra|de|ger|deu|ko|kor|zh|chi|zho))?(?:\.even)?(?:\.subs|\.sub\d+)?\.(mkv|mp4|webm|ogg|avi|divx|vtt|srt|json)$/i;

function resourcesDir() {
  if (process.env.RESOURCES_DIR) return path.resolve(process.env.RESOURCES_DIR);
  return path.join(__dirname, '..', 'resources');
}

function sanitizeTitle(title) {
  return String(title || '')
    .replace(/[<>:"/\\|?*]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function fileSuffix(name) {
  const match = String(name).match(SUFFIX_RE);
  return match ? match[0] : null;
}

function samePathCi(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

function renameSafe(from, to) {
  if (samePathCi(from, to)) {
    if (path.basename(from) === path.basename(to)) return 'skipped';
    const tmp = `${to}.__rename_tmp__`;
    fs.renameSync(from, tmp);
    fs.renameSync(tmp, to);
    return 'renamed';
  }
  if (fs.existsSync(to)) return 'dest-exists';
  fs.renameSync(from, to);
  return 'renamed';
}

function listChildDirs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => path.join(dir, entry.name));
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

function canonStem(name) {
  if (/\.subs\.json$/i.test(name)) return name.replace(/\.subs\.json$/i, '');
  const sub = name.match(/^(.*)\.sub\d+\.(?:vtt|srt)$/i);
  if (sub) return sub[1];
  const ext = path.extname(name);
  let stem = path.basename(name, ext).replace(/\.even$/i, '');
  stem = stripAudioLangSuffix(stem);
  return stem;
}

function isSidecar(name) {
  return (
    /\.subs\.json$/i.test(name) ||
    /\.sub\d+\.vtt$/i.test(name) ||
    /\.srt$/i.test(name) ||
    (/\.vtt$/i.test(name) && !/\.sub\d+\.vtt$/i.test(name))
  );
}

function isPlaybackMp4(name) {
  return /\.mp4$/i.test(name) && !/\.partial\./i.test(name);
}

function variantKey(name) {
  const stem = path.basename(name, path.extname(name)).replace(/\.even$/i, '');
  return stem.toLowerCase();
}

function rewriteSubsManifest(filePath, desiredBase) {
  if (!/\.subs\.json$/i.test(filePath)) return;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    let changed = false;
    if (typeof data.source === 'string') {
      const srcSuffix = fileSuffix(data.source) || '.mkv';
      const next = desiredBase + srcSuffix;
      if (next !== data.source) {
        data.source = next;
        changed = true;
      }
    }
    if (Array.isArray(data.tracks)) {
      for (const track of data.tracks) {
        if (!track.file) continue;
        const trackSuffix = fileSuffix(track.file);
        if (!trackSuffix) continue;
        const next = desiredBase + trackSuffix;
        if (next !== track.file) {
          track.file = next;
          changed = true;
        }
      }
    }
    if (changed) fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`);
  } catch (err) {
    console.warn(`Title manifest not updated: ${filePath} — ${err.message || err}`);
  }
}

/**
 * Keep saved titles. Rename local files when a saved title differs.
 * New episodes are added. Existing title strings are not replaced.
 */
function applyShowTitles(showDir) {
  const showTitle = path.basename(showDir);
  const jsonPath = path.join(showDir, 'episodes.json');
  let saved = [];
  if (fs.existsSync(jsonPath)) {
    const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    saved = Array.isArray(raw) ? raw : raw.episodes || [];
  }
  const byKey = new Map();
  for (const ep of saved) {
    if (ep == null || ep.season == null || ep.episode == null) continue;
    byKey.set(`${Number(ep.season)}:${Number(ep.episode)}`, {
      season: Number(ep.season),
      episode: Number(ep.episode),
      title: sanitizeTitle(ep.title),
    });
  }

  const groups = new Map();
  for (const filePath of walkFiles(showDir)) {
    if (path.basename(filePath).toLowerCase() === 'episodes.json') continue;
    const name = path.basename(filePath);
    const codes = parseEpisodeCodes(canonStem(name));
    if (!codes || codes.season == null || codes.episode == null) continue;
    const key = `${codes.season}:${codes.episode}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(filePath);
  }

  for (const [key, files] of groups) {
    const [season, episode] = key.split(':').map(Number);
    const sample = files.find((file) => isPlaybackMp4(path.basename(file))) || files[0];
    const extracted = sanitizeTitle(parseEpisodeTitle(videoStem(sample), showTitle));
    const row = byKey.get(key);
    const title = row && row.title ? row.title : extracted || 'Episode';
    if (!row) byKey.set(key, { season, episode, title });

    const desiredBase = `${showTitle} - S${pad(season)}E${pad(episode)} - ${title}`;
    const ordered = [...files].sort(
      (a, b) => path.basename(b).length - path.basename(a).length
    );
    for (const filePath of ordered) {
      const name = path.basename(filePath);
      const suffix = fileSuffix(name);
      if (!suffix) continue;
      const nextName = desiredBase + suffix;
      if (nextName === name) continue;
      const dest = path.join(path.dirname(filePath), nextName);
      const result = renameSafe(filePath, dest);
      if (result === 'renamed') {
        console.log(`Renamed: ${name} → ${nextName}`);
        rewriteSubsManifest(dest, desiredBase);
      } else if (result === 'dest-exists') {
        console.warn(`Rename skipped, destination exists: ${nextName}`);
      }
    }
  }

  const episodes = [...byKey.values()].sort((a, b) => a.season - b.season || a.episode - b.episode);
  if (episodes.length === 0) return;
  const body = { show: showTitle, episodes };
  fs.writeFileSync(jsonPath, `${JSON.stringify(body, null, 2)}\n`);
}

function filesByDir(root) {
  const byDir = new Map();
  for (const filePath of walkFiles(root)) {
    const dir = path.dirname(filePath);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(path.basename(filePath));
  }
  return byDir;
}

function jobsForLibrary(resourcesRoot) {
  const jobs = [];
  const skippedPartial = [];
  const roots = [path.join(resourcesRoot, 'TV'), path.join(resourcesRoot, 'Movies')];
  for (const root of roots) {
    for (const [dir, names] of filesByDir(root)) {
      const groups = new Map();
      for (const name of names) {
        if (name.toLowerCase() === 'episodes.json') continue;
        const key = canonStem(name).toLowerCase();
        if (!key) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(name);
      }
      for (const [key, groupNames] of groups) {
        if (groupNames.some((name) => /\.partial\./i.test(name))) {
          skippedPartial.push(path.join(dir, key));
          continue;
        }
        const variants = new Map();
        for (const name of groupNames) {
          if (!isPlaybackMp4(name)) continue;
          const variant = variantKey(name);
          const row = variants.get(variant) || { even: null, plain: null };
          if (/\.even\.mp4$/i.test(name)) row.even = name;
          else row.plain = name;
          variants.set(variant, row);
        }
        const playback = [];
        for (const row of variants.values()) {
          if (row.even) playback.push(row.even);
          else if (row.plain) playback.push(row.plain);
        }
        if (playback.length === 0) continue;
        const chosen = new Set(playback);
        for (const name of groupNames) {
          if (isSidecar(name)) chosen.add(name);
        }
        for (const name of chosen) jobs.push(path.join(dir, name));
      }
    }
  }
  return { jobs, skippedPartial };
}

function fileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

async function copyFileWithProgress(src, dest, onBytes) {
  const reader = fs.createReadStream(src);
  let written = 0;
  reader.on('data', (chunk) => {
    written += chunk.length;
    if (typeof onBytes === 'function') onBytes(written);
  });
  await pipeline(reader, fs.createWriteStream(dest));
}

async function moveNewFile(src, dest, onBytes) {
  if (fs.existsSync(dest)) return 'exists';
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    await copyFileWithProgress(src, dest, onBytes);
    const srcSize = fs.statSync(src).size;
    const destSize = fs.statSync(dest).size;
    if (srcSize !== destSize) {
      fs.unlinkSync(dest);
      throw new Error(`size mismatch (${srcSize} vs ${destSize})`);
    }
    fs.unlinkSync(src);
    return 'moved';
  } catch (err) {
    if (fs.existsSync(dest)) {
      try {
        const srcSize = fs.existsSync(src) ? fs.statSync(src).size : null;
        const destSize = fs.statSync(dest).size;
        if (srcSize == null || srcSize !== destSize) fs.unlinkSync(dest);
      } catch {
        /* leave the destination if we cannot tell what we wrote */
      }
    }
    throw err;
  }
}

function copyTitlesIfMissing(resourcesRoot, destRoot) {
  let copied = 0;
  const tvDir = path.join(resourcesRoot, 'TV');
  for (const showDir of listChildDirs(tvDir)) {
    const src = path.join(showDir, 'episodes.json');
    if (!fs.existsSync(src)) continue;
    const dest = path.join(destRoot, 'TV', path.basename(showDir), 'episodes.json');
    if (fs.existsSync(dest)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    copied += 1;
    console.log(`Titles added: TV\\${path.basename(showDir)}\\episodes.json`);
  }
  return copied;
}

function restartServer() {
  const result = spawnSync(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', SSH_TARGET, 'sudo', '-n', 'systemctl', 'restart', 'vod'],
    { stdio: 'inherit', windowsHide: true }
  );
  return result.status === 0;
}

function hasPlaybackMp4(dir) {
  return walkFiles(dir).some((filePath) => isPlaybackMp4(path.basename(filePath)));
}

function serverTitles() {
  const titles = [];
  const seen = new Set();
  for (const root of LIBRARY_ROOTS) {
    if (!fs.existsSync(root)) continue;
    for (const movieDir of listChildDirs(path.join(root, 'Movies'))) {
      if (!hasPlaybackMp4(movieDir)) continue;
      const folder = folderTitleYear(path.join(movieDir, 'title.mp4'));
      const key = `movie|${folder.title.toLowerCase().replace(/&/g, ' and ')}|${folder.year || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      titles.push({ kind: 'movie', title: folder.title, year: folder.year });
    }
    for (const showDir of listChildDirs(path.join(root, 'TV'))) {
      if (!hasPlaybackMp4(showDir)) continue;
      const title = displayShowTitle(path.basename(showDir));
      const key = `show|${title.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      titles.push({
        kind: 'show',
        title,
        year: null,
        altTitles: [path.basename(showDir)],
      });
    }
  }
  return titles;
}

function fetchServerTags(destPath) {
  const result = spawnSync(
    'scp',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', `${SSH_TARGET}:${REMOTE_TAGS}`, destPath],
    { stdio: 'inherit', windowsHide: true }
  );
  return result.status === 0;
}

function pushServerTags(srcPath) {
  const result = spawnSync(
    'scp',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', srcPath, `${SSH_TARGET}:${REMOTE_TAGS}`],
    { stdio: 'inherit', windowsHide: true }
  );
  return result.status === 0;
}

/** Add titles that are actually on the server, then copy that server file back here. */
function syncTagFiles() {
  const tmpServer = path.join(require('os').tmpdir(), `title-tags.server.${process.pid}.json`);
  const tmpOut = path.join(require('os').tmpdir(), `title-tags.next.${process.pid}.json`);
  try {
    if (!fetchServerTags(tmpServer)) {
      console.error('Could not read the server tag file.');
      return { ok: false, changed: false };
    }
    const serverCatalog = loadTagCatalog(tmpServer);
    const localCatalog = fs.existsSync(LOCAL_TAGS) ? loadTagCatalog(LOCAL_TAGS) : { tags: [], titles: [] };
    if (!serverCatalog.tags.length && localCatalog.tags.length) {
      serverCatalog.tags = localCatalog.tags;
    }

    let added = 0;
    for (const entry of serverTitles()) {
      const localHit = findTitleRow(localCatalog, entry);
      const preferred = localHit ? localHit.tags : [];
      if (upsertTitle(serverCatalog, entry, preferred)) {
        added += 1;
        console.log(`Tag title added: ${entry.title}${entry.year ? ` (${entry.year})` : ''}`);
      }
    }

    const before = JSON.stringify(loadTagCatalog(tmpServer));
    writeTagCatalog(serverCatalog, tmpOut);
    const after = JSON.stringify(loadTagCatalog(tmpOut));
    const changed = before !== after;
    if (changed) {
      if (!pushServerTags(tmpOut)) {
        console.error('Could not update the server tag file.');
        return { ok: false, changed: false };
      }
      console.log(`Server tag file updated (${added} new title${added === 1 ? '' : 's'}).`);
    } else {
      console.log('Server tag file already lists every title on the server.');
    }

    fs.copyFileSync(tmpOut, LOCAL_TAGS);
    console.log('Local tag file updated from the server copy.');
    return { ok: true, changed };
  } finally {
    for (const filePath of [tmpServer, tmpOut]) {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
  }
}

async function main() {
  const root = resourcesDir();
  const progress = createCliProgress();
  const restoreConsole = progress.hookConsole();
  try {
    console.log(`Transfer: ${root} → ${DEST_ROOT}`);
    if (!fs.existsSync(DEST_ROOT)) {
      console.error(`Transfer destination is not available: ${DEST_ROOT}`);
      return 1;
    }

    const showDirs = listChildDirs(path.join(root, 'TV'));
    for (let i = 0; i < showDirs.length; i += 1) {
      const showDir = showDirs[i];
      progress.update({
        text: `Transfer  titles  ${i + 1}/${showDirs.length}  ${path.basename(showDir)}`,
        key: `titles:${i + 1}`,
      });
      try {
        applyShowTitles(showDir);
      } catch (err) {
        console.error(`Titles failed for ${path.basename(showDir)}: ${err.message || err}`);
        return 1;
      }
    }

    const { jobs, skippedPartial } = jobsForLibrary(root);
    for (const filePath of skippedPartial) {
      console.warn(`Skipped, remux still in progress: ${path.relative(root, filePath)}`);
    }

    const sizes = jobs.map((src) => fileSize(src));
    const totalBytes = sizes.reduce((sum, size) => sum + size, 0);
    let bytesDone = 0;
    let filesDone = 0;
    let lastDraw = 0;

    function renderCopy(rel, currentBytes, force) {
      const now = Date.now();
      if (!force && now - lastDraw < 100) return;
      lastDraw = now;
      const fraction = totalBytes > 0 ? Math.min(1, (bytesDone + currentBytes) / totalBytes) : 1;
      const pct = shownPercent(fraction, filesDone >= jobs.length && currentBytes === 0);
      progress.update({
        text:
          `Transfer  ${pct}%  ${filesDone}/${jobs.length} files  ` +
          `${formatBytes(bytesDone + currentBytes)}/${formatBytes(totalBytes)}  ${rel || ''}`.trim(),
        key: `copy:${filesDone}:${pct}`,
      });
    }

    renderCopy('', 0, true);

    let moved = 0;
    let already = 0;
    let failed = 0;
    for (let i = 0; i < jobs.length; i += 1) {
      const src = jobs[i];
      const size = sizes[i];
      const rel = path.relative(root, src);
      const dest = path.join(DEST_ROOT, rel);
      renderCopy(rel, 0, true);
      try {
        const result = await moveNewFile(src, dest, (written) => renderCopy(rel, written, false));
        bytesDone += size;
        filesDone += 1;
        if (result === 'exists') {
          already += 1;
          console.log(`Already on server: ${rel}`);
        } else {
          moved += 1;
          console.log(`Moved: ${rel}`);
        }
      } catch (err) {
        failed += 1;
        filesDone += 1;
        bytesDone += size;
        console.error(`Move failed: ${rel} — ${err.message || err}`);
      }
      renderCopy(rel, 0, true);
    }

    copyTitlesIfMissing(root, DEST_ROOT);

    console.log(`Transfer: moved ${moved}, already on server ${already}, failed ${failed}`);
    progress.update({ text: 'Transfer  tag sync', key: 'tag-sync' });
    const tagSync = syncTagFiles();
    if (!tagSync.ok) {
      console.error('Tag file was not synced.');
      return 1;
    }
    if (failed > 0) {
      console.error('Server not restarted.');
      return 1;
    }
    if (moved === 0 && !tagSync.changed) {
      progress.finish('Nothing new to move.');
      return 0;
    }

    progress.update({ text: `Transfer  restart  ${SSH_TARGET}`, key: 'restart' });
    console.log(`Restarting vod on ${SSH_TARGET}`);
    if (!restartServer()) {
      console.error(
        `Files moved, but the server did not restart. Run: ssh ${SSH_TARGET} sudo systemctl restart vod`
      );
      return 1;
    }
    progress.finish('Server restarted.');
    return 0;
  } finally {
    progress.clear();
    restoreConsole();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
