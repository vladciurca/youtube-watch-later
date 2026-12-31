import "./test-env.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mergeWatchLaterLibrary, normalizeMarkFailedIds } from "../api/_lib/merge.mjs";
import {
  applyDoneOp,
  applyDoneOverrides,
  doneIds,
  emptyDone,
  normalizeDone,
} from "../api/_lib/done.mjs";
import { applyQueueOp, emptyQueue, queueIds } from "../api/_lib/queue.mjs";
import {
  loadDone,
  loadQueue,
  pruneQueueForLibrary,
  saveDone,
  saveLiveLibrary,
  saveQueue,
} from "../api/_lib/store.mjs";
import { createMemoryBackend } from "../api/_lib/storage-backend.mjs";

const A = "aaaaaaaaaaa";
const B = "bbbbbbbbbbb";
const C = "ccccccccccc";
const T = "2026-10-26T10:00:00.000Z";

let d = emptyDone();
d = applyDoneOp(d, { type: "done", id: A }, T);
d = applyDoneOp(d, { type: "done", id: A }, T);
d = applyDoneOp(d, { type: "done", id: B }, T);
assert.deepEqual(doneIds(d), [A, B]);
assert.equal(d.items[0].doneAt, T);
assert.deepEqual(doneIds(applyDoneOp(d, { type: "done", id: "bad" }, T)), [A, B]);
assert.deepEqual(doneIds(applyDoneOp(d, { type: "undone", id: A }, T)), [B]);
assert.deepEqual(doneIds(applyDoneOp(d, { type: "undone", id: C }, T)), [A, B]);
assert.deepEqual(doneIds(normalizeDone({ items: [A, { id: A }, { id: "x" }, B] })), [A, B]);

const videos = [
  { id: A, remainingSec: 500, watchedPct: 40, status: "Partially watched" },
  { id: B, remainingSec: 0, watchedPct: 100, status: "Done" },
  { id: C, remainingSec: 90, watchedPct: 80, status: "Partially watched" },
];
const eff = applyDoneOverrides(videos, d);
assert.equal(eff[0].remainingSec, 0);
assert.equal(eff[0].watchedPct, 100);
assert.equal(eff[0].markedDone, true);
assert.equal(eff[2].remainingSec, 90, "others untouched");
assert.equal(applyDoneOverrides(videos, emptyDone()), videos);

// a sync resets progress to what YouTube says; the override still wins
const synced = mergeWatchLaterLibrary(
  [{ id: A, title: "A", author: "x", durationSec: 600, watchedPct: 40, droppedAt: null, savedRank: 0 }],
  [{ id: A, title: "A", author: "x", durationSec: 600, watchedPct: 12 }],
  T,
  {},
).library.videos;
assert.equal(synced[0].watchedPct, 12);
assert.equal(applyDoneOverrides(synced, d)[0].remainingSec, 0, "Done survives a sync");
assert.ok(!("markedDone" in synced[0]), "sync never writes Done into the library");

function memorySdk() {
  // In-memory storage backend (same read/write-with-sha contract as GitHub).
  const state = { store: {}, puts: [] };
  return Object.assign(createMemoryBackend(state), {
    puts: state.puts,
    files: { get: (path) => state.store[path], has: (path) => path in state.store },
  });
}

process.env.VERCEL = "1"; // a deployment without GitHub config: storage must fail loudly
await assert.rejects(() => loadDone(), /GITHUB_DATA_TOKEN/);
delete process.env.VERCEL;
const sdk = memorySdk();
assert.deepEqual(doneIds(await loadDone(sdk)), []);
await saveDone(d, sdk);
assert.deepEqual(doneIds(await loadDone(sdk)), [A, B]);
assert.ok(sdk.files.has("watch-later/done.json"));

// library sync writes only library.json
const before = sdk.files.get("watch-later/done.json");
await saveLiveLibrary({ videos: synced }, sdk);
assert.equal(sdk.files.get("watch-later/done.json"), before);

// post-sync prune takes marked-done videos off the queue; others (incl. Dropped) stay
let q = emptyQueue();
for (const id of [A, B, C]) q = applyQueueOp(q, { type: "add", id }, T);
await saveQueue(q, sdk);
const libraryVideos = [
  { id: A, watchedPct: 40, remainingSec: 500, droppedAt: null },
  { id: B, watchedPct: 60, remainingSec: 100, droppedAt: null },
  { id: C, watchedPct: 94, remainingSec: 90, droppedAt: T },
];
const pruned = await pruneQueueForLibrary(libraryVideos, sdk);
assert.deepEqual(pruned.removed.sort(), [A, B]);
assert.deepEqual(queueIds(await loadQueue(sdk)), [C]);

// ---- shared 95% threshold: boundaries, missing data, edge cases
{
  const { DONE_THRESHOLD_PCT, isDonePct, isDoneVideo } = await import("../api/_lib/threshold.mjs");
  const { statusFromWatchedPct, remainingSecFrom } = await import("../api/_lib/progress.mjs");
  const { isDoneVideo: queueIsDone, pruneDoneFromQueue } = await import("../api/_lib/queue.mjs");
  assert.equal(DONE_THRESHOLD_PCT, 95);
  assert.equal(queueIsDone, isDoneVideo, "queue uses the shared check");
  for (const [pct, done, status] of [
    [94, false, "Almost finished"],
    [94.9, false, "Almost finished"],
    [95, true, "Done"],
    [99, true, "Done"],
    [100, true, "Done"],
    [0, false, "Not started"],
  ]) {
    assert.equal(isDonePct(pct), done, `isDonePct(${pct})`);
    assert.equal(isDoneVideo({ watchedPct: pct }), done);
    assert.equal(statusFromWatchedPct(pct), status);
  }
  // missing / null / junk watchedPct is never Done
  for (const bad of [undefined, null, NaN, "", "99", Infinity]) {
    assert.equal(isDonePct(bad), false, `isDonePct(${String(bad)})`);
  }
  assert.equal(isDoneVideo({}), false);
  assert.equal(isDoneVideo(null), false);
  assert.equal(isDoneVideo({ watchedPct: null, remainingSec: 0 }), false);
  // unknown duration (0s) no longer makes an unwatched video Done
  assert.equal(remainingSecFrom(0, 30), 0);
  assert.equal(isDoneVideo({ watchedPct: 30, durationSec: 0, remainingSec: 0 }), false);
  // 95-99% leave the queue; 94 stays; Dropped stays
  const vids = [94, 95, 99, 100].map((pct, i) => ({
    id: "abcdefghij" + "wxyz"[i],
    watchedPct: pct,
    droppedAt: i === 0 ? T : null,
  }));
  const pr = pruneDoneFromQueue({ items: vids.map((v) => ({ id: v.id })) }, vids, T);
  assert.deepEqual(pr.removed, vids.slice(1).map((v) => v.id));
  assert.deepEqual(pr.queue.items.map((i) => i.id), [vids[0].id]);
  // manual Done still works below the threshold and carries the Done status
  const manual = applyDoneOverrides([{ id: A, watchedPct: 40, status: "Barely started" }], { items: [{ id: A }] });
  assert.equal(manual[0].status, "Done");
  assert.equal(manual[0].markedDone, true);
  assert.equal(isDoneVideo(manual[0]), true);
  // a sync that leaves a video at 96% keeps it Done by progress; a later 50%
  // scrape must not un-Done it (accidental reopen on YouTube).
  const at96 = mergeWatchLaterLibrary([], [{ id: B, title: "B", author: "x", durationSec: 600, watchedPct: 96 }], T, {}).library.videos;
  assert.equal(at96[0].status, "Done");
  assert.equal(isDoneVideo(at96[0]), true);
  const at50 = mergeWatchLaterLibrary(at96, [{ id: B, title: "B", author: "x", durationSec: 600, watchedPct: 50 }], T, {}).library.videos;
  assert.equal(at50[0].watchedPct, 96);
  assert.equal(isDoneVideo(at50[0]), true, "sticky Done survives a YouTube reset");
  assert.equal(at50[0].needsYouTubeMarkWatched, true);
  assert.equal(isDoneVideo(applyDoneOverrides(at50, { items: [{ id: B }] })[0]), true, "manual override survives");
  const at100 = mergeWatchLaterLibrary(at50, [{ id: B, title: "B", author: "x", durationSec: 600, watchedPct: 100 }], T, {}).library.videos;
  assert.equal(at100[0].watchedPct, 100);
  assert.ok(!("needsYouTubeMarkWatched" in at100[0]), "flag clears once YouTube is at 95%+ again");
  // Below the threshold, progress still follows the scrape.
  const mid = mergeWatchLaterLibrary(
    [{ id: A, title: "A", author: "x", durationSec: 600, watchedPct: 40, droppedAt: null }],
    [{ id: A, title: "A", author: "x", durationSec: 600, watchedPct: 12 }],
    T,
    {},
  ).library.videos;
  assert.equal(mid[0].watchedPct, 12);
  assert.ok(!("needsYouTubeMarkWatched" in mid[0]));
}

// youtubeMarkFailed flag
{
  const mk = (pct, extra = {}) => ({ id: A, title: "A", author: "x", durationSec: 600, watchedPct: pct, ...extra });
  const merge = (prev, scrapedPct, options) =>
    mergeWatchLaterLibrary(prev, [mk(scrapedPct)], T, options).library.videos[0];
  const failed = [A];
  const doneSet = new Set([A]);
  // manual Done + scraped 10 + failed -> flag set
  assert.equal(merge([mk(10)], 10, { youtubeMarkFailedIds: failed, doneIds: doneSet }).youtubeMarkFailed, true);
  // scraped 96 -> cleared
  assert.ok(!("youtubeMarkFailed" in merge([mk(10, { youtubeMarkFailed: true })], 96, { youtubeMarkFailedIds: failed, doneIds: doneSet })));
  // undone (not in doneIds) -> cleared
  assert.ok(!("youtubeMarkFailed" in merge([mk(10, { youtubeMarkFailed: true })], 10, { youtubeMarkFailedIds: failed, doneIds: new Set() })));
  // sticky auto-Done (prev 97, scraped 10, not in doneIds) + failed -> set
  assert.equal(merge([mk(97)], 10, { youtubeMarkFailedIds: failed, doneIds: new Set() }).youtubeMarkFailed, true);
  // field absent: previous flag kept while Done and < 95, cleared at >= 95
  assert.equal(merge([mk(10, { youtubeMarkFailed: true })], 10, { doneIds: doneSet }).youtubeMarkFailed, true);
  assert.ok(!("youtubeMarkFailed" in merge([mk(10, { youtubeMarkFailed: true })], 97, { doneIds: doneSet })));
  // doneIds undefined: no clearing on the "not Done" rule (sticky Done keeps it Done)
  assert.equal(merge([mk(97)], 10, { youtubeMarkFailedIds: failed }).youtubeMarkFailed, true);
  assert.ok(!("youtubeMarkFailed" in merge([mk(10)], 10, { youtubeMarkFailedIds: failed })), "not Done at all (no doneIds, not sticky): no flag");
  // unknown id in the list is ignored
  assert.ok(!("youtubeMarkFailed" in merge([mk(10)], 10, { youtubeMarkFailedIds: ["zzzzzzzzzzz"], doneIds: doneSet })));
  // normalizeMarkFailedIds
  assert.deepEqual(normalizeMarkFailedIds([A, A, "bad", 5, null, B]), [A, B]);
  assert.deepEqual(normalizeMarkFailedIds("nope"), []);
  const many = Array.from({ length: 6000 }, (_, i) => `m${String(i).padStart(10, "0")}`);
  assert.equal(normalizeMarkFailedIds(many).length, 5000);
}

// API handler guards
const { default: handler } = await import("../api/done.js");
function call(method, { headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const listeners = {};
    const req = {
      method,
      headers,
      on(event, fn) {
        listeners[event] = fn;
        if (event === "end") {
          queueMicrotask(() => {
            if (body !== undefined) listeners.data?.(Buffer.from(JSON.stringify(body)));
            listeners.end();
          });
        }
        return req;
      },
      destroy() {},
    };
    const res = {
      statusCode: 200,
      setHeader() {},
      end(payload) {
        resolve({ status: this.statusCode, body: payload ? JSON.parse(payload) : null });
      },
    };
    handler(req, res);
  });
}
process.env.VERCEL = "1"; // a deployment without GitHub config: storage must fail loudly
assert.equal((await call("GET")).status, 503);
assert.equal((await call("PUT")).status, 405);
assert.equal(
  (await call("POST", { headers: { host: "a.example", origin: "https://evil.example" }, body: { op: { type: "done", id: A } } })).status,
  403,
);
assert.equal((await call("POST", { body: { op: { type: "nope", id: A } } })).status, 400);
assert.equal((await call("POST", { body: { op: { type: "done", id: "bad" } } })).status, 400);

// UI wiring
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
assert.match(read("../src/components/VideoRow.tsx"), /Mark not done/);
assert.match(read("../src/components/QueueList.tsx"), /touchstart/);
assert.match(read("../src/components/QueueList.tsx"), /passive: false/);
assert.match(read("../src/index.css"), /touch-action: none/);

console.log("done tests: mark/undo, override survives sync, sync leaves done blob alone, queue pruned, API guards, touch handle wiring ok");
