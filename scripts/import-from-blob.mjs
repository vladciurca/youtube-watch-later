#!/usr/bin/env node
// Import the Watch Later documents into the GitHub data repo, from the old
// (suspended) Vercel Blob store or from local JSON files.
//
//   node scripts/import-from-blob.mjs --branch main --from-blob [--dry-run]
//   node scripts/import-from-blob.mjs --branch main --from-dir ./export [--dry-run]
//   node scripts/import-from-blob.mjs --branch main --init
//
// Target: GITHUB_DATA_TOKEN, GITHUB_DATA_REPO, optional GITHUB_DATA_PREFIX.
// Blob source: BLOB_READ_WRITE_TOKEN (only ever read with GET).
// Default --mode merge never un-Dones anything; --mode replace is a straight copy.
// See README "Importing the old Blob data".

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  mergeDoneNeverUndone,
  mergeIdListUnlessTargetChanged,
  mergeLibrariesNeverUndone,
  stableStringify,
} from "../api/_lib/doc-merge.mjs";
import { emptyDone, normalizeDone } from "../api/_lib/done.mjs";
import { emptyDownloaded, normalizeDownloaded } from "../api/_lib/downloaded.mjs";
import { createGithubBackend, redact } from "../api/_lib/github-store.mjs";
import { emptyQueue, normalizeQueue } from "../api/_lib/queue.mjs";
import { ConflictError, ReadError, parseStoredJson, serializeDocument } from "../api/_lib/storage-backend.mjs";

export const DOCS = {
  library: { path: "watch-later/library.json", empty: () => ({}) },
  done: { path: "watch-later/done.json", empty: emptyDone, normalize: normalizeDone },
  queue: { path: "watch-later/queue.json", empty: emptyQueue, normalize: normalizeQueue },
  downloaded: { path: "watch-later/downloaded.json", empty: emptyDownloaded, normalize: normalizeDownloaded },
};
const NAMES = Object.keys(DOCS);

/** Validates one source document. The library may be the browser offline-cache shape { library, cachedAt }. */
export function checkSource(name, value) {
  if (value == null) return null;
  if (name === "library") {
    const library = value && Array.isArray(value.library?.videos) && !Array.isArray(value.videos) ? value.library : value;
    if (!library || typeof library !== "object" || !Array.isArray(library.videos)) {
      throw new Error("library source has no videos array");
    }
    return library;
  }
  if (!value || typeof value !== "object" || !Array.isArray(value.items)) {
    throw new Error(`${name} source has no items array`);
  }
  return DOCS[name].normalize(value);
}

// ---------- sources ----------

/** The four documents from a private Vercel Blob store, read-only. Missing blobs are null. */
export async function readBlobSources({ token, fetchImpl = globalThis.fetch }) {
  const storeId = String(token || "").split("_")[3];
  if (!token || !storeId) throw new Error("BLOB_READ_WRITE_TOKEN is not set or not a read-write token");
  const out = {};
  for (const name of NAMES) {
    const url = `https://${storeId}.private.blob.vercel-storage.com/${DOCS[name].path}?cache=0`;
    let res;
    try {
      res = await fetchImpl(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error(`Blob read of ${DOCS[name].path} failed (network or timeout)`);
    }
    if (res.status === 404) {
      out[name] = null;
      continue;
    }
    if (!res.ok) {
      throw new Error(
        `Blob read of ${DOCS[name].path} failed (HTTP ${res.status}${res.status === 403 ? ": store still suspended?" : ""})`,
      );
    }
    out[name] = checkSource(name, parseStoredJson(await res.text(), DOCS[name].path));
  }
  return out;
}

/** Local JSON files: explicit per-document paths, else <dir>/<name>.json when present. */
export async function readFileSources({ dir, files = {} }) {
  const out = {};
  for (const name of NAMES) {
    const explicit = files[name];
    const path = explicit ? resolve(explicit) : dir ? join(resolve(dir), `${name}.json`) : null;
    if (!path) {
      out[name] = null;
      continue;
    }
    let text;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT" && !explicit) {
        out[name] = null;
        continue;
      }
      throw new Error(`could not read ${path}`);
    }
    out[name] = checkSource(name, parseStoredJson(text, path));
  }
  return out;
}

// ---------- plan + apply ----------

/** Target read: { value, sha, missing }. Missing = 404 on GitHub or no local file. */
async function readTarget(backend, path) {
  try {
    const { text, sha } = await backend.read(path);
    if (text == null) return { value: null, sha: null, missing: true };
    return { value: parseStoredJson(text, path), sha, missing: false };
  } catch (error) {
    if (error instanceof ReadError && error.status === 404) return { value: null, sha: null, missing: true };
    throw error;
  }
}

function stamp(value, key) {
  const t = Date.parse(value?.[key] || "");
  return Number.isFinite(t) ? t : -Infinity;
}

/** True when the stored target carries a newer syncedAt (library) / updatedAt (lists) than the source. */
function targetIsNewer(name, targetValue, incoming) {
  const key = name === "library" ? "syncedAt" : "updatedAt";
  return stamp(targetValue, key) > stamp(incoming, key);
}

/** What to write for one document. Returns { next | null, report }. */
export function planDocument(name, target, incoming, { mode = "merge", init = false, force = false } = {}) {
  const spec = DOCS[name];
  if (target.missing && !init) {
    // A wrong GITHUB_DATA_PREFIX / branch must not silently create a parallel data set.
    return { next: null, report: { action: "missing target (use --init to create it)", missingTarget: true } };
  }
  if (incoming == null) {
    if (target.missing && init) return { next: spec.empty(), report: { action: "create-empty" } };
    return { next: null, report: { action: target.missing ? "missing (no source)" : "unchanged (no source)" } };
  }
  if (mode === "replace" && !target.missing && !force && targetIsNewer(name, target.value, incoming)) {
    return {
      next: null,
      report: { action: "refused: target is newer than the source (use --force to overwrite)", refused: true },
    };
  }
  if (target.missing || mode === "replace") {
    return { next: incoming, report: { action: target.missing ? "create" : "replace" } };
  }
  const current = name === "library" ? target.value : checkSource(name, target.value);
  if (name === "library") {
    const { library, report } = mergeLibrariesNeverUndone(current, incoming);
    return { next: library, report: { action: "merge", ...report } };
  }
  if (name === "done") {
    const { doc, report } = mergeDoneNeverUndone(current, incoming);
    return { next: normalizeDone(doc), report: { action: "merge", ...report } };
  }
  const { doc, report } = mergeIdListUnlessTargetChanged(current, incoming);
  return { next: spec.normalize(doc), report: { action: "merge", ...report } };
}

/**
 * Imports `sources` ({ library, done, queue, downloaded }, null = no source)
 * into `backend`. Every source is read and validated before this runs, so a
 * failed source read never leads to a partial import.
 */
export async function runImport({ backend, sources, mode = "merge", dryRun = false, init = false, force = false, label = "import" }) {
  if (mode !== "merge" && mode !== "replace") throw new Error(`unknown --mode ${mode}`);
  const results = {};
  // Check every target first: a missing file stops the whole import before anything is written.
  if (!init) {
    const missing = [];
    for (const name of NAMES) {
      if (sources[name] == null) continue;
      if ((await readTarget(backend, DOCS[name].path)).missing) missing.push(DOCS[name].path);
    }
    if (missing.length > 0) {
      throw new Error(
        `target file(s) not found: ${missing.join(", ")}. Check GITHUB_DATA_REPO / --branch / GITHUB_DATA_PREFIX, ` +
          "or pass --init to create them.",
      );
    }
  }
  for (const name of NAMES) {
    const { path } = DOCS[name];
    let outcome;
    for (let attempt = 0; attempt < 4; attempt++) {
      const target = await readTarget(backend, path);
      const { next, report } = planDocument(name, target, sources[name] ?? null, { mode, init, force });
      const same = next != null && !target.missing && stableStringify(next) === stableStringify(target.value);
      if (next == null || same) {
        outcome = { ...report, written: false, ...(same ? { action: `${report.action} (no change)` } : {}) };
        break;
      }
      if (dryRun) {
        outcome = { ...report, written: false, dryRun: true };
        break;
      }
      try {
        await backend.write(path, serializeDocument(next), target.sha, `watch-later: ${label} ${path.split("/").pop()}`);
        outcome = { ...report, written: true };
        break;
      } catch (error) {
        if (!(error instanceof ConflictError) || attempt === 3) throw error;
        await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
      }
    }
    results[name] = outcome;
  }
  return results;
}

// ---------- CLI ----------

function parseArgs(argv) {
  const args = { files: {}, mode: "merge", dryRun: false, init: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v == null || v.startsWith("--")) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === "--branch") args.branch = value();
    else if (arg === "--from-blob") args.fromBlob = true;
    else if (arg === "--from-dir") args.dir = value();
    else if (arg === "--mode") args.mode = value();
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--init") args.init = true;
    else if (arg === "--force") args.force = true;
    else if (arg.startsWith("--") && NAMES.includes(arg.slice(2))) args.files[arg.slice(2)] = value();
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  return args;
}

const USAGE = `Usage: node scripts/import-from-blob.mjs --branch <branch> <source> [--mode merge|replace] [--dry-run]
Sources (pick one, or none with --init):
  --from-blob                 the old Vercel Blob store (BLOB_READ_WRITE_TOKEN, read-only)
  --from-dir <dir>            <dir>/library.json, done.json, queue.json, downloaded.json (any subset)
  --library <file> --done <file> --queue <file> --downloaded <file>
Options:
  --init                      create missing target files (otherwise a missing target file stops the import)
  --force                     with --mode replace: overwrite a target that is newer than the source
  --mode merge                (default) never un-Done; union of Done/Queue/Downloaded ids
  --mode replace              write the source documents as they are
  --dry-run                   print the plan, write nothing
Target: GITHUB_DATA_TOKEN, GITHUB_DATA_REPO, optional GITHUB_DATA_PREFIX.`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  const hasFiles = Boolean(args.dir) || Object.keys(args.files).length > 0;
  if (!args.branch) throw new Error(`--branch is required\n\n${USAGE}`);
  if (args.mode !== "merge" && args.mode !== "replace") throw new Error(`unknown --mode ${args.mode}`);
  if (args.fromBlob && hasFiles) throw new Error("pick one source: --from-blob or local files");
  if (!args.fromBlob && !hasFiles && !args.init) throw new Error(`no source given\n\n${USAGE}`);
  const token = process.env.GITHUB_DATA_TOKEN?.trim();
  const repo = process.env.GITHUB_DATA_REPO?.trim();
  if (!token || !repo) throw new Error("GITHUB_DATA_TOKEN and GITHUB_DATA_REPO must be set");

  const sources = args.fromBlob
    ? await readBlobSources({ token: process.env.BLOB_READ_WRITE_TOKEN?.trim() })
    : hasFiles
      ? await readFileSources({ dir: args.dir, files: args.files })
      : {};
  const backend = createGithubBackend({ token, repo, branch: args.branch, prefix: process.env.GITHUB_DATA_PREFIX });
  const results = await runImport({
    backend,
    sources,
    mode: args.mode,
    dryRun: args.dryRun,
    init: args.init,
    force: args.force,
    label: args.fromBlob ? "import from Blob" : hasFiles ? "import from files" : "init",
  });
  console.log(`${args.dryRun ? "[dry run] " : ""}${repo}@${args.branch}`);
  for (const [name, result] of Object.entries(results)) console.log(`${name}: ${JSON.stringify(result)}`);
  const undone = results.done?.possiblyUndone ?? [];
  if (undone.length > 0) {
    console.log(
      `Note: ${undone.length} id(s) are Done only in the older copy and may have been un-Done later; they were kept Done: ${undone.join(", ")}`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    const secrets = [process.env.GITHUB_DATA_TOKEN, process.env.BLOB_READ_WRITE_TOKEN].filter(Boolean);
    let message = error instanceof Error ? error.message : String(error);
    for (const secret of secrets) message = redact(message, secret);
    console.error(`import failed: ${message}`);
    process.exit(1);
  });
}
