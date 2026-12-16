import { api, ApiError, esc, fmtTime, fmtDur, toast, store, debounce, getPosition } from './util.js';
import { createMap, drawRoute, showMe } from './map.js';
import { routeCard, compareTable, timeline } from './render.js';
import { startNavigation } from './nav.js';
import { initTheme } from './theme.js';

initTheme(document.getElementById('themeToggle'));

const $ = (id) => document.getElementById(id);

const state = {
  mode: 'next', // next | current
  stop: null, // { name, stopId, lat, lon }
  candidates: [],
  tripId: null,
  tripStops: null,
  stopIndex: -1,
  dest: null, // { name, lat, lon, stopId? }
  gps: null,
  result: null,
  sort: 'rec',
  selectedId: null,
  lastQuery: null,
};
let resultsMap = null;

// ---------------- autocomplete ----------------
function autocomplete(input, list, { fetcher, onPick, minChars = 2 }) {
  let items = [];
  let active = -1;
  let ctrl;
  const close = () => {
    list.hidden = true;
    active = -1;
    input.setAttribute('aria-expanded', 'false');
  };
  const render = () => {
    list.innerHTML = items
      .map(
        (m, i) => `<li role="option" data-i="${i}" aria-selected="${i === active}">
        <span class="ty">${m.type === 'STOP' ? 'תחנה' : m.type === 'ADDRESS' ? 'כתובת' : 'מקום'}</span>
        <span><span class="t">${esc(m.name)}</span>${m.code ? ` <span class="code">${esc(m.code)}</span>` : ''}<br><span class="d">${esc(m.detail || '')}</span></span></li>`,
      )
      .join('');
    list.hidden = !items.length;
    input.setAttribute('aria-expanded', String(!!items.length));
  };
  const search = debounce(async () => {
    const q = input.value.trim();
    if (q.length < minChars) return close();
    ctrl?.abort();
    ctrl = new AbortController();
    try {
      items = await fetcher(q, ctrl.signal);
      active = -1;
      render();
    } catch (e) {
      if (e.name !== 'AbortError') {
        items = [];
        close();
      }
    }
  }, 250);
  input.addEventListener('input', search);
  input.addEventListener('keydown', (e) => {
    if (list.hidden) return;
    if (e.key === 'ArrowDown') { active = Math.min(items.length - 1, active + 1); render(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); render(); e.preventDefault(); }
    else if (e.key === 'Enter' && active >= 0) { pick(active); e.preventDefault(); }
    else if (e.key === 'Escape') close();
  });
  const pick = (i) => {
    const m = items[i];
    if (!m) return;
    input.value = m.name;
    close();
    onPick(m);
  };
  // Pick on a real tap only: 'click' does not fire when the finger scrolls the list.
  list.addEventListener('mousedown', (e) => e.preventDefault()); // keep keyboard/focus on desktop
  list.addEventListener('click', (e) => {
    const li = e.target.closest('li');
    if (li) pick(+li.dataset.i);
  });
  // close only when touching outside the field and its list (not on blur,
  // which fires while scrolling the list on phones)
  document.addEventListener('pointerdown', (e) => {
    if (!list.hidden && !list.contains(e.target) && e.target !== input) close();
  });
}

const geo = () => (state.gps ? { lat: state.gps.lat, lon: state.gps.lon } : {});

// ---------------- form: line ----------------
const lineInput = $('line');
lineInput.value = store.get('lastLine', '');
lineInput.addEventListener('input', () => {
  resetTrip();
  maybeLoadCandidates();
});

$('pickLine').addEventListener('click', async () => {
  if (!state.stop?.stopId) {
    toast('בחר קודם תחנה (או לחץ על כפתור ה-GPS), ואז אציג את הקווים שעוברים בה');
    $('stop').focus();
    return;
  }
  const btn = $('pickLine');
  btn.classList.add('loading');
  try {
    const { lines } = await api('/api/stop-lines', { stopId: state.stop.stopId });
    if (!lines.length) return toast('לא נמצאו קווים בתחנה הזו בשעה הקרובה');
    openSheet(
      `קווים בתחנה ${state.stop.name}`,
      `<ul class="list">${lines
        .map((l, i) => `<li><button type="button" data-i="${i}"><span class="pill ${l.kind}">${esc(l.line)}</span><span>${esc(l.headsign)}<br><span class="mini">${esc(l.agency)}</span></span></button></li>`)
        .join('')}</ul>`,
      (i) => {
        lineInput.value = lines[i].line;
        state.preferHeadsign = lines[i].headsign;
        resetTrip();
        maybeLoadCandidates();
      },
    );
  } catch (e) {
    toast(e.message);
  } finally {
    btn.classList.remove('loading');
  }
});

// ---------------- form: where am I ----------------
document.querySelectorAll('.seg[role=radiogroup] button').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('.seg[role=radiogroup] button').forEach((x) => {
      x.classList.toggle('on', x === b);
      x.setAttribute('aria-checked', String(x === b));
    });
    state.mode = b.dataset.mode;
    $('stop').placeholder = state.mode === 'next' ? 'שם התחנה הבאה' : 'שם התחנה שבה אתה נמצא';
    resetTrip();
    maybeLoadCandidates();
  }),
);

autocomplete($('stop'), $('stopList'), {
  fetcher: async (q, signal) => (await api('/api/geocode', { q, type: 'STOP', ...geo() }, { signal })).results,
  onPick: (m) => {
    state.stop = { name: m.name, stopId: m.id, lat: m.lat, lon: m.lon };
    resetTrip();
    maybeLoadCandidates();
  },
});
$('stop').addEventListener('input', () => {
  state.stop = null;
  resetTrip();
});

$('gps').addEventListener('click', async () => {
  const btn = $('gps');
  btn.classList.add('loading');
  setLocMsg('מאתר מיקום…');
  try {
    state.gps = await getPosition();
    const line = lineInput.value.trim();
    if (line) {
      setLocMsg(`מחפש את קו ${line} בתחנות הקרובות…`);
      const r = await api('/api/trip-candidates', { line, mode: state.mode, lat: state.gps.lat, lon: state.gps.lon });
      state.stop = r.stop;
      $('stop').value = r.stop.name;
      setLocMsg(`זוהתה תחנה: ${r.stop.name} (${r.stop.dist ? Math.round(r.stop.dist) + " מ' ממך" : ''})`);
      showCandidates(r.candidates, candKey(line, r.stop.stopId));
    } else {
      const { stops } = await api('/api/nearby-stops', state.gps);
      if (!stops.length) throw new Error('לא נמצאו תחנות קרובות');
      setLocMsg('');
      openSheet(
        'תחנות קרובות אליך',
        `<ul class="list">${stops.map((s, i) => `<li><button type="button" data-i="${i}"><span>${esc(s.name)}${s.code ? ` <span class="code">${esc(s.code)}</span>` : ''}</span><span class="mini">${s.dist} מ'</span></button></li>`).join('')}</ul>`,
        (i) => {
          state.stop = stops[i];
          $('stop').value = stops[i].name;
          resetTrip();
          maybeLoadCandidates();
        },
      );
    }
  } catch (e) {
    setLocMsg(e.message, true);
    if (e.data?.nearbyStops?.length)
      setLocMsg(`${e.message}. תחנות קרובות: ${e.data.nearbyStops.map((s) => s.name).join(', ')}`, true);
  } finally {
    btn.classList.remove('loading');
  }
});

function setLocMsg(text, err = false) {
  const el = $('locMsg');
  el.textContent = text;
  el.hidden = !text;
  el.classList.toggle('err', err);
}

function resetTrip() {
  state.candidates = [];
  state.candKey = null;
  state.selToken = (state.selToken || 0) + 1;
  state.tripId = null;
  state.tripStops = null;
  state.stopIndex = -1;
  $('dirBox').hidden = true;
  $('tripBox').hidden = true;
  $('etaBox').hidden = true;
  $('nextStopBox').hidden = true;
}

const maybeLoadCandidates = debounce(async () => {
  const line = lineInput.value.trim();
  if (!line || !state.stop?.stopId) return;
  const key = candKey(line, state.stop.stopId);
  if (key === state.candKey && state.candidates.length) return; // already loaded (e.g. by GPS)
  setLocMsg(`מחפש את קו ${line}…`);
  try {
    const { candidates } = await api('/api/trip-candidates', { line, stopId: state.stop.stopId, mode: state.mode });
    if (candKey(lineInput.value.trim(), state.stop?.stopId) !== key) return; // inputs changed meanwhile
    setLocMsg('');
    showCandidates(candidates, key);
  } catch (e) {
    let msg = e.message;
    if (e.data?.lines?.length) msg += `. קווים בתחנה: ${[...new Set(e.data.lines.map((l) => l.line))].slice(0, 15).join(', ')}`;
    setLocMsg(msg, true);
  }
}, 400);

const candKey = (line, stopId) => `${line}|${stopId}|${state.mode}`;

function showCandidates(cands, key) {
  state.candidates = cands;
  state.candKey = key;
  let idx = 0;
  if (state.preferHeadsign) {
    const j = cands.findIndex((c) => c.headsign === state.preferHeadsign);
    if (j >= 0) idx = j;
  }
  $('dirChips').innerHTML = cands
    .map(
      (c, i) => `<button type="button" class="chip${i === idx ? ' on' : ''}" data-i="${i}">
      <span>לכיוון <b>${esc(c.headsign || '?')}</b></span>
      <span class="mini">${whenText(c)}</span></button>`,
    )
    .join('');
  $('dirBox').hidden = false;
  selectCandidate(idx);
}

// "in 4 min" / "scheduled 8 min ago (probably late)"
function whenText(t) {
  const m = t.minutesFromNow;
  const at = fmtTime(t.time);
  if (t.realTime) return m >= 0 ? `בעוד ${m} דק' · ${at} · זמן אמת` : `עבר לפני ${-m} דק' · זמן אמת`;
  if (m >= 0) return `לפי הלו"ז בעוד ${m} דק' · ${at}`;
  return `לפי הלו"ז לפני ${-m} דק' · ${at} (כנראה מאחר)`;
}

$('dirChips').addEventListener('click', (e) => {
  const b = e.target.closest('.chip');
  if (!b) return;
  [...$('dirChips').children].forEach((x) => x.classList.toggle('on', x === b));
  selectCandidate(+b.dataset.i);
});

function selectCandidate(i) {
  const c = state.candidates[i];
  if (!c) return;
  // the exact bus: the chosen one + other trips of the same direction
  const trips = [c, ...(c.others || [])].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  state.tripOptions = trips.map((t) => ({ ...t, stopName: c.stopName }));
  const sel = state.tripOptions.findIndex((t) => t.tripId === c.tripId);
  $('tripChips').innerHTML = state.tripOptions
    .map((t, k) => `<button type="button" class="chip${k === sel ? ' on' : ''}" data-k="${k}"><span><b>${fmtTime(t.time)}</b></span><span class="mini">${esc(whenText(t).replace(/ · \d\d:\d\d/, ''))}</span></button>`)
    .join('');
  $('tripBox').hidden = state.tripOptions.length < 2;
  $('etaBox').hidden = state.mode !== 'next';
  selectTrip(state.tripOptions[sel]);
}

$('tripChips').addEventListener('click', (e) => {
  const b = e.target.closest('.chip');
  if (!b) return;
  [...$('tripChips').children].forEach((x) => x.classList.toggle('on', x === b));
  selectTrip(state.tripOptions[+b.dataset.k]);
});

$('etaChips').addEventListener('click', (e) => {
  const b = e.target.closest('.chip');
  if (!b) return;
  $('etaMin').value = b.dataset.v;
  [...$('etaChips').children].forEach((x) => x.classList.toggle('on', x === b));
});
$('etaMin').addEventListener('input', () => [...$('etaChips').children].forEach((x) => x.classList.toggle('on', x.dataset.v === $('etaMin').value)));

async function selectTrip(c) {
  if (!c) return;
  const token = (state.selToken = (state.selToken || 0) + 1);
  state.tripId = c.tripId;
  state.tripStops = null;
  $('nextStopBox').hidden = true;
  try {
    const trip = await api('/api/trip-stops', { tripId: c.tripId });
    if (token !== state.selToken) return; // a newer choice was made
    setLocMsg('');
    state.tripStops = trip.stops;
    let idx = trip.stops.findIndex((s) => s.stopId === c.stopId);
    if (idx < 0) idx = trip.stops.findIndex((s) => s.name === c.stopName);
    state.stopIndex = idx;
    const sel = $('nextStop');
    sel.innerHTML = trip.stops
      .map((s, k) => `<option value="${k}"${k === idx ? ' selected' : ''}>${k + 1}. ${esc(s.name)}${s.code ? ` (${esc(s.code)})` : ''} · ${fmtTime(s.arrival || s.departure)}</option>`)
      .join('');
    $('nextStopBox').querySelector('label').textContent =
      state.mode === 'next' ? 'התחנה הבאה במסלול (אפשר לתקן)' : 'התחנה שבה אתה נמצא (אפשר לתקן)';
    $('nextStopBox').hidden = false;
  } catch (e) {
    if (token === state.selToken) setLocMsg(`לא הצלחתי לטעון את תחנות הנסיעה: ${e.message}`, true);
  }
}
$('nextStop').addEventListener('change', (e) => (state.stopIndex = +e.target.value));

// ---------------- form: destination ----------------
autocomplete($('dest'), $('destList'), {
  fetcher: async (q, signal) => (await api('/api/geocode', { q, ...geo() }, { signal })).results,
  onPick: (m) => {
    state.dest = { name: m.name, lat: m.lat, lon: m.lon, stopId: m.type === 'STOP' ? m.id : undefined, detail: m.detail };
  },
});
$('dest').addEventListener('input', () => (state.dest = null));

function renderRecent() {
  const rec = store.get('recentDest', []);
  $('recent').innerHTML = rec.map((d, i) => `<button type="button" class="chip" data-i="${i}">${esc(d.name)}</button>`).join('');
}
$('recent').addEventListener('click', (e) => {
  const b = e.target.closest('.chip');
  if (!b) return;
  const d = store.get('recentDest', [])[+b.dataset.i];
  state.dest = d;
  $('dest').value = d.name;
});
function rememberDest(d) {
  const rec = store.get('recentDest', []).filter((x) => x.name !== d.name);
  rec.unshift(d);
  store.set('recentDest', rec.slice(0, 5));
}

// ---------------- plan ----------------
$('planForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('formMsg');
  msg.hidden = true;
  const line = lineInput.value.trim();
  const fail = (t, el) => {
    msg.textContent = t;
    msg.hidden = false;
    el?.focus();
  };
  if (!line) return fail('הזן את מספר הקו שאתה נוסע בו', lineInput);
  if (!state.stop && !state.tripId) return fail('בחר תחנה מהרשימה או השתמש ב-GPS', $('stop'));
  if (!state.dest) return fail('בחר יעד מתוך ההצעות שמופיעות בזמן ההקלדה', $('dest'));
  if (!state.tripId) return fail('לא זוהתה נסיעה של הקו בתחנה הזו. בדוק את מספר הקו, הכיוון והתחנה', lineInput);

  store.set('lastLine', line);
  rememberDest(state.dest);
  state.lastQuery = {
    tripId: state.tripId,
    stopIndex: state.stopIndex >= 0 ? state.stopIndex : undefined,
    stopId: state.stop?.stopId,
    mode: state.mode,
    etaMin: state.mode === 'next' && $('etaMin').value !== '' ? $('etaMin').value : undefined,
    dest: `${state.dest.lat},${state.dest.lon}`,
    destStopId: state.dest.stopId,
    destName: state.dest.name,
  };
  await runPlan();
});

async function runPlan() {
  const btn = $('planBtn');
  btn.classList.add('loading');
  btn.disabled = true;
  showView('viewResults');
  $('cards').innerHTML = '<div class="skeleton"></div><div class="skeleton"></div>';
  $('cmp').innerHTML = '';
  $('detail').hidden = true;
  $('partialMsg').hidden = true;
  $('resTo').textContent = `אל ${state.dest.name}`;
  $('resFrom').textContent = `מקו ${lineInput.value.trim()} · ${state.tripStops?.[state.stopIndex]?.name || state.stop?.name || ''}`;
  if (!resultsMap) resultsMap = createMap($('map'));
  setTimeout(() => resultsMap?.invalidateSize(), 50);
  try {
    const r = await api('/api/routes', state.lastQuery);
    state.result = r;
    state.selectedId = r.recommendedId;
    if (r.partial) {
      $('partialMsg').textContent = 'חלק מהבדיקות נכשלו (שירות הנתונים עמוס), ייתכן שיש אפשרויות נוספות. אפשר ללחוץ "רענן".';
      $('partialMsg').hidden = false;
    }
    renderResults();
  } catch (e) {
    $('cards').innerHTML = `<div class="card"><p class="msg err">${esc(e.message)}</p>
      <p class="mini">${e.code === 'NETWORK' || e.code === 'UPSTREAM' ? 'בדוק את החיבור ונסה שוב.' : 'נסה לבחור תחנה אחרת או לבדוק את הכיוון.'}</p></div>`;
  } finally {
    btn.classList.remove('loading');
    btn.disabled = false;
  }
}

function sortedRoutes() {
  const rs = [...(state.result?.routes || [])];
  const t = (r) => Date.parse(r.arrival);
  if (state.sort === 'time') rs.sort((a, b) => t(a) - t(b));
  else if (state.sort === 'transfers') rs.sort((a, b) => a.transfers - b.transfers || t(a) - t(b));
  else if (state.sort === 'walk') rs.sort((a, b) => a.walkMeters - b.walkMeters || t(a) - t(b));
  else rs.sort((a, b) => (b.recommended ? 1 : 0) - (a.recommended ? 1 : 0));
  return rs;
}

function renderResults() {
  const routes = state.result.routes;
  if (!routes.length) {
    $('cards').innerHTML = '<div class="card"><p class="msg err">לא נמצא מסלול אפשרי בשעה הזו.</p></div>';
    return;
  }
  $('cards').innerHTML = sortedRoutes().map((r) => routeCard(r, r.id === state.selectedId)).join('');
  $('cmp').innerHTML = compareTable(routes);
  const sel = routes.find((r) => r.id === state.selectedId) || routes[0];
  $('detail').innerHTML = `<h2><span>המסלול ${sel.recommended ? 'המומלץ ' : ''}שלך</span><span class="mini">${fmtDur(sel.durationMin)} · הגעה ${fmtTime(sel.arrival)}</span></h2>${timeline(sel)}`;
  $('detail').hidden = false;
  drawRoute(resultsMap, sel, { tripGeometry: state.result.tripGeometry, dest: state.result.dest });
  if (state.gps) showMe(resultsMap, state.gps);
}

$('cards').addEventListener('click', (e) => {
  const c = e.target.closest('.rcard');
  if (!c) return;
  state.selectedId = c.dataset.id;
  renderResults();
  $('detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
});
$('cards').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    e.target.closest('.rcard')?.click();
  }
});
$('sortSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  state.sort = b.dataset.sort;
  [...$('sortSeg').children].forEach((x) => x.classList.toggle('on', x === b));
  renderResults();
});
$('backBtn').addEventListener('click', () => showView('viewPlan'));
$('refreshBtn').addEventListener('click', () => state.lastQuery && runPlan());

$('startNav').addEventListener('click', () => {
  const route = state.result?.routes.find((r) => r.id === state.selectedId);
  if (!route) return;
  showView('viewNav');
  startNavigation({
    route,
    tripGeometry: state.result.tripGeometry,
    dest: state.result.dest,
    tripId: state.tripId,
    onExit: () => showView('viewResults'),
  });
});

// ---------------- sheet / views ----------------
function openSheet(title, html, onPick) {
  $('sheetTitle').textContent = title;
  $('sheetBody').innerHTML = html;
  $('sheet').hidden = false;
  $('sheetBody').onclick = (e) => {
    const b = e.target.closest('button[data-i]');
    if (!b) return;
    closeSheet();
    onPick(+b.dataset.i);
  };
}
const closeSheet = () => ($('sheet').hidden = true);
$('sheetClose').addEventListener('click', closeSheet);
$('sheet').addEventListener('click', (e) => e.target === $('sheet') && closeSheet());

function showView(id) {
  for (const v of ['viewPlan', 'viewResults', 'viewNav']) $(v).hidden = v !== id;
  document.querySelector('.foot').hidden = id === 'viewNav';
  window.scrollTo(0, 0);
}

// ---------------- network / PWA ----------------
const net = () => ($('netState').hidden = navigator.onLine);
addEventListener('online', net);
addEventListener('offline', net);
net();
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
renderRecent();

export { state, ApiError };
