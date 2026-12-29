/**
 * Family library lock. A full page load always starts locked.
 * Vue in-app navigation keeps an adult visit until idle or an explicit lock.
 */

import { clearPlaylist, readPlaylist } from './playlist'

const IDLE_MS = 30 * 60 * 1000

let mode = 'family'
let pageAudience = null
let idleTimer = null
const lockListeners = new Set()

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function armIdleTimer() {
  clearIdleTimer()
  if (mode !== 'full') return
  idleTimer = setTimeout(() => {
    endVisit().catch(() => {})
  }, IDLE_MS)
}

async function dropHiddenPlaylist() {
  const playlist = readPlaylist()
  if (!playlist?.seriesId) return
  try {
    const res = await fetch(`/library/series/${encodeURIComponent(playlist.seriesId)}`)
    if (!res.ok) clearPlaylist()
  } catch {
    clearPlaylist()
  }
}

async function postAccess(path) {
  const res = await fetch(path, { method: 'POST' })
  if (!res.ok) throw new Error('Access request failed')
  return res.json()
}

export function currentMode() {
  return mode
}

export function setPageAudience(audience) {
  pageAudience = audience === 'family' ? 'family' : audience ? 'full' : null
}

export function noteActivity() {
  if (mode !== 'full') return
  armIdleTimer()
}

export function onVisitLock(listener) {
  lockListeners.add(listener)
  return () => lockListeners.delete(listener)
}

export async function fetchAccessStatus() {
  const res = await fetch('/access/status')
  if (!res.ok) throw new Error('Failed to load access status')
  const data = await res.json()
  mode = data.mode === 'full' ? 'full' : 'family'
  if (mode === 'full') armIdleTimer()
  else clearIdleTimer()
  return mode
}

export async function unlockLibrary() {
  const data = await postAccess('/access/unlock')
  mode = data.mode === 'full' ? 'full' : 'family'
  armIdleTimer()
  return mode
}

export async function lockLibrary() {
  try {
    await postAccess('/access/lock')
  } catch {
    /* still treat the page as locked */
  }
  mode = 'family'
  clearIdleTimer()
}

export async function bootLock() {
  await lockLibrary()
}

export async function endVisit() {
  const leavingAdultPage = pageAudience === 'full'
  await lockLibrary()
  await dropHiddenPlaylist()
  for (const listener of lockListeners) {
    listener({ leavingAdultPage })
  }
}
