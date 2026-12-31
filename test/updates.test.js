const { test } = require("node:test");
const assert = require("node:assert/strict");
const { checkForUpdates } = require("../src/main/updates");

const published = (tag_name) => async () => ({
  ok: true,
  json: async () => ({ tag_name, draft: false, prerelease: false })
});

test("compares release versions numerically and recognizes builds ahead of GitHub", async () => {
  assert.deepEqual(await checkForUpdates("0.7.0", published("v0.10.0")), { status: "available", latest: "0.10.0" });
  assert.deepEqual(await checkForUpdates("0.7.0", published("v0.7.0")), { status: "current", latest: "0.7.0" });
  assert.deepEqual(await checkForUpdates("0.7.0", published("v0.6.4")), { status: "local-newer", latest: "0.6.4" });
  assert.deepEqual(await checkForUpdates("0.7.0-beta.1", published("v0.7.0")), { status: "available", latest: "0.7.0" });
});

test("reports an unavailable check for offline, rate-limited and invalid responses", async () => {
  const unavailable = { status: "unavailable" };
  assert.deepEqual(await checkForUpdates("0.7.0", async () => { throw new Error("offline"); }), unavailable);
  assert.deepEqual(await checkForUpdates("0.7.0", async () => ({ ok: false, status: 403 })), unavailable);
  assert.deepEqual(await checkForUpdates("0.7.0", published("v0.8.0-rc.1")), unavailable);
  assert.deepEqual(await checkForUpdates("0.7.0", published("dev")), unavailable);
});
