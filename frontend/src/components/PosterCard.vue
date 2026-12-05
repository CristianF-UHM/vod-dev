<script setup>
import { computed } from 'vue'
import MediaBadges from './MediaBadges.vue'

const props = defineProps({
  to: { type: [String, Object], required: true },
  posterUrl: { type: String, required: true },
  title: { type: String, required: true },
  subtitle: { type: String, default: '' },
  /** 'frame' = screenshot (landscape); 'external' / 'title' = poster-style (portrait) */
  posterSource: { type: String, default: 'title' },
  /** true | false | 'partial' — captions availability */
  cc: { type: [Boolean, String], default: null },
  /** true | 'partial' when Even Volume is available */
  even: { type: [Boolean, String], default: false },
  /** e.g. ['en','jp'] */
  audioLangs: { type: Array, default: () => [] },
  /** 0–1 watch progress for Continue Watching cards */
  progress: { type: Number, default: null },
})

const isLandscape = computed(() => props.posterSource === 'frame')
const showBadges = computed(
  () =>
    (props.cc !== null && props.cc !== undefined) ||
    props.even === true ||
    props.even === 'partial' ||
    (props.audioLangs && props.audioLangs.length > 0)
)
const progressPct = computed(() => {
  if (props.progress == null || Number.isNaN(props.progress)) return null
  return Math.max(0, Math.min(100, Math.round(props.progress * 100)))
})
</script>

<template>
  <RouterLink
    :to="to"
    class="group block overflow-hidden rounded-xl border border-white/10 bg-zinc-900/80 ring-1 ring-white/5 transition hover:border-rose-500/40 hover:ring-rose-500/20 focus:outline-none"
  >
    <div
      class="relative overflow-hidden bg-zinc-800"
      :class="isLandscape ? 'aspect-video' : 'aspect-[2/3]'"
    >
      <img
        :src="posterUrl"
        :alt="title"
        class="h-full w-full object-cover transition duration-500 group-hover:scale-[1.04] group-hover:brightness-110"
        loading="lazy"
      />
      <div
        class="pointer-events-none absolute inset-0 bg-gradient-to-t from-zinc-950/90 via-transparent to-transparent opacity-80"
      />
      <div v-if="showBadges" class="absolute right-2 top-2 z-10 max-w-[calc(100%-1rem)]">
        <MediaBadges :cc="cc" :even="even" :audio-langs="audioLangs" />
      </div>
      <div
        v-if="progressPct != null && progressPct > 0"
        class="absolute inset-x-0 bottom-0 h-1 bg-zinc-950/50"
        aria-hidden="true"
      >
        <div class="h-full bg-rose-500" :style="{ width: `${progressPct}%` }" />
      </div>
    </div>
    <div class="px-3 py-3">
      <p class="truncate text-sm font-medium text-white">{{ title }}</p>
      <p v-if="subtitle" class="mt-0.5 truncate text-xs text-zinc-500">{{ subtitle }}</p>
    </div>
  </RouterLink>
</template>
