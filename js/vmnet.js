// Reaches Supabase directly when it opens, otherwise through bridges (Google Apps Script).
// Bridges come from the config and from net.json mirrors, so a new one can be added later
// without touching the site code or the app. The working route is remembered.
(function () {
  var C = window.VMC_CONFIG || {};
  var BASE = (C.supabaseUrl || "").replace(/\/+$/, "");
  var STATE_KEY = "vmc-net";
  var REMEMBER_MS = 6 * 60 * 60 * 1000;
  var RECHECK_MS = 10 * 60 * 1000;

  var state = {};
  try { state = JSON.parse(localStorage.getItem(STATE_KEY) || "{}") || {}; } catch (e) {}
  function save() { try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch (e) {} }

  function unique(list) {
    var out = [];
    list.forEach(function (x) { if (x && out.indexOf(x) < 0) out.push(x); });
    return out;
  }

  function bridges() { return unique((state.bridges || []).concat(C.bridges || [])); }

  function routes() {
    var all = ["direct"].concat(bridges());
    var best = state.best;
    if (best && all.indexOf(best) >= 0 && Date.now() - (state.at || 0) < REMEMBER_MS) {
      all.splice(all.indexOf(best), 1);
      all.unshift(best);
    }
    return all;
  }

  function remember(route) {
    if (state.best !== route || Date.now() - (state.at || 0) > 60000) {
      state.best = route;
      state.at = Date.now();
      save();
    }
  }

  function withTimeout(ms, run) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, ms);
    return run(ctrl.signal).finally(function () { clearTimeout(timer); });
  }

  function viaDirect(url, init, ms) {
    return withTimeout(ms, function (signal) {
      return fetch(url, Object.assign({}, init, { signal: signal }));
    });
  }

  function viaBridge(bridge, url, init, ms) {
    var headers = {};
    new Headers(init.headers || {}).forEach(function (v, k) { headers[k] = v; });
    var payload = JSON.stringify({
      m: init.method || "GET",
      p: url.slice(BASE.length),
      h: headers,
      b: init.body == null ? undefined : String(init.body)
    });
    return withTimeout(ms, function (signal) {
      return fetch(bridge, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: payload,
        signal: signal
      }).then(function (r) {
        if (!r.ok) throw new Error("bridge HTTP " + r.status);
        return r.json();
      }).then(function (o) {
        // {fail}: Google quota or a timeout on the bridge. This route is full, try the next one.
        if (o && o.fail) throw new Error("bridge busy");
        if (!o || typeof o.s !== "number" || o.s < 200 || o.s > 599) throw new Error("bridge reply");
        var empty = o.s === 204 || o.s === 205 || o.s === 304;
        return new Response(empty ? null : (o.b || ""), { status: o.s, headers: o.h || {} });
      });
    });
  }

  function probe(route) {
    var p = route === "direct"
      ? viaDirect(BASE + "/functions/v1/vmstorage/", {}, 8000)
      : viaBridge(route, BASE + "/functions/v1/vmstorage/", {}, 12000);
    return p.then(function (r) {
      if (!r.ok) throw new Error("probe " + r.status);
      return route;
    });
  }

  // Without a fresh remembered route, the direct way and the bridges race; the first one wins.
  var ready = null;
  function pickRoute() {
    if (state.best && Date.now() - (state.at || 0) < REMEMBER_MS) return Promise.resolve();
    if (!ready) {
      var list = ["direct"].concat(bridges());
      ready = new Promise(function (resolve) {
        var left = list.length;
        list.forEach(function (route, i) {
          setTimeout(function () {
            probe(route).then(function (r) {
              if (!state.best || Date.now() - (state.at || 0) >= REMEMBER_MS) remember(r);
              resolve();
            }, function () { if (--left === 0) resolve(); });
          }, i === 0 ? 0 : 800);
        });
        setTimeout(resolve, 14000);
      }).finally(function () { ready = null; });
    }
    return ready;
  }

  // Same as fetch() for Supabase URLs; network failures move on to the next route.
  async function netFetch(url, init) {
    init = init || {};
    if (!BASE || url.indexOf(BASE) !== 0) return fetch(url, init);
    await pickRoute();
    var list = routes();
    var lastError;
    for (var i = 0; i < list.length; i++) {
      var route = list[i];
      var known = route === state.best;
      try {
        var r = route === "direct"
          ? await viaDirect(url, init, known ? 12000 : 7000)
          : await viaBridge(route, url, init, known ? 15000 : 10000);
        remember(route);
        if (route !== "direct") recheckDirect();
        return r;
      } catch (e) {
        lastError = e;
        if (init.signal && init.signal.aborted) throw e;
      }
    }
    throw lastError || new Error("no route");
  }

  var lastRecheck = 0;
  function recheckDirect() {
    if (Date.now() - lastRecheck < RECHECK_MS) return;
    lastRecheck = Date.now();
    viaDirect(BASE + "/functions/v1/vmstorage/", {}, 7000)
      .then(function (r) { if (r.ok) remember("direct"); })
      .catch(function () {});
  }

  var NET_EVERY_MS = 6 * 60 * 60 * 1000;
  function refreshNetList() {
    if (Date.now() - (state.listAt || 0) < NET_EVERY_MS && state.bridges) return;
    var mirrors = unique((state.mirrors || []).concat(C.netMirrors || []));
    (async function () {
      for (var i = 0; i < mirrors.length; i++) {
        try {
          var r = await withTimeout(8000, function (signal) {
            return fetch(mirrors[i] + (mirrors[i].indexOf("?") < 0 ? "?" : "&") + "t=" + Date.now(), { signal: signal, cache: "no-store" });
          });
          if (!r.ok) continue;
          var j = await r.json();
          if (!j || !Array.isArray(j.bridges)) continue;
          state.bridges = j.bridges.filter(function (b) { return /^https:\/\//.test(b); });
          if (Array.isArray(j.mirrors)) state.mirrors = j.mirrors.filter(function (m) { return /^https:\/\//.test(m); });
          state.listAt = Date.now();
          save();
          return;
        } catch (e) {}
      }
    })();
  }
  refreshNetList();

  window.VMNet = {
    fetch: netFetch,
    usingDirect: function () { return routes()[0] === "direct"; },
    // True when any route answered the storage check within the time limit.
    alive: function (ms) {
      var list = routes();
      return new Promise(function (resolve) {
        var left = list.length, done = false;
        var finish = function (ok) { if (!done) { done = true; resolve(ok); } };
        list.forEach(function (route) {
          probe(route).then(function () { finish(true); }, function () { if (--left === 0) finish(false); });
        });
        setTimeout(function () { finish(false); }, ms || 4000);
      });
    }
  };
})();
