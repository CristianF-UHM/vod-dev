# How this project works

Elementary guide. Assumes you know frontend/backend and basic API calls.

For implementation detail (Range parsing, codecs, CORS headers, etc.), see [ARCHITECTURE.md](./ARCHITECTURE.md).

---

## 1. Overview

This is a **local video-on-demand (VOD) prototype**.

| Piece | Role | Port |
| --- | --- | --- |
| Frontend (Vue + Vite) | UI and HTML5 player | `5173` |
| Backend (Node + Express) | Streams video + captions from disk | `5000` |
| `/resources` | Your local media files (not committed to git) | — |

```
You (browser)  →  Vue UI :5173  →  Express API :5000  →  /resources/*.mp4 (+ .srt → .vtt)
```

Core idea: the player asks for the video over HTTP. The backend answers with **byte ranges** (pieces), not the whole multi-GB file at once. That is still “an API call” — just with video bytes instead of JSON.

---

## 2. What happens when you hit Play

1. Open `http://localhost:5173`.
2. Page loads → frontend calls `GET /meta` to learn if captions exist.
3. Click the card → Vue swaps the thumbnail for a `<video>` tag.
4. Browser requests `GET /video` (often with a `Range` header).
5. Backend streams only the requested bytes (`206 Partial Content`).
6. If captions exist, `<track>` loads `GET /subtitles` (WebVTT). Turn them on with the player’s **CC** control.

Scrubbing the timeline = more Range requests for different byte windows.

---

## 3. Project layout (where things live)

```
vod-dev-main/
├── frontend/          # Vue UI (Vite runs this)
├── backend/           # Express API (Node runs this)
│   ├── server.js      # routes + middleware
│   └── srtToVtt.js    # boot-time SRT → VTT conversion
├── resources/         # put .mp4 and optional .srt here
└── docs/              # this guide + architecture
```

| Folder | Responsibility |
| --- | --- |
| `frontend/` | Looks and clicks. Does **not** read video files from disk. |
| `backend/` | Opens files, speaks HTTP, streams bytes. |
| `resources/` | Source of truth for media. |

Two processes, two ports, talk only over HTTP.

---

## 4. Backend (port 5000)

**Where:** `backend/server.js`  
**What:** Express app that serves three endpoints and one boot prep step.

### 4.1 Boot (before listening)

When Node starts `server.js`:

1. Convert any `.srt` files in `/resources` into sibling `.vtt` files.
2. Pick a video (prefer `.mp4`).
3. Match a subtitle file to that video by similar title.
4. Then start listening on port 5000.

That conversion step is a simple **hook**: automatic work at startup. Browsers need **WebVTT** for `<track>`; they do not use `.srt` natively. Restart the backend after adding a new `.srt`.

### 4.2 Middleware: CORS (sits in front of every route)

**Where in code:** near the top of `server.js`, `app.use(cors(...))` — **before** the route handlers.

**Why here:** the browser treats `localhost:5173` and `localhost:5000` as different origins. Without CORS headers on responses, the browser can block the frontend from using the backend — even if Express is fine.

Think of middleware as a checkpoint every request passes through first.

### 4.3 Routes (the API)

| Endpoint | Returns |
| --- | --- |
| `GET /meta` | Small JSON: which video, whether subtitles exist |
| `GET /video` | Video bytes (full file or a Range slice) |
| `GET /subtitles` | WebVTT caption text |

`/video` streaming in one line: read a byte window from disk with `fs.createReadStream`, pipe it to the response. Status **206** means “here is part of the file.”

---

## 5. Frontend (port 5173)

**Where:** `frontend/src/App.vue`  
**Tools:**

| Tool | Job |
| --- | --- |
| **Vue 3** | UI + reactive state (`playing` false → thumbnail; true → `<video>`) |
| **Vite** | Dev server that serves the Vue app and hot-reloads on save |
| **Tailwind** | Utility CSS classes for the dark layout |

The frontend never opens `/resources` itself. It only calls backend URLs.

Optional captions: if `/meta` says subtitles exist, Vue adds a `<track>` pointing at `/subtitles`.

---

## 6. Media in `/resources`

| Put this | Result |
| --- | --- |
| `.mp4` (H.264 + AAC) | Best for browser playback |
| matching `.srt` | Converted to `.vtt` on backend boot |
| `.mkv` / HEVC | Backend can stream bytes; browser often **cannot** play them |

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

Then open http://localhost:5173.

| URL | Purpose |
| --- | --- |
| http://localhost:5173 | UI |
| http://localhost:5000/video | Stream |
| http://localhost:5000/meta | Discovery JSON |
| http://localhost:5000/subtitles | Captions |

---

## 8. Glossary

| Term | Meaning |
| --- | --- |
| Route / endpoint | A URL the server handles (`/video`) |
| Middleware | Code that runs for requests before routes (CORS lives here) |
| CORS | Browser rule + response headers allowing FE origin to use BE origin |
| Range / 206 | “Send only these bytes” / partial content |
| Hook | Automatic work at a lifecycle moment (here: server boot) |
| SRT / VTT | Subtitle formats; VTT is what `<track>` wants |
| Stream | Send data in pieces instead of loading everything into memory |

---

## 9. Next learning steps

- Watch `/resources` so new `.srt` files convert without restart
- Same hook idea, heavier: auto-convert `.mkv` → `.mp4` with ffmpeg
- Multiple videos via `GET /videos`

Deeper reference: [ARCHITECTURE.md](./ARCHITECTURE.md).
