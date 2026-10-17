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
2. Page loads → frontend calls `GET /library` and shows movie/show posters.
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
│   ├── server.js      # routes + middleware
│   ├── library.js     # folder scan → catalog
│   ├── posters.js     # ffmpeg frame / title card
│   └── srtToVtt.js    # boot-time SRT → VTT conversion
├── resources/         # Movies/ TV/ layout (see README)
└── docs/              # this guide + architecture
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

### 4.1 Boot (before listening)

When Node starts `server.js`:

1. Organize loose videos from `resources/inbox/` and the `resources/` root into `Movies/` or `TV/` (and move matching subtitles beside them).
2. Convert any `.srt` files under `/resources` (recursive) into sibling `.vtt` files.
3. Scan the library into an in-memory catalog.
4. Generate posters once (~10% into each video via `ffmpeg`, or SVG title cards) into `.cache/posters/`.
5. Then start listening on port 5000.

Browsers need **WebVTT** for `<track>`; they do not use `.srt` natively. Restart the backend after dropping new media into `inbox/` (or the resources root).

### 4.2 Middleware: CORS (sits in front of every route)

**Where in code:** near the top of `server.js`, `app.use(cors(...))` — **before** the route handlers.

**Why it still exists:** useful if something talks to `:5000` from another origin. For the Vue UI in dev, Vite **proxies** API paths so the browser sees one origin (`:5173`) and does not need cross-origin calls for `/library` / `/video` / etc.

### 4.3 Routes (the API)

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
| **Vue Router** | Library → show → watch navigation |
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
| `.mp4` (H.264 + AAC) | Best for browser playback |
| matching `.srt` | Converted to `.vtt` on backend boot |
| `.mkv` / HEVC | Backend can stream bytes; browser often **cannot** play them |
| `ffmpeg` on PATH | Frame posters at ~10% duration |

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
| Hook | Automatic work at a lifecycle moment (here: server boot) |
| SRT / VTT | Subtitle formats; VTT is what `<track>` wants |
| Catalog | In-memory list of movies/series built from folders |
| Stream | Send data in pieces instead of loading everything into memory |

---

## 9. Next learning steps

- Watch `/resources` so new files appear without restart
- Enrich titles/posters from TMDB using the `metadata` stub
- Same hook idea, heavier: auto-convert `.mkv` → `.mp4` with ffmpeg
- 10-foot / remote-friendly UI if you use a TV browser often

Deeper reference: [ARCHITECTURE.md](./ARCHITECTURE.md).
