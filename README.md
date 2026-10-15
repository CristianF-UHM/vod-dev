# vod-dev

Local video-on-demand prototype. Express streams media from `/resources` with HTTP range requests; Vue 3 + Tailwind plays it in the browser. On boot, matching `.srt` files are converted to WebVTT for native `<track>` captions.

## Docs

| Doc | Level |
| --- | --- |
| [How it works](docs/HOW_IT_WORKS.md) | Elementary — overview first, then backend / frontend / resources |
| [Architecture](docs/ARCHITECTURE.md) | Detailed — request path, middleware placement (e.g. CORS), routes, codecs, ops |

## Layout

- `/backend` — Express API (`server.js`) + SRT→VTT boot hook (`srtToVtt.js`), port **5000**
- `/frontend` — Vue 3 + Vite + Tailwind, port **5173**
- `/resources` — local `.mp4` / optional `.srt` (gitignored)
- `/docs` — guides above

## Sample media

Place an H.264 + AAC `.mp4` in `/resources`. Optionally add a matching `.srt`; restart the backend so it builds `.vtt` and exposes `GET /subtitles`.

## Run

```bash
npm run dev
```

Or separately:

```bash
npm start --prefix backend
npm run dev --prefix frontend
```

Open [http://localhost:5173](http://localhost:5173).

| URL | Purpose |
| --- | --- |
| http://localhost:5000/video | Byte-range stream |
| http://localhost:5000/meta | Discovery JSON |
| http://localhost:5000/subtitles | WebVTT captions |

Enable captions with the player’s **CC** control after play.

## Initialize (already done in this repo)

```bash
mkdir backend frontend

cd backend && npm init -y && npm install express cors
cd ../frontend && npm create vite@latest . -- --template vue && npm install && npm install -D tailwindcss @tailwindcss/vite
cd .. && npm init -y && npm install -D concurrently
```
