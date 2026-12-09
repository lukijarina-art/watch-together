// Servers that help two browsers find each other.
//
// STUN is enough when a direct connection is possible. When a network blocks it
// (mobile data, some routers, many ISPs), a TURN server relays the video instead.
//
// HOW TO ADD TURN (free account at https://www.metered.ca):
//   1. In the Metered dashboard open "TURN Server" and copy the iceServers array.
//   2. Replace everything between the [ and ] below with it.
//   3. Save (on GitHub: "Commit changes"). The website updates within a minute.
//
// Note: TURN usernames/passwords in a website are always visible to its visitors.
// That's normal for TURN; the worst case is someone using up your free quota.

window.SPOLU_ICE = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];
