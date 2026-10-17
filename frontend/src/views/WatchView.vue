<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import { fetchItem, subtitleUrl, videoUrl } from '../api'
import MediaBadges from '../components/MediaBadges.vue'

const props = defineProps({
  id: { type: String, required: true },
})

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

const stream = computed(() =>
  videoUrl(props.id, audioTracks.value.length > 1 ? selectedAudioLang.value : null)
)

async function resolveMeta() {
  loading.value = true
  error.value = null
  playing.value = false
  hasSubtitles.value = false
  subtitleTracks.value = []
  audioTracks.value = []
  audioLangs.value = []
  selectedAudioLang.value = 'en'
  posterSrc.value = null

  try {
    const item = await fetchItem(props.id)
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
    }

    audioTracks.value = Array.isArray(item.audioTracks) ? item.audioTracks : []
    audioLangs.value = Array.isArray(item.audioLangs)
      ? item.audioLangs
      : audioTracks.value.map((t) => t.lang).filter(Boolean)
    const preferred =
      audioTracks.value.find((t) => t.lang === 'en') || audioTracks.value[0]
    selectedAudioLang.value = preferred?.lang || 'en'

    if (item.type === 'episode') {
      const s = String(item.season).padStart(2, '0')
      const e = String(item.episode).padStart(2, '0')
      title.value = `${item.seriesTitle || 'Show'} · S${s}E${e} · ${item.title}`
      backTo.value = item.seriesId
        ? { name: 'show', params: { id: item.seriesId } }
        : { name: 'library' }
    } else {
      title.value = item.title
      backTo.value = { name: 'movie', params: { id: item.id } }
    }
  } catch (e) {
    error.value = e.message || 'Could not load playback info'
    title.value = 'Playback'
    backTo.value = { name: 'library' }
  } finally {
    loading.value = false
  }
}

onMounted(resolveMeta)
watch(() => props.id, resolveMeta)

function playVideo() {
  playing.value = true
}

function selectAudio(lang) {
  if (selectedAudioLang.value === lang) return
  selectedAudioLang.value = lang
  // Remount <video> with the other language file (works in every browser).
  if (playing.value) {
    playing.value = false
    requestAnimationFrame(() => {
      playing.value = true
    })
  }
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

    <p v-if="loading" class="mb-6 text-sm text-zinc-500">Loading…</p>
    <p v-else-if="error" class="mb-6 text-sm text-rose-400">{{ error }}</p>

    <template v-else>
      <p class="mb-3 text-xs font-medium uppercase tracking-[0.22em] text-rose-400">Now playing</p>
      <h1 class="mb-4 text-3xl font-semibold tracking-tight text-white sm:text-4xl">
        {{ title }}
      </h1>
      <p class="mb-6 flex flex-wrap items-center gap-2 text-sm text-zinc-400">
        <MediaBadges :cc="hasSubtitles" :audio-langs="audioLangs" />
        <span v-if="!hasSubtitles" class="text-zinc-500">
          No captions — add a matching .srt next to the video and restart the backend
        </span>
      </p>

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
              :key="`player-${selectedAudioLang}`"
              class="absolute inset-0 h-full w-full bg-black object-contain"
              :src="stream"
              controls
              autoplay
              playsinline
              crossorigin="anonymous"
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
        </div>

        <div class="flex items-start justify-between gap-6 px-6 py-5">
          <div>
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
          <span
            class="rounded-full border border-rose-500/30 bg-rose-500/10 px-3 py-1 text-xs font-medium text-rose-300"
          >
            Local
          </span>
        </div>
      </article>
    </template>
  </div>
</template>
