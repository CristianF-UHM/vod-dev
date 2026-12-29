<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { fetchLibrary } from '../api'
import { onVisitLock } from '../access'
import BackToLibraryButton from '../components/BackToLibraryButton.vue'
import PosterCard from '../components/PosterCard.vue'
import { franchiseSubtitle, hasTag, isMovieFranchise, isTvShow, isUntagged } from '../libraryRows'

const route = useRoute()
const loading = ref(true)
const error = ref(null)
const movies = ref([])
const series = ref([])
const tags = ref([])

const kind = computed(() => {
  if (route.name === 'shows') return 'shows'
  if (route.name === 'tag') return 'tag'
  return 'movies'
})

const tagId = computed(() => String(route.params.tagId || ''))
const tagLabel = computed(() => {
  const hit = tags.value.find((tag) => tag.id === tagId.value)
  return hit?.label || tagId.value
})

const heading = computed(() => {
  if (kind.value === 'shows') return 'TV shows'
  if (kind.value === 'tag') return tagLabel.value
  return 'Movies'
})

const movieItems = computed(() => {
  if (kind.value === 'shows') return []
  if (kind.value === 'tag') return movies.value.filter((movie) => hasTag(movie, tagId.value))
  return movies.value.filter((movie) => isUntagged(movie))
})

const tvShows = computed(() => series.value.filter((show) => isTvShow(show) && isUntagged(show)))
const movieFranchises = computed(() =>
  series.value.filter((show) => isMovieFranchise(show) && isUntagged(show))
)
const taggedShows = computed(() =>
  kind.value === 'tag' ? series.value.filter((show) => hasTag(show, tagId.value)) : []
)

async function load() {
  loading.value = true
  error.value = null
  try {
    const data = await fetchLibrary()
    movies.value = data.movies || []
    series.value = data.series || []
    tags.value = data.tags || []
  } catch (e) {
    error.value = e.message || 'Could not load library'
  } finally {
    loading.value = false
  }
}

let stopLockWatch = null

onMounted(() => {
  stopLockWatch = onVisitLock(() => {
    load()
  })
  load()
})
onUnmounted(() => {
  if (stopLockWatch) stopLockWatch()
})
watch(() => route.fullPath, load)
</script>

<template>
  <div>
    <BackToLibraryButton />

    <p class="mb-3 text-xs font-medium uppercase tracking-[0.22em] text-rose-400">
      {{ kind === 'tag' ? 'Tag' : 'Browse' }}
    </p>
    <h1 class="mb-8 text-4xl font-semibold tracking-tight text-white sm:text-5xl">
      {{ heading }}
    </h1>

    <p v-if="loading" class="text-sm text-zinc-500">Loading library…</p>
    <p v-else-if="error" class="text-sm text-rose-400">{{ error }}</p>

    <div
      v-else-if="kind === 'shows'"
      class="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
    >
      <PosterCard
        v-for="show in tvShows"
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

    <div
      v-else
      class="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
    >
      <PosterCard
        v-for="show in kind === 'movies' ? movieFranchises : taggedShows"
        :key="`franchise-${show.id}`"
        :to="{ name: 'show', params: { id: show.id } }"
        :poster-url="show.posterUrl"
        :poster-source="show.posterSource"
        :title="show.title"
        :subtitle="
          isMovieFranchise(show)
            ? franchiseSubtitle(show)
            : `${show.seasonCount} season${show.seasonCount === 1 ? '' : 's'} · ${show.episodeCount} ep`
        "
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
        v-for="movie in movieItems"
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

    <p
      v-if="!loading && !error && kind === 'shows' && !tvShows.length"
      class="text-sm text-zinc-500"
    >
      No TV shows in the library.
    </p>
    <p
      v-else-if="!loading && !error && kind === 'movies' && !movieItems.length && !movieFranchises.length"
      class="text-sm text-zinc-500"
    >
      No titles in this list.
    </p>
    <p
      v-else-if="!loading && !error && kind === 'tag' && !movieItems.length && !taggedShows.length"
      class="text-sm text-zinc-500"
    >
      No titles in this list.
    </p>
  </div>
</template>
