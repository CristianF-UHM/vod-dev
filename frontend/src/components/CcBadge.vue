<script setup>
defineProps({
  /** true = full CC, 'partial' = some episodes, false/null = none */
  status: { type: [Boolean, String], default: false },
})
</script>

<template>
  <span
    v-if="status === true || status === 'all'"
    class="inline-flex items-center gap-0.5 rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-300"
    title="Captions available"
  >
    CC
  </span>
  <span
    v-else-if="status === 'partial'"
    class="inline-flex items-center gap-0.5 rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-300"
    title="Captions missing on some episodes"
  >
    CC·
  </span>
  <span
    v-else
    class="inline-flex items-center gap-0.5 rounded border border-zinc-600/50 bg-zinc-800/80 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500"
    title="No captions — drop an .srt beside the video or extract failed (image-only subs)"
  >
    No CC
  </span>
</template>
