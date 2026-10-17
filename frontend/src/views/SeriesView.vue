<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { fetchSeries } from '../api'
import MediaBadges from '../components/MediaBadges.vue'
import { flattenEpisodeIds, startSequential, startShuffle } from '../playlist'

const props = defineProps({
  id: { type: String, required: true },
})

const router = useRouter()
const loading = ref(true)
const error = ref(null)
const show = ref(null)
const activeSeason = ref(null)

const seasons = computed(() => show.value?.seasons || [])
const episodes = computed(() => {
  const season = seasons.value.find((s) => s.number === activeSeason.value)
  return season?.episodes || []
})
const allEpisodeIds = computed(() => flattenEpisodeIds(show.value))

async function load() {
  loading.value = true
  error.value = null
  try {
    show.value = await fetchSeries(props.id)
    activeSeason.value = show.value.seasons?.[0]?.number ?? null
  } catch (e) {
    error.value = e.message || 'Series not found'
    show.value = null
  } finally {
    loading.value = false
  }
}

onMounted(load)
watch(() => props.id, load)

function seasonLabel(num) {
  return num === 0 ? 'Specials' : `Season ${num}`
}

function episodeLabel(ep) {
  if (ep.season === 0) {
    return `Special ${String(ep.episode).padStart(2, '0')}`
  }
  const s = String(ep.season).padStart(2, '0')
  const e = String(ep.episode).padStart(2, '0')
  return `S${s}E${e}`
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
    <RouterLink
      to="/"
      class="mb-8 inline-flex text-xs font-medium uppercase tracking-[0.18em] text-zinc-500 transition hover:text-rose-400"
    >
      ← Library
    </RouterLink>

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
            Series
          </p>
          <h1 class="text-4xl font-semibold tracking-tight text-white sm:text-5xl">
            {{ show.title }}
          </h1>
          <p class="mt-3 flex flex-wrap items-center gap-2 text-sm text-zinc-400">
            <span>
              {{ show.seasonCount }} season{{ show.seasonCount === 1 ? '' : 's' }}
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
              :audio-langs="show.audioLangs || []"
            />
          </p>
          <div class="mt-6 flex flex-wrap gap-3">
            <button
              type="button"
              class="rounded-lg border border-rose-500/40 bg-rose-500/15 px-4 py-2 text-sm font-medium text-rose-100 transition hover:bg-rose-500/25 disabled:opacity-40"
              :disabled="!episodes.length"
              @click="playFromSeason"
            >
              Play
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
        </div>
      </div>

      <div v-if="seasons.length > 1" class="mb-6 flex flex-wrap gap-2">
        <button
          v-for="season in seasons"
          :key="season.number"
          type="button"
          class="rounded-lg border px-3 py-1.5 text-xs font-medium transition"
          :class="
            activeSeason === season.number
              ? 'border-rose-500/50 bg-rose-500/15 text-rose-200'
              : 'border-white/10 bg-zinc-900 text-zinc-400 hover:border-white/20 hover:text-zinc-200'
          "
          @click="activeSeason = season.number"
        >
          {{ seasonLabel(season.number) }}
        </button>
      </div>
      <h2 v-else-if="activeSeason != null" class="mb-5 text-lg font-medium text-white">
        {{ seasonLabel(activeSeason) }}
      </h2>

      <ul class="divide-y divide-white/5 overflow-hidden rounded-xl border border-white/10 bg-zinc-900/60">
        <li v-for="ep in episodes" :key="ep.id">
          <button
            type="button"
            class="flex w-full items-center gap-4 px-4 py-3 text-left transition hover:bg-white/5"
            @click="playEpisode(ep)"
          >
            <img
              :src="ep.posterUrl"
              :alt="ep.title"
              class="h-14 w-24 shrink-0 rounded-md object-cover bg-zinc-800"
              loading="lazy"
            />
            <div class="min-w-0 flex-1">
              <p class="text-xs font-medium uppercase tracking-wider text-rose-400/80">
                {{ episodeLabel(ep) }}
              </p>
              <p class="truncate text-sm font-medium text-white">{{ ep.title }}</p>
            </div>
            <MediaBadges
              :cc="Boolean(ep.hasSubtitles)"
              :audio-langs="ep.audioLangs || []"
            />
            <span class="hidden text-xs text-zinc-500 sm:inline">Play →</span>
          </button>
        </li>
      </ul>
    </template>
  </div>
</template>
