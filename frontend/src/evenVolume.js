/**
 * Even Volume — dynamic-range compression on the watch page.
 *
 * Quiet parts come up, peaks come down. Files are not rewritten.
 * Audio is taken with captureStream(), not createMediaElementSource().
 * Chrome draws a black picture (audio and captions still work) when the
 * element itself is pulled into Web Audio. The element stays muted only
 * while Even Volume is on, so the processed track isn't doubled.
 */

const STORAGE_KEY = 'lumen.evenVolume'

export function getEvenVolumePref() {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function setEvenVolumePref(on) {
  try {
    localStorage.setItem(STORAGE_KEY, on ? '1' : '0')
  } catch {
    /* ignore */
  }
}

function AudioContextCtor() {
  if (typeof window === 'undefined') return null
  return window.AudioContext || window.webkitAudioContext || null
}

export function createEvenVolume() {
  /** @type {AudioContext | null} */
  let ctx = null
  /** @type {DynamicsCompressorNode | null} */
  let compressor = null
  /** @type {GainNode | null} */
  let makeup = null
  /** @type {DynamicsCompressorNode | null} */
  let limiter = null
  /** @type {MediaElementAudioSourceNode | null} */
  let sourceNode = null
  /** @type {HTMLVideoElement | null} */
  let sourceEl = null
  /** @type {WeakMap<HTMLVideoElement, MediaElementAudioSourceNode>} */
  const sources = new WeakMap()

  let enabled = false
  let unsupported = false
  /** @type {'even' | 'dry' | 'none'} */
  let route = 'none'
  /** @type {((ev: Event) => void) | null} */
  let gestureHandler = null

  function ensureContext() {
    if (ctx) return ctx
    const Ctor = AudioContextCtor()
    if (!Ctor) {
      unsupported = true
      return null
    }
    try {
      ctx = new Ctor({ latencyHint: 'playback' })
    } catch {
      try {
        ctx = new Ctor()
      } catch {
        unsupported = true
        return null
      }
    }

    // Pull peaks down. No makeup boost — a fixed lift made the whole
    // track louder and hid the comparison. Quiet passages stay as they were.
    compressor = ctx.createDynamicsCompressor()
    compressor.threshold.value = -14
    compressor.knee.value = 8
    compressor.ratio.value = 8
    compressor.attack.value = 0.005
    compressor.release.value = 0.22

    makeup = ctx.createGain()
    makeup.gain.value = 1

    limiter = ctx.createDynamicsCompressor()
    limiter.threshold.value = -2
    limiter.knee.value = 0
    limiter.ratio.value = 20
    limiter.attack.value = 0.002
    limiter.release.value = 0.05

    ctx.addEventListener('statechange', () => {
      if (ctx && ctx.state === 'suspended' && enabled && sourceEl && !sourceEl.paused) {
        ctx.resume().catch(() => {})
      }
    })

    return ctx
  }

  function disconnectNode(node) {
    try {
      node?.disconnect()
    } catch {
      /* not connected */
    }
  }

  function connectSource(mode) {
    if (!sourceNode || !ctx || !compressor || !makeup || !limiter) return
    if (route === mode) return
    disconnectNode(sourceNode)
    disconnectNode(compressor)
    disconnectNode(makeup)
    disconnectNode(limiter)
    if (mode === 'even') {
      sourceNode.connect(compressor)
      compressor.connect(makeup)
      makeup.connect(limiter)
      limiter.connect(ctx.destination)
    } else {
      sourceNode.connect(ctx.destination)
    }
    route = mode
  }

  /**
   * Start (or resume) the context inside a user gesture.
   * A 1-sample buffer also wakes iOS / some TV browsers.
   */
  function unlock() {
    const audio = ensureContext()
    if (!audio) return false
    if (audio.state === 'suspended') {
      audio.resume().catch(() => {})
    }
    try {
      const buf = audio.createBuffer(1, 1, audio.sampleRate || 22050)
      const blip = audio.createBufferSource()
      blip.buffer = buf
      blip.connect(audio.destination)
      blip.start(0)
    } catch {
      /* ignore */
    }
    return true
  }

  async function isRunning() {
    if (!ctx) return false
    if (ctx.state === 'suspended') {
      try {
        await ctx.resume()
      } catch {
        return false
      }
    }
    return ctx.state === 'running'
  }

  function clearGesture() {
    if (!gestureHandler) return
    document.removeEventListener('pointerdown', gestureHandler, true)
    document.removeEventListener('keydown', gestureHandler, true)
    gestureHandler = null
  }

  function armGesture(video) {
    clearGesture()
    gestureHandler = () => {
      clearGesture()
      unlock()
      isRunning().then((ok) => {
        if (ok && enabled && video && video.isConnected) attach(video)
      })
    }
    document.addEventListener('pointerdown', gestureHandler, true)
    document.addEventListener('keydown', gestureHandler, true)
  }

  function restoreElementAudio(video) {
    if (!video || video.dataset.lumenEvenMute !== '1') return
    video.muted = video.dataset.lumenPrevMuted === '1'
    delete video.dataset.lumenEvenMute
    delete video.dataset.lumenPrevMuted
  }

  /** Copy of the audio only. Does not take over video rendering. */
  function captureAudio(video) {
    const cap = video.captureStream || video.mozCaptureStream
    if (typeof cap !== 'function') return null
    let captured
    try {
      captured = cap.call(video)
    } catch {
      return null
    }
    const tracks = captured.getAudioTracks?.() || []
    if (!tracks.length) return null
    return new MediaStream(tracks)
  }

  /**
   * @returns {true | 'later' | false}
   * later = stream not ready yet (keep trying). false = unsupported.
   */
  function attach(video) {
    if (!video || unsupported) return false
    if (!ensureContext()) return false

    const existing = sources.get(video)
    if (existing) {
      if (sourceEl !== video) route = 'none'
      sourceNode = existing
      sourceEl = video
      if (video.dataset.lumenEvenMute !== '1') {
        video.dataset.lumenPrevMuted = video.muted ? '1' : '0'
        video.dataset.lumenEvenMute = '1'
        video.muted = true
      }
      connectSource(enabled ? 'even' : 'dry')
      return true
    }

    if (sourceNode && sourceEl && sourceEl !== video) {
      disconnectNode(sourceNode)
      restoreElementAudio(sourceEl)
      route = 'none'
    }

    if (typeof video.captureStream !== 'function' && typeof video.mozCaptureStream !== 'function') {
      unsupported = true
      return false
    }

    const stream = captureAudio(video)
    if (!stream) return 'later'

    try {
      sourceNode = ctx.createMediaStreamSource(stream)
    } catch {
      unsupported = true
      return false
    }
    video.dataset.lumenPrevMuted = video.muted ? '1' : '0'
    video.dataset.lumenEvenMute = '1'
    video.muted = true
    sources.set(video, sourceNode)
    sourceEl = video
    route = 'none'
    connectSource(enabled ? 'even' : 'dry')
    return true
  }

  /**
   * @param {HTMLVideoElement | null | undefined} video
   * @returns {Promise<'on' | 'pending' | 'unsupported' | 'off'>}
   */
  async function engage(video) {
    enabled = true
    if (unsupported) return 'unsupported'
    if (!ensureContext()) return 'unsupported'
    if (!video) return 'pending'

    const ready = await isRunning()
    if (!enabled) return 'off'
    if (!ready) {
      armGesture(video)
      return 'pending'
    }
    const ok = attach(video)
    if (ok === 'later') {
      armGesture(video)
      return 'pending'
    }
    if (!ok) {
      enabled = false
      return 'unsupported'
    }
    clearGesture()
    return 'on'
  }

  function disable() {
    enabled = false
    clearGesture()
    if (sourceNode) {
      disconnectNode(sourceNode)
      route = 'none'
    }
    restoreElementAudio(sourceEl)
  }

  function onPlaying(video) {
    if (!enabled || !video) return
    if (sourceEl === video && ctx && ctx.state === 'running') return
    engage(video)
  }

  function dispose() {
    clearGesture()
    enabled = false
    restoreElementAudio(sourceEl)
    try {
      sourceNode?.disconnect()
    } catch {
      /* ignore */
    }
    try {
      if (ctx && ctx.state !== 'closed') ctx.close()
    } catch {
      /* ignore */
    }
    ctx = null
    sourceNode = null
    sourceEl = null
    compressor = null
    makeup = null
    limiter = null
  }

  return {
    unlock,
    engage,
    disable,
    onPlaying,
    dispose,
    get unsupported() {
      return unsupported
    },
  }
}
