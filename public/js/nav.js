// Live navigation: follows GPS, counts stops, alerts before getting off,
// detects missed stops / wrong direction and re-routes.
import { api, esc, fmtTime, fmtDist, haversine, toast, ICONS, minutesUntil } from './util.js';
import { createMap, drawRoute, showMe, legPoints } from './map.js';
import { legInstruction } from './render.js';

const $ = (id) => document.getElementById(id);
let nav = null;
let navMap = null;

const STOP_RADIUS = 220; // m: "at/near a stop"
const ARRIVE_RADIUS = 40; // m: end of a walk
const OFF_ROUTE = 650; // m from the route line → off route
const CHECK_EVERY = 120_000; // look for a better route every 2 min

function legStops(leg) {
  if (leg.kind === 'walk') return [];
  const list = leg.current ? [...leg.intermediateStops, leg.to] : [leg.from, ...leg.intermediateStops, leg.to];
  return list.filter((s) => s && s.lat != null);
}

export function startNavigation({ route, tripGeometry, dest, tripId, onExit }) {
  stopNavigation();
  nav = {
    route,
    tripGeometry,
    dest,
    tripId,
    onExit,
    step: 0,
    passed: -1,
    alerted: {},
    minDistToEnd: Infinity,
    startDist: null,
    farCount: 0,
    lastPos: null,
    watchId: null,
    timer: null,
    lastCheck: Date.now(),
    rerouting: false,
  };
  if (!navMap) navMap = createMap($('navMap'));
  setTimeout(() => navMap?.invalidateSize(), 60);
  drawRoute(navMap, route, { tripGeometry, dest });
  render();
  requestWakeLock();
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
  // unlock audio on this user gesture (iOS)
  try {
    nav.audio = new (window.AudioContext || window.webkitAudioContext)();
  } catch { /* no audio */ }

  if (!('geolocation' in navigator) || !window.isSecureContext) {
    setMsg('GPS לא זמין (נדרש HTTPS). אפשר להתקדם בין השלבים ידנית.', true);
  } else {
    nav.watchId = navigator.geolocation.watchPosition(onPosition, (e) => setMsg(e.code === 1 ? 'אין הרשאת מיקום. אפשר להתקדם ידנית.' : 'מחפש קליטת GPS…', e.code === 1), {
      enableHighAccuracy: true,
      maximumAge: 5000,
      timeout: 30000,
    });
  }
  nav.timer = setInterval(tick, 20_000);
}

export function stopNavigation() {
  if (!nav) return;
  if (nav.watchId != null) navigator.geolocation.clearWatch(nav.watchId);
  clearInterval(nav.timer);
  nav.wakeLock?.release?.().catch(() => {});
  nav = null;
}

$('navStop').addEventListener('click', () => {
  const exit = nav?.onExit;
  stopNavigation();
  exit?.();
});
$('navNextBtn').addEventListener('click', () => nav && advance());
$('navPrev').addEventListener('click', () => {
  if (!nav || nav.step === 0) return;
  nav.step--;
  resetStepState();
  render();
});
$('navReroute').addEventListener('click', () => nav && reroute('חישוב מחדש לפי בקשתך'));

function resetStepState() {
  nav.passed = -1;
  nav.minDistToEnd = Infinity;
  nav.startDist = null;
  nav.farCount = 0;
}

function advance() {
  if (nav.step < nav.route.legs.length - 1) {
    nav.step++;
    resetStepState();
    render();
    const leg = nav.route.legs[nav.step];
    const ins = legInstruction(leg, nav.step, nav.route.legs);
    speak(ins.title);
  } else {
    arrived();
  }
}

function arrived() {
  $('navTitle').textContent = 'הגעת ליעד';
  $('navSub').textContent = nav.dest?.name || '';
  $('navStops').textContent = '✓';
  alertUser('הגעת ליעד', false);
  if (nav.watchId != null) navigator.geolocation.clearWatch(nav.watchId);
  nav.watchId = null;
}

// ---------------- GPS updates ----------------
function onPosition(p) {
  if (!nav) return;
  const pos = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, speed: p.coords.speed, t: p.timestamp };
  nav.lastPos = pos;
  showMe(navMap, pos, { follow: true });
  if (pos.acc > 250) return setMsg(`דיוק GPS נמוך (${Math.round(pos.acc)} מ')`);
  setMsg('');

  const leg = nav.route.legs[nav.step];
  const end = leg.to;
  const dEnd = haversine(pos, end);
  if (nav.startDist == null) nav.startDist = dEnd;
  nav.minDistToEnd = Math.min(nav.minDistToEnd, dEnd);

  if (leg.kind === 'walk') {
    const nextLeg = nav.route.legs[nav.step + 1];
    if (dEnd < ARRIVE_RADIUS || (nextLeg && dEnd < 70)) return advance();
    // walking clearly away from the target
    if (dEnd > nav.startDist + 400) return reroute('נראה שהתרחקת מהמסלול');
  } else {
    const stops = legStops(leg);
    // which stop are we at / past? (monotonic)
    let best = -1, bestD = Infinity;
    stops.forEach((s, i) => {
      if (i < nav.passed) return;
      const d = haversine(pos, s);
      if (d < bestD) { bestD = d; best = i; }
    });
    if (best > nav.passed && bestD < STOP_RADIUS) nav.passed = best;
    const remaining = Math.max(0, stops.length - 1 - Math.max(nav.passed, 0));

    if (remaining === 1 && !nav.alerted[`${nav.step}:1`] && nav.passed >= 0) {
      nav.alerted[`${nav.step}:1`] = true;
      alertUser(`רד בתחנה הבאה: ${end.name}`, true);
    }
    if (dEnd < 300 && !nav.alerted[`${nav.step}:0`]) {
      nav.alerted[`${nav.step}:0`] = true;
      alertUser(`רד עכשיו! ${end.name}`, true);
    }
    // got off: we were at the stop and now moving away slowly / step done
    if (nav.minDistToEnd < STOP_RADIUS && dEnd > 120 && (pos.speed == null || pos.speed < 3)) return advance();
    // missed the stop: we were close and are now far, still at vehicle speed
    if (nav.minDistToEnd < 400 && dEnd > 800 && (pos.speed == null || pos.speed > 4)) {
      return reroute(`פספסת את התחנה ${end.name}. מחשב מסלול חלופי…`);
    }
    // wrong direction / wrong line: getting much farther from the stop than at start
    if (nav.minDistToEnd > 400 && dEnd > nav.startDist + 900) {
      return reroute('נראה שהקו נוסע בכיוון אחר מהמתוכנן. מחשב מסלול חלופי…');
    }
    // off the line's path entirely
    const pts = legPoints(leg, nav.tripGeometry);
    if (pts.length > 1 && distToLine(pos, pts) > OFF_ROUTE) {
      nav.farCount++;
      if (nav.farCount >= 3) return reroute('אתה לא על המסלול של הקו. מחשב מסלול חלופי…');
    } else nav.farCount = 0;
  }
  render();
}

function distToLine(pos, pts) {
  let min = Infinity;
  for (let i = 0; i < pts.length; i += Math.max(1, Math.floor(pts.length / 400))) {
    const d = haversine(pos, { lat: pts[i][0], lon: pts[i][1] });
    if (d < min) min = d;
  }
  return min;
}

// ---------------- periodic: delays & better routes ----------------
async function tick() {
  if (!nav || nav.rerouting) return;
  render(); // refresh countdowns
  if (Date.now() - nav.lastCheck < CHECK_EVERY || !nav.lastPos) return;
  nav.lastCheck = Date.now();
  try {
    const better = await findAlternative();
    if (!better) return;
    const cur = Date.parse(nav.route.arrival);
    const gain = Math.round((cur - Date.parse(better.arrival)) / 60000);
    if (gain >= 4) offerSwitch(better, `נמצא מסלול שמגיע ${gain} דק' מוקדם יותר (${fmtTime(better.arrival)})`);
  } catch { /* silent: keep current route */ }
}

async function findAlternative() {
  const leg = nav.route.legs[nav.step];
  const destQ = { dest: `${nav.dest.lat},${nav.dest.lon}`, destStopId: nav.dest.stopId, destName: nav.dest.name };
  if (leg.current && nav.tripId) {
    const stops = legStops(leg);
    const r = await api('/api/routes', {
      tripId: nav.tripId,
      mode: 'next',
      stopId: stops[Math.max(0, nav.passed + 1)]?.stopId || stops[0]?.stopId,
      lat: nav.lastPos.lat,
      lon: nav.lastPos.lon,
      ...destQ,
    });
    return r.routes.find((x) => x.id === r.recommendedId) || r.routes[0];
  }
  if (leg.kind === 'walk') {
    const r = await api('/api/plan-from', { lat: nav.lastPos.lat, lon: nav.lastPos.lon, ...destQ });
    return r.routes.find((x) => x.id === r.recommendedId) || r.routes[0];
  }
  return null; // on a connecting vehicle: nothing actionable until we get off
}

async function reroute(reason) {
  if (!nav || nav.rerouting) return;
  nav.rerouting = true;
  showBanner(reason, true);
  alertUser(reason, true);
  try {
    if (!nav.lastPos) throw new Error('אין מיקום GPS');
    const destQ = { dest: `${nav.dest.lat},${nav.dest.lon}`, destStopId: nav.dest.stopId, destName: nav.dest.name };
    const r = await api('/api/plan-from', { lat: nav.lastPos.lat, lon: nav.lastPos.lon, ...destQ });
    const best = r.routes.find((x) => x.id === r.recommendedId) || r.routes[0];
    if (!best) throw new Error('לא נמצא מסלול חלופי');
    switchTo(best, null);
    showBanner(`מסלול חדש: הגעה ${fmtTime(best.arrival)}`);
  } catch (e) {
    showBanner(`לא הצלחתי לחשב מסלול חלופי: ${e.message}`, true);
  } finally {
    if (nav) {
      nav.rerouting = false;
      nav.lastCheck = Date.now();
    }
  }
}

function offerSwitch(route, text) {
  const b = $('navBanner');
  b.className = 'banner';
  b.innerHTML = `<span>${esc(text)}</span><button class="btn small" type="button">עבור</button>`;
  b.hidden = false;
  b.querySelector('button').onclick = () => {
    switchTo(route, route.legs[0]?.current ? nav.tripId : null);
    b.hidden = true;
  };
  alertUser(text, false);
}

function switchTo(route, tripId) {
  nav.route = route;
  nav.tripId = tripId;
  nav.step = 0;
  nav.alerted = {};
  resetStepState();
  drawRoute(navMap, route, { tripGeometry: tripId ? nav.tripGeometry : null, dest: nav.dest, fit: false });
  render();
}

// ---------------- UI ----------------
function render() {
  if (!nav) return;
  const legs = nav.route.legs;
  const leg = legs[nav.step];
  const ins = legInstruction(leg, nav.step, legs);
  const icon = $('navIcon');
  icon.className = `leg-icon ${leg.kind}`;
  icon.innerHTML = leg.kind === 'walk' ? ICONS.walk : esc(leg.line || '');
  $('navTitle').textContent = ins.title;

  if (leg.kind === 'walk') {
    const d = nav.lastPos ? haversine(nav.lastPos, leg.to) : leg.distanceM;
    $('navSub').textContent = `${fmtDist(d)} נותרו`;
    $('navStops').textContent = fmtDist(d);
    $('navStopsLbl').textContent = 'מרחק הליכה';
  } else {
    const stops = legStops(leg);
    const remaining = Math.max(0, stops.length - 1 - Math.max(nav.passed, 0));
    const nextStop = stops[Math.min(stops.length - 1, nav.passed + 1)];
    $('navStops').textContent = String(remaining);
    $('navStopsLbl').textContent = 'תחנות עד הירידה';
    const leave = minutesUntil(leg.startTime);
    const sub = !leg.current && leave > 0 && nav.passed < 0 ? `יוצא בעוד ${leave} דק' (${fmtTime(leg.startTime)}) · ` : '';
    $('navSub').textContent = `${sub}רד ב: ${leg.to.name} · ${fmtTime(leg.endTime)}` + (nextStop && remaining > 1 ? ` · התחנה הבאה: ${nextStop.name}` : '');
  }
  $('navEta').textContent = fmtTime(nav.route.arrival);

  const next = legs[nav.step + 1];
  $('navNext').innerHTML = next ? `אחר כך: ${esc(legInstruction(next, nav.step + 1, legs).title)}` : 'זה השלב האחרון';
  $('navPrev').disabled = nav.step === 0;
}

function setMsg(t, err) {
  const m = $('navMsg');
  m.textContent = t || '';
  m.hidden = !t;
  m.classList.toggle('err', !!err);
}

function showBanner(text, alert = false) {
  const b = $('navBanner');
  b.className = `banner${alert ? ' alert' : ''}`;
  b.textContent = text;
  b.hidden = false;
  clearTimeout(showBanner._t);
  showBanner._t = setTimeout(() => (b.hidden = true), 12_000);
}

function alertUser(text, urgent) {
  if (urgent) showBanner(text, true);
  else toast(text);
  try { navigator.vibrate?.(urgent ? [400, 150, 400, 150, 400] : 200); } catch { /* */ }
  beep(urgent ? 3 : 1);
  speak(text);
  if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
    try { new Notification('נווט תחבורה', { body: text, tag: 'nav', renotify: true }); } catch { /* */ }
  }
}

function beep(times) {
  const ctx = nav?.audio;
  if (!ctx) return;
  ctx.resume?.();
  for (let i = 0; i < times; i++) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = 880;
    g.gain.value = 0.25;
    o.connect(g).connect(ctx.destination);
    const t = ctx.currentTime + i * 0.35;
    o.start(t);
    o.stop(t + 0.2);
  }
}

function speak(text) {
  try {
    if (!('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'he-IL';
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch { /* */ }
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) nav.wakeLock = await navigator.wakeLock.request('screen');
  } catch { /* */ }
}
document.addEventListener('visibilitychange', () => {
  if (nav && document.visibilityState === 'visible') requestWakeLock();
});
