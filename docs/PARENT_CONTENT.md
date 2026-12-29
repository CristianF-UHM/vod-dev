# Family library and adult unlock

Design and implementation plan for showing a family library by default, and the full library only after an adult unlock. No code for this feature is in the tree yet.

Related notes: [HOW_IT_WORKS.md](./HOW_IT_WORKS.md), [ARCHITECTURE.md](./ARCHITECTURE.md), [DEPLOYMENT.md](./DEPLOYMENT.md).

---

## 1. Goal

The default app is the family library. A child can open `http://192.168.0.34:5000/` (or `:5173` on this PC) and see only titles marked family-friendly.

The full library is available after an unlock visit. Version 1 shows a real unlock screen and does not check a PIN yet: any tap on that screen starts the adult visit. A later version keeps the same screen and requires a code.

The server enforces the split. Hiding posters in Vue is not enough, because `/watch/:id` and `/video/:id` can be opened directly.

---

## 2. Decisions

| Topic | Choice |
| --- | --- |
| Default view | Family library on every device |
| Unlock page | `/unlock` on the same host and port |
| Parent bookmark | `http://192.168.0.34:5000/unlock` |
| Hidden UI entry | Home page only: tap the `+80s` label in the skip-seconds line |
| Version 1 PIN | Unlock screen exists. Any tap succeeds. No code yet |
| Failed unlock (later) | Stay on the family library |
| After unlock | Redirect to `/` so `/unlock` does not stay in the address bar |
| Visit lifetime | In-memory on the page. A full reload starts locked |
| Idle lock | 30 minutes with no API activity |
| Idle during playback | Video range requests and progress saves count as activity |
| Adult title open at lock | Stop playback, leave that page, show the family library |
| Family title open at lock | Playback may continue |
| Title flag | `audience` on each row in `backend/title-tags.json` |
| Missing `audience` | Treat as `full` (hidden from the family library) |
| Browse tags | Unchanged. `disney` stays a shelf, not a maturity flag |
| Accounts / second port / `?full=` | Out of scope |

`/unlock` is a Vue route. It is not an API path. Access APIs live under `/access`.

---

## 3. Flagging family vs full media

`backend/title-tags.json` already lists every movie and every show. A show has one row, not one row per episode. Transfer already adds new titles to that file. Pull and push already copy it between this PC and the server. That file is the catalog metadata store for this feature.

Do **not** add a `family` browse tag. Home rows treat tags as shelves. A family tag would pull titles out of the untagged TV and Movies rows, or force a special case in every row builder. Audience is access control. Tags stay grouping.

Add one field on each title row:

```json
{
  "title": "Moana",
  "year": 2016,
  "kind": "movie",
  "tags": ["disney"],
  "audience": "family"
}
```

```json
{
  "title": "Jujutsu Kaisen",
  "year": null,
  "kind": "show",
  "tags": [],
  "audience": "full"
}
```

| Value | Family library | Full library |
| --- | --- | --- |
| `"family"` | Shown | Shown |
| `"full"` | Hidden | Shown |
| missing, null, or unknown | Hidden | Shown |

Missing means `full` so a new transfer cannot appear in the family library before someone classifies it.

Rules:

- Movies match the same way tags match today: title and year.
- Shows and movie franchises such as Harry Potter match by show title. Every episode, extra, and franchise film inherits the show row.
- Per-episode audience is out of scope for version 1.
- `tags.js` `loadTagCatalog` and `writeTagCatalog` currently keep only `title`, `year`, `kind`, and `tags`. Both must read and write `audience`, or the next `npm run transfer` will strip the field.
- `upsertTitle` must leave an existing `audience` alone. A newly added title gets no `audience`, which means `full`.
- `tagsSync.js` must keep accepting the file as long as `tags` and `titles` arrays exist. Extra fields are allowed.

Edit audience the same way tags are edited today: `npm run pull-tags`, edit `backend/title-tags.json`, `npm run push-tags`. Push already restarts `vod`.

### First classification pass

These are starting labels for the current tag file. Change any row before implementation if the household rule is different.

**Family**

- Every title currently tagged `disney`
- Veggie Tales
- Spongebob Squarepants 1999 AMZN Zero00
- Joseph King Of Dreams
- The Prince Of Egypt
- Puss In Boots The Last Wish

**Full**

- Jujutsu Kaisen
- The Office Superfan Extended Cut
- Mob Psycho 100

**Decide before coding the catalog filter**

| Title | Why it is open |
| --- | --- |
| Harry Potter | Franchise, later films are darker |
| Fruits Basket | Mixed tone |
| Kpop Demon Hunters 1 | Animated, still a judgment call |
| Featurettes | Depends on which film the extras belong to |

Until a decide-row is marked `family`, the missing-or-full rule keeps it out of the family library.

---

## 4. Visit and lock behavior

```
Open /                  → family library
Open /unlock            → unlock screen
Tap unlock screen (v1)  → adult visit, redirect to /
Bookmark /unlock        → same unlock screen
Home page tap +80s      → same unlock screen
In-app clicks           → adult visit continues
Hard refresh            → family library
Close tab               → family library
30 min no API activity  → family library
```

Version 1 unlock screen:

- Looks like the later PIN page.
- Copy can say the library is locked.
- Any click or tap on that page calls unlock and opens the full library.
- Clicks on `/` and other family pages do nothing special.

Later PIN version:

- Same `/unlock` page.
- Correct code starts the adult visit.
- Wrong code opens the family library.
- The version 1 “any tap succeeds” path is removed at that point.

Hidden header tap:

- Only on the home route (`/`).
- Only the `+80s` text is the hit target.
- No button styling, underline, or hover color.
- The rest of the skip-seconds line stays plain text.
- Watch, series, movie, and browse pages keep an inert header.

There is no second port and no query flag.

---

## 5. Server design

The browser loads video, posters, and captions with native `<video>`, `<img>`, and `<track>` URLs. Those requests cannot send a custom header from Vue memory. Use an **httpOnly cookie** for the adult visit so those media requests carry the unlock.

Cookie rules:

- Name: `lumen_access` (or similar).
- `HttpOnly`, `SameSite=Lax`, `Path=/`.
- Session cookie. No long `Max-Age`.
- Value is a random visit id stored in server memory.
- Server restart clears adult visits. That is acceptable.

Because a cookie survives refresh, the **frontend must lock on every full page load** before it fetches the library. Vue in-app navigation does not remount `App.vue`, so the visit continues while the user clicks around.

Server visit record:

- `id`
- `unlockedAt`
- `lastActivityAt`

Any request that presents a valid cookie updates `lastActivityAt`, including `/video/:id` range requests, `/progress` saves, posters, and library calls.

A visit is adult only when the cookie matches a live record and `now - lastActivityAt` is at most 30 minutes. Otherwise the request is family mode, and the server drops the stale record.

### Access routes

| Endpoint | Behavior |
| --- | --- |
| `GET /access/status` | `{ mode: "family" \| "full" }` |
| `POST /access/unlock` | Version 1: start adult visit, set cookie. Later: require PIN body |
| `POST /access/lock` | Clear cookie and drop the visit |

Vite must proxy `/access` to port 5000, the same way it already proxies `/library` and `/video`.

### Catalog and media filter

Family mode applies to every catalog and media route:

| Route | Family mode |
| --- | --- |
| `GET /library` | Only `audience: "family"` movies and series. Tag list only includes tags that still have a visible title |
| `GET /library/movies/:id` | 404 unless that movie is family |
| `GET /library/series/:id` | 404 unless that show is family |
| `GET /library/items/:id` | 404 unless the movie, or the episode’s show, is family |
| `GET /video/:id` | 404 unless family |
| `GET /subtitles/:id` and `/subtitles/:id/:track` | 404 unless family |
| `GET /poster/:id` | 404 unless that movie, show, or episode’s show is family |
| `GET /progress` | `continueWatching` only family titles. Raw progress file stays complete |
| `GET /progress/:id` | 404 unless family, or empty miss as today if unused by UI |
| `GET /progress/series/:seriesId` | 404 unless that show is family |
| `PUT /progress/:id` | Ignore or 404 for a full title while locked |
| `GET /library/status` | Counts may stay global. The home page must not render hidden titles from status |
| `GET /meta` | First family playable item, or empty |

Use **404**, the same as a missing id. Do not return “locked” or the adult title.

`GET /library` filtering belongs on the server. The frontend may still hide empty rows, as it does today.

Attach `audience` on catalog movies and series when tags are applied, using the same title match as `tagsForMovie` / `tagsForSeries`. Episodes inherit from their show.

---

## 6. Frontend design

New pieces:

- Route `/unlock` → unlock view
- `frontend/src/access.js` (or equivalent) for status, unlock, lock, and boot lock
- Home-page `+80s` hit target in `App.vue`, only when the current route is the library
- Unlock view: version 1 tap-anywhere success

Boot order on every full page load:

1. `POST /access/lock` so a leftover cookie cannot survive refresh.
2. If the path is `/unlock`, show the unlock screen and stop.
3. Otherwise load the family library as today.

After version 1 unlock:

1. `POST /access/unlock`
2. `router.replace('/')`
3. Load `/library` again. The cookie now returns the full catalog.

Idle and mid-visit lock:

- Count API activity the UI already makes. Playback saves progress about every 10 seconds, which keeps a movie from looking idle.
- Also keep a 30-minute client timer so a paused adult watch page does not sit unlocked with no further clicks.
- When the visit ends, `POST /access/lock`.
- If the current title is full-only, leave `/watch/:id` and go to `/`.
- If the current title is family, stay and reload family data as needed.

Continue watching, playlists, and series pages all read filtered APIs, so they follow the same mode. If an adult playlist is in `sessionStorage` and the visit locks, drop or ignore ids the family library cannot play.

Direct URL `/watch/<adult-id>` while locked shows the same not-found state as a bad id, then a path back home.

---

## 7. Implementation steps

Do these in order. Each step should leave the current family-unaware app working until the filter is switched on.

### Step 1. Classify titles in the tag file

- Add `audience` to every row in `backend/title-tags.json`.
- Use the first-pass lists in §3.
- Resolve the decide-rows.
- Do not change browse tags.

No UI change yet. Current app ignores unknown fields.

### Step 2. Preserve `audience` in the tag pipeline

- Read and write `audience` in `loadTagCatalog` and `writeTagCatalog`.
- Keep existing audience on `upsertTitle`.
- Confirm `npm run transfer` tag sync would not strip the field.
- Apply `audience` onto catalog movies and series next to tags.
- Restart still required after a tag-file edit, as today.

Regression: Disney row, untagged rows, pull/push tags, transfer adding a new title.

### Step 3. Access session on the server

- Add in-memory visits, cookie, `/access/status`, `/access/unlock`, `/access/lock`.
- Version 1 unlock ignores PIN.
- 30-minute idle expiry on the server.
- Proxy `/access` in Vite.

Regression: playback, captions, posters, and progress still work with no cookie. Default remains today’s full catalog until step 4.

### Step 4. Filter APIs in family mode

- Default every catalog and media route to family mode.
- Adult cookie lifts the filter.
- Continue watching hides full titles while locked.
- 404 for hidden ids.

Regression: unlocked visit still sees the current full library, including Jujutsu Kaisen, The Office, tags, franchises, extras, dual audio, even-volume files, and watch progress.

### Step 5. Unlock page and boot lock

- Add `/unlock`.
- Production Express already falls back to `index.html` for Vue routes, so a direct `/unlock` load works after a frontend rebuild.
- On `App.vue` mount, lock first, then continue.
- Version 1: any tap on `/unlock` unlocks and replaces to `/`.
- Home-page `+80s` goes to `/unlock`.

Regression: `/`, `/movies`, `/shows`, `/tags/:tagId`, `/movie/:id`, `/show/:id`, `/watch/:id` still load on refresh. Skip shortcuts on the watch page still work. The `+80s` tap is home-only.

### Step 6. Relock paths

- Hard refresh returns to family mode.
- 30-minute idle returns to family mode.
- Adult watch page closes when the visit ends.
- Optional small Lock control can wait. Idle, refresh, and close-tab are enough for version 1.

### Step 7. Manual verification

Use the checklist in §8 on this PC (`:5173`) and, after deploy, on the server (`:5000`) from a phone or TV.

### Step 8. Later PIN

- `/unlock` asks for a code.
- Wrong code opens the family library.
- Remove tap-anywhere success.
- No other route changes.

---

## 8. Regression checklist

Run this after steps 4–6, locked and unlocked.

**Library**

- Home rows still show Continue watching, TV, Movies, Disney, and Show more.
- Untagged vs tagged behavior is unchanged in the full library.
- Harry Potter still groups as a movie franchise when it is visible.
- A family-only visit does not show a full title in any row, browse page, or continue-watching card.

**Playback**

- Play, pause, seek, Range/`206`, resume point, and progress save still work.
- CC tracks still load.
- English / Japanese audio switch still works.
- Even-volume badge still matches the file on disk.
- Next episode, previous episode, playlist, shuffle, and skip shortcuts still work.
- Fullscreen next-episode advance still works.

**Lock**

- `/` is family after a fresh load.
- `/unlock` then tap shows the full library.
- Refresh on `/` returns to family.
- Refresh on an adult `/watch/:id` does not keep playing that title.
- Direct `/video/<adult-id>` fails while locked and works while unlocked.
- Direct `/poster/<adult-id>` fails while locked.
- 30 minutes idle ends the adult visit.
- Watching a title for more than 30 minutes does not unlock-timeout in the middle.
- Phone and TV can open `/unlock` and play family titles without the adult visit.

**Ops**

- `npm run pull-tags` / `push-tags` keep `audience`.
- `npm run transfer` adds a new title without deleting existing `audience` values.
- New transferred title stays out of the family library until marked `family`.
- `npm run dev` still serves UI on 5173 and API on 5000.
- Server deploy still serves the built UI and API on 5000.
- Prepare, remux, even volume, posters, and clean are unchanged.

---

## 9. Out of scope for version 1

- Real PIN digits and retry limits
- User accounts or per-person continue watching
- Second port such as `5006`
- Query flags such as `?full=true`
- Per-episode ratings
- TMDB automatic maturity ratings
- Admin UI for editing audience
- Separate kids hostname

The tag file remains the place to mark a title family or full.
