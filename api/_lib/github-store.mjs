// GitHub contents-API backend: each document is one JSON file in a private
// data repo. Reads keep the file's blob sha; every write sends it back, so a
// concurrent writer makes the write fail with a conflict instead of being
// overwritten. The app never creates files: a 404 on read is an error.
// Reads revalidate with If-None-Match; a 304 is free against the rate limit.

import { ConflictError, ReadError, StorageConfigError } from "./storage-backend.mjs";

export const GITHUB_TIMEOUT_MS = 8_000;
const API_BASE = "https://api.github.com";

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** "a/b/" + "c.json" with stray slashes removed. */
export function normalizePrefix(prefix) {
  return clean(prefix).replace(/^\/+|\/+$/g, "");
}

/**
 * GitHub storage config from env, or null when neither GITHUB_DATA_TOKEN nor
 * GITHUB_DATA_REPO is set. Throws StorageConfigError when the config is
 * half-set or would point a preview deployment at the live branch.
 */
export function githubConfigFromEnv(env = process.env) {
  const token = clean(env.GITHUB_DATA_TOKEN);
  const repo = clean(env.GITHUB_DATA_REPO);
  if (!token && !repo) return null;
  if (!token || !repo) {
    throw new StorageConfigError(
      `Storage config error: ${token ? "GITHUB_DATA_REPO" : "GITHUB_DATA_TOKEN"} is not set ` +
        "(GITHUB_DATA_TOKEN and GITHUB_DATA_REPO are both required).",
    );
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new StorageConfigError("Storage config error: GITHUB_DATA_REPO must look like owner/name.");
  }
  const preview = env.VERCEL_ENV === "preview";
  const branch = clean(env.GITHUB_DATA_BRANCH) || (preview ? "preview" : "main");
  const liveBranch = clean(env.GITHUB_DATA_LIVE_BRANCH) || "main";
  if (preview && (branch === "main" || branch === liveBranch) && env.GITHUB_DATA_ALLOW_MAIN_FROM_PREVIEW !== "1") {
    throw new StorageConfigError(
      `Storage config error: this preview deployment would read and write the live data branch (${branch}). ` +
        "Set GITHUB_DATA_BRANCH=preview (or GITHUB_DATA_ALLOW_MAIN_FROM_PREVIEW=1 to allow it on purpose).",
    );
  }
  return { token, repo, branch, prefix: normalizePrefix(env.GITHUB_DATA_PREFIX) };
}

/** Never let the token into a message. */
export function redact(text, token) {
  let out = String(text ?? "");
  if (token) out = out.split(token).join("[redacted]");
  return out.replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[redacted]");
}

async function githubMessage(res, token) {
  try {
    const body = await res.json();
    return typeof body?.message === "string" ? redact(body.message, token).slice(0, 200) : "";
  } catch {
    return "";
  }
}

export function createGithubBackend(config) {
  const { token, repo } = config;
  const branch = config.branch || "main";
  const prefix = normalizePrefix(config.prefix);
  const base = config.apiBase ?? API_BASE;
  const timeoutMs = config.timeoutMs ?? GITHUB_TIMEOUT_MS;
  if (!token) throw new StorageConfigError("Storage config error: GITHUB_DATA_TOKEN is not set.");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || "")) {
    throw new StorageConfigError("Storage config error: GITHUB_DATA_REPO must look like owner/name.");
  }
  const send = (url, init) => (config.fetch ?? globalThis.fetch)(url, init);
  const headers = (extra = {}) => ({
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "youtube-watch-later",
    ...extra,
  });
  const fullPath = (path) => (prefix ? `${prefix}/${path}` : path).replace(/^\/+/, "");
  const contentsUrl = (path) =>
    `${base}/repos/${repo}/contents/${fullPath(path).split("/").map(encodeURIComponent).join("/")}`;
  // Per-instance revalidation cache: path -> { etag, sha, text }.
  const cache = new Map();

  async function request(url, init, what) {
    try {
      return await send(url, { cache: "no-store", signal: AbortSignal.timeout(timeoutMs), ...init });
    } catch {
      throw new ReadError(`GitHub ${what} failed (network or timeout)`);
    }
  }

  // Files over 1 MB come back from the contents API without content; fetch the git blob by sha.
  async function blobText(sha) {
    const res = await request(`${base}/repos/${repo}/git/blobs/${sha}`, { method: "GET", headers: headers() }, "read");
    if (res.status !== 200) throw new ReadError(`GitHub blob read failed (HTTP ${res.status})`, res.status);
    const body = await res.json().catch(() => null);
    if (typeof body?.content !== "string" || body.encoding !== "base64") {
      throw new ReadError("GitHub blob read returned an unexpected shape");
    }
    return Buffer.from(body.content, "base64").toString("utf8");
  }

  return {
    kind: "github",
    branch,
    async read(path) {
      const cached = cache.get(path);
      const res = await request(
        `${contentsUrl(path)}?ref=${encodeURIComponent(branch)}`,
        { method: "GET", headers: headers(cached?.etag ? { "If-None-Match": cached.etag } : {}) },
        "read",
      );
      if (res.status === 304 && cached) return { text: cached.text, sha: cached.sha };
      // A 404 is a missing file, repo, branch or token access: fail closed, never an empty document.
      if (res.status === 404) {
        throw new ReadError(
          `GitHub data file ${fullPath(path)} not found on branch ${branch} ` +
            "(check GITHUB_DATA_REPO / GITHUB_DATA_BRANCH / GITHUB_DATA_PREFIX, token access, and that the data repo is initialised)",
          404,
        );
      }
      if (res.status !== 200) {
        const message = await githubMessage(res, token);
        throw new ReadError(`GitHub read failed (HTTP ${res.status}${message ? `: ${message}` : ""})`, res.status);
      }
      const meta = await res.json().catch(() => null);
      if (!meta || typeof meta.sha !== "string" || meta.type !== "file") {
        throw new ReadError(`GitHub read of ${fullPath(path)} returned an unexpected shape`);
      }
      let text;
      if (meta.encoding === "base64" && typeof meta.content === "string" && (meta.content !== "" || meta.size === 0)) {
        text = Buffer.from(meta.content, "base64").toString("utf8");
      } else {
        text = await blobText(meta.sha);
      }
      const etag = res.headers.get("etag");
      if (etag) cache.set(path, { etag, sha: meta.sha, text });
      else cache.delete(path);
      return { text, sha: meta.sha };
    },

    async write(path, text, sha, message) {
      let res;
      try {
        res = await send(contentsUrl(path), {
          method: "PUT",
          headers: headers({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            message: message || `watch-later: update ${path}`,
            content: Buffer.from(text, "utf8").toString("base64"),
            branch,
            ...(sha ? { sha } : {}),
          }),
          cache: "no-store",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        // Unknown outcome: forget the validator so the next read is a full one.
        cache.delete(path);
        throw new Error("GitHub write failed (network or timeout)");
      }
      if (res.status !== 200 && res.status !== 201) {
        cache.delete(path);
        const detail = await githubMessage(res, token);
        // Only a sha mismatch is a conflict worth retrying; 409/422 for anything else is permanent.
        const lower = detail.toLowerCase();
        const conflict =
          (res.status === 409 && (lower.includes("does not match") || lower.includes("is at") || lower === "")) ||
          (res.status === 422 && lower.includes("sha"));
        if (conflict) throw new ConflictError(`GitHub write conflict on ${path} (HTTP ${res.status})`);
        throw new Error(`GitHub write failed (HTTP ${res.status}${detail ? `: ${detail}` : ""})`);
      }
      const out = await res.json().catch(() => ({}));
      const newSha = typeof out?.content?.sha === "string" ? out.content.sha : null;
      // No etag for the new version yet; the next read is a full read.
      cache.delete(path);
      return { sha: newSha };
    },
  };
}
