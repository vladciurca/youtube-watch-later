import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  StorageConfigError,
  backendFromEnv,
  libraryPutNeeded,
  loadDone,
  loadExistingLibrary,
  loadLiveLibrary,
  loadQueue,
  saveLiveLibrary,
  saveQueue,
  storageErrorStatus,
} from "../api/_lib/store.mjs";
import { createFileBackend, createMemoryBackend } from "../api/_lib/storage-backend.mjs";

const LIBRARY_PATH = "watch-later/library.json";
const library = {
  live: true,
  syncedAt: "2026-08-27T20:00:00.000Z",
  videos: [{ id: "dQw4w9wgGcQ", title: "Example" }],
};

function memory(store = {}) {
  const state = { store, puts: [], gets: [] };
  return { state, backend: createMemoryBackend(state) };
}

// ---- missing config on a Vercel deployment fails loudly, never local files
{
  const dir = await mkdtemp(join(tmpdir(), "wl-store-"));
  try {
    for (const env of [{ VERCEL: "1" }, { VERCEL: "1", VERCEL_ENV: "production" }, { VERCEL: "1", VERCEL_ENV: "preview" }]) {
      assert.throws(() => backendFromEnv({ ...env, WL_DATA_DIR: dir }), StorageConfigError);
      assert.throws(() => backendFromEnv({ ...env, GITHUB_DATA_REPO: "o/r" }), /GITHUB_DATA_TOKEN/);
      assert.throws(() => backendFromEnv({ ...env, GITHUB_DATA_TOKEN: "t" }), /GITHUB_DATA_REPO/);
    }
    process.env.VERCEL = "1";
    process.env.WL_DATA_DIR = dir;
    for (const op of [() => loadLiveLibrary(), () => loadQueue(), () => loadDone(), () => saveLiveLibrary(library)]) {
      const error = await op().then(
        () => null,
        (e) => e,
      );
      assert.ok(error instanceof StorageConfigError, `expected a config error, got ${error}`);
      assert.match(error.message, /GITHUB_DATA_TOKEN and GITHUB_DATA_REPO/);
      assert.equal(storageErrorStatus(error), 503);
    }
    await assert.rejects(readFile(join(dir, LIBRARY_PATH), "utf8"), /ENOENT/, "nothing was written locally");
    delete process.env.VERCEL;

    // `vercel dev` (VERCEL_ENV=development) and plain local runs use local files.
    assert.equal(backendFromEnv({ VERCEL: "1", VERCEL_ENV: "development", WL_DATA_DIR: dir }).kind, "file");
    assert.equal(backendFromEnv({ WL_DATA_DIR: dir }).kind, "file");
    assert.equal(backendFromEnv({ GITHUB_DATA_TOKEN: "t", GITHUB_DATA_REPO: "o/r" }).kind, "github");
    assert.throws(() => backendFromEnv({ GITHUB_DATA_TOKEN: "t" }), StorageConfigError, "half config is an error locally too");

    // local file backend round trip
    assert.equal(await loadLiveLibrary(), null, "no local library yet");
    await saveLiveLibrary(library);
    assert.deepEqual(await loadLiveLibrary(), library);
    assert.deepEqual(JSON.parse(await readFile(join(dir, LIBRARY_PATH), "utf8")), library, "stored in its own shape, no wrapper");
    delete process.env.WL_DATA_DIR;
  } finally {
    delete process.env.VERCEL;
    delete process.env.WL_DATA_DIR;
    await rm(dir, { recursive: true, force: true });
  }
}

// ---- library: one read, write skipping, 18h syncedAt heartbeat
{
  const { state, backend } = memory();
  assert.equal(await loadLiveLibrary(backend), null, "missing library = no live library");
  assert.deepEqual((await loadExistingLibrary(undefined, backend)).videos.length > 0, true, "falls back to the seed");

  await saveLiveLibrary(library, backend);
  assert.deepEqual(state.puts, [LIBRARY_PATH]);
  state.gets = [];
  const loaded = await loadLiveLibrary(backend);
  assert.deepEqual(loaded, library);
  assert.deepEqual(state.gets, [LIBRARY_PATH], "one read of the known path");

  // a placeholder {} (initialised data repo, nothing synced yet) is not a live library
  const empty = memory({ [LIBRARY_PATH]: "{}" });
  assert.equal(await loadLiveLibrary(empty.backend), null);

  const now = Date.parse("2026-12-05T12:00:00.000Z");
  const recent = { ...library, syncedAt: "2026-12-05T11:00:00.000Z" };
  const seeded = memory({ [LIBRARY_PATH]: JSON.stringify(recent) });
  const previous = await loadLiveLibrary(seeded.backend);
  const skipped = await saveLiveLibrary({ ...recent, syncedAt: "2026-12-05T12:00:00.000Z" }, seeded.backend, { previous, now });
  assert.equal(skipped.skipped, true, "unchanged library within 18h must not write");
  assert.equal(seeded.state.puts.length, 0);

  seeded.state.gets = [];
  const changed = await saveLiveLibrary(
    { ...recent, syncedAt: "2026-12-05T12:00:00.000Z", videos: [...recent.videos, { id: "abcdefghijk", title: "New" }] },
    seeded.backend,
    { previous, now },
  );
  assert.equal(changed.skipped, undefined);
  assert.equal(seeded.state.puts.length, 1, "a real library change still writes");
  assert.equal(seeded.state.gets.length, 0, "the sha remembered from the load is reused, no extra read");

  const stale = { ...recent, syncedAt: "2026-12-04T12:00:00.000Z" };
  const staleStore = memory({ [LIBRARY_PATH]: JSON.stringify(stale) });
  await saveLiveLibrary({ ...stale, syncedAt: "2026-12-05T12:00:00.000Z" }, staleStore.backend, {
    previous: await loadLiveLibrary(staleStore.backend),
    now,
  });
  assert.equal(staleStore.state.puts.length, 1, "syncedAt older than 18h is refreshed once");
  assert.equal(libraryPutNeeded(recent, { ...recent, syncedAt: "2026-12-05T12:00:00.000Z" }, now), false);
  assert.equal(
    libraryPutNeeded(recent, { ...recent, partial: true, syncedAt: "2026-12-05T12:00:00.000Z" }, now),
    true,
    "partial flag is content",
  );

  // no `previous` given: the stored copy is read and compared, so an identical save is still skipped
  const blind = memory({ [LIBRARY_PATH]: JSON.stringify(recent) });
  const blindSkip = await saveLiveLibrary({ ...recent, syncedAt: new Date(now).toISOString() }, blind.backend, { now });
  assert.equal(blindSkip.skipped, true);
  assert.equal(blind.state.puts.length, 0);
}

// ---- id lists: skip when items are unchanged
{
  const queue = { version: 1, updatedAt: "2026-12-05T11:00:00.000Z", items: [{ id: "dQw4w9wgGcQ", queuedAt: null }] };
  const { state, backend } = memory({ "watch-later/queue.json": JSON.stringify(queue) });
  const current = await loadQueue(backend);
  const same = await saveQueue({ ...current, updatedAt: "2026-12-05T12:00:00.000Z" }, backend, { previous: current });
  assert.equal(same.skipped, true, "queue write skipped when items are unchanged");
  assert.equal(state.puts.length, 0);
  await saveQueue({ ...current, items: [...current.items, { id: "abcdefghijk", queuedAt: null }] }, backend, { previous: current });
  assert.deepEqual(state.puts, ["watch-later/queue.json"]);
  assert.deepEqual(
    JSON.parse(state.store["watch-later/queue.json"]).items.map((item) => item.id),
    ["dQw4w9wgGcQ", "abcdefghijk"],
  );

  // a stored document with the wrong shape is a read error, never an empty list that a write would clobber
  const broken = memory({ "watch-later/queue.json": "[1,2,3]", "watch-later/done.json": "not json" });
  await assert.rejects(() => loadQueue(broken.backend), /no items array/);
  await assert.rejects(() => loadDone(broken.backend), /not valid JSON/);
  await assert.rejects(() => saveQueue({ items: [{ id: "abcdefghijk" }] }, broken.backend), /no items array/);
  assert.equal(broken.state.puts.length, 0);
}

// ---- file backend: sha precondition
{
  const dir = await mkdtemp(join(tmpdir(), "wl-file-"));
  try {
    const backend = createFileBackend(dir);
    assert.deepEqual(await backend.read("watch-later/queue.json"), { text: null, sha: null });
    const { sha } = await backend.write("watch-later/queue.json", "{\"items\":[]}\n", null);
    await assert.rejects(() => backend.write("watch-later/queue.json", "{}", null), /changed/);
    await backend.write("watch-later/queue.json", "{\"items\":[]}\n", sha);
    await assert.rejects(() => backend.read("../escape.json"), /invalid storage path/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

console.log(
  "store tests: Vercel without GitHub config fails loudly (503, no local files), local file fallback, write skipping + 18h heartbeat, bad shapes are read errors",
);
