# YouTube Watch Later

A local library for **Vlad Ciurca**'s YouTube Watch Later queue. Filter by watch status and category, sort, search, and click to resume on YouTube.

GitHub is the source of truth. Vercel auto-deploys from `main`.

## Live progress (v1)

YouTube's API does not expose Watch Later or watch percent. The live path is:

1. Logged-in Chrome extension scrapes `youtube.com/playlist?list=WL`
2. POST upserts into **this** project's store by YouTube video id
3. The Vercel site reads that store

The Google Sheet is **seed only** (`public/data/videos.json`, 2026-08-27, 665 videos + Tech/Business tags). Seed `category` is derived from those sheet tags plus the same title/author classifier the sync path uses. The app never writes progress back to the sheet and never rereads it at runtime.

Opening a video in the library does **not** mark it watched. Progress updates only after you watch on YouTube and run **Sync now**.

Until the first successful sync, the site shows the committed seed snapshot.

## Chrome extension

See [extension/README.md](extension/README.md) for Load unpacked steps.

Short version:

1. `chrome://extensions` → Developer mode → **Load unpacked** → select `extension/`
2. Set the sync secret (same as Vercel `SYNC_SECRET`)
3. Click **Sync now**
4. Refresh the site

Videos that disappear from Watch Later keep their last snapshot and get `droppedAt`. The **Dropped** filter then lists them. That means **not in the last full YouTube WL scrape**, not that you marked the video dropped.

If the playlist header states a video count, a scrape is complete only when it collected at least 98% of that count. Otherwise, when the header count is missing, a scrape is treated as truncated if it has fewer than 80% of the previous on-list library and that library has at least 50 videos. A truncated scrape does **not** mark missing videos Dropped. The library is stored with `partial: true` and the UI shows **sync incomplete**. A later full scrape still drops videos that are actually gone.

The first live scrape only read YouTube's first page (~100 videos) and stamped `droppedAt` on the rest of the seeded library. A later ~100-video sync is not treated as partial once only those 100 remain on-list, so the false stamps stuck. The updated extension sends `{ resetDropped: true }` **once** on the next sync (reload unpacked, then Sync now). That clears current Dropped stamps, then merge runs as usual: videos in the scrape stay on-list; a full scrape re-drops videos that are actually gone; a partial scrape does not mass-drop the restored ones.

Extension 1.6.0 puts a single **Sync now** button in the popup (scrape first, then a capped Done-to-YouTube step in the background) and has the daily auto-sync do both steps, with a **Mark Done videos watched on YouTube** toggle that defaults on and migrates the older autoDoneEnabled setting. Extension 1.5.3 fixes the Arc macOS popup that clipped the UI down the middle (Retina / zoom mismatch), keeps a video Done once it has reached 95% even if YouTube later shows a reset bar, and treats a scrape that ran to the end of the playlist (or is short only by unavailable placeholder rows) as complete, while keeping the 80% previous-library guard. 1.5.2 records a specific popup line for every Run now that does not get an accepted upload (missing secret, 401/403, network, empty or incomplete scrape, tab timeout, run never started or killed) and reads playlist progress from `startPercent` / `percentWatched` plus duration from an accessibility label. 1.5.0 syncs automatically once a day while the browser is open; 1.5.1 reloads a reused Watch Later tab before scraping it (an open or sleeping tab served stale page data, so newly added videos were missed), stops an incomplete scrape from counting as the day's sync, and makes the popup say when the next sync is due and why a check was skipped (see `extension/README.md`); 1.4.0 added a manual **Sync Done to YouTube** button (see `extension/README.md` and `extension/CHANGELOG.md`). The 1.3.0 scrape follows the current Watch Later Innertube page: `lockupViewModel` rows, the continuation token that sits in the video list (not the empty sibling token), `browse` or `next` from the command's `apiUrl`, and a `SAPISIDHASH` header from the `SAPISID` cookie. It keeps requesting pages until the token runs out, capped at 5,000 videos. If that result is still under 98% of the header count (for example `1,234 videos`), it scrolls the playlist DOM until the row count stops growing. Reload unpacked (or install `extension/watch-later-sync.zip`) and click **Sync now** once.

`savedRank` is the scraped playlist order (0 = top of Watch Later), not a per-row index and not publish date or time remaining. A partial scrape keeps videos it missed after the scraped ones, in their previous relative order. Dropped videos sort last under **Saved**.

New Watch Later videos get a `category` at sync time from title + channel: majority category channels already in the library, plus keywords. Categories:

| `category` | Label | Heuristics |
| --- | --- | --- |
| `tech` | Tech / Business | Sheet `techBusiness: true` is never overwritten. Else YC/SaaS/AI/VC/investing and majority-tech channels |
| `health` | Health / longevity | Bryan Johnson, Attia, Huberman, sauna, sleep, workouts, posture, diet |
| `dating` | Dating / relationships | Divorce, attraction, masculinity, Naval on love, Orion Taraban |
| `trailers` | Trailers | Apple TV, official trailer, teaser, movie/TV promos |
| `travel` | Travel / packing | Pack Hacker, backpacks, hotels, packing lists |
| `other` | Other | Default when unsure |

If a video already has `techBusiness: true` from the sheet or previous library, category stays `tech`. The Google Sheet is never reread.

Each row shows the YouTube published date (`publishedTimeText` / "4 weeks ago"), parsed to ISO at scrape time. **Published** sorts newest first; videos without a date sort last. Later scrapes that omit a date keep the previous `publishedAt`.

Status is recomputed from watched percent (`statusFromWatchedPct` in `api/_lib/progress.mjs`; the browser re-derives it on load so older stored statuses follow the same rules):

| Watched % | Status |
| --- | --- |
| 95+ | Done |
| 90–94 | Almost finished |
| 40–89 | Partially watched |
| 10–39 | Barely started |
| 0–9 | Not started |

**Done** is one shared threshold, `DONE_THRESHOLD_PCT = 95` in `api/_lib/threshold.mjs`, used by the UI (`isDone`), the Queue auto-removal (`isDoneVideo`), the "Done" label and the locked check. It depends only on watch progress, not on whether the video is still in the playlist. A missing or null `watchedPct` is never Done, and an unknown duration (0s) no longer makes a video Done. Marking done by hand (`done.json`) still works below 95% and survives syncs.

`remainingSec = durationSec * (1 - watchedPct / 100)`. Resume `t` comes from playlist progress.

## Storage (private GitHub data repo)

The four documents live as plain JSON files in a private GitHub repo (`vladciurca/youtube-watch-later-data`), each in its own shape (no wrapper), at the same paths the old Vercel Blob store used:

| File | Written by |
| --- | --- |
| `watch-later/library.json` | `POST /api/sync` (only when the content changed, or once per 18h to refresh `syncedAt`) |
| `watch-later/done.json` | `POST /api/done` |
| `watch-later/queue.json` | `POST /api/queue`, and a sync / Mark done removing Done videos |
| `watch-later/downloaded.json` | `POST /api/downloaded`, and a sync / Mark done clearing Done videos |

How it works (`api/_lib/store.mjs`, `api/_lib/github-store.mjs`):

- Reads use the GitHub contents API and keep the file's `sha`; every write sends that `sha` back, so a concurrent write is detected (HTTP 409/422) instead of overwritten. Reads revalidate with `If-None-Match`, and a `304` does not count against GitHub's rate limit.
- On a conflict the write is **re-applied on fresh data**, not retried blindly: the store re-reads the file and merges the caller's change (previous copy → next copy) into the fresh copy. Additions, removals and reorders from both writers survive; for the library, videos the other sync changed are kept and a Done video is never un-Done. Up to 5 attempts with a short backoff, then the request fails with a clear 503.
- A failed read (including a **404**: missing file, wrong branch or prefix, or no token access) is an error. It is never treated as an empty document and is never followed by a write. The app never creates the files; initialise the repo once (below).
- Requests time out after 8s. GitHub error messages are passed through with the token redacted.
- Writes are skipped when nothing changed (same rule as before: the library ignores `syncedAt` until it is 18h old; lists compare their items).

### Vercel env

- `SYNC_SECRET` — required on `POST /api/sync` via `X-Sync-Secret`
- `GITHUB_DATA_TOKEN` — fine-grained token with **Contents: read and write** on the data repo only
- `GITHUB_DATA_REPO` — `owner/name`, e.g. `vladciurca/youtube-watch-later-data`
- `GITHUB_DATA_BRANCH` — optional. Production defaults to `main`; **preview deployments default to `preview`** and refuse `main` (and `GITHUB_DATA_LIVE_BRANCH`, default `main`, if production uses another branch) unless `GITHUB_DATA_ALLOW_MAIN_FROM_PREVIEW=1`
- `GITHUB_DATA_PREFIX` — optional folder inside the data repo (default: repo root)

On any Vercel deployment, a missing `GITHUB_DATA_TOKEN` or `GITHUB_DATA_REPO` makes every storage call fail with a 503 configuration error. There is no silent fallback to local files there. Without GitHub config outside Vercel (local runs, tests, `vercel dev`), storage uses local files under `.data/` (or `WL_DATA_DIR`), where a missing file reads as an empty document.

`BLOB_READ_WRITE_TOKEN` is no longer used by the app; only the import script reads it.

### Initialise the data repo

Create the private repo with a `main` branch (and a `preview` branch for preview deployments), then create the four files once:

```bash
GITHUB_DATA_TOKEN=... GITHUB_DATA_REPO=vladciurca/youtube-watch-later-data \
  node scripts/import-from-blob.mjs --branch main --init
```

`--init` only creates missing files (`library.json` as `{}`, which reads as "no live library yet", so the site shows the seed until the first sync; the lists as empty). Combine it with an import source to fill in whatever the source has.

### Importing the old Blob data

`scripts/import-from-blob.mjs` (`npm run import-data -- ...`) copies the four documents into the data repo on the branch you name. Every source document is read and validated before anything is written.

```bash
export GITHUB_DATA_TOKEN=... GITHUB_DATA_REPO=vladciurca/youtube-watch-later-data

# from the Vercel Blob store, once it is readable again (GET only, never writes to Blob)
BLOB_READ_WRITE_TOKEN=... node scripts/import-from-blob.mjs --branch main --from-blob --dry-run
BLOB_READ_WRITE_TOKEN=... node scripts/import-from-blob.mjs --branch main --from-blob

# from local JSON files: <dir>/library.json, done.json, queue.json, downloaded.json (any subset)
node scripts/import-from-blob.mjs --branch main --from-dir ./export --dry-run
node scripts/import-from-blob.mjs --branch main --library ./lib.json --done ./done.json
```

Local files can be the stored documents or values copied from a browser's offline cache (DevTools → Application → IndexedDB → `watch-later-offline` → `kv`: keys `library`, `done`, `queue`, `downloaded`). The `library` entry's `{ library, cachedAt }` wrapper is unwrapped automatically.

Modes:

- `--mode merge` (default). Never un-Dones anything:
  - **library**: every video from either copy is kept. The more recently synced copy sets the order, the top-level fields and per-video fields. A video that is Done (≥ 95%, `DONE_THRESHOLD_PCT`) in either copy stays Done and gets `needsYouTubeMarkWatched`, so the extension pushes the mark back. A video on the list in the newer copy is on the list; if both copies have a `droppedAt` stamp, the earlier one is kept.
  - **done.json**: union by id, with the earliest `doneAt`. If an id is only in the older copy, and was marked done before the newer copy was last written, it may have been un-Done later. Such ids are listed as `possiblyUndone` in the output, kept Done, and left for you to resolve.
  - **queue.json / downloaded.json**: union by id (target order first). If the target was changed after the source copy was last written, the target is kept as is and the source-only ids are listed as `skipped`.
  - A missing target file is created from the source. Running the import again changes nothing.
- `--mode replace`: a straight copy of each source document over the target.
- `--dry-run`: prints the per-file plan and writes nothing.

## Local run

```bash
npm install
npm test
npm run dev
```

Dev server: [http://127.0.0.1:43141](http://127.0.0.1:43141)

```bash
npm run build
npm run preview
```

`/api/*` is served on Vercel. Locally the UI falls back to `public/data/videos.json`. Tests never touch the network: storage tests run against an in-memory backend or a mocked `fetch`.

## Default view

- No filters: every video shows on load, including Done and Dropped. Status and category chips start unselected (single-select chips; click one to filter, click the selected chip to show all again). The search box starts empty and the Dropped toggle starts off, which does not hide dropped videos while no status is selected.
- Sort: **Saved** — YouTube Watch Later order (`savedRank` 0 is the top of the list). Until the first sync, the seed has no rank and **Saved** keeps the seed's order. **Remaining** sorts least leftover time among unfinished videos first, Done / 100% last. Leftover under an hour shows `M:SS` (e.g. `6:00 left`); hours stay `1h 4m left`. **Published** sorts newest upload first, missing dates last. **Watched %** still sorts highest `watchedPct` first

Click the thumbnail or title to open the video. That click does not change `watchedPct` or `status`. On desktop, the row is the same https resume link as before (`https://www.youtube.com/watch?v={id}&t={t}s`) and opens in a new tab. On iPhone and iPad it uses `youtube://www.youtube.com/watch?v={id}` (with `&t=` when there is a resume time) so the YouTube app opens; if the app does not open, it falls back to the same https resume link.

## Downloaded

YouTube does not expose which videos were downloaded in the app, so each row has a **Downloaded** toggle. Tap it after you download a video with YouTube Premium. A small **Downloaded** badge appears on the row, and the **Downloaded** tab lists only those videos. The library still opens on **All** with no filters.

- Stored server-side in its own file in the data repo, `watch-later/downloaded.json`, via `/api/downloaded` (GET list, POST `{ op: { type: "downloaded" | "undownloaded", id } }`). A library sync never writes this file, so the marks survive across devices and syncs. Offline taps go through the same IndexedDB queue as Done and Queue, and flush when you are back online.
- When a video becomes **Done** (watched 95% or more, or marked done by hand), the Downloaded mark is cleared automatically, both in the app and on the server.
- Done videos cannot be marked downloaded.


## Queue

A star on every row adds or removes a video from the **Queue**. The **Queue** tab (with a count) shows only queued videos in queue order; the app still opens on **All** with no filters. Reorder by dragging the handle (works by touch), or use the move-to-top / up / down buttons. Filters and sort do not apply inside the Queue.

- Stored server-side in its own file in the data repo, `watch-later/queue.json`, via `/api/queue` (GET list, POST `{ op }` with `add | remove | top | up | down | reorder`). Phone and laptop read the same list; each re-reads it when the tab is focused or Refresh is pressed. **No database migration is needed.**
- The extension sync rewrites `watch-later/library.json` only when the library contents changed (a same-day re-sync that only moves the clock does not upload). It never writes queue ordering, and a video that becomes Dropped stays queued. After a sync, videos that are now **Done** (nothing left to watch) leave the Queue in that one write. Reading the Queue does not write. If a Done video is still queued, the app removes it once. Tapping the star again also removes a video.
- **Mark done:** each row (and each Queue row) has a check button. It stores an explicit Done in its own file in the data repo, `watch-later/done.json`, via `/api/done` (POST `{ op: { type: "done" | "undone", id } }`), which a sync never writes, so it survives syncs even if YouTube progress is lower. Marking done also removes the video from the Queue; the check button on a marked row is "Mark not done" (undo). Videos already at 100% on YouTube show a locked check.
- Reordering on touch uses native non-passive touch listeners on the drag handle only (iOS Safari needs this to stop the page scrolling); mouse uses pointer events. Move-to-top / up / down buttons are 44px on phones.
- The Queue never touches YouTube's real Watch Later playlist.
- If the Queue API cannot be reached (e.g. storage is not configured while you are online and have no saved list yet), the tab says the Queue is unavailable. Once a list has been saved on the device, Done and Queue taps still work offline and sync when the connection returns.

## Offline on iPhone

The site is an installable PWA. After you open it once while online, the last-fetched library, Done/Queue state, and thumbnails are cached and the app shell loads without a network. Done and Queue changes made offline are queued on the device and synced when you are back online (and again when you reopen the app).

On iPhone:

1. Open the site in Safari while online and wait for the list to appear.
2. Share → **Add to Home Screen**. Home Screen is what keeps the cache around; Safari may evict site data for a page you only visit in the tab switcher.
3. Open the home-screen icon later, including in airplane mode. An **Offline, showing saved list from …** banner appears when there is no connection.
4. Tap a video's thumbnail or title to open it in the YouTube app, then download it there with Premium.

iOS notes: service workers work in Safari and in home-screen PWAs. Storage can still be evicted under memory pressure, especially if the app was never added to the Home Screen. Playing a video still needs a network or a YouTube Premium download in the YouTube app; this app does not store the videos themselves.

## Out of scope

Backend scrapes that use your YouTube cookies, sheet writes, Origin mirroring, and public-library auth. The write API is secret-header protected; the library itself stays public.
