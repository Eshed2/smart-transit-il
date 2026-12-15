// A fake Transitous/MOTIS API used ONLY by the automated tests.
// The shapes mirror MOTIS 2 responses; the stops and lines are synthetic.
// The real app never uses this data.
import { haversine } from '../server/planner.js';

export const NOW = Math.floor(Date.now() / 60_000) * 60_000;
const iso = (msOffsetMin) => new Date(NOW + msOffsetMin * 60_000).toISOString();

// line 480: 8 stops going south-west
export const STOPS = Array.from({ length: 8 }, (_, i) => ({
  name: `תחנה ${i}`,
  stopId: `s${i}`,
  lat: 32.1 - i * 0.01,
  lon: 34.85 - i * 0.01,
  arrival: iso(i * 3 - 1),
  departure: iso(i * 3 - 1),
  scheduledArrival: iso(i * 3 - 1),
  scheduledDeparture: iso(i * 3 - 1),
}));
export const DEST = { lat: STOPS[6].lat - 0.004, lon: STOPS[6].lon + 0.002, name: 'יעד בדיקה' };
const TRIP_ID = 'trip-480-a';

const busLeg = (tripId, line, from, to, startMin, endMin, inter = []) => ({
  mode: 'BUS',
  from: { ...from, departure: iso(startMin), scheduledDeparture: iso(startMin) },
  to: { ...to, arrival: iso(endMin), scheduledArrival: iso(endMin) },
  startTime: iso(startMin),
  endTime: iso(endMin),
  scheduledStartTime: iso(startMin),
  scheduledEndTime: iso(endMin),
  realTime: false,
  duration: (endMin - startMin) * 60,
  tripId,
  routeShortName: line,
  displayName: line,
  headsign: 'מסוף דרום',
  agencyName: 'מפעיל בדיקה',
  intermediateStops: inter,
  legGeometry: null,
});
const walk = (from, to, startMin) => {
  const d = haversine(from, to) * 1.25;
  const mins = Math.max(1, Math.round(d / 80));
  return {
    leg: {
      mode: 'WALK', from, to, distance: d, startTime: iso(startMin), endTime: iso(startMin + mins),
      duration: mins * 60, realTime: false,
    },
    end: startMin + mins,
  };
};

export const mockApi = {
  calls: [],
  async geocode({ text }) {
    return [
      { type: 'STOP', name: `${text} מרכז`, id: 's2', lat: STOPS[2].lat, lon: STOPS[2].lon, areas: [{ name: 'עיר בדיקה', default: true }] },
      { type: 'ADDRESS', name: 'רחוב הבדיקה', street: 'רחוב הבדיקה', houseNumber: '5', id: 'a1', lat: DEST.lat, lon: DEST.lon, areas: [] },
    ];
  },
  async reverseGeocode() { return []; },
  async mapStops() { return STOPS.slice(1, 4).map((s) => ({ name: s.name, stopId: s.stopId, lat: s.lat, lon: s.lon })); },
  async stoptimes({ stopId }) {
    const s = STOPS.find((x) => x.stopId === stopId) || STOPS[2];
    return {
      stopTimes: [
        { place: s, mode: 'BUS', realTime: true, headsign: 'מסוף דרום', tripId: TRIP_ID, routeShortName: '480', displayName: '480', agencyName: 'מפעיל בדיקה' },
        { place: { ...s, arrival: iso(25) }, mode: 'BUS', realTime: false, headsign: 'מסוף דרום', tripId: 'trip-480-b', routeShortName: '480', displayName: '480' },
        { place: { ...s, arrival: iso(4) }, mode: 'BUS', realTime: false, headsign: 'מסוף צפון', tripId: 'trip-480-n', routeShortName: '480', displayName: '480' },
        { place: { ...s, arrival: iso(2) }, mode: 'BUS', realTime: false, headsign: 'שכונה', tripId: 'trip-18', routeShortName: '18', displayName: '18' },
      ],
    };
  },
  async trip({ tripId }) {
    if (tripId === 'trip-480-n') {
      const rev = [...STOPS].reverse();
      const leg = busLeg(tripId, '480', rev[0], rev[7], -10, 11, rev.slice(1, 7));
      leg.headsign = 'מסוף צפון';
      return { legs: [leg] };
    }
    if (tripId !== TRIP_ID) throw Object.assign(new Error('not found'), { status: 404 });
    const leg = busLeg(TRIP_ID, '480', STOPS[0], STOPS[7], -1, 20, STOPS.slice(1, 7));
    leg.from = STOPS[0];
    leg.to = STOPS[7];
    leg.realTime = true;
    return { legs: [leg] };
  },
  async plan({ fromPlace, time }) {
    this.calls.push(fromPlace);
    const [lat, lon] = fromPlace.split(',').map(Number);
    const from = { name: 'נקודה', lat, lon };
    const k = STOPS.findIndex((s) => Math.abs(s.lat - lat) < 1e-6);
    const t0 = Math.round((Date.parse(time) - NOW) / 60_000);
    const itineraries = [];

    // walk-only
    const w = walk(from, DEST, t0);
    const direct = [{ startTime: iso(t0), endTime: iso(w.end), duration: (w.end - t0) * 60, transfers: 0, legs: [w.leg] }];

    if (k === 3) {
      // train hub: walk to station, train, short walk → fastest
      const station = { name: 'רכבת בדיקה', stopId: 'r1', lat: STOPS[3].lat - 0.001, lon: STOPS[3].lon - 0.001, track: '2' };
      const arrSt = { name: 'רכבת יעד', stopId: 'r2', lat: DEST.lat + 0.001, lon: DEST.lon };
      const w1 = walk(from, station, t0);
      const train = { ...busLeg('train-1', '', station, arrSt, w1.end + 2, w1.end + 8), mode: 'REGIONAL_RAIL', routeShortName: '', displayName: 'רכבת 123', headsign: 'מרכז' };
      const w2 = walk(arrSt, DEST, w1.end + 8);
      itineraries.push({ startTime: iso(t0), endTime: iso(w2.end), transfers: 0, legs: [w1.leg, train, w2.leg] });
    }
    if (k >= 4) {
      // bus 18 from the stop to right next to the destination
      const near = { name: 'ליד היעד', stopId: 'x1', lat: DEST.lat + 0.0003, lon: DEST.lon };
      const b = busLeg('trip-18-x', '18', { ...STOPS[k] }, near, t0 + 5, t0 + 9);
      const w2 = walk(near, DEST, t0 + 9);
      itineraries.push({ startTime: iso(t0), endTime: iso(w2.end), transfers: 0, legs: [b, w2.leg] });
      // an itinerary that stays on the very same bus – must be filtered out
      itineraries.push({ startTime: iso(t0), endTime: iso(t0 + 3), legs: [busLeg(TRIP_ID, '480', STOPS[k], STOPS[7], t0, t0 + 3)] });
    }
    return { itineraries, direct };
  },
};
