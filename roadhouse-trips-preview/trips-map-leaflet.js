/* RoadHouse Trips — Leaflet MapProvider (standalone preview only).
   Registers a provider with trips-map.js that draws through
   Leaflet 1.9.4 + OpenStreetMap tiles — exactly Jeramy's original
   Trip Toggle stack (~/trip-toggle-ref/index.html): same CDN,
   same tile URL, same layer structure and styling:
     trip polylines  #2f81f7, weight 4, opacity 0.85
     all-points      circle markers r3, #79c0ff, fillOpacity 0.8
     businesses      radius circles — #d29922 + fill 0.25 when hit
                     in the period, #8b949e + fill 0.06 otherwise,
                     center marker with the name in a popup
   Dwell spots are labelled pins (name/number + times in a popup).
   The in-app build never loads this file — it uses the bundled
   Meta map runtime via trips-map-hatch.js instead. */
(function () {
  "use strict";
  if (!window.TripsMap || !window.TripsMap.registerProvider) return;
  var esc = window.TripsMap.esc;

  window.TripsMap.registerProvider({
    name: "leaflet",
    load: function (cb) { cb(!!window.L); },
    create: function (container) {
      if (!window.L) return null;
      var map = L.map(container).setView([39.765, -89.70], 11);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19, attribution: "© OpenStreetMap contributors"
      }).addTo(map);
      var trackLayer = L.layerGroup().addTo(map);
      var pointsLayer = L.layerGroup().addTo(map);
      var bizLayer = L.layerGroup().addTo(map);
      var dwellLayer = L.layerGroup().addTo(map);
      var bounds = [];
      function note(lat, lon) { bounds.push([lat, lon]); }
      return {
        clear: function () {
          trackLayer.clearLayers(); pointsLayer.clearLayers();
          bizLayer.clearLayers(); dwellLayer.clearLayers();
          bounds = [];
        },
        drawTrack: function (pts) {
          L.polyline(pts.map(function (p) { return [p.lat, p.lon]; }),
            { color: "#2f81f7", weight: 4, opacity: 0.85 }).addTo(trackLayer);
          pts.forEach(function (p) { note(p.lat, p.lon); });
        },
        drawPoints: function (pts) {
          pts.forEach(function (p) {
            L.circleMarker([p.lat, p.lon], { radius: 3, color: "#79c0ff", fillOpacity: 0.8 }).addTo(pointsLayer);
            note(p.lat, p.lon);
          });
        },
        drawBusiness: function (b, active) {
          var col = active ? "#d29922" : "#8b949e";
          L.circle([b.lat, b.lon], {
            radius: (b.radiusMi || 0.12) * 1609.34, color: col, fillOpacity: active ? 0.25 : 0.06
          }).addTo(bizLayer);
          L.circleMarker([b.lat, b.lon], { radius: 6, color: col, fillOpacity: 1 })
            .bindPopup(esc(b.name)).addTo(bizLayer);
          note(b.lat, b.lon);
        },
        drawDwell: function (s) {
          var icon = L.divIcon({
            className: "rhtm-pin-wrap",
            html: '<div class="rhtm-pin">📍<span>' + esc(s.label) + "</span></div>",
            iconAnchor: [0, 6]
          });
          L.marker([s.lat, s.lon], { icon: icon })
            .bindPopup("<strong>" + esc(s.label) + "</strong><br>" + esc(s.sub || ""))
            .addTo(dwellLayer);
          note(s.lat, s.lon);
        },
        fit: function () {
          if (bounds.length) map.fitBounds(L.latLngBounds(bounds).pad(0.15));
          else map.setView([39.765, -89.70], 11);
          return true;
        },
        invalidate: function () { map.invalidateSize(); },
        destroy: function () { map.remove(); }
      };
    }
  });
})();
