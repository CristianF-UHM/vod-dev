<script setup>
import CcBadge from './CcBadge.vue'
import EvenBadge from './EvenBadge.vue'
import AudioLangBadges from './AudioLangBadges.vue'

defineProps({
  cc: { type: [Boolean, String], default: null },
  /** true | 'partial' when an Even Volume file exists; false hides the badge */
  even: { type: [Boolean, String], default: false },
  audioLangs: { type: Array, default: () => [] },
})
</script>

<template>
  <span class="inline-flex flex-wrap items-center gap-1">
    <CcBadge v-if="cc !== null && cc !== undefined" :status="cc" />
    <EvenBadge :status="even" />
    <AudioLangBadges :langs="audioLangs" />
  </span>
</template>
