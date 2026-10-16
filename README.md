# vod-dev

Local video-on-demand prototype. Express scans a Plex-style media library under `/resources`, streams files with HTTP range requests, and serves a Vue 3 + Tailwind UI with library → series → player navigation. On boot, matching `.srt` files are converted to WebVTT; posters are grabbed at ~10% into each video via `ffmpeg` (title-card fallback).

## Docs

| Doc | Level |
| --- | --- |
| [How it works](docs/HOW_IT_WORKS.md) | Elementary — overview first, then backend / frontend / resources |
| [Architecture](docs/ARCHITECTURE.md) | Detailed — request path, library model, routes, codecs, ops |

## Layout

- `/backend` — Express API (`server.js`, `library.js`, `posters.js`, `srtToVtt.js`), port **5000**
- `/frontend` — Vue 3 + Vue Router + Vite + Tailwind, port **5173**
- `/resources` — local media (gitignored)
- `/docs` — guides above

## Media library layout

Preferred drop zone is `resources/inbox/`. On backend boot, the **organizer** also picks up loose videos sitting directly in `resources/`, then moves them into Plex-style folders (and pairs matching `.srt` / `.vtt`). After that, SRT→VTT and posters run as usual.

```text
resources/
  inbox/                            ← drop new downloads here
  Movies/
    Some Movie (2020)/
      Some Movie (2020).mp4
      Some Movie (2020).srt          # moved beside the video when matched
      Some Movie (2020).vtt          # built on boot from .srt
  TV/
    Some Show/
      Season 01/
        Some Show - S01E01 - Pilot.mp4
  .cache/posters/                   # generated on boot (not per page load)
```

Episode filenames with `SxxEyy` go under `TV/`; everything else becomes a movie folder. Files already under `Movies/` or `TV/` are left alone.

Run organizer alone (without starting the server):

```bash
npm run organize --prefix backend
```

**Posters:** install [`ffmpeg`](https://ffmpeg.org/) (includes `ffprobe`) on your PATH so the backend can extract a frame at 10% duration. Without ffmpeg, SVG title cards are used instead. TMDB enrichment is stubbed for later (`metadata` on catalog items).

Restart the backend after dropping new files into `inbox/` or `resources/`.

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
| http://localhost:5000/library | Catalog JSON |
| http://localhost:5000/library/series/:id | Series + episodes |
| http://localhost:5000/video/:id | Byte-range stream |
| http://localhost:5000/subtitles/:id | WebVTT captions |
| http://localhost:5000/poster/:id | Poster image |
| http://localhost:5000/meta | Compat shim (first item) |

Enable captions with the player’s **CC** control after play.

## Initialize (already done in this repo)

```bash
mkdir backend frontend

cd backend && npm init -y && npm install express cors
cd ../frontend && npm create vite@latest . -- --template vue && npm install && npm install -D tailwindcss @tailwindcss/vite && npm install vue-router@4
cd .. && npm init -y && npm install -D concurrently
```
