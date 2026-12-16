// Shared helpers for the client.

export class ApiError extends Error {
  constructor(message, code, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export async function api(path, params = {}, { signal } = {}) {
  const url = new URL(path, location.origin);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  let res;
  try {
    res = await fetch(url, { signal, headers: { Accept: 'application/json' } });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new ApiError(navigator.onLine ? 'השרת לא זמין כרגע' : 'אין חיבור לאינטרנט', 'NETWORK');
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  if (!res.ok) throw new ApiError(data?.error || `שגיאה ${res.status}`, data?.code || 'HTTP', data);
  return data;
}

const tz = 'Asia/Jerusalem';
const timeFmt = new Intl.DateTimeFormat('he-IL', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false });
export const fmtTime = (iso) => (iso ? timeFmt.format(new Date(iso)) : '–');
export function fmtDur(min) {
  if (min == null || Number.isNaN(min)) return '–';
  min = Math.max(0, Math.round(min));
  if (min < 60) return `${min} דק'`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} ש' ${m} דק'` : `${h} ש'`;
}
export const fmtDist = (m) => (m == null ? '–' : m < 1000 ? `${Math.round(m / 10) * 10} מ'` : `${(m / 1000).toFixed(1)} ק"מ`);
export const minutesUntil = (iso) => Math.round((Date.parse(iso) - Date.now()) / 60000);

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function haversine(a, b) {
  const R = 6371000;
  const r = (d) => (d * Math.PI) / 180;
  const dLat = r(b.lat - a.lat);
  const dLon = r(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// Google encoded polyline with a given precision (MOTIS uses 6 or 7).
function decodeWith(str, precision) {
  const f = 10 ** precision;
  const pts = [];
  let i = 0, lat = 0, lon = 0;
  while (i < str.length) {
    for (const which of [0, 1]) {
      let shift = 0, result = 0, b;
      do {
        b = str.charCodeAt(i++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const d = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += d; else lon += d;
    }
    pts.push([lat / f, lon / f]);
  }
  return pts;
}
export function decodePolyline(geom) {
  if (!geom) return [];
  const str = typeof geom === 'string' ? geom : geom.points;
  if (!str) return [];
  const tries = [geom.precision, 6, 7, 5].filter((p, i, a) => p && a.indexOf(p) === i);
  for (const p of tries) {
    const pts = decodeWith(str, p);
    if (pts.length && pts[0][0] > 28 && pts[0][0] < 34.5 && pts[0][1] > 33 && pts[0][1] < 37) return pts;
  }
  return decodeWith(str, tries[0] || 6);
}

export const KIND_LABEL = { bus: 'אוטובוס', rail: 'רכבת', lightrail: 'רכבת קלה', walk: 'הליכה', other: 'תחבורה' };
// Hex values for Leaflet (SVG stroke attributes can't read CSS variables). Keep in sync with styles.css.
export const KIND_COLOR = { bus: '#0a7d43', rail: '#0a5cff', lightrail: '#c2185b', walk: '#6b7280', other: '#6b7280' };
// Theme-aware CSS colours for HTML elements (switch with light/dark mode).
export const KIND_CSS = { bus: 'var(--bus)', rail: 'var(--rail)', lightrail: 'var(--lrt)', walk: 'var(--walk)', other: 'var(--walk)' };

export const ICONS = {
  bus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M6 3h12a3 3 0 0 1 3 3v10a2 2 0 0 1-1 1.7V20a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1v-1H7v1a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-2.3A2 2 0 0 1 3 16V6a3 3 0 0 1 3-3Zm0 3v5h12V6H6Zm1.5 7.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Zm9 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z"/></svg>',
  rail: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7 2h10a3 3 0 0 1 3 3v10a3 3 0 0 1-2.2 2.9L20 21h-2.3l-2-3H8.3l-2 3H4l2.2-3.1A3 3 0 0 1 4 15V5a3 3 0 0 1 3-3Zm-1 4v4h12V6H6Zm2 6.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Zm8 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z"/></svg>',
  walk: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M13.5 2a2 2 0 1 1 0 4 2 2 0 0 1 0-4ZM10 7.5l3-.5c.8-.1 1.5.3 1.9 1l1.2 2.4 2.4 1.1-.8 1.8-3-1.4-.8-1.5-.9 3.6 2.5 2.4V22h-2v-4.6l-2.4-2.2-.9 3.8L7.4 22l-1.8-1 2.7-3.6L10 10.2l-1.6.8V14h-2V9.8L10 7.5Z"/></svg>',
};
ICONS.lightrail = ICONS.rail;
ICONS.other = ICONS.bus;

export function toast(msg, ms = 3500) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), ms);
}

export const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem(k);
      return v ? JSON.parse(v) : d;
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {
      /* ignore */
    }
  },
};

export function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

export function getPosition(opts = {}) {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) return reject(new Error('המכשיר לא תומך ב-GPS'));
    if (!window.isSecureContext) return reject(new Error('GPS עובד רק בכתובת HTTPS (או localhost)'));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy }),
      (e) => reject(new Error(e.code === 1 ? 'אין הרשאה למיקום. אשר גישה למיקום בהגדרות הדפדפן' : 'לא הצלחתי לקבל מיקום')),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 15000, ...opts },
    );
  });
}
