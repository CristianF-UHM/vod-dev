# How this project works

Elementary walkthrough of the stack and why each piece exists. Assumes you know frontend/backend and basic API calls, and want the fundamentals behind this VOD prototype.

---

## The big picture

```
Browser (Vue app)  →  asks for video  →  Express server  →  reads file from disk  →  sends bytes back
     port 5173                              port 5000
```

1. You open the site in the browser.
2. You click play.
3. The `<video>` tag requests `http://localhost:5000/video`.
4. The backend does **not** send the whole ~2GB file at once. It sends **pieces** (ranges) so you can scrub the timeline.

That “ask for a piece of a file” behavior is still just an HTTP request — a special kind of API call with a **Range** header.

---

## What is Node.js?

**Node.js** = JavaScript that runs on your computer (not only in the browser).

- Browser JS: draws UI, reacts to clicks.
- Node JS: opens files, listens on a port, serves data.

We use Node so the backend can be written in JavaScript too.

---

## What is Express?

**Express** = a small library that makes writing a web server easier.

Without Express you’d hand-write a lot of HTTP plumbing. With Express you say:

- “When someone does `GET /video`, run this function.”

That function is your **route** (one API endpoint).

In this project:

| Piece | Meaning |
| --- | --- |
| `app.get('/video', ...)` | API endpoint for the video |
| `cors` | Lets the frontend (port 5173) call the backend (port 5000) without the browser blocking it |
| `fs` (built into Node) | Read the video file from disk as a **stream** (chunk by chunk) |

### Why CORS?

Browsers treat different ports as different “origins.”

- Frontend: `http://localhost:5173`
- Backend: `http://localhost:5000`

Without `cors`, the browser may refuse the video request even if the server is fine. `cors` tells the browser: “it’s okay for this frontend to talk to this backend.”

---

## HTTP Range requests (the streaming trick)

Normal download:

- Browser: “Give me the whole file.”
- Server: `200 OK` + entire file.

Streaming / scrubbing:

- Browser: “Give me bytes 1,000,000–2,000,000.”
- Server: `206 Partial Content` + just that slice.

Headers involved:

- Request: `Range: bytes=0-1023`
- Response: `Content-Range: bytes 0-1023/2025797543`
- Status: **206** (partial), not 200 (full)

Why it matters: without this, seeking in the video timeline is slow or broken, because the browser would need the whole file first.

`fs.createReadStream(path, { start, end })` = “open the file and only read this byte window.”

---

## What is Vue 3?

**Vue** = a frontend framework for building UI with reusable pieces and **reactive state**.

“Reactive” means: change a variable → the screen updates.

In `App.vue`:

```js
const playing = ref(false)
```

- `playing === false` → show thumbnail + play button
- click → `playing = true` → show `<video>`

You don’t manually hide/show DOM nodes; Vue re-renders from that state.

### `<script setup>`

A shorter Vue 3 way to write a component’s logic. Stuff you declare at the top is available in the template.

### Transition

Vue’s `<Transition>` wraps the swap from thumbnail → video so it can fade/scale instead of popping instantly. Purely UI polish.

---

## What is Vite?

**Vite** = the frontend **dev server + bundler**.

While you code:

- Serves your Vue app (usually port 5173)
- Hot-reloads when you save a file

When you ship for real, Vite can also **build** the app into static files. For this prototype we mostly use `npm run dev`.

Think of Vite as “the tool that runs and packages the frontend,” not the UI itself.

---

## What is Tailwind CSS?

**Tailwind** = utility CSS classes you put directly in HTML/Vue markup.

Instead of:

```css
.card { background: #18181b; border-radius: 16px; }
```

You write:

```html
<div class="bg-zinc-900 rounded-2xl">
```

Why we used it: fast dark-mode layout without inventing a big custom CSS system. It’s styling only — not a framework like Vue.

---

## Why two folders: `/backend` and `/frontend`?

| Folder | Job |
| --- | --- |
| `backend` | File access, HTTP API, streaming |
| `frontend` | UI, clicks, showing the player |

Same machine, two processes, two ports. They talk over HTTP.

Root `npm run dev` uses **concurrently** so both start with one command. That’s just a convenience script runner — not part of the video logic.

---

## The video path (resources)

Videos (and optional subtitle files) live in `/resources`.

Backend picks a video file in this order when it starts:

1. `.mp4` (best for browsers)
2. `.webm` / `.ogg`
3. `.mkv` (often won’t play in `<video>`)

### Containers vs codecs (tiny fundamentals)

- **Container** = the box (`.mp4`, `.mkv`)
- **Codec** = how the video/audio is compressed (H.264, HEVC, AAC, Opus)

Browsers care about both. HTML5 `<video>` likes **MP4 + H.264 + AAC**. MKV/HEVC often fails even if the server streams bytes correctly.

Server can deliver any file. Browser may still refuse to decode it.

---

## Learning hook: SRT → VTT on boot

A **hook** here means: “when the server starts, automatically do a small prep step before serving traffic.”

Browsers do **not** understand `.srt` subtitle files in a normal `<video>` + `<track>` setup. They understand **WebVTT** (`.vtt`).

So on backend boot (`backend/srtToVtt.js`):

1. Scan `/resources` for every `.srt`
2. Write a sibling `.vtt` (same name, different extension)
3. Skip rewrite if the `.vtt` is already newer than the `.srt` (idempotent)
4. Match the best `.vtt` to the chosen video by title similarity (release tags like `1080p` / `x264` are ignored)
5. Expose it at `GET /subtitles` (`Content-Type: text/vtt`)

The frontend asks `GET /meta` once, and if subtitles exist, mounts:

```html
<track kind="subtitles" srclang="en" label="English" src="http://localhost:5000/subtitles" default />
```

Turn captions on with the player’s **CC** control.

Why this is a great first hook:

- Pure text transform (comma → period in timestamps + `WEBVTT` header)
- No ffmpeg, no queue, no database
- Same pattern you’d later use for “on boot / on file drop → convert MKV to MP4”

---

## Mental model: this is still “an API call”

| Everyday API | This project |
| --- | --- |
| `GET /users` returns JSON | `GET /video` returns video bytes |
| `Content-Type: application/json` | `Content-Type: video/mp4` |
| Client parses JSON | `<video>` decodes frames |
| Optional auth headers | Optional `Range` header |
| Nested resource URL | `GET /subtitles` returns WebVTT text |
| Discovery endpoint | `GET /meta` returns `{ video, subtitles, subtitleUrl }` |

Same HTTP ideas. Different payload.

---

## Commands you’ll use

```powershell
# both servers
npm run dev

# or separately
npm start --prefix backend
npm run dev --prefix frontend
```

- Frontend: http://localhost:5173
- Video API: http://localhost:5000/video
- Meta API: http://localhost:5000/meta
- Subtitles: http://localhost:5000/subtitles

Drop matching `.srt` files next to your video in `/resources`. Restart the backend so the boot hook can rebuild `.vtt`.

---

## Glossary (one-liners)

| Term | One-liner |
| --- | --- |
| Node.js | JS runtime outside the browser |
| Express | Helper library for HTTP routes |
| Route / endpoint | A URL your server handles (`/video`) |
| CORS | Browser rule + server headers so FE can call BE on another origin |
| Stream | Read/send data in pieces, not all at once |
| Range / 206 | “Send only these bytes” |
| Hook | Work that runs automatically at a lifecycle moment (here: server boot) |
| SRT | Common subtitle text format (not native to HTML5 `<track>`) |
| WebVTT / VTT | Browser-native subtitle format for `<track>` |
| Vue | UI framework driven by state |
| `ref` | Reactive variable in Vue |
| Vite | Dev server / build tool for the frontend |
| Tailwind | Utility-class CSS |
| MP4 / H.264 / AAC | Browser-friendly video package |

---

## What you might add later (not built yet)

- A convert hook: watch `/resources` for `.mkv` → write `.mp4` (same idea as SRT→VTT, heavier tool)
- File watcher so new `.srt` files convert without restarting
- Multiple videos + an API like `GET /videos` that returns a list
- Auth, titles, thumbnails from a database

None of that changes the core lesson: **FE asks, BE streams bytes, browser plays** (and optional captions ride along as another HTTP resource).
