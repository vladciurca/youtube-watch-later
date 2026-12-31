// Merging stored documents.
//
// rebase*: three-way merges used when a write hits a sha conflict. `base` is
//   the copy the caller read, `mine` the copy it wants to write, `theirs` the
//   fresh copy someone else wrote meanwhile. The result applies the caller's
//   change on top of theirs, so neither writer loses the other's change.
// merge*NeverUndone: two-way merges for importing an old copy (e.g. the
//   suspended Vercel Blob store) into the current one. Nothing Done is ever
//   un-Done.

import { remainingSecFrom, resumeTimeFrom, statusFromWatchedPct } from "./progress.mjs";
import { isDoneVideo } from "./threshold.mjs";

export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

const itemsOf = (doc) => (Array.isArray(doc?.items) ? doc.items.filter((item) => item && item.id) : []);
const idSet = (items) => new Set(items.map((item) => item.id));

function sameRelativeOrder(baseItems, mineItems) {
  const mineIds = idSet(mineItems);
  const baseIds = idSet(baseItems);
  const a = baseItems.filter((item) => mineIds.has(item.id)).map((item) => item.id);
  const b = mineItems.filter((item) => baseIds.has(item.id)).map((item) => item.id);
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * Three-way merge of an id list ({ items: [{ id, ... }] }: queue, done, downloaded).
 * Applies mine's additions and removals to theirs. If mine reordered the items
 * it kept, mine's order wins (with theirs' additions appended and theirs'
 * removals applied); otherwise theirs' order wins and mine's additions are appended.
 * The envelope (updatedAt, version) comes from mine.
 */
export function rebaseItemList(base, mine, theirs) {
  if (base == null) return mine;
  const baseItems = itemsOf(base);
  const mineItems = itemsOf(mine);
  const theirItems = itemsOf(theirs);
  const baseIds = idSet(baseItems);
  const mineIds = idSet(mineItems);
  const theirIds = idSet(theirItems);
  const removedByMe = new Set([...baseIds].filter((id) => !mineIds.has(id)));
  const removedByThem = new Set([...baseIds].filter((id) => !theirIds.has(id)));

  let items;
  if (!sameRelativeOrder(baseItems, mineItems)) {
    items = mineItems.filter((item) => !removedByThem.has(item.id));
    const have = idSet(items);
    for (const item of theirItems) {
      if (!baseIds.has(item.id) && !have.has(item.id)) items.push(item);
    }
  } else {
    items = theirItems.filter((item) => !removedByMe.has(item.id));
    const have = idSet(items);
    for (const item of mineItems) {
      if (!baseIds.has(item.id) && !have.has(item.id)) items.push(item);
    }
  }
  return { ...(theirs && typeof theirs === "object" ? theirs : {}), ...(mine || {}), items };
}

/**
 * One video from two copies. `primary` wins field by field, except that a
 * video Done (>= 95% watched) in `other` stays Done: progress, status, resume
 * time and remaining time come from the more-watched copy. droppedAt: on the
 * list in primary means on the list; otherwise the earlier stamp is kept.
 */
export function mergeVideoNeverUndone(primary, other) {
  if (!other) return primary;
  if (!primary) return other;
  const out = { ...other, ...primary };
  if (isDoneVideo(other) && !isDoneVideo(primary)) {
    const durationSec = Number(out.durationSec) || Number(other.durationSec) || 0;
    const watchedPct = Math.max(Number(primary.watchedPct) || 0, other.watchedPct);
    out.watchedPct = watchedPct;
    out.status = statusFromWatchedPct(watchedPct);
    out.remainingSec = remainingSecFrom(durationSec, watchedPct);
    out.t = resumeTimeFrom(durationSec, watchedPct, other.t);
    // Same rule as the sync's sticky Done: YouTube still shows less, so the
    // extension should push the watched mark back.
    out.needsYouTubeMarkWatched = true;
  }
  if (primary.droppedAt != null && other.droppedAt != null) {
    out.droppedAt = String(primary.droppedAt) < String(other.droppedAt) ? primary.droppedAt : other.droppedAt;
  }
  return out;
}

const videosOf = (library) =>
  Array.isArray(library?.videos) ? library.videos.filter((video) => video && video.id) : [];

/**
 * Three-way library merge for a sync that lost a write race. Mine (the newer
 * scrape) sets the order and top-level fields. A video mine did not change
 * takes theirs' copy; a video both changed is merged without un-Doning it;
 * videos only theirs added are appended.
 */
export function rebaseLibrary(base, mine, theirs) {
  if (base === undefined) return mine;
  const baseById = new Map(videosOf(base).map((video) => [video.id, video]));
  const theirById = new Map(videosOf(theirs).map((video) => [video.id, video]));
  const mineVideos = videosOf(mine);
  const seen = new Set();
  const videos = [];
  for (const video of mineVideos) {
    seen.add(video.id);
    const was = baseById.get(video.id);
    const their = theirById.get(video.id);
    if (!their) {
      videos.push(video);
    } else if (was && stableStringify(was) === stableStringify(video)) {
      videos.push(their);
    } else if (was && stableStringify(was) === stableStringify(their)) {
      videos.push(video);
    } else {
      videos.push(mergeVideoNeverUndone(video, their));
    }
  }
  for (const video of videosOf(theirs)) {
    if (!seen.has(video.id) && !baseById.has(video.id)) videos.push(video);
  }
  const out = { ...mine, videos };
  if (typeof mine?.count === "number") out.count = videos.length;
  return out;
}

function syncedTime(library) {
  const t = Date.parse(library?.syncedAt || "");
  return Number.isFinite(t) ? t : -Infinity;
}

/**
 * Import merge of two libraries. The more recently synced copy is primary
 * (order, top-level fields, per-video fields); every video in either copy is
 * kept; a video Done in either copy stays Done.
 */
export function mergeLibrariesNeverUndone(target, incoming) {
  const report = { kept: 0, added: 0, keptDoneFromOther: [], primary: "target" };
  const targetHas = Array.isArray(target?.videos);
  const incomingHas = Array.isArray(incoming?.videos);
  if (!incomingHas) return { library: target, report };
  if (!targetHas) {
    report.primary = "incoming";
    report.added = videosOf(incoming).length;
    return { library: incoming, report };
  }
  const incomingNewer = syncedTime(incoming) > syncedTime(target);
  const primary = incomingNewer ? incoming : target;
  const secondary = incomingNewer ? target : incoming;
  report.primary = incomingNewer ? "incoming" : "target";
  const secondaryById = new Map(videosOf(secondary).map((video) => [video.id, video]));
  const targetIds = new Set(videosOf(target).map((video) => video.id));
  const seen = new Set();
  const videos = [];
  for (const video of videosOf(primary)) {
    if (seen.has(video.id)) continue;
    seen.add(video.id);
    const other = secondaryById.get(video.id);
    const merged = mergeVideoNeverUndone(video, other);
    if (other && isDoneVideo(other) && !isDoneVideo(video)) report.keptDoneFromOther.push(video.id);
    videos.push(merged);
  }
  // Videos only the older copy has: when the target is the newer copy they may
  // have left Watch Later since, so they come in as dropped (never active). Done stays Done.
  const droppedStamp = !incomingNewer && Number.isFinite(syncedTime(target)) ? target.syncedAt : null;
  report.appendedAsDropped = [];
  for (const video of videosOf(secondary)) {
    if (seen.has(video.id)) continue;
    seen.add(video.id);
    if (!incomingNewer && droppedStamp && !video.droppedAt && !isDoneVideo(video)) {
      videos.push({ ...video, droppedAt: droppedStamp });
      report.appendedAsDropped.push(video.id);
    } else {
      videos.push(video);
    }
  }
  for (const video of videos) {
    if (targetIds.has(video.id)) report.kept += 1;
    else report.added += 1;
  }
  const library = { ...primary, videos };
  if (typeof primary.count === "number" || typeof secondary.count === "number") library.count = videos.length;
  return { library, report };
}

function updatedTime(doc) {
  const t = Date.parse(doc?.updatedAt || "");
  return Number.isFinite(t) ? t : -Infinity;
}

/**
 * done.json import: union by id (nothing is un-Done). Ids that only the older
 * copy has, marked done before the newer copy was last written, may have been
 * un-Done later in the newer copy; they are kept and reported, not resolved.
 */
export function mergeDoneNeverUndone(target, incoming) {
  const targetItems = itemsOf(target);
  const incomingItems = itemsOf(incoming);
  const byId = new Map();
  for (const item of [...targetItems, ...incomingItems]) {
    const prev = byId.get(item.id);
    if (!prev) byId.set(item.id, { ...item });
    else if (item.doneAt && (!prev.doneAt || item.doneAt < prev.doneAt)) prev.doneAt = item.doneAt;
  }
  const targetIds = idSet(targetItems);
  const incomingIds = idSet(incomingItems);
  const incomingNewer = updatedTime(incoming) > updatedTime(target);
  const newer = incomingNewer ? incoming : target;
  const olderItems = incomingNewer ? targetItems : incomingItems;
  const newerIds = incomingNewer ? incomingIds : targetIds;
  const newerAt = updatedTime(newer);
  const possiblyUndone = olderItems
    .filter((item) => !newerIds.has(item.id))
    .filter((item) => {
      const at = Date.parse(item.doneAt || "");
      return Number.isFinite(at) && Number.isFinite(newerAt) && at < newerAt;
    })
    .map((item) => item.id);
  const items = [...byId.values()];
  const added = items.filter((item) => !targetIds.has(item.id)).map((item) => item.id);
  const updatedAt =
    Math.max(updatedTime(target), updatedTime(incoming)) === -Infinity
      ? null
      : new Date(Math.max(updatedTime(target), updatedTime(incoming))).toISOString();
  return {
    doc: { version: 1, updatedAt, items },
    report: { added, possiblyUndone },
  };
}

/**
 * queue.json / downloaded.json import: union by id (target order first, then
 * the incoming-only ids), unless the target changed after the incoming copy
 * was last written; then the target is kept as is and the incoming-only ids
 * are reported as skipped.
 */
export function mergeIdListUnlessTargetChanged(target, incoming) {
  const targetItems = itemsOf(target);
  const incomingItems = itemsOf(incoming);
  const targetIds = idSet(targetItems);
  const extra = incomingItems.filter((item) => !targetIds.has(item.id));
  const targetChanged = targetItems.length > 0 && updatedTime(target) > updatedTime(incoming);
  if (targetChanged) {
    return {
      doc: target,
      report: { added: [], skipped: extra.map((item) => item.id), targetChanged: true },
    };
  }
  const items = [...targetItems, ...extra];
  const updatedAt = targetItems.length > 0 ? target.updatedAt ?? incoming?.updatedAt ?? null : incoming?.updatedAt ?? null;
  return {
    doc: { version: 1, updatedAt, items },
    report: { added: extra.map((item) => item.id), skipped: [], targetChanged: false },
  };
}
