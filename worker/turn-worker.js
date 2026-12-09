// Cloudflare Worker - issues short-lived TURN credentials for Watch Together.
//
// Why a Worker: Cloudflare TURN uses a long-term secret (the TURN key API token)
// to mint short-lived credentials. That secret must never be in the public website,
// so this tiny Worker holds it and hands out credentials that expire in 6 hours.
//
// Setup (Cloudflare dashboard -> Workers & Pages -> this Worker -> Settings ->
// Variables and Secrets), add:
//   TURN_KEY_ID          (Text)    - the TURN key ID
//   ACCOUNT_ID           (Text)    - the Cloudflare account ID
//   TURN_KEY_API_TOKEN   (Secret)  - the TURN key API token
//   ANALYTICS_API_TOKEN  (Secret)  - an API token with "Account Analytics: Read" only
//
// Cost protection (Cloudflare TURN: first 1,000 GB per month free):
//   1. Usage cap - before handing out credentials the Worker asks Cloudflare how much
//      TURN traffic was used in the last 31 days. Above USAGE_CAP_GB it refuses, and
//      the app falls back to the free Metered relay. If usage cannot be checked, it
//      refuses too (fail closed).
//   2. Rate limit - one IP address gets at most RATE_LIMIT credentials per hour.
//   3. Origin check - only the Watch Together website may ask.

const ALLOWED_ORIGINS = [
  'https://lukijarina-art.github.io',
  'http://127.0.0.1:8642',
  'http://localhost:8642',
];
const TTL_SECONDS = 6 * 60 * 60;
const USAGE_CAP_GB = 900;
const USAGE_CHECK_EVERY_MS = 60 * 1000;
const RATE_LIMIT = 10;
const RATE_WINDOW_MS = 60 * 60 * 1000;

// Kept in memory of this Worker instance (best effort, resets when the instance restarts).
const hits = new Map(); // ip -> [timestamps]
let usageCache = { at: 0, bytes: null };

function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (list.length >= RATE_LIMIT) {
    hits.set(ip, list);
    return true;
  }
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (!v.some((t) => now - t < RATE_WINDOW_MS)) hits.delete(k);
  }
  return false;
}

async function usedBytesLast31Days(env) {
  if (Date.now() - usageCache.at < USAGE_CHECK_EVERY_MS && usageCache.bytes !== null) {
    return usageCache.bytes;
  }
  const day = (d) => d.toISOString().slice(0, 10);
  const to = new Date();
  const from = new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000);
  const query = `query ($account: string!, $from: Date!, $to: Date!) {
    viewer { accounts(filter: { accountTag: $account }) {
      callsTurnUsageAdaptiveGroups(limit: 1, filter: { date_geq: $from, date_leq: $to }) {
        sum { egressBytes ingressBytes }
      }
    } }
  }`;
  const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.ANALYTICS_API_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables: { account: env.ACCOUNT_ID, from: day(from), to: day(to) } }),
  });
  if (!res.ok) throw new Error(`analytics HTTP ${res.status}`);
  const data = await res.json();
  if (data.errors && data.errors.length) throw new Error(`analytics: ${data.errors[0].message}`);
  const accounts = data?.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || !accounts.length) throw new Error('analytics: no account');
  const groups = accounts[0].callsTurnUsageAdaptiveGroups || [];
  // no rows = no traffic yet; count both directions to stay on the safe side
  const bytes = groups.reduce((n, g) => n + (g.sum?.egressBytes || 0) + (g.sum?.ingressBytes || 0), 0);
  usageCache = { at: Date.now(), bytes };
  return bytes;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = ALLOWED_ORIGINS.includes(origin);
    const headers = {
      'Access-Control-Allow-Origin': allowed ? origin : 'null',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Max-Age': '86400',
      'Cache-Control': 'no-store',
      Vary: 'Origin',
    };

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    // only our website may ask (keeps random sites from using up the quota)
    if (!allowed) return new Response('Forbidden', { status: 403, headers });
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers });
    if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN || !env.ACCOUNT_ID || !env.ANALYTICS_API_TOKEN) {
      return new Response('TURN key not configured', { status: 500, headers });
    }

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (rateLimited(ip)) return new Response('Too many requests', { status: 429, headers });

    try {
      const used = await usedBytesLast31Days(env);
      if (used >= USAGE_CAP_GB * 1e9) {
        return new Response('Monthly TURN limit reached', { status: 503, headers });
      }
    } catch (e) {
      console.error('usage check failed:', e.message);
      return new Response('Usage check failed', { status: 503, headers });
    }

    const res = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: TTL_SECONDS }),
      }
    );
    if (!res.ok) return new Response(`TURN API error ${res.status}`, { status: 502, headers });

    const data = await res.json();
    // Browsers block port 53, which would only slow down connecting - drop those URLs.
    const iceServers = [].concat(data.iceServers || [])
      .map((s) => ({ ...s, urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)) }))
      .filter((s) => s.urls.length);

    return Response.json({ iceServers }, { headers });
  },
};
