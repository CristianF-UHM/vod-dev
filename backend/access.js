/**
 * Adult unlock visits. The family library is the default.
 * A live httpOnly cookie lifts the catalog filter until idle, lock, or restart.
 */

const crypto = require('crypto');

const COOKIE_NAME = 'lumen_access';
const IDLE_MS = 30 * 60 * 1000;

/** @type {Map<string, { id: string, unlockedAt: number, lastActivityAt: number }>} */
const visits = new Map();

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
  };
}

function dropVisit(id) {
  if (id) visits.delete(id);
}

function readVisit(req, { touch = true } = {}) {
  const id = parseCookies(req)[COOKIE_NAME];
  if (!id) return null;
  const visit = visits.get(id);
  if (!visit) return null;
  if (Date.now() - visit.lastActivityAt > IDLE_MS) {
    visits.delete(id);
    return null;
  }
  if (touch) visit.lastActivityAt = Date.now();
  return visit;
}

function isFullMode(req) {
  return Boolean(readVisit(req));
}

function audienceOf(item) {
  return item?.audience === 'family' ? 'family' : 'full';
}

function canAccess(req, item) {
  if (!item) return false;
  if (isFullMode(req)) return true;
  return audienceOf(item) === 'family';
}

function touchFromRequest(req, _res, next) {
  readVisit(req);
  next();
}

function status(req, res) {
  res.json({ mode: isFullMode(req) ? 'full' : 'family' });
}

function unlock(req, res) {
  const existing = readVisit(req, { touch: false });
  if (existing) dropVisit(existing.id);

  const id = crypto.randomUUID();
  const now = Date.now();
  visits.set(id, { id, unlockedAt: now, lastActivityAt: now });
  res.cookie(COOKIE_NAME, id, cookieOptions());
  res.json({ mode: 'full' });
}

function lock(req, res) {
  const id = parseCookies(req)[COOKIE_NAME];
  dropVisit(id);
  res.clearCookie(COOKIE_NAME, cookieOptions());
  res.json({ mode: 'family' });
}

module.exports = {
  COOKIE_NAME,
  IDLE_MS,
  isFullMode,
  canAccess,
  audienceOf,
  touchFromRequest,
  status,
  unlock,
  lock,
};
