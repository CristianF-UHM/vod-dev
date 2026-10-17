<script setup>
import { onMounted, ref } from 'vue'
import { fetchMovie } from '../api'
import MediaBadges from '../components/MediaBadges.vue'

const props = defineProps({
  id: { type: String, required: true },
})

const loading = ref(true)
const error = ref(null)
const movie = ref(null)

onMounted(async () => {
  try {
    movie.value = await fetchMovie(props.id)
  } catch (e) {
    error.value = e.message || 'Movie not found'
  } finally {
    loading.value = false
  }
})
</script>

<template>
  <div>
    <RouterLink
      to="/"
      class="mb-8 inline-flex text-xs font-medium uppercase tracking-[0.18em] text-zinc-500 transition hover:text-rose-400"
    >
      ← Library
    </RouterLink>

    <p v-if="loading" class="text-sm text-zinc-500">Loading…</p>
    <p v-else-if="error" class="text-sm text-rose-400">{{ error }}</p>

    <div v-else-if="movie" class="flex flex-col gap-8 sm:flex-row sm:items-start">
      <img
        :src="movie.posterUrl"
        :alt="movie.title"
        class="w-full shrink-0 rounded-xl border border-white/10 object-cover shadow-2xl shadow-black/40"
        :class="
          movie.posterSource === 'frame'
            ? 'max-w-md aspect-video'
            : 'max-w-[220px] aspect-[2/3]'
        "
      />
      <div class="min-w-0 flex-1">
        <p class="mb-3 text-xs font-medium uppercase tracking-[0.22em] text-rose-400">Movie</p>
        <h1 class="text-4xl font-semibold tracking-tight text-white sm:text-5xl">
          {{ movie.title }}
        </h1>
        <p v-if="movie.year" class="mt-2 text-sm text-zinc-400">{{ movie.year }}</p>
        <p class="mt-4 flex flex-wrap items-center gap-2 text-sm leading-6 text-zinc-400">
          <span>Local file</span>
          <MediaBadges
            :cc="Boolean(movie.hasSubtitles)"
            :audio-langs="movie.audioLangs || []"
          />
          <span v-if="!movie.hasSubtitles" class="text-zinc-500">
            — drop an .srt beside the file if needed
          </span>
        </p>
        <RouterLink
          :to="{ name: 'watch', params: { id: movie.id } }"
          class="mt-8 inline-flex items-center gap-2 rounded-lg bg-rose-600 px-5 py-2.5 text-sm font-medium text-white transition hover:bg-rose-500"
        >
          <svg class="h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M8 5.14v13.72L19 12 8 5.14z" />
          </svg>
          Play
        </RouterLink>
      </div>
    </div>
  </div>
</template>
