import "./test-env.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createGithubBackend, githubConfigFromEnv, redact } from "../api/_lib/github-store.mjs";
import {
  MAX_WRITE_ATTEMPTS,
  StorageConflictError,
  __setStoreBackendForTests,
  loadDone,
  loadLiveLibrary,
  loadQueue,
  saveDone,
  saveLiveLibrary,
  saveQueue,
  storageErrorStatus,
} from "../api/_lib/store.mjs";
import { ReadError, StorageConfigError } from "../api/_lib/storage-backend.mjs";

const TOKEN = "ghp_testtokennotreal0000000000000000000";
const REPO = "owner/data";
const A = "aaaaaaaaaaa";
const B = "bbbbbbbbbbb";
const C = "ccccccccccc";
const X = "xxxxxxxxxxx";
const noSleep = async () => {};

/** A tiny in-memory GitHub contents API. files: { "path": text }. */
function fakeGithub(files = {}, { branch = "main" } = {}) {
  const state = { files: { ...files }, calls: [], beforePut: null, putStatus: null };
  const shaOf = (text) => createHash("sha1").update(text).digest("hex");
  const json = (status, body, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
  state.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || "GET";
    const headers = new Headers(init.headers);
    const call = { method, url: u, headers, body: init.body ? JSON.parse(init.body) : null };
    state.calls.push(call);
    assert.equal(headers.get("authorization"), `Bearer ${TOKEN}`);
    const blob = u.pathname.match(/^\/repos\/owner\/data\/git\/blobs\/(\w+)$/);
    if (blob) {
      const text = Object.values(state.files).find((t) => shaOf(t) === blob[1]);
      if (text == null) return json(404, { message: "Not Found" });
      return json(200, { sha: blob[1], encoding: "base64", content: Buffer.from(text).toString("base64") });
    }
    const m = u.pathname.match(/^\/repos\/owner\/data\/contents\/(.+)$/);
    if (!m) return json(404, { message: "Not Found" });
    const path = decodeURIComponent(m[1]);
    if (method === "GET") {
      if (u.searchParams.get("ref") !== branch) return json(404, { message: "No commit found for the ref" });
      const text = state.files[path];
      if (text == null) return json(404, { message: "Not Found" });
      const sha = shaOf(text);
      const etag = `"${sha}"`;
      if (headers.get("if-none-match") === etag) return new Response(null, { status: 304 });
      const big = text.length > 1000 && state.bigFiles;
      return json(
        200,
        {
          type: "file",
          sha,
          size: text.length,
          encoding: big ? "none" : "base64",
          content: big ? "" : Buffer.from(text).toString("base64"),
        },
        { ETag: etag },
      );
    }
    if (method === "PUT") {
      if (state.beforePut) await state.beforePut(path, call);
      if (state.putStatus) {
        const forced = state.putStatus;
        if (forced.once) state.putStatus = null;
        state.forcedStatuses = [...(state.forcedStatuses || []), forced.status];
        return json(forced.status, { message: forced.message });
      }
      assert.equal(call.body.branch, branch);
      const cur = state.files[path];
      if (cur != null && !call.body.sha) return json(422, { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' });
      if (cur != null && call.body.sha !== shaOf(cur)) {
        return json(409, { message: `${path} does not match ${call.body.sha}` });
      }
      const text = Buffer.from(call.body.content, "base64").toString("utf8");
      state.files[path] = text;
      return json(cur == null ? 201 : 200, { content: { path, sha: shaOf(text) } });
    }
    return json(405, { message: "nope" });
  };
  state.puts = () => state.calls.filter((c) => c.method === "PUT");
  state.doc = (path) => JSON.parse(state.files[path]);
  return state;
}

const doc = (items, updatedAt = "2026-12-01T00:00:00.000Z") => JSON.stringify({ version: 1, updatedAt, items });
const ids = (d) => d.items.map((item) => item.id);

// ---- config from env: branches, preview safety, prefix
{
  assert.equal(githubConfigFromEnv({}), null);
  const prod = githubConfigFromEnv({ GITHUB_DATA_TOKEN: "t", GITHUB_DATA_REPO: REPO, VERCEL: "1", VERCEL_ENV: "production" });
  assert.equal(prod.branch, "main");
  assert.equal(prod.prefix, "");
  const preview = githubConfigFromEnv({ GITHUB_DATA_TOKEN: "t", GITHUB_DATA_REPO: REPO, VERCEL: "1", VERCEL_ENV: "preview" });
  assert.equal(preview.branch, "preview", "preview deployments default to the preview branch");
  assert.throws(
    () => githubConfigFromEnv({ GITHUB_DATA_TOKEN: "t", GITHUB_DATA_REPO: REPO, VERCEL_ENV: "preview", GITHUB_DATA_BRANCH: "main" }),
    (error) => error instanceof StorageConfigError && /preview deployment would read and write the live data branch/.test(error.message),
  );
  assert.equal(
    githubConfigFromEnv({
      GITHUB_DATA_TOKEN: "t",
      GITHUB_DATA_REPO: REPO,
      VERCEL_ENV: "preview",
      GITHUB_DATA_BRANCH: "main",
      GITHUB_DATA_ALLOW_MAIN_FROM_PREVIEW: "1",
    }).branch,
    "main",
  );
  assert.equal(
    githubConfigFromEnv({ GITHUB_DATA_TOKEN: "t", GITHUB_DATA_REPO: REPO, GITHUB_DATA_PREFIX: "/env/prod/" }).prefix,
    "env/prod",
  );
  assert.throws(() => githubConfigFromEnv({ GITHUB_DATA_TOKEN: "t", GITHUB_DATA_REPO: "not a repo" }), /owner\/name/);
}

// ---- read keeps the sha, write sends it back; ETag revalidation; prefix
{
  const gh = fakeGithub({ "data/watch-later/done.json": doc([{ id: A, doneAt: null }]) });
  const backend = createGithubBackend({ token: TOKEN, repo: REPO, prefix: "data", fetch: gh.fetch });
  const first = await backend.read("watch-later/done.json");
  assert.equal(JSON.parse(first.text).items[0].id, A);
  assert.match(first.sha, /^[0-9a-f]{40}$/);
  assert.equal(gh.calls[0].url.pathname, "/repos/owner/data/contents/data/watch-later/done.json");
  assert.equal(gh.calls[0].url.searchParams.get("ref"), "main");
  assert.equal(gh.calls[0].headers.get("x-github-api-version"), "2022-11-28");

  const again = await backend.read("watch-later/done.json");
  assert.equal(gh.calls[1].headers.get("if-none-match"), `"${first.sha}"`, "revalidates with the ETag");
  assert.deepEqual(again, first, "a 304 serves the cached text and sha");

  const written = await backend.write("watch-later/done.json", "{\"items\":[]}\n", first.sha, "msg");
  const put = gh.puts()[0];
  assert.equal(put.body.sha, first.sha);
  assert.equal(put.body.branch, "main");
  assert.equal(put.body.message, "msg");
  assert.equal(Buffer.from(put.body.content, "base64").toString("utf8"), "{\"items\":[]}\n");
  assert.notEqual(written.sha, first.sha);
  const after = await backend.read("watch-later/done.json");
  assert.equal(after.sha, written.sha, "a write drops the stale validator");
}

// ---- store over GitHub: loads remember the sha, saves send it, unchanged saves skip
{
  const gh = fakeGithub({ "watch-later/queue.json": doc([{ id: A, queuedAt: null }]) });
  const backend = createGithubBackend({ token: TOKEN, repo: REPO, fetch: gh.fetch });
  const current = await loadQueue(backend);
  const readSha = gh.calls[0] && createHash("sha1").update(gh.files["watch-later/queue.json"]).digest("hex");
  const skipped = await saveQueue({ ...current, updatedAt: "2026-12-30T00:00:00.000Z" }, backend, { previous: current });
  assert.equal(skipped.skipped, true);
  assert.equal(gh.puts().length, 0, "unchanged items: no write");
  await saveQueue({ ...current, items: [...current.items, { id: B, queuedAt: null }] }, backend, { previous: current });
  assert.equal(gh.puts().length, 1);
  assert.equal(gh.puts()[0].body.sha, readSha, "the write carries the sha of the copy it was derived from");
  assert.equal(gh.calls.filter((c) => c.method === "GET").length, 1, "no extra read before the write");
  assert.deepEqual(ids(gh.doc("watch-later/queue.json")), [A, B]);
  assert.match(gh.files["watch-later/queue.json"], /^\{\n "version": 1,/, "stored in its own JSON shape, no wrapper");
}

// ---- 404 on read: an error, never an empty document, never followed by a write
{
  const gh = fakeGithub({});
  const backend = createGithubBackend({ token: TOKEN, repo: REPO, fetch: gh.fetch });
  await assert.rejects(() => loadDone(backend), (error) => error instanceof ReadError && error.status === 404 && /not found/.test(error.message));
  await assert.rejects(() => loadLiveLibrary(backend), /not found/);
  await assert.rejects(() => saveDone({ items: [{ id: A }] }, backend), /not found/);
  await assert.rejects(() => saveLiveLibrary({ live: true, videos: [] }, backend, { previous: null }), /not found/);
  assert.equal(gh.puts().length, 0, "no write after a failed read");

  // wrong branch is a 404 too
  const other = fakeGithub({ "watch-later/done.json": doc([]) }, { branch: "main" });
  const previewBackend = createGithubBackend({ token: TOKEN, repo: REPO, branch: "preview", fetch: other.fetch });
  await assert.rejects(() => loadDone(previewBackend), /not found on branch preview/);
  assert.equal(other.puts().length, 0);
}

// ---- 409 conflict: re-read, re-apply the change on fresh data, retry
{
  const gh = fakeGithub({ "watch-later/done.json": doc([{ id: A, doneAt: "2026-12-01T00:00:00.000Z" }]) });
  const backend = createGithubBackend({ token: TOKEN, repo: REPO, fetch: gh.fetch });
  __setStoreBackendForTests(null, { sleep: noSleep });
  const current = await loadDone(backend);
  // Another device marks X done after our read.
  gh.files["watch-later/done.json"] = doc([
    { id: A, doneAt: "2026-12-01T00:00:00.000Z" },
    { id: X, doneAt: "2026-12-02T00:00:00.000Z" },
  ]);
  const next = { ...current, items: [...current.items, { id: B, doneAt: "2026-12-03T00:00:00.000Z" }] };
  const result = await saveDone(next, backend, { previous: current });
  assert.equal(gh.puts().length, 2, "first write conflicted, second succeeded");
  assert.deepEqual(ids(gh.doc("watch-later/done.json")), [A, X, B], "neither change is lost");
  assert.deepEqual(ids(result.document), [A, X, B]);
}

// ---- 422 (stale sha) is also a retryable conflict; removals and reorders re-apply
{
  const gh = fakeGithub({ "watch-later/queue.json": doc([A, B, C].map((id) => ({ id, queuedAt: null }))) });
  const backend = createGithubBackend({ token: TOKEN, repo: REPO, fetch: gh.fetch });
  const current = await loadQueue(backend);
  gh.beforePut = async (path) => {
    gh.beforePut = null;
    // Concurrent writer: removes A and adds X between our read and our write; GitHub answers 422 once.
    gh.files[path] = doc([B, C, X].map((id) => ({ id, queuedAt: null })));
    gh.putStatus = { status: 422, message: "Invalid request. sha does not match", once: true };
  };
  // Mine: move C to the top.
  const mine = { ...current, items: [current.items[2], current.items[0], current.items[1]] };
  await saveQueue(mine, backend, { previous: current });
  assert.equal(gh.puts().length, 2);
  assert.deepEqual(gh.forcedStatuses, [422], "the first write got a 422");
  assert.deepEqual(ids(gh.doc("watch-later/queue.json")), [C, B, X], "my reorder on top of their removal and addition");
}

// ---- library: a concurrent sync's change survives, and Done is never undone
{
  const v = (id, watchedPct, extra = {}) => ({ id, title: id, durationSec: 600, watchedPct, status: "x", ...extra });
  const base = { live: true, count: 2, syncedAt: "2026-12-01T00:00:00.000Z", videos: [v(A, 10), v(B, 10)] };
  const gh = fakeGithub({ "watch-later/library.json": JSON.stringify(base) });
  const backend = createGithubBackend({ token: TOKEN, repo: REPO, fetch: gh.fetch });
  const previous = await loadLiveLibrary(backend);
  // Their sync: B reached Done, C added.
  gh.files["watch-later/library.json"] = JSON.stringify({
    ...base,
    count: 3,
    syncedAt: "2026-12-01T01:00:00.000Z",
    videos: [v(A, 10), v(B, 97), v(C, 0)],
  });
  // Our sync (based on the older copy): A moved, B shows a reset bar.
  const mine = { ...base, syncedAt: "2026-12-01T02:00:00.000Z", videos: [v(A, 50), v(B, 0)] };
  await saveLiveLibrary(mine, backend, { previous, now: Date.parse("2026-12-01T02:00:00.000Z") });
  const saved = gh.doc("watch-later/library.json");
  const byId = Object.fromEntries(saved.videos.map((video) => [video.id, video]));
  assert.equal(byId[A].watchedPct, 50, "my change kept");
  assert.equal(byId[B].watchedPct, 97, "their Done is not undone");
  assert.equal(byId[B].status, "Done");
  assert.ok(byId[C], "their new video kept");
  assert.equal(saved.count, 3);
  assert.equal(saved.syncedAt, "2026-12-01T02:00:00.000Z");
}

// ---- bounded retries, then a clear error
{
  const gh = fakeGithub({ "watch-later/done.json": doc([]) });
  gh.beforePut = async (path) => {
    gh.files[path] = doc([{ id: X, doneAt: String(Math.random()) }], String(Math.random()));
  };
  const backend = createGithubBackend({ token: TOKEN, repo: REPO, fetch: gh.fetch });
  const current = await loadDone(backend);
  const error = await saveDone({ ...current, items: [{ id: A, doneAt: null }] }, backend, { previous: current }).then(
    () => null,
    (e) => e,
  );
  assert.ok(error instanceof StorageConflictError, String(error));
  assert.match(error.message, /kept changing/);
  assert.equal(storageErrorStatus(error), 503);
  assert.equal(gh.puts().length, MAX_WRITE_ATTEMPTS);
}

// ---- a 409/422 that is not about the sha is permanent: no retry; messages never echo the token
{
  const gh = fakeGithub({ "watch-later/done.json": doc([]) });
  gh.putStatus = { status: 409, message: `Repository rule violations found for ${TOKEN}` };
  const backend = createGithubBackend({ token: TOKEN, repo: REPO, fetch: gh.fetch });
  const current = await loadDone(backend);
  const error = await saveDone({ ...current, items: [{ id: A, doneAt: null }] }, backend, { previous: current }).then(
    () => null,
    (e) => e,
  );
  assert.match(error.message, /GitHub write failed \(HTTP 409: Repository rule violations found for \[redacted\]\)/);
  assert.ok(!error.message.includes(TOKEN));
  assert.equal(gh.puts().length, 1);
  assert.equal(redact(`x ${TOKEN} y github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ`, "other"), "x [redacted] y [redacted]");

  const failing = createGithubBackend({
    token: TOKEN,
    repo: REPO,
    fetch: async () => new Response(JSON.stringify({ message: `Bad credentials ${TOKEN}` }), { status: 401 }),
  });
  const readError = await failing.read("watch-later/done.json").then(
    () => null,
    (e) => e,
  );
  assert.match(readError.message, /HTTP 401: Bad credentials \[redacted\]/);
}

// ---- timeouts
{
  const hanging = createGithubBackend({
    token: TOKEN,
    repo: REPO,
    timeoutMs: 20,
    fetch: (url, init) =>
      new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))),
  });
  // AbortSignal.timeout's timer is unref'd; keep the loop alive while it fires.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await assert.rejects(() => hanging.read("watch-later/done.json"), /GitHub read failed \(network or timeout\)/);
    await assert.rejects(() => hanging.write("watch-later/done.json", "{}", "abc"), /GitHub write failed \(network or timeout\)/);
  } finally {
    clearInterval(keepAlive);
  }
}

// ---- files over 1 MB come back without content: read the git blob
{
  const big = JSON.stringify({ live: true, videos: Array.from({ length: 40 }, (_, i) => ({ id: `${i}`.padStart(11, "v"), title: "t".repeat(40) })) });
  const gh = fakeGithub({ "watch-later/library.json": big });
  gh.bigFiles = true;
  const backend = createGithubBackend({ token: TOKEN, repo: REPO, fetch: gh.fetch });
  const library = await loadLiveLibrary(backend);
  assert.equal(library.videos.length, 40);
  assert.ok(gh.calls.some((c) => c.url.pathname.includes("/git/blobs/")));
}

// ---- end to end through a real handler with env config and the global fetch
{
  const gh = fakeGithub(
    {
      "watch-later/library.json": JSON.stringify({ live: true, syncedAt: "2026-12-01T00:00:00.000Z", videos: [{ id: A, title: "A", watchedPct: 10 }] }),
      "watch-later/done.json": doc([]),
      "watch-later/queue.json": doc([{ id: A, queuedAt: null }]),
      "watch-later/downloaded.json": doc([]),
    },
    { branch: "preview" },
  );
  __setStoreBackendForTests(null, { sleep: noSleep });
  process.env.VERCEL = "1";
  process.env.VERCEL_ENV = "preview";
  process.env.GITHUB_DATA_TOKEN = TOKEN;
  process.env.GITHUB_DATA_REPO = REPO;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = gh.fetch;
  try {
    const { default: doneHandler } = await import("../api/done.js");
    const res = await new Promise((resolve) => {
      const listeners = {};
      const req = {
        method: "POST",
        headers: {},
        on(event, fn) {
          listeners[event] = fn;
          if (event === "end") {
            queueMicrotask(() => {
              listeners.data?.(Buffer.from(JSON.stringify({ op: { type: "done", id: A } })));
              listeners.end();
            });
          }
          return req;
        },
        destroy() {},
      };
      doneHandler(req, {
        statusCode: 200,
        setHeader() {},
        end(payload) {
          resolve({ status: this.statusCode, body: JSON.parse(payload) });
        },
      });
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.ids, [A]);
    assert.deepEqual(ids(gh.doc("watch-later/done.json")), [A]);
    assert.deepEqual(ids(gh.doc("watch-later/queue.json")), [], "marking done also leaves the queue");
    assert.ok(gh.calls.every((c) => c.method !== "GET" || c.url.searchParams.get("ref") === "preview"));
    assert.ok(gh.puts().every((c) => c.body.branch === "preview"), "preview deployment writes the preview branch");

    // preview pointed at main without the opt-in: 503, nothing read or written
    process.env.GITHUB_DATA_BRANCH = "main";
    const before = gh.calls.length;
    const { default: libraryHandler } = await import("../api/library.js");
    const refused = await new Promise((resolve) => {
      libraryHandler(
        { method: "GET", headers: {} },
        {
          statusCode: 200,
          setHeader() {},
          end(payload) {
            resolve({ status: this.statusCode, body: JSON.parse(payload) });
          },
        },
      );
    });
    assert.equal(refused.status, 503);
    assert.match(refused.body.error, /preview deployment would read and write the live data branch/);
    assert.equal(gh.calls.length, before);
  } finally {
    globalThis.fetch = previousFetch;
    for (const key of ["VERCEL", "VERCEL_ENV", "GITHUB_DATA_TOKEN", "GITHUB_DATA_REPO", "GITHUB_DATA_BRANCH"]) delete process.env[key];
  }
}

// ---- preview refuses the production branch when it is not "main" (GITHUB_DATA_LIVE_BRANCH)
{
  const base = { GITHUB_DATA_TOKEN: "t", GITHUB_DATA_REPO: REPO, VERCEL_ENV: "preview" };
  assert.throws(
    () => githubConfigFromEnv({ ...base, GITHUB_DATA_BRANCH: "data", GITHUB_DATA_LIVE_BRANCH: "data" }),
    (error) => error instanceof StorageConfigError && /live data branch \(data\)/.test(error.message),
  );
  assert.equal(
    githubConfigFromEnv({ ...base, GITHUB_DATA_BRANCH: "data", GITHUB_DATA_LIVE_BRANCH: "data", GITHUB_DATA_ALLOW_MAIN_FROM_PREVIEW: "1" }).branch,
    "data",
  );
  assert.equal(githubConfigFromEnv({ ...base, GITHUB_DATA_BRANCH: "data" }).branch, "data", "not the live branch: fine");
  assert.equal(githubConfigFromEnv({ ...base, GITHUB_DATA_LIVE_BRANCH: "data" }).branch, "preview");
  // production is never affected
  assert.equal(githubConfigFromEnv({ ...base, VERCEL_ENV: "production", GITHUB_DATA_BRANCH: "data", GITHUB_DATA_LIVE_BRANCH: "data" }).branch, "data");
}

// ---- the ETag cache works across separate store calls (backend cached per configuration)
{
  const gh = fakeGithub({ "watch-later/done.json": doc([{ id: A, doneAt: null }]) });
  __setStoreBackendForTests(null, { sleep: noSleep });
  process.env.VERCEL = "1";
  process.env.VERCEL_ENV = "production";
  process.env.GITHUB_DATA_TOKEN = TOKEN;
  process.env.GITHUB_DATA_REPO = REPO;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = gh.fetch;
  try {
    const first = await loadDone();
    const second = await loadDone();
    assert.deepEqual(ids(second), ids(first));
    const gets = gh.calls.filter((c) => c.method === "GET");
    assert.equal(gets.length, 2);
    assert.equal(gets[0].headers.get("if-none-match"), null);
    assert.ok(gets[1].headers.get("if-none-match"), "second store call revalidates with If-None-Match");
    assert.deepEqual(ids(second), [A], "a 304 still yields the document");
    // a different configuration gets its own backend (no stale cache from the old branch/repo)
    process.env.GITHUB_DATA_PREFIX = "other";
    await assert.rejects(() => loadDone(), /not found/);
  } finally {
    globalThis.fetch = previousFetch;
    for (const key of ["VERCEL", "VERCEL_ENV", "GITHUB_DATA_TOKEN", "GITHUB_DATA_REPO", "GITHUB_DATA_PREFIX"]) delete process.env[key];
  }
}

console.log(
  "github store: sha read/write, ETag 304, 404 is an error with no write, 409/422 conflicts re-applied on fresh data, bounded retries, token redaction, timeouts, preview branch safety (incl. GITHUB_DATA_LIVE_BRANCH), ETag cache across store calls",
);
