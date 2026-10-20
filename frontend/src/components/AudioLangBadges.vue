<script setup>
import { computed } from 'vue'

const props = defineProps({
  /** e.g. ['en','jp','es'] */
  langs: { type: Array, default: () => [] },
})

const codes = computed(() =>
  (props.langs || [])
    .map((l) => String(l || '').toLowerCase())
    .filter(Boolean)
    .map((l) => (l === 'ja' ? 'jp' : l))
    .map((l) => l.toUpperCase().slice(0, 2))
)

const title = computed(() => {
  if (codes.value.length === 0) return ''
  if (codes.value.length === 1) return `Audio: ${codes.value[0]}`
  return `Audio: ${codes.value.join(' + ')}`
})
</script>

<template>
  <span
    v-if="codes.length"
    class="inline-flex items-center gap-0.5"
    :title="title"
  >
    <span
      v-for="code in codes"
      :key="code"
      class="rounded border border-sky-500/40 bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-sky-300"
    >
      {{ code }}
    </span>
  </span>
</template>
