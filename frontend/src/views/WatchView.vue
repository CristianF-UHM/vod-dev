<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  fetchItem,
  fetchProgressItem,
  fetchSeries,
  saveProgress,
  subtitleUrl,
  videoUrl,
  evenTrackFileUrl,
  fetchEvenTrack,
  requestEvenTrack,
} from '../api'
import MediaBadges from '../components/MediaBadges.vue'
import { enableRemoteSeek } from '../remoteSeek'
import { createEvenVolume, getEvenVolumePref, setEvenVolumePref } from '../evenVolume'
import {
  clearPlaylist,
  consumeNext,
  episodeMetaMap,
  flattenEpisodeIds,
  getAutoplayPref,
  jumpTo,
  markCurrent,
  neighbors,
  peekNext,
  playlistLabel,
  readPlaylist,
  moveQueueItem,
  removeFromQueue,
  reorderQueue,
  setAutoplayPref,
  setShuffle,
  startSequential,
} from '../playlist'

const props = defineProps({
  id: { type: String, required: true },
})

const router = useRouter()

const playing = ref(false)
const loading = ref(true)
const error = ref(null)
const title = ref('Watch')
const backTo = ref({ name: 'library' })
const hasSubtitles = ref(false)
const subtitleTracks = ref([])
const audioTracks = ref([])
const audioLangs = ref([])
const selectedAudioLang = ref('en')
const posterSrc = ref(null)
const itemType = ref(null)

const autoplayNext = ref(getAutoplayPref())
const evenVolumeOn = ref(getEvenVolumePref())
/** @type {import('vue').Ref<'off' | 'on' | 'pending' | 'unsupported'>} */
const evenVolumeState = ref(evenVolumeOn.value ? 'pending' : 'off')
const evenVolume = createEvenVolume()
/** @type {import('vue').Ref<'off' | 'building' | 'on' | 'error'>} */
const evenTrackState = ref('off')
const evenTrackProgress = ref(0)
let evenTrackPoll = 0
const evenAudioRef = ref(null)
let evenSilenceLock = false
const playlist = ref(readPlaylist())
const advancing = ref(false)
/** Keep native fullscreen across episode changes when possible. */
const stayFullscreen = ref(false)
const playerRef = ref(null)
const prevId = ref(null)
const nextId = ref(null)
const queueOpen = ref(false)
const dragFrom = ref(null)
const dragOver = ref(null)
/** @type {import('vue').Ref<Map<string, { id: string, title: string, code: string }>>} */
const episodeMeta = ref(new Map())

/** Resume target (seconds); null = start from beginning. */
const resumeAt = ref(null)
let resumeApplied = false
let lastProgressSaveAt = 0
/** @type {null | { id: string, type: string, title: string, seriesId: string|null, seriesTitle: string|null, season: number|null, episode: number|null }} */
let progressContext = null

/** True while chrome can stay up during a soft episode advance. */
const showPlayerShell = computed(() => Boolean(playing.value || (!loading.value && !error.value)))

function fullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null
}

function isOurPlayerFullscreen() {
  const fs = fullscreenElement()
  const el = playerRef.value
  if (!fs || !el) return false
  return fs === el || fs.contains?.(el) || el.contains?.(fs)
}

function captureFullscreenIntent() {
  stayFullscreen.value = isOurPlayerFullscreen()
}

async function restoreFullscreenIfNeeded() {
  if (!stayFullscreen.value) return
  await nextTick()
  const el = playerRef.value
  if (!el || isOurPlayerFullscreen()) return
  try {
    if (el.requestFullscreen) await el.requestFullscreen()
    else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen()
    else if (el.webkitEnterFullscreen) el.webkitEnterFullscreen()
  } catch {
    // Gesture / policy blocked — user can re-enter from controls
  }
}

const stream = computed(() =>
  videoUrl(props.id, audioTracks.value.length > 1 ? selectedAudioLang.value : null)
)

const queueHint = computed(() => playlistLabel(playlist.value))
const shuffleOn = computed(() => playlist.value?.mode === 'shuffle')
const queueItems = computed(() => {
  const ids = playlist.value?.queue || []
  return ids.map((qid, index) => {
    const meta = episodeMeta.value.get(qid)
    return {
      id: qid,
      index: index + 1,
      code: meta?.code || 'Ep',
      title: meta?.title || qid,
    }
  })
})
const canEditQueue = computed(
  () => itemType.value === 'episode' && (playlist.value?.queue?.length || 0) > 0
)
const evenVolumeLabel = computed(() => {
  if (evenVolumeState.value === 'unsupported') return 'N/A'
  return evenVolumeOn.value ? 'On' : 'Off'
})
const evenVolumeTitle = computed(() => {
  if (evenVolumeState.value === 'unsupported') {
    return 'This browser can’t run Even Volume. Playback stays normal.'
  }
  if (evenVolumeState.value === 'pending') {
    return 'On — tap once if loud and quiet parts still jump.'
  }
  if (evenVolumeOn.value) {
    return 'On — aggressive trial. Quiet still lifted. Loud scenes and peaks pulled down.'
  }
  return 'Off — tap to even out loud and quiet parts. Stays on across episodes.'
})
const evenTrackLabel = computed(() => {
  if (evenTrackState.value === 'building') {
    return evenTrackProgress.value > 0 ? `Building ${evenTrackProgress.value}%` : 'Building'
  }
  if (evenTrackState.value === 'on') return 'On'
  if (evenTrackState.value === 'error') return 'Failed'
  return 'Off'
})
const evenTrackTitle =
  'Plays a generated audio file beside the picture. Quietest to loudest: +12, +10, +8, +7, +6, +4, +2, 0, −1, −2 dB. The first build takes about half a minute.'

function refreshPlaylist() {
  playlist.value = readPlaylist()
  const n = neighbors(props.id)
  prevId.value = n.prevId
  nextId.value = peekNext(props.id)
}

async function loadSeriesMeta(seriesId) {
  const series = await fetchSeries(seriesId)
  episodeMeta.value = episodeMetaMap(series)
  return series
}

async function ensureSeriesPlaylist(item) {
  if (item.type !== 'episode' || !item.seriesId) return

  // Series episodes default autoplay on (unless user turned it off)
  autoplayNext.value = getAutoplayPref()

  let pl = readPlaylist()
  if (!pl || pl.seriesId !== item.seriesId || !pl.allIds?.includes(item.id)) {
    const series = await loadSeriesMeta(item.seriesId)
    const ids = flattenEpisodeIds(series)
    startSequential(item.seriesId, ids, item.id)
    pl = readPlaylist()
  } else {
    if (episodeMeta.value.size === 0 || ![...episodeMeta.value.keys()].some((k) => pl.allIds.includes(k))) {
      await loadSeriesMeta(item.seriesId)
    }
    markCurrent(item.id)
  }
  refreshPlaylist()
}

async function loadResumePoint(itemId) {
  resumeApplied = false
  resumeAt.value = null
  try {
    const saved = await fetchProgressItem(itemId)
    if (!saved || saved.completed) return
    const pos = Number(saved.position) || 0
    const dur = Number(saved.duration) || 0
    if (pos < 15) return
    if (dur > 0 && dur - pos < 30) return
    resumeAt.value = pos
  } catch {
    /* progress is best-effort */
  }
}

function applyResumeIfNeeded(video) {
  if (resumeApplied || resumeAt.value == null || !video) return
  const target = resumeAt.value
  resumeApplied = true
  try {
    if (Math.abs((video.currentTime || 0) - target) > 1.5) {
      video.currentTime = target
    }
  } catch {
    resumeApplied = false
  }
}

async function persistProgress({ completed = false, force = false } = {}) {
  const ctx = progressContext
  const video = playerRef.value
  if (!ctx?.id) return
  const position = completed
    ? Number(video?.duration) || 0
    : Number(video?.currentTime) || 0
  const duration = Number(video?.duration) || 0
  // Never send a near-zero position unless completing — unmount/pause with
  // no <video> (poster) or remount would otherwise wipe movie progress.
  if (!completed && position < 5) return

  const now = Date.now()
  if (!completed && !force && now - lastProgressSaveAt < 10000) return
  lastProgressSaveAt = now

  try {
    await saveProgress(ctx.id, {
      position: completed && duration ? duration : position,
      duration,
      completed,
      type: ctx.type,
      title: ctx.title,
      seriesId: ctx.seriesId,
      seriesTitle: ctx.seriesTitle,
      season: ctx.season,
      episode: ctx.episode,
    })
  } catch {
    /* ignore */
  }
}

async function resolveMeta({ autoStart = false } = {}) {
  evenTrackPoll += 1
  stopEvenAudio()
  evenTrackState.value = 'off'
  evenTrackProgress.value = 0
  // Soft advance: keep the <video> mounted so native fullscreen can survive.
  const soft = autoStart && playing.value
  loading.value = true
  error.value = null
  if (!soft) {
    if (!autoStart) playing.value = false
    stayFullscreen.value = false
    hasSubtitles.value = false
    subtitleTracks.value = []
    audioTracks.value = []
    audioLangs.value = []
    selectedAudioLang.value = 'en'
    posterSrc.value = null
    itemType.value = null
    prevId.value = null
    nextId.value = null
  }

  try {
    const item = await fetchItem(props.id)
    itemType.value = item.type
    hasSubtitles.value = Boolean(item.hasSubtitles)
    posterSrc.value = item.posterUrl || null

    const tracks = Array.isArray(item.subtitles) ? item.subtitles : []
    if (tracks.length > 0) {
      subtitleTracks.value = tracks.map((t) => ({
        ...t,
        src: t.url || subtitleUrl(props.id, t.index),
      }))
    } else if (item.hasSubtitles) {
      subtitleTracks.value = [
        {
          index: 0,
          lang: 'en',
          label: 'English',
          src: subtitleUrl(props.id),
        },
      ]
    } else {
      subtitleTracks.value = []
    }

    audioTracks.value = Array.isArray(item.audioTracks) ? item.audioTracks : []
    audioLangs.value = Array.isArray(item.audioLangs)
      ? item.audioLangs
      : audioTracks.value.map((t) => t.lang).filter(Boolean)
    const preferred =
      audioTracks.value.find((t) => t.lang === 'en') || audioTracks.value[0]
    selectedAudioLang.value = preferred?.lang || 'en'

    progressContext = {
      id: item.id,
      type: item.type,
      title: item.title,
      seriesId: item.seriesId || null,
      seriesTitle: item.seriesTitle || null,
      season: item.season ?? null,
      episode: item.episode ?? null,
    }
    await loadResumePoint(item.id)

    if (item.type === 'episode') {
      const s = String(item.season).padStart(2, '0')
      const e = String(item.episode).padStart(2, '0')
      title.value =
        item.groupKind === 'movies'
          ? `${item.seriesTitle || 'Show'} · ${item.title}`
          : `${item.seriesTitle || 'Show'} · S${s}E${e} · ${item.title}`
      backTo.value = item.seriesId
        ? { name: 'show', params: { id: item.seriesId } }
        : { name: 'library' }
      await ensureSeriesPlaylist(item)
    } else {
      title.value = item.title
      backTo.value = { name: 'movie', params: { id: item.id } }
      clearPlaylist()
      refreshPlaylist()
    }

    if (autoStart) {
      await nextTick()
      playing.value = true
      await restoreFullscreenIfNeeded()
    }
  } catch (e) {
    error.value = e.message || 'Could not load playback info'
    title.value = 'Playback'
    backTo.value = { name: 'library' }
  } finally {
    loading.value = false
    advancing.value = false
  }
}

let stopRemoteSeek = null

function onVisibilityPersist() {
  if (document.visibilityState === 'hidden') persistProgress({ force: true })
}

onMounted(() => {
  resolveMeta({ autoStart: Boolean(readPlaylist()) })
  stopRemoteSeek = enableRemoteSeek(() => playerRef.value)
  window.addEventListener('pagehide', onVisibilityPersist)
  document.addEventListener('visibilitychange', onVisibilityPersist)
})

onUnmounted(() => {
  evenTrackPoll += 1
  persistProgress({ force: true })
  if (stopRemoteSeek) stopRemoteSeek()
  stopRemoteSeek = null
  evenVolume.dispose()
  window.removeEventListener('pagehide', onVisibilityPersist)
  document.removeEventListener('visibilitychange', onVisibilityPersist)
})

watch(playerRef, (el) => {
  if (!el || !evenVolumeOn.value) return
  applyEvenVolume(el)
})

watch(
  () => props.id,
  () => resolveMeta({ autoStart: advancing.value || Boolean(readPlaylist()) })
)

function playVideo() {
  if (evenVolumeOn.value) evenVolume.unlock()
  playing.value = true
}

function applyEvenVolume(video) {
  evenVolume.engage(video).then((state) => {
    if (!evenVolumeOn.value) return
    if (state === 'unsupported') {
      evenVolumeOn.value = false
      evenVolumeState.value = 'unsupported'
      setEvenVolumePref(false)
      return
    }
    if (state === 'on' || state === 'pending') evenVolumeState.value = state
  })
}

function toggleEvenVolume() {
  if (evenVolumeState.value === 'unsupported') return
  if (evenVolumeOn.value) {
    evenVolume.disable()
    evenVolumeOn.value = false
    evenVolumeState.value = 'off'
    setEvenVolumePref(false)
    return
  }
  if (evenTrackState.value === 'on') {
    stopEvenAudio()
    evenTrackState.value = 'off'
  }
  evenVolume.unlock()
  evenVolumeOn.value = true
  setEvenVolumePref(true)
  applyEvenVolume(playerRef.value)
}

function audioQuery() {
  return audioTracks.value.length > 1 ? selectedAudioLang.value : null
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function evenAudioEl() {
  return evenAudioRef.value
}

function holdVideoSilent(video) {
  if (!video || video.dataset.lumenEvenTrack === '1') return
  video.dataset.lumenPrevMuted = video.muted ? '1' : '0'
  video.dataset.lumenEvenTrack = '1'
  evenSilenceLock = true
  video.muted = true
  evenSilenceLock = false
}

function releaseVideoSilent(video) {
  if (!video || video.dataset.lumenEvenTrack !== '1') return
  evenSilenceLock = true
  video.muted = video.dataset.lumenPrevMuted === '1'
  evenSilenceLock = false
  delete video.dataset.lumenEvenTrack
  delete video.dataset.lumenPrevMuted
}

function startEvenAudio() {
  const video = playerRef.value
  const audio = evenAudioEl()
  if (!video || !audio) return
  audio.volume = video.volume
  audio.playbackRate = video.playbackRate || 1
  const url = evenTrackFileUrl(props.id, audioQuery())
  const absolute = new URL(url, window.location.origin).href
  const align = () => {
    try {
      audio.currentTime = video.currentTime || 0
    } catch {
      /* ignore */
    }
    if (video.paused) {
      holdVideoSilent(video)
      return
    }
    audio.play().then(() => {
      if (evenTrackState.value !== 'on') return
      holdVideoSilent(video)
    }).catch(() => {
      if (evenTrackState.value !== 'on') return
      stopEvenAudio()
      evenTrackState.value = 'error'
    })
  }
  audio.onerror = () => {
    if (evenTrackState.value !== 'on') return
    stopEvenAudio()
    evenTrackState.value = 'error'
  }
  if (audio.src !== absolute) {
    audio.src = url
    audio.addEventListener('loadedmetadata', align, { once: true })
    return
  }
  align()
}

function stopEvenAudio() {
  const audio = evenAudioEl()
  if (audio) {
    audio.pause()
    audio.removeAttribute('src')
    audio.load()
  }
  releaseVideoSilent(playerRef.value)
}

function nudgeEvenAudio() {
  const video = playerRef.value
  const audio = evenAudioEl()
  if (!video || !audio || evenTrackState.value !== 'on' || audio.readyState < 1) return
  if (Math.abs((audio.currentTime || 0) - (video.currentTime || 0)) > 0.12) {
    try {
      audio.currentTime = video.currentTime
    } catch {
      /* ignore */
    }
  }
}

function onVideoVolume() {
  const video = playerRef.value
  const audio = evenAudioEl()
  if (!video || evenTrackState.value !== 'on' || !audio || evenSilenceLock) return
  audio.volume = video.volume
  if (!video.muted) {
    evenSilenceLock = true
    video.muted = true
    evenSilenceLock = false
  }
}

async function toggleEvenTrack() {
  if (evenTrackState.value === 'building') return
  if (evenTrackState.value === 'on') {
    stopEvenAudio()
    evenTrackState.value = 'off'
    return
  }
  if (evenVolumeOn.value) {
    evenVolume.disable()
    evenVolumeOn.value = false
    evenVolumeState.value = 'off'
    setEvenVolumePref(false)
  }
  const gen = ++evenTrackPoll
  evenTrackState.value = 'building'
  evenTrackProgress.value = 0
  try {
    let status = await requestEvenTrack(props.id, audioQuery())
    while (gen === evenTrackPoll && status.status === 'running') {
      if (typeof status.progress === 'number') evenTrackProgress.value = status.progress
      await sleep(1000)
      if (gen !== evenTrackPoll) return
      status = await fetchEvenTrack(props.id, audioQuery())
    }
    if (gen !== evenTrackPoll) return
    if (status.status !== 'ready') {
      throw new Error(status.error || 'The even track did not build.')
    }
    evenTrackProgress.value = 100
    evenTrackState.value = 'on'
    startEvenAudio()
  } catch (err) {
    if (gen !== evenTrackPoll) return
    evenTrackState.value = 'error'
    evenTrackProgress.value = 0
    console.warn(err)
  }
}

function selectAudio(lang) {
  if (selectedAudioLang.value === lang) return
  if (evenTrackState.value === 'on' || evenTrackState.value === 'building') {
    evenTrackPoll += 1
    stopEvenAudio()
    evenTrackState.value = 'off'
  }
  if (evenVolumeOn.value) evenVolume.unlock()
  selectedAudioLang.value = lang
  if (playing.value) {
    playing.value = false
    requestAnimationFrame(() => {
      playing.value = true
    })
  }
}

function toggleAutoplay() {
  autoplayNext.value = !autoplayNext.value
  setAutoplayPref(autoplayNext.value)
}

function toggleShuffle() {
  if (!playlist.value) return
  setShuffle(!shuffleOn.value, props.id)
  refreshPlaylist()
}

function toggleQueuePanel() {
  queueOpen.value = !queueOpen.value
}

function dropFromQueue(episodeId) {
  removeFromQueue(episodeId)
  refreshPlaylist()
  if (!(playlist.value?.queue?.length > 0)) queueOpen.value = false
}

function onQueueDragStart(index, event) {
  dragFrom.value = index
  dragOver.value = index
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', String(index))
  }
}

function onQueueDragOver(index, event) {
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  dragOver.value = index
}

function onQueueDrop(index, event) {
  event.preventDefault()
  const from = dragFrom.value
  dragFrom.value = null
  dragOver.value = null
  if (from == null || from === index) return
  reorderQueue(from, index)
  refreshPlaylist()
}

function onQueueDragEnd() {
  dragFrom.value = null
  dragOver.value = null
}

/** Remote / touch friendly reorder (also works with keyboard). */
function shiftQueueItem(index, delta) {
  moveQueueItem(index, delta)
  refreshPlaylist()
}

async function goEpisode(targetId) {
  if (!targetId || advancing.value) return
  await persistProgress({ force: true })
  captureFullscreenIntent()
  jumpTo(targetId)
  refreshPlaylist()
  advancing.value = true
  router.push({ name: 'watch', params: { id: targetId } })
}

/** Next: shuffle queue when shuffle is on, otherwise catalog order. */
async function goNext() {
  if (advancing.value) return
  if (shuffleOn.value) {
    await persistProgress({ force: true })
    captureFullscreenIntent()
    const upcoming = consumeNext(props.id)
    refreshPlaylist()
    if (!upcoming) return
    advancing.value = true
    router.push({ name: 'watch', params: { id: upcoming } })
    return
  }
  await goEpisode(nextId.value)
}

async function onEnded() {
  evenAudioRef.value?.pause()
  await persistProgress({ completed: true, force: true })
  if (!autoplayNext.value || advancing.value) return
  captureFullscreenIntent()
  const upcoming = consumeNext(props.id)
  refreshPlaylist()
  if (!upcoming) return
  advancing.value = true
  router.push({ name: 'watch', params: { id: upcoming } })
}

function onPlayerPlaying(event) {
  applyResumeIfNeeded(event?.target || playerRef.value)
  restoreFullscreenIfNeeded()
  if (evenVolumeOn.value) applyEvenVolume(event?.target || playerRef.value)
  if (evenTrackState.value === 'on') {
    const audio = evenAudioEl()
    const video = playerRef.value
    if (!audio?.getAttribute('src')) {
      startEvenAudio()
      return
    }
    if (audio && video) {
      audio.playbackRate = video.playbackRate || 1
      nudgeEvenAudio()
      audio.play().catch(() => {})
    }
  }
}

function onPlayerLoadedMetadata(event) {
  applyResumeIfNeeded(event?.target || playerRef.value)
}

function onPlayerTimeUpdate() {
  if (evenTrackState.value === 'on') nudgeEvenAudio()
  persistProgress()
}

function onPlayerPause() {
  if (evenTrackState.value === 'on') evenAudioRef.value?.pause()
  persistProgress({ force: true })
}

function onPlayerSeeked() {
  if (evenTrackState.value === 'on') nudgeEvenAudio()
}

function onPlayerRate() {
  const video = playerRef.value
  const audio = evenAudioEl()
  if (!video || !audio || evenTrackState.value !== 'on') return
  audio.playbackRate = video.playbackRate || 1
}
</script>

<template>
  <div>
    <RouterLink
      :to="backTo"
      class="mb-8 inline-flex text-xs font-medium uppercase tracking-[0.18em] text-zinc-500 transition hover:text-rose-400"
    >
      ← Back
    </RouterLink>

    <p v-if="loading && !playing" class="mb-6 text-sm text-zinc-500">Loading…</p>
    <p v-else-if="error && !playing" class="mb-6 text-sm text-rose-400">{{ error }}</p>

    <template v-if="showPlayerShell">
      <p class="mb-3 text-xs font-medium uppercase tracking-[0.22em] text-rose-400">Now playing</p>
      <h1 class="mb-4 text-3xl font-semibold tracking-tight text-white sm:text-4xl">
        {{ title }}
      </h1>
      <p class="mb-4 flex flex-wrap items-center gap-2 text-sm text-zinc-400">
        <MediaBadges :cc="hasSubtitles" :audio-langs="audioLangs" />
        <span v-if="!hasSubtitles" class="text-zinc-500">
          No captions — add a matching .srt next to the video and restart the backend
        </span>
      </p>

      <div class="mb-6 flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="inline-flex items-center rounded border px-2 py-1 text-[10px] font-semibold uppercase tracking-wider transition disabled:cursor-not-allowed disabled:opacity-50"
          :class="
            evenVolumeOn
              ? 'border-amber-500/40 bg-amber-500/15 text-amber-200'
              : 'border-zinc-600/50 bg-zinc-800/80 text-zinc-500'
          "
          :aria-pressed="evenVolumeOn"
          :disabled="evenVolumeState === 'unsupported'"
          :title="evenVolumeTitle"
          @click="toggleEvenVolume"
        >
          Even Volume {{ evenVolumeLabel }}
        </button>
        <button
          type="button"
          class="inline-flex items-center rounded border px-2 py-1 text-[10px] font-semibold uppercase tracking-wider transition disabled:cursor-not-allowed disabled:opacity-50"
          :class="
            evenTrackState === 'on'
              ? 'border-sky-500/40 bg-sky-500/15 text-sky-200'
              : evenTrackState === 'error'
                ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                : 'border-zinc-600/50 bg-zinc-800/80 text-zinc-500'
          "
          :aria-pressed="evenTrackState === 'on'"
          :disabled="evenTrackState === 'building'"
          :title="evenTrackTitle"
          @click="toggleEvenTrack"
        >
          Even Track {{ evenTrackLabel }}
        </button>
        <button
          v-if="itemType === 'episode'"
          type="button"
          class="inline-flex items-center rounded border px-2 py-1 text-[10px] font-semibold uppercase tracking-wider transition"
          :class="
            autoplayNext
              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
              : 'border-zinc-600/50 bg-zinc-800/80 text-zinc-500'
          "
          @click="toggleAutoplay"
        >
          Autoplay Next {{ autoplayNext ? 'On' : 'Off' }}
        </button>
        <button
          v-if="itemType === 'episode'"
          type="button"
          class="inline-flex items-center gap-1.5 rounded border px-2 py-1 text-[10px] font-semibold uppercase tracking-wider transition"
          :class="
            shuffleOn
              ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
              : 'border-zinc-600/50 bg-zinc-800/80 text-zinc-500'
          "
          :title="shuffleOn ? 'Shuffle on — tap to play in order' : 'Shuffle off — tap to shuffle'"
          :aria-pressed="shuffleOn"
          @click="toggleShuffle"
        >
          <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5" />
          </svg>
          Shuffle {{ shuffleOn ? 'On' : 'Off' }}
        </button>
        <button
          v-if="itemType === 'episode' && (canEditQueue || queueHint)"
          type="button"
          class="inline-flex items-center gap-1.5 rounded border px-2 py-1 text-[10px] font-semibold uppercase tracking-wider transition"
          :class="
            queueOpen
              ? 'border-white/25 bg-zinc-800 text-zinc-200'
              : 'border-zinc-600/50 bg-zinc-800/80 text-zinc-500 hover:text-zinc-300'
          "
          @click="toggleQueuePanel"
        >
          {{ queueHint || 'Queue' }}
          <span class="text-zinc-600">{{ queueOpen ? '▾' : '▸' }}</span>
        </button>
      </div>

      <div
        v-if="queueOpen && itemType === 'episode'"
        class="mb-6 overflow-hidden rounded-xl border border-white/10 bg-zinc-900/70"
      >
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-white/5 px-4 py-2.5">
          <p class="text-xs font-medium uppercase tracking-wider text-zinc-400">
            {{ shuffleOn ? 'Shuffle queue' : 'Up next' }}
          </p>
          <p class="text-[11px] text-zinc-600">
            ↑↓ to reorder · Remove skips this session
          </p>
        </div>
        <ul v-if="queueItems.length" class="max-h-64 divide-y divide-white/5 overflow-y-auto">
          <li
            v-for="(item, index) in queueItems"
            :key="item.id"
            class="flex items-center gap-2 px-3 py-2.5 sm:gap-3 sm:px-4"
            :class="{
              'opacity-40': dragFrom === index,
              'bg-sky-500/10': dragOver === index && dragFrom !== index,
            }"
            :draggable="true"
            @dragstart="onQueueDragStart(index, $event)"
            @dragover="onQueueDragOver(index, $event)"
            @drop="onQueueDrop(index, $event)"
            @dragend="onQueueDragEnd"
          >
            <span
              class="drag-only-fine shrink-0 cursor-grab select-none text-zinc-600 active:cursor-grabbing"
              title="Drag to reorder"
              aria-hidden="true"
            >
              ⋮⋮
            </span>
            <span class="w-5 shrink-0 text-xs tabular-nums text-zinc-600 sm:w-6">{{ item.index }}</span>
            <div class="min-w-0 flex-1">
              <p class="text-[10px] font-medium uppercase tracking-wider text-rose-400/80">
                {{ item.code }}
              </p>
              <p class="truncate text-sm text-zinc-200">{{ item.title }}</p>
            </div>
            <div class="flex shrink-0 items-center gap-1">
              <button
                type="button"
                class="rounded border border-zinc-600/50 bg-zinc-950/40 px-2 py-1.5 text-xs font-semibold text-zinc-300 transition hover:border-white/25 hover:text-white disabled:opacity-30"
                :disabled="index === 0"
                title="Move up"
                aria-label="Move up"
                @click="shiftQueueItem(index, -1)"
                @mousedown.stop
              >
                ↑
              </button>
              <button
                type="button"
                class="rounded border border-zinc-600/50 bg-zinc-950/40 px-2 py-1.5 text-xs font-semibold text-zinc-300 transition hover:border-white/25 hover:text-white disabled:opacity-30"
                :disabled="index >= queueItems.length - 1"
                title="Move down"
                aria-label="Move down"
                @click="shiftQueueItem(index, 1)"
                @mousedown.stop
              >
                ↓
              </button>
              <button
                type="button"
                class="rounded border border-zinc-600/50 px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500 transition hover:border-rose-500/40 hover:text-rose-300"
                title="Remove from queue"
                @click="dropFromQueue(item.id)"
                @mousedown.stop
              >
                Remove
              </button>
            </div>
          </li>
        </ul>
        <p v-else class="px-4 py-6 text-center text-sm text-zinc-500">
          Queue is empty
        </p>
      </div>

      <div
        v-if="audioTracks.length > 1"
        class="mb-6 flex flex-wrap items-center gap-2"
      >
        <span class="text-xs font-medium uppercase tracking-wider text-zinc-500">Audio</span>
        <button
          v-for="track in audioTracks"
          :key="track.lang || track.index"
          type="button"
          class="rounded-lg border px-3 py-1.5 text-xs font-medium transition"
          :class="
            selectedAudioLang === track.lang
              ? 'border-rose-500/50 bg-rose-500/15 text-rose-200'
              : 'border-white/10 bg-zinc-900 text-zinc-400 hover:border-white/20 hover:text-zinc-200'
          "
          @click="selectAudio(track.lang)"
        >
          {{ track.label }}
        </button>
      </div>

      <article
        class="overflow-hidden rounded-2xl border border-white/10 bg-zinc-900/80 shadow-2xl shadow-black/40 ring-1 ring-white/5"
      >
        <div class="relative aspect-video bg-black">
          <Transition name="player" mode="out-in">
            <button
              v-if="!playing"
              key="card"
              type="button"
              class="group absolute inset-0 cursor-pointer"
              @click="playVideo"
            >
              <img
                v-if="posterSrc"
                :src="posterSrc"
                :alt="title"
                class="h-full w-full object-cover transition duration-500 group-hover:scale-[1.03] group-hover:brightness-110"
              />
              <div
                class="absolute inset-0 bg-gradient-to-t from-zinc-950 via-zinc-950/20 to-transparent"
              />
              <span class="absolute inset-0 flex items-center justify-center" aria-hidden="true">
                <span
                  class="flex h-20 w-20 items-center justify-center rounded-full bg-white/95 text-zinc-950 shadow-lg shadow-black/50 transition duration-300 group-hover:scale-110 group-hover:bg-rose-500 group-hover:text-white"
                >
                  <svg class="ml-1 h-8 w-8" viewBox="0 0 24 24" fill="currentColor">
                    <path d="M8 5.14v13.72L19 12 8 5.14z" />
                  </svg>
                </span>
              </span>
              <span class="sr-only">Play {{ title }}</span>
            </button>

            <video
              v-else
              ref="playerRef"
              :key="`player-${selectedAudioLang}`"
              data-lumen-player
              class="absolute inset-0 h-full w-full bg-black object-contain"
              :class="{ 'lumen-even-audio': evenVolumeState === 'on' || evenTrackState === 'on' }"
              :src="stream"
              controls
              autoplay
              playsinline
              crossorigin="anonymous"
              @ended="onEnded"
              @playing="onPlayerPlaying"
              @loadedmetadata="onPlayerLoadedMetadata"
              @timeupdate="onPlayerTimeUpdate"
              @pause="onPlayerPause"
              @seeked="onPlayerSeeked"
              @ratechange="onPlayerRate"
              @volumechange="onVideoVolume"
            >
              <track
                v-for="(track, i) in subtitleTracks"
                :key="track.index ?? i"
                kind="subtitles"
                :srclang="track.lang || 'en'"
                :label="track.label || 'Subtitles'"
                :src="track.src"
                :default="i === 0"
              />
            </video>
          </Transition>
          <audio ref="evenAudioRef" preload="auto" class="hidden" />
        </div>

        <div class="flex flex-wrap items-start justify-between gap-4 px-6 py-5">
          <div class="min-w-0 flex-1">
            <h2 class="text-lg font-medium text-white">{{ title }}</h2>
            <p class="mt-1 text-sm text-zinc-400">
              Range-request stream · HTTP 206
              <template v-if="subtitleTracks.length">
                · {{ subtitleTracks.length }} caption track{{
                  subtitleTracks.length === 1 ? '' : 's'
                }}
              </template>
              <template v-if="audioTracks.length > 1">
                · {{ audioTracks.length }} audio files
              </template>
            </p>
          </div>

          <div
            v-if="itemType === 'episode'"
            class="flex shrink-0 items-center gap-2"
          >
            <button
              type="button"
              class="rounded-lg border border-white/10 bg-zinc-950/60 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-white/25 hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
              :disabled="!prevId"
              @click="goEpisode(prevId)"
            >
              ← Previous
            </button>
            <button
              type="button"
              class="rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-35"
              :class="
                shuffleOn
                  ? 'border-sky-500/40 bg-sky-500/10 text-sky-200 hover:bg-sky-500/20'
                  : 'border-white/10 bg-zinc-950/60 text-zinc-300 hover:border-white/25 hover:text-white'
              "
              :disabled="!nextId"
              @click="goNext"
            >
              {{ shuffleOn ? 'Next in Shuffle →' : 'Next →' }}
            </button>
          </div>
        </div>
      </article>
    </template>
  </div>
</template>

<style scoped>
/* Even Volume already plays the audio. The native mute control would
   turn the element back on and double it, and it sits there looking muted. */
video.lumen-even-audio::-webkit-media-controls-mute-button {
  display: none;
}
</style>
