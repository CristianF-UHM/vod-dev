# Architecture & technical reference

Deep dive into how this local VOD prototype is built, how HTTP byte-range streaming works end-to-end, and what constraints matter for real browser playback. Pair with the elementary walkthrough in [HOW_IT_WORKS.md](./HOW_IT_WORKS.md).

---

## 1. System topology

```
┌─────────────────────────────────────────────────────────────────────────┐
│  Developer machine                                                      │
│                                                                         │
│  ┌──────────────────────┐         HTTP          ┌────────────────────┐  │
│  │  Vite + Vue 3        │  localhost:5173 ───►  │  Express (Node)    │  │
│  │  Tailwind CSS v4     │  GET /meta            │  server.js :5000   │  │
│  │  <video> + <track>   │  GET /video (Range)   │  boot: SRT → VTT   │  │
│  └──────────────────────┘  GET /subtitles       │  fs streams        │  │
│           ▲                 ◄── 206 / text/vtt  └─────────┬──────────┘  │
│           │                                               │             │
│           │                                               ▼             │
│           │                                     ┌────────────────────┐  │
│           │                                     │  /resources        │  │
│           │                                     │  *.mp4 + *.srt     │  │
│           │                                     │  → generated *.vtt │  │
│           │                                     └────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────┘
```

Two independently running Node processes, coordinated only by HTTP:

| Process | Package manager entry | Port | Responsibility |
| --- | --- | --- | --- |
| Backend | `backend/server.js` via `npm start --prefix backend` | `5000` | Boot hooks, file discovery, CORS, Range streaming, VTT serve |
| Frontend | Vite via `npm run dev --prefix frontend` | `5173` | UI, `/meta` discovery, `<video>` + optional `<track>` |
| Orchestrator | root `concurrently` | — | Spawns both; no business logic |

There is no shared memory, message bus, or reverse proxy in this prototype. Cross-origin browser rules apply because the UI origin (`http://localhost:5173`) differs from the media origin (`http://localhost:5000`).

---

## 2. Repository layout (runtime-relevant)

```
vod-dev-main/
├── backend/
│   ├── server.js          # HTTP surface + boot orchestration
│   ├── srtToVtt.js        # SRT→VTT convert + subtitle↔video matching
│   ├── package.json       # express, cors (CommonJS)
│   └── sample.mp4         # legacy path; superseded by /resources (gitignored)
├── frontend/
│   ├── vite.config.js     # @vitejs/plugin-vue + @tailwindcss/vite
│   ├── index.html         # SPA shell
│   ├── public/thumbnail.svg
│   └── src/
│       ├── main.js        # createApp(App).mount('#app')
│       ├── style.css      # @import 'tailwindcss' + Transition CSS
│       └── App.vue        # player shell, /meta fetch, <track>
├── resources/             # media + subs (gitignored *.mp4/*.mkv/*.srt/*.vtt)
├── docs/
│   ├── HOW_IT_WORKS.md    # elementary
│   └── ARCHITECTURE.md    # this file
├── package.json           # concurrently scripts
└── README.md
```

Module systems intentionally differ:

- **Backend**: `"type": "commonjs"` → `require(...)`
- **Frontend**: `"type": "module"` → ESM `import` (Vite’s native mode)

---

## 3. Backend: Express media server

### 3.1 Dependency surface

| Package | Role |
| --- | --- |
| `express@5` | HTTP router, response helpers |
| `cors` | `Access-Control-Allow-Origin` (+ related) for browser FE→BE |
| `fs` / `path` | Built-ins: `statSync`, `createReadStream`, path join |

Express 5 is used as a thin routing layer. The critical path for video does not use body parsers, sessions, or templating.

### 3.2 Source resolution (`resolveVideoPath`)

At **process start**, the server scans `../resources` once and picks the first match by extension priority:

```
.mp4 → .webm → .ogg → .mkv
```

Implications:

1. **Startup binding** — Changing files under `/resources` requires a backend restart to re-resolve `VIDEO_PATH`. There is no watcher / hot reload of media inventory yet.
2. **Deterministic preference** — Browser-safe containers win over Matroska even if an `.mkv` is also present.
3. **Ambiguity** — If multiple `.mp4` files exist, `Array.prototype.find` returns the first name from `fs.readdirSync` order (filesystem-dependent, not sorted). Multi-title catalogs need an explicit API later (`GET /videos`, path params, etc.).

MIME mapping:

| Extension | `Content-Type` |
| --- | --- |
| `.mp4` | `video/mp4` |
| `.webm` | `video/webm` |
| `.ogg` | `video/ogg` |
| `.mkv` | `video/x-matroska` |
| other | `application/octet-stream` |

`Content-Type` tells the browser how to interpret bytes. It does **not** guarantee decode support (see §6).

### 3.3 CORS configuration

```js
cors({
  origin: true, // reflect request Origin
  exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'],
})
```

Why this matters for media:

- Simple CORS allows the request; **`Access-Control-Expose-Headers`** controls which response headers JS can read via `fetch` / XHR.
- Native `<video>` does not need JS to read those headers — the media engine consumes them internally.
- Exposing them is still correct for tooling, future MSE/`fetch` players, and debugging.

`origin: true` reflects whatever `Origin` the browser sends. Fine for local prototype; production would whitelist known frontends.

### 3.4 `GET /video` — non-range path (`200`)

If `req.headers.range` is absent:

```
200 OK
Content-Length: <fileSize>
Content-Type: video/<…>
Accept-Ranges: bytes
<body = full file stream>
```

`Accept-Ranges: bytes` advertises that subsequent ranged requests are supported (RFC 7233).

Implementation:

```js
fs.createReadStream(VIDEO_PATH).pipe(res);
```

Backpressure: Node’s stream `pipe` pauses the readable when the HTTP socket is slow, so a multi-GB file is not fully buffered in RAM.

### 3.5 `GET /video` — range path (`206`)

Browsers typically send something like:

```http
GET /video HTTP/1.1
Host: localhost:5000
Range: bytes=0-
# or
Range: bytes=1048576-2097151
```

#### Parsing (current implementation)

Regex:

```js
/^bytes=(\d*)-(\d*)$/
```

Supported shapes:

| Header | Start | End |
| --- | --- | --- |
| `bytes=0-1023` | `0` | `1023` |
| `bytes=500-` | `500` | `fileSize - 1` |
| `bytes=-500` | *not specially handled* | empty start → coerced to `0` (suffix ranges are **not** RFC-complete here) |

Gaps vs full RFC 7233:

- No multi-range (`bytes=0-50,100-150`) → would be rejected / poorly handled.
- No proper **suffix-byte-range** (`bytes=-500` meaning last 500 bytes).
- Only the first unit in a simple `bytes=start-end` form is intended.

For HTML5 progressive download this is usually enough: Chromium/Firefox issue single contiguous ranges.

#### Validation → `416 Range Not Satisfiable`

Invalid ranges set:

```http
Content-Range: bytes */<fileSize>
```

and end with status `416`. Required so clients can recover with a correct total size.

#### Success → `206 Partial Content`

```http
HTTP/1.1 206 Partial Content
Content-Range: bytes <start>-<end>/<fileSize>
Accept-Ranges: bytes
Content-Length: <end - start + 1>
Content-Type: video/mp4
```

Body:

```js
fs.createReadStream(VIDEO_PATH, { start, end }).pipe(res);
```

`start`/`end` are **inclusive** byte offsets (Node and HTTP agree on this).

### 3.6 Why `writeHead` vs Express helpers

The handler uses `res.writeHead(...)` then pipes. That is valid Node HTTP. Alternatives (`res.status(206).set(...).send(...)`) are less natural for streaming large bodies because they encourage buffering. Streaming + explicit headers keeps memory flat.

### 3.7 Concurrency & OS I/O

Each Range request opens its own `ReadStream`. Multiple players / seeks = multiple file descriptors. For a local prototype this is fine. At scale you’d consider:

- `send` / `serve-static` with range support
- CDN / object storage with native Range
- HLS/DASH ABR instead of single progressive file
- Caching layers (`Cache-Control`, ETag, `If-Range`)

This server does **not** emit `ETag`, `Last-Modified`, or `Cache-Control`. Every seek re-hits disk.

### 3.8 Boot hook: SRT → WebVTT (`srtToVtt.js`)

Educational **lifecycle hook**: work that runs once at process start, before `app.listen`, to prepare assets the browser can consume.

#### Why convert

| Format | HTML5 `<track>` |
| --- | --- |
| SubRip (`.srt`) | Not natively supported |
| WebVTT (`.vtt`) | Supported (`kind="subtitles"`) |

Conversion is a pure text transform:

1. Strip UTF-8 BOM if present; normalize newlines to `\n`
2. Rewrite cue times: `HH:MM:SS,mmm` → `HH:MM:SS.mmm` (comma → period)
3. Prefix `WEBVTT\n\n`
4. Write sibling `basename.vtt` next to `basename.srt`

Idempotency: if `.vtt` exists and `mtime >= .srt mtime`, skip rewrite.

#### Video ↔ subtitle matching

Release filenames rarely share an exact stem:

```
Puss.In.Boots....x264....[YTS.MX].mp4
Puss.in.Boots....x265-RARBG-English.srt
```

`normalizeStem()` lowercases, strips bracket/paren tags and common release tokens (`1080p`, `x264`, `bluray`, …), then collapses separators to spaces. `resolveSubtitleForVideo()` scores token overlap and picks the best `.vtt` (threshold `>= 0.5` when multiple exist; sole `.vtt` wins by default).

#### HTTP surface

| Route | Response |
| --- | --- |
| `GET /meta` | JSON `{ video, subtitles, subtitleUrl }` for FE discovery |
| `GET /subtitles` | `text/vtt; charset=utf-8` stream of the matched file, or `404` |

Matching is bound at boot alongside `VIDEO_PATH` / `SUBTITLE_PATH` — restart after dropping new `.srt` files (same constraint as video resolution until a watcher exists).

This is the lightweight template for a future MKV→MP4 hook: same “scan resources → write derived artifact → serve derived form” shape, heavier toolchain (`ffmpeg`).

---

## 4. Frontend: Vue 3 + Vite + Tailwind

### 4.1 Bootstrap chain

1. `index.html` loads `/src/main.js` as a module.
2. `main.js` imports `./style.css` (Tailwind entry) and mounts `App.vue`.
3. Vite transforms `.vue` SFCs via `@vitejs/plugin-vue` (compile template → render function, hoist statics, HMR).

### 4.2 Player state machine (`App.vue`)

```js
const STREAM_URL = 'http://localhost:5000/video'
const META_URL = 'http://localhost:5000/meta'
const playing = ref(false)
const subtitleUrl = ref(null)

onMounted(async () => {
  const meta = await fetch(META_URL).then((r) => r.json())
  if (meta.subtitles) subtitleUrl.value = meta.subtitleUrl
})
```

| State | DOM | Network |
| --- | --- | --- |
| mount | Thumbnail card | `GET /meta` (subtitle discovery) |
| `playing === false` | Thumbnail `<button>` | No media request |
| `playing === true` | `<video>` (+ optional `<track>`) | Range GETs to `/video`; `GET /subtitles` for cues |

Lazy video mount matters: the media element is not in the DOM until click, so the multi-GB progressive download does not start on page load. Meta is cheap JSON and is fetched on mount.

### 4.3 Vue Transition (`mode="out-in"`)

```html
<Transition name="player" mode="out-in">
```

CSS hooks in `style.css` (`.player-enter-*` / `.player-leave-*`) animate opacity + slight scale.

`mode="out-in"` waits for leave transition to finish before enter — avoids stacking thumbnail and video in the same absolute frame during the crossfade.

`key="card"` / `key="player"` force distinct VNodes so Transition treats them as replace, not patch-in-place.

### 4.4 HTML5 media attributes

| Attribute | Effect |
| --- | --- |
| `controls` | Native chrome (seek bar, volume, fullscreen, **CC**) |
| `autoplay` | Attempt play on insert (may be muted-policy dependent; local HTTP usually OK after user gesture) |
| `playsinline` | Avoid forced fullscreen on mobile WebKit |
| `crossorigin="anonymous"` | Allow the media element to fetch cross-origin tracks/subtitles under CORS |
| `:src` | Absolute cross-origin URL to Express |
| `<track kind="subtitles" default>` | Loads WebVTT; enable via CC in native controls |

User gesture path: click → state flip → video mount → autoplay. That click generally satisfies autoplay policy.

`crossorigin` matters here because `<video src>` and `<track src>` are both on `:5000` while the page is on `:5173`. Without CORS-friendly credentials mode + backend `cors`, some browsers fail to apply cues.

### 4.5 What the browser does after `<video src>` is set

Simplified Chromium progressive MP4 path:

1. Initial request (often `Range: bytes=0-` or a small probe).
2. Parse moov/box structure; locate sample tables.
3. Issue additional Range requests for media data near the playhead.
4. On seek: abort current reader, new Range near target time (byte offset mapped via index).
5. Decode demuxed elementary streams (e.g. H.264 + AAC) via platform codecs.

If `moov` atom is at the **end** of the file (common with naive muxers), the first seek/index discovery can force a large Range near EOF. For production VOD, remux with **faststart** (`ffmpeg -movflags +faststart`) so `moov` is near the beginning.

### 4.6 Vite config

```js
plugins: [vue(), tailwindcss()],
server: { port: 5173 },
```

- `@tailwindcss/vite` — Tailwind v4 integration (CSS-first `@import 'tailwindcss'`, no classic `tailwind.config.js` required for this setup).
- No proxy to `:5000` — the frontend hardcodes the absolute media URL. A Vite `server.proxy` could same-origin the path (`/video` → backend) and simplify CORS; not implemented yet.

### 4.7 Tailwind usage pattern

Utility-first layout in the SFC template (`bg-zinc-950`, `aspect-video`, `backdrop-blur`, etc.). Custom motion for the player swap stays in plain CSS because Vue Transition class names are fixed by convention (`name="player"` → `.player-enter-active`).

---

## 5. End-to-end request timeline

```
Backend boot
  → convertAllSrtInDir(/resources)   # SRT → VTT hook
  → resolveVideoPath / resolveSubtitleForVideo
  → listen :5000

Page load
  → GET /meta → { subtitles, subtitleUrl }

User clicks Play
  → playing = true
  → <video> mounts (+ <track> if subtitleUrl)
  → Media element: GET /video (Range)
  → Express: parse Range, 206 + Content-Range, stream slice
  → If track present: GET /subtitles (text/vtt)
  → Demux / decode / paint frames; TextTrack cues overlay
User scrubber drag
  → Media element: new Range near target
  → Express: new ReadStream(start,end)
  → Playback resumes near scrub point; active cue updates from VTT
```

Failure modes to distinguish when debugging:

| Symptom | Likely layer |
| --- | --- |
| CORS error in console | `cors` / Origin / mixed content / missing `crossorigin` on `<video>` |
| `404` JSON from `/video` | Empty `/resources` or unresolved path |
| `404` from `/subtitles` | No matching `.vtt` / boot convert didn’t run |
| Captions missing in CC menu | `/meta` said no subs, or `<track>` not mounted |
| `416` | Bad Range math / client bug |
| `206` but black player / decode error | Container/codec unsupported |
| Play works, seek stalls | Missing/`moov` placement, slow disk, huge GOP |
| Works in VLC, not in Chrome | Codec/container (e.g. HEVC/MKV) |

---

## 6. Containers, codecs, and browser reality

### 6.1 Separation of concerns

| Layer | Question it answers |
| --- | --- |
| Transport (this server) | Can bytes be delivered with Range? |
| Container (MP4, WebM, MKV) | How are tracks multiplexed / indexed? |
| Codecs (H.264, HEVC, AV1, AAC, Opus) | Can the browser **decode** those tracks? |

A correct `206` stream of an unsupported codec still yields a broken `<video>`.

### 6.2 Practical matrix (approximate)

| Combo | Chrome/Edge | Firefox | Safari |
| --- | --- | --- | --- |
| MP4 + H.264 + AAC | Yes | Yes | Yes |
| WebM + VP9/AV1 + Opus | Yes (varies) | Yes | Limited |
| MKV + anything | Poor / no | Poor / no | Poor / no |
| MP4 + HEVC | Often no* | Often no* | Often yes |

\*HEVC in Chromium depends on OS/hardware/licensing; do not assume it for a cross-browser prototype.

### 6.3 Project recommendation

Canonical ingest for this app: **MP4, H.264 (AVC), AAC, `+faststart`**.

Illustrative ffmpeg:

```bash
ffmpeg -i input.mkv \
  -c:v libx264 -preset fast -crf 22 \
  -c:a aac -b:a 192k \
  -movflags +faststart \
  resources/title.mp4
```

A future convert hook would automate that into `/resources` and optionally invalidate/restart or hot-swap `VIDEO_PATH`.

---

## 7. Orchestration (`concurrently`)

Root script:

```json
"dev": "concurrently -n backend,frontend -c cyan,magenta \"npm start --prefix backend\" \"npm run dev --prefix frontend\""
```

- Prefixes logs with `backend` / `frontend`.
- Exiting one process does not automatically clean the other unless configured; in practice, restart both via the root script when changing server.js.

There is no process supervisor (pm2, systemd) — local educational scope only.

---

## 8. Security & operational notes (prototype honesty)

This stack is **intentionally unsafe for public deployment** as written:

| Concern | Current state |
| --- | --- |
| AuthN/AuthZ | None — anyone who can reach `:5000` can stream |
| Path traversal | N/A for fixed resolved path; would matter with user-supplied filenames |
| Rate limiting | None |
| HTTPS | Plain HTTP localhost |
| Directory listing | Not exposed, but file is fully readable via Range |
| Large file DoS | Unlimited concurrent streams |

Before exposing beyond localhost: terminate TLS, authenticate, authorize per asset, consider signed URLs, and prefer object storage / CDN Range support.

Copyrighted media in `/resources` is for local educational use; do not commit binaries (already gitignored).

---

## 9. Observability & verification

### Header smoke tests

```bash
# Advertise ranges + full size
curl -sI http://localhost:5000/video

# Partial content
curl -sI -H "Range: bytes=0-1023" http://localhost:5000/video
# Expect: 206, Content-Range: bytes 0-1023/<size>, Content-Length: 1024

# Subtitle discovery + body
curl -s http://localhost:5000/meta
curl -sI http://localhost:5000/subtitles
# Expect: Content-Type: text/vtt
```

### Browser DevTools

- **Network**: filter `video` / `media` / `subtitles`; inspect `Range` request headers and `206` responses; confirm VTT fetch.
- **Media** panel (Chromium): buffered ranges, decode errors, text tracks.

### Process logs

On boot, backend prints `Converted SRT → VTT:` / `VTT up to date:`, then resolved `Source:` and `Subtitles:` paths. If you still see an old file, the Node process was not restarted after changing `/resources`.

---

## 10. Extension roadmap (technical)

Ordered by natural dependency:

1. **Hot reload / watcher** — `fs.watch` on `/resources` to reconvert SRT and refresh catalog without full restart.
2. **Inventory API** — `GET /videos` → `[{ id, title, contentType, size, subtitleUrl }]`; `GET /video/:id` with safe id→path map.
3. **Transcode worker** — same hook pattern as SRT→VTT, heavier: queue on `.mkv` → H.264/AAC MP4 via `ffmpeg`.
4. **Same-origin proxy** — Vite or nginx proxy `/video` + `/subtitles` → backend; drop hard-coded absolute URLs; tighten CORS.
5. **Caching validators** — `ETag` from inode/mtime/size; honor `If-Range`.
6. **Adaptive streaming** — package to HLS (`m3u8` + TS/fMP4) or DASH; use `hls.js` where native HLS is absent.
7. **MSE custom player** — fetch Ranges manually, append to `SourceBuffer` (gains control, loses free native controls complexity).

None of these change the core invariant: **byte-accurate Range responses + browser-decodable media** (+ optional WebVTT cues).

---

## 11. Mental model (compressed)

```
Boot hook (SRT → VTT)
UI state (Vue ref) + /meta discovery
  → mounts media element (+ <track>)
    → browser HTTP Range client
      → Express /video
        → fs byte window → 206
          → demux/decode → pixels + audio
    → GET /subtitles (text/vtt)
      → TextTrack cues
```

Everything else (Tailwind, Vite HMR, concurrently, thumbnail Transition) is scaffolding around that pipe.

---

## 12. Related docs

| Doc | Audience |
| --- | --- |
| [HOW_IT_WORKS.md](./HOW_IT_WORKS.md) | Elementary fundamentals / onboarding |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | This file — implementation-level reference |
| [../README.md](../README.md) | Quick start & layout |
