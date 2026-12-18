import assert from "node:assert/strict";
import { register } from "node:module";

await register("./blob-stub-hooks.mjs", import.meta.url);

const { default: libraryHandler } = await import("../api/library.js");
const { default: queueHandler } = await import("../api/queue.js");
const { default: downloadedHandler } = await import("../api/downloaded.js");
const { default: syncHandler } = await import("../api/sync.js");

const DONE = "bcdefghijkl";
const SECRET = "test-sync-secret";
const syncedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();

const library = {
  count: 1,
  source: "YouTube Watch Later sync",
  syncedAt,
  live: true,
  partial: false,
  videos: [
    {
      id: DONE,
      title: "Done video",
      author: "Channel",
      duration: "10:00",
      durationSec: 600,
      watchedPct: 96,
      status: "Done",
      techBusiness: false,
      category: "other",
      t: 576,
      url: `https://www.youtube.com/watch?v=${DONE}`,
      remainingSec: 24,
      droppedAt: null,
      savedRank: 0,
      publishedAt: "2026-11-01T00:00:00.000Z",
      publishedLabel: "4 weeks ago",
    },
  ],
};

const queue = {
  version: 1,
  updatedAt: syncedAt,
  items: [{ id: DONE, queuedAt: syncedAt }],
};
const downloaded = {
  version: 1,
  updatedAt: syncedAt,
  items: [{ id: DONE, downloadedAt: syncedAt }],
};
const done = { version: 1, updatedAt: syncedAt, items: [] };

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
            if (body !== undefined) listeners.data?.(Buffer.from(body));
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
        resolve({
          status: this.statusCode,
          body: payload ? JSON.parse(payload) : null,
        });
      },
    };
    handler(req, res);
  });
}

const previousSecret = process.env.SYNC_SECRET;
const previousToken = process.env.BLOB_READ_WRITE_TOKEN;
process.env.SYNC_SECRET = SECRET;
process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_test_token_not_real";
globalThis.__wlBlob = {
  store: {
    "watch-later/library.json": JSON.stringify(library),
    "watch-later/queue.json": JSON.stringify(queue),
    "watch-later/downloaded.json": JSON.stringify(downloaded),
    "watch-later/done.json": JSON.stringify(done),
  },
  puts: [],
  lists: [],
};

try {
  const live = await call(libraryHandler, "GET");
  assert.equal(live.status, 200);
  assert.equal(live.body.videos[0].id, DONE);
  assert.equal(globalThis.__wlBlob.lists.length, 0, "library get must not list");
  assert.equal(globalThis.__wlBlob.puts.length, 0, "library get must not put");

  const queued = await call(queueHandler, "GET");
  assert.equal(queued.status, 200);
  assert.deepEqual(queued.body.ids, [DONE], "GET queue is read-only and still returns stored ids");
  assert.equal(globalThis.__wlBlob.puts.length, 0, "GET queue must not put, even to prune Done");
  assert.equal(globalThis.__wlBlob.lists.length, 0, "GET queue must not list");

  const marks = await call(downloadedHandler, "GET");
  assert.equal(marks.status, 200);
  assert.deepEqual(marks.body.ids, [DONE]);
  assert.equal(globalThis.__wlBlob.puts.length, 0, "GET downloaded must not put");
  assert.equal(globalThis.__wlBlob.lists.length, 0, "GET downloaded must not list");

  delete globalThis.__wlBlob.store["watch-later/library.json"];
  const missingLibrary = await call(libraryHandler, "GET");
  assert.equal(missingLibrary.status, 404);
  assert.equal(globalThis.__wlBlob.lists.length, 1, "a missing library may list once to recover a suffix blob");
  assert.equal(globalThis.__wlBlob.puts.length, 0);
  const listsBeforeQueue = globalThis.__wlBlob.lists.length;
  await call(queueHandler, "GET");
  await call(downloadedHandler, "GET");
  assert.equal(
    globalThis.__wlBlob.lists.length,
    listsBeforeQueue,
    "queue and downloaded reads must not list when the library object is missing",
  );
  assert.equal(globalThis.__wlBlob.puts.length, 0);

  const unfinished = {
    ...library,
    videos: [
      {
        ...library.videos[0],
        watchedPct: 10,
        status: "Barely started",
        t: 60,
        remainingSec: 540,
      },
    ],
  };
  globalThis.__wlBlob.store["watch-later/library.json"] = JSON.stringify(unfinished);
  globalThis.__wlBlob.lists = [];
  globalThis.__wlBlob.puts = [];

  const scrape = {
    videos: [
      {
        id: DONE,
        title: "Done video",
        author: "Channel",
        duration: "10:00",
        durationSec: 600,
        watchedPct: 10,
        publishedLabel: "4 weeks ago",
        publishedAt: new Date().toISOString(),
      },
    ],
    statedCount: 1,
    paginationExhausted: true,
  };
  const first = await call(syncHandler, "POST", {
    headers: { "x-sync-secret": SECRET },
    body: JSON.stringify(scrape),
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.partial, false);
  assert.equal(
    globalThis.__wlBlob.puts.length,
    0,
    `unchanged progress must not put, puts=${JSON.stringify(globalThis.__wlBlob.puts)}`,
  );
  assert.equal(globalThis.__wlBlob.lists.length, 0);
  assert.equal(
    JSON.parse(globalThis.__wlBlob.store["watch-later/library.json"]).videos[0].publishedAt,
    "2026-11-01T00:00:00.000Z",
    "a drifted timestamp for the same label is not stored",
  );

  const second = await call(syncHandler, "POST", {
    headers: { "x-sync-secret": SECRET },
    body: JSON.stringify(scrape),
  });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(globalThis.__wlBlob.puts.length, 0, "repeat sync of the same scrape must not put");
  assert.equal(globalThis.__wlBlob.lists.length, 0);

  const moved = await call(syncHandler, "POST", {
    headers: { "x-sync-secret": SECRET },
    body: JSON.stringify({
      ...scrape,
      videos: [{ ...scrape.videos[0], watchedPct: 40 }],
    }),
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(globalThis.__wlBlob.puts, ["watch-later/library.json"]);
  assert.equal(
    JSON.parse(globalThis.__wlBlob.store["watch-later/library.json"]).videos[0].watchedPct,
    40,
  );
  assert.equal(globalThis.__wlBlob.lists.length, 0);

  const finished = await call(syncHandler, "POST", {
    headers: { "x-sync-secret": SECRET },
    body: JSON.stringify({
      ...scrape,
      videos: [{ ...scrape.videos[0], watchedPct: 96 }],
    }),
  });
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  assert.ok(globalThis.__wlBlob.puts.includes("watch-later/library.json"));
  assert.ok(
    globalThis.__wlBlob.puts.includes("watch-later/queue.json"),
    "crossing Done still removes the video from the queue",
  );
  assert.ok(globalThis.__wlBlob.puts.includes("watch-later/downloaded.json"));
  assert.deepEqual(
    JSON.parse(globalThis.__wlBlob.store["watch-later/queue.json"]).items,
    [],
  );

  // youtubeMarkFailed flag: stored only when true, so repeating the same list
  // is not a content change, and the done list is still read exactly once.
  globalThis.__wlBlob.store["watch-later/done.json"] = JSON.stringify({
    version: 1,
    updatedAt: syncedAt,
    items: [{ id: DONE, doneAt: syncedAt }],
  });
  const stuck = { ...scrape, videos: [{ ...scrape.videos[0], watchedPct: 10 }] };
  const libraryPuts = () =>
    globalThis.__wlBlob.puts.filter((key) => key === "watch-later/library.json").length;
  const doneGets = () => globalThis.__wlBlob.gets?.filter((key) => key === "watch-later/done.json").length;
  const post = (extra) =>
    call(syncHandler, "POST", {
      headers: { "x-sync-secret": SECRET },
      body: JSON.stringify({ ...stuck, ...extra }),
    });
  await post({}); // settle on the sticky state first
  globalThis.__wlBlob.puts = [];
  const flagged = await post({ youtubeMarkFailedIds: [DONE] });
  assert.equal(flagged.status, 200, JSON.stringify(flagged.body));
  assert.equal(libraryPuts(), 1, "changing a flag does exactly one library PUT");
  assert.equal(
    JSON.parse(globalThis.__wlBlob.store["watch-later/library.json"]).videos[0].youtubeMarkFailed,
    true,
  );
  globalThis.__wlBlob.puts = [];
  await post({ youtubeMarkFailedIds: [DONE] });
  assert.equal(libraryPuts(), 0, "the same failed list does no library PUT");
  await post({});
  assert.equal(libraryPuts(), 0, "an older extension (no field) keeps the flag without a PUT");
  await post({ youtubeMarkFailedIds: [] });
  assert.equal(libraryPuts(), 1, "an empty list clears the flag with one PUT");
  assert.equal(
    "youtubeMarkFailed" in JSON.parse(globalThis.__wlBlob.store["watch-later/library.json"]).videos[0],
    false,
  );
  {
    const before = doneGets();
    await post({ youtubeMarkFailedIds: [DONE] });
    assert.equal(doneGets() - before, 1, "one done.json GET per sync");
  }
} finally {
  if (previousSecret === undefined) delete process.env.SYNC_SECRET;
  else process.env.SYNC_SECRET = previousSecret;
  if (previousToken === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
  else process.env.BLOB_READ_WRITE_TOKEN = previousToken;
  delete globalThis.__wlBlob;
}

console.log(
  "blob writes: reads do not list or put; unchanged sync skips the library; progress still puts once; failed-mark flag puts only on change",
);
