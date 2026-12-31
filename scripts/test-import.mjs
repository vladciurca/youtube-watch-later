import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeLibrariesNeverUndone, mergeVideoNeverUndone } from "../api/_lib/doc-merge.mjs";
import { createMemoryBackend, ReadError } from "../api/_lib/storage-backend.mjs";
import { isDoneVideo } from "../api/_lib/threshold.mjs";
import { readBlobSources, readFileSources, runImport } from "./import-from-blob.mjs";

const A = "aaaaaaaaaaa";
const B = "bbbbbbbbbbb";
const C = "ccccccccccc";
const D = "ddddddddddd";
const v = (id, watchedPct, extra = {}) => ({ id, title: id, durationSec: 600, watchedPct, status: "x", droppedAt: null, ...extra });
const list = (items, updatedAt) => ({ version: 1, updatedAt, items });
const byId = (library) => Object.fromEntries(library.videos.map((video) => [video.id, video]));
const ids = (doc) => doc.items.map((item) => item.id);

// ---- library merge never un-Dones, whichever copy is newer
{
  const older = { live: true, count: 3, syncedAt: "2026-11-01T00:00:00.000Z", videos: [v(A, 98), v(B, 10), v(C, 50, { droppedAt: "2026-10-20T00:00:00.000Z" })] };
  const newer = { live: true, count: 3, syncedAt: "2026-12-01T00:00:00.000Z", videos: [v(B, 99), v(A, 0), v(D, 5), v(C, 50, { droppedAt: "2026-11-15T00:00:00.000Z" })] };
  for (const [target, incoming] of [
    [older, newer],
    [newer, older],
  ]) {
    const { library, report } = mergeLibrariesNeverUndone(target, incoming);
    const m = byId(library);
    assert.ok(isDoneVideo(m[A]), "Done in the older copy stays Done");
    assert.equal(m[A].status, "Done");
    assert.equal(Math.round(m[A].remainingSec), 12);
    assert.equal(m[A].needsYouTubeMarkWatched, true, "flagged so the extension pushes the mark back");
    assert.ok(isDoneVideo(m[B]), "Done in the newer copy stays Done");
    assert.ok(m[D], "videos from either copy are kept");
    assert.equal(m[C].droppedAt, "2026-10-20T00:00:00.000Z", "the earlier drop stamp is kept");
    assert.deepEqual(library.videos.map((video) => video.id).slice(0, 3), [B, A, D], "newer copy sets the order");
    assert.equal(library.syncedAt, newer.syncedAt);
    assert.equal(library.count, 4);
    assert.deepEqual(report.keptDoneFromOther, [A]);
  }
  // on the list in the newer copy beats an old drop stamp
  const back = mergeVideoNeverUndone(v(C, 50, { droppedAt: null }), v(C, 50, { droppedAt: "2026-10-20T00:00:00.000Z" }));
  assert.equal(back.droppedAt, null);
  // no live library in the target (fresh data repo placeholder {}): the incoming library is taken
  assert.equal(mergeLibrariesNeverUndone({}, newer).library, newer);
}

// ---- end to end merge into a target with data of its own
{
  const state = {
    store: {
      "watch-later/library.json": JSON.stringify({ live: true, syncedAt: "2026-12-20T00:00:00.000Z", videos: [v(A, 3), v(B, 40)] }),
      // Target: B is done, and A was marked done earlier but un-done on 12-20 (no longer listed).
      "watch-later/done.json": JSON.stringify(list([{ id: B, doneAt: "2026-12-10T00:00:00.000Z" }], "2026-12-20T00:00:00.000Z")),
      "watch-later/queue.json": JSON.stringify(list([{ id: C, queuedAt: null }], "2026-12-25T00:00:00.000Z")),
      // downloaded.json missing in the target
    },
    puts: [],
  };
  const backend = createMemoryBackend(state);
  const sources = {
    library: { live: true, syncedAt: "2026-12-01T00:00:00.000Z", videos: [v(A, 96), v(C, 20)] },
    done: list(
      [
        { id: A, doneAt: "2026-12-05T00:00:00.000Z" },
        { id: D, doneAt: "2026-12-06T00:00:00.000Z" },
      ],
      "2026-12-06T00:00:00.000Z",
    ),
    queue: list([{ id: D, queuedAt: null }], "2026-12-01T00:00:00.000Z"),
    downloaded: list([{ id: C, downloadedAt: "2026-12-01T00:00:00.000Z" }], "2026-12-01T00:00:00.000Z"),
  };

  const before = JSON.stringify(state.store);
  const dry = await runImport({ backend, sources, dryRun: true, init: true });
  assert.equal(JSON.stringify(state.store), before, "--dry-run writes nothing");
  assert.equal(state.puts.length, 0);
  assert.equal(dry.library.dryRun, true);
  assert.equal(dry.downloaded.action, "create");

  const results = await runImport({ backend, sources, init: true });
  const library = JSON.parse(state.store["watch-later/library.json"]);
  const m = byId(library);
  assert.ok(isDoneVideo(m[A]), "A reached 96% in the Blob copy: stays Done after import");
  assert.equal(m[B].watchedPct, 40);
  assert.ok(m[C]);
  assert.equal(library.syncedAt, "2026-12-20T00:00:00.000Z", "the newer target is primary");

  const done = JSON.parse(state.store["watch-later/done.json"]);
  assert.deepEqual(ids(done).sort(), [A, B, D], "done.json is a union by id");
  assert.deepEqual(
    results.done.possiblyUndone,
    [A, D],
    "done before the newer target copy was written and missing from it: reported (and kept Done)",
  );

  const queue = JSON.parse(state.store["watch-later/queue.json"]);
  assert.deepEqual(ids(queue), [C], "the target queue changed after the Blob copy: kept, not unioned");
  assert.deepEqual(results.queue.skipped, [D]);
  assert.deepEqual(ids(JSON.parse(state.store["watch-later/downloaded.json"])), [C], "missing target file is created");

  // a second run changes nothing
  state.puts.length = 0;
  await runImport({ backend, sources, init: true });
  assert.equal(state.puts.length, 0, "re-running the import is a no-op");
}

// ---- done.json: report ids that look un-Done in the newer copy, but keep them Done
{
  const state = {
    store: {
      "watch-later/done.json": JSON.stringify(list([{ id: B, doneAt: "2026-12-10T00:00:00.000Z" }], "2026-12-20T00:00:00.000Z")),
    },
    puts: [],
  };
  const results = await runImport({
    backend: createMemoryBackend(state),
    sources: { done: list([{ id: A, doneAt: "2026-12-05T00:00:00.000Z" }, { id: B, doneAt: "2026-12-10T00:00:00.000Z" }], "2026-12-10T00:00:00.000Z") },
  });
  assert.deepEqual(results.done.possiblyUndone, [A], "A was done before the newer copy was written and is missing there");
  assert.deepEqual(ids(JSON.parse(state.store["watch-later/done.json"])).sort(), [A, B], "reported, not auto-resolved");
}

// ---- queue union when the target did not change since the Blob copy; --init; replace mode
{
  const state = { store: { "watch-later/queue.json": JSON.stringify(list([{ id: A, queuedAt: null }], "2026-11-01T00:00:00.000Z")) }, puts: [] };
  const backend = createMemoryBackend(state);
  const results = await runImport({ backend, sources: { queue: list([{ id: B, queuedAt: null }, { id: A, queuedAt: null }], "2026-12-01T00:00:00.000Z") }, init: true });
  assert.deepEqual(ids(JSON.parse(state.store["watch-later/queue.json"])), [A, B]);
  assert.deepEqual(results.queue.added, [B]);
  assert.equal(results.library.action, "create-empty");
  assert.equal(state.store["watch-later/library.json"], "{}\n", "--init creates a placeholder library");
  assert.deepEqual(JSON.parse(state.store["watch-later/done.json"]).items, []);

  await runImport({ backend, sources: { queue: list([{ id: C, queuedAt: null }], "2026-12-02T00:00:00.000Z") }, mode: "replace" });
  assert.deepEqual(ids(JSON.parse(state.store["watch-later/queue.json"])), [C], "replace is a straight copy");
}

// ---- GitHub-style 404 on the target: only --init creates; other read errors abort
{
  const writes = [];
  const backend404 = {
    async read() {
      throw new ReadError("not found", 404);
    },
    async write(path, text, sha) {
      writes.push({ path, sha });
      return { sha: "new" };
    },
  };
  await assert.rejects(
    () => runImport({ backend: backend404, sources: { done: list([{ id: A, doneAt: null }], null) } }),
    /target file\(s\) not found: watch-later\/done\.json.*--init/,
  );
  assert.equal(writes.length, 0, "a missing target (wrong prefix?) creates nothing without --init");
  await runImport({ backend: backend404, sources: { done: list([{ id: A, doneAt: null }], null) }, init: true });
  assert.ok(writes.some((w) => w.path === "watch-later/done.json" && w.sha === null), "--init creates the missing files");

  const backend500 = { ...backend404, read: async () => { throw new ReadError("GitHub read failed (HTTP 500)", 500); } };
  writes.length = 0;
  await assert.rejects(() => runImport({ backend: backend500, sources: { done: list([], null) } }), /HTTP 500/);
  assert.equal(writes.length, 0);

  await assert.rejects(
    () => runImport({ backend: createMemoryBackend({ store: { "watch-later/done.json": "[]" } }), sources: { done: list([], null) } }),
    /no items array/,
    "a target with a bad shape is never overwritten by a merge",
  );
}

// ---- Blob source: private GETs with the bearer token, read-only; a suspended store aborts before any write
{
  const token = "vercel_blob_rw_StoreId123_secretsecret";
  const calls = [];
  const blob = {
    "watch-later/library.json": JSON.stringify({ live: true, videos: [v(A, 1)] }),
    "watch-later/done.json": JSON.stringify(list([{ id: A, doneAt: null }], null)),
  };
  const sources = await readBlobSources({
    token,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const path = new URL(url).pathname.slice(1);
      return blob[path] ? new Response(blob[path], { status: 200 }) : new Response("", { status: 404 });
    },
  });
  assert.equal(calls.length, 4);
  assert.ok(calls.every((c) => c.init.method === "GET"), "Blob is only read");
  assert.equal(calls[0].url, "https://StoreId123.private.blob.vercel-storage.com/watch-later/library.json?cache=0");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${token}`);
  assert.equal(sources.library.videos[0].id, A);
  assert.equal(sources.queue, null, "a missing blob is no source");

  await assert.rejects(
    () => readBlobSources({ token, fetchImpl: async () => new Response("Forbidden", { status: 403 }) }),
    /HTTP 403: store still suspended/,
  );
}

// ---- local files, including the browser offline-cache shape { library, cachedAt }
{
  const dir = await mkdtemp(join(tmpdir(), "wl-import-"));
  try {
    await writeFile(join(dir, "library.json"), JSON.stringify({ library: { live: true, videos: [v(B, 97)] }, cachedAt: "2026-12-01T00:00:00.000Z" }));
    await writeFile(join(dir, "queue.json"), JSON.stringify(list([{ id: B, queuedAt: null }], null)));
    const sources = await readFileSources({ dir });
    assert.equal(sources.library.videos[0].id, B, "offline cache wrapper is unwrapped");
    assert.deepEqual(ids(sources.queue), [B]);
    assert.equal(sources.done, null);
    await writeFile(join(dir, "done.json"), JSON.stringify({ nope: true }));
    await assert.rejects(() => readFileSources({ dir }), /done source has no items array/);
    await assert.rejects(() => readFileSources({ files: { queue: join(dir, "missing.json") } }), /could not read/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---- --mode replace refuses a newer target unless --force
{
  const mk = () => ({
    store: {
      "watch-later/library.json": JSON.stringify({ live: true, syncedAt: "2026-12-20T00:00:00.000Z", videos: [v(A, 99)] }),
      "watch-later/done.json": JSON.stringify(list([{ id: A, doneAt: "2026-12-10T00:00:00.000Z" }], "2026-12-20T00:00:00.000Z")),
    },
    puts: [],
  });
  const older = {
    library: { live: true, syncedAt: "2026-11-01T00:00:00.000Z", videos: [v(A, 5)] },
    done: list([], "2026-11-01T00:00:00.000Z"),
  };
  const state = mk();
  const refused = await runImport({ backend: createMemoryBackend(state), sources: older, mode: "replace" });
  assert.equal(state.puts.length, 0, "replace never overwrites a newer target");
  assert.equal(refused.library.refused, true);
  assert.equal(refused.done.refused, true);
  assert.ok(isDoneVideo(JSON.parse(state.store["watch-later/library.json"]).videos[0]));
  await runImport({ backend: createMemoryBackend(state), sources: older, mode: "replace", force: true });
  assert.equal(JSON.parse(state.store["watch-later/library.json"]).videos[0].watchedPct, 5, "--force overwrites");
  const state2 = mk();
  await runImport({
    backend: createMemoryBackend(state2),
    sources: { library: { live: true, syncedAt: "2026-12-30T00:00:00.000Z", videos: [v(B, 1)] } },
    mode: "replace",
  });
  assert.equal(JSON.parse(state2.store["watch-later/library.json"]).videos[0].id, B, "an older target is replaced without --force");
}

// ---- merge: older-only videos are appended as dropped when the target is newer
{
  const target = { live: true, count: 1, syncedAt: "2026-12-20T00:00:00.000Z", videos: [v(B, 10)] };
  const incoming = {
    live: true,
    count: 3,
    syncedAt: "2026-11-01T00:00:00.000Z",
    videos: [v(A, 98), v(C, 20), v(D, 30, { droppedAt: "2026-10-01T00:00:00.000Z" })],
  };
  const { library, report } = mergeLibrariesNeverUndone(target, incoming);
  const m = byId(library);
  assert.equal(m[C].droppedAt, target.syncedAt, "older-only video comes in dropped, not active");
  assert.deepEqual(report.appendedAsDropped, [C]);
  assert.ok(isDoneVideo(m[A]), "never un-Done");
  assert.equal(m[A].droppedAt, null, "a Done video is not dropped");
  assert.equal(m[D].droppedAt, "2026-10-01T00:00:00.000Z", "an existing drop stamp is kept");
  const back = mergeLibrariesNeverUndone(incoming, target);
  assert.equal(byId(back.library)[B].droppedAt, null, "incoming newer: target-only videos are untouched");
}

console.log("import: library merge never un-Dones, done.json union with un-Done report, queue/downloaded union unless target changed, dry run, init, Blob read-only, offline-cache files");
