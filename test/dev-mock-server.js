// Development only: runs the app against the FAKE upstream from mock-upstream.js
// so the UI can be tried without internet. Lines/stops here are synthetic.
//   node test/dev-mock-server.js   → http://localhost:3000
import http from 'node:http';
import { mockApi } from './mock-upstream.js';

const upstream = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const name = u.pathname.split('/').pop();
  const fn = { geocode: 'geocode', 'reverse-geocode': 'reverseGeocode', stops: 'mapStops', stoptimes: 'stoptimes', trip: 'trip', plan: 'plan' }[name];
  try {
    const data = await mockApi[fn].call(mockApi, Object.fromEntries(u.searchParams));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  } catch {
    res.writeHead(404);
    res.end('{}');
  }
});
upstream.listen(0, '127.0.0.1', async () => {
  process.env.TRANSITOUS_BASE = `http://127.0.0.1:${upstream.address().port}`;
  const { createServer } = await import('../server/server.js');
  const port = +process.env.PORT || 3000;
  createServer().listen(port, () => console.log(`MOCK DATA app on http://localhost:${port}`));
});
