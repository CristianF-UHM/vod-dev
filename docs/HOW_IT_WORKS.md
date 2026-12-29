# How this project works

Elementary guide. Assumes you know frontend/backend and basic API calls.

For implementation detail (Range parsing, codecs, CORS headers, library scan, etc.), see [ARCHITECTURE.md](./ARCHITECTURE.md).

---

## 1. Overview

This is a **local video-on-demand (VOD) prototype**.

| Piece | Role | Port |
| --- | --- | --- |
| Frontend (Vue + Vite + Router) | Library UI and HTML5 player | `5173` |
| Backend (Node + Express) | Scans media, streams video + captions | `5000` |
| `/resources` | Your local media files (not committed to git) | — |

```
You (browser)  →  Vue UI :5173  →  (Vite proxy)  →  Express API :5000  →  /resources
```

Core idea: the player asks for the video over HTTP. The backend answers with **byte ranges** (pieces), not the whole multi-GB file at once. That is still “an API call” — just with video bytes instead of JSON.

**Same machine vs another device:** On this PC, `http://localhost:5173` is fine. On a phone or TV, open `http://<this-pc-lan-ip>:5173` instead — `localhost` on the phone would mean the phone, not your server. See [§7.1](#71-lan--phone--tv).

---

## 2. What happens when you browse and hit Play

1. Open `http://localhost:5173`.
2. Page loads → frontend calls `GET /library` and shows short rows for untagged TV, untagged movies, and tags such as Disney. A missing, null, or empty tag list counts as untagged. A film-only set such as Harry Potter sits in the Movies row. **Show more** opens the full list for that row.
3. Click a series → `GET /library/series/:id` lists seasons and episodes.
4. Click Play (movie or episode) → `/watch/:id` shows a poster, then swaps in `<video>`.
5. Browser requests `GET /video/:id` (often with a `Range` header).
6. Backend streams only the requested bytes (`206 Partial Content`).
7. If captions exist, `<track>` loads `GET /subtitles/:id` (WebVTT). Turn them on with **CC**.

Scrubbing the timeline = more Range requests for different byte windows.

---

## 3. Project layout (where things live)

```
vod-dev-main/
├── frontend/          # Vue UI + Vue Router (Vite runs this)
├── backend/           # Express API (Node runs this)
│   ├── server.js      # boot order, routes, listen
│   ├── organize.js    # drop folders → Movies/ and TV/
│   ├── library.js     # folder scan → catalog
│   ├── remux.js       # MKV → MP4 (video copied, audio AAC)
│   ├── levelVolume.js # MP4 → Title.even.mp4, then delete the plain MP4
│   ├── extractSubs.js # text subs out of the MKV
│   ├── posters.js     # ffmpeg frame / title card
│   ├── srtToVtt.js    # boot-time SRT → VTT conversion
│   ├── prepare.js     # same file work as boot, then exit
│   ├── transfer.js    # copy finished playback files to the server
│   └── cliProgress.js # percent meter for prepare and transfer
├── resources/         # Movies/ TV/ layout (see README)
└── docs/              # this guide + architecture + deployment
```

| Folder | Responsibility |
| --- | --- |
| `frontend/` | Looks and clicks. Does **not** read video files from disk. |
| `backend/` | Opens files, speaks HTTP, streams bytes. |
| `resources/` | Source of truth for media (folders define movies vs series). |

Two processes, two ports, talk only over HTTP.

---

## 4. Backend (port 5000)

**Where:** `backend/server.js`  
**What:** Express app that scans a library, serves catalog + stream endpoints, and runs boot hooks.

### 4.1 Boot

The server listens as soon as the library is scanned, then keeps working in the background. A refresh during that background work still loads the UI. New episodes show up as each remux finishes. Even volume starts only after every remux in the queue is done.

Backend code does not hot-reload. Stop `npm run dev` and start it again after a change under `backend/`. Do not start a second copy while one is already running.

**Before listen**

1. Organize `resources/inbox/`, loose files in `resources/`, and unorganized folders sitting next to `Movies/` and `TV/`. Season folders and `SxxEyy` names become `TV/Show/Season NN/`. `S99` (and season 0) go to `Extras/`. A high episode number inside a real season stays in that season.
2. Convert `.srt` files to a sibling `.vtt`. Browsers need WebVTT for `<track>`.
3. Scan the library into an in-memory catalog.

**After listen**

4. Pull text subtitles out of each MKV into `Title.subs.json` and `Title.subN.vtt`.
5. Remux each MKV that does not already have a playback MP4. Video is copied, not re-encoded. Audio becomes AAC. Only English, Spanish, and Japanese are kept. One of those stays `Title.mp4`. Two or three become `Title.en.mp4`, `Title.es.mp4`, and `Title.ja.mp4`. Other languages are skipped. The MKV is kept.
6. Generate posters into `resources/.cache/posters/`.
7. Even volume, one file at a time. See §4.2.

Restart the backend after dropping new media. The catalog is not watching the disk.

On this PC, `npm run prepare` does that same file work and exits, without starting the server or picking posters. The terminal shows a percent for the current stage and for the whole run until `Prepare finished`. `npm run transfer` then copies the finished playback files to the server and shows percent, file count, and bytes copied. `npm run dev` boot logs stay the same.

### 4.2 Even volume

The file the player uses is the one whose name ends in `.even.mp4`. A name without `.even` has not been leveled yet.

The work is a separate program, not installed by this repo:

```text
c:\Users\flore\volume-normalization\volume-normalizing-tool\
  cli.js         node cli.js [--replace] [--force] <file or folder>
  normalize.js   what the boot imports
  README.md
```

`levelVolume.js` loads `normalize.js` from that path unless `LUMEN_VOLUME_TOOL` points somewhere else. It needs `ffmpeg` and `ffprobe` on `PATH`. The tool copies the video and levels one audio track to AAC. It stamps the file comment `leveled-speechnorm-v3` so a second run can skip it. Lumen calls it with `replace: false`, so the output is always `Title.even.mp4` next to the source. Lumen then deletes the plain MP4. The MKV stays.

Do not run `node cli.js --replace` across `resources/TV` or `resources/Movies`. On an MP4, `--replace` overwrites the file in place and never adds `.even`. On an MKV, `--replace` deletes the MKV after `Title.even.mp4` is written. Boot never does either of those. A one-off file is fine: `node cli.js "D:\some\episode.mp4"` from that tool folder.

| Started as | Left on disk |
| --- | --- |
| One language: `Title.mkv` | `Title.mkv` + `Title.even.mp4` |
| Two languages: `Title.mkv` | `Title.mkv` + `Title.en.even.mp4` + `Title.ja.even.mp4` |

A `.skip-even` file inside a show folder (or a parent folder) makes this pass skip that show. Organize copies the marker from a drop folder into `TV/Show/`, so delete it in both places or the next boot puts it back.

The **EV** badge means the English file is an even-volume file. It is off when the script has not finished, the tool was missing, or the show is skipped. It is not a switch.

Caption files are named from the original title (`Title.subs.json`), not from `Title.en.even`. The matcher strips `.even` and then `.en` / `.ja` before it looks. Playback ids are a hash of that same cleaned path, so progress still matches after the rename.

If `buildCatalog` runs again after posters exist, poster URLs 404 until the cached JPEG is attached back onto each item. The boot does that attach after even volume. A hand-rolled catalog rebuild has to do it too.

### 4.3 Middleware: CORS (sits in front of every route)

**Where in code:** near the top of `server.js`, `app.use(cors(...))` — **before** the route handlers.

**Why it still exists:** useful if something talks to `:5000` from another origin. For the Vue UI in dev, Vite **proxies** API paths so the browser sees one origin (`:5173`) and does not need cross-origin calls for `/library` / `/video` / etc.

### 4.4 Routes (the API)

| Endpoint | Returns |
| --- | --- |
| `GET /library` | Movies + series summaries |
| `GET /library/series/:id` | Seasons and episodes |
| `GET /library/items/:id` | Movie or episode for the watch page |
| `GET /video/:id` | Video bytes (full file or a Range slice) |
| `GET /subtitles/:id` | WebVTT caption text |
| `GET /poster/:id` | Poster image |

`/video/:id` streaming in one line: read a byte window from disk with `fs.createReadStream`, pipe it to the response. Status **206** means “here is part of the file.”

---

## 5. Frontend (port 5173)

**Where:** `frontend/src/views/*` + `App.vue` shell  
**Tools:**

| Tool | Job |
| --- | --- |
| **Vue 3** | UI + reactive state |
| **Vue Router** | Library → browse / show → watch navigation |
| **Vite** | Dev server + hot reload; LAN listen + API proxy |
| **Tailwind** | Utility CSS for the dark layout |

The frontend never opens `/resources` itself. It only requests paths like `/library` and `/video/:id` (relative). Vite forwards those to Express.

### Old vs updated frontend server

| | **Before** | **Now** |
| --- | --- | --- |
| Vite listen | Localhost only (`127.0.0.1` / `::1`) | All interfaces (`host: true`) so phones can connect |
| API URLs in the UI | Hardcoded `http://localhost:5000/...` | Relative `/library`, `/video/:id`, … |
| Phone/TV | Broken (UI unreachable and/or video pointed at the phone) | Open `http://<pc-ip>:5173`; proxy hits your PC’s backend |
| Poster URLs from API | Absolute `http://localhost:5000/poster/...` | Relative `/poster/...?v=…` |

---

## 6. Media in `/resources`

Prefer Plex-style folders (see README). Flat files at the root still count as movies.

| Put this | Result |
| --- | --- |
| `.mp4` (H.264 + AAC), name ending in `.even` | What the player prefers |
| matching `.srt`, or text subs inside an `.mkv` | Become `.vtt` on boot |
| `.mkv` | Kept as the original. Remux makes the MP4. HEVC may still not play in every browser, because video is copied, not re-encoded |
| `ffmpeg` on PATH | Remux, subtitle extract, and poster frames |

**Container** = the file box (`.mp4`, `.mkv`).  
**Codec** = how frames/audio are compressed (H.264, AAC, …).  
Browsers care about both.

---

## 7. How to run

From the repo root:

```powershell
npm run dev
```

Or two terminals:

```powershell
npm start --prefix backend
npm run dev --prefix frontend
```

Then open http://localhost:5173 on this PC.

| URL | Purpose |
| --- | --- |
| http://localhost:5173 | UI (this PC) |
| `http://<pc-ip>:5173` | UI (phone/TV on LAN) |
| http://localhost:5000/library | Catalog JSON (direct) |
| http://localhost:5000/video/:id | Stream (direct) |

### 7.1 LAN / phone / TV

Your PC hosts the app. Other devices on the **same LAN** (Ethernet and/or Wi‑Fi through the same router) are just browsers visiting it.

```text
Phone/TV  --LAN-->  Router  --LAN-->  PC (Vite :5173 → proxy → Express :5000 → files)
```

1. PC: run `npm run dev` (both servers up).
2. PC: `ipconfig` → note the **IPv4 Address** on Ethernet or Wi‑Fi (e.g. `192.168.0.14`).
3. Phone/TV: open `http://192.168.0.14:5173`.
4. Smoke-test API only: `http://192.168.0.14:5000/library` should return JSON.

**Common gotchas**

| Symptom | Likely cause |
| --- | --- |
| Page won’t load on phone | Firewall blocking **5173**, or Vite not restarted after `host: true` |
| `/library` works but UI does not | Hitting `:5000` only; UI is on **5173** |
| Posters/video broken on phone with old builds | Hardcoded `localhost:5000` (fixed via relative URLs + proxy) |
| Devices can’t see each other | Guest Wi‑Fi / client isolation / different subnet |

`localhost` always means “this device.” On the phone it is never your PC.

---

## 8. Glossary

| Term | Meaning |
| --- | --- |
| Route / endpoint | A URL the server handles (`/video/:id`) |
| Middleware | Code that runs for requests before routes (CORS lives here) |
| CORS | Browser rule + response headers allowing one origin to use another |
| Proxy (Vite) | Dev server forwards `/library` etc. to Express so the browser stays same-origin |
| LAN IP | Your PC’s address on the local network (e.g. `192.168.0.14`) |
| `localhost` | Always “this device,” not another machine on the LAN |
| Range / 206 | “Send only these bytes” / partial content |
| Hook | Automatic work at a lifecycle moment (here: server boot — organize, captions, remux, posters, even volume) |
| `.even` | The finished playback MP4. The plain MP4 is deleted after this file exists |
| `.skip-even` | Empty marker file. Even volume skips that show until the marker is removed |
| `.partial.mp4` | A remux or rebuild still in progress. Not part of the catalog |
| SRT / VTT | Subtitle formats; VTT is what `<track>` wants |
| Catalog | In-memory list of movies/series built from folders |
| Stream | Send data in pieces instead of loading everything into memory |

---

## 9. Next learning steps

- Watch `/resources` so new files appear without restart
- Enrich titles/posters from TMDB using the `metadata` stub
- The Ubuntu box streams the library with `LUMEN_ROLE=stream`: it organizes new drops and does not remux or run even volume. This PC still does that work. Details are in [ARCHITECTURE.md](./ARCHITECTURE.md) §12 and [DEPLOYMENT.md](./DEPLOYMENT.md).
- 10-foot / remote-friendly UI if you use a TV browser often

Deeper reference: [ARCHITECTURE.md](./ARCHITECTURE.md).
