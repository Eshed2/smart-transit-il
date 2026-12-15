// End-to-end test of the HTTP API against a local fake upstream.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mockApi, DEST, STOPS } from './mock-upstream.js';

let upstream, app, base;

before(async () => {
  // fake MOTIS server: maps URL paths to the mock functions
  upstream = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const q = Object.fromEntries(u.searchParams);
    const name = u.pathname.split('/').pop();
    const fn = { geocode: 'geocode', 'reverse-geocode': 'reverseGeocode', stops: 'mapStops', stoptimes: 'stoptimes', trip: 'trip', plan: 'plan' }[name];
    try {
      if (!fn) throw Object.assign(new Error('nope'), { status: 404 });
      // keep mock timeline: plan/stoptimes ignore real "now"
      const data = await mockApi[fn].call(mockApi, q);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(e.status || 500);
      res.end('{"error":"x"}');
    }
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  process.env.TRANSITOUS_BASE = `http://127.0.0.1:${upstream.address().port}`;
  const { createServer } = await import('../server/server.js');
  app = createServer();
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.address().port}`;
});

after(() => {
  app?.close();
  upstream?.close();
});

const get = async (path) => {
  const r = await fetch(base + path);
  return { status: r.status, body: await r.json().catch(() => null), type: r.headers.get('content-type') };
};

test('serves the app shell', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /dir="rtl"/);
  assert.match(html, /תכנן לי את המסלול/);
  const js = await fetch(base + '/js/app.js');
  assert.equal(js.status, 200);
  const bad = await fetch(base + '/../server/config.js');
  assert.notEqual(bad.status, 200);
});

test('geocode filters to Israel and simplifies', async () => {
  const r = await get('/api/geocode?q=' + encodeURIComponent('תחנה'));
  assert.equal(r.status, 200);
  assert.equal(r.body.results[0].type, 'STOP');
  assert.equal(r.body.results[0].id, 's2');
});

test('validation errors are 400 in Hebrew', async () => {
  const r = await get('/api/trip-candidates');
  assert.equal(r.status, 400);
  assert.match(r.body.error, /חסר/);
});

test('trip candidates via GPS position', async () => {
  const r = await get(`/api/trip-candidates?line=480&lat=${STOPS[2].lat}&lon=${STOPS[2].lon}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.stop?.stopId);
  assert.ok(r.body.candidates.length >= 1);
});

test('stop-lines lists lines at a stop', async () => {
  const r = await get('/api/stop-lines?stopId=s2');
  assert.deepEqual([...new Set(r.body.lines.map((l) => l.line))].sort(), ['18', '480']);
});

test('routes end-to-end', async () => {
  const q = new URLSearchParams({ tripId: 'trip-480-a', stopId: 's2', mode: 'next', dest: `${DEST.lat},${DEST.lon}`, destName: 'יעד' });
  const r = await get('/api/routes?' + q);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.routes.length >= 1);
  assert.ok(r.body.recommendedId);
  assert.equal(r.body.tripStops.length, 8);
  assert.equal(r.body.fromIndex, 2);
  // 'current' mode starts from the following stop
  q.set('mode', 'current');
  const r2 = await get('/api/routes?' + q);
  assert.equal(r2.body.fromIndex, 3);
});

test('unknown trip gives a clean error', async () => {
  const r = await get(`/api/routes?tripId=nope&stopId=s2&dest=${DEST.lat},${DEST.lon}`);
  assert.ok(r.status >= 400);
  assert.ok(r.body.error);
});
