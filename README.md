# vod-dev

Local video-on-demand prototype. Express streams a file from `/resources` with HTTP range requests; Vue 3 + Tailwind plays it in the browser.

## Docs

- [How it works](docs/HOW_IT_WORKS.md) — elementary walkthrough of Node, Express, CORS, Range/206, Vue, Vite, Tailwind, and why MP4 matters
- [Architecture](docs/ARCHITECTURE.md) — full technical reference: Range/RFC details, streaming I/O, CORS, Vue player lifecycle, codecs, security, and extension roadmap

## Layout

- `/backend` — Node.js + Express (`server.js` on port 5000)
- `/frontend` — Vue 3 + Vite + Tailwind (dev server on port 5173)
- `/resources` — local video files (gitignored); `.mp4` preferred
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

## Sample video

Place an H.264 + AAC `.mp4` in `/resources`. The backend prefers `.mp4` over `.mkv` when both exist.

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

Open [http://localhost:5173](http://localhost:5173). The player requests [http://localhost:5000/video](http://localhost:5000/video).
