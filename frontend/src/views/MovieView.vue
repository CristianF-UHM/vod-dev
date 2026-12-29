<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { fetchMovie, fetchProgressItem } from '../api'
import { setPageAudience } from '../access'
import BackToLibraryButton from '../components/BackToLibraryButton.vue'
import MediaBadges from '../components/MediaBadges.vue'

const props = defineProps({
  id: { type: String, required: true },
})

const loading = ref(true)
const error = ref(null)
const movie = ref(null)
/** @type {import('vue').Ref<null | { position: number, duration: number, completed?: boolean }>} */
const progress = ref(null)

const canContinue = computed(() => {
  const p = progress.value
  if (!p || p.completed) return false
  return (p.position || 0) >= 5 && (p.duration || 0) > 0
})

const continueLabel = computed(() => {
  const p = progress.value
  if (!p?.duration) return 'Continue'
  const left = Math.max(0, Math.round(p.duration - p.position))
  if (left < 60) return `Continue · ${left}s left`
  return `Continue · ${Math.round(left / 60)} min left`
})

onMounted(async () => {
  try {
    movie.value = await fetchMovie(props.id)
    setPageAudience(movie.value?.audience)
    try {
      progress.value = await fetchProgressItem(props.id)
    } catch {
      progress.value = null
    }
  } catch (e) {
    error.value = e.message || 'Movie not found'
    setPageAudience('full')
  } finally {
    loading.value = false
  }
})

onUnmounted(() => {
  setPageAudience(null)
})
</script>

<template>
  <div>
    <BackToLibraryButton />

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
        <p v-if="movie.tags?.length" class="mt-3 flex flex-wrap gap-2">
          <RouterLink
            v-for="tagId in movie.tags"
            :key="tagId"
            :to="{ name: 'tag', params: { tagId } }"
            class="rounded-full border border-white/10 bg-zinc-900 px-3 py-1 text-xs text-zinc-300 transition hover:border-rose-500/40 hover:text-white"
          >
            {{ tagId === 'disney' ? 'Disney' : tagId }}
          </RouterLink>
        </p>
        <p class="mt-4 flex flex-wrap items-center gap-2 text-sm leading-6 text-zinc-400">
          <span>Local file</span>
          <MediaBadges
            :cc="Boolean(movie.hasSubtitles)"
            :even="Boolean(movie.hasEven)"
            :audio-langs="movie.audioLangs || []"
          />
          <span v-if="!movie.hasSubtitles" class="text-zinc-500">
            — drop an .srt beside the file if needed
          </span>
        </p>
        <div class="mt-8 flex flex-wrap gap-3">
          <RouterLink
            v-if="canContinue"
            :to="{ name: 'watch', params: { id: movie.id } }"
            class="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-5 py-2.5 text-sm font-medium text-white transition hover:bg-rose-500"
          >
            <svg class="h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M8 5.14v13.72L19 12 8 5.14z" />
            </svg>
            {{ continueLabel }}
          </RouterLink>
          <RouterLink
            :to="{ name: 'watch', params: { id: movie.id } }"
            class="inline-flex items-center gap-2 rounded-lg border px-5 py-2.5 text-sm font-medium transition"
            :class="
              canContinue
                ? 'border-white/15 bg-zinc-900 text-zinc-200 hover:border-white/30 hover:text-white'
                : 'border-transparent bg-rose-600 text-white hover:bg-rose-500'
            "
          >
            <svg
              v-if="!canContinue"
              class="h-4 w-4"
              viewBox="0 0 24 24"
              fill="currentColor"
              aria-hidden="true"
            >
              <path d="M8 5.14v13.72L19 12 8 5.14z" />
            </svg>
            {{ canContinue ? 'Play from start' : 'Play' }}
          </RouterLink>
        </div>
      </div>
    </div>
  </div>
</template>
