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
12. [Deployment](#12-deployment)
13. [Related docs](#13-related-docs)

---

## 1. Overview

| Concern | Choice in this repo |
| --- | --- |
| UI | Vue 3 (`<script setup>`) + Vue Router + Tailwind CSS v4 |
| FE tooling | Vite 8 on port `5173` (`host: true` + API proxy) |
| API | Express 5 on port `5000` |
| Library | Plex-style `Movies/` + `TV/` folders → in-memory catalog |
| Ingest | Boot organizer: `inbox/` + loose `resources/` root → library folders |
| Playback files | MKV is remuxed to a browser MP4 (video copied, audio AAC). Even volume then writes `Title.even.mp4` and deletes the plain MP4. The MKV stays. |
| Transport | Progressive download over HTTP with **RFC 7233** byte ranges |
| Captions | Boot-time SRT → WebVTT, plus text subs extracted from MKV into `.vtt` + `.subs.json` |
| Posters | Boot-time `ffmpeg` frame (cached), else SVG title card. Catalog rebuilds must reattach that cache. |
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
│  │  <video> + <track>   │  /subtitles/:id │  boot: see §5.2    │            │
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
│   ├── organize.js        # inbox + unorganized root folders → Movies/TV
│   ├── library.js         # Plex-style scan → in-memory catalog
│   ├── remux.js           # MKV → per-language MP4 (video copy, AAC audio)
│   ├── levelVolume.js     # plain MP4 → Title.even.mp4 via external tool
│   ├── extractSubs.js     # MKV text subs → .vtt + .subs.json
│   ├── posters.js         # ffmpeg frame / SVG title card
│   ├── srtToVtt.js        # recursive SRT→VTT + subtitle matching
│   ├── progress.js        # watch progress in resources/.cache/progress.json
│   ├── cliProgress.js     # prepare/transfer terminal percent meter
│   ├── prepare.js         # organize / subs / remux / even volume, then exit
│   ├── transfer.js        # copy finished playback files to the server library
│   ├── clean.js           # delete local leftovers after a title is on the server
│   ├── tags.js            # title-tags.json helpers
│   ├── tagsSync.js        # pull/push title-tags.json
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
│   ├── ARCHITECTURE.md
│   └── DEPLOYMENT.md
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
Backend process start  (server.js)
  Blocking, before listen:
    1. organizeMedia            inbox/ + unorganized root folders → Movies/TV
    2. convertAllSrtInDir       sibling .srt → .vtt
    3. buildCatalog             in-memory library
    4. listen :5000             Vite can proxy immediately

  Background, after listen (runBackgroundBoot):
    5. ensureSubtitlesInDir     extract text subs from MKVs (concurrency 2)
    6. buildCatalog             pick up new sidecars
    7. remux queue              MKV → per-language MP4, concurrency 2, MKV kept
    8. generateAllPosters       frames into resources/.cache/posters
    9. wait until remux is idle
   10. levelPlaybackFiles       one MP4 at a time → Title.even.mp4, then delete the plain MP4
   11. buildCatalog + attachCachedPosters

Browser page load (:5173)
  → GET /library → home rows (TV, movies, tags)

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
| `404` on `/subtitles/:id` | No matching `.vtt`, or the lookup still has `.even` / `.en` on the stem |
| `404` on `/poster/:id` | `item.posterPath` is null. A catalog rebuild clears it until `attachCachedPosters` runs |
| Captions missing from CC menu | Item has no subs, or `<track>` not mounted |
| Title-card posters only | `ffmpeg`/`ffprobe` missing from PATH |
| Even Volume badge off | English playback file has no `.even` sibling. The script has not finished, was skipped (`.skip-even`), or the tool was missing |
| Boot remuxes a file that already has `.even` | `languageCopyReady` was not used. A plain MP4 and a `.even` MP4 are the same language copy |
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
| `./srtToVtt` | boot + subtitle routes | Recursive SRT convert + match `.vtt` to a video |
| `./extractSubs` | background boot + after each remux | Text subs out of the MKV into sidecars |
| `./remux` | background boot | MKV → MP4, video copied, one AAC track per language |
| `./levelVolume` | background boot, after remux is idle | External even-volume tool, then delete the plain MP4 |
| `./library` | boot + routes | Folder scan → catalog + public JSON |
| `./posters` | background boot | Frame extract / title-card cache (not per request) |
| `./progress` | `/progress` routes | `resources/.cache/progress.json` |
| `ffmpeg` / `ffprobe` | system PATH | Remux, posters, subtitle extract, broken-MP4 rebuild |
| even-volume tool | `LUMEN_VOLUME_TOOL` or the default path in `levelVolume.js` | ESM module. Lumen is CommonJS and loads it with `import()` |

No body parser, sessions, or templates on the media path.

### 5.2 Boot pipeline

Node does not hot-reload `server.js`, `organize.js`, `library.js`, `remux.js`, `levelVolume.js`, or `extractSubs.js`. A backend edit is invisible until the process that is running `npm run dev` is stopped and started again. The frontend does hot-reload. Do not start a second `npm run dev` beside one that is already up. Long work (remux, even volume, posters) belongs in that same visible terminal so it can be stopped.

The catalog is in memory. It is rebuilt on boot, after the subtitle pass, when a remux finishes and the episode was not in the last scan, and after even volume replaces a file. Dropping files on disk does not update the UI until one of those rebuilds.

`listen` is intentionally early. Vite proxies to `:5000` as soon as the frontend is up. Waiting on subtitle extract and remux before `listen` makes every refresh fail with `ECONNREFUSED`.

#### 5.2.1 Before listen

1. **`organizeMedia`** (`organize.js`). Recursive videos in `resources/inbox/`, loose videos in the `resources/` root, and unorganized root folders (anything that is not `Movies/`, `TV/`, `inbox/`, or `.cache/`).
   - A folder with `Season N` / `S01` children, or files with `SxxEyy`, becomes `TV/{Show}/Season NN/`.
   - A new show's folder name is the cleaned title (`displayShowTitle`): release tags, `1080p`, `x265-GROUP`, `10bit`, and `COMPLETE` come off. `Fruits Basket S01-S03+Movie …` displays as **Fruits Basket**. An existing folder on disk is not renamed; only the catalog title is cleaned. Watch-progress ids are a hash of the path, so renaming a folder would orphan progress.
   - `S00` / `S99` (season number 0 or ≥ 90) and episode number 0 go to `TV/{Show}/Extras/`. A high episode number inside a real season stays there. `S07E99` is Season 7, not an extra.
   - A film dropped inside a show, with no episode code and no season folder, goes to `TV/{Show}/Movies/`.
   - Matching `.srt` / `.vtt` move beside the video. Samples under 80 MB and `.avi` are skipped. `.partial.` temps and files whose stem already ends in `.even` are not ingested.
   - A `.skip-even` file in an unorganized show folder is copied to `TV/{Show}/.skip-even`.
   - Trees already under `Movies/` or `TV/` are left alone.
2. **`convertAllSrtInDir`**. Every `.srt` gets a sibling `.vtt` when that `.vtt` is missing or older.
3. **`buildCatalog`**. Scan `Movies/`, `TV/`, and any leftover flat videos at the resources root.

#### 5.2.2 After listen (`runBackgroundBoot`)

4. **`ensureSubtitlesInDir`** (`extractSubs.js`), concurrency 2. Text subtitle tracks are pulled from each MKV into `Title.subN.vtt` plus `Title.subs.json`. Image-only tracks (PGS/VobSub) are recorded and not turned into cues. After each later remux, `ensureSubtitlesForVideo` runs again on the new MP4's sibling MKV.
5. **`buildCatalog`** again so CC badges see the new sidecars.
6. **Remux queue** (`remux.js`), concurrency 2. See §5.2.3.
7. **`generateAllPosters`**. `ffprobe` duration, then one JPEG frame. `RANDOM_FRAME_ON_BOOT` in `posters.js` is currently `true`, so every boot picks a new frame between 4% and 10% instead of reusing the cache. Set it to `false` to restore "frame at 10%, skip if the JPEG is newer than the video." Missing ffmpeg falls back to an SVG title card.
8. **Wait** until the remux queue is empty (`whenIdle`, poll 400 ms). Even volume must not start while a `.partial.mp4` is still being written.
9. **`levelPlaybackFiles`**. See §5.2.4. One file at a time. Each success rebuilds the catalog.
10. **`buildCatalog` + `attachCachedPosters`**. This last rebuild is required. `buildCatalog` sets `posterPath` back to null. `GET /poster/:id` 404s until `attachCachedPosters` points each id at `resources/.cache/posters/{id}.jpg` (or the `.svg`). The JPEG is still on disk the whole time.

#### 5.2.3 Remux (MKV → playback MP4)

`remux.js` does not re-encode video. `-c:v copy`, audio to AAC 192 kbps, temp file `Name.partial.mp4`, then rename. The MKV is kept. `.partial.` names are never catalogued.

| Source audio | Files written | MKV |
| --- | --- | --- |
| One track | `Title.mp4` | kept |
| English, Spanish, and/or Japanese | `Title.en.mp4`, `Title.es.mp4`, `Title.ja.mp4` for each of those present. One of them stays `Title.mp4` | kept |

A language copy is **done** when either the plain MP4 or the even MP4 exists (`languageCopyReady`). After `Title.en.mp4` is deleted in favor of `Title.en.even.mp4`, the next boot must not remux that MKV again. Forgetting the `.even` check rebuilds the language copy on every boot and then levels it again.

When a dual-audio MKV has produced its per-language MP4s, a leftover unsuffixed `Title.mp4` is deleted so the player does not prefer a mixed file.

Log line `Remux ready: … → [en]` is the language of the track that was written. A single-audio file is still named `Title.mp4`, not `Title.en.mp4`.

#### 5.2.4 Even volume

Default playback is the even-volume file. The badge in the UI is on when the English track has an `evenPath`. It is off only when that file was never produced: the tool was missing, the script failed, or the show folder contains `.skip-even`. The watch-page control is a status, not a toggle. There is no `?even=1` switch and no `localStorage` flag.

**Where the script lives.** It is a separate project, not a dependency of this repo, and it is not installed by `npm install` here. On this PC:

```text
c:\Users\flore\volume-normalization\volume-normalizing-tool\
  cli.js          node cli.js [--replace] [--force] <file-or-directory>...
  normalize.js    export normalizeFile, LEVEL_TAG, outputPathFor
  README.md       short contract for the tool itself
  package.json    "type": "module", no runtime dependencies besides ffmpeg
```

`levelVolume.js` defaults to that `normalize.js`. Override with the env var `LUMEN_VOLUME_TOOL` (absolute path to the module). Needs `ffmpeg` and `ffprobe` on `PATH`. Node 18+.

Lumen is CommonJS. The tool is ESM, so the boot loads it with `import(pathToFileURL(tool))` and calls `normalizeFile(mp4Path, { replace: false, force: false })`. It only passes MP4s that remux already produced. It does not point the tool at the MKV.

Run it by hand, from that folder, when you want one file or a directory without booting Lumen:

```text
node cli.js "D:\some\Show - S01E01.mp4"
node cli.js --force "D:\some\Show - S01E01.even.mp4"
```

Do not point a `--replace` run at `resources/TV` or `resources/Movies`. See the replace rules below.

**What the tool does.** Video bitstream is copied (`-c:v copy`). One audio track is selected (the default track, otherwise the first), run through the filter in `AUDIO_FILTER` at the top of `normalize.js` (`speechnorm` plus a limiter), and written as AAC 192 kbps in a plain MP4. The output's format comment is `leveled-speechnorm-v3` (`LEVEL_TAG`). A later run sees that comment and throws `NormalizeError` with code `ALREADY_LEVELED` unless `--force` / `{ force: true }` is set. The comment is the tool's own skip signal. The `.even` suffix is Lumen's skip signal. Both have to stay intact.

| CLI / option | Output name | Source file |
| --- | --- | --- |
| default, input is MKV or MP4 | `Title.even.mp4` beside the source | kept |
| `--replace` on an MP4 | same path, overwritten in place, **no** `.even` added | the MP4 is the output |
| `--replace` on an MKV | `Title.even.mp4`, then the MKV is deleted after the output is verified | MKV removed |
| destination already exists | throws `DEST_EXISTS`, source kept | kept |

CLI exits `0` when every file succeeded or was already leveled, `1` when any file failed (including `DEST_EXISTS`), `130` on interrupt. `ALREADY_LEVELED` is a throw, not a successful return, but the CLI counts it as a skip and can still exit 0.

**Why Lumen uses `replace: false`.** `--replace` on an MP4 overwrites the file in place and does not add `.even`. The suffix is how the catalog, the remux skip check, and the EV badge know the file is finished. Lumen keeps the suffix and deletes the unleveled MP4 itself after the new file exists and is a different path. `--replace` on an MKV would also delete the original, which boot is not allowed to do.

| Before | After a successful level | Left on disk |
| --- | --- | --- |
| `Title.mp4` + `Title.mkv` | `Title.even.mp4` | MKV + even MP4 |
| `Title.en.mp4` + `Title.ja.mp4` + `Title.mkv` | `Title.en.even.mp4` and `Title.ja.even.mp4` | MKV + both even MP4s |

The MKV is not deleted by boot, prepare, or transfer. `npm run clean` deletes a local original only after the matching playback file is already on a server library. Do not add that delete as a side effect of a boot.

**What gets queued.** `listUnleveledMp4s` walks for `.mp4`, skips dot-directories, `.partial.`, names that already end in `.even`, and any file whose `.even` sibling already exists. If a title has language-suffixed copies (`en`, `ja`), those are leveled and the unsuffixed MP4 is not a second job. Files are processed one at a time, in path order.

**Opt out.** A `.skip-even` file in the show folder, or any parent up to `resources/`, skips that tree. The pass logs the directory once. Delete the marker and restart to level the show later. Organize will copy a marker from a drop folder into `TV/{Show}/` if it is still there, so remove both or the next boot puts it back.

**Broken language MP4.** If the first second of video and audio does not decode, `rebuildBrokenMp4` copies a good sibling picture (prefer `.en.even.mp4`, then `.en.mp4`, then `.even.mp4`, then `.mp4`, else the MKV) and encodes the matching MKV audio to AAC 192k. It uses `-dn` so a stray data stream is not copied. It does **not** strip metadata. Copying picture from an even file can copy the `leveled-speechnorm-v3` comment onto the rebuilt file, and the tool then throws `ALREADY_LEVELED` without renaming it to `.even`. A rebuild that should be leveled needs that comment removed (for example `-map_metadata -1`) before `normalizeFile`.

**Missing tool.** The pass logs `Even volume skipped: …` and returns `missingTool: true`. The server still serves whatever MP4 or MKV the catalog already prefers.

#### 5.2.5 Which file is played

`preferVideo` scores one file per canonical stem. Canonical stem = basename with `.even` removed, then the language suffix removed. The id is the first 12 hex chars of SHA-1 of that relative path forced back to `.mp4`. `Title.en.even.mp4`, `Title.en.mp4`, and `Title.mkv` share one id, so progress survives the remux and the even rename.

Score, highest wins: English MP4 100, unsuffixed MP4 90, Japanese MP4 80, other MP4 70, WebM 50, Ogg 40, MKV 10. An even MP4 adds 40, so `Title.even.mp4` beats `Title.mp4`, and `Title.en.even.mp4` beats `Title.en.mp4`. MKV is only the playback file when no MP4 exists yet (boot has organized but remux has not finished that episode).

Per language, `discoverAudioVariants` keeps one track and points `filePath` at the even file when it is present. `evenPath` is that same file. `itemHasEven` is true when the English track has `evenPath`. That is the EV badge.

#### 5.2.6 Subtitles and the `.even` suffix

Sidecars are named from the MKV stem: `Title.subs.json`, `Title.sub0.vtt`, sometimes `Title.vtt`. Playback is `Title.en.even.mp4` or `Title.even.mp4`. `resolveAllSubtitlesForVideo` strips `.even` **before** `.en` / `.ja` / the other language suffixes, then looks for `Title.subs.json`. Stripping language first leaves `Title.en` and the lookup misses. The same order is used in `extractSubs.js` (`videoStem`, `siblingMkv`) so the MKV can still be found beside an even MP4.

Several loose `.vtt` files in one folder that do not match a stem are discarded. An exact stem match is kept and labeled English. Harry Potter movies share one `Movies/` folder; a fuzzy overlap that ignores the film title attaches every film's captions and then the filter drops them all.

#### 5.2.7 What a finished episode looks like

Single language (The Office):

```text
TV/The Office Superfan Extended Cut/Season 01/
  The Office Superfan Extended Cut - S01E01 - Pilot.mkv          # original, kept
  The Office Superfan Extended Cut - S01E01 - Pilot.even.mp4     # played
  The Office Superfan Extended Cut - S01E01 - Pilot.subs.json
  The Office Superfan Extended Cut - S01E01 - Pilot.sub0.vtt
```

Two languages (anime):

```text
TV/Jujutsu Kaisen/Season 01/
  Jujutsu Kaisen - S01E01 - Ryomen Sukuna.mkv
  Jujutsu Kaisen - S01E01 - Ryomen Sukuna.en.even.mp4
  Jujutsu Kaisen - S01E01 - Ryomen Sukuna.ja.even.mp4
  Jujutsu Kaisen - S01E01 - Ryomen Sukuna.subs.json
  Jujutsu Kaisen - S01E01 - Ryomen Sukuna.sub0.vtt
  Jujutsu Kaisen - S01E01 - Ryomen Sukuna.sub1.vtt
```

A name without `.even` has not been leveled. A `.partial.mp4` is an in-progress remux or rebuild; leave it alone and do not organize the library while those exist.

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
| `GET /library` | `{ movies, series, tags }` summaries (posters, counts, title tags) |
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
| `/` | `LibraryView` — short TV, untagged movie, and tag rows |
| `/movies` | `BrowseView` — movies with no tags |
| `/shows` | `BrowseView` — TV shows with no tags |
| `/tags/:tagId` | `BrowseView` — every title with that tag |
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
| Library | Home rows and browse pages | `GET /library` |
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

DevTools: Network (`video` / `subtitles` / `poster`), Media panel (buffered ranges, text tracks). Backend boot logs announce organize, SRT convert, subs extract, remux, posters, and `Even volume: leveled N, failed N, already done N`.

---

## 11. Extension roadmap

1. ~~Inventory API~~ — done (`GET /library`, `/video/:id`, …)  
2. ~~Dev same-origin proxy + LAN `host: true`~~ — done (Vite); production: serve static from Express/nginx  
3. TMDB (or similar) metadata enrichment using the `metadata` stub  
4. `fs.watch` on `/resources` — rescan + reconvert without restart  
5. ~~MKV → playback MP4~~ — done as a video-copy remux plus even volume (`remux.js`, `levelVolume.js`). Still open: delete or archive the MKV once the even file is verified, and stop regenerating posters on every boot for a streaming box  
6. Tighten CORS / single-origin production deploy  
7. `ETag` / `If-Range`  
8. HLS/DASH + `hls.js` where needed  
9. MSE custom player / 10-foot TV remote UI  

---

## 12. Deployment

The live notes for this box are [DEPLOYMENT.md](./DEPLOYMENT.md). This section is the behavior the code actually has.

`npm run dev` on this PC is unchanged: Vite on 5173 proxies to Express on 5000, and the library is `resources/` next to the repo. The server is a second process with three environment variables:

| Variable | This PC | Server |
| --- | --- | --- |
| `RESOURCES_DIR` | unset → `resources/` | set, but ignored when `LUMEN_LIBRARY_DIRS` is set |
| `LUMEN_LIBRARY_DIRS` | unset → the one `resources/` folder | `/mnt/scratch/library:/mnt/library/media` |
| `LUMEN_ROLE` | unset → full boot | `stream` |
| `PORT` / `HOST` | `5000` / `0.0.0.0` | same |

**This PC prepares files.** Organize, remux, subtitle extract, posters, and even volume stay here. `npm run prepare` does that file work and exits, without listening and without poster frames. `npm run prepare` and `npm run transfer` print a terminal percent while they run (`cliProgress.js`). Prepare shows whole-run percent, the current stage, files done, and the current file. Transfer shows byte percent, file count, and the current file. A redirected log prints those same lines without rewriting the terminal. `npm run dev` still does the full boot, including posters, because the backend starts with it. Boot logs stay the same. `progress.js` is watch progress, not this meter. The even-volume tool is the Windows path in §5.2.4. A file is ready to leave when `Title.even.mp4` (and `Title.ja.even.mp4` when that track exists) has a real size and there is no sibling `.partial.mp4`. After transfer, `npm run clean` removes the local original and leftovers for titles whose playback file is already on the server.

**The server organizes and streams.** `LUMEN_ROLE=stream` still runs `organizeMedia` and SRT→VTT, builds the catalog, and serves. It does not enqueue remux, probe every MKV for subtitles, or call even volume. A JPEG already in `.cache/posters` is reused. `RANDOM_FRAME_ON_BOOT` stays on for this PC only. If `frontend/dist/index.html` exists, Express serves that build on the same port as the API, with a fallback so `/watch/:id` loads the Vue app. Phones and the TV use `http://<server-ip>:5000`.

systemd runs that one process. The unit is [deploy/vod.service](../deploy/vod.service). Updates are [deploy/update.sh](../deploy/update.sh): `git pull`, install, rebuild the frontend, restart. Start, stop, and follow the log with `systemctl` and `journalctl -u vod -f`, as written in the deployment note.

The catalog is still in memory. A copy onto the Samba share is invisible until `sudo systemctl restart vod`. Trees already under `Movies/` and `TV/` are not reorganized, so a moved episode or an edited `Title.subs.json` stays where you put it. The id is a hash of the path, so a rename orphans watch progress.

The server scans two library roots (`LUMEN_LIBRARY_DIRS`): the Samsung folder `/mnt/scratch/library` (`L:`), which keeps the shows already there, and `/mnt/library/media` on the OS disk, which is where `npm run transfer` adds new playback files. That command does not replace or delete files already in that folder. `/mnt/library/files` is not a root. How to add a title is [DEPLOYMENT.md](./DEPLOYMENT.md#add-media).

## 13. Related docs

| Doc | Audience |
| --- | --- |
| [HOW_IT_WORKS.md](./HOW_IT_WORKS.md) | Elementary, top-down fundamentals |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | This file |
| [../README.md](../README.md) | Quick start |
| [DEPLOYMENT.md](./DEPLOYMENT.md) | This server: disks, stream role, start/stop, updates |
| `c:\Users\flore\volume-normalization\volume-normalizing-tool\README.md` | The even-volume script itself (outside this repo) |
