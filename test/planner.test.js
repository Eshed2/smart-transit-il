import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findTripCandidates,
  getTripStops,
  locateStopIndex,
  chooseAlightCandidates,
  planFromBus,
  planFromPoint,
  selectAlternatives,
  lineMatches,
  modeKind,
} from '../server/planner.js';
import { mockApi, NOW, STOPS, DEST } from './mock-upstream.js';

test('line matching ignores spaces / case', () => {
  assert.ok(lineMatches({ routeShortName: '480' }, ' 480 '));
  assert.ok(lineMatches({ displayName: '1א' }, '1א'));
  assert.ok(!lineMatches({ routeShortName: '48' }, '480'));
});

test('mode kinds', () => {
  assert.equal(modeKind('BUS'), 'bus');
  assert.equal(modeKind('REGIONAL_RAIL'), 'rail');
  assert.equal(modeKind('TRAM'), 'lightrail');
  assert.equal(modeKind('WALK'), 'walk');
});

test('finds the trip I am on, one per direction, nearest first', async () => {
  const c = await findTripCandidates(mockApi, { stopId: 's2', line: '480', mode: 'next', now: NOW });
  assert.equal(c.length, 2, 'two directions');
  // s2 arrives at +5 min, northbound at +4 → both valid; dest-south trip a is first in its direction
  const south = c.find((x) => x.headsign === 'מסוף דרום');
  assert.equal(south.tripId, 'trip-480-a', 'picks the nearest trip, not the one in 25 min');
  assert.ok(!c.some((x) => x.line === '18'));
});

test('unknown line at stop gives helpful error with the lines that do stop', async () => {
  await assert.rejects(
    findTripCandidates(mockApi, { stopId: 's2', line: '999', now: NOW }),
    (e) => e.code === 'LINE_NOT_AT_STOP' && e.lines.some((l) => l.line === '18'),
  );
});

test('trip stops and stop location', async () => {
  const trip = await getTripStops(mockApi, 'trip-480-a');
  assert.equal(trip.stops.length, 8);
  assert.equal(trip.line, '480');
  assert.equal(locateStopIndex(trip.stops, { stopId: 's3' }), 3);
  assert.equal(locateStopIndex(trip.stops, { lat: STOPS[5].lat + 0.0005, lon: STOPS[5].lon }), 5);
  assert.equal(locateStopIndex(trip.stops, { lat: 0, lon: 0 }), -1);
});

test('alight candidates: all when few, sensible subset when many', () => {
  assert.deepEqual(chooseAlightCandidates(STOPS, 2, DEST, 7), [2, 3, 4, 5, 6, 7]);
  const many = Array.from({ length: 40 }, (_, i) => ({ lat: 32 + i * 0.01, lon: 34.8 }));
  const pick = chooseAlightCandidates(many, 0, { lat: 32.2, lon: 34.8 }, 7);
  assert.equal(pick.length, 7);
  assert.ok(pick.includes(20), 'includes the stop closest to the destination');
  assert.ok(pick.includes(39), 'includes the terminal');
  assert.deepEqual([...pick].sort((a, b) => a - b), pick, 'sorted');
});

test('full plan from the bus: up to 3 distinct alternatives with correct badges', async () => {
  mockApi.calls = [];
  const trip = await getTripStops(mockApi, 'trip-480-a');
  const r = await planFromBus(mockApi, { trip, fromIdx: 2, dest: DEST, now: NOW });
  assert.ok(r.routes.length >= 2 && r.routes.length <= 3, `got ${r.routes.length}`);
  assert.equal(mockApi.calls.length, 6, 'one plan call per remaining stop');

  const ids = new Set(r.routes.map((x) => x.id));
  assert.equal(ids.size, r.routes.length);
  const badges = r.routes.flatMap((x) => x.badges);
  for (const b of ['fastest', 'minTransfers', 'minWalk']) assert.ok(badges.includes(b), `badge ${b}`);

  const fastest = r.routes.find((x) => x.badges.includes('fastest'));
  for (const x of r.routes) assert.ok(Date.parse(fastest.arrival) <= Date.parse(x.arrival));
  const fewest = r.routes.find((x) => x.badges.includes('minTransfers'));
  for (const x of r.routes) assert.ok(fewest.transfers <= x.transfers);
  const leastWalk = r.routes.find((x) => x.badges.includes('minWalk'));
  for (const x of r.routes) assert.ok(leastWalk.walkMeters <= x.walkMeters);

  for (const x of r.routes) {
    assert.ok(x.legs[0].current, 'every route starts by staying on the current bus');
    assert.equal(x.legs[0].line, '480');
    assert.ok(!x.legs.slice(1).some((l) => l.tripId === 'trip-480-a'), 'never "re-boards" the same bus');
    assert.ok(Date.parse(x.legs[0].endTime) <= Date.parse(x.legs[1]?.startTime ?? x.arrival));
  }
  assert.equal(r.routes.filter((x) => x.recommended).length, 1);
  assert.ok(r.routes.find((x) => x.recommended).reason.length > 3);
  // the train via stop 3 should be the fastest in this scenario
  assert.equal(fastest.alightStop.stopId, 's3');
  assert.ok(fastest.legs.some((l) => l.kind === 'rail'));
});

test('dedupes identical / near-identical options', () => {
  const base = {
    legs: [{ kind: 'walk' }],
    transfers: 0, walkMeters: 300, walkMinutes: 4, durationMin: 20,
    arrival: new Date(NOW + 20 * 60_000).toISOString(),
    signature: '480@s6', lineSignature: '480',
  };
  const r = selectAlternatives([base, { ...base }, { ...base, arrival: new Date(NOW + 21 * 60_000).toISOString(), signature: '480@s7' }], NOW);
  assert.equal(r.routes.length, 1);
  assert.deepEqual(r.routes[0].badges.sort(), ['fastest', 'minTransfers', 'minWalk']);
  assert.match(r.routes[0].reason, /היחידה/);
});

test('drops options that are far slower than the fastest', () => {
  const mk = (min, sig, transfers = 0, walk = 100) => ({
    legs: [{ kind: 'bus' }], transfers, walkMeters: walk, walkMinutes: 2, durationMin: min,
    arrival: new Date(NOW + min * 60_000).toISOString(), signature: sig, lineSignature: sig,
  });
  const r = selectAlternatives([mk(30, 'a', 2, 900), mk(200, 'b', 0, 0)], NOW);
  assert.equal(r.routes.length, 1);
  assert.equal(r.routes[0].signature, 'a');
});

test('plan from a point (re-route) works without a current bus', async () => {
  const r = await planFromPoint(mockApi, { lat: STOPS[5].lat, lon: STOPS[5].lon, dest: DEST, now: NOW });
  assert.ok(r.routes.length >= 1);
  assert.ok(!r.routes[0].legs[0].current);
});
