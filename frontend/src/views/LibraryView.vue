<script setup>
import { onMounted, ref } from 'vue'
import { fetchLibrary } from '../api'
import PosterCard from '../components/PosterCard.vue'

const loading = ref(true)
const error = ref(null)
const movies = ref([])
const series = ref([])

onMounted(async () => {
  try {
    const data = await fetchLibrary()
    movies.value = data.movies || []
    series.value = data.series || []
  } catch (e) {
    error.value = e.message || 'Could not load library'
  } finally {
    loading.value = false
  }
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
    <p class="mb-10 max-w-2xl text-sm leading-6 text-zinc-400">
      Scanned from local folders. Open a title to play, or a series to browse episodes.
    </p>

    <p v-if="loading" class="text-sm text-zinc-500">Loading library…</p>
    <p v-else-if="error" class="text-sm text-rose-400">{{ error }}</p>

    <template v-else>
      <section v-if="movies.length" class="mb-14">
        <h2 class="mb-5 text-lg font-medium text-white">Movies</h2>
        <div class="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          <PosterCard
            v-for="movie in movies"
            :key="movie.id"
            :to="{ name: 'movie', params: { id: movie.id } }"
            :poster-url="movie.posterUrl"
            :poster-source="movie.posterSource"
            :title="movie.title"
            :subtitle="movie.year ? String(movie.year) : ''"
          />
        </div>
      </section>

      <section v-if="series.length">
        <h2 class="mb-5 text-lg font-medium text-white">TV shows</h2>
        <div class="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          <PosterCard
            v-for="show in series"
            :key="show.id"
            :to="{ name: 'show', params: { id: show.id } }"
            :poster-url="show.posterUrl"
            :poster-source="show.posterSource"
            :title="show.title"
            :subtitle="`${show.seasonCount} season${show.seasonCount === 1 ? '' : 's'} · ${show.episodeCount} ep`"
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
