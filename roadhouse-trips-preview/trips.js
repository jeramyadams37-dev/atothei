/* RoadHouse Trips — GPS trip logger (mileage + IRS deduction).
   Additive injected script, bundle untouched — same pattern as
   sharing.js / overlay-link.js. Engine: trip-engine.js
   (window.TripEngine), ported from Jeramy's own Trip Toggle code.

   Data model is HIS, verbatim (real patched file,
   ~/trip-toggle-ref/index-patched.html): points live in
   localStorage "trip_toggle_points_v1" as {time ISO, lat, lon};
   businesses in "trip_toggle_biz_v1" (defaults: his 4 Springfield
   stops). Dwell spots ARE businesses: his
   clusterDwellBusinesses() runs over all points — or, at
   full-history scale / after an import, the engine's
   store-grade clusterStoreCandidates() (merge + repeat-place
   bar) — and the results
   (autoCluster: true) are merged into the same businesses list,
   replacing prior auto entries and keeping manual ones. The
   "Your stores" review lets the driver Rename / Keep a found
   store (graduating it to a normal business) or Remove it —
   removals are remembered by rounded coords in the meta store
   so they never resurrect. The opt-in "Name my stores" button
   names the top 30 found stores from OpenStreetMap (Overpass,
   Nominatim fallback; results cached in the meta store) —
   the only network this feature ever makes, and only on tap.
   The lookup casts a wider net for big clusters and never
   accepts a bare road name as a store; see the naming section.
   Imports come through the engine's
   convertImport: Google Maps Timeline exports, Takeout files,
   his seed object and raw point arrays all land as points.
   The tracking flag + the auto-cluster signature live in
   "roadhouse.trips.v1". Trip data stays on this phone — trips,
   miles and tax figures are never sent anywhere (same rule as
   the rest of RoadHouse); the one exception is the naming
   button above, which sends a store spot's coordinates to
   OpenStreetMap only when the driver taps it.

   Logging goes through the native bridge contract from his
   patched file: window.TripNative with start(callback) /
   stop(), the callback receiving fixes {lat, lon, time}, and
   window._nativeTracking tracking state. Until the native
   Capacitor background-geolocation bridge lands, this file
   installs a web implementation of that exact contract
   (geolocation.watchPosition, his options) when no native
   bridge is present — the native step only has to provide
   window.TripNative first; the engine and this UI stay as
   they are. */
(function () {
  "use strict";
  var E = window.TripEngine;
  if (!E) return;
  var POINTS_KEY = "trip_toggle_points_v1";
  var BIZ_KEY = "trip_toggle_biz_v1";
  var META_KEY = "roadhouse.trips.v1";

  /* ---------------- storage (his model) ---------------- */
  function lsJson(k, dflt) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : dflt; } catch (e) { return dflt; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  var points = lsJson(POINTS_KEY, []);
  if (!Array.isArray(points)) points = [];
  var businesses = lsJson(BIZ_KEY, null);
  if (!Array.isArray(businesses) || !businesses.length)
    businesses = E.DEFAULT_BIZ.map(function (b) { return { name: b.name, lat: b.lat, lon: b.lon, radiusMi: b.radiusMi }; });
  var meta = lsJson(META_KEY, { tracking: false, autoSig: "" });
  if (!meta || typeof meta !== "object") meta = { tracking: false, autoSig: "" };
  if (!Array.isArray(meta.removedSpots)) meta.removedSpots = [];
  if (typeof meta.grade !== "boolean") meta.grade = false;
  if (!meta.nameCache || typeof meta.nameCache !== "object") meta.nameCache = {};
  function savePoints() { lsSet(POINTS_KEY, points); }
  function saveBiz() { lsSet(BIZ_KEY, businesses); }
  function saveMeta() { lsSet(META_KEY, meta); }

  /* His dwell model: cluster ALL points into auto businesses
     and merge — prior autoCluster entries are replaced, manual
     businesses (defaults + pins + renames) are kept. Recomputed
     ONLY when the points signature changes (boot, seed load,
     import) — plain renders and period changes never
     re-cluster; the signature below also carries the grading
     mode so a mode switch recomputes exactly once.
     Two grades of clustering (engine): the LIVE grade is his
     clusterDwellBusinesses() verbatim (0.06 mi, >= 8 pts),
     right for a live session's small point set. The
     STORE grade (engine clusterStoreCandidates) takes over
     once the point set is a real history — more than 5,000
     points, or any file import / seed load: clusters merge
     within 0.10 mi and only repeat places survive (>= 25
     points across >= 3 distinct days). Without it a
     155k-point import minted 1,300+ "stores" out of doorsteps
     and traffic-light pauses. Once graded, a store stays
     graded (history only grows). */
  function pointsSig() { return points.length + "|" + (points.length ? points[points.length - 1].time : ""); }
  function refreshAutoBiz(force, gradeWanted) {
    if (gradeWanted || points.length > 5000) meta.grade = true;
    var sig = pointsSig() + (meta.grade ? "|sg" : "|lv");
    if (!force && meta.autoSig === sig) { saveMeta(); return; }
    meta.autoSig = sig;
    var eng = points.map(function (p) { return { lat: p.lat, lon: p.lon, t: Date.parse(p.time) }; })
      .filter(function (p) { return isFinite(p.t); })
      .sort(function (a, b) { return a.t - b.t; });
    var found = meta.grade ? E.clusterStoreCandidates(eng) : E.clusterDwellBusinesses(eng);
    var auto = found.filter(function (b) {
      // A store the driver removed stays removed: fresh clusters
      // landing on a remembered spot (rounded coords, tolerant
      // of centroid drift) are dropped...
      for (var i = 0; i < meta.removedSpots.length; i++) {
        var r = meta.removedSpots[i];
        if (E.haversineMi(b.lat, b.lon, r.lat, r.lon) <= 0.06) return false;
      }
      // ...and a cluster already kept or named as a manual
      // business (defaults included) is not duplicated by a
      // fresh auto entry at the same place.
      return !businesses.some(function (m) {
        return !m.autoCluster && E.haversineMi(b.lat, b.lon, m.lat, m.lon) <= (b.radiusMi || 0.08);
      });
    });
    businesses = businesses.filter(function (b) { return !b.autoCluster; }).concat(auto);
    saveBiz(); saveMeta();
  }

  /* Removing a found store is remembered by its rounded
     coordinates, so re-imports and re-clustering never bring
     it back. Manual pins and the default businesses are never
     recorded — removing those is just a list edit. */
  function recordRemoval(b) {
    var spot = { lat: Number(b.lat.toFixed(4)), lon: Number(b.lon.toFixed(4)) };
    var dup = meta.removedSpots.some(function (r) {
      return E.haversineMi(spot.lat, spot.lon, r.lat, r.lon) <= 0.06;
    });
    if (!dup) { meta.removedSpots.push(spot); saveMeta(); }
  }

  /* Derived days, cached on a points signature. */
  var daysCache = null, daysSig = "";
  function getDays() {
    var sig = points.length + "|" + (points.length ? points[points.length - 1].time : "");
    if (daysCache && sig === daysSig) return daysCache;
    var eng = points.map(function (p) { return { lat: p.lat, lon: p.lon, t: Date.parse(p.time) }; })
      .filter(function (p) { return isFinite(p.t); });
    daysCache = E.processPoints(eng).days;
    daysSig = sig;
    return daysCache;
  }

  /* ---------------- TripNative bridge ----------------
     His patched file's contract, verbatim: the toggle prefers
     window.TripNative.start(callback) / window.TripNative.stop()
     when a native bridge provides them, and tracks state in
     window._nativeTracking. The callback receives fixes
     {lat, lon, time} (time = ISO string). When no native bridge
     is present (this build, the preview), install a web
     implementation of the same contract on watchPosition with
     his options; the native Capacitor bridge later only has to
     register window.TripNative before this script runs. */
  var gpsErr = "";
  var TripNative = window.TripNative;
  if (!TripNative || typeof TripNative.start !== "function") {
    var webWatchId = null, webCb = null;
    TripNative = {
      start: function (cb) {
        webCb = cb;
        window._nativeTracking = true;
        if (webWatchId != null) return Promise.resolve(true);
        if (!navigator.geolocation) {
          gpsErr = "Geolocation unavailable";
          window._nativeTracking = false;
          return Promise.resolve(false);
        }
        webWatchId = navigator.geolocation.watchPosition(function (pos) {
          gpsErr = "";
          if (webCb) webCb({ lat: pos.coords.latitude, lon: pos.coords.longitude, time: new Date(pos.timestamp || Date.now()).toISOString() });
        }, function (e) { gpsErr = "GPS: " + e.message; renderStatus(); },
          { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 });
        return Promise.resolve(true);
      },
      stop: function () {
        if (webWatchId != null && navigator.geolocation) navigator.geolocation.clearWatch(webWatchId);
        webWatchId = null;
        window._nativeTracking = false;
        return Promise.resolve();
      }
    };
    window.TripNative = TripNative;
  }
  if (typeof window._nativeTracking !== "boolean") window._nativeTracking = false;
  window.TripTracker = TripNative; // alias: the bridge under its old port name

  /* His recordFix(): every fix is stored as {time, lat, lon};
     the engine dedups at read time. */
  function onPoint(p) {
    if (!p) { renderStatus(); return; }
    points.push({ time: p.time || new Date().toISOString(), lat: Number(p.lat), lon: Number(p.lon) });
    savePoints();
    if (panelOpen) render();
  }
  function setTracking(on) {
    meta.tracking = !!on;
    if (on) TripNative.start(onPoint); else TripNative.stop();
    saveMeta();
    render();
  }

  /* ---------------- helpers ---------------- */
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function hm(ts) { var d = new Date(ts); return pad2(d.getHours()) + ":" + pad2(d.getMinutes()); }
  function money(n) { return "$" + n.toFixed(2); }
  function dayLabel(k) {
    var p = k.split("-");
    return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
  }
  function shiftKey(k, mode, dir) {
    var p = k.split("-"), y = +p[0], m = +p[1], d = +p[2];
    var dt = mode === "day" ? new Date(y, m - 1, d + dir) : mode === "month" ? new Date(y, m - 1 + dir, 1) : new Date(y + dir, 0, 1);
    return dt.getFullYear() + "-" + pad2(dt.getMonth() + 1) + "-" + pad2(dt.getDate());
  }
  function periodOf(k, mode) { return mode === "day" ? k : mode === "month" ? k.slice(0, 7) : k.slice(0, 4); }
  function periodLabel(k, mode) {
    var p = k.split("-");
    if (mode === "day") return dayLabel(k);
    if (mode === "month") return new Date(+p[0], +p[1] - 1, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });
    return p[0];
  }
  function totalsFor(period, mode) {
    var days = getDays(), t = { trips: 0, miles: 0, deduction: 0, days: [] };
    Object.keys(days).sort().forEach(function (k) {
      if (periodOf(k, mode) !== period) return;
      var d = days[k], dm = 0, dd = 0;
      d.trips.forEach(function (tr) { dm += tr.miles; dd += tr.deduction; });
      t.trips += d.trips.length; t.miles += dm; t.deduction += dd;
      t.days.push({ key: k, trips: d.trips.length, miles: dm, deduction: dd });
    });
    t.miles = Math.round(t.miles * 100) / 100;
    t.deduction = Math.round(t.deduction * 100) / 100;
    return t;
  }
  /* Per-point business index, cached on a points+businesses
     signature: for every stored point, the business it falls
     in (if any), its local day, and which of that day's trips
     contains it. Built once per signature change — renders
     and period flips consume the cache instead of rescanning
     points x businesses (at 155k points against 1,300+
     businesses that rescan was the panel freeze). */
  var bizIdxCache = null, bizIdxSig = "";
  function getBizIndex() {
    var sig = pointsSig() + "#" + businesses.map(function (b) {
      return b.name + "@" + b.lat + "," + b.lon + "/" + (b.radiusMi || 0.12) +
        (b.extraPoints ? "+" + b.extraPoints.map(function (x) { return x.lat + "," + x.lon; }).join("+") : "");
    }).join("|");
    if (bizIdxCache && sig === bizIdxSig) return bizIdxCache;
    var days = getDays(), win = {};
    Object.keys(days).forEach(function (k) {
      win[k] = days[k].trips.map(function (tr) { return [tr.startTs, tr.endTs]; });
    });
    bizIdxCache = points.map(function (p) {
      var t = Date.parse(p.time);
      if (!isFinite(t)) return null;
      var name = E.matchBusiness(p.lat, p.lon, businesses);
      if (!name) return null;
      var k = E.dateKey(t), trip = -1, ws = win[k] || [];
      for (var i = 0; i < ws.length; i++) if (t >= ws[i][0] && t <= ws[i][1]) { trip = i; break; }
      return { day: k, name: name, trip: trip };
    });
    bizIdxSig = sig;
    return bizIdxCache;
  }
  /* Businesses hit in a period, ranked: most trips touched
     first, then most points, then name. The Highlights card
     shows only the top of this list (see render). */
  function bizHitsForPeriod(period, mode) {
    var tally = {};
    getBizIndex().forEach(function (e) {
      if (!e || periodOf(e.day, mode) !== period) return;
      var h = tally[e.name] || (tally[e.name] = { name: e.name, pts: 0, trips: {} });
      h.pts++;
      if (e.trip >= 0) h.trips[e.day + "#" + e.trip] = true;
    });
    return Object.keys(tally).map(function (k) {
      var h = tally[k];
      return { name: h.name, pts: h.pts, trips: Object.keys(h.trips).length };
    }).sort(function (a, b) {
      return b.trips - a.trips || b.pts - a.pts || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    });
  }
  /* In his model a spot is labelled by the business that
     contains it — dwell spots included, since they ARE
     businesses (autoCluster entries in the same list). */
  function spotLabel(lat, lon) {
    return E.matchBusiness(lat, lon, businesses) || "Dwell Spot";
  }
  function bizAt(lat, lon) {
    for (var i = 0; i < businesses.length; i++) {
      var b = businesses[i];
      if (E.haversineMi(lat, lon, b.lat, b.lon) <= (b.radiusMi || 0.12)) return b;
      var ex = b.extraPoints;
      if (ex) for (var j = 0; j < ex.length; j++) {
        if (E.haversineMi(lat, lon, ex[j].lat, ex[j].lon) <= (ex[j].radiusMi || b.radiusMi || 0.12)) return b;
      }
    }
    return null;
  }
  /* Naming a spot = naming the business there: rename the
     business whose radius contains the spot, or pin a new
     manual business at the spot (his "+ Pin Last Fix" model). */
  function nameSpot(lat, lon) {
    var existing = bizAt(lat, lon);
    var name = window.prompt("Name this spot (e.g. Walmart Springfield):", existing ? existing.name : "");
    if (name == null) return;
    name = name.trim();
    if (!name) return;
    if (existing) existing.name = name;
    else businesses.push({ name: name, lat: lat, lon: lon, radiusMi: 0.12 });
    saveBiz(); render();
  }
  /* Stores review actions. Keep (and Rename) graduate a found
     store into a normal business: the autoCluster flag comes
     off, so it survives re-clustering and is never duplicated
     by a fresh auto entry. Remove drops it and remembers the
     spot (recordRemoval) so it never comes back. */
  function keepBiz(b, rename) {
    if (rename) {
      var name = window.prompt("Store name:", b.name);
      if (name == null) return;
      name = name.trim();
      if (!name) return;
      b.name = name;
      if (b.home && name !== "Home") delete b.home; // renamed away from Home: a store again
    }
    delete b.autoCluster;
    saveBiz(); render();
  }
  function removeAutoBiz(b) {
    recordRemoval(b);
    var i = businesses.indexOf(b);
    if (i >= 0) businesses.splice(i, 1);
    saveBiz(); render();
  }

  /* ---------------- store naming (opt-in, OpenStreetMap) ----
     "Name my stores" is a button the driver taps — never
     automatic. For the top NAME_TOP pending auto clusters by
     points it asks OpenStreetMap for the nearest named place:
     an Overpass query for named POIs first, with a Nominatim
     reverse geocode as fallback. The Overpass radius is 150 m,
     or 300 m for a cluster with >= 1,000 points — a big
     store's parking-lot centroid can sit farther than 150 m
     from the store's mapped point (his biggest work cluster,
     39k points, came back unnamed at 150 m). Within the
     radius, the nearest tagged POI (shop / amenity / leisure
     / tourism) beats any closer untagged result, and a bare
     road name is never accepted as a store — neither an
     Overpass way tagged only highway, nor a Nominatim
     highway/road answer ("East Sangamon Street" is a street,
     not a store); the spot counts as unnamed. Requests run
     one at a time with a polite pause. Answers are cached in
     meta.nameCache by rounded coordinates, stamped with
     NAME_CACHE_VER: a found name is cached forever, but a
     "no name found" answer cached under an older version is
     re-asked ONCE under the current version — the lookup
     rules improved, so an old miss is not proof nothing is
     there — and only ever on a tap, never automatically; a
     network failure caches nothing and can be retried later.
     A named store graduates (engine graduateNamedStore): it
     keeps the name through re-clustering, and a second
     cluster resolving to the same name within 0.25 mi merges
     into it. Only the spot coordinates leave the phone, only
     on this tap. */
  var NAME_TOP = 30;
  var NAME_CACHE_VER = 2;
  var namingBusy = false;
  var nameMsg = "";
  function autosSorted() {
    return businesses.filter(function (b) { return b.autoCluster; })
      .slice().sort(function (a, b) { return (b.pts || 0) - (a.pts || 0); });
  }
  function setNameProgress(txt) {
    nameMsg = txt;
    var nodes = document.querySelectorAll(".rht-name-progress");
    for (var i = 0; i < nodes.length; i++) nodes[i].textContent = txt;
  }
  function osmJson(url, opts) {
    return fetch(url, opts).then(function (r) {
      if (!r.ok) throw new Error("osm http " + r.status);
      return r.json();
    });
  }
  /* A named element that is only a road (highway tag, no
     place tags at all) is a street name, not a store. */
  function isRoadOnly(tags) {
    return !!(tags && tags.highway && !tags.shop && !tags.amenity &&
      !tags.leisure && !tags.tourism);
  }
  function overpassName(lat, lon, radiusM) {
    var q = "[out:json][timeout:15];(" +
      'node["name"](around:' + radiusM + "," + lat + "," + lon + ");" +
      'way["name"](around:' + radiusM + "," + lat + "," + lon + "));out center 60;";
    return osmJson("https://overpass-api.de/api/interpreter", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "data=" + encodeURIComponent(q)
    }).then(function (data) {
      var best = null, bestScore = Infinity;
      ((data && data.elements) || []).forEach(function (e) {
        if (!e || !e.tags || !e.tags.name) return;
        if (isRoadOnly(e.tags)) return; // a street is not a store
        var elat = e.lat != null ? e.lat : (e.center && e.center.lat);
        var elon = e.lon != null ? e.lon : (e.center && e.center.lon);
        if (elat == null || elon == null) return;
        var poi = (e.tags.shop || e.tags.amenity || e.tags.leisure || e.tags.tourism) ? 0 : 1000;
        var score = poi + E.haversineMi(lat, lon, elat, elon);
        if (score < bestScore) { bestScore = score; best = String(e.tags.name); }
      });
      return best;
    }, function () { return null; }); // Overpass down -> Nominatim still gets a say
  }
  function nominatimName(lat, lon) {
    return osmJson("https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=" +
      lat + "&lon=" + lon + "&zoom=18").then(function (d) {
        if (!d || !d.name) return null;
        // When no place is mapped there, Nominatim answers
        // with the street itself — class/category "highway",
        // or an addresstype of "road". A named business ON
        // that road still counts: it comes back as its own
        // place result, not as the road.
        var cls = d.category || d["class"];
        if (cls === "highway" || d.addresstype === "road") return null;
        return String(d.name);
      });
  }
  function lookupStoreName(lat, lon, pts) {
    // Big clusters get the wide net: their centroid is a
    // parking-lot average and can sit well over 150 m from
    // the store's mapped point.
    var radiusM = (pts || 0) >= 1000 ? 300 : 150;
    return overpassName(lat, lon, radiusM).then(function (n) {
      if (n) return { name: n, src: "overpass", usedNominatim: false };
      return nominatimName(lat, lon).then(function (n2) {
        return { name: n2, src: n2 ? "nominatim" : null, usedNominatim: true };
      });
    });
  }
  function nameMyStores() {
    if (namingBusy) return;
    var top = autosSorted().slice(0, NAME_TOP);
    if (!top.length) {
      nameMsg = "No unnamed stores waiting — places you stop at often will show up here after an import.";
      render();
      return;
    }
    namingBusy = true;
    var total = top.length, named = 0, merged = 0, noName = 0, failed = 0, i = 0;
    nameMsg = "Naming stores… 0/" + total;
    render(); // make sure the progress lines exist in both cards
    (function step() {
      if (i >= top.length) {
        namingBusy = false;
        var parts = [];
        if (named) parts.push("named " + named + " store" + (named === 1 ? "" : "s"));
        if (merged) parts.push(merged + " merged into a store already listed");
        if (noName) parts.push(noName + " had no named place nearby");
        if (failed) parts.push(failed + " couldn't be reached — tap Name my stores to try again");
        nameMsg = parts.length ? "Done — " + parts.join(" · ") + "." : "Done.";
        saveBiz(); saveMeta(); render();
        return;
      }
      var b = top[i++];
      if (businesses.indexOf(b) < 0) { step(); return; } // merged into a store named earlier in this pass
      setNameProgress("Naming stores… " + i + "/" + total);
      var key = b.lat.toFixed(4) + "," + b.lon.toFixed(4);
      var cached = meta.nameCache[key];
      // A found name is cached forever. A "no name" answer is
      // trusted only at the current cache version — one left
      // behind by older lookup rules falls through and is
      // re-asked once, here on this tap, then re-stamped.
      if (cached && (cached.name || (cached.v || 1) >= NAME_CACHE_VER)) {
        if (cached.name) {
          var r = E.graduateNamedStore(businesses, b, cached.name);
          if (r.merged) merged++; else named++;
          saveBiz();
        } else noName++;
        setTimeout(step, 30);
        return;
      }
      lookupStoreName(b.lat, b.lon, b.pts).then(function (res) {
        meta.nameCache[key] = { name: res.name, src: res.src, v: NAME_CACHE_VER };
        saveMeta();
        if (res.name) {
          var r2 = E.graduateNamedStore(businesses, b, res.name);
          if (r2.merged) merged++; else named++;
          saveBiz();
        } else noName++;
        setTimeout(step, res.usedNominatim ? 1000 : 350); // Nominatim asks 1 req/s
      }, function () {
        failed++; // offline / unreachable: cache nothing, retry stays possible
        setTimeout(step, 350);
      });
    })();
  }
  function nameButton() {
    var btn = el("button", "rht-btn accent", "✨ Name my stores");
    btn.onclick = nameMyStores;
    return btn;
  }
  function nameProgressLine() {
    var n = el("div", "rht-line rht-name-progress", nameMsg);
    return n;
  }

  /* The Home suggestion, cached on a points+businesses
     signature: the biggest pending cluster whose points are
     majority overnight. A chip on its review row only —
     "Name it Home" graduates it flagged as home, and home is
     excluded from Business Highlights (it is not a store).
     Once any business is flagged home the suggestion retires
     entirely — his real run named Home correctly, then got a
     "Looks like home" chip on a second cluster. */
  var homeCache = null, homeSig = "";
  function getHomeCandidate() {
    if (businesses.some(function (b) { return b.home; })) return null;
    var autos = businesses.filter(function (b) { return b.autoCluster; });
    if (!autos.length || !points.length) return null;
    var sig = pointsSig() + "#" + autos.map(function (b) { return b.lat + "," + b.lon; }).join("|");
    if (homeCache && sig === homeSig) return homeCache;
    var eng = points.map(function (p) { return { lat: p.lat, lon: p.lon, t: Date.parse(p.time) }; })
      .filter(function (p) { return isFinite(p.t); });
    homeCache = E.homeCandidate(eng, businesses);
    homeSig = sig;
    return homeCache;
  }
  function nameHome(b) {
    b.name = "Home";
    b.home = true;
    delete b.autoCluster;
    saveBiz(); render();
  }

  /* ---------------- exports ---------------- */
  function download(name, text) {
    var blob = new Blob([text], { type: "text/csv" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 400);
  }
  /* His export, verbatim format: every stored point with the
     business it falls in ("" when none) — matched through the
     cached per-point index, same first-match rule. */
  function exportPointsCsv() {
    var idx = getBizIndex();
    var rows = ["time,lat,lon,business"];
    points.forEach(function (p, i) {
      rows.push(p.time + "," + p.lat + "," + p.lon + ",\"" + (idx[i] ? idx[i].name : "") + "\"");
    });
    download("trip_toggle_export.csv", rows.join("\n"));
  }
  /* Per-trip mileage report (the brief's addition). */
  function exportTripsCsv() {
    var days = getDays(), lines = ["date,start,end,miles,rate,deduction"], tm = 0, td = 0;
    Object.keys(days).sort().forEach(function (k) {
      days[k].trips.forEach(function (tr) {
        lines.push([tr.date, hm(tr.startTs), hm(tr.endTs), tr.miles.toFixed(2), tr.rate.toFixed(3), tr.deduction.toFixed(2)].join(","));
        tm += tr.miles; td += tr.deduction;
      });
    });
    lines.push(["TOTAL", "", "", tm.toFixed(2), "", td.toFixed(2)].join(","));
    download("roadhouse-mileage-report.csv", lines.join("\n"));
  }

  /* ---------------- import ----------------
     One door for every file a driver can bring: the engine's
     convertImport sniffs the shape — a Google Maps Timeline
     export (semanticSegments), a Google Takeout Location
     History (E7 locations) or Timeline (timelineObjects), his
     day-keyed seed object, or a raw [{time, lat, lon}] array —
     and converts it to points. File import APPENDS, like his;
     exact duplicate fixes already stored are skipped so
     re-importing the same file doesn't double the history.
     His auto-seed path is the opposite: it REPLACES, and only
     runs when storage is empty (see seedFromTimeline below).
     After any successful import the dwell businesses are
     re-clustered over the full history and merged, so the
     "Your stores" review below lists every store found. A
     file that matches nothing changes nothing. */
  var importMsg = "";
  var storesMsg = "";
  var storesExpanded = false;
  var bizExpanded = false;
  function appendPoints(incoming) {
    var seen = {};
    points.forEach(function (p) { seen[p.time + "|" + p.lat + "|" + p.lon] = true; });
    var added = 0, daySet = {};
    incoming.forEach(function (p) {
      var key = p.time + "|" + p.lat + "|" + p.lon;
      if (seen[key]) return;
      seen[key] = true;
      points.push(p);
      added++;
      daySet[E.dateKey(Date.parse(p.time))] = true;
    });
    points.sort(function (a, b) { return Date.parse(a.time) - Date.parse(b.time); });
    savePoints();
    return { added: added, days: Object.keys(daySet).length };
  }
  function importFile(file) {
    var rd = new FileReader();
    rd.onload = function () {
      var data;
      try { data = JSON.parse(rd.result); }
      catch (e) {
        importMsg = "That file doesn't look like a Google Timeline export or a trips file.";
        render();
        return;
      }
      var conv = E.convertImport(data);
      if (!conv || !conv.points.length) {
        importMsg = "That file doesn't look like a Google Timeline export or a trips file.";
        render();
        return;
      }
      var incoming = conv.points.map(function (p) {
        return { time: new Date(p.t).toISOString(), lat: p.lat, lon: p.lon };
      });
      var res = appendPoints(incoming);
      storesExpanded = false;
      refreshAutoBiz(true, true); // a file import is a history: store-grade clustering
      importMsg = "Imported " + conv.label + ": " + res.added.toLocaleString() +
        " points · " + res.days + " day" + (res.days === 1 ? "" : "s") +
        " — your stores are listed below.";
      var keys = Object.keys(getDays()).sort();
      if (keys.length) cursor = keys[keys.length - 1];
      render();
    };
    rd.readAsText(file);
  }

  /* His seedFromTimeline(): when no points are stored yet, try
     to load ./timeline_seed.json sitting next to the app and
     REPLACE the (empty) store with it, then cluster dwell
     businesses. In the RoadHouse app there is no seed file, so
     this quietly does nothing; in a folder/preview deployment
     with the seed beside the page it behaves exactly like his. */
  function seedFromTimeline() {
    if (points.length || typeof fetch !== "function") return;
    fetch("./timeline_seed.json", { cache: "no-store" }).then(function (res) {
      return res && res.ok ? res.json() : null;
    }).then(function (grouped) {
      if (!grouped || points.length) return;
      var seeded = E.seedToPoints(grouped);
      if (!seeded.length) return;
      points = seeded.map(function (p) { return { time: new Date(p.t).toISOString(), lat: p.lat, lon: p.lon }; });
      savePoints();
      refreshAutoBiz(true, true); // a seed load is a history too: store-grade
      if (panelOpen) render();
    }).catch(function () {});
  }

  /* His "+ Pin Last Fix": name the latest fix as a business. */
  function pinLastFix() {
    if (!points.length) { importMsg = "No fixes yet — turn tracking on or import history first."; render(); return; }
    var last = points[points.length - 1];
    var name = window.prompt("Business name for this stop:", "Custom Stop");
    if (!name) return;
    businesses.push({ name: name, lat: last.lat, lon: last.lon, radiusMi: 0.12 });
    saveBiz(); render();
  }

  /* ---------------- UI ---------------- */
  var panel, body, panelOpen = false;
  var mode = "day";
  var cursor = (function () {
    var keys = Object.keys(getDays()).sort();
    return keys.length ? keys[keys.length - 1] : E.dateKey(Date.now());
  })();

  function renderStatus() {
    var s = document.getElementById("rht-status");
    if (!s) return;
    s.textContent = gpsErr || (window._nativeTracking ? "Recording (" + points.length + " pts)" : (points.length ? points.length + " pts stored" : "Idle"));
  }

  function card(title) {
    var c = el("div", "rht-card");
    if (title) c.appendChild(el("div", "rht-card-title", title));
    body.appendChild(c);
    return c;
  }

  function render() {
    if (!body) return;
    body.innerHTML = "";
    var days = getDays();

    /* Tracking */
    var tc = card(null);
    var on = !!window._nativeTracking;
    var tbtn = el("button", "rht-toggle " + (on ? "on" : "off"), on ? "Tracking: ON" : "Tracking: OFF");
    tbtn.onclick = function () { setTracking(!window._nativeTracking); };
    tc.appendChild(tbtn);
    var st = el("div", "rht-status"); st.id = "rht-status";
    tc.appendChild(st);
    tc.appendChild(el("div", "rht-note", "Web logger: records while RoadHouse is open on screen. Background logging arrives with the native update — the switch and your data won't change."));
    renderStatus();

    /* Rollup */
    var rc = card(null);
    var seg = el("div", "rht-seg");
    ["day", "month", "year"].forEach(function (m) {
      var b = el("button", "rht-seg-btn" + (mode === m ? " sel" : ""), m === "day" ? "Day" : m === "month" ? "Month" : "Year");
      b.onclick = function () { mode = m; render(); };
      seg.appendChild(b);
    });
    rc.appendChild(seg);
    var nav = el("div", "rht-nav");
    var prev = el("button", "rht-nav-btn", "‹");
    prev.onclick = function () { cursor = shiftKey(cursor, mode, -1); render(); };
    var next = el("button", "rht-nav-btn", "›");
    next.onclick = function () { cursor = shiftKey(cursor, mode, 1); render(); };
    nav.appendChild(prev);
    nav.appendChild(el("div", "rht-period", periodLabel(cursor, mode)));
    nav.appendChild(next);
    rc.appendChild(nav);
    var period = periodOf(cursor, mode);
    var tot = totalsFor(period, mode);
    var stats = el("div", "rht-stats");
    [["Miles", tot.miles.toFixed(2)], ["Trips", String(tot.trips)], ["Est. IRS", money(tot.deduction)]].forEach(function (kv) {
      var s = el("div", "rht-stat");
      s.appendChild(el("div", "rht-stat-k", kv[0]));
      s.appendChild(el("div", "rht-stat-v", kv[1]));
      stats.appendChild(s);
    });
    rc.appendChild(stats);

    /* Business highlights for the period (his card) — top 8
       by trips touched, never the whole set as one text blob:
       a full-history month can touch dozens of stores. Only
       the majors read here: Home is not a store, and pending
       clusters below the top NAME_TOP are the long tail —
       they stay in the review list, out of the highlights. */
    var autosAll = autosSorted();
    var topAutoSet = new Set(autosAll.slice(0, NAME_TOP));
    var bizByName = {};
    businesses.forEach(function (b) { if (!bizByName[b.name]) bizByName[b.name] = b; });
    var bc = card("Business Highlights");
    var hits = bizHitsForPeriod(period, mode).filter(function (h) {
      var b = bizByName[h.name];
      if (!b) return true;
      if (b.home) return false;
      return !b.autoCluster || topAutoSet.has(b);
    });
    var htxt = hits.length
      ? hits.slice(0, 8).map(function (h) { return h.name; }).join(" • ")
      : "No business stops in selected period.";
    if (hits.length > 8) htxt += " …and " + (hits.length - 8) + " more stops";
    bc.appendChild(el("div", "rht-line", htxt));

    if (mode === "day") {
      var d = days[cursor];
      var dc = card(dayLabel(cursor));
      if (!d || (!d.trips.length && !d.stops.length)) {
        dc.appendChild(el("div", "rht-line dim", "No trips recorded this day. Import history or turn tracking on."));
      } else {
        d.trips.forEach(function (tr, i) {
          var biz = E.matchBusiness(tr.startLat, tr.startLon, businesses) || E.matchBusiness(tr.endLat, tr.endLon, businesses);
          var row = el("div", "rht-row");
          row.appendChild(el("div", "rht-row-main", "Trip " + (i + 1) + " · " + hm(tr.startTs) + " → " + hm(tr.endTs)));
          row.appendChild(el("div", "rht-row-sub", tr.miles.toFixed(2) + " mi · " + tr.durationMin + " min · " + money(tr.deduction) + " @ $" + tr.rate.toFixed(3) + (biz ? " · " + biz : "")));
          dc.appendChild(row);
        });
        d.stops.forEach(function (s) {
          var row = el("div", "rht-row");
          if (s.dwell) {
            row.appendChild(el("div", "rht-row-main", "📍 " + spotLabel(s.lat, s.lon)));
            row.appendChild(el("div", "rht-row-sub", hm(s.startTs) + " → " + hm(s.endTs) + " · " + s.durationMin + " min dwell"));
            var nb = el("button", "rht-mini", bizAt(s.lat, s.lon) ? "Rename" : "Name this spot");
            nb.onclick = function () { nameSpot(s.lat, s.lon); };
            row.appendChild(nb);
          } else {
            row.appendChild(el("div", "rht-row-main", "Stop · " + s.durationMin + " min"));
            row.appendChild(el("div", "rht-row-sub", hm(s.startTs) + " → " + hm(s.endTs)));
          }
          dc.appendChild(row);
        });
      }
    } else {
      var lc = card(mode === "month" ? "Days in " + periodLabel(cursor, mode) : "Days in " + cursor.slice(0, 4));
      if (!tot.days.length) lc.appendChild(el("div", "rht-line dim", "No trips in this period."));
      tot.days.forEach(function (dr) {
        var row = el("button", "rht-dayrow");
        row.appendChild(el("span", null, dayLabel(dr.key)));
        row.appendChild(el("span", "rht-dayrow-n", dr.trips + " trips · " + dr.miles.toFixed(1) + " mi · " + money(dr.deduction)));
        row.onclick = function () { cursor = dr.key; mode = "day"; render(); };
        lc.appendChild(row);
      });
    }

    /* Your stores — the stores review: every dwell cluster
       found in the FULL point history (his
       clusterDwellBusinesses, living in the businesses list
       as autoCluster entries), ranked by how many fixes
       landed there. Rename / Keep graduate a store into a
       normal business; Remove drops it for good. */
    var autos = autosAll;
    if (autos.length) {
      var sc = card("Your stores");
      sc.id = "rht-stores";
      sc.appendChild(el("div", "rht-note", "Found in your trip history — name them so your trips tag themselves."));
      sc.appendChild(nameButton());
      sc.appendChild(el("div", "rht-note", "Naming looks up your top " + NAME_TOP + " spots on OpenStreetMap — only those spots' coordinates are sent, only when you tap."));
      if (nameMsg) sc.appendChild(nameProgressLine());
      var homeBiz = getHomeCandidate();
      /* Pending candidates only (kept stores graduate out of
         the autoCluster set), biggest first, first screen
         capped at 25 rows — a full history can hold more
         candidates than anyone should scroll past at once. */
      var shownAutos = storesExpanded ? autos : autos.slice(0, 25);
      shownAutos.forEach(function (b) {
        var row = el("div", "rht-row");
        row.appendChild(el("div", "rht-row-main", "📍 " + b.name));
        row.appendChild(el("div", "rht-row-sub",
          (b.pts ? b.pts.toLocaleString() + " points here" : "Dwell spot") +
          (b.days ? " · " + b.days + " day" + (b.days === 1 ? "" : "s") : "") +
          " · " + b.lat.toFixed(4) + ", " + b.lon.toFixed(4)));
        var acts = el("div", "rht-actions");
        var rb = el("button", "rht-mini", "Rename");
        rb.onclick = function () { keepBiz(b, true); };
        var kb = el("button", "rht-mini", "Keep");
        kb.onclick = function () { keepBiz(b, false); };
        var db = el("button", "rht-mini danger", "Remove");
        db.onclick = function () { removeAutoBiz(b); };
        acts.appendChild(rb); acts.appendChild(kb); acts.appendChild(db);
        row.appendChild(acts);
        if (homeBiz && b === homeBiz) {
          var chip = el("div", "rht-home-chip");
          chip.appendChild(el("span", null, "🏠 Looks like home"));
          var hb = el("button", "rht-mini", "Name it Home");
          hb.onclick = function () { nameHome(b); };
          chip.appendChild(hb);
          row.appendChild(chip);
        }
        sc.appendChild(row);
      });
      if (!storesExpanded && autos.length > 25) {
        var showAll = el("button", "rht-btn ghost", "Show all " + autos.length + " stores");
        showAll.onclick = function () { storesExpanded = true; render(); };
        sc.appendChild(showAll);
      }
    }

    /* Businesses (his list + pin). Capped like the stores
       review — with a full history this list runs to hundreds
       of rows, and an uncapped card made the panel tens of
       thousands of pixels tall (on a phone the part of that
       giant layer past the screen-paint limit showed as a
       long blank stretch after the last card). */
    var bz = card("Businesses");
    bz.appendChild(nameButton());
    if (nameMsg) bz.appendChild(nameProgressLine());
    var shownBiz = bizExpanded ? businesses : businesses.slice(0, 25);
    shownBiz.forEach(function (b) {
      var row = el("div", "rht-row");
      row.appendChild(el("div", "rht-row-main", b.name));
      row.appendChild(el("div", "rht-row-sub", b.lat.toFixed(4) + ", " + b.lon.toFixed(4) + " · radius " + (b.radiusMi || 0.12) + " mi" + (b.autoCluster ? " · auto dwell spot" : "")));
      var del = el("button", "rht-mini danger", "Remove");
      del.onclick = function () {
        if (b.autoCluster) recordRemoval(b);
        var idx = businesses.indexOf(b);
        if (idx >= 0) businesses.splice(idx, 1);
        saveBiz(); render();
      };
      row.appendChild(del);
      bz.appendChild(row);
    });
    if (!bizExpanded && businesses.length > 25) {
      var showAllBiz = el("button", "rht-btn ghost", "Show all " + businesses.length + " businesses");
      showAllBiz.onclick = function () { bizExpanded = true; render(); };
      bz.appendChild(showAllBiz);
    }
    var pin = el("button", "rht-btn ghost", "+ Pin Last Fix as Business");
    pin.onclick = pinLastFix;
    bz.appendChild(pin);
    var find = el("button", "rht-btn ghost", "Find stores in my history");
    find.onclick = function () {
      refreshAutoBiz(true, true); // explicit full-history scan: store-grade
      storesMsg = businesses.some(function (b) { return b.autoCluster; })
        ? "" : "No new stores found — places you stop at often will show up here.";
      render();
      if (!storesMsg) {
        var scEl = document.getElementById("rht-stores");
        if (scEl) scEl.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    };
    bz.appendChild(find);
    if (storesMsg) bz.appendChild(el("div", "rht-line", storesMsg));

    /* Import / export */
    var ic = card("History & Reports");
    var imp = el("button", "rht-btn accent", "Import history");
    var fileInp = el("input"); fileInp.type = "file"; fileInp.accept = ".json,application/json"; fileInp.style.display = "none";
    fileInp.onchange = function () { if (fileInp.files && fileInp.files[0]) importFile(fileInp.files[0]); fileInp.value = ""; };
    imp.onclick = function () { fileInp.click(); };
    ic.appendChild(imp); ic.appendChild(fileInp);
    if (importMsg) ic.appendChild(el("div", "rht-line", importMsg));
    var help = el("details", "rht-details");
    help.appendChild(el("summary", null, "How to bring in your Google history"));
    var steps = el("div", "rht-steps");
    steps.appendChild(el("div", "rht-line", "1. On your phone, open Settings → Location → Location services → Timeline → Export Timeline data, and save the file."));
    steps.appendChild(el("div", "rht-line", "2. Come back here, tap Import history above, and pick that file."));
    steps.appendChild(el("div", "rht-line", "3. That's it — your trips and stores build themselves."));
    steps.appendChild(el("div", "rht-note", "Older backup? You can also download your Timeline at takeout.google.com and import the file from there."));
    help.appendChild(steps);
    ic.appendChild(help);
    var e1 = el("button", "rht-btn ghost", "Export points CSV (time, lat, lon, business)");
    e1.onclick = exportPointsCsv;
    ic.appendChild(e1);
    var e2 = el("button", "rht-btn ghost", "Export mileage report CSV (per trip)");
    e2.onclick = exportTripsCsv;
    ic.appendChild(e2);
    ic.appendChild(el("div", "rht-note", "Trip data stays on this phone — it is never uploaded."));
  }

  function mount() {
    var css = document.createElement("style");
    css.textContent =
      "#rht-pill{position:fixed;right:12px;bottom:236px;z-index:9998;padding:10px 14px;border:0;border-radius:999px;background:var(--accent,#ffb02e);color:var(--accent-ink,#1a1408);font-size:15px;font-weight:600;box-shadow:0 2px 8px rgba(0,0,0,.4);cursor:pointer}" +
      "#rht-panel{position:fixed;inset:0;z-index:10001;background:var(--bg,#14161a);color:var(--text,#f3ead8);overflow:auto;display:none;font:400 15px/1.45 system-ui,sans-serif}" +
      "#rht-head{position:sticky;top:0;display:flex;justify-content:space-between;align-items:center;padding:14px 16px;background:var(--surface,#1f232a);border-bottom:1px solid var(--border,#343a44);z-index:2}" +
      "#rht-head .t{font-family:Oswald,system-ui,sans-serif;font-size:20px;font-weight:600;letter-spacing:.4px}" +
      "#rht-close{background:none;border:0;color:var(--text,#f3ead8);font-size:24px;cursor:pointer;padding:4px 8px}" +
      "#rht-body{padding:14px 14px 40px;max-width:720px;margin:0 auto}" +
      ".rht-card{background:var(--surface,#1f232a);border:1px solid var(--border,#343a44);border-radius:10px;padding:14px;margin-bottom:12px}" +
      ".rht-card-title{font-family:Oswald,system-ui,sans-serif;font-size:16px;font-weight:600;margin-bottom:8px}" +
      ".rht-toggle{display:block;width:100%;padding:14px;border:0;border-radius:10px;font-size:17px;font-weight:700;min-height:52px;cursor:pointer}" +
      ".rht-toggle.on{background:var(--go,#43b581);color:#fff}" +
      ".rht-toggle.off{background:var(--surface-2,#262b33);color:var(--text,#f3ead8);border:1px solid var(--border,#343a44)}" +
      ".rht-status{margin-top:8px;font-size:14px;color:var(--dim,#a89a83)}" +
      ".rht-note{margin-top:8px;font-size:13px;color:var(--dim,#a89a83);line-height:1.4}" +
      ".rht-seg{display:flex;gap:6px}" +
      ".rht-seg-btn{flex:1;padding:10px;border-radius:8px;border:1px solid var(--border,#343a44);background:var(--surface-2,#262b33);color:var(--text,#f3ead8);font-size:15px;min-height:44px;cursor:pointer}" +
      ".rht-seg-btn.sel{background:var(--accent,#ffb02e);color:var(--accent-ink,#1a1408);border-color:var(--accent,#ffb02e);font-weight:700}" +
      ".rht-nav{display:flex;align-items:center;justify-content:space-between;margin-top:10px}" +
      ".rht-nav-btn{width:44px;height:44px;border-radius:8px;border:1px solid var(--border,#343a44);background:var(--surface-2,#262b33);color:var(--text,#f3ead8);font-size:22px;cursor:pointer}" +
      ".rht-period{font-family:Oswald,system-ui,sans-serif;font-size:17px;font-weight:600;text-align:center}" +
      ".rht-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:12px}" +
      ".rht-stat{background:var(--surface-2,#262b33);border:1px solid var(--border,#343a44);border-radius:10px;padding:10px}" +
      ".rht-stat-k{font-size:11px;text-transform:uppercase;color:var(--dim,#a89a83)}" +
      ".rht-stat-v{font-size:19px;font-weight:700;margin-top:2px}" +
      ".rht-line{font-size:14px;line-height:1.4}" +
      ".rht-line.dim,.rht-row-sub{color:var(--dim,#a89a83)}" +
      ".rht-row{padding:9px 0;border-bottom:1px solid var(--border,#343a44)}" +
      ".rht-row:last-child{border-bottom:0}" +
      ".rht-row-main{font-size:15px;font-weight:600}" +
      ".rht-row-sub{font-size:13px;margin-top:1px}" +
      ".rht-mini{margin-top:6px;padding:7px 12px;border-radius:8px;border:1px solid var(--accent,#ffb02e);background:none;color:var(--accent,#ffb02e);font-size:13px;min-height:36px;cursor:pointer}" +
      ".rht-mini.danger{border-color:var(--warn,#e5484d);color:var(--warn,#e5484d)}" +
      ".rht-dayrow{display:flex;justify-content:space-between;align-items:center;width:100%;text-align:left;padding:11px 4px;border:0;border-bottom:1px solid var(--border,#343a44);background:none;color:var(--text,#f3ead8);font-size:15px;cursor:pointer}" +
      ".rht-dayrow-n{color:var(--dim,#a89a83);font-size:13px}" +
      ".rht-actions{display:flex;gap:6px;flex-wrap:wrap}" +
      ".rht-home-chip{display:flex;align-items:center;gap:8px;margin-top:6px;font-size:13px;color:var(--dim,#a89a83)}" +
      ".rht-home-chip .rht-mini{margin-top:0}" +
      ".rht-name-progress{margin-top:6px}" +
      ".rht-details{margin:10px 0;border:1px solid var(--border,#343a44);border-radius:10px;padding:10px 12px;background:var(--surface-2,#262b33)}" +
      ".rht-details summary{font-size:15px;font-weight:600;cursor:pointer;padding:4px 0}" +
      ".rht-steps{margin-top:8px;display:flex;flex-direction:column;gap:6px}" +
      ".rht-btn{display:block;width:100%;margin:6px 0;padding:12px;border-radius:10px;font-size:15px;min-height:48px;cursor:pointer;border:1px solid var(--border,#343a44)}" +
      ".rht-btn.accent{background:var(--accent,#ffb02e);color:var(--accent-ink,#1a1408);border-color:var(--accent,#ffb02e);font-weight:700}" +
      ".rht-btn.ghost{background:var(--surface-2,#262b33);color:var(--text,#f3ead8)}";
    document.head.appendChild(css);

    var pill = el("button", null, "🧭 Trips");
    pill.id = "rht-pill";
    pill.setAttribute("aria-label", "Trips: GPS mileage logger");
    panel = el("div"); panel.id = "rht-panel";
    var head = el("div"); head.id = "rht-head";
    head.appendChild(el("div", "t", "🧭 Trips"));
    var x = el("button", null, "✕"); x.id = "rht-close";
    x.setAttribute("aria-label", "Close Trips");
    x.onclick = function () { panel.style.display = "none"; panelOpen = false; };
    head.appendChild(x);
    body = el("div"); body.id = "rht-body";
    panel.appendChild(head); panel.appendChild(body);
    pill.onclick = function () {
      var open = panel.style.display !== "block";
      panel.style.display = open ? "block" : "none";
      panelOpen = open;
      if (open) render();
    };
    document.body.appendChild(pill);
    document.body.appendChild(panel);
  }

  function boot() {
    mount();
    refreshAutoBiz(false); // re-cluster dwell businesses if points changed
    seedFromTimeline();    // his auto-seed, only when the store is empty
    if (meta.tracking) TripNative.start(onPoint); // resume logging
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
