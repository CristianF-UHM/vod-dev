/**
 * Copy backend/title-tags.json between this PC and the server.
 *
 * Edit the file on this PC, then push it. Pull first if the server copy
 * may have changed. Push replaces the server file and restarts vod.
 *
 *   npm run pull-tags
 *   npm run push-tags
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LOCAL_FILE = path.join(__dirname, 'title-tags.json');
const REMOTE_FILE = '/opt/vod/backend/title-tags.json';
const SSH_TARGET = process.env.LUMEN_SSH || 'cristian@192.168.0.34';
const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15'];

function run(command, args) {
  return spawnSync(command, args, { stdio: 'inherit', windowsHide: true });
}

function readTags(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const data = JSON.parse(raw);
  if (!data || !Array.isArray(data.tags) || !Array.isArray(data.titles)) {
    throw new Error(`${filePath} must contain tags and titles arrays`);
  }
  return raw;
}

function fetchServerCopy(destPath) {
  const result = run('scp', [...SSH_OPTS, `${SSH_TARGET}:${REMOTE_FILE}`, destPath]);
  return result.status === 0;
}

function restartServer() {
  const result = run('ssh', [
    ...SSH_OPTS,
    SSH_TARGET,
    'sudo',
    '-n',
    'systemctl',
    'restart',
    'vod',
  ]);
  return result.status === 0;
}

function pull() {
  const tmp = path.join(os.tmpdir(), `title-tags.server.${process.pid}.json`);
  try {
    if (!fetchServerCopy(tmp)) {
      console.error(`Could not copy ${SSH_TARGET}:${REMOTE_FILE}`);
      return 1;
    }
    readTags(tmp);
    fs.copyFileSync(tmp, LOCAL_FILE);
    console.log(`Pulled ${REMOTE_FILE} → ${LOCAL_FILE}`);
    return 0;
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

function push() {
  if (!fs.existsSync(LOCAL_FILE)) {
    console.error(`Missing local tag file: ${LOCAL_FILE}`);
    return 1;
  }
  readTags(LOCAL_FILE);

  const tmp = path.join(os.tmpdir(), `title-tags.server.${process.pid}.json`);
  try {
    if (!fetchServerCopy(tmp)) {
      console.error(`Could not read ${SSH_TARGET}:${REMOTE_FILE}`);
      return 1;
    }
    const local = fs.readFileSync(LOCAL_FILE);
    const server = fs.readFileSync(tmp);
    if (local.equals(server)) {
      console.log('Tag file already matches the server. Nothing to push.');
      return 0;
    }

    const backup = `${REMOTE_FILE}.bak`;
    const backupResult = run('ssh', [...SSH_OPTS, SSH_TARGET, 'cp', REMOTE_FILE, backup]);
    if (backupResult.status !== 0) {
      console.error('Could not back up the server tag file. Nothing pushed.');
      return 1;
    }

    const copyResult = run('scp', [...SSH_OPTS, LOCAL_FILE, `${SSH_TARGET}:${REMOTE_FILE}`]);
    if (copyResult.status !== 0) {
      console.error('Could not copy the tag file to the server.');
      return 1;
    }
    console.log(`Pushed ${LOCAL_FILE} → ${SSH_TARGET}:${REMOTE_FILE}`);
    console.log(`Server backup: ${backup}`);

    console.log(`Restarting vod on ${SSH_TARGET}`);
    if (!restartServer()) {
      console.error(
        `Tag file copied, but the server did not restart. Run: ssh ${SSH_TARGET} sudo systemctl restart vod`
      );
      return 1;
    }
    console.log('Server restarted.');
    return 0;
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

function main() {
  const action = process.argv[2];
  if (action === 'pull') return pull();
  if (action === 'push') return push();
  console.error('Usage: node tagsSync.js pull|push');
  return 1;
}

try {
  process.exit(main());
} catch (err) {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
}
