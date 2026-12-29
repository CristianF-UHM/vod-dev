<script setup>
defineProps({
  to: { type: [String, Object], required: true },
})
</script>

<template>
  <RouterLink
    :to="to"
    class="inline-flex min-h-12 min-w-[9.5rem] items-center justify-center rounded-xl border border-sky-300/55 bg-sky-500/30 px-6 py-3 text-base font-semibold tracking-wide text-sky-50 shadow-md shadow-sky-950/50 transition hover:border-sky-200/80 hover:bg-sky-400/40 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-300"
  >
    Show more
  </RouterLink>
</template>
