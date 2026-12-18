import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  DONE_THRESHOLD_PCT,
  finishJob,
  initialJob,
  mergeRegressedIds,
  reasonLabel,
  recordResult,
  regressedDoneIds,
  selectDoneToSync,
  summarizeJob,
  MAX_MARK_ATTEMPTS,
  bumpMarkAttempt,
  markPlan,
  migrateMarkStorage,
  pruneMarkAttempts,
  reconcileMarkAttempts,
  watchUrlFor,
} from "../extension/done-sync.js";
import { DONE_THRESHOLD_PCT as APP_THRESHOLD } from "../api/_lib/threshold.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const ext = (name) => readFileSync(join(root, "../extension", name), "utf8");
const A = "aaaaaaaaaaa";
const B = "bbbbbbbbbbb";
const C = "ccccccccccc";
const D = "ddddddddddd";
const E = "eeeeeeeeeee";
const F = "fffffffffff";

// ---- same threshold as the app
assert.equal(DONE_THRESHOLD_PCT, APP_THRESHOLD);

// ---- selection rules
const videos = [
  { id: A, title: "A", watchedPct: 10 },
  { id: B, title: "B", watchedPct: 94 },
  { id: C, title: "C", watchedPct: 95 }, // already watched on YouTube
  { id: D, title: "D", watchedPct: 100 }, // already watched on YouTube
  { id: E, title: "E", watchedPct: 20, droppedAt: "2026-10-01T00:00:00.000Z" }, // dropped still syncs
  { id: F, title: "F", watchedPct: null }, // unknown progress still syncs
];
const sel = selectDoneToSync({
  doneItems: [
    { id: A }, { id: B }, { id: C }, { id: D }, { id: E }, { id: F },
    { id: "zzzzzzzzzzz" }, // not in library
    { id: "bad" }, // invalid
    { id: A }, // duplicate
  ],
  videos,
});
assert.deepEqual(sel.toSync.map((v) => v.id), [A, B, E, F], "order follows the Done list");
assert.deepEqual(sel.counts, {
  alreadyWatched: 2,
  exhausted: 0,
  previouslySkipped: 0,
  notInLibrary: 1,
  invalid: 1,
});
const sel2 = selectDoneToSync({
  doneItems: [{ id: A }, { id: B }, { id: E }],
  videos,
  attempts: { [A]: { attempts: 2, lastAttemptAt: 1 } },
  skipped: { [E]: "live" },
});
assert.deepEqual(sel2.toSync.map((v) => v.id), [A, B], "below 95% with 2 attempts is retried");
assert.equal(sel2.counts.exhausted, 0);
assert.equal(sel2.counts.previouslySkipped, 1);
assert.deepEqual(selectDoneToSync({ doneItems: [], videos }).toSync, []);
assert.deepEqual(selectDoneToSync({ doneItems: null, videos: null }).toSync, []);

// Auto-Done video whose YouTube bar reset: sticky library stays >= 95, but it
// is still eligible to be marked watched again.
const G = "ggggggggggg";
const resetVideos = [
  ...videos,
  { id: G, title: "G", watchedPct: 96, needsYouTubeMarkWatched: true },
];
const resetSel = selectDoneToSync({
  doneItems: [],
  videos: resetVideos,
  attempts: { [G]: { attempts: 1, lastAttemptAt: 1 } },
  regressedIds: [G],
});
assert.deepEqual(resetSel.toSync.map((v) => v.id), [G], "regressed auto-Done is re-marked");

// Attempts used up: skipped as exhausted.
const exhaustedSel = selectDoneToSync({
  doneItems: [{ id: A }],
  videos: [{ id: A, title: "A", watchedPct: 10, durationSec: 3730 }],
  attempts: { [A]: { attempts: MAX_MARK_ATTEMPTS, lastAttemptAt: 1 } },
});
assert.deepEqual(exhaustedSel.toSync, []);
assert.equal(exhaustedSel.counts.exhausted, 1);
// Any attempts with library pct >= 95 and no flag: already watched.
const watchedAfter = selectDoneToSync({
  doneItems: [{ id: C }],
  videos,
  attempts: { [C]: { attempts: 3, lastAttemptAt: 1 } },
});
assert.equal(watchedAfter.counts.alreadyWatched, 1);
assert.equal(watchedAfter.counts.exhausted, 0);
// toSync items carry durationSec.
assert.equal(
  selectDoneToSync({ doneItems: [{ id: A }], videos: [{ id: A, title: "A", watchedPct: 10, durationSec: 3730 }] }).toSync[0].durationSec,
  3730,
);
// The 17 false-ok scenario: no attempts after migration, pct < 95, legacy synced ignored.
const legacyIds = Array.from({ length: 17 }, (_, i) => `legacy${String(i).padStart(5, "0")}`);
const legacySel = selectDoneToSync({
  doneItems: legacyIds.map((id) => ({ id })),
  videos: legacyIds.map((id) => ({ id, title: id, watchedPct: 10, durationSec: 600 })),
  synced: Object.fromEntries(legacyIds.map((id) => [id, 1])),
});
assert.equal(legacySel.toSync.length, 17, "legacy doneSynced no longer blocks anything");

assert.deepEqual(
  regressedDoneIds(
    [{ id: G, watchedPct: 96 }, { id: A, watchedPct: 10 }],
    [{ id: G, watchedPct: 0 }, { id: A, watchedPct: 10 }],
  ),
  [G],
);
assert.deepEqual(
  mergeRegressedIds([G, A], [G], [{ id: G, watchedPct: 100 }, { id: A, watchedPct: 0 }]),
  [A],
  "clears IDs whose scrape is once again Done",
);

// ---- mark plan
const planCases = [
  [3730, 3585, 3610, "long"],
  [2000, 1900, 1925, "long"],
  [1875, 1775, 1800, "long"],
  [1200, 1133, 1158, "medium"],
  [600, 554, 579, "medium"],
  [120, 91, 116, "short"],
  [20, 0, 19, "short"],
];
for (const [d, start, pause, tier] of planCases) {
  assert.deepEqual(markPlan(d), { startSec: start, pauseAtSec: pause, tier }, `markPlan(${d})`);
}
for (const bad of [0, NaN, Infinity, -5, null, undefined, "600"]) assert.equal(markPlan(bad), null);
for (let d = 150; d <= 20000; d += 7) {
  const plan = markPlan(d);
  assert.ok(plan.pauseAtSec / d >= 0.96, `pause >= 96% for ${d}`);
  assert.ok(plan.pauseAtSec <= d - 5, `pause <= D-5 for ${d}`);
  if (d >= 1875) assert.ok(d - plan.pauseAtSec >= 75, `75s guard for ${d}`);
}
assert.equal(watchUrlFor("https://www.youtube.com/watch", A, 3730), `https://www.youtube.com/watch?v=${A}&t=3585s`);
assert.equal(watchUrlFor("https://www.youtube.com/watch", A, 0), `https://www.youtube.com/watch?v=${A}`);
assert.equal(watchUrlFor("https://www.youtube.com/watch", A), `https://www.youtube.com/watch?v=${A}`);

// ---- attempts bookkeeping
const bumped = bumpMarkAttempt({ [A]: { attempts: 1, lastAttemptAt: 5 } }, A, 9);
assert.deepEqual(bumped, { [A]: { attempts: 2, lastAttemptAt: 9 } });
assert.deepEqual(bumpMarkAttempt(undefined, B, 3), { [B]: { attempts: 1, lastAttemptAt: 3 } });
const rec = reconcileMarkAttempts(
  {
    [A]: { attempts: 1, lastAttemptAt: 1 }, // scraped 96 -> confirmed
    [B]: { attempts: 2, lastAttemptAt: 1 }, // scraped 10, below max -> kept
    [C]: { attempts: 3, lastAttemptAt: 1 }, // scraped 10, at max -> failed
    [D]: { attempts: 3, lastAttemptAt: 1 }, // not in scrape -> kept, not flagged
    [E]: { attempts: 1, lastAttemptAt: 1 }, // sticky: raw scraped 10 even if library says 97
  },
  [
    { id: A, watchedPct: 96 },
    { id: B, watchedPct: 10 },
    { id: C, watchedPct: 10 },
    { id: E, watchedPct: 10 },
  ],
);
assert.deepEqual(rec.confirmed, [A]);
assert.deepEqual(rec.failedIds, [C]);
assert.deepEqual(Object.keys(rec.attempts).sort(), [B, C, D, E].sort());
assert.equal(rec.attempts[E].attempts, 1);
assert.deepEqual(pruneMarkAttempts({ [A]: { attempts: 1 }, [B]: { attempts: 2 } }, [B]), { [B]: { attempts: 2 } });
assert.deepEqual(migrateMarkStorage({}), { remove: ["doneSynced"], set: { markWatchedMigratedTo: "1.6.2" } });
assert.equal(migrateMarkStorage({ markWatchedMigratedTo: "1.6.2" }), null);

// ---- job bookkeeping
let job = initialJob([{ id: A }, { id: B }, { id: C }, { id: D }], 1000);
assert.equal(job.state, "running");
job = recordResult(job, { id: A }, { status: "ok" });
job = recordResult(job, { id: B }, { status: "live" });
job = recordResult(job, { id: C }, { status: "timeout", detail: "x" });
assert.deepEqual(job.ok, [A]);
assert.deepEqual(job.skipped, [{ id: B, reason: "live" }]);
assert.equal(job.failed[0].reason, "timeout");
assert.equal(job.index, 3);
assert.match(summarizeJob(job), /Video 4 of 4 · 1 attempted, 1 skipped, 1 failed/);
const cancelled = finishJob({ ...job, cancelRequested: true }, 2000);
assert.equal(cancelled.state, "cancelled");
assert.match(summarizeJob(cancelled), /Cancelled after 3 of 4/);
job = recordResult(job, { id: D }, { status: "ok" });
assert.equal(finishJob(job).state, "finished");
assert.equal(finishJob({ ...job, cancelRequested: true }).state, "finished", "cancel after the last video = finished");
assert.equal(reasonLabel("age_restricted"), "age-restricted");
assert.match(reasonLabel("overshot"), /played to the end/);
assert.ok(!/synced|marked watched/.test(summarizeJob(job)), "job text says attempted");

// ---- manifest + safety wiring
const manifest = JSON.parse(ext("manifest.json"));
assert.equal(manifest.version, "1.6.2");
assert.deepEqual(manifest.permissions, ["storage", "tabs", "scripting", "alarms"], "only alarms is new");
assert.ok(manifest.host_permissions.includes("https://www.youtube.com/*"));
const bg = ext("background.js");
assert.match(bg, /unavailableCount/);
assert.match(bg, /paginationExhausted/);
assert.match(bg, /doneNeedsYouTubeMark/);
assert.match(bg, /regressedIds/);
assert.equal(/message\.confirmed !== true/.test(bg), false, "no confirmation gate; Sync now and auto-sync share the capped Done step");
assert.match(bg, /resolveMarkDoneSetting\(stored\)/, "Done step follows the migrated Mark Done setting");
assert.match(bg, /trigger === "manual" \? Infinity : AUTO_DONE_CAP/, "Sync now is uncapped; auto-sync stays capped");
assert.match(bg, /runDoneSync\(\{ maxVideos: doneCap \}\)/, "the Done step uses the per-trigger cap");
assert.equal(/runDoneSync\(\s*\)/.test(bg), false, "no bare uncapped Done run");
assert.match(bg, /focused: false/, "videos open in an unfocused popup window");
assert.match(bg, /muted: true/);
assert.equal(/DONE_SYNC_PREVIEW/.test(ext("popup.js")), false, "the manual Done preview is gone");
assert.equal(/Sync Done to YouTube/.test(ext("popup.html")), false, "the separate Sync Done button is gone");
assert.match(ext("popup.html"), />Sync now</);
assert.match(ext("popup.js"), /DONE_SYNC_CANCEL/, "the popup can still cancel a marking run");
const runner = ext("mark-watched.js");
assert.ok(!/fetch\(|XMLHttpRequest|sendBeacon|youtubei/.test(runner), "no network calls or YouTube internals in the page runner");
assert.match(runner, /video\.pause\(\)/);
assert.ok(!/beforeEndSec|seekTarget/.test(runner), "old end-seek method is gone");
assert.ok(!/\[SYNCED_KEY\]:|doneSynced/.test(bg.replace(/remove\(migration/, "")), "background never writes doneSynced");
assert.match(bg, /migrateMarkStorage/);
assert.match(bg, /youtubeMarkFailedIds/);

// ---- page runner against a fake player
function makePage({ url, duration = 30, errorText = "", ad = 0, stall = false, navigateAfter = null, live = false, initialTime = 0, stepSec = 1 }) {
  const log = { currentTimeSets: [], muted: false, pauseCalls: 0 };
  let t = initialTime;
  let playing = false;
  let ended = false;
  const video = {
    readyState: 4,
    duration: live ? Infinity : duration,
    get currentTime() { return t; },
    set currentTime(v) { log.currentTimeSets.push(v); t = v; },
    set muted(v) { log.muted = v; },
    get muted() { return log.muted; },
    volume: 1,
    get paused() { return !playing; },
    get ended() { return ended; },
    playbackRate: 2,
    pause() { log.pauseCalls += 1; playing = false; },
    async play() { playing = true; },
  };
  log.video = video;
  const state = { url, adLeft: ad, skipClicks: 0 };
  setInterval(() => {
    if (playing && !stall && !ended) {
      t += stepSec; // fast-forward fake time: stepSec of media per 20ms
      if (t >= video.duration) { t = video.duration; ended = true; playing = false; }
    }
    if (navigateAfter && t >= navigateAfter) state.url = "https://www.youtube.com/watch?v=zzzzzzzzzzz";
  }, 20).unref();
  const skipButton = { offsetParent: {}, click() { state.skipClicks += 1; state.adLeft = 0; } };
  const document = {
    querySelector(sel) {
      if (/ytd-player-error|#error-screen|\.ytp-error/.test(sel)) {
        return errorText ? { textContent: errorText } : null;
      }
      if (sel.includes("video") && !sel.includes("ad-showing") && !sel.includes("ytp-live")) return video;
      if (sel.includes("ad-showing")) return state.adLeft > 0 ? {} : null;
      if (sel.includes("ytp-skip-ad")) return state.adLeft > 0 ? skipButton : null;
      if (sel.includes("ytp-live")) return null;
      return null;
    },
    querySelectorAll(sel) {
      const node = document.querySelector(sel);
      return node ? [node] : [];
    },
  };
  const ctx = vm.createContext({
    window: {},
    document,
    HTMLElement: Object,
    URL,
    setTimeout,
    Date,
    Number,
    Promise,
    location: { get href() { return state.url; } },
  });
  ctx.window = ctx;
  vm.runInContext(runner, ctx);
  return { ctx, log, state, getTime: () => t, isEnded: () => ended, isPaused: () => !playing };
}

const fast = { playTimeoutMs: 4000, settleMs: 100, metaTimeoutMs: 600, adTimeoutMs: 300 };
const watchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;

{
  const page = makePage({ url: watchUrl(A), duration: 3730 });
  const result = await page.ctx.__wlMarkWatched({ ...fast, videoId: A });
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.deepEqual(page.log.currentTimeSets, [3585], "seeks to the plan start with video.currentTime");
  assert.ok(result.pausedAt >= 3610 && result.pausedAt <= 3625, `pausedAt ${result.pausedAt}`);
  assert.equal(page.isEnded(), false);
  assert.equal(page.isPaused(), true, "left paused");
  assert.equal(page.log.muted, true, "player is muted");
  assert.equal(page.log.video.playbackRate, 1);
  assert.equal(result.tier, "long");
}
{
  const page = makePage({ url: watchUrl(A), duration: 600 });
  const result = await page.ctx.__wlMarkWatched({ ...fast, videoId: A });
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.ok(result.pausedAt >= 579 && result.pausedAt <= 595, `pausedAt ${result.pausedAt}`);
  assert.equal(result.tier, "medium");
}
{
  const page = makePage({ url: watchUrl(A), duration: 3730, initialTime: 3585 });
  const result = await page.ctx.__wlMarkWatched({ ...fast, videoId: A });
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.deepEqual(page.log.currentTimeSets, [], "no seek when &t= already landed");
}
{
  const page = makePage({ url: watchUrl(A), duration: 3730, initialTime: 3585, stepSec: 400 });
  const result = await page.ctx.__wlMarkWatched({ ...fast, videoId: A });
  assert.equal(result.status, "overshot", "jumping past the end is reported");
}
{
  const page = makePage({ url: watchUrl(A), duration: 600, initialTime: 554 });
  setTimeout(() => { page.state.url = "https://www.youtube.com/watch?v=zzzzzzzzzzz"; }, 250);
  const result = await page.ctx.__wlMarkWatched({ ...fast, settleMs: 1500, videoId: A });
  assert.equal(result.status, "navigated", "navigating away during settle is reported");
}
{
  const page = makePage({ url: watchUrl(A), live: true });
  assert.equal((await page.ctx.__wlMarkWatched({ ...fast, videoId: A })).status, "live");
  assert.deepEqual(page.log.currentTimeSets, [], "never seeks a live stream");
}
{
  const page = makePage({ url: watchUrl(A), errorText: "Video unavailable. This video has been removed by the uploader" });
  assert.equal((await page.ctx.__wlMarkWatched({ ...fast, videoId: A })).status, "unavailable");
}
{
  const page = makePage({ url: watchUrl(A), errorText: "Sign in to confirm your age. This video may be inappropriate for some users." });
  assert.equal((await page.ctx.__wlMarkWatched({ ...fast, videoId: A })).status, "age_restricted");
}
{
  const page = makePage({ url: watchUrl(A), errorText: "This video is private" });
  assert.equal((await page.ctx.__wlMarkWatched({ ...fast, videoId: A })).status, "private");
}
{
  const page = makePage({ url: watchUrl(A), ad: 1 });
  const result = await page.ctx.__wlMarkWatched({ ...fast, adTimeoutMs: 2000, videoId: A });
  assert.equal(result.status, "ok", "ad skipped, then plays");
  assert.equal(page.state.skipClicks >= 1, true);
}
{
  const page = makePage({ url: watchUrl(A), ad: 1 });
  page.ctx.document.querySelector = ((orig) => (sel) => (sel.includes("ytp-skip-ad") ? null : orig(sel)))(page.ctx.document.querySelector);
  const result = await page.ctx.__wlMarkWatched({ ...fast, adTimeoutMs: 400, videoId: A });
  assert.equal(result.status, "ad_timeout", "unskippable ad times out instead of hanging");
}
{
  const page = makePage({ url: watchUrl(A), stall: true });
  const result = await page.ctx.__wlMarkWatched({ ...fast, playTimeoutMs: 500, videoId: A });
  assert.ok(["timeout", "stalled"].includes(result.status), result.status);
}
{
  const page = makePage({ url: watchUrl(A), duration: 30, navigateAfter: 20 });
  const result = await page.ctx.__wlMarkWatched({ ...fast, videoId: A });
  assert.equal(result.status, "navigated", "autoplay-next away from the video is reported, not synced");
}
{
  const { ctx } = makePage({ url: watchUrl(A) });
  const h = ctx.__wlMarkWatchedHelpers;
  for (const [d] of planCases) assert.deepEqual(JSON.parse(JSON.stringify(h.markPlan(d))), markPlan(d), `runner markPlan(${d}) matches`);
  for (let d = 1; d <= 9000; d += 13) assert.deepEqual(JSON.parse(JSON.stringify(h.markPlan(d))), markPlan(d));
  assert.equal(h.markPlan(0), null);
  assert.equal(h.classifyErrorText(""), null);
  assert.equal(h.classifyErrorText("Playback on other websites has been disabled"), null);
}

console.log("done-sync tests: selection (94/95/100, dropped, attempts, skipped), mark plan, attempt reconcile/migration, job bookkeeping, no new permissions, capped shared Done step, page runner (ok/live/unavailable/age/private/ad/stall/navigated) ok");
