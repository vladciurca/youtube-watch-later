import "./test-env.mjs";
import assert from "node:assert/strict";
import {
  BACKOFF_BUDGET_MS,
  BACKOFF_CAP_MS,
  MAX_WRITE_ATTEMPTS,
  StorageConflictError,
  __setStoreBackendForTests,
  conflictBackoffMs,
  saveDone,
} from "../api/_lib/store.mjs";
import { ConflictError, ReadError, createMemoryBackend } from "../api/_lib/storage-backend.mjs";

const A = "aaaaaaaaaaa";
const B = "bbbbbbbbbbb";
const Y = "yyyyyyyyyyy";
const T = "2026-12-01T00:00:00.000Z";
const doc = (ids, key = "doneAt") => JSON.stringify({ version: 1, updatedAt: T, items: ids.map((id) => ({ id, [key]: T })) });
const noSleep = async () => {};

function call(handler, method, { headers = {}, body } = {}) {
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
            listeners.end?.();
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

const library = {
  live: true,
  syncedAt: T,
  videos: [A, B, Y].map((id) => ({ id, title: id, author: "c", durationSec: 600, watchedPct: 10, droppedAt: null, savedRank: 0 })),
};
const fresh = (extra = {}) => ({
  store: {
    "watch-later/library.json": JSON.stringify(library),
    "watch-later/done.json": doc([]),
    "watch-later/queue.json": doc([], "queuedAt"),
    "watch-later/downloaded.json": doc([], "downloadedAt"),
    ...extra,
  },
  puts: [],
});

// ---- 1. handlers answer with the stored document (includes a concurrent writer's change)
{
  const { default: doneHandler } = await import("../api/done.js");
  const { default: queueHandler } = await import("../api/queue.js");
  const { default: downloadedHandler } = await import("../api/downloaded.js");
  const cases = [
    ["done", doneHandler, "watch-later/done.json", { type: "done", id: A }, "doneAt"],
    ["queue", queueHandler, "watch-later/queue.json", { type: "add", id: A }, "queuedAt"],
    ["downloaded", downloadedHandler, "watch-later/downloaded.json", { type: "downloaded", id: A }, "downloadedAt"],
  ];
  for (const [name, handler, path, op, key] of cases) {
    const state = fresh();
    let injected = false;
    __setStoreBackendForTests(
      createMemoryBackend(state, {
        beforeWrite: async (p) => {
          if (p === path && !injected) {
            injected = true; // another device writes Y between this request's load and save
            state.store[path] = doc([Y], key);
          }
        },
      }),
      { sleep: noSleep },
    );
    const res = await call(handler, "POST", { body: { op } });
    assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.body)}`);
    assert.ok(injected, `${name}: the concurrent write happened`);
    const stored = JSON.parse(state.store[path]).items.map((i) => i.id).sort();
    assert.deepEqual(stored, [A, Y].sort(), `${name}: store holds both changes`);
    assert.deepEqual([...res.body.ids].sort(), [A, Y].sort(), `${name}: response is the stored document`);
  }
  __setStoreBackendForTests(null);
}

// ---- 2. exponential backoff within a bounded budget
{
  assert.equal(conflictBackoffMs(0, 0), 250);
  assert.equal(conflictBackoffMs(1, 0), 500);
  assert.equal(conflictBackoffMs(2, 0), 1000);
  assert.equal(conflictBackoffMs(3, 0), 2000);
  assert.equal(conflictBackoffMs(10, 0.99), BACKOFF_CAP_MS, "capped");
  assert.ok(conflictBackoffMs(0, 0.99) > 250 && conflictBackoffMs(0, 0.99) < 500, "jitter on top");

  // always conflicting: bounded attempts, growing pauses, no pause after the last attempt, clean 503
  const state = fresh();
  let writes = 0;
  const base = createMemoryBackend(state);
  const backend = {
    read: base.read,
    write: async () => {
      writes++;
      throw new ConflictError("lag");
    },
  };
  const pauses = [];
  __setStoreBackendForTests(backend, { sleep: async (ms) => pauses.push(ms) });
  await assert.rejects(
    () => saveDone({ version: 1, updatedAt: T, items: [{ id: A, doneAt: T }] }),
    (e) => e instanceof StorageConflictError,
  );
  assert.equal(writes, MAX_WRITE_ATTEMPTS);
  assert.equal(pauses.length, MAX_WRITE_ATTEMPTS - 1);
  assert.ok(pauses.every((ms, i) => i === 0 || ms > pauses[i - 1]), `increasing: ${pauses}`);
  assert.ok(pauses.every((ms) => ms <= BACKOFF_CAP_MS));
  assert.ok(pauses.reduce((a, b) => a + b, 0) <= BACKOFF_BUDGET_MS);
  assert.ok(pauses.reduce((a, b) => a + b, 0) >= 3750, "rides out ~4 s of lag");

  // lag that clears on the last attempt still succeeds
  let n = 0;
  __setStoreBackendForTests(
    {
      read: base.read,
      write: async (...args) => {
        if (++n < MAX_WRITE_ATTEMPTS) throw new ConflictError("lag");
        return base.write(...args);
      },
    },
    { sleep: noSleep },
  );
  const ok = await saveDone({ version: 1, updatedAt: T, items: [{ id: B, doneAt: T }] });
  assert.equal(ok.skipped, undefined);
  __setStoreBackendForTests(null);
}

// ---- 7. a sync fails when done.json cannot be read; nothing is written
{
  const { default: syncHandler } = await import("../api/sync.js");
  process.env.SYNC_SECRET = "s";
  const state = fresh();
  const base = createMemoryBackend(state);
  __setStoreBackendForTests(
    {
      read: async (path) => {
        if (path === "watch-later/done.json") throw new ReadError("GitHub read failed (HTTP 403: rate limit)", 403);
        return base.read(path);
      },
      write: base.write,
    },
    { sleep: noSleep },
  );
  const res = await call(syncHandler, "POST", {
    headers: { "x-sync-secret": "s" },
    body: { videos: [{ id: A, title: "A", author: "c", durationSec: 600, watchedPct: 50, savedRank: 0 }] },
  });
  assert.equal(res.status, 500);
  assert.match(res.body.error, /rate limit/);
  assert.equal(state.puts.length, 0, "no sync write without the Done overrides");
  // and it still works when done.json is readable
  __setStoreBackendForTests(createMemoryBackend(fresh()), { sleep: noSleep });
  const ok = await call(syncHandler, "POST", {
    headers: { "x-sync-secret": "s" },
    body: { videos: [{ id: A, title: "A", author: "c", durationSec: 600, watchedPct: 50, savedRank: 0 }] },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  delete process.env.SYNC_SECRET;
  __setStoreBackendForTests(null);
}

console.log("review fixes: handlers return stored document after a concurrent write, exponential bounded backoff, sync fails on unreadable done.json");
