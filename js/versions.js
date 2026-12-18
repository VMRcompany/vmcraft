const RELEASES_API = "https://api.github.com/repos/VMRcompany/vmcraft-updates/releases";
const LOCAL_RELEASES_URL = "data/releases.json?v=20261219e";
const LATEST_FEED_URL = "https://raw.githubusercontent.com/VMRcompany/vmcraft-updates/main/latest.json";

let cachedReleases = Array.isArray(window.VMCRAFT_RELEASES) ? window.VMCRAFT_RELEASES : null;

function formatSize(bytes) {
  if (!bytes) return "";
  return (bytes / (1024 * 1024)).toFixed(1).replace(".", ",") + " МБ";
}

function formatSizeEn(bytes) {
  if (!bytes) return "";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

function formatDate(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  return date.toLocaleDateString(lang === "ru" ? "ru-RU" : "en-US", {
    year: "numeric",
    month: "long",
    day: "numeric"
  });
}

function apkOf(release) {
  return (release.assets || []).find((asset) => /\.apk$/i.test(asset.name));
}

function versionParts(tag) {
  return String(tag || "")
    .replace(/^v/i, "")
    .split(/[^\d]+/)
    .filter(Boolean)
    .map((n) => parseInt(n, 10));
}

function newerFirst(a, b) {
  const pa = versionParts(a.tag_name || a.name);
  const pb = versionParts(b.tag_name || b.name);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pb[i] || 0) - (pa[i] || 0);
    if (d) return d;
  }
  return Date.parse(b.published_at || 0) - Date.parse(a.published_at || 0);
}

function asList(value) {
  return Array.isArray(value) ? value : [];
}

function mergeReleases(...lists) {
  const map = new Map();
  lists.flat().forEach((rel) => {
    if (!rel || rel.draft) return;
    const key = rel.tag_name || rel.name;
    if (!key) return;
    const prev = map.get(key);
    // Prefer the copy that actually has an APK asset.
    if (!prev || (!apkOf(prev) && apkOf(rel))) map.set(key, rel);
  });
  return [...map.values()].sort(newerFirst);
}

function releaseFromFeed(feed) {
  if (!feed || !feed.apkUrl) return null;
  const tag = feed.versionName || feed.tag_name || "";
  if (!tag) return null;
  const name = String(feed.apkUrl).split("/").pop() || ("VMcraft-" + tag + "-release.apk");
  return {
    tag_name: tag,
    name: "VMcraft " + tag,
    published_at: feed.published_at || new Date().toISOString(),
    body: feed.changelog || "",
    draft: false,
    prerelease: false,
    assets: [{
      name: name,
      size: feed.size || 0,
      browser_download_url: feed.apkUrl
    }]
  };
}

window.renderVersions = function renderVersions() {
  const root = document.getElementById("versionList");
  if (!root) return;
  const t = I18N[lang];

  if (cachedReleases === "error") {
    root.innerHTML = '<p class="sub">' + t.verError + "</p>";
    return;
  }
  if (!cachedReleases) {
    return;
  }

  const items = asList(cachedReleases).filter((rel) => !rel.draft && apkOf(rel)).sort(newerFirst);
  if (!items.length) {
    root.innerHTML = '<p class="sub">' + t.verEmpty + "</p>";
    return;
  }

  root.innerHTML = items.map((rel, index) => {
    const apk = apkOf(rel);
    const version = rel.tag_name || rel.name || "";
    const size = lang === "ru" ? formatSize(apk.size) : formatSizeEn(apk.size);
    const latest = index === 0
      ? '<span class="ver-badge">' + t.verLatest + "</span>"
      : "";
    const beta = rel.prerelease ? '<span class="ver-badge ver-badge-beta">Beta</span>' : "";
    const notes = (rel.body || "").trim();
    const notesHtml = notes
      ? '<p class="ver-notes">' + notes.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[ch])) + "</p>"
      : "";
    return (
      '<article class="ver-row">' +
        '<div class="ver-main">' +
          '<img src="images/icon.png" alt="">' +
          "<div>" +
            '<div class="ver-title"><strong>VMcraft ' + version + "</strong>" + beta + latest + "</div>" +
            '<div class="ver-meta">' + formatDate(rel.published_at) + (size ? " · " + size : "") + "</div>" +
            notesHtml +
          "</div>" +
        "</div>" +
        '<a class="btn btn-play" href="' + apk.browser_download_url + '">' + t.play + "</a>" +
      "</article>"
    );
  }).join("");
};

async function fetchGithubNewestFirst() {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const data = await tryJson(RELEASES_API + "?per_page=100&page=" + page);
    if (!Array.isArray(data) || !data.length) break;
    all.push(...data);
    cachedReleases = mergeReleases(asList(cachedReleases), data);
    window.renderVersions();
    if (data.length < 100) break;
  }
  return all;
}

async function loadReleases() {
  if (cachedReleases) window.renderVersions();

  // 1) Local mirror first — works even when api.github.com is rate-limited or blocked.
  try {
    const local = await tryJson(LOCAL_RELEASES_URL);
    if (Array.isArray(local) && local.length) {
      cachedReleases = mergeReleases(asList(cachedReleases), local);
      window.renderVersions();
    }
  } catch (_) { /* ignore */ }

  // 2) latest.json feed — tiny raw file, usually reachable when API is not.
  try {
    const feed = await tryJson(LATEST_FEED_URL + "?t=" + Date.now());
    const fromFeed = releaseFromFeed(feed);
    if (fromFeed) {
      cachedReleases = mergeReleases(asList(cachedReleases), [fromFeed]);
      window.renderVersions();
    }
  } catch (_) { /* ignore */ }

  // 3) Live GitHub API for the full history when available.
  let githubOk = false;
  try {
    const github = await fetchGithubNewestFirst();
    githubOk = github.length > 0;
  } catch (_) { /* local/feed fallback already applied */ }

  if (!asList(cachedReleases).length && !githubOk) {
    cachedReleases = "error";
    window.renderVersions();
  }
}

loadReleases();
