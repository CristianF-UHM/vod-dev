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

### On this PC

Open [http://localhost:5173](http://localhost:5173).

### On another device (phone / TV / laptop on the same LAN)

Your PC is the server. Other devices are clients. They do **not** use `localhost` (that always means “this device”).

1. Find this PC’s LAN IP (`ipconfig` → Ethernet/Wi‑Fi **IPv4 Address**, e.g. `192.168.0.14`).
2. On the phone/TV browser open: `http://192.168.0.14:5173` (use your IP).
3. If the page does not load, allow Node through Windows Firewall for port **5173** (and **5000** if you hit the API directly).

Vite listens on all interfaces (`host: true`) and **proxies** `/library`, `/video`, `/poster`, `/subtitles`, `/meta` to Express on port 5000. The UI uses relative URLs, so video/posters go to your PC, not to `localhost` on the phone.

```text
[ Phone / TV browser ]
        │  http://<pc-ip>:5173/...
        ▼
[ Your PC — Vite :5173 ]  ──proxy──►  [ Express :5000 ]  →  /resources
```

Same idea whether the PC is on Wi‑Fi or Ethernet: both devices must be on the **same LAN** (not a guest/isolated network).

| URL | Purpose |
| --- | --- |
| http://localhost:5173 | UI on this PC |
| `http://<pc-ip>:5173` | UI from phone/TV (proxied API) |
| http://localhost:5000/library | Catalog JSON (direct) |
| http://localhost:5000/video/:id | Byte-range stream |
| http://localhost:5000/poster/:id | Poster image |

Enable captions with the player’s **CC** control after play.

## Initialize (already done in this repo)

```bash
mkdir backend frontend

cd backend && npm init -y && npm install express cors
cd ../frontend && npm create vite@latest . -- --template vue && npm install && npm install -D tailwindcss @tailwindcss/vite && npm install vue-router@4
cd .. && npm init -y && npm install -D concurrently
```
