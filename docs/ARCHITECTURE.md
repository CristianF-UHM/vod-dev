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
| UI | Vue 3 (`<script setup>`) + Tailwind CSS v4 |
| FE tooling | Vite 8 on port `5173` |
| API | Express 5 on port `5000` |
| Transport | Progressive download over HTTP with **RFC 7233** byte ranges |
| Captions | Boot-time SRT → WebVTT; served as `text/vtt` |
| Process glue | Root `concurrently` (optional) |

Invariant: **byte-accurate Range responses + a browser-decodable file** (+ optional WebVTT cues). Everything else is scaffolding.

There is no shared memory between FE and BE — only HTTP. Origins differ (`:5173` vs `:5000`), so CORS middleware on the backend is required.

---

## 2. System topology

```
┌─────────────────────────────────────────────────────────────────────────┐
│  Developer machine                                                      │
│                                                                         │
│  ┌──────────────────────┐         HTTP          ┌────────────────────┐  │
│  │  Vite + Vue 3        │  :5173 ─────────────► │  Express (Node)    │  │
│  │  Tailwind            │  GET /meta            │  server.js :5000   │  │
│  │  <video> + <track>   │  GET /video (Range)   │                    │  │
│  └──────────────────────┘  GET /subtitles       │  middleware: cors  │  │
│           ▲                 ◄── 206 / text/vtt  │  routes: /meta …   │  │
│           │                                     │  boot: SRT → VTT   │  │
│           │                                     └─────────┬──────────┘  │
│           │                                               ▼             │
│           │                                     ┌────────────────────┐  │
│           │                                     │  /resources        │  │
│           │                                     │  *.mp4 + *.srt     │  │
│           │                                     │  → generated *.vtt │  │
│           │                                     └────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────┘
```

| Process | Entry | Port | Owns |
| --- | --- | --- | --- |
| Backend | `npm start --prefix backend` → `server.js` | `5000` | Boot hooks, CORS, routes, disk I/O |
| Frontend | `npm run dev --prefix frontend` → Vite | `5173` | UI, `/meta` fetch, media element |
| Orchestrator | root `npm run dev` (`concurrently`) | — | Spawns both; no business logic |

---

## 3. Repository map

```
vod-dev-main/
├── backend/
│   ├── server.js          # boot → middleware → routes → listen
│   ├── srtToVtt.js        # SRT→VTT + subtitle↔video matching
│   └── package.json       # express, cors (CommonJS)
├── frontend/
│   ├── vite.config.js     # @vitejs/plugin-vue + @tailwindcss/vite
│   ├── index.html
│   └── src/
│       ├── main.js
│       ├── style.css      # Tailwind entry + Transition CSS
│       └── App.vue
├── resources/             # gitignored media (*.mp4, *.mkv, *.srt, *.vtt)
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
  1. convertAllSrtInDir(/resources)     ← boot hook (srtToVtt.js)
  2. resolveVideoPath / resolveSubtitleForVideo
  3. app.use(cors(...))                 ← middleware (every request)
  4. register /meta, /subtitles, /video
  5. listen :5000

Browser page load (:5173)
  → GET /meta
      passes cors middleware
      → JSON { video, subtitles, subtitleUrl }

User clicks Play
  → Vue sets playing = true
  → <video src=/video> mounts (+ <track> if subtitleUrl)
  → GET /video  (Range: bytes=…)
      passes cors middleware
      → 206 + Content-Range + fs.createReadStream({ start, end })
  → GET /subtitles  (if track present)
      passes cors middleware
      → text/vtt body

User scrubs timeline
  → new Range request near target time
  → new ReadStream window; VTT cues already loaded client-side
```

### Failure modes by layer

| Symptom | Likely layer |
| --- | --- |
| CORS error in console | Backend middleware (`cors`) and/or missing `crossorigin` on `<video>` |
| `404` on `/video` | Empty `/resources` or unresolved path at boot |
| `404` on `/subtitles` | No matching `.vtt` / convert hook didn’t run |
| Captions missing from CC menu | `/meta` reported no subs, or `<track>` not mounted |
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
| `./srtToVtt` | boot only | Convert + match subtitles |

No body parser, sessions, or templates on the media path.

### 5.2 Boot phase (before `app.listen`)

Runs once at process start:

1. **`convertAllSrtInDir(RESOURCES_DIR)`** (`srtToVtt.js`)
   - For each `.srt`: write sibling `.vtt`
   - Transform: strip BOM, normalize newlines, `HH:MM:SS,mmm` → `HH:MM:SS.mmm`, prefix `WEBVTT\n\n`
   - Idempotent: skip if `.vtt` mtime ≥ `.srt` mtime
2. **`resolveVideoPath()`** — first match by priority `.mp4` → `.webm` → `.ogg` → `.mkv`
3. **`resolveSubtitleForVideo()`** — best `.vtt` by normalized title token overlap (release tags stripped); sole `.vtt` wins if only one exists

Bound into constants `VIDEO_PATH` / `SUBTITLE_PATH`. Changing `/resources` requires a **backend restart** until a watcher exists.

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
| Problem | Page origin `http://localhost:5173` ≠ media origin `http://localhost:5000` |
| What `cors` adds | `Access-Control-Allow-Origin` (and related) so the browser permits the FE to use BE responses |
| `exposedHeaders` | Lets JS/`fetch` read those headers; native `<video>` consumes Range headers internally either way — still useful for tooling / future MSE players |
| Production note | Prefer an explicit origin allowlist instead of `origin: true` |

Frontend counterpart: `<video crossorigin="anonymous">` so the media element fetches tracks in CORS mode. Both sides are required for reliable cross-origin captions.

### 5.4 Route: `GET /meta`

Discovery for the UI — cheap JSON, no Range logic.

```json
{
  "video": "example.mp4",
  "subtitles": true,
  "subtitleUrl": "http://localhost:5000/subtitles"
}
```

### 5.5 Route: `GET /subtitles`

| Condition | Response |
| --- | --- |
| Matched `.vtt` exists | `200`, `Content-Type: text/vtt; charset=utf-8`, streamed body |
| None | `404` JSON |

`Cache-Control: no-cache` so rebuilt VTTs show up after restart without sticky browser cache surprises.

### 5.6 Route: `GET /video` — no Range → `200`

```
200 OK
Content-Length: <fileSize>
Content-Type: video/<…>
Accept-Ranges: bytes
```

```js
fs.createReadStream(VIDEO_PATH).pipe(res);
```

`Accept-Ranges: bytes` advertises RFC 7233 support. `pipe` applies backpressure so multi-GB files are not fully buffered in RAM.

### 5.7 Route: `GET /video` — with Range → `206`

Typical browser request:

```http
GET /video HTTP/1.1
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
fs.createReadStream(VIDEO_PATH, { start, end }).pipe(res);
```

`start`/`end` are inclusive (HTTP and Node agree).

Handlers use `res.writeHead` then pipe — better for large streaming bodies than buffering via `res.send`.

### 5.8 Concurrency note

Each Range opens its own `ReadStream` / FD. Fine locally. At scale: object storage / CDN Range, HLS/DASH, caching validators (`ETag`, `If-Range`). This prototype emits none of those cache validators.

### 5.9 Why the SRT→VTT hook is a good teaching pattern

Same shape as a future MKV→MP4 pipeline:

1. Scan `/resources`
2. Write a **derived** artifact the client can consume
3. Serve the derived form over HTTP

Difference: SRT→VTT is a tiny text rewrite; video transcode needs `ffmpeg` and time/CPU.

---

## 6. Frontend

**Primary file:** `frontend/src/App.vue`  
**Bootstrap:** `index.html` → `main.js` → `App.vue` (Vite + `@vitejs/plugin-vue`).

### 6.1 State and network

```js
const STREAM_URL = 'http://localhost:5000/video'
const META_URL = 'http://localhost:5000/meta'
const playing = ref(false)
const subtitleUrl = ref(null)

onMounted(async () => { /* GET /meta → maybe set subtitleUrl */ })
```

| Phase | DOM | Network |
| --- | --- | --- |
| Mount | Thumbnail card | `GET /meta` |
| `playing === false` | Play button / art | No media |
| `playing === true` | `<video>` (+ optional `<track>`) | Range GETs to `/video`; VTT fetch |

Lazy `<video>` mount avoids starting a multi-GB download on page load. `/meta` is small and runs on mount.

### 6.2 Transition

`<Transition name="player" mode="out-in">` with CSS in `style.css`. Distinct `key`s force replace semantics so thumbnail and video do not stack mid-fade.

### 6.3 Media element attributes

| Attribute | Where | Why |
| --- | --- | --- |
| `controls` | `<video>` | Native seek / volume / fullscreen / **CC** |
| `autoplay` | `<video>` | Play after user click (gesture satisfies policy) |
| `playsinline` | `<video>` | Avoid forced fullscreen on mobile WebKit |
| `crossorigin="anonymous"` | `<video>` | CORS mode for cross-origin `src` + `<track>` (pairs with backend §5.3) |
| `:src` | `<video>` | Absolute URL to Express `/video` |
| `<track kind="subtitles" default>` | child of `<video>` | Loads WebVTT from `/subtitles` |

### 6.4 What the browser does with progressive MP4

1. Probe / initial Range
2. Parse MP4 boxes; find sample tables (`moov`)
3. Range near playhead; decode H.264/AAC (typical)
4. Seek → new Range via index

If `moov` is at EOF, early playback/seek can thrash. Prefer `ffmpeg -movflags +faststart`.

### 6.5 Vite + Tailwind

```js
plugins: [vue(), tailwindcss()],
server: { port: 5173 },
```

No `server.proxy` today — FE hardcodes `:5000` URLs, which is why CORS exists on the backend. A Vite proxy to `/video` and `/subtitles` would same-origin those paths and shrink CORS surface.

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
curl -sI http://localhost:5000/video
curl -sI -H "Range: bytes=0-1023" http://localhost:5000/video
# Expect: 206, Content-Range: bytes 0-1023/<size>

curl -s http://localhost:5000/meta
curl -sI http://localhost:5000/subtitles
# Expect: Content-Type: text/vtt
```

DevTools: Network (`video` / `subtitles`), Media panel (buffered ranges, text tracks). Backend boot logs announce convert/skip, `Source:`, and `Subtitles:`.

---

## 11. Extension roadmap

1. `fs.watch` on `/resources` — reconvert SRT + refresh paths without restart  
2. Inventory API — `GET /videos`, `GET /video/:id`  
3. Transcode worker — MKV→MP4 via ffmpeg (same hook shape as SRT→VTT)  
4. Vite/nginx proxy — same-origin `/video` + `/subtitles`; tighten CORS  
5. `ETag` / `If-Range`  
6. HLS/DASH + `hls.js` where needed  
7. MSE custom player  

---

## 12. Related docs

| Doc | Audience |
| --- | --- |
| [HOW_IT_WORKS.md](./HOW_IT_WORKS.md) | Elementary, top-down fundamentals |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | This file |
| [../README.md](../README.md) | Quick start |
