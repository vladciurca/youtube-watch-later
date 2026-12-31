// Imported first by every test that reaches storage: never talk to a real data
// repo from a developer shell that happens to export GITHUB_DATA_*, and never
// touch the network unless a test installs its own fetch mock.
for (const key of [
  "GITHUB_DATA_TOKEN",
  "GITHUB_DATA_REPO",
  "GITHUB_DATA_BRANCH",
  "GITHUB_DATA_PREFIX",
  "GITHUB_DATA_ALLOW_MAIN_FROM_PREVIEW",
  "GITHUB_DATA_LIVE_BRANCH",
  "VERCEL",
  "VERCEL_ENV",
  "BLOB_READ_WRITE_TOKEN",
]) {
  delete process.env[key];
}

globalThis.fetch = async (url) => {
  throw new Error(`network is disabled in tests (fetch ${String(url)})`);
};
