# Watch Later Sync (Chrome MV3)

Unpacked Chrome extension that scrapes `youtube.com/playlist?list=WL` while you are logged into YouTube, then POSTs progress to this project's `/api/sync`.

The Google Sheet is **seed only**. This extension is the live write path. Opening a video in the library does **not** mark it watched.

## Load unpacked

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select the `extension/` folder in this repo (the folder that contains `manifest.json`)

You can also unzip `extension/watch-later-sync.zip` and load that folder the same way.

## First-time setup

1. In Vercel → Storage, create a **Blob** store for this project (Hobby is enough). That injects `BLOB_READ_WRITE_TOKEN`.
2. In Vercel → Settings → Environment Variables, add `SYNC_SECRET` (any long random string) for Production and Preview.
3. Redeploy so the API can see both values.
4. Open the extension popup:
   - **Library URL**: `https://youtube-watch-later.vercel.app` (or a preview URL)
   - **Sync secret**: the same `SYNC_SECRET`

## Sync

1. Stay signed into YouTube in Chrome
2. Click **Sync now**
3. The extension opens or focuses the Watch Later playlist, reads the WL playlist in list order (`playlistVideoRenderer` and `lockupViewModel`), and follows the continuation token that sits in that list. A second sibling token that returns an empty body is ignored. Requests use the WEB client context (`clientVersion` and `visitorData` from `ytcfg`) and a `SAPISIDHASH` header built from the `SAPISID` cookie. Pagination stops when the token runs out, or at 5,000 videos
4. The popup reports `Scraped N of M (stated), method innertube` (or `dom`). `M` is the playlist header count, such as `1,234 videos`. If Innertube is under 98% of that count, the extension scrolls the playlist until the row count stops growing and keeps whichever scrape has more unique videos
5. Refresh the site. `savedRank` matches that scraped order. Videos the scrape missed stay after those, in their previous order. Videos gone from a full Watch Later scrape keep their last snapshot and appear under **Dropped**. A short scrape does not mass-drop the rest of the library

## Automatic daily sync (v1.5.0, fixes in v1.5.1, single button in v1.6.0)

While the browser is open, the extension syncs once a day on its own. An hourly alarm checks whether the last **successful** run is more than ~20 hours old, and a one-minute alarm at browser start (and after install/update) catches up if Arc/Chrome was closed. Each run:

1. **Scrape + upload** (the same as **Sync now**), using an inactive tab: it reuses an open Watch Later tab without focusing it, or opens one in the background and closes it afterwards. A reused tab is **reloaded first** (since 1.5.1): a Watch Later tab left open or put to sleep still holds the page data from whenever it loaded, so videos added since then would be missed. It needs you to be signed in to YouTube in that browser; if not, the run fails with a clear message.
2. **Done step** (on by default since 1.6.0): each run also pushes Done videos to YouTube. The daily auto-sync is capped at **5 per run**; **Sync now** has no cap (since 1.6.1). Skip rules: already at 95%+ on YouTube, previously skipped as live/private/unavailable/age-restricted, or already tried 3 times from this browser without YouTube showing 95%+ (the app then shows *Couldn't mark on YouTube*). A mark is only counted once a later scrape confirms it; until then it is retried (up to 3 attempts). Turn off *Mark Done videos watched on YouTube* if you do not want the small muted windows. A saved 1.5.x `autoDoneEnabled` choice is kept. The Done step marks videos *watched*; it does **not** remove anything from Watch Later (that is not implemented).

Safety: failures never loop (after a failure the next try is at least 2 hours later, and after 3 failures in a row at least 20 hours later); one run at a time; nothing runs without the sync secret. An **incomplete** scrape (the server's `partial` flag) is not treated as the day's successful sync: it is retried on the 2 h backoff, and after 3 incomplete runs in a row it waits the full interval like any other stall.

The popup's **Automatic sync** block says, in this order:

1. When the next real sync is due — `Next sync due about 08:50 tomorrow (checked hourly)`, `Next sync due now — the hourly check runs it within the hour`, `Running now…`, or `Next sync: never` when auto-sync is off or no secret is saved — and, when it is not due, why: *the last full sync is still recent* (fresh), *waiting after the last attempt* (backoff), *a run is already in progress*, *auto-sync is off*, *no sync secret is saved*.
2. The last **full** sync and the last **attempt**: `Last full sync 6 h ago (08:50). Last run 6 h ago (ok): …`. `No full sync yet.` plus a `Last run … (failed)` line means it ran and failed; `Auto-sync has not run yet.` means it genuinely never started.
3. The last cheap hourly check and what it decided, when that check skipped: `Last check 12 min ago: skipped (the last full sync is still recent).`

Those skipped checks are kept in `chrome.storage.local` under `autoSync` as `lastCheckAt` and `lastSkipReason`. The sync secret is handled exactly as before and is never shown. New permission in 1.5.0: `alarms`.


### Update to 1.6.2 (Arc/Chrome on Mac)

1. Unzip `extension/watch-later-sync.zip` over the folder the extension is loaded from, then open `arc://extensions` (or `chrome://extensions`) and reload **Watch Later Sync** (same steps as below).
2. Confirm the extensions page shows version **1.6.2**. The first run clears the old `doneSynced` list, so videos that earlier "succeeded" but never stuck are retried.
3. Click **Sync now**: the Done step reports `attempted N (verifies on next sync)`. Click **Sync now** again: it reports `X confirmed watched on YouTube`. Videos still below 95% after 3 attempts show **Couldn't mark on YouTube** in the app.

### Update to 1.6.1 (Arc/Chrome on Mac)

1. Unzip `extension/watch-later-sync.zip` over the folder the extension is loaded from. On Vlad's Mac that is typically `~/Downloads/watch-later-sync-1.5.2` (the folder name is stale; prefer that same folder so the Library URL and sync secret stay saved).
2. Open `arc://extensions` (or `chrome://extensions`). Same folder: click reload on **Watch Later Sync**. New folder: remove the old one, **Load unpacked** the new folder, then re-enter the Library URL and the sync secret.
3. Confirm the extensions page shows version **1.6.1**. Click **Sync now**: the scrape result appears first, then a "Marking N watched…" line for every pending Done video (no 5-video cap on a manual run). The daily auto-sync still marks at most 5 per run.

### Update to 1.6.0 (Arc/Chrome on Mac)

1. Unzip `extension/watch-later-sync.zip` over the folder the extension is loaded from (typically `~/Extensions/watch-later-sync`). Prefer the same folder so the Library URL and sync secret stay saved.
2. Open `arc://extensions` (or `chrome://extensions`). Same folder: click reload on **Watch Later Sync**. New folder: remove the old one, **Load unpacked** the new folder, then re-enter the Library URL and the sync secret.
3. Confirm the extensions page shows version **1.6.0**. Open the popup: there is a single **Sync now** button, and the Automatic sync block has the daily toggle plus **Mark Done videos watched on YouTube** (on by default, or matching your previous "Also mark Done" choice). Click **Sync now**: the scrape result appears first, then a short "Marking N watched…" line if any Done videos are pending (at most 5). Nothing is merged to production until that is approved separately.

### Update to 1.5.3 (Arc/Chrome on Mac)

1. Unzip `extension/watch-later-sync.zip` over the folder the extension is loaded from (typically `~/Extensions/watch-later-sync`). Prefer the same folder so the Library URL and sync secret stay saved.
2. Open `arc://extensions` (or `chrome://extensions`). Same folder: click reload on **Watch Later Sync**. New folder: remove the old one, **Load unpacked** the new folder, then re-enter the Library URL and the sync secret.
3. Confirm the extensions page shows version **1.5.3**. Open the popup: the full width of the title, fields, and **Sync Watch Later** button should be visible, and the **Automatic sync** block should appear below the button without clipping. The popup and scrape/Done-step changes work with the current production library; sticky Done and treating a 709-of-724 exhausted scrape as complete need the matching site deploy (this PR) to be merged.

### Update to 1.5.2 (Arc/Chrome on Mac)

1. Unzip `extension/watch-later-sync.zip` over the folder the extension is loaded from, or into a new folder.
2. Open `arc://extensions` (or `chrome://extensions`). Same folder: click reload on **Watch Later Sync**. New folder: remove the old one, **Load unpacked** on the new folder, then re-enter the Library URL and the sync secret. A new folder is a new extension identity with empty storage — without the secret, Run now cannot upload and the popup now says so instead of leaving the previous line in place.
3. Confirm the extensions page shows version **1.5.2**. Open the popup and click **Run now**. Leave it open until the status line changes. A failure names the reason (no secret, 401/403, network, zero videos, tab timeout, or the run never starting). A success says how many videos were scraped.

### Update to 1.5.1 (Arc/Chrome on Mac)

1. Unzip `extension/watch-later-sync.zip` over the folder the extension is loaded from (or into a new folder).
2. Open `arc://extensions` (or `chrome://extensions`). If you used the same folder, click the reload icon on **Watch Later Sync**. If you used a new folder, remove the old one and **Load unpacked** the new folder, then re-enter the Library URL and sync secret — a folder change gives the extension a new identity and an empty storage, and without the secret the automatic sync cannot run.
3. Open the popup: you should see **Automatic sync** and version 1.5.1 on the extensions page, and a status block that starts with *Next sync…*. About a minute later the first catch-up run happens (the secret must already be set). Check the popup for the result, or press **Run now**.
4. Keep Arc signed in to YouTube. Nothing in the app or API needs to change.

## Marking Done videos watched on YouTube (v1.4.0, automatic since v1.6.0)

Videos you mark **Done** in the library can be marked watched on YouTube. Since 1.6.0 this is part of **Sync now** and the daily auto-sync, unless you turn off *Mark Done videos watched on YouTube*. Auto-sync is capped at 5 per run; since 1.6.1, **Sync now** has no cap. It skips videos already at 95%+ on YouTube, ones skipped before because they are live, private, unavailable or age-restricted, and ones that already used 3 attempts. Since 1.6.2 an attempt is only *verified* by the next Watch Later scrape: 95%+ there means confirmed, below 95% means it is retried, and after 3 attempts the video gets the **Couldn't mark on YouTube** badge in the app. Reset auto-Done videos (sticky Done whose YouTube bar dropped) are included again.

One video at a time, the extension opens `youtube.com/watch?v=ID` in a small, muted popup window (unfocused, top-left), waits for the player, opens it at `&t=` about 25 seconds before the pause point, plays it muted at 1x to about 96% of the duration (for videos under ~31 minutes: 96.5% but at least 5 s before the end), calls `video.pause()` before the end, waits 5 seconds so YouTube's own player saves progress, then closes the window. Reaching the end is treated as a failed attempt (`overshot`), because that can reset progress. Ads: it clicks Skip when offered and otherwise waits up to 45 seconds. Each video has a hard 150-second limit and is marked failed instead of hanging. The popup shows `Marking N on YouTube…` then `attempted N (verifies on next sync)`, and a **Cancel marking** link while it runs. You can close and reopen the popup; progress is kept.

Notes: Chrome does not load video in hidden background tabs, so a small real window is used. If your OS still hides it (for example it is fully covered), the extension brings it to the front once and retries. Please leave that window alone while it runs. Synced IDs are remembered in this browser's extension storage (not shared between Chrome profiles). It uses only the player's own seek and playback, with no YouTube internal API calls and no faked requests. No new permissions: it uses the existing `storage`, `tabs`, `scripting` and `youtube.com` host access. A hidden storage key `watchBase` (default `https://www.youtube.com/watch`) exists only so tests can point at a local page.

### Install / update (Mac, Chrome or Arc)

1. Unzip `extension/watch-later-sync.zip` (or `watch-later-sync-1.4.0.zip`) to a folder you keep, for example `~/Extensions/watch-later-sync`.
2. Open `chrome://extensions` (Arc: `arc://extensions`) and turn on **Developer mode**.
3. If 1.3.0 is installed unpacked from another folder, click **Remove** on it first (or point **Load unpacked** at the new folder; reloading the old folder after overwriting its files also works).
4. Click **Load unpacked** and pick the unzipped folder. The popup should show **Sync Done to YouTube** and `chrome://extensions` should list version 1.4.0. Your Library URL and sync secret are stored per install, so re-enter them if you removed the old copy.
5. First try with a couple of videos: mark 1–2 videos Done in the library, click **Sync Done to YouTube**, confirm, and watch the small window run. Then check YouTube history or the Watch Later progress bar (refresh the page), and run **Sync Watch Later** to see the library pick up the new progress.

## Verify a full scrape (v1.3.0)

1. `chrome://extensions` → reload the unpacked `extension/` folder, or unzip `extension/watch-later-sync.zip` and load that folder
2. Stay signed into YouTube, then click **Sync Watch Later** once on `https://www.youtube.com/playlist?list=WL`
3. The popup should show a scraped count near the header's video count, and the method used. Refresh the library. Expect `partial: false` on `/api/library` when the scrape reached about 98% of that count, no “Sync incomplete” banner, and **Saved** order matching Watch Later from top to bottom
