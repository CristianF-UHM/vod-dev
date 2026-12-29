/**
 * Remove local workshop files that are already on the server.
 *
 * Transfer moves Title.even.mp4 and the subtitle sidecars, and leaves the
 * original .mkv / .avi / .divx on this PC. Prepare remuxes that original
 * again when the local playback MP4 is gone. Clean deletes those local
 * leftovers only when the matching playback file is already on a server
 * library. It never deletes anything on the server.
 *
 *   npm run clean
 *   npm run clean -- --dry-run
 */

const fs = require('fs');
const path = require('path');
const { stripAudioLangSuffix } = require('./extractSubs');

const DEFAULT_SERVER_ROOTS = ['\\\\192.168.0.34\\media', '\\\\192.168.0.34\\library'];
const MIN_PLAYBACK_BYTES = 40 * 1024 * 1024;
const ORIGINAL_EXTS = new Set(['.mkv', '.avi', '.divx']);

function resourcesDir() {
  if (process.env.RESOURCES_DIR) return path.resolve(process.env.RESOURCES_DIR);
  return path.join(__dirname, '..', 'resources');
}

function serverRoots() {
  if (process.env.LUMEN_LIBRARY_DIRS) {
    return process.env.LUMEN_LIBRARY_DIRS.split(path.delimiter)
      .map((root) => root.trim())
      .filter(Boolean);
  }
  if (process.env.LUMEN_TRANSFER_DEST) {
    return [process.env.LUMEN_TRANSFER_DEST, DEFAULT_SERVER_ROOTS[1]];
  }
  return DEFAULT_SERVER_ROOTS;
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
  const cleaned = String(name).replace(/\.partial(?=\.[^.]+$)/i, '');
  if (/\.subs\.json$/i.test(cleaned)) return cleaned.replace(/\.subs\.json$/i, '');
  const sub = cleaned.match(/^(.*)\.sub\d+\.(?:vtt|srt)$/i);
  if (sub) return sub[1];
  const ext = path.extname(cleaned);
  let stem = path.basename(cleaned, ext).replace(/\.even$/i, '');
  stem = stripAudioLangSuffix(stem);
  return stem;
}

function isPartial(name) {
  return /\.partial\./i.test(name);
}

function isPlaybackMp4(name) {
  return /\.mp4$/i.test(name) && !isPartial(name);
}

function isOriginal(name) {
  return ORIGINAL_EXTS.has(path.extname(name).toLowerCase());
}

function isSidecar(name) {
  return (
    /\.subs\.json$/i.test(name) ||
    /\.sub\d+\.vtt$/i.test(name) ||
    /\.srt$/i.test(name) ||
    (/\.vtt$/i.test(name) && !/\.sub\d+\.vtt$/i.test(name))
  );
}

function isCleanable(name) {
  if (name.toLowerCase() === 'episodes.json') return false;
  return isOriginal(name) || isPlaybackMp4(name) || isPartial(name) || isSidecar(name);
}

function fileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function listServerFiles(relDir, roots) {
  const names = [];
  for (const root of roots) {
    const dir = path.join(root, relDir);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      names.push({ root, dir, name: entry.name, path: path.join(dir, entry.name) });
    }
  }
  return names;
}

function serverPlaybackFor(stem, serverFiles) {
  const key = stem.toLowerCase();
  return serverFiles.filter((file) => {
    if (!isPlaybackMp4(file.name)) return false;
    if (canonStem(file.name).toLowerCase() !== key) return false;
    return fileSize(file.path) >= MIN_PLAYBACK_BYTES;
  });
}

function localPlaybackReadyOnServer(localNames, dir, serverFiles) {
  const localPlayback = localNames.filter(isPlaybackMp4);
  if (localPlayback.length === 0) return true;
  return localPlayback.every((name) => {
    const localSize = fileSize(path.join(dir, name));
    return serverFiles.some(
      (file) => file.name.toLowerCase() === name.toLowerCase() && fileSize(file.path) === localSize
    );
  });
}

function groupsInDir(dir, names) {
  const groups = new Map();
  for (const name of names) {
    if (!isCleanable(name)) continue;
    const key = canonStem(name).toLowerCase();
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(name);
  }
  return groups;
}

function removeEmptyDirs(root) {
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    removeEmptyDirs(path.join(root, entry.name));
  }
  if (root === path.dirname(root)) return;
  const left = fs.readdirSync(root);
  if (left.length === 0) fs.rmdirSync(root);
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  const root = resourcesDir();
  const roots = serverRoots();
  console.log(`Clean: ${root}`);
  console.log(`Server libraries: ${roots.join(', ')}`);
  if (dryRun) console.log('Dry run: no files will be deleted.');

  const missingRoots = roots.filter((serverRoot) => !fs.existsSync(serverRoot));
  if (missingRoots.length === roots.length) {
    console.error('No server library is available. Nothing deleted.');
    return 1;
  }
  for (const serverRoot of missingRoots) {
    console.warn(`Server library not available: ${serverRoot}`);
  }

  const localRoots = [path.join(root, 'Movies'), path.join(root, 'TV')];
  const byDir = new Map();
  for (const localRoot of localRoots) {
    for (const filePath of walkFiles(localRoot)) {
      const dir = path.dirname(filePath);
      if (!byDir.has(dir)) byDir.set(dir, []);
      byDir.get(dir).push(path.basename(filePath));
    }
  }

  let deleted = 0;
  let kept = 0;
  let failed = 0;

  for (const [dir, names] of byDir) {
    const relDir = path.relative(root, dir);
    const serverFiles = listServerFiles(relDir, roots);
    for (const [stem, groupNames] of groupsInDir(dir, names)) {
      const playback = serverPlaybackFor(stem, serverFiles);
      const localReady = localPlaybackReadyOnServer(groupNames, dir, serverFiles);
      if (playback.length === 0 || !localReady) {
        kept += 1;
        const reason =
          playback.length === 0
            ? 'server has no finished playback file'
            : 'local playback file is not on the server yet';
        console.log(`Kept: ${path.join(relDir, stem)} (${reason})`);
        continue;
      }

      for (const name of groupNames) {
        const filePath = path.join(dir, name);
        const rel = path.relative(root, filePath);
        if (dryRun) {
          console.log(`Would delete: ${rel}`);
          deleted += 1;
          continue;
        }
        try {
          fs.unlinkSync(filePath);
          console.log(`Deleted: ${rel}`);
          deleted += 1;
        } catch (err) {
          failed += 1;
          console.error(`Delete failed: ${rel} — ${err.message || err}`);
        }
      }
    }
  }

  if (!dryRun) {
    for (const localRoot of localRoots) removeEmptyDirs(localRoot);
  }

  console.log(
    `Clean: ${dryRun ? 'would delete' : 'deleted'} ${deleted} file(s), kept ${kept} title(s), failed ${failed}`
  );
  return failed > 0 ? 1 : 0;
}

if (require.main === module) {
  try {
    process.exit(main());
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  }
}

module.exports = { main };
