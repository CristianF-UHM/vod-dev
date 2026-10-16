<script setup>
import { computed } from 'vue'

const props = defineProps({
  to: { type: [String, Object], required: true },
  posterUrl: { type: String, required: true },
  title: { type: String, required: true },
  subtitle: { type: String, default: '' },
  /** 'frame' = screenshot (landscape); 'external' / 'title' = poster-style (portrait) */
  posterSource: { type: String, default: 'title' },
})

const isLandscape = computed(() => props.posterSource === 'frame')
</script>

<template>
  <RouterLink
    :to="to"
    class="group block overflow-hidden rounded-xl border border-white/10 bg-zinc-900/80 ring-1 ring-white/5 transition hover:border-rose-500/40 hover:ring-rose-500/20"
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
    </div>
    <div class="px-3 py-3">
      <p class="truncate text-sm font-medium text-white">{{ title }}</p>
      <p v-if="subtitle" class="mt-0.5 truncate text-xs text-zinc-500">{{ subtitle }}</p>
    </div>
  </RouterLink>
</template>
