/* VMContent on the website: same feed, channels, search and publishing as in the VMcraft app. */
(function () {
  "use strict";

  var C = window.VMC_CONFIG || {};
  var CONFIGURED = !!(C.supabaseUrl && C.anonKey && C.workerUrl);
  var SITE = /^https?:/.test(location.origin) ? location.origin : "https://vmcraft.mineholde.pro";
  // Supabase requests go through VMNet: directly, or through a bridge where supabase.co is blocked.
  var NET = window.VMNet ? window.VMNet.fetch : function (u, o) { return fetch(u, o); };
  var PAGE = 10;
  var MAX_BYTES = 4 * 1024 * 1024 * 1024;
  var MAX_SECONDS = 270;
  var AUTHOR = "author:profiles(id,username,display_name,avatar_key,verified)";
  var CHANNEL_FIELDS = "id,username,display_name,description,avatar_key,verified,banned,subscribers_count,videos_count";
  var VIDEO_FIELDS = "id,author_id,mod_source,mod_id,mod_slug,mod_title,mod_icon,description,storage_key,size_bytes," +
    "thumb_key,duration_sec,status,reject_reason,likes_count,comments_count,views_count,created_at," +
  AUTHOR.replace("profiles", "profiles!videos_author_id_fkey");
  var COMMENT_AUTHOR = "author:accounts!comments_author_id_fkey(id,name,picture," +
    "channel:profiles!profiles_account_fkey(id,username,display_name,avatar_key,verified))";
  var COMMENT_FIELDS = "id,video_id,author_id,parent_id,body,replies_count,created_at," + COMMENT_AUTHOR;
  var C_PAGE = 20;
  var LINK_WARNING = "Вы уверены, что хотите перейти по данной ссылке? Она может быть мошеннической.";
  var MIME_EXT = { "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "video/x-matroska": "mkv", "video/3gpp": "3gp" };
  var USERNAME_RE = /^[a-z0-9_]{3,24}$/;
  var REPORT_REASONS = ["Мат или оскорбления", "Видео не про мод", "Страшный или опасный контент", "Спам или реклама"];

  var main = document.getElementById("vmcMain");
  var modal = document.getElementById("vmcModal");
  var modalBody = document.getElementById("vmcModalBody");
  var toastEl = document.getElementById("vmcToast");
  var accountEl = document.getElementById("vmcAccount");

  var session = loadSession();
  var myChannel = null;
  var myChannelLoaded = false;
  var currentFeed = null;
  var soundOn = false;
  var uploading = false;
  var signInPromptShown = false;
  var refreshPromise = null;

  // ───────────── helpers ─────────────

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function count(n) {
    n = n || 0;
    if (n < 1000) return String(n);
    if (n < 1e6) return (n / 1000).toFixed(1).replace(".0", "") + "K";
    return (n / 1e6).toFixed(1).replace(".0", "") + "M";
  }

  function ago(iso) {
    if (!iso) return "";
    var min = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (min < 1) return "только что";
    if (min < 60) return min + " мин";
    var h = Math.floor(min / 60);
    if (h < 24) return h + " ч";
    var d = Math.floor(h / 24);
    if (d < 30) return d + " дн";
    return new Date(iso).toLocaleDateString("ru-RU", { day: "numeric", month: "short", year: "numeric" });
  }

  function size(bytes) {
    if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + " ГБ";
    return (bytes / 1048576).toFixed(1) + " МБ";
  }

  // Storage links come from the Supabase function: *.workers.dev stalls on Russian mobile networks.
  var STORAGE = C.storageUrl || (C.supabaseUrl || "").replace(/\/+$/, "") + "/functions/v1/vmstorage";

  var mediaLinks = {};
  var mediaUntil = 0;
  function mediaUrl(key) {
    if (!key || key.indexOf("public/") !== 0) return "";
    if (offlineFeed && savedUrls[key]) return savedUrls[key];
    if (mediaLinks[key] && Date.now() < mediaUntil) return mediaLinks[key];
    return STORAGE + "/v/" + key;
  }

  // ───────────── saved videos ─────────────
  // Watched videos stay in the browser, so the feed can still play them when the server
  // does not answer. New videos are added only after the connection is good again.

  var SEEN_KEY = "vmc-seen";
  var SEEN_KEEP = 30;
  var savedUrls = {};
  var offlineFeed = false;

  function seenList() {
    try { return JSON.parse(localStorage.getItem(SEEN_KEY) || "[]") || []; } catch (e) { return []; }
  }

  function rememberSeen(v) {
    if (!v || !v.id || !v.storage_key) return;
    var list = seenList();
    if (list[0] && list[0].id === v.id) { saveSeenFile(v); return; }
    list = list.filter(function (x) { return x.id !== v.id; });
    list.unshift(v);
    try { localStorage.setItem(SEEN_KEY, JSON.stringify(list.slice(0, SEEN_KEEP))); } catch (e) {}
    saveSeenFile(v);
  }

  async function saveSeenFile(v) {
    if (!window.caches || savedUrls[v.storage_key]) return;
    try {
      var cache = await caches.open("vmc-seen");
      if (await cache.match(v.storage_key)) return;
      var url = mediaLinks[v.storage_key];
      if (!url) return;
      var r = await fetch(url);
      if (r.ok) await cache.put(v.storage_key, r);
    } catch (e) {}
  }

  async function savedFeed() {
    if (!window.caches) return [];
    var cache = await caches.open("vmc-seen");
    var out = [];
    var list = seenList();
    for (var i = 0; i < list.length; i++) {
      var v = list[i];
      if (!v.storage_key || savedUrls[v.storage_key]) { if (savedUrls[v.storage_key]) out.push(v); continue; }
      var hit = await cache.match(v.storage_key);
      if (!hit) continue;
      savedUrls[v.storage_key] = URL.createObjectURL(await hit.blob());
      out.push(v);
    }
    return out;
  }

  function pingMs() {
    var t = Date.now();
    return fetch("https://ya.ru/favicon.ico?t=" + t, { mode: "no-cors", cache: "no-store" })
      .then(function () { return Date.now() - t; })
      .catch(function () { return -1; });
  }

  async function speedOk(url) {
    if (!url || url.indexOf("blob:") === 0) return false;
    var t = Date.now();
    try {
      var r = await fetch(url, { headers: { Range: "bytes=0-131071" }, cache: "no-store" });
      if (!r.ok && r.status !== 206) return false;
      var buf = await r.arrayBuffer();
      var ms = Math.max(1, Date.now() - t);
      return buf.byteLength >= 16384 && (buf.byteLength * 1000 / ms) >= 150 * 1024;
    } catch (e) { return false; }
  }

  async function linkGood(videoUrl) {
    var ping = await pingMs();
    if (ping < 0 || ping > 70) return false;
    return speedOk(videoUrl);
  }
  async function warmMedia(keys) {
    var need = [];
    (keys || []).forEach(function (k) {
      if (k && k.indexOf("public/") === 0 && need.indexOf(k) < 0 && !(mediaLinks[k] && Date.now() < mediaUntil)) need.push(k);
    });
    if (!need.length) return;
    try {
      var r = await NET(STORAGE + "/sign", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keys: need })
      });
      if (!r.ok) return;
      var data = await r.json();
      if (!data || !data.urls) return;
      Object.keys(data.urls).forEach(function (k) { mediaLinks[k] = data.urls[k]; });
      mediaUntil = Date.now() + 5 * 60 * 60 * 1000;
    } catch (e) {}
  }

  function videoLink(v) {
    return "/vmcontent/" + encodeURIComponent(v.author ? v.author.username : "_") + "/" + v.id;
  }

  function enc(s) {
    return encodeURIComponent(s);
  }

  async function modrinthSearch(q) {
    var url = "https://api.modrinth.com/v2/search?limit=8&facets=" + enc('[["project_type:mod"]]') + "&query=" + enc(q);
    var last = null;
    for (var i = 0; i < 3; i++) {
      try {
        var ctrl = typeof AbortController === "function" ? new AbortController() : null;
        var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 12000) : null;
        var r = await fetch(url, ctrl ? { cache: "no-store", signal: ctrl.signal } : { cache: "no-store" });
        if (timer) clearTimeout(timer);
        if (!r.ok) throw new Error("modrinth " + r.status);
        return await r.json();
      } catch (e) {
        last = e;
        await new Promise(function (resolve) { setTimeout(resolve, 500 * (i + 1)); });
      }
    }
    throw last || new Error("modrinth");
  }

  function likeSafe(s) {
    return String(s).replace(/[*,()"\\%]/g, " ").trim();
  }

  function plural(n, one, few, many) {
    var m10 = n % 10, m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
    return many;
  }

  function views(n) {
    n = n || 0;
    return count(n) + " " + plural(n, "просмотр", "просмотра", "просмотров");
  }

  /** Escaped text with links that ask before opening. */
  function linkify(text) {
    var re = /\b((?:https?:\/\/|www\.)[^\s<>"']+|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:ru|com|net|org|рф|su|io|me|gg|pro|xyz|info|tk|ly|be|to)(?:\/[^\s<>"']*)?)/gi;
    var out = "", last = 0, m;
    text = String(text == null ? "" : text);
    while ((m = re.exec(text))) {
      var raw = m[0].replace(/[.,!?;:)]+$/, "");
      out += esc(text.slice(last, m.index));
      var href = /^https?:\/\//i.test(raw) ? raw : "https://" + raw;
      out += '<a class="vmc-ext" href="' + esc(href) + '" rel="noopener nofollow ugc">' + esc(raw) + "</a>";
      last = m.index + raw.length;
      re.lastIndex = last;
    }
    return out + esc(text.slice(last));
  }

  function shortText(text, max) {
    text = String(text || "").replace(/\s+/g, " ").trim();
    if (text.length <= max) return text;
    var cut = text.slice(0, max);
    var sp = cut.lastIndexOf(" ");
    if (sp > max * 0.6) cut = cut.slice(0, sp);
    return cut.replace(/[\s.,!?;:—-]+$/, "") + "…";
  }

  /** The first max characters + "… Далее", or the whole linkified text when it is short. */
  function shortened(text, max, moreAttr) {
    text = String(text || "");
    if (text.length <= max) return linkify(text);
    var cut = text.slice(0, max);
    var sp = cut.lastIndexOf(" ");
    if (sp > max * 0.6) cut = cut.slice(0, sp);
    return esc(cut.replace(/[\s.,!?;:]+$/, "")) + '… <button type="button" class="vmc-next" ' + (moreAttr || "") + ">Далее</button>";
  }

  function showImage(url) {
    if (!url) return;
    var box = document.createElement("div");
    box.className = "vmc-fullimg";
    box.innerHTML = '<img src="' + esc(url) + '" alt="">';
    box.onclick = function () { box.remove(); };
    document.body.appendChild(box);
  }

  document.addEventListener("click", function (e) {
    var a = e.target.closest("a.vmc-ext");
    if (!a) return;
    e.preventDefault();
    e.stopPropagation();
    if (confirm(LINK_WARNING + "\n\n" + a.getAttribute("href"))) window.open(a.getAttribute("href"), "_blank", "noopener");
  }, true);

  function deviceId() {
    var id = null;
    try { id = localStorage.getItem("vmc-device"); } catch (e) {}
    if (!id) {
      id = "web-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
      try { localStorage.setItem("vmc-device", id); } catch (e) {}
    }
    return id;
  }

  function browserName() {
    var ua = navigator.userAgent;
    var b = /YaBrowser/.test(ua) ? "Яндекс Браузер" : /Edg\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera"
      : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Браузер";
    var os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows"
      : /Mac OS/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
    return b + (os ? " на " + os : "") + " (сайт)";
  }

  /** Comment authors are Google accounts; the channel, when there is one, wins. */
  function accountName(a) {
    if (!a) return "Удалённый аккаунт";
    if (a.channel) return channelName(a.channel);
    return esc(a.name || "Пользователь");
  }

  function accountAvatar(a, cls) {
    if (a && a.channel) return avatar(a.channel, cls);
    var name = a && a.name ? a.name : "?";
    if (a && a.picture) return '<span class="vmc-avatar ' + (cls || "") + '"><img src="' + esc(a.picture) + '" alt="" referrerpolicy="no-referrer"></span>';
    return '<span class="vmc-avatar ' + (cls || "") + '">' + esc(name.charAt(0).toUpperCase()) + "</span>";
  }

  var BADGE = '<svg class="vmc-badge" viewBox="0 0 24 24" aria-label="Подтверждённый канал"><path fill="#2AABEE" d="M12 1.2l2.38 1.91 3.02-.46 1.11 2.84 2.84 1.11-.46 3.02L22.8 12l-1.91 2.38.46 3.02-2.84 1.11-1.11 2.84-3.02-.46L12 22.8l-2.38-1.91-3.02.46-1.11-2.84-2.84-1.11.46-3.02L1.2 12l1.91-2.38-.46-3.02 2.84-1.11 1.11-2.84 3.02.46z"/><path d="m7.8 12.2 2.8 2.8 5.6-5.8" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function channelName(c) {
    if (!c) return "Удалённый канал";
    return esc(c.display_name || "@" + c.username) + (c.verified ? BADGE : "");
  }

  function avatar(c, cls) {
    var name = c ? (c.display_name || c.username || "?") : "?";
    var img = c && mediaUrl(c.avatar_key);
    if (img) return '<span class="vmc-avatar ' + (cls || "") + '"><img src="' + esc(img) + '" alt=""></span>';
    return '<span class="vmc-avatar ' + (cls || "") + '">' + esc(name.charAt(0).toUpperCase()) + "</span>";
  }

  var GOOGLE_LOGO = '<svg class="vmc-glogo" viewBox="0 0 48 48" aria-hidden="true">' +
    '<path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>' +
    '<path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>' +
    '<path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>' +
    '<path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';

  /** Center-crops an image file to a 512×512 JPEG blob. */
  function logoBlob(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var side = Math.min(img.naturalWidth, img.naturalHeight);
        var canvas = document.createElement("canvas");
        canvas.width = canvas.height = 256;
        canvas.getContext("2d").drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 256, 256);
        canvas.toBlob(function (b) { b ? resolve(b) : reject(new Error("canvas")); }, "image/jpeg", 0.8);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject({ user: "Не удалось открыть картинку" }); };
      img.src = url;
    });
  }

  async function uploadLogo(blob) {
    var token = await accessToken(false);
    var r = await NET(STORAGE + "/avatar-url", {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ ext: "jpg", size: blob.size })
    });
    var text = await r.text();
    if (!r.ok) throw ApiError(r.status, text);
    var ticket = JSON.parse(text);
    var put = await fetch(ticket.url, { method: "PUT", headers: { "Content-Type": ticket.contentType }, body: blob });
    if (!put.ok) throw ApiError(put.status, await put.text());
    return ticket.key;
  }

  function toast(text) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimeout(toast.t);
    toast.t = setTimeout(function () { toastEl.hidden = true; }, 3500);
  }

  function openModal(html, onClose) {
    modalBody.innerHTML = html;
    modal.classList.remove("is-sheet");
    modal.hidden = false;
    modal.onclose = onClose || null;
    document.documentElement.classList.add("vmc-modal-open");
  }

  function closeModal() {
    if (uploading) return;
    modal.hidden = true;
    modalBody.innerHTML = "";
    document.documentElement.classList.remove("vmc-modal-open");
    if (modal.onclose) { var f = modal.onclose; modal.onclose = null; f(); }
  }

  document.getElementById("vmcModalClose").addEventListener("click", closeModal);
  modal.addEventListener("click", function (e) { if (e.target === modal) closeModal(); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && !modal.hidden) closeModal(); });

  // ───────────── session / API ─────────────

  function loadSession() {
    try { return JSON.parse(localStorage.getItem("vmc-session") || "null"); } catch (e) { return null; }
  }

  function saveSession(s) {
    session = {
      access_token: s.access_token,
      refresh_token: s.refresh_token,
      expires_at: Math.floor(Date.now() / 1000) + (s.expires_in || 3600),
      user_id: s.user && s.user.id,
      email: s.user && s.user.email || (session && session.email) || ""
    };
    try { localStorage.setItem("vmc-session", JSON.stringify(session)); } catch (e) {}
  }

  function signOut() {
    session = null;
    myChannel = null;
    myChannelLoaded = true;
    try { localStorage.removeItem("vmc-session"); } catch (e) {}
    renderAccount();
  }

  function ApiError(status, text) {
    var e = new Error("HTTP " + status);
    e.status = status;
    try {
      var o = JSON.parse(text);
      var m = o.message || o.msg || o.error_description || (typeof o.error === "string" ? o.error : "");
      var i = m.indexOf("VM_REJECT:");
      if (i >= 0) e.user = m.slice(i + 10).trim();
      else if (o.error && !o.message && !o.msg && !o.error_description) e.user = o.error;
    } catch (x) {}
    return e;
  }

  function errText(e) {
    if (e && e.user) return e.user;
    if (e && (e.status === 401 || e.status === 403)) return "Нужно войти заново";
    if (e && e.status) return "Ошибка сервера (" + e.status + ")";
    return "Нет связи с сервером";
  }

  async function rawFetch(method, path, body, token, headers) {
    var h = Object.assign({ apikey: C.anonKey, Authorization: "Bearer " + (token || C.anonKey), Accept: "application/json" }, headers || {});
    if (body !== undefined) h["Content-Type"] = "application/json";
    var r = await NET(C.supabaseUrl.replace(/\/+$/, "") + path, {
      method: method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined
    });
    var text = await r.text();
    if (!r.ok) throw ApiError(r.status, text);
    return text ? JSON.parse(text) : null;
  }

  async function accessToken(force) {
    if (!session) return null;
    if (!force && session.expires_at - Date.now() / 1000 > 60) return session.access_token;
    if (!refreshPromise) {
      refreshPromise = rawFetch("POST", "/auth/v1/token?grant_type=refresh_token", { refresh_token: session.refresh_token })
        .then(function (s) { saveSession(s); return session.access_token; })
        .catch(function (e) { if (e.status === 400 || e.status === 401) signOut(); throw e; })
        .finally(function () { refreshPromise = null; });
    }
    return refreshPromise;
  }

  async function rest(method, path, body, headers) {
    var token = await accessToken(false);
    try {
      return await rawFetch(method, path, body, token, headers);
    } catch (e) {
      if (e.status === 401 && token) return rawFetch(method, path, body, await accessToken(true), headers);
      throw e;
    }
  }

  function rpc(fn, args) {
    return rest("POST", "/rest/v1/rpc/" + fn, args || {});
  }

  var MINIMAL = { Prefer: "return=minimal" };
  var IGNORE_DUP = { Prefer: "return=minimal,resolution=ignore-duplicates" };

  async function videos(filter) {
    var list = await rest("GET", "/rest/v1/videos?select=" + VIDEO_FIELDS + filter);
    var keys = [];
    list.forEach(function (v) {
      keys.push(v.thumb_key, v.storage_key);
      if (v.author) keys.push(v.author.avatar_key);
    });
    await warmMedia(keys);
    if (session && list.length) {
      var liked = await rest("GET", "/rest/v1/likes?select=video_id&user_id=eq." + session.user_id +
        "&video_id=in.(" + list.map(function (v) { return v.id; }).join(",") + ")");
      var set = {};
      liked.forEach(function (r) { set[r.video_id] = true; });
      list.forEach(function (v) { v.liked = !!set[v.id]; });
    }
    return list;
  }

  function myEmail() {
    if (session && session.email) return session.email;
    try {
      var p = session.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      return JSON.parse(decodeURIComponent(escape(atob(p)))).email || "";
    } catch (e) { return ""; }
  }

  function registerDevice() {
    if (!session) return;
    rest("POST", "/rest/v1/account_devices?on_conflict=user_id,device_id", {
      user_id: session.user_id, device_id: deviceId(), name: browserName(), platform: "web", last_seen: new Date().toISOString()
    }, { Prefer: "return=minimal,resolution=merge-duplicates" }).catch(function () {});
  }

  async function loadMyChannel() {
    if (!session) { myChannel = null; myChannelLoaded = true; renderAccount(); return null; }
    var rows = await rest("GET", "/rest/v1/profiles?select=" + CHANNEL_FIELDS + "&id=eq." + session.user_id);
    if (rows[0]) await warmMedia([rows[0].avatar_key]);
    myChannel = rows[0] || null;
    myChannelLoaded = true;
    renderAccount();
    return myChannel;
  }

  // ───────────── Google sign-in ─────────────

  var FIREBASE_SDK = "https://www.gstatic.com/firebasejs/10.14.1/";

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error("script")); };
      document.head.appendChild(s);
    });
  }

  /** Google's sign-in popup through Firebase Auth; only its Google id_token is used, for Supabase. */
  async function loadFirebaseAuth() {
    if (!window.firebase || !firebase.auth) {
      await loadScript(FIREBASE_SDK + "firebase-app-compat.js");
      await loadScript(FIREBASE_SDK + "firebase-auth-compat.js");
    }
    if (!firebase.apps.length) firebase.initializeApp(C.firebase);
    await firebase.auth().setPersistence(firebase.auth.Auth.Persistence.NONE);
    return firebase.auth();
  }

  function canSignIn() { return !!(C.firebase && C.firebase.apiKey); }

  async function signIn(after) {
    if (!canSignIn()) { toast("Вход ещё не настроен"); return; }
    openModal('<h2>Вход в VMContent</h2><p class="vmc-muted">Войди с помощью Google — тот же аккаунт, что и в приложении VMcraft. ' +
      'Канал и подписки синхронизируются между телефоном и сайтом.</p>' +
      '<button type="button" class="vmc-signin vmc-signin-big" id="vmcGbtn" disabled><span class="vmc-g">' + GOOGLE_LOGO + '</span>Загрузка…</button>');
    var btn = document.getElementById("vmcGbtn");
    var auth;
    try {
      auth = await loadFirebaseAuth();
    } catch (e) {
      btn.lastChild.textContent = "Вход недоступен. Отключи блокировщик рекламы";
      return;
    }
    btn.disabled = false;
    btn.lastChild.textContent = "Войти через Google";
    btn.onclick = async function () {
      btn.disabled = true;
      try {
        var provider = new firebase.auth.GoogleAuthProvider();
        provider.setCustomParameters({ prompt: "select_account" });
        var result = await auth.signInWithPopup(provider);
        var idToken = result.credential && result.credential.idToken;
        auth.signOut().catch(function () {});
        if (!idToken) throw { user: "Google не вернул данные входа" };
        var s = await rawFetch("POST", "/auth/v1/token?grant_type=id_token", { provider: "google", id_token: idToken });
        saveSession(s);
        closeModal();
        registerDevice();
        await loadMyChannel();
        route();
        if (after) after();
      } catch (e) {
        btn.disabled = false;
        if (e && (e.code === "auth/popup-closed-by-user" || e.code === "auth/cancelled-popup-request")) return;
        if (e && e.code === "auth/popup-blocked") { toast("Браузер заблокировал окно входа. Разреши всплывающие окна"); return; }
        toast("Не удалось войти: " + (e && e.code ? e.code : errText(e)));
      }
    };
  }

  /** Signed in with Google → then(). Likes, subscriptions and comments don't need a channel. */
  async function ensureSignedIn(then) {
    if (!CONFIGURED) { toast("Сервер VMContent ещё подключается"); return; }
    if (!session) { signIn(function () { ensureSignedIn(then); }); return; }
    try {
      if (!myChannelLoaded) await loadMyChannel();
    } catch (e) {}
    if (myChannel && myChannel.banned) { toast("Канал заблокирован за нарушения правил"); return; }
    then();
  }

  /** Signed in + owns a channel → then(). fromPlus offers "Создать канал" first. */
  async function ensureChannel(fromPlus, then) {
    if (!CONFIGURED) { toast("Сервер VMContent ещё подключается"); return; }
    if (!session) {
      var go = function () { signIn(function () { ensureChannel(false, then); }); };
      if (fromPlus) {
        openModal('<h2>Свой канал в VMContent</h2><p class="vmc-muted">Чтобы выкладывать обзоры, создай канал. Он привязывается к аккаунту Google: ' +
          'войди в приложении VMcraft на телефоне — и канал будет там же. На один аккаунт Google — один канал.</p>' +
          '<button type="button" class="btn btn-play vmc-wide" id="vmcOfferGo">Создать канал</button>');
        document.getElementById("vmcOfferGo").onclick = go;
      } else {
        go();
      }
      return;
    }
    try {
      if (!myChannelLoaded || !myChannel) await loadMyChannel();
    } catch (e) {
      toast(errText(e));
      return;
    }
    if (!myChannel) { channelForm(null, then); return; }
    if (myChannel.banned) { toast("Канал заблокирован за нарушения правил"); return; }
    then();
  }

  // ───────────── channel form ─────────────

  function channelForm(current, then) {
    var creating = !current;
    openModal(
      "<h2>" + (creating ? "Новый канал" : "Изменить канал") + "</h2>" +
      '<div class="vmc-logo-pick"><label class="vmc-logo-preview" id="vmcLogoPreview">' + (current && current.avatar_key ? avatar(current, "is-big") : '<span class="vmc-avatar is-big">+</span>') +
      '<input type="file" id="vmcLogoFile" accept="image/jpeg,image/png,image/webp" hidden></label>' +
      '<div><label class="vmc-link vmc-link-blue" for="vmcLogoFile">Выбрать логотип канала</label>' +
      '<button type="button" class="vmc-link" id="vmcLogoRemove"' + (current && current.avatar_key ? "" : " hidden") + ">Убрать логотип</button></div></div>" +
      '<label class="vmc-label">Название канала<input class="search vmc-input" id="vmcName" maxlength="32" placeholder="Например: Мир модов" value="' + esc(current ? current.display_name : "") + '"></label>' +
      '<label class="vmc-label">Username — по нему тебя найдут и откроют ссылку<div class="vmc-at"><span>@</span><input class="search vmc-input" id="vmcUser" maxlength="24" autocapitalize="off" spellcheck="false" placeholder="mir_modov" value="' + esc(current ? current.username : "") + '"></div></label>' +
      '<div class="vmc-status" id="vmcUserStatus"></div>' +
      '<label class="vmc-label">Описание канала<textarea class="search vmc-input vmc-textarea" id="vmcChDesc" maxlength="300" placeholder="О чём твой канал: какие моды обозреваешь">' + esc(current ? current.description : "") + "</textarea></label>" +
      (creating ? '<label class="vmc-check"><input type="checkbox" id="vmcRules"> Мне уже есть 12 лет, я принимаю <a href="/privacy.html#vmcontent" target="_blank">правила VMContent</a></label>' : "") +
      '<div class="vmc-error" id="vmcFormError"></div>' +
      '<button type="button" class="btn btn-play vmc-wide" id="vmcSave">' + (creating ? "Создать канал" : "Сохранить") + "</button>"
    );
    var nameIn = document.getElementById("vmcName");
    var userIn = document.getElementById("vmcUser");
    var status = document.getElementById("vmcUserStatus");
    var error = document.getElementById("vmcFormError");
    var timer = null;
    var newLogo = null;
    var removeLogo = false;
    var logoPreview = document.getElementById("vmcLogoPreview");
    var logoRemove = document.getElementById("vmcLogoRemove");
    document.getElementById("vmcLogoFile").addEventListener("change", function () {
      var f = this.files[0];
      if (!f) return;
      logoBlob(f).then(function (b) {
        newLogo = b;
        removeLogo = false;
        var old = logoPreview.querySelector(".vmc-avatar");
        old.innerHTML = '<img src="' + URL.createObjectURL(b) + '" alt="">';
        logoRemove.hidden = false;
      }).catch(function (e) { error.textContent = errText(e); });
    });
    logoRemove.onclick = function () {
      newLogo = null;
      removeLogo = true;
      logoPreview.querySelector(".vmc-avatar").textContent = "+";
      logoRemove.hidden = true;
    };
    userIn.addEventListener("input", function () {
      var v = userIn.value.toLowerCase().replace(/[^a-z0-9_]/g, "");
      if (v !== userIn.value) userIn.value = v;
      error.textContent = "";
      clearTimeout(timer);
      if (!creating && v === current.username) { status.textContent = ""; return; }
      if (!USERNAME_RE.test(v)) { setStatus("3–24 символа: латинские буквы, цифры и _", false); return; }
      setStatus("Проверяю…", true);
      timer = setTimeout(async function () {
        try {
          var problem = await rpc("vm_username_problem", { name: v });
          if (userIn.value !== v) return;
          if (problem) setStatus(problem, false); else setStatus("@" + v + " свободен", true);
        } catch (e) { setStatus(errText(e), false); }
      }, 450);
    });
    function setStatus(text, ok) {
      status.textContent = text;
      status.className = "vmc-status " + (ok ? "is-ok" : "is-bad");
    }
    document.getElementById("vmcSave").onclick = async function () {
      var btn = this;
      var name = nameIn.value.trim().replace(/\s+/g, " ");
      var username = userIn.value.trim();
      var description = document.getElementById("vmcChDesc").value.trim();
      if (name.length < 2 || name.length > 32) { error.textContent = "Название: от 2 до 32 символов"; return; }
      if (!USERNAME_RE.test(username)) { error.textContent = "3–24 символа: латинские буквы, цифры и _"; return; }
      if (creating && !document.getElementById("vmcRules").checked) { error.textContent = "Отметь, что принимаешь правила"; return; }
      btn.disabled = true;
      try {
        if (creating || username !== current.username) {
          var problem = await rpc("vm_username_problem", { name: username });
          if (problem) throw { user: problem };
        }
        if (creating) {
          await rest("POST", "/rest/v1/profiles", { id: session.user_id, display_name: name, username: username, description: description, accepted_rules_at: new Date().toISOString() }, MINIMAL);
          creating = false;
          current = { username: username };
        } else {
          await rest("PATCH", "/rest/v1/profiles?id=eq." + session.user_id, { display_name: name, username: username, description: description }, MINIMAL);
        }
        if (newLogo) {
          var key = await uploadLogo(newLogo);
          await rest("PATCH", "/rest/v1/profiles?id=eq." + session.user_id, { avatar_key: key }, MINIMAL);
          newLogo = null;
        } else if (removeLogo) {
          await rest("PATCH", "/rest/v1/profiles?id=eq." + session.user_id, { avatar_key: null }, MINIMAL);
        }
        await loadMyChannel();
        closeModal();
        if (!current.id) toast("Канал создан!");
        if (then) then();
      } catch (e) {
        error.textContent = errText(e);
        btn.disabled = false;
      }
    };
  }

  // ───────────── sidebar account ─────────────

  function renderAccount() {
    if (!CONFIGURED) { accountEl.innerHTML = ""; return; }
    if (!session) {
      accountEl.innerHTML = '<button type="button" class="vmc-signin" id="vmcSignIn"><span class="vmc-g">' + GOOGLE_LOGO + '</span>Войти через Google</button>';
      document.getElementById("vmcSignIn").onclick = function () { signIn(); };
    } else if (myChannel) {
      accountEl.innerHTML = '<a class="vmc-me" data-link href="/vmcontent/' + esc(myChannel.username) + '">' + avatar(myChannel) +
        '<span class="vmc-me-name">' + channelName(myChannel) + '<small>@' + esc(myChannel.username) + "</small></span></a>" +
        '<button type="button" class="vmc-link" id="vmcOut">Выйти</button>';
      document.getElementById("vmcOut").onclick = function () { signOut(); route(); };
    } else {
      accountEl.innerHTML = '<button type="button" class="vmc-signin" id="vmcCreate">+ Создать канал</button>' +
        '<button type="button" class="vmc-link" id="vmcOut">Выйти</button>';
      document.getElementById("vmcCreate").onclick = function () { ensureChannel(false, route); };
      document.getElementById("vmcOut").onclick = function () { signOut(); route(); };
    }
  }

  document.getElementById("vmcMyChannel").onclick = function () {
    ensureChannel(false, function () { go("/vmcontent/" + myChannel.username); });
  };
  document.getElementById("vmcUpload").onclick = function () {
    ensureChannel(true, openUpload);
  };

  // ───────────── router ─────────────

  function go(path) {
    if (path === location.pathname + location.search) { route(); return; }
    history.pushState(null, "", path);
    route();
  }

  document.addEventListener("click", function (e) {
    var a = e.target.closest("a[data-link]");
    if (a && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.button === 0) {
      e.preventDefault();
      if (!modal.hidden) closeModal();
      go(a.getAttribute("href"));
      return;
    }
    var b = e.target.closest("[data-go]");
    if (b) go(b.getAttribute("data-go"));
  });
  window.addEventListener("popstate", route);
  window.addEventListener("beforeunload", function (e) {
    if (uploading) { e.preventDefault(); e.returnValue = ""; }
  });

  function setActiveSide(name) {
    document.querySelectorAll(".vmc-side-btn").forEach(function (b) {
      b.classList.toggle("is-on", b.getAttribute("data-go") === name);
    });
  }

  function route() {
    if (currentFeed) { currentFeed.destroy(); currentFeed = null; }
    var parts = location.pathname.replace(/^\/vmcontent\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
    if (!CONFIGURED) {
      main.innerHTML = '<div class="vmc-empty"><h1>VMContent</h1><p>Видео-обзоры модов от игроков VMcraft. Сервер подключается — загляни чуть позже.</p></div>';
      return;
    }
    if (!parts.length) { setActiveSide("/vmcontent/"); renderFeed(); return; }
    if (parts[0] === "search") { setActiveSide("/vmcontent/search"); renderSearch(); return; }
    setActiveSide("");
    if (parts.length === 1) renderChannel(parts[0]);
    else renderVideoPage(parts[0], parts[1]);
  }

  // ───────────── feed ─────────────

  var ICON = {
    heart: '<svg viewBox="0 0 24 24"><path d="M12 20.5s-7.5-4.6-9.3-9.2C1.4 7.9 3.6 4.5 7 4.5c2 0 3.5 1.1 5 3 1.5-1.9 3-3 5-3 3.4 0 5.6 3.4 4.3 6.8-1.8 4.6-9.3 9.2-9.3 9.2z"/></svg>',
    comment: '<svg viewBox="0 0 24 24"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v9a2.5 2.5 0 0 1-2.5 2.5H10l-4.6 3.6c-.5.4-1.4 0-1.4-.7z"/></svg>',
    share: '<svg viewBox="0 0 24 24"><path d="M13.5 4.2c0-.86 1.02-1.31 1.66-.73l7.1 6.5c.43.4.43 1.08 0 1.47l-7.1 6.5c-.64.59-1.66.13-1.66-.73V14C8.2 14 4.9 15.6 2.4 19.4c-.25.38-.84.18-.8-.27C2.2 12.3 6.4 8.6 13.5 8.1z"/></svg>',
    more: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="2.2"/><circle cx="12" cy="12" r="2.2"/><circle cx="19" cy="12" r="2.2"/></svg>',
    muted: '<svg viewBox="0 0 24 24"><path d="M4 9h3.5L12 5v14l-4.5-4H4z"/><path d="m16 9 5 6m0-6-5 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    sound: '<svg viewBox="0 0 24 24"><path d="M4 9h3.5L12 5v14l-4.5-4H4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>'
  };

  function itemHtml(v, i) {
    return '<section class="vmc-item" data-index="' + i + '">' +
      '<div class="vmc-player">' +
      '<video playsinline loop preload="none" controlslist="nodownload noplaybackrate" disablepictureinpicture poster="' + esc(mediaUrl(v.thumb_key)) + '"></video>' +
      '<button type="button" class="vmc-speed" aria-label="Скорость 2x">2x</button>' +
      '<button type="button" class="vmc-sound" aria-label="Звук">' + (soundOn ? ICON.sound : ICON.muted) + "</button>" +
      '<div class="vmc-info">' +
      '<a class="vmc-author" data-link href="/vmcontent/' + esc(v.author ? v.author.username : "") + '">' + avatar(v.author) + "<b>" + channelName(v.author) + "</b></a>" +
      '<button type="button" class="vmc-mod" data-act="mod">' + (v.mod_icon ? '<img src="' + esc(v.mod_icon) + '" alt="">' : "") + "<span>" + esc(v.mod_title) + "</span></button>" +
      '<p class="vmc-desc" data-act="desc">' + (v.description ? shortened(v.description, 70) : views(v.views_count) + " · Подробнее") + "</p>" +
      '<button type="button" class="vmc-install" data-act="install">Установить в VMcraft</button>' +
      "</div>" +
      '<div class="vmc-progress" role="slider" aria-label="Перемотка"><i></i></div>' +
      "</div>" +
      '<div class="vmc-actions">' +
      '<button type="button" class="vmc-act' + (v.liked ? " is-liked" : "") + '" data-act="like">' + ICON.heart + '<span>' + count(v.likes_count) + "</span></button>" +
      '<button type="button" class="vmc-act" data-act="comments">' + ICON.comment + "<span>" + count(v.comments_count) + "</span></button>" +
      '<button type="button" class="vmc-act" data-act="share">' + ICON.share + "<span>Ссылка</span></button>" +
      '<button type="button" class="vmc-act" data-act="more">' + ICON.more + "</button>" +
      "</div></section>";
  }

  function bindSpeed(node, video) {
    var btn = node.querySelector(".vmc-speed");
    function reset() {
      video.playbackRate = 1;
      btn.classList.remove("is-on");
    }
    video.addEventListener("contextmenu", function (e) { e.preventDefault(); });
    node._vmResetSpeed = reset;
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      var on = !btn.classList.contains("is-on");
      video.playbackRate = on ? 2 : 1;
      btn.classList.toggle("is-on", on);
    });
  }

  // ───────────── preloading ─────────────
  // The next videos are downloaded into memory only after the one being watched is fully
  // buffered, so on a slow connection they never take speed away from it.

  var PRELOAD_AHEAD = 2;
  var PRELOAD_KEEP = 5;
  var PRELOAD_PART = 512 * 1024;
  var preloaded = {};
  var preloadOrder = [];
  var preloadFailed = {};
  var preloadJob = null;

  function isBlob(video) {
    return (video.getAttribute("src") || "").indexOf("blob:") === 0;
  }

  function fullyBuffered(video) {
    if (isBlob(video)) return true;
    var d = video.duration, b = video.buffered;
    if (!d || !isFinite(d) || !b.length) return false;
    for (var k = 0; k < b.length; k++) {
      if (b.start(k) <= video.currentTime + 0.5 && b.end(k) >= d - 0.5) return true;
    }
    return false;
  }

  // Mobile networks often drop long downloads midway, so a part resumes from the last byte received.
  async function downloadPart(url, from, to, signal) {
    var chunks = [], got = 0, tries = 0;
    while (from + got <= to) {
      try {
        var r = await fetch(url, { headers: { Range: "bytes=" + (from + got) + "-" + to }, signal: signal });
        if (r.status !== 206) throw new Error("HTTP " + r.status);
        var reader = r.body.getReader();
        for (;;) {
          var step = await reader.read();
          if (step.done) break;
          chunks.push(step.value);
          got += step.value.byteLength;
        }
        if (from + got <= to) throw new Error("short read");
      } catch (e) {
        if (signal.aborted || ++tries > 4) throw e;
        await new Promise(function (res) { setTimeout(res, 1000 * tries); });
      }
    }
    return chunks;
  }

  async function downloadVideo(url, size, signal) {
    if (!size) {
      var whole = await fetch(url, { signal: signal });
      if (!whole.ok) throw new Error("HTTP " + whole.status);
      return await whole.blob();
    }
    var parts = Math.min(3, Math.max(1, Math.ceil(size / PRELOAD_PART)));
    var step = Math.ceil(size / parts);
    var jobs = [];
    for (var k = 0; k < parts; k++) {
      var from = k * step, to = Math.min(size, from + step) - 1;
      jobs.push(downloadPart(url, from, to, signal));
    }
    var chunks = [].concat.apply([], await Promise.all(jobs));
    var total = chunks.reduce(function (a, b) { return a + b.byteLength; }, 0);
    if (total !== size) throw new Error("size mismatch");
    return new Blob(chunks, { type: "video/mp4" });
  }

  function rememberPreload(key, url, keep) {
    preloaded[key] = url;
    preloadOrder.push(key);
    for (var j = 0; preloadOrder.length > PRELOAD_KEEP && j < preloadOrder.length; ) {
      var old = preloadOrder[j];
      if (keep.indexOf(old) >= 0) { j++; continue; }
      preloadOrder.splice(j, 1);
      URL.revokeObjectURL(preloaded[old]);
      delete preloaded[old];
    }
  }

  function cancelPreload() {
    if (preloadJob) { preloadJob.ctrl.abort(); preloadJob = null; }
  }

  var LOAD_HTML = '<div class="vmc-load" role="status" aria-live="polite">' +
    '<b>VMContent</b>' +
    '<canvas width="7" height="7" aria-hidden="true"></canvas>' +
    '<span>Загрузка ленты</span></div>';
  // 7x7 white pixel arc, 10 frames, one step every 100 ms, same pace as the Bedrock launch circle.
  var SPIN_FRAMES = [
    ["..###..", ".#...#.", "#.....#", "#.....#", ".......", ".......", "......."],
    ["..###..", ".#...#.", "......#", "......#", "......#", ".....#.", "......."],
    ["...##..", ".....#.", "......#", "......#", "......#", ".....#.", "...##.."],
    ["....#..", ".....#.", "......#", "......#", "......#", ".....#.", "..###.."],
    [".......", ".......", "......#", "......#", "#.....#", ".#...#.", "..###.."],
    [".......", ".......", ".......", "#.....#", "#.....#", ".#...#.", "..###.."],
    [".......", ".#.....", "#......", "#......", "#......", ".#...#.", "..###.."],
    ["..#....", ".#.....", "#......", "#......", "#......", ".#.....", "..###.."],
    ["..##...", ".#.....", "#......", "#......", "#......", ".#.....", "..#...."],
    ["..###..", ".#...#.", "#......", "#......", "#......", ".#.....", "......."]
  ];
  var spinTimer = null;

  function stopSpin() {
    if (spinTimer) { clearInterval(spinTimer); spinTimer = null; }
  }

  function startSpin(canvas) {
    stopSpin();
    if (!canvas || !canvas.getContext) return;
    var ctx = canvas.getContext("2d");
    var frame = 0;
    function draw() {
      ctx.clearRect(0, 0, 7, 7);
      ctx.fillStyle = "#fff";
      var rows = SPIN_FRAMES[frame];
      for (var y = 0; y < 7; y++) {
        for (var x = 0; x < 7; x++) if (rows[y].charAt(x) === "#") ctx.fillRect(x, y, 1, 1);
      }
      frame = (frame + 1) % SPIN_FRAMES.length;
    }
    draw();
    var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reduce) spinTimer = setInterval(draw, 100);
  }

  function mountFeed(container, opts) {
    var st = { videos: [], loading: false, end: !opts.loader, offset: 0, active: -1 };
    container.className = "vmc-feed";
    if (opts.loader && !(opts.initial && opts.initial.length)) {
      container.innerHTML = LOAD_HTML;
      startSpin(container.querySelector("canvas"));
    }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting && en.intersectionRatio >= 0.6) activate(+en.target.getAttribute("data-index"));
      });
    }, { root: container, threshold: [0.6] });

    function add(list) {
      var loading = container.querySelector(".vmc-load");
      if (loading && list.length) { stopSpin(); loading.remove(); }
      list.forEach(function (v) {
        if (st.videos.some(function (x) { return x.id === v.id; })) return;
        var i = st.videos.length;
        st.videos.push(v);
        var tmp = document.createElement("div");
        tmp.innerHTML = itemHtml(v, i);
        var node = tmp.firstChild;
        bindItem(node, v);
        container.appendChild(node);
        io.observe(node);
      });
    }

    async function more() {
      if (st.loading || st.end) return;
      st.loading = true;
      try {
        var page = await opts.loader(st.offset);
        st.offset += page.length;
        if (page.length < PAGE) st.end = true;
        add(page);
      } catch (e) {
        toast(errText(e));
      } finally {
        st.loading = false;
      }
      if (!st.videos.length) {
        stopSpin();
        container.innerHTML = '<div class="vmc-empty"><p>' + esc(opts.empty || "Пока нет обзоров") + "</p></div>";
      }
    }

    function dropSource(video) {
      if (!video.getAttribute("src")) return;
      video.pause();
      video.removeAttribute("src");
      video.load();
    }

    // Only the watched video streams from the network; neighbours start only from memory.
    function setSources() {
      var i = st.active;
      container.querySelectorAll(".vmc-item").forEach(function (node) {
        var idx = +node.getAttribute("data-index");
        var video = node.querySelector("video");
        var v = st.videos[idx];
        var ready = v && preloaded[v.storage_key];
        if (idx === i) {
          if (ready && video.getAttribute("src") !== ready && !(video.currentTime > 0)) {
            video.src = ready;
          } else if (!video.getAttribute("src")) {
            var url = v && mediaUrl(v.storage_key);
            if (url) { video.src = url; video.preload = "auto"; }
          }
        } else if (Math.abs(idx - i) <= 1 && ready) {
          if (video.getAttribute("src") !== ready) { video.src = ready; video.preload = "auto"; }
        } else {
          dropSource(video);
        }
      });
    }

    function preloadTick() {
      var watching = st.active >= 0 ? container.querySelector('.vmc-item[data-index="' + st.active + '"] video') : null;
      if (watching && st.videos[st.active] && fullyBuffered(watching)) rememberSeen(st.videos[st.active]);
      if (preloadJob || st.active < 0 || document.hidden) return;
      if (navigator.connection && navigator.connection.saveData) return;
      var node = container.querySelector('.vmc-item[data-index="' + st.active + '"]');
      if (!node || !fullyBuffered(node.querySelector("video"))) return;
      for (var k = 1; k <= PRELOAD_AHEAD; k++) {
        var v = st.videos[st.active + k];
        if (!v) return;
        var key = v.storage_key;
        if (!key || preloaded[key] || Date.now() - (preloadFailed[key] || 0) < 30000) continue;
        var url = mediaUrl(key);
        if (!url) continue;
        var job = { key: key, ctrl: new AbortController() };
        preloadJob = job;
        downloadVideo(url, v.size_bytes, job.ctrl.signal).then(function (blob) {
          if (preloadJob !== job) return;
          var keep = [];
          for (var n = st.active - 1; n <= st.active + PRELOAD_AHEAD; n++) {
            if (st.videos[n]) keep.push(st.videos[n].storage_key);
          }
          rememberPreload(job.key, URL.createObjectURL(blob), keep);
          setSources();
        }).catch(function (e) {
          if (preloadJob === job && !(e && e.name === "AbortError")) preloadFailed[job.key] = Date.now();
        }).finally(function () {
          if (preloadJob === job) preloadJob = null;
        });
        return;
      }
    }
    var preloadTimer = setInterval(preloadTick, 1000);

    function activate(i) {
      if (i === st.active) return;
      st.active = i;
      var watched = st.videos[i];
      if (preloadJob && watched && preloadJob.key === watched.storage_key) cancelPreload();
      setSources();
      container.querySelectorAll(".vmc-item").forEach(function (node) {
        var idx = +node.getAttribute("data-index");
        var video = node.querySelector("video");
        if (idx === i) {
          countView(st.videos[idx]);
          if (node._vmResetSpeed) node._vmResetSpeed();
          else video.playbackRate = 1;
          video.muted = !soundOn;
          var p = video.play();
          if (p && p.catch) p.catch(function () {});
        } else {
          video.pause();
        }
      });
      if (i >= st.videos.length - 3) more();
    }

    function bindItem(node, v) {
      var video = node.querySelector("video");
      var progress = node.querySelector(".vmc-progress");
      video.addEventListener("click", function () {
        if (video.paused) video.play().catch(function () {}); else video.pause();
      });
      video.addEventListener("timeupdate", function () {
        if (video.duration) progress.firstChild.style.width = (video.currentTime / video.duration * 100) + "%";
      });
      function seekTo(clientX) {
        var r = progress.getBoundingClientRect();
        if (video.duration) video.currentTime = Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * video.duration;
      }
      progress.addEventListener("pointerdown", function (e) {
        e.preventDefault();
        e.stopPropagation();
        progress.setPointerCapture(e.pointerId);
        seekTo(e.clientX);
      });
      progress.addEventListener("pointermove", function (e) {
        if (progress.hasPointerCapture(e.pointerId)) seekTo(e.clientX);
      });
      bindSpeed(node, video);
      node.querySelector(".vmc-sound").addEventListener("click", function () {
        soundOn = !soundOn;
        container.querySelectorAll("video").forEach(function (x) { x.muted = !soundOn; });
        container.querySelectorAll(".vmc-sound").forEach(function (b) { b.innerHTML = soundOn ? ICON.sound : ICON.muted; });
      });
      node.addEventListener("click", function (e) {
        if (e.target.closest(".vmc-author")) sourceVideo = v.id;
        var el = e.target.closest("[data-act]");
        if (!el) return;
        var act = el.getAttribute("data-act");
        if (act === "like") toggleLike(v, el);
        else if (act === "comments") openComments(v, node);
        else if (act === "share") share(v);
        else if (act === "more") moreMenu(v, node);
        else if (act === "mod") go("/vmcontent/search?mod=" + enc(v.mod_id) + "&t=" + enc(v.mod_title));
        else if (act === "desc") showDescription(v);
        else if (act === "install") installInfo(v);
      });
    }

    function onKey(e) {
      if (!modal.hidden || /input|textarea/i.test(document.activeElement.tagName)) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        container.scrollBy({ top: (e.key === "ArrowDown" ? 1 : -1) * container.clientHeight, behavior: "smooth" });
      }
    }
    document.addEventListener("keydown", onKey);

    add(opts.initial || []);
    if (opts.loader) more();
    else if (!st.videos.length) container.innerHTML = '<div class="vmc-empty"><p>' + esc(opts.empty || "Пока нет обзоров") + "</p></div>";
    if (opts.start > 0) {
      requestAnimationFrame(function () {
        var n = container.children[opts.start];
        if (n) container.scrollTop = n.offsetTop;
      });
    }

    return {
      remove: function (v) {
        var idx = st.videos.indexOf(v);
        var node = container.querySelector('.vmc-item[data-index="' + idx + '"]');
        if (node) { var vid = node.querySelector("video"); vid.pause(); vid.removeAttribute("src"); vid.load(); node.remove(); }
      },
      append: function (list) { add(list); },
      resume: function () { st.end = false; more(); },
      destroy: function () {
        io.disconnect();
        clearInterval(preloadTimer);
        cancelPreload();
        document.removeEventListener("keydown", onKey);
        container.querySelectorAll("video").forEach(function (x) { x.pause(); x.removeAttribute("src"); x.load(); });
      }
    };
  }

  var recoveryTimer = null;
  var feedAt = 0;
  function watchRecovery() {
    if (recoveryTimer) return;
    recoveryTimer = setInterval(async function () {
      if (!offlineFeed || !currentFeed) return;
      var list = seenList();
      var probe = list[0] ? mediaLinks[list[0].storage_key] : null;
      // Without a fresh signed link the speed cannot be measured, so only the ping is checked.
      var ping = await pingMs();
      if (ping < 0 || ping > 70) return;
      if (probe && !(await speedOk(probe))) return;
      try {
        var page = await videos("&status=eq.approved&order=created_at.desc&limit=" + PAGE + "&offset=0");
        offlineFeed = false;
        clearInterval(recoveryTimer);
        recoveryTimer = null;
        feedAt = page.length;
        currentFeed.append(page);
        currentFeed.resume();
        toast("Связь вернулась");
      } catch (e) {}
    }, 4000);
  }

  function renderFeed() {
    document.title = "VMContent от VMcraft!";
    offlineFeed = false;
    if (recoveryTimer) { clearInterval(recoveryTimer); recoveryTimer = null; }
    main.innerHTML = '<div id="vmcFeed"></div>';
    feedAt = 0;
    currentFeed = mountFeed(document.getElementById("vmcFeed"), {
      loader: function () {
        var offset = feedAt;
        var req = videos("&status=eq.approved&order=created_at.desc&limit=" + PAGE + "&offset=" + offset)
          .then(function (page) { feedAt = offset + page.length; return page; });
        if (offset !== 0) return req;
        // Saved videos appear only after every route has failed, never just because the answer is slow.
        return req.then(function (page) {
          if (recoveryTimer) { clearInterval(recoveryTimer); recoveryTimer = null; }
          offlineFeed = false;
          return page;
        }, function (e) {
          return savedFeed().then(function (saved) {
            if (!saved.length) throw e;
            offlineFeed = true;
            toast("Нет связи — показываю сохранённые видео");
            watchRecovery();
            return saved;
          });
        });
      },
      empty: "Пока нет обзоров. Нажми «Опубликовать» и выложи первый!"
    });
    if (!session && !signInPromptShown && canSignIn()) {
      signInPromptShown = true;
      var card = document.createElement("div");
      card.className = "vmc-prompt";
      card.innerHTML = "<b>Войди в VMContent</b><p>Чтобы ставить лайки, подписываться на каналы, писать комментарии и выкладывать обзоры.</p>" +
        '<div><button type="button" class="btn btn-play" id="vmcPromptGo">Войти через Google</button><button type="button" class="vmc-link" id="vmcPromptLater">Позже</button></div>';
      main.appendChild(card);
      document.getElementById("vmcPromptGo").onclick = function () { card.remove(); signIn(); };
      document.getElementById("vmcPromptLater").onclick = function () { card.remove(); };
    }
  }

  async function renderVideoPage(username, id) {
    main.innerHTML = '<div class="vmc-empty"><p>Загрузка…</p></div>';
    try {
      var found = await videos("&id=eq." + enc(id));
      var v = found[0];
      if (!v || v.status !== "approved") {
        main.innerHTML = '<div class="vmc-empty"><h2>Видео не найдено</h2><p>Его удалили или оно ещё проверяется.</p><a class="btn btn-play" data-link href="/vmcontent/">В ленту</a></div>';
        return;
      }
      if (v.author && v.author.username !== username) history.replaceState(null, "", videoLink(v));
      document.title = (shortText(v.description, 60).replace(/[\s.!?;:]+$/, "") || "Видео") + ", обзор на мод " + v.mod_title;
      main.innerHTML = '<div id="vmcFeed"></div>';
      currentFeed = mountFeed(document.getElementById("vmcFeed"), {
        initial: [v],
        loader: function (offset) {
          return videos("&status=eq.approved&author_id=eq." + v.author_id + "&id=neq." + v.id +
            "&order=created_at.desc&limit=" + PAGE + "&offset=" + offset);
        }
      });
    } catch (e) {
      main.innerHTML = '<div class="vmc-empty"><p>' + esc(errText(e)) + "</p></div>";
    }
  }

  // ───────────── actions ─────────────

  var viewed = {};
  var sourceVideo = null;

  function showDevices() {
    openModal('<h2>Аккаунт</h2><p class="vmc-onlyyou">Эту информацию видишь только ты.</p><p><b>Google:</b> ' + esc(myEmail() || "—") + "</p>" +
      '<h3 class="vmc-h3">Устройства, где выполнен вход в VMContent</h3><div id="vmcDevList"><p class="vmc-muted">Загрузка…</p></div>');
    rest("GET", "/rest/v1/account_devices?select=device_id,name,platform,last_seen&user_id=eq." + session.user_id + "&order=last_seen.desc&limit=50")
      .then(function (rows) {
        var me = deviceId();
        var box = document.getElementById("vmcDevList");
        if (!box) return;
        box.innerHTML = rows.length ? '<div class="vmc-devices">' + rows.map(function (d) {
          return '<div class="vmc-device"><b>' + esc(d.name || (d.platform === "android" ? "Телефон" : "Браузер")) + "</b>" +
            (d.device_id === me ? ' <span class="vmc-tag">это устройство</span>' : "") +
            "<small>Был в сети: " + esc(ago(d.last_seen)) + (/(мин|ч|дн)$/.test(ago(d.last_seen)) ? " назад" : "") + "</small></div>";
        }).join("") + "</div>" : '<p class="vmc-muted">Пока нет устройств</p>';
      })
      .catch(function (e) { var box = document.getElementById("vmcDevList"); if (box) box.innerHTML = '<p class="vmc-muted">' + esc(errText(e)) + "</p>"; });
  }

  /** One view per video per page load; the server also keeps one per viewer per day. */
  function countView(v) {
    if (!v || viewed[v.id] || v.status !== "approved") return;
    viewed[v.id] = true;
    rpc("vm_view", { vid: v.id, device: deviceId() }).catch(function () {});
  }

  function showDescription(v) {
    openModal('<div class="vmc-sheet"><h2>Описание</h2>' +
      '<div class="vmc-sheet-stats"><span><b>' + count(v.views_count) + "</b>" + plural(v.views_count || 0, "просмотр", "просмотра", "просмотров") + "</span>" +
      "<span><b>" + count(v.likes_count) + "</b>" + plural(v.likes_count || 0, "лайк", "лайка", "лайков") + "</span>" +
      "<span><b>" + esc(ago(v.created_at)) + "</b>" + (/(мин|ч|дн)$/.test(ago(v.created_at)) ? "назад" : "опубликовано") + "</span></div>" +
      '<button type="button" class="vmc-mod-row" id="vmcSheetMod">' + (v.mod_icon ? '<img src="' + esc(v.mod_icon) + '" alt="">' : "<span></span>") +
      "<span><b>" + esc(v.mod_title) + "</b><small>Все обзоры на этот мод</small></span></button>" +
      (v.description ? '<p class="vmc-sheet-text">' + linkify(v.description) + "</p>" : '<p class="vmc-muted">Автор не добавил описание</p>') +
      '<a class="vmc-author" data-link href="/vmcontent/' + esc(v.author ? v.author.username : "") + '">' + avatar(v.author) + "<b>" + channelName(v.author) + "</b></a></div>");
    modal.classList.add("is-sheet");
    modal.onclose = function () { modal.classList.remove("is-sheet"); };
    document.getElementById("vmcSheetMod").onclick = function () {
      closeModal();
      go("/vmcontent/search?mod=" + enc(v.mod_id) + "&t=" + enc(v.mod_title));
    };
  }

  function showStats(v) {
    openModal('<h2>Статистика</h2><p class="vmc-muted">Загрузка…</p>');
    rpc("vm_video_stats", { vid: v.id }).then(function (s) {
      modalBody.innerHTML = "<h2>Статистика · " + esc(v.mod_title) + "</h2>" +
        '<div class="vmc-statgrid">' +
        "<div><b>" + count(s.views) + "</b><span>Просмотры</span></div>" +
        "<div><b>" + count(s.likes) + "</b><span>Лайки</span></div>" +
        "<div><b>" + count(s.comments) + "</b><span>Комментарии</span></div>" +
        "<div><b>" + count(s.subscribers) + "</b><span>Подписчиков принесло</span></div></div>" +
        '<p class="vmc-muted vmc-small">Просмотр считается один раз в день от одного зрителя. «Подписчиков принесло» — сколько людей подписались на канал после этого видео.</p>';
    }).catch(function (e) { modalBody.innerHTML = '<h2>Статистика</h2><p class="vmc-muted">' + esc(errText(e)) + "</p>"; });
  }

  function toggleLike(v, btn) {
    if (!session) { ensureSignedIn(function () {}); return; }
    var liked = !v.liked;
    v.liked = liked;
    v.likes_count = Math.max(0, (v.likes_count || 0) + (liked ? 1 : -1));
    paint();
    var req = liked
      ? rest("POST", "/rest/v1/likes", { user_id: session.user_id, video_id: v.id }, IGNORE_DUP)
      : rest("DELETE", "/rest/v1/likes?user_id=eq." + session.user_id + "&video_id=eq." + v.id);
    req.catch(function (e) {
      v.liked = !liked;
      v.likes_count = Math.max(0, v.likes_count + (liked ? -1 : 1));
      paint();
      toast(errText(e));
    });
    function paint() {
      btn.classList.toggle("is-liked", v.liked);
      btn.querySelector("span").textContent = count(v.likes_count);
    }
  }

  function share(v) {
    var url = SITE + videoLink(v);
    if (navigator.share) {
      navigator.share({ title: "Обзор мода «" + v.mod_title + "»", url: url }).catch(function () {});
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(url).then(function () { toast("Ссылка скопирована"); });
    } else {
      prompt("Ссылка на обзор", url);
    }
  }

  function installInfo(v) {
    var apk = document.querySelector("a[data-apk]");
    openModal("<h2>Установить «" + esc(v.mod_title) + "»</h2>" +
      '<p class="vmc-muted">Открой VMContent в приложении VMcraft: кнопка «Установить» сама подберёт версию мода под твой профиль и предложит поставить Fabric или Forge, если он нужен.</p>' +
      '<div class="vmc-row"><a class="btn btn-play" href="' + esc(apk ? apk.href : "/versions.html") + '">Скачать VMcraft</a>' +
      '<a class="btn btn-ghost" target="_blank" rel="noopener" href="https://modrinth.com/mod/' + esc(v.mod_slug || v.mod_id) + '">Мод на Modrinth</a></div>');
  }

  function moreMenu(v, node) {
    var mine = session && v.author_id === session.user_id;
    openModal("<h2>" + esc(v.mod_title) + "</h2>" +
      '<div class="vmc-menu">' +
      (mine ? '<button type="button" data-m="stats">Статистика</button><button type="button" data-m="delete">Удалить обзор</button>'
            : REPORT_REASONS.map(function (r, i) { return '<button type="button" data-m="r' + i + '">Пожаловаться: ' + esc(r) + "</button>"; }).join("")) +
      "</div>");
    modalBody.querySelectorAll("[data-m]").forEach(function (b) {
      b.onclick = async function () {
        var m = b.getAttribute("data-m");
        if (m === "stats") { showStats(v); return; }
        if (m === "delete") {
          if (!confirm("Удалить этот обзор навсегда?")) return;
          try {
            await rest("DELETE", "/rest/v1/videos?id=eq." + v.id);
            closeModal();
            if (currentFeed) currentFeed.remove(v);
            toast("Обзор удалён");
          } catch (e) { toast(errText(e)); }
          return;
        }
        closeModal();
        ensureSignedIn(async function () {
          try {
            await rest("POST", "/rest/v1/reports", { user_id: session.user_id, video_id: v.id, reason: REPORT_REASONS[+m.slice(1)] }, IGNORE_DUP);
            toast("Спасибо! Жалоба отправлена");
          } catch (e) { toast(errText(e)); }
        });
      };
    });
  }

  function openComments(v, node) {
    openModal('<h2>Комментарии · <span id="vmcCc">' + count(v.comments_count) + "</span></h2>" +
      '<div class="vmc-comments" id="vmcComments"><p class="vmc-muted">Загрузка…</p></div>' +
      '<div class="vmc-reply-bar" id="vmcReplyBar" hidden><span id="vmcReplyTo"></span><button type="button" class="vmc-link" id="vmcReplyCancel">✕ отменить</button></div>' +
      '<form class="vmc-comment-form" id="vmcCommentForm"><input class="search vmc-input" id="vmcCommentText" maxlength="300" placeholder="Добавь комментарий…" autocomplete="off">' +
      '<button type="submit" class="btn btn-play">Отправить</button></form>');
    var list = document.getElementById("vmcComments");
    var input = document.getElementById("vmcCommentText");
    var replyBar = document.getElementById("vmcReplyBar");
    var items = [];
    var byId = {};
    var cLoaded = 0, cMore = false;
    var replyTo = null;

    function remember(c) {
      byId[c.id] = c;
      (c.last || []).forEach(function (r) { byId[r.id] = r; });
      (c.replies || []).forEach(function (r) { byId[r.id] = r; });
    }

    function loadComments() {
      return rest("GET", "/rest/v1/comments?select=" + COMMENT_FIELDS + ",last:replies(" + COMMENT_FIELDS + ")" +
        "&video_id=eq." + v.id + "&parent_id=is.null&last.order=created_at.desc&last.limit=1" +
        "&order=created_at.desc&limit=" + C_PAGE + "&offset=" + cLoaded)
        .then(async function (rows) {
          var keys = [];
          rows.forEach(function (c) {
            if (c.author && c.author.channel) keys.push(c.author.channel.avatar_key);
            (c.last || []).forEach(function (r) { if (r.author && r.author.channel) keys.push(r.author.channel.avatar_key); });
          });
          await warmMedia(keys);
          cLoaded += rows.length;
          cMore = rows.length === C_PAGE;
          rows.forEach(function (c) { if (!byId[c.id]) { items.push(c); remember(c); } });
          paint();
        });
    }

    function row(c, isReply) {
      var mine = session && c.author_id === session.user_id;
      return '<div class="vmc-comment' + (isReply ? " is-reply" : "") + '">' +
        '<button type="button" class="vmc-comment-ava" data-who="' + c.id + '">' + accountAvatar(c.author, "is-small") + "</button><div>" +
        '<div class="vmc-comment-head"><button type="button" class="vmc-comment-name" data-who="' + c.id + '">' + accountName(c.author) + "</button>" +
        "<small>" + esc(ago(c.created_at)) + "</small></div>" +
        "<p>" + linkify(c.body) + "</p>" +
        '<div class="vmc-comment-acts"><button type="button" class="vmc-link" data-reply="' + c.id + '">Ответить</button>' +
        (mine ? '<button type="button" class="vmc-link" data-del="' + c.id + '">Удалить</button>'
              : '<button type="button" class="vmc-link" data-report="' + c.id + '">Пожаловаться</button>') +
        "</div></div></div>";
    }

    function paint() {
      if (!items.length) { list.innerHTML = '<p class="vmc-muted">Комментариев пока нет</p>'; return; }
      list.innerHTML = items.map(function (c) {
        var html = row(c, false);
        var n = c.replies_count || 0;
        if (c.expanded && c.replies) {
          html += c.replies.map(function (r) { return row(r, true); }).join("");
          html += '<button type="button" class="vmc-replies-btn" data-hide="' + c.id + '">Скрыть ответы</button>';
        } else if (c.last && c.last.length) {
          html += row(c.last[0], true);
          if (n > 1) html += '<button type="button" class="vmc-replies-btn" data-show="' + c.id + '">' + (c.loading ? "Загрузка…" : "Показать ещё ответы (" + (n - 1) + ")") + "</button>";
        } else if (n > 0) {
          html += '<button type="button" class="vmc-replies-btn" data-show="' + c.id + '">' + (c.loading ? "Загрузка…" : "Показать ответы (" + n + ")") + "</button>";
        }
        return html;
      }).join("") + (cMore ? '<button type="button" class="btn btn-ghost vmc-more" id="vmcCMore">Показать ещё комментарии</button>' : "");
    }

    function topOf(c) { return c.parent_id ? byId[c.parent_id] : c; }

    function expand(c) {
      if (c.loading) return;
      c.loading = true;
      paint();
      rest("GET", "/rest/v1/comments?select=" + COMMENT_FIELDS + "&parent_id=eq." + c.id + "&order=created_at.asc&limit=200")
        .then(async function (rows) {
          var keys = [];
          rows.forEach(function (r) { if (r.author && r.author.channel) keys.push(r.author.channel.avatar_key); });
          await warmMedia(keys);
          c.replies = rows;
          c.replies_count = Math.max(c.replies_count || 0, rows.length);
          c.expanded = true;
          remember(c);
        })
        .catch(function (e) { toast(errText(e)); })
        .finally(function () { c.loading = false; paint(); });
    }

    function setReply(c) {
      replyTo = c ? topOf(c) || c : null;
      replyBar.hidden = !replyTo;
      if (!c) { input.placeholder = "Добавь комментарий…"; return; }
      var name = c.author ? (c.author.channel ? c.author.channel.display_name || c.author.channel.username : c.author.name) : "";
      document.getElementById("vmcReplyTo").textContent = "Ответ для " + (name || "комментария");
      input.placeholder = "Твой ответ…";
      if (c.parent_id && name && !input.value) input.value = "@" + name + ", ";
      input.focus();
    }
    document.getElementById("vmcReplyCancel").onclick = function () { setReply(null); };

    function update() {
      paint();
      var cc = document.getElementById("vmcCc");
      if (cc) cc.textContent = count(v.comments_count);
      var span = node && node.querySelector('[data-act="comments"] span');
      if (span) span.textContent = count(v.comments_count);
    }

    list.addEventListener("click", function (e) {
      var b = e.target.closest("button");
      if (!b || !list.contains(b)) return;
      var c;
      if (b.id === "vmcCMore") {
        b.disabled = true;
        b.textContent = "Загрузка…";
        loadComments().catch(function (er) { toast(errText(er)); b.disabled = false; b.textContent = "Показать ещё комментарии"; });
      } else if ((c = byId[b.getAttribute("data-who")])) {
        if (c.author && c.author.channel) { closeModal(); go("/vmcontent/" + c.author.channel.username); }
        else toast("У этого пользователя пока нет канала");
      } else if ((c = byId[b.getAttribute("data-show")])) {
        expand(c);
      } else if ((c = byId[b.getAttribute("data-hide")])) {
        c.expanded = false;
        paint();
      } else if ((c = byId[b.getAttribute("data-reply")])) {
        if (!session) { ensureSignedIn(function () { openComments(v, node); }); return; }
        setReply(c);
      } else if ((c = byId[b.getAttribute("data-del")])) {
        if (!confirm("Удалить комментарий?")) return;
        rest("DELETE", "/rest/v1/comments?id=eq." + c.id).then(function () {
          var top = topOf(c);
          if (!c.parent_id) {
            items.splice(items.indexOf(c), 1);
            v.comments_count = Math.max(0, (v.comments_count || 0) - 1 - (c.replies_count || 0));
          } else if (top) {
            if (top.replies) top.replies = top.replies.filter(function (r) { return r.id !== c.id; });
            if (top.last && top.last[0] && top.last[0].id === c.id) top.last = top.replies && top.replies.length ? [top.replies[top.replies.length - 1]] : [];
            top.replies_count = Math.max(0, (top.replies_count || 0) - 1);
            v.comments_count = Math.max(0, (v.comments_count || 0) - 1);
          }
          delete byId[c.id];
          update();
        }).catch(function (er) { toast(errText(er)); });
      } else if ((c = byId[b.getAttribute("data-report")])) {
        ensureSignedIn(function () {
          if (!confirm("Пожаловаться на комментарий? Если наберётся 5 жалоб, он будет удалён.")) return;
          rest("POST", "/rest/v1/comment_reports", { user_id: session.user_id, comment_id: c.id }, IGNORE_DUP)
            .then(function () { toast("Спасибо! Жалоба отправлена"); })
            .catch(function (er) { toast(errText(er)); });
        });
      }
    });

    loadComments()
      .catch(function (e) { list.innerHTML = '<p class="vmc-muted">' + esc(errText(e)) + "</p>"; });

    document.getElementById("vmcCommentForm").onsubmit = function (e) {
      e.preventDefault();
      var text = input.value.trim();
      if (!text) return;
      if (!session) { ensureSignedIn(function () { openComments(v, node); }); return; }
      if (myChannel && myChannel.banned) { toast("Канал заблокирован за нарушения правил"); return; }
      var btn = this.querySelector("button");
      btn.disabled = true;
      var parent = replyTo;
      var body = { video_id: v.id, author_id: session.user_id, body: text };
      if (parent) body.parent_id = parent.id;
      rest("POST", "/rest/v1/comments?select=" + COMMENT_FIELDS, body, { Prefer: "return=representation" })
        .then(function (rows) {
          var c = rows[0];
          input.value = "";
          byId[c.id] = c;
          if (parent) {
            parent.replies_count = (parent.replies_count || 0) + 1;
            if (parent.replies) parent.replies.push(c);
            parent.last = [c];
            setReply(null);
          } else {
            items.unshift(c);
          }
          v.comments_count = (v.comments_count || 0) + 1;
          update();
        })
        .catch(function (er) { toast(errText(er)); })
        .finally(function () { btn.disabled = false; });
    };
  }

  // ───────────── channel page ─────────────

  async function renderChannel(username) {
    main.innerHTML = '<div class="vmc-empty"><p>Загрузка…</p></div>';
    try {
      var rows = await rest("GET", "/rest/v1/profiles?select=" + CHANNEL_FIELDS + "&username=eq." + enc(username.toLowerCase()));
      var ch = rows[0];
      if (ch) await warmMedia([ch.avatar_key]);
      if (!ch) {
        main.innerHTML = '<div class="vmc-empty"><h2>Канал не найден</h2><p>@' + esc(username) + ' не существует или удалён.</p><a class="btn btn-play" data-link href="/vmcontent/search">Найти канал</a></div>';
        return;
      }
      var mine = session && ch.id === session.user_id;
      var CH_PAGE = 12;
      var chQuery = function (offset) {
        return videos("&author_id=eq." + ch.id + "&order=created_at.desc&limit=" + CH_PAGE + "&offset=" + offset);
      };
      var list = await chQuery(0);
      var loaded = list.length;
      var subscribed = false;
      if (session && !mine) {
        var s = await rest("GET", "/rest/v1/subscriptions?select=channel_id&subscriber_id=eq." + session.user_id + "&channel_id=eq." + ch.id);
        subscribed = s.length > 0;
      }
      document.title = (ch.display_name || "@" + ch.username) + " в VMContent от VMcraft!";
      var likes = list.reduce(function (n, v) { return n + (v.status === "approved" ? v.likes_count : 0); }, 0);
      main.innerHTML =
        '<div class="vmc-page"><header class="vmc-channel">' + avatar(ch, "is-big") +
        '<div class="vmc-channel-info"><h1>' + channelName(ch) + '</h1><div class="vmc-muted">@' + esc(ch.username) + "</div>" +
        (ch.description ? '<p class="vmc-channel-desc" id="vmcChDescText">' + shortened(ch.description, 90, 'id="vmcChMore"') + "</p>" : "") +
        (mine ? '<button type="button" class="vmc-link vmc-account-line" id="vmcDevices">Google: ' + esc(myEmail() || "аккаунт") + " · Устройства ›</button>" : "") +
        '<div class="vmc-stats"><span><b id="vmcSubs">' + count(ch.subscribers_count) + "</b> подписчиков</span><span><b>" + count(ch.videos_count) + "</b> обзоров</span><span><b>" + count(likes) + "</b> лайков</span></div>" +
        '<div class="vmc-row">' +
        (mine
          ? '<button type="button" class="btn btn-ghost" id="vmcEdit">Изменить канал</button><button type="button" class="btn btn-ghost" id="vmcSignOut">Выйти</button><button type="button" class="btn btn-ghost vmc-danger" id="vmcDelete">Удалить канал</button>'
          : '<button type="button" class="btn ' + (subscribed ? "btn-ghost" : "btn-play") + '" id="vmcSub">' + (subscribed ? "Вы подписаны" : "Подписаться") + "</button>") +
        '<button type="button" class="btn btn-ghost" id="vmcShareCh">Поделиться</button></div></div></header>' +
        '<div class="vmc-grid" id="vmcGrid"></div>' +
        '<div class="vmc-more-wrap"><button type="button" class="btn btn-ghost" id="vmcMore" hidden>Показать ещё</button></div></div>';
      var grid = document.getElementById("vmcGrid");
      var moreBtn = document.getElementById("vmcMore");
      var keep = function (v) { return mine || v.status === "approved"; };
      var visible = list.filter(keep);
      var renderGrid = function () {
        grid.innerHTML = visible.length ? visible.map(gridItem).join("") : '<p class="vmc-muted">Здесь пока нет обзоров</p>';
        bindGrid();
      };
      moreBtn.hidden = list.length < CH_PAGE;
      moreBtn.onclick = async function () {
        moreBtn.disabled = true;
        moreBtn.textContent = "Загрузка…";
        try {
          var next = await chQuery(loaded);
          loaded += next.length;
          visible = visible.concat(next.filter(keep));
          renderGrid();
          moreBtn.hidden = next.length < CH_PAGE;
        } catch (e) { toast(errText(e)); }
        moreBtn.disabled = false;
        moreBtn.textContent = "Показать ещё";
      };
      var bindGrid = function () { grid.querySelectorAll("[data-vid]").forEach(function (el) {
        el.onclick = function () {
          var v = visible[+el.getAttribute("data-vid")];
          if (v.status === "approved") { go(videoLink(v)); return; }
          var msg = v.status === "rejected"
            ? "Обзор не прошёл проверку.<br><br>Причина: " + esc(v.reject_reason || "нарушение правил") + "<br><br>Исправь видео и загрузи его заново."
            : v.status === "hidden" ? "Обзор скрыт из-за жалоб и ждёт ручной проверки."
            : "Обзор проверяется ботом. Обычно это 1–3 минуты.";
          openModal("<h2>" + esc(v.mod_title) + '</h2><p class="vmc-muted">' + msg + '</p><button type="button" class="btn btn-ghost vmc-danger" id="vmcDelV">Удалить</button>');
          document.getElementById("vmcDelV").onclick = async function () {
            try { await rest("DELETE", "/rest/v1/videos?id=eq." + v.id); closeModal(); route(); } catch (e) { toast(errText(e)); }
          };
        };
      }); };
      renderGrid();
      var chMore = document.getElementById("vmcChMore");
      if (chMore) chMore.onclick = function () { document.getElementById("vmcChDescText").innerHTML = linkify(ch.description); };
      var bigAva = main.querySelector(".vmc-channel > .vmc-avatar");
      if (bigAva && ch.avatar_key) { bigAva.classList.add("is-zoom"); bigAva.onclick = function () { showImage(mediaUrl(ch.avatar_key)); }; }
      if (mine) document.getElementById("vmcDevices").onclick = showDevices;
      document.getElementById("vmcShareCh").onclick = function () {
        var url = SITE + "/vmcontent/" + ch.username;
        if (navigator.share) navigator.share({ title: ch.display_name, url: url }).catch(function () {});
        else if (navigator.clipboard) navigator.clipboard.writeText(url).then(function () { toast("Ссылка скопирована"); });
      };
      if (mine) {
        document.getElementById("vmcEdit").onclick = function () { channelForm(ch, function () { go("/vmcontent/" + myChannel.username); }); };
        document.getElementById("vmcSignOut").onclick = function () { signOut(); go("/vmcontent/"); };
        document.getElementById("vmcDelete").onclick = function () {
          var typed = prompt("Канал @" + ch.username + ", все его обзоры, лайки, комментарии и подписчики будут удалены навсегда.\n\nЧтобы подтвердить, введи username канала:");
          if (typed == null) return;
          if (typed.replace(/^@/, "").trim().toLowerCase() !== ch.username) { toast("Username не совпадает"); return; }
          rpc("delete_my_channel").then(function () {
            myChannel = null;
            renderAccount();
            toast("Канал удалён");
            go("/vmcontent/");
          }).catch(function (e) { toast(errText(e)); });
        };
      } else {
        var subBtn = document.getElementById("vmcSub");
        var fromVideo = sourceVideo;
        sourceVideo = null;
        subBtn.onclick = function () {
          ensureSignedIn(async function () {
            if (ch.id === session.user_id) return;
            var want = !subscribed;
            subBtn.disabled = true;
            try {
              var sub = { subscriber_id: session.user_id, channel_id: ch.id };
              if (fromVideo) sub.source_video_id = fromVideo;
              if (want) await rest("POST", "/rest/v1/subscriptions", sub, IGNORE_DUP);
              else await rest("DELETE", "/rest/v1/subscriptions?subscriber_id=eq." + session.user_id + "&channel_id=eq." + ch.id);
              subscribed = want;
              ch.subscribers_count = Math.max(0, ch.subscribers_count + (want ? 1 : -1));
              document.getElementById("vmcSubs").textContent = count(ch.subscribers_count);
              subBtn.textContent = want ? "Вы подписаны" : "Подписаться";
              subBtn.className = "btn " + (want ? "btn-ghost" : "btn-play");
            } catch (e) { toast(errText(e)); }
            subBtn.disabled = false;
          });
        };
      }
    } catch (e) {
      main.innerHTML = '<div class="vmc-empty"><p>' + esc(errText(e)) + "</p></div>";
    }
  }

  function gridItem(v, i) {
    var status = { pending: "На проверке", rejected: "Отклонено", hidden: "Скрыто по жалобам" }[v.status];
    var thumb = mediaUrl(v.thumb_key);
    return '<button type="button" class="vmc-tile" data-vid="' + i + '">' +
      (thumb ? '<img loading="lazy" src="' + esc(thumb) + '" alt="">' : "") +
      (status ? '<span class="vmc-tile-status">' + status + "</span>" : "") +
      '<span class="vmc-tile-mod">' + esc(v.mod_title) + "</span>" +
      (v.status === "approved" ? '<span class="vmc-tile-likes">♥ ' + count(v.likes_count) + "</span>" : "") +
      "</button>";
  }

  // ───────────── search ─────────────

  function renderSearch() {
    document.title = "Поиск в VMContent от VMcraft!";
    var params = new URLSearchParams(location.search);
    var modId = params.get("mod");
    var mode = modId || params.get("type") === "reviews" ? "reviews" : "channels";
    var q = params.get("q") || params.get("t") || "";
    main.innerHTML = '<div class="vmc-page"><h1 class="vmc-h1">Поиск</h1>' +
      '<div class="toolbar vmc-toolbar"><input id="vmcQ" class="search" type="search" autocomplete="off" value="' + esc(q) + '">' +
      '<div class="chips"><button type="button" class="chip" data-mode="channels">Каналы</button><button type="button" class="chip" data-mode="reviews">Обзоры модов</button></div></div>' +
      '<div id="vmcResults"></div></div>';
    var input = document.getElementById("vmcQ");
    var results = document.getElementById("vmcResults");
    var timer = null;
    var seq = 0;

    function setMode(m) {
      mode = m;
      main.querySelectorAll("[data-mode]").forEach(function (b) { b.classList.toggle("is-on", b.getAttribute("data-mode") === m); });
      input.placeholder = m === "channels" ? "@username или название канала" : "Название мода";
    }

    async function run() {
      var my = ++seq;
      var text = input.value.trim();
      var url = "/vmcontent/search?type=" + mode + (text ? "&q=" + enc(text) : "") + (modId ? "&mod=" + enc(modId) : "");
      history.replaceState(null, "", url);
      if (mode === "reviews" && !modId && text.length < 2) {
        results.innerHTML = '<p class="vmc-muted">Введи название мода, чтобы найти обзоры на него</p>';
        return;
      }
      results.innerHTML = '<p class="vmc-muted">Ищу…</p>';
      try {
        if (mode === "channels") {
          var pat = enc("*" + likeSafe(text.replace(/^@/, "")) + "*");
          var chans = await rest("GET", "/rest/v1/profiles?select=" + CHANNEL_FIELDS + "&banned=eq.false&or=(username.ilike." + pat +
            ",display_name.ilike." + pat + ")&order=verified.desc,subscribers_count.desc&limit=12");
          if (my !== seq) return;
          await warmMedia(chans.map(function (c) { return c.avatar_key; }));
          results.innerHTML = chans.length ? '<div class="vmc-channels">' + chans.map(function (c) {
            return '<a class="vmc-chan" data-link href="/vmcontent/' + esc(c.username) + '">' + avatar(c) +
              "<span><b>" + channelName(c) + "</b><small>@" + esc(c.username) + " · " + count(c.subscribers_count) + " подписчиков · " + count(c.videos_count) + " обзоров</small></span></a>";
          }).join("") + "</div>" : '<p class="vmc-muted">Каналы не найдены</p>';
        } else {
          var filter = modId ? "&mod_id=eq." + enc(modId) : "&mod_title=ilike." + enc("*" + likeSafe(text) + "*");
          var vids = await videos("&status=eq.approved" + filter + "&order=likes_count.desc,created_at.desc&limit=12");
          if (my !== seq) return;
          results.innerHTML = vids.length ? '<div class="vmc-grid">' + vids.map(gridItem).join("") + "</div>" : '<p class="vmc-muted">На этот мод пока нет обзоров</p>';
          results.querySelectorAll("[data-vid]").forEach(function (el) {
            el.onclick = function () { go(videoLink(vids[+el.getAttribute("data-vid")])); };
          });
        }
      } catch (e) {
        if (my === seq) results.innerHTML = '<p class="vmc-muted">' + esc(errText(e)) + "</p>";
      }
    }

    main.querySelectorAll("[data-mode]").forEach(function (b) {
      b.onclick = function () { if (mode !== b.getAttribute("data-mode")) { modId = null; setMode(b.getAttribute("data-mode")); run(); } };
    });
    input.addEventListener("input", function () {
      modId = null;
      clearTimeout(timer);
      timer = setTimeout(run, 400);
    });
    setMode(mode);
    run();
    input.focus();
  }

  // ───────────── upload ─────────────

  function openUpload() {
    var mod = null;
    var file = null;
    openModal('<h2>Новый обзор</h2>' +
      '<label class="vmc-label">Какой мод описываешь?<input class="search vmc-input" id="vmcModQ" placeholder="Поиск модов на Modrinth" autocomplete="off"></label>' +
      '<div class="vmc-mods" id="vmcMods"></div><div class="vmc-picked" id="vmcModPicked"></div>' +
      '<label class="vmc-label">Видео<input type="file" id="vmcFile" accept="video/mp4,video/quicktime,video/webm,video/x-matroska,video/3gpp"></label>' +
      '<p class="vmc-warn">Обзор может длиться не дольше 4 минут 30 секунд. Если видео длиннее, выбери нужный момент. В ленте видео будет в качестве 480p.</p>' +
      '<div class="vmc-muted" id="vmcFileInfo"></div>' +
      '<div class="vmc-trim" id="vmcTrim" hidden><video id="vmcTrimVideo" muted playsinline></video>' +
      '<div class="vmc-trim-range" id="vmcTrimRange"></div>' +
      '<label class="vmc-label">Начало<input type="range" id="vmcTrimStart" min="0" step="0.1" value="0"></label>' +
      '<label class="vmc-label">Длина<input type="range" id="vmcTrimLen" min="1" step="0.1" value="1"></label></div>' +
      '<label class="vmc-label">Описание<textarea class="search vmc-input vmc-textarea" id="vmcDesc" maxlength="2000" placeholder="Расскажи, что умеет мод и чем он крутой"></textarea></label>' +
      '<div class="vmc-counter" id="vmcDescCount">0 / 2000</div>' +
      '<p class="vmc-muted vmc-small">Обзор проверит бот: мат, оскорбления и номера телефонов запрещены. Видео появится в ленте после проверки.</p>' +
      '<progress class="vmc-upload-progress" id="vmcUpProgress" max="100" value="0" hidden></progress>' +
      '<div class="vmc-error" id="vmcUpError"></div>' +
      '<button type="button" class="btn btn-play vmc-wide" id="vmcPublish" disabled>Отправить на проверку</button>');
    var modQ = document.getElementById("vmcModQ");
    var mods = document.getElementById("vmcMods");
    var picked = document.getElementById("vmcModPicked");
    var fileIn = document.getElementById("vmcFile");
    var info = document.getElementById("vmcFileInfo");
    var desc = document.getElementById("vmcDesc");
    var publish = document.getElementById("vmcPublish");
    var error = document.getElementById("vmcUpError");
    var progress = document.getElementById("vmcUpProgress");
    var timer = null;
    var trimBox = document.getElementById("vmcTrim");
    var trimVideo = document.getElementById("vmcTrimVideo");
    var trimStartIn = document.getElementById("vmcTrimStart");
    var trimLenIn = document.getElementById("vmcTrimLen");
    var trimRange = document.getElementById("vmcTrimRange");
    var duration = 0;
    var trim = { start: 0, end: 0 };

    function refresh() { publish.disabled = uploading || !mod || !file; }

    function clock(s) {
      var t = Math.floor(s * 10) / 10;
      return Math.floor(t / 60) + ":" + String(Math.floor(t % 60)).padStart(2, "0") + "." + Math.round((t % 1) * 10) % 10;
    }
    function showTrim() {
      trimStartIn.max = Math.max(0, duration - 1).toFixed(1);
      trimStartIn.value = trim.start;
      trimLenIn.max = Math.min(MAX_SECONDS, duration - trim.start).toFixed(1);
      trimLenIn.value = trim.end - trim.start;
      trimRange.textContent = clock(trim.start) + " – " + clock(trim.end) + "  (" + clock(trim.end - trim.start) + ")";
    }
    function trimmed() { return trim.start > 0 || trim.end < duration - 0.2; }
    trimStartIn.addEventListener("input", function () {
      var len = trim.end - trim.start;
      trim.start = +trimStartIn.value;
      trim.end = trim.start + Math.max(1, Math.min(len, MAX_SECONDS, duration - trim.start));
      showTrim();
      trimVideo.currentTime = trim.start;
    });
    trimLenIn.addEventListener("input", function () {
      trim.end = trim.start + +trimLenIn.value;
      showTrim();
      trimVideo.currentTime = Math.max(trim.start, trim.end - 3);
    });
    trimVideo.addEventListener("timeupdate", function () {
      if (trimVideo.currentTime >= trim.end || trimVideo.currentTime < trim.start - 0.5) trimVideo.currentTime = trim.start;
    });

    modQ.addEventListener("input", function () {
      clearTimeout(timer);
      var q = modQ.value.trim();
      if (q.length < 2) { mods.innerHTML = ""; return; }
      timer = setTimeout(async function () {
        try {
          var data = await modrinthSearch(q);
          if (modQ.value.trim() !== q) return;
          mods.innerHTML = data.hits.map(function (h, i) {
            return '<button type="button" class="vmc-mod-row" data-i="' + i + '">' + (h.icon_url ? '<img src="' + esc(h.icon_url) + '" alt="">' : "<span></span>") +
              "<span><b>" + esc(h.title) + "</b><small>" + esc((h.description || "").slice(0, 90)) + "</small></span></button>";
          }).join("") || '<p class="vmc-muted">Ничего не найдено</p>';
          mods.querySelectorAll("[data-i]").forEach(function (b) {
            b.onclick = function () {
              var h = data.hits[+b.getAttribute("data-i")];
              mod = { id: h.project_id, slug: h.slug, title: h.title, icon: h.icon_url || null };
              mods.innerHTML = "";
              modQ.value = "";
              picked.innerHTML = (mod.icon ? '<img src="' + esc(mod.icon) + '" alt="">' : "") + "<b>" + esc(mod.title) + "</b>";
              refresh();
            };
          });
        } catch (e) { mods.innerHTML = '<p class="vmc-muted">Modrinth не отвечает</p>'; }
      }, 400);
    });

    fileIn.addEventListener("change", function () {
      file = null;
      duration = 0;
      info.textContent = "";
      trimBox.hidden = true;
      trimVideo.pause();
      if (trimVideo.src) URL.revokeObjectURL(trimVideo.src);
      trimVideo.removeAttribute("src");
      var f = fileIn.files[0];
      refresh();
      if (!f) return;
      if (!MIME_EXT[f.type]) { info.textContent = "Поддерживаются MP4, MOV, WebM, MKV и 3GP"; return; }
      if (f.size > MAX_BYTES) { info.textContent = "Видео больше 4 ГБ"; return; }
      trimVideo.onloadedmetadata = function () {
        var d = trimVideo.duration;
        file = f;
        if (!isFinite(d) || d <= 0) {
          info.textContent = size(f.size) + " · браузер не смог прочитать длительность. Бот оставит первые 4:30";
          refresh();
          return;
        }
        duration = d;
        trim = { start: 0, end: Math.min(d, MAX_SECONDS) };
        var sec = Math.round(d);
        info.textContent = Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0") + " · " + size(f.size) +
          (trimVideo.videoHeight ? " · " + Math.min(trimVideo.videoWidth, trimVideo.videoHeight) + "p" : "") +
          (d > MAX_SECONDS + 0.5 ? " · видео длиннее 4:30, выбери момент ниже" : "");
        trimBox.hidden = false;
        showTrim();
        trimVideo.play().catch(function () {});
        refresh();
      };
      trimVideo.onerror = function () {
        file = f;
        info.textContent = size(f.size) + " · браузер не может показать это видео. Бот оставит первые 4:30";
        refresh();
      };
      trimVideo.src = URL.createObjectURL(f);
    });

    desc.addEventListener("input", function () {
      document.getElementById("vmcDescCount").textContent = desc.value.length + " / 2000";
    });

    publish.onclick = async function () {
      if (!mod || !file || uploading) return;
      error.textContent = "";
      var text = desc.value.trim();
      uploading = true;
      refresh();
      trimVideo.pause();
      publish.textContent = "Проверяю описание…";
      try {
        var problem = await rpc("vm_check_text", { t: text });
        if (problem) throw { user: "Описание не прошло проверку: " + problem };
        publish.textContent = "Сжимаю видео до 480p…";
        var packed = file;
        if (window.vmcCompress) {
          packed = await window.vmcCompress(file, duration && trimmed() ? trim.start : 0, duration && trimmed() ? trim.end : 0, function (pct) {
            publish.textContent = "Сжимаю видео до 480p… " + pct + "%";
          });
        }
        publish.textContent = "Готовлю загрузку…";
        var ext = MIME_EXT[packed.type] || MIME_EXT[file.type] || "mp4";
        var token = await accessToken(false);
        var r = await NET(STORAGE + "/upload-url", {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ ext: ext, size: packed.size })
        });
        var ticketText = await r.text();
        if (!r.ok) throw ApiError(r.status, ticketText);
        var ticket = JSON.parse(ticketText);
        progress.hidden = false;
        await new Promise(function (resolve, reject) {
          var xhr = new XMLHttpRequest();
          xhr.open("PUT", ticket.url);
          xhr.setRequestHeader("Content-Type", ticket.contentType || packed.type || file.type);
          xhr.upload.onprogress = function (e) {
            if (!e.lengthComputable) return;
            progress.value = Math.round(e.loaded / e.total * 100);
            publish.textContent = "Загружено " + size(e.loaded) + " из " + size(e.total);
          };
          xhr.onload = function () { xhr.status < 300 ? resolve() : reject({ status: xhr.status }); };
          xhr.onerror = function () { reject(new Error("network")); };
          xhr.send(packed);
        });
        await rest("POST", "/rest/v1/videos", {
          author_id: session.user_id, mod_source: "modrinth", mod_id: mod.id, mod_slug: mod.slug,
          mod_title: mod.title, mod_icon: mod.icon, description: text, storage_key: ticket.key, size_bytes: packed.size,
          trim_start: packed === file && duration && trimmed() ? +trim.start.toFixed(1) : 0,
          trim_end: packed === file && duration && trimmed() ? +trim.end.toFixed(1) : null
        }, MINIMAL);
        uploading = false;
        openModal('<h2>Отправлено на проверку</h2><p class="vmc-muted">Бот проверит речь и описание. Обычно это 1–3 минуты. Статус видно на твоём канале.</p>' +
          '<a class="btn btn-play vmc-wide" data-link href="/vmcontent/' + esc(myChannel.username) + '">Открыть мой канал</a>');
      } catch (e) {
        uploading = false;
        progress.hidden = true;
        publish.textContent = "Отправить на проверку";
        error.textContent = errText(e);
        refresh();
      }
    };
  }

  // ───────────── start ─────────────

  function fitHeight() {
    var nav = document.getElementById("siteNav");
    document.documentElement.style.setProperty("--vmc-top", (nav ? nav.offsetHeight : 64) + "px");
  }
  window.addEventListener("resize", fitHeight);
  fitHeight();

  renderAccount();
  if (CONFIGURED && session) { loadMyChannel().catch(function () {}); registerDevice(); }
  route();
})();
