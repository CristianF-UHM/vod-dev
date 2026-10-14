# vod-dev

Local video-on-demand prototype. Express streams a file from `/resources` with HTTP range requests; Vue 3 + Tailwind plays it in the browser. On boot, any `.srt` sidecars are converted to WebVTT for native `<track>` captions.

## Docs

- [How it works](docs/HOW_IT_WORKS.md) — elementary walkthrough (including the SRT→VTT boot hook)
- [Architecture](docs/ARCHITECTURE.md) — full technical reference: Range/RFC details, streaming I/O, CORS, subtitle pipeline, Vue player lifecycle, codecs, security, and extension roadmap

## Layout

- `/backend` — Node.js + Express (`server.js` on port 5000); `srtToVtt.js` boot hook
- `/frontend` — Vue 3 + Vite + Tailwind (dev server on port 5173)
- `/resources` — local video + subtitle files (gitignored); `.mp4` preferred
- `/docs` — project documentation

## Initialize (already run in this repo)

```bash
mkdir backend frontend

cd backend
npm init -y
npm install express cors

cd ../frontend
npm create vite@latest . -- --template vue
npm install
npm install -D tailwindcss @tailwindcss/vite

cd ..
npm init -y
npm install -D concurrently
```

## Sample media

Place an H.264 + AAC `.mp4` in `/resources`. Optionally drop a matching `.srt` beside it — the backend converts it to `.vtt` on startup and exposes `GET /subtitles`.

The backend prefers `.mp4` over `.mkv` when both exist.

## Run both servers

From the repo root:

```bash
npm run dev
```

Or separately:

```bash
npm start --prefix backend
npm run dev --prefix frontend
```

Open [http://localhost:5173](http://localhost:5173).

- Video: [http://localhost:5000/video](http://localhost:5000/video)
- Meta: [http://localhost:5000/meta](http://localhost:5000/meta)
- Subtitles: [http://localhost:5000/subtitles](http://localhost:5000/subtitles)

Enable captions with the player’s **CC** control after clicking play.
