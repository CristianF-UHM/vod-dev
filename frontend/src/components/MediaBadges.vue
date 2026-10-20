<script setup>
import CcBadge from './CcBadge.vue'
import AudioLangBadges from './AudioLangBadges.vue'

defineProps({
  cc: { type: [Boolean, String], default: null },
  audioLangs: { type: Array, default: () => [] },
})
</script>

<template>
  <span class="inline-flex flex-wrap items-center gap-1">
    <CcBadge v-if="cc !== null && cc !== undefined" :status="cc" />
    <AudioLangBadges :langs="audioLangs" />
  </span>
</template>
