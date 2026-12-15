// Route engine: "I'm on bus X near stop Y, take me to Z".
//
// 1. Identify the exact trip the user is on (line + stop + time + direction).
// 2. Read that trip's remaining stops (with real-time times when available).
// 3. Pick a handful of sensible stops to get off at.
// 4. For each, ask the routing engine for the best continuation from that
//    stop, starting at the bus's arrival time there.
// 5. Combine, drop duplicates/impossible ones, and pick up to 3 alternatives:
//    fastest, fewest transfers, least walking. Explain the recommendation.
//
// Nothing here invents data: every time, line and stop comes from the API.
// Functions take `api` as a parameter so they can be tested with fixtures.

const TRANSIT_MODES = new Set([
  'TRANSIT', 'BUS', 'COACH', 'TRAM', 'SUBWAY', 'FERRY', 'AIRPLANE', 'SUBURBAN', 'METRO',
  'RAIL', 'HIGHSPEED_RAIL', 'LONG_DISTANCE', 'NIGHT_RAIL', 'REGIONAL_FAST_RAIL',
  'REGIONAL_RAIL', 'CABLE_CAR', 'FUNICULAR', 'AERIAL_LIFT', 'AREAL_LIFT', 'ODM', 'FLEX', 'OTHER',
]);
const RAIL_MODES = new Set([
  'RAIL', 'HIGHSPEED_RAIL', 'LONG_DISTANCE', 'NIGHT_RAIL', 'REGIONAL_FAST_RAIL',
  'REGIONAL_RAIL', 'SUBURBAN', 'METRO',
]);
const LIGHT_RAIL_MODES = new Set(['TRAM', 'SUBWAY']);

export class PlanError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.status = 404;
    Object.assign(this, extra);
  }
}

// ---------- helpers ----------
export const isTransit = (mode) => TRANSIT_MODES.has(String(mode || '').toUpperCase());
export function modeKind(mode) {
  const m = String(mode || '').toUpperCase();
  if (m === 'WALK') return 'walk';
  if (RAIL_MODES.has(m)) return 'rail';
  if (LIGHT_RAIL_MODES.has(m)) return 'lightrail';
  if (isTransit(m)) return 'bus';
  return 'other';
}
export const normLine = (s) => String(s ?? '').replace(/\s+/g, '').toUpperCase();
export const lineName = (x) => x?.routeShortName || x?.displayName || x?.tripShortName || '';
export function lineMatches(x, line) {
  const want = normLine(line);
  if (!want) return false;
  return [x?.routeShortName, x?.displayName, x?.tripShortName].some((v) => normLine(v) === want);
}
export const headsignOf = (x) => x?.headsign || x?.tripTo?.name || x?.routeLongName || '';
const ms = (iso) => (iso ? Date.parse(iso) : NaN);
const placeTime = (p) => p?.arrival || p?.departure || p?.scheduledArrival || p?.scheduledDeparture;
const placeDepTime = (p) => p?.departure || p?.arrival || p?.scheduledDeparture || p?.scheduledArrival;

export function haversine(a, b) {
  if (!a || !b) return NaN;
  const R = 6371000;
  const toR = (d) => (d * Math.PI) / 180;
  const dLat = toR(b.lat - a.lat);
  const dLon = toR(b.lon - a.lon);
  const s =
    Math.sin(dLat / 2) ** 2 + Math.cos(toR(a.lat)) * Math.cos(toR(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

export function parseLatLon(s) {
  if (!s) return null;
  const m = String(s).split(',').map(Number);
  if (m.length < 2 || m.some((v) => Number.isNaN(v))) return null;
  return { lat: m[0], lon: m[1] };
}

// The number on the yellow stop sign (GTFS stop_code), if the data provides it.
export function stopCodeOf(x) {
  const v = x?.stopCode ?? x?.code ?? x?.stop_code ?? x?.platformCode ?? null;
  return v === null || v === undefined || v === '' ? null : String(v);
}

function simplifyPlace(p) {
  if (!p) return null;
  return {
    name: p.name || '',
    stopId: p.stopId || null,
    code: stopCodeOf(p),
    lat: p.lat,
    lon: p.lon,
    arrival: p.arrival || null,
    departure: p.departure || null,
    scheduledArrival: p.scheduledArrival || null,
    scheduledDeparture: p.scheduledDeparture || null,
    track: p.track || p.scheduledTrack || null,
  };
}

// ---------- step 1: which trip am I on? ----------
/**
 * mode: 'next'    – the bus has NOT reached this stop yet (it's the next stop)
 *       'current' – the bus is at / just left this stop
 * Returns one candidate per direction (headsign), best first.
 */
export async function findTripCandidates(api, { stopId, line, mode = 'next', now = Date.now() }) {
  // Busy stops (central stations, Azrieli…) can have hundreds of departures an hour,
  // so one "next N departures" query from 45 min ago may never reach "now".
  // Query several time windows and merge.
  // Also ask for ARRIVALS, not only departures: on many intercity lines some stops
  // are "drop-off only" in one direction, so they never appear as departures –
  // but you can certainly be on that bus and get off there.
  const windows = [-40, -10, 20].map((m) => new Date(now + m * 60_000).toISOString());
  const queries = windows.flatMap((time) => [
    { stopId, time, n: 150, radius: 150 },
    { stopId, time, n: 150, radius: 150, arriveBy: true, direction: 'LATER' },
  ]);
  const results = await Promise.allSettled(queries.map((q) => api.stoptimes(q)));
  if (results.every((r) => r.status === 'rejected')) throw results[0].reason;
  const seenSt = new Set();
  const all = [];
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const st of r.value?.stopTimes || []) {
      const key = `${st.tripId}|${st.place?.stopId}`;
      if (seenSt.has(key)) continue;
      seenSt.add(key);
      all.push(st);
    }
  }
  const ofLine = all.filter((st) => lineMatches(st, line) && !st.tripCancelled && !st.cancelled);

  if (!ofLine.length) {
    const lines = summarizeLines(all);
    throw new PlanError('LINE_NOT_AT_STOP', `קו ${line} לא נמצא בתחנה הזו בשעה הקרובה`, { lines });
  }

  const scored = ofLine
    .map((st) => {
      const t = ms(placeTime(st.place));
      const diff = (t - now) / 60_000; // minutes, + = in the future
      // Without live data, the bus you're sitting on is often LATE vs the timetable,
      // so its scheduled time at this stop may already be in the past. Trips up to
      // 30 min "in the past" stay candidates; the one closest to now wins.
      // With live data a passed time really means it passed.
      let score;
      if (st.realTime) score = diff >= -2 ? Math.abs(diff) : 1000;
      else if (mode === 'next') score = diff >= -30 ? Math.abs(diff) : 1000;
      else score = diff >= -30 ? Math.abs(diff) : 1000;
      return {
        tripId: st.tripId,
        line: lineName(st),
        headsign: headsignOf(st),
        stopId: st.place?.stopId || stopId,
        stopName: st.place?.name || '',
        time: placeTime(st.place),
        realTime: !!st.realTime,
        mode: st.mode,
        routeColor: st.routeColor || null,
        minutesFromNow: Math.round(diff),
        score,
      };
    })
    .filter((c) => c.score < 1000 && c.minutesFromNow < 90)
    .sort((a, b) => a.score - b.score);

  // one candidate per direction + the other trips of that direction, so the
  // user can say "no, I'm on the 15:42 one".
  const byDirection = new Map();
  for (const c of scored) {
    const key = normLine(c.headsign) || c.tripId;
    if (!byDirection.has(key)) byDirection.set(key, { ...c, others: [] });
    else {
      const d = byDirection.get(key);
      if (d.others.length < 4 && !d.others.some((o) => o.tripId === c.tripId))
        d.others.push({ tripId: c.tripId, time: c.time, minutesFromNow: c.minutesFromNow, realTime: c.realTime, stopId: c.stopId });
    }
  }
  const candidates = [...byDirection.values()];
  for (const c of candidates) c.others.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  if (!candidates.length) {
    throw new PlanError('NO_ACTIVE_TRIP', `לא נמצאה נסיעה פעילה של קו ${line} סביב השעה הנוכחית בתחנה הזו`, {
      lines: summarizeLines(all),
    });
  }
  return candidates;
}

export function summarizeLines(stopTimes) {
  const map = new Map();
  for (const st of stopTimes || []) {
    const name = lineName(st);
    if (!name) continue;
    const key = `${normLine(name)}|${normLine(headsignOf(st))}`;
    if (!map.has(key))
      map.set(key, {
        line: name,
        headsign: headsignOf(st),
        kind: modeKind(st.mode),
        color: st.routeColor || null,
        agency: st.agencyName || '',
      });
  }
  return [...map.values()].sort((a, b) =>
    a.line.localeCompare(b.line, 'he', { numeric: true }),
  );
}

// ---------- step 2: the trip's stops ----------
export async function getTripStops(api, tripId) {
  const it = await api.trip({ tripId });
  const legs = (it?.legs || []).filter((l) => isTransit(l.mode));
  if (!legs.length) throw new PlanError('TRIP_NOT_FOUND', 'לא הצלחתי לקבל את רשימת התחנות של הנסיעה');
  const stops = [];
  const geometry = [];
  for (const leg of legs) {
    const seq = [leg.from, ...(leg.intermediateStops || []), leg.to].map(simplifyPlace);
    for (const s of seq) {
      const last = stops[stops.length - 1];
      if (last && last.stopId && last.stopId === s.stopId) continue; // interlined joint
      stops.push(s);
    }
    if (leg.legGeometry) geometry.push(leg.legGeometry);
  }
  const first = legs[0];
  return {
    tripId,
    line: lineName(first),
    headsign: headsignOf(first),
    kind: modeKind(first.mode),
    mode: first.mode,
    routeColor: first.routeColor || null,
    agency: first.agencyName || '',
    realTime: legs.some((l) => l.realTime),
    stops,
    geometry,
  };
}

export function locateStopIndex(stops, { stopId, lat, lon, name }) {
  if (stopId) {
    const i = stops.findIndex((s) => s.stopId === stopId);
    if (i >= 0) return i;
  }
  if (name) {
    const i = stops.findIndex((s) => normLine(s.name) === normLine(name));
    if (i >= 0) return i;
  }
  if (lat != null && lon != null) {
    let best = -1;
    let bestD = Infinity;
    stops.forEach((s, i) => {
      const d = haversine(s, { lat, lon });
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    if (bestD < 400) return best;
  }
  return -1;
}

/**
 * How late (+) or early (-) is the bus, in ms?
 * - etaMin given: the user says the bus reaches stop `idx` in etaMin minutes.
 * - otherwise (mode 'next'): if the timetable says it should already have been
 *   at that stop, assume it is late and arrives in ~1 minute.
 * - mode 'current': the bus is at stop `idx` right now.
 * Live (real-time) trips are not shifted.
 */
export function estimateDelayMs(trip, idx, { mode = 'next', etaMin, now = Date.now() } = {}) {
  if (trip.realTime && (etaMin === undefined || etaMin === null || Number.isNaN(etaMin))) return 0;
  const stop = trip.stops[idx];
  const sched = ms(placeTime(stop));
  if (Number.isNaN(sched)) return 0;
  let delay = 0;
  if (etaMin !== undefined && etaMin !== null && !Number.isNaN(etaMin)) delay = now + etaMin * 60_000 - sched;
  else if (mode === 'current') delay = now - sched;
  else delay = sched < now ? now + 60_000 - sched : 0;
  const clamp = Math.max(-15 * 60_000, Math.min(60 * 60_000, delay));
  return Math.abs(clamp) < 60_000 ? 0 : clamp;
}

/** Shift every stop time of the trip by delayMs (estimated, not live). */
export function applyDelay(trip, delayMs) {
  if (!delayMs) return trip;
  const sh = (iso) => (iso ? new Date(ms(iso) + delayMs).toISOString() : iso);
  return {
    ...trip,
    estimatedDelayMin: Math.round(delayMs / 60_000),
    stops: trip.stops.map((s) => ({ ...s, arrival: sh(s.arrival || s.scheduledArrival), departure: sh(s.departure || s.scheduledDeparture) })),
  };
}

// ---------- step 3: where could I get off? ----------
export function chooseAlightCandidates(stops, fromIdx, dest, max = 7) {
  // 'fromIdx' is the first stop the bus has NOT passed yet.
  const idxs = [];
  for (let i = Math.max(fromIdx, 0); i < stops.length; i++) idxs.push(i);
  if (idxs.length <= max) return idxs;

  const chosen = new Set();
  // closest to destination (+ its neighbours) – usually the answer for short trips
  const byDist = [...idxs].sort((a, b) => haversine(stops[a], dest) - haversine(stops[b], dest));
  const nearest = byDist[0];
  chosen.add(nearest);
  if (idxs.includes(nearest - 1)) chosen.add(nearest - 1);
  if (idxs.includes(nearest + 1)) chosen.add(nearest + 1);
  chosen.add(byDist[1]);
  chosen.add(idxs[idxs.length - 1]); // terminal (often a central station)
  // spread the rest evenly – catches train stations / hubs along the way
  const remaining = max - chosen.size;
  for (let k = 1; k <= remaining && chosen.size < max; k++) {
    const pos = Math.round((k * (idxs.length - 1)) / (remaining + 1));
    chosen.add(idxs[pos]);
  }
  let i = 0;
  while (chosen.size < max && i < idxs.length) chosen.add(idxs[i++]);
  return [...chosen].filter((x) => x !== undefined).sort((a, b) => a - b).slice(0, max);
}

// ---------- step 4/5: plan, combine, choose ----------
function walkMetersOf(leg) {
  if (typeof leg.distance === 'number' && leg.distance > 0) return leg.distance;
  const d = haversine(leg.from, leg.to);
  return Number.isNaN(d) ? 0 : d * 1.25;
}

function simplifyLeg(leg) {
  const kind = modeKind(leg.mode);
  const transit = isTransit(leg.mode);
  const stopsOnLeg = transit ? (leg.intermediateStops?.length || 0) + 1 : 0;
  return {
    kind,
    mode: leg.mode,
    line: transit ? lineName(leg) : null,
    headsign: transit ? headsignOf(leg) : null,
    agency: leg.agencyName || null,
    routeColor: leg.routeColor || null,
    tripId: leg.tripId || null,
    from: simplifyPlace(leg.from),
    to: simplifyPlace(leg.to),
    startTime: leg.startTime,
    endTime: leg.endTime,
    scheduledStartTime: leg.scheduledStartTime || null,
    scheduledEndTime: leg.scheduledEndTime || null,
    realTime: !!leg.realTime,
    durationMin: Math.round(((ms(leg.endTime) - ms(leg.startTime)) || leg.duration * 1000 || 0) / 60_000),
    distanceM: kind === 'walk' ? Math.round(walkMetersOf(leg)) : null,
    numStops: transit ? stopsOnLeg : null,
    intermediateStops: transit ? (leg.intermediateStops || []).map(simplifyPlace) : [],
    geometry: leg.legGeometry || null,
  };
}

function buildOption({ now, trip, fromIdx, alightIdx, itinerary }) {
  const legs = [];
  const alight = trip ? trip.stops[alightIdx] : null;

  if (trip) {
    const boardStop = trip.stops[fromIdx];
    legs.push({
      kind: trip.kind,
      mode: trip.mode,
      line: trip.line,
      headsign: trip.headsign,
      agency: trip.agency,
      routeColor: trip.routeColor,
      tripId: trip.tripId,
      current: true, // "stay on the bus you're on"
      estimatedDelayMin: trip.estimatedDelayMin || 0,
      from: boardStop,
      to: alight,
      startTime: new Date(now).toISOString(),
      endTime: placeTime(alight),
      scheduledEndTime: alight.scheduledArrival || alight.scheduledDeparture || null,
      realTime: trip.realTime,
      durationMin: Math.max(0, Math.round((ms(placeTime(alight)) - now) / 60_000)),
      numStops: alightIdx - fromIdx + 1,
      intermediateStops: trip.stops.slice(fromIdx, alightIdx),
      geometry: null,
      stopCoords: trip.stops.slice(fromIdx, alightIdx + 1).map((s) => [s.lat, s.lon]),
    });
  }

  for (const l of itinerary?.legs || []) legs.push(simplifyLeg(l));
  // the plan started from the stop's coordinates, so give that point the stop's name
  if (alight && legs[1] && !legs[1].from?.stopId) {
    legs[1].from = { ...legs[1].from, name: alight.name };
  }
  if (!trip && legs[0] && !legs[0].from?.stopId) legs[0].from = { ...legs[0].from, name: 'המיקום שלך' };

  // merge consecutive walk legs, drop zero walks
  const merged = [];
  for (const l of legs) {
    const prev = merged[merged.length - 1];
    if (l.kind === 'walk' && (l.distanceM ?? 0) < 15 && l.durationMin < 1) continue;
    if (l.kind === 'walk' && prev?.kind === 'walk') {
      prev.to = l.to;
      prev.endTime = l.endTime;
      prev.distanceM += l.distanceM;
      prev.durationMin += l.durationMin;
      continue;
    }
    merged.push(l);
  }

  const transitLegs = merged.filter((l) => l.kind !== 'walk' && l.kind !== 'other');
  const end = itinerary?.endTime || merged[merged.length - 1]?.endTime || (alight && placeTime(alight));
  const walkM = merged.filter((l) => l.kind === 'walk').reduce((s, l) => s + (l.distanceM || 0), 0);
  const walkMin = merged.filter((l) => l.kind === 'walk').reduce((s, l) => s + (l.durationMin || 0), 0);
  const waitMin = computeWaitMinutes(merged);

  return {
    id: '',
    alightIndex: alightIdx,
    alightStop: alight,
    legs: merged,
    arrival: end,
    durationMin: Math.round((ms(end) - now) / 60_000),
    transfers: Math.max(0, transitLegs.length - 1),
    busCount: transitLegs.filter((l) => l.kind === 'bus').length,
    railCount: transitLegs.filter((l) => l.kind === 'rail' || l.kind === 'lightrail').length,
    walkMeters: Math.round(walkM),
    walkMinutes: walkMin,
    waitMinutes: waitMin,
    realTime: transitLegs.some((l) => l.realTime),
    allRealTime: transitLegs.length > 0 && transitLegs.every((l) => l.realTime),
    signature: transitLegs.map((l) => `${normLine(l.line)}@${l.to?.stopId || l.to?.name}`).join('>'),
    lineSignature: transitLegs.map((l) => normLine(l.line)).join('>'),
  };
}

function computeWaitMinutes(legs) {
  let wait = 0;
  for (let i = 1; i < legs.length; i++) {
    const gap = (ms(legs[i].startTime) - ms(legs[i - 1].endTime)) / 60_000;
    if (gap > 0) wait += gap;
  }
  return Math.round(wait);
}

export function selectAlternatives(options, nowMs = Date.now()) {
  let valid = options.filter(
    (o) => o && !Number.isNaN(ms(o.arrival)) && ms(o.arrival) >= nowMs - 60_000 && o.legs.length,
  );
  if (!valid.length) return { routes: [], recommendedId: null };

  // dedupe: identical sequence of vehicles+alight stops → keep earliest arrival.
  // near-identical: same lines, arrival within 3 minutes → keep the one with less walking.
  valid.sort((a, b) => ms(a.arrival) - ms(b.arrival) || a.walkMeters - b.walkMeters);
  const kept = [];
  for (const o of valid) {
    const dup = kept.find(
      (k) =>
        k.signature === o.signature ||
        (k.lineSignature === o.lineSignature &&
          Math.abs(ms(k.arrival) - ms(o.arrival)) <= 3 * 60_000 &&
          Math.abs(k.walkMeters - o.walkMeters) < 400),
    );
    if (!dup) kept.push(o);
  }
  valid = kept;

  // drop clearly unreasonable options
  const fastestMs = Math.min(...valid.map((o) => ms(o.arrival)));
  const fastestDur = Math.max(10, (fastestMs - nowMs) / 60_000);
  const slack = Math.max(40, fastestDur * 0.75) * 60_000;
  valid = valid.filter((o) => ms(o.arrival) - fastestMs <= slack);

  const by = {
    fastest: (a, b) => ms(a.arrival) - ms(b.arrival) || a.transfers - b.transfers || a.walkMeters - b.walkMeters,
    transfers: (a, b) => a.transfers - b.transfers || ms(a.arrival) - ms(b.arrival) || a.walkMeters - b.walkMeters,
    walk: (a, b) => a.walkMeters - b.walkMeters || ms(a.arrival) - ms(b.arrival) || a.transfers - b.transfers,
  };
  const fastest = [...valid].sort(by.fastest)[0];
  const minTransfers = [...valid].sort(by.transfers)[0];
  const minWalk = [...valid].sort(by.walk)[0];

  const picked = [];
  const add = (o, badge) => {
    let p = picked.find((x) => x.option === o);
    if (!p) picked.push((p = { option: o, badges: [] }));
    p.badges.push(badge);
  };
  add(fastest, 'fastest');
  add(minTransfers, 'minTransfers');
  add(minWalk, 'minWalk');

  const routes = picked.map((p, i) => ({ ...p.option, id: `r${i + 1}`, badges: p.badges }));

  // recommendation: arrival time first, but an extra transfer "costs" 6 min
  // and each walking minute beyond the first 5 "costs" 0.5 min.
  const score = (o) => o.durationMin + 6 * o.transfers + 0.5 * Math.max(0, o.walkMinutes - 5);
  const rec = [...routes].sort((a, b) => score(a) - score(b))[0];
  rec.recommended = true;
  rec.reason = explain(rec, routes);
  return { routes, recommendedId: rec.id };
}

function explain(rec, routes) {
  const others = routes.filter((r) => r !== rec);
  const parts = [];
  if (rec.badges.includes('fastest')) parts.push('מגיע הכי מוקדם');
  if (rec.badges.includes('minTransfers'))
    parts.push(rec.transfers === 0 ? 'בלי החלפות בכלל' : 'עם הכי מעט החלפות');
  if (rec.badges.includes('minWalk')) parts.push('עם הכי מעט הליכה');
  const fastestOther = others.find((o) => o.badges.includes('fastest'));
  if (fastestOther) {
    const diff = Math.round((ms(rec.arrival) - ms(fastestOther.arrival)) / 60_000);
    const saves = [];
    if (fastestOther.transfers > rec.transfers) saves.push(`${fastestOther.transfers - rec.transfers} החלפות`);
    if (fastestOther.walkMeters - rec.walkMeters > 150)
      saves.push(`${Math.round(fastestOther.walkMeters - rec.walkMeters)} מ' הליכה`);
    if (diff > 0 && saves.length) parts.push(`רק ${diff} דק' יותר מהמהיר ביותר, וחוסך ${saves.join(' ו-')}`);
  }
  if (!others.length) parts.push('זו האפשרות היחידה שנמצאה');
  return parts.join(', ') || 'האיזון הטוב ביותר בין זמן, החלפות והליכה';
}

async function settleAll(promises) {
  const res = await Promise.allSettled(promises);
  return {
    values: res.filter((r) => r.status === 'fulfilled').map((r) => r.value),
    errors: res.filter((r) => r.status === 'rejected').map((r) => r.reason),
  };
}

/**
 * Main entry: user is on `tripId`, at/approaching stop `fromIdx`, going to `dest`.
 * dest: { lat, lon, stopId?, name }
 */
export async function planFromBus(api, { trip: rawTrip, fromIdx, dest, now = Date.now(), maxCandidates = 7, delayMs = 0 }) {
  const trip = applyDelay(rawTrip, delayMs);
  const toPlace = dest.stopId || `${dest.lat},${dest.lon}`;
  const candIdxs = chooseAlightCandidates(trip.stops, fromIdx, dest, maxCandidates);

  const jobs = candIdxs.map(async (idx) => {
    const stop = trip.stops[idx];
    const arriveMs = ms(placeTime(stop));
    if (Number.isNaN(arriveMs)) return [];
    const plan = await api.plan({
      fromPlace: `${stop.lat},${stop.lon}`,
      toPlace,
      time: new Date(arriveMs + 60_000).toISOString(), // 1 minute to get off
      numItineraries: 3,
    });
    const its = [...(plan?.itineraries || []), ...(plan?.direct || [])];
    return its
      // continuing on the very same bus = a later alight candidate, not a new route
      .filter((it) => !(it.legs || []).some((l) => l.tripId && l.tripId === trip.tripId))
      .map((itinerary) => buildOption({ now, trip, fromIdx, alightIdx: idx, itinerary }));
  });

  // Destination right next to a stop on this line? Staying on the bus + walking
  // is covered by the 'direct' walk results of that stop's plan.
  const { values, errors } = await settleAll(jobs);
  const options = values.flat();
  if (!options.length) {
    if (errors.length) throw errors[0];
    throw new PlanError('NO_ROUTE', 'לא נמצא מסלול אפשרי ליעד בשעה הזו (ייתכן שהקווים הרלוונטיים לא פעילים עכשיו)');
  }
  const result = selectAlternatives(options, now);
  return {
    ...result,
    trip: { tripId: trip.tripId, line: trip.line, headsign: trip.headsign, kind: trip.kind },
    estimatedDelayMin: trip.estimatedDelayMin || 0,
    adjustedStops: trip.stops,
    evaluatedStops: candIdxs.map((i) => trip.stops[i].name),
    partial: errors.length > 0,
    generatedAt: new Date(now).toISOString(),
  };
}

/** Plan from a point (used for re-routing during navigation). */
export async function planFromPoint(api, { lat, lon, dest, now = Date.now() }) {
  const plan = await api.plan({
    fromPlace: `${lat},${lon}`,
    toPlace: dest.stopId || `${dest.lat},${dest.lon}`,
    time: new Date(now).toISOString(),
    numItineraries: 5,
  });
  const its = [...(plan?.itineraries || []), ...(plan?.direct || [])];
  const options = its.map((itinerary) => buildOption({ now, trip: null, itinerary }));
  if (!options.length) throw new PlanError('NO_ROUTE', 'לא נמצא מסלול מהמיקום הנוכחי');
  return { ...selectAlternatives(options, now), generatedAt: new Date(now).toISOString() };
}

/** Which nearby stops does `line` serve? Used with GPS. */
export async function findLineNearPoint(api, { lat, lon, line, mode = 'next', now = Date.now() }) {
  const d = 0.005; // ~500 m
  const raw = await api.mapStops({ min: `${lat - d},${lon - d}`, max: `${lat + d},${lon + d}` });
  const stops = (Array.isArray(raw) ? raw : raw?.stops || [])
    .filter((s) => s?.stopId && s.lat != null)
    .map((s) => ({ ...simplifyPlace(s), dist: haversine(s, { lat, lon }) }))
    .sort((a, b) => a.dist - b.dist);
  const seen = new Set();
  const nearest = stops.filter((s) => (seen.has(s.name) ? false : seen.add(s.name))).slice(0, 5);
  if (!nearest.length) throw new PlanError('NO_STOPS_NEAR', 'לא נמצאו תחנות בקרבת המיקום שלך');

  const { values } = await settleAll(
    nearest.map(async (s) => {
      const cands = await findTripCandidates(api, { stopId: s.stopId, line, mode, now });
      return { stop: s, candidates: cands };
    }),
  );
  if (!values.length)
    throw new PlanError('LINE_NOT_NEAR', `קו ${line} לא עובר בתחנות הקרובות אליך`, {
      nearbyStops: nearest.map((s) => ({ name: s.name, stopId: s.stopId, dist: Math.round(s.dist) })),
    });
  values.sort((a, b) => a.stop.dist - b.stop.dist);
  return values[0];
}
