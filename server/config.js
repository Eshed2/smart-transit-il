// All settings can be overridden with environment variables.
// No API key is needed: Transitous is free for personal, non-commercial use.

const num = (v, d) => (v !== undefined && v !== '' && !Number.isNaN(+v) ? +v : d);

export const config = {
  port: num(process.env.PORT, 3000),
  host: process.env.HOST || '0.0.0.0',

  // Transitous (MOTIS 2) – open routing engine fed by the official Israeli GTFS.
  transitousBase: process.env.TRANSITOUS_BASE || 'https://api.transitous.org',
  // Version of the plan/trip/stoptimes endpoints. Change if Transitous drops it.
  motisVersion: process.env.MOTIS_API_VERSION || 'v5',

  // Transitous asks every client to identify itself with app name + contact.
  // Set USER_AGENT="SmartTransitIL/1.0 (you@example.com)" when you deploy.
  userAgent:
    process.env.USER_AGENT ||
    'SmartTransitIL/1.0 (personal non-commercial project; set USER_AGENT with your contact)',

  language: process.env.LANGUAGE || 'he',

  // How many "get off here" stops are evaluated per request (each = 1 plan call).
  maxAlightCandidates: num(process.env.MAX_ALIGHT_CANDIDATES, 7),
  // Parallel upstream requests.
  upstreamConcurrency: num(process.env.UPSTREAM_CONCURRENCY, 3),
  upstreamTimeoutMs: num(process.env.UPSTREAM_TIMEOUT_MS, 20000),

  // Simple per-IP protection so the free upstream is not abused.
  rateLimitPerMinute: num(process.env.RATE_LIMIT_PER_MINUTE, 60),
};
