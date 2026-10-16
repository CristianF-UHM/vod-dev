<script setup>
import { onMounted, ref } from 'vue'

const STREAM_URL = 'http://localhost:5000/video'
const META_URL = 'http://localhost:5000/meta'

const playing = ref(false)
const subtitleUrl = ref(null)

function playVideo() {
  playing.value = true
}

onMounted(async () => {
  try {
    const res = await fetch(META_URL)
    if (!res.ok) return
    const meta = await res.json()
    if (meta.subtitles && meta.subtitleUrl) {
      subtitleUrl.value = meta.subtitleUrl
    }
  } catch {
    // Backend may not be up yet; player still works without captions.
  }
})
</script>

<template>
  <div class="min-h-screen bg-zinc-950 text-zinc-100">
    <div
      class="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_at_top,_rgba(225,29,72,0.18),_transparent_55%)]"
    />

    <header class="relative z-10 border-b border-white/5 bg-zinc-950/80 backdrop-blur">
      <div class="mx-auto flex max-w-6xl items-center justify-between px-6 py-5">
        <div class="flex items-center gap-3">
          <span
            class="flex h-9 w-9 items-center justify-center rounded-lg bg-rose-600 font-semibold tracking-tight"
          >
            V
          </span>
          <div>
            <p class="text-sm font-semibold tracking-wide text-white">Lumen</p>
            <p class="text-xs text-zinc-400">Local video on demand</p>
          </div>
        </div>
        <p class="hidden text-xs text-zinc-500 sm:block">Streaming from localhost:5000</p>
      </div>
    </header>

    <main class="relative z-10 mx-auto max-w-6xl px-6 py-12">
      <p class="mb-3 text-xs font-medium uppercase tracking-[0.22em] text-rose-400">
        Featured tonight
      </p>
      <h1 class="mb-2 text-4xl font-semibold tracking-tight text-white sm:text-5xl">
        Sample stream
      </h1>
      <p class="mb-10 max-w-2xl text-sm leading-6 text-zinc-400">
        Click the card to swap the thumbnail for an HTML5 player. The backend serves
        byte-range chunks so you can scrub the timeline immediately.
        <span v-if="subtitleUrl"> Captions are available via the player’s CC control.</span>
      </p>

      <article
        class="overflow-hidden rounded-2xl border border-white/10 bg-zinc-900/80 shadow-2xl shadow-black/40 ring-1 ring-white/5"
      >
        <div class="relative aspect-video bg-black">
          <Transition name="player" mode="out-in">
            <button
              v-if="!playing"
              key="card"
              type="button"
              class="group absolute inset-0 cursor-pointer"
              @click="playVideo"
            >
              <img
                src="/thumbnail.svg"
                alt="Sample stream thumbnail"
                class="h-full w-full object-cover transition duration-500 group-hover:scale-[1.03] group-hover:brightness-110"
              />
              <div
                class="absolute inset-0 bg-gradient-to-t from-zinc-950 via-zinc-950/20 to-transparent"
              />
              <span
                class="absolute inset-0 flex items-center justify-center"
                aria-hidden="true"
              >
                <span
                  class="flex h-20 w-20 items-center justify-center rounded-full bg-white/95 text-zinc-950 shadow-lg shadow-black/50 transition duration-300 group-hover:scale-110 group-hover:bg-rose-500 group-hover:text-white"
                >
                  <svg
                    class="ml-1 h-8 w-8"
                    viewBox="0 0 24 24"
                    fill="currentColor"
                  >
                    <path d="M8 5.14v13.72L19 12 8 5.14z" />
                  </svg>
                </span>
              </span>
              <span class="sr-only">Play sample stream</span>
            </button>

            <video
              v-else
              key="player"
              class="absolute inset-0 h-full w-full bg-black object-contain"
              :src="STREAM_URL"
              controls
              autoplay
              playsinline
              crossorigin="anonymous"
            >
              <track
                v-if="subtitleUrl"
                kind="subtitles"
                srclang="en"
                label="English"
                :src="subtitleUrl"
                default
              />
            </video>
          </Transition>
        </div>

        <div class="flex items-start justify-between gap-6 px-6 py-5">
          <div>
            <h2 class="text-lg font-medium text-white">Night Drive</h2>
            <p class="mt-1 text-sm text-zinc-400">
              Range-request prototype · MP4 · HTTP 206 Partial Content
              <template v-if="subtitleUrl"> · WebVTT captions</template>
            </p>
          </div>
          <span
            class="rounded-full border border-rose-500/30 bg-rose-500/10 px-3 py-1 text-xs font-medium text-rose-300"
          >
            Local
          </span>
        </div>
      </article>
    </main>
  </div>
</template>
