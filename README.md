# vod-dev

Local video-on-demand prototype. Express scans a Plex-style media library under `/resources`, streams files with HTTP range requests, and serves a Vue 3 + Tailwind UI with library → series → player navigation.

On boot the server organizes new folders, converts captions, remuxes each MKV to an MP4 (video copied, audio AAC), then runs even volume. The played file is `Title.even.mp4` (or `Title.en.even.mp4`). The plain MP4 is deleted after that. The MKV stays. A `.skip-even` file in a show folder skips even volume for that show.

Even volume is an external tool, not an npm dependency:

```text
c:\Users\flore\volume-normalization\volume-normalizing-tool\normalize.js
```

`LUMEN_VOLUME_TOOL` overrides that path. Hand run: `node cli.js <file>` from that folder. Do not pass `--replace` over the library. Boot and deploy notes: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) §5.2 and §12.

## Docs

| Doc | Level |
| --- | --- |
| [How it works](docs/HOW_IT_WORKS.md) | Elementary — overview first, then backend / frontend / resources |
| [Architecture](docs/ARCHITECTURE.md) | Detailed — request path, library model, routes, codecs, ops |
| [Deployment](docs/DEPLOYMENT.md) | The Ubuntu server: disks, stream role, start/stop, updates |

## Basic commands

Run these from the repo root on this PC.

Put new media in `resources\inbox\`, or as its own folder directly under `resources\` next to `Movies` and `TV`. A folder in `inbox` names the show. Do not drop a download into `Movies` or `TV` if it still needs organizing.

```text
resources\inbox\Show Name\episode files...
resources\inbox\Movie Name (2020).mkv
resources\New Show Folder\...
```

Then run the matching command:

| Step | Command | What it does |
| --- | --- | --- |
| 1. Prepare | `npm run prepare` | Organizes inbox media, remuxes, extracts subtitles, and runs even volume. Exits when done. Does not start the server. |
| 2. Transfer | `npm run transfer` | Moves finished `.even.mp4` files and captions to `\\192.168.0.34\media`. Restarts the server if something new moved. |
| 3. Clean | `npm run clean` | Deletes local leftovers after those playback files are already on the server. |
| Preview clean | `npm run clean -- --dry-run` | Lists what clean would delete. Deletes nothing. |
| Local UI | `npm run dev` | Starts the backend and frontend on this PC. |
| Pull tags | `npm run pull-tags` | Copies the server `title-tags.json` to this PC. |
| Push tags | `npm run push-tags` | Writes this PC’s `backend/title-tags.json` to the server and restarts `vod`. |
| Organize only | `npm run organize --prefix backend` | Shelves files into `Movies/` and `TV/`. Does not remux or level them. |

Wait for prepare to print `Prepare finished`, then transfer, then clean. Details are in [Add media](#add-media).

## Ubuntu server

Playback for the TV and phones is [http://192.168.0.34:5000](http://192.168.0.34:5000). Include `http://`.

SSH in with `ssh cristian@192.168.0.34`. The app is a systemd service named `vod`. It keeps running after you close that session, and it starts again when the box boots. There is no terminal window to leave open.

```bash
sudo systemctl status vod
sudo systemctl start vod
sudo systemctl stop vod
sudo systemctl restart vod
journalctl -u vod -f
```

`status` should show `active (running)`. The service already listens on port 5000, so a second `node` or `npm start` in that SSH session will fail with the port in use. `journalctl -u vod -f` is the live log. Ctrl+C stops the log and leaves the app running.

The code is `/opt/vod`. The running service streams from two library folders:

- `/mnt/scratch/library` — the Samsung disk, which is `L:`
- `/mnt/library/media` — the OS disk

A show can live in either one. `/mnt/library/files` is not one of those folders, so the app never reads it.

```text
/mnt/scratch/library/   Movies/  TV/  inbox/     ← L: on the Samsung, streamed
/mnt/library/media/     Movies/  TV/  inbox/     ← OS disk, streamed
/mnt/library/files/     anything else            ← not streamed
```

From this PC the OS-disk shares are `\\192.168.0.34\media` and `\\192.168.0.34\files`. `S:` is the whole Samsung disk. `L:` is its library folder, `S:\library`. Shows already on the server stay on `L:`. New titles go to `\\192.168.0.34\media`. This PC is the workshop.

## Add media

Do this on this PC, then move the finished playback files to the OS-disk library. The full writeup is [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

1. Put the new download in `resources\inbox\` (or as its own folder directly under `resources\`, next to `Movies` and `TV`). A folder in `inbox` names the show. Do not drop it into `Movies` or `TV` if it still needs organizing.
2. From the repo root, run prepare. This organizes, remuxes, and runs even volume, then exits. It does not start the server:

```bash
npm run prepare
```

Wait until the log says `Even volume: leveled` and `Prepare finished`. The terminal also shows a percent for the current stage and for the whole run. A finished episode is `Title.even.mp4` (or `Title.en.even.mp4`) beside the MKV, the `.vtt` files, and `Title.subs.json`. There should be no `.partial.mp4`. `npm run dev` boot logs stay the same.

3. Move the finished playback files onto the OS-disk library. This adds files. It does not replace or delete anything already there:

```bash
npm run transfer
```

It moves `Title.even.mp4` when that exists, otherwise the plain `Title.mp4`, plus the matching subtitle files. The terminal shows percent, file count, and bytes copied. Originals stay on `C:`. A file already on `\\192.168.0.34\media` is left alone. After a successful move of at least one new file, this restarts the server.

After those playback files are on the server, run `npm run clean` to delete the local originals and leftovers. Prepare remuxes an MKV again when the local `.even.mp4` is gone, so clean that workshop copy once the server already has the title. `npm run clean -- --dry-run` only lists the files.

4. Play the new title at [http://192.168.0.34:5000](http://192.168.0.34:5000).

New files stay invisible until `vod` restarts. `npm run transfer` does that restart when it moved something. If the restart fails, the script prints the `ssh` command to run.

The server files new drops into `Movies/` and `TV/` and does not run even volume. Level a file on this PC, then run `npm run transfer` again. Files already on the server are left where they are. The episode title on screen comes from the filename. `TV\<Show>\episodes.json` on this PC is the place to correct a title before that episode is moved.

Tags live in `backend/title-tags.json`. Every movie and every TV show is listed. A show has one entry, not one per episode. A missing, null, or empty `tags` array means the title has no tags, and the home page treats that title as untagged. Run `npm run pull-tags` first so this PC has the server copy, edit that file, then run `npm run push-tags`. Push replaces `/opt/vod/backend/title-tags.json` and restarts `vod`. `npm run transfer` adds titles that actually landed on the server to the server tag file, then copies that server file back to this PC. A video that failed to transfer is not added.

After a code change is pushed from this PC, update the box from `/opt/vod`:

```bash
bash deploy/update.sh
```

That pulls, installs, rebuilds the UI, and restarts the service. Preparing a new download on this PC is `npm run prepare`. `npm run dev` below is the local UI, and its backend runs the same file work.

## Layout

- `/backend` — Express API (`server.js`, `organize.js`, `library.js`, `tags.js`, `remux.js`, `levelVolume.js`, `extractSubs.js`, `posters.js`, `srtToVtt.js`, `prepare.js`, `transfer.js`, `clean.js`, `cliProgress.js`), port **5000**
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
      Some Movie (2020).mkv          # kept
      Some Movie (2020).even.mp4     # played, after even volume
      Some Movie (2020).vtt
  TV/
    Some Show/
      .skip-even                     # optional: do not level this show
      Season 01/
        Some Show - S01E01 - Pilot.mkv
        Some Show - S01E01 - Pilot.even.mp4
        Some Show - S01E01 - Pilot.subs.json
      Extras/                        # S00 / S99, not a normal episode number
  .cache/posters/                   # generated on boot (not per page load)
  .cache/progress.json              # watch progress (do not commit)
```

Episode filenames with `SxxEyy` go under `TV/`. A season number of 0 or 99 goes to `Extras/`. Files already under `Movies/` or `TV/` are left alone. A second language in the MKV becomes `Title.ja.even.mp4` beside the English file.

Run organizer alone (without starting the server):

```bash
npm run organize --prefix backend
```

**Posters:** install [`ffmpeg`](https://ffmpeg.org/) (includes `ffprobe`) on your PATH so the backend can extract a frame at 10% duration. Without ffmpeg, SVG title cards are used instead. TMDB enrichment is stubbed for later (`metadata` on catalog items).

For the local UI, restart `npm run dev` after dropping new files into `inbox/` or `resources/`. For the Ubuntu library, use `npm run prepare`, then `npm run transfer`, then `npm run clean`.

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
