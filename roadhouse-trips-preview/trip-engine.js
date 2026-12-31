/* RoadHouse Trip Engine — pure on-device GPS trip processing.
   No network, no storage, no DOM: points in, trips/stops out.
   Loaded as window.TripEngine in the app; also require()-able in
   Node for the fixture test (see test-trip-engine.mjs).

   Pipeline (per calendar day, local time):
     raw fixes -> dedup (drift guard) -> segmentation -> trips + stops
   Dwell spots are NOT derived from stops: they are his
   clusterDwellBusinesses() over ALL points (greedy centroid
   clustering), merged into the businesses list by the caller —
   a dwell spot IS a business, matched like any other. At
   full-history scale the caller switches to
   clusterStoreCandidates() (merge + store-grade bar, below).
   Imports (convertImport) sniff Google Maps Timeline exports,
   Takeout Location History / timelineObjects, his seed object
   and raw point arrays, and convert them all to engine points.

   Rules ported from Jeramy's own Trip Toggle code — the REAL
   patched file (~/trip-toggle-ref/index-patched.html, received
   Dec 31, 2026), which supersedes the stale copy the first port
   was built from. His working logic wins wherever it differs:
   - Dedup (his dedup()): drop a fix when dt <= 0, or when it is
     < 5 s after AND < 0.01 mi from the previous KEPT fix.
   - Segmentation (his rule): a new trip starts when the gap
     between consecutive fixes is >= 20 minutes.
   - Layered on top (from the brief, not in his file): stationary
     detection — fixes staying within a 25 m drift radius for
     > 5 minutes also end the trip; the stationary period / fix
     gap becomes a stop. Stops >= 10 minutes are flagged dwell
     (a per-day event marker only — persistent dwell SPOTS are
     the clustered businesses below).
   - Dwell (his clusterDwellBusinesses()): greedy centroid
     clustering over all points — the first cluster whose
     centroid is within 0.06 mi absorbs the point (centroid
     moves); clusters with >= 8 points become businesses named
     "Dwell Spot #N (count pts)", radiusMi 0.08, autoCluster.
   - Distance: haversine over the trip's fixes.
   - IRS rate (his irsRateFor(), IRS-verified): by trip start —
       2027 and later $0.765/mi; 2026 from Jul 1 $0.76, before
       $0.725; 2025 $0.70; before 2025 $0.67 fallback.
     (His patched file compares 2026 against LOCAL Jul 1 —
     new Date(2026, 6, 1); adopted.)
   - Deduction per trip = miles x rate for its start.
   - Businesses (his DEFAULT_BIZ + matchBusiness()): first
     business whose radius (default 0.12 mi) contains the point. */
(function (global) {
  "use strict";

  var EARTH_R_MI = 3958.7613;
  var DRIFT_M = 25;          // stationary radius, metres
  var STILL_MS = 5 * 60e3;   // stationary longer than this ends a trip
  var GAP_MS = 20 * 60e3;    // fix gap >= this ends a trip (his rule)
  var DWELL_MS = 10 * 60e3;  // stop at least this long = dwell spot

  function haversineMi(lat1, lon1, lat2, lon2) {
    var p = Math.PI / 180;
    var a = Math.sin((lat2 - lat1) * p / 2) * Math.sin((lat2 - lat1) * p / 2) +
      Math.cos(lat1 * p) * Math.cos(lat2 * p) *
      Math.sin((lon2 - lon1) * p / 2) * Math.sin((lon2 - lon1) * p / 2);
    return 2 * EARTH_R_MI * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  function distM(a, b) { return haversineMi(a.lat, a.lon, b.lat, b.lon) * 1609.344; }

  /* His irsRateFor(), verbatim semantics from the patched file:
     the 2026 split compares against LOCAL Jul 1 2026 —
     new Date(2026, 6, 1) — not UTC. */
  function rateForTs(ts) {
    var y = new Date(ts).getFullYear();
    if (y >= 2027) return 0.765;
    if (y === 2026) return ts >= new Date(2026, 6, 1).getTime() ? 0.76 : 0.725;
    if (y === 2025) return 0.70;
    return 0.67;
  }
  function rateForDate(y, m) { return rateForTs(new Date(y, m - 1, 15, 12).getTime()); }

  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function dateKey(ts) { var d = new Date(ts); return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()); }

  /* His dedup(), verbatim rule from the patched file: drop a fix
     when dt <= 0 (same/earlier timestamp than the previous KEPT
     fix), or when it is < 5 s after AND < 0.01 mi from it.
     points: [{lat, lon, t}] (t = ms epoch), sorted by t. */
  function dedup(points) {
    var out = [];
    for (var i = 0; i < points.length; i++) {
      var p = points[i];
      var prev = out[out.length - 1];
      if (!prev) { out.push(p); continue; }
      var dt = (p.t - prev.t) / 1000;
      var dist = haversineMi(prev.lat, prev.lon, p.lat, p.lon);
      if (dt <= 0 || (dt < 5 && dist < 0.01)) continue;
      out.push(p);
    }
    return out;
  }

  /* Stationary-run compression (the layered dwell detection):
     collapse kept fixes that stay within DRIFT_M of the running
     anchor. Each stay: {lat, lon, tFirst, tLast, fixes} — a stay
     longer than STILL_MS is a stop. */
  function staysOf(points) {
    var out = [];
    for (var i = 0; i < points.length; i++) {
      var p = points[i];
      var cur = out[out.length - 1];
      if (cur && distM(cur, p) <= DRIFT_M) {
        cur.tLast = p.t;
        cur.fixes++;
      } else {
        out.push({ lat: p.lat, lon: p.lon, tFirst: p.t, tLast: p.t, fixes: 1 });
      }
    }
    return out;
  }

  /* Segment one day's fixes into trips + stops.
     points: [{lat, lon, t}] sorted by t, all on the same local day.
     Returns {date, trips:[...], stops:[...]}. */
  function processDay(dateStr, points) {
    var pts = dedup(points.slice().sort(function (a, b) { return a.t - b.t; }));
    var stays = staysOf(pts);
    var trips = [], stops = [];
    var leg = null; // open trip: {startTs, lastTs, miles, fromLat, fromLon}
    var lastStop = null; // most recent stop stay (dwell or gap end place)

    function closeLeg(endTs) {
      if (leg && leg.miles > 0) {
        var rate = rateForTs(leg.startTs);
        trips.push({
          date: dateStr,
          startTs: leg.startTs, endTs: endTs,
          miles: Math.round(leg.miles * 100) / 100,
          durationMin: Math.round((endTs - leg.startTs) / 60e3),
          rate: rate,
          deduction: Math.round(leg.miles * rate * 100) / 100,
          startLat: leg.fromLat, startLon: leg.fromLon,
          endLat: leg.toLat, endLon: leg.toLon
        });
      }
      leg = null;
    }
    function addStop(lat, lon, startTs, endTs) {
      var dur = endTs - startTs;
      if (dur <= 0) return;
      stops.push({
        date: dateStr, lat: lat, lon: lon,
        startTs: startTs, endTs: endTs,
        durationMin: Math.round(dur / 60e3),
        dwell: dur >= DWELL_MS
      });
    }

    for (var i = 0; i < stays.length; i++) {
      var s = stays[i];
      var prev = stays[i - 1];
      if (prev) {
        var gap = s.tFirst - prev.tLast;
        if (gap >= GAP_MS) {
          // Fix gap: trip (if any) ended at the last fix before the
          // gap; the gap itself is a stop at that place. The next
          // trip starts fresh at the first fix after the gap (the
          // path in between is unknown, so no distance is claimed).
          closeLeg(prev.tLast);
          addStop(prev.lat, prev.lon, prev.tLast, s.tFirst);
          lastStop = null;
        } else if (leg) {
          leg.miles += haversineMi(prev.lat, prev.lon, s.lat, s.lon);
          leg.toLat = s.lat; leg.toLon = s.lon; leg.lastTs = s.tLast;
        }
      }
      var stillFor = s.tLast - s.tFirst;
      if (stillFor > STILL_MS) {
        // Stationary stay: any open trip ended when we arrived here.
        closeLeg(s.tFirst);
        addStop(s.lat, s.lon, s.tFirst, s.tLast);
        lastStop = s;
      } else if (!leg) {
        leg = { startTs: s.tFirst, lastTs: s.tLast, miles: 0, fromLat: s.lat, fromLon: s.lon, toLat: s.lat, toLon: s.lon };
        if (lastStop) {
          // Departing a stop we were tracking: the trip starts at
          // the stop, and the hop to this first moving fix counts.
          leg.fromLat = lastStop.lat; leg.fromLon = lastStop.lon;
          leg.miles = haversineMi(lastStop.lat, lastStop.lon, s.lat, s.lon);
          lastStop = null;
        }
      } else {
        leg.lastTs = s.tLast;
      }
    }
    if (stays.length) closeLeg(stays[stays.length - 1].tLast);
    return { date: dateStr, trips: trips, stops: stops };
  }

  /* Process a flat point list, grouping by local calendar day.
     Returns {days: {"YYYY-MM-DD": {date, trips, stops}}}. */
  function processPoints(points) {
    var byDay = {};
    points.forEach(function (p) {
      var k = dateKey(p.t);
      (byDay[k] = byDay[k] || []).push(p);
    });
    var days = {};
    Object.keys(byDay).sort().forEach(function (k) { days[k] = processDay(k, byDay[k]); });
    return { days: days };
  }

  /* His DEFAULT_BIZ, verbatim (Springfield stops). */
  var DEFAULT_BIZ = [
    { name: "Sam's Club Lindbergh", lat: 39.7618, lon: -89.7126, radiusMi: 0.12 },
    { name: "Target Freedom Dr", lat: 39.7533, lon: -89.7032, radiusMi: 0.12 },
    { name: "CVS South 6th St", lat: 39.7745, lon: -89.6455, radiusMi: 0.10 },
    { name: "Dollar Tree MacArthur Blvd", lat: 39.7645, lon: -89.6648, radiusMi: 0.10 }
  ];

  /* His matchBusiness(): name of the first business whose radius
     (default 0.12 mi) contains the point, else "". A business
     may carry extraPoints — additional {lat, lon, radiusMi?}
     match spots (added when two same-name clusters merge into
     one business, so both places keep tagging trips). */
  function matchBusiness(lat, lon, businesses) {
    var list = businesses || DEFAULT_BIZ;
    for (var i = 0; i < list.length; i++) {
      var b = list[i];
      if (haversineMi(lat, lon, b.lat, b.lon) <= (b.radiusMi || 0.12)) return b.name;
      var ex = b.extraPoints;
      if (ex) for (var j = 0; j < ex.length; j++) {
        if (haversineMi(lat, lon, ex[j].lat, ex[j].lon) <= (ex[j].radiusMi || b.radiusMi || 0.12)) return b.name;
      }
    }
    return "";
  }

  /* Graduate an auto cluster to a named store (the naming
     pass): the cluster takes the name and loses autoCluster,
     so re-clustering never overwrites it. If an already
     graduated business with the SAME name sits within 0.25 mi
     (the same real-world place, clustered twice), the cluster
     merges into it instead: its centroid becomes an extraPoint
     on the survivor (both places keep matching), counts add,
     and the cluster leaves the list. Returns {merged, into}. */
  function graduateNamedStore(businesses, biz, name) {
    var target = null;
    for (var i = 0; i < businesses.length; i++) {
      var b = businesses[i];
      if (b === biz || b.autoCluster) continue;
      if (String(b.name).toLowerCase() !== String(name).toLowerCase()) continue;
      if (haversineMi(biz.lat, biz.lon, b.lat, b.lon) <= 0.25) { target = b; break; }
    }
    if (target) {
      target.extraPoints = target.extraPoints || [];
      target.extraPoints.push({ lat: biz.lat, lon: biz.lon, radiusMi: biz.radiusMi || 0.08 });
      if (biz.pts) target.pts = (target.pts || 0) + biz.pts;
      if (biz.days) target.days = Math.max(target.days || 0, biz.days);
      var idx = businesses.indexOf(biz);
      if (idx >= 0) businesses.splice(idx, 1);
      return { merged: true, into: target };
    }
    biz.name = name;
    delete biz.autoCluster;
    return { merged: false, into: biz };
  }

  /* Per-business point stats over the stored history: how
     many points fall inside each business (centroid or any
     extraPoint) and how many of those are overnight
     (22:00-05:00 local). A cheap degree-box pre-check keeps
     the haversine count down at history scale. */
  function businessPointStats(points, businesses) {
    return (businesses || []).map(function (b) {
      var spots = [{ lat: b.lat, lon: b.lon, radiusMi: b.radiusMi || 0.12 }];
      if (b.extraPoints) b.extraPoints.forEach(function (x) {
        spots.push({ lat: x.lat, lon: x.lon, radiusMi: x.radiusMi || b.radiusMi || 0.12 });
      });
      var count = 0, overnight = 0;
      (points || []).forEach(function (p) {
        for (var i = 0; i < spots.length; i++) {
          var s = spots[i];
          if (Math.abs(p.lat - s.lat) > s.radiusMi / 68.0 + 0.001) continue;
          if (Math.abs(p.lon - s.lon) > s.radiusMi / 50.0 + 0.001) continue;
          if (haversineMi(p.lat, p.lon, s.lat, s.lon) <= s.radiusMi) {
            count++;
            var h = new Date(p.t).getHours();
            if (h >= 22 || h < 5) overnight++;
            break;
          }
        }
      });
      return { count: count, overnight: overnight };
    });
  }

  /* The Home suggestion: among the pending auto clusters, the
     one with the most points whose points are majority
     overnight is probably the driver's house. Suggestion
     only — the caller never applies it unasked. Returns the
     business object, or null when no cluster qualifies. */
  function homeCandidate(points, businesses) {
    var stats = businessPointStats(points, businesses);
    var best = null, bestCount = 0;
    (businesses || []).forEach(function (b, i) {
      if (!b.autoCluster) return;
      var s = stats[i];
      if (s.count > bestCount && s.overnight * 2 > s.count) { best = b; bestCount = s.count; }
    });
    return best;
  }

  /* Import format from the Termux seed script (timeline_seed.json):
     {"YYYY-MM-DD": [[lat, lon, "HH:MM"], ...], ...}
     Times are local wall-clock on that date. seedToPoints flattens
     it to engine points [{lat, lon, t}]; parseSeed processes them. */
  function seedToPoints(seed) {
    var all = [];
    Object.keys(seed || {}).forEach(function (dateStr) {
      var arr = seed[dateStr] || [];
      var parts = dateStr.split("-");
      var y = +parts[0], mo = +parts[1], d = +parts[2];
      arr.forEach(function (row) {
        if (!row || row.length < 2) return;
        // His parseDaySlot(): missing time defaults to "00:00",
        // seconds are not carried (Date built with 0 seconds).
        var hms = String(row[2] == null ? "00:00" : row[2]).split(":");
        var t = new Date(y, mo - 1, d, +hms[0] || 0, +hms[1] || 0, 0).getTime();
        if (isFinite(t)) all.push({ lat: +row[0], lon: +row[1], t: t });
      });
    });
    return all;
  }
  function parseSeed(seed) { return processPoints(seedToPoints(seed)); }

  /* His clusterDwellBusinesses(), verbatim algorithm from the
     patched file: greedy centroid clustering over ALL points
     (iterated in the order given — callers pass time order).
     The first cluster whose running centroid is within radiusMi
     (default 0.06 mi) absorbs the point and its centroid moves;
     clusters reaching minSamples (default 8) points become
     businesses: {name: "Dwell Spot #N (count pts)", lat, lon
     (6 dp), radiusMi: 0.08, autoCluster: true}, numbered in
     first-seen order among the qualifying clusters. The caller
     merges these into the businesses list, replacing prior
     autoCluster entries and keeping manual ones — a dwell spot
     IS a business, matched by matchBusiness() like any other.
     points: [{lat, lon, ...}] (extra fields ignored). */
  function clusterDwellBusinesses(points, radiusMi, minSamples) {
    radiusMi = radiusMi == null ? 0.06 : radiusMi;
    minSamples = minSamples == null ? 8 : minSamples;
    var clusters = [];
    (points || []).forEach(function (p) {
      var hit = null;
      for (var i = 0; i < clusters.length; i++) {
        if (haversineMi(p.lat, p.lon, clusters[i].lat, clusters[i].lon) <= radiusMi) { hit = clusters[i]; break; }
      }
      if (hit) {
        hit.count += 1;
        hit.lat = (hit.lat * (hit.count - 1) + p.lat) / hit.count;
        hit.lon = (hit.lon * (hit.count - 1) + p.lon) / hit.count;
      } else {
        clusters.push({ lat: p.lat, lon: p.lon, count: 1 });
      }
    });
    return clusters.filter(function (c) { return c.count >= minSamples; })
      .map(function (c, idx) {
        return {
          name: "Dwell Spot #" + (idx + 1) + " (" + c.count + " pts)",
          lat: Number(c.lat.toFixed(6)),
          lon: Number(c.lon.toFixed(6)),
          radiusMi: 0.08,
          autoCluster: true,
          pts: c.count
        };
      });
  }

  /* ---------- Store-grade clustering (history scale) ----------
     His greedy parameters were designed for a live session's
     hundreds of points. A full-history import (155k+ points)
     breaks them twice: the O(points x clusters) scan takes
     tens of seconds, and every doorstep, driveway and
     traffic-light pause with >= 8 fixes becomes a "store"
     (Jeramy's real import produced 1,300+ dwell businesses).
     clusterStoreCandidates() is the history path:
       1. his greedy pass (0.06 mi, >= 8) — but tracking each
          cluster's distinct calendar days, and, above
          BUCKET_ABOVE points, first collapsing points into
          ~0.03 mi grid buckets (weighted centroids) so the
          greedy pass runs on buckets, not raw points; a
          spatial hash keeps cluster lookup O(1)-ish while
          preserving his first-hit order exactly.
       2. MERGE: any two surviving clusters whose centroids
          are within 0.10 mi combine (weighted centroid,
          counts and day-sets combined) — one store whose
          fixes scatter across a parking lot is one store.
       3. KEEP only store-grade candidates: >= 25 points AND
          >= 3 distinct days. A real store repeats across
          days; a one-off doorstep pile does not. Sub-threshold
          clusters are dropped entirely.
     Kept candidates carry {pts, days} for display. The live
     path (small point sets, no import) keeps using his
     clusterDwellBusinesses() untouched. */
  var STORE_MIN_POINTS = 25, STORE_MIN_DAYS = 3, STORE_MERGE_MI = 0.10;
  var BUCKET_ABOVE = 5000, BUCKET_MI = 0.03, MI_PER_DEG = 69.0;

  function clusterStoreCandidates(points, opts) {
    opts = opts || {};
    var radiusMi = opts.radiusMi == null ? 0.06 : opts.radiusMi;
    var minSamples = opts.minSamples == null ? 8 : opts.minSamples;
    var mergeMi = opts.mergeMi == null ? STORE_MERGE_MI : opts.mergeMi;
    var minPoints = opts.minPoints == null ? STORE_MIN_POINTS : opts.minPoints;
    var minDays = opts.minDays == null ? STORE_MIN_DAYS : opts.minDays;
    var src = (points || []).filter(function (p) {
      return p && isFinite(p.lat) && isFinite(p.lon);
    });
    if (!src.length) return [];
    var prebucket = opts.prebucket == null ? src.length > BUCKET_ABOVE : !!opts.prebucket;

    /* Working items: {lat, lon, w, days{key:true}, t} in time
       order. Raw mode: one item per point. Bucketed mode: one
       item per ~BUCKET_MI grid cell, weighted by its points,
       positioned at their mean — a stationary pile of 5,000
       fixes becomes a handful of items. */
    var lat0 = src[0].lat, lon0 = src[0].lon;
    var cos0 = Math.cos(lat0 * Math.PI / 180) || 1;
    function projX(lon) { return (lon - lon0) * MI_PER_DEG * cos0; }
    function projY(lat) { return (lat - lat0) * MI_PER_DEG; }
    var items = [];
    if (prebucket) {
      var cells = {}, order = [];
      src.forEach(function (p) {
        var key = Math.floor(projX(p.lon) / BUCKET_MI) + ":" + Math.floor(projY(p.lat) / BUCKET_MI);
        var c = cells[key];
        if (!c) { c = cells[key] = { sLat: 0, sLon: 0, w: 0, days: {}, t: p.t }; order.push(c); }
        c.sLat += p.lat; c.sLon += p.lon; c.w++;
        if (isFinite(p.t)) c.days[dateKey(p.t)] = true;
        if (isFinite(p.t) && (!isFinite(c.t) || p.t < c.t)) c.t = p.t;
      });
      items = order.map(function (c) {
        return { lat: c.sLat / c.w, lon: c.sLon / c.w, w: c.w, days: c.days, t: c.t };
      }).sort(function (a, b) { return (a.t || 0) - (b.t || 0); });
    } else {
      items = src.map(function (p) {
        var d = {};
        if (isFinite(p.t)) d[dateKey(p.t)] = true;
        return { lat: p.lat, lon: p.lon, w: 1, days: d, t: p.t };
      });
    }

    /* His greedy pass, weighted, with a spatial hash over
       cluster centroids (cell = radiusMi). Candidates come
       from the 3x3 neighboring cells; among centroids within
       radiusMi the SMALLEST creation index wins — exactly
       his first-hit order — and the absorb test itself is
       haversine, as in his code. Centroids move as they
       absorb, so a moved cluster is re-hashed. */
    var clusters = [];
    var grid = {};
    function cellKey(lat, lon) {
      return Math.floor(projX(lon) / radiusMi) + ":" + Math.floor(projY(lat) / radiusMi);
    }
    function gridAdd(c) {
      c.cell = cellKey(c.lat, c.lon);
      (grid[c.cell] = grid[c.cell] || []).push(c);
    }
    function gridMove(c) {
      var nk = cellKey(c.lat, c.lon);
      if (nk === c.cell) return;
      var arr = grid[c.cell] || [];
      var i = arr.indexOf(c);
      if (i >= 0) arr.splice(i, 1);
      c.cell = nk;
      (grid[nk] = grid[nk] || []).push(c);
    }
    items.forEach(function (it) {
      var cx = Math.floor(projX(it.lon) / radiusMi), cy = Math.floor(projY(it.lat) / radiusMi);
      var hit = null;
      for (var dx = -1; dx <= 1; dx++) for (var dy = -1; dy <= 1; dy++) {
        var arr = grid[(cx + dx) + ":" + (cy + dy)] || [];
        for (var i = 0; i < arr.length; i++) {
          var c = arr[i];
          if (hit && c.idx >= hit.idx) continue;
          if (haversineMi(it.lat, it.lon, c.lat, c.lon) <= radiusMi) hit = c;
        }
      }
      if (hit) {
        hit.count += it.w;
        hit.lat = (hit.lat * (hit.count - it.w) + it.lat * it.w) / hit.count;
        hit.lon = (hit.lon * (hit.count - it.w) + it.lon * it.w) / hit.count;
        for (var dk in it.days) hit.days[dk] = true;
        gridMove(hit);
      } else {
        var nc = { lat: it.lat, lon: it.lon, count: it.w, days: {}, idx: clusters.length, cell: "" };
        for (var dk2 in it.days) nc.days[dk2] = true;
        clusters.push(nc);
        gridAdd(nc);
      }
    });

    /* Merge pass: combine clusters within mergeMi until no
       pair qualifies (merging can pull a third cluster in). */
    var pool = clusters.filter(function (c) { return c.count >= minSamples; });
    var again = true;
    while (again) {
      again = false;
      outer:
      for (var i = 0; i < pool.length; i++) {
        for (var j = i + 1; j < pool.length; j++) {
          if (haversineMi(pool[i].lat, pool[i].lon, pool[j].lat, pool[j].lon) <= mergeMi) {
            var a = pool[i], b = pool[j], w = a.count + b.count;
            a.lat = (a.lat * a.count + b.lat * b.count) / w;
            a.lon = (a.lon * a.count + b.lon * b.count) / w;
            a.count = w;
            for (var mk in b.days) a.days[mk] = true;
            pool.splice(j, 1);
            again = true;
            break outer;
          }
        }
      }
    }

    /* Store-grade filter + his business shape, numbered in
       first-seen order among the survivors. */
    return pool.filter(function (c) {
      return c.count >= minPoints && Object.keys(c.days).length >= minDays;
    }).map(function (c, idx) {
      return {
        name: "Dwell Spot #" + (idx + 1) + " (" + c.count + " pts)",
        lat: Number(c.lat.toFixed(6)),
        lon: Number(c.lon.toFixed(6)),
        radiusMi: 0.08,
        autoCluster: true,
        pts: c.count,
        days: Object.keys(c.days).length
      };
    });
  }

  /* ---------- Google Timeline / Takeout import ----------
     Everything a driver can export lands in ONE internal
     shape — engine points [{lat, lon, t}] — via convertImport.
     Sniffing order: Google Maps semanticSegments -> Takeout
     locations (E7) -> Takeout timelineObjects -> his seed
     object -> raw point array. Returns {format, label, points}
     (points sorted by t, invalid rows dropped) or null when
     the file matches none of these shapes. All on-device. */

  /* "40.0835°, -89.7427°" -> {lat, lon} (or null). */
  function parseLatLngStr(s) {
    if (typeof s !== "string") return null;
    var parts = s.replace(/°/g, "").split(",");
    if (parts.length !== 2) return null;
    var lat = parseFloat(parts[0]), lon = parseFloat(parts[1]);
    if (!isFinite(lat) || !isFinite(lon)) return null;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
    return { lat: lat, lon: lon };
  }

  /* A timestamp as ms epoch: a number (ms), a numeric string
     (Takeout timestampMs), or an ISO string. */
  function tsMs(v) {
    if (typeof v === "number") return isFinite(v) ? v : NaN;
    if (typeof v === "string") {
      var s = v.trim();
      if (/^-?\d+$/.test(s)) return parseInt(s, 10);
      return Date.parse(s);
    }
    return NaN;
  }
  function okPoint(lat, lon, t) {
    return isFinite(lat) && isFinite(lon) && isFinite(t) &&
      lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
  }
  function sortedPts(pts) {
    return pts.filter(function (p) { return okPoint(p.lat, p.lon, p.t); })
      .sort(function (a, b) { return a.t - b.t; });
  }

  /* Google Maps on-device Timeline export (current format):
     movement lives in semanticSegments[].timelinePath entries
     {point: "LAT°, LNG°", time}; visit/activity segments carry
     no path points and are skipped. rawSignals positions ride
     along when the file has them. */
  function convertSemanticSegments(data) {
    var pts = [];
    (data.semanticSegments || []).forEach(function (seg) {
      if (!seg || !Array.isArray(seg.timelinePath)) return;
      seg.timelinePath.forEach(function (e) {
        if (!e) return;
        var ll = parseLatLngStr(e.point != null ? e.point : e.latLng);
        var t = tsMs(e.time != null ? e.time : e.timestamp);
        if (ll && isFinite(t)) pts.push({ lat: ll.lat, lon: ll.lon, t: t });
      });
    });
    (Array.isArray(data.rawSignals) ? data.rawSignals : []).forEach(function (sig) {
      var pos = sig && sig.position;
      if (!pos) return;
      var ll = parseLatLngStr(pos.LatLng != null ? pos.LatLng : pos.latLng);
      var t = tsMs(pos.timestamp != null ? pos.timestamp : (sig && sig.timestamp));
      if (ll && isFinite(t)) pts.push({ lat: ll.lat, lon: ll.lon, t: t });
    });
    return pts;
  }

  /* Google Takeout Location History (legacy): locations[]
     with latitudeE7 / longitudeE7 (degrees x 1e7) and an ISO
     or ms timestamp. */
  function convertTakeoutLocations(data) {
    var pts = [];
    (data.locations || []).forEach(function (loc) {
      if (!loc) return;
      var lat = +loc.latitudeE7 / 1e7, lon = +loc.longitudeE7 / 1e7;
      var t = tsMs(loc.timestamp != null ? loc.timestamp : loc.timestampMs);
      if (okPoint(lat, lon, t)) pts.push({ lat: lat, lon: lon, t: t });
    });
    return pts;
  }

  /* Takeout Timeline monthly exports (timelineObjects):
     activitySegment.simplePath.points carry E7 coords but no
     individual times, so they are spread evenly between the
     segment's start and end; a placeVisit contributes one
     point at its location, mid-visit. Best effort: malformed
     entries are skipped, never thrown. */
  function segTimes(holder) {
    var d = (holder && holder.duration) || holder || {};
    return [tsMs(d.startTimestamp != null ? d.startTimestamp : d.startTimestampMs),
            tsMs(d.endTimestamp != null ? d.endTimestamp : d.endTimestampMs)];
  }
  function convertTimelineObjects(data) {
    var pts = [];
    (data.timelineObjects || []).forEach(function (obj) {
      if (!obj) return;
      try {
        var act = obj.activitySegment;
        if (act) {
          var path = act.simplePath && act.simplePath.points;
          var at = segTimes(act);
          if (Array.isArray(path) && path.length && isFinite(at[0])) {
            var start = at[0], end = isFinite(at[1]) ? at[1] : at[0];
            path.forEach(function (p, i) {
              if (!p) return;
              var lat = +p.latE7 / 1e7, lon = +p.lngE7 / 1e7;
              var t = path.length === 1 ? Math.round((start + end) / 2)
                : Math.round(start + (end - start) * i / (path.length - 1));
              if (okPoint(lat, lon, t)) pts.push({ lat: lat, lon: lon, t: t });
            });
          }
          return;
        }
        var pv = obj.placeVisit;
        if (pv && pv.location) {
          var lat2 = +pv.location.latitudeE7 / 1e7, lon2 = +pv.location.longitudeE7 / 1e7;
          var pt = segTimes(pv);
          var t2 = isFinite(pt[0]) && isFinite(pt[1]) ? Math.round((pt[0] + pt[1]) / 2)
            : (isFinite(pt[0]) ? pt[0] : pt[1]);
          if (okPoint(lat2, lon2, t2)) pts.push({ lat: lat2, lon: lon2, t: t2 });
        }
      } catch (e) { /* best effort: skip malformed objects */ }
    });
    return pts;
  }

  /* His raw point array: [{time, lat, lon}] — kept when lat/lon
     are numbers and a time is present (his import filter). */
  function convertRawArray(data) {
    var pts = [];
    (data || []).forEach(function (p) {
      if (!p || typeof p.lat !== "number" || typeof p.lon !== "number" || p.time == null) return;
      var t = tsMs(p.time);
      if (okPoint(p.lat, p.lon, t)) pts.push({ lat: p.lat, lon: p.lon, t: t });
    });
    return pts;
  }

  /* Sniff + convert any supported import file to engine points. */
  function convertImport(data) {
    if (!data || typeof data !== "object") return null;
    if (Array.isArray(data)) {
      var raw = sortedPts(convertRawArray(data));
      return raw.length ? { format: "points", label: "Trips file", points: raw } : null;
    }
    if (Array.isArray(data.semanticSegments))
      return { format: "google-timeline", label: "Google Timeline", points: sortedPts(convertSemanticSegments(data)) };
    if (Array.isArray(data.locations))
      return { format: "takeout-locations", label: "Google Takeout", points: sortedPts(convertTakeoutLocations(data)) };
    if (Array.isArray(data.timelineObjects))
      return { format: "takeout-timeline", label: "Google Takeout", points: sortedPts(convertTimelineObjects(data)) };
    var isSeed = Object.keys(data).some(function (k) { return Array.isArray(data[k]); });
    if (isSeed)
      return { format: "seed", label: "Trips history", points: sortedPts(seedToPoints(data)) };
    return null;
  }

  var api = {
    haversineMi: haversineMi, distM: distM,
    rateForDate: rateForDate, rateForTs: rateForTs, dateKey: dateKey,
    dedup: dedup, processDay: processDay, processPoints: processPoints,
    parseSeed: parseSeed, seedToPoints: seedToPoints,
    clusterDwellBusinesses: clusterDwellBusinesses,
    clusterStoreCandidates: clusterStoreCandidates,
    graduateNamedStore: graduateNamedStore,
    businessPointStats: businessPointStats,
    homeCandidate: homeCandidate,
    convertImport: convertImport, parseLatLngStr: parseLatLngStr,
    DEFAULT_BIZ: DEFAULT_BIZ, matchBusiness: matchBusiness,
    DRIFT_M: DRIFT_M, STILL_MS: STILL_MS, GAP_MS: GAP_MS, DWELL_MS: DWELL_MS
  };
  global.TripEngine = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
