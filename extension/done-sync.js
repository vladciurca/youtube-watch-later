// Pure logic for "Sync Done to YouTube". No chrome.* or DOM access here so it
// can be unit-tested in Node and imported by the service worker and the popup.

// Same threshold as the app (api/_lib/threshold.mjs): 95% watched counts as Done.
export const DONE_THRESHOLD_PCT = 95;

/** Page-runner result statuses that mean "nothing to do for this video" (not a failure). */
export const SKIP_STATUSES = new Set([
  "live",
  "unavailable",
  "private",
  "age_restricted",
]);

export function isVideoId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{11}$/.test(id);
}

function isDonePct(pct) {
  return typeof pct === "number" && Number.isFinite(pct) && pct >= DONE_THRESHOLD_PCT;
}

/**
 * IDs whose last known library progress was Done (>= 95%) but a later YouTube
 * scrape came back below the threshold (for example an accidental reopen).
 */
export function regressedDoneIds(previousVideos, scrapedVideos) {
  const scrapedById = new Map();
  for (const video of Array.isArray(scrapedVideos) ? scrapedVideos : []) {
    if (video?.id) scrapedById.set(video.id, video);
  }
  const ids = [];
  const seen = new Set();
  for (const prev of Array.isArray(previousVideos) ? previousVideos : []) {
    if (!isVideoId(prev?.id) || seen.has(prev.id) || !isDonePct(prev.watchedPct)) continue;
    const scraped = scrapedById.get(prev.id);
    if (!scraped || isDonePct(scraped.watchedPct)) continue;
    seen.add(prev.id);
    ids.push(prev.id);
  }
  return ids;
}

/**
 * Merge a new regression list with the one stored in this browser: add new
 * regressions, and drop IDs whose latest scrape is once again >= 95%.
 */
export function mergeRegressedIds(previous, next, scrapedVideos) {
  const scrapedById = new Map();
  for (const video of Array.isArray(scrapedVideos) ? scrapedVideos : []) {
    if (video?.id) scrapedById.set(video.id, video);
  }
  const out = [];
  const seen = new Set();
  for (const id of [...(Array.isArray(previous) ? previous : []), ...(Array.isArray(next) ? next : [])]) {
    if (!isVideoId(id) || seen.has(id)) continue;
    const scraped = scrapedById.get(id);
    if (scraped && isDonePct(scraped.watchedPct)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

// ---- mark plan: play to ~96% and pause (keep identical to mark-watched.js)
export const MARK_TARGET_PCT = 0.968;
export const MARK_MIN_PCT = 0.96;
export const MARK_SHORT_PCT = 0.965;
export const MARK_END_GUARD_SEC = 75;
export const MARK_PLAY_SEC = 25;

/**
 * Where to start playing and where to pause so YouTube records ~96% watched.
 * Returns null when the duration is unusable (live, unknown).
 */
export function markPlan(durationSec) {
  const D = durationSec;
  if (typeof D !== "number" || !Number.isFinite(D) || D <= 0) return null;
  const long = Math.min(Math.floor(MARK_TARGET_PCT * D), Math.floor(D - MARK_END_GUARD_SEC));
  let pauseAt;
  let tier;
  if (long >= Math.ceil(MARK_MIN_PCT * D)) {
    pauseAt = long;
    tier = "long";
  } else {
    const tail = D >= 150 ? 5 : 1;
    pauseAt = Math.min(Math.ceil(MARK_SHORT_PCT * D), D - tail);
    tier = D >= 150 ? "medium" : "short";
  }
  return { startSec: Math.max(0, pauseAt - MARK_PLAY_SEC), pauseAtSec: pauseAt, tier };
}

/** Watch URL that starts playback shortly before the pause point. */
export function watchUrlFor(base, id, durationSec) {
  const url = `${base}?v=${encodeURIComponent(id)}`;
  const plan = markPlan(durationSec);
  return plan ? `${url}&t=${plan.startSec}s` : url;
}

// ---- per-video mark attempts (verified by the next Watch Later scrape)
export const MAX_MARK_ATTEMPTS = 3;
export const MARK_MIGRATION_VERSION = "1.6.2";

export function bumpMarkAttempt(attempts, id, now = Date.now()) {
  const prev = attempts && typeof attempts === "object" ? attempts : {};
  const count = Number(prev[id]?.attempts);
  return {
    ...prev,
    [id]: { attempts: (Number.isFinite(count) ? count : 0) + 1, lastAttemptAt: now },
  };
}

/**
 * Compare attempts with the raw scraped progress (not the library's sticky
 * value). >= 95 confirms; < 95 with attempts exhausted is a failure.
 */
export function reconcileMarkAttempts(attempts, scrapedVideos) {
  const prev = attempts && typeof attempts === "object" ? attempts : {};
  const scrapedById = new Map();
  for (const video of Array.isArray(scrapedVideos) ? scrapedVideos : []) {
    if (video?.id) scrapedById.set(video.id, video);
  }
  const next = {};
  const confirmed = [];
  const failedIds = [];
  for (const [id, entry] of Object.entries(prev)) {
    const scraped = scrapedById.get(id);
    if (scraped && isDonePct(scraped.watchedPct)) {
      confirmed.push(id);
      continue;
    }
    next[id] = entry;
    if (scraped && Number(entry?.attempts) >= MAX_MARK_ATTEMPTS) failedIds.push(id);
  }
  return { attempts: next, confirmed, failedIds };
}

/** Drop attempts for videos that are no longer wanted (un-Done, then re-Done restarts at 0). */
export function pruneMarkAttempts(attempts, keepIds) {
  const keep = new Set(keepIds || []);
  const next = {};
  for (const [id, entry] of Object.entries(attempts && typeof attempts === "object" ? attempts : {})) {
    if (keep.has(id)) next[id] = entry;
  }
  return next;
}

/** One-time storage migration: legacy doneSynced hid videos that never stuck. */
export function migrateMarkStorage(stored = {}) {
  if (stored?.markWatchedMigratedTo === MARK_MIGRATION_VERSION) return null;
  return { remove: ["doneSynced"], set: { markWatchedMigratedTo: MARK_MIGRATION_VERSION } };
}

/**
 * Which of the app's Done videos should be pushed to YouTube.
 *
 * doneItems    : /api/done items [{ id, doneAt }]
 * videos       : /api/library videos
 * attempts     : { [id]: { attempts, lastAttemptAt } } marks tried from this browser
 * skipped      : { [id]: reason } previously found unsyncable (live, private, ...)
 * regressedIds : auto-Done IDs whose YouTube bar reset
 *
 * Order follows the Done list (oldest mark first), then flagged regressions
 * that are not already in that list. Videos YouTube already shows as watched
 * (>= 95%, and not flagged as reset) are skipped, as are ones that used up
 * their attempts, previously skipped ones, and ones no longer in the library.
 */
export function selectDoneToSync({
  doneItems,
  videos,
  attempts = {},
  skipped = {},
  regressedIds = [],
} = {}) {
  const byId = new Map();
  for (const video of Array.isArray(videos) ? videos : []) {
    if (video?.id) byId.set(video.id, video);
  }
  const regressed = new Set(
    (Array.isArray(regressedIds) ? regressedIds : []).filter((id) => isVideoId(id)),
  );
  const needsMark = (video) =>
    !!video && (video.needsYouTubeMarkWatched === true || regressed.has(video.id));
  const toSync = [];
  const counts = {
    alreadyWatched: 0,
    exhausted: 0,
    previouslySkipped: 0,
    notInLibrary: 0,
    invalid: 0,
  };
  const seen = new Set();

  const consider = (id) => {
    if (!isVideoId(id)) {
      counts.invalid += 1;
      return;
    }
    if (seen.has(id)) return;
    seen.add(id);
    const video = byId.get(id);
    if (!video) {
      counts.notInLibrary += 1;
      return;
    }
    const flagged = needsMark(video);
    // YouTube already shows this as watched, and it has not been flagged as
    // a reset. Nothing to push.
    if (isDonePct(video.watchedPct) && !flagged) {
      counts.alreadyWatched += 1;
      return;
    }
    if (Number(attempts?.[id]?.attempts) >= MAX_MARK_ATTEMPTS) {
      counts.exhausted += 1;
      return;
    }
    if (skipped[id]) {
      counts.previouslySkipped += 1;
      return;
    }
    toSync.push({
      id,
      title: video.title || id,
      durationSec: Number.isFinite(video.durationSec) ? video.durationSec : 0,
    });
  };

  for (const item of Array.isArray(doneItems) ? doneItems : []) {
    consider(typeof item === "string" ? item : item?.id);
  }
  for (const video of Array.isArray(videos) ? videos : []) {
    if (needsMark(video) && !seen.has(video.id)) consider(video.id);
  }
  for (const id of regressed) {
    if (!seen.has(id)) consider(id);
  }
  return { toSync, counts };
}

export function initialJob(toSync, now = Date.now()) {
  return {
    state: "running",
    total: toSync.length,
    index: 0,
    current: null,
    ok: [],
    failed: [],
    skipped: [],
    cancelRequested: false,
    startedAt: now,
    finishedAt: null,
  };
}

/** Fold one page-runner result into the job. Pure; returns a new job. */
export function recordResult(job, video, result) {
  const status = result?.status || "error";
  const next = { ...job, ok: [...job.ok], failed: [...job.failed], skipped: [...job.skipped] };
  if (status === "ok") next.ok.push(video.id);
  else if (SKIP_STATUSES.has(status)) next.skipped.push({ id: video.id, reason: status });
  else next.failed.push({ id: video.id, reason: status, detail: result?.detail || "" });
  next.index = job.index + 1;
  return next;
}

export function finishJob(job, now = Date.now()) {
  const cancelled = job.cancelRequested === true && job.index < job.total;
  return { ...job, state: cancelled ? "cancelled" : "finished", current: null, finishedAt: now };
}

const REASON_LABELS = {
  live: "live stream",
  unavailable: "unavailable",
  private: "private",
  age_restricted: "age-restricted",
  timeout: "timed out",
  ad_timeout: "ad did not finish",
  stalled: "playback did not start",
  overshot: "played to the end (YouTube may reset progress)",
  hidden: "window stayed hidden (Chrome does not load video in hidden windows)",
  navigated: "YouTube moved to another video",
  error: "error",
};

export function reasonLabel(reason) {
  return REASON_LABELS[reason] || reason || "error";
}

export function summarizeJob(job) {
  if (!job || job.state === "idle") return "";
  const parts = [`${job.ok.length} attempted`];
  if (job.skipped.length) parts.push(`${job.skipped.length} skipped`);
  if (job.failed.length) parts.push(`${job.failed.length} failed`);
  if (job.state === "running") {
    const n = Math.min(job.total, job.index + 1);
    return `Video ${n} of ${job.total} · ${parts.join(", ")}`;
  }
  const head =
    job.state === "cancelled"
      ? `Cancelled after ${job.index} of ${job.total}`
      : job.state === "interrupted"
        ? `Interrupted after ${job.index} of ${job.total}`
        : `Done: ${job.total} checked`;
  return `${head} · ${parts.join(", ")}`;
}
