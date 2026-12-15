// HTTP server: serves the PWA from /public and a small JSON API under /api.
// Pure Node (>=18), no npm packages required.
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { transitous, UpstreamError } from './transitous.js';
import {
  PlanError,
  findTripCandidates,
  getTripStops,
  locateStopIndex,
  estimateDelayMs,
  planFromBus,
  planFromPoint,
  findLineNearPoint,
  summarizeLines,
  haversine,
  parseLatLon,
  modeKind,
  stopCodeOf,
} from './planner.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

class BadRequest extends Error {
  constructor(m) {
    super(m);
    this.status = 400;
  }
}

// ---------- rate limit ----------
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > config.rateLimitPerMinute;
}

// ---------- helpers ----------
const req = (q, k, label) => {
  const v = q.get(k);
  if (!v) throw new BadRequest(`חסר שדה: ${label || k}`);
  return v;
};
const optNum = (q, k) => (q.get(k) != null && q.get(k) !== '' ? Number(q.get(k)) : undefined);

function parseDest(q) {
  const ll = parseLatLon(q.get('dest'));
  const stopId = q.get('destStopId') || undefined;
  if (!ll && !stopId) throw new BadRequest('חסר יעד');
  return { ...(ll || {}), stopId, name: q.get('destName') || '' };
}

function simplifyMatch(m) {
  const areas = (m.areas || []).filter((a) => a.name && a.name !== m.name);
  const area =
    areas.find((a) => a.default)?.name ||
    areas.sort((a, b) => (b.adminLevel || 0) - (a.adminLevel || 0))[0]?.name ||
    '';
  const street = [m.street, m.houseNumber].filter(Boolean).join(' ');
  return {
    id: m.id,
    code: m.type === 'STOP' ? stopCodeOf(m) : null,
    type: m.type, // STOP | ADDRESS | PLACE
    name: m.name || street,
    detail: [street && street !== m.name ? street : '', area].filter(Boolean).join(', '),
    lat: m.lat,
    lon: m.lon,
  };
}

// ---------- API handlers ----------
const routes = {
  async '/api/health'() {
    return { ok: true, upstream: config.transitousBase, version: config.motisVersion };
  },

  // autocomplete for stops, addresses and places
  async '/api/geocode'(q) {
    const text = req(q, 'q', 'טקסט לחיפוש');
    if (text.trim().length < 2) return { results: [] };
    const lat = optNum(q, 'lat');
    const lon = optNum(q, 'lon');
    const type = q.get('type') || undefined; // STOP to search stops only
    const place = lat != null && lon != null ? `${lat},${lon}` : '31.78,35.0'; // bias to Israel
    const res = await transitous.geocode({ text, type, place });
    const results = (Array.isArray(res) ? res : [])
      .filter((m) => m.lat > 29 && m.lat < 33.6 && m.lon > 34 && m.lon < 36) // Israel
      .slice(0, 10)
      .map(simplifyMatch);
    return { results };
  },

  // diagnostic: raw field names of stop search results (public timetable data only)
  async '/api/debug/stop-fields'(q) {
    const text = q.get('q') || 'תחנה מרכזית';
    const res = await transitous.geocode({ text, type: 'STOP', place: '31.78,35.0' });
    return { sample: (Array.isArray(res) ? res : []).slice(0, 2) };
  },

  async '/api/reverse'(q) {
    const lat = Number(req(q, 'lat'));
    const lon = Number(req(q, 'lon'));
    const res = await transitous.reverseGeocode({ place: `${lat},${lon}` });
    return { results: (Array.isArray(res) ? res : []).slice(0, 5).map(simplifyMatch) };
  },

  // stops within ~500 m
  async '/api/nearby-stops'(q) {
    const lat = Number(req(q, 'lat'));
    const lon = Number(req(q, 'lon'));
    const d = 0.005;
    const raw = await transitous.mapStops({ min: `${lat - d},${lon - d}`, max: `${lat + d},${lon + d}` });
    const seen = new Set();
    const stops = (Array.isArray(raw) ? raw : raw?.stops || [])
      .filter((s) => s?.stopId)
      .map((s) => ({ name: s.name, stopId: s.stopId, code: stopCodeOf(s), lat: s.lat, lon: s.lon, dist: Math.round(haversine(s, { lat, lon })) }))
      .sort((a, b) => a.dist - b.dist)
      .filter((s) => (seen.has(s.stopId) ? false : seen.add(s.stopId)))
      .slice(0, 12);
    return { stops };
  },

  // the lines that stop here in the next hour ("choose a line from a list")
  async '/api/stop-lines'(q) {
    const stopId = req(q, 'stopId', 'תחנה');
    // several windows so busy stops still show every line of the coming hour
    const now = Date.now();
    // departures + arrivals (some stops are drop-off only in one direction)
    const res = await Promise.allSettled(
      [-10, 25].flatMap((m) => {
        const time = new Date(now + m * 60_000).toISOString();
        return [
          transitous.stoptimes({ stopId, time, n: 150, radius: 150 }),
          transitous.stoptimes({ stopId, time, n: 150, radius: 150, arriveBy: true, direction: 'LATER' }),
        ];
      }),
    );
    if (res.every((r) => r.status === 'rejected')) throw res[0].reason;
    const all = res.flatMap((r) => (r.status === 'fulfilled' ? r.value?.stopTimes || [] : []));
    return { lines: summarizeLines(all) };
  },

  // which trip of line X at stop Y is the user on? (one per direction)
  async '/api/trip-candidates'(q) {
    const line = req(q, 'line', 'מספר קו');
    const mode = q.get('mode') === 'current' ? 'current' : 'next';
    const stopId = q.get('stopId');
    if (stopId) {
      const candidates = await findTripCandidates(transitous, { stopId, line, mode });
      return { candidates };
    }
    const lat = optNum(q, 'lat');
    const lon = optNum(q, 'lon');
    if (lat == null || lon == null) throw new BadRequest('צריך תחנה או מיקום GPS');
    const found = await findLineNearPoint(transitous, { lat, lon, line, mode });
    return { stop: found.stop, candidates: found.candidates };
  },

  async '/api/trip-stops'(q) {
    const trip = await getTripStops(transitous, req(q, 'tripId'));
    return trip;
  },

  // main: route options from the bus I'm on
  async '/api/routes'(q) {
    const tripId = req(q, 'tripId', 'נסיעה');
    const mode = q.get('mode') === 'current' ? 'current' : 'next';
    const dest = parseDest(q);
    const trip = await getTripStops(transitous, tripId);

    let idx = q.get('stopIndex') != null ? Number(q.get('stopIndex')) : -1;
    if (!(idx >= 0 && idx < trip.stops.length)) {
      idx = locateStopIndex(trip.stops, {
        stopId: q.get('stopId'),
        name: q.get('stopName'),
        lat: optNum(q, 'lat'),
        lon: optNum(q, 'lon'),
      });
    }
    if (idx < 0) throw new PlanError('STOP_NOT_ON_TRIP', 'התחנה שבחרת לא נמצאת במסלול של הנסיעה הזו');
    const fromIdx = mode === 'current' ? idx + 1 : idx;
    if (fromIdx >= trip.stops.length)
      throw new PlanError('END_OF_LINE', 'זו התחנה האחרונה של הקו. תכנן מסלול מהמיקום הנוכחי.');

    // correct for a late/early bus: user-given ETA to the stop, or automatic guess
    const etaMin = optNum(q, 'etaMin');
    const delayMs = estimateDelayMs(trip, idx, { mode, etaMin });

    const result = await planFromBus(transitous, {
      trip,
      fromIdx,
      dest,
      delayMs,
      maxCandidates: config.maxAlightCandidates,
    });
    const { adjustedStops, ...rest } = result;
    return {
      ...rest,
      tripStops: adjustedStops,
      tripGeometry: trip.geometry,
      fromIndex: fromIdx,
      dest,
    };
  },

  // re-route from where I am now (navigation)
  async '/api/plan-from'(q) {
    const lat = Number(req(q, 'lat'));
    const lon = Number(req(q, 'lon'));
    const dest = parseDest(q);
    const result = await planFromPoint(transitous, { lat, lon, dest });
    return { ...result, dest };
  },
};

// ---------- static files ----------
async function serveStatic(pathname, res) {
  let p = decodeURIComponent(pathname);
  if (p === '/') p = '/index.html';
  const file = normalize(join(ROOT, p));
  if (!file.startsWith(ROOT)) return send(res, 403, 'Forbidden', 'text/plain');
  try {
    const s = await stat(file);
    if (!s.isFile()) throw new Error();
    const body = await readFile(file);
    const type = MIME[extname(file)] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': p === '/sw.js' || p === '/index.html' ? 'no-cache' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  } catch {
    // SPA fallback
    if (!extname(p)) return serveStatic('/index.html', res);
    send(res, 404, 'Not found', 'text/plain');
  }
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

export function createServer() {
  return http.createServer(async (request, res) => {
    const url = new URL(request.url, 'http://localhost');
    if (!url.pathname.startsWith('/api/')) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return send(res, 405, { error: 'method' });
      return serveStatic(url.pathname, res);
    }
    const ip = request.headers['x-forwarded-for']?.split(',')[0].trim() || request.socket.remoteAddress;
    if (rateLimited(ip)) return send(res, 429, { error: 'יותר מדי בקשות, נסה שוב בעוד דקה', code: 'RATE_LIMIT' });

    const handler = routes[url.pathname];
    if (!handler) return send(res, 404, { error: 'not found' });
    const started = Date.now();
    try {
      const data = await handler(url.searchParams);
      send(res, 200, data);
    } catch (e) {
      const status = e.status || 500;
      const body = { error: e.message || 'שגיאה', code: e.code || (e instanceof UpstreamError ? 'UPSTREAM' : 'ERROR') };
      if (e.lines) body.lines = e.lines;
      if (e.nearbyStops) body.nearbyStops = e.nearbyStops;
      if (status >= 500) console.error(`[${url.pathname}]`, e.message, e.detail || e.stack || '');
      send(res, status, body);
    } finally {
      if (process.env.LOG_REQUESTS) console.log(url.pathname, Date.now() - started, 'ms');
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  createServer().listen(config.port, config.host, () => {
    console.log(`Smart Transit IL running on http://localhost:${config.port}`);
    console.log(`Routing data: ${config.transitousBase} (MOTIS ${config.motisVersion})`);
  });
}

export { modeKind };
