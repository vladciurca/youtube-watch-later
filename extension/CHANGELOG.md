# Changelog

## 1.6.2

- New way to mark a video watched: open it at about 96% (`&t=`), play it muted for ~25 seconds to the pause point, then **pause before the end** and wait ~5 seconds. The old "jump to 4 s before the end and play out" method left YouTube at about 10% on long videos. A video that reaches the end is reported as "played to the end (YouTube may reset progress)".
- A mark is no longer counted as done when the attempt runs. The next Watch Later scrape has to show 95%+; the popup says `attempted N (verifies on next sync)` and later `X confirmed watched on YouTube`.
- Up to 3 attempts per video. A video still below 95% after 3 tries is flagged **Couldn't mark on YouTube** in the app (until you un-Done it or YouTube shows it as watched).
- The old `doneSynced` list is cleared once (`markWatchedMigratedTo: "1.6.2"`), so videos that were wrongly treated as done on YouTube are retried automatically. New storage key: `doneMarkAttempts`.
- Risk: below about 31 minutes, 96% falls in the last 60-75 seconds; shorter videos may still fail and will show the flag after 3 tries.

## 1.6.1

- Retry manual **Marked done** videos whose latest YouTube scrape is still below 95%. A previous successful mark in this browser (`doneSynced`) no longer blocks them forever; that skip is only for videos the library already shows as Done (or sticky auto-Done waiting for the next scrape).
- **Sync now** is no longer capped at 5 videos, so a backlog can be cleared in one click. The daily auto-sync stays at 5 per run.

## 1.6.0

- One primary **Sync now** button: it refreshes the Watch Later list first and shows that result immediately, then marks Done videos watched on YouTube in the background (same cap of 5, with a short "Marking 3 watched…" status). The separate **Run now** and **Sync Done to YouTube** buttons are gone.
- Automatic daily sync always does both steps, unless the **Mark Done videos watched on YouTube** toggle is off. That toggle defaults on. A saved `autoDoneEnabled` value from 1.5.x is migrated as-is (on stays on, off stays off).
- Sticky Done, scrape completeness, the 80% guard, and the popup-fit zoom are unchanged.


## 1.5.3

- Fix the popup clipping down the middle in Arc on macOS. Arc opens the popup as a native window, and a Retina / custom-scaling / browser-zoom mismatch was painting the 320px layout at 2x inside a 1x-sized window, so labels, fields, and the Sync button were cut in half and the Automatic sync block sat in the empty lower half. The popup now sizes to the real viewport (and can scroll if it is still short).
- Sticky Done: once a video reaches 95% watched, a later scrape that shows a lower bar (for example an accidental reopen on the web that resets it to 0%) no longer un-Dones it in the library. Those reset videos, and manual Done marks whose YouTube bar also dropped, can be re-pushed by **Sync Done to YouTube** even if this browser had already synced them once.
- An Innertube scrape that ran to the end of the continuation token, or that is short of YouTube's header total only by private/deleted placeholder rows, is treated as complete. The 80% previous-library guard is unchanged, so a genuinely short scrape still cannot mass-drop the list. Incomplete-sync messages now say `709 of 724 stated` when the header count is known.

## 1.5.2

- Run now records a specific result for every way it can finish without the library accepting the upload, and the popup shows that sentence (including in the status line under the buttons). Covered: no sync secret, a 401 or 403 from the server, a network error, a scrape that returned zero videos, an incomplete scrape, the Watch Later tab timing out, the background not answering ("Run never started"), and a run the browser killed before it finished ("Run never finished"). A whitespace-only secret is treated as missing. The background stays awake until that result is written, so closing the popup no longer drops the run on the floor and leaves yesterday's line in place.
- The scraper reads the red progress bar from `startPercent` (bottom overlay) and `percentWatched`, not only `percentDurationWatched`. When a row's length is only in an accessibility label ("1 hour, 34 minutes, 39 seconds" or "12:05"), that label is used instead of storing 0:00.

## 1.5.1

- A reused Watch Later tab is now reloaded before it is scraped. A tab left open (or put to sleep by Arc) still held the page data from whenever it loaded, so videos added to Watch Later since then were invisible to both the automatic and the manual sync.
- Waiting for the playlist to load no longer misses a load that finished first, and no longer waits 45 s on a sleeping tab: the tab's current state is checked as well as the load event. This could fail every unattended run with "Timed out waiting for Watch Later to load".
- An incomplete scrape no longer counts as a completed daily sync, so the next run is 2 h away instead of 20 h (capped: after 3 incomplete runs in a row it waits the full interval again).
- The popup now says when the next sync is due and why the last check did not run one (fresh, backoff, disabled, no secret, already running), plus the time of the last full sync and the last attempt. Skipped hourly checks are recorded (`lastCheckAt`, `lastSkipReason`) so a quiet extension can be diagnosed.

## 1.5.0

- Automatic daily sync while the browser is open: hourly alarm plus a startup catch-up when the last successful run is more than ~20 h old. Runs the normal scrape + upload in an inactive tab.
- Optional (off by default) unattended Done step, capped at 5 videos per run. Never removes anything from Watch Later.
- Popup: **Auto-sync daily** toggle (default on), **Run now**, last run time and result.
- Failures back off (2 h, then 20 h after 3 in a row) and never loop. New permission: `alarms`. New file: `auto-sync.js`.

## 1.4.0

- New manual **Sync Done to YouTube** button in the popup. Shows the count, asks for confirmation, then marks Done videos as watched one at a time by seeking the player near the end in a small muted window. Progress, Cancel, per-video timeout, ad skipping, and skip/fail reporting for live, private, unavailable and age-restricted videos.
- Synced and skipped IDs are remembered in `chrome.storage.local`. No new permissions.
- New files: `done-sync.js` (pure selection/job logic), `mark-watched.js` (in-page player runner).

## 1.3.0

- Watch Later scrape follows the current Innertube `lockupViewModel` shape, pagination token, and DOM fallback.
