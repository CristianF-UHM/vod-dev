# Deployment

Two machines. This PC prepares files. The Ubuntu box streams them.

| | This PC | Server (`lumen`) |
| --- | --- | --- |
| Boot | `npm run dev` — organize, remux, posters, even volume | `LUMEN_ROLE=stream` — organize, serve, reuse poster JPEGs |
| Even volume | Yes, external tool on this PC | Never |
| Remux | Yes | No. A finished file is already `.even.mp4`, and planning a remux probes every MKV |
| Subtitle extract | Yes | No. That pass also probes every MKV. SRT files already next to a video are still converted to VTT |
| UI | Vite on port 5173 | Built `frontend/dist`, served by Express on port 5000 |

Open the server from a phone or TV at `http://192.168.0.34:5000`.

## Current state (19 Dec 2026)

SSH is `ssh cristian@192.168.0.34`. The app is the systemd service `vod` at `/opt/vod`, enabled, and running as `cristian`.

| What | Where |
| --- | --- |
| Code | `/opt/vod` |
| Samsung library, the shows being watched | `/mnt/scratch/library` — Windows `L:` and `\\192.168.0.34\library` |
| Whole Samsung disk, including a temp pile that is not the library | `/mnt/scratch` — Windows `S:` |
| OS disk library, where new titles go | `/mnt/library/media` — `\\192.168.0.34\media` |
| OS disk other files, never scanned | `/mnt/library/files` — `\\192.168.0.34\files` |
| Workshop on this PC | `C:\Users\flore\vod-dev\vod-dev-main\resources` — `Movies` and `TV` are empty |
| Even-volume tool | `c:\Users\flore\volume-normalization\volume-normalizing-tool\normalize.js` |

`LUMEN_ROLE=stream`. `LUMEN_LIBRARY_DIRS=/mnt/scratch/library:/mnt/library/media`. The service drop-in is `/etc/systemd/system/vod.service.d/library.conf`.

The OS disk is the Crucial `CT2000P3SSD8` NVMe, 1.8 TB, mounted at `/`. Its root filesystem UUID is `d5d09dd4-19a8-4e6d-ab75-cfc5cf452ed1`. `/mnt/library` is a folder on that OS disk, not a separate mount. The Samsung SSD stays `/dev/sda`, labeled `scratch`, mounted at `/mnt/scratch`. Do not format either disk.

New titles go to `/mnt/library/media` (`\\192.168.0.34\media`). The Samsung library (`L:`) keeps the shows already there. `files` and `S:\Resources\Media` are not libraries.

## Add media

1. On this PC, put the download in `resources\inbox\`, or as a new folder directly under `resources\` (next to `Movies` and `TV`). Do not drop it into `Movies` or `TV` if it still needs organizing.

   A folder in `inbox` names the show. The videos inside it are that show's episodes, including `.avi` and `.divx`. `Veggie Tales(1993–2010)\1993 - VeggieTales - Title.avi` becomes `TV\Veggie Tales\Season 01\Veggie Tales - S01E01 - Title.avi`, then an H.264 `.even.mp4`. A loose file still in `inbox` itself is named from its filename (`Show Name - S01E01 - Title.mkv`). Boot writes `Title.subs.json` for subtitle tracks. Extracted episode titles are written to `TV\<Show>\episodes.json` by transfer. Edit a title there and run transfer again before that episode leaves this PC.
2. From the repo root, run prepare. This organizes, remuxes, and runs even volume, then exits. It does not start the server or pick poster frames:

```bash
npm run prepare
```

Wait until the log prints `Even volume: leveled …` and `Prepare finished`. The terminal shows a percent for the current stage and for the whole run, for example `Prepare  77%  even volume  12/40  30%  Show - S01E12 - Title.mp4`. The process exits on its own. `npm run organize --prefix backend` only shelves files. It does not remux or level them. `npm run dev` is the local UI, and it runs this same file work because the backend boots with it.

A finished episode looks like this, with no sibling `.partial.mp4`:

```text
Show - S01E01 - Title.mkv
Show - S01E01 - Title.even.mp4
Show - S01E01 - Title.subs.json
Show - S01E01 - Title.sub0.vtt
```

A dual-audio title uses `Title.en.even.mp4` and `Title.ja.even.mp4` instead of one `Title.even.mp4`. Do not run the even-volume tool with `--replace` over the library.

3. From the repo root, move the finished playback files onto the OS-disk library. Each run adds files. It does not replace or delete anything already on `\\192.168.0.34\media`.

```bash
npm run transfer
```

For each episode it moves `Title.even.mp4` when that file exists, otherwise the plain `Title.mp4`. Matching `Title.subs.json` and `.vtt` files move beside it. The terminal shows percent, file count, and bytes copied, for example `Transfer  29%  23/80 files  4.2/18.1 GB  TV\Show\Season 01\….even.mp4`. The `.mkv`, `.avi`, and `.divx` stay on `C:`. A file that is already on the server is skipped, and that local file stays too.

`TV\<Show>\episodes.json` on this PC keeps the extracted titles. Correct a title in that file and run transfer again while the episode is still local. Transfer renames those local files, then moves them. It will not rename or replace a file that is already on the server.

When at least one new file has moved and none failed, transfer restarts the server (`ssh cristian@192.168.0.34 sudo systemctl restart vod`). That login has to succeed without asking for a password. Set `LUMEN_SSH` to use a different SSH target.

4. Play the title at `http://192.168.0.34:5000`. The originals stay on `C:` until you delete them. A later re-level uses the original still on this PC. After the playback file is on the server, `npm run clean` deletes those local leftovers so the next `npm run prepare` does not remux a title that is already transferred. `npm run clean -- --dry-run` lists the files and deletes nothing. Clean never deletes files on the server.

Files already under `Movies/` or `TV/` on the server are left in place by the organizer. A manual move or an edit to `Title.subs.json` survives a restart. Watch-progress ids are a hash of the path, so a rename orphans that title's progress.

Edit tags on this PC in `backend/title-tags.json`. Every movie and every show is listed. A TV show has one entry, not one per episode. `tags: []` or `tags: null` means the title has no tags. `npm run pull-tags` copies the server file here first. `npm run push-tags` copies this PC's file to `/opt/vod/backend/title-tags.json`, keeps a `.bak` on the server, and restarts `vod`. Push assumes the PC copy is the one you want on the server. After `npm run transfer`, titles whose playback files are on the server are added to the server tag file, then that server file is copied back to this PC. A failed video is left out of both files.

## Setup record

Recorded while the box was installed. Hardware at that time: Ubuntu 26.04.1 LTS, Intel i5-8600T (6 cores), 10 GiB RAM, Node v22.22.1, npm 9.2.0, git 2.53.0. `ffmpeg` was installed by [deploy/install-on-server.sh](../deploy/install-on-server.sh). User `cristian` can `sudo`.

The Samsung is a 466 GB SSD labeled `scratch`, mounted at `/mnt/scratch`. Samba share `library` (`L:`) points at `/mnt/scratch/library`. Samba share `scratch` (`S:`) is the whole disk. The first library copy was 290.8 GB and 2,947 files, with 0 failed. Jujutsu Kaisen season 3 (151 GB) was deleted on this PC before that copy and is not on the server. After the copy checked out, `resources\Movies` and `resources\TV` on `C:` were deleted.

On 12 Dec 2026 the Crucial `CT2000P3SSD8` was a USB enclosure formatted ext4 and mounted at `/mnt/library`. That disk is now the OS NVMe. `/mnt/library` is a folder on the OS disk. See [Current state](#current-state-19-dec-2026).

## What was removed before the first copy

Jujutsu Kaisen season 3 was 151 GB (`resources/TV/Jujutsu Kaisen/Season 03`, 97 files). It was deleted on this PC so the rest would fit. Seasons 1 and 2 and `Specials` stayed. The 12 season 3 rows were removed from `resources/jujutsu_kaisen_episodes_fixed.json` (59 entries down to 47). Twelve poster JPEGs for those episode ids were removed from `resources/.cache/posters`. `progress.json` had no season 3 watch rows. The per-episode `.subs.json` files lived in the season folder and were deleted with it.

## Run on the server

```bash
sudo systemctl start vod
sudo systemctl stop vod
sudo systemctl restart vod
sudo systemctl status vod
journalctl -u vod -f
```

The unit is [deploy/vod.service](../deploy/vod.service). It runs `node backend/server.js` as `cristian`, with `LUMEN_ROLE=stream`. The live library list is `LUMEN_LIBRARY_DIRS` in `/etc/systemd/system/vod.service.d/library.conf`.

First install, on the server, from a copy of this repo:

```bash
bash deploy/install-on-server.sh
sudo systemctl start vod
```

Run that after the library copy has finished. Starting during the copy lets organize touch files that are still arriving.

## Updates

Git on the server, run by you. Media is not in the repo. From `/opt/vod`:

```bash
bash deploy/update.sh
```

That is `git pull --ff-only`, `npm install` at the root, backend, and frontend, `npm run build --prefix frontend`, then `systemctl restart vod`. Push from this PC first. This PC stays on `npm run dev`.

## Code switches

- `LUMEN_LIBRARY_DIRS` — `path.delimiter`-separated library roots. On the server this is `/mnt/scratch/library:/mnt/library/media`. When it is set, it is the list the app scans. Unset on this PC.
- `RESOURCES_DIR` — single library path used when `LUMEN_LIBRARY_DIRS` is unset. Unset on this PC, so the workshop stays `resources/` next to the repo.
- `LUMEN_ROLE=stream` — skip remux, even volume, and the MKV subtitle probe. Poster JPEGs already in `.cache/posters` are reused instead of picking a new frame every boot.
- `PORT` — default `5000`. `HOST` — default `0.0.0.0`.
- If `frontend/dist/index.html` exists, Express serves that build and falls back to it for Vue routes such as `/watch/:id`. `npm run dev` does not build `dist`, so this PC is unchanged.
