<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { fetchLibrary, fetchLibraryStatus, fetchProgress } from '../api'
import { onVisitLock } from '../access'
import PosterCard from '../components/PosterCard.vue'
import ShowMoreButton from '../components/ShowMoreButton.vue'
import {
  franchiseSubtitle,
  hasTag,
  isMovieFranchise,
  isTvShow,
  isUntagged,
  keepOrSample,
} from '../libraryRows'

const loading = ref(true)
const error = ref(null)
const movies = ref([])
const series = ref([])
const tags = ref([])
const continueWatching = ref([])
const remuxBusy = ref(false)
const remuxRemaining = ref(0)
const tvPicks = ref([])
const moviePicks = ref([])
const franchisePicks = ref([])
const tagPicks = ref({})

let pollTimer = null
let lastUpdated = 0
let stopLockWatch = null

const hasContinueRow = computed(() => continueWatching.value.length > 0)
const hasTvRow = computed(() => tvPicks.value.length > 0)
const hasMoviesRow = computed(() => franchisePicks.value.length > 0 || moviePicks.value.length > 0)
const untaggedMovies = computed(() => movies.value.filter((movie) => isUntagged(movie)))
const tvShows = computed(() => series.value.filter((show) => isTvShow(show) && isUntagged(show)))
const movieFranchises = computed(() =>
  series.value.filter((show) => isMovieFranchise(show) && isUntagged(show))
)
const homeTags = computed(() =>
  (tags.value || []).filter(
    (tag) =>
      movies.value.some((movie) => hasTag(movie, tag.id)) ||
      series.value.some((show) => hasTag(show, tag.id))
  )
)

function tagPool(tagId) {
  return [
    ...series.value.filter((show) => hasTag(show, tagId)),
    ...movies.value.filter((movie) => hasTag(movie, tagId)),
  ]
}

function refreshHomeRows() {
  tvPicks.value = keepOrSample(tvPicks.value, tvShows.value)
  franchisePicks.value = keepOrSample(franchisePicks.value, movieFranchises.value)
  moviePicks.value = keepOrSample(moviePicks.value, untaggedMovies.value)
  const next = {}
  for (const tag of homeTags.value) {
    next[tag.id] = keepOrSample(tagPicks.value[tag.id] || [], tagPool(tag.id))
  }
  tagPicks.value = next
}

async function loadLibrary() {
  const data = await fetchLibrary()
  movies.value = data.movies || []
  series.value = data.series || []
  tags.value = data.tags || []
  refreshHomeRows()
}

async function loadProgress() {
  try {
    const data = await fetchProgress()
    continueWatching.value = data.continueWatching || []
  } catch {
    continueWatching.value = []
  }
}

async function pollStatus() {
  try {
    const status = await fetchLibraryStatus()
    const queue = status.queue || {}
    const busy = Boolean(queue.busy) || Boolean(status.scanning)
    remuxBusy.value = busy
    remuxRemaining.value = (queue.pending || 0) + (queue.active || 0)

    if (status.lastUpdated && status.lastUpdated !== lastUpdated) {
      lastUpdated = status.lastUpdated
      await loadLibrary()
    }

    if (!busy && pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  } catch {
    /* status is best-effort while remux / boot runs */
  }
}

function startPolling() {
  if (pollTimer) return
  pollTimer = setInterval(pollStatus, 5000)
}

function continueTo(row) {
  return { name: 'watch', params: { id: row.id } }
}

onMounted(async () => {
  stopLockWatch = onVisitLock(async () => {
    try {
      await Promise.all([loadLibrary(), loadProgress()])
    } catch (e) {
      error.value = e.message || 'Could not load library'
    }
  })
  try {
    await Promise.all([loadLibrary(), loadProgress()])
    await pollStatus()
    if (remuxBusy.value) startPolling()
  } catch (e) {
    error.value = e.message || 'Could not load library'
  } finally {
    loading.value = false
  }
})

onUnmounted(() => {
  if (pollTimer) clearInterval(pollTimer)
  if (stopLockWatch) stopLockWatch()
})
</script>

<template>
  <div>
    <p class="mb-3 text-xs font-medium uppercase tracking-[0.22em] text-rose-400">
      Your library
    </p>
    <h1 class="mb-2 text-4xl font-semibold tracking-tight text-white sm:text-5xl">
      Movies &amp; shows
    </h1>
    <p class="mb-2 max-w-2xl text-sm leading-6 text-zinc-400">
      Open a row to browse more, or pick a title to play.
    </p>
    <p v-if="remuxBusy" class="mb-10 text-xs text-amber-400/90">
      Converting {{ remuxRemaining }} file{{ remuxRemaining === 1 ? '' : 's' }} in the background…
    </p>
    <div v-else class="mb-10" aria-hidden="true" />

    <p v-if="loading" class="text-sm text-zinc-500">Loading library…</p>
    <p v-else-if="error" class="text-sm text-rose-400">{{ error }}</p>

    <template v-else>
      <section
        v-if="hasContinueRow"
        :class="hasTvRow || hasMoviesRow || homeTags.length ? 'mb-[22px]' : 'mb-14'"
      >
        <h2 class="mb-5 text-lg font-medium text-white">Continue watching</h2>
        <div class="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          <PosterCard
            v-for="row in continueWatching"
            :key="`cw-${row.id}`"
            :to="continueTo(row)"
            :poster-url="row.posterUrl"
            :poster-source="row.posterSource || 'title'"
            :title="row.title"
            :subtitle="row.subtitle || ''"
            :progress="
              row.duration > 0 ? Math.min(1, row.position / row.duration) : 0
            "
          />
        </div>
      </section>

      <section
        v-if="hasTvRow"
        :class="[
          hasMoviesRow || homeTags.length ? 'mb-[22px]' : 'mb-14',
          hasContinueRow ? 'border-t border-sky-400/45 pt-[14px]' : '',
        ]"
      >
        <div class="mb-5 flex items-center justify-between gap-4">
          <RouterLink
            :to="{ name: 'shows' }"
            class="text-lg font-medium text-white transition hover:text-rose-300"
          >
            TV
          </RouterLink>
          <ShowMoreButton :to="{ name: 'shows' }" />
        </div>
        <div class="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          <PosterCard
            v-for="show in tvPicks"
            :key="show.id"
            :to="{ name: 'show', params: { id: show.id } }"
            :poster-url="show.posterUrl"
            :poster-source="show.posterSource"
            :title="show.title"
            :subtitle="`${show.seasonCount} season${show.seasonCount === 1 ? '' : 's'} · ${show.episodeCount} ep`"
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
        </div>
      </section>

      <section
        v-if="hasMoviesRow"
        :class="[
          homeTags.length ? 'mb-[22px]' : 'mb-14',
          hasContinueRow || hasTvRow ? 'border-t border-sky-400/45 pt-[14px]' : '',
        ]"
      >
        <div class="mb-5 flex items-center justify-between gap-4">
          <RouterLink
            :to="{ name: 'movies' }"
            class="text-lg font-medium text-white transition hover:text-rose-300"
          >
            Movies
          </RouterLink>
          <ShowMoreButton :to="{ name: 'movies' }" />
        </div>
        <div class="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          <PosterCard
            v-for="show in franchisePicks"
            :key="`franchise-${show.id}`"
            :to="{ name: 'show', params: { id: show.id } }"
            :poster-url="show.posterUrl"
            :poster-source="show.posterSource"
            :title="show.title"
            :subtitle="franchiseSubtitle(show)"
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
          <PosterCard
            v-for="movie in moviePicks"
            :key="movie.id"
            :to="{ name: 'movie', params: { id: movie.id } }"
            :poster-url="movie.posterUrl"
            :poster-source="movie.posterSource"
            :title="movie.title"
            :subtitle="movie.year ? String(movie.year) : ''"
            :cc="Boolean(movie.hasSubtitles)"
            :even="Boolean(movie.hasEven)"
            :audio-langs="movie.audioLangs || []"
          />
        </div>
      </section>

      <section
        v-for="(tag, index) in homeTags"
        :key="tag.id"
        :class="[
          index < homeTags.length - 1 ? 'mb-[22px]' : 'mb-14',
          hasContinueRow || hasTvRow || hasMoviesRow || index > 0
            ? 'border-t border-sky-400/45 pt-[14px]'
            : '',
        ]"
      >
        <div class="mb-5 flex items-center justify-between gap-4">
          <RouterLink
            :to="{ name: 'tag', params: { tagId: tag.id } }"
            class="text-lg font-medium text-white transition hover:text-rose-300"
          >
            {{ tag.label }}
          </RouterLink>
          <ShowMoreButton :to="{ name: 'tag', params: { tagId: tag.id } }" />
        </div>
        <div class="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          <PosterCard
            v-for="item in tagPicks[tag.id] || []"
            :key="`${tag.id}-${item.id}`"
            :to="
              item.type === 'series'
                ? { name: 'show', params: { id: item.id } }
                : { name: 'movie', params: { id: item.id } }
            "
            :poster-url="item.posterUrl"
            :poster-source="item.posterSource"
            :title="item.title"
            :subtitle="
              item.type === 'series'
                ? isMovieFranchise(item)
                  ? franchiseSubtitle(item)
                  : `${item.seasonCount} season${item.seasonCount === 1 ? '' : 's'} · ${item.episodeCount} ep`
                : item.year
                  ? String(item.year)
                  : ''
            "
            :cc="
              item.type === 'series'
                ? item.hasSubtitles
                  ? true
                  : item.hasPartialSubtitles || item.subtitleCoverage === 'partial'
                    ? 'partial'
                    : false
                : Boolean(item.hasSubtitles)
            "
            :even="
              item.type === 'series'
                ? item.hasEven
                  ? true
                  : item.hasPartialEven || item.evenCoverage === 'partial'
                    ? 'partial'
                    : false
                : Boolean(item.hasEven)
            "
            :audio-langs="item.audioLangs || []"
          />
        </div>
      </section>

      <p
        v-if="!movies.length && !series.length"
        class="rounded-xl border border-white/10 bg-zinc-900/60 px-5 py-8 text-sm text-zinc-400"
      >
        Library is empty. Add files under
        <code class="text-zinc-300">resources/Movies</code>
        or
        <code class="text-zinc-300">resources/TV</code>
        and restart the backend.
      </p>
    </template>
  </div>
</template>
