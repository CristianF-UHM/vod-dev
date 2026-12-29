<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { bootLock, onVisitLock } from './access'

const hostLabel = typeof window !== 'undefined' ? window.location.host : ''
const route = useRoute()
const router = useRouter()
const ready = ref(false)
const isHome = computed(() => route.name === 'library')

function openUnlock() {
  if (!isHome.value) return
  router.push('/unlock')
}

let stopLockWatch = null

onMounted(async () => {
  await bootLock()
  ready.value = true
  stopLockWatch = onVisitLock(({ leavingAdultPage }) => {
    if (leavingAdultPage) router.replace('/')
  })
})

onUnmounted(() => {
  if (stopLockWatch) stopLockWatch()
})
</script>

<template>
  <div class="min-h-screen bg-zinc-950 text-zinc-100">
    <div
      class="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(225,29,72,0.18),_transparent_55%)]"
    />

    <header class="relative z-10 border-b border-white/5 bg-zinc-950/80 backdrop-blur">
      <div class="mx-auto flex max-w-6xl items-start justify-between gap-8 px-6 py-4 sm:py-5">
        <div class="min-w-0">
          <RouterLink to="/" class="flex items-center gap-3">
            <span
              class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-rose-600 font-semibold tracking-tight"
            >
              V
            </span>
            <div>
              <p class="text-sm font-semibold tracking-wide text-white">Lumen</p>
              <p class="text-xs text-zinc-400">Local video on demand</p>
            </div>
          </RouterLink>
          <p class="mt-2 truncate text-[11px] text-zinc-500 sm:text-xs">
            Streaming via {{ hostLabel || 'LAN' }}
          </p>
        </div>
        <div class="text-right text-base leading-7 text-zinc-300">
          <p>
            Skip Seconds Shortcuts:
            <span class="ml-2 text-lg text-white">→ ↓ →</span> +10s
            <span class="mx-2 text-zinc-600" aria-hidden="true">·</span>
            <span class="text-lg text-white" @click="openUnlock">+80s</span>
            <span class="mx-2 text-zinc-600" aria-hidden="true">·</span>
            <span class="text-lg text-white">← ↓ ←</span> −10s
            <span class="mx-2 text-zinc-600" aria-hidden="true">·</span>
            <span class="text-lg text-white">← ↑ ←</span> −80s
          </p>
          <p class="mt-1">
            Skip Episode Shortcuts:
            <span class="ml-2 text-lg text-white">→ ↓ ← →</span> Next Episode
            <span class="mx-2 text-zinc-600" aria-hidden="true">·</span>
            <span class="text-lg text-white">← ↓ → ←</span> Previous Episode
          </p>
        </div>
      </div>
    </header>

    <main class="relative z-10 mx-auto max-w-6xl px-6 py-12">
      <p v-if="!ready" class="text-sm text-zinc-500">Loading…</p>
      <RouterView v-else />
    </main>
  </div>
</template>
