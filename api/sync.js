import { doneIds } from "./_lib/done.mjs";
import { authorizeSync, handleOptions, json, readJsonBody } from "./_lib/http.mjs";
import { mergeWatchLaterLibrary, normalizeMarkFailedIds, normalizeStatedCount } from "./_lib/merge.mjs";
import { loadDone, loadExistingLibrary, pruneDownloadedForLibrary, pruneQueueForLibrary, saveLiveLibrary, storageErrorStatus } from "./_lib/store.mjs";

export default async function handler(req, res) {
  if (handleOptions(req, res)) return;

  if (req.method !== "POST") {
    json(res, 405, { error: "Method not allowed" });
    return;
  }

  const auth = authorizeSync(req);
  if (!auth.ok) {
    json(res, auth.status, { error: auth.error });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    json(res, 400, { error: error instanceof Error ? error.message : "Invalid body" });
    return;
  }

  const scraped = Array.isArray(body.videos) ? body.videos : null;
  if (!scraped) {
    json(res, 400, { error: "Expected { videos: [...] }" });
    return;
  }

  const resetDropped = body.resetDropped === true;

  try {
    const existing = await loadExistingLibrary(req);
    const syncedAt = new Date().toISOString();
    // Ignore a statedCount that is not a finite non-negative integer.
    // unavailableCount and paginationExhausted are optional; older extensions
    // omit them and the merge behaves exactly as before.
    const statedCount = normalizeStatedCount(body.statedCount);
    const unavailableCount = normalizeStatedCount(body.unavailableCount);
    // One Blob GET, shared by the merge (flag clearing) and both prunes below.
    // A sync must not run while the Done overrides are unreadable: a storage
    // read/config error fails the sync (caught below) instead of dropping them.
    const done = await loadDone();
    const { library, stats } = mergeWatchLaterLibrary(
      existing.videos ?? [],
      scraped,
      syncedAt,
      {
        resetDropped,
        ...(statedCount != null ? { statedCount } : {}),
        ...(unavailableCount != null ? { unavailableCount } : {}),
        ...(body.paginationExhausted === true ? { paginationExhausted: true } : {}),
        ...(done ? { doneIds: new Set(doneIds(done)) } : {}),
        ...(Array.isArray(body.youtubeMarkFailedIds)
          ? { youtubeMarkFailedIds: normalizeMarkFailedIds(body.youtubeMarkFailedIds) }
          : {}),
      },
    );
    await saveLiveLibrary(library, undefined, {
      previous: existing?.live === true ? existing : null,
    });
    // Queue and Downloaded live in their own blobs. A sync rewrites them only
    // to drop videos that are now Done, and only when that list actually changes.
    const doneOption = done === undefined ? {} : { done };
    await pruneQueueForLibrary(library.videos, undefined, doneOption);
    await pruneDownloadedForLibrary(library.videos, undefined, doneOption);
    json(res, 200, { ok: true, ...stats, syncedAt });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Sync failed";
    const status = storageErrorStatus(error);
    json(res, status, { error: message });
  }
}
