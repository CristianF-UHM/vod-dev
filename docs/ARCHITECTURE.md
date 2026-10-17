# Architecture & technical reference

Implementation-level reference for this local VOD prototype. Start with the elementary guide in [HOW_IT_WORKS.md](./HOW_IT_WORKS.md) if you want the short version first.

**How to read this doc:** overview → request path → backend (top to bottom of `server.js`) → frontend → media constraints → ops.

---

## Table of contents

1. [Overview](#1-overview)
2. [System topology](#2-system-topology)
3. [Repository map](#3-repository-map)
4. [End-to-end request path](#4-end-to-end-request-path)
5. [Backend](#5-backend)
6. [Frontend](#6-frontend)
7. [Containers, codecs, and browser reality](#7-containers-codecs-and-browser-reality)
8. [Orchestration](#8-orchestration)
9. [Security notes](#9-security-notes)
10. [Verification](#10-verification)
11. [Extension roadmap](#11-extension-roadmap)
12. [Related docs](#12-related-docs)

---

## 1. Overview

| Concern | Choice in this repo |
| --- | --- |
| UI | Vue 3 (`<script setup>`) + Vue Router + Tailwind CSS v4 |
| FE tooling | Vite 8 on port `5173` (`host: true` + API proxy) |
| API | Express 5 on port `5000` |
| Library | Plex-style `Movies/` + `TV/` folders → in-memory catalog |
| Ingest | Boot organizer: `inbox/` + loose `resources/` root → library folders |
| Transport | Progressive download over HTTP with **RFC 7233** byte ranges |
| Captions | Boot-time SRT → WebVTT (recursive); served as `text/vtt` |
| Posters | Boot-time `ffmpeg` frame (cached), else SVG title card |
| Process glue | Root `concurrently` (optional) |

Invariant: **byte-accurate Range responses + a browser-decodable file** (+ optional WebVTT cues). Everything else is scaffolding.

There is no shared memory between FE and BE — only HTTP. In dev, the Vue app uses **relative** API paths and Vite **proxies** them to Express, so the browser stays same-origin on `:5173` (phone/TV friendly). CORS on the backend remains for direct `:5000` clients.

---

## 2. System topology

```
┌──────────────────────────────── LAN / same machine ─────────────────────────┐
│  Phone / TV / PC browser                                                    │
│       │  http://<pc-ip-or-localhost>:5173/...                               │
│       ▼                                                                     │
│  ┌──────────────────────┐   Vite proxy    ┌────────────────────┐            │
│  │  Vite + Vue 3        │  /library ───►  │  Express (Node)    │            │
│  │  host: true          │  /video/:id     │  server.js :5000   │            │
│  │  Vue Router          │  /poster/:id    │  cors (direct hits)│            │
│  │  <video> + <track>   │  /subtitles/:id │  boot: organize…   │            │
│  └──────────────────────┘                 └─────────┬──────────┘            │
│                                                     ▼                       │
│                                           ┌────────────────────┐            │
│                                           │  /resources        │            │
│                                           │  Movies/ TV/ inbox │            │
│                                           └────────────────────┘            │
└─────────────────────────────────────────────────────────────────────────────┘
```

| Process | Entry | Port | Owns |
| --- | --- | --- | --- |
| Backend | `npm start --prefix backend` → `server.js` | `5000` | Boot hooks, CORS, library, routes, disk I/O |
| Frontend | `npm run dev --prefix frontend` → Vite | `5173` | UI, LAN listen, proxy to `:5000` |
| Orchestrator | root `npm run dev` (`concurrently`) | — | Spawns both; no business logic |

**LAN note:** `localhost` on a phone means the phone. Clients must use the PC’s LAN IP (Ethernet or Wi‑Fi) for `:5173`. See [HOW_IT_WORKS.md §7.1](./HOW_IT_WORKS.md#71-lan--phone--tv).

---

## 3. Repository map

```
vod-dev-main/
├── backend/
│   ├── server.js          # boot → middleware → routes → listen
│   ├── organize.js        # inbox + root loose files → Movies/TV
│   ├── library.js         # Plex-style scan → in-memory catalog
│   ├── posters.js         # ffmpeg ~10% frame / SVG title card
│   ├── srtToVtt.js        # recursive SRT→VTT + subtitle matching
│   └── package.json       # express, cors (CommonJS)
├── frontend/
│   ├── vite.config.js     # @vitejs/plugin-vue + @tailwindcss/vite
│   ├── index.html
│   └── src/
│       ├── main.js
│       ├── router.js
│       ├── api.js
│       ├── style.css
│       ├── App.vue        # shell + header
│       ├── components/
│       └── views/         # Library, Movie, Series, Watch
├── resources/             # Movies/ TV/ + .cache/posters/ (gitignored)
├── docs/
│   ├── HOW_IT_WORKS.md
│   └── ARCHITECTURE.md
├── package.json           # concurrently
└── README.md
```

| Layer | Module system |
| --- | --- |
| Backend | CommonJS (`require`) |
| Frontend | ESM (`import`) via Vite |

---

## 4. End-to-end request path

Read this before the file-by-file sections — it shows **order**.

```
Backend process start
  1. organizeMedia(/resources)          ← inbox/ + root loose → Movies/TV
  2. convertAllSrtInDir(/resources)     ← recursive SRT→VTT
  3. buildCatalog(/resources)           ← library.js
  4. generateAllPosters(...)            ← cached under .cache/posters
  5. app.use(cors(...))
  6. register /library, /video/:id, …
  7. listen :5000

Browser page load (:5173)
  → GET /library → Movies + series grids

User opens a series
  → GET /library/series/:id → seasons / episodes
  → click episode → /watch/:id

User clicks Play
  → <video src=/video/:id> (+ <track> → /subtitles/:id)
  → GET /video/:id  (Range: bytes=…) → 206 + ReadStream window

User scrubs timeline
  → new Range request; VTT cues already loaded client-side
```

### Failure modes by layer

| Symptom | Likely layer |
| --- | --- |
| CORS error in console | Backend middleware (`cors`) and/or missing `crossorigin` on `<video>` |
| `404` on `/video/:id` | Unknown id or empty library |
| `404` on `/subtitles/:id` | No matching `.vtt` / convert hook didn’t run |
| Captions missing from CC menu | Item has no subs, or `<track>` not mounted |
| Title-card posters only | `ffmpeg`/`ffprobe` missing from PATH |
| `416` | Invalid Range math |
| `206` but black frame / decode error | Unsupported container/codec |
| Seek stalls | `moov` at end of MP4, slow disk, large GOP |
| Plays in VLC, not Chrome | Codec/container (e.g. HEVC/MKV) |

---

## 5. Backend

**File:** `backend/server.js`  
**Order in file matters:** boot prep → middleware → routes → `listen`.

### 5.1 Dependencies

| Package | Where it appears | Role |
| --- | --- | --- |
| `express@5` | app + `app.get` | Router / HTTP helpers |
| `cors` | `app.use(cors(...))` | Cross-origin response headers |
| `fs` / `path` | boot + handlers | `statSync`, `createReadStream`, path join |
| `./organize` | boot (or `npm run organize`) | Move inbox/root loose media into library folders |
| `./srtToVtt` | boot only | Recursive convert + match subtitles |
| `./library` | boot + routes | Folder scan → catalog + public JSON |
| `./posters` | boot only | Frame extract / title-card cache (not per request) |
| `ffmpeg` / `ffprobe` | system PATH | Poster frames (optional but preferred) |

No body parser, sessions, or templates on the media path.

### 5.2 Boot phase (before `app.listen`)

Runs once at process start:

1. **`organizeMedia(RESOURCES_DIR)`** (`organize.js`) — videos in `inbox/` (recursive) and loose files at `resources/` root → `Movies/Title (Year)/` or `TV/Show/Season XX/`; matching `.srt`/`.vtt` moved beside the video. Skips anything already under `Movies/` or `TV/`.
2. **`convertAllSrtInDir(RESOURCES_DIR)`** (`srtToVtt.js`) — recursive; sibling `.vtt` beside each `.srt`
3. **`buildCatalog(RESOURCES_DIR)`** (`library.js`) — scan `Movies/`, `TV/`, plus any leftover flat root videos
4. **`generateAllPosters(catalog, .cache/posters)`** (`posters.js`) — `ffprobe` duration → frame at 10%; else SVG title card. Cached on disk; awaited before `listen`. Page loads only `GET /poster/:id`.

Changing `/resources` requires a **backend restart** until a watcher exists.

Each catalog item includes a TMDB-ready stub:

```js
metadata: { provider: null, externalId: null, overview: null, posterPath: null }
```

Poster resolution order later: external → frame → title card.

MIME map used later by `/video`:

| Ext | `Content-Type` |
| --- | --- |
| `.mp4` | `video/mp4` |
| `.webm` | `video/webm` |
| `.ogg` | `video/ogg` |
| `.mkv` | `video/x-matroska` |

`Content-Type` labels bytes; it does **not** guarantee the browser can decode them (see §7).

### 5.3 Middleware layer — CORS

**Where:** immediately after `const app = express()`, via `app.use(...)`, **before** any `app.get(...)`.

**Why this slot:** Express middleware runs in registration order for every matching request. Putting CORS first ensures `/meta`, `/video`, and `/subtitles` all get the same cross-origin headers without duplicating logic in each handler.

```js
app.use(
  cors({
    origin: true, // reflect request Origin (fine for local prototype)
    exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'],
  })
);
```

| Concern | Detail |
| --- | --- |
| Problem (legacy / direct) | Page on `:5173` calling absolute `:5000` URLs = cross-origin |
| Dev today | Relative paths + Vite proxy → browser only talks to `:5173`; proxy hits Express |
| What `cors` adds | Still needed for direct `:5000` access (curl, phone hitting `/library` on 5000, etc.) |
| `exposedHeaders` | Lets JS/`fetch` read Range-related headers; native `<video>` uses them internally either way |
| Production note | Prefer one origin (Express static + API) or an explicit CORS allowlist |

`<video crossorigin="anonymous">` remains set for captions; with same-origin proxy it is harmless and keeps the direct-`:5000` path workable.

### 5.4 Catalog routes

| Endpoint | Returns |
| --- | --- |
| `GET /library` | `{ movies, series }` summaries (posters, counts) |
| `GET /library/movies/:id` | Movie detail |
| `GET /library/series/:id` | Series + seasons/episodes |
| `GET /library/items/:id` | Movie or episode (watch page) |
| `GET /poster/:id` | JPEG frame or SVG title card from `.cache/posters` |
| `GET /meta` | Compat shim → first movie/episode |

Ids are short SHA-1 hashes of relative paths (stable across restarts if paths unchanged). Handlers resolve id → absolute path and reject anything outside `RESOURCES_DIR`.

### 5.5 Route: `GET /subtitles/:id`

| Condition | Response |
| --- | --- |
| Matched `.vtt` exists | `200`, `Content-Type: text/vtt; charset=utf-8`, streamed body |
| None | `404` JSON |

`Cache-Control: no-cache` so rebuilt VTTs show up after restart without sticky browser cache surprises.

### 5.6 Route: `GET /video/:id` — no Range → `200`

```
200 OK
Content-Length: <fileSize>
Content-Type: video/<…>
Accept-Ranges: bytes
```

```js
fs.createReadStream(item.videoPath).pipe(res);
```

`Accept-Ranges: bytes` advertises RFC 7233 support. `pipe` applies backpressure so multi-GB files are not fully buffered in RAM.

### 5.7 Route: `GET /video/:id` — with Range → `206`

Typical browser request:

```http
GET /video/<id> HTTP/1.1
Range: bytes=1048576-2097151
```

Parser (intentionally simple):

```js
/^bytes=(\d*)-(\d*)$/
```

| Header | Behavior here |
| --- | --- |
| `bytes=0-1023` | Inclusive window `0…1023` |
| `bytes=500-` | Through EOF |
| `bytes=-500` | **Not** full RFC suffix handling |
| Multi-range | Not supported |

Invalid range → `416` with `Content-Range: bytes */<fileSize>`.

Success:

```http
HTTP/1.1 206 Partial Content
Content-Range: bytes <start>-<end>/<fileSize>
Accept-Ranges: bytes
Content-Length: <end - start + 1>
Content-Type: video/mp4
```

```js
fs.createReadStream(item.videoPath, { start, end }).pipe(res);
```

`start`/`end` are inclusive (HTTP and Node agree).

Handlers use `res.writeHead` then pipe — better for large streaming bodies than buffering via `res.send`.

### 5.8 Concurrency note

Each Range opens its own `ReadStream` / FD. Fine locally. At scale: object storage / CDN Range, HLS/DASH, caching validators (`ETag`, `If-Range`). This prototype emits none of those cache validators.

### 5.9 Why the SRT→VTT / poster hooks are a good teaching pattern

Same shape as a future MKV→MP4 pipeline:

1. Scan `/resources`
2. Write a **derived** artifact the client can consume (`.vtt`, poster JPEG)
3. Serve the derived form over HTTP

Difference: SRT→VTT is a tiny text rewrite; posters and transcode need `ffmpeg` and time/CPU.

---

## 6. Frontend

**Shell:** `frontend/src/App.vue` (header + `<RouterView>`)  
**Bootstrap:** `index.html` → `main.js` → `App.vue` + `vue-router`.

| Route | View |
| --- | --- |
| `/` | `LibraryView` — movies + shows grids |
| `/movie/:id` | `MovieView` |
| `/show/:id` | `SeriesView` — seasons / episode list |
| `/watch/:id` | `WatchView` — poster → `<video>` |

### 6.1 State and network

```js
// WatchView
const stream = computed(() => videoUrl(id))
const captions = computed(() => hasSubtitles ? subtitleUrl(id) : null)
```

| Phase | DOM | Network |
| --- | --- | --- |
| Library | Poster grids | `GET /library` |
| Series page | Episode rows | `GET /library/series/:id` |
| Watch, not playing | Poster + play button | `GET /library/items/:id`, `/poster/:id` |
| Watch, playing | `<video>` (+ optional `<track>`) | Range GETs to `/video/:id`; VTT fetch |

Lazy `<video>` mount avoids starting a multi-GB download until Play.

### 6.2 Transition

`<Transition name="player" mode="out-in">` with CSS in `style.css`. Distinct `key`s force replace semantics so thumbnail and video do not stack mid-fade.

### 6.3 Media element attributes

| Attribute | Where | Why |
| --- | --- | --- |
| `controls` | `<video>` | Native seek / volume / fullscreen / **CC** |
| `autoplay` | `<video>` | Play after user click (gesture satisfies policy) |
| `playsinline` | `<video>` | Avoid forced fullscreen on mobile WebKit |
| `crossorigin="anonymous"` | `<video>` | CORS mode for cross-origin `src` + `<track>` (pairs with backend §5.3) |
| `:src` | `<video>` | Absolute URL to Express `/video/:id` |
| `<track kind="subtitles" default>` | child of `<video>` | Loads WebVTT from `/subtitles/:id` |

### 6.4 What the browser does with progressive MP4

1. Probe / initial Range
2. Parse MP4 boxes; find sample tables (`moov`)
3. Range near playhead; decode H.264/AAC (typical)
4. Seek → new Range via index

If `moov` is at EOF, early playback/seek can thrash. Prefer `ffmpeg -movflags +faststart`.

### 6.5 Vite + Tailwind (LAN + proxy)

```js
server: {
  host: true, // 0.0.0.0 — reachable as http://<lan-ip>:5173
  port: 5173,
  proxy: {
    '/library': 'http://127.0.0.1:5000',
    '/video': 'http://127.0.0.1:5000',
    '/subtitles': 'http://127.0.0.1:5000',
    '/poster': 'http://127.0.0.1:5000',
    '/meta': 'http://127.0.0.1:5000',
  },
},
```

| Era | Frontend server behavior |
| --- | --- |
| **Old** | Listen localhost only; `api.js` hardcoded `http://localhost:5000/...`; phones broke |
| **Current** | `host: true` + proxy; `api.js` and catalog `posterUrl`s are relative |

Tailwind: utility classes in the SFC; Transition animation stays in plain CSS because Vue’s class names are convention-based.

---

## 7. Containers, codecs, and browser reality

| Layer | Question |
| --- | --- |
| Transport (this server) | Can bytes be delivered with Range? |
| Container (MP4, WebM, MKV) | How are tracks multiplexed / indexed? |
| Codecs (H.264, HEVC, AAC, …) | Can the browser **decode** them? |

A perfect `206` of an unsupported codec still yields a broken player.

| Combo | Chrome/Edge | Firefox | Safari |
| --- | --- | --- | --- |
| MP4 + H.264 + AAC | Yes | Yes | Yes |
| WebM + VP9/AV1 + Opus | Often | Yes | Limited |
| MKV + anything | Poor / no | Poor / no | Poor / no |
| MP4 + HEVC | Often no* | Often no* | Often yes |

\*HEVC in Chromium depends on OS/hardware/licensing.

**Canonical ingest for this app:** MP4, H.264, AAC, `+faststart`.

```bash
ffmpeg -i input.mkv \
  -c:v libx264 -preset fast -crf 22 \
  -c:a aac -b:a 192k \
  -movflags +faststart \
  resources/title.mp4
```

---

## 8. Orchestration

Root `package.json`:

```json
"dev": "concurrently -n backend,frontend -c cyan,magenta \"npm start --prefix backend\" \"npm run dev --prefix frontend\""
```

Convenience only. Prefer separate terminals if you want clearer process control (`Ctrl+C` per server). No pm2/systemd in this educational scope.

---

## 9. Security notes

Intentionally **not** production-ready:

| Concern | Current state |
| --- | --- |
| AuthN/AuthZ | None |
| Path traversal | Low risk with fixed boot-resolved paths; rises if user-supplied names are added |
| Rate limiting | None |
| TLS | Plain HTTP localhost |
| DoS | Unlimited concurrent streams |

Copyrighted files in `/resources` stay local (gitignored). Do not commit binaries or subtitle dumps you cannot distribute.

---

## 10. Verification

```bash
curl -s http://localhost:5000/library
# Pick an id from the JSON, then:

curl -sI http://localhost:5000/video/<id>
curl -sI -H "Range: bytes=0-1023" http://localhost:5000/video/<id>
# Expect: 206, Content-Range: bytes 0-1023/<size>

curl -sI http://localhost:5000/poster/<id>
curl -sI http://localhost:5000/subtitles/<id>
# Expect: image/jpeg or image/svg+xml; text/vtt when captions exist
```

DevTools: Network (`video` / `subtitles` / `poster`), Media panel (buffered ranges, text tracks). Backend boot logs announce SRT convert, poster generate/cache, and library counts.

---

## 11. Extension roadmap

1. ~~Inventory API~~ — done (`GET /library`, `/video/:id`, …)  
2. ~~Dev same-origin proxy + LAN `host: true`~~ — done (Vite); production: serve static from Express/nginx  
3. TMDB (or similar) metadata enrichment using the `metadata` stub  
4. `fs.watch` on `/resources` — rescan + reconvert without restart  
5. Transcode worker — MKV→MP4 via ffmpeg (same hook shape as SRT→VTT)  
6. Tighten CORS / single-origin production deploy  
7. `ETag` / `If-Range`  
8. HLS/DASH + `hls.js` where needed  
9. MSE custom player / 10-foot TV remote UI  

---

## 12. Related docs

| Doc | Audience |
| --- | --- |
| [HOW_IT_WORKS.md](./HOW_IT_WORKS.md) | Elementary, top-down fundamentals |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | This file |
| [../README.md](../README.md) | Quick start |
