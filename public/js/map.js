// Leaflet map helpers (OpenStreetMap tiles, CSS-only markers).
import { decodePolyline, KIND_COLOR, esc, fmtTime } from './util.js';

const L = window.L;

export function createMap(el) {
  if (!L) {
    el.innerHTML = '<p class="msg" style="padding:16px">המפה לא נטענה (אין חיבור לספריית המפות)</p>';
    return null;
  }
  const map = L.map(el, { zoomControl: false, attributionControl: true }).setView([32.08, 34.78], 12);
  L.control.zoom({ position: 'topleft' }).addTo(map);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '© OpenStreetMap',
  }).addTo(map);
  map._routeLayer = L.layerGroup().addTo(map);
  map._meLayer = L.layerGroup().addTo(map);
  return map;
}

const icon = (cls, color) =>
  L.divIcon({
    className: '',
    html: `<div class="mk ${cls}" style="--c:${color || '#333'}"></div>`,
    iconSize: [22, 22],
    iconAnchor: [11, 11],
  });

// geometry of the current bus between boarding and alighting stop, cut from the trip shape
function clipTripGeometry(tripGeometry, from, to) {
  const pts = (tripGeometry || []).flatMap((g) => decodePolyline(g));
  if (pts.length < 2) return null;
  const near = (p, start = 0) => {
    let best = start, bd = Infinity;
    for (let i = start; i < pts.length; i++) {
      const d = (pts[i][0] - p.lat) ** 2 + (pts[i][1] - p.lon) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  };
  const a = near(from);
  const b = near(to, a);
  return b > a ? pts.slice(a, b + 1) : null;
}

export function legPoints(leg, tripGeometry) {
  if (leg.current) {
    const clipped = clipTripGeometry(tripGeometry, leg.from, leg.to);
    if (clipped) return clipped;
    return leg.stopCoords || [];
  }
  const pts = decodePolyline(leg.geometry);
  if (pts.length >= 2) return pts;
  const seq = [leg.from, ...(leg.intermediateStops || []), leg.to].filter((p) => p && p.lat != null);
  return seq.map((p) => [p.lat, p.lon]);
}

export function drawRoute(map, route, { tripGeometry, dest, fit = true } = {}) {
  if (!map) return;
  const layer = map._routeLayer;
  layer.clearLayers();
  const bounds = [];
  route.legs.forEach((leg, i) => {
    const pts = legPoints(leg, tripGeometry);
    if (pts.length < 2) return;
    bounds.push(...pts);
    const color = KIND_COLOR[leg.kind] || '#444';
    if (leg.kind !== 'walk') L.polyline(pts, { color: '#fff', weight: 9, opacity: 0.9 }).addTo(layer);
    L.polyline(pts, {
      color,
      weight: leg.kind === 'walk' ? 4 : 6,
      dashArray: leg.kind === 'walk' ? '2 8' : null,
      lineCap: 'round',
    }).addTo(layer);

    if (leg.kind !== 'walk') {
      const stops = [...(leg.intermediateStops || []), leg.to].filter((s) => s?.lat != null);
      stops.forEach((s) =>
        L.marker([s.lat, s.lon], { icon: icon('mk-stop', color), keyboard: false })
          .bindTooltip(esc(s.name), { direction: 'top' })
          .addTo(layer),
      );
      // get-off point
      L.marker([leg.to.lat, leg.to.lon], { icon: icon(i === route.legs.length - 1 ? 'mk-off' : 'mk-xfer'), zIndexOffset: 500 })
        .bindPopup(`<b>רד כאן:</b> ${esc(leg.to.name)}<br>${fmtTime(leg.endTime)}`)
        .addTo(layer);
      if (i > 0 && leg.from?.lat != null)
        L.marker([leg.from.lat, leg.from.lon], { icon: icon('mk-xfer'), zIndexOffset: 400 })
          .bindPopup(`<b>עלה כאן:</b> קו ${esc(leg.line)}<br>${esc(leg.from.name)} · ${fmtTime(leg.startTime)}`)
          .addTo(layer);
    }
  });
  const d = dest?.lat != null ? dest : route.legs.at(-1)?.to;
  if (d?.lat != null) {
    L.marker([d.lat, d.lon], { icon: icon('mk-dest'), zIndexOffset: 1000 }).bindPopup(`<b>יעד</b><br>${esc(dest?.name || d.name || '')}`).addTo(layer);
    bounds.push([d.lat, d.lon]);
  }
  if (fit && bounds.length) map.fitBounds(bounds, { padding: [30, 30], maxZoom: 16 });
}

export function showMe(map, pos, { follow = false } = {}) {
  if (!map || !pos) return;
  const layer = map._meLayer;
  layer.clearLayers();
  L.circle([pos.lat, pos.lon], { radius: Math.min(pos.acc || 30, 200), color: '#1a73e8', weight: 1, fillOpacity: 0.12 }).addTo(layer);
  L.marker([pos.lat, pos.lon], { icon: icon('mk-me'), zIndexOffset: 2000 }).addTo(layer);
  if (follow) map.setView([pos.lat, pos.lon], Math.max(map.getZoom(), 16), { animate: true });
}
