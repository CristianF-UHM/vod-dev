/**
 * Watch progress store — resources/.cache/progress.json
 *
 * Shared across every device on the LAN (TV, phone, PC).
 */

const fs = require('fs');
const path = require('path');

const COMPLETE_RATIO = 0.9;
const COMPLETE_REMAINING_SEC = 30;
const MIN_SAVE_SEC = 5;

function emptyData() {
  return { version: 1, items: {}, series: {} };
}

function isCompleted(position, duration) {
  const pos = Number(position) || 0;
  const dur = Number(duration) || 0;
  if (dur > 0 && pos / dur >= COMPLETE_RATIO) return true;
  if (dur > 0 && dur - pos <= COMPLETE_REMAINING_SEC) return true;
  return false;
}

function createProgressStore(filePath) {
  let data = emptyData();
  let writeTimer = null;
  let dirty = false;

  function ensureDir() {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  function load() {
    try {
      if (!fs.existsSync(filePath)) {
        data = emptyData();
        return data;
      }
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      data = {
        version: 1,
        items: raw.items && typeof raw.items === 'object' ? raw.items : {},
        series: raw.series && typeof raw.series === 'object' ? raw.series : {},
      };
    } catch (err) {
      console.warn('progress: failed to load, starting fresh:', err.message || err);
      data = emptyData();
    }
    return data;
  }

  function flushSync() {
    if (!dirty) return;
    ensureDir();
    const tmp = `${filePath}.${process.pid}.tmp`;
    const json = JSON.stringify(data, null, 2);
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, filePath);
    dirty = false;
  }

  function scheduleSave() {
    dirty = true;
    if (writeTimer) return;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      try {
        flushSync();
      } catch (err) {
        console.warn('progress: save failed:', err.message || err);
      }
    }, 400);
  }

  function get(id) {
    return data.items[id] || null;
  }

  function getSeries(seriesId) {
    return data.series[seriesId] || null;
  }

  /**
   * @param {string} id
   * @param {object} patch
   */
  function upsert(id, patch = {}) {
    if (!id) return null;
    const position = Math.max(0, Number(patch.position) || 0);
    const duration = Math.max(0, Number(patch.duration) || 0);
    const prev = data.items[id] || {};
    const completed =
      patch.completed === true ||
      isCompleted(position, duration || prev.duration || 0);

    // Ignore tiny / zero writes unless marking complete.
    // Force-saves on unmount often see currentTime=0 (poster / remount) and
    // must not wipe a real in-progress position (common for movies).
    if (!completed && position < MIN_SAVE_SEC) {
      if ((prev.position || 0) >= MIN_SAVE_SEC) return prev;
      return prev.id ? prev : null;
    }

    const entry = {
      id,
      type: patch.type || prev.type || 'episode',
      title: patch.title != null ? patch.title : prev.title || null,
      seriesId: patch.seriesId != null ? patch.seriesId : prev.seriesId || null,
      seriesTitle: patch.seriesTitle != null ? patch.seriesTitle : prev.seriesTitle || null,
      season: patch.season != null ? patch.season : prev.season ?? null,
      episode: patch.episode != null ? patch.episode : prev.episode ?? null,
      position: completed && duration ? duration : position,
      duration: duration || prev.duration || 0,
      completed,
      updatedAt: Date.now(),
    };

    data.items[id] = entry;

    if (entry.seriesId) {
      data.series[entry.seriesId] = {
        episodeId: id,
        updatedAt: entry.updatedAt,
      };
    }

    scheduleSave();
    return entry;
  }

  function remove(id) {
    if (!data.items[id]) return false;
    const seriesId = data.items[id].seriesId;
    delete data.items[id];
    if (seriesId && data.series[seriesId]?.episodeId === id) {
      delete data.series[seriesId];
    }
    scheduleSave();
    return true;
  }

  function snapshot() {
    return {
      version: data.version,
      items: { ...data.items },
      series: { ...data.series },
    };
  }

  /** Build Continue Watching rows from catalog + stored cursors. */
  function listContinue(catalog, { limit = 16 } = {}) {
    if (!catalog) return [];
    const rows = [];
    const seenSeries = new Set();

    const seriesCursors = Object.entries(data.series).sort(
      (a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0)
    );

    for (const [seriesId, cursor] of seriesCursors) {
      const show = catalog.byId.get(seriesId);
      if (!show || show.type !== 'series') continue;

      const flat = show.seasons.flatMap((s) => s.episodes || []);
      if (!flat.length) continue;

      let ep = flat.find((e) => e.id === cursor.episodeId) || null;
      let progress = ep ? data.items[ep.id] : null;

      // Finished this episode → offer the next one from the start
      if (ep && progress?.completed) {
        const idx = flat.findIndex((e) => e.id === ep.id);
        const next = idx >= 0 ? flat[idx + 1] : null;
        if (!next) continue;
        ep = next;
        progress = data.items[next.id] || null;
        if (progress?.completed) continue;
      }

      if (!ep) continue;
      seenSeries.add(seriesId);

      const position = progress?.completed ? 0 : progress?.position || 0;
      const duration = progress?.duration || 0;
      rows.push({
        id: ep.id,
        type: 'episode',
        title: show.title,
        subtitle: episodeSubtitle(ep, position, duration),
        posterUrl: `/poster/${show.id}`,
        posterSource: show.posterSource,
        position,
        duration,
        completed: false,
        seriesId,
        seriesTitle: show.title,
        season: ep.season,
        episode: ep.episode,
        episodeTitle: ep.title,
        updatedAt: cursor.updatedAt || progress?.updatedAt || 0,
      });
    }

    // Standalone movies (and orphan episodes not covered by a series cursor)
    const loose = Object.values(data.items)
      .filter((item) => {
        if (item.completed) return false;
        if ((item.position || 0) < MIN_SAVE_SEC) return false;
        if (item.type === 'movie') return true;
        if (item.seriesId && seenSeries.has(item.seriesId)) return false;
        return item.type === 'episode';
      })
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    for (const item of loose) {
      const playable = catalog.byId.get(item.id);
      if (!playable) continue;
      if (item.type === 'movie' || playable.type === 'movie') {
        rows.push({
          id: item.id,
          type: 'movie',
          title: item.title || playable.title,
          subtitle: formatRemain(item.position, item.duration),
          posterUrl: `/poster/${item.id}`,
          posterSource: playable.posterSource,
          position: item.position,
          duration: item.duration,
          completed: false,
          seriesId: null,
          seriesTitle: null,
          updatedAt: item.updatedAt,
        });
      }
    }

    rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return rows.slice(0, limit);
  }

  /** Progress map for one series' episodes (for episode-list bars). */
  function seriesEpisodeProgress(seriesId) {
    const out = {};
    for (const item of Object.values(data.items)) {
      if (item.seriesId === seriesId) out[item.id] = item;
    }
    return out;
  }

  load();

  return {
    load,
    flushSync,
    get,
    getSeries,
    upsert,
    remove,
    snapshot,
    listContinue,
    seriesEpisodeProgress,
  };
}

function episodeSubtitle(ep, position, duration) {
  const code = `S${String(ep.season).padStart(2, '0')}E${String(ep.episode).padStart(2, '0')}`;
  const remain = formatRemain(position, duration);
  if (remain) return `${code} · ${remain}`;
  return `${code}${ep.title && ep.title !== 'Episode' ? ` · ${ep.title}` : ''}`;
}

function formatRemain(position, duration) {
  const pos = Number(position) || 0;
  const dur = Number(duration) || 0;
  if (dur <= 0 || pos <= 0) return '';
  const left = Math.max(0, Math.round(dur - pos));
  if (left < 60) return `${left}s left`;
  const m = Math.round(left / 60);
  return `${m} min left`;
}

module.exports = {
  createProgressStore,
  isCompleted,
  COMPLETE_RATIO,
  COMPLETE_REMAINING_SEC,
  MIN_SAVE_SEC,
};
