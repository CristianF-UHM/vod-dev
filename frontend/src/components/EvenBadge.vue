<script setup>
defineProps({
  /** true = every item, 'partial' = some episodes */
  status: { type: [Boolean, String], default: false },
})
</script>

<template>
  <span
    v-if="status === true || status === 'all' || status === 'partial'"
    class="inline-flex items-center gap-0.5 rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200"
    :title="
      status === 'partial'
        ? 'Even Volume on some episodes'
        : 'Even Volume available'
    "
  >
    {{ status === 'partial' ? 'EV·' : 'EV' }}
    <svg class="h-2.5 w-2.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M4 9v6h4l5 4V5L8 9H4z" />
      <path
        d="M16 8.5a4.5 4.5 0 0 1 0 7"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
      />
    </svg>
  </span>
</template>
