import {
  majorityChannelsByCategory,
  resolveCategory,
} from "./categorize.mjs";
import {
  formatDuration,
  isVideoId,
  normalizeScrapedVideo,
  remainingSecFrom,
  resumeTimeFrom,
  statusFromWatchedPct,
} from "./progress.mjs";
import { isDonePct } from "./threshold.mjs";

const MAX_MARK_FAILED_IDS = 5000;

// The extension sends the ids it gave up on. Untrusted: keep valid, unique ids.
export function normalizeMarkFailedIds(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const id of value) {
    if (!isVideoId(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_MARK_FAILED_IDS) break;
  }
  return out;
}

const PARTIAL_SYNC_MIN_PREVIOUS = 50;
const PARTIAL_SYNC_RATIO = 0.8;
const STATED_COMPLETE_RATIO = 0.98;
const STATED_SANITY_RATIO = 0.5;

// statedCount is untrusted input: the extension reads it off the page and the
// sync endpoint takes it from the request body. Accept only a finite
// non-negative integer, otherwise there is no stated count.
export function normalizeStatedCount(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const stated = Number(value);
  return Number.isInteger(stated) && stated >= 0 ? stated : null;
}

export function isPartialWatchLaterScrape(
  existingVideos,
  scrapedCount,
  statedCount,
  options = {},
) {
  const previousOnList = existingVideos.filter(
    (video) => video?.id && video.droppedAt == null,
  ).length;
  // Safety net: a scrape far smaller than the last library never counts as complete,
  // even if YouTube's header or pagination flags look finished.
  const previousGuard =
    previousOnList >= PARTIAL_SYNC_MIN_PREVIOUS &&
    scrapedCount < PARTIAL_SYNC_RATIO * previousOnList;
  if (previousGuard) return true;

  const stated = normalizeStatedCount(statedCount);
  if (stated == null) return false;

  // A stated count far below the previous on-list size is not YouTube's real
  // playlist total (a shelf label, a misparsed header). Such a count must never
  // be able to certify a scrape as complete.
  const statedUntrustworthy =
    previousOnList >= PARTIAL_SYNC_MIN_PREVIOUS &&
    stated < STATED_SANITY_RATIO * previousOnList;
  if (statedUntrustworthy) return true;

  // Unavailable / private / deleted placeholder rows are in YouTube's header
  // total but have no playable id, so they never appear in scrapedCount.
  const unavailable = normalizeStatedCount(options.unavailableCount) ?? 0;
  const comparableStated = Math.max(0, stated - unavailable);

  // If Innertube followed every continuation token to the end, a header total
  // a few percent above the playable row count is not a truncated scrape.
  if (options.paginationExhausted === true) return false;

  return scrapedCount < STATED_COMPLETE_RATIO * comparableStated;
}

export function clearDroppedStamps(videos) {
  let cleared = 0;
  const next = videos.map((video) => {
    if (!video || video.droppedAt == null) return video;
    cleared += 1;
    return { ...video, droppedAt: null };
  });
  return { videos: next, cleared };
}

export function mergeWatchLaterLibrary(
  existingVideos,
  scrapedVideos,
  syncedAt,
  options = {},
) {
  const resetDropped = options.resetDropped === true;
  const doneIds = options.doneIds instanceof Set ? options.doneIds : undefined;
  const failedSet = Array.isArray(options.youtubeMarkFailedIds)
    ? new Set(options.youtubeMarkFailedIds)
    : null;
  const prepared = resetDropped
    ? clearDroppedStamps(existingVideos).videos
    : existingVideos;
  const clearedDropped = resetDropped
    ? existingVideos.filter((video) => video?.droppedAt != null).length
    : 0;

  const previous = new Map();
  for (const video of prepared) {
    if (video?.id) previous.set(video.id, video);
  }

  const channelMaps = majorityChannelsByCategory(prepared);
  const seen = new Set();
  const videos = [];

  for (const raw of scrapedVideos) {
    const scraped = normalizeScrapedVideo(raw);
    if (!scraped || seen.has(scraped.id)) continue;
    seen.add(scraped.id);
    // Playlist order is the order the extension sent. A row index of 1 on a
    // later page must not become savedRank 0.
    const savedRank = seen.size - 1;

    const prev = previous.get(scraped.id);
    const durationSec = scraped.durationSec || prev?.durationSec || 0;
    // Once a video has reached the Done threshold, a later YouTube scrape
    // (for example an accidental reopen that resets the bar to 0%) must not
    // un-Done it in the library. Flag it so Sync Done to YouTube can push
    // the mark back to YouTube.
    const scrapedPct = scraped.watchedPct;
    const stickyDone = isDonePct(prev?.watchedPct) && !isDonePct(scrapedPct);
    const watchedPct = stickyDone ? Math.max(scrapedPct, prev.watchedPct) : scrapedPct;
    const needsYouTubeMarkWatched = stickyDone;
    const title = scraped.title || prev?.title || scraped.id;
    const author = scraped.author || prev?.author || "";
    const duration =
      (scraped.duration && durationSec > 0 ? scraped.duration : null) ||
      prev?.duration ||
      formatDuration(durationSec);
    // The extension re-parses "4 weeks ago" into a new ISO timestamp on every
    // scrape. The label is what the UI shows; keep the stored instant while
    // the label is unchanged so a no-progress sync is not a new library.
    const labelUnchanged =
      typeof prev?.publishedLabel === "string" &&
      prev.publishedLabel.length > 0 &&
      prev.publishedLabel === scraped.publishedLabel;
    const publishedAt = labelUnchanged
      ? prev.publishedAt || scraped.publishedAt || null
      : scraped.publishedAt || prev?.publishedAt || null;
    const publishedLabel = scraped.publishedLabel || prev?.publishedLabel || null;
    const category = resolveCategory(prev, { title, author }, channelMaps);
    const techBusiness = category === "tech";

    const row = {
      id: scraped.id,
      title,
      author,
      duration,
      durationSec,
      watchedPct,
      status: statusFromWatchedPct(watchedPct),
      techBusiness,
      category,
      t: resumeTimeFrom(durationSec, watchedPct, scraped.t),
      url: `https://www.youtube.com/watch?v=${scraped.id}`,
      remainingSec: remainingSecFrom(durationSec, watchedPct),
      droppedAt: null,
      savedRank,
      publishedAt,
      publishedLabel,
    };
    if (needsYouTubeMarkWatched) row.needsYouTubeMarkWatched = true;
    const isDoneNow = stickyDone || isDonePct(watchedPct) || doneIds?.has(scraped.id) === true;
    const markFailed =
      !isDonePct(scrapedPct) &&
      isDoneNow &&
      (failedSet ? failedSet.has(scraped.id) : prev?.youtubeMarkFailed === true) &&
      !(doneIds && !doneIds.has(scraped.id) && !stickyDone);
    if (markFailed) row.youtubeMarkFailed = true;
    videos.push(row);
  }

  const statedCount = normalizeStatedCount(options.statedCount);
  const unavailableCount = normalizeStatedCount(options.unavailableCount);
  const paginationExhausted = options.paginationExhausted === true;
  const partial = isPartialWatchLaterScrape(prepared, seen.size, statedCount, {
    ...(unavailableCount != null ? { unavailableCount } : {}),
    ...(paginationExhausted ? { paginationExhausted: true } : {}),
  });

  let dropped = 0;
  const missing = [];
  prepared.forEach((prev, originalIndex) => {
    if (!prev?.id || seen.has(prev.id)) return;
    if (partial && prev.droppedAt == null) {
      missing.push({ prev, originalIndex });
      return;
    }
    videos.push({
      ...prev,
      droppedAt: prev.droppedAt ?? syncedAt,
    });
    dropped += 1;
  });

  missing.sort((a, b) => {
    const aRanked = Number.isFinite(a.prev.savedRank);
    const bRanked = Number.isFinite(b.prev.savedRank);
    if (aRanked !== bRanked) return aRanked ? -1 : 1;
    if (aRanked && bRanked && a.prev.savedRank !== b.prev.savedRank) {
      return a.prev.savedRank - b.prev.savedRank;
    }
    return a.originalIndex - b.originalIndex;
  });
  let tailRank = seen.size;
  for (const { prev } of missing) {
    videos.push({ ...prev, savedRank: tailRank });
    tailRank += 1;
  }

  return {
    library: {
      count: videos.length,
      source: "YouTube Watch Later sync",
      syncedAt,
      live: true,
      partial,
      videos,
    },
    stats: {
      upserted: seen.size,
      dropped,
      total: videos.length,
      partial,
      resetDropped,
      clearedDropped,
      statedCount,
      unavailableCount,
      paginationExhausted,
    },
  };
}
