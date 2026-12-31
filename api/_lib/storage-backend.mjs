// Storage backend primitives shared by the GitHub backend, the local-file
// backend (dev and tests) and the store.
//
// A backend stores whole files by path:
//   read(path)  -> { text: string | null, sha: string | null }
//                  text null = the file does not exist (local backends only;
//                  the GitHub backend throws ReadError on a 404 instead).
//                  Anything else that is not a clean read throws ReadError.
//   write(path, text, sha, message) -> { sha: string | null }
//                  sha is the version that was read (null only to create the
//                  file). Throws ConflictError when it is no longer current.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

/** The version a write was based on is no longer current. Retry on fresh data. */
export class ConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConflictError";
  }
}

/** A failed read. NEVER to be treated as an empty document. */
export class ReadError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ReadError";
    this.status = status;
  }
}

/** Storage is not configured (or configured unsafely). Surfaced as HTTP 503. */
export class StorageConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "StorageConfigError";
    this.status = 503;
  }
}

/** Gave up after repeated write conflicts. */
export class StorageConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = "StorageConflictError";
    this.status = 503;
  }
}

/** Parses stored JSON. Invalid JSON is a ReadError, never an empty document. */
export function parseStoredJson(text, path) {
  try {
    return JSON.parse(text);
  } catch {
    throw new ReadError(`stored ${path} is not valid JSON`);
  }
}

/** On-disk form: pretty enough for readable git diffs, stable, newline-terminated. */
export function serializeDocument(value) {
  return `${JSON.stringify(value, null, 1)}\n`;
}

function shaOf(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Local JSON files under `root` (default .data/ in the working directory).
 * For local dev and tests only; the store refuses it on a Vercel deployment.
 */
export function createFileBackend(root = join(process.cwd(), ".data")) {
  const base = resolve(root);
  const fileFor = (path) => {
    const file = resolve(base, path);
    if (!file.startsWith(base + sep)) throw new Error(`invalid storage path: ${path}`);
    return file;
  };
  async function current(path) {
    const file = fileFor(path);
    try {
      const text = await readFile(file, "utf8");
      return { text, sha: shaOf(text) };
    } catch (error) {
      if (error?.code === "ENOENT") return { text: null, sha: null };
      throw new ReadError(`could not read local data file ${path}`);
    }
  }
  return {
    kind: "file",
    read: current,
    async write(path, text, sha) {
      const cur = await current(path);
      if ((cur.sha ?? null) !== (sha ?? null)) throw new ConflictError(`local ${path} changed`);
      const file = fileFor(path);
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, file);
      return { sha: shaOf(text) };
    },
  };
}

/**
 * In-memory backend. `state()` returns { store: { [path]: text }, puts?: [], gets?: [] };
 * it is looked up on every call so a test can swap or reset arrays freely.
 * `beforeWrite(path)` may mutate state to simulate a concurrent writer.
 */
export function createMemoryBackend(state, { beforeWrite } = {}) {
  const slot = typeof state === "function" ? state : () => state;
  return {
    kind: "memory",
    async read(path) {
      const s = slot();
      if (Array.isArray(s.gets)) s.gets.push(path);
      const text = s.store[path];
      if (text == null) return { text: null, sha: null };
      return { text, sha: shaOf(text) };
    },
    async write(path, text, sha) {
      if (beforeWrite) await beforeWrite(path);
      const s = slot();
      const cur = s.store[path];
      const curSha = cur == null ? null : shaOf(cur);
      if (curSha !== (sha ?? null)) throw new ConflictError(`memory ${path} changed`);
      s.store[path] = text;
      if (Array.isArray(s.puts)) s.puts.push(path);
      return { sha: shaOf(text) };
    },
  };
}
