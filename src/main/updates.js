const RELEASES_URL = "https://github.com/VLStudio1/shottap/releases";
const LATEST_RELEASE_API = "https://api.github.com/repos/VLStudio1/shottap/releases/latest";

function versionParts(value) {
  const match = typeof value === "string" && /^v?(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?$/.exec(value);
  return match ? [...match.slice(1, 4).map(Number), Boolean(match[4])] : null;
}

async function checkForUpdates(installed, fetchRelease) {
  try {
    const response = await fetchRelease(LATEST_RELEASE_API, {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error("Release lookup failed");

    const release = await response.json();
    const current = versionParts(installed);
    const latest = versionParts(release.tag_name);
    if (!current || !latest || latest[3] || release.draft || release.prerelease) {
      throw new Error("Invalid release version");
    }

    const difference = latest[0] - current[0] || latest[1] - current[1] || latest[2] - current[2] || Number(current[3]);
    return { status: difference > 0 ? "available" : difference < 0 ? "local-newer" : "current", latest: latest.slice(0, 3).join(".") };
  } catch (_error) {
    return { status: "unavailable" };
  }
}

module.exports = { RELEASES_URL, checkForUpdates };
