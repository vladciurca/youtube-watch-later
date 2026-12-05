import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { applyDoneOverrides, normalizeDone } from "./done.mjs";
import {
  normalizeDownloaded,
  pruneDoneFromDownloaded,
} from "./downloaded.mjs";
import { normalizeQueue, pruneDoneFromQueue } from "./queue.mjs";

const BLOB_PATH = "watch-later/library.json";
const LIBRARY_LIST_PREFIX = "watch-later/library";
const QUEUE_PATH = "watch-later/queue.json";
const DONE_PATH = "watch-later/done.json";
const DOWNLOADED_PATH = "watch-later/downloaded.json";

// The site treats a library older than 24h as stale, and the extension's daily
// sync is due after ~20h. Refreshing the stored timestamp once per 18h keeps
// that banner honest without a put on every same-day re-sync.
export const LIBRARY_SYNCED_AT_REFRESH_MS = 18 * 60 * 60 * 1000;

// Private Blob stores reject access:"public" puts, and blob URLs are not
// anonymously fetchable. Authenticate list/put/get with BLOB_READ_WRITE_TOKEN.
//
// v2 get(pathname|{url}, { access:"private", token, useCache:false }):
//   - 200 → { statusCode:200, stream }
//   - 404 → null
//   - other errors throw
// Prefer get(BLOB_PATH) so a successful put is readable even if list() lags
// or the listed URL is the wrong shape.

function blobToken() {
  return process.env.BLOB_READ_WRITE_TOKEN || "";
}

async function blobSdk(override) {
  if (override) return override;
  return import("@vercel/blob");
}

function isNotFoundError(error) {
  const name = error?.constructor?.name || "";
  if (name === "BlobNotFoundError") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\b404\b|not found/i.test(message);
}

async function jsonFromStream(stream) {
  if (!stream) return null;
  return new Response(stream).json();
}

async function readPrivateJson(sdk, urlOrPath, token) {
  if (typeof sdk.get === "function") {
    let result;
    try {
      result = await sdk.get(urlOrPath, {
        access: "private",
        token,
        useCache: false,
      });
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
    // v2 returns null on HTTP 404.
    if (result == null) return null;
    if (result.statusCode && result.statusCode !== 200) return null;
    if (!result.stream) return null;
    return jsonFromStream(result.stream);
  }

  if (!/^https?:/i.test(String(urlOrPath))) return null;

  const response = await fetch(urlOrPath, {
    cache: "no-store",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Failed to fetch blob: ${response.status}`);
  }
  return response.json();
}

function putOptions(token, cacheControlMaxAge) {
  return {
    access: "private",
    token,
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "application/json",
    cacheControlMaxAge,
  };
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

/** Library identity for put-skipping. syncedAt is not content. */
export function libraryContentKey(library) {
  if (!library || typeof library !== "object") return "";
  const rest = { ...library };
  delete rest.syncedAt;
  return stableStringify(rest);
}

export function libraryPutNeeded(previous, next, now = Date.now()) {
  if (!previous || previous.live !== true || !Array.isArray(previous.videos)) return true;
  if (libraryContentKey(previous) !== libraryContentKey(next)) return true;
  const then = Date.parse(previous.syncedAt || "");
  if (!Number.isFinite(then)) return true;
  const age = now - then;
  if (age < 0) return true;
  return age >= LIBRARY_SYNCED_AT_REFRESH_MS;
}

function itemsKey(list) {
  const items = Array.isArray(list?.items) ? list.items : [];
  return stableStringify(items);
}

function pickLibraryBlob(blobs) {
  if (!Array.isArray(blobs) || blobs.length === 0) return null;
  const exact = blobs.find((item) => item.pathname === BLOB_PATH);
  if (exact) return exact;
  const candidates = blobs.filter((item) =>
    String(item.pathname || "").startsWith("watch-later/library"),
  );
  if (candidates.length === 0) return null;
  return [...candidates].sort((a, b) => {
    const aTime = new Date(a.uploadedAt || 0).getTime();
    const bTime = new Date(b.uploadedAt || 0).getTime();
    return bTime - aTime;
  })[0];
}

export async function loadLiveLibrary(sdkOverride) {
  const token = blobToken();
  if (!token) return null;

  const sdk = await blobSdk(sdkOverride);

  // Hot path: one private GET of the known pathname. list() is an advanced
  // operation, so it runs only when that object is missing (legacy random-suffix
  // blobs from older puts).
  if (typeof sdk.get === "function") {
    const direct = await readPrivateJson(sdk, BLOB_PATH, token);
    if (Array.isArray(direct?.videos)) return direct;
  }

  if (typeof sdk.list !== "function") return null;

  const { blobs } = await sdk.list({
    prefix: LIBRARY_LIST_PREFIX,
    limit: 10,
    token,
  });
  const match = pickLibraryBlob(blobs);
  if (!match) return null;
  if (typeof sdk.get === "function" && (!match.pathname || match.pathname === BLOB_PATH)) {
    return null;
  }

  const target =
    typeof sdk.get === "function"
      ? match.pathname
      : match.url || match.pathname || BLOB_PATH;
  const recovered = await readPrivateJson(sdk, target, token);
  if (!Array.isArray(recovered?.videos)) return null;

  // Copy a suffixed object onto the stable path so the next read is a GET.
  if (typeof sdk.put === "function" && match.pathname && match.pathname !== BLOB_PATH) {
    try {
      await sdk.put(BLOB_PATH, JSON.stringify(recovered), putOptions(token, 60));
    } catch {
      // This request can still use the recovered body.
    }
  }
  return recovered;
}

export async function saveLiveLibrary(library, sdkOverride, options = {}) {
  const token = blobToken();
  if (!token) {
    throw new Error("BLOB_READ_WRITE_TOKEN is not configured");
  }

  const sdk = await blobSdk(sdkOverride);
  const now = options.now ?? Date.now();
  let previous = options.previous;
  if (previous === undefined) {
    try {
      previous = await readPrivateJson(sdk, BLOB_PATH, token);
    } catch {
      previous = null;
    }
  }
  if (!libraryPutNeeded(previous, library, now)) {
    return { pathname: BLOB_PATH, skipped: true };
  }
  return sdk.put(BLOB_PATH, JSON.stringify(library), putOptions(token, 60));
}

export async function loadSeedLibrary(req) {
  try {
    const path = join(process.cwd(), "public/data/videos.json");
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw);
  } catch {
    const host = req?.headers?.["x-forwarded-host"] || req?.headers?.host;
    const proto = req?.headers?.["x-forwarded-proto"] || "https";
    if (!host) return { videos: [] };
    const response = await fetch(`${proto}://${host}/data/videos.json`);
    if (!response.ok) return { videos: [] };
    return response.json();
  }
}

export async function loadExistingLibrary(req, sdkOverride) {
  const live = await loadLiveLibrary(sdkOverride);
  if (live?.videos?.length) return live;
  return loadSeedLibrary(req);
}

// The queue is a separate private blob so a library sync can never overwrite it.
export async function loadQueue(sdkOverride) {
  const token = blobToken();
  if (!token) throw new Error("BLOB_READ_WRITE_TOKEN is not configured");
  const sdk = await blobSdk(sdkOverride);
  const raw = await readPrivateJson(sdk, QUEUE_PATH, token);
  return normalizeQueue(raw);
}

export async function saveQueue(queue, sdkOverride, options = {}) {
  const token = blobToken();
  if (!token) throw new Error("BLOB_READ_WRITE_TOKEN is not configured");
  const normalized = normalizeQueue(queue);
  if (options.previous && itemsKey(normalizeQueue(options.previous)) === itemsKey(normalized)) {
    return { pathname: QUEUE_PATH, skipped: true };
  }
  const sdk = await blobSdk(sdkOverride);
  return sdk.put(QUEUE_PATH, JSON.stringify(normalized), putOptions(token, 0));
}

// Explicit "Mark done" overrides live in their own blob too; a sync never writes it.
export async function loadDone(sdkOverride) {
  const token = blobToken();
  if (!token) throw new Error("BLOB_READ_WRITE_TOKEN is not configured");
  const sdk = await blobSdk(sdkOverride);
  return normalizeDone(await readPrivateJson(sdk, DONE_PATH, token));
}

export async function saveDone(done, sdkOverride, options = {}) {
  const token = blobToken();
  if (!token) throw new Error("BLOB_READ_WRITE_TOKEN is not configured");
  const normalized = normalizeDone(done);
  if (options.previous && itemsKey(normalizeDone(options.previous)) === itemsKey(normalized)) {
    return { pathname: DONE_PATH, skipped: true };
  }
  const sdk = await blobSdk(sdkOverride);
  return sdk.put(DONE_PATH, JSON.stringify(normalized), putOptions(token, 0));
}

// Remove Done videos (progress 100% or explicitly marked) from the queue;
// best effort, never throws.
export async function pruneQueueForLibrary(videos, sdkOverride, options = {}) {
  try {
    const current = await loadQueue(sdkOverride);
    let done = null;
    if (options && Object.prototype.hasOwnProperty.call(options, "done")) {
      done = options.done;
    } else {
      try {
        done = await loadDone(sdkOverride);
      } catch {
        done = null;
      }
    }
    let effective = videos;
    try {
      effective = applyDoneOverrides(videos, done);
    } catch {
      // No overrides readable: fall back to progress-based Done only.
    }
    const { queue, removed } = pruneDoneFromQueue(current, effective);
    if (removed.length > 0) await saveQueue(queue, sdkOverride, { previous: current });
    return { queue, removed };
  } catch {
    return null;
  }
}

export async function loadDownloaded(sdkOverride) {
  const token = blobToken();
  if (!token) throw new Error("BLOB_READ_WRITE_TOKEN is not configured");
  const sdk = await blobSdk(sdkOverride);
  return normalizeDownloaded(await readPrivateJson(sdk, DOWNLOADED_PATH, token));
}

export async function saveDownloaded(list, sdkOverride, options = {}) {
  const token = blobToken();
  if (!token) throw new Error("BLOB_READ_WRITE_TOKEN is not configured");
  const normalized = normalizeDownloaded(list);
  if (
    options.previous &&
    itemsKey(normalizeDownloaded(options.previous)) === itemsKey(normalized)
  ) {
    return { pathname: DOWNLOADED_PATH, skipped: true };
  }
  const sdk = await blobSdk(sdkOverride);
  return sdk.put(DOWNLOADED_PATH, JSON.stringify(normalized), putOptions(token, 0));
}

// Clear Downloaded marks on videos that are now Done (progress or explicit).
export async function pruneDownloadedForLibrary(videos, sdkOverride, options = {}) {
  try {
    const current = await loadDownloaded(sdkOverride);
    let done = null;
    if (options && Object.prototype.hasOwnProperty.call(options, "done")) {
      done = options.done;
    } else {
      try {
        done = await loadDone(sdkOverride);
      } catch {
        done = null;
      }
    }
    let effective = videos;
    try {
      effective = applyDoneOverrides(videos, done);
    } catch {
      // progress-based Done only
    }
    const { list, removed } = pruneDoneFromDownloaded(current, effective);
    if (removed.length > 0) await saveDownloaded(list, sdkOverride, { previous: current });
    return { list, removed };
  } catch {
    return null;
  }
}
