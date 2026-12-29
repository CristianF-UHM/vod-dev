<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { fetchSeries, fetchSeriesProgress } from '../api'
import { setPageAudience } from '../access'
import BackToLibraryButton from '../components/BackToLibraryButton.vue'
import MediaBadges from '../components/MediaBadges.vue'
import { flattenEpisodeIds, startSequential, startShuffle } from '../playlist'

const props = defineProps({
  id: { type: String, required: true },
})

const router = useRouter()
const loading = ref(true)
const error = ref(null)
const show = ref(null)
const activeSeasonKey = ref(null)
const continueRow = ref(null)
/** @type {import('vue').Ref<Record<string, { position: number, duration: number, completed?: boolean }>>} */
const episodeProgress = ref({})

const seasons = computed(() => show.value?.seasons || [])
const activeSeason = computed(() =>
  seasons.value.find((s) => seasonKey(s) === activeSeasonKey.value)
)
const episodes = computed(() => activeSeason.value?.episodes || [])
const allEpisodeIds = computed(() => flattenEpisodeIds(show.value))

function seasonKey(season) {
  return season.key || `${season.kind || 'season'}:${season.number}`
}

function seasonLabel(season) {
  if (!season) return ''
  if (season.label) return season.label
  if (season.kind === 'movies') return 'Movies'
  if (season.kind === 'extras') {
    return season.number
      ? `Extras Season ${String(season.number).padStart(2, '0')}`
      : 'Extras'
  }
  if (season.number === 0 || season.kind === 'specials') return 'Specials'
  return `Season ${season.number}`
}

async function load() {
  loading.value = true
  error.value = null
  try {
    show.value = await fetchSeries(props.id)
    setPageAudience(show.value?.audience)
    activeSeasonKey.value = show.value.seasons?.[0]
      ? seasonKey(show.value.seasons[0])
      : null
    try {
      const prog = await fetchSeriesProgress(props.id)
      continueRow.value = prog.continue || null
      episodeProgress.value = prog.episodes || {}
      // Prefer focusing the season that has continue progress
      if (continueRow.value?.season != null) {
        const match = show.value.seasons.find(
          (s) =>
            (s.kind || 'season') === 'season' &&
            s.number === continueRow.value.season
        )
        if (match) activeSeasonKey.value = seasonKey(match)
      }
    } catch {
      continueRow.value = null
      episodeProgress.value = {}
    }
  } catch (e) {
    error.value = e.message || 'Series not found'
    show.value = null
    setPageAudience('full')
  } finally {
    loading.value = false
  }
}

onMounted(load)
onUnmounted(() => {
  setPageAudience(null)
})
watch(() => props.id, load)

function episodeLabel(ep) {
  if (ep.groupKind === 'movies' || activeSeason.value?.kind === 'movies') {
    return ep.episode ? `Movie ${String(ep.episode).padStart(2, '0')}` : 'Movie'
  }
  if (ep.groupKind === 'extras' || activeSeason.value?.kind === 'extras') {
    return ep.episode ? `Extra ${String(ep.episode).padStart(2, '0')}` : 'Extra'
  }
  if (ep.season === 0 || ep.groupKind === 'specials') {
    return `Special ${String(ep.episode).padStart(2, '0')}`
  }
  const s = String(ep.season).padStart(2, '0')
  const e = String(ep.episode).padStart(2, '0')
  return `S${s}E${e}`
}

function progressRatio(ep) {
  const p = episodeProgress.value[ep.id]
  if (!p || p.completed) return null
  if (!(p.duration > 0) || !(p.position > 5)) return null
  return Math.min(1, p.position / p.duration)
}

function isWatched(ep) {
  return Boolean(episodeProgress.value[ep.id]?.completed)
}

function isInProgress(ep) {
  return progressRatio(ep) != null
}

/** Row tint: sky = new, amber = in progress, rose = watched. */
function episodeRowClass(ep) {
  if (isWatched(ep)) {
    return 'border-l-2 border-l-rose-500/70 bg-rose-500/[0.07] hover:bg-rose-500/15'
  }
  if (isInProgress(ep)) {
    return 'border-l-2 border-l-amber-400/80 bg-amber-500/[0.12] hover:bg-amber-500/20'
  }
  return 'border-l-2 border-l-sky-500/60 bg-sky-500/[0.06] hover:bg-sky-500/12'
}

function episodeCodeClass(ep) {
  if (isWatched(ep)) return 'text-rose-300/90'
  if (isInProgress(ep)) return 'text-amber-300'
  return 'text-sky-300/90'
}

function episodeActionLabel(ep) {
  if (isWatched(ep)) return 'Rewatch →'
  if (isInProgress(ep)) return 'Continue →'
  return 'Play →'
}

function episodeActionClass(ep) {
  if (isWatched(ep)) return 'text-rose-400/70'
  if (isInProgress(ep)) return 'text-amber-300/90'
  return 'text-sky-400/70'
}

function goWatch(episodeId) {
  router.push({ name: 'watch', params: { id: episodeId } })
}

/** Play from the first episode of the active season, then continue in order. */
function playFromSeason() {
  const first = episodes.value[0]
  if (!first) return
  startSequential(props.id, allEpisodeIds.value, first.id)
  goWatch(first.id)
}

function continueWatching() {
  const row = continueRow.value
  if (!row?.id) return
  startSequential(props.id, allEpisodeIds.value, row.id)
  goWatch(row.id)
}

/** Shuffle every episode in the show; no repeats until the deck is empty. */
function shuffleAll() {
  const startId = startShuffle(props.id, allEpisodeIds.value)
  if (startId) goWatch(startId)
}

/** Clicking an episode arms sequential autoplay from that point. */
function playEpisode(ep) {
  startSequential(props.id, allEpisodeIds.value, ep.id)
  goWatch(ep.id)
}
</script>

<template>
  <div>
    <BackToLibraryButton />

    <p v-if="loading" class="text-sm text-zinc-500">Loading…</p>
    <p v-else-if="error" class="text-sm text-rose-400">{{ error }}</p>

    <template v-else-if="show">
      <div class="mb-10 flex flex-col gap-8 sm:flex-row sm:items-start">
        <img
          :src="show.posterUrl"
          :alt="show.title"
          class="w-full shrink-0 rounded-xl border border-white/10 object-cover shadow-2xl shadow-black/40"
          :class="
            show.posterSource === 'frame'
              ? 'max-w-sm aspect-video'
              : 'max-w-[180px] aspect-[2/3]'
          "
        />
        <div class="min-w-0 flex-1">
          <p class="mb-3 text-xs font-medium uppercase tracking-[0.22em] text-rose-400">
            {{ show.movieFranchise ? 'Movies' : 'Series' }}
          </p>
          <h1 class="text-4xl font-semibold tracking-tight text-white sm:text-5xl">
            {{ show.title }}
          </h1>
          <p v-if="show.tags?.length" class="mt-3 flex flex-wrap gap-2">
            <RouterLink
              v-for="tagId in show.tags"
              :key="tagId"
              :to="{ name: 'tag', params: { tagId } }"
              class="rounded-full border border-white/10 bg-zinc-900 px-3 py-1 text-xs text-zinc-300 transition hover:border-rose-500/40 hover:text-white"
            >
              {{ tagId === 'disney' ? 'Disney' : tagId }}
            </RouterLink>
          </p>
          <p class="mt-3 flex flex-wrap items-center gap-2 text-sm text-zinc-400">
            <span v-if="show.movieFranchise">
              {{ show.episodeCount }} movie{{ show.episodeCount === 1 ? '' : 's' }}
            </span>
            <span v-else>
              {{ show.seasonCount }} group{{ show.seasonCount === 1 ? '' : 's' }}
              · {{ show.episodeCount }} episode{{ show.episodeCount === 1 ? '' : 's' }}
            </span>
            <MediaBadges
              :cc="
                show.hasSubtitles
                  ? true
                  : show.hasPartialSubtitles || show.subtitleCoverage === 'partial'
                    ? 'partial'
                    : false
              "
              :even="
                show.hasEven
                  ? true
                  : show.hasPartialEven || show.evenCoverage === 'partial'
                    ? 'partial'
                    : false
              "
              :audio-langs="show.audioLangs || []"
            />
          </p>
        </div>
      </div>

      <div class="mb-8 flex flex-wrap items-center gap-3">
        <button
          v-if="continueRow"
          type="button"
          class="inline-flex items-center gap-3 rounded-xl bg-rose-600 px-6 py-3.5 text-base font-semibold text-white shadow-lg shadow-rose-950/50 transition hover:bg-rose-500"
          @click="continueWatching"
        >
          <svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M8 5.14v13.72L19 12 8 5.14z" />
          </svg>
          Continue
          <span v-if="continueRow.subtitle" class="font-medium text-rose-100">
            {{ continueRow.subtitle }}
          </span>
        </button>
        <button
          type="button"
          class="rounded-lg border px-4 py-2 text-sm font-medium transition disabled:opacity-40"
          :class="
            continueRow
              ? 'border-white/15 bg-zinc-900 text-zinc-200 hover:border-white/30 hover:text-white'
              : 'border-rose-500/40 bg-rose-500/15 text-rose-100 hover:bg-rose-500/25'
          "
          :disabled="!episodes.length"
          @click="playFromSeason"
        >
          {{ continueRow ? 'Play season' : 'Play' }}
        </button>
        <button
          type="button"
          class="rounded-lg border border-white/15 bg-zinc-900 px-4 py-2 text-sm font-medium text-zinc-200 transition hover:border-white/30 hover:text-white disabled:opacity-40"
          :disabled="allEpisodeIds.length < 2"
          @click="shuffleAll"
        >
          Shuffle
        </button>
      </div>

      <div v-if="seasons.length > 1" class="mb-6 flex flex-wrap gap-2">
        <button
          v-for="season in seasons"
          :key="seasonKey(season)"
          type="button"
          class="rounded-lg border px-3 py-1.5 text-xs font-medium transition"
          :class="
            activeSeasonKey === seasonKey(season)
              ? 'border-rose-500/50 bg-rose-500/15 text-rose-200'
              : 'border-white/10 bg-zinc-900 text-zinc-400 hover:border-white/20 hover:text-zinc-200'
          "
          @click="activeSeasonKey = seasonKey(season)"
        >
          {{ seasonLabel(season) }}
        </button>
      </div>
      <h2 v-else-if="activeSeason" class="mb-5 text-lg font-medium text-white">
        {{ seasonLabel(activeSeason) }}
      </h2>

      <ul class="divide-y divide-white/5 overflow-hidden rounded-xl border border-white/10 bg-zinc-900/60">
        <li v-for="ep in episodes" :key="ep.id">
          <button
            type="button"
            class="relative flex w-full items-center gap-4 px-4 py-3 text-left transition"
            :class="episodeRowClass(ep)"
            @click="playEpisode(ep)"
          >
            <img
              :src="ep.posterUrl"
              :alt="ep.title"
              class="h-14 w-24 shrink-0 rounded-md object-cover bg-zinc-800"
              :class="isWatched(ep) ? 'opacity-55 saturate-50' : ''"
              loading="lazy"
            />
            <div class="min-w-0 flex-1">
              <p class="flex flex-wrap items-center gap-2 text-xs font-medium uppercase tracking-wider">
                <span :class="episodeCodeClass(ep)">
                  {{ episodeLabel(ep) }}
                </span>
                <span
                  v-if="isWatched(ep)"
                  class="rounded border border-rose-500/45 bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold normal-case tracking-wider text-rose-200"
                >
                  Watched
                </span>
                <span
                  v-else-if="isInProgress(ep)"
                  class="rounded border border-amber-400/50 bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold normal-case tracking-wider text-amber-200"
                >
                  In progress
                </span>
              </p>
              <p
                class="truncate text-sm font-medium"
                :class="isWatched(ep) ? 'text-zinc-400' : 'text-white'"
              >
                {{ ep.title }}
              </p>
              <div
                v-if="isInProgress(ep)"
                class="mt-2 h-1.5 max-w-[12rem] overflow-hidden rounded-full bg-zinc-800"
                aria-hidden="true"
              >
                <div
                  class="h-full rounded-full bg-amber-400"
                  :style="{ width: `${Math.round(progressRatio(ep) * 100)}%` }"
                />
              </div>
            </div>
            <MediaBadges
              :cc="Boolean(ep.hasSubtitles)"
              :even="Boolean(ep.hasEven)"
              :audio-langs="ep.audioLangs || []"
            />
            <span
              class="hidden text-xs font-medium sm:inline"
              :class="episodeActionClass(ep)"
            >
              {{ episodeActionLabel(ep) }}
            </span>
          </button>
        </li>
      </ul>
    </template>
  </div>
</template>
