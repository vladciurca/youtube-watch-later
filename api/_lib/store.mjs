// Storage for the four documents, each one JSON file in its existing shape:
//   watch-later/library.json, done.json, queue.json, downloaded.json
//
// Backend (chosen per call):
//   - GitHub contents API (private data repo) when GITHUB_DATA_TOKEN and
//     GITHUB_DATA_REPO are set. See github-store.mjs.
//   - On a Vercel deployment without that config: a StorageConfigError (503).
//     Never a silent fallback to local files.
//   - Otherwise (local dev, tests): JSON files under WL_DATA_DIR or .data/.
//
// Every write carries the sha of the copy it was derived from. On a sha
// conflict the write is rebased onto a fresh read (three-way: the caller's
// previous copy, its next copy, the fresh copy) and retried a bounded number
// of times, so concurrent Done/Queue/Downloaded ops and syncs keep each
// other's changes. A failed read is never an empty document and is never
// followed by a write.
//
// The second argument of every exported function is an optional backend
// override (tests), in the position the Blob SDK override used to take.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { applyDoneOverrides, normalizeDone } from "./done.mjs";
import { rebaseItemList, rebaseLibrary, stableStringify } from "./doc-merge.mjs";
import { normalizeDownloaded, pruneDoneFromDownloaded } from "./downloaded.mjs";
import { createGithubBackend, githubConfigFromEnv } from "./github-store.mjs";
import { normalizeQueue, pruneDoneFromQueue } from "./queue.mjs";
import {
  ConflictError,
  ReadError,
  StorageConfigError,
  StorageConflictError,
  createFileBackend,
  parseStoredJson,
  serializeDocument,
} from "./storage-backend.mjs";

export const LIBRARY_PATH = "watch-later/library.json";
export const QUEUE_PATH = "watch-later/queue.json";
export const DONE_PATH = "watch-later/done.json";
export const DOWNLOADED_PATH = "watch-later/downloaded.json";
export const DOCUMENT_PATHS = [LIBRARY_PATH, DONE_PATH, QUEUE_PATH, DOWNLOADED_PATH];

// The site treats a library older than 24h as stale, and the extension's daily
// sync is due after ~20h. Refreshing the stored timestamp once per 18h keeps
// that banner honest without a write on every same-day re-sync.
export const LIBRARY_SYNCED_AT_REFRESH_MS = 18 * 60 * 60 * 1000;

export const MAX_WRITE_ATTEMPTS = 5;
// Exponential backoff between conflict retries: 250ms * 2^n plus jitter, capped.
// Keeps a normal race (or brief GitHub read-after-write lag) from becoming a 503.
export const BACKOFF_BASE_MS = 250;
export const BACKOFF_CAP_MS = 4_000;
export const BACKOFF_BUDGET_MS = 9_000;

export function conflictBackoffMs(attempt, random = Math.random()) {
  const exp = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt);
  return Math.min(BACKOFF_CAP_MS, exp + Math.floor(random * BACKOFF_BASE_MS));
}

export { ConflictError, ReadError, StorageConfigError, StorageConflictError };

// ---------- backend selection ----------

let testBackend = null;
let testSleep = null;

/** Tests: route every default-backend call to `backend` (null to reset). */
export function __setStoreBackendForTests(backend, options = {}) {
  testBackend = backend;
  testSleep = options.sleep ?? null;
}

/** A Vercel deployment (production or preview), not `vercel dev`. */
export function isVercelDeployment(env = process.env) {
  return Boolean(env.VERCEL) && env.VERCEL_ENV !== "development";
}

export function backendFromEnv(env = process.env) {
  const github = githubConfigFromEnv(env);
  if (github) return createGithubBackend(github);
  if (isVercelDeployment(env)) {
    throw new StorageConfigError(
      "Storage is not configured: set GITHUB_DATA_TOKEN and GITHUB_DATA_REPO on this Vercel deployment " +
        "(local-file storage is only for local dev and tests).",
    );
  }
  return createFileBackend(env.WL_DATA_DIR || join(process.cwd(), ".data"));
}

// One backend per configuration, so the GitHub backend's ETag cache survives
// across store calls (a 304 revalidation is free against the rate limit).
const backendCache = new Map();

function cachedBackendFromEnv(env = process.env) {
  const github = githubConfigFromEnv(env);
  if (!github) return backendFromEnv(env);
  const key = JSON.stringify([github.token, github.repo, github.branch, github.prefix]);
  let backend = backendCache.get(key);
  if (!backend) {
    backend = createGithubBackend(github);
    backendCache.clear(); // only the current configuration is ever live
    backendCache.set(key, backend);
  }
  return backend;
}

function backendFor(override) {
  if (override) return override;
  if (testBackend) return testBackend;
  return cachedBackendFromEnv();
}

/** HTTP status for a storage error: 503 for config / give-up errors, 500 otherwise. */
export function storageErrorStatus(error) {
  if (error instanceof StorageConfigError || error instanceof StorageConflictError) return 503;
  return 500;
}

// ---------- read / write with sha ----------

// The sha of the stored copy each loaded document was parsed from. Handlers
// pass the loaded object back as `previous`, so the write needs no extra read.
const versions = new WeakMap();

function remember(doc, path, sha) {
  if (doc && typeof doc === "object") versions.set(doc, { path, sha });
  return doc;
}

function knownSha(doc, path) {
  if (!doc || typeof doc !== "object") return undefined;
  const v = versions.get(doc);
  return v && v.path === path ? v.sha : undefined;
}

/** Raw read: { value, sha }. value is null when a local file is missing. */
async function readRaw(backend, path) {
  const { text, sha } = await backend.read(path);
  if (text == null) return { value: null, sha: null };
  return { value: parseStoredJson(text, path), sha };
}

function listDoc(value, path, normalize) {
  if (value == null) return normalize(null);
  if (typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.items)) {
    throw new ReadError(`stored ${path} has no items array`);
  }
  return normalize(value);
}

function libraryDoc(value, path) {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ReadError(`stored ${path} is not a JSON object`);
  }
  return value;
}

const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Write `next` (derived from `previous`) to `path`.
 *  - parse(value): stored JSON -> document (throws ReadError on a bad shape)
 *  - unchanged(theirs, candidate): true when no write is needed
 *  - rebase(previous, next, theirs): re-apply the caller's change on fresh data
 * Attempt 1 uses the sha remembered for `previous` when there is one;
 * otherwise, and after every conflict, it re-reads and rebases.
 */
async function commit(backend, path, { previous, next, parse, unchanged, rebase, sleep }) {
  const pause = sleep ?? testSleep ?? sleepDefault;
  let sha = knownSha(previous, path);
  const startedAt = Date.now();
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    let theirs;
    let candidate;
    if (attempt === 0 && sha !== undefined) {
      theirs = previous;
      candidate = next;
    } else {
      // A failed read throws here: nothing is written.
      const fresh = await readRaw(backend, path);
      theirs = parse(fresh.value);
      sha = fresh.sha;
      candidate = rebase(previous, next, theirs);
    }
    if (unchanged(theirs, candidate)) {
      remember(theirs, path, sha);
      return { pathname: path, skipped: true, document: theirs };
    }
    try {
      const written = await backend.write(
        path,
        serializeDocument(candidate),
        sha,
        `watch-later: update ${path.split("/").pop()}`,
      );
      if (written?.sha) remember(candidate, path, written.sha);
      return { pathname: path, sha: written?.sha ?? null, document: candidate };
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      if (attempt === MAX_WRITE_ATTEMPTS - 1) break;
      const remaining = BACKOFF_BUDGET_MS - (Date.now() - startedAt);
      if (remaining <= 0) break;
      await pause(Math.min(conflictBackoffMs(attempt), remaining));
    }
  }
  throw new StorageConflictError(
    `Could not save ${path}: it kept changing underneath (${MAX_WRITE_ATTEMPTS} write conflicts). Try again.`,
  );
}

// ---------- library ----------

/** Library identity for write-skipping. syncedAt is not content. */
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

/** The synced library, or null when none has been stored yet. */
export async function loadLiveLibrary(backendOverride) {
  const backend = backendFor(backendOverride);
  const { value, sha } = await readRaw(backend, LIBRARY_PATH);
  const library = libraryDoc(value, LIBRARY_PATH);
  if (!Array.isArray(library?.videos)) return null;
  return remember(library, LIBRARY_PATH, sha);
}

/**
 * options.previous: the library this one was derived from (null = none, i.e.
 * the seed). Omitted: the stored copy is read first. Skips the write when the
 * content is unchanged and syncedAt is younger than 18h.
 */
export async function saveLiveLibrary(library, backendOverride, options = {}) {
  const backend = backendFor(backendOverride);
  const now = options.now ?? Date.now();
  const hasPrevious = Object.prototype.hasOwnProperty.call(options, "previous") && options.previous !== undefined;
  if (hasPrevious && !libraryPutNeeded(options.previous, library, now)) {
    return { pathname: LIBRARY_PATH, skipped: true };
  }
  return commit(backend, LIBRARY_PATH, {
    previous: hasPrevious ? options.previous : undefined,
    next: library,
    parse: (value) => libraryDoc(value, LIBRARY_PATH),
    unchanged: (theirs, candidate) => !libraryPutNeeded(theirs, candidate, now),
    rebase: rebaseLibrary,
  });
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

export async function loadExistingLibrary(req, backendOverride) {
  const live = await loadLiveLibrary(backendOverride);
  if (live?.videos?.length) return live;
  return loadSeedLibrary(req);
}

// ---------- id lists: queue, done, downloaded ----------

function itemsKey(list) {
  return stableStringify(Array.isArray(list?.items) ? list.items : []);
}

async function loadList(path, normalize, backendOverride) {
  const backend = backendFor(backendOverride);
  const { value, sha } = await readRaw(backend, path);
  return remember(listDoc(value, path, normalize), path, sha);
}

async function saveList(path, normalize, list, backendOverride, options = {}) {
  const backend = backendFor(backendOverride);
  const next = normalize(list);
  const previous = options.previous ? options.previous : undefined;
  if (previous && itemsKey(normalize(previous)) === itemsKey(next)) {
    return { pathname: path, skipped: true };
  }
  return commit(backend, path, {
    previous,
    next,
    parse: (value) => listDoc(value, path, normalize),
    unchanged: (theirs, candidate) => itemsKey(theirs) === itemsKey(candidate),
    rebase: (base, mine, theirs) =>
      normalize(rebaseItemList(base ? normalize(base) : base, mine, theirs)),
  });
}

// The queue is a separate document so a library sync can never overwrite it.
export const loadQueue = (backendOverride) => loadList(QUEUE_PATH, normalizeQueue, backendOverride);
export const saveQueue = (queue, backendOverride, options) =>
  saveList(QUEUE_PATH, normalizeQueue, queue, backendOverride, options);

// Explicit "Mark done" overrides live in their own document too; a sync never writes it.
export const loadDone = (backendOverride) => loadList(DONE_PATH, normalizeDone, backendOverride);
export const saveDone = (done, backendOverride, options) =>
  saveList(DONE_PATH, normalizeDone, done, backendOverride, options);

export const loadDownloaded = (backendOverride) =>
  loadList(DOWNLOADED_PATH, normalizeDownloaded, backendOverride);
export const saveDownloaded = (list, backendOverride, options) =>
  saveList(DOWNLOADED_PATH, normalizeDownloaded, list, backendOverride, options);

async function doneForPrune(backendOverride, options) {
  if (options && Object.prototype.hasOwnProperty.call(options, "done")) return options.done;
  try {
    return await loadDone(backendOverride);
  } catch {
    return null;
  }
}

function effectiveVideos(videos, done) {
  try {
    return applyDoneOverrides(videos, done);
  } catch {
    return videos; // progress-based Done only
  }
}

// Remove Done videos (progress 95%+ or explicitly marked) from the queue;
// best effort, never throws.
export async function pruneQueueForLibrary(videos, backendOverride, options = {}) {
  try {
    const current = await loadQueue(backendOverride);
    const done = await doneForPrune(backendOverride, options);
    const { queue, removed } = pruneDoneFromQueue(current, effectiveVideos(videos, done));
    if (removed.length > 0) await saveQueue(queue, backendOverride, { previous: current });
    return { queue, removed };
  } catch {
    return null;
  }
}

// Clear Downloaded marks on videos that are now Done (progress or explicit).
export async function pruneDownloadedForLibrary(videos, backendOverride, options = {}) {
  try {
    const current = await loadDownloaded(backendOverride);
    const done = await doneForPrune(backendOverride, options);
    const { list, removed } = pruneDoneFromDownloaded(current, effectiveVideos(videos, done));
    if (removed.length > 0) await saveDownloaded(list, backendOverride, { previous: current });
    return { list, removed };
  } catch {
    return null;
  }
}
