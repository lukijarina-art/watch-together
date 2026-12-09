// Cloudflare Worker – issues short-lived TURN credentials for Watch Together.
//
// Why a Worker: Cloudflare TURN uses a long-term secret (the TURN key API token)
// to mint short-lived credentials. That secret must never be in the public website,
// so this tiny Worker holds it and hands out credentials that expire in 6 hours.
//
// Setup (Cloudflare dashboard → Workers & Pages → this Worker → Settings →
// Variables and Secrets), add:
//   TURN_KEY_ID         (Text)    – the TURN key ID
//   TURN_KEY_API_TOKEN  (Secret)  – the TURN key API token
//
// Cloudflare TURN: first 1,000 GB per month free.

const ALLOWED_ORIGINS = [
  'https://lukijarina-art.github.io',
  'http://127.0.0.1:8642',
  'http://localhost:8642',
];
const TTL_SECONDS = 6 * 60 * 60;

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
    if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) {
      return new Response('TURN key not configured', { status: 500, headers });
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
    // Browsers block port 53, which would only slow down connecting – drop those URLs.
    const iceServers = [].concat(data.iceServers || [])
      .map((s) => ({ ...s, urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)) }))
      .filter((s) => s.urls.length);

    return Response.json({ iceServers }, { headers });
  },
};
