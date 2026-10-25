<script setup>
const hostLabel = typeof window !== 'undefined' ? window.location.host : ''
</script>

<template>
  <div class="min-h-screen bg-zinc-950 text-zinc-100">
    <div
      class="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(225,29,72,0.18),_transparent_55%)]"
    />

    <header class="relative z-10 border-b border-white/5 bg-zinc-950/80 backdrop-blur">
      <div class="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-6 py-4 sm:py-5">
        <RouterLink to="/" class="flex items-center gap-3">
          <span
            class="flex h-9 w-9 items-center justify-center rounded-lg bg-rose-600 font-semibold tracking-tight"
          >
            V
          </span>
          <div>
            <p class="text-sm font-semibold tracking-wide text-white">Lumen</p>
            <p class="text-xs text-zinc-400">Local video on demand</p>
          </div>
        </RouterLink>
        <p class="shrink-0 text-center text-xs leading-5 text-zinc-400">
          Skip shortcuts:
          <span class="ml-1.5 text-zinc-200">→ ↓ →</span> +10s
          <span class="mx-1.5 text-zinc-600" aria-hidden="true">·</span>
          <span class="text-zinc-200">→ ↑ →</span> +80s
          <span class="mx-1.5 text-zinc-600" aria-hidden="true">·</span>
          <span class="text-zinc-200">← ↓ ←</span> −10s
          <span class="mx-1.5 text-zinc-600" aria-hidden="true">·</span>
          <span class="text-zinc-200">← ↑ ←</span> −80s
        </p>
        <p class="truncate text-right text-[11px] text-zinc-500 sm:text-xs">
          Streaming via {{ hostLabel || 'LAN' }}
        </p>
      </div>
    </header>

    <main class="relative z-10 mx-auto max-w-6xl px-6 py-12">
      <RouterView />
    </main>
  </div>
</template>
