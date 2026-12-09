/* Spolu Kino — spoločné pozeranie na diaľku cez WebRTC (peer-to-peer).
 *
 * Dáta (chat, synchronizácia) idú cez DataChannel, obraz a zvuk cez MediaConnection.
 * PeerJS používame len na "zoznámenie" dvoch prehliadačov (signaling);
 * samotný film tečie priamo medzi vami, nie cez žiadny server.
 *
 * Bezpečnosť: odkaz na izbu obsahuje tajný kľúč za # (ten nikdy neodchádza na server).
 * Obe strany si ho navzájom overia (HMAC výzva–odpoveď) skôr, než prijmú čokoľvek iné.
 */

const PREFIX = 'spolukino-v1-';

// STUN pomôže nájsť cestu cez router. Ak sa nedokážete spojiť (prísny NAT / mobilná sieť),
// doplňte vlastný TURN server do window.SPOLU_ICE (pozri README).
const ICE_SERVERS = window.SPOLU_ICE || [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const BITRATE = { main: 8_000_000, cam: 900_000 }; // bps
const SYNC_TOLERANCE = 0.35;   // s – väčší rozdiel pri pravidelnej kontrole sa dorovná
const VERIFY_TIMEOUT = 10_000; // ms – neovereného návštevníka odpojíme
const HEARTBEAT = 3_000;       // ms
const DEAD_AFTER = 12_000;     // ms bez správy = partner je preč
const REACTIONS = new Set(['❤️', '😂', '😮', '😢', '🔥', '👏']);

const $ = (s) => document.querySelector(s);
const el = {
  lobby: $('#lobby'), room: $('#room'),
  createBtn: $('#createBtn'), joinForm: $('#joinForm'), joinCode: $('#joinCode'), lobbyError: $('#lobbyError'),
  roomCodeLabel: $('#roomCodeLabel'), copyLinkBtn: $('#copyLinkBtn'),
  statusDot: $('#statusDot'), statusText: $('#statusText'), rttText: $('#rttText'),
  stage: $('#stage'), placeholder: $('#placeholder'), placeholderText: $('#placeholderText'),
  remoteMain: $('#remoteMain'), localFile: $('#localFile'),
  sharingBadge: $('#sharingBadge'), localScreen: $('#localScreen'),
  unmuteOverlay: $('#unmuteOverlay'),
  remoteCam: $('#remoteCam'), localCam: $('#localCam'),
  reactionLayer: $('#reactionLayer'),
  shareScreenBtn: $('#shareScreenBtn'),
  streamFileBtn: $('#streamFileBtn'), streamFileInput: $('#streamFileInput'),
  syncFileBtn: $('#syncFileBtn'), syncFileInput: $('#syncFileInput'),
  stopBtn: $('#stopBtn'),
  callBtn: $('#callBtn'), micBtn: $('#micBtn'), camBtn: $('#camBtn'),
  volume: $('#volume'), fsBtn: $('#fsBtn'),
  chatLog: $('#chatLog'), chatForm: $('#chatForm'), chatInput: $('#chatInput'), chatSend: $('#chatSend'),
  toast: $('#toast'),
};

const state = {
  peer: null,
  conn: null,            // overené spojenie s partnerom
  isHost: false,
  roomCode: null,
  key: null,             // tajný kľúč izby (base64url)
  everConnected: false,
  mode: null,            // null | 'screen' | 'stream' | 'sync'
  modeGen: 0,            // zvyšuje sa pri každej zmene režimu (ruší staré asynchrónne kroky)
  localStreams: {},      // kind -> MediaStream, ktoré posielam ('main' | 'cam')
  outCalls: {},          // kind -> MediaConnection (odchádzajúce)
  inCalls: {},           // kind -> MediaConnection (prichádzajúce)
  pendingCalls: [],      // hovory, ktoré prišli tesne pred dokončením overenia
  remoteMode: null,      // čo práve posiela partner: 'screen' | 'stream' | null
  expect: { play: 0, pause: 0, seeked: 0 }, // udalosti, ktoré sme vyvolali my (nie používateľ)
  lastLocalAction: 0,
  oneWay: 0,             // odhad oneskorenia jedným smerom (s)
  lastSeen: 0,
  syncTimer: null,
  statsTimer: null,
  heartbeatTimer: null,
  reconnectTimer: null,
};

/* ================= pomocníci ================= */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const isStr = (x, max) => typeof x === 'string' && x.length <= max;

function randomCode() {
  const a = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => a[b % a.length]).join('');
}

function b64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const randomB64 = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));

async function hmac(data) {
  const key = await crypto.subtle.importKey('raw', fromB64url(state.key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
}

function inviteLink() {
  return `${location.origin}${location.pathname}?room=${state.roomCode}#k=${state.key}`;
}

function toast(text, ms = 2600) {
  el.toast.textContent = text;
  el.toast.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (el.toast.hidden = true), ms);
}

function setStatus(text, kind = 'wait') {
  el.statusText.textContent = text;
  el.statusDot.className = 'dot' + (kind === 'ok' ? ' ok' : kind === 'bad' ? ' bad' : '');
}

function send(msg) {
  if (state.conn && state.conn.open) state.conn.send(msg);
}

function connected() {
  return !!(state.conn && state.conn.open);
}

function setControlsEnabled(on) {
  el.shareScreenBtn.disabled = !on;
  el.callBtn.disabled = !on;
  el.chatInput.disabled = !on;
  el.chatSend.disabled = !on;
  for (const [label, input] of [[el.streamFileBtn, el.streamFileInput], [el.syncFileBtn, el.syncFileInput]]) {
    input.disabled = !on;
    label.classList.toggle('is-disabled', !on);
  }
}

/** Kontrola tvaru prichádzajúcich správ – nič nedôverujeme naslepo. */
function validMsg(m) {
  if (!m || typeof m !== 'object' || typeof m.type !== 'string') return false;
  switch (m.type) {
    case 'hello': return isStr(m.nonce, 64);
    case 'proof': return isStr(m.mac, 128);
    case 'ping': return true;
    case 'chat': return isStr(m.text, 2000) && m.text.length > 0;
    case 'reaction': return REACTIONS.has(m.r);
    case 'mode': return ['screen', 'stream', 'sync'].includes(m.mode) && (m.name === undefined || isStr(m.name, 300));
    case 'ended': return m.kind === 'main' || m.kind === 'cam';
    case 'control': return m.action === 'toggle' || (m.action === 'seek' && isNum(m.by) && Math.abs(m.by) <= 600);
    case 'sync-ready': return isStr(m.name, 300) && (m.duration === null || isNum(m.duration));
    case 'sync-request':
    case 'sync-stop': return true;
    case 'sync':
    case 'sync-tick': return isNum(m.t) && m.t >= 0 && typeof m.playing === 'boolean';
    default: return false;
  }
}

/** Vyššia kvalita zvuku: stereo Opus, 256 kb/s, bez DTX (ticho sa neorezáva). */
function hqAudio(sdp) {
  const m = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
  if (!m) return sdp;
  const pt = m[1];
  return sdp.replace(new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`), (_line, params) => {
    const kept = params.split(';').filter((p) => p && !/^(stereo|sprop-stereo|maxaveragebitrate|usedtx)=/.test(p));
    return `a=fmtp:${pt} ` + kept.concat(['stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=256000', 'usedtx=0']).join(';');
  });
}

/** Počká, kým PeerJS vytvorí RTCPeerConnection, a nastaví bitrate odosielania. */
function tuneCall(call, kind) {
  const apply = async (pc) => {
    for (const sender of pc.getSenders()) {
      if (!sender.track) continue;
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      if (sender.track.kind === 'video') {
        params.encodings[0].maxBitrate = BITRATE[kind];
        if (kind === 'main') params.encodings[0].maxFramerate = 30;
        params.degradationPreference = kind === 'main' ? 'maintain-framerate' : 'balanced';
      } else {
        params.encodings[0].maxBitrate = kind === 'main' ? 256_000 : 64_000;
      }
      try { await sender.setParameters(params); } catch (e) { console.warn('setParameters', e); }
    }
  };
  let tries = 0;
  const wait = () => {
    const pc = call.peerConnection;
    if (pc) {
      if (pc.connectionState === 'connected') apply(pc);
      pc.addEventListener('connectionstatechange', () => {
        if (pc.connectionState === 'connected') apply(pc);
      });
    } else if (tries++ < 50) setTimeout(wait, 100);
  };
  wait();
}

/* ---------- autoplay: jedno tlačidlo spustí všetko, čo má hrať ---------- */

let wantLocalPlay = false;

function showUnmute() {
  el.unmuteOverlay.hidden = false;
}
el.unmuteOverlay.addEventListener('click', () => {
  for (const v of [el.remoteMain, el.remoteCam]) if (v.srcObject) v.play().catch(() => {});
  if (wantLocalPlay && el.localFile.src && el.localFile.paused) {
    markExpected('play');
    el.localFile.play().catch(() => {});
  }
  wantLocalPlay = false;
  el.unmuteOverlay.hidden = true;
});

async function playSafely(video) {
  try {
    await video.play();
  } catch (e) {
    if (e.name === 'NotAllowedError') showUnmute(); // AbortError = len prepnutý zdroj, nevadí
  }
}

/* ================= javisko ================= */

function updateStage() {
  const showLocalFile = (state.mode === 'stream' || state.mode === 'sync') && !!el.localFile.src;
  const showSharing = state.mode === 'screen';
  const showRemote = !!el.remoteMain.srcObject && !!state.remoteMode && !showLocalFile && !showSharing;

  el.remoteMain.hidden = !showRemote;
  el.localFile.hidden = !showLocalFile;
  el.sharingBadge.hidden = !showSharing;
  el.placeholder.hidden = showRemote || showLocalFile || showSharing;
  el.stopBtn.hidden = !state.mode;

  if (!connected()) {
    el.placeholderText.textContent = state.isHost
      ? 'Send your partner the invite link (“Copy invite link” button) and wait for them to join.'
      : 'Joining the room…';
  } else {
    el.placeholderText.textContent = 'Choose what to watch: share your screen, play a file, or use sync mode.';
  }
}

/* ================= posielanie médií ================= */

function sendStream(kind, stream) {
  state.localStreams[kind] = stream;
  if (!connected()) return;
  state.outCalls[kind]?.close();
  const call = state.peer.call(state.conn.peer, stream, {
    metadata: { kind, mode: kind === 'main' ? state.mode : 'cam' },
    sdpTransform: hqAudio,
  });
  state.outCalls[kind] = call;
  tuneCall(call, kind);
}

function stopSending(kind) {
  state.outCalls[kind]?.close();
  delete state.outCalls[kind];
  delete state.localStreams[kind];
  send({ type: 'ended', kind });
}

/* ---------- režim 1: zdieľanie obrazovky / karty ---------- */

async function startScreenShare() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    toast('This browser can’t share the screen. Try Chrome or Edge on a computer.', 4000);
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 60 }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: {
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        channelCount: 2, sampleRate: 48000,
        suppressLocalAudioPlayback: false,
      },
      systemAudio: 'include',
      surfaceSwitching: 'include',
      preferCurrentTab: false,
    });
  } catch (e) {
    if (e.name !== 'NotAllowedError') toast('Sharing failed: ' + e.message, 4000);
    return;
  }

  stopMain(); // vypni predchádzajúci režim
  const gen = ++state.modeGen;
  state.mode = 'screen';

  const [v] = stream.getVideoTracks();
  if (v) {
    v.contentHint = 'motion';
    v.addEventListener('ended', () => { if (state.modeGen === gen) stopMain(); });
  }
  const audio = stream.getAudioTracks()[0];
  if (audio) audio.contentHint = 'music';
  else toast('⚠️ Sharing without sound. When picking, tick “Share tab audio / system audio”.', 6000);

  el.localScreen.srcObject = stream;
  el.localScreen.play().catch(() => {});
  sendStream('main', stream);
  send({ type: 'mode', mode: 'screen' });
  addSys('You are sharing your screen.');
  updateStage();
}

/* ---------- režim 2: stream súboru ---------- */

function loadFile(file) {
  const v = el.localFile;
  if (v.src) URL.revokeObjectURL(v.src);
  v.src = URL.createObjectURL(file);
  v.muted = false;
  v.volume = +el.volume.value;
  return v;
}

/** Počká, kým sa video načíta (alebo zlyhá). Vráti false pri chybe formátu. */
function waitLoaded(v) {
  return new Promise((resolve) => {
    if (v.readyState >= 2) return resolve(true);
    const ok = () => { cleanup(); resolve(true); };
    const bad = () => { cleanup(); resolve(false); };
    const cleanup = () => { v.removeEventListener('loadeddata', ok); v.removeEventListener('error', bad); };
    v.addEventListener('loadeddata', ok);
    v.addEventListener('error', bad);
  });
}

async function startFileStream(file) {
  stopMain();
  const gen = ++state.modeGen;
  state.mode = 'stream';
  const v = loadFile(file);
  updateStage();

  playSafely(v);
  if (!(await waitLoaded(v))) {
    if (gen === state.modeGen) {
      toast('The browser can’t play this format. Try MP4 (H.264) or WebM.', 5000);
      stopMain();
    }
    return;
  }
  if (gen !== state.modeGen) return;

  const stream = v.captureStream ? v.captureStream() : v.mozCaptureStream();
  // tracky sa objavujú postupne – počkaj na obraz aj zvuk (max 3 s)
  for (let i = 0; i < 30; i++) {
    if (stream.getVideoTracks().length && stream.getAudioTracks().length) break;
    await sleep(100);
    if (gen !== state.modeGen) return;
  }
  const prepare = () => {
    stream.getVideoTracks().forEach((t) => (t.contentHint = 'motion'));
    stream.getAudioTracks().forEach((t) => (t.contentHint = 'music'));
  };
  prepare();
  sendStream('main', stream);
  send({ type: 'mode', mode: 'stream', name: file.name.slice(0, 300) });
  // ak zvuk pribudne neskôr, pošli stream znova (PeerJS nevie meniť tracky za behu)
  stream.addEventListener('addtrack', () => {
    if (gen !== state.modeGen) return;
    prepare();
    sendStream('main', stream);
  });

  addSys(`Playing “${file.name}”. Your partner sees it as a stream.`);
}

/* ---------- režim 3: synchronizované prehrávanie ---------- */

function markExpected(ev) {
  state.expect[ev] = Date.now() + 1500;
}

function startSync(file) {
  if (state.mode !== 'sync') stopMain();
  const gen = ++state.modeGen;
  state.mode = 'sync';
  const v = loadFile(file);
  markExpected('pause');
  v.pause();
  updateStage();
  const name = file.name.slice(0, 300);
  send({ type: 'sync-ready', name, duration: null });
  waitLoaded(v).then((ok) => {
    if (gen !== state.modeGen) return;
    if (!ok) { toast('The browser can’t play this format. Try MP4 (H.264) or WebM.', 5000); return; }
    send({ type: 'sync-ready', name, duration: isNum(v.duration) ? v.duration : null });
    send({ type: 'sync-request' }); // pripoj sa k tomu, kde je partner
  });
  addSys(`Sync mode: “${file.name}” loaded. Your partner needs the same file.`);

  clearInterval(state.syncTimer);
  // hostiteľ pravidelne posiela svoj čas, aby sa drobné rozdiely dorovnali
  state.syncTimer = setInterval(() => {
    if (state.isHost && state.mode === 'sync' && v.src && v.readyState >= 1) {
      send({ type: 'sync-tick', t: v.currentTime, playing: !v.paused });
    }
  }, 2000);
}

function onLocalFileEvent(ev) {
  if (state.mode !== 'sync') return;
  if (Date.now() < state.expect[ev]) { state.expect[ev] = 0; return; } // to sme spustili my
  state.lastLocalAction = Date.now();
  const v = el.localFile;
  send({ type: 'sync', t: v.currentTime, playing: !v.paused });
}
for (const ev of ['play', 'pause', 'seeked']) {
  el.localFile.addEventListener(ev, () => onLocalFileEvent(ev));
}

function applySync({ t, playing }, hard) {
  const v = el.localFile;
  if (state.mode !== 'sync' || !v.src || v.readyState < 1) return;
  // pravidelná kontrola neprebije čerstvú akciu používateľa (správa môže byť ešte na ceste)
  if (!hard && Date.now() - state.lastLocalAction < 2500) return;
  const target = playing ? t + state.oneWay : t; // kompenzácia oneskorenia siete
  const diff = Math.abs(v.currentTime - target);
  if (diff > (hard ? 0.15 : SYNC_TOLERANCE)) {
    markExpected('seeked');
    v.currentTime = Math.min(target, v.duration || target);
  }
  if (playing && v.paused) {
    markExpected('play');
    v.play().catch((e) => {
      state.expect.play = 0;
      if (e.name === 'NotAllowedError') { wantLocalPlay = true; showUnmute(); }
    });
  }
  if (!playing && !v.paused) {
    markExpected('pause');
    v.pause();
  }
}

/* ---------- zastavenie ---------- */

function stopMain() {
  const prev = state.mode;
  state.modeGen++;
  if (!prev) return;
  state.mode = null;
  clearInterval(state.syncTimer);

  if (prev === 'screen') {
    state.localStreams.main?.getTracks().forEach((t) => t.stop());
    el.localScreen.srcObject = null;
  }
  if (prev === 'stream' || prev === 'sync') {
    const v = el.localFile;
    v.pause();
    if (v.src) URL.revokeObjectURL(v.src);
    v.removeAttribute('src');
    v.load();
  }
  if (prev !== 'sync') stopSending('main');
  else send({ type: 'sync-stop' });
  updateStage();
}

/* ================= hovor (kamera + mikrofón) ================= */

async function toggleCall() {
  if (state.localStreams.cam) {
    state.localStreams.cam.getTracks().forEach((t) => t.stop());
    stopSending('cam');
    el.localCam.srcObject = null;
    el.localCam.hidden = true;
    el.micBtn.hidden = el.camBtn.hidden = true;
    el.callBtn.classList.remove('active');
    el.callBtn.textContent = '📞 Call';
    return;
  }
  let stream;
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio, video: { width: 640, height: 480, frameRate: 24 } });
  } catch {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio });
      toast('Camera not available – microphone only.');
    } catch (e) {
      toast('Could not turn on the microphone: ' + e.message, 4000);
      return;
    }
  }
  el.localCam.srcObject = stream;
  el.localCam.hidden = stream.getVideoTracks().length === 0;
  el.localCam.play().catch(() => {});
  el.micBtn.hidden = false;
  el.camBtn.hidden = stream.getVideoTracks().length === 0;
  el.micBtn.classList.remove('off');
  el.camBtn.classList.remove('off');
  el.callBtn.classList.add('active');
  el.callBtn.textContent = '📞 End call';
  sendStream('cam', stream);
  toast('Tip: with headphones your partner won’t hear the movie echo.', 4000);
}

function toggleTrack(kind, btn) {
  const s = state.localStreams.cam;
  if (!s) return;
  const tracks = kind === 'audio' ? s.getAudioTracks() : s.getVideoTracks();
  const on = !tracks[0]?.enabled;
  tracks.forEach((t) => (t.enabled = on));
  btn.classList.toggle('off', !on);
  if (kind === 'video') el.localCam.hidden = !on;
}

/* ================= prichádzajúce médiá ================= */

function handleIncomingCall(call) {
  const kind = call.metadata?.kind;
  if (kind !== 'main' && kind !== 'cam') return call.close();
  if (state.conn && call.peer === state.conn.peer) return acceptCall(call);
  // overenie ešte beží? hovor chvíľu podržíme, inak ho odmietneme
  state.pendingCalls.push(call);
  setTimeout(() => {
    const i = state.pendingCalls.indexOf(call);
    if (i >= 0) { state.pendingCalls.splice(i, 1); call.close(); }
  }, VERIFY_TIMEOUT);
}

function acceptCall(call) {
  const kind = call.metadata.kind;
  state.inCalls[kind]?.close();
  state.inCalls[kind] = call;
  call.answer(undefined, { sdpTransform: hqAudio });

  call.on('stream', (stream) => {
    if (state.inCalls[kind] !== call) return;
    if (kind === 'main') {
      state.remoteMode = call.metadata.mode === 'stream' ? 'stream' : 'screen';
      el.remoteMain.srcObject = stream;
      el.remoteMain.volume = +el.volume.value;
      updateStage();
      playSafely(el.remoteMain);
    } else {
      el.remoteCam.srcObject = stream;
      el.remoteCam.hidden = stream.getVideoTracks().length === 0;
      playSafely(el.remoteCam);
    }
  });
  // neskoro zatvorený starý hovor nesmie zmazať nový
  call.on('close', () => { if (state.inCalls[kind] === call) clearRemote(kind); });
}

function clearRemote(kind) {
  const call = state.inCalls[kind];
  delete state.inCalls[kind];
  call?.close();
  if (kind === 'main') {
    el.remoteMain.srcObject = null;
    state.remoteMode = null;
    updateStage();
  } else {
    el.remoteCam.srcObject = null;
    el.remoteCam.hidden = true;
  }
}

/* ================= dátový kanál + overenie partnera ================= */

function setupConn(conn) {
  const ctx = { nonce: randomB64(16), verified: false };
  const myRole = state.isHost ? 'H' : 'G';
  const theirRole = state.isHost ? 'G' : 'H';

  const verifyTimer = setTimeout(() => {
    if (ctx.verified) return;
    const wasOpen = conn.open;
    conn.close();
    // PeerJS neposiela 'close' pre spojenie, ktoré sa nikdy neotvorilo – ošetríme to sami
    if (!wasOpen) onConnFailed();
  }, VERIFY_TIMEOUT);

  conn.on('open', () => conn.send({ type: 'hello', nonce: ctx.nonce }));

  conn.on('data', async (msg) => {
    if (!validMsg(msg)) return;
    if (!ctx.verified) {
      if (msg.type === 'hello') {
        // dokážem, že poznám kľúč (s mojou rolou, aby sa odpoveď nedala "odraziť" späť)
        conn.send({ type: 'proof', mac: await hmac(`${msg.nonce}|${myRole}`) });
      } else if (msg.type === 'proof') {
        const expected = await hmac(`${ctx.nonce}|${theirRole}`);
        if (msg.mac === expected) {
          ctx.verified = true;
          clearTimeout(verifyTimer);
          onVerified(conn);
        } else {
          conn.close();
          if (!state.isHost && !state.everConnected) {
            state.peer.destroy();
            showLobbyError('This invite link is not valid. Ask your partner to send it again.');
          }
        }
      }
      return;
    }
    if (conn !== state.conn) return;
    state.lastSeen = Date.now();
    onData(msg);
  });

  conn.on('close', () => {
    clearTimeout(verifyTimer);
    if (state.conn === conn) onPartnerLost();
    else if (!state.isHost && !connected()) scheduleReconnect();
  });
  conn.on('error', (e) => console.warn('conn error', e));
}

function onVerified(conn) {
  const old = state.conn;
  state.conn = conn;
  state.lastSeen = Date.now();
  state.everConnected = true;
  failedAttempts = 0;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;

  if (old && old !== conn) {
    // partner sa vrátil (napr. obnovil stránku) – staré spojenie zahoď
    clearRemote('main');
    clearRemote('cam');
    old.close();
  }

  setStatus('Connected ❤', 'ok');
  setControlsEnabled(true);
  addSys('Your partner is here. Enjoy the show!');
  updateStage();

  // hovory, ktoré prišli počas overovania
  const pending = state.pendingCalls;
  state.pendingCalls = [];
  for (const call of pending) (call.peer === conn.peer ? acceptCall(call) : call.close());

  // ak už niečo zdieľam, pošli to partnerovi
  for (const [kind, stream] of Object.entries(state.localStreams)) sendStream(kind, stream);
  if (state.mode) send({ type: 'mode', mode: state.mode });
  if (state.mode === 'sync') send({ type: 'sync-ready', name: 'movie', duration: null });

  startStats();
  startHeartbeat();
}

function onPartnerLost() {
  if (!state.conn) return;
  const conn = state.conn;
  state.conn = null;
  setStatus('Partner disconnected', 'bad');
  addSys('Your partner disconnected.');
  setControlsEnabled(false);
  clearRemote('main');
  clearRemote('cam');
  for (const c of Object.values(state.outCalls)) c.close();
  state.outCalls = {};
  clearInterval(state.statsTimer);
  clearInterval(state.heartbeatTimer);
  el.rttText.textContent = '';
  updateStage();
  conn.close();
  if (!state.isHost) scheduleReconnect();
}

function startHeartbeat() {
  clearInterval(state.heartbeatTimer);
  state.heartbeatTimer = setInterval(() => {
    if (!state.conn) return;
    send({ type: 'ping' });
    if (Date.now() - state.lastSeen > DEAD_AFTER) onPartnerLost();
  }, HEARTBEAT);
}

function onData(msg) {
  switch (msg.type) {
    case 'ping': break;
    case 'chat': addMsg(msg.text, false); break;
    case 'reaction': showReaction(msg.r); break;
    case 'mode':
      if (msg.mode === 'screen') addSys('Your partner is sharing their screen.');
      if (msg.mode === 'stream') addSys(`Your partner is playing “${msg.name || 'a video'}”.`);
      if (msg.mode === 'sync') addSys('Your partner turned on sync mode.');
      break;
    case 'ended':
      clearRemote(msg.kind);
      if (msg.kind === 'main') addSys('Your partner stopped sharing.');
      break;
    case 'control': {
      // partner ovláda môj stream súboru
      if (state.mode !== 'stream') break;
      const v = el.localFile;
      if (msg.action === 'toggle') v.paused ? playSafely(v) : v.pause();
      if (msg.action === 'seek' && isNum(v.duration)) v.currentTime = Math.max(0, Math.min(v.duration, v.currentTime + msg.by));
      break;
    }
    case 'sync-ready':
      if (msg.duration !== null) {
        const mine = el.localFile.duration;
        if (state.mode === 'sync' && isNum(mine) && Math.abs(mine - msg.duration) > 2) {
          addSys(`⚠️ Your file has a different length than your partner’s (“${msg.name}”). It may not be the same version.`);
        }
      } else if (state.mode !== 'sync') {
        addSys(`Your partner wants to watch “${msg.name}” in sync mode. Click “🔗 Sync mode” and pick the same file.`);
      }
      break;
    case 'sync-request':
      if (state.mode === 'sync' && el.localFile.src && el.localFile.readyState >= 1) {
        const v = el.localFile;
        send({ type: 'sync', t: v.currentTime, playing: !v.paused });
      }
      break;
    case 'sync': applySync(msg, true); break;
    case 'sync-tick': applySync(msg, false); break;
    case 'sync-stop': addSys('Your partner ended sync mode.'); break;
  }
}

/* ================= štatistiky spojenia ================= */

function startStats() {
  clearInterval(state.statsTimer);
  state.statsTimer = setInterval(async () => {
    const call = state.inCalls.main || state.outCalls.main || state.inCalls.cam || state.outCalls.cam;
    const pc = call?.peerConnection || state.conn?.peerConnection;
    if (!pc) return;
    try {
      const stats = await pc.getStats();
      let rtt = null, relay = false;
      stats.forEach((r) => {
        if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated && r.currentRoundTripTime != null) {
          rtt = r.currentRoundTripTime;
          const local = stats.get(r.localCandidateId);
          if (local?.candidateType === 'relay') relay = true;
        }
      });
      if (rtt != null) {
        state.oneWay = Math.min(rtt / 2, 1);
        el.rttText.textContent = `· delay ~${Math.round(state.oneWay * 1000)} ms${relay ? ' (via TURN)' : ''}`;
      }
    } catch { /* ignore */ }
  }, 2000);
}

/* ================= chat a reakcie ================= */

function addMsg(text, mine) {
  const d = document.createElement('div');
  d.className = 'msg' + (mine ? ' me' : '');
  d.textContent = text;
  el.chatLog.appendChild(d);
  el.chatLog.scrollTop = el.chatLog.scrollHeight;
}
function addSys(text) {
  const d = document.createElement('div');
  d.className = 'msg sys';
  d.textContent = text;
  el.chatLog.appendChild(d);
  el.chatLog.scrollTop = el.chatLog.scrollHeight;
}
function showReaction(r) {
  if (el.reactionLayer.childElementCount > 30) return;
  const s = document.createElement('span');
  s.textContent = r;
  s.style.left = 10 + Math.random() * 80 + '%';
  el.reactionLayer.appendChild(s);
  setTimeout(() => s.remove(), 2700);
}

el.chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = el.chatInput.value.trim().slice(0, 2000);
  if (!text || !connected()) return;
  send({ type: 'chat', text });
  addMsg(text, true);
  el.chatInput.value = '';
});
document.querySelectorAll('.reactions button').forEach((b) =>
  b.addEventListener('click', () => {
    showReaction(b.dataset.r);
    send({ type: 'reaction', r: b.dataset.r });
  })
);

/* ================= pripojenie / izba ================= */

/**
 * Zoznam STUN/TURN serverov. Ak je nastavený Cloudflare Worker (SPOLU_TURN_URL v ice.js),
 * vypýta si od neho krátkodobé TURN údaje (Cloudflare: 1 000 GB/mesiac zadarmo).
 * Keď Worker nie je dostupný, použije sa zoznam z ice.js.
 */
async function loadIceServers() {
  const url = window.SPOLU_TURN_URL;
  if (!url) return ICE_SERVERS;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
    clearTimeout(timer);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const { iceServers } = await res.json();
    if (!Array.isArray(iceServers) || !iceServers.some((s) => s.credential)) throw new Error('no TURN servers');
    // Cloudflare TURN + len STUN z ice.js (záložný TURN by zbytočne míňal svoju malú kvótu)
    state.turnProvider = 'cloudflare';
    return [...iceServers, ...ICE_SERVERS.filter((s) => !s.credential)];
  } catch (e) {
    console.warn('Cloudflare TURN unavailable, using ice.js servers:', e);
    return ICE_SERVERS;
  }
}
const iceServersReady = loadIceServers();

async function makePeer(id) {
  const iceServers = await iceServersReady;
  return new Peer(id, { debug: 1, config: { iceServers } });
}

function enterRoom() {
  el.roomCodeLabel.textContent = state.roomCode;
  el.lobby.hidden = true;
  el.room.hidden = false;
  history.replaceState(null, '', `${location.pathname}?room=${state.roomCode}#k=${state.key}`);
  updateStage();
}

function showLobbyError(text) {
  el.room.hidden = true;
  el.lobby.hidden = false;
  el.lobbyError.textContent = text;
  el.lobbyError.hidden = false;
  el.createBtn.disabled = false;
}

function watchPeer(peer) {
  peer.on('call', handleIncomingCall);
  peer.on('disconnected', () => { if (!peer.destroyed) peer.reconnect(); });
}

async function createRoom() {
  el.createBtn.disabled = true;
  state.isHost = true;
  state.roomCode = randomCode();
  state.key = randomB64(16); // 128 bitov
  const peer = await makePeer(PREFIX + state.roomCode);
  state.peer = peer;
  watchPeer(peer);
  peer.on('open', () => {
    enterRoom();
    setStatus('Waiting for your partner…');
    addSys('The room is ready. Send your partner the invite link.');
  });
  peer.on('connection', setupConn);
  peer.on('error', (e) => {
    console.error(e);
    if (e.type === 'unavailable-id') { peer.destroy(); createRoom(); return; }
    if (e.type === 'network' || e.type === 'server-error') setStatus('Network problem', 'bad');
    else if (e.type !== 'peer-unavailable') toast('Error: ' + e.type);
  });
}

/** Prijme celý odkaz (…?room=abc#k=xyz) alebo len kód, ak kľúč už je v adrese stránky. */
function parseInvite(text) {
  text = text.trim();
  let room = null, key = null;
  try {
    const u = new URL(text);
    room = u.searchParams.get('room');
    key = new URLSearchParams(u.hash.slice(1)).get('k');
  } catch {
    room = text.toLowerCase();
  }
  if (!key) {
    const here = new URLSearchParams(location.search).get('room');
    if (here === room) key = new URLSearchParams(location.hash.slice(1)).get('k');
  }
  if (!room || !/^[a-z0-9]{4,12}$/.test(room)) return null;
  if (!key || !/^[A-Za-z0-9_-]{16,64}$/.test(key)) return { room, key: null };
  return { room, key };
}

async function joinRoom(text) {
  const inv = parseInvite(text);
  el.lobbyError.hidden = true;
  if (!inv) return showLobbyError('Invalid room link.');
  if (!inv.key) return showLobbyError('Paste the full invite link your partner sent you (it contains a secret key).');
  state.isHost = false;
  state.roomCode = inv.room;
  state.key = inv.key;
  const peer = await makePeer();
  state.peer = peer;
  watchPeer(peer);
  peer.on('open', () => {
    enterRoom();
    setStatus('Connecting…');
    setupConn(peer.connect(PREFIX + state.roomCode, { reliable: true }));
  });
  peer.on('error', (e) => {
    console.error(e);
    if (e.type === 'peer-unavailable') {
      if (state.everConnected) { scheduleReconnect(); return; }
      showLobbyError('This room doesn’t exist or the host has closed it.');
      peer.destroy();
    } else if (e.type === 'network' || e.type === 'server-error') setStatus('Network problem', 'bad');
    else toast('Error: ' + e.type);
  });
}

let failedAttempts = 0;
function onConnFailed() {
  if (state.isHost || connected()) return;
  failedAttempts++;
  if (failedAttempts === 1) {
    addSys('Can’t reach your partner directly yet – still trying…');
  }
  if (failedAttempts === 3) {
    addSys('⚠️ A direct connection isn’t working. This often happens on mobile data or strict networks. ' +
      'Try switching both devices to Wi-Fi. If it still fails, the app needs a TURN server (see README).');
  }
  scheduleReconnect();
}

function scheduleReconnect() {
  if (state.isHost || connected() || state.reconnectTimer || !state.peer || state.peer.destroyed) return;
  setStatus(state.everConnected ? 'Trying to reconnect…' : `Connecting… (attempt ${failedAttempts + 1})`);
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (connected() || state.peer.destroyed) return;
    // ak sa nepodarí, setupConn ho do 10 s zavrie a 'close' naplánuje ďalší pokus
    setupConn(state.peer.connect(PREFIX + state.roomCode, { reliable: true }));
  }, 3000);
}

/* ================= UI udalosti ================= */

el.createBtn.addEventListener('click', createRoom);
el.joinForm.addEventListener('submit', (e) => { e.preventDefault(); joinRoom(el.joinCode.value); });

el.copyLinkBtn.addEventListener('click', async () => {
  const url = inviteLink();
  try { await navigator.clipboard.writeText(url); toast('Link copied – send it to your partner 💌'); }
  catch { prompt('Copy this link:', url); }
});

el.shareScreenBtn.addEventListener('click', startScreenShare);
el.streamFileInput.addEventListener('change', () => {
  const f = el.streamFileInput.files[0];
  if (f) startFileStream(f);
  el.streamFileInput.value = '';
});
el.syncFileInput.addEventListener('change', () => {
  const f = el.syncFileInput.files[0];
  if (f) startSync(f);
  el.syncFileInput.value = '';
});
el.stopBtn.addEventListener('click', stopMain);

el.callBtn.addEventListener('click', toggleCall);
el.micBtn.addEventListener('click', () => toggleTrack('audio', el.micBtn));
el.camBtn.addEventListener('click', () => toggleTrack('video', el.camBtn));

el.volume.addEventListener('input', () => {
  el.remoteMain.volume = +el.volume.value;
  el.localFile.volume = +el.volume.value;
});

el.fsBtn.addEventListener('click', () => {
  if (document.fullscreenElement) return void document.exitFullscreen();
  if (el.stage.requestFullscreen) return void el.stage.requestFullscreen().catch(() => {});
  // iPhone nevie celú obrazovku pre <div>, len pre samotné video
  const v = [el.localFile, el.remoteMain].find((x) => !x.hidden);
  v?.webkitEnterFullscreen?.();
});

// klik = pauza/play partnerovho streamu, dvojklik = celá obrazovka (bez dvojitého prepnutia)
let clickTimer = null;
el.remoteMain.addEventListener('click', () => {
  if (state.remoteMode !== 'stream') return;
  clearTimeout(clickTimer);
  clickTimer = setTimeout(() => send({ type: 'control', action: 'toggle' }), 250);
});
el.stage.addEventListener('dblclick', (e) => {
  if (e.target === el.localFile) return; // natívne ovládanie videa má vlastný dvojklik
  clearTimeout(clickTimer);
  el.fsBtn.click();
});

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return;
  if (e.key === 'f') el.fsBtn.click();
  if (state.remoteMode === 'stream' && !el.remoteMain.hidden) {
    if (e.code === 'Space') { e.preventDefault(); send({ type: 'control', action: 'toggle' }); }
    if (e.key === 'ArrowRight') send({ type: 'control', action: 'seek', by: 10 });
    if (e.key === 'ArrowLeft') send({ type: 'control', action: 'seek', by: -10 });
  }
});

// ak prišiel cez odkaz ?room=xxx#k=…, priprav pripojenie (automaticky sa nepripája,
// aby náhľad odkazu v chate neobsadil miesto)
const roomFromUrl = new URLSearchParams(location.search).get('room');
if (roomFromUrl) {
  el.joinCode.value = roomFromUrl;
  el.createBtn.textContent = 'Create a new room';
  el.joinForm.querySelector('button').classList.add('primary');
}

if (typeof Peer === 'undefined') {
  showLobbyError('Could not load the PeerJS library – check your internet connection.');
  el.createBtn.disabled = true;
}
if (!window.isSecureContext) {
  showLobbyError('The page must run over https:// (or localhost), otherwise the browser won’t allow sharing.');
}

// mobil: zdieľanie obrazovky a stream súboru prehliadače na telefóne nevedia odoslať
if (!navigator.mediaDevices?.getDisplayMedia) el.shareScreenBtn.hidden = true;
if (!HTMLMediaElement.prototype.captureStream && !HTMLMediaElement.prototype.mozCaptureStream) el.streamFileBtn.hidden = true;

setControlsEnabled(false);
