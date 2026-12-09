// Servers that help two browsers find each other.
//
// STUN is enough when a direct connection is possible. When a network blocks it
// (mobile data, some routers, many ISPs), a TURN server relays the video instead.
// TURN is only used as a fallback – a direct connection is always preferred.
//
// TURN provider: Metered (dashboard.metered.ca → TURN Server → Credentials).
//
// ▶ Paste the credential's PASSWORD between the quotes on the next line:
const TURN_PASSWORD = '68p34s6jl3/fDhoQ';

const TURN_USERNAME = '93f1de693c32c314e7039cc7';

// Cloudflare TURN (1,000 GB/month free) via our Worker – see worker/turn-worker.js.
// When set, the app asks this URL for short-lived TURN credentials and uses them
// instead of the Metered TURN servers below (those stay as a fallback).
window.SPOLU_TURN_URL = 'https://watch-together-turn.luki-jarina.workers.dev/';

// Note: TURN usernames/passwords in a website are always visible to its visitors.
// That's normal for TURN; the worst case is someone using up your free quota.

window.SPOLU_ICE = [
  { urls: 'stun:stun.relay.metered.ca:80' },
  { urls: 'stun:stun.l.google.com:19302' },
  ...(TURN_PASSWORD && TURN_PASSWORD !== 'PASTE_PASSWORD_HERE'
    ? [
        'turn:global.relay.metered.ca:80',
        'turn:global.relay.metered.ca:80?transport=tcp',
        'turn:global.relay.metered.ca:443',
        'turns:global.relay.metered.ca:443?transport=tcp',
      ].map((urls) => ({ urls, username: TURN_USERNAME, credential: TURN_PASSWORD }))
    : []),
];
