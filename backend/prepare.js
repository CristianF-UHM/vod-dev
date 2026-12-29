/**
 * Prepare inbox media without starting the server.
 *
 * Same file work as a full boot on this PC: organize, SRT→VTT, subtitle
 * extract, remux, then even volume. No listen, no posters. The process
 * exits when the queue is done.
 *
 *   npm run prepare
 */

const path = require('path');
const { organizeMedia } = require('./organize');
const { convertAllSrtInDir } = require('./srtToVtt');
const { createRemuxQueue, listRemuxSources } = require('./remux');
const { levelPlaybackFiles } = require('./levelVolume');
const { ensureSubtitlesForVideo, ensureSubtitlesInDir } = require('./extractSubs');
const {
  createCliProgress,
  createFfmpegProgressParser,
  shownPercent,
  isFfmpegNoise,
} = require('./cliProgress');

const STAGE_WEIGHTS = {
  organize: 1,
  srt: 1,
  subs: 8,
  remux: 45,
  even: 45,
};

function resourcesDir() {
  if (process.env.RESOURCES_DIR) return path.resolve(process.env.RESOURCES_DIR);
  return path.join(__dirname, '..', 'resources');
}

function shortPath(root, filePath) {
  if (!filePath) return '';
  const rel = path.relative(root, filePath);
  return rel && !rel.startsWith('..') ? rel : path.basename(filePath);
}

async function main() {
  const root = resourcesDir();
  const progress = createCliProgress();
  const restoreConsole = progress.hookConsole();
  const stageFraction = { organize: 0, srt: 0, subs: 0, remux: 0, even: 0 };
  const stageUsed = { organize: true, srt: true, subs: true, remux: true, even: true };
  let stageLabel = 'organize';
  let stageDone = 0;
  let stageTotal = 0;
  let stageDetail = '';
  let stagePctFraction = 0;
  let evenFileFraction = 0;

  function overallFraction() {
    let weight = 0;
    let acc = 0;
    for (const name of Object.keys(STAGE_WEIGHTS)) {
      if (!stageUsed[name]) continue;
      weight += STAGE_WEIGHTS[name];
      acc += STAGE_WEIGHTS[name] * stageFraction[name];
    }
    return weight > 0 ? acc / weight : 1;
  }

  function render(finished) {
    const overall = shownPercent(overallFraction(), finished);
    const stagePct = shownPercent(stagePctFraction, finished || stagePctFraction >= 1);
    const count =
      stageTotal > 0 ? `  ${Math.min(Math.floor(stageDone), stageTotal)}/${stageTotal}  ${stagePct}%` : '';
    const detail = stageDetail ? `  ${stageDetail}` : '';
    progress.update({
      text: `Prepare  ${overall}%  ${stageLabel}${count}${detail}`,
      key: `${stageLabel}:${Math.floor(stageDone)}:${stageTotal}:${overall}:${stagePct}`,
    });
  }

  function setStage(label, done, total, detail, fraction) {
    stageLabel = label;
    stageDone = done;
    stageTotal = total;
    stageDetail = detail || '';
    stagePctFraction = fraction;
    if (label === 'organize') stageFraction.organize = fraction;
    else if (label === 'srt') stageFraction.srt = fraction;
    else if (label === 'subs') stageFraction.subs = fraction;
    else if (label === 'even volume') stageFraction.even = fraction;
    else if (label !== 'remux-plan') stageFraction.remux = fraction;
    render(false);
  }

  try {
    console.log(`Prepare: ${root}`);
    setStage('organize', 0, 0, '', 0);

    const organized = organizeMedia(root);
    for (const item of organized.moved) {
      const subNote = item.subtitles.length ? ` (+ ${item.subtitles.join(', ')})` : '';
      const mergeNote = item.mergedInto ? ` [merged → ${item.mergedInto}]` : '';
      console.log(`Organized (${item.type}): ${item.from} → ${item.to}${subNote}${mergeNote}`);
    }
    for (const item of organized.skipped) {
      console.log(`Organize skipped: ${item.file} (${item.reason})`);
    }
    setStage('organize', 1, 1, '', 1);

    setStage('srt', 0, 0, '', 0);
    const { converted, skipped } = convertAllSrtInDir(root);
    for (const file of converted) {
      console.log(`Converted SRT → VTT: ${path.relative(root, file)}`);
    }
    for (const file of skipped) {
      console.log(`VTT up to date: ${path.relative(root, file)}`);
    }
    setStage('srt', 1, 1, '', 1);

    const subSummary = await ensureSubtitlesInDir(root, {
      concurrency: 2,
      onProgress: ({ done, total, videoPath }) => {
        if (total === 0) stageUsed.subs = false;
        const fraction = total > 0 ? done / total : 1;
        setStage('subs', done, total, shortPath(root, videoPath), fraction);
      },
    });
    if (subSummary.checked === 0) stageUsed.subs = false;
    stageFraction.subs = 1;
    console.log(
      `Subs ladder: checked ${subSummary.checked}, extracted ${subSummary.extractedFiles} file(s), ` +
        `image-only ${subSummary.imageOnly}, none ${subSummary.none}`
    );

    let remuxTotal = 0;
    let planning = true;
    const remuxQueue = createRemuxQueue({
      concurrency: 2,
      onFileReady: async ({ mkvPath }) => {
        try {
          const subResult = await ensureSubtitlesForVideo(mkvPath);
          if (subResult.imageOnly) {
            console.log(`Subs image-only after remux (need SRT): ${path.relative(root, mkvPath)}`);
          }
        } catch (err) {
          console.warn(`Subs ladder after remux failed: ${err.message || err}`);
        }
        console.log(`Remux ready: ${path.relative(root, mkvPath)}`);
      },
      onError: ({ mkvPath, phase, error }) => {
        console.warn(`Remux ${phase} failed: ${path.relative(root, mkvPath)} — ${error.message || error}`);
      },
    });

    function renderRemux(snap, plan) {
      const finished = (snap.done || 0) + (snap.failed || 0);
      const units = finished + (snap.activeFraction || 0);
      const total = remuxTotal;
      const fraction = total > 0 ? Math.min(1, units / total) : planning ? 0 : 1;
      const current = (snap.activeFiles && snap.activeFiles[0]) || (plan && shortPath(root, plan.mkvPath)) || '';
      if (planning && plan) {
        stageFraction.remux = fraction;
        setStage(
          'remux-plan',
          plan.checked,
          plan.total,
          current,
          plan.total > 0 ? plan.checked / plan.total : 1
        );
        return;
      }
      setStage('remux', units, total, current, total > 0 ? fraction : 1);
    }

    const remuxEnqueued = await remuxQueue.enqueueMissingMp4s(root, listRemuxSources, {
      onPlanProgress: (plan) => renderRemux(remuxQueue.status(), plan),
    });
    planning = false;
    remuxTotal = remuxEnqueued;
    if (remuxEnqueued === 0) {
      stageUsed.remux = false;
      stageFraction.remux = 1;
    } else {
      console.log(`Remux queue: ${remuxEnqueued} video(s) pending → per-language MP4(s) (keeping originals)`);
      renderRemux(remuxQueue.status());
    }

    const remuxStatus = await remuxQueue.whenIdle({
      onTick: (snap) => {
        if (remuxTotal > 0) renderRemux(snap);
      },
    });
    if (remuxTotal > 0) {
      stageFraction.remux = 1;
      setStage('remux', remuxTotal, remuxTotal, '', 1);
    }

    let evenDone = 0;
    let evenTotal = 0;
    let evenCurrent = '';
    const restoreStderr = muteEvenVolumeStderr((fraction) => {
      evenFileFraction = Math.min(0.99, fraction || 0);
      const units = evenDone + evenFileFraction;
      const frac = evenTotal > 0 ? Math.min(1, units / evenTotal) : 1;
      setStage('even volume', evenDone, evenTotal, evenCurrent, frac);
    });

    let volume;
    try {
      volume = await levelPlaybackFiles(root, {
        onFileStart: ({ file, total }) => {
          evenTotal = total;
          evenCurrent = shortPath(root, file);
          evenFileFraction = 0;
          if (total === 0) stageUsed.even = false;
          const frac = total > 0 ? evenDone / total : 1;
          setStage('even volume', evenDone, total, evenCurrent, frac);
        },
        onProgress: ({ done, total, file }) => {
          evenDone = done;
          evenTotal = total;
          evenFileFraction = 0;
          if (total === 0) stageUsed.even = false;
          evenCurrent = file ? shortPath(root, file) : evenCurrent;
          const frac = total > 0 ? done / total : 1;
          setStage('even volume', done, total, evenCurrent, frac);
        },
      });
    } finally {
      restoreStderr();
    }

    if (volume.missingTool) {
      stageUsed.even = false;
    } else {
      console.log(
        `Even volume: leveled ${volume.leveled}, failed ${volume.failed}, already done ${volume.skipped}`
      );
      if (evenTotal === 0) stageUsed.even = false;
      stageFraction.even = 1;
    }

    const failed = remuxStatus.failed + volume.failed + (volume.missingTool ? 1 : 0);
    render(true);
    progress.finish('Prepare finished (organize / subs / remux / even volume).');
    return failed > 0 ? 1 : 0;
  } finally {
    progress.clear();
    restoreConsole();
  }
}

function muteEvenVolumeStderr(onFraction) {
  const original = process.stderr.write;
  let parser = createFfmpegProgressParser();
  process.stderr.write = function patchedWrite(chunk, encoding, cb) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk == null ? '' : chunk);
    if (isFfmpegNoise(text)) {
      const snap = parser.push(text);
      try {
        onFraction(snap.fraction);
      } catch {
        /* ignore */
      }
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    }
    if (text === '\n' || text === '\r\n') {
      parser = createFfmpegProgressParser();
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    }
    return original.call(process.stderr, chunk, encoding, cb);
  };
  return () => {
    process.stderr.write = original;
  };
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
