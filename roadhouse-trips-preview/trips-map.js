/* RoadHouse Trips — Map/List toggle for the Trips panel.
   Additive injected script, same pattern as trips.js: the panel
   (trips.js) is NOT modified. This module injects a Map/List
   toggle at the top of the panel body and, in Map view, draws the
   panel's currently selected period (Day/Month/Year + date) using
   the same on-device stores trips.js uses:
     trip_toggle_points_v1  (points {time ISO, lat, lon})
     trip_toggle_biz_v1     (businesses)
     roadhouse.trips.v1     (named dwell spots)
   Period selection is read from the rendered panel (the selected
   Day/Month/Year segment + the period label), and all trip math
   goes through window.TripEngine — no logic is duplicated beyond
   the panel's own small label rules, mirrored below.

   Drawing goes through a MapProvider adapter. A provider script
   registers itself with window.TripsMap.registerProvider({
     name, load(cb), create(container) -> handle|null });
   handle: { clear(), drawTrack([{lat,lon}...]), drawPoints(...),
             drawBusiness(biz, active), drawDwell({lat,lon,label,sub}),
             fit() (may return false = unavailable), invalidate(),
             destroy() }.
   Providers: trips-map-leaflet.js (standalone preview — Leaflet +
   OpenStreetMap, Jeramy's original Trip Toggle stack) and
   trips-map-hatch.js (in-app — the bundled Meta map runtime, same
   one sharing.js uses). If no provider can run, Map view falls
   back to the list with a note, exactly like sharing.js. */
(function () {
  "use strict";
  var E = window.TripEngine;
  if (!E) return;
  var POINTS_KEY = "trip_toggle_points_v1";
  var BIZ_KEY = "trip_toggle_biz_v1";
  var META_KEY = "roadhouse.trips.v1";
  var VIEW_KEY = "roadhouse.trips.map.v1";

  /* ---------------- provider registry ---------------- */
  var providers = [];
  var providerTried = false, providerOk = false, activeProvider = null;
  window.TripsMap = {
    registerProvider: function (p) {
      if (p && p.name && typeof p.load === "function" && typeof p.create === "function") providers.push(p);
    },
    providers: providers,
    esc: function (s) {
      return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
      });
    }
  };
  function ensureProvider(cb) {
    if (providerTried) { cb(providerOk ? activeProvider : null); return; }
    var i = 0;
    (function next() {
      if (i >= providers.length) { providerTried = true; providerOk = false; cb(null); return; }
      var p = providers[i++];
      var done = false;
      function finish(ok) {
        if (done) return; done = true;
        if (ok) { providerTried = true; providerOk = true; activeProvider = p; cb(p); }
        else next();
      }
      try { p.load(finish); } catch (e) { finish(false); }
      setTimeout(function () { finish(false); }, 8000);
    })();
  }

  /* ---------------- view state ---------------- */
  function lsJson(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  var view = lsJson(VIEW_KEY, null);
  if (!view || (view.view !== "map" && view.view !== "list")) view = { view: "list", showPoints: true, showBiz: true };
  if (view.showPoints == null) view.showPoints = true;
  if (view.showBiz == null) view.showBiz = true;
  function saveView() { lsSet(VIEW_KEY, view); }

  /* ---------------- helpers (mirroring trips.js) ---------------- */
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function hm(ts) { var d = new Date(ts); return pad2(d.getHours()) + ":" + pad2(d.getMinutes()); }
  function periodOf(k, mode) { return mode === "day" ? k : mode === "month" ? k.slice(0, 7) : k.slice(0, 4); }

  /* The panel's current selection, read from its rendered DOM:
     the selected Day/Month/Year segment button and the period
     label (e.g. "Sat, Aug 15, 2026" / "August 2026" / "2026"). */
  function readPeriod(body) {
    var mode = "day";
    var btns = body.querySelectorAll(".rht-seg-btn.sel");
    for (var i = 0; i < btns.length; i++) {
      var t = btns[i].textContent.trim();
      if (t === "Day") mode = "day";
      else if (t === "Month") mode = "month";
      else if (t === "Year") mode = "year";
    }
    var period = null;
    var per = body.querySelector(".rht-period");
    var label = per ? per.textContent.trim() : "";
    if (mode === "year") {
      if (/^\d{4}/.test(label)) period = label.slice(0, 4);
    } else if (label) {
      var d = new Date(label);
      if (isFinite(d.getTime())) {
        period = mode === "day" ? E.dateKey(d.getTime())
          : d.getFullYear() + "-" + pad2(d.getMonth() + 1);
      }
    }
    return { mode: mode, period: period, label: label };
  }

  function loadStores() {
    var points = lsJson(POINTS_KEY, []);
    if (!Array.isArray(points)) points = [];
    var businesses = lsJson(BIZ_KEY, null);
    if (!Array.isArray(businesses) || !businesses.length)
      businesses = E.DEFAULT_BIZ.map(function (b) { return { name: b.name, lat: b.lat, lon: b.lon, radiusMi: b.radiusMi }; });
    var meta = lsJson(META_KEY, { namedSpots: [] });
    if (!meta || !Array.isArray(meta.namedSpots)) meta = { namedSpots: [] };
    return { points: points, businesses: businesses, meta: meta };
  }

  /* Mirrors trips.js spotLabel(): in his model a spot is
     labelled by the business that contains it — dwell spots
     included, since they ARE businesses (autoCluster entries
     in the same list, drawn below as business circles). */
  function spotLabel(lat, lon, businesses) {
    return E.matchBusiness(lat, lon, businesses) || "Dwell Spot";
  }

  /* Everything the map draws for one period, computed with the
     engine from the raw stores. */
  function computeModel(mode, period) {
    var st = loadStores();
    var eng = st.points.map(function (p) { return { lat: p.lat, lon: p.lon, t: Date.parse(p.time) }; })
      .filter(function (p) { return isFinite(p.t); })
      .sort(function (a, b) { return a.t - b.t; });
    var clean = E.dedup(eng);
    var days = E.processPoints(eng).days;
    if (!period) {
      var keys = Object.keys(days).sort();
      period = keys.length ? periodOf(keys[keys.length - 1], mode) : periodOf(E.dateKey(Date.now()), mode);
    }
    var dayKeys = Object.keys(days).sort().filter(function (k) { return periodOf(k, mode) === period; });

    var tracks = [];
    dayKeys.forEach(function (k) {
      var dayPts = clean.filter(function (p) { return E.dateKey(p.t) === k; });
      days[k].trips.forEach(function (tr) {
        var pts = dayPts.filter(function (p) { return p.t >= tr.startTs && p.t <= tr.endTs; });
        if (pts.length >= 2) tracks.push(pts.map(function (p) { return { lat: p.lat, lon: p.lon }; }));
        else tracks.push([{ lat: tr.startLat, lon: tr.startLon }, { lat: tr.endLat, lon: tr.endLon }]);
      });
    });

    var pts = clean.filter(function (p) { return periodOf(E.dateKey(p.t), mode) === period; })
      .map(function (p) { return { lat: p.lat, lon: p.lon }; });

    /* Business hits for the period — trips.js checks the raw
       stored points; same here. */
    var active = {};
    eng.forEach(function (p) {
      if (periodOf(E.dateKey(p.t), mode) !== period) return;
      var b = E.matchBusiness(p.lat, p.lon, st.businesses);
      if (b) active[b] = true;
    });

    var dwells = [];
    dayKeys.forEach(function (k) {
      days[k].stops.forEach(function (s) {
        if (!s.dwell) return;
        dwells.push({
          lat: s.lat, lon: s.lon,
          label: spotLabel(s.lat, s.lon, st.businesses),
          sub: hm(s.startTs) + " → " + hm(s.endTs) + " · " + s.durationMin + " min dwell"
        });
      });
    });

    /* Circles are drawn only for the majors: Home is not a
       store, and pending auto clusters below the top 30 by
       points are the long tail — they live in the panel's
       review list, not on the map. Labels and hit-matching
       above still use the full list. */
    var autos = st.businesses.filter(function (b) { return b.autoCluster; })
      .slice().sort(function (a, b) { return (b.pts || 0) - (a.pts || 0); });
    var topKeys = {};
    autos.slice(0, 30).forEach(function (b) { topKeys[b.name + "@" + b.lat + "," + b.lon] = true; });
    var drawBusinesses = st.businesses.filter(function (b) {
      if (b.home) return false;
      return !b.autoCluster || topKeys[b.name + "@" + b.lat + "," + b.lon];
    });

    return {
      tracks: tracks, pts: pts, businesses: st.businesses, active: active,
      drawBusinesses: drawBusinesses,
      dwells: dwells, empty: !tracks.length && !dwells.length
    };
  }

  /* ---------------- map handle ---------------- */
  var handle = null, handleContainer = null;
  function dropHandle() {
    if (handle) { try { handle.destroy(); } catch (e) {} handle = null; handleContainer = null; }
  }
  function noteEl() { return document.getElementById("rhtm-note"); }
  function mapUnavailable() {
    var n = noteEl();
    if (n) n.textContent = "Map unavailable here — the list still shows every point.";
    view.view = "list"; saveView(); applyView();
  }

  function drawMap() {
    var mapDiv = document.getElementById("rhtm-map");
    var body = document.getElementById("rht-body");
    if (!mapDiv || !body || view.view !== "map") return;
    ensureProvider(function (p) {
      mapDiv = document.getElementById("rhtm-map");
      body = document.getElementById("rht-body");
      if (!mapDiv || !body || view.view !== "map") return;
      if (!p) { mapUnavailable(); return; }
      if (!handle || handleContainer !== mapDiv) {
        dropHandle();
        try { handle = p.create(mapDiv); } catch (e) { handle = null; }
        handleContainer = mapDiv;
        if (!handle) { mapUnavailable(); return; }
      }
      var st = readPeriod(body);
      var model = computeModel(st.mode, st.period);
      try {
        handle.clear();
        model.tracks.forEach(function (t) { handle.drawTrack(t); });
        if (view.showPoints) handle.drawPoints(model.pts);
        if (view.showBiz) model.drawBusinesses.forEach(function (b) { handle.drawBusiness(b, !!model.active[b.name]); });
        model.dwells.forEach(function (d) { handle.drawDwell(d); });
        var fitOk = typeof handle.fit === "function" ? handle.fit() : true;
        if (fitOk === false) { mapUnavailable(); return; }
        var n = noteEl();
        if (n) n.textContent = model.empty ? "No trips recorded in this period — business stops are still shown." : "";
        requestAnimationFrame(function () {
          if (handle && view.view === "map") { try { handle.invalidate(); } catch (e) {} }
        });
      } catch (e) {
        mapUnavailable();
      }
    });
  }

  /* ---------------- DOM chrome ---------------- */
  function injectCss() {
    if (document.getElementById("rhtm-css")) return;
    var css = document.createElement("style");
    css.id = "rhtm-css";
    css.textContent =
      "#rhtm-bar{margin-bottom:12px}" +
      "#rhtm-opts{display:flex;gap:18px;margin-top:10px;font-size:14px}" +
      "#rhtm-opts label{display:flex;align-items:center;gap:6px;cursor:pointer;min-height:32px}" +
      "#rhtm-opts input{width:18px;height:18px;accent-color:var(--accent,#ffb02e)}" +
      "#rhtm-note{margin-top:8px;font-size:13px;color:var(--dim,#a89a83);line-height:1.4}" +
      "#rhtm-note:empty{display:none}" +
      "#rhtm-wrap{margin-bottom:12px}" +
      "#rhtm-map{height:54vh;min-height:320px;border-radius:10px;overflow:hidden;border:1px solid var(--border,#343a44);background:var(--surface-2,#262b33)}" +
      ".rhtm-pin-wrap{background:none;border:0}" +
      ".rhtm-pin{display:inline-flex;align-items:center;gap:2px;transform:translate(-50%,-100%);background:var(--surface,#fffaf0);border:1px solid #d29922;color:#2e2318;border-radius:999px;padding:2px 8px 2px 5px;font-size:12px;font-weight:600;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.35)}";
    document.head.appendChild(css);
  }

  function buildChrome(body) {
    var bar = el("div"); bar.id = "rhtm-bar";
    var seg = el("div", "rht-seg");
    var listBtn = el("button", "rht-seg-btn", "☰ List");
    listBtn.setAttribute("data-view", "list");
    listBtn.onclick = function () { view.view = "list"; saveView(); applyView(); };
    var mapBtn = el("button", "rht-seg-btn", "🗺 Map");
    mapBtn.setAttribute("data-view", "map");
    mapBtn.onclick = function () { view.view = "map"; saveView(); applyView(); };
    seg.appendChild(listBtn); seg.appendChild(mapBtn);
    bar.appendChild(seg);
    var opts = el("div"); opts.id = "rhtm-opts";
    [["showPoints", "All Points"], ["showBiz", "Businesses"]].forEach(function (kv) {
      var lab = el("label");
      var cb = el("input");
      cb.type = "checkbox"; cb.checked = !!view[kv[0]];
      cb.onchange = function () { view[kv[0]] = cb.checked; saveView(); if (view.view === "map") drawMap(); };
      lab.appendChild(cb);
      lab.appendChild(document.createTextNode(kv[1]));
      opts.appendChild(lab);
    });
    bar.appendChild(opts);
    var note = el("div"); note.id = "rhtm-note";
    bar.appendChild(note);
    var wrap = el("div"); wrap.id = "rhtm-wrap";
    var mapDiv = el("div"); mapDiv.id = "rhtm-map";
    wrap.appendChild(mapDiv);
    body.insertBefore(wrap, body.firstChild);
    body.insertBefore(bar, body.firstChild);
  }

  function applyView() {
    var body = document.getElementById("rht-body");
    if (!body) return;
    var bar = document.getElementById("rhtm-bar");
    var wrap = document.getElementById("rhtm-wrap");
    if (!bar || !wrap) return;
    var btns = bar.querySelectorAll(".rht-seg-btn");
    for (var i = 0; i < btns.length; i++)
      btns[i].classList.toggle("sel", btns[i].getAttribute("data-view") === view.view);
    var opts = document.getElementById("rhtm-opts");
    if (opts) opts.style.display = view.view === "map" ? "flex" : "none";
    var isMap = view.view === "map";
    wrap.style.display = isMap ? "block" : "none";
    Array.prototype.forEach.call(body.children, function (ch) {
      if (ch === bar || ch === wrap) return;
      ch.style.display = isMap ? "none" : "";
    });
    if (isMap) drawMap();
  }

  function refresh() {
    var body = document.getElementById("rht-body");
    if (!body) return;
    injectCss();
    if (!document.getElementById("rhtm-bar")) { dropHandle(); buildChrome(body); }
    applyView();
  }

  /* trips.js re-renders #rht-body (innerHTML reset) on every
     interaction — watch for that and re-inject our chrome. */
  function boot() {
    var body = document.getElementById("rht-body");
    if (!body) { setTimeout(boot, 120); return; }
    refresh();
    var mo = new MutationObserver(function () { refresh(); });
    mo.observe(body, { childList: true });
    /* A provider whose map fails asynchronously (e.g. the app
       runtime's base style can't load) raises this — fall back to
       the list with the note, like sharing.js does. */
    window.addEventListener("tripsmap:unavailable", function () {
      if (view.view === "map") mapUnavailable();
    });
    window.addEventListener("resize", function () {
      if (handle && view.view === "map") { try { handle.invalidate(); } catch (e) {} }
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
