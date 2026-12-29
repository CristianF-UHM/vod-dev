<script setup>
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import { unlockLibrary } from '../access'

const router = useRouter()
const busy = ref(false)
const error = ref(null)

async function unlock() {
  if (busy.value) return
  busy.value = true
  error.value = null
  try {
    await unlockLibrary()
    await router.replace('/')
  } catch (e) {
    error.value = e.message || 'Could not unlock the library'
    busy.value = false
  }
}
</script>

<template>
  <div
    class="flex min-h-[60vh] cursor-pointer flex-col items-center justify-center text-center"
    role="button"
    tabindex="0"
    @click="unlock"
    @keydown.enter.prevent="unlock"
    @keydown.space.prevent="unlock"
  >
    <p class="mb-3 text-xs font-medium uppercase tracking-[0.22em] text-rose-400">
      Locked
    </p>
    <h1 class="mb-3 text-4xl font-semibold tracking-tight text-white sm:text-5xl">
      The library is locked
    </h1>
    <p class="max-w-md text-sm leading-6 text-zinc-400">
      Tap anywhere to open the full library.
    </p>
    <p v-if="error" class="mt-6 text-sm text-rose-400">{{ error }}</p>
  </div>
</template>
