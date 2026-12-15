// Thin client for the Transitous / MOTIS 2 REST API with caching,
// timeouts, a concurrency limit and clear errors. No dependencies.
import { config } from './config.js';

export class UpstreamError extends Error {
  constructor(message, status = 502, detail = '') {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

// ---- tiny concurrency limiter ----
let active = 0;
const queue = [];
function limit(fn) {
  return new Promise((resolve, reject) => {
    const run = async () => {
      active++;
      try {
        resolve(await fn());
      } catch (e) {
        reject(e);
      } finally {
        active--;
        if (queue.length) queue.shift()();
      }
    };
    if (active < config.upstreamConcurrency) run();
    else queue.push(run);
  });
}

// ---- cache ----
const cache = new Map(); // key -> { at, ttl, data }
const MAX_CACHE = 600;
function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > hit.ttl) {
    cache.delete(key);
    return undefined;
  }
  return hit.data;
}
function cacheSet(key, data, ttl) {
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), ttl, data });
}

function buildUrl(path, params) {
  const url = new URL(path, config.transitousBase);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '') continue;
    url.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
  }
  return url;
}

export async function get(path, params, { ttl = 20_000 } = {}) {
  const url = buildUrl(path, params);
  const key = url.href;
  const cached = cacheGet(key);
  if (cached !== undefined) return cached;

  return limit(async () => {
    let res;
    try {
      res = await fetch(url, {
        headers: { 'User-Agent': config.userAgent, Accept: 'application/json' },
        signal: AbortSignal.timeout(config.upstreamTimeoutMs),
      });
    } catch (e) {
      const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      throw new UpstreamError(
        timeout ? 'שירות התחבורה לא הגיב בזמן' : 'אין חיבור לשירות התחבורה',
        timeout ? 504 : 502,
        String(e?.message || e),
      );
    }
    const text = await res.text();
    if (!res.ok) {
      throw new UpstreamError(
        res.status === 429 ? 'יותר מדי בקשות לשירות התחבורה, נסה שוב בעוד דקה' : 'שירות התחבורה החזיר שגיאה',
        res.status === 429 ? 429 : 502,
        `${res.status} ${text.slice(0, 300)}`,
      );
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new UpstreamError('תשובה לא תקינה משירות התחבורה', 502, text.slice(0, 200));
    }
    cacheSet(key, data, ttl);
    return data;
  });
}

const V = () => config.motisVersion;
const lang = () => config.language;

// Default API object. The planner receives it as a parameter so tests can mock it.
export const transitous = {
  geocode: ({ text, type, place }) =>
    get('/api/v1/geocode', { text, type, place, language: lang() }, { ttl: 10 * 60_000 }),

  reverseGeocode: ({ place, type }) =>
    get('/api/v1/reverse-geocode', { place, type }, { ttl: 10 * 60_000 }),

  // min / max are "lat,lon" corners of a bounding box.
  mapStops: ({ min, max }) => get('/api/v1/map/stops', { min, max }, { ttl: 60 * 60_000 }),

  stoptimes: ({ stopId, time, n = 60, arriveBy, radius, direction }) =>
    get(
      `/api/${V()}/stoptimes`,
      { stopId, time, n, arriveBy, radius, direction, language: lang() },
      { ttl: 20_000 },
    ),

  trip: ({ tripId }) => get(`/api/${V()}/trip`, { tripId, language: lang() }, { ttl: 20_000 }),

  plan: ({ fromPlace, toPlace, time, numItineraries = 3, maxTransfers }) =>
    get(
      `/api/${V()}/plan`,
      {
        fromPlace,
        toPlace,
        time,
        numItineraries,
        maxTransfers,
        transitModes: 'TRANSIT',
        directModes: 'WALK',
        language: lang(),
      },
      { ttl: 20_000 },
    ),
};
